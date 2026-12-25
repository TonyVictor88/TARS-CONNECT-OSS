// SPDX-License-Identifier: MIT
// Pure single-source Entity Pack schema, sanitizer, and slot loader.
// Stores each user's character identity (display name, nicknames, reply keywords,
// custom dates, persona digest) inside the mounted .tars-save slot:
//   <repoRoot>/user-data/saves/<slotId>/entity.json
// Upgrades replace code only; user-data/saves/<slotId>/ is never overwritten.
// Zero external dependencies. Zero hardcoded personal names or secrets.

import fs from 'node:fs';
import path from 'node:path';

export const ENTITY_SCHEMA = 'tars-entity-v1';
export const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MMDD_RE = /^(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const CTRL_RE = /[\u0000-\u001f\u007f]+/g;

export const DEFAULT_ENTITY_CONFIG = Object.freeze({
  schema: ENTITY_SCHEMA,
  displayName: '',
  nicknames: Object.freeze([]),
  mustReplyKeywords: Object.freeze([]),
  recommendedKeywords: Object.freeze([]),
  customDates: Object.freeze([]),
  personaSummary: '',
  ownerLabel: '主人',
});

function cleanLine(value, maxLen = 48) {
  return String(value ?? '').replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function cleanStringList(raw, maxItems = 24, maxLen = 32) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const s = cleanLine(item, maxLen);
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function cleanCustomDates(raw, maxItems = 32) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const mmdd = cleanLine(item.mmdd, 5);
    const label = cleanLine(item.label, 24);
    if (!MMDD_RE.test(mmdd) || !label) continue;
    const key = `${mmdd}:${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ mmdd, label });
    if (out.length >= maxItems) break;
  }
  return out;
}

export function isValidSlotId(slotId) {
  return typeof slotId === 'string' && SLOT_ID_RE.test(slotId);
}

export function assertInsideDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('entity_path_escape');
  }
}

export function normalizeEntityConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    schema: ENTITY_SCHEMA,
    displayName: cleanLine(src.displayName, 32),
    nicknames: cleanStringList(src.nicknames, 20, 24),
    mustReplyKeywords: cleanStringList(src.mustReplyKeywords, 24, 32),
    recommendedKeywords: cleanStringList(src.recommendedKeywords, 24, 32),
    customDates: cleanCustomDates(src.customDates, 32),
    personaSummary: cleanLine(src.personaSummary, 240),
    ownerLabel: cleanLine(src.ownerLabel, 16) || '主人',
  };
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function getSavesRoot(repoRoot, opts = {}) {
  return opts.savesRoot || path.join(repoRoot, 'user-data', 'saves');
}

export function getActiveSlotFile(repoRoot, opts = {}) {
  return opts.activeSlotFile || path.join(repoRoot, 'runtime', 'active-save.json');
}

export function resolveActiveSlotId(repoRoot, opts = {}) {
  const data = readJsonSafe(getActiveSlotFile(repoRoot, opts));
  const id = typeof data?.slotId === 'string' ? data.slotId.trim() : '';
  return isValidSlotId(id) ? id : 'default';
}

function countArrayEntries(filePath, keys = ['entries', 'items']) {
  const data = readJsonSafe(filePath);
  if (Array.isArray(data)) return data.length;
  if (!data || typeof data !== 'object') return 0;
  for (const k of keys) {
    if (Array.isArray(data[k])) return data[k].length;
  }
  return 0;
}

function statSlotAssets(slotDir, repoRoot) {
  const personaPath = path.join(slotDir, 'L1-self', 'persona.md');
  let personaChars = 0;
  let personaUpdatedAt = null;
  try {
    if (fs.existsSync(personaPath)) {
      personaChars = fs.readFileSync(personaPath, 'utf8').length;
      personaUpdatedAt = fs.statSync(personaPath).mtimeMs;
    }
  } catch {
    personaChars = 0;
  }

  const episodicCount = countArrayEntries(path.join(slotDir, 'L2-episodic', 'entries.json'));
  const socialNotesCount = countArrayEntries(path.join(slotDir, 'L3-social', 'notes.json'));
  const blackboardCount = countArrayEntries(path.join(slotDir, 'L4-blackboard', 'events.json'));

  // Bridge state counts (read-only fallback when slot doesn't host its own copy yet).
  const selfMemSlot = path.join(slotDir, 'self-memory.json');
  const selfMemBridge = path.join(repoRoot, 'qq-bridge', 'state', 'vivian-self-memory.json');
  const selfMemoryCount = fs.existsSync(selfMemSlot)
    ? countArrayEntries(selfMemSlot)
    : countArrayEntries(selfMemBridge);

  const slangSlot = path.join(slotDir, 'slang.json');
  const slangBridge = path.join(repoRoot, 'qq-bridge', 'state', 'slang.json');
  const slangCount = fs.existsSync(slangSlot)
    ? countArrayEntries(slangSlot, ['entries', 'items', 'terms'])
    : countArrayEntries(slangBridge, ['entries', 'items', 'terms']);

  let skillsCount = 0;
  const skillsDir = path.join(slotDir, 'skills');
  const fallbackSkills = path.join(repoRoot, 'qq-bridge', 'state', 'skills.json');
  try {
    if (fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory()) {
      skillsCount = fs.readdirSync(skillsDir).filter((n) => !n.startsWith('.')).length;
    } else if (fs.existsSync(fallbackSkills)) {
      skillsCount = countArrayEntries(fallbackSkills, ['skills', 'entries', 'items']);
    }
  } catch {
    skillsCount = 0;
  }

  return {
    hasPersona: personaChars > 0,
    personaChars,
    personaUpdatedAt,
    episodicCount,
    socialNotesCount,
    blackboardCount,
    selfMemoryCount,
    slangCount,
    skillsCount,
    relativePath: path.relative(repoRoot, slotDir).replaceAll('\\', '/'),
  };
}

export function loadEntityPack(repoRoot, opts = {}) {
  const savesRoot = getSavesRoot(repoRoot, opts);
  const slotId = isValidSlotId(opts.slotId) ? opts.slotId : resolveActiveSlotId(repoRoot, opts);
  const slotDir = path.join(savesRoot, slotId);
  assertInsideDir(savesRoot, slotDir);
  const entityFile = path.join(slotDir, 'entity.json');
  const raw = readJsonSafe(entityFile);
  const config = normalizeEntityConfig(raw);
  const stats = statSlotAssets(slotDir, repoRoot);
  return {
    slotId,
    exists: fs.existsSync(slotDir),
    hasEntityFile: raw !== null,
    config,
    stats,
  };
}

export function listEntitySlots(repoRoot, opts = {}) {
  const savesRoot = getSavesRoot(repoRoot, opts);
  const activeSlotId = resolveActiveSlotId(repoRoot, opts);
  let names = [];
  try {
    if (fs.existsSync(savesRoot)) {
      names = fs.readdirSync(savesRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && isValidSlotId(d.name))
        .map((d) => d.name)
        .sort();
    }
  } catch {
    names = [];
  }
  if (!names.includes(activeSlotId) && isValidSlotId(activeSlotId)) {
    names.unshift(activeSlotId);
  }
  return names.map((id) => {
    const slotDir = path.join(savesRoot, id);
    const raw = readJsonSafe(path.join(slotDir, 'entity.json'));
    const cfg = normalizeEntityConfig(raw);
    const manifest = readJsonSafe(path.join(slotDir, 'save.manifest.json'))
      || readJsonSafe(path.join(slotDir, 'manifest.json'));
    const displayName = cfg.displayName || cleanLine(manifest?.agentName, 32) || id;
    const stats = statSlotAssets(slotDir, repoRoot);
    return {
      slotId: id,
      displayName,
      isActive: id === activeSlotId,
      hasEntityFile: raw !== null,
      hasPersona: stats.hasPersona,
      episodicCount: stats.episodicCount,
    };
  });
}

export function saveEntityConfigAtomic(repoRoot, slotId, rawConfig, opts = {}) {
  if (!isValidSlotId(slotId)) throw new Error('invalid_slot_id');
  const savesRoot = getSavesRoot(repoRoot, opts);
  const slotDir = path.join(savesRoot, slotId);
  assertInsideDir(savesRoot, slotDir);
  const normalized = normalizeEntityConfig(rawConfig);
  const entityFile = path.join(slotDir, 'entity.json');
  fs.mkdirSync(slotDir, { recursive: true });
  const tmp = `${entityFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const payload = JSON.stringify({ ...normalized, updatedAt: Date.now() }, null, 2) + '\n';
  fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, entityFile);
  return normalized;
}

export function setActiveSlotAtomic(repoRoot, slotId, opts = {}) {
  if (!isValidSlotId(slotId)) throw new Error('invalid_slot_id');
  const activeFile = getActiveSlotFile(repoRoot, opts);
  fs.mkdirSync(path.dirname(activeFile), { recursive: true });
  const tmp = `${activeFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify({ slotId, updatedAt: Date.now() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, activeFile);
  return slotId;
}

export function buildEntityIdentityLine(entityConfig) {
  const cfg = normalizeEntityConfig(entityConfig);
  if (!cfg.displayName) {
    return '你是谁：以当前角色卡/人设为准，被 @ 或被叫到配置里的昵称就是叫你。别报模型名；被叫别的外号也不用认，笑一下、顺手换个话题，或者直接不接都行，不必为这个专门演一段。';
  }
  const alias = cfg.nicknames.length > 0 ? `（也叫「${cfg.nicknames.join('」「')}」）` : '';
  const summary = cfg.personaSummary ? ` ${cfg.personaSummary}` : '';
  return `你是谁：${cfg.displayName}${alias}。被 @ 或被叫到你的名字/昵称就是叫你。${summary}别报模型名；被叫别的外号也不用认，笑一下、顺手换个话题，或者直接不接都行，不必为这个专门演一段。`;
}
