// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPerScreenFrameCache,
  createFramePrefetchBuffer,
} from '../qq-bridge/src/frame-prefetch-buffer.mjs';
import {
  buildDualInputChunk,
  createBackgroundInputExecutor,
} from '../qq-bridge/src/background-input-driver.mjs';
import {
  validateDesktopAction,
  createDesktopController,
} from '../qq-bridge/src/desktop-control.mjs';

test('per-screen cache isolates displays without stitching and reports delta revisions', () => {
  let t = 1000;
  const cache = createPerScreenFrameCache({ maxScreens: 2, maxAgeMs: 5000, now: () => t });
  const r1 = cache.put('screen:left', { buffer: Buffer.from('left-v1'), width: 1920, height: 1080 });
  const r2 = cache.put('screen:right', { buffer: Buffer.from('right-v1'), width: 1920, height: 1080 });
  assert.equal(r1.changed, true);
  assert.equal(r2.changed, true);

  const dup = cache.put('screen:left', { buffer: Buffer.from('left-v1') });
  assert.equal(dup.changed, false);
  assert.equal(dup.unchangedCount, 1);

  const delta = cache.deltaSince({ 'screen:left': r1.revision, 'screen:right': 0 });
  assert.deepEqual(delta.reused.map((x) => x.screenId), ['screen:left']);
  assert.deepEqual(delta.updates.map((x) => x.screenId), ['screen:right']);

  // Evicts oldest screen slot on overflow
  t = 2000;
  cache.put('screen:third', { buffer: Buffer.from('third-v1') });
  assert.equal(cache.snapshot().count, 2);
});

test('frame prefetch buffer overlaps capture and avoids redundant grabFrame calls', async () => {
  let grabs = 0;
  const buf = Buffer.from('prefetched-frame');
  const prefetch = createFramePrefetchBuffer({
    grabFrame: async () => {
      grabs += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, buffer: buf, mime: 'image/jpeg', width: 1280, height: 720 };
    },
  });

  const job = prefetch.trigger('screen', { target: 'screen' });
  assert.ok(job);
  const res = await prefetch.consumeOrCapture('screen', { target: 'screen' });
  assert.equal(res.ok, true);
  assert.equal(res.prefetched, true);
  assert.equal(grabs, 1);

  // Second consume within maxAgeMs hits warm cache with zero extra grab
  const res2 = await prefetch.consumeOrCapture('screen', { target: 'screen' });
  assert.equal(res2.ok, true);
  assert.equal(res2.prefetched, true);
  assert.equal(grabs, 1);
  assert.equal(prefetch.stats().hits, 2);
});

test('background input driver builds safe DualBgDriver chunks and fails closed without window', async () => {
  assert.deepEqual(buildDualInputChunk({ action: 'click', x: 100.6, y: 200.2, button: 'left' }), {
    mouseMode: 'abs',
    absPos: { x: 101, y: 200 },
    mouseButtons: ['left'],
  });
  assert.deepEqual(buildDualInputChunk({ action: 'key', key: 'ctrl+s' }), {
    keysHold: ['CTRL'],
    keysTap: ['S'],
  });
  assert.equal(buildDualInputChunk({ action: 'click', x: 10, y: 10, button: 'middle' }), null);

  const exec = createBackgroundInputExecutor({
    spawnImpl: () => { throw new Error('must_not_spawn_without_window'); },
  });
  const blocked = await exec.execute([{ action: 'click', x: 10, y: 20, button: 'left' }], {});
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'background_input_requires_window');
});

test('desktop-control supports ui_tree, fail-closed background mode, and prefetchBuffer', async () => {
  const uiSpec = validateDesktopAction({ action: 'ui_tree', title: 'Calculator', maxItems: 25 });
  assert.equal(uiSpec.ok, true);
  assert.equal(uiSpec.spec.maxItems, 25);

  const bgSpec = validateDesktopAction({ action: 'click', x: 50, y: 60, inputMode: 'background', targetTitle: 'Notepad' });
  assert.equal(bgSpec.ok, true);
  assert.equal(bgSpec.spec.inputMode, 'background');
  assert.equal(bgSpec.spec.targetTitle, 'Notepad');

  const fgCalls = [];
  const bgCalls = [];
  const ctrlNoBg = createDesktopController({
    config: { minActionGapMs: 0 },
    execWin32: async (steps) => { fgCalls.push(steps); return { ok: true, results: [] }; },
  });
  const deniedBg = await ctrlNoBg.execute({ action: 'click', x: 10, y: 10, inputMode: 'background', targetTitle: 'Notepad' });
  assert.equal(deniedBg.ok, false);
  assert.equal(deniedBg.error, 'background_input_driver_unavailable');
  assert.equal(fgCalls.length, 0);

  let grabCount = 0;
  const prefetchBuffer = createFramePrefetchBuffer({
    grabFrame: async () => {
      grabCount += 1;
      return { ok: true, buffer: Buffer.from(`frame-${grabCount}`), mime: 'image/jpeg' };
    },
  });
  const ctrl = createDesktopController({
    config: { minActionGapMs: 0 },
    execWin32: async (steps) => {
      if (steps[0]?.action === 'ui_tree') {
        return { ok: true, results: [{ action: 'ui_tree', window: 'Calc', count: 1, items: [{ name: '等于', controlType: 'Button', x: 400, y: 500 }] }] };
      }
      return { ok: true, results: steps.map((s) => ({ action: s.action })) };
    },
    backgroundExec: async (steps, opts) => {
      bgCalls.push({ steps, opts });
      return { ok: true, mode: 'background', results: steps.map((s) => ({ action: s.action, mode: 'background' })) };
    },
    prefetchBuffer,
  });

  const tree = await ctrl.execute({ action: 'ui_tree', title: 'Calc' });
  assert.equal(tree.ok, true);
  assert.equal(tree.items[0].name, '等于');

  const bgClick = await ctrl.execute({ action: 'click', x: 400, y: 500, inputMode: 'background', targetTitle: 'Calc', verify: true });
  assert.equal(bgClick.ok, true);
  assert.equal(bgCalls.length, 1);
  assert.equal(bgCalls[0].opts.targetTitle, 'Calc');
  assert.equal(fgCalls.length, 0);
  assert.ok(bgClick.frame?.base64);
});
