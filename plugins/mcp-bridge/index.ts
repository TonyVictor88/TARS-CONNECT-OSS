// SPDX-License-Identifier: MIT
// mcp-bridge · Standard MCP Server to governed TARS plugin bridge.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELF_PORT } from '../../server/config.ts';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import { createMcpBridgeManager, type SafetyCircuitState } from '../../server/mcp/mcp-client-bridge.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STORE_PATH = path.join(REPO_ROOT, 'user-data', 'mcp-servers.json');
const PLUGINS_ROOT = path.join(REPO_ROOT, 'plugins');

export const pageMeta = {
  sub: 'MCP 生态桥 · 零改码接入标准 MCP Server 并受动作闸管控',
  icon: 'layers',
  stage: 'now',
  featureIds: [],
};

async function currentCircuitState(): Promise<SafetyCircuitState> {
  try {
    const res = await fetch(`http://127.0.0.1:${SELF_PORT}/api/safety-supervisor/status`, {
      signal: AbortSignal.timeout(500),
    });
    if (res.ok) {
      const snap = await res.json() as { circuit?: string; circuitState?: string; state?: string } | null;
      const raw = String(snap?.circuit ?? snap?.circuitState ?? snap?.state ?? 'NORMAL').toUpperCase();
      if (raw === 'ISOLATED' || raw === 'CAUTIOUS') return raw;
    }
  } catch (err) {
    void err;
  }
  return 'NORMAL';
}

export default {
  async register(ctx) {
    const manager = createMcpBridgeManager({ storePath: STORE_PATH });

    ctx.addRoute('GET', '/api/mcp-bridge/status', async (_req, res) => {
      ctx.json(res, 200, {
        ok: true,
        circuit: await currentCircuitState(),
        servers: manager.listStatuses(),
      });
    }, { readOnly: true, cacheMs: 0, timeoutMs: 4000 });

    ctx.addRoute('POST', '/api/mcp-bridge/manage', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'mcp-bridge',
        tokenFamily: 'mcp-bridge',
        allowedActions: ['manage', 'probe-all'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const action = String(obj.action ?? '').trim();
          if (action === 'add') {
            const added = manager.addServer(obj as Record<string, unknown>);
            ctx.json(res, added.ok ? 200 : 400, added);
            return;
          }
          if (action === 'remove') {
            const ok = manager.removeServer(String(obj.id ?? '').trim());
            ctx.json(res, ok ? 200 : 404, { ok });
            return;
          }
          if (action === 'toggle') {
            const updated = manager.toggleServer(String(obj.id ?? '').trim(), {
              enabled: typeof obj.enabled === 'boolean' ? obj.enabled : undefined,
              readOnlyOnly: typeof obj.readOnlyOnly === 'boolean' ? obj.readOnlyOnly : undefined,
            });
            ctx.json(res, updated ? 200 : 404, { ok: Boolean(updated), server: updated });
            return;
          }
          if (action === 'probe') {
            const st = await manager.probeServer(String(obj.id ?? '').trim());
            ctx.json(res, st ? 200 : 404, { ok: Boolean(st), status: st });
            return;
          }
          if (action === 'probe-all') {
            const statuses = [];
            for (const s of manager.listStatuses()) {
              const st = await manager.probeServer(s.config.id);
              if (st) statuses.push(st);
            }
            ctx.json(res, 200, { ok: true, servers: statuses });
            return;
          }
          if (action === 'export-plugin') {
            const exp = manager.exportPlugin(String(obj.id ?? '').trim(), PLUGINS_ROOT);
            ctx.json(res, exp.ok ? 200 : 400, exp);
            return;
          }
          ctx.json(res, 400, { ok: false, error: 'unknown_action', action });
        },
      });
    }, { readOnly: false, timeoutMs: 25_000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/mcp-bridge/call', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'mcp-bridge',
        tokenFamily: 'mcp-bridge',
        allowedActions: ['call'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const out = await manager.callServerTool({
            serverId: String(obj.serverId ?? '').trim(),
            toolName: String(obj.toolName ?? '').trim(),
            args: obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)
              ? (obj.args as Record<string, unknown>)
              : {},
            circuit: await currentCircuitState(),
          });
          ctx.json(res, out.ok ? 200 : 403, out);
        },
      });
    }, { readOnly: false, timeoutMs: 25_000, delegateTokenGate: true });
  },
};
