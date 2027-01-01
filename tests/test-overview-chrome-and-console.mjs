import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

async function importRel(rel) {
  return import(pathToFileURL(path.join(ROOT, rel)).href);
}

test('plugin-chrome: shouldMountPluginChrome & safeHttpsUrl & model derivation', async () => {
  const { __pure } = await importRel('plugins/_shared/plugin-chrome.js');
  assert.equal(__pure.shouldMountPluginChrome('overview'), false);
  assert.equal(__pure.shouldMountPluginChrome('plugins'), false);
  assert.equal(__pure.shouldMountPluginChrome('marketplace'), false);
  assert.equal(__pure.shouldMountPluginChrome('contract'), false);
  assert.equal(__pure.shouldMountPluginChrome('console'), false);
  assert.equal(__pure.shouldMountPluginChrome('entity'), true);
  assert.equal(__pure.shouldMountPluginChrome('tts'), true);
  assert.equal(__pure.shouldMountPluginChrome('low-power'), true);

  assert.equal(__pure.safeHttpsUrl('https://github.com/example/repo'), 'https://github.com/example/repo');
  assert.equal(__pure.safeHttpsUrl('http://insecure.example.com'), null);
  assert.equal(__pure.safeHttpsUrl('javascript:alert(1)'), null);

  // 1) Protected core plugin without managed service -> no fake start/stop buttons
  const entityModel = __pure.describePluginChromeModel({
    id: 'entity',
    name: '实体',
    version: '0.4.11',
    protected: true,
    enabled: true,
    updatePolicy: 'manual',
  }, null);
  assert.equal(entityModel.isProtected, true);
  assert.equal(entityModel.canDisable, false);
  assert.equal(entityModel.service, null);
  assert.equal(entityModel.canCheckZipUpdate, false);

  // 2) Managed service + upstream repo + verified_zip
  const ttsModel = __pure.describePluginChromeModel({
    id: 'tts',
    name: '语音合成',
    version: '1.2.0',
    protected: false,
    enabled: true,
    updatePolicy: 'verified_zip',
    upstream: {
      name: 'Breeze TTS 2',
      repo: 'https://github.com/MediaTek-Research/Breeze-TTS-2',
      license: 'Apache-2.0',
    },
  }, {
    id: 'tts',
    managed: true,
    mode: 'ondemand',
    up: true,
    port: 9881,
    ownerPlugin: 'tts',
    tokenFamily: 'tts',
    route: '/api/tts/service',
  });
  assert.ok(ttsModel.service);
  assert.equal(ttsModel.service.up, true);
  assert.equal(ttsModel.canCheckZipUpdate, true);
  assert.equal(ttsModel.canDisable, true);
  assert.equal(ttsModel.upstream.repoUrl, 'https://github.com/MediaTek-Research/Breeze-TTS-2');
  assert.equal(ttsModel.upstream.name, 'Breeze TTS 2');
});

test('overview: deriveOverviewHero & resolveOption3Topology cover Full and Core/Lite modes', async () => {
  const { __pure } = await importRel('plugins/overview/ui.js');
  assert.equal(typeof __pure.deriveOverviewHero, 'function');
  assert.equal(typeof __pure.resolveOption3Topology, 'function');

  // Full mode with missing bridge -> degraded + CTA to heal bridge
  const fullServices = [
    { id: 'tars', label: 'TARS 面板', state: 'ok', mode: 'resident', host: '127.0.0.1', port: 3210, latencyMs: 3 },
    { id: 'snowluma', label: 'SnowLuma', state: 'ok', mode: 'resident', host: '127.0.0.1', port: 3000, latencyMs: 5 },
    { id: 'bridge', label: 'QQ 桥', state: 'down', mode: 'resident', host: '127.0.0.1', port: 3100 },
    { id: 'dsh-web', label: 'DSH', state: 'ok', mode: 'resident', host: '127.0.0.1', port: 3220, latencyMs: 14 },
    { id: 'tts', label: '语音合成', state: 'down', mode: 'ondemand', host: '127.0.0.1', port: 9881 },
  ];

  const heroDeg = __pure.deriveOverviewHero({
    services: fullServices,
    summary: { ok: 3, degraded: 0, down: 2, total: 5 },
    plSum: { enabled: 12, total: 24 },
    brains: { activeBrainId: 'dsh-superagent', brains: [{ id: 'dsh-superagent', label: 'DSH SuperAgent' }] },
    entity: { ok: true, active: { slotId: 'slot-aria' } },
    inboxPending: 2,
  });
  assert.equal(heroDeg.mode, 'full');
  assert.equal(heroDeg.verdictState, 'degraded');
  assert.equal(heroDeg.primaryAction.kind, 'heal');
  assert.equal(heroDeg.primaryAction.serviceId, 'bridge');
  assert.equal(heroDeg.pendingCount, 2);
  assert.equal(heroDeg.activeSlot, 'slot-aria');
  assert.equal(heroDeg.pluginRatio, '12 / 24');

  const fullTopo = __pure.resolveOption3Topology(fullServices, { ok: true, transport: 'entity-hub' }, null);
  assert.equal(fullTopo.mode, 'full');
  assert.equal(fullTopo.nodes.length, 5);
  assert.ok(fullTopo.nodes.some((n) => n.key === 'entity-hub'));
  assert.ok(fullTopo.nodes.some((n) => n.key === 'qq-bridge' && n.state === 'down'));
  assert.ok(fullTopo.edges.some((e) => e.from === 'snowluma' && e.to === 'qq-bridge' && e.state === 'down'));

  // Lite / Core mode (no bridge/snowluma service)
  const liteServices = [
    { id: 'tars', label: 'TARS 面板', state: 'ok', mode: 'resident', host: '127.0.0.1', port: 3210, latencyMs: 2 },
  ];
  const liteBrains = { activeBrainId: 'openai-compat', brains: [{ id: 'openai-compat', label: 'OpenAI 兼容直连' }] };

  const heroLite = __pure.deriveOverviewHero({
    services: liteServices,
    summary: { ok: 1, degraded: 0, down: 0, total: 1 },
    plSum: { enabled: 8, total: 12 },
    brains: liteBrains,
    entity: { ok: true, active: { slotId: 'default' } },
    inboxPending: 0,
    chatState: { mode: 'lite', liteConfigured: true, brainAvailable: true, activeBrainId: 'openai-compat' },
  });
  assert.equal(heroLite.mode, 'lite');
  assert.equal(heroLite.verdictState, 'ok');
  assert.equal(heroLite.primaryAction.kind, 'nav');
  assert.equal(heroLite.primaryAction.hash, '#chat');

  const liteTopo = __pure.resolveOption3Topology(liteServices, { ok: true, transport: 'entity-hub' }, liteBrains);
  assert.equal(liteTopo.mode, 'lite');
  assert.equal(liteTopo.nodes.length, 3);
  assert.ok(liteTopo.nodes.some((n) => n.key === 'entity-hub'));
  assert.ok(liteTopo.nodes.some((n) => n.key === 'brain-reg'));
});

test('console: discoverLogSources dynamically detects chain & plugin logs and builds filters', async () => {
  const consoleBackend = await importRel('plugins/console/index.ts');
  const consoleUi = await importRel('plugins/console/ui.js');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-console-dyn-'));
  try {
    fs.mkdirSync(path.join(tmp, 'qq-bridge', 'state'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'runtime', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'vivian', 'logs'), { recursive: true });

    fs.writeFileSync(path.join(tmp, 'qq-bridge', 'state', 'bridge.log'), '12:00:01 [bridge] ready\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'runtime', 'logs', 'service-ops.log'), '2026-12-26T12:00:02Z started bridge\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'runtime', 'plugin-low-power.log'), '12:00:03 tick ok\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'runtime', 'plugin-custom-agy.log'), '12:00:04 connected\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'vivian', 'logs', 'vivian-web-2026-12-26.log'), '[2026-12-26 12:00:05] web ok\n', 'utf8');

    const sources = consoleBackend.discoverLogSources(tmp);
    const ids = sources.map((s) => s.id);
    assert.deepEqual(ids.slice(0, 3), ['bridge', 'snowluma', 'watchdog']);
    assert.ok(ids.includes('dsh'), 'should discover dsh log');
    assert.ok(ids.includes('service-ops'), 'should discover runtime/logs/service-ops.log');
    assert.ok(ids.includes('plugin-low-power'), 'should discover runtime/plugin-low-power.log');
    assert.ok(ids.includes('plugin-custom-agy'), 'should discover arbitrary runtime/plugin-*.log');

    const lpDesc = sources.find((s) => s.id === 'plugin-low-power');
    assert.equal(lpDesc.label, '态势感知');
    const lpRead = consoleBackend.readSourceFromDescriptor(lpDesc, 0, false);
    assert.equal(lpRead.exists, true);
    assert.equal(lpRead.lines.length, 1);
    assert.equal(lpRead.lines[0], '12:00:03 [plugin-low-power] tick ok');

    const dshDesc = sources.find((s) => s.id === 'dsh');
    const dshRead = consoleBackend.readSourceFromDescriptor(dshDesc, 0, false);
    assert.equal(dshRead.lines[0], '12:00:05 [dsh] web ok');

    // Cursor backward compatibility & dynamic extension
    const legacy = consoleBackend.parseCursor('b=10,s=20,w=30');
    assert.deepEqual(legacy, { bridge: 10, snowluma: 20, watchdog: 30 });
    const extStr = consoleBackend.formatCursor({ bridge: 10, snowluma: 20, watchdog: 30, 'service-ops': 42 });
    assert.equal(extStr, 'b=10,s=20,w=30,service-ops=42');
    assert.deepEqual(consoleBackend.parseCursor(extStr), { bridge: 10, snowluma: 20, watchdog: 30, 'service-ops': 42 });

    // Frontend dynamic filter reconciliation helper
    const filters = consoleUi.__pure.buildFilterList(sources);
    assert.equal(filters[0].id, 'all');
    assert.ok(filters.some((f) => f.id === 'watch' && f.src === 'watchdog'));
    assert.ok(filters.some((f) => f.id === 'plugin-low-power' && f.label === '态势感知'));
    assert.ok(filters.some((f) => f.id === 'plugin-custom-agy' && f.tag === '[plugin-custom-agy]'));

    const filtered = consoleUi.__pure.visibleOf([
      '12:00:01 [bridge] ready',
      '12:00:03 [plugin-low-power] tick ok',
    ], 'plugin-low-power', filters);
    assert.deepEqual(filtered, ['12:00:03 [plugin-low-power] tick ok']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('overview: hero heal button calls triggerQuickServiceAction with alias resolution (no dangling triggerQuickServiceStart)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'plugins', 'overview', 'ui.js'), 'utf8');
  assert.doesNotMatch(src, /triggerQuickServiceStart/);
  assert.match(src, /triggerQuickServiceAction\(ctx,\s*state,\s*h\.primaryAction\.serviceId,\s*'start'/);
  assert.match(src, /'dsh-web':\s*'vivian'/);
  assert.match(src, /'qq-bridge':\s*'bridge'/);
});
