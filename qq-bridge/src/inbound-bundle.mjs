/**
 * W116-A · 五类外部载荷通道侧一次性规整与单一目标角色直通模块（inbound-bundle.mjs）
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isEnvFlagEnabled, isExternalMessagingKey, isOwnerAliasKey } from './core/session-aliases.mjs';
import { extractForwardIds, formatForwardResponse, sanitizeForwardId } from './forward.js';
import { MEDIA_DEFAULTS, normalizeImageForModel, sniffImage } from './media-normalize.js';
import { videoShots } from './video.js';
import { transcribe } from './asr.js';
import { readDocument } from './doc-reader.mjs';
import { parseLinkCard } from './link-card.js';

const execFileAsync = promisify(execFile);

export const INBOUND_BUNDLE_VERSION = 1;
export const INBOUND_BUNDLE_FEATURE_FLAG = 'FF_W116_MULTIMODAL_BUNDLE';

export const BUNDLE_LIMITS = Object.freeze({
  maxCleanTextChars: 4000,
  maxImageAttachments: 12, // W127：单条消息图片附件上限 8 → 12
  maxVideoFrames: 8,
  maxForwardDepth: 3,
  maxForwardMessagesPerLevel: 20,
  maxForwardTotalChars: 2400,
  maxFilePreviewBytes: 16 * 1024,
  maxFilePersistBytes: 25 * 1024 * 1024,
  dedupeTtlMs: 120_000,
  dedupeMaxEntries: 256,
  maxAudioItems: 4,
  maxAudioTranscriptChars: 1200,
  maxDocPreviewChars: 4000,
  maxLinkCards: 8,
  ffmpegTimeoutMs: 30_000,
});

const TEXT_PREVIEW_EXTS = Object.freeze(new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv',
  '.log', '.yml', '.yaml', '.toml', '.ini', '.xml', '.html', '.htm',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.ps1', '.sql',
]));

// 仅放 doc-reader 真实支持的扩展名；.xls/.docx 不在白名单（doc-reader.mjs:12）
const DOC_READER_EXTS = Object.freeze(new Set(['.pdf', '.xlsx', '.csv', '.tsv', '.txt', '.md', '.json', '.log']));
const AUDIO_EXTS = Object.freeze(new Set(['.silk', '.amr', '.mp3', '.wav', '.m4a', '.ogg']));
// doc-reader 对扫描件/无文本 PDF 会回占位文案（doc-reader.mjs:439），不算可用预览。
const DOC_PLACEHOLDER_RE = /^（未提取到可选中文本/;

const IMAGE_MIME_BY_EXT = Object.freeze({
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
});

export function isMultimodalBundleEnabled(env = process.env) {
  return isEnvFlagEnabled(env, INBOUND_BUNDLE_FEATURE_FLAG);
}

export function resolveSingleTargetRole({ roomKey, ownerQQ, consoleTurn = false } = {}) {
  const key = typeof roomKey === 'string' ? roomKey.trim() : '';
  if (!key) throw new TypeError('resolveSingleTargetRole: roomKey is required');
  if (consoleTurn === true || isOwnerAliasKey(key, ownerQQ)) {
    return Object.freeze({ targetRole: 'master', roomKey: key, isOwner: true });
  }
  if (isExternalMessagingKey(key, ownerQQ)) {
    return Object.freeze({ targetRole: 'room-subagent', roomKey: key, isOwner: false });
  }
  throw new TypeError(`resolveSingleTargetRole: unsupported roomKey "${key}"`);
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sanitizeFileName(rawName, fallback = 'attachment.bin') {
  const base = path.basename(String(rawName || '').trim());
  const cleaned = base.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '');
  return cleaned.slice(0, 120) || fallback;
}

function sanitizeMessageId(rawId) {
  const cleaned = String(rawId ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return cleaned || `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function resolveDefaultTmpRoot() {
  if (process.env.QQB_MEDIA_TMP) return path.resolve(process.env.QQB_MEDIA_TMP, 'inbound-bundles');
  return path.resolve(fileURLToPath(new URL('../temp/inbound-bundles', import.meta.url)));
}

function persistBufferSafe(tmpRoot, subDir, fileName, buffer) {
  const dir = path.join(tmpRoot, subDir);
  fs.mkdirSync(dir, { recursive: true });
  const hash = sha256Hex(buffer);
  const ext = path.extname(fileName) || '.bin';
  const safeStem = sanitizeFileName(path.basename(fileName, ext), 'item').slice(0, 48);
  const fullPath = path.join(dir, `${hash.slice(0, 16)}-${safeStem}${ext}`);
  if (!fs.existsSync(fullPath)) fs.writeFileSync(fullPath, buffer);
  return { localPath: fullPath, sha256: hash };
}

function stripCqCodes(raw) {
  return String(raw ?? '').replace(/\[CQ:[^\]]*\]/gi, '').replace(/\r\n/g, '\n');
}

function clipText(text, maxChars) {
  const s = String(text ?? '').trim();
  return s.length > maxChars ? `${s.slice(0, maxChars - 1)}…` : s;
}

export function extractTextMetaFromSegments(segments, rawText = '', limits = BUNDLE_LIMITS) {
  const mentions = [];
  const mentionSeen = new Set();
  let replyTo = null;
  const textParts = [];

  if (Array.isArray(segments) && segments.length > 0) {
    for (const seg of segments) {
      if (!seg || typeof seg !== 'object') continue;
      const d = seg.data && typeof seg.data === 'object' ? seg.data : {};
      if (seg.type === 'text') {
        const t = stripCqCodes(d.text ?? '');
        if (t) textParts.push(t);
      } else if (seg.type === 'at') {
        const qq = String(d.qq ?? '').trim();
        const isAll = qq.toLowerCase() === 'all';
        const dedupeKey = isAll ? 'all' : qq;
        if (dedupeKey && !mentionSeen.has(dedupeKey)) {
          mentionSeen.add(dedupeKey);
          mentions.push({ userId: isAll ? 'all' : qq, isAll, label: isAll ? '@全体成员' : `@${d.name || qq}` });
        }
      } else if (seg.type === 'reply' && !replyTo) {
        const mid = String(d.id ?? d.message_id ?? '').trim();
        if (mid) replyTo = { messageId: mid };
      }
    }
  }

  const joined = textParts.length > 0 ? textParts.join('') : stripCqCodes(rawText);
  const cleanText = clipText(joined.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n'), limits.maxCleanTextChars);
  return { cleanText, mentions, replyTo };
}

async function processImageItem(imgMeta, ctx) {
  const { deps, seenHashes, attachments, tmpRoot, limits, mediaOpts } = ctx;
  if (attachments.filter((a) => a.kind === 'image').length >= limits.maxImageAttachments) return;
  let rawBuf = Buffer.isBuffer(imgMeta.buffer) ? imgMeta.buffer : null;
  let mimeType = imgMeta.mimeType || '';

  if (!rawBuf && typeof deps.fetchImageBuffer === 'function') {
    const fetched = await deps.fetchImageBuffer(imgMeta);
    if (fetched && Buffer.isBuffer(fetched.buffer)) {
      rawBuf = fetched.buffer;
      mimeType = fetched.mimeType || mimeType;
    }
  }
  if (!rawBuf || rawBuf.length === 0) {
    attachments.push({ kind: 'image', source: imgMeta.source || 'message', ok: false, error: 'image_fetch_unavailable', name: sanitizeFileName(imgMeta.file || imgMeta.name, 'image.jpg') });
    return;
  }

  const rawHash = sha256Hex(rawBuf);
  if (seenHashes.has(rawHash)) return;
  seenHashes.add(rawHash);

  const normalizeFn = deps.normalizeImageForModel || normalizeImageForModel;
  const norm = await normalizeFn(rawBuf, mimeType, { ...MEDIA_DEFAULTS, ...(mediaOpts || {}) });
  if (!norm || norm.ok !== true || !Buffer.isBuffer(norm.buffer)) {
    attachments.push({ kind: 'image', source: imgMeta.source || 'message', ok: false, sha256: rawHash, bytes: rawBuf.length, error: norm?.error || 'image_normalize_failed', name: sanitizeFileName(imgMeta.file || imgMeta.name, 'image.jpg') });
    return;
  }

  const outMime = norm.mimeType || mimeType || 'image/jpeg';
  const ext = outMime === 'image/png' ? '.png' : outMime === 'image/webp' ? '.webp' : outMime === 'image/gif' ? '.gif' : '.jpg';
  const persisted = persistBufferSafe(tmpRoot, 'images', sanitizeFileName(imgMeta.file || imgMeta.name, `img${ext}`), norm.buffer);
  const info = sniffImage(norm.buffer);

  attachments.push({
    kind: 'image', source: imgMeta.source || 'message', ok: true, sha256: persisted.sha256, rawSha256: rawHash,
    mimeType: outMime, bytes: norm.buffer.length, width: info?.width ?? null, height: info?.height ?? null,
    localPath: persisted.localPath, note: norm.note || '',
  });
}

// 本地默认转换（ffmpeg 缺失/超时 → 抛错，由调用方 catch 兜成 audio_convert_failed）
async function convertAudioTo16kWav(inputPath, outWavPath, opts = {}) {
  const ffmpegBin = opts.ffmpegBin || process.env.FFMPEG_BIN || 'ffmpeg';
  const timeout = Number(opts.timeoutMs) || BUNDLE_LIMITS.ffmpegTimeoutMs;
  fs.mkdirSync(path.dirname(outWavPath), { recursive: true });
  await execFileAsync(ffmpegBin,
    ['-y', '-i', inputPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', outWavPath],
    { timeout, windowsHide: true });
  return outWavPath;
}

async function processAudioItem(audioMeta, ctx) {
  const { deps, attachments, audioTranscripts, audioSummaryLines, seenHashes, tmpRoot, limits } = ctx;
  if (audioTranscripts.length >= limits.maxAudioItems) return;

  const rawName = audioMeta.name || audioMeta.file || 'voice.amr';
  const name = sanitizeFileName(rawName, 'voice.amr');
  const ext = (audioMeta.ext || path.extname(name) || '.amr').toLowerCase();
  const source = audioMeta.source || 'record';

  // 1) 取本地路径 / buffer：自带 → resolveAudioFile → fetchAudioBuffer（均可选，缺则降级）
  let localPath = typeof audioMeta.path === 'string' && fs.existsSync(audioMeta.path) ? audioMeta.path : '';
  let buf = Buffer.isBuffer(audioMeta.buffer) ? audioMeta.buffer : null;
  if (!localPath && !buf && typeof deps.resolveAudioFile === 'function') {
    const resolved = await deps.resolveAudioFile(audioMeta);
    if (typeof resolved === 'string') localPath = resolved;
    else if (resolved && typeof resolved.path === 'string') localPath = resolved.path;
    else if (resolved && Buffer.isBuffer(resolved.buffer)) buf = resolved.buffer;
  } else if (!localPath && !buf && typeof deps.fetchAudioBuffer === 'function') {
    const fetched = await deps.fetchAudioBuffer(audioMeta);
    if (fetched && Buffer.isBuffer(fetched.buffer)) buf = fetched.buffer;
    if (fetched && typeof fetched.localPath === 'string') localPath = fetched.localPath;
  }

  // 2) buffer 落盘 + 去重
  if (buf && !localPath) {
    const hash = sha256Hex(buf);
    if (seenHashes.has(hash)) return;
    seenHashes.add(hash);
    localPath = persistBufferSafe(tmpRoot, 'audio', name, buf).localPath;
  }

  // 3) 不可用 → ok:false 条目，不抛
  if (!localPath || !fs.existsSync(localPath)) {
    audioTranscripts.push({ ok: false, source, name, ext, text: null, audioSeconds: null, reason: 'audio_file_unavailable' });
    return;
  }

  // 4) 转 16k 单声道 PCM；deps.convertAudioTo16kWav 可注入，缺省用本地 execFile(ffmpeg)
  const wavPath = path.join(tmpRoot, 'audio-wav', `${sha256Hex(Buffer.from(localPath)).slice(0, 16)}.wav`);
  const convertFn = deps.convertAudioTo16kWav || convertAudioTo16kWav;
  try {
    await convertFn(localPath, wavPath, { ffmpegBin: deps.ffmpegBin, timeoutMs: limits.ffmpegTimeoutMs });
  } catch (err) {
    audioTranscripts.push({ ok: false, source, name, ext, text: null, audioSeconds: null,
      reason: 'audio_convert_failed', error: err instanceof Error ? err.message : String(err), localPath });
    return;
  }

  // 5) ASR；deps.transcribe 可注入，缺省用 asr.js transcribe；transcribe 自身不抛
  const asrFn = deps.transcribe || transcribe;
  let asrRes;
  try { asrRes = await asrFn(wavPath, deps.asrOpts || {}); }
  catch (err) {
    audioTranscripts.push({ ok: false, source, name, ext, text: null, audioSeconds: null,
      reason: 'asr_failed', error: err instanceof Error ? err.message : String(err), localPath });
    return;
  }

  const text = asrRes?.ok && typeof asrRes.text === 'string' && asrRes.text.trim()
    ? clipText(asrRes.text.trim(), limits.maxAudioTranscriptChars) : null;

  audioTranscripts.push({
    ok: Boolean(asrRes?.ok && text), source, name, ext, text,
    audioSeconds: Number.isFinite(asrRes?.audioSeconds) ? asrRes.audioSeconds : null,
    reason: asrRes?.ok ? (text ? null : 'empty-transcript') : (asrRes?.reason || 'asr_failed'),
    localPath,
  });
  attachments.push({ kind: 'audio', source, ok: Boolean(text), name, ext, localPath, textPreview: text });
  if (text) audioSummaryLines.push(`[语音转写] ${text}`);
}

async function enrichBiliLinkCard(card) {
  if (!card || !card.url) return card;
  const rawUrl = String(card.url);
  if (!/(?:b23\.tv|bilibili\.com\/video\/BV)/i.test(rawUrl)) return card;
  try {
    let targetUrl = rawUrl;
    if (/b23\.tv\//i.test(rawUrl)) {
      const head = await fetch(rawUrl, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(2200) });
      if (head?.url) targetUrl = head.url;
    }
    const m = targetUrl.match(/BV([0-9A-Za-z]{10})/i);
    if (!m) return card;
    const bvid = `BV${m[1]}`;
    const api = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, { signal: AbortSignal.timeout(2200) });
    if (!api.ok) return card;
    const json = await api.json();
    const d = json?.data;
    if (!d || typeof d !== 'object') return card;
    return {
      ...card,
      bvid,
      title: String(d.title || card.title || '').slice(0, 120),
      author: String(d.owner?.name || '').slice(0, 60),
      summary: String(d.desc || card.summary || '').replace(/\s+/g, ' ').trim().slice(0, 260),
    };
  } catch {
    return card;
  }
}

// 链接卡片本地 fail-safe 适配器：parseLinkCard 单条解析，按 url 去重，并对 B 站链接直解析简介。
async function extractLinkCardsLocal({ segments, text, rawText }) {
  const cards = [];
  const seen = new Set();
  const push = (raw) => {
    let card;
    try { card = parseLinkCard(raw); } catch { card = null; }
    if (card && card.url && !seen.has(card.url)) { seen.add(card.url); cards.push(card); }
  };
  for (const seg of Array.isArray(segments) ? segments : []) {
    if (!seg || typeof seg !== 'object') continue;
    const d = seg.data && typeof seg.data === 'object' ? seg.data : {};
    if (seg.type === 'image' || seg.type === 'video') continue;
    push(d);
    if (typeof d.text === 'string') push(d.text);
  }
  if (typeof text === 'string') push(text);
  if (typeof rawText === 'string') push(rawText);
  if (cards.length === 0) return cards;
  return Promise.all(cards.slice(0, 4).map((c) => enrichBiliLinkCard(c)));
}

async function processVideoSegment(segData, ctx) {
  const { deps, attachments, tmpRoot, limits, videoOpts } = ctx;
  let localVideoPath = typeof segData.path === 'string' && fs.existsSync(segData.path) ? segData.path : '';
  if (!localVideoPath && typeof deps.resolveVideoFile === 'function') {
    const resolved = await deps.resolveVideoFile(segData);
    if (typeof resolved === 'string') localVideoPath = resolved;
    else if (resolved && typeof resolved.path === 'string') localVideoPath = resolved.path;
  }
  if (!localVideoPath) {
    return { ok: false, degraded: true, durationSec: null, frameCount: 0, transcript: null, reason: 'video_file_unavailable', note: '视频未能落盘，仅保留占位提示' };
  }

  const shotsFn = deps.videoShots || videoShots;
  const safeMsgId = sanitizeMessageId(ctx.messageId);
  const outDir = path.join(tmpRoot, 'video-frames', safeMsgId);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'meta.json'),
    JSON.stringify({ roomKey: ctx.roomKey, messageId: ctx.messageId, createdAt: Date.now() }), 'utf8');
  const res = await shotsFn(localVideoPath, {
    sceneThreshold: 0.25,
    edge: 960,
    ...(videoOpts || {}),
    maxFrames: Math.min(limits.maxVideoFrames, Number(videoOpts?.maxFrames) || limits.maxVideoFrames),
    outDir,
  });

  if (!res || res.ok !== true) {
    return { ok: false, degraded: true, durationSec: res?.durationSec ?? null, frameCount: 0, transcript: null, reason: res?.reason || 'video_extract_failed', note: res?.error || '视频抽帧失败，已降级为元信息提示' };
  }

  const frames = Array.isArray(res.frames) ? res.frames.slice(0, limits.maxVideoFrames) : [];
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i];
    const buf = Buffer.isBuffer(frame.buffer) ? frame.buffer : null;
    const framePath = frame.path || (buf ? persistBufferSafe(tmpRoot, 'video-frames', `frame-${i + 1}.jpg`, buf).localPath : '');
    const hash = buf ? sha256Hex(buf) : '';
    if (hash && ctx.seenHashes.has(hash)) continue;
    if (hash) ctx.seenHashes.add(hash);
    attachments.push({ kind: 'video-frame', source: 'video', ok: true, index: i + 1, atSec: frame.atSec ?? null, mimeType: frame.mimeType || 'image/jpeg', bytes: buf ? buf.length : 0, sha256: hash, localPath: framePath });
  }

  const transcript = typeof res.transcript === 'string' && res.transcript.trim() ? res.transcript.trim() : null;
  const durationSec = Number.isFinite(res.durationSec) ? res.durationSec : null;
  let videoSizeBytes = null;
  try { videoSizeBytes = fs.statSync(localVideoPath).size; } catch { videoSizeBytes = null; }
  // 保留原始视频路径供全模态模型直通，兜底 video-frame 供视觉模型使用（不丢原件）。
  if (localVideoPath && fs.existsSync(localVideoPath)) {
    attachments.unshift({
      kind: 'video',
      source: 'video',
      ok: true,
      mimeType: 'video/mp4',
      bytes: videoSizeBytes || 0,
      durationSec,
      localPath: localVideoPath,
      name: path.basename(localVideoPath),
    });
  }
  return {
    ok: true, degraded: !transcript && Boolean(res.transcriptReason && res.transcriptReason !== 'no-audio'),
    durationSec, frameCount: frames.length, method: res.method || 'even', transcript,
    transcriptReason: transcript ? null : (res.transcriptReason || null),
    videoLocalPath: localVideoPath,
    mimeType: typeof segData.mimeType === 'string' && segData.mimeType ? segData.mimeType : 'video/mp4',
    sizeBytes: videoSizeBytes,
    note: durationSec != null ? `视频 ${durationSec.toFixed(1)}s，已抽 ${frames.length} 帧` : `视频已抽 ${frames.length} 帧`,
  };
}

async function processForwards(initialForwardIds, ctx) {
  const { deps, limits } = ctx;
  const visited = new Set();
  const lines = [];
  const childImages = [];
  let totalMessages = 0;
  let maxDepthReached = 0;
  let truncated = false;

  async function walk(forwardId, depth) {
    const cleanId = sanitizeForwardId(forwardId);
    if (!cleanId || visited.has(cleanId)) return;
    if (depth > limits.maxForwardDepth) { truncated = true; return; }
    visited.add(cleanId);
    if (depth > maxDepthReached) maxDepthReached = depth;

    if (typeof deps.fetchForwardMsg !== 'function') {
      truncated = true;
      lines.push(`${'  '.repeat(depth - 1)}[合并转发 ${cleanId}：未配置 fetchForwardMsg，跳过展开]`);
      return;
    }

    let rawData;
    try { rawData = await deps.fetchForwardMsg(cleanId); }
    catch {
      truncated = true;
      lines.push(`${'  '.repeat(depth - 1)}[合并转发 ${cleanId}：拉取失败]`);
      return;
    }

    const formatted = formatForwardResponse(rawData, { maxMessages: limits.maxForwardMessagesPerLevel, maxCharsPerMessage: 240 });
    if (formatted.truncated) truncated = true;
    totalMessages += formatted.total;

    const indent = '  '.repeat(depth - 1);
    for (const msg of formatted.messages) {
      const who = String(msg.sender || '').trim() || '某人';
      const body = String(msg.text || '').replace(/\s+/g, ' ').trim() || '（空消息）';
      lines.push(`${indent}${msg.index}. ${who}：${body}`);
      for (const m of msg.media || []) {
        if (m && m.kind === 'image') childImages.push({ ...m, source: 'forward' });
      }
      for (const nestedId of msg.nestedForwardIds || []) await walk(nestedId, depth + 1);
    }
  }

  for (const fid of initialForwardIds) await walk(fid, 1);
  for (const img of childImages) await processImageItem(img, ctx);

  const joined = lines.join('\n');
  const flattenedText = clipText(joined, limits.maxForwardTotalChars);
  return { forwardIds: Array.from(visited), totalMessages, maxDepthReached, truncated: truncated || joined.length > limits.maxForwardTotalChars, flattenedText };
}

async function processFileSegment(segData, ctx) {
  const { deps, attachments, seenHashes, tmpRoot, limits } = ctx;
  const rawName = segData.name || segData.file || segData.filename || 'file.bin';
  const name = sanitizeFileName(rawName, 'file.bin');
  const ext = path.extname(name).toLowerCase();
  const declaredSize = Number(segData.size ?? segData.file_size ?? 0);

  if (AUDIO_EXTS.has(ext)) {
    await processAudioItem({ ...segData, name, ext, source: 'audio-file' }, ctx);
    return;
  }

  let buf = Buffer.isBuffer(segData.buffer) ? segData.buffer : null;
  let localPath = typeof segData.path === 'string' && fs.existsSync(segData.path) ? segData.path : '';
  if (!buf && localPath) {
    const stat = fs.statSync(localPath);
    if (stat.isFile() && stat.size <= limits.maxFilePersistBytes) buf = fs.readFileSync(localPath);
  } else if (!buf && typeof deps.fetchFileBuffer === 'function') {
    const fetched = await deps.fetchFileBuffer(segData);
    if (fetched && Buffer.isBuffer(fetched.buffer)) buf = fetched.buffer;
    if (fetched && typeof fetched.localPath === 'string') localPath = fetched.localPath;
  }

  const sizeBytes = buf ? buf.length : (Number.isFinite(declaredSize) && declaredSize > 0 ? declaredSize : 0);
  if (buf && sizeBytes > limits.maxFilePersistBytes) {
    attachments.push({ kind: 'file', source: 'message', ok: false, name, ext, sizeBytes, error: 'file_too_large', needsSpecialistDelegate: true, delegateHint: 'local-coder' });
    return;
  }

  let sha256 = '';
  if (buf) {
    sha256 = sha256Hex(buf);
    if (seenHashes.has(sha256)) return;
    seenHashes.add(sha256);
    if (!localPath) localPath = persistBufferSafe(tmpRoot, 'files', name, buf).localPath;
  }

  const isTextLike = TEXT_PREVIEW_EXTS.has(ext);
  let textPreview = null;
  let previewTruncated = false;
  if (localPath && DOC_READER_EXTS.has(ext)) {
    const readDocFn = deps.readDocument || readDocument;
    if (typeof readDocFn === 'function') {
      try {
        const docRes = await readDocFn(localPath, { maxChars: limits.maxDocPreviewChars });
        const rawPreview = typeof docRes === 'string' ? docRes : (docRes?.text ?? docRes?.preview ?? '');
        if (rawPreview && String(rawPreview).trim() && !DOC_PLACEHOLDER_RE.test(String(rawPreview).trim())) {
          textPreview = clipText(String(rawPreview), limits.maxDocPreviewChars);
          previewTruncated = Boolean(docRes?.truncated) || String(rawPreview).length > limits.maxDocPreviewChars;
        }
      } catch { /* fail-safe：解析失败回退纯文本/占位，不阻塞主链路 */ }
    }
  }
  if (!textPreview && buf && isTextLike) {
    const rawText = buf.subarray(0, limits.maxFilePreviewBytes).toString('utf8');
    textPreview = clipText(rawText, limits.maxDocPreviewChars);
    previewTruncated = buf.length > limits.maxFilePreviewBytes || rawText.length > limits.maxDocPreviewChars;
  }

  const needsSpecialistDelegate = (!isTextLike && !textPreview) || previewTruncated || sizeBytes > limits.maxFilePreviewBytes;
  attachments.push({
    kind: 'file', source: 'message', ok: Boolean(buf || localPath), name, ext,
    mimeType: segData.mimeType || IMAGE_MIME_BY_EXT[ext] || (isTextLike ? 'text/plain' : 'application/octet-stream'),
    sizeBytes, sha256, localPath: localPath || null, textPreview, previewTruncated,
    needsSpecialistDelegate, delegateHint: needsSpecialistDelegate ? (isTextLike ? 'research-helper' : 'local-coder') : null,
  });
}

export async function buildNormalizedInboundBundle(event, deps = {}) {
  if (!event || typeof event !== 'object') throw new TypeError('buildNormalizedInboundBundle: event object is required');
  const route = resolveSingleTargetRole({ roomKey: event.roomKey, ownerQQ: event.ownerQQ, consoleTurn: event.consoleTurn === true });
  const limits = { ...BUNDLE_LIMITS, ...(deps.limits || {}) };
  const segments = Array.isArray(event.segments) ? event.segments : [];
  const { cleanText, mentions, replyTo } = extractTextMetaFromSegments(segments, event.rawText ?? event.text ?? '', limits);

  if (!isMultimodalBundleEnabled(deps.env)) {
    return Object.freeze({
      bundleVersion: INBOUND_BUNDLE_VERSION, featureEnabled: false, messageId: String(event.messageId ?? ''),
      roomKey: route.roomKey, senderId: String(event.senderId ?? ''), targetRole: route.targetRole, cleanText,
      mentions: Object.freeze(mentions), replyTo: replyTo ? Object.freeze(replyTo) : null,
      forwardDigest: null, videoSummary: null,
      audioTranscripts: Object.freeze([]), linkCards: Object.freeze([]),
      attachments: Object.freeze([]), fetchedOnce: true,
      createdAt: Number(event.receivedAt) || Date.now(),
    });
  }

  const tmpRoot = deps.tmpRoot ? path.resolve(deps.tmpRoot) : resolveDefaultTmpRoot();
  const attachments = [];
  const audioTranscripts = [];
  const audioSummaryLines = [];
  const seenHashes = new Set();
  const ctx = { deps, attachments, audioTranscripts, audioSummaryLines, seenHashes, tmpRoot, limits,
    roomKey: route.roomKey, messageId: String(event.messageId ?? ''),
    mediaOpts: deps.mediaOpts, videoOpts: deps.videoOpts };

  let videoSummary = null;
  const forwardIds = extractForwardIds(segments);
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    const d = seg.data && typeof seg.data === 'object' ? seg.data : {};
    if (seg.type === 'image') await processImageItem({ ...d, source: 'message' }, ctx);
    else if (seg.type === 'record') await processAudioItem({ ...d, source: 'record' }, ctx);
    else if (seg.type === 'video' && !videoSummary) videoSummary = await processVideoSegment(d, ctx);
    else if (seg.type === 'file') await processFileSegment(d, ctx);
  }
  const forwardDigest = forwardIds.length > 0 ? await processForwards(forwardIds, ctx) : null;

  let linkCards = [];
  try {
    const linkCardFn = deps.extractLinkCards || extractLinkCardsLocal;
    const extracted = typeof linkCardFn === 'function'
      ? await linkCardFn({ segments, text: cleanText, rawText: event.rawText ?? event.text ?? '' }) : [];
    if (Array.isArray(extracted)) linkCards = extracted.slice(0, limits.maxLinkCards);
  } catch { linkCards = []; }

  const mergedCleanText = audioSummaryLines.length > 0
    ? clipText([cleanText, ...audioSummaryLines].filter(Boolean).join('\n'), limits.maxCleanTextChars)
    : cleanText;

  return Object.freeze({
    bundleVersion: INBOUND_BUNDLE_VERSION, featureEnabled: true, messageId: String(event.messageId ?? ''),
    roomKey: route.roomKey, senderId: String(event.senderId ?? ''), targetRole: route.targetRole, cleanText: mergedCleanText,
    mentions: Object.freeze(mentions.map((m) => Object.freeze(m))), replyTo: replyTo ? Object.freeze(replyTo) : null,
    forwardDigest: forwardDigest ? Object.freeze(forwardDigest) : null,
    videoSummary: videoSummary ? Object.freeze(videoSummary) : null,
    audioTranscripts: Object.freeze(audioTranscripts.map((a) => Object.freeze(a))),
    linkCards: Object.freeze(linkCards.map((c) => Object.freeze(c))),
    attachments: Object.freeze(attachments.map((a) => Object.freeze(a))),
    fetchedOnce: true, createdAt: Number(event.receivedAt) || Date.now(),
  });
}

export function assertSingleRoleDispatch(bundle, expectedRole) {
  if (!bundle || typeof bundle !== 'object' || bundle.fetchedOnce !== true) {
    throw new TypeError('assertSingleRoleDispatch: invalid NormalizedInboundBundle');
  }
  if (bundle.targetRole !== expectedRole) {
    throw new Error(`cross-role handoff blocked: bundle bound to "${bundle.targetRole}", refused delivery to "${expectedRole}"`);
  }
  return bundle;
}

export function createInboundBundlePipeline(deps = {}) {
  const ttlMs = Math.max(1000, Number(deps.dedupeTtlMs) || BUNDLE_LIMITS.dedupeTtlMs);
  const maxEntries = Math.max(16, Number(deps.dedupeMaxEntries) || BUNDLE_LIMITS.dedupeMaxEntries);
  const nowFn = typeof deps.now === 'function' ? deps.now : Date.now;
  const cache = new Map();

  function prune(now) {
    for (const [k, entry] of cache) { if (now - entry.at > ttlMs) cache.delete(k); }
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
  }

  async function ingest(event) {
    const now = nowFn();
    prune(now);
    const mid = String(event?.messageId ?? '').trim();
    const rk = String(event?.roomKey ?? '').trim();
    const cacheKey = mid && rk ? `${rk}:${mid}` : '';
    if (cacheKey && cache.has(cacheKey)) return cache.get(cacheKey).promise;
    const promise = buildNormalizedInboundBundle(event, deps);
    if (cacheKey) {
      cache.set(cacheKey, { promise, at: now });
      promise.catch(() => { if (cache.get(cacheKey)?.promise === promise) cache.delete(cacheKey); });
    }
    return promise;
  }

  return { ingest, cacheSize: () => cache.size, clear: () => cache.clear() };
}

/**
 * W121-B：把入站全模态结果富化进 SuperAgent SSE 事件（纯模块，便于脱开 bridge 主程序单测）。
 * - 开关经 deps.env 注入；关闭/缺参/异常/超时一律降级返回 false，绝不向上抛、绝不阻塞主链路。
 * - 超时 Promise.race；定时器 unref + clear，不留挂住的 timer。
 * - 成功时回填 event.message.text（上限 1200，脱敏由 deps.redactText 注入，缺省不脱敏）与五个富化字段。
 * 返回 boolean：是否完成富化。
 */
export async function enrichEventMessageForSuperagent(event, msg, deps = {}) {
  try {
    if (!event || typeof event !== 'object' || !event.message || typeof event.message !== 'object') return false;
    const env = deps.env || process.env;
    if (!isMultimodalBundleEnabled(env)) return false;

    const buildFn = typeof deps.buildBundle === 'function' ? deps.buildBundle : buildNormalizedInboundBundle;
    const bundleEvent = {
      roomKey: String(event.room_key ?? msg?.roomKey ?? ''),
      ownerQQ: deps.ownerQQ ?? null,
      messageId: msg?.messageId ?? `${event.room_key ?? ''}-${event.seq ?? Date.now()}`,
      senderId: msg?.userId ?? '',
      rawText: msg?.plain ?? msg?.text ?? '',
      segments: Array.isArray(msg?.segments) ? msg.segments : [],
      receivedAt: Number(msg?.time) || Date.now(),
    };

    const timeoutMs = Number(deps.enrichTimeoutMs) || 8000;
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('inbound-bundle-timeout')), timeoutMs);
    });
    let bundle;
    try {
      bundle = await Promise.race([buildFn(bundleEvent, deps), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (!bundle || bundle.featureEnabled !== true) return false;

    const rawText = typeof bundle.cleanText === 'string' ? bundle.cleanText : '';
    const redacted = typeof deps.redactText === 'function' ? deps.redactText(rawText) : rawText;
    event.message.text = String(redacted ?? '').slice(0, 1200);
    // W170-A：只有富化结果真的解析出转发 id 时才覆盖；否则保留事件头里已带的值（别用空数组清掉）。
    const digestForwardIds = Array.isArray(bundle.forwardDigest?.forwardIds) ? bundle.forwardDigest.forwardIds : [];
    if (digestForwardIds.length > 0) event.message.forwardIds = digestForwardIds;
    event.message.videoSummary = bundle.videoSummary ?? null;
    event.message.audioTranscripts = bundle.audioTranscripts ?? [];
    event.message.linkCards = bundle.linkCards ?? [];
    event.message.attachments = bundle.attachments ?? [];
    return true;
  } catch (err) {
    try { console.warn('[superagent] inbound-bundle enriched degraded:', err instanceof Error ? err.message : err); } catch { /* 静默 */ }
    return false;
  }
}
