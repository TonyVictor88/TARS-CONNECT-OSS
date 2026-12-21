/**
 * see-cinema.mjs · 本地电影/长视频时间轴编排器（方案 A 的纯本地实现）
 *
 * 职责边界：
 *   · 只做「片源 → 台词时间轴 → tick 上下文 / 按需单帧」这段轻量编排，不安装
 *     open-watch-cinema，不起浏览器、不占 GPU、不造第二个聊天代理；
 *   · probeCinemaSource 探测本地视频与外挂/内封字幕；cinemaTick 输出增量台词包，
 *     bridge.js 可直接注入 WATCH_FACT_PROMPT；cinemaGetFrame 按播放时间抓一帧 JPEG。
 *
 * 安全边界（硬约束）：
 *   · 只接受本地绝对路径视频，拒绝 http/https/ftp 等公网协议、`..` 穿越与 UNC；
 *   · 所有 ffmpeg 调用一律 `execFile(exe, argvArray, opts)`，绝不拼 shell 字符串；
 *   · 抓帧走 image2pipe 回内存，不落临时文件；
 *   · 字幕/内封提取失败、超时、ffmpeg 缺失全部安全降级，不抛异常。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v']);
const SUBTITLE_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa']);
const SUBTITLE_DISCOVER_ORDER = ['.srt', '.vtt', '.ass', '.ssa'];
const DEFAULT_WINDOW_MS = 30000;
const DEFAULT_MAX_LINES = 12;
const DEFAULT_FRAME_INTERVAL_MS = 15000;
const DEFAULT_GAP_MS = 3000;
const MAX_SUBTITLE_BYTES = 16 * 1024 * 1024;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_FFMPEG_TIMEOUT_MS = 60000;
const SESSION_CACHE_LIMIT = 32;

function textOf(value, max = 400) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

function decodeSubtitleBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) return stripBom(String(buffer ?? ''));
  const b = buffer;
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    return stripBom(b.subarray(3).toString('utf8'));
  }
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
    return stripBom(b.subarray(2).toString('utf16le'));
  }
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    // UTF-16BE：Node 没有直接 BE 解码器，按 16 位交换后走 utf16le。
    const copy = Buffer.from(b.subarray(2));
    for (let i = 0; i + 1 < copy.length; i += 2) {
      const t = copy[i];
      copy[i] = copy[i + 1];
      copy[i + 1] = t;
    }
    return stripBom(copy.toString('utf16le'));
  }
  return stripBom(b.toString('utf8'));
}

function decodeEntities(input) {
  return String(input ?? '').replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi, (match, token) => {
    const key = String(token).toLowerCase();
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    if (named[key] !== undefined) return named[key];
    if (key.startsWith('#x')) {
      const n = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    }
    if (key.startsWith('#')) {
      const n = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    }
    return match;
  });
}

/** 字幕正文清洗：去 HTML / ASS 特效标签与实体，压成一行。 */
function cleanSubtitleText(input) {
  return decodeEntities(String(input ?? ''))
    .replace(/\r/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/\\N|\\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatTimecode(ms, { millis = false } = {}) {
  const total = Math.max(0, Math.floor(Number(ms) || 0));
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const msPart = total % 1000;
  const hh = String(h).padStart(2, '0');
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return millis ? `${hh}:${mm}:${ss}.${String(msPart).padStart(3, '0')}` : `${hh}:${mm}:${ss}`;
}

function parseTimeToken(raw) {
  const value = String(raw ?? '').trim().replace(',', '.');
  if (!value || !/^\d+(?::\d+){0,2}(?:\.\d{1,3})?$/.test(value)) return null;
  const parts = value.split(':');
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  let h = 0;
  let m = 0;
  let s = 0;
  if (nums.length === 3) [h, m, s] = nums;
  else if (nums.length === 2) [m, s] = nums;
  else [s] = nums;
  return Math.round((h * 3600 + m * 60 + s) * 1000);
}

function parseTimeRange(line) {
  const idx = String(line ?? '').indexOf('-->');
  if (idx < 0) return null;
  const left = String(line).slice(0, idx).trim().split(/\s+/).pop();
  const right = String(line).slice(idx + 3).trim().split(/\s+/)[0];
  const startMs = parseTimeToken(left);
  const endMs = parseTimeToken(right);
  if (startMs === null || endMs === null) return null;
  return { startMs, endMs };
}

function detectSubtitleExt(text, ext = '') {
  const lower = String(ext ?? '').trim().toLowerCase();
  if (lower && SUBTITLE_EXTS.has(lower)) return lower;
  const s = stripBom(text);
  if (/^WEBVTT/i.test(s) || /NOTE\s*\n/.test(s)) return '.vtt';
  if (/^[Script Info]/i.test(s) || /^Dialogue\s*:/im.test(s)) return '.ass';
  return '.srt';
}

function parseSrtLike(text, ext) {
  const s = stripBom(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = s.split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    while (lines.length && !lines[0].trim()) lines.shift();
    if (!lines.length) continue;
    const first = lines[0].trim();
    if (/^WEBVTT/i.test(first) || /^NOTE(?:\s|$)/i.test(first) || /^STYLE(?:\s|$)/i.test(first) || /^REGION(?:\s|$)/i.test(first)) {
      continue;
    }
    const timeIdx = lines.findIndex((line) => line.includes('-->'));
    if (timeIdx < 0) continue;
    const range = parseTimeRange(lines[timeIdx]);
    if (!range) continue;
    const body = cleanSubtitleText(lines.slice(timeIdx + 1).join('\n'));
    if (!body) continue;
    cues.push({
      startMs: range.startMs,
      endMs: Math.max(range.startMs, range.endMs),
      text: body
    });
  }
  return cues;
}

function parseAss(text) {
  const lines = stripBom(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const cues = [];
  let inEvents = false;
  let fields = null;
  const defaultFields = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      inEvents = /^\[Events\]$/i.test(trimmed);
      if (!inEvents) fields = null;
      continue;
    }
    if (!inEvents) continue;

    const formatMatch = trimmed.match(/^Format\s*:(.*)$/i);
    if (formatMatch) {
      fields = formatMatch[1].split(',').map((v) => v.trim().toLowerCase());
      continue;
    }
    const dialogueMatch = line.match(/^\s*Dialogue\s*:(.*)$/i);
    if (!dialogueMatch) continue;

    const useFields = fields && fields.length ? fields : defaultFields;
    const parts = dialogueMatch[1].trim().split(',');
    const startIdx = useFields.indexOf('start');
    const endIdx = useFields.indexOf('end');
    const textIdx = useFields.indexOf('text');
    if (startIdx < 0 || endIdx < 0 || textIdx < 0) continue;
    const startMs = parseTimeToken(parts[startIdx]);
    const endMs = parseTimeToken(parts[endIdx]);
    if (startMs === null || endMs === null) continue;
    const body = cleanSubtitleText(parts.slice(textIdx).join(','));
    if (!body) continue;
    cues.push({ startMs, endMs: Math.max(startMs, endMs), text: body });
  }
  return cues;
}

function sortCues(cues) {
  return (Array.isArray(cues) ? cues : [])
    .filter((c) => c && Number.isFinite(Number(c.startMs)) && Number.isFinite(Number(c.endMs)))
    .map((c) => ({
      startMs: Math.max(0, Math.round(Number(c.startMs))),
      endMs: Math.max(0, Math.round(Number(c.endMs))),
      text: cleanSubtitleText(c.text)
    }))
    .filter((c) => c.text && c.endMs >= c.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

/**
 * 解析 SRT / VTT / ASS(SSA) 字幕文本。
 * 返回按 startMs 升序的 `{ startMs, endMs, text }[]`；坏块直接跳过，不抛异常。
 */
export function parseSubtitles(text, ext = '') {
  const kind = detectSubtitleExt(text, ext);
  if (kind === '.ass' || kind === '.ssa') return sortCues(parseAss(text));
  return sortCues(parseSrtLike(text, kind));
}

// ── 路径安全 ────────────────────────────────────────────────────────────────

function localPathError(raw, { subtitle = false } = {}) {
  const value = String(raw ?? '').trim();
  const label = subtitle ? '字幕' : '视频';
  if (!value) return fail('missing_path', `${label}路径为空`);
  if (value.includes('\0')) return fail('bad_path', `${label}路径包含 NUL 字符`);
  // Windows 盘符 `C:\` 是本地路径；除盘符外的任何 scheme 一律按公网/非本地拒绝。
  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value);
  const isDrive = /^[A-Za-z]:[\\/]/.test(value);
  if (hasScheme && !isDrive) return fail('remote_url', `${label}只接受本地路径，拒绝远程协议：${value.slice(0, 80)}`);
  if (/^\\\\/.test(value) || /^\/\//.test(value)) return fail('unc_path', `${label}拒绝 UNC 网络路径：${value.slice(0, 80)}`);

  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    decoded = value;
  }
  for (const candidate of [value, decoded]) {
    if (candidate.split(/[\\/]+/).some((part) => part === '..')) {
      return fail('path_traversal', `${label}路径包含 .. 穿越：${value.slice(0, 80)}`);
    }
  }
  if (!path.isAbsolute(decoded)) return fail('not_absolute', `${label}必须是本地绝对路径：${value.slice(0, 80)}`);
  return { ok: true, value: path.normalize(decoded) };
}

function safeSubtitlePath(raw, videoFile) {
  const value = String(raw ?? '').trim();
  if (!value) return { ok: true, value: '' };
  if (value.includes('\0')) return fail('bad_path', '字幕路径包含 NUL 字符');
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) {
    return fail('remote_url', `字幕只接受本地路径，拒绝远程协议：${value.slice(0, 80)}`);
  }
  if (/^\\\\/.test(value) || /^\/\//.test(value)) return fail('unc_path', `字幕拒绝 UNC 网络路径：${value.slice(0, 80)}`);
  if (/^\\\\/.test(value) || /^\/\//.test(value)) return fail('unc_path', `字幕拒绝 UNC 网络路径：${value.slice(0, 80)}`);
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    decoded = value;
  }
  for (const candidate of [value, decoded]) {
    if (candidate.split(/[\\/]+/).some((part) => part === '..')) {
      return fail('path_traversal', `字幕路径包含 .. 穿越：${value.slice(0, 80)}`);
    }
  }
  let resolved = decoded;
  if (!path.isAbsolute(resolved)) {
    if (/[\\/]/.test(resolved) || resolved.startsWith('.')) {
      return fail('not_absolute', `字幕相对路径只允许单文件名：${value.slice(0, 80)}`);
    }
    resolved = path.join(path.dirname(videoFile), resolved);
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!SUBTITLE_EXTS.has(ext)) return fail('unsupported_subtitle_ext', `字幕扩展名不在白名单：${ext || '(空)'}`);
  return { ok: true, value: path.normalize(resolved) };
}

function discoverSubtitle(videoFile) {
  const dir = path.dirname(videoFile);
  const base = path.basename(videoFile, path.extname(videoFile));
  for (const ext of SUBTITLE_DISCOVER_ORDER) {
    const candidate = path.join(dir, `${base}${ext}`);
    try {
      if (fs.statSync(candidate).isFile()) return { path: candidate, ext };
    } catch {}
  }
  return null;
}

/**
 * 把调用方给的片源（字符串或对象）规整成安全的本地路径。
 * 不读文件内容；存在性在 probeCinemaSource 里检查。
 */
export function resolveCinemaSource(srcObj = {}) {
  const input = typeof srcObj === 'string' ? { file: srcObj } : (srcObj && typeof srcObj === 'object' ? srcObj : {});
  const rawFile = input.file ?? input.filePath ?? input.path ?? input.src ?? '';
  const video = localPathError(rawFile);
  if (!video.ok) return video;

  const ext = path.extname(video.value).toLowerCase();
  if (!VIDEO_EXTS.has(ext)) {
    return fail('unsupported_video_ext', `视频扩展名不在白名单 ${[...VIDEO_EXTS].join('/')}：${ext || '(空)'}`);
  }

  let subtitlePath = '';
  let subtitleExt = '';
  let subtitleExplicit = false;
  if (typeof input.subtitle === 'string' && input.subtitle.trim()) {
    const sub = safeSubtitlePath(input.subtitle, video.value);
    if (!sub.ok) return sub;
    subtitlePath = sub.value;
    subtitleExt = path.extname(subtitlePath).toLowerCase();
    subtitleExplicit = true;
  } else if (input.subtitle && typeof input.subtitle === 'object' && !Array.isArray(input.subtitle)) {
    const subRaw = input.subtitle.path ?? input.subtitle.file ?? '';
    if (String(subRaw).trim()) {
      const sub = safeSubtitlePath(subRaw, video.value);
      if (!sub.ok) return sub;
      subtitlePath = sub.value;
      subtitleExt = path.extname(subtitlePath).toLowerCase();
      subtitleExplicit = true;
    }
  }

  if (!subtitlePath && input.discoverSubtitle !== false) {
    const found = discoverSubtitle(video.value);
    if (found) {
      subtitlePath = found.path;
      subtitleExt = found.ext;
    }
  }

  let subtitleExists = false;
  try {
    subtitleExists = !!subtitlePath && fs.statSync(subtitlePath).isFile();
  } catch {
    subtitleExists = false;
  }

  return {
    ok: true,
    file: video.value,
    ext,
    subtitle: subtitlePath,
    subtitlePath,
    subtitleExt,
    subtitleExists,
    subtitleExplicit,
    ffmpegPath: resolveFfmpegPath(input.ffmpegPath)
  };
}

// ── ffmpeg 解析与安全执行 ───────────────────────────────────────────────────

function unquotePath(value) {
  const s = String(value ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}

function findWingetFfmpeg() {
  const local = process.env.LOCALAPPDATA;
  if (!local) return '';
  const link = path.join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe');
  try {
    if (fs.statSync(link).isFile()) return link;
  } catch {}
  const packages = path.join(local, 'Microsoft', 'WinGet', 'Packages');
  let entries = [];
  try {
    entries = fs.readdirSync(packages, { withFileTypes: true });
  } catch {
    return '';
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/ffmpeg/i.test(entry.name)) continue;
    const root = path.join(packages, entry.name);
    for (const candidate of [root, path.join(root, 'bin')]) {
      try {
        const files = fs.readdirSync(candidate, { withFileTypes: true });
        for (const file of files) {
          if (file.isFile() && /^ffmpeg(\.exe)?$/i.test(file.name)) return path.join(candidate, file.name);
        }
      } catch {}
    }
  }
  return '';
}

/** ffmpeg 解析顺序：显式参数 > FFMPEG_PATH > 仓库 tools > winget link/包 > Program Files > PATH 的 ffmpeg。 */
export function resolveFfmpegPath(ffmpegPath = '') {
  const explicit = unquotePath(ffmpegPath || process.env.FFMPEG_PATH || '');
  if (explicit) return explicit;
  const bundled = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'ffmpeg', 'ffmpeg.exe');
  for (const candidate of [bundled, path.join(path.dirname(bundled), 'bin', 'ffmpeg.exe')]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  const winget = findWingetFfmpeg();
  if (winget) return winget;
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    if (!base) continue;
    const candidate = path.join(base, 'ffmpeg', 'bin', 'ffmpeg.exe');
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return 'ffmpeg';
}

function runExecFile(impl, exe, args, options) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (error, stdout, stderr) => {
      if (settled) return;
      settled = true;
      resolve({ error, stdout, stderr });
    };
    try {
      const maybe = impl(exe, args, options, (error, stdout, stderr) => finish(error, stdout, stderr));
      if (maybe && typeof maybe.then === 'function') {
        maybe.then((value) => finish(null, value?.stdout ?? value, value?.stderr ?? '')).catch((error) => finish(error));
      } else if (typeof maybe === 'string' || Buffer.isBuffer(maybe)) {
        finish(null, maybe, '');
      }
    } catch (error) {
      finish(error);
    }
  });
}

function normalizeExecError(error, timeoutMs) {
  if (!error) return '';
  const code = String(error.code ?? '');
  if (error.killed || error.signal || code === 'ETIMEDOUT') return `ffmpeg 超时（${timeoutMs}ms）`;
  return `ffmpeg 执行失败：${error.message ?? String(error)}`;
}

async function readSubtitleFile(filePath) {
  const buffer = await fsp.readFile(filePath);
  if (buffer.length > MAX_SUBTITLE_BYTES) {
    return fail('subtitle_too_large', `字幕超过 ${MAX_SUBTITLE_BYTES} 字节：${filePath}`);
  }
  return { ok: true, text: decodeSubtitleBuffer(buffer) };
}

async function extractEmbeddedSubtitle(file, opts = {}) {
  const ffmpeg = resolveFfmpegPath(opts.ffmpegPath);
  const timeoutMs = clampInt(opts.timeoutMs, 10000, 500, MAX_FFMPEG_TIMEOUT_MS);
  const impl = typeof opts.execFile === 'function' ? opts.execFile : execFile;
  const args = ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:s:0', '-f', 'srt', 'pipe:1'];
  const run = await runExecFile(impl, ffmpeg, args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8'
  });
  const stdout = Buffer.isBuffer(run.stdout) ? run.stdout.toString('utf8') : String(run.stdout ?? '');
  const cues = stdout.trim() ? parseSubtitles(stdout, '.srt') : [];
  if (cues.length) return { ok: true, cues, ffmpeg, error: '' };
  return {
    ok: false,
    cues: [],
    ffmpeg,
    code: run.error ? (run.error.killed || run.error.signal ? 'ffmpeg_timeout' : 'ffmpeg_failed') : 'no_embedded_subtitle',
    error: normalizeExecError(run.error, timeoutMs) || '没有可提取的内封字幕'
  };
}

/**
 * 片源探测：校验本地路径 → 读外挂字幕（显式优先，其次同目录同名）→ 没有则尝试内封字幕。
 * 任何字幕失败都只降级为空台词表 + warnings，整个 probe 不抛异常。
 */
export async function probeCinemaSource(filePath, opts = {}) {
  const input = typeof filePath === 'string'
    ? { file: filePath, ...(opts && typeof opts === 'object' ? opts : {}) }
    : { ...(filePath && typeof filePath === 'object' ? filePath : {}), ...(opts && typeof opts === 'object' ? opts : {}) };
  const source = resolveCinemaSource(input);
  if (!source.ok) return { ...source, file: '', warnings: [] };

  let stat;
  try {
    stat = await fsp.stat(source.file);
  } catch (error) {
    return fail('file_missing', `视频文件不存在或不可读：${source.file}`, { file: source.file, warnings: [] });
  }
  if (!stat.isFile()) return fail('not_file', `片源不是普通文件：${source.file}`, { file: source.file, warnings: [] });

  const warnings = [];
  let subtitlePath = source.subtitlePath || '';
  let subtitleExt = source.subtitleExt || (subtitlePath ? path.extname(subtitlePath).toLowerCase() : '');
  let cues = [];
  let subtitleSource = 'none';
  let subtitleError = '';

  if (subtitlePath) {
    try {
      const read = await readSubtitleFile(subtitlePath);
      if (read.ok) {
        cues = parseSubtitles(read.text, subtitleExt);
        subtitleSource = 'external';
        if (!cues.length) warnings.push(`外挂字幕没有解析出有效台词：${subtitlePath}`);
      } else {
        subtitleError = read.error;
        warnings.push(`${read.code}：${read.error}`);
      }
    } catch (error) {
      subtitleError = `读取字幕失败：${error?.message ?? error}`;
      warnings.push(subtitleError);
    }
  }

  if (!cues.length && (!source.subtitlePath || !source.subtitleExists)) {
    const ffmpeg = resolveFfmpegPath(opts.ffmpegPath ?? input.ffmpegPath ?? source.ffmpegPath);
    const embedded = await extractEmbeddedSubtitle(source.file, {
      ffmpegPath: ffmpeg,
      timeoutMs: opts.timeoutMs,
      execFile: opts.execFile
    });
    if (embedded.ok && embedded.cues.length) {
      cues = embedded.cues;
      subtitleSource = 'embedded';
      subtitlePath = '';
      subtitleExt = '.srt';
      warnings.push('使用内封字幕（ffmpeg -map 0:s:0）');
    } else {
      subtitleError = embedded.error || subtitleError;
      warnings.push(`内封字幕不可用（${embedded.code}）：${embedded.error}`);
    }
  }

  cues = sortCues(cues);
  const subtitleInfo = {
    path: subtitlePath,
    ext: subtitleExt,
    source: subtitleSource,
    embedded: subtitleSource === 'embedded',
    cueCount: cues.length,
    error: subtitleError
  };

  return {
    ok: true,
    file: source.file,
    ext: source.ext,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    subtitle: subtitlePath,
    subtitlePath,
    subtitleExt,
    subtitleSource,
    subtitleInfo,
    cues,
    subtitles: cues,
    warnings,
    ffmpegPath: resolveFfmpegPath(opts.ffmpegPath ?? input.ffmpegPath ?? source.ffmpegPath)
  };
}

// ── 时间轴 tick ─────────────────────────────────────────────────────────────

function looksLikeSubtitleText(value) {
  const s = String(value ?? '');
  return s.includes('-->') || /^WEBVTT/i.test(s.trim()) || /^[Script Info]/i.test(s.trim()) || /^Dialogue\s*:/im.test(s);
}

function cuesFromInput(input, resolved) {
  const direct = Array.isArray(input.cues)
    ? input.cues
    : Array.isArray(input.subtitles)
      ? input.subtitles
      : Array.isArray(input.subtitleLines)
        ? input.subtitleLines
        : null;
  if (direct) return sortCues(direct);

  const subtitle = input.subtitle;
  if (Array.isArray(subtitle)) return sortCues(subtitle);
  if (subtitle && typeof subtitle === 'object') {
    if (Array.isArray(subtitle.cues)) return sortCues(subtitle.cues);
    if (Array.isArray(subtitle.lines)) return sortCues(subtitle.lines);
    if (typeof subtitle.path === 'string' && subtitle.path.trim()) {
      const sub = safeSubtitlePath(subtitle.path, resolved.file);
      if (!sub.ok) return [];
      try {
        return sortCues(parseSubtitles(decodeSubtitleBuffer(fs.readFileSync(sub.value)), path.extname(sub.value)));
      } catch {
        return [];
      }
    }
  }

  if (typeof input.subtitleText === 'string' && input.subtitleText.trim()) {
    return sortCues(parseSubtitles(input.subtitleText, input.subtitleExt || '.srt'));
  }
  if (typeof subtitle === 'string' && looksLikeSubtitleText(subtitle)) {
    return sortCues(parseSubtitles(subtitle, input.subtitleExt || '.srt'));
  }

  const subPath = resolved.subtitlePath || '';
  if (subPath) {
    try {
      return sortCues(parseSubtitles(decodeSubtitleBuffer(fs.readFileSync(subPath)), path.extname(subPath)));
    } catch {
      return [];
    }
  }
  return [];
}

function lineView(cue) {
  return { startMs: cue.startMs, endMs: cue.endMs, text: cue.text, timecode: formatTimecode(cue.startMs) };
}

/**
 * 时间轴上下文包（方案 A 的 tick）。
 *
 * 入参可以是 probeCinemaSource 的返回对象，也可以直接给：
 *   { file, subtitle, positionMs, lastCursorMs, windowMs = 30000, maxLines = 12 }
 * `lastCursorMs` 是上一跳的 nextCursorMs；同一位置重复 tick 时 deltaLines 为空。
 */
export function cinemaTick(stateOrOpts = {}, extra = {}) {
  const input = {
    ...(stateOrOpts && typeof stateOrOpts === 'object' ? stateOrOpts : {}),
    ...(extra && typeof extra === 'object' ? extra : {})
  };
  const rawFile = input.file ?? input.filePath ?? input.path ?? input.src ?? '';
  if (!rawFile) return fail('missing_file', 'cinemaTick 需要片源 file');

  const subtitleArg = (typeof input.subtitle === 'string' && !looksLikeSubtitleText(input.subtitle))
    ? input.subtitle
    : (input.subtitlePath ?? '');
  const resolved = resolveCinemaSource({
    file: rawFile,
    subtitle: subtitleArg,
    ffmpegPath: input.ffmpegPath,
    discoverSubtitle: input.discoverSubtitle
  });
  if (!resolved.ok) return { ...resolved, file: String(rawFile) };

  const cues = cuesFromInput(input, resolved);
  const positionMs = Math.max(0, Math.round(Number(input.positionMs ?? input.position ?? 0) || 0));
  const lastCursorMs = Math.max(0, Math.round(Number(input.lastCursorMs ?? input.cursorMs ?? 0) || 0));
  const windowMs = clampInt(input.windowMs, DEFAULT_WINDOW_MS, 1000, 180000);
  const maxLines = clampInt(input.maxLines, DEFAULT_MAX_LINES, 1, 60);
  const windowStartMs = Math.max(0, positionMs - windowMs);

  const context = cues
    .filter((cue) => cue.startMs <= positionMs && cue.endMs >= windowStartMs)
    .slice(-maxLines)
    .map(lineView);
  const deltaRaw = cues
    .filter((cue) => cue.startMs <= positionMs && (lastCursorMs <= 0 || cue.startMs > lastCursorMs))
    .slice(-maxLines)
    .map(lineView);

  const promptFacts = context.map((line) => `[${line.timecode}] ${line.text}`).join('\n');
  const timecode = formatTimecode(positionMs);

  const frameIntervalMs = clampInt(input.frameIntervalMs, DEFAULT_FRAME_INTERVAL_MS, 1000, 300000);
  const gapThresholdMs = clampInt(input.gapMs, DEFAULT_GAP_MS, 500, 30000);
  const lastFrameAtMs = Math.max(0, Math.round(Number(input.lastFrameAtMs ?? input.lastGrabAtMs ?? input.frameAtMs ?? 0) || 0));
  const frameDue = lastFrameAtMs <= 0 || positionMs - lastFrameAtMs >= frameIntervalMs;

  const active = cues.find((cue) => cue.startMs <= positionMs && positionMs < cue.endMs);
  const activeAtCursor = lastCursorMs > 0
    ? cues.find((cue) => cue.startMs <= lastCursorMs && lastCursorMs < cue.endMs)
    : null;
  const lastEndBefore = cues.reduce((max, cue) => (cue.endMs <= positionMs ? Math.max(max, cue.endMs) : max), 0);
  const inGap = !active;
  const gapMs = inGap ? Math.max(0, positionMs - lastEndBefore) : 0;
  const sceneCut = input.sceneCut === true || input.sceneChange === true;
  const crossedGap = inGap && gapMs >= gapThresholdMs
    && (lastCursorMs <= 0 || lastCursorMs <= lastEndBefore || !!activeAtCursor);
  const shouldGrabFrame = frameDue && (sceneCut || crossedGap);

  return {
    ok: true,
    file: resolved.file,
    positionMs,
    timecode,
    lines: context,
    deltaLines: deltaRaw,
    promptFacts,
    nextCursorMs: positionMs,
    shouldGrabFrame,
    cueCount: cues.length,
    windowStartMs,
    windowEndMs: positionMs,
    gapMs,
    sceneCut
  };
}

// ── 单帧抓取 ────────────────────────────────────────────────────────────────

/**
 * 按播放时间抓一帧 JPEG（image2pipe 回内存，不落临时文件）。
 * @returns {{ok:true,buffer:Buffer,atMs:number,mime:'image/jpeg',width:number}|{ok:false,...}}
 */
export async function cinemaGetFrame(opts = {}) {
  const input = opts && typeof opts === 'object' ? opts : {};
  const source = resolveCinemaSource({ file: input.file ?? input.filePath ?? input.path ?? '' });
  if (!source.ok) return { ...source, atMs: 0 };

  const atMs = Math.max(0, Math.round(Number(input.atMs ?? input.positionMs ?? 0) || 0));
  const width = clampInt(input.width, 1280, 1, 8192);
  const timeoutMs = clampInt(input.timeoutMs, 15000, 500, MAX_FFMPEG_TIMEOUT_MS);
  const ffmpeg = resolveFfmpegPath(input.ffmpegPath ?? source.ffmpegPath);
  const impl = typeof input.execFile === 'function' ? input.execFile : execFile;
  const secStr = (atMs / 1000).toFixed(3);
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-ss', secStr,
    '-i', source.file,
    '-frames:v', '1',
    '-vf', `scale=${width}:-1`,
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:1'
  ];

  const run = await runExecFile(impl, ffmpeg, args, {
    timeout: timeoutMs,
    maxBuffer: MAX_FRAME_BYTES,
    windowsHide: true,
    encoding: 'buffer'
  });

  if (run.error) {
    return {
      ok: false,
      code: run.error.killed || run.error.signal || String(run.error.code ?? '') === 'ETIMEDOUT'
        ? 'ffmpeg_timeout'
        : 'ffmpeg_failed',
      error: normalizeExecError(run.error, timeoutMs),
      atMs,
      ffmpeg
    };
  }

  const buffer = Buffer.isBuffer(run.stdout) ? run.stdout : Buffer.from(run.stdout ?? '');
  if (buffer.length < 2 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return {
      ok: false,
      code: 'jpeg_missing',
      error: `ffmpeg 没有返回合法 JPEG（${buffer.length} 字节）`,
      atMs,
      ffmpeg
    };
  }

  const frameHash = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16);
  const prevHash = String(input.prevHash ?? '').trim();
  const unchanged = Boolean(prevHash && prevHash === frameHash);

  return {
    ok: true,
    buffer,
    frameHash,
    unchanged,
    atMs,
    mime: 'image/jpeg',
    width,
    ffmpeg
  };
}

// ── 轻量内存会话缓存 ────────────────────────────────────────────────────────

export class CinemaSession {
  constructor(state = {}) {
    this.id = String(state.id ?? '');
    this.file = String(state.file ?? '');
    this.cues = sortCues(state.cues ?? state.subtitles ?? []);
    this.subtitle = typeof state.subtitle === 'string' ? state.subtitle : '';
    this.ffmpegPath = String(state.ffmpegPath ?? '');
    this.lastCursorMs = Math.max(0, Math.round(Number(state.lastCursorMs ?? 0) || 0));
    this.lastFrameAtMs = Math.max(0, Math.round(Number(state.lastFrameAtMs ?? 0) || 0));
  }

  tick(positionMs, opts = {}) {
    const result = cinemaTick({
      file: this.file,
      cues: this.cues.length ? this.cues : null,
      subtitle: this.subtitle,
      ffmpegPath: this.ffmpegPath,
      positionMs,
      lastCursorMs: this.lastCursorMs,
      lastFrameAtMs: this.lastFrameAtMs,
      ...(opts && typeof opts === 'object' ? opts : {})
    });
    if (result.ok) {
      this.lastCursorMs = result.nextCursorMs;
      if (result.shouldGrabFrame) this.lastFrameAtMs = result.positionMs;
    }
    return result;
  }

  async getFrame(atMs, opts = {}) {
    const result = await cinemaGetFrame({
      file: this.file,
      ffmpegPath: this.ffmpegPath,
      atMs,
      ...(opts && typeof opts === 'object' ? opts : {})
    });
    if (result.ok) this.lastFrameAtMs = result.atMs;
    return result;
  }

  snapshot() {
    return {
      id: this.id,
      file: this.file,
      cueCount: this.cues.length,
      lastCursorMs: this.lastCursorMs,
      lastFrameAtMs: this.lastFrameAtMs
    };
  }
}

export const cinemaSessionCache = new Map();

export function createCinemaSession(state = {}) {
  return new CinemaSession(state);
}

export function getCinemaSession(id, state = {}) {
  const key = String(id ?? '').trim();
  if (!key) return createCinemaSession(state);
  let session = cinemaSessionCache.get(key);
  if (!session) {
    session = createCinemaSession({ id: key, ...(state && typeof state === 'object' ? state : {}) });
    cinemaSessionCache.set(key, session);
    while (cinemaSessionCache.size > SESSION_CACHE_LIMIT) {
      const oldest = cinemaSessionCache.keys().next().value;
      if (oldest === undefined) break;
      cinemaSessionCache.delete(oldest);
    }
  }
  return session;
}

export function dropCinemaSession(id) {
  return cinemaSessionCache.delete(String(id ?? '').trim());
}

export function listCinemaSessions() {
  return [...cinemaSessionCache.values()].map((session) => session.snapshot());
}

export default {
  probeCinemaSource,
  cinemaTick,
  cinemaGetFrame,
  formatTimecode,
  parseSubtitles,
  resolveCinemaSource,
  CinemaSession,
  createCinemaSession,
  getCinemaSession
};
