// qq-bridge/src/autonomy-rhythm.mjs
import { isQuietMinute, localDateKey } from './idle-heartbeat.mjs';

export const AUTONOMY_RHYTHM_DEFAULTS = Object.freeze({
  quietStart: '00:00',
  quietEnd: '08:30',
  hotWindowMs: 15 * 60 * 1000,
  hotMinTurns: 3,
  recentTurnLimit: 16,
  suddenSilenceMinMs: 4 * 60 * 1000,
  suddenSilenceMaxMs: 8 * 60 * 1000,
  steppedAwayGraceMs: 45 * 60 * 1000,
  maxUnansweredSent: 2,
  dailyCap: 6,
  minWakeGapMs: 5 * 60 * 1000,
  kindCooldownMs: Object.freeze({
    sudden_silence: 20 * 60 * 1000,
    soft_wake: 10 * 60 * 1000,
    curiosity_nudge: 25 * 60 * 1000,
    idle_heartbeat: 45 * 60 * 1000,
  }),
  exploreDailyCap: 6,
  exploreCooldownMs: 30 * 60 * 1000,
  exploreKindCooldownMs: Object.freeze({
    curiosity_nudge: 30 * 60 * 1000,
    bilibili: 35 * 60 * 1000,
    web_search: 30 * 60 * 1000,
    planning: 45 * 60 * 1000,
  }),
});

function normalizeConfig(overrides = {}) {
  return {
    ...AUTONOMY_RHYTHM_DEFAULTS,
    ...(overrides && typeof overrides === 'object' ? overrides : {}),
    kindCooldownMs: {
      ...AUTONOMY_RHYTHM_DEFAULTS.kindCooldownMs,
      ...(overrides?.kindCooldownMs && typeof overrides.kindCooldownMs === 'object'
        ? overrides.kindCooldownMs
        : {}),
    },
    exploreKindCooldownMs: {
      ...AUTONOMY_RHYTHM_DEFAULTS.exploreKindCooldownMs,
      ...(overrides?.exploreKindCooldownMs && typeof overrides.exploreKindCooldownMs === 'object'
        ? overrides.exploreKindCooldownMs
        : {}),
    },
  };
}

function createRoomRhythmState() {
  return {
    phase: 'IDLE_COOL',
    humanTurnTimestamps: [],
    recentTurns: [],
    lastHumanTs: 0,
    lastAiTs: 0,
    unansweredSent: 0,
    steppedAwayUntil: 0,
    dailyDateKey: '',
    dailyCount: 0,
    lastAnyWakeTs: 0,
    lastWakeTsByKind: Object.create(null),
    // W231-B2：主脑 spark-feedback 的单账元数据（不参与配额累加）。
    lastSparkFeedback: null,
  };
}

function resolveQuiet(now, cfg, getQuietWindow) {
  if (typeof getQuietWindow === 'function') {
    const custom = getQuietWindow(now);
    if (typeof custom === 'boolean') return custom;
    if (custom && typeof custom === 'object') {
      if (typeof custom.isQuiet === 'boolean') return custom.isQuiet;
      const start = custom.quietStart || cfg.quietStart;
      const end = custom.quietEnd || cfg.quietEnd;
      return isQuietMinute(now, start, end);
    }
  }
  return isQuietMinute(now, cfg.quietStart, cfg.quietEnd);
}

function syncDailyCounter(bucket, now) {
  const key = localDateKey(now);
  if (bucket.dailyDateKey !== key) {
    bucket.dailyDateKey = key;
    bucket.dailyCount = 0;
  }
}

function resolveHasFreshUnread(signal) {
  if (typeof signal?.hasFreshUnread === 'boolean') return signal.hasFreshUnread;
  return (Number(signal?.unreadCount) || 0) > 0;
}

export function createAutonomyRhythm({ config = {}, getQuietWindow = null, nowFn = () => Date.now() } = {}) {
  const cfg = normalizeConfig(config);
  const rooms = new Map();
  const exploreState = {
    dailyDateKey: '',
    dailyCount: 0,
    lastAnyExploreTs: 0,
    lastExploreTsByKind: Object.create(null),
  };

  function getOrCreateRoom(key) {
    const roomKey = String(key || 'default');
    let state = rooms.get(roomKey);
    if (!state) {
      state = createRoomRhythmState();
      rooms.set(roomKey, state);
    }
    return state;
  }

  function pushRecentTurn(state, role, text, ts) {
    const cleanText = String(text ?? '').trim();
    if (!cleanText) return;
    state.recentTurns.push({ role, text: cleanText, ts });
    if (state.recentTurns.length > cfg.recentTurnLimit) {
      state.recentTurns.splice(0, state.recentTurns.length - cfg.recentTurnLimit);
    }
  }

  function noteHumanMessage(key, text, ts = nowFn()) {
    const now = Number(ts) || nowFn();
    const state = getOrCreateRoom(key);
    state.lastHumanTs = now;
    state.unansweredSent = 0;
    state.steppedAwayUntil = 0;
    pushRecentTurn(state, 'human', text, now);

    const cutoff = now - cfg.hotWindowMs;
    state.humanTurnTimestamps.push(now);
    state.humanTurnTimestamps = state.humanTurnTimestamps.filter((t) => t >= cutoff);

    if (state.humanTurnTimestamps.length >= cfg.hotMinTurns) {
      state.phase = 'HOT_CHAT';
    }
    return {
      phase: state.phase,
      recentHumanTurnsInWindow: state.humanTurnTimestamps.length,
      unansweredSent: state.unansweredSent,
    };
  }

  function noteAiReply(key, ts = nowFn(), text = '') {
    const now = Number(ts) || nowFn();
    const state = getOrCreateRoom(key);
    state.lastAiTs = now;
    if (text) {
      pushRecentTurn(state, 'ai', text, now);
    }
    return {
      phase: state.phase,
      lastAiTs: state.lastAiTs,
    };
  }

  function canOwnerProactiveWake(key, kind = 'soft_wake', signal = {}, now = nowFn()) {
    const ts = Number(now) || nowFn();
    const state = getOrCreateRoom(key);
    syncDailyCounter(state, ts);

    if (resolveQuiet(ts, cfg, getQuietWindow)) {
      return { allow: false, reason: 'quiet_hours', kind };
    }
    if (signal?.hasPendingScheduledWake === true) {
      return { allow: false, reason: 'pending_scheduled_wake', kind };
    }
    if (signal?.isBusy === true) {
      return { allow: false, reason: 'busy', kind };
    }
    if (resolveHasFreshUnread(signal)) {
      return { allow: false, reason: 'has_unread', kind };
    }
    if (state.steppedAwayUntil > ts) {
      return {
        allow: false,
        reason: 'user_stepped_away_grace',
        kind,
        retryAfterMs: state.steppedAwayUntil - ts,
      };
    }
    if (state.unansweredSent >= cfg.maxUnansweredSent) {
      return {
        allow: false,
        reason: 'max_unanswered_reached',
        kind,
        unansweredSent: state.unansweredSent,
      };
    }
    if (state.dailyCount >= cfg.dailyCap) {
      return {
        allow: false,
        reason: 'daily_cap_reached',
        kind,
        dailyCount: state.dailyCount,
        dailyCap: cfg.dailyCap,
      };
    }
    if (state.lastAnyWakeTs > 0 && ts - state.lastAnyWakeTs < cfg.minWakeGapMs) {
      return {
        allow: false,
        reason: 'min_gap_cooldown',
        kind,
        retryAfterMs: cfg.minWakeGapMs - (ts - state.lastAnyWakeTs),
      };
    }
    const kindCooldown = Number(cfg.kindCooldownMs[kind] ?? cfg.kindCooldownMs.soft_wake);
    const lastKindTs = Number(state.lastWakeTsByKind[kind] || 0);
    if (lastKindTs > 0 && ts - lastKindTs < kindCooldown) {
      return {
        allow: false,
        reason: 'kind_cooldown',
        kind,
        retryAfterMs: kindCooldown - (ts - lastKindTs),
      };
    }

    return {
      allow: true,
      reason: 'ok',
      kind,
      phase: state.phase,
      unansweredSent: state.unansweredSent,
      remainingDaily: Math.max(0, cfg.dailyCap - state.dailyCount),
    };
  }

  function recordOwnerProactiveWake(key, kind = 'soft_wake', ts = nowFn()) {
    const now = Number(ts) || nowFn();
    const state = getOrCreateRoom(key);
    syncDailyCounter(state, now);

    state.unansweredSent += 1;
    state.dailyCount += 1;
    state.lastAnyWakeTs = now;
    state.lastWakeTsByKind[kind] = now;
    if (kind === 'sudden_silence') {
      state.phase = 'IDLE_COOL';
    }
    return {
      phase: state.phase,
      unansweredSent: state.unansweredSent,
      dailyCount: state.dailyCount,
    };
  }

  function evaluateSuddenSilence(key, signal = {}, now = nowFn()) {
    const ts = Number(now) || nowFn();
    const state = getOrCreateRoom(key);

    if (state.phase !== 'HOT_CHAT') {
      return { candidate: false, reason: 'not_hot_chat', phase: state.phase };
    }
    if (state.unansweredSent > 0) {
      return { candidate: false, reason: 'already_followed_up', phase: state.phase };
    }
    const guard = canOwnerProactiveWake(key, 'sudden_silence', signal, ts);
    if (!guard.allow) {
      return { candidate: false, reason: guard.reason, phase: state.phase };
    }
    const elapsedMs = ts - state.lastHumanTs;
    if (elapsedMs < cfg.suddenSilenceMinMs) {
      return { candidate: false, reason: 'too_soon', elapsedMs, phase: state.phase };
    }
    if (elapsedMs > cfg.suddenSilenceMaxMs) {
      state.phase = 'IDLE_COOL';
      return { candidate: false, reason: 'window_expired', elapsedMs, phase: state.phase };
    }

    return {
      candidate: true,
      reason: 'needs_semantic_check',
      phase: state.phase,
      elapsedMs,
      lastHumanTs: state.lastHumanTs,
      lastAiTs: state.lastAiTs,
      recentTurns: state.recentTurns.slice(-8),
    };
  }

  function applySemanticVerdict(key, verdict = {}, now = nowFn()) {
    const ts = Number(now) || nowFn();
    const state = getOrCreateRoom(key);
    const branch = String(verdict?.branch || 'silent').trim();

    if (branch === 'user_stepped_away') {
      state.phase = 'IDLE_COOL';
      state.steppedAwayUntil = ts + cfg.steppedAwayGraceMs;
      return {
        allowAction: false,
        branch,
        phase: state.phase,
        steppedAwayUntil: state.steppedAwayUntil,
      };
    }
    if (branch === 'wake' || branch === 'curiosity_nudge') {
      return {
        allowAction: true,
        branch,
        phase: state.phase,
      };
    }
    return {
      allowAction: false,
      branch: 'silent',
      phase: state.phase,
    };
  }

  function evaluateExploreGate(signal = {}, now = nowFn()) {
    const ts = Number(now) || nowFn();
    const kind = String(signal?.kind || 'curiosity_nudge');
    syncDailyCounter(exploreState, ts);

    if (resolveQuiet(ts, cfg, getQuietWindow)) {
      return { allow: false, reason: 'quiet_hours', kind };
    }
    if (signal?.isBusy === true) {
      return { allow: false, reason: 'busy', kind };
    }
    if (resolveHasFreshUnread(signal)) {
      return { allow: false, reason: 'has_unread', kind };
    }
    if (exploreState.dailyCount >= cfg.exploreDailyCap) {
      return {
        allow: false,
        reason: 'explore_daily_cap_reached',
        kind,
        dailyCount: exploreState.dailyCount,
      };
    }
    if (exploreState.lastAnyExploreTs > 0 && ts - exploreState.lastAnyExploreTs < cfg.exploreCooldownMs) {
      return {
        allow: false,
        reason: 'explore_cooldown',
        kind,
        retryAfterMs: cfg.exploreCooldownMs - (ts - exploreState.lastAnyExploreTs),
      };
    }
    const kindCd = Number(cfg.exploreKindCooldownMs[kind] ?? cfg.exploreCooldownMs);
    const lastKindTs = Number(exploreState.lastExploreTsByKind[kind] || 0);
    if (lastKindTs > 0 && ts - lastKindTs < kindCd) {
      return {
        allow: false,
        reason: 'explore_kind_cooldown',
        kind,
        retryAfterMs: kindCd - (ts - lastKindTs),
      };
    }

    return {
      allow: true,
      reason: 'ok',
      kind,
      remainingDaily: Math.max(0, cfg.exploreDailyCap - exploreState.dailyCount),
    };
  }

  function recordExploreRun(kind = 'curiosity_nudge', ts = nowFn()) {
    const now = Number(ts) || nowFn();
    syncDailyCounter(exploreState, now);
    exploreState.dailyCount += 1;
    exploreState.lastAnyExploreTs = now;
    exploreState.lastExploreTsByKind[kind] = now;
    return {
      dailyCount: exploreState.dailyCount,
      lastAnyExploreTs: exploreState.lastAnyExploreTs,
    };
  }

  function clearRoomGrace(key) {
    const state = getOrCreateRoom(key);
    state.steppedAwayUntil = 0;
    return { phase: state.phase, steppedAwayUntil: state.steppedAwayUntil };
  }

  /**
   * W231-B2：与 awareness-scheduler.mjs 同步主脑 spark-feedback，避免双账冲突。
   * acted 解除陈旧宽限；no_action / dismissed 只记录元数据，不重复加计 unansweredSent。
   */
  function syncSparkFeedback(key, { themeKey = '', decision = 'no_action' } = {}, ts = nowFn()) {
    const now = Number(ts) || nowFn();
    const state = getOrCreateRoom(key);
    const dec = decision === 'acted' ? 'acted' : (decision === 'dismissed' ? 'dismissed' : 'no_action');
    if (dec === 'acted') {
      state.steppedAwayUntil = 0;
    }
    state.lastSparkFeedback = {
      at: now,
      themeKey: String(themeKey || '').trim(),
      decision: dec,
    };
    return { ...state.lastSparkFeedback, phase: state.phase };
  }

  function getRoomSnapshot(key) {
    const state = getOrCreateRoom(key);
    return {
      phase: state.phase,
      lastHumanTs: state.lastHumanTs,
      lastAiTs: state.lastAiTs,
      unansweredSent: state.unansweredSent,
      steppedAwayUntil: state.steppedAwayUntil,
      dailyDateKey: state.dailyDateKey,
      dailyCount: state.dailyCount,
      lastSparkFeedback: state.lastSparkFeedback ? { ...state.lastSparkFeedback } : null,
      recentTurns: state.recentTurns.slice(),
    };
  }

  return {
    config: cfg,
    noteHumanMessage,
    noteAiReply,
    evaluateSuddenSilence,
    applySemanticVerdict,
    canOwnerProactiveWake,
    recordOwnerProactiveWake,
    evaluateExploreGate,
    recordExploreRun,
    clearRoomGrace,
    syncSparkFeedback,
    getRoomSnapshot,
  };
}
