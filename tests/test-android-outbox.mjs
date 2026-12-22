import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createAndroidQq } from '../qq-bridge/src/android-qq.js';

const input = { kind: 'private', id: 12, text: 'fixture' };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-outbox-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'android-qq-outbox.json');
  const load = () => createAndroidQq({ cfg: { androidQq: { enabled: true } }, stateDir: dir });
  let offline = false;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (offline && to === file) throw Error('disk full');
    return rename(from, to);
  });
  return { file, dir, load, disk: ok => { offline = !ok; } };
}

test('TARS-047 enqueue is durable or explicitly rejected', t => {
  const { dir, load, disk } = fixture(t);
  const q = load();
  disk(false);
  assert.equal(q.enqueue(input).ok, false);
  assert.equal(q.stats().pending, 0);
  assert.deepEqual(q.list(), load().list());
  assert.deepEqual(fs.readdirSync(dir), []);
  disk(true);
  const id = q.enqueue(input).item.queueId;
  assert.equal(load().list()[0].queueId, id);
});
test('TARS-047 ack error keeps disk state, withholds confirmed item from poll, and tolerates retry', t => {
  const { load, disk } = fixture(t);
  const q = load();
  const id = q.enqueue(input).item.queueId;
  disk(false);
  assert.equal(q.ack(id).ok, false);
  assert.equal(q.stats().sent, 0);
  assert.equal(q.stats().pending, 1);
  assert.deepEqual(q.list(), []);
  assert.equal(load().list()[0].queueId, id);
  assert.equal(q.fail(id, 'late').ok, false);
  disk(true);
  assert.equal(q.ack(id).ok, true);
  const next = load();
  assert.equal(next.ack(id).ok, true);
  assert.equal(next.ack('unknown').ok, false);
  assert.deepEqual(next.stats(), { pending: 0, sent: 1, dead: 0 });
});
test('TARS-047 retry and dead letter only advance after persistence', t => {
  const { load, disk } = fixture(t);
  const q = load();
  const id = q.enqueue(input).item.queueId;
  for (let i = 0; i < 3; i++) {
    disk(false);
    assert.equal(q.fail(id, 'simulated').ok, false);
    assert.equal(q.list()[0].attempts, i);
    assert.deepEqual(load().list(), q.list());
    disk(true);
    assert.equal(q.fail(id, 'simulated').gaveUp, i === 2);
  }
  assert.deepEqual(load().stats(), { pending: 0, sent: 0, dead: 1 });
});
test('TARS-047 corrupt state is preserved, previous v1 records remain usable', t => {
  const { file, load } = fixture(t);
  fs.writeFileSync(file, '{');
  assert.equal(load().enqueue(input).ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  fs.writeFileSync(file, JSON.stringify({ version: 1, pending: [{ ...input, queueId: 'old', targetId: 12 }] }));
  const q = load();
  assert.equal(q.list()[0].channel, 'qq');
  assert.equal(q.ack('old').ok, true);
  assert.equal(load().stats().sent, 1);
});
