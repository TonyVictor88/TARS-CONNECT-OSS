import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, copyFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_TRUE_IDS, featureItems } from '../server/features/registry.ts';

async function fixture(t, raw) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'features-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'runtime');
  const file = path.join(dir, 'features.json');
  const module = path.join(root, 'server/features/store.ts');
  await mkdir(path.dirname(module), { recursive: true });
  await mkdir(dir);
  await copyFile(new URL('../server/features/store.ts', import.meta.url), module);
  await writeFile(path.join(root, 'server/config.ts'), 'export const formatLocalTime = () => "fixture";');
  await writeFile(file + '.bak-original', 'previous');
  if (raw !== undefined) await writeFile(file, raw);
  let n = 0;
  const boot = async () => {
    const mod = await import(pathToFileURL(module).href + '?restart=' + (n++));
    const report = await mod.migrateDefaults(DEFAULT_TRUE_IDS);
    const items = featureItems(mod.readOverrides());
    return { ...mod, report, enabled: id => items.find(item => item.id === id)?.enabled };
  };
  return { file, dir, boot };
}

test('two boots keep explicit false, user true, unknown metadata and previous backups', async t => {
  const raw = JSON.stringify({ version: 1, features: { monitorMirror: { enabled: false, source: 'user' },
    bridgeSwitch: { enabled: true }, future: { enabled: true, option: 9 } } });
  const f = await fixture(t, raw);
  for (let boot = 0; boot < 2; boot++) {
    const s = await f.boot();
    assert.equal(s.enabled('monitorMirror'), false);
    assert.equal(s.enabled('snowlumaMirror'), true);
    assert.equal(s.enabled('bridgeSwitch'), true);
    assert.equal(s.report.backedUp, null);
    assert.equal(await readFile(f.file, 'utf8'), raw);
    assert.equal(await readFile(f.file + '.bak-original', 'utf8'), 'previous');
    assert.equal((await readdir(f.dir)).length, 2);
  }
});

test('missing file uses registry defaults and explicit changes survive parallel writes and restart', async t => {
  const f = await fixture(t);
  const s = await f.boot();
  assert.equal(s.enabled('monitorMirror'), true);
  assert.equal(s.enabled('bridgeSwitch'), false);
  assert.deepEqual(await readdir(f.dir), ['features.json.bak-original']);
  const results = await Promise.all([s.writeOverride('monitorMirror', false), s.writeOverride('bridgeSwitch', true)]);
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(s.readOverrides(), { monitorMirror: false, bridgeSwitch: true });
  assert.deepEqual((await f.boot()).readOverrides(), s.readOverrides());
});

test('an unrelated edit preserves extension fields and does not rewrite disabled defaults', async t => {
  const data = { version: 2, features: { future: { enabled: false, option: 7 }, bridgeSwitch: { enabled: false, hint: 1 } } };
  const f = await fixture(t, JSON.stringify(data));
  const s = await f.boot();
  assert.ok((await s.writeOverride('bridgeSwitch', true)).ok);
  const saved = JSON.parse(await readFile(f.file));
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.features.future, data.features.future);
  assert.equal(saved.features.bridgeSwitch.hint, 1);
});

for (const raw of ['{', '{"features":{"bad":{"enabled":"yes"}}}']) {
  test('unreadable feature store is left intact: ' + raw, async t => {
    const f = await fixture(t, raw);
    const s = await f.boot();
    assert.equal((await s.writeOverride('monitorMirror', false)).ok, false);
    assert.equal(await readFile(f.file, 'utf8'), raw);
  });
}
