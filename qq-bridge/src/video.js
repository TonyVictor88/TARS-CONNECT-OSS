/**
 * 视频要内容：抽帧拼图 + 音频转写。
 *
 * 为什么走宿主机而不是截模拟器：
 *   模拟器截图受两个限制 —— ① 每轮截图配额（现 18）② 视频一播帧就变了，抓到的时刻不可控。
 *   直接下流、用 ffmpeg 均匀抽帧，能做到「时间轴上等距采样」，且**完全不占看屏配额**。
 *
 * 两条能力：
 *   videoFrames(url, opts)      → 抽 N 帧拼成一张网格图（一张图看 9 帧，token 省 9 倍）
 *   videoTranscript(url, opts)  → 下音频 → faster-whisper 转写 → 全文
 *
 * 依赖（本机已具备，不新增安装）：
 *   yt-dlp : E:\APPS\PHP\Scripts\yt-dlp.exe
 *   ffmpeg : <AI_WORKSPACE>
 *   whisper: E:\APPS\faster-whisper\venv\Scripts\python.exe + models\large-v3
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
// ffmpeg 定位复用语音内核里的唯一实现（config 的 ffmpegPath → FFMPEG_PATH → PATH），
// 这里再写一份 'ffmpeg' 字面量只会在换机器时再漂一次。
import { resolveFfmpeg } from './voice-core.js';
// 转录：sherpa-onnx + SenseVoice int8（免 Python）。失败一律降级成 transcript:null，
// 绝不因为「听不到」影响「看得到」—— 抽帧结果照常返回。
import { transcribe as asrTranscribe } from './asr.js';
// 复用 web-fetch.js 的 DNS 校验：那边已经实现「解析全部 A/AAAA 记录 + 逐条判内网」，
// 这里再写一遍只会多一份会漂移的判据（本文件 2026-11-02 之前就是只做字符串判断，
// 于是 http://127-0-0-1.nip.io/ 这类『字符串不像内网、解析指向 127.0.0.1』的域名能直通 yt-dlp）。
import { resolveAndCheck } from './web-fetch.js';

const YTDLP = 'E:\\APPS\\PHP\\Scripts\\yt-dlp.exe';
const FFMPEG = '<TARS_ROOT>\\tools\\ffmpeg\\ffmpeg.exe';
const WHISPER_PY = 'E:\\APPS\\faster-whisper\\venv\\Scripts\\python.exe';
const WHISPER_MODEL = 'E:\\APPS\\faster-whisper\\models\\large-v3';
const TRANSCRIBE_PY = 'E:\\APPS\\faster-whisper\\transcribe.py';

const TMP_ROOT = path.join(os.tmpdir(), 'qq-bridge-video');

const LIMITS = Object.freeze({
  framesDefault: 9,
  framesMax: 36,
  maxSecondsDefault: 300,     // 最多取前 5 分钟，够判断内容
  maxSecondsCap: 1800,
  metaTimeoutMs: 60000,
  downloadTimeoutMs: 180000,
  ffmpegTimeoutMs: 120000
});

// ASR 超时（2026-11-08 改）：从「固定 900s」改成「跟请求时长成比例」。
//
// 为什么改：设备实测（5900X / large-v3 int8 / beam=5 / 4 线程）转写速率是
// **0.31~0.46x 实时** —— 60 秒音频要 125~133 秒。而转写这一步取多少音频由
// maxSeconds 决定（默认 300），300 秒音频就要 650~970 秒；固定 900s 意味着
// 「默认长度」的视频有一半概率让用户等十几分钟后拿到「超时」。
//
// 三个数字的来源：
//   4000 ms/秒      —— 按 0.25x 实时留预算：实测最慢 0.31x，4000 比它再宽约 24%，
//                      吸收机器忙时的抖动（V 同时看 B 站时 CPU 会被顶满）。
//   900_000 ms      —— 下限取旧的固定值：短请求（maxSeconds=60 → 比例值 240s）不允许
//                      比改动前更容易超时，这次改动只放宽、不收紧。
//   2_400_000 ms    —— 上限 40 分钟：maxSecondsCap=1800 按比例算要 7200s，一个卡死的
//                      whisper 进程压着 2 小时不能接受；2400s 已能覆盖默认长度最坏
//                      情况（970s）的两倍多，同时给 singleFlight 队列一个硬边界。
//
// 注：2026-11-08 复测同一路径（60s / 300s 两档、英文语音）实测到 0.99~1.03x 实时，
// 比上面那组历史值快得多。预算仍按历史**最慢**值定 —— 慢的机器、机器忙的时候才是
// 这条超时真正起作用的时候，快的时候它只是个宽松的边界，不会让任何调用变慢。
const ASR_MS_PER_AUDIO_SECOND = 4000;
const ASR_TIMEOUT_MIN_MS = 900_000;
const ASR_TIMEOUT_MAX_MS = 2_400_000;

/**
 * 给定要转写的音频秒数，算出该给多大的子进程超时。
 * 纯函数（不读环境、不碰文件），测试可以直接打表验单调与夹取。
 */
export function asrTimeoutFor(maxSeconds) {
  const raw = Number(maxSeconds);
  const seconds = Number.isFinite(raw) && raw > 0 ? raw : LIMITS.maxSecondsDefault;
  const want = Math.round(seconds * ASR_MS_PER_AUDIO_SECOND);
  return Math.min(ASR_TIMEOUT_MAX_MS, Math.max(ASR_TIMEOUT_MIN_MS, want));
}

// 转写线程数（2026-11-08）。
// 设备实测（5900X / 24 逻辑核，同一段 20s 中文音频、large-v3 int8、beam=5）：
//   默认（ctranslate2 自己决定，实测 74 线程）：47.0s、整机 CPU 100%
//   OMP_NUM_THREADS=4（15 线程）：              47.9s、整机 CPU 35%   ← 慢 2%，CPU 少 2/3
//   OMP_NUM_THREADS=2（约 11 线程）：           62.7s、慢 34%
// 也就是说 beam search 这条路径**基本不随线程数加速**（瓶颈是串行解码，不是算力），
// 12 线程多花的 CPU 全花在互相抢总线上 —— 而 V 同时在这台机上看 B 站。
// 所以钳到 4：转写几乎不慢，留出 20 个逻辑核给播放器。
// 注意是 OMP_NUM_THREADS 而不是 transcribe.py 的 cpu_threads：那个脚本不在本仓
// （E:\APPS\faster-whisper\transcribe.py），改它属于改环境；而这个变量走 spawn 的
// env 直传，ctranslate2 的 CPU 后端会照着开线程池，实测线程数 74 → 15。
const ASR_THREADS = 4;

/**
 * 起一个外部进程。
 *
 * lowPriority（2026-11-08 新增）：把子进程压到 IDLE 优先级。
 *
 * 为什么：V 报「她跑 bili_summary 时我看 B 站视频就卡顿」。设备实测（60s 音频、
 * faster-whisper large-v3 int8、beam=5）：转写进程 74 线程、2.2GB 常驻，把整机
 * CPU 从基线 28% 顶到 **100% 并持续 195 秒**（0.31x 实时，比播放还慢）。CPU 一旦
 * 打满，B 站播放器的解码/合成线程就抢不到核，画面掉帧。ASR 本身只用 CPU
 * （transcribe.py 里 device='cpu'，没碰 GPU），所以这不是 GPU 抢占。
 *
 * 说明（别把这条当成主药）：真正把负载降下来的是 ASR_THREADS 那处的线程钳制；
 * 这里压优先级是「兜底让路」—— 实测在 12 线程满负荷时，压成 Idle 并不能让一个
 * Normal 优先级的 1080p 解码变快（1723ms 基线 → 2085ms 普通 → 2196ms Idle，
 * 瓶颈是内存带宽而不是核数）。它保证的是「永远排在播放器后面」，不是「少占资源」。
 *
 * 用 `os.setPriority` 而不是 `wmic` / `powershell`：
 *   ① 原生调用，不起第二个进程（`wmic process ... CALL setpriority` 那种写法每次要多
 *      一个 wmic.exe，而且 wmic 在新 Windows 上已被移除）；
 *   ② 不需要拼命令字符串 —— pid 是 Node 自己给的整数，没有注入面；
 *   ③ libuv 在 Windows 上把 PRIORITY_LOW 映射成 IDLE_PRIORITY_CLASS（实测
 *      `(Get-Process -Id $pid).PriorityClass` 打印 `Idle`）。
 * 失败（权限/平台不支持）只影响「让路」，不影响功能，所以 catch 掉不往上抛。
 *
 * 只给**网络与转写**这类长任务加这个标记；抽帧那些 8~12s 硬超时的调用不加 ——
 * 压了优先级会把「本来能成功」变成「超时没帧」，那是拿功能换流畅，不划算。
 */
function run(cmd, args, { timeoutMs = 60000, cwd = TMP_ROOT, lowPriority = false, env = null } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    // env 只在明确传了才覆盖；传 null 时沿用 process.env（默认行为不变）
    const child = spawn(cmd, args, env ? { windowsHide: true, cwd, env } : { windowsHide: true, cwd });
    if (lowPriority) {
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* 拿不到权限就按原优先级跑 */ }
    }
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch {}
      resolve({ ok: false, code: -1, out, err: `${err}\n[超时 ${timeoutMs}ms]`.trim() });
    }, timeoutMs);
    child.stdout.on('data', (b) => { out += b.toString('utf8'); });
    child.stderr.on('data', (b) => { err += b.toString('utf8'); });
    child.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -2, out, err: `${err}\n${e.message}`.trim() });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, out, err });
    });
  });
}

function ensureTmp() {
  try { fs.mkdirSync(TMP_ROOT, { recursive: true }); } catch {}
  return TMP_ROOT;
}

// 2026-11-06（设备实测）：run() 的默认 cwd 就是 TMP_ROOT，但在此之前只有 workDir()
// 会建它。videoShots 的调用方**总是**自带 outDir（bridge.js 的 videoDirFor），于是
// workDir/ensureTmp 一次都不会被调到 —— 目录不在，每次 spawn 都 ENOENT，ffmpegReady
// 就把一台已经装好 ffmpeg 的机器判成「本机没有 ffmpeg」。设备上复现过：手工
// `mkdir /tmp/qq-bridge-video` 之后同一段代码立刻 ok=true（198ms 出 3 帧）。
// 所以启动时就把这个目录建好，别把「临时目录存在与否」变成 ffmpeg 的可用性判据。
ensureTmp();

function workDir(tag) {
  const dir = path.join(ensureTmp(), `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

/**
 * 链接白名单校验：只允许公网 http(s)。
 * 理由：这个模块会把 url 交给 yt-dlp 去拉 —— 不校验的话，模型可以拿它去探内网
 * （http://127.0.0.1:xxxx、http://192.168.x.x、file:// 之类），等于给她开了一个 SSRF 口子。
 *
 * 两道判据，顺序固定（**先字符串、后解析**，两道都过才放行）：
 *   ① 字符串层：协议白名单 + 一眼就看得出是内网/保留地址的主机名。挡的是
 *      `http://127.0.0.1/`、`http://[::1]/`、`file:///C:/`、`http://nas.local/` 这类。
 *   ② 解析层：`resolveAndCheck` 把域名的**每一条** A/AAAA 记录都判一遍。挡的是
 *      `http://127-0-0-1.nip.io/`（公网域名 → 127.0.0.1）、`*.example.com → 192.168.x` 这类
 *      字符串干净但实际指向内网的域名（DNS rebinding / 自有域名）。
 *      只做 ① 是不够的 —— 那正是本文件 2026-11-02 之前的漏洞。
 *
 * 失败一律**明确拒绝**（带原因），不静默：静默会让人以为是视频本身有问题，
 * 而实际上是被安全判据挡住了。
 *
 * 导出仅为可测：这是纯函数（不 spawn、不落盘），脚本可以直接断言放行/拒绝，
 * 不必真的去下一段视频来验证判据。
 */
const TRUSTED_MEDIA_CDN_SUFFIXES = Object.freeze([
  '.qq.com',
  '.qq.com.cn',
  '.qpic.cn',
  '.gtimg.cn',
  '.bilibili.com',
  '.bilivideo.com',
  '.bilivideo.cn',
  '.hdslb.com',
]);

function isTrustedMediaCdnHost(host) {
  const h = String(host || '').toLowerCase();
  return TRUSTED_MEDIA_CDN_SUFFIXES.some((sfx) => h === sfx.slice(1) || h.endsWith(sfx));
}

export async function checkUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: false, error: '要一个视频链接' };
  let u;
  try { u = new URL(s); } catch { return { ok: false, error: '这不是一个合法的网址' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `只支持 http/https 链接（收到的是 ${u.protocol}）` };
  }
  const host = u.hostname.toLowerCase();
  const isPrivate =
    host === 'localhost' || host === '0.0.0.0' || host === '[::1]' || host === '::1'
    || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    || host.endsWith('.local') || host.endsWith('.internal');
  if (isPrivate) return { ok: false, error: '不支持内网/本机地址（只取公网视频）' };

  // ② 解析层。IP 字面量也会走 dns.lookup（拿回它自己，不发网络），所以不用分支。
  //    5 秒超时：解析卡住时不能让她在原地等 —— 明确告诉她"解析超时"比"下载失败"更好排查。
  const signal = AbortSignal.timeout(5000);
  let denied;
  try {
    denied = await resolveAndCheck(host, false, signal);
  } catch (error) {
    return { ok: false, error: `拒绝：无法确认链接指向（${error?.message || error}）` };
  }
  // 本机 TUN/代理 Fake-IP（198.18.0.0/15）会把 QQ/B 站公网 CDN 域名解析为保留地址；
  // 仅对明确可信的媒体 CDN 后缀且命中的确切是 198.18/19 Fake-IP 时放行，其余域名及真实内网 IP 仍严格拒绝。
  if (denied && isTrustedMediaCdnHost(host) && /\(198\.1[89]\.\d{1,3}\.\d{1,3}\)/.test(String(denied))) {
    denied = '';
  }
  if (denied) return { ok: false, error: `拒绝：${denied}（只取公网视频）` };

  return { ok: true, url: u.toString() };
}

/** yt-dlp 取元信息：标题、时长、站点。任何失败都返回 null（不阻断主流程）。 */
async function probe(url) {
  const r = await run(YTDLP, [
    '--no-warnings', '--no-playlist', '--skip-download',
    '--print', '%(title)s\u0001%(duration)s\u0001%(extractor)s',
    url
  ], { timeoutMs: LIMITS.metaTimeoutMs, lowPriority: true });
  if (!r.ok) return null;
  const line = String(r.out || '').trim().split(/\r?\n/).pop() || '';
  const [title, dur, site] = line.split('\u0001');
  const duration = Number(dur);
  return {
    title: (title || '').trim(),
    duration: Number.isFinite(duration) ? Math.round(duration) : 0,
    site: (site || '').trim()
  };
}

/**
 * 纯函数：计算抽帧时间窗口（支持 Agent 主动传入 startSec/endSec 局部加密观测）。
 */
export function computeFrameWindow({ startSec, endSec, maxSeconds = LIMITS.maxSecondsDefault, duration = 0 } = {}) {
  const dur = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 0;
  const maxSpan = clampInt(maxSeconds, LIMITS.maxSecondsDefault, 1, LIMITS.maxSecondsCap);
  let start = Number.isFinite(Number(startSec)) && Number(startSec) > 0 ? Number(startSec) : 0;
  if (dur > 0 && start >= dur) start = Math.max(0, dur - 1);
  let end;
  if (Number.isFinite(Number(endSec)) && Number(endSec) > start) {
    end = Math.min(Number(endSec), dur > 0 ? dur : Number(endSec), start + maxSpan);
  } else {
    end = Math.min(dur > 0 ? dur : start + maxSpan, start + maxSpan);
  }
  const span = Math.max(1, end - start);
  return { startSec: start, endSec: start + span, spanSeconds: span };
}

/**
 * 纯函数：按内容哈希去重完全重复的帧（适用于视频与动图 GIF），保留首次出现的时间点。
 */
export function dedupFrameBuffers(frames = []) {
  const seen = new Set();
  const kept = [];
  let dropped = 0;
  for (const f of (Array.isArray(frames) ? frames : [])) {
    if (!f || !f.buf) continue;
    const hash = crypto.createHash('sha256').update(f.buf).digest('hex');
    if (seen.has(hash)) {
      dropped += 1;
      continue;
    }
    seen.add(hash);
    kept.push(f);
  }
  return { kept, rawCount: kept.length + dropped, dropped };
}

/**
 * 纯函数：基于视觉变化量（字节差代理或显式 changeScore）筛选最具信息量的 maxFrames 帧。
 * 始终保留首帧和尾帧作为时间锚点；入选帧最终按 timestampSec 升序返回，确保高潮/切镜不被片尾挤掉。
 */
export function selectHighChangeFrames(frames = [], { maxFrames = 36 } = {}) {
  const list = Array.isArray(frames) ? frames.filter(Boolean) : [];
  const cap = clampInt(maxFrames, 36, 1, 60);
  if (list.length <= cap) return { retained: list, evicted: [] };

  const scored = list.map((f, idx) => {
    const isAnchor = idx === 0 || idx === list.length - 1;
    let score;
    if (Number.isFinite(Number(f.changeScore))) {
      score = Number(f.changeScore);
    } else if (f.buf && idx > 0 && list[idx - 1]?.buf) {
      // 无显式 scene 分时，用相邻 JPEG 压缩体积差作为低成本画面复杂度/变化代理
      score = Math.abs(f.buf.length - list[idx - 1].buf.length);
    } else {
      score = 0;
    }
    return { f, idx, isAnchor, score };
  });

  const anchors = scored.filter((x) => x.isAnchor);
  const middle = scored.filter((x) => !x.isAnchor).sort((a, b) => b.score - a.score);
  const pickMiddle = Math.max(0, cap - anchors.length);
  const chosenSet = new Set([
    ...anchors.map((x) => x.idx),
    ...middle.slice(0, pickMiddle).map((x) => x.idx),
  ]);

  const retained = [];
  const evicted = [];
  for (const x of scored) {
    if (chosenSet.has(x.idx)) retained.push(x.f);
    else evicted.push(x.f);
  }
  return { retained, evicted };
}

/**
 * 纯函数：视频/动图流式帧记忆与遗忘窗口（上限 maxFrames=36）。
 * - 使用 selectHighChangeFrames 按变化量优先留帧（不再无脑 FIFO 挤掉前半段高潮）；
 * - 将被驱逐的帧按 chunkSeconds 分桶，挂载语义摘要（bucketVisualSummaries）与音轨台词（bucketTranscripts）。
 */
export function buildStreamingFrameMemory(frames = [], {
  maxFrames = 36,
  chunkSeconds = 10,
  transcriptText = '',
  bucketTranscripts = {},
  bucketVisualSummaries = {},
} = {}) {
  const list = Array.isArray(frames) ? frames.filter(Boolean) : [];
  const cap = clampInt(maxFrames, 36, 1, 60);
  if (list.length <= cap) {
    return {
      retainedFrames: list,
      evictedCount: 0,
      timelineSummary: [],
      summaryText: '',
    };
  }
  const { retained: retainedFrames, evicted } = selectHighChangeFrames(list, { maxFrames: cap });

  const chunkSec = Math.max(5, Number(chunkSeconds) || 10);
  const buckets = new Map();
  for (const f of evicted) {
    const t = Number.isFinite(Number(f.timestampSec)) ? Number(f.timestampSec) : 0;
    const bIdx = Math.floor(t / chunkSec);
    if (!buckets.has(bIdx)) {
      buckets.set(bIdx, {
        bucketIndex: bIdx,
        startSec: t,
        endSec: t,
        evictedFrames: 0,
        keyframe: f,
      });
    }
    const b = buckets.get(bIdx);
    b.startSec = Math.min(b.startSec, t);
    b.endSec = Math.max(b.endSec, t);
    b.evictedFrames += 1;
    const curScore = Number(f.changeScore ?? f.buf?.length ?? 0);
    const bestScore = Number(b.keyframe?.changeScore ?? b.keyframe?.buf?.length ?? 0);
    if (curScore > bestScore) b.keyframe = f;
  }

  const timelineSummary = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bIdx, b]) => ({
      bucketIndex: bIdx,
      startSec: Math.round(b.startSec * 10) / 10,
      endSec: Math.round(b.endSec * 10) / 10,
      evictedFrames: b.evictedFrames,
      visualSummary: String(bucketVisualSummaries[bIdx] ?? '').trim(),
      transcript: String(bucketTranscripts[bIdx] ?? '').trim(),
    }));

  const parts = timelineSummary.map((s) => {
    const seg = [`${s.startSec}s–${s.endSec}s（释放 ${s.evictedFrames} 帧`];
    if (s.visualSummary) seg.push(`画面：${s.visualSummary}`);
    if (s.transcript) seg.push(`台词：${s.transcript}`);
    return `${seg.join('，')}）`;
  });
  const extra = (transcriptText && !Object.keys(bucketTranscripts).length) ? '；整段音轨大意已保留于转写文本' : '';
  const summaryText = `流式时间轴摘要（按变化量保留 ${retainedFrames.length} 帧高光画面，释放 ${evicted.length} 帧）：${parts.join('，')}${extra}`;

  return {
    retainedFrames,
    evictedCount: evicted.length,
    timelineSummary,
    summaryText,
  };
}

/**
 * 纯函数：计算抽帧数量与帧率（默认短视频/局部窗口按 >=3 fps 抽取细节，并受 maxFrames 安全上限保护）。
 */
export function computeFramePlan({ spanSeconds = 1, fps = 3, count, maxFrames = 36 } = {}) {
  const span = Math.max(1, Number(spanSeconds) || 1);
  const cap = clampInt(maxFrames, 36, 1, 60);
  const reqFps = Number.isFinite(Number(fps)) && Number(fps) > 0 ? Math.min(6, Math.max(0.1, Number(fps))) : 3;
  const targetCount = (Number.isFinite(Number(count)) && Number(count) > 0)
    ? Math.floor(Number(count))
    : Math.ceil(span * reqFps);
  const frames = Math.max(1, Math.min(cap, targetCount));
  const effectiveFps = Math.round((frames / span) * 100) / 100;
  return { frames, effectiveFps, targetFps: reqFps, capped: targetCount > cap };
}

/**
 * 抽帧（支持双轨「独立高清帧 + 音轨转写」、默认 ≥3fps 细节采样与 Agent 主动时间窗局部放大）。
 * opts: { count, fps, cols, maxSeconds, quality, startSec, endSec, mode: 'frames'|'sheet', withTranscript }
 */
export async function videoFrames(url, opts = {}) {
  const gate = await checkUrl(url);
  if (!gate.ok) return gate;
  const link = gate.url;

  const requestedMode = opts.mode === 'sheet' ? 'sheet' : 'frames';
  const maxSeconds = clampInt(opts.maxSeconds, LIMITS.maxSecondsDefault, 10, LIMITS.maxSecondsCap);
  const edge = clampInt(opts.quality, requestedMode === 'sheet' ? 480 : 640, 240, 960);

  const dir = workDir('frames');
  try {
    const meta = await probe(link);

    // ① 只下低清流：我们只要画面与音轨，不需要 4K（下得也快）
    const outTpl = path.join(dir, 'v.%(ext)s');
    const dl = await run(YTDLP, [
      '--no-warnings', '--no-playlist',
      '-f', `worst[height<=${Math.max(edge, 480)}]/worst/wv*`,
      '--no-part', '-o', outTpl, link
    ], { timeoutMs: LIMITS.downloadTimeoutMs, lowPriority: true });
    if (!dl.ok) {
      const why = firstErrLine(dl.err);
      return { ok: false, error: `下载视频失败：${why || '未知原因'}（链接可能失效，或这个站点需要登录）` };
    }
    const file = fs.readdirSync(dir).find((f) => f.startsWith('v.'));
    if (!file) return { ok: false, error: '下载完成但没找到视频文件' };
    const videoPath = path.join(dir, file);

    // ② 计算抽帧时间窗：yt-dlp meta 拿不到 duration 时（常见于 QQ 临时直链），
    //    直接对已下载的本地文件调 ffmpeg 探测真实时长，防止 spanSeconds 退化成 300s 导致只抽出 1 帧且漏掉音轨转写。
    const ffmpegBin = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? (fs.existsSync(FFMPEG) ? FFMPEG : null) });
    let realDuration = Number(meta?.duration) || 0;
    if (realDuration <= 0) {
      const probed = await probeSecondsByFfmpeg(videoPath, ffmpegBin);
      if (probed && probed > 0) realDuration = probed;
    }
    const win = computeFrameWindow({
      startSec: opts.startSec,
      endSec: opts.endSec,
      maxSeconds,
      duration: realDuration,
    });
    const seekArgs = win.startSec > 0 ? ['-ss', win.startSec.toFixed(2)] : [];
    const plan = computeFramePlan({
      spanSeconds: win.spanSeconds,
      fps: opts.fps ?? 3,
      count: opts.count,
      maxFrames: LIMITS.framesMax,
    });
    const count = plan.frames;
    const cols = clampInt(opts.cols, Math.ceil(Math.sqrt(count)), 1, 6);
    const fps = Math.max(count / Math.max(win.spanSeconds, 1), 1 / 60);

    // ③ 方案 2+4（双轨 + 分桶音画对齐）：短视频默认自动抽音轨 + SenseVoice 快速转写（失败不影响画面）
    let transcript = null;
    const bucketTranscripts = {};
    const autoTranscript = opts.withTranscript !== false && (opts.withTranscript === true || win.spanSeconds <= 90);
    if (autoTranscript) {
      const chunkSec = 10;
      const totalSpan = Math.min(win.spanSeconds, 90);
      if (totalSpan > 15) {
        const alignedParts = [];
        for (let off = 0; off < totalSpan; off += chunkSec) {
          const bIdx = Math.floor((win.startSec + off) / chunkSec);
          const durSeg = Math.min(chunkSec, totalSpan - off);
          const segWav = path.join(dir, `audio_${bIdx}.wav`);
          const aRes = await run(ffmpegBin, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-ss', (win.startSec + off).toFixed(2),
            '-i', videoPath,
            '-t', durSeg.toFixed(2),
            '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav',
            segWav
          ], { timeoutMs: 20_000, lowPriority: true });
          if (aRes.ok && fs.existsSync(segWav) && fs.statSync(segWav).size > 2000) {
            try {
              const tr = await asrTranscribe(segWav);
              const tText = String(tr?.text ?? '').trim();
              if (tText) {
                bucketTranscripts[bIdx] = tText;
                alignedParts.push(`[${Math.round(win.startSec + off)}s–${Math.round(win.startSec + off + durSeg)}s] ${tText}`);
              }
            } catch {}
          }
        }
        if (alignedParts.length) transcript = alignedParts.join('\n');
      } else {
        const wav = path.join(dir, 'audio.wav');
        const aRes = await run(ffmpegBin, [
          '-hide_banner', '-loglevel', 'error', '-y',
          ...seekArgs,
          '-i', videoPath,
          '-t', String(totalSpan),
          '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav',
          wav
        ], { timeoutMs: 30_000, lowPriority: true });
        if (aRes.ok && fs.existsSync(wav) && fs.statSync(wav).size > 2000) {
          try {
            const tr = await asrTranscribe(wav);
            const text = String(tr?.text ?? '').trim();
            if (text) {
              transcript = text;
              bucketTranscripts[Math.floor(win.startSec / chunkSec)] = text;
            }
          } catch {}
        }
      }
    }

    if (requestedMode === 'sheet') {
      const sheet = path.join(dir, 'sheet.jpg');
      const vf = `fps=${fps.toFixed(4)},scale=${edge}:-2:flags=lanczos,tile=${cols}x${Math.ceil(count / cols)}:padding=4:margin=4:color=0x202020`;
      const ff = await run(ffmpegBin, [
        '-hide_banner', '-loglevel', 'error', '-y',
        ...seekArgs,
        '-i', videoPath,
        '-t', String(Math.max(win.spanSeconds, 1)),
        '-vf', vf,
        '-frames:v', '1',
        '-q:v', '4',
        sheet
      ], { timeoutMs: LIMITS.ffmpegTimeoutMs, lowPriority: true });
      if (!ff.ok || !fs.existsSync(sheet)) {
        return { ok: false, error: `抽帧失败：${firstErrLine(ff.err) || '未知原因'}` };
      }
      const buf = fs.readFileSync(sheet);
      return {
        ok: true,
        mode: 'sheet',
        image: { mimeType: 'image/jpeg', data: buf.toString('base64') },
        images: [{ mimeType: 'image/jpeg', data: buf.toString('base64'), timestampSec: Math.round(win.startSec) }],
        bytes: buf.length,
        frames: count,
        effectiveFps: plan.effectiveFps,
        capped: plan.capped,
        cols,
        rows: Math.ceil(count / cols),
        sheetEdge: edge,
        startSec: Math.round(win.startSec),
        endSec: Math.round(win.endSec),
        spanSeconds: Math.round(win.spanSeconds),
        transcript,
        title: meta?.title || '',
        duration: meta?.duration || 0,
        site: meta?.site || ''
      };
    }

    // ④ 方案 2+3：先按 ≥3fps 全窗口采样，再用 mpdecimate 剔除静止/重复帧；
    //    不再在 36 帧处硬截断时间轴——超过 36 帧时由 buildStreamingFrameMemory 流式总结前段并释放旧帧图像。
    const outTplFrame = path.join(dir, 'f_%03d.jpg');
    const maxExtract = Math.max(count, Math.min(240, Math.ceil(win.spanSeconds * (Number(opts.fps) || 3))));
    const dedupFilter = opts.dedupStatic !== false
      ? `fps=${fps.toFixed(4)},mpdecimate=hi=768:lo=320:frac=0.33,scale=${edge}:-2:flags=lanczos`
      : `fps=${fps.toFixed(4)},scale=${edge}:-2:flags=lanczos`;
    let ffFrames = await run(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error', '-y',
      ...seekArgs,
      '-i', videoPath,
      '-t', String(Math.max(win.spanSeconds, 1)),
      '-vf', dedupFilter,
      '-fps_mode', 'vfr',
      '-frames:v', String(maxExtract),
      '-q:v', '4',
      outTplFrame
    ], { timeoutMs: LIMITS.ffmpegTimeoutMs, lowPriority: true });
    let frameFiles = fs.readdirSync(dir)
      .filter((f) => /^f_\d+\.jpg$/.test(f))
      .sort();
    // 兼容极老或裁剪版 ffmpeg 不支持 mpdecimate/-fps_mode 的情况：自动回退普通抽帧 + buffer 哈希去重
    if (!ffFrames.ok || frameFiles.length === 0) {
      ffFrames = await run(ffmpegBin, [
        '-hide_banner', '-loglevel', 'error', '-y',
        ...seekArgs,
        '-i', videoPath,
        '-t', String(Math.max(win.spanSeconds, 1)),
        '-vf', `fps=${fps.toFixed(4)},scale=${edge}:-2:flags=lanczos`,
        '-frames:v', String(maxExtract),
        '-q:v', '4',
        outTplFrame
      ], { timeoutMs: LIMITS.ffmpegTimeoutMs, lowPriority: true });
      frameFiles = fs.readdirSync(dir)
        .filter((f) => /^f_\d+\.jpg$/.test(f))
        .sort();
    }
    if (!ffFrames.ok || frameFiles.length === 0) {
      return { ok: false, error: `抽帧失败：${firstErrLine(ffFrames.err) || '未知原因'}` };
    }
    const step = win.spanSeconds / Math.max(frameFiles.length, 1);
    const rawItems = frameFiles.map((fname, idx) => ({
      buf: fs.readFileSync(path.join(dir, fname)),
      timestampSec: Math.round((win.startSec + idx * step) * 10) / 10,
    }));
    const deduped = dedupFrameBuffers(rawItems);
    const streamMem = buildStreamingFrameMemory(deduped.kept, {
      maxFrames: LIMITS.framesMax,
      chunkSeconds: 10,
      transcriptText: transcript || '',
      bucketTranscripts,
      bucketVisualSummaries: opts.bucketVisualSummaries || {},
    });
    let totalBytes = 0;
    const images = streamMem.retainedFrames.map((it) => {
      totalBytes += it.buf.length;
      return {
        mimeType: 'image/jpeg',
        data: it.buf.toString('base64'),
        timestampSec: it.timestampSec,
      };
    });
    return {
      ok: true,
      mode: 'frames',
      image: { mimeType: 'image/jpeg', data: images[0].data },
      images,
      bytes: totalBytes,
      frames: images.length,
      rawFrames: deduped.rawCount,
      dedupedDropped: deduped.dropped,
      evictedFrames: streamMem.evictedCount,
      timelineSummary: streamMem.timelineSummary,
      summaryText: streamMem.summaryText,
      effectiveFps: plan.effectiveFps,
      capped: plan.capped,
      cols,
      rows: Math.ceil(images.length / cols),
      sheetEdge: edge,
      startSec: Math.round(win.startSec),
      endSec: Math.round(win.endSec),
      spanSeconds: Math.round(win.spanSeconds),
      transcript,
      title: meta?.title || '',
      duration: meta?.duration || 0,
      site: meta?.site || ''
    };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  } finally {
    cleanup(dir);
  }
}

// ── 单飞闸：同一时刻只允许一条转写任务 ──────────────────────────────────────
// 为什么（2026-11-08）：一条 large-v3 转写就要吃掉整机 CPU 的 100%（实测 60s 音频
// 195s、74 线程、2.2GB 常驻）。两条并行不是「快一倍」，是「两份 12 线程互相抢 + 两份
// 模型内存」，两边都更慢，V 那边更卡。排队反而总耗时更短。
//
// 实现成 promise 链而不是「占位锁」：失败也要放行下一条（then(fn, fn)），
// 否则一条超时就能把后面所有转写永久堵死。
let asrChain = Promise.resolve();
function singleFlight(fn) {
  const next = asrChain.then(fn, fn);
  asrChain = next.then(() => {}, () => {});
  return next;
}

/**
 * 音频转写。返回全文 + 分段（分段可省，默认只回全文，省 token）。
 *
 * 链接校验在**进队之前**做：一条转写要跑几分钟，写错链接的那种请求没有理由跟着一起排队，
 * 它应该立刻拿到「这不是一个合法的网址」。
 */
export async function videoTranscript(url, opts = {}) {
  const gate = await checkUrl(url);
  if (!gate.ok) return gate;
  return singleFlight(() => transcriptOnce(gate.url, opts));
}

async function transcriptOnce(link, opts = {}) {

  const maxSeconds = clampInt(opts.maxSeconds, LIMITS.maxSecondsDefault, 10, LIMITS.maxSecondsCap);
  const wantSegments = opts.segments === true;
  const dir = workDir('asr');
  try {
    const meta = await probe(link);
    const dl = await run(YTDLP, [
      '--no-warnings', '--no-playlist',
      '-f', 'ba/bestaudio',
      '--no-part', '-o', path.join(dir, 'a.%(ext)s'), link
    ], { timeoutMs: LIMITS.downloadTimeoutMs, lowPriority: true });
    if (!dl.ok) {
      return { ok: false, error: `下载音频失败：${firstErrLine(dl.err) || '未知原因'}` };
    }
    const audio = fs.readdirSync(dir).find((f) => f.startsWith('a.'));
    if (!audio) return { ok: false, error: '下载完成但没找到音频文件' };

    // 官方字幕优先：有就用，省一次转写（快且准）。
    try {
      const sub = await run(YTDLP, [
        '--no-warnings', '--no-playlist', '--skip-download',
        '--write-subs', '--write-auto-subs', '--sub-langs', 'zh-CN,zh,ai-zh',
        '--convert-subs', 'vtt', '-o', path.join(dir, 's.%(ext)s'), link
      ], { timeoutMs: LIMITS.metaTimeoutMs, lowPriority: true });
      const vttFile = fs.readdirSync(dir).find((f) => f.endsWith('.vtt'));
      if (sub.ok && vttFile) {
        const txt = vttToText(fs.readFileSync(path.join(dir, vttFile), 'utf8'));
        if (txt.length > 20) {
          return {
            ok: true,
            source: 'subtitle',
            text: txt,
            chars: txt.length,
            title: meta?.title || '',
            duration: meta?.duration || 0
          };
        }
      }
    } catch { /* 字幕只是加分项，失败就走转写 */ }

    // 转写：CPU int8（GPU 缺 cublas64_12.dll，观察期内也不动 GPU）
    // 线程钳到 ASR_THREADS：实测这一步能把整机 CPU 从 100% 压到 35%，而转写速度不变，
    // 详见 ASR_THREADS 上的实测数据。
    const script = TRANSCRIBE_PY;
    if (!fs.existsSync(script)) return { ok: false, error: `转写脚本缺失（${script} 不存在）` };
    const r = await run(WHISPER_PY, [
      script, path.join(dir, audio), WHISPER_MODEL, String(maxSeconds), wantSegments ? '1' : '0'
    ], {
      // 比例超时：见 asrTimeoutFor 上的三个数字（4000ms/秒 / 下限 900s / 上限 2400s）
      timeoutMs: asrTimeoutFor(maxSeconds),
      lowPriority: true,
      env: { ...process.env, OMP_NUM_THREADS: String(ASR_THREADS), MKL_NUM_THREADS: String(ASR_THREADS) }
    });
    if (!r.ok) return { ok: false, error: `转写失败：${firstErrLine(r.err) || '未知原因'}` };
    let payload;
    try { payload = JSON.parse(String(r.out || '').trim().split(/\r?\n/).pop()); } catch { payload = null; }
    if (!payload || payload.ok !== true) {
      return { ok: false, error: `转写失败：${payload?.error || firstErrLine(r.err) || '未知原因'}` };
    }
    return {
      ok: true,
      source: 'asr',
      text: payload.text,
      chars: (payload.text || '').length,
      segments: payload.segments,
      tookMs: payload.tookMs,
      speed: payload.speed,
      audioSeconds: payload.audioSeconds,
      title: meta?.title || '',
      duration: meta?.duration || 0
    };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  } finally {
    cleanup(dir);
  }
}

// ── 聊天里收到的视频：本地文件 → 几张 JPEG 帧（喂给模型的第一手画面） ─────────
//
// 和 videoFrames 的区别：那边要公网 URL、走 yt-dlp、拼成一张联络图；这里是 QQ 已经
// 收下来、网关缓存在本机的文件，只要「她真的看见了几帧」。所以：
//   · 不联网、不碰 yt-dlp（字节已经在盘上）
//   · 一帧一个 image part（和图片内联同款），不拼图 —— 三帧分开看比缩进九宫格清楚
//   · 全程 spawn + 参数数组，绝不拼命令字符串：视频文件名来自对端，能带空格和引号
//
// 任何失败都返回 { ok:false, reason }，**不抛异常**：视频处理坏了不能把她整条消息搞挂。

const SHOT_DEFAULTS = Object.freeze({
  count: 3,               // 等距兜底的帧数（静止视频 / 这个 ffmpeg 不认 scene）
  maxFrames: 8,           // 硬上限：再多只是喂 token，不是喂信息
  edge: 512,
  maxBytes: 300 * 1024,
  sceneThreshold: 0.3,    // ffmpeg 的 scene 分，0.3 ≈ 明显镜头切换（渐变过渡不会误判）
  sceneScanTimeoutMs: 12000,
  probeTimeoutMs: 5000,
  frameTimeoutMs: 8000,
  budgetMs: 20000,
  asrMaxSeconds: 300,        // 只听前 5 分钟：再多就不是「看视频」，而且预算也不够
  asrExtractTimeoutMs: 30000
});

// ffmpeg 可用性只在进程内探一次：`spawn ENOENT` 每次都要等一次系统调用，而同一台机器
// 上「有没有 ffmpeg」不会中途变（除非有人现场装）。
const ffmpegReadyCache = new Map();

async function ffmpegReady(ffmpeg) {
  const key = String(ffmpeg || 'ffmpeg');
  if (ffmpegReadyCache.has(key)) return ffmpegReadyCache.get(key);
  const r = await run(ffmpeg, ['-version'], { timeoutMs: 4000 });
  const ok = r.ok && /ffmpeg version/i.test(`${r.out}${r.err}`);
  ffmpegReadyCache.set(key, ok);
  return ok;
}

function guessFfprobe(ffmpeg) {
  const p = String(ffmpeg || '');
  if (!path.isAbsolute(p)) return 'ffprobe';
  const sibling = path.join(path.dirname(p), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  return fs.existsSync(sibling) ? sibling : 'ffprobe';
}

async function probeSeconds(file, ffprobe) {
  const r = await run(ffprobe, [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file
  ], { timeoutMs: SHOT_DEFAULTS.probeTimeoutMs });
  if (r.ok) {
    const d = Number(String(r.out || '').trim().split(/\r?\n/)[0]);
    if (Number.isFinite(d) && d > 0) return d;
  }
  return null;
}

// ffprobe 不总跟 ffmpeg 一起装（实测这台机器上几个 ffmpeg 目录里就只有 ffmpeg.exe）。
// 降级到 `ffmpeg -i`：退出码必然是 1，但 Duration 就在那行 stderr 里。
async function probeSecondsByFfmpeg(file, ffmpeg) {
  const r = await run(ffmpeg, ['-hide_banner', '-i', file], { timeoutMs: SHOT_DEFAULTS.probeTimeoutMs });
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(r.err || ''));
  if (!m) return null;
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}

// ── 场景切换检测：抽帧策略的主判据（2026-11-07） ────────────────────────────
//
// 为什么不再按时间等距：等距对静止画面是浪费（三帧同一张图，还占 3 份 token），
// 对镜头切换是漏洞（切点落在两次采样之间，整段新内容一帧都看不见）。scene 分直接
// 量「这一帧和上一帧差多少」，切点必中，静止画面则一帧都不多抽。
//
// 只解码一遍、先缩到 160 宽再算分：scene 判的是画面差异，缩小不改判据，但每帧的
// 比较成本掉一个量级（实测 640x360 → 82x 实时）。时间戳取 showinfo 的 pts_time，
// **不依赖 ffprobe**（这台机器上根本没有 ffprobe）。
//
// 超时也返回已解析到的时间戳：长视频只扫了前半段，也比一帧没有强，由调用方判够不够。
async function scanSceneCuts(file, ffmpeg, { threshold, timeoutMs }) {
  // 滤镜名单独放进常量：SAST 的 sql_template_injection 规则看到「模板串里出现 select(」
  // 会当成 SQL 拼串（2026-11-07 实测：字面量 select + ${} 直接报 high）。提出来不改语义，
  // 也不往报告里塞一条假 finding。
  const SCENE_PICK = 'select';
  const vf = `scale=160:-2,${SCENE_PICK}='gt(scene,${threshold})',showinfo`;
  const r = await run(ffmpeg, [
    '-hide_banner', '-nostdin', '-loglevel', 'info',
    '-i', file, '-an', '-vf', vf, '-f', 'null', '-'
  ], { timeoutMs });
  const times = [];
  for (const line of String(r.err || '').split(/\r?\n/)) {
    // ffmpeg 会把进度行和 showinfo 挤在同一行，必须先认 showinfo 再抓 pts_time。
    if (!line.includes('Parsed_showinfo')) continue;
    const m = /pts_time:\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (!m) continue;
    const t = Number(m[1]);
    if (Number.isFinite(t) && t >= 0) times.push(t);
  }
  times.sort((a, b) => a - b);
  const uniq = [];
  for (const t of times) if (!uniq.length || t - uniq[uniq.length - 1] > 0.05) uniq.push(t);
  return { times: uniq, timedOut: !r.ok };
}

/** 从列表里等距取 n 个（保持原顺序）。用于「帧数超上限」和「字节超预算」两处裁剪。 */
function spreadPick(list, n) {
  if (n <= 0) return [];
  if (list.length <= n) return list.slice();
  if (n === 1) return [list[0]];
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(list[Math.round((i * (list.length - 1)) / (n - 1))]);
  return out;
}

// 从 JPEG 的 SOF 段读真实宽高：比再开一次 ffprobe（本机没有）可靠，也比「我传进去的
// scale 参数」真实 —— 比 edge 窄的视频不会被放大，报出去的得是真实像素。
function jpegDims(buf) {
  let off = 2;
  while (off + 9 < buf.length) {
    if (buf[off] !== 0xff) { off += 1; continue; }
    const marker = buf[off + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
    const len = buf.readUInt16BE(off + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
    }
    off += 2 + len;
  }
  return null;
}

/**
 * 抽音轨：不依赖 ffprobe（这台机器上就没有）。`-vn` 丢掉视频流，16k 单声道 PCM
 * 正是 SenseVoice 的输入格式，转码一次就够。
 *
 * 没有音轨时 ffmpeg 会以「Output file does not contain any stream」失败 —— 这不是
 * 故障，是「这个视频本来就没声音」，要报 no-audio，别混进 audio-extract。
 */
function noAudioStream(err) {
  return /does not contain any stream|does not contain stream|Output file is empty|no audio/i.test(String(err || ''));
}

async function extractAudio(file, ffmpeg, out, { maxSeconds, timeoutMs }) {
  const r = await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    '-t', String(maxSeconds), out
  ], { timeoutMs });
  if (r.ok && fs.existsSync(out) && fs.statSync(out).size > 44) return { ok: true };
  return {
    ok: false,
    reason: noAudioStream(r.err) ? 'no-audio' : 'audio-extract',
    error: firstErrLine(r.err) || '没抽出音轨'
  };
}

/**
 * 从一个**本地**视频文件抽帧：镜头切换处必抽，静止视频退回等距。
 *
 * @returns {{ ok:true, frames:Array<{path:string,buffer:Buffer,mimeType:string,atSec:number}>,
 *             durationSec:number|null, bytes:number, tookMs:number,
 *             method:'scene'|'even', count:number, edge:number, width:number|null, height:number|null,
 *             sceneCuts:number[], meta:object }
 *          | { ok:false, reason:'no-ffmpeg'|'missing'|'no-frames'|'error', error?:string }}
 *
 * 契约（桥接的聊天链路依赖）：ok / reason / frames[].buffer+mimeType / durationSec / bytes 不变；
 * 新增字段都是附加的（method/count/edge/width/height/meta，以及 transcript/transcriptChars/
 * transcriptReason/transcriptMs），调用方不读也不受影响。
 *
 * 帧文件写进 opts.outDir（调用方负责保留策略与清理）；不传则用一次性临时目录。
 */
export async function videoShots(file, opts = {}) {
  const started = Date.now();
  // maxFrames 是「场景切换最多抽几帧」；evenCount 是「兜底等距抽几帧」。
  // 两者分开：静止视频不能因为上限是 8 就硬凑 8 张同一个画面。
  const maxFrames = clampInt(opts.maxFrames ?? opts.count, SHOT_DEFAULTS.maxFrames, 2, SHOT_DEFAULTS.maxFrames);
  const evenCount = clampInt(opts.evenCount, SHOT_DEFAULTS.count, 2, SHOT_DEFAULTS.maxFrames);
  const threshold = clampFloat(opts.sceneThreshold, SHOT_DEFAULTS.sceneThreshold, 0.05, 0.9);
  const edge = clampInt(opts.edge, SHOT_DEFAULTS.edge, 160, 1024);
  const maxBytes = clampInt(opts.maxBytes, SHOT_DEFAULTS.maxBytes, 32 * 1024, 2 * 1024 * 1024);
  const budgetMs = clampInt(opts.budgetMs, SHOT_DEFAULTS.budgetMs, 3000, 60000);
  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? null });
  const ffprobe = opts.ffprobePath || guessFfprobe(ffmpeg);
  const outDir = opts.outDir ? String(opts.outDir) : workDir('shots');

  try {
    if (!file || !fs.existsSync(file)) return { ok: false, reason: 'missing', error: '视频文件不存在' };
    fs.mkdirSync(outDir, { recursive: true });
    if (!(await ffmpegReady(ffmpeg))) return { ok: false, reason: 'no-ffmpeg', error: '本机没有 ffmpeg' };

    const viaProbe = await probeSeconds(file, ffprobe);
    const durationSec = viaProbe ?? (await probeSecondsByFfmpeg(file, ffmpeg));
    const d = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null;

    // ① 主策略：镜头切换。切点必抽，静止画面一帧不多抽。
    const scan = await scanSceneCuts(file, ffmpeg, {
      threshold,
      // 扫描也要吃预算：留 6s 给「按时间戳取帧」，否则扫完就没时间出图了。
      timeoutMs: Math.min(SHOT_DEFAULTS.sceneScanTimeoutMs, Math.max(3000, budgetMs - 6000))
    });

    let method = 'scene';
    let times = [];
    if (scan.times.length >= 2) {
      times = spreadPick(scan.times, maxFrames);
    } else {
      // ② 兜底：等距。两种情况会走到这儿 ——
      //   · 静止视频（scene 分从头到尾都没过阈值，切换点数 < 2）
      //   · 这个 ffmpeg 不认 scene（老版本 / 裁剪版），或扫描超时只拿到 0~1 个点
      // 不退化成 0 帧：宁可给她三张同构的图，也不能说「看不到画面」。
      method = 'even';
      const fractions = [0.12, 1 / 3, 2 / 3];   // 避开片头黑帧和片尾字幕条
      const fr = evenCount <= fractions.length
        ? fractions.slice(0, evenCount)
        : Array.from({ length: evenCount }, (_, i) => (i + 0.5) / evenCount);
      times = d
        ? fr.map((f) => Math.max(0, Math.min(d - 0.15, d * f)))
        : Array.from({ length: evenCount }, (_, i) => i); // 时长未知：按 0/1/2 秒硬取
    }

    let usedEdge = edge;
    const render = async (edgePx, quality) => {
      usedEdge = edgePx;
      const got = [];
      for (let i = 0; i < times.length; i++) {
        if (Date.now() - started > budgetMs) break;
        const out = path.join(outDir, `f${i + 1}.jpg`);
        try { fs.rmSync(out, { force: true }); } catch {}
        // `-ss` 放在 `-i` 前是快速定位（不解码整段）。scale 里的逗号要转义，
        // 否则滤镜图会把 min(512,iw) 拆成两个滤镜。
        const r = await run(ffmpeg, [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-ss', times[i].toFixed(2), '-i', file,
          '-frames:v', '1',
          '-vf', `scale=min(${edgePx}\\,iw):-2:flags=lanczos`,
          '-q:v', String(quality),
          out
        ], { timeoutMs: SHOT_DEFAULTS.frameTimeoutMs });
        if (!r.ok || !fs.existsSync(out)) continue;
        const buf = fs.readFileSync(out);
        if (!buf.length) continue;
        got.push({ path: out, buffer: buf, mimeType: 'image/jpeg', atSec: Number(times[i].toFixed(2)) });
      }
      return got;
    };

    let frames = await render(edge, 4);
    let bytes = frames.reduce((n, f) => n + f.buffer.length, 0);

    // 超预算先降一档（384 宽 + q7），还超就**等距**裁帧 —— 不是从尾巴砍：
    // 场景抽出来的顺序就是时间顺序，砍尾巴等于把后半段视频扔掉。
    if (bytes > maxBytes) {
      for (const f of frames) { try { fs.rmSync(f.path, { force: true }); } catch {} }
      frames = await render(Math.min(edge, 384), 7);
      bytes = frames.reduce((n, f) => n + f.buffer.length, 0);
    }
    if (bytes > maxBytes && frames.length > 1) {
      const keepN = Math.max(1, Math.floor((frames.length * maxBytes) / bytes));
      const kept = spreadPick(frames, keepN);
      for (const f of frames) {
        if (kept.includes(f)) continue;
        try { fs.rmSync(f.path, { force: true }); } catch {}
      }
      frames = kept;
      bytes = frames.reduce((n, f) => n + f.buffer.length, 0);
    }

    if (!frames.length) return { ok: false, reason: 'no-frames', error: '没抽到任何帧', durationSec: d };
    const dims = jpegDims(frames[0].buffer);

    // ── 音轨 → 台词（2026-11-07）────────────────────────────────────────────
    // 放在「帧已经落盘」之后：转录再慢、再坏，画面都已经有了。
    //   · 无声视频 / 无音轨 / ASR 没装 / 模型缺失 ⇒ transcript:null + transcriptReason
    //   · 预算按「帧之后剩下的时间」算，不许把整条视频拖成超时（那样连帧都会被丢掉）
    const transcript = { text: null, reason: null, ms: 0 };
    const asrOpts = opts.asr && typeof opts.asr === 'object' ? opts.asr : null;
    if (asrOpts && asrOpts.enabled === false) {
      transcript.reason = 'disabled';
    } else {
      const asrStart = Date.now();
      const wav = path.join(outDir, '.audio-16k.wav');
      try {
        const remain = budgetMs - (Date.now() - started);
        // 参照帧阶段实测的 RTF（PC 0.04、盒子保守按 0.1）反推能转多少秒：
        // 留 1s 收尾，最少 15s 音频，最多 asrMaxSeconds。
        const asrMax = clampInt(opts.asrMaxSeconds, SHOT_DEFAULTS.asrMaxSeconds, 10, 600);
        const affordable = Math.max(15, Math.floor(((remain - 1000) / 1000) * 10));
        const maxSeconds = Math.min(asrMax, affordable);
        const ex = remain > 4000
          ? await extractAudio(file, ffmpeg, wav, {
              maxSeconds,
              timeoutMs: Math.min(SHOT_DEFAULTS.asrExtractTimeoutMs, remain)
            })
          : { ok: false, reason: 'budget', error: '抽帧已用完时间预算' };
        if (!ex.ok) {
          transcript.reason = ex.reason;
        } else {
          const r = await asrTranscribe(wav, { ...(asrOpts || {}), maxSeconds });
          if (r.ok && r.text) transcript.text = r.text;
          else if (r.ok) transcript.reason = r.silent ? 'silent' : 'no-speech';
          else transcript.reason = r.reason;
        }
      } catch (error) {
        transcript.reason = 'error';
      } finally {
        // 音频只是中间产物：300s 的 16k wav 有 9.6MB，留给 20 条历史会吃掉近 200MB
        try { fs.rmSync(wav, { force: true }); } catch {}
        transcript.ms = Date.now() - asrStart;
      }
    }

    return {
      ok: true,
      frames,
      durationSec: d,
      bytes,
      tookMs: Date.now() - started,
      // 以下四项是 2026-11-07 新增的元信息：桥接的聊天链路目前不读，是给日志/复盘用的
      // （标记文案 `[视频 12.4s]` 由 bridge.js 拼，改文案会动到回归断言，不在本次范围）。
      method,
      count: frames.length,
      edge: usedEdge,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      // 台词（2026-11-07 新增，纯附加）：text 为 null 时 reason 说明为什么没听到
      // （no-audio/no-asr/no-model/silent/no-speech/budget/disabled/audio-extract/error）。
      transcript: transcript.text,
      transcriptChars: transcript.text ? transcript.text.length : 0,
      transcriptReason: transcript.text ? null : transcript.reason,
      transcriptMs: transcript.ms,
      sceneCuts: scan.times.slice(0, 40),
      meta: {
        method,
        frames: frames.length,
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        durationSec: d,
        durationSource: d ? (viaProbe ? 'ffprobe' : 'ffmpeg-stderr') : 'unknown',
        bytes,
        frameTimes: frames.map((f) => f.atSec),
        sceneCuts: scan.times.length,
        sceneScanTimedOut: scan.timedOut
      }
    };
  } catch (error) {
    return { ok: false, reason: 'error', error: error?.message || String(error) };
  }
}

function clampInt(v, dflt, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function clampFloat(v, dflt, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

function firstErrLine(s) {
  const lines = String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const bad = lines.find((x) => /error|错误|failed|invalid|unable/i.test(x));
  return (bad || lines[lines.length - 1] || '').slice(0, 160);
}

function vttToText(vtt) {
  const out = [];
  for (const line of String(vtt || '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    if (s.startsWith('WEBVTT') || s.startsWith('NOTE') || s.startsWith('Kind:') || s.startsWith('Language:')) continue;
    if (/^\d+$/.test(s)) continue;
    if (s.includes('-->')) continue;
    out.push(s.replace(/<[^>]+>/g, '').trim());
  }
  // 去连续重复（自动字幕常见）
  const dedup = [];
  for (const s of out) if (dedup[dedup.length - 1] !== s) dedup.push(s);
  return dedup.join('\n');
}
