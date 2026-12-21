import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createEmptyStore,
  upsertKnowledgeEntry,
  searchChatKnowledge,
  migrateConfirmedSlangToKnowledge,
  loadKnowledgeStore,
  saveKnowledgeStoreAtomic,
  syncGroupMemberEntities,
  createKnowledgeResearchQueue,
} from '../qq-bridge/src/chat-knowledge.js';

test('CK-1 写门禁：verified meme 必须带来源；未核实 candidate 不进入在线检索', () => {
  const store = createEmptyStore();
  const bad = upsertKnowledgeEntry(store, {
    kind: 'meme',
    scope: 'global',
    term: '纯猜梗',
    meaning: '没有来源的猜测词义',
    status: 'verified',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'verified_meme_requires_source');

  const cand = upsertKnowledgeEntry(store, {
    kind: 'meme',
    scope: 'global',
    term: '未核实词',
    meaning: '还在研究中的候选',
    sources: ['gengwiki:test'],
    status: 'candidate',
  });
  assert.equal(cand.ok, true);
  assert.equal(searchChatKnowledge(store, { query: '未核实词', roomKey: 'group:1' }).length, 0);
});

test('CK-2 房间隔离：group:A 实体卡与私梗绝不串台到 group:B 或 private:P', () => {
  const store = createEmptyStore();
  upsertKnowledgeEntry(store, {
    kind: 'entity',
    scope: 'group:1001',
    term: '老王',
    aliases: ['王总'],
    meaning: '群 1001 里的嵌入式大佬',
    status: 'verified',
  });
  upsertKnowledgeEntry(store, {
    kind: 'entity',
    scope: 'private:2002',
    term: '秘密代号',
    meaning: '仅私聊 2002 可见',
    status: 'verified',
  });
  upsertKnowledgeEntry(store, {
    kind: 'meme',
    scope: 'global',
    term: '哈基米',
    meaning: '猫咪的代称，源于赛马娘蜂蜜歌二创',
    sources: ['gengwiki:哈基米'],
    status: 'verified',
  });

  const inA = searchChatKnowledge(store, { query: '王总', roomKey: 'group:1001' });
  assert.equal(inA.length, 1);
  assert.equal(inA[0].entry.term, '老王');

  const inB = searchChatKnowledge(store, { query: '老王', roomKey: 'group:9999' });
  assert.equal(inB.length, 0);

  const privInGroup = searchChatKnowledge(store, { query: '秘密代号', roomKey: 'group:1001' });
  assert.equal(privInGroup.length, 0);

  const globalInB = searchChatKnowledge(store, { query: '猫咪代称', roomKey: 'group:9999' });
  assert.equal(globalInB.length, 1);
  assert.equal(globalInB[0].entry.term, '哈基米');
});

test('CK-3 清洗迁移：只迁入 confirmed 且有释义的词条，丢弃 candidate，并支持原子落盘读取', () => {
  const { store, migrated, skipped } = migrateConfirmedSlangToKnowledge([
    { content: 'DSH', meaning: 'DeepSeek Harness 框架', status: 'confirmed', sources: ['https://example.com'] },
    { content: '坏词条', meaning: '', status: 'confirmed' },
    { content: '候选词', meaning: '尚未核实', status: 'candidate' },
  ]);
  assert.equal(migrated, 1);
  assert.equal(skipped, 2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-test-'));
  try {
    const file = path.join(tmpDir, 'chat-knowledge.json');
    saveKnowledgeStoreAtomic(file, store);
    const loaded = loadKnowledgeStore(file);
    assert.equal(loaded.entries.length, 1);
    assert.equal(loaded.entries[0].term, 'DSH');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CK-4 群成员实体同步：按 group:<id> 隔离生成 entity 卡，拒绝非群作用域', () => {
  const store = createEmptyStore();
  const denied = syncGroupMemberEntities(store, 'private:123', [{ userId: '1', nickname: 'Alice' }]);
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'group_scope_required');
  assert.equal(denied.synced, 0);

  const ok = syncGroupMemberEntities(store, 'group:888', [
    { userId: '101', nickname: '阿明', card: '明哥', role: 'admin' },
    { userId: '102', nickname: '小红', card: '' },
  ]);
  assert.equal(ok.ok, true);
  assert.equal(ok.synced, 2);

  const hitByNick = searchChatKnowledge(store, { query: '阿明', roomKey: 'group:888', kinds: ['entity'] });
  assert.equal(hitByNick.length, 1);
  assert.equal(hitByNick[0].entry.term, '明哥');
  assert.equal(searchChatKnowledge(store, { query: '阿明', roomKey: 'group:999', kinds: ['entity'] }).length, 0);
});

test('CK-5 后台异步查证队列：miss 入队查 GengWiki 自动入库，冷却期内去重不重复查', async () => {
  const store = createEmptyStore();
  let calls = 0;
  let savedCount = 0;
  const q = createKnowledgeResearchQueue({
    getStore: () => store,
    saveStore: () => { savedCount += 1; },
    queryGengWiki: async (term) => {
      calls += 1;
      return {
        hit: true,
        meaning: `${term} 的已核实释义`,
        sources: [`https://gengwiki.example/${encodeURIComponent(term)}`],
      };
    },
    cooldownMs: 60_000,
  });

  assert.equal(q.enqueue('x').queued, false);
  const first = q.enqueue('绝绝子');
  assert.equal(first.queued, true);
  const dup = q.enqueue('绝绝子');
  assert.equal(dup.queued, false);

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 1);
  assert.equal(savedCount, 1);
  const hits = searchChatKnowledge(store, { query: '绝绝子', roomKey: 'group:1', kinds: ['meme'] });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].entry.status, 'verified');
});
