// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildBrainContextEnvelope,
  resolvePersonaCoreOwnership,
  describeCognitiveArchitecture,
} from '../qq-bridge/src/cognitive-layers.mjs';
import { saveEntityConfigAtomic, setActiveSlotAtomic } from '../qq-bridge/src/entity-pack.mjs';
import { createInboxApiHandler } from '../server/routes/inbox-api.ts';

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tars-cog-test-'));
}

test('buildBrainContextEnvelope cleanly separates persona, personality, and cerebellum', () => {
  const env = buildBrainContextEnvelope({
    slotId: 'demo',
    entityConfig: {
      displayName: 'Nova',
      nicknames: ['小星'],
      mustReplyKeywords: ['Nova'],
      customDates: [{ mmdd: '04-02', year: 2026, label: '建档日' }],
      personaSummary: '安静好奇。',
      evolvingNotes: ['最近喜欢整理知识'],
    },
    personaText: '# Nova\n这里是核心人物卡正文。',
    timeTag: '12-25 周五 21:00（晚上·圣诞节）',
    timeNote: '现在 2026-12-25 周五 21:00',
    moodSummary: '平静偏开心',
  });
  assert.equal(env.schema, 'tars-cognitive-layers-v1');
  assert.equal(env.layers.persona.owner, 'tars_entity_slot');
  assert.equal(env.layers.persona.mutableByBrain, false);
  assert.equal(env.layers.personality.owner, 'tars_entity_slot');
  assert.equal(env.layers.personality.mutableByBrain, true);
  assert.equal(env.layers.cerebellum.owner, 'tars_local_runtime');
  assert.deepEqual(env.layers.cerebellum.mustReplyKeywords, ['Nova']);
});

test('resolvePersonaCoreOwnership detects legacy DSH fallback vs TARS slot ownership', () => {
  const root = makeTempRepo();
  try {
    const slotPersona = path.join(root, 'user-data', 'saves', 'demo', 'L1-self', 'persona.md');
    const legacyPersona = path.join(root, 'vivian', 'plugins', 'dsh-superagent-vivian', 'prompts', 'vivian-persona-core.md');
    fs.mkdirSync(path.dirname(slotPersona), { recursive: true });
    fs.mkdirSync(path.dirname(legacyPersona), { recursive: true });
    setActiveSlotAtomic(root, 'demo');
    saveEntityConfigAtomic(root, 'demo', { displayName: 'Demo' });

    // Stub in slot + substantive file in legacy DSH -> warns needsMigration.
    fs.writeFileSync(slotPersona, '# stub\n短');
    fs.writeFileSync(legacyPersona, '核心人物卡内容。'.repeat(20));
    const before = resolvePersonaCoreOwnership(root);
    assert.equal(before.source, 'legacy_dsh_fallback');
    assert.equal(before.needsMigration, true);
    const archBefore = describeCognitiveArchitecture(root);
    assert.equal(archBefore.layers.find((l) => l.id === 'persona').state, 'warn');

    // Substantive persona migrated to TARS slot -> TARS owns it!
    fs.writeFileSync(slotPersona, '核心人物卡内容。'.repeat(25));
    const after = resolvePersonaCoreOwnership(root);
    assert.equal(after.source, 'entity_slot');
    assert.equal(after.needsMigration, false);
    const archAfter = describeCognitiveArchitecture(root);
    assert.equal(archAfter.layers.find((l) => l.id === 'persona').state, 'ok');
    assert.equal(archAfter.layers.length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createInboxApiHandler aggregates pending approvals across sources', async () => {
  const root = makeTempRepo();
  try {
    setActiveSlotAtomic(root, 'demo');
    const handler = createInboxApiHandler({
      repoRoot: root,
      getEntityPendingCount: () => 2,
      getQuarantinePendingCount: () => 1,
      getDiscoveryPendingCount: async () => 3,
    });
    let status = 0;
    let body = '';
    const res = {
      writeHead(s) { status = s; },
      end(b) { body = String(b || ''); },
    };
    const handled = await handler({ method: 'GET' }, res, '/api/inbox/pending');
    assert.equal(handled, true);
    assert.equal(status, 200);
    const json = JSON.parse(body);
    assert.equal(json.ok, true);
    assert.equal(json.total, 6);
    assert.equal(json.items.length, 3);
    assert.equal(json.items[0].hash, '#entity');
    assert.equal(json.items[1].hash, '#archive');
    assert.equal(json.items[2].hash, '#overview');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
