// SPDX-License-Identifier: MIT
// Unit & integration tests for plugins/live-hud and lightweight multi-backend TTS (ZipVoice/Genie/Qwen3).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildCompanionRecap,
  createLiveHudBus,
  DEFAULT_LIVE_HUD_CONFIG,
  detectHumanPointerOverride,
  isLikelySelfEcho,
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
    {
      mode: 'control',
      asrBackend: 'whisper-cpp',
      asrEndpoint: 'http://localhost:8178',
      opacity: 1.5,
      bargeInMs: 50,
      vadThreshold: 0.99,
      micDevice: '7',
      outputDevice: 'default',
      loopbackDevice: '12',
      ttsVoice: 'auto',
      autoBargeIn: false,
      micListening: true,
      loopbackListening: true,
    },
    DEFAULT_LIVE_HUD_CONFIG,
  );
  assert.equal(DEFAULT_LIVE_HUD_CONFIG.ttsVoice, 'auto');
  assert.equal(clamped.ok, true);
  if (clamped.ok) {
    assert.equal(clamped.config.opacity, 0.98);
    assert.equal(clamped.config.bargeInMs, 200);
    assert.equal(clamped.config.asrEndpoint, 'http://localhost:8178');
    assert.equal(clamped.config.vadThreshold, 0.9);
    assert.equal(clamped.config.micDevice, '7');
    assert.equal(clamped.config.outputDevice, 'default');
    assert.equal(clamped.config.loopbackDevice, '12');
    assert.equal(clamped.config.ttsVoice, 'auto');
    assert.equal(clamped.config.autoBargeIn, false);
    assert.equal(clamped.config.micListening, true);
    assert.equal(clamped.config.loopbackListening, true);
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

  // Safe draw-only annotations (circle / box / arrow / highlight) are allowed in companion mode
  const box = bus.setReticle({ kind: 'box', x: 0.1, y: 0.2, w: 0.25, h: 0.12, label: '看这里' });
  assert.equal(box.ok, true);
  if (box.ok) {
    assert.equal(box.reticle.kind, 'box');
    assert.equal(box.reticle.w, 0.25);
  }
  const arrow = bus.setReticle({ kind: 'arrow', x: 0.1, y: 0.1, toX: 0.5, toY: 0.5, label: '点此' });
  assert.equal(arrow.ok, true);

  assert.equal(detectHumanPointerOverride({ x: 100, y: 100 }, { x: 110, y: 115 }, 42), false);
  assert.equal(detectHumanPointerOverride({ x: 200, y: 100 }, { x: 110, y: 115 }, 42), true);
  assert.equal(detectHumanPointerOverride({ x: 200, y: 100 }, null, 42), false);

  assert.equal(isLikelySelfEcho('哪里不行。', ['怎么了？哪里不行？']), true);
  assert.equal(isLikelySelfEcho('你都没告诉我哪里就行，我猜的呀。', ['你还没告诉我哪里不行呢，我猜着来？']), true);
  assert.equal(isLikelySelfEcho('今天晚饭吃什么好呢', ['怎么了？哪里不行？']), false);

  const badFast = sanitizeLiveHudConfig({ fastBrainEndpoint: 'https://evil.example.com/v1' }, DEFAULT_LIVE_HUD_CONFIG);
  assert.equal(badFast.ok, false);
  assert.equal(badFast.field, 'fastBrainEndpoint');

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

  bus.notifyOverlay({ running: true, pid: 12345 });
  bus.notifyOverlay({ running: false, pid: null });
  assert.ok(events.some((e) => e.type === 'overlay' && e.overlay.running === true && e.overlay.pid === 12345));
  assert.ok(events.some((e) => e.type === 'overlay' && e.overlay.running === false && e.overlay.pid === null));

  unsub();
});

test('live-hud companion recap compresses new subtitles once and respects watermark deduplication', () => {
  const bus = createLiveHudBus({ mode: 'companion' }, () => 1766743500000);
  assert.equal(bus.consumePendingRecap('overlay_close'), null);

  bus.pushSubtitle({ role: 'system', speaker: '系统', text: '仅系统提示不应触发复盘' });
  assert.equal(bus.consumePendingRecap('overlay_close'), null);

  bus.pushSubtitle({ role: 'user', speaker: '你', text: '这部科幻电影的反转太绝了' });
  bus.enqueueAssistantSpeech('我也没想到主角其实是克隆体，结局后劲真大。', { speaker: '伙伴' });

  const first = bus.consumePendingRecap('overlay_close');
  assert.ok(first);
  assert.equal(first.count, 2);
  assert.equal(first.userCount, 1);
  assert.equal(first.assistantCount, 1);
  assert.ok(first.summary.includes('陪伴复盘'));
  assert.ok(first.summary.includes('科幻电影'));
  assert.ok(first.shortLine.length <= 115);

  // Calling again without new subtitles must not duplicate memory writes
  assert.equal(bus.consumePendingRecap('manual'), null);

  // New subtitle after watermark produces fresh recap
  bus.pushSubtitle({ role: 'user', speaker: '你', text: '明天再接着看第二部' });
  const second = bus.consumePendingRecap('manual');
  assert.ok(second);
  assert.equal(second.count, 1);
  assert.ok(second.summary.includes('第二部'));

  const direct = buildCompanionRecap({ subtitles: [], mode: 'control', trigger: 'play_stop' });
  assert.equal(direct, null);
});

test('live-hud upstream ecosystem includes overlay, ASR, and usable TTS projects', () => {
  const ids = new Set(UPSTREAM_ECOSYSTEM.map((p) => p.id));
  for (const required of ['sherpa-onnx', 'sensevoice', 'whisper-cpp', 'qwen3-tts', 'gpt-sovits', 'dsh-orb', 'open-skydive', 'freefall', 'icode-dive', 'airi', 'open-llm-vtuber', 'groundear']) {
    assert.ok(ids.has(required), `missing ecosystem ref: ${required}`);
  }
  assert.equal(ids.has('zipvoice'), false, 'retired zipvoice must be removed');
  assert.equal(ids.has('genie-tts'), false, 'retired genie-tts must be removed');
  for (const item of UPSTREAM_ECOSYSTEM) {
    assert.match(item.repo, /^https:\/\/github\.com\//);
  }
});

test('tts-providers validates usable engines, model switching, loopback endpoints, and atomic persistence', () => {
  const ids = new Set(TTS_ENGINE_CATALOG.map((e) => e.id));
  assert.deepEqual([...ids], ['qwen3-tts', 'breeze', 'gpt-sovits', 'openai-compat', 'none']);

  const base = defaultEngineConfig('qwen3-tts');
  assert.equal(base.provider, 'qwen3-tts');
  assert.equal(base.model, 'qwen3-tts-1.7b-base');

  const toLite = sanitizeTtsEngineConfig({ provider: 'qwen3-tts', model: 'qwen3-tts-0.6b-base' }, base);
  assert.equal(toLite.ok, true);
  if (toLite.ok) {
    assert.equal(toLite.config.provider, 'qwen3-tts');
    assert.equal(toLite.config.endpoint, 'http://127.0.0.1:9888');
    assert.equal(toLite.config.model, 'qwen3-tts-0.6b-base');
  }

  const badModel = sanitizeTtsEngineConfig({ provider: 'qwen3-tts', model: '../evil' }, base);
  assert.equal(badModel.ok, false);
  assert.equal(badModel.field, 'model');

  const badRemoved = sanitizeTtsEngineConfig({ provider: 'zipvoice' }, base);
  assert.equal(badRemoved.ok, false);
  assert.equal(badRemoved.field, 'provider');

  const badExternal = sanitizeTtsEngineConfig({ provider: 'qwen3-tts', endpoint: 'https://evil.example.com:9888' }, base);
  assert.equal(badExternal.ok, false);
  assert.equal(badExternal.field, 'endpoint');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-tts-eng-'));
  try {
    const file = path.join(tmpDir, 'tts-engine.json');
    assert.equal(toLite.ok && savePersistedTtsEngineAtomic(file, toLite.config), true);
    const loaded = loadPersistedTtsEngine(file);
    assert.ok(loaded);
    assert.equal(loaded.provider, 'qwen3-tts');
    assert.equal(loaded.model, 'qwen3-tts-0.6b-base');
    assert.equal(loaded.endpoint, 'http://127.0.0.1:9888');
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
    'GET /api/see/hud/overlay/status',
    'POST /api/see/hud/overlay/open',
    'POST /api/see/hud/overlay/close',
    'POST /api/see/hud/recap',
    'GET /api/see/hud/audio-devices',
    'POST /api/see/hud/audio-devices',
    'GET /api/see/uia',
    'POST /api/see/hud/speaking',
  ]) {
    assert.ok(seePaths.has(ep), `see manifest missing merged HUD route: ${ep}`);
  }
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'live-hud-overlay.ps1')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'sensevoice-server.py')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'uia-tree.ps1')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'server', 'data', 'local', 'live-hud-ops.ts')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'server', 'data', 'local', 'uia-ops.ts')), true);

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
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'qwen3-tts-server.py')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'gpt-sovits-server.py')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'zipvoice-server.py')), false);
});
