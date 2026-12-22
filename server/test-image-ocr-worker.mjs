// The shipped worker client handles subtitle frames. A standalone QQ image pre-reader
// is a separate capability and must not be inferred from Python availability.
import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { normalizeSubtitleConfig, startSubtitleOcr, stopSubtitleOcr, ocrImage, subtitleOcrStatus } from '../qq-bridge/src/subtitle-ocr.js';
import { runDoctor } from '../scripts/doctor.mjs';

test('OCR client rejects missing and disabled workers before trying to spawn', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const scriptPath = path.join(tmp, 'absent.py');
  assert.equal(startSubtitleOcr({ scriptPath, enabled: false }).reason, 'disabled');
  assert.match(startSubtitleOcr({ scriptPath }).reason, /脚本不存在/);
  assert.equal(normalizeSubtitleConfig({ minScore: 4 }).minScore, 1);
});

test('TARS-010 doctor reports explicit opt-out separately from an absent executable', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-off-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'qq-bridge'));
  fs.writeFileSync(path.join(root, 'qq-bridge/config.json'), JSON.stringify({
    socialV2: { see: { watch: { subtitle: { enabled: false } } } },
  }));
  const report = await runDoctor({ root, offline: true });
  const check = report.checks.find(c => c.id === 'subtitle_ocr');
  assert.equal(check.enabled, false);
  assert.match(check.detail, /关闭/);
  assert.equal(check.inferenceVerified, false);
});

test('TARS-010 pending frame identity, missing model, normal response and stopped worker', async t => {
  const children = [];
  const orig = cp.spawn;
  cp.spawn = (python, args, opts) => {
    assert.equal(python, 'mock-ocr');
    assert.equal(args[1], '--min-score');
    assert.equal(opts.windowsHide, true);
    const child = Object.assign(new EventEmitter(), {
      pid: 0, exitCode: null, killed: false,
      kill() { this.killed = true; return true; },
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      reply(data) { this.stdout.write(JSON.stringify(data) + '\n'); },
    });
    children.push(child);
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    stopSubtitleOcr();
    cp.spawn = orig;
    syncBuiltinESMExports();
  });
  const cfg = { pythonPath: 'mock-ocr', scriptPath: import.meta.filename };
  const start = () => startSubtitleOcr(cfg, { log() {} });
  assert.equal(start().ok, true);
  const [first] = children;
  assert.equal(subtitleOcrStatus().ready, false);
  first.reply({ ok: true, path: 'unsolicited', lines: [] });
  assert.equal(subtitleOcrStatus().ready, false);
  const missing = ocrImage('frame-A');
  first.reply({ path: 'frame-A', ok: false, why: 'model_not_found' });
  assert.deepEqual(await missing, { ok: false, why: 'model_not_found' });
  assert.equal(subtitleOcrStatus().ready, false);
  assert.equal(subtitleOcrStatus().ocrCount, 0);
  const good = ocrImage('frame-B');
  first.reply({ path: 'frame-B', ok: true, lines: [{ text: '模拟台词', score: 0.97 }], ms: 25 });
  assert.equal((await good).lines[0].text, '模拟台词');
  assert.equal(subtitleOcrStatus().ready, true);
  assert.equal(subtitleOcrStatus().lastError, '');
  assert.equal(subtitleOcrStatus().ocrCount, 1);
  const pending = ocrImage('frame-C');
  assert.equal(stopSubtitleOcr().stopped, true);
  assert.equal((await pending).ok, false);
  assert.equal(start().ok, true);
  const next = ocrImage('frame-C');
  first.reply({ path: 'frame-C', ok: true, lines: [{ text: '迟到结果' }] });
  children[1].reply({ path: 'frame-C', ok: true, lines: [{ text: '本轮结果' }] });
  assert.equal((await next).lines[0].text, '本轮结果');
  const failed = ocrImage('frame-D', { timeoutMs: 600 });
  children[1].stdin.emit('error', Object.assign(Error('pipe'), { code: 'EPIPE' }));
  assert.match((await failed).why, /EPIPE/);
  assert.equal(subtitleOcrStatus().ready, false);
  children[1].emit('exit', 1);
  assert.equal(subtitleOcrStatus().restarts, 1);
  stopSubtitleOcr();
  assert.equal(subtitleOcrStatus().restarts, 0);
  cp.spawn = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: null, stdout: null, stderr: null, exitCode: null, pid: undefined,
    });
    children.push(child);
    return child;
  };
  syncBuiltinESMExports();
  start();
  assert.doesNotThrow(() => children[2].emit('error', Object.assign(Error('mock interpreter unavailable'), { code: 'ENOENT' })));
  assert.equal(subtitleOcrStatus().running, false);
  assert.equal(subtitleOcrStatus().restarts, 1);
  assert.equal(subtitleOcrStatus().ready, false);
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
