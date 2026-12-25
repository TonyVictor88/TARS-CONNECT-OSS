// SPDX-License-Identifier: MIT
// Independent per-screen visual cache + non-blocking async frame prefetch buffer.
// Zero global singletons, zero external deps, explicit dependency injection.
// Design notes (avoiding multi-screen composite misreads):
//   - Never stitch multiple monitors/windows into one composite image.
//   - Each screenId owns an isolated slot with SHA-256 change detection.
//   - Prefetch overlaps capture/encode into the prior step's wait window.

import crypto from 'node:crypto';

function hashBuffer(buf) {
  if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) return '';
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
}

/**
 * Per-screen isolated frame cache (no composite stitching across displays).
 */
export function createPerScreenFrameCache({
  maxScreens = 6,
  maxAgeMs = 10_000,
  now = () => Date.now(),
} = {}) {
  const cap = Math.max(1, Math.min(16, Math.floor(Number(maxScreens) || 6)));
  const ttl = Math.max(200, Math.min(120_000, Math.floor(Number(maxAgeMs) || 10_000)));
  const slots = new Map();

  function put(screenId, frame = {}) {
    const key = String(screenId || 'screen:default').trim() || 'screen:default';
    const buf = frame.buffer;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return { ok: false, screenId: key, reason: 'empty_buffer' };
    }
    const at = Number.isFinite(Number(frame.at)) ? Number(frame.at) : now();
    const hash = hashBuffer(buf);
    const prev = slots.get(key);
    const changed = !prev || prev.hash !== hash;
    const entry = {
      screenId: key,
      buffer: buf,
      hash,
      bytes: buf.length,
      mime: frame.mime || 'image/jpeg',
      width: frame.width ?? null,
      height: frame.height ?? null,
      targetLabel: String(frame.targetLabel || ''),
      capturedAt: at,
      changedAt: changed ? at : (prev?.changedAt ?? at),
      revision: (prev?.revision ?? 0) + (changed ? 1 : 0),
      unchangedCount: changed ? 0 : ((prev?.unchangedCount ?? 0) + 1),
    };
    if (!slots.has(key) && slots.size >= cap) {
      // Evict oldest captured screen slot.
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [k, v] of slots) {
        if (v.capturedAt < oldestAt) {
          oldestAt = v.capturedAt;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) slots.delete(oldestKey);
    }
    slots.set(key, entry);
    return {
      ok: true,
      screenId: key,
      changed,
      hash,
      revision: entry.revision,
      unchangedCount: entry.unchangedCount,
    };
  }

  function get(screenId, { allowStale = false, maxAgeOverrideMs = null } = {}) {
    const key = String(screenId || 'screen:default').trim() || 'screen:default';
    const entry = slots.get(key);
    if (!entry) return null;
    const ageMs = Math.max(0, now() - entry.capturedAt);
    const limit = maxAgeOverrideMs !== null ? Math.max(0, Number(maxAgeOverrideMs) || 0) : ttl;
    if (!allowStale && ageMs > limit) return null;
    return { ...entry, ageMs, stale: ageMs > limit };
  }

  function deltaSince(lastRevisions = {}) {
    const updates = [];
    const reused = [];
    for (const [key, entry] of slots) {
      const seenRev = Number(lastRevisions[key] ?? -1);
      if (entry.revision !== seenRev) {
        updates.push({ screenId: key, revision: entry.revision, hash: entry.hash, bytes: entry.bytes, capturedAt: entry.capturedAt });
      } else {
        reused.push({ screenId: key, revision: entry.revision, hash: entry.hash });
      }
    }
    return { updates, reused };
  }

  function snapshot() {
    const screens = [];
    for (const entry of slots.values()) {
      screens.push({
        screenId: entry.screenId,
        hash: entry.hash,
        bytes: entry.bytes,
        revision: entry.revision,
        unchangedCount: entry.unchangedCount,
        capturedAt: entry.capturedAt,
        changedAt: entry.changedAt,
        width: entry.width,
        height: entry.height,
        targetLabel: entry.targetLabel,
      });
    }
    return { maxScreens: cap, maxAgeMs: ttl, count: screens.length, screens };
  }

  return { put, get, deltaSince, snapshot };
}

/**
 * Non-blocking async frame prefetch buffer overlapping capture with action execution.
 */
export function createFramePrefetchBuffer({
  grabFrame,
  cache = createPerScreenFrameCache(),
  defaultMaxAgeMs = 1500,
  now = () => Date.now(),
} = {}) {
  const inflight = new Map();
  let prefetches = 0;
  let hits = 0;
  let misses = 0;
  let errors = 0;

  function trigger(screenId = 'screen:default', targetArgs = {}) {
    if (typeof grabFrame !== 'function') return null;
    const key = String(screenId || 'screen:default').trim() || 'screen:default';
    if (inflight.has(key)) return inflight.get(key);
    prefetches += 1;
    const job = (async () => {
      try {
        const shot = await grabFrame(targetArgs);
        if (!shot?.ok || !Buffer.isBuffer(shot.buffer) || shot.buffer.length === 0) {
          errors += 1;
          return { ok: false, error: shot?.error || 'no_buffer' };
        }
        const putRes = cache.put(key, {
          buffer: shot.buffer,
          mime: shot.mime || 'image/jpeg',
          width: shot.width ?? null,
          height: shot.height ?? null,
          targetLabel: shot.targetLabel || '',
          at: now(),
        });
        return {
          ok: true,
          screenId: key,
          buffer: shot.buffer,
          mime: shot.mime || 'image/jpeg',
          width: shot.width ?? null,
          height: shot.height ?? null,
          targetLabel: shot.targetLabel || '',
          changed: putRes.changed,
          revision: putRes.revision,
          hash: putRes.hash,
        };
      } catch (err) {
        errors += 1;
        return { ok: false, error: String(err?.message ?? err) };
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, job);
    return job;
  }

  async function consumeOrCapture(screenId = 'screen:default', targetArgs = {}, { maxAgeMs = defaultMaxAgeMs } = {}) {
    const key = String(screenId || 'screen:default').trim() || 'screen:default';
    if (inflight.has(key)) {
      const res = await inflight.get(key);
      if (res?.ok) {
        hits += 1;
        return { ...res, prefetched: true };
      }
    }
    const cached = cache.get(key, { maxAgeOverrideMs: maxAgeMs });
    if (cached) {
      hits += 1;
      return {
        ok: true,
        prefetched: true,
        screenId: key,
        buffer: cached.buffer,
        mime: cached.mime,
        width: cached.width,
        height: cached.height,
        targetLabel: cached.targetLabel,
        hash: cached.hash,
        revision: cached.revision,
        ageMs: cached.ageMs,
      };
    }
    misses += 1;
    const fresh = await trigger(key, targetArgs);
    if (!fresh) return { ok: false, error: 'grab_frame_unavailable', prefetched: false };
    return { ...fresh, prefetched: false };
  }

  function stats() {
    return {
      prefetches,
      hits,
      misses,
      errors,
      inflightCount: inflight.size,
      cache: cache.snapshot(),
    };
  }

  return { trigger, consumeOrCapture, cache, stats };
}
