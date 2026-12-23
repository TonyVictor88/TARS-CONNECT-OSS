import test from 'node:test';
import assert from 'node:assert/strict';

import {
  lintGroupStyle,
  lintGroupMessages,
  findMixedEnglishLeaks,
  lintGroupEnglishLeaks,
  detectSessionConfigDrift,
  auditPromptHygiene,
  sanitizePromptTypography,
} from '../qq-bridge/src/human-style-lint.js';

test('HS-1 真实鱼八股样本命中结构规则', () => {
  const r1 = lintGroupStyle('能：是人——伪人和大肥鱼名额都扣基米那儿，我排不上');
  assert.equal(r1.ok, false);
  assert.ok(r1.hits.some((h) => h.rule === 'single_word_colon'));
  assert.ok(r1.hits.some((h) => h.rule === 'em_dash_summary'));

  const r2 = lintGroupStyle('改：是人。不解释了');
  assert.equal(r2.ok, false);
  assert.ok(r2.hits.some((h) => h.rule === 'single_word_colon'));

  const r3 = lintGroupStyle('认：毛病=堆梗，一条塞一堆钩子；以后一条一句人话，听你们的');
  assert.equal(r3.ok, false);
  assert.ok(r3.hits.some((h) => h.rule === 'single_word_colon'));
  assert.ok(r3.hits.some((h) => h.rule === 'equals_formula'));
  assert.ok(r3.hits.some((h) => h.rule === 'semicolon_parallel'));
});

test('HS-2 正常人话与带参数 URL 不误报', () => {
  assert.equal(lintGroupStyle('开好啦，UU远程跑起来了，直接连就行').ok, true);
  assert.equal(lintGroupStyle('客气啥，连上了就行').ok, true);
  assert.equal(lintGroupStyle('看这个视频 https://www.bilibili.com/video/BV1TpUMzgEp3/?share_source=copy_web&vd_source=123').ok, true);
  const batch = lintGroupMessages(['行吧', '你先玩着']);
  assert.equal(batch.ok, true);
});

test('HS-3 会话配置漂移检测能精准抓出 LMC CHAT + off', () => {
  const res = detectSessionConfigDrift({
    sessions: [
      { id: 'room-e18ae3dc__r28', provider: 'lmc', model: 'LMC CHAT', reasoningEffort: 'off' },
      { id: 'room-ff49afdc__r9', provider: 'google', model: 'gemini-helium', reasoningEffort: 'medium' },
    ],
    expectedProvider: 'google',
    expectedModel: 'gemini-helium',
    expectedGroupEffort: 'medium',
    expectedPrivateEffort: 'high',
  });
  assert.equal(res.ok, false);
  assert.equal(res.drifted.length, 1);
  assert.equal(res.drifted[0].id, 'room-e18ae3dc__r28');
  assert.equal(res.drifted[0].reasons.length, 3);
});

test('HS-4 实测漏网句式：任意1-2字+冒号（如「会：」）与破折号「——」均命中', () => {
  const r1 = lintGroupStyle('会：基米回来了，恭喜');
  assert.equal(r1.ok, false);
  assert.ok(r1.hits.some((h) => h.rule === 'single_word_colon'));

  const r2 = lintGroupStyle('试试不用冒号——基米回来了，恭喜');
  assert.equal(r2.ok, false);
  assert.ok(r2.hits.some((h) => h.rule === 'em_dash_summary'));
});

test('HS-5 提示词源头体检与安全净化：消除破折号与全角等号且不丢语义', () => {
  const dirty = '你说话跟平常人一样——不是助手。qq_get_unread_messages＝「看群」，不要乱猜。';
  const before = auditPromptHygiene(dirty);
  assert.equal(before.ok, false);
  assert.equal(before.stats.emDashCount, 1);
  assert.equal(before.stats.fullWidthEqCount, 1);

  const cleaned = sanitizePromptTypography(dirty);
  assert.equal(cleaned.changed, true);
  assert.equal(cleaned.replacements.emDash, 1);
  assert.equal(cleaned.replacements.fullWidthEq, 1);
  assert.ok(cleaned.text.includes('qq_get_unread_messages就是「看群」'));

  const after = auditPromptHygiene(cleaned.text);
  assert.equal(after.ok, true);
});

test('HS-6 群聊夹杂英文漏译词检测：拦「我earlier缝到」与连续混排且不误杀正常英文/缩写/URL', () => {
  assert.deepEqual(findMixedEnglishLeaks('啊，是游戏里那个 tp，我earlier缝到车和草坪上去了'), ['earlier']);
  assert.deepEqual(findMixedEnglishLeaks('你actually说得对，但先别急'), ['actually']);
  assert.deepEqual(findMixedEnglishLeaks('这局steam比earlier顺'), ['earlier']);
  assert.equal(lintGroupEnglishLeaks(['正常聊天', '我earlier缝错了']).ok, false);
  assert.deepEqual(lintGroupEnglishLeaks(['正常聊天', '我earlier缝错了']).leaks, ['earlier']);

  // 正常缩写、正常英文句子、带空格外文、URL 与行内代码均不误杀
  assert.equal(lintGroupEnglishLeaks([
    '是游戏里那个 tp，这个 bug 太离谱了',
    '我用 steam 下的，发个 gif 看看',
    'let me check this issue earlier today',
    '这个 API 返回 JSON，status OK',
    '看链接 https://example.com/我earlier缝到',
    '代码里写的 `我earlier缝到` 不算',
    '这把 fps 掉得厉害，gg',
  ]).ok, true);
});
