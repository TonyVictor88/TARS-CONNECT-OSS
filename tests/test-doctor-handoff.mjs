import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '交接 未公开-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const save = (f, s) => {
    const file = path.join(root, f);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, s);
  };
  const persona = '私有人设 {{PRIVATE_MARKER}}';
  save('user-data/persona/instructions.md', persona);
  save('qq-bridge/config.json', '{"ownerQQ":"123456789","password":"SECRET"}');
  save('qq-bridge/package.json', '{"dependencies":{"private-SECRET":"1"}}');
  save('package.json', '{"version":"0.2.2"}');
  save('scripts/doctor.mjs', fs.readFileSync(new URL('../scripts/doctor.mjs', import.meta.url)));
  const invoke = (...args) => {
    const cli = spawnSync(process.execPath, [path.join(root, 'scripts/doctor.mjs'), '--handoff', ...args], { encoding: 'utf8' });
    assert.equal(cli.status, 1, cli.stderr);
    assert.doesNotMatch(cli.stdout, /交接 未公开|私有人设|PRIVATE_MARKER|SECRET|123456789|https?:|[\\/]|detail|fix"/);
    const output = JSON.parse(cli.stdout);
    assert.equal(output.schema, 'tars-handoff-v1');
    assert.equal(output.ok, false);
    assert.equal(output.chatVerified, false);
    assert.equal(output.checks.plugin_rules, 'fail');
    assert.equal(output.runtime, 'unverified');
    assert.ok(Number.isFinite(Date.parse(output.checkedAt)));
    assert.equal(fs.readFileSync(path.join(root, 'user-data/persona/instructions.md'), 'utf8'), persona);
    return output;
  };
  return { invoke, save };
}

test('TARS-059 handoff contains only evidence and recognizes a changed package version', t => {
  const { invoke, save } = fixture(t);
  const first = invoke('--json', '--qq');
  assert.equal(first.version, '0.2.2');
  assert.deepEqual(first.scope, ['offline', 'qq']);
  assert.equal(first.checks.config_json, 'ok');
  assert.equal(first.checks.persona, 'fail');
  assert.equal(first.checks.llm_probe, undefined);
  save('package.json', '{"version":"0.2.3"}');
  const second = invoke('--source', '--offline');
  assert.equal(second.version, '0.2.3');
  assert.equal(second.checks.config_json, undefined);
  assert.equal(second.checks.persona, undefined);
  assert.equal(second.checks.bridge_files, 'warn');
});

test('TARS-059 malformed flags, dependency names and free-form package metadata cannot enter handoff', t => {
  const { invoke, save } = fixture(t);
  save('package.json', '{"version":"0.2.3-SECRET"}');
  const output = invoke('--bridge', '--PRIVATE_MARKER');
  assert.equal(output.version, null);
  assert.equal(output.checks.arguments, 'fail');
  assert.deepEqual(output.scope, ['offline', 'bridge']);
  assert.equal(output.checks.bridge_dependencies, 'fail');
});
