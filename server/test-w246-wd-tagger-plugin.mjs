import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin, { hammingHex64 } from '../plugins/wd-tagger/index.ts';

test('W246-A: hammingHex64 感知哈希距离计算准确', () => {
  assert.equal(hammingHex64('0000000000000000', '0000000000000000'), 0);
  assert.equal(hammingHex64('0000000000000000', '000000000000000f'), 4);
  assert.equal(hammingHex64('bad', '0000000000000000'), 64);
});

test('W246-A: wd-tagger 插件注册 6 条路由、读写配置与未下载时安全返回 not_ready', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-wd-tagger-'));
  const routes = new Map();
  const mockCtx = {
    root: tmpRoot,
    addRoute(method, routePath, handler) {
      routes.set(`${method} ${routePath}`, handler);
    },
    json(res, status, payload) {
      res.statusCode = status;
      res.payload = payload;
    },
  };

  try {
    plugin.register(mockCtx);
    assert.ok(routes.has('GET /api/wd-tagger/status'));
    assert.ok(routes.has('POST /api/wd-tagger/config'));
    assert.ok(routes.has('POST /api/wd-tagger/download'));
    assert.ok(routes.has('POST /api/wd-tagger/download/cancel'));
    assert.ok(routes.has('POST /api/wd-tagger/unload'));
    assert.ok(routes.has('POST /api/wd-tagger/tag'));

    // 1. status should show ready=false cleanly
    const res1 = { statusCode: 0, payload: null };
    await routes.get('GET /api/wd-tagger/status')({}, res1);
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.payload.ok, true);
    assert.equal(res1.payload.ready, false);
    assert.equal(res1.payload.config.device, 'cpu');

    // 2. config update should clamp thresholds and persist
    const res2 = { statusCode: 0, payload: null };
    await routes.get('POST /api/wd-tagger/config')({
      body: { characterThreshold: 0.72, device: 'auto', idleUnloadMinutes: 15 },
    }, res2);
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.payload.config.characterThreshold, 0.72);
    assert.equal(res2.payload.config.device, 'auto');
    assert.equal(res2.payload.config.idleUnloadMinutes, 15);

    // 3. tag without model downloaded returns not_ready (non-blocking)
    const res3 = { statusCode: 0, payload: null };
    await routes.get('POST /api/wd-tagger/tag')({
      body: { imageBase64: Buffer.from('fake').toString('base64') },
    }, res3);
    assert.equal(res3.statusCode, 200);
    assert.equal(res3.payload.ok, false);
    assert.equal(res3.payload.status, 'not_ready');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
