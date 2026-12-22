import test from 'node:test';
import assert from 'node:assert/strict';
import { createLowPowerCore } from '../qq-bridge/src/low-power.mjs';
import { loadBlock, section, source } from './source-fixture.mjs';

function fixture({ passiveOnly = false, capsule = true, localHour = 12 } = {}) {
  const calls = [], notifications = [], logs = [];
  // L0 reads the machine's local quiet hours. Exercise daytime and sleep separately.
  let now = new Date(2026, 2, 10, localHour).getTime(), fail = true;
  const core = createLowPowerCore({
    passiveOnly, now: () => now, setTimeout: () => 0, clearTimeout() {},
    ...(capsule ? { getContinuityCapsule: async () => ({ recentTurns: [] }) } : {}),
    config: { mode: 'vrr', baseURL: 'http://127.0.0.1:8080/v1', model: 'LMC CHAT' },
    readSignals: () => ({}), log: (msg) => logs.push(msg),
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'LMC CHAT' }] });
      if (fail) return new Response('', { status: 503 });
      const content = JSON.stringify({ branch: 'silent', saw: 'test', feeling: 'ok', note: 'test', shouldThink: false });
      return Response.json({ choices: [{ message: { content } }] });
    },
  });
  core.setBrainRouteTakeover({ effective: 'local_lmc', onLmcUnavailable: (reason) => notifications.push(reason) });
  return {
    calls, logs, core, notifications,
    tick: (offline) => { fail = offline; now += 360_000; return core.triggerNow(); },
  };
}

for (const capsule of [true, false]) {
  test('TARS-034 count degraded ticks without choosing a cloud policy, capsule=' + capsule, async () => {
    const { core, calls, notifications, tick } = fixture({ capsule });
    for (let i = 0; i < 3; i++) assert.equal((await tick(true)).degraded, true);
    assert.equal(calls.filter((url) => url.endsWith('/chat/completions')).length, 3);
    assert.ok(calls.every((url) => new URL(url).hostname === '127.0.0.1'));
    assert.equal(notifications.length, 0);
    const status = core.getStatus().brainRouteTakeover;
    assert.equal(status.active, true);
    assert.equal(status.consecutiveDegradedTicks, 3);
    assert.equal(status.effective, 'local_lmc');
    assert.equal((await tick(false)).lmcOnline, true);
    assert.equal(core.getStatus().brainRouteTakeover.consecutiveDegradedTicks, 0);
    await tick(true);
    assert.equal(core.getStatus().brainRouteTakeover.consecutiveDegradedTicks, 1);
    core.setBrainRouteTakeover({ effective: 'local_split' });
    assert.equal(core.getStatus().brainRouteTakeover.consecutiveDegradedTicks, 0);
    assert.equal(core.getStatus().brainRouteTakeover.effective, 'local_split');
    assert.equal(notifications.length, 0);
  });
}
test('TARS-034 the quiet window skips capsule inference without recording a degradation', async () => {
  const { calls, core, notifications, tick } = fixture({ localHour: 2 });
  const result = await tick(true);
  assert.equal(result.skippedByL0, true);
  assert.equal(result.l0.reason, 'quiet_hours');
  assert.equal(calls.filter(url => url.endsWith('/chat/completions')).length, 0);
  assert.equal(core.getStatus().brainRouteTakeover.consecutiveDegradedTicks, 0);
  assert.equal(notifications.length, 0);
});

test('TARS-034 passive-only mode never sends probes, legacy explicit callback remains separate', async () => {
  const { core, calls, notifications, tick } = fixture({ passiveOnly: true });
  assert.equal((await tick(true)).reason, 'bridge_passive_only');
  assert.equal(calls.length, 0);
  assert.equal(core.recordLmcOutcome(false).fallbackTriggered, false);
  assert.equal(core.recordLmcOutcome(false).fallbackTriggered, true);
  assert.equal(notifications.length, 1);
});

test('TARS-034 bridge observes a rejected coordination callback without retrying', async () => {
  const logs = [], requests = [];
  const src = source('bridge.js');
  const block = section(src, 'onLmcUnavailable: (reason) => {', '          });\n          modelSelectionEpoch');
  const callback = loadBlock('', '({' + block + '}).onLmcUnavailable', {
    fetch: async (url, init) => { requests.push({ url, init }); return new Response('', { status: 403 }); },
    log: (...args) => logs.push(args.join(' ')),
  });
  await callback('test');
  await new Promise((r) => setImmediate(r));
  assert.equal(requests.length, 1);
  assert.match(logs.join(' '), /403/);
});
