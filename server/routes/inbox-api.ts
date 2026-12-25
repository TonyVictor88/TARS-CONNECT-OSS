// SPDX-License-Identifier: MIT
// Unified read-only owner approval inbox (`GET /api/inbox/pending`).
// Aggregates pending approvals across Entity drift proposals, Save quarantine,
// and Bridge discovery permissions so owners never hunt across pages.
// Zero polling inside this module; zero mutations.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TarsSaveBus } from '../memory/tars-save.ts';
import { bridgeApi } from '../data/local/bridge-client.ts';
import { getEntityDriftStatus, resolveActiveSlotId } from '../../qq-bridge/src/entity-pack.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

export interface InboxPendingItem {
  id: string;
  label: string;
  count: number;
  hash: string;
}

export interface InboxApiDeps {
  repoRoot?: string;
  getEntityPendingCount?: (slotId: string) => number;
  getQuarantinePendingCount?: (slotId: string) => number;
  getDiscoveryPendingCount?: () => Promise<number>;
}

export function createInboxApiHandler(deps: InboxApiDeps = {}) {
  const repoRoot = deps.repoRoot ?? REPO_ROOT;
  const getEntityPendingCount = deps.getEntityPendingCount ?? ((slotId: string) => {
    try {
      return Number(getEntityDriftStatus(repoRoot, { slotId })?.pendingCount || 0);
    } catch {
      return 0;
    }
  });
  const getQuarantinePendingCount = deps.getQuarantinePendingCount ?? ((slotId: string) => {
    try {
      const bus = new TarsSaveBus(path.join(repoRoot, 'user-data', 'saves'));
      return bus.listQuarantine(slotId, 'pending').length;
    } catch {
      return 0;
    }
  });
  const getDiscoveryPendingCount = deps.getDiscoveryPendingCount ?? (async () => {
    try {
      const resp = await bridgeApi('/api/discovery/pending', { timeoutMs: 1000 }) as {
        ok?: boolean;
        items?: unknown[];
      };
      return resp && resp.ok !== false && Array.isArray(resp.items) ? resp.items.length : 0;
    } catch {
      return 0;
    }
  });

  async function collect() {
    const slotId = resolveActiveSlotId(repoRoot);
    const entityCount = Math.max(0, Number(getEntityPendingCount(slotId)) || 0);
    const quarantineCount = Math.max(0, Number(getQuarantinePendingCount(slotId)) || 0);
    const discoveryCount = Math.max(0, Number(await getDiscoveryPendingCount().catch(() => 0)) || 0);

    const items: InboxPendingItem[] = [];
    if (entityCount > 0) {
      items.push({ id: 'entity-drift', label: '实体漂移待审批', count: entityCount, hash: '#entity' });
    }
    if (quarantineCount > 0) {
      items.push({ id: 'save-quarantine', label: '记忆检疫待审', count: quarantineCount, hash: '#archive' });
    }
    if (discoveryCount > 0) {
      items.push({ id: 'bridge-discovery', label: '新通道权限申请', count: discoveryCount, hash: '#overview' });
    }
    const total = items.reduce((sum, x) => sum + x.count, 0);
    return { ok: true, slotId, total, items };
  }

  return async function handleInboxApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (pathname !== '/api/inbox/pending') return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    }
    try {
      sendJson(res, 200, await collect());
    } catch (err) {
      sendJson(res, 500, { ok: false, error: 'inbox_read_failed', detail: String((err as Error)?.message ?? err) });
    }
    return true;
  };
}
