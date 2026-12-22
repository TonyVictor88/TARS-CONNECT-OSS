import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { source, section, loadBlock } from './source-fixture.mjs';
import { decideSelfWakeBootAction, decideSelfWakeSleepGate } from '../qq-bridge/src/low-power.mjs';

const src = source('bridge.js');
const block = section(src, '  function normalizeSelfWakeV2(', '  // 一等合法收尾')
  + section(src, '  // W230-D（R1）', '  // W12：崩在半路')
  + section(src, '  function cancelSelfWakeV2(', '  // ── 念头到期');
const key = 'private:12';
function fixture({ delay = 60_000, superagent = false, active = true } = {}) {
  let now = 2_000_000;
  const timers = [], sent = [], saved = [];
  const st = { selfWake: { id: 'one', at: now + delay, version: 1, reason: 'appointment' } };
  const socialV2 = { paused: false, conversations: new Map([[key, st]]) };
  const flags = { active, busy: false };
  const api = loadBlock('let dshReady = false, dshMuxReady = false, currentMode = "chat";\n' + block, [
    '{ ready: (mode="reserved2", connected=true) => { currentMode = mode; dshReady = true; dshMuxReady = connected; restoreSelfWakesOnBootV2(); },',
    'cancel() { st.selfWake = null; cancelSelfWakeV2(key); }, schedule: () => scheduleSelfWakeTimerV2(key, st.selfWake) }',
  ].join('\n'), {
    Date: class extends Date { static now() { return now; } }, cfg: { socialV2: {}, ownerQQ: '12' },
    socialV2, key, st, crypto, log() {}, decideSelfWakeBootAction, decideSelfWakeSleepGate,
    isSessionAllowedInCurrentMode: () => true, getSocialV2State: () => st, isActiveRole: () => flags.active,
    isConversationBusyV2: () => flags.busy, isDshSuperagentMode: () => superagent,
    normalizeLowPowerConfig: () => ({}), isNightHour: () => false, readRoleState: () => ({}),
    lowPower: null, saveSocialV2State: () => saved.push(st.selfWake),
    publishSuperagentEvent: async (_, msg) => { sent.push(msg.kind); },
    sendWakePromptV2: async () => { sent.push('prompt'); },
    setTimeout: (fn, ms) => { const timer = { fn, ms, at: now + ms }; timers.push(timer); return timer; },
    clearTimeout: timer => { timer.cancelled = true; },
  });
  return { ...api, sent, timers, saved, st, flags, socialV2, fire(timer) { now = timer.at; timer.fn(); } };
}

test('TARS-036 restore only after mode, stream and active role, repeated reconciliation is idempotent', () => {
  const f = fixture({ active: false });
  assert.equal(f.timers.length, 0);
  f.ready();
  f.flags.active = true;
  f.ready('chat'); f.ready('reserved2', false);
  assert.equal(f.timers.length, 0);
  f.ready(); f.ready();
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].ms, 60000);
  f.fire(f.timers[0]); f.fire(f.timers[0]);
  assert.deepEqual(f.sent, ['prompt']);
  f.ready();
  assert.equal(f.timers.length, 1);
});
test('TARS-036 cancellation, replacement and stale callbacks never consume new reminders', () => {
  const f = fixture();
  f.ready();
  f.st.selfWake = { id: 'two', version: 2, at: 2_120_000, reason: 'next' };
  f.schedule();
  f.fire(f.timers[0]);
  assert.equal(f.st.selfWake.id, 'two');
  f.cancel();
  f.fire(f.timers[1]); f.ready();
  assert.deepEqual(f.sent, []);
  assert.equal(f.timers.length, 2);
});
test('TARS-036 demotion or lost mux preserves intent; late reminders and pause resume obey cutoff', () => {
  const f = fixture({ delay: -3000 });
  f.socialV2.paused = true;
  f.ready();
  assert.equal(f.timers.length, 0);
  f.socialV2.paused = false;
  f.ready();
  assert.equal(f.timers[0].ms, 10000);
  f.flags.active = false;
  f.fire(f.timers[0]);
  assert.equal(f.st.selfWake.id, 'one');
  f.flags.active = true;
  f.ready(); f.ready('reserved2', false);
  f.fire(f.timers[1]);
  assert.equal(f.sent.length, 0);
  f.ready();
  f.fire(f.timers[2]);
  assert.equal(f.sent.length, 1);
  const old = fixture({ delay: -1800001 });
  old.ready();
  assert.equal(old.st.selfWake, null);
  assert.deepEqual(old.saved, [null]);
});
test('TARS-036 sleep and busy gates re-arm once; superagent emits one scheduled event', () => {
  const f = fixture({ superagent: true });
  f.st.wakeConfig = { sleepUntil: new Date(2_080_000).toISOString() };
  f.ready();
  f.fire(f.timers[0]);
  assert.equal(f.timers[1].ms, 20000);
  f.flags.busy = true;
  f.fire(f.timers[1]);
  assert.equal(f.timers[2].ms, 30000);
  f.flags.busy = false;
  f.fire(f.timers[2]);
  assert.deepEqual(f.sent, ['selfWake']);
});
test('TARS-036 actual DSH and mux callbacks in either order restore once, then re-arm on promotion', async () => {
  const open = section(src, '        const onOpen = () => {\n          dshMuxReady', '        for await (const envelope of api.events.mux');
  const watcher = section(src, '  let dshReady = false;', '  const queued = new Map();')
    + section(src, '  const checkDsh =', '  // ── SnowLuma 上游健康')
    + section(src, 'function leaseApplyRole(', '/** 访问 peers')
    + section(src, '  leaseRuntime.onRoleChange = (role)', '  initRoleLease(cfg, consoleServer.bridgeToken);');
  for (const order of ['mode-first', 'mux-first']) {
    const st = { selfWake: { id: 'task', at: Date.now() + 60000, version: 3 } };
    const cfg = { socialV2: {} }, leaseRuntime = { role: 'active', generation: 1 };
    const timers = [];
    const f = loadBlock(block + watcher + open + "\nfunction refreshMode() { currentMode = 'reserved2'; } async function refreshPresetList() {}", '{checkDsh, onOpen, leaseApplyRole}', {
      leaseRuntime, isActiveRole: () => leaseRuntime.role === 'active', cfg, log() {},
      socialV2: { conversations: new Map([[key, st]]) }, crypto, decideSelfWakeBootAction,
      api: { settings: { describe: async () => ({}) } }, unwrap: r => r,
      setupSleepTimerV2() {}, scheduleProactiveCheckV2() {}, reconcileSessionPolicies() {},
      isSessionAllowedInCurrentMode: () => true, getSocialV2State: () => st,
      setTimeout: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
      clearTimeout: timer => { timer.cancelled = true; },
      queued: new Map(), slangWindows: new Map(), flushQueue: async () => {},
      archiveStaleSlangSessionsOnce: async () => {},
    });
    if (order === 'mux-first') f.onOpen();
    await f.checkDsh();
    if (order === 'mode-first') f.onOpen();
    f.onOpen();
    assert.equal(timers.length, 1);
    f.leaseApplyRole('standby');
    assert.equal(timers[0].cancelled, true);
    f.leaseApplyRole('active');
    assert.equal(timers.length, 2);
    timers[0].fn();
    assert.equal(st.selfWakeTimer, timers[1]);
  }
});

test('TARS-036 production hooks restore after boot, mode, resume, mux and lease changes', () => {
  for (const [from, until] of [
    ['  const checkDsh =', '  function startDshWatch()'],
    ["url.pathname === '/api/mode')", "url.pathname === '/api/role')"],
    ["url.pathname === '/api/socialV2/activity')", "url.pathname === '/api/socialV2/reset')"],
    ['  async function pumpMux()', '          const frame = envelope.payload;'],
    ['  // 角色租约：端口已占住', '  // SnowLuma 尚未就绪'],
  ]) assert.match(section(src, from, until), /restoreSelfWakesOnBootV2/);
  assert.match(section(src, 'function leaseApplyRole(', '/** 访问 peers'), /onRoleChange/);
});
