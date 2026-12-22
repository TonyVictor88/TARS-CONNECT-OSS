/**
 * 陪看字幕 OCR（桥接侧）：拉起常驻 OCR 子进程 + 每 1.5 秒把屏幕字幕条读成文字 + 记台账。
 *
 * 为什么要有它（2026-11-07 定）：
 *   · 视觉模型每跳都在猜「剧情走到哪」，token 贵而且字幕小字常看不清；
 *   · 而屏幕上的字幕是**现成的文字**，OCR 一遍就是 100 毫秒的纯 CPU 活。
 *   ⇒ 字幕流（带时间戳）是「剧情走到哪」最便宜的证据，也顺带给听写的同音错做校正。
 *
 * 和 watch-audio.js 的分工完全对称：
 *   · 采集 = 一个常驻 python（`tools/subtitle-ocr/ocr.py`），stdin 收图片路径、stdout 回一行 JSON；
 *   · 本模块只负责「裁字幕条 / 发路径 / 收 JSON / 去重 / 落台账」；
 *   · see.js 只负责把 readRecentSubtitles 的结果拼进提示词（纯函数，不碰 IO）。
 *
 * 硬约束（破一条就出事）：
 *   ① 子进程 `windowsHide:true` + `creationFlags:CREATE_NO_WINDOW`：桥是后台跑的，不许弹黑框。
 *   ② `detached:false`：桥退出 OCR 必须跟着退，不能留幽灵进程吃 CPU。
 *   ③ **stdout 必须消费到底**：不走 readline 的话管道写满（~64KB）子进程会卡死。
 *   ④ 所有导出函数**永不抛**：字幕是锦上添花，坏了最多这一跳没字幕，绝不能拖垮陪看。
 *   ⑤ 不碰 GPU：RapidOCR 走 onnxruntime 的 CPU EP（ocr.py 里 use_cuda 恒 false）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const CREATE_NO_WINDOW = 0x08000000;
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUBS_DIR_NAME = 'watch-subs';
const DEFAULT_FFMPEG = path.resolve(PROJECT_ROOT, '..', 'tools', 'ffmpeg', 'ffmpeg.exe');
const DEFAULT_PYTHON = 'E:\\APPS\\PHP\\python.exe';
const CROP_RE = /^\d{1,5}:\d{1,5}:\d{1,5}:\d{1,5}$/;
const RUN_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const OCR_TIMEOUT_MS = 4000;        // 单张图的 OCR 上限：100ms 是常态，4 秒还没回就是卡死了
const CAPTURE_TIMEOUT_MS = 6000;    // 单帧抓屏上限（gdigrab 起进程约 0.3~1.2s）
const MAX_RESTARTS = 3;             // 最多退避重启 3 次，之后这一轮就放弃 OCR（只打日志）
const FRAME_WIDTH = 1280;           // see.js 抓取整帧的统一宽度（FRAME_WIDTH），回退裁剪按比例换算要用
const STRIP_WIDTH = 1280;           // 字幕条统一缩到 1280 宽再 OCR（够看清中文，也够快）
const SUB_LINES_MAX = 3;            // 一帧最多取几行（字幕一行，最多两行 + 一行兜底）
const SUB_TEXT_MAX = 120;           // 一句话的上限：字幕再长也长不过这个数，超了是识别错。

/**
 * 字幕条默认区域：**相对 see.crop 的比例**。
 * 从 0.80 高度起取 0.16 —— V 播放器 / 网页播放器 / B 站的字幕都落在画面最下面这 16% 里，
 * 而 0.80 以上留给画面，避免把弹幕、UI 按钮、进度条一起读进来（见 readRecentSubtitles 的验收）。
 * 不写死像素：换机器、换分辨率、换 see.crop 都不用改这个数。
 */
const DEFAULT_REGION = Object.freeze({ x: 0.06, y: 0.80, w: 0.88, h: 0.16 });

export const DEFAULT_SUBTITLE_CONFIG = Object.freeze({
  enabled: true,
  intervalMs: 1500,
  region: DEFAULT_REGION,
  minScore: 0.6,
  // 空 = 运行时探测（见 resolvePython）。config 里显式写死就照写的用。
  pythonPath: '',
  // 空 = <项目根>/tools/subtitle-ocr/ocr.py
  scriptPath: '',
  keepLines: 2000,
  // 常驻抓屏（2026-11-07 晚）：一个 ffmpeg 一直抓字幕条，按 intervalMs 从流里取最新一帧。
  // false ⇒ 退回原来的「每拍 spawn 一个 ffmpeg 抓全屏再裁」老路径（出事时一键退回用）。
  persistentCapture: true
});

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function intIn(value, fallback, min, max) {
  return Math.round(num(value, fallback, min, max));
}

/** 区域归一化：全非法字段各自回默认，绝不因为一个数写错就整块不工作。 */
function normalizeRegion(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const x = num(src.x, DEFAULT_REGION.x, 0, 0.98);
  const y = num(src.y, DEFAULT_REGION.y, 0, 0.98);
  const w = num(src.w, DEFAULT_REGION.w, 0.02, 1);
  const h = num(src.h, DEFAULT_REGION.h, 0.02, 1);
  // 右边/下边越界就削宽高（而不是把 x/y 挪走：字幕的位置比尺寸更该保持）。
  return { x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) };
}

/**
 * `socialV2.see.watch.subtitle` 归一化。缺字段一律回默认（enabled 默认**开**）。
 * 注意：默认值写在这里，config.json 里配不配都能跑；配了就以配置为准。
 */
export function normalizeSubtitleConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: src.enabled !== false,
    intervalMs: intIn(src.intervalMs, DEFAULT_SUBTITLE_CONFIG.intervalMs, 500, 10000),
    region: normalizeRegion(src.region),
    minScore: num(src.minScore, DEFAULT_SUBTITLE_CONFIG.minScore, 0, 1),
    pythonPath: String(src.pythonPath ?? '').trim(),
    scriptPath: String(src.scriptPath ?? '').trim(),
    keepLines: intIn(src.keepLines, DEFAULT_SUBTITLE_CONFIG.keepLines, 50, 20000),
    persistentCapture: src.persistentCapture !== false
  };
}

function resolvePython(cfg) {
  const explicit = String(cfg?.pythonPath || process.env.SUBTITLE_OCR_PYTHON || '').trim();
  if (explicit) return explicit;
  try {
    if (fs.statSync(DEFAULT_PYTHON).isFile()) return DEFAULT_PYTHON;
  } catch { /* 没有就用 PATH 里的 python */ }
  return 'python';
}

function resolveScript(cfg) {
  const explicit = String(cfg?.scriptPath || '').trim();
  if (explicit) return explicit;
  // 工具脚本跟 qq-bridge 是**兄弟目录**（与 tools/audio-loop/recorder.py 同一套布局）：
  //   默认找 <项目根>/../tools/subtitle-ocr/ocr.py，找不到再退回 <项目根>/tools/…（兼容有人把它塞进仓库）。
  const sibling = path.resolve(PROJECT_ROOT, '..', 'tools', 'subtitle-ocr', 'ocr.py');
  if (fs.existsSync(sibling)) return sibling;
  return path.join(PROJECT_ROOT, 'tools', 'subtitle-ocr', 'ocr.py');
}

function resolveFfmpeg(explicit) {
  const fromCfg = String(explicit || process.env.FFMPEG_PATH || '').trim();
  if (fromCfg) return fromCfg;
  try {
    if (fs.statSync(DEFAULT_FFMPEG).isFile()) return DEFAULT_FFMPEG;
  } catch { /* 没有就交给 PATH */ }
  return 'ffmpeg';
}

function stateDir() {
  return path.join(PROJECT_ROOT, 'state');
}

function subsDir() {
  return path.join(stateDir(), SUBS_DIR_NAME);
}

function ledgerFileOf(runId) {
  return path.join(subsDir(), `${runId}.jsonl`);
}

/**
 * 字幕条在 `see.crop` 里的绝对裁剪矩形，返回 ffmpeg 的 `W:H:X:Y`。
 * `see.crop` 的口径是 `W:H:X:Y`（宽:高:左上x:左上y）；region 是相对它的比例。
 * 解析不出来返回空串（调用方据此跳过这一拍，而不是抓一块错的区域）。
 */
export function subtitleStripCrop(crop, region) {
  const head = String(crop || '').trim();
  if (!CROP_RE.test(head)) return '';
  const [w, h, x, y] = head.split(':').map((part) => Number.parseInt(part, 10));
  if (w < 2 || h < 2) return '';
  const r = normalizeRegion(region);
  const sx = x + Math.min(w - 2, Math.round(w * r.x));
  const sy = y + Math.min(h - 2, Math.round(h * r.y));
  const sw = Math.max(2, Math.min(w - (sx - x), Math.round(w * r.w)));
  const sh = Math.max(2, Math.min(h - (sy - y), Math.round(h * r.h)));
  return `${sw}:${sh}:${sx}:${sy}`;
}

/**
 * 把「全屏坐标系」的裁剪矩形折算到已缩放帧的坐标系。
 *
 * 回退路径拿到的 opts.frameBuffer 是 see.js 这一跳抓的整帧：
 *   crop=<seeCrop>,scale=1280:-1 —— 已按 seeCrop 裁过、又缩到 FRAME_WIDTH 宽。
 * 而 captureSubtitleStrip 收到的 crop 仍是全屏坐标，直接套到这张缩小帧上会越界
 * （实测 seeCrop=2560:1440:0:0 ⇒ 字幕条 x=154,w=2253，帧却只有 1280 宽 ⇒ 裁剪失败）。
 * 这里按 seeCrop → 帧的比例换算并夹到帧内，纯函数、无 IO。
 *
 * @param {string} crop  全屏坐标下的字幕条矩形 w:h:x:y
 * @param {string} baseCrop  seeCrop（整帧裁剪原点/尺寸）w:h:x:y
 * @param {number} frameWidth  帧宽（FRAME_WIDTH=1280）
 * @returns {string} 帧坐标下的矩形；入参非法时原样返回 crop
 */
export function scaleCropForFrame(crop, baseCrop, frameWidth = 1280) {
  const c = String(crop || '').trim();
  const b = String(baseCrop || '').trim();
  if (!CROP_RE.test(c) || !CROP_RE.test(b)) return c;
  const [bw, bh, bx, by] = b.split(':').map((p) => Number.parseInt(p, 10));
  const [w, h, x, y] = c.split(':').map((p) => Number.parseInt(p, 10));
  if (!(bw > 0 && bh > 0 && w > 0 && h > 0)) return c;
  const sx = Number(frameWidth) > 0 ? Number(frameWidth) : 1280;
  const sxs = sx / bw;                    // 横向比例
  const fw = Math.max(2, Math.round(sx));
  const fh = Math.max(2, Math.round(bh * sxs));
  const sys = fh / bh;                    // 纵向比例（与横向一致，单独算避免取整漂移）
  const clamp = (v, hi) => Math.max(0, Math.min(hi, Math.round(v)));
  const outX = clamp((x - bx) * sxs, fw - 2);
  const outY = clamp((y - by) * sys, fh - 2);
  const outW = clamp(w * sxs, fw - outX);
  const outH = clamp(h * sys, fh - outY);
  return `${Math.max(2, outW)}:${Math.max(2, outH)}:${outX}:${outY}`;
}

// ── 子进程 ─────────────────────────────────────────────────────────────────
const proc = {
  child: null,
  pid: 0,
  stopping: false,
  ready: false,
  lastError: '',
  restarts: 0,
  startedAt: 0,
  ocrMs: 0,
  ocrCount: 0,
  pending: new Map(),   // path → {resolve, timer}
  restartTimer: null,
  opts: null,           // {cfg, log}
  dead: false
};

function logger(level, message) {
  const fn = proc.opts?.log;
  if (typeof fn === 'function') {
    try { fn(message); return; } catch { /* 日志坏了不能反噬 */ }
  }
  // 没有注入 logger 时只留 stderr 一行（绝不用 console.log：那会污染 stdout 的日志协议）。
  console.warn(message);
}

function failPendingOcr(why) {
  proc.ready = false;
  for (const [key, item] of proc.pending) {
    clearTimeout(item.timer);
    item.resolve({ ok: false, path: key, why });
  }
  proc.pending.clear();
}

function handleLine(line) {
  const raw = String(line ?? '').trim();
  if (!raw.startsWith('{')) return;
  let json;
  try { json = JSON.parse(raw); } catch { return; }
  if (!json || typeof json !== 'object') return;
  // 常驻工作程序的输出必须与本轮仍在等待的图片匹配。启动通知和迟到行不能充当成功样本。
  const hit = proc.pending.get(json.path);
  if (!hit) return;
  proc.pending.delete(json.path);
  clearTimeout(hit.timer);
  if (json.ok === true && Array.isArray(json.lines)) {
    proc.ready = true;
    proc.lastError = '';
    proc.ocrMs = Number(json.ms) || proc.ocrMs;
    proc.ocrCount += 1;
    proc.restarts = 0;   // 真的出了结果 ⇒ 之前的崩溃计数作废
    hit.resolve(json);
  } else {
    proc.ready = false;
    proc.lastError = String(json.why || 'OCR 返回格式错误').slice(0, 200);
    hit.resolve({ ok: false, why: proc.lastError });
  }
}

/**
 * 台账文件只留最近 20 轮：一轮一个 jsonl（≤2000 行，约 150~250 KB），
 * 留 20 轮够事后排查，又不会一年攒出几百兆。删的是最老的，删除失败不影响采集。
 */
const KEEP_LEDGER_FILES = 20;
let cleanupFailures = 0; // 进程累计，不在状态中暴露帧路径。
function removeSubtitleFile(file) {
  try { fs.unlinkSync(file); } catch (error) {
    if (error.code !== 'ENOENT') cleanupFailures++;
  }
}
function pruneLedgers() {
  try {
    const dir = subsDir();
    const names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
    if (names.length <= KEEP_LEDGER_FILES) return;
    const files = names.map((name) => {
      const full = path.join(dir, name);
      let mtime = 0;
      try { mtime = fs.statSync(full).mtimeMs || 0; } catch { /* 读不到就按最老处理 */ }
      return { full, mtime };
    }).sort((a, b) => b.mtime - a.mtime);
    for (const item of files.slice(KEEP_LEDGER_FILES)) {
      removeSubtitleFile(item.full);
    }
  } catch { /* 目录还没建：第一次跑，没什么可删 */ }
}

function pruneTemp(dir) {  try {
    const names = fs.readdirSync(dir);
    const cutoff = Date.now() - 5 * 60000;
    for (const name of names) {
      if (!/^strip-(?:src-)?\d+-\d+-\d+\.jpg$/.test(name)) continue;
      const full = path.join(dir, name);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) removeSubtitleFile(full);
      } catch { /* 删不掉就留着，下一轮再试 */ }
    }
  } catch { /* 目录不存在也无所谓 */ }
}

/** 起常驻 OCR 进程。已在跑就幂等返回（同一轮里重复调用不会起第二个）。永不抛。 */
export function startSubtitleOcr(cfg, opts = {}) {
  try {
    const conf = normalizeSubtitleConfig(cfg);
    if (conf.enabled === false) return { ok: false, reason: 'disabled' };
    proc.opts = { cfg: conf, log: opts.log };
    if (proc.child && proc.child.exitCode === null && !proc.child.killed) {
      return { ok: true, already: true, pid: proc.pid };
    }
    const pythonPath = resolvePython(conf);
    const scriptPath = resolveScript(conf);
    if (!fs.existsSync(scriptPath)) return { ok: false, reason: `OCR 脚本不存在：${scriptPath}` };

    proc.stopping = false;
    proc.dead = false;
    proc.ready = false;
    proc.lastError = '';

    const args = [scriptPath, '--min-score', String(conf.minScore)];
    // 🔴 windowsHide + CREATE_NO_WINDOW 两个都要：单用 windowsHide 在从 cmd 拉起的桥上
    //    仍会闪一下控制台窗口（项目硬规矩：没有控制台窗口）。
    // 🔴 env 里的两个 PYTHON* 是**编码契约**（2026-11-07 真机事故）：Windows 上 python 的
    //    stdout 默认按 locale（cp936/GBK）编码，Node 按 UTF-8 解 ⇒ 字幕全成「������AI���Ľ���」，
    //    乱码还会进台账、进提示词。ocr.py 里也 reconfigure 了一遍，这里是双保险：
    //    换 python 版本 / 换机器 / 有人在自己的 shell 里改了 PYTHONIOENCODING 都不至于退回去。
    const child = spawn(pythonPath, args, {
      windowsHide: true,
      detached: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      creationFlags: CREATE_NO_WINDOW,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1'
      }
    });
    clearTimeout(proc.restartTimer);
    proc.restartTimer = null;
    proc.child = child;
    proc.pid = Number(child.pid) || 0;
    proc.startedAt = Date.now();

    try {
      // 解码链显式钉成 utf8：读流/readline 只要有一环按平台默认走，中文就会整行坏掉
      // （Windows 的默认代码页不是 UTF-8，别指望它）。与上面 spawn 的 env 是同一件事的两端。
      child.stdout.setEncoding('utf8');
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', line => { if (proc.child === child) handleLine(line); });
      rl.on('error', () => { /* 读流出问题不该把桥带崩 */ });
    } catch (error) {
      proc.lastError = `stdout 读不了：${error?.message ?? error}`;
    }
    try {
      child.stderr.setEncoding('utf8');
      const rlErr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
      rlErr.on('line', (line) => {
        const text = String(line ?? '').trim();
        if (text) logger('warn', `[subocr] ${text.slice(0, 200)}`);
      });
      rlErr.on('error', () => {});
    } catch { /* 忽略 */ }

    child.stdin?.on('error', error => {
      if (proc.child !== child || proc.stopping) return;
      proc.lastError = 'OCR 输入管道失败：' + (error.code || error.name);
      failPendingOcr(proc.lastError);
      // 等原来的工作进程退出后再走退避逻辑，避免重叠启动。
      try { child.kill(); } catch { logger('warn', '[subocr] 关闭失效工作程序失败'); }
    });
    child.on('error', (error) => {
      if (proc.child !== child || proc.stopping) return;
      proc.lastError = `OCR 进程启动失败：${error?.message ?? error}`;
      failPendingOcr(proc.lastError);
      if (child.pid && child.exitCode === null) return;
      proc.child = null;
      proc.pid = 0;
      // 启动失败也算一次失败：走退避重启的同一条路。
      scheduleRestart(`启动失败：${error?.message ?? error}`);
    });
    child.on('exit', (code, signal) => {
      if (proc.child !== child) return;
      proc.child = null;
      proc.pid = 0;
      failPendingOcr('OCR 进程退出');
      if (proc.stopping) return;
      proc.lastError = proc.lastError || `OCR 进程异常退出（code=${code}${signal ? ` signal=${signal}` : ''}）`;
      scheduleRestart(proc.lastError);
    });

    return { ok: true, pid: proc.pid, pythonPath, scriptPath };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

function scheduleRestart(why) {
  if (proc.stopping || proc.dead) return;
  if (!proc.opts?.cfg) return;
  proc.restarts += 1;
  if (proc.restarts > MAX_RESTARTS) {
    proc.dead = true;
    logger('warn', `[subocr] 重启 ${MAX_RESTARTS} 次仍失败，这一轮不再采集字幕（陪看不受影响）：${why}`);
    return;
  }
  const delay = 1000 * 2 ** (proc.restarts - 1);   // 1s / 2s / 4s
  logger('warn', `[subocr] OCR 进程需要重启（第 ${proc.restarts} 次，${delay}ms 后）：${why}`);
  clearTimeout(proc.restartTimer);
  proc.restartTimer = setTimeout(() => {
    proc.restartTimer = null;
    // 退避期间陪看可能已经结束：opts 被停掉了就什么都不做，绝不能在结束后又拉一个 python 起来。
    if (proc.stopping || proc.dead || !proc.opts) return;
    const res = startSubtitleOcr(proc.opts.cfg, { log: proc.opts.log });
    if (res.ok) logger('warn', `[subocr] OCR 进程已重新拉起：pid=${res.pid}`);
    else {
      proc.lastError = String(res.reason || '重启失败');
      scheduleRestart(proc.lastError);
    }
  }, delay);
  proc.restartTimer.unref?.();
}

/** 停 OCR 子进程。幂等：没在跑时返回 `{ok:true, stopped:false}`。永不抛。 */
export function stopSubtitleOcr() {
  let stopped = false;
  try {
    proc.stopping = true;
    clearTimeout(proc.restartTimer);
    proc.restartTimer = null;
    const child = proc.child;
    if (child && child.exitCode === null) {
      try { child.kill(); stopped = true; } catch { /* 已经死了 */ }
    }
    if (proc.pid) {
      try { process.kill(proc.pid); stopped = true; } catch { /* 不存在就算了 */ }
    }
    failPendingOcr('已停止');
  } catch { /* 停不掉也不能抛 */ } finally {
    proc.child = null;
    proc.pid = 0;
    proc.ready = false;
    proc.restarts = 0;
    proc.dead = false;
    proc.stopping = false;
    // 清掉 opts：退避重启的定时器醒来时看到它为空就知道「这一轮已经收了」。
    proc.opts = null;
  }
  return { ok: true, stopped };
}

/** 状态快照（给日志 / 排查看）。永不抛。 */
export function subtitleOcrStatus() {
  try {
    return {
      running: !!(proc.child && proc.child.exitCode === null && !proc.child.killed),
      pid: proc.pid,
      ready: proc.ready,
      restarts: proc.restarts,
      dead: proc.dead,
      ocrMs: proc.ocrMs,
      ocrCount: proc.ocrCount,
      lastError: proc.lastError,
      startedAt: proc.startedAt
    };
  } catch (error) {
    return { running: false, pid: 0, ready: false, restarts: 0, dead: true, ocrMs: 0, ocrCount: 0, lastError: String(error?.message ?? error), startedAt: 0 };
  }
}

/**
 * 把一张图交给 python OCR。永不抛：超时 / 进程死 / 解析失败都回 `{ok:false}`。
 * @param {string} file 图片绝对路径
 * @param {{timeoutMs?:number}} opts
 * @returns {Promise<{ok:true,lines:Array<{text:string,score:number}>,ms:number} | {ok:false, why:string}>}
 */
export function ocrImage(file, opts = {}) {
  const abs = String(file || '').trim();
  if (!abs) return Promise.resolve({ ok: false, why: '没有图片路径' });
  const child = proc.child;
  if (!child || child.exitCode !== null || child.killed) {
    return Promise.resolve({ ok: false, why: 'OCR 进程没在跑' });
  }
  const timeoutMs = Math.max(500, Number(opts.timeoutMs) || OCR_TIMEOUT_MS);
  return new Promise((resolve) => {
    let settled = false;
    const done = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    // 同一个路径重复请求时，Map 会撞：先给上一笔回失败，别让它永远挂着。
    const prev = proc.pending.get(abs);
    if (prev) {
      clearTimeout(prev.timer);
      prev.resolve({ ok: false, which: abs, why: '重复请求被替换' });
      proc.pending.delete(abs);
    }
    const timer = setTimeout(() => {
      proc.pending.delete(abs);
      proc.ready = false;
      proc.lastError = `OCR 超时（>${timeoutMs}ms）`;
      done({ ok: false, why: proc.lastError });
    }, timeoutMs);
    const entry = {
      timer,
      resolve: (payload) => done(payload && payload.ok === true
        ? { ok: true, path: abs, lines: Array.isArray(payload.lines) ? payload.lines : [], ms: Number(payload.ms) || 0 }
        : { ok: false, why: String(payload?.why || 'OCR 失败') })
    };
    proc.pending.set(abs, entry);
    try {
      child.stdin.write(`${abs}\n`);
    } catch (error) {
      proc.pending.delete(abs);
      clearTimeout(timer);
      done({ ok: false, why: `写不进 OCR 进程：${error?.message ?? error}` });
    }
  });
}

// ── 抓字幕条 ───────────────────────────────────────────────────────────────
let stripSeq = 0;

function runFfmpeg(ffmpeg, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], creationFlags: CREATE_NO_WINDOW });
    } catch (error) {
      resolve({ ok: false, error: `ffmpeg 启动失败：${error?.message ?? error}` });
      return;
    }
    let stderr = '';
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      settle({ ok: false, error: `ffmpeg 超时（>${timeoutMs}ms）` });
    }, timeoutMs);
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => settle({ ok: false, error: `ffmpeg 启动失败：${error?.message ?? error}` }));
    child.on('exit', (code) => {
      if (code === 0) settle({ ok: true });
      else settle({ ok: false, error: `ffmpeg 退出码 ${code}${stderr.trim() ? `：${stderr.trim().slice(0, 300)}` : ''}` });
    });
  });
}

/**
 * 裁一张字幕条。优先用这一跳已经抓好的整帧（省一次 gdigrab）；没有就给一张新截图。
 * @param {{ffmpegPath?:string, crop:string, baseCrop?:string, frameBuffer?:Buffer|null, timeoutMs?:number}} opts
 * @returns {Promise<{ok:true, file:string, cleanup:()=>void} | {ok:false, error:string}>}
 */
export async function captureSubtitleStrip(opts = {}) {
  try {
    const crop = String(opts.crop || '').trim();
    if (!CROP_RE.test(crop)) return { ok: false, error: `裁剪矩形不合法：${crop || '(空)'}` };
    const dir = subsDir();
    try { fs.mkdirSync(dir, { recursive: true }); } catch (error) {
      return { ok: false, error: `建不了目录 ${dir}：${error?.message ?? error}` };
    }
    if (stripSeq === 0) pruneTemp(dir);
    stripSeq += 1;
    const out = path.join(dir, `strip-${Date.now()}-${stripSeq}-${process.pid}.jpg`);
    const ffmpeg = resolveFfmpeg(opts.ffmpegPath);
    const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || CAPTURE_TIMEOUT_MS);
    let vf = `crop=${crop},scale=${STRIP_WIDTH}:-1`;

    let input = ['-f', 'gdigrab', '-framerate', '10', '-i', 'desktop'];
    let tempInput = '';
    if (Buffer.isBuffer(opts.frameBuffer) && opts.frameBuffer.length) {
      // 已经是「这一跳看的那张图」⇒ 只做裁剪，不再抓一次屏（更快，而且画面与提示词严格同一时刻）。
      tempInput = path.join(dir, `strip-src-${Date.now()}-${stripSeq}-${process.pid}.jpg`);
      try { fs.writeFileSync(tempInput, opts.frameBuffer); } catch (error) {
        return { ok: false, error: `写临时帧失败：${error?.message ?? error}` };
      }
      input = ['-i', tempInput];
      // 帧已按 seeCrop 裁过并缩到 FRAME_WIDTH：全屏坐标必须同比折算，否则越界裁不到字幕。
      vf = `crop=${scaleCropForFrame(crop, opts.baseCrop, FRAME_WIDTH)},scale=${STRIP_WIDTH}:-1`;
    }
    const args = ['-hide_banner', '-loglevel', 'error', '-y', ...input, '-frames:v', '1', '-vf', vf, '-q:v', '3',
      // 只给一个线程：抓一条字幕不值得叫醒十几个核（播放器可能正在解码 4K）。
      '-threads', '1', out];
    const run = await runFfmpeg(ffmpeg, args, timeoutMs);
    if (tempInput) removeSubtitleFile(tempInput);
    if (!run.ok) {
      removeSubtitleFile(out);
      return { ok: false, error: run.error };
    }
    let size = 0;
    try { size = fs.statSync(out).size; } catch {}
    if (!size) {
      removeSubtitleFile(out);
      return { ok: false, error: '裁出来的字幕条是空文件' };
    }
    return { ok: true, file: out, cleanup: () => removeSubtitleFile(out) };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

// ── 常驻抓屏（persistentCapture）────────────────────────────────────────────
/**
 * 为什么要它（2026-11-07 晚实测）：
 *   字幕采集 intervalMs=1500 ⇒ 每分钟 40 次 `spawn(ffmpeg)`。单次 gdigrab 命中约
 *   377/406/487ms（只抓字幕条也是 296/384/418ms —— 耗时几乎全在**起进程**，不在像素数），
 *   于是这一路常驻吃掉 ~25% 单核，而且每次都要对桌面做一遍 BitBlt，播放器解码被挤掉
 *   ⇒ 主人看到的「陪看一开，视频就卡」。
 * 改法：陪看开始时起**一个** ffmpeg，只抓字幕条、低帧率，`-f mjpeg pipe:1` 持续出帧；
 *   本模块从 stdout 按 SOI/EOI 切帧，内存里只留**最新一帧**，采集循环「取最新帧 → 落盘 → OCR」。
 *   ⇒ 每分钟 spawn 次数从 40 降到 0（只在崩溃自愈时各起 1 次）。
 *
 * 坐标口径（照 see.js 的老路，别自己发明）：
 *   see.crop 与 subtitleStripCrop() 给的 x/y 都是 **gdigrab 图内坐标**（虚拟桌面左上角为 0）；
 *   而 `-offset_x/-offset_y` 是**物理桌面坐标**，两者差一个虚拟桌面原点（本机是 -2560,0）。
 *   所以 offset = 原点 + crop 内坐标；原点用一次 `-loglevel verbose` 探针从
 *   「Capturing whole desktop as WxHx32 at (x,y)」里读，进程内缓存。
 *   （已实测：offset=原点+裁剪坐标 与 全屏 crop 出来的像素逐位相同。）
 */
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const STRIP_BUF_MAX = 4 * 1024 * 1024;   // 坏流兜底：最多攒 4MB，超了丢掉最老的
const ORIGIN_TIMEOUT_MS = 8000;
const STRIP_REVIVE_MS = 120000;          // 「放弃」之后每 2 分钟再试一次（锁屏/UAC 会让 gdigrab
                                         // 报 error 5，人回来解锁后字幕得能自己长回来）
const STRIP_FPS_MIN = 1;                 // 🔴 必须是整数：实测 -framerate 0.67 会被当成
const STRIP_FPS_MAX = 3;                 //    10fps 跑（5 秒 51 帧），0.5 干脆一帧都不出。

const stripState = {
  child: null,
  pid: 0,
  stopping: false,
  dead: false,
  restarts: 0,
  timer: null,
  startedAt: 0,
  deadAt: 0,
  ffmpeg: '',
  rect: null,          // { w, h, x, y } —— crop 内坐标
  offset: null,        // { x, y } —— 物理桌面坐标
  fps: 1,
  buf: Buffer.alloc(0),
  latest: null,        // 最新一帧 JPEG（环形缓冲 = 1）
  latestAt: 0,
  frames: 0,
  lastError: '',
  stderrTail: '',
  args: [],            // 完整命令行（写日志/排查用）
  opts: null           // { ffmpegPath, crop, intervalMs, log }
};

let desktopOrigin = null;      // {x,y} 缓存（一次陪看只需探一次，进程内一直有效）

/** 子进程 stderr → 只留最后一小段（排查看），绝不上抛给用户。 */
function stripStderr(chunk) {
  const text = String(chunk || '');
  if (!text.trim()) return;
  stripState.stderrTail = `${stripState.stderrTail}${text}`.slice(-600).trim();
}

/**
 * 探一次虚拟桌面原点。解析的是 ffmpeg 自己打印的
 * `[gdigrab @ …] Capturing whole desktop as 5120x2520x32 at (-2560,0)`。
 * 失败返回 null ⇒ 调用方退回老路径（宁可慢，也不能抓错区域）。
 */
function probeDesktopOrigin(ffmpeg, timeoutMs = ORIGIN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpeg, [
        '-hide_banner', '-loglevel', 'verbose', '-nostdin',
        '-f', 'gdigrab', '-framerate', '1', '-i', 'desktop',
        '-frames:v', '1', '-f', 'null', '-'
      ], { windowsHide: true, detached: false, stdio: ['ignore', 'ignore', 'pipe'], creationFlags: CREATE_NO_WINDOW });
    } catch {
      resolve(null);
      return;
    }
    let text = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已经退出 */ }
      finish(null);
    }, timeoutMs);
    child.stderr?.on('data', (chunk) => { if (text.length < 8000) text += chunk.toString('utf8'); });
    child.on('error', () => finish(null));
    child.on('exit', () => {
      const m = /Capturing whole desktop as (\d+)x(\d+)x\d+ at \((-?\d+),\s*(-?\d+)\)/.exec(text);
      if (!m) { finish(null); return; }
      finish({ x: Number(m[3]), y: Number(m[4]), w: Number(m[1]), h: Number(m[2]) });
    });
  });
}

/** intervalMs → 帧率。整数，夹在 1~3（1.5s 一拍 ⇒ 1fps，取到的帧最多 1 秒旧，够用）。 */
function stripFpsOf(intervalMs) {
  const raw = Math.round(1000 / Math.max(500, Number(intervalMs) || DEFAULT_SUBTITLE_CONFIG.intervalMs));
  return Math.min(STRIP_FPS_MAX, Math.max(STRIP_FPS_MIN, raw || 1));
}

/** 从 MJPEG 流里切帧，只留最新一帧。坏字节（找不到 SOI）直接丢。 */
function feedStripChunk(chunk) {
  if (!chunk || !chunk.length) return;
  stripState.buf = stripState.buf.length ? Buffer.concat([stripState.buf, chunk]) : chunk;
  if (stripState.buf.length > STRIP_BUF_MAX) stripState.buf = stripState.buf.subarray(stripState.buf.length - STRIP_BUF_MAX);
  for (let guard = 0; guard < 64; guard += 1) {
    const start = stripState.buf.indexOf(JPEG_SOI);
    if (start < 0) { stripState.buf = Buffer.alloc(0); return; }
    const end = stripState.buf.indexOf(JPEG_EOI, start + 2);
    if (end < 0) {
      if (start > 0) stripState.buf = stripState.buf.subarray(start);
      return;
    }
    // 🔴 必须 copy：subarray 是视图，会一直拽住整块累积缓冲。
    stripState.latest = Buffer.from(stripState.buf.subarray(start, end + 2));
    stripState.latestAt = Date.now();
    stripState.frames += 1;
    stripState.restarts = 0;     // 真的出帧了 ⇒ 之前的崩溃计数作废
    stripState.lastError = '';
    stripState.buf = stripState.buf.subarray(end + 2);
  }
}

let originPromise = null;

/** 原点探一次就缓存（进程内）。并发的多次调用共用同一个 Promise。 */
function ensureDesktopOrigin(opts) {
  if (desktopOrigin) return Promise.resolve(desktopOrigin);
  if (originPromise) return originPromise;
  const ffmpeg = resolveFfmpeg(opts?.ffmpegPath);
  originPromise = probeDesktopOrigin(ffmpeg).then((origin) => {
    originPromise = null;
    if (origin) desktopOrigin = origin;
    return origin;
  }, () => {
    originPromise = null;
    return null;
  });
  return originPromise;
}

/**
 * 起常驻抓屏进程（幂等：在跑就返回 already）。永不抛。
 * 第一次调用时原点还没探到 ⇒ 先去探（异步，不阻塞陪看），探到了再真起；
 * 这一两拍没有字幕块，属正常现象。探不到原点 ⇒ 交回老路径，绝不抓错区域。
 * @param {{ffmpegPath?:string, crop:string, intervalMs?:number, log?:(s:string)=>void}} opts
 * @returns {{ok:true, pid:number, pending?:boolean, fps?:number, offset?:object, size?:string} | {ok:false, reason:string}}
 */
export function startSubtitleStripCapture(opts = {}) {
  try {
    const crop = String(opts.crop || '').trim();
    if (!CROP_RE.test(crop)) return { ok: false, reason: `裁剪矩形不合法：${crop || '(空)'}` };
    const rect = (() => {
      const [w, h, x, y] = crop.split(':').map((part) => Number.parseInt(part, 10));
      return [w, h, x, y].every((n) => Number.isFinite(n)) ? { w, h, x, y } : null;
    })();
    if (!rect) return { ok: false, reason: `解析不了裁剪矩形：${crop}` };
    stripState.opts = {
      ffmpegPath: String(opts.ffmpegPath || ''),
      crop,
      intervalMs: Number(opts.intervalMs) || DEFAULT_SUBTITLE_CONFIG.intervalMs,
      log: opts.log
    };
    if (stripState.child && stripState.child.exitCode === null && !stripState.child.killed) {
      return { ok: true, already: true, pid: stripState.pid };
    }
    stripState.stopping = false;
    stripState.dead = false;
    if (desktopOrigin) return spawnStrip(resolveFfmpeg(opts.ffmpegPath), rect, stripState.opts);
    // 原点还没探到：异步探（~0.5s，只此一次），探到再起。
    const request = stripState.opts;
    ensureDesktopOrigin(request).then((origin) => {
      if (request !== stripState.opts || !loop.running) return;
      if (!origin) {
        stripState.dead = true;
        stripState.lastError = '拿不到虚拟桌面原点，本次回退「每拍 spawn」老路径';
        logLine(`[subocr] ${stripState.lastError}`);
        if (loop.running && loop.persistent) loop.persistent = false;
        return;
      }
      if (stripState.stopping || !loop.running || stripState.child) return;
      const res = spawnStrip(resolveFfmpeg(stripState.opts?.ffmpegPath), rect, stripState.opts);
      if (res.ok) {
        logLine(`[see/watch ${loop.runId}] 常驻抓屏已启动：pid=${res.pid} fps=${res.fps} 区域 ${res.size}+${res.offset.x},${res.offset.y}`);
      } else {
        stripState.lastError = String(res.reason || '常驻抓屏启动失败');
        scheduleStripRestart(stripState.lastError);
      }
    }).catch(() => { /* 探测本身出错：按"没有原点"处理 */ });
    return { ok: true, pending: true, pid: 0, fps: stripFpsOf(stripState.opts.intervalMs) };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

function spawnStrip(ffmpeg, rect, opts) {
  const fps = stripFpsOf(opts.intervalMs);
  const offset = { x: desktopOrigin.x + rect.x, y: desktopOrigin.y + rect.y };
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'gdigrab', '-framerate', String(fps),
    '-offset_x', String(offset.x), '-offset_y', String(offset.y),
    '-video_size', `${rect.w}x${rect.h}`,
    '-i', 'desktop',
    '-vf', `scale=${STRIP_WIDTH}:-1`,
    // 🔴 -q:v 3 与老路径（captureSubtitleStrip）**逐字节同档**：编码质量一改，
    //    OCR 的置信度排序就会变，"同一块屏新旧两条路 OCR 出同一段文本"这条就守不住了。
    '-f', 'mjpeg', '-q:v', '3',
    // 只给一个线程：抓一条字幕不值得叫醒十几个核（播放器可能正在解码 4K）。
    '-threads', '1', 'pipe:1'
  ];
  let child;
  try {
    child = spawn(ffmpeg, args, {
      windowsHide: true,
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      creationFlags: CREATE_NO_WINDOW
    });
  } catch (error) {
    return { ok: false, reason: `常驻抓屏启动失败：${error?.message ?? error}` };
  }
  stripState.child = child;
  stripState.pid = Number(child.pid) || 0;
  stripState.startedAt = Date.now();
  stripState.frames = 0;
  stripState.latest = null;
  stripState.latestAt = 0;
  stripState.buf = Buffer.alloc(0);
  stripState.stderrTail = '';
  stripState.ffmpeg = ffmpeg;
  stripState.rect = rect;
  stripState.offset = offset;
  stripState.fps = fps;
  stripState.stopping = false;
  stripState.dead = false;
  stripState.deadAt = 0;
  stripState.args = args;

  child.stdout?.on('data', chunk => { if (stripState.child === child) feedStripChunk(chunk); });
  child.stdout?.on('error', () => { /* 读流出问题不该把桥带崩 */ });
  child.stderr?.on('data', chunk => { if (stripState.child === child) stripStderr(chunk); });
  child.stderr?.on('error', () => {});
  child.on('error', (error) => {
    if (stripState.child !== child) return;
    stripState.child = null;
    stripState.pid = 0;
    stripState.lastError = `常驻抓屏启动失败：${error?.message ?? error}`;
    scheduleStripRestart(stripState.lastError);
  });
  child.on('exit', (code, signal) => {
    // 🔴 先认身份再动手：stopSubtitleStripCapture() 会先把 child 摘空再 kill，
    //    此时这条回调必须一句话不说（否则会在陪看结束后又拉起一个 ffmpeg）。
    if (stripState.child !== child) return;
    stripState.child = null;
    stripState.pid = 0;
    if (stripState.stopping) return;
    const tail = stripState.stderrTail ? `：${stripState.stderrTail.slice(0, 200)}` : '';
    stripState.lastError = `常驻抓屏异常退出（code=${code}${signal ? ` signal=${signal}` : ''}）${tail}`;
    scheduleStripRestart(stripState.lastError);
  });
  return { ok: true, pid: stripState.pid, fps, offset, size: `${rect.w}x${rect.h}` };
}

function scheduleStripRestart(why) {
  if (stripState.stopping || stripState.dead) return;
  if (!loop.running) return;             // 陪看已经结束：绝不再拉一个 ffmpeg 起来
  stripState.restarts += 1;
  if (stripState.restarts > MAX_RESTARTS) {
    stripState.dead = true;
    stripState.deadAt = Date.now();
    logLine(`[see/watch ${loop.runId}] 常驻抓屏重启 ${MAX_RESTARTS} 次仍失败，这一轮字幕暂时不出现（陪看与她发言不受影响）：${why}`);
    return;
  }
  const delay = 1000 * 2 ** (stripState.restarts - 1);   // 1s / 2s / 4s
  logLine(`[subocr] 常驻抓屏需要重启（第 ${stripState.restarts} 次，${delay}ms 后）：${why}`);
  if (stripState.timer) clearTimeout(stripState.timer);
  stripState.timer = setTimeout(() => {
    stripState.timer = null;
    if (stripState.stopping || stripState.dead || !loop.running || !stripState.opts) return;
    const res = startSubtitleStripCapture(stripState.opts);
    if (res.ok) logLine(`[subocr] 常驻抓屏已重新拉起：pid=${res.pid} fps=${res.fps}`);
    else {
      stripState.lastError = String(res.reason || '重启失败');
      scheduleStripRestart(stripState.lastError);
    }
  }, delay);
  stripState.timer.unref?.();
}

/** 停常驻抓屏。幂等，永不抛。陪看结束（手动 / 到时 / 连败）三条路径都走这里。 */
export function stopSubtitleStripCapture() {
  let stopped = false;
  try {
    stripState.stopping = true;
    stripState.opts = null;
    if (stripState.timer) { clearTimeout(stripState.timer); stripState.timer = null; }
    const child = stripState.child;
    const pid = stripState.pid;
    // 🔴 先摘身份再 kill：exit 回调看到 child 已换人就会直接返回，不会触发自愈。
    stripState.child = null;
    stripState.pid = 0;
    if (child && child.exitCode === null) {
      try { child.kill(); stopped = true; } catch { /* 已经死了 */ }
    }
    if (pid) {
      try { process.kill(pid); stopped = true; } catch { /* 不存在就算了 */ }
    }
    try { child?.stdout?.destroy(); } catch { /* ignore */ }
    try { child?.stderr?.destroy(); } catch { /* ignore */ }
  } catch { /* 停不掉也不能抛 */ } finally {
    stripState.buf = Buffer.alloc(0);
    stripState.latest = null;
    stripState.latestAt = 0;
    stripState.stopping = false;
    stripState.dead = false;
    stripState.deadAt = 0;
    stripState.restarts = 0;
    stripState.rect = null;
    stripState.offset = null;
  }
  return { ok: true, stopped };
}

/**
 * 取最新一帧。超过 maxAgeMs 就当作「没有帧」（自愈期间宁可这一拍没字幕，也不给旧画面）。
 * @returns {{buf:Buffer, at:number, ageMs:number} | null}
 */
export function takeLatestStripFrame(maxAgeMs = 6000) {
  const at = stripState.latestAt;
  if (!stripState.latest || !at) return null;
  const now = Date.now();
  if (now - at > Math.max(1000, Number(maxAgeMs) || 6000)) return null;
  return { buf: stripState.latest, at, ageMs: now - at };
}

/** 常驻抓屏快照（日志/排查看）。永不抛。 */
export function subtitleStripStatus() {
  try {
    return {
      running: !!(stripState.child && stripState.child.exitCode === null && !stripState.child.killed),
      pid: stripState.pid,
      fps: stripState.fps,
      frames: stripState.frames,
      ageMs: stripState.latestAt ? Date.now() - stripState.latestAt : -1,
      offset: stripState.offset,
      size: stripState.rect ? `${stripState.rect.w}x${stripState.rect.h}` : '',
      restarts: stripState.restarts,
      dead: stripState.dead,
      lastError: stripState.lastError,
      cmd: stripState.args.length ? `${stripState.ffmpeg} ${stripState.args.join(' ')}` : '',
      startedAt: stripState.startedAt
    };
  } catch (error) {
    return { running: false, pid: 0, fps: 0, frames: 0, ageMs: -1, offset: null, size: '', restarts: 0, dead: true, lastError: String(error?.message ?? error), cmd: '', startedAt: 0 };
  }
}

// ── 台账（去重 + 滚动）──────────────────────────────────────────────────────
/** runId → {startedAt, rows:[{at,untilAt,text}], file, lastOffset, keepLines} */
const ledgers = new Map();

/** 去重用的归一化：去掉空白与标点，大小写不敏感（"Grok。" 与 "grok" 算同一条）。 */
function normalizeText(text) {
  return String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** Levenshtein 距离（两条字幕都很短，<200 字，够用）。 */
function editDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = new Array(t.length + 1);
  let cur = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j += 1) prev[j] = j;
  for (let i = 1; i <= s.length; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return prev[t.length];
}

/** 两段字幕的相似度（0~1）。归一化后编辑距离比：1 - dist/maxLen。 */
export function subTextSimilarity(a, b) {
  const left = normalizeText(a);
  const right = normalizeText(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const longest = Math.max(left.length, right.length);
  return 1 - editDistance(left, right) / longest;
}

/** 相似度 ≥ 0.8 视为同一条字幕（同一句被 OCR 出几个错字，不该刷成 20 行）。 */
const DEDUPE_RATIO = 0.8;

function ledgerOf(runId, keepLines) {
  let led = ledgers.get(runId);
  if (!led) {
    led = { startedAt: Date.now(), rows: [], file: ledgerFileOf(runId), lastOffset: 0, keepLines };
    ledgers.set(runId, led);
  }
  if (keepLines) led.keepLines = keepLines;
  return led;
}

function appendLine(led, row) {
  const line = `${JSON.stringify(row)}\n`;
  try {
    fs.mkdirSync(subsDir(), { recursive: true });
    fs.appendFileSync(led.file, line, 'utf8');
  } catch { /* 台账写不进去也不能影响采集 */ }
  return line;
}

/**
 * 疑似乱码：编码错位留下的产物。**宁可这一条没有字幕，也绝不把它写进台账/喂给模型。**
 *
 * 判据（2026-11-07 真机事故的现场特征）：
 *   · `\uFFFD` 连续 ≥3：UTF-8 解码失败的替换字符（"������AI" 那种）；
 *   · 锟斤拷 / 烫烫烫 / 屯屯屯：GBK ↔ UTF-8 互转的经典残渣。
 * 注意别收得太宽：单个 U+FFFD 可能是 OCR 真的认不出某个生僻字，不该连累整句。
 */
const GARBLE_RE = /\uFFFD{3,}|锟斤拷|烫烫烫|屯屯屯/;

export function looksGarbled(text) {
  return GARBLE_RE.test(String(text ?? ''));
}

/**
 * 记一条字幕。与上一条相似（≥0.8）就合并 —— 只更新它的 untilAt，不新增行。
 * 台账文件同步：合并时把最后一行截掉重写，保证「一行 = 一句字幕」。
 * @returns {boolean} true = 新增了一条；false = 合并进了上一条
 */
export function appendSubtitle(runId, text, at = Date.now(), keepLines = DEFAULT_SUBTITLE_CONFIG.keepLines) {
  try {
    const id = String(runId || '');
    const body = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!RUN_ID_RE.test(id) || !body) return false;
    // 🔴 台账是唯一入口就拦：乱码一旦落盘，去重会把相邻的整段并成 1 条（编辑距离算不出相似度），
    //    还会被 readRecentSubtitles 原样拼进提示词。这里丢掉比"留着排查"重要。
    if (looksGarbled(body)) {
      logger('warn', `[subocr] 字幕疑似乱码，已丢弃：${body.slice(0, 40)}`);
      return false;
    }
    const led = ledgerOf(id, keepLines);
    const when = Number(at) > 0 ? Number(at) : Date.now();
    const last = led.rows[led.rows.length - 1];
    if (last && subTextSimilarity(last.text, body) >= DEDUPE_RATIO) {
      // 合并：文本用更长的那一版（OCR 偶尔漏字，长的那条信息更全），时间只动 untilAt。
      if (body.length > last.text.length) last.text = body;
      last.untilAt = when;
      // 文件里最后一行同步重写：先截到它的起点，再写新版。
      try {
        fs.truncateSync(led.file, led.lastOffset);
      } catch { /* 文件没了就算了，下一次 append 会从零开始 */ }
      appendLine(led, last);
      return false;
    }
    const prevSize = (() => {
      try { return fs.statSync(led.file).size; } catch { return 0; }
    })();
    led.lastOffset = prevSize;
    const row = { at: when, untilAt: when, text: body };
    led.rows.push(row);
    appendLine(led, row);
    // 滚动：超过上限就只保留最后 keepLines 条，并整表重写（每 2000 行才一次，成本可忽略）。
    if (led.rows.length > led.keepLines) {
      led.rows = led.rows.slice(-led.keepLines);
      try {
        fs.writeFileSync(led.file, led.rows.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
        led.lastOffset = 0;
        for (const r of led.rows.slice(0, -1)) led.lastOffset += Buffer.byteLength(`${JSON.stringify(r)}\n`, 'utf8');
      } catch { /* 重写失败：内存里仍然是裁剪过的，磁盘下一次再对齐 */ }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 读最近字幕。**永不抛**，出错返回空数组。
 * 优先用内存里的这一轮台账（零 IO）；runId 对不上（比如桥重启后翻旧账）才读文件。
 * @param {string} runId
 * @param {{seconds?:number, maxLines?:number, now?:number}} opts
 * @returns {Array<{at:number, untilAt:number, text:string}>} 按时间从早到晚
 */
export function readRecentSubtitles(runId, opts = {}) {
  try {
    const id = String(runId || '');
    if (!RUN_ID_RE.test(id)) return [];
    const seconds = Math.max(1, Number(opts.seconds) || 90);
    const maxLines = Math.max(1, Number(opts.maxLines) || 40);
    const now = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
    const since = now - seconds * 1000;

    const mem = ledgers.get(id);
    let rows = mem?.rows;
    if (!Array.isArray(rows)) {
      const file = ledgerFileOf(id);
      let raw = '';
      try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
      rows = [];
      for (const line of raw.split(/\r?\n/)) {
        const text = String(line || '').trim();
        if (!text.startsWith('{')) continue;
        try {
          const row = JSON.parse(text);
          const body = String(row?.text ?? '').replace(/\s+/g, ' ').trim();
          const at = Number(row?.at) || 0;
          if (!body || !at) continue;
          rows.push({ at, untilAt: Number(row?.untilAt) || at, text: body });
        } catch { /* 坏行跳过 */ }
      }
    }
    const picked = rows
      .filter((row) => Number(row?.untilAt ?? row?.at) >= since)
      .slice(-maxLines)
      .map((row) => ({ at: Number(row.at) || 0, untilAt: Number(row.untilAt) || Number(row.at) || 0, text: String(row.text || '') }));
    return picked;
  } catch {
    return [];
  }
}

// ── 采集循环 ───────────────────────────────────────────────────────────────
const loop = {
  timer: null,
  running: false,
  runId: '',
  cfg: null,
  seeCrop: '',
  ffmpegPath: '',
  getFrame: null,
  log: null,
  persistent: false,   // 常驻抓屏是否生效（配置开了 + 真的起来了）
  lastAt: 0,
  lastError: '',
  rounds: 0,
  hits: 0
};

function logLine(message) {
  if (typeof loop.log === 'function') {
    try { loop.log(message); return; } catch { /* ignore */ }
  }
  console.warn(message);
}

/**
 * 陪看开始时拉起来：启动 python + 开一条 self-driven 定时器（不 setInterval：一轮慢了就顺延，
 * 不会叠着跑）。任何异常只记日志，**绝不打断陪看主流程**。
 *
 * @param {{runId:string, cfg?:object, seeCrop:string, ffmpegPath?:string,
 *          getFrame?:()=>Buffer|null, log?:(s:string)=>void}} opts
 */
export function startSubtitleRun(opts = {}) {
  try {
    const runId = String(opts.runId || '');
    if (!RUN_ID_RE.test(runId)) return { ok: false, reason: `runId 不合法：${runId}` };
    stopSubtitleRun();   // 同一时刻只服务一轮
    const cfg = normalizeSubtitleConfig(opts.cfg);
    if (cfg.enabled === false) return { ok: false, reason: 'disabled' };
    const crop = String(opts.seeCrop || '').trim();
    if (!subtitleStripCrop(crop, cfg.region)) return { ok: false, reason: `see.crop 不合法：${crop || '(空)'}` };

    const started = startSubtitleOcr(cfg, { log: opts.log });
    if (!started.ok) {
      logLine(`[see/watch ${runId}] 字幕 OCR 没起来（不影响陪看）：${started.reason}`);
      return { ok: false, reason: started.reason };
    }

    loop.running = true;
    loop.runId = runId;
    loop.cfg = cfg;
    loop.seeCrop = crop;
    loop.ffmpegPath = String(opts.ffmpegPath || '');
    loop.getFrame = typeof opts.getFrame === 'function' ? opts.getFrame : null;
    loop.log = typeof opts.log === 'function' ? opts.log : null;
    loop.lastAt = 0;
    loop.lastError = '';
    loop.rounds = 0;
    loop.hits = 0;
    loop.persistent = false;
    // 台账先落一块，readRecentSubtitles 的 seconds 窗口从这个时刻算起更直观。
    ledgerOf(runId, cfg.keepLines);
    pruneLedgers();
    logLine(`[see/watch ${runId}] 字幕 OCR 已启动：pid=${started.pid} · 每 ${cfg.intervalMs}ms 一拍 · 区域 ${JSON.stringify(cfg.region)} → crop=${subtitleStripCrop(crop, cfg.region)}`);
    // 常驻抓屏（2026-11-07 晚）：默认开。起不来就当场退回「每拍 spawn」老路径，
    // 而不是让字幕整轮消失 —— 老路径慢，但结果一样。
    if (cfg.persistentCapture) {
      const strip = startSubtitleStripCapture({
        ffmpegPath: loop.ffmpegPath,
        crop: subtitleStripCrop(crop, cfg.region),
        intervalMs: cfg.intervalMs,
        log: opts.log
      });
      if (strip.ok) {
        loop.persistent = true;
        logLine(`[see/watch ${runId}] 字幕采集用常驻抓屏：fps=${strip.fps}${strip.pending
          ? ' · 正在探桌面原点（这一两拍先从流里等帧）'
          : ` · pid=${strip.pid} · ${strip.size}+${strip.offset.x},${strip.offset.y}`}`);
      } else {
        logLine(`[see/watch ${runId}] 常驻抓屏没起来，退回每拍 spawn 抓屏：${strip.reason}`);
      }
    } else {
      logLine(`[see/watch ${runId}] 常驻抓屏已关闭（persistentCapture=false），走每拍 spawn 抓屏`);
    }
    scheduleRound(0);
    return { ok: true, pid: started.pid, crop: subtitleStripCrop(crop, cfg.region), persistent: loop.persistent };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

function scheduleRound(delayMs) {
  if (!loop.running) return;
  if (loop.timer) { clearTimeout(loop.timer); loop.timer = null; }
  const cfg = loop.cfg; // 每次 start 都会生成新配置，旧轮的异步回调不能重排新轮。
  const wait = Math.max(0, Number(delayMs) || 0);
  loop.timer = setTimeout(() => {
    if (!loop.running || loop.cfg !== cfg) return;
    loop.timer = null;
    subtitleRound(cfg).catch((error) => {
      if (!loop.running || loop.cfg !== cfg) return;
      loop.lastError = String(error?.message ?? error);
      logLine(`[see/watch ${loop.runId}] 字幕采集异常（不影响陪看）：${loop.lastError}`);
    }).finally(() => {
      if (loop.running && loop.cfg === cfg) scheduleRound(cfg.intervalMs);
    });
  }, wait);
  loop.timer.unref?.();
}

/** 一张裁好的字幕条 → OCR → 取前 3 行 → 去重入账。全部失败路径都只是「这一拍没字幕」。 */
async function recognizeStripFile(file, cfg) {
  const res = await ocrImage(file, { timeoutMs: OCR_TIMEOUT_MS });
  if (!loop.running || loop.cfg !== cfg) return;
  if (!res.ok) {
    loop.lastError = res.why;
    return;
  }
  // 🔴 字幕条里不一定只有字幕：网页播放器的这一带常有弹幕、简介、评论区（实测一屏能返 26 行）。
  //    所以按**置信度取前 3 行**（字幕通常是这一条带里最清楚的字），再按纵坐标恢复顺序。
  //    不做"这个词像不像台词"的语义判断 —— 那要靠模型，这里只做最便宜的收敛。
  const picked = res.lines
    .map((line) => ({
      text: String(line?.text ?? '').replace(/\s+/g, ' ').trim(),
      score: Number(line?.score) || 0,
      y: Array.isArray(line?.box) && line.box[0] ? Number(line.box[0][1]) || 0 : 0
    }))
    .filter((line) => line.text)
    .sort((a, b) => b.score - a.score)
    .slice(0, SUB_LINES_MAX)
    .sort((a, b) => a.y - b.y);
  const text = picked
    .map((line) => line.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SUB_TEXT_MAX);
  if (!text) return;
  const at = Date.now();
  const added = appendSubtitle(loop.runId, text, at, loop.cfg.keepLines);
  loop.lastAt = at;
  if (added) loop.hits += 1;
}

/** 把常驻流里的最新一帧落盘（OCR 只吃路径）。返回路径，失败返回 ''。 */
function writeStripFrame(buf) {
  try {
    const dir = subsDir();
    try { fs.mkdirSync(dir, { recursive: true }); } catch (error) {
      loop.lastError = `建不了目录 ${dir}：${error?.message ?? error}`;
      return '';
    }
    if (stripSeq === 0) pruneTemp(dir);
    stripSeq += 1;
    const out = path.join(dir, `strip-${Date.now()}-${stripSeq}-${process.pid}.jpg`);
    fs.writeFileSync(out, buf);
    return out;
  } catch (error) {
    loop.lastError = `写常驻帧失败：${error?.message ?? error}`;
    return '';
  }
}

/** 一拍：取最新帧（或裁字幕条）→ OCR → 去重入账。全部失败路径都只是「这一拍没字幕」。 */
async function subtitleRound(cfg) {
  if (!loop.running) return;
  if (proc.dead) return;               // 重启 3 次都失败：这一轮别再做无用功
  const child = proc.child;
  if (!child || child.exitCode !== null || child.killed) return;   // 正在退避重启
  loop.rounds += 1;
  const crop = subtitleStripCrop(loop.seeCrop, loop.cfg.region);
  if (!crop) return;

  // 常驻抓屏：直接从流里拿最新一帧，**不起进程**。
  // 🔴 拿不到就这一拍没字幕（自愈期间如此），绝不偷偷 spawn 一个 —— 那正是要消灭的东西。
  if (loop.persistent) {
    if (stripState.dead) {
      // 3 次退避都失败后不再每拍重试（那等于退回「每拍 spawn」），只每 2 分钟试一次。
      if (Date.now() - (stripState.deadAt || 0) >= STRIP_REVIVE_MS && stripState.opts) {
        stripState.deadAt = Date.now();
        stripState.dead = false;
        stripState.restarts = 0;
        const res = startSubtitleStripCapture(stripState.opts);
        logLine(`[see/watch ${loop.runId}] 常驻抓屏慢速重试：${res.ok ? `已拉起 pid=${res.pid || 0}` : `仍失败（${res.reason}）`}`);
        if (!res.ok) stripState.dead = true;
      }
      return;
    }
    const frame = takeLatestStripFrame(Math.max(5000, loop.cfg.intervalMs * 3));
    if (!frame) {
      loop.lastError = stripState.dead ? '常驻抓屏已放弃' : (stripState.lastError || '常驻抓屏还没出帧');
      return;
    }
    const out = writeStripFrame(frame.buf);
    if (!out) return;
    try {
      await recognizeStripFile(out, cfg);
    } finally {
      removeSubtitleFile(out);
    }
    return;
  }

  // 回退路径（persistentCapture=false，或常驻抓屏起不来）：每拍一个 ffmpeg。
  let frame = null;
  try {
    frame = loop.getFrame ? loop.getFrame() : null;
  } catch { frame = null; }
  const cap = await captureSubtitleStrip({ ffmpegPath: loop.ffmpegPath, crop, baseCrop: loop.seeCrop, frameBuffer: frame });
  if (!loop.running || loop.cfg !== cfg) {
    if (cap.ok) cap.cleanup();
    return;
  }
  if (!cap.ok) {
    loop.lastError = cap.error;
    return;
  }
  try {
    await recognizeStripFile(cap.file, cfg);
  } finally {
    cap.cleanup();
  }
}

/** 陪看结束/异常时收：停定时器 + 杀 python + 杀常驻抓屏。幂等。永不抛。 */
export function stopSubtitleRun() {
  try {
    if (loop.timer) { clearTimeout(loop.timer); loop.timer = null; }
    const was = loop.running;
    loop.running = false;
    loop.getFrame = null;
    loop.persistent = false;
    stopSubtitleOcr();
    // 常驻 ffmpeg 同样要跟着收：陪看结束后还在抓屏 = 凭空吃 CPU + 抓主人的屏。
    stopSubtitleStripCapture();
    return { ok: true, stopped: was };
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) };
  }
}

/** 采集循环快照（日志/排查用）。永不抛。 */
export function subtitleRunStatus() {
  try {
    return {
      running: loop.running,
      runId: loop.runId,
      rounds: loop.rounds,
      hits: loop.hits,
      lastAt: loop.lastAt,
      lastError: loop.lastError,
      intervalMs: loop.cfg?.intervalMs ?? 0,
      captureMode: loop.persistent ? 'persistent' : 'spawn',
      cleanupFailures,
      capture: subtitleStripStatus(),
      ...subtitleOcrStatus()
    };
  } catch (error) {
    return { running: false, runId: '', rounds: 0, hits: 0, lastAt: 0, lastError: String(error?.message ?? error), intervalMs: 0, captureMode: 'spawn' };
  }
}

/** 自检/测试用：只清内存台账，不动进程与文件。 */
export function resetSubtitleState() {
  ledgers.clear();
  loop.rounds = 0;
  loop.hits = 0;
  loop.lastAt = 0;
  loop.lastError = '';
}
