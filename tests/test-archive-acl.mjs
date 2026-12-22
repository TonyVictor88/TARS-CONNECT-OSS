import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acl-test-'));
process.env.TARS_ARCHIVE_ROOT = root;
process.env.TARS_BRIDGE_STATE_DIR = path.join(root, 'empty');
process.env.TARS_BRIDGE_CONFIG_FILE = path.join(root, 'absent.json');
const { hardenArchiveAcl, createArchive, createSnapshot } = await import('../server/data/local/archive.ts');
const sid = 'S-1-5-21-111-222-333-1234';
const target = path.join(root, 'empty-stage');
fs.mkdirSync(target);
fs.mkdirSync(path.join(root, 'vivian', 'persona'), { recursive: true });
fs.writeFileSync(path.join(root, 'vivian', 'persona', 'soul.md'), 'fixture');
after(() => fs.rmSync(root, { recursive: true, force: true }));

function simulate(t, { identity = '"domain\\user","' + sid + '"', fail = '' } = {}) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const calls = [];
  const noUsername = t.mock.method(os, 'userInfo', () => { throw Error('unknown user'); });
  const command = t.mock.method(cp, 'execFile', (file, args, opts, done) => {
    calls.push({ file, args });
    const error = fail && args.includes(fail) ? new Error('simulated failure') : null;
    done(error, /whoami/i.test(file) ? identity : '', '');
  });
  syncBuiltinESMExports();
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    command.mock.restore();
    noUsername.mock.restore();
    syncBuiltinESMExports();
  });
  return calls;
}

test('TARS-060 unknown identity neither changes ACL nor publishes either archive', async t => {
  const calls = simulate(t, { identity: 'not a SID' });
  assert.equal((await hardenArchiveAcl(target)).ok, false);
  for (const create of [createArchive, createSnapshot]) {
    const result = await create();
    assert.equal(result.ok, false);
    assert.equal(result.error, 'acl_harden_failed');
  }
  assert.equal(calls.some(c => /icacls/i.test(c.file)), false);
  assert.deepEqual(fs.readdirSync(path.join(root, 'archives')), []);
});

test('TARS-060 grant the current SID before removing inheritance and probe the protected directory', async t => {
  const calls = simulate(t);
  const result = await hardenArchiveAcl(target);
  assert.equal(result.ok, true, result.detail);
  const grant = calls.findIndex(c => c.args.includes('*' + sid + ':(OI)(CI)F'));
  const protect = calls.findIndex(c => c.args.includes('/inheritance:r'));
  assert.ok(grant >= 0 && protect > grant);
  assert.deepEqual(fs.readdirSync(target), []);
  const archive = await createArchive();
  assert.equal(archive.ok, true, JSON.stringify(archive));
  const operations = calls.filter(c => /icacls/i.test(c.file) && c.args[0] !== target);
  assert.ok(operations.length);
  assert.ok(operations.every(c => path.basename(c.args[0]).startsWith('.tmp-')));
  assert.ok(fs.existsSync(path.join(archive.value.path, 'manifest.json')));
});

test('TARS-060 command/readback failures revert staging inheritance', async t => {
  const calls = simulate(t, { fail: '/inheritance:r' });
  assert.equal((await hardenArchiveAcl(target)).ok, false);
  assert.ok(calls.at(-1).args.includes('/reset'));
});

test('TARS-060 success exit with unreadable directory is a failure', async t => {
  const calls = simulate(t);
  const original = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === target && calls.some(c => c.args.includes('/inheritance:r'))) throw Error('denied');
    return original(dir, ...args);
  });
  assert.equal((await hardenArchiveAcl(target)).ok, false);
  assert.ok(calls.at(-1).args.includes('/reset'));
});
