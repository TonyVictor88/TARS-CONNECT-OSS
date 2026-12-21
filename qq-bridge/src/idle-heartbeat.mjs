// qq-bridge/src/idle-heartbeat.mjs（零外部依赖，纯 ESM）
// W211-A：系统空闲轻唤醒（Idle Heartbeat）核心纯逻辑 + 有状态调度器。
// 8 重防骚扰闸门、分钟级勿扰、区间随机抖动、指数退避、连续无回应停发、原子落盘。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { dayPhaseOf } from './low-power.mjs';
import { FACTUAL_WAKE_PREFACE_V2 } from './prompt-rules-v2.js';
import { normalizeOwnerId } from './core/session-aliases.mjs';

export const IDLE_HEARTBEAT_DEFAULTS = Object.freeze({
  enabled: true,
  ownerOnly: true,
  allowGroups: [],
  checkIntervalMs: 60_000,
  idleMinMinutes: 45,
  idleMaxMinutes: 120,
  minCooldownMinutes: 60,
  quietStart: '00:00',
  quietEnd: '08:30',
  dailyCap: 6,
  maxUnansweredSent: 2,
  unansweredBackoffMultiplier: 2,
  maxConsecutiveSilent: 3,
});

/** 解析 "HH:MM" 为当日分钟数 [0, 1439]；非法返回 fallback。 */
export function parseClockMinutes(hhmm, fallback) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm ?? '').trim());
  if (!m) return fallback;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 精确到分钟的夜间勿扰判定（支持跨午夜，起止相等视为不设勿扰）。 */
export function isQuietMinute(nowMs, quietStart = '00:00', quietEnd = '08:30') {
  const d = new Date(Number(nowMs));
  if (Number.isNaN(d.getTime())) return false;
  const start = parseClockMinutes(quietStart, 0);
  const end = parseClockMinutes(quietEnd, 510);
  if (start === end) return false;
  const cur = d.getHours() * 60 + d.getMinutes();
  return start < end ? (cur >= start && cur < end) : (cur >= start || cur < end);
}

/** 本地 YYYY-MM-DD 日期键，供日上限跨零点归零。 */
export function localDateKey(nowMs = Date.now()) {
  const d = new Date(Number(nowMs));
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function normalizeIdleHeartbeatConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clampInt = (v, min, max, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dflt;
  };
  const idleMin = clampInt(src.idleMinMinutes, 10, 720, IDLE_HEARTBEAT_DEFAULTS.idleMinMinutes);
  const idleMax = Math.max(idleMin, clampInt(src.idleMaxMinutes, idleMin, 1440, IDLE_HEARTBEAT_DEFAULTS.idleMaxMinutes));
  const allowGroups = Array.isArray(src.allowGroups)
    ? [...new Set(src.allowGroups.map((x) => String(x ?? '').trim()).filter((x) => /^group:\d+$/.test(x)))]
    : [];
  return {
    enabled: src.enabled !== false,
    ownerOnly: src.ownerOnly !== false,
    allowGroups,
    checkIntervalMs: clampInt(src.checkIntervalMs, 10_000, 600_000, IDLE_HEARTBEAT_DEFAULTS.checkIntervalMs),
    idleMinMinutes: idleMin,
    idleMaxMinutes: idleMax,
    minCooldownMinutes: clampInt(src.minCooldownMinutes, 10, 720, IDLE_HEARTBEAT_DEFAULTS.minCooldownMinutes),
    quietStart: parseClockMinutes(src.quietStart, -1) >= 0 ? String(src.quietStart).trim() : IDLE_HEARTBEAT_DEFAULTS.quietStart,
    quietEnd: parseClockMinutes(src.quietEnd, -1) >= 0 ? String(src.quietEnd).trim() : IDLE_HEARTBEAT_DEFAULTS.quietEnd,
    dailyCap: clampInt(src.dailyCap, 1, 24, IDLE_HEARTBEAT_DEFAULTS.dailyCap),
    maxUnansweredSent: clampInt(src.maxUnansweredSent, 1, 6, IDLE_HEARTBEAT_DEFAULTS.maxUnansweredSent),
    unansweredBackoffMultiplier: clampInt(src.unansweredBackoffMultiplier, 1, 4, IDLE_HEARTBEAT_DEFAULTS.unansweredBackoffMultiplier),
    maxConsecutiveSilent: clampInt(src.maxConsecutiveSilent, 1, 10, IDLE_HEARTBEAT_DEFAULTS.maxConsecutiveSilent),
  };
}

/**
 * 纯判定函数：给定配置、房间持久态与实时观测信号，决定此刻是否应触发一次空闲轻唤醒。
 * 返回 { allow: boolean, reason: string, idleMs?: number, effectiveCooldownMs?: number, targetIdleMs?: number }
 */
export function evaluateIdleHeartbeat({ config, roomState, signal, now, ownerQQ, passiveOnly }) {
  const cfg = normalizeIdleHeartbeatConfig(config);
  if (!cfg.enabled) return { allow: false, reason: 'disabled' };
  if (passiveOnly === true || config?.passiveOnly === true || signal?.passiveOnly === true) {
    return { allow: false, reason: 'bridge_passive_only' };
  }

  const key = String(signal?.key ?? '').trim();
  const ownerId = normalizeOwnerId(ownerQQ);
  const ownerKey = ownerId ? `private:${ownerId}` : '';
  const isOwnerPrivate = Boolean(ownerKey && key === ownerKey);
  const isAllowedGroup = !cfg.ownerOnly && cfg.allowGroups.includes(key);
  if (!isOwnerPrivate && !isAllowedGroup) return { allow: false, reason: 'scope_denied' };

  if (isQuietMinute(now, cfg.quietStart, cfg.quietEnd)) return { allow: false, reason: 'quiet_hours' };
  if (signal?.isBusy === true) return { allow: false, reason: 'busy' };
  const hasFreshUnread =
    typeof signal?.hasFreshUnread === 'boolean'
      ? signal.hasFreshUnread
      : (Number(signal?.unreadCount) || 0) > 0;
  if (hasFreshUnread) return { allow: false, reason: 'has_unread' };
  if (signal?.hasPendingScheduledWake === true) return { allow: false, reason: 'pending_scheduled_wake' };
  if (signal?.awarenessGear === 'sleep' && signal?.awarenessPolicy === 'manual') {
    return { allow: false, reason: 'manual_sleep_locked' };
  }

  const st = roomState || {};
  const unansweredSent = Math.max(0, Number(st.unansweredSentStreak) || 0);
  if (unansweredSent >= cfg.maxUnansweredSent) {
    return { allow: false, reason: 'unanswered_paused', unansweredSent };
  }

  const today = localDateKey(now);
  const dailyCount = st.dateKey === today ? Math.max(0, Number(st.dailyCount) || 0) : 0;
  if (dailyCount >= cfg.dailyCap) return { allow: false, reason: 'daily_cap', dailyCount };

  const baseCooldownMs = cfg.minCooldownMinutes * 60_000;
  const effectiveCooldownMs = Math.min(
    24 * 60 * 60_000,
    baseCooldownMs * Math.pow(cfg.unansweredBackoffMultiplier, unansweredSent),
  );
  const lastWakeAt = Math.max(0, Number(st.lastWakeAt) || 0);
  if (lastWakeAt > 0 && now - lastWakeAt < effectiveCooldownMs) {
    return { allow: false, reason: 'cooldown', effectiveCooldownMs };
  }

  const lastHumanAt = Math.max(0, Number(signal?.lastHumanAt) || 0);
  const lastAiSentAt = Math.max(0, Number(signal?.lastAiSentAt) || 0);
  const anchorAt = Math.max(lastHumanAt, lastAiSentAt, lastWakeAt);
  if (anchorAt <= 0) return { allow: false, reason: 'no_activity_anchor' };

  const idleMs = Math.max(0, now - anchorAt);
  const silentStreak = Math.max(0, Number(st.silentWakeStreak) || 0);
  const sampledTargetMs = Math.max(
    cfg.idleMinMinutes * 60_000,
    Math.min(cfg.idleMaxMinutes * 60_000, Number(st.nextIdleThresholdMs) || cfg.idleMinMinutes * 60_000),
  );
  const targetIdleMs = silentStreak >= cfg.maxConsecutiveSilent
    ? cfg.idleMaxMinutes * 60_000
    : sampledTargetMs;

  if (idleMs < targetIdleMs) return { allow: false, reason: 'not_idle_enough', idleMs, targetIdleMs };
  return { allow: true, reason: 'ok', idleMs, targetIdleMs, effectiveCooldownMs, dailyCount };
}

/** 组装发往主脑的客观空闲轻唤醒文本。 */
export function formatIdleHeartbeatPrompt({ key, now, idleMs, lastHumanAt, dailyCount, dailyCap, unansweredSentStreak, ownerPresence }) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const phase = dayPhaseOf(now);
  const idleMin = Math.max(1, Math.round(idleMs / 60_000));
  const humanMin = lastHumanAt > 0 ? Math.max(1, Math.round((now - lastHumanAt) / 60_000)) : idleMin;
  const lines = [
    FACTUAL_WAKE_PREFACE_V2,
    `事件：空闲轻唤醒（idle_heartbeat）｜时间：${clock}（${phase}）`,
    `会话：${key}｜距上次互动：约 ${idleMin} 分钟（对方最后发言约 ${humanMin} 分钟前；本轮无新消息）`,
    `状态：今日已轻唤醒 ${dailyCount}/${dailyCap} 次，上次主动开口后对方未回复 ${unansweredSentStreak} 次。`,
  ];
  if (ownerPresence?.lastScope === 'group' && ownerPresence?.lastAt > 0 && now - ownerPresence.lastAt < 30 * 60_000) {
    const minAgo = Math.max(1, Math.round((now - ownerPresence.lastAt) / 60_000));
    lines.push(`背景：主人约 ${minAgo} 分钟前在群聊活跃过（私聊安静不代表他不在）。`);
  }
  lines.push('提示：只是安静了一会儿顺手抬头看一眼——想自然搭句话（聊近况/分享念头/随口吐槽）就直接发 1–2 句；觉得没必要打扰或暂时没话说，直接 qq_finish_turn(decision="no_action") 收尾即可，不要复述本提示。');
  return lines.join('\n');
}

/**
 * 有状态调度器（含原子落盘、抖动采样、记账与回执更新）。
 * 依赖注入：getConfig, getOwnerQQ, readRoomSignal, triggerWake, stateFile, now, random, log, setInterval, clearInterval。
 * 暴露：start(), stop(), tickOnce(), noteHumanMessage(key, ts), noteAiSent(key, ts),
 *       noteTurnFinished(key, decision, ts), getStatus()。
 */
export function createIdleHeartbeatScheduler(deps = {}) {
  const getConfig = typeof deps.getConfig === 'function' ? deps.getConfig : () => ({});
  const getOwnerQQ = typeof deps.getOwnerQQ === 'function' ? deps.getOwnerQQ : () => '';
  const readRoomSignal = typeof deps.readRoomSignal === 'function' ? deps.readRoomSignal : () => ({});
  const triggerWake = typeof deps.triggerWake === 'function' ? deps.triggerWake : () => true;
  const stateFile = deps.stateFile || null;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const random = typeof deps.random === 'function' ? deps.random : Math.random;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const setIntervalFn = typeof deps.setInterval === 'function' ? deps.setInterval : setInterval;
  const clearIntervalFn = typeof deps.clearInterval === 'function' ? deps.clearInterval : clearInterval;
  const isPassiveOnly = () => {
    if (typeof deps.isPassiveOnly === 'function') {
      try { return deps.isPassiveOnly() === true; } catch { return false; }
    }
    return deps.passiveOnly === true || getConfig()?.passiveOnly === true;
  };

  let timer = null;
  const rooms = new Map();
  loadState();

  function emptyRoomState() {
    return {
      dateKey: localDateKey(now()),
      dailyCount: 0,
      unansweredSentStreak: 0,
      silentWakeStreak: 0,
      lastWakeAt: 0,
      lastHumanAt: 0,
      lastAiSentAt: 0,
      nextIdleThresholdMs: 0,
    };
  }

  function loadState() {
    if (!stateFile) return;
    try {
      if (!fs.existsSync(stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const src = raw && raw.rooms && typeof raw.rooms === 'object' ? raw.rooms : {};
      for (const [key, st] of Object.entries(src)) {
        if (st && typeof st === 'object') rooms.set(key, { ...emptyRoomState(), ...st });
      }
    } catch (error) {
      log('[idle-heartbeat] state load failed', error?.message || error);
    }
  }

  function persist() {
    if (!stateFile) return;
    try {
      const dir = path.dirname(stateFile);
      fs.mkdirSync(dir, { recursive: true });
      const payload = { version: 1, rooms: Object.fromEntries(rooms) };
      const tmp = `${stateFile}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, stateFile);
    } catch (error) {
      log('[idle-heartbeat] state persist failed', error?.message || error);
    }
  }

  function getRoom(key) {
    let st = rooms.get(key);
    if (!st) {
      st = emptyRoomState();
      rooms.set(key, st);
    }
    const today = localDateKey(now());
    if (st.dateKey !== today) {
      st.dateKey = today;
      st.dailyCount = 0;
    }
    return st;
  }

  /** 本周期随机采样：在 [idleMin, idleMax] 区间按 random() 取一次阈值并回写。 */
  function sampleThreshold(cfg, st) {
    const minMs = cfg.idleMinMinutes * 60_000;
    const maxMs = cfg.idleMaxMinutes * 60_000;
    const r = Math.min(1, Math.max(0, Number(random()) || 0));
    st.nextIdleThresholdMs = Math.round(minMs + r * (maxMs - minMs));
  }

  function tickOnce(key) {
    if (isPassiveOnly()) return { allow: false, reason: 'bridge_passive_only' };
    const cfg = normalizeIdleHeartbeatConfig(getConfig());
    if (!cfg.enabled) return { allow: false, reason: 'disabled' };

    const ownerId = normalizeOwnerId(getOwnerQQ());
    const ownerKey = ownerId ? `private:${ownerId}` : '';
    const roomKey = String(key || ownerKey || '').trim();
    if (!roomKey) return { allow: false, reason: 'scope_denied' };

    const st = getRoom(roomKey);
    sampleThreshold(cfg, st);
    const signal = readRoomSignal(roomKey) || {};
    const result = evaluateIdleHeartbeat({ config: cfg, roomState: st, signal, now: now(), ownerQQ: getOwnerQQ() });

    if (result.allow) {
      const fired = triggerWake(roomKey, {
        reason: result.reason,
        idleMs: result.idleMs,
        targetIdleMs: result.targetIdleMs,
        dailyCount: st.dailyCount,
      });
      if (fired !== false) {
        st.dailyCount += 1;
        st.lastWakeAt = now();
        st.dateKey = localDateKey(now());
        persist();
        return { allow: true, reason: 'ok', idleMs: result.idleMs, targetIdleMs: result.targetIdleMs, dailyCount: st.dailyCount };
      }
      log('[idle-heartbeat] triggerWake declined', roomKey);
    } else {
      log('[idle-heartbeat] skip', roomKey, result.reason);
    }
    persist();
    return result;
  }

  /** 人类来信：清零未回/静默连续计数，刷新最后人类时间并重采样下次阈值。 */
  function noteHumanMessage(key, ts) {
    const st = getRoom(String(key || '').trim());
    st.unansweredSentStreak = 0;
    st.silentWakeStreak = 0;
    st.lastHumanAt = Number(ts ?? now());
    sampleThreshold(normalizeIdleHeartbeatConfig(getConfig()), st);
    persist();
  }

  /** 出站发送：未回计数 +1，记录最后出站时间。 */
  function noteAiSent(key, ts) {
    const st = getRoom(String(key || '').trim());
    st.unansweredSentStreak += 1;
    st.lastAiSentAt = Number(ts ?? now());
    persist();
  }

  /** 收尾回执：no_action 静默连续 +1；acted 清零。 */
  function noteTurnFinished(key, decision) {
    const st = getRoom(String(key || '').trim());
    if (decision === 'no_action') st.silentWakeStreak += 1;
    else if (decision === 'acted') st.silentWakeStreak = 0;
    persist();
  }

  function start() {
    if (timer) return;
    if (isPassiveOnly()) {
      log('[idle-heartbeat] passiveOnly enabled; proactive timer frozen (delegated to DSH :3220)');
      return;
    }
    const cfg = normalizeIdleHeartbeatConfig(getConfig());
    timer = setIntervalFn(() => {
      try {
        tickOnce();
      } catch (error) {
        log('[idle-heartbeat] tick error', error?.message || error);
      }
    }, cfg.checkIntervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    log('[idle-heartbeat] started');
  }

  function stop() {
    if (timer) {
      try { clearIntervalFn(timer); } catch { /* noop */ }
      timer = null;
    }
  }

  function getStatus() {
    return {
      enabled: normalizeIdleHeartbeatConfig(getConfig()).enabled,
      passiveOnly: isPassiveOnly(),
      ownerQQ: normalizeOwnerId(getOwnerQQ()),
      rooms: Object.fromEntries(rooms),
      running: timer !== null,
    };
  }

  return { start, stop, tickOnce, noteHumanMessage, noteAiSent, noteTurnFinished, getStatus };
}
