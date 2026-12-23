import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readLiteConfigSummary, saveLiteConfig } from '../server/routes/onboarding-api.ts';
import { packOfficialPlugins } from '../scripts/pack-plugins.mjs';
import { sha256File } from '../scripts/updater.mjs';

test('Wave 6: onboarding Lite config writer preserves secret and never echoes apiKey', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-w6-lite-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'lite-chat.json');

  const first = saveLiteConfig({
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'demo-llm',
    apiKey: 'secret-token-1234',
    agentName: 'Echo',
    saveSlot: 'main',
  }, file);
  assert.equal(first.configured, true);
  assert.equal(first.hasApiKey, true);
  assert.equal('apiKey' in first, false);

  // Updating model without supplying apiKey preserves the stored secret.
  const second = saveLiteConfig({
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'demo-llm-v2',
    apiKey: '',
  }, file);
  assert.equal(second.model, 'demo-llm-v2');
  assert.equal(second.hasApiKey, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).apiKey, 'secret-token-1234');
  assert.equal('apiKey' in readLiteConfigSummary(file), false);

  assert.throws(() => saveLiteConfig({ baseUrl: 'ftp://bad', model: 'x' }, file), /http/);
});

test('Wave 6: packOfficialPlugins builds standalone plugin ZIPs with valid SHA-256', t => {
  if (!fs.existsSync(path.resolve(import.meta.dirname, '..', '.git'))) {
    t.skip('Unpacked release archive does not contain .git HEAD');
    return;
  }
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-w6-pkgs-'));
  t.after(() => fs.promises.rm(outDir, { recursive: true, force: true }));

  const manifest = packOfficialPlugins({ outDir });
  assert.equal(manifest.schema, 'tars-plugin-packages-v1');
  assert.ok(manifest.count >= 5);
  const market = manifest.packages.find(p => p.id === 'marketplace');
  assert.ok(market, 'expected marketplace plugin package');
  const zipPath = path.join(outDir, market.file);
  assert.equal(fs.existsSync(zipPath), true);
  assert.equal(sha256File(zipPath), market.sha256);
});
