/**
 * W85-A 回归：对话页「模型与会话控制」区重构。
 *
 * 这是源码契约测试（不启动浏览器）：确认旧裸命令行已移除、标签/作用域样式不再压住状态、
 * 命令按语义分组且不重复动作条、输入框填入辅助没有退化成发空命令，并保留主链路接线。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const UI_PATH = new URL('../plugins/chat/ui.js', import.meta.url);
const ui = readFileSync(UI_PATH, 'utf8');
const groupsBlock = ui.slice(ui.indexOf('const COMMAND_GROUPS'), ui.indexOf('const CTRL_CSS'));

test('W85-A：DOM 只用安全 API，不拼 HTML', () => {
  assert.doesNotMatch(ui, /\binnerHTML\b/);
  assert.doesNotMatch(ui, /\bouterHTML\b/);
  assert.doesNotMatch(ui, /document\.write/);
  assert.doesNotMatch(ui, /\beval\s*\(/);
});

test('W85-A：旧「快捷会话命令」裸行与孤立占位已移除', () => {
  assert.doesNotMatch(ui, /readoutRow\(ui,\s*'快捷会话命令'\)/);
  assert.doesNotMatch(ui, /const COMMANDS\s*=/);
  assert.doesNotMatch(ui, /\bcommandRow\b/);
  assert.doesNotMatch(ui, /const value = ui\.el\('span', 'chat-ctrl-value', '—'\)/);
});

test('W85-A：LMC / DSH 标签缩短，状态与标签不再互相压盖', () => {
  assert.match(ui, /readoutRow\(ui, 'LMC \/ DSH'\)/);
  assert.doesNotMatch(ui, /'LMC \(8080\) \/ DSH \(3220\)'/);
  assert.doesNotMatch(ui, /132px/);
  assert.match(ui, /\.chat-ctrl-panel \.chat-ctrl-key/);
  assert.match(ui, /\.chat-ctrl-panel \.chat-ctrl-value/);
  assert.match(ui, /@media \(max-width: 680px\)/);
});

test('W85-A：作用域样式只挂 .chat-ctrl-panel，不污染全局读数板', () => {
  assert.match(ui, /style\.id = 'tars-chat-ctrl-css'/);
  assert.match(ui, /\.chat-ctrl-panel \.chat-ctrl-group/);
  assert.doesNotMatch(ui, /^\.readout\s*\{/m);
  assert.doesNotMatch(ui, /^\.act-bar\s*\{/m);
});

test('W85-A：命令按模型/路由与会话/技能分组，含 /models、/skills 与视觉眼档位', () => {
  assert.ok(groupsBlock.length > 0, 'COMMAND_GROUPS 必须存在');
  for (const token of [
    '/models',
    '/models local',
    '/model se local',
    '/model se cloud',
    '/silent',
    '/active',
    '/skills',
  ]) {
    assert.match(groupsBlock, new RegExp("'" + token.replace(/[/]/g, '\\/') + "'"), '缺少命令 ' + token);
  }
  assert.match(groupsBlock, /title: '模型与路由'/);
  assert.match(groupsBlock, /title: '会话模式与技能'/);
});

test('W85-A：动作条已覆盖的裸命令不再重复', () => {
  assert.doesNotMatch(groupsBlock, /'\/new'/);
  assert.doesNotMatch(groupsBlock, /'\/status'/);
  assert.doesNotMatch(groupsBlock, /'\/model cloud'/);
  assert.doesNotMatch(groupsBlock, /'\/model local'/);
  assert.doesNotMatch(groupsBlock, /'\/model'(?!\s*[,}])/);
});

test('W85-A：/model … 与 /skill … 只填入输入框，不发送空命令', () => {
  assert.match(groupsBlock, /'\/model '/);
  assert.match(groupsBlock, /'\/skill '/);
  assert.match(groupsBlock, /kind: 'fill'/);
  assert.match(ui, /st\.input\.value = value/);
  assert.match(ui, /st\.input\.focus\(\)/);
  assert.match(ui, /只填入输入框，不会立即发送/);
});

test('W85-A：保留动作条、思考强度、发送与附件/陪看主链路', () => {
  for (const token of [
    'actionHost',
    'ctx.actions.render',
    'EFFORTS',
    'switchEffort',
    'sendText',
    '/api/chat/send',
    '/api/chat/model',
    '/api/chat/state',
    'attachSee',
    'fetchSeeContext',
    '/api/see/watch',
    'renderAttachmentsBar',
    'addFilesToComposer',
  ]) {
    assert.ok(ui.includes(token), '缺少接线 ' + token);
  }
});

test('W85-A：按钮可键盘触发，输入框回车发送仍保留', () => {
  assert.match(ui, /node\.addEventListener\('click'/);
  assert.match(ui, /event\.key === 'Enter' \|\| event\.key === ' '/);
  assert.match(ui, /event\.key !== 'Enter' \|\| event\.shiftKey/);
  assert.match(ui, /void sendText\(st, input\.value\)/);
});
