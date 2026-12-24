import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { readZipEntries } from '../server/plugins/zip.ts';
import { sha256File } from '../scripts/updater.mjs';

const root = path.resolve(import.meta.dirname, '..');
const files = [
  'package.json', 'scripts/pack-release.mjs', 'scripts/updater.mjs', 'scripts/doctor.mjs',
  'scripts/setup.ps1', 'server/plugins/zip.ts', 'server/index.ts', 'qq-bridge/src/bridge.js',
  'qq-bridge/config.example.json', 'qq-bridge/package.json', 'user-data/persona/instructions.example.md',
  'AGENT-SETUP.md', 'plugins/gate/index.ts', 'plugins/see/sidecar/companion_sidecar.py',
];
const privateFiles = [
  '.env', 'archives/audit.json', 'plugins/custom-fixture/index.ts', 'qq-bridge/config.json',
  'qq-bridge/node_modules/test-fixture/audit.json', 'qq-bridge/state/audit.json',
  'runtime/audit.json', 'user-data/persona/instructions.md',
];

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'TARS 发行-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const put = (name, data) => {
    const dst = path.join(dir, name);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, data);
  };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@localhost',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=disabled-hooks', ...args], { cwd: dir, stdio: 'pipe' });
  for (const f of files) put(f, fs.readFileSync(path.join(root, f)));
  git('init', '-q');
  const commit = () => { git('add', '-f', '.'); git('commit', '-qm', 'fixture'); };
  commit();
  const pack = () => {
    const output = execFileSync(process.execPath, ['scripts/pack-release.mjs'], { cwd: dir, encoding: 'utf8' });
    const manifest = JSON.parse(output);
    const zip = path.join(dir, 'release', manifest.file);
    assert.equal(manifest.sha256, sha256File(zip));
    assert.ok(!fs.readdirSync(path.dirname(zip)).some(f => f.startsWith('pack-')));
    const entries = readZipEntries(fs.readFileSync(zip), { maxBytes: 8e6, maxEntries: 200, maxUnzipped: 12e6 });
    const members = entries.filter(e => !e.isDirectory);
    assert.deepEqual(members.map(e => e.name).sort(), [...files, 'official-hashes.json'].sort());
    const baselineEntry = members.find(e => e.name === 'official-hashes.json');
    const baseline = JSON.parse(baselineEntry.data.toString('utf8'));
    assert.equal(baseline.schema, 'tars-official-hashes-v1');
    assert.equal(baseline.variant, 'full');
    assert.equal(manifest.officialBaselineFile, 'official-hashes.json');
    assert.ok(baseline.files['package.json']);
    for (const { name, data } of members) assert.ok(!data.includes('PRIVATE_FIXTURE'), name);
    return manifest.sha256;
  };
  return { dir, pack, put, commit };
}

test('TARS-011 ZIP uses only committed public files, including templates', (t) => {
  const { pack, put } = fixture(t);
  const clean = pack();
  for (const f of privateFiles) put(f, 'PRIVATE_FIXTURE');
  put('plugins/gate/ui-local.js', 'PRIVATE_FIXTURE');
  put('qq-bridge/src/bridge.js', 'PRIVATE_FIXTURE');
  assert.equal(pack(), clean);
});

test('TARS-011 even tracked state, keys and non-bundled plugins stay out', (t) => {
  const { pack, put, commit } = fixture(t);
  for (const f of [...privateFiles, 'plugins/gate/.env.local', 'server/secret.pem', 'qq-bridge/config.json.bak-123',
    'plugins/see/sidecar/__pycache__/local.cpython-314.pyc', 'plugins/wd-tagger/__pycache__/local.meta',
    'plugins/see/sidecar/worker.pyc', 'qq-bridge/src/local.pyo']) {
    put(f, 'PRIVATE_FIXTURE');
  }
  commit();
  pack();
});

test('TARS-011 missing mandatory template prevents publication', (t) => {
  const { dir, commit } = fixture(t);
  fs.unlinkSync(path.join(dir, 'user-data/persona/instructions.example.md'));
  commit();
  const r = spawnSync(process.execPath, ['scripts/pack-release.mjs'], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /instructions\.example\.md/);
  assert.ok(!fs.existsSync(path.join(dir, 'release/manifest.json')));
});
