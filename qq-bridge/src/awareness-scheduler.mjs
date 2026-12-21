import { isQuietMinute, localDateKey } from './idle-heartbeat.mjs';

export const AWARENESS_SCHEDULER_DEFAULTS = Object.freeze({
  quietStart: '00:00',
  quietEnd: '08:30',
  pulseRateSec: 5,
  steadyRateSec: 20,
  sleepRateSec: 60,
  pulseHoldMs: 5 * 60 * 1000,
  maxUnansweredSent: 2,
  dailyCap: 6,
  wakeCooldownMs: 10 * 60 * 1000,
  themeSuppressMs: 90 * 60 * 1000,
  maxBackoffLevel: 4,
  baseThinkIntervalMs: 3 * 60 * 1000,
  engagedThinkIntervalMs: 60 * 1000,
  dormantThinkIntervalMs: 30 * 60 * 1000,
});

function createRoomTrack() {
  return {
    conversationState: 'ongoing',
    graceUntil: 0,
    unansweredSent: 0,
    dailyDateKey: '',
    dailyCount: 0,
    lastWakeAt: 0,
    backoffLevel: 0,
    suppressedThemes: new Map(),
    lastL0: null,
    lastL1: null,
    lastStage4: null,
    lastFeedback: null,
  };
}

function normalizeThemeKey(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .slice(0, 64);
}

function resolveQuiet(now, cfg, getQuietWindow) {
  if (typeof getQuietWindow === 'function') {
    const res = getQuietWindow(now);
    if (typeof res === 'boolean') return res;
    if (res && typeof res === 'object') {
      if (typeof res.isQuiet === 'boolean') return res.isQuiet;
      return isQuietMinute(now, res.quietStart || cfg.quietStart, res.quietEnd || cfg.quietEnd);
    }
  }
  return isQuietMinute(now, cfg.quietStart, cfg.quietEnd);
}

function resolveHasFreshUnread(signal) {
  if (typeof signal?.hasFreshUnread === 'boolean') return signal.hasFreshUnread;
  return (Number(signal?.unreadCount) || 0) > 0;
}

export function createAwarenessScheduler({
  config = {},
  getQuietWindow = null,
  nowFn = () => Date.now(),
  passiveOnly = false,
  isPassiveOnly = null,
} = {}) {
  const cfg = {
    ...AWARENESS_SCHEDULER_DEFAULTS,
    ...(config && typeof config === 'object' ? config : {}),
  };

  function checkPassiveOnly() {
    if (typeof isPassiveOnly === 'function') {
      try { return isPassiveOnly() === true; } catch { return false; }
    }
    return passiveOnly === true || cfg.passiveOnly === true;
  }

  const rooms = new Map();
  const globalSuppressedThemes = new Map();
  let lastActivityAt = 0;
  let lastActivityKind = '';
  let pulseUntil = 0;
  let pulseOverrideUntil = 0;
  let pauseUntil = 0;
  let pauseReason = '';

  function getRoom(key = 'default') {
    const k = String(key || 'default');
    let r = rooms.get(k);
    if (!r) {
      r = createRoomTrack();
      rooms.set(k, r);
    }
    return r;
  }

  function syncDaily(room, now) {
    const dk = localDateKey(now);
    if (room.dailyDateKey !== dk) {
      room.dailyDateKey = dk;
      room.dailyCount = 0;
    }
  }

  function pruneSuppressedThemes(room, now) {
    for (const [theme, until] of room.suppressedThemes.entries()) {
      if (until <= now) room.suppressedThemes.delete(theme);
    }
    for (const [theme, until] of globalSuppressedThemes.entries()) {
      if (until <= now) globalSuppressedThemes.delete(theme);
    }
  }

  function getControlOverride(now = nowFn()) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const paused = pauseUntil > t;
    const boosted = pulseOverrideUntil > t;
    return {
      pulseOverrideUntil: boosted ? pulseOverrideUntil : 0,
      pauseUntil: paused ? pauseUntil : 0,
      pauseReason: paused ? pauseReason : '',
      paused,
      boosted,
    };
  }

  /** 主脑主动触发高频 5s 脉冲窗口（默认 15 分钟，范围 1~120 分钟）。 */
  function boostPulse({ durationMs = 15 * 60 * 1000, reason = 'master_boost', now = nowFn() } = {}) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const dur = Math.min(120 * 60 * 1000, Math.max(60 * 1000, Math.round(Number(durationMs) || 15 * 60 * 1000)));
    pulseOverrideUntil = Math.max(pulseOverrideUntil, t + dur);
    pulseUntil = Math.max(pulseUntil, pulseOverrideUntil);
    lastActivityAt = t;
    lastActivityKind = String(reason || 'master_boost').slice(0, 64);
    return {
      ...getControlOverride(t),
      heartbeat: getHeartbeatStatus(t),
    };
  }

  /** 主脑主动暂停态势巡检一段时间（默认 30 分钟，范围 1~720 分钟）。 */
  function pausePatrol({ durationMs = 30 * 60 * 1000, reason = 'master_paused', now = nowFn() } = {}) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const dur = Math.min(12 * 60 * 60 * 1000, Math.max(60 * 1000, Math.round(Number(durationMs) || 30 * 60 * 1000)));
    pauseUntil = t + dur;
    pauseReason = String(reason || 'master_paused').slice(0, 120);
    return {
      ...getControlOverride(t),
      heartbeat: getHeartbeatStatus(t),
    };
  }

  /** 主脑立即恢复态势巡检。 */
  function resumePatrol({ now = nowFn() } = {}) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    pauseUntil = 0;
    pauseReason = '';
    return {
      ...getControlOverride(t),
      heartbeat: getHeartbeatStatus(t),
    };
  }

  /** 主脑直接抑制某个主题（默认沿用 themeSuppressMs，未指定房间时全局生效，范围 1~1440 分钟）。 */
  function muteTheme(themeKey, { durationMs = cfg.themeSuppressMs, key = '', now = nowFn() } = {}) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const tk = normalizeThemeKey(themeKey);
    if (!tk) return { ok: false, error: 'invalid_theme_key' };
    const dur = Math.min(24 * 60 * 60 * 1000, Math.max(60 * 1000, Math.round(Number(durationMs) || cfg.themeSuppressMs)));
    const until = t + dur;
    if (key && key !== '*') {
      const room = getRoom(key);
      pruneSuppressedThemes(room, t);
      room.suppressedThemes.set(tk, until);
    } else {
      globalSuppressedThemes.set(tk, until);
    }
    return { ok: true, themeKey: tk, until, remainingMs: dur };
  }

  /** 主脑取消对某个主题的抑制（恢复聚焦）。 */
  function focusTheme(themeKey, { key = '', now = nowFn() } = {}) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const tk = normalizeThemeKey(themeKey);
    if (!tk) return { ok: false, error: 'invalid_theme_key' };
    globalSuppressedThemes.delete(tk);
    if (key && key !== '*') {
      const room = getRoom(key);
      pruneSuppressedThemes(room, t);
      room.suppressedThemes.delete(tk);
    } else {
      for (const room of rooms.values()) {
        room.suppressedThemes.delete(tk);
      }
    }
    return { ok: true, themeKey: tk, cleared: true };
  }

  /**
   * 行动前后调用：进入 5s 脉冲心率并顺延重置 5 分钟窗口；不消耗任何模型 Token。
   */
  function noteActivity(kind = 'interaction', ts = nowFn(), roomKey = '') {
    const t = Number.isFinite(Number(ts)) ? Number(ts) : nowFn();
    lastActivityAt = t;
    lastActivityKind = String(kind || 'interaction');
    pulseUntil = t + cfg.pulseHoldMs;

    if (roomKey) {
      const room = getRoom(roomKey);
      if (kind === 'human_message') {
        room.unansweredSent = 0;
        room.conversationState = 'ongoing';
        room.graceUntil = 0;
      }
    }
    return getHeartbeatStatus(t);
  }

  /**
   * Stage 1 0-Token 动态心率：5s (pulse, 5m) <-> 20s (steady) <-> 60s (sleep)。
   */
  function getHeartbeatStatus(now = nowFn(), opts = {}) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const controlOverride = getControlOverride(t);
    if (opts.passiveOnly === true || checkPassiveOnly()) {
      return {
        mode: 'passive',
        rateSec: cfg.sleepRateSec,
        intervalMs: cfg.sleepRateSec * 1000,
        pulseRemainingMs: 0,
        zeroToken: true,
        passiveOnly: true,
        lastActivityAt,
        lastActivityKind,
        controlOverride,
      };
    }
    if (controlOverride.paused) {
      return {
        mode: 'paused',
        rateSec: cfg.sleepRateSec,
        intervalMs: cfg.sleepRateSec * 1000,
        pulseRemainingMs: 0,
        zeroToken: true,
        lastActivityAt,
        lastActivityKind,
        controlOverride,
      };
    }

    const isSleep = opts.manualSleepLocked === true || opts.isSleep === true || resolveQuiet(t, cfg, getQuietWindow);
    if (isSleep) {
      return {
        mode: 'sleep',
        rateSec: cfg.sleepRateSec,
        intervalMs: cfg.sleepRateSec * 1000,
        pulseRemainingMs: 0,
        zeroToken: true,
        lastActivityAt,
        lastActivityKind,
        controlOverride,
      };
    }

    const effectivePulseUntil = Math.max(pulseUntil, pulseOverrideUntil);
    const remaining = Math.max(0, effectivePulseUntil - t);
    if (remaining > 0) {
      return {
        mode: 'pulse',
        rateSec: cfg.pulseRateSec,
        intervalMs: cfg.pulseRateSec * 1000,
        pulseRemainingMs: remaining,
        zeroToken: true,
        lastActivityAt,
        lastActivityKind,
        controlOverride,
      };
    }

    return {
      mode: 'steady',
      rateSec: cfg.steadyRateSec,
      intervalMs: cfg.steadyRateSec * 1000,
      pulseRemainingMs: 0,
      zeroToken: true,
      lastActivityAt,
      lastActivityKind,
      controlOverride,
    };
  }

  /**
   * Stage 2 L0 0-Token 硬闸：
   * - 勿扰窗 / busy / hasFreshUnread / pendingSelfWake / manualSleepLocked / semantic_grace /
   *   unanswered>=2 / dailyCap>=6 / cooldown / themeSuppressed
   * - cloudBudgetTripped 仅拦云端唤醒（allowCloudWake=false），不拦本地小模型反思（allowLocalReflect=true）。
   */
  function evaluateL0HardGate(signal = {}, roomState = {}, now = nowFn()) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const key = String(roomState?.key || signal?.roomKey || 'default');
    const room = getRoom(key);
    syncDaily(room, t);
    pruneSuppressedThemes(room, t);

    const unanswered = Number.isFinite(Number(roomState?.unansweredSent))
      ? Number(roomState.unansweredSent)
      : room.unansweredSent;
    const dailyCount = Number.isFinite(Number(roomState?.dailyCount))
      ? Number(roomState.dailyCount)
      : room.dailyCount;
    const lastWakeAt = Number.isFinite(Number(roomState?.lastWakeAt))
      ? Number(roomState.lastWakeAt)
      : room.lastWakeAt;
    const graceUntil = Math.max(Number(roomState?.graceUntil) || 0, room.graceUntil);

    const record = (res) => {
      room.lastL0 = { at: t, ...res };
      return res;
    };

    if (checkPassiveOnly() || signal?.passiveOnly === true || roomState?.passiveOnly === true) {
      return record({
        allowLocalReflect: false,
        allowCloudWake: false,
        reason: 'bridge_passive_only',
        cloudBlockReason: 'bridge_passive_only',
        retryAfterMs: 0,
      });
    }
    if (pauseUntil > t) {
      return record({
        allowLocalReflect: false,
        allowCloudWake: false,
        reason: 'master_paused',
        cloudBlockReason: 'master_paused',
        retryAfterMs: pauseUntil - t,
      });
    }
    if (signal?.manualSleepLocked === true || roomState?.manualSleepLocked === true) {
      return record({ allowLocalReflect: false, allowCloudWake: false, reason: 'manual_sleep_locked', cloudBlockReason: 'manual_sleep_locked', retryAfterMs: 0 });
    }
    if (resolveQuiet(t, cfg, getQuietWindow)) {
      return record({ allowLocalReflect: false, allowCloudWake: false, reason: 'quiet_hours', cloudBlockReason: 'quiet_hours', retryAfterMs: 0 });
    }
    if (resolveHasFreshUnread(signal)) {
      return record({ allowLocalReflect: false, allowCloudWake: false, reason: 'has_unread', cloudBlockReason: 'has_unread', retryAfterMs: 0 });
    }
    if (signal?.hasPendingScheduledWake === true || signal?.pendingSelfWake === true) {
      return record({ allowLocalReflect: false, allowCloudWake: false, reason: 'pending_self_wake', cloudBlockReason: 'pending_self_wake', retryAfterMs: 0 });
    }
    if (graceUntil > t) {
      return record({ allowLocalReflect: false, allowCloudWake: false, reason: 'semantic_grace_active', cloudBlockReason: 'semantic_grace_active', retryAfterMs: graceUntil - t });
    }

    let cloudBlockReason = '';
    let retryAfterMs = 0;

    if (signal?.isBusy === true) {
      cloudBlockReason = 'busy';
    } else if (signal?.cloudBudgetTripped === true) {
      cloudBlockReason = 'cloud_budget_tripped';
    } else if (unanswered >= cfg.maxUnansweredSent) {
      cloudBlockReason = 'max_unanswered_reached';
    } else if (dailyCount >= cfg.dailyCap) {
      cloudBlockReason = 'daily_cap_reached';
    } else if (lastWakeAt > 0 && t - lastWakeAt < cfg.wakeCooldownMs) {
      cloudBlockReason = 'wake_cooldown';
      retryAfterMs = cfg.wakeCooldownMs - (t - lastWakeAt);
    } else if (signal?.themeKey) {
      const tk = normalizeThemeKey(signal.themeKey);
      const suppressedUntil = Math.max(
        room.suppressedThemes.get(tk) || 0,
        globalSuppressedThemes.get(tk) || 0,
      );
      if (suppressedUntil > t) {
        cloudBlockReason = 'theme_suppressed';
        retryAfterMs = suppressedUntil - t;
      }
    }

    if (cloudBlockReason === 'cloud_budget_tripped') {
      return record({
        allowLocalReflect: true,
        allowCloudWake: false,
        reason: 'ok_local_only',
        cloudBlockReason,
        retryAfterMs: 0,
      });
    }

    if (cloudBlockReason) {
      return record({
        allowLocalReflect: false,
        allowCloudWake: false,
        reason: cloudBlockReason,
        cloudBlockReason,
        retryAfterMs,
      });
    }

    return record({
      allowLocalReflect: true,
      allowCloudWake: true,
      reason: 'ok',
      cloudBlockReason: '',
      retryAfterMs: 0,
    });
  }

  /**
   * Stage 3 L1 语义门控落态：根据语义估算的 graceMinutes 动态设置静默宽限期。
   */
  function applyL1SemanticGate(key = 'default', semanticRes = {}, now = nowFn()) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const room = getRoom(key);
    const state = String(semanticRes?.conversationState || 'ongoing');
    const graceMinutes = Math.max(0, Math.min(720, Math.round(Number(semanticRes?.graceMinutes) || 0)));

    room.conversationState = state;
    if (state !== 'ongoing' && graceMinutes > 0) {
      room.graceUntil = Math.max(room.graceUntil, t + graceMinutes * 60 * 1000);
    } else if (state === 'ongoing') {
      room.graceUntil = 0;
    }

    const allowDeepThink = semanticRes?.worthThinking === true && state === 'ongoing';
    const result = {
      at: t,
      allowDeepThink,
      conversationState: state,
      graceMinutes,
      graceUntil: room.graceUntil,
      reason: String(semanticRes?.reason || (allowDeepThink ? 'worth_thinking' : `blocked_${state}`)),
    };
    room.lastL1 = result;
    return result;
  }

  function recordCloudWake(key = 'default', ts = nowFn()) {
    const t = Number.isFinite(Number(ts)) ? Number(ts) : nowFn();
    const room = getRoom(key);
    syncDaily(room, t);
    room.unansweredSent += 1;
    room.dailyCount += 1;
    room.lastWakeAt = t;
    noteActivity('cerebellum_spark', t, key);
    return {
      unansweredSent: room.unansweredSent,
      dailyCount: room.dailyCount,
      lastWakeAt: room.lastWakeAt,
    };
  }

  function recordStage4Result(key = 'default', spark = {}, ts = nowFn()) {
    const t = Number.isFinite(Number(ts)) ? Number(ts) : nowFn();
    const room = getRoom(key);
    room.lastStage4 = {
      at: t,
      verdict: String(spark?.verdict || 'stay_quiet'),
      confidence: Number(spark?.confidence) || 0,
      themeKey: normalizeThemeKey(spark?.themeKey || ''),
      failClosed: spark?.failClosed === true,
    };
    if (spark?.conversationState && spark.conversationState !== 'ongoing' && Number(spark.graceMinutes) > 0) {
      room.conversationState = spark.conversationState;
      room.graceUntil = Math.max(room.graceUntil, t + Math.round(Number(spark.graceMinutes)) * 60 * 1000);
    }
    return room.lastStage4;
  }

  /**
   * 主脑回执（spark-feedback）：acted 清退避；no_action 将 themeKey 加入默认 90 分钟抑制表。
   */
  function recordSparkFeedback(key = 'default', { themeKey = '', decision = 'no_action', reason = '' } = {}, now = nowFn()) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const room = getRoom(key);
    pruneSuppressedThemes(room, t);
    const tk = normalizeThemeKey(themeKey);
    const dec = decision === 'acted' ? 'acted' : 'no_action';

    if (dec === 'acted') {
      room.backoffLevel = 0;
      if (tk) room.suppressedThemes.delete(tk);
    } else {
      room.backoffLevel = Math.min(cfg.maxBackoffLevel, room.backoffLevel + 1);
      if (tk) {
        room.suppressedThemes.set(tk, t + cfg.themeSuppressMs);
      }
    }

    room.lastFeedback = {
      at: t,
      themeKey: tk,
      decision: dec,
      reason: String(reason || '').slice(0, 80),
      suppressedUntil: dec === 'no_action' && tk ? t + cfg.themeSuppressMs : 0,
    };
    return { ...room.lastFeedback, backoffLevel: room.backoffLevel };
  }

  function isThemeSuppressed(key = 'default', themeKey = '', now = nowFn()) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const room = getRoom(key);
    pruneSuppressedThemes(room, t);
    const tk = normalizeThemeKey(themeKey);
    if (!tk) return false;
    return Math.max(room.suppressedThemes.get(tk) || 0, globalSuppressedThemes.get(tk) || 0) > t;
  }

  /**
   * 融合 gear / conversationState / selfWake / backoffLevel / 动态心率，输出面板可渲染的 ScheduleSnapshot。
   */
  function computeSchedulePlan(roomState = {}, signal = {}, now = nowFn()) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const key = String(roomState?.key || signal?.roomKey || 'default');
    const room = getRoom(key);
    pruneSuppressedThemes(room, t);

    const manualSleep = signal?.manualSleepLocked === true || roomState?.manualSleepLocked === true;
    const heartbeat = getHeartbeatStatus(t, { manualSleepLocked: manualSleep });
    const convState = roomState?.conversationState || room.conversationState || 'ongoing';
    const backoffLevel = Number.isFinite(Number(roomState?.backoffLevel))
      ? Number(roomState.backoffLevel)
      : room.backoffLevel;

    let gear = 'ambient';
    if (heartbeat.mode === 'sleep' || heartbeat.mode === 'paused' || heartbeat.mode === 'passive') gear = 'dormant';
    else if (heartbeat.mode === 'pulse') gear = 'engaged';
    else if (convState === 'ongoing') gear = 'attentive';

    // W231-B1：bridge.js 里 selfWake 的真实字段是 st.selfWake.at，dueAt 仅作旧字段兼容。
    const selfWakeAt = Number(roomState?.selfWake?.at ?? roomState?.selfWake?.dueAt ?? signal?.selfWakeDueAt ?? 0);
    const hasFutureSelfWake = Number.isFinite(selfWakeAt) && selfWakeAt > t;

    let nextDelayMs = cfg.baseThinkIntervalMs * Math.pow(2, Math.min(backoffLevel, cfg.maxBackoffLevel));
    let nextReason = 'ambient_cadence';

    if (heartbeat.mode === 'passive') {
      nextDelayMs = cfg.dormantThinkIntervalMs;
      nextReason = 'bridge_passive_only';
    } else if (heartbeat.mode === 'paused') {
      nextDelayMs = Math.max(1000, pauseUntil - t);
      nextReason = 'master_paused';
    } else if (heartbeat.mode === 'sleep') {
      nextDelayMs = cfg.dormantThinkIntervalMs;
      nextReason = manualSleep ? 'manual_sleep_locked' : 'quiet_hours';
    } else if (room.graceUntil > t) {
      nextDelayMs = room.graceUntil - t;
      nextReason = `grace_${convState}`;
    } else if (gear === 'engaged') {
      nextDelayMs = cfg.engagedThinkIntervalMs;
      nextReason = 'pulse_active';
    }

    let nextTickAt = t + nextDelayMs;
    if (heartbeat.mode !== 'passive' && hasFutureSelfWake && selfWakeAt < nextTickAt) {
      nextTickAt = selfWakeAt;
      nextReason = 'scheduled_self_wake';
    }

    return {
      mode: heartbeat.mode,
      gear,
      conversationState: convState,
      heartbeat,
      nextTickAt,
      nextReason,
      backoffLevel,
      suppressedThemesCount: room.suppressedThemes.size,
    };
  }

  /**
   * 供 :3100 透给 :3210 /api/low-power 的 pipeline 实况快照。
   */
  function getPipelineSnapshot(key = 'default', now = nowFn(), signal = {}, roomState = {}) {
    const t = Number.isFinite(Number(now)) ? Number(now) : nowFn();
    const room = getRoom(key);
    pruneSuppressedThemes(room, t);
    const schedule = computeSchedulePlan({ ...roomState, key }, { ...signal, roomKey: key }, t);
    const suppressedThemes = [];
    for (const [themeKey, until] of room.suppressedThemes.entries()) {
      suppressedThemes.push({ themeKey, until, remainingMs: Math.max(0, until - t) });
    }
    return {
      passiveOnly: checkPassiveOnly(),
      heartbeat: schedule.heartbeat,
      schedule,
      controlOverride: getControlOverride(t),
      lastL0: room.lastL0,
      lastL1: room.lastL1,
      lastStage4: room.lastStage4,
      lastFeedback: room.lastFeedback,
      backoffLevel: room.backoffLevel,
      suppressedThemes,
    };
  }

  return {
    config: cfg,
    noteActivity,
    boostPulse,
    pausePatrol,
    resumePatrol,
    muteTheme,
    focusTheme,
    getControlOverride,
    getHeartbeatStatus,
    evaluateL0HardGate,
    applyL1SemanticGate,
    recordCloudWake,
    recordStage4Result,
    recordSparkFeedback,
    isThemeSuppressed,
    computeSchedulePlan,
    getPipelineSnapshot,
  };
}

export const CURIOSITY_DEDUP_MS = 2 * 60 * 60 * 1000;
export const CURIOSITY_MIN_IDLE_MS = 20 * 60 * 1000;

/**
 * W255-C · 自主生活节律评估：
 * 仅在非静默/非暂停、ambient 档位、主人空闲 ≥20 分钟且同主题 <2 小时未触发过时，
 * 产出 cerebellum_curiosity（adb_explore / bili_patrol / memory_tidy）。
 */
export function evaluateAutonomousRhythm(input = {}, nowMs = Date.now()) {
  const mode = String(input.heartbeatMode || 'ambient');
  if (input.passiveOnly === true || mode === 'passive') {
    return { allowed: false, reason: 'bridge_passive_only', suggestedAction: null };
  }
  if (mode === 'sleep' || mode === 'paused') {
    return { allowed: false, reason: 'quiet_or_paused', suggestedAction: null };
  }
  const gear = String(input.gear || 'ambient');
  if (gear !== 'ambient') {
    return { allowed: false, reason: `gear_${gear}`, suggestedAction: null };
  }
  const lastInteractionAt = Number(input.lastInteractionAt || 0);
  const idleMs = Math.max(0, nowMs - lastInteractionAt);
  if (lastInteractionAt > 0 && idleMs < CURIOSITY_MIN_IDLE_MS) {
    return { allowed: false, reason: 'owner_recently_active', suggestedAction: null };
  }

  const recentThemes = input.recentThemes && typeof input.recentThemes === 'object' ? input.recentThemes : {};
  const candidates = input.adbConnected
    ? [
        { suggestedAction: 'adb_explore', themeKey: 'curiosity:adb_explore', summary: '去安卓手机上看看最近动态或玩一局' },
        { suggestedAction: 'bili_patrol', themeKey: 'curiosity:bili_patrol', summary: '去 B 站逛逛感兴趣的新内容' },
        { suggestedAction: 'memory_tidy', themeKey: 'curiosity:memory_tidy', summary: '顺手整理一下未归档的短期记忆卡' },
      ]
    : [
        { suggestedAction: 'bili_patrol', themeKey: 'curiosity:bili_patrol', summary: '去 B 站逛逛感兴趣的新内容' },
        { suggestedAction: 'memory_tidy', themeKey: 'curiosity:memory_tidy', summary: '顺手整理一下未归档的短期记忆卡' },
      ];

  for (const c of candidates) {
    const lastAt = Number(recentThemes[c.themeKey] || 0);
    if (lastAt > 0 && nowMs - lastAt < CURIOSITY_DEDUP_MS) continue;
    return {
      allowed: true,
      kind: 'cerebellum_curiosity',
      suggestedAction: c.suggestedAction,
      themeKey: c.themeKey,
      summary: c.summary,
    };
  }
  return { allowed: false, reason: 'dedup_2h_active', suggestedAction: null };
}
