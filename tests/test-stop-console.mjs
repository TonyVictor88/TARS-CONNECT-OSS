import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('TARS-014 stop.bat delegates to the console protocol without killing port owners', () => {
  const text = fs.readFileSync(new URL('../stop.bat', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /Stop-Process|taskkill|Get-NetTCPConnection/i);
  assert.match(text, /stop-console\.mjs/i);
});

test('TARS-014 only the listening instance owns its marker', async t => {
  const { EventEmitter } = await import('node:events');
  const { instanceId, recordInstance } = await import('../server/instance.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '实例 记录-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const server = new EventEmitter();
  const file = path.join(dir, 'console-3211.json');
  recordInstance(server, 3211, dir);
  assert.equal(JSON.parse(fs.readFileSync(file)).instanceId, instanceId);
  server.emit('close');
  assert.equal(fs.existsSync(file), false);
  recordInstance(server, 3211, dir);
  fs.writeFileSync(file, '{"instanceId":"successor"}');
  server.emit('close');
  assert.ok(fs.existsSync(file));
});

test('TARS-014 real token and shutdown gates reject an instance swapped mid-request', async () => {
  const { isolatedLoader, postJson, withImports } = await import('./isolated-modules.mjs');
  await withImports(isolatedLoader, async () => {
    const { handleTokenIssue } = await import('../server/routes/tokens.ts');
    const { createSystemOpsHandlers } = await import('../server/routes/system-ops.ts');
    const r = await postJson(handleTokenIssue, '/api/tokens', { pluginId: 'system', action: 'system' });
    assert.equal(r.status, 200);
    const { handleShutdown } = createSystemOpsHandlers({ close() { assert.fail('unexpected shutdown'); } });
    const stop = () => postJson(handleShutdown, '/api/system/shutdown', { action: 'shutdown', instanceId: 'stale' }, r.data.token);
    assert.equal((await stop()).status, 409);
    assert.equal((await stop()).status, 403);
  });
});

const identity = { service: 'tars-connect-rewrite', pid: 123, instanceId: 'fixture-instance', port: 3211 };
async function simulate(t, reply, result = 'closed') {
  const { stopConsole } = await import('../scripts/stop-console.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-stop-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'console-3211.json');
  if (reply) fs.writeFileSync(marker, JSON.stringify(identity));
  const calls = [];
  const outcome = await stopConsole({
    dir, port: 3211, attempts: 2, delay: async () => {},
    fetchImpl: async (url, opts) => {
      const u = new URL(url);
      assert.equal(u.origin, 'http://127.0.0.1:3211');
      assert.equal(opts.redirect, 'error');
      calls.push(u.pathname);
      if (u.pathname === '/api/health') {
        if (calls.length > 1 && result === 'closed') throw Object.assign(new Error(), { cause: { code: 'ECONNREFUSED' } });
        return Response.json(reply);
      }
      if (u.pathname === '/api/tokens') {
        assert.deepEqual(JSON.parse(opts.body), { pluginId: 'system', action: 'system' });
        return Response.json({ ok: true, token: 'temporary-secret' });
      }
      assert.equal(u.pathname, '/api/system/shutdown');
      assert.equal(opts.headers['x-tars-token'], 'temporary-secret');
      assert.equal(JSON.parse(opts.body).instanceId, identity.instanceId);
      return Response.json({ ok: true, pid: 123, action: 'shutdown', accepted: result !== 'rejected' }, { status: 202 });
    },
  });
  assert.doesNotMatch(JSON.stringify(outcome), /temporary-secret/);
  return { calls, outcome };
}

test('TARS-014 wrong or missing identity never sends a write', async t => {
  for (const change of [{ service: 'unknown' }, { instanceId: 'stale' }, { pid: 456 }, { port: 3210 }, { ok: false }]) {
    const { calls, outcome } = await simulate(t, { ...identity, ok: true, ...change });
    assert.deepEqual(calls, ['/api/health']);
    assert.equal(outcome.ok, false);
  }
  assert.deepEqual((await simulate(t, null)).calls, []);
});

test('TARS-014 shutdown requires acceptance and observed port closure', async t => {
  for (const end of ['closed', 'rejected', 'still-running']) {
    const { outcome, calls } = await simulate(t, { ...identity, ok: true }, end);
    assert.equal(outcome.ok, end === 'closed');
    assert.equal(calls.filter(p => p.endsWith('shutdown')).length, 1);
  }
});
