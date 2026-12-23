import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { TarsSaveBus } from '../server/memory/tars-save.ts';
import { TarsMemoryEngine } from '../server/memory/tars-memory-engine.ts';
import { createSavesApiHandler } from '../server/routes/saves-api.ts';

function makeTmp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-w2-test-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  return root;
}

const owner = { channel: 'console', roomType: 'owner_console', isOwner: true };

test('TarsMemoryEngine: pure BM25 mode and graceful fallback when embedder throws', async t => {
  const root = makeTmp(t);
  const bus = new TarsSaveBus(root);
  bus.createSlot({ slotId: 'eng', agentName: 'Nova' });

  const engine = new TarsMemoryEngine(bus, {
    embedOne: async () => { throw new Error('onnx unavailable'); },
  });
  await engine.remember('eng', { scope: 'public', content: '喜欢科幻电影和热茶', tags: ['偏好'], caller: owner });
  await engine.remember('eng', { scope: 'public', content: '今天调试了文件锁', tags: ['开发'], caller: owner });

  const res = await engine.search('eng', { query: '热茶', caller: owner });
  assert.equal(res.mode, 'bm25');
  assert.equal(res.hits.length, 1);
  assert.equal(res.hits[0].vecCos, null);
  assert.ok(engine.summarizeRecent('eng', owner, 5).length === 2);
});

test('TarsMemoryEngine: hybrid cosine rerank reorders semantically closer hit and caches vectors', async t => {
  const root = makeTmp(t);
  const bus = new TarsSaveBus(root);
  bus.createSlot({ slotId: 'hyb', agentName: 'Nova' });

  let calls = 0;
  const fakeEmbed = async (text) => {
    calls += 1;
    // Normalized 4-d vectors: query "饮料" aligns strongly with entry "a" (tea) vs "b" (unrelated).
    if (text.includes('饮料') || text.includes('茶')) return Float32Array.from([1, 0, 0, 0]);
    return Float32Array.from([0, 1, 0, 0]);
  };
  const engine = new TarsMemoryEngine(bus, { embedOne: fakeEmbed, vecWeight: 0.7 });
  const a = await engine.remember('hyb', { scope: 'public', content: '喝茶很舒服', tags: ['生活'], caller: owner });
  const b = await engine.remember('hyb', { scope: 'public', content: '生活调试记录', tags: ['生活'], caller: owner });

  const res = await engine.search('hyb', { query: '生活 饮料', caller: owner });
  assert.equal(res.mode, 'bm25+onnx');
  assert.equal(res.hits[0].entry.id, a.id);
  assert.ok(res.hits[0].vecCos > 0.99);
  assert.ok(res.hits.find(h => h.entry.id === b.id).vecCos < 0.01);
  assert.ok(calls >= 3);
  const vecCache = path.join(root, 'hyb', 'L2-episodic', 'vectors.json');
  assert.equal(fs.existsSync(vecCache), true);
});

function callApi(handler, method, pathname, bodyObj = null, query = new URLSearchParams()) {
  return new Promise((resolve) => {
    const raw = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : Buffer.alloc(0);
    const req = Readable.from(raw.length ? [raw] : []);
    req.method = method;
    req.url = pathname;
    let statusCode = 200;
    const chunks = [];
    const res = {
      writeHead(code) { statusCode = code; },
      end(data) {
        if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
        resolve({ statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      },
    };
    void handler(req, res, pathname, query);
  });
}

test('saves-api: full slot -> remember -> search -> snapshot -> restore lifecycle', async t => {
  const root = makeTmp(t);
  const activeFile = path.join(root, 'active-save.json');
  const handler = createSavesApiHandler({ savesRoot: path.join(root, 'saves'), activeSlotFile: activeFile });

  const created = await callApi(handler, 'POST', '/api/saves/slots', { slotId: 'main', agentName: 'Echo' });
  assert.equal(created.statusCode, 200);
  const act = await callApi(handler, 'POST', '/api/saves/active', { slotId: 'main' });
  assert.equal(act.body.activeSlotId, 'main');

  await callApi(handler, 'POST', '/api/saves/remember', { scope: 'owner_private', content: '初始干净记忆' });
  const snap = await callApi(handler, 'POST', '/api/saves/snapshots', { label: 'clean' });
  await callApi(handler, 'POST', '/api/saves/remember', { scope: 'public', content: '污染条目' });

  const before = await callApi(handler, 'POST', '/api/saves/search', { query: '污染' });
  assert.equal(before.body.hits.length, 1);

  const restored = await callApi(handler, 'POST', '/api/saves/restore', { snapshotId: snap.body.snapshot.snapshotId });
  assert.equal(restored.statusCode, 200);

  const after = await callApi(handler, 'POST', '/api/saves/search', { query: '污染' });
  assert.equal(after.body.hits.length, 0);
});
