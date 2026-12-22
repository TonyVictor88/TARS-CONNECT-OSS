import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { source, section, loadBlock } from './source-fixture.mjs';
const src = source('bridge.js');
const block = section(src, 'function readJsonSafe(', '/**\n * 读取 config.json')
  + section(src, 'const DIRECT_CHAT_FILE =', '/** 探一下本地 LMC 网关');
const route = section(src, "if (req.method === 'POST' && url.pathname === '/api/direct-chat')", '// ── 面板切模型');
const owner = 'console:owner';

function fixture(data) {
  const store = { data, writable: true, fail: false, calls: 0, wakes: 0, appends: 0, social: 0 };
  const boot = () => loadBlock(block, '({ post: async (body, sendJson) => {const readBody=async()=>body;'
    + route + '}, appendDirectChatMessage, getDirectChatMessages, clearDirectChatMessages })', {
    path, STATE_DIR: '.', log() {},
    fs: { readFileSync() {
      if (store.data == null) throw Object.assign(Error('missing'), { code: 'ENOENT' });
      return store.data;
    } },
    stateWriteAllowed: () => store.writable,
    atomicWriteJson: (file, obj) => {
      store.calls++;
      if (store.fail || store.failAt === store.calls) throw Error('disk full');
      store.data = JSON.stringify(obj);
    },
    req: { method: 'POST' }, url: { pathname: '/api/direct-chat' }, dshReady: true,
    isPresenceBusEnabled: () => false, saveSocialV2State() { store.social++; },
    appendSocialV2Message: () => { store.appends++; }, noteMoodIncomingV2() {},
    scheduleWakeV2: () => { store.wakes++; return { queued: true }; },
    runOwnerSlashCommand: async () => ({ handled: true, reply: 'test' }),
    buildDirectChatPayload: async () => ({ ok: true }),
  });
  const api = boot();
  const post = async body => {
    let reply;
    await api.post(body, (json, status = 200) => { reply = { status, json }; });
    return reply;
  };
  return { store, api, boot, post };
}

for (const kind of ['disk', 'standby', 'bad-json', 'bad-list']) {
  test('direct history rejects ' + kind + ' before any social append, wake or overwrite', async () => {
    const f = fixture(kind === 'bad-json' ? '{' : kind === 'bad-list' ? '{"conversations":{"console:owner":42}}' : null);
    const original = f.store.data;
    f.store.fail = kind === 'disk';
    f.store.writable = kind !== 'standby';
    const result = await f.post({ text: 'hello' });
    assert.equal(result.json.ok, false);
    assert.equal(result.json.recorded, false);
    assert.equal(result.json.queued, false);
    assert.equal(result.status, 503);
    assert.equal(f.store.data, original);
    assert.deepEqual([f.store.wakes, f.store.appends, f.store.social], [0, 0, 0]);
    assert.equal(f.api.appendDirectChatMessage(owner, 'assistant', 'bot', 'local'), null);
    assert.equal(f.store.data, original);
    if (kind.startsWith('bad')) assert.equal(f.store.calls, 0);
    f.store.writable = true;
    f.store.data = null;
    f.store.fail = false;
    const retry = await f.post({ text: 'after' });
    assert.equal(retry.json.ok, true);
    assert.equal(f.boot().getDirectChatMessages(owner).length, 1);
    assert.equal(f.api.getDirectChatMessages(owner)[0].seq, 1);
    assert.equal(f.store.wakes, 1);
  });
}

test('wake persistence failure keeps the true dispatch receipt without inventing history', async () => {
  const f = fixture();
  f.store.failAt = 2;
  const { json } = await f.post({ text: 'hello' });
  assert.equal(json.recorded, true);
  assert.equal(json.queued, true);
  assert.equal(json.wakeRecorded, false);
  assert.equal(f.store.wakes, 1);
  const list = f.boot().getDirectChatMessages(owner);
  assert.equal(list[0].id, json.requestId);
  assert.equal(list[0].wake, undefined);
  assert.deepEqual(f.api.getDirectChatMessages(owner), list);
  const { json: retry } = await f.post({ text: 'next' });
  assert.equal(retry.wakeRecorded, true);
  assert.equal(f.boot().getDirectChatMessages(owner)[1].wake.queued, true);
});

test('clear and failed append do not evict history, command IDs survive reload', async () => {
  const messages = Array.from({ length: 300 }, (_, i) => ({ id: i + '', text: 'test', seq: i + 1 }));
  const original = '\uFEFF' + JSON.stringify({ seq: 300, conversations: { [owner]: messages, 'console:watch': [] } });
  const f = fixture(original);
  f.store.fail = true;
  assert.equal((await f.post({ action: 'clear' })).json.ok, false);
  assert.equal(f.api.appendDirectChatMessage(owner, 'assistant', 'bot', 'late'), null);
  assert.equal(f.store.data, original);
  assert.equal(f.api.getDirectChatMessages(owner)[0].id, '0');
  f.store.fail = false;
  const res = await f.post({ text: '/status' });
  const list = f.boot().getDirectChatMessages(owner);
  assert.equal(res.json.recorded, true);
  assert.equal(res.json.requestId, list.at(-2).id);
  assert.equal(list.length, 300);
  assert.equal(list.at(-2).seq, 301);
  assert.equal((await f.post({ action: 'clear' })).json.ok, true);
  assert.deepEqual(f.boot().getDirectChatMessages(owner), []);
});
