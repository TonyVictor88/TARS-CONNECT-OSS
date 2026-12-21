import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createSashMemory,
  validateActionChunkJson,
  SASH_MAX_EPISODES,
  SASH_FOLD_TRIGGER_FRAMES,
  SASH_RETAIN_RECENT_FRAMES,
} from './data/local/see-sash.ts';
import { createSeeCompanionController } from './data/local/see.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

test('W252-B: SASH 锯齿记忆第 6 帧折叠至 2 帧并严格封顶 15 条情节', () => {
  const sash = createSashMemory();
  for (let i = 1; i <= 5; i += 1) {
    const res = sash.pushFrame({ seq: i, capturedAtMs: 1000 + i * 200, intent: `step_${i}` });
    assert.equal(res.needsFold, false);
  }
  const sixth = sash.pushFrame({ seq: 6, capturedAtMs: 2200, intent: 'step_6' });
  assert.equal(sixth.needsFold, true);
  assert.equal(sixth.foldCandidates.length, SASH_FOLD_TRIGGER_FRAMES - SASH_RETAIN_RECENT_FRAMES);

  const ep = sash.commitFold('穿过木桥并拾取宝箱', 2300);
  assert.ok(ep);
  assert.deepEqual(ep.frameSpan, [1, 4]);
  assert.equal(sash.snapshot().recentCount, SASH_RETAIN_RECENT_FRAMES);

  // 连续触发 20 次折叠，情节严格封顶 15 条
  let seq = 7;
  for (let n = 0; n < 20; n += 1) {
    while (true) {
      const p = sash.pushFrame({ seq, capturedAtMs: 3000 + seq * 200, intent: `op_${seq}` });
      seq += 1;
      if (p.needsFold) {
        sash.commitFold(`情节_${n}`, 3000 + seq * 200);
        break;
      }
    }
  }
  assert.equal(sash.snapshot().episodeCount, SASH_MAX_EPISODES);
});

test('W252-B: validateActionChunkJson 钳位与畸形 JSON 降级', () => {
  const validAbs = validateActionChunkJson(
    '```json\n{"ttlMs": 1200, "mouseMode": "abs", "moveTo": {"nx": 1.2, "ny": -0.1}, "mouseButtons": ["LMB", "BOGUS"], "intent": "点击开始"}\n```',
  );
  assert.equal(validAbs.ttlMs, 600);
  assert.equal(validAbs.mouseMode, 'abs');
  assert.deepEqual(validAbs.moveTo, { nx: 1.0, ny: 0.0 });
  assert.deepEqual(validAbs.mouseButtons, ['LMB']);
  assert.equal(validAbs.malformed, undefined);

  const bad = validateActionChunkJson('{not valid json');
  assert.equal(bad.malformed, true);
  assert.equal(bad.intent, 'fallback_idle');
  assert.deepEqual(bad.keysHold, []);
});

test('W252-B: 5 态状态机、护栏让权与急停锁存闭环', async () => {
  const armedCalls = [];
  const bbEvents = [];
  let estopCalled = 0;

  const ctrl = createSeeCompanionController({
    now: () => 5000,
    sidecar: {
      arm: async (p) => {
        armedCalls.push(p);
        return { ok: true };
      },
      emergencyStop: async () => {
        estopCalled += 1;
        return { ok: true };
      },
      resetEmergency: async () => ({ ok: true }),
    },
    publishBlackboard: async (ev) => {
      bbEvents.push(ev);
    },
  });

  assert.equal(ctrl.getStatus().state, 'idle');
  const started = await ctrl.startPlay({ hwnd: 8888, title: 'TestGame', mouseMode: 'abs' });
  assert.equal(started.ok, true);
  assert.equal(started.state, 'playing');
  assert.equal(armedCalls.length, 1);

  ctrl.handleSidecarTrip('mouse_guard', 'human_delta=35px');
  assert.equal(ctrl.getStatus().state, 'paused_by_guard');

  const resumed = await ctrl.resumePlay();
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state, 'playing');
  assert.equal(resumed.epoch, 2);

  await ctrl.emergencyStop('manual_test');
  assert.equal(ctrl.getStatus().state, 'emergency_stopped');
  assert.equal(estopCalled, 1);

  const blockedStart = await ctrl.startPlay({ hwnd: 8888 });
  assert.equal(blockedStart.ok, false);
  assert.equal(blockedStart.error, 'emergency_stopped_latched');

  await ctrl.resetEmergencyStop();
  assert.equal(ctrl.getStatus().state, 'idle');
  assert.ok(bbEvents.length >= 2);
});

test('W252-B: plugins/see/manifest.json 更名自主陪伴并完整声明全部写动作', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins', 'see', 'manifest.json'), 'utf8'));
  assert.equal(manifest.name, '自主陪伴');
  const routePaths = new Set((manifest.routes || []).map((r) => `${r.method} ${r.path}`));
  for (const required of [
    'GET /api/see/play/status',
    'GET /api/see/play/windows',
    'POST /api/see/play/start',
    'POST /api/see/play/stop',
    'POST /api/see/play/resume',
    'POST /api/see/emergency-stop',
    'POST /api/see/estop-reset',
  ]) {
    assert.ok(routePaths.has(required), `missing route ${required}`);
  }
});
