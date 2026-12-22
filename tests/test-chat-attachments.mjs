import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withImports, postJson } from './isolated-modules.mjs';
import { source, section, loadBlock } from './source-fixture.mjs';
import { postWithWriteGate } from '../plugins/_shared/write-client.js';

const file = { name: '测试.txt', dataBase64: Buffer.from('example').toString('base64') };
const request = { text: 'look', attachments: [file] };

async function fixture(t) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), '本地 附件-'));
  const uploads = path.join(dir, 'state/direct-chat-uploads');
  const orig = path.join(dir, 'mine.txt');
  fs.writeFileSync(orig, 'mine');
  const replies = [], routes = new Map(), sent = [];
  const config = path.join(dir, 'config.json');
  const ctrl = globalThis.__chatFixture = { up: true };
  t.after(async () => {
    delete globalThis.__chatFixture;
    await fs.promises.rm(dir, { recursive: true, force: true });
  });
  await withImports({
    '/server/config.ts': 'export const BRIDGE_CONFIG=' + JSON.stringify(config),
    '/server/probe.ts': 'export const probeTcp=async()=>({up:globalThis.__chatFixture.up});',
  }, async () => {
    const plugin = (await import('../plugins/chat/index.ts?' + encodeURIComponent(dir))).default;
    plugin.register({
      addRoute: (_, p, handler) => routes.set(p, handler),
      json: (res, status, data) => { res.status = status; res.data = data; },
      log() {},
    });
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:3100/api/direct-chat');
    sent.push(JSON.parse(init.body));
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply ?? Response.json({ ok: true, recorded: true, queued: true, requestId: 'm1' });
  });
  const list = () => fs.existsSync(uploads) ? fs.readdirSync(uploads, { recursive: true })
    .map(f => path.join(uploads, f)).filter(p => fs.statSync(p).isFile()) : [];
  return { orig, ctrl, uploads, list, sent, replies,
    post: body => postJson(routes.get('/api/chat/send'), '/api/chat/send', body) };
}

test('invalid final text, count, encoding, total wire budget or unavailable bridge writes nothing', async t => {
  const f = await fixture(t);
  for (const [body, status] of [
    [{ ...request, text: 'a'.repeat(4000) }, 400],
    [{ attachments: Array(7).fill(file) }, 400],
    [{ attachments: [file, { dataBase64: 'a!xx' }] }, 400],
    [{ attachments: [{ dataBase64: 'YQ=' }] }, 400],
    [{ attachments: [{ dataBase64: 'x'.repeat(12 * 1024 * 1024) }] }, 413],
  ]) {
    const res = await f.post(body);
    assert.equal(res.status, status);
    assert.equal(fs.existsSync(f.uploads), false);
  }
  f.ctrl.up = false;
  assert.equal((await f.post(request)).status, 503);
  assert.deepEqual(f.list(), []);
  assert.equal(f.sent.length, 0);
});

test('same timestamp and filename never overwrite a referenced attachment', async t => {
  const f = await fixture(t);
  t.mock.method(Date, 'now', () => 10000);
  assert.ok((await f.post(request)).data.ok);
  assert.ok((await f.post({ attachments: [{ ...file, dataBase64: 'Yg==' }] })).data.ok);
  const copies = f.list();
  assert.equal(copies.length, 2);
  assert.deepEqual(copies.map(x => fs.readFileSync(x, 'utf8')).sort(), ['b', 'example']);
  for (const { text } of f.sent) assert.ok(copies.some(p => text.includes(p.replaceAll('\\', '/'))));
  assert.notEqual(f.sent[0].text, f.sent[1].text);
});

test('only a definite refusal removes this request’s uploads, never user paths or referenced copies', async t => {
  const f = await fixture(t);
  for (const r of [
    Response.json({ ok: false, recorded: true, requestId: 'm1' }, { status: 503 }),
    new Error('timeout after dispatch'),
    Response.json({ ok: false, error: 'unknown' }, { status: 500 }),
  ]) {
    f.replies.push(r);
    const res = await f.post(request);
    assert.equal(res.data.ok, false);
    assert.ok(res.data.recorded || res.data.deliveryUnknown);
  }
  assert.equal(f.list().length, 3);
  const before = fs.readdirSync(f.uploads);
  for (const r of [
    Response.json({ ok: false }, { status: 404 }),
    Response.json({ ok: false }, { status: 403 }),
    Response.json({ ok: false, recorded: false }, { status: 503 }),
    Response.json({ ok: false, recorded: false }, { status: 200 }),
    new TypeError('refused', { cause: { code: 'ECONNREFUSED' } }),
  ]) {
    f.replies.push(r);
    const res = await f.post({ attachments: [file, { name: 'original', path: f.orig }] });
    assert.equal(res.data.ok, false);
    assert.equal(fs.readFileSync(f.orig, 'utf8'), 'mine');
    assert.deepEqual(fs.readdirSync(f.uploads), before);
  }
  assert.equal((await f.post({ action: 'clear', attachments: [file] })).status, 200);
  assert.equal(f.list().length, 3);
});

test('failure on the second write reclaims partial files before any dispatch', async t => {
  const f = await fixture(t);
  const old = fs.promises.open;
  let calls = 0;
  t.mock.method(fs.promises, 'open', async (...args) => {
    if (++calls === 2) throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    return old(...args);
  });
  const res = await f.post({ attachments: [file, file] });
  assert.equal(res.status, 500);
  assert.equal(res.data.error, 'attachment_write_failed');
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.list(), []);
});

test('registered chat fails closed on an invalid success body', async t => {
  const f = await fixture(t);
  f.replies.push(new Response('unexpected'));
  const res = await f.post(request);
  assert.equal(res.status, 502);
  assert.equal(res.data.deliveryUnknown, true);
  assert.equal(f.list().length, 1);
});

test('an oversized draft is retained locally without asking the server to write', async () => {
  const src = source('../../plugins/chat/ui.js');
  const st = { input: { value: 'test' }, attachments: [{ ...file, dataBase64: 'x'.repeat(12 * 1024 * 1024) }] };
  const send = loadBlock(section(src, 'async function sendText(', 'async function switchTargetModel('), 'sendText', {
    postChatWrite: assert.fail, renderAttachmentsBar() {}, decorateOutgoing: (_, v) => v,
    setStatus: (s, v) => { s.status = v; },
  });
  await send(st, st.input.value);
  assert.equal(st.input.value, 'test');
  assert.equal(st.attachments.length, 1);
  assert.equal(st.sending, false);
  assert.match(st.status, /12/);
});

test('chat receipt survives host-level timeout or missing JSON without changing other callers', async () => {
  const src = source('../../ui/app.js');
  for (const mode of ['timeout', 'non-json']) {
    const post = loadBlock(section(src, 'async function requestJson(', '/* W188-A'), 'apiPost', {
      API_TIMEOUT_MS: 1000, fetch: async url => {
        if (url === '/api/tokens') return Response.json({ ok: true, token: 'test' });
        if (mode === 'timeout') throw Error('timeout');
        return new Response('invalid');
      },
    });
    const ctx = { api: { post } };
    const result = await postWithWriteGate(ctx, {
      pluginId: 'chat', url: '/api/chat/send', family: 'chat', deliveryReceipt: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.data.deliveryUnknown, true);
    const other = await post('/api/other', {});
    assert.equal(other.deliveryUnknown, undefined);
  }
});

test('chat UI preserves recorded vs unknown through the shared write gate', async () => {
  const src = source('../../plugins/chat/ui.js');
  const send = loadBlock(section(src, 'async function postChatWrite(', 'function setStatus(') +
    section(src, 'async function sendText(', 'async function switchTargetModel('), 'sendText', {
    postWithWriteGate, PLUGIN_ID: 'chat', SEND_TIMEOUT_MS: 60000,
    setStatus: (s, v) => { s.msg = v; }, renderAttachmentsBar() {}, decorateOutgoing: (_, v) => v,
    appendLocal: (s, role) => { s.local.push(role); }, errorText: () => 'failure', loadState: async s => { s.refreshed = true; },
  });
  for (const receipt of [{ recorded: true }, { deliveryUnknown: true }]) {
    const st = { input: { value: 'test' }, attachments: [file], local: [],
      ctx: { api: { post: async url => url === '/api/tokens' ? { ok: true, token: 'test' } :
        { ok: false, error: 'downstream_error', ...receipt } } } };
    await send(st, st.input.value);
    assert.match(st.msg, receipt.recorded ? /已记录/ : /未确认|不确定/);
    assert.equal(st.local.includes('user'), false);
    assert.equal(st.refreshed, true);
  }
});
