// The shipped worker client handles subtitle frames. A standalone QQ image pre-reader
// is a separate capability and must not be inferred from Python availability.
import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { normalizeSubtitleConfig, startSubtitleOcr, stopSubtitleOcr, ocrImage, subtitleOcrStatus, subtitleStripCrop, scaleCropForFrame } from '../qq-bridge/src/subtitle-ocr.js';
import { runDoctor } from '../scripts/doctor.mjs';

test('OCR client rejects missing and disabled workers before trying to spawn', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-'));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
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
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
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

// Only synthetic input and in-memory child streams are used. Never run an executable.
async function mockStrips(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '字幕 临时-'));
  const src = path.join(dir, 'src/subtitle.mjs');
  const state = path.join(dir, 'state/watch-subs');
  fs.mkdirSync(path.dirname(src));
  fs.mkdirSync(state, { recursive: true });
  fs.copyFileSync(new URL('../qq-bridge/src/subtitle-ocr.js', import.meta.url), src);
  const api = await import(pathToFileURL(src).href);
  const workers = [], captures = [], crops = [];
  let probe;
  const original = cp.spawn;
  cp.spawn = (bin, args) => {
    const child = Object.assign(new EventEmitter(), {
      args, pid: 0, exitCode: null, killed: false,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { this.killed = true; return true; },
    });
    if (bin === 'mock-ocr') workers.push(child);
    else {
      assert.equal(bin, 'mock-ffmpeg');
      if (args.includes('-offset_x')) captures.push(child);
      else if (args.includes('verbose')) probe = child;
      else crops.push(child);
    }
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    api.stopSubtitleRun();
    cp.spawn = original;
    syncBuiltinESMExports();
    return fs.promises.rm(dir, { recursive: true, force: true });
  });
  const start = (runId, seeCrop, persistentCapture = true) => api.startSubtitleRun({
    runId, seeCrop, cfg: { pythonPath: 'mock-ocr', scriptPath: src, persistentCapture },
    ffmpegPath: 'mock-ffmpeg', getFrame: () => Buffer.from('synthetic'), log() {},
  });
  return { start, api, workers, captures, crops, state, finishProbe() {
    probe.stderr.write('Capturing whole desktop as 3840x2160x32 at (0,0)');
    probe.emit('exit', 0);
  } };
}

test('TARS-010 one-shot OCR retains only recent, unrelated and in-use files on localized paths', async t => {
  const { api, crops, state } = await mockStrips(t);
  const old = path.join(state, 'strip-100-10-10.jpg');
  const recent = path.join(state, 'strip-200-20-20.jpg');
  const keep = path.join(state, 'unrelated.jpg');
  for (const f of [old, recent, keep]) fs.writeFileSync(f, 'mock');
  for (const f of [old, keep]) fs.utimesSync(f, 1000, 1000);
  for (const [i, exit] of [0, 1, 0].entries()) {
    const pending = api.captureSubtitleStrip({
      crop: '100:20:0:0', baseCrop: '640:480:0:0', frameBuffer: Buffer.from('synthetic'), ffmpegPath: 'mock-ffmpeg',
    });
    const child = crops[i];
    const out = child.args.at(-1);
    const input = child.args[child.args.indexOf('-i') + 1];
    assert.equal(path.dirname(input), state);
    assert.equal(path.dirname(out), state);
    fs.writeFileSync(out, i === 2 ? '' : 'mock');
    child.emit('exit', exit);
    const result = await pending;
    assert.equal(result.ok, i === 0);
    if (result.ok) {
      assert.ok(fs.existsSync(out));
      result.cleanup();
      result.cleanup();
    }
    assert.deepEqual(fs.readdirSync(state).sort(), [path.basename(recent), path.basename(keep)]);
  }
});

test('TARS-010 ledger pruning keeps the most recent 20 and leaves non-ledgers unchanged', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { start, state } = await mockStrips(t);
  for (let i = 1; i <= 22; i++) {
    const f = path.join(state, 'watch-' + i + '.jsonl');
    fs.writeFileSync(f, '{}');
    fs.utimesSync(f, 1000 + i, 1000 + i);
  }
  fs.writeFileSync(path.join(state, '说明.txt'), 'keep');
  assert.ok(start('next', '1280:720:0:0', false).ok);
  assert.equal(fs.readdirSync(state).length, 21);
  assert.equal(fs.existsSync(path.join(state, 'watch-2.jsonl')), false);
  assert.equal(fs.existsSync(path.join(state, 'watch-3.jsonl')), true);
  assert.equal(fs.existsSync(path.join(state, '说明.txt')), true);
});

test('TARS-010 an unavailable cleanup is reported without throwing or exposing a filename', async t => {
  const { api, crops } = await mockStrips(t);
  const pending = api.captureSubtitleStrip({ crop: '100:20:0:0', frameBuffer: Buffer.from('fake'), ffmpegPath: 'mock-ffmpeg' });
  const out = crops[0].args.at(-1);
  fs.writeFileSync(out, 'mock');
  crops[0].emit('exit', 0);
  const cap = await pending;
  const fault = t.mock.method(fs, 'unlinkSync', () => { throw Object.assign(Error('busy'), { code: 'EBUSY' }); });
  cap.cleanup();
  fault.mock.restore();
  assert.equal(api.subtitleRunStatus().cleanupFailures, 1);
  assert.equal(JSON.stringify(api.subtitleRunStatus()).includes(out), false);
  cap.cleanup();
  assert.equal(fs.existsSync(out), false);
});

test('TARS-022 non-zero screen origins stay within the chosen subtitle region', () => {
  const region = { x: 0.1, y: 0.8, w: 0.8, h: 0.2 };
  const crop = subtitleStripCrop('1280:720:1920:250', region);
  assert.equal(crop, '1024:144:2048:826');
  assert.equal(scaleCropForFrame(crop, '1280:720:1920:250'), '1024:144:128:576');
  assert.equal(subtitleStripCrop('1280:720:0:0', region), '1024:144:128:576');
  assert.equal(subtitleStripCrop('1:0:50:20', region), '');
});

test('TARS-022 a late origin probe is used only for the active run and its selected crop', async t => {
  const { start, captures, finishProbe, api } = await mockStrips(t);
  assert.equal(start('old', '640:480:0:0').ok, true);
  const current = start('new', '1280:720:10:20');
  assert.equal(current.ok, true);
  finishProbe();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(captures.length, 1);
  const [w,h,x,y] = current.crop.split(':').map(Number);
  assert.deepEqual(api.subtitleStripStatus().offset, {x,y});
  assert.equal(api.subtitleStripStatus().size, w + 'x' + h);
});

test('TARS-010 a finished crop from the previous run never feeds or reschedules a new OCR worker', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { start, workers, crops, state } = await mockStrips(t);
  assert.ok(start('one', '640:480:0:0', false).ok);
  t.mock.timers.tick(0);
  const first = crops[0];
  fs.writeFileSync(first.args.at(-1), 'fixture');
  assert.ok(start('two', '640:480:0:0', false).ok);
  first.emit('exit', 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workers[1].stdin.readableLength, 0);
  assert.equal(fs.readdirSync(state).some(name => name.endsWith('.jpg')), false);
  t.mock.timers.tick(0);
  assert.equal(crops.length, 2);
  crops[1].emit('exit', 1);
  await new Promise(resolve => setImmediate(resolve));
});
