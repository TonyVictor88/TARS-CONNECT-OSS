// 聊天专用图书馆知识库（chat-knowledge）
// 设计原则：
// 1. 分区存储：meme（热梗/新名词）、entity（群内角色与指代）、topic（近期话题锚点）
// 2. 房间隔离：scope = 'global' | 'group:<id>' | 'private:<id>'，严格防止跨群/私聊串台
// 3. 读写分离与写门禁：在线查询只读 verified 条目；meme 入库为 verified 必须带来源
// 4. 混合本地检索：精确词/别名 + 前缀/子串 + 中文二元词组/词元余弦相似度，毫秒级返回

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const KNOWLEDGE_SCHEMA = 'chat-knowledge-v1';
export const KNOWLEDGE_KINDS = Object.freeze(['meme', 'entity', 'topic']);
export const KNOWLEDGE_STATUS = Object.freeze(['verified', 'candidate', 'rejected']);

const SAFE_SCOPE_RE = /^(?:global|group:\d{1,24}|private:\d{1,24}|console:[A-Za-z0-9._-]{1,40})$/;

export function normalizeScope(rawScope) {
  const s = String(rawScope ?? '').trim();
  return SAFE_SCOPE_RE.test(s) ? s : 'global';
}

export function normalizeKind(rawKind) {
  const k = String(rawKind ?? '').trim().toLowerCase();
  return KNOWLEDGE_KINDS.includes(k) ? k : 'meme';
}

function cleanText(value, maxLen = 400) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function cleanList(list, maxItems = 12, itemMaxLen = 120) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const item = cleanText(raw, itemMaxLen);
    if (!item || seen.has(item.toLowerCase())) continue;
    seen.add(item.toLowerCase());
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out;
}

function makeId(kind, scope, term) {
  const hash = crypto.createHash('sha1').update(`${kind}|${scope}|${term.toLowerCase()}`).digest('hex').slice(0, 12);
  return `${kind}-${hash}`;
}

export function createEmptyStore() {
  return {
    schema: KNOWLEDGE_SCHEMA,
    updatedAt: Date.now(),
    entries: [],
  };
}

export function normalizeKnowledgeEntry(raw = {}) {
  const kind = normalizeKind(raw.kind);
  const scope = normalizeScope(raw.scope);
  const term = cleanText(raw.term || raw.content || raw.title || '', 80);
  if (!term) return null;
  const meaning = cleanText(raw.meaning || raw.summary || '', 500);
  const status = KNOWLEDGE_STATUS.includes(raw.status) ? raw.status : 'candidate';
  const aliases = cleanList(raw.aliases, 12, 60).filter((a) => a.toLowerCase() !== term.toLowerCase());
  const sources = cleanList(
    Array.isArray(raw.sources) && raw.sources.length ? raw.sources : (raw.source ? [raw.source] : []),
    8,
    240,
  );
  const now = Date.now();
  return {
    id: cleanText(raw.id || makeId(kind, scope, term), 64),
    kind,
    scope,
    term,
    aliases,
    meaning,
    usage: cleanText(raw.usage || '', 400),
    avoid: cleanText(raw.avoid || '', 240),
    examples: cleanList(raw.examples, 4, 160),
    sources,
    status,
    confidence: Math.min(1, Math.max(0, Number.isFinite(Number(raw.confidence)) ? Number(raw.confidence) : 0.85)),
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now,
    lastHitAt: Number(raw.lastHitAt) || 0,
    hitCount: Number(raw.hitCount) || 0,
  };
}

/** 写门禁：入库 verified meme 时必须带来源与释义，防止幻觉污染知识库。 */
export function upsertKnowledgeEntry(store, rawEntry, { verifiedSourceRequired = true, skipExisting = false } = {}) {
  if (!store || typeof store !== 'object') throw new TypeError('store must be an object');
  if (!Array.isArray(store.entries)) store.entries = [];

  const entry = normalizeKnowledgeEntry(rawEntry);
  if (!entry) return { ok: false, error: 'invalid_term' };
  if (!entry.meaning) return { ok: false, error: 'missing_meaning' };
  if (verifiedSourceRequired && entry.kind === 'meme' && entry.status === 'verified' && entry.sources.length === 0) {
    return { ok: false, error: 'verified_meme_requires_source' };
  }

  const idx = store.entries.findIndex((e) => (
    e.id === entry.id || (e.kind === entry.kind && e.scope === entry.scope && e.term.toLowerCase() === entry.term.toLowerCase())
  ));
  if (idx >= 0) {
    const prev = store.entries[idx];
    if (skipExisting) {
      return { ok: true, action: 'skipped_existing', entry: prev };
    }
    const merged = {
      ...prev,
      ...entry,
      id: prev.id,
      aliases: cleanList([...(prev.aliases || []), ...(entry.aliases || [])], 12, 60),
      sources: cleanList([...(prev.sources || []), ...(entry.sources || [])], 8, 240),
      createdAt: prev.createdAt || entry.createdAt,
      updatedAt: Date.now(),
      lastHitAt: Math.max(prev.lastHitAt || 0, entry.lastHitAt || 0),
      hitCount: Math.max(prev.hitCount || 0, entry.hitCount || 0),
    };
    store.entries[idx] = merged;
    store.updatedAt = Date.now();
    return { ok: true, action: 'updated', entry: merged };
  }

  store.entries.push(entry);
  store.updatedAt = Date.now();
  return { ok: true, action: 'inserted', entry };
}

function tokenizeBigrams(text) {
  const clean = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (!clean) return new Map();

  const vec = new Map();
  const add = (tok, weight = 1) => {
    if (!tok) return;
    vec.set(tok, (vec.get(tok) || 0) + weight);
  };

  for (const word of clean.split(/\s+/)) {
    if (!word) continue;
    add(word, 1.5);
    const chars = Array.from(word);
    if (chars.length >= 2) {
      for (let i = 0; i < chars.length - 1; i += 1) {
        add(chars[i] + chars[i + 1], 1);
      }
    }
  }
  return vec;
}

function cosineSimilarity(vecA, vecB) {
  if (!vecA.size || !vecB.size) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, va] of vecA.entries()) {
    normA += va * va;
    const vb = vecB.get(k);
    if (vb) dot += va * vb;
  }
  for (const vb of vecB.values()) normB += vb * vb;
  if (!normA || !normB) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function isScopeVisible(entryScope, roomKey) {
  const s = normalizeScope(entryScope);
  if (s === 'global') return true;
  const rk = String(roomKey ?? '').trim();
  return Boolean(rk) && s === rk;
}

/** 毫秒级纯本地混合检索：房间隔离 + 仅查 verified + 精确/别名/二元词相似度。 */
export function searchChatKnowledge(store, { query = '', roomKey = '', kinds = null, limit = 6 } = {}) {
  const entries = Array.isArray(store?.entries) ? store.entries : [];
  const kindFilter = Array.isArray(kinds) && kinds.length
    ? new Set(kinds.map((k) => normalizeKind(k)))
    : null;
  const q = cleanText(query, 120);
  const qLower = q.toLowerCase();
  const qVec = tokenizeBigrams(q);
  const maxOut = Math.min(20, Math.max(1, Number(limit) || 6));

  const visible = entries.filter((e) => (
    e && e.status === 'verified'
    && isScopeVisible(e.scope, roomKey)
    && (!kindFilter || kindFilter.has(e.kind))
  ));

  if (!qLower) {
    return visible
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, maxOut)
      .map((entry) => ({ entry, score: entry.confidence ?? 0.85, matchType: 'recent' }));
  }

  const scored = [];
  for (const entry of visible) {
    const termLower = String(entry.term || '').toLowerCase();
    const aliasLowers = (entry.aliases || []).map((a) => String(a || '').toLowerCase());
    let score = 0;
    let matchType = 'semantic';

    if (termLower === qLower || aliasLowers.includes(qLower)) {
      score = 1.0;
      matchType = 'exact';
    } else if (termLower.includes(qLower) || qLower.includes(termLower) || aliasLowers.some((a) => a.includes(qLower) || qLower.includes(a))) {
      score = 0.78;
      matchType = 'substring';
    } else {
      const docText = `${entry.term} ${(entry.aliases || []).join(' ')} ${entry.meaning} ${entry.usage || ''}`;
      const sim = cosineSimilarity(qVec, tokenizeBigrams(docText));
      if (sim >= 0.14) {
        score = Math.min(0.75, sim * 1.15);
      }
    }

    if (score > 0) {
      const conf = Number.isFinite(entry.confidence) ? entry.confidence : 0.85;
      const scopeBoost = entry.scope === roomKey ? 0.05 : 0;
      scored.push({
        entry,
        score: Number((score * (0.7 + 0.3 * conf) + scopeBoost).toFixed(4)),
        matchType,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || (b.entry.updatedAt || 0) - (a.entry.updatedAt || 0));
  return scored.slice(0, maxOut);
}

/** 从旧 slang.json 清洗迁移：只保留有释义且有来源的 confirmed 词条，丢弃未确认 candidate。 */
export function migrateConfirmedSlangToKnowledge(slangEntries = []) {
  const store = createEmptyStore();
  let skipped = 0;
  for (const raw of (Array.isArray(slangEntries) ? slangEntries : [])) {
    if (!raw || raw.status !== 'confirmed') {
      skipped += 1;
      continue;
    }
    const term = cleanText(raw.term || raw.content || '', 80);
    const meaning = cleanText(raw.meaning || '', 500);
    if (!term || !meaning) {
      skipped += 1;
      continue;
    }
    const rawSources = Array.isArray(raw.sources) && raw.sources.length
      ? raw.sources
      : (raw.source ? [raw.source] : ['slang-confirmed']);
    const res = upsertKnowledgeEntry(store, {
      kind: 'meme',
      scope: 'global',
      term,
      aliases: Array.isArray(raw.aliases) ? raw.aliases : [],
      meaning,
      usage: raw.usage || '',
      examples: raw.example ? [raw.example] : [],
      sources: rawSources,
      status: 'verified',
      confidence: 0.9,
      createdAt: raw.createdAt ? Date.parse(raw.createdAt) || Date.now() : Date.now(),
      updatedAt: raw.updatedAt ? Date.parse(raw.updatedAt) || Date.now() : Date.now(),
    }, { verifiedSourceRequired: true });
    if (!res.ok) skipped += 1;
  }
  return { store, migrated: store.entries.length, skipped };
}

export function loadKnowledgeStoreStrict(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return { ok: true, existed: false, store: createEmptyStore() };
    }
    const rawText = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
      return { ok: false, existed: true, error: 'knowledge_json_corrupt', detail: 'invalid_shape' };
    }
    return {
      ok: true,
      existed: true,
      store: {
        schema: KNOWLEDGE_SCHEMA,
        updatedAt: Number(parsed.updatedAt) || Date.now(),
        entries: parsed.entries.map(normalizeKnowledgeEntry).filter(Boolean),
      },
    };
  } catch (err) {
    return {
      ok: false,
      existed: true,
      error: 'knowledge_json_corrupt',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export function loadKnowledgeStore(filePath) {
  const res = loadKnowledgeStoreStrict(filePath);
  return res.ok ? res.store : createEmptyStore();
}

export function saveKnowledgeStoreAtomic(filePath, store) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

/** 从群成员实时列表同步 entity（人物指代卡），限定当前 group:<群号> 作用域。 */
export function syncGroupMemberEntities(store, groupKey, members = []) {
  const scope = normalizeScope(groupKey);
  if (!scope.startsWith('group:')) return { ok: false, error: 'group_scope_required', synced: 0 };
  let synced = 0;
  for (const m of (Array.isArray(members) ? members : [])) {
    const userId = cleanText(m?.userId ?? m?.user_id ?? '', 32);
    const nickname = cleanText(m?.nickname ?? '', 40);
    const card = cleanText(m?.card ?? '', 40);
    const displayName = card || nickname || userId;
    if (!userId || !displayName) continue;
    const aliases = cleanList([nickname, card, userId], 6, 40).filter((a) => a !== displayName);
    const descParts = [`群成员 QQ ${userId}`];
    if (nickname) descParts.push(`昵称：${nickname}`);
    if (card && card !== nickname) descParts.push(`群名片：${card}`);
    if (m?.role) descParts.push(`身份：${cleanText(m.role, 20)}`);
    const res = upsertKnowledgeEntry(store, {
      id: `entity-${scope}-${userId}`,
      kind: 'entity',
      scope,
      term: displayName,
      aliases,
      meaning: descParts.join(' · '),
      sources: ['qq:group-members'],
      status: 'verified',
      confidence: 0.95,
    }, { verifiedSourceRequired: false });
    if (res.ok) synced += 1;
  }
  return { ok: true, scope, synced };
}

/** 后台异步查证队列：本地未命中时入队，绑定入队槽位/代际防跨槽污染，只查 GengWiki 并自动核实入库。 */
export function createKnowledgeResearchQueue({
  getStore,
  saveStore,
  queryGengWiki,
  captureContext = null,
  cooldownMs = 10 * 60 * 1000,
  onVerified = null,
  onDropped = null,
} = {}) {
  const lastTried = new Map();
  const pending = [];
  const queuedKeys = new Set();
  let draining = false;

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (pending.length > 0) {
        const job = pending.shift();
        queuedKeys.delete(job.dedupeKey);
        try {
          if (typeof queryGengWiki !== 'function') continue;
          const res = await queryGengWiki(job.term);
          if (typeof captureContext === 'function' && job.context) {
            const live = captureContext();
            const slotChanged = Boolean(live && job.context.slotId && live.slotId !== job.context.slotId);
            const genChanged = Boolean(
              live
              && job.context.generation !== undefined
              && live.generation !== undefined
              && String(live.generation) !== String(job.context.generation),
            );
            if (slotChanged || genChanged) {
              if (typeof onDropped === 'function') {
                onDropped({
                  term: job.term,
                  reason: slotChanged ? 'slot_changed' : 'generation_changed',
                  captured: job.context,
                  live,
                });
              }
              continue;
            }
          }
          const store = typeof getStore === 'function' ? getStore(job.context) : null;
          if (!store) continue;
          if (res?.hit && res.meaning) {
            const up = upsertKnowledgeEntry(store, {
              kind: 'meme',
              scope: job.scope || 'global',
              term: job.term,
              meaning: res.meaning,
              usage: res.usage || '',
              examples: Array.isArray(res.example) ? res.example : (res.example ? [res.example] : []),
              sources: Array.isArray(res.sources) && res.sources.length ? res.sources : ['gengwiki'],
              status: 'verified',
              confidence: 0.9,
            }, { verifiedSourceRequired: true, skipExisting: true });
            if (up.ok && up.action === 'skipped_existing') {
              if (typeof onDropped === 'function') {
                onDropped({
                  term: job.term,
                  reason: 'existing_entry_preserved',
                  existingId: up.entry?.id || null,
                  existingSources: Array.isArray(up.entry?.sources) ? up.entry.sources : [],
                  captured: job.context,
                });
              }
            } else if (up.ok && typeof saveStore === 'function') {
              saveStore(store, job.context);
              if (typeof onVerified === 'function') onVerified(up.entry, job.context);
            }
          }
        } catch {}
      }
    } finally {
      draining = false;
    }
  }

  function enqueue(rawTerm, meta = {}) {
    const term = cleanText(rawTerm, 40);
    if (!term || term.length < 2) return { queued: false, reason: 'too_short' };
    const captured = meta?.context ?? (typeof captureContext === 'function' ? captureContext() : null);
    const slotTag = captured?.slotId || 'default';
    const scope = cleanText(meta?.scope || 'global', 64) || 'global';
    const dedupeKey = `${slotTag}::${scope}::${term.toLowerCase()}`;
    const now = Date.now();
    const prev = lastTried.get(dedupeKey) || 0;
    if (now - prev < cooldownMs) return { queued: false, reason: 'cooldown' };
    if (queuedKeys.has(dedupeKey) || pending.length >= 32) return { queued: false, reason: 'busy' };
    lastTried.set(dedupeKey, now);
    queuedKeys.add(dedupeKey);
    pending.push({ term, scope, context: captured, dedupeKey });
    queueMicrotask(() => { void drain(); });
    return { queued: true, term, context: captured };
  }

  return { enqueue, size: () => pending.length };
}
