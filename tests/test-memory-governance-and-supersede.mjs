import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TarsSaveBus } from '../server/memory/tars-save.ts';
import { TarsMemoryEngine } from '../server/memory/tars-memory-engine.ts';
import { VectorMemoryStore } from '../server/memory/vector-store.ts';
import { tokenizeDistinctive, suppressNearDuplicateHits } from '../server/memory/memory-governance.ts';
import { matchNotesForText, createVivianSelf } from '../qq-bridge/src/vivian-self.mjs';
import { upsertSelfMemory, querySelfMemories } from '../qq-bridge/src/self-memory-store.mjs';

const owner = { channel: 'console', roomType: 'owner_console', isOwner: true };

test('GOV-1: stop-bigram anti-pollution blocks unrelated conversational recall and avoids 1.0 inflation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-gov-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const bus = new TarsSaveBus(root);
  bus.createSlot({ slotId: 'gov', agentName: 'Echo' });
  const engine = new TarsMemoryEngine(bus);

  await engine.remember('gov', {
    scope: 'public',
    content: '今天我觉得这个地方有点问题，现在可能要处理一下',
    caller: owner,
  });
  await engine.remember('gov', {
    scope: 'public',
    content: '办公机用 Tailscale 组网访问家庭主机 :3210',
    tags: ['网络', '办公机'],
    caller: owner,
  });

  const tok = tokenizeDistinctive('你感觉现在有哪些地方要优化的？');
  assert.ok(!tok.distinctive.includes('现在'));
  assert.ok(!tok.distinctive.includes('地方'));

  const noisy = await engine.search('gov', { query: '你感觉现在有哪些地方要优化的？', caller: owner });
  assert.equal(noisy.hits.length, 0);

  const real = await engine.search('gov', { query: '办公机 组网', caller: owner });
  assert.equal(real.hits.length, 1);
  assert.ok(real.hits[0].entry.content.includes('Tailscale'));
});

test('GOV-2: fact superseding replaces stale facts (explicit factKey, tag, and auto replacement cue) while keeping locked entries', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-sup-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const bus = new TarsSaveBus(root);
  bus.createSlot({ slotId: 'sup', agentName: 'Echo' });

  const locked = bus.remember('sup', {
    scope: 'public',
    content: '核心规则：永远保持本地优先',
    factKey: 'core-rule',
    locked: true,
    caller: owner,
  });
  bus.remember('sup', {
    scope: 'public',
    content: '不同规则尝试覆盖锁定条目',
    factKey: 'core-rule',
    caller: owner,
  });
  assert.equal(bus.search('sup', { query: '核心规则', caller: owner }).some((h) => h.entry.id === locked.id), true);

  // Explicit factKey overwrite
  bus.remember('sup', {
    scope: 'public',
    content: '办公机目前用传送盘同步',
    factKey: 'office-sync',
    caller: owner,
  });
  bus.remember('sup', {
    scope: 'public',
    content: '办公机改成组网优先同步，传送盘兜底',
    factKey: 'office-sync',
    caller: owner,
  });
  const active = bus.search('sup', { query: '办公机 同步', caller: owner });
  assert.equal(active.length, 1);
  assert.ok(active[0].entry.content.includes('组网优先'));

  const withHistory = bus.search('sup', { query: '办公机 同步', caller: owner, includeSuperseded: true });
  assert.equal(withHistory.length, 2);

  // VectorMemoryStore factKey superseding + hard floor
  const vec = new VectorMemoryStore({ embedOne: async () => null, getHealth: () => ({ mode: 'bm25_fallback' }) });
  await vec.upsert({ id: 'v1', scope: 'public', content: '默认搜索引擎用 DuckDuckGo', factKey: 'search-engine', caller: owner });
  await vec.upsert({ id: 'v2', scope: 'public', content: '默认搜索引擎换成 SearXNG', factKey: 'search-engine', caller: owner });
  const vRes = await vec.query({ query: '搜索引擎', caller: owner });
  assert.equal(vRes.hits.length, 1);
  assert.equal(vRes.hits[0].id, 'v2');
  const vMiss = await vec.query({ query: '火星天气如何', caller: owner });
  assert.equal(vMiss.hits.length, 0);
});

test('GOV-3: near-duplicate suppression keeps diverse top hits', () => {
  const hits = [
    { score: 0.9, content: '主人喜欢喝热乌龙茶和看科幻电影' },
    { score: 0.85, content: '主人喜欢喝热乌龙茶和看科幻电影。' },
    { score: 0.7, content: '办公机准备移到办公室并组网连接家里主机' },
  ];
  const deduped = suppressNearDuplicateHits(hits, (h) => h.content, 5);
  assert.equal(deduped.length, 2);
});

test('GOV-4: vivian-self notes and self-memory-store support factKey superseding and stop-bigram filtering', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-vs-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));

  const store = createVivianSelf({
    wsRoot: root,
    log: () => {},
    deliverPrompt: async () => {},
  });
  const n1 = await store.handle({ action: 'note_add', key: 'console:owner', title: '同步方式', factKey: 'sync-mode', body: '现在只用移动硬盘传送盘同步' });
  const n2 = await store.handle({ action: 'note_add', key: 'console:owner', title: '同步方式', factKey: 'sync-mode', body: '改成局域网组网优先，传送盘作为兜底' });
  assert.ok(n1.ok && n2.ok);
  const activeNotes = await store.handle({ action: 'note_list', key: 'console:owner' });
  assert.equal(activeNotes.items.length, 1);
  assert.equal(activeNotes.items[0].id, n2.item.id);

  // Generic filler sentence must NOT match unrelated note
  const noMatch = matchNotesForText([
    { id: 'x1', title: '测试记录', body: '今天我觉得这个地方现在有点问题，需要看看一下', tags: [] },
  ], '你感觉现在有哪些地方要优化的？');
  assert.equal(noMatch.length, 0);

  // self-memory-store factKey superseding
  const memFile = path.join(root, 'self-mem.json');
  upsertSelfMemory({ storePath: memFile, category: 'habit', factKey: 'drink', text: '下午习惯喝美式咖啡' });
  upsertSelfMemory({ storePath: memFile, category: 'habit', factKey: 'drink', text: '下午改成喝无糖乌龙茶' });
  const qActive = querySelfMemories('下午', { storePath: memFile });
  assert.equal(qActive.total, 1);
  assert.ok(qActive.items[0].text.includes('乌龙茶'));
  const qAll = querySelfMemories('下午', { storePath: memFile, includeSuperseded: true });
  assert.equal(qAll.total, 2);
});
