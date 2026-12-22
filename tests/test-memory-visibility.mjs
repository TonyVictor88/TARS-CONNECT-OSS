import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditAndCleanSelfMemory, querySelfMemories, upsertSelfMemory } from '../qq-bridge/src/self-memory-store.mjs';
import { source, section, loadBlock } from './source-fixture.mjs';

function prepare(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-scope-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'fixture.json');
  const entries = [{ scope: 'owner_private' }, { visibility: 'owner_private' }, { private: true }, { scope: 'public' }]
    .map((meta, i) => ({ ...meta, id: 'row' + i, text: 'fixture note ' + i, pinned: i !== 3 }));
  fs.writeFileSync(storePath, JSON.stringify({ version: 1, entries }));
  return storePath;
}

test('TARS-040 MCP group filter runs before sorting, counts and limit', async t => {
  const storePath = prepare(t);
  const src = source('mcp-snowluma-safe.js');
  const part = section(src, "'qq_self_memory_query',\n  '查询", "\n);");
  const handler = loadBlock('', part.slice(part.indexOf('async ({ query')), {
    querySelfMemories: (query, opts) => querySelfMemories(query, { ...opts, storePath }),
    serializeModelData: JSON.stringify,
  });
  for (const key of ['group:11', 'group:22']) {
    const result = await handler({ key, query: 'fixture', limit: 1 });
    const { total, items } = JSON.parse(result.content[0].text);
    assert.equal(total, 1);
    assert.deepEqual(items.map(x => x.id), ['row3']);
  }
  assert.equal(querySelfMemories('fixture', { storePath }).total, 4);
});

test('TARS-040 updates retain privacy markers and audit does not deduplicate across scopes', t => {
  const storePath = prepare(t);
  for (const id of ['row0', 'row1', 'row2', 'row3']) {
    upsertSelfMemory({ storePath, id, text: 'synthetic repeated note', pinned: false });
  }
  const entries = querySelfMemories('synthetic', { storePath }).items;
  assert.equal(entries.find(e => e.id === 'row0').scope, 'owner_private');
  assert.equal(entries.find(e => e.id === 'row1').visibility, 'owner_private');
  assert.equal(entries.find(e => e.id === 'row2').private, true);
  assert.equal(auditAndCleanSelfMemory({ storePath }).stats.dedupedCount, 0);
});
