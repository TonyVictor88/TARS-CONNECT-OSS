import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DocumentStore } from '../qq-bridge/src/core/document-store.mjs';

function makeStore(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-doc-store-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  return { root, store: new DocumentStore(root, 'test-owner', options) };
}

test('DocumentStore: read missing returns null revision and data', async t => {
  const { store } = makeStore(t);
  const snap = await store.read('s_test_01', 'notes');
  assert.deepEqual(snap, { revision: null, data: null });
});

test('DocumentStore: create, read, optimistic update and conflict rejection', async t => {
  const { store } = makeStore(t);
  const created = await store.save('s_test_01', {
    key: 'intents',
    revision: null,
    data: { schema: 1, items: ['hello'] },
  });
  assert.match(created.revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(created.data, { schema: 1, items: ['hello'] });

  const readBack = await store.read('s_test_01', 'intents');
  assert.deepEqual(readBack, created);

  await assert.rejects(
    () => store.save('s_test_01', { key: 'intents', revision: null, data: { schema: 1, items: [] } }),
    /版本冲突/,
  );

  await assert.rejects(
    () => store.save('s_test_01', { key: 'intents', revision: 'stale-rev', data: { schema: 1, items: [] } }),
    /版本冲突/,
  );

  const updated = await store.save('s_test_01', {
    key: 'intents',
    revision: created.revision,
    data: { schema: 1, items: ['hello', 'world'] },
  });
  assert.notEqual(updated.revision, created.revision);
  assert.deepEqual((await store.read('s_test_01', 'intents')).data, { schema: 1, items: ['hello', 'world'] });
});

test('DocumentStore: rejects invalid sessionId, key, traversal and oversized payload', async t => {
  const { store } = makeStore(t, { maxBytes: 128 });
  await assert.rejects(() => store.read('../escape', 'notes'), /无效会话 ID/);
  await assert.rejects(() => store.read('s/sub', 'notes'), /无效会话 ID/);
  await assert.rejects(() => store.read('s_ok', '../notes'), /无效文档 key/);
  await assert.rejects(() => store.read('s_ok', 'BadKey'), /无效文档 key/);
  await assert.rejects(
    () => store.save('s_ok', { key: 'notes', revision: null, data: { text: 'x'.repeat(200) } }),
    /超过大小上限/,
  );
  await assert.rejects(
    () => store.save('s_ok', { key: 'notes', revision: '', data: { ok: true } }),
    /revision/,
  );
});

test('DocumentStore: serializes concurrent saves so only one wins per revision', async t => {
  const { store } = makeStore(t);
  const results = await Promise.allSettled([
    store.save('s_race', { key: 'state', revision: null, data: { v: 1 } }),
    store.save('s_race', { key: 'state', revision: null, data: { v: 2 } }),
  ]);
  const fulfilled = results.filter(r => r.status === 'fulfilled');
  const rejected = results.filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /版本冲突/);
});
