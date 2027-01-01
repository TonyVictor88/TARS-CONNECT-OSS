// SPDX-License-Identifier: MIT
// satellite · Cross-platform Thin Satellite Gateway (macOS / Windows CLI + PWA Diamond HUD).
// Exposes scoped pairing-code auth and SSE event streaming without leaking consoleToken.

import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import { createSatelliteHub, type SatellitePermissions } from '../../server/core/satellite-hub.ts';
import { createPassiveTimelineStore } from '../../server/core/passive-timeline.ts';
import { createTinyAsrEngine } from '../../server/core/tinyasr-engine.ts';
import { bridgeApi } from '../../server/data/local/bridge-client.ts';
import { OpenAICompatRuntime } from '../../server/runtime/openai-compat-runtime.ts';
import { readPersistedLiteRuntimeConfig } from '../../server/runtime/builtin-brains.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SATELLITES_FILE = path.join(REPO_ROOT, 'user-data', 'satellites.json');
const TIMELINE_FILE = path.join(REPO_ROOT, 'user-data', 'passive-timeline.jsonl');
const TIMELINE_CFG_FILE = path.join(REPO_ROOT, 'user-data', 'passive-timeline.config.json');

export const pageMeta = {
  sub: '跨端卫星网关 · macOS / Win / PWA 远程接入主脑',
  icon: 'monitor',
  stage: 'now',
  featureIds: [],
};

function discoverLanAddresses(): string[] {
  const out: string[] = [];
  try {
    const nets = os.networkInterfaces();
    for (const items of Object.values(nets)) {
      if (!items) continue;
      for (const n of items) {
        if (n.family === 'IPv4' && !n.internal && n.address) {
          out.push(n.address);
        }
      }
    }
  } catch (err) {
    void err;
  }
  return out.slice(0, 4);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 1_500_000): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) return null;
      chunks.push(buf);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (err) {
    void err;
    return null;
  }
}

function extractBearerToken(req: IncomingMessage, sp: URLSearchParams): string {
  const auth = String(req.headers.authorization ?? '');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const hdr = String(req.headers['x-satellite-token'] ?? '').trim();
  if (hdr) return hdr;
  return (sp.get('satToken') ?? '').trim();
}

function isLoopbackRemote(req: IncomingMessage): boolean {
  const addr = String(req.socket?.remoteAddress ?? '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

async function generateReplyForSatellite(text: string): Promise<{ ok: boolean; reply: string; backend: string }> {
  // Prefer qq-bridge direct chat when online so satellite shares the exact same Vivian/TARS session
  try {
    const res = await bridgeApi('/api/direct-chat', {
      method: 'POST',
      body: { message: text, source: 'satellite' },
      timeoutMs: 25_000,
    }) as Record<string, unknown> | null;
    if (res && res.ok !== false) {
      const reply = String(res.reply ?? res.text ?? '').trim();
      if (reply) return { ok: true, reply, backend: 'qq-bridge' };
    }
  } catch (err) {
    void err;
  }

  // Fallback directly to configured Lite OpenAI-compatible runtime
  try {
    const cfg = readPersistedLiteRuntimeConfig();
    if (cfg && cfg.baseUrl) {
      const rt = new OpenAICompatRuntime({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        defaultModel: cfg.model,
      });
      const out = await rt.generate({
        systemPrompt: '你是运行在家庭主机上的 TARS 伙伴，正在通过轻量卫星终端简短自然地回复用户。',
        history: [],
        userText: text,
      });
      if (out.ok && out.text) return { ok: true, reply: out.text.trim(), backend: 'lite-runtime' };
    }
  } catch (err) {
    void err;
  }

  return { ok: false, reply: '主脑当前离线，消息已送达但暂无法生成回复。', backend: 'offline' };
}

export default {
  async register(ctx) {
    const timeline = createPassiveTimelineStore({
      filePath: TIMELINE_FILE,
      configPath: TIMELINE_CFG_FILE,
    });
    const hub = createSatelliteHub({
      storePath: SATELLITES_FILE,
      timeline,
    });
    const tinyAsr = createTinyAsrEngine({ repoRoot: REPO_ROOT });

    ctx.addRoute('GET', '/api/satellite/status', async (_req, res) => {
      const ips = discoverLanAddresses();
      const baseHost = ips[0] ? `http://${ips[0]}:3210` : 'http://127.0.0.1:3210';
      const pairing = hub.getPairingStatus();
      ctx.json(res, 200, {
        ok: true,
        pairing,
        hud: hub.getHudState(),
        satellites: hub.listSatellites(),
        lanUrls: ips.map((ip) => `http://${ip}:3210/satellite.html`),
        localUrl: 'http://127.0.0.1:3210/satellite.html',
        timelineEnabled: timeline.getConfig().enabled,
        timelineCount: timeline.count(),
        cliHint: pairing.active && pairing.code
          ? `node scripts/tars-satellite.mjs --host ${baseHost} --pair ${pairing.code}`
          : `node scripts/tars-satellite.mjs --host ${baseHost} --pair <配对码>`,
      });
    }, { readOnly: true, cacheMs: 0, timeoutMs: 4000 });

    ctx.addRoute('GET', '/api/satellite/events', async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(String(req.url ?? '/'), 'http://127.0.0.1');
      const token = extractBearerToken(req, url.searchParams);
      const sat = token ? hub.authenticate(token) : null;
      if (!sat && !isLoopbackRemote(req)) {
        ctx.json(res, 401, { ok: false, error: 'satellite_unauthorized' });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const writeEvent = (kind: string, data: Record<string, unknown>) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      writeEvent('hud', hub.getHudState());

      const unsub = hub.subscribe((evt) => {
        writeEvent(evt.kind, { ...evt.data, ts: evt.ts });
      });

      const ping = setInterval(() => {
        writeEvent('ping', { ts: Date.now() });
      }, 20_000);

      const cleanup = () => {
        clearInterval(ping);
        unsub();
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
    }, { readOnly: true, timeoutMs: 0 });

    ctx.addRoute('POST', '/api/satellite/admin', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'satellite',
        tokenFamily: 'satellite',
        allowedActions: ['admin', 'mint-code'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const action = String(obj.action ?? '').trim();
          if (action === 'mint-code') {
            const pairing = hub.mintPairingCode();
            ctx.json(res, 200, { ok: true, pairing });
            return;
          }
          if (action === 'revoke') {
            const id = String(obj.id ?? '').trim();
            const removed = hub.revoke(id);
            ctx.json(res, removed ? 200 : 404, { ok: removed, id });
            return;
          }
          if (action === 'set-permissions') {
            const id = String(obj.id ?? '').trim();
            const patch = (obj.permissions && typeof obj.permissions === 'object'
              ? obj.permissions
              : {}) as Partial<SatellitePermissions>;
            const updated = hub.setPermissions(id, patch);
            if (!updated) {
              ctx.json(res, 404, { ok: false, error: 'satellite_not_found' });
              return;
            }
            ctx.json(res, 200, { ok: true, satellite: updated });
            return;
          }
          ctx.json(res, 400, { ok: false, error: 'unknown_action', action });
        },
      });
    }, { readOnly: false, timeoutMs: 8000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/satellite/client', async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(String(req.url ?? '/'), 'http://127.0.0.1');
      const body = await readJsonBody(req);
      if (!body) {
        ctx.json(res, 400, { ok: false, error: 'invalid_json_or_too_large' });
        return;
      }
      const action = String(body.action ?? '').trim();
      if (action === 'exchange') {
        const result = hub.exchangePairingCode({
          code: String(body.code ?? ''),
          name: typeof body.name === 'string' ? body.name : undefined,
          platform: typeof body.platform === 'string' ? body.platform : undefined,
        });
        ctx.json(res, result.ok ? 200 : 403, result);
        return;
      }

      const token = extractBearerToken(req, url.searchParams);
      const sat = hub.authenticate(token);
      if (!sat) {
        ctx.json(res, 401, { ok: false, error: 'satellite_unauthorized' });
        return;
      }

      if (action === 'heartbeat') {
        const updated = hub.heartbeat(sat.id, {
          app: typeof body.app === 'string' ? body.app : undefined,
          windowTitle: typeof body.windowTitle === 'string' ? body.windowTitle : undefined,
          name: typeof body.name === 'string' ? body.name : undefined,
        });
        ctx.json(res, 200, { ok: true, satellite: updated, hud: hub.getHudState() });
        return;
      }

      if (action === 'frame') {
        const pushed = hub.pushFrame(sat.id, {
          base64: String(body.base64 ?? ''),
          mimeType: typeof body.mimeType === 'string' ? body.mimeType : 'image/jpeg',
        });
        ctx.json(res, pushed.ok ? 200 : 403, pushed);
        return;
      }

      if (action === 'transcribe') {
        if (!sat.permissions.chat) {
          ctx.json(res, 403, { ok: false, error: 'chat_forbidden' });
          return;
        }
        const audioB64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
        if (!audioB64) {
          ctx.json(res, 400, { ok: false, error: 'audio_empty' });
          return;
        }
        try {
          const buf = Buffer.from(audioB64, 'base64');
          if (buf.length === 0 || buf.length > 8 * 1024 * 1024) {
            ctx.json(res, 400, { ok: false, error: 'audio_size_invalid' });
            return;
          }
          const lang = typeof body.lang === 'string' ? body.lang : 'zh-Hans';
          const beam = Number.isInteger(body.beam) ? Number(body.beam) : 1;
          const out = await tinyAsr.transcribeWav(buf, { lang, beam });
          ctx.json(res, 200, out);
        } catch (err) {
          ctx.json(res, 503, {
            ok: false,
            error: err instanceof Error ? err.message : 'tinyasr_failed',
            backend: 'tinyasr-wasm',
          });
        }
        return;
      }

      if (action === 'chat') {
        if (!sat.permissions.chat) {
          ctx.json(res, 403, { ok: false, error: 'chat_forbidden' });
          return;
        }
        const text = String(body.text ?? '').trim();
        if (!text) {
          ctx.json(res, 400, { ok: false, error: 'empty_text' });
          return;
        }
        hub.setHudState('thinking', `收到来自 ${sat.name}：${text.slice(0, 48)}`);
        const out = await generateReplyForSatellite(text);
        hub.setHudState(out.ok ? 'speaking' : 'alert', out.reply);
        hub.broadcast({
          kind: 'reply',
          data: { satelliteId: sat.id, userText: text, reply: out.reply, backend: out.backend },
        });
        ctx.json(res, 200, { ...out, hud: hub.getHudState() });
        return;
      }

      ctx.json(res, 400, { ok: false, error: 'unknown_action', action });
    }, { readOnly: false, timeoutMs: 30_000, delegateTokenGate: true });
  },
};
