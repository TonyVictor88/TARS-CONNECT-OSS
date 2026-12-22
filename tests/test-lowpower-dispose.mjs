import test from 'node:test';
import assert from 'node:assert/strict';
import { withImports, isolatedLoader } from './isolated-modules.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

test('low power disable drops the interval and prevents a stale probe from starting a model', async t => {
  const root = fileURLToPath(new URL('../plugins/', import.meta.url));
  globalThis.__fixturePluginsDir = root;
  globalThis.__fixtureRecords = [{ id: 'low-power', dir: path.join(root, 'low-power'),
    status: 'ok', enabled: true, permissions: ['api:register:get'] }];
  const f = globalThis.__lowFixture = { gate: Promise.withResolvers(), ready: Promise.withResolvers(), starts: 0 };
  const timers = new Set();
  t.mock.method(globalThis, 'setInterval', () => { const h = {}; timers.add(h); return h; });
  t.mock.method(globalThis, 'clearInterval', h => timers.delete(h));
  t.mock.method(globalThis, 'fetch', async () => { throw Error('no network'); });
  t.after(() => {
    delete globalThis.__fixtureRecords;
    delete globalThis.__fixturePluginsDir;
    delete globalThis.__lowFixture;
  });
  await withImports({
    ...isolatedLoader,
    '/server/data/local/low-power.ts': [
      'export const offlineAwareness = ()=>({}), resolveActiveLowPowerProfile = ()=>({});',
      'export const getLowPower = async()=>({mode:"vrr",localModel:"standalone:8085"});',
      'export const createLocalLlmKeepalive = o => ({tick:async()=>{',
      'globalThis.__lowFixture.ready.resolve();await globalThis.__lowFixture.gate.promise;await o.start("fixture");}});',
    ].join('\n'),
    '/server/data/local/standalone-llm.ts': [
      'export const probeStandaloneRuntimeMetrics = ()=>({});',
      'export const startStandaloneModel = async()=>{globalThis.__lowFixture.starts++;return {ok:true}};',
    ].join('\n'),
  }, async () => {
    const rt = await import('../server/plugins/runtime.ts');
    const result = await rt.mountPlugin('low-power', () => true);
    assert.ok(result.ok, JSON.stringify(result));
    await f.ready.promise;
    assert.equal(timers.size, 1);
    rt.unmountPlugin('low-power');
    await rt.disableAllPlugins();
    f.gate.resolve();
    await new Promise(r => setImmediate(r));
    assert.deepEqual([timers.size, f.starts], [0, 0]);
  });
});
