// W60 · VIVIAN 图片工具的安全 Node 封装层
//
// 职责边界：
//   · 所有 Pillow 重活都在 image-studio-worker.py 里做（JSON stdin/stdout，无命令行拼接）；
//   · 本文件只负责路径沙箱、图库 imageId 解析、输出落盘与 200 张临时图清理；
//   · 路径白名单只覆盖聊天图库、陪看截屏、state/media 与自身输出目录，
//     任何 `..`、越界绝对路径、指向白名单外的 symlink 一律拒绝。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const STATE_DIR = path.join(ROOT, 'state');
const STUDIO_DIR = path.join(STATE_DIR, 'image-studio');
const WORKER = path.join(HERE, 'image-studio-worker.py');
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
// 临时处理图滚动清理：超过 2h（TTL）或按 mtime 排序超出 200 张的删除；正式图库
// （album / vivian-shots / archives）根本不在 STUDIO_DIR 下，绝不被扫描。
export const OUTPUT_TTL_MS = 2 * 3600 * 1000;
export const MAX_OUTPUT_FILES = 200;

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const cfg = loadConfig();

function asDir(value, fallback) {
  const raw = String(value ?? '').trim();
  return path.resolve(raw || fallback);
}

function allowedRoots() {
  const sessionCwd = asDir(cfg.sessionCwd, path.join(ROOT, 'vivian', 'workspace'));
  const seeShots = asDir(cfg.socialV2?.see?.shotsDir, path.join(STATE_DIR, 'see-shots'));
  const album = asDir(cfg.imageStudio?.albumDir, path.join(sessionCwd, 'images'));
  const vivianShots = asDir(cfg.imageStudio?.shotsDir, path.join(sessionCwd, 'shots'));
  return [
    { id: 'output', dir: STUDIO_DIR },
    { id: 'album', dir: album },
    { id: 'see-shots', dir: seeShots },
    { id: 'vivian-shots', dir: vivianShots },
    { id: 'omni-frames', dir: path.join(sessionCwd, 'omni-frames') },
    { id: 'inbound-bundles', dir: path.join(ROOT, 'temp', 'inbound-bundles') },
    { id: 'vivian-temp', dir: path.resolve(ROOT, '..', 'vivian', 'temp') },
    { id: 'attachments', dir: path.resolve(ROOT, '..', 'vivian', 'home', 'attachments') },
    { id: 'media', dir: path.join(STATE_DIR, 'media') },
  ].map((root) => ({ ...root, real: safeRealpath(root.dir) }));
}

export function getAllowedRoots() {
  return allowedRoots().map(({ id, dir }) => ({ id, dir }));
}

function safeRealpath(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    try {
      return fs.realpathSync(target);
    } catch {
      return path.resolve(target);
    }
  }
}

function normalizeForCompare(value) {
  return path.resolve(String(value ?? '')).replace(/[\\/]+$/, '').toLowerCase();
}

function isWithin(child, parent) {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function hasTraversal(value) {
  return String(value ?? '').split(/[\\/]+/).some((part) => part === '..');
}

function looksLikeImageFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return false;
    const ext = path.extname(file).toLowerCase();
    if (IMAGE_EXTS.has(ext)) return true;
    // 无扩展名附件对象（如 attachments/v1/objects/...）：检查文件头魔数
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(12);
      const n = fs.readSync(fd, buf, 0, 12, 0);
      if (n < 4) return false;
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
      if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
      if (buf.toString('ascii', 0, 4) === 'GIF8') return true; // GIF
      if (n >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return true;
      if (buf[0] === 0x42 && buf[1] === 0x4d) return true; // BMP
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * 断言输入图片位于白名单内。返回规范化后的绝对路径。
 * 拒绝：空值、NUL、任何 `..` 片段、不存在、非图片扩展名、realpath 逃逸。
 */
export function assertAllowedImagePath(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('缺少图片路径');
  if (raw.includes('\u0000') || hasTraversal(raw)) throw new Error('路径包含非法片段（.. 或 NUL）');
  const candidates = path.isAbsolute(raw)
    ? [path.resolve(raw)]
    : [path.resolve(ROOT, raw), ...allowedRoots().map((root) => path.resolve(root.dir, raw))];
  const roots = allowedRoots();
  let lastError = null;
  for (const candidate of candidates) {
    if (!looksLikeImageFile(candidate)) {
      lastError = new Error('图片不存在或不是支持的图片格式');
      continue;
    }
    const real = safeRealpath(candidate);
    const hit = roots.find((root) => isWithin(real, safeRealpath(root.dir)));
    if (hit) return real;
    lastError = new Error('图片路径不在允许的图库/截屏/输出目录内');
  }
  throw lastError || new Error('图片路径不在允许目录内');
}

export function isAllowedImagePath(value) {
  try {
    assertAllowedImagePath(value);
    return true;
  } catch {
    return false;
  }
}

function assertAllowedOutputPath(outputPath) {
  const raw = String(outputPath ?? '').trim();
  if (!raw) throw new Error('缺少输出路径');
  if (raw.includes('\u0000') || hasTraversal(raw)) throw new Error('输出路径包含非法片段');
  const realStudio = safeRealpath(STUDIO_DIR);
  const parentReal = safeRealpath(fs.existsSync(path.dirname(raw)) ? path.dirname(raw) : STUDIO_DIR);
  const target = path.resolve(raw);
  if (!isWithin(safeRealpath(parentReal), realStudio)) throw new Error('输出路径必须位于 state/image-studio');
  if (!isWithin(target, STUDIO_DIR)) throw new Error('输出路径必须位于 state/image-studio');
  fs.mkdirSync(STUDIO_DIR, { recursive: true });
  return target;
}

function readAlbumIndex() {
  const album = allowedRoots().find((root) => root.id === 'album');
  if (!album) return [];
  try {
    let text = fs.readFileSync(path.join(album.dir, 'index.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 把 qq_image 的 imageId 映射到相册里的真实文件。 */
export function resolveImageId(imageId) {
  const id = String(imageId ?? '').trim();
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('imageId 只能是字母、数字、下划线或连字符');
  const hit = readAlbumIndex().find((entry) => String(entry?.imageId ?? '') === id);
  if (!hit) throw new Error(`图库里没有 imageId=${id}（先用 qq_image action=list 查）`);
  const album = allowedRoots().find((root) => root.id === 'album');
  const fileName = String(hit.file ?? '').replace(/[/\\]/g, '');
  if (!fileName || fileName !== path.basename(fileName)) throw new Error('相册索引里的文件名非法');
  return assertAllowedImagePath(path.join(album.dir, fileName));
}

/** 接受 imageId 或白名单内的本地路径，统一返回真实绝对路径。 */
export function resolveImageInput(input) {
  const value = String(input ?? '').trim();
  if (!value) throw new Error('缺少 image（图库 imageId 或白名单内路径）');
  if (hasTraversal(value) || value.includes('\u0000')) throw new Error('图片引用包含非法片段');
  if (/^[A-Za-z0-9_-]+$/.test(value) && !/[.\\/]/.test(value)) {
    return resolveImageId(value);
  }
  return assertAllowedImagePath(value);
}

function stamp() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
}

function makeOutputPath(prefix, ext = 'png') {
  fs.mkdirSync(STUDIO_DIR, { recursive: true });
  const safePrefix = String(prefix || 'img').replace(/[^\w-]/g, '') || 'img';
  const safeExt = String(ext || 'png').replace(/^\.+/, '').replace(/[^\w]/g, '') || 'png';
  return path.join(STUDIO_DIR, `${safePrefix}-${stamp()}-${crypto.randomBytes(3).toString('hex')}.${safeExt}`);
}

export function saveBuffer(buffer, prefix = 'shot') {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('没有图片字节');
  let ext = '.jpg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ext = '.png';
  else if (buffer.length >= 3 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) ext = '.gif';
  else if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') ext = '.webp';
  else if (!(buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)) {
    throw new Error('内容不是有效的 PNG/JPEG/GIF/WebP 图片');
  }
  const target = makeOutputPath(prefix, ext);
  fs.writeFileSync(target, buffer, { mode: 0o600 });
  cleanupOldOutputs();
  return target;
}

/**
 * 只清理本目录里的旧图片：超过 TTL（默认 2h）或按 mtime 排序超出 limit（默认 200）的删除。
 * 🔴 只扫 dir 下的图片文件；album / vivian-shots / archives 等正式图库不在扫描路径内，绝不触碰。
 * dir 仅测试注入用，生产调用不传（默认 STUDIO_DIR）；单项失败静默，不影响当前操作。
 * @returns {{removed:number, kept:number}}
 */
export function cleanupOldOutputs(limit = MAX_OUTPUT_FILES, { ttlMs = OUTPUT_TTL_MS, now = Date.now(), dir = STUDIO_DIR } = {}) {
  try {
    const root = path.resolve(dir || STUDIO_DIR);
    if (!fs.existsSync(root)) return { removed: 0, kept: 0 };
    const files = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && IMAGE_EXTS.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => {
        const full = path.join(root, entry.name);
        try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);
    const ttl = Math.max(0, Number(ttlMs) || 0);
    const removed = [];
    for (const item of files) {
      if (now - item.mtime > ttl) removed.push(item.full);
    }
    const fresh = files.filter((item) => !removed.includes(item.full));
    for (const item of fresh.slice(Math.max(0, Math.round(Number(limit)) || 0))) {
      removed.push(item.full);
    }
    for (const full of removed) {
      try { fs.unlinkSync(full); } catch {}
    }
    return { removed: removed.length, kept: Math.max(0, files.length - removed.length) };
  } catch {
    return { removed: 0, kept: 0 };
  }
}

let pythonCache = null;

/** 本机带 Pillow 12.x 的 Python；可用 VIVIAN_PYTHON / config.imageStudio.python 覆盖。 */
export function resolvePython() {
  if (pythonCache && fs.existsSync(pythonCache)) return pythonCache;
  const candidates = [
    process.env.VIVIAN_PYTHON,
    process.env.IMAGE_STUDIO_PYTHON,
    cfg.imageStudio?.python,
    path.join(ROOT, 'dsh', 'resources', 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe'),
    'E:\\APPS\\PHP\\python.exe',
    'python',
  ].map((value) => String(value ?? '').trim()).filter(Boolean);
  for (const candidate of [...new Set(candidates)]) {
    const probe = spawnSync(candidate, ['-c', 'import PIL,sys;print(PIL.__version__)'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    if (probe.status === 0 && /^12\./.test(String(probe.stdout ?? '').trim())) {
      pythonCache = candidate;
      return candidate;
    }
  }
  throw new Error('找不到带 Pillow 12.x 的 Python；设置 VIVIAN_PYTHON 或 config.imageStudio.python');
}

function runWorker(payload) {
  const python = resolvePython();
  const res = spawnSync(python, [WORKER], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
  });
  if (res.error) throw new Error(`Pillow worker 启动失败：${res.error.message}`);
  const text = String(res.stdout ?? '').trim();
  if (!text) throw new Error(`Pillow worker 无输出${res.stderr ? `：${String(res.stderr).slice(-400)}` : ''}`);
  let data;
  try {
    data = JSON.parse(text.split(/\r?\n/).filter(Boolean).pop());
  } catch {
    throw new Error(`Pillow worker 返回非 JSON：${text.slice(-400)}`);
  }
  if (!data || data.ok !== true) throw new Error(String(data?.error || 'Pillow 处理失败'));
  if (String(payload?.action || '') !== 'info') cleanupOldOutputs();
  return data;
}

function workerPayload(action, inputPath, outputPath, extra = {}) {
  const realInput = assertAllowedImagePath(inputPath);
  const realOutput = action === 'info' ? '' : assertAllowedOutputPath(outputPath);
  return runWorker({ action, inputPath: realInput, outputPath: realOutput, ...extra });
}

/** 裁剪：region 支持归一化 [x1,y1,x2,y2] / 像素 {x,y,w,h} / 九宫格名。 */
export function cropImage(image, { region, box } = {}) {
  const resolved = resolveImageInput(image);
  const ext = path.extname(resolved).toLowerCase() === '.png' ? 'png' : 'jpg';
  const target = makeOutputPath('crop', ext);
  return workerPayload('crop', resolved, target, { region: region ?? box });
}

/** 局部放大：默认 2×，最大 4×，输出最长边硬上限 4096。 */
export function zoomImage(image, { region, box, scale = 2, sharpen = true, format } = {}) {
  const resolved = resolveImageInput(image);
  const numeric = Number(scale);
  const clamped = Number.isFinite(numeric) ? Math.max(1, Math.min(4, numeric)) : 2;
  const ext = format === 'png' ? 'png' : format === 'jpg' ? 'jpg' : (path.extname(resolved).toLowerCase() === '.png' && clamped <= 1 ? 'png' : 'jpg');
  const target = makeOutputPath('zoom', ext);
  return workerPayload('zoom', resolved, target, {
    region: region ?? box,
    scale: clamped,
    sharpen: sharpen !== false,
  });
}

/** 组合编辑：rotate / resize / rect / arrow / mosaic / blur / text。 */
export function editImage(image, { ops } = {}) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('edit 需要非空 ops 数组');
  const target = makeOutputPath('edit', 'png');
  return workerPayload('edit', resolveImageInput(image), target, { ops });
}

export function imageInfo(image) {
  const resolved = resolveImageInput(image);
  const data = workerPayload('info', resolved, resolved);
  return { ok: true, imagePath: resolved, width: data.width, height: data.height };
}

/**
 * 细节识别：裁剪 + 默认 2.5× 锐化落盘，再走 see.js 的 askAboutFrame 视觉链路。
 * 返回 {ok, detailImagePath, width, height, analysis}；模型失败原样抛出，不伪造分析。
 */
export async function inspectDetail(image, { region, box, scale = 1, question, seeConfig } = {}) {
  const ask = String(question ?? '').trim();
  if (!ask) throw new Error('inspect_detail 必须提供 question（例如「右下角的小字写着什么」）');
  const numeric = Number(scale);
  const clamped = Number.isFinite(numeric) ? Math.max(1, Math.min(4, numeric)) : 1;
  const target = makeOutputPath('detail', 'jpg');
  const data = workerPayload('zoom', resolveImageInput(image), target, {
    region: region ?? box,
    scale: clamped,
    sharpen: clamped > 1,
  });
  const buffer = fs.readFileSync(data.outPath);
  // 懒加载：只有真正做 inspect_detail 才需要视觉模型配置与 see.js 的依赖。
  const { askAboutFrame } = await import('./see.js');
  const seeOpts = seeConfig && typeof seeConfig === 'object' ? seeConfig : {};
  const answer = await askAboutFrame({
    ...seeOpts,
    localBaseUrl: seeOpts.localBaseUrl || 'http://127.0.0.1:8080',
    localModel: seeOpts.localModel || 'LMC CHAT',
    buffer,
    question: ask,
    maxTokens: 800,
  });
  if (!answer?.ok) throw new Error(String(answer?.why || '视觉模型没有返回可读结果'));
  return {
    ok: true,
    detailImagePath: data.outPath,
    width: data.width,
    height: data.height,
    analysis: String(answer.text ?? '').trim(),
  };
}

export { STUDIO_DIR, WORKER };
