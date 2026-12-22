import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkLatestRelease, readCurrentVersion } from '../scripts/updater.mjs';

const read = f => fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('TARS-009 assistant uses target version and receives no false update', async t => {
  const doc = read('AGENT-SETUP.md');
  assert.doesNotMatch(doc, /--current\s+v?\d/);
  assert.match(doc, /updater\.mjs check .*--target \./);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-version-'));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"version":"0.9.2"}');
  const result = await checkLatestRelease({
    repo: 'a/b', currentVersion: readCurrentVersion(tmp),
    fetchImpl: async () => Response.json({ tag_name: 'v0.9.2', assets: [] }),
  });
  assert.equal(result.hasUpdate, false);
});

test('TARS-013 CI runs existing checks and blocks incomplete source and release artifacts', () => {
  const workflow = read('.github/workflows/oss-ci.yml');
  assert.doesNotMatch(workflow, /doctor\.mjs.*\|\|\s*true/);
  assert.match(workflow, /pack-release\.mjs/);
  assert.match(workflow, /doctor\.mjs.*--source.*--bridge/);
  assert.match(workflow, /Expand-Archive/);
  const files = [...workflow.matchAll(/(?:server|tests)\/test-[a-z0-9-]+\.mjs/g)].map(m => m[0]);
  assert.ok(files.includes('server/test-image-ocr-worker.mjs'));
  for (const file of files) assert.ok(read(file).length > 0);
  const suite = fs.readdirSync(import.meta.dirname).filter(name => /^test-(?!w\d+)[a-z0-9-]+\.mjs$/.test(name));
  for (const name of suite) assert.ok(files.includes('tests/' + name), 'CI omitted ' + name);
  assert.equal(new Set(files).size, files.length);
  for (const required of ['plugins/see/lumine-controller.test.ts', 'qq-bridge/src/core/session-router.test.mjs',
    'plugins/see/sidecar/test_sidecar_safety.py']) {
    assert.ok(workflow.includes(required) && read(required).length > 0, required);
  }
});

test('assistant distinguishes source, local settings and actual service readiness', () => {
  const doc = read('AGENT-SETUP.md');
  for (const key of ['--source', '--live', 'chatVerified', 'dsh.baseUrl', 'snowluma', 'allow.private',
    'plugin-rules.json', 'document-store.mjs', 'patch-snowluma-sdk.mjs', 'vivian/persona/instructions.md']) {
    assert.ok(doc.includes(key), key);
  }
});

test('assistant and linked guides explain gate defaults, persona verification and isolated checks', () => {
  const setup = read('AGENT-SETUP.md');
  const desktop = read('docs/desktop-control-and-lumine2-index.md');
  const role = read('docs/persona-conversion-guide.md');
  const gate = JSON.parse(read('qq-bridge/config.example.json')).socialV2.actionGate;
  for (const key of ['allowDesktop', 'allowPhone', 'allowVoice', 'allowExternalFile']) {
    assert.equal(gate[key], false);
    assert.ok(read('README.md').includes('actionGate.' + key + ' = false'));
  }
  assert.doesNotMatch(desktop, /allowDesktop[^\n]*默认放行/);
  assert.ok(desktop.includes('allowDesktop') && desktop.includes('显式') && desktop.includes('截图'));
  assert.match(role, /doctor\.mjs --json --offline/);
  assert.match(role, /运行人设未验证/);
  for (const file of ['tests/test-direct-chat-schedule.mjs', 'tests/test-message-delivery.mjs', 'tests/test-turn-routing.mjs']) {
    assert.ok(setup.includes(file) && read(file).length > 0 && read('.github/workflows/oss-ci.yml').includes(file));
  }
});
