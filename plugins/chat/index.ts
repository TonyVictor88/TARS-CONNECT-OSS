// chat · 与 VIVIAN 直接对话（console:owner 面板会话）+ 线上/本地模型切换。
//
// 分层：本插件只做「同机转发 + 形状归一」，会话内容、命令解析、DSH 投递全在桥侧
// （qq-bridge `/api/direct-chat`）。下游未就绪时 GET state 仍返回带完整默认字段的 200，
// 前端不会白屏；写接口如实回 downstream_unavailable，不假装成功。
//
// 安全边界：
//  - 桥地址固定本机回环 3100，不接受请求体里的 URL；
//  - 控制台令牌只在服务端读取（qq-bridge/config.json → consoleToken，回退 state/console-token），
//    只作为出站请求头 x-console-token 使用，绝不进响应体、日志或前端；
//  - 请求体上限 12 MiB，含附件说明的文本长度 4000 字（与桥侧口径一致）。

import { existsSync, promises as fs, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { BRIDGE_CONFIG } from '../../server/config.ts';
import { probeTcp } from '../../server/probe.ts';
import { TarsSaveBus } from '../../server/memory/tars-save.ts';
import { assembleUserWithDelta } from '../../server/runtime/brain-contract.ts';
import { OpenAICompatRuntime } from '../../server/runtime/openai-compat-runtime.ts';
import type { IBrainRegistry } from '../../server/runtime/brain-contract.ts';
import { loadBrainSystemPromptForSlot } from '../../server/core/cognitive-layers.mjs';
import { readBrainSelectionStrict } from '../../server/runtime/brain-selection.ts';

const CHAT_REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const LITE_CONFIG_PATH = join(CHAT_REPO_ROOT, 'user-data', 'lite-chat.json');
const BRAIN_SELECTION_PATH = join(CHAT_REPO_ROOT, 'user-data', 'brain-selection.json');
const LITE_SAVES_ROOT = join(CHAT_REPO_ROOT, 'user-data', 'saves');
const ACTIVE_SAVE_PATH = join(CHAT_REPO_ROOT, 'runtime', 'active-save.json');
type LiteHistoryEntry = { id: number; role: 'user' | 'assistant'; content: string; ts: number };
const liteHistories = new Map<string, LiteHistoryEntry[]>();
const liteSessionEpochs = new Map<string, number>();
let liteMsgSeq = 0;

function readActiveSaveSlot(fallback: string): string {
  const active = readJsonFile(ACTIVE_SAVE_PATH);
  const slotId = optString(active.slotId);
  return slotId || fallback || 'default';
}

function normalizeLiteBaseUrl(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const proto = u.protocol.toLowerCase();
    const host = u.hostname.toLowerCase();
    const defaultPort = (proto === 'https:' && u.port === '443') || (proto === 'http:' && u.port === '80');
    const port = u.port && !defaultPort ? `:${u.port}` : '';
    const pathname = u.pathname.replace(/\/+$/, '');
    return `${proto}//${host}${port}${pathname}`;
  } catch {
    return s.replace(/\/+$/, '');
  }
}

function readSlotGeneration(slotId: string): string {
  const manifest = readJsonFile(join(LITE_SAVES_ROOT, slotId, 'save.manifest.json'));
  const restoredAt = typeof manifest.lastRestoredAt === 'number' || typeof manifest.lastRestoredAt === 'string'
    ? String(manifest.lastRestoredAt)
    : '0';
  // 仅使用专属读档代际 lastRestoredAt，普通 remember 更新 updatedAt 不得截断当前对话历史。
  return restoredAt;
}

function setLiteHistoryBounded(key: string, value: LiteHistoryEntry[]): void {
  if (liteHistories.has(key)) liteHistories.delete(key);
  liteHistories.set(key, value);
  while (liteHistories.size > 24) {
    const oldest = liteHistories.keys().next().value;
    if (oldest === undefined) break;
    liteHistories.delete(oldest);
  }
}

type EffectiveChatDestination =
  | { kind: 'unconfigured' }
  | {
    kind: 'selection_invalid';
    error: string;
    saveSlot: string;
    agentName: string;
    systemPrompt: string;
  }
  | {
    kind: 'unavailable';
    brainId: string;
    provider: string;
    model: string;
    baseUrlKey: string;
    saveSlot: string;
    agentName: string;
    systemPrompt: string;
  }
  | {
    kind: 'lite' | 'plugin';
    brainId: string;
    provider: string;
    model: string;
    baseUrlKey: string;
    saveSlot: string;
    agentName: string;
    systemPrompt: string;
    liteCfg: LiteChatConfig | null;
  };

async function loadBrainRegistrySafe(): Promise<IBrainRegistry | null> {
  try {
    const rtMod = await import('../../server/plugins/runtime.ts');
    if (typeof rtMod.getBrainRegistry === 'function') {
      return rtMod.getBrainRegistry() as unknown as IBrainRegistry | null;
    }
  } catch {
    return null;
  }
  return null;
}

function resolveEffectiveDestination(
  liteCfg: LiteChatConfig | null,
  registry: IBrainRegistry | null,
  brainSelOverride?: Record<string, unknown>,
  selectionFile = BRAIN_SELECTION_PATH,
): EffectiveChatDestination {
  const agentName = liteCfg?.agentName || optString(process.env.TARS_AGENT_NAME) || 'AI 伙伴';
  const saveSlot = liteCfg?.saveSlot || readActiveSaveSlot('default');
  const systemPrompt = liteCfg?.systemPrompt || `你是 ${agentName}，一个自然、真诚、简练的本地优先 AI 伙伴。`;

  let brainSel: Record<string, unknown>;
  if (brainSelOverride !== undefined) {
    brainSel = brainSelOverride;
  } else {
    const strict = readBrainSelectionStrict(selectionFile);
    if (!strict.ok || !strict.state) {
      // Fail-closed when brain-selection.json exists but is corrupt, unreadable, or missing brainId.
      return {
        kind: 'selection_invalid',
        error: strict.error || 'brain_selection_invalid',
        saveSlot,
        agentName,
        systemPrompt,
      };
    }
    brainSel = strict.state as unknown as Record<string, unknown>;
  }
  const rawBrainId = optString(brainSel.brainId);
  const selectedBrainId = rawBrainId || 'openai-compat';
  const selectedModel = optString(brainSel.model);

  if (selectedBrainId !== 'openai-compat') {
    const registered = Boolean(registry && typeof registry.get === 'function' && registry.get(selectedBrainId));
    const model = selectedModel || liteCfg?.model || selectedBrainId;
    const baseUrlKey = `brain:${selectedBrainId}`;
    if (!registered) {
      // Fail-closed: explicit non-default brain is disabled/unregistered -> NEVER silently fall back to Lite URL.
      return {
        kind: 'unavailable',
        brainId: selectedBrainId,
        provider: selectedBrainId,
        model,
        baseUrlKey,
        saveSlot,
        agentName,
        systemPrompt,
      };
    }
    return {
      kind: 'plugin',
      brainId: selectedBrainId,
      provider: selectedBrainId,
      model,
      baseUrlKey,
      saveSlot,
      agentName,
      systemPrompt,
      liteCfg,
    };
  }

  if (!liteCfg) return { kind: 'unconfigured' };
  const model = selectedModel || liteCfg.model;
  return {
    kind: 'lite',
    brainId: 'openai-compat',
    provider: 'openai-compat',
    model,
    baseUrlKey: normalizeLiteBaseUrl(liteCfg.baseUrl),
    saveSlot: liteCfg.saveSlot,
    agentName: liteCfg.agentName,
    systemPrompt: liteCfg.systemPrompt,
    liteCfg,
  };
}

function epochKeyFor(chatKey: string, dest: { saveSlot: string; brainId: string; baseUrlKey: string }): string {
  return `${chatKey}::${dest.saveSlot}::${dest.brainId}::${dest.baseUrlKey}`;
}

/**
 * 会话上下文隔离策略：
 * - 跨提供方（brainId 或 baseUrlKey 变化）一律隔离为独立新会话，绝不跨大脑携带历史；
 * - 同一提供方内切换模型（如 fixture-a -> model-B）默认保留当前会话上下文，同时 state / /status 明确显示当前实际模型。
 */
function buildDestContextKey(
  chatKey: string,
  dest: { saveSlot: string; brainId: string; baseUrlKey: string },
): string {
  const epoch = liteSessionEpochs.get(epochKeyFor(chatKey, dest)) ?? 0;
  const gen = readSlotGeneration(dest.saveSlot);
  return `${chatKey}::${dest.saveSlot}::${dest.brainId}::${dest.baseUrlKey}::${gen}::${epoch}`;
}

function formatDestSessionId(
  chatKey: string,
  dest: { saveSlot: string; brainId: string; baseUrlKey: string },
): string {
  const epoch = liteSessionEpochs.get(epochKeyFor(chatKey, dest)) ?? 0;
  const gen = readSlotGeneration(dest.saveSlot);
  const baseHash = createHash('sha256').update(`${dest.brainId}|${dest.baseUrlKey}`).digest('hex').slice(0, 12);
  return `lite:${chatKey}:${dest.saveSlot}:${dest.brainId}:${baseHash}:${gen}:${epoch}`;
}

function formatLiteMessages(hist: LiteHistoryEntry[], key: string) {
  return hist.map((m) => ({
    id: `lite-${m.id}`,
    seq: m.id,
    role: m.role,
    text: m.content,
    time: new Date(m.ts).toISOString(),
    key,
  }));
}

type LiteChatConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  agentName: string;
  systemPrompt: string;
  saveSlot: string;
};

function readLiteConfig(): LiteChatConfig | null {
  const fileCfg = readJsonFile(LITE_CONFIG_PATH);
  const fileBaseUrl = optString(fileCfg.baseUrl);
  const baseUrl = fileBaseUrl || optString(process.env.OPENAI_BASE_URL);
  const model = optString(fileCfg.model) || optString(process.env.OPENAI_MODEL);
  if (!baseUrl || !model) return null;
  const agentName = optString(fileCfg.agentName) || optString(process.env.TARS_AGENT_NAME) || 'AI 伙伴';
  const configuredSlot = optString(fileCfg.saveSlot) || 'default';
  const fileApiKey = optString(fileCfg.apiKey);
  const explicitlyCleared = fileCfg.apiKeyCleared === true;
  // 若文件已配置了 baseUrl（尤其换主机或显式清空 apiKeyCleared=true），绝不回退到环境变量密钥。
  const apiKey = fileApiKey
    ? fileApiKey
    : (explicitlyCleared || Boolean(fileBaseUrl) ? '' : optString(process.env.OPENAI_API_KEY));
  return {
    baseUrl,
    apiKey,
    model,
    agentName,
    systemPrompt: optString(fileCfg.systemPrompt) || `你是 ${agentName}，一个自然、真诚、简练的本地优先 AI 伙伴。`,
    saveSlot: readActiveSaveSlot(configuredSlot),
  };
}

function compileSlotPromptForDest(
  dest: { saveSlot: string; systemPrompt: string; agentName: string },
  repoRoot = CHAT_REPO_ROOT,
): { systemPrompt: string; agentName: string; personaSource: string; hasSubstantivePersona: boolean } {
  try {
    const compiled = loadBrainSystemPromptForSlot(repoRoot, {
      slotId: dest.saveSlot,
      fallbackPrompt: dest.systemPrompt,
    });
    return {
      systemPrompt: compiled.systemPrompt,
      agentName: compiled.entityConfig?.displayName || dest.agentName,
      personaSource: compiled.source,
      hasSubstantivePersona: compiled.hasSubstantivePersona,
    };
  } catch {
    return {
      systemPrompt: dest.systemPrompt,
      agentName: dest.agentName,
      personaSource: 'fallback',
      hasSubstantivePersona: false,
    };
  }
}

function getLiteSaveBus(cfg: Pick<LiteChatConfig, 'saveSlot' | 'agentName' | 'systemPrompt'>): TarsSaveBus | null {
  try {
    const bus = new TarsSaveBus(LITE_SAVES_ROOT);
    if (!bus.listSlots().some((s) => s.slotId === cfg.saveSlot)) {
      bus.createSlot({ slotId: cfg.saveSlot, agentName: cfg.agentName, personaText: cfg.systemPrompt });
    }
    return bus;
  } catch {
    return null;
  }
}

export const pageMeta = { title: '对话', sub: 'AI 伙伴直聊 · 支持 Lite 无桥直连与桥接模式', icon: 'terminal', stage: 'now', featureIds: [] };

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = 3100;
const BRIDGE_BASE = `http://${BRIDGE_HOST}:${BRIDGE_PORT}`;
const LMC_PORT = 8080;
const DSH_FALLBACK_PORT = 3220;
const DEFAULT_KEY = 'console:owner';
const PROBE_TIMEOUT_MS = 800;
const HTTP_TIMEOUT_MS = 8000;
const SEND_TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const MAX_TEXT_CHARS = 4000;
const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const SAFE_NAME_RE = /[^A-Za-z0-9._\u4e00-\u9fa5-]+/g;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

const COMMANDS = [
  '/model',
  '/model cloud',
  '/model local',
  '/model se local',
  '/model se cloud',
  '/new',
  '/status',
  '/silent',
  '/active',
];

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

type JsonObject = Record<string, unknown>;

type Ctx = {
  id: string;
  pluginDir: string;
  addRoute: (
    method: 'GET' | 'POST',
    path: string,
    handler: (req: IncomingMessage, res: ServerResponse, query: URLSearchParams) => Promise<void> | void,
    opts: Record<string, unknown>,
  ) => void;
  json: (res: ServerResponse, status: number, body: unknown) => void;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
};

type HttpResult = { ok: boolean; status: number; body: unknown };

type ChatMessage = {
  id: string | null;
  seq: number | null;
  role: 'user' | 'assistant' | 'system';
  speaker: 'owner' | 'vivian' | 'system-fact';
  channel: 'chat' | 'watch';
  wake?: JsonObject;
  text: string;
  at: string | null;
};

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function asObject(v: unknown): JsonObject {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObject) : {};
}

function optString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function readJsonFile(file: string): JsonObject {
  try {
    if (!existsSync(file)) return {};
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return asObject(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** 与 server/routes/gate.ts 同口径：配置优先，回退 qq-bridge/state/console-token。 */
function readConsoleToken(cfg: JsonObject): string {
  const configured = optString(cfg.consoleToken);
  if (TOKEN_RE.test(configured)) return configured;
  try {
    const fallback = join(dirname(BRIDGE_CONFIG), 'state', 'console-token');
    if (!existsSync(fallback)) return '';
    const value = readFileSync(fallback, 'utf8').trim();
    return TOKEN_RE.test(value) ? value : '';
  } catch {
    return '';
  }
}

/** 桥侧 dsh 配置：端口从 baseUrl 解析，缺省 3220；模型字段用于下游不可达时的兜底展示。 */
function readDshConfig(cfg: JsonObject): JsonObject {
  return asObject(cfg.dsh);
}

function dshPortOf(dsh: JsonObject): number {
  const baseUrl = optString(dsh.baseUrl);
  if (baseUrl !== '') {
    try {
      const parsed = new URL(baseUrl);
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port > 0 && port < 65536) return port;
    } catch {
      /* 非法 baseUrl 回落默认端口 */
    }
  }
  return DSH_FALLBACK_PORT;
}

function bridgeHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== '') headers['x-console-token'] = token;
  return headers;
}

/** 带超时的同机回环请求；网络失败 / 超时一律回 null，不抛。 */
async function httpJson(url: string, init: RequestInit, timeoutMs: number, onRefused?: () => void): Promise<HttpResult | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...init, signal: ctl.signal });
    const text = await resp.text();
    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text);
      } catch {
        body = text.slice(0, 400);
      }
    }
    return { ok: resp.ok, status: resp.status, body };
  } catch (err) {
    if ((err as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED') onRefused?.();
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 解析会话来源 key：只认 console:owner / console:watch；缺失、空串或任何其它值
 * 一律回落到 DEFAULT_KEY（console:owner），不抛 400，保证旧调用方零变化。
 */
function resolveChatKey(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value === 'console:owner' || value === 'console:watch' ? value : DEFAULT_KEY;
}

function normalizeMessages(raw: unknown, key: string = DEFAULT_KEY): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  for (const item of raw) {
    const msg = asObject(item);
    const text = typeof msg.text === 'string' ? msg.text : '';
    if (text.trim() === '') continue;
    const roleRaw = optString(msg.role);
    const role: ChatMessage['role'] =
      roleRaw === 'user' || roleRaw === 'assistant' || roleRaw === 'system' ? roleRaw : 'system';

    // channel 推断顺序：① 条目自带 channel → ② via==='watch' → ③ 按 key 回退（KN-239）。
    const channelRaw = optString(msg.channel);
    const viaRaw = optString(msg.via);
    const channel: ChatMessage['channel'] =
      channelRaw === 'watch' || channelRaw === 'chat'
        ? channelRaw
        : viaRaw === 'watch'
          ? 'watch'
          : key === 'console:watch'
            ? 'watch'
            : 'chat';

    // speaker：先取自带合法值，再按 role 推断。
    const speakerRaw = optString(msg.speaker);
    const speaker: ChatMessage['speaker'] =
      speakerRaw === 'owner' || speakerRaw === 'vivian' || speakerRaw === 'system-fact'
        ? speakerRaw
        : role === 'user'
          ? 'owner'
          : role === 'assistant'
            ? 'vivian'
            : 'system-fact';

    out.push({
      id: typeof msg.id === 'string' && msg.id !== '' ? msg.id : null,
      seq: typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : null,
      role,
      speaker,
      channel,
      ...(msg.wake && typeof msg.wake === 'object' ? { wake: asObject(msg.wake) } : {}),
      text,
      at: typeof msg.at === 'string' && msg.at !== '' ? msg.at : null,
    });
  }
  return out;
}

function normalizeModel(raw: unknown, dsh: JsonObject): JsonObject {
  const src = asObject(raw);
  const provider = optString(src.provider) || optString(dsh.provider) || 'deepseek-official';
  const model = optString(src.model) || optString(dsh.model) || 'deepseek-flash';
  const lmcModels = Array.isArray(src.lmcModels)
    ? src.lmcModels.filter((m): m is string => typeof m === 'string' && m.trim() !== '')
    : [];
  const lmcActiveModel = optString(src.lmcActiveModel) || null;
  return {
    provider,
    model,
    reasoningEffort: optString(src.reasoningEffort) || optString(dsh.reasoningEffort) || 'medium',
    localModel: lmcActiveModel || optString(src.localModel) || optString(dsh.localModel) || 'LMC CHAT',
    cloudModel: optString(src.cloudModel) || optString(dsh.fallbackModel) || 'deepseek-flash',
    override: src.override ?? null,
    usingFallback: src.usingFallback === true,
    lmcModels,
    lmcActiveModel,
  };
}

type Upload = { path: string; buf: Buffer };

// 先算出最终文本和字节预算。显式 path 只参与文本，永不加入本次所有的文件清单。
function planAttachments(raw: unknown) {
  const dir = join(dirname(BRIDGE_CONFIG), 'state', 'direct-chat-uploads', randomUUID());
  const notes: string[] = [];
  const files: Upload[] = [];
  const list = Array.isArray(raw) ? raw : [];
  if (list.length > MAX_ATTACHMENTS) throw new Error('too_many_attachments');
  let total = 0;
  for (const [i, value] of list.entries()) {
    const item = asObject(value);
    const fallback = 'file-' + (i + 1);
    const name = basename(optString(item.name)).replace(SAFE_NAME_RE, '_').slice(0, 80) || fallback;
    let file = optString(item.path);
    const b64 = optString(item.dataBase64);
    if (b64) {
      const data = b64.replace(/={1,2}$/, '');
      if (data.length % 4 === 1 || (data.length !== b64.length && b64.length % 4 !== 0)
          || /[^a-zA-Z0-9+/_-]/.test(data)) throw new Error('invalid_attachment');
      const buf = Buffer.from(b64, 'base64');
      total += buf.length;
      if (!buf.length) throw new Error('invalid_attachment');
      if (buf.length > MAX_ATTACHMENT_BYTES || total > MAX_BODY_BYTES * 3 / 4) throw new Error('attachment_too_large');
      file = join(dir, i + '-' + name);
      files.push({ path: file, buf });
    }
    if (!file) throw new Error('invalid_attachment');
    notes.push(`[附件: ${name} · 路径: ${file.replace(/\\/g, '/')}]`);
  }
  return { dir, notes, files };
}

async function storeUploads(plan: ReturnType<typeof planAttachments>, ctx: Ctx) {
  const owned: string[] = [];
  async function discard() {
    for (const file of owned) {
      try { await fs.unlink(file); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') ctx.log('warn', '附件副本清理失败'); }
    }
    // 非递归，防止误删本次请求没有创建的文件。
    try { await fs.rmdir(plan.dir); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') ctx.log('warn', '附件暂存目录未清空'); }
  }
  await fs.mkdir(dirname(plan.dir), { recursive: true, mode: 0o700 });
  await fs.mkdir(plan.dir, { mode: 0o700 });
  try {
    for (const file of plan.files) {
      const handle = await fs.open(file.path, 'wx', 0o600);
      owned.push(file.path);
      try { await handle.writeFile(file.buf); }
      finally { await handle.close(); }
    }
  } catch (error) {
    await discard();
    throw error;
  }
  return discard;
}

/** 读请求体并解析成对象；超过上限或非对象一律抛（调用方回 400 bad_json）。 */
async function readJsonObject(req: IncomingMessage, maxBytes: number): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk: Buffer) => {
      if (total > maxBytes) return;
      total += chunk.length;
      if (total > maxBytes) {
        reject(new RangeError('body_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('aborted', () => reject(new Error('aborted')));
    req.on('end', () => resolve());
    req.on('error', (err) => reject(err));
  });
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw === '') return {};
  const parsed = JSON.parse(raw) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('body_not_object');
  }
  return parsed as JsonObject;
}

/* ------------------------------------------------------------------ */
/* 注册                                                               */
/* ------------------------------------------------------------------ */

export const __test = {
  resolveEffectiveDestination,
  buildDestContextKey,
  formatDestSessionId,
  epochKeyFor,
  compileSlotPromptForDest,
};

export default {
  register(ctx: Ctx) {
    /* --- GET /api/chat/state --------------------------------------- */

    ctx.addRoute(
      'GET',
      '/api/chat/state',
      async (_req: IncomingMessage, res: ServerResponse, query: URLSearchParams) => {
        const cfg = readJsonFile(BRIDGE_CONFIG);
        const dsh = readDshConfig(cfg);
        const dshPort = dshPortOf(dsh);
        const token = readConsoleToken(cfg);
        const key = resolveChatKey(query ? query.get('key') : null);

        const [bridgeProbe, lmcProbe, dshProbe] = await Promise.all([
          probeTcp(BRIDGE_HOST, BRIDGE_PORT, PROBE_TIMEOUT_MS),
          probeTcp(BRIDGE_HOST, LMC_PORT, PROBE_TIMEOUT_MS),
          probeTcp(BRIDGE_HOST, dshPort, PROBE_TIMEOUT_MS),
        ]);

        let payload: JsonObject | null = null;
        let catalog: JsonObject | null = null;
        if (bridgeProbe.up) {
          const [chatRes, catalogRes] = await Promise.all([
            httpJson(
              BRIDGE_BASE + '/api/direct-chat?key=' + encodeURIComponent(key),
              { method: 'GET', headers: bridgeHeaders(token) },
              HTTP_TIMEOUT_MS,
            ),
            httpJson(
              BRIDGE_BASE + '/api/dsh/model',
              { method: 'GET', headers: bridgeHeaders(token) },
              HTTP_TIMEOUT_MS,
            ),
          ]);
          if (chatRes && chatRes.ok) payload = asObject(chatRes.body);
          if (catalogRes && catalogRes.ok) catalog = asObject(catalogRes.body);
        }

        const down = payload ?? {};
        const downModel = payload && payload.model !== undefined ? payload.model : catalog;
        const liteCfg = !bridgeProbe.up ? readLiteConfig() : null;
        const registry = !bridgeProbe.up ? await loadBrainRegistrySafe() : null;
        const dest = !bridgeProbe.up ? resolveEffectiveDestination(liteCfg, registry) : { kind: 'unconfigured' as const };
        const hasDirectDest = dest.kind === 'lite' || dest.kind === 'plugin' || dest.kind === 'unavailable';
        const isLoopbackLite = (() => {
          if (!liteCfg?.baseUrl) return false;
          try {
            const h = new URL(liteCfg.baseUrl).hostname.toLowerCase();
            return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
          } catch {
            return false;
          }
        })();
        const model = hasDirectDest
          ? {
            provider: dest.provider,
            model: dest.model,
            mode: 'lite',
            isLoopback: dest.kind === 'lite' ? isLoopbackLite : false,
            reasoningEffort: null,
            catalog: [dest.model],
          }
          : normalizeModel(downModel, dsh);
        const liteMessages = hasDirectDest
          ? formatLiteMessages(liteHistories.get(buildDestContextKey(key, dest)) ?? [], key)
          : null;
        const compiledStatePrompt = hasDirectDest ? compileSlotPromptForDest(dest) : null;

        ctx.json(res, 200, {
          ok: true,
          mode: bridgeProbe.up ? 'bridge' : (dest.kind === 'selection_invalid' ? 'offline' : (hasDirectDest ? 'lite' : 'offline')),
          liteConfigured: Boolean(liteCfg),
          activeBrainId: hasDirectDest ? dest.brainId : null,
          brainAvailable: bridgeProbe.up ? true : (dest.kind === 'lite' || dest.kind === 'plugin'),
          ...(dest.kind === 'selection_invalid' ? { selectionError: dest.error } : {}),
          personaSource: compiledStatePrompt ? compiledStatePrompt.personaSource : null,
          agentName: compiledStatePrompt ? compiledStatePrompt.agentName : null,
          saveSlot: hasDirectDest ? dest.saveSlot : null,
          bridgeOnline: bridgeProbe.up === true,
          key,
          sessionId: typeof down.sessionId === 'string' && down.sessionId !== '' ? down.sessionId : (hasDirectDest ? formatDestSessionId(key, dest) : null),
          dshReady:
            typeof down.dshReady === 'boolean'
              ? down.dshReady
              : (hasDirectDest ? dest.kind !== 'unavailable' : dshProbe.up === true && optString(model.model) !== ''),
          dshUp: dshProbe.up === true,
          lmcUp: lmcProbe.up === true,
          busy: down.busy === true,
          role: typeof down.role === 'string' && down.role !== '' ? down.role : (compiledStatePrompt ? compiledStatePrompt.agentName : null),
          model,
          messages: liteMessages ?? normalizeMessages(down.messages, key),
          commands: Array.isArray(down.commands)
            ? down.commands.filter((c): c is string => typeof c === 'string' && c !== '')
            : (hasDirectDest ? ['/new', '/status'] : COMMANDS.slice()),
        });
      },
      { readOnly: true, timeoutMs: 12_000 },
    );

    /* --- POST /api/chat/send --------------------------------------- */

    ctx.addRoute(
      'POST',
      '/api/chat/send',
      async (req: IncomingMessage, res: ServerResponse) => {
        let body: JsonObject;
        try {
          body = await readJsonObject(req, MAX_BODY_BYTES);
        } catch (error) {
          const large = (error as Error)?.message === 'body_too_large';
          ctx.json(res, large ? 413 : 400, { ok: false, error: large ? 'body_too_large' : 'bad_json' });
          return;
        }

        const clear = body.action === 'clear';
        const rawText = typeof body.text === 'string' ? body.text.trim() : '';
        let uploads: ReturnType<typeof planAttachments>;
        try { uploads = planAttachments(clear ? [] : body.attachments); }
        catch (err) {
          const code = (err as Error).message;
          ctx.json(res, code === 'attachment_too_large' ? 413 : 400, { ok: false, error: code });
          return;
        }
        const attachmentNotes = uploads.notes;
        const text = attachmentNotes.length > 0
          ? (rawText !== '' ? `${rawText}\n${attachmentNotes.join('\n')}` : `${attachmentNotes.join('\n')}\n请查看上述文件。`)
          : rawText;
        if (!clear && text === '') {
          ctx.json(res, 400, { ok: false, error: 'text_empty' });
          return;
        }
        if (text.length > MAX_TEXT_CHARS) {
          ctx.json(res, 400, { ok: false, error: 'text_too_long', max: MAX_TEXT_CHARS });
          return;
        }

        const cfg = readJsonFile(BRIDGE_CONFIG);
        const token = readConsoleToken(cfg);
        const chatKey = resolveChatKey(body.key);
        const outbound = clear ? { action: 'clear', key: chatKey } : { text, key: chatKey };

        let discard: (() => Promise<void>) | undefined;
        if (uploads.files.length) {
          const probe = await probeTcp(BRIDGE_HOST, BRIDGE_PORT, PROBE_TIMEOUT_MS);
          if (!probe.up) {
            ctx.json(res, 503, { ok: false, error: 'downstream_unavailable', detail: 'bridge_unreachable', recorded: false });
            return;
          }
          try { discard = await storeUploads(uploads, ctx); }
          catch {
            ctx.json(res, 500, { ok: false, error: 'attachment_write_failed', recorded: false });
            return;
          }
        }

        let refused = false;
        const sent = await httpJson(
          BRIDGE_BASE + '/api/direct-chat',
          { method: 'POST', headers: bridgeHeaders(token), body: JSON.stringify(outbound), redirect: 'error' },
          SEND_TIMEOUT_MS, () => { refused = true; },
        );
        if (sent === null) {
          // 仅在桥明确连接被拒（ECONNREFUSED）时才进入直连大脑/Lite 路线；
          // 超时或连接中断等回执不明情况绝不重复投递到另一条链路。
          const liteCfg = refused && uploads.files.length === 0 ? readLiteConfig() : null;
          const registry = refused && uploads.files.length === 0 ? await loadBrainRegistrySafe() : null;
          const dest = refused && uploads.files.length === 0
            ? resolveEffectiveDestination(liteCfg, registry)
            : { kind: 'unconfigured' as const };

          if (dest.kind === 'selection_invalid') {
            ctx.json(res, 503, {
              ok: false,
              error: dest.error,
              mode: 'lite',
              recorded: false,
              detail: '大脑选择配置文件损坏、不可读或缺少 brainId，已阻止自动回退到原 Lite 地址；请在设置中重新选择大脑（原文件未被覆盖）。',
            });
            return;
          }

          if (dest.kind === 'unavailable') {
            ctx.json(res, 503, {
              ok: false,
              error: 'brain_not_registered',
              brainId: dest.brainId,
              mode: 'lite',
              recorded: false,
              detail: `已选大脑「${dest.brainId}」当前未启用或未注册，已阻止静默回退到原 Lite 地址；请重新启用该插件或在设置中切换大脑。`,
            });
            return;
          }

          if (dest.kind === 'lite' || dest.kind === 'plugin') {
            // 先确保槽位存在再计算上下文键与会话标识，避免首轮自动建槽后前后键不一致丢上下文。
            const bus = getLiteSaveBus(dest);
            const ctxKey = buildDestContextKey(chatKey, dest);
            const hist = liteHistories.get(ctxKey) ?? [];
            const fmtMsgs = () => formatLiteMessages(hist, chatKey);
            if (clear || text === '/new') {
              const epKey = epochKeyFor(chatKey, dest);
              const nextEpoch = (liteSessionEpochs.get(epKey) ?? 0) + 1;
              liteSessionEpochs.set(epKey, nextEpoch);
              setLiteHistoryBounded(buildDestContextKey(chatKey, dest), []);
              ctx.json(res, 200, {
                ok: true, kind: 'command', mode: 'lite', reply: 'Lite 会话已重置',
                queued: false, recorded: true, requestId: null, wake: null,
                provider: dest.provider, model: dest.model,
                sessionId: formatDestSessionId(chatKey, dest), key: chatKey, messages: [],
              });
              return;
            }
            if (text === '/status') {
              ctx.json(res, 200, {
                ok: true, kind: 'command', mode: 'lite',
                reply: `Lite 直连模式 · 提供方=${dest.provider} · 模型=${dest.model} · 存档槽=${dest.saveSlot} · 轮次=${Math.floor(hist.length / 2)}（同提供方切模型保留上下文，跨提供方自动隔离）`,
                queued: false, recorded: true, requestId: null, wake: null,
                provider: dest.provider, model: dest.model,
                sessionId: formatDestSessionId(chatKey, dest), key: chatKey, messages: fmtMsgs(),
              });
              return;
            }
            const memoryHits = bus
              ? bus.search(dest.saveSlot, {
                query: text,
                topK: 5,
                caller: { channel: 'console', roomType: 'owner_console', isOwner: true },
              })
              : [];
            const memoryItems = memoryHits.map((h) => ({ id: h.entry.id, content: h.entry.content }));
            const delta = assembleUserWithDelta({ userText: text, memoryItems });
            const compiled = compileSlotPromptForDest(dest);
            const turnReq = {
              systemPrompt: compiled.systemPrompt,
              history: hist.slice(-20).map((m) => ({ role: m.role, content: m.content })),
              userText: delta.userContent,
            };
            const gen = dest.kind === 'plugin'
              ? await registry!.dispatch(turnReq, {
                brainId: dest.brainId,
                model: dest.model,
                config: dest.liteCfg
                  ? { baseUrl: dest.liteCfg.baseUrl, apiKey: dest.liteCfg.apiKey, model: dest.model }
                  : { model: dest.model },
              })
              : (registry && typeof registry.dispatch === 'function' && registry.get?.('openai-compat')
                ? await registry.dispatch(turnReq, {
                  brainId: 'openai-compat',
                  model: dest.model,
                  config: {
                    baseUrl: dest.liteCfg!.baseUrl,
                    apiKey: dest.liteCfg!.apiKey,
                    model: dest.model,
                  },
                })
                : await new OpenAICompatRuntime({
                  baseUrl: dest.liteCfg!.baseUrl,
                  apiKey: dest.liteCfg!.apiKey,
                  defaultModel: dest.model,
                }).generate(turnReq));
            if (!gen.ok) {
              ctx.json(res, 502, { ok: false, error: 'lite_upstream_error', mode: 'lite', recorded: false, detail: gen.error || 'unknown' });
              return;
            }
            if (bus && delta.includedMemoryIds.length > 0) {
              try {
                bus.recordCitation(dest.saveSlot, delta.includedMemoryIds);
              } catch (err) {
                console.warn('[chat/lite] recordCitation failed:', err instanceof Error ? err.message : String(err));
              }
            }
            const now = Date.now();
            hist.push({ id: ++liteMsgSeq, role: 'user', content: text, ts: now });
            hist.push({ id: ++liteMsgSeq, role: 'assistant', content: gen.text, ts: Date.now() });
            if (hist.length > 60) hist.splice(0, hist.length - 60);
            setLiteHistoryBounded(ctxKey, hist);
            ctx.json(res, 200, {
              ok: true, kind: 'chat', mode: 'lite', reply: gen.text,
              queued: false, recorded: true, requestId: null, wake: null,
              provider: dest.provider, model: dest.model,
              sessionId: formatDestSessionId(chatKey, dest), key: chatKey, messages: fmtMsgs(),
            });
            return;
          }
          if (refused) await discard?.();
          ctx.json(res, 503, {
            ok: false, error: 'downstream_unavailable', detail: 'bridge_unreachable',
            ...(refused ? { recorded: false } : { deliveryUnknown: true }),
            hint: refused ? '桥连接被拒，未提交（也可配置 user-data/lite-chat.json 启用 Lite 直连模式）' : '回执未确认，请先核对面板历史',
          });
          return;
        }

        const payload = asObject(sent.body);
        // DSH 离线时桥也会先记录用户消息。超时、异常、非 JSON 都不能证明附件没有引用。
        const notRecorded = payload.recorded === false ||
          (payload.recorded !== true && [401, 403, 404, 405, 413].includes(sent.status));
        if (notRecorded && (!sent.ok || payload.ok === false)) await discard?.();
        if (sent.status === 404 || sent.status === 405) {
          // 跑着的桥早于面板对话上线：接口不存在 ≠ 业务拒绝，按「下游未就绪」回，别透传 404。
          ctx.json(res, 503, {
            ok: false,
            error: 'downstream_unavailable',
            detail: 'direct-chat_missing',
            hint: '桥进程未包含 /api/direct-chat；重启桥加载新版本后自动恢复',
          });
          return;
        }
        if (!sent.ok || payload.ok !== true) {
          ctx.json(res, sent.status >= 400 ? sent.status : 502, {
            ok: false,
            error: 'downstream_error',
            ...(payload.recorded === true
              ? { recorded: true, requestId: optString(payload.requestId), queued: payload.queued === true }
              : notRecorded ? { recorded: false } : { deliveryUnknown: true }),
            detail: typeof payload.error === 'string' ? payload.error : 'HTTP ' + String(sent.status),
            status: sent.status,
          });
          return;
        }

        ctx.json(res, 200, {
          ok: true,
          kind: typeof payload.kind === 'string' ? payload.kind : null,
          reply: typeof payload.reply === 'string' ? payload.reply : null,
          queued: payload.queued === true,
          recorded: payload.recorded === true,
          requestId: optString(payload.requestId) || null,
          wake: payload.wake ? asObject(payload.wake) : null,
          sessionId: typeof payload.sessionId === 'string' && payload.sessionId !== '' ? payload.sessionId : null,
          key: chatKey,
          messages: normalizeMessages(payload.messages, chatKey),
        });
      },
      { readOnly: false, timeoutMs: 65_000 },
    );

    /* --- POST /api/chat/model -------------------------------------- */

    ctx.addRoute(
      'POST',
      '/api/chat/model',
      async (req: IncomingMessage, res: ServerResponse) => {
        let body: JsonObject;
        try {
          body = await readJsonObject(req, MAX_BODY_BYTES);
        } catch {
          ctx.json(res, 400, { ok: false, error: 'bad_json' });
          return;
        }

        const target = typeof body.target === 'string' ? body.target.trim() : '';
        const scopeRaw = typeof body.scope === 'string' ? body.scope.trim() : 'global';
        const scope = scopeRaw === 'session' ? 'session' : 'global';
        const key = typeof body.key === 'string' && body.key.trim() !== '' ? body.key.trim() : DEFAULT_KEY;
        const effort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim() : '';

        if (target === '' && effort === '') {
          ctx.json(res, 400, { ok: false, error: 'target_or_effort_required' });
          return;
        }
        if (target !== '' && target.length > 200) {
          ctx.json(res, 400, { ok: false, error: 'target_too_long' });
          return;
        }
        if (effort !== '' && !['low', 'medium', 'high', 'max'].includes(effort)) {
          ctx.json(res, 400, { ok: false, error: 'effort_invalid', allowed: ['low', 'medium', 'high', 'max'] });
          return;
        }

        const cfg = readJsonFile(BRIDGE_CONFIG);
        const token = readConsoleToken(cfg);
        const headers = bridgeHeaders(token);

        const applied = await httpJson(
          BRIDGE_BASE + '/api/dsh/model',
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ target: target || undefined, scope, key, reasoningEffort: effort || undefined }),
          },
          HTTP_TIMEOUT_MS,
        );

        if (applied && applied.ok) {
          const payload = asObject(applied.body);
          ctx.json(res, 200, {
            ok: true,
            source: 'dsh/model',
            scope,
            message: typeof payload.message === 'string' ? payload.message : null,
            model: normalizeModel(payload, readDshConfig(cfg)),
          });
          return;
        }

        // 兼容旧桥：/api/dsh/model 尚未上线（404/405）时，思考强度回退到 /api/dsh/effort。
        const modelMissing = applied === null || applied.status === 404 || applied.status === 405;
        if (modelMissing && effort !== '') {
          const fallback = await httpJson(
            BRIDGE_BASE + '/api/dsh/effort',
            { method: 'POST', headers, body: JSON.stringify({ reasoningEffort: effort }) },
            HTTP_TIMEOUT_MS,
          );
          if (fallback && fallback.ok) {
            ctx.json(res, 200, {
              ok: true,
              source: 'dsh/effort',
              scope,
              message: '思考强度 → ' + effort,
              model: normalizeModel({ reasoningEffort: effort }, readDshConfig(cfg)),
            });
            return;
          }
          ctx.json(res, 503, {
            ok: false,
            error: 'downstream_unavailable',
            detail: 'dsh/effort ' + (fallback === null ? 'unreachable' : 'HTTP ' + String(fallback.status)),
          });
          return;
        }

        if (applied === null) {
          ctx.json(res, 503, {
            ok: false,
            error: 'downstream_unavailable',
            detail: 'bridge_unreachable',
            hint: '确认 QQ 桥（127.0.0.1:3100）在跑',
          });
          return;
        }

        if (modelMissing) {
          ctx.json(res, 503, {
            ok: false,
            error: 'downstream_unavailable',
            detail: 'dsh/model_missing',
            hint: '桥进程未包含 POST /api/dsh/model；重启桥加载新版本后自动恢复',
          });
          return;
        }

        const payload = asObject(applied.body);
        ctx.json(res, applied.status >= 400 ? applied.status : 502, {
          ok: false,
          error: 'downstream_error',
          detail: typeof payload.error === 'string' ? payload.error : 'HTTP ' + String(applied.status),
          status: applied.status,
        });
      },
      { readOnly: false, timeoutMs: 20_000 },
    );
  },
};
