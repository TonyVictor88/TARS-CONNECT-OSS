// SPDX-License-Identifier: MIT
// Regression tests covering all 9 findings from the v0.4.10 / main independent retest.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TarsSaveBus } from '../server/memory/tars-save.ts';
import {
  saveEntityConfigAtomic,
  applyEntitySelfUpdate,
  resolvePendingEntityProposal,
  listEntitySlots,
} from '../server/core/entity-pack.mjs';
import {
  loadKnowledgeStoreStrict,
  createKnowledgeResearchQueue,
} from '../server/core/chat-knowledge.js';
import {
  resolveSlotKnowledgePaths,
  recordUnresolvedMeme,
  dismissUnresolvedMeme,
  runIdleKnowledgePatrol,
  upsertActiveSlotKnowledge,
  importLegacyKnowledgeToSlot,
} from '../server/core/knowledge-inspector.mjs';
import { normalizeAwarenessState } from '../server/data/local/low-power.ts';
import { loadActivityPolicyWithMeta } from '../server/routes/activity-policy-api.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function makeTempRoot(t, prefix = 'tars-v0410-fix-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('#01 core server/routes and core plugins have zero static qq-bridge imports', () => {
  const mustBeDecoupled = [
    'server/routes/inbox-api.ts',
    'server/routes/persona-ops.ts',
    'server/cli.ts',
    'plugins/knowledge/index.ts',
  ];
  for (const rel of mustBeDecoupled) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(!/from\s+['"][^'"]*qq-bridge\/src\//.test(src), `${rel} must not statically import qq-bridge/src/`);
    assert.ok(!/import\(['"][^'"]*qq-bridge\/src\//.test(src), `${rel} must not dynamically import qq-bridge/src/`);
  }
  const entitySrc = fs.readFileSync(path.join(REPO_ROOT, 'plugins/entity/index.ts'), 'utf8');
  assert.ok(!/^\s*import\s+.*from\s+['"][^'"]*qq-bridge\/src\//m.test(entitySrc), 'plugins/entity/index.ts must not statically import qq-bridge/src/');
});

test('#02 pack-release and registry/index.json include entity and knowledge', () => {
  const packSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/pack-release.mjs'), 'utf8');
  assert.match(packSrc, /'entity'/);
  assert.match(packSrc, /'knowledge'/);
  const reg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'registry/index.json'), 'utf8'));
  const ids = new Set((reg.plugins || []).map((p) => p.id));
  assert.ok(ids.has('entity'), 'registry/index.json must include entity');
  assert.ok(ids.has('knowledge'), 'registry/index.json must include knowledge');
  const coreDefaultEnabled = [
    'overview', 'chat', 'entity', 'knowledge', 'archive', 'gate',
    'marketplace', 'plugins', 'settings', 'contract', 'guardian', 'low-power',
  ];
  for (const id of coreDefaultEnabled) {
    const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugins', id, 'manifest.json'), 'utf8'));
    assert.equal(manifest.defaultEnabled, true, `plugins/${id}/manifest.json must set defaultEnabled: true`);
  }
});

test('#03 ensureSlot initializes uninitialized default slot without clobbering entity.json', (t) => {
  const root = makeTempRoot(t);
  const savesRoot = path.join(root, 'user-data', 'saves');
  saveEntityConfigAtomic(root, 'default', { displayName: 'TestAgent', personaSummary: 'Calm helper' });
  const beforeList = listEntitySlots(root);
  assert.equal(beforeList[0].initialized, false);

  const bus = new TarsSaveBus(savesRoot);
  assert.equal(bus.hasSlot('default'), false);
  bus.ensureSlot({ slotId: 'default', agentName: 'TestAgent', personaText: 'Calm helper' });
  assert.equal(bus.hasSlot('default'), true);

  const afterList = listEntitySlots(root);
  assert.equal(afterList[0].initialized, true);
  const snap = bus.createSnapshot('default', 'after-entity-init');
  assert.ok(snap.snapshotId.startsWith('snap-'));
});

test('#04 snapshot restore removes optional files recorded as absent', (t) => {
  const root = makeTempRoot(t);
  const savesRoot = path.join(root, 'user-data', 'saves');
  const bus = new TarsSaveBus(savesRoot);
  bus.createSlot({ slotId: 's1', agentName: 'Bot', personaText: 'v1' });
  const early = bus.createSnapshot('s1', 'before-entity');
  assert.ok(Array.isArray(early.absentOptionalFiles));
  assert.ok(early.absentOptionalFiles.includes('entity.json'));
  assert.ok(early.absentOptionalFiles.includes('knowledge.json'));

  saveEntityConfigAtomic(root, 's1', { displayName: 'Bot', personaSummary: 'added later' });
  upsertActiveSlotKnowledge(root, {
    term: 'testterm',
    kind: 'meme',
    scope: 'global',
    status: 'verified',
    meaning: 'test meaning',
    sources: ['owner:manual'],
  }, { slotId: 's1' });

  const entityPath = path.join(savesRoot, 's1', 'entity.json');
  const kbPath = path.join(savesRoot, 's1', 'knowledge.json');
  assert.equal(fs.existsSync(entityPath), true);
  assert.equal(fs.existsSync(kbPath), true);

  const restored = bus.restoreSnapshot('s1', early.snapshotId);
  assert.ok(restored.removedFiles.includes('entity.json'));
  assert.ok(restored.removedFiles.includes('knowledge.json'));
  assert.equal(fs.existsSync(entityPath), false);
  assert.equal(fs.existsSync(kbPath), false);
});

test('#04b resolvePendingEntityProposal keeps pending proposal when entity write fails', (t) => {
  const root = makeTempRoot(t);
  saveEntityConfigAtomic(root, 's2', {
    displayName: 'Bot',
    personaSummary: 'initial',
    selfEditPolicy: { enabled: true, maxAutoDriftScore: 10 },
  });
  const res = applyEntitySelfUpdate(root, {
    personaSummary: 'completely different dramatic rewrite with many new traits and rules for testing drift',
  }, { slotId: 's2' });
  assert.equal(res.verdict, 'pending_review');
  const pendingId = res.proposalId;
  const entityFile = path.join(root, 'user-data', 'saves', 's2', 'entity.json');
  const origRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(to) === entityFile) {
      const e = new Error('EBUSY fixture');
      e.code = 'EBUSY';
      throw e;
    }
    return origRename(from, to);
  };
  try {
    assert.throws(() => resolvePendingEntityProposal(root, 's2', pendingId, 'approve'), /EBUSY/);
  } finally {
    fs.renameSync = origRename;
  }
  const pendingList = JSON.parse(fs.readFileSync(path.join(root, 'user-data', 'saves', 's2', 'entity-pending.json'), 'utf8'));
  assert.equal(pendingList.length, 1, 'pending proposal must remain intact after failed write');
  assert.equal(pendingList[0].id, pendingId);

  const retry = resolvePendingEntityProposal(root, 's2', pendingId, 'approve');
  assert.equal(retry.ok, true);
});

test('#05 runIdleKnowledgePatrol preserves concurrent add and does not re-open dismissed item', async (t) => {
  const root = makeTempRoot(t);
  const paths = resolveSlotKnowledgePaths(root, { slotId: 'p1' });
  const r1 = recordUnresolvedMeme(paths.unresolvedPath, { term: 'alpha_meme', roomKey: 'global' });
  assert.equal(r1.ok, true);

  await runIdleKnowledgePatrol(root, {
    slotId: 'p1',
    apply: true,
    maxLookups: 2,
    lookupFn: async (term) => {
      assert.equal(term, 'alpha_meme');
      dismissUnresolvedMeme(paths.unresolvedPath, r1.item.id, { note: 'owner dismissed mid-flight' });
      recordUnresolvedMeme(paths.unresolvedPath, { term: 'beta_new', roomKey: 'global' });
      return { hit: true, meaning: 'should not re-open', sources: ['gengwiki'] };
    },
  });

  const finalData = JSON.parse(fs.readFileSync(paths.unresolvedPath, 'utf8'));
  const alpha = finalData.items.find((it) => it.term === 'alpha_meme');
  const beta = finalData.items.find((it) => it.term === 'beta_new');
  assert.equal(alpha.status, 'dismissed');
  assert.ok(beta, 'concurrently added item must survive patrol');
  assert.equal(beta.status, 'open');
});

test('#06 research queue drops result when slot or generation changes during async lookup', async () => {
  let active = { slotId: 'slotA', generation: '1' };
  const saved = [];
  const dropped = [];
  const queue = createKnowledgeResearchQueue({
    captureContext: () => ({ ...active }),
    getStore: () => ({ schema: 'tars-chat-knowledge-v1', updatedAt: Date.now(), entries: [] }),
    saveStore: (store, ctx) => saved.push({ store, ctx }),
    queryGengWiki: async () => {
      active = { slotId: 'slotB', generation: '1' };
      return { hit: true, meaning: 'from slotA lookup', sources: ['gengwiki'] };
    },
    onDropped: (info) => dropped.push(info),
  });
  queue.enqueue('crossslot', { scope: 'global' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(saved.length, 0);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].reason, 'slot_changed');
});

test('#07 corrupt knowledge.json fails closed and repeat legacy import skips owner entries', (t) => {
  const root = makeTempRoot(t);
  const paths = resolveSlotKnowledgePaths(root, { slotId: 'c1' });
  fs.mkdirSync(path.dirname(paths.knowledgePath), { recursive: true });
  const badContent = '{broken json';
  fs.writeFileSync(paths.knowledgePath, badContent, 'utf8');

  const strict = loadKnowledgeStoreStrict(paths.knowledgePath);
  assert.equal(strict.ok, false);
  assert.equal(strict.error, 'knowledge_json_corrupt');

  const up = upsertActiveSlotKnowledge(root, {
    term: 'newterm',
    kind: 'meme',
    scope: 'global',
    status: 'verified',
    meaning: 'valid',
    sources: ['owner:manual'],
  }, { slotId: 'c1' });
  assert.equal(up.ok, false);
  assert.equal(up.error, 'knowledge_json_corrupt');
  assert.equal(fs.readFileSync(paths.knowledgePath, 'utf8'), badContent);

  // Repeat legacy import must never clobber owner-edited meaning.
  const paths2 = resolveSlotKnowledgePaths(root, { slotId: 'c2' });
  fs.mkdirSync(path.dirname(paths2.legacyKnowledgePath), { recursive: true });
  fs.writeFileSync(paths2.legacyKnowledgePath, JSON.stringify({
    schema: 'tars-chat-knowledge-v1',
    updatedAt: Date.now(),
    entries: [{
      id: 'leg-1',
      kind: 'meme',
      scope: 'global',
      term: 'shared_term',
      meaning: 'stale legacy text',
      sources: ['gengwiki'],
      status: 'verified',
    }],
  }), 'utf8');
  upsertActiveSlotKnowledge(root, {
    id: 'leg-1',
    kind: 'meme',
    scope: 'global',
    term: 'shared_term',
    meaning: 'fresh owner definition',
    sources: ['owner:manual'],
    status: 'verified',
  }, { slotId: 'c2' });

  const imp = importLegacyKnowledgeToSlot(root, { slotId: 'c2', includeSlang: false });
  assert.equal(imp.ok, true);
  assert.equal(imp.importedFromChatKnowledge, 0);
  assert.equal(imp.skippedExisting, 1);
  const after = JSON.parse(fs.readFileSync(paths2.knowledgePath, 'utf8'));
  assert.equal(after.entries[0].meaning, 'fresh owner definition');
});

test('#08 normalizeAwarenessState preserves appliedRevision, lastDecisionAt, and lastDecisionReason', () => {
  const aw = normalizeAwarenessState({
    gear: 'ambient',
    gearPolicy: 'auto',
    appliedRevision: 7,
    lastDecisionAt: 1700000000000,
    lastDecisionReason: 'cooldown',
  });
  assert.equal(aw.appliedRevision, 7);
  assert.equal(aw.lastDecisionAt, 1700000000000);
  assert.equal(aw.lastDecisionReason, 'cooldown');

  const empty = normalizeAwarenessState({ gear: 'ambient', appliedRevision: null });
  assert.equal(empty.appliedRevision, null);
  assert.equal(empty.lastDecisionAt, null);
  assert.equal(empty.lastDecisionReason, null);
});

test('#09 legacy v0.4.6 localDefault=realtime is clamped to normal with migrationNotice', (t) => {
  const root = makeTempRoot(t);
  const policyFile = path.join(root, 'activity-policy.json');
  fs.writeFileSync(policyFile, JSON.stringify({
    schema: 'tars-activity-policy-v1',
    revision: 3,
    updatedAt: Date.now(),
    localDefault: 'realtime',
    cloudDefault: 'quiet',
    overrides: {
      local: {
        owner_private: { level: 'realtime', expiresAt: null },
      },
      cloud: {},
    },
  }), 'utf8');

  const loaded = loadActivityPolicyWithMeta(policyFile);
  assert.equal(loaded.legacyRealtimeMigrated, true);
  assert.ok(loaded.migrationNotice);
  assert.equal(loaded.policy.localDefault, 'normal');
  assert.equal(loaded.policy.overrides.local.owner_private.level, 'normal');
});
