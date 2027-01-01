// SPDX-License-Identifier: MIT
// minicpm-omni · Standalone MiniCPM-o 5.5 full-duplex companion plugin.
// Self-manages llama-omni-server.exe on GPU 1 (zero LMC coupling) and bridges
// active entity persona, .tars-save memory, and DSH through the TARS Information Hub.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import { createMiniCpmOmniManager } from '../../server/core/minicpm-omni-manager.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG_PATH = path.join(REPO_ROOT, 'user-data', 'minicpm-omni.json');

export const pageMeta = {
  sub: '全模态陪伴 · MiniCPM-o 5.5 独立全双工引擎 + 性能调优 + 信息中枢互通',
  icon: 'heart',
  stage: 'now',
  featureIds: [],
};

export default {
  async register(ctx) {
    const manager = createMiniCpmOmniManager({
      repoRoot: REPO_ROOT,
      configPath: CONFIG_PATH,
    });

    ctx.addRoute('GET', '/api/minicpm-omni/status', async (_req, res) => {
      const snap = await manager.getStatus();
      ctx.json(res, 200, { ok: true, ...snap });
    }, { readOnly: true, cacheMs: 0, timeoutMs: 6000 });

    ctx.addRoute('GET', '/api/minicpm-omni/events', async (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('event: connected\ndata: {"ok":true}\n\n');
      const unsub = manager.subscribe((event, data) => {
        try {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch (err) {
          void err;
        }
      });
      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch (err) {
          void err;
        }
      }, 15_000);
      req.on('close', () => {
        clearInterval(keepAlive);
        unsub();
      });
    }, { readOnly: true, cacheMs: 0, timeoutMs: 0 });

    ctx.addRoute('POST', '/api/minicpm-omni/config', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'minicpm-omni',
        tokenFamily: 'minicpm-omni',
        allowedActions: ['config'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const updated = manager.updateConfig(body);
          ctx.json(res, 200, { ok: true, config: updated });
        },
      });
    }, { readOnly: false, timeoutMs: 5000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/minicpm-omni/server', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'minicpm-omni',
        tokenFamily: 'minicpm-omni',
        allowedActions: ['server', 'server-start', 'server-stop'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const action = String(obj.action ?? '').trim();
          if (action === 'start') {
            const out = await manager.startServer({ bypassVramGuard: obj.bypassVramGuard === true });
            ctx.json(res, out.ok ? 200 : 409, out);
            return;
          }
          if (action === 'stop') {
            const out = await manager.stopServer();
            ctx.json(res, 200, out);
            return;
          }
          ctx.json(res, 400, { ok: false, error: 'unknown_server_action', action });
        },
      });
    }, { readOnly: false, timeoutMs: 35_000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/minicpm-omni/session', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'minicpm-omni',
        tokenFamily: 'minicpm-omni',
        allowedActions: ['session'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const action = String(obj.action ?? '').trim();
          if (action === 'start') {
            const out = await manager.startSession();
            ctx.json(res, out.ok ? 200 : 409, out);
            return;
          }
          if (action === 'stop') {
            const out = await manager.stopSession({
              writeMemory: typeof obj.writeMemory === 'boolean' ? obj.writeMemory : undefined,
            });
            ctx.json(res, 200, out);
            return;
          }
          if (action === 'break') {
            const out = await manager.interruptSpeaking();
            ctx.json(res, 200, out);
            return;
          }
          ctx.json(res, 400, { ok: false, error: 'unknown_session_action', action });
        },
      });
    }, { readOnly: false, timeoutMs: 30_000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/minicpm-omni/frame', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'minicpm-omni',
        tokenFamily: 'minicpm-omni',
        allowedActions: ['frame'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const out = manager.pushFrame({
            audioBase64: typeof obj.audioBase64 === 'string' ? obj.audioBase64 : undefined,
            videoFrameBase64: typeof obj.videoFrameBase64 === 'string' ? obj.videoFrameBase64 : undefined,
            sampleRate: typeof obj.sampleRate === 'number' ? obj.sampleRate : 16000,
            transcriptNote: typeof obj.transcriptNote === 'string' ? obj.transcriptNote : undefined,
          });
          ctx.json(res, out.ok ? 200 : 409, out);
        },
      });
    }, { readOnly: false, timeoutMs: 10_000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/minicpm-omni/notify', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'minicpm-omni',
        tokenFamily: 'minicpm-omni',
        allowedActions: ['notify'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const out = await manager.notifyFromHub({
            summary: String(obj.summary ?? ''),
            forwardToHub: obj.forwardToHub === true,
          });
          ctx.json(res, out.ok ? 200 : 400, out);
        },
      });
    }, { readOnly: false, timeoutMs: 15_000, delegateTokenGate: true });
  },
};
