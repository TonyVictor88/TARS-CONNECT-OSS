import test from 'node:test';
import assert from 'node:assert/strict';
import { isolatedLoader, withImports } from './isolated-modules.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

test('actual gate registration releases both idle timers after 100 reloads', async t => {
  const root = fileURLToPath(new URL('../plugins/', import.meta.url));
  globalThis.__fixturePluginsDir = root;
  globalThis.__fixtureRecords = [{ id: 'gate', dir: path.join(root, 'gate'),
    status: 'ok', enabled: true, permissions: ['api:register:get', 'api:register:post'] }];
  const timers = new Set();
  let peak = 0;
  function track(cb, ms) {
    const h = { ms, unref() {} };
    timers.add(h);
    if (ms !== 800) peak = Math.max(peak, [...timers].filter(x => x.ms !== 800).length);
    return h;
  }
  t.mock.method(globalThis, 'setInterval', track);
  t.mock.method(globalThis, 'clearInterval', h => timers.delete(h));
  t.mock.method(globalThis, 'setTimeout', track);
  t.mock.method(globalThis, 'clearTimeout', h => timers.delete(h));
  t.mock.method(globalThis, 'fetch', assert.fail);
  t.after(() => { delete globalThis.__fixtureRecords; delete globalThis.__fixturePluginsDir; });
  await withImports({
    ...isolatedLoader,
    '/server/data/local/gate.ts': 'export const getGate = () => ({});',
    '/server/data/local/safety-supervisor.ts': 'export const createSafetySupervisor = () => ({});',
  }, async () => {
    const rt = await import('../server/plugins/runtime.ts');
    const result = await rt.mountPlugin('gate', () => true);
    assert.ok(result.ok, JSON.stringify(result));
    for (let i = 0; i < 100; i++) assert.ok((await rt.reloadPlugin('gate', () => true)).ok);
    assert.equal(peak, 3);
    assert.deepEqual([...timers].map(t => t.ms), [30000, 300000, 60000]);
    rt.unmountPlugin('gate');
    await rt.disableAllPlugins();
    assert.equal(timers.size, 0);
  });
});
