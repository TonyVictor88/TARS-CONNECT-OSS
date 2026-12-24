import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { TarsSaveBus } from '../server/memory/tars-save.ts';
import { TarsMemoryEngine } from '../server/memory/tars-memory-engine.ts';
import { createSavesApiHandler } from '../server/routes/saves-api.ts';
import { deriveInstallMode, deriveRiskTier, loadRegistry } from '../server/plugins/registry.ts';
import { validateImportEntry } from '../server/plugins/runtime.ts';

const OWNER = { channel: 'console', roomType: 'owner_private', isOwner: true };

function mockJsonReq(method, payload) {
  const raw = JSON.stringify(payload ?? {});
  const req = Readable.from([Buffer.from(raw, 'utf8')]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function mockRes() {
  let status = 200;
  let body = '';
  return {
    writeHead(s) { status = s; },
    setHeader() {},
    end(chunk) { body += chunk ? String(chunk) : ''; },
    get status() { return status; },
    json() { return JSON.parse(body); },
  };
}

test('v0.4.3: TarsMemoryEngine.search records citations only when opted in', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-v043-cite-'));
  try {
    const bus = new TarsSaveBus(tmp);
    bus.createSlot({ slotId: 'slot1', agentName: 'Vivian' });
    const engine = new TarsMemoryEngine(bus);
    const e = await engine.remember('slot1', {
      scope: 'owner_private',
      content: '主人周末喜欢听黑胶唱片',
      tags: ['音乐'],
      caller: OWNER,
    });

    const pure = await engine.search('slot1', { query: '黑胶唱片', caller: OWNER });
    assert.equal(pure.hits.length, 1);
    assert.equal(pure.hits[0].entry.citeCount ?? 0, 0);

    const cited = await engine.search('slot1', { query: '黑胶唱片', caller: OWNER, recordCitations: true });
    assert.equal(cited.hits.length, 1);
    const after = await engine.search('slot1', { query: '黑胶唱片', caller: OWNER });
    assert.equal(after.hits[0].entry.id, e.id);
    assert.equal(after.hits[0].entry.citeCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v0.4.3: /api/saves/cite and /api/saves/idle-compact work end-to-end', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-v043-api-'));
  try {
    const bus = new TarsSaveBus(tmp);
    bus.createSlot({ slotId: 'slot1', agentName: 'Vivian' });
    const entry = bus.remember('slot1', {
      scope: 'owner_private',
      content: '喜欢在雨夜打单机 RPG',
      tags: ['游戏'],
      caller: OWNER,
    });
    const handler = createSavesApiHandler({
      savesRoot: tmp,
      activeSlotFile: path.join(tmp, 'active.json'),
    });

    const resCite = mockRes();
    assert.equal(await handler(mockJsonReq('POST', { slotId: 'slot1', entryIds: [entry.id] }), resCite, '/api/saves/cite'), true);
    assert.equal(resCite.status, 200);
    assert.equal(resCite.json().updated, 1);

    const now = Date.now();
    const resIdle = mockRes();
    const handled = await handler(mockJsonReq('POST', {
      slotId: 'slot1',
      sessions: [
        { sessionId: 'fresh', lastActivityAt: now - 60_000, contextTokens: 80_000, contextWindow: 100_000, currentSeq: 5 },
        { sessionId: 'idle-high', lastActivityAt: now - 45 * 60_000, contextTokens: 75_000, contextWindow: 100_000, currentSeq: 12 },
      ],
    }), resIdle, '/api/saves/idle-compact');
    assert.equal(handled, true);
    assert.equal(resIdle.status, 200);
    const outcomes = resIdle.json().outcomes;
    assert.equal(outcomes[0].status, 'skipped_not_idle');
    assert.equal(outcomes[1].status, 'snapshot_only');
    assert.equal(outcomes[1].afterTokens, null);
    assert.equal(outcomes[1].note, 'runtime_compactor_unbound');
    assert.equal(resIdle.json().compacted, false);
    const snapCountAfterFirst = bus.listSnapshots('slot1').length;
    assert.ok(snapCountAfterFirst >= 1, 'phase-1 snapshot must exist');

    // Replaying identical (slotId, sessionId, currentSeq) must NOT create duplicate snapshots.
    const resReplay = mockRes();
    await handler(mockJsonReq('POST', {
      slotId: 'slot1',
      sessions: [
        { sessionId: 'idle-high', lastActivityAt: now - 45 * 60_000, contextTokens: 75_000, contextWindow: 100_000, currentSeq: 12 },
      ],
    }), resReplay, '/api/saves/idle-compact');
    assert.equal(resReplay.status, 200);
    assert.equal(resReplay.json().outcomes[0].status, 'snapshot_only');
    assert.equal(bus.listSnapshots('slot1').length, snapCountAfterFirst);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v0.4.3: registry installMode/riskTier are complete and tts/archive pass strict ZIP import whitelist', () => {
  const reg = loadRegistry();
  assert.ok(reg.plugins.length >= 14);
  for (const p of reg.plugins) {
    assert.ok(['direct', 'bundled', 'protected'].includes(deriveInstallMode(p)), `bad installMode for ${p.id}`);
    assert.ok(['low', 'medium', 'high'].includes(p.riskTier ?? deriveRiskTier(p.permissions)), `bad riskTier for ${p.id}`);
  }
  const byId = new Map(reg.plugins.map((p) => [p.id, p]));
  assert.equal(byId.get('contract')?.installMode, 'protected');
  assert.equal(byId.get('see')?.installMode, 'bundled');
  assert.equal(byId.get('wd-tagger')?.installMode, 'bundled');
  assert.equal(byId.get('vivian')?.installMode, 'bundled');
  assert.equal(byId.get('tts')?.installMode, 'direct');
  assert.equal(byId.get('archive')?.installMode, 'direct');

  // Verify every single file inside tts/ and archive/ passes validateImportEntry() with zero whitelist weakening!
  // Core release packages intentionally omit plugins/tts, so validate present plugins and verify
  // the strict whitelist contract via a synthetic assets/*.css fixture when tts is absent.
  const root = path.resolve(import.meta.dirname, '..');
  let checkedDirs = 0;
  for (const pluginId of ['tts', 'archive']) {
    const dir = path.join(root, 'plugins', pluginId);
    if (!fs.existsSync(dir)) continue;
    checkedDirs += 1;
    const walk = (cur) => {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) { walk(full); continue; }
        const rel = path.relative(dir, full).replace(/\\/g, '/');
        const verdict = validateImportEntry(rel, fs.readFileSync(full));
        assert.equal(verdict.ok, true, `${pluginId}/${rel} rejected: ${JSON.stringify(verdict)}`);
      }
    };
    walk(dir);
    assert.match(fs.readFileSync(path.join(dir, 'ui.js'), 'utf8'), new RegExp(`/plugins/${pluginId}/assets/${pluginId}\\.css`));
  }
  assert.ok(checkedDirs >= 1, 'at least archive plugin must exist');
  const synthVerdict = validateImportEntry('assets/sample.css', Buffer.from('.a{color:inherit}', 'utf8'));
  assert.equal(synthVerdict.ok, true);
});
