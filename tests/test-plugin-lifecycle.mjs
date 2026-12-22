import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isolatedLoader, withImports } from './isolated-modules.mjs';

const yes = () => true;

async function check(t, run) {
  return withImports(isolatedLoader, async () => {
    const rt = await import('../server/plugins/runtime.ts?case=' + path.basename(globalThis.__fixturePluginsDir));
    const records = globalThis.__fixtureRecords = [];
    const f = globalThis.__life = { live: 0, peak: 0, cleaned: 0, disabled: 0 };
    const add = async (id, body) => {
      const dir = path.join(globalThis.__fixturePluginsDir, id);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'index.ts'), 'const f = globalThis.__life;\n' + body);
      records.push({ id, dir, enabled: true, status: 'ok', permissions: ['api:register:get'] });
      return rt.mountPlugin(id, yes);
    };
    try { await run(rt, f, add); } finally {
      await rt.disableAllPlugins();
      delete globalThis.__life;
      delete globalThis.__fixtureRecords;
    }
  });
}

const counting = [
  'export default { async register(ctx) {',
  'f.live++; f.peak = Math.max(f.peak, f.live);',
  'f.late = () => ctx.addRoute("GET", "/api/orphan", ()=>{}, {readOnly:true});',
  'ctx.addRoute("GET", "/api/counting", ()=>{}, {readOnly:true});',
  'return async () => { await new Promise(r => setImmediate(r)); f.live--; f.cleaned++; };',
  '}, onDisable() { f.disabled++; } };',
].join('\n');

test('100 reloads wait for cleanup, repeated unmount and shutdown are idempotent', t =>
  check(t, async (rt, f, add) => {
    assert.ok((await add('counting', counting)).ok);
    for (let i = 0; i < 100; i++) assert.ok((await rt.reloadPlugin('counting', yes)).ok);
    assert.deepEqual([f.live, f.peak, f.cleaned, f.disabled], [1, 1, 100, 100]);
    rt.unmountPlugin('counting');
    rt.unmountPlugin('counting');
    f.late();
    assert.equal(rt.getDoctorInfo('counting').routes.length, 0);
    await rt.disableAllPlugins();
    await rt.disableAllPlugins();
    assert.deepEqual([f.live, f.cleaned, f.disabled], [0, 101, 101]);
    assert.ok((await rt.mountPlugin('counting', yes)).ok);
    await rt.disableAllPlugins();
    assert.deepEqual([f.live, f.cleaned, f.disabled], [0, 102, 102]);
  }));

test('a failed, conflicting or superseded registration releases its own resources', t =>
  check(t, async (rt, f, add) => {
    assert.ok((await add('one', counting)).ok);
    assert.equal((await add('two', counting)).ok, false);
    assert.deepEqual([f.live, f.cleaned, f.disabled], [1, 1, 1]);
    const fail = 'export function onDisable(){f.disabled++} export default {register(){throw Error("failed")}}';
    assert.equal((await add('failed', fail)).ok, false);
    assert.equal(f.disabled, 2);
    f.enter = Promise.withResolvers();
    f.resume = Promise.withResolvers();
    const pending = add('slow', counting.replace('f.live++;','f.enter.resolve();await f.resume.promise;f.live++;'));
    await f.enter.promise;
    rt.unmountPlugin('slow');
    f.resume.resolve();
    assert.equal((await pending).ok, false);
    assert.deepEqual([f.live, f.cleaned, f.disabled], [1, 2, 3]);
    assert.equal(rt.getDoctorInfo('one').routes.length, 1);
  }));

test('failed cleanup cannot block other hooks or resurrect a route', t =>
  check(t, async (rt, f, add) => {
    const body = counting.replace('f.cleaned++;', 'f.cleaned++; throw Error("cleanup");');
    assert.ok((await add('throws', body)).ok);
    assert.ok((await add('named', 'export function onDisable(){f.disabled++} export default {register(){}}')).ok);
    await rt.disableAllPlugins();
    assert.deepEqual([f.live, f.cleaned, f.disabled], [0, 1, 2]);
    assert.equal(rt.getDoctorInfo('throws').routes.length, 0);
  }));

test('a stalled cleanup cannot hang the disable request or allow overlapping remounts', { timeout: 5000 }, t =>
  check(t, async (rt, f, add) => {
    f.wait = Promise.withResolvers();
    assert.ok((await add('stuck', counting.replace('f.live--;', 'await f.wait.promise; f.live--;'))).ok);
    const end = rt.unmountPluginAndWait('stuck');
    assert.ok((await add('other', 'export default {register(){},onDisable(){ f.other=true; }}')).ok);
    await rt.unmountPluginAndWait('other');
    assert.equal(f.other, true);
    const result = await end;
    assert.equal(result.cleanupPending, true);
    assert.equal(f.disabled, 1);
    assert.equal((await rt.mountPlugin('stuck', yes)).ok, false);
    assert.equal(f.peak, 1);
    f.wait.resolve();
    await new Promise(r => setImmediate(r));
    assert.ok((await rt.mountPlugin('stuck', yes)).ok);
    assert.equal(f.peak, 1);
  }));

function replaceEntry(code, overrides = {}) {
  const [record] = globalThis.__fixtureRecords;
  globalThis.__fixtureRecords[0] = { ...record, ...overrides };
  const file = path.join(record.dir, 'index.ts');
  fs.writeFileSync(file, code);
  const changed = new Date(Date.now() + 5000);
  fs.utimesSync(file, changed, changed);
}

const failing = 'export default { register(ctx) { ctx.addRoute("GET","/api/partial",()=>{}, {readOnly:true}); throw Error("bad candidate"); } };';

for (const candidate of ['export default {', failing]) {
  test('TARS-050 failed hot reload restores prior healthy routes without overlapping resources: ' +
    (candidate === failing ? 'register' : 'import'), t => check(t, async (rt, f, add) => {
    assert.ok((await add('prior', counting + '\nexport const pageMeta = { title: "prior" };')).ok);
    replaceEntry(candidate);
    const result = await rt.reloadPlugin('prior', yes);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'register_failed');
    assert.deepEqual(rt.getDoctorInfo('prior').routes.map(r => r.path), ['/api/counting']);
    assert.equal(result.restoredPrevious, true);
    assert.equal(rt.getPluginPageMetaMap().get('prior').title, 'prior');
    assert.deepEqual([f.live, f.peak, f.cleaned], [1, 1, 1]);
    assert.ok(!rt.getMountedRuntimes().some(r => r.match('GET', '/api/partial')));
    assert.ok(rt.getMountedRuntimes().some(r => r.match('GET', '/api/counting')));
    await rt.unmountPluginAndWait('prior');
    assert.equal(f.live, 0);
  }));
}

test('TARS-050 never restore an old grant after manifest permissions changed', t =>
  check(t, async (rt, f, add) => {
    assert.ok((await add('prior', counting)).ok);
    replaceEntry(failing, { permissions: [] });
    const result = await rt.reloadPlugin('prior', yes);
    assert.equal(result.ok, false);
    assert.notEqual(result.restoredPrevious, true);
    assert.equal(rt.getDoctorInfo('prior').routes.length, 0);
    assert.equal(f.live, 0);
  }));

test('TARS-050 manual reload cannot publish a disabled or blocked record', t =>
  check(t, async (rt, f, add) => {
    assert.ok((await add('prior', counting)).ok);
    for (const status of ['disabled', 'broken', 'blocked', 'conflict']) {
      const record = globalThis.__fixtureRecords[0];
      globalThis.__fixtureRecords[0] = { ...record, enabled: status !== 'disabled', status };
      const reload = await rt.reloadPlugin('prior', yes);
      assert.equal(reload.ok, false);
      assert.equal((await rt.mountPlugin('prior', yes)).ok, false);
      assert.equal(rt.getDoctorInfo('prior').routes.length, 0);
      assert.equal(f.live, 0);
    }
  }));

test('TARS-050 cancellation during a failed reload cannot bring back the old module', t =>
  check(t, async (rt, f, add) => {
    assert.ok((await add('prior', counting)).ok);
    f.enter = Promise.withResolvers();
    f.resume = Promise.withResolvers();
    replaceEntry('export default { async register(){ const f=globalThis.__life; f.enter.resolve(); await f.resume.promise; throw Error("late"); } };');
    const reloading = rt.reloadPlugin('prior', yes);
    await f.enter.promise;
    rt.unmountPlugin('prior');
    f.resume.resolve();
    assert.equal((await reloading).ok, false);
    assert.equal(rt.getDoctorInfo('prior').routes.length, 0);
    assert.equal(f.live, 0);
  }));

test('TARS-050 service-only metadata follows publication, including unmount and remount', t =>
  check(t, async (rt, f, add) => {
    const plugin = 'export const service = {root:"fixture", entry:"unused"};'
      + ' export const pageMeta = { title:"original" }; export default { register(){} };';
    assert.ok((await add('service-only', plugin)).ok);
    const ids = () => rt.collectPluginServiceDecls().map(s => s.pluginId);
    assert.deepEqual(ids(), ['service-only']);
    rt.unmountPlugin('service-only');
    assert.deepEqual(ids(), []);
    assert.equal(rt.getPluginPageMetaMap().get('service-only'), null);
    assert.ok((await rt.mountPlugin('service-only', yes)).ok);
    assert.deepEqual(ids(), ['service-only']);
    replaceEntry(failing);
    const reload = await rt.reloadPlugin('service-only', yes);
    assert.equal(reload.ok, false);
    assert.equal(reload.restoredPrevious, true);
    assert.deepEqual(ids(), ['service-only']);
    assert.equal(rt.getPluginPageMetaMap().get('service-only').title, 'original');
  }));

test('concurrent reloads cannot clean up the winning registration', t =>
  check(t, async (rt, f, add) => {
    assert.ok((await add('race', counting)).ok);
    const results = await Promise.all(Array.from({ length: 10 }, () => rt.reloadPlugin('race', yes)));
    assert.equal(results.filter(r => r.ok).length, 1);
    assert.deepEqual([f.live, f.peak], [1, 1]);
    await rt.disableAllPlugins();
    assert.equal(f.live, 0);
    assert.equal(f.cleaned, f.disabled);
  }));
