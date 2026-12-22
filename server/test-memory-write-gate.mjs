import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isRawPerceptionDump,
  validateMemoryWrite,
  createSnapshotManager,
  computeMemoryScore,
  applyMemoryDecayAndSummarize,
} from '../qq-bridge/src/memory-write-gate.mjs';

test('MWG-1 原始感知流拦截：data URI、长 base64、帧/OCR JSON 与纯时间戳均被拦下', () => {
  assert.equal(isRawPerceptionDump('data:image/png;base64,iVBORw0KGgo=').isRaw, true);
  assert.equal(isRawPerceptionDump('A'.repeat(200)).isRaw, true);
  assert.equal(isRawPerceptionDump('{"bbox":[1,2,3,4],"text":"abc"}').isRaw, true);
  assert.equal(isRawPerceptionDump('2026-12-20T12:00:00Z').isRaw, true);
  assert.equal(isRawPerceptionDump(JSON.stringify({ big: 'x'.repeat(300) })).isRaw, true);
  assert.equal(isRawPerceptionDump('主人说今晚一起打杀戮尖塔2').isRaw, false);
});

test('MWG-2 Text2Mem 双层校验：拦坏教训/缺依据/重复条目，放行正常事实', () => {
  const noEv = validateMemoryWrite({ kind: 'lesson', text: '群里别总重复接梗' });
  assert.equal(noEv.ok, false);
  assert.equal(noEv.layer, 'contract');

  const badLesson = validateMemoryWrite({
    kind: 'lesson',
    text: '认：毛病=堆梗，复盘认毛病落地有效',
    source: 'reflection',
  });
  assert.equal(badLesson.ok, false);
  assert.equal(badLesson.error, 'telegraph_lesson_blocked');

  const dup = validateMemoryWrite({
    kind: 'experience',
    text: '主人喜欢安静一点',
    existingTexts: ['主人喜欢安静一点'],
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.error, 'duplicate_entry');

  const good = validateMemoryWrite({
    kind: 'experience',
    text: '主人说今晚想早点休息，别太晚发消息',
    source: 'conversation',
    existingTexts: ['完全不同的旧记忆'],
  });
  assert.equal(good.ok, true);
});

test('MWG-3 Letta 快照管理器：原子留底、按限额淘汰旧快照、安全回滚', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mwg-snap-'));
  try {
    const target = path.join(tmpDir, 'intents.json');
    const bakDir = path.join(tmpDir, 'snapshots');
    const mgr = createSnapshotManager(bakDir, { maxKeep: 2 });

    fs.writeFileSync(target, JSON.stringify({ v: 1 }), 'utf8');
    const s1 = mgr.snapshotFile(target, 'intents');
    assert.equal(s1.ok, true);

    fs.writeFileSync(target, JSON.stringify({ v: 2 }), 'utf8');
    mgr.snapshotFile(target, 'intents');

    fs.writeFileSync(target, JSON.stringify({ v: 3 }), 'utf8');
    mgr.snapshotFile(target, 'intents');

    const list = mgr.listSnapshots('intents');
    assert.equal(list.length, 2);

    const restored = mgr.restoreSnapshot(target, s1.name);
    // s1 已被 maxKeep=2 淘汰，验证回滚拒绝不存在的快照
    assert.equal(restored.ok, false);

    const latest = mgr.restoreSnapshot(target, list[0].name);
    assert.equal(latest.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).v, 3);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test('MWG-4 流式记忆总结与遗忘机制：置顶永不遗忘、旧低优琐事淘汰、退温记忆压缩成摘要', () => {
  const now = Date.parse('2026-12-20T00:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;

  const pinned = { id: 'p1', text: '核心身份立场', pinned: true, importance: 0.1, updatedAt: new Date(now - 200 * day).toISOString() };
  const fresh = { id: 'f1', text: '昨天约定一起打尖塔2', importance: 0.8, hitCount: 2, updatedAt: new Date(now - 1 * day).toISOString() };
  const fading = { id: 'm1', text: '某天聊到赛博朋克联名', importance: 0.5, hitCount: 1, updatedAt: new Date(now - 40 * day).toISOString() };
  const stale = { id: 's1', text: '无关路人刷的一张表情', importance: 0.15, hitCount: 0, updatedAt: new Date(now - 60 * day).toISOString() };

  assert.equal(computeMemoryScore(pinned, { now }), Number.POSITIVE_INFINITY);
  assert.ok(computeMemoryScore(fresh, { now }) > computeMemoryScore(fading, { now }));

  const out = applyMemoryDecayAndSummarize([pinned, fresh, fading, stale], {
    now,
    halfLifeDays: 14,
    forgetThreshold: 0.15,
    hardExpireDays: 45,
    maxActive: 10,
  });

  assert.deepEqual(out.retained.map((x) => x.id), ['p1', 'f1']);
  assert.deepEqual(out.archived.map((x) => x.id), ['m1']);
  assert.deepEqual(out.dropped.map((x) => x.id), ['s1']);
  assert.ok(out.summaryEntry && out.summaryEntry.text.includes('历史归档（1条）'));
});
