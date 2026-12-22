import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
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
  const health = { ok: true, service: 'tars-connect-rewrite', port: 3210, pid: 100, mountedPlugins: 1 };
  assert.equal(check(await probe(health, []), 'plugins_live').status, 'fail');
  const report = await probe(health, [{ id: 'gate', enabled: true, status: 'ok' }]);
  assert.equal(check(report, 'console_live').status, 'ok');
  assert.equal(check(report, 'plugins_live').status, 'ok');
  assert.equal(report.chatVerified, false);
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
