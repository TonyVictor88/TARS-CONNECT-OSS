import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { source, section, loadBlock } from './source-fixture.mjs';

const bridge = source('bridge.js');
const definition = section(bridge, '  let dshReady = false;', '  const queued = new Map();')
  + section(bridge, 'function settingFromDshNamespace(', '// 读取 JSON 文件')
  + section(bridge, '  // 从 DSH settings 读取桥接模式', '  /** 当前模式是否允许该会话进入')
  + section(bridge, '  const checkDsh =', '  // ── SnowLuma 上游健康')
  + section(source('dsh-client.js'), 'export function unwrap(', '/** 在会话事件流');
const modeRoute = section(bridge, "if (req.method === 'POST' && url.pathname === '/api/mode')",
  "if (req.method === 'POST' && url.pathname === '/api/role')");
const ok = value => ({ result: { ok: true, value } });
const failure = () => ({ result: { ok: false, error: { code: 503, message: 'offline' } } });
const settings = (mode = 'chat') => ok({ namespaces: [
  { ns: 'qq-mode', user: { mode, ownerQQ: '' }, value: { mode: 'closed-agent' } },
  { ns: 'agent-presets', user: { default: 'safe' } },
] });

function fixture(handler = async () => settings()) {
  const stats = { calls: 0, active: 0, peak: 0, presets: 0, runs: 0, timers: [] };
  const cfg = { ownerQQ: '1234', socialV2: {} };
  const api = {
    settings: {
      describe: async (_, signal) => {
        const n = ++stats.calls;
        stats.peak = Math.max(stats.peak, ++stats.active);
        try { return await handler(n, signal); } finally { stats.active--; }
      },
      update: async () => ok({}),
    },
    agentPresets: { list: async () => { stats.presets++; return ok({ presets: [{ id: 'safe' }] }); } },
  };
  const out = loadBlock(definition, [
    '{ checkDsh, startDshWatch, snapshot: () => ({ dshReady, dshMissCount, currentMode, dshDefaultPreset }),',
    'setMode: async (mode) => { const readBody = async () => ({ mode });', modeRoute, '} }',
  ].join('\n'), {
    cfg, api, path, STATE_DIR: 'fixture', normalizeModeInput: s => s,
    socialV2: { conversations: new Map() }, log() {}, stateWriteAllowed: () => true,
    req: { method: 'POST' }, url: { pathname: '/api/mode' }, sendJson() {},
    setInterval: (fn, ms) => { stats.timers.push({ fn, ms }); },
    atomicWriteJson() {}, readJsonSafe(_, fallback) { return fallback; }, queued: new Map(), slangWindows: new Map(),
    archiveStaleSlangSessionsOnce: async () => {}, reconcileSessionPolicies: () => { stats.runs++; },
    flushQueue: async () => {}, isActiveRole: () => true, restoreSelfWakesOnBootV2() {},
  });
  return { ...out, stats, cfg };
}

test('TARS-037 single valid snapshot sets mode and preset, respects user override and blank owner', async () => {
  const f = fixture(async () => settings('reserved2'));
  await f.checkDsh();
  assert.equal(f.stats.calls, 1);
  assert.equal(f.cfg.ownerQQ, '1234');
  assert.deepEqual(f.snapshot(), { dshReady: true, dshMissCount: 0, currentMode: 'reserved2', dshDefaultPreset: 'safe' });
  await f.checkDsh();
  assert.equal(f.stats.calls, 2);
  assert.equal(f.stats.presets, 1);
});

test('TARS-037 20 concurrent checks issue one settings request', async () => {
  const gate = Promise.withResolvers();
  const f = fixture(async () => gate.promise);
  const tasks = Array.from({ length: 20 }, f.checkDsh);
  gate.resolve(settings());
  await Promise.all(tasks);
  assert.equal(f.stats.peak, 1);
  assert.equal(f.stats.calls, 1);
  assert.equal(f.stats.runs, 1);
});

test('TARS-037 application rejection counts as failure, two failures disconnect and success recovers', async () => {
  let online = true;
  const f = fixture(async () => online ? settings() : failure());
  await f.checkDsh();
  online = false;
  await f.checkDsh();
  assert.equal(f.snapshot().dshReady, true);
  assert.equal(f.snapshot().dshMissCount, 1);
  await f.checkDsh();
  assert.equal(f.snapshot().dshReady, false);
  online = true;
  await f.checkDsh();
  assert.equal(f.snapshot().dshReady, true);
  assert.equal(f.stats.presets, 2);
});

test('TARS-037 slow pre-switch response cannot overwrite later console selection', async () => {
  const gate = Promise.withResolvers();
  const f = fixture(async () => gate.promise);
  const old = f.checkDsh();
  await f.setMode('reserved2');
  gate.resolve(settings('chat'));
  await old;
  assert.equal(f.snapshot().currentMode, 'reserved2');
});

test('TARS-037 periodic watch deduplicates and backs off after consecutive failures', async (t) => {
  let time = 100000;
  t.mock.method(Date, 'now', () => time);
  const f = fixture(async () => failure());
  f.startDshWatch(); f.startDshWatch();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.stats.timers.length, 1);
  for (let i = 0; i < 24; i++) {
    time += 5000;
    await f.stats.timers[0].fn();
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(f.stats.calls >= 5 && f.stats.calls < 12, 'bounded 5–30s backoff, got ' + f.stats.calls);
});
