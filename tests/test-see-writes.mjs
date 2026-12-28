import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isolatedLoader, withImports, postJson } from './isolated-modules.mjs';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'see-plugin-'));
  globalThis.__fixturePluginsDir = dir;
  const calls = [];
  let gate = { enabled: true, lockAll: false, allowDesktop: false, allowPhone: false };
  globalThis.__seeBridge = async (url, opts) => {
    if (opts?.method === 'POST') {
      calls.push({ url, body: opts.body });
      gate = { ...gate, ...opts.body.actionGate };
    }
    return { ok: true, config: { actionGate: gate } };
  };
  globalThis.__seeCompanion = {
    startPlay: async opts => ({ ok: true, status: 200, opts }),
    stopPlay: async targetState => ({ ok: true, targetState }),
    recordAgentActivity: data => ({ ok: true, data }),
    emergencyStop: async reason => ({ ok: true, reason }),
  };
  t.after(() => {
    delete globalThis.__fixturePluginsDir;
    delete globalThis.__seeCompanion;
    delete globalThis.__seeBridge;
    return fs.promises.rm(dir, { recursive: true, force: true });
  });
  return withImports({
    ...isolatedLoader,
    '/server/data/local/action-log.ts': 'export function recordAction(){}',
    '/server/data/local/bridge-client.ts': 'export const bridgeApi=(...args)=>globalThis.__seeBridge(...args);export const probePort=async()=>false;',
    '/server/data/local/see.ts': 'export const seeShots=null,seeWatch=null,seeShotRaw=null,clearSeeShotsCache=null,createSeeCompanionController=()=>globalThis.__seeCompanion',
  }, async () => {
    const { createRuntime, issueBoundToken } = await import('../server/plugins/runtime.ts');
    const plugin = (await import('../plugins/see/index.ts')).default;
    const rt = createRuntime({ record: { dir, id: 'see', permissions: ['api:register:get', 'api:register:post'] }, features: () => true });
    await plugin.register(rt.ctx);
    const post = (suffix, payload, token = issueBoundToken('see', 'see').token) => {
      const url = '/api/see/' + suffix;
      const route = rt.match('POST', url);
      assert.ok(route);
      return postJson((req, res) => rt.handle(req, res, route, new URLSearchParams()), url, payload, token);
    };
    return { post, calls };
  });
}

test('TARS-017 runtime forwards the actual see JSON once, retaining token gates', async t => {
  const { post, calls } = await fixture(t);
  assert.equal((await post('desktop-gate', { allowDesktop: true }, 'invalid')).status, 403);
  assert.equal(calls.length, 0);
  const on = await post('desktop-gate', { allowDesktop: true });
  assert.equal(on.data.allowDesktop, true);
  assert.deepEqual(calls[0].body, { actionGate: { allowDesktop: true } });
  const start = await post('play/start', { hwnd: 42, inputDriver: 'adb' });
  assert.equal(start.data.opts.hwnd, 42);
  assert.equal(start.data.opts.inputDriver, 'adb');
  assert.equal((await post('play/stop', { targetState: 'watching' })).data.targetState, 'watching');
  assert.equal((await post('play/agent-activity', { intent: 'demo' })).data.data.intent, 'demo');
  const white = await post('lumine/whitelist', { whitelist: [{ hwnd: 77 }] });
  assert.equal(white.data.snapshot.whitelist[0].hwnd, 77);
});

test('TARS-017 reject incomplete/oversize controls and detect a mismatched ACK', async t => {
  const { post, calls } = await fixture(t);
  for (const payload of [{}, [], { allowDesktop: 'false' }]) {
    assert.equal((await post('desktop-gate', payload)).status, 400);
  }
  assert.equal((await post('desktop-gate', { allowDesktop: true, note: 'x'.repeat(300000) })).status, 413);
  assert.equal((await post('lumine/mode', {})).status, 400);
  assert.equal((await post('lumine/mode', { mode: 'unknown' })).status, 400);
  assert.equal((await post('lumine/mode', { mode: 'observe' })).status, 200);
  assert.equal((await post('lumine/confirm', { id: 'a' })).status, 400);
  assert.equal(calls.length, 0);
  globalThis.__seeBridge = async () => ({ ok: true, config: { actionGate: { enabled: true, allowDesktop: false } } });
  const result = await post('desktop-gate', { allowDesktop: true });
  assert.equal(result.status, 502);
  assert.equal(result.data.ok, false);
});

test('TARS-018 one request stops both backends once and reset leaves desktop off', async t => {
  const { post, calls } = await fixture(t);
  let stops = 0;
  globalThis.__seeCompanion.emergencyStop = async () => { stops++; return { ok: true, state: 'emergency_stopped' }; };
  globalThis.__seeCompanion.resetEmergencyStop = async () => ({ ok: true, state: 'idle' });
  const r = await post('emergency-stop', {});
  assert.equal(stops, 1);
  assert.equal(r.data.snapshot.emergencyStopped, true);
  assert.deepEqual(r.data.confirmed, { companion: true, desktop: true });
  assert.equal((await post('desktop-gate', { allowDesktop: true })).status, 409);
  assert.equal((await post('estop-reset', {})).data.ok, true);
  assert.equal(calls.filter(c => c.body.actionGate).length, 1);
  assert.deepEqual(calls.find(c => c.body.actionGate).body.actionGate, { enabled: true, allowDesktop: false });
});

test('TARS-018 alias reports partial failure and remains latched if reset fails', async t => {
  const { post } = await fixture(t);
  globalThis.__seeBridge = async () => { throw Error('offline'); };
  globalThis.__seeCompanion.resetEmergencyStop = async () => ({ ok: false, state: 'emergency_stopped' });
  const r = await post('lumine/emergency-stop', {});
  assert.equal(r.status, 502);
  assert.deepEqual(r.data.confirmed, { companion: true, desktop: false });
  assert.equal((await post('estop-reset', {})).status, 502);
  assert.equal((await post('desktop-gate', { allowDesktop: true })).status, 409);
});

test('TARS-018 sidecar failure never masks confirmed desktop revocation', async t => {
  const { post } = await fixture(t);
  globalThis.__seeCompanion.emergencyStop = async () => { throw Error('unavailable'); };
  const r = await post('emergency-stop', {});
  assert.equal(r.status, 502);
  assert.equal(r.data.snapshot.emergencyStopped, true);
  assert.deepEqual(r.data.confirmed, { companion: false, desktop: true });
});
