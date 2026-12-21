/**
 * snowluma-auto · SnowLuma 5099「自动登录 + 指定 QQ 自动注入」领域模块
 *
 * 职责边界：
 *  - 本文件是 SnowLuma 自动化的唯一落点：配置读写、5099 回环校验、登录熔断、
 *    进程清单扫描与精准注入编排、公开脱敏状态、周期看守；
 *  - `plugins/snowluma/index.ts` 只做路由与镜像接线，不在插件目录里落任何本地配置/进程逻辑；
 *  - 绝不直调外部可执行（插件红线），所有对外动作都是 5099 的 HTTP 调用。
 *
 * 安全边界（红线）：
 *  - 上游基址只允许 http(s) + 回环主机（127.0.0.1 / localhost / ::1），非回环一律拒绝，
 *    返回 `non_loopback_blocked`，不发任何请求；
 *  - 登录返回 401/403/429、needsTotp、无效 token ⇒ 立即熔断：清 token、authLocked=true、
 *    记录 authError；熔断期间后台周期与镜像触发绝不再调 `/api/login`（防本机 IP 被限流锁死）；
 *  - `getEffectiveToken()` 只供镜像写 localStorage / 代理上游用，`getPublicAutoStatus()`
 *    逐字段构造，绝不回吐 password / token 明文。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根（server/data/local/ → ../../../）。 */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DEFAULT_UPSTREAM = 'http://127.0.0.1:5099';
const DEFAULT_CONFIG_DIR = path.join(REPO_ROOT, 'SnowLuma', 'config');
const DEFAULT_CONFIG_FILE = path.join(REPO_ROOT, 'runtime', 'snowluma-auto.json');
const WATCH_INTERVAL_MS = 3000;
const PROBE_TIMEOUT_MS = 1500;
const HTTP_TIMEOUT_MS = 5000;
const LOAD_TIMEOUT_MS = 8000;

/** 目标 QQ 进程已处于这些状态即视为无需再调 /load。 */
const BUSY_STATUSES = new Set(['online', 'loaded', 'connecting', 'loading']);

const UIN_RE = /^\d{5,15}$/;

export type AutoConfig = {
  enabled: boolean;
  autoLogin: boolean;
  autoInject: boolean;
  targetUin: string;
  password: string;
  updatedAt: string | null;
};

export type AutoConfigPatch = {
  enabled?: unknown;
  autoLogin?: unknown;
  autoInject?: unknown;
  targetUin?: unknown;
  password?: unknown;
  clearPassword?: unknown;
};

export type SaveAutoConfigResult =
  | { ok: true; config: AutoConfig }
  | { ok: false; error: string };

export type ProcessSummary = {
  pid: number;
  name: string;
  uin: string;
  nickname: string;
  status: string;
  injected: boolean;
};

export type PublicAutoStatus = {
  enabled: boolean;
  autoLogin: boolean;
  autoInject: boolean;
  targetUin: string;
  hasPassword: boolean;
  updatedAt: string | null;
  loggedIn: boolean;
  authLocked: boolean;
  authError: string | null;
  lastLoginAt: string | null;
  lastInjectAt: string | null;
  lastInjectedPid: number | null;
  lastInjectedUin: string | null;
  lastError: string | null;
  knownUins: string[];
  processes: ProcessSummary[];
};

export type EnsureResult = {
  ok: boolean;
  skipped?: string;
  error?: string;
  injected?: { pid: number; uin: string };
  status: PublicAutoStatus;
};

export type EnsureOptions = {
  force?: boolean;
  reason?: string;
};

type AutoRuntimeState = {
  cachedToken: string | null;
  authLocked: boolean;
  authError: string | null;
  lastLoginAt: string | null;
  lastInjectAt: string | null;
  lastInjectedPid: number | null;
  lastInjectedUin: string | null;
  lastEnsureAt: string | null;
  lastError: string | null;
  processesCache: ProcessSummary[];
};

const state: AutoRuntimeState = {
  cachedToken: null,
  authLocked: false,
  authError: null,
  lastLoginAt: null,
  lastInjectAt: null,
  lastInjectedPid: null,
  lastInjectedUin: null,
  lastEnsureAt: null,
  lastError: null,
  processesCache: [],
};

/** 单飞并发锁：同一时刻最多跑一轮，后来者共用同一 promise。 */
let inFlight: Promise<EnsureResult> | null = null;

/** 周期看守句柄；`unref()` 保证不挂住进程退出。 */
let watcher: NodeJS.Timeout | null = null;

const DEFAULT_CONFIG: AutoConfig = {
  enabled: false,
  autoLogin: true,
  autoInject: true,
  targetUin: '',
  password: '',
  updatedAt: null,
};

/* ------------------------------------------------------------------ */
/* 小工具                                                               */
/* ------------------------------------------------------------------ */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowIso(): string {
  return new Date().toISOString();
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asBoolean(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

/* ------------------------------------------------------------------ */
/* 配置读写（临时文件 + rename 原子替换；读坏平滑降级默认值）                */
/* ------------------------------------------------------------------ */

/** 配置文件路径：env 覆盖优先（单测隔离，绝不污染真实 runtime）。 */
function configFile(): string {
  const override = process.env.TARS_SNOWLUMA_AUTO_FILE;
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override.trim());
  return DEFAULT_CONFIG_FILE;
}

export function readAutoConfig(): AutoConfig {
  const file = configFile();
  try {
    if (!existsSync(file)) return { ...DEFAULT_CONFIG };
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const o = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const targetUin = asString(o.targetUin);
    return {
      enabled: asBoolean(o.enabled, DEFAULT_CONFIG.enabled),
      autoLogin: asBoolean(o.autoLogin, DEFAULT_CONFIG.autoLogin),
      autoInject: asBoolean(o.autoInject, DEFAULT_CONFIG.autoInject),
      targetUin: targetUin === '' || UIN_RE.test(targetUin) ? targetUin : '',
      password: asString(o.password),
      updatedAt: typeof o.updatedAt === 'string' && o.updatedAt !== '' ? o.updatedAt : null,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function writeAutoConfig(cfg: AutoConfig): void {
  const file = configFile();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

/**
 * 保存自动设置（字段级校验）。
 *  - password 非空字符串才覆盖；空串不清密码，除非 `clearPassword === true`；
 *  - 新密码 / 清密码时解除登录熔断（给用户一次纠正机会）；
 *  - targetUin 允许 '' 或 5–15 位数字。
 */
export function saveAutoConfig(patch: AutoConfigPatch): SaveAutoConfigResult {
  const prev = readAutoConfig();
  const next: AutoConfig = { ...prev };
  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') return { ok: false, error: 'invalid_enabled' };
    next.enabled = patch.enabled;
  }
  if ('autoLogin' in patch) {
    if (typeof patch.autoLogin !== 'boolean') return { ok: false, error: 'invalid_auto_login' };
    next.autoLogin = patch.autoLogin;
  }
  if ('autoInject' in patch) {
    if (typeof patch.autoInject !== 'boolean') return { ok: false, error: 'invalid_auto_inject' };
    next.autoInject = patch.autoInject;
  }
  if ('targetUin' in patch) {
    if (typeof patch.targetUin !== 'string') return { ok: false, error: 'invalid_target_uin' };
    const v = patch.targetUin;
    if (v !== '' && !UIN_RE.test(v)) return { ok: false, error: 'invalid_target_uin' };
    next.targetUin = v;
  }
  if ('password' in patch && patch.password !== undefined) {
    if (typeof patch.password !== 'string') return { ok: false, error: 'invalid_password' };
    if (patch.password !== '') {
      next.password = patch.password;
      state.authLocked = false;
      state.authError = null;
      state.lastError = null;
    }
  }
  if (patch.clearPassword === true) {
    next.password = '';
    state.authLocked = false;
    state.authError = null;
    state.lastError = null;
  }

  next.updatedAt = nowIso();
  writeAutoConfig(next);

  // 由关到开：后台快速跑一轮（在线则自动登录 + 注入；离线由 ensure 自行降级）。
  if (next.enabled && !prev.enabled) {
    void ensureSnowlumaAuto({ reason: 'config_save' }).catch(() => undefined);
  }
  return { ok: true, config: next };
}

/* ------------------------------------------------------------------ */
/* 回环校验与 HTTP 底座                                                  */
/* ------------------------------------------------------------------ */

type UpstreamResolution =
  | { ok: true; base: string }
  | { ok: false; error: 'non_loopback_blocked' };

function resolveUpstream(): UpstreamResolution {
  const raw = (process.env.TARS_SNOWLUMA_UPSTREAM_URL || DEFAULT_UPSTREAM).replace(/\/+$/, '');
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, error: 'non_loopback_blocked' };
    }
    const host = u.hostname.toLowerCase();
    const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    if (!loopback) return { ok: false, error: 'non_loopback_blocked' };
    return { ok: true, base: raw };
  } catch {
    return { ok: false, error: 'non_loopback_blocked' };
  }
}

type FetchOutcome = { res: Response } | { error: string };

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<FetchOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return { res };
  } catch (err) {
    const e = err as { name?: string; code?: string; cause?: { code?: string } };
    const code = e.code || e.cause?.code || e.name || 'fetch_failed';
    return { error: String(code) };
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await res.json();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 5099 具体协议                                                        */
/* ------------------------------------------------------------------ */

/** 探活：任何 HTTP 响应（含 401）都算上游在线；连接失败 / 超时算离线。 */
async function probeUpstream(base: string): Promise<boolean> {
  const out = await fetchWithTimeout(`${base}/api/auth/state`, { method: 'GET' }, PROBE_TIMEOUT_MS);
  return 'res' in out;
}

/** token 是否仍有效：200 = 有效，其余（尤其 401）= 失效。 */
async function validateToken(base: string, token: string): Promise<boolean> {
  const out = await fetchWithTimeout(
    `${base}/api/auth/state`,
    { method: 'GET', headers: authHeaders(token) },
    HTTP_TIMEOUT_MS,
  );
  if (!('res' in out)) return false;
  return out.res.status === 200;
}

function lockAuth(code: string): void {
  state.cachedToken = null;
  state.authLocked = true;
  state.authError = code;
  state.lastError = code;
}

/**
 * POST /api/login。返回 token 或 null；任何失败都按熔断红线落状态。
 * 401/403 ⇒ wrong_password；429 ⇒ rate_limited；needsTotp ⇒ needs_totp；
 * 200 但 token 不是非空字符串 ⇒ invalid_token。
 */
async function login(base: string, password: string): Promise<string | null> {
  const out = await fetchWithTimeout(
    `${base}/api/login`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    },
    HTTP_TIMEOUT_MS,
  );
  if (!('res' in out)) {
    state.lastError = `login_${out.error}`;
    return null;
  }
  const res = out.res;
  const json = await readJson(res);

  if (res.status === 401 || res.status === 403) {
    lockAuth('wrong_password');
    return null;
  }
  if (res.status === 429) {
    lockAuth('rate_limited');
    return null;
  }
  if (json && json.needsTotp === true) {
    lockAuth('needs_totp');
    return null;
  }
  if (res.status !== 200) {
    state.lastError = `http_${res.status}`;
    return null;
  }
  const token = json && typeof json.token === 'string' && json.token.trim() !== '' ? json.token.trim() : null;
  if (!token) {
    lockAuth('invalid_token');
    return null;
  }
  state.cachedToken = token;
  state.authLocked = false;
  state.authError = null;
  state.lastError = null;
  state.lastLoginAt = nowIso();
  return token;
}

/** 单条进程对象归一化：uin 提取口径严格按已核实协议。 */
function normalizeProcess(raw: unknown): ProcessSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const pid = Number(p.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const account = p.account && typeof p.account === 'object' ? (p.account as Record<string, unknown>) : null;
  const loggedIn = p.loggedIn === true;
  const rawUin = p.uin;
  const accountUin = account ? account.uin : undefined;
  const uin = loggedIn && rawUin !== undefined && rawUin !== null && String(rawUin) !== ''
    ? String(rawUin)
    : String(accountUin ?? rawUin ?? '');
  const nickname = account && typeof account.nickname === 'string'
    ? account.nickname
    : typeof p.nickname === 'string'
      ? p.nickname
      : '';
  return {
    pid,
    name: typeof p.name === 'string' ? p.name : '',
    uin,
    nickname,
    status: typeof p.status === 'string' ? p.status : '',
    injected: p.injected === true,
  };
}

/** GET /api/processes；401 时清 token；其它失败只记 lastError。 */
async function fetchProcesses(base: string): Promise<ProcessSummary[] | null> {
  if (!state.cachedToken) return null;
  const out = await fetchWithTimeout(
    `${base}/api/processes`,
    { method: 'GET', headers: authHeaders(state.cachedToken) },
    HTTP_TIMEOUT_MS,
  );
  if (!('res' in out)) {
    state.lastError = `processes_${out.error}`;
    return null;
  }
  const res = out.res;
  if (res.status === 401) {
    invalidateTokenOn401();
    return null;
  }
  if (res.status !== 200) {
    state.lastError = `http_${res.status}`;
    return null;
  }
  const json = await readJson(res);
  const listRaw = json && Array.isArray(json.list) ? json.list : [];
  const list: ProcessSummary[] = [];
  for (const item of listRaw) {
    const normalized = normalizeProcess(item);
    if (normalized) list.push(normalized);
  }
  state.processesCache = list;
  return list;
}

type LoadOutcome = { ok: boolean; status: number | null };

async function postLoad(base: string, pid: number): Promise<LoadOutcome> {
  if (!state.cachedToken) return { ok: false, status: null };
  const out = await fetchWithTimeout(
    `${base}/api/processes/${encodeURIComponent(String(pid))}/load`,
    { method: 'POST', headers: authHeaders(state.cachedToken) },
    LOAD_TIMEOUT_MS,
  );
  if (!('res' in out)) return { ok: false, status: null };
  return { ok: out.res.ok, status: out.res.status };
}

/* ------------------------------------------------------------------ */
/* 公开状态 / token 出口                                                 */
/* ------------------------------------------------------------------ */

/** 仅镜像内部使用：写浏览器 localStorage / 代理上游；严禁进 JSON 响应或日志。 */
export function getEffectiveToken(): string | null {
  return state.cachedToken;
}

export function invalidateTokenOn401(): void {
  state.cachedToken = null;
}

/** 扫描 SnowLuma/config/onebot_<uin>.json 文件名，去重排序。 */
export function getKnownUins(): string[] {
  const override = process.env.TARS_SNOWLUMA_CONFIG_DIR;
  const dir = typeof override === 'string' && override.trim() !== ''
    ? path.resolve(override.trim())
    : DEFAULT_CONFIG_DIR;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const seen = new Set<string>();
  for (const name of entries) {
    const m = /^onebot_(\d{5,15})\.json$/.exec(name);
    if (m) seen.add(m[1]);
  }
  return [...seen].sort();
}

/** 完全脱敏公开状态：逐字段构造，绝不带 password / token。 */
export function getPublicAutoStatus(): PublicAutoStatus {
  const cfg = readAutoConfig();
  return {
    enabled: cfg.enabled,
    autoLogin: cfg.autoLogin,
    autoInject: cfg.autoInject,
    targetUin: cfg.targetUin,
    hasPassword: cfg.password !== '',
    updatedAt: cfg.updatedAt,
    loggedIn: state.cachedToken !== null,
    authLocked: state.authLocked,
    authError: state.authError,
    lastLoginAt: state.lastLoginAt,
    lastInjectAt: state.lastInjectAt,
    lastInjectedPid: state.lastInjectedPid,
    lastInjectedUin: state.lastInjectedUin,
    lastError: state.lastError,
    knownUins: getKnownUins(),
    processes: state.processesCache.map((p) => ({ ...p })),
  };
}

/* ------------------------------------------------------------------ */
/* 核心编排                                                             */
/* ------------------------------------------------------------------ */

async function runEnsure(opts: EnsureOptions): Promise<EnsureResult> {
  state.lastEnsureAt = nowIso();
  const cfg = readAutoConfig();

  if (!cfg.enabled && !opts.force) {
    return { ok: true, skipped: 'disabled', status: getPublicAutoStatus() };
  }

  state.lastError = null;

  const upstream = resolveUpstream();
  if (!upstream.ok) {
    state.lastError = upstream.error;
    return { ok: false, error: upstream.error, status: getPublicAutoStatus() };
  }
  const base = upstream.base;

  // ① 上游可达性：离线不清 authLocked，只清旧 token / 进程缓存（5099 重启后旧签名失效）。
  const reachable = await probeUpstream(base);
  if (!reachable) {
    state.cachedToken = null;
    state.processesCache = [];
    state.lastError = 'upstream_offline';
    return { ok: false, error: 'upstream_offline', status: getPublicAutoStatus() };
  }

  // ② 登录维护：已有 token 先验签；失效 / 缺失且具备条件再登一次。
  let token = state.cachedToken;
  if (token) {
    const valid = await validateToken(base, token);
    if (!valid) {
      state.cachedToken = null;
      token = null;
    }
  }
  if (!token) {
    const force = opts.force === true;
    // 熔断期间：只有 force（用户显式「立即自动执行」）才允许临时再试一次。
    const canLogin = (cfg.enabled || force) && cfg.autoLogin && cfg.password !== '' && (!state.authLocked || force);
    if (canLogin) {
      token = await login(base, cfg.password);
    }
  }

  // ③ 进程清单 + 精准注入。
  let list: ProcessSummary[] | null = null;
  if (state.cachedToken) list = await fetchProcesses(base);

  let injected: { pid: number; uin: string } | undefined;
  if (list && (cfg.enabled || opts.force) && cfg.autoInject && cfg.targetUin !== '') {
    const matched = list.filter((p) => p.uin === cfg.targetUin);
    const alreadySettled = matched.some((p) => p.injected || BUSY_STATUSES.has(p.status));
    if (!alreadySettled) {
      const candidate = matched.find((p) => !p.injected && p.status === 'available');
      if (candidate) {
        const outcome = await postLoad(base, candidate.pid);
        if (outcome.status === 401) invalidateTokenOn401();
        if (outcome.ok) {
          state.lastInjectAt = nowIso();
          state.lastInjectedPid = candidate.pid;
          state.lastInjectedUin = cfg.targetUin;
          injected = { pid: candidate.pid, uin: cfg.targetUin };
        } else {
          state.lastError = outcome.status === null ? 'load_failed' : `load_http_${outcome.status}`;
        }
      }
    }
  }

  return {
    ok: !state.authLocked,
    ...(injected ? { injected } : {}),
    status: getPublicAutoStatus(),
  };
}

/** 单飞执行一轮自动登录 + 注入；并发调用共享同一 promise。 */
export function ensureSnowlumaAuto(opts: EnsureOptions = {}): Promise<EnsureResult> {
  if (inFlight) return inFlight;
  const p = runEnsure(opts).finally(() => {
    if (inFlight === p) inFlight = null;
  });
  inFlight = p;
  return p;
}

/** 只刷进程清单（GET ?refresh=1 用），不会触发登录，避免密码错反复 401。 */
export async function refreshSnowlumaProcesses(): Promise<void> {
  if (state.cachedToken) {
    const upstream = resolveUpstream();
    if (!upstream.ok) return;
    await fetchProcesses(upstream.base);
    return;
  }
  const cfg = readAutoConfig();
  if (cfg.enabled && cfg.autoLogin && cfg.password !== '' && !state.authLocked) {
    await ensureSnowlumaAuto({ reason: 'manual_refresh' });
  }
}

/* ------------------------------------------------------------------ */
/* 周期看守 / 单测复位                                                   */
/* ------------------------------------------------------------------ */

/** 3000ms 周期；仅 enabled 时跑；`unref()` 不挂住进程退出。 */
export function startAutoWatcher(): void {
  if (watcher) return;
  watcher = setInterval(() => {
    try {
      if (readAutoConfig().enabled) void ensureSnowlumaAuto({ reason: 'watcher' });
    } catch {
      /* 看守失败不影响主进程 */
    }
  }, WATCH_INTERVAL_MS);
  watcher.unref?.();
}

export function stopAutoWatcher(): void {
  if (!watcher) return;
  clearInterval(watcher);
  watcher = null;
}

/** 仅单测：清空内存运行态与看守（不碰磁盘配置）。 */
export function resetSnowlumaAutoForTest(): void {
  stopAutoWatcher();
  state.cachedToken = null;
  state.authLocked = false;
  state.authError = null;
  state.lastLoginAt = null;
  state.lastInjectAt = null;
  state.lastInjectedPid = null;
  state.lastInjectedUin = null;
  state.lastEnsureAt = null;
  state.lastError = null;
  state.processesCache = [];
  inFlight = null;
}
