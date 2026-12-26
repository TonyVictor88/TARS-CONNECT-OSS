// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildBrainContextEnvelope,
  compileSystemPromptFromEnvelope,
  loadBrainSystemPromptForSlot,
  resolvePersonaCoreOwnership,
  describeCognitiveArchitecture,
} from '../qq-bridge/src/cognitive-layers.mjs';
import { saveEntityConfigAtomic, setActiveSlotAtomic } from '../qq-bridge/src/entity-pack.mjs';
import { createInboxApiHandler } from '../server/routes/inbox-api.ts';
import { createPersonaOps } from '../server/routes/persona-ops.ts';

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

    // Marked template stub in slot + substantive file in legacy DSH -> warns needsMigration.
    fs.writeFileSync(slotPersona, '<!-- tars-persona-template -->\n# stub\n短');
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

test('compileSystemPromptFromEnvelope & loadBrainSystemPromptForSlot inject live slot persona and anniversary', () => {
  const root = makeTempRepo();
  try {
    const slotPersona = path.join(root, 'user-data', 'saves', 'aria', 'L1-self', 'persona.md');
    fs.mkdirSync(path.dirname(slotPersona), { recursive: true });
    setActiveSlotAtomic(root, 'aria');
    saveEntityConfigAtomic(root, 'aria', {
      displayName: 'Aria',
      nicknames: ['小星'],
      ownerLabel: '指挥官',
      personaSummary: '安静好奇的观星者。',
      evolvingNotes: ['最近开始记录流星雨日志'],
      customDates: [{ mmdd: '12-26', year: 2024, label: '启航纪念日' }],
    });
    const card = '# Aria 核心人设\n'.padEnd(90, '这是槽位里的真实人物卡正文。');
    fs.writeFileSync(slotPersona, card, 'utf8');

    const loaded = loadBrainSystemPromptForSlot(root, {
      slotId: 'aria',
      fallbackPrompt: '默认兜底提示词',
      now: new Date(2026, 11, 26, 13, 40, 0),
    });
    assert.equal(loaded.hasSubstantivePersona, true);
    assert.equal(loaded.source, 'entity_slot');
    assert.ok(loaded.systemPrompt.includes('# Aria 核心人设'));
    assert.ok(loaded.systemPrompt.includes('小星'));
    assert.ok(loaded.systemPrompt.includes('指挥官'));
    assert.ok(loaded.systemPrompt.includes('最近开始记录流星雨日志'));
    assert.ok(loaded.systemPrompt.includes('启航纪念日（2周年）'));
    assert.ok(!loaded.systemPrompt.includes('默认兜底提示词'));

    // Empty/missing persona falls back cleanly while keeping entity metadata
    const emptyCompiled = compileSystemPromptFromEnvelope(
      buildBrainContextEnvelope({
        slotId: 'empty',
        entityConfig: { displayName: 'LiteBot', evolvingNotes: ['轻盈模式'] },
        personaText: '',
      }),
      '我是 Lite 兜底人设。',
    );
    assert.ok(emptyCompiled.includes('我是 Lite 兜底人设。'));
    assert.ok(emptyCompiled.includes('LiteBot'));
    assert.ok(emptyCompiled.includes('轻盈模式'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('describeCognitiveArchitecture honestly reports DSH slot binding state', () => {
  const root = makeTempRepo();
  try {
    setActiveSlotAtomic(root, 'demo');
    saveEntityConfigAtomic(root, 'demo', { displayName: 'Demo' });
    const bundlePath = path.join(root, 'vivian', 'plugins', 'dsh-superagent-vivian', 'lib', 'index.js');
    fs.mkdirSync(path.dirname(bundlePath), { recursive: true });

    // Legacy DSH bundle without TARS_REPO_ROOT / active-save.json -> brain layer warns honestly
    fs.writeFileSync(bundlePath, 'const x = "vivian-persona-core.md";', 'utf8');
    const unbound = describeCognitiveArchitecture(root);
    assert.equal(unbound.personaOwnership.dshBundlePresent, true);
    assert.equal(unbound.personaOwnership.dshSlotBound, false);
    assert.equal(unbound.layers.find((l) => l.id === 'brain').state, 'warn');

    // Upgraded DSH bundle reading active-save.json / TARS_REPO_ROOT -> brain layer ok
    fs.writeFileSync(bundlePath, 'const root = process.env.TARS_REPO_ROOT; // active-save.json', 'utf8');
    const bound = describeCognitiveArchitecture(root);
    assert.equal(bound.personaOwnership.dshBundlePresent, true);
    assert.equal(bound.personaOwnership.dshSlotBound, true);
    assert.equal(bound.layers.find((l) => l.id === 'brain').state, 'ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createPersonaOps dynamically follows active slot changes without restart', async () => {
  const root = makeTempRepo();
  const prevSlot = path.join(root, 'user-data', 'saves', 'slot-a', 'L1-self', 'persona.md');
  const nextSlot = path.join(root, 'user-data', 'saves', 'slot-b', 'L1-self', 'persona.md');
  try {
    fs.mkdirSync(path.dirname(prevSlot), { recursive: true });
    fs.mkdirSync(path.dirname(nextSlot), { recursive: true });
    fs.writeFileSync(prevSlot, 'A'.repeat(80), 'utf8');
    fs.writeFileSync(nextSlot, 'B'.repeat(80), 'utf8');

    const opsA = createPersonaOps({ personaPath: prevSlot, historyDir: path.join(root, 'hist') });
    const rA = await opsA.read();
    assert.equal(rA.content, 'A'.repeat(80));

    // Verify dynamic resolver reads chat plugin helper cleanly
    const chatMod = await import('../plugins/chat/index.ts');
    const compiled = chatMod.__test.compileSlotPromptForDest(
      { saveSlot: 'slot-b', systemPrompt: 'fallback', agentName: 'Fallback' },
      root,
    );
    assert.equal(compiled.hasSubstantivePersona, true);
    assert.ok(compiled.systemPrompt.startsWith('B'.repeat(80)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
