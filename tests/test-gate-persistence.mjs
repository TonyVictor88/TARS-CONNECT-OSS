import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { GATE_KINDS, gateCheck } from '../qq-bridge/src/action-gate.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
const config = path.join(dir, 'config.json');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
// Exercise real route validation, persistence & gate decisions. The token layer is tested separately.
const hooks = registerHooks({
  resolve(spec, ctx, next) {
    const stub = {
      '../config.ts': 'export const BRIDGE_CONFIG=' + JSON.stringify(config),
      '../probe.ts': 'export const probeTcp=async()=>({up:!!globalThis.__gateReply})',
      '../plugins/write-gate.ts': 'export const handleWrite=async(body,res,opts)=>opts.handler({body})',
      './paths.ts': 'export const BRIDGE_CONFIG=' + JSON.stringify(config) + ';export const readPorts=()=>({bridgeCtrl:3100})',
      './bridge-client.ts': 'export const bridgeApi=async()=>({});export const probePort=async()=>false',
    }[spec];
    if (stub && ctx.parentURL?.endsWith('/gate.ts')) {
      return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
    }
    return next(spec, ctx);
  },
});
const { handleGatePost } = await import('../server/routes/gate.ts');
const { getGate } = await import('../server/data/local/gate.ts');
hooks.deregister();

const example = JSON.parse(fs.readFileSync(new URL('../qq-bridge/config.example.json', import.meta.url))).socialV2.actionGate;
function init(gate) {
  fs.writeFileSync(config, JSON.stringify({ untouched: [1], socialV2: { actionGate: gate } }));
}
function read() {
  return JSON.parse(fs.readFileSync(config)).socialV2.actionGate;
}
async function post(body) {
  const res = { writeHead(status) { this.status = status; }, end(s) { this.data = JSON.parse(s); } };
  await handleGatePost(body, res);
  return res;
}

test('TARS-016 each one-key patch preserves all other permissions, future fields and the snapshot', async () => {
  const before = { ...example, futureGate: false };
  const backups = new Set();
  for (const key of Object.keys(example)) {
    init(before);
    const patch = { [key]: !example[key] };
    const { status, data } = await post(patch);
    assert.equal(status, 200, key);
    assert.equal(data.bridgeSynced, false);
    assert.deepEqual(read(), { ...before, ...patch });
    assert.deepEqual(data.readback, { ...example, ...patch });
    assert.deepEqual(JSON.parse(fs.readFileSync(data.backup)).socialV2.actionGate, before);
    backups.add(data.backup);
    assert.deepEqual((await getGate()).actionGate, data.readback);
    for (const [kind, flag] of Object.entries(GATE_KINDS)) {
      const actual = read();
      assert.equal(gateCheck(kind, actual).allowed, !actual.enabled || (!actual.lockAll && actual[flag]));
    }
  }
  assert.equal(backups.size, Object.keys(example).length);
});

test('TARS-016 active gate requires explicit high-risk consent and rejects malformed writes', async () => {
  for (const kind of ['desktop', 'phone', 'voice', 'externalFile']) {
    const k = GATE_KINDS[kind];
    const legacy = { ...example };
    delete legacy[k];
    assert.equal(gateCheck(kind, legacy).allowed, false, kind);
    assert.equal(gateCheck(kind, { ...legacy, [k]: 'false' }).allowed, false);
    init(legacy);
    assert.equal((await post({ allowSend: false })).status, 200);
    assert.equal(read()[k], false);
    assert.equal((await post({ [k]: 1 })).status, 400);
    assert.equal(read()[k], false);
    const bad = { ...example, [k]: 'false' };
    init(bad);
    assert.equal((await post({ allowSend: false })).status, 500);
    assert.deepEqual(read(), bad);
  }
  assert.equal((await post({ futureGate: true })).status, 400);
});

test('TARS-016 online sync requires matching bridge-side permissions', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    const { actionGate } = JSON.parse(opts.body);
    assert.equal(actionGate.allowDesktop, false);
    return Response.json(globalThis.__gateReply(actionGate));
  });
  t.after(() => { delete globalThis.__gateReply; });
  for (const [reply, expected] of [
    [g => ({ ok: true, config: { actionGate: g } }), true],
    [g => ({ ok: true, config: { actionGate: { ...g, allowDesktop: true } } }), false],
    [() => ({ ok: true }), false], [() => ({ ok: false }), false],
  ]) {
    init(example);
    globalThis.__gateReply = reply;
    const r = await post({ allowSend: false });
    assert.equal(r.data.bridgeSynced, expected);
    assert.equal(gateCheck('desktop', read()).allowed, false);
  }
});
