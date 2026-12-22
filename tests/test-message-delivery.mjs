import test from 'node:test';
import assert from 'node:assert/strict';
import { source, section, loadBlock } from './source-fixture.mjs';

const src = source('bridge.js');
export function sender({ android = false, block = false, reply = () => ({ status: 'ok', retcode: 0, data: { message_id: 101 } }) } = {}) {
  const network = [], pending = [], local = [], audits = [];
  const fn = loadBlock([
    'let sendChain = Promise.resolve();',
    section(src, 'function isConsoleChatKey(', 'function directChatSpeaker('),
    section(src, 'async function onebotSend(', '// ── 图片/表情字节解析'),
    section(src, 'function sendMessagesV2(', '// ── TTS 失败')
  ].join('\n'), 'sendMessagesV2', {
    cfg: {}, captureSendGuard: () => () => {}, KNOWN_AGENT_TOKENS: ['test-secret'],
    extractStickerTags: text => ({ text, names: [] }), escapeCqText: s => s, fireInlineStickers() {},
    breakerOpen: () => false, log() {}, noteBreakerFailure() {}, noteBreakerSuccess() {}, sleep: async () => {},
    bridgeSafetySupervisor: { audit: async event => { audits.push(event); return block ? { evalResult: { decision: 'block', reasons: ['test'] } } : {}; } },
    selfNickname: 'assistant', appendDirectChatMessage: (...args) => { local.push(args); return { id: 'dc-' + local.length }; },
    androidQqRef: { enabled: android, enqueue(item) { pending.push(item); return { ok: true, item: { queueId: 'q-' + pending.length } }; } },
    fetch: async (url, opts) => {
      network.push({ url, body: JSON.parse(opts.body) });
      const payload = reply(network.length);
      return { ok: true, status: 200, json: async () => payload };
    }
  });
  return { fn, network, pending, local, audits };
}

test('TARS-026 console keys write once locally on PC and Android', async () => {
  for (const android of [true, false]) {
    const f = sender({ android });
    for (const key of ['console:owner', 'console:watch']) {
      const result = await f.fn(key, ['fixture'], []);
      assert.equal(result.length, 1);
      assert.equal(f.local.at(-1)?.[0], key);
      assert.equal(f.local.at(-1)?.[1], 'assistant');
      assert.equal(f.local.at(-1)?.[3], 'fixture');
    }
    assert.equal(f.local.length, 2);
    assert.equal(f.network.length + f.pending.length, 0);
    assert.equal(f.audits.length, 2);
  }
});
test('TARS-026 only positive numeric QQ recipients reach the selected channel', async () => {
  const f = sender();
  for (const key of ['group:0', 'private:0', 'console:x', 'private:owner', 'group:42:other', 'group:9007199254740992']) {
    await assert.rejects(f.fn(key, ['hello'], []));
  }
  assert.equal(f.network.length, 0);
  await f.fn('group:42', ['hello'], []);
  await f.fn('private:73', ['hello'], []);
  assert.equal(f.network[0].body.group_id, 42);
  assert.equal(f.network[1].body.user_id, 73);
});
test('TARS-031 keep successful IDs and segment positions for first/middle failures', async () => {
  for (const fail of [1, 2]) {
    const f = sender({ reply: i => i === fail ? { status: 'failed', retcode: 400 } :
      { status: 'ok', retcode: 0, data: { message_id: 100 + i } } });
    const messages = ['one', 'two', 'three'];
    await assert.rejects(f.fn('private:1', messages, []), err => {
      const accepted = [1, 2, 3].filter(i => i !== fail);
      assert.deepEqual([...err.sent], accepted.map(i => messages[i - 1]));
      assert.deepEqual(err.sent.messageIds, accepted.map(i => String(100 + i)));
      assert.deepEqual(err.deliveries.map(x => x.index), [0, 1, 2]);
      assert.equal(err.deliveries[fail - 1].status, 'failed');
      assert.equal(err.deliveries[2].message_id, '103');
      assert.equal(JSON.stringify(err.deliveries).includes('three'), false);
      return true;
    });
  }
});
test('TARS-031 distinguish real IDs, queue receipts and local messages', async () => {
  const qq = await sender().fn('private:1', ['text'], []);
  assert.deepEqual(qq.messageIds, ['101']);
  assert.equal(qq.deliveries[0].status, 'sent');
  const pending = await sender({ android: true }).fn('private:1', ['text'], []);
  assert.equal(pending.messageIds?.[0] ?? null, null);
  assert.deepEqual(pending.deliveries[0], { index: 0, status: 'queued', queue_id: 'q-1' });
  const local = await sender().fn('console:owner', ['text'], []);
  assert.deepEqual(local.deliveries[0], { index: 0, status: 'local', local_id: 'dc-1' });
  assert.equal(JSON.stringify(local), '["text"]');
});
test('TARS-031 lost response after dispatch remains unknown', async () => {
  const f = sender({ reply: () => { throw Error('network disconnected'); } });
  await assert.rejects(f.fn('group:1', ['x'], []), err => {
    assert.equal(err.deliveryUnknown, true);
    assert.equal(err.deliveries[0].status, 'unknown');
    return true;
  });
});

test('TARS-026 local delivery still honors chat content checks', async () => {
  for (const [block, text] of [[true, 'normal'], [false, 'test-secret']]) {
    const f = sender({ block });
    await assert.rejects(f.fn('console:owner', [text], []), /监管|令牌/);
    assert.equal(f.local.length + f.network.length + f.pending.length, 0);
  }
});
