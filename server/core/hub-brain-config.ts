// SPDX-License-Identifier: MIT
// TARS Entity-First Hub authoritative global DSH brain-model configuration.
// Zero hidden singletons — explicit DI for stateFile and optional legacyBridgeConfigFile.
// Pure validation/merge helpers are exported separately for offline unit testing.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export type HubBrainChangeSource =
  | 'console'
  | 'qq-slash'
  | 'hud'
  | 'api'
  | 'migration'
  | 'bridge-sync';

export interface HubBrainSelection {
  provider: string;
  model: string;
  reasoningEffort: string;
  privateReasoningEffort: string;
  baseUrl: string;
  fallbackModel: string;
  localModel: string;
}

export interface HubBrainAuditEntry {
  rev: number;
  at: number;
  source: HubBrainChangeSource;
  actor: string;
  reason: string;
  prev: { provider: string; model: string; reasoningEffort: string } | null;
  next: { provider: string; model: string; reasoningEffort: string };
}

export interface HubBrainState {
  schema: 'tars-hub-brain-v1';
  rev: number;
  updatedAt: number;
  source: HubBrainChangeSource;
  actor: string;
  reason: string;
  selection: HubBrainSelection;
  history: HubBrainAuditEntry[];
}

export interface HubBrainSummary {
  rev: number;
  updatedAt: number;
  source: HubBrainChangeSource;
  actor: string;
  reason: string;
  provider: string;
  model: string;
  reasoningEffort: string;
  baseUrl: string;
}

export interface HubBrainUpdateInput {
  provider?: unknown;
  model?: unknown;
  reasoningEffort?: unknown;
  privateReasoningEffort?: unknown;
  baseUrl?: unknown;
  fallbackModel?: unknown;
  localModel?: unknown;
  source?: unknown;
  actor?: unknown;
  reason?: unknown;
  baseRev?: unknown;
  force?: boolean;
  mirrorLegacy?: boolean;
}

export type HubBrainUpdateResult =
  | { ok: true; changed: boolean; state: HubBrainState; mirrored: boolean }
  | { ok: false; status: number; error: string; currentRev?: number };

const VALID_SOURCES = new Set<HubBrainChangeSource>([
  'console',
  'qq-slash',
  'hud',
  'api',
  'migration',
  'bridge-sync',
]);

const VALID_EFFORTS = new Set(['', 'off', 'none', 'low', 'medium', 'high', 'max', 'xhigh']);
const MAX_HISTORY = 30;
const CTRL_RE = /[\r\n\u0000-\u001f]/;

export function normalizeHubBrainSource(raw: unknown): HubBrainChangeSource {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_SOURCES.has(s as HubBrainChangeSource) ? (s as HubBrainChangeSource) : 'api';
}

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, maxLen);
}

export function extractLegacyDshSelection(bridgeObj: unknown): HubBrainSelection {
  const dsh = (bridgeObj && typeof bridgeObj === 'object' && (bridgeObj as Record<string, unknown>).dsh && typeof (bridgeObj as Record<string, unknown>).dsh === 'object')
    ? ((bridgeObj as Record<string, unknown>).dsh as Record<string, unknown>)
    : {};
  return {
    provider: cleanText(dsh.provider, 120),
    model: cleanText(dsh.model, 200),
    reasoningEffort: cleanText(dsh.reasoningEffort, 32).toLowerCase(),
    privateReasoningEffort: cleanText(dsh.privateReasoningEffort, 32).toLowerCase(),
    baseUrl: cleanText(dsh.baseUrl, 240) || 'http://127.0.0.1:3220',
    fallbackModel: cleanText(dsh.fallbackModel, 200),
    localModel: cleanText(dsh.localModel, 200),
  };
}

export function createInitialHubBrainState(
  selection: HubBrainSelection,
  nowMs = Date.now(),
  source: HubBrainChangeSource = 'migration',
  actor = 'hub-init',
  reason = '从 qq-bridge/config.json 首次迁入信息中枢',
): HubBrainState {
  const entry: HubBrainAuditEntry = {
    rev: 1,
    at: nowMs,
    source,
    actor,
    reason,
    prev: null,
    next: {
      provider: selection.provider,
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
    },
  };
  return {
    schema: 'tars-hub-brain-v1',
    rev: 1,
    updatedAt: nowMs,
    source,
    actor,
    reason,
    selection: { ...selection },
    history: [entry],
  };
}

export function summarizeHubBrainState(state: HubBrainState): HubBrainSummary {
  return {
    rev: state.rev,
    updatedAt: state.updatedAt,
    source: state.source,
    actor: state.actor,
    reason: state.reason,
    provider: state.selection.provider,
    model: state.selection.model,
    reasoningEffort: state.selection.reasoningEffort,
    baseUrl: state.selection.baseUrl,
  };
}

export function applyHubBrainUpdate(
  current: HubBrainState,
  input: HubBrainUpdateInput,
  nowMs = Date.now(),
): { ok: true; changed: boolean; state: HubBrainState } | { ok: false; status: number; error: string; currentRev?: number } {
  if (input.baseRev !== undefined && input.baseRev !== null) {
    const expected = Number(input.baseRev);
    if (!Number.isInteger(expected) || expected < 1) {
      return { ok: false, status: 400, error: 'invalid_base_rev' };
    }
    if (expected !== current.rev) {
      return { ok: false, status: 409, error: 'rev_conflict', currentRev: current.rev };
    }
  }

  const next: HubBrainSelection = { ...current.selection };
  const assignIdField = (key: 'provider' | 'model' | 'fallbackModel' | 'localModel', raw: unknown, maxLen: number): string | null => {
    if (raw === undefined) return null;
    if (typeof raw !== 'string') return `invalid_${key}`;
    const v = raw.trim();
    if (v.length > maxLen || CTRL_RE.test(v)) return `invalid_${key}`;
    next[key] = v;
    return null;
  };

  for (const [k, raw, max] of [
    ['provider', input.provider, 120],
    ['model', input.model, 200],
    ['fallbackModel', input.fallbackModel, 200],
    ['localModel', input.localModel, 200],
  ] as const) {
    const err = assignIdField(k, raw, max);
    if (err) return { ok: false, status: 400, error: err };
  }

  if (input.reasoningEffort !== undefined) {
    if (input.reasoningEffort === null) {
      next.reasoningEffort = '';
    } else if (typeof input.reasoningEffort !== 'string') {
      return { ok: false, status: 400, error: 'invalid_reasoning_effort' };
    } else {
      const e = input.reasoningEffort.trim().toLowerCase();
      if (!VALID_EFFORTS.has(e)) return { ok: false, status: 400, error: 'invalid_reasoning_effort' };
      next.reasoningEffort = e;
    }
  }

  if (input.privateReasoningEffort !== undefined) {
    if (input.privateReasoningEffort === null) {
      next.privateReasoningEffort = '';
    } else if (typeof input.privateReasoningEffort !== 'string') {
      return { ok: false, status: 400, error: 'invalid_private_reasoning_effort' };
    } else {
      const e = input.privateReasoningEffort.trim().toLowerCase();
      if (!VALID_EFFORTS.has(e)) return { ok: false, status: 400, error: 'invalid_private_reasoning_effort' };
      next.privateReasoningEffort = e;
    }
  }

  if (input.baseUrl !== undefined) {
    if (typeof input.baseUrl !== 'string') return { ok: false, status: 400, error: 'invalid_base_url' };
    const u = input.baseUrl.trim();
    if (u.length > 240 || CTRL_RE.test(u)) return { ok: false, status: 400, error: 'invalid_base_url' };
    if (u) {
      try {
        const parsed = new URL(u);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { ok: false, status: 400, error: 'invalid_base_url' };
        }
      } catch {
        return { ok: false, status: 400, error: 'invalid_base_url' };
      }
      next.baseUrl = u;
    }
  }

  const changed = JSON.stringify(next) !== JSON.stringify(current.selection);
  if (!changed && input.force !== true) {
    return { ok: true, changed: false, state: current };
  }

  const source = normalizeHubBrainSource(input.source);
  const actor = cleanText(input.actor, 120) || source;
  const reason = cleanText(input.reason, 200) || (source === 'qq-slash' ? '/model 切换' : '信息中枢更新');
  const nextRev = current.rev + 1;
  const entry: HubBrainAuditEntry = {
    rev: nextRev,
    at: nowMs,
    source,
    actor,
    reason,
    prev: {
      provider: current.selection.provider,
      model: current.selection.model,
      reasoningEffort: current.selection.reasoningEffort,
    },
    next: {
      provider: next.provider,
      model: next.model,
      reasoningEffort: next.reasoningEffort,
    },
  };
  const history = [entry, ...(Array.isArray(current.history) ? current.history : [])].slice(0, MAX_HISTORY);

  return {
    ok: true,
    changed: true,
    state: {
      schema: 'tars-hub-brain-v1',
      rev: nextRev,
      updatedAt: nowMs,
      source,
      actor,
      reason,
      selection: next,
      history,
    },
  };
}

function readJsonSafe(file: string): unknown {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function atomicWriteJson(file: string, data: unknown): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * One-way compatibility mirror: writes ONLY the updated dsh keys into legacy qq-bridge/config.json.
 * Returns true if the file existed and was updated cleanly.
 */
function mirrorSelectionToLegacyBridge(legacyFile: string, sel: HubBrainSelection): boolean {
  if (!legacyFile || !fs.existsSync(legacyFile)) return false;
  const raw = readJsonSafe(legacyFile);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  const prevDsh = (obj.dsh && typeof obj.dsh === 'object' && !Array.isArray(obj.dsh))
    ? (obj.dsh as Record<string, unknown>)
    : {};
  const nextDsh: Record<string, unknown> = { ...prevDsh };
  let dirty = false;
  const setIf = (k: keyof HubBrainSelection, val: string) => {
    if (val !== undefined && prevDsh[k] !== val && (val !== '' || k === 'reasoningEffort')) {
      nextDsh[k] = val;
      dirty = true;
    }
  };
  if (sel.provider) setIf('provider', sel.provider);
  if (sel.model) setIf('model', sel.model);
  if (sel.reasoningEffort) setIf('reasoningEffort', sel.reasoningEffort);
  if (sel.privateReasoningEffort) setIf('privateReasoningEffort', sel.privateReasoningEffort);
  if (sel.baseUrl) setIf('baseUrl', sel.baseUrl);
  if (!dirty) return false;
  obj.dsh = nextDsh;
  atomicWriteJson(legacyFile, obj);
  return true;
}

export interface HubBrainStoreDeps {
  stateFile: string;
  legacyBridgeConfigFile?: string;
  mirrorToLegacyByDefault?: boolean;
  now?: () => number;
}

export interface HubBrainStore {
  get(): HubBrainState;
  summary(): HubBrainSummary;
  update(input: HubBrainUpdateInput): HubBrainUpdateResult;
}

function isValidHubBrainState(raw: unknown): raw is HubBrainState {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    r.schema === 'tars-hub-brain-v1' &&
    typeof r.rev === 'number' &&
    r.selection !== null &&
    typeof r.selection === 'object'
  );
}

export function createHubBrainStore(deps: HubBrainStoreDeps): HubBrainStore {
  const now = deps.now ?? Date.now;
  const mirrorDefault = deps.mirrorToLegacyByDefault !== false;

  const ensureState = (): HubBrainState => {
    const existing = readJsonSafe(deps.stateFile);
    if (isValidHubBrainState(existing)) {
      return existing;
    }
    const legacy = deps.legacyBridgeConfigFile ? readJsonSafe(deps.legacyBridgeConfigFile) : null;
    const selection = extractLegacyDshSelection(legacy);
    const seeded = createInitialHubBrainState(selection, now());
    try {
      atomicWriteJson(deps.stateFile, seeded);
    } catch {
      /* read-only fallback keeps in-memory seeded snapshot */
    }
    return seeded;
  };

  return {
    get(): HubBrainState {
      return ensureState();
    },
    summary(): HubBrainSummary {
      return summarizeHubBrainState(ensureState());
    },
    update(input: HubBrainUpdateInput): HubBrainUpdateResult {
      const current = ensureState();
      const result = applyHubBrainUpdate(current, input, now());
      if (!result.ok) return result;
      if (!result.changed) {
        return { ok: true, changed: false, state: result.state, mirrored: false };
      }
      atomicWriteJson(deps.stateFile, result.state);
      const shouldMirror = input.mirrorLegacy === undefined ? mirrorDefault : input.mirrorLegacy === true;
      let mirrored = false;
      if (shouldMirror && deps.legacyBridgeConfigFile) {
        try {
          mirrored = mirrorSelectionToLegacyBridge(deps.legacyBridgeConfigFile, result.state.selection);
        } catch {
          mirrored = false;
        }
      }
      return { ok: true, changed: true, state: result.state, mirrored };
    },
  };
}
