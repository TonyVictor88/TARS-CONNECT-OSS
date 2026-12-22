import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isProtectedRelPath,
  loadUpdatePolicy,
  applyExtractedDir,
  UPDATE_POLICY_PATH,
} from '../scripts/updater.mjs';

function makeWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-upd-policy-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const targetDir = path.join(root, 'target');
  const extractedDir = path.join(root, 'extracted');
  fs.mkdirSync(path.join(targetDir, 'user-data'), { recursive: true });
  fs.mkdirSync(extractedDir, { recursive: true });
  const put = (base, rel, content) => {
    const file = path.join(base, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  };
  return { targetDir, extractedDir, put };
}

test('update-policy: newly added protected paths stay untouched', () => {
  for (const p of [
    'launcher-config.json',
    'qq-bridge/runtime-hints.json',
    'plugins/custom/my-plugin/index.ts',
    'user-data/plugins/local/ui.js',
  ]) {
    assert.equal(isProtectedRelPath(p), true, `${p} should be protected`);
  }
});

test('update-policy: skipComponents prevents resurrecting removed QQ pipeline and skips config migration', t => {
  const { targetDir, extractedDir, put } = makeWorkspace(t);
  put(targetDir, UPDATE_POLICY_PATH, JSON.stringify({
    skipComponents: ['qq-bridge/', 'plugins/bridge', 'plugins/snowluma'],
    preservePaths: ['plugins/local-brain/index.ts'],
  }));
  put(targetDir, 'server/index.ts', 'old-core');
  put(targetDir, 'plugins/local-brain/index.ts', 'custom-brain');
  put(targetDir, 'qq-bridge/config.json', '{"keep":true}');

  put(extractedDir, 'server/index.ts', 'new-core');
  put(extractedDir, 'qq-bridge/src/bridge.js', 'qq-code');
  put(extractedDir, 'qq-bridge/config.example.json', '{"keep":false,"added":1}');
  put(extractedDir, 'plugins/bridge/index.ts', 'bridge-plugin');
  put(extractedDir, 'plugins/snowluma/index.ts', 'snowluma-plugin');
  put(extractedDir, 'plugins/local-brain/index.ts', 'upstream-brain');
  put(extractedDir, 'launcher-config.json', '{"overwritten":true}');
  put(extractedDir, 'plugins/custom/foo/index.ts', 'should-skip');

  const res = applyExtractedDir({ extractedDir, targetDir });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.migrateConfig, false);
  assert.deepEqual(res.replaced, ['server/index.ts']);
  assert.deepEqual(res.created, []);
  assert.deepEqual(res.skippedProtected.sort(), ['launcher-config.json', 'plugins/custom/foo/index.ts']);
  assert.deepEqual(res.skippedPolicy.sort(), [
    'plugins/bridge/index.ts',
    'plugins/local-brain/index.ts',
    'plugins/snowluma/index.ts',
    'qq-bridge/config.example.json',
    'qq-bridge/src/bridge.js',
  ]);

  assert.equal(fs.readFileSync(path.join(targetDir, 'server/index.ts'), 'utf8'), 'new-core');
  assert.equal(fs.readFileSync(path.join(targetDir, 'plugins/local-brain/index.ts'), 'utf8'), 'custom-brain');
  assert.equal(fs.readFileSync(path.join(targetDir, 'qq-bridge/config.json'), 'utf8'), '{"keep":true}');
  assert.equal(fs.existsSync(path.join(targetDir, 'qq-bridge/src/bridge.js')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'plugins/bridge/index.ts')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'plugins/snowluma/index.ts')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'launcher-config.json')), false);
});

test('update-policy: rejects path traversal, absolute paths, backslashes and malformed policy before writing', t => {
  const { targetDir, extractedDir, put } = makeWorkspace(t);
  put(targetDir, 'server/index.ts', 'safe');
  put(extractedDir, 'server/index.ts', 'new');

  for (const bad of [
    { skipComponents: ['../outside'] },
    { preservePaths: ['/abs/path'] },
    { skipComponents: ['C:/win'] },
    { skipComponents: ['qq-bridge\\src'] },
    { preservePaths: 'not-an-array' },
  ]) {
    put(targetDir, UPDATE_POLICY_PATH, JSON.stringify(bad));
    assert.throws(() => loadUpdatePolicy(targetDir));
    const res = applyExtractedDir({ extractedDir, targetDir });
    assert.equal(res.ok, false);
    assert.equal(fs.readFileSync(path.join(targetDir, 'server/index.ts'), 'utf8'), 'safe');
  }
});
