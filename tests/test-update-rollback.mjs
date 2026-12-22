import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyExtractedDir, rollbackFromBackup } from '../scripts/updater.mjs';

const config = 'qq-bridge/config.json';
const original = '\uFEFF{\r\n "mine": false\r\n}\r\n';
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'TARS 更新-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const targetDir = path.join(dir, 'home');
  const extractedDir = path.join(dir, 'update');
  for (const d of [targetDir, extractedDir]) fs.mkdirSync(path.join(d, 'qq-bridge'), { recursive: true });
  const put = (f, data, root = targetDir) => fs.writeFileSync(path.join(root, f), data);
  const read = f => fs.existsSync(path.join(targetDir, f)) ? fs.readFileSync(path.join(targetDir, f), 'utf8') : null;
  put(config, original);
  put('a.js', 'old');
  put('a.js', 'new', extractedDir);
  put('b.js', 'added', extractedDir);
  put('qq-bridge/config.example.json', '{"mine":true,"newKey":42}', extractedDir);
  put(config, '{"mine":"wrong"}', extractedDir);
  return {
    apply: dryRun => applyExtractedDir({ targetDir, extractedDir, dryRun }),
    rollback: backupDir => rollbackFromBackup({ backupDir, targetDir }),
    read, put, targetDir,
    verify() {
      assert.equal(read('a.js'), 'old');
      assert.equal(read('b.js'), null);
      assert.equal(read('qq-bridge/config.example.json'), null);
      assert.equal(read(config), original);
    },
  };
}

test('TARS-012 dry run, additive migration, rollback twice restore exact bytes', t => {
  const f = fixture(t);
  const dry = f.apply(true);
  f.verify();
  assert.ok(!fs.existsSync(path.join(f.targetDir, '.rollback')));
  assert.equal(dry.migrateConfig, true);
  assert.deepEqual(dry.created.sort(), ['b.js', 'qq-bridge/config.example.json']);
  const r = f.apply();
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(f.read(config).replace(/^\uFEFF/, '')), { mine: false, newKey: 42 });
  for (let i = 0; i < 2; i++) {
    assert.equal(f.rollback(r.backupDir).ok, true);
    f.verify();
  }
});

for (const failed of ['a.js', 'b.js', 'qq-bridge/config.example.json', config]) {
  test('TARS-012 failed write rolls back also after restart: ' + failed, t => {
    const f = fixture(t);
    f.put(config, '{}');
    let injected = false;
    for (const op of ['copyFileSync', 'renameSync', 'writeFileSync']) {
      const original = fs[op];
      t.mock.method(fs, op, (...args) => {
        const dst = args[op === 'writeFileSync' ? 0 : 1];
        if (dst === path.join(f.targetDir, failed) && !injected) {
          injected = true;
          throw Object.assign(new Error('simulated disk failure'), { code: failed === config ? 'EEXIST' : 'EIO' });
        }
        return original(...args);
      });
    }
    const r = f.apply();
    assert.ok(injected);
    assert.equal(r.ok, false);
    assert.equal(r.rollback.ok, true);
    assert.equal(f.read('a.js'), 'old');
    assert.equal(f.read('b.js'), null);
    assert.equal(f.read(config), '{}');
    assert.ok(f.rollback(r.backupDir).ok);
    const leftovers = fs.readdirSync(f.targetDir, { recursive: true }).filter(name => name.includes('.tmp-'));
    assert.deepEqual(leftovers, [], 'failed replacement left staging files');
  });
}

test('TARS-012 preserve edits made after upgrade, report conflicts by name only', t => {
  const f = fixture(t);
  const r = f.apply();
  assert.ok(r.ok);
  for (const key of [config, 'b.js', 'a.js']) f.put(key, 'edited');
  const result = f.rollback(r.backupDir);
  for (const key of [config, 'b.js', 'a.js']) assert.equal(f.read(key), 'edited');
  assert.equal(result.ok, false);
  assert.deepEqual(result.conflicts.sort(), ['a.js', 'b.js', config]);
});

test('TARS-012 reports the restricted API and verifies bytes before commit', t => {
  const f = fixture(t);
  const result = f.apply();
  assert.ok(result.ok, result.error);
  const rollback = f.rollback(result.backupDir);
  assert.ok(rollback.ok);
  f.verify();
  for (const action of [result, rollback]) {
    assert.equal(action.fileSync, process.permission ? 'verified-readback' : 'fsync');
    if (process.permission) assert.match(action.syncWarning, /fsync/);
  }
});

test('TARS-012 real sync errors abort before replacing the target', t => {
  const f = fixture(t);
  const badSync = t.mock.method(fs, 'fsyncSync', () => {
    throw Object.assign(Error('storage failure'), { code: 'EIO' });
  });
  const result = f.apply();
  assert.equal(result.ok, false);
  assert.match(result.error, /EIO/);
  assert.equal(badSync.mock.callCount(), 1);
  f.verify();
});

for (const phase of ['backup', 'journal', 'replacement']) {
  test('TARS-012 a silent short write cannot be committed during ' + phase, t => {
    const f = fixture(t);
    const write = fs.writeFileSync, open = fs.openSync;
    let shortenFd, shortened = false;
    t.mock.method(fs, 'openSync', (file, flags, ...args) => {
      const fd = open(file, flags, ...args);
      if (!shortened && flags === 'wx') {
        const name = String(file);
        const current = name.endsWith('transaction.json') ? 'journal'
          : name.includes('.tmp-') ? 'replacement' : 'backup';
        if (current === phase) shortenFd = fd;
      }
      return fd;
    });
    t.mock.method(fs, 'writeFileSync', (file, bytes, opts) => {
      if (!shortened && file === shortenFd) {
        shortened = true;
        return write(file, Buffer.from(bytes).subarray(0, 2), opts);
      }
      return write(file, bytes, opts);
    });
    const result = f.apply();
    assert.equal(shortened, true);
    assert.equal(result.ok, false);
    if (phase === 'replacement') assert.equal(result.rollback.ok, true);
    f.verify();
  });
}

test('TARS-012 a bad configuration blocks migration before writes', t => {
  const f = fixture(t);
  f.put(config, '{');
  assert.equal(f.apply().ok, false);
  assert.equal(f.read(config), '{');
  assert.equal(f.read('a.js'), 'old');
});

test('TARS-012 interrupted recovery can be retried using only the on-disk journal', async t => {
  const f = fixture(t);
  const rename = fs.renameSync;
  let interrupted = false;
  const failure = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === path.join(f.targetDir, 'b.js')) interrupted = true;
    if (interrupted) throw new Error('volume busy');
    return rename(src, dst);
  });
  const result = f.apply();
  assert.equal(result.ok, false);
  assert.equal(result.rollback.ok, false);
  assert.deepEqual(result.rollback.conflicts, ['a.js']);
  failure.mock.restore();
  const fresh = await import('../scripts/updater.mjs?reloaded');
  assert.ok(fresh.rollbackFromBackup({ backupDir: result.backupDir, targetDir: f.targetDir }).ok);
  f.verify();
});

test('TARS-012 old backup retains legacy semantics and skips protected files', t => {
  const f = fixture(t);
  const old = path.join(f.targetDir, '.rollback', 'legacy');
  fs.mkdirSync(path.join(old, 'qq-bridge'), { recursive: true });
  f.put('a.js', 'older', old);
  f.put(config, '{}', old);
  assert.equal(f.rollback(old).legacy, true);
  assert.equal(f.read('a.js'), 'older');
  assert.equal(f.read(config), original);
});

test('TARS-012 an exclusive staging conflict leaves the other file alone', t => {
  const f = fixture(t);
  const open = fs.openSync;
  let other;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (flags === 'wx' && String(file).includes('.tmp-') && !other) {
      other = String(file);
      fs.writeFileSync(other, 'unrelated');
    }
    return open(file, flags, ...args);
  });
  const result = f.apply();
  assert.equal(result.ok, false);
  assert.match(result.error, /EEXIST/);
  f.verify();
  assert.equal(fs.readFileSync(other, 'utf8'), 'unrelated');
});

test('TARS-012 selecting the transaction container or raw originals cannot trigger legacy copying', t => {
  const f = fixture(t);
  const applied = f.apply();
  assert.ok(applied.ok);
  const contents = fs.readdirSync(f.targetDir);
  for (const dir of [path.dirname(applied.backupDir), path.join(applied.backupDir, 'original'), f.targetDir]) {
    assert.equal(f.rollback(dir).ok, false);
    assert.deepEqual(fs.readdirSync(f.targetDir), contents);
    assert.equal(f.read('a.js'), 'new');
  }
  assert.ok(f.rollback(applied.backupDir).ok);
  f.verify();
});
