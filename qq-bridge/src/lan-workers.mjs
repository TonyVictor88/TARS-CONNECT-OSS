/**
 * P1-A · 重负载局域网互通节点（lan-workers.mjs）
 *
 * 登记同局域网里的重负载 Worker（视觉 / TTS / 看屏 / 手机工具 / 镜像备份），
 * 给 router / see / tts 一个「能不能借对面算力」的探测面。
 *
 * 契约边界（写死在这里，改之前先读）：
 *   ① Worker 调用**纯无状态**：只返回算力/抓帧/执行结果，绝不由待机节点本地改写
 *      `vivian/` 记忆或推进 `social-v2` 水位。本模块本身**没有任何 fs 写操作**，
 *      也没有「回调业务状态」的入口 —— 想写状态只能由调用方在拿到结果后自己决定。
 *   ② 单次探测强超时 <= 1500ms（硬上限，配置写大也不放宽）。
 *   ③ 不可达/超时/非 2xx 一律返回**降级状态**（degraded/unreachable + fallback），
 *      调用方据此回退本地或云端，绝不因为探测失败阻塞主流程。
 *
 * 本模块不 import 桥内任何东西，fetch 可注入，因此可以脱离 bridge.js 单测。
 */
import crypto from 'node:crypto';

export const LAN_PROBE_HARD_TIMEOUT_MS = 1500;
export const LAN_PROBE_DEFAULT_TIMEOUT_MS = 1200;

/** 默认登记表（端口来自任务书示例；主机可按部署覆盖）。 */
export const DEFAULT_LAN_WORKERS = Object.freeze([
  { id: 'lmc-vlm', label: '局域网视觉/推理', url: 'http://127.0.0.1:8080', healthPath: '/v1/models', capability: 'vision', fallback: 'local', weight: 'heavy' },
  { id: 'tts', label: '局域网 TTS', url: 'http://127.0.0.1:9881', healthPath: '/health', capability: 'tts', fallback: 'local', weight: 'heavy' },
  { id: 'see-peer', label: '对端看屏', url: 'http://127.0.0.1:3100', healthPath: '/api/lease', capability: 'see', fallback: 'local', weight: 'medium' },
  { id: 'phone-tools', label: '手机工具', url: 'http://127.0.0.1:3120', healthPath: '/health', capability: 'phone', fallback: 'local', weight: 'medium' },
  { id: 'mirror-backup', label: '镜像备份', url: 'http://127.0.0.1:9878', healthPath: '/health', capability: 'mirror', fallback: 'local', weight: 'light' }
]);

export const WORKER_STATUS = Object.freeze(['ok', 'degraded', 'unreachable']);

/* ------------------------------------------------------------------ */
/* W44 · PC 局域网重算力供给模板 + 手机侧登记表生成                       */
/* ------------------------------------------------------------------ */

/**
 * 重算力模板目录（PC 侧局域网供给侧）。
 *
 * 与 DEFAULT_LAN_WORKERS 的关系：
 *  - DEFAULT_LAN_WORKERS 是「本机回环 5 项」的历史默认，桥侧契约与既有单测依赖它保持 5 项，**不改**；
 *  - 本目录是「手机要借 PC 算力」时的扩展目录：6 类算力展开成 8 条登记
 *    （独立小模型占 8090 / 8084 / 8085 三档，其余各一条）。
 *
 * 铁律不变：本模块仍**零 fs 写操作**、单次探测硬上限 1500ms、不可达只回降级态。
 */
export const HEAVY_COMPUTE_CATALOG = Object.freeze([
  { id: 'lmc-vlm', label: '局域网视觉/推理（LMC 网关）', port: 8080, healthPath: '/v1/models', capability: 'vision', fallback: 'local', weight: 'heavy' },
  { id: 'tts', label: '局域网 TTS', port: 9881, healthPath: '/health', capability: 'tts', fallback: 'local', weight: 'heavy' },
  { id: 'standalone-llm-8090', label: 'PC 独立小模型 :8090', port: 8090, healthPath: '/v1/models', capability: 'llm', fallback: 'local', weight: 'heavy' },
  { id: 'standalone-llm-8084', label: 'PC 独立小模型 :8084', port: 8084, healthPath: '/v1/models', capability: 'llm', fallback: 'local', weight: 'heavy' },
  { id: 'standalone-llm-8085', label: 'PC 独立小模型 :8085', port: 8085, healthPath: '/v1/models', capability: 'llm', fallback: 'local', weight: 'heavy' },
  { id: 'pc-onebot', label: 'PC OneBot 出站', port: 3001, healthPath: '/health', capability: 'onebot', fallback: 'local', weight: 'medium' },
  { id: 'see-peer', label: '对端看屏', port: 3100, healthPath: '/api/lease', capability: 'see', fallback: 'local', weight: 'medium' },
  { id: 'mirror-backup', label: '镜像备份', port: 9878, healthPath: '/health', capability: 'mirror', fallback: 'local', weight: 'light' }
]);

const PRIVATE_V4_RE = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const MDNS_LOCAL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.local$/;

/**
 * 只放行私网 IPv4（10/8 · 172.16/12 · 192.168/16 · 127/8）与 `*.local`。
 * 公网地址、普通域名、带路径/引号/分号/空白等异常字符一律 false（防把主机串当命令或 URL 注入）。
 */
export function isPrivateLanHost(host) {
  const raw = typeof host === 'string' ? host.trim().toLowerCase() : '';
  if (raw === '' || raw.length > 253) return false;
  if (/[\s/\\?#@;'"`$]/.test(raw)) return false;
  if (MDNS_LOCAL_RE.test(raw)) return true;
  const m = PRIVATE_V4_RE.exec(raw);
  if (!m) return false;
  const o = [m[1], m[2], m[3], m[4]].map((s) => (/^\d{1,3}$/.test(s) ? Number(s) : -1));
  if (o.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = o;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 127;
}

/**
 * 一键生成「手机侧可直接探活的 lanWorkers 登记表」。
 *
 * @param {string} pcLanHost PC 的私网地址（192.168.x.x / 10.x / 172.16-31.x / 127.x / *.local）
 * @param {{ports?: number[], timeoutMs?: number}} [opts] 可选裁端口 / 收紧探测预算（仍被夹在 1500ms）
 * @returns {{ok: true, host: string, workers: object[], catalogSize: number}
 *          | {ok: false, error: 'invalid_host', detail: string, host: string, workers: []}}
 *
 * 纯内存计算：绝不抛、绝不写盘；非法主机只回结构化错误（workers 为空）。
 */
export function buildLanWorkersForPeer(pcLanHost, opts = {}) {
  const hostRaw = typeof pcLanHost === 'string' ? pcLanHost.trim() : '';
  if (!isPrivateLanHost(hostRaw)) {
    return {
      ok: false,
      error: 'invalid_host',
      detail: '只允许私网 IPv4（10/8、172.16/12、192.168/16、127/8）或 *.local，拒绝公网地址与异常字符',
      host: hostRaw,
      workers: []
    };
  }
  const host = hostRaw.toLowerCase();
  const ports = Array.isArray(opts.ports) && opts.ports.length > 0
    ? new Set(opts.ports.map((p) => Number(p)).filter((p) => Number.isInteger(p)))
    : null;
  const workers = HEAVY_COMPUTE_CATALOG
    .filter((t) => ports === null || ports.has(t.port))
    .map((t) => normalizeWorker({ ...t, url: `http://${host}:${t.port}`, timeoutMs: opts.timeoutMs }));
  return { ok: true, host, workers, catalogSize: HEAVY_COMPUTE_CATALOG.length };
}

const SAFE_ID_RE = /[^A-Za-z0-9._:-]/g;

export function sanitizeWorkerId(value) {
  return String(value ?? '').trim().slice(0, 64).replace(SAFE_ID_RE, '');
}

/** 归一化一条 Worker 登记：url 必须 http(s)，超时被夹到硬上限内。 */
export function normalizeWorker(raw, defaults = {}) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const id = sanitizeWorkerId(src.id ?? defaults.id);
  let url = String(src.url ?? defaults.url ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(url)) url = '';
  const timeoutMs = Math.min(
    LAN_PROBE_HARD_TIMEOUT_MS,
    Math.max(100, Number(src.timeoutMs ?? defaults.timeoutMs ?? LAN_PROBE_DEFAULT_TIMEOUT_MS))
  );
  return {
    id,
    label: String(src.label ?? defaults.label ?? id),
    url,
    healthPath: String(src.healthPath ?? defaults.healthPath ?? '/health').startsWith('/')
      ? String(src.healthPath ?? defaults.healthPath ?? '/health')
      : `/${String(src.healthPath ?? defaults.healthPath ?? 'health')}`,
    capability: String(src.capability ?? defaults.capability ?? 'generic'),
    fallback: String(src.fallback ?? defaults.fallback ?? 'local'),
    weight: String(src.weight ?? defaults.weight ?? 'medium'),
    timeoutMs
  };
}

/** 登记表归一化：id 去重（后者覆盖前者）、非法 url 的条目不参与探测但仍在列表里标记。 */
export function normalizeWorkerRegistry(raw) {
  const list = Array.isArray(raw) && raw.length ? raw : DEFAULT_LAN_WORKERS;
  const map = new Map();
  for (const item of list) {
    const w = normalizeWorker(item);
    if (!w.id) continue;
    map.set(w.id, w);
  }
  return [...map.values()];
}

/** 单条探测：强超时 + 非 2xx 降级 + 绝不抛。 */
export async function probeWorker(worker, { fetchImpl, timeoutMs } = {}) {
  const w = normalizeWorker(worker);
  const started = Date.now();
  const checkedAt = new Date(started).toISOString();
  const base = {
    id: w.id,
    label: w.label,
    url: w.url,
    capability: w.capability,
    fallback: w.fallback,
    weight: w.weight,
    checkedAt
  };
  if (!w.url) {
    return { ...base, status: 'unreachable', degraded: true, latencyMs: 0, error: '未配置合法 url' };
  }
  const f = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof f !== 'function') {
    return { ...base, status: 'unreachable', degraded: true, latencyMs: 0, error: '运行环境没有 fetch' };
  }
  const budget = Math.min(LAN_PROBE_HARD_TIMEOUT_MS, Math.max(100, Number(timeoutMs) || w.timeoutMs));
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, budget) : null;
  try {
    const res = await f(`${w.url}${w.healthPath}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller?.signal
    });
    const status = Number(res?.status) || 0;
    const latencyMs = Date.now() - started;
    if (status >= 200 && status < 300) {
      return { ...base, status: 'ok', degraded: false, latencyMs, httpStatus: status };
    }
    return {
      ...base,
      status: 'degraded',
      degraded: true,
      latencyMs,
      httpStatus: status,
      error: `HTTP ${status || '?'}`
    };
  } catch (error) {
    const latencyMs = Date.now() - started;
    const aborted = error?.name === 'AbortError' || /abort/i.test(String(error?.message ?? ''));
    return {
      ...base,
      status: 'unreachable',
      degraded: true,
      latencyMs,
      error: aborted ? `超时（>${budget}ms）` : String(error?.message ?? error)
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Worker 池。deps:
 *   workers     覆盖登记表（可选）
 *   fetchImpl   注入 fetch（可选，默认全局）
 *   timeoutMs   默认预算（仍会被夹到 1500ms）
 *   log         可选日志
 *
 * 明确：核心对象**不提供**任何写状态/写记忆的入口。probeAll 只读网络。
 */
export function createLanWorkersCore(deps = {}) {
  const registry = normalizeWorkerRegistry(deps.workers);
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : undefined;
  const defaultTimeout = Math.min(LAN_PROBE_HARD_TIMEOUT_MS, Math.max(100, Number(deps.timeoutMs) || LAN_PROBE_DEFAULT_TIMEOUT_MS));
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const lastSeen = new Map();
  // 只读观测计数：本模块对业务状态的唯一「写」就是这张内存表（进程退出即失）。
  const stats = { probes: 0, ok: 0, degraded: 0, unreachable: 0 };
  const probeId = () => `lp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

  /** 公开视图：不含令牌、不含内部实现。 */
  function list() {
    return registry.map(({ id, label, url, healthPath, capability, fallback, weight, timeoutMs }) => ({
      id, label, url, healthPath, capability, fallback, weight, timeoutMs,
      status: lastSeen.get(id)?.status ?? 'unknown',
      lastCheckedAt: lastSeen.get(id)?.checkedAt ?? null
    }));
  }

  async function probeOne(id, options = {}) {
    const worker = registry.find((w) => w.id === sanitizeWorkerId(id));
    if (!worker) return { ok: false, error: `未登记的 Worker：${id}` };
    const result = await probeWorker(worker, {
      fetchImpl,
      timeoutMs: options.timeoutMs ?? defaultTimeout
    });
    stats.probes += 1;
    stats[result.status] = (Number(stats[result.status]) || 0) + 1;
    lastSeen.set(result.id, result);
    if (result.degraded) log(`[lan] ${result.id} 降级：${result.error ?? result.status}`);
    return { ok: true, worker: result };
  }

  /** 并发探测全部；单个失败不影响其它。 */
  async function probeAll(options = {}) {
    const timeoutMs = Math.min(LAN_PROBE_HARD_TIMEOUT_MS, Math.max(100, Number(options.timeoutMs) || defaultTimeout));
    const probeToken = probeId();
    const settled = await Promise.all(registry.map(async (w) => {
      const result = await probeWorker(w, { fetchImpl, timeoutMs });
      stats.probes += 1;
      stats[result.status] = (Number(stats[result.status]) || 0) + 1;
      lastSeen.set(result.id, result);
      return result;
    }));
    const online = settled.filter((r) => r.status === 'ok');
    return {
      ok: true,
      probeToken,
      checkedAt: new Date().toISOString(),
      timeoutMs,
      workers: settled,
      online: online.map((r) => r.id),
      degraded: settled.filter((r) => r.status !== 'ok').map((r) => r.id),
      anyOnline: online.length > 0,
      // 所有能力都标好回退方向，调用方据此回退本地/云端，绝不空等。
      fallbacks: settled.map((r) => ({ id: r.id, capability: r.capability, reachable: r.status === 'ok', fallback: r.fallback }))
    };
  }

  /**
   * 按能力挑一个可用 Worker。找不到 / 全部降级 ⇒ 返回 `{ ok:false, degraded:true, fallback }`，
   * 调用方回退本地或云端；**绝不抛、绝不阻塞**。
   */
  async function resolve(capability, options = {}) {
    const need = String(capability ?? '').trim();
    const candidates = registry.filter((w) => !need || w.capability === need);
    if (!candidates.length) return { ok: false, degraded: true, fallback: 'local', error: `没有 ${need || '(任意)'} 能力的 Worker` };
    const results = await Promise.all(candidates.map((w) => probeWorker(w, { fetchImpl, timeoutMs: options.timeoutMs ?? defaultTimeout })));
    const hit = results.find((r) => r.status === 'ok');
    if (hit) return { ok: true, degraded: false, worker: hit };
    return {
      ok: false,
      degraded: true,
      fallback: candidates[0]?.fallback ?? 'local',
      error: results.map((r) => `${r.id}:${r.error ?? r.status}`).join('; ')
    };
  }

  return {
    list,
    probeOne,
    probeAll,
    resolve,
    get registry() { return registry.map((w) => ({ ...w })); },
    get stats() { return { ...stats }; },
    /** 供测试/审计断言：本模块不写业务状态。 */
    stateWrites: 0
  };
}
