/**
 * M2 /api/mood —— 心智自持记忆（/api/memory/*）优先，桥侧 :3100 与 social-v2.json 降级兜底。
 *
 * 读取优先级：
 *  1. 已配置的回环快照服务 POST /api/memory/query（scope='mood'）→ moodSource='memory'；
 *  2. 记忆未命中或不可用时，回退桥在线 GET /api/socialV2/mood → moodSource='bridge_fallback'；
 *  3. 均不可用时退读 state/social-v2.json 最后落盘值（标 stale）→ moodSource='local_file_stale'。
 * 影子样本独立统计，config.json 全程只读，对外返回形状完全向后兼容。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  BRIDGE_CONFIG, MOOD_SHADOW_FILE, MOOD_STATE_FILE, readPorts, TARS_CONNECT_ROOT,
} from './paths.ts';
import { bridgeApi, probePort } from './bridge-client.ts';
import { AWARENESS_DEFAULT_PORT, awarenessGetJson } from './low-power.ts';

const MEMORY_QUERY_TIMEOUT_MS = 1500;
const MOOD_DIMS = ['开心', '踏实', '甜蜜', '心疼', '担心', '难过', '吃醋'];
const MOOD_TIERS = [
  { max: 19, name: '很低', hint: '话更短，能两三个字就不多说，不想主动开口' },
  { max: 39, name: '低落', hint: '不太想说话，回得短，少接梗' },
  { max: 59, name: '平常', hint: '正常状态，该说说该回回' },
  { max: 79, name: '不错', hint: '愿意多说一句，会接梗' },
  { max: 100, name: '欢喜', hint: '话多一点，愿意主动找人聊' },
];

function moodTierOf(total: unknown): { name: string; hint: string; max: number } | null {
  const n = Number(total);
  if (!Number.isFinite(n)) return null;
  const v = Math.min(100, Math.max(0, n));
  const t = MOOD_TIERS.find((x) => v <= x.max) || MOOD_TIERS[MOOD_TIERS.length - 1];
  return { name: t.name, hint: t.hint, max: t.max };
}

type NormalizedMood = { total: number; emotions: Record<string, number>; updatedAt: number | null };

function normalizeMood(raw: unknown): NormalizedMood | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.stale === true || o.ok === false) return null;
  if (typeof o.total !== 'number' && !(typeof o.total === 'string' && o.total.trim())) return null;
  const total = Number(o.total);
  if (!Number.isFinite(total)) return null;
  const src = o.emotions && typeof o.emotions === 'object' ? (o.emotions as Record<string, unknown>) : {};
  const emotions: Record<string, number> = {};
  for (const k of MOOD_DIMS) {
    const v = Number(src[k]);
    emotions[k] = Number.isFinite(v) ? v : 0;
  }
  const at = Number(o.updatedAt);
  return { total, emotions, updatedAt: Number.isFinite(at) && at > 0 ? at : null };
}

type NormalizedJudge = {
  enabled: boolean;
  shadow: boolean;
  timeoutMs: number | null;
  significantAbs: number | null;
  friendSignificantAbs: number | null;
  shadowMaxEntries: number | null;
};

function normalizeJudge(raw: unknown): NormalizedJudge {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const num = (v: unknown): number | null => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    enabled: o.enabled === true,
    shadow: o.shadow === true,
    timeoutMs: num(o.timeoutMs),
    significantAbs: num(o.significantAbs),
    friendSignificantAbs: num(o.friendSignificantAbs),
    shadowMaxEntries: num(o.shadowMaxEntries),
  };
}

function readBridgeConfig(): { obj: Record<string, unknown>; text: string; file: string } {
  const text = fs.readFileSync(BRIDGE_CONFIG, 'utf8');
  const obj = JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  return { obj, text, file: BRIDGE_CONFIG };
}

/** 查心情要带一个 key；全局槽不认 key，但桥只接受 group:N / private:N。优先主人私聊。 */
function pickMoodKey(): string {
  try {
    const raw = JSON.parse(fs.readFileSync(MOOD_STATE_FILE, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const conv = raw && raw.conversations && typeof raw.conversations === 'object' ? (raw.conversations as Record<string, unknown>) : null;
    if (conv) {
      const keys = Object.keys(conv).filter((k) => /^(group|private):[1-9]\d*$/.test(k));
      const priv = keys.find((k) => k.startsWith('private:'));
      if (priv) return priv;
      if (keys.length) return keys[0];
    }
  } catch {
    /* 读不到用占位 */
  }
  return 'private:1';
}

function readLocalGlobalMood(): { mood: NormalizedMood; friendTier: { maxTotalPerDay: number | null; usedToday: number } } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(MOOD_STATE_FILE, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const g = raw && raw.moodGlobal && typeof raw.moodGlobal === 'object' ? (raw.moodGlobal as Record<string, unknown>) : null;
    const mood = g && g.mood ? normalizeMood(g.mood) : null;
    if (!mood) return null;
    return {
      mood,
      friendTier: { maxTotalPerDay: null, usedToday: Math.max(0, Number(g.friendDayTotal) || 0) },
    };
  } catch {
    return null;
  }
}

function resolveMemoryBaseUrl(): string | null {
  const envUrl = (process.env.TARS_MEMORY_BASE_URL ?? '').trim();
  if (envUrl) {
    try {
      const u = new URL(envUrl);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
        return `${u.protocol}//${u.host}${u.pathname.replace(/\/$/, '')}`;
      }
    } catch { /* 非法或非回环 URL 忽略 */ }
  }
  return null;
}

// 只有显式配置的结构化源可返回面板情绪。通用向量库的 hits 来自不同会话，不能代替精确快照。
function selectMoodSnapshot(body: Record<string, unknown>, now: number): Record<string, unknown> | null {
  if (!body || body.ok === false || body.stale === true || Array.isArray(body.hits)) return null;
  const items = Array.isArray(body.items) ? body.items : Array.isArray(body.results) ? body.results : null;
  const raw = body.snapshot ?? (items ? items[0] : body);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const expires = row.expiresAt ?? body.expiresAt;
  if (row.stale === true || row.ok === false || (row.key != null && row.key !== 'mood_global')
    || (row.key == null && row.id != null && row.id !== 'mood_global')
    || (row.scope != null && row.scope !== 'global' && row.scope !== 'mood')
    || (expires != null && (!Number.isFinite(Number(expires)) || Number(expires) <= now))) return null;
  if (body.snapshot != null) {
    const at = Number((row.mood as Record<string, unknown> | undefined)?.updatedAt);
    if (row.version !== 1 || row.key !== 'mood_global' || !Number.isFinite(at) || at <= 0 || at > now
      || expires == null) return null;
  }
  return row;
}

/** 优先从自持记忆 /api/memory/query 读取全局五/七维情绪真源；失败返回 available:false，绝不抛错。 */
async function readMemoryGlobalMood(): Promise<{
  available: boolean;
  mood: NormalizedMood | null;
  friendTier: { maxTotalPerDay: number | null; usedToday: number | null } | null;
}> {
  const base = resolveMemoryBaseUrl();
  if (!base) return { available: false, mood: null, friendTier: null };
  try {
    const res = await fetch(`${base}/api/memory/query`, {
      redirect: 'error',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vivian-csrf': '1' },
      body: JSON.stringify({ scope: 'mood', category: 'mood', query: 'mood_global', limit: 1 }),
      signal: AbortSignal.timeout(MEMORY_QUERY_TIMEOUT_MS),
    });
    if (!res.ok) return { available: false, mood: null, friendTier: null };
    const body = (await res.json()) as Record<string, unknown>;
    const first = selectMoodSnapshot(body, Date.now());
    if (!first) return { available: body?.ok !== false, mood: null, friendTier: null };
    const candidate = first.mood ?? first.value ?? first.data ?? first;
    const mood = normalizeMood(candidate);
    if (!mood) return { available: true, mood: null, friendTier: null };
    const ft = first.friendTier && typeof first.friendTier === 'object' ? (first.friendTier as Record<string, unknown>) : null;
    const friendTier = ft
      ? {
          maxTotalPerDay: Number.isFinite(Number(ft.maxTotalPerDay)) ? Number(ft.maxTotalPerDay) : null,
          usedToday: Number.isFinite(Number(ft.usedToday)) ? Number(ft.usedToday) : null,
        }
      : null;
    return { available: true, mood, friendTier };
  } catch {
    return { available: false, mood: null, friendTier: null };
  }
}

type ShadowItem = {
  at: number;
  key: string;
  isOwner: boolean;
  moodDelta: number;
  reason: string;
  confidence: number;
  significant: boolean;
  latencyMs: number;
  /** 7 维情绪增量；非有限值 / 缺键归一为 0，允许负值。 */
  dims: Record<string, number>;
};

/** 事件流时间窗口径：today＝本机时区当日 00:00 起；24h／7d 为相对 nowMs 的滚动窗口。 */
type MoodRange = 'today' | '24h' | '7d';

type ShadowStatsOpts = {
  /** recent 条数上限，由调用方 clamp 到 8..200，默认 50。 */
  recentLimit?: number;
  /** 实际生效的时间窗；未显式传时按既有默认 24h 口径。 */
  range?: MoodRange;
  /** 调用方是否显式给了 range：为 true 时窗口内为空也不回落全量；false 保留老行为（空则 all）。 */
  explicitRange?: boolean;
};

/** 影子文件一次读取 + 解析结果：stat 承载既有错误 / 基础字段语义，items 供影子统计与情绪统计复用同一份。 */
type ShadowLoad = {
  stat: Record<string, unknown>;
  items: ShadowItem[];
};

/** 只读一次影子文件并解析成 items。文件不存在 / 空 / 坏 JSON ⇒ 0 条（不是错误）。 */
function readShadowItems(): ShadowLoad {
  const stat: Record<string, unknown> = {
    path: MOOD_SHADOW_FILE,
    exists: false,
    valid: true,
    error: null,
    total: 0,
    window: '24h',
    count: 0,
    significant: 0,
    sigRate: null,
    positive: 0,
    negative: 0,
    zero: 0,
    avgLatencyMs: null,
    p95LatencyMs: null,
    recentLimit: 50,
    recent: [],
  };
  let text: string | null = null;
  try {
    text = fs.readFileSync(MOOD_SHADOW_FILE, 'utf8');
    stat.exists = true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') stat.error = String((e as Error).message || e);
    return { stat, items: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text!.replace(/^\uFEFF/, '').trim() || '[]');
  } catch (e) {
    stat.valid = false;
    stat.error = '影子文件不是合法 JSON：' + String((e as Error).message || e);
    return { stat, items: [] };
  }
  const list = Array.isArray(parsed) ? parsed : [];
  if (!Array.isArray(parsed)) {
    stat.valid = false;
    stat.error = '影子文件顶层不是数组';
  }
  const items = list
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object' && !Array.isArray(e))
    .map<ShadowItem>((e) => {
      const rawDims = e.dims && typeof e.dims === 'object' ? (e.dims as Record<string, unknown>) : {};
      const dims: Record<string, number> = {};
      for (const k of MOOD_DIMS) {
        const v = Number(rawDims[k]);
        dims[k] = Number.isFinite(v) ? v : 0;
      }
      return {
        at: Number(e.at) || 0,
        key: String(e.key || ''),
        isOwner: e.isOwner === true,
        moodDelta: Number(e.moodDelta) || 0,
        reason: String(e.reason || ''),
        confidence: Number(e.confidence) || 0,
        significant: e.significant === true,
        latencyMs: Number(e.latencyMs) || 0,
        dims,
      };
    })
    .filter((e) => e.at > 0)
    .sort((a, b) => a.at - b.at);
  stat.total = items.length;
  return { stat, items };
}

/** 在已解析的 items 上算影子样本统计；stat 基础字段由 readShadowItems 填好，这里只补窗口口径统计。 */
function computeShadowStats(
  stat: Record<string, unknown>,
  items: ShadowItem[],
  nowMs: number,
  opts: ShadowStatsOpts,
): Record<string, unknown> {
  // recentLimit 防御性兜底到 8..200；调用方已 clamp 时这里不改变其取值。
  const recentLimit = Number.isFinite(opts.recentLimit)
    ? Math.min(200, Math.max(8, Math.round(opts.recentLimit as number)))
    : 50;
  const range: MoodRange = opts.range === 'today' || opts.range === '7d' ? opts.range : '24h';
  const explicitRange = opts.explicitRange === true;
  stat.recentLimit = recentLimit;
  if (!items.length) return stat;

  // 按生效口径算窗口起点：today 取本机时区当日 00:00；24h／7d 为相对 nowMs 的滚动窗口。
  let startMs: number;
  if (range === 'today') {
    const dayStart = new Date(nowMs);
    dayStart.setHours(0, 0, 0, 0);
    startMs = dayStart.getTime();
  } else if (range === '7d') {
    startMs = nowMs - 7 * 24 * 3600 * 1000;
  } else {
    startMs = nowMs - 24 * 3600 * 1000;
  }
  let scope = items.filter((e) => e.at >= startMs && e.at <= nowMs + 60 * 1000);
  // 显式传了 range 时窗口内为空就如实返回 0 条；未显式传（老调用方默认口径）保留空则回落全量。
  if (!scope.length && !explicitRange) {
    scope = items;
    stat.window = 'all';
  } else {
    stat.window = range;
  }
  stat.count = scope.length;
  stat.significant = scope.filter((e) => e.significant).length;
  stat.sigRate = scope.length ? (stat.significant as number) / scope.length : null;
  for (const e of scope) {
    if (e.moodDelta > 0) stat.positive = (stat.positive as number) + 1;
    else if (e.moodDelta < 0) stat.negative = (stat.negative as number) + 1;
    else stat.zero = (stat.zero as number) + 1;
  }
  const lat = scope.map((e) => e.latencyMs).filter((n) => n > 0).sort((a, b) => a - b);
  if (lat.length) {
    stat.avgLatencyMs = Math.round(lat.reduce((a, b) => a + b, 0) / lat.length);
    stat.p95LatencyMs = lat[Math.max(0, Math.ceil(lat.length * 0.95) - 1)];
  }
  stat.recent = scope.slice(-recentLimit).reverse();
  return stat;
}

/** 影子样本统计兼容入口：读一次文件后走 computeShadowStats。文件不存在 / 空 / 坏 JSON ⇒ 0 条（不是错误）。 */
function readMoodShadowStats(nowMs: number = Date.now(), opts: ShadowStatsOpts = {}): Record<string, unknown> {
  const { stat, items } = readShadowItems();
  return computeShadowStats(stat, items, nowMs, opts);
}

/** 单维度情绪统计口径：24h 窗口内的计数 / 求和，加上全量最近一次非 0 记录。 */
type EmotionDimStat = {
  count24h: number;
  sum24h: number;
  lastAt: number | null;
  lastValue: number | null;
  lastReason: string | null;
  countAll: number;
};

/** 负值事件：一条样本里同一维度一次负向命中。 */
type NegativeEvent = { at: number; dim: string; value: number; reason: string };

/**
 * 情绪维度「还生效吗」统计口径。窗口固定 24h（不随 ?range= 变化）；
 * 最近一次记录与全量计数不限窗口，用于回看历史上出现过的负向样本。
 */
function buildEmotionStats(items: ShadowItem[], nowMs: number): Record<string, unknown> {
  const startMs = nowMs - 24 * 3600 * 1000;
  const endMs = nowMs + 60 * 1000;
  const inWindow = (at: number): boolean => at >= startMs && at <= endMs;

  const dimStats: Record<string, EmotionDimStat> = {};
  for (const k of MOOD_DIMS) {
    dimStats[k] = { count24h: 0, sum24h: 0, lastAt: null, lastValue: null, lastReason: null, countAll: 0 };
  }
  const negatives: {
    count24h: number;
    entries24h: number;
    lastAt: number | null;
    lastDim: string | null;
    lastValue: number | null;
    lastReason: string | null;
    countAll: number;
    recent: NegativeEvent[];
  } = {
    count24h: 0,
    entries24h: 0,
    lastAt: null,
    lastDim: null,
    lastValue: null,
    lastReason: null,
    countAll: 0,
    recent: [],
  };

  for (const e of items) {
    const win = inWindow(e.at);
    let negInEntry = false;
    for (const k of MOOD_DIMS) {
      const v = e.dims[k];
      if (v === 0) continue;
      const d = dimStats[k];
      d.countAll += 1;
      if (win) {
        d.count24h += 1;
        d.sum24h += v;
      }
      // items 已按 at 升序，后出现的覆盖最近一次。
      d.lastAt = e.at;
      d.lastValue = v;
      d.lastReason = e.reason;
      if (v < 0) {
        negInEntry = true;
        negatives.countAll += 1;
        if (win) negatives.count24h += 1;
        negatives.lastAt = e.at;
        negatives.lastDim = k;
        negatives.lastValue = v;
        negatives.lastReason = e.reason;
        negatives.recent.push({ at: e.at, dim: k, value: v, reason: e.reason });
      }
    }
    if (negInEntry && win) negatives.entries24h += 1;
  }
  negatives.recent = negatives.recent.slice(-10).reverse();

  return { ...dimStats, negatives };
}

/* ------------------------------------------------------------------ */
/* W182-B2 · 心智真源（:3220 inner-state）只读聚合 + 服务端隐私掩码闸    */
/*                                                                    */
/* 契约 A（:3220 GET /orchestrator/api/inner-state）→ 契约 B（本文件把   */
/* 结果压成 innerState 增量字段挂上 GET /api/mood）。旧字段一个不改。     */
/* 隐私红线全部在本文件落闸：master 域 focus 只出 charCount，master 念头  */
/* content 固定折叠文案，房间键一律脱敏成「群 · ****末4位」。             */
/* ------------------------------------------------------------------ */

/** 契约 A 端点（:3220 编排层只读 inner-state；W180-B1 未落地时返回非 2xx，走文件回落）。 */
const INNER_STATE_HTTP_PATH = '/orchestrator/api/inner-state';
/** 挡位端点：与 low-power.ts 的 awareness 探针同一路径口径（:3220 上直接可读）。 */
const INNER_STATE_GEAR_PATH = '/api/vivian/awareness-state';
/** 心智真源单请求超时：短超时，绝不让 :3220 拖慢 /api/mood 的 2500ms 缓存窗。 */
export const INNER_STATE_TIMEOUT_MS = 800;
/** master 域念头对外固定文案（原文永不出栈）。 */
export const MASTER_THOUGHT_MASKED = '私聊域念头（已按隐私边界折叠）';
/** 念头队列对外条数上限（与 :3220 INNER_STATE_MAX_THOUGHTS 同口径）。 */
export const INNER_STATE_MAX_THOUGHTS = 5;
/** 念头 TTL 缺省 3.5h：只用于前端倒计时条的分母，缺字段时兜底，不与真源抢定义。 */
export const INNER_STATE_THOUGHT_TTL_MS = 12_600_000;

/** 契约 A 的 policyConstants 缺省值：:3220 未升级 / 未带该段时仍能算冷却与配额。 */
export const INNER_STATE_POLICY = {
  quietActiveMs: 480_000,
  quietAmbientMs: 900_000,
  globalCooldownMs: 2_700_000,
  roomCooldownMs: 5_400_000,
  dailyCapMaster: 6,
  dailyCapRoom: 2,
  nightWindow: '01:30-07:30',
};

/** 本地回落候选（按顺序取第一个可解析的；真实落盘在 vivian/state/superagent/）。 */
const INNER_STATE_FILE_CANDIDATES = [
  path.join(TARS_CONNECT_ROOT, 'vivian', 'state', 'superagent', 'entity-inner-state.json'),
  path.join(TARS_CONNECT_ROOT, 'vivian', 'home', 'state', 'entity-inner-state.json'),
  path.join(TARS_CONNECT_ROOT, 'entity-inner-state.json'),
];

type InnerStateSource = 'dsh-http' | 'dsh-file' | 'none';
type InnerStatePolicy = typeof INNER_STATE_POLICY;
type JsonGet = (
  port: number,
  pathname: string,
  timeoutMs: number,
) => Promise<{ ok: boolean; data?: unknown; error?: string }>;

/** :3220 管理端口口径与 low-power.ts 的 awareness 探针一致（env 优先 → 3220）。 */
function innerStatePort(): number {
  const envPort = Number(process.env.TARS_AWARENESS_PORT);
  return Number.isInteger(envPort) && envPort > 0 && envPort < 65_536 ? envPort : AWARENESS_DEFAULT_PORT;
}

function numOrNull(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function numOrZero(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 按码点截断，不切坏代理对。 */
function clipText(v: unknown, max: number): string {
  const s = typeof v === 'string' ? v.trim() : '';
  return s ? Array.from(s).slice(0, max).join('') : '';
}

function localDateKey(ts: number): string {
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 契约 A 的 policyConstants → 可信常量（非法值逐项回落缺省，不整体丢）。 */
export function sanitizeInnerStatePolicy(raw: unknown): InnerStatePolicy {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const pick = (key: keyof InnerStatePolicy, min: number, max: number): number => {
    const n = Number(o[key]);
    return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : Number(INNER_STATE_POLICY[key]);
  };
  const win = typeof o.nightWindow === 'string' ? o.nightWindow.trim() : '';
  return {
    quietActiveMs: pick('quietActiveMs', 1_000, 86_400_000),
    quietAmbientMs: pick('quietAmbientMs', 1_000, 86_400_000),
    globalCooldownMs: pick('globalCooldownMs', 0, 86_400_000),
    roomCooldownMs: pick('roomCooldownMs', 0, 86_400_000),
    dailyCapMaster: pick('dailyCapMaster', 0, 999),
    dailyCapRoom: pick('dailyCapRoom', 0, 999),
    nightWindow: /^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(win) ? win : INNER_STATE_POLICY.nightWindow,
  };
}

/** 房间键脱敏：group:751537649 → 群 · ****7649；private:100000000 → 私聊 · ****0000。 */
export function maskRoomKey(key: unknown): string {
  const k = typeof key === 'string' ? key.trim() : '';
  if (!k) return '房间 · ****';
  if (k === 'master') return '主人私域';
  if (k === 'public') return '公开域';
  const m = /^([A-Za-z]+)[:_-](.+)$/.exec(k);
  const kind = m ? m[1].toLowerCase() : '';
  const id = m ? m[2] : k;
  const digits = id.replace(/\D/g, '');
  const tail = (digits.slice(-4) || id.slice(-4) || '----');
  const prefix = kind === 'group' ? '群' : (kind === 'private' ? '私聊' : '房间');
  return `${prefix} · ****${tail}`;
}

/** 深夜静默窗判定（本地时区，含起点不含终点；跨零点自动处理）。 */
export function inNightWindowAt(now: number, nightWindow: string = INNER_STATE_POLICY.nightWindow): boolean {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(String(nightWindow || '').trim());
  if (!m) return false;
  const d = new Date(now);
  const cur = d.getHours() * 60 + d.getMinutes();
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (!Number.isFinite(cur) || start === end) return false;
  return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

/** 本地回落：读第一份能解析的 entity-inner-state.json（只读，缺文件/坏 JSON 一律 null）。 */
export function readInnerStateFile(): Record<string, unknown> | null {
  for (const file of INNER_STATE_FILE_CANDIDATES) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* 坏文件继续试下一份 */
    }
  }
  return null;
}

export type InnerStateDeps = {
  now?: () => number;
  timeoutMs?: number;
  getJson?: JsonGet;
  readLocalFile?: () => Record<string, unknown> | null;
  readGear?: () => Promise<string>;
};

/**
 * 并发拉 :3220 inner-state（800ms）与当前挡位；HTTP 失败回落本地文件。
 * 永不 reject：最差返回 source='none'，由 sanitizeInnerStateForMoodPanel 出零值形状。
 */
export async function collectInnerState(deps: InnerStateDeps = {}): Promise<{
  raw: Record<string, unknown> | null;
  source: InnerStateSource;
  gear: string;
  policyConstants: InnerStatePolicy;
}> {
  const getJson: JsonGet = deps.getJson ?? awarenessGetJson;
  const port = innerStatePort();
  const timeoutMs = deps.timeoutMs ?? INNER_STATE_TIMEOUT_MS;
  const readLocalFile = deps.readLocalFile ?? readInnerStateFile;
  const readGear = deps.readGear ?? (async (): Promise<string> => {
    const r = await getJson(port, INNER_STATE_GEAR_PATH, timeoutMs);
    const d = r && r.ok === true && r.data && typeof r.data === 'object' ? (r.data as Record<string, unknown>) : null;
    return d && typeof d.gear === 'string' ? d.gear.trim() : '';
  });

  const [httpR, gearR] = await Promise.allSettled([
    getJson(port, INNER_STATE_HTTP_PATH, timeoutMs),
    readGear(),
  ]);
  const gear = gearR.status === 'fulfilled' && typeof gearR.value === 'string' ? gearR.value : '';

  let raw: Record<string, unknown> | null = null;
  let source: InnerStateSource = 'none';
  let policyConstants: InnerStatePolicy = { ...INNER_STATE_POLICY };

  if (httpR.status === 'fulfilled' && httpR.value && httpR.value.ok === true) {
    const body = httpR.value.data;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const b = body as Record<string, unknown>;
      const state = b.state;
      if (b.ok !== false && state && typeof state === 'object' && !Array.isArray(state)) {
        raw = state as Record<string, unknown>;
        source = 'dsh-http';
        policyConstants = sanitizeInnerStatePolicy(b.policyConstants);
      }
    }
  }
  if (!raw) {
    const local = readLocalFile();
    if (local) {
      raw = local;
      source = 'dsh-file';
    }
  }
  return { raw, source, gear, policyConstants };
}

/**
 * 契约 A state → 契约 B innerState（本函数就是隐私闸，前端零信任）。
 * 缺字段/坏类型一律安全回落，绝不抛错。
 */
export function sanitizeInnerStateForMoodPanel(
  raw: unknown,
  opts: {
    now?: number;
    gear?: string;
    source?: InnerStateSource;
    policyConstants?: unknown;
  } = {},
): Record<string, unknown> {
  const nowIn = Number(opts.now);
  const now = Number.isFinite(nowIn) && nowIn > 0 ? nowIn : Date.now();
  const policy = sanitizeInnerStatePolicy(opts.policyConstants);
  const source: InnerStateSource =
    opts.source === 'dsh-http' || opts.source === 'dsh-file' ? opts.source : 'none';
  const gear = clipText(opts.gear, 16) || 'unknown';
  const night = inNightWindowAt(now, policy.nightWindow);

  const emptySpontaneous = {
    gearAllowsBubble: false,
    inNightWindow: night,
    globalCooldownRemainingMs: 0,
    masterDaily: { used: 0, cap: policy.dailyCapMaster },
    rooms: [] as Array<Record<string, unknown>>,
  };

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      available: false,
      source,
      updatedAt: null,
      moodTone: '',
      gear,
      focus: {
        master: { present: false, masked: true, charCount: 0, updatedAt: null },
        public: { text: '', updatedAt: null },
        rooms: [],
      },
      pendingThoughts: [],
      spontaneous: emptySpontaneous,
      policyConstants: policy,
    };
  }

  const st = raw as Record<string, unknown>;
  const focusRaw =
    st.focusByDomain && typeof st.focusByDomain === 'object' && !Array.isArray(st.focusByDomain)
      ? (st.focusByDomain as Record<string, unknown>)
      : {};
  const noteOf = (v: unknown): { text: string; updatedAt: number | null } => {
    const n = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    return { text: clipText(n.text, 80), updatedAt: numOrNull(n.updatedAt) };
  };

  /* master 域：只出「有没有 / 多长 / 什么时候更新」，原文永不出栈。 */
  const masterText = clipText((focusRaw.master && typeof focusRaw.master === 'object'
    ? (focusRaw.master as Record<string, unknown>).text : ''), 400);
  const masterNote = noteOf(focusRaw.master);
  const publicNote = noteOf(focusRaw.public);

  const roomsRaw =
    focusRaw.rooms && typeof focusRaw.rooms === 'object' && !Array.isArray(focusRaw.rooms)
      ? (focusRaw.rooms as Record<string, unknown>)
      : {};
  const focusRooms = Object.keys(roomsRaw)
    .map((key) => ({ key, note: noteOf(roomsRaw[key]) }))
    .filter((r) => r.note.text)
    .sort((a, b) => (b.note.updatedAt || 0) - (a.note.updatedAt || 0))
    .slice(0, 6)
    .map((r) => ({ roomLabel: maskRoomKey(r.key), text: r.note.text, updatedAt: r.note.updatedAt }));

  const thoughtRaw = Array.isArray(st.pendingThoughts) ? st.pendingThoughts : [];
  const pendingThoughts = thoughtRaw
    .filter((t) => t && typeof t === 'object' && !Array.isArray(t))
    .map((t0) => {
      const t = t0 as Record<string, unknown>;
      const domain = t.domain === 'master' || t.domain === 'room' ? t.domain : 'public';
      const expiresAt = Number(t.expiresAt);
      const remainingMs = Number.isFinite(expiresAt) && expiresAt > 0 ? Math.max(0, expiresAt - now) : 0;
      const rawPriority = Number(t.priority);
      const priority = rawPriority === 2 || rawPriority === 3 ? rawPriority : 1;
      const kind = typeof t.sourceKind === 'string' ? t.sourceKind : '';
      return {
        id: clipText(t.id, 64),
        domain,
        masked: domain === 'master',
        content: domain === 'master' ? MASTER_THOUGHT_MASKED : clipText(t.content, 120),
        sourceKind: kind === 'patrol' || kind === 'unfinished' ? kind : 'chat',
        priority,
        remainingMs,
        consumed: numOrZero(t.consumedAt) > 0,
      };
    })
    .filter((t) => t.consumed || t.remainingMs > 0)
    .sort((a, b) => b.priority - a.priority || a.remainingMs - b.remainingMs)
    .slice(0, INNER_STATE_MAX_THOUGHTS);

  const spRaw =
    st.spontaneous && typeof st.spontaneous === 'object' && !Array.isArray(st.spontaneous)
      ? (st.spontaneous as Record<string, unknown>)
      : {};
  const numMap = (v: unknown): Record<string, number> => {
    const o = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    const out: Record<string, number> = {};
    for (const k of Object.keys(o)) out[k] = numOrZero(o[k]);
    return out;
  };
  const sameDay = (typeof spRaw.dailyDateKey === 'string' ? spRaw.dailyDateKey : '') === localDateKey(now);
  const lastGlobalAt = numOrZero(spRaw.lastGlobalAt);
  const lastByRoom = numMap(spRaw.lastByRoom);
  const unansweredByRoom = numMap(spRaw.unansweredByRoom);
  const dailyCountByRoom = numMap(spRaw.dailyCountByRoom);

  const quietNeed = gear === 'ambient' ? policy.quietAmbientMs : policy.quietActiveMs;
  const gearAllowsBubble = gear === 'active' || gear === 'ambient'
    ? (lastGlobalAt > 0 ? now - lastGlobalAt >= quietNeed : true)
    : false;
  const globalCooldownRemainingMs = lastGlobalAt > 0
    ? Math.max(0, policy.globalCooldownMs - (now - lastGlobalAt))
    : 0;

  const roomKeys = new Set<string>([
    ...Object.keys(lastByRoom),
    ...Object.keys(unansweredByRoom),
    ...Object.keys(dailyCountByRoom),
  ]);
  roomKeys.delete('master');
  roomKeys.delete('public');
  const spontRooms = Array.from(roomKeys).slice(0, 8).map((key) => {
    const lastAt = lastByRoom[key] || 0;
    return {
      roomLabel: maskRoomKey(key),
      dailyUsed: sameDay ? Math.round(dailyCountByRoom[key] || 0) : 0,
      dailyCap: policy.dailyCapRoom,
      unansweredLocked: (unansweredByRoom[key] || 0) > 0,
      cooldownRemainingMs: lastAt > 0 ? Math.max(0, policy.roomCooldownMs - (now - lastAt)) : 0,
    };
  });

  return {
    available: true,
    source,
    updatedAt: numOrNull(st.updatedAt),
    moodTone: clipText(st.moodTone, 24),
    gear,
    focus: {
      master: {
        present: masterText.length > 0,
        masked: true,
        charCount: masterText.length,
        updatedAt: masterNote.updatedAt,
      },
      public: { text: publicNote.text, updatedAt: publicNote.updatedAt },
      rooms: focusRooms,
    },
    pendingThoughts,
    spontaneous: {
      gearAllowsBubble,
      inNightWindow: night,
      globalCooldownRemainingMs,
      masterDaily: { used: sameDay ? Math.round(dailyCountByRoom.master || 0) : 0, cap: policy.dailyCapMaster },
      rooms: spontRooms,
    },
    policyConstants: policy,
  };
}

/** 一步到位：拉取 + 掩码（getMood 与单测共用同一路径）。 */
export async function readInnerStateForMoodPanel(deps: InnerStateDeps = {}): Promise<Record<string, unknown>> {
  const got = await collectInnerState(deps);
  const now = deps.now ? deps.now() : Date.now();
  return sanitizeInnerStateForMoodPanel(got.raw, {
    now,
    gear: got.gear,
    source: got.source,
    policyConstants: got.policyConstants,
  });
}

/** 组装 /api/mood 响应；任何一部分读不到都不整体 500。query 缺省（脚本直调）时按默认 50 / 24h 走。 */
export async function getMood(query?: URLSearchParams): Promise<Record<string, unknown>> {
  const ports = readPorts();
  /* 心智真源与桥探测并发起跑：:3220 慢/离线只让 innerState 降级，不串行拖慢缓存窗。 */
  const [online, innerState, memorySnap] = await Promise.all([
    probePort(ports.bridgeCtrl),
    readInnerStateForMoodPanel(),
    readMemoryGlobalMood(),
  ]);
  const key = pickMoodKey();
  const warnings: string[] = [];

  // 事件流口径可配：recent＝recent 条数上限（8..200 整数，默认 50）；range＝时间窗（today/24h/7d，默认 24h）。
  // 非法值一律回落默认并记 warning，绝不因此 500；解析顺序先 recent 再 range。
  const rawRecent = query ? query.get('recent') : null;
  let recentLimit = 50;
  if (rawRecent !== null) {
    const n = Number(rawRecent);
    if (rawRecent.trim() !== '' && Number.isInteger(n) && n >= 8 && n <= 200) {
      recentLimit = n;
    } else {
      warnings.push(`recent 参数非法（需 8..200 整数，收到 "${rawRecent}"），已回落默认 50`);
    }
  }
  const rawRange = query ? query.get('range') : null;
  let range: MoodRange = '24h';
  let explicitRange = false;
  if (rawRange !== null) {
    if (rawRange.trim() !== '' && (rawRange === 'today' || rawRange === '24h' || rawRange === '7d')) {
      range = rawRange;
      explicitRange = true;
    } else {
      warnings.push(`range 参数非法（需 today/24h/7d，收到 "${rawRange}"），已回落默认 24h`);
    }
  }
  let bridgeMood: Record<string, unknown> | null = null;
  let bridgeError: string | null = null;
  let liveJudge: NormalizedJudge | null = null;

  const readJudge = async (): Promise<NormalizedJudge | null> => {
    try {
      const c = (await bridgeApi('/api/socialV2/config')) as Record<string, unknown>;
      const cfg = c && c.config && typeof c.config === 'object' ? (c.config as Record<string, unknown>) : {};
      const moodCfg = cfg.mood && typeof cfg.mood === 'object' ? (cfg.mood as Record<string, unknown>) : {};
      return normalizeJudge(moodCfg.judge);
    } catch {
      return null; // 文件配置仍可用
    }
  };
  const judgeRequest = online ? readJudge() : null;
  if (!memorySnap.mood && online) {
    try {
      bridgeMood = (await bridgeApi(`/api/socialV2/mood?key=${encodeURIComponent(key)}`, { timeoutMs: 5000 })) as Record<string, unknown>;
      if (!bridgeMood || bridgeMood.ok === false || (bridgeMood.exists !== false && !normalizeMood(bridgeMood.mood))) {
        throw new Error('桥未返回可用的情绪数据');
      }
    } catch (e) {
      bridgeMood = null;
      bridgeError = String((e as Error).message || e);
      warnings.push(`桥在监听 ${ports.bridgeCtrl}，但查询心情失败：${bridgeError}`);
    }
  }
  liveJudge = await judgeRequest;
  if (!online && !memorySnap.mood) {
    bridgeError = `桥没在监听 ${ports.bridgeCtrl}`;
    warnings.push(`${bridgeError}：下面是 state/social-v2.json 最后一次落盘的心情值，不是实时值。`);
  }

  let judge: NormalizedJudge | null = null;
  let judgeFile = BRIDGE_CONFIG;
  let judgeError: string | null = null;
  let judgePresent = false;
  try {
    const cfgRead = readBridgeConfig();
    const sv2 = cfgRead.obj.socialV2 && typeof cfgRead.obj.socialV2 === 'object' ? (cfgRead.obj.socialV2 as Record<string, unknown>) : {};
    const moodCfg = sv2.mood && typeof sv2.mood === 'object' ? (sv2.mood as Record<string, unknown>) : {};
    const rawJudge = moodCfg.judge;
    judgePresent = !!rawJudge && typeof rawJudge === 'object' && !Array.isArray(rawJudge);
    judge = normalizeJudge(rawJudge);
    judgeFile = cfgRead.file;
  } catch (e) {
    judgeError = String((e as Error).message || e);
    warnings.push('读不到桥配置里的 judge 段：' + judgeError);
  }

  let mood: NormalizedMood | null = null;
  let friendTier: { maxTotalPerDay: number | null; usedToday: number | null } | null = null;
  let stale = false;
  let exists = false;
  let moodSource: 'memory' | 'bridge_fallback' | 'local_file_stale' | 'none' = 'none';
  if (memorySnap.mood) {
    mood = memorySnap.mood;
    friendTier = memorySnap.friendTier;
    exists = true;
    stale = false;
    moodSource = 'memory';
  } else if (bridgeMood && bridgeMood.exists !== false && bridgeMood.mood) {
    mood = normalizeMood(bridgeMood.mood);
    exists = bridgeMood.exists === true;
    moodSource = mood ? 'bridge_fallback' : 'none';
    if (mood && resolveMemoryBaseUrl()) warnings.push('已配置的记忆服务未返回有效情绪快照，当前使用 qq-bridge 读数。');
    const ft = bridgeMood.friendTier && typeof bridgeMood.friendTier === 'object' ? (bridgeMood.friendTier as Record<string, unknown>) : {};
    friendTier = {
      maxTotalPerDay: Number.isFinite(Number(ft.maxTotalPerDay)) ? Number(ft.maxTotalPerDay) : null,
      usedToday: Number.isFinite(Number(ft.usedToday)) ? Number(ft.usedToday) : null,
    };
  } else if (!online || bridgeError) {
    const local = readLocalGlobalMood();
    if (local) {
      mood = local.mood;
      friendTier = local.friendTier;
      stale = true;
      exists = true;
      moodSource = 'local_file_stale';
    }
  }

  // 影子文件只读一次：shadow 统计与 emotionStats 复用同一份 items，避免两次读取之间文件被写导致口径自相矛盾。
  const nowMs = Date.now();
  const shadowLoad = readShadowItems();

  return {
    ok: true,
    at: nowMs,
    bridge: { online, port: ports.bridgeCtrl, error: bridgeError, liveJudge },
    key,
    scope: 'global',
    globalKey: (bridgeMood && bridgeMood.globalKey) || '__global__',
    exists,
    stale,
    mood,
    tier: mood ? moodTierOf(mood.total) : null,
    friendTier,
    judge: { ...(judge || {}), present: judgePresent, file: judgeFile, live: liveJudge, error: judgeError },
    shadow: computeShadowStats(shadowLoad.stat, shadowLoad.items, nowMs, { recentLimit, range, explicitRange }),
    emotionStats: buildEmotionStats(shadowLoad.items, nowMs),
    warnings,
    moodSource,
    memoryAvailable: memorySnap.available,
    /* 契约 B 增量：旧字段零改动，只在末尾追加心智真源（已过服务端隐私闸）。 */
    innerState,
  };
}
