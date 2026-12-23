import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveLiteConfig, readLiteConfigSummary } from '../server/routes/onboarding-api.ts';
import { isRetiredOfficialPluginDir, RETIRED_OFFICIAL_PLUGINS, findDuplicatePluginCapabilities, loadPlugins } from '../server/plugins/loader.ts';
import { OpenAICompatRuntime } from '../server/runtime/openai-compat-runtime.ts';
import { runSandboxedCli } from '../server/runtime/cli-subprocess-runner.ts';
import { WorldStateBlackboard } from '../server/runtime/world-blackboard.ts';
import { TarsSaveBus } from '../server/memory/tars-save.ts';
import { TarsMemoryEngine } from '../server/memory/tars-memory-engine.ts';
import { migrateLegacyToSave } from '../scripts/migrate-legacy-to-save.mjs';

const OWNER = { channel: 'console', roomType: 'owner_console', isOwner: true };

test('V040-05: saveLiteConfig preserves key on same baseUrl, clears on different baseUrl or clearApiKey', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-v040-05-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'lite-chat.json');

  saveLiteConfig({ baseUrl: 'https://provider-a.example/v1', model: 'm1', apiKey: 'key-alpha' }, file);
  // Same provider, different model -> keeps key
  const sameProv = saveLiteConfig({ baseUrl: 'https://provider-a.example/v1/', model: 'm2', apiKey: '' }, file);
  assert.equal(sameProv.hasApiKey, true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).apiKey, 'key-alpha');

  // Different provider, blank key -> MUST NOT leak key-alpha
  const diffProv = saveLiteConfig({ baseUrl: 'https://provider-b.example/v1', model: 'm3', apiKey: '' }, file);
  assert.equal(diffProv.hasApiKey, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).apiKey, '');

  // Explicit clearApiKey -> clears even on same provider
  saveLiteConfig({ baseUrl: 'https://provider-b.example/v1', model: 'm3', apiKey: 'key-beta' }, file);
  const cleared = saveLiteConfig({ baseUrl: 'https://provider-b.example/v1', model: 'm3', clearApiKey: true }, file);
  assert.equal(cleared.hasApiKey, false);
  assert.equal('apiKey' in readLiteConfigSummary(file), false);
});

test('V041-02: isRetiredOfficialPluginDir matches only exact official v0.4.0 retired plugin digests', () => {
  assert.ok(RETIRED_OFFICIAL_PLUGINS.onboarding);
  assert.ok(RETIRED_OFFICIAL_PLUGINS.saves);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-v041-02-'));
  try {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: 'onboarding', version: '1.0.0' }));
    fs.writeFileSync(path.join(dir, 'index.ts'), 'custom-user-code');
    fs.writeFileSync(path.join(dir, 'ui.js'), 'custom-ui');
    assert.equal(isRetiredOfficialPluginDir(dir, 'onboarding'), false);
    assert.equal(isRetiredOfficialPluginDir(dir, 'unknown'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V040-15: OpenAICompatRuntime rejects empty choices and blank content', async () => {
  const emptyChoices = new OpenAICompatRuntime({
    baseUrl: 'http://mock/v1',
    defaultModel: 'm',
    fetchImpl: async () => new Response(JSON.stringify({ choices: [] }), { status: 200 }),
  });
  const r1 = await emptyChoices.generate({ systemPrompt: 's', history: [], userText: 'hi' });
  assert.equal(r1.ok, false);
  assert.equal(r1.error, 'empty_choices');

  const blankContent = new OpenAICompatRuntime({
    baseUrl: 'http://mock/v1',
    defaultModel: 'm',
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), { status: 200 }),
  });
  const r2 = await blankContent.generate({ systemPrompt: 's', history: [], userText: 'hi' });
  assert.equal(r2.ok, false);
  assert.equal(r2.error, 'empty_content');
});

test('V040-16: runSandboxedCli catches synchronous spawn error cleanly without TDZ', async () => {
  const res = await runSandboxedCli({
    command: 'fake-cli',
    args: [],
    spawnImpl: () => { throw new Error('boom_sync_spawn'); },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'boom_sync_spawn');
});

test('V040-17: WorldStateBlackboard retains triggering high-salience event in consumeDelta', () => {
  const bb = new WorldStateBlackboard({ minSalienceToWake: 0.7, wakeCooldownMs: 0 });
  bb.pushEvent({ source: 'chat', summary: 'CRITICAL_EVENT_0', salience: 0.95 });
  for (let i = 1; i <= 10; i += 1) {
    bb.pushEvent({ source: 'tick', summary: `low_${i}`, salience: 0.1 });
  }
  assert.equal(bb.shouldWake(), true);
  const delta = bb.consumeDelta(8);
  assert.match(delta, /CRITICAL_EVENT_0/);
});

test('V040-08/09/11: TarsSaveBus enforces slot existence, idempotent quarantine approval, and complete snapshot check', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-v040-save-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const bus = new TarsSaveBus(root);

  // Missing slot throws immediately without creating orphan dirs
  assert.throws(() => bus.remember('missing-slot', { scope: 'public', content: 'hi', caller: OWNER }), /Save slot not found/);
  assert.equal(fs.existsSync(path.join(root, 'missing-slot')), false);

  bus.createSlot({ slotId: 'alpha', agentName: 'Alpha' });
  const q = bus.quarantineWrite('alpha', { scope: 'public', content: 'note one', reason: 'review' });
  bus.resolveQuarantine('alpha', q.id, 'approve', OWNER);
  const entries = JSON.parse(fs.readFileSync(path.join(root, 'alpha', 'L2-episodic', 'entries.json'), 'utf8'));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, `quar_${q.id}`);

  // Incomplete snapshot (missing L2) must be rejected
  const snap = bus.createSnapshot('alpha', 'full');
  const snapMetaPath = path.join(root, 'alpha', 'snapshots', snap.snapshotId, 'snapshot.json');
  const meta = JSON.parse(fs.readFileSync(snapMetaPath, 'utf8'));
  delete meta.files['L2-episodic/entries.json'];
  fs.writeFileSync(snapMetaPath, JSON.stringify(meta, null, 2));
  assert.throws(() => bus.restoreSnapshot('alpha', snap.snapshotId), /Snapshot incomplete/);
});

test('V040-14: TarsMemoryEngine invalidates cached vectors when entry content changes (e.g. restore)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-v040-vec-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const bus = new TarsSaveBus(root);
  bus.createSlot({ slotId: 'alpha', agentName: 'Alpha' });

  const embedCalls = [];
  const embedOne = async (text) => {
    embedCalls.push(text);
    return text.includes('tea') ? Float32Array.from([1, 0]) : Float32Array.from([0, 1]);
  };
  const engine = new TarsMemoryEngine(bus, { embedOne });
  const e = await engine.remember('alpha', { id: 'same_id', scope: 'public', content: 'coffee morning', caller: OWNER });
  assert.equal(e.id, 'same_id');
  // Overwrite entry with same ID but different content directly via bus (simulating restore)
  bus.remember('alpha', { id: 'same_id', scope: 'public', content: 'tea afternoon', caller: OWNER });
  const res = await engine.search('alpha', { query: 'tea', caller: OWNER });
  assert.equal(res.mode, 'bm25+onnx');
  assert.equal(res.hits.length, 1);
  assert.ok(res.hits[0].vecCos !== null && res.hits[0].vecCos > 0.99, `expected re-embedded cosine ~1, got ${res.hits[0].vecCos}`);
});

test('MAIN-02: migrateLegacyToSave validates ALL source files before mutating target slot', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-main-02-'));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, 'state');
  const savesRoot = path.join(tmp, 'saves');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'vivian-self-memory.json'), JSON.stringify({
    entries: [{ id: 's1', text: 'valid memory', category: 'fact' }],
  }));
  fs.writeFileSync(path.join(stateDir, 'social-v2.json'), '{ BROKEN JSON');

  assert.throws(() => migrateLegacyToSave({ stateDir, savesRoot, slotId: 'mig' }));
  assert.equal(fs.existsSync(path.join(savesRoot, 'mig')), false);
});

test('V040-02/03/12: gate unifies safety-supervisor, marketplace uses import, registry matches manifests, zero duplicate plugins', () => {
  const gateManifest = JSON.parse(fs.readFileSync(new URL('../plugins/gate/manifest.json', import.meta.url), 'utf8'));
  const gateRoutes = new Set((gateManifest.routes || []).map((r) => `${r.method} ${r.path}`));
  assert.ok(gateRoutes.has('POST /api/safety-supervisor/proposal-decision'));
  assert.ok(gateRoutes.has('POST /api/safety-supervisor/rollback'));
  assert.equal(fs.existsSync(new URL('../plugins/safety-supervisor', import.meta.url)), false);
  assert.ok(RETIRED_OFFICIAL_PLUGINS['safety-supervisor']);

  const marketUi = fs.readFileSync(new URL('../plugins/marketplace/ui.js', import.meta.url), 'utf8');
  assert.match(marketUi, /action:\s*'import'/);

  const reg = JSON.parse(fs.readFileSync(new URL('../registry/index.json', import.meta.url), 'utf8'));
  for (const id of ['bridge', 'see', 'archive', 'mood', 'tts', 'gate']) {
    const entry = reg.plugins.find((p) => p.id === id);
    assert.ok(entry, `registry missing ${id}`);
    const man = JSON.parse(fs.readFileSync(new URL(`../plugins/${id}/manifest.json`, import.meta.url), 'utf8'));
    assert.equal(entry.version, man.version, `${id} version mismatch`);
    assert.deepEqual([...entry.permissions].sort(), [...man.permissions].sort(), `${id} permissions mismatch`);
  }

  // 插件查重门禁：拦截重名、重路由与同域重复插件（如过去的 safety-supervisor ↔ gate）。
  const dups = findDuplicatePluginCapabilities([
    { id: 'gate', name: '安全与动作闸', routes: [{ method: 'GET', path: '/api/safety-supervisor/status' }] },
    { id: 'safety-supervisor', name: '安全中心', routes: [{ method: 'GET', path: '/api/safety/status' }] },
  ]);
  assert.ok(dups.some((d) => d.kind === 'domain' && d.key === 'safety'));

  const repoDups = findDuplicatePluginCapabilities(loadPlugins().items);
  assert.deepEqual(repoDups, [], `发现重复插件能力: ${JSON.stringify(repoDups)}`);
});

test('N01/N02/N07/V041-02: reject stays rejected, URL path case kept, missing slot snapshot throws, onboarding version is 1.1.0', async (t) => {
  const { createSafetySupervisor } = await import('../server/data/local/safety-supervisor.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-n01-'));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));

  // N01: rejected stays rejected; invalid decision fails closed
  fs.writeFileSync(path.join(tmp, 'proposals.json'), JSON.stringify([
    { id: 'p1', store: 'vivian-self', action: 'delete', entryId: 'e1', reason: 'test', sessionKey: 'group:1', status: 'pending', createdAt: Date.now() },
  ]));
  const sup = createSafetySupervisor({ runtimeDir: tmp });
  const badRes = sup.decideProposal('p1', 'reject');
  assert.equal(badRes.ok, false);
  const rejRes = sup.decideProposal('p1', 'rejected');
  assert.equal(rejRes.ok, true);
  assert.equal(sup.getProposals().find((p) => p.id === 'p1').status, 'rejected');

  // N02: URL path case sensitivity preserved + apiKeyCleared persisted on host switch
  const cfgFile = path.join(tmp, 'lite-chat.json');
  saveLiteConfig({ baseUrl: 'https://host.example/v1/ProjectA', model: 'm1', apiKey: 'secret-A' }, cfgFile);
  const diffCase = saveLiteConfig({ baseUrl: 'https://host.example/v1/projecta', model: 'm1', apiKey: '' }, cfgFile);
  assert.equal(diffCase.hasApiKey, false);
  assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).apiKeyCleared, true);

  // V041-02: exact v0.4.0 onboarding version
  assert.equal(RETIRED_OFFICIAL_PLUGINS.onboarding.version, '1.1.0');
  assert.equal(RETIRED_OFFICIAL_PLUGINS.saves.version, '1.0.0');

  // N07: createSnapshot refuses missing slot without creating orphan dir
  const savesRoot = path.join(tmp, 'saves');
  const bus = new TarsSaveBus(savesRoot);
  assert.throws(() => bus.createSnapshot('no-such-slot', 'bad'), /Save slot not found/);
  assert.equal(fs.existsSync(path.join(savesRoot, 'no-such-slot')), false);
});
