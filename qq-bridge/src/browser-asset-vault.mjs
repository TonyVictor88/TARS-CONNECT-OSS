// W133-1B · 受控浏览器资产舱（受控信息 / 文件 / 多媒体提取与暂存）
//
// 职责边界：
//   · 房间沙箱目录隔离：rootDir/<safeRoomKey>/，roomKey 走严格字符白名单，禁止 `..` 与路径分隔符；
//   · MIME / 扩展名 / 大小白名单：图片 8 MiB、音视频 64 MiB、文本 16 MiB，文本生成 ≤16 KiB 预览；
//   · SHA256 落盘去重，assetId = sha256 前 16 位 + 扩展名；按 (roomKey, assetId) 跨房隔离解析；
//   · 默认 30 分钟 TTL，cleanupExpiredAssets 按需回收；元数据走单房 sidecar index.json，原子写；
//   · 零依赖：只 import node 内置模块；不联网、不起子进程；filename 只用于扩展名白名单校验，
//     绝不参与路径拼接（落盘文件名一律由 assetId 决定）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// rootDir 缺省 = <qq-bridge>/temp/browser-assets
const DEFAULT_ROOT_DIR = path.resolve(HERE, '..', 'temp', 'browser-assets');

export const DEFAULT_TTL_MS = 30 * 60 * 1000;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
export const MAX_TEXT_BYTES = 16 * 1024 * 1024;
export const PREVIEW_BYTES = 16 * 1024;

export const ALLOWED_IMAGE_MIMES = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
]);

export const ALLOWED_MEDIA_MIMES = new Map([
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['audio/mpeg', '.mp3'],
  ['audio/wav', '.wav'],
  ['audio/ogg', '.ogg'],
  ['audio/mp4', '.m4a'],
]);

export const ALLOWED_TEXT_EXTS = new Set(['.txt', '.md', '.json', '.csv', '.tsv', '.log', '.yaml', '.yml']);

// 可作为「文本类」受理的 mime（扩展名仍须落在 ALLOWED_TEXT_EXTS 内）；
// 其余既非图片 / 非媒体、也不在此集合的 mime 一律 BAD_MIME。
const TEXT_MIMES = new Set([
  'text/plain',
  'text/markdown',
  'application/json',
  'text/csv',
  'text/tsv',
  'text/log',
  'text/yaml',
  'application/yaml',
  'text/x-log',
]);

const ROOM_KEY_RE = /^[A-Za-z0-9_.:-]+$/;
const ASSET_ID_RE = /^[a-f0-9]{16}\.[a-z0-9]{1,5}$/;
const MAX_ROOM_KEY_LEN = 80;

export class VaultError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
    this.status = status;
  }
}

/**
 * 校验并归一化房间 key。仅允许 [A-Za-z0-9_.:-]、≤80 字符、非空；
 * 含 `..`、`/`、`\` 或空值一律 BAD_ROOM_KEY。
 */
export function sanitizeRoomKey(roomKey) {
  const raw = String(roomKey ?? '').trim();
  if (!raw) throw new VaultError('房间 key 为空', 'BAD_ROOM_KEY', 400);
  if (raw.length > MAX_ROOM_KEY_LEN) {
    throw new VaultError(`房间 key 超长（${raw.length} > ${MAX_ROOM_KEY_LEN}）`, 'BAD_ROOM_KEY', 400);
  }
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\')) {
    throw new VaultError('房间 key 包含非法路径片段', 'BAD_ROOM_KEY', 400);
  }
  if (!ROOM_KEY_RE.test(raw)) {
    throw new VaultError('房间 key 含非法字符', 'BAD_ROOM_KEY', 400);
  }
  return raw;
}

function normalizeForCompare(value) {
  return path.resolve(String(value ?? '')).replace(/[\\/]+$/, '').toLowerCase();
}

/** containment：child 解析后必须位于 parent 之内（含相等）。 */
function isWithin(child, parent) {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * 构造一个资产舱实例。
 * @param {object} [options]
 * @param {string} [options.rootDir] 缺省 <qq-bridge>/temp/browser-assets
 * @param {number} [options.ttlMs] 缺省 DEFAULT_TTL_MS（30 分钟）
 * @param {() => number} [options.now] 时钟注入（测试用），缺省 Date.now
 * @param {(buf: Buffer) => Promise<Buffer>} [options.normalizeImage] 可选图片归一化钩子，缺省不调用
 */
export function createAssetVault(options = {}) {
  const rootDir = path.resolve(String(options.rootDir || DEFAULT_ROOT_DIR));
  const ttlMs = Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) > 0
    ? Number(options.ttlMs)
    : DEFAULT_TTL_MS;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const normalizeImage = typeof options.normalizeImage === 'function' ? options.normalizeImage : null;

  function indexPath(roomDir) {
    return path.join(roomDir, 'index.json');
  }

  /** 只读本房间 index；损坏 / 缺失一律返回空对象，绝不跨房读取。 */
  function readIndex(roomDir) {
    try {
      const text = fs.readFileSync(indexPath(roomDir), 'utf8');
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && parsed.assets && typeof parsed.assets === 'object'
        ? parsed.assets
        : {};
    } catch {
      return {};
    }
  }

  /** index 原子写：先落 `.tmp-<rand>` 再 rename 覆盖。 */
  function writeIndex(roomDir, assets) {
    fs.mkdirSync(roomDir, { recursive: true });
    const target = indexPath(roomDir);
    const tmp = `${target}.tmp-${crypto.randomBytes(6).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: nowFn(), assets }), 'utf8');
    fs.renameSync(tmp, target);
  }

  /**
   * 房间目录：sanitize 后 join，containment 复检，不存在则创建。
   * Windows 目录名不允许冒号，`:` 派生为 %3A（可逆、无歧义）；磁盘名派生只在本函数内完成。
   */
  function roomDir(roomKey) {
    const safeKey = sanitizeRoomKey(roomKey);
    const diskKey = safeKey.replace(/:/g, '%3A');
    const dir = path.resolve(rootDir, diskKey);
    if (!isWithin(dir, rootDir)) {
      throw new VaultError('房间目录越出资产舱根目录', 'BAD_PATH', 400);
    }
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * 按 mime / filename 分类。扩展名只取自 filename 用于白名单校验，不参与落盘路径。
   * @returns {{kind:'image'|'media'|'text', ext:string, limit:number}}
   */
  function classify(mime, filename) {
    const type = String(mime ?? '').trim().toLowerCase();
    if (ALLOWED_IMAGE_MIMES.has(type)) {
      return { kind: 'image', ext: ALLOWED_IMAGE_MIMES.get(type), limit: MAX_IMAGE_BYTES };
    }
    if (ALLOWED_MEDIA_MIMES.has(type)) {
      return { kind: 'media', ext: ALLOWED_MEDIA_MIMES.get(type), limit: MAX_MEDIA_BYTES };
    }
    const ext = path.extname(String(filename ?? '')).toLowerCase();
    if (ALLOWED_TEXT_EXTS.has(ext)) {
      return { kind: 'text', ext, limit: MAX_TEXT_BYTES };
    }
    // 文本类 mime 但扩展名非法 ⇒ BAD_EXT；其余不可识别 mime ⇒ BAD_MIME。
    if (TEXT_MIMES.has(type)) {
      throw new VaultError(`文本扩展名不被允许：${ext || '（无扩展名）'}`, 'BAD_EXT', 400);
    }
    throw new VaultError(`不支持的 MIME：${type || '（空）'}`, 'BAD_MIME', 400);
  }

  /**
   * 资产入舱。
   * @param {{roomKey:string, buffer:Buffer, mime:string, filename?:string, ttlMs?:number, now?:()=>number}} input
   * @returns {Promise<object>} 元数据：{ assetId, roomKey, mime, size, sha256, kind, ext, createdAt, expiresAt, previewText?, truncated? }
   */
  async function ingestAsset({ roomKey, buffer, mime, filename, ttlMs: ttlOption, now } = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new VaultError('资产字节为空或不是 Buffer', 'BAD_PATH', 400);
    }
    const dir = roomDir(roomKey);
    const cls = classify(mime, filename);
    if (buffer.length > cls.limit) {
      throw new VaultError(`资产过大：${buffer.length} 字节，超过 ${cls.limit} 字节上限`, 'TOO_LARGE', 413);
    }

    let payload = buffer;
    if (normalizeImage && cls.kind === 'image') {
      const normalized = await normalizeImage(payload);
      if (Buffer.isBuffer(normalized) && normalized.length > 0) payload = normalized;
    }

    const effectiveTtl = Number.isFinite(Number(ttlOption)) && Number(ttlOption) > 0 ? Number(ttlOption) : ttlMs;
    const at = typeof now === 'function' ? now() : nowFn();
    const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
    const assetId = `${sha256.slice(0, 16)}${cls.ext}`;
    const target = path.join(dir, assetId);
    if (!isWithin(path.resolve(target), dir)) {
      throw new VaultError('资产路径越出房间目录', 'BAD_PATH', 400);
    }

    const assets = readIndex(dir);
    const existing = assets[assetId];
    let createdAt;
    if (existing && fs.existsSync(target)) {
      // 去重：同名文件已存在则不重写，沿用首次 createdAt，expiresAt 续期为本次 now + ttlMs。
      createdAt = Number(existing.createdAt) || at;
    } else {
      createdAt = at;
      const tmp = `${target}.tmp-${crypto.randomBytes(6).toString('hex')}`;
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      fs.renameSync(tmp, target);
    }
    const expiresAt = at + effectiveTtl;

    const meta = {
      assetId,
      roomKey: sanitizeRoomKey(roomKey),
      mime: String(mime ?? '').trim(),
      size: payload.length,
      sha256,
      kind: cls.kind,
      ext: cls.ext,
      createdAt,
      expiresAt,
    };
    if (cls.kind === 'text') {
      const truncated = payload.length > PREVIEW_BYTES;
      let preview = payload.subarray(0, PREVIEW_BYTES).toString('utf8');
      // 多字节字符在边界被切开时，替换字符可能让重编码字节超界；按字符回退到 ≤PREVIEW_BYTES。
      if (Buffer.byteLength(preview, 'utf8') > PREVIEW_BYTES) {
        let out = '';
        for (const ch of preview) {
          if (Buffer.byteLength(out + ch, 'utf8') > PREVIEW_BYTES) break;
          out += ch;
        }
        preview = out;
      }
      meta.previewText = preview;
      meta.truncated = truncated;
    }
    assets[assetId] = meta;
    writeIndex(dir, assets);
    return meta;
  }

  /**
   * 按 (roomKey, assetId) 解析资产，只在本房间目录内查找。
   * 不存在 / 已过期 ⇒ ASSET_NOT_FOUND（404）；assetId 形态非法 ⇒ BAD_ASSET_ID。
   */
  function resolveAsset(roomKey, assetId, { now } = {}) {
    const dir = roomDir(roomKey);
    const id = String(assetId ?? '').trim();
    if (!ASSET_ID_RE.test(id)) {
      throw new VaultError('assetId 非法', 'BAD_ASSET_ID', 400);
    }
    const target = path.resolve(dir, id);
    if (!isWithin(target, dir)) {
      throw new VaultError('资产路径越出房间目录', 'BAD_ASSET_ID', 400);
    }
    if (!fs.existsSync(target)) {
      throw new VaultError(`资产不存在：${id}`, 'ASSET_NOT_FOUND', 404);
    }

    const assets = readIndex(dir);
    const meta = assets[id];
    const at = typeof now === 'function' ? now() : nowFn();
    let createdAt;
    let expiresAt;
    if (meta) {
      createdAt = Number(meta.createdAt);
      expiresAt = Number(meta.expiresAt);
    } else {
      // index 兜底：文件在但 sidecar 丢失，按 mtime 解析生命周期。
      const stat = fs.statSync(target);
      createdAt = stat.mtimeMs;
      expiresAt = createdAt + ttlMs;
    }
    if (at >= expiresAt) {
      throw new VaultError(`资产已过期：${id}`, 'ASSET_NOT_FOUND', 404);
    }
    if (meta) return { ...meta };
    const stat = fs.statSync(target);
    return {
      assetId: id,
      roomKey: sanitizeRoomKey(roomKey),
      size: stat.size,
      ext: path.extname(id),
      createdAt,
      expiresAt,
    };
  }

  /**
   * 回收过期资产。不传 roomKey 时扫根目录下所有房间；只删本房 index 内登记的过期项。
   * @returns {{scanned:number, removed:number}}
   */
  function cleanupExpiredAssets({ now, roomKey } = {}) {
    const at = typeof now === 'function' ? now() : nowFn();
    let scanned = 0;
    let removed = 0;
    const dirs = [];
    if (roomKey != null) {
      dirs.push(roomDir(roomKey));
    } else if (fs.existsSync(rootDir)) {
      for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.push(path.join(rootDir, entry.name));
      }
    }
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      const assets = readIndex(dir);
      const alive = {};
      for (const [assetId, meta] of Object.entries(assets)) {
        scanned += 1;
        const expiresAt = Number(meta?.expiresAt);
        if (Number.isFinite(expiresAt) && at >= expiresAt) {
          try { fs.unlinkSync(path.join(dir, assetId)); } catch { /* 单项失败不阻断清理 */ }
          removed += 1;
        } else {
          alive[assetId] = meta;
        }
      }
      writeIndex(dir, alive);
    }
    return { scanned, removed };
  }

  /** 列出本房间 index 内全部资产元数据（不做过期过滤，调用方按需判断）。 */
  function listAssets(roomKey) {
    const dir = roomDir(roomKey);
    const assets = readIndex(dir);
    return Object.values(assets).map((meta) => ({ ...meta }));
  }

  return { rootDir, ttlMs, roomDir, ingestAsset, resolveAsset, cleanupExpiredAssets, listAssets };
}

/** 默认实例：rootDir 固定为 <qq-bridge>/temp/browser-assets。 */
export const assetVault = createAssetVault();
