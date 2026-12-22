import test from 'node:test';
import assert from 'node:assert/strict';
import { source, section, loadBlock } from './source-fixture.mjs';
import { withImports, postJson } from './isolated-modules.mjs';
const src = source('bridge.js');

const route = section(src, "if (req.method === 'POST' && url.pathname === '/api/direct-chat')", '// ── 面板切模型');
const scheduler = section(src, '  function scheduleWakeV2(', '  /**\n   * 回合结束后补发');
function fixture({ mode = 'reserved2', ready = true, paused = false, enabled = true, superagent = false, busy = false } = {}) {
  const timer = [], history = [], wake = [];
  const st = { lastUnreadSeq: 0 };
  const send = loadBlock(scheduler, 'async (body, sendJson) => { const readBody = async () => body; ' + route + '}', {
    currentMode: mode, dshReady: ready, cfg: { socialV2: { enabled } }, socialV2: { paused },
    req: { method: 'POST' }, url: { pathname: '/api/direct-chat' }, DIRECT_CHAT_KEYS: ['console:owner', 'console:watch'],
    isDshSuperagentMode: () => superagent, isActiveRole: () => true,
    isSessionAllowedInCurrentMode: () => true, isPresenceBusEnabled: () => false, saveSocialV2State() {},
    appendDirectChatMessage: (key, role, speaker, text) => {
      const msg = { id: 'dc-' + history.length, key, role, text }; history.push(msg); return msg;
    },
    runOwnerSlashCommand: async () => ({ handled: true, reply: 'command output' }),
    getSocialV2State: () => st, appendSocialV2Message: () => { st.lastUnreadSeq++; },
    saveDirectChatStore() { return true; }, noteMoodIncomingV2() {}, isHighPriorityWakeReason: () => true,
    clearLowPriorityWakeablesV2() {}, isConversationBusyV2: () => busy, wakePriorityV2: () => 0,
    pendingWakeTriggerV2: () => ({}), busyReasonV2: () => 'test',
    isConsoleChatKey: () => true, cancelReplyCheckV2() {}, log() {},
    setTimeout: (fn, ms) => { timer.push({ fn, ms }); return { unref() {} }; },
    buildDirectChatPayload: async () => ({ ok: true, messages: history }),
    sendWakePromptV2: async (key, reason) => { wake.push({ key, reason }); }
  });
  const post = async (text = 'hello', key = 'console:owner') => {
    let result;
    await send({ text, key }, (data, status = 200) => { result = { status, data }; });
    return result;
  };
  return { post, timer, history, wake, st };
}
for (const [name, opts] of [['paused', { paused: true }], ['disabled', { enabled: false }], ['mode', { mode: 'chat' }]]) {
  test('TARS-029 recorded without scheduling — ' + name, async () => {
    const f = fixture(opts);
    const r = await f.post();
    assert.equal(r.status, 200);
    assert.equal(r.data.queued, false);
    assert.equal(r.data.recorded, true);
    assert.equal(r.data.wake.reason, name);
    assert.equal(r.data.wakeRecorded, true);
    assert.equal(f.history[0].wake.reason, name);
    assert.equal(r.data.requestId, f.history[0].id);
    assert.equal(f.history.at(-1).role, 'system');
    assert.equal(f.timer.length, 0);
  });
}
test('TARS-029 owner and watch schedule and merge, superagent has its own route', async () => {
  for (const opts of [{}, { mode: 'chat', superagent: true }]) {
    for (const key of ['console:owner', 'console:watch']) {
      const f = fixture(opts);
      const first = await f.post('hello', key);
      const second = await f.post('again', key);
      assert.equal(first.data.queued, true);
      assert.equal(first.data.wake.status, 'scheduled');
      assert.equal(second.data.wake.status, 'merged');
      assert.equal(f.timer.length, 1);
      assert.equal(f.timer[0].ms, 500);
      f.timer[0].fn();
      assert.deepEqual(f.wake, [{ key, reason: 'direct_chat' }]);
    }
  }
});
test('TARS-029 busy work is observable and commands remain independent of DSH', async () => {
  const f = fixture({ busy: true });
  const r = await f.post();
  assert.equal(r.data.wake.status, 'waiting');
  assert.equal(f.st.pendingWakeReasons.length, 1);
  assert.equal(f.timer.length, 0);
  const off = fixture({ ready: false, paused: true });
  assert.equal((await off.post('/models')).data.kind, 'command');
  const offline = await off.post();
  assert.equal(offline.status, 503);
  assert.equal(offline.data.queued, false);
  assert.equal(offline.data.recorded, true);
});

test('TARS-029 panel → plugin → bridge returns the recorded wake reason', async (t) => {
  const f = fixture({ paused: true });
  const routes = new Map();
  await withImports({
    '/server/config.ts': 'export const BRIDGE_CONFIG = "absent-chat-fixture/config.json";',
    '/server/probe.ts': 'export const probeTcp = () => false;',
  }, async () => {
    const plugin = (await import('../plugins/chat/index.ts')).default;
    plugin.register({
      addRoute: (_, path, handler) => routes.set(path, handler),
      json: (res, status, data) => { res.status = status; res.data = data; },
    });
  });
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { text, key } = JSON.parse(init.body);
    const { data, status } = await f.post(text, key);
    return Response.json(data, { status });
  });
  const st = { input: { value: 'hello' }, sendBtn: {}, attachments: [] };
  const ui = source('../../plugins/chat/ui.js');

  const send = loadBlock(section(ui, 'async function postChatWrite(', 'function setStatus(')
    + section(ui, 'async function sendText(', 'async function switchTargetModel('), 'sendText', {
    PLUGIN_ID: 'chat', SEND_TIMEOUT_MS: 1000, decorateOutgoing: (_, text) => text,
    setStatus: (_, status) => { st.status = status; }, renderAttachmentsBar() {},
    applyServerMessages: (_, list) => { st.messages = list; }, loadState() {},
    postWithWriteGate: async (_, opts) => {
      assert.equal(opts.buttonEl, st.sendBtn);
      const res = await postJson(routes.get(opts.url), opts.url, opts.body);
      assert.equal(res.status, 200);
      assert.equal(res.data.requestId, f.history[0].id);
      assert.equal(res.data.queued, false);
      return { ok: true, data: res.data };
    },
  });
  await send(st, st.input.value);
  assert.match(ui, /st\.sendBtn\s*=\s*sendBtn/);
  assert.equal(st.sending, false);
  assert.equal(st.messages[0].wake.reason, 'paused');
  assert.match(st.status, /已暂停/);
  assert.equal(f.timer.length, 0);
});
