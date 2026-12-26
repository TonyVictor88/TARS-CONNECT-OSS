import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

async function importRel(rel) {
  return import(pathToFileURL(path.join(ROOT, rel)).href);
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMockOpenAI() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      calls.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || '',
        body,
      });
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'fixture-a' }, { id: 'model-B' }] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const model = body?.model || 'unknown';
        const msgs = Array.isArray(body?.messages) ? body.messages : [];
        const histCount = msgs.filter((m) => m.role !== 'system').length;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          model,
          choices: [{ message: { content: `mock(${model}):msgs=${histCount}` } }],
        }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        calls,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('410-04 cont: 3-file entity proposal approval rolls back cleanly on EBUSY at entity/baseline/pending and recovers after crash', async () => {
  const ep = await importRel('server/core/entity-pack.mjs');

  for (const failTarget of ['entity.json', 'entity-baseline.json', 'entity-pending.json']) {
    const tmp = makeTempDir(`tars-410-04-${failTarget.replace(/\W/g, '_')}-`);
    try {
      const slotId = 'slot-tx';
      ep.saveEntityConfigAtomic(tmp, slotId, {
        displayName: 'Aria',
        personaSummary: '冷静理性的天文馆讲解员，习惯轻声科普星图',
        evolvingNotes: ['喜欢记录星图'],
        selfEditPolicy: { enabled: true, maxDriftScore: 20, maxAutoEdits: 1 },
      });
      const sub = ep.applyEntitySelfUpdate(tmp, {
        personaSummary: '彻底改写为热血海盗船长，每天大喊出发寻宝并彻底放弃星空观测',
        evolvingNotes: ['彻底改写1', '彻底改写2', '彻底改写3', '彻底改写4', '彻底改写5', '彻底改写6'],
      }, { slotId });
      assert.equal(sub.verdict, 'pending_review', `[${failTarget}] should enqueue pending proposal`);
      const proposalId = sub.proposalId;

      const origRename = fs.renameSync;
      fs.renameSync = (src, dst) => {
        if (path.basename(String(dst)) === failTarget) {
          const e = new Error(`EBUSY: resource busy or locked, rename -> ${dst}`);
          e.code = 'EBUSY';
          throw e;
        }
        return origRename(src, dst);
      };
      let threw = false;
      try {
        ep.resolvePendingEntityProposal(tmp, slotId, proposalId, 'approve');
      } catch (err) {
        threw = true;
        assert.equal(err.code, 'EBUSY');
      } finally {
        fs.renameSync = origRename;
      }
      assert.equal(threw, true, `[${failTarget}] approve must throw on EBUSY`);

      // Simulate restart + read: old persona & old baseline & pending=1 must be restored!
      const loaded = ep.loadEntityPack(tmp, { slotId });
      assert.equal(loaded.config.personaSummary, '冷静理性的天文馆讲解员，习惯轻声科普星图', `[${failTarget}] persona must roll back to old`);
      const baseline = JSON.parse(fs.readFileSync(path.join(tmp, 'user-data', 'saves', slotId, 'entity-baseline.json'), 'utf8'));
      assert.equal(baseline.config.personaSummary, '冷静理性的天文馆讲解员，习惯轻声科普星图', `[${failTarget}] baseline must roll back to old`);
      const pendingAfter = JSON.parse(fs.readFileSync(path.join(tmp, 'user-data', 'saves', slotId, 'entity-pending.json'), 'utf8'));
      assert.equal(pendingAfter.length, 1, `[${failTarget}] pending proposal must remain 1`);

      // Now reject via real API -> old persona remains, pending drops to 0!
      const rej = ep.resolvePendingEntityProposal(tmp, slotId, proposalId, 'reject');
      assert.equal(rej.ok, true);
      const afterRej = ep.loadEntityPack(tmp, { slotId });
      assert.equal(afterRej.config.personaSummary, '冷静理性的天文馆讲解员，习惯轻声科普星图', `[${failTarget}] after reject, old persona must remain`);
      const pendingFinal = JSON.parse(fs.readFileSync(path.join(tmp, 'user-data', 'saves', slotId, 'entity-pending.json'), 'utf8'));
      assert.equal(pendingFinal.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // Crash recovery test: if immediate rollback ALSO hits EBUSY, entity-tx.json stays and heals on next load/reject,
  // while preserving newer manual owner edits.
  const tmpCrash = makeTempDir('tars-410-04-crash-');
  try {
    const slotId = 'slot-crash';
    ep.saveEntityConfigAtomic(tmpCrash, slotId, {
      displayName: 'Aria',
      personaSummary: '旧人设A：安静的咖啡师',
      selfEditPolicy: { enabled: true, maxDriftScore: 20, maxAutoEdits: 1 },
    });
    const sub = ep.applyEntitySelfUpdate(tmpCrash, {
      personaSummary: '大幅漂移的新人设B：摇滚鼓手兼机车赛车手',
      evolvingNotes: ['1', '2', '3', '4', '5', '6'],
    }, { slotId });
    assert.equal(sub.verdict, 'pending_review');
    const proposalId = sub.proposalId;
    const origRename = fs.renameSync;
    let firstEntityDone = false;
    fs.renameSync = (src, dst) => {
      const base = path.basename(String(dst));
      if (base === 'entity.json' && !firstEntityDone) {
        firstEntityDone = true;
        return origRename(src, dst);
      }
      if (base === 'entity-baseline.json' || (base === 'entity.json' && firstEntityDone)) {
        const e = new Error('EBUSY locked');
        e.code = 'EBUSY';
        throw e;
      }
      return origRename(src, dst);
    };
    try {
      assert.throws(() => ep.resolvePendingEntityProposal(tmpCrash, slotId, proposalId, 'approve'));
    } finally {
      fs.renameSync = origRename;
    }
    const txPath = path.join(tmpCrash, 'user-data', 'saves', slotId, 'entity-tx.json');
    assert.equal(fs.existsSync(txPath), true, 'entity-tx.json must remain when immediate rollback fails');

    // Lock clears on restart -> loadEntityPack auto-recovers and clears entity-tx.json
    const recovered = ep.loadEntityPack(tmpCrash, { slotId });
    assert.equal(recovered.config.personaSummary, '旧人设A：安静的咖啡师');
    assert.equal(fs.existsSync(txPath), false, 'entity-tx.json should be removed after clean recovery');
  } finally {
    fs.rmSync(tmpCrash, { recursive: true, force: true });
  }
});

test('411-03: background research queue preserves manual owner entry added while lookup was in flight', async () => {
  const kb = await importRel('server/core/chat-knowledge.js');
  let store = { schema: 'tars-chat-knowledge-v1', updatedAt: 0, entries: [] };
  let saveCalls = 0;
  const verifiedEvents = [];
  const droppedEvents = [];

  let releaseLookup;
  const lookupPromise = new Promise((resolve) => { releaseLookup = resolve; });

  const q = kb.createKnowledgeResearchQueue({
    getStore: () => store,
    saveStore: (s) => { store = s; saveCalls += 1; },
    captureContext: () => ({ slotId: 'default', generation: '0' }),
    queryGengWiki: async () => lookupPromise,
    onVerified: (entry) => verifiedEvents.push(entry),
    onDropped: (info) => droppedEvents.push(info),
  });

  const enq = q.enqueue('测试新梗', { scope: 'global' });
  assert.equal(enq.queued, true);

  // While lookup is in flight, owner manually adds the same term
  const manual = kb.upsertKnowledgeEntry(store, {
    kind: 'meme',
    scope: 'global',
    term: '测试新梗',
    meaning: '主人手填的准确释义',
    sources: ['owner:manual'],
    status: 'verified',
  });
  assert.equal(manual.ok, true);

  // Release background lookup with a different meaning
  releaseLookup({
    hit: true,
    meaning: '后台外查的错误旧释义',
    sources: ['gengwiki'],
  });
  await new Promise((r) => setTimeout(r, 40));

  const hit = store.entries.find((e) => e.term === '测试新梗');
  assert.ok(hit);
  assert.equal(hit.meaning, '主人手填的准确释义', 'manual owner meaning must NOT be overwritten');
  assert.deepEqual(hit.sources, ['owner:manual']);
  assert.equal(saveCalls, 0, 'skipped background entry should not overwrite store');
  assert.equal(verifiedEvents.length, 0, 'skipped background entry must not emit onVerified');
  assert.equal(droppedEvents.length, 1);
  assert.equal(droppedEvents[0].reason, 'existing_entry_preserved');
});

test('411-04: builtin openai-compat health probe reads persisted Lite wizard config & honors key-clearing', async () => {
  const { BrainRegistry } = await importRel('server/runtime/brain-registry.ts');
  const { registerBuiltinBrains, readPersistedLiteRuntimeConfig } = await importRel('server/runtime/builtin-brains.ts');

  const mock = await startMockOpenAI();
  const tmp = makeTempDir('tars-411-04-');
  const liteFile = path.join(tmp, 'lite-chat.json');
  const savedEnv = {
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    OPENAI_MODEL: process.env.OPENAI_MODEL,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  };

  try {
    // Case 1: Empty env, wizard config saved -> health 200 OK
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_MODEL;
    delete process.env.OPENAI_API_KEY;
    fs.writeFileSync(liteFile, JSON.stringify({
      baseUrl: mock.baseUrl,
      model: 'fixture-a',
      apiKey: 'wizard-secret-1',
    }), 'utf8');

    const reg = new BrainRegistry();
    registerBuiltinBrains(reg, { liteConfigFile: liteFile });
    const h1 = await reg.health('openai-compat');
    assert.equal(h1.ok, true, `expected health ok with wizard config only, got: ${h1.detail}`);
    assert.equal(mock.calls.at(-1).auth, 'Bearer wizard-secret-1');

    // Case 2: Wizard sets baseUrl + apiKeyCleared:true while env has OPENAI_API_KEY -> key stays empty!
    process.env.OPENAI_API_KEY = 'env-secret-should-not-leak';
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:9/env-ignored';
    fs.writeFileSync(liteFile, JSON.stringify({
      baseUrl: mock.baseUrl,
      model: 'fixture-a',
      apiKeyCleared: true,
    }), 'utf8');
    const cfgCleared = readPersistedLiteRuntimeConfig(liteFile);
    assert.equal(cfgCleared.baseUrl, mock.baseUrl);
    assert.equal(cfgCleared.apiKey, '', 'apiKeyCleared=true must not inherit OPENAI_API_KEY');
    const h2 = await reg.health('openai-compat');
    assert.equal(h2.ok, true);
    assert.equal(mock.calls.at(-1).auth, '');

    // Case 3: No lite-chat.json -> falls back to env vars cleanly
    fs.unlinkSync(liteFile);
    process.env.OPENAI_BASE_URL = mock.baseUrl;
    process.env.OPENAI_MODEL = 'env-model';
    process.env.OPENAI_API_KEY = 'env-secret-ok';
    const h3 = await reg.health('openai-compat');
    assert.equal(h3.ok, true);
    assert.equal(mock.calls.at(-1).auth, 'Bearer env-secret-ok');
  } finally {
    if (savedEnv.OPENAI_BASE_URL === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = savedEnv.OPENAI_BASE_URL;
    if (savedEnv.OPENAI_MODEL === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = savedEnv.OPENAI_MODEL;
    if (savedEnv.OPENAI_API_KEY === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedEnv.OPENAI_API_KEY;
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('411-01 & 411-02: explicit disabled brain fails closed (no silent Lite fallback) and provider/model switches isolate sessions', async () => {
  const chatMod = await importRel('plugins/chat/index.ts');
  const { BrainRegistry } = await importRel('server/runtime/brain-registry.ts');
  const { registerBuiltinBrains } = await importRel('server/runtime/builtin-brains.ts');
  const { resolveEffectiveDestination, buildDestContextKey, formatDestSessionId } = chatMod.__test;

  const reg = new BrainRegistry();
  registerBuiltinBrains(reg);
  const unregisterPlugin = reg.register({
    id: 'test-provider',
    label: 'Test Provider',
    tier: 1,
    pluginId: 'test-plugin',
    capabilities: { tier: 1, streaming: false, mcpTools: false, multimodalImage: false, kvPrefixSlotControl: false },
    create: () => ({
      id: 'test-provider',
      label: 'Test Provider',
      capabilities: { tier: 1, streaming: false, mcpTools: false, multimodalImage: false, kvPrefixSlotControl: false },
      health: async () => ({ ok: true, detail: 'ok' }),
      generate: async (r) => ({ ok: true, text: `plugin:${r.model}`, model: r.model || 'fixture-other' }),
    }),
  });

  const liteCfg = {
    baseUrl: 'http://127.0.0.1:19999/v1',
    apiKey: '',
    model: 'fixture-a',
    agentName: 'Aria',
    systemPrompt: 'sys',
    saveSlot: 'default',
  };

  // 1) Same-provider model switch (A -> B) preserves context while updating live model;
  //    cross-provider switch (openai-compat -> test-provider) strictly isolates context & sessionId;
  //    returning to A restores original provider session cleanly.
  const dA = resolveEffectiveDestination(liteCfg, reg, { brainId: 'openai-compat', model: 'fixture-a' });
  const dB = resolveEffectiveDestination(liteCfg, reg, { brainId: 'openai-compat', model: 'model-B' });
  const dP = resolveEffectiveDestination(liteCfg, reg, { brainId: 'test-provider', model: 'fixture-other' });
  const dA2 = resolveEffectiveDestination(liteCfg, reg, { brainId: 'openai-compat', model: 'fixture-a' });

  assert.equal(dA.kind, 'lite');
  assert.equal(dA.model, 'fixture-a');
  assert.equal(dB.kind, 'lite');
  assert.equal(dB.model, 'model-B');
  assert.equal(dP.kind, 'plugin');
  assert.equal(dP.provider, 'test-provider');
  assert.equal(dP.model, 'fixture-other');

  const keyA = buildDestContextKey('console:owner', dA);
  const keyB = buildDestContextKey('console:owner', dB);
  const keyP = buildDestContextKey('console:owner', dP);
  const keyA2 = buildDestContextKey('console:owner', dA2);
  assert.equal(keyA, keyB, 'same-provider model switch A -> B preserves context per product rule');
  assert.notEqual(keyB, keyP, 'cross-provider switch openai-compat -> test-provider must isolate context key');
  assert.notEqual(keyA, keyP, 'A and plugin must isolate context key');
  assert.equal(keyA, keyA2, 'returning to A preserves A context key');

  const sidA = formatDestSessionId('console:owner', dA);
  const sidB = formatDestSessionId('console:owner', dB);
  const sidP = formatDestSessionId('console:owner', dP);
  assert.equal(sidA, sidB);
  assert.notEqual(sidB, sidP);

  // 2) Independent plugin works even when Lite is NOT configured!
  const dPNoLite = resolveEffectiveDestination(null, reg, { brainId: 'test-provider', model: 'fixture-other' });
  assert.equal(dPNoLite.kind, 'plugin');
  assert.equal(dPNoLite.brainId, 'test-provider');

  // 3) Disable plugin -> MUST resolve to `unavailable` (fail-closed, NEVER fallback to Lite even though liteCfg exists!)
  unregisterPlugin();
  const dDisabled = resolveEffectiveDestination(liteCfg, reg, { brainId: 'test-provider', model: 'fixture-other' });
  assert.equal(dDisabled.kind, 'unavailable', 'disabled explicit brain must fail closed instead of falling back to Lite');
  assert.equal(dDisabled.brainId, 'test-provider');

  // 4) Re-enable plugin -> self-recovers without changing user selection!
  reg.register({
    id: 'test-provider',
    label: 'Test Provider',
    tier: 1,
    pluginId: 'test-plugin',
    capabilities: { tier: 1, streaming: false, mcpTools: false, multimodalImage: false, kvPrefixSlotControl: false },
    create: () => ({
      id: 'test-provider',
      label: 'Test Provider',
      capabilities: { tier: 1, streaming: false, mcpTools: false, multimodalImage: false, kvPrefixSlotControl: false },
      health: async () => ({ ok: true, detail: 'ok' }),
      generate: async (r) => ({ ok: true, text: `plugin:${r.model}`, model: r.model || 'fixture-other' }),
    }),
  });
  const dRecovered = resolveEffectiveDestination(liteCfg, reg, { brainId: 'test-provider', model: 'fixture-other' });
  assert.equal(dRecovered.kind, 'plugin', 're-enabling plugin must self-recover');

  // Static contract check on fail-closed HTTP 503 response in send handler
  const chatSrc = fs.readFileSync(path.join(ROOT, 'plugins/chat/index.ts'), 'utf8');
  assert.match(chatSrc, /dest\.kind === 'unavailable'/);
  assert.match(chatSrc, /error: 'brain_not_registered'/);
  assert.match(chatSrc, /recorded: false/);
});
