// SPDX-License-Identifier: MIT
// TARS Entity-First Hub global DSH brain-model endpoint (`GET/POST /api/hub/brain-model`).
// Loopback-only, explicit DI, optimistic locking (baseRev), and full provenance audit trail.

import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  createHubBrainStore,
  type HubBrainStore,
  type HubBrainUpdateInput,
} from '../core/hub-brain-config.ts';
import { BRIDGE_CONFIG, ROOT } from '../data/local/paths.ts';

export const HUB_BRAIN_STATE_FILE = path.join(ROOT, 'runtime', 'state', 'hub-brain-config.json');

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-cache',
  });
  res.end(payload);
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return true;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function readJsonBody(req: IncomingMessage, maxBytes = 16_384): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (v: Record<string, unknown> | null) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        finish(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) {
          finish({});
          return;
        }
        const parsed = JSON.parse(text);
        finish(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null);
      } catch {
        finish(null);
      }
    });
    req.on('error', () => finish(null));
  });
}

export interface HubBrainApiDeps {
  store?: HubBrainStore;
}

export function createHubBrainModelHandler(deps: HubBrainApiDeps = {}) {
  const store = deps.store ?? createHubBrainStore({
    stateFile: HUB_BRAIN_STATE_FILE,
    legacyBridgeConfigFile: BRIDGE_CONFIG,
    mirrorToLegacyByDefault: true,
  });

  return {
    store,
    async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
      if (pathname !== '/api/hub/brain-model') return false;
      const method = (req.method || 'GET').toUpperCase();
      if (method === 'GET' || method === 'HEAD') {
        const state = store.get();
        sendJson(res, 200, { ok: true, ...state });
        return true;
      }
      if (method === 'POST') {
        if (!isLoopbackAddress(req.socket?.remoteAddress)) {
          sendJson(res, 403, { ok: false, error: 'loopback_only' });
          return true;
        }
        const body = await readJsonBody(req);
        if (!body) {
          sendJson(res, 400, { ok: false, error: 'invalid_json' });
          return true;
        }
        const result = store.update(body as HubBrainUpdateInput);
        if (!result.ok) {
          sendJson(res, result.status, {
            ok: false,
            error: result.error,
            ...(result.currentRev !== undefined ? { currentRev: result.currentRev } : {}),
          });
          return true;
        }
        const sel = result.state.selection;
        if (sel?.provider && sel?.model) {
          const dshBase = (sel.baseUrl || 'http://127.0.0.1:3220').replace(/\/+$/, '');
          void fetch(`${dshBase}/api/vivian/hud-sync-model`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              provider: sel.provider,
              model: sel.model,
              reasoningEffort: sel.privateReasoningEffort || sel.reasoningEffort || 'high',
            }),
            signal: AbortSignal.timeout(4000),
          }).catch(() => {});
        }
        sendJson(res, 200, {
          ok: true,
          changed: result.changed,
          mirrored: result.mirrored,
          ...result.state,
        });
        return true;
      }
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    },
  };
}
