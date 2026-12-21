import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_WDDM_RESERVE_MIB,
  GpuComputeArbiter,
  LUMINE2_QUANT_PROFILES,
  createBaselineDual3080Snapshot,
  evaluateLaunchDecision,
  evaluateWddmVramHealth,
  parseNvidiaSmiCsv,
} from './data/local/gpu-compute-arbiter.ts';

import {
  LUMINE_TRACE_SCHEMA,
  LumineTraceAggregator,
  MEOW_MEMORY_EPISODE_SCHEMA,
  OWNER_PRIVATE_SCOPE,
  assertOwnerPrivateScope,
} from './data/local/lumine-trace-aggregator.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('Node 24 strip-only TS syntax gate passes for both modules', () => {
  const tsFiles = [
    path.join(__dirname, 'data/local/gpu-compute-arbiter.ts'),
    path.join(__dirname, 'data/local/lumine-trace-aggregator.ts'),
  ];

  const forbiddenPatterns = [
    { label: 'enum declaration', regex: /\b(?:const\s+)?enum\s+\w+/ },
    { label: 'namespace declaration', regex: /\bnamespace\s+\w+/ },
    {
      label: 'constructor parameter property',
      regex: /constructor\s*\([^)]*\b(?:public|private|protected|readonly)\s+\w+/,
    },
    { label: 'legacy import = require', regex: /\bimport\s+\w+\s*=\s*require\s*\(/ },
    { label: 'ambient declare', regex: /^\s*declare\s+/m },
  ];

  for (const filePath of tsFiles) {
    const src = fs.readFileSync(filePath, 'utf8');
    for (const rule of forbiddenPatterns) {
      assert.equal(
        rule.regex.test(src),
        false,
        `${path.basename(filePath)} must not use non-erasable TS syntax: ${rule.label}`,
      );
    }
  }
});

test('WDDM VRAM health & nvidia-smi CSV parser match dual RTX 3080 20GB baseline', () => {
  const now = 1797100000000;
  const csv = [
    '0, NVIDIA GeForce RTX 3080 20GB, 8.6, 20480, 18995, 1485',
    '1, NVIDIA GeForce RTX 3080 20GB, 8.6, 20480, 9407, 11073',
  ].join('\n');
  const parsed = parseNvidiaSmiCsv(csv, now);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].freeMiB, 1485);
  assert.equal(parsed[1].freeMiB, 11073);

  const baseline = createBaselineDual3080Snapshot(now);
  const health = evaluateWddmVramHealth(baseline, { nowMs: now });
  assert.equal(health.valid, true);
  assert.equal(health.report.gpu0Protected, true);
  assert.equal(health.report.effectiveFreeCoexistMiB, 11073 - DEFAULT_WDDM_RESERVE_MIB);
  assert.equal(health.report.effectiveFreeDedicatedMiB, 11073 + 6400 - DEFAULT_WDDM_RESERVE_MIB);

  assert.deepEqual(LUMINE2_QUANT_PROFILES.q4_k_m.system1LatencyMs, [230, 390]);
  assert.deepEqual(LUMINE2_QUANT_PROFILES.q4_k_m.system2LatencyMs, [635, 1210]);
});

test('Three-tier compute arbitration and Fail-Closed gates behave deterministically', () => {
  const now = 1797100000000;
  const baseline = createBaselineDual3080Snapshot(now);

  // Tier A: lightweight game (1200 MiB) + q4_k_m (7800 MiB) = 9000 MiB <= 9537 MiB coexist headroom
  const tierA = evaluateLaunchDecision({
    telemetry: baseline,
    quantProfile: 'q4_k_m',
    gameHeadroomMiB: 1200,
    nowMs: now,
  });
  assert.equal(tierA.allowed, true);
  assert.equal(tierA.tier, 'TIER_A_COEXIST');
  assert.equal(tierA.requiresPause8085, false);

  // Tier B: 3D game (4500 MiB) + w4a16_awq (8400 MiB) = 12900 MiB > 9537 MiB, <= 15937 MiB dedicated
  const tierB = evaluateLaunchDecision({
    telemetry: baseline,
    quantProfile: 'w4a16_awq',
    gameHeadroomMiB: 4500,
    nowMs: now,
  });
  assert.equal(tierB.allowed, true);
  assert.equal(tierB.tier, 'TIER_B_GPU1_DEDICATED');
  assert.equal(tierB.requiresPause8085, true);

  // Tier C Fail-Closed: heavy game (9500 MiB) + w4a16_awq (8400 MiB) = 17900 MiB > 15937 MiB
  const tierC = evaluateLaunchDecision({
    telemetry: baseline,
    quantProfile: 'w4a16_awq',
    gameHeadroomMiB: 9500,
    nowMs: now,
  });
  assert.equal(tierC.allowed, false);
  assert.equal(tierC.tier, 'TIER_C_FAIL_CLOSED');
  assert.equal(tierC.reasonCode, 'INSUFFICIENT_VRAM_FAIL_CLOSED');
  assert.ok(tierC.deficitMiB > 0);

  // Fail-Closed: FP8 on sm_86 rejected
  const fp8 = evaluateLaunchDecision({
    telemetry: baseline,
    quantProfile: 'fp8',
    gameHeadroomMiB: 1000,
    nowMs: now,
  });
  assert.equal(fp8.allowed, false);
  assert.equal(fp8.reasonCode, 'UNSUPPORTED_FP8_ON_SM86');

  // Fail-Closed: GPU 0 strictly protected
  const gpu0 = evaluateLaunchDecision({
    telemetry: baseline,
    quantProfile: 'q4_k_m',
    gameHeadroomMiB: 500,
    targetGpuIndex: 0,
    nowMs: now,
  });
  assert.equal(gpu0.allowed, false);
  assert.equal(gpu0.reasonCode, 'GPU0_PROTECTED_FAIL_CLOSED');

  // Fail-Closed: stale/missing telemetry rejected
  const stale = evaluateLaunchDecision({
    telemetry: baseline,
    quantProfile: 'q4_k_m',
    gameHeadroomMiB: 500,
    nowMs: now + 60_000,
  });
  assert.equal(stale.allowed, false);
  assert.equal(stale.reasonCode, 'INVALID_TELEMETRY_FAIL_CLOSED');
});

test('GPU 1 lease state machine handles Tier B pause/resume, heartbeat, TTL reclaim, and degraded recovery', async () => {
  let clock = 1797100000000;
  const events = [];
  let failPause = false;
  let failResume = false;

  const arbiter = new GpuComputeArbiter({
    leaseTtlMs: 60_000,
    heartbeatTimeoutMs: 15_000,
    now: () => clock,
    residentController: {
      pauseResident: ({ leaseId }) => {
        if (failPause) throw new Error('LMC :8085 pause timeout');
        events.push(`pause:${leaseId}`);
      },
      resumeResident: ({ leaseId }) => {
        if (failResume) throw new Error('LMC :8085 resume failed');
        events.push(`resume:${leaseId}`);
      },
    },
  });

  // Pause failure rolls back cleanly to IDLE
  failPause = true;
  const failedAcq = await arbiter.acquireLease({
    sessionId: 'sess-fail',
    telemetry: createBaselineDual3080Snapshot(clock),
    quantProfile: 'w4a16_awq',
    gameHeadroomMiB: 4500,
  });
  assert.equal(failedAcq.ok, false);
  assert.equal(failedAcq.reasonCode, 'RESIDENT_PAUSE_FAILED');
  assert.equal(arbiter.getSnapshot().state, 'IDLE');
  failPause = false;

  // Successful Tier B lease
  const acq = await arbiter.acquireLease({
    sessionId: 'sess-1',
    leaseId: 'lease-1',
    telemetry: createBaselineDual3080Snapshot(clock),
    quantProfile: 'w4a16_awq',
    gameHeadroomMiB: 4500,
  });
  assert.equal(acq.ok, true);
  assert.equal(acq.state, 'LEASED');
  assert.equal(acq.lease.resident8085Paused, true);
  assert.deepEqual(events, ['pause:lease-1']);

  // Second concurrent lease rejected
  const busy = await arbiter.acquireLease({
    sessionId: 'sess-2',
    telemetry: createBaselineDual3080Snapshot(clock),
    quantProfile: 'q4_k_m',
    gameHeadroomMiB: 1000,
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.reasonCode, 'ARBITER_BUSY');

  // Heartbeat extends lease
  clock += 10_000;
  const hb = arbiter.heartbeat('lease-1', clock);
  assert.equal(hb.ok, true);
  assert.equal(hb.lease.expiresAtMs, clock + 60_000);

  // Heartbeat timeout triggers auto-reclaim and restores :8085
  clock += 20_000;
  const reclaimed = await arbiter.reclaimExpiredLease(clock);
  assert.equal(reclaimed.reclaimed, true);
  assert.equal(reclaimed.reason, 'heartbeat_timeout');
  assert.equal(arbiter.getSnapshot().state, 'IDLE');
  assert.deepEqual(events, ['pause:lease-1', 'resume:lease-1']);

  // Idempotent release on IDLE
  const idem = await arbiter.releaseLease('lease-1');
  assert.equal(idem.ok, true);
  assert.equal(idem.idempotent, true);

  // Resume failure enters DEGRADED, blocks new leases, then recovers
  const acq2 = await arbiter.acquireLease({
    sessionId: 'sess-3',
    leaseId: 'lease-2',
    telemetry: createBaselineDual3080Snapshot(clock),
    quantProfile: 'w4a16_awq',
    gameHeadroomMiB: 4500,
  });
  assert.equal(acq2.ok, true);

  failResume = true;
  const aborted = await arbiter.forceAbort('hotkey_f12');
  assert.equal(aborted.ok, false);
  assert.equal(aborted.state, 'DEGRADED');
  assert.equal(arbiter.getSnapshot().pendingResidentRestore, true);

  const blocked = await arbiter.acquireLease({
    sessionId: 'sess-4',
    telemetry: createBaselineDual3080Snapshot(clock),
    quantProfile: 'q4_k_m',
    gameHeadroomMiB: 1000,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reasonCode, 'ARBITER_DEGRADED_RESTORE_REQUIRED');

  failResume = false;
  const recovered = await arbiter.recoverDegraded('operator_retry');
  assert.equal(recovered.ok, true);
  assert.equal(recovered.state, 'IDLE');
  assert.equal(arbiter.getSnapshot().pendingResidentRestore, false);
});

test('lumine-trace-v1 denoises 30Hz stream, detects stuck_detected, and exports JSONL', () => {
  const agg = new LumineTraceAggregator({
    sessionId: 'lum-001',
    initialGoal: 'Collect 5 herbs and return to camp',
    stuckRepeatThreshold: 6,
    stuckWindowMs: 8000,
    stuckCooldownMs: 15000,
  });

  let ts = 1797100000000;
  agg.ingest({ ts, kind: 'session_start', summary: 'Started game session' });

  // 90 raw 30Hz frames with changing scenes -> all dropped as noise, zero stuck
  for (let i = 0; i < 90; i += 1) {
    ts += 33;
    const res = agg.ingest({
      ts,
      kind: i % 2 === 0 ? 'raw_frame' : 'raw_action',
      sceneHash: `scene#${Math.floor(i / 5)}`,
      actionKey: 'move_forward',
    });
    assert.equal(res.droppedAsNoise, true);
    assert.equal(res.emitted.length, 0);
  }

  // Trigger stuck_detected: identical sceneHash + actionKey across >8000ms and >=6 repeats
  let stuckEmitted = 0;
  for (let i = 0; i < 10; i += 1) {
    ts += 1500;
    const res = agg.ingest({
      ts,
      kind: 'raw_action',
      sceneHash: 'scene#wall_corner',
      actionKey: 'move_forward',
      progressDelta: 0,
    });
    if (res.emitted.some((m) => m.kind === 'stuck_detected')) {
      stuckEmitted += 1;
    }
  }
  assert.equal(stuckEmitted, 1);

  // Scene advances -> stuck window resets
  ts += 500;
  agg.ingest({
    ts,
    kind: 'decision',
    sceneHash: 'scene#open_path',
    summary: 'Turned left around wall obstacle',
  });

  const jsonl = agg.exportJsonl();
  const lines = jsonl.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].schema, LUMINE_TRACE_SCHEMA);
  assert.equal(lines[1].kind, 'stuck_detected');
  assert.equal(lines[2].kind, 'decision');
});

test('owner_private hard privacy boundary, 360K KV Cache incremental slicing, and meow-memory summary', () => {
  assert.throws(() => assertOwnerPrivateScope('group'), /PRIVACY_BOUNDARY_VIOLATION/);
  assert.throws(() => assertOwnerPrivateScope('public'), /PRIVACY_BOUNDARY_VIOLATION/);
  assert.doesNotThrow(() => assertOwnerPrivateScope(OWNER_PRIVATE_SCOPE));

  const agg = new LumineTraceAggregator({
    sessionId: 'lum-002',
    initialGoal: 'Clear dungeon room 1',
  });

  let ts = 1797100100000;
  agg.ingest({ ts, kind: 'session_start', summary: 'Entered dungeon room 1' });
  ts += 1000;
  agg.ingest({ ts, kind: 'milestone', summary: 'Defeated first wave of slimes' });
  ts += 500;
  agg.ingest({ ts, kind: 'human_takeover', summary: 'Owner moved physical mouse; paused HID' });

  // Non-owner_private scopes are hard-rejected and do NOT advance cursor
  for (const forbiddenScope of ['group', 'public', 'dm_other', '']) {
    const blocked = agg.buildVivianContextSlice({ channelScope: forbiddenScope });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'PRIVACY_BOUNDARY_VIOLATION');
    assert.equal(blocked.text, '');
  }

  // First owner_private slice emits seq 1..3
  const slice1 = agg.buildVivianContextSlice({ channelScope: OWNER_PRIVATE_SCOPE });
  assert.equal(slice1.allowed, true);
  assert.equal(slice1.fromSeq, 1);
  assert.equal(slice1.toSeq, 3);
  assert.equal(slice1.milestoneCount, 3);
  assert.ok(slice1.text.includes('scope=owner_private'));

  // Calling again with no new milestones returns NO_NEW_MILESTONES (append-only, zero prefix mutation)
  const emptySlice = agg.buildVivianContextSlice({ channelScope: OWNER_PRIVATE_SCOPE });
  assert.equal(emptySlice.allowed, true);
  assert.equal(emptySlice.reason, 'NO_NEW_MILESTONES');
  assert.equal(emptySlice.text, '');

  // New milestone emits only seq 4..4
  ts += 2000;
  agg.ingest({ ts, kind: 'session_end', outcome: 'completed', summary: 'Cleared room 1 chest looted' });
  const slice2 = agg.buildVivianContextSlice({ channelScope: OWNER_PRIVATE_SCOPE });
  assert.equal(slice2.allowed, true);
  assert.equal(slice2.fromSeq, 4);
  assert.equal(slice2.toSeq, 4);
  assert.ok(!slice2.text.includes('Defeated first wave'));
  assert.ok(slice2.text.includes('Cleared room 1 chest looted'));

  // meow-memory episodic summary enforces owner_private and omits 30Hz noise
  assert.throws(
    () => agg.buildMeowMemoryEpisode({ channelScope: 'group' }),
    /PRIVACY_BOUNDARY_VIOLATION/,
  );

  const episode = agg.buildMeowMemoryEpisode({ channelScope: OWNER_PRIVATE_SCOPE });
  assert.equal(episode.schema, MEOW_MEMORY_EPISODE_SCHEMA);
  assert.equal(episode.scope, OWNER_PRIVATE_SCOPE);
  assert.equal(episode.outcome, 'completed');
  assert.equal(episode.stats.milestonesRecorded, 4);
  assert.equal(episode.stats.humanTakeovers, 1);
  assert.ok(episode.summaryText.includes('Clear dungeon room 1'));
});

let passed = 0;
for (const entry of tests) {
  await entry.fn();
  passed += 1;
  console.log(`PASS: ${entry.name}`);
}
console.log(`\nAll ${passed}/${tests.length} Lumine2 Stage 2 orchestration tests passed.`);
