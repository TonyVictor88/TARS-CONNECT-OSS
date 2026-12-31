// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_COMPOSITIONS, normalizePluginComposition } from '../server/plugins/loader.ts';
import { buildCompositionHint, deriveComposition, deriveRiskTier, loadRegistry } from '../server/plugins/registry.ts';
import { buildExportedPluginFiles } from '../server/mcp/mcp-client-bridge.ts';
import marketplacePlugin from '../plugins/marketplace/index.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('COMP-1: normalizePluginComposition handles valid arrays, dedupes, warns on invalid, and infers fallback', () => {
  const w1 = [];
  assert.deepEqual(normalizePluginComposition(['native', 'mcp-stdio', 'native'], [{ method: 'GET', path: '/api/x', readOnly: true }], w1), ['native', 'mcp-stdio']);
  assert.equal(w1.length, 0);

  const w2 = [];
  assert.deepEqual(normalizePluginComposition(['bogus', 'proxy'], [{ method: 'GET', path: '/api/x', readOnly: true }], w2), ['proxy']);
  assert.ok(w2.length === 1);

  assert.deepEqual(normalizePluginComposition(undefined, [], []), ['ui-only']);
  assert.deepEqual(normalizePluginComposition(undefined, [{ method: 'GET', path: '/api/x', readOnly: true }], []), ['native']);
});

test('COMP-2: all OSS plugin manifests and registry entries declare valid composition tags', () => {
  const allowed = new Set(PLUGIN_COMPOSITIONS);
  const pluginsDir = path.join(ROOT, 'plugins');
  const dirs = fs.readdirSync(pluginsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'))
    .map((d) => d.name);
  assert.ok(dirs.length >= 25);

  for (const id of dirs) {
    const manifestPath = path.join(pluginsDir, id, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.ok(Array.isArray(manifest.composition) && manifest.composition.length > 0, `${id} missing composition`);
    for (const tag of manifest.composition) {
      assert.ok(allowed.has(tag), `${id} invalid composition tag: ${tag}`);
    }
  }

  const reg = loadRegistry();
  const ids = new Set(reg.plugins.map((e) => e.id));
  assert.ok(ids.has('mcp-bridge'), 'registry should include mcp-bridge');
  assert.ok(ids.has('satellite'), 'registry should include satellite');
  for (const entry of reg.plugins) {
    assert.ok(Array.isArray(entry.composition) && entry.composition.length > 0, `registry ${entry.id} missing composition`);
    for (const tag of entry.composition) {
      assert.ok(allowed.has(tag), `registry ${entry.id} invalid composition tag: ${tag}`);
    }
  }
});

test('COMP-3: deriveRiskTier bumps cli/sidecar, buildCompositionHint describes runtime, and MCP export tags transport', () => {
  assert.equal(deriveRiskTier([], ['native']), 'low');
  assert.equal(deriveRiskTier([], ['cli']), 'medium');
  assert.equal(deriveRiskTier([], ['sidecar']), 'medium');
  assert.equal(deriveRiskTier(['privacy:screen-read'], ['native']), 'high');
  assert.deepEqual(deriveComposition({ permissions: ['subprocess:cli-sandbox'] }), ['cli']);
  assert.match(buildCompositionHint(['sidecar'], { gpuVramMb: 4096 }), /4GB/);
  assert.match(buildCompositionHint(['mcp-stdio']), /MCP/);

  const stdioExp = buildExportedPluginFiles({
    id: 'notes', name: 'Notes', transport: 'stdio', command: 'node', args: ['a.mjs'], enabled: true, readOnlyOnly: true,
  });
  const httpExp = buildExportedPluginFiles({
    id: 'remote', name: 'Remote', transport: 'http', url: 'https://example.com/mcp', enabled: true, readOnlyOnly: true,
  });
  assert.deepEqual(JSON.parse(stdioExp.manifestJson).composition, ['mcp-stdio']);
  assert.deepEqual(JSON.parse(httpExp.manifestJson).composition, ['mcp-http']);
});

test('COMP-4: /api/marketplace/index returns composition, hints, byComposition stats, and supports ?composition=mcp', async () => {
  let handler = null;
  let lastPayload = null;
  marketplacePlugin.register({
    addRoute(method, routePath, fn) {
      if (method === 'GET' && routePath === '/api/marketplace/index') handler = fn;
    },
    json(_res, _status, body) { lastPayload = body; },
  });
  assert.ok(handler);

  await handler({}, {}, new URLSearchParams('category=all&q='));
  assert.equal(lastPayload.ok, true);
  assert.ok(lastPayload.stats.byComposition);
  assert.ok(lastPayload.stats.byComposition.mcp >= 2);
  assert.ok(lastPayload.stats.byComposition.proxy >= 5);
  assert.ok(lastPayload.items.every((it) => Array.isArray(it.composition) && it.composition.length > 0));
  assert.ok(lastPayload.items.every((it) => typeof it.compositionHint === 'string' && it.compositionHint.length > 0));

  await handler({}, {}, new URLSearchParams('category=all&composition=mcp&q='));
  const mcpIds = new Set(lastPayload.items.map((it) => it.id));
  assert.ok(mcpIds.has('mcp-bridge'));
  assert.ok(mcpIds.has('see'));
  assert.ok(!mcpIds.has('archive'));

  const marketUi = fs.readFileSync(path.join(ROOT, 'plugins', 'marketplace', 'ui.js'), 'utf8');
  assert.match(marketUi, /'mcp-bridge':\s*'#mcp-bridge'/);
  assert.match(marketUi, /entity:\s*'#entity'/);
  assert.match(marketUi, /knowledge:\s*'#knowledge'/);
  assert.match(marketUi, /dataset\.compositionFilter/);
});
