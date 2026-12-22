import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as api from '../server/data/local/brain-route.ts';
import { withImports } from './isolated-modules.mjs';

const drain = () => new Promise((resolve) => setImmediate(resolve));
function setup(t, fetchImpl, local = false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-poll-'));
  const deps = { fetchImpl, stateFilePath: path.join(dir, 'route.json'), configFilePath: path.join(dir, 'config.json') };
  if (local) api.writeBrainRouteState({
    ...api.defaultBrainRouteRecord(), effective: 'local_lmc', desired: 'local_lmc', state: 'LOCAL_LMC_ACTIVE',
  }, deps);
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const monitor = api.createBrainRouteMonitor(deps, assert.fail);
  t.after(() => monitor.dispose());
  const tick = async (ms) => { t.mock.timers.tick(ms); await drain(); };
  return { monitor, deps, tick };
}

test('TARS-033 production plugin GET returns within budget even while the first probe stalls', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-plugin-'));
  const routes = new Map();
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const plugin = await withImports({
    '/server/plugins/write-gate.ts': 'export const handleWrite=()=>{throw new Error("unexpected write")}',
    '/server/data/local/brain-route.ts': [
      'import * as api from ' + JSON.stringify(new URL('../server/data/local/brain-route.ts', import.meta.url).href) + ';',
      'export const createBrainRouteMonitor=(_,log)=>api.createBrainRouteMonitor(globalThis.__pollDeps, log);',
      'export const probeLmcGateway=()=>api.probeLmcGateway(globalThis.__pollDeps);',
      'export const {switchBrainRoute,handleLmcFailureFallback,reconcileBrainRouteOnProbe}=api;',
    ].join('\n'),
  }, () => import('../plugins/vivian/index.ts'));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  let count = 0;
  globalThis.__pollDeps = {
    stateFilePath: path.join(dir, 'route.json'), configFilePath: path.join(dir, 'config.json'),
    fetchImpl: (_, { signal }) => new Promise((_, reject) => {
      count++;
      signal.addEventListener('abort', () => reject(signal.reason));
    }),
  };
  t.after(() => { delete globalThis.__pollDeps; });
  const dispose = await plugin.default.register({
    pluginDir: path.join(dir, 'plugins', 'vivian'), log() {},
    addRoute(method, url, handler, opts) { routes.set(method + url, { handler, opts }); },
    json(res, status, data) { res.status = status; res.data = data; },
  });
  t.after(() => dispose?.());
  const { handler, opts } = routes.get('GET/api/vivian/brain-route');
  const res = {};
  const req = handler({}, res);
  t.mock.timers.tick(opts.timeoutMs - 1);
  await drain();
  assert.equal(res.status, 200);
  assert.equal(res.data.lmcProbe.checking, true);
  assert.equal(res.data.lmcProbe.observedAt, null);
  assert.equal(count, 1);
  await req;
});

test('TARS-033 20 readers share one sample and retries are independent of response budget', async (t) => {
  let calls = 0;
  const { monitor, tick, deps } = setup(t, async () => {
    calls++;
    return new Response('', { status: 503 });
  });
  const responses = await Promise.all(Array.from({ length: 20 }, () => monitor.read()));
  assert.equal(calls, 1);
  assert.ok(responses.every((s) => s.lmcProbe.error === 'HTTP 503' && s.lmcProbe.observedAt));
  await tick(2500);
  assert.equal(calls, 2);
  await tick(2500);
  assert.equal(calls, 3);
  assert.equal((await monitor.read()).lmcProbe.checking, false);
  assert.equal(calls, 3);
  assert.equal(fs.existsSync(deps.stateFilePath), false);
});

test('TARS-033 new manual route invalidates an older failed probe before fallback', async (t) => {
  const calls = [];
  const { monitor, tick, deps } = setup(t, async (url) => {
    calls.push(url);
    return new Response('', { status: 503 });
  }, true);
  await monitor.read();
  const manual = { ...api.readBrainRouteState(deps), updatedAt: 'new-choice', state: 'LOCAL_SPLIT_ACTIVE', effective: 'local_split' };
  api.writeBrainRouteState(manual, deps);
  await tick(2500); await tick(2500);
  assert.equal(api.readBrainRouteState(deps).updatedAt, 'new-choice');
  assert.equal(calls.some((url) => url.includes('brain-route')), false);
});

test('TARS-033 dispose aborts in-flight probe and prevents retries or writes', async (t) => {
  let signal, count = 0;
  const { monitor, tick, deps } = setup(t, (_, opts) => new Promise((_, reject) => {
    count++; signal = opts.signal;
    signal.addEventListener('abort', () => reject(signal.reason));
  }), true);
  const pending = monitor.read();
  await tick(1250);
  assert.equal((await pending).lmcProbe.checking, true);
  monitor.dispose();
  assert.equal(signal.aborted, true);
  await tick(60_000);
  assert.equal(count, 1);
  assert.equal(api.readBrainRouteState(deps).effective, 'local_lmc');
});

test('TARS-033 three current offline samples still use existing W248 fallback, never on first failure', async (t) => {
  const calls = [];
  const { monitor, tick, deps } = setup(t, async (url) => {
    calls.push(url);
    return url.includes('brain-route') ? Response.json({ ok: true }) : new Response('', { status: 503 });
  }, true);
  await monitor.read();
  await tick(2500);
  assert.equal(api.readBrainRouteState(deps).effective, 'local_lmc');
  await tick(2500);
  assert.equal(api.readBrainRouteState(deps).state, 'CLOUD_FALLBACK_LATCHED');
  assert.equal(calls.length, 5);
});
