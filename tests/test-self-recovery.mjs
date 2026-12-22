import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as memory from '../qq-bridge/src/self-memory-store.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-recover-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'memory.json');
}
function write(storePath, text = 'initial preference') {
  return memory.upsertSelfMemory({ storePath, id: 'first', text });
}

test('TARS-039 damaged or unsupported stores cannot be silently replaced', t => {
  const storePath = fixture(t);
  write(storePath);
  const truncated = fs.readFileSync(storePath, 'utf8').slice(0, -4);
  for (const data of [truncated, '', ' ', '[]', '{}', '{"entries":[null]}',
    '{"version":42,"entries":[]}', '{"entries":[{"id":"missing-text"}]}']) {
    fs.writeFileSync(storePath, data);
    assert.throws(() => write(storePath, 'another'), { code: 'STORE_CORRUPT' });
    assert.throws(() => memory.removeSelfMemory('first', { storePath }), { code: 'STORE_CORRUPT' });
    assert.throws(() => memory.auditAndCleanSelfMemory({ storePath, apply: true }), { code: 'STORE_CORRUPT' });
    assert.equal(fs.readFileSync(storePath, 'utf8'), data);
    assert.ok(memory.readSelfMemory(storePath).entries.length); // read-only identity fallback
  }
  assert.equal(memory.listSelfMemorySnapshots({ storePath }).length, 0);
});

test('TARS-039 first creation works, read denial and failed snapshot preserve bytes', t => {
  const storePath = fixture(t);
  write(storePath);
  const original = fs.readFileSync;
  const before = original(storePath);
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === storePath) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return original(file, ...args);
  });
  assert.throws(() => write(storePath, 'new'), { code: 'STORE_UNREADABLE' });
  mock.mock.restore();
  fs.writeFileSync(path.join(path.dirname(storePath), 'self-memory-history'), 'block mkdir');
  assert.throws(() => write(storePath, 'new'), { code: 'SNAPSHOT_FAILED' });
  assert.deepEqual(original(storePath), before);
});

test('TARS-039 preview skips invalid snapshots and rollback preserves damaged bytes', t => {
  const storePath = fixture(t);
  write(storePath);
  write(storePath, 'updated preference');
  const [healthy] = memory.listSelfMemorySnapshots({ storePath });
  const dir = path.join(path.dirname(storePath), 'self-memory-history');
  fs.writeFileSync(path.join(dir, '20991231T000000Z.json'), '{');
  fs.writeFileSync(storePath, 'damaged');
  const preview = memory.previewSelfMemoryRecovery({ storePath });
  assert.equal(preview.name, healthy.name);
  assert.equal(preview.count, 2);
  assert.equal(fs.readFileSync(storePath, 'utf8'), 'damaged');
  assert.throws(() => memory.rollbackSelfMemorySnapshot('20991231T000000Z.json', { storePath }), { code: 'SNAPSHOT_CORRUPT' });
  const result = memory.rollbackSelfMemorySnapshot(healthy.name, { storePath });
  assert.equal(fs.readFileSync(path.join(dir, result.backup), 'utf8'), 'damaged');
  assert.equal(memory.querySelfMemories('initial', { storePath }).total, 1);
});
