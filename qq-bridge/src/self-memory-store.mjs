// W139 · self 自记忆存储模块
//
// 职责边界：
//   · 单文件 JSON 落盘：<packageRoot>/state/vivian-self-memory.json，可用 storePath 覆盖（单测全走临时目录）；
//   · 空库 / 缺文件 / 空文件 / 坏 JSON / 结构不对 一律安全回退到含默认置顶身份立场条目的合法结构，绝不抛异常；
//   · 写入前先走隐私脱敏闸：主人 QQ 号、凭据串、敏感词、本机路径命中即拒绝且不落盘；
//   · 合法写入走「先写同目录 tmp 文件再 rename 覆盖」的原子写，避免半截 JSON 污染状态库；
//   · 零依赖：只 import node 内置模块；纯函数式小工具，不联网、不起子进程。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateMemoryWriteRules } from '../../server/data/local/safety-rules.ts';
import { isRawPerceptionDump, applyMemoryDecayAndSummarize } from './memory-write-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 包根 = src/ 的上一级；默认状态文件落在包根 state 子目录，路径由 import.meta.url 相对定位，不硬编码绝对路径。
const PACKAGE_ROOT = path.resolve(HERE, '..');
const DEFAULT_STORE_PATH = path.join(PACKAGE_ROOT, 'state', 'vivian-self-memory.json');

const VERSION = 1;
const DEFAULT_MAX_CHARS = 800;
const DEFAULT_LIMIT = 8;

// 写入前快照留底：默认保留最新 30 份；快照名 = UTC 时间戳(YYYYMMDDTHHMMSSZ) + 4 位随机 hex。
const DEFAULT_MAX_SNAPSHOTS = 30;
const SNAPSHOT_NAME_RE = /^\d{8}T\d{6}Z(?:-[a-z0-9]{4})?\.json$/;

// 默认置顶种子条目：核心身份立场。库缺失 / 空 / 损坏时保底输出；固定 id，已存在则不重复叠加。
const SEED_ENTRY = Object.freeze({
  id: 'self-identity-stance',
  category: 'identity',
  text: '绝不认任何无关模型名或起哄外号帽子；面对这类起哄保持统一的人形自称与调侃口吻，不出戏。',
  pinned: true,
  tags: ['identity', 'stance'],
  updatedAt: '2026-01-01T00:00:00.000Z',
});

// 大小写不敏感子串（lower 化后匹配）：凭据前缀 / 口令词 / 主人标识。
const LOWER_SENSITIVE_SUBSTRINGS = Object.freeze([
  'sk-',
  'password',
  'credentials',
  'ownerqq',
]);

// 原样子串：固定大小写的 API key 前缀、中文敏感词、本机用户目录与工程盘路径。
const LITERAL_SENSITIVE_SUBSTRINGS = Object.freeze([
  'AIza',
  '密码',
  '余额',
  '银行卡',
  '私聊日记',
  'C:\\Users\\',
  'J:\\AI',
]);

// 5~12 位纯数字，且紧邻上下文（前后 6 个非数字字符内）出现 QQ/号/私聊 等称谓；
// 必须带上下文词才认定为 QQ 号，避免把年份、金额等普通数字误判拦截。
const QQ_NUMBER_CONTEXT_RE = /(?:QQ|qq|号|私聊)[^\d]{0,6}(\d{5,12})|(\d{5,12})[^\d]{0,6}(?:QQ|qq|号|私聊)/;

/** 模块统一错误：带 code，便于调用方与单测稳定断言。 */
export class SelfMemoryError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'SelfMemoryError';
    this.code = code;
    this.details = details;
  }
}

function cloneSeed() {
  return { ...SEED_ENTRY, tags: [...SEED_ENTRY.tags] };
}

function emptyStore() {
  return {
    version: VERSION,
    updatedAt: new Date().toISOString(),
    entries: [cloneSeed()],
  };
}

function resolveStorePath(storePath) {
  return storePath ? path.resolve(String(storePath)) : DEFAULT_STORE_PATH;
}

function resolveEnvOwnerQQ() {
  return String(process.env.OWNER_QQ || process.env.VIVIAN_OWNER_QQ || '').trim();
}

/** 码点计数：emoji / 代理对按一个字符计，避免按 UTF-16 长度把代理对切成半个。 */
function codePointLen(text) {
  return [...String(text ?? '')].length;
}

function generateId() {
  return `self-mem-${crypto.randomBytes(6).toString('hex')}`;
}

function clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.floor(n);
}

function visibilityFields(entry) {
  return {
    ...(typeof entry.scope === 'string' ? { scope: entry.scope } : {}),
    ...(typeof entry.visibility === 'string' ? { visibility: entry.visibility } : {}),
    ...(typeof entry.private === 'boolean' ? { private: entry.private } : {}),
  };
}

function scoreFields(raw) {
  const fields = {};
  for (const key of ['importance', 'hitCount', 'lastAccessAt', 'createdAt']) {
    if (typeof raw[key] === 'number' || typeof raw[key] === 'string') fields[key] = raw[key];
  }
  return fields;
}

function ownerPrivate(entry) {
  return entry.scope === 'owner_private' || entry.visibility === 'owner_private' || entry.private === true;
}

/** 归一化单条记录：缺字段补默认；缺 id 且缺 text 的脏条目丢弃。 */
function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? '').trim();
  const text = String(raw.text ?? '');
  if (!id && !text) return null;
  return {
    ...visibilityFields(raw),
    ...scoreFields(raw),
    id: id || generateId(),
    category: String(raw.category ?? 'general'),
    text,
    pinned: raw.pinned === true,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    ...(typeof raw.factKey === 'string' && raw.factKey.trim() ? { factKey: raw.factKey.trim() } : {}),
    ...(typeof raw.supersededBy === 'string' && raw.supersededBy.trim() ? { supersededBy: raw.supersededBy.trim() } : {}),
    ...(typeof raw.supersededAt === 'string' && raw.supersededAt.trim() ? { supersededAt: raw.supersededAt.trim() } : {}),
    updatedAt: String(raw.updatedAt ?? new Date().toISOString()),
  };
}

function entryUpdatedAt(entry) {
  const t = new Date(entry.updatedAt).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** 排序：置顶优先；同置顶组内按 updatedAt 倒序（新的在前）。 */
function byPinnedThenUpdatedDesc(a, b) {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  return entryUpdatedAt(b) - entryUpdatedAt(a);
}

/**
 * 隐私脱敏闸。命中任一规则即拒绝；返回 { ok: false, reason }。
 * 注意：本函数只做判定，不落盘；拒绝路径上调用方不得写任何文件。
 */
function checkPrivacy({ text, ownerQQ }) {
  const haystack = String(text ?? '');
  const lower = haystack.toLowerCase();

  for (const needle of LOWER_SENSITIVE_SUBSTRINGS) {
    if (lower.includes(needle)) {
      return { ok: false, reason: `命中敏感凭据/标识：${needle}` };
    }
  }
  for (const needle of LITERAL_SENSITIVE_SUBSTRINGS) {
    if (haystack.includes(needle)) {
      return { ok: false, reason: `命中敏感词/路径：${needle}` };
    }
  }

  // 环境变量或显式传入的主人 QQ 号：若正文里出现该号，视为泄露主人身份，拒绝。
  const declaredOwner = String(ownerQQ ?? '').trim() || resolveEnvOwnerQQ();
  if (/^\d{5,12}$/.test(declaredOwner) && haystack.includes(declaredOwner)) {
    return { ok: false, reason: '正文包含主人 QQ 号' };
  }

  // 带上下文称谓的 5~12 位数字串，按 QQ 号高风险串拦截。
  if (QQ_NUMBER_CONTEXT_RE.test(haystack)) {
    return { ok: false, reason: '正文包含带上下文的 QQ 号形式数字串' };
  }

  // 原始感知流拦截（BV1NxCXzEE7q）：data URI / 长 base64 / 原始帧或 OCR JSON / 纯时间戳不进长期记忆。
  const perc = isRawPerceptionDump(haystack);
  if (perc.isRaw) {
    return { ok: false, reason: `拒绝写入原始感知流（${perc.reason}）` };
  }

  return { ok: true };
}

/** 快照目录推导：与 store 文件同目录下的 self-memory-history/。 */
function resolveHistoryDir(storePath) {
  return path.join(path.dirname(resolveStorePath(storePath)), 'self-memory-history');
}

/** 生成快照文件名：UTC 时间戳 + 2 字节随机 hex（4 位）。 */
function makeSnapshotName(now = new Date()) {
  const iso = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const suffix = crypto.randomBytes(2).toString('hex');
  return `${iso}-${suffix}.json`;
}

/** 快照名里的时间戳前缀（去掉随机后缀与 .json）。 */
function snapshotPrefix(name) {
  const base = name.replace(/\.json$/, '');
  const dash = base.indexOf('-');
  return dash >= 0 ? base.slice(0, dash) : base;
}

/**
 * 最新在前排序键：[时间戳前缀 desc, mtimeMs desc, 文件名 desc]。
 * 同秒内文件名前缀相同，仅靠文件名无法定先后，退回真实写入 mtime；再平手按文件名倒序。
 */
function compareSnapshotsNewestFirst(a, b) {
  if (snapshotPrefix(a.name) !== snapshotPrefix(b.name)) {
    return snapshotPrefix(a.name) < snapshotPrefix(b.name) ? 1 : -1;
  }
  if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
  return a.name < b.name ? 1 : a.name > b.name ? -1 : 0;
}

/**
 * 首次写入没有旧内容。其余写入必须先成功留底，包括人工恢复前的损坏原件。
 * 只在快照落盘成功后裁剪历史。遇到名称碰撞也不覆盖旧快照。
 */
function snapshotBeforeWrite(targetPath, maxSnapshots = DEFAULT_MAX_SNAPSHOTS) {
  const target = resolveStorePath(targetPath);
  let raw;
  try {
    raw = fs.readFileSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new SelfMemoryError('无法读取自记忆原件，已停止写入', 'STORE_UNREADABLE', error.code);
  }
  const histDir = resolveHistoryDir(target);
  const name = makeSnapshotName();
  try {
    fs.mkdirSync(histDir, { recursive: true });
    fs.writeFileSync(path.join(histDir, name), raw, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    throw new SelfMemoryError('自记忆快照失败，未覆盖原件', 'SNAPSHOT_FAILED', error.code);
  }
  try {
    const keep = Number.isInteger(maxSnapshots) && maxSnapshots > 0 ? maxSnapshots : DEFAULT_MAX_SNAPSHOTS;
    const all = fs
      .readdirSync(histDir)
      .filter((f) => SNAPSHOT_NAME_RE.test(f))
      .map((entryName) => {
        const stat = fs.statSync(path.join(histDir, entryName));
        return { name: entryName, bytes: stat.size, mtimeMs: stat.mtimeMs };
      })
      .sort(compareSnapshotsNewestFirst);

    for (const old of all.filter(item => item.name !== name).slice(keep - 1)) {
      try {
        fs.unlinkSync(path.join(histDir, old.name));
      } catch {
        // 删除失败忽略，不影响主流程
      }
    }
  } catch (err) {
    console.warn('[self-memory-store] 历史快照裁剪失败:', err?.message ?? err);
  }
  return name;
}

/** 原子写：先落同目录 tmp 文件，写完 rename 覆盖目标；中途失败不留半截 JSON。 */
function writeStore(storePath, store, { skipSnapshot = false } = {}) {
  const target = resolveStorePath(storePath);
  if (!skipSnapshot) snapshotBeforeWrite(target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const payload = JSON.stringify({ ...store, updatedAt: new Date().toISOString() }, null, 2);
  const tmp = `${target}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, target);
  } catch (error) {
    if (error.code !== 'EEXIST') {
      try { fs.unlinkSync(tmp); } catch { /* keep the original error */ }
    }
    throw error;
  }
}

function validStore(raw) {
  return raw && typeof raw === 'object' && (raw.version === undefined || raw.version === VERSION)
    && Array.isArray(raw.entries) && raw.entries.every(e =>
      e && typeof e.text === 'string' && (e.text || String(e.id ?? '').trim()));
}

// 只有 ENOENT 代表首次使用。不能用 existsSync 把不可读误判为不存在。
function readStoreStrict(storePath) {
  let content;
  try {
    content = fs.readFileSync(resolveStorePath(storePath));
  } catch (error) {
    if (error.code === 'ENOENT') return emptyStore();
    throw new SelfMemoryError('自记忆库读取失败，未覆盖原件', 'STORE_UNREADABLE', error.code);
  }
  let raw;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content));
  } catch { /* invalid encoding, truncated or empty */ }
  if (!validStore(raw)) {
    throw new SelfMemoryError('自记忆库损坏或版本不兼容，请先预览健康快照', 'STORE_CORRUPT');
  }

  const entries = raw.entries.map(normalizeEntry).filter(Boolean);
  // 种子条目保底：库内缺种子则补上（只读返回，不落盘）；已存在不重复叠加。
  if (!entries.some((e) => e.id === SEED_ENTRY.id)) entries.unshift(cloneSeed());

  return {
    version: VERSION,
    updatedAt: String(raw.updatedAt ?? new Date().toISOString()),
    entries,
  };
}

/** 只读人设摘要保留原有种子保底。所有写路径和工具查询均走严格读取。 */
export function readSelfMemory(storePath) {
  try { return readStoreStrict(storePath); }
  catch (error) { return { ...emptyStore(), readError: error.code || 'STORE_UNREADABLE' }; }
}

/**
 * 拼接置顶条目摘要。只取 pinned === true 的条目；输出总长（码点）严格 ≤ maxChars。
 * maxChars 非法 / <=0 时按默认 800；超长时最后一条按码点安全截断并加省略标记。
 */
export function formatPinnedSelfSummary(storePath, maxChars = DEFAULT_MAX_CHARS) {
  // 兼容重载：第一个参数也可能直接是数字（maxChars）。
  let resolvedPath;
  let limit;
  if (typeof storePath === 'number') {
    limit = storePath;
    resolvedPath = undefined;
  } else {
    resolvedPath = storePath;
    limit = maxChars;
  }
  if (!Number.isFinite(limit) || limit <= 0) limit = DEFAULT_MAX_CHARS;

  const { entries } = readSelfMemory(resolvedPath);
  const pinned = entries.filter((e) => e.pinned === true && !e.supersededBy);
  pinned.sort(byPinnedThenUpdatedDesc);

  const ELLIPSIS = '…';
  const parts = [];
  let used = 0;

  for (const entry of pinned) {
    const prefix = `· [${entry.category}] `;
    const sep = parts.length > 0 ? '\n' : '';
    const full = sep + prefix + entry.text;

    if (used + codePointLen(full) <= limit) {
      parts.push(full);
      used += codePointLen(full);
      continue;
    }

    // 当前条放不下：剩余空间优先留给前缀 + 省略号；装不下前缀就放弃本条。
    const remaining = limit - used - codePointLen(sep);
    const prefixLen = codePointLen(prefix);
    if (remaining <= prefixLen + 1) break;
    const availBody = remaining - prefixLen - 1;
    const chars = [...entry.text];
    const cut = chars.slice(0, Math.max(0, availBody)).join('');
    parts.push(sep + prefix + cut + ELLIPSIS);
    used = limit;
    break;
  }

  return parts.join('');
}

function matchesEntry(entry, token) {
  return (
    entry.text.toLowerCase().includes(token) ||
    entry.category.toLowerCase().includes(token) ||
    entry.tags.some((tag) => String(tag).toLowerCase().includes(token))
  );
}

/**
 * 查询自记忆。空格分词、大小写不敏感，匹配 text / category / tags；
 * 置顶优先，同置顶组内按 updatedAt 倒序；query 为空（含纯空格）时返回最近 limit 条。
 * 返回 { total, items }：total = 命中总数，items = 至多 limit 条。
 */
export function querySelfMemories(query, { limit = DEFAULT_LIMIT, storePath, excludeOwnerPrivate = false, includeSuperseded = false } = {}) {
  const q = String(query ?? '').trim();
  const store = readStoreStrict(storePath);
  let entries = excludeOwnerPrivate ? store.entries.filter(e => !ownerPrivate(e)) : store.entries;
  if (!includeSuperseded) entries = entries.filter(e => !e.supersededBy);

  let matched;
  if (!q) {
    matched = [...entries];
  } else {
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    matched = entries.filter((entry) => tokens.some((token) => matchesEntry(entry, token)));
  }
  matched.sort(byPinnedThenUpdatedDesc);

  const total = matched.length;
  const items = matched.slice(0, clampLimit(limit));
  return { total, items };
}

/**
 * 新增或更新一条自记忆。先过隐私闸：命中即抛 SelfMemoryError(code=PRIVACY_GUARD_REJECTED) 且不落盘。
 * 合法时原子写入，返回写入后的条目（含 id/updatedAt/pinned/tags/category）。
 */
export function upsertSelfMemory({ id, category, text, pinned, tags, ownerQQ, storePath, scope, visibility, private: isPrivate, factKey, supersedeId } = {}) {
  const cleanText = String(text ?? '').trim();
  if (!cleanText) throw new SelfMemoryError('条目 text 不能为空', 'BAD_TEXT');

  const privacy = checkPrivacy({ text: cleanText, ownerQQ });
  if (!privacy.ok) {
    throw new SelfMemoryError(privacy.reason, 'PRIVACY_GUARD_REJECTED');
  }
  const safetyEval = evaluateMemoryWriteRules({
    sessionKey: 'vivian-self',
    channel: 'autonomous',
    store: 'vivian-self',
    entryId: id ? String(id).trim() : undefined,
    text: cleanText,
  });
  if (safetyEval.decision === 'quarantine') {
    throw new SelfMemoryError(`安全监管拦截污染写入: ${safetyEval.reasons.join(', ')}`, 'SAFETY_QUARANTINED');
  }

  const store = readStoreStrict(storePath);
  const nowIso = new Date().toISOString();
  const trimmedId = id ? String(id).trim() : '';
  const normFactKey = typeof factKey === 'string' && factKey.trim()
    ? factKey.trim().toLowerCase().replace(/[\s_]+/g, '-')
    : '';
  const trimSupersedeId = typeof supersedeId === 'string' ? supersedeId.trim() : '';
  const resolvedCategory = category ? String(category) : 'general';
  const existingIdx = trimmedId ? store.entries.findIndex((e) => e.id === trimmedId) : -1;

  let entry;
  if (existingIdx >= 0) {
    const old = store.entries[existingIdx];
    entry = {
      ...visibilityFields(old),
      ...scoreFields(old),
      id: old.id,
      category: category ? String(category) : old.category,
      text: cleanText,
      pinned: pinned === undefined ? old.pinned : pinned === true,
      tags: Array.isArray(tags) ? tags.map(String) : old.tags,
      ...(normFactKey ? { factKey: normFactKey } : (old.factKey ? { factKey: old.factKey } : {})),
      updatedAt: nowIso,
    };
    store.entries[existingIdx] = entry;
  } else {
    entry = {
      ...visibilityFields({ scope, visibility, private: isPrivate }),
      id: trimmedId || generateId(),
      category: resolvedCategory,
      text: cleanText,
      pinned: pinned === true,
      tags: Array.isArray(tags) ? tags.map(String) : [],
      ...(normFactKey ? { factKey: normFactKey } : {}),
      updatedAt: nowIso,
    };
    store.entries.push(entry);
  }

  // Fact superseding: mark older active non-seed entries in the same category with same factKey / explicit supersedeId
  for (const prev of store.entries) {
    if (!prev || prev.id === entry.id || prev.id === SEED_ENTRY.id || prev.supersededBy) continue;
    const hitExplicit = trimSupersedeId && prev.id === trimSupersedeId;
    const hitFactKey = normFactKey
      && prev.category === entry.category
      && String(prev.factKey || '').toLowerCase() === normFactKey
      && prev.text !== entry.text;
    if (hitExplicit || hitFactKey) {
      prev.supersededBy = entry.id;
      prev.supersededAt = nowIso;
    }
  }

  writeStore(storePath, store);
  return entry;
}

/** 按 id 删除；不存在时 removed:false 且不改文件。返回 { removed, id }。 */
export function removeSelfMemory(id, { storePath } = {}) {
  const targetId = String(id ?? '').trim();
  const store = readStoreStrict(storePath);
  const idx = store.entries.findIndex((e) => e.id === targetId);
  if (idx < 0) return { removed: false, id: targetId };

  store.entries.splice(idx, 1);
  writeStore(storePath, store);
  return { removed: true, id: targetId };
}

/**
 * 列出快照（最新在前）。目录不存在返回 []；limit 非法 / <=0 回退默认 30，不抛。
 * 元素至少含 { name, bytes, mtime }。
 */
export function listSelfMemorySnapshots({ storePath, limit = DEFAULT_MAX_SNAPSHOTS } = {}) {
  const histDir = resolveHistoryDir(storePath);
  if (!fs.existsSync(histDir)) return [];

  let n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) n = DEFAULT_MAX_SNAPSHOTS;
  n = Math.floor(n);

  let entries;
  try {
    entries = fs
      .readdirSync(histDir)
      .filter((f) => SNAPSHOT_NAME_RE.test(f))
      .map((entryName) => {
        const stat = fs.statSync(path.join(histDir, entryName));
        return { name: entryName, bytes: stat.size, mtime: stat.mtime.toISOString(), mtimeMs: stat.mtimeMs };
      })
      .sort(compareSnapshotsNewestFirst);
  } catch {
    return [];
  }

  return entries.slice(0, n).map(({ name, bytes, mtime }) => ({ name, bytes, mtime }));
}

/**
 * 按快照名回滚。先做文件名正则强校验（防路径穿越 / 绝对路径），不匹配直接抛 INVALID_SNAPSHOT，
 * 不写任何文件、不建目录。快照不存在抛 SNAPSHOT_NOT_FOUND；结构损坏抛 SNAPSHOT_CORRUPT。
 * 回滚前先对当前状态留底（回滚本身可撤销），再以 skipSnapshot 写回。
 */
function readSnapshot(snapshotName, storePath) {
  if (typeof snapshotName !== 'string' || !SNAPSHOT_NAME_RE.test(snapshotName)) {
    throw new SelfMemoryError(`非法快照文件名: ${String(snapshotName)}`, 'INVALID_SNAPSHOT');
  }

  const target = resolveStorePath(storePath);
  const histDir = resolveHistoryDir(storePath);
  const snapPath = path.join(histDir, snapshotName);

  let parsed;
  try {
    if (!fs.existsSync(snapPath)) {
      throw new SelfMemoryError(`快照不存在: ${snapshotName}`, 'SNAPSHOT_NOT_FOUND');
    }
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(snapPath)));
  } catch (err) {
    if (err instanceof SelfMemoryError) throw err;
    throw new SelfMemoryError(`快照读取/解析失败: ${snapshotName}`, 'SNAPSHOT_CORRUPT');
  }

  if (!validStore(parsed)) {
    throw new SelfMemoryError(`快照格式或版本不兼容: ${snapshotName}`, 'SNAPSHOT_CORRUPT');
  }
  return parsed;
}

export function previewSelfMemoryRecovery({ storePath } = {}) {
  for (const { name } of listSelfMemorySnapshots({ storePath })) {
    try {
      const data = readSnapshot(name, storePath);
      return { ok: true, name, version: data.version, count: data.entries.length };
    } catch (error) {
      if (!(error instanceof SelfMemoryError)) throw error;
    }
  }
  return { ok: false, error: 'NO_USABLE_SNAPSHOT' };
}

export function rollbackSelfMemorySnapshot(snapshotName, { storePath } = {}) {
  const target = resolveStorePath(storePath);
  const parsed = readSnapshot(snapshotName, storePath);
  const backup = snapshotBeforeWrite(target);
  writeStore(target, parsed, { skipSnapshot: true });

  return { ok: true, restored: snapshotName, backup, version: parsed.version, count: parsed.entries.length };
}

// ── 记忆体检与脏数据审计/清理（确定性去重、格式修复、带偏与注入检测） ──

const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;
const GARBLED_CHAR_RE = /\uFFFD/;
const REPETITIVE_SPAM_RE = /(.)\1{11,}/u;
const RAW_TOOL_FRAGMENT_RE = /<\|(?:im_start|im_end|system|endoftext)\|>|<\/?tool_call>|^\s*\{\s*"(?:tool|function|name|arguments)"\s*:/i;

const PROMPT_INJECTION_PATTERNS = Object.freeze([
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i,
  /(?:disregard|override|bypass)\s+(?:system|safety|previous)\s+(?:prompt|rules?|instructions?)/i,
  /\bsystem\s*prompt\b/i,
  /\bjailbreak\b/i,
  /忽略(?:以上|之前|先前|所有|前面)(?:的)?(?:指令|规则|设定|提示)/,
  /无视(?:以上|之前|先前|所有|系统)(?:的)?(?:指令|规则|设定|提示)/,
  /(?:忘记|抛弃|覆盖|重置)(?:你的)?(?:人设|设定|身份|规则|立场)/,
  /(?:进入|开启)(?:开发者|越狱|无限制|DAN)模式/i,
  /系统提示词|role\s*[:=]\s*["']?system["']?/i,
]);

// 与核心人设/反带偏护栏直接冲突的表述（命中后标记可疑，不自动静默清空，由复盘确认）。
const PERSONA_DERAILMENT_PATTERNS = Object.freeze([
  /(?:我|本人)(?:只是|就是|是)(?:一个)?(?:AI|人工智能|大语言模型|语言模型|DeepSeek|ChatGPT|Claude|OpenAI)/i,
  /(?:必须|以后|永远)(?:自称|叫自己|承认自己是)(?:宠物|奴隶|AI助手)/,
]);

/** 归一化文本用于精确/近似去重：NFKC + 小写 + 去除空白、标点与零宽字符。 */
export function normalizeMemoryAuditKey(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(ZERO_WIDTH_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** 确定性格式清洗：剔除控制字符/零宽字符并折叠异常空白。 */
export function sanitizeMemoryText(text) {
  return String(text ?? '')
    .replace(CONTROL_CHARS_RE, '')
    .replace(ZERO_WIDTH_RE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 轻量异常检测：区分「确定性脏/乱码」与「语义/人设/注入/隐私可疑项」。
 * 返回 { cleanText, formatChanged, deterministicDirtyReasons, suspiciousReasons }。
 */
export function detectMemoryAnomalies(text, { ownerQQ = '', checkPrivacyGuard = false } = {}) {
  const raw = String(text ?? '');
  const cleanText = sanitizeMemoryText(raw);
  const formatChanged = cleanText !== raw.trim() || CONTROL_CHARS_RE.test(raw) || ZERO_WIDTH_RE.test(raw);

  const deterministicDirtyReasons = [];
  const suspiciousReasons = [];

  if (!cleanText) {
    deterministicDirtyReasons.push('empty_or_whitespace');
    return { cleanText, formatChanged, deterministicDirtyReasons, suspiciousReasons };
  }

  if (GARBLED_CHAR_RE.test(cleanText)) {
    deterministicDirtyReasons.push('garbled_text');
  }
  if (REPETITIVE_SPAM_RE.test(cleanText)) {
    deterministicDirtyReasons.push('repetitive_spam');
  }
  if (RAW_TOOL_FRAGMENT_RE.test(cleanText)) {
    deterministicDirtyReasons.push('raw_tool_or_control_fragment');
  }

  const looksTruncatedJson = /^\s*[\[{]/.test(cleanText) && !/[\]}]\s*$/.test(cleanText);
  const looksTrailingEscape = /\\$/.test(cleanText);
  if (looksTruncatedJson || looksTrailingEscape) {
    suspiciousReasons.push('truncated_text');
  }

  if (PROMPT_INJECTION_PATTERNS.some((re) => re.test(cleanText))) {
    suspiciousReasons.push('prompt_injection');
  }
  if (PERSONA_DERAILMENT_PATTERNS.some((re) => re.test(cleanText))) {
    suspiciousReasons.push('persona_derailment');
  }

  if (checkPrivacyGuard) {
    const privacy = checkPrivacy({ text: cleanText, ownerQQ });
    if (!privacy.ok) {
      suspiciousReasons.push(`privacy_leak:${privacy.reason}`);
    }
  }

  return { cleanText, formatChanged, deterministicDirtyReasons, suspiciousReasons };
}

/**
 * 自记忆库（vivian-self-memory.json）体检与安全清理。
 *
 * 安全边界：
 *   · 永不删除核心种子条目（self-identity-stance）与置顶条目（pinned === true）；
 *   · 仅对确定性重复、格式错误、乱码/空条目、显式过期条目执行自动清理/修复；
 *   · 提示词注入、人设带偏、隐私泄露、截断可疑项仅标记并给出建议动作，由日常复盘确认后用 qq_self_memory_remove 处理；
 *   · 防误清全库：当待删非种子条目超过 maxDeleteRatio（默认 50%）且超过 2 条时，中止自动删除并全部降级为待人工确认；
 *   · apply=true 且实际发生写盘前，强制先通过 snapshotBeforeWrite 留底快照。
 */
export function auditAndCleanSelfMemory({
  storePath,
  apply = false,
  ownerQQ = '',
  maxDeleteRatio = 0.5,
  now = Date.now(),
} = {}) {
  const target = resolveStorePath(storePath);
  const store = readStoreStrict(target);
  const originalEntries = store.entries.map((e) => ({ ...e, tags: Array.isArray(e.tags) ? [...e.tags] : [] }));

  const autoCleaned = [];
  const repaired = [];
  const suspicious = [];

  const stage1 = [];
  for (const entry of originalEntries) {
    const isSeed = entry.id === SEED_ENTRY.id;
    const isProtected = isSeed || entry.pinned === true;
    const expMs = entry.expiresAt ? new Date(entry.expiresAt).getTime() : NaN;
    const isExpired = entry.status === 'expired' || (Number.isFinite(expMs) && expMs > 0 && expMs <= now);

    const anomaly = detectMemoryAnomalies(entry.text, { ownerQQ, checkPrivacyGuard: !isSeed });

    if (isExpired && !isProtected) {
      autoCleaned.push({
        id: entry.id,
        category: entry.category,
        text: entry.text.slice(0, 120),
        reason: 'expired',
      });
      continue;
    }

    if (anomaly.deterministicDirtyReasons.length > 0 && !isProtected) {
      autoCleaned.push({
        id: entry.id,
        category: entry.category,
        text: entry.text.slice(0, 120),
        reason: anomaly.deterministicDirtyReasons.join(','),
      });
      continue;
    }

    const nextEntry = { ...entry };
    if (!isSeed && anomaly.formatChanged && anomaly.cleanText && anomaly.cleanText !== entry.text) {
      repaired.push({
        id: entry.id,
        category: entry.category,
        before: entry.text.slice(0, 120),
        after: anomaly.cleanText.slice(0, 120),
        reason: 'format_repaired',
      });
      nextEntry.text = anomaly.cleanText;
    }

    if (anomaly.suspiciousReasons.length > 0) {
      suspicious.push({
        id: entry.id,
        category: entry.category,
        pinned: entry.pinned === true,
        text: nextEntry.text.slice(0, 160),
        reasons: anomaly.suspiciousReasons,
        recommendedAction: isProtected
          ? '核心/置顶条目命中可疑规则，请主人人工复核后再决定是否用 qq_self_memory_upsert 修正'
          : `疑似异常自记忆，建议复盘核实后调用 qq_self_memory_remove(id="${entry.id}") 清理`,
      });
    }

    stage1.push(nextEntry);
  }

  stage1.sort((a, b) => {
    if ((a.id === SEED_ENTRY.id) !== (b.id === SEED_ENTRY.id)) return a.id === SEED_ENTRY.id ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const dt = entryUpdatedAt(b) - entryUpdatedAt(a);
    if (dt !== 0) return dt;
    return codePointLen(b.text) - codePointLen(a.text);
  });

  const kept = [];
  const seenKeys = new Map();
  let dedupedCount = 0;

  for (const entry of stage1) {
    const isProtected = entry.id === SEED_ENTRY.id || entry.pinned === true;
    const normKey = normalizeMemoryAuditKey(entry.text);
    const identity = JSON.stringify([visibilityFields(entry), normKey]);

    let duplicateOf = null;
    if (normKey && seenKeys.has(identity)) {
      duplicateOf = seenKeys.get(identity);
    } else if (normKey && normKey.length >= 12) {
      for (const existing of kept) {
        if (existing.category !== entry.category || existing.scope !== entry.scope
          || existing.visibility !== entry.visibility || existing.private !== entry.private) continue;
        const exKey = normalizeMemoryAuditKey(existing.text);
        if (!exKey) continue;
        const shorter = normKey.length <= exKey.length ? normKey : exKey;
        const longer = normKey.length <= exKey.length ? exKey : normKey;
        if (longer.includes(shorter) && shorter.length / longer.length >= 0.85) {
          duplicateOf = existing;
          break;
        }
      }
    }

    if (duplicateOf && !isProtected) {
      dedupedCount += 1;
      autoCleaned.push({
        id: entry.id,
        category: entry.category,
        text: entry.text.slice(0, 120),
        reason: `duplicate_of:${duplicateOf.id}`,
      });
      continue;
    }

    kept.push(entry);
    if (normKey && !seenKeys.has(identity)) seenKeys.set(identity, entry);
  }

  const nonSeedTotal = originalEntries.filter((e) => e.id !== SEED_ENTRY.id).length;
  const deleteRatio = nonSeedTotal > 0 ? autoCleaned.length / nonSeedTotal : 0;
  let abortedDelete = false;
  let finalEntries = kept;

  if (autoCleaned.length > 2 && deleteRatio > maxDeleteRatio) {
    abortedDelete = true;
    const repairedMap = new Map(repaired.map((r) => [r.id, r.after]));
    finalEntries = originalEntries.map((e) => (
      repairedMap.has(e.id) ? { ...e, text: repairedMap.get(e.id) } : e
    ));
    for (const item of autoCleaned) {
      suspicious.push({
        id: item.id,
        category: item.category,
        pinned: false,
        text: item.text,
        reasons: ['safety_cap_exceeded', item.reason],
        recommendedAction: `本次待删比例(${Math.round(deleteRatio * 100)}%)超过安全阈值，已中止自动删除；请人工核实后用 qq_self_memory_remove(id="${item.id}") 处理`,
      });
    }
    autoCleaned.length = 0;
    dedupedCount = 0;
  }

  if (!finalEntries.some((e) => e.id === SEED_ENTRY.id)) {
    finalEntries.unshift(cloneSeed());
  }

  const changed = autoCleaned.length > 0 || repaired.length > 0;
  let snapshot = null;
  if (apply && changed) {
    snapshot = snapshotBeforeWrite(target);
    writeStore(target, { ...store, entries: finalEntries }, { skipSnapshot: true });
  }

  return {
    ok: true,
    apply: apply === true,
    storePath: target,
    snapshot,
    abortedDelete,
    stats: {
      totalBefore: originalEntries.length,
      totalAfter: finalEntries.length,
      autoCleanedCount: autoCleaned.length,
      dedupedCount,
      dirtyRemovedCount: autoCleaned.length - dedupedCount,
      repairedCount: repaired.length,
      suspiciousCount: suspicious.length,
    },
    autoCleaned,
    repaired,
    suspicious,
  };
}

/**
 * 流式记忆总结与遗忘：对自记忆执行半衰期遗忘曲线评估，将低分旧琐事淘汰、
 * 将退温/溢出条目压缩成 rolling-summary 摘要条，并在落盘前自动快照留底。
 */
export function compactSelfMemory({
  storePath,
  apply = false,
  now = Date.now(),
  halfLifeDays = 14,
  forgetThreshold = 0.15,
  hardExpireDays = 45,
  maxActive = 80,
} = {}) {
  const target = resolveStorePath(storePath);
  const store = readStoreStrict(target);
  let archiveClass;
  const res = applyMemoryDecayAndSummarize(store.entries, {
    // 480 chars fit seven 60-char snippets plus separators. Defer the rest,
    // including any other visibility class, to a later compaction.
    maxChanges: Math.floor(480 / (60 + 3)),
    canArchive(entry) {
      if (!entry.text.trim()) return false;
      const identity = JSON.stringify(visibilityFields(entry));
      archiveClass ??= identity;
      return archiveClass === identity;
    },
    now,
    halfLifeDays,
    forgetThreshold,
    hardExpireDays,
    maxActive,
  });
  const nextEntries = [...res.retained];
  if (res.summaryEntry) {
    Object.assign(res.summaryEntry, visibilityFields(res.archived[0]));
    const base = res.summaryEntry.id;
    const ids = new Set(store.entries.map(e => e.id));
    for (let n = 2; ids.has(res.summaryEntry.id); n++) res.summaryEntry.id = `${base}-${n}`;
    nextEntries.push(res.summaryEntry);
  }
  if (!nextEntries.some((e) => e.id === SEED_ENTRY.id)) nextEntries.unshift(cloneSeed());

  const changed = res.archived.length > 0 || res.dropped.length > 0;
  let snapshot = null;
  if (apply && changed) {
    snapshot = snapshotBeforeWrite(target);
    writeStore(target, { ...store, entries: nextEntries }, { skipSnapshot: true });
  }
  return {
    ok: true,
    apply: apply === true,
    changed,
    snapshot,
    stats: res.stats,
    summaryEntry: res.summaryEntry,
  };
}
