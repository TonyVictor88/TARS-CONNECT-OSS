// SPDX-License-Identifier: MIT
// Loopback HTTP API for the pluggable BrainRegistry:
//   GET  /api/brains         List registered brain providers (zero secrets exposed)
//   POST /api/brains/active  Persist active brain selection (protected by write-gate settings family)
//   POST /api/brains/health  On-demand health probe for a registered brain provider

import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../plugins/write-gate.ts';
import type { IBrainRegistry } from '../runtime/brain-contract.ts';
import { readPersistedLiteRuntimeConfig } from '../runtime/builtin-brains.ts';
import {
  BRAIN_SELECTION_FILE,
  readBrainSelectionStrict,
  readBrainSelection,
  saveBrainSelectionAtomic,
  type BrainSelectionState,
  type BrainSelectionReadResult,
} from '../runtime/brain-selection.ts';

export {
  BRAIN_SELECTION_FILE,
  readBrainSelectionStrict,
  readBrainSelection,
  saveBrainSelectionAtomic,
  type BrainSelectionState,
  type BrainSelectionReadResult,
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export function createBrainsApiHandler(options: {
  registry: IBrainRegistry;
  selectionFile?: string;
  liteConfigFile?: string;
}) {
  const { registry } = options;
  const selectionFile = options.selectionFile ?? BRAIN_SELECTION_FILE;
  const liteConfigFile = options.liteConfigFile ?? path.join(path.dirname(selectionFile), 'lite-chat.json');

  return async function handleBrainsApi(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    if (pathname !== '/api/brains' && pathname !== '/api/brains/active' && pathname !== '/api/brains/health') {
      return false;
    }

    if (req.method === 'GET' && pathname === '/api/brains') {
      const strict = readBrainSelectionStrict(selectionFile);
      if (!strict.ok || !strict.state) {
        const brains = registry.list().map((b) => ({ ...b, active: false }));
        sendJson(res, 200, {
          ok: true,
          selectionCorrupt: true,
          selectionError: strict.error || 'brain_selection_invalid',
          activeBrainId: null,
          activeModel: null,
          brains,
        });
        return true;
      }
      const sel = strict.state;
      const brains = registry.list().map((b) => ({
        ...b,
        active: b.id === sel.brainId,
      }));
      sendJson(res, 200, {
        ok: true,
        activeBrainId: sel.brainId,
        activeModel: sel.model ?? null,
        brains,
      });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/brains/active') {
      await handleWrite(req, res, {
        pluginId: 'settings',
        tokenFamily: 'settings',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const brainId = typeof body.brainId === 'string' ? body.brainId.trim() : '';
          if (!brainId || !registry.get(brainId)) {
            sendJson(res, 404, { ok: false, error: 'brain_not_registered', brainId });
            return;
          }
          const model = typeof body.model === 'string' && body.model.trim()
            ? body.model.trim().slice(0, 120)
            : undefined;
          const next: BrainSelectionState = {
            schema: 'tars-brain-selection-v1',
            brainId,
            ...(model ? { model } : {}),
            updatedAt: Date.now(),
          };
          saveBrainSelectionAtomic(next, selectionFile);
          sendJson(res, 200, { ok: true, selection: next });
        },
      });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/brains/health') {
      await handleWrite(req, res, {
        pluginId: 'settings',
        tokenFamily: 'settings',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const explicitBrainId = typeof body.brainId === 'string' ? body.brainId.trim() : '';
          let brainId = explicitBrainId;
          let activeModel: string | undefined;
          if (!brainId) {
            const strict = readBrainSelectionStrict(selectionFile);
            if (!strict.ok || !strict.state) {
              sendJson(res, 409, { ok: false, error: strict.error || 'brain_selection_invalid' });
              return;
            }
            brainId = strict.state.brainId;
            if (strict.state.brainId === 'openai-compat' && strict.state.model) {
              activeModel = strict.state.model;
            }
          } else {
            const strict = readBrainSelectionStrict(selectionFile);
            if (strict.ok && strict.state && strict.state.brainId === 'openai-compat' && strict.state.model) {
              activeModel = strict.state.model;
            }
          }
          let probeConfig: Record<string, unknown> | undefined;
          if (brainId === 'openai-compat') {
            const persisted = readPersistedLiteRuntimeConfig(liteConfigFile);
            probeConfig = {
              baseUrl: persisted.baseUrl,
              apiKey: persisted.apiKey,
              model: activeModel || persisted.model,
            };
          }
          const result = await registry.health(brainId, probeConfig);
          sendJson(res, result.ok ? 200 : 503, result);
        },
      });
      return true;
    }

    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  };
}
