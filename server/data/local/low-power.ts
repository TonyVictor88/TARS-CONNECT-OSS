/**
 * W17 · /api/low-power —— 「低功耗常驻」插件的本机数据层（只读采集 + 本地兜底）
 *
 * 职责边界：
 *  - GET 数据源：QQ 桥（127.0.0.1:3100）的 GET /api/low-power 实时状态；桥离线 / 老版本没有
 *    该接口时，退读本机 qq-bridge/config.json 的 socialV2.lowPower，返回固定离线结构，**绝不抛 500**。
 *  - LMC 探活：只探本机网关 http://127.0.0.1:<localModel>/v1/models（1.5s 短超时），
 *    读 detectedModels / activeModel（开啥用啥；多模型优先 'LMC CHAT'）。
 *  - 写辅助：saveLowPowerConfig（落盘 config.json 的 socialV2.lowPower，备份 + 原子写 + 读回）
 *    与 proxyLowPowerPost（桥在线时透传 3100 POST /api/low-power），供 routes/low-power-ops.ts 编排。
 *
 * 安全边界：
 *  - baseURL 永远锁死本机 127.0.0.1:<localModel>/v1，任何外部地址一律拒绝，绝不允许请求改发云模型；
 *  - 响应只回统计与安全摘要（不含 QQ 号、令牌、私聊正文原句）；notes 的 scope 只透出
 *    owner_private / group:<id>，且长度截断。
 */
import http from 'node:http';
import { copyFile, readFile, rename, rm, stat, readdir } from 'node:fs/promises';
import { openSync, fsyncSync, closeSync, writeSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { randomBytes } from 'node:crypto';
import { BRIDGE_CONFIG, readPorts, readJsonSafe, type Ports, TARS_CONNECT_ROOT } from './paths.ts';
import { bridgeApi, probePort, readBridgeConsoleToken } from './bridge-client.ts';
import { pickBestFitGpu, type GpuMem } from './gpu-picker.ts';
import { readBrainRouteState } from './brain-route.ts';

const LMC_HOST = '127.0.0.1';
/** LMC 探活短超时（任务书口径 1.5s）。 */
export const LMC_PROBE_TIMEOUT_MS = 1500;

/** DSH SuperAgent 醒睡状态探活短超时。 */
export const DSH_SLEEP_PROBE_TIMEOUT_MS = 1200;
const DSH_SUPERAGENT_DEFAULT_PORT = 3082;
const DSH_SLEEP_STATE_FILE = join(TARS_CONNECT_ROOT, 'vivian', 'state', 'sleep-state.json');

export type DshSleepState = 'awake' | 'drowsy' | 'sleeping' | 'waking';
export type SleepSource = 'dsh-superagent' | 'dsh-file' | 'bridge_fallback' | 'config_fallback';

export type DshSleepSnapshot = {
  available: boolean;
  source: 'dsh-superagent' | 'dsh-file' | 'none';
  state: DshSleepState | null;
  nightWindow: boolean;
  lastActivityAt: number | null;
  updatedAt: number | null;
};

function normalizeDshSleepState(raw: unknown): DshSleepState | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === 'awake' || s === 'active') return 'awake';
  if (s === 'drowsy' || s === 'standby') return 'drowsy';
  if (s === 'sleeping' || s === 'sleep' || s === 'night') return 'sleeping';
  if (s === 'waking' || s === 'waking_up') return 'waking';
  return null;
}

function resolveDshSleepUrl(ports: Ports): string {
  const envUrl = (process.env.TARS_VIVIAN_SLEEP_STATE_URL ?? '').trim();
  if (envUrl && isLoopbackEndpoint(envUrl)) return envUrl;
  const p = Number((ports as unknown as Record<string, unknown>).superagent);
  const port = Number.isInteger(p) && p > 0 && p < 65536 ? p : DSH_SUPERAGENT_DEFAULT_PORT;
  return `http://${LMC_HOST}:${port}/api/sleep-state`;
}

/** 只读获取 DSH sleep-state 真源（回环 HTTP 优先，次选本地状态快照；绝不抛错）。 */
export async function readDshSleepState(ports: Ports = readPorts()): Promise<DshSleepSnapshot> {
  const url = resolveDshSleepUrl(ports);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'x-vivian-csrf': '1' },
      signal: AbortSignal.timeout(DSH_SLEEP_PROBE_TIMEOUT_MS),
    });
    if (res.ok) {
      const body = (await res.json()) as Record<string, unknown>;
      const state = normalizeDshSleepState(body.state ?? body.sleepState);
      if (state) {
        return {
          available: true,
          source: 'dsh-superagent',
          state,
          nightWindow: body.nightWindow === true || body.isNightWindow === true,
          lastActivityAt: Number.isFinite(Number(body.lastActivityAt)) ? Number(body.lastActivityAt) : null,
          updatedAt: Number.isFinite(Number(body.updatedAt)) ? Number(body.updatedAt) : Date.now(),
        };
      }
    }
  } catch { /* 降级读本地快照 */ }

  try {
    const raw = readJsonSafe<Record<string, unknown>>(DSH_SLEEP_STATE_FILE);
    const state = raw ? normalizeDshSleepState(raw.state ?? raw.sleepState) : null;
    if (raw && state) {
      return {
        available: true,
        source: 'dsh-file',
        state,
        nightWindow: raw.nightWindow === true || raw.isNightWindow === true,
        lastActivityAt: Number.isFinite(Number(raw.lastActivityAt)) ? Number(raw.lastActivityAt) : null,
        updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : null,
      };
    }
  } catch { /* ignore */ }

  return { available: false, source: 'none', state: null, nightWindow: false, lastActivityAt: null, updatedAt: null };
}

/**
 * 单一醒睡真源裁决：DSH sleep-state 可用时绝对优先，若与桥侧旧门控状态不一致则显式上报 conflict；
 * DSH 不可用时平滑退回桥侧或配置兜底，保持既有 /api/low-power 返回字段向后兼容。
 */
export function reconcileSleepAuthority(
  bridgePayload: Record<string, unknown> | null,
  dshSleep: DshSleepSnapshot,
): {
  sleepState: DshSleepState | null;
  sleepSource: SleepSource;
  nightWindow: boolean;
  sleepConflict: { detected: boolean; dshState: DshSleepState | null; bridgeState: DshSleepState | null };
  dshSleep: DshSleepSnapshot;
} {
  const bridgeState = normalizeDshSleepState(
    bridgePayload?.sleepState ?? bridgePayload?.phase ?? bridgePayload?.state,
  );
  if (dshSleep.available && dshSleep.state) {
    return {
      sleepState: dshSleep.state,
      sleepSource: dshSleep.source === 'dsh-file' ? 'dsh-file' : 'dsh-superagent',
      nightWindow: dshSleep.nightWindow,
      sleepConflict: {
        detected: bridgeState !== null && bridgeState !== dshSleep.state,
        dshState: dshSleep.state,
        bridgeState,
      },
      dshSleep,
    };
  }
  return {
    sleepState: bridgeState,
    sleepSource: bridgePayload ? 'bridge_fallback' : 'config_fallback',
    nightWindow: bridgePayload?.nightWindow === true,
    sleepConflict: { detected: false, dshState: null, bridgeState },
    dshSleep,
  };
}

/** 三档模式。 */
export const LOW_POWER_MODES = ['off', 'subtick', 'vrr'] as const;
export type LowPowerMode = (typeof LOW_POWER_MODES)[number];

/**
 * W51 · 控制面 4 模式派生态（不扩 mode 枚举）。
 * 真源仍是 off|subtick|vrr：小模型模式 = vrr + localModel=standalone:<port>（或桥侧 selectedSource=standalone），
 * LMC 动态 = vrr + 回 8080。UI 只认 profile，不再靠 lmcOnline 猜。
 */
export type LowPowerProfile = 'off' | 'mechanical' | 'standalone' | 'lmc';

/** 从回环 URL 取端口；非 http(s) / 非回环 / 非法端口一律 null。 */
function loopbackPortOf(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || !isLoopbackEndpoint(value)) return null;
  try {
    const url = new URL(value);
    const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

export function deriveLowPowerProfile(input: {
  mode?: unknown;
  localModel?: unknown;
  selectedSource?: unknown;
  /** 活跃端点基址（桥回包 baseURL / 本机 config baseURL）；非 8080 回环端即独立小模型。 */
  baseURL?: unknown;
  activeEndpointBaseURL?: unknown;
}): { profile: LowPowerProfile; standalonePort: number | null } {
  const mode = typeof input.mode === 'string' ? input.mode.trim() : '';
  if (mode === 'off') return { profile: 'off', standalonePort: null };
  if (mode === 'subtick') return { profile: 'mechanical', standalonePort: null };
  if (mode !== 'vrr') return { profile: 'mechanical', standalonePort: null };
  const local = typeof input.localModel === 'string' ? input.localModel.trim() : '';
  const hit = /^standalone:(\d+)$/.exec(local);
  if (hit) {
    const port = Number(hit[1]);
    return { profile: 'standalone', standalonePort: Number.isInteger(port) ? port : null };
  }
  // 先认实际端点：8085/8084/8090 等非 8080 回环端口就是独立小模型；回 8080 才是 LMC。
  const activePort = loopbackPortOf(input.baseURL) ?? loopbackPortOf(input.activeEndpointBaseURL);
  if (activePort !== null) {
    return activePort === 8080
      ? { profile: 'lmc', standalonePort: null }
      : { profile: 'standalone', standalonePort: activePort };
  }
  if (typeof input.selectedSource === 'string' && input.selectedSource.trim() === 'standalone') {
    return { profile: 'standalone', standalonePort: null };
  }
  return { profile: 'lmc', standalonePort: null };
}

/** 从托管表里按端口取 modelId（没有就回空串，绝不猜模型名）。 */
function standaloneModelAtPort(managed: unknown, port: number | null): string {
  if (port === null || !Array.isArray(managed)) return '';
  for (const item of managed) {
    if (!isPlainObject(item)) continue;
    if (Number(item.port) !== port) continue;
    const id = typeof item.modelId === 'string' ? item.modelId : typeof item.id === 'string' ? item.id : '';
    if (id.trim() !== '') return id.trim();
  }
  return '';
}

/** 托管/接管快照里是否有任何 status=running 的独立端点（含 adopt 接管的外部进程）。 */
function managedStandaloneRunning(managed: unknown): boolean {
  if (!Array.isArray(managed)) return false;
  return managed.some((item) => isPlainObject(item) && item.status === 'running');
}

/* ------------------------------------------------------------------ */

export type LocalModelSource = 'lmc' | 'standalone' | 'gguf-preset';
export type LocalModelEntry = {
  id: string;
  label: string;
  source: LocalModelSource;
  endpoint: string;
  available: boolean;
  needMiB: number;
};
export type GpuSelection = {
  pickedIndex: string;
  pickedUuid: string;
  pickedName: string;
  freeMiB: number;
  needMiB: number;
  note: string;
};

/** 默认额外探的独立 llama-server 回环端口。 */
/** 独立小模型默认端口：8084=Qwen3.5-9B、8085=Gemma-4-E4B、8090=备用；一律本机回环。 */
export const STANDALONE_DEFAULT_PORTS = [8090, 8084, 8085];
/** 独立端口探活短超时。 */
export const STANDALONE_PROBE_TIMEOUT_MS = 800;
/** 默认只读扫描的 GGUF 资产目录。 */
export const GGUF_SCAN_DIRS_DEFAULT = ['J:\\AI PROJECTS\\edge-models'];

/** 发现结果模块级缓存时长（避免每次 GET 都探端口 / 扫盘）。 */
const DISCOVERY_CACHE_MS = 30_000;

/* ------------------------------------------------------------------ */
/* 写白名单：默认值 / 数值区间 / 可落盘键                              */
/* ------------------------------------------------------------------ */

/**
 * 低功耗默认配置（与 qq-bridge/src/low-power.mjs 的 LOW_POWER_DEFAULTS 同口径）。
 * W31：heartbeatIntervalMs 默认 45 分钟；W35：localModel 默认空串 = 仍用 8080 LMC。
 */
export const LOW_POWER_DEFAULTS = {
  mode: 'subtick',
  highIntervalMs: 60000,
  standbyIntervalMs: 600000,
  nightIntervalMs: 1800000,
  heartbeatIntervalMs: 2700000,
  softWakeCooldownMs: 1800000,
  model: 'auto',
  localModel: '',
  // W74：独立小模型默认 96K（98304）；KV 默认留在显存，层数默认 999 全量，显存上限默认不设。
  standaloneCtxSize: 98304,
  standaloneNoKvOffload: false,
  standaloneGpuLayers: 999,
  standaloneVramLimitMiB: 0,
};

/** 数值型白名单区间：越界一律 400 invalid_value（严格拒绝，不静默夹取）。 */
export const LOW_POWER_NUM_RANGES: Record<string, [number, number]> = {
  highIntervalMs: [15000, 600000],
  standbyIntervalMs: [60000, 3600000],
  nightIntervalMs: [300000, 7200000],
  softWakeCooldownMs: [60000, 7200000],
  heartbeatIntervalMs: [60000, 14400000],
};

/** 允许落盘的配置键：baseURL 永远由服务端写死，triggerNow 属动作不落盘。 */
export const LOW_POWER_PATCH_KEYS = [
  'mode',
  'model',
  'localModel',
  'highIntervalMs',
  'standbyIntervalMs',
  'nightIntervalMs',
  'softWakeCooldownMs',
  'heartbeatIntervalMs',
  'standaloneCtxSize',
  'standaloneNoKvOffload',
  'standaloneGpuLayers',
  'standaloneVramLimitMiB',
  'profile',
] as const;

/** 允许出现在 POST body 的键 = 可落盘键 + 一次性动作 triggerNow。 */
const LOW_POWER_ALLOWED_KEYS: readonly string[] = [...LOW_POWER_PATCH_KEYS, 'triggerNow'];

/**
 * 心跳间隔安全归一（W31）：缺省 / 非数字 / 越界一律回落 fallback（默认 45 分钟）。
 * 桥升级后多给字段不外泄；老桥没有该字段时也能平滑拿到合法值。
 */
export function normalizeHeartbeatIntervalMs(
  raw: unknown,
  fallback: number = LOW_POWER_DEFAULTS.heartbeatIntervalMs,
): number {
  const [min, max] = LOW_POWER_NUM_RANGES.heartbeatIntervalMs ?? [60000, 14400000];
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const v = Math.round(n);
  return v >= min && v <= max ? v : fallback;
}

/** 本机 LMC 网关基址（唯一允许的地址）。 */
export function lmcBaseUrl(port: number = readPorts().localModel): string {
  return `http://${LMC_HOST}:${port}/v1`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 模型名合法性：'auto' 或本机已知模型名/安全标识串；禁协议头、斜杠、空串。 */
export function isAcceptableModelName(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (s === 'auto') return true;
  if (s === '' || s.length > 64) return false;
  if (s.includes('/') || s.includes('\\') || s.includes('://')) return false;
  return /^[A-Za-z0-9 ._\-]+$/.test(s);
}

/**
 * localModel 合法性：`standalone:<已登记端口>` 或回环 http(s) URL；
 * 端口必须落在 standalonePorts() ∪ {8080, 8084, 8085} 内。非回环 / 未登记一律拒。
 */
function isValidLocalModelSelection(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (s === '') return false;
  const allowedPorts = new Set<number>([...standalonePorts(), 8080, 8084, 8085]);
  if (s.startsWith('standalone:')) {
    const port = Number(s.slice('standalone:'.length));
    return Number.isInteger(port) && allowedPorts.has(port);
  }
  // 托管模型（standalone-llm 的 catalog id）：只认安全字符集，不接受任何路径/协议。
  if (s.startsWith('managed:')) {
    const id = s.slice('managed:'.length).trim().toLowerCase();
    return id.length >= 3 && id.length <= 64 && /^[a-z0-9._-]+$/.test(id);
  }
  // GGUF 预设：只认服务端扫描出的文件名（安全字符集，绝不含路径 / 协议头）。
  if (s.startsWith('gguf:')) {
    const name = s.slice('gguf:'.length);
    return name.length > 0 && name.length <= 160 && /^[A-Za-z0-9 ._+()\-]+$/.test(name);
  }
  if (isLoopbackEndpoint(s)) {
    let port = 0;
    try {
      const url = new URL(s);
      port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
    } catch {
      return false;
    }
    return Number.isInteger(port) && allowedPorts.has(port);
  }
  return false;
}

export type LowPowerPatchResult =
  | { ok: true; patch: Record<string, unknown>; rejected: string[] }
  | { ok: false; error: 'invalid_field' | 'invalid_value'; field: string };

/**
 * POST /api/low-power 白名单归一（纯函数，单测断言）：
 *  - 只放行 LOW_POWER_PATCH_KEYS；baseURL / 白名单外键一律 invalid_field（绝不把外部地址写进配置）；
 *  - mode / model / localModel / 数值区间 / triggerNow 逐项严格校验，类型或越界回 invalid_value；
 *  - 空 body / 非对象回 invalid_field.field='body'；
 *  - 成功回 patch（仅含已校验键）与 rejected（严格模式下恒空，保留以兼容路由透传）。
 */
export function normalizeLowPowerPatch(body: unknown): LowPowerPatchResult {
  if (!isPlainObject(body)) return { ok: false, error: 'invalid_field', field: 'body' };
  const keys = Object.keys(body);
  if (keys.length === 0) return { ok: false, error: 'invalid_field', field: 'body' };
  for (const key of keys) {
    if (!LOW_POWER_ALLOWED_KEYS.includes(key)) {
      return { ok: false, error: 'invalid_field', field: key };
    }
  }
  const patch: Record<string, unknown> = {};
  const rejected: string[] = [];
  if ('mode' in body) {
    const m = body.mode;
    if (typeof m !== 'string' || !(LOW_POWER_MODES as readonly string[]).includes(m)) {
      return { ok: false, error: 'invalid_value', field: 'mode' };
    }
    patch.mode = m;
  }
  if ('model' in body) {
    if (!isAcceptableModelName(body.model)) {
      return { ok: false, error: 'invalid_value', field: 'model' };
    }
    patch.model = String(body.model).trim();
  }
  // W74 独立小模型卸载参数：null/空 = 清空上限或回默认层数；显式 0 层 / 0 上限也合法，必须与“空”区分。
  if ('standaloneCtxSize' in body) {
    const n = Number(body.standaloneCtxSize);
    if (!Number.isInteger(n) || n < 512 || n > 131072) {
      return { ok: false, error: 'invalid_value', field: 'standaloneCtxSize' };
    }
    patch.standaloneCtxSize = n;
  }
  if ('standaloneNoKvOffload' in body) {
    if (typeof body.standaloneNoKvOffload !== 'boolean') {
      return { ok: false, error: 'invalid_value', field: 'standaloneNoKvOffload' };
    }
    patch.standaloneNoKvOffload = body.standaloneNoKvOffload;
  }
  if ('standaloneGpuLayers' in body) {
    const raw = body.standaloneGpuLayers;
    const n = raw === null || raw === undefined || raw === '' ? 999 : Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 999) {
      return { ok: false, error: 'invalid_value', field: 'standaloneGpuLayers' };
    }
    patch.standaloneGpuLayers = n;
  }
  if ('standaloneVramLimitMiB' in body) {
    const raw = body.standaloneVramLimitMiB;
    const n = raw === null || raw === undefined || raw === '' ? 0 : Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 262144) {
      return { ok: false, error: 'invalid_value', field: 'standaloneVramLimitMiB' };
    }
    patch.standaloneVramLimitMiB = n;
  }
  for (const [key, [min, max]] of Object.entries(LOW_POWER_NUM_RANGES)) {
    if (!(key in body)) continue;
    const n = Number(body[key]);
    if (!Number.isFinite(n)) return { ok: false, error: 'invalid_value', field: key };
    if (n < min || n > max) return { ok: false, error: 'invalid_value', field: key };
    patch[key] = Math.round(n);
  }
  if ('profile' in body) {
    if (body.profile !== 'lmc' && body.profile !== 'standalone') {
      return { ok: false, error: 'invalid_value', field: 'profile' };
    }
    patch.profile = body.profile;
  }
  if ('triggerNow' in body) {
    if (typeof body.triggerNow !== 'boolean') {
      return { ok: false, error: 'invalid_value', field: 'triggerNow' };
    }
    patch.triggerNow = body.triggerNow;
  }
  if ('localModel' in body) {
    // '' = 清除独立端点选择、回到 8080 LMC（切回 LMC 模型时前端会一并清空）。
    if (body.localModel !== '' && !isValidLocalModelSelection(body.localModel)) {
      return { ok: false, error: 'invalid_value', field: 'localModel' };
    }
    patch.localModel = String(body.localModel).trim();
  }
  return { ok: true, patch, rejected };
}

/**
 * 模型解析（纯函数）：requested='auto' 时用本机实测——
 * detectedModels 含 'LMC CHAT' 优先它，否则取 activeModel / 第一个已加载模型；
 * 都没探到时回落 'LMC CHAT'（桥侧默认模型名），不臆造云模型。
 */
export function resolveModelChoice(input: {
  requested?: unknown;
  activeModel?: unknown;
  detectedModels?: unknown;
}): { effective: string; requested: string; source: string } {
  const requested = typeof input.requested === 'string' && input.requested.trim() !== ''
    ? input.requested.trim()
    : 'auto';
  const models = Array.isArray(input.detectedModels)
    ? input.detectedModels.filter((m): m is string => typeof m === 'string' && m.trim() !== '')
    : [];
  const active = typeof input.activeModel === 'string' && input.activeModel.trim() !== ''
    ? input.activeModel.trim()
    : null;
  if (requested !== 'auto') {
    return { effective: requested, requested, source: 'manual' };
  }
  if (models.includes('LMC CHAT')) return { effective: 'LMC CHAT', requested, source: 'auto:preferred' };
  if (active && models.includes(active)) return { effective: active, requested, source: 'auto:active' };
  if (active) return { effective: active, requested, source: 'auto:active-unlisted' };
  if (models.length > 0) return { effective: models[0], requested, source: 'auto:first' };
  return { effective: 'LMC CHAT', requested, source: 'auto:default' };
}

type LmcProbe = { online: boolean; detectedModels: string[]; activeModel: string | null; error: string | null };

/** 探本机 LMC /v1/models：只出站到 127.0.0.1，短超时；失败返回 online:false，不抛。 */
export function probeLmcModels(port: number, timeoutMs: number = LMC_PROBE_TIMEOUT_MS): Promise<LmcProbe> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: LmcProbe): void => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const creq = http.request(
      { host: LMC_HOST, port, path: '/v1/models', method: 'GET', timeout: timeoutMs },
      (cres) => {
        const chunks: Buffer[] = [];
        cres.on('data', (c: Buffer) => chunks.push(c));
        cres.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: unknown = null;
          try {
            data = JSON.parse(text);
          } catch {
            finish({ online: false, detectedModels: [], activeModel: null, error: 'lmc_bad_json' });
            return;
          }
          const list = isPlainObject(data) && Array.isArray(data.data) ? data.data : [];
          const models = list
            .map((m) => (isPlainObject(m) && typeof m.id === 'string' ? m.id.trim() : ''))
            .filter((s) => s !== '');
          finish({ online: true, detectedModels: models, activeModel: models.length ? models[0] : null, error: null });
        });
      },
    );
    creq.on('timeout', () => {
      try { creq.destroy(); } catch { /* ignore */ }
      finish({ online: false, detectedModels: [], activeModel: null, error: 'lmc_timeout' });
    });
    creq.on('error', (e: Error) => {
      finish({ online: false, detectedModels: [], activeModel: null, error: 'lmc_unreachable:' + String(e.message || e).slice(0, 80) });
    });
    creq.end();
  });
}

/** 仅 http(s) 且主机名严格等于 127.0.0.1 / localhost 才算回环端点。 */
export function isLoopbackEndpoint(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost';
}

/**
 * 当前「活跃本地端点」：按 localModel 选择 → 回环 URL → 桥回包 baseURL → 默认 LMC 端口推导。
 * 只认本机回环与已登记端口（8080/8084/8085/standalonePorts），其它一律回默认。
 * @returns {{ baseURL: string; port: number; kind: 'lmc' | 'standalone' }}
 */
export function resolveActiveEndpoint(input: {
  localModel?: unknown;
  bridgeBaseURL?: unknown;
  ports?: Ports;
} = {}): { baseURL: string; port: number; kind: 'lmc' | 'standalone' } {
  const ports = input.ports ?? readPorts();
  const lmcPort = Number(ports.localModel) || 8080;
  const allowed = new Set<number>([...standalonePorts(), 8080, 8084, 8085]);
  const v1 = (port: number): { baseURL: string; port: number; kind: 'lmc' | 'standalone' } => ({
    baseURL: `http://${LMC_HOST}:${port}/v1`,
    port,
    kind: port === lmcPort ? 'lmc' : 'standalone'
  });
  const lm = typeof input.localModel === 'string' ? input.localModel.trim() : '';
  if (lm.startsWith('standalone:')) {
    const port = Number(lm.slice('standalone:'.length));
    if (Number.isInteger(port) && allowed.has(port)) return v1(port);
  }
  if (lm && isLoopbackEndpoint(lm)) {
    try {
      const url = new URL(lm);
      const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
      if (Number.isInteger(port) && allowed.has(port)) return v1(port);
    } catch { /* 落到默认 */ }
  }
  const bb = typeof input.bridgeBaseURL === 'string' ? input.bridgeBaseURL.trim() : '';
  if (bb && isLoopbackEndpoint(bb)) {
    try {
      const url = new URL(bb);
      const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
      if (Number.isInteger(port) && allowed.has(port)) return v1(port);
    } catch { /* 落到默认 */ }
  }
  return v1(lmcPort);
}

/** standalone 端口清单：默认 8084/8085 + env TARS_LOW_POWER_ENDPOINTS（逗号分隔）。 */
export function standalonePorts(env?: Record<string, string | undefined>): number[] {
  const source = env ?? process.env;
  const out = [...STANDALONE_DEFAULT_PORTS];
  const raw = source.TARS_LOW_POWER_ENDPOINTS;
  if (raw) {
    for (const part of raw.split(/[,，]/)) {
      const n = Number(part.trim());
      if (Number.isInteger(n) && n > 0 && n < 65536 && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

/** GGUF 扫描目录：默认 edge-models + env TARS_LOW_POWER_GGUF_DIRS（; 或 , 分隔）。 */
export function ggufScanDirs(env?: Record<string, string | undefined>): string[] {
  const source = env ?? process.env;
  const out = [...GGUF_SCAN_DIRS_DEFAULT];
  const raw = source.TARS_LOW_POWER_GGUF_DIRS;
  if (raw) {
    for (const part of raw.split(/[;,，]/)) {
      const p = part.trim();
      if (p && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

/** 估算显存需求（MiB）：已知模型表优先，否则按文件字节 1.15 倍向上取整。 */
export function estimateNeedMiB(label: string, fileBytes?: number): number {
  const s = String(label || '').toLowerCase();
  if (s.includes('qwen3.5-9b')) return 10800;
  if (s.includes('gemma-4-e4b')) return 6400;
  if (typeof fileBytes === 'number' && Number.isFinite(fileBytes) && fileBytes > 0) {
    return Math.ceil((fileBytes / 1048576) * 1.15);
  }
  return 0;
}

export type LocalModelScanDeps = {
  queryCards?: () => Promise<GpuMem[]>;
  probeEndpoint?: (endpoint: string) => Promise<boolean>;
  listGguf?: (dir: string) => Promise<Array<{ path: string; name: string; size: number }>>;
  env?: Record<string, string | undefined>;
  ports?: Ports;
  lmc?: { online: boolean; detectedModels: string[]; activeModel: string | null } | null;
};

function emptyGpuSelection(): GpuSelection {
  return { pickedIndex: '', pickedUuid: '', pickedName: '', freeMiB: 0, needMiB: 0, note: 'gpu: 探测失败' };
}

/** 默认独立端口探活：先校验回环 + TCP 探端口，再打 /v1/models 确认模型就绪；绝不拉起进程。 */
async function defaultProbeEndpoint(endpoint: string): Promise<boolean> {
  if (!isLoopbackEndpoint(endpoint)) return false;
  let port = 0;
  try {
    const url = new URL(endpoint);
    port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
  } catch {
    return false;
  }
  if (!Number.isInteger(port) || port <= 0) return false;
  // TCP 在听 ≠ 模型就绪（PT-438）：端口先快速失败，再用 /v1/models 非空列表判定真健康。
  if (!(await probePort(port, STANDALONE_PROBE_TIMEOUT_MS))) return false;
  const probe = await probeLmcModels(port, STANDALONE_PROBE_TIMEOUT_MS);
  return probe.online === true && probe.detectedModels.length > 0;
}

/**
 * 递归扫描本地 GGUF 资产目录：最深下探 3 层，跳过 mmproj-* 与非 .gguf，
 * size 读取失败按 0；回 { path, name, size }（name 已去 .gguf 扩展名）。只读、不进 LMC。
 */
export async function scanGgufDir(
  dir: string,
  opts: { maxDepth?: number } = {},
): Promise<Array<{ path: string; name: string; size: number }>> {
  const out: Array<{ path: string; name: string; size: number }> = [];
  const maxDepth = typeof opts.maxDepth === "number" && opts.maxDepth >= 0 ? opts.maxDepth : 3;

  async function walk(current: string, depth: number): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (depth < maxDepth) await walk(join(current, ent.name), depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!ent.name.toLowerCase().endsWith(".gguf")) continue;
      if (ent.name.toLowerCase().startsWith("mmproj-")) continue;
      const full = join(current, ent.name);
      let size = 0;
      try {
        size = (await stat(full)).size;
      } catch {
        size = 0;
      }
      out.push({ path: full, name: ent.name.replace(/\.gguf$/i, ''), size });
    }
  }

  await walk(dir, 0);
  return out;
}

let discoveryCache: { at: number; value: { localModels: LocalModelEntry[]; gpuSelection: GpuSelection } } | null = null;

/**
 * 本机独立小模型发现（Strict Non-LMC）：
 *  - LMC 已探测模型 → standalone 端口探活 → GGUF 预设，三段顺序组装；
 *  - gpuSelection 取 available 的 standalone/gguf 中 needMiB 最大者交 gpu-picker 选卡；
 *  - 全程 try/catch 降级空结构，绝不 throw；生产路径 30s 模块级缓存。
 */
export async function discoverLocalModels(
  deps: LocalModelScanDeps = {},
): Promise<{ localModels: LocalModelEntry[]; gpuSelection: GpuSelection }> {
  const env = deps.env ?? process.env;
  if (env.TARS_LOW_POWER_DISCOVERY === '0') {
    return { localModels: [], gpuSelection: emptyGpuSelection() };
  }
  const injected = Boolean(deps.queryCards ?? deps.probeEndpoint ?? deps.listGguf ?? deps.lmc ?? deps.ports);
  if (!injected && discoveryCache && Date.now() - discoveryCache.at < DISCOVERY_CACHE_MS) {
    return discoveryCache.value;
  }

  try {
    const localModels: LocalModelEntry[] = [];

    // ① LMC 已探测模型（source: lmc）
    const lmc = deps.lmc ?? null;
    const lmcPort = (deps.ports ?? readPorts()).localModel;
    for (const name of lmc?.detectedModels ?? []) {
      localModels.push({
        id: `lmc:${name}`,
        label: name,
        source: 'lmc',
        endpoint: `http://${LMC_HOST}:${lmcPort}/v1`,
        available: lmc?.online === true,
        needMiB: 0,
      });
    }

    // ② 独立 standalone 端口（探活失败也保留条目，available:false）
    for (const port of standalonePorts(env)) {
      const endpoint = `http://${LMC_HOST}:${port}`;
      let available = false;
      try {
        available = await (deps.probeEndpoint ?? defaultProbeEndpoint)(endpoint);
      } catch {
        available = false;
      }
      localModels.push({
        id: `standalone:${port}`,
        label: `独立模型 :${port}`,
        source: 'standalone',
        endpoint,
        available,
        needMiB: 0,
      });
    }

    // ③ 本机 GGUF 预设（排除 mmproj-*）
    for (const dir of ggufScanDirs(env)) {
      let files: Array<{ path: string; name: string; size: number }> = [];
      try {
        files = await (deps.listGguf ?? ((d: string) => scanGgufDir(d)))(dir);
      } catch {
        files = [];
      }
      for (const f of files) {
        localModels.push({
          id: `gguf:${f.name}`,
          label: f.name,
          source: 'gguf-preset',
          endpoint: `file://${f.path}`,
          available: true,
          needMiB: estimateNeedMiB(f.name, f.size),
        });
      }
    }

    // gpuSelection：available 的 standalone/gguf 里 needMiB 最大者；没有则退全部 standalone/gguf；再无 needMiB=0。
    const standaloneGguf = localModels.filter((e) => e.source === 'standalone' || e.source === 'gguf-preset');
    const availablePool = standaloneGguf.filter((e) => e.available);
    const pool = availablePool.length > 0 ? availablePool : standaloneGguf;
    const target = pool.reduce<LocalModelEntry | null>(
      (acc, cur) => (cur.needMiB > (acc?.needMiB ?? 0) ? cur : acc),
      null,
    );
    const needMiB = target ? target.needMiB : 0;

    const pick = await pickBestFitGpu({ needMiB, fallbackZero: false }, { queryCards: deps.queryCards });
    const card = pick.pickedCard;
    const gpuSelection: GpuSelection = {
      pickedIndex: card?.index ?? '',
      pickedUuid: card?.uuid ?? '',
      pickedName: card?.name ?? '',
      freeMiB: card?.free ?? 0,
      needMiB,
      note: pick.note,
    };

    const value = { localModels, gpuSelection };
    if (!injected) discoveryCache = { at: Date.now(), value };
    return value;
  } catch {
    return { localModels: [], gpuSelection: emptyGpuSelection() };
  }
}

/* ------------------------------------------------------------------ */
/* W231-A · 离线磁盘缓存 / 独立 profile 解析（只读纯函数）              */
/* ------------------------------------------------------------------ */

export interface LowPowerStatsShape {
  ticks: number;
  gateSkipped: number;
  heartbeats: number;
  llmCalls: number;
  softWakes: number;
  errors: number;
}

export interface LowPowerDiskCache {
  stats: LowPowerStatsShape;
  notes: unknown[];
  lastActionAt: number | null;
  found: boolean;
}

export interface ResolvedLowPowerProfile {
  profile: 'standalone' | 'lmc';
  endpointId: string;
  port: number;
  baseURL: string;
}

const LOOPBACK_HOST_SET = new Set(['127.0.0.1', 'localhost', '::1']);
const DEFAULT_LMC_PORT = 8080;
const DISK_NOTES_MAX = 30;

/** 校验并规范化合法本机回环 /v1 地址；非法返回 null。 */
export function canonicalLoopbackV1Url(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    void err;
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!LOOPBACK_HOST_SET.has(host)) return null;
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname !== '/v1') return null;
  const hostPart = host === '::1' ? '[::1]' : host;
  return `${parsed.protocol}//${hostPart}:${port}/v1`;
}

function safeInt(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : 0;
}

/**
 * 从 qq-bridge/state/low-power.json 回读离线历史 stats 与最近 30 条 notes；
 * 文件缺失或损坏时静默回退全 0，绝不抛错。
 */
export function readLowPowerDiskCache(stateFilePath: string): LowPowerDiskCache {
  const emptyStats: LowPowerStatsShape = {
    ticks: 0,
    gateSkipped: 0,
    heartbeats: 0,
    llmCalls: 0,
    softWakes: 0,
    errors: 0,
  };
  try {
    if (!existsSync(stateFilePath)) {
      return { stats: emptyStats, notes: [], lastActionAt: null, found: false };
    }
    const raw = JSON.parse(readFileSync(stateFilePath, 'utf8')) as Record<string, unknown>;
    const rawStats = (raw.stats && typeof raw.stats === 'object' ? raw.stats : {}) as Record<string, unknown>;
    const stats: LowPowerStatsShape = {
      ticks: safeInt(rawStats.ticks),
      gateSkipped: safeInt(rawStats.gateSkipped),
      heartbeats: safeInt(rawStats.heartbeats),
      llmCalls: safeInt(rawStats.llmCalls),
      softWakes: safeInt(rawStats.softWakes),
      errors: safeInt(rawStats.errors),
    };
    const rawNotes = Array.isArray(raw.notes) ? raw.notes : [];
    const notes = rawNotes.slice(-DISK_NOTES_MAX);
    const lastActionAt =
      typeof raw.lastActionAt === 'number' && Number.isFinite(raw.lastActionAt)
        ? raw.lastActionAt
        : typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
          ? raw.updatedAt
          : null;
    return { stats, notes, lastActionAt, found: true };
  } catch (err) {
    void err;
    return { stats: emptyStats, notes: [], lastActionAt: null, found: false };
  }
}

/**
 * 离线快照：从磁盘 state/low-power.json 回填历史计数与最近 30 条笔记，
 * 打标 statsSource: 'disk_cache'，根治 :3100 离线时全 0 假数。
 */
export function buildOfflineLowPowerSnapshot(
  baseSnapshot: Record<string, unknown>,
  stateFilePath: string,
): Record<string, unknown> {
  const disk = readLowPowerDiskCache(stateFilePath);
  return {
    ...baseSnapshot,
    bridgeOnline: false,
    statsSource: 'disk_cache',
    stats: disk.stats,
    notes: disk.notes,
    ...(disk.lastActionAt !== null ? { lastActionAt: disk.lastActionAt } : {}),
  };
}

/**
 * 依据 localModel（如 standalone:8084 / standalone:8085）与 config.baseURL 判定当前激活 profile；
 * 绝不让默认 lmcBaseUrl() 覆盖用户已选定的独立推理端口。
 */
export function resolveActiveLowPowerProfile(input: {
  localModel?: unknown;
  baseURL?: unknown;
  profile?: unknown;
  standaloneEndpoints?: unknown;
  defaultLmcBaseUrl?: string;
}): ResolvedLowPowerProfile {
  const fallbackLmc = canonicalLoopbackV1Url(input.defaultLmcBaseUrl) ?? `http://127.0.0.1:${DEFAULT_LMC_PORT}/v1`;
  const localModel = typeof input.localModel === 'string' ? input.localModel.trim() : '';

  const standaloneMatch = /^standalone:(\d{2,5})$/i.exec(localModel);
  if (standaloneMatch) {
    const port = Number(standaloneMatch[1]);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return {
        profile: 'standalone',
        endpointId: `standalone:${port}`,
        port,
        baseURL: `http://127.0.0.1:${port}/v1`,
      };
    }
  }

  const cfgUrl = canonicalLoopbackV1Url(input.baseURL);
  if (cfgUrl) {
    const parsed = new URL(cfgUrl);
    const port = Number(parsed.port || DEFAULT_LMC_PORT);
    const isStandalonePort = port !== DEFAULT_LMC_PORT || input.profile === 'standalone';
    if (isStandalonePort) {
      return {
        profile: 'standalone',
        endpointId: `standalone:${port}`,
        port,
        baseURL: cfgUrl,
      };
    }
    return {
      profile: 'lmc',
      endpointId: 'lmc:8080',
      port,
      baseURL: cfgUrl,
    };
  }

  if (input.profile === 'standalone' && Array.isArray(input.standaloneEndpoints)) {
    for (const ep of input.standaloneEndpoints) {
      if (!ep || typeof ep !== 'object') continue;
      const epUrl = canonicalLoopbackV1Url((ep as Record<string, unknown>).baseURL);
      if (!epUrl) continue;
      const port = Number(new URL(epUrl).port || 8084);
      const rawId = (ep as Record<string, unknown>).id;
      const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : `standalone:${port}`;
      return { profile: 'standalone', endpointId: id, port, baseURL: epUrl };
    }
  }

  return {
    profile: 'lmc',
    endpointId: 'lmc:8080',
    port: DEFAULT_LMC_PORT,
    baseURL: fallbackLmc,
  };
}

/** 读本机 config.json 的 socialV2.lowPower，与默认合并；读不到只回默认。 */
export function readLocalLowPowerConfig(file: string = BRIDGE_CONFIG): Record<string, unknown> {
  const raw = readJsonSafe<Record<string, unknown>>(file);
  const sv2 = raw && isPlainObject(raw.socialV2) ? raw.socialV2 : {};
  const lp = isPlainObject(sv2.lowPower) ? sv2.lowPower : {};
  const merged: Record<string, unknown> = { ...LOW_POWER_DEFAULTS, baseURL: lmcBaseUrl() };
  for (const key of LOW_POWER_PATCH_KEYS) {
    if (key in lp) merged[key] = lp[key];
  }
  // W231-A：config 里已有的合法回环 baseURL / standaloneEndpoints / profile 一律保留，
  // 绝不被默认 lmcBaseUrl() 覆盖（否则选独立端点也会被改回 :8080）。
  const keptBaseUrl = canonicalLoopbackV1Url(lp.baseURL);
  if (keptBaseUrl) merged.baseURL = keptBaseUrl;
  const keptEndpoints = Array.isArray(lp.standaloneEndpoints)
    ? lp.standaloneEndpoints.filter((ep: unknown) => isPlainObject(ep) && canonicalLoopbackV1Url((ep as Record<string, unknown>).baseURL) !== null)
    : [];
  if (keptEndpoints.length > 0) merged.standaloneEndpoints = keptEndpoints;
  if (lp.profile === 'standalone' || lp.profile === 'lmc') merged.profile = lp.profile;
  if (!(LOW_POWER_MODES as readonly string[]).includes(String(merged.mode))) merged.mode = LOW_POWER_DEFAULTS.mode;
  // 心跳间隔兼容归一：老配置缺省、坏值或越界都收口到合法默认，绝不把坏值透给前端。
  merged.heartbeatIntervalMs = normalizeHeartbeatIntervalMs(merged.heartbeatIntervalMs);
  return merged;
}

/** 观察笔记脱敏：只留 owner_private / group:<id>，字段截断 200 字；不合规条目直接丢弃。 */
export function sanitizeNotes(raw: unknown): Array<Record<string, unknown>> {
  const list = Array.isArray(raw) ? raw : [];
  const out: Array<Record<string, unknown>> = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const scope = String(item.scope ?? '');
    if (!/^(owner_private|group:[1-9]\d*)$/.test(scope)) continue;
    out.push({
      at: Number(item.at) || 0,
      scope,
      saw: String(item.saw ?? '').slice(0, 200),
      feeling: String(item.feeling ?? '').slice(0, 200),
      note: String(item.note ?? '').slice(0, 200),
      tier: String(item.tier ?? '').slice(0, 32),
    });
    if (out.length >= 30) break;
  }
  return out;
}

/** 统计归一：只透出六个已知计数，其余忽略（桥升级多给字段也不外泄）。 */
export function normalizeStats(raw: unknown): Record<string, number> {
    const src = isPlainObject(raw) ? raw : {};
    const out: Record<string, number> = {};
    for (const key of ['ticks', 'gateSkipped', 'heartbeats', 'llmCalls', 'softWakes', 'errors']) {
      const n = Number(src[key]);
      out[key] = Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
    }
    return out;
  }

/**
 * 独立小模型托管快照：动态 import standalone-llm（standalone-llm 反向依赖本站的 estimateNeedMiB /
 * isLoopbackEndpoint，静态互引会成环；动态导入只在调用时发生，安全）。
 */
export type StandaloneSnapshot = {
  standaloneSpecs: Array<Record<string, unknown>>;
  standaloneManaged: Array<Record<string, unknown>>;
  standaloneError?: string | null;
};

async function defaultStandaloneSnapshot(): Promise<StandaloneSnapshot> {
  try {
    const mod = await import('./standalone-llm.ts');
    const status = await mod.getStandaloneModelsStatus({});
    return {
      standaloneSpecs: Array.isArray(status.models) ? (status.models as unknown as Array<Record<string, unknown>>) : [],
      standaloneManaged: Array.isArray(status.managed) ? (status.managed as unknown as Array<Record<string, unknown>>) : [],
      standaloneError: status.ok === true ? null : String(status.error ?? 'standalone_unavailable'),
    };
  } catch (e) {
    return {
      standaloneSpecs: [],
      standaloneManaged: [],
      standaloneError: 'standalone_status_failed:' + String((e as Error).message || e).slice(0, 60),
    };
  }
}

export type LowPowerDeps = {
  ports?: Ports;
  probeBridge?: (port: number) => Promise<boolean>;
  probeLmc?: (port: number) => Promise<LmcProbe>;
  fetchBridgeStatus?: () => Promise<Record<string, unknown>>;
  readConfig?: (file: string) => Record<string, unknown>;
  configFile?: string;
  /** 离线磁盘缓存文件（默认 <qq-bridge>/state/low-power.json）。 */
  stateFile?: string;
  now?: () => number;
  discover?: typeof discoverLocalModels;
  /** 独立小模型托管快照（单测可注入；默认动态读 standalone-llm）。 */
  standalone?: () => Promise<StandaloneSnapshot>;
  /** W172 态势感知探测（单测可注入；默认 probeAwareness 并发探 3220/3100/8080）。 */
  awareness?: () => Promise<AwarenessSnapshot>;
};

/* ------------------------------------------------------------------ */
/* W172 · 态势感知（awareness）：挡位 + 遥测 + 跨房记忆 + 降级标记        */
/* ------------------------------------------------------------------ */

/** 态势探测单请求超时（任务书口径 800ms）。 */
export const AWARENESS_PROBE_TIMEOUT_MS = 800;
/** vivian 管理端（DSH 侧）默认端口；可用 env TARS_AWARENESS_PORT 覆盖。 */
export const AWARENESS_DEFAULT_PORT = 3220;
/** 三个上游路径集中成常量：一处真源，路由层与测试不重复拼字符串。 */
export const AWARENESS_STATE_PATH = '/api/vivian/awareness-state';
export const AWARENESS_GEAR_PATH = '/api/vivian/awareness-gear';
export const AWARENESS_BRIDGE_GEAR_PATH = '/api/socialV2/awareness-gear';
export const AWARENESS_BRIDGE_WORKING_MEMORY_PATH = '/api/socialV2/working-memory?scope=master';

export const AWARENESS_GEARS = ['sleep', 'ambient', 'active'] as const;
export const AWARENESS_GEAR_POLICIES = ['auto', 'manual'] as const;
export type AwarenessGear = (typeof AWARENESS_GEARS)[number];
export type AwarenessGearPolicy = (typeof AWARENESS_GEAR_POLICIES)[number];

export type AwarenessTelemetry = {
  writesTotal: number;
  dedupDropped: number;
  forwardPreExpandedCount: number;
  mediaPreResolvedCount: number;
  /* ---- W179 · 只读遥测增量（Wave 1）：全部可选，:3220 未升级时缺省 0 / 'closed' ---- */
  /** 待处理思考条数（潜意识队列积压）。 */
  pendingThoughtsCount?: number;
  /** 今日自发发送条数（当日自然日计数）。 */
  spontaneousSentToday?: number;
  /** 下意识分诊丢弃条数（被熔断/闸门挡掉的）。 */
  subconsciousDropped?: number;
  /** 会话轮转累计次数（跨房/跨会话轮转总量）。 */
  sessionRotationsTotal?: number;
  /** LMC :8080 下意识分诊熔断状态：closed 正常放行 / open 已熔断。 */
  lmcCircuitState?: 'closed' | 'open';
};

export type AwarenessSnapshot = {
  gear: AwarenessGear;
  gearPolicy: AwarenessGearPolicy;
  gearEpoch: number;
  sleepPhase: string;
  reason: string;
  lastActiveAt: number | null;
  telemetry: AwarenessTelemetry;
  recentItems: Array<Record<string, unknown>>;
  degradedFlags: string[];
  schedulerOwner?: string | null;
  schedulerConfirmed?: boolean;
  passiveMode?: string | null;
  scheduledFor?: number | null;
  appliedRevision?: number | null;
  lastDecisionAt?: number | null;
  lastDecisionReason?: string | null;
};

/** 降级标记：任一端点离线都只记标记，绝不抛错 / 500。 */
export const AWARENESS_DEGRADED = {
  vivianOffline: 'vivian_offline',
  bridgeOffline: 'bridge_offline',
  lmcOffline: 'lmc_offline',
  probeFailed: 'awareness_probe_failed',
  badPayload: 'awareness_bad_payload',
} as const;

export function emptyAwarenessTelemetry(): AwarenessTelemetry {
  return {
    writesTotal: 0,
    dedupDropped: 0,
    forwardPreExpandedCount: 0,
    mediaPreResolvedCount: 0,
    pendingThoughtsCount: 0,
    spontaneousSentToday: 0,
    subconsciousDropped: 0,
    sessionRotationsTotal: 0,
    lmcCircuitState: 'closed',
  };
}

function asAwarenessGear(raw: unknown, fallback: AwarenessGear = 'ambient'): AwarenessGear {
  const v = String(raw ?? '').trim().toLowerCase();
  return (AWARENESS_GEARS as readonly string[]).includes(v) ? (v as AwarenessGear) : fallback;
}

function asAwarenessPolicy(raw: unknown, fallback: AwarenessGearPolicy = 'auto'): AwarenessGearPolicy {
  const v = String(raw ?? '').trim().toLowerCase();
  return (AWARENESS_GEAR_POLICIES as readonly string[]).includes(v) ? (v as AwarenessGearPolicy) : fallback;
}

function asNonNegativeInt(raw: unknown): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** 熔断状态白名单：只认 open / closed（大小写不敏感），其余含缺失一律回落 closed。 */
export function asLmcCircuitState(raw: unknown): 'closed' | 'open' {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'open' ? 'open' : 'closed';
}

/** 去掉内部关联键：态势文本里不允许出现 trigger_id 字面量。 */
function stripTriggerId(raw: string): string {
  return String(raw ?? '')
    .replace(/"trigger_id"\s*:\s*"[^"]*"/g, '')
    .replace(/\btrigger_id\b\s*[=:：]\s*"?[A-Za-z0-9_.:-]+"?/g, '')
    .trim();
}

/** 最近动态条目：只留展示所需字段，文本截断，最多 8 条。 */
function sanitizeAwarenessItems(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const text = stripTriggerId(String(r.text ?? r.summary ?? '')).slice(0, 200);
    const roomKey = String(r.roomKey ?? r.key ?? '').trim().slice(0, 64);
    const at = String(r.at ?? r.ts ?? '').trim().slice(0, 40);
    const kind = String(r.kind ?? '').trim().slice(0, 24);
    if (!text && !roomKey) continue;
    out.push({
      ...(roomKey ? { roomKey } : {}),
      ...(kind ? { kind } : {}),
      ...(at ? { at } : {}),
      ...(text ? { text } : {}),
    });
    if (out.length >= 8) break;
  }
  return out;
}

/** 固定降级形状：任何探测失败都回这份。 */
export function offlineAwareness(flags: string[] = [], reason = 'awareness_offline'): AwarenessSnapshot {
  return {
    gear: 'ambient',
    gearPolicy: 'auto',
    gearEpoch: 0,
    sleepPhase: 'unknown',
    reason,
    lastActiveAt: null,
    telemetry: emptyAwarenessTelemetry(),
    recentItems: [],
    degradedFlags: [...new Set(flags.filter((f) => typeof f === 'string' && f.trim()))],
  };
}

/**
 * W232-A：当前激活独立小模型（profile === 'standalone'）且端点在线（activeOnline === true）时，
 * 过滤 probeAwareness 因未探 :8080 产生的虚假 'lmc_offline' 降级标记。
 * 离线或 lmc 模式原样保留，绝不破坏 offlineAwareness / W172 测试断言；
 * 其余字段（计数、时间戳等）整体展开保留，只替换 degradedFlags，保证结构自洽。
 */
export function sanitizeStandaloneAwareness<T extends { degradedFlags?: unknown } | null | undefined>(
  awareness: T,
  profile: string,
  activeOnline: boolean,
): T {
  if (!awareness || typeof awareness !== 'object') return awareness;
  if (profile !== 'standalone' || activeOnline !== true) return awareness;
  if (!Array.isArray(awareness.degradedFlags)) return awareness;
  return {
    ...awareness,
    degradedFlags: awareness.degradedFlags.filter((flag) => flag !== 'lmc_offline'),
  };
}

/** 3220 上游回包 → 统一态势形状；字段缺失/非法一律安全回落，不抛。 */
export function normalizeAwarenessState(raw: unknown, flags: string[] = []): AwarenessSnapshot {
  const base = offlineAwareness(flags);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return offlineAwareness([...flags, AWARENESS_DEGRADED.badPayload], 'awareness_bad_payload');
  }
  const r = raw as Record<string, unknown>;
  const telemetryRaw = r.telemetry && typeof r.telemetry === 'object' ? (r.telemetry as Record<string, unknown>) : {};
  const lastActiveRaw = Number(r.lastActiveAt);
  return {
    gear: asAwarenessGear(r.gear),
    gearPolicy: asAwarenessPolicy(r.gearPolicy),
    gearEpoch: asNonNegativeInt(r.gearEpoch),
    sleepPhase: String(r.sleepPhase ?? r.phase ?? 'unknown').trim().slice(0, 32) || 'unknown',
    reason: stripTriggerId(String(r.reason ?? '')).slice(0, 160),
    lastActiveAt: Number.isFinite(lastActiveRaw) && lastActiveRaw > 0 ? lastActiveRaw : null,
    telemetry: {
      writesTotal: asNonNegativeInt(telemetryRaw.writesTotal ?? r.writesTotal),
      dedupDropped: asNonNegativeInt(telemetryRaw.dedupDropped ?? r.dedupDropped),
      forwardPreExpandedCount: asNonNegativeInt(telemetryRaw.forwardPreExpandedCount ?? r.forwardPreExpandedCount),
      mediaPreResolvedCount: asNonNegativeInt(telemetryRaw.mediaPreResolvedCount ?? r.mediaPreResolvedCount),
      // W179 只读增量：上游没给就安全兜底 0 / 'closed'，绝不让旧载荷解析失败。
      pendingThoughtsCount: asNonNegativeInt(telemetryRaw.pendingThoughtsCount ?? r.pendingThoughtsCount),
      spontaneousSentToday: asNonNegativeInt(telemetryRaw.spontaneousSentToday ?? r.spontaneousSentToday),
      subconsciousDropped: asNonNegativeInt(telemetryRaw.subconsciousDropped ?? r.subconsciousDropped),
      sessionRotationsTotal: asNonNegativeInt(telemetryRaw.sessionRotationsTotal ?? r.sessionRotationsTotal),
      lmcCircuitState: asLmcCircuitState(telemetryRaw.lmcCircuitState ?? r.lmcCircuitState),
    },
    recentItems: sanitizeAwarenessItems(r.recentItems ?? r.items),
    degradedFlags: base.degradedFlags,
    schedulerOwner: typeof r.schedulerOwner === 'string' && r.schedulerOwner.trim() ? r.schedulerOwner.trim().slice(0, 40) : null,
    schedulerConfirmed: typeof r.schedulerConfirmed === 'boolean' ? r.schedulerConfirmed : (r.schedulerOwner === 'dsh-superagent'),
    passiveMode: typeof r.passiveMode === 'string' && r.passiveMode.trim() ? r.passiveMode.trim().slice(0, 32) : null,
    scheduledFor: Number.isFinite(Number(r.scheduledFor)) && Number(r.scheduledFor) > 0 ? Number(r.scheduledFor) : null,
    appliedRevision: Number.isInteger(Number(r.appliedRevision)) && Number(r.appliedRevision) > 0 && r.appliedRevision !== null && r.appliedRevision !== '' && typeof r.appliedRevision !== 'boolean'
      ? Number(r.appliedRevision)
      : null,
    lastDecisionAt: Number.isFinite(Number(r.lastDecisionAt)) && Number(r.lastDecisionAt) > 0
      ? Number(r.lastDecisionAt)
      : null,
    lastDecisionReason: typeof r.lastDecisionReason === 'string' && r.lastDecisionReason.trim()
      ? stripTriggerId(r.lastDecisionReason).slice(0, 160)
      : null,
  };
}

/** 3220 离线时用 3100 working-memory 的纯文本兜底成「最近动态」；仍是只读降级。 */
export function awarenessFromWorkingMemory(text: unknown, flags: string[] = []): AwarenessSnapshot {
  const lines = stripTriggerId(String(text ?? ''))
    .split('\n')
    .map((line) => line.replace(/^[-*\s]+/, '').trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((line) => ({ kind: 'working-memory', text: line.slice(0, 200) }));
  return {
    ...offlineAwareness(flags, lines.length > 0 ? 'bridge_working_memory_only' : 'awareness_offline'),
    recentItems: lines,
  };
}

/** 单次 GET JSON（本机回环，800ms 短超时）；永不 reject，全部以 {ok:false} 降级。 */
export function awarenessGetJson(
  port: number,
  pathname: string,
  timeoutMs: number = AWARENESS_PROBE_TIMEOUT_MS,
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: { ok: boolean; data?: unknown; error?: string }): void => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const headers: Record<string, string> = { accept: 'application/json' };
    const token = readBridgeConsoleToken();
    if (token) headers['x-console-token'] = token;
    const creq = http.request(
      { host: LMC_HOST, port, path: pathname, method: 'GET', headers, timeout: timeoutMs },
      (cres) => {
        const chunks: Buffer[] = [];
        cres.on('data', (c: Buffer) => chunks.push(c));
        cres.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: unknown = null;
          try {
            data = JSON.parse(text);
          } catch {
            done({ ok: false, error: 'bad_payload' });
            return;
          }
          const status = cres.statusCode ?? 0;
          const okField = data && typeof data === 'object' ? (data as { ok?: unknown }).ok : undefined;
          if (status >= 200 && status < 300 && okField !== false) done({ ok: true, data });
          else done({ ok: false, error: `http_${status}` });
        });
      },
    );
    creq.on('timeout', () => {
      creq.destroy();
      done({ ok: false, error: 'timeout' });
    });
    creq.on('error', (error) => done({ ok: false, error: 'net:' + String((error as Error)?.message ?? error).slice(0, 60) }));
    creq.end();
  });
}

/** 单次 POST JSON（本机回环）；失败 reject，由双方兜底链路决定降级。 */
export function awarenessPostJson(
  port: number,
  pathname: string,
  body: Record<string, unknown>,
  timeoutMs: number = AWARENESS_PROBE_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
      'content-length': String(payload.length),
    };
    const token = readBridgeConsoleToken();
    if (token) headers['x-console-token'] = token;
    const creq = http.request(
      { host: LMC_HOST, port, path: pathname, method: 'POST', headers, timeout: timeoutMs },
      (cres) => {
        const chunks: Buffer[] = [];
        cres.on('data', (c: Buffer) => chunks.push(c));
        cres.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: unknown = null;
          try {
            data = JSON.parse(text);
          } catch {
            reject(new Error('bad_payload'));
            return;
          }
          const status = cres.statusCode ?? 0;
          if (status >= 200 && status < 300 && data && typeof data === 'object') {
            if ((data as { ok?: unknown }).ok === false) {
              reject(new Error('rejected:' + String((data as { error?: unknown }).error ?? 'rejected').slice(0, 80)));
              return;
            }
            resolve(data as Record<string, unknown>);
          } else reject(new Error(`http_${status}`));
        });
      },
    );
    creq.on('timeout', () => creq.destroy(new Error('timeout')));
    creq.on('error', reject);
    creq.write(payload);
    creq.end();
  });
}

export type AwarenessProbeDeps = {
  ports?: Ports;
  /** vivian 管理端端口；缺省 env TARS_AWARENESS_PORT → 3220。 */
  awarenessPort?: number;
  timeoutMs?: number;
  getJson?: typeof awarenessGetJson;
  probeLmc?: (port: number, timeoutMs?: number) => Promise<boolean>;
};

/**
 * 并发探测三处（Promise.allSettled，单请求 800ms）：
 *  :3220 awareness-state / :3100 working-memory / :8080 LMC。
 * 任意一处失败只填 degradedFlags 并安全降级，绝不抛错。
 */
export async function probeAwareness(input: AwarenessProbeDeps = {}): Promise<AwarenessSnapshot> {
  const ports = input.ports ?? readPorts();
  const envPort = Number(process.env.TARS_AWARENESS_PORT);
  const awarenessPort = input.awarenessPort
    ?? (Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? envPort : AWARENESS_DEFAULT_PORT);
  const timeoutMs = input.timeoutMs ?? AWARENESS_PROBE_TIMEOUT_MS;
  const getJson = input.getJson ?? awarenessGetJson;
  const probe = input.probeLmc ?? ((p: number, t?: number) => probePort(p, t ?? timeoutMs));
  const [stateR, wmR, lmcR] = await Promise.allSettled([
    getJson(awarenessPort, AWARENESS_STATE_PATH, timeoutMs),
    getJson(ports.bridgeCtrl, AWARENESS_BRIDGE_WORKING_MEMORY_PATH, timeoutMs),
    probe(ports.localModel, timeoutMs),
  ]);
  const flags: string[] = [];
  const lmcOk = lmcR.status === 'fulfilled' && lmcR.value === true;
  if (!lmcOk) flags.push(AWARENESS_DEGRADED.lmcOffline);
  const stateOk = stateR.status === 'fulfilled' && stateR.value?.ok === true;
  if (stateOk) return normalizeAwarenessState((stateR.value as { data?: unknown }).data, flags);
  flags.push(AWARENESS_DEGRADED.vivianOffline);
  const wmOk = wmR.status === 'fulfilled' && wmR.value?.ok === true;
  if (wmOk) {
    const wmData = (wmR.value as { data?: unknown }).data as Record<string, unknown> | null;
    const text = wmData && typeof wmData === 'object'
      ? (wmData.text ?? wmData.summary ?? wmData.workingMemory ?? '')
      : '';
    return awarenessFromWorkingMemory(text, flags);
  }
  flags.push(AWARENESS_DEGRADED.bridgeOffline);
  return offlineAwareness(flags);
}

/** 写挡位：先 vivian 3220，再桥 3100 兜底；两条路都失败回 awareness_offline（不抛）。 */
export async function proxyAwarenessGear(
  payload: Record<string, unknown>,
  deps: {
    awarenessPort?: number;
    ports?: Ports;
    timeoutMs?: number;
    allowBridgeFallback?: boolean;
    strictDshAuthoritative?: boolean;
    postVivian?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
    postBridge?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  } = {},
): Promise<{ ok: true; via: 'vivian' | 'bridge'; response: Record<string, unknown> } | { ok: false; error: string }> {
  const ports = deps.ports ?? readPorts();
  const envPort = Number(process.env.TARS_AWARENESS_PORT);
  const awarenessPort = deps.awarenessPort
    ?? (Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? envPort : AWARENESS_DEFAULT_PORT);
  const timeoutMs = deps.timeoutMs ?? AWARENESS_PROBE_TIMEOUT_MS;
  const allowFallback = deps.strictDshAuthoritative === true ? false : (deps.allowBridgeFallback !== false);
  const postVivian = deps.postVivian ?? ((body: Record<string, unknown>) => awarenessPostJson(awarenessPort, AWARENESS_GEAR_PATH, body, timeoutMs));
  const postBridge = deps.postBridge ?? ((body: Record<string, unknown>) => bridgeApi(AWARENESS_BRIDGE_GEAR_PATH, {
    method: 'POST', body, timeoutMs,
  }));
  let lastError = '';
  try {
    const response = await postVivian(payload);
    if (response && typeof response === 'object' && response.ok === false) {
      return { ok: false, error: 'vivian_rejected:' + String(response.error ?? 'rejected').slice(0, 80) };
    }
    invalidateLowPowerCache();
    return { ok: true, via: 'vivian', response };
  } catch (error) {
    const msg = String((error as Error)?.message ?? error).slice(0, 80);
    if (msg.startsWith('rejected:')) return { ok: false, error: 'vivian_' + msg };
    lastError = 'vivian:' + msg;
  }
  if (!allowFallback) {
    return { ok: false, error: 'dsh_authoritative_write_failed' + (lastError ? `:${lastError}` : '') };
  }
  try {
    const response = await postBridge(payload);
    if (response && typeof response === 'object' && response.ok === false) {
      return { ok: false, error: 'bridge_rejected:' + String(response.error ?? 'rejected').slice(0, 80) };
    }
    invalidateLowPowerCache();
    return { ok: true, via: 'bridge', response };
  } catch (error) {
    lastError = 'bridge:' + String((error as Error)?.message ?? error).slice(0, 80);
  }
  return { ok: false, error: 'awareness_offline' + (lastError ? `:${lastError}` : '') };
}

/** 离线兜底结构（任务书固定形状；任何采集失败都回这份，绝不 500）。 */
export function offlineSnapshot(input: {
  mode?: unknown;
  config?: Record<string, unknown>;
  lmc?: LmcProbe | null;
  bridgeError?: string | null;
  nowMs?: number;
  discovery?: { localModels: LocalModelEntry[]; gpuSelection: GpuSelection };
  standalone?: StandaloneSnapshot;
  /** 活跃端点探活结果（调用方已探过就直接给，避免重复出站）。 */
  active?: {
    baseURL: string;
    port: number;
    online: boolean;
    /** 该端点探测到的模型（独立端点必须透传，避免离线时仍用 8080 的 activeModel）。 */
    activeModel?: string | null;
    detectedModels?: string[];
  };
  ports?: Ports;
  /** W172 态势感知快照（调用方已并发探过就直接给；缺省回安全降级形状）。 */
  awareness?: AwarenessSnapshot;
}): Record<string, unknown> {
  const lmc = input.lmc ?? { online: false, detectedModels: [], activeModel: null, error: null };
  const cfg = input.config ?? readLocalLowPowerConfig();
  const mode = (LOW_POWER_MODES as readonly string[]).includes(String(cfg.mode)) ? String(cfg.mode) : 'subtick';
  const ports = input.ports ?? readPorts();
  const active = input.active ?? (() => {
    const a = resolveActiveEndpoint({
      localModel: cfg.localModel,
      bridgeBaseURL: typeof cfg.baseURL === 'string' ? cfg.baseURL : undefined,
      ports,
    });
    return { baseURL: a.baseURL, port: a.port, online: lmc.online === true };
  })();
  // vrr 下只要独立小模型端口在线（托管表 running 或探测到健康端点），就不算「0 模型机械模式」；subtick 恒算机械模式。
  const standaloneManagedRaw = input.standalone?.standaloneManaged ?? [];
  const standaloneOnline = managedStandaloneRunning(standaloneManagedRaw) || (input.discovery?.localModels ?? []).some(
    (m) => m.source === 'standalone' && m.available === true,
  );
  const mechanicalFallback = mode === 'subtick' || (!active.online && !(mode === 'vrr' && standaloneOnline));
  const localModelCfg = typeof cfg.localModel === 'string' ? cfg.localModel : '';
  const activeModelValue = input.active?.activeModel ?? lmc.activeModel;
  const activeDetectedModels = input.active?.detectedModels ?? lmc.detectedModels;
  const prof = deriveLowPowerProfile({
    mode,
    localModel: localModelCfg,
    baseURL: active.baseURL,
    activeEndpointBaseURL: active.baseURL,
  });
  return {
    ok: true,
    at: input.nowMs ?? Date.now(),
    bridgeOnline: false,
    bridgeError: input.bridgeError ?? null,
    lmcOnline: active.online,
    activeEndpointOnline: active.online,
    activeEndpointBaseURL: active.baseURL,
    detectedModels: activeDetectedModels,
    activeModel: activeModelValue,
    mechanicalFallback,
    mode,
    profile: prof.profile,
    standalonePort: prof.standalonePort,
    standaloneModel: standaloneModelAtPort(standaloneManagedRaw, prof.standalonePort),
    selectedLocalModel: localModelCfg,
    tier: 'offline',
    refreshIntervalMs: Number(cfg.standbyIntervalMs) || LOW_POWER_DEFAULTS.standbyIntervalMs,
    heartbeatIntervalMs: normalizeHeartbeatIntervalMs(cfg.heartbeatIntervalMs),
    model: typeof cfg.model === 'string' ? cfg.model : 'auto',
    localModel: localModelCfg,
    resolvedModel: resolveModelChoice({ requested: cfg.model, activeModel: activeModelValue, detectedModels: activeDetectedModels }).effective,
    baseURL: active.baseURL,
    lastTickAt: 0,
    lastLlmAt: 0,
    lastError: lmc.error ?? '',
    stats: normalizeStats(null),
    notes: [],
    config: { ...cfg, baseURL: active.baseURL },
    localModels: input.discovery?.localModels ?? [],
    gpuSelection: input.discovery?.gpuSelection ?? emptyGpuSelection(),
    standaloneSpecs: input.standalone?.standaloneSpecs ?? [],
    standaloneManaged: input.standalone?.standaloneManaged ?? [],
    standaloneError: input.standalone?.standaloneError ?? null,
    awareness: input.awareness ?? offlineAwareness(['offline_snapshot']),
    warnings: [
      ...(active.online ? [] : [`本地模型端点 ${active.baseURL} 未就绪（:${active.port}）：动态刷新率已回归 0 模型机械模式（只做 Gate 0 门控）。`]),
      'QQ 桥离线：以上为 config.json 兜底值与本地端点探活结果，不是桥实时状态。'
    ],
  };
}

/* ------------------------------------------------------------------ */
/* W188-B · 生产路径单飞 + 2.5s 短缓存 + :8080 离线退避                  */
/*                                                                    */
/* /api/low-power 同时被前端面板与健康探针拉取，默认路径必须收敛成        */
/* 「一次探测、多路复用」：in-flight 去重 + 2.5s 短缓存，写操作立刻失效。   */
/* 单测注入 deps 时默认绕过缓存与退避（除非显式 internal.force*）。        */
/* ------------------------------------------------------------------ */

/** 生产路径短缓存窗口 2.5s：与前端轮询同量级，避免每轮都重探三个端口。 */
export const LOW_POWER_CACHE_MS = 2500;
/** :8080 离线退避窗口 10s：窗口内不再发第二发 1.5s 超时请求。 */
export const LMC_OFFLINE_BACKOFF_MS = 10_000;

type LowPowerCacheEntry = { expiresAt: number; value: Record<string, unknown> };

let lpCache: LowPowerCacheEntry | null = null;
let lpInflight: Promise<Record<string, unknown>> | null = null;
/* 写操作递增代际：在途那发回来也不许写进缓存（避免写后旧值回填）。 */
let lpGeneration = 0;
let lpHits = 0;
let lpCoalesced = 0;
let lmcBackoffUntil = 0;
let lmcBackoffProbe: LmcProbe | null = null;
let lmcBackoffSuppressed = 0;

/** 写操作（切挡 / 落盘 / 独立小模型启停）后立即失效短缓存：下一次 GET 必须看到新值。 */
export function invalidateLowPowerCache(): void {
  lpGeneration += 1;
  lpCache = null;
}

/** 缓存/退避读数（判据用；只读，不改行为）。 */
export function lowPowerCacheStats(): {
  hits: number;
  coalesced: number;
  backoffSuppressed: number;
  cached: boolean;
  backoffArmed: boolean;
} {
  return {
    hits: lpHits,
    coalesced: lpCoalesced,
    backoffSuppressed: lmcBackoffSuppressed,
    cached: lpCache !== null,
    backoffArmed: lmcBackoffUntil > 0,
  };
}

/** 单测专用：清空缓存 / 单飞 / 退避全局态，保证用例互不污染（生产不调用）。 */
export function resetLowPowerRuntimeState(): void {
  lpGeneration += 1;
  lpCache = null;
  lpInflight = null;
  lpHits = 0;
  lpCoalesced = 0;
  lmcBackoffUntil = 0;
  lmcBackoffProbe = null;
  lmcBackoffSuppressed = 0;
}

export type LowPowerRunOptions = {
  /** 强制走缓存层（单测验证去重/命中用；生产无需传）。 */
  forceCache?: boolean;
  /** 强制启用 :8080 离线退避（单测验证退避用；生产无需传）。 */
  forceBackoff?: boolean;
};

/**
 * 组装 GET /api/low-power 响应；任何一步失败都降级成离线结构，不抛。
 * 默认（未注入 deps）走「单飞 + 2.5s 短缓存 + :8080 退避」；
 * 注入 deps 时默认直算（不缓存不退避），保住既有 28 项单测的确定性。
 */
/**
 * W233-C：:3100 桥态上的主脑盯梢指令（directives）透传取值。
 * 优先 pipeline.directives，其次顶层 directives；都没有返回 undefined（调用方据此决定是否外露）。
 */
function extractDirectivesFromBridge(bridgeState: Record<string, unknown> | null | undefined): unknown[] | undefined {
  if (!bridgeState || typeof bridgeState !== 'object') return undefined;
  const pipe = bridgeState.pipeline && typeof bridgeState.pipeline === 'object'
    ? (bridgeState.pipeline as Record<string, unknown>)
    : null;
  if (Array.isArray(pipe?.directives)) return pipe.directives;
  if (Array.isArray(bridgeState.directives)) return bridgeState.directives;
  return undefined;
}

/** W233-C：主脑临时控档覆盖（暂停 / 5s 脉冲）透传取值；null 视为显式「无覆盖」。 */
function extractControlOverrideFromBridge(
  bridgeState: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!bridgeState || typeof bridgeState !== 'object') return undefined;
  const pipe = bridgeState.pipeline && typeof bridgeState.pipeline === 'object'
    ? (bridgeState.pipeline as Record<string, unknown>)
    : null;
  const raw = pipe?.controlOverride !== undefined ? pipe.controlOverride : bridgeState.controlOverride;
  if (raw === null) return null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return undefined;
}

export async function getLowPower(
  deps: LowPowerDeps = {},
  internal: LowPowerRunOptions = {},
): Promise<Record<string, unknown>> {
  const injected = Object.keys(deps).length > 0;
  const useCache = injected ? internal.forceCache === true : internal.forceCache !== false;
  const useBackoff = injected ? internal.forceBackoff === true : internal.forceBackoff !== false;
  const attachTakeover = (res: Record<string, unknown>): Record<string, unknown> => {
    const br = readBrainRouteState();
    return {
      ...res,
      takeover: {
        active: br.effective === 'local_lmc',
        state: br.state,
        desired: br.desired,
        effective: br.effective,
        tier: br.tier,
        savedProfile: br.savedLowPower?.profile ?? null,
        lastReason: br.lastReason,
      },
    };
  };
  if (!useCache) return attachTakeover(await runLowPowerProbe(deps, { useBackoff }));

  if (lpCache && lpCache.expiresAt > Date.now()) {
    lpHits += 1;
    return lpCache.value;
  }
  if (lpInflight) {
    lpCoalesced += 1;
    return await lpInflight;
  }
  const generation = lpGeneration;
  const promise: Promise<Record<string, unknown>> = runLowPowerProbe(deps, { useBackoff })
    .then((raw) => {
      const value = attachTakeover(raw);
      if (generation === lpGeneration) lpCache = { expiresAt: Date.now() + LOW_POWER_CACHE_MS, value };
      return value;
    })
    .finally(() => {
      if (lpInflight === promise) lpInflight = null;
    });
  lpInflight = promise;
  return await promise;
}

async function runLowPowerProbe(deps: LowPowerDeps, opts: { useBackoff: boolean }): Promise<Record<string, unknown>> {
  const ports = deps.ports ?? readPorts();
  const nowMs = (deps.now ?? Date.now)();
  const rawProbeLmc = deps.probeLmc ?? ((p: number) => probeLmcModels(p, LMC_PROBE_TIMEOUT_MS));
  /* :8080 探测唯一入口：退避窗口内直接回上次离线结果，不再等 1.5s 超时。 */
  const probeLmc = async (port: number): Promise<LmcProbe> => {
    if (opts.useBackoff && port === ports.localModel && lmcBackoffUntil > nowMs && lmcBackoffProbe) {
      lmcBackoffSuppressed += 1;
      return { ...lmcBackoffProbe, error: 'lmc_offline_backoff' };
    }
    const result = await rawProbeLmc(port);
    if (opts.useBackoff && port === ports.localModel) {
      if (result.online === true) {
        lmcBackoffUntil = 0;
        lmcBackoffProbe = null;
      } else {
        lmcBackoffUntil = nowMs + LMC_OFFLINE_BACKOFF_MS;
        lmcBackoffProbe = { ...result };
      }
    }
    return result;
  };

  const injected = Object.keys(deps).length > 0;
  // W231-A：先读配置判定 profile —— 独立端点模式下绝不再探 :8080，避免假报 lmc_offline_backoff。
  const cfgFile = deps.configFile ?? BRIDGE_CONFIG;
  const localCfg = (deps.readConfig ?? ((f: string) => readLocalLowPowerConfig(f)))(cfgFile);
  const activeProfile = resolveActiveLowPowerProfile({
    localModel: localCfg.localModel,
    baseURL: localCfg.baseURL,
    profile: localCfg.profile,
    standaloneEndpoints: localCfg.standaloneEndpoints,
    defaultLmcBaseUrl: lmcBaseUrl(ports.localModel),
  });
  const independentProfile = activeProfile.profile === 'standalone';
  const stateFile = deps.stateFile ?? join(dirname(cfgFile), 'state', 'low-power.json');
  // 注入 deps 的单测保持确定性；生产 / 显式给 stateFile 时才读盘回填。
  const useDiskCache = deps.stateFile !== undefined || !injected;
  const stampOffline = (base: Record<string, unknown>): Record<string, unknown> => {
    const cached = useDiskCache
      ? buildOfflineLowPowerSnapshot(base, stateFile)
      : { ...base, statsSource: 'disk_cache' as const };
    if (!independentProfile) return cached;
    const rawErr = typeof cached.lastError === 'string' ? cached.lastError : '';
    const nextError = rawErr === '' || rawErr === 'lmc_offline_backoff'
      ? (cached.activeEndpointOnline === true ? '' : 'standalone_' + activeProfile.port + '_stopped')
      : rawErr;
    return { ...cached, lastError: nextError };
  };

  // DSH sleep-state 探活与 lmc / 桥探活并行起跑；到各返回点前再 await，不额外串行等待。
  const dshSleepP = readDshSleepState(ports);
  const lmcP: Promise<LmcProbe> = (independentProfile
    ? Promise.resolve<LmcProbe>({ online: false, detectedModels: [], activeModel: null, error: null })
    : probeLmc(ports.localModel)).catch((e: unknown): LmcProbe => ({
    online: false,
    detectedModels: [],
    activeModel: null,
    error: 'lmc_probe_failed:' + String((e as Error).message || e).slice(0, 60),
  }));
  // W172：态势感知同样并行起跑（内部 Promise.allSettled 探 3220/3100/8080）；失败只降级，不阻断。
  // W188-B：其中 :8080 一路直接复用同轮 lmcP 结论，一轮只发一次请求，不重复等超时。
  const awarenessP: Promise<AwarenessSnapshot> = (deps.awareness ?? (() => probeAwareness({
    ports,
    probeLmc: async (port: number, timeoutMs?: number) => (
      port === ports.localModel ? (await lmcP).online === true : probePort(port, timeoutMs)
    ),
  })))()
    .catch(() => offlineAwareness([AWARENESS_DEGRADED.probeFailed]));
  let lmc: LmcProbe = await lmcP;
  // 活跃端点探活：默认端口直接复用上面的 LMC 结果；换端口（8084/8085/8090…）单独探一次，失败不抛。
  const probeAnyPort = async (port: number): Promise<LmcProbe> => {
    if (port === ports.localModel) return lmc;
    try {
      return await probeLmc(port);
    } catch (e) {
      return { online: false, detectedModels: [], activeModel: null, error: 'active_probe_failed:' + String((e as Error).message || e).slice(0, 60) };
    }
  };


  let bridgeOnline = false;
  let bridgeError: string | null = null;
  try {
    bridgeOnline = await (deps.probeBridge ?? ((p: number) => probePort(p)))(ports.bridgeCtrl);
    if (!bridgeOnline) bridgeError = `桥没在监听 ${ports.bridgeCtrl}`;
  } catch (e) {
    bridgeError = 'probe_failed:' + String((e as Error).message || e).slice(0, 60);
  }

  let discovery: { localModels: LocalModelEntry[]; gpuSelection: GpuSelection };
  try {
    discovery = await (deps.discover ?? discoverLocalModels)({ lmc, ports });
  } catch {
    discovery = { localModels: [], gpuSelection: emptyGpuSelection() };
  }

  // 独立小模型托管状态（含每模型各自 Best-Fit 推荐卡）：失败也只降级为空列表，不影响 GET。
  let standalone: StandaloneSnapshot;
  try {
    standalone = await (deps.standalone ?? defaultStandaloneSnapshot)();
  } catch {
    standalone = { standaloneSpecs: [], standaloneManaged: [], standaloneError: 'standalone_status_failed' };
  }

  if (!bridgeOnline) {
    const early = resolveActiveEndpoint({
      localModel: localCfg.localModel,
      bridgeBaseURL: typeof localCfg.baseURL === 'string' ? localCfg.baseURL : undefined,
      ports,
    });
    const earlyProbe = await probeAnyPort(early.port);
    const dshSleep = await dshSleepP;
    const sleepAuth = reconcileSleepAuthority(null, dshSleep);
    return {
      ...stampOffline(offlineSnapshot({
        config: localCfg, lmc, bridgeError, nowMs, discovery, standalone, ports,
        active: {
          baseURL: early.baseURL,
          port: early.port,
          online: earlyProbe.online === true,
          activeModel: earlyProbe.activeModel,
          detectedModels: earlyProbe.detectedModels,
        },
        awareness: await awarenessP,
      })),
      ...sleepAuth,
    };
  }

  let bridgeState: Record<string, unknown> | null = null;
  try {
    bridgeState = await (deps.fetchBridgeStatus ?? (() => bridgeApi('/api/low-power', { timeoutMs: 5000 })))();
  } catch (e) {
    // 桥在监听但接口不可用（老版本没有该路由 / 401 / 超时）：同样走离线兜底，注明原因。
    bridgeError = 'bridge_api:' + String((e as Error).message || e).slice(0, 100);
    const dshSleep = await dshSleepP;
    const sleepAuth = reconcileSleepAuthority(null, dshSleep);
    return {
      ...stampOffline(offlineSnapshot({ config: localCfg, lmc, bridgeError, nowMs, discovery, standalone, awareness: await awarenessP })),
      ...sleepAuth,
    };
  }
  if (!isPlainObject(bridgeState) || bridgeState.ok === false) {
    const dshSleep = await dshSleepP;
    const sleepAuth = reconcileSleepAuthority(null, dshSleep);
    return {
      ...stampOffline(offlineSnapshot({ config: localCfg, lmc, bridgeError: 'bridge_api:bad_payload', nowMs, discovery, standalone, awareness: await awarenessP })),
      ...sleepAuth,
    };
  }

  // 桥在线时活跃端点 = localModel 选择 ∪ 桥回包 baseURL（桥可能已切到 standalone 直连）。
  const active = resolveActiveEndpoint({ localModel: localCfg.localModel, bridgeBaseURL: bridgeState.baseURL, ports });
  const activeProbe = await probeAnyPort(active.port);
  const activeOnline = activeProbe.online === true;
  const effectiveProbe = active.port === ports.localModel ? lmc : activeProbe;
  const standaloneOnline = managedStandaloneRunning(standalone.standaloneManaged) || discovery.localModels.some((m) => m.source === 'standalone' && m.available === true);
  const mode = (LOW_POWER_MODES as readonly string[]).includes(String(bridgeState.mode))
    ? String(bridgeState.mode)
    : (LOW_POWER_MODES as readonly string[]).includes(String(localCfg.mode)) ? String(localCfg.mode) : 'subtick';
  const storedModel = typeof localCfg.model === 'string' && localCfg.model !== '' ? localCfg.model : 'auto';
  const resolved = resolveModelChoice({ requested: storedModel, activeModel: effectiveProbe.activeModel, detectedModels: effectiveProbe.detectedModels });
  const localModelCfg = typeof localCfg.localModel === 'string' ? localCfg.localModel : '';
  // 桥侧 selectedSource 只用于「本地没写 standalone:」时仍能认出在跑独立端点；写到配置的 localModel 优先。
  const prof = deriveLowPowerProfile({
    mode,
    localModel: localModelCfg,
    selectedSource: bridgeState.selectedSource,
    baseURL: active.baseURL,
    activeEndpointBaseURL: active.baseURL,
  });

  const dshSleep = await dshSleepP;
  const sleepAuth = reconcileSleepAuthority(bridgeState, dshSleep);
  return {
    ok: true,
    at: nowMs,
    bridgeOnline: true,
    bridgeError: null,
    lmcOnline: activeOnline,
    activeEndpointOnline: activeOnline,
    activeEndpointBaseURL: active.baseURL,
    detectedModels: effectiveProbe.detectedModels,
    activeModel: effectiveProbe.activeModel,
    // vrr + 独立小模型在线 ⇒ 不算机械降级（不再被离线的 8080 拖成 0 模型）。
    mechanicalFallback: mode === 'subtick' || (!activeOnline && !(mode === 'vrr' && standaloneOnline)),
    mode,
    profile: prof.profile,
    standalonePort: prof.standalonePort,
    standaloneModel: standaloneModelAtPort(standalone.standaloneManaged, prof.standalonePort),
    selectedLocalModel: localModelCfg,
    tier: typeof bridgeState.tier === 'string' ? bridgeState.tier : (activeOnline ? 'standby' : 'offline'),
    refreshIntervalMs: Number(bridgeState.refreshIntervalMs) || Number(localCfg.standbyIntervalMs) || LOW_POWER_DEFAULTS.standbyIntervalMs,
    // 心跳间隔：桥新版给就用桥的（仍走区间归一），老桥/坏值回 config.json，再回默认。
    heartbeatIntervalMs: normalizeHeartbeatIntervalMs(
      bridgeState.heartbeatIntervalMs,
      normalizeHeartbeatIntervalMs(localCfg.heartbeatIntervalMs),
    ),
    model: storedModel,
    localModel: typeof localCfg.localModel === 'string' ? localCfg.localModel : '',
    resolvedModel: resolved.effective,
    baseURL: active.baseURL,
    lastTickAt: Number(bridgeState.lastTickAt) || 0,
    lastLlmAt: Number(bridgeState.lastLlmAt) || 0,
    // W231-A：独立端点在线时，桥侧历史残留的 lmc_offline_backoff 不再外泄。
    lastError: independentProfile && String(bridgeState.lastError ?? '') === 'lmc_offline_backoff'
      ? (activeOnline ? '' : 'standalone_' + activeProfile.port + '_stopped')
      : String(bridgeState.lastError ?? '') .slice(0, 160),
    statsSource: 'live',
    // W233-C：主脑盯梢指令与临时控档覆盖原样透传（只在桥态真带出来时才出现，绝不造空数组）。
    ...(extractDirectivesFromBridge(bridgeState) !== undefined
      ? { directives: extractDirectivesFromBridge(bridgeState) }
      : {}),
    ...(extractControlOverrideFromBridge(bridgeState) !== undefined
      ? { controlOverride: extractControlOverrideFromBridge(bridgeState) }
      : {}),
    stats: normalizeStats(bridgeState.stats),
    notes: sanitizeNotes(bridgeState.notes),
    config: { ...localCfg, mode, baseURL: active.baseURL },
    warnings: activeOnline
      ? []
      : [`本地模型端点 ${active.baseURL} 未就绪（:${active.port}）：动态刷新率已回归 0 模型机械模式（只做 Gate 0 门控）。`],
    localModels: discovery.localModels,
    gpuSelection: discovery.gpuSelection,
    standaloneSpecs: standalone.standaloneSpecs,
    standaloneManaged: standalone.standaloneManaged,
    standaloneError: standalone.standaloneError ?? null,
    ...(bridgeState.pipeline !== undefined ? { pipeline: bridgeState.pipeline } : {}),
    ...(bridgeState.heartbeat !== undefined ? { heartbeat: bridgeState.heartbeat } : {}),
    ...(Array.isArray(bridgeState.recentSparks) ? { recentSparks: bridgeState.recentSparks } : {}),
    ...(typeof bridgeState.lastHeartbeatAt === 'number' && Number.isFinite(bridgeState.lastHeartbeatAt)
      ? { lastHeartbeatAt: bridgeState.lastHeartbeatAt }
      : {}),
    awareness: sanitizeStandaloneAwareness(await awarenessP, prof.profile, activeOnline),
    ...sleepAuth,
  };
}

/* ------------------------------------------------------------------ */
/* 写辅助：本地落盘（桥离线兜底） + 桥透传                              */
/* ------------------------------------------------------------------ */

function stampLocal(d: Date = new Date()): string {
  const p = (n: number): string => (n < 10 ? `0${n}` : String(n));
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 在 config.json 的 socialV2.lowPower 段合并 patch（备份 → 原子写 → 读回校验）。 */
export async function saveLowPowerConfig(
  patch: Record<string, unknown>,
  opts: { configFile?: string } = {},
): Promise<{ ok: true; saved: true; backup: string; config: Record<string, unknown> } | { ok: false; error: string }> {
  const file = opts.configFile ?? BRIDGE_CONFIG;
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return { ok: false, error: 'config_unreadable' };
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'config_corrupt' };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: 'config_corrupt' };
  if (!isPlainObject(parsed.socialV2)) parsed.socialV2 = {};
  const sv2 = parsed.socialV2 as Record<string, unknown>;
  const before = isPlainObject(sv2.lowPower) ? { ...(sv2.lowPower as Record<string, unknown>) } : {};
  const next: Record<string, unknown> = { ...before };
  for (const key of LOW_POWER_PATCH_KEYS) {
    if (key in patch && key !== 'triggerNow') next[key] = patch[key];
  }
  // 本机地址由服务端写死：按当前 localModel（含 standalone:<port>）派生，外部地址永不落盘。
  const saved = resolveActiveEndpoint({ localModel: String(next.localModel ?? ''), ports: readPorts() });
  next.baseURL = saved.baseURL;

  const backup = join(dirname(file), `${basename(file)}.bak-${stampLocal()}-${randomBytes(3).toString('hex')}`);
  try {
    await copyFile(file, backup);
  } catch {
    return { ok: false, error: 'backup_failed' };
  }

  sv2.lowPower = next;
  const outText = JSON.stringify(parsed, null, 2);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let wroteTmp = false;
  try {
    const buf = Buffer.from(outText, 'utf8');
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, buf, 0, buf.length, 0);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    wroteTmp = true;
    await rename(tmp, file);
    wroteTmp = false;
  } catch {
    if (wroteTmp) {
      try { await rm(tmp, { force: true }); } catch { /* 尽力清理 */ }
    }
    return { ok: false, error: 'persist_failed' };
  }

  // 读回校验：lowPower 段的每个 patch 键都要落地。
  const rbRaw = await readFile(file, 'utf8').catch(() => '');
  let rb: unknown = null;
  try {
    rb = JSON.parse(rbRaw.charCodeAt(0) === 0xfeff ? rbRaw.slice(1) : rbRaw);
  } catch {
    rb = null;
  }
  const rbLp = isPlainObject(rb) && isPlainObject(rb.socialV2) && isPlainObject(rb.socialV2.lowPower)
    ? (rb.socialV2.lowPower as Record<string, unknown>)
    : null;
  if (rbLp === null) {
    try { await copyFile(backup, file); } catch { /* 回滚失败不二次覆写 */ }
    return { ok: false, error: 'readback_mismatch' };
  }
  for (const [k, v] of Object.entries(next)) {
    if (rbLp[k] !== v) {
      try { await copyFile(backup, file); } catch { /* 同上 */ }
      return { ok: false, error: 'readback_mismatch' };
    }
  }
  invalidateLowPowerCache();
  return { ok: true, saved: true, backup, config: next };
}

/** 桥在线时透传给 3100 POST /api/low-power；桥离线 / 失败回 {ok:false}，由调用方决定是否本地落盘。 */
export async function proxyLowPowerPost(
  patch: Record<string, unknown>,
  deps: { probeBridge?: (port: number) => Promise<boolean>; ports?: Ports; post?: (body: Record<string, unknown>) => Promise<Record<string, unknown>> } = {},
): Promise<{ ok: true; via: 'bridge'; response: Record<string, unknown> } | { ok: false; error: string }> {
  const ports = deps.ports ?? readPorts();
  let online = false;
  try {
    online = await (deps.probeBridge ?? ((p: number) => probePort(p)))(ports.bridgeCtrl);
  } catch {
    online = false;
  }
  if (!online) return { ok: false, error: 'bridge_offline' };
  try {
    const response = await (deps.post ?? ((body: Record<string, unknown>) => bridgeApi('/api/low-power', { method: 'POST', body, timeoutMs: 6000 })))(patch);
    if (!isPlainObject(response)) return { ok: false, error: 'bridge_bad_payload' };
    invalidateLowPowerCache();
    return { ok: true, via: 'bridge', response };
  } catch (e) {
    return { ok: false, error: 'bridge_api:' + String((e as Error).message || e).slice(0, 100) };
  }
}

/* ------------------------------------------------------------------ */
/* W230-E · :8085 本地小模型有界保活状态机（纯逻辑，零全局副作用）        */
/*                                                                    */
/* 只在 mode=vrr 且目标为 standalone:8085（或显式 8085 端点）时生效；      */
/* 探活失败才拉起，退避 10s → 30s → 120s，10 分钟窗口 5 次失败即熔断，     */
/* 熔断后不再自动拉起，等人工恢复。                                       */
/* ------------------------------------------------------------------ */

export interface LocalKeepaliveDeps {
  probe: () => Promise<boolean>
  start: (modelId: string) => Promise<boolean>
  /** 当前低功耗挡位（允许异步：生产从 getLowPower() 读数）。 */
  getMode: () => string | Promise<string>
  /** 当前本地模型目标（如 'standalone:8085'；允许异步）。 */
  getTarget: () => string | Promise<string>
  logger?: { info?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void }
  now?: () => number
  modelId?: string
  backoffMs?: readonly number[]
  windowMs?: number
  maxAttemptsInWindow?: number
}

export interface KeepaliveTickResult {
  action: 'disabled' | 'alive' | 'started' | 'backoff_wait' | 'start_failed' | 'circuit_open'
  attemptsInWindow: number
  backoffStep: number
  tripped: boolean
}

export function createLocalLlmKeepalive(deps: LocalKeepaliveDeps) {
  const nowFn = deps.now ?? (() => Date.now())
  const modelId = deps.modelId ?? 'gemma-4-e4b-q4_k_m'
  const backoffLadder = deps.backoffMs ?? [10_000, 30_000, 120_000]
  const windowMs = deps.windowMs ?? 10 * 60 * 1000
  const maxAttempts = deps.maxAttemptsInWindow ?? 5

  let backoffStep = 0
  let lastAttemptAt = 0
  let hasAttempted = false
  let tripped = false
  let attempts: number[] = []

  function pruneAttempts(ts: number): void {
    attempts = attempts.filter((t) => ts - t < windowMs)
  }

  async function isEligible(): Promise<boolean> {
    if (readBrainRouteState().effective === 'local_lmc') return false
    const mode = String((await deps.getMode()) || '').toLowerCase()
    const target = String((await deps.getTarget()) || '').toLowerCase()
    return mode === 'vrr' && (target.includes('8085') || target.startsWith('standalone:'))
  }

  async function tick(): Promise<KeepaliveTickResult> {
    if (!(await isEligible())) {
      return { action: 'disabled', attemptsInWindow: attempts.length, backoffStep, tripped }
    }

    const ts = nowFn()
    pruneAttempts(ts)

    let alive = false
    try {
      alive = await deps.probe()
    } catch (err) {
      deps.logger?.warn?.('[low-power:keepalive] probe failed:', String(err))
      alive = false
    }
    if (alive) {
      backoffStep = 0
      tripped = false
      return { action: 'alive', attemptsInWindow: attempts.length, backoffStep, tripped }
    }

    if (tripped || attempts.length >= maxAttempts) {
      if (!tripped) {
        tripped = true
        deps.logger?.warn?.(
          '[low-power:keepalive] circuit open: reached attempts in window:',
          maxAttempts,
        )
      }
      return { action: 'circuit_open', attemptsInWindow: attempts.length, backoffStep, tripped }
    }

    const requiredWait =
      hasAttempted && backoffStep > 0
        ? backoffLadder[Math.min(backoffStep - 1, backoffLadder.length - 1)] ?? 10_000
        : 0
    if (hasAttempted && ts - lastAttemptAt < requiredWait) {
      return { action: 'backoff_wait', attemptsInWindow: attempts.length, backoffStep, tripped }
    }

    lastAttemptAt = ts
    hasAttempted = true
    attempts.push(ts)

    let started = false
    try {
      started = await deps.start(modelId)
    } catch (err) {
      deps.logger?.warn?.('[low-power:keepalive] start failed:', String(err))
      started = false
    }

    if (started) {
      backoffStep = 0
      deps.logger?.info?.('[low-power:keepalive] started cleanly:', modelId)
      return { action: 'started', attemptsInWindow: attempts.length, backoffStep, tripped }
    }

    backoffStep = Math.min(backoffStep + 1, backoffLadder.length)
    if (attempts.length >= maxAttempts) {
      tripped = true
      deps.logger?.warn?.('[low-power:keepalive] circuit open after failed starts:', attempts.length)
    }
    return { action: 'start_failed', attemptsInWindow: attempts.length, backoffStep, tripped }
  }

  return {
    tick,
    getState: () => ({ backoffStep, lastAttemptAt, tripped, attemptsInWindow: attempts.length }),
  }
}
