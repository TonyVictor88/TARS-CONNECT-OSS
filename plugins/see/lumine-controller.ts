/**
 * Lumine2 Stage 2 Controller for plugins/see (Zero-Dependency, Node 24 Strip-Only TS)
 *
 * Orchestrates:
 * 1. Three-state takeover mode (watch_only / takeover / confirm_sensitive)
 * 2. Dual RTX 3080 20GB compute tier & :8085 resident status projection (Fail-Closed)
 * 3. Target window / app whitelist locking & focus-loss auto-pause
 * 4. 30Hz action trace denoising -> lumine-trace-v1 milestones + stuck_detected auto-handback
 * 5. Sensitive action confirmation queue + atomic one-click emergency stop
 * 6. owner_private append-only incremental context slices for Vivian + SSE event hub
 */

export const LUMINE_TRACE_SCHEMA = 'lumine-trace-v1' as const;
export const OWNER_PRIVATE_SCOPE = 'owner_private' as const;

export type LumineTakeoverMode = 'watch_only' | 'takeover' | 'confirm_sensitive';

export type ComputeTier =
  | 'TIER_A_COEXIST'
  | 'TIER_B_GPU1_DEDICATED'
  | 'TIER_C_FAIL_CLOSED';

export type ArbiterState =
  | 'IDLE'
  | 'PAUSING_RESIDENT'
  | 'LEASED'
  | 'RESUMING_RESIDENT'
  | 'DEGRADED';

export type Resident8085State = 'running' | 'paused' | 'resuming' | 'degraded';

export type RawEventKind =
  | 'raw_frame'
  | 'raw_action'
  | 'session_start'
  | 'session_end'
  | 'keyframe'
  | 'milestone'
  | 'decision'
  | 'state_change'
  | 'human_takeover'
  | 'error';

export type MilestoneKind =
  | 'session_start'
  | 'session_end'
  | 'keyframe'
  | 'milestone'
  | 'decision'
  | 'state_change'
  | 'stuck_detected'
  | 'human_takeover'
  | 'error';

export interface GpuTelemetrySample {
  index: number;
  name: string;
  computeCapability: string;
  totalMiB: number;
  freeMiB: number;
  usedMiB: number;
  wddmSharedUsedMiB?: number;
  residentServicePort?: number;
  residentReclaimableMiB?: number;
  sampledAtMs: number;
}

export interface DualGpuSnapshot {
  gpu0: GpuTelemetrySample;
  gpu1: GpuTelemetrySample;
}

export interface WindowWhitelistEntry {
  hwnd?: number;
  title?: string;
  exeName?: string;
}

export interface LumineRawEvent {
  ts?: number;
  kind: RawEventKind;
  sceneHash?: string;
  actionKey?: string;
  progressDelta?: number;
  summary?: string;
  reason?: string;
  goal?: string;
  outcome?: string;
  sensitive?: boolean;
  data?: Record<string, unknown>;
}

export interface LumineTraceMilestone {
  schema: typeof LUMINE_TRACE_SCHEMA;
  seq: number;
  ts: number;
  sessionId: string;
  kind: MilestoneKind;
  summary: string;
  data: Record<string, unknown>;
}

export interface PendingConfirmation {
  id: string;
  ts: number;
  actionKey: string;
  summary: string;
  reason: string;
  data: Record<string, unknown>;
}

export interface VivianContextSlice {
  scope: typeof OWNER_PRIVATE_SCOPE;
  sessionId: string;
  fromSeq: number;
  toSeq: number;
  createdAtMs: number;
  milestones: LumineTraceMilestone[];
  summaryText: string;
}

export interface LumineComputeStatus {
  tier: ComputeTier;
  arbiterState: ArbiterState;
  resident8085State: Resident8085State;
  gpu0: GpuTelemetrySample | null;
  gpu1: GpuTelemetrySample | null;
  wddmReserveMiB: number;
  requiredMiB: number;
  availableHeadroomMiB: number;
  reason: string;
  updatedAtMs: number;
}

export interface LumineStatusSnapshot {
  ok: true;
  sessionId: string;
  mode: LumineTakeoverMode;
  effectiveActive: boolean;
  pausedByFocusLoss: boolean;
  emergencyStopped: boolean;
  emergencyReason: string;
  stuckCount: number;
  lockedWindow: WindowWhitelistEntry | null;
  activeWindow: WindowWhitelistEntry | null;
  whitelist: WindowWhitelistEntry[];
  compute: LumineComputeStatus;
  pendingConfirmations: PendingConfirmation[];
  milestones: LumineTraceMilestone[];
  lastSeq: number;
  updatedAtMs: number;
}

export type LumineStreamEvent = {
  type: 'status' | 'milestone' | 'confirmation' | 'emergency_stop';
  ts: number;
  payload: unknown;
};

export interface LumineControllerHooks {
  sessionId?: string;
  now?: () => number;
  denoiseWindowMs?: number;
  stuckThreshold?: number;
  wddmReserveMiB?: number;
  requiredMiB?: number;
  maxMilestones?: number;
  onEmergencyStop?: (reason: string) => Promise<void> | void;
  onPauseSidecar?: (reason: string) => Promise<void> | void;
  onResident8085Pause?: (reason: string) => Promise<void> | void;
  onResident8085Resume?: (reason: string) => Promise<void> | void;
  onPublishVivianSlice?: (slice: VivianContextSlice) => Promise<void> | void;
}

const SENSITIVE_ACTION_RE = /\b(delete|remove|rm|format|pay|buy|checkout|transfer|purchase|uninstall|shutdown|reboot|send_money)\b|删除|支付|付款|转账|下单|卸载|格式化|关机/i;

export function normalizeTakeoverMode(raw: unknown, fallback: LumineTakeoverMode = 'watch_only'): LumineTakeoverMode {
  return parseTakeoverMode(raw) ?? fallback;
}

export function parseTakeoverMode(raw: unknown): LumineTakeoverMode | undefined {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'watch_only' || s === 'watch' || s === 'observe') return 'watch_only';
  if (s === 'takeover' || s === 'realtime' || s === 'auto') return 'takeover';
  if (s === 'confirm_sensitive' || s === 'confirm' || s === 'guarded') return 'confirm_sensitive';
  return undefined;
}

function normalizeWindowEntry(raw: unknown): WindowWhitelistEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const hwnd = Number.isFinite(Number(r.hwnd)) && Number(r.hwnd) > 0 ? Math.floor(Number(r.hwnd)) : undefined;
  const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim().slice(0, 160) : undefined;
  const exeName = typeof r.exeName === 'string' && r.exeName.trim() ? r.exeName.trim().slice(0, 120) : undefined;
  if (!hwnd && !title && !exeName) return null;
  return { ...(hwnd ? { hwnd } : {}), ...(title ? { title } : {}), ...(exeName ? { exeName } : {}) };
}

function windowMatchesRule(win: WindowWhitelistEntry, rule: WindowWhitelistEntry): boolean {
  if (rule.hwnd && win.hwnd && rule.hwnd === win.hwnd) return true;
  if (rule.exeName && win.exeName && rule.exeName.toLowerCase() === win.exeName.toLowerCase()) return true;
  if (rule.title && win.title && win.title.toLowerCase().includes(rule.title.toLowerCase())) return true;
  return false;
}

export function createLumineController(hooks: LumineControllerHooks = {}) {
  const now = hooks.now || (() => Date.now());
  const denoiseWindowMs = Math.max(50, Number(hooks.denoiseWindowMs ?? 350));
  const stuckThreshold = Math.max(2, Number(hooks.stuckThreshold ?? 5));
  const wddmReserveMiB = Math.max(512, Number(hooks.wddmReserveMiB ?? 1536));
  const requiredMiB = Math.max(1024, Number(hooks.requiredMiB ?? 8192));
  const maxMilestones = Math.max(20, Number(hooks.maxMilestones ?? 80));

  let sessionId = hooks.sessionId || `lumine-${now()}`;
  let mode: LumineTakeoverMode = 'watch_only';
  let pausedByFocusLoss = false;
  let emergencyStopped = false;
  let emergencyReason = '';
  let lockedWindow: WindowWhitelistEntry | null = null;
  let activeWindow: WindowWhitelistEntry | null = null;
  let whitelist: WindowWhitelistEntry[] = [];

  let compute: LumineComputeStatus = {
    tier: 'TIER_A_COEXIST',
    arbiterState: 'IDLE',
    resident8085State: 'running',
    gpu0: null,
    gpu1: null,
    wddmReserveMiB,
    requiredMiB,
    availableHeadroomMiB: 0,
    reason: '等待双 3080 显存遥测',
    updatedAtMs: now(),
  };

  let seq = 0;
  const milestones: LumineTraceMilestone[] = [];
  const pendingConfirmations: PendingConfirmation[] = [];
  let confirmSeq = 0;
  let lastRawSig = '';
  let lastRawTs = 0;
  let stuckStreak = 0;
  let lastStuckSig = '';
  let stuckCount = 0;
  let lastDrainedSeq = 0;

  const listeners = new Set<(ev: LumineStreamEvent) => void>();

  function emit(type: LumineStreamEvent['type'], payload: unknown): void {
    const ev: LumineStreamEvent = { type, ts: now(), payload };
    for (const fn of listeners) {
      try {
        fn(ev);
      } catch {
        /* 单个订阅者异常不阻断主链路 */
      }
    }
  }

  function appendMilestone(
    kind: MilestoneKind,
    summary: string,
    data: Record<string, unknown> = {},
    ts = now(),
  ): LumineTraceMilestone {
    const item: LumineTraceMilestone = {
      schema: LUMINE_TRACE_SCHEMA,
      seq: ++seq,
      ts,
      sessionId,
      kind,
      summary: String(summary || kind).slice(0, 240),
      data,
    };
    milestones.push(item);
    if (milestones.length > maxMilestones) {
      milestones.splice(0, milestones.length - maxMilestones);
    }
    emit('milestone', item);
    return item;
  }

  function evaluateCompute(snapshot: DualGpuSnapshot | null | undefined): LumineComputeStatus {
    const ts = now();
    if (!snapshot || !snapshot.gpu0 || !snapshot.gpu1) {
      compute = {
        ...compute,
        tier: 'TIER_C_FAIL_CLOSED',
        availableHeadroomMiB: 0,
        reason: '缺少双卡遥测（Fail-Closed）',
        updatedAtMs: ts,
      };
      return compute;
    }
    const g0 = snapshot.gpu0;
    const g1 = snapshot.gpu1;
    const freeCoexist = Math.max(0, Number(g1.freeMiB || 0) - wddmReserveMiB);
    const reclaim8085 = Math.max(0, Number(g1.residentReclaimableMiB || 0));
    const freeDedicated = freeCoexist + reclaim8085;
    const sharedOver = Number(g1.wddmSharedUsedMiB || 0) > 2048;

    let tier: ComputeTier = 'TIER_C_FAIL_CLOSED';
    let availableHeadroomMiB = freeCoexist;
    let reason = 'GPU1 显存余量不足，触发 Fail-Closed 拒绝接管';

    if (sharedOver) {
      tier = 'TIER_C_FAIL_CLOSED';
      reason = 'WDDM 共享显存压力过高，触发 Fail-Closed';
    } else if (freeCoexist >= requiredMiB) {
      tier = 'TIER_A_COEXIST';
      availableHeadroomMiB = freeCoexist;
      reason = 'GPU1 与 :8085 共存余量充足（GPU0 保持隔离）';
    } else if (freeDedicated >= requiredMiB) {
      tier = 'TIER_B_GPU1_DEDICATED';
      availableHeadroomMiB = freeDedicated;
      reason = '需挂起 GPU1 :8085 释放显存后独占运行';
    }

    compute = {
      tier,
      arbiterState: compute.arbiterState,
      resident8085State: compute.resident8085State,
      gpu0: g0,
      gpu1: g1,
      wddmReserveMiB,
      requiredMiB,
      availableHeadroomMiB,
      reason,
      updatedAtMs: ts,
    };
    return compute;
  }

  function getStatus(): LumineStatusSnapshot {
    const effectiveActive =
      mode !== 'watch_only' &&
      !pausedByFocusLoss &&
      !emergencyStopped &&
      compute.tier !== 'TIER_C_FAIL_CLOSED';
    return {
      ok: true,
      sessionId,
      mode,
      effectiveActive,
      pausedByFocusLoss,
      emergencyStopped,
      emergencyReason,
      stuckCount,
      lockedWindow,
      activeWindow,
      whitelist: whitelist.slice(),
      compute: { ...compute },
      pendingConfirmations: pendingConfirmations.slice(),
      milestones: milestones.slice(-40),
      lastSeq: seq,
      updatedAtMs: now(),
    };
  }

  async function setMode(
    nextRaw: unknown,
    opts: { reason?: string; lockWindow?: WindowWhitelistEntry | null } = {},
  ): Promise<{ ok: boolean; status: number; error?: string; snapshot: LumineStatusSnapshot }> {
    const nextMode = normalizeTakeoverMode(nextRaw, mode);
    if (opts.lockWindow !== undefined) {
      lockedWindow = normalizeWindowEntry(opts.lockWindow);
      if (lockedWindow && !whitelist.some((w) => windowMatchesRule(lockedWindow!, w))) {
        whitelist.push(lockedWindow);
      }
    }

    if (nextMode !== 'watch_only') {
      if (emergencyStopped) {
        return { ok: false, status: 409, error: '急停锁存中，请先复位后再开启小脑接管', snapshot: getStatus() };
      }
      if (compute.tier === 'TIER_C_FAIL_CLOSED') {
        appendMilestone('error', `算力门控拒绝切换至 ${nextMode}：${compute.reason}`, { tier: compute.tier });
        return { ok: false, status: 409, error: `算力不足（Fail-Closed）：${compute.reason}`, snapshot: getStatus() };
      }
      if (compute.tier === 'TIER_B_GPU1_DEDICATED' && compute.resident8085State === 'running') {
        compute.arbiterState = 'PAUSING_RESIDENT';
        try {
          if (hooks.onResident8085Pause) {
            await hooks.onResident8085Pause(`mode_switch:${nextMode}`);
          }
          compute.resident8085State = 'paused';
          compute.arbiterState = 'LEASED';
        } catch (err) {
          compute.resident8085State = 'degraded';
          compute.arbiterState = 'DEGRADED';
          const msg = err instanceof Error ? err.message : String(err);
          appendMilestone('error', `:8085 挂起失败，维持仅视觉陪看：${msg}`, { error: msg });
          return { ok: false, status: 503, error: `:8085 挂起失败：${msg}`, snapshot: getStatus() };
        }
      } else {
        compute.arbiterState = 'LEASED';
      }
      pausedByFocusLoss = false;
    } else {
      pendingConfirmations.length = 0;
      pausedByFocusLoss = false;
      if (compute.resident8085State === 'paused') {
        compute.arbiterState = 'RESUMING_RESIDENT';
        compute.resident8085State = 'resuming';
        try {
          if (hooks.onResident8085Resume) {
            await hooks.onResident8085Resume('mode_watch_only');
          }
          compute.resident8085State = 'running';
          compute.arbiterState = 'IDLE';
        } catch (err) {
          compute.resident8085State = 'degraded';
          compute.arbiterState = 'DEGRADED';
          const msg = err instanceof Error ? err.message : String(err);
          appendMilestone('error', `:8085 恢复失败：${msg}`, { error: msg });
        }
      } else {
        compute.arbiterState = 'IDLE';
      }
    }

    const prevMode = mode;
    mode = nextMode;
    if (prevMode !== nextMode) {
      const label = nextMode === 'watch_only' ? '仅视觉陪看' : nextMode === 'takeover' ? '实时操作接管' : '敏感操作需确认';
      appendMilestone('state_change', `接管模式切换：${prevMode} → ${nextMode}（${label}）`, {
        prevMode,
        nextMode,
        reason: opts.reason || 'ui_mode_switch',
      });
    }
    const snap = getStatus();
    emit('status', snap);
    return { ok: true, status: 200, snapshot: snap };
  }

  function updateWhitelist(entries: unknown, lockWin?: unknown): LumineStatusSnapshot {
    if (Array.isArray(entries)) {
      const clean: WindowWhitelistEntry[] = [];
      for (const e of entries) {
        const n = normalizeWindowEntry(e);
        if (n) clean.push(n);
      }
      whitelist = clean;
    }
    if (lockWin !== undefined) {
      lockedWindow = normalizeWindowEntry(lockWin);
      if (lockedWindow && !whitelist.some((w) => windowMatchesRule(lockedWindow!, w))) {
        whitelist.push(lockedWindow);
      }
    }
    appendMilestone('state_change', `目标窗口白名单已更新（${whitelist.length} 项）`, {
      lockedWindow,
      whitelistCount: whitelist.length,
    });
    const snap = getStatus();
    emit('status', snap);
    return snap;
  }

  async function onActiveWindowChanged(winRaw: unknown): Promise<LumineStatusSnapshot> {
    activeWindow = normalizeWindowEntry(winRaw);
    if (mode === 'watch_only' || emergencyStopped) {
      return getStatus();
    }
    const rules = lockedWindow ? [lockedWindow, ...whitelist] : whitelist;
    if (rules.length === 0) return getStatus();

    const matched = activeWindow ? rules.some((r) => windowMatchesRule(activeWindow!, r)) : false;
    if (!matched && !pausedByFocusLoss) {
      pausedByFocusLoss = true;
      if (hooks.onPauseSidecar) {
        await hooks.onPauseSidecar('focus_lost_outside_whitelist');
      }
      appendMilestone('state_change', `切出白名单窗口（当前：${activeWindow?.title || activeWindow?.exeName || '未知'}），小脑已自动暂停`, {
        activeWindow,
        lockedWindow,
      });
      emit('status', getStatus());
    } else if (matched && pausedByFocusLoss) {
      pausedByFocusLoss = false;
      appendMilestone('state_change', `已回到白名单窗口（${activeWindow?.title || activeWindow?.exeName || ''}），恢复待命`, {
        activeWindow,
      });
      emit('status', getStatus());
    }
    return getStatus();
  }

  function updateTelemetry(snapshot: DualGpuSnapshot | null | undefined, opts: { resident8085State?: Resident8085State } = {}): LumineStatusSnapshot {
    if (opts.resident8085State) {
      compute.resident8085State = opts.resident8085State;
    }
    evaluateCompute(snapshot);
    const snap = getStatus();
    emit('status', snap);
    return snap;
  }

  async function emergencyStop(reason = 'ui_emergency_stop'): Promise<LumineStatusSnapshot> {
    const cleanReason = String(reason || 'ui_emergency_stop').trim().slice(0, 160);
    emergencyStopped = true;
    emergencyReason = cleanReason;
    pausedByFocusLoss = false;
    mode = 'watch_only';
    pendingConfirmations.length = 0;
    stuckStreak = 0;

    if (hooks.onEmergencyStop) {
      try {
        await hooks.onEmergencyStop(cleanReason);
      } catch {
        /* 下游急停异常不阻断本地急停锁存 */
      }
    }
    if (compute.resident8085State === 'paused' && hooks.onResident8085Resume) {
      try {
        await hooks.onResident8085Resume(`estop:${cleanReason}`);
        compute.resident8085State = 'running';
        compute.arbiterState = 'IDLE';
      } catch {
        compute.resident8085State = 'degraded';
        compute.arbiterState = 'DEGRADED';
      }
    } else if (compute.arbiterState !== 'DEGRADED') {
      compute.arbiterState = 'IDLE';
    }

    appendMilestone('human_takeover', `触发急停并释放键鼠（${cleanReason}），已退回人类接管`, {
      reason: cleanReason,
    });
    const snap = getStatus();
    emit('emergency_stop', snap);
    emit('status', snap);
    return snap;
  }

  function resetEmergencyStop(): LumineStatusSnapshot {
    emergencyStopped = false;
    emergencyReason = '';
    appendMilestone('state_change', '急停锁存已复位，等待重新选择接管模式', {});
    const snap = getStatus();
    emit('status', snap);
    return snap;
  }

  async function ingestRawEvent(ev: LumineRawEvent): Promise<{
    accepted: boolean;
    denoised?: boolean;
    pendingConfirmation?: PendingConfirmation;
    milestone?: LumineTraceMilestone;
    stuckTriggered?: boolean;
  }> {
    const ts = Number.isFinite(Number(ev.ts)) ? Number(ev.ts) : now();

    // Sensitive action gate in confirm_sensitive mode
    const actionKey = String(ev.actionKey || '');
    const summaryRaw = String(ev.summary || ev.goal || ev.actionKey || ev.kind).trim();
    const isSensitive =
      Boolean(ev.sensitive) ||
      (ev.kind === 'raw_action' && SENSITIVE_ACTION_RE.test(`${actionKey} ${summaryRaw}`));

    if (mode === 'confirm_sensitive' && isSensitive) {
      const item: PendingConfirmation = {
        id: `cfm-${++confirmSeq}`,
        ts,
        actionKey: actionKey || 'sensitive_action',
        summary: summaryRaw.slice(0, 160),
        reason: '敏感操作需人类确认',
        data: ev.data && typeof ev.data === 'object' ? { ...ev.data } : {},
      };
      pendingConfirmations.push(item);
      if (pendingConfirmations.length > 20) pendingConfirmations.shift();
      const ms = appendMilestone('decision', `拦截敏感操作待确认：${item.summary}`, {
        confirmationId: item.id,
        actionKey: item.actionKey,
      }, ts);
      emit('confirmation', item);
      emit('status', getStatus());
      return { accepted: false, pendingConfirmation: item, milestone: ms };
    }

    // 30Hz denoising for raw_frame / raw_action
    if (ev.kind === 'raw_frame' || ev.kind === 'raw_action') {
      const sig = `${ev.kind}|${ev.sceneHash || ''}|${actionKey}`;
      const progressDelta = Number(ev.progressDelta ?? 0);

      // Stuck detection on repeated no-progress actions/frames
      if (progressDelta > 0) {
        stuckStreak = 0;
        lastStuckSig = '';
      } else if (sig === lastStuckSig) {
        stuckStreak += 1;
      } else {
        stuckStreak = 1;
        lastStuckSig = sig;
      }

      if (stuckStreak >= stuckThreshold) {
        stuckStreak = 0;
        stuckCount += 1;
        const stuckMs = appendMilestone(
          'stuck_detected',
          `检测到连续无进展卡死（${actionKey || ev.sceneHash || '重复状态'}），自动退回人类接管`,
          { actionKey, sceneHash: ev.sceneHash || '', stuckCount },
          ts,
        );
        await emergencyStop('stuck_detected');
        if (hooks.onPublishVivianSlice) {
          const slice = drainVivianContextSlices();
          if (slice) await hooks.onPublishVivianSlice(slice);
        }
        return { accepted: true, milestone: stuckMs, stuckTriggered: true };
      }

      if (sig === lastRawSig && ts - lastRawTs < denoiseWindowMs) {
        return { accepted: true, denoised: true };
      }
      lastRawSig = sig;
      lastRawTs = ts;

      if (ev.kind === 'raw_action' && (summaryRaw || actionKey)) {
        const ms = appendMilestone('milestone', `执行动作：${summaryRaw || actionKey}`, {
          actionKey,
          sceneHash: ev.sceneHash || '',
          progressDelta,
          ...(ev.data || {}),
        }, ts);
        return { accepted: true, milestone: ms };
      }
      return { accepted: true, denoised: true };
    }

    // Direct milestone / decision / state_change / error / human_takeover
    const mappedKind: MilestoneKind =
      ev.kind === 'error'
        ? 'error'
        : ev.kind === 'human_takeover'
          ? 'human_takeover'
          : ev.kind === 'decision'
            ? 'decision'
            : ev.kind === 'state_change'
              ? 'state_change'
              : ev.kind === 'keyframe'
                ? 'keyframe'
                : ev.kind === 'session_start'
                  ? 'session_start'
                  : ev.kind === 'session_end'
                    ? 'session_end'
                    : 'milestone';

    const ms = appendMilestone(mappedKind, summaryRaw, ev.data || {}, ts);
    return { accepted: true, milestone: ms };
  }

  function confirmPendingAction(id: string, approved: boolean): { ok: boolean; item?: PendingConfirmation; snapshot: LumineStatusSnapshot } {
    const idx = pendingConfirmations.findIndex((c) => c.id === id);
    if (idx < 0) return { ok: false, snapshot: getStatus() };
    const [item] = pendingConfirmations.splice(idx, 1);
    appendMilestone(
      approved ? 'decision' : 'human_takeover',
      approved ? `人类已批准敏感操作：${item.summary}` : `人类已拒绝敏感操作：${item.summary}`,
      { confirmationId: item.id, approved, actionKey: item.actionKey },
    );
    const snap = getStatus();
    emit('status', snap);
    return { ok: true, item, snapshot: snap };
  }

  function drainVivianContextSlices(sinceSeq?: number): VivianContextSlice | null {
    const baseSeq = typeof sinceSeq === 'number' && Number.isFinite(sinceSeq) ? sinceSeq : lastDrainedSeq;
    const delta = milestones.filter((m) => m.seq > baseSeq);
    if (delta.length === 0) return null;
    const fromSeq = delta[0].seq;
    const toSeq = delta[delta.length - 1].seq;
    if (sinceSeq === undefined) lastDrainedSeq = toSeq;
    const summaryText = delta.map((m) => `[${m.kind}] ${m.summary}`).join('；');
    return {
      scope: OWNER_PRIVATE_SCOPE,
      sessionId,
      fromSeq,
      toSeq,
      createdAtMs: now(),
      milestones: delta.slice(),
      summaryText,
    };
  }

  function subscribe(listener: (ev: LumineStreamEvent) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    getStatus,
    setMode,
    updateWhitelist,
    onActiveWindowChanged,
    updateTelemetry,
    emergencyStop,
    resetEmergencyStop,
    ingestRawEvent,
    confirmPendingAction,
    drainVivianContextSlices,
    subscribe,
  };
}
