// qq-bridge/src/watch-frame-pool.mjs
// W249-A：陪看临时帧有界环形池（严格落在 qq-bridge/temp/watch-frames/，天然命中媒体白名单）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const WATCH_FRAME_POOL_DEFAULTS = Object.freeze({
  maxFiles: 24,
  maxBytes: 2 * 1024 * 1024,
  maxAgeMs: 5 * 60 * 1000,
});

/**
 * 创建有界原子写入帧池：
 * - 单帧采用 `.tmp -> renameSync` 原子落盘，避免读到半截 JPEG；
 * - 写入后按 maxAgeMs / maxFiles / maxBytes 自动裁剪最旧帧。
 */
export function createWatchFramePool({
  dir,
  maxFiles = WATCH_FRAME_POOL_DEFAULTS.maxFiles,
  maxBytes = WATCH_FRAME_POOL_DEFAULTS.maxBytes,
  maxAgeMs = WATCH_FRAME_POOL_DEFAULTS.maxAgeMs,
  nowFn = () => Date.now(),
} = {}) {
  if (!dir || typeof dir !== 'string') {
    throw new Error('watch-frame-pool requires a valid directory path');
  }
  const resolvedDir = path.resolve(dir);
  const limitFiles = Math.max(1, Number(maxFiles) || WATCH_FRAME_POOL_DEFAULTS.maxFiles);
  const limitBytes = Math.max(32 * 1024, Number(maxBytes) || WATCH_FRAME_POOL_DEFAULTS.maxBytes);
  const limitAgeMs = Math.max(5_000, Number(maxAgeMs) || WATCH_FRAME_POOL_DEFAULTS.maxAgeMs);

  let seq = 0;
  let lastHash = '';
  let lastMeta = null;
  let statsWritten = 0;
  let statsDeduped = 0;

  function ensureDir() {
    fs.mkdirSync(resolvedDir, { recursive: true });
  }

  function listEntries() {
    if (!fs.existsSync(resolvedDir)) return [];
    const out = [];
    for (const name of fs.readdirSync(resolvedDir)) {
      if (!name.endsWith('.jpg') && !name.endsWith('.jpeg')) continue;
      const fullPath = path.join(resolvedDir, name);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile()) continue;
        out.push({ name, path: fullPath, mtimeMs: st.mtimeMs, sizeBytes: st.size });
      } catch {
        // 并发清理时忽略已被移除的文件
      }
    }
    out.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
    return out;
  }

  function prune(now = nowFn()) {
    const entries = listEntries();
    if (!entries.length) return { removed: 0, kept: 0 };
    const toRemove = new Set();
    for (const item of entries) {
      if (now - item.mtimeMs > limitAgeMs) {
        toRemove.add(item.path);
      }
    }
    const remaining = entries.filter((e) => !toRemove.has(e.path));
    while (remaining.length > limitFiles) {
      const oldest = remaining.shift();
      if (oldest) toRemove.add(oldest.path);
    }
    let totalBytes = remaining.reduce((sum, e) => sum + e.sizeBytes, 0);
    while (remaining.length > 1 && totalBytes > limitBytes) {
      const oldest = remaining.shift();
      if (!oldest) break;
      totalBytes -= oldest.sizeBytes;
      toRemove.add(oldest.path);
    }
    let removed = 0;
    for (const target of toRemove) {
      try {
        fs.unlinkSync(target);
        removed += 1;
      } catch {
        // 忽略并发删除失败
      }
    }
    return { removed, kept: remaining.length };
  }

  function writeFrame(buffer, meta = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    if (meta.dedup !== false && lastHash && hash === lastHash && lastMeta && fs.existsSync(lastMeta.path)) {
      statsDeduped += 1;
      return { ...lastMeta, hash, deduped: true };
    }
    ensureDir();
    const now = Number.isFinite(Number(meta.capturedAt)) ? Number(meta.capturedAt) : nowFn();
    seq = (seq + 1) % 10000;
    const rand = crypto.randomBytes(3).toString('hex');
    const tag = String(meta.tag ?? 'frame').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'frame';
    const fileName = `wf-${now}-${String(seq).padStart(4, '0')}-${tag}-${rand}.jpg`;
    const finalPath = path.join(resolvedDir, fileName);
    const tmpPath = path.join(resolvedDir, `.${fileName}.tmp`);
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, finalPath);
    try {
      const stamp = new Date(now);
      fs.utimesSync(finalPath, stamp, stamp);
    } catch {
      // 文件系统不支持精确 utimes 时沿用写入时刻
    }
    prune(now);
    const info = {
      path: finalPath,
      capturedAt: now,
      width: Number.isFinite(Number(meta.width)) ? Math.max(0, Math.round(Number(meta.width))) : 0,
      height: Number.isFinite(Number(meta.height)) ? Math.max(0, Math.round(Number(meta.height))) : 0,
      sizeBytes: buffer.length,
      hash,
      deduped: false,
    };
    lastHash = hash;
    lastMeta = info;
    statsWritten += 1;
    return info;
  }

  function clear() {
    if (!fs.existsSync(resolvedDir)) return 0;
    let cleared = 0;
    for (const name of fs.readdirSync(resolvedDir)) {
      const fullPath = path.join(resolvedDir, name);
      try {
        fs.unlinkSync(fullPath);
        cleared += 1;
      } catch {
        // 忽略清理竞争
      }
    }
    return cleared;
  }

  return {
    dir: resolvedDir,
    writeFrame,
    listFrames: listEntries,
    getStats: () => ({ written: statsWritten, deduped: statsDeduped, lastHash }),
    prune,
    clear,
  };
}
