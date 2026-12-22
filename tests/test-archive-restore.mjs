import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-中文-'));
process.env.TARS_ARCHIVE_ROOT = root;
const { createArchive, executeRestore, planRestore, deleteArchive } = await import('../server/data/local/archive.ts');
const id = 'persona-20260506-012345';
const dir = path.join(root, 'archives', id);
const live = path.join(root, 'vivian');
const a = path.join(live, 'a.md');
const c = path.join(live, 'c.md');
const b = path.join(live, 'nested', 'b.md');
const mf = path.join(dir, 'manifest.json');
const rename = fsp.rename;
const command = cp.execFile;
const digest = text => createHash('sha256').update(text).digest('hex');
function entry(name, text) {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
  return { name, bytes: Buffer.byteLength(text), sha256: digest(text) };
}
const manifest = () => JSON.parse(fs.readFileSync(mf));
const save = data => fs.writeFileSync(mf, JSON.stringify(data));
function original() {
  assert.equal(fs.readFileSync(a, 'utf8'), 'original');
  assert.equal(fs.readFileSync(c, 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(live).sort(), ['a.md', 'c.md']);
}
before(() => {
  cp.execFile = (exe, args, opts, callback) => callback(null, '"test","S-1-5-21-123-456-1234"', '');
  syncBuiltinESMExports();
});
beforeEach(async () => {
  await fsp.rm(live, { recursive: true, force: true });
  fs.mkdirSync(live);
  fs.writeFileSync(a, 'original');
  fs.writeFileSync(c, 'old');
  save({ root: live, files: [entry('a.md', 'changed'), entry('nested/b.md', 'new'), entry('c.md', 'end')] });
});
after(async () => {
  cp.execFile = command;
  syncBuiltinESMExports();
  await fsp.rm(root, { recursive: true, force: true });
});
function intercept(t, fn) {
  fsp.rename = fn;
  syncBuiltinESMExports();
  t.after(() => { fsp.rename = rename; syncBuiltinESMExports(); });
}

for (const [cause, mutate] of [
  ['missing last file', () => fs.unlinkSync(path.join(dir, 'c.md'))],
  ['same-size corruption', () => fs.writeFileSync(path.join(dir, 'c.md'), 'bad')],
  ['truncation', () => fs.truncateSync(path.join(dir, 'c.md'))],
  ['manifest digest', () => save({ ...manifest(), sha256: digest('stale') })],
  ['duplicate', () => save({ ...manifest(), files: [...manifest().files, manifest().files[0]] })],
  ['invalid entry', () => save({ ...manifest(), files: [...manifest().files, {}] })],
]) {
  test('TARS-044 reject before any live write — ' + cause, async () => {
    mutate();
    assert.equal((await executeRestore(id)).ok, false);
    original();
    assert.equal((await planRestore(id)).ok, false);
  });
}
test('TARS-044 rename failure rolls back new files and originals', async t => {
  const removed = [];
  const rmdir = fsp.rmdir;
  t.mock.method(fsp, 'rmdir', async name => {
    removed.push(name);
    assert.equal(name, path.dirname(b));
    await rmdir(name);
  });
  intercept(t, (src, dst) => dst === c ? Promise.reject(Error('disk busy')) : rename(src, dst));
  const result = await executeRestore(id);
  assert.equal(result.ok, false);
  original();
  assert.deepEqual(removed, [path.dirname(b)]);
  assert.match(result.detail, /rollback=complete/);
});
test('TARS-044 readback failure also unwinds the file just replaced', async t => {
  const stream = fs.createReadStream;
  let written = false;
  intercept(t, async (src, dst) => { await rename(src, dst); if (dst === c) written = true; });
  t.mock.method(fs, 'createReadStream', (file, ...args) => {
    if (file === c && written) { written = false; throw Error('readback'); }
    return stream(file, ...args);
  });
  const result = await executeRestore(id);
  assert.equal(result.ok, false);
  original();
});
test('TARS-044 rollback conflict retains concurrent changes and the backup location', async t => {
  intercept(t, async (src, dst) => {
    if (dst === c) { fs.writeFileSync(a, 'concurrent'); throw Error('fault'); }
    return rename(src, dst);
  });
  const result = await executeRestore(id);
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(a, 'utf8'), 'concurrent');
  assert.equal(fs.existsSync(b), false);
  assert.match(result.detail, /rollback=incomplete.*a\.md.*restore-bak/);
});
test('TARS-044 snapshots of a real fixture round trip after module reload', async () => {
  const persona = path.join(live, 'persona', 'soul.md');
  fs.mkdirSync(path.dirname(persona));
  fs.writeFileSync(persona, '人设原文');
  const saved = await createArchive();
  assert.ok(saved.ok, JSON.stringify(saved));
  fs.writeFileSync(persona, 'edited');
  const result = await executeRestore(saved.value.id);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(fs.readFileSync(persona, 'utf8'), '人设原文');
  const reloaded = await import('../server/data/local/archive.ts?after-restore');
  assert.ok((await reloaded.planRestore(saved.value.id)).ok);
  assert.ok(fs.existsSync(path.join(result.value.backupDir, '..', 'plan.json')));
});

test('TARS-044 explicit rollback failure is reported with retained originals', async t => {
  let writes = 0;
  intercept(t, async (src, dst) => {
    if (dst === c || (dst === a && ++writes === 2)) throw Error('in use');
    return rename(src, dst);
  });
  const result = await executeRestore(id);
  assert.equal(result.ok, false);
  assert.match(result.detail, /rollback=incomplete.*a\.md/);
  const txn = result.detail.split(' backup=')[1];
  assert.equal(fs.readFileSync(path.join(txn, 'original', 'a.md'), 'utf8'), 'original');
  assert.equal(fs.existsSync(b), false);
});

test('TARS-044 one writer, independent recovery points, redaction preserved', async () => {
  fs.writeFileSync(path.join(live, 'cfg.json'), '{"key":"local"}');
  save({ root: live, files: [...manifest().files, entry('cfg.json', '{"key":"<redacted>","mode":"x"}')],
    redacted: { byFile: { 'cfg.json': 1 } } });
  const plan = await planRestore(id);
  assert.equal(plan.value.willOverwrite, 3);
  assert.equal(plan.value.willCreate, 1);
  const first = executeRestore(id);
  const other = await executeRestore(id);
  const del = await deleteArchive(id);
  const done = await first;
  assert.equal(other.status, 409);
  assert.equal(del.status, 409);
  assert.ok(done.ok, JSON.stringify(done));
  assert.equal(done.value.restored, 4);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(live, 'cfg.json'))), { key: 'local', mode: 'x' });
  assert.equal(fs.readFileSync(b, 'utf8'), 'new');
  const again = await executeRestore(id);
  assert.ok(again.ok);
  assert.notEqual(done.value.backupDir, again.value.backupDir);
  assert.equal(fs.readFileSync(path.join(done.value.backupDir, 'a.md'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(again.value.backupDir, 'a.md'), 'utf8'), 'changed');
});
