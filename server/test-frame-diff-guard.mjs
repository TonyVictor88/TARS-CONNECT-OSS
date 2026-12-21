import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createWatchFramePool } from '../qq-bridge/src/watch-frame-pool.mjs';
import { compareScreenFrames, createActionFrameTracker } from '../qq-bridge/src/frame-diff-guard.mjs';

test('WFP-1 watch-frame-pool 自动哈希去重静止/重复帧', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfp-dedup-'));
  try {
    const pool = createWatchFramePool({ dir: tmpDir });
    const same = Buffer.from('identical-frame-bytes');
    const other = Buffer.from('different-frame-bytes-xyz');

    const r1 = pool.writeFrame(same, { tag: 'watch' });
    const r2 = pool.writeFrame(same, { tag: 'watch' });
    const r3 = pool.writeFrame(other, { tag: 'watch' });

    assert.equal(r1.deduped, false);
    assert.equal(r2.deduped, true);
    assert.equal(r2.path, r1.path);
    assert.equal(r3.deduped, false);
    assert.deepEqual(pool.getStats(), { written: 2, deduped: 1, lastHash: r3.hash });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FDG-1 compareScreenFrames 识别界面未变化与变化幅度', () => {
  const a = Buffer.from('screen-a');
  const b = Buffer.from('screen-b-longer');
  const same = compareScreenFrames(a, Buffer.from('screen-a'));
  assert.equal(same.changed, false);
  assert.equal(same.reason, 'unchanged');
  assert.ok(same.hint.includes('界面无变化'));

  const diff = compareScreenFrames(a, b);
  assert.equal(diff.changed, true);
  assert.ok(diff.deltaBytes > 0);
});

test('FDG-2 createActionFrameTracker 去重静止操作帧、超上限驱逐并生成流式摘要', () => {
  const tracker = createActionFrameTracker({ maxFrames: 2 });
  const r1 = tracker.push({ step: 1, action: 'click', buf: Buffer.from('f1'), note: '打开设置' });
  const r2 = tracker.push({ step: 2, action: 'click', buf: Buffer.from('f1'), note: '连点无效' });
  const r3 = tracker.push({ step: 3, action: 'type', buf: Buffer.from('f2'), note: '输入关键字' });
  const r4 = tracker.push({ step: 4, action: 'scroll', buf: Buffer.from('f3'), note: 'data:image/png;base64,abc123' });

  assert.equal(r1.kept, true);
  assert.equal(r2.deduped, true);
  assert.equal(r3.kept, true);
  assert.equal(r4.kept, true);

  const snap = tracker.snapshot();
  assert.equal(snap.activeCount, 2);
  assert.equal(snap.evictedCount, 1);
  assert.equal(snap.dedupedCount, 1);
  assert.ok(snap.summaryText.includes('#1 打开设置'));
  assert.equal(snap.activeFrames[1].note, '[已过滤原始感知流]');
});
