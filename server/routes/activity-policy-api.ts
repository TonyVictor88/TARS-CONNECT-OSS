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

export function loadActivityPolicy(filePath = ACTIVITY_POLICY_FILE): ActivityPolicyState {
  try {
    if (!fs.existsSync(filePath)) return createDefaultActivityPolicy();
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ActivityPolicyState>;
    if (!raw || typeof raw !== 'object') return createDefaultActivityPolicy();
    const base = createDefaultActivityPolicy();
    return {
      schema: 'tars-activity-policy-v1',
      revision: Number.isInteger(raw.revision) && Number(raw.revision) > 0 ? Number(raw.revision) : 1,
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : base.updatedAt,
      localDefault: isHeatLevel(raw.localDefault) ? raw.localDefault : base.localDefault,
      cloudDefault: (raw.cloudDefault === 'normal' || raw.cloudDefault === 'quiet') ? raw.cloudDefault : 'quiet',
      cloudBudgetAuthorized: raw.cloudBudgetAuthorized === true,
      pauseUntil: raw.pauseUntil == null ? null : (Number.isFinite(Number(raw.pauseUntil)) ? Number(raw.pauseUntil) : null),
      quietStart: isValidHHMM(raw.quietStart) ? raw.quietStart : base.quietStart,
      quietEnd: isValidHHMM(raw.quietEnd) ? raw.quietEnd : base.quietEnd,
      globalGroupsEnabled: raw.globalGroupsEnabled === true,
      groupConsent: raw.groupConsent && typeof raw.groupConsent === 'object' ? { ...raw.groupConsent } : {},
      overrides: {
        local: raw.overrides?.local && typeof raw.overrides.local === 'object' ? { ...raw.overrides.local } : {},
        cloud: raw.overrides?.cloud && typeof raw.overrides.cloud === 'object' ? { ...raw.overrides.cloud } : {},
      },
    };
  } catch {
    return createDefaultActivityPolicy();
  }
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
  ttsRunning?: boolean;
  routeSwitching: boolean;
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
    const policy = loadActivityPolicy(filePath);
    const rt = await getCtx();
    const effective = resolveEffectiveHeat({
      policy,
      profile: rt.profile,
      scopeKind,
      scopeKey,
      nowMs: now,
      gpuBusy: rt.gpuBusy,
      dshAwake: rt.dshAwake,
      schedulerConfirmed: rt.schedulerConfirmed,
      routeSwitching: rt.routeSwitching,
    });
    return {
      ok: true,
      policy,
      runtime: rt,
      effective,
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
        sendJson(res, 200, await buildResponse());
      } catch (err) {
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
                if (space === 'cloud') next.cloudDefault = level;
                else next.localDefault = level;
              } else {
                const expiresAt = (space === 'local' && level === 'realtime')
                  ? now + GLOBAL_ROLLING_CAPS.tempRealtimeBoostMs
                  : null;
                next.overrides[space][scopeRef] = { level, expiresAt };
              }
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
