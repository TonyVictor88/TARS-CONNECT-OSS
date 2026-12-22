import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256File } from '../scripts/updater.mjs';

const cli = fileURLToPath(new URL('../scripts/updater.mjs', import.meta.url));
const stub = String.raw`import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
Date.now = () => 42;
cp.execFileSync = (bin, args) => {
  const tmp = bin === 'unzip' ? args.at(-1) : args.at(-1).match(/-DestinationPath '(.+?)' -Force/)[1].replaceAll("''", "'");
  if (path.dirname(tmp) !== os.tmpdir()) throw Error('unexpected tmp');
  if (process.env.FAIL === 'extract') throw Error('fixture extractor failed');
  fs.writeFileSync(path.join(tmp, 'fixture.txt'), 'verified fixture');
};
const remove = fs.promises.rm;
fs.promises.rm = async (p, opts) => {
  if (process.env.FAIL === 'cleanup' && path.dirname(p) === os.tmpdir()) throw Error('simulated lock');
  return remove(p, opts);
};
syncBuiltinESMExports();`;

for (const mode of ['apply', 'dry', 'extract', 'target', 'checksum', 'cleanup', 'collision']) {
  test('TARS-015 manual updater cleans only its own extraction on ' + mode, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), '更新 测试-'));
    t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const tmp = path.join(dir, 'temp');
    const target = path.join(dir, 'synthetic');
    const zip = path.join(dir, 'fixture.zip');
    const setup = path.join(dir, 'stub.mjs');
    fs.mkdirSync(tmp);
    if (mode !== 'target') fs.mkdirSync(target);
    fs.writeFileSync(zip, 'mock archive');
    fs.writeFileSync(setup, stub);
    const existing = mode === 'collision' ? 'tars-oss-update-42' : 'existing';
    fs.mkdirSync(path.join(tmp, existing));
    fs.writeFileSync(path.join(tmp, existing, 'keep'), 'unrelated');
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(setup).href, cli, 'apply', '--target', target,
      '--zip', zip, '--sha256', mode === 'checksum' ? '0'.repeat(64) : sha256File(zip),
      ...(mode === 'dry' ? ['--dry-run'] : [])],
    { cwd: dir, encoding: 'utf8', timeout: 10000, env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FAIL: mode } });
    const ok = !['extract', 'target', 'checksum'].includes(mode);
    assert.equal(r.status, ok ? 0 : 1, r.stderr);
    const payload = JSON.parse(r.stdout);
    assert.equal(payload.ok, ok);
    if (mode === 'extract') assert.match(payload.error, /fixture extractor failed/);
    if (mode === 'cleanup') assert.match(r.stderr, /simulated lock/);
    else assert.deepEqual(fs.readdirSync(tmp), [existing]);
    assert.equal(fs.readFileSync(path.join(tmp, existing, 'keep'), 'utf8'), 'unrelated');
    assert.equal(fs.existsSync(path.join(target, 'fixture.txt')), ok && mode !== 'dry');
    assert.ok(!fs.existsSync(path.join(target, 'keep')));
  });
}

for (const variant of ['missing-backup', 'empty-target', 'rollback-dry', 'typo', 'duplicate', 'legacy']) {
  test('TARS-012 updater CLI validates write intent: ' + variant, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-cli-'));
    t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
    const target = path.join(dir, 'target');
    const cwd = path.join(dir, 'cwd');
    const legacy = path.join(dir, 'legacy');
    for (const d of [target, cwd, legacy]) {
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, 'test.txt'), path.basename(d));
    }
    const source = path.join(dir, 'stub.mjs');
    fs.writeFileSync(source, stub);
    const zip = path.join(dir, 'fixture.zip');
    fs.writeFileSync(zip, 'mock archive');
    const apply = ['apply', '--zip', zip, '--sha256', sha256File(zip), '--target', target];
    const rollback = ['rollback', '--backup', legacy, '--target', target];
    const args = {
      'missing-backup': ['rollback', '--target', target],
      'empty-target': ['rollback', '--backup', legacy, '--target'],
      'rollback-dry': [...rollback, '--dry-run'],
      typo: [...apply, '--dryrun'], duplicate: [...apply, '--target', cwd], legacy: rollback,
    }[variant];
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(source).href, cli, ...args], {
      cwd, encoding: 'utf8', timeout: 10000, env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir },
    });
    assert.equal(fs.readFileSync(path.join(cwd, 'test.txt'), 'utf8'), 'cwd');
    assert.equal(fs.readFileSync(path.join(target, 'test.txt'), 'utf8'), variant === 'legacy' ? 'legacy' : 'target');
    assert.deepEqual(fs.readdirSync(target), ['test.txt']);
    assert.equal(r.status, variant === 'legacy' ? 0 : 1, r.stderr);
    assert.equal(JSON.parse(r.stdout).ok, variant === 'legacy');
  });
}
