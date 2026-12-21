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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STANDALONE_PORTS, startStandaloneModel, stopStandaloneModel } from './standalone-llm.ts';

export type BrainRouteStateName =
  | 'CLOUD_PRIMARY'
  | 'LOCAL_LMC_ACTIVE'
  | 'LOCAL_SPLIT_ACTIVE'
  | 'CLOUD_FALLBACK_LATCHED';
export type BrainMode = 'cloud' | 'local_lmc' | 'local_split';
export type LmcTier = string;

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

export interface BrainRouteRecord {
  state: BrainRouteStateName;
  desired: BrainMode;
  effective: BrainMode;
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
const PROBE_TIMEOUT_MS = 4000;

export function defaultBrainRouteRecord(nowIso = new Date().toISOString()): BrainRouteRecord {
  return {
    state: 'CLOUD_PRIMARY',
    desired: 'cloud',
    effective: 'cloud',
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
      raw.desired === 'local_lmc' || raw.desired === 'local_split' ? raw.desired : 'cloud';
    const effective: BrainMode =
      state === 'LOCAL_LMC_ACTIVE'
        ? 'local_lmc'
        : state === 'LOCAL_SPLIT_ACTIVE'
          ? 'local_split'
          : 'cloud';
    return {
      state,
      desired,
      effective,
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
): Promise<LmcGatewayProbe> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetchFn(`${base}/v1/models`, { signal: ac.signal });
    if (!res.ok) {
      return { online: false, hasLmcChat: false, models: [], tier: '256k', maxModelLen: null, error: `HTTP ${res.status}` };
    }
    const body = await res.json();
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

export async function probeLmcGateway(deps: BrainRouteDeps = {}): Promise<LmcGatewayProbe> {
  const fetchFn = deps.fetchImpl ?? fetch;
  const base = (deps.lmcBaseUrl ?? DEFAULT_LMC_BASE).replace(/\/+$/, '');
  const maxAttempts = deps.fetchImpl ? 1 : 3;
  let last: LmcGatewayProbe | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    last = await probeLmcGatewayOnce(fetchFn, base);
    if (last.online && last.hasLmcChat) return last;
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
  }
  return last!;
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

let switchInFlight: Promise<{ ok: boolean; record: BrainRouteRecord; probe?: LmcGatewayProbe; error?: string; detail?: string }> | null = null;

export async function switchBrainRoute(
  targetMode: BrainMode,
  deps: BrainRouteDeps = {},
  options: { reason?: string; bridgeHeaders?: Record<string, string> } = {},
): Promise<{ ok: boolean; record: BrainRouteRecord; probe?: LmcGatewayProbe; error?: string; detail?: string }> {
  const prevFlight = switchInFlight;
  const currentFlight = (async () => {
    if (prevFlight) {
      try { await prevFlight; } catch {}
    }
    return switchBrainRouteImpl(targetMode, deps, options);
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
    const model = String(body?.data?.[0]?.id ?? '').trim() || 'auto';
    return { port, model };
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
  return {
    ok: true,
    port: started.port ?? DEFAULT_SPLIT_SMALL_PORT,
    model: started.modelId ?? DEFAULT_SPLIT_SMALL_MODEL,
  };
}

async function switchBrainRouteImpl(
  targetMode: BrainMode,
  deps: BrainRouteDeps = {},
  options: { reason?: string; bridgeHeaders?: Record<string, string> } = {},
): Promise<{ ok: boolean; record: BrainRouteRecord; probe?: LmcGatewayProbe; error?: string; detail?: string }> {
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const prev = readBrainRouteState(deps);
  const fetchFn = deps.fetchImpl ?? fetch;
  const bridgeBase = (deps.bridgeBaseUrl ?? DEFAULT_BRIDGE_BASE).replace(/\/+$/, '');
  const vivianBase = (deps.vivianBaseUrl ?? DEFAULT_VIVIAN_BASE).replace(/\/+$/, '');

  if (targetMode === 'local_lmc' || targetMode === 'local_split') {
    const isSplit = targetMode === 'local_split';
    const defaultReason = isSplit ? 'manual_switch_local_split' : 'manual_switch_local_lmc';
    const probe = await probeLmcGateway(deps);
    if (!probe.online || !probe.hasLmcChat) {
      const detail = probe.error ?? 'LMC :8080 未在线或未加载模型，拒绝切入本地模式，保持云端优先';
      const failedNext: BrainRouteRecord = {
        ...prev,
        lastError: detail,
        updatedAt: nowIso,
        history: appendHistory(prev, {
          at: nowIso,
          from: prev.state,
          to: prev.state,
          ok: false,
          tier: probe.online ? probe.tier : null,
          models: probe.models,
          reason: options.reason ?? defaultReason,
          error: detail,
        }),
      };
      writeBrainRouteState(failedNext, deps);
      return {
        ok: false,
        record: failedNext,
        probe,
        error: 'lmc_unavailable',
        detail,
      };
    }

    let standalonePort: number | null = null;
    let standaloneModel: string | null = null;
    if (isSplit) {
      const smallBrain = await ensureSplitSmallBrain(fetchFn);
      if (!smallBrain.ok) {
        const failedNext: BrainRouteRecord = {
          ...prev,
          lastError: smallBrain.detail,
          updatedAt: nowIso,
          history: appendHistory(prev, {
            at: nowIso,
            from: prev.state,
            to: prev.state,
            ok: false,
            tier: probe.tier,
            models: probe.models,
            reason: options.reason ?? defaultReason,
            error: smallBrain.detail,
          }),
        };
        writeBrainRouteState(failedNext, deps);
        return {
          ok: false,
          record: failedNext,
          probe,
          error: 'standalone_unavailable',
          detail: smallBrain.detail,
        };
      }
      standalonePort = smallBrain.port;
      standaloneModel = smallBrain.model;
    }

    const snapshot = prev.savedLowPower ?? readCurrentLowPowerSnapshot(deps);
    // 切入本地前若当前在云端，按目标本地模型上下文窗口自适应判断是否需要压缩/轮转（仅超阈值会话才压缩）。
    const preCompactFromCloud = prev.effective === 'cloud';
    const compactThreshold = computePreSwitchCompactThreshold(probe.maxModelLen);
    if (preCompactFromCloud) {
      await postJsonSafe(
        fetchFn,
        `${vivianBase}/api/vivian/rotate-rooms`,
        {
          force: false,
          tokenThreshold: compactThreshold,
          includeMaster: true,
          reason: 'pre_local_switch_cloud_compact',
        },
        {},
        35_000,
      );
    }
    if (!isSplit) {
      // W248：切入本地 LMC CHAT 全接管（大小脑合一）时先退出独立态势感知小模型，释放 GPU 显存。
      try {
        stopStandaloneModel({});
      } catch {}
    }
    const reason = options.reason ?? defaultReason;
    const nextState: BrainRouteStateName = isSplit ? 'LOCAL_SPLIT_ACTIVE' : 'LOCAL_LMC_ACTIVE';
    const next: BrainRouteRecord = {
      state: nextState,
      desired: targetMode,
      effective: targetMode,
      tier: probe.tier,
      lmcModels: probe.models,
      standalonePort,
      standaloneModel,
      savedLowPower: snapshot,
      lastReason: reason,
      lastError: null,
      updatedAt: nowIso,
      history: appendHistory(prev, {
        at: nowIso,
        from: prev.state,
        to: nextState,
        ok: true,
        tier: probe.tier,
        models: probe.models,
        reason,
        error: null,
      }),
    };
    writeBrainRouteState(next, deps);
    // 同步通知 vivian-dsh (:3220) 与 qq-bridge (:3100)（任一在线则生效，离线容错不阻塞状态机）
    await Promise.all([
      postJsonSafe(fetchFn, `${vivianBase}/api/vivian/brain-route`, {
        state: next.state,
        effective: next.effective,
        tier: next.tier,
        maxModelLen: probe.maxModelLen,
        lmcModels: next.lmcModels,
        standalonePort,
        standaloneModel,
      }),
      postJsonSafe(
        fetchFn,
        `${bridgeBase}/api/socialV2/brain-route`,
        {
          state: next.state,
          effective: next.effective,
          tier: next.tier,
          standalonePort,
          standaloneModel,
          savedLowPower: snapshot,
          compactSessions: preCompactFromCloud,
          tokenThreshold: compactThreshold,
        },
        buildBridgeHeaders(deps, options.bridgeHeaders),
        15_000,
      ),
    ]);
    return { ok: true, record: next, probe };
  }

  // 切回云端优先：若此前在本地跑过工具调用，先轮转活跃主脑/房间会话，避免本地无 thought_signature 的 functionCall 导致 Gemini 400
  const wasLocal = prev.effective === 'local_lmc' || prev.effective === 'local_split';
  if (wasLocal) {
    await postJsonSafe(
      fetchFn,
      `${vivianBase}/api/vivian/rotate-rooms`,
      {
        force: false,
        tokenThreshold: 100,
        includeMaster: true,
        reason: 'pre_cloud_switch_local_tool_guard',
      },
      {},
      35_000,
    );
  }
  const restoreSnapshot = prev.savedLowPower ?? readCurrentLowPowerSnapshot(deps);
  const reason = options.reason ?? 'manual_switch_cloud';
  const next: BrainRouteRecord = {
    state: 'CLOUD_PRIMARY',
    desired: 'cloud',
    effective: 'cloud',
    tier: null,
    lmcModels: [],
    standalonePort: null,
    standaloneModel: null,
    savedLowPower: null,
    lastReason: reason,
    lastError: null,
    updatedAt: nowIso,
    history: appendHistory(prev, {
      at: nowIso,
      from: prev.state,
      to: 'CLOUD_PRIMARY',
      ok: true,
      tier: null,
      models: [],
      reason,
      error: null,
    }),
  };
  writeBrainRouteState(next, deps);
  await Promise.all([
    postJsonSafe(fetchFn, `${vivianBase}/api/vivian/brain-route`, {
      state: next.state,
      effective: next.effective,
      tier: null,
      lmcModels: [],
    }),
    postJsonSafe(
      fetchFn,
      `${bridgeBase}/api/socialV2/brain-route`,
      {
        state: next.state,
        effective: next.effective,
        tier: null,
        savedLowPower: restoreSnapshot,
      },
      buildBridgeHeaders(deps, options.bridgeHeaders),
    ),
  ]);
  return { ok: true, record: next };
}

export async function handleLmcFailureFallback(
  reason: string,
  deps: BrainRouteDeps = {},
  bridgeHeaders: Record<string, string> = {},
): Promise<{ latched: boolean; record: BrainRouteRecord }> {
  const prev = readBrainRouteState(deps);
  if (prev.state !== 'LOCAL_LMC_ACTIVE' && prev.state !== 'LOCAL_SPLIT_ACTIVE') {
    return { latched: false, record: prev };
  }
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const fetchFn = deps.fetchImpl ?? fetch;
  const bridgeBase = (deps.bridgeBaseUrl ?? DEFAULT_BRIDGE_BASE).replace(/\/+$/, '');
  const vivianBase = (deps.vivianBaseUrl ?? DEFAULT_VIVIAN_BASE).replace(/\/+$/, '');
  const restoreSnapshot = prev.savedLowPower ?? readCurrentLowPowerSnapshot(deps);

  const fbReason = reason || 'lmc_connection_failed';
  const next: BrainRouteRecord = {
    state: 'CLOUD_FALLBACK_LATCHED',
    desired: prev.desired === 'local_split' ? 'local_split' : 'local_lmc',
    effective: 'cloud',
    tier: null,
    lmcModels: [],
    standalonePort: null,
    standaloneModel: null,
    savedLowPower: restoreSnapshot,
    lastReason: fbReason,
    lastError: fbReason,
    updatedAt: nowIso,
    history: appendHistory(prev, {
      at: nowIso,
      from: prev.state,
      to: 'CLOUD_FALLBACK_LATCHED',
      ok: false,
      tier: prev.tier,
      models: prev.lmcModels,
      reason: fbReason,
      error: fbReason,
    }),
  };
  writeBrainRouteState(next, deps);
  await Promise.all([
    postJsonSafe(fetchFn, `${vivianBase}/api/vivian/brain-route`, {
      state: next.state,
      effective: 'cloud',
      tier: null,
      lmcModels: [],
    }),
    postJsonSafe(
      fetchFn,
      `${bridgeBase}/api/socialV2/brain-route`,
      {
        state: next.state,
        effective: 'cloud',
        tier: null,
        savedLowPower: restoreSnapshot,
      },
      buildBridgeHeaders(deps, bridgeHeaders),
    ),
  ]);
  return { latched: true, record: next };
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
