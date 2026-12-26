// SPDX-License-Identifier: MIT
// Loopback HTTP API for the pluggable BrainRegistry:
//   GET  /api/brains         List registered brain providers (zero secrets exposed)
//   POST /api/brains/active  Persist active brain selection (protected by write-gate settings family)
//   POST /api/brains/health  On-demand health probe for a registered brain provider

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../plugins/write-gate.ts';
import type { IBrainRegistry } from '../runtime/brain-contract.ts';
import { readPersistedLiteRuntimeConfig } from '../runtime/builtin-brains.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const BRAIN_SELECTION_FILE = path.join(REPO_ROOT, 'user-data', 'brain-selection.json');

export interface BrainSelectionState {
  schema: 'tars-brain-selection-v1';
  brainId: string;
  model?: string;
  updatedAt: number;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export function readBrainSelection(filePath = BRAIN_SELECTION_FILE): BrainSelectionState {
  try {
    if (!fs.existsSync(filePath)) {
      return { schema: 'tars-brain-selection-v1', brainId: 'openai-compat', updatedAt: 0 };
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')) as Partial<BrainSelectionState>;
    const brainId = typeof raw?.brainId === 'string' && raw.brainId.trim() ? raw.brainId.trim() : 'openai-compat';
    const model = typeof raw?.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined;
    return {
      schema: 'tars-brain-selection-v1',
      brainId,
      ...(model ? { model } : {}),
      updatedAt: Number.isFinite(Number(raw?.updatedAt)) ? Number(raw?.updatedAt) : 0,
    };
  } catch {
    return { schema: 'tars-brain-selection-v1', brainId: 'openai-compat', updatedAt: 0 };
  }
}

export function saveBrainSelectionAtomic(state: BrainSelectionState, filePath = BRAIN_SELECTION_FILE): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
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
      const sel = readBrainSelection(selectionFile);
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
          const sel = readBrainSelection(selectionFile);
          const brainId = typeof body.brainId === 'string' && body.brainId.trim()
            ? body.brainId.trim()
            : sel.brainId;
          let probeConfig: Record<string, unknown> | undefined;
          if (brainId === 'openai-compat') {
            const persisted = readPersistedLiteRuntimeConfig(liteConfigFile);
            const activeModel = sel.brainId === 'openai-compat' && sel.model ? sel.model : persisted.model;
            probeConfig = {
              baseUrl: persisted.baseUrl,
              apiKey: persisted.apiKey,
              model: activeModel,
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
