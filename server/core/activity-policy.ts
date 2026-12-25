// SPDX-License-Identifier: MIT
// Pure Activity Heat & Autonomous Companion Policy Kernel (zero I/O, zero singletons).
// Unifies GPT's safe cost/privacy/anti-spam design with Vivian's GPU/TTS awareness and explicit silence reasons.
//
// Separation of truth (non-negotiable):
//   - Awareness sleep/wake state belongs ONLY to DSH (:3220 awareness-state).
//   - Channel allow/deny allowlists belong ONLY to qq-bridge/config.json.
//   - This module ONLY models "how proactive within already-permitted boundaries" + cost/GPU/cooldown guardrails.

export type HeatLevel = 'quiet' | 'normal' | 'active' | 'realtime';
export type RuntimeProfile =
  | 'local_split'
  | 'local_shared'
  | 'cloud_manual'
  | 'cloud_auto_fallback'
  | 'route_switching'
  | 'unverified';

export type ScopeKind = 'global' | 'owner_private' | 'group_public' | 'external_private';

export interface HeatSpec {
  level: HeatLevel;
  label: string;
  mergeSec: number;
  maxWaitSec: number;
  sweepSec: number;
  joinPct: number;
  idlePct: number;
  coolMin: number;
  hourCap: number;
  dayCap: number;
  afterIdleMin: number;
  smallPerHour: number;
}

export const HEAT_LEVELS: readonly HeatLevel[] = ['quiet', 'normal', 'active', 'realtime'] as const;

export const HEAT_LABELS: Readonly<Record<HeatLevel, string>> = {
  quiet: '安静',
  normal: '日常',
  active: '活跃',
  realtime: '近实时',
};

export const LOCAL_SPLIT_SPECS: Readonly<Record<HeatLevel, HeatSpec>> = {
  quiet: { level: 'quiet', label: '安静', mergeSec: 0, maxWaitSec: 0, sweepSec: 0, joinPct: 0, idlePct: 0, coolMin: 0, hourCap: 0, dayCap: 0, afterIdleMin: 0, smallPerHour: 0 },
  normal: { level: 'normal', label: '日常', mergeSec: 3, maxWaitSec: 8, sweepSec: 90, joinPct: 35, idlePct: 20, coolMin: 12, hourCap: 3, dayCap: 12, afterIdleMin: 35, smallPerHour: 16 },
  active: { level: 'active', label: '活跃', mergeSec: 2, maxWaitSec: 5, sweepSec: 45, joinPct: 60, idlePct: 35, coolMin: 6, hourCap: 6, dayCap: 24, afterIdleMin: 18, smallPerHour: 30 },
  realtime: { level: 'realtime', label: '近实时', mergeSec: 1, maxWaitSec: 3, sweepSec: 20, joinPct: 85, idlePct: 50, coolMin: 3, hourCap: 12, dayCap: 48, afterIdleMin: 10, smallPerHour: 60 },
};

export const LOCAL_SHARED_NORMAL_SPEC: Readonly<HeatSpec> = {
  level: 'normal', label: '日常（共享主模型限流）', mergeSec: 5, maxWaitSec: 12, sweepSec: 420,
  joinPct: 25, idlePct: 15, coolMin: 30, hourCap: 1, dayCap: 3, afterIdleMin: 60, smallPerHour: 4,
};

export const CLOUD_MANUAL_NORMAL_SPEC: Readonly<HeatSpec> = {
  level: 'normal', label: '日常（云端已授权限流）', mergeSec: 8, maxWaitSec: 15, sweepSec: 900,
  joinPct: 10, idlePct: 5, coolMin: 60, hourCap: 1, dayCap: 2, afterIdleMin: 120, smallPerHour: 0,
};

export const GROUP_HARD_CAPS = Object.freeze({
  joinPctByLevel: { quiet: 0, normal: 15, active: 35, realtime: 55 } as Record<HeatLevel, number>,
  idlePctByLevel: { quiet: 0, normal: 5, active: 15, realtime: 25 } as Record<HeatLevel, number>,
  idlePct: 0,
  coolMin: 10,
  hourCap: 4,
  dayCap: 16,
  mergeSec: 5,
  maxWaitSec: 12,
});

export const GLOBAL_ROLLING_CAPS = Object.freeze({
  totalHour: 12,
  totalDay: 48,
  groupsHour: 6,
  groupsDay: 24,
  cloudAttemptsHour: 2,
  cloudAttemptsDay: 4,
  tempRealtimeBoostMs: 30 * 60 * 1000,
  backoffCapMin: 60,
});

export type ActivityReasonCode =
  | 'state_unknown'
  | 'scheduler_unconfirmed'
  | 'sleep'
  | 'quiet_hours'
  | 'user_pause'
  | 'group_off'
  | 'human_turn'
  | 'no_new_reason'
  | 'sample_miss'
  | 'cooldown'
  | 'cap'
  | 'unanswered'
  | 'route_changed'
  | 'no_cloud_budget'
  | 'gpu_busy'
  | 'sent_ack'
  | 'delivery_unknown';

export const ACTIVITY_REASON_TEXT: Readonly<Record<ActivityReasonCode, string>> = {
  state_unknown: '还没收到 DSH 的醒睡状态，暂时保持静默。',
  scheduler_unconfirmed: '桥仅负责采集，DSH 尚未报告下一次调度确认。',
  sleep: '当前处于休息状态，不安排主动发言。',
  quiet_hours: '当前处于夜间勿扰时段，主动发言已暂停。',
  user_pause: '你已手动暂停主动活动（不影响被动回复你）。',
  group_off: '该群未集齐白名单、群主动总开关与单群单独同意。',
  human_turn: '你刚刚又发来消息，先等你说完，旧草稿已取消。',
  no_new_reason: '本轮没有新的话题进展，不调用模型。',
  sample_miss: '本轮具备机会，但热度抽样决定继续安静旁观。',
  cooldown: '距离上次主动发言尚未过本房最短冷却间隔。',
  cap: '已达到本房或全局滚动时间窗内的主动条数上限。',
  unanswered: '上一句主动发言还没收到有效真人回应，已触发退避等待。',
  route_changed: '模型路由正在切换或已回退到云端，旧主动任务已清空。',
  no_cloud_budget: '云端主动付费预算未授权或已耗尽，保持静默。',
  gpu_busy: '本地显卡显存或算力紧张，主动任务自动降一档让路。',
  sent_ack: '同房话题有新进展，主动消息已发送并获平台确认。',
  delivery_unknown: '出站回执未知，保留占位，绝不重复发送。',
};

export interface ActivityBoost {
  level: HeatLevel;
  expiresAt: number;
}

export interface ActivityScopeOverride {
  level: HeatLevel;
  expiresAt?: number | null;
  boost?: ActivityBoost | null;
}

export interface ActivityPolicyState {
  schema: 'tars-activity-policy-v1';
  revision: number;
  updatedAt: number;
  localDefault: HeatLevel;
  localBoost?: ActivityBoost | null;
  cloudDefault: HeatLevel;
  cloudBudgetAuthorized: boolean;
  pauseUntil: number | null;
  quietStart: string;
  quietEnd: string;
  globalGroupsEnabled: boolean;
  groupConsent: Record<string, boolean>;
  overrides: {
    local: Record<string, ActivityScopeOverride>;
    cloud: Record<string, ActivityScopeOverride>;
  };
}

export function createDefaultActivityPolicy(now = Date.now()): ActivityPolicyState {
  return {
    schema: 'tars-activity-policy-v1',
    revision: 1,
    updatedAt: now,
    localDefault: 'normal',
    localBoost: null,
    cloudDefault: 'quiet',
    cloudBudgetAuthorized: false,
    pauseUntil: null,
    quietStart: '23:00',
    quietEnd: '08:00',
    globalGroupsEnabled: false,
    groupConsent: {},
    overrides: {
      local: {},
      cloud: {},
    },
  };
}

export function isHeatLevel(v: unknown): v is HeatLevel {
  return typeof v === 'string' && (HEAT_LEVELS as readonly string[]).includes(v);
}

function heatRank(level: HeatLevel): number {
  return HEAT_LEVELS.indexOf(level);
}

function minHeat(a: HeatLevel, b: HeatLevel): HeatLevel {
  return heatRank(a) <= heatRank(b) ? a : b;
}

function downgradeOne(level: HeatLevel): HeatLevel {
  const idx = heatRank(level);
  return idx <= 0 ? 'quiet' : HEAT_LEVELS[idx - 1];
}

export function isValidHHMM(s: unknown): s is string {
  return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s.trim());
}

export function isInsideQuietWindow(nowMs: number, quietStart: string, quietEnd: string): boolean {
  if (!isValidHHMM(quietStart) || !isValidHHMM(quietEnd)) return false;
  const d = new Date(nowMs);
  const cur = d.getHours() * 60 + d.getMinutes();
  const [sh, sm] = quietStart.split(':').map(Number);
  const [eh, em] = quietEnd.split(':').map(Number);
  const start = sh * 60 + sm;
  const end = eh * 60 + em;
  if (start === end) return false;
  if (start < end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}

export interface EffectiveHeatInput {
  policy: ActivityPolicyState;
  profile: RuntimeProfile;
  scopeKind: ScopeKind;
  scopeKey?: string;
  nowMs?: number;
  allowlisted?: boolean;
  gpuBusy?: boolean;
  unansweredCount?: number;
  dshAwake?: boolean | null;
  schedulerConfirmed?: boolean;
  routeSwitching?: boolean;
}

export interface EffectiveHeatResult {
  requestedLevel: HeatLevel;
  effectiveLevel: HeatLevel;
  inherited: boolean;
  expiresAt: number | null;
  spec: HeatSpec;
  blocked: boolean;
  reasonCode: ActivityReasonCode | null;
  reasonText: string | null;
  paidCallsAllowed: boolean;
}

/**
 * Resolve the single effective heat spec & block reason for a given runtime profile + room scope.
 * Never grants permission beyond allowlist/consent, never allows paid proactive calls on auto-fallback.
 */
export function resolveEffectiveHeat(input: EffectiveHeatInput): EffectiveHeatResult {
  const now = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const pol = input.policy;
  const isCloudProfile = input.profile === 'cloud_manual' || input.profile === 'cloud_auto_fallback';
  const spaceKey = isCloudProfile ? 'cloud' : 'local';
  const defaultLevel = isCloudProfile ? pol.cloudDefault : pol.localDefault;
  const scopeKey = String(input.scopeKey ?? '').trim();
  const rawOverride = scopeKey && scopeKey !== 'global' ? pol.overrides[spaceKey]?.[scopeKey] : undefined;
  const overrideHasValidLevel = Boolean(rawOverride && isHeatLevel(rawOverride.level));
  const overrideNotExpired = Boolean(rawOverride && (rawOverride.expiresAt == null || rawOverride.expiresAt > now));
  const overrideValid = overrideHasValidLevel && overrideNotExpired;

  // Base gear survives temporary 30-min realtime boost expiration (#02 fix).
  const baseLevel: HeatLevel = overrideValid && rawOverride ? rawOverride.level : defaultLevel;
  const activeBoost: ActivityBoost | null = !isCloudProfile
    ? (overrideValid && rawOverride?.boost && isHeatLevel(rawOverride.boost.level) && rawOverride.boost.expiresAt > now
        ? rawOverride.boost
        : (!overrideValid && pol.localBoost && isHeatLevel(pol.localBoost.level) && pol.localBoost.expiresAt > now
            ? pol.localBoost
            : null))
    : null;
  const requestedLevel: HeatLevel = activeBoost ? activeBoost.level : baseLevel;
  const inherited = !overrideValid;
  const expiresAt = activeBoost
    ? activeBoost.expiresAt
    : (overrideValid && rawOverride?.expiresAt != null ? rawOverride.expiresAt : null);

  const blockWith = (reasonCode: ActivityReasonCode): EffectiveHeatResult => ({
    requestedLevel,
    effectiveLevel: 'quiet',
    inherited,
    expiresAt,
    spec: LOCAL_SPLIT_SPECS.quiet,
    blocked: true,
    reasonCode,
    reasonText: ACTIVITY_REASON_TEXT[reasonCode],
    paidCallsAllowed: false,
  });

  if (input.routeSwitching || input.profile === 'route_switching') return blockWith('route_changed');
  if (input.profile === 'cloud_auto_fallback') return blockWith('no_cloud_budget');
  if (input.profile === 'unverified') return blockWith('state_unknown');
  if (pol.pauseUntil != null && pol.pauseUntil > now) return blockWith('user_pause');
  if (input.dshAwake === null) return blockWith('state_unknown');
  if (input.dshAwake === false) return blockWith('sleep');
  if (input.schedulerConfirmed === false) return blockWith('scheduler_unconfirmed');
  if (isInsideQuietWindow(now, pol.quietStart, pol.quietEnd)) return blockWith('quiet_hours');

  if (input.scopeKind === 'external_private') return blockWith('group_off');
  if (input.scopeKind === 'group_public') {
    const consented = Boolean(scopeKey && pol.groupConsent?.[scopeKey] === true);
    // Positive whitelist confirmation required (#07 fix): unknown/undefined whitelist stays blocked.
    if (input.allowlisted !== true || !pol.globalGroupsEnabled || !consented) {
      return blockWith('group_off');
    }
  }

  let effectiveLevel: HeatLevel = requestedLevel;
  if (input.profile === 'cloud_manual') {
    if (!pol.cloudBudgetAuthorized || effectiveLevel === 'quiet') {
      return blockWith('no_cloud_budget');
    }
    // Manual cloud caps at 'normal' even if user attempted higher
    effectiveLevel = minHeat(effectiveLevel, 'normal');
  } else if (input.profile === 'local_shared') {
    effectiveLevel = minHeat(effectiveLevel, 'normal');
  }

  let noteReason: ActivityReasonCode | null = null;
  if (input.gpuBusy === true && effectiveLevel !== 'quiet') {
    effectiveLevel = downgradeOne(effectiveLevel);
    noteReason = 'gpu_busy';
  }

  const unanswered = Math.max(0, Number(input.unansweredCount) || 0);
  const stopUnansweredLimit = (input.scopeKind === 'group_public' || input.profile === 'cloud_manual') ? 1 : 2;
  if (unanswered >= stopUnansweredLimit) {
    return blockWith('unanswered');
  }
  if (unanswered === 1 && effectiveLevel !== 'quiet') {
    effectiveLevel = downgradeOne(effectiveLevel);
    noteReason = 'unanswered';
  }

  if (input.scopeKind === 'group_public' && input.profile !== 'local_split') {
    effectiveLevel = minHeat(effectiveLevel, 'active');
  }

  if (effectiveLevel === 'quiet') {
    return {
      requestedLevel,
      effectiveLevel: 'quiet',
      inherited,
      expiresAt,
      spec: LOCAL_SPLIT_SPECS.quiet,
      blocked: true,
      reasonCode: noteReason ?? 'no_new_reason',
      reasonText: ACTIVITY_REASON_TEXT[noteReason ?? 'no_new_reason'],
      paidCallsAllowed: false,
    };
  }

  let spec: HeatSpec;
  if (input.profile === 'cloud_manual') {
    spec = { ...CLOUD_MANUAL_NORMAL_SPEC };
  } else if (input.profile === 'local_shared') {
    spec = { ...LOCAL_SHARED_NORMAL_SPEC };
  } else {
    spec = { ...LOCAL_SPLIT_SPECS[effectiveLevel] };
  }

  if (input.scopeKind === 'group_public') {
    const isLocalFree = input.profile === 'local_split';
    spec = {
      ...spec,
      joinPct: GROUP_HARD_CAPS.joinPctByLevel[effectiveLevel],
      idlePct: isLocalFree ? GROUP_HARD_CAPS.idlePctByLevel[effectiveLevel] : 0,
      coolMin: Math.max(spec.coolMin, isLocalFree ? GROUP_HARD_CAPS.coolMin : 30),
      hourCap: Math.min(spec.hourCap, isLocalFree ? GROUP_HARD_CAPS.hourCap : 1),
      dayCap: Math.min(spec.dayCap, isLocalFree ? GROUP_HARD_CAPS.dayCap : 2),
      mergeSec: Math.max(spec.mergeSec, GROUP_HARD_CAPS.mergeSec),
      maxWaitSec: Math.max(spec.maxWaitSec, GROUP_HARD_CAPS.maxWaitSec),
    };
  }

  return {
    requestedLevel,
    effectiveLevel,
    inherited,
    expiresAt,
    spec,
    blocked: false,
    reasonCode: noteReason,
    reasonText: noteReason ? ACTIVITY_REASON_TEXT[noteReason] : null,
    paidCallsAllowed: input.profile === 'cloud_manual' && pol.cloudBudgetAuthorized,
  };
}

export function computeUnansweredBackoffMin(baseCoolMin: number, unansweredCount: number): number {
  const base = Math.max(0, Number(baseCoolMin) || 0);
  if (unansweredCount <= 0) return base;
  const scaled = base * (2 ** Math.min(unansweredCount, 6));
  return Math.min(GLOBAL_ROLLING_CAPS.backoffCapMin, Math.max(base, scaled));
}

export interface GpuCardLike {
  index?: number;
  total: number;
  used: number;
  free: number;
}

export interface GpuContentionResult {
  gpuBusy: boolean;
  reasons: string[];
  freeMiB: number | null;
  usedRatio: number | null;
  ttsRunning: boolean;
  targetGpuIndex: number | null;
}

/**
 * Pure GPU/TTS contention evaluator (zero I/O, zero polling).
 * - If targetGpuIndex is specified and present in cards, evaluates ONLY that inference card (avoids false downgrade on multi-GPU rigs).
 * - If ttsBusy is explicitly false (TTS idle/listening only), does not trigger tts_running contention.
 */
export function evaluateGpuContention(input: {
  cards?: readonly GpuCardLike[];
  ttsRunning?: boolean;
  ttsBusy?: boolean;
  targetGpuIndex?: number | null;
  minFreeMiB?: number;
  maxUsedRatio?: number;
}): GpuContentionResult {
  const minFree = Number.isFinite(input.minFreeMiB) ? Number(input.minFreeMiB) : 1536;
  const maxRatio = Number.isFinite(input.maxUsedRatio) ? Number(input.maxUsedRatio) : 0.9;
  const reasons: string[] = [];
  const ttsRunning = input.ttsRunning === true;
  const ttsActive = typeof input.ttsBusy === 'boolean' ? input.ttsBusy : ttsRunning;
  if (ttsActive) reasons.push('tts_running');

  const rawTarget = input.targetGpuIndex;
  const targetIdx = rawTarget !== null && rawTarget !== undefined && Number.isInteger(Number(rawTarget)) && Number(rawTarget) >= 0
    ? Number(rawTarget)
    : null;

  const allCards = Array.isArray(input.cards) ? input.cards : [];
  const filteredCards = targetIdx !== null
    ? allCards.filter((c, i) => (c?.index !== undefined ? Number(c.index) : i) === targetIdx)
    : allCards;

  let chosenFree: number | null = null;
  let chosenRatio: number | null = null;
  let anyCardHealthy = false;
  let validCardCount = 0;
  for (const c of filteredCards) {
    const total = Number(c?.total);
    const used = Number(c?.used);
    const free = Number(c?.free);
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(used) || !Number.isFinite(free)) continue;
    validCardCount += 1;
    const ratio = used / total;
    const healthy = free > minFree && ratio < maxRatio;
    if (healthy) anyCardHealthy = true;
    // Multi-GPU without explicit targetGpuIndex: judge by best-available (largest free VRAM) card,
    // so one resident LLM card does not falsely lock out a rig with plenty of headroom on another GPU.
    if (chosenFree === null || (targetIdx === null ? free > chosenFree : free < chosenFree)) {
      chosenFree = Math.round(free);
      chosenRatio = Math.round(ratio * 1000) / 1000;
    }
  }

  const vramPressure = validCardCount > 0 && (
    targetIdx !== null
      ? ((chosenFree !== null && chosenFree <= minFree) || (chosenRatio !== null && chosenRatio >= maxRatio))
      : !anyCardHealthy
  );
  if (vramPressure) {
    reasons.push('vram_pressure');
  }

  return {
    gpuBusy: reasons.length > 0,
    reasons,
    freeMiB: chosenFree,
    usedRatio: chosenRatio,
    ttsRunning,
    targetGpuIndex: targetIdx,
  };
}
