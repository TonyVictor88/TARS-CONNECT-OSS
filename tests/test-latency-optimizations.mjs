// SPDX-License-Identifier: MIT
// Regression tests for full-pipeline HUD latency optimizations.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { evaluateEarlyTurnDecision } from '../server/core/duplex-voice.ts';
import {
  disposeDesktopActDaemon,
  getDesktopDaemonKind,
  startFramePipeline,
} from '../server/data/local/desktop-act-ops.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('LAT-1: duplex-voice clause boundary triggers early at 460ms while trailing connectors wait', () => {
  assert.equal(
    evaluateEarlyTurnDecision({ partialText: '帮我打开设置页面', silenceMs: 480 }).decision,
    'act_now',
  );
  assert.equal(
    evaluateEarlyTurnDecision({ partialText: '帮我把那个', silenceMs: 480 }).decision,
    'wait_more',
  );
  assert.equal(
    evaluateEarlyTurnDecision({ partialText: '帮我把那个', silenceMs: 700 }).decision,
    'act_now',
  );
});

test('LAT-2: MCP hud_act defaults returnFrame to true and documents single-turn frame return', () => {
  const mcp = readText('server/mcp/tars-hud-mcp.mjs');
  assert.ok(mcp.includes('returnFrame: args?.returnFrame !== false'), 'hud_act must default returnFrame to true');
  assert.ok(mcp.includes('returnFrame defaults to true'), 'hud_act description must explain default returnFrame=true');
});

test('LAT-3: desktop-act-ops splits input vs capture daemons and caches UIA marks across maxMarks=0 frames', () => {
  assert.equal(typeof getDesktopDaemonKind, 'function');
  assert.equal(typeof disposeDesktopActDaemon, 'function');
  assert.equal(typeof startFramePipeline, 'function');

  const src = readText('server/data/local/desktop-act-ops.ts');
  assert.ok(src.includes("const inputDaemon = createDaemonChannel('input');"), 'input daemon must be isolated');
  assert.ok(src.includes("const captureDaemon = createDaemonChannel('capture');"), 'capture daemon must be isolated');
  assert.ok(src.includes('captureDaemon.isBusy()'), 'frame pipeline must check only capture daemon busy state');
  assert.ok(src.includes('cachedMarksByHwnd'), 'observeDesktop must cache UIA marks per hwnd');
  assert.ok(src.includes('maxWidth: 1280,\n      quality: 80,') || src.includes('maxWidth: 1280,\r\n      quality: 80,'), 'prefetch must use lighter 1280/80 resolution');
});

test('LAT-4: see plugin uses negative model cache, debounced async session save, mid-turn compact, 1280/80 observe, and DSH long-poll', () => {
  const src = readText('plugins/see/index.ts');
  assert.ok(src.includes('expiresAt: Date.now() + 10_000'), 'discoverFastModels must negative-cache offline endpoints');
  assert.ok(src.includes('flushHudSessionAsync') && src.includes('flushHudSessionSync'), 'saveHudSession must debounce async writes and flush sync on shutdown');
  assert.ok(src.includes("hud-session${qs}") && src.includes('?wait=1&afterSeq='), 'DSH polling must use event-driven long-poll query params');
  assert.ok(src.includes('maxWidth: region ? 1600 : 1280') && src.includes('quality: region ? 88 : 80'), 'tool-observe must use 1280/80 for full frames and 1600/88 for zoomed regions');
  assert.ok(src.includes('不要再额外调 hud_observe'), 'dshPrompt must tell DSH to reuse inline returnFrame');
  assert.ok(src.includes('offloadedImages'), 'scheduleIdleAotCompact must allow mid-turn image offload');
});

test('LAT-5: native desktop daemon and see plugin enforce focusHwnd guard to prevent wrong-window clicks', () => {
  const cs = readText('scripts/desktop-act-native.cs');
  assert.ok(cs.includes('focus_window_mismatch'), 'native daemon must abort interactive input when BringToFront fails');
  assert.ok(cs.includes('isProtectedInteractiveMode'), 'native daemon must guard click/drag/arc/key/type modes');

  const see = readText('plugins/see/index.ts');
  assert.ok(see.includes('performDesktopClick(kind, m.vsX, m.vsY, { verify: doVerify, focusHwnd'), 'click must pass focusHwnd');
  assert.ok(see.includes('performDesktopDrag(m1.vsX, m1.vsY, m2.vsX, m2.vsY, { verify: doVerify, focusHwnd'), 'drag must pass focusHwnd');
  assert.ok(see.includes('performDesktopArcDrag(m.vsX, m.vsY, rad, startD, sweepD, { verify: doVerify, focusHwnd'), 'arc must pass focusHwnd');
  assert.ok(see.includes("lastRes.error === 'focus_window_mismatch'"), 'batch loop must abort immediately on focus_window_mismatch');
});
