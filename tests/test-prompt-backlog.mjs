import test from 'node:test';
import assert from 'node:assert/strict';
import { createPromptQueue } from '../qq-bridge/src/prompt-queue.js';
import { source, section, loadBlock } from './source-fixture.mjs';

function slow({ limits, priority } = {}) {
  const gate = Promise.withResolvers();
  let time = 10;
  const seen = [];
  const q = createPromptQueue({
    deliver: async (k, text) => { seen.push([k, text]); if (text === 'fail') throw new Error('offline'); await gate.promise; return text; },
    priority: priority ?? (o => o.priority === 'high'), now: () => time, ...limits,
  });
  return { q, seen, tick: ms => { time += ms; }, finish: gate.resolve };
}

test('a stalled delivery has a per-key and total budget without eviction or leaking keys', async () => {
  const { q, tick, finish, seen } = slow({ limits: { perKey: 2, total: 3 } });
  const a = q.enqueue('sensitive sid', 'a', { originKey: 'group:342' });
  const b = q.enqueue('sensitive sid', '中', { originKey: 'group:343' });
  tick(77);
  assert.throws(() => q.enqueue('sensitive sid', 'z', { priority: 'high' }), { statusCode: 429, code: 'PROMPT_QUEUE_FULL' });
  const c = q.enqueue('room-b', 'b', { media: [{ buffer: Buffer.alloc(7) }] });
  assert.throws(() => q.enqueue('room-c', 'c', {}), { statusCode: 429 });
  const x = q.snapshot();
  assert.deepEqual([x.waiting, x.running, x.rejected, x.oldestWaitMs, x.byQueue.length], [1, 2, 2, 77, 2]);
  assert.ok(x.bytes >= 12);
  assert.equal(x.byQueue[0].oldestWaitMs, 77);
  assert.doesNotMatch(JSON.stringify(x), /sensitive|group:|room-b/);
  assert.deepEqual(seen, [['group:342', 'a'], ['room-b', 'b']]);
  finish();
  assert.deepEqual(await Promise.all([a, b, c]), ['a', '中', 'b']);
  assert.deepEqual(seen.at(-1), ['group:343', '中']);
  assert.equal(q.snapshot().bytes, 0);
  assert.equal(q.snapshot().byQueue.length, 0);
});

test('limits include queued media, release on throw, reset and late completion', async () => {
  const { q, finish } = slow({ limits: { maxBytes: 128 } });
  assert.throws(() => q.enqueue('a', 'ok', { media: [{ nested: { b64: 'x'.repeat(128) } }] }), { statusCode: 429 });
  assert.equal(q.get('a'), undefined);
  await assert.rejects(q.enqueue('a', 'fail', {}), /offline/);
  const first = q.enqueue('a', 'live', {});
  const second = q.enqueue('a', 'canceled', {});
  q.drain('a', 'reset');
  await assert.rejects(second, /reset/);
  assert.equal(q.snapshot().bytes, 4);
  const next = q.enqueue('a', 'new', {});
  const later = q.enqueue('a', 'canceled', {});
  q.drainAll('mode change');
  await assert.rejects(later, /mode change/);
  finish();
  await Promise.all([first, next]);
  assert.equal(q.snapshot().bytes, 0);
  assert.equal(q.snapshot().running, 0);
});

test('bridge maps aliases to one queue and preserves priority, order, origin and incoming watermark', async () => {
  const src = source('bridge.js');
  const gate = Promise.withResolvers(), events = [];
  const state = { sessions: { a: 'main', b: 'main' } };
  const socialV2 = { conversations: new Map([['b', { lastIncomingAt: 123 }]]) };
  const f = loadBlock(
    section(src, '  const promptScheduler =', '  // console 直通：') +
    section(src, '  function promptQueueKey(', '  // ── console 直通通道'),
    '({ deliverPrompt, promptScheduler })', {
      createPromptQueue, state, socialV2, canonicalV2Key: k => k, superAgentTeamEnabled: () => false,
      aliasEnabled: () => true, deliverPromptNow: async (key, text, opts) => {
        events.push([key, text, opts.enqueuedIncomingAt]); await gate.promise;
      },
    });
  const all = [f.deliverPrompt('a', 'first'), f.deliverPrompt('a', 'normal'),
    f.deliverPrompt('b', 'private', { wakeReason: 'private' }), f.deliverPrompt('a', 'console', { consoleTurn: true })];
  socialV2.conversations.get('b').lastIncomingAt = 456;
  assert.equal(f.promptScheduler.snapshot().byQueue.length, 1);
  gate.resolve();
  await Promise.all(all);
  assert.deepEqual(events, [['a', 'first', undefined], ['b', 'private', 123], ['a', 'console', undefined], ['a', 'normal', undefined]]);
});

test('notification intake stays local and refused wakes do not consume the throttle slot', async () => {
  const src = source('bridge.js');
  const attempts = [], replies = [], androidWakeLast = new Map();
  const route = section(src, "        if (req.method === 'POST' && url.pathname === '/api/phone/notify')", '        // ── 通知缓冲只读查询');
  let full = true;
  const invoke = loadBlock(
    section(src, 'function handleQqNotifyBody(', '/**\n * 把通用上报结构') +
    section(src, 'function handleCommInboundEvent(', '/** 三种唤醒判据'),
    'async bodyIn => {\nconst readBody = async () => bodyIn;\n' + route + '\n}', {
      cfg: { ownerQQ: 123 }, req: { method: 'POST' }, url: { pathname: '/api/phone/notify' },
      sendJson: value => replies.push(value), log() {}, ANDROID_QQ_PKG: 'qq', ANDROID_WAKE_THROTTLE_MS: 30000,
      androidWakeLast, qqNotifyBodyFromGeneric: v => v, buildAndroidNotifyPrompt: () => 'test',
      STATE_DIR: '.', path: { join: () => 'mock' }, readJsonSafe: () => ({}), atomicWriteJson() {},
      normalizePhoneNotify: v => v, pushPhoneNotify: () => ({ stored: true }), phoneNotifyRules: () => ({}),
      phoneNotifyWakeReason: () => 'app', buildPhoneNotifyPrompt: () => 'test',
      deliverPromptNow: async () => attempts.push('unbounded'),
      enqueuePrompt(k, text, opts) {
        if (full) throw Object.assign(new Error('full'), { code: 'PROMPT_QUEUE_FULL' });
        attempts.push([k, opts.source]);
        return Promise.resolve();
      },
    });
  for (const pkg of ['qq', 'generic']) await invoke({ pkg, name: 'test' });
  assert.deepEqual(replies.map(r => r.woken), [false, false]);
  assert.equal(androidWakeLast.size, 0);
  full = false;
  for (const pkg of ['qq', 'generic', 'generic']) await invoke({ pkg, name: 'test' });
  assert.deepEqual(attempts, [['private:123', 'android_notify'], ['private:123', 'phone_notify']]);
  assert.equal(replies.at(-1).woken, 'throttled');
  assert.match(src, /handleCommInboundEvent\(evt, \{ cfg, deliverPromptNow: enqueuePrompt \}\)/);
});

test('delegating to a full queue never reports a successful dispatch', () => {
  const src = source('bridge.js');
  const route = section(src, '          const prompt = ', '          return;\n        }\n        // 她自己调情绪');
  const part = route.slice(route.lastIndexOf('          const prompt = '));
  const replies = [];
  loadBlock(part, 'undefined', {
    enqueuePrompt() { throw Object.assign(new Error('full'), { code: 'PROMPT_QUEUE_FULL' }); },
    deliverPrompt: async () => {}, log() {}, targetGroup: 'group:123', instruction: 'test', callerKey: 'console',
    sendJson: (body, status) => replies.push({ body, status }),
  });
  assert.equal(replies[0].status, 429);
  assert.equal(replies[0].body.dispatched, false);
  assert.equal(replies.length, 1);
});

test('2000 competing prompts have explicit outcomes, waiting payloads are bounded', async () => {
  const { q, finish } = slow();
  const waiters = [];
  for (let i = 0; i < 2000; i++) {
    try { waiters.push(q.enqueue('room', 'x'.repeat(4096) + i, {})); }
    catch (e) { assert.equal(e.code, 'PROMPT_QUEUE_FULL'); }
  }
  const s = q.snapshot();
  assert.equal(s.waiting, 49);
  assert.equal(s.rejected, 1950);
  assert.ok(s.bytes <= 50 * 4100);
  finish();
  assert.equal((await Promise.all(waiters)).length, 50);
  assert.equal(q.snapshot().bytes, 0);
});
