import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runDoctor } from '../scripts/doctor.mjs';
import { handlePluginVerify } from '../server/routes/plugins.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

test('V030-01: built-in server/plugins/plugin-rules.json matches tools/verify/plugin-rules.json', () => {
  const builtinPath = path.join(ROOT, 'server/plugins/plugin-rules.json');
  const legacyPath = path.join(ROOT, 'tools/verify/plugin-rules.json');
  assert.equal(fs.existsSync(builtinPath), true);
  const builtin = JSON.parse(fs.readFileSync(builtinPath, 'utf8'));
  if (fs.existsSync(legacyPath)) {
    const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
    assert.deepEqual(builtin, legacy);
  }
  assert.ok(Array.isArray(builtin.coreActionPaths) && builtin.coreActionPaths.length > 0);
  assert.ok(Array.isArray(builtin.coreSegments) && builtin.coreSegments.length > 0);
});

test('V030-01: loader and doctor work when tools/verify/plugin-rules.json is absent', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-rules-fallback-'));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  // Copy minimal server/plugins + server/data/local/paths.ts + package.json into temp root without tools/
  fs.mkdirSync(path.join(tmp, 'server/plugins'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'server/data/local'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(tmp, 'package.json'));
  fs.copyFileSync(path.join(ROOT, 'server/config.ts'), path.join(tmp, 'server/config.ts'));
  fs.copyFileSync(path.join(ROOT, 'server/data/local/paths.ts'), path.join(tmp, 'server/data/local/paths.ts'));
  fs.copyFileSync(path.join(ROOT, 'server/data/local/runtime-paths.ts'), path.join(tmp, 'server/data/local/runtime-paths.ts'));
  fs.copyFileSync(path.join(ROOT, 'server/plugins/loader.ts'), path.join(tmp, 'server/plugins/loader.ts'));
  fs.copyFileSync(path.join(ROOT, 'server/plugins/plugin-rules.json'), path.join(tmp, 'server/plugins/plugin-rules.json'));
  fs.mkdirSync(path.join(tmp, 'plugins'), { recursive: true });

  const out = execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    "import { loadPlugins } from './server/plugins/loader.ts'; console.log(JSON.stringify(loadPlugins().summary));",
  ], { cwd: tmp, encoding: 'utf8' });
  assert.equal(JSON.parse(out).broken, 0);

  const report = await runDoctor({ root: tmp, offline: true });
  const ruleCheck = report.checks.find(c => c.id === 'plugin_rules');
  assert.equal(ruleCheck.status, 'ok');
  assert.match(ruleCheck.detail, /server\/plugins\/plugin-rules\.json/);
});

test('V030-01: corrupt tools/verify/plugin-rules.json still fails closed', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-rules-corrupt-'));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'server/plugins'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'server/data/local'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'tools/verify'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'server/config.ts'), path.join(tmp, 'server/config.ts'));
  fs.copyFileSync(path.join(ROOT, 'server/data/local/paths.ts'), path.join(tmp, 'server/data/local/paths.ts'));
  fs.copyFileSync(path.join(ROOT, 'server/data/local/runtime-paths.ts'), path.join(tmp, 'server/data/local/runtime-paths.ts'));
  fs.copyFileSync(path.join(ROOT, 'server/plugins/loader.ts'), path.join(tmp, 'server/plugins/loader.ts'));
  fs.copyFileSync(path.join(ROOT, 'server/plugins/plugin-rules.json'), path.join(tmp, 'server/plugins/plugin-rules.json'));
  fs.writeFileSync(path.join(tmp, 'tools/verify/plugin-rules.json'), '{broken', 'utf8');

  assert.throws(() => {
    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      "import './server/plugins/loader.ts';",
    ], { cwd: tmp, stdio: 'pipe' });
  }, err => /plugin-rules\.json/.test(String(err.stderr || err.message)));
});

test('V030-04: handlePluginVerify exposes explicit verify mode', async () => {
  const res = await handlePluginVerify();
  assert.ok(res.mode === 'core' || res.mode === 'runtime-fallback');
  const hasCore = fs.existsSync(path.join(ROOT, 'tools/verify/plugin-check-core.mjs'));
  assert.equal(res.mode, hasCore ? 'core' : 'runtime-fallback');
  if (res.mode === 'runtime-fallback') {
    assert.equal(res.counts, null);
    assert.ok(res.runtimeError);
  }
});
