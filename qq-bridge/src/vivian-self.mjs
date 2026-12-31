// VIVIAN 三件套（任务板 / 闹钟 / 笔记本）的本地存储与业务规则模块。
//
// 为什么独立成文件：
//   · bridge.js 已经近 3 万行，三件套的读改写规则放纯模块里好单测、好审计；
//   · 数据全部落在 <sessionCwd>/vivian-self/ 下，与既有 ws/plan/tasks.json 互不干扰；
//   · 桥接只负责挂载 HTTP 路由、闹钟定时器与唤醒通道，不在这里塞业务判断。
//
// 存储不变量：
//   · 一律原子写（同目录 .tmp-<pid>-<ts> → rename）；
//   · 每次覆盖前把旧文件复制成 .bak-YYYYMMDD-HHMM，最多留 5 份；
//   · 顶层带 version 字段；损坏时另存 .corrupt-<ts> 并回退空库，不把空数组写回原文件。
//
// 边界：本模块只操作 vivian-self/ 目录；不读不写 ws/plan/、不碰 memory.db。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const VERSION = 1;
const MAX_BACKUPS = 5;
const MAX_EVENTS = 500;
const MAX_BODY = 4000;
const MAX_TITLE = 200;
const MAX_NOTE = 2000;
const MAX_TAGS = 16;
const MAX_TAG_LEN = 30;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function backupStamp(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function loadJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return clone(fallback);
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return clone(fallback);
    return data;
  } catch (error) {
    if (error?.code === 'ENOENT') return clone(fallback);
    try { fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
    return clone(fallback);
  }
}

function writeAtomic(file, data) {
  ensureDir(path.dirname(file));
  try {
    if (fs.existsSync(file)) {
      const bak = `${file}.bak-${backupStamp()}`;
      fs.copyFileSync(file, bak);
      const dir = path.dirname(file);
      const base = path.basename(file);
      const backups = fs.readdirSync(dir)
        .filter((name) => name.startsWith(`${base}.bak-`))
        .sort();
      while (backups.length > MAX_BACKUPS) {
        fs.unlinkSync(path.join(dir, backups.shift()));
      }
    }
  } catch {}
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function tsId(prefix) {
  return `${prefix}-${crypto.randomBytes(5).toString('hex')}`;
}

/** 清掉控制字符并截断；不做语义改写，内容由她自己决定。 */
function asText(value, max) {
  const s = String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  return s.length > max ? s.slice(0, max) : s;
}

/** 把入参解析成 epoch ms：接受数字（毫秒）或 ISO 8601 字符串；非法返回 null。 */
function parseEpoch(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  const s = String(value).trim();
  if (!s) return null;
  const ms = Number(s);
  if (Number.isFinite(ms)) return Math.round(ms);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/** HH:mm（24 小时）→ 当天/下一次的 epoch ms；非法返回 null。 */
function nextDailyAt(hhmm, now) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm ?? '').trim());
  if (!m) return null;
  const d = new Date(now);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function labelFor(key) {
  const k = String(key ?? '').trim();
  if (!k) return '未知会话';
  const m = /^(private|group):(\S+)$/.exec(k);
  if (!m) return k;
  return m[1] === 'private' ? `私聊·${m[2]}` : `群·${m[2]}`;
}

// ── 隐私作用域（W12）：主人核心域 vs 群聊作用域 ─────────────────────────────
//
// 为什么必须在这里立单一真源：
//   自传 / 日记 / 私人待办只属于主人；群聊里读到的记忆不能回流到别的群，也不能被群友
//   看见。这三件事过去散在调用方（桥、控制台、跨端），各写一份判断 ⇒ 迟早漂移。
//   本段只有两个纯函数（无 IO、无全局状态），桥、TARS-ANYWHERE、单测都调同一份。
//
// 作用域约定（item.scope，缺省按 sourceKey 推导，再缺省 owner_private）：
//   · owner_private —— 主人核心域（自传/日记/私人待办）：只有 private:<owner> 与 console:owner 可见
//   · group:<gid>   —— 某个群自己的记忆：只有该群（以及主人）可见，绝不跨群
//   · public        —— 显式公开：谁都能看
const OWNER_SCOPE = 'owner_private';
const PUBLIC_SCOPE = 'public';
const SCOPED_KEY_RE = /^(private|group|console):(\S+)$/;

function normalizeScopeKey(key) {
  return String(key ?? '').trim();
}

/** 从 options 里收集「哪些身份算主人」；收集不到就返回空数组（调用方按保守口径处理）。 */
function ownerIdsFromOptions(options) {
  const ids = [];
  const push = (value) => {
    const s = String(value ?? '').trim();
    if (s && !ids.includes(s)) ids.push(s);
  };
  if (Array.isArray(options?.ownerIds)) options.ownerIds.forEach(push);
  push(options?.ownerQQ);
  push(options?.ownerId);
  const ownerKey = normalizeScopeKey(options?.ownerKey);
  const m = SCOPED_KEY_RE.exec(ownerKey);
  if (m) push(m[2]);
  push(ownerKey);
  return ids;
}

/**
 * 这个会话 key 是否落在「主人核心域」（可读自传/日记/私人待办）。
 *
 * @param {string} key      会话 key（private:<QQ> / console:owner / group:<群号>）
 * @param {object} options  { ownerKey } 或 { ownerQQ } / { ownerId } / { ownerIds: [] }
 * @returns {boolean}
 */
export function isOwnerPrivateScopeKey(key, options = {}) {
  const k = normalizeScopeKey(key);
  if (!k) return false;
  if (k === 'console:owner') return true;
  const m = SCOPED_KEY_RE.exec(k);
  if (!m || m[1] !== 'private') return false;
  const ids = ownerIdsFromOptions(options);
  // 拿不到主人身份 ⇒ 不认（宁可少给，也不把别人私聊当主人域）
  if (!ids.length) return false;
  return ids.includes(m[2]) || ids.includes(k);
}

/** 单条记录的作用域：显式 scope/visibility 优先，其次按 sourceKey 推导，最后默认主人域。 */
export function resolveSelfItemScope(item) {
  if (!item || typeof item !== 'object') return OWNER_SCOPE;
  const explicit = normalizeScopeKey(item.scope || item.visibility);
  if (explicit) return explicit;
  const src = normalizeScopeKey(item.sourceKey);
  const m = SCOPED_KEY_RE.exec(src);
  if (!m) return OWNER_SCOPE;
  // 私聊 / 控制台写下的内容 = 主人域；群聊写下的 = 该群作用域
  return m[1] === 'group' ? `group:${m[2]}` : OWNER_SCOPE;
}

/**
 * 按会话作用域过滤记录列表（纯函数，返回新数组，不改入参）。
 *
 * 规则：
 *   · 主人核心域（private:<owner> / console:owner）⇒ 全量可见；
 *   · 群会话 ⇒ owner_private 一律不可见；isolation=true（默认）时只给自己这个群 + public；
 *   · 其它 / 空 key ⇒ 空数组（不知道你是谁，就不给看）。
 *
 * @param {string} key
 * @param {Array}  items
 * @param {object} options  { ownerKey|ownerQQ|ownerId|ownerIds, isolation }
 */
export function filterSelfItemsForKey(key, items, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const k = normalizeScopeKey(key);
  if (!k) return [];
  const isolation = options?.isolation !== false;   // 默认开：与 config 的 groupMemoryIsolation=true 同口径
  if (isOwnerPrivateScopeKey(k, options)) return list.slice();
  const groupMatch = /^group:(\S+)$/.exec(k);
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const scope = resolveSelfItemScope(item);
    if (scope === PUBLIC_SCOPE) { out.push(item); continue; }
    if (scope === OWNER_SCOPE) continue;                 // 群/他人永远看不到主人域
    if (!isolation) { out.push(item); continue; }        // 隔离关闭 = 旧行为（群间共享非主人域）
    if (groupMatch && scope === `group:${groupMatch[1]}`) out.push(item); // 只给自己的群
  }
  return out;
}

function normalizePriority(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return ['high', 'normal', 'low'].includes(v) ? v : 'normal';
}

function normalizeTags(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((t) => asText(t, MAX_TAG_LEN))
    .filter(Boolean)
    .slice(0, MAX_TAGS);
}

const emptyTasks = () => ({ version: VERSION, updatedAt: 0, items: [] });
const emptyAlarms = () => ({ version: VERSION, updatedAt: 0, items: [] });
const emptyNotes = () => ({ version: VERSION, updatedAt: 0, items: [] });

/**
 * 工厂：桥接 main() 里实例化一次，注入配置、日志与唤醒通道。
 *
 * @param {object}   deps
 * @param {string}   deps.wsRoot        工作区根（cfg.sessionCwd），数据落在其下 vivian-self/
 * @param {Function} deps.log           桥接日志函数
 * @param {Function} deps.deliverPrompt 同桥内 deliverPrompt(key, text, {silent:true})
 * @param {string}   deps.fallbackKey   闹钟兜底投递会话（主人私聊 key）
 */
export function createVivianSelf({ wsRoot, log, deliverPrompt, fallbackKey }) {
  const rootDir = () => path.join(path.resolve(wsRoot || path.join(path.resolve('..'), 'ws')), 'vivian-self');
  const tasksFile = () => path.join(rootDir(), 'tasks', 'tasks.json');
  const alarmsFile = () => path.join(rootDir(), 'alarms', 'alarms.json');
  const eventsFile = () => path.join(rootDir(), 'alarms', 'events.jsonl');
  const notesFile = () => path.join(rootDir(), 'notes', 'notes.json');

  // 隐私作用域（W12）：**只有调用方明确传 key 时才过滤**。
  // 不传 = 既有行为（管理端/控制台全量读），这样升级动作对老调用方零影响；
  // 一旦传了 group:*，主人域内容（自传/日记/私人待办）就出不去。
  // fallbackKey 是主人私聊 key（桥注入的兜底投递会话），这里复用为「谁是主人」的判据。
  const privacyOptions = () => ({ ownerKey: fallbackKey });
  function scopedItems(items, key) {
    const k = asText(key, 60);
    if (!k) return items;
    return filterSelfItemsForKey(k, items, privacyOptions());
  }

  // ── 任务板 ──────────────────────────────────────────────────────────────
  function loadTasks() { return loadJson(tasksFile(), emptyTasks()); }
  function saveTasks(data) {
    data.version = VERSION;
    data.updatedAt = Date.now();
    writeAtomic(tasksFile(), data);
  }

  function taskAdd(body) {
    const title = asText(body.title, MAX_TITLE);
    if (!title) return { ok: false, error: 'title 不能为空（任务标题，一句话说清要做什么）' };
    const now = Date.now();
    const item = {
      id: tsId('v-t'),
      title,
      note: asText(body.note, MAX_NOTE),
      priority: normalizePriority(body.priority),
      dueAt: parseEpoch(body.dueAt),
      state: 'todo',
      sourceKey: asText(body.key, 60),
      sourceLabel: labelFor(body.key),
      createdAt: now,
      updatedAt: now,
      doneAt: null
    };
    const data = loadTasks();
    data.items.push(item);
    saveTasks(data);
    return { ok: true, item };
  }

  function taskList(body) {
    const data = loadTasks();
    let items = scopedItems(clone(data.items), body.key);
    const state = asText(body.state, 20);
    if (state) items = items.filter((e) => e.state === state);
    const byDue = (a, b) => {
      if (a.dueAt == null && b.dueAt == null) return b.updatedAt - a.updatedAt;
      if (a.dueAt == null) return 1;
      if (b.dueAt == null) return -1;
      return a.dueAt - b.dueAt;
    };
    items.sort((a, b) => {
      if (a.state !== b.state) return a.state === 'todo' ? -1 : 1;
      return byDue(a, b);
    });
    return { ok: true, total: items.length, items };
  }

  function taskUpdate(body) {
    const id = asText(body.id, 40);
    if (!id) return { ok: false, error: 'id 不能为空' };
    const data = loadTasks();
    const item = data.items.find((e) => e.id === id);
    if (!item) return { ok: false, error: `没找到任务 ${id}` };
    if (body.title !== undefined) {
      const title = asText(body.title, MAX_TITLE);
      if (!title) return { ok: false, error: 'title 不能为空' };
      item.title = title;
    }
    if (body.note !== undefined) item.note = asText(body.note, MAX_NOTE);
    if (body.priority !== undefined) item.priority = normalizePriority(body.priority);
    if (body.dueAt !== undefined) item.dueAt = parseEpoch(body.dueAt);
    item.updatedAt = Date.now();
    saveTasks(data);
    return { ok: true, item };
  }

  function taskDone(body) {
    const id = asText(body.id, 40);
    if (!id) return { ok: false, error: 'id 不能为空' };
    const data = loadTasks();
    const item = data.items.find((e) => e.id === id);
    if (!item) return { ok: false, error: `没找到任务 ${id}` };
    item.state = 'done';
    item.doneAt = Date.now();
    item.updatedAt = item.doneAt;
    saveTasks(data);
    return { ok: true, item };
  }

  function taskToday(body = {}) {
    const data = loadTasks();
    const now = new Date();
    const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).getTime();
    const items = scopedItems(clone(data.items), body?.key).filter((e) => e.state === 'todo'
      && (e.dueAt == null || e.dueAt <= endOfToday))
      .sort((a, b) => {
        if (a.dueAt == null && b.dueAt == null) return b.updatedAt - a.updatedAt;
        if (a.dueAt == null) return 1;
        if (b.dueAt == null) return -1;
        return a.dueAt - b.dueAt;
      });
    return { ok: true, today: true, total: items.length, items };
  }

  // ── 闹钟 ────────────────────────────────────────────────────────────────
  function loadAlarms() { return loadJson(alarmsFile(), emptyAlarms()); }
  function saveAlarms(data) {
    data.version = VERSION;
    data.updatedAt = Date.now();
    writeAtomic(alarmsFile(), data);
  }

  function alarmAdd(body) {
    const title = asText(body.title, MAX_TITLE);
    if (!title) return { ok: false, error: 'title 不能为空（闹钟要提醒的事）' };
    const repeat = body.repeat === 'daily' ? 'daily' : 'once';
    const now = Date.now();
    let fireAt;
    if (repeat === 'daily') {
      fireAt = nextDailyAt(body.time, now);
      if (fireAt == null) return { ok: false, error: 'daily 闹钟需要 time 字段，格式 HH:mm（24 小时制，例如 15:10）' };
    } else {
      fireAt = parseEpoch(body.fireAt);
      if (fireAt == null) return { ok: false, error: 'once 闹钟需要 fireAt 字段（绝对时间点：ISO 8601 或 epoch 毫秒）' };
      if (fireAt <= now + 30_000) return { ok: false, error: 'fireAt 不能早于现在（至少留 30 秒）' };
    }
    const item = {
      id: tsId('v-a'),
      title,
      repeat,
      time: repeat === 'daily' ? asText(body.time, 5) : null,
      fireAt,
      status: 'active',
      sourceKey: asText(body.key, 60),
      sourceLabel: labelFor(body.key),
      createdAt: now,
      updatedAt: now,
      lastFiredAt: null,
      fireCount: 0
    };
    const data = loadAlarms();
    data.items.push(item);
    saveAlarms(data);
    return { ok: true, item };
  }

  function alarmList(body = {}) {
    const data = loadAlarms();
    const items = scopedItems(clone(data.items), body?.key);
    return { ok: true, total: items.length, items };
  }

  function alarmCancel(body) {
    const id = asText(body.id, 40);
    if (!id) return { ok: false, error: 'id 不能为空' };
    const data = loadAlarms();
    const item = data.items.find((e) => e.id === id);
    if (!item) return { ok: false, error: `没找到闹钟 ${id}` };
    item.status = 'canceled';
    item.updatedAt = Date.now();
    saveAlarms(data);
    return { ok: true, item };
  }

  function readEvents() {
    try {
      const raw = fs.readFileSync(eventsFile(), 'utf8');
      return raw.split('\n').filter(Boolean).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      return [];
    }
  }

  function appendEvent(event) {
    const events = readEvents().slice(-(MAX_EVENTS - 1));
    events.push(event);
    ensureDir(path.dirname(eventsFile()));
    const tmp = `${eventsFile()}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    fs.renameSync(tmp, eventsFile());
  }

  async function fireAlarm(item, now) {
    const targetKey = item.sourceKey || fallbackKey || '';
    const text = `【闹钟提醒】${item.title}${item.repeat === 'daily' ? '（每日重复）' : ''}\n这是你自己设的提醒，按你自己的判断处理；需要回复主人或群里时再调发送工具。`;
    let delivered = { ok: false, detail: '未投递' };
    try {
      if (typeof deliverPrompt === 'function' && targetKey) {
        const result = await deliverPrompt(targetKey, text, { silent: true });
        delivered = { ok: true, detail: result && typeof result === 'object' ? result : { queued: true } };
      } else {
        delivered = { ok: false, detail: '桥内唤醒通道不可用' };
      }
    } catch (error) {
      delivered = { ok: false, detail: error?.message ?? String(error) };
    }
    appendEvent({
      ts: now,
      iso: new Date(now).toISOString(),
      alarmId: item.id,
      title: item.title,
      repeat: item.repeat,
      channel: targetKey ? `deliverPrompt:${targetKey}` : 'none',
      delivered,
      sourceLabel: item.sourceLabel
    });
    if (log) log(`[vivian-self] 闹钟触发 ${item.id}「${item.title}」→ ${targetKey || '无会话'}，投递=${JSON.stringify(delivered)}`);
  }

  /** 定时器每 15 秒跑一次；只触发 status=active 的闹钟。 */
  async function tick() {
    const now = Date.now();
    const data = loadAlarms();
    const fired = [];
    let dirty = false;
    for (const item of data.items) {
      if (item.status !== 'active') continue;
      if (now < item.fireAt) continue;
      await fireAlarm(item, now);
      item.fireCount = (Number(item.fireCount) || 0) + 1;
      item.lastFiredAt = now;
      dirty = true;
      if (item.repeat === 'daily') {
        const next = nextDailyAt(item.time, now + 1000);
        item.fireAt = next == null ? now + 86_400_000 : next;
        item.updatedAt = now;
      } else {
        item.status = 'fired';
        item.updatedAt = now;
      }
      fired.push(item.id);
    }
    if (dirty) saveAlarms(data);
    return fired;
  }

  function events(limit = 50) {
    const list = readEvents();
    const n = Math.max(1, Math.min(500, Number(limit) || 50));
    return { ok: true, total: list.length, events: list.slice(-n).reverse() };
  }

  // ── 笔记本（跨三个会话位共享）────────────────────────────────────────────
  function loadNotes() { return loadJson(notesFile(), emptyNotes()); }
  function saveNotes(data) {
    data.version = VERSION;
    data.updatedAt = Date.now();
    writeAtomic(notesFile(), data);
  }

  function noteAdd(body) {
    const bodyText = asText(body.body, MAX_BODY);
    if (!bodyText) return { ok: false, error: 'body 不能为空（要记下的内容）' };
    const now = Date.now();
    const tags = normalizeTags(body.tags);
    const title = asText(body.title, MAX_TITLE);
    const sourceKey = asText(body.key, 60);
    const rawFactKey = asText(body.factKey, 64).toLowerCase().replace(/[\s_]+/g, '-');
    const tagFact = tags.map((t) => /^(?:fact|key|slot|topic)[:=](.+)$/i.exec(String(t))).find(Boolean);
    const factKey = rawFactKey || (tagFact ? tagFact[1].trim().toLowerCase().replace(/[\s_]+/g, '-') : '');
    const explicitSupersede = asText(body.supersedeId, 40);
    const item = {
      id: tsId('v-n'),
      ...(title ? { title } : {}),
      body: bodyText,
      tags,
      ...(factKey ? { factKey } : {}),
      sourceKey,
      sourceLabel: labelFor(body.key),
      createdAt: now,
      updatedAt: now
    };
    const data = loadNotes();
    const replaceCue = /(?:改成|改做|换成|改用|搬到|移到|换到|更新为|调整为|切到|改为|不再是|不再用|不再做)/.test(bodyText);
    for (const prev of data.items) {
      if (!prev || prev.pinned === true || prev.supersededBy) continue;
      if (prev.sourceKey !== sourceKey) continue;
      const hitExplicit = explicitSupersede && prev.id === explicitSupersede;
      const hitFactKey = factKey && String(prev.factKey || '').toLowerCase() === factKey && prev.body !== bodyText;
      const hitTitleCue = replaceCue && title && prev.title && String(prev.title).toLowerCase() === title.toLowerCase() && prev.body !== bodyText;
      if (hitExplicit || hitFactKey || hitTitleCue) {
        prev.supersededBy = item.id;
        prev.supersededAt = now;
      }
    }
    data.items.push(item);
    saveNotes(data);
    return { ok: true, item };
  }

  function noteList(body = {}) {
    const data = loadNotes();
    const includeSuperseded = body?.includeSuperseded === true;
    const raw = scopedItems(clone(data.items), body?.key);
    const items = (includeSuperseded ? raw : raw.filter((e) => !e?.supersededBy))
      .sort((a, b) => b.createdAt - a.createdAt);
    return { ok: true, total: items.length, items };
  }

  function noteSearch(body) {
    const q = asText(body.query, 200).toLowerCase();
    const tag = asText(body.tag, MAX_TAG_LEN).toLowerCase();
    const includeSuperseded = body?.includeSuperseded === true;
    const data = loadNotes();
    let items = scopedItems(clone(data.items), body?.key);
    if (!includeSuperseded) items = items.filter((e) => !e?.supersededBy);
    if (tag) items = items.filter((e) => e.tags.some((t) => String(t).toLowerCase() === tag));
    if (q) {
      items = items.filter((e) => e.body.toLowerCase().includes(q)
        || e.tags.some((t) => String(t).toLowerCase().includes(q))
        || e.sourceLabel.toLowerCase().includes(q));
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    return { ok: true, total: items.length, items };
  }

  function noteDelete(body) {
    const id = asText(body.id, 40);
    if (!id) return { ok: false, error: 'id 不能为空' };
    const data = loadNotes();
    const before = data.items.length;
    data.items = data.items.filter((e) => e.id !== id);
    if (data.items.length === before) return { ok: false, error: `没找到笔记 ${id}` };
    saveNotes(data);
    return { ok: true, deleted: id };
  }

  // ── 统一入口 ────────────────────────────────────────────────────────────
  async function handle(body) {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const action = String(b.action ?? '').trim();
    switch (action) {
      case 'task_add': return taskAdd(b);
      case 'task_list': return taskList(b);
      case 'task_update': return taskUpdate(b);
      case 'task_done': return taskDone(b);
      case 'task_today': return taskToday(b);
      case 'alarm_add': return alarmAdd(b);
      case 'alarm_list': return alarmList(b);
      case 'alarm_cancel': return alarmCancel(b);
      case 'note_add': return noteAdd(b);
      case 'note_list': return noteList(b);
      case 'note_search': return noteSearch(b);
      case 'note_delete': return noteDelete(b);
      default: return { ok: false, error: `未知动作：${action || '（空）'}；支持 task_add/task_list/task_update/task_done/task_today、alarm_add/alarm_list/alarm_cancel、note_add/note_list/note_search/note_delete` };
    }
  }

  return { handle, tick, events, readEvents };
}

// ── 每日聚合简报（W-TOOL-WIRE · Wave5 #5）────────────────────────────────
// 纯读函数：一次拿齐「精确当前时间 + 今日待办 + 闹钟倒计时 + 活跃计划 + 最近笔记」，
// 取代 4 次独立查库。plans 由桥侧传入（plan/ 与 vivian-self/ 是分库，避免双份真源）。
const BRIEF_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const BRIEF_PRI_RANK = { high: 0, normal: 1, low: 2 };

export function buildDailyBrief(selfRoot, options = {}) {
  const nowMs = Number.isFinite(Number(options?.nowMs)) ? Number(options.nowMs) : Date.now();
  const planItems = Array.isArray(options?.planItems) ? options.planItems : [];
  const root = path.join(path.resolve(selfRoot || path.join(path.resolve('.'), 'ws')), 'vivian-self');
  // 隐私作用域（W12）：传 key ⇒ 按该会话作用域过滤；不传 ⇒ 既有全量行为（管理端）。
  // 判定复用同一份纯函数（filterSelfItemsForKey），不在这里另写一套。
  const briefKey = String(options?.key ?? '').trim();
  const briefPrivacy = {
    ownerKey: options?.ownerKey, ownerQQ: options?.ownerQQ,
    ownerId: options?.ownerId, ownerIds: options?.ownerIds,
    isolation: options?.isolation
  };
  const forBrief = (list) => (briefKey ? filterSelfItemsForKey(briefKey, list, briefPrivacy) : list);
  const pad2 = (n) => String(n).padStart(2, '0');
  const d = new Date(nowMs);
  const localDate = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const timeHHMM = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  let timezone = '';
  try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { timezone = ''; }
  const now = { iso: d.toISOString(), localDate, weekday: BRIEF_WEEKDAYS[d.getDay()], timeHHMM, timezone };
  const endOfToday = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();

  // 今日待办：未完成 + （没有截止时间或截止不晚于今天 23:59），按截止时间/优先级排。
  const taskData = loadJson(path.join(root, 'tasks', 'tasks.json'), emptyTasks());
  const taskItems = forBrief(Array.isArray(taskData?.items) ? taskData.items : []);
  const todayTasks = taskItems
    .filter((e) => e && e.state === 'todo' && (e.dueAt == null || Number(e.dueAt) <= endOfToday))
    .slice()
    .sort((a, b) => {
      const pa = BRIEF_PRI_RANK[a.priority] ?? 1;
      const pb = BRIEF_PRI_RANK[b.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      if (a.dueAt == null && b.dueAt == null) return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
      if (a.dueAt == null) return 1;
      if (b.dueAt == null) return -1;
      return Number(a.dueAt) - Number(b.dueAt);
    })
    .map((e) => ({ id: e.id, title: e.title, priority: e.priority || 'normal', dueAt: e.dueAt ?? null }));

  // 激活闹钟：按剩余分钟从近到远。
  const alarmData = loadJson(path.join(root, 'alarms', 'alarms.json'), emptyAlarms());
  const alarmItems = forBrief(Array.isArray(alarmData?.items) ? alarmData.items : []);
  const activeAlarms = alarmItems
    .filter((e) => e && e.status === 'active' && Number.isFinite(Number(e.fireAt)))
    .slice()
    .sort((a, b) => Number(a.fireAt) - Number(b.fireAt))
    .map((e) => ({
      id: e.id,
      title: e.title,
      repeat: e.repeat,
      fireAt: Number(e.fireAt),
      remainMin: Math.max(0, Math.ceil((Number(e.fireAt) - nowMs) / 60_000))
    }));

  // 活跃计划：todo 态（计划板无 dueAt，按优先级/创建时间）取最多 5 条摘要。
  const plans = forBrief(planItems)
    .filter((it) => it && it.state !== 'done')
    .slice()
    .sort((a, b) => {
      const pa = BRIEF_PRI_RANK[a.pri] ?? 1;
      const pb = BRIEF_PRI_RANK[b.pri] ?? 1;
      if (pa !== pb) return pa - pb;
      return (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
    })
    .map((it) => ({ id: it.id, title: it.title, state: it.state, pri: it.pri || 'normal' }));
  const planSummary = plans.slice(0, 5);

  // 最近笔记：标题 = 正文首行前 40 字。
  const noteData = loadJson(path.join(root, 'notes', 'notes.json'), emptyNotes());
  const noteItems = forBrief(Array.isArray(noteData?.items) ? noteData.items : []);
  const recentNotes = noteItems
    .slice()
    .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
    .slice(0, 5)
    .map((e) => ({
      id: e.id,
      title: String(e.body || '').split('\n')[0].slice(0, 40),
      tags: Array.isArray(e.tags) ? e.tags : [],
      createdAt: Number(e.createdAt) || 0
    }));

  return {
    ok: true,
    now,
    today: { total: todayTasks.length, items: todayTasks },
    alarms: { activeTotal: activeAlarms.length, items: activeAlarms },
    plans: { activeTotal: plans.length, items: planSummary },
    notes: { total: noteItems.length, recent: recentNotes },
    metadata: {
      visibility: OWNER_SCOPE,          // 简报本身按主人域口径产出
      scope: OWNER_SCOPE,
      key: briefKey || null,            // 传了 key 就是按该会话过滤过的视图
      filtered: Boolean(briefKey),
      isolation: briefPrivacy.isolation !== false
    },
    generatedAt: nowMs
  };
}

// ── W240：随手记按需自动召回（纯函数，不读写盘、不改既有原子写/备份逻辑） ──
const AUTO_NOTES_DEFAULT_MAX = 3;
const AUTO_NOTES_DEFAULT_CHARS = 900;
const AUTO_NOTES_MIN_SCORE = 6;
const STOP_BIGRAMS = new Set([
  '时候', '可以', '觉得', '一个', '现在', '知道', '没有', '怎么', '什么',
  '这个', '那个', '不是', '就是', '还是', '应该', '已经', '有点', '感觉',
  '今天', '明天', '昨天', '这样', '那样', '一下', '自己', '我们', '你们',
  '他们', '因为', '所以', '如果', '但是', '虽然', '然后', '或者', '比较',
  '真的', '其实', '大概', '可能', '出来', '进去', '起来', '下来', '这么',
  '那么', '不会', '不能', '不要', '东西', '问题', '地方', '开始', '一直',
  '哪些', '有哪', '觉现', '在有', '些地', '方要', '你是', '我是', '咱们',
  '大家', '这里', '那里', '哪里', '顺便', '看看', '告诉', '帮忙', '帮我',
]);
const FUNC_CHARS = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嘛', '哈', '嗯',
  '是', '在', '有', '要', '把', '被', '让', '给', '和', '与', '跟', '或',
  '你', '我', '他', '她', '它', '们', '这', '那', '哪', '都', '也', '还',
  '就', '才', '又', '再', '很', '太', '更', '最', '不', '没', '别', '去',
  '来', '到', '从', '向', '往', '对', '于', '上', '下', '里', '外', '个',
]);

function noteBigramJaccard(a, b) {
  const sA = String(a || '').toLowerCase().replace(/\s+/g, '');
  const sB = String(b || '').toLowerCase().replace(/\s+/g, '');
  const mk = (s) => {
    const chars = Array.from(s);
    const out = new Set();
    for (let i = 0; i < chars.length - 1; i += 1) out.add(chars[i] + chars[i + 1]);
    return out;
  };
  const setA = mk(sA);
  const setB = mk(sB);
  if (!setA.size || !setB.size) return sA === sB ? 1 : 0;
  let inter = 0;
  for (const bg of setA) if (setB.has(bg)) inter += 1;
  return inter / (setA.size + setB.size - inter);
}

function extractSearchTokens(text) {
  const raw = asText(text, 2000).toLowerCase();
  if (!raw) return [];
  const tokens = new Set();
  const chunks = raw.split(/[\s,，。.!！?？:：;；/\\|()（）\[\]【】"'“”‘’<>《》\-_]+/).filter(Boolean);
  for (const chunk of chunks) {
    if (chunk.length >= 2 && !STOP_BIGRAMS.has(chunk)) tokens.add(chunk);
    if (/^[\u4e00-\u9fff]{3,}$/.test(chunk)) {
      const limit = Math.min(chunk.length - 1, 24);
      for (let i = 0; i < limit; i += 1) {
        const bg = chunk.slice(i, i + 2);
        if (STOP_BIGRAMS.has(bg)) continue;
        if (FUNC_CHARS.has(bg[0]) || FUNC_CHARS.has(bg[1])) continue;
        tokens.add(bg);
      }
    }
  }
  return [...tokens];
}

/**
 * W240：随手记按需自动召回（含防污染硬门槛、supersededBy 过滤与近似去重）。
 */
export function matchNotesForText(notes, text, opts = {}) {
  const list = Array.isArray(notes) ? notes : [];
  const options = opts && typeof opts === 'object' ? opts : {};
  const includeSuperseded = options.includeSuperseded === true;
  const rawMax = options.maxNotes !== undefined ? options.maxNotes : options.topK;
  const topK = Math.max(0, Math.min(10, Math.floor(Number(rawMax ?? AUTO_NOTES_DEFAULT_MAX))));
  if (list.length === 0 || topK === 0) return [];

  const needle = asText(text, 2000).toLowerCase();
  const tokens = extractSearchTokens(needle);
  const scored = [];

  for (const note of list) {
    if (!note || typeof note !== 'object') continue;
    if (!includeSuperseded && note.supersededBy) continue;
    const pinned = note.pinned === true;
    const title = asText(note.title ?? '', MAX_TITLE).toLowerCase();
    const body = asText(note.body ?? note.content ?? note.text ?? '', MAX_BODY).toLowerCase();
    const tags = Array.isArray(note.tags)
      ? note.tags.map((t) => asText(t, MAX_TAG_LEN).toLowerCase()).filter(Boolean)
      : [];

    let score = 0;
    let bodyHits = 0;
    if (needle) {
      if (title && title.length >= 2 && needle.includes(title)) score += 16;
      for (const tag of tags) {
        if (tag.length >= 2 && needle.includes(tag)) score += 10;
      }
      for (const tok of tokens) {
        if (title && title.includes(tok)) score += 6;
        if (tags.some((t) => t.includes(tok))) score += 5;
        if (body && body.includes(tok)) {
          bodyHits += 1;
          score += 2;
        }
      }
    }

    const minScore = Number.isFinite(Number(options.minScore)) ? Number(options.minScore) : AUTO_NOTES_MIN_SCORE;
    // 宁缺毋滥：非置顶笔记必须达到标题/标签命中，或正文命中 >= 2 个实义词且总分 >= minScore
    if (!pinned && (score < minScore || (score < 10 && bodyHits < 2))) continue;
    scored.push({
      note,
      pinned,
      score,
      updatedAt: Number(note.updatedAt ?? note.createdAt ?? 0) || 0
    });
  }

  scored.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return String(a.note.id ?? '').localeCompare(String(b.note.id ?? ''));
  });

  const picked = [];
  for (const entry of scored) {
    if (picked.length >= topK) break;
    const body = asText(entry.note.body ?? entry.note.content ?? entry.note.text ?? '', MAX_BODY);
    const dup = picked.some((p) => noteBigramJaccard(p.body ?? p.content ?? p.text ?? '', body) >= 0.82);
    if (dup) continue;
    picked.push(clone(entry.note));
  }
  return picked;
}

/**
 * W240：把召回的随手记压成紧凑提示块（硬截 <= maxChars，默认 900；无内容返回空串）。
 */
export function formatAutoNotesPrompt(matchedNotes, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const list = Array.isArray(matchedNotes) ? matchedNotes.filter((n) => n && typeof n === 'object') : [];
  if (list.length === 0) return '';
  const limit = Math.max(1, Math.min(4000, Math.floor(Number(options.maxChars ?? AUTO_NOTES_DEFAULT_CHARS) || AUTO_NOTES_DEFAULT_CHARS)));
  const header = '【随手记自动召回】\n';
  if (limit <= header.length + 4) return '';

  let out = header;
  let added = 0;

  for (const note of list) {
    const pinMark = note.pinned === true ? '[置顶] ' : '';
    const title = asText(note.title ?? '', MAX_TITLE) || '未命名随手记';
    const tags = Array.isArray(note.tags)
      ? note.tags.map((t) => asText(t, MAX_TAG_LEN)).filter(Boolean).slice(0, 4)
      : [];
    const tagStr = tags.length > 0 ? `（#${tags.join(' #')}）` : '';
    const body = asText(note.body ?? note.content ?? note.text ?? '', MAX_BODY).replace(/\s+/g, ' ');
    const prefix = `- ${pinMark}${title}${tagStr}${body ? '：' : ''}`;

    const remaining = limit - out.length - (added > 0 ? 1 : 0);
    if (remaining <= 8) break;

    const fullLine = `${prefix}${body}`;
    let line = fullLine;
    let truncated = false;
    if (line.length > remaining) {
      line = `${line.slice(0, Math.max(0, remaining - 1))}…`;
      truncated = true;
    }
    out += `${added > 0 ? '\n' : ''}${line}`;
    added += 1;
    if (truncated) break;
  }

  return added > 0 ? out.slice(0, limit) : '';
}
