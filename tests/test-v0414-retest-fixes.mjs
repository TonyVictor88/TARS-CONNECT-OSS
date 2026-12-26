// SPDX-License-Identifier: MIT
// Regression tests for independent v0.4.13 retest findings (413-01 .. 413-04).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  isPersonaTemplatePlaceholder,
  loadBrainSystemPromptForSlot,
  PERSONA_TEMPLATE_MARKER,
  resolvePersonaCoreOwnership,
} from '../server/core/cognitive-layers.mjs';
import { createPersonaOps } from '../server/routes/persona-ops.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function writeFile(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

test('413-02: short user-saved persona cards (42/60/61 chars) are respected; template stubs still flag migration', () => {
  assert.equal(isPersonaTemplatePlaceholder(''), true);
  assert.equal(isPersonaTemplatePlaceholder(`${PERSONA_TEMPLATE_MARKER}\n# 小助手\n\n## 身份\n本地优先的 AI 伙伴。\n`), true);
  assert.equal(isPersonaTemplatePlaceholder('# 伙伴\n\n## 身份\n本地优先的 AI 伙伴。'), true);

  const short42 = '你是冷静细腻的夜间搭档，说话简洁温暖，记得用户喜欢喝热美式。'.padEnd(42, '。');
  const short60 = '你是冷静细腻的夜间搭档，说话简洁温暖，记得用户喜欢喝热美式。'.padEnd(60, '。');
  const short61 = '你是冷静细腻的夜间搭档，说话简洁温暖，记得用户喜欢喝热美式。'.padEnd(61, '。');
  assert.equal(short42.length, 42);
  assert.equal(short60.length, 60);
  assert.equal(short61.length, 61);
  assert.equal(isPersonaTemplatePlaceholder(short42), false);
  assert.equal(isPersonaTemplatePlaceholder(short60), false);
  assert.equal(isPersonaTemplatePlaceholder(short61), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-413-02-'));
  try {
    writeFile(path.join(tmp, 'user-data', 'saves', 'active.json'), JSON.stringify({ slotId: 'slot-a' }));
    writeFile(path.join(tmp, 'user-data', 'saves', 'slot-a', 'entity.json'), JSON.stringify({ displayName: 'TestChar' }));
    writeFile(path.join(tmp, 'user-data', 'saves', 'slot-a', 'L1-self', 'persona.md'), short42);
    writeFile(
      path.join(tmp, 'vivian', 'plugins', 'dsh-superagent-vivian', 'prompts', 'vivian-persona-core.md'),
      'LEGACY_DSH_BODY '.repeat(10),
    );

    const own = resolvePersonaCoreOwnership(tmp, { slotId: 'slot-a' });
    assert.equal(own.source, 'entity_slot');
    assert.equal(own.needsMigration, false);

    const compiled = loadBrainSystemPromptForSlot(tmp, { slotId: 'slot-a', fallbackPrompt: 'FALLBACK_SENTINEL' });
    assert.equal(compiled.hasSubstantivePersona, true);
    assert.ok(compiled.systemPrompt.includes('夜间搭档'), 'short persona must reach compiled systemPrompt');
    assert.equal(compiled.systemPrompt.includes('FALLBACK_SENTINEL'), false);

    // Template stub falls back to legacy DSH migration
    writeFile(
      path.join(tmp, 'user-data', 'saves', 'slot-a', 'L1-self', 'persona.md'),
      `${PERSONA_TEMPLATE_MARKER}\n# TestChar\n\n## 身份\n本地优先的 AI 伙伴。\n`,
    );
    const stubOwn = resolvePersonaCoreOwnership(tmp, { slotId: 'slot-a' });
    assert.equal(stubOwn.source, 'legacy_dsh_fallback');
    assert.equal(stubOwn.needsMigration, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('413-01: persona-ops revision & slot guards block stale drafts and cross-slot writes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-413-01-'));
  try {
    const personaPath = path.join(tmp, 'persona.md');
    const historyDir = path.join(tmp, 'history');
    let t = 1_766_000_000_000;
    const ops = createPersonaOps({ personaPath, historyDir, keep: 10, now: () => new Date((t += 2000)) });

    const r0 = await ops.read();
    assert.equal(r0.ok, true);
    assert.equal(r0.revision, 'empty');

    const s1 = await ops.save('Slot A version 1 persona body', { expectedSlotId: r0.slotId, expectedRevision: r0.revision });
    assert.equal(s1.ok, true);
    assert.ok(s1.revision && s1.revision !== 'empty');

    // Stale slot guard rejects without touching disk
    const badSlot = await ops.save('Cross-slot overwrite attempt', { expectedSlotId: 'other-slot' });
    assert.equal(badSlot.ok, false);
    assert.equal(badSlot.error, 'slot_mismatch');

    // Stale revision guard rejects without touching disk
    const badRev = await ops.save('Stale draft overwrite attempt', { expectedRevision: 'deadbeef00000000' });
    assert.equal(badRev.ok, false);
    assert.equal(badRev.error, 'revision_conflict');

    const stillV1 = await ops.read();
    assert.equal(stillV1.content, 'Slot A version 1 persona body');

    // Valid save v2 produces backup snapshot, rollback restores v1
    const s2 = await ops.save('Slot A version 2 persona body', { expectedRevision: s1.revision });
    assert.equal(s2.ok, true);
    assert.ok(s2.snapshot);

    const badRb = await ops.rollback(s2.snapshot, { expectedRevision: 'deadbeef00000000' });
    assert.equal(badRb.ok, false);
    assert.equal(badRb.error, 'revision_conflict');

    const rb = await ops.rollback(s2.snapshot, { expectedRevision: s2.revision });
    assert.equal(rb.ok, true);
    const afterRb = await ops.read();
    assert.equal(afterRb.content, 'Slot A version 1 persona body');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('413-03 & 413-04: overview hero accurately reflects unconfigured/corrupt brains and ignores non-QQ adapters', () => {
  const src = fs.readFileSync(path.join(ROOT, 'plugins', 'overview', 'ui.js'), 'utf8');
  const extract = (name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `missing ${name}`);
    let pDepth = 0;
    let closeParen = -1;
    for (let j = src.indexOf('(', start); j < src.length; j += 1) {
      if (src[j] === '(') pDepth += 1;
      else if (src[j] === ')') {
        pDepth -= 1;
        if (pDepth === 0) {
          closeParen = j;
          break;
        }
      }
    }
    assert.ok(closeParen > start, `unclosed params for ${name}`);
    let depth = 0;
    let i = src.indexOf('{', closeParen);
    for (; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`unclosed ${name}`);
  };

  const sandbox = vm.createContext({
    isCoreService: (s) => s.tier === 'core' || s.id === 'bridge' || s.id === 'snowluma' || s.id === 'dsh-web',
    isCoreVariantFromPlugins: (plSum) => Boolean(plSum && plSum.hasBridgePlugin === false),
  });
  vm.runInContext(
    `${extract('detectInstallMode')}\n${extract('deriveOverviewHero')}`,
    sandbox,
  );

  // 413-04: non-QQ third-party adapter alone MUST still classify as core
  const thirdPartyOnly = {
    items: [
      { id: 'chat', enabled: true, topologyRole: 'runtime' },
      { id: 'custom-discord', enabled: true, topologyRole: 'adapter' },
      { id: 'bridge', enabled: false, topologyRole: 'adapter' },
      { id: 'snowluma', enabled: false, topologyRole: 'runtime' },
    ],
  };
  assert.equal(sandbox.detectInstallMode(thirdPartyOnly), 'core');
  assert.equal(sandbox.detectInstallMode({ items: [{ id: 'bridge', enabled: true, topologyRole: 'adapter' }] }), 'full');

  const coreServices = [{ id: 'panel', label: '面板', state: 'ok', tier: 'core' }];

  // 413-03: unconfigured fresh core MUST NOT say ready
  const unconfigured = sandbox.deriveOverviewHero({
    services: coreServices,
    summary: { ok: 1, total: 1 },
    plSum: { total: 10, enabled: 10, hasBridgePlugin: false },
    installMode: 'core',
    chatState: { mode: 'offline', liteConfigured: false, brainAvailable: false },
  });
  assert.equal(unconfigured.verdictState, 'degraded');
  assert.match(unconfigured.title, /尚未配置对话模型/);
  assert.equal(unconfigured.primaryAction.hash, '#help/quick');

  // 413-03: corrupt brain selection MUST show error + redirect to #chat
  const corrupt = sandbox.deriveOverviewHero({
    services: coreServices,
    summary: { ok: 1, total: 1 },
    plSum: { total: 10, enabled: 10, hasBridgePlugin: false },
    installMode: 'core',
    chatState: { mode: 'offline', liteConfigured: true, brainAvailable: false, selectionError: 'invalid_json' },
  });
  assert.equal(corrupt.verdictState, 'down');
  assert.match(corrupt.title, /大脑选择配置损坏/);
  assert.equal(corrupt.primaryAction.hash, '#chat');

  // 413-03: probe window (chatState === null) MUST NOT claim ready
  const probing = sandbox.deriveOverviewHero({
    services: coreServices,
    summary: { ok: 1, total: 1 },
    plSum: { total: 10, enabled: 10, hasBridgePlugin: false },
    installMode: 'core',
    chatState: null,
  });
  assert.equal(probing.verdictState, 'degraded');
  assert.match(probing.title, /正在探测/);

  // Normal working Lite shows ready
  const ready = sandbox.deriveOverviewHero({
    services: coreServices,
    summary: { ok: 1, total: 1 },
    plSum: { total: 10, enabled: 10, hasBridgePlugin: false },
    installMode: 'core',
    chatState: { mode: 'lite', liteConfigured: true, brainAvailable: true, activeBrainId: 'openai-compat' },
  });
  assert.equal(ready.verdictState, 'ok');
  assert.match(ready.title, /Lite 无桥直连就绪/);
});
