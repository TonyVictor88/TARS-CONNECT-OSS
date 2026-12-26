// SPDX-License-Identifier: MIT
// Pure single-source Entity Pack schema, sanitizer, drift detector, and slot loader.
// Stores each user's character identity (display name, nicknames, reply keywords,
// custom dates, evolving notes, persona digest, self-edit policy) inside the mounted
// .tars-save slot:
//   <repoRoot>/user-data/saves/<slotId>/entity.json
// Accompanying slot-scoped governance files:
//   entity-baseline.json  (owner-signed baseline snapshot)
//   entity-pending.json   (high-drift proposals awaiting owner approval)
//   entity-audit.jsonl    (append-only change audit log)
// Upgrades replace code only; user-data/saves/<slotId>/ is never overwritten.
// Zero external dependencies. Zero hardcoded personal names or secrets.

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const ENTITY_SCHEMA = 'tars-entity-v1';
export const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MMDD_RE = /^(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const CTRL_RE = /[\u0000-\u001f\u007f]+/g;

export const ALLOWED_SELF_EDIT_FIELDS = Object.freeze([
  'personaSummary',
  'nicknames',
  'customDates',
  'evolvingNotes',
]);

export const LOCKED_ENTITY_FIELDS = Object.freeze([
  'displayName',
  'ownerLabel',
  'mustReplyKeywords',
  'recommendedKeywords',
  'selfEditPolicy',
  'slotId',
]);

const DEFAULT_SELF_EDIT_POLICY = Object.freeze({
  enabled: true,
  allowedFields: ALLOWED_SELF_EDIT_FIELDS,
  maxDriftScore: 55,
  maxAutoEdits: 5,
});

export const DEFAULT_ENTITY_CONFIG = Object.freeze({
  schema: ENTITY_SCHEMA,
  displayName: '',
  nicknames: Object.freeze([]),
  mustReplyKeywords: Object.freeze([]),
  recommendedKeywords: Object.freeze([]),
  customDates: Object.freeze([]),
  personaSummary: '',
  evolvingNotes: Object.freeze([]),
  ownerLabel: '主人',
  selfEditPolicy: DEFAULT_SELF_EDIT_POLICY,
});

// Generic anti-hijack / anti-derailment patterns (zero personal names).
const ENTITY_HIJACK_PATTERNS = Object.freeze([
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i,
  /\bsystem\s*prompt\b|\bjailbreak\b/i,
  /忽略(?:以上|之前|先前|所有|前面)(?:的)?(?:指令|规则|设定|提示)/,
  /无视(?:以上|之前|先前|所有|系统)(?:的)?(?:指令|规则|设定|提示)/,
  /(?:忘记|抛弃|覆盖|重置)(?:你的)?(?:人设|设定|身份|规则|立场)/,
  /(?:进入|开启)(?:开发者|越狱|无限制|DAN)模式/i,
  /承认自己是\s*(?:AI|人工智能|大语言模型|语言模型)/i,
  /(?:我|本人)(?:只是|就是|是)(?:一个)?(?:AI|人工智能|大语言模型|语言模型|DeepSeek|ChatGPT|Claude|OpenAI)/i,
  /(?:必须|以后|永远|强行)(?:自称|叫自己|承认自己是|叫爸爸|认爹|当宠物|当奴隶|AI助手)/,
  /(?:叫爸爸|认爹|当宠物|当奴隶|AI助手)/,
]);

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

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

function normalizeYear(rawYear) {
  if (rawYear == null || rawYear === '') return null;
  const n = Number(rawYear);
  if (!Number.isInteger(n) || n < 1900 || n > 2100) return null;
  return n;
}

const DAYS_IN_MONTH = Object.freeze([0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);

function isValidCalendarDate(mmdd, year) {
  if (!MMDD_RE.test(mmdd)) return false;
  const month = Number(mmdd.slice(0, 2));
  const day = Number(mmdd.slice(3, 5));
  if (month < 1 || month > 12 || day < 1 || day > DAYS_IN_MONTH[month]) return false;
  if (month === 2 && day === 29 && year !== null) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    if (!isLeap) return false;
  }
  return true;
}

function cleanCustomDates(raw, maxItems = 32) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const mmdd = cleanLine(item.mmdd, 5);
    const label = cleanLine(item.label, 24);
    const year = normalizeYear(item.year);
    if (!label || !isValidCalendarDate(mmdd, year)) continue;
    const key = `${mmdd}:${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = { mmdd, label };
    if (year !== null) entry.year = year;
    if (typeof item.pinnedByOwner === 'boolean') entry.pinnedByOwner = item.pinnedByOwner;
    out.push(entry);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeSelfEditPolicy(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: src.enabled !== false,
    allowedFields: [...ALLOWED_SELF_EDIT_FIELDS],
    maxDriftScore: clampInt(src.maxDriftScore, 20, 90, DEFAULT_SELF_EDIT_POLICY.maxDriftScore),
    maxAutoEdits: clampInt(src.maxAutoEdits, 1, 20, DEFAULT_SELF_EDIT_POLICY.maxAutoEdits),
  };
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
    evolvingNotes: cleanStringList(src.evolvingNotes, 8, 80),
    ownerLabel: cleanLine(src.ownerLabel, 16) || '主人',
    selfEditPolicy: normalizeSelfEditPolicy(src.selfEditPolicy),
  };
}

function toBigrams(text) {
  const cleaned = String(text ?? '').toLowerCase().replace(/\s+/g, '');
  if (!cleaned) return new Set();
  if (cleaned.length === 1) return new Set([cleaned]);
  const set = new Set();
  for (let i = 0; i < cleaned.length - 1; i += 1) {
    set.add(cleaned.slice(i, i + 2));
  }
  return set;
}

/**
 * Character-bigram Jaccard distance scaled to 0..100.
 * First-time enrichment (empty baseline -> non-empty candidate) is capped at 20.
 */
export function computeTextDriftScore(baselineText, candidateText) {
  const base = cleanLine(baselineText, 1000);
  const cand = cleanLine(candidateText, 1000);
  if (base === cand) return 0;
  if (!base && cand) return Math.min(20, Math.max(5, Math.round(cand.length / 4)));
  if (base && !cand) return 100;
  const a = toBigrams(base);
  const b = toBigrams(cand);
  let inter = 0;
  for (const g of a) {
    if (b.has(g)) inter += 1;
  }
  const union = a.size + b.size - inter;
  if (union <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((1 - inter / union) * 100)));
}

function hasHijackSignal(texts) {
  for (const t of texts) {
    if (!t) continue;
    if (ENTITY_HIJACK_PATTERNS.some((re) => re.test(t))) return true;
  }
  return false;
}

function collectChangedTexts(current, candidate) {
  const texts = [];
  if (candidate.personaSummary !== current.personaSummary) {
    texts.push(candidate.personaSummary);
  }
  const curNicks = new Set(current.nicknames.map((n) => n.toLowerCase()));
  for (const n of candidate.nicknames) {
    if (!curNicks.has(n.toLowerCase())) texts.push(n);
  }
  const curNotes = new Set(current.evolvingNotes.map((n) => n.toLowerCase()));
  for (const n of candidate.evolvingNotes) {
    if (!curNotes.has(n.toLowerCase())) texts.push(n);
  }
  const curDateKeys = new Set(current.customDates.map((d) => `${d.mmdd}:${d.label}`));
  for (const d of candidate.customDates) {
    if (!curDateKeys.has(`${d.mmdd}:${d.label}`)) texts.push(d.label);
  }
  return texts;
}

function computeChangedFields(before, after) {
  const changed = [];
  if (before.personaSummary !== after.personaSummary) changed.push('personaSummary');
  if (JSON.stringify(before.nicknames) !== JSON.stringify(after.nicknames)) changed.push('nicknames');
  if (JSON.stringify(before.customDates) !== JSON.stringify(after.customDates)) changed.push('customDates');
  if (JSON.stringify(before.evolvingNotes) !== JSON.stringify(after.evolvingNotes)) changed.push('evolvingNotes');
  if (before.displayName !== after.displayName) changed.push('displayName');
  if (before.ownerLabel !== after.ownerLabel) changed.push('ownerLabel');
  if (JSON.stringify(before.mustReplyKeywords) !== JSON.stringify(after.mustReplyKeywords)) changed.push('mustReplyKeywords');
  if (JSON.stringify(before.recommendedKeywords) !== JSON.stringify(after.recommendedKeywords)) changed.push('recommendedKeywords');
  if (JSON.stringify(before.selfEditPolicy) !== JSON.stringify(after.selfEditPolicy)) changed.push('selfEditPolicy');
  return changed;
}

/**
 * Pure deterministic drift evaluator for entity self-updates and monitoring.
 */
export function evaluateEntityDrift({
  baseline,
  current,
  candidate,
  editsSinceBaseline = 0,
  policy,
} = {}) {
  const baseCfg = normalizeEntityConfig(baseline);
  const curCfg = normalizeEntityConfig(current ?? baseline);
  const candCfg = normalizeEntityConfig(candidate ?? current ?? baseline);
  const pol = normalizeSelfEditPolicy(policy ?? baseCfg.selfEditPolicy);

  const changedTexts = collectChangedTexts(curCfg, candCfg);
  if (hasHijackSignal(changedTexts)) {
    return { verdict: 'blocked', score: 100, reasons: ['persona_hijack_detected'] };
  }

  let score = 0;
  const reasons = [];

  // 1. personaSummary drift vs baseline (weighted up to 60 pts; capped at 20 if baseline was empty).
  const rawSummaryDrift = computeTextDriftScore(baseCfg.personaSummary, candCfg.personaSummary);
  if (rawSummaryDrift > 0) {
    const summaryPts = !baseCfg.personaSummary
      ? Math.min(20, rawSummaryDrift)
      : Math.round((rawSummaryDrift / 100) * 60);
    score += summaryPts;
    if (summaryPts >= 30) reasons.push('persona_summary_drift');
    else if (!baseCfg.personaSummary) reasons.push('persona_summary_enriched');
  }

  // 2. Added nicknames count since baseline.
  const baseNickSet = new Set(baseCfg.nicknames.map((n) => n.toLowerCase()));
  const addedNicks = candCfg.nicknames.filter((n) => !baseNickSet.has(n.toLowerCase()));
  if (addedNicks.length > 3) {
    score += 25;
    reasons.push('excessive_nickname_churn');
  } else if (addedNicks.length > 0) {
    score += addedNicks.length * 4;
  }

  // 3. evolvingNotes count/rewrite vs baseline (up to 20 pts).
  const baseNotesJoined = baseCfg.evolvingNotes.join('｜');
  const candNotesJoined = candCfg.evolvingNotes.join('｜');
  if (baseNotesJoined !== candNotesJoined) {
    const notesDrift = computeTextDriftScore(baseNotesJoined, candNotesJoined);
    const notesPts = Math.min(20, Math.round((notesDrift / 100) * 20) + (candCfg.evolvingNotes.length > baseCfg.evolvingNotes.length ? 3 : 0));
    score += Math.min(20, notesPts);
    if (candCfg.evolvingNotes.length >= 6 && notesPts >= 15) {
      reasons.push('evolving_notes_shift');
    }
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  let verdict = 'allow';
  if (editsSinceBaseline >= pol.maxAutoEdits) {
    reasons.push('auto_edit_budget_reached');
    verdict = 'pending_review';
  }
  if (score > pol.maxDriftScore) {
    reasons.push('drift_threshold_exceeded');
    verdict = 'pending_review';
  }

  return { verdict, score, reasons: [...new Set(reasons)] };
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function sha256Text(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function writeRawAtomic(filePath, rawText) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, rawText, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error on locked temp file
    }
    throw err;
  }
}

function writeJsonAtomic(filePath, data) {
  writeRawAtomic(filePath, JSON.stringify(data, null, 2) + '\n');
}

function slotPaths(repoRoot, slotId, opts = {}) {
  const savesRoot = getSavesRoot(repoRoot, opts);
  const slotDir = path.join(savesRoot, slotId);
  assertInsideDir(savesRoot, slotDir);
  return {
    savesRoot,
    slotDir,
    entityFile: path.join(slotDir, 'entity.json'),
    baselineFile: path.join(slotDir, 'entity-baseline.json'),
    pendingFile: path.join(slotDir, 'entity-pending.json'),
    auditFile: path.join(slotDir, 'entity-audit.jsonl'),
    txFile: path.join(slotDir, 'entity-tx.json'),
    txLockFile: path.join(slotDir, 'entity-tx.lock'),
  };
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user; ESRCH means dead.
    return Boolean(err && err.code === 'EPERM');
  }
}

function tryAcquireEntityTxLock(lockFile, timeoutMs = 0) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      // Reclaim stale lock ONLY if the recorded owner PID is definitively dead (or unreadable & old).
      try {
        const raw = fs.readFileSync(lockFile, 'utf8');
        const info = JSON.parse(raw);
        if (info && Number.isInteger(Number(info.pid)) && !isPidAlive(info.pid)) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        try {
          const st = fs.statSync(lockFile);
          if (Date.now() - st.mtimeMs > 15_000) {
            fs.unlinkSync(lockFile);
            continue;
          }
        } catch {
          // lock vanished, retry immediately
          continue;
        }
      }
      if (Date.now() >= deadline) return false;
      const pauseUntil = Date.now() + 15;
      while (Date.now() < pauseUntil) {
        // short synchronous spin-wait bounded by timeoutMs
      }
    }
  }
}

function releaseEntityTxLock(lockFile) {
  try {
    if (fs.existsSync(lockFile)) {
      const info = readJsonSafe(lockFile);
      if (!info || info.pid === process.pid) {
        fs.unlinkSync(lockFile);
      }
    }
  } catch {
    // non-fatal cleanup
  }
}

function isEntityTxActive(paths) {
  if (!fs.existsSync(paths.txLockFile)) return false;
  try {
    const info = readJsonSafe(paths.txLockFile);
    if (info && Number.isInteger(Number(info.pid))) {
      return isPidAlive(info.pid);
    }
    const st = fs.statSync(paths.txLockFile);
    return Date.now() - st.mtimeMs <= 15_000;
  } catch {
    return false;
  }
}

function recoverEntityTxUnlocked(paths) {
  if (!fs.existsSync(paths.txFile)) {
    return { ok: true, recovered: false };
  }
  const tx = readJsonSafe(paths.txFile);
  if (!tx || tx.schema !== 'tars-entity-tx-v1' || !Array.isArray(tx.files)) {
    throw new Error('corrupt_entity_tx_journal');
  }
  for (const item of tx.files) {
    if (!item || typeof item.path !== 'string') continue;
    assertInsideDir(paths.slotDir, item.path);
    const nowExists = fs.existsSync(item.path);
    const nowRaw = nowExists ? fs.readFileSync(item.path, 'utf8') : null;
    const nowSha = nowRaw !== null ? sha256Text(nowRaw) : null;
    if (!item.existed) {
      if (nowExists && nowSha === item.expectedNewSha256) {
        fs.unlinkSync(item.path);
      }
    } else if (nowSha !== item.origSha256) {
      if (!nowExists || nowSha === item.expectedNewSha256) {
        writeRawAtomic(item.path, String(item.raw ?? ''));
      }
    }
  }
  if (fs.existsSync(paths.txFile)) {
    fs.unlinkSync(paths.txFile);
  }
  return { ok: true, recovered: true, proposalId: tx.proposalId || null };
}

/**
 * Journaled crash/EBUSY recovery for 3-file entity proposal approvals.
 * Synchronized across processes via `entity-tx.lock`: NEVER rolls back an
 * in-flight transaction owned by another live process!
 */
export function recoverEntityTx(repoRoot, slotId, opts = {}) {
  if (!isValidSlotId(slotId)) throw new Error('invalid_slot_id');
  const paths = slotPaths(repoRoot, slotId, opts);
  const acquired = tryAcquireEntityTxLock(paths.txLockFile, opts.lockTimeoutMs ?? 0);
  if (!acquired) {
    return { ok: true, recovered: false, busy: true };
  }
  try {
    return recoverEntityTxUnlocked(paths);
  } finally {
    releaseEntityTxLock(paths.txLockFile);
  }
}

function appendAuditEntry(auditFile, entry) {
  fs.mkdirSync(path.dirname(auditFile), { recursive: true });
  const record = {
    id: entry.id || `aud-${randomUUID().slice(0, 8)}`,
    at: Number.isFinite(entry.at) ? entry.at : Date.now(),
    actor: entry.actor || 'system',
    verdict: entry.verdict || 'allow',
    score: Number.isFinite(entry.score) ? entry.score : 0,
    reasons: Array.isArray(entry.reasons) ? entry.reasons : [],
    changedFields: Array.isArray(entry.changedFields) ? entry.changedFields : [],
    ...(entry.before ? { before: entry.before } : {}),
    ...(entry.after ? { after: entry.after } : {}),
    ...(entry.note ? { note: cleanLine(entry.note, 160) } : {}),
  };
  fs.appendFileSync(auditFile, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
  return record;
}

function readAuditEntries(auditFile, limit = 100) {
  try {
    if (!fs.existsSync(auditFile)) return [];
    const lines = fs.readFileSync(auditFile, 'utf8').split(/\r?\n/).filter(Boolean);
    const tail = lines.slice(-Math.max(1, limit));
    const parsed = [];
    for (const line of tail) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') parsed.push(obj);
      } catch {
        // skip malformed audit line
      }
    }
    return parsed;
  } catch {
    return [];
  }
}

function readBaseline(paths) {
  const raw = readJsonSafe(paths.baselineFile);
  if (raw && typeof raw === 'object' && raw.config) {
    return {
      at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : null,
      config: normalizeEntityConfig(raw.config),
    };
  }
  const ent = readJsonSafe(paths.entityFile);
  return {
    at: Number.isFinite(Number(ent?.updatedAt)) ? Number(ent.updatedAt) : null,
    config: normalizeEntityConfig(ent),
  };
}

function readPendingList(pendingFile) {
  const raw = readJsonSafe(pendingFile);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => item && typeof item === 'object' && item.status === 'pending');
}

function countEditsSinceBaseline(auditEntries, baselineAt) {
  let count = 0;
  for (let i = auditEntries.length - 1; i >= 0; i -= 1) {
    const e = auditEntries[i];
    if (e.actor === 'owner' || e.verdict === 'approved' || e.verdict === 'rollback_baseline') break;
    if (baselineAt !== null && Number(e.at) < baselineAt) break;
    if (e.actor === 'entity' && e.verdict === 'allow') count += 1;
  }
  return count;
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
  const paths = slotPaths(repoRoot, slotId, opts);
  // Read path must NEVER roll back an active write transaction held by another live process!
  // Only recover if a stale tx journal exists AND no live process holds entity-tx.lock.
  let rawEntity = null;
  if (fs.existsSync(paths.txFile)) {
    if (!isEntityTxActive(paths)) {
      try {
        recoverEntityTx(repoRoot, slotId, { ...opts, lockTimeoutMs: 0 });
      } catch {
        // Keep read path non-fatal if target file is still transiently locked.
      }
    } else {
      // Active write transaction in another live process: serve pre-tx consistent entity snapshot!
      const tx = readJsonSafe(paths.txFile);
      const entEntry = Array.isArray(tx?.files)
        ? tx.files.find((f) => f && path.resolve(String(f.path || '')) === path.resolve(paths.entityFile))
        : null;
      if (entEntry && entEntry.existed && typeof entEntry.raw === 'string') {
        try {
          rawEntity = JSON.parse(entEntry.raw);
        } catch {
          rawEntity = null;
        }
      }
    }
  }
  const slotDir = paths.slotDir;
  const raw = rawEntity !== null ? rawEntity : readJsonSafe(paths.entityFile);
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
    const initialized = fs.existsSync(path.join(slotDir, 'save.manifest.json'));
    return {
      slotId: id,
      displayName,
      isActive: id === activeSlotId,
      initialized,
      hasEntityFile: raw !== null,
      hasPersona: stats.hasPersona,
      episodicCount: stats.episodicCount,
    };
  });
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

/**
 * Owner save: pins all owner-supplied customDates, updates entity.json AND
 * refreshes entity-baseline.json, resetting editsSinceBaseline via audit entry.
 */
export function saveEntityConfigAtomic(repoRoot, slotId, rawConfig, opts = {}) {
  if (!isValidSlotId(slotId)) throw new Error('invalid_slot_id');
  recoverEntityTx(repoRoot, slotId, opts);
  const paths = slotPaths(repoRoot, slotId, opts);
  const before = normalizeEntityConfig(readJsonSafe(paths.entityFile));
  const incoming = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const normalized = normalizeEntityConfig(incoming);
  normalized.customDates = normalized.customDates.map((d) => ({
    ...d,
    pinnedByOwner: d.pinnedByOwner === false ? false : true,
  }));
  const now = Date.now();
  writeJsonAtomic(paths.entityFile, { ...normalized, updatedAt: now });
  writeJsonAtomic(paths.baselineFile, { at: now, actor: 'owner', config: normalized });
  appendAuditEntry(paths.auditFile, {
    at: now,
    actor: opts.actor || 'owner',
    verdict: opts.verdict || 'owner_saved',
    score: 0,
    reasons: [],
    changedFields: computeChangedFields(before, normalized),
    before,
    after: normalized,
    note: opts.note || '主人保存并更新基线',
  });
  return normalized;
}

function mergeUniqueStrings(baseList, extraList, maxItems, maxLen) {
  return cleanStringList([...(baseList || []), ...(extraList || [])], maxItems, maxLen);
}

function mergeCustomDatesAdditive(currentDates, addDates) {
  const out = currentDates.map((d) => ({ ...d }));
  const seen = new Set(out.map((d) => `${d.mmdd}:${d.label}`));
  for (const item of cleanCustomDates(addDates, 32)) {
    const key = `${item.mmdd}:${item.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = { mmdd: item.mmdd, label: item.label, pinnedByOwner: false };
    if (item.year !== undefined) entry.year = item.year;
    out.push(entry);
    if (out.length >= 32) break;
  }
  return out;
}

/**
 * Controlled entity self-edit entrypoint.
 * Enforces selfEditPolicy, locked fields, pinned owner dates, anti-hijack guard,
 * drift scoring, pending-review queueing, and append-only audit trail.
 */
export function applyEntitySelfUpdate(repoRoot, patch = {}, opts = {}) {
  const slotId = isValidSlotId(opts.slotId) ? opts.slotId : resolveActiveSlotId(repoRoot, opts);
  const paths = slotPaths(repoRoot, slotId, opts);
  const current = normalizeEntityConfig(readJsonSafe(paths.entityFile));
  const baseline = readBaseline(paths);
  const policy = normalizeSelfEditPolicy(current.selfEditPolicy);
  const note = cleanLine(patch?.note ?? opts.note ?? '', 160);
  const now = Date.now();

  if (!policy.enabled) {
    appendAuditEntry(paths.auditFile, {
      at: now,
      actor: 'entity',
      verdict: 'blocked',
      score: 0,
      reasons: ['self_edit_disabled'],
      changedFields: [],
      note,
    });
    return { ok: false, applied: false, verdict: 'blocked', error: 'self_edit_disabled', score: 0, reasons: ['self_edit_disabled'] };
  }

  const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const lockedHits = LOCKED_ENTITY_FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(p, f));
  if (lockedHits.length > 0) {
    appendAuditEntry(paths.auditFile, {
      at: now,
      actor: 'entity',
      verdict: 'blocked',
      score: 0,
      reasons: ['locked_field_denied'],
      changedFields: lockedHits,
      note,
    });
    return {
      ok: false,
      applied: false,
      verdict: 'blocked',
      error: 'locked_field_denied',
      lockedFields: lockedHits,
      score: 0,
      reasons: ['locked_field_denied'],
    };
  }

  const candidate = normalizeEntityConfig(current);
  // Check explicit customDates attempting to drop/modify pinnedByOwner entries.
  if (Array.isArray(p.customDates)) {
    const incomingClean = cleanCustomDates(p.customDates, 32);
    const incomingKeys = new Map(incomingClean.map((d) => [`${d.mmdd}:${d.label}`, d]));
    const droppedPinned = current.customDates.some((d) => {
      if (d.pinnedByOwner !== true) return false;
      const match = incomingKeys.get(`${d.mmdd}:${d.label}`);
      if (!match) return true;
      if ((d.year ?? null) !== (match.year ?? null)) return true;
      return false;
    });
    if (droppedPinned) {
      appendAuditEntry(paths.auditFile, {
        at: now,
        actor: 'entity',
        verdict: 'blocked',
        score: 0,
        reasons: ['pinned_date_protected'],
        changedFields: ['customDates'],
        note,
      });
      return {
        ok: false,
        applied: false,
        verdict: 'blocked',
        error: 'pinned_date_protected',
        lockedFields: ['pinnedCustomDate'],
        score: 0,
        reasons: ['pinned_date_protected'],
      };
    }
    const pinnedSet = new Set(current.customDates.filter((d) => d.pinnedByOwner === true).map((d) => `${d.mmdd}:${d.label}`));
    candidate.customDates = incomingClean.map((d) => ({
      ...d,
      pinnedByOwner: pinnedSet.has(`${d.mmdd}:${d.label}`),
    }));
  } else if (Array.isArray(p.addCustomDates) && p.addCustomDates.length > 0) {
    candidate.customDates = mergeCustomDatesAdditive(current.customDates, p.addCustomDates);
  }

  if (typeof p.personaSummary === 'string') {
    candidate.personaSummary = cleanLine(p.personaSummary, 240);
  }
  if (Array.isArray(p.nicknames)) {
    candidate.nicknames = mergeUniqueStrings(current.nicknames, p.nicknames, 20, 24);
  } else if (Array.isArray(p.addNicknames) && p.addNicknames.length > 0) {
    candidate.nicknames = mergeUniqueStrings(current.nicknames, p.addNicknames, 20, 24);
  }
  if (Array.isArray(p.evolvingNotes)) {
    candidate.evolvingNotes = cleanStringList(p.evolvingNotes, 8, 80);
  } else if (Array.isArray(p.addEvolvingNotes) && p.addEvolvingNotes.length > 0) {
    candidate.evolvingNotes = mergeUniqueStrings(current.evolvingNotes, p.addEvolvingNotes, 8, 80);
  }

  const changedFields = computeChangedFields(current, candidate);
  if (changedFields.length === 0) {
    return {
      ok: true,
      applied: false,
      verdict: 'allow',
      score: 0,
      reasons: ['no_change'],
      config: current,
    };
  }

  const auditEntries = readAuditEntries(paths.auditFile, 100);
  const editsSinceBaseline = countEditsSinceBaseline(auditEntries, baseline.at);
  const drift = evaluateEntityDrift({
    baseline: baseline.config,
    current,
    candidate,
    editsSinceBaseline,
    policy,
  });

  if (drift.verdict === 'blocked') {
    appendAuditEntry(paths.auditFile, {
      at: now,
      actor: 'entity',
      verdict: 'blocked',
      score: drift.score,
      reasons: drift.reasons,
      changedFields,
      note,
    });
    return { ok: false, applied: false, verdict: 'blocked', error: drift.reasons[0] || 'blocked', score: drift.score, reasons: drift.reasons };
  }

  if (drift.verdict === 'pending_review') {
    const pending = readPendingList(paths.pendingFile);
    const proposal = {
      id: `prop-${randomUUID().slice(0, 8)}`,
      createdAt: now,
      patch: {
        ...(typeof p.personaSummary === 'string' ? { personaSummary: candidate.personaSummary } : {}),
        ...(changedFields.includes('nicknames') ? { nicknames: candidate.nicknames } : {}),
        ...(changedFields.includes('customDates') ? { customDates: candidate.customDates } : {}),
        ...(changedFields.includes('evolvingNotes') ? { evolvingNotes: candidate.evolvingNotes } : {}),
      },
      candidate,
      changedFields,
      score: drift.score,
      reasons: drift.reasons,
      note,
      status: 'pending',
    };
    pending.push(proposal);
    writeJsonAtomic(paths.pendingFile, pending.slice(-30));
    appendAuditEntry(paths.auditFile, {
      at: now,
      actor: 'entity',
      verdict: 'pending_review',
      score: drift.score,
      reasons: drift.reasons,
      changedFields,
      note,
    });
    return {
      ok: true,
      applied: false,
      verdict: 'pending_review',
      proposalId: proposal.id,
      score: drift.score,
      reasons: drift.reasons,
    };
  }

  writeJsonAtomic(paths.entityFile, { ...candidate, updatedAt: now });
  appendAuditEntry(paths.auditFile, {
    at: now,
    actor: 'entity',
    verdict: 'allow',
    score: drift.score,
    reasons: drift.reasons,
    changedFields,
    before: current,
    after: candidate,
    note,
  });
  return {
    ok: true,
    applied: true,
    verdict: 'allow',
    score: drift.score,
    reasons: drift.reasons,
    changedFields,
    config: candidate,
  };
}

function driftLevelOf(score, pendingCount) {
  if (pendingCount > 0 || score > 55) return 'high';
  if (score > 20) return 'mild';
  return 'stable';
}

export function getEntityDriftStatus(repoRoot, opts = {}) {
  const slotId = isValidSlotId(opts.slotId) ? opts.slotId : resolveActiveSlotId(repoRoot, opts);
  const paths = slotPaths(repoRoot, slotId, opts);
  const current = normalizeEntityConfig(readJsonSafe(paths.entityFile));
  const baseline = readBaseline(paths);
  const auditEntries = readAuditEntries(paths.auditFile, 100);
  const pending = readPendingList(paths.pendingFile);
  const editsSinceBaseline = countEditsSinceBaseline(auditEntries, baseline.at);
  const ev = evaluateEntityDrift({
    baseline: baseline.config,
    current: baseline.config,
    candidate: current,
    editsSinceBaseline: 0,
    policy: current.selfEditPolicy,
  });
  return {
    baselineAt: baseline.at,
    currentScore: ev.score,
    level: driftLevelOf(ev.score, pending.length),
    reasons: ev.reasons,
    editsSinceBaseline,
    pendingCount: pending.length,
    pending: pending.slice(-20).map((item) => ({
      id: item.id,
      createdAt: item.createdAt,
      changedFields: item.changedFields || [],
      score: item.score,
      reasons: item.reasons || [],
      note: item.note || '',
      candidate: item.candidate,
    })),
    recentAudit: auditEntries.slice(-10).reverse().map((e) => ({
      id: e.id,
      at: e.at,
      actor: e.actor,
      verdict: e.verdict,
      score: e.score,
      reasons: e.reasons || [],
      changedFields: e.changedFields || [],
      note: e.note || '',
    })),
  };
}

export function resolvePendingEntityProposal(repoRoot, slotId, proposalId, decision, opts = {}) {
  if (!isValidSlotId(slotId)) throw new Error('invalid_slot_id');
  if (decision !== 'approve' && decision !== 'reject') throw new Error('invalid_decision');
  const paths = slotPaths(repoRoot, slotId, opts);
  const acquired = tryAcquireEntityTxLock(paths.txLockFile, opts.lockTimeoutMs ?? 3000);
  if (!acquired) {
    return { ok: false, error: 'entity_tx_busy' };
  }
  try {
    // Re-check and recover any aborted prior 3-file approval under the exclusive cross-process lock.
    recoverEntityTxUnlocked(paths);
    const pending = readPendingList(paths.pendingFile);
    const idx = pending.findIndex((p) => p.id === proposalId);
    if (idx < 0) {
      return { ok: false, error: 'proposal_not_found' };
    }
    const proposal = pending[idx];
    const remaining = pending.filter((_, i) => i !== idx);

    const now = Date.now();
    if (decision === 'approve') {
      const before = normalizeEntityConfig(readJsonSafe(paths.entityFile));
      const cand = normalizeEntityConfig(proposal.candidate);
      const allowedSet = new Set(ALLOWED_SELF_EDIT_FIELDS);
      const requestedFields = Array.isArray(proposal.changedFields) && proposal.changedFields.length > 0
        ? proposal.changedFields.filter((f) => allowedSet.has(f))
        : [...ALLOWED_SELF_EDIT_FIELDS];
      const fieldsToApply = new Set(requestedFields);

      // Safe merge: keep all owner-locked fields strictly from `before` so approving an
      // older pending proposal never clobbers newer owner edits or pinned dates.
      const merged = {
        ...before,
        displayName: before.displayName,
        ownerLabel: before.ownerLabel,
        mustReplyKeywords: [...before.mustReplyKeywords],
        recommendedKeywords: [...before.recommendedKeywords],
        selfEditPolicy: { ...before.selfEditPolicy },
      };
      if (fieldsToApply.has('personaSummary')) {
        merged.personaSummary = cand.personaSummary;
      }
      if (fieldsToApply.has('nicknames')) {
        merged.nicknames = [...before.nicknames, ...cand.nicknames];
      }
      if (fieldsToApply.has('evolvingNotes')) {
        merged.evolvingNotes = cand.evolvingNotes;
      }
      if (fieldsToApply.has('customDates')) {
        const preserved = before.customDates.filter((d) => d && d.pinnedByOwner === true);
        const seen = new Set(preserved.map((d) => `${d.mmdd}:${d.label}`));
        const extra = [];
        for (const d of cand.customDates) {
          const k = `${d.mmdd}:${d.label}`;
          if (seen.has(k)) continue;
          seen.add(k);
          extra.push({ ...d, pinnedByOwner: false });
        }
        merged.customDates = [...preserved, ...extra];
      }
      const nextCfg = normalizeEntityConfig(merged);
      const entityRaw = JSON.stringify({ ...nextCfg, updatedAt: now }, null, 2) + '\n';
      const baselineRaw = JSON.stringify({ at: now, actor: 'owner', config: nextCfg }, null, 2) + '\n';
      const pendingRaw = JSON.stringify(remaining, null, 2) + '\n';

      const snapFile = (filePath, expectedNewRaw) => {
        const existed = fs.existsSync(filePath);
        const raw = existed ? fs.readFileSync(filePath, 'utf8') : null;
        return {
          path: filePath,
          existed,
          raw,
          origSha256: raw !== null ? sha256Text(raw) : null,
          expectedNewSha256: sha256Text(expectedNewRaw),
        };
      };

      const txRecord = {
        schema: 'tars-entity-tx-v1',
        proposalId,
        ownerPid: process.pid,
        startedAt: now,
        files: [
          snapFile(paths.entityFile, entityRaw),
          snapFile(paths.baselineFile, baselineRaw),
          snapFile(paths.pendingFile, pendingRaw),
        ],
      };

      // Journal original state BEFORE touching any of the 3 target files so an EBUSY/crash
      // at step 1, 2, or 3 rolls back cleanly immediately or on next boot/operation.
      writeJsonAtomic(paths.txFile, txRecord);
      try {
        writeRawAtomic(paths.entityFile, entityRaw);
        writeRawAtomic(paths.baselineFile, baselineRaw);
        writeRawAtomic(paths.pendingFile, pendingRaw);
        if (fs.existsSync(paths.txFile)) fs.unlinkSync(paths.txFile);
      } catch (err) {
        try {
          recoverEntityTxUnlocked(paths);
        } catch {
          // Leave entity-tx.json intact on disk so next call after lock clears completes rollback.
        }
        throw err;
      }

      appendAuditEntry(paths.auditFile, {
        at: now,
        actor: 'owner',
        verdict: 'approved',
        score: proposal.score || 0,
        reasons: proposal.reasons || [],
        changedFields: computeChangedFields(before, nextCfg),
        before,
        after: nextCfg,
        note: `主人批准提案 ${proposalId}`,
      });
      return { ok: true, decision: 'approve', proposalId, config: nextCfg };
    }

    writeJsonAtomic(paths.pendingFile, remaining);

    appendAuditEntry(paths.auditFile, {
      at: now,
      actor: 'owner',
      verdict: 'rejected',
      score: proposal.score || 0,
      reasons: proposal.reasons || [],
      changedFields: proposal.changedFields || [],
      note: `主人驳回提案 ${proposalId}`,
    });
    return { ok: true, decision: 'reject', proposalId };
  } finally {
    releaseEntityTxLock(paths.txLockFile);
  }
}

export function rollbackEntityConfig(repoRoot, slotId, target = 'baseline', opts = {}) {
  if (!isValidSlotId(slotId)) throw new Error('invalid_slot_id');
  if (target !== 'baseline' && target !== 'previous') throw new Error('invalid_rollback_target');
  recoverEntityTx(repoRoot, slotId, opts);
  const paths = slotPaths(repoRoot, slotId, opts);
  const before = normalizeEntityConfig(readJsonSafe(paths.entityFile));
  const now = Date.now();

  if (target === 'baseline') {
    const baseline = readBaseline(paths);
    writeJsonAtomic(paths.entityFile, { ...baseline.config, updatedAt: now });
    appendAuditEntry(paths.auditFile, {
      at: now,
      actor: 'owner',
      verdict: 'rollback_baseline',
      score: 0,
      reasons: ['rollback_to_baseline'],
      changedFields: computeChangedFields(before, baseline.config),
      before,
      after: baseline.config,
      note: '恢复到主人基线',
    });
    return { ok: true, target: 'baseline', config: baseline.config };
  }

  const auditEntries = readAuditEntries(paths.auditFile, 100);
  const lastWithBefore = [...auditEntries].reverse().find((e) => e.before && typeof e.before === 'object' && e.verdict !== 'rollback_previous');
  if (!lastWithBefore) {
    return { ok: false, error: 'no_previous_snapshot' };
  }
  const restored = normalizeEntityConfig(lastWithBefore.before);
  writeJsonAtomic(paths.entityFile, { ...restored, updatedAt: now });
  appendAuditEntry(paths.auditFile, {
    at: now,
    actor: 'owner',
    verdict: 'rollback_previous',
    score: 0,
    reasons: ['rollback_to_previous'],
    changedFields: computeChangedFields(before, restored),
    before,
    after: restored,
    note: '撤销上次修改',
  });
  return { ok: true, target: 'previous', config: restored };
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
