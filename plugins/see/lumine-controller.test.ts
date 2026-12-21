import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLumineController,
  normalizeTakeoverMode,
  OWNER_PRIVATE_SCOPE,
  LUMINE_TRACE_SCHEMA,
  type DualGpuSnapshot,
} from './lumine-controller.ts';

function makeGpuSnapshot(gpu1FreeMiB: number, reclaim8085MiB = 6144, sharedMiB = 128): DualGpuSnapshot {
  const ts = Date.now();
  return {
    gpu0: {
      index: 0,
      name: 'RTX 3080 20GB',
      computeCapability: '8.6',
      totalMiB: 20480,
      freeMiB: 10240,
      usedMiB: 10240,
      sampledAtMs: ts,
    },
    gpu1: {
      index: 1,
      name: 'RTX 3080 20GB',
      computeCapability: '8.6',
      totalMiB: 20480,
      freeMiB: gpu1FreeMiB,
      usedMiB: 20480 - gpu1FreeMiB,
      wddmSharedUsedMiB: sharedMiB,
      residentServicePort: 8085,
      residentReclaimableMiB: reclaim8085MiB,
      sampledAtMs: ts,
    },
  };
}

test('normalizeTakeoverMode maps aliases cleanly', () => {
  assert.equal(normalizeTakeoverMode('watch_only'), 'watch_only');
  assert.equal(normalizeTakeoverMode('takeover'), 'takeover');
  assert.equal(normalizeTakeoverMode('confirm_sensitive'), 'confirm_sensitive');
  assert.equal(normalizeTakeoverMode('unknown', 'watch_only'), 'watch_only');
});

test('compute tier gating: TIER_A coexist, TIER_B pauses :8085, TIER_C fail-closed', async () => {
  let paused = 0;
  let resumed = 0;
  const ctrl = createLumineController({
    onResident8085Pause: () => { paused += 1; },
    onResident8085Resume: () => { resumed += 1; },
  });

  // TIER_C fail-closed blocks takeover
  ctrl.updateTelemetry(makeGpuSnapshot(2000, 1000));
  const denied = await ctrl.setMode('takeover');
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 409);
  assert.equal(ctrl.getStatus().compute.tier, 'TIER_C_FAIL_CLOSED');

  // TIER_B pauses :8085 on takeover and resumes on watch_only
  ctrl.updateTelemetry(makeGpuSnapshot(6000, 6144));
  assert.equal(ctrl.getStatus().compute.tier, 'TIER_B_GPU1_DEDICATED');
  const okB = await ctrl.setMode('takeover');
  assert.equal(okB.ok, true);
  assert.equal(paused, 1);
  assert.equal(ctrl.getStatus().compute.resident8085State, 'paused');

  await ctrl.setMode('watch_only');
  assert.equal(resumed, 1);
  assert.equal(ctrl.getStatus().compute.resident8085State, 'running');
});

test('whitelist locking pauses on focus loss and resumes when back', async () => {
  let pauseCount = 0;
  const ctrl = createLumineController({
    onPauseSidecar: () => { pauseCount += 1; },
  });
  ctrl.updateTelemetry(makeGpuSnapshot(14000));
  ctrl.updateWhitelist([{ title: 'Genshin Impact', exeName: 'YuanShen.exe' }], { title: 'Genshin Impact' });
  await ctrl.setMode('takeover');

  await ctrl.onActiveWindowChanged({ title: 'Chrome', exeName: 'chrome.exe' });
  assert.equal(ctrl.getStatus().pausedByFocusLoss, true);
  assert.equal(ctrl.getStatus().effectiveActive, false);
  assert.equal(pauseCount, 1);

  await ctrl.onActiveWindowChanged({ title: 'Genshin Impact', exeName: 'YuanShen.exe' });
  assert.equal(ctrl.getStatus().pausedByFocusLoss, false);
  assert.equal(ctrl.getStatus().effectiveActive, true);
});

test('confirm_sensitive intercepts sensitive actions and resolves on human confirmation', async () => {
  const ctrl = createLumineController();
  ctrl.updateTelemetry(makeGpuSnapshot(14000));
  await ctrl.setMode('confirm_sensitive');

  const r = await ctrl.ingestRawEvent({
    kind: 'raw_action',
    actionKey: 'click_pay',
    summary: '点击支付订单',
    sensitive: true,
  });
  assert.equal(r.accepted, false);
  assert.ok(r.pendingConfirmation);
  assert.equal(ctrl.getStatus().pendingConfirmations.length, 1);

  const resolved = ctrl.confirmPendingAction(r.pendingConfirmation.id, false);
  assert.equal(resolved.ok, true);
  assert.equal(ctrl.getStatus().pendingConfirmations.length, 0);
});

test('30Hz denoising & stuck_detected auto-handback + owner_private slice export', async () => {
  let estopReason = '';
  let publishedScopes: string[] = [];
  let fakeNow = 1000;
  const ctrl = createLumineController({
    now: () => fakeNow,
    denoiseWindowMs: 500,
    stuckThreshold: 3,
    onEmergencyStop: (r) => { estopReason = r; },
    onPublishVivianSlice: (slice) => { publishedScopes.push(slice.scope); },
  });
  ctrl.updateTelemetry(makeGpuSnapshot(14000));
  await ctrl.setMode('takeover');

  const e1 = await ctrl.ingestRawEvent({ kind: 'raw_action', actionKey: 'key_w', sceneHash: 'h1', progressDelta: 0 });
  assert.equal(e1.denoised, undefined);
  fakeNow += 50;
  const e2 = await ctrl.ingestRawEvent({ kind: 'raw_action', actionKey: 'key_w', sceneHash: 'h1', progressDelta: 0 });
  assert.equal(e2.denoised, true);
  fakeNow += 50;
  const e3 = await ctrl.ingestRawEvent({ kind: 'raw_action', actionKey: 'key_w', sceneHash: 'h1', progressDelta: 0 });
  assert.equal(e3.stuckTriggered, true);
  assert.equal(estopReason, 'stuck_detected');
  assert.equal(ctrl.getStatus().mode, 'watch_only');
  assert.equal(ctrl.getStatus().emergencyStopped, true);
  assert.deepEqual(publishedScopes, [OWNER_PRIVATE_SCOPE]);

  const slice = ctrl.drainVivianContextSlices(0);
  assert.ok(slice);
  assert.equal(slice.scope, OWNER_PRIVATE_SCOPE);
  assert.ok(slice.milestones.every((m) => m.schema === LUMINE_TRACE_SCHEMA));
});

test('SSE subscribe receives status and emergency_stop events', async () => {
  const events: string[] = [];
  const ctrl = createLumineController();
  const unsub = ctrl.subscribe((ev) => events.push(ev.type));
  await ctrl.emergencyStop('hotkey_estop');
  unsub();
  assert.ok(events.includes('emergency_stop'));
  assert.ok(events.includes('status'));
});
