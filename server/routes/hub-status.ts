// SPDX-License-Identifier: MIT
// Read-only Entity-First Hub status endpoint (`GET /api/hub/status`).
// Explicitly injects discovery/grant/overview providers — zero hidden global singletons.

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildEntityHubSnapshot,
  type EntityHubRoutingCounts,
  type EntityHubStatusSnapshot,
  type HubAdapterSnapshot,
} from '../core/entity-bridge.ts';
import { bridgeApi } from '../data/local/bridge-client.ts';
import { handleOverview } from './overview.ts';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-cache',
  });
  res.end(payload);
}

function classifyAdapterRole(id: string): HubAdapterSnapshot['role'] | null {
  if (id === 'snowluma') return 'runtime';
  if (id === 'bridge' || id === 'qq-bridge') return 'adapter';
  if (id === 'dsh-web' || id === 'vivian') return 'brain';
  if (id === 'tts') return 'actuator';
  return null;
}

function normalizeState(raw: unknown): HubAdapterSnapshot['state'] {
  if (raw === 'ok') return 'ok';
  if (raw === 'degraded' || raw === 'reloading' || raw === 'auth') return 'degraded';
  if (raw === 'down') return 'down';
  return 'unknown';
}

export interface HubStatusDeps {
  getOverview?: () => Promise<{
    services?: Array<{ id?: string; label?: string; state?: string; host?: string; port?: number }>;
  }>;
  getPendingDiscoveryCount?: () => Promise<number>;
  getGrantSummary?: () => Promise<{
    policyRev?: number;
    killSwitchActive?: boolean;
    activeGrants?: number;
    routingCounts?: Partial<EntityHubRoutingCounts>;
  }>;
}

export function createHubStatusHandler(deps: HubStatusDeps = {}) {
  const getOverview = deps.getOverview ?? (async () => await handleOverview());
  const getPendingDiscoveryCount = deps.getPendingDiscoveryCount ?? (async () => {
    try {
      const resp = await bridgeApi('/api/discovery/pending', { timeoutMs: 2000 }) as {
        ok?: boolean;
        items?: unknown[];
      };
      if (resp && resp.ok !== false && Array.isArray(resp.items)) {
        return resp.items.length;
      }
      return 0;
    } catch {
      return 0;
    }
  });
  const getGrantSummary = deps.getGrantSummary ?? (async () => ({
    policyRev: 1,
    killSwitchActive: false,
    activeGrants: 0,
    routingCounts: { zeroHop: 0, singleDomain: 0, superAgentPlan: 0, denied: 0 },
  }));

  async function collectSnapshot(): Promise<EntityHubStatusSnapshot> {
    const [ov, pendingDiscoveries, grant] = await Promise.all([
      getOverview().catch(() => ({ services: [] })),
      getPendingDiscoveryCount().catch(() => 0),
      getGrantSummary().catch(() => ({ policyRev: 1, killSwitchActive: false, activeGrants: 0 })),
    ]);
    const services = Array.isArray(ov?.services) ? ov.services : [];
    const adapters: HubAdapterSnapshot[] = [
      { id: 'console', label: 'Web 控制台', role: 'console', state: 'ok', endpoint: '127.0.0.1:3210' },
    ];
    for (const s of services) {
      const id = String(s?.id ?? '');
      const role = classifyAdapterRole(id);
      if (!role) continue;
      adapters.push({
        id,
        label: String(s?.label || id),
        role,
        state: normalizeState(s?.state),
        ...(s?.host && s?.port ? { endpoint: `${s.host}:${s.port}` } : {}),
      });
    }
    return buildEntityHubSnapshot({
      policyRev: grant.policyRev ?? 1,
      killSwitchActive: grant.killSwitchActive === true,
      pendingDiscoveries,
      activeGrants: grant.activeGrants ?? 0,
      routingCounts: grant.routingCounts,
      adapters,
    });
  }

  return async function handleHubStatus(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (pathname !== '/api/hub/status') return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    }
    try {
      const snapshot = await collectSnapshot();
      sendJson(res, 200, { ok: true, ...snapshot });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: 'hub_status_failed', detail: String((err as Error)?.message ?? err) });
    }
    return true;
  };
}
