import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { source, loadBlock, section } from './source-fixture.mjs';
import { GATE_KINDS, gateCheck, normalizeGate } from '../qq-bridge/src/action-gate.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
const config = path.join(dir, 'config.json');
after(() => fs.promises.rm(dir, { recursive: true, force: true }));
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

test('TARS-016/018 late hot sync must not reinstate a desktop grant after stop', async t => {
  const before = { ...example, allowDesktop: true, futureFlag: false };
  init(before);
  const cfg = { socialV2: { actionGate: before } };
  let writes = 0, cancelled = 0;
  const block = section(source('bridge.js'), "if (req.method === 'POST' && url.pathname === '/api/socialV2/config')", '// ── W17 低功耗底座');
  const bridge = async (headers, body) => {
    let reply;
    await loadBlock('', '(async () => {' + block + '})()', {
      cfg, ROOT: dir, path, req: { method: 'POST', headers }, url: { pathname: '/api/socialV2/config' },
      readBody: async () => body, GATE_KINDS, normalizeGate, gateCheck, log() {},
      _desktopCtrl: { cancelPending() { cancelled++; } },
      readConfigObject: file => JSON.parse(fs.readFileSync(file)),
      atomicWriteJson(file, obj) { writes++; fs.writeFileSync(file, JSON.stringify(obj)); },
      sendJson: (data, status = 200) => { reply = Response.json(data, { status }); },
    });
    return reply;
  };
  globalThis.__gateReply = true;
  t.after(() => { delete globalThis.__gateReply; });
  let syncs = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    syncs++;
    // An ordinary, authorized emergency stop completes after the console has read back its save.
    const stopped = await bridge({}, { actionGate: { enabled: true, allowDesktop: false } });
    assert.equal(stopped.status, 200);
    assert.equal(read().allowDesktop, false);
    return bridge(opts.headers, JSON.parse(opts.body));
  });
  const saved = await post({ allowSend: false });
  assert.equal(syncs, 1);
  assert.equal(saved.data.bridgeSynced, false);
  assert.equal(read().allowSend, false);
  assert.equal(read().futureFlag, false);
  assert.equal(read().allowDesktop, false);
  assert.equal(gateCheck('desktop', cfg.socialV2.actionGate).allowed, false);
  assert.ok(cancelled >= 1);
  assert.equal(writes, 1, 'reloading the authoritative file must be read-only');
});

test('TARS-016 source labels and polling distinguish stale, unknown and matching bridge values', () => {
  const ui = fs.readFileSync(new URL('../plugins/gate/ui.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const helpers = section(ui, 'function isOnline(', 'function buildRow(');
  const { gateSignature, sourceTag } = loadBlock(helpers, '({gateSignature, sourceTag})', {
    ALL_GATES: Object.keys(example).map(key => ({ key })),
  });
  const key = 'allowDesktop';
  const report = live => ({ actionGate: example, bridge: { online: true, gateSupported: true, live } });
  const same = report(example);
  const stale = report({ ...example, allowDesktop: true });
  assert.notEqual(gateSignature(stale), gateSignature(same));
  assert.equal(sourceTag(same.bridge, key, example), '');
  assert.notEqual(sourceTag(stale.bridge, key, example), '');
  assert.notEqual(sourceTag({ ...same.bridge, gateSupported: false }, key, example), '');
  assert.notEqual(sourceTag(report(null).bridge, key, example), '');
});

function simulateFs(t, object, name, wrap) {
  const old = object[name];
  object[name] = wrap(old);
  syncBuiltinESMExports();
  t.after(() => { object[name] = old; syncBuiltinESMExports(); });
}

for (const phase of ['backup', 'readback']) {
  test('TARS-016 preserve concurrent revocation during ' + phase, async t => {
    init({ ...example, allowDesktop: true });
    let interrupted = 0;
    const revoke = () => {
      interrupted++;
      init({ ...example, allowDesktop: false, fromOtherWriter: true });
    };
    if (phase === 'backup') {
      simulateFs(t, fs.promises, 'copyFile', copy => async (...args) => {
        await copy(...args);
        if (args[0] === config) revoke();
      });
    } else {
      simulateFs(t, fs.promises, 'rename', rename => async (...args) => {
        await rename(...args);
        if (args[1] === config) revoke();
      });
      simulateFs(t, fs, 'renameSync', rename => (...args) => {
        rename(...args);
        if (args[1] === config) revoke();
      });
    }
    const response = await post({ allowSend: false });
    assert.equal(interrupted, 1);
    assert.deepEqual(read(), { ...example, allowDesktop: false, fromOtherWriter: true });
    assert.equal(response.status, 409);
    assert.equal(response.data.error, 'config_changed');
  });
}

test('TARS-016 failed sync does not leave a copy of the config in a temporary file', async t => {
  init(example);
  simulateFs(t, fs, 'fsyncSync', () => () => { throw Object.assign(Error('synthetic'), { code: 'EIO' }); });
  assert.equal((await post({ allowSend: false })).status, 500);
  assert.deepEqual(read(), example);
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.includes('.tmp-')), []);
});

test('TARS-016 unreadable gate is not presented as a confirmed off state', async () => {
  fs.writeFileSync(config, '{');
  const readback = await getGate();
  assert.equal(readback.ok, false);
  assert.equal(readback.error, 'config_corrupt');
  assert.equal(readback.actionGate, null);
  assert.equal((await post({ lockAll: true })).status, 500);
  assert.equal(fs.readFileSync(config, 'utf8'), '{');
});

test('TARS-016 online sync requires matching bridge-side permissions', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    assert.equal(opts.headers['x-tars-gate-sync'], 'reload');
    assert.deepEqual(JSON.parse(opts.body), {});
    const actionGate = read();
    assert.equal(actionGate.allowDesktop, false);
    return Response.json(globalThis.__gateReply(actionGate));
  });
  t.after(() => { delete globalThis.__gateReply; });
  for (const [reply, expected] of [
    [g => ({ ok: true, gateReloaded: true, config: { actionGate: g } }), true],
    [g => ({ ok: true, config: { actionGate: g } }), false],
    [g => ({ ok: true, gateReloaded: true, config: { actionGate: { ...g, allowDesktop: true } } }), false],
    [() => ({ ok: true }), false], [() => ({ ok: false }), false],
  ]) {
    init(example);
    globalThis.__gateReply = reply;
    const r = await post({ allowSend: false });
    assert.equal(r.data.bridgeSynced, expected);
    assert.equal(gateCheck('desktop', read()).allowed, false);
  }
});
