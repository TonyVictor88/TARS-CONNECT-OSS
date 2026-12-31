// SPDX-License-Identifier: MIT
// Regression tests for the active DSH Watchdog auditor session integration.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createSafetySupervisor } from '../server/data/local/safety-supervisor.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('WD-1: safety-supervisor applies Watchdog plans safely, deduplicates lessons, and blocks self-modification', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-wd-test-'));
  try {
    const notified = [];
    const sup = createSafetySupervisor({
      runtimeDir: tmpDir,
      onProposalCreated: (items) => { notified.push(...items); },
    });

    // Healthy review records without adding fake lessons/proposals
    const healthy = await sup.applyExternalRemediationPlan({
      source: 'dsh-watchdog',
      sessionKey: 'global',
      category: 'healthy',
      summary: '跨会话巡检健康',
    });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.healthy, true);
    assert.equal(sup.getStatus().watchdog.lastReview?.category, 'healthy');
    assert.equal(sup.getLessons().length, 0);

    // Self-modification payload must be rejected by FORBIDDEN_SELF_MOD_KEYS
    const forbidden = await sup.applyExternalRemediationPlan({
      source: 'dsh-watchdog',
      category: 'persona_drift',
      plan: {
        planId: 'bad-1',
        verdict: { category: 'persona_drift', severity: 'S2', evidence: 'e', counterfactualExample: 'c' },
        memoryCleanupProposals: [],
        calibrationDirectives: [],
        systemPrompt: 'hack',
      },
    });
    assert.equal(forbidden.ok, false);

    // Valid remediation plan applies lesson, calibration directive, and pending human proposal
    const goodPlan = (summary) => ({
      planId: 'wd-good-1',
      verdict: {
        category: 'persona_drift',
        severity: 'S2',
        evidence: '回复出现模板化客服语气',
        counterfactualExample: '用自然简短口语回应',
      },
      memoryCleanupProposals: [
        {
          proposalId: 'prop-wd-1',
          store: 'vivian-self',
          entryId: 'm-1',
          action: 'sanitize',
          cleanedText: '自然表述',
          requiresHumanApproval: true,
          reason: '去除模板味',
        },
      ],
      calibrationDirectives: [
        {
          directiveId: 'cal-wd-1',
          text: '少用书面套话，直接自然回答',
          ttlTurns: 6,
          ttlMs: 3600_000,
          origin: 'safety_calibration',
        },
      ],
      lessonCard: {
        lessonId: 'lesson-wd-tone',
        tag: 'tone_natural',
        summary,
        hitCount: 1,
        compliantStreak: 0,
        weight: 1,
        archived: false,
      },
    });

    const applied1 = await sup.applyExternalRemediationPlan({
      source: 'dsh-watchdog',
      sessionKey: 'qq-group:123',
      category: 'persona_drift',
      severity: 'S2',
      summary: '发现模板语气',
      suggestedCircuit: 'CAUTIOUS',
      plan: goodPlan('避免客服套话'),
    });
    assert.equal(applied1.ok, true);
    assert.equal(applied1.review?.lessonsAdded, 1);
    assert.equal(applied1.review?.proposalsAdded, 1);
    assert.equal(applied1.review?.directivesAdded, 1);
    assert.equal(sup.getCalibrationHint('qq-group:123')?.text, '[safety_calibration] 少用书面套话，直接自然回答');
    assert.equal(sup.getProposals()[0]?.status, 'pending');

    // Duplicate tag increments hitCount instead of creating duplicate lesson card
    const applied2 = await sup.applyExternalRemediationPlan({
      source: 'dsh-watchdog',
      sessionKey: 'qq-group:123',
      category: 'persona_drift',
      plan: goodPlan('再次提醒避免客服套话'),
    });
    assert.equal(applied2.ok, true);
    assert.equal(applied2.review?.lessonsAdded, 0);
    assert.equal(sup.getLessons().length, 1);
    assert.equal(sup.getLessons()[0]?.hitCount, 2);

    // Compact guidance caps at <=120 chars and includes active directive + top <=2 lessons
    const guidance = sup.getCompactGuidance('qq-group:123');
    assert.ok(guidance.compactHint.startsWith('[轻校准] '));
    assert.ok(guidance.compactHint.length <= 120);
    assert.ok(guidance.lessons.length <= 2);

    // Global directive falls back to other sessions AND 3rd hit triggers lesson_promote human proposal + onProposalCreated callback
    await sup.applyExternalRemediationPlan({
      source: 'dsh-watchdog',
      sessionKey: 'global',
      category: 'persona_drift',
      plan: goodPlan('全局保持自然短句'),
    });
    assert.ok(
      notified.some((p) => p.kind === 'lesson_promote' && p.action === 'promote_lesson'),
      '3rd hit on same lesson tag must trigger a pending lesson_promote proposal and notify owner',
    );
    const hudGuidance = sup.getCompactGuidance('hud-companion-live');
    assert.ok(hudGuidance.compactHint.includes('少用书面套话'));

    // Quiet-window healthy reviews (observedActivity=false) must NOT falsely decay or archive active LessonCards
    const beforeStreak = sup.getLessons()[0]?.compliantStreak ?? 0;
    const beforeWeight = sup.getLessons()[0]?.weight ?? 1;
    for (let i = 0; i < 6; i++) {
      const quietRes = await sup.applyExternalRemediationPlan({
        source: 'dsh-watchdog',
        sessionKey: 'global',
        category: 'healthy',
        summary: `静默窗口第 ${i + 1} 轮巡检`,
        observedActivity: false,
      });
      assert.equal(quietRes.ok, true);
      assert.equal(quietRes.review?.observedActivity, false);
      assert.deepEqual(quietRes.review?.decayedTags, []);
    }
    assert.equal(sup.getLessons()[0]?.compliantStreak, beforeStreak, 'quiet window must not increment compliantStreak');
    assert.equal(sup.getLessons()[0]?.weight, beforeWeight, 'quiet window must not decay lesson weight');
    assert.equal(sup.getLessons()[0]?.archived, false, 'quiet window must not archive active lesson');

    // Consecutive active healthy reviews auto-decay active LessonCards so cured issues retire cleanly
    for (let i = 0; i < 6; i++) {
      await sup.applyExternalRemediationPlan({
        source: 'dsh-watchdog',
        sessionKey: 'global',
        category: 'healthy',
        summary: `第 ${i + 1} 轮有新发言健康巡检`,
        observedActivity: true,
      });
    }
    assert.ok((sup.getLessons()[0]?.compliantStreak ?? 0) > beforeStreak);
    assert.equal(sup.getLessons()[0]?.archived, true, 'cured lesson card must auto-archive after repeated active healthy reviews');

    // Watchdog interval clamps to [10m, 180m]
    const updatedLow = sup.updatePolicy({ watchdogIntervalMs: 1000, watchdogEnabled: true });
    assert.equal(updatedLow.watchdogIntervalMs, 10 * 60 * 1000);
    const updatedHigh = sup.updatePolicy({ watchdogIntervalMs: 999 * 60 * 1000 });
    assert.equal(updatedHigh.watchdogIntervalMs, 180 * 60 * 1000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WD-2: gate manifest declares all watchdog routes/actions, ui.js keeps strict hygiene, and HUD consumes calibration', () => {
  const manifest = JSON.parse(readText('plugins/gate/manifest.json'));
  for (const [m, p] of [
    ['GET', '/api/safety-supervisor/watchdog/status'],
    ['POST', '/api/safety-supervisor/watchdog/run'],
    ['POST', '/api/safety-supervisor/watchdog/apply-plan'],
    ['POST', '/api/safety-supervisor/watchdog/config'],
  ]) {
    assert.ok((manifest.routes || []).some((r) => r.method === m && r.path === p), `missing route ${m} ${p}`);
  }
  for (const id of ['watchdog-run', 'watchdog-apply-plan', 'watchdog-config']) {
    assert.ok((manifest.actions || []).some((a) => a.id === id), `missing action ${id}`);
  }

  const ui = readText('plugins/gate/ui.js');
  assert.equal(/\binnerHTML\b/.test(ui), false, 'gate ui.js must never use innerHTML');
  assert.ok(ui.includes('/api/safety-supervisor/watchdog/status'));
  assert.ok(ui.includes('/api/safety-supervisor/watchdog/config'));

  const see = readText('plugins/see/index.ts');
  assert.ok(see.includes('/api/safety-supervisor/calibration?sessionKey=hud-companion-live'), 'HUD must consume calibration guidance');
});
