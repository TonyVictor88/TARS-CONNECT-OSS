import test from 'node:test';
import assert from 'node:assert/strict';
import { source, section, loadBlock } from './source-fixture.mjs';

const bridge = source('bridge.js');
const marker = 'synthetic-note-42';

test('TARS-023 blocked TTS fallback records reason classes without snippets', async () => {
  const lines = [];
  let filter = true;
  const part = section(bridge, 'async function degradeVoiceToTextV2(', '// 频次预占（与 send-message');
  const send = loadBlock(part + '\n}', 'degradeVoiceToTextV2', {
    cfg: {}, gateDeny: () => null, isOutboundFilterExemptKey: () => false,
    outboundBlockReason: () => filter ? marker : null,
    recipientCheckOutbound: async () => ({ blocked: true, why: marker }),
    log: line => lines.push(line), appendActivity: line => lines.push(line),
  });
  assert.equal((await send('group:123456', marker)).reason, 'outbound');
  filter = false;
  assert.equal((await send('group:123456', marker)).reason, 'recipient');
  assert.equal(lines.length, 4);
  for (const line of lines) {
    assert.ok(!line.includes(marker) && !line.includes('123456'));
    assert.match(line, /17/);
  }
});

test('TARS-023 delivery, see and moderation logs omit payloads', () => {
  const lines = bridge.split('\n').filter(l =>
    /log\(.*(?:已投递 |\[see\/ask\] |ignored unknown group command|动作闸拦下本轮自动发送|AI 反馈 \()/.test(l));
  assert.ok(lines.length >= 5);
  for (const line of lines) {
    assert.doesNotMatch(line, /(?:promptText|question|answer\.text|cmdText|plain|message)\.(slice|replace)|\$\{key\}/);
  }
});
