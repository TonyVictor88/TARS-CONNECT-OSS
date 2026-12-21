// qq-resize.js —— 发送前把表情图片缩到 QQ 客户端认可的尺寸。
//
// 背景：QQ 官方机器人没有「表情」消息类型，表情只能按图片上传；QQ 客户端会把大图
// 当图片消息渲染（平板端直接拉伸满屏）。缩到 200~450px 长边更像表情包——这是客户端
// 经验规则，官方文档没写。逻辑照搬 yyh-001/dsh-meme（MIT）的 qq-resize.js，依赖从
// sharp 换成 ffmpeg（本机没有 sharp，只有 tools/ffmpeg/ffmpeg.exe）。
//
// 设计原则：**这个函数永远返回一个能用的路径**。探测失败、ffmpeg 缺失、编码失败、
// 复核不过——任何一步不行都原样退回 inputPath，调用方不需要区分成功失败。
//
// 独立模块：不 import 任何现有文件（包括 voice-core.js）。只依赖 node 内置 + ffmpeg。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

/** QQ 端经验上更愿意当表情包渲染的长边档位。 */
export const QQ_SEND_EDGES = [200, 300, 400, 450];
export const QQ_SEND_DEFAULT_EDGE = 300;

const MAX_CACHE_FILES = 200;
const PROBE_TIMEOUT_MS = 12000;
const RESIZE_TIMEOUT_MS = 60000;
const FRAME_COUNT_TIMEOUT_MS = 30000;
const DEFAULT_CACHE_DIRNAME = '.send-cache';

/**
 * 把外部传进来的 edge 收拢到 200~450。
 * 非法/空（''、NaN、0、负数）→ 默认 300；合法值取整后再 clamp。
 */
export function normalizeQqSendEdge(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return QQ_SEND_DEFAULT_EDGE;
  return Math.min(450, Math.max(200, Math.round(n)));
}

/* ------------------------------------------------------------------ *
 * 进程执行
 * ------------------------------------------------------------------ */

/**
 * spawn 一个进程，收集 stderr。返回 { code, stderr, error? }，永不 reject。
 *
 * 为什么用 pipe 收 stderr：`ffmpeg -i` 把流信息全打在 stderr 上，而「只探测不给输出」
 * 时它以退出码 1 结束——这是正常行为，不能当失败。
 */
function runCapture(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      finish({ code: -1, stderr: '', error: `启动失败：${error?.message ?? error}` });
      return;
    }

    let text = '';
    if (child.stderr) {
      try { child.stderr.setEncoding('utf8'); } catch {}
      child.stderr.on('data', (chunk) => {
        // 只需流信息那几行，防止异常输入把内存吃满
        if (text.length < 262144) text += chunk;
      });
    }

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ code: -2, stderr: text, error: '超时' });
    }, timeoutMs);

    child.on('error', (error) => {
      clearTimeout(timer);
      finish({ code: -1, stderr: text, error: `不可用：${error?.message ?? error}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ code, stderr: text });
    });
  });
}

/* ------------------------------------------------------------------ *
 * 探测：没有 ffprobe，只能解析 `ffmpeg -i` 的 stderr
 * ------------------------------------------------------------------ */

/**
 * 从 `ffmpeg -i` 的 stderr 里抠出第一条视频流的宽高。
 *
 * 形如：
 *   Stream #0:0: Video: mjpeg (Baseline), yuvj420p(pc...), 538x530 [SAR 1:1 DAR 269:265], 25 fps
 *
 * 坑：同一行后面可能出现 `(hvc1 / 0x31637661)` 这种十六进制 tag，宽松的 /(\d+)x(\d+)/
 * 会把它读成 0x31637661。所以宽高两段都要求首位非 0，并且后面紧跟分隔符或行尾。
 */
function parseVideoSize(stderrText) {
  const lines = String(stderrText ?? '').split(/\r?\n/);
  const line = lines.find((l) => /Stream #\d+:\d+.*Video:/.test(l));
  if (!line) return null;
  const m = /(?:^|[^0-9A-Za-z])([1-9]\d{0,4})x([1-9]\d{0,4})(?=\s|,|\[|$)/.exec(line);
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (!(width >= 1 && height >= 1 && width <= 20000 && height <= 20000)) return null;
  return { width, height, line };
}

/** 探测宽高；ffmpeg 不可用/读不出就返回 null（调用方退回原图）。 */
async function probeSize(exe, file, timeoutMs = PROBE_TIMEOUT_MS) {
  const res = await runCapture(exe, ['-hide_banner', '-nostdin', '-i', file], timeoutMs);
  if (res.error) return null;
  const parsed = parseVideoSize(res.stderr);
  if (!parsed) return null;
  return { width: parsed.width, height: parsed.height };
}

/**
 * 数帧：`-f null -` 完整解码一遍，取进度行里最大的 frame= N。
 * 只在 GIF 上用（需要「帧数没变」的复核），静态图一次就 1 帧，没必要跑。
 */
async function countFrames(exe, file, timeoutMs = FRAME_COUNT_TIMEOUT_MS) {
  const res = await runCapture(
    exe,
    ['-hide_banner', '-nostdin', '-i', file, '-f', 'null', '-'],
    timeoutMs
  );
  if (res.error) return 0;
  let max = 0;
  const re = /frame=\s*(\d+)/g;
  let m;
  while ((m = re.exec(res.stderr)) !== null) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

/* ------------------------------------------------------------------ *
 * 格式识别
 * ------------------------------------------------------------------ */

/**
 * 读文件头判真实格式。
 *
 * 为什么不能只看扩展名：ws/stickers 里那些 `.png` 实测是 JPEG / GIF / WebP 混装
 * （从 QQ 收藏夹同步下来时名字沿用 resId，扩展名根本不可信）。sharp 走的是同一套
 * 「按内容嗅探」的路子。
 *
 * @returns {'png'|'jpeg'|'gif'|'webp'|'apng'|'webp-anim'|''}
 */
function sniffFormat(file) {
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      head = Buffer.alloc(4096);
      fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }

  const startsWith = (bytes) => bytes.every((b, i) => head[i] === b);

  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    // PNG 里出现 acTL 块 = APNG（动图），宁可原样发也不要缩丢动画
    return head.includes('acTL') ? 'apng' : 'png';
  }
  if (startsWith([0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith([0x47, 0x49, 0x46, 0x38])) return 'gif'; // GIF87a / GIF89a
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && head.toString('latin1', 8, 12) === 'WEBP') {
    // ANIM 块 = 动态 WebP，同样不缩
    return head.includes('ANIM') ? 'webp-anim' : 'webp';
  }
  return '';
}

/** 扩展名兜底（内容嗅探不出来时才用）。 */
function formatFromExtension(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.png') return 'png';
  if (ext === '.jpg' || ext === '.jpeg') return 'jpeg';
  if (ext === '.gif') return 'gif';
  if (ext === '.webp') return 'webp';
  return '';
}

/** 实际格式 → 输出扩展名与编码参数。返回 null 表示这个格式不处理。 */
function outputPlan(format) {
  switch (format) {
    case 'png':
      return { ext: 'png', codec: 'png', pixFmt: 'rgba', muxer: 'image2', extraArgs: [] };
    case 'jpeg':
      return { ext: 'jpg', codec: 'mjpeg', pixFmt: null, muxer: 'image2', extraArgs: ['-q:v', '3'] };
    case 'webp':
      return { ext: 'webp', codec: 'libwebp', pixFmt: null, muxer: 'webp', extraArgs: [] };
    case 'gif':
      return { ext: 'gif', codec: 'gif', pixFmt: null, muxer: 'gif', extraArgs: ['-loop', '0'] };
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ *
 * 缓存
 * ------------------------------------------------------------------ */

function cacheKey(absPath, size, mtimeMs, edge) {
  return crypto
    .createHash('sha1')
    .update(`${absPath}|${size}|${mtimeMs}|${edge}`)
    .digest('hex')
    .slice(0, 24);
}

/**
 * cacheDir 文件数超过 200 就按 mtime 删最旧的。
 * 故意不 await：清理是维护动作，不该拖慢发送；失败只记一行。
 */
function trimCache(cacheDir, log) {
  fsp
    .readdir(cacheDir, { withFileTypes: true })
    .then(async (entries) => {
      const files = entries.filter((e) => e.isFile());
      if (files.length <= MAX_CACHE_FILES) return;
      const stats = await Promise.all(
        files.map(async (entry) => {
          const p = path.join(cacheDir, entry.name);
          try {
            return { p, mtime: (await fsp.stat(p)).mtimeMs };
          } catch {
            return null;
          }
        })
      );
      const sorted = stats.filter(Boolean).sort((a, b) => a.mtime - b.mtime);
      const excess = sorted.length - MAX_CACHE_FILES;
      for (let i = 0; i < excess; i += 1) {
        try { await fsp.unlink(sorted[i].p); } catch {}
      }
    })
    .catch((error) => log(`[qq-resize] 缓存清理失败（忽略）：${error?.message ?? error}`));
}

/** 缓存命中要求：存在且非空。 */
function isUsableFile(file) {
  try {
    return fs.statSync(file).size > 0;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * 主函数
 * ------------------------------------------------------------------ */

/**
 * 生成一张**发送用副本**，返回可直接交给 QQ 投递的路径。
 *
 * @param {string} inputPath 原图（永远不改动它）
 * @param {object} [options]
 * @param {number} [options.edge=300] 目标长边（自动 clamp 到 200~450）
 * @param {string} [options.cacheDir] 副本目录，默认 `<图片目录>/.send-cache/`
 * @param {string} [options.ffmpegPath] ffmpeg 位置，默认 process.env.FFMPEG_PATH || 'ffmpeg'
 * @param {(line: string) => void} [options.log] 失败日志回调，默认 console.warn
 * @returns {Promise<string>} 缩好的副本路径；任何一步不行都是 inputPath 原值
 */
export async function resizeForQq(inputPath, options = {}) {
  const {
    edge: rawEdge = QQ_SEND_DEFAULT_EDGE,
    cacheDir = null,
    ffmpegPath = null,
    log = console.warn
  } = options;

  const say = (line) => {
    try {
      if (typeof log === 'function') log(line);
    } catch {}
  };

  const original = inputPath;
  const edge = normalizeQqSendEdge(rawEdge);
  const ffmpeg = String(ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg');

  let outPath = null;
  try {
    /* 1. 量源文件 + 判真实格式 */
    let stat;
    try {
      stat = fs.statSync(inputPath);
    } catch (error) {
      say(`[qq-resize] 源文件不可读，原样发送：${inputPath}（${error?.message ?? error}）`);
      return original;
    }
    if (!stat.isFile()) {
      say(`[qq-resize] 不是普通文件，原样发送：${inputPath}`);
      return original;
    }

    const absPath = path.resolve(inputPath);
    const sniffed = sniffFormat(absPath);
    if (sniffed === 'apng' || sniffed === 'webp-anim') {
      // 动图不缩：宁可大，也不要把动画缩丢
      say(`[qq-resize] 动图格式（${sniffed === 'apng' ? 'APNG' : '动态 WebP'}），原样发送：${inputPath}`);
      return original;
    }
    const format = sniffed || formatFromExtension(absPath);
    const plan = outputPlan(format);
    if (!plan) {
      say(`[qq-resize] 不认识的图片格式，原样发送：${inputPath}`);
      return original;
    }

    /* 2. 缓存命中直接返回（不重新编码） */
    const dir = cacheDir ? path.resolve(cacheDir) : path.join(path.dirname(absPath), DEFAULT_CACHE_DIRNAME);
    const key = cacheKey(absPath, stat.size, stat.mtimeMs, edge);
    const cached = path.join(dir, `${key}.${plan.ext}`);
    if (isUsableFile(cached)) return cached;

    /* 3. 探测长边 */
    const source = await probeSize(ffmpeg, absPath);
    if (!source) {
      say(`[qq-resize] 探不到尺寸（ffmpeg 不可用或文件损坏），原样发送：${inputPath}`);
      return original;
    }
    const longEdge = Math.max(source.width, source.height);

    /* 4. 本来就够小：不用缩 */
    if (longEdge <= edge) return original;

    /* 5. GIF 先数帧——缩完要拿它做复核 */
    let sourceFrames = 0;
    if (format === 'gif') {
      sourceFrames = await countFrames(ffmpeg, absPath);
      if (sourceFrames <= 0) {
        say(`[qq-resize] GIF 数不出帧数，无法复核，原样发送：${inputPath}`);
        return original;
      }
    }

    /* 6. 缩放：长边压到 edge 以内，等比 */
    const scale = `scale='min(${edge},iw)':'min(${edge},ih)':force_original_aspect_ratio=decrease`;
    // GIF 必须过调色板，否则 ffmpeg 默认 256 色抖动会明显变色
    const vf = format === 'gif'
      ? `${scale}:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse`
      : scale;

    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (error) {
      say(`[qq-resize] 缓存目录不可写，原样发送：${dir}（${error?.message ?? error}）`);
      return original;
    }

    // 先写临时文件再 rename：中途失败不会留下「看起来命中的半成品」
    outPath = path.join(dir, `${key}.${plan.ext}`);
    const tmpPath = `${outPath}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.part`;
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-nostdin',
      '-i', absPath,
      '-vf', vf,
      // 必须显式给编码器：输出先写 .part 临时文件，image2 按扩展名挑不到编码器时会默认
      // 落到 mjpeg —— 透明 PNG 会被压成不透明的 JPEG。
      '-c:v', plan.codec,
      ...(plan.pixFmt ? ['-pix_fmt', plan.pixFmt] : []),
      ...plan.extraArgs
    ];
    // GIF 是动图，不能只取 1 帧
    if (format !== 'gif') args.push('-frames:v', '1');
    args.push('-f', plan.muxer, tmpPath);

    const res = await runCapture(ffmpeg, args, RESIZE_TIMEOUT_MS);
    if (res.code !== 0 || res.error) {
      say(`[qq-resize] 缩放失败，原样发送：${inputPath}（${res.error || `退出码 ${res.code}`}${res.stderr ? `：${res.stderr.trim().split(/\r?\n/).slice(-1)[0]}` : ''}）`);
      try { fs.unlinkSync(tmpPath); } catch {}
      return original;
    }

    try {
      fs.renameSync(tmpPath, outPath);
    } catch (error) {
      say(`[qq-resize] 落盘失败，原样发送：${inputPath}（${error?.message ?? error}）`);
      try { fs.unlinkSync(tmpPath); } catch {}
      return original;
    }

    /* 7. 复核：尺寸还必须 ≤ edge，GIF 帧数不能变 */
    if (!isUsableFile(outPath)) {
      say(`[qq-resize] 输出为空文件，原样发送：${inputPath}`);
      try { fs.unlinkSync(outPath); } catch {}
      return original;
    }
    const after = await probeSize(ffmpeg, outPath);
    if (!after || Math.max(after.width, after.height) > edge) {
      say(`[qq-resize] 复核不过（输出 ${after ? `${after.width}x${after.height}` : '读不出尺寸'} > ${edge}），原样发送：${inputPath}`);
      try { fs.unlinkSync(outPath); } catch {}
      return original;
    }
    if (format === 'gif') {
      const afterFrames = await countFrames(ffmpeg, outPath);
      if (afterFrames !== sourceFrames) {
        say(`[qq-resize] GIF 帧数变了（${sourceFrames} → ${afterFrames}），原样发送：${inputPath}`);
        try { fs.unlinkSync(outPath); } catch {}
        return original;
      }
    }

    /* 8. 顺带维护缓存（不阻塞发送） */
    trimCache(dir, say);
    return outPath;
  } catch (error) {
    // 最后一层兜底：任何未预期异常都不能让调用方拿到 undefined / 抛错
    say(`[qq-resize] 未预期错误，原样发送：${inputPath}（${error?.message ?? error}）`);
    if (outPath && outPath !== original) {
      try { fs.unlinkSync(outPath); } catch {}
    }
    return original;
  }
}
