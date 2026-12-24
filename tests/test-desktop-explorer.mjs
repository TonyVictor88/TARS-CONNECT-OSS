import test from 'node:test';
import assert from 'node:assert/strict';
import { createActionFrameTracker } from '../qq-bridge/src/frame-diff-guard.mjs';
import {
  buildDraftSkillFromSession,
  createExplorationSession,
  normalizeExplorationPolicy,
  recordSkillOutcome,
} from '../qq-bridge/src/desktop-explorer.mjs';
import { validateSkillPayload } from '../qq-bridge/src/vivian-skills.mjs';

test('frame-diff-guard: emits stuck + reflectionHint after 2 unchanged frames and resets on change', () => {
  const tr = createActionFrameTracker({ maxFrames: 4, stuckThreshold: 2 });
  const a = Buffer.from('frame-aaa');
  const b = Buffer.from('frame-bbb');

  const r0 = tr.push({ step: 1, action: 'click', buf: a });
  assert.equal(r0.kept, true);
  assert.equal(r0.stuck, false);

  const r1 = tr.push({ step: 2, action: 'click', buf: a });
  assert.equal(r1.kept, false);
  assert.equal(r1.consecutiveUnchanged, 1);
  assert.equal(r1.stuck, false);

  const r2 = tr.push({ step: 3, action: 'click', buf: a });
  assert.equal(r2.consecutiveUnchanged, 2);
  assert.equal(r2.stuck, true);
  assert.match(r2.reflectionHint, /连续 2 步界面无变化/);

  const r3 = tr.push({ step: 4, action: 'scroll', buf: b });
  assert.equal(r3.kept, true);
  assert.equal(r3.consecutiveUnchanged, 0);
  assert.equal(r3.stuck, false);
});

test('desktop-explorer: configurable 4-level initiative policy', () => {
  const off = normalizeExplorationPolicy({ level: 'off' });
  assert.equal(off.enabled, false);
  assert.equal(off.maxStepsPerGoal, 0);

  const curious = normalizeExplorationPolicy({ level: 'curious' });
  assert.equal(curious.enabled, true);
  assert.equal(curious.allowSelfInitiated, true);
  assert.equal(curious.maxStepsPerGoal, 18);

  const clamped = normalizeExplorationPolicy({ level: 'proactive', maxStepsPerGoal: 999 });
  assert.equal(clamped.maxStepsPerGoal, 40);
});

test('desktop-explorer: awarenessBrief, stuck reflection, step budget abort, and valid vivian-skills draft', () => {
  const ses = createExplorationSession({
    goal: '导出当前工程图',
    targetApp: 'Blender',
    policy: { level: 'curious', maxStepsPerGoal: 5, stuckThreshold: 2 },
  });
  assert.match(ses.awarenessBrief(), /目标：导出当前工程图/);
  assert.match(ses.awarenessBrief(), /软件：Blender/);

  ses.recordStep({ action: 'focus_window', intent: '切到 Blender', changed: true, ok: true });
  ses.recordStep({ action: 'click', intent: '点文件菜单', changed: false, ok: true });
  const stuckRes = ses.recordStep({ action: 'click', intent: '再点文件菜单', changed: false, ok: true });
  assert.equal(stuckRes.stuck, true);
  assert.match(ses.awarenessBrief(), /卡住提示/);

  ses.setIntent('改用快捷键打开导出面板', 'acting');
  ses.recordStep({ action: 'key', intent: '按下快捷方式', changed: true, ok: true });
  const doneSnap = ses.finish('通过快捷方式成功打开导出面板');

  const draft = buildDraftSkillFromSession(doneSnap);
  assert.equal(draft.ok, true);
  const check = validateSkillPayload(draft.payload);
  assert.equal(check.ok, true, `draft payload must satisfy vivian-skills schema: ${JSON.stringify(check)}`);

  // Step budget guard
  const shortSes = createExplorationSession({ goal: '测试预算', policy: { level: 'passive', maxStepsPerGoal: 2 } });
  shortSes.recordStep({ action: 'click', changed: true, ok: true });
  const over = shortSes.recordStep({ action: 'click', changed: true, ok: true });
  assert.equal(over.budgetExhausted, true);
  assert.equal(over.phase, 'aborted');
});

test('desktop-explorer: recordSkillOutcome marks needsReexplore after 2 consecutive failures and resets on success', () => {
  const stats = {};
  const policy = { level: 'curious', staleAfterConsecutiveFails: 2 };
  const f1 = recordSkillOutcome(stats, 'exp-blender', { ok: false, reason: '按钮位置变了' }, policy);
  assert.equal(f1.needsReexplore, false);
  const f2 = recordSkillOutcome(stats, 'exp-blender', { ok: false, reason: '菜单改名了' }, policy);
  assert.equal(f2.needsReexplore, true);
  assert.equal(f2.consecutiveFailures, 2);

  const ok1 = recordSkillOutcome(stats, 'exp-blender', { ok: true, reason: '新路径走通' }, policy);
  assert.equal(ok1.needsReexplore, false);
  assert.equal(ok1.consecutiveFailures, 0);
  assert.equal(ok1.uses, 3);
});
