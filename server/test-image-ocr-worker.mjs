// The shipped worker client handles subtitle frames. A standalone QQ image pre-reader
// is a separate capability and must not be inferred from Python availability.
import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSubtitleConfig, startSubtitleOcr } from '../qq-bridge/src/subtitle-ocr.js';
import { runDoctor } from '../scripts/doctor.mjs';

test('OCR client rejects missing and disabled workers before trying to spawn', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const scriptPath = path.join(tmp, 'absent.py');
  assert.equal(startSubtitleOcr({ scriptPath, enabled: false }).reason, 'disabled');
  assert.match(startSubtitleOcr({ scriptPath }).reason, /脚本不存在/);
  assert.equal(normalizeSubtitleConfig({ minScore: 4 }).minScore, 1);
});

test('TARS-010 worker file presence is independent of Python and inference', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'qq-bridge');
  fs.mkdirSync(dir);
  const scriptPath = path.join(root, 'private-worker.py');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ socialV2: { see: { watch: { subtitle: { scriptPath } } } } }));
  const inspect = async () => (await runDoctor({ root, offline: true })).checks;
  const before = await inspect();
  assert.equal(before.find(c => c.id === 'subtitle_ocr').status, 'warn');
  assert.equal(before.find(c => c.id === 'image_ocr').status, 'warn');
  fs.writeFileSync(scriptPath, 'raise Exception("never execute in doctor")');
  const check = (await inspect()).find(c => c.id === 'subtitle_ocr');
  assert.equal(check.workerPresent, true);
  assert.equal(check.inferenceVerified, false);
  assert.ok(!check.detail.includes(scriptPath));
});
