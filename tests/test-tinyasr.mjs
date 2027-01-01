// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTinyAsrEngine,
  parseWavToFloat3216k,
  TINYASR_ASSET_NAMES,
} from '../server/core/tinyasr-engine.ts';
import { sanitizeLiveHudConfig, DEFAULT_LIVE_HUD_CONFIG } from '../server/core/live-hud-bus.ts';
import { STATIC_ALLOWLIST } from '../server/config.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_ASSETS = path.join(path.dirname(REPO_ROOT), 'TARS-CONNECT', 'user-data', 'models', 'tinyasr');
const SAMPLE_WAV = path.join(path.dirname(REPO_ROOT), 'llm-lab', 'tinyasr-eval', 'samples16k', '01_short_hello.wav');

// 1. STATIC_ALLOWLIST and HTML wiring
assert.ok(STATIC_ALLOWLIST.includes('tinyasr-client.js'), 'STATIC_ALLOWLIST must include tinyasr-client.js');
const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'index.html'), 'utf8');
const satHtml = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'satellite.html'), 'utf8');
assert.ok(indexHtml.includes('/tinyasr-client.js'), 'ui/index.html must load /tinyasr-client.js');
assert.ok(satHtml.includes('/tinyasr-client.js'), 'ui/satellite.html must load /tinyasr-client.js');

// 2. Live HUD config accepts tinyasr-wasm while keeping SenseVoice default
assert.equal(DEFAULT_LIVE_HUD_CONFIG.asrBackend, 'sherpa-onnx-sensevoice');
const sanitized = sanitizeLiveHudConfig({ asrBackend: 'tinyasr-wasm' });
assert.equal(sanitized.ok, true);
assert.equal(sanitized.config.asrBackend, 'tinyasr-wasm');

// 3. Asset allowlist & path traversal defense
const engine = createTinyAsrEngine({ searchDirs: [LIVE_ASSETS] });
for (const name of TINYASR_ASSET_NAMES) {
  const lookup = engine.getAssetPath(name);
  assert.equal(lookup.ok, true, `expected valid asset ${name}`);
  assert.ok(lookup.contentType, `missing contentType for ${name}`);
}
for (const bad of ['', '../config.ts', '..\\secret.txt', 'zh.tzf', 'dir/zh.tzf.gz', 'unknown.wasm']) {
  const lookup = engine.getAssetPath(bad);
  assert.equal(lookup.ok, false, `must reject unsafe asset name: ${bad}`);
}

// 4. Status & real WAV transcription
const status = engine.getStatus();
assert.equal(status.available, true, 'expected staged TinyASR assets');
assert.equal(status.missingFiles.length, 0);

const wavBuf = fs.readFileSync(SAMPLE_WAV);
const parsed = parseWavToFloat3216k(wavBuf);
assert.ok(parsed.samples.length > 1000);
assert.ok(parsed.durationSec > 0.5 && parsed.durationSec < 5);

const res = await engine.transcribeWav(wavBuf, { lang: 'zh-Hans', beam: 1 });
assert.equal(res.ok, true);
assert.equal(res.backend, 'tinyasr-wasm');
assert.ok(res.text.includes('听得到'), `unexpected transcript: ${res.text}`);
assert.ok(res.elapsedMs < 2000, `transcription too slow: ${res.elapsedMs}ms`);

// 5. Hygiene checks on new/modified JS files (no innerHTML, no bare #hex/rgba, no empty catch)
for (const rel of ['ui/tinyasr-client.js', 'ui/satellite.js', 'plugins/chat/ui.js', 'plugins/see/ui.js']) {
  const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  assert.ok(!src.includes('.innerHTML'), `${rel} must not use .innerHTML`);
  assert.ok(!/catch\s*\([^)]*\)\s*\{\s*\}/.test(src) && !/catch\s*\{\s*\}/.test(src), `${rel} must not have empty catch`);
  if (rel === 'ui/tinyasr-client.js' || rel === 'ui/satellite.js') {
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(src), `${rel} must not have bare hex colors`);
    assert.ok(!/rgba?\(\s*\d/.test(src), `${rel} must not have numeric rgba()`);
  }
}

// 6. Desktop/Web/Satellite entry markers
assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'chat', 'ui.js'), 'utf8').includes('TarsTinyAsr'));
assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'ui', 'satellite.js'), 'utf8').includes('TarsTinyAsr'));
assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'plugins', 'satellite', 'index.ts'), 'utf8').includes("action === 'transcribe'"));
assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'tars-satellite.mjs'), 'utf8').includes('/voice '));

console.log(`PASS test-tinyasr: "${res.text}" (${res.elapsedMs}ms, rtf=${res.rtf}, wasm=${res.wasmVariant})`);
