// SPDX-License-Identifier: MIT
// Four-layer cognitive architecture module: Brain / Cerebellum / Persona / Personality.
// Formalizes ownership boundaries so DSH (or any replaceable Brain) never owns persona files.
// Zero external dependencies. Zero hardcoded personal names or secrets.

import fs from 'node:fs';
import path from 'node:path';
import { loadEntityPack, resolveActiveSlotId, normalizeEntityConfig } from './entity-pack.mjs';

export const COGNITIVE_SCHEMA = 'tars-cognitive-layers-v1';

/**
 * Compile a brain-agnostic context envelope from TARS-owned layers.
 * Any Brain (DSH SuperAgent, Lite OpenAI-compat, Codex, Gemini, local LLM)
 * consumes this envelope without needing to store persona files inside itself.
 */
export function buildBrainContextEnvelope({
  slotId = 'default',
  entityConfig = {},
  personaText = '',
  timeTag = '',
  timeNote = '',
  moodSummary = '',
  maxPersonaChars = 12000,
} = {}) {
  const cfg = normalizeEntityConfig(entityConfig);
  const rawPersona = String(personaText ?? '').trim();
  const clippedPersona = rawPersona.length > maxPersonaChars
    ? rawPersona.slice(0, maxPersonaChars)
    : rawPersona;

  const layers = {
    persona: {
      owner: 'tars_entity_slot',
      mutableByBrain: false,
      slotId,
      displayName: cfg.displayName,
      nicknames: cfg.nicknames,
      ownerLabel: cfg.ownerLabel,
      summary: cfg.personaSummary,
      cardText: clippedPersona,
      truncated: rawPersona.length > maxPersonaChars,
    },
    personality: {
      owner: 'tars_entity_slot',
      mutableByBrain: cfg.selfEditPolicy.enabled,
      evolvingNotes: cfg.evolvingNotes,
      customDates: cfg.customDates,
      moodSummary: String(moodSummary ?? '').trim().slice(0, 240),
    },
    cerebellum: {
      owner: 'tars_local_runtime',
      timeTag: String(timeTag ?? '').trim().slice(0, 80),
      timeNote: String(timeNote ?? '').trim().slice(0, 240),
      mustReplyKeywords: cfg.mustReplyKeywords,
      recommendedKeywords: cfg.recommendedKeywords,
    },
  };

  return {
    schema: COGNITIVE_SCHEMA,
    layers,
  };
}

/**
 * Resolve which file currently serves as the Persona Core source of truth.
 * Priority:
 *   1) Active TARS Entity Slot: user-data/saves/<slotId>/L1-self/persona.md (if present & substantive)
 *   2) Legacy DSH mirror: vivian/plugins/dsh-superagent-vivian/prompts/vivian-persona-core.md
 *   3) Active slot path even if empty/stub (so new installs create persona in TARS, never in DSH).
 */
export function resolvePersonaCoreOwnership(repoRoot, opts = {}) {
  const slotId = opts.slotId || resolveActiveSlotId(repoRoot, opts);
  const slotPersonaPath = path.join(repoRoot, 'user-data', 'saves', slotId, 'L1-self', 'persona.md');
  const legacyDshPath = path.join(
    repoRoot,
    'vivian',
    'plugins',
    'dsh-superagent-vivian',
    'prompts',
    'vivian-persona-core.md',
  );

  let slotChars = 0;
  let legacyChars = 0;
  try {
    if (fs.existsSync(slotPersonaPath)) slotChars = fs.readFileSync(slotPersonaPath, 'utf8').length;
  } catch {
    slotChars = 0;
  }
  try {
    if (fs.existsSync(legacyDshPath)) legacyChars = fs.readFileSync(legacyDshPath, 'utf8').length;
  } catch {
    legacyChars = 0;
  }

  // A stub <= 60 chars while a substantive legacy DSH persona exists flags a migration opportunity.
  const needsMigration = slotChars <= 60 && legacyChars > 60;
  const source = needsMigration ? 'legacy_dsh_fallback' : 'entity_slot';
  return {
    slotId,
    source,
    needsMigration,
    slotChars,
    legacyChars,
    activeRelativePath: path.relative(repoRoot, needsMigration ? legacyDshPath : slotPersonaPath).replaceAll('\\', '/'),
    slotRelativePath: path.relative(repoRoot, slotPersonaPath).replaceAll('\\', '/'),
    hasLegacyMirror: legacyChars > 0,
  };
}

/**
 * Return structured read-only status of all 4 cognitive layers for the Entity UI.
 * Never exposes secrets or absolute host paths.
 */
export function describeCognitiveArchitecture(repoRoot, opts = {}) {
  const pack = loadEntityPack(repoRoot, opts);
  const ownership = resolvePersonaCoreOwnership(repoRoot, { slotId: pack.slotId, ...opts });
  return {
    schema: COGNITIVE_SCHEMA,
    personaOwnership: ownership,
    layers: [
      {
        id: 'persona',
        label: '人设层',
        owner: ownership.source === 'entity_slot' ? 'TARS 实体槽位独占' : '待迁出（仍在 DSH 旧目录）',
        state: ownership.source === 'entity_slot' ? 'ok' : 'warn',
        detail: ownership.source === 'entity_slot'
          ? `${ownership.slotRelativePath}（${ownership.slotChars} 字）`
          : `槽位仅 ${ownership.slotChars} 字，旧 DSH 人设 ${ownership.legacyChars} 字待迁移`,
      },
      {
        id: 'personality',
        label: '人格层',
        owner: 'TARS 实体槽位 + 漂移闸',
        state: 'ok',
        detail: `情景 ${pack.stats.episodicCount} · 自记忆 ${pack.stats.selfMemoryCount} · 黑话 ${pack.stats.slangCount} · 演进 ${pack.config.evolvingNotes.length}`,
      },
      {
        id: 'cerebellum',
        label: '小脑层',
        owner: '本地门控 / 时间 / 节奏',
        state: 'ok',
        detail: `动态读触发词 ${pack.config.mustReplyKeywords.length} · 纪念日 ${pack.config.customDates.length}`,
      },
      {
        id: 'brain',
        label: '大脑层',
        owner: '可插拔引擎（不持有人设）',
        state: 'ok',
        detail: 'DSH / Lite / 任意 Agent 仅消费上下文包',
      },
    ],
  };
}
