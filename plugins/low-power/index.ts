// low-power · 低功耗常驻（P4）。GET 只读：桥 3100 实时状态 + 本机 LMC 8080 探活 + config.json 兜底；
// POST 由核心路由 routes/low-power-ops.ts 实现（一次性 token + 白名单 + 桥透传 / 本地落盘）。
// 本插件不起进程、不读画面、不下发控制台令牌；8080 离线只降级，绝不改切外部云模型。
//
// 醒睡真源边界（W122-B / 具身精简 C）：DSH (:3220) 的显式醒睡与意识挡位状态机是唯一真源；
// 本插件只读聚合 :3220 awareness-state、桥 3100 实时态势与 LMC 8080 探活，不再另起本地状态机。
import { createLocalLlmKeepalive, getLowPower, offlineAwareness, resolveActiveLowPowerProfile } from '../../server/data/local/low-power.ts';
import { startStandaloneModel, probeStandaloneRuntimeMetrics } from '../../server/data/local/standalone-llm.ts';

export const pageMeta = {
  title: '态势感知',
  sub: '低功耗常驻 · 自动切挡与跨房感知中枢',
  icon: 'clock',
  stage: 'P4',
  featureIds: [],
};

/**
 * 本插件的受控服务声明（总控页由 /api/system/services 动态汇总）。
 * 无独立端口：ports 为空，后端按 healthPath 走逻辑探活（桥在线且非 off 即 up）。
 * 生命周期由核心路由 /api/low-power/{start|stop|restart} 承担（customLifecycle=true，
 * service-ops 不生成 spawn 规格，也不进「全部启动 / 全部重启」批量）。
 */
export const service = {
  label: '态势感知',
  root: 'low-power',
  entry: 'low-power-ops.ts',
  ports: [],
  mode: 'ondemand',
  includeInBatch: false,
  customLifecycle: true,
  tokenAction: 'low-power',
  route: { start: '/api/low-power/start', stop: '/api/low-power/stop', restart: '/api/low-power/restart', bodyShape: 'empty' },
  healthPath: '/api/low-power',
} as const;

/**
 * W230-E · :8085 本地小模型有界保活。
 * 只在「vrr + 本地模型指向 8085」时探活；掉线才拉起，退避 10s→30s→120s，
 * 10 分钟窗口 5 次失败熔断（不无限拉起）。定时器 unref，随进程退出自然结束；
 * 插件摘挂时由 onDisable() clearInterval。测试桩（无 ctx.log）不启动，保证既有单测零网络副作用。
 */
const KEEPALIVE_PORT = 8085;
const KEEPALIVE_MODEL_ID = 'gemma-4-e4b-q4_k_m';
const KEEPALIVE_INTERVAL_MS = 15_000;
const KEEPALIVE_PROBE_TIMEOUT_MS = 800;

let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
let keepaliveEpoch = 0;

function startLowPowerKeepalive(ctx: {
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}): void {
  if (typeof ctx.log !== 'function') return;
  if (keepaliveTimer) return;
  const log = ctx.log;
  const epoch = ++keepaliveEpoch;
  let keepaliveBusy = false;
  let keepaliveMode = '';
  let keepaliveTarget = '';

  const keepalive = createLocalLlmKeepalive({
    probe: async () => {
      if (epoch !== keepaliveEpoch) return false;
      try {
        const res = await fetch('http://127.0.0.1:' + KEEPALIVE_PORT + '/v1/models', {
          signal: AbortSignal.timeout(KEEPALIVE_PROBE_TIMEOUT_MS),
        });
        return res.ok;
      } catch (err) {
        log('info', '[low-power:keepalive] probe unreachable: ' + String(err));
        return false;
      }
    },
    start: async (modelId) => {
      if (epoch !== keepaliveEpoch) return false;
      try {
        const res = await startStandaloneModel({ model: modelId, port: KEEPALIVE_PORT });
        if (!res.ok) {
          log('warn', '[low-power:keepalive] start failed: ' + res.error);
          return false;
        }
        return true;
      } catch (err) {
        log('warn', '[low-power:keepalive] start threw: ' + String(err));
        return false;
      }
    },
    getMode: () => keepaliveMode,
    getTarget: () => keepaliveTarget,
    logger: {
      info: (...args) => log('info', args.map(String).join(' ')),
      warn: (...args) => log('warn', args.map(String).join(' ')),
    },
    modelId: KEEPALIVE_MODEL_ID,
  });

  async function refreshSnapshot(): Promise<void> {
    const status = await getLowPower();
    keepaliveMode = String(status.mode ?? 'off');
    const local = String(status.localModel ?? '');
    const port = Number(status.standalonePort);
    keepaliveTarget =
      local !== '' ? local : Number.isInteger(port) && port > 0 ? 'standalone:' + port : '';
  }

  async function tick(): Promise<void> {
    if (epoch !== keepaliveEpoch || keepaliveBusy) return;
    keepaliveBusy = true;
    try {
      await refreshSnapshot();
      if (epoch === keepaliveEpoch) await keepalive.tick();
    } catch (err) {
      log('warn', '[low-power:keepalive] tick failed: ' + String(err));
    } finally {
      keepaliveBusy = false;
    }
  }

  void tick();
  keepaliveTimer = setInterval(() => {
    void tick();
  }, KEEPALIVE_INTERVAL_MS);
  keepaliveTimer.unref?.();
}

/** 插件摘挂/停机钩子：释放保活定时器（runtime 摘挂或 disableAllPlugins 时调用）。 */
export function onDisable(): void {
  keepaliveEpoch++;
  if (keepaliveTimer) clearInterval(keepaliveTimer);
  keepaliveTimer = null;
}


/* ------------------------------------------------------------------ */
/* W231-A · runtime / pipeline 透出（GET /api/low-power 合并块）        */
/* ------------------------------------------------------------------ */

export interface LowPowerRuntimeView {
  profile: 'standalone' | 'lmc';
  endpointId: string;
  baseURL: string;
  model: string;
  status: 'running' | 'stopped' | 'degraded';
  pid: number | null;
  uptimeSec: number | null;
  vramMiB: number | null;
  vramTotalMiB: number | null;
  vramScope: 'process' | 'card' | null;
  rssMiB: number | null;
  ctxUsed: number | null;
  ctxMax: number | null;
  kvCacheRatio: number | null;
  kvCacheTokens: number | null;
  kvPrefixHitRatio: number | null;
  promptTokPerSec: number | null;
  genTokPerSec: number | null;
  slotsBusy: number | null;
  slotsTotal: number | null;
  totalPromptTokens: number | null;
  totalPredictedTokens: number | null;
  activeError: string | null;
  fetchedAt: number;
}

export interface LowPowerPipelineView {
  bridgeOnline: boolean;
  statsSource: 'live' | 'disk_cache';
  passiveOnly?: boolean;
  stage: string;
  heartbeat: {
    rateSec: number;
    mode: string;
    passiveOnly?: boolean;
    pulseRemainingMs: number | null;
    lastActionAt: number | null;
  };
  schedule: Record<string, unknown> | null;
  counters: Record<string, number>;
  recentSparks: unknown[];
  /** W233-C：主脑盯梢指令（只读视图，最多 16 条）。 */
  directives: LowPowerDirectiveView[];
  /** W233-C：主脑临时控档覆盖（暂停 / 5s 脉冲）；无覆盖为 null。 */
  controlOverride: LowPowerControlOverrideView | null;
}

export const MAX_LOW_POWER_DIRECTIVES = 16;

export interface LowPowerDirectiveView {
  id: string;
  roomKey: string;
  instruction: string;
  once: boolean;
  priority: number;
  status: string;
  expiresAt: number | null;
  lastMatchedAt: number | null;
}

export interface LowPowerControlOverrideView {
  paused: boolean;
  boosted: boolean;
  pauseUntil: number | null;
  pulseOverrideUntil: number | null;
  pauseReason: string | null;
}

function cleanDirectiveText(value: unknown, maxLen: number): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function nullableFiniteTimestamp(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** W233-C：白名单化主脑盯梢指令（去重 / 截断 / 上限 16 条），未知字段一律丢弃。 */
export function normalizeLowPowerDirectives(raw: unknown): LowPowerDirectiveView[] {
  if (!Array.isArray(raw)) return [];
  const out: LowPowerDirectiveView[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = cleanDirectiveText(rec.id, 80);
    const instruction = cleanDirectiveText(rec.instruction, 240);
    if (!id || !instruction) continue;
    if (seen.has(id)) continue;
    seen.add(id);

    const priorityStr = typeof rec.priority === 'string' ? rec.priority.trim().toLowerCase() : '';
    const priorityNum = priorityStr === 'high' ? 3 : (priorityStr === 'medium' || priorityStr === 'med' ? 2 : (priorityStr === 'low' ? 0 : Number(rec.priority)));
    const priority = Number.isFinite(priorityNum) ? Math.min(10, Math.max(0, Math.round(priorityNum))) : 1;
    const statusRaw = cleanDirectiveText(rec.status, 32).toLowerCase();

    out.push({
      id,
      roomKey: cleanDirectiveText(rec.roomKey, 80),
      instruction,
      once: rec.once === true,
      priority,
      status: statusRaw || 'active',
      expiresAt: nullableFiniteTimestamp(rec.expiresAt),
      lastMatchedAt: nullableFiniteTimestamp(rec.lastMatchedAt),
    });
    if (out.length >= MAX_LOW_POWER_DIRECTIVES) break;
  }
  return out;
}

/** W233-C：主脑控档覆盖白名单化；非对象一律 null（面板据此显示「无覆盖」）。 */
export function normalizeLowPowerControlOverride(raw: unknown): LowPowerControlOverrideView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const pauseReasonRaw = cleanDirectiveText(rec.pauseReason, 160);
  return {
    paused: rec.paused === true,
    boosted: rec.boosted === true,
    pauseUntil: nullableFiniteTimestamp(rec.pauseUntil),
    pulseOverrideUntil: nullableFiniteTimestamp(rec.pulseOverrideUntil),
    pauseReason: pauseReasonRaw || null,
  };
}

function w231Finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * notes 按 at 降序 Top 5：at 能转成有限数字的参与排序，缺失/非法一律排最后；
 * 同值保持原顺序（按原下标稳定排序）。严禁 slice(-5) 取最老 5 条。
 */
function recentNotesTop5Desc(notes: unknown): unknown[] {
  if (!Array.isArray(notes) || notes.length === 0) return [];
  const toNum = (item: unknown): number | null => {
    if (!item || typeof item !== 'object') return null;
    const raw = (item as Record<string, unknown>).at;
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  return notes
    .map((item, index) => ({ item, index, at: toNum(item) }))
    .sort((a, b) => {
      if (a.at === null && b.at === null) return a.index - b.index;
      if (a.at === null) return 1;
      if (b.at === null) return -1;
      if (b.at !== a.at) return b.at - a.at;
      return a.index - b.index;
    })
    .slice(0, 5)
    .map((x) => x.item);
}

/** 从 standaloneManaged 数组（真实 getLowPower 返回体）按端口找托管记录；兼容 snapshot.standalone 单对象桩。 */
function w231PickManaged(snapshot: Record<string, unknown>, port: number): Record<string, unknown> | null {
  const list = Array.isArray(snapshot.standaloneManaged)
    ? (snapshot.standaloneManaged as unknown[])
    : (snapshot.standalone && typeof snapshot.standalone === 'object'
      ? [snapshot.standalone as unknown]
      : []);
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const entryPort = Number(entry.port);
    if (Number.isInteger(entryPort) && entryPort === port) return entry;
  }
  return null;
}

export async function enrichLowPowerResponse(
  snapshot: Record<string, unknown>,
  deps?: {
    probeStandalone?: typeof probeStandaloneRuntimeMetrics;
    now?: () => number;
  },
): Promise<Record<string, unknown> & { runtime: LowPowerRuntimeView; pipeline: LowPowerPipelineView }> {
  const nowTs = (deps?.now ?? Date.now)();
  const config = (snapshot.config && typeof snapshot.config === 'object' ? snapshot.config : {}) as Record<string, unknown>;
  const stats = (snapshot.stats && typeof snapshot.stats === 'object' ? snapshot.stats : {}) as Record<string, unknown>;

  const resolved = resolveActiveLowPowerProfile({
    localModel: config.localModel ?? snapshot.localModel,
    baseURL: config.baseURL ?? snapshot.baseURL,
    profile: config.profile ?? snapshot.profile,
    standaloneEndpoints: config.standaloneEndpoints,
  });

  const managed = w231PickManaged(snapshot, resolved.port);
  const rawPid = managed?.pid;
  const pid = typeof rawPid === 'number' && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
  const startedAt = w231Finite(managed?.startedAt);
  const uptimeSec = startedAt !== null && startedAt > 0 && nowTs >= startedAt
    ? Math.max(0, Math.round((nowTs - startedAt) / 1000))
    : null;
  const rssMiB = w231Finite(managed?.rssMiB);
  const gpuSelection = (snapshot.gpuSelection && typeof snapshot.gpuSelection === 'object'
    ? snapshot.gpuSelection
    : {}) as Record<string, unknown>;
  const explicitTotal = w231Finite(managed?.gpuTotalMiB) ?? w231Finite(gpuSelection.totalMiB);

  let metrics: Awaited<ReturnType<typeof probeStandaloneRuntimeMetrics>> | null = null;
  if (resolved.profile === 'standalone') {
    const prober = deps?.probeStandalone ?? probeStandaloneRuntimeMetrics;
    metrics = await prober(resolved.port, pid);
  }

  const usedMiB = metrics?.vramMiB ?? null;
  const freeMiB = w231Finite(gpuSelection.freeMiB);
  const vramTotalMiB = metrics?.vramTotalMiB ?? explicitTotal ?? (usedMiB !== null && freeMiB !== null ? usedMiB + freeMiB : null);
  const vramScope: 'process' | 'card' | null = metrics?.vramScope ?? (usedMiB !== null ? 'process' : null);

  const rawError = typeof snapshot.lastError === 'string' && snapshot.lastError ? snapshot.lastError : null;
  const standaloneRunning = metrics ? metrics.ok : managed?.status === 'running';
  const activeError =
    resolved.profile === 'standalone'
      ? (standaloneRunning ? null : (rawError && rawError !== 'lmc_offline_backoff' ? rawError : 'standalone_' + resolved.port + '_stopped'))
      : rawError;

  const runtime: LowPowerRuntimeView = {
    profile: resolved.profile,
    endpointId: resolved.endpointId,
    baseURL: resolved.baseURL,
    model: String(managed?.modelId ?? config.model ?? config.localModel ?? 'auto'),
    status:
      resolved.profile === 'standalone'
        ? (standaloneRunning ? 'running' : 'stopped')
        : (activeError ? 'degraded' : 'running'),
    pid,
    uptimeSec,
    vramMiB: usedMiB,
    vramTotalMiB,
    vramScope,
    rssMiB: metrics?.rssMiB ?? rssMiB,
    ctxUsed: metrics?.ctxUsed ?? null,
    ctxMax: metrics?.ctxMax ?? null,
    kvCacheRatio: metrics?.kvCacheRatio ?? null,
    kvCacheTokens: metrics?.kvCacheTokens ?? null,
    kvPrefixHitRatio: metrics?.kvPrefixHitRatio ?? null,
    promptTokPerSec: metrics?.promptTokPerSec ?? null,
    genTokPerSec: metrics?.genTokPerSec ?? null,
    slotsBusy: metrics?.slotsBusy ?? null,
    slotsTotal: metrics?.slotsTotal ?? null,
    totalPromptTokens: metrics?.totalPromptTokens ?? null,
    totalPredictedTokens: metrics?.totalPredictedTokens ?? null,
    activeError,
    fetchedAt: metrics?.fetchedAt ?? nowTs,
  };

  const bridgeOnline = snapshot.bridgeOnline === true;
  const statsSource: 'live' | 'disk_cache' =
    snapshot.statsSource === 'live' || (snapshot.statsSource !== 'disk_cache' && bridgeOnline)
      ? 'live'
      : 'disk_cache';

  const upstreamPipeline =
    snapshot.pipeline && typeof snapshot.pipeline === 'object'
      ? (snapshot.pipeline as Record<string, unknown>)
      : null;

  const mode = String(config.mode ?? snapshot.mode ?? 'subtick');
  const fallbackRateSec = mode === 'vrr' ? 5 : 20;
  const upstreamHb =
    upstreamPipeline?.heartbeat && typeof upstreamPipeline.heartbeat === 'object'
      ? (upstreamPipeline.heartbeat as Record<string, unknown>)
      : null;
  const snapshotHb =
    snapshot.heartbeat && typeof snapshot.heartbeat === 'object'
      ? (snapshot.heartbeat as Record<string, unknown>)
      : null;
  const effectiveHb = upstreamHb ?? snapshotHb;
  const resolvedLastActionAt =
    w231Finite(effectiveHb?.lastActionAt) ??
    w231Finite(effectiveHb?.lastActivityAt) ??
    w231Finite(effectiveHb?.lastHeartbeatAt) ??
    w231Finite(snapshot.lastActionAt) ??
    w231Finite(snapshot.lastHeartbeatAt);

  // W233-C：主脑盯梢指令 / 控档覆盖 —— pipeline 优先，顶层快照兜底。
  const rawDirectives = upstreamPipeline?.directives !== undefined
    ? upstreamPipeline.directives
    : snapshot.directives;
  const rawControlOverride = upstreamPipeline?.controlOverride !== undefined
    ? upstreamPipeline.controlOverride
    : snapshot.controlOverride;
  const directives = normalizeLowPowerDirectives(rawDirectives);
  const controlOverride = normalizeLowPowerControlOverride(rawControlOverride);

  const upstreamPassive = upstreamPipeline?.passiveOnly === true || upstreamHb?.passiveOnly === true || upstreamHb?.mode === 'passive' || mode === 'passive';
  const pipeline: LowPowerPipelineView = {
    bridgeOnline,
    statsSource,
    passiveOnly: upstreamPassive,
    stage: typeof upstreamPipeline?.stage === 'string' ? upstreamPipeline.stage : (bridgeOnline ? 'watching' : 'offline_cache'),
    heartbeat: {
      rateSec: typeof upstreamHb?.rateSec === 'number' && Number.isFinite(upstreamHb.rateSec) ? upstreamHb.rateSec : fallbackRateSec,
      mode: typeof upstreamHb?.mode === 'string' ? upstreamHb.mode : mode,
      passiveOnly: upstreamPassive,
      pulseRemainingMs:
        typeof upstreamHb?.pulseRemainingMs === 'number' && Number.isFinite(upstreamHb.pulseRemainingMs)
          ? upstreamHb.pulseRemainingMs
          : null,
      lastActionAt: resolvedLastActionAt,
    },
    schedule:
      upstreamPipeline?.schedule && typeof upstreamPipeline.schedule === 'object'
        ? (upstreamPipeline.schedule as Record<string, unknown>)
        : null,
    counters: {
      ticks: Number(stats.ticks ?? 0) || 0,
      gateSkipped: Number(stats.gateSkipped ?? 0) || 0,
      heartbeats: Number(stats.heartbeats ?? 0) || 0,
      llmCalls: Number(stats.llmCalls ?? 0) || 0,
      softWakes: Number(stats.softWakes ?? 0) || 0,
      errors: Number(stats.errors ?? 0) || 0,
    },
    directives,
    controlOverride,
    recentSparks: Array.isArray(upstreamPipeline?.recentSparks)
      ? upstreamPipeline.recentSparks
      : Array.isArray(snapshot.recentSparks)
        ? snapshot.recentSparks
        : recentNotesTop5Desc(snapshot.notes),
  };

  return {
    ...snapshot,
    ...(resolved.profile === 'standalone' && rawError === 'lmc_offline_backoff' ? { lastError: activeError ?? '' } : {}),
    statsSource,
    runtime,
    pipeline,
  };
}

export default {
  async register(ctx) {
    startLowPowerKeepalive(ctx);
    ctx.addRoute(
      'GET',
      '/api/low-power',
      async (_req, res) => {
        try {
          const r = await getLowPower();
          const enriched = await enrichLowPowerResponse(r as Record<string, unknown>);
          ctx.json(res, 200, enriched);
        } catch {
          // 契约：本路由绝不 500；连数据层都异常时回固定离线形状（UI 仍可渲染并提示重启）。
          ctx.json(res, 200, {
            ok: true,
            bridgeOnline: false,
            lmcOnline: false,
            detectedModels: [],
            activeModel: null,
            mechanicalFallback: true,
            mode: 'subtick',
            tier: 'offline',
            model: 'auto',
            stats: { ticks: 0, gateSkipped: 0, llmCalls: 0, softWakes: 0, errors: 0 },
            notes: [],
            config: {},
            standaloneSpecs: [],
            standaloneManaged: null,
            standaloneError: null,
            activeEndpointOnline: false,
            awareness: offlineAwareness(['low_power_data_failed']),
            warnings: ['本地数据层异常，已回离线形状。', '未接入 DSH 醒睡状态机（sleep-state.ts），当前为桥/LMC 兼容读数，属已知双轨。'],
          });
        }
      },
      { readOnly: true, cacheMs: 2000, timeoutMs: 10000 },
    );
  },
};
