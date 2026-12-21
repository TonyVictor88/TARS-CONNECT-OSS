// W78-2：VIVIAN 全链路提示词与收尾状态机一致性校验（只读，不启动 bridge、不碰运行进程）。
//
// 设计边界：
//   - 只读源码/人格/工具描述，不 import bridge.js（会启动桥进程）。
//   - finish-turn 的沉睡前观察闸用“源码片段 + 假夹具”执行，验证 no_action 400 / acted 200，
//     不是复制一份同义逻辑；片段来自 bridge.js 真实 endpoint。
//   - 不写任何业务文件；失败退出码 1，成功输出 ALL PASS。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (...parts) => path.join(ROOT, ...parts);
const read = (file) => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

const INSTRUCTIONS = P('vivian', 'persona', 'instructions.md');
const PROFILE = P('vivian', 'home', 'profiles', 'vivian', 'cordis.patch.yml');
const SNAPSHOT = P('vivian', 'persona', 'persona-vivian.txt');
const BRIDGE = P('qq-bridge', 'src', 'bridge.js');
const RULES = P('qq-bridge', 'src', 'prompt-rules-v2.js');
const MCP = P('qq-bridge', 'src', 'mcp-snowluma-safe.js');

const instructionsText = read(INSTRUCTIONS);
const profileText = read(PROFILE);
const snapshotText = read(SNAPSHOT);
const bridge = read(BRIDGE);
const rules = read(RULES);
const mcp = read(MCP);

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name} — ${error?.message ?? error}`);
  }
}
function has(haystack, needle, message) {
  assert.ok(haystack.includes(needle), message || `缺少 ${needle}`);
}
function notHas(haystack, needle, message) {
  assert.ok(!haystack.includes(needle), message || `不应包含 ${needle}`);
}
function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').toUpperCase();
}
function instructionsBody(text) {
  const lines = text.split('\n');
  const sep = lines.findIndex((line) => /^---\s*$/.test(line));
  return (sep >= 0 ? lines.slice(sep + 1).join('\n') : text).replace(/^\n+/, '').replace(/\n+$/, '');
}
function profilePrefix(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^(\s*)prefix:\s*(\|-|\||>-|>)\s*$/.test(line));
  assert.ok(start >= 0, 'profile 找不到 prefix 块');
  const indent = lines[start].match(/^\s*/)[0].length;
  let end = start + 1;
  for (; end < lines.length; end += 1) {
    const line = lines[end];
    if (line.trim() === '') continue;
    const childIndent = line.match(/^\s*/)[0].length;
    if (childIndent <= indent) break;
  }
  const childIndent = indent + 2;
  return lines.slice(start + 1, end)
    .map((line) => (line.trim() === '' ? '' : line.slice(Math.min(line.length, childIndent))))
    .join('\n')
    .replace(/\n+$/, '');
}

check('1. 人格三端一致且收尾只认 qq_finish_turn', () => {
  const body = instructionsBody(instructionsText);
  const prefix = profilePrefix(profileText);
  const snapshot = snapshotText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  assert.equal(sha256(body), sha256(prefix), 'instructions 与 profile prefix 不一致');
  assert.equal(sha256(body), sha256(snapshot), 'instructions 与 persona-vivian.txt 不一致');
  has(body, 'qq_finish_turn', '人格必须包含 qq_finish_turn');
  notHas(body, '[SILENT]', '人格正文仍出现 [SILENT]');
  notHas(body, '每轮结束统一用 qq_mark_read', '人格仍把 mark_read 写成每轮收尾');
  notHas(body, '收尾用 mark_read 或 set_wake_config', '人格仍用旧双选收尾');
  assert.ok(!body.includes('四件事你永远不做'), '人格仍写“四件事”');
  assert.ok(!body.includes('17. 【Breeze TTS 2 引擎控权】'), '人格仍有孤立 17. 编号');
});

check('2. bridge lite/full 收尾均使用 qq_finish_turn', () => {
  const lite = bridge.slice(bridge.indexOf('function wakeLiteCloseLineV2'), bridge.indexOf('function dynamicPromptEnabledV2'));
  has(lite, 'qq_finish_turn', 'lite 收尾缺 qq_finish_turn');
  notHas(lite, 'qq_mark_read', 'lite 收尾仍教 qq_mark_read');
  const full = bridge.slice(bridge.indexOf('function buildWakePromptV2'), bridge.indexOf('function buildWakeReminderPromptV2'));
  has(full, 'qq_finish_turn', 'full 分支缺 qq_finish_turn');
  notHas(full, 'qq_mark_read 或 qq_set_wake_config', 'full 分支仍在用旧双选收尾');
  notHas(full, '决定潜水前必须按上面的【沉睡前强制等待】', 'default 分支仍引用可能未注入的段落');
});

check('3. 提示词层不再出现非法工具名 qq_watch_together.start', () => {
  for (const [name, text] of [['bridge.js', bridge], ['prompt-rules-v2.js', rules], ['instructions.md', instructionsText]]) {
    notHas(text, 'qq_watch_together.start', `${name} 仍有 qq_watch_together.start`);
  }
});

check('4. 提示词层不再出现已读乱回/装傻诱导', () => {
  for (const [name, text] of [['bridge.js', bridge], ['prompt-rules-v2.js', rules], ['instructions.md', instructionsText]]) {
    notHas(text, '已读乱回', `${name} 仍有已读乱回`);
    notHas(text, '可以装傻', `${name} 仍有可以装傻`);
  }
});

check('5. MCP 沉睡前 timeoutMs 不再写死 300000', () => {
  notHas(mcp, '沉睡前观察用 messages 并传 300000', 'qq_wait_for_messages 参数仍写死 300000');
  notHas(mcp, '沉睡前观察按推荐值走 120 秒', '旧 120 秒描述仍在（应以 preSleepWaitMs 为准）');
  has(mcp, 'preSleepWaitMs', 'qq_wait_for_messages 描述未引用 preSleepWaitMs');
});

check('6. finish_turn 已接入未完成收尾判据，提醒文案同步', () => {
  has(bridge, 'finishTurnHandledKeys.has(key)', '未完成收尾判据缺 finishTurnHandledKeys');
  const reminder = bridge.slice(bridge.indexOf('function buildWakeReminderPromptV2'), bridge.indexOf('async function sendWakePromptV2'));
  has(reminder, 'qq_finish_turn', '收尾提醒未使用 qq_finish_turn');
  notHas(reminder, '请调用 qq_set_wake_config 设置下一次唤醒条件', '收尾提醒仍在教旧路径');
  const finish = bridge.slice(bridge.indexOf("url.pathname === '/api/socialV2/finish-turn'"), bridge.indexOf("url.pathname === '/api/socialV2/recall'"));
  has(finish, 'pendingWakeKeys.delete(key)', 'finish_turn 成功后未清 pendingWakeKeys');
  has(finish, 'wakeConfigMissCount.delete(key)', 'finish_turn 成功后未清 wakeConfigMissCount');
});

check('7. finish-turn 沉睡前闸：no_action 在潜水态被 400，acted 放行', () => {
  const finish = bridge.slice(bridge.indexOf("url.pathname === '/api/socialV2/finish-turn'"), bridge.indexOf("url.pathname === '/api/socialV2/recall'"));
  const start = finish.indexOf("if (decision === 'no_action' && isSleepingConfigV2(st.wakeConfig) && preSleepWaitBlockedV2(st))");
  assert.ok(start >= 0, 'finish-turn 缺少 A 方案闸门');
  const end = finish.indexOf('let throughSeq = null;', start);
  assert.ok(end > start, '找不到 finish-turn 闸门结束位置');
  const gateCode = finish.slice(start, end);
  const run = new Function('decision', 'st', 'isSleepingConfigV2', 'preSleepWaitBlockedV2', 'sendJson', 'cfg',
    `${gateCode}\nreturn 'passthrough';`);
  const cfg = { socialV2: { wake: { preSleepWaitMs: 120000 } } };
  const st = { wakeConfig: { mode: 'diving' }, lastIncomingAt: Date.now() - 1000 };
  const calls = [];
  const sendJson = (body, status) => calls.push({ body, status });

  const noAction = run('no_action', st, () => true, () => true, sendJson, cfg);
  assert.equal(calls.length, 1, 'no_action 在潜水态应触发闸门');
  assert.equal(calls[0].status, 400, 'no_action 闸门应为 400');
  assert.equal(noAction, undefined, 'no_action 应在本 endpoint 内 return');

  calls.length = 0;
  const acted = run('acted', st, () => true, () => true, sendJson, cfg);
  assert.equal(calls.length, 0, 'acted 不应被闸门拦截');
  assert.equal(acted, 'passthrough', 'acted 应放行');

  calls.length = 0;
  const awake = run('no_action', st, () => false, () => true, sendJson, cfg);
  assert.equal(calls.length, 0, '非潜水态 no_action 不应被拦截');
  assert.equal(awake, 'passthrough', '非潜水态 no_action 应放行');
});

check('8. AUTONOMY_TOOLS_RULE_V2 有真实 import 与注入', () => {
  has(bridge, 'AUTONOMY_TOOLS_RULE_V2', 'bridge 未 import AUTONOMY_TOOLS_RULE_V2');
  has(bridge, 'const autonomyLine =', 'bridge 未构造 autonomyLine');
  has(bridge, 'antiAiLine + autonomyLine', 'full prompt 未拼 autonomyLine');
  has(bridge, 'parts.push(AUTONOMY_TOOLS_RULE_V2)', 'lite prompt 未拼 AUTONOMY_TOOLS_RULE_V2');
  has(rules, 'AUTONOMY_TOOLS_RULE_V2.trimEnd()', 'buildPresetRulesBlock 未搬 AUTONOMY_TOOLS_RULE_V2');
});

check('9. MCP 收尾语义与 A 方案一致', () => {
  has(mcp, '这是旧兼容收尾；新流程优先 qq_finish_turn', 'qq_mark_read 未标旧兼容');
  has(mcp, '不要当成绕过观察的捷径', 'qq_finish_turn 未说明同闸');
  has(mcp, '与 qq_mark_read 同闸', 'qq_finish_turn 未写明同闸');
  notHas(mcp, '等价 qq_mark_read 的收尾用法', 'qq_finish_turn 仍写成等价 mark_read');
});

if (failed > 0) {
  console.error(`W78 校验失败：${failed} 项 FAIL`);
  process.exitCode = 1;
} else {
  console.log('ALL PASS：W78 提示词与收尾状态机一致性校验 9/9');
}
