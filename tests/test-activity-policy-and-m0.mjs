import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeUnansweredBackoffMin,
  createDefaultActivityPolicy,
  evaluateGpuContention,
  isInsideQuietWindow,
  resolveEffectiveHeat,
} from '../server/core/activity-policy.ts';
import { ActivityPolicyCorruptError, loadActivityPolicy, saveActivityPolicyAtomic } from '../server/routes/activity-policy-api.ts';
import { normalizeAwarenessState, proxyAwarenessGear } from '../server/data/local/low-power.ts';
import { createLowPowerCore } from '../qq-bridge/src/low-power.mjs';

test('M0-1: cross-room unread on unrelated group does NOT block owner private L0 gate', async () => {
  const calls = [];
  const now = new Date(2026, 5, 1, 14, 0).getTime(); // 14:00 daytime
  const core = createLowPowerCore({
    passiveOnly: false,
    now: () => now,
    setTimeout: () => 0,
    clearTimeout() {},
    getContinuityCapsule: async () => ({ recentTurns: [] }),
    config: { mode: 'vrr', baseURL: 'http://127.0.0.1:8080/v1', model: 'LMC CHAT' },
    readSignals: () => ({
      unreadTotal: 50, // Huge backlog in another muted group
      keys: [
        { key: 'private:999', unread: 0, lastMessageAt: now - 300_000, isOwnerChat: true, proactiveAllowed: true },
        { key: 'group:888', unread: 50, lastMessageAt: now - 3_600_000, isGroup: true, proactiveAllowed: false },
      ],
    }),
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'LMC CHAT' }] });
      return Response.json({ choices: [{ message: { content: JSON.stringify({ branch: 'silent', saw: 'ok', feeling: 'calm', note: 'n', shouldThink: false }) } }] });
    },
  });
  const res = await core.triggerNow();
  assert.equal(res.skippedByL0, undefined, 'unrelated group unread must not trigger has_unread on owner private');
  assert.ok(calls.some((u) => u.endsWith('/chat/completions')), 'local focus evaluation should proceed');
});

test('M0-2: bridge passiveOnly status clears fake nextTickAt and marks heartbeat passiveOnly', () => {
  const core = createLowPowerCore({
    passiveOnly: true,
    setTimeout: () => 0,
    clearTimeout() {},
    config: { mode: 'vrr', baseURL: 'http://127.0.0.1:8080/v1', model: 'LMC CHAT' },
    readSignals: () => ({}),
  });
  const st = core.getStatus();
  assert.equal(st.passiveOnly, true);
  assert.equal(st.heartbeat.passiveOnly, true);
  assert.equal(st.pipeline.passiveOnly, true);
  assert.equal(st.pipeline.schedule.nextTickAt, null);
});

test('M0-3: strictDshAuthoritative prevents split-brain fallback write to bridge when DSH fails', async () => {
  let bridgeCalled = false;
  const out = await proxyAwarenessGear(
    { gear: 'sleep', gearPolicy: 'manual' },
    {
      strictDshAuthoritative: true,
      postVivian: async () => { throw new Error('dsh_down'); },
      postBridge: async () => { bridgeCalled = true; return { ok: true }; },
    },
  );
  assert.equal(out.ok, false);
  assert.match(out.error, /dsh_authoritative_write_failed/);
  assert.equal(bridgeCalled, false, 'must NOT fall back to writing bridge in strict DSH mode');
});

test('activity-policy: cloud auto-fallback freezes paid calls; manual cloud caps at normal with explicit auth', () => {
  const daytime = new Date(2026, 5, 1, 14, 0).getTime();
  const pol = createDefaultActivityPolicy(daytime);
  pol.localDefault = 'active';
  pol.cloudDefault = 'active';

  const autoFallback = resolveEffectiveHeat({
    policy: pol, profile: 'cloud_auto_fallback', scopeKind: 'owner_private', nowMs: daytime, dshAwake: true, schedulerConfirmed: true,
  });
  assert.equal(autoFallback.blocked, true);
  assert.equal(autoFallback.paidCallsAllowed, false);
  assert.equal(autoFallback.reasonCode, 'no_cloud_budget');

  const cloudUnauth = resolveEffectiveHeat({
    policy: pol, profile: 'cloud_manual', scopeKind: 'owner_private', nowMs: daytime, dshAwake: true, schedulerConfirmed: true,
  });
  assert.equal(cloudUnauth.blocked, true);
  assert.equal(cloudUnauth.paidCallsAllowed, false);

  pol.cloudBudgetAuthorized = true;
  const cloudAuth = resolveEffectiveHeat({
    policy: pol, profile: 'cloud_manual', scopeKind: 'owner_private', nowMs: daytime, dshAwake: true, schedulerConfirmed: true,
  });
  assert.equal(cloudAuth.blocked, false);
  assert.equal(cloudAuth.effectiveLevel, 'normal', 'manual cloud must cap at normal');
  assert.equal(cloudAuth.spec.joinPct, 10);
  assert.equal(cloudAuth.spec.hourCap, 1);
  assert.equal(cloudAuth.paidCallsAllowed, true);
});

test('activity-policy: groups require 3 locks, forbid cold-start idle, and cap join at 8%', () => {
  const daytime = new Date(2026, 5, 1, 14, 0).getTime();
  const pol = createDefaultActivityPolicy(daytime);
  pol.localDefault = 'realtime';

  // Missing globalGroupsEnabled + groupConsent
  const g0 = resolveEffectiveHeat({
    policy: pol, profile: 'local_split', scopeKind: 'group_public', scopeKey: 'group:123', allowlisted: true, nowMs: daytime, dshAwake: true, schedulerConfirmed: true,
  });
  assert.equal(g0.blocked, true);
  assert.equal(g0.reasonCode, 'group_off');

  // All 3 locks enabled on free local_split -> lively group proactive glances enabled (join 55%, idle 25%, hourCap 4)
  pol.globalGroupsEnabled = true;
  pol.groupConsent['group:123'] = true;
  const g1 = resolveEffectiveHeat({
    policy: pol, profile: 'local_split', scopeKind: 'group_public', scopeKey: 'group:123', allowlisted: true, nowMs: daytime, dshAwake: true, schedulerConfirmed: true,
  });
  assert.equal(g1.blocked, false);
  assert.equal(g1.effectiveLevel, 'realtime');
  assert.equal(g1.spec.joinPct, 55);
  assert.equal(g1.spec.idlePct, 25);
  assert.equal(g1.spec.hourCap, 4);

  // Paid cloud manual stays strictly capped even with all 3 locks enabled
  pol.cloudDefault = 'normal';
  pol.cloudBudgetAuthorized = true;
  const gCloud = resolveEffectiveHeat({
    policy: pol, profile: 'cloud_manual', scopeKind: 'group_public', scopeKey: 'group:123', allowlisted: true, nowMs: daytime, dshAwake: true, schedulerConfirmed: true,
  });
  assert.equal(gCloud.blocked, false);
  assert.equal(gCloud.spec.idlePct, 0);
  assert.equal(gCloud.spec.hourCap, 1);
});

test('activity-policy: GPU contention downgrades 1 tier, unanswered backs off cleanly, quiet hours wrap midnight', () => {
  const daytime = new Date(2026, 5, 1, 14, 0).getTime();
  const pol = createDefaultActivityPolicy(daytime);
  pol.localDefault = 'active';

  const gpu = resolveEffectiveHeat({
    policy: pol, profile: 'local_split', scopeKind: 'owner_private', nowMs: daytime, gpuBusy: true, dshAwake: true, schedulerConfirmed: true,
  });
  assert.equal(gpu.effectiveLevel, 'normal');
  assert.equal(gpu.reasonCode, 'gpu_busy');

  const stopAfter2 = resolveEffectiveHeat({
    policy: pol, profile: 'local_split', scopeKind: 'owner_private', nowMs: daytime, unansweredCount: 2, dshAwake: true, schedulerConfirmed: true,
  });
  assert.equal(stopAfter2.blocked, true);
  assert.equal(stopAfter2.reasonCode, 'unanswered');

  assert.equal(computeUnansweredBackoffMin(15, 0), 15);
  assert.equal(computeUnansweredBackoffMin(15, 1), 30);
  assert.equal(computeUnansweredBackoffMin(15, 2), 60);
  assert.equal(computeUnansweredBackoffMin(15, 5), 60);

  assert.equal(isInsideQuietWindow(new Date(2026, 5, 1, 23, 30).getTime(), '23:00', '08:00'), true);
  assert.equal(isInsideQuietWindow(new Date(2026, 5, 1, 7, 59).getTime(), '23:00', '08:00'), true);
  assert.equal(isInsideQuietWindow(new Date(2026, 5, 1, 8, 0).getTime(), '23:00', '08:00'), false);
});

test('activity-policy: atomic persist + reload preserves revisions and overrides without leaking', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-actpol-'));
  try {
    const file = path.join(dir, 'activity-policy.json');
    const st = createDefaultActivityPolicy(1000);
    st.revision = 4;
    st.overrides.local.owner_private = { level: 'active', expiresAt: null };
    saveActivityPolicyAtomic(st, file);
    const loaded = loadActivityPolicy(file);
    assert.equal(loaded.revision, 4);
    assert.equal(loaded.overrides.local.owner_private.level, 'active');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gpu-contention: detects TTS running and VRAM pressure cleanly without polling', () => {
  assert.deepEqual(evaluateGpuContention({ cards: [] }), {
    gpuBusy: false, reasons: [], freeMiB: null, usedRatio: null, ttsRunning: false, targetGpuIndex: null,
  });

  const healthy = evaluateGpuContention({
    cards: [{ total: 24576, used: 12000, free: 12576 }],
    ttsRunning: false,
  });
  assert.equal(healthy.gpuBusy, false);
  assert.equal(healthy.freeMiB, 12576);

  const ttsBusy = evaluateGpuContention({
    cards: [{ total: 24576, used: 12000, free: 12576 }],
    ttsRunning: true,
  });
  assert.equal(ttsBusy.gpuBusy, true);
  assert.deepEqual(ttsBusy.reasons, ['tts_running']);

  const ttsIdleOnly = evaluateGpuContention({
    cards: [{ total: 24576, used: 12000, free: 12576 }],
    ttsRunning: true,
    ttsBusy: false,
  });
  assert.equal(ttsIdleOnly.gpuBusy, false, 'explicit ttsBusy=false must not downgrade idle listening service');

  const multiGpuUntargeted = evaluateGpuContention({
    cards: [
      { index: 0, total: 20480, used: 19900, free: 580 },
      { index: 1, total: 20480, used: 9000, free: 11480 },
    ],
    ttsRunning: false,
  });
  assert.equal(multiGpuUntargeted.gpuBusy, false, 'multi-GPU rig with headroom on another card must not false-trigger gpu_busy');
  assert.equal(multiGpuUntargeted.freeMiB, 11480);

  const multiGpuTargeted = evaluateGpuContention({
    cards: [
      { index: 0, total: 20480, used: 19900, free: 580 },
      { index: 1, total: 20480, used: 9000, free: 11480 },
    ],
    ttsRunning: false,
    targetGpuIndex: 0,
  });
  assert.equal(multiGpuTargeted.gpuBusy, true);
  assert.equal(multiGpuTargeted.freeMiB, 580);
  assert.equal(multiGpuTargeted.targetGpuIndex, 0);

  const vramLow = evaluateGpuContention({
    cards: [{ total: 16384, used: 15000, free: 1384 }],
    ttsRunning: false,
  });
  assert.equal(vramLow.gpuBusy, true);
  assert.deepEqual(vramLow.reasons, ['vram_pressure']);

  const both = evaluateGpuContention({
    cards: [{ total: 16384, used: 14900, free: 1484 }],
    ttsRunning: true,
  });
  assert.equal(both.gpuBusy, true);
  assert.deepEqual(both.reasons, ['tts_running', 'vram_pressure']);
});

test('GPT-v046-fixes: boost expiration (#02), business reject (#03), explicit false (#04), corrupt freeze (#06), positive whitelist (#07)', async () => {
  const t0 = new Date(2026, 5, 1, 14, 0).getTime();
  // #02: global & room 30-min boost preserves base gear after expiry
  const pol = createDefaultActivityPolicy(t0);
  pol.localDefault = 'normal';
  pol.localBoost = { level: 'realtime', expiresAt: t0 + 30 * 60 * 1000 };
  const activeNow = resolveEffectiveHeat({ policy: pol, profile: 'local_split', scopeKind: 'global', nowMs: t0 + 29 * 60 * 1000, dshAwake: true, schedulerConfirmed: true });
  assert.equal(activeNow.effectiveLevel, 'realtime');
  const expired = resolveEffectiveHeat({ policy: pol, profile: 'local_split', scopeKind: 'global', nowMs: t0 + 31 * 60 * 1000, dshAwake: true, schedulerConfirmed: true });
  assert.equal(expired.effectiveLevel, 'normal');

  pol.overrides.local.owner_private = { level: 'active', expiresAt: null, boost: { level: 'realtime', expiresAt: t0 + 30 * 60 * 1000 } };
  const ovExpired = resolveEffectiveHeat({ policy: pol, profile: 'local_split', scopeKind: 'owner_private', scopeKey: 'owner_private', nowMs: t0 + 31 * 60 * 1000, dshAwake: true, schedulerConfirmed: true });
  assert.equal(ovExpired.effectiveLevel, 'active', 'override boost expiry must restore preserved base active, not global default');

  // #03: HTTP 2xx { ok: false } rejected without fallback to bridge
  let bridgeHit = false;
  const rej = await proxyAwarenessGear(
    { gear: 'active' },
    {
      postVivian: async () => ({ ok: false, error: 'fixture_rejected' }),
      postBridge: async () => { bridgeHit = true; return { ok: true }; },
    },
  );
  assert.equal(rej.ok, false);
  assert.match(rej.error, /vivian_rejected:fixture_rejected/);
  assert.equal(bridgeHit, false);

  // #04: explicit schedulerConfirmed=false overrides schedulerOwner='dsh-superagent'
  const aw = normalizeAwarenessState({ gear: 'awake', schedulerOwner: 'dsh-superagent', schedulerConfirmed: false });
  assert.equal(aw.schedulerConfirmed, false);

  // #06: corrupt policy file throws instead of silently resetting pause/revision
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-corrupt-'));
  try {
    const file = path.join(dir, 'activity-policy.json');
    fs.writeFileSync(file, '{"revision":8,"pauseUntil":999', 'utf8');
    assert.throws(() => loadActivityPolicy(file), ActivityPolicyCorruptError);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"revision":8,"pauseUntil":999', 'original corrupt file must stay untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // #07: unknown allowlisted status stays blocked for group_public
  pol.globalGroupsEnabled = true;
  pol.groupConsent['group:123'] = true;
  const gUnknown = resolveEffectiveHeat({
    policy: pol, profile: 'local_split', scopeKind: 'group_public', scopeKey: 'group:123', nowMs: t0, dshAwake: true, schedulerConfirmed: true,
  });
  assert.equal(gUnknown.blocked, true);
  assert.equal(gUnknown.reasonCode, 'group_off');
});
