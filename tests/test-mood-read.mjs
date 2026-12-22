import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withImports, postJson } from './isolated-modules.mjs';
import { VectorMemoryStore } from '../server/memory/vector-store.ts';
import { createMemoryApiHandler } from '../server/routes/memory-api.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mood-read-'));
const prev = process.env.TARS_MEMORY_BASE_URL;
const local = path.join(dir, 'state.json');
const mood = { total: 71, emotions: { '开心': 3, '难过': 1 }, updatedAt: Date.now() - 1000 };
const bridge = { ok: true, mood: { ...mood, total: 62 }, exists: true };
const snapshot = { version: 1, key: 'mood_global', mood, expiresAt: Date.now() + 60000 };
fs.writeFileSync(local, JSON.stringify({ moodGlobal: { mood: { ...mood, total: 44 } } }));
fs.writeFileSync(path.join(dir, 'config.json'), '{}');
const hook = {
  '/server/data/local/paths.ts': [
    'export const TARS_CONNECT_ROOT=' + JSON.stringify(dir) + ';',
    'export const BRIDGE_CONFIG=' + JSON.stringify(path.join(dir, 'config.json')) + ';',
    'export const MOOD_STATE_FILE=' + JSON.stringify(local) + ';',
    'export const MOOD_SHADOW_FILE=' + JSON.stringify(path.join(dir, 'shadow.jsonl')) + ';',
    'export const readPorts=()=>({bridgeCtrl:3100});',
  ].join('\n'),
  '/server/data/local/bridge-client.ts': [
    'export const probePort=async()=>globalThis.__mood.online;',
    'export const bridgeApi=async(path)=>{ if(path.includes("/mood?")){globalThis.__mood.calls++;return globalThis.__mood.bridge;}return {} };',
  ].join('\n'),
  '/server/data/local/low-power.ts': 'export const AWARENESS_DEFAULT_PORT=3220, awarenessGetJson=async()=>({ok:false})',
};
const plugin = await withImports(hook, () => import('../plugins/mood/index.ts'));
let handler;
await plugin.default.register({ addRoute: (_, __, fn) => { handler = fn; }, json: (res, status, data) => Object.assign(res, { status, data }) });
test.after(() => {
  if (prev === undefined) delete process.env.TARS_MEMORY_BASE_URL;
  else process.env.TARS_MEMORY_BASE_URL = prev;
  delete globalThis.__mood;
  return fs.promises.rm(dir, { recursive: true, force: true });
});
async function request(options = {}) {
  globalThis.__mood = { calls: 0, online: true, bridge, ...options };
  const res = {};
  await handler({}, res, new URLSearchParams());
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  return { ...res.data, calls: globalThis.__mood.calls };
}

test('TARS-042 never send the default admin mood lookup into semantic search', async (t) => {
  const embedded = [];
  const store = new VectorMemoryStore({
    embedOne: async (text) => { embedded.push(text); return null; },
    getHealth: () => ({ mode: 'bm25_fallback' }),
  });
  const api = createMemoryApiHandler(store);
  const route = (req, res) => api(req, res, req.url);
  await postJson(route, '/api/memory/upsert', { id: 'mood_global', scope: 'public', content: JSON.stringify(snapshot) });
  embedded.length = 0;
  t.mock.method(globalThis, 'fetch', async (_, opts) => {
    const res = await postJson(route, '/api/memory/query', JSON.parse(opts.body));
    assert.equal(res.data.hits.length, 1);
    return Response.json(res.data);
  });
  delete process.env.TARS_MEMORY_BASE_URL;
  const localRead = await request();
  assert.equal(localRead.moodSource, 'bridge_fallback');
  assert.equal(localRead.calls, 1);
  assert.equal(embedded.length, 0);
  process.env.TARS_MEMORY_BASE_URL = 'http://127.0.0.1:3210';
  const semantic = await request();
  assert.equal(semantic.mood.total, 62);
  assert.equal(semantic.calls, 1);
  assert.equal(embedded.length, 1);
});

test('TARS-042 explicit provider accepts exact current snapshot or legacy structured items', async (t) => {
  process.env.TARS_MEMORY_BASE_URL = 'http://127.0.0.1:5000';
  let body;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push({ url, opts });
    return Response.json(body);
  });
  for (body of [{ ok: true, snapshot }, { items: [{ mood }] }, { results: [{ value: mood }] }]) {
    const out = await request();
    assert.equal(out.moodSource, 'memory');
    assert.equal(out.mood.total, 71);
    assert.equal(out.mood.updatedAt, mood.updatedAt);
    assert.equal(out.mood.emotions['开心'], 3);
    assert.equal(out.stale, false);
    assert.equal(out.calls, 0);
  }
  assert.equal(requests.length, 3);
  assert.equal(JSON.parse(requests[0].opts.body).query, 'mood_global');
  assert.equal(requests[0].opts.redirect, 'error');
});

test('TARS-042 expired, unrelated, malformed or denied snapshots fall back without leaking raw hits', async (t) => {
  process.env.TARS_MEMORY_BASE_URL = 'http://localhost:5000';
  let body;
  t.mock.method(globalThis, 'fetch', async () => Response.json(body));
  for (body of [
    { snapshot: { ...snapshot, version: 2 } },
    { snapshot: { ...snapshot, key: 'private:1' } },
    { snapshot: { ...snapshot, expiresAt: 1 } },
    { ok: false, items: [{ mood }] },
    { items: [{ key: 'different', mood }] },
    { items: [{ id: 'private:test', mood }] },
    { items: [{ mood: { ...mood, stale: true } }] },
    { snapshot: { ...snapshot, mood: { ...mood, updatedAt: 0 } } },
    { results: [{ stale: true, mood }] },
    { results: [{ mood: { total: null } }] },
    { hits: [{ content: 'unrelated-private-text' }] },
  ]) {
    const out = await request();
    assert.equal(out.moodSource, 'bridge_fallback', JSON.stringify(body));
    assert.equal(out.calls, 1);
    assert.doesNotMatch(JSON.stringify(out), /unrelated-private-text/);
  }
  const offline = await request({ online: false });
  assert.equal(offline.moodSource, 'local_file_stale');
  assert.equal(offline.mood.total, 44);
  assert.equal(offline.stale, true);
  const badBridge = await request({ bridge: { ok: false, mood: { total: null } } });
  assert.equal(badBridge.moodSource, 'local_file_stale');
  const reset = await request({ bridge: { ok: true, exists: false, mood: null } });
  assert.equal(reset.moodSource, 'none');
});
