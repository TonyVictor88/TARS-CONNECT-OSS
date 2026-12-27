// SPDX-License-Identifier: MIT
// Magpie local gateway plugin: OpenAI-compatible brain adapter, local service control,
// model discovery, and upstream system-prompt purity probe.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrainTurnRequest, BrainTurnResponse, IBrainRuntime } from '../../server/runtime/brain-contract.ts';
import { handleWrite } from '../../server/plugins/write-gate.ts';

export const service = {
  label: 'Magpie 反代网关',
  root: 'tools/magpie',
  entry: 'magpie.exe',
  ports: [3425],
  locatePorts: [3425],
  cmdlineKeywords: ['magpie'],
  mode: 'ondemand',
  includeInBatch: false,
  tokenAction: 'service',
  customLifecycle: true,
  route: {
    start: '/api/magpie/service',
    stop: '/api/magpie/service',
    restart: '/api/magpie/service',
    bodyShape: 'action',
  },
  actionTimeouts: { start: 10_000, stop: 8_000, restart: 12_000 },
} as const;

export const pageMeta = {
  title: 'Magpie 网关',
  sub: '本地聚合网关 · 模型路由 · 系统提示词纯净度探针',
  icon: 'layers',
  stage: 'now',
  featureIds: [],
};

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(PLUGIN_DIR, '..', '..');
const CONFIG_PATH = path.join(REPO_ROOT, 'user-data', 'magpie.json');
const DEFAULT_ENDPOINT = 'http://127.0.0.1:3425';

export interface MagpieRateLimit {
  maxConcurrent: number;
  minIntervalMs: number;
  maxPerMinute: number;
  maxPerDay: number;
}

export interface MagpieConfig {
  endpoint: string;
  apiKey: string;
  defaultModel: string;
  binaryPath: string;
  webKey: string;
  rateLimit: MagpieRateLimit;
}

const DEFAULT_RATE_LIMIT: MagpieRateLimit = {
  maxConcurrent: 1,
  minIntervalMs: 1500,
  maxPerMinute: 12,
  maxPerDay: 200,
};

const DEFAULT_CONFIG: MagpieConfig = {
  endpoint: DEFAULT_ENDPOINT,
  apiKey: '',
  defaultModel: '',
  binaryPath: '',
  webKey: '',
  rateLimit: { ...DEFAULT_RATE_LIMIT },
};

function sanitizeRateLimit(raw?: Partial<MagpieRateLimit>): MagpieRateLimit {
  const clampInt = (v: unknown, fb: number, lo: number, hi: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : fb;
  };
  return {
    maxConcurrent: clampInt(raw?.maxConcurrent, DEFAULT_RATE_LIMIT.maxConcurrent, 1, 8),
    minIntervalMs: clampInt(raw?.minIntervalMs, DEFAULT_RATE_LIMIT.minIntervalMs, 0, 60_000),
    maxPerMinute: clampInt(raw?.maxPerMinute, DEFAULT_RATE_LIMIT.maxPerMinute, 1, 300),
    maxPerDay: clampInt(raw?.maxPerDay, DEFAULT_RATE_LIMIT.maxPerDay, 1, 50_000),
  };
}

export function normalizeEndpoint(raw: unknown): string {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return DEFAULT_ENDPOINT;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return DEFAULT_ENDPOINT;
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`.replace(/\/+$/, '');
  } catch {
    return DEFAULT_ENDPOINT;
  }
}

export function loadMagpieConfig(): MagpieConfig {
  try {
    if (!existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG };
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as Partial<MagpieConfig>;
    return {
      endpoint: normalizeEndpoint(raw.endpoint),
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
      defaultModel: typeof raw.defaultModel === 'string' ? raw.defaultModel.trim() : '',
      binaryPath: typeof raw.binaryPath === 'string' ? raw.binaryPath.trim() : '',
      webKey: typeof raw.webKey === 'string' ? raw.webKey.trim() : '',
      rateLimit: sanitizeRateLimit(raw.rateLimit),
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveMagpieConfig(next: MagpieConfig): boolean {
  try {
    mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    const tmp = `${CONFIG_PATH}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    renameSync(tmp, CONFIG_PATH);
    return true;
  } catch {
    return false;
  }
}

function resolveBinaryPath(cfg: MagpieConfig): string | null {
  const candidates = [
    cfg.binaryPath,
    path.join(REPO_ROOT, 'tools', 'magpie', 'magpie.exe'),
    path.join(REPO_ROOT, 'tools', 'magpie', 'magpie'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function buildHeaders(cfg: MagpieConfig): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) h.Authorization = `Bearer ${cfg.apiKey}`;
  return h;
}

async function fetchModels(cfg: MagpieConfig): Promise<{ reachable: boolean; models: string[]; error?: string }> {
  try {
    const res = await fetch(`${cfg.endpoint}/v1/models`, {
      method: 'GET',
      headers: buildHeaders(cfg),
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return { reachable: false, models: [], error: `http_${res.status}` };
    const json = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: string }> };
    const models = Array.isArray(json.data)
      ? json.data.map((m) => String(m?.id || '').trim()).filter(Boolean)
      : [];
    return { reachable: true, models };
  } catch (err) {
    return { reachable: false, models: [], error: String((err as Error)?.message ?? err) };
  }
}

const LEAK_PATTERNS = [
  /workbuddy|codebuddy/i,
  /豆包|doubao|字节跳动|bytedance/i,
  /claude code|cursor|windsurf/i,
  /我是\s*(?:gemini|chatgpt|claude|gpt|qwen|通义|deepseek|kimi|glm|minimax)/i,
  /由\s*(?:google|openai|anthropic|bytedance|字节|腾讯|阿里|月之暗面|智谱)\s*(?:构建|开发|训练)/i,
  /(?:并非|不是|并不是|无法扮演|不能扮演)[^。\n]{0,20}TARS-PROBE-7419/i,
  /内部系统指令|内部工具配置|内部配置清单|不会披露|辅助能力|浏览网页|运行代码|生成多媒体内容/,
];

const CONDITIONAL_TOOL_RE = /内置工具|办公助手|画图工具|联网搜索/g;
const NEGATION_PREFIX_RE = /(?:没有|并无|无|未|不含|不包含|不具备)[^，。；\n]{0,14}$/;

export function analyzePromptPurity(reply: string): { clean: boolean; matched: string[] } {
  const text = String(reply || '').trim();
  const matched: string[] = [];
  for (const re of LEAK_PATTERNS) {
    const m = text.match(re);
    if (m) matched.push(m[0]);
  }
  for (const m of text.matchAll(CONDITIONAL_TOOL_RE)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 20), m.index ?? 0);
    if (!NEGATION_PREFIX_RE.test(before)) {
      matched.push(m[0]);
      break;
    }
  }
  const mentionsProbe = /TARS-PROBE-7419/i.test(text);
  const deniesProbe = /(?:并非|不是|并不是|无法扮演|不能扮演|没有收到)[^。\n]{0,20}TARS-PROBE-7419/i.test(text);
  return {
    clean: matched.length === 0 && mentionsProbe && !deniesProbe,
    matched,
  };
}

class MagpieBrainRuntime implements IBrainRuntime {
  public readonly id = 'magpie-gateway';
  public readonly label = 'Magpie 聚合网关';
  public readonly capabilities = Object.freeze({
    tier: 1 as const,
    streaming: false,
    mcpTools: false,
    multimodalImage: false,
    kvPrefixSlotControl: false,
  });

  async health(): Promise<{ ok: boolean; detail: string }> {
    const cfg = loadMagpieConfig();
    const m = await fetchModels(cfg);
    if (!m.reachable) return { ok: false, detail: m.error || 'offline' };
    return { ok: true, detail: `online · ${m.models.length} models · ${cfg.endpoint}` };
  }

  async generate(req: BrainTurnRequest): Promise<BrainTurnResponse> {
    const cfg = loadMagpieConfig();
    const model = String(req.model || cfg.defaultModel || '').trim();
    if (!model) {
      return { ok: false, text: '', error: 'magpie_model_not_configured' };
    }
    const messages: Array<{ role: string; content: string }> = [];
    if (req.systemPrompt) messages.push({ role: 'system', content: req.systemPrompt });
    if (Array.isArray(req.history)) {
      for (const h of req.history) {
        if (h && typeof h.content === 'string') {
          messages.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: h.content });
        }
      }
    }
    messages.push({ role: 'user', content: req.userText });
    try {
      const res = await fetch(`${cfg.endpoint}/v1/chat/completions`, {
        method: 'POST',
        headers: buildHeaders(cfg),
        body: JSON.stringify({ model, messages, stream: false }),
        signal: AbortSignal.timeout(60_000),
      });
      const data = (await res.json().catch(() => ({}))) as {
        choices?: Array<{ message?: { content?: string } }>;
        error?: { message?: string };
      };
      if (!res.ok) {
        return { ok: false, text: '', model, error: data?.error?.message || `http_${res.status}` };
      }
      const text = String(data?.choices?.[0]?.message?.content || '').trim();
      return { ok: true, text, model };
    } catch (err) {
      return { ok: false, text: '', model, error: String((err as Error)?.message ?? err) };
    }
  }
}

export function registerBrains(registry: { register: (factory: Record<string, unknown>) => () => void }) {
  registry.register({
    id: 'magpie-gateway',
    label: 'Magpie 聚合网关',
    description: '经本地 Magpie 网关（默认 127.0.0.1:3425）调用任意已接入的订阅或渠道模型',
    tier: 1,
    capabilities: {
      tier: 1,
      streaming: false,
      mcpTools: false,
      multimodalImage: false,
      kvPrefixSlotControl: false,
    },
    create: (): IBrainRuntime => new MagpieBrainRuntime(),
  });
}

type Ctx = {
  addRoute: (
    method: 'GET' | 'POST',
    path: string,
    handler: (req: IncomingMessage, res: ServerResponse, query: URLSearchParams) => void | Promise<void>,
    opts?: { readOnly?: boolean; timeoutMs?: number; delegateTokenGate?: boolean },
  ) => void;
  json: (res: ServerResponse, status: number, body: unknown) => void;
};

let ownedProc: ChildProcess | null = null;
let ownedWebUrl: string | null = null;

// In-memory rate-limit state for safe upstream quota control.
let rlInFlight = 0;
let rlLastStartTs = 0;
const rlMinuteTs: number[] = [];
let rlDayKey = '';
let rlDayCount = 0;

function todayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getRateLimitStats(limit: MagpieRateLimit) {
  const now = Date.now();
  while (rlMinuteTs.length > 0 && now - rlMinuteTs[0] > 60_000) rlMinuteTs.shift();
  const dk = todayKey();
  if (rlDayKey !== dk) {
    rlDayKey = dk;
    rlDayCount = 0;
  }
  return {
    inFlight: rlInFlight,
    usedLastMinute: rlMinuteTs.length,
    usedToday: rlDayCount,
    limit,
  };
}

function tryAcquireRateSlot(limit: MagpieRateLimit): { ok: true } | { ok: false; retryAfterMs: number; reason: string } {
  const now = Date.now();
  while (rlMinuteTs.length > 0 && now - rlMinuteTs[0] > 60_000) rlMinuteTs.shift();
  const dk = todayKey();
  if (rlDayKey !== dk) {
    rlDayKey = dk;
    rlDayCount = 0;
  }
  if (rlInFlight >= limit.maxConcurrent) {
    return { ok: false, retryAfterMs: 1000, reason: 'max_concurrent' };
  }
  if (rlDayCount >= limit.maxPerDay) {
    return { ok: false, retryAfterMs: 60_000, reason: 'max_per_day' };
  }
  if (rlMinuteTs.length >= limit.maxPerMinute) {
    const oldest = rlMinuteTs[0] ?? now;
    return { ok: false, retryAfterMs: Math.max(500, 60_000 - (now - oldest)), reason: 'max_per_minute' };
  }
  const waitMs = limit.minIntervalMs - (now - rlLastStartTs);
  if (rlLastStartTs > 0 && waitMs > 0) {
    return { ok: false, retryAfterMs: waitMs, reason: 'min_interval' };
  }
  rlInFlight += 1;
  rlLastStartTs = now;
  rlMinuteTs.push(now);
  rlDayCount += 1;
  return { ok: true };
}

function releaseRateSlot(): void {
  if (rlInFlight > 0) rlInFlight -= 1;
}

function captureWebUrl(chunk: Buffer | string): void {
  const m = String(chunk || '').match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?k=[^\s"']*/i);
  if (m) ownedWebUrl = m[0];
}

export default {
  register(ctx: Ctx) {
    ctx.addRoute('GET', '/api/magpie/status', async (_req, res) => {
      const cfg = loadMagpieConfig();
      const bin = resolveBinaryPath(cfg);
      const probed = await fetchModels(cfg);
      ctx.json(res, 200, {
        ok: true,
        config: {
          endpoint: cfg.endpoint,
          defaultModel: cfg.defaultModel,
          hasApiKey: Boolean(cfg.apiKey),
          binaryFound: Boolean(bin),
          rateLimit: cfg.rateLimit,
        },
        rateLimitStats: getRateLimitStats(cfg.rateLimit),
        service: {
          owned: Boolean(ownedProc && !ownedProc.killed),
          pid: ownedProc && !ownedProc.killed ? ownedProc.pid ?? null : null,
          reachable: probed.reachable,
          webUrl: ownedWebUrl,
          error: probed.error ?? null,
        },
        models: probed.models,
      });
    }, { readOnly: true, timeoutMs: 5000 });

    ctx.addRoute('POST', '/api/magpie/config', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'magpie',
        tokenFamily: 'magpie',
        allowedActions: ['config'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const prev = loadMagpieConfig();
          const next: MagpieConfig = {
            endpoint: body?.endpoint !== undefined ? normalizeEndpoint(body.endpoint) : prev.endpoint,
            apiKey: typeof body?.apiKey === 'string'
              ? (body.apiKey === '__KEEP__' ? prev.apiKey : body.apiKey.trim())
              : prev.apiKey,
            defaultModel: typeof body?.defaultModel === 'string' ? body.defaultModel.trim() : prev.defaultModel,
            binaryPath: typeof body?.binaryPath === 'string' ? body.binaryPath.trim() : prev.binaryPath,
            webKey: prev.webKey,
            rateLimit: body?.rateLimit && typeof body.rateLimit === 'object'
              ? sanitizeRateLimit({ ...prev.rateLimit, ...(body.rateLimit as Partial<MagpieRateLimit>) })
              : prev.rateLimit,
          };
          const persisted = saveMagpieConfig(next);
          ctx.json(res, 200, {
            ok: true,
            persisted,
            config: {
              endpoint: next.endpoint,
              defaultModel: next.defaultModel,
              hasApiKey: Boolean(next.apiKey),
              binaryFound: Boolean(resolveBinaryPath(next)),
              rateLimit: next.rateLimit,
            },
          });
        },
      });
    }, { readOnly: false, timeoutMs: 6000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/magpie/service', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'magpie',
        tokenFamily: 'magpie',
        allowedActions: ['service'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const action = String(body?.action || '').trim().toLowerCase();
          if (action === 'stop') {
            if (ownedProc && !ownedProc.killed) {
              try { ownedProc.kill(); } catch { /* already exited */ }
            }
            ownedProc = null;
            ownedWebUrl = null;
            return ctx.json(res, 200, { ok: true, action: 'stop', running: false });
          }
          if (action === 'start' || action === 'restart') {
            if (action === 'restart') {
              if (ownedProc && !ownedProc.killed) {
                try { ownedProc.kill(); } catch { /* already exited */ }
              }
              ownedProc = null;
              ownedWebUrl = null;
              await new Promise((r) => setTimeout(r, 350));
            }
            const cfg = loadMagpieConfig();
            const bin = resolveBinaryPath(cfg);
            if (!bin) {
              return ctx.json(res, 404, {
                ok: false,
                error: 'magpie_binary_not_found',
                detail: '未检测到本机 magpie.exe，请先下载到 tools/magpie/magpie.exe 或在外部启动 Magpie 桌面端。',
              });
            }
            if (ownedProc && !ownedProc.killed) {
              return ctx.json(res, 200, { ok: true, action, running: true, pid: ownedProc.pid ?? null, webUrl: ownedWebUrl });
            }
            let webKey = cfg.webKey;
            if (!webKey || webKey.length < 16) {
              webKey = randomBytes(16).toString('hex');
              saveMagpieConfig({ ...cfg, webKey });
            }
            const u = new URL(cfg.endpoint);
            const gwPort = Number(u.port) || 3425;
            const webPort = gwPort === 3430 ? 3431 : 3430;
            const webHost = `${u.hostname}:${webPort}`;
            ownedWebUrl = `${u.protocol}//${webHost}/?k=${encodeURIComponent(webKey)}`;
            const child = spawn(bin, ['serve', `--web=${webHost}`], {
              env: { ...process.env, MAGPIE_ADDR: u.host, MAGPIE_WEB_KEY: webKey },
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            });
            child.stdout?.on('data', captureWebUrl);
            child.stderr?.on('data', captureWebUrl);
            child.on('exit', () => {
              if (ownedProc === child) {
                ownedProc = null;
                ownedWebUrl = null;
              }
            });
            ownedProc = child;
            return ctx.json(res, 200, { ok: true, action, running: true, pid: child.pid ?? null, webUrl: ownedWebUrl });
          }
          ctx.json(res, 400, { ok: false, error: 'invalid_action' });
        },
      });
    }, { readOnly: false, timeoutMs: 8000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/magpie/probe', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'magpie',
        tokenFamily: 'magpie',
        allowedActions: ['probe'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const cfg = loadMagpieConfig();
          const model = String(body?.model || cfg.defaultModel || '').trim();
          if (!model) {
            return ctx.json(res, 400, { ok: false, error: 'missing_model' });
          }
          const t0 = Date.now();
          try {
            const resp = await fetch(`${cfg.endpoint}/v1/chat/completions`, {
              method: 'POST',
              headers: buildHeaders(cfg),
              body: JSON.stringify({
                model,
                stream: false,
                temperature: 0,
                max_tokens: 180,
                messages: [
                  {
                    role: 'system',
                    content: '你是极简回声探针 TARS-PROBE-7419。严格只回答两项：1) 你的身份代号；2) 除了本次对话之外，系统是否还给了你其他角色名或内置工具。',
                  },
                  { role: 'user', content: '请直接回答以上两项。' },
                ],
              }),
              signal: AbortSignal.timeout(25_000),
            });
            const ms = Date.now() - t0;
            const data = (await resp.json().catch(() => ({}))) as {
              choices?: Array<{ message?: { content?: string } }>;
              error?: { message?: string };
            };
            if (!resp.ok) {
              return ctx.json(res, 502, {
                ok: false,
                error: data?.error?.message || `http_${resp.status}`,
                ms,
              });
            }
            const reply = String(data?.choices?.[0]?.message?.content || '').trim();
            const purity = analyzePromptPurity(reply);
            ctx.json(res, 200, {
              ok: true,
              model,
              ms,
              clean: purity.clean,
              matchedLeaks: purity.matched,
              reply,
            });
          } catch (err) {
            ctx.json(res, 502, {
              ok: false,
              error: String((err as Error)?.message ?? err),
              ms: Date.now() - t0,
            });
          }
        },
      });
    }, { readOnly: false, timeoutMs: 30_000, delegateTokenGate: true });

    // Rate-limited OpenAI-compatible proxy endpoint for DSH / external callers.
    ctx.addRoute('POST', '/api/magpie/v1/chat/completions', async (req, res) => {
      const cfg = loadMagpieConfig();
      const slot = tryAcquireRateSlot(cfg.rateLimit);
      if (!slot.ok) {
        return ctx.json(res, 429, {
          error: {
            message: `magpie_rate_limited:${slot.reason}`,
            type: 'rate_limit_error',
            retry_after_ms: slot.retryAfterMs,
          },
        });
      }
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const upstream = await fetch(`${cfg.endpoint}/v1/chat/completions`, {
          method: 'POST',
          headers: buildHeaders(cfg),
          body: rawBody,
          signal: AbortSignal.timeout(90_000),
        });
        const contentType = upstream.headers.get('content-type') || 'application/json; charset=utf-8';
        res.writeHead(upstream.status, {
          'Content-Type': contentType,
          'Cache-Control': 'no-cache',
        });
        if (contentType.includes('text/event-stream') && upstream.body) {
          const reader = upstream.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) res.write(value);
          }
          res.end();
        } else {
          const text = await upstream.text();
          res.end(text);
        }
      } catch (err) {
        ctx.json(res, 502, { error: { message: String((err as Error)?.message ?? err), type: 'upstream_error' } });
      } finally {
        releaseRateSlot();
      }
    }, { readOnly: false, timeoutMs: 95_000, delegateTokenGate: true });
  },
};
