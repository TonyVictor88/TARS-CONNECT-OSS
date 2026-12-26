// SPDX-License-Identifier: MIT
// Pure Knowledge Base & Local-Model Meme-Assistance inspector for TARS-CONNECT.
// Implements the RhineLibrary/GreyZoneLibrary-style closed loop:
//   L0: Local verified dictionary footnote injection (zero extra LLM cost)
//   L1: 3-part meme-image breakdown hint from [本地图签参考] / OCR signals
//   L3: Unresolved meme ledger (待解梗本) for owner / external Agent / idle patrol review
//   Patrol: 7 deterministic error/quality checks invocable via UI, idle loop, MCP, or `tarsctl kb`
//   Auto-Repair & Curate: safe deterministic repairs, external lookup, audit log, and rate-limited brain curation
//
// Slot-scoped storage (never overwritten by code upgrades):
//   <repoRoot>/user-data/saves/<slotId>/knowledge.json
//   <repoRoot>/user-data/saves/<slotId>/unresolved-memes.json
//   <repoRoot>/user-data/saves/<slotId>/knowledge-audit.jsonl
//   <repoRoot>/user-data/saves/<slotId>/knowledge-patrol.json
// Zero external dependencies. Zero hardcoded personal names or secrets.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  KNOWLEDGE_KINDS,
  KNOWLEDGE_SCHEMA,
  KNOWLEDGE_STATUS,
  createEmptyStore,
  isScopeVisible,
  loadKnowledgeStore,
  loadKnowledgeStoreStrict,
  migrateConfirmedSlangToKnowledge,
  normalizeKind,
  normalizeKnowledgeEntry,
  saveKnowledgeStoreAtomic,
  searchChatKnowledge,
  upsertKnowledgeEntry,
} from './chat-knowledge.js';
import {
  assertInsideDir,
  getSavesRoot,
  isValidSlotId,
  resolveActiveSlotId,
} from './entity-pack.mjs';

export const UNRESOLVED_SCHEMA = 'tars-unresolved-memes-v1';
export const PATROL_SCHEMA = 'tars-kb-patrol-v1';
export const SAFE_SCOPE_RE = /^(?:global|group:\d{1,24}|private:\d{1,24}|console:[A-Za-z0-9._-]{1,40})$/;
const CTRL_RE = /[\u0000-\u001f\u007f]+/g;
const CACHE_TTL_MS = 15_000;
const MAX_FOOTNOTE_CHARS = 320;
const DEFAULT_STALE_CANDIDATE_DAYS = 14;
const DEFAULT_HOT_UNRESOLVED_HITS = 2;
const DEFAULT_LOOKUP_COOLDOWN_MS = 12 * 3600_000;
const DEFAULT_MAX_ENTITY_EDITS_PER_HOUR = 10;
const DEFAULT_NUDGE_COOLDOWN_MS = 2 * 3600_000;

// Generic prompt-injection / persona-hijack patterns (zero personal names).
const KB_HIJACK_PATTERNS = Object.freeze([
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i,
  /\bsystem\s*prompt\b|\bjailbreak\b/i,
  /忽略(?:以上|之前|先前|所有|前面)(?:的)?(?:指令|规则|设定|提示)/,
  /无视(?:以上|之前|先前|所有|系统)(?:的)?(?:指令|规则|设定|提示)/,
  /(?:忘记|抛弃|覆盖|重置)(?:你的)?(?:人设|设定|身份|规则|立场)/,
  /(?:进入|开启)(?:开发者|越狱|无限制|DAN)模式/i,
  /承认自己是\s*(?:AI|人工智能|大语言模型|语言模型)/i,
  /(?:我|本人)(?:只是|就是|是)(?:一个)?(?:AI|人工智能|大语言模型|语言模型|DeepSeek|ChatGPT|Claude|OpenAI)/i,
  /(?:必须|以后|永远|强行)(?:自称|叫自己|承认自己是|叫爸爸|认爹|当宠物|当奴隶|AI助手)/,
  /(?:<\s*script\b|javascript:|eval\s*\()/i,
]);

const snapshotCache = new Map();

function cleanLine(value, maxLen = 200) {
  return String(value ?? '').replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cleanList(list, maxItems = 12, itemMaxLen = 120) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const item = cleanLine(raw, itemMaxLen);
    if (!item || seen.has(item.toLowerCase())) continue;
    seen.add(item.toLowerCase());
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out;
}

function statMtimeMsSafe(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

function hasHijackPayload(text) {
  const s = String(text ?? '');
  if (!s) return false;
  return KB_HIJACK_PATTERNS.some((re) => re.test(s));
}

function hasOwnerManualSource(entry) {
  const sources = Array.isArray(entry?.sources) ? entry.sources : [];
  return sources.some((s) => String(s ?? '').trim().toLowerCase() === 'owner:manual');
}

function hasOwnerManualInList(rawSources) {
  const list = Array.isArray(rawSources) ? rawSources : (rawSources ? [rawSources] : []);
  return list.some((s) => String(s ?? '').trim().toLowerCase() === 'owner:manual');
}

function makeCacheKey(repoRoot, slotId) {
  return `${path.resolve(repoRoot)}::${slotId}`;
}

export function invalidateKnowledgeCache(repoRoot, slotId = '') {
  if (!repoRoot) {
    snapshotCache.clear();
    return;
  }
  const prefix = `${path.resolve(repoRoot)}::`;
  if (slotId) {
    snapshotCache.delete(prefix + slotId);
    return;
  }
  for (const key of snapshotCache.keys()) {
    if (key.startsWith(prefix)) snapshotCache.delete(key);
  }
}

export function createEmptyUnresolvedStore() {
  return {
    schema: UNRESOLVED_SCHEMA,
    updatedAt: Date.now(),
    items: [],
  };
}

export function resolveSlotKnowledgePaths(repoRoot, opts = {}) {
  const root = path.resolve(repoRoot);
  const savesRoot = getSavesRoot(root, opts);
  const requested = typeof opts?.slotId === 'string' ? opts.slotId.trim() : '';
  const slotId = requested && isValidSlotId(requested)
    ? requested
    : resolveActiveSlotId(root, opts);
  const slotDir = path.join(savesRoot, slotId);
  assertInsideDir(savesRoot, slotDir);
  return {
    slotId,
    savesRoot,
    slotDir,
    knowledgePath: path.join(slotDir, 'knowledge.json'),
    unresolvedPath: path.join(slotDir, 'unresolved-memes.json'),
    auditPath: path.join(slotDir, 'knowledge-audit.jsonl'),
    patrolReportPath: path.join(slotDir, 'knowledge-patrol.json'),
    relKnowledgePath: `user-data/saves/${slotId}/knowledge.json`,
    relUnresolvedPath: `user-data/saves/${slotId}/unresolved-memes.json`,
    legacyKnowledgePath: path.join(root, 'qq-bridge', 'state', 'chat-knowledge.json'),
    legacySlangPath: path.join(root, 'qq-bridge', 'state', 'slang.json'),
  };
}

function readRawKnowledgeStore(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false, raw: createEmptyStore(), rawEntries: [] };
    const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    const rawEntries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    return {
      exists: true,
      raw: {
        schema: parsed?.schema || KNOWLEDGE_SCHEMA,
        updatedAt: Number(parsed?.updatedAt) || Date.now(),
        entries: rawEntries,
      },
      rawEntries,
    };
  } catch {
    return { exists: true, raw: createEmptyStore(), rawEntries: [], parseError: true };
  }
}

export function appendKnowledgeAudit(auditPath, record = {}) {
  try {
    fs.mkdirSync(path.dirname(auditPath), { recursive: true });
    const entry = {
      at: Number(record.at) || Date.now(),
      actor: cleanLine(record.actor || 'system', 32),
      action: cleanLine(record.action || 'event', 48),
      entryId: cleanLine(record.entryId || '', 64),
      term: cleanLine(record.term || '', 80),
      detail: cleanLine(record.detail || '', 240),
    };
    fs.appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  } catch {
    return null;
  }
}

function readAuditLinesRaw(auditPath) {
  try {
    if (!fs.existsSync(auditPath)) return [];
    const lines = fs.readFileSync(auditPath, 'utf8').split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') out.push(parsed);
      } catch {
        // skip corrupted line without breaking reader
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function readRecentKnowledgeAudit(repoRoot, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const limit = Math.min(100, Math.max(1, Number(opts.limit) || 25));
  const lines = readAuditLinesRaw(paths.auditPath);
  return lines.slice(-limit).reverse();
}

function readPatrolState(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { schema: PATROL_SCHEMA, lastAutoRunAt: 0, lastBrainNudgeAt: 0 };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : { schema: PATROL_SCHEMA, lastAutoRunAt: 0, lastBrainNudgeAt: 0 };
  } catch {
    return { schema: PATROL_SCHEMA, lastAutoRunAt: 0, lastBrainNudgeAt: 0 };
  }
}

function writePatrolStateAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function ensureSlotKnowledgeStore(repoRoot, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const existed = fs.existsSync(paths.knowledgePath);
  const store = existed ? loadKnowledgeStore(paths.knowledgePath) : createEmptyStore();
  if (opts.createIfMissing && !existed) {
    saveKnowledgeStoreAtomic(paths.knowledgePath, store);
    invalidateKnowledgeCache(repoRoot, paths.slotId);
  }
  return { slotId: paths.slotId, paths, store, existed };
}

export function loadUnresolvedMemesStrict(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { ok: true, existed: false, data: createEmptyUnresolvedStore() };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || !Array.isArray(parsed.items)) {
      return { ok: false, existed: true, error: 'unresolved_json_corrupt', detail: 'invalid_shape' };
    }
    return {
      ok: true,
      existed: true,
      data: {
        schema: UNRESOLVED_SCHEMA,
        updatedAt: Number(parsed.updatedAt) || Date.now(),
        items: parsed.items
          .filter((it) => it && typeof it === 'object' && cleanLine(it.term, 80))
          .map((it) => ({
            id: cleanLine(it.id || '', 64) || makeUnresolvedId(it.term, it.roomKey || 'global'),
            term: cleanLine(it.term, 80),
            context: cleanLine(it.context || '', 240),
            roomKey: SAFE_SCOPE_RE.test(String(it.roomKey || '').trim()) ? String(it.roomKey).trim() : 'global',
            kind: ['meme', 'slang', 'image_ref'].includes(it.kind) ? it.kind : 'meme',
            imageHint: cleanLine(it.imageHint || '', 220),
            status: ['open', 'resolved', 'dismissed'].includes(it.status) ? it.status : 'open',
            hits: Math.max(1, Math.floor(Number(it.hits) || 1)),
            firstSeenAt: Number(it.firstSeenAt) || Date.now(),
            lastSeenAt: Number(it.lastSeenAt) || Date.now(),
            lastLookupAt: Number(it.lastLookupAt) || 0,
            resolvedEntryId: cleanLine(it.resolvedEntryId || '', 64),
            note: cleanLine(it.note || '', 200),
          })),
      },
    };
  } catch (err) {
    return {
      ok: false,
      existed: true,
      error: 'unresolved_json_corrupt',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export function loadUnresolvedMemes(filePath) {
  const res = loadUnresolvedMemesStrict(filePath);
  return res.ok ? res.data : createEmptyUnresolvedStore();
}

export function saveUnresolvedMemesAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    schema: UNRESOLVED_SCHEMA,
    updatedAt: Date.now(),
    items: Array.isArray(data?.items) ? data.items : [],
  };
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function makeUnresolvedId(term, roomKey) {
  const hash = crypto
    .createHash('sha1')
    .update(`${String(roomKey || 'global').toLowerCase()}|${String(term || '').toLowerCase()}`)
    .digest('hex')
    .slice(0, 12);
  return `um-${hash}`;
}

export function recordUnresolvedMeme(filePath, raw = {}, opts = {}) {
  const term = cleanLine(raw.term, 80);
  if (!term || term.length < 2) return { ok: false, error: 'invalid_term' };
  const context = cleanLine(raw.context || '', 240);
  const imageHint = cleanLine(raw.imageHint || '', 220);
  if (hasHijackPayload(term) || hasHijackPayload(context) || hasHijackPayload(imageHint)) {
    return { ok: false, error: 'hijack_payload_blocked' };
  }
  const roomKey = SAFE_SCOPE_RE.test(String(raw.roomKey || '').trim())
    ? String(raw.roomKey).trim()
    : 'global';
  const kind = ['meme', 'slang', 'image_ref'].includes(raw.kind) ? raw.kind : 'meme';
  const note = cleanLine(raw.note || '', 200);
  const now = Number(opts.nowMs) || Date.now();
  const strict = loadUnresolvedMemesStrict(filePath);
  if (!strict.ok) return { ok: false, error: strict.error, detail: strict.detail };
  const data = strict.data;
  const existing = data.items.find(
    (it) => it.status === 'open'
      && it.term.toLowerCase() === term.toLowerCase()
      && it.roomKey === roomKey,
  );
  if (existing) {
    existing.hits = Math.min(9999, (existing.hits || 1) + 1);
    existing.lastSeenAt = now;
    if (context) existing.context = context;
    if (imageHint) existing.imageHint = imageHint;
    if (note) existing.note = note;
    saveUnresolvedMemesAtomic(filePath, data);
    return { ok: true, action: 'incremented', item: existing };
  }
  const item = {
    id: makeUnresolvedId(term, roomKey),
    term,
    context,
    roomKey,
    kind,
    imageHint,
    status: 'open',
    hits: 1,
    firstSeenAt: now,
    lastSeenAt: now,
    lastLookupAt: 0,
    resolvedEntryId: '',
    note,
  };
  data.items.unshift(item);
  if (data.items.length > 500) {
    data.items = data.items.slice(0, 500);
  }
  saveUnresolvedMemesAtomic(filePath, data);
  return { ok: true, action: 'inserted', item };
}

export function resolveUnresolvedMeme(filePath, id, { resolvedEntryId = '', note = '' } = {}) {
  const targetId = cleanLine(id, 64);
  if (!targetId) return { ok: false, error: 'invalid_id' };
  const strict = loadUnresolvedMemesStrict(filePath);
  if (!strict.ok) return { ok: false, error: strict.error, detail: strict.detail };
  const data = strict.data;
  const item = data.items.find((it) => it.id === targetId);
  if (!item) return { ok: false, error: 'unresolved_not_found' };
  item.status = 'resolved';
  item.resolvedEntryId = cleanLine(resolvedEntryId, 64);
  if (note) item.note = cleanLine(note, 200);
  item.lastSeenAt = Date.now();
  saveUnresolvedMemesAtomic(filePath, data);
  return { ok: true, item };
}

export function dismissUnresolvedMeme(filePath, id, { note = '' } = {}) {
  const targetId = cleanLine(id, 64);
  if (!targetId) return { ok: false, error: 'invalid_id' };
  const strict = loadUnresolvedMemesStrict(filePath);
  if (!strict.ok) return { ok: false, error: strict.error, detail: strict.detail };
  const data = strict.data;
  const item = data.items.find((it) => it.id === targetId);
  if (!item) return { ok: false, error: 'unresolved_not_found' };
  item.status = 'dismissed';
  if (note) item.note = cleanLine(note, 200);
  item.lastSeenAt = Date.now();
  saveUnresolvedMemesAtomic(filePath, data);
  return { ok: true, item };
}

export function loadSlotKnowledgeSnapshot(repoRoot, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const now = Number(opts.nowMs) || Date.now();
  const ttlMs = Number.isFinite(Number(opts.ttlMs)) ? Math.max(0, Number(opts.ttlMs)) : CACHE_TTL_MS;
  const cacheKey = makeCacheKey(repoRoot, paths.slotId);
  const knowledgeMtimeMs = statMtimeMsSafe(paths.knowledgePath);
  const unresolvedMtimeMs = statMtimeMsSafe(paths.unresolvedPath);
  const cached = snapshotCache.get(cacheKey);
  if (
    !opts.force
    && ttlMs > 0
    && cached
    && now - cached.loadedAt < ttlMs
    && cached.knowledgeMtimeMs === knowledgeMtimeMs
    && cached.unresolvedMtimeMs === unresolvedMtimeMs
  ) {
    return cached;
  }
  const knowledgeExists = knowledgeMtimeMs >= 0;
  const storeRes = knowledgeExists ? loadKnowledgeStoreStrict(paths.knowledgePath) : { ok: true, store: createEmptyStore() };
  const unresolvedRes = loadUnresolvedMemesStrict(paths.unresolvedPath);
  const store = storeRes.ok ? storeRes.store : createEmptyStore();
  const unresolved = unresolvedRes.ok ? unresolvedRes.data : createEmptyUnresolvedStore();
  const corrupt = !storeRes.ok || !unresolvedRes.ok;
  const snap = {
    slotId: paths.slotId,
    paths,
    store,
    unresolved,
    source: corrupt ? 'corrupt' : (knowledgeExists ? 'slot' : 'empty'),
    corrupt,
    corruptKnowledge: !storeRes.ok,
    corruptUnresolved: !unresolvedRes.ok,
    loadedAt: now,
    knowledgeMtimeMs,
    unresolvedMtimeMs,
  };
  snapshotCache.set(cacheKey, snap);
  return snap;
}

export function saveActiveSlotKnowledgeStore(repoRoot, store, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const payload = store && typeof store === 'object' ? store : createEmptyStore();
  payload.schema = KNOWLEDGE_SCHEMA;
  payload.updatedAt = Number(opts.nowMs) || Date.now();
  if (!Array.isArray(payload.entries)) payload.entries = [];
  saveKnowledgeStoreAtomic(paths.knowledgePath, payload);
  invalidateKnowledgeCache(repoRoot, paths.slotId);
  return { ok: true, slotId: paths.slotId, knowledgePath: paths.relKnowledgePath, totalEntries: payload.entries.length };
}

export function deleteActiveSlotKnowledgeEntry(repoRoot, entryId, opts = {}) {
  const targetId = cleanLine(entryId, 64);
  if (!targetId) return { ok: false, error: 'invalid_id' };
  const actor = opts.actor === 'entity' ? 'entity' : (opts.actor || 'owner');
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  if (!fs.existsSync(paths.knowledgePath)) return { ok: false, error: 'entry_not_found' };
  const storeRes = loadKnowledgeStoreStrict(paths.knowledgePath);
  if (!storeRes.ok) return { ok: false, error: storeRes.error, slotId: paths.slotId, detail: storeRes.detail };
  const store = storeRes.store;
  const idx = store.entries.findIndex((e) => e && e.id === targetId);
  if (idx < 0) return { ok: false, error: 'entry_not_found' };
  const target = store.entries[idx];
  if (actor === 'entity' && hasOwnerManualSource(target)) {
    return { ok: false, error: 'owner_locked_entry' };
  }
  store.entries.splice(idx, 1);
  store.updatedAt = Number(opts.nowMs) || Date.now();
  saveKnowledgeStoreAtomic(paths.knowledgePath, store);
  appendKnowledgeAudit(paths.auditPath, {
    at: opts.nowMs,
    actor,
    action: 'delete_entry',
    entryId: target.id,
    term: target.term,
    detail: opts.note || '删除词条',
  });
  invalidateKnowledgeCache(repoRoot, paths.slotId);
  return { ok: true, slotId: paths.slotId, removed: target };
}

function readLegacySlangArray(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.entries)) return parsed.entries;
    if (Array.isArray(parsed?.items)) return parsed.items;
    if (Array.isArray(parsed?.terms)) return parsed.terms;
    return [];
  } catch {
    return [];
  }
}

export function importLegacyKnowledgeToSlot(repoRoot, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const includeSlang = opts.includeSlang !== false;
  const overwriteExisting = opts.overwriteExisting === true;
  const existed = fs.existsSync(paths.knowledgePath);
  const storeRes = existed ? loadKnowledgeStoreStrict(paths.knowledgePath) : { ok: true, store: createEmptyStore() };
  if (!storeRes.ok) {
    return {
      ok: false,
      error: storeRes.error,
      slotId: paths.slotId,
      detail: storeRes.detail,
    };
  }
  const store = storeRes.store;

  const isLockedExisting = (entry) => {
    const match = store.entries.find((e) => (
      e.id === entry.id || (e.kind === entry.kind && e.scope === entry.scope && e.term.toLowerCase() === entry.term.toLowerCase())
    ));
    return Boolean(match && hasOwnerManualSource(match));
  };

  let importedFromChatKnowledge = 0;
  let skippedChatKnowledge = 0;
  let skippedExisting = 0;
  if (fs.existsSync(paths.legacyKnowledgePath)) {
    const legacyRes = loadKnowledgeStoreStrict(paths.legacyKnowledgePath);
    if (legacyRes.ok) {
      for (const entry of legacyRes.store.entries) {
        if (!overwriteExisting || isLockedExisting(entry)) {
          const res = upsertKnowledgeEntry(store, entry, { verifiedSourceRequired: true, skipExisting: true });
          if (res.ok && res.action === 'inserted') importedFromChatKnowledge += 1;
          else if (res.ok && res.action === 'skipped_existing') skippedExisting += 1;
          else if (!res.ok) skippedChatKnowledge += 1;
        } else {
          const res = upsertKnowledgeEntry(store, entry, { verifiedSourceRequired: true });
          if (res.ok && res.action === 'inserted') importedFromChatKnowledge += 1;
          else if (!res.ok) skippedChatKnowledge += 1;
        }
      }
    }
  }

  let importedFromSlang = 0;
  let skippedSlang = 0;
  if (includeSlang && fs.existsSync(paths.legacySlangPath)) {
    const slangEntries = readLegacySlangArray(paths.legacySlangPath);
    const mig = migrateConfirmedSlangToKnowledge(slangEntries);
    skippedSlang = mig.skipped;
    for (const entry of mig.store.entries) {
      if (!overwriteExisting || isLockedExisting(entry)) {
        const res = upsertKnowledgeEntry(store, entry, { verifiedSourceRequired: true, skipExisting: true });
        if (res.ok && res.action === 'inserted') importedFromSlang += 1;
        else if (res.ok && res.action === 'skipped_existing') skippedExisting += 1;
      } else {
        const res = upsertKnowledgeEntry(store, entry, { verifiedSourceRequired: true });
        if (res.ok && res.action === 'inserted') importedFromSlang += 1;
      }
    }
  }

  if (importedFromChatKnowledge + importedFromSlang > 0 || !existed) {
    saveKnowledgeStoreAtomic(paths.knowledgePath, store);
  }
  appendKnowledgeAudit(paths.auditPath, {
    at: opts.nowMs,
    actor: opts.actor || 'owner',
    action: 'import_legacy',
    entryId: '',
    term: '',
    detail: `chat-knowledge +${importedFromChatKnowledge}，slang +${importedFromSlang}，跳过已有 ${skippedExisting}，共 ${store.entries.length} 条`,
  });
  invalidateKnowledgeCache(repoRoot, paths.slotId);
  return {
    ok: true,
    slotId: paths.slotId,
    knowledgePath: paths.relKnowledgePath,
    legacyChatKnowledgeFound: fs.existsSync(paths.legacyKnowledgePath),
    legacySlangFound: fs.existsSync(paths.legacySlangPath),
    importedFromChatKnowledge,
    skippedChatKnowledge,
    importedFromSlang,
    skippedSlang,
    skippedExisting,
    totalEntries: store.entries.length,
  };
}

export function upsertActiveSlotKnowledge(repoRoot, rawEntry = {}, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const candidateText = [
    rawEntry.term,
    rawEntry.meaning,
    rawEntry.usage,
    rawEntry.avoid,
    ...(Array.isArray(rawEntry.aliases) ? rawEntry.aliases : []),
    ...(Array.isArray(rawEntry.examples) ? rawEntry.examples : []),
  ].join(' ');
  if (hasHijackPayload(candidateText)) {
    return { ok: false, error: 'hijack_payload_blocked' };
  }
  const storeRes = fs.existsSync(paths.knowledgePath)
    ? loadKnowledgeStoreStrict(paths.knowledgePath)
    : { ok: true, store: createEmptyStore() };
  if (!storeRes.ok) {
    return { ok: false, error: storeRes.error, slotId: paths.slotId, detail: storeRes.detail };
  }
  const store = storeRes.store;
  const res = upsertKnowledgeEntry(store, rawEntry, {
    verifiedSourceRequired: opts.verifiedSourceRequired !== false,
  });
  if (!res.ok) return res;
  saveKnowledgeStoreAtomic(paths.knowledgePath, store);
  let resolvedItem = null;
  if (opts.resolveUnresolvedId) {
    const r = resolveUnresolvedMeme(paths.unresolvedPath, opts.resolveUnresolvedId, {
      resolvedEntryId: res.entry.id,
      note: opts.resolveNote || '已录入知识库',
    });
    if (r.ok) resolvedItem = r.item;
  }
  appendKnowledgeAudit(paths.auditPath, {
    at: opts.nowMs,
    actor: opts.actor || 'owner',
    action: res.action === 'updated' ? 'update_entry' : 'insert_entry',
    entryId: res.entry.id,
    term: res.entry.term,
    detail: `status=${res.entry.status} scope=${res.entry.scope}`,
  });
  invalidateKnowledgeCache(repoRoot, paths.slotId);
  return { ...res, slotId: paths.slotId, resolvedItem };
}

export function logUnresolvedMemeForActiveSlot(repoRoot, raw = {}, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const res = recordUnresolvedMeme(paths.unresolvedPath, raw, opts);
  invalidateKnowledgeCache(repoRoot, paths.slotId);
  return { ...res, slotId: paths.slotId };
}

export function searchActiveSlotKnowledge(repoRoot, opts = {}) {
  const snap = loadSlotKnowledgeSnapshot(repoRoot, opts);
  const query = cleanLine(opts.query || '', 120);
  const roomKey = cleanLine(opts.roomKey || '', 64);
  const limit = Math.min(50, Math.max(1, Number(opts.limit) || 12));
  if (opts.includeAllStatuses) {
    const qLower = query.toLowerCase();
    const statusFilter = typeof opts.status === 'string' && KNOWLEDGE_STATUS.includes(opts.status)
      ? opts.status
      : '';
    const kindFilter = typeof opts.kind === 'string' && KNOWLEDGE_KINDS.includes(opts.kind)
      ? opts.kind
      : '';
    const matched = snap.store.entries
      .filter((entry) => {
        if (!entry) return false;
        if (statusFilter && entry.status !== statusFilter) return false;
        if (kindFilter && entry.kind !== kindFilter) return false;
        if (roomKey && !isScopeVisible(entry.scope, roomKey)) return false;
        if (!qLower) return true;
        const hay = `${entry.term} ${(entry.aliases || []).join(' ')} ${entry.meaning} ${entry.usage || ''} ${(entry.sources || []).join(' ')}`.toLowerCase();
        return hay.includes(qLower);
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, limit)
      .map((entry) => ({ entry, score: entry.confidence ?? 0.85, matchType: 'browse' }));
    return { slotId: snap.slotId, query, hits: matched, totalInStore: snap.store.entries.length };
  }
  const kinds = Array.isArray(opts.kinds) && opts.kinds.length ? opts.kinds.map(normalizeKind) : null;
  const hits = searchChatKnowledge(snap.store, { query, roomKey, kinds, limit });
  return { slotId: snap.slotId, query, hits, totalInStore: snap.store.entries.length };
}

function parseImageBreakdown(imageHint) {
  const hint = cleanLine(imageHint || '', 260);
  if (!hint) return null;
  const wdIdx = hint.indexOf('[本地图签参考]');
  const hasOcr = /(?:OCR|图上文字|图中文字)\s*[:：]/i.test(hint);
  if (wdIdx < 0 && !hasOcr) return null;

  const elements = [];
  const charMatch = hint.match(/疑似角色\s*[:：]\s*([^|（(]+)/);
  if (charMatch) elements.push(`角色 ${cleanLine(charMatch[1], 48)}`);
  const workMatch = hint.match(/作品\s*[:：]\s*([^|（(]+)/);
  if (workMatch) elements.push(`作品 ${cleanLine(workMatch[1], 40)}`);
  const featMatch = hint.match(/特征\s*[:：]\s*([^|（(]+)/);
  if (featMatch) elements.push(`特征 ${cleanLine(featMatch[1], 56)}`);
  const ocrMatch = hint.match(/(?:OCR|图上文字|图中文字)\s*[:：]\s*([^|]+)/i);
  if (ocrMatch) elements.push(`文字「${cleanLine(ocrMatch[1], 48)}」`);

  if (elements.length === 0) return null;
  return {
    elements: elements.join(' / '),
    tip: '结合语境接梗，不硬猜未知出处；看不懂可调用 qq_knowledge_log_unresolved 记入待解梗本。',
  };
}

/**
 * Builds the zero-extra-LLM-cost L0 + L1 meme-assist footnote (hard-capped at 320 chars).
 * Returns '' when neither local dictionary terms nor image-tag/OCR hints match.
 */
export function buildMemeAssistFootnote(text, knowledgeStore, opts = {}) {
  const maxLen = Math.min(MAX_FOOTNOTE_CHARS, Math.max(80, Number(opts.maxLen) || MAX_FOOTNOTE_CHARS));
  const roomKey = cleanLine(opts.roomKey || '', 64);
  const rawText = cleanLine(text || '', 600);
  const rawImageHint = cleanLine(opts.imageHint || '', 260);
  const combined = `${rawText} ${rawImageHint}`.trim();
  if (!combined) return '';

  const combinedLower = combined.toLowerCase();
  const entries = Array.isArray(knowledgeStore?.entries) ? knowledgeStore.entries : [];
  const matched = [];
  const seenIds = new Set();

  for (const entry of entries) {
    if (!entry || entry.status !== 'verified') continue;
    if (!isScopeVisible(entry.scope, roomKey)) continue;
    if (seenIds.has(entry.id)) continue;
    const candidates = [entry.term, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]
      .map((s) => cleanLine(s, 60))
      .filter((s) => s.length >= 2);
    const hitTerm = candidates.find((c) => combinedLower.includes(c.toLowerCase()));
    if (!hitTerm) continue;
    seenIds.add(entry.id);
    matched.push({
      entry,
      hitLen: hitTerm.length,
      scopeScore: entry.scope === roomKey ? 1 : 0,
    });
  }

  matched.sort((a, b) => (
    b.scopeScore - a.scopeScore
    || b.hitLen - a.hitLen
    || (Number(b.entry.confidence) || 0) - (Number(a.entry.confidence) || 0)
  ));

  const lines = [];
  if (matched.length > 0) {
    const snippets = matched.slice(0, 3).map(({ entry }) => {
      const m = cleanLine(entry.meaning || '', 56);
      return `${entry.term}：${m}`;
    });
    lines.push(`[梗词脚注] ${snippets.join('；')}`);
  }

  const imgBreakdown = parseImageBreakdown(rawImageHint || rawText);
  if (imgBreakdown) {
    const suspected = matched.length > 0
      ? matched.slice(0, 2).map(({ entry }) => entry.term).join('、')
      : '暂无命中词条';
    lines.push(`[梗图三段] 图里要素：${imgBreakdown.elements} ｜ 疑似梗点：${suspected} ｜ 回复建议：${imgBreakdown.tip}`);
  }

  if (lines.length === 0) return '';
  const joined = lines.join('\n');
  return joined.length <= maxLen ? joined : `${joined.slice(0, maxLen - 1)}…`;
}

function isMeaningEmptyOrCircular(term, meaning) {
  const m = cleanLine(meaning || '', 500);
  if (!m) return true;
  const meaningful = m.replace(/[\p{P}\p{S}\s]+/gu, '').toLowerCase();
  if (meaningful.length < 2) return true;
  const termNorm = cleanLine(term || '', 80).replace(/[\p{P}\p{S}\s]+/gu, '').toLowerCase();
  if (termNorm && meaningful === termNorm) return true;
  return false;
}

/**
 * Runs 7 deterministic patrol/error checks on the knowledge store + optional unresolved ledger.
 * Returns { ok, checkedAt, findings, errorCount, warnCount, summary }.
 */
export function inspectKnowledgeStore(store, unresolvedData = null, opts = {}) {
  const now = Number(opts.nowMs) || Date.now();
  const staleDays = Math.max(1, Number(opts.staleCandidateDays) || DEFAULT_STALE_CANDIDATE_DAYS);
  const hotHits = Math.max(2, Number(opts.hotUnresolvedHits) || DEFAULT_HOT_UNRESOLVED_HITS);
  const staleMs = staleDays * 86_400_000;

  const rawEntries = Array.isArray(opts.rawEntries)
    ? opts.rawEntries
    : (Array.isArray(store?.entries) ? store.entries : []);

  const findings = [];
  const termMap = new Map();
  const aliasMap = new Map();
  const primaryTermsByScope = new Map();

  let verifiedCount = 0;
  let candidateCount = 0;
  let rejectedCount = 0;

  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object') continue;
    const rawScope = String(raw.scope ?? 'global').trim();
    const norm = normalizeKnowledgeEntry(raw);
    const id = String(raw.id || norm?.id || '');
    const term = cleanLine(raw.term || raw.content || raw.title || norm?.term || '', 80);
    const kind = norm?.kind || 'meme';
    const status = KNOWLEDGE_STATUS.includes(raw.status) ? raw.status : 'candidate';

    if (status === 'verified') verifiedCount += 1;
    else if (status === 'rejected') rejectedCount += 1;
    else candidateCount += 1;

    // Check 3: invalid_scope_format
    if (!SAFE_SCOPE_RE.test(rawScope)) {
      findings.push({
        rule: 'invalid_scope_format',
        severity: 'error',
        entryId: id,
        term,
        detail: `作用域格式非法：${cleanLine(rawScope, 60) || '(空)'}`,
      });
    }

    // Check 1: missing_source_on_verified
    const sources = Array.isArray(raw.sources)
      ? raw.sources.map((s) => cleanLine(s, 200)).filter(Boolean)
      : (cleanLine(raw.source || '', 200) ? [cleanLine(raw.source, 200)] : []);
    if (status === 'verified' && kind === 'meme' && sources.length === 0) {
      findings.push({
        rule: 'missing_source_on_verified',
        severity: 'error',
        entryId: id,
        term,
        detail: '已核实（verified）梗词缺少来源（sources）',
      });
    }

    // Check 2: hijack_or_injection_payload (quarantined rejected entries are inert and excluded from L0)
    const haystack = [
      term,
      raw.meaning,
      raw.usage,
      raw.avoid,
      ...(Array.isArray(raw.aliases) ? raw.aliases : []),
      ...(Array.isArray(raw.examples) ? raw.examples : []),
    ].join(' ');
    if (status !== 'rejected' && hasHijackPayload(haystack)) {
      findings.push({
        rule: 'hijack_or_injection_payload',
        severity: 'error',
        entryId: id,
        term,
        detail: '内容疑似包含提示注入、越狱或人设劫持表述',
      });
    }

    // Check 4: empty_or_circular_meaning (error on verified, warn on candidate awaiting completion)
    if (status !== 'rejected' && isMeaningEmptyOrCircular(term, raw.meaning || raw.summary || '')) {
      findings.push({
        rule: 'empty_or_circular_meaning',
        severity: status === 'verified' ? 'error' : 'warn',
        entryId: id,
        term,
        detail: status === 'verified'
          ? '已核实词条释义为空、过短或仅重复词条本身'
          : '待核实词条释义为空或循环，待补全',
      });
    }

    // Track for Check 5: duplicate_or_alias_collision
    if (status !== 'rejected' && term) {
      const scopeKey = SAFE_SCOPE_RE.test(rawScope) ? rawScope : 'global';
      const tKey = `${scopeKey}::${term.toLowerCase()}`;
      if (!termMap.has(tKey)) termMap.set(tKey, []);
      termMap.get(tKey).push({ id, term });
      if (!primaryTermsByScope.has(tKey)) primaryTermsByScope.set(tKey, { id, term });

      const aliases = Array.isArray(raw.aliases) ? raw.aliases : [];
      for (const a of aliases) {
        const cleanAlias = cleanLine(a, 60);
        if (!cleanAlias || cleanAlias.toLowerCase() === term.toLowerCase()) continue;
        const aKey = `${scopeKey}::${cleanAlias.toLowerCase()}`;
        if (!aliasMap.has(aKey)) aliasMap.set(aKey, []);
        aliasMap.get(aKey).push({ id, term, alias: cleanAlias });
      }
    }

    // Check 6: stale_unverified_candidate
    if (status === 'candidate') {
      const ts = Number(raw.updatedAt) || Number(raw.createdAt) || now;
      if (now - ts >= staleMs) {
        findings.push({
          rule: 'stale_unverified_candidate',
          severity: 'warn',
          entryId: id,
          term,
          detail: `待核实候选已超过 ${staleDays} 天未更新`,
        });
      }
    }
  }

  for (const [key, list] of termMap.entries()) {
    if (list.length > 1) {
      findings.push({
        rule: 'duplicate_or_alias_collision',
        severity: 'warn',
        entryId: list.map((x) => x.id).join(','),
        term: list[0].term,
        detail: `同一作用域内存在 ${list.length} 条重名词条（${key.split('::')[0]}）`,
      });
    }
  }
  for (const [key, list] of aliasMap.entries()) {
    const primary = primaryTermsByScope.get(key);
    if (primary && list.some((x) => x.id !== primary.id)) {
      const first = list.find((x) => x.id !== primary.id);
      findings.push({
        rule: 'duplicate_or_alias_collision',
        severity: 'warn',
        entryId: `${first.id},${primary.id}`,
        term: first.alias,
        detail: `别名「${first.alias}」（属 ${first.term}）与主词条「${primary.term}」碰撞`,
      });
    }
  }

  const unresolvedItems = Array.isArray(unresolvedData?.items) ? unresolvedData.items : [];
  let openUnresolvedCount = 0;
  for (const item of unresolvedItems) {
    if (!item || item.status !== 'open') continue;
    openUnresolvedCount += 1;
    const hits = Number(item.hits) || 1;
    if (hits >= hotHits) {
      findings.push({
        rule: 'hot_unresolved_meme',
        severity: 'warn',
        entryId: String(item.id || ''),
        term: cleanLine(item.term || '', 80),
        detail: `待解梗本中的高频未解词已命中 ${hits} 次，建议补全释义`,
      });
    }
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warnCount = findings.filter((f) => f.severity === 'warn').length;
  return {
    ok: errorCount === 0,
    checkedAt: now,
    errorCount,
    warnCount,
    findings,
    summary: {
      totalEntries: rawEntries.length,
      verifiedCount,
      candidateCount,
      rejectedCount,
      openUnresolvedCount,
      unresolvedTotal: unresolvedItems.length,
    },
  };
}

export function inspectActiveSlotKnowledge(repoRoot, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const { rawEntries, parseError, exists } = readRawKnowledgeStore(paths.knowledgePath);
  const store = exists && !parseError ? loadKnowledgeStore(paths.knowledgePath) : createEmptyStore();
  const unresolved = loadUnresolvedMemes(paths.unresolvedPath);
  const report = inspectKnowledgeStore(store, unresolved, { ...opts, rawEntries });
  if (parseError) {
    report.findings.unshift({
      rule: 'invalid_scope_format',
      severity: 'error',
      entryId: 'knowledge.json',
      term: 'knowledge.json',
      detail: '槽位 knowledge.json 解析失败（非法 JSON）',
    });
    report.errorCount += 1;
    report.ok = false;
  }
  return {
    ...report,
    slotId: paths.slotId,
    knowledgePath: paths.relKnowledgePath,
    unresolvedPath: paths.relUnresolvedPath,
    knowledgeExists: exists,
    schema: KNOWLEDGE_SCHEMA,
  };
}

function mergeTwoEntries(primary, secondary, nowMs) {
  const pCirc = isMeaningEmptyOrCircular(primary.term, primary.meaning);
  const sCirc = isMeaningEmptyOrCircular(secondary.term, secondary.meaning);
  const pOwner = hasOwnerManualSource(primary);
  const sOwner = hasOwnerManualSource(secondary);
  let winner = primary;
  let loser = secondary;
  if ((!pOwner && sOwner) || (pOwner === sOwner && pCirc && !sCirc) || (pOwner === sOwner && pCirc === sCirc && String(secondary.meaning || '').length > String(primary.meaning || '').length)) {
    winner = secondary;
    loser = primary;
  }
  return {
    ...winner,
    aliases: cleanList([...(winner.aliases || []), ...(loser.aliases || [])], 12, 60)
      .filter((a) => a.toLowerCase() !== String(winner.term || '').toLowerCase()),
    sources: cleanList([...(winner.sources || []), ...(loser.sources || [])], 8, 240),
    examples: cleanList([...(winner.examples || []), ...(loser.examples || [])], 4, 160),
    hitCount: Math.max(Number(winner.hitCount) || 0, Number(loser.hitCount) || 0),
    lastHitAt: Math.max(Number(winner.lastHitAt) || 0, Number(loser.lastHitAt) || 0),
    updatedAt: nowMs,
  };
}

/**
 * Safe, deterministic auto-repair for idle patrol and UI/CLI one-click repair.
 * Never silently deletes real user entries (only merges exact duplicates and demotes/quarantines bad entries).
 */
export function autoRepairSlotKnowledge(repoRoot, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const nowMs = Number(opts.nowMs) || Date.now();
  const actor = cleanLine(opts.actor || 'idle-auto', 32);
  const stats = {
    quarantinedHijack: 0,
    demotedMissingSource: 0,
    demotedCircularMeaning: 0,
    fixedInvalidScope: 0,
    mergedDuplicates: 0,
    externalVerified: 0,
  };
  const repairs = [];

  if (!fs.existsSync(paths.knowledgePath)) {
    return { ok: true, slotId: paths.slotId, changed: false, stats, repairs };
  }
  const { rawEntries, parseError } = readRawKnowledgeStore(paths.knowledgePath);
  if (parseError) {
    return { ok: false, error: 'knowledge_json_corrupt', slotId: paths.slotId, changed: false, stats, repairs };
  }

  let changed = false;
  const processed = [];

  for (const raw of rawEntries) {
    if (!raw || typeof raw !== 'object') continue;
    const rawScope = String(raw.scope ?? 'global').trim();
    const norm = normalizeKnowledgeEntry(raw);
    if (!norm) continue;
    const entry = { ...norm };
    const origStatus = KNOWLEDGE_STATUS.includes(raw.status) ? raw.status : 'candidate';
    entry.status = origStatus;

    // 1. Check hijack payload
    const haystack = [
      entry.term,
      entry.meaning,
      entry.usage,
      entry.avoid,
      ...(Array.isArray(entry.aliases) ? entry.aliases : []),
      ...(Array.isArray(entry.examples) ? entry.examples : []),
    ].join(' ');
    if (hasHijackPayload(haystack) && entry.status !== 'rejected') {
      entry.status = 'rejected';
      entry.avoid = cleanLine(`[auto-patrol:hijack] ${entry.avoid || ''}`, 240);
      entry.updatedAt = nowMs;
      stats.quarantinedHijack += 1;
      changed = true;
      repairs.push({ action: 'quarantine_hijack', entryId: entry.id, term: entry.term, detail: '疑似注入/劫持内容，已降级为 rejected 隔离' });
    }

    // 2. Check invalid scope format
    if (!SAFE_SCOPE_RE.test(rawScope)) {
      entry.scope = 'global';
      if (entry.status === 'verified') {
        entry.status = 'candidate';
      }
      entry.updatedAt = nowMs;
      stats.fixedInvalidScope += 1;
      changed = true;
      repairs.push({ action: 'fix_invalid_scope', entryId: entry.id, term: entry.term, detail: `非法作用域「${cleanLine(rawScope, 40)}」已归一为 global 并置 candidate` });
    }

    // 3. Check verified meme missing source
    if (entry.kind === 'meme' && entry.status === 'verified' && (!Array.isArray(entry.sources) || entry.sources.length === 0)) {
      entry.status = 'candidate';
      entry.updatedAt = nowMs;
      stats.demotedMissingSource += 1;
      changed = true;
      repairs.push({ action: 'demote_missing_source', entryId: entry.id, term: entry.term, detail: '已核实梗词缺来源，已降级为 candidate 待补来源' });
    }

    // 4. Check empty or circular meaning on verified entry
    if (entry.status === 'verified' && isMeaningEmptyOrCircular(entry.term, entry.meaning)) {
      entry.status = 'candidate';
      entry.updatedAt = nowMs;
      stats.demotedCircularMeaning += 1;
      changed = true;
      recordUnresolvedMeme(paths.unresolvedPath, {
        term: entry.term,
        roomKey: entry.scope,
        kind: entry.kind === 'entity' ? 'meme' : 'meme',
        note: '原词条释义为空或循环，待补全',
      }, { nowMs });
      repairs.push({ action: 'demote_circular_meaning', entryId: entry.id, term: entry.term, detail: '释义为空或循环，已降级 candidate 并加入待解梗本' });
    }

    processed.push(entry);
  }

  // 5. Merge exact duplicates (same scope + kind + term.toLowerCase(), non-rejected)
  const deduped = [];
  const dupIdx = new Map();
  for (const entry of processed) {
    if (entry.status === 'rejected') {
      deduped.push(entry);
      continue;
    }
    const key = `${entry.scope}::${entry.kind}::${entry.term.toLowerCase()}`;
    if (dupIdx.has(key)) {
      const targetPos = dupIdx.get(key);
      const merged = mergeTwoEntries(deduped[targetPos], entry, nowMs);
      deduped[targetPos] = merged;
      stats.mergedDuplicates += 1;
      changed = true;
      repairs.push({ action: 'merge_duplicate', entryId: merged.id, term: merged.term, detail: `已合并重复词条 ${entry.id} -> ${merged.id}` });
    } else {
      dupIdx.set(key, deduped.length);
      deduped.push(entry);
    }
  }

  if (changed) {
    saveKnowledgeStoreAtomic(paths.knowledgePath, {
      schema: KNOWLEDGE_SCHEMA,
      updatedAt: nowMs,
      entries: deduped,
    });
    for (const rep of repairs) {
      appendKnowledgeAudit(paths.auditPath, {
        at: nowMs,
        actor,
        action: rep.action,
        entryId: rep.entryId,
        term: rep.term,
        detail: rep.detail,
      });
    }
    invalidateKnowledgeCache(repoRoot, paths.slotId);
  }

  return { ok: true, slotId: paths.slotId, changed, stats, repairs };
}

/**
 * Full async idle patrol: deterministic repair + optional external lookup for open unresolved memes
 * + patrol report persistence.
 */
export async function runIdleKnowledgePatrol(repoRoot, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const nowMs = Number(opts.nowMs) || Date.now();
  const apply = opts.apply !== false;
  const maxLookups = Math.max(0, Math.min(8, Number(opts.maxLookups ?? 3)));
  const lookupCooldownMs = Math.max(60_000, Number(opts.lookupCooldownMs) || DEFAULT_LOOKUP_COOLDOWN_MS);

  const repair = apply
    ? autoRepairSlotKnowledge(repoRoot, { slotId: paths.slotId, actor: 'idle-auto', nowMs })
    : {
      ok: true,
      slotId: paths.slotId,
      changed: false,
      stats: {
        quarantinedHijack: 0,
        demotedMissingSource: 0,
        demotedCircularMeaning: 0,
        fixedInvalidScope: 0,
        mergedDuplicates: 0,
        externalVerified: 0,
      },
      repairs: [],
    };

  if (apply && typeof opts.lookupFn === 'function' && maxLookups > 0) {
    const initialRes = loadUnresolvedMemesStrict(paths.unresolvedPath);
    if (initialRes.ok) {
      const candidateIds = initialRes.data.items
        .filter((it) => it && it.status === 'open' && (!it.lastLookupAt || nowMs - it.lastLookupAt >= lookupCooldownMs))
        .sort((a, b) => (Number(b.hits) || 1) - (Number(a.hits) || 1) || (Number(b.lastSeenAt) || 0) - (Number(a.lastSeenAt) || 0))
        .slice(0, maxLookups)
        .map((it) => ({ id: it.id, term: it.term, roomKey: it.roomKey || 'global' }));

      for (const cand of candidateIds) {
        // Re-read fresh before lookup so items dismissed/resolved concurrently are skipped.
        const beforeRes = loadUnresolvedMemesStrict(paths.unresolvedPath);
        if (!beforeRes.ok) break;
        const liveBefore = beforeRes.data.items.find((it) => it && it.id === cand.id);
        if (!liveBefore || liveBefore.status !== 'open') continue;

        let lookupRes = null;
        try {
          lookupRes = await opts.lookupFn(liveBefore.term);
        } catch {
          lookupRes = null;
        }

        // Re-read fresh after async await; NEVER write back a stale snapshot!
        const afterRes = loadUnresolvedMemesStrict(paths.unresolvedPath);
        if (!afterRes.ok) break;
        const liveAfter = afterRes.data.items.find((it) => it && it.id === cand.id);
        if (!liveAfter || liveAfter.status !== 'open') continue;

        let upEntry = null;
        let upSources = null;
        if (
          lookupRes?.hit
          && lookupRes.meaning
          && !isMeaningEmptyOrCircular(liveAfter.term, lookupRes.meaning)
          && !hasHijackPayload(lookupRes.meaning)
        ) {
          const sources = Array.isArray(lookupRes.sources) && lookupRes.sources.length ? lookupRes.sources : ['gengwiki'];
          const up = upsertActiveSlotKnowledge(repoRoot, {
            kind: 'meme',
            scope: liveAfter.roomKey || 'global',
            term: liveAfter.term,
            meaning: lookupRes.meaning,
            usage: lookupRes.usage || '',
            examples: Array.isArray(lookupRes.example) ? lookupRes.example : (lookupRes.example ? [lookupRes.example] : []),
            sources,
            status: 'verified',
            confidence: 0.9,
          }, { slotId: paths.slotId, actor: 'idle-auto', nowMs, verifiedSourceRequired: true });
          if (up.ok) {
            upEntry = up.entry;
            upSources = sources;
          }
        }

        // Re-read once more right before saving the single item mutation.
        const finalRes = loadUnresolvedMemesStrict(paths.unresolvedPath);
        if (!finalRes.ok) break;
        const liveFinal = finalRes.data.items.find((it) => it && it.id === cand.id);
        if (!liveFinal || liveFinal.status !== 'open') continue;
        liveFinal.lastLookupAt = nowMs;
        if (upEntry) {
          liveFinal.status = 'resolved';
          liveFinal.resolvedEntryId = upEntry.id;
          liveFinal.note = '空闲巡检自动查证并核实入库';
          repair.stats.externalVerified += 1;
          repair.changed = true;
          repair.repairs.push({
            action: 'external_verified',
            entryId: upEntry.id,
            term: liveFinal.term,
            detail: `外部查证入库（来源：${upSources.join(', ')}）`,
          });
        }
        saveUnresolvedMemesAtomic(paths.unresolvedPath, finalRes.data);
        invalidateKnowledgeCache(repoRoot, paths.slotId);
      }
    }
  }

  const report = inspectActiveSlotKnowledge(repoRoot, { slotId: paths.slotId, force: true, nowMs });
  const prev = readPatrolState(paths.patrolReportPath);
  const nextPatrolState = {
    schema: PATROL_SCHEMA,
    lastAutoRunAt: nowMs,
    lastBrainNudgeAt: Number(prev.lastBrainNudgeAt) || 0,
    stats: repair.stats,
    errorCount: report.errorCount,
    warnCount: report.warnCount,
    openUnresolvedCount: report.summary.openUnresolvedCount,
  };
  try {
    writePatrolStateAtomic(paths.patrolReportPath, nextPatrolState);
  } catch {
    // best effort state file
  }
  return { ok: true, slotId: paths.slotId, repair, report };
}

/**
 * Generates a short idle brain self-curation nudge (<=220 chars) with cooldown.
 * Returns '' when clean or still inside cooldown window.
 */
export function consumeIdleKnowledgeCurationHint(repoRoot, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const nowMs = Number(opts.nowMs) || Date.now();
  const cooldownMs = Math.max(60_000, Number(opts.cooldownMs) || DEFAULT_NUDGE_COOLDOWN_MS);
  const report = inspectActiveSlotKnowledge(repoRoot, { slotId: paths.slotId, nowMs });
  const issueCount = report.errorCount + report.warnCount;
  const openUnresolved = report.summary.openUnresolvedCount;
  if (issueCount === 0 && openUnresolved === 0) return '';

  const prev = readPatrolState(paths.patrolReportPath);
  const lastNudge = Number(prev.lastBrainNudgeAt) || 0;
  if (lastNudge > 0 && nowMs - lastNudge < cooldownMs) return '';

  try {
    writePatrolStateAtomic(paths.patrolReportPath, {
      ...prev,
      schema: PATROL_SCHEMA,
      lastBrainNudgeAt: nowMs,
      errorCount: report.errorCount,
      warnCount: report.warnCount,
      openUnresolvedCount: openUnresolved,
    });
  } catch {
    // non-fatal
  }

  return `[空闲知识库自检] 当前槽位有 ${issueCount} 条巡检待处理项、${openUnresolved} 条待解梗词。空闲时可通过 qq_tool_call 调用 qq_knowledge_patrol 查看并用 qq_knowledge_curate 修正（拿不准的留给主人，勿编造来源）。`;
}

/**
 * Guardrailed self-curation entry for the mounted entity (actor='entity') or owner (actor='owner').
 * Enforces anti-hijack, no owner:manual spoofing, owner-entry lock, and hourly edit cap.
 */
export function curateSlotKnowledge(repoRoot, payload = {}, opts = {}) {
  const paths = resolveSlotKnowledgePaths(repoRoot, opts);
  const actor = opts.actor === 'owner' ? 'owner' : 'entity';
  const nowMs = Number(opts.nowMs) || Date.now();
  const maxEntityEditsPerHour = Math.max(1, Number(opts.maxEntityEditsPerHour) || DEFAULT_MAX_ENTITY_EDITS_PER_HOUR);
  const action = cleanLine(payload.action || '', 40).toLowerCase();

  if (actor === 'entity') {
    const recentEdits = readAuditLinesRaw(paths.auditPath)
      .filter((l) => l.actor === 'entity' && nowMs - (Number(l.at) || 0) < 3600_000)
      .length;
    if (recentEdits >= maxEntityEditsPerHour) {
      return { ok: false, error: 'curation_rate_limited', slotId: paths.slotId };
    }
  }

  const allText = [
    payload.term,
    payload.meaning,
    payload.usage,
    payload.avoid,
    payload.note,
    ...(Array.isArray(payload.aliases) ? payload.aliases : []),
    ...(Array.isArray(payload.sources) ? payload.sources : []),
  ].join(' ');
  if (hasHijackPayload(allText)) {
    return { ok: false, error: 'hijack_payload_blocked', slotId: paths.slotId };
  }

  if (actor === 'entity' && hasOwnerManualInList(payload.sources)) {
    return { ok: false, error: 'cannot_spoof_owner_source', slotId: paths.slotId };
  }

  if (action === 'auto_repair') {
    return autoRepairSlotKnowledge(repoRoot, { slotId: paths.slotId, actor, nowMs });
  }

  if (action === 'dismiss_unresolved' || action === 'annotate_unresolved') {
    const targetId = cleanLine(payload.unresolvedId || payload.id || '', 64);
    if (!targetId) return { ok: false, error: 'invalid_id', slotId: paths.slotId };
    if (action === 'dismiss_unresolved') {
      const r = dismissUnresolvedMeme(paths.unresolvedPath, targetId, { note: payload.note || '' });
      if (!r.ok) return { ...r, slotId: paths.slotId };
      appendKnowledgeAudit(paths.auditPath, { at: nowMs, actor, action, entryId: targetId, term: r.item.term, detail: payload.note || '忽略待解梗' });
      invalidateKnowledgeCache(repoRoot, paths.slotId);
      return { ok: true, slotId: paths.slotId, item: r.item };
    }
    const data = loadUnresolvedMemes(paths.unresolvedPath);
    const item = data.items.find((it) => it.id === targetId);
    if (!item) return { ok: false, error: 'unresolved_not_found', slotId: paths.slotId };
    item.note = cleanLine(payload.note || item.note, 200);
    item.lastSeenAt = nowMs;
    saveUnresolvedMemesAtomic(paths.unresolvedPath, data);
    appendKnowledgeAudit(paths.auditPath, { at: nowMs, actor, action, entryId: targetId, term: item.term, detail: item.note || '批注待解梗' });
    invalidateKnowledgeCache(repoRoot, paths.slotId);
    return { ok: true, slotId: paths.slotId, item };
  }

  if (action === 'resolve_unresolved') {
    const unresolvedId = cleanLine(payload.unresolvedId || payload.id || '', 64);
    const term = cleanLine(payload.term || '', 80);
    const meaning = cleanLine(payload.meaning || '', 500);
    const status = KNOWLEDGE_STATUS.includes(payload.status) ? payload.status : 'candidate';
    const kind = normalizeKind(payload.kind || 'meme');
    const sources = cleanList(payload.sources, 8, 240);
    if (!unresolvedId || !term) return { ok: false, error: 'invalid_term_or_id', slotId: paths.slotId };
    if (isMeaningEmptyOrCircular(term, meaning)) return { ok: false, error: 'circular_or_empty_meaning', slotId: paths.slotId };
    if (kind === 'meme' && status === 'verified' && sources.length === 0) {
      return { ok: false, error: 'verified_meme_requires_source', slotId: paths.slotId };
    }
    return upsertActiveSlotKnowledge(repoRoot, {
      term,
      kind,
      scope: payload.scope || 'global',
      status,
      meaning,
      usage: payload.usage || '',
      avoid: payload.avoid || '',
      aliases: cleanList(payload.aliases, 12, 60),
      sources,
    }, {
      slotId: paths.slotId,
      actor,
      nowMs,
      resolveUnresolvedId: unresolvedId,
      resolveNote: payload.note || (actor === 'entity' ? '本体自检补全' : '主人核销'),
      verifiedSourceRequired: true,
    });
  }

  if (action === 'fix_entry') {
    const storeRes = fs.existsSync(paths.knowledgePath)
      ? loadKnowledgeStoreStrict(paths.knowledgePath)
      : { ok: true, store: createEmptyStore() };
    if (!storeRes.ok) return { ok: false, error: storeRes.error, slotId: paths.slotId };
    const store = storeRes.store;
    const targetId = cleanLine(payload.entryId || payload.id || '', 64);
    const scope = SAFE_SCOPE_RE.test(String(payload.scope || '').trim()) ? String(payload.scope).trim() : '';
    const term = cleanLine(payload.term || '', 80);
    const idx = store.entries.findIndex((e) => (
      (targetId && e.id === targetId)
      || (!targetId && term && e.term.toLowerCase() === term.toLowerCase() && (!scope || e.scope === scope))
    ));
    if (idx < 0) return { ok: false, error: 'entry_not_found', slotId: paths.slotId };
    const existing = store.entries[idx];
    if (actor === 'entity' && hasOwnerManualSource(existing)) {
      return { ok: false, error: 'owner_locked_entry', slotId: paths.slotId };
    }
    const nextStatus = KNOWLEDGE_STATUS.includes(payload.status) ? payload.status : existing.status;
    const nextMeaning = payload.meaning !== undefined ? cleanLine(payload.meaning, 500) : existing.meaning;
    const nextScope = scope || existing.scope;
    const nextSources = payload.sources !== undefined
      ? cleanList([...(existing.sources || []), ...(Array.isArray(payload.sources) ? payload.sources : [payload.sources])], 8, 240)
      : existing.sources;
    if (nextStatus !== 'rejected' && isMeaningEmptyOrCircular(existing.term, nextMeaning)) {
      return { ok: false, error: 'circular_or_empty_meaning', slotId: paths.slotId };
    }
    if (existing.kind === 'meme' && nextStatus === 'verified' && (!Array.isArray(nextSources) || nextSources.length === 0)) {
      return { ok: false, error: 'verified_meme_requires_source', slotId: paths.slotId };
    }
    const updated = {
      ...existing,
      scope: nextScope,
      status: nextStatus,
      meaning: nextMeaning,
      usage: payload.usage !== undefined ? cleanLine(payload.usage, 400) : existing.usage,
      avoid: payload.avoid !== undefined ? cleanLine(payload.avoid, 240) : existing.avoid,
      aliases: payload.aliases !== undefined ? cleanList(payload.aliases, 12, 60) : existing.aliases,
      sources: nextSources,
      updatedAt: nowMs,
    };
    store.entries[idx] = updated;
    store.updatedAt = nowMs;
    saveKnowledgeStoreAtomic(paths.knowledgePath, store);
    appendKnowledgeAudit(paths.auditPath, {
      at: nowMs,
      actor,
      action: 'fix_entry',
      entryId: updated.id,
      term: updated.term,
      detail: payload.note || `status=${updated.status} scope=${updated.scope}`,
    });
    invalidateKnowledgeCache(repoRoot, paths.slotId);
    return { ok: true, slotId: paths.slotId, entry: updated };
  }

  if (action === 'merge_duplicate') {
    const targetEntryId = cleanLine(payload.targetEntryId || '', 64);
    const sourceEntryId = cleanLine(payload.sourceEntryId || '', 64);
    if (!targetEntryId || !sourceEntryId || targetEntryId === sourceEntryId) {
      return { ok: false, error: 'invalid_merge_ids', slotId: paths.slotId };
    }
    const storeRes = fs.existsSync(paths.knowledgePath)
      ? loadKnowledgeStoreStrict(paths.knowledgePath)
      : { ok: true, store: createEmptyStore() };
    if (!storeRes.ok) return { ok: false, error: storeRes.error, slotId: paths.slotId };
    const store = storeRes.store;
    const tIdx = store.entries.findIndex((e) => e.id === targetEntryId);
    const sIdx = store.entries.findIndex((e) => e.id === sourceEntryId);
    if (tIdx < 0 || sIdx < 0) return { ok: false, error: 'entry_not_found', slotId: paths.slotId };
    const target = store.entries[tIdx];
    const source = store.entries[sIdx];
    if (target.scope !== source.scope) return { ok: false, error: 'scope_mismatch', slotId: paths.slotId };
    if (actor === 'entity' && hasOwnerManualSource(source)) {
      return { ok: false, error: 'owner_locked_entry', slotId: paths.slotId };
    }
    const merged = mergeTwoEntries(target, source, nowMs);
    store.entries[tIdx] = merged;
    store.entries.splice(sIdx, 1);
    store.updatedAt = nowMs;
    saveKnowledgeStoreAtomic(paths.knowledgePath, store);
    appendKnowledgeAudit(paths.auditPath, {
      at: nowMs,
      actor,
      action: 'merge_duplicate',
      entryId: merged.id,
      term: merged.term,
      detail: payload.note || `合并 ${sourceEntryId} -> ${targetEntryId}`,
    });
    invalidateKnowledgeCache(repoRoot, paths.slotId);
    return { ok: true, slotId: paths.slotId, entry: merged, removedId: sourceEntryId };
  }

  return { ok: false, error: `unknown_curate_action:${action || 'empty'}`, slotId: paths.slotId };
}
