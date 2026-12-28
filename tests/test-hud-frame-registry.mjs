// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHudFrameRegistry,
  normalizeHudCoord,
  parseGroundingReply,
} from '../server/core/hud-frame-registry.ts';

test('hud-frame-registry: immutable frames, zoom does not shadow full latest, ring eviction', () => {
  const reg = createHudFrameRegistry(3);
  const f1 = reg.register({
    scope: 'window',
    rect: { left: 367, top: 53, width: 1922, height: 1232 },
    vs: { left: -2560, top: 0, width: 5120, height: 2520 },
    width: 1600,
    height: 1025,
    hwnd: 268732,
    windowTitle: 'Monument Valley',
  });
  const f2 = reg.register({
    scope: 'window',
    rect: { left: 900, top: 400, width: 500, height: 400 },
    fullRect: { left: 367, top: 53, width: 1922, height: 1232 },
    vs: { left: -2560, top: 0, width: 5120, height: 2520 },
    width: 500,
    height: 400,
    hwnd: 268732,
    windowTitle: 'Monument Valley',
    isRegionZoom: true,
  });
  assert.equal(f1.frameId, 'f-1');
  assert.equal(f2.frameId, 'f-2');
  assert.equal(reg.latest()?.frameId, 'f-1');
  assert.deepEqual(reg.get('f-2')?.fullRect, { left: 367, top: 53, width: 1922, height: 1232 });
  assert.equal(Object.isFrozen(f1), true);

  reg.register({
    scope: 'screen',
    rect: { left: 0, top: 0, width: 2560, height: 1440 },
    vs: { left: -2560, top: 0, width: 5120, height: 2520 },
    width: 1600,
    height: 900,
  });
  reg.register({
    scope: 'window',
    rect: { left: 100, top: 100, width: 800, height: 600 },
    vs: { left: -2560, top: 0, width: 5120, height: 2520 },
    width: 800,
    height: 600,
  });
  assert.equal(reg.size(), 3);
  assert.equal(reg.get('f-1'), null);
  assert.equal(reg.latest()?.frameId, 'f-4');
});

test('normalizeHudCoord: supports [0..1], [0..1000], auto-detect, and px', () => {
  assert.equal(normalizeHudCoord(0.5, 'norm'), 0.5);
  assert.equal(normalizeHudCoord(500, 'norm'), 0.5);
  assert.equal(normalizeHudCoord(565, 'per1000'), 0.565);
  assert.equal(normalizeHudCoord(1, 'per1000'), 0.001);
  assert.equal(normalizeHudCoord(800, 'px', 1600), 0.5);
  assert.equal(normalizeHudCoord(-5, 'norm'), null);
  assert.equal(normalizeHudCoord('bad', 'norm'), null);
});

test('parseGroundingReply: parses clean & fenced JSON with [0..1000] grid', () => {
  const g1 = parseGroundingReply('```json\n{"x": 500, "y": 565, "confidence": 0.92, "note": "转轮中心"}\n```');
  assert.deepEqual(g1, { x: 0.5, y: 0.565, confidence: 0.92, note: '转轮中心' });
  const g2 = parseGroundingReply('{"x": 0.42, "y": 0.61}');
  assert.deepEqual(g2, { x: 0.42, y: 0.61, confidence: 0.7, note: '' });
  assert.equal(parseGroundingReply('no json here'), null);
});
