// SPDX-License-Identifier: MIT
// Offline unit tests for the standalone minicpm-omni plugin core & manager.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_OMNI_CONFIG,
  DEFAULT_OMNI_PERF,
  OMNI_HUB_TOOLS,
  buildCompanionSystemPrompt,
  buildOmniInputAppendPayload,
  buildOmniServerArgs,
  buildOmniSessionInitPayload,
  evaluateGpuVramGuard,
  normalizeOmniConfig,
  parseNvidiaSmiCsv,
  parseProtocolMetrics,
  resolveEffectiveModelPath,
  summarizeCompanionTranscript,
} from '../server/core/minicpm-omni-core.ts';
import { createMiniCpmOmniManager } from '../server/core/minicpm-omni-manager.ts';

test('normalizeOmniConfig clamps bounds and enforces loopback host', () => {
  const cfg = normalizeOmniConfig({
    host: '0.0.0.0',
    port: 99999,
    gpuIndex: 1,
    perf: {
      quantPreset: 'q4km_single_gpu',
      ctxSize: 8192,
      batchSize: 4096,
      ubatchSize: 2048,
      flashAttn: 'on',
      cacheTypeK: 'q8_0',
      cacheTypeV: 'q8_0',
      moePredictor: true,
      moeKPrefill: 6,
      moeKDecode: 4,
      les2Profile: 'off',
      visionFps: 2,
      maxSliceNums: 2,
    },
  });
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.port, 65535);
  assert.equal(cfg.perf.quantPreset, 'q4km_single_gpu');
  assert.equal(cfg.perf.cacheTypeK, 'q8_0');
  assert.equal(cfg.perf.moePredictor, true);
  assert.equal(cfg.perf.moeKPrefill, 6);
  assert.equal(cfg.perf.moeKDecode, 4);
  assert.equal(cfg.perf.les2Profile, 'off');
});

test('buildOmniServerArgs emits all performance tuning flags deterministically', () => {
  const cfg = normalizeOmniConfig({
    modelDir: '/models',
    port: 19095,
    perf: {
      quantPreset: 'q3_single_gpu',
      ctxSize: 4096,
      batchSize: 4096,
      ubatchSize: 2048,
      flashAttn: 'on',
      cacheTypeK: 'q8_0',
      cacheTypeV: 'f16',
      gpuLayers: 99,
      threads: 8,
      moePredictor: true,
      moeKPrefill: 6,
      moeKDecode: 4,
      les2Profile: 'off',
    },
  });
  const effectiveModel = resolveEffectiveModelPath(cfg, '/');
  assert.equal(effectiveModel, '/models/MiniCPM-o-5_5-mix_q3gud_im.gguf');

  const args = buildOmniServerArgs(cfg, effectiveModel);
  assert.ok(args.includes('-fa') && args[args.indexOf('-fa') + 1] === 'on');
  assert.ok(args.includes('-b') && args[args.indexOf('-b') + 1] === '4096');
  assert.ok(args.includes('-ub') && args[args.indexOf('-ub') + 1] === '2048');
  assert.ok(args.includes('-ctk') && args[args.indexOf('-ctk') + 1] === 'q8_0');
  assert.ok(args.includes('--moe-predictor'));
  assert.ok(args.includes('--moe-k-prefill') && args[args.indexOf('--moe-k-prefill') + 1] === '6');
  assert.ok(args.includes('--moe-k-decode') && args[args.indexOf('--moe-k-decode') + 1] === '4');
  assert.ok(args.includes('--les2-profile') && args[args.indexOf('--les2-profile') + 1] === 'off');
});

test('buildOmniSessionInitPayload strictly obeys fc_duplex vs legacy protocol.cpp rules', () => {
  const prompt = buildCompanionSystemPrompt({
    basePersonaPrompt: 'You are a helpful companion.',
    slotId: 'slot-a',
    recentMemories: ['Likes sci-fi games'],
  });
  assert.match(prompt, /ask_tars_hub/);
  assert.match(prompt, /Likes sci-fi games/);

  const fcMsg = buildOmniSessionInitPayload({
    perf: { ...DEFAULT_OMNI_PERF, fcDuplex: true, useTts: true },
    systemPrompt: prompt,
    voiceRefBase64: 'UklGRg==',
  });
  const fcPayload = fcMsg.payload;
  assert.equal(fcMsg.type, 'session.init');
  assert.equal(fcPayload.fc_duplex, true);
  assert.equal(fcPayload.generate_audio, true);
  assert.equal('system_prompt' in fcPayload, false);
  assert.equal('ref_audio_base64' in fcPayload, false);
  assert.equal(fcPayload.system.tools.length, OMNI_HUB_TOOLS.length);
  assert.equal(fcPayload.tts_prompt_audio.data, 'UklGRg==');

  const legacyMsg = buildOmniSessionInitPayload({
    perf: { ...DEFAULT_OMNI_PERF, fcDuplex: false, useTts: true },
    systemPrompt: prompt,
    voiceRefBase64: 'UklGRg==',
  });
  assert.equal(legacyMsg.payload.use_tts, true);
  assert.equal(legacyMsg.payload.system_prompt, prompt);
  assert.equal(legacyMsg.payload.ref_audio_base64, 'UklGRg==');
});

test('buildOmniInputAppendPayload packs audio and video frames cleanly', () => {
  const msg = buildOmniInputAppendPayload({
    inputId: 'u-1',
    audioBase64: 'AAAA',
    videoFramesBase64: ['BBBB'],
    sampleRate: 16000,
    maxSliceNums: 2,
  });
  assert.equal(msg.type, 'input.append');
  assert.equal(msg.input.input_id, 'u-1');
  assert.equal(msg.input.audio_base64, 'AAAA');
  assert.deepEqual(msg.input.video_frames, ['BBBB']);
  assert.equal(msg.input.max_slice_nums, 2);
});

test('GPU VRAM guard parses nvidia-smi CSV and blocks OOM starts on occupied GPU 1', () => {
  const csv = [
    '0, NVIDIA GeForce RTX 3080, 2100, 18380, 20480',
    '1, NVIDIA GeForce RTX 3080, 12000, 8480, 20480',
  ].join('\n');
  const gpus = parseNvidiaSmiCsv(csv);
  assert.equal(gpus.length, 2);

  const blocked = evaluateGpuVramGuard(gpus, 1, 16500);
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /GPU 1/);

  const ok = evaluateGpuVramGuard(gpus, 0, 16500);
  assert.equal(ok.ok, true);
});

test('parseProtocolMetrics and summarizeCompanionTranscript handle real data', () => {
  const m = parseProtocolMetrics({
    backend: 'llama-omni',
    kv_cache_length: 1234,
    cost_llm_ms: 42.5,
    cost_tts_ms: 18.2,
    cost_token2wav_ms: 11.1,
    p_speak: 0.87,
    ls_decision: 'speak',
  });
  assert.equal(m.kvCacheLength, 1234);
  assert.equal(m.lsDecision, 'speak');
  assert.equal(m.pSpeak, 0.87);

  const sum = summarizeCompanionTranscript([
    { role: 'user', text: '这关 Boss 怎么打？', ts: 1 },
    { role: 'assistant', text: '先躲二阶段红圈再反击。', ts: 2 },
  ]);
  assert.match(sum, /全模态桌面陪伴小结/);
  assert.match(sum, /Boss/);
});

test('createMiniCpmOmniManager persists config and reports status cleanly without spawning', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-omni-test-'));
  try {
    const cfgPath = path.join(tmpDir, 'user-data', 'minicpm-omni.json');
    const mgr = createMiniCpmOmniManager({ repoRoot: tmpDir, configPath: cfgPath });
    const updated = mgr.updateConfig({
      port: 19195,
      gpuIndex: 1,
      perf: { ctxSize: 8192, cacheTypeK: 'q8_0' },
    });
    assert.equal(updated.port, 19195);
    assert.equal(updated.perf.ctxSize, 8192);
    assert.equal(fs.existsSync(cfgPath), true);

    const status = await mgr.getStatus();
    assert.equal(status.config.port, 19195);
    assert.equal(status.server.running, false);
    assert.equal(status.session.active, false);
    assert.equal(status.hub.activeSlotId, 'default');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
