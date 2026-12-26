// SPDX-License-Identifier: MIT
// live-hud · Skydive 风格实时伴随字幕浮窗与双工语音交互插件。
//   GET  /api/live-hud/state      快照 + 上游开源生态目录 + 回环 ASR/TTS 轻量探活
//   GET  /api/live-hud/stream     实时 SSE 字幕 / 语音分块 / 打断 / 准星事件流
//   POST /api/live-hud/config     原子落盘 user-data/live-hud.json（回环地址强校验）
//   POST /api/live-hud/mode       切换伴随只读 / 准星操控 / 静默
//   POST /api/live-hud/interrupt  600ms 语音打断 + 急停准星
//   POST /api/live-hud/reticle    透明准星标注（伴随只读模式硬拒绝 403）
//   POST /api/live-hud/utterance  用户输入字幕 → 转发本机 /api/chat/send → 分句入队并可选合成首句音频
//   POST /api/live-hud/audio      本地回环 ASR 代理（sherpa-onnx / whisper.cpp /inference）

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import {
  createLiveHudBus,
  DEFAULT_LIVE_HUD_CONFIG,
  sanitizeLiveHudConfig,
  type LiveHudConfig,
  type LiveHudEvent,
} from '../../server/core/live-hud-bus.ts';

export const pageMeta = {
  sub: 'Skydive 伴随字幕浮窗 · CPU 识别 / 轻量 TTS / 600ms 打断',
  icon: 'activity',
  stage: 'now',
  featureIds: [],
};

const PROBE_TIMEOUT_MS = 1200;

function loadSavedConfig(filePath: string): LiveHudConfig {
  try {
    if (!fs.existsSync(filePath)) return { ...DEFAULT_LIVE_HUD_CONFIG };
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const sanitized = sanitizeLiveHudConfig(raw, DEFAULT_LIVE_HUD_CONFIG);
    return sanitized.ok ? sanitized.config : { ...DEFAULT_LIVE_HUD_CONFIG };
  } catch {
    return { ...DEFAULT_LIVE_HUD_CONFIG };
  }
}

function saveConfigAtomic(filePath: string, cfg: LiveHudConfig): boolean {
  const payload = JSON.stringify({ schema: 'tars-live-hud-v1', updatedAt: new Date().toISOString(), ...cfg }, null, 2);
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup */
    }
    return false;
  }
}

async function probeEndpoint(baseUrl: string): Promise<{ reachable: boolean; status: number | null; detail: string }> {
  if (!baseUrl) return { reachable: false, status: null, detail: 'unconfigured' };
  const paths = ['/health', '/'];
  for (const suffix of paths) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
    try {
      const r = await fetch(`${baseUrl}${suffix}`, { method: 'GET', signal: ctl.signal });
      clearTimeout(timer);
      if (r.ok) return { reachable: true, status: r.status, detail: `ok (${r.status})` };
      if (suffix === '/health' && r.status === 404) continue;
      return { reachable: false, status: r.status, detail: `http_${r.status}` };
    } catch (err) {
      clearTimeout(timer);
      const e = err as { name?: string; message?: string };
      if (suffix === '/health') continue;
      return {
        reachable: false,
        status: null,
        detail: e?.name === 'AbortError' ? 'timeout' : 'offline',
      };
    }
  }
  return { reachable: false, status: null, detail: 'offline' };
}

function resolveSelfOrigin(req: IncomingMessage): string {
  const host = String(req.headers.host || '127.0.0.1:3210').trim();
  const safeHost = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(host) ? host : '127.0.0.1:3210';
  return `http://${safeHost}`;
}

export default {
  register(ctx: {
    id: string;
    pluginDir: string;
    addRoute: (
      method: 'GET' | 'POST',
      p: string,
      h: (req: IncomingMessage, res: ServerResponse, query: URLSearchParams) => Promise<void> | void,
      opts: Record<string, unknown>,
    ) => void;
    json: (res: ServerResponse, status: number, body: unknown) => void;
    log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  }) {
    const repoRoot = path.resolve(ctx.pluginDir, '..', '..');
    const configPath = path.join(repoRoot, 'user-data', 'live-hud.json');
    const bus = createLiveHudBus(loadSavedConfig(configPath));

    ctx.addRoute(
      'GET',
      '/api/live-hud/state',
      async (_req, res) => {
        const snap = bus.getSnapshot();
        const [asrProbe, ttsProbe] = await Promise.all([
          snap.config.asrBackend === 'browser-webspeech'
            ? Promise.resolve({ reachable: true, status: 200, detail: 'browser_native' })
            : probeEndpoint(snap.config.asrEndpoint),
          snap.config.ttsBackend === 'browser-speech'
            ? Promise.resolve({ reachable: true, status: 200, detail: 'browser_native' })
            : probeEndpoint(snap.config.ttsEndpoint),
        ]);
        ctx.json(res, 200, {
          ok: true,
          ...snap,
          probes: { asr: asrProbe, tts: ttsProbe },
        });
      },
      { readOnly: true, timeoutMs: 5000 },
    );

    ctx.addRoute(
      'GET',
      '/api/live-hud/stream',
      async (req, res) => {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const sendEvent = (name: string, payload: unknown) => {
          try {
            res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
          } catch {
            /* client closed */
          }
        };
        sendEvent('init', bus.getSnapshot());
        const unsub = bus.subscribe((ev: LiveHudEvent) => {
          sendEvent(ev.type, ev);
        });
        const heartbeat = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            /* ignore closed stream */
          }
        }, 25_000);
        req.on('close', () => {
          clearInterval(heartbeat);
          unsub();
        });
      },
      { readOnly: true, timeoutMs: 0 },
    );

    ctx.addRoute(
      'POST',
      '/api/live-hud/config',
      async (req, res) => {
        await handleWrite(req, res, {
          pluginId: 'live-hud',
          tokenFamily: 'live-hud',
          allowedActions: ['config'],
          actionFrom: 'pathTail',
          handler: async ({ body }) => {
            const updated = bus.updateConfig(body || {});
            if (!updated.ok) {
              ctx.json(res, 400, { ok: false, error: updated.error, field: updated.field });
              return;
            }
            const persisted = saveConfigAtomic(configPath, updated.config);
            ctx.json(res, 200, { ok: true, config: updated.config, persisted });
          },
        });
      },
      { readOnly: false, timeoutMs: 8000, delegateTokenGate: true },
    );

    ctx.addRoute(
      'POST',
      '/api/live-hud/mode',
      async (req, res) => {
        await handleWrite(req, res, {
          pluginId: 'live-hud',
          tokenFamily: 'live-hud',
          allowedActions: ['mode', 'mode-companion', 'mode-control'],
          actionFrom: 'pathTail',
          handler: async ({ body }) => {
            const next = bus.setMode(body?.mode);
            if (!next.ok) {
              ctx.json(res, 400, { ok: false, error: next.error });
              return;
            }
            saveConfigAtomic(configPath, next.config);
            ctx.json(res, 200, { ok: true, mode: next.mode, config: next.config });
          },
        });
      },
      { readOnly: false, timeoutMs: 6000, delegateTokenGate: true },
    );

    ctx.addRoute(
      'POST',
      '/api/live-hud/interrupt',
      async (req, res) => {
        await handleWrite(req, res, {
          pluginId: 'live-hud',
          tokenFamily: 'live-hud',
          allowedActions: ['interrupt'],
          actionFrom: 'pathTail',
          handler: async ({ body }) => {
            const reason = typeof body?.reason === 'string' ? body.reason : 'user_barge_in';
            const result = bus.interrupt(reason);
            ctx.json(res, 200, result);
          },
        });
      },
      { readOnly: false, timeoutMs: 6000, delegateTokenGate: true },
    );

    ctx.addRoute(
      'POST',
      '/api/live-hud/reticle',
      async (req, res) => {
        await handleWrite(req, res, {
          pluginId: 'live-hud',
          tokenFamily: 'live-hud',
          allowedActions: ['reticle'],
          actionFrom: 'pathTail',
          handler: async ({ body }) => {
            const r = bus.setReticle(body || {});
            if (!r.ok) {
              ctx.json(res, r.blocked ? 403 : 400, { ok: false, blocked: r.blocked, error: r.reason });
              return;
            }
            ctx.json(res, 200, r);
          },
        });
      },
      { readOnly: false, timeoutMs: 6000, delegateTokenGate: true },
    );

    ctx.addRoute(
      'POST',
      '/api/live-hud/utterance',
      async (req, res) => {
        await handleWrite(req, res, {
          pluginId: 'live-hud',
          tokenFamily: 'live-hud',
          allowedActions: ['utterance'],
          actionFrom: 'pathTail',
          handler: async ({ body }) => {
            const text = typeof body?.text === 'string' ? body.text.trim() : '';
            if (!text) {
              ctx.json(res, 400, { ok: false, error: 'text_empty' });
              return;
            }
            const speaker = typeof body?.speaker === 'string' ? body.speaker.trim() : '你';
            const forwardToBrain = body?.forwardToBrain !== false;
            const userSubtitle = bus.pushSubtitle({ role: 'user', speaker, text });

            if (!forwardToBrain) {
              ctx.json(res, 200, { ok: true, userSubtitle, assistantReply: null, speechChunks: [] });
              return;
            }

            const selfOrigin = resolveSelfOrigin(req);
            const genBefore = bus.getSnapshot().generation;
            let replyText = '';
            let brainError: string | null = null;
            try {
              const tokResp = await fetch(`${selfOrigin}/api/tokens`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pluginId: 'chat', family: 'chat', action: 'send' }),
              });
              const tokData = (await tokResp.json().catch(() => ({}))) as { token?: string };
              const chatResp = await fetch(`${selfOrigin}/api/chat/send`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(tokData.token ? { 'X-Tars-Token': tokData.token } : {}),
                },
                body: JSON.stringify({ text, source: 'live-hud' }),
              });
              const chatJson = (await chatResp.json().catch(() => ({}))) as {
                ok?: boolean;
                reply?: string;
                text?: string;
                assistant?: { text?: string };
                error?: string;
              };
              if (chatResp.ok && chatJson.ok !== false) {
                replyText = String(chatJson.reply || chatJson.assistant?.text || chatJson.text || '').trim();
              } else {
                brainError = String(chatJson.error || `chat_http_${chatResp.status}`);
              }
            } catch (err) {
              brainError = String((err as Error)?.message || 'chat_unreachable');
            }

            if (bus.getSnapshot().generation !== genBefore) {
              ctx.json(res, 200, { ok: true, interrupted: true, userSubtitle, assistantReply: null, speechChunks: [] });
              return;
            }

            if (!replyText) {
              const notice = brainError
                ? `主脑暂未回复（${brainError}），字幕已记录。`
                : '主脑已收到消息，正在后台响应。';
              const sysSub = bus.pushSubtitle({ role: 'system', speaker: '系统', text: notice });
              ctx.json(res, 200, { ok: true, userSubtitle, systemSubtitle: sysSub, brainError, speechChunks: [] });
              return;
            }

            const enqueued = bus.enqueueAssistantSpeech(replyText, {
              speaker: typeof body?.assistantSpeaker === 'string' ? body.assistantSpeaker : '伙伴',
            });
            ctx.json(res, 200, {
              ok: true,
              userSubtitle,
              assistantSubtitle: enqueued.subtitle,
              assistantReply: replyText,
              generation: enqueued.generation,
              speechChunks: enqueued.chunks,
            });
          },
        });
      },
      { readOnly: false, timeoutMs: 120_000, delegateTokenGate: true },
    );

    ctx.addRoute(
      'POST',
      '/api/live-hud/audio',
      async (req, res) => {
        await handleWrite(req, res, {
          pluginId: 'live-hud',
          tokenFamily: 'live-hud',
          allowedActions: ['audio'],
          actionFrom: 'pathTail',
          handler: async ({ body }) => {
            const cfg = bus.getConfig();
            if (cfg.asrBackend === 'browser-webspeech') {
              ctx.json(res, 400, { ok: false, error: 'browser_webspeech_client_side' });
              return;
            }
            const audioB64 = typeof body?.audioBase64 === 'string' ? body.audioBase64.trim() : '';
            if (!audioB64) {
              ctx.json(res, 400, { ok: false, error: 'audio_empty' });
              return;
            }
            const buf = Buffer.from(audioB64, 'base64');
            if (buf.length === 0 || buf.length > 8 * 1024 * 1024) {
              ctx.json(res, 400, { ok: false, error: 'audio_size_invalid' });
              return;
            }
            const targetPath = cfg.asrBackend === 'whisper-cpp' ? '/inference' : '/v1/audio/transcriptions';
            const form = new FormData();
            form.append('file', new Blob([new Uint8Array(buf)], { type: 'audio/wav' }), 'utterance.wav');
            form.set('response_format', 'json');
            try {
              const ctl = new AbortController();
              const timer = setTimeout(() => ctl.abort(), 15_000);
              const r = await fetch(`${cfg.asrEndpoint}${targetPath}`, {
                method: 'POST',
                body: form,
                signal: ctl.signal,
              });
              clearTimeout(timer);
              if (!r.ok) {
                ctx.json(res, 502, { ok: false, error: `asr_http_${r.status}`, backend: cfg.asrBackend });
                return;
              }
              const j = (await r.json().catch(() => ({}))) as { text?: string; transcript?: string };
              const text = String(j.text || j.transcript || '').trim();
              ctx.json(res, 200, { ok: true, text, backend: cfg.asrBackend });
            } catch (err) {
              const e = err as { name?: string; message?: string };
              ctx.json(res, 503, {
                ok: false,
                error: e?.name === 'AbortError' ? 'asr_timeout' : 'asr_unreachable',
                backend: cfg.asrBackend,
                endpoint: cfg.asrEndpoint,
                hint: `请先在本机 ${cfg.asrEndpoint} 启动 ${cfg.asrBackend} 服务，或切到浏览器语音输入`,
              });
            }
          },
        });
      },
      { readOnly: false, timeoutMs: 25_000, delegateTokenGate: true },
    );
  },
};
