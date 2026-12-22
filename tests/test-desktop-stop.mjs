import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { createDesktopController, buildWin32Script } from '../qq-bridge/src/desktop-control.mjs';
import { createSeeCompanionController } from '../server/data/local/see.ts';

const action = { action: 'wait', ms: 100 };

test('TARS-018 revocation cancels queued work and a running batch, even after re-grant', async () => {
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let calls = 0;
  const c = createDesktopController({
    config: { minActionGapMs: 0 },
    execWin32: async (steps, opts) => {
      calls++;
      ready.resolve();
      await resume.promise;
      const ok = opts?.beforeStep?.() ?? true;
      return { ok, cancelled: !ok, results: steps.slice(0, ok ? 2 : 1) };
    },
  });
  const batch = c.execute({ action: 'batch', steps: [action, action] });
  const queued = c.execute(action);
  await ready.promise;
  c.cancelPending?.();
  resume.resolve();
  assert.equal((await queued).cancelled, true);
  const result = await batch;
  assert.equal(result.cancelled, true);
  assert.equal(result.results.length, 1);
  assert.equal(calls, 1);
  assert.equal((await c.execute(action)).ok, true);
});

test('TARS-018 native protocol handles fragmented output without launching a process', async () => {
  const src = readFileSync(new URL('../qq-bridge/src/desktop-control.mjs', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('function defaultExecWin32'), src.indexOf('export function createDesktopController'));
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stdin: new PassThrough(), stderr: new PassThrough(),
  });
  let script = '', replies = '', n = 0;
  child.stdin.on('data', chunk => { replies += chunk; });
  const fake = (name, args) => { script = args.at(-1); return child; };
  const exec = new Function('spawn', 'buildWin32Script', fn + '\nreturn defaultExecWin32')(fake, buildWin32Script);
  const outcome = exec([action, action], { beforeStep: () => ++n === 1 });
  for (const part of ['TARS_ST', 'EP\r', '\nTARS_STEP\n']) child.stdout.write(part);
  child.stdout.write(Buffer.from(JSON.stringify({ ok: false, cancelled: true, results: [action] })).toString('base64'));
  child.emit('close', 0);
  assert.equal((await outcome).cancelled, true);
  assert.match(script, /ReadLine\(\)/);
  assert.equal(replies, 'go\nstop\n');
});

test('TARS-018 late arm or reset cannot override emergency stop, failed ACK stays visible', async () => {
  const arm = Promise.withResolvers(), reset = Promise.withResolvers();
  const ctrl = createSeeCompanionController({ sidecar: {
    arm: () => arm.promise, emergencyStop: async () => { throw Error('offline'); },
    resetEmergency: () => reset.promise,
  } });
  const pending = ctrl.startPlay({ hwnd: 42 });
  const stop = ctrl.emergencyStop();
  const first = ctrl.getStatus().state;
  arm.resolve({ ok: true });
  assert.equal((await stop).ok, false);
  assert.equal(first, 'emergency_stopped');
  assert.equal((await pending).ok, false);
  const resetResult = ctrl.resetEmergencyStop();
  await ctrl.emergencyStop();
  reset.resolve({ ok: true });
  assert.equal((await resetResult).ok, false);
  assert.equal(ctrl.getStatus().state, 'emergency_stopped');
  assert.equal((await ctrl.ingestDecisionStep({ seq: 1 }, {})).skipped, true);
});

test('TARS-018 UI uses the same stop endpoint for both buttons and hotkeys', () => {
  const ui = readFileSync(new URL('../plugins/see/ui.js', import.meta.url), 'utf8');
  for (const name of ['hotkey_estop', 'controls_dock_estop', 'ui_emergency_stop']) {
    assert.ok(ui.split('\n').some(l => l.includes('triggerUnifiedEmergencyStop(') && l.includes("'" + name + "'")), name);
  }
  assert.doesNotMatch(ui, /已触发.*松开全部|已触发.*释放全部/);
});
