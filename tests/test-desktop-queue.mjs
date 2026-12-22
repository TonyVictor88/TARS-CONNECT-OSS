import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createDesktopController } from '../qq-bridge/src/desktop-control.mjs';

const action = { action: 'wait', ms: 100 };
test('TARS-019 parallel calls use FIFO steps and respect the gap after early wake', async () => {
  let now = 0, active = 0, peak = 0;
  const starts = [];
  const c = createDesktopController({
    config: { minActionGapMs: 80 }, clock: () => now,
    sleep: async ms => { now += Math.min(50, ms); },
    execWin32: async () => {
      peak = Math.max(peak, ++active);
      starts.push(now);
      await tick();
      active--;
      return { ok: true };
    },
  });
  const out = await Promise.all(Array.from({ length: 4 }, () => c.execute(action)));
  assert.equal(peak, 1);
  assert.deepEqual(starts, [0, 80, 160, 240]);
  assert.deepEqual(out.map(o => o.step), [1, 2, 3, 4]);
});

test('TARS-019 bounded queue rejects overflow and continues after adapter error', async () => {
  let calls = 0;
  const c = createDesktopController({
    config: { minActionGapMs: 0 }, maxPending: 1,
    execWin32: async () => {
      const first = ++calls === 1;
      await tick();
      if (first) throw new Error('adapter unavailable');
      return { ok: true };
    },
  });
  const results = await Promise.allSettled([c.execute(action), c.execute(action), c.execute(action)]);
  assert.match(results[0].value?.error || '', /adapter unavailable/);
  assert.equal(results[1].value.ok, true);
  assert.equal(results[2].value.busy, true);
  assert.equal(calls, 2);
});

test('TARS-019 recheck authorization when throttle expires', async () => {
  let now = 10, enabled = true, calls = 0;
  const c = createDesktopController({
    config: { minActionGapMs: 80 }, clock: () => now,
    sleep: async ms => { now += ms; enabled = false; },
    canExecute: () => enabled,
    execWin32: async () => { calls++; return { ok: true }; },
  });
  await c.execute(action);
  assert.equal((await c.execute(action)).cancelled, true);
  assert.equal(calls, 1);
});
