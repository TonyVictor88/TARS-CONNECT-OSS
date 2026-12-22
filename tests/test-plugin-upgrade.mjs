import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { crc32 } from 'node:zlib';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import { isolatedLoader, withImports } from './isolated-modules.mjs';

// Uncompressed, two-file archive. The production reader checks lengths, CRC and layout.
function pack(files) {
  const chunks = [], central = [];
  let offset = 0;
  for (const [filename, body] of Object.entries(files)) {
    const name = Buffer.from(filename), buf = Buffer.from(body);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50);
    h.writeUInt16LE(20, 4);
    h.writeUInt32LE(crc32(buf), 14);
    h.writeUInt32LE(buf.length, 18);
    h.writeUInt32LE(buf.length, 22);
    h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50);
    c.writeUInt16LE(20, 4);
    h.copy(c, 6, 4);
    c.writeUInt32LE(offset, 42);
    chunks.push(h, name, buf);
    central.push(c, name);
    offset += h.length + name.length + buf.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
}

const id = 'case-fixture';
const feature = () => true;
const manifest = JSON.stringify({ id, defaultEnabled: true });
function code(label, extra = '') {
  return 'export const pageMeta = { title: "' + label + '" }; export default {async register(ctx){' +
    'ctx.addRoute("GET","/api/' + label + '",()=>{},{ readOnly:true });' + extra + '}};';
}

async function fixture(t, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '插件 升级-'));
  const plugins = globalThis.__fixturePluginsDir = path.join(root, 'plugins');
  const target = path.join(plugins, id);
  const index = path.join(target, 'index.ts');
  const state = path.join(root, 'runtime', 'plugins.json');
  const original = fs.renameSync;
  t.after(async () => {
    fs.renameSync = original;
    syncBuiltinESMExports();
    delete globalThis.__fixtureRecords;
    delete globalThis.__fixturePluginsDir;
    delete globalThis.__ready;
    delete globalThis.__wait;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  fs.cpSync(fileURLToPath(new URL('../server/', import.meta.url)), path.join(root, 'server'), {
    recursive: true, filter: file => fs.lstatSync(file).isDirectory() || file.endsWith('.ts')
  });
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(index, code('old'));
  fs.writeFileSync(path.join(target, 'manifest.json'), manifest);
  globalThis.__fixtureRecords = [{ id, dir: target, status: 'ok', enabled: true,
    permissions: ['api:register:get'], problems: [], routes: [] }];
  const key = '/server/plugins/loader.ts';
  const loader = { [key]: isolatedLoader[key] + '\n// ' + path.basename(root) };
  await withImports(loader, async () => {
    const runtime = await import(pathToFileURL(path.join(root, 'server/plugins/runtime.ts')).href);
    await runtime.persistPluginEnabled(id, true);
    assert.ok((await runtime.mountPlugin(id, feature)).ok);
    const before = fs.readFileSync(state, 'utf8');
    const route = label => runtime.getMountedRuntimes().some(rt => !!rt.match('GET', '/api/' + label));
    const install = (label, extra) => runtime.importPluginZip(pack({
      'manifest.json': manifest, 'index.ts': code(label, extra)
    }), feature, { force: true });
    const unchanged = () => {
      assert.equal(fs.readFileSync(index, 'utf8'), code('old'));
      assert.ok(route('old'));
      assert.ok(!route('candidate'));
      assert.equal(runtime.getPluginPageMetaMap().get(id)?.title, 'old');
      assert.equal(fs.readFileSync(state, 'utf8'), before);
    };
    const failAt = predicate => {
      fs.renameSync = (src, dst) => {
        if (predicate(src, dst)) throw Error('simulated file in use');
        return original(src, dst);
      };
      syncBuiltinESMExports();
    };
    await fn({ failAt, target, state, install, unchanged, route, root, runtime });
  });
}

test('TARS-051 a rejected candidate cleans up before import returns', t =>
  fixture(t, async ({ failAt, state, install, unchanged }) => {
    globalThis.__cleaned = 0;
    t.after(() => { delete globalThis.__cleaned; });
    failAt((src, dst) => dst === state);
    const res = await install('candidate', 'return async () => { await new Promise(r=>setImmediate(r)); globalThis.__cleaned++; };');
    assert.equal(res.ok, false);
    unchanged();
    assert.equal(globalThis.__cleaned, 1);
  }));

test('TARS-051 a successful upgrade waits for the replaced registration, not the new one', t =>
  fixture(t, async ({ install, runtime, route }) => {
    globalThis.__cleaned = [];
    t.after(() => { delete globalThis.__cleaned; });
    assert.ok((await install('one', 'return async () => { await new Promise(r=>setImmediate(r)); globalThis.__cleaned.push("one"); };')).ok);
    assert.ok((await install('two', 'return () => globalThis.__cleaned.push("two");')).ok);
    assert.ok(route('two'));
    assert.deepEqual(globalThis.__cleaned, ['one']);
    await runtime.disableAllPlugins();
    assert.deepEqual(globalThis.__cleaned, ['one', 'two']);
  }));

for (const fault of ['rename', 'register', 'state']) {
  test('TARS-052 preserve old disk, routes and settings on ' + fault + ' failure', t =>
    fixture(t, async ({ failAt, target, state, install, unchanged }) => {
      let once = true;
      failAt((src, dst) => {
        if (once && ((fault === 'rename' && dst === target) || (fault === 'state' && dst === state))) {
          once = false;
          return true;
        }
        return false;
      });
      const res = await install('candidate', fault === 'register' ? 'throw Error("init failed");' : '');
      assert.equal(res.ok, false);
      unchanged();
      if (fault === 'register') assert.equal(res.detail.registerError, 'init failed');
      else assert.equal(once, false);
      if (fault === 'state') {
        assert.equal(res.detail.reason, '启用态落盘失败');
        assert.deepEqual(fs.readdirSync(path.dirname(state)).filter(n => n.startsWith('.plugins.json.tmp-')), []);
      }
      assert.equal(res.detail.rollback, 'complete');
      assert.deepEqual(fs.readdirSync(path.join(path.dirname(target), '.incoming')), []);
    }));
}
test('TARS-052 plugin state keeps BOM input, disabled choices and extension fields across writers', t =>
  fixture(t, async ({ state, runtime }) => {
    const data = { extra: '保留', plugins: { [id]: { enabled: false, extra: 1 } } };
    fs.writeFileSync(state, '\ufeff' + JSON.stringify(data));
    const report = runtime.ensureRegisteredState([{ id: 'other', status: 'ok', manifest: { defaultEnabled: false } }]);
    assert.deepEqual(report.added, [{ id: 'other', enabled: false }]);
    const current = () => JSON.parse(fs.readFileSync(state, 'utf8').replace(/^\ufeff/, ''));
    assert.equal(current().extra, '保留');
    assert.deepEqual(current().plugins[id], data.plugins[id]);
    runtime.removePersistedState('other');
    assert.equal(current().extra, '保留');
    assert.deepEqual(current().plugins, data.plugins);
    fs.writeFileSync(state, '\ufeff' + JSON.stringify(data));
    await runtime.persistPluginEnabled(id, true);
    assert.equal(current().plugins[id].extra, 1);
    assert.equal(current().plugins[id].enabled, true);
    assert.equal(current().extra, '保留');
  }));

test('TARS-052 broken state is not a first install or an empty registry', t =>
  fixture(t, async ({ state, runtime, install, route }) => {
    for (const invalid of ['', '  ', '{', '{}', '{"plugins":{"other":{"enabled":"invalid"}}}']) {
      fs.writeFileSync(state, invalid);
      const report = runtime.ensureRegisteredState([{ id, status: 'ok' }]);
      assert.deepEqual(report.added, []);
      assert.equal(fs.readFileSync(state, 'utf8'), invalid);
      await assert.rejects(runtime.persistPluginEnabled(id, false), /plugins.json/);
      runtime.removePersistedState('other');
      const failed = await install('candidate');
      assert.equal(failed.ok, false);
      assert.equal(failed.error, 'persist_failed');
      assert.equal(fs.readFileSync(state, 'utf8'), invalid);
      assert.ok(route('old') && !route('candidate'));
    }
    fs.unlinkSync(state);
    const report = runtime.ensureRegisteredState([{ id, status: 'ok', manifest: { defaultEnabled: false } }]);
    assert.deepEqual(report.added, [{ id, enabled: false }]);
    assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).plugins[id].enabled, false);
  }));

for (const fault of ['short write', 'flush', 'read']) {
  test('TARS-052 no false auto-registration or lost original on ' + fault, t =>
    fixture(t, async ({ state, runtime }) => {
      const read = fs.readFileSync, write = fs.writeSync;
      const before = read(state, 'utf8');
      const io = () => { throw Object.assign(Error('synthetic disk error'), { code: 'EIO' }); };
      const mock = fault === 'read'
        ? t.mock.method(fs, 'readFileSync', (file, ...args) => file === state ? io() : read(file, ...args))
        : fault === 'flush'
          ? t.mock.method(fs, 'fsyncSync', io)
          : t.mock.method(fs, 'writeSync', (fd, data, ...args) =>
              typeof fd === 'number' && fd > 2 ? write(fd, Buffer.from(data).subarray(0, 3)) : write(fd, data, ...args));
      syncBuiltinESMExports();
      let report;
      try {
        report = runtime.ensureRegisteredState([{ id: 'another', status: 'ok', manifest: { defaultEnabled: false } }]);
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
      assert.deepEqual(report.added, []);
      assert.equal(read(state, 'utf8'), before);
      assert.deepEqual(fs.readdirSync(path.dirname(state)).filter(n => n.startsWith('.plugins.json.tmp-')), []);
    }));
}

test('TARS-052 a concurrent disable during candidate registration is retained', t =>
  fixture(t, async ({ install, state, target, route }) => {
    const ready = Promise.withResolvers(), wait = Promise.withResolvers();
    globalThis.__ready = ready.resolve;
    globalThis.__wait = wait.promise;
    const pending = install('candidate', 'globalThis.__ready(); await globalThis.__wait;');
    assert.equal(await Promise.race([ready.promise, pending]), undefined);
    const latest = JSON.stringify({ plugins: { [id]: { enabled: false } }, extra: 'new' });
    fs.writeFileSync(state, latest);
    wait.resolve();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(result.detail.rollback, 'complete');
    assert.equal(fs.readFileSync(state, 'utf8'), latest);
    assert.equal(fs.readFileSync(path.join(target, 'index.ts'), 'utf8'), code('old'));
    assert.equal(route('candidate'), false);
  }));

test('TARS-052 failed rollback names a complete recovery copy', t =>
  fixture(t, async ({ failAt, target, install, route, root }) => {
    failAt((src, dst) => dst === target);
    const result = await install('candidate');
    assert.equal(result.ok, false);
    assert.equal(result.detail.rollback, 'incomplete');
    assert.equal(fs.readFileSync(path.join(root, result.detail.backup, 'index.ts'), 'utf8'), code('old'));
    assert.ok(route('old'));
  }));

test('TARS-052 disabled plugins stay disabled on upgrade', t =>
  fixture(t, async ({ install, route, runtime, state }) => {
    await runtime.persistPluginEnabled(id, false);
    runtime.unmountPlugin(id);
    const result = await install('candidate', 'throw Error("must not run");');
    assert.ok(result.ok);
    assert.equal(result.registered, false);
    assert.equal(route('candidate'), false);
    assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).plugins[id].enabled, false);
  }));

test('TARS-052 installed protection survives an unprotected replacement manifest', t =>
  fixture(t, async ({ install, unchanged }) => {
    globalThis.__fixtureRecords[0].protected = true;
    const result = await install('candidate');
    assert.equal(result.error, 'protected_plugin');
    unchanged();
  }));

test('TARS-051 shutting down during a new install prevents late publication', t =>
  fixture(t, async ({ target, route, runtime }) => {
    const ready = Promise.withResolvers(), wait = Promise.withResolvers();
    globalThis.__ready = ready.resolve;
    globalThis.__wait = wait.promise;
    const fresh = 'new-fixture';
    const records = globalThis.__fixtureRecords;
    const added = { ...records[0], id: fresh, dir: path.join(path.dirname(target), fresh) };
    Object.defineProperty(globalThis, '__fixtureRecords', {
      configurable: true, get: () => fs.existsSync(added.dir) ? [...records, added] : records,
    });
    const installation = runtime.importPluginZip(pack({
      'manifest.json': JSON.stringify({ id: fresh, defaultEnabled: true }),
      'index.ts': code('new', 'globalThis.__ready(); await globalThis.__wait;')
    }), feature);
    assert.equal(await Promise.race([ready.promise, installation]), undefined);
    await runtime.disableAllPlugins();
    wait.resolve();
    const result = await installation;
    assert.equal(result.ok, false);
    assert.equal(result.error, 'busy');
    assert.equal(result.detail.rollback, 'complete');
    assert.equal(route('new'), false);
  }));

test('TARS-052 isolated candidate, single publication, distinct backups', t =>
  fixture(t, async ({ install, route, root, runtime }) => {
    const ready = Promise.withResolvers(), wait = Promise.withResolvers();
    globalThis.__ready = ready.resolve;
    globalThis.__wait = wait.promise;
    const p = install('candidate', 'globalThis.__ready(); await globalThis.__wait;');
    const early = await Promise.race([ready.promise, p]);
    const visible = [route('old'), route('candidate')];
    const busy = await runtime.rescanPlugins(feature);
    wait.resolve();
    const result = await p;
    assert.ok(result.ok, JSON.stringify(early || result));
    assert.deepEqual(visible, [true, false]);
    assert.equal(busy.error, 'busy');
    assert.ok(route('candidate') && !route('old'));
    assert.ok((await install('third')).ok);
    assert.ok(route('third') && !route('candidate'));
    assert.equal(fs.readdirSync(path.join(root, 'runtime', 'backup')).length, 2);
    assert.deepEqual(fs.readdirSync(path.join(root, 'plugins', '.incoming')), []);
  }));
