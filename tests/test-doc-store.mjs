import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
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

function runChild(code, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', exitCode => resolve({ exitCode, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

test('DocumentStore: cross-process writes on same revision allow exactly one winner', async t => {
  const { root } = makeStore(t);
  const storeUrl = pathToFileURL(path.resolve(import.meta.dirname, '../qq-bridge/src/core/document-store.mjs')).href;
  const barrierFile = path.join(root, 'go');
  const readyDir = path.join(root, 'ready');
  fs.mkdirSync(readyDir, { recursive: true });

  const workerCode = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { DocumentStore } from ${JSON.stringify(storeUrl)};
    const store = new DocumentStore(process.env.ROOT, 'test-owner');
    const snap = await store.read('s_xproc', 'shared');
    fs.writeFileSync(path.join(process.env.READY_DIR, process.env.WORKER), '1');
    while (!fs.existsSync(process.env.BARRIER)) await new Promise(r => setTimeout(r, 2));
    try {
      await store.save('s_xproc', { key: 'shared', revision: snap.revision, data: { writer: process.env.WORKER } });
      console.log('OK:' + process.env.WORKER);
    } catch (err) {
      console.log('ERR:' + err.message);
    }
  `;

  for (let round = 0; round < 10; round++) {
    fs.rmSync(barrierFile, { force: true });
    for (const w of ['A', 'B']) fs.rmSync(path.join(readyDir, w), { force: true });
    const roundRoot = path.join(root, 'r' + round);
    fs.mkdirSync(roundRoot, { recursive: true });
    const pA = runChild(workerCode, { ROOT: roundRoot, READY_DIR: readyDir, BARRIER: barrierFile, WORKER: 'A' });
    const pB = runChild(workerCode, { ROOT: roundRoot, READY_DIR: readyDir, BARRIER: barrierFile, WORKER: 'B' });
    while (!fs.existsSync(path.join(readyDir, 'A')) || !fs.existsSync(path.join(readyDir, 'B'))) {
      await new Promise(r => setTimeout(r, 5));
    }
    fs.writeFileSync(barrierFile, 'go');
    const [rA, rB] = await Promise.all([pA, pB]);
    const outs = [rA.stdout, rB.stdout];
    assert.equal(outs.filter(s => s.startsWith('OK:')).length, 1, `round ${round}: ${outs.join(' | ')}`);
    assert.equal(outs.filter(s => s.includes('版本冲突')).length, 1, `round ${round}: ${outs.join(' | ')}`);
  }
});

test('DocumentStore: reclaims stale lock from dead PID and writes cleanly', async t => {
  const { root, store } = makeStore(t, { lockTimeoutMs: 2000, staleLockMs: 60000 });
  const docPath = path.join(root, 'sessions', 's_dead', 'extensions');
  const snap = await store.save('s_dead', { key: 'notes', revision: null, data: { v: 1 } });
  const owners = fs.readdirSync(docPath);
  const lockPath = path.join(docPath, owners[0], 'documents', 'notes.json.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'dead-token', createdAt: Date.now() }));
  const updated = await store.save('s_dead', { key: 'notes', revision: snap.revision, data: { v: 2 } });
  assert.deepEqual(updated.data, { v: 2 });
  assert.equal(fs.existsSync(lockPath), false);
});

test('WhalelifeAdapter: cross-process interruption append and check never lose records', async t => {
  const { root } = makeStore(t);
  const adapterUrl = pathToFileURL(path.resolve(import.meta.dirname, '../qq-bridge/src/whalelife-adapter.mjs')).href;
  const seedCode = `
    import { WhalelifeAdapter } from ${JSON.stringify(adapterUrl)};
    const a = new WhalelifeAdapter(process.env.ROOT);
    await a.recordInterruption('private:100', { key: 'private:100', totalSegments: 2, sentSegments: 1, unsentText: 'first' });
  `;
  const appendCode = `
    import { WhalelifeAdapter } from ${JSON.stringify(adapterUrl)};
    const a = new WhalelifeAdapter(process.env.ROOT);
    await a.recordInterruption('private:100', { key: 'private:100', totalSegments: 3, sentSegments: 1, unsentText: 'second' });
  `;
  const checkCode = `
    import { WhalelifeAdapter } from ${JSON.stringify(adapterUrl)};
    const a = new WhalelifeAdapter(process.env.ROOT);
    const res = await a.getInterruption('private:100', { key: 'private:100' });
    console.log(JSON.stringify(res));
  `;
  const verifyCode = `
    import { WhalelifeAdapter } from ${JSON.stringify(adapterUrl)};
    const a = new WhalelifeAdapter(process.env.ROOT);
    const snap = await a.docRead('private:100', 'qq-interruptions');
    console.log(JSON.stringify(snap.data.items.map(i => i.unsentText)));
  `;

  for (let round = 0; round < 5; round++) {
    const roundRoot = path.join(root, 'wl' + round);
    fs.mkdirSync(roundRoot, { recursive: true });
    const seed = await runChild(seedCode, { ROOT: roundRoot });
    assert.equal(seed.exitCode, 0, seed.stderr);
    const [aRes, cRes] = await Promise.all([
      runChild(appendCode, { ROOT: roundRoot }),
      runChild(checkCode, { ROOT: roundRoot }),
    ]);
    assert.equal(aRes.exitCode, 0, aRes.stderr);
    assert.equal(cRes.exitCode, 0, cRes.stderr);
    const ver = await runChild(verifyCode, { ROOT: roundRoot });
    assert.equal(ver.exitCode, 0, ver.stderr);
    const texts = JSON.parse(ver.stdout);
    assert.ok(texts.includes('first') && texts.includes('second'), `round ${round} lost record: ${ver.stdout}`);
  }
});

test('V031-01: never steals a lock owned by a live PID even after staleLockMs', async t => {
  const { root, store } = makeStore(t, { lockTimeoutMs: 120, staleLockMs: 20 });
  const snap = await store.save('s_live_lock', { key: 'notes', revision: null, data: { v: 1 } });
  const extDir = path.join(root, 'sessions', 's_live_lock', 'extensions');
  const owner = fs.readdirSync(extDir)[0];
  const lockPath = path.join(extDir, owner, 'documents', 'notes.json.lock');

  // Place a lock belonging to the current (definitely alive) PID and backdate its mtime past staleLockMs.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'live-owner', createdAt: Date.now() - 60000 }));
  const oldTime = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, oldTime, oldTime);

  await assert.rejects(
    () => store.save('s_live_lock', { key: 'notes', revision: snap.revision, data: { v: 2 } }),
    /文档写入锁超时/,
  );
  // Original lock and document remain untouched.
  assert.equal(fs.existsSync(lockPath), true);
  assert.deepEqual((await store.read('s_live_lock', 'notes')).data, { v: 1 });
  // Different document in the same session stays writable in parallel.
  const other = await store.save('s_live_lock', { key: 'other', revision: null, data: { ok: true } });
  assert.deepEqual(other.data, { ok: true });
});

test('V031-01: aborts commit if lock ownership is lost before rename', async t => {
  const { root, store } = makeStore(t, { lockTimeoutMs: 500, staleLockMs: 5000 });
  const origRename = fsp.rename;
  const origReadFile = fsp.readFile;
  let tampered = false;
  t.mock.method(fsp, 'readFile', async (p, ...args) => {
    const res = await origReadFile(p, ...args);
    if (!tampered && String(p).endsWith('lost.json.lock')) {
      tampered = true;
      return JSON.stringify({ pid: process.pid, token: 'someone-else', createdAt: Date.now() });
    }
    return res;
  });
  let renameCalled = false;
  t.mock.method(fsp, 'rename', async (...args) => {
    renameCalled = true;
    return origRename(...args);
  });

  await assert.rejects(
    () => store.save('s_lost', { key: 'lost', revision: null, data: { bad: true } }),
    /文档写入锁已丢失/,
  );
  assert.equal(renameCalled, false);
  assert.deepEqual(await store.read('s_lost', 'lost'), { revision: null, data: null });
});

test('V031-02: cleans up lock file on ENOSPC during lock init and reclaims abandoned 0-byte lock', async t => {
  const { root, store } = makeStore(t, { lockTimeoutMs: 300, staleLockMs: 50 });
  const origOpen = fsp.open;
  let failedOnce = false;
  t.mock.method(fsp, 'open', async (file, flags, mode) => {
    const handle = await origOpen(file, flags, mode);
    if (!failedOnce && String(file).endsWith('initfail.json.lock') && flags === 'wx') {
      failedOnce = true;
      const origWrite = handle.writeFile.bind(handle);
      handle.writeFile = async () => {
        throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      };
      void origWrite;
    }
    return handle;
  });

  await assert.rejects(
    () => store.save('s_init', { key: 'initfail', revision: null, data: { v: 1 } }),
    /no space left/,
  );
  // Immediately retries cleanly without waiting for staleLockMs.
  const saved = await store.save('s_init', { key: 'initfail', revision: null, data: { v: 1 } });
  assert.deepEqual(saved.data, { v: 1 });

  // Simulate a crashed process leaving a 0-byte lock older than staleLockMs.
  const extDir = path.join(root, 'sessions', 's_init', 'extensions');
  const owner = fs.readdirSync(extDir)[0];
  const lockPath = path.join(extDir, owner, 'documents', 'initfail.json.lock');
  fs.writeFileSync(lockPath, '');
  const oldTime = new Date(Date.now() - 500);
  fs.utimesSync(lockPath, oldTime, oldTime);

  const recovered = await store.save('s_init', { key: 'initfail', revision: saved.revision, data: { v: 2 } });
  assert.deepEqual(recovered.data, { v: 2 });
  assert.equal(fs.existsSync(lockPath), false);
});

test('V031-03: retries transient EPERM on lock metadata read and surfaces persistent EPERM', async t => {
  const { root, store } = makeStore(t, { lockTimeoutMs: 180, staleLockMs: 5000 });
  const extDir = path.join(root, 'sessions', 's_eperm', 'extensions');
  const saved = await store.save('s_eperm', { key: 'notes', revision: null, data: { v: 1 } });
  const owner = fs.readdirSync(extDir)[0];
  const lockPath = path.join(extDir, owner, 'documents', 'notes.json.lock');

  // Case 1: single transient EPERM on dead-PID lock read -> retries and succeeds.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'dead', createdAt: Date.now() }));
  const origReadFile = fsp.readFile;
  let injected = 0;
  const mock1 = t.mock.method(fsp, 'readFile', async (p, ...args) => {
    if (String(p).endsWith('notes.json.lock') && injected < 1) {
      injected += 1;
      throw Object.assign(new Error('transient eperm'), { code: 'EPERM' });
    }
    return origReadFile(p, ...args);
  });
  const updated = await store.save('s_eperm', { key: 'notes', revision: saved.revision, data: { v: 2 } });
  assert.deepEqual(updated.data, { v: 2 });
  assert.equal(injected, 1);
  mock1.mock.restore();

  // Case 2: persistent EPERM -> surfaces original EPERM once lockTimeoutMs elapses.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'blocked', createdAt: Date.now() }));
  t.mock.method(fsp, 'readFile', async (p, ...args) => {
    if (String(p).endsWith('notes.json.lock')) {
      throw Object.assign(new Error('persistent eperm'), { code: 'EPERM' });
    }
    return origReadFile(p, ...args);
  });
  await assert.rejects(
    () => store.save('s_eperm', { key: 'notes', revision: updated.revision, data: { v: 3 } }),
    err => err && err.code === 'EPERM',
  );
});
