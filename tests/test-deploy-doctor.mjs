import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { runDoctor } from '../scripts/doctor.mjs';
import { cmdStatus } from '../server/cli.ts';

const sample = JSON.parse(fs.readFileSync(new URL('../qq-bridge/config.example.json', import.meta.url)));
const check = (r, id) => r.checks.find(c => c.id === id);
function fixture(t, config = sample) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '中文 项目-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'qq-bridge'));
  fs.mkdirSync(path.join(root, 'user-data/persona'), { recursive: true });
  fs.writeFileSync(path.join(root, 'user-data/persona/instructions.md'), '合成人设'.repeat(40));
  fs.writeFileSync(path.join(root, 'qq-bridge/config.json'), JSON.stringify(config));
  return root;
}

test('TARS-008 JSON CLI runs from a non-ASCII directory with spaces and an unrelated cwd', t => {
  const dir = fixture(t);
  fs.mkdirSync(path.join(dir, 'scripts'));
  const file = path.join(dir, 'scripts/doctor.mjs');
  fs.copyFileSync(new URL('../scripts/doctor.mjs', import.meta.url), file);
  const result = spawnSync(process.execPath, [file, '--json', '--offline'], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).ok, false);
  const invalid = spawnSync(process.execPath, [file, '--json', '--offline', '--brigde'], { encoding: 'utf8' });
  assert.equal(check(JSON.parse(invalid.stdout), 'arguments').status, 'fail');
  const block = path.join(dir, 'fake-probe.mjs');
  const marker = path.join(dir, 'unexpected-probe');
  fs.writeFileSync(block, "import fs from 'node:fs';globalThis.fetch=async()=>{fs.writeFileSync(" +
    JSON.stringify(marker) + ", 'probed');return Response.json({ok:true})}");
  for (const invalidArgs of [['--offlien'], ['--live', '--port', '3210', '--port', '3211']]) {
    const bad = spawnSync(process.execPath, ['--import', pathToFileURL(block).href, file, '--json', ...invalidArgs],
      { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.equal(check(JSON.parse(bad.stdout), 'arguments').status, 'fail');
    assert.equal(fs.existsSync(marker), false);
  }
});

test('TARS-001/002/007/048 filled config and persona cannot substitute for missing runtime files', async t => {
  const root = fixture(t);
  const r = await runDoctor({ root, bridge: true, android: true, offline: true });
  assert.equal(r.ok, false);
  for (const [id, fragment] of [
    ['console_files', 'server/index.ts'], ['plugin_rules', 'plugin-rules.json'],
    ['bridge_files', 'patch-snowluma-sdk.mjs'], ['bridge_files', 'document-store.mjs'],
    ['android_files', 'SPEC.md'],
  ]) {
    assert.equal(check(r, id).status, 'fail');
    assert.ok(check(r, id).detail.includes(fragment));
  }
  assert.equal(r.runtime, 'unverified');
  assert.equal(check(r, 'safety_defaults').status, 'ok');
  const consoleOnly = await runDoctor({ root, offline: true });
  assert.equal(check(consoleOnly, 'bridge_files').status, 'warn');
  assert.equal(check(consoleOnly, 'android_files').status, 'warn');
});

test('TARS-004/005/006 field mapping, runtime persona and chat status do not reveal user values', async t => {
  const cfg = structuredClone(sample);
  cfg.bot.ownerQQ = '1888899999';
  cfg.dsh.url = 'http://127.0.0.1:9998/private-value';
  const root = fixture(t, cfg);
  const report = await runDoctor({ root, bridge: true, offline: true });
  const fields = check(report, 'bridge_fields');
  assert.equal(fields.status, 'fail');
  for (const name of ['ownerQQ', 'dsh.baseUrl', 'snowluma', 'allow']) assert.ok(fields.detail.includes(name));
  assert.equal(check(report, 'persona_runtime').status, 'warn');
  assert.equal(check(report, 'chat_path').status, 'warn');
  assert.doesNotMatch(JSON.stringify(report), /1888899999|private-value|合成人设/);
});

test('TARS-007 missing, bypassed or malformed permission switches never pass as safe', async t => {
  for (const actionGate of [{}, { ...sample.socialV2.actionGate, enabled: false },
    { ...sample.socialV2.actionGate, allowDesktop: 'false' }, undefined]) {
    const root = fixture(t, { socialV2: { actionGate } });
    const report = await runDoctor({ root, offline: true });
    assert.equal(check(report, 'safety_defaults').status, 'fail');
  }
  const cfg = structuredClone(sample);
  cfg.socialV2.actionGate.allowVoice = true;
  const report = await runDoctor({ root: fixture(t, cfg), offline: true });
  assert.equal(check(report, 'safety_defaults').status, 'warn');
});

test('TARS-007 live checks distinguish wrong identity and missing mounted plugins', async t => {
  const root = fixture(t);
  const probe = async (health, items) => runDoctor({ root, live: true, fetchImpl: async url => {
    return Response.json(url.endsWith('/api/plugins') ? { ok: true, items } : health);
  } });
  assert.equal(check(await probe({ ok: true, service: 'other' }, []), 'console_live').status, 'fail');
  const health = { ok: true, service: 'tars-connect-rewrite', port: 3210, pid: 100, mountedPlugins: 1,
    version: '0.2.2', instanceId: 'synthetic-instance' };
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: health.version }));
  const items = [{ id: 'gate', enabled: true, status: 'ok' }];
  assert.equal(check(await probe(health, items), 'console_live').status, 'fail');
  fs.mkdirSync(path.join(root, 'runtime/state'), { recursive: true });
  fs.writeFileSync(path.join(root, 'runtime/state/console-3210.json'), JSON.stringify({
    port: health.port, pid: health.pid, instanceId: health.instanceId,
  }));
  for (const change of [{ pid: 101 }, { instanceId: 'other' }, { version: '0.2.1' }, { git: { needsRestart: true } }]) {
    const stale = await probe({ ...health, ...change }, items);
    assert.equal(check(stale, 'console_live').status, 'fail');
    assert.equal(stale.runtime, 'blocked');
    assert.doesNotMatch(JSON.stringify(stale), /synthetic-instance/);
  }
  for (const status of ['conflict', 'blocked', 'broken']) {
    const degraded = await probe(health, [...items, { id: 'chat', enabled: true, status }]);
    assert.equal(check(degraded, 'plugins_live').status, 'fail');
    assert.equal(degraded.runtime, 'blocked');
  }
  const off = await probe(health, [...items, { id: 'chat', enabled: false, status: 'disabled' }]);
  assert.equal(check(off, 'plugins_live').status, 'ok');
  assert.equal(check(await probe(health, []), 'plugins_live').status, 'fail');
  const report = await probe(health, [{ id: 'gate', enabled: true, status: 'ok' }]);
  assert.equal(check(report, 'console_live').status, 'ok');
  assert.equal(check(report, 'plugins_live').status, 'ok');
  assert.equal(report.chatVerified, false);
});

test('TARS-007 a console response cannot stand in for the bridge health protocol', async t => {
  for (const consolePort of [3210, 3100]) {
    const root = fixture(t, { ...sample, consolePort });
    const report = await runDoctor({ root, live: true, bridge: true, fetchImpl: async () =>
      Response.json({ ok: true, service: 'tars-connect-rewrite' }) });
    assert.equal(check(report, 'bridge_live').status, 'fail');
  }
  const report = await runDoctor({ root: fixture(t), live: true, bridge: true, fetchImpl: async () =>
    Response.json({ ok: true }) });
  assert.equal(check(report, 'bridge_live').status, 'ok');
  assert.equal(report.chatVerified, false);
});

test('TARS-007 prevent ambiguous checks and flag required persona failures consistently', async t => {
  const root = fixture(t);
  const mixed = await runDoctor({ root, init: true, source: true, offline: true });
  assert.equal(check(mixed, 'options')?.status, 'fail');
  fs.writeFileSync(path.join(root, 'user-data/persona/instructions.md'), '{{PRIVATE_PERSONA}}');
  const pending = await runDoctor({ root, offline: true });
  assert.equal(check(pending, 'persona').status, 'fail');
  assert.equal(check(pending, 'persona').required, true);
});

test('TARS-007 CLI reports 404 as reachable only, and probes bridge /api/health', async () => {
  const r = await cmdStatus({ fetchImpl: async () => Response.json({ ok: false }, { status: 404 }) });
  const b = r.data.services.find(s => s.name === 'qq-bridge');
  assert.equal(new URL(b.url).pathname, '/api/health');
  assert.equal(b.reachable, true);
  assert.equal(b.online, false);
  assert.equal(r.ok, false);
  for (const reply of [{ ok: false }, { ok: true }]) {
    const result = await cmdStatus({ fetchImpl: async () => Response.json(reply) });
    assert.equal(result.data.services[0].online, reply.ok);
  }
});
