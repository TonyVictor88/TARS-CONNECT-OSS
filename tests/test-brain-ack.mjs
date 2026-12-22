import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { withImports } from './isolated-modules.mjs';
import { source, section, loadBlock } from './source-fixture.mjs';

const api = await withImports({
  '/server/data/local/standalone-llm.ts': [
    'export const STANDALONE_PORTS=[8085];',
    'export const startStandaloneModel=async()=>({ok:true,port:8085,status:"starting"});',
    'export const stopStandaloneAndWait=()=>{ globalThis.__stops++; return {ok:true,stopped:0}; };',
  ].join('\n'),
}, () => import('../server/data/local/brain-route.ts'));
const { switchBrainRoute, readBrainRouteState, handleLmcFailureFallback } = api;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-switch-'));
  globalThis.__stops = 0;
  t.after(() => { delete globalThis.__stops; return fs.promises.rm(dir, { recursive: true, force: true }); });
  const calls = [], handlers = {};
  const deps = {
    configFilePath: path.join(dir, 'config.json'),
    stateFilePath: path.join(dir, 'route.json'),
    async fetchImpl(url, options) {
      const step = url.includes(':8080') ? 'lmc' : url.includes(':8085') ? 'small'
        : url.endsWith('rotate-rooms') ? 'rotate' : url.includes(':3220') ? 'vivian' : 'bridge';
      calls.push(step);
      const payload = JSON.parse(options?.body || '{}');
      if (handlers[step]) return handlers[step](payload, options);
      if (step === 'lmc') return Response.json({ data: [{ id: 'LMC CHAT', max_model_len: 131072 }] });
      if (step === 'small') return Response.json({ data: [{ id: 'small-model' }] });
      return Response.json({ ok: true, effective: payload.effective });
    },
  };
  return { deps, calls, handlers, state: () => readBrainRouteState(deps) };
}

for (const [step, status] of [['rotate', 503], ['vivian', 429], ['bridge', 503]]) {
  test('TARS-032 no premature success on ' + step + ' HTTP ' + status, async (t) => {
    const { deps, handlers, calls, state } = fixture(t);
    handlers[step] = () => new Response('', { status });
    const result = await switchBrainRoute('local_lmc', deps);
    assert.equal(result.ok, false);
    const saved = state();
    assert.equal(saved.effective, 'cloud');
    assert.equal(saved.desired, 'local_lmc');
    assert.equal(saved.transition.phase, 'failed');
    assert.equal(saved.transition[step], 'failed');
    assert.equal(saved.history.at(-1).ok, false);
    assert.match(saved.lastError, new RegExp(String(status)));
    assert.equal(calls.at(-1), step);
    assert.equal(globalThis.__stops, 0);
    if (step === 'bridge') assert.equal(saved.transition.vivian, 'ok');
  });
}

test('TARS-032 reject malformed, negative and contradictory business acknowledgements', async (t) => {
  const { deps, handlers, state } = fixture(t);
  for (const response of [
    () => Response.json({ ok: false, error: 'model_rejected' }),
    () => Response.json({ ok: true, effective: 'cloud' }),
    () => Response.json({ ok: true, active: false }),
    () => Response.json({ ok: true, state: 'CLOUD_PRIMARY' }),
    () => new Response('html'),
    () => Response.json({}),
    () => { throw new Error('transport failure'); },
  ]) {
    handlers.bridge = response;
    const res = await switchBrainRoute('local_lmc', deps);
    assert.equal(res.ok, false);
    assert.equal(state().effective, 'cloud');
    assert.equal(state().transition.vivian, 'ok');
  }
  assert.equal(globalThis.__stops, 0);
});

test('TARS-032 per-step intent survives a blocked POST and inverse requests serialize', async (t) => {
  const { deps, handlers, calls, state } = fixture(t);
  const started = Promise.withResolvers(), complete = Promise.withResolvers();
  handlers.bridge = ({ effective }) => {
    if (effective === 'cloud') return Response.json({ ok: true });
    started.resolve();
    return complete.promise;
  };
  const first = switchBrainRoute('local_lmc', deps);
  await started.promise;
  const interim = state();
  const second = switchBrainRoute('cloud', deps);
  complete.resolve(Response.json({ ok: true, effective: 'local_lmc' }));
  const [one, two] = await Promise.all([first, second]);
  assert.equal(interim.effective, 'cloud');
  assert.equal(interim.transition.phase, 'switching');
  assert.equal(interim.transition.vivian, 'ok');
  assert.equal(interim.transition.bridge, 'pending');
  assert.equal(one.ok && two.ok, true);
  assert.notEqual(one.record.transition.id, two.record.transition.id);
  assert.equal(state().transition.phase, 'confirmed');
  assert.equal(state().effective, 'cloud');
  assert.deepEqual(calls, ['lmc', 'rotate', 'vivian', 'bridge', 'rotate', 'vivian', 'bridge']);
  assert.equal(globalThis.__stops, 1);
});

test('TARS-032 cloud/manual and automatic fallback need acknowledgement, never lose local snapshot', async (t) => {
  const { deps, handlers, state } = fixture(t);
  const first = await switchBrainRoute('local_split', deps);
  assert.equal(first.ok, true);
  handlers.vivian = () => Response.json({ ok: false });
  const manual = await switchBrainRoute('cloud', deps);
  assert.equal(manual.ok, false);
  assert.equal(manual.record.effective, 'local_split');
  assert.equal(manual.record.transition.rotate, 'ok');
  const fb = await handleLmcFailureFallback('probe_failed', deps);
  assert.equal(fb.latched, false);
  assert.equal(state().effective, 'local_split');
  assert.deepEqual(state().savedLowPower, first.record.savedLowPower);
  assert.equal(globalThis.__stops, 0);
});

test('TARS-032 spawning a small brain without a loaded model is not readiness', async (t) => {
  const { deps, handlers, calls, state } = fixture(t);
  handlers.small = () => Response.json({ data: [] });
  const result = await switchBrainRoute('local_split', deps);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'standalone_unavailable');
  assert.equal(state().effective, 'cloud');
  assert.equal(calls.includes('vivian'), false);
});

test('TARS-032 late confirmation is visible but cannot commit or start the next step', async (t) => {
  const { deps, handlers, calls, state } = fixture(t);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  handlers.vivian = () => {
    now += 35_000;
    return Response.json({ ok: true });
  };
  const res = await switchBrainRoute('local_lmc', deps);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'switch_expired');
  assert.equal(state().transition.vivian, 'ok');
  assert.equal(state().effective, 'cloud');
  assert.equal(calls.includes('bridge'), false);
});

test('TARS-032 panel flags uncertain state and allows explicit retry', () => {
  const create = loadBlock(section(source('../../plugins/vivian/ui.js'),
    'function createBrainRouteBar(', 'function createBiliStatusBar('), 'createBrainRouteBar');
  const ui = { el: (_, cls, textContent) => ({
    cls, textContent, style: {}, children: [], appendChild(c) { this.children.push(c); }, addEventListener() {},
  }) };
  const bar = create(ui, {});
  bar.paint({ state: 'LOCAL_LMC_ACTIVE', effective: 'local_lmc', desired: 'cloud', lastError: 'bridge HTTP 503',
    transition: { id: 'test', phase: 'failed', target: 'cloud', vivian: 'ok', bridge: 'failed' } });
  const [badge, cloud, lmc, , hint] = bar.el.children;
  assert.match(badge.textContent, /未确认/);
  assert.match(hint.textContent, /bridge HTTP 503/);
  assert.match(hint.textContent, /cloud/);
  assert.equal(cloud.disabled || lmc.disabled, false);
});
