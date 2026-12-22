import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { source, section, loadBlock } from './source-fixture.mjs';

const src = source('bridge.js');
const createTurnCollector = loadBlock(section(source('dsh-client.js'), 'export function createTurnCollector(', '/** 从 assistant'), 'createTurnCollector');
function fixture() {
  const snapshots = [], bindings = [], outputs = [];
  const env = {
    crypto, createTurnCollector, ACTIVE_TURN_CONTEXT_TTL_MS: 600000, log() {}, mdToPlain: s => s,
    turnRequestQueue: new Map(), turnContextByTurnId: new Map(), activeTurnContextBySid: new Map(),
    activeSessionEntryKey: new Map(), v2TurnStartAt: new Map(), collectors: new Map(),
    sendToolSucceededSessions: new Set(), pendingSendToolCalls: new Map(), toolCallNames: new Map(),
    consoleTurns: new Map(), turnLeaseNoted: new Set(), markAutonomousTurnEndV2() {},
    appendToolLog() {}, sanitizeToolArgs: s => s, isSendToolName: () => false, isOutboundActionToolName: () => false,
    parseSubagentActivationResult: () => ({ subagentId: 'sub' }),
    recordSubagentBindingAndSyncModelV2: async data => bindings.push(data.roomKey),
    persistActiveTurnContextSnapshot: () => snapshots.push([...env.activeTurnContextBySid.values()].map(c => c.turnId))
  };
  const functions = section(src, '  function isRelayKindV2(', '  function isCurrentRoutedSession(') +
    section(src, '  function trackTurnEvent(', '  async function pumpMux()') +
    'async function pump(frames, key) { for (const frame of frames) { ' +
    section(src, "            if (frame.event.type === 'tool/call') {", '              // 回合正常完成 =') +
    'outputs.push(ended.text); } } }';
  const api = loadBlock(functions, '{ enqueueTurnRequest, bindTurnContextById, bindTurnContextOnStart, ' +
    'resolveActiveTurnContext, clearTurnContext, trackTurnEvent, pump }', { ...env, outputs });
  const start = (turn, key, extra = {}) => {
    const req = api.enqueueTurnRequest('s', { originKey: key, ...extra });
    api.bindTurnContextById('s', turn, req);
    api.bindTurnContextOnStart('s', turn);
    api.trackTurnEvent('s', { type: 'turn/start', data: { turn } });
    return req;
  };
  const frame = (type, turn, data) => ({ sessionId: 's', event: { type, data: { turn, ...data } } });
  const end = turn => frame('turn/end', turn, { reason: { kind: 'completed' } });
  return { ...api, ...env, start, end, frame, snapshots, bindings, outputs };
}

test('TARS-030 old end and repeated start preserve a newer pointer and exact matching', () => {
  const f = fixture();
  f.start(1, 'group:1');
  f.start(2, 'group:2');
  f.clearTurnContext('s', 1);
  f.bindTurnContextOnStart('s', 2);
  assert.equal(f.resolveActiveTurnContext('s')?.stateKey, 'group:2');
  assert.equal(f.resolveActiveTurnContext('s', 1), null);
  assert.deepEqual(f.snapshots.at(-1), [2]);
  f.clearTurnContext('s', 2);
  assert.equal(f.turnContextByTurnId.size + f.activeTurnContextBySid.size, 0);
});

test('TARS-030 real collector retains text from the overlapping turn', () => {
  const f = fixture();
  f.start(1, 'group:1');
  f.start(2, 'group:2');
  f.trackTurnEvent('s', f.frame('assistant/message', 2, { message: { content: [{ type: 'text', text: 'reply' }] } }).event);
  f.trackTurnEvent('s', f.end(1).event);
  assert.equal(f.collectors.get('s')?.size(), 1);
  assert.equal(f.trackTurnEvent('s', f.end(2).event).ended.text, 'reply');
  assert.equal(f.collectors.size, 0);
});

test('TARS-030 late tool results stay with the request that initiated the call', async () => {
  const f = fixture();
  f.start(1, 'group:1');
  await f.pump([f.frame('tool/call', 1, { name: 'delegate', callId: 'a' })], 'group:1');
  f.start(2, 'group:2');
  const result = f.frame('tool/result', undefined, { message: { source: { callId: 'a' }, content: [{ text: 'ok' }] } });
  await f.pump([result, result], 'group:2');
  assert.deepEqual(f.bindings, ['group:1']);
});

test('TARS-030 a queued RPC receipt does not preempt the running event stream', () => {
  const f = fixture();
  f.start(1, 'group:1');
  const queued = f.enqueueTurnRequest('s', { originKey: 'group:2' });
  f.bindTurnContextById('s', 2, queued);
  assert.equal(f.resolveActiveTurnContext('s')?.turnId, 1);
  f.bindTurnContextOnStart('s', 2);
  assert.equal(f.resolveActiveTurnContext('s')?.turnId, 2);
  f.bindTurnContextOnStart('s', 1);
  assert.equal(f.resolveActiveTurnContext('s')?.turnId, 2);
});

test('TARS-030 old end leaves newer collector, markers and text intact', async () => {
  const f = fixture();
  f.start(1, 'group:1');
  f.start(2, 'group:2');
  f.v2TurnStartAt.set('s', 22);
  f.sendToolSucceededSessions.add('s');
  await f.pump([f.end(1)], 'group:2');
  assert.equal(f.resolveActiveTurnContext('s')?.turnId, 2);
  assert.equal(f.v2TurnStartAt.get('s'), 22);
  assert.ok(f.sendToolSucceededSessions.has('s'));
  assert.equal(f.collectors.get('s').size(), 1);
  assert.equal(f.outputs.length, 0);
});

test('TARS-030 a claimed console end releases the exact context and tool state', async () => {
  const f = fixture();
  f.start(3, 'console:owner', { kind: 'console', consoleRequestId: 'req' });
  let replies = 0;
  f.consoleTurns.set('console:owner', { turn: 3, requestId: 'req', resolve() { replies++; } });
  f.v2TurnStartAt.set('s', 1);
  f.toolCallNames.set('s', new Map());
  await f.pump([f.end(3)], 'console:owner');
  assert.equal(replies, 1);
  assert.deepEqual(f.outputs, []);
  for (const map of [f.turnRequestQueue, f.activeTurnContextBySid, f.turnContextByTurnId, f.collectors, f.toolCallNames, f.v2TurnStartAt]) {
    assert.equal(map.size, 0);
  }
});
