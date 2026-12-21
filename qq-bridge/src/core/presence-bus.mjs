/**
 * W96 presence / cross-room / group policy 纯函数总线。
 *
 * 约束：本模块零 I/O、无副作用、无外部依赖；调用方负责持久化。
 * 所有入口都先做结构清洗，坏数据只会被降级或忽略，不会抛异常。
 */

const PRESENCE_SCOPES = ['group', 'private', 'console'];
const DIGEST_MODES = new Set(['full', 'owner_only', 'off']);
const GROUP_RE = /^group:[^\s]+$/;
const GROUP_KEY_RE = /^group:\d+$/;
const MAX_RING = 40;
const MAX_RING_PER_ROOM = 20;
const MAX_NOTES = 10;

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function atLeastZero(value, fallback = 0) {
  const n = finiteNumber(value);
  return n == null ? fallback : Math.max(0, n);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function textLine(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanEventText(value, max = 80) {
  let text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\[(?:图片|QQ表情|表情|动画表情|视频|语音|文件|音乐)\]/g, ' ')
    .replace(/\b\d{5,12}\b/g, '[QQ号]')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > max) text = `${text.slice(0, max - 1)}…`;
  return text;
}

function senderOf(event) {
  if (event.kind === 'out') return '我';
  if (event.isOwner === true) return '主人';
  const label = cleanEventText(event.senderLabel, 12);
  return label || '群友';
}

function normalizeEntry(raw, fallbackSeq) {
  if (!raw || typeof raw !== 'object') return null;
  const room = typeof raw.room === 'string' ? raw.room : '';
  if (!GROUP_RE.test(room)) return null;
  return {
    seq: Math.max(1, Math.floor(atLeastZero(raw.seq, fallbackSeq))),
    at: atLeastZero(raw.at, 0),
    room,
    kind: textLine(raw.kind, 24) || 'message',
    isOwner: raw.isOwner === true,
    atSelf: raw.atSelf === true,
    nameCall: raw.nameCall === true,
    text: cleanEventText(raw.text, 80),
    senderLabel: senderOf(raw)
  };
}

function isImportant(entry) {
  return entry.isOwner === true || entry.atSelf === true || entry.nameCall === true;
}

function dropOldest(entries, predicate) {
  let idx = -1;
  let best = null;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (predicate && !predicate(entry)) continue;
    if (!best || entry.at < best.at || (entry.at === best.at && entry.seq < best.seq)) {
      best = entry;
      idx = i;
    }
  }
  if (idx >= 0) entries.splice(idx, 1);
}

function trimEntries(entries) {
  entries.sort((a, b) => a.seq - b.seq);
  // 单群先压到 20：优先淘汰最不重要的旧条目。
  const roomCounts = new Map();
  for (const entry of entries) roomCounts.set(entry.room, (roomCounts.get(entry.room) || 0) + 1);
  for (const [room, count] of roomCounts) {
    let excess = count - MAX_RING_PER_ROOM;
    while (excess > 0) {
      const before = entries.length;
      dropOldest(entries, (entry) => entry.room === room && !isImportant(entry));
      if (entries.length === before) dropOldest(entries, (entry) => entry.room === room);
      excess -= 1;
    }
  }
  // 总量 40：重要条目最后才淘汰。
  while (entries.length > MAX_RING) {
    const before = entries.length;
    dropOldest(entries, (entry) => !isImportant(entry));
    if (entries.length === before) dropOldest(entries, null);
  }
}

export function createOwnerPresence() {
  return {
    version: 1,
    lastAt: 0,
    lastKey: '',
    lastScope: '',
    byScope: {
      group: { at: 0, key: '' },
      private: { at: 0, key: '' },
      console: { at: 0, key: '' }
    }
  };
}

export function sanitizeOwnerPresence(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const byScope = {};
  let latest = null;
  for (const scope of PRESENCE_SCOPES) {
    const row = src.byScope && typeof src.byScope === 'object' ? src.byScope[scope] : null;
    const at = atLeastZero(row && row.at, 0);
    const key = textLine(row && row.key, 120);
    byScope[scope] = { at, key };
    if (at > 0 && (!latest || at > latest.at)) latest = { scope, at, key };
  }
  const lastAt = atLeastZero(src.lastAt, latest ? latest.at : 0);
  const lastKey = typeof src.lastKey === 'string'
    ? (textLine(src.lastKey, 120) || (latest ? latest.key : ''))
    : (latest ? latest.key : '');
  const lastScope = PRESENCE_SCOPES.includes(src.lastScope)
    ? src.lastScope
    : (latest ? latest.scope : '');
  return { version: 1, lastAt, lastKey, lastScope, byScope };
}

/** 只记录主人的主动/真实来信；群友、拍一拍、非 group/private/console 一律拒绝。 */
export function recordOwnerPresence(presence, event = {}) {
  const target = presence && typeof presence === 'object' && !Array.isArray(presence)
    ? presence
    : createOwnerPresence();
  const clean = sanitizeOwnerPresence(target);
  target.version = 1;
  target.lastAt = clean.lastAt;
  target.lastKey = clean.lastKey;
  target.lastScope = clean.lastScope;
  target.byScope = clean.byScope;
  if (event.isOwner !== true) return target;
  if (event.kind === 'poke') return target;
  const key = typeof event.key === 'string' ? event.key.trim() : '';
  const split = key.indexOf(':');
  if (split <= 0) return target;
  const scope = key.slice(0, split);
  if (!PRESENCE_SCOPES.includes(scope)) return target;
  const at = atLeastZero(event.at, 0);
  if (at <= 0) return target;
  const prev = target.byScope[scope];
  if (at < prev.at) return target;
  target.byScope[scope] = { at, key };
  if (at >= target.lastAt) {
    target.lastAt = at;
    target.lastKey = key;
    target.lastScope = scope;
  }
  return target;
}

export function computeEffectiveIdleMs({ now, roomLastIncomingAt, ownerPresence } = {}) {
  const n = atLeastZero(now, 0);
  const roomAt = atLeastZero(roomLastIncomingAt, 0);
  const roomIdleMs = Math.max(0, n - roomAt);
  const p = sanitizeOwnerPresence(ownerPresence);
  const ownerIdleMs = p.lastAt > 0 ? Math.max(0, n - p.lastAt) : roomIdleMs;
  return {
    roomIdleMs,
    ownerIdleMs,
    effectiveIdleMs: Math.min(roomIdleMs, ownerIdleMs)
  };
}

export function createCrossRoomRing() {
  return { version: 1, seq: 0, entries: [] };
}

export function sanitizeCrossRoomRing(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const entries = [];
  const input = Array.isArray(src.entries) ? src.entries : [];
  input.forEach((item, index) => {
    const entry = normalizeEntry(item, index + 1);
    if (entry) entries.push(entry);
  });
  trimEntries(entries);
  const seq = Math.max(atLeastZero(src.seq, 0), entries.reduce((m, e) => Math.max(m, e.seq), 0));
  return { version: 1, seq, entries };
}

export function appendCrossRoomEvent(ring, event = {}) {
  const room = typeof event.room === 'string' ? event.room : '';
  if (!room.startsWith('group:')) return { added: false, reason: 'non-group-rejected' };
  const target = ring && typeof ring === 'object' && !Array.isArray(ring) ? ring : createCrossRoomRing();
  const r = sanitizeCrossRoomRing(target);
  const entry = normalizeEntry({ ...event, seq: r.seq + 1 }, r.seq + 1);
  if (!entry || !GROUP_RE.test(entry.room)) return { added: false, reason: 'invalid-group' };
  r.seq += 1;
  entry.seq = r.seq;
  r.entries.push(entry);
  trimEntries(r.entries);
  target.version = 1;
  target.seq = r.seq;
  target.entries = r.entries;
  return { added: true, seq: entry.seq, entry };
}

export function createGroupPolicy() {
  return {
    version: 1,
    moodWeight: 0.25,
    moodGroupDailyCap: 8,
    crossRoomDigestMode: 'full',
    allowCrossRoomSend: true,
    sharedNotes: {},
    updatedAt: 0,
    updatedBy: ''
  };
}

function normalizeSharedNotes(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!GROUP_KEY_RE.test(key) || !value || typeof value !== 'object') continue;
    const text = cleanEventText(value.text, 120);
    if (!text) continue;
    out[key] = { text, updatedAt: atLeastZero(value.updatedAt, 0) };
    if (Object.keys(out).length >= MAX_NOTES) break;
  }
  return out;
}

export function sanitizeGroupPolicy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const weightRaw = finiteNumber(src.moodWeight);
  const capRaw = finiteNumber(src.moodGroupDailyCap);
  const mode = DIGEST_MODES.has(src.crossRoomDigestMode) ? src.crossRoomDigestMode : 'full';
  return {
    version: 1,
    moodWeight: weightRaw == null ? 0.25 : clamp(weightRaw, 0, 1),
    moodGroupDailyCap: capRaw == null ? 8 : Math.floor(clamp(capRaw, 0, 30)),
    crossRoomDigestMode: mode,
    allowCrossRoomSend: src.allowCrossRoomSend === false ? false : true,
    sharedNotes: normalizeSharedNotes(src.sharedNotes),
    updatedAt: atLeastZero(src.updatedAt, 0),
    updatedBy: textLine(src.updatedBy, 80)
  };
}

export function patchGroupPolicy(cur, patch = {}, { by = '', at = 0 } = {}) {
  const current = sanitizeGroupPolicy(cur);
  const src = patch && typeof patch === 'object' ? patch : {};
  const next = { ...current, sharedNotes: { ...current.sharedNotes } };

  if (Object.prototype.hasOwnProperty.call(src, 'moodWeight')) {
    const n = finiteNumber(src.moodWeight);
    if (n != null) next.moodWeight = clamp(n, 0, 1);
  }
  if (Object.prototype.hasOwnProperty.call(src, 'moodGroupDailyCap')) {
    const n = finiteNumber(src.moodGroupDailyCap);
    if (n != null) next.moodGroupDailyCap = Math.floor(clamp(n, 0, 30));
  }
  if (Object.prototype.hasOwnProperty.call(src, 'crossRoomDigestMode')) {
    if (DIGEST_MODES.has(src.crossRoomDigestMode)) next.crossRoomDigestMode = src.crossRoomDigestMode;
  }
  if (Object.prototype.hasOwnProperty.call(src, 'allowCrossRoomSend')) {
    if (typeof src.allowCrossRoomSend === 'boolean') next.allowCrossRoomSend = src.allowCrossRoomSend;
  }
  if (src.sharedNotes && typeof src.sharedNotes === 'object' && !Array.isArray(src.sharedNotes)) {
    for (const [key, value] of Object.entries(src.sharedNotes)) {
      if (!GROUP_KEY_RE.test(key)) continue;
      if (value == null || value === '') {
        delete next.sharedNotes[key];
        continue;
      }
      const text = cleanEventText(typeof value === 'object' ? value.text : value, 120);
      if (!text) {
        delete next.sharedNotes[key];
        continue;
      }
      if (!next.sharedNotes[key] && Object.keys(next.sharedNotes).length >= MAX_NOTES) continue;
      next.sharedNotes[key] = {
        text,
        updatedAt: atLeastZero(value && typeof value === 'object' ? value.updatedAt : at, at)
      };
    }
  }
  next.updatedAt = atLeastZero(at, current.updatedAt);
  next.updatedBy = textLine(by, 80);
  return next;
}

/**
 * 按主会话设定的权重缩放一次群侧心情增量。
 * 不足 0.5 的缩放视为无意义；有效值保留一位小数，并在当日额度内夹紧。
 */
export function scaleGroupMoodDelta({ delta, policy, todayUsedAbs = 0 } = {}) {
  const p = sanitizeGroupPolicy(policy);
  const used = atLeastZero(todayUsedAbs, 0);
  const cap = p.moodGroupDailyCap;
  const remainingBefore = Math.max(0, cap - used);
  const d = finiteNumber(delta);
  if (d == null || d === 0) {
    return { allowed: true, appliedDelta: 0, remainingCap: remainingBefore, reason: 'no-delta' };
  }
  if (p.moodWeight <= 0) {
    return { allowed: false, appliedDelta: 0, remainingCap: remainingBefore, reason: 'mood-disabled' };
  }
  if (remainingBefore <= 0) {
    return { allowed: false, appliedDelta: 0, remainingCap: 0, reason: 'daily-cap' };
  }
  const scaled = d * p.moodWeight;
  if (Math.abs(scaled) < 0.5) {
    return { allowed: false, appliedDelta: 0, remainingCap: remainingBefore, reason: 'below-min' };
  }
  let applied = Math.round(scaled * 10) / 10;
  if (applied === 0) applied = Math.sign(scaled);
  if (Math.abs(applied) > remainingBefore) applied = Math.sign(applied) * remainingBefore;
  const remainingAfter = Math.max(0, remainingBefore - Math.abs(applied));
  return { allowed: applied !== 0, appliedDelta: applied, remainingCap: remainingAfter, reason: 'ok' };
}

// ── W171-A：工作记忆环形缓冲（零 I/O，独立于跨房 ring，不改动上面任何既有函数） ──────────
const WM_MAX_EVENTS = 40;
const WM_DEDUPE_MS = 30 * 1000;
const WM_TTL_MS = 4 * 3600 * 1000;
const WM_KINDS = new Set(['in', 'out', 'finish', 'patrol', 'reflect']);
const WM_VISIBILITIES = new Set(['owner_private', 'public_group', 'public_activity']);
const WM_MASTER_LIMIT = 10;
const WM_ROOM_LIMIT = 5;
const WM_MASTER_MAX_CHARS = 450;
const WM_ROOM_MAX_CHARS = 300;
// W172-A：感知挡位 —— 同一个环，按挡位决定「记不记、多久算重复」。
const WM_GEARS = new Set(['sleep', 'ambient', 'active']);
const WM_DEDUPE_MS_BY_GEAR = { sleep: 30 * 1000, ambient: 30 * 1000, active: 10 * 1000 };
const WM_TELEMETRY_PREVIEW = 60;

/** 剔除 trigger_id 字面量：runtime 的 currentTurnOrigin 会按它溯源，工作记忆里绝不能带。 */
function stripTriggerId(value) {
  return String(value ?? '')
    .replace(/trigger[_-]?id\s*[:=]\s*\S*/gi, ' ')
    .replace(/trigger[_-]?id/gi, ' ');
}

/** 工作记忆单行摘要：去控制字符 / 媒体占位 / QQ 号 → 脱敏，再剔 trigger_id，最后裁长。 */
function cleanWorkingMemoryText(value, max = 120) {
  const text = stripTriggerId(
    String(value ?? '')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\[(?:图片|QQ表情|表情|动画表情|视频|语音|文件|音乐)\]/g, ' ')
      .replace(/\b\d{5,12}\b/g, '[QQ号]'),
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > max) return `${text.slice(0, max - 1)}…`;
  return text;
}

function defaultWorkingMemoryVisibility(room) {
  if (room.startsWith('group:')) return 'public_group';
  // private:* / console:* / system:* 及未知房间一律主人私有。
  return 'owner_private';
}

function resolveWorkingMemoryVisibility(room, explicit) {
  if (explicit === 'owner_private') return 'owner_private';
  // 群聊里显式标 public_group 才认；私聊/内部房间不允许升格到群可见（防主人私聊外泄）。
  if (explicit === 'public_group') return room.startsWith('group:') ? 'public_group' : 'owner_private';
  if (explicit === 'public_activity') return 'public_activity';
  return defaultWorkingMemoryVisibility(room);
}

function normalizeWorkingMemoryEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const room = typeof raw.room === 'string' ? textLine(stripTriggerId(raw.room), 120) : '';
  if (!room) return null;
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!WM_KINDS.has(kind)) return null;
  const summary = cleanWorkingMemoryText(raw.summary, 120);
  if (!summary) return null;
  const actor = cleanWorkingMemoryText(raw.actor, 24);
  const at = atLeastZero(raw.at, 0);
  const visibility = WM_VISIBILITIES.has(raw.visibility)
    ? resolveWorkingMemoryVisibility(room, raw.visibility)
    : resolveWorkingMemoryVisibility(room, '');
  return { room, kind, actor, summary, at, visibility };
}

function trimWorkingMemoryEvents(events) {
  events.sort((a, b) => a.at - b.at);
  if (events.length > WM_MAX_EVENTS) events.splice(0, events.length - WM_MAX_EVENTS);
}

/** 挡位归一：非法值一律回落到 fallback（默认 ambient），绝不因脏输入抛。 */
function normalizeWorkingMemoryGear(value, fallback = 'ambient') {
  const gear = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return WM_GEARS.has(gear) ? gear : fallback;
}

/** 遥测计数器挂在环对象上，用不可枚举属性：既不影响既有 deepEqual / JSON 形状，也能跨 sanitize 读到。 */
function readWorkingMemoryCounter(ring, key) {
  const value = Number(ring?.[key]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function writeWorkingMemoryCounter(ring, key, value) {
  if (!ring || typeof ring !== 'object') return;
  try {
    Object.defineProperty(ring, key, {
      value,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  } catch {
    ring[key] = value;
  }
}

function bumpWorkingMemoryCounter(ring, key, delta = 1) {
  writeWorkingMemoryCounter(ring, key, readWorkingMemoryCounter(ring, key) + Math.max(0, Number(delta) || 0));
}

/**
 * sleep 挡位的关键事件白名单：私聊来信、@VIVIAN（含薇安）、巡检与复盘。
 * 普通群聊一律跳过 —— 睡着时只留「有人在叫我」和「系统自己干完的事」。
 */
function isSleepGearEligible(event) {
  if (event.room.startsWith('private:')) return true;
  if (event.room.startsWith('system:')) return true;
  if (event.kind === 'patrol' || event.kind === 'reflect') return true;
  return /@\s*(?:vivian|薇安)/i.test(event.summary) || /@\s*(?:vivian|薇安)/i.test(event.actor);
}

export function createWorkingMemoryRing() {
  return { version: 1, events: [] };
}

export function sanitizeWorkingMemoryRing(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const events = [];
  const input = Array.isArray(src.events) ? src.events : [];
  for (const item of input) {
    const event = normalizeWorkingMemoryEvent(item);
    if (event) events.push(event);
  }
  trimWorkingMemoryEvents(events);
  const state = { version: 1, events };
  // W172-A：反序列化时若带遥测计数（面板重启续算），按不可枚举属性接回来。
  for (const key of ['writesTotal', 'dedupDropped', 'gearSkipped']) {
    const value = readWorkingMemoryCounter(src, key);
    if (value > 0) writeWorkingMemoryCounter(state, key, value);
  }
  return state;
}

export function appendWorkingMemoryEvent(ring, event = {}, opts = {}) {
  const clean = normalizeWorkingMemoryEvent(event);
  if (!clean) return { added: false, reason: 'invalid-event' };
  const target = ring && typeof ring === 'object' && !Array.isArray(ring) ? ring : createWorkingMemoryRing();
  // W172-A：挡位。不传 opts 时按 ambient（= W171 原语义，30s 去重、全量写点），保证向后兼容。
  const gear = normalizeWorkingMemoryGear(opts?.gear, 'ambient');
  if (gear === 'sleep' && !isSleepGearEligible(clean)) {
    bumpWorkingMemoryCounter(target, 'gearSkipped');
    return { added: false, reason: 'gear-sleep-skip', gear };
  }
  const state = sanitizeWorkingMemoryRing(target);
  const events = state.events;
  // writesTotal：进入去重判断的写入次数（被挡位过滤掉的、非法事件都不算）。
  bumpWorkingMemoryCounter(target, 'writesTotal');
  const dedupeMs = WM_DEDUPE_MS_BY_GEAR[gear] ?? WM_DEDUPE_MS;
  const dup = events.find((e) => e.room === clean.room
    && e.kind === clean.kind
    && e.actor === clean.actor
    && e.summary === clean.summary
    && Math.abs(clean.at - e.at) <= dedupeMs);
  if (dup) {
    bumpWorkingMemoryCounter(target, 'dedupDropped');
    target.version = 1;
    target.events = events;
    return { added: false, reason: 'duplicate', entry: dup, gear };
  }
  const at = clean.at > 0 ? clean.at : (events.length ? events[events.length - 1].at : 0);
  const entry = { ...clean, at };
  events.push(entry);
  trimWorkingMemoryEvents(events);
  target.version = 1;
  target.events = events;
  return { added: true, entry, gear };
}

function isFreshWorkingMemoryEvent(event, now) {
  if (!(event.at > 0)) return false;
  const age = now - event.at;
  return age <= WM_TTL_MS && age >= -60 * 1000;
}

function hhmm(at) {
  const d = new Date(at);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderWorkingMemoryLine(event) {
  const actor = event.actor ? ` ${event.actor}` : '';
  return `- [${hhmm(event.at)}] ${event.room}${actor}：${event.summary}`;
}

function fitWorkingMemoryLines(lines, maxChars) {
  const limit = Math.max(40, Math.floor(atLeastZero(maxChars, WM_MASTER_MAX_CHARS)));
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const cost = kept.length ? line.length + 1 : line.length;
    if (used + cost > limit) break;
    kept.push(line);
    used += cost;
  }
  if (!kept.length && lines.length) {
    // 单条就超限：给一条截断版，保证视图不空。
    const first = lines[0];
    kept.push(first.length > limit ? `${first.slice(0, Math.max(1, limit - 1))}…` : first);
  }
  return kept;
}

/**
 * 按查看者范围渲染工作记忆。
 * - master：可看 owner_private + public_group + public_activity，取最新 10 条；
 * - room：硬过滤只留「其他房间的 public_group」，彻底剥离私聊与内部巡逻，最多 5 条。
 */
export function formatWorkingMemoryForScope({
  ring,
  scope = 'room',
  currentRoomKey = '',
  now = Date.now(),
  maxChars,
} = {}) {
  const state = sanitizeWorkingMemoryRing(ring);
  const at = atLeastZero(now, Date.now());
  const roomKey = typeof currentRoomKey === 'string' ? currentRoomKey : '';
  const fresh = state.events.filter((event) => isFreshWorkingMemoryEvent(event, at));
  let selected;
  let defaultChars;
  if (scope === 'master') {
    selected = fresh
      .filter((event) => WM_VISIBILITIES.has(event.visibility))
      .sort((a, b) => b.at - a.at)
      .slice(0, WM_MASTER_LIMIT);
    defaultChars = WM_MASTER_MAX_CHARS;
  } else if (scope === 'room') {
    selected = fresh
      .filter((event) => event.visibility === 'public_group' && event.room !== roomKey)
      .sort((a, b) => b.at - a.at)
      .slice(0, WM_ROOM_LIMIT);
    defaultChars = WM_ROOM_MAX_CHARS;
  } else {
    return { text: '', count: 0 };
  }
  const lines = selected.map(renderWorkingMemoryLine);
  const kept = fitWorkingMemoryLines(lines, maxChars == null ? defaultChars : maxChars);
  return { text: kept.join('\n'), count: kept.length };
}

/**
 * W172-A：脱敏遥测快照（给 :3210 面板看「到底记了多少、丢了多少、最近记了什么」）。
 * recentItems 只给单行脱敏预览（≤60 字），trigger_id 已在归一/sanitize 阶段剔掉。
 */
export function exportWorkingMemoryTelemetry(ring, { maxItems = 8 } = {}) {
  const state = sanitizeWorkingMemoryRing(ring);
  const rawLimit = Number(maxItems);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(WM_MAX_EVENTS, Math.floor(rawLimit)) : 8;
  const recentItems = [...state.events]
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
    .map((event) => ({
      room: event.room,
      kind: event.kind,
      actor: event.actor,
      at: event.at,
      visibility: event.visibility,
      summary: event.summary.length > WM_TELEMETRY_PREVIEW
        ? `${event.summary.slice(0, WM_TELEMETRY_PREVIEW - 1)}…`
        : event.summary,
    }));
  return {
    writesTotal: readWorkingMemoryCounter(ring, 'writesTotal'),
    dedupDropped: readWorkingMemoryCounter(ring, 'dedupDropped'),
    gearSkipped: readWorkingMemoryCounter(ring, 'gearSkipped'),
    ringSize: state.events.length,
    recentItems,
  };
}



