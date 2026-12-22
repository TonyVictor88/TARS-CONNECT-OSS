import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { isolatedLoader, withImports } from './isolated-modules.mjs';

test('TARS-050 plugin registration is published only as a complete route set', async t => {
  await withImports(isolatedLoader, async () => {
    const runtime = await import('../server/plugins/runtime.ts');
    const records = globalThis.__fixtureRecords = [];
    const route = p => runtime.getMountedRuntimes().find(rt => rt.match('GET', '/api/' + p));
    const add = (id, body) => {
      const dir = path.join(globalThis.__fixturePluginsDir, id);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'index.ts'),
        'export const pageMeta={title:"test"}; export default { async register(ctx) {' +
        'const add = key => ctx.addRoute("GET","/api/"+key,()=>{}, { readOnly:true });' + body + '}};');
      records.push({ dir, id, permissions: ['api:register:get'], status: 'ok', enabled: true });
      return runtime.mountPlugin(id, () => true);
    };
    t.after(() => {
      delete globalThis.__fixtureRecords;
      delete globalThis.__started;
      delete globalThis.__block;
      delete globalThis.__lateAdd;
    });
    const started = Promise.withResolvers();
    const block = Promise.withResolvers();
    globalThis.__block = block.promise;
    globalThis.__started = started.resolve;
    const pending = add('broken', 'globalThis.__lateAdd = add; add("half"); globalThis.__started(); await globalThis.__block; throw Error("bad");');
    await started.promise;
    const exposed = !!route('half');
    block.resolve();
    assert.equal((await pending).ok, false);
    assert.equal(exposed, false);
    assert.equal(route('half'), undefined);
    globalThis.__lateAdd('orphan');
    assert.equal(route('orphan'), undefined);
    assert.equal(runtime.getMountedRuntimes()[0].fault.status, 'broken');
    assert.equal((await add('good', 'add("half");')).ok, true);
    assert.equal(route('half').match('GET', '/api/half').pluginId, 'good');
    assert.equal((await add('conflict', 'add("extra"); add("half");')).ok, false);
    assert.equal(route('extra'), undefined);
    assert.equal(route('half').match('GET', '/api/half').pluginId, 'good');
    assert.equal((await add('another', 'add("extra");')).ok, true);
    const wait = Promise.withResolvers();
    const done = Promise.withResolvers();
    globalThis.__block = wait.promise;
    globalThis.__started = done.resolve;
    const late = add('late', 'globalThis.__started(); await globalThis.__block; add("later");');
    await done.promise;
    runtime.unmountPlugin('late');
    wait.resolve();
    assert.equal((await late).ok, false);
    assert.equal(route('later'), undefined);
  });
});
