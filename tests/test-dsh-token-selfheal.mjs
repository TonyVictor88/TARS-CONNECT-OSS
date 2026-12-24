import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverDshLaunchToken } from '../qq-bridge/src/dsh-client.js';

test('dsh-token-selfheal: prefers newest mtime even when filename date is 00000000 and picks last token', () => {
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

test('dsh-token-selfheal: env token takes priority when valid', () => {
  const found = discoverDshLaunchToken({ envToken: 'ENV_OVERRIDE_TOKEN_99999999', logDirs: [] });
  assert.equal(found, 'ENV_OVERRIDE_TOKEN_99999999');
});
