// SPDX-License-Identifier: MIT
// Pure Knowledge Base & Local-Model Meme-Assistance inspector for TARS-CONNECT.
// Implements the RhineLibrary/GreyZoneLibrary-style closed loop:
//   L0: Local verified dictionary footnote injection (zero extra LLM cost)
//   L1: 3-part meme-image breakdown hint from [本地图签参考] / OCR signals
//   L3: Unresolved meme ledger (待解梗本) for owner / external Agent review
//   Patrol: 7 deterministic error/quality checks invocable via UI or `tarsctl kb check --json`
//
// Slot-scoped storage (never overwritten by code upgrades):
//   <repoRoot>/user-data/saves/<slotId>/knowledge.json
//   <repoRoot>/user-data/saves/<slotId>/unresolved-memes.json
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
export const SAFE_SCOPE_RE = /^(?:global|group:\d{1,24}|private:\d{1,24}|console:[A-Za-z0-9._-]{1,40})$/;
const CTRL_RE = /[\u0000-\u001f\u007f]+/g;
const CACHE_TTL_MS = 15_000;
const MAX_FOOTNOTE_CHARS = 320;
const DEFAULT_STALE_CANDIDATE_DAYS = 14;
const DEFAULT_HOT_UNRESOLVED_HITS = 2;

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

function hasHijackPayload(text) {
  const s = String(text ?? '');
  if (!s) return false;
  return KB_HIJACK_PATTERNS.some((re) => re.test(s));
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

export function loadUnresolvedMemes(filePath) {
  try {
    if (!fs.existsSync(filePath)) return createEmptyUnresolvedStore();
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || !Array.isArray(parsed.items)) return createEmptyUnresolvedStore();
    return {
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
          resolvedEntryId: cleanLine(it.resolvedEntryId || '', 64),
          note: cleanLine(it.note || '', 200),
        })),
    };
  } catch {
    return createEmptyUnresolvedStore();
  }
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
  const data = loadUnresolvedMemes(filePath);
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
  const data = loadUnresolvedMemes(filePath);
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
  const data = loadUnresolvedMemes(filePath);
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
  const cached = snapshotCache.get(cacheKey);
  if (!opts.force && ttlMs > 0 && cached && now - cached.loadedAt < ttlMs) {
    return cached;
  }
  const knowledgeExists = fs.existsSync(paths.knowledgePath);
  const store = knowledgeExists ? loadKnowledgeStore(paths.knowledgePath) : createEmptyStore();
  const unresolved = loadUnresolvedMemes(paths.unresolvedPath);
  const snap = {
    slotId: paths.slotId,
    paths,
    store,
    unresolved,
    source: knowledgeExists ? 'slot' : 'empty',
    loadedAt: now,
  };
  snapshotCache.set(cacheKey, snap);
  return snap;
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
  const store = fs.existsSync(paths.knowledgePath)
    ? loadKnowledgeStore(paths.knowledgePath)
    : createEmptyStore();

  let importedFromChatKnowledge = 0;
  let skippedChatKnowledge = 0;
  if (fs.existsSync(paths.legacyKnowledgePath)) {
    const legacy = loadKnowledgeStore(paths.legacyKnowledgePath);
    for (const entry of legacy.entries) {
      const res = upsertKnowledgeEntry(store, entry, { verifiedSourceRequired: true });
      if (res.ok && res.action === 'inserted') importedFromChatKnowledge += 1;
      else if (!res.ok) skippedChatKnowledge += 1;
    }
  }

  let importedFromSlang = 0;
  let skippedSlang = 0;
  if (includeSlang && fs.existsSync(paths.legacySlangPath)) {
    const slangEntries = readLegacySlangArray(paths.legacySlangPath);
    const mig = migrateConfirmedSlangToKnowledge(slangEntries);
    skippedSlang = mig.skipped;
    for (const entry of mig.store.entries) {
      const res = upsertKnowledgeEntry(store, entry, { verifiedSourceRequired: true });
      if (res.ok && res.action === 'inserted') importedFromSlang += 1;
    }
  }

  saveKnowledgeStoreAtomic(paths.knowledgePath, store);
  invalidateKnowledgeCache(repoRoot, paths.slotId);
  return {
    ok: true,
    slotId: paths.slotId,
    knowledgePath: paths.knowledgePath,
    legacyChatKnowledgeFound: fs.existsSync(paths.legacyKnowledgePath),
    legacySlangFound: fs.existsSync(paths.legacySlangPath),
    importedFromChatKnowledge,
    skippedChatKnowledge,
    importedFromSlang,
    skippedSlang,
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
  const store = fs.existsSync(paths.knowledgePath)
    ? loadKnowledgeStore(paths.knowledgePath)
    : createEmptyStore();
  const res = upsertKnowledgeEntry(store, rawEntry, {
    verifiedSourceRequired: opts.verifiedSourceRequired !== false,
  });
  if (!res.ok) return res;
  saveKnowledgeStoreAtomic(paths.knowledgePath, store);
  let resolvedItem = null;
  if (opts.resolveUnresolvedId) {
    const r = resolveUnresolvedMeme(paths.unresolvedPath, opts.resolveUnresolvedId, {
      resolvedEntryId: res.entry.id,
      note: '已录入知识库',
    });
    if (r.ok) resolvedItem = r.item;
  }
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
  const termMap = new Map(); // scope::lower(term) -> entryId[]
  const aliasMap = new Map(); // scope::lower(alias) -> entryId[]
  const primaryTermsByScope = new Map(); // scope::lower(term) -> entryId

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

    // Check 2: hijack_or_injection_payload
    const haystack = [
      term,
      raw.meaning,
      raw.usage,
      raw.avoid,
      ...(Array.isArray(raw.aliases) ? raw.aliases : []),
      ...(Array.isArray(raw.examples) ? raw.examples : []),
    ].join(' ');
    if (hasHijackPayload(haystack)) {
      findings.push({
        rule: 'hijack_or_injection_payload',
        severity: 'error',
        entryId: id,
        term,
        detail: '内容疑似包含提示注入、越狱或人设劫持表述',
      });
    }

    // Check 4: empty_or_circular_meaning
    if (status !== 'rejected' && isMeaningEmptyOrCircular(term, raw.meaning || raw.summary || '')) {
      findings.push({
        rule: 'empty_or_circular_meaning',
        severity: 'error',
        entryId: id,
        term,
        detail: '释义为空、过短或仅重复词条本身',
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

  // Emit Check 5 findings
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

  // Check 7: hot_unresolved_meme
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
    knowledgePath: paths.knowledgePath,
    unresolvedPath: paths.unresolvedPath,
    knowledgeExists: exists,
    schema: KNOWLEDGE_SCHEMA,
  };
}
