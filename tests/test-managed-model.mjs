import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { source, section, loadBlock } from './source-fixture.mjs';
import * as api from '../server/data/local/standalone-llm.ts';

const {
  startStandaloneModel: start, stopStandaloneModel: stop, listManagedModels: list,
  resetManagedModels: reset, STANDALONE_MODELS,
} = api;
const managerDeps = loadBlock(section(source('../../server/test-w37-standalone-llm.mjs'),
  'const DIR = ', 'async function test('), 'managerDeps', { STANDALONE_MODELS, path });
const gemma = { model: 'gemma', port: 8085 };
const qwen = { model: STANDALONE_MODELS[0].id, port: 8085 };
function fixture(t, overrides = {}) {
  reset();
  t.after(reset);
  const children = [];
  const deps = managerDeps({
    startupWaitMs: 0, probeHealth: async () => true,
    spawn: () => {
      const child = Object.assign(new EventEmitter(), { pid: 8001 + children.length, kill: () => false });
      children.push(child);
      return child;
    },
    kill: () => false, ...overrides,
  });
  return { deps, children };
}

test('TARS-035 concurrent starts share one result, conflicting reservations never spawn', async (t) => {
  const { deps, children } = fixture(t);
  const jobs = Array.from({ length: 20 }, () => start(gemma, deps));
  const conflict = start(qwen, deps);
  const elsewhere = start({ ...gemma, port: 8090 }, deps);
  const all = await Promise.all(jobs);
  assert.equal((await conflict).ok, false);
  assert.equal((await elsewhere).ok, false);
  assert.equal(children.length, 1);
  assert.ok(all.every((r) => r.ok && r.pid === 8001 && r.port === 8085));
  assert.equal(list().length, 1);
});

test('TARS-035 stop racing probe cancels reservation before spawn, then releases it', async (t) => {
  const { deps, children } = fixture(t);
  const first = start(gemma, deps);
  stop(gemma, deps);
  assert.equal((await first).ok, false);
  assert.equal(children.length, 0);
  assert.equal((await start(gemma, deps)).ok, true);
  assert.equal(children.length, 1);
});

test('TARS-035 failed port inspection never authorizes a spawn', async (t) => {
  const { deps, children } = fixture(t, { probePort: async () => { throw new Error('probe unavailable'); } });
  const result = await start(gemma, deps);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'port_probe_failed');
  assert.equal(children.length, 0);
});

test('TARS-035 health timeout cannot replace a child whose exit has not been observed', async (t) => {
  const { deps, children } = fixture(t, { probeHealth: async () => false, healthTimeoutMs: 0 });
  await start(gemma, deps);
  await api.getStandaloneModelsStatus(deps);
  assert.equal(list()[0].status, 'failed');
  const retry = await start(gemma, deps);
  assert.equal(retry.ok, false);
  assert.equal(children.length, 1);
  children[0].emit('exit', 1);
  assert.equal((await start(gemma, deps)).pid, 8002);
});

test('TARS-035 failed kill retains ownership and prevents duplicate start', async (t) => {
  const { deps, children } = fixture(t);
  assert.equal((await start(gemma, deps)).ok, true);
  for (const kill of [() => false, () => { throw new Error('denied'); }]) {
    const result = stop(gemma, { kill });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'stop_failed');
    assert.equal(list()[0].pid, 8001);
    await start(gemma, deps);
    assert.equal(children.length, 1);
  }
});

test('TARS-035 successful signal requires exit, old child cannot remove a replacement', async (t) => {
  const { deps, children } = fixture(t);
  await start(gemma, deps);
  const requested = stop(gemma, { kill: () => true });
  assert.equal(requested.stopped, 0);
  assert.equal(requested.pending.length, 1);
  assert.equal(list()[0].status, 'stopping');
  assert.equal((await start(gemma, deps)).ok, false);
  children[0].emit('exit', null, 'SIGTERM');
  assert.equal(list().length, 0);
  assert.equal((await start(gemma, deps)).pid, 8002);
  children[0].emit('exit', 0);
  assert.equal(list()[0].pid, 8002);
});

test('TARS-035 exit during health check beats stale health result; never kill an exited PID', async (t) => {
  const { deps, children } = fixture(t, { probeHealth: async () => { children[0].emit('exit', 1); return true; } });
  const result = await start(gemma, deps);
  assert.equal(result.ok, false);
  let kills = 0;
  stop(gemma, { kill: () => { kills++; return true; } });
  assert.equal(kills, 0);
});

test('TARS-035 externally owned model is detached without a signal', async (t) => {
  const { deps, children } = fixture(t, { probePort: async () => true, pidOfPort: () => 55 });
  assert.equal((await start(gemma, deps)).adopted, true);
  let kills = 0;
  assert.equal(stop(gemma, { kill: () => { kills++; return true; } }).stopped, 1);
  assert.equal(kills + children.length + list().length, 0);
});

test('TARS-035 bounded stop returns actual exits, timeout retains ownership for retry', async (t) => {
  const { deps, children } = fixture(t);
  await start(gemma, deps);
  const first = await api.stopStandaloneAndWait(gemma, { kill: () => true, stopWaitMs: 15 });
  assert.equal(first.ok, false);
  assert.equal(first.error, 'stop_timeout');
  assert.equal(list()[0].pid, 8001);
  const again = await api.stopStandaloneAndWait(gemma, {
    kill() { setImmediate(() => children[0].emit('exit', 0)); return true; },
    stopWaitMs: 500,
  });
  assert.equal(again.ok, true);
  assert.equal(again.stopped, 1);
  assert.equal(list().length, 0);
});
