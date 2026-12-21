/**
 * 对话级用量只读接口（P1-1）
 *  GET /api/tars/usage/recent-conversations?limit=10&lowCacheThreshold=0.5
 *
 * 用途：给 monitor 面板一张「最近对话花费 + 前缀缓存命中率」的紧凑表；
 * cacheHitRate 低于 lowCacheThreshold 的会话由前端标红，提示「提示词开头可能混入了动态时间戳」。
 *
 * 数据源两条：
 *  A 首选 —— 桥 3100（只连本机回环 http://127.0.0.1:3100，不带任何令牌头）
 *    - GET /api/tokens/summary：会话级 cost / steps / models / lastAt；
 *    - GET /api/tokens/recent：逐轮明细（时间倒序），每个 key 只取最近
 *      RECENT_TURNS_PER_CONVERSATION 轮聚合 token 桶与命中率。
 *    为什么不用 /api/tokens/turns?key=<key>：它必须带 key、一次只回单个会话的全量 turn，
 *    要让 N 个会话出数就得 N 次请求且每次回全量，首屏延迟不可接受；recent 一次请求
 *    就能拿回跨会话、时间倒序的样本，按 key 聚合更省。
 *  B 降级 —— <TARS_CONNECT_ROOT>\qq-bridge\state\token-usage.jsonl 尾部 200 行
 *    3100 不在听 / 超过 BRIDGE_TIMEOUT_MS / 返回异常 → 静默降级，响应仍是 ok:true（不给 500）。
 *    为什么只读尾部：整文件约 5.7MB / 2 万行，全读会把首屏 IO 与内存放大一个量级，而本接口
 *    只关心「最近」；尾部 200 行足够覆盖最近几轮，且 readTailLines 从文件末尾按 256KB 块
 *    回读，不会把整文件读进内存。读不到（文件缺失/被轮转）时返回空列表，仍 ok:true。
 *
 * 口径（与馆藏 PT-672 对齐）：
 *  - tokens = input + output；input = cacheMiss + cacheHit + cacheWrite；
 *  - cacheHitRate = cacheHit / (cacheMiss + cacheHit + cacheWrite)，分母为 0 时置 0（不给 NaN/Infinity）；
 *  - **绝不按 conversationRequestId / 单条 rid 去重**：一条 usage 记录 = 一次真实调用，直接累加
 *    （PT-672 实测：按 rid 去重会少算 19 倍）；
 *  - 但同一 (sessionKey, turn, step) 组内按 token 签名判重：组内 token 完全相同 ⇒ 同一调用的
 *    重复落盘，只留一条；各不相同 ⇒ 独立的多次调用（重试/多步），全部累加。
 *
 * 安全边界：
 *  - 出站只连本机回环，请求不带 x-agent-token（带该头会被桥 403，本接口也不持有令牌）；
 *  - 响应不回传服务端绝对路径（jsonl 路径 / ledger.file 一律不出）、不回传 token 与 sessionId；
 *  - GET 只读，不走写门（与 /api/system/action-log、/api/bridge/orchestrator/readiness 同先例）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TARS_CONNECT_ROOT } from '../data/local/paths.ts';
// 价目表真源与桥共用一份（qq-bridge/src/model-prices.js），不在此处另抄一份单价
import { DEFAULT_PRICE_TABLE, ratesAt, costOfBuckets } from '../../qq-bridge/src/model-prices.js';

/** 桥 3100 本机回环基址（出站边界只此一处）。 */
const BRIDGE_BASE = 'http://127.0.0.1:3100';
/** 桥请求超时：面板首屏不能被桥上抖动拖住，超时即降级读本地 jsonl。 */
const BRIDGE_TIMEOUT_MS = 1500;
/** 每个会话参与聚合的最近轮数（8–12 之间取 10）。 */
const RECENT_TURNS_PER_CONVERSATION = 10;
/** 向 summary 拉全部会话的上限（它按花费排序，必须取全再按时间排）。 */
const SUMMARY_FETCH_LIMIT = 50;
/** 向 recent 拉逐轮样本的条数上限（越大越能覆盖冷会话，单次响应仍然很小）。 */
const RECENT_FETCH_LIMIT = 500;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const DEFAULT_LOW_CACHE_THRESHOLD = 0.5;
/** 降级数据源：桥的 token 账本（只读尾部）。 */
const TOKEN_USAGE_JSONL = path.join(TARS_CONNECT_ROOT, 'qq-bridge', 'state', 'token-usage.jsonl');
const TAIL_LINES = 200;

export type UsageConversation = {
  sessionKey: string;
  label: string;
  triggerSource: string;
  model: string;
  steps: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cost: number;
  cacheHitRate: number;
  lowCacheAlert: boolean;
  ts: number;
};

export type AggregateUsageOptions = {
  limit: number;
  lowCacheThreshold: number;
};

type TokenBuckets = {
  cacheMiss: number;
  cacheHit: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** 405：带 Allow 头，口径与 bridge-ops.ts / index.ts 既有路由一致。 */
function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  res.writeHead(405, {
    'Content-Type': 'application/json; charset=utf-8',
    Allow: allow,
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', allow }, null, 2));
}

/** 非负整数化：非法/负数/非有限一律 0。 */
function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function emptyBuckets(): TokenBuckets {
  return { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 };
}

function totalOf(b: TokenBuckets): number {
  return b.cacheMiss + b.cacheHit + b.cacheWrite;
}

/** 命中率分母 = 全部输入桶；分母 0 时置 0（不允许 NaN/Infinity 漏进响应）。 */
function cacheHitRateOf(b: TokenBuckets): number {
  const denom = totalOf(b);
  if (!(denom > 0)) return 0;
  const rate = b.cacheHit / denom;
  return Math.min(1, Math.max(0, rate));
}

/** limit 缺省 10，夹在 1..50。 */
function clampLimit(value: unknown): number {
  if (value === null || value === undefined || value === '') return DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(n)));
}

/** lowCacheThreshold 缺省 0.5，取值域 (0,1]，非法一律回退 0.5。 */
function clampThreshold(value: unknown): number {
  if (value === null || value === undefined || value === '') return DEFAULT_LOW_CACHE_THRESHOLD;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 1) return DEFAULT_LOW_CACHE_THRESHOLD;
  return n;
}

/** 触发源：按 key 前缀推导，未知归 other。 */
function triggerSourceOf(sessionKey: string): string {
  const k = String(sessionKey || '');
  if (k.startsWith('group:')) return 'group';
  if (k.startsWith('private:')) return 'private';
  if (k.startsWith('internal:')) return 'internal';
  if (k.startsWith('console:')) return 'console';
  return 'other';
}

/** 人类可读短标签：只做前缀直译，key 原值仍由 sessionKey 字段保留；不回传 sessionId。 */
function labelOf(sessionKey: string): string {
  const k = String(sessionKey || '');
  const idx = k.indexOf(':');
  if (idx < 0) return k || '未知会话';
  const prefix = k.slice(0, idx);
  const rest = k.slice(idx + 1);
  switch (prefix) {
    case 'group':
      return `群 ${rest}`;
    case 'private':
      return `私聊 ${rest}`;
    case 'internal':
      return `内部 ${rest}`;
    case 'console':
      return '控制台';
    default:
      return `${prefix} ${rest}`;
  }
}

/**
 * JSONL 降级聚合（纯函数，便于单测）。
 *
 * 输入是 token-usage.jsonl 的行数组（可只给尾部若干行）；只认 k='turn' 的记录：
 * 'base' 是会话基线、'evict' 是淘汰快照，都不是一次真实调用，计进来会重复计费。
 *
 * @param lines 每行一个 JSON 对象
 * @param opts  limit 夹在 1..50；lowCacheThreshold 夹在 (0,1]
 */
export function aggregateJsonlUsage(
  lines: string[],
  opts: AggregateUsageOptions,
): UsageConversation[] {
  const limit = clampLimit(opts?.limit);
  const lowCacheThreshold = clampThreshold(opts?.lowCacheThreshold);

  type Acc = {
    key: string;
    buckets: TokenBuckets;
    cost: number;
    steps: number;
    model: string;
    modelTokens: number;
    ts: number;
    /** "turn:step" → 已计过的 token 签名集合（组内判重，见文件头口径） */
    seen: Map<string, Set<string>>;
  };

  const acc = new Map<string, Acc>();
  const list = Array.isArray(lines) ? lines : [];

  for (const raw of list) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (!line) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // 半行 / 坏行直接跳过：尾部读取的首行可能是截断的
    }
    if (!rec || typeof rec !== 'object') continue;
    if (rec.k !== 'turn') continue;
    const key = typeof rec.key === 'string' ? rec.key : '';
    if (!key) continue;
    const rawBuckets = rec.b;
    if (!rawBuckets || typeof rawBuckets !== 'object') continue;

    const b = rawBuckets as Record<string, unknown>;
    const buckets: TokenBuckets = {
      cacheMiss: num(b.cacheMiss),
      cacheHit: num(b.cacheHit),
      cacheWrite: num(b.cacheWrite),
      output: num(b.output),
      reasoning: num(b.reasoning),
    };
    const tsRaw = Number(rec.t);
    const ts = Number.isFinite(tsRaw) ? tsRaw : 0;
    const model = typeof rec.model === 'string' ? rec.model : '';

    const sig = `${buckets.cacheMiss}|${buckets.cacheHit}|${buckets.cacheWrite}|${buckets.output}|${buckets.reasoning}`;
    const groupId = `${rec.turn == null ? '' : String(rec.turn)}:${rec.step == null ? '' : String(rec.step)}`;

    let cell = acc.get(key);
    if (!cell) {
      cell = {
        key,
        buckets: emptyBuckets(),
        cost: 0,
        steps: 0,
        model: '',
        modelTokens: 0,
        ts: 0,
        seen: new Map(),
      };
      acc.set(key, cell);
    }
    let sigs = cell.seen.get(groupId);
    if (!sigs) {
      sigs = new Set<string>();
      cell.seen.set(groupId, sigs);
    }
    // 组内 token 完全相同 ⇒ 同一调用的重复落盘，只留一条；不同 ⇒ 独立调用，继续累加
    if (sigs.has(sig)) continue;
    sigs.add(sig);

    const priced = costOfBuckets(buckets, ratesAt(model, ts, DEFAULT_PRICE_TABLE));
    cell.cost += priced.total;

    cell.buckets.cacheMiss += buckets.cacheMiss;
    cell.buckets.cacheHit += buckets.cacheHit;
    cell.buckets.cacheWrite += buckets.cacheWrite;
    cell.buckets.output += buckets.output;
    cell.buckets.reasoning += buckets.reasoning;
    cell.steps += 1;

    const tokenCount = buckets.cacheMiss + buckets.cacheHit + buckets.cacheWrite + buckets.output;
    if (tokenCount > cell.modelTokens) {
      cell.model = model;
      cell.modelTokens = tokenCount;
    }
    if (ts > cell.ts) cell.ts = ts;
  }

  const out: UsageConversation[] = [];
  for (const cell of acc.values()) {
    const rate = cacheHitRateOf(cell.buckets);
    out.push({
      sessionKey: cell.key,
      label: labelOf(cell.key),
      triggerSource: triggerSourceOf(cell.key),
      model: cell.model,
      steps: cell.steps,
      inputTokens: totalOf(cell.buckets),
      cacheReadTokens: cell.buckets.cacheHit,
      outputTokens: cell.buckets.output,
      cost: cell.cost,
      cacheHitRate: rate,
      lowCacheAlert: rate < lowCacheThreshold,
      ts: cell.ts,
    });
  }
  out.sort((a, b) => b.ts - a.ts);
  return out.slice(0, limit);
}

/**
 * 从文件末尾按块回读，凑够 maxLines 行即停；只读尾部，不把整文件读进内存。
 * 没回读到文件头时首行可能是半行，直接丢掉（聚合侧也会跳过坏行）。
 */
function readTailLines(filePath: string, maxLines: number): string[] {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const chunkSize = 256 * 1024;
    const chunks: Buffer[] = [];
    let pos = size;
    let newlines = 0;
    while (pos > 0 && newlines <= maxLines) {
      const len = Math.min(chunkSize, pos);
      pos -= len;
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, pos);
      let found = 0;
      for (let i = 0; i < len; i += 1) {
        if (buf[i] === 0x0a) found += 1;
      }
      newlines += found;
      chunks.unshift(buf);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
    if (pos > 0 && lines.length > 0) lines.shift(); // 首行可能被截断
    return lines.slice(-maxLines);
  } finally {
    fs.closeSync(fd);
  }
}

async function fetchBridgeJson(pathAndQuery: string): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BRIDGE_TIMEOUT_MS);
  try {
    const res = await fetch(`${BRIDGE_BASE}${pathAndQuery}`, {
      method: 'GET',
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`bridge_status_${res.status}`);
    const body = (await res.json()) as unknown;
    if (!body || typeof body !== 'object') throw new Error('bridge_bad_body');
    return body as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

type BridgeRecentEntry = {
  time?: unknown;
  key?: unknown;
  model?: unknown;
  cacheMiss?: unknown;
  cacheHit?: unknown;
  cacheWrite?: unknown;
  output?: unknown;
  reasoning?: unknown;
  cost?: unknown;
};

type BridgeConversation = {
  key?: unknown;
  cost?: unknown;
  steps?: unknown;
  models?: unknown;
  lastAt?: unknown;
};

/**
 * 首选路径：summary 给会话级 cost/steps/models/lastAt，recent 给逐轮明细。
 * 每个 key 只取最近 RECENT_TURNS_PER_CONVERSATION 轮聚合 token 桶与命中率
 * （命中率是「最近前缀缓存状态」的告警口径，故不取全会话历史）。
 * summary 与 recent 的 key 取并集：只出现在 recent 的会话也算（cost 用逐轮 cost 累加）。
 *
 * 两处必须注意的坑（实测踩过）：
 *  1) summary 的 limit 按**花费**排序，不是按时间。若直接用 `?limit=<面板 limit>`，拿到的是
 *     「最贵的前 N 个」；本接口要的是「最近的后 N 个」，所以 summary 一律按上限 50 取全，
 *     本地按 ts 倒序后再截 limit。
 *  2) recent 返回的是全局时间倒序样本，活跃会话会把额度占满，冷会话可能一条都不在里面。
 *     此时 token 桶回落到 summary 的会话级 buckets，绝不返回全 0 的假数据
 *     （有逐轮样本就用最近 RECENT_TURNS_PER_CONVERSATION 轮，没有才回落到会话全量）。
 */
async function collectFromBridge(
  limit: number,
  lowCacheThreshold: number,
): Promise<UsageConversation[]> {
  const [summary, recent] = await Promise.all([
    fetchBridgeJson(`/api/tokens/summary?limit=${SUMMARY_FETCH_LIMIT}`),
    fetchBridgeJson(`/api/tokens/recent?limit=${RECENT_FETCH_LIMIT}`),
  ]);
  if (summary.ok !== true) throw new Error('bridge_summary_not_ok');
  if (recent.ok !== true) throw new Error('bridge_recent_not_ok');

  const entries = Array.isArray(recent.entries) ? (recent.entries as BridgeRecentEntry[]) : [];
  const convs = Array.isArray(summary.conversations)
    ? (summary.conversations as BridgeConversation[])
    : [];

  // recent 已按时间倒序：每个 key 收前 N 轮即可
  const perKey = new Map<string, BridgeRecentEntry[]>();
  for (const e of entries) {
    const key = typeof e.key === 'string' ? e.key : '';
    if (!key) continue;
    const bucket = perKey.get(key);
    if (!bucket) {
      perKey.set(key, [e]);
      continue;
    }
    if (bucket.length < RECENT_TURNS_PER_CONVERSATION) bucket.push(e);
  }

  const summaryByKey = new Map<string, BridgeConversation>();
  for (const c of convs) {
    const key = typeof c.key === 'string' ? c.key : '';
    if (key && !summaryByKey.has(key)) summaryByKey.set(key, c);
  }

  const keys = new Set<string>([...summaryByKey.keys(), ...perKey.keys()]);
  const out: UsageConversation[] = [];

  for (const key of keys) {
    const summaryConv = summaryByKey.get(key);
    const recentEntries = perKey.get(key) || [];

    const buckets = emptyBuckets();
    let recentCost = 0;
    let recentModel = '';
    let recentModelTokens = 0;
    let recentTs = 0;
    for (const e of recentEntries) {
      const cacheMiss = num(e.cacheMiss);
      const cacheHit = num(e.cacheHit);
      const cacheWrite = num(e.cacheWrite);
      const output = num(e.output);
      buckets.cacheMiss += cacheMiss;
      buckets.cacheHit += cacheHit;
      buckets.cacheWrite += cacheWrite;
      buckets.output += output;
      buckets.reasoning += num(e.reasoning);
      const c = Number(e.cost);
      if (Number.isFinite(c)) recentCost += c;
      const eTs = Number(e.time);
      if (Number.isFinite(eTs) && eTs > recentTs) recentTs = eTs;
      const tokens = cacheMiss + cacheHit + cacheWrite + output;
      if (tokens > recentModelTokens) {
        recentModelTokens = tokens;
        recentModel = typeof e.model === 'string' ? e.model : '';
      }
    }

    // 有逐轮样本 → 最近 10 轮口径；冷会话在 recent 里可能一条都没有 → 回落 summary 会话级 buckets
    let chosen = buckets;
    if (recentEntries.length === 0 && summaryConv) {
      const sb = summaryConv.buckets;
      if (sb && typeof sb === 'object') {
        const s = sb as Record<string, unknown>;
        chosen = {
          cacheMiss: num(s.cacheMiss),
          cacheHit: num(s.cacheHit),
          cacheWrite: num(s.cacheWrite),
          output: num(s.output),
          reasoning: num(s.reasoning),
        };
      }
    }

    const rate = cacheHitRateOf(chosen);
    const models = summaryConv && Array.isArray(summaryConv.models) ? summaryConv.models : [];
    const model = models.length > 0 && typeof models[0] === 'string' ? models[0] : recentModel;
    const summaryCost = summaryConv ? Number(summaryConv.cost) : NaN;
    const cost = Number.isFinite(summaryCost) ? summaryCost : recentCost;
    const summarySteps = summaryConv ? num(summaryConv.steps) : 0;
    const summaryTs = summaryConv ? Number(summaryConv.lastAt) : NaN;
    const ts = Number.isFinite(summaryTs) && summaryTs > 0 ? summaryTs : recentTs;

    out.push({
      sessionKey: key,
      label: labelOf(key),
      triggerSource: triggerSourceOf(key),
      model,
      steps: summarySteps > 0 ? summarySteps : recentEntries.length,
      inputTokens: totalOf(chosen),
      cacheReadTokens: chosen.cacheHit,
      outputTokens: chosen.output,
      cost,
      cacheHitRate: rate,
      lowCacheAlert: rate < lowCacheThreshold,
      ts,
    });
  }

  out.sort((a, b) => b.ts - a.ts);
  return out.slice(0, limit);
}

/**
 * GET /api/tars/usage/recent-conversations?limit=10&lowCacheThreshold=0.5
 * 只读：不走写门；非 GET/HEAD → 405 + Allow。
 * 首选桥 3100，失败静默降级读本地 jsonl 尾部；两条都不可用也返回 ok:true + 空列表。
 */
export async function handleUsageRecentConversations(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    sendMethodNotAllowed(res, 'GET, HEAD');
    return;
  }

  let searchParams: URLSearchParams;
  try {
    searchParams = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
  } catch {
    searchParams = new URLSearchParams();
  }
  const limit = clampLimit(searchParams.get('limit'));
  const lowCacheThreshold = clampThreshold(searchParams.get('lowCacheThreshold'));

  let conversations: UsageConversation[] | null = null;
  try {
    conversations = await collectFromBridge(limit, lowCacheThreshold);
  } catch {
    conversations = null; // 桥离线 / 超时 / 返回异常，一律静默降级，不改写成 5xx
  }

  if (conversations === null) {
    try {
      conversations = aggregateJsonlUsage(readTailLines(TOKEN_USAGE_JSONL, TAIL_LINES), {
        limit,
        lowCacheThreshold,
      });
    } catch {
      conversations = []; // 文件缺失/不可读：仍 ok:true，前端按空态处理
    }
  }

  sendJson(res, 200, { ok: true, lowCacheThreshold, conversations });
}
