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
import { loadPlugins } from '../plugins/loader.ts';
import { collectPluginServiceDecls } from '../plugins/runtime.ts';
import type { PluginServiceDecl } from '../plugins/runtime.ts';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-cache',
  });
  res.end(payload);
}

type DynamicRole = HubAdapterSnapshot['role'];

function isValidRole(raw: unknown): raw is DynamicRole {
  return raw === 'runtime' || raw === 'adapter' || raw === 'brain' || raw === 'actuator' || raw === 'observer' || raw === 'console';
}

function classifyAdapterRoleFallback(id: string): DynamicRole | null {
  if (id === 'snowluma') return 'runtime';
  if (id === 'bridge' || id === 'qq-bridge') return 'adapter';
  if (id === 'dsh-web' || id === 'vivian') return 'brain';
  if (id === 'tts') return 'actuator';
  return null;
}

function canonicalPluginIdForTarget(targetId: string): string {
  if (targetId === 'qq-bridge') return 'bridge';
  if (targetId === 'dsh-web') return 'vivian';
  return targetId;
}

function canonicalTargetLabel(id: string, fallback: string): string {
  if (id === 'snowluma') return 'SnowLuma';
  if (id === 'bridge' || id === 'qq-bridge') return 'QQ 桥 Adapter';
  if (id === 'dsh-web' || id === 'vivian') return 'DSH 主脑';
  if (id === 'tts') return '语音合成';
  return fallback;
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
  getPluginServiceDecls?: () => PluginServiceDecl[];
  getPlugins?: () => {
    items?: Array<{ id?: string; name?: string; enabled?: boolean; topologyRole?: string | null }>;
  };
  getPendingDiscoveryCount?: () => Promise<number>;
  getGrantSummary?: () => Promise<{
    policyRev?: number;
    killSwitchActive?: boolean;
    activeGrants?: number;
    routingCounts?: Partial<EntityHubRoutingCounts>;
  }>;
  getBrainConfig?: () => Record<string, unknown> | null;
}

export function createHubStatusHandler(deps: HubStatusDeps = {}) {
  const getOverview = deps.getOverview ?? (async () => await handleOverview());
  const getPluginServiceDecls = deps.getPluginServiceDecls ?? (deps.getOverview ? (() => []) : (() => {
    try { return collectPluginServiceDecls(); } catch { return []; }
  }));
  const getPlugins = deps.getPlugins ?? (deps.getOverview ? (() => ({ items: [] })) : (() => {
    try { return loadPlugins(); } catch { return { items: [] }; }
  }));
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
    const decls = getPluginServiceDecls();
    const pluginItems = Array.isArray(getPlugins()?.items) ? getPlugins().items! : [];
    const pluginById = new Map<string, { id?: string; name?: string; enabled?: boolean; topologyRole?: string | null }>();
    for (const p of pluginItems) {
      if (p && typeof p.id === 'string' && p.id) pluginById.set(p.id, p);
    }
    const declById = new Map<string, PluginServiceDecl>();
    for (const d of decls) {
      if (d && d.pluginId) declById.set(d.pluginId, d);
    }

    const resolveRole = (id: string): DynamicRole | null => {
      const pid = canonicalPluginIdForTarget(id);
      const decl = declById.get(pid);
      if (decl && isValidRole(decl.topologyRole)) return decl.topologyRole;
      const pRec = pluginById.get(pid);
      if (pRec && isValidRole(pRec.topologyRole)) return pRec.topologyRole;
      const fb = classifyAdapterRoleFallback(id);
      if (fb) return fb;
      if (decl) return 'actuator';
      return null;
    };

    const adapters: HubAdapterSnapshot[] = [
      { id: 'console', label: 'Web 控制台', role: 'console', state: 'ok', endpoint: '127.0.0.1:3210' },
    ];
    const seen = new Set<string>(['console']);
    const seenPluginIds = new Set<string>();

    for (const s of services) {
      const id = String(s?.id ?? '');
      if (!id || seen.has(id)) continue;
      const pid = canonicalPluginIdForTarget(id);
      const pRec = pluginById.get(pid);
      // 显式停用的插件不再出现在实时拓扑中
      if (pRec && pRec.enabled === false) continue;
      const role = resolveRole(id);
      if (!role) continue;
      seen.add(id);
      seenPluginIds.add(pid);
      const rawLabel = String(s?.label || pRec?.name || id);
      adapters.push({
        id,
        label: canonicalTargetLabel(id, rawLabel),
        role,
        state: normalizeState(s?.state),
        ...(s?.host && s?.port ? { endpoint: `${s.host}:${s.port}` } : {}),
        ...(pRec ? { pluginId: pid, navHash: `#${pid}` } : {}),
      });
    }

    // 补充已挂载但尚未出现在 /api/overview 的动态插件服务（含无端口逻辑服务或新装扩展）
    for (const d of decls) {
      const pid = d.pluginId;
      if (!pid || seen.has(pid) || seenPluginIds.has(pid)) continue;
      const pRec = pluginById.get(pid);
      if (pRec && pRec.enabled === false) continue;
      const role = resolveRole(pid);
      if (!role || role === 'observer') continue;
      seen.add(pid);
      seenPluginIds.add(pid);
      const port = Array.isArray(d.ports) && d.ports.length > 0 ? d.ports[0] : null;
      adapters.push({
        id: pid,
        label: canonicalTargetLabel(pid, String(d.label || pRec?.name || pid)),
        role,
        state: 'unknown',
        ...(port ? { endpoint: `127.0.0.1:${port}` } : {}),
        pluginId: pid,
        navHash: `#${pid}`,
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
      const brainConfig = deps.getBrainConfig ? deps.getBrainConfig() : null;
      sendJson(res, 200, { ok: true, ...snapshot, ...(brainConfig ? { brainConfig } : {}) });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: 'hub_status_failed', detail: String((err as Error)?.message ?? err) });
    }
    return true;
  };
}
