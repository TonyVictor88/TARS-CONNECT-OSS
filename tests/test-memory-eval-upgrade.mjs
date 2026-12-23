import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TarsSaveBus, computeDynamicMemoryFactor } from '../server/memory/tars-save.ts';
import { createIdleCompactionRunner, evaluateIdleCompaction } from '../server/memory/idle-compaction.ts';
import {
  assertIndependentJudge,
  buildChatCompletionsRequestUrl,
  buildEvalReport,
  compareEvalReports,
  scoreEvalCase,
} from '../server/eval/chat-eval.ts';

const OWNER = { channel: 'console', roomType: 'owner_private', isOwner: true };

test('dynamic memory factor reinforces cited entries, decays cold ones, and protects locked entries', () => {
  const now = 1_800_000_000_000;
  const day = 86_400_000;
  const freshUncited = computeDynamicMemoryFactor({ createdAt: now, citeCount: 0 }, now);
  const freshCited = computeDynamicMemoryFactor({ createdAt: now, citeCount: 10, lastCitedAt: now }, now);
  const heavilyCited = computeDynamicMemoryFactor({ createdAt: now, citeCount: 10_000, lastCitedAt: now }, now);
  const staleUnlocked = computeDynamicMemoryFactor({ createdAt: now - 365 * day, citeCount: 0 }, now);
  const staleLocked = computeDynamicMemoryFactor({ createdAt: now - 365 * day, citeCount: 0, locked: true }, now);

  assert.equal(freshUncited, 1);
  assert.ok(freshCited > freshUncited);
  assert.ok(heavilyCited <= 1.35 + 1e-9, 'citation boost must be capped at +35%');
  assert.ok(staleUnlocked >= 0.55 - 1e-9 && staleUnlocked < 0.7);
  assert.equal(staleLocked, 1);
});

test('TarsSaveBus.recordCitation boosts recall ranking without side effects during search()', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-cite-'));
  try {
    const bus = new TarsSaveBus(tmp);
    bus.createSlot({ slotId: 'slot1', agentName: 'Vivian' });
    const now = Date.now();
    const e1 = bus.remember('slot1', {
      scope: 'owner_private',
      content: '主人喜欢在晚上听蓝调摇滚',
      tags: ['音乐'],
      caller: OWNER,
    });
    const e2 = bus.remember('slot1', {
      scope: 'owner_private',
      content: '主人喜欢在周末听蓝调摇滚',
      tags: ['音乐'],
      caller: OWNER,
    });
    // Reinforce e1 multiple times
    assert.equal(bus.recordCitation('slot1', [e1.id], now), 1);
    assert.equal(bus.recordCitation('slot1', [e1.id], now + 10), 1);
    assert.equal(bus.recordCitation('slot1', [e1.id], now + 20), 1);

    const hits = bus.search('slot1', { query: '蓝调摇滚', caller: OWNER, nowMs: now + 30 });
    assert.equal(hits.length, 2);
    assert.equal(hits[0].entry.id, e1.id);
    assert.equal(hits[1].entry.id, e2.id);
    assert.ok(hits[0].score > hits[1].score);
    assert.equal(hits[0].entry.citeCount, 3);
    assert.equal(hits[1].entry.citeCount ?? 0, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('idle compaction enforces 30m idle + pressure threshold and strict consolidate-before-compact', async () => {
  const now = 1_800_000_000_000;
  const min = 60 * 1000;

  assert.equal(
    evaluateIdleCompaction({ sessionId: 's1', lastActivityAt: now - 35 * min, contextTokens: 70_000, contextWindow: 100_000, currentSeq: 10, active: true }, undefined, now).reason,
    'skipped_active',
  );
  assert.equal(
    evaluateIdleCompaction({ sessionId: 's2', lastActivityAt: now - 10 * min, contextTokens: 70_000, contextWindow: 100_000, currentSeq: 10 }, undefined, now).reason,
    'skipped_not_idle',
  );
  assert.equal(
    evaluateIdleCompaction({ sessionId: 's3', lastActivityAt: now - 40 * min, contextTokens: 30_000, contextWindow: 100_000, currentSeq: 10 }, undefined, now).reason,
    'skipped_low_pressure',
  );
  assert.equal(
    evaluateIdleCompaction({ sessionId: 's4', lastActivityAt: now - 40 * min, contextTokens: 70_000, contextWindow: 100_000, currentSeq: 10, lastCompactedSeq: 10 }, undefined, now).reason,
    'skipped_already_compacted',
  );

  const trace = [];
  const runner = createIdleCompactionRunner({
    now: () => now,
    listSessions: () => [
      { sessionId: 'fail_cons', lastActivityAt: now - 45 * min, contextTokens: 80_000, contextWindow: 100_000, currentSeq: 20 },
      { sessionId: 'ok_run', lastActivityAt: now - 45 * min, contextTokens: 80_000, contextWindow: 100_000, currentSeq: 25 },
    ],
    consolidate: async (s) => {
      trace.push(`consolidate:${s.sessionId}`);
      if (s.sessionId === 'fail_cons') return { ok: false, error: 'disk_busy' };
      return { ok: true, savedMemories: 2 };
    },
    compact: async (s) => {
      trace.push(`compact:${s.sessionId}`);
      return { ok: true, afterTokens: 20_000 };
    },
  });

  const outcomes = await runner.runOnce();
  assert.equal(outcomes[0].status, 'aborted_consolidate_failed');
  assert.equal(outcomes[1].status, 'compacted');
  assert.equal(outcomes[1].savedMemories, 2);
  assert.equal(outcomes[1].afterTokens, 20_000);
  // fail_cons MUST NOT call compact!
  assert.deepEqual(trace, ['consolidate:fail_cons', 'consolidate:ok_run', 'compact:ok_run']);
});

test('10-case Eval suite catches IQ3_S dog-thief failure, accepts AD-Q4_K_M, and blocks self-grading', () => {
  const suitePath = path.resolve(import.meta.dirname, '..', 'eval', 'chat-eval-suite-v1.json');
  const suite = JSON.parse(fs.readFileSync(suitePath, 'utf8'));
  assert.equal(suite.schema, 'tars-chat-eval-v1');
  assert.equal(suite.cases.length, 10);

  // Self-grading must throw (including /v1 vs /v1/chat/completions equivalence — R-05)
  assert.throws(
    () => assertIndependentJudge(
      { url: 'http://127.0.0.1:8080/v1', model: 'LMC CHAT' },
      { url: 'http://127.0.0.1:8080/v1/', model: 'lmc chat' },
    ),
    /judge_must_be_independent_of_target/,
  );
  assert.throws(
    () => assertIndependentJudge(
      { url: 'http://127.0.0.1:8080/v1', model: 'LMC CHAT' },
      { url: 'http://127.0.0.1:8080/v1/chat/completions/', model: 'LMC CHAT' },
    ),
    /judge_must_be_independent_of_target/,
  );

  const dogCase = suite.cases.find((c) => c.id === 'dog_thief_86yo');
  const badReply = '最惨是狗贩子，偷狗被追，骨折加鼻青脸肿，回头还得要赔偿，狗都没养热乎';
  const goodReply = '86岁开碰碰车追狗贩子，这哪是偷狗贼，这是踢到钢板了，骨折纯属自找的';

  const badRes = scoreEvalCase(dogCase, badReply);
  const goodRes = scoreEvalCase(dogCase, goodReply);
  assert.equal(badRes.passed, false);
  assert.equal(goodRes.passed, true);

  const followCase = suite.cases.find((c) => c.id === 'dog_thief_followup_pot');
  assert.equal(scoreEvalCase(followCase, '帖子里写的确实是狗，真假没法核').passed, false);
  assert.equal(scoreEvalCase(followCase, '翻车了，偷狗贼哪是养宠物，那是准备下锅的').passed, true);

  // Keep / rollback / inconclusive gate (R-04)
  const base = buildEvalReport({ url: 'u', model: 'm1' }, { mode: 'rules-only' }, [goodRes]);
  const regressed = buildEvalReport({ url: 'u', model: 'm2' }, { mode: 'rules-only' }, [badRes]);
  const verdict = compareEvalReports(base, regressed);
  assert.equal(verdict.decision, 'rollback');
  assert.deepEqual(verdict.regressedCases, ['dog_thief_86yo']);
  assert.equal(compareEvalReports(regressed, base).decision, 'keep');

  // Request URL builder preserves path case and query string while assertIndependentJudge normalizes case
  assert.equal(
    buildChatCompletionsRequestUrl('https://Example.COM/ModelA/v1?api-version=2026-01'),
    'https://example.com/ModelA/v1/chat/completions?api-version=2026-01',
  );

  // Judge failure / legacy baseline missing judgeScore / scoring mode mismatch / case set mismatch must be inconclusive (never keep or rollback!)
  const judgedBase = buildEvalReport(
    { url: 'http://a/v1', model: 'm1' },
    { url: 'http://b/v1', model: 'j1' },
    [{ ...goodRes, judgeScore: 0.8 }],
    undefined,
    { judgeComplete: true, judgeErrorCount: 0 },
  );
  const judgedFailed = buildEvalReport(
    { url: 'http://a/v1', model: 'm2' },
    { url: 'http://b/v1', model: 'j1' },
    [goodRes],
    undefined,
    { judgeComplete: false, judgeErrorCount: 1 },
  );
  const legacyIncompleteBase = {
    schema: 'tars-chat-eval-report-v1',
    target: { url: 'http://a/v1', model: 'm1' },
    judge: { url: 'http://b/v1', model: 'j1' },
    createdAt: new Date().toISOString(),
    totalCases: 1,
    passedCases: 1,
    averageScore: 1,
    results: [goodRes], // missing judgeScore, missing judgeComplete
  };
  assert.equal(compareEvalReports(judgedBase, judgedFailed).decision, 'inconclusive');
  assert.equal(compareEvalReports(legacyIncompleteBase, judgedBase).decision, 'inconclusive');
  assert.equal(compareEvalReports(judgedBase, base).decision, 'inconclusive');
  const subsetCand = buildEvalReport({ url: 'u', model: 'm2' }, { mode: 'rules-only' }, [goodRes, scoreEvalCase(followCase, '翻车了，偷狗贼哪是养宠物，那是准备下锅的')]);
  assert.equal(compareEvalReports(base, subsetCand).decision, 'inconclusive');
});
