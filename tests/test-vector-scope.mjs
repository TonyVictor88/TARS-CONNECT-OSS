import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { VectorMemoryStore } from '../server/memory/vector-store.ts';
import { createMemoryApiHandler } from '../server/routes/memory-api.ts';

const embed = { embedOne: async () => null, getHealth: () => ({ mode: 'bm25_fallback' }) };
const group = id => ({ roomType: 'group', groupId: id, channel: 'qq' });
const record = (id, g, content) => ({ id, scope: 'group:' + g, caller: group(g), content });

test('TARS-041 scope and id identify a record even after a same-scope update', async () => {
  const store = new VectorMemoryStore(embed);
  await store.upsert(record('1', 'A', 'old'));
  await store.upsert(record('1', 'B', 'second'));
  await store.upsert(record('1', 'A', 'updated'));
  await assert.rejects(store.upsert({ ...record('1', 'B', 'wrong'), caller: group('A') }), /Forbidden/);
  assert.equal(store.count(), 2);
  for (const [room, content] of [['A', 'updated'], ['B', 'second']]) {
    const { hits } = await store.query({ query: '', caller: group(room) });
    assert.deepEqual(hits.map(h => [h.id, h.content]), [['1', content]]);
  }
  assert.equal(new VectorMemoryStore(embed).count(), 0);
});

test('TARS-041 generated ids do not collide in the same millisecond', async t => {
  t.mock.method(Date, 'now', () => 123);
  const store = new VectorMemoryStore(embed);
  const handler = createMemoryApiHandler(store);
  const insert = async content => {
    const req = Object.assign(Readable.from([JSON.stringify({ content })]), { method: 'POST' });
    const res = { writeHead(code) { this.code = code; }, end(data) { this.data = JSON.parse(data); } };
    await handler(req, res, '/api/memory/upsert');
    assert.equal(res.code, 200);
    return res.data.id;
  };
  const ids = await Promise.all(['first', 'second'].map(insert));
  assert.notEqual(ids[0], ids[1]);
  assert.equal(store.count(), 2);
});

test('TARS-041 optional capacity rejects a new record without evicting existing rooms', async () => {
  const store = new VectorMemoryStore(embed, { maxRecords: 1 });
  const out = await Promise.allSettled([store.upsert(record('1','A','x')), store.upsert(record('1','B','y'))]);
  assert.equal(out[0].status, 'fulfilled');
  assert.equal(out[1].reason?.code, 'MEMORY_FULL');
  assert.equal((await store.upsert(record('1','A','v2'))).content, 'v2');
  assert.equal(store.health().maxRecords, 1);
});
