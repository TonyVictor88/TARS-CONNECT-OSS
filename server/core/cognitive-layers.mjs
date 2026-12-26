// SPDX-License-Identifier: MIT
// Four-layer cognitive architecture module: Brain / Cerebellum / Persona / Personality.
// Formalizes ownership boundaries so DSH (or any replaceable Brain) never owns persona files.
// Zero external dependencies. Zero hardcoded personal names or secrets.

import fs from 'node:fs';
import path from 'node:path';
import { loadEntityPack, resolveActiveSlotId, normalizeEntityConfig } from './entity-pack.mjs';

export const COGNITIVE_SCHEMA = 'tars-cognitive-layers-v1';

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/**
 * Pure local time & anniversary formatter (zero qq-bridge imports so Core flavor stays clean).
 */
export function formatLocalTimeContext(customDates = [], now = new Date()) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = d.getFullYear();
  const mm = pad(d.getMonth() + 1);
  const dd = pad(d.getDate());
  const hh = pad(d.getHours());
  const min = pad(d.getMinutes());
  const mmdd = `${mm}-${dd}`;
  const wk = WEEKDAYS_ZH[d.getDay()] || '';

  const hits = [];
  for (const item of Array.isArray(customDates) ? customDates : []) {
    if (!item || typeof item !== 'object') continue;
    if (String(item.mmdd || '').trim() !== mmdd) continue;
    const label = String(item.label || '').trim();
    if (!label) continue;
    const y = Number(item.year);
    if (Number.isInteger(y) && y > 1900 && y <= yyyy) {
      const years = yyyy - y;
      hits.push(years > 0 ? `${label}（${years}周年）` : label);
    } else {
      hits.push(label);
    }
  }

  const timeTag = hits.length > 0
    ? `${mmdd} ${wk} ${hh}:${min}（${hits.join('、')}）`
    : `${mmdd} ${wk} ${hh}:${min}`;
  const timeNote = hits.length > 0
    ? `现在 ${yyyy}-${mmdd} ${wk} ${hh}:${min}，今天是：${hits.join('、')}。`
    : `现在 ${yyyy}-${mmdd} ${wk} ${hh}:${min}。`;
  return { timeTag, timeNote, anniversaries: hits };
}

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
 * Compile a unified system prompt string from a Brain Context Envelope.
 * Pure function: zero I/O, zero hardcoded personal names or secrets.
 */
export function compileSystemPromptFromEnvelope(envelope, fallbackPrompt = '') {
  const layers = envelope && typeof envelope === 'object' ? (envelope.layers || {}) : {};
  const persona = layers.persona || {};
  const personality = layers.personality || {};
  const cerebellum = layers.cerebellum || {};

  const fallback = String(fallbackPrompt ?? '').trim();
  const baseCard = String(persona.cardText ?? '').trim();
  const displayName = String(persona.displayName ?? '').trim();
  const mainBlock = baseCard
    || fallback
    || `你是 ${displayName || 'AI 伙伴'}，一个自然、真诚、简练的本地优先 AI 伙伴。`;

  const sections = [mainBlock];

  const metaLines = [];
  if (displayName) metaLines.push(`· 角色名：${displayName}`);
  const nicknames = Array.isArray(persona.nicknames) ? persona.nicknames.filter(Boolean) : [];
  if (nicknames.length > 0) metaLines.push(`· 昵称 / 别名：${nicknames.join('、')}`);
  const ownerLabel = String(persona.ownerLabel ?? '').trim();
  if (ownerLabel) metaLines.push(`· 主人称呼：${ownerLabel}`);
  const summary = String(persona.summary ?? '').trim();
  if (summary) metaLines.push(`· 性格摘要：${summary}`);
  if (metaLines.length > 0) {
    sections.push(`【实体身份元信息】\n${metaLines.join('\n')}`);
  }

  const evoLines = [];
  const notes = Array.isArray(personality.evolvingNotes) ? personality.evolvingNotes.filter(Boolean) : [];
  for (const n of notes) evoLines.push(`· ${String(n).trim()}`);
  const moodSummary = String(personality.moodSummary ?? '').trim();
  if (moodSummary) evoLines.push(`· 当前情绪状态：${moodSummary}`);
  if (evoLines.length > 0) {
    sections.push(`【近期人格演进与状态】\n${evoLines.join('\n')}`);
  }

  const timeNote = String(cerebellum.timeNote ?? '').trim();
  const timeTag = String(cerebellum.timeTag ?? '').trim();
  if (timeNote || timeTag) {
    sections.push(`【当前时间感知】\n${timeNote || timeTag}`);
  }

  return sections.join('\n\n').trim();
}

export const PERSONA_TEMPLATE_MARKER = '<!-- tars-persona-template -->';
const AUTO_STUB_RE = /^#\s+[^\r\n]+\r?\n+\s*##\s*身份\r?\n+本地优先的 AI 伙伴[。.]?\s*$/;

/**
 * Return true only for empty content or an auto-generated placeholder stub.
 * Any explicit user-saved non-empty short persona card returns false (substantive).
 */
export function isPersonaTemplatePlaceholder(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return true;
  if (trimmed.includes(PERSONA_TEMPLATE_MARKER)) return true;
  return AUTO_STUB_RE.test(trimmed);
}

/**
 * Resolve which file currently serves as the Persona Core source of truth.
 * Priority:
 *   1) Active TARS Entity Slot: user-data/saves/<slotId>/L1-self/persona.md (if non-placeholder)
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

  let slotRaw = '';
  let legacyRaw = '';
  try {
    if (fs.existsSync(slotPersonaPath)) slotRaw = fs.readFileSync(slotPersonaPath, 'utf8');
  } catch {
    slotRaw = '';
  }
  try {
    if (fs.existsSync(legacyDshPath)) legacyRaw = fs.readFileSync(legacyDshPath, 'utf8');
  } catch {
    legacyRaw = '';
  }

  const slotChars = slotRaw.length;
  const legacyChars = legacyRaw.length;
  const slotIsPlaceholder = isPersonaTemplatePlaceholder(slotRaw);
  const legacyHasBody = !isPersonaTemplatePlaceholder(legacyRaw);

  const needsMigration = slotIsPlaceholder && legacyHasBody;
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
 * Load the active entity slot's persona card, identity metadata, evolving notes, and
 * time context, compiling them into a single brain-agnostic envelope + systemPrompt.
 */
export function loadBrainSystemPromptForSlot(repoRoot, opts = {}) {
  const pack = loadEntityPack(repoRoot, opts);
  const ownership = resolvePersonaCoreOwnership(repoRoot, { slotId: pack.slotId, ...opts });
  const personaPath = path.join(repoRoot, ownership.activeRelativePath);
  let rawPersona = '';
  try {
    if (fs.existsSync(personaPath)) {
      rawPersona = fs.readFileSync(personaPath, 'utf8').trim();
    }
  } catch {
    rawPersona = '';
  }
  const hasSubstantivePersona = rawPersona.length > 0 && !isPersonaTemplatePlaceholder(rawPersona);
  const personaText = hasSubstantivePersona
    ? rawPersona
    : (opts.fallbackPrompt ? '' : rawPersona);

  const timeCtx = formatLocalTimeContext(pack.config.customDates, opts.now);
  const envelope = buildBrainContextEnvelope({
    slotId: pack.slotId,
    entityConfig: pack.config,
    personaText,
    timeTag: opts.timeTag ?? timeCtx.timeTag,
    timeNote: opts.timeNote ?? timeCtx.timeNote,
    moodSummary: opts.moodSummary ?? '',
    maxPersonaChars: opts.maxPersonaChars ?? 12000,
  });
  const systemPrompt = compileSystemPromptFromEnvelope(envelope, opts.fallbackPrompt || '');
  return {
    slotId: pack.slotId,
    source: ownership.source,
    personaPath: ownership.activeRelativePath,
    hasSubstantivePersona,
    entityConfig: pack.config,
    envelope,
    systemPrompt,
  };
}

/**
 * Detect whether a local DSH SuperAgent bundle exists and whether its built runtime
 * reads directly from the active TARS entity slot.
 */
function inspectDshSlotBinding(repoRoot) {
  const bundlePath = path.join(repoRoot, 'vivian', 'plugins', 'dsh-superagent-vivian', 'lib', 'index.js');
  if (!fs.existsSync(bundlePath)) {
    return { dshBundlePresent: false, dshSlotBound: true };
  }
  try {
    const code = fs.readFileSync(bundlePath, 'utf8');
    const bound = /TARS_REPO_ROOT|active-save\.json/.test(code);
    return { dshBundlePresent: true, dshSlotBound: bound };
  } catch {
    return { dshBundlePresent: true, dshSlotBound: false };
  }
}

/**
 * Return structured read-only status of all 4 cognitive layers for the Entity UI.
 * Never exposes secrets or absolute host paths.
 */
export function describeCognitiveArchitecture(repoRoot, opts = {}) {
  const pack = loadEntityPack(repoRoot, opts);
  const ownership = resolvePersonaCoreOwnership(repoRoot, { slotId: pack.slotId, ...opts });
  const binding = inspectDshSlotBinding(repoRoot);
  return {
    schema: COGNITIVE_SCHEMA,
    personaOwnership: {
      ...ownership,
      ...binding,
    },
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
        owner: binding.dshSlotBound ? '可插拔引擎（不持有人设）' : 'DSH 旧插件仍读本地镜像',
        state: binding.dshSlotBound ? 'ok' : 'warn',
        detail: binding.dshSlotBound
          ? 'DSH / Lite / 任意大脑插件均从 TARS 实体槽位实时读取人设与上下文包'
          : '检测到 DSH 插件尚未直连 TARS 实体槽位，请构建/更新 dsh-superagent-vivian',
      },
    ],
  };
}
