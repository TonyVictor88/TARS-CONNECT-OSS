// SPDX-License-Identifier: MIT
// Controlled API for Activity Heat Policy & Proactive Pause.
//   GET  /api/low-power/activity-policy
//   POST /api/low-power/activity-policy  (write-gate token 'low-power', optimistic expectedRevision -> 409)
//   POST /api/low-power/activity-pause   (write-gate token 'low-power', pauses ONLY proactive flow, never @/DM replies)
//
// Zero background polling. Zero hardcoded QQ IDs or secrets. Strict atomic writes.

import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../plugins/write-gate.ts';
import {
  GLOBAL_ROLLING_CAPS,
  HEAT_LABELS,
  HEAT_LEVELS,
  createDefaultActivityPolicy,
  isHeatLevel,
  isValidHHMM,
  resolveEffectiveHeat,
  type ActivityPolicyState,
  type HeatLevel,
  type RuntimeProfile,
  type ScopeKind,
} from '../core/activity-policy.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const ACTIVITY_POLICY_FILE = join(REPO_ROOT, 'user-data', 'activity-policy.json');

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export class ActivityPolicyCorruptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActivityPolicyCorruptError';
  }
}

export interface LoadedActivityPolicy {
  policy: ActivityPolicyState;
  legacyRealtimeMigrated: boolean;
  migrationNotice: string | null;
}

export function loadActivityPolicyWithMeta(filePath = ACTIVITY_POLICY_FILE): LoadedActivityPolicy {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { policy: createDefaultActivityPolicy(), legacyRealtimeMigrated: false, migrationNotice: null };
    }
    // Corrupt/unreadable file MUST NOT silently wipe pauseUntil or reset revision (#06 fix).
    throw new ActivityPolicyCorruptError(`policy_unreadable:${String((err as Error)?.message ?? err)}`);
  }
  let raw: Partial<ActivityPolicyState> | null = null;
  try {
    raw = JSON.parse(rawText) as Partial<ActivityPolicyState>;
  } catch (err) {
    throw new ActivityPolicyCorruptError(`policy_invalid_json:${String((err as Error)?.message ?? err)}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ActivityPolicyCorruptError('policy_invalid_shape');
  }
  const base = createDefaultActivityPolicy();
  const rawBoost = (raw as { localBoost?: unknown }).localBoost;
  const localBoost = rawBoost && typeof rawBoost === 'object' && isHeatLevel((rawBoost as { level?: unknown }).level) && Number.isFinite(Number((rawBoost as { expiresAt?: unknown }).expiresAt))
    ? { level: (rawBoost as { level: HeatLevel }).level, expiresAt: Number((rawBoost as { expiresAt: number }).expiresAt) }
    : null;

  let legacyRealtimeMigrated = false;
  let localDefault: HeatLevel = isHeatLevel(raw.localDefault) ? raw.localDefault : base.localDefault;
  if (localDefault === 'realtime') {
    // Legacy v0.4.6 allowed permanent localDefault="realtime"; clamp base gear to normal.
    localDefault = 'normal';
    legacyRealtimeMigrated = true;
  }

  const rawLocalOverrides = raw.overrides?.local && typeof raw.overrides.local === 'object'
    ? raw.overrides.local
    : {};
  const localOverrides: Record<string, typeof rawLocalOverrides[string]> = {};
  for (const [k, ov] of Object.entries(rawLocalOverrides)) {
    if (ov && typeof ov === 'object' && ov.level === 'realtime' && ov.expiresAt == null) {
      localOverrides[k] = { ...ov, level: 'normal' };
      legacyRealtimeMigrated = true;
    } else {
      localOverrides[k] = ov;
    }
  }

  const policy: ActivityPolicyState = {
    schema: 'tars-activity-policy-v1',
    revision: Number.isInteger(raw.revision) && Number(raw.revision) > 0 ? Number(raw.revision) : 1,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : base.updatedAt,
    localDefault,
    localBoost,
    cloudDefault: (raw.cloudDefault === 'normal' || raw.cloudDefault === 'quiet') ? raw.cloudDefault : 'quiet',
    cloudBudgetAuthorized: raw.cloudBudgetAuthorized === true,
    pauseUntil: raw.pauseUntil == null ? null : (Number.isFinite(Number(raw.pauseUntil)) ? Number(raw.pauseUntil) : null),
    quietStart: isValidHHMM(raw.quietStart) ? raw.quietStart : base.quietStart,
    quietEnd: isValidHHMM(raw.quietEnd) ? raw.quietEnd : base.quietEnd,
    globalGroupsEnabled: raw.globalGroupsEnabled === true,
    groupConsent: raw.groupConsent && typeof raw.groupConsent === 'object' ? { ...raw.groupConsent } : {},
    overrides: {
      local: localOverrides,
      cloud: raw.overrides?.cloud && typeof raw.overrides.cloud === 'object' ? { ...raw.overrides.cloud } : {},
    },
  };
  return {
    policy,
    legacyRealtimeMigrated,
    migrationNotice: legacyRealtimeMigrated
      ? '检测到旧版永久近实时配置，已自动收敛为「日常」基础档；如需近实时请点击「近实时（30 分钟）」。'
      : null,
  };
}

export function loadActivityPolicy(filePath = ACTIVITY_POLICY_FILE): ActivityPolicyState {
  return loadActivityPolicyWithMeta(filePath).policy;
}

export function saveActivityPolicyAtomic(state: ActivityPolicyState, filePath = ACTIVITY_POLICY_FILE): void {
  fs.mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export interface ActivityPolicyRuntimeContext {
  profile: RuntimeProfile;
  dshAwake: boolean | null;
  schedulerConfirmed: boolean;
  gpuBusy: boolean;
  gpuReasons?: string[];
  gpuFreeMiB?: number | null;
  gpuUsedRatio?: number | null;
  targetGpuIndex?: number | null;
  ttsRunning?: boolean;
  routeSwitching: boolean;
  unansweredCount?: number;
  allowlisted?: boolean;
  appliedRevision?: number | null;
  lastDecisionAt?: number | null;
  lastDecisionReason?: string | null;
}

export function createActivityPolicyHandler(options?: {
  filePath?: string;
  nowFn?: () => number;
  getContext?: () => Promise<ActivityPolicyRuntimeContext> | ActivityPolicyRuntimeContext;
}) {
  const filePath = options?.filePath ?? ACTIVITY_POLICY_FILE;
  const nowFn = options?.nowFn ?? (() => Date.now());
  const getCtx = options?.getContext ?? ((): ActivityPolicyRuntimeContext => ({
    profile: 'local_split',
    dshAwake: null,
    schedulerConfirmed: false,
    gpuBusy: false,
    routeSwitching: false,
  }));

  let writeLock = false;

  const buildResponse = async (scopeKind: ScopeKind = 'owner_private', scopeKey = 'owner_private') => {
    const now = nowFn();
    const loaded = loadActivityPolicyWithMeta(filePath);
    const policy = loaded.policy;
    const rt = await getCtx();
    const effective = resolveEffectiveHeat({
      policy,
      profile: rt.profile,
      scopeKind,
      scopeKey,
      nowMs: now,
      allowlisted: rt.allowlisted,
      gpuBusy: rt.gpuBusy,
      unansweredCount: rt.unansweredCount,
      dshAwake: rt.dshAwake,
      schedulerConfirmed: rt.schedulerConfirmed,
      routeSwitching: rt.routeSwitching,
    });
    const schedulerApplied = rt.appliedRevision != null && Number(rt.appliedRevision) === policy.revision;
    return {
      ok: true,
      policy,
      legacyRealtimeMigrated: loaded.legacyRealtimeMigrated,
      migrationNotice: loaded.migrationNotice,
      runtime: rt,
      effective,
      schedulerReceipt: {
        applied: schedulerApplied,
        appliedRevision: rt.appliedRevision ?? null,
        pendingRevision: schedulerApplied ? null : policy.revision,
        status: schedulerApplied ? 'confirmed' : 'awaiting_confirmation',
        lastDecisionAt: rt.lastDecisionAt ?? null,
        lastDecisionReason: rt.lastDecisionReason ?? null,
      },
      levels: HEAT_LEVELS.map((id) => ({ id, label: HEAT_LABELS[id] })),
      paused: policy.pauseUntil != null && policy.pauseUntil > now,
      pauseUntil: policy.pauseUntil != null && policy.pauseUntil > now ? policy.pauseUntil : null,
      caps: GLOBAL_ROLLING_CAPS,
    };
  };

  return async function handleActivityPolicy(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (pathname !== '/api/low-power/activity-policy' && pathname !== '/api/low-power/activity-pause') {
      return false;
    }

    if (req.method === 'GET' && pathname === '/api/low-power/activity-policy') {
      try {
        const u = new URL(req.url ?? pathname, 'http://127.0.0.1');
        const scopeParam = (u.searchParams.get('scope') ?? 'owner_private').trim().slice(0, 64) || 'owner_private';
        const scopeKind: ScopeKind = scopeParam === 'global'
          ? 'global'
          : (scopeParam.startsWith('group:') ? 'group_public' : 'owner_private');
        sendJson(res, 200, await buildResponse(scopeKind, scopeParam));
      } catch (err) {
        if (err instanceof ActivityPolicyCorruptError) {
          sendJson(res, 503, { ok: false, error: 'policy_corrupt', detail: err.message, frozen: true });
          return true;
        }
        sendJson(res, 500, { ok: false, error: 'activity_policy_read_failed', detail: String((err as Error)?.message ?? err) });
      }
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/low-power/activity-pause') {
      await handleWrite(req, res, {
        pluginId: 'low-power',
        tokenFamily: 'low-power',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          if (writeLock) {
            sendJson(res, 409, { ok: false, error: 'inflight' });
            return;
          }
          writeLock = true;
          try {
            const now = nowFn();
            const current = loadActivityPolicy(filePath);
            if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== current.revision) {
              sendJson(res, 409, { ok: false, error: 'revision_conflict', currentRevision: current.revision });
              return;
            }
            const resume = body.resume === true || body.minutes === 0;
            const rawMin = resume ? 0 : (body.minutes == null ? 60 : Number(body.minutes));
            if (!resume && (!Number.isFinite(rawMin) || rawMin < 1 || rawMin > 1440)) {
              sendJson(res, 400, { ok: false, error: 'invalid_minutes' });
              return;
            }
            const next: ActivityPolicyState = {
              ...current,
              revision: current.revision + 1,
              updatedAt: now,
              pauseUntil: resume ? null : now + Math.round(rawMin) * 60 * 1000,
            };
            saveActivityPolicyAtomic(next, filePath);
            sendJson(res, 200, await buildResponse());
          } catch (err) {
            if (err instanceof ActivityPolicyCorruptError) {
              sendJson(res, 503, { ok: false, error: 'policy_corrupt', detail: err.message, frozen: true });
              return;
            }
            sendJson(res, 500, { ok: false, error: 'persist_failed', detail: String((err as Error)?.message ?? err) });
          } finally {
            writeLock = false;
          }
        },
      });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/low-power/activity-policy') {
      await handleWrite(req, res, {
        pluginId: 'low-power',
        tokenFamily: 'low-power',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          if (writeLock) {
            sendJson(res, 409, { ok: false, error: 'inflight' });
            return;
          }
          writeLock = true;
          try {
            const now = nowFn();
            const current = loadActivityPolicy(filePath);
            if (body.expectedRevision !== undefined && Number(body.expectedRevision) !== current.revision) {
              sendJson(res, 409, { ok: false, error: 'revision_conflict', currentRevision: current.revision });
              return;
            }
            const space = body.space === 'cloud' ? 'cloud' : 'local';
            const scopeRef = typeof body.scopeRef === 'string' && body.scopeRef.trim() ? body.scopeRef.trim() : 'global';
            if (scopeRef.length > 64) {
              sendJson(res, 400, { ok: false, error: 'invalid_scope' });
              return;
            }
            const next: ActivityPolicyState = {
              ...current,
              revision: current.revision + 1,
              updatedAt: now,
              overrides: {
                local: { ...current.overrides.local },
                cloud: { ...current.overrides.cloud },
              },
              groupConsent: { ...current.groupConsent },
            };
            if (body.inherit === true && scopeRef !== 'global') {
              delete next.overrides[space][scopeRef];
            } else if (body.level !== undefined) {
              if (!isHeatLevel(body.level)) {
                sendJson(res, 400, { ok: false, error: 'invalid_level' });
                return;
              }
              const level: HeatLevel = body.level;
              if (space === 'cloud' && (level === 'active' || level === 'realtime')) {
                sendJson(res, 400, { ok: false, error: 'cloud_level_capped', maxAllowed: 'normal' });
                return;
              }
              if (scopeRef === 'global') {
                if (space === 'cloud') {
                  next.cloudDefault = level;
                } else if (level === 'realtime') {
                  // Separate temporary 30-min boost from persistent base gear (#02 fix).
                  next.localBoost = { level: 'realtime', expiresAt: now + GLOBAL_ROLLING_CAPS.tempRealtimeBoostMs };
                } else {
                  next.localDefault = level;
                  next.localBoost = null;
                }
              } else {
                const prevOv = current.overrides[space][scopeRef];
                const fallbackBase: HeatLevel = space === 'cloud' ? current.cloudDefault : current.localDefault;
                const preservedBase: HeatLevel = (prevOv && isHeatLevel(prevOv.level) && prevOv.level !== 'realtime')
                  ? prevOv.level
                  : fallbackBase;
                if (space === 'local' && level === 'realtime') {
                  next.overrides[space][scopeRef] = {
                    level: preservedBase,
                    expiresAt: null,
                    boost: { level: 'realtime', expiresAt: now + GLOBAL_ROLLING_CAPS.tempRealtimeBoostMs },
                  };
                } else {
                  next.overrides[space][scopeRef] = { level, expiresAt: null, boost: null };
                }
              }
            }
            if (typeof body.globalGroupsEnabled === 'boolean') {
              next.globalGroupsEnabled = body.globalGroupsEnabled;
            }
            if (typeof body.groupConsentKey === 'string' && /^group:[A-Za-z0-9_-]{1,32}$/.test(body.groupConsentKey.trim()) && typeof body.groupConsentValue === 'boolean') {
              next.groupConsent[body.groupConsentKey.trim()] = body.groupConsentValue;
            }
            if (typeof body.quietStart === 'string') {
              if (!isValidHHMM(body.quietStart)) {
                sendJson(res, 400, { ok: false, error: 'invalid_quiet_window' });
                return;
              }
              next.quietStart = body.quietStart;
            }
            if (typeof body.quietEnd === 'string') {
              if (!isValidHHMM(body.quietEnd)) {
                sendJson(res, 400, { ok: false, error: 'invalid_quiet_window' });
                return;
              }
              next.quietEnd = body.quietEnd;
            }
            saveActivityPolicyAtomic(next, filePath);
            sendJson(res, 200, await buildResponse(scopeRef.startsWith('group:') ? 'group_public' : 'owner_private', scopeRef));
          } catch (err) {
            if (err instanceof ActivityPolicyCorruptError) {
              sendJson(res, 503, { ok: false, error: 'policy_corrupt', detail: err.message, frozen: true });
              return;
            }
            sendJson(res, 500, { ok: false, error: 'persist_failed', detail: String((err as Error)?.message ?? err) });
          } finally {
            writeLock = false;
          }
        },
      });
      return true;
    }

    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  };
}
