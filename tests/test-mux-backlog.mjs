import test from 'node:test';
import assert from 'node:assert/strict';
import { muxFixture } from './mux-fixture.mjs';
import { source } from './source-fixture.mjs';

async function drain(it, out = []) {
  for await (const item of it) out.push(item.payload.event?.type ?? item.payload.type);
  return out;
}

test('the bridge can omit redundant chunks without losing full messages, questions or terminal frames', async () => {
  const f = await muxFixture();
  for (let i = 0; i < 20000; i++) f.frame('assistant/chunk', 1, { text: 'x'.repeat(256) });
  f.request('approval/request', 'a');
  f.request('user-questions/request', 'q');
  f.frame('assistant/message', 1);
  f.frame('turn/end', 1);
  const s = f.api.muxQueueStats();
  assert.deepEqual([s.depth, s.skippedChunks], [4, 20000]);
  assert.ok(s.bytes > 0);
  assert.ok(s.oldestWaitMs >= 0);
  assert.doesNotMatch(JSON.stringify(s), /fixture-sid/);
  f.close();
  assert.deepEqual(await drain(f.it), ['approval/requested', 'question/requested', 'assistant/message', 'turn/end']);
  assert.equal(f.api.muxQueueStats().depth, 0);
  assert.match(source('bridge.js'), /api\.events\.mux\(\{ skipAssistantChunks: true \}/);
});

test('ordinary stream clients retain chunks by default', async () => {
  const f = await muxFixture({ skipAssistantChunks: false });
  f.frame('assistant/chunk', 1);
  f.frame('turn/end', 1);
  f.close();
  assert.deepEqual(await drain(f.it), ['assistant/chunk', 'turn/end']);
});

test('slow consumer drains accepted frames before a visible overload and re-follows on reconnect', async () => {
  const f = await muxFixture();
  const { maxFrames } = f.api.muxQueueStats();
  for (let i = 0; i < maxFrames - 1; i++) f.frame('tool/result', 1);
  f.frame('turn/end', 1);
  f.frame('turn/start', 2);
  assert.equal(f.api.muxQueueStats().depth, maxFrames);
  assert.equal(f.api.muxQueueStats().overloads, 1);
  const drained = [];
  await assert.rejects(drain(f.it, drained), { code: 'MUX_OVERLOAD' });
  assert.equal(drained.length, maxFrames);
  assert.equal(drained.at(-1), 'turn/end');
  assert.equal(f.api.muxQueueStats().bytes, 0);
  const next = await f.open();
  f.frame('turn/end', 1);
  f.close();
  assert.deepEqual(await drain(next), ['turn/end']);
  assert.equal(f.api.muxQueueStats().overloads, 1);
});

test('the byte threshold also bounds large frames independently of depth', async () => {
  const f = await muxFixture();
  const { maxBytes } = f.api.muxQueueStats();
  const data = { text: '测'.repeat(80 * 1024) };
  for (let i = 0; i <= Math.ceil(maxBytes / (data.text.length * 3)); i++) f.frame('tool/result', 1, data);
  const s = f.api.muxQueueStats();
  assert.ok(s.depth > 0 && s.depth < s.maxFrames);
  assert.ok(s.bytes <= maxBytes);
  await assert.rejects(drain(f.it), { code: 'MUX_OVERLOAD' });
});
