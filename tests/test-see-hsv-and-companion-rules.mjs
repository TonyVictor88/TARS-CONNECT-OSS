// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  rgbToHsv,
  circularHueDiff,
  hsvPixelScore,
  extractBlockHsvGrid,
  computeMotionCompensatedScore,
  createCausalHsvCutDetector,
} from '../qq-bridge/src/hsv-cut-detector.mjs';
import {
  evaluateCompanionPresence,
  createCompanionScriptQueue,
  reserveFrameAndWake,
} from '../qq-bridge/src/companion-loop-rules.mjs';
import { createFramePrefetchBuffer } from '../qq-bridge/src/frame-prefetch-buffer.mjs';

function makeSolidRgba(w, h, r, g, b) {
  const buf = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

test('HSV patch 1: circular hue distance treats 0° and 359° as 1° apart', () => {
  assert.ok(circularHueDiff(0, 359) < 0.01);
  assert.ok(circularHueDiff(10, 350) < 0.12);
  assert.ok(Math.abs(circularHueDiff(0, 180) - 1) < 0.001);
});

test('HSV patch 2: low-saturation grays do not trigger false hue cuts', () => {
  const grayA = rgbToHsv(120, 121, 120); // greenish-gray, tiny sat
  const grayB = rgbToHsv(121, 120, 121); // magenta-gray, huge raw hue diff!
  assert.ok(hsvPixelScore(grayA, grayB) < 2, 'low-sat grays must score near 0');

  // Same-brightness color swap (red -> deep blue) MUST score well above blockThreshold (14)!
  const red = rgbToHsv(180, 20, 20);
  const blue = rgbToHsv(20, 20, 180);
  assert.ok(hsvPixelScore(red, blue) > 18, `equal-luma color swap must exceed threshold, got ${hsvPixelScore(red, blue)}`);
});

test('HSV patch 3: motion-compensated cut detector catches hard cuts and 0.4s dissolves in cutsPerSecond', () => {
  const det = createCausalHsvCutDetector({ cutThreshold: 24, dissolveThreshold: 30, lookbackMs: 400, minCutGapMs: 350 });
  const redBuf = makeSolidRgba(16, 12, 200, 20, 20);
  const blueBuf = makeSolidRgba(16, 12, 20, 20, 200);

  const r0 = det.pushRgbFrame(redBuf, 16, 12, { nowMs: 0 });
  assert.equal(r0.isCut, false);
  const r1 = det.pushRgbFrame(blueBuf, 16, 12, { nowMs: 500 });
  assert.equal(r1.isCut, true);
  assert.equal(r1.kind, 'hard_cut');
  assert.ok(r1.cutsPerSecond > 0);

  // Slow dissolve: small per-step change, large 400ms lookback diff
  det.reset();
  const steps = [
    [200, 20, 20],
    [165, 20, 55],
    [130, 20, 90],
    [95, 20, 125],
    [60, 20, 160],
    [25, 20, 195],
  ];
  let sawDissolve = false;
  steps.forEach(([r, g, b], idx) => {
    const out = det.pushRgbFrame(makeSolidRgba(16, 12, r, g, b), 16, 12, { nowMs: idx * 100 });
    if (out.isCut && out.kind === 'dissolve') sawDissolve = true;
  });
  assert.equal(sawDissolve, true, '0.4s lookback must detect slow cross-dissolve');
});

test('block motion compensation tolerates 1-block camera shift', () => {
  const g1 = { cols: 4, rows: 1, cells: [rgbToHsv(200, 0, 0), rgbToHsv(0, 200, 0), rgbToHsv(0, 0, 200), rgbToHsv(200, 200, 0)] };
  const g2 = { cols: 4, rows: 1, cells: [rgbToHsv(200, 0, 0), rgbToHsv(200, 0, 0), rgbToHsv(0, 200, 0), rgbToHsv(0, 0, 200)] };
  const cmp = computeMotionCompensatedScore(g1, g2, { blockThreshold: 14 });
  assert.equal(cmp.score, 0, 'shifted neighbor blocks must match');
  assert.ok(extractBlockHsvGrid(makeSolidRgba(8, 8, 10, 20, 30), 8, 8, { cols: 2, rows: 2 }).cells.length === 4);
});

test('companion presence distinguishes transient sleep from user window close', () => {
  assert.equal(evaluateCompanionPresence({ windowAlive: true, heartbeatAgeMs: 1000 }).state, 'active');
  const stale = evaluateCompanionPresence({ windowAlive: true, heartbeatAgeMs: 30_000 });
  assert.equal(stale.state, 'paused_transient');
  assert.equal(stale.terminal, false);
  const closed = evaluateCompanionPresence({ windowAlive: false, userExplicitlyClosed: true });
  assert.equal(closed.state, 'closed_by_user');
  assert.equal(closed.terminal, true);
});

test('script queue returns pending lines for rewrite and reserveFrameAndWake releases on failure', async () => {
  const q = createCompanionScriptQueue({ rewriteWindowMs: 15_000, maxDropAgeMs: 3_500 });
  q.enqueue('旧台词1', 12_000, 10_000);
  q.enqueue('旧台词2', 20_000, 10_000);
  q.enqueue('远期台词', 60_000, 10_000);
  const pulled = q.popPendingForRewrite(10_000);
  assert.deepEqual(pulled.map((x) => x.text), ['旧台词1', '旧台词2']);
  assert.equal(q.size(), 1);

  q.enqueue('过期台词', 1_000, 1_000);
  const due = q.popDue(10_000);
  assert.equal(due.ready.length, 0);
  assert.equal(due.expired[0].text, '过期台词');

  let releasedFrame = null;
  const prefetch = createFramePrefetchBuffer({
    grabFrame: async () => ({ ok: true, buffer: Buffer.from('reserved-img'), mime: 'image/jpeg' }),
  });
  const failed = await reserveFrameAndWake({
    prefetchBuffer: prefetch,
    wakeFn: async () => ({ ok: false, error: 'busy' }),
    onRelease: (f) => { releasedFrame = f; },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.released, true);
  assert.ok(releasedFrame?.buffer);

  const ok = await reserveFrameAndWake({
    prefetchBuffer: prefetch,
    wakeFn: async (frame) => ({ ok: true, gotBytes: frame.buffer.length }),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.released, false);
});
