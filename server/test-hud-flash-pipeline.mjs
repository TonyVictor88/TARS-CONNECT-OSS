// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchLocalShortcut } from './core/hud-local-shortcuts.ts';
import {
  classifyHudLatencyTier,
  formatElapsedBehaviorHint,
  isReadOnlyQuestion,
} from './core/hud-brain-router.ts';
import {
  createStreamingTypeExtractor,
  parseCompactHudActions,
} from './core/hud-stream-type.ts';

test('matchLocalShortcut matches safe everyday commands in Chinese and English', () => {
  const vUp = matchLocalShortcut('调大音量');
  assert.equal(vUp.matched, true);
  if (vUp.matched) assert.deepEqual(vUp.action, { kind: 'key', key: 'volume_up' });

  const mute = matchLocalShortcut('静音。');
  assert.equal(mute.matched, true);
  if (mute.matched) assert.deepEqual(mute.action, { kind: 'key', key: 'volume_mute' });

  const scroll = matchLocalShortcut('往下滚一点');
  assert.equal(scroll.matched, true);
  if (scroll.matched) assert.deepEqual(scroll.action, { kind: 'scroll', delta: -600 });

  const desk = matchLocalShortcut('回到桌面');
  assert.equal(desk.matched, true);
  if (desk.matched) assert.deepEqual(desk.action, { kind: 'hotkey', combo: 'win+d' });

  const calc = matchLocalShortcut('打开计算器');
  assert.equal(calc.matched, true);
  if (calc.matched) assert.deepEqual(calc.action, { kind: 'open_app', app: 'calc.exe' });

  const snd = matchLocalShortcut('打开声音设置');
  assert.equal(snd.matched, true);
  if (snd.matched) assert.deepEqual(snd.action, { kind: 'open_uri', uri: 'ms-settings:sound' });

  const copy = matchLocalShortcut('copy');
  assert.equal(copy.matched, true);
  if (copy.matched) assert.deepEqual(copy.action, { kind: 'hotkey', combo: 'ctrl+c' });
});

test('matchLocalShortcut rejects compound, long, or unsafe requests', () => {
  assert.equal(matchLocalShortcut('打开记事本然后帮我写一首诗').matched, false);
  assert.equal(matchLocalShortcut('打开 cmd.exe').matched, false);
  assert.equal(matchLocalShortcut('帮我把这个关卡旋转九十度然后让艾达走过去看看').matched, false);
  assert.equal(matchLocalShortcut('').matched, false);
});

test('classifyHudLatencyTier separates instant_shortcut, fast_react, and deep_plan', () => {
  const sc = classifyHudLatencyTier('静音', {
    mode: 'control', isCorrection: false, isMultiStep: false, consecutiveNoChange: 0, shortcutMatched: true,
  });
  assert.equal(sc.tier, 'instant_shortcut');
  assert.equal(sc.reasoningEffort, 'off');

  const fast = classifyHudLatencyTier('点那个确定', {
    mode: 'control', isCorrection: false, isMultiStep: false, consecutiveNoChange: 0, shortcutMatched: false,
  });
  assert.equal(fast.tier, 'fast_react');
  assert.equal(fast.reasoningEffort, 'low');
  assert.ok(fast.maxTokens <= 512);

  const stuck = classifyHudLatencyTier('继续点', {
    mode: 'control', isCorrection: false, isMultiStep: false, consecutiveNoChange: 2, shortcutMatched: false,
  });
  assert.equal(stuck.tier, 'deep_plan');
  assert.equal(stuck.reasoningEffort, 'high');
  assert.equal(stuck.maxTokens, 10240);

  const puzzle = classifyHudLatencyTier('这关怎么过', {
    mode: 'control', isCorrection: false, isMultiStep: false, consecutiveNoChange: 0, shortcutMatched: false,
  });
  assert.equal(puzzle.tier, 'deep_plan');
  assert.equal(puzzle.reasoningEffort, 'high');
});

test('isReadOnlyQuestion separates lock-free Q* questions from A* actions', () => {
  assert.equal(isReadOnlyQuestion('这个报错是什么意思'), true);
  assert.equal(isReadOnlyQuestion('帮我看看上面写的什么'), true);
  assert.equal(isReadOnlyQuestion('这是什么'), true);
  assert.equal(isReadOnlyQuestion('帮我点一下确定'), false);
  assert.equal(isReadOnlyQuestion('帮我看看并关掉弹窗'), false);
  assert.equal(isReadOnlyQuestion('往下滚一点'), false);
});

test('formatElapsedBehaviorHint emits animation wait guidance and held keys', () => {
  const short = formatElapsedBehaviorHint(280, ['shift'], 'arc');
  assert.match(short, /280ms/);
  assert.match(short, /wait/);
  assert.match(short, /shift/);

  const settled = formatElapsedBehaviorHint(1500, [], 'click');
  assert.match(settled, /1500ms/);
  assert.doesNotMatch(settled, /未满 900ms/);

  assert.equal(formatElapsedBehaviorHint(null, []), '');
});

test('parseCompactHudActions extracts compact tags and strips them from spoken text', () => {
  const r = parseCompactHudActions('点这个按钮。<<click!0.42,0.78>>');
  assert.equal(r.cleanText, '点这个按钮。');
  assert.deepEqual(r.actions, [{ kind: 'click', x: 0.42, y: 0.78 }]);

  const multi = parseCompactHudActions('输入并回车<<type_enter!hello world>>');
  assert.equal(multi.cleanText, '输入并回车');
  assert.deepEqual(multi.actions, [{ kind: 'type', text: 'hello world', submit: true }]);

  const esc = parseCompactHudActions('<<escalate!puzzle>>');
  assert.equal(esc.cleanText, '');
  assert.deepEqual(esc.actions, [{ kind: 'escalate', reason: 'puzzle' }]);
});

test('createStreamingTypeExtractor streams split tokens without leaking closing delimiters', () => {
  const ex = createStreamingTypeExtractor();
  const s1 = ex.feed('好的，我来打字 <<ty');
  assert.deepEqual(s1.typeChunks, []);
  assert.equal(s1.done, false);

  const s2 = ex.feed('pe_enter!Hel');
  assert.deepEqual(s2.typeChunks, ['Hel']);
  assert.equal(s2.done, false);

  const s3 = ex.feed('lo >');
  assert.deepEqual(s3.typeChunks, ['lo ']); // trailing '>' held back
  assert.equal(s3.done, false);

  const s4 = ex.feed('world>');
  assert.deepEqual(s4.typeChunks, ['>world']);
  assert.equal(s4.done, false);

  const s5 = ex.feed('>');
  assert.deepEqual(s5.typeChunks, []);
  assert.equal(s5.submit, true);
  assert.equal(s5.done, true);
  assert.equal(ex.hasStreamed(), true);
});
