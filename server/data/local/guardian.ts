/**
 * guardian · 看守守护领域模块（老面板停掉后的看守兜底）
 *
 * 职责：
 *  - 只读 `.watchdog.json` 的 gateway 意图与累计重启次数（绝不写回）；
 *  - 对 gateway(8080) 做真实 TCP 探活；未接管的项如实报 supervisedBy='none'；
 *  - gateway 仅当用户显式 adopt 后，才按与老面板同口径的节流/退避/每小时上限自动拉起；
 *  - tts（Breeze TTS 2 / 9881）由外部守卫 tts-launch 管理，本模块只读探活，不接管、不拉起；
 *  - continuity 自动备份、daily 存档这两件老面板定时器活，本模块不接管，health 里如实披露无人看守。
 *
 * 口径对齐老面板 <QQ_AGENT_ROOT>\gui\server.mjs：
 *  - gateway：settle 12s，首轮间隔 30s，退避 30×2^n，每小时上限 6；在线满 5 分钟清断路预算。
 *
 * 安全边界：
 *  - 出站只连本机回环端口；拉起命令与老面板逐字一致；子进程 windowsHide 不闪窗；
 *  - 状态只落 runtime/guardian.json，不碰 .watchdog.json；token 校验在核心路由层。
 */
import { execFile, spawnSync } from 'node:child_process';
import {
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  existsSync,
  mkdirSync,
  appendFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WD_FILE, LOG_DIR, readPorts, NEW_ARCHIVE_DIR } from './paths.ts';
import { probePort } from './bridge-client.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const RUNTIME_DIR = join(REPO_ROOT, 'runtime');
const STATE_FILE = join(RUNTIME_DIR, 'guardian.json');
const LOG_FILE = join(RUNTIME_DIR, 'guardian.log');

/* ── 与老面板逐字对齐的拉起目标 ─────────────────────────────────────── */
/** 仓外第三方件（E:\APPS\PHP），可用 TARS_PY_EXE 覆盖。 */
const PY_EXE = process.env.TARS_PY_EXE || 'E:\\APPS\\PHP\\python.EXE';
const LMC_DIR = '<AI_WORKSPACE>';
const LMC_SCRIPT = join(LMC_DIR, 'scripts', 'lmc_vlm.py');

/* ── 与老面板对齐的节流常量（仅 gateway 托管目标使用） ──────────────── */
const GW_SETTLE_MS = 12_000;
const GW_MIN_GAP_MS = 30_000;
const GW_MAX_PER_HOUR = 6;
const TICK_MS = 10_000;
const HEALTHY_UPTIME_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PROBE_TIMEOUT = 700;
/* 裸控制台窗口检测：缓存窗口（避免每次 health 都起 PowerShell 子进程）。 */
const NAKED_CACHE_MS = 10_000;
const NAKED_PS =
  "Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne '' } | ForEach-Object { $_.Id }";

export type TargetId = 'gateway' | 'tts';
type Desired = 'running' | 'stopped' | 'unknown';

type ItemRuntime = {
  adopted: boolean;
  spawnAt: number;
  lastAt: number;
  tries: number;
  events: number[];
  gaveUp: boolean;
  upSince: number;
  restarts: number;
  lastWhy: string;
};

type GuardianState = {
  updatedAt: string;
  items: Record<TargetId, ItemRuntime>;
};

type TargetCfg = {
  label: string;
  settleMs: number;
  minGapMs: number;
  maxPerHour: number;
};

const CFG: Record<TargetId, TargetCfg> = {
  gateway: { label: 'LMC 网关', settleMs: GW_SETTLE_MS, minGapMs: GW_MIN_GAP_MS, maxPerHour: GW_MAX_PER_HOUR },
  tts: { label: 'Breeze TTS 2', settleMs: 0, minGapMs: 0, maxPerHour: 0 },
};

const TARGET_IDS: TargetId[] = ['gateway', 'tts'];

/* ── 日志（只进 runtime/guardian.log，不进响应体） ───────────────────── */
function logLine(level: string, msg: string): void {
  try {
    mkdirSync(RUNTIME_DIR, { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} [${level}] ${msg}\n`, 'utf8');
  } catch {
    /* 日志失败不影响主路径 */
  }
}

/* ── 状态文件读写（临时文件 + rename 原子替换） ────────────────────── */
function defaultItem(): ItemRuntime {
  return { adopted: false, spawnAt: 0, lastAt: 0, tries: 0, events: [], gaveUp: false, upSince: 0, restarts: 0, lastWhy: '' };
}

function defaultState(): GuardianState {
  return { updatedAt: new Date().toISOString(), items: { gateway: defaultItem(), tts: defaultItem() } };
}

function plain(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function loadState(): GuardianState {
  const ds = defaultState();
  let raw: string;
  try {
    raw = readFileSync(STATE_FILE, 'utf8');
  } catch {
    return ds;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return ds;
  }
  const items = plain(parsed).items;
  for (const id of TARGET_IDS) {
    const it = plain(items[id]);
    ds.items[id] = {
      ...ds.items[id],
      adopted: it.adopted === true,
      spawnAt: Number(it.spawnAt) || 0,
      lastAt: Number(it.lastAt) || 0,
      tries: Number(it.tries) || 0,
      events: Array.isArray(it.events) ? it.events.filter((n) => Number.isFinite(n)) : [],
      gaveUp: it.gaveUp === true,
      upSince: Number(it.upSince) || 0,
      restarts: Number(it.restarts) || 0,
      lastWhy: typeof it.lastWhy === 'string' ? it.lastWhy : '',
    };
  }
  return ds;
}

function persistState(state: GuardianState): void {
  state.updatedAt = new Date().toISOString();
  const out = JSON.stringify(state, null, 2);
  JSON.parse(out); // 序列化产物回解析校验
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const tmp = join(RUNTIME_DIR, `.guardian.json.tmp-${process.pid}`);
  writeFileSync(tmp, out, 'utf8');
  renameSync(tmp, STATE_FILE);
}

/* ── .watchdog.json 只读快照 ────────────────────────────────────────── */
type WdSnap = { desired: Desired; restarts: number };
type BridgeSnap = { desired: Desired; desiredAt: number | null; enabled: boolean; restarts: number };
type WdSnapshot = {
  bridge: BridgeSnap;
  panelDesired: Desired;
  gateway: WdSnap;
  tts: WdSnap;
};

/** 老前端设置页沿用的来源标签（老面板 /api/health 的展示字符串）。 */
const LEGACY_SOURCE = '3110/api/health';

function normDesired(v: unknown, fallback: Desired): Desired {
  return v === 'running' || v === 'stopped' || v === 'unknown' ? v : fallback;
}

function normInt(v: unknown): number {
  return Number.isInteger(v) && (v as number) >= 0 ? (v as number) : 0;
}

function normDesiredAt(v: unknown): number | null {
  return Number.isFinite(v) && (v as number) > 0 ? (v as number) : null;
}

function readWatchdog(): WdSnapshot {
  const fallback: WdSnapshot = {
    bridge: { desired: 'running', desiredAt: null, enabled: true, restarts: 0 },
    panelDesired: 'running',
    gateway: { desired: 'running', restarts: 0 },
    tts: { desired: 'running', restarts: 0 },
  };
  let raw: string;
  try {
    raw = readFileSync(WD_FILE, 'utf8');
  } catch {
    return fallback;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
  const o = plain(parsed);
  const gw = plain(o.gateway);
  const tt = plain(o.tts);
  return {
    bridge: {
      desired: normDesired(o.desired, 'running'),
      desiredAt: normDesiredAt(o.desiredAt),
      enabled: o.enabled !== false,
      restarts: normInt(o.restarts),
    },
    panelDesired: normDesired(o.panelDesired, 'running'),
    gateway: { desired: normDesired(gw.desired, 'running'), restarts: normInt(gw.restarts) },
    tts: { desired: normDesired(tt.desired, 'running'), restarts: normInt(tt.restarts) },
  };
}

/* ── 裸控制台窗口检测（node 进程带可见顶层窗口） ─────────────────────── */
type NakedSnap = { at: number; pids: number[] };
let nakedCache: NakedSnap | null = null;

/**
 * 枚举 node 进程里 MainWindowHandle 非 0 且 MainWindowTitle 非空的项（即带可见控制台/顶层窗口）。
 * 结果缓存 NAKED_CACHE_MS；子进程 windowsHide 不闪窗，超时 3s，失败按干净处理。
 */
function detectNakedConsoles(now: number): number[] {
  if (nakedCache && now - nakedCache.at < NAKED_CACHE_MS) return nakedCache.pids;
  let pids: number[] = [];
  try {
    const out = spawnSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', NAKED_PS],
      { timeout: 3000, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 },
    );
    pids = String(out.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    pids = [];
  }
  nakedCache = { at: now, pids };
  return pids;
}

function clearNakedCache(): void {
  nakedCache = null;
}

/* ── 节流决策（纯函数口径，便于断言） ────────────────────────────────── */
export type Decision = {
  action: 'spawn' | 'skip';
  reason: string;
  gapMs: number;
  events: number;
  tries: number;
};

export function decide(
  id: TargetId,
  rt: ItemRuntime,
  desired: Desired,
  alive: boolean,
  now: number,
): Decision {
  const cfg = CFG[id];
  const base: Omit<Decision, 'action' | 'reason' | 'gapMs'> = { events: rt.events.length, tries: rt.tries };

  if (desired === 'stopped') return { ...base, action: 'skip', reason: 'desired_stopped', gapMs: 0 };
  if (alive) return { ...base, action: 'skip', reason: 'alive', gapMs: 0 };
  if (!rt.adopted) return { ...base, action: 'skip', reason: 'not_adopted', gapMs: 0 };
  if (rt.spawnAt && now - rt.spawnAt < cfg.settleMs) {
    return { ...base, action: 'skip', reason: 'settle', gapMs: cfg.settleMs - (now - rt.spawnAt) };
  }
  if (rt.gaveUp) return { ...base, action: 'skip', reason: 'gave_up', gapMs: 0 };

  rt.events = rt.events.filter((t) => now - t < HOUR_MS);
  if (rt.events.length >= cfg.maxPerHour) {
    rt.gaveUp = true;
    return { ...base, action: 'skip', reason: 'hourly_cap', gapMs: 0 };
  }

  const gap = cfg.minGapMs * Math.pow(2, Math.min(rt.tries, 4));
  if (rt.lastAt && now - rt.lastAt < gap) {
    return { ...base, action: 'skip', reason: 'gap', gapMs: gap - (now - rt.lastAt) };
  }
  return { ...base, action: 'spawn', reason: 'down', gapMs: 0 };
}

/* ── 拉起（与老面板同命令、同参数） ─────────────────────────────────── */
function recordSpawn(rt: ItemRuntime, why: string, now: number): void {
  rt.tries += 1;
  rt.spawnAt = now;
  rt.lastAt = now;
  rt.lastWhy = why;
  rt.events.push(now);
  rt.restarts += 1;
}

function spawnGateway(rt: ItemRuntime, why: string, now: number): void {
  if (!existsSync(PY_EXE) || !existsSync(LMC_SCRIPT)) {
    logLine('error', '拉不起 LMC 网关：解释器或 lmc_vlm.py 缺失');
    return;
  }
  execFile(
    PY_EXE,
    [LMC_SCRIPT, 'gateway-start'],
    { cwd: LMC_DIR, windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024, encoding: 'utf8' },
    (err, stdout, stderr) => {
      const code = err && typeof err.code === 'number' ? err.code : err ? 'spawn 失败' : 0;
      const out = String(stdout || '').trim();
      const tail = [out, String(stderr || '').trim()].filter(Boolean).join(' | ').slice(0, 300);
      logLine('info', `gateway-start 退出 ${code}${tail ? '：' + tail : ''}`);
    },
  );
  recordSpawn(rt, why, now);
  logLine('info', `已拉起 LMC 网关（累计第 ${rt.restarts} 次 · 原因：${why}）`);
}

/* ── 单目标评估：探活 → 决策 → 必要时拉起 ───────────────────────────── */
async function evaluate(id: TargetId, now: number = Date.now()): Promise<Decision> {
  const state = loadState();
  const rt = state.items[id];
  const wd = readWatchdog()[id];
  const ports = readPorts();
  const port = id === 'gateway' ? ports.localModel : ports.tts;
  const alive = await probePort(port, PROBE_TIMEOUT);

  const decision = decide(id, rt, wd.desired, alive, now);
  /* tts（Breeze TTS 2）由外部守卫 tts-launch 管理：guardian 只读探活，永不接管 / 不自动拉起。 */
  if (id === 'tts') decision.action = 'skip';

  if (alive) {
    rt.tries = 0;
    rt.gaveUp = false;
    rt.spawnAt = 0;
    if (!rt.upSince) rt.upSince = now;
    if (now - rt.upSince >= HEALTHY_UPTIME_MS) rt.events = [];
  } else {
    rt.upSince = 0;
  }

  if (decision.action === 'spawn' && id === 'gateway') {
    const why = rt.tries === 0 ? '端口未监听' : `端口仍未监听（第 ${rt.tries + 1} 次尝试）`;
    spawnGateway(rt, why, now);
  }
  persistState(state);
  return decision;
}

/* ── 定时器（单例，unref 不阻止进程退出） ───────────────────────────── */
let timer: ReturnType<typeof setInterval> | null = null;

export function startSupervisor(): void {
  if (timer) return;
  timer = setInterval(() => {
    void tickAll();
  }, TICK_MS);
  timer.unref();
}

export function stopSupervisor(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

async function tickAll(): Promise<void> {
  for (const id of TARGET_IDS) {
    try {
      await evaluate(id);
    } catch (e) {
      logLine('error', `${id} tick 异常：${(e && e.message) || e}`);
    }
  }
}

/* ── 对外接口：health ────────────────────────────────────────────────── */
export type GuardianHealthItem = {
  id: string;
  desired: string;
  alive: boolean;
  port: number | null;
  lastCheckAt: number;
  restarts: number;
  supervisedBy: 'guardian' | 'none';
  note: string;
};

/** 老面板 /api/health 兼容形状：设置页按这些子键渲染（watchdog / panelWatchdog / ts / source）。 */
export type GuardianLegacyHealth = {
  watchdog: {
    desired: Desired;
    desiredAt: number | null;
    enabled: boolean;
    gaveUp: boolean;
    tries: number;
    restarts: number;
    bridgePort: number;
  };
  panelWatchdog: { desired: Desired; revives: boolean };
  ts: number;
  source: string;
};

export type GuardianHealthResponse = {
  ok: true;
  items: GuardianHealthItem[];
} & GuardianLegacyHealth;

/** daily-archive 真探：只读新归档根，绝不写盘。 */
const DAILY_ARCHIVE_FRESH_MS = 36 * 60 * 60 * 1000;
const DAILY_ARCHIVE_STATE_REL = 'bridge-state/state-social-v2.json';
const DAILY_SNAP_RE = /^snap-\d{8}-\d{6}$/;

function probeDailyArchive(now: number): {
  alive: boolean;
  latestId: string | null;
  ageHours: number | null;
  hasBridgeState: boolean;
  note: string;
} {
  let names: string[] = [];
  try {
    names = readdirSync(NEW_ARCHIVE_DIR);
  } catch {
    names = [];
  }
  const cands: Array<{ id: string; at: number }> = [];
  for (const id of names) {
    if (!DAILY_SNAP_RE.test(id)) continue;
    const dir = join(NEW_ARCHIVE_DIR, id);
    let at = 0;
    try {
      at = statSync(dir).mtimeMs;
    } catch {
      continue;
    }
    try {
      const mf = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
      if (typeof mf.createdAtMs === 'number' && Number.isFinite(mf.createdAtMs)) at = mf.createdAtMs;
    } catch {
      /* manifest 读不到就用目录 mtime */
    }
    cands.push({ id, at });
  }
  cands.sort((a, b) => b.at - a.at);
  const latest = cands[0];
  if (!latest) {
    return {
      alive: false,
      latestId: null,
      ageHours: null,
      hasBridgeState: false,
      note: '新归档根下还没有任何 snap 快照；建议在存档页立即建档，或接回每天 03:05 的定时器。',
    };
  }
  const ageMs = Math.max(0, now - latest.at);
  const ageHours = Math.round((ageMs / (60 * 60 * 1000)) * 10) / 10;
  const hasBridgeState = existsSync(join(NEW_ARCHIVE_DIR, latest.id, DAILY_ARCHIVE_STATE_REL));
  const fresh = ageMs <= DAILY_ARCHIVE_FRESH_MS;
  const alive = fresh && hasBridgeState;
  const note = alive
    ? '最新快照 ' + latest.id + '（' + ageHours + 'h 前）且含 ' + DAILY_ARCHIVE_STATE_REL + '，归档链正常。'
    : fresh
      ? '最新快照 ' + latest.id + ' 在 ' + ageHours + 'h 内，但缺 ' + DAILY_ARCHIVE_STATE_REL + '（旧版快照未含桥状态），建议重新建档。'
      : '距上次存档 ' + ageHours + 'h，已超 ' + DAILY_ARCHIVE_FRESH_MS / (60 * 60 * 1000) + 'h 阈值；建议手动建档或接回定时器。';
  return { alive, latestId: latest.id, ageHours, hasBridgeState, note };
}

export async function getHealth(): Promise<GuardianHealthResponse> {
  const now = Date.now();
  const state = loadState();
  const wd = readWatchdog();
  const ports = readPorts();
  const items: GuardianHealthItem[] = [];

  for (const id of TARGET_IDS) {
    const rt = state.items[id];
    const port = id === 'gateway' ? ports.localModel : ports.tts;
    const alive = await probePort(port, PROBE_TIMEOUT);
    const supervisedBy: 'guardian' | 'none' = rt.adopted ? 'guardian' : 'none';
    const note =
      id === 'tts'
        ? 'Breeze TTS 2 由外部守卫 tts-launch 管理；guardian 只读探活，不接管、不自动拉起。'
        : supervisedBy === 'guardian'
          ? `由 guardian 插件看守（已接管）· 最近原因：${rt.lastWhy || '—'}`
          : '原由老面板看守，已停用，现无人看守。可在本页接管后由 guardian 自动探活拉起。';
    items.push({
      id,
      desired: wd[id].desired,
      alive,
      port,
      lastCheckAt: now,
      restarts: wd[id].restarts,
      supervisedBy,
      note,
    });
  }

  items.push({
    id: 'continuity-backup',
    desired: 'running',
    alive: false,
    port: null,
    lastCheckAt: now,
    restarts: 0,
    supervisedBy: 'none',
    note: '原由老面板每 10 分钟自动检查并推送（continuity/backup.mjs）；老面板停用后现无人看守。替代：手动在存档页触发推送，或后续由新 TARS 定时器接管。',
  });
  const dailyArchive = probeDailyArchive(now);
  items.push({
    id: 'daily-archive',
    desired: 'running',
    alive: dailyArchive.alive,
    port: null,
    lastCheckAt: now,
    restarts: 0,
    supervisedBy: 'none',
    note: dailyArchive.note,
  });

  // 裸控制台窗口：alive=true 表示发现带可见窗口的 node 进程（异常），false 表示干净。
  const nakedPids = detectNakedConsoles(now);
  const nakedNote =
    nakedPids.length === 0
      ? '应为空；非空表示有 node 进程带可见控制台窗口'
      : `发现 ${nakedPids.length} 个带可见控制台窗口的 node 进程：${nakedPids
          .slice(0, 3)
          .join(', ')}${nakedPids.length > 3 ? ` 等 ${nakedPids.length} 个` : ''}`;
  items.push({
    id: 'naked-console',
    desired: 'hidden',
    alive: nakedPids.length > 0,
    port: 0,
    lastCheckAt: now,
    restarts: 0,
    supervisedBy: 'guardian',
    note: nakedNote,
  });

  const panelDesired = wd.panelDesired;
  return {
    ok: true,
    items,
    // 老形状兼容：顶层账本是桥的看守意图；面板自身意图取 panelDesired。
    watchdog: {
      desired: wd.bridge.desired,
      desiredAt: wd.bridge.desiredAt,
      enabled: wd.bridge.enabled,
      gaveUp: false,
      tries: 0,
      restarts: wd.bridge.restarts,
      bridgePort: ports.bridgeCtrl,
    },
    panelWatchdog: { desired: panelDesired, revives: panelDesired !== 'stopped' },
    ts: now,
    source: LEGACY_SOURCE,
  };
}

/* ── 对外接口：adopt 开关 ────────────────────────────────────────────── */
export type AdoptResult = { ok: boolean; error?: string; id?: TargetId; adopt?: boolean };

export function setAdopt(id: string, adopt: boolean): AdoptResult {
  if (id !== 'gateway' && id !== 'tts') return { ok: false, error: 'unknown_target' };
  const target = id as TargetId;
  const state = loadState();
  state.items[target].adopted = adopt === true;
  persistState(state);
  logLine('info', `${target} adopt=${adopt === true}`);
  return { ok: true, id: target, adopt: adopt === true };
}

/* ── 测试钩子（不进 HTTP 路由） ─────────────────────────────────────── */
export const __test = {
  loadState,
  persistState,
  decide,
  readWatchdog,
  evaluate,
  detectNakedConsoles,
  clearNakedCache,
  reset(): void {
    try {
      rmSync(STATE_FILE, { force: true });
    } catch {
      /* ignore */
    }
  },
  state(): GuardianState {
    return loadState();
  },
};
