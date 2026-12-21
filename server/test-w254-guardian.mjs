import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGuardianState,
  evaluateGuardianStep,
  runGuardianPass,
} from '../launcher/guardian.mjs';

test('W254-A: exponential backoff and 5-crash circuit breaker in 10m window', () => {
  const st = createGuardianState([{ id: 'vivian', name: 'vivian-dsh', port: 3220, url: 'http://127.0.0.1:3220/health', restartTarget: 'vivian' }]);
  let now = 1_000_000;

  const s1 = evaluateGuardianStep(st, 'vivian', false, now);
  assert.equal(s1.action, 'restart');
  assert.equal(s1.backoffMs, 2000);

  // Within 2s backoff -> waits
  const w1 = evaluateGuardianStep(st, 'vivian', false, now + 1000);
  assert.equal(w1.action, 'backoff_wait');

  now += 2500;
  assert.equal(evaluateGuardianStep(st, 'vivian', false, now).backoffMs, 5000);
  now += 5500;
  assert.equal(evaluateGuardianStep(st, 'vivian', false, now).backoffMs, 15000);
  now += 15500;
  assert.equal(evaluateGuardianStep(st, 'vivian', false, now).backoffMs, 30000);

  // 5th crash inside 10m trips circuit & sends single alert
  now += 31000;
  const s5 = evaluateGuardianStep(st, 'vivian', false, now);
  assert.equal(s5.action, 'trip_circuit');
  assert.equal(s5.shouldAlert, true);
  assert.equal(st.services.vivian.circuitOpen, true);

  // Subsequent checks remain circuit_open with no repeat alert
  const s6 = evaluateGuardianStep(st, 'vivian', false, now + 5000);
  assert.equal(s6.action, 'circuit_open');
  assert.equal(s6.shouldAlert, false);
});

test('W254-A: runGuardianPass invokes restartFn and notifyFn cleanly', async () => {
  const restarted = [];
  const alerted = [];
  let now = 5_000_000;
  const targets = [{ id: 'bridge', name: 'qq-bridge', port: 3100, url: 'http://127.0.0.1:3100/health', restartTarget: 'bridge' }];
  const st = createGuardianState(targets);

  const deps = {
    targets,
    now: () => now,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    restartFn: async (t) => { restarted.push(t); },
    notifyFn: async (t) => { alerted.push(t.id); },
  };

  for (let i = 0; i < 5; i++) {
    await runGuardianPass(st, deps);
    now += 40_000;
  }
  assert.equal(restarted.length, 4);
  assert.deepEqual(alerted, ['bridge']);
});
