import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSnapshotManager } from '../qq-bridge/src/memory-write-gate.mjs';

test('TARS-039 rapid snapshots retain the latest two versions even with copied timestamps', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-order-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: 1700000000000 });
  const target = path.join(dir, 'active.json');
  const dest = path.join(dir, 'versions');
  const mgr = createSnapshotManager(dest, { maxKeep: 2 });
  const made = [];
  for (let i = 1; i <= 4; i++) {
    fs.writeFileSync(target, JSON.stringify({ i }));
    fs.utimesSync(target, 1600000000, 1600000000);
    if (i === 1) mgr.snapshotFile(target, 'doc-alt');
    made.push(mgr.snapshotFile(target, 'doc'));
  }
  assert.deepEqual(mgr.listSnapshots('doc').map(x => x.name), [made[3].name, made[2].name]);
  assert.equal(mgr.listSnapshots('doc-alt').length, 1);
  assert.equal(mgr.restoreSnapshot(target, made[3].name).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).i, 4);
});
