import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

async function importRel(rel) {
  return import(pathToFileURL(path.join(ROOT, rel)).href);
}

test('manifest normalizers safely accept valid dynamic metadata and degrade invalid values without breaking plugins', async () => {
  const loader = await importRel('server/plugins/loader.ts');
  const warnings = [];
  assert.equal(loader.normalizePluginNavCategory('adapters', warnings), 'adapters');
  assert.equal(loader.normalizePluginNavCategory('DAILY', warnings), 'daily');
  assert.equal(loader.normalizePluginNavCategory('unknown-cat', warnings), null);
  assert.equal(loader.normalizePluginTopologyRole('adapter', warnings), 'adapter');
  assert.equal(loader.normalizePluginTopologyRole('actuator', warnings), 'actuator');
  assert.equal(loader.normalizePluginTopologyRole('invalid-role', warnings), null);
  assert.deepEqual(loader.normalizePluginChrome({ hide: true, nativeServiceBar: false }, warnings), { hide: true, nativeServiceBar: false });
  assert.equal(loader.normalizePluginChrome('bad-chrome', warnings), null);
  assert.ok(warnings.length >= 3, 'invalid optional metadata should emit warnings without throwing');

  const rt = await importRel('server/plugins/runtime.ts');
  const decl = rt.buildServiceDecl('telegram-bridge', {
    root: 'plugins/telegram-bridge',
    entry: 'index.js',
    ports: [3199],
    label: 'Telegram 桥',
    topologyRole: 'adapter',
  });
  assert.ok(decl);
  assert.equal(decl.topologyRole, 'adapter');
  assert.equal(decl.label, 'Telegram 桥');
});

test('hub-status dynamically discovers mounted third-party plugins and hides disabled plugins', async () => {
  const { createHubStatusHandler } = await importRel('server/routes/hub-status.ts');
  const handler = createHubStatusHandler({
    getOverview: async () => ({
      services: [
        { id: 'snowluma', label: 'OneBot HTTP（需令牌）', state: 'ok', host: '127.0.0.1', port: 3000 },
        { id: 'bridge', label: 'QQ 桥', state: 'ok', host: '127.0.0.1', port: 3100 },
        { id: 'tts', label: 'Breeze TTS 2', state: 'down', host: '127.0.0.1', port: 9881 },
      ],
    }),
    getPluginServiceDecls: () => [
      { pluginId: 'telegram-bridge', root: 'plugins/tg', entry: 'index.js', ports: [3199], label: 'Telegram 桥', topologyRole: 'adapter' },
      { pluginId: 'whisper-asr', root: 'plugins/whisper', entry: 'index.js', ports: [9885], label: 'Whisper 识别', topologyRole: 'actuator' },
    ],
    getPlugins: () => ({
      items: [
        { id: 'snowluma', name: 'SnowLuma', enabled: true },
        { id: 'bridge', name: 'QQ 桥', enabled: true },
        { id: 'tts', name: '语音合成', enabled: false }, // disabled -> must NOT appear in live topology
        { id: 'telegram-bridge', name: 'Telegram 桥', enabled: true, topologyRole: 'adapter' },
        { id: 'whisper-asr', name: 'Whisper 识别', enabled: true, topologyRole: 'actuator' },
      ],
    }),
  });

  let statusCode = 0;
  let rawBody = '';
  const req = { method: 'GET', url: '/api/hub/status', headers: {} };
  const res = {
    writeHead(code) { statusCode = code; },
    end(payload) { rawBody = String(payload ?? ''); },
  };
  await handler(req, res, '/api/hub/status');
  assert.equal(statusCode, 200);
  const data = JSON.parse(rawBody);
  const ids = data.adapters.map((a) => a.id);
  assert.ok(ids.includes('snowluma'), 'enabled snowluma included');
  assert.ok(ids.includes('telegram-bridge'), 'dynamic telegram-bridge discovered');
  assert.ok(ids.includes('whisper-asr'), 'dynamic whisper-asr discovered');
  assert.ok(!ids.includes('tts'), 'disabled tts plugin must be hidden from live topology');

  const snow = data.adapters.find((a) => a.id === 'snowluma');
  assert.equal(snow.label, 'SnowLuma', 'canonical clean label used instead of OneBot probe text');
  const tg = data.adapters.find((a) => a.id === 'telegram-bridge');
  assert.equal(tg.role, 'adapter');
  assert.equal(tg.navHash, '#telegram-bridge');
});

test('overview dynamic topology lays out arbitrary multi-adapter / multi-actuator plugins cleanly with zero overlaps', () => {
  const src = fs.readFileSync(path.join(ROOT, 'plugins/overview/ui.js'), 'utf8');
  const start = src.indexOf('function formatHubDetail(');
  const end = src.indexOf('function makeFoldSection(');
  assert.ok(start > 0 && end > start);
  const sandbox = {
    CHAIN_DEFS: [
      { id: 'snowluma', label: 'SnowLuma', role: '协议运行时', match: (s) => s.id === 'snowluma' },
      { id: 'qq-bridge', label: 'QQ 桥 Adapter', role: '协议适配器', match: (s) => s.id === 'bridge' },
      { id: 'entity-hub', label: '信息中枢', role: 'Entity-First Hub', synthetic: true, match: () => false },
      { id: 'dsh-web', label: 'DSH 主脑', role: '主脑运行面', match: (s) => s.id === 'dsh-web' },
      { id: 'tts', label: '语音合成', role: '外部执行器', match: (s) => s.id === 'tts' },
    ],
    isCoreService: (s) => Boolean(s && (s.id === 'bridge' || s.id === 'snowluma' || s.id === 'dsh-web')),
    document: {},
  };
  vm.runInNewContext(src.slice(start, end), sandbox);

  const topo = sandbox.resolveOption3Topology(
    [{ id: 'bridge', label: 'QQ 桥', state: 'ok', port: 3100 }],
    {
      adapters: [
        { id: 'console', label: 'Web 控制台', role: 'console', state: 'ok' },
        { id: 'snowluma', label: 'SnowLuma', role: 'runtime', state: 'ok', endpoint: '127.0.0.1:3000' },
        { id: 'bridge', label: 'QQ 桥 Adapter', role: 'adapter', state: 'ok', endpoint: '127.0.0.1:3100' },
        { id: 'telegram-bridge', label: 'Telegram 桥', role: 'adapter', state: 'ok', endpoint: '127.0.0.1:3199', pluginId: 'telegram-bridge', navHash: '#telegram-bridge' },
        { id: 'dsh-web', label: 'DSH 主脑', role: 'brain', state: 'ok', endpoint: '127.0.0.1:3220' },
        { id: 'tts', label: '语音合成', role: 'actuator', state: 'down', endpoint: '127.0.0.1:9881' },
        { id: 'whisper-asr', label: 'Whisper 识别', role: 'actuator', state: 'ok', endpoint: '127.0.0.1:9885', pluginId: 'whisper-asr', navHash: '#whisper-asr' },
      ],
    },
    { activeBrainId: 'dsh-web' },
    'full',
  );

  assert.equal(topo.mode, 'full');
  assert.ok(topo.nodes.some((n) => n.key === 'telegram-bridge' && n.navHash === '#telegram-bridge'));
  assert.ok(topo.nodes.some((n) => n.key === 'whisper-asr' && n.navHash === '#whisper-asr'));
  // Every node sharing an X column must have distinct Y coordinates
  const byCol = new Map();
  for (const n of topo.nodes) {
    const list = byCol.get(n.pos.x) || [];
    assert.ok(!list.includes(n.pos.y), `overlapping Y=${n.pos.y} at column X=${n.pos.x}`);
    list.push(n.pos.y);
    byCol.set(n.pos.x, list);
  }
  assert.ok(topo.edges.some((e) => e.from === 'telegram-bridge' && e.to === 'entity-hub'));
  assert.ok(topo.edges.some((e) => e.from === 'entity-hub' && e.to === 'whisper-asr'));

  // 413-04: non-QQ adapter plugins stay in core mode (no phantom QQ bridge repair); actual QQ plugins trigger full mode.
  assert.equal(sandbox.detectInstallMode({ items: [{ id: 'telegram-bridge', enabled: true, topologyRole: 'adapter' }] }), 'core');
  assert.equal(sandbox.detectInstallMode({ items: [{ id: 'bridge', enabled: true, topologyRole: 'adapter' }] }), 'full');
  assert.equal(sandbox.detectInstallMode({ items: [{ id: 'bridge', enabled: false, topologyRole: 'adapter' }] }), 'core');
});

test('plugin-chrome respects self-declared chrome.hide and chrome.nativeServiceBar flags', async () => {
  const chrome = await importRel('plugins/_shared/plugin-chrome.js');
  assert.equal(chrome.shouldMountPluginChrome({ id: 'my-custom', chrome: { hide: true } }), false);
  assert.equal(chrome.shouldMountPluginChrome({ id: 'my-custom', chrome: { hide: false } }), true);
  assert.equal(chrome.shouldMountPluginChrome('my-custom'), true);

  const model = chrome.describePluginChromeModel(
    { id: 'my-custom', name: '自定义插件', enabled: true, chrome: { nativeServiceBar: true } },
    { id: 'my-custom', ownerPlugin: 'my-custom', tokenFamily: 'service', mode: 'ondemand', up: true, route: '/api/my-custom/service' },
  );
  assert.equal(model.hasNativeServiceBar, true);
  assert.equal(model.showChromeServiceButtons, false);
});

test('console discoverLogSources reads manifest.name dynamically for unknown plugin logs', async () => {
  const consoleMod = await importRel('plugins/console/index.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-dyn-console-'));
  try {
    fs.mkdirSync(path.join(tmp, 'runtime'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'plugins', 'my-custom'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'runtime', 'plugin-my-custom.log'), '12:00:00 hello\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'plugins', 'my-custom', 'manifest.json'), JSON.stringify({ id: 'my-custom', name: '自定义扩展' }), 'utf8');
    const sources = consoleMod.discoverLogSources(tmp);
    const custom = sources.find((s) => s.id === 'plugin-my-custom');
    assert.ok(custom, 'dynamic plugin log should be discovered');
    assert.equal(custom.label, '自定义扩展', 'label should come from plugin manifest.json name');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
