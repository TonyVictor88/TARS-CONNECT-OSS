import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSeeCompanionController } from './data/local/see.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

test('W252-F: 300 步模拟帧序列回放烤机（SASH 锯齿稳定性、畸形 JSON 降级与黑板计数）', async () => {
  const policyPath = path.join(ROOT, 'plugins', 'see', 'prompts', 'play-policy.md');
  assert.ok(fs.existsSync(policyPath), 'play-policy.md must exist');
  const policyText = fs.readFileSync(policyPath, 'utf8');
  assert.ok(policyText.includes('"ttlMs"'));
  assert.ok(policyText.includes('"mouseMode"'));

  const sentChunks = [];
  const bbEvents = [];
  let now = 10_000;

  const ctrl = createSeeCompanionController({
    now: () => {
      now += 200;
      return now;
    },
    sidecar: {
      arm: async () => ({ ok: true }),
      sendActionChunk: async (_epoch, chunk) => {
        sentChunks.push(chunk);
      },
    },
    foldSummary: async (count, lastIntent) => `完成 ${count} 帧：${lastIntent || '巡航'}`,
    publishBlackboard: async (ev) => {
      bbEvents.push(ev);
    },
  });

  const started = await ctrl.startPlay({ hwnd: 12345, title: 'SoakTestGame', mouseMode: 'abs' });
  assert.equal(started.ok, true);

  let malformedCount = 0;
  for (let seq = 1; seq <= 300; seq += 1) {
    let rawOutput;
    if (seq % 37 === 0) {
      rawOutput = '{corrupted json output from model';
      malformedCount += 1;
    } else if (seq % 2 === 0) {
      rawOutput = JSON.stringify({
        ttlMs: 950,
        mouseMode: 'abs',
        moveTo: { nx: (seq % 10) / 10, ny: 0.45 },
        mouseButtons: ['LMB'],
        intent: `点击目标_${seq}`,
      });
    } else {
      rawOutput = JSON.stringify({
        ttlMs: 350,
        mouseMode: 'rel',
        mouseMove: { dx: 120, dy: -40 },
        keysHold: ['w'],
        intent: `向前推进_${seq}`,
      });
    }

    const res = await ctrl.ingestDecisionStep({ seq, framePath: `play-${seq % 12}.jpg` }, rawOutput);
    assert.equal(res.ok, true);
    assert.ok(res.chunk.ttlMs >= 100 && res.chunk.ttlMs <= 600);
    assert.ok(ctrl.getStatus().sash.recentCount < 6, 'SASH recentFrames must stay < 6 after fold');
    assert.ok(ctrl.getStatus().sash.episodeCount <= 15, 'SASH episodes must stay <= 15');
  }

  assert.equal(sentChunks.length, 300);
  assert.equal(sentChunks.filter((c) => c.malformed).length, malformedCount);
  assert.equal(ctrl.getStatus().sash.episodeCount, 15);
  // 1 play_state + 74 play_episode folds ((300 - 2) / 4 = 74)
  assert.equal(bbEvents.filter((e) => e.kind === 'play_episode').length, 74);
  assert.equal(ctrl.getStatus().blackboardSyncCount, 75);
});
