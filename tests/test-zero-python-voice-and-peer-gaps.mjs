import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getEngineSpec, sanitizeTtsEngineConfig, defaultEngineConfig } from '../server/core/tts-providers.ts';
import { getZeroPythonVoiceHealth, synthesizeZeroPythonTts } from '../server/core/zero-python-voice.ts';
import { createPassiveTimelineStore, isPrivateOrSensitiveWindow } from '../server/core/passive-timeline.ts';
import { evaluateEarlyTurnDecision } from '../server/core/duplex-voice.ts';
import { buildAvatarFrame } from '../server/core/avatar-protocol.ts';
import { resolveGroundedTarget } from '../server/core/cua-backend.ts';
import { createInterruptibleActionQueue } from '../server/core/gui-action-queue.ts';

test('ZPV-1: system-native TTS provider is in catalog and synthesizes via injected execFileImpl', async () => {
  const spec = getEngineSpec('system-native');
  assert.ok(spec);
  assert.equal(spec.vramHint.includes('0 GB'), true);
  const san = sanitizeTtsEngineConfig({ provider: 'system-native' }, defaultEngineConfig('qwen3-tts'));
  assert.equal(san.ok, true);
  if (san.ok) assert.equal(san.config.provider, 'system-native');

  const health = getZeroPythonVoiceHealth({ platform: 'win32' });
  assert.equal(health.nativeTtsAvailable, true);

  const res = await synthesizeZeroPythonTts('你好，测试零依赖语音', {
    platform: 'win32',
    execFileImpl: (_file, _args, opts, cb) => {
      assert.equal(opts.env.TARS_TTS_TEXT, '你好，测试零依赖语音');
      fs.writeFileSync(opts.env.TARS_TTS_OUT, Buffer.from('RIFF_FAKE_WAV'));
      cb(null, '', '');
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.engine, 'win-sapi');
  assert.equal(res.contentType, 'audio/wav');
  assert.ok(res.wavBuffer && res.wavBuffer.length > 0);
});

test('PTL-1: passive desktop timeline defaults off, filters private windows, deduplicates, and recalls', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-ptl-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));

  assert.equal(isPrivateOrSensitiveWindow('Chrome', 'New Incognito Tab'), true);
  assert.equal(isPrivateOrSensitiveWindow('1Password', 'Vault'), true);
  assert.equal(isPrivateOrSensitiveWindow('VS Code', 'memory-governance.ts'), false);

  const store = createPassiveTimelineStore({
    filePath: path.join(root, 'timeline.jsonl'),
    configPath: path.join(root, 'timeline.cfg.json'),
  });
  assert.equal(store.getConfig().enabled, false);
  assert.equal(store.record({ app: 'VS Code', title: 'index.ts' }).recorded, false);

  store.setConfig({ enabled: true, minIntervalMs: 1000 });
  assert.equal(store.record({ app: 'Chrome', title: '无痕浏览 - 银行登录', ts: 10_000 }).recorded, false);
  assert.equal(store.record({ app: 'VS Code', title: 'tars-save.ts', summary: '修复记忆覆盖逻辑', ts: 20_000 }).recorded, true);
  assert.equal(store.record({ app: 'VS Code', title: 'tars-save.ts', ts: 25_000 }).recorded, false);
  assert.equal(store.record({ app: 'Terminal', title: 'node --test报错分析', ts: 40_000 }).recorded, true);

  const hits = store.query({ query: 'tars-save' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].app, 'VS Code');
});

test('SEM-1: semantic turn-hold extends pause window for thinking fillers without slowing complete clauses', () => {
  const hold = evaluateEarlyTurnDecision({ partialText: '我想想', silenceMs: 900 });
  assert.equal(hold.decision, 'wait_more');
  assert.equal(hold.reason, 'semantic_thinking_pause');
  assert.equal(hold.backchannelHint, true);

  const released = evaluateEarlyTurnDecision({ partialText: '我想想', silenceMs: 1400 });
  assert.equal(released.decision, 'act_now');

  const done = evaluateEarlyTurnDecision({ partialText: '打开记事本。', silenceMs: 200 });
  assert.equal(done.decision, 'act_now');
});

test('AVT-1: avatar broadcast protocol maps HUD state into normalized expression, gaze, and mouth envelope', () => {
  const frame = buildAvatarFrame({
    mode: 'control',
    speaking: true,
    speechText: '啊，这里旋转一下机关',
    cursorX: 1,
    cursorY: 0,
    ts: 1200,
  });
  assert.equal(frame.schema, 'tars-avatar-v1');
  assert.equal(frame.expression, 'focused');
  assert.equal(frame.motion, 'speak');
  assert.equal(frame.eyeLookX, 1);
  assert.equal(frame.eyeLookY, -1);
  assert.ok(frame.mouthOpen > 0 && frame.mouthOpen <= 1);
});

test('GUI-1: grounding cascade and interruptible macro action queue stop immediately on ESCx2 or HWND drift', async () => {
  const marks = [
    { id: 1, name: 'Play', type: 'Button', isPassword: false, x: 0.4, y: 0.4, w: 0.2, h: 0.1, cx: 0.5, cy: 0.45, vsX: 0.5, vsY: 0.45, px: 500, py: 450 },
  ];
  const g1 = await resolveGroundedTarget('play', marks);
  assert.equal(g1?.source, 'uia-exact');
  const g2 = await resolveGroundedTarget('旋转机关', marks, {
    externalGround: async () => ({ x: 0.48, y: 0.62, label: 'crank' }),
  });
  assert.equal(g2?.source, 'external-grounding');
  assert.equal(g2?.x, 0.48);

  let gen = 1;
  const ran = [];
  const q = createInterruptibleActionQueue({
    getGeneration: () => gen,
    getForegroundHwnd: () => 100,
    executeStep: async (step, idx) => {
      ran.push(step.kind);
      if (idx === 1) gen = 2; // Simulate ESCx2 emergency stop mid-macro
      return { ok: true, diffRatio: 0.05 };
    },
  });
  const report = await q.run([
    { kind: 'click', expectedHwnd: 100, expectChange: true },
    { kind: 'drag', expectedHwnd: 100 },
    { kind: 'click', expectedHwnd: 100 },
  ], 1);
  assert.equal(report.ok, false);
  assert.equal(report.aborted, true);
  assert.equal(report.abortReason, 'emergency_stop_generation_changed');
  assert.deepEqual(ran, ['click', 'drag']);
  assert.equal(report.skipped, 1);

  const driftQ = createInterruptibleActionQueue({
    getGeneration: () => 1,
    getForegroundHwnd: () => 999,
    executeStep: async () => ({ ok: true }),
  });
  const drift = await driftQ.run([{ kind: 'click', expectedHwnd: 100 }], 1);
  assert.equal(drift.aborted, true);
  assert.ok(String(drift.abortReason).includes('foreground_hwnd_changed'));
});
