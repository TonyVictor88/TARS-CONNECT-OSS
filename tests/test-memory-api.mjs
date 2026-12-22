import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createMemoryApiHandler } from '../server/routes/memory-api.ts';

async function request(route, chunks) {
  const calls = [];
  const handler = createMemoryApiHandler({
    query: async opts => { calls.push(opts); return { hits: [] }; },
    upsert: async opts => { calls.push(opts); return opts; },
  });
  const req = Object.assign(Readable.from(chunks), { method: 'POST' });
  const res = {
    writeHead(code) { this.code = code; },
    end(data) { this.data = JSON.parse(data); },
  };
  assert.equal(await handler(req, res, '/api/memory/' + route), true);
  return { calls, res };
}

test('TARS-021 reject malformed and excessive JSON before store access', async () => {
  for (const route of ['query', 'upsert']) {
    for (const text of ['{', '', '[]', 'null', 'true']) {
      const { calls, res } = await request(route, [text]);
      assert.equal(res.code, 400);
      assert.equal(calls.length, 0);
    }
    const { calls, res } = await request(route, ['{"content":"', '字'.repeat(100000), '"}']);
    assert.equal(res.code, 413);
    assert.equal(calls.length, 0);
  }
});

test('TARS-021 accept a valid request split across UTF-8 bytes', async () => {
  const data = Buffer.from('{"query":"猫"}');
  const { calls, res } = await request('query', [data.subarray(0, 11), data.subarray(11)]);
  assert.equal(res.code, 200);
  assert.equal(calls[0].query, '猫');
});
