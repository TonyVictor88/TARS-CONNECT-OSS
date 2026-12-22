/**
 * M3 陪看（see）—— 直连本机桥 3100 取快照列表 / 帧图 / 陪看状态。
 *
 * 控制台令牌只在 bridge-client 内部读取与携带，本模块与最终响应体都不出现凭据；
 * 二进制帧图原样透传。桥不在 ⇒ 503 形状，桥报错 ⇒ 502 形状，与老面板 handler 一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { bridgeApi, bridgeRaw, probePort } from './bridge-client.ts';
import { BRIDGE_CONFIG, BRIDGE_DIR, readPorts } from './paths.ts';
import { createSashMemory, validateActionChunkJson, type ActionChunk } from './see-sash.ts';

export type LocalGetResult = {
  ok: boolean;
  error?: string;
  items?: unknown[];
  [key: string]: unknown;
};

export type LocalRawResult = {
  ok: boolean;
  status: number;
  contentType: string;
  buffer: Buffer;
};

function offline(port: number): LocalGetResult {
  return { ok: false, error: `桥未连接（${port} 上没有进程在监听）`, items: [] };
}

/** GET /api/see/shots?limit=N：最近几次看过的画面，限流 1~50，默认 20。 */
export async function seeShots(limitRaw: string | null): Promise<{ status: number; body: LocalGetResult }> {
  const ports = readPorts();
  const online = await probePort(ports.bridgeCtrl).catch(() => false);
  if (!online) return { status: 503, body: offline(ports.bridgeCtrl) };
  const limit = Math.min(50, Math.max(1, Number(limitRaw) || 20));
  try {
    const data = (await bridgeApi(`/api/see/shots?limit=${limit}`, { timeoutMs: 8000 })) as Record<string, unknown>;
    return { status: 200, body: { ok: true, ...data } };
  } catch (e) {
    return { status: 502, body: { ok: false, error: String((e as Error).message || e), items: [] } };
  }
}

/** GET /api/see/watch：当前陪看会话状态。 */
export async function seeWatch(): Promise<{ status: number; body: LocalGetResult }> {
  const ports = readPorts();
  const online = await probePort(ports.bridgeCtrl).catch(() => false);
  if (!online) return { status: 503, body: offline(ports.bridgeCtrl) };
  try {
    const data = (await bridgeApi('/api/see/watch', { timeoutMs: 8000 })) as Record<string, unknown>;
    return { status: 200, body: { ok: true, ...data } };
  } catch (e) {
    return { status: 502, body: { ok: false, error: String((e as Error).message || e), items: [] } };
  }
}

/** GET /api/see/shot?dir=&n=：取回一帧二进制；入参白名单由调用方先卡。 */
export async function seeShotRaw(dir: string, n: string): Promise<LocalRawResult> {
  const ports = readPorts();
  const online = await probePort(ports.bridgeCtrl).catch(() => false);
  if (!online) return { ok: false, status: 503, contentType: '', buffer: Buffer.alloc(0) };
  try {
    const raw = await bridgeRaw(`/api/see/shot?dir=${encodeURIComponent(dir)}&n=${encodeURIComponent(n)}`, { timeoutMs: 8000 });
    return { ok: raw.status === 200 && raw.contentType.startsWith('image/'), status: raw.status, contentType: raw.contentType, buffer: raw.buffer };
  } catch (e) {
    return { ok: false, status: 502, contentType: '', buffer: Buffer.alloc(0) };
  }
}

/* ------------------------------------------------------------------ */
/* W219：保看留档缓存安全清盘                                            */
/* ------------------------------------------------------------------ */

export interface ClearSeeCacheResult {
  ok: true;
  clearedFiles: number;
  freedBytes: number;
  skipped: number;
}

/**
 * 留档根目录（与桥侧 resolveSeeShotsDir 同口径）：
 * config.see.shotsDir > 环境变量 SEE_SHOTS_DIR > <qq-bridge>/state/see-shots。
 * 只解析路径，不做任何删除。
 */
function resolveShotsDir(customDir?: string): string {
  const given = typeof customDir === 'string' ? customDir.trim() : '';
  if (given) return path.resolve(given);
  try {
    const cfg = JSON.parse(fs.readFileSync(BRIDGE_CONFIG, 'utf8')) as { see?: { shotsDir?: unknown } };
    const fromCfg = typeof cfg?.see?.shotsDir === 'string' ? cfg.see.shotsDir.trim() : '';
    if (fromCfg) return path.resolve(fromCfg);
  } catch {
    /* 配置缺失 / 非法 JSON：按环境变量与缺省目录继续 */
  }
  const fromEnv = String(process.env.SEE_SHOTS_DIR || '').trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(BRIDGE_DIR, 'state', 'see-shots');
}

/**
 * 递归删除单个条目：绝不删根目录本身、绝不跟随符号链接（符号链接只删链接本身）。
 * 越界路径直接拒绝；单条失败抛给上层计数，不中断整轮。
 */
function removeEntrySafe(targetPath: string, rootDir: string): { files: number; bytes: number; skipped: number } {
  const resolved = path.resolve(targetPath);
  const rel = path.relative(rootDir, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`refused out-of-bounds path: ${resolved}`);
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    return { files: 0, bytes: 0, skipped: 1 };
  }

  if (stat.isSymbolicLink()) {
    fs.unlinkSync(resolved);
    return { files: 1, bytes: 0, skipped: 0 };
  }

  if (stat.isDirectory()) {
    let files = 0;
    let bytes = 0;
    let skipped = 0;
    for (const name of fs.readdirSync(resolved)) {
      try {
        const sub = removeEntrySafe(path.join(resolved, name), rootDir);
        files += sub.files;
        bytes += sub.bytes;
        skipped += sub.skipped;
      } catch {
        skipped += 1;
      }
    }
    try {
      fs.rmdirSync(resolved);
    } catch {
      skipped += 1;
    }
    return { files, bytes, skipped };
  }

  const size = Number.isFinite(stat.size) ? stat.size : 0;
  fs.unlinkSync(resolved);
  return { files: 1, bytes: size, skipped: 0 };
}

/**
 * 清空 see-shots 留档缓存（保留 see-shots 目录本身）。
 * 硬守卫：目录末段必须是 see-shots，且目录本身不得是符号链接，杜绝误配置清掉整个 state 目录。
 */
export function clearSeeShotsCache(customDir?: string): ClearSeeCacheResult {
  const rootDir = resolveShotsDir(customDir);
  if (path.basename(rootDir).toLowerCase() !== 'see-shots') {
    throw new Error(`invalid see-shots directory: ${rootDir}`);
  }
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch {
    return { ok: true, clearedFiles: 0, freedBytes: 0, skipped: 0 };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`refused non-directory or symlinked see-shots root: ${rootDir}`);
  }

  let clearedFiles = 0;
  let freedBytes = 0;
  let skipped = 0;
  for (const name of fs.readdirSync(rootDir)) {
    try {
      const res = removeEntrySafe(path.join(rootDir, name), rootDir);
      clearedFiles += res.files;
      freedBytes += res.bytes;
      skipped += res.skipped;
    } catch {
      skipped += 1;
    }
  }
  return { ok: true, clearedFiles, freedBytes, skipped };
}

/* ------------------------------------------------------------------ */
/* W252-B：自主陪伴控制核（5态状态机 + Sidecar/VLM/SASH 调度，零全局单例） */
/* ------------------------------------------------------------------ */

export type CompanionState = 'idle' | 'watching' | 'playing' | 'paused_by_guard' | 'emergency_stopped';
export type PlayBackend = string;
export type PlayInputDriver = 'dual_bg' | 'sendinput' | 'adb' | 'vigem';

export interface PlayBackendOption {
  id: string;
  label: string;
  kind: 'local' | 'cloud';
  available: boolean;
}

export interface MouseModeOption {
  id: 'abs' | 'rel';
  label: string;
}

export interface CompanionAuditEntry {
  atMs: number;
  kind: string;
  detail: string;
  state: CompanionState;
}

export interface CompanionSidecarClient {
  listWindows?: () => Promise<Array<{ hwnd: number; title: string; exeName: string; width: number; height: number; blocked: boolean; blockReason: string }>>;
  arm?: (params: { epoch: number; targetHwnd: number; title?: string; exeName?: string; inputDriver?: PlayInputDriver }) => Promise<{ ok: boolean; error?: string }>;
  disarm?: (targetState?: 'idle' | 'watching') => Promise<{ ok: boolean }>;
  emergencyStop?: () => Promise<{ ok: boolean }>;
  resetEmergency?: () => Promise<{ ok: boolean }>;
  sendActionChunk?: (epoch: number, chunk: ActionChunk) => Promise<void>;
}

export interface CompanionDeps {
  sidecar?: CompanionSidecarClient;
  now?: () => number;
  foldSummary?: (framesCount: number, lastIntent: string) => Promise<string>;
  publishBlackboard?: (event: { kind: string; summary: string; state: CompanionState; atMs: number }) => Promise<void>;
  onEpisodeDigest?: (digest: { title: string; summary: string; state: CompanionState; atMs: number }) => Promise<void>;
}

export function createSeeCompanionController(deps: CompanionDeps = {}) {
  const nowFn = deps.now ?? (() => Date.now());
  const sidecar = deps.sidecar ?? {};
  const sash = createSashMemory();

  let state: CompanionState = 'idle';
  let epoch = 0;
  let stopGeneration = 0;
  let boundHwnd = 0;
  let boundTitle = '';
  let playBackend: PlayBackend = 'follow_dsh';
  let mouseMode: 'abs' | 'rel' = 'abs';
  let inputDriver: PlayInputDriver = 'dual_bg';
  let lastIntent = '';
  let heldKeys: string[] = [];
  let watchdogRemainMs = 0;
  let focusLocked = false;
  let blackboardSyncCount = 0;
  let agentActivityState: { active: boolean; source: string; intent: string; updatedAtMs: number } = {
    active: false,
    source: '',
    intent: '',
    updatedAtMs: 0,
  };
  const auditTrail: CompanionAuditEntry[] = [];

  function pushAudit(kind: string, detail: string) {
    auditTrail.unshift({ atMs: nowFn(), kind, detail: String(detail || '').slice(0, 160), state });
    if (auditTrail.length > 20) auditTrail.length = 20;
  }

  async function emitBlackboard(kind: string, summary: string) {
    if (typeof deps.publishBlackboard !== 'function') return;
    try {
      await deps.publishBlackboard({ kind, summary, state, atMs: nowFn() });
      blackboardSyncCount += 1;
    } catch {
      /* 黑板离线容错，不阻断主状态机 */
    }
  }

  async function startPlay(opts: {
    hwnd: number;
    title?: string;
    exeName?: string;
    backend?: PlayBackend;
    mouseMode?: 'abs' | 'rel';
    inputDriver?: PlayInputDriver;
  }): Promise<{ ok: boolean; status: number; state: CompanionState; error?: string; epoch?: number }> {
    if (state === 'emergency_stopped') {
      return { ok: false, status: 409, state, error: 'emergency_stopped_latched' };
    }
    const hwnd = Number(opts?.hwnd);
    if (!Number.isInteger(hwnd) || hwnd <= 0) {
      return { ok: false, status: 400, state, error: 'invalid_target_hwnd' };
    }
    const nextDriver: PlayInputDriver =
      opts.inputDriver === 'sendinput' ? 'sendinput'
      : opts.inputDriver === 'adb' ? 'adb'
      : opts.inputDriver === 'vigem' ? 'vigem'
      : opts.inputDriver === 'dual_bg' ? 'dual_bg'
      : inputDriver;
    const generation = stopGeneration;
    const nextEpoch = epoch + 1;
    if (typeof sidecar.arm === 'function') {
      const armed = await sidecar.arm({
        epoch: nextEpoch,
        targetHwnd: hwnd,
        title: opts.title,
        exeName: opts.exeName,
        inputDriver: nextDriver,
      });
      if (!armed?.ok) {
        return { ok: false, status: 403, state, error: armed?.error || 'sidecar_arm_rejected' };
      }
    }
    if (generation !== stopGeneration) return { ok: false, status: 409, state, error: 'play_interrupted' };
    epoch = nextEpoch;
    boundHwnd = hwnd;
    boundTitle = String(opts.title || `HWND:${hwnd}`).slice(0, 120);
    inputDriver = nextDriver;
    if (typeof opts.backend === 'string' && opts.backend.trim()) {
      playBackend = opts.backend.trim().slice(0, 120);
    }
    if (opts.mouseMode === 'abs' || opts.mouseMode === 'rel') {
      mouseMode = opts.mouseMode;
    }
    state = 'playing';
    focusLocked = true;
    watchdogRemainMs = 600;
    heldKeys = [];
    pushAudit('play_start', `hwnd=${boundHwnd} backend=${playBackend} mouse=${mouseMode}`);
    await emitBlackboard('play_state', `开启自主陪玩：${boundTitle}`);
    if (generation !== stopGeneration || epoch !== nextEpoch) return { ok: false, status: 409, state, error: 'play_interrupted' };
    return { ok: true, status: 200, state, epoch };
  }

  async function emitEpisodeDigest(reasonState: CompanionState) {
    if (typeof deps.onEpisodeDigest !== 'function') return;
    const snap = sash.snapshot();
    if (snap.episodeCount === 0 && !lastIntent) return;
    const epSummary = snap.episodes.slice(-2).map((e) => e.summary).filter(Boolean).join('；');
    const summary = (`[${boundTitle || '自主陪伴'}] ${epSummary || lastIntent}`).slice(0, 160);
    try {
      await deps.onEpisodeDigest({
        title: boundTitle || '自主陪伴',
        summary,
        state: reasonState,
        atMs: nowFn(),
      });
    } catch {
      /* 记忆回流容错，不阻断主状态机 */
    }
  }

  async function stopPlay(targetState: 'idle' | 'watching' = 'idle'): Promise<{ ok: boolean; state: CompanionState }> {
    await emitEpisodeDigest(targetState);
    if (typeof sidecar.disarm === 'function') {
      await sidecar.disarm(targetState).catch(() => {});
    }
    heldKeys = [];
    focusLocked = false;
    watchdogRemainMs = 0;
    if (state !== 'emergency_stopped') {
      state = targetState;
    }
    pushAudit('play_stop', `target=${state}`);
    return { ok: true, state };
  }

  async function resumePlay(): Promise<{ ok: boolean; status: number; state: CompanionState; error?: string; epoch?: number }> {
    if (state === 'emergency_stopped') {
      return { ok: false, status: 409, state, error: 'emergency_stopped_latched' };
    }
    if (state !== 'paused_by_guard') {
      return { ok: false, status: 409, state, error: `cannot_resume_from_${state}` };
    }
    return startPlay({ hwnd: boundHwnd, title: boundTitle, backend: playBackend, mouseMode, inputDriver });
  }

  async function emergencyStop(reason = 'ui_emergency_stop'): Promise<{ ok: boolean; state: CompanionState }> {
    ++stopGeneration;
    state = 'emergency_stopped';
    focusLocked = false;
    watchdogRemainMs = 0;
    pushAudit('emergency_stop', reason);
    // No memory or telemetry writes on the critical path to releasing input.
    let ok = true;
    try {
      if (sidecar.emergencyStop) ok = (await sidecar.emergencyStop())?.ok === true;
    } catch { ok = false; }
    if (ok) heldKeys = [];
    else pushAudit('emergency_stop_unconfirmed', reason);
    void emitEpisodeDigest('emergency_stopped');
    void emitBlackboard('play_state', `急停锁存：${reason}`);
    return { ok, state };
  }

  async function resetEmergencyStop(): Promise<{ ok: boolean; state: CompanionState }> {
    const generation = stopGeneration;
    try {
      if (sidecar.resetEmergency && (await sidecar.resetEmergency())?.ok !== true) return { ok: false, state };
    } catch { return { ok: false, state }; }
    if (generation !== stopGeneration) return { ok: false, state };
    state = 'idle';
    heldKeys = [];
    boundHwnd = 0;
    boundTitle = '';
    focusLocked = false;
    watchdogRemainMs = 0;
    pushAudit('estop_reset', 'manual_reset_confirmed');
    return { ok: true, state };
  }

  function handleSidecarTrip(kind: string, detail: string) {
    heldKeys = [];
    watchdogRemainMs = 0;
    if (kind === 'stop_hotkey' || kind === 'watchdog_timeout' || kind === 'ws_disconnected') {
      ++stopGeneration;
      state = 'emergency_stopped';
      focusLocked = false;
    } else if (state === 'playing') {
      state = 'paused_by_guard';
      if (kind === 'focus_lost') focusLocked = false;
    }
    pushAudit(kind, detail);
  }

  async function ingestDecisionStep(frame: { seq: number; framePath?: string }, rawModelOutput: string | Record<string, unknown>) {
    if (state !== 'playing') {
      return { ok: false, skipped: true, reason: `state_${state}` };
    }
    const chunk = validateActionChunkJson(rawModelOutput);
    lastIntent = chunk.intent;
    heldKeys = [...chunk.keysHold];
    if (typeof sidecar.sendActionChunk === 'function') {
      await sidecar.sendActionChunk(epoch, chunk);
    }
    const pushed = sash.pushFrame({
      seq: frame.seq,
      capturedAtMs: nowFn(),
      framePath: frame.framePath,
      intent: chunk.intent,
    });
    let foldedEpisode = null;
    if (pushed.needsFold) {
      const summary =
        typeof deps.foldSummary === 'function'
          ? await deps.foldSummary(pushed.foldCandidates.length, chunk.intent)
          : `完成 ${pushed.foldCandidates.length} 帧观察与操控（${chunk.intent || '常规操作'}）`;
      foldedEpisode = sash.commitFold(summary, nowFn());
      if (foldedEpisode) {
        await emitBlackboard('play_episode', foldedEpisode.summary);
      }
    }
    return { ok: true, chunk, foldedEpisode };
  }

  async function listWindows() {
    if (typeof sidecar.listWindows === 'function') {
      try {
        return { ok: true, windows: await sidecar.listWindows() };
      } catch (e) {
        return { ok: false, windows: [], error: String((e as Error)?.message || e) };
      }
    }
    return { ok: true, windows: [] };
  }

  function recordAgentActivity(opts: { source?: string; intent?: string; detail?: string; active?: boolean }) {
    const now = nowFn();
    const src = String(opts?.source || 'vivian').trim().slice(0, 40) || 'vivian';
    const intent = String(opts?.intent || '').trim().slice(0, 120);
    const active = opts?.active !== false;
    agentActivityState = { active, source: src, intent, updatedAtMs: now };
    if (intent) lastIntent = intent;
    pushAudit(`agent_${src}`, String(opts?.detail || intent || (active ? 'active' : 'idle')).slice(0, 160));
    return { ok: true, agentActivity: agentActivityState };
  }

  function getStatus() {
    const sashSnap = sash.snapshot();
    const now = nowFn();
    const activityFresh = agentActivityState.active && now - agentActivityState.updatedAtMs < 30_000;
    return {
      ok: true,
      state,
      epoch,
      boundHwnd,
      boundTitle,
      playBackend,
      mouseMode,
      inputDriver,
      agentActivity: activityFresh
        ? { ...agentActivityState }
        : { active: false, source: agentActivityState.source, intent: agentActivityState.intent, updatedAtMs: agentActivityState.updatedAtMs },
      inputDrivers: [
        { id: 'dual_bg', label: '后台双键鼠 (不抢主鼠)' },
        { id: 'vigem', label: '虚拟手柄 (ViGEmBus 零抢鼠)' },
        { id: 'adb', label: '安卓手机 (ADB 独立沙盒)' },
        { id: 'sendinput', label: '前台接管 (SendInput)' },
      ],
      mouseModes: [
        { id: 'abs', label: '绝对落点 (2D/UI)' },
        { id: 'rel', label: '相对视角 (3D镜头)' },
      ],
      stopHotkey: 'Ctrl+Alt+Pause',
      hudKeys: ['W', 'A', 'S', 'D', 'Space', 'Shift', 'E', 'Q', 'LMB', 'RMB'],
      focusLocked,
      watchdogRemainMs,
      heldKeys: [...heldKeys],
      lastIntent,
      blackboardSyncCount,
      sash: { ...sashSnap, maxEpisodes: 15 },
      auditTrail: auditTrail.map((a) => ({ ...a })),
    };
  }

  return {
    getStatus,
    listWindows,
    startPlay,
    stopPlay,
    resumePlay,
    emergencyStop,
    resetEmergencyStop,
    handleSidecarTrip,
    ingestDecisionStep,
    recordAgentActivity,
    sash,
  };
}
