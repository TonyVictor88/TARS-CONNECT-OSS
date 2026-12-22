import test from 'node:test';
import assert from 'node:assert/strict';
import { source, section, loadBlock } from './source-fixture.mjs';

const src = source('bridge.js');
function fixture(saved = new Map(), prepare = async () => {}) {
  const cfg = { ownerQQ: '2' };
  const calls = { media: 0, publish: 0, mood: 0, wake: 0, active: true };
  const read = key => {
    if (!saved.has(key)) saved.set(key, { unread: [], recentMessages: [], activeTopics: [] });
    return saved.get(key);
  };
  const noop = () => {}, echo = s => s;
  const block = section(src, '  function appendSocialV2Message(', '  function appendSocialV2Poke(') +
    section(src, '  // QQ 消息 → DSH prompt', '    // 黑话学习素材：只从群聊普通消息进入滚动窗口') + '\n  }\n';
  const { receive, append } = loadBlock(block, '{ receive: handleIncoming, append: appendSocialV2Message }', {
    cfg, getSocialV2State: read, socialV2: { paused: false }, currentMode: 'reserved2',
    convKey: (kind, id) => kind + ':' + id, modeAllowed: () => true, isActiveRole: () => calls.active,
    leaseNoteStandbyDrop: noop, isSessionAllowedInCurrentMode: () => true,
    extractMediaFromSegments: () => [], extractForwardIds: () => [], buildForwardPreviewForContext: async () => '',
    bot: {}, currentAwarenessGear: 'active', isInPreSleepObservationV2: () => false,
    prepareInboundVideos: async (...args) => { calls.media++; await prepare(...args); },
    segmentsToText: async seg => seg[0].data.text, extractLinkCardFromSegments: () => null,
    isQuoteTargetSelf: async () => false, yieldToUserV2: async () => {}, readRoleState: () => ({}),
    pending: new Map(), unreadLimitV2: () => 100, truncateText: echo, truncateTextTail: echo,
    idleHeartbeat: null, ownerProactiveRhythm: null, lowPower: null, isPresenceBusEnabled: () => false,
    selfAdvanceCfgV2: () => ({}), disarmPostFinishObservationV2: noop, trimRecentMessagesV2: noop,
    maybeCompressDiaryV2: noop, saveSocialV2State: noop, sanitizeForwardId: echo,
    publishSuperagentEvent: async () => { calls.publish++; }, selfNickname: '', isDirectedAtAi: () => true,
    appendCrossRoomEvent: noop, redactKnownTokensOnly: echo, feedSlangWindow: noop, noteWorkingMemoryV2: noop,
    noteMoodIncomingV2: () => { calls.mood++; }, evaluateWakeTriggerV2: () => 'msg',
    scheduleWakeV2: () => { calls.wake++; }, appendActivity: noop, log: noop,
  });
  function send(message_id, room = 9, self_id = 77, text = 'hello') {
    return receive('group', room, { group_id: room, self_id, user_id: 3, message_id,
      message: [{ type: 'text', data: { text } }] }, cfg);
  }
  return { read, send, append, calls };
}

test('TARS-024 ID scoped to account and room, concurrent replay before media, reconnect and reload', async () => {
  const state = new Map();
  const f = fixture(state);
  await Promise.all(Array.from({ length: 20 }, () => f.send('A123')));
  await f.send('A123');
  assert.equal(f.read('group:9').unread.length, 1);
  for (const k of ['media', 'publish', 'mood', 'wake']) assert.equal(f.calls[k], 1, k);
  const next = fixture(structuredClone(state));
  await next.send('A123');
  assert.equal(next.calls.publish, 0);
  await next.send('A123', 10);
  await next.send('A123', 9, 88);
  await next.send('B');
  await next.send(null);
  await next.send(null);
  assert.equal(next.read('group:9').unread.length, 5);
  assert.equal(next.read('group:10').unread.length, 1);
});

test('TARS-024 append protects against a repeated stable ID without comparing text', () => {
  const f = fixture();
  for (const id of ['A123', 'A123', 'B']) f.append('group:1', 'fixture', 'same', 'same', false, false, id);
  assert.deepEqual(f.read('group:1').unread.map(m => m.seq), [1, 2]);
});

test('TARS-024 a slow video preserves room order without blocking another room', async () => {
  const slow = Promise.withResolvers();
  const f = fixture(new Map(), async (_, seg) => { if (seg[0].data.text === 'video') await slow.promise; });
  const first = f.send('1', 9, 77, 'video');
  const second = f.send('2');
  await f.send('3', 10);
  assert.equal(f.read('group:10').unread.length, 1);
  slow.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(f.read('group:9').unread.map(m => m.messageId), ['1', '2']);
});

test('TARS-024 preparation failures release reservations, standby during media has no effects', async () => {
  let n = 0;
  const f = fixture(new Map(), async () => {
    if (++n === 1) throw Error('decode');
    if (n === 3) f.calls.active = false;
  });
  await assert.rejects(f.send('a'), /decode/);
  await f.send('a');
  await f.send('b');
  assert.equal(f.calls.publish, 1);
  f.calls.active = true;
  await f.send('b');
  assert.equal(f.calls.publish, 2);
});
