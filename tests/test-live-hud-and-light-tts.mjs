// SPDX-License-Identifier: MIT
// Unit & integration tests for plugins/live-hud and lightweight multi-backend TTS (ZipVoice/Genie/Qwen3).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createLiveHudBus,
  DEFAULT_LIVE_HUD_CONFIG,
  normalizeLoopbackEndpoint,
  sanitizeLiveHudConfig,
  UPSTREAM_ECOSYSTEM,
} from '../server/core/live-hud-bus.ts';
import {
  defaultEngineConfig,
  loadPersistedTtsEngine,
  sanitizeTtsEngineConfig,
  savePersistedTtsEngineAtomic,
  TTS_ENGINE_CATALOG,
} from '../server/core/tts-providers.ts';
import { loadPlugins } from '../server/plugins/loader.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('live-hud config enforces loopback-only endpoints and clamps ranges', () => {
  const okLoopback = normalizeLoopbackEndpoint('http://127.0.0.1:6006/', 'http://127.0.0.1:6006');
  assert.equal(okLoopback.ok, true);
  assert.equal(okLoopback.value, 'http://127.0.0.1:6006');

  const badRemote = sanitizeLiveHudConfig({ asrEndpoint: 'http://192.168.1.99:6006' }, DEFAULT_LIVE_HUD_CONFIG);
  assert.equal(badRemote.ok, false);
  assert.equal(badRemote.field, 'asrEndpoint');

  const badUserinfo = sanitizeLiveHudConfig({ ttsEndpoint: 'http://user:pass@127.0.0.1:9886' }, DEFAULT_LIVE_HUD_CONFIG);
  assert.equal(badUserinfo.ok, false);
  assert.equal(badUserinfo.field, 'ttsEndpoint');

  const clamped = sanitizeLiveHudConfig(
    { mode: 'control', asrBackend: 'whisper-cpp', asrEndpoint: 'http://localhost:8178', opacity: 1.5, bargeInMs: 50 },
    DEFAULT_LIVE_HUD_CONFIG,
  );
  assert.equal(clamped.ok, true);
  if (clamped.ok) {
    assert.equal(clamped.config.opacity, 0.98);
    assert.equal(clamped.config.bargeInMs, 200);
    assert.equal(clamped.config.asrEndpoint, 'http://localhost:8178');
  }
});

test('live-hud bus hard-blocks reticle in companion mode and supports barge-in interrupt', () => {
  let tick = 1000;
  const bus = createLiveHudBus({ mode: 'companion', companionLockNoInput: true }, () => (tick += 10));
  const events = [];
  const unsub = bus.subscribe((ev) => events.push(ev));

  const blocked = bus.setReticle({ kind: 'click', x: 0.4, y: 0.6, label: 'test' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reason, 'companion_input_locked');

  const switched = bus.setMode('control');
  assert.equal(switched.ok, true);

  const drag = bus.setReticle({ kind: 'arc_drag', x: 0.2, y: 0.3, toX: 0.8, toY: 0.7, label: 'rotate' });
  assert.equal(drag.ok, true);
  if (drag.ok) {
    assert.equal(drag.reticle.kind, 'arc_drag');
    assert.equal(drag.reticle.toX, 0.8);
  }

  const spoken = bus.enqueueAssistantSpeech('你好呀！这一段电影画面真的好震撼，我们继续往下看吧。', { speaker: '伙伴' });
  assert.ok(spoken.chunks.length >= 2, 'should split reply into multiple short TTS chunks');
  assert.equal(bus.getSnapshot().pendingSpeechChunks, spoken.chunks.length);

  const intr = bus.interrupt('user_barge_in');
  assert.equal(intr.ok, true);
  assert.equal(intr.generation, 1);
  assert.equal(intr.cancelledCount, spoken.chunks.length);
  assert.equal(bus.getSnapshot().activeReticle, null);
  assert.equal(bus.getSnapshot().pendingSpeechChunks, 0);
  assert.ok(events.some((e) => e.type === 'interrupt' && e.generation === 1));

  unsub();
});

test('live-hud upstream ecosystem includes sherpa-onnx, SenseVoice, ZipVoice, Genie-TTS, Qwen3-TTS', () => {
  const ids = new Set(UPSTREAM_ECOSYSTEM.map((p) => p.id));
  for (const required of ['sherpa-onnx', 'sensevoice', 'whisper-cpp', 'zipvoice', 'genie-tts', 'qwen3-tts', 'dsh-orb']) {
    assert.ok(ids.has(required), `missing ecosystem ref: ${required}`);
  }
  for (const item of UPSTREAM_ECOSYSTEM) {
    assert.match(item.repo, /^https:\/\/github\.com\//);
  }
});

test('tts-providers validates lightweight engines, loopback endpoints, and atomic persistence', () => {
  const ids = new Set(TTS_ENGINE_CATALOG.map((e) => e.id));
  for (const id of ['zipvoice', 'genie-tts', 'qwen3-tts', 'breeze', 'openai-compat', 'none']) {
    assert.ok(ids.has(id), `missing TTS engine spec: ${id}`);
  }

  const base = defaultEngineConfig('breeze');
  const toZip = sanitizeTtsEngineConfig({ provider: 'zipvoice' }, base);
  assert.equal(toZip.ok, true);
  if (toZip.ok) {
    assert.equal(toZip.config.provider, 'zipvoice');
    assert.equal(toZip.config.endpoint, 'http://127.0.0.1:9886');
    assert.equal(toZip.config.numSteps, 4);
  }

  const badExternal = sanitizeTtsEngineConfig({ provider: 'zipvoice', endpoint: 'https://evil.example.com:9886' }, base);
  assert.equal(badExternal.ok, false);
  assert.equal(badExternal.field, 'endpoint');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-tts-eng-'));
  try {
    const file = path.join(tmpDir, 'tts-engine.json');
    assert.equal(toZip.ok && savePersistedTtsEngineAtomic(file, toZip.config), true);
    const loaded = loadPersistedTtsEngine(file);
    assert.ok(loaded);
    assert.equal(loaded.provider, 'zipvoice');
    assert.equal(loaded.endpoint, 'http://127.0.0.1:9886');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('live-hud is merged into plugins/see v2.0.0 (no duplicate plugin) and plugins/tts exposes multi-backend routes', () => {
  const res = loadPlugins();
  assert.equal(res.ok, true);
  assert.equal(
    res.summary.broken,
    0,
    res.items.filter((p) => p.status === 'broken').map((p) => `${p.id}: ${p.error}`).join('; '),
  );

  const byId = new Map(res.items.map((p) => [p.id, p]));
  assert.equal(byId.has('live-hud'), false, 'standalone plugins/live-hud must be retired');

  const see = byId.get('see');
  assert.ok(see, 'see plugin must load');
  assert.equal(see.version, '2.0.0');
  const seeManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'see', 'manifest.json'), 'utf8'));
  const seePaths = new Set((seeManifest.routes || []).map((r) => `${r.method} ${r.path}`));
  for (const ep of [
    'GET /api/see/hud/state',
    'GET /api/see/hud/stream',
    'POST /api/see/hud/config',
    'POST /api/see/hud/mode',
    'POST /api/see/hud/interrupt',
    'POST /api/see/hud/reticle',
    'POST /api/see/hud/utterance',
    'POST /api/see/hud/audio',
  ]) {
    assert.ok(seePaths.has(ep), `see manifest missing merged HUD route: ${ep}`);
  }

  const tts = byId.get('tts');
  assert.ok(tts, 'tts plugin must load');
  const ttsManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'tts', 'manifest.json'), 'utf8'));
  const ttsPaths = new Set((ttsManifest.routes || []).map((r) => `${r.method} ${r.path}`));
  assert.ok(ttsPaths.has('GET /api/tts/engines'));
  assert.ok(ttsPaths.has('POST /api/tts/engine'));

  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry', 'index.json'), 'utf8'));
  assert.equal(reg.plugins.some((p) => p.id === 'live-hud'), false);
  assert.ok(reg.plugins.some((p) => p.id === 'see' && p.version === '2.0.0'));

  const packSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'pack-release.mjs'), 'utf8');
  assert.doesNotMatch(packSrc, /'live-hud'/);
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'zipvoice-server.py')), true);
});
