import test from 'node:test';
import assert from 'node:assert/strict';
import { source, section, loadBlock } from './source-fixture.mjs';

const src = source('bridge.js');
function fixture(send) {
  let clock = 1000;
  const log = [], events = [], timers = [];
  const state = { active: true, allowed: true };
  const ctx = loadBlock(
    section(src, '  const queued = new Map(); // key -> { promptText }[]', '  // 从 DSH settings 读取桥接模式') +
    section(src, '  let flushingQueue = false;', '  const checkDsh ='),
    '{ flushQueue, queued, queueRetries, enqueueForRetry }', {
      cfg: {}, currentMode: 'chat', dshReady: true, isActiveRole: () => state.active,
      modeAllowed: () => state.allowed, isSessionAllowedInCurrentMode: () => state.allowed,
      log: msg => log.push(msg), Date: { now: () => clock },
      setTimeout: (cb, ms) => { const h = { cb, ms }; timers.push(h); return h; },
      clearTimeout: h => { h.canceled = true; },
      deliverPrompt: async (key, prompt, opts) => {
        events.push({ key, prompt, opts });
        return send(events.length, opts);
      },
    });
  const key = 'private:123';
  const put = (...prompts) => ctx.queued.set(key, prompts.map(promptText => ({ promptText, silenceMark: true })));
  return { ...ctx, put, key, events, state, timers, log, tick: ms => { clock += ms; } };
}
test('TARS-028 standby cannot count as delivery, resume accepts exactly once', async () => {
  const f = fixture(n => n === 1 ? { ok: true, skipped: true, standby: true } : { ok: true });
  f.put('1', '2');
  await f.flushQueue();
  assert.equal(f.events.length, 1);
  assert.equal(f.queued.get(f.key).length, 2);
  assert.equal(f.queueRetries.size, 0);
  assert.equal(f.events[0].opts.silenceMark, true);
  assert.ok(!f.log.some(line => /成功 [1-9]/.test(line)));
  f.state.active = false;
  await f.flushQueue();
  assert.equal(f.events.length, 1);
  f.state.active = true;
  await f.flushQueue();
  assert.deepEqual(f.events.map(e => e.prompt), ['1', '1', '2']);
  assert.equal(f.queued.size, 0);
});
test('TARS-028 permanent cancellation and permission loss never generate success', async () => {
  const f = fixture(() => ({ ok: true, skipped: true, beforeRun: true }));
  f.put('old');
  await f.flushQueue();
  assert.ok(!f.log.some(line => /成功 [1-9]/.test(line)));
  assert.equal(f.queued.size, 0);
  f.state.allowed = false;
  f.put('revoked');
  await f.flushQueue();
  assert.equal(f.queued.size, 0);
  assert.equal(f.events.length, 1);
});
test('TARS-028 bounded queue, backoff and reset during outstanding failure', async () => {
  const block = Promise.withResolvers();
  const f = fixture(n => n < 3 ? { ok: false, error: 'offline' } : block.promise);
  f.put('failed', 'later');
  await f.flushQueue();
  assert.equal(f.queueRetries.get(f.key), 1);
  await f.flushQueue();
  assert.equal(f.events.length, 1);
  f.tick(3000);
  await f.flushQueue();
  assert.equal(f.queueRetries.get(f.key), 2);
  f.tick(6000);
  const retry = f.flushQueue();
  await new Promise(resolve => setImmediate(resolve));
  f.queued.delete(f.key);
  block.resolve({ ok: false, error: 'reset' });
  await retry;
  assert.equal(f.queued.size, 0);
  for (let i = 0; i < 53; i++) f.enqueueForRetry(f.key, 'm' + i);
  assert.equal(f.queued.get(f.key).length, 50);
  assert.equal(f.queued.get(f.key)[0].promptText, 'm3');
  assert.ok(f.timers.filter(h => !h.canceled).length <= 1);
});
test('TARS-028 accepted work is not submitted twice on a later reply error', async () => {
  const f = fixture((_, opts) => { opts.onPromptAccepted?.(); throw Error('reply failed'); });
  f.put('once');
  await f.flushQueue();
  assert.equal(f.queued.size, 0);
  assert.ok(f.log.some(l => l.includes('已受理')));
});
