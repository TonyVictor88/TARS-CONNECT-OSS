import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SRC_PATH = new URL('../qq-bridge/src/dsh-client.js', import.meta.url);

function loadDiscoverFn() {
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  const start = src.indexOf('export function discoverDshLaunchToken(');
  const end = src.indexOf('\n// ── 浏览器会话 Cookie 铸造', start);
  assert.ok(start > 0 && end > start, 'discoverDshLaunchToken source block not found');
  const fnBody = src.slice(start, end)
    .replace(/^export /, '')
    .replaceAll('import.meta.url', 'MODULE_URL');
  const factory = new Function(
    'fs',
    'path',
    'fileURLToPath',
    'MODULE_URL',
    'resolveDshHome',
    `${fnBody}\nreturn discoverDshLaunchToken;`,
  );
  return factory(fs, path, () => SRC_PATH.pathname, SRC_PATH.href, () => path.join(os.tmpdir(), 'unused-dsh-home'));
}

test('dsh-token-selfheal: prefers newest mtime even when filename date is 00000000 and picks last token', () => {
  const discoverDshLaunchToken = loadDiscoverFn();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-dsh-tok-'));
  try {
    const oldLog = path.join(dir, 'vivian-web-20261224-213934.log');
    const newLog = path.join(dir, 'vivian-web-00000000-224419.log');
    fs.writeFileSync(oldLog, 'dsh web: http://127.0.0.1:3220/?token=OLD_TOKEN_1111111111111111\n', 'utf8');
    fs.writeFileSync(
      newLog,
      'dsh web: http://127.0.0.1:3220/?token=STALE_TOKEN_222222222222222\n'
      + 'dsh web: http://127.0.0.1:3220/?token=FRESH_TOKEN_333333333333333\n',
      'utf8',
    );
    const now = Date.now() / 1000;
    fs.utimesSync(oldLog, now - 60, now - 60);
    fs.utimesSync(newLog, now, now);

    const found = discoverDshLaunchToken({ envToken: '', logDirs: [dir] });
    assert.equal(found, 'FRESH_TOKEN_333333333333333');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dsh-token-selfheal: env token priority and sibling vivian/logs auto-scan present in source', () => {
  const discoverDshLaunchToken = loadDiscoverFn();
  const found = discoverDshLaunchToken({ envToken: 'ENV_OVERRIDE_TOKEN_99999999', logDirs: [] });
  assert.equal(found, 'ENV_OVERRIDE_TOKEN_99999999');
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  assert.match(src, /'vivian', 'logs'/);
  const brSrc = fs.readFileSync(new URL('../qq-bridge/src/bridge.js', import.meta.url), 'utf8');
  assert.match(brSrc, /api\.invalidateAuth\(\)/);
});
