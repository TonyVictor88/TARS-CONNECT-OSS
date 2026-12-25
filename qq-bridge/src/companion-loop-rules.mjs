// SPDX-License-Identifier: MIT
// Companion loop guardrails (pure, zero-dependency, explicit DI):
//   1. Separate `windowAlive` (system availability) from `userWatching` (user intent)
//      so transient sleep/heartbeat blips never kill a session permanently.
//   2. Reserve-frame-before-wake (`先占座`): wake only with a reserved frame, release on failure.
//   3. Script-line interrupt & rewrite queue: pull upcoming lines due soon and hand them back
//      to the model instead of silently dropping queued speech after >3.5s.

/**
 * Derive companion loop lifecycle state without conflating sleep/heartbeat blips with user close.
 */
export function evaluateCompanionPresence({
  windowAlive = true,
  userExplicitlyClosed = false,
  heartbeatAgeMs = 0,
  heartbeatStaleMs = 15_000,
} = {}) {
  if (userExplicitlyClosed === true) {
    return { state: 'closed_by_user', shouldSpeak: false, shouldWake: false, terminal: true, reason: 'user_closed_window' };
  }
  if (!windowAlive) {
    return { state: 'paused_transient', shouldSpeak: false, shouldWake: false, terminal: false, reason: 'window_temporarily_unavailable' };
  }
  if (Number(heartbeatAgeMs) > heartbeatStaleMs) {
    return { state: 'paused_transient', shouldSpeak: false, shouldWake: false, terminal: false, reason: 'heartbeat_stale' };
  }
  return { state: 'active', shouldSpeak: true, shouldWake: true, terminal: false, reason: 'ok' };
}

/**
 * Script-line queue supporting natural interrupt + rewrite instead of silent drop.
 */
export function createCompanionScriptQueue({ rewriteWindowMs = 15_000, maxDropAgeMs = 3_500 } = {}) {
  const lines = []; // [{ id, text, dueAtMs, enqueuedAtMs }]
  let seq = 0;

  function enqueue(text, dueAtMs, nowMs = Date.now()) {
    const clean = String(text ?? '').trim();
    if (!clean) return null;
    const item = {
      id: `line-${++seq}`,
      text: clean,
      dueAtMs: Number.isFinite(Number(dueAtMs)) ? Number(dueAtMs) : nowMs,
      enqueuedAtMs: nowMs,
    };
    lines.push(item);
    lines.sort((a, b) => a.dueAtMs - b.dueAtMs);
    return item;
  }

  /**
   * Pull lines that are due right now. Lines older than maxDropAgeMs are returned in `expired`
   * so callers can audit or merge them explicitly rather than silently disappearing.
   */
  function popDue(nowMs = Date.now()) {
    const ready = [];
    const expired = [];
    const remain = [];
    for (const item of lines) {
      if (item.dueAtMs > nowMs) {
        remain.push(item);
      } else if (nowMs - item.dueAtMs > maxDropAgeMs) {
        expired.push(item);
      } else {
        ready.push(item);
      }
    }
    lines.length = 0;
    lines.push(...remain);
    return { ready, expired };
  }

  /**
   * When the user interrupts mid-playback, pull upcoming lines within `rewriteWindowMs`
   * and hand them back to the model so it can rewrite them around the user's remark.
   */
  function popPendingForRewrite(nowMs = Date.now(), windowMs = rewriteWindowMs) {
    const pulled = [];
    const kept = [];
    const horizon = nowMs + Math.max(1000, Number(windowMs) || rewriteWindowMs);
    for (const item of lines) {
      if (item.dueAtMs <= horizon) pulled.push(item);
      else kept.push(item);
    }
    lines.length = 0;
    lines.push(...kept);
    return pulled;
  }

  function clear() {
    const count = lines.length;
    lines.length = 0;
    return count;
  }

  return { enqueue, popDue, popPendingForRewrite, clear, size: () => lines.length };
}

/**
 * Hard rule: "wake = frame already reserved" (`先占座`).
 * Reserves a frame BEFORE calling `wakeFn`; if wake fails or is rejected, returns `released: true`
 * and invokes `onRelease(frame)` so the intake buffer can retain/recycle it cleanly.
 */
export async function reserveFrameAndWake({
  prefetchBuffer,
  screenId = 'screen',
  targetArgs = {},
  wakeFn,
  onRelease = null,
} = {}) {
  if (!prefetchBuffer || typeof prefetchBuffer.consumeOrCapture !== 'function') {
    return { ok: false, error: 'prefetch_buffer_missing', released: false };
  }
  const reserved = await prefetchBuffer.consumeOrCapture(screenId, targetArgs);
  if (!reserved?.ok) {
    return { ok: false, error: reserved?.error || 'frame_reserve_failed', released: false };
  }
  try {
    const wakeRes = await wakeFn(reserved);
    if (!wakeRes || wakeRes.ok === false) {
      if (typeof onRelease === 'function') onRelease(reserved);
      return { ok: false, error: wakeRes?.error || 'wake_rejected', released: true, frame: reserved };
    }
    return { ok: true, frame: reserved, wake: wakeRes, released: false };
  } catch (err) {
    if (typeof onRelease === 'function') onRelease(reserved);
    return { ok: false, error: String(err?.message ?? err), released: true, frame: reserved };
  }
}
