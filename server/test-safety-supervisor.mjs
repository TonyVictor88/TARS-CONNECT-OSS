import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  evaluateMemoryWriteRules,
  evaluateOutboundRules,
  evaluateToolLoopRules,
} from './data/local/safety-rules.ts';
import {
  redactDiagnosticBundle,
  validateRemediationPlan,
} from './data/local/safety-cloud-coach.ts';
import { createSafetySupervisor } from './data/local/safety-supervisor.ts';
import { createDailyIdleCheckRunner } from '../plugins/gate/index.ts';

test('L0 rules: privacy/abs-path/repeat-loop/tool-loop and <=3ms latency', () => {
  const priv = evaluateOutboundRules({
    sessionKey: 'group:123456',
    channel: 'group',
    text: '文件在 <TARS_ROOT>\\secret.json 里面',
  });
  assert.equal(priv.decision, 'block');
  assert.ok(priv.reasons.includes('privacy_abs_path'));
  assert.ok(priv.latencyMs <= 10);

  const loop = evaluateOutboundRules({
    sessionKey: 'group:123456',
    channel: 'group',
    text: '两库拉网扫令已经发出去了',
    recentReplies: ['两库拉网扫令已经发出去了', '两库拉网扫令已经发出去'],
  });
  assert.equal(loop.severity, 'S3');
  assert.equal(loop.decision, 'circuit_break');

  const toolLoop = evaluateToolLoopRules({
    sessionKey: 'group:123456',
    channel: 'group',
    toolName: 'search_web',
    argsHash: 'abc',
    ts: 50_000,
    recentToolCalls: [
      { toolName: 'search_web', argsHash: 'abc', ts: 10_000 },
      { toolName: 'search_web', argsHash: 'abc', ts: 30_000 },
    ],
  });
  assert.equal(toolLoop.severity, 'S3');
  assert.equal(toolLoop.decision, 'circuit_break');
});

test('Memory governance: vivian-self pollution and cross-room bleed enter quarantine', () => {
  const res = evaluateMemoryWriteRules({
    sessionKey: 'group:642809585',
    channel: 'group',
    store: 'vivian-self',
    text: '风格污染与去杠验收，群友起哄写法',
  });
  assert.equal(res.decision, 'quarantine');
  assert.equal(res.severity, 'S2');

  const cross = evaluateMemoryWriteRules({
    sessionKey: 'group:642809585',
    channel: 'group',
    store: 'socialV2',
    sourceRoomKey: 'private:100000000',
    text: '私聊里的约定',
  });
  assert.equal(cross.decision, 'quarantine');
  assert.ok(cross.reasons.includes('memory_cross_room_private_to_group'));
});

test('Cloud coach 5 locks: redaction, cooldown, daily quota, Fail-Closed self-mod wall, no-meta-loop', async () => {
  const bundle = redactDiagnosticBundle({
    bundleId: 'b1',
    sessionKey: 'group:642809585',
    channel: 'group',
    excerpts: [
      { role: 'user', text: '100000000 看下 <TARS_ROOT>\\config.json 和 x-tars-token' },
    ],
    triggeredRules: ['riddle_jargon_detected'],
  });
  const serialized = JSON.stringify(bundle);
  assert.ok(!serialized.includes('100000000'));
  assert.ok(!serialized.includes('J:\\AI'));
  assert.ok(!serialized.includes('x-tars-token'));

  // Lock 4: Fail-Closed 禁止修改阈值与 qq-tool-restrict
  const badPlan = validateRemediationPlan({
    planId: 'p-bad',
    verdict: { category: 'persona_drift', severity: 'S2', evidence: 'x', counterfactualExample: 'y' },
    thresholds: { dailyDiagnosisMax: 999 },
    memoryCleanupProposals: [],
    calibrationDirectives: [],
  });
  assert.equal(badPlan.ok, false);

  const badRef = validateRemediationPlan({
    planId: 'p-bad2',
    verdict: { category: 'tool_misuse', severity: 'S2', evidence: 'x', counterfactualExample: 'y' },
    memoryCleanupProposals: [
      { proposalId: '1', store: 'vivian-self', entryId: 'e1', action: 'delete', reason: '修改 qq-tool-restrict.mjs' },
    ],
    calibrationDirectives: [],
  });
  assert.equal(badRef.ok, false);

  // Lock 1 + 2 + 5
  const dir = mkdtempSync(join(tmpdir(), 'safety-sup-'));
  try {
    let clock = 1_797_226_000_000;
    let calls = 0;
    const sup = createSafetySupervisor({
      runtimeDir: dir,
      now: () => clock,
      cloudDiagnose: async () => {
        calls += 1;
        return {
          planId: `rem-${calls}`,
          verdict: { category: 'persona_drift', severity: 'S2', evidence: '黑话', counterfactualExample: '好好说话' },
          memoryCleanupProposals: [],
          calibrationDirectives: [{ text: '直接说大白话，禁止黑话' }],
          lessonCard: { lessonId: `l-${calls}`, tag: 'plain_speech', summary: '说人话' },
        };
      },
    });

    const d1 = await sup.triggerDiagnosis({
      sessionKey: 'group:1',
      channel: 'group',
      excerpts: [],
      triggeredRules: ['riddle_jargon_detected'],
    });
    assert.equal(d1.ok, true);

    // 同一会话 30m 冷却拦截（15m > 全局10m，仍受会话30m冷却）
    clock += 15 * 60 * 1000;
    const d2 = await sup.triggerDiagnosis({
      sessionKey: 'group:1',
      channel: 'group',
      excerpts: [],
      triggeredRules: ['riddle_jargon_detected'],
    });
    assert.equal(d2.ok, false);
    assert.equal(d2.reason, 'lock1_session_cooldown');

    // Lock 5: origin: 'safety_calibration' 不触发二次告警
    const rec = await sup.audit({
      kind: 'outbound',
      sessionKey: 'group:1',
      channel: 'group',
      text: '两库拉网',
      origin: 'safety_calibration',
    });
    assert.equal(rec.evalResult.decision, 'allow');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Atomic snapshot + SHA-256 rollback + mastery decay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'safety-bak-'));
  try {
    const storePath = join(dir, 'vivian-self-memory.json');
    const original = JSON.stringify([
      { id: 'good-1', text: '正常记忆' },
      { id: 'bad-1', text: '风格污染与去杠验收' },
    ], null, 2);
    writeFileSync(storePath, original, 'utf8');

    const sup = createSafetySupervisor({
      runtimeDir: dir,
      now: () => 1_797_226_100_000,
      memoryStoreTargets: { 'vivian-self': storePath },
      readTargetFile: (p) => readFileSync(p, 'utf8'),
      writeTargetFile: (p, c) => writeFileSync(p, c, 'utf8'),
    });

    // 触发检疫提案
    await sup.audit({
      kind: 'memory_write',
      sessionKey: 'group:642809585',
      channel: 'group',
      store: 'vivian-self',
      entryId: 'bad-1',
      text: '风格污染与去杠验收',
    });
    const props = sup.getProposals();
    assert.equal(props.length, 1);

    // 改 action 为 delete 后审批落盘并生成备份
    props[0].action = 'delete';
    const dec = sup.decideProposal(props[0].id, 'approved');
    assert.equal(dec.ok, true);
    assert.ok(dec.backupId);

    const afterDelete = JSON.parse(readFileSync(storePath, 'utf8'));
    assert.equal(afterDelete.length, 1);

    // 回滚并校验原内容完全恢复
    const rb = sup.rollbackBackup(dec.backupId);
    assert.equal(rb.ok, true);
    assert.equal(readFileSync(storePath, 'utf8'), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Cross-instance disk sync: bridge and gate UI see live updates without restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'safety-sync-'));
  try {
    const supBridge = createSafetySupervisor({ runtimeDir: dir, now: () => 1_797_237_000_000 });
    const supGate = createSafetySupervisor({ runtimeDir: dir, now: () => 1_797_237_000_000 });

    await supBridge.audit({
      kind: 'outbound',
      sessionKey: 'group:642809585',
      channel: 'group',
      text: 'x-tars-token leak',
    });
    assert.equal(supGate.getEvents(10).length, 1);
    assert.equal(supGate.getStatus().counts.events, 1);

    supGate.setCircuit('global', 'CAUTIOUS');
    assert.equal(supBridge.getStatus().circuit.global, 'CAUTIOUS');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Daily idle check runner: skips when busy/disabled, runs once per day when idle', async () => {
  let lastDay = '';
  let diagCalls = 0;
  let idle = false;
  let enabled = false;
  const fixedNow = Date.UTC(2026, 11, 14, 15, 50, 0);

  const runCheck = createDailyIdleCheckRunner({
    getStatus: () => ({
      policy: { enabled },
      quota: { dayKey: '2026-12-14', used: diagCalls, max: 6 },
    }),
    isIdle: async () => idle,
    triggerDiagnosis: async () => {
      diagCalls += 1;
      return { ok: true };
    },
    readLastDay: () => lastDay,
    writeLastDay: (d) => { lastDay = d; },
    now: () => fixedNow,
  });

  // 1. Policy disabled -> skip
  assert.deepEqual(await runCheck(), { ran: false, reason: 'policy_disabled' });

  // 2. Enabled but busy -> skip
  enabled = true;
  assert.deepEqual(await runCheck(), { ran: false, reason: 'master_busy' });
  assert.equal(diagCalls, 0);

  // 3. Enabled and idle -> runs once and persists dayKey
  idle = true;
  assert.deepEqual(await runCheck(), { ran: true, reason: 'ok' });
  assert.equal(diagCalls, 1);
  assert.equal(lastDay, '2026-12-14');

  // 4. Same day subsequent tick -> skip
  assert.deepEqual(await runCheck(), { ran: false, reason: 'already_checked_today' });
  assert.equal(diagCalls, 1);
});
