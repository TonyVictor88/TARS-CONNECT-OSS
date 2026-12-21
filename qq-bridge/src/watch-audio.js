/**
 * 陪看台词（桥接侧）：启停常研录音器 + 把最近几片录音转成文字喂给模型。
 *
 * 为什么这么拆（2026-11-07 定，别合回去）：
 *   · **采集**（`tools/audio-loop/recorder.py`）已经端到端验收过：WASAPI loopback 常驻、
 *     15 秒一片 16k 单声道 wav、只留最近 6 片、写盘 `.part` → `os.replace` 原子替换。
 *     它比自己在本模块里再拼一遍 PyAudio 稳得多 —— 那边是纯标准库 + PyAudioWPatch，
 *     这边只负责「拉起来 / 关掉 / 读产物」。
 *   · **ASR**（`asr.js`）已经在进程内跑 SenseVoice，24 秒音频 2.79 秒转完，契约是永不抛。
 *   · 所以本模块只有四件事：包一个子进程、维护一小张分片表、按文件名缓存转写结果、
 *     **转写前把电平拉正**（loopback 采到的对白常常只有满量程 10%，直接喂 SenseVoice 会掉字）。
 *
 * 硬约束（破一条就出事）：
 *   ① 子进程必须 `windowsHide:true` + `creationFlags:0x08000000`（CREATE_NO_WINDOW）：
 *      桥是藏在后台跑的，弹一个 python 黑框跟"没有控制台窗口"的项目规矩直接冲突。
 *   ② `detached:false`：桥退出录音器要跟着退，不能留一个幽灵进程继续吃 CPU。
 *   ③ **stdout 必须有人消费**：python 每片打一行 JSON，管道写满（~64KB）子进程就卡死
 *      —— 表现为「录音突然停了，日志里什么都没说」。
 *   ④ 所有导出函数**永不抛异常**：音频是锦上添花，坏了最多这一跳没台词，绝不能拖垮陪看。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { transcribe } from './asr.js';

const CREATE_NO_WINDOW = 0x08000000;
const SEG_RE = /^seg-(\d{8})-(\d{6})\.wav$/;
const SEG_KEEP_IN_MEM = 20;      // 内存里留最近 20 条分片信息（诊断用，不落盘）
const CACHE_LIMIT = 240;         // 转写缓存上限：15 秒一片 = 1 小时 240 片
const SEGMENTS_MAX = 4;          // 一拍最多带 4 片（再多提示词会变长，收益也递减）

// 归一化参数（2026-11-07 实测：loopback 采到的对白峰值只有满量程 10%，SenseVoice 识别率明显掉）。
const FULL_SCALE = 32767;
const ASR_TARGET_PEAK = Math.round(FULL_SCALE * 0.85);   // 拉到这里就够，别贴着 0 dBFS
const ASR_LOUD_ENOUGH = Math.round(FULL_SCALE * 0.5);    // 本来就有 -6 dBFS 以上就别再动
const ASR_SILENCE_PEAK = 200;                            // 低于此峰值判纯静音，不转写
const ASR_MAX_GAIN = 8;                                  // +18 dB 封顶，别把底噪拉成噪音

const state = {
  child: null,
  pid: 0,
  device: '',
  rate: 0,
  channels: 0,
  outDir: '',
  startedAt: 0,
  segments: [],     // [{seg, seconds, peak, silentRun, at}]
  lastPeak: 0,
  lastError: '',
  stopping: false
};

// 按文件名缓存转写结果：同一片只转一次。桥跑几小时，每片 3 秒的账不能每跳都付一遍。
const transcriptCache = new Map();

function defaultStateDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state');
}

/** cfg 既可以是 `socialV2.see.watch.audio` 本身，也可以是包着它的对象。 */
function audioOf(cfg) {
  if (cfg && typeof cfg === 'object' && cfg.audio && typeof cfg.audio === 'object') return cfg.audio;
  return cfg && typeof cfg === 'object' ? cfg : {};
}

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function pidFileOf(cfg) {
  return path.join(String(cfg.stateDir || defaultStateDir()), 'watch-audio.pid');
}

function readPid(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isFinite(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);   // 只探活，不发信号
    return true;
  } catch (error) {
    return error?.code === 'EPERM';   // 有进程但没权限 ⇒ 仍算活着
  }
}

/**
 * 上次桥是被硬杀的话，pid 文件会留下来、录音器还在跑。
 * 不先清掉就再起一个 ⇒ 两个进程抢同一个 outDir，分片名会撞、磁盘翻倍。
 */
function killStale(cfg) {
  const file = pidFileOf(cfg);
  const pid = readPid(file);
  if (pid && pid !== state.pid && isAlive(pid)) {
    try { process.kill(pid); } catch { /* 关不掉就交给下一次，不让它挡住启动 */ }
  }
  try { fs.rmSync(file, { force: true }); } catch { /* 删不掉也无所谓，启动时会覆盖 */ }
}

function pushSegment(entry) {
  state.segments.push(entry);
  if (state.segments.length > SEG_KEEP_IN_MEM) state.segments = state.segments.slice(-SEG_KEEP_IN_MEM);
  if (Number.isFinite(Number(entry.peak))) state.lastPeak = Number(entry.peak);
}

function handleStdoutLine(line) {
  const raw = String(line ?? '').trim();
  if (!raw.startsWith('{')) return;
  let json;
  try { json = JSON.parse(raw); } catch { return; }
  if (!json || typeof json !== 'object') return;
  if (json.ok === true && json.device) {
    // 第一行：设备信息
    state.device = String(json.device || '');
    state.rate = Number(json.rate) || 0;
    state.channels = Number(json.channels) || 0;
    return;
  }
  if (json.seg) {
    pushSegment({
      seg: String(json.seg),
      seconds: Number(json.seconds) || 0,
      peak: Number(json.peak) || 0,
      silentRun: Number(json.silentRun) || 0,
      at: Date.now()
    });
    return;
  }
  if (json.done === true) {
    state.lastError = '';
    return;
  }
  if (json.ok === false) state.lastError = String(json.why || '录音器报错');
}

/**
 * 启动录音子进程。已在跑就幂等返回（同一轮陪看里被重复调用不会起第二个）。
 * @returns {{ok:true, running:true, pid:number, device:string, rate:number, channels:number, already?:true}
 *          | {ok:false, reason:string}}
 */
export function startWatchAudio(cfg) {
  try {
    const audio = audioOf(cfg);
    if (audio.enabled === false) return { ok: false, reason: 'disabled' };
    if (state.child && state.child.exitCode === null && !state.child.killed) {
      return { ok: true, running: true, already: true, pid: state.pid, device: state.device, rate: state.rate, channels: state.channels };
    }

    const pythonPath = String(audio.pythonPath || '').trim();
    const scriptPath = String(audio.scriptPath || '').trim();
    const outDir = String(audio.outDir || '').trim();
    if (!pythonPath || !scriptPath || !outDir) return { ok: false, reason: '配置不全（pythonPath / scriptPath / outDir）' };
    if (!fs.existsSync(pythonPath)) return { ok: false, reason: `python 不存在：${pythonPath}` };
    if (!fs.existsSync(scriptPath)) return { ok: false, reason: `录音器不存在：${scriptPath}` };

    try { fs.mkdirSync(outDir, { recursive: true }); } catch (error) {
      return { ok: false, reason: `建不了目录 ${outDir}：${error?.message ?? error}` };
    }

    killStale(audio);

    const sec = num(audio.segmentSeconds, 15, 5, 60);
    const keep = num(audio.keep, 6, 1, 60);

    // 🔴 windowsHide + CREATE_NO_WINDOW 两个都要：单用 windowsHide 在从 cmd 拉起的桥上
    //    仍会闪一下控制台窗口（项目硬规矩：没有控制台窗口）。
    const child = spawn(
      pythonPath,
      [scriptPath, '--out-dir', outDir, '--segment-seconds', String(sec), '--keep', String(keep)],
      {
        windowsHide: true,
        // detached:false —— 父进程死，子进程跟着死；24/7 的桥不需要孤儿录音器。
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        creationFlags: CREATE_NO_WINDOW
      }
    );

    state.child = child;
    state.pid = Number(child.pid) || 0;
    state.outDir = outDir;
    state.device = '';
    state.rate = 0;
    state.channels = 0;
    state.startedAt = Date.now();
    state.segments = [];
    state.lastPeak = 0;
    state.lastError = '';
    state.stopping = false;
    transcriptCache.clear();

    try { fs.writeFileSync(pidFileOf(audio), String(state.pid), 'utf8'); } catch { /* pid 文件写不了不影响录音 */ }

    // ④ stdout 必须消费到底：readline 逐行读，行尾 CRLF 一起吃掉。
    try {
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', handleStdoutLine);
      rl.on('error', () => { /* 读流出问题不该把桥带崩 */ });
    } catch (error) {
      state.lastError = `stdout 读不了：${error?.message ?? error}`;
    }
    // stderr 同样要读掉（python 的 traceback 在这里）。只留最后一行，够排查。
    try {
      const rlErr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
      rlErr.on('line', (line) => {
        const text = String(line ?? '').trim();
        if (text) state.lastError = text.slice(0, 200);
      });
      rlErr.on('error', () => {});
    } catch { /* 忽略 */ }

    child.on('error', (error) => {
      state.lastError = `录音器启动失败：${error?.message ?? error}`;
      if (state.child === child) { state.child = null; state.pid = 0; }
    });
    child.on('exit', (code, signal) => {
      if (state.child === child) {
        state.child = null;
        state.pid = 0;
        if (!state.stopping && code !== 0 && code !== null) {
          state.lastError = state.lastError || `录音器异常退出（code=${code}${signal ? ` signal=${signal}` : ''}）`;
        }
      }
    });

    return { ok: true, running: true, pid: state.pid, device: state.device, rate: state.rate, channels: state.channels };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

/** 停录音器、删 pid 文件。幂等：没在跑时返回 `{ok:true, stopped:false}`。 */
export function stopWatchAudio(cfg) {
  const audio = audioOf(cfg);
  let stopped = false;
  try {
    const child = state.child;
    const pid = state.pid || child?.pid || 0;
    state.stopping = true;
    if (child && child.exitCode === null) {
      try { child.kill(); stopped = true; } catch { /* 已经死了 */ }
    }
    // pid 文件里的进程也要收：子进程可能已经被系统回收、但 pid 文件还指着旧号。
    if (pid) {
      try { process.kill(pid); stopped = true; } catch { /* 不存在就算了 */ }
    }
  } catch { /* 停不掉也不能抛 */ } finally {
    state.child = null;
    state.pid = 0;
    state.stopping = false;
    try { fs.rmSync(pidFileOf(audio), { force: true }); } catch { /* 删不掉不影响 */ }
  }
  return { ok: true, stopped };
}

/** 状态快照（给 HTTP / 日志 / 自检看）。永不抛。 */
export function watchAudioStatus(cfg) {
  try {
    const audio = audioOf(cfg);
    const running = !!(state.child && state.child.exitCode === null && !state.child.killed);
    return {
      running,
      pid: running ? state.pid : 0,
      device: state.device,
      rate: state.rate,
      channels: state.channels,
      outDir: state.outDir || String(audio.outDir || ''),
      startedAt: state.startedAt,
      lastPeak: state.lastPeak,
      error: state.lastError,
      // 最近的分片（内存环形表，最多 20 条）：排查「到底有没有在落片」用。
      segments: state.segments.slice()
    };
  } catch (error) {
    return { running: false, pid: 0, device: '', rate: 0, channels: 0, outDir: '', startedAt: 0, lastPeak: 0, error: String(error?.message ?? error), segments: [] };
  }
}

/** `seg-20261107-165247.wav` → `16:52:47`。解析不出来给空串（不编时间）。 */
function stampOf(name) {
  const m = SEG_RE.exec(String(name || ''));
  if (!m) return '';
  const hh = m[2].slice(0, 2);
  const mm = m[2].slice(2, 4);
  const ss = m[2].slice(4, 6);
  return `${hh}:${mm}:${ss}`;
}

function pruneCache() {
  while (transcriptCache.size > CACHE_LIMIT) {
    const oldest = transcriptCache.keys().next();
    if (oldest.done) break;
    transcriptCache.delete(oldest.value);
  }
}

/**
 * 最小 wav 读取：只认 16k 单声道 16bit PCM（recorder.py 的产物）。
 * 别的格式一律放弃归一化，走原文件 —— 宁可电平低，也不能读错格式。
 */
function readPcm16Wav(buf) {
  if (buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let fmt = null;
  let data = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > buf.length) return null;
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14)
      };
    } else if (id === 'data') {
      data = buf.subarray(body, Math.min(body + size, buf.length));
    }
    if (fmt && data) break;
    off = body + size + (size & 1);   // RIFF 块按偶数字节对齐
  }
  if (!fmt || !data) return null;
  if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16 || fmt.channels !== 1 || fmt.sampleRate !== 16000) return null;
  return { data };
}

function pcm16Peak(data) {
  let peak = 0;
  for (let i = 0; i + 1 < data.length; i += 2) {
    const v = data.readInt16LE(i);
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  return peak;
}

function writeGainWav(file, data, gain) {
  const pcm = Buffer.allocUnsafe(data.length);
  for (let i = 0; i + 1 < data.length; i += 2) {
    let v = Math.round(data.readInt16LE(i) * gain);
    if (v > 32767) v = 32767;
    else if (v < -32768) v = -32768;
    pcm.writeInt16LE(v, i);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);        // PCM
  header.writeUInt16LE(1, 22);        // mono
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);    // byteRate
  header.writeUInt16LE(2, 32);        // blockAlign
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, pcm]));
}

let gainTempSeq = 0;

/**
 * 把低电平录音拉回正常响度，返回临时 wav 的路径（调用方用完必须删）。
 * 只在「真的偏小」时动手：
 *   · 纯静音（peak < 200）→ `{ok:false, reason:'silent'}`，调用方直接跳过转写；
 *   · 峰值已 ≥ 0.5 满量程 → `{ok:false, reason:'loud'}`，用原文件；
 *   · 其它 → 增益 = 0.85 / (peak/满量程)，上限 ×8，写临时文件。
 * 任何失败都返回 `{ok:false}`，调用方降级用原文件 —— 归一化绝不能成为台词消失的理由。
 *
 * @param {string} wavPath
 * @param {{tmpDir?:string}} opts
 * @returns {{ok:true,path:string,peak:number,gain:number}|{ok:false,reason:string,peak?:number,error?:string}}
 */
export function normalizeWavForAsr(wavPath, opts = {}) {
  try {
    const file = String(wavPath || '');
    if (!file) return { ok: false, reason: 'no-file' };
    const wav = readPcm16Wav(fs.readFileSync(file));
    if (!wav) return { ok: false, reason: 'unsupported' };
    const peak = pcm16Peak(wav.data);
    if (peak < ASR_SILENCE_PEAK) return { ok: false, reason: 'silent', peak };
    if (peak >= ASR_LOUD_ENOUGH) return { ok: false, reason: 'loud', peak };
    const gain = Math.min(ASR_MAX_GAIN, ASR_TARGET_PEAK / peak);
    if (!(gain > 1.05)) return { ok: false, reason: 'loud', peak };

    const dir = String(opts.tmpDir || os.tmpdir());
    gainTempSeq += 1;
    const temp = path.join(dir, `qq-asr-gain-${process.pid}-${Date.now()}-${gainTempSeq}.wav`);
    writeGainWav(temp, wav.data, gain);
    return { ok: true, path: temp, peak, gain: Math.round(gain * 100) / 100 };
  } catch (error) {
    return { ok: false, reason: 'error', error: String(error?.message ?? error) };
  }
}

/**
 * 取最近几片录音转成台词。
 *
 * 🔴 **跳过最新那一片**：它可能刚好在"上一片刚闭合、这一片刚开始写"的边界上。
 *    原子替换已经保证不会读到半截文件，但跳一片能让「台词比画面晚 15 秒」这件事
 *    变成稳定的语义，而不是随运气在 0~15 秒之间浮动。
 *
 * @param {string} dir 录音器 outDir
 * @param {{segments?:number, timeoutMs?:number}} opts
 *        segments  取几片（默认 2，最多 4）
 *        timeoutMs 整次读取的总预算（默认 0 = 不限；调用方一般给 8000）
 * @returns {Promise<Array<{name:string, at:string, text:string}>>} 按时间从早到晚；失败给空数组
 */
export async function readRecentDialogue(dir, opts = {}) {
  const started = Date.now();
  try {
    const folder = String(dir || '').trim();
    if (!folder) return [];
    const want = num(opts.segments, 2, 1, SEGMENTS_MAX);
    const budget = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;

    let names;
    try { names = fs.readdirSync(folder); } catch { return []; }
    const files = [];
    for (const name of names) {
      if (!SEG_RE.test(name)) continue;
      let mtime = 0;
      try { mtime = fs.statSync(path.join(folder, name)).mtimeMs || 0; } catch { continue; }
      files.push({ name, mtime });
    }
    if (!files.length) return [];
    // 按 mtime 从新到旧；mtime 相同（同一秒内）就退回文件名排序 —— 文件名本身就带秒。
    files.sort((a, b) => (b.mtime - a.mtime) || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));

    // 丢掉最新那一片（见上面的 🔴），剩下的按时间从早到晚排好再取最近的 N 片。
    const usable = files.slice(1).slice(0, want).reverse();

    const rows = [];
    for (const file of usable) {
      if (budget && Date.now() - started > budget) break;   // 预算用完：这一跳就少说一片，不硬等
      const full = path.join(folder, file.name);
      let hit = transcriptCache.get(file.name);
      if (!hit) {
        // 先看电平：纯静音直接判掉，偏小的拉回正常响度再转（临时文件用完立刻删）。
        const norm = normalizeWavForAsr(full);
        let res = null;
        if (norm.reason === 'silent') {
          res = { ok: true, text: '', silent: true };
        } else {
          try { res = await transcribe(norm.ok ? norm.path : full); } catch { res = null; }
          if (norm.ok) {
            try { fs.rmSync(norm.path, { force: true }); } catch { /* 删不掉只是多个临时文件，下次也能再删 */ }
          }
        }
        // 失败的也缓存：坏片每跳都重试一次 3 秒，等于白烧 CPU。
        hit = {
          ok: res?.ok === true,
          text: res?.ok === true ? String(res.text || '').trim() : '',
          silent: res?.silent === true
        };
        transcriptCache.set(file.name, hit);
        pruneCache();
      }
      const text = String(hit.text || '').replace(/\s+/g, ' ').trim();
      if (!hit.ok || hit.silent || !text) continue;
      rows.push({ name: file.name, at: stampOf(file.name), text });
    }
    return rows;
  } catch {
    return [];
  }
}

/** 自检/测试用：清缓存与内存表（不动子进程）。 */
export function resetWatchAudio() {
  transcriptCache.clear();
  state.segments = [];
  state.lastPeak = 0;
  state.lastError = '';
}
