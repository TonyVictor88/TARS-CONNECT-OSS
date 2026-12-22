import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { source, section, loadBlock } from './source-fixture.mjs';

const src = source('bridge.js');
const handler = section(src, "if (req.method === 'POST' && url.pathname === '/api/comm/send' && tokenMatches)",
  "if (req.method === 'GET' && url.pathname === '/api/socialV2/unread')");
function fixture(send, after = () => {}) {
  let clock = 1;
  const cache = new Map(), calls = [], records = [];
  const route = loadBlock('', 'async (body, sendJson) => { const readBody = async () => body; ' + handler + '}', {
    req: { method: 'POST' }, url: { pathname: '/api/comm/send' }, tokenMatches: true, cfg: {},
    isSessionAllowedInCurrentMode: () => true, shouldBlockSilentReply: () => false,
    isOutboundFilterExemptKey: () => true, isDshSuperagentMode: () => false, redactSuperAgentSecrets: String,
    SUPERAGENT_IDEMPOTENCY: cache, SUPERAGENT_IDEMPOTENCY_TTL_MS: 1000, Date: { now: () => clock }, crypto,
    idleHeartbeat: null, ownerProactiveRhythm: null, lowPower: null,
    sendMessagesV2: async (target, list) => {
      calls.push({ target, list });
      if (send) await send(calls.length);
      list.messageIds = ['77'];
      list.deliveries = [{ index: 0, status: 'sent', message_id: '77' }];
      return list;
    },
    recordSentMessagesV2: (key, sent) => { records.push(key); after(sent); },
    getSocialV2State: () => ({}), saveSocialV2State() {}, scheduleReplyCheckV2() {}, log() {},
  });
  async function post(text = 'hello', room = 'group:42', id = 'ticket') {
    let result;
    await route({ room_key: room, text, client_message_id: id }, (data, status = 200) => { result = { data, status }; });
    return result;
  }
  return { post, calls, records, cache, tick: ms => { clock += ms; } };
}

test('TARS-025 share concurrent work before transport, reject conflicts, expire only settled work', async () => {
  const block = Promise.withResolvers();
  const f = fixture(() => block.promise);
  const requests = Array.from({ length: 20 }, () => f.post());
  await new Promise(resolve => setImmediate(resolve));
  f.tick(2000);
  const conflict = f.post('different');
  const joining = f.post();
  await new Promise(resolve => setImmediate(resolve));
  block.resolve();
  const answers = await Promise.all([...requests, joining]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.records.length, 1);
  assert.equal((await conflict).status, 409);
  assert.equal(answers.filter(r => r.data.idempotent_replay).length, 20);
  assert.ok(answers.every(r => r.data.message_id === '77'));
  assert.equal((await f.post()).data.idempotent_replay, true);
  assert.equal((await f.post('changed')).status, 409);
  await f.post('hello', 'group:43');
  assert.equal(f.calls.length, 2);
  f.tick(1001);
  await f.post();
  assert.equal(f.calls.length, 3);
});
test('TARS-025 explicit rejections permit retry, uncertain sends do not silently repeat', async () => {
  for (const unknown of [false, true]) {
    const f = fixture(n => { if (n === 1) throw Object.assign(Error('fixture'), { deliveryUnknown: unknown }); });
    const results = await Promise.all([f.post(), f.post()]);
    assert.ok(results.every(r => r.status === 502));
    assert.equal(f.calls.length, 1);
    const retry = await f.post();
    assert.equal(f.calls.length, unknown ? 1 : 2);
    if (unknown) {
      assert.equal(retry.status, 502);
      assert.equal(retry.data.delivery, 'unknown');
    } else assert.equal(retry.status, 200);
  }
});
test('TARS-025 post-send bookkeeping failure does not duplicate transport', async () => {
  const f = fixture(null, () => { throw Error('accounting'); });
  const r = await f.post();
  assert.equal(r.data.message_id, '77');
  assert.ok(r.data.warning);
  await f.post();
  assert.equal(f.calls.length, 1);
});
test('TARS-025 bounded cache never evicts unfinished requests', async () => {
  const f = fixture();
  for (let i = 0; i < 2000; i++) f.cache.set('x' + i, { at: 1, pending: Promise.resolve() });
  assert.equal((await f.post()).status, 503);
  assert.equal(f.calls.length, 0);
  assert.equal(f.cache.size, 2000);
  assert.equal((await f.post('hello', 'console:watch')).status, 400);
});
