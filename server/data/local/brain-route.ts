/**
 * W248-C · VIVIAN 全本地化接管状态机（单一事实源 SSOT）
 *
 * 四态语义：
 *  - CLOUD_PRIMARY：默认态（冷启动永远回此态或按持久化快照；绝不因 :8080 在线就自动切本地）。
 *  - LOCAL_LMC_ACTIVE：仅由人工显式切换且 :8080/v1/models 探活通过后进入；
 *    低功耗覆写为 lmc (:8080 / LMC CHAT)，云端预算记 0，暂停 :8085 保活。
 *  - LOCAL_SPLIT_ACTIVE：本地大小脑分离态（人工显式切换且 :8080 主脑 + 独立小脑 :8085 就绪后进入）；
 *    主对话走 :8080 (LMC CHAT)，门控/低功耗等短旁路走独立小模型 (:8085)，互不抢槽。
 *  - CLOUD_FALLBACK_LATCHED：LMC 掉线 / 连续失败触发熔断兜底回云并还原 lowPower 快照，
 *    锁存在云端不自动反复横跳，等待人工再次切换。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STANDALONE_PORTS, startStandaloneModel, stopStandaloneAndWait } from './standalone-llm.ts';

export type BrainRouteStateName =
  | 'CLOUD_PRIMARY'
  | 'LOCAL_LMC_ACTIVE'
  | 'LOCAL_SPLIT_ACTIVE'
  | 'CLOUD_FALLBACK_LATCHED';
export type BrainMode = 'cloud' | 'cloud_merged' | 'local_lmc' | 'local_split';
export type LmcTier = string;

export interface CloudModelConfig {
  provider: string;
  model: string;
  reasoningEffort?: string | null;
}

export interface SavedLowPowerSnapshot {
  mode: string;
  profile: string;
  localModel: string;
  baseURL: string;
  model: string;
}

export interface BrainRouteHistoryEntry {
  at: string;
  from: BrainRouteStateName;
  to: BrainRouteStateName;
  ok: boolean;
  tier: LmcTier | null;
  models: string[];
  reason: string;
  error: string | null;
}

export const BRAIN_ROUTE_HISTORY_MAX = 20;

type StepStatus = 'pending' | 'ok' | 'skipped' | 'failed';
type Transition = {
  id: string;
  target: BrainMode;
  phase: 'switching' | 'confirmed' | 'failed';
  rotate: StepStatus;
  vivian: StepStatus;
  bridge: StepStatus;
  cleanupError?: string;
};

function readTransition(value: unknown): Transition | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { id, target, phase, rotate, vivian, bridge, cleanupError } = value as Transition;
  if (typeof id !== 'string' || !['cloud', 'cloud_merged', 'local_lmc', 'local_split'].includes(target)
    || !['switching', 'confirmed', 'failed'].includes(phase)) return undefined;
  const step = (s: StepStatus) => (['ok', 'failed', 'skipped'].includes(s) ? s : 'pending');
  return { id, target, phase, rotate: step(rotate), vivian: step(vivian), bridge: step(bridge),
    ...(typeof cleanupError === 'string' ? { cleanupError } : {}) };
}

export interface BrainRouteRecord {
  transition?: Transition;
  state: BrainRouteStateName;
  desired: BrainMode;
  effective: BrainMode;
  splitCerebellum: boolean;
  tier: LmcTier | null;
  lmcModels: string[];
  standalonePort?: number | null;
  standaloneModel?: string | null;
  savedLowPower: SavedLowPowerSnapshot | null;
  lastReason: string;
  lastError: string | null;
  updatedAt: string;
  history: BrainRouteHistoryEntry[];
}

export interface LmcGatewayProbe {
  online: boolean;
  hasLmcChat: boolean;
  models: string[];
  tier: LmcTier;
  maxModelLen: number | null;
  error: string | null;
}

export interface BrainRouteDeps {
  stateFilePath?: string;
  configFilePath?: string;
  lmcBaseUrl?: string;
  bridgeBaseUrl?: string;
  vivianBaseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const DEFAULT_STATE_FILE = join(ROOT, 'state', 'vivian-brain-route.json');
const DEFAULT_CONFIG_FILE = join(ROOT, 'qq-bridge', 'config.json');
const DEFAULT_LMC_BASE = 'http://127.0.0.1:8080';
const DEFAULT_BRIDGE_BASE = 'http://127.0.0.1:3100';
const DEFAULT_VIVIAN_BASE = 'http://127.0.0.1:3220';
const PROBE_TIMEOUT_MS = 8000;
const MONITOR_MISS_ROUNDS_TO_LATCH = 2;

export function defaultBrainRouteRecord(nowIso = new Date().toISOString()): BrainRouteRecord {
  return {
    state: 'CLOUD_PRIMARY',
    desired: 'cloud',
    effective: 'cloud',
    splitCerebellum: true,
    tier: null,
    lmcModels: [],
    standalonePort: null,
    standaloneModel: null,
    savedLowPower: null,
    lastReason: 'default_cloud_primary',
    lastError: null,
    updatedAt: nowIso,
    history: [],
  };
}

function appendHistory(
  prev: BrainRouteRecord,
  entry: BrainRouteHistoryEntry,
): BrainRouteHistoryEntry[] {
  const base = Array.isArray(prev.history) ? prev.history : [];
  return [...base, entry].slice(-BRAIN_ROUTE_HISTORY_MAX);
}

function normalizeSnapshot(raw: unknown): SavedLowPowerSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  return {
    mode: typeof o.mode === 'string' && o.mode ? o.mode : 'vrr',
    profile: typeof o.profile === 'string' && o.profile ? o.profile : 'standalone',
    localModel: typeof o.localModel === 'string' ? o.localModel : '',
    baseURL: typeof o.baseURL === 'string' && o.baseURL ? o.baseURL : 'http://127.0.0.1:8085/v1',
    model: typeof o.model === 'string' && o.model ? o.model : 'auto',
  };
}

export function readBrainRouteState(deps: BrainRouteDeps = {}): BrainRouteRecord {
  const file = deps.stateFilePath ?? DEFAULT_STATE_FILE;
  if (!existsSync(file)) return defaultBrainRouteRecord((deps.now ?? (() => new Date()))().toISOString());
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Partial<BrainRouteRecord>;
    const state: BrainRouteStateName =
      raw.state === 'LOCAL_LMC_ACTIVE' || raw.state === 'LOCAL_SPLIT_ACTIVE' || raw.state === 'CLOUD_FALLBACK_LATCHED'
        ? raw.state
        : 'CLOUD_PRIMARY';
    const desired: BrainMode =
      raw.desired === 'local_lmc' || raw.desired === 'local_split' || raw.desired === 'cloud_merged'
        ? raw.desired
        : 'cloud';
    const effective: BrainMode =
      state === 'LOCAL_LMC_ACTIVE'
        ? 'local_lmc'
        : state === 'LOCAL_SPLIT_ACTIVE'
          ? 'local_split'
          : (desired === 'cloud_merged' ? 'cloud_merged' : 'cloud');
    const splitCerebellum: boolean = typeof raw.splitCerebellum === 'boolean'
      ? raw.splitCerebellum
      : (effective === 'local_split' || effective === 'cloud');
    return {
      state,
      transition: readTransition(raw.transition),
      desired,
      effective,
      splitCerebellum,
      tier: typeof raw.tier === 'string' && raw.tier.trim() ? raw.tier.trim().toLowerCase() : null,
      lmcModels: Array.isArray(raw.lmcModels) ? raw.lmcModels.map(String).filter(Boolean) : [],
      standalonePort: typeof raw.standalonePort === 'number' && Number.isFinite(raw.standalonePort) ? raw.standalonePort : null,
      standaloneModel: typeof raw.standaloneModel === 'string' && raw.standaloneModel.trim() ? raw.standaloneModel.trim() : null,
      savedLowPower: normalizeSnapshot(raw.savedLowPower),
      lastReason: typeof raw.lastReason === 'string' ? raw.lastReason : '',
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      history: Array.isArray(raw.history)
        ? raw.history.slice(-BRAIN_ROUTE_HISTORY_MAX).map((h) => ({
            at: typeof h?.at === 'string' ? h.at : '',
            from: (h?.from as BrainRouteStateName) || 'CLOUD_PRIMARY',
            to: (h?.to as BrainRouteStateName) || 'CLOUD_PRIMARY',
            ok: Boolean(h?.ok),
            tier: typeof h?.tier === 'string' && h.tier.trim() ? h.tier.trim().toLowerCase() : null,
            models: Array.isArray(h?.models) ? h.models.map(String) : [],
            reason: typeof h?.reason === 'string' ? h.reason : '',
            error: typeof h?.error === 'string' ? h.error : null,
          }))
        : [],
    };
  } catch {
    return defaultBrainRouteRecord((deps.now ?? (() => new Date()))().toISOString());
  }
}

export function writeBrainRouteState(record: BrainRouteRecord, deps: BrainRouteDeps = {}): void {
  const file = deps.stateFilePath ?? DEFAULT_STATE_FILE;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

export function readBridgeConsoleToken(deps: BrainRouteDeps = {}): string {
  const cfgPath = deps.configFilePath ?? DEFAULT_CONFIG_FILE;
  try {
    if (existsSync(cfgPath)) {
      const raw = JSON.parse(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
      const t = raw.consoleToken;
      if (typeof t === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(t.trim())) return t.trim();
    }
  } catch {}
  try {
    const fallback = join(dirname(cfgPath), 'state', 'console-token');
    if (existsSync(fallback)) {
      const v = readFileSync(fallback, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{16,128}$/.test(v)) return v;
    }
  } catch {}
  return '';
}

function buildBridgeHeaders(deps: BrainRouteDeps, extra?: Record<string, string>): Record<string, string> {
  const token = readBridgeConsoleToken(deps);
  return {
    ...(token ? { 'x-console-token': token } : {}),
    ...(extra ?? {}),
  };
}

export function readConfiguredCloudModel(deps: BrainRouteDeps = {}): CloudModelConfig | null {
  const cfgPath = deps.configFilePath ?? DEFAULT_CONFIG_FILE;
  try {
    if (!existsSync(cfgPath)) return null;
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const dsh = raw.dsh && typeof raw.dsh === 'object' ? (raw.dsh as Record<string, unknown>) : null;
    if (!dsh) return null;
    const provider = typeof dsh.provider === 'string' ? dsh.provider.trim() : '';
    const model = typeof dsh.model === 'string' ? dsh.model.trim() : '';
    if (!provider || !model || provider.toLowerCase() === 'lmc') return null;
    const effort = typeof dsh.reasoningEffort === 'string' && dsh.reasoningEffort.trim()
      ? dsh.reasoningEffort.trim().toLowerCase()
      : null;
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
  } catch {
    return null;
  }
}

export function readCurrentLowPowerSnapshot(deps: BrainRouteDeps = {}): SavedLowPowerSnapshot {
  const cfgPath = deps.configFilePath ?? DEFAULT_CONFIG_FILE;
  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const sv2 = (raw.socialV2 && typeof raw.socialV2 === 'object' ? raw.socialV2 : {}) as Record<string, unknown>;
    const lp = normalizeSnapshot(sv2.lowPower);
    if (lp) return lp;
  } catch {}
  return {
    mode: 'vrr',
    profile: 'standalone',
    localModel: 'standalone:8085',
    baseURL: 'http://127.0.0.1:8085/v1',
    model: 'auto',
  };
}

function formatContextTier(tokens: number): string {
  if (tokens >= 1024) return `${Math.round(tokens / 1024)}k`;
  return `${Math.round(tokens)}`;
}

export function inferLmcTierFromModels(payload: unknown): { models: string[]; tier: LmcTier; maxModelLen: number | null } {
  const data = payload && typeof payload === 'object' ? (payload as Record<string, unknown>).data : null;
  const rows = Array.isArray(data) ? data : [];
  const models: string[] = [];
  let maxLen: number | null = null;
  let explicitTier: string | null = null;
  let idTier: string | null = null;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const lmcTier = typeof item.lmc_tier === 'string' ? item.lmc_tier.trim() : '';
    if (lmcTier && !explicitTier) {
      const m = lmcTier.match(/(\d+k)/i);
      if (m) explicitTier = m[1].toLowerCase();
    }
    if (id) {
      models.push(id);
      if (!idTier) {
        const m = id.match(/(\d+k)/i);
        if (m) idTier = m[1].toLowerCase();
      }
    }
    const lenCandidate = Number(item.max_model_len ?? item.context_length ?? item.n_ctx ?? NaN);
    if (Number.isFinite(lenCandidate) && lenCandidate > 0) {
      maxLen = maxLen === null ? lenCandidate : Math.max(maxLen, lenCandidate);
    }
  }
  const tier: LmcTier =
    maxLen !== null && maxLen > 0
      ? formatContextTier(maxLen)
      : (explicitTier ?? idTier ?? '256k');
  return { models, tier, maxModelLen: maxLen };
}

async function probeLmcGatewayOnce(
  fetchFn: typeof fetch,
  base: string,
  parent: AbortSignal | undefined,
  timeoutMs: number,
): Promise<LmcGatewayProbe> {
  const ac = new AbortController();
  const signal = parent ? AbortSignal.any([ac.signal, parent]) : ac.signal;
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}/v1/models`, { signal });
    signal.throwIfAborted();
    if (!res.ok) {
      return { online: false, hasLmcChat: false, models: [], tier: '256k', maxModelLen: null, error: `HTTP ${res.status}` };
    }
    const body = await res.json();
    signal.throwIfAborted();
    const { models, tier, maxModelLen } = inferLmcTierFromModels(body);
    const hasLmcChat = models.includes('LMC CHAT') || models.length > 0;
    return {
      online: true,
      hasLmcChat,
      models,
      tier,
      maxModelLen,
      error: hasLmcChat ? null : 'no_models_loaded',
    };
  } catch (error) {
    return {
      online: false,
      hasLmcChat: false,
      models: [],
      tier: '256k',
      maxModelLen: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

type ProbeOptions = {
  signal?: AbortSignal;
  deadline?: number;
  fast?: boolean;
  sample?: (probe: LmcGatewayProbe) => void;
};

function retryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
    if (signal?.aborted) finish();
  });
}

export async function probeLmcGateway(deps: BrainRouteDeps = {}, opts: ProbeOptions = {}): Promise<LmcGatewayProbe> {
  const fetchFn = deps.fetchImpl ?? fetch;
  const base = (deps.lmcBaseUrl ?? DEFAULT_LMC_BASE).replace(/\/+$/, '');
  const fast = opts.fast === true;
  const maxAttempts = (deps.fetchImpl || fast) ? 1 : 3;
  const perAttemptTimeout = fast ? 1200 : PROBE_TIMEOUT_MS;
  const remaining = () => (opts.deadline ?? Infinity) - Date.now();
  let last: LmcGatewayProbe = { online: false, hasLmcChat: false, models: [], tier: '256k', maxModelLen: null, error: 'probe_timeout' };
  for (let attempt = 1; attempt <= maxAttempts && !opts.signal?.aborted && remaining() > 0; attempt++) {
    last = await probeLmcGatewayOnce(fetchFn, base, opts.signal, Math.min(perAttemptTimeout, remaining()));
    if (opts.signal?.aborted || remaining() <= 0) break;
    opts.sample?.(last);
    if (last.online && last.hasLmcChat) break;
    if (attempt < maxAttempts) await retryDelay(Math.min(2500, remaining()), opts.signal);
  }
  return last;
}

// W248 原有的启动/状态刷新探测共享一次后台任务。读取只等待首样本，不能被重试和切换占满。
export function createBrainRouteMonitor(deps: BrainRouteDeps = {}, warn: (detail: string) => void = console.warn) {
  const controller = new AbortController();
  const { signal } = controller;
  let last: LmcGatewayProbe | null = null;
  let observedAt: number | null = null;
  let first: Promise<void> | null = null;
  let missRounds = 0;

  function refresh() {
    if (signal.aborted || first || (observedAt !== null && Date.now() - observedAt < 1000)) return;
    const initial = readBrainRouteState(deps);
    const deadline = Date.now() + 34_000; // 三次 8s 探测和两次 2.5s 退避，含调度余量
    let ready!: () => void;
    first = new Promise<void>((resolve) => { ready = resolve; });
    void probeLmcGateway(deps, {
      signal, deadline,
      sample(probe) {
        last = probe;
        observedAt = Date.now();
        ready();
      },
    }).then(async (probe) => {
      if (probe.online && probe.hasLmcChat) {
        missRounds = 0;
        return;
      }
      if (signal.aborted || Date.now() >= deadline || switchInFlight || initial.effective === 'cloud'
        || (initial.transition && initial.transition.phase !== 'confirmed')) return;
      const current = readBrainRouteState(deps);
      // 跨手动切换、重载或进程重启的旧结果不能据以回退。
      if (initial.transition?.id !== current.transition?.id || initial.updatedAt !== current.updatedAt
        || initial.state !== current.state) return;
      missRounds += 1;
      if (missRounds < MONITOR_MISS_ROUNDS_TO_LATCH) {
        warn(`LMC 探活暂不可达（${missRounds}/${MONITOR_MISS_ROUNDS_TO_LATCH}），暂不熔断回云`);
        return;
      }
      missRounds = 0;
      const out = await reconcileBrainRouteOnProbe(probe, deps);
      if (out.record.transition?.phase === 'failed') warn(out.record.lastError || '脑路由回退未确认');
    }).catch(() => {
      if (!signal.aborted) warn('脑路由后台探测或协调失败，请检查路由状态文件');
    }).finally(() => { first = null; ready(); });
  }

  async function read() {
    refresh();
    if (first && !last) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([first, new Promise<void>((resolve) => { timer = setTimeout(resolve, 1100); })]);
      } finally {
        clearTimeout(timer);
      }
    }
    const probe = last ?? { online: false, hasLmcChat: false, models: [], tier: '256k', maxModelLen: null, error: 'pending' };
    return {
      ...readBrainRouteState(deps),
      lmcProbe: { ...probe, checking: !!first, observedAt: observedAt === null ? null : new Date(observedAt).toISOString() },
    };
  }

  return { read, refresh, dispose: () => controller.abort() };
}

async function postJsonSafe(
  fetchFn: typeof fetch,
  url: string,
  payload: Record<string, unknown>,
  headers: Record<string, string> = {},
  timeoutMs = 3000,
): Promise<{ ok: boolean; status: number; error: string | null }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    const body = await res.json().catch(() => null) as Record<string, unknown> | null;
    // 旧端只返回 ok。新版若回显了实际路由，还必须与请求一致。
    if (body?.ok !== true || (payload.effective && (
      (body.effective != null && body.effective !== payload.effective)
      || (typeof body.state === 'string' && body.state !== payload.state)
      || (body.active != null && body.active !== (payload.effective !== 'cloud'))
    ))) {
      return { ok: false, status: res.status, error: '无有效的业务确认或确认路由不一致' };
    }
    return { ok: true, status: res.status, error: null };
  } catch (error) {
    return { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** 根据本地模型上下文窗口计算云切本地前的安全压缩阈值；< 256K（262144）的会话不强行轮转。 */
export function computePreSwitchCompactThreshold(maxModelLen: number | null): number {
  if (typeof maxModelLen === 'number' && Number.isFinite(maxModelLen) && maxModelLen > 0) {
    if (maxModelLen >= 262_144) return 262_144;
    return Math.max(16_384, Math.floor(maxModelLen * 0.85));
  }
  return 262_144;
}

type SwitchResult = { ok: boolean; record: BrainRouteRecord; probe?: LmcGatewayProbe; error?: string; detail?: string };
let switchInFlight: Promise<SwitchResult> | null = null;

export async function switchBrainRoute(
  targetMode: BrainMode,
  deps: BrainRouteDeps = {},
  options: { reason?: string; bridgeHeaders?: Record<string, string> } = {},
): Promise<{ ok: boolean; record: BrainRouteRecord; probe?: LmcGatewayProbe; error?: string; detail?: string }> {
  const deadline = Date.now() + 31_000;
  const prevFlight = switchInFlight;
  const currentFlight = (async () => {
    if (prevFlight) {
      try { await prevFlight; } catch {}
    }
    return switchBrainRouteImpl(targetMode, deps, options, deadline);
  })();
  switchInFlight = currentFlight;
  try {
    return await currentFlight;
  } finally {
    if (switchInFlight === currentFlight) switchInFlight = null;
  }
}

const DEFAULT_SPLIT_SMALL_MODEL = 'gemma-4-e4b-q4_k_m';
const DEFAULT_SPLIT_SMALL_PORT = 8085;

async function probeStandaloneEndpoint(
  fetchFn: typeof fetch,
  port: number,
): Promise<{ port: number; model: string } | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 800);
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/v1/models`, { signal: ac.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    const model = String(body?.data?.[0]?.id ?? '').trim();
    return model ? { port, model } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureSplitSmallBrain(
  fetchFn: typeof fetch,
): Promise<{ ok: true; port: number; model: string } | { ok: false; detail: string }> {
  const orderedPorts = [DEFAULT_SPLIT_SMALL_PORT, ...STANDALONE_PORTS.filter((p) => p !== DEFAULT_SPLIT_SMALL_PORT)];
  for (const port of orderedPorts) {
    const hit = await probeStandaloneEndpoint(fetchFn, port);
    if (hit) return { ok: true, ...hit };
  }
  const started = await startStandaloneModel({
    model: DEFAULT_SPLIT_SMALL_MODEL,
    port: DEFAULT_SPLIT_SMALL_PORT,
  });
  if (!started.ok) {
    return {
      ok: false,
      detail: started.detail || `独立小脑模型 ${DEFAULT_SPLIT_SMALL_MODEL} 启动失败（${started.error ?? 'unknown'}）`,
    };
  }
  const port = started.port ?? DEFAULT_SPLIT_SMALL_PORT;
  const loaded = await probeStandaloneEndpoint(fetchFn, port);
  if (!loaded) return { ok: false, detail: '独立小脑已请求启动，模型尚未就绪。请确认模型列表后重试' };
  return { ok: true, ...loaded };
}

async function switchBrainRouteImpl(
  targetMode: BrainMode,
  deps: BrainRouteDeps,
  options: { reason?: string; bridgeHeaders?: Record<string, string>; fallback?: boolean },
  deadline: number,
): Promise<SwitchResult> {
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const prev = readBrainRouteState(deps);
  if (Date.now() >= deadline) return { ok: false, record: prev, error: 'switch_expired', detail: '排队已超时，未开始切换' };
  const fetchFn = deps.fetchImpl ?? fetch;
  const bridgeBase = (deps.bridgeBaseUrl ?? DEFAULT_BRIDGE_BASE).replace(/\/+$/, '');
  const vivianBase = (deps.vivianBaseUrl ?? DEFAULT_VIVIAN_BASE).replace(/\/+$/, '');
  const local = targetMode === 'local_lmc' || targetMode === 'local_split';
  const fallback = options.fallback === true;
  const splitCerebellum = fallback
    ? prev.splitCerebellum
    : (targetMode === 'local_split' || targetMode === 'cloud');
  const cloudModel = readConfiguredCloudModel(deps);
  const reason = options.reason ?? (local ? 'manual_switch_' + targetMode : (splitCerebellum ? 'manual_switch_cloud' : 'manual_switch_cloud_merged'));
  const nextState: BrainRouteStateName = local
    ? (targetMode === 'local_split' ? 'LOCAL_SPLIT_ACTIVE' : 'LOCAL_LMC_ACTIVE')
    : (fallback ? 'CLOUD_FALLBACK_LATCHED' : 'CLOUD_PRIMARY');
  // 手动跨云端边界须先轮转。原有的故障兜底不依赖轮转，仍需两端确认。
  const wasLocal = prev.effective === 'local_lmc' || prev.effective === 'local_split';
  const rotate = !fallback && local !== wasLocal;
  const transition: Transition = {
    id: randomUUID(), target: targetMode, phase: 'switching',
    rotate: rotate ? 'pending' : 'skipped', vivian: 'pending', bridge: 'pending',
  };
  const desired = fallback ? prev.effective : targetMode;
  const pending: BrainRouteRecord = {
    ...prev, transition, desired, lastReason: reason, lastError: null, updatedAt: nowIso,
  };
  let probe: LmcGatewayProbe | undefined;
  let standalonePort: number | null = null;
  let standaloneModel: string | null = null;
  function failed(error: string, detail: string): SwitchResult {
    transition.phase = 'failed';
    const record = {
      ...pending, lastError: detail,
      history: appendHistory(prev, {
        at: nowIso, from: prev.state, to: prev.state, ok: false, reason, error: detail,
        tier: probe?.online ? probe.tier : null, models: probe?.models ?? [],
      }),
    };
    writeBrainRouteState(record, deps);
    return { ok: false, record, probe, error, detail };
  }
  writeBrainRouteState(pending, deps);
  if (local) {
    probe = await probeLmcGateway(deps, { deadline });
    if (Date.now() >= deadline) return failed('switch_expired', '主脑探测超时');
    if (!probe.online || !probe.hasLmcChat) {
      return failed('lmc_unavailable', probe.error ?? 'LMC :8080 未在线或未加载模型');
    }
    if (targetMode === 'local_split') {
      const small = await ensureSplitSmallBrain(fetchFn);
      if (!small.ok) return failed('standalone_unavailable', small.detail);
      standalonePort = small.port;
      standaloneModel = small.model;
    }
  } else if (splitCerebellum && !fallback && !deps.fetchImpl) {
    // 仅在真实运行环境按需恢复 :8085（单测注入 fetchImpl 时不触碰真实进程）
    const small = await ensureSplitSmallBrain(fetchFn);
    if (small.ok) {
      standalonePort = small.port;
      standaloneModel = small.model;
    }
  }
  const snapshot = prev.savedLowPower ?? readCurrentLowPowerSnapshot(deps);
  const threshold = local ? computePreSwitchCompactThreshold(probe?.maxModelLen ?? null) : 100;
  const wireEffective: BrainMode = local ? targetMode : 'cloud';
  const route = {
    state: nextState,
    effective: wireEffective,
    splitCerebellum,
    tier: probe?.tier ?? null,
    ...(local ? { standalonePort, standaloneModel } : (splitCerebellum ? { standalonePort: standalonePort ?? prev.standalonePort ?? 8085, standaloneModel: standaloneModel ?? prev.standaloneModel ?? null } : {})),
  };
  const steps: Array<{
    key: 'rotate' | 'vivian' | 'bridge'; url: string; payload: Record<string, unknown>; timeoutMs: number;
  }> = [];
  if (rotate) steps.push({
    key: 'rotate', url: vivianBase + '/api/vivian/rotate-rooms', timeoutMs: 35_000,
    payload: { force: false, tokenThreshold: threshold, includeMaster: true,
      reason: local ? 'pre_local_switch_cloud_compact' : 'pre_cloud_switch_local_tool_guard' },
  });
  steps.push({
    key: 'vivian', url: vivianBase + '/api/vivian/brain-route', timeoutMs: 3000,
    payload: { ...route, cloudModel, maxModelLen: probe?.maxModelLen, lmcModels: probe?.models ?? [] },
  }, {
    key: 'bridge', url: bridgeBase + '/api/socialV2/brain-route', timeoutMs: local ? 15_000 : 3000,
    payload: { ...route, savedLowPower: snapshot, ...(local ? { compactSessions: rotate, tokenThreshold: threshold } : {}) },
  });
  for (const { key, url, payload, timeoutMs } of steps) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return failed('switch_expired', key + ' 前已超时，请核对已完成步骤');
    const ack = await postJsonSafe(fetchFn, url, payload,
      key === 'bridge' ? buildBridgeHeaders(deps, options.bridgeHeaders) : {}, Math.min(remaining, timeoutMs));
    if (!ack.ok) {
      transition[key] = 'failed';
      return failed(key + '_unconfirmed', key + ' 未确认，' + ack.error);
    }
    transition[key] = 'ok';
    if (Date.now() >= deadline) return failed('switch_expired', key + ' 回执超时，请核对实际路由');
    if (key !== 'bridge') writeBrainRouteState(pending, deps);
  }
  transition.phase = 'confirmed';
  const storedEffective: BrainMode = local ? targetMode : (splitCerebellum || fallback ? 'cloud' : 'cloud_merged');
  const next: BrainRouteRecord = {
    ...pending,
    ...route,
    effective: storedEffective,
    standalonePort: splitCerebellum ? (standalonePort ?? prev.standalonePort ?? (local ? null : 8085)) : null,
    standaloneModel: splitCerebellum ? (standaloneModel ?? prev.standaloneModel ?? null) : null,
    lmcModels: probe?.models ?? [],
    savedLowPower: local || fallback || !splitCerebellum ? snapshot : null,
    lastError: fallback ? reason : null,
    history: appendHistory(prev, {
      at: nowIso, from: prev.state, to: nextState, ok: !fallback,
      tier: fallback ? prev.tier : route.tier, models: fallback ? prev.lmcModels : (probe?.models ?? []),
      reason, error: fallback ? reason : null,
    }),
  };
  writeBrainRouteState(next, deps);
  // 两端已接管后才能释放原小脑。清理失败不抹去已收到的切换确认。
  if (targetMode === 'local_lmc' || targetMode === 'cloud_merged') {
    try {
      const stopped = await stopStandaloneAndWait({});
      if (!stopped.ok) transition.cleanupError = stopped.detail;
    } catch {
      transition.cleanupError = '停止独立小脑失败，请检查进程状态';
    }
    if (transition.cleanupError) writeBrainRouteState(next, deps);
  }
  return { ok: true, record: next, probe };
}

export async function handleLmcFailureFallback(
  reason: string,
  deps: BrainRouteDeps = {},
  bridgeHeaders: Record<string, string> = {},
): Promise<{ latched: boolean; record: BrainRouteRecord; error?: string }> {
  const prev = readBrainRouteState(deps);
  if (switchInFlight || prev.effective === 'cloud') return { latched: false, record: prev };
  const flight = switchBrainRouteImpl('cloud', deps, {
    fallback: true, reason: reason || 'lmc_connection_failed', bridgeHeaders,
  }, Date.now() + 5000);
  switchInFlight = flight;
  try {
    const result = await flight;
    return { latched: result.ok, record: result.record, error: result.error };
  } finally {
    if (switchInFlight === flight) switchInFlight = null;
  }
}

/**
 * 探活后自动对齐：当持久化态为 LOCAL_LMC_ACTIVE 但探活发现 :8080 离线或无可用模型时，
 * 自动熔断锁存回 CLOUD_FALLBACK_LATCHED 并还原 lowPower 快照，防止重启或掉线后卡死在本地态。
 */
export async function reconcileBrainRouteOnProbe(
  probe: LmcGatewayProbe,
  deps: BrainRouteDeps = {},
  bridgeHeaders: Record<string, string> = {},
): Promise<{ latched: boolean; record: BrainRouteRecord }> {
  const prev = readBrainRouteState(deps);
  if (prev.state !== 'LOCAL_LMC_ACTIVE' && prev.state !== 'LOCAL_SPLIT_ACTIVE') {
    return { latched: false, record: prev };
  }
  if (probe.online && probe.hasLmcChat) {
    return { latched: false, record: prev };
  }
  const reason = !probe.online ? 'lmc_gateway_offline' : 'lmc_model_unavailable';
  return handleLmcFailureFallback(reason, deps, bridgeHeaders);
}
