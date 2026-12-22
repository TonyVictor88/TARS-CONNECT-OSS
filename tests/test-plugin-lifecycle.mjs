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
