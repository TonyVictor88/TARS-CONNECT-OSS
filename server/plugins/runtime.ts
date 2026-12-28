/**
 * 插件运行时（契约 v1 · spec §2 冻结接口 A）
 *
 * 职责：
 *  - 为每个插件构造白名单 ctx（§2.1 九成员，多一个都不给）；
 *  - 注册期完成五项校验（前缀 / 核心保留 / 冲突 / POST 权限 / readOnly）；
 *  - 请求期按固定顺序过四道门、单飞、超时兜底、异常隔离；
 *  - 运行时挂/摘：mountPlugin / unmountPlugin 立即影响统一 matcher；
 *  - 两套写 token：内存绑定一次性 token（优先）+ 兼容旧文件 token（按端口隔离 token-<port>）。
 *
 * 安全边界：
 *  - ctx 上不暴露 fetch / legacyPost / childProcess / fs / env / pluginsDir；
 *  - handler 抛错的 stack 只进 runtime/plugin-<id>.log，绝不进响应体；
 *  - 单插件故障只影响自身路由，进程不退、别的路由照常；
 *  - 内存 token audit 只记「谁申请了哪个动作 + 时间 + 是否消费」，绝不落 token 明文、不落盘。
 */
import {
  appendFileSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  renameSync,
  unlinkSync,
  existsSync,
  statSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
} from 'node:fs';
import { cp } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { legacyGet, legacyRaw } from '../adapters/legacy.ts';
import type { LegacyGetResult, LegacyRawResult } from '../adapters/legacy.ts';
import { loadPlugins, PLUGINS_DIR, PLUGIN_ID_RE } from './loader.ts';
import type { PluginRecord } from './loader.ts';
import {
  readZipEntries,
  materializeEntries,
  cleanupDir,
  entryBasename,
  ZipError,
} from './zip.ts';
import type { ZipEntry, ZipLimits } from './zip.ts';
import {
  ZIP_IMPORT_MAX_BYTES,
  ZIP_IMPORT_MAX_UNZIPPED,
  ZIP_IMPORT_MAX_ENTRIES,
  ZIP_IMPORT_ALLOWLIST,
  PLUGIN_ASSET_DIR,
  PLUGIN_ASSET_EXT_CONTENT_TYPE,
  PLUGIN_ASSET_MAX_BYTES,
  SELF_PORT,
  DEFAULT_PORT,
} from '../config.ts';
import { recordAction } from '../data/local/action-log.ts';
import { checkOrigin } from './write-gate.ts';

/* ------------------------------------------------------------------ */
/* 常量与路径                                                           */
/* ------------------------------------------------------------------ */

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUNTIME_DIR = join(REPO_ROOT, 'runtime');
/** 按端口隔离的旧文件 token：runtime/token-<port>（热文件污染治理，临时实例不碰裸文件）。 */
const TOKEN_FILE = join(RUNTIME_DIR, `token-${SELF_PORT}`);
/** 仅默认端口（3210）保留裸 runtime/token 兼容副本；非默认端口（临时实例）永不写裸文件。 */
const LEGACY_BARE_TOKEN_FILE = SELF_PORT === DEFAULT_PORT ? join(RUNTIME_DIR, 'token') : null;
const PLUGINS_STATE_FILE = join(RUNTIME_DIR, 'plugins.json');

/** 导入临时区（点目录，loader 已排除）：先解到随机子目录，校验通过再 rename。 */
const INCOMING_DIR = join(PLUGINS_DIR, '.incoming');
/** 隔离区：schema 不合格 / 路由冲突的包移入此处，plugins/ 下不留半个坏插件。 */
const QUARANTINE_DIR = join(PLUGINS_DIR, '.quarantine');
/** force 覆盖前的旧版本整份备份区（runtime/backup/<id>-<ts>）；不放 plugins/ 内，避免被 loader 当插件扫。 */
const BACKUP_DIR = join(RUNTIME_DIR, 'backup');

/** zip 导入限额（与 config.ts 唯一真源对齐）。 */
const ZIP_LIMITS: ZipLimits = {
  maxBytes: ZIP_IMPORT_MAX_BYTES,
  maxUnzipped: ZIP_IMPORT_MAX_UNZIPPED,
  maxEntries: ZIP_IMPORT_MAX_ENTRIES,
};

/** rel 是否位于包内 assets/ 子树（assets 根条目或 assets/... 子路径）。 */
function isAssetRel(rel: string): boolean {
  return rel === PLUGIN_ASSET_DIR || rel.startsWith(`${PLUGIN_ASSET_DIR}/`);
}

export type ImportEntryVerdict =
  | { ok: true }
  | { ok: false; code: 'unexpected_file' | 'too_large'; status: 400 | 413; reason: string };

/**
 * 导入单条目白名单/限额校验（与在线 importPluginZip 同一套规则，离线探针可直调）：
 * - assets/ 子树：扩展名白名单 + 单文件 ≤ 1 MB；
 * - 根文件：basename 命中 ZIP_IMPORT_ALLOWLIST。
 */
export function validateImportEntry(rel: string, data: Buffer): ImportEntryVerdict {
  if (isAssetRel(rel)) {
    const ext = extname(rel).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(PLUGIN_ASSET_EXT_CONTENT_TYPE, ext)) {
      return { ok: false, code: 'unexpected_file', status: 400, reason: `assets 扩展名 ${ext || '<无>'} 不在白名单` };
    }
    if (data.length > PLUGIN_ASSET_MAX_BYTES) {
      return { ok: false, code: 'too_large', status: 413, reason: `单 assets 文件 ${data.length} 字节超过上限 ${PLUGIN_ASSET_MAX_BYTES}` };
    }
    return { ok: true };
  }
  const base = entryBasename(rel);
  if (!(ZIP_IMPORT_ALLOWLIST as readonly string[]).includes(base)) {
    return { ok: false, code: 'unexpected_file', status: 400, reason: `根文件 ${base} 不在白名单` };
  }
  return { ok: true };
}

/** 硬编码受保护 id（与 loader manifest.protected 口径并集判定；契约 §3.5）。 */
const HARD_PROTECTED_IDS = new Set(['plugins', 'contract']);

/** 受保护判定：硬编码 id 或 manifest.protected === true。 */
export function isProtectedPlugin(id: string, manifestProtected: boolean): boolean {
  return HARD_PROTECTED_IDS.has(id) || manifestProtected === true;
}

const LEGACY_TOKEN_TTL_MS = 10 * 60 * 1000;
/** 内存绑定 token TTL：600s（§C.8） */
const BOUND_TOKEN_TTL_MS = 600 * 1000;
const BOUND_TOKEN_CAP = 1024; // 现有清单含壳级动作不到 200 个绑定对，额外留出扩展空间
const DEFAULT_TIMEOUT_MS = 8000;
const MIN_TIMEOUT_MS = 1000;
const AUDIT_CAP = 100;

/** §2.1 核心保留前缀：插件声明即 broken，不给覆盖核心的可能。 */
const RESERVED_PREFIXES = [
  '/api/plugins',
  '/api/health',
  '/api/status',
  '/api/overview',
  '/api/features',
  '/plugins/',
];

/* ------------------------------------------------------------------ */
/* ctx.send 受限二进制/文本输出（契约 v1.2 §3.1.1）—— 唯一允许手写      */
/* content-type 的出口；下列常量同时是 /api/contract/spec 的推导真源     */
/* ------------------------------------------------------------------ */

/** ctx.send 允许的 content-type 白名单；其余一律 400 content_type_not_allowed。明确禁 text/html。 */
export const SEND_CONTENT_TYPE_WHITELIST = [
  'audio/wav',
  'audio/mpeg',
  'audio/ogg',
  'image/png',
  'image/jpeg',
  'image/svg+xml',
  'text/plain',
  'application/octet-stream',
] as const;

/** ctx.send 单次响应 body 字节上限：8 MB；超限 413 payload_too_large。 */
export const SEND_MAX_BYTES = 8 * 1024 * 1024;

/** ctx.send 禁改响应头（精确名）：调用方传入即丢弃、不写进响应，并记一条 warn。 */
export const SEND_FORBIDDEN_HEADER_EXACT = [
  'Set-Cookie',
  'Location',
  'Connection',
  'Transfer-Encoding',
] as const;

/** ctx.send 禁改响应头（前缀族）：Access-Control-* 整族同上处理。 */
export const SEND_FORBIDDEN_HEADER_PREFIX = ['Access-Control-'] as const;

/** ctx.send 允许透传的自定义响应头；其余忽略并记一条 warn。 */
export const SEND_ALLOWED_HEADERS = [
  'Cache-Control',
  'Content-Disposition',
  'ETag',
  'Last-Modified',
] as const;

/* ------------------------------------------------------------------ */
/* 类型（§2 冻结，照抄不许增删 ctx 成员）                                */
/* ------------------------------------------------------------------ */

export type FeatureGetter = (featureId: string) => boolean;

export type RouteOpts = {
  readOnly: boolean; // 必填。true=只读，不许有副作用
  cacheMs?: number; // 透传 legacyGet
  timeoutMs?: number;
  featureId?: string; // 写路由关联的 feature
  requiresToken?: boolean; // 写路由默认 true
  readonlyActions?: string[]; // 仅 gate:'perAction' 用，见 §2.4
  gate?: 'auto' | 'perAction';
  /** 普通控制路由显式选择 JSON 对象，保留委托门和流式 handler 自行消费的行为。 */
  jsonBody?: boolean;
  /** 允许并发调用（跳过默认同 METHOD+PATH 单飞 409 inflight 互斥），用于需在忙时仍可达的停止/打断入口。 */
  allowConcurrent?: boolean;
  /**
   * 门链委托标记：true = 路由 handler 内部已接入 write-gate 的 handleWrite，
   * runtime 不再前置核销 token（避免单次 token 被消费两次 → 二次 403）；
   * token 门完全交给 write-gate 门 4。未标记的 POST 仍走本层前置 token 校验。
   */
  delegateTokenGate?: boolean;
};

export type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  query: URLSearchParams,
) => Promise<void> | void;

export type SendResponseOpts = {
  status?: number; // 默认 200；仅允许 200–599
  contentType: string; // 必须在 SEND_CONTENT_TYPE_WHITELIST 内
  body: Buffer | Uint8Array | string; // 已知长度，≤ SEND_MAX_BYTES
  headers?: Record<string, string>; // 仅 SEND_ALLOWED_HEADERS 透传
};

export type PluginCtx = {
  id: string;
  pluginDir: string; // 绝对路径
  addRoute(method: 'GET' | 'POST', path: string, handler: RouteHandler, opts: RouteOpts): void;
  json(res: ServerResponse, status: number, body: unknown): void;
  /** v1.2：受限二进制/文本输出；白名单 content-type、8MB 上限、禁改头丢弃（§3.1.1）。 */
  send(res: ServerResponse, opts: SendResponseOpts): void;
  legacyGet(path: string, opts?: { cacheMs?: number; timeoutMs?: number }): Promise<LegacyGetResult>;
  legacyRaw(path: string, opts?: { cacheMs?: number; timeoutMs?: number }): Promise<LegacyRawResult>;
  featureEnabled(featureId: string): boolean;
  log(level: 'info' | 'warn' | 'error', msg: string): void;
  now(): number;
};

export type MountedRoute = {
  pluginId: string;
  method: 'GET' | 'POST';
  path: string;
  readOnly: boolean;
};

export type RuntimeFault = { status: 'broken' | 'conflict'; reason: string };

export type PluginRuntime = {
  readonly routes: MountedRoute[];
  match(method: string, pathname: string): MountedRoute | null;
  handle(req: IncomingMessage, res: ServerResponse, route: MountedRoute, query: URLSearchParams): Promise<void>;
  errors: Map<string, string>; // pluginId → 失败原因（broken/conflict）
  issueWriteToken(): string; // 仅供未暴露的运维/测试路径
  /** 只读辅助：列出某 pathname 已注册的方法（供 index.ts 判 405 Allow 头）。 */
  routesFor(pathname: string): MountedRoute[];
  /** 注册期故障定性（broken / conflict），供 loader 状态覆盖使用。 */
  fault: RuntimeFault | null;
};

type InternalRoute = MountedRoute & {
  handler: RouteHandler;
  opts: RouteOpts;
};

type RegisteredModule = {
  register: (ctx: PluginCtx) => unknown | Promise<unknown>;
  /** 可选停用钩子：摘挂时由 runtime 调用，供插件释放自持资源（如监听端口）；异常隔离只记日志。 */
  onDisable?: () => unknown | Promise<unknown>;
};

/* ------------------------------------------------------------------ */
/* 兼容旧文件 token（runtime/token-<port>，0600 尽力而为；3210 另写裸副本） */
/* ------------------------------------------------------------------ */

type LegacyTokenStore = {
  issue(): string;
  check(value: string): boolean;
};

/** 写单个旧文件 token（0600 尽力而为）；调用方负责决定写哪些路径。 */
function writeLegacyTokenFile(path: string, value: string): void {
  writeFileSync(path, value, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* 0600 尽力而为，失败不致命 */
  }
}

function createLegacyTokenStore(ttlMs: number): LegacyTokenStore {
  let current: { value: string; expiresAt: number } | null = null;

  const issue = (): string => {
    const value = randomBytes(16).toString('hex');
    current = { value, expiresAt: Date.now() + ttlMs };
    try {
      mkdirSync(RUNTIME_DIR, { recursive: true });
      writeLegacyTokenFile(TOKEN_FILE, value);
      // 兼容副本只在默认端口（3210）写；临时实例只写 token-<port>，永不碰裸文件。
      if (LEGACY_BARE_TOKEN_FILE) writeLegacyTokenFile(LEGACY_BARE_TOKEN_FILE, value);
    } catch (err) {
      console.warn(`[runtime] 写 token 文件失败（不致命）：${(err as Error).message || String(err)}`);
    }
    return value;
  };

  const check = (value: string): boolean => {
    if (!current) return false;
    if (Date.now() > current.expiresAt) {
      current = null;
      return false;
    }
    if (value !== current.value) return false;
    current = null; // 单次有效：命中即作废
    return true;
  };

  return { issue, check };
}

/** 默认旧 token 仓：10 分钟 TTL。导出工厂仅供自测构造短 TTL 仓，不暴露任何 HTTP 端点。 */
export function createWriteTokenStore(ttlMs: number): LegacyTokenStore {
  return createLegacyTokenStore(ttlMs);
}

const legacyTokenStore = createLegacyTokenStore(LEGACY_TOKEN_TTL_MS);

/* ------------------------------------------------------------------ */
/* 内存绑定一次性 token（§C：绑 pluginId+action，TTL 600s，单次有效）      */
/* ------------------------------------------------------------------ */

type BoundToken = {
  token: string;
  pluginId: string;
  action: string;
  expiresAt: number;
  consumed: boolean;
};

export type TokenAuditEntry = {
  pluginId: string;
  action: string;
  issuedAt: number;
  consumedAt: number | null;
};

const boundTokens = new Map<string, BoundToken>();
const tokenAudit: TokenAuditEntry[] = [];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 动作归一到路由族：enable/disable/enabled 都归 'enabled'，便于启停一族互认。 */
export function actionFamily(action: string): string {
  const a = action.trim().toLowerCase();
  if (['enable', 'disable', 'enabled', 'disabled', 'on', 'off', 'start', 'stop'].includes(a)) return 'enabled';
  if (['reload', 'reloadmanifest', 'refresh'].includes(a)) return 'reload';
  if (['doctor', 'verify', 'check', 'health'].includes(a)) return 'doctor';
  return a;
}

export type IssuedBoundToken = { token: string; expiresAt: number };

/**
 * 发放入口（§C.8）：同一 pluginId+action 已有未用未过期 token 时复用（单飞复用，不重复签发）。
 * audit 只留非明文的申请记录，绝不写 token 值，也不落盘。
 */
export function tryIssueBoundToken(pluginId: string, action: string): IssuedBoundToken | null {
  const now = Date.now();
  const family = actionFamily(action);
  let reusable: BoundToken | undefined;
  for (const t of boundTokens.values()) {
    if (t.consumed || now > t.expiresAt) {
      boundTokens.delete(t.token);
    } else if (t.pluginId === pluginId && actionFamily(t.action) === family) {
      reusable = t;
    }
  }
  if (reusable) return { token: reusable.token, expiresAt: reusable.expiresAt };
  if (boundTokens.size >= BOUND_TOKEN_CAP) return null;
  const token = randomBytes(24).toString('hex');
  const expiresAt = now + BOUND_TOKEN_TTL_MS;
  boundTokens.set(token, { token, pluginId, action, expiresAt, consumed: false });
  tokenAudit.push({ pluginId, action, issuedAt: now, consumedAt: null });
  if (tokenAudit.length > AUDIT_CAP) tokenAudit.shift();
  return { token, expiresAt };
}

// 保留原有直接调用契约，容量耗尽时不淘汰仍有效的凭据。
export function issueBoundToken(pluginId: string, action: string): IssuedBoundToken {
  const issued = tryIssueBoundToken(pluginId, action);
  if (!issued) throw Object.assign(new Error('token_capacity'), { code: 'token_capacity' });
  return issued;
}

/**
 * 校验内存绑定 token：必须存在、未过期、未消费，且 pluginId 与动作族一致；
 * 校验通过即单次作废。绑定不匹配不消费原 token（避免误锁）。
 */
export function verifyBoundToken(token: string, pluginId: string, actionFamilyName: string | null): boolean {
  const t = boundTokens.get(token);
  if (!t) return false;
  const now = Date.now();
  if (t.consumed || now > t.expiresAt) {
    boundTokens.delete(token);
    return false;
  }
  if (t.pluginId !== pluginId) return false;
  if (actionFamilyName !== null && actionFamily(t.action) !== actionFamilyName) return false;

  t.consumed = true;
  boundTokens.delete(token);
  const audit = tokenAudit.findLast((a) => a.pluginId === pluginId && a.action === t.action && a.consumedAt === null);
  if (audit) audit.consumedAt = now;
  return true;
}

/** 兼容旧文件 token；内存绑定 token 优先，文件 token 兜底（§C.9）。 */
export function checkWriteToken(token: string, pluginId: string, actionFamilyName?: string): boolean {
  if (token !== '' && verifyBoundToken(token, pluginId, actionFamilyName ?? null)) return true;
  return legacyTokenStore.check(token);
}

/** 读某插件最近一次 token 申请记录（audit 内存态；无则 null）。 */
export function lastTokenAudit(pluginId: string): TokenAuditEntry | null {
  for (let i = tokenAudit.length - 1; i >= 0; i--) {
    if (tokenAudit[i].pluginId === pluginId) return tokenAudit[i];
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 插件分文件日志（UTF-8 无 BOM、追加；不记 token 值 / 截图内容）          */
/* ------------------------------------------------------------------ */

function writePluginLog(pluginId: string, level: string, msg: string): void {
  try {
    mkdirSync(RUNTIME_DIR, { recursive: true });
    const line = `${new Date().toISOString()} [${level}] ${msg}\n`;
    appendFileSync(join(RUNTIME_DIR, `plugin-${pluginId}.log`), line, { encoding: 'utf8' });
  } catch {
    /* 日志失败不影响请求主路径 */
  }
}

/* ------------------------------------------------------------------ */
/* 内部小工具                                                           */
/* ------------------------------------------------------------------ */

function clampTimeout(ms: number | undefined): number {
  const v = typeof ms === 'number' && Number.isFinite(ms) ? ms : DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, v);
}

function sendReject(
  res: ServerResponse,
  status: number,
  error: string,
  pluginId?: string,
): void {
  const body: Record<string, unknown> = { ok: false, error };
  if (pluginId) body.pluginId = pluginId;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-cache',
  });
  res.end(payload);
}

/** 归一 body 为 Buffer；类型非法返回 null。 */
function toSendBuffer(body: unknown): Buffer | null {
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  return null;
}

/** 响应头名是否命中禁改族（精确名或 Access-Control-* 前缀）。 */
function isForbiddenSendHeader(name: string): boolean {
  const lower = name.toLowerCase();
  if ((SEND_FORBIDDEN_HEADER_EXACT as readonly string[]).some((h) => h.toLowerCase() === lower)) return true;
  return (SEND_FORBIDDEN_HEADER_PREFIX as readonly string[]).some((p) => lower.startsWith(p.toLowerCase()));
}

/**
 * ctx.send 落地：白名单 content-type / 8MB 上限 / status 200–599 / 禁改头丢弃记 warn；
 * Content-Length 一律按 body 字节数自动填，覆盖调用方传入值。与 ctx.json 并存，不改其行为。
 */
function respondWithSink(pluginId: string, res: ServerResponse, opts: unknown): void {
  if (!isPlainObject(opts)) {
    sendReject(res, 400, 'send_bad_options', pluginId);
    return;
  }
  const o = opts as SendResponseOpts;

  const status = typeof o.status === 'number' && Number.isInteger(o.status) ? o.status : 200;
  if (status < 200 || status > 599) {
    sendReject(res, 400, 'send_status_not_allowed', pluginId);
    return;
  }

  const contentType = typeof o.contentType === 'string' ? o.contentType.trim().toLowerCase() : '';
  if (!(SEND_CONTENT_TYPE_WHITELIST as readonly string[]).includes(contentType)) {
    sendReject(res, 400, 'content_type_not_allowed', pluginId);
    return;
  }

  const buf = toSendBuffer(o.body);
  if (!buf) {
    sendReject(res, 400, 'send_body_invalid', pluginId);
    return;
  }
  if (buf.length > SEND_MAX_BYTES) {
    sendReject(res, 413, 'payload_too_large', pluginId);
    return;
  }

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Content-Length': String(buf.length),
  };

  if (o.headers && isPlainObject(o.headers)) {
    for (const [rawName, value] of Object.entries(o.headers)) {
      if (typeof value !== 'string') continue;
      const name = rawName.trim();
      if (name === '') continue;
      if (isForbiddenSendHeader(name)) {
        writePluginLog(pluginId, 'warn', `ctx.send 禁改响应头已丢弃：${name}`);
        continue;
      }
      const allowed = (SEND_ALLOWED_HEADERS as readonly string[]).some((h) => h.toLowerCase() === name.toLowerCase());
      if (!allowed) {
        writePluginLog(pluginId, 'warn', `ctx.send 未允许的响应头已忽略：${name}`);
        continue;
      }
      headers[name] = value;
    }
  }

  res.writeHead(status, headers);
  res.end(buf);
}

/** Content-Type 是否声明 JSON。 */
export function isJsonContentType(req: IncomingMessage): boolean {
  const contentType = String(req.headers['content-type'] ?? '');
  return contentType.includes('application/json');
}

/** 解析 POST body：必须是合法 JSON 对象；否则返回 null（400 bad_json）。 */
export async function readJsonObject(req: IncomingMessage, limit = Infinity): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes <= limit) chunks.push(buf); // 超过上限只排空，不累积。
  }
  if (bytes > limit) throw new RangeError('body_too_large');
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* createRuntime                                                        */
/* ------------------------------------------------------------------ */

type InternalRuntime = PluginRuntime & {
  ctx: PluginCtx;
  /** 摘挂：清空全部已注册路由（unmount 后 matcher 不再命中）。 */
  sealRoutes(): void;
  clearRoutes(): void;
  /** 重挂前复位：清路由 / 故障状态，供重新 register。 */
  resetRuntimeState(): void;
};

export function createRuntime(input: { record: PluginRecord; features: FeatureGetter }): PluginRuntime {
  const { record, features } = input;
  const routes: InternalRoute[] = [];
  let acceptingRoutes = true;
  const errors = new Map<string, string>();
  // 单飞互斥：flightKey → 入场时刻；命中即 409。Map 留存 startedAt 供拒绝响应计算 elapsedMs。
  const inflight = new Map<string, { startedAt: number }>();
  let fault: RuntimeFault | null = null;

  const hasPostPermission = record.permissions.includes('api:register:post');
  const hasGetPermission = record.permissions.includes('api:register:get');
  const hasLegacyProxy = record.permissions.includes('legacy:proxy:get');
  const hasPrivacyScreen = record.permissions.includes('privacy:screen-read');

  const ctx: PluginCtx = {
    id: record.id,
    pluginDir: record.dir,

    addRoute(method, path, handler, opts) {
      if (!acceptingRoutes) {
        writePluginLog(record.id, 'warn', '注册期已结束，忽略迟到的路由');
        return;
      }
      // §2.1 校验 5：opts.readOnly 必填
      if (opts === null || typeof opts !== 'object' || typeof opts.readOnly !== 'boolean') {
        throw new Error('opts.readOnly required');
      }
      // §2.1 校验 1：前缀必须 /api/
      if (typeof path !== 'string' || !path.startsWith('/api/')) {
        throw new Error('route prefix');
      }
      // §2.1 校验 2：核心保留前缀
      if (RESERVED_PREFIXES.some((p) => path.startsWith(p))) {
        throw new Error('core path reserved');
      }
      // §2.1 校验 4：GET 只读路由必须声明 api:register:get
      if (method === 'GET' && !hasGetPermission) {
        throw new Error('missing permission api:register:get');
      }
      // §2.1 校验 4：POST 必须声明 api:register:post
      if (method === 'POST' && !hasPostPermission) {
        throw new Error('missing permission api:register:post');
      }
      // 同插件内重复注册（跨插件冲突由 mountAllPlugins 的全局注册表判定）
      if (routes.some((r) => r.method === method && r.path === path)) {
        throw new Error(`route conflict: ${method} ${path}`);
      }
      routes.push({
        pluginId: record.id,
        method,
        path,
        readOnly: opts.readOnly,
        handler,
        opts,
      });
    },

    json(res, status, body) {
      const payload = JSON.stringify(body ?? null);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        'Cache-Control': 'no-cache',
      });
      res.end(payload);
    },

    send(res, opts) {
      respondWithSink(record.id, res, opts);
    },

    legacyGet(path, opts) {
      if (!hasLegacyProxy) {
        writePluginLog(record.id, 'error', 'denied: 缺少权限 legacy:proxy:get，拒绝 legacyGet 调用');
        throw new Error('missing permission legacy:proxy:get');
      }
      return legacyGet(path, opts);
    },

    legacyRaw(path, opts) {
      if (!hasPrivacyScreen) {
        writePluginLog(record.id, 'error', 'denied: 缺少权限 privacy:screen-read，拒绝 legacyRaw 截图/二进制透传');
        throw new Error('missing permission privacy:screen-read');
      }
      return legacyRaw(path, opts);
    },

    featureEnabled(featureId) {
      return features(featureId);
    },

    log(level, msg) {
      writePluginLog(record.id, level, msg);
    },

    now() {
      return Date.now();
    },
  };

  const findInternal = (method: string, pathname: string): InternalRoute | undefined =>
    routes.find((r) => r.method === method && r.path === pathname);

  async function runHandler(
    internal: InternalRoute,
    req: IncomingMessage,
    res: ServerResponse,
    query: URLSearchParams,
  ): Promise<void> {
    const timeoutMs = clampTimeout(internal.opts.timeoutMs);
    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    });
    const handlerPromise = Promise.resolve().then(() => internal.handler(req, res, query));
    const result = await Promise.race([handlerPromise, timeoutPromise]);
    if (timer) clearTimeout(timer);
    if (result && typeof result === 'object' && 'timedOut' in result) {
      // 已写响应则不再覆盖；超时只记日志，不永久标 broken（偶发慢请求）
      writePluginLog(record.id, 'warn', `handler 超时 ${timeoutMs}ms`);
      if (!res.headersSent && !res.writableEnded) {
        sendReject(res, 503, 'timeout', record.id);
      }
      return;
    }
  }

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    route: MountedRoute,
    query: URLSearchParams,
  ): Promise<void> {
    const internal = findInternal(route.method, route.path);
    if (!internal) return;
    const opts = internal.opts;

    // 只读 GET：不经过写路由四道门
    if (route.method === 'GET') {
      await dispatch(internal, req, res, query);
      return;
    }

    // 门 1：manifest.permissions 含 api:register:post（注册期已查，这里复用结果）
    if (!hasPostPermission) {
      sendReject(res, 403, 'permission_denied', record.id);
      return;
    }

    // §2.4 perAction：先解析 body（非法 JSON 对象 → 400 bad_json）
    let body: Record<string, unknown> | undefined;
    if (opts.gate === 'perAction') {
      const parsed = await readJsonObject(req);
      if (parsed === null) {
        sendReject(res, 400, 'bad_json', record.id);
        return;
      }
      body = parsed;
      (req as IncomingMessage & { body?: Record<string, unknown> }).body = body;
    }

    const action = body && typeof body.action === 'string' ? body.action : null;
    const isReadOnlyAction =
      opts.gate === 'perAction' &&
      action !== null &&
      (opts.readonlyActions ?? []).includes(action);

    // 门 2：featureEnabled（仅当路由显式声明 featureId 时才过 feature 闸；
    // 未关联 feature 的写路由不被 feature 闸拦，门 3 token 仍然强制）；perAction 只读动作跳过
    if (!isReadOnlyAction) {
      if (opts.featureId && !features(opts.featureId)) {
        sendReject(res, 403, 'feature_disabled', record.id);
        return;
      }
    }

    // 门 3：一次性 token（内存绑定优先，旧文件 token 兼容）；perAction 只读动作跳过。
    // delegateTokenGate=true 的路由已把 token 门委托给 write-gate，本层不前置核销，
    // 避免单次 token 被消费两次导致二次 403。
    if (!isReadOnlyAction && opts.delegateTokenGate !== true) {
      const token = typeof req.headers['x-tars-token'] === 'string' ? req.headers['x-tars-token'] : '';
      const family = actionFamilyNameOf(action);
      if (!checkWriteToken(token, record.id, family)) {
        sendReject(res, 403, 'token_invalid', record.id);
        return;
      }
    }

    // 门 4：content-type / 同源 / 单飞
    if (!isJsonContentType(req)) {
      sendReject(res, 403, 'content_type', record.id);
      return;
    }
    if (!checkOrigin(req)) {
      sendReject(res, 403, 'origin_mismatch', record.id);
      return;
    }

    if (opts.jsonBody && opts.gate !== 'perAction' && !opts.delegateTokenGate) {
      let parsed;
      try { parsed = await readJsonObject(req, 256 * 1024); }
      catch (err) {
        const tooLarge = err instanceof RangeError;
        sendReject(res, tooLarge ? 413 : 400, tooLarge ? 'body_too_large' : 'bad_json', record.id);
        return;
      }
      if (!parsed) {
        sendReject(res, 400, 'bad_json', record.id);
        return;
      }
      (req as IncomingMessage & { body?: Record<string, unknown> }).body = parsed;
    }

    const flightKey = `${route.method} ${route.path}`;
    const allowConcurrent = internal.opts.allowConcurrent === true;
    const existingFlight = allowConcurrent ? undefined : inflight.get(flightKey);
    if (existingFlight) {
      // 单飞命中：先补齐审计盲区（与正常落库同冻结形状：ok:false、ms:0），再回 409。
      recordAction({
        pluginId: record.id,
        actionId: action ?? route.path,
        method: route.method,
        path: route.path,
        ok: false,
        ms: 0,
        error: 'inflight',
      });
      const rejectBody = {
        ok: false,
        error: 'inflight',
        pluginId: record.id,
        flightKey,
        startedAt: existingFlight.startedAt,
        elapsedMs: Math.max(0, Date.now() - existingFlight.startedAt),
        retryAfterSec: 5,
      };
      const rejectPayload = JSON.stringify(rejectBody);
      res.writeHead(409, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(rejectPayload),
        'Cache-Control': 'no-cache',
      });
      res.end(rejectPayload);
      return;
    }
    const startedAt = Date.now();
    if (!allowConcurrent) inflight.set(flightKey, { startedAt });
    try {
      await dispatch(internal, req, res, query);
    } finally {
      // 点击审计（契约 v1.4 §2.1）：冻结形状 { at, pluginId, actionId, ok, ms }；
      // method/path 为附加排障字段；不记 token 与请求体。
      if (route.method !== 'GET') {
        const status = typeof res.statusCode === 'number' ? res.statusCode : 200;
        recordAction({
          pluginId: record.id,
          actionId: action ?? route.path,
          method: route.method,
          path: route.path,
          ok: status >= 200 && status < 300,
          ms: Math.round(Date.now() - startedAt),
        });
      }
      // PT-372 教训：delete 必须落在 finally；throw / 超时 / 提前 return 任一漏删都会让
      // 死实例永久误拦后续同 flightKey 请求。
      inflight.delete(flightKey);
    }
  }

  function actionFamilyNameOf(action: string | null): string | undefined {
    return action === null ? undefined : actionFamily(action);
  }

  async function dispatch(
    internal: InternalRoute,
    req: IncomingMessage,
    res: ServerResponse,
    query: URLSearchParams,
  ): Promise<void> {
    try {
      await runHandler(internal, req, res, query);
    } catch (err) {
      const stack = (err as Error)?.stack || String(err);
      writePluginLog(record.id, 'error', `handler 抛错: ${stack}`);
      // handler 抛错且未写响应 ⇒ 500 plugin_error；stack 只进插件日志，不进响应
      if (!res.headersSent && !res.writableEnded) {
        sendReject(res, 500, 'plugin_error', record.id);
        // 请求期故障回写 broken；注册期已有 broken/conflict 的不覆盖
        if (!errors.has(record.id)) {
          errors.set(record.id, 'handler 抛错（请求期）');
          fault = { status: 'broken', reason: 'handler 抛错（请求期）' };
        }
      }
    }
  }

  const runtime: InternalRuntime = {
    match(method, pathname) {
      // HEAD 按 GET 路由解析（HEAD 无 body，响应头与 GET 一致）；不影响方法级 405 判定。
      const lookupMethod = method === 'HEAD' ? 'GET' : method;
      const found = findInternal(lookupMethod, pathname);
      return found
        ? { pluginId: found.pluginId, method: found.method, path: found.path, readOnly: found.readOnly }
        : null;
    },
    handle,
    errors,
    issueWriteToken() {
      return legacyTokenStore.issue();
    },
    routesFor(pathname) {
      return routes
        .filter((r) => r.path === pathname)
        .map((r) => ({
          pluginId: r.pluginId,
          method: r.method,
          path: r.path,
          readOnly: r.readOnly,
        }));
    },
    fault,
    ctx,
    sealRoutes() { acceptingRoutes = false; },
    clearRoutes() {
      acceptingRoutes = false;
      routes.splice(0, routes.length);
    },
    resetRuntimeState() {
      acceptingRoutes = false;
      routes.splice(0, routes.length);
      errors.clear();
      fault = null;
    },
  };

  // routes 走 getter 活表：addRoute 之后注册的路由必须实时可见，不能在构造时拍快照
  Object.defineProperty(runtime, 'routes', {
    get: () =>
      routes.map((r) => ({
        pluginId: r.pluginId,
        method: r.method,
        path: r.path,
        readOnly: r.readOnly,
      })),
  });

  // 暴露内部写回口：mountAllPlugins 登记故障定性
  Object.defineProperty(runtime, 'fault', {
    get: () => fault,
    set: (v: RuntimeFault | null) => {
      fault = v;
    },
  });

  return runtime;
}

/* ------------------------------------------------------------------ */
/* 运行时注册表（挂/摘立即影响统一 matcher）                              */
/* ------------------------------------------------------------------ */

type RegisterBrainsFn = (registry: {
  register(factory: Record<string, unknown>): () => void;
  unregister(id: string): boolean;
  list(): unknown[];
  get(id: string): unknown;
}) => unknown;

type BrainRegistryHost = {
  createPluginScopedView(pluginId: string): {
    register(factory: Record<string, unknown>): () => void;
    unregister(id: string): boolean;
    list(): unknown[];
    get(id: string): unknown;
  };
  unregisterByPlugin(pluginId: string): number;
};

let activeBrainRegistry: BrainRegistryHost | null = null;

export function setBrainRegistry(registry: BrainRegistryHost | null): void {
  activeBrainRegistry = registry;
}

export function getBrainRegistry(): BrainRegistryHost | null {
  return activeBrainRegistry;
}

type Entry = {
  record: PluginRecord;
  rt: InternalRuntime;
  mod: RegisteredModule | null;
  /** 插件模块命名空间上的 `pageMeta` 原始值（§13.2）；未 import / 未导出为 null。校验降级在清单路由层做。 */
  meta: unknown;
  /** 插件模块命名空间上的 `service` 原始值（§12 插件化）；未 import / 未导出为 null。 */
  service: unknown;
  /** 可选大脑注册钩子（不修改冻结的 9 成员 PluginCtx）。 */
  registerBrains?: RegisterBrainsFn;
  /** 上次成功 import 时 `index.ts` 的 mtimeMs；null = 尚未 import。mtime 变化即换 URL 重 import（§13.5）。 */
  importMtime: number | null;
  registerError: string | null;
  generation?: number;
  published?: boolean;
  namedDisable?: () => unknown;
  dispose?: () => Promise<void>;
  idle?: Promise<void>;
  cleaning?: Promise<void>;
};

const entries = new Map<string, Entry>();
let shutdownEpoch = 0;
const usedRoutes = new Map<string, string>();

async function waitForRelease(task: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task.then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 800); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runDisposer(entry: Entry, dispose: () => Promise<void>): Promise<void> {
  const task = dispose().finally(() => { entry.cleaning = undefined; });
  entry.cleaning = task;
  if (!await waitForRelease(task)) writePluginLog(entry.record.id, 'warn', '清理超过 800ms，完成前拒绝重新挂载');
}

// 所有回调只属于一次注册。即使模块 URL 和命名空间复用，资源也不能跨代残留。
function releaseEntry(entry: Entry): Promise<void> {
  const dispose = entry.dispose;
  entry.dispose = undefined;
  if (dispose) entry.idle = runDisposer(entry, dispose);
  return entry.idle ?? Promise.resolve();
}

type RegistrationMode = 'normal' | 'staging' | 'restore';

function registerEntry(entry: Entry, features: FeatureGetter, mode: RegistrationMode = 'normal'): Promise<boolean> {
  const generation = (entry.generation ?? 0) + 1;
  entry.generation = generation;
  entry.published = false;
  for (const r of entry.rt.routes) usedRoutes.delete(`${r.method} ${r.path}`);
  entry.rt.resetRuntimeState();
  const previous = releaseEntry(entry);
  const task = previous.then(() => {
    if (entry.generation !== generation) return false;
    if (entry.cleaning) {
      entry.registerError = '旧注册仍在清理，请稍后重试';
      return false;
    }
    return activate(entry, features, mode, generation);
  });
  // 迟到的注册要自行回收，下一轮必须等它结束才可复用模块级资源。
  entry.idle = task.then(() => {}, err => writePluginLog(entry.record.id, 'warn', '注册异常 ' + String(err)));
  return task;
}

async function activate(entry: Entry, features: FeatureGetter, mode: RegistrationMode, generation: number): Promise<boolean> {
  const { record } = entry;
  const rt = createRuntime({ record, features }) as InternalRuntime;
  let meta = entry.meta;
  let service = entry.service;
  let plugin = entry.mod;
  let namedDisable = entry.namedDisable;
  let cleanup: (() => unknown) | undefined;
  let onDisable: (() => unknown) | undefined;
  const dispose = async () => {
    // 两种契约彼此独立，某个回调卡住不能阻止另一个开始释放。
    await Promise.all([cleanup, onDisable].map(async fn => {
      if (!fn) return;
      try { await fn(); }
      catch (err) { writePluginLog(record.id, 'warn', '停用钩子异常 ' + String(err)); }
    }));
  };
  entry.meta = null;
  entry.service = null;
  let registerError: string | null = null;
  try {
    const indexPath = join(record.dir, 'index.ts');
    let mtimeMs: number | null = null;
    try { mtimeMs = statSync(indexPath).mtimeMs; } catch { mtimeMs = null; }
    if (!plugin || (mode !== 'restore' && (entry.importMtime === null || entry.importMtime !== mtimeMs))) {
      const suffix = mode === 'staging' ? '&install=' + randomBytes(8).toString('hex') : '';
      const mod = await import(`${pathToFileURL(indexPath).href}?t=${mtimeMs ?? Date.now()}${suffix}`);
      if (entry.generation !== generation) return false;
      plugin = mod?.default;
      if (!plugin || typeof plugin.register !== 'function') throw new Error('缺少默认导出 register(ctx)');
      namedDisable = typeof mod.onDisable === 'function' ? mod.onDisable : undefined;
      entry.importMtime = mtimeMs;
      meta = mod.pageMeta ?? null;
      service = mod.service ?? null;
      entry.registerBrains = typeof mod.registerBrains === 'function'
        ? mod.registerBrains
        : (typeof plugin.registerBrains === 'function' ? plugin.registerBrains.bind(plugin) : undefined);
    }
    const hook = plugin.onDisable ?? namedDisable;
    if (typeof hook === 'function') onDisable = hook.bind(plugin);
    const result = await plugin.register(rt.ctx);
    if (typeof result === 'function' && result !== hook) cleanup = result as () => unknown;
  } catch (err) {
    registerError = (err as Error)?.message || String(err) || 'register failed';
  }
  rt.sealRoutes();
  if (entry.generation !== generation) {
    await runDisposer(entry, dispose);
    return false;
  }
  entry.registerError = registerError;
  if (registerError) {
    rt.clearRoutes();
    entry.mod = null;
    entry.rt.errors.set(record.id, registerError);
    entry.rt.fault = { status: 'broken', reason: registerError };
    await runDisposer(entry, dispose);
    return false;
  }

  // 首个成功注册的插件保留路由，冲突插件整组拒绝。
  const conflicting = rt.routes.filter((r) => {
    const owner = usedRoutes.get(`${r.method} ${r.path}`);
    return typeof owner === 'string' && owner !== record.id;
  });
  if (conflicting.length > 0) {
    const owners = conflicting.map((r) => `${r.method} ${r.path}`);
    const reason = `路由冲突（先注册者胜）：${owners.join('、')}`;
    entry.rt.errors.set(record.id, reason);
    entry.rt.fault = { status: 'conflict', reason };
    rt.clearRoutes();
    entry.mod = null;
    entry.registerError = reason;
    await runDisposer(entry, dispose);
    return false;
  }

  if (mode !== 'staging') for (const r of rt.routes) {
    usedRoutes.set(`${r.method} ${r.path}`, record.id);
  }
  if (mode !== 'staging' && activeBrainRegistry && typeof entry.registerBrains === 'function') {
    try {
      activeBrainRegistry.unregisterByPlugin(record.id);
      await entry.registerBrains(activeBrainRegistry.createPluginScopedView(record.id));
    } catch (err) {
      activeBrainRegistry.unregisterByPlugin(record.id);
      const reason = `registerBrains 失败：${(err as Error)?.message || String(err)}`;
      entry.rt.errors.set(record.id, reason);
      entry.rt.fault = { status: 'broken', reason };
      for (const r of rt.routes) usedRoutes.delete(`${r.method} ${r.path}`);
      rt.clearRoutes();
      entry.mod = null;
      entry.registerError = reason;
      await runDisposer(entry, dispose);
      return false;
    }
  }
  entry.rt = rt;
  entry.mod = plugin;
  entry.namedDisable = namedDisable;
  entry.dispose = cleanup || onDisable ? dispose : undefined;
  entry.meta = meta;
  entry.service = service;
  entry.published = true;
  return true;
}

/** 当前已挂载运行时（活表 getter：挂/摘后每次现取，不拍快照）。 */
export function getMountedRuntimes(): PluginRuntime[] {
  return Array.from(entries.values()).map((e) => e.rt);
}

/** §13.2：已挂载插件的 `pageMeta` 原始值映射（id → 模块命名空间 pageMeta；未导出/未挂载为 null）。 */
export function getPluginPageMetaMap(): ReadonlyMap<string, unknown> {
  return new Map(Array.from(entries.entries()).map(([id, e]) => [id, e.published ? e.meta ?? null : null]));
}

/** 插件自声明的本机服务（契约 §12 插件化）：由插件模块命名空间导出 `service`，运行时收集。 */
export type PluginServiceDecl = {
  pluginId: string;
  /** 服务根目录：相对仓库根；绝对路径表示仓库外的 legacy 目录。 */
  root: string;
  /** 相对 root 的入口脚本。 */
  entry: string;
  ports?: number[];
  locatePorts?: number[];
  /** 启动成功判据端口（全部在听即视为就绪；缺省回退 ports）。 */
  readyPorts?: number[];
  /** start 轮询就绪上限（ms）；缺省由编排层兜底。 */
  startTimeoutMs?: number;
  cmdlineKeywords?: string[];
  /** 总控页显示名（可选）；缺省由上层按 pluginId 兜底。 */
  label?: string;
  /**
   * 服务模式：resident 常驻 / ondemand 按需 / external 外部管理。
   * 缺省由 service-mode.ts 的 modeOf(id) 兜底；声明优先，供总控页真实反映插件语义。
   */
  mode?: 'resident' | 'ondemand' | 'external';
  /** 是否纳入「全部启动 / 全部重启」批量编排；显式 false 的插件（如 tts / vivian）不进批量。 */
  includeInBatch?: boolean;
  /**
   * 一次性 token 的 action 族；缺省 'service'（bridge / snowluma / monitor 口径）。
   * vivian / tts 各自门链绑定 'vivian' / 'tts'，由声明直接下发，前端不再写死属主映射。
   */
  tokenAction?: string;
  /**
   * 是否由插件自己的路由完成生命周期（true = 不走 service-ops 的 spawn/端口编排）。
   * 只影响 buildServiceSpecs() 是否生成规格；总控行仍作为「插件受控服务」展示。
   */
  customLifecycle?: boolean;
  /** 启停端点声明（由插件自己的路由提供）；缺省则由 system-ops 按 /api/<id>/service + {action} 兜底。 */
  route?: { start: string; stop: string; restart: string; bodyShape?: 'action' | 'empty' };
  /**
   * 逻辑探活端点（无独立端口的插件用，例如 low-power）：必须以 `/api/` 开头、无 `..` 分段。
   * system-ops 对无端口行优先走语义探活，不再拿 TCP 端口判死活。
   */
  healthPath?: string;
  /** 各受控动作超时（ms）；与插件路由 timeoutMs 对齐，供总控页下发前端保险丝。 */
  actionTimeouts?: Partial<Record<'start' | 'stop' | 'restart', number>>;
  /** 动态拓扑角色（可选）：供信息中枢与总览拓扑自动分组连线，无需改核心代码。 */
  topologyRole?: 'runtime' | 'adapter' | 'brain' | 'actuator' | 'observer';
};

function isNumberArray(v: unknown): v is number[] {
  return Array.isArray(v) && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === 'string');
}

/** 逻辑探活路径白名单校验：只收本机同源 `/api/…`，拒绝对路径穿越与外部地址。 */
function isSafeHealthPath(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (s === '' || s.length > 120) return false;
  if (!s.startsWith('/api/')) return false;
  if (s.includes('..') || s.includes('\\') || s.includes('//')) return false;
  return true;
}

/**
 * 把单个插件模块导出的原始 service 声明映射为受控服务规格（白名单逐字段守卫拷贝）。
 * 纯函数：不读挂载表、不触网；供 collectPluginServiceDecls 与离线测试复用同一真源。
 * 原始声明缺 root/entry 或形态非法时返回 null。
 */
export function buildServiceDecl(pluginId: string, raw: unknown): PluginServiceDecl | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.root !== 'string' || typeof obj.entry !== 'string') return null;
  const decl: PluginServiceDecl = { pluginId, root: obj.root, entry: obj.entry };
  if (isNumberArray(obj.ports)) decl.ports = obj.ports;
  if (isNumberArray(obj.locatePorts)) decl.locatePorts = obj.locatePorts;
  if (isNumberArray(obj.readyPorts)) decl.readyPorts = obj.readyPorts;
  if (typeof obj.startTimeoutMs === 'number' && Number.isFinite(obj.startTimeoutMs) && obj.startTimeoutMs > 0) {
    decl.startTimeoutMs = obj.startTimeoutMs;
  }
  if (isStringArray(obj.cmdlineKeywords)) decl.cmdlineKeywords = obj.cmdlineKeywords;
  if (typeof obj.label === 'string' && obj.label.trim() !== '') decl.label = obj.label;
  if (obj.mode === 'resident' || obj.mode === 'ondemand' || obj.mode === 'external') {
    decl.mode = obj.mode;
  }
  if (typeof obj.includeInBatch === 'boolean') decl.includeInBatch = obj.includeInBatch;
  if (typeof obj.tokenAction === 'string' && obj.tokenAction.trim() !== '') {
    decl.tokenAction = obj.tokenAction.trim();
  }
  if (typeof obj.customLifecycle === 'boolean') decl.customLifecycle = obj.customLifecycle;
  const actionTimeoutsRaw = obj.actionTimeouts;
  if (typeof actionTimeoutsRaw === 'object' && actionTimeoutsRaw !== null) {
    const atObj = actionTimeoutsRaw as Record<string, unknown>;
    const atOut: NonNullable<PluginServiceDecl['actionTimeouts']> = {};
    for (const act of ['start', 'stop', 'restart'] as const) {
      const v = atObj[act];
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) atOut[act] = v;
    }
    if (atOut.start !== undefined || atOut.stop !== undefined || atOut.restart !== undefined) {
      decl.actionTimeouts = atOut;
    }
  }
  const route = obj.route;
  if (typeof route === 'object' && route !== null) {
    const r = route as Record<string, unknown>;
    if (typeof r.start === 'string' && typeof r.stop === 'string' && typeof r.restart === 'string') {
      const routeDecl: PluginServiceDecl['route'] = { start: r.start, stop: r.stop, restart: r.restart };
      if (r.bodyShape === 'action' || r.bodyShape === 'empty') routeDecl.bodyShape = r.bodyShape;
      decl.route = routeDecl;
    }
  }
  if (isSafeHealthPath(obj.healthPath)) decl.healthPath = obj.healthPath.trim();
  if (
    obj.topologyRole === 'runtime'
    || obj.topologyRole === 'adapter'
    || obj.topologyRole === 'brain'
    || obj.topologyRole === 'actuator'
    || obj.topologyRole === 'observer'
  ) {
    decl.topologyRole = obj.topologyRole;
  }
  return decl;
}

/** 已挂载插件自声明的 service 汇总；按 pluginId 升序，未声明的插件不出现；未挂载/无声明时返回空数组。 */
export function collectPluginServiceDecls(): PluginServiceDecl[] {
  const decls: PluginServiceDecl[] = [];
  for (const [id, e] of entries) {
    try {
      if (!e.published) continue;
      const decl = buildServiceDecl(id, e.service);
      if (decl) decls.push(decl);
    } catch {
      // 坏声明只丢弃，不阻断启动。
      continue;
    }
  }
  decls.sort((a, b) => (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));
  return decls;
}

/**
 * 启动批量挂载（保持旧签名）。!enabled / status!=='ok' 不 import、不产出 runtime。
 */
export async function mountAllPlugins(
  records: PluginRecord[],
  features: FeatureGetter,
): Promise<PluginRuntime[]> {
  const epoch = shutdownEpoch;
  await Promise.all([...entries.keys()].map(unmountPluginAndWait));
  entries.clear();
  usedRoutes.clear();

  // 启动即生成旧文件一次性写 token 并落盘（按端口隔离；3210 另写裸兼容副本）
  legacyTokenStore.issue();
  console.log(
    `[runtime] 旧文件 token 路径：${TOKEN_FILE}` +
      (LEGACY_BARE_TOKEN_FILE ? `（兼容副本 ${LEGACY_BARE_TOKEN_FILE}）` : ''),
  );

  // §13.5：状态文件缺条目的磁盘插件先按 defaultEnabled 补登记（幂等、原子写）；
  // 补登记落盘后重读一次清单，让新条目按补登记的 enabled 参与本轮挂载。
  const registered = ensureRegisteredState(records);
  const bootRecords = registered.added.length > 0 ? loadPlugins().items : records;

  for (const record of bootRecords) {
    if (epoch !== shutdownEpoch) break;
    if (!record.enabled) continue;
    if (record.status !== 'ok') continue;

    const rt = createRuntime({ record, features }) as InternalRuntime;
    const entry: Entry = { record, rt, mod: null, meta: null, service: null, importMtime: null, registerError: null };
    entries.set(record.id, entry);
    await registerEntry(entry, features);
  }

  return getMountedRuntimes();
}

export type MountResult =
  | { ok: true; needsRestart: false; routes: MountedRoute[] }
  | { ok: false; error: string; detail?: string; restoredPrevious?: boolean };

/** 仅当清单的权限、路由和依赖边界仍然相同，才允许重用先前的模块。 */
function sameRegistrationScope(a: PluginRecord, b: PluginRecord): boolean {
  const scope = (r: PluginRecord) => [
    r.id, r.dir, r.permissions, r.routes, r.protected, r.actions, r.deps, r.featureIds, r.platforms, r.compatibleOnHost,
  ];
  return JSON.stringify(scope(a)) === JSON.stringify(scope(b));
}

/**
 * 挂载插件：
 *  - 从未 import 过 ⇒ import() 一次并 register；
 *  - 已 import 过（ESM 缓存）⇒ 直接用缓存模块重新 register 挂路由（needsRestart:false）；
 *  - record 每次从 loader 现取，保证 manifest 快照最新。
 */
export async function mountPlugin(id: string, features: FeatureGetter): Promise<MountResult> {
  if (id === importingId) return { ok: false, error: 'busy' };
  const result = loadPlugins();
  const record = result.items.find((r) => r.id === id);
  if (!record || !record.enabled || record.status !== 'ok') {
    await unmountPluginAndWait(id);
    return { ok: false, error: record ? 'plugin_unavailable' : 'plugin_not_found', detail: record?.status };
  }

  let entry = entries.get(id);
  if (!entry) {
    const rt = createRuntime({ record, features }) as InternalRuntime;
    entry = { record, rt, mod: null, meta: null, service: null, importMtime: null, registerError: null };
    entries.set(id, entry);
  } else {
    entry.record = record;
  }

  if (!await registerEntry(entry, features)) {
    return { ok: false, error: 'register_failed', detail: entry.registerError ?? 'registration superseded' };
  }
  return { ok: true, needsRestart: false, routes: entry.rt.routes };
}

/**
 * reload 插件（§13.5：reload 必须真生效）：
 *  - 重新扫描清单，按 index.ts mtime 选取模块并重新注册。
 *  - 失败时只有相同授权的健康旧模块可以尝试重新注册，仍向请求方报告失败。
 */
export async function reloadPlugin(id: string, features: FeatureGetter): Promise<MountResult> {
  if (id === importingId) return { ok: false, error: 'busy' };
  const result = loadPlugins();
  const record = result.items.find((r) => r.id === id);
  if (!record || !record.enabled || record.status !== 'ok') {
    await unmountPluginAndWait(id);
    return { ok: false, error: record ? 'plugin_unavailable' : 'plugin_not_found', detail: record?.status };
  }

  let entry = entries.get(id);
  if (!entry) {
    const rt = createRuntime({ record, features }) as InternalRuntime;
    entry = { record, rt, mod: null, meta: null, service: null, importMtime: null, registerError: null };
    entries.set(id, entry);
  }
  const prior = entry.mod && !entry.registerError && entry.published && sameRegistrationScope(entry.record, record)
    ? { mod: entry.mod, meta: entry.meta, service: entry.service, importMtime: entry.importMtime, namedDisable: entry.namedDisable }
    : null;
  const generation = (entry.generation ?? 0) + 1;
  entry.record = record;
  entry.mod = null;
  entry.meta = null;
  entry.service = null;
  entry.importMtime = null;

  if (!await registerEntry(entry, features)) {
    const detail = entry.registerError ?? 'registration superseded';
    let restoredPrevious = false;
    // 新注册已清理，旧钩子也已释放。用上一次成功的模块重新注册，不复用已失效的路由闭包。
    if (prior && entry.generation === generation && entries.get(id) === entry && !entry.cleaning && id !== importingId) {
      const current = loadPlugins().items.find(r => r.id === id);
      if (current?.enabled && current.status === 'ok' && sameRegistrationScope(record, current)) {
        Object.assign(entry, prior, { record: current });
        restoredPrevious = await registerEntry(entry, features, 'restore');
      }
    }
    return { ok: false, error: 'register_failed', detail, restoredPrevious };
  }
  return { ok: true, needsRestart: false, routes: entry.rt.routes };
}

export type UnmountResult = { ok: true; alreadyUnmounted: boolean; cleanupPending?: true };

/**
 * 摘除插件：把该插件注册的 method+path 从统一 matcher 摘掉；
 * 保留 runtime 条目与 loader record（/api/plugins 仍列出，status:'disabled'）。
 */
export function unmountPlugin(id: string): UnmountResult {
  const entry = entries.get(id);
  if (!entry) return { ok: true, alreadyUnmounted: true };
  entry.generation = (entry.generation ?? 0) + 1;
  entry.published = false;
  if (activeBrainRegistry) {
    activeBrainRegistry.unregisterByPlugin(id);
  }
  for (const r of entry.rt.routes) {
    usedRoutes.delete(`${r.method} ${r.path}`);
  }
  entry.rt.clearRoutes();
  void releaseEntry(entry);
  return { ok: true, alreadyUnmounted: false };
}

// 保留同步摘路由的接口。HTTP、重扫和替换需要等待异步资源释放。
export async function unmountPluginAndWait(id: string): Promise<UnmountResult> {
  const entry = entries.get(id);
  const result = unmountPlugin(id);
  if (entry?.idle && (!await waitForRelease(entry.idle) || entry.cleaning)) {
    return { ...result, cleanupPending: true };
  }
  return result;
}

/** 停机时先撤销所有发布资格，再并发等待清理，沿用 800ms 停机预算。 */
export async function disableAllPlugins(): Promise<void> {
  shutdownEpoch++;
  await Promise.allSettled([...entries.keys()].map(unmountPluginAndWait));
}

export type DoctorInfo = {
  found: boolean;
  routes: MountedRoute[];
  errors: [string, string][];
  fault: RuntimeFault | null;
  registerError: string | null;
};

/** doctor 辅助：取某插件运行时已注册路由清单 + 故障定性（无挂载条目时 found:false）。 */
export function getDoctorInfo(id: string): DoctorInfo {
  const entry = entries.get(id);
  if (!entry) {
    return { found: false, routes: [], errors: [], fault: null, registerError: null };
  }
  return {
    found: true,
    routes: entry.rt.routes,
    errors: Array.from(entry.rt.errors.entries()),
    fault: entry.rt.fault,
    registerError: entry.registerError,
  };
}

/* ------------------------------------------------------------------ */
/* runtime/plugins.json 原子写（临时文件 + rename，写前解析校验）          */
/* ------------------------------------------------------------------ */

type PersistedState = {
  updatedAt: string;
  plugins: Record<string, { enabled: boolean; updatedAt: string | null }>;
};

/**
 * 原子更新某插件启用态。
 *  - 写前先把现有文件 JSON.parse 校验；损坏 / 结构非法 ⇒ 抛错，不落盘、不覆写；
 *  - 新内容先序列化并回解析校验，再写临时文件，最后 rename 覆盖；
 *  - 临时文件在任何失败路径上尽力清理。
 */
export async function persistPluginEnabled(id: string, enabled: boolean): Promise<void> {
  if (id === importingId) throw Error('插件正在导入，请稍后重试');
  persistPluginEnabledSync(id, enabled);
}

function persistPluginEnabledSync(id: string, enabled: boolean, expected?: { enabled: boolean | undefined }): boolean {
  const data: PersistedState = readPersistedState() ?? { updatedAt: new Date().toISOString(), plugins: {} };
  if (expected && data.plugins[id]?.enabled !== expected.enabled) return false;
  data.plugins[id] = { ...data.plugins[id], enabled, updatedAt: new Date().toISOString() };
  data.updatedAt = new Date().toISOString();
  atomicWriteState(data, false);
  return true;
}

/**
 * 摘除某插件的持久化启用态键。读取或写入失败时保留文件并记录错误。
 */
export function removePersistedState(id: string): void {
  try {
    const data = readPersistedState();
    if (!data || !Object.prototype.hasOwnProperty.call(data.plugins, id)) return;
    delete data.plugins[id];
    data.updatedAt = new Date().toISOString();
    atomicWriteState(data);
  } catch (err) {
    console.error(`[plugins] 摘除插件状态键 ${id} 落盘失败：${(err as Error).message || String(err)}`);
  }
}

// 加载器允许按默认值只读展示。写入端只有文件不存在时才能创建新状态，保留全部扩展字段。
function readPersistedState(): PersistedState | null {
  let raw: string;
  try {
    raw = readFileSync(PLUGINS_STATE_FILE, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('plugins.json 读取失败，拒绝覆写');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('plugins.json 解析失败，拒绝覆写');
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.plugins) ||
      Object.values(parsed.plugins).some(v => !isPlainObject(v) || typeof v.enabled !== 'boolean')) {
    throw new Error('plugins.json 结构非法，拒绝覆写');
  }
  return parsed as PersistedState;
}

// 手动切换和 ZIP 导入沿用同步写入并读回，自动登记和摘除还要求 fsync。
function atomicWriteState(data: PersistedState, flush = true): void {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const body = JSON.stringify(data, null, 2);
  JSON.parse(body);
  const tmp = join(RUNTIME_DIR, `.plugins.json.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  const fd = openSync(tmp, 'wx');
  let published = false;
  try {
    try {
      if (writeSync(fd, body, 0, 'utf8') !== Buffer.byteLength(body)) throw Error('plugins.json 写入不完整');
      if (flush) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (readFileSync(tmp, 'utf8') !== body) throw Error('plugins.json 暂存校验失败');
    renameSync(tmp, PLUGINS_STATE_FILE);
    published = true;
    if (flush && readFileSync(PLUGINS_STATE_FILE, 'utf8') !== body) throw Error('plugins.json 替换后内容已变化');
  } finally {
    if (!published) {
      try { unlinkSync(tmp); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[plugins] 状态暂存清理失败', error);
      }
    }
  }
}

export type AutoRegisterReport = { added: { id: string; enabled: boolean }[] };

/**
 * §13.5 启用态自动补登记：磁盘上有、状态文件缺条目的插件，按 manifest.defaultEnabled
 * （缺失默认 true）补登记；已有条目逐字不动，绝不覆盖用户已设的 enabled 值。
 * 坏 manifest（status=broken）不补登记；落盘失败只记日志，不阻断挂载主路径。
 */
export function ensureRegisteredState(records: PluginRecord[]): AutoRegisterReport {
  const report: AutoRegisterReport = { added: [] };
  let data: PersistedState;
  try {
    data = readPersistedState() ?? { updatedAt: new Date().toISOString(), plugins: {} };
  } catch (err) {
    console.error('[plugins] 跳过自动补登记', (err as Error).message);
    return report;
  }
  const pluginsObj = data.plugins;
  let changed = false;

  for (const rec of records) {
    if (!PLUGIN_ID_RE.test(rec.id)) continue;
    if (rec.status === 'broken') continue;
    if (Object.prototype.hasOwnProperty.call(pluginsObj, rec.id)) continue;
    const manifest = rec.manifest;
    const defaultEnabled = isPlainObject(manifest) && typeof manifest.defaultEnabled === 'boolean'
      ? manifest.defaultEnabled
      : false;
    pluginsObj[rec.id] = { enabled: defaultEnabled, updatedAt: new Date().toISOString() };
    report.added.push({ id: rec.id, enabled: defaultEnabled });
    changed = true;
  }

  if (!changed) return report;

  data.updatedAt = new Date().toISOString();
  try {
    atomicWriteState(data);
  } catch (err) {
    console.error(`[plugins] 自动补登记落盘失败：${(err as Error).message || String(err)}`);
    return { added: [] };
  }

  // 审计痕迹：runtime/logs/auto-register.log 追加一行（不记 token / 敏感值）
  try {
    const logDir = join(RUNTIME_DIR, 'logs');
    mkdirSync(logDir, { recursive: true });
    const line = `${new Date().toISOString()} [auto-register] ${report.added
      .map((a) => `${a.id}=${a.enabled}`)
      .join(', ')}\n`;
    appendFileSync(join(logDir, 'auto-register.log'), line, { encoding: 'utf8' });
  } catch {
    /* 审计日志失败不阻断主路径 */
  }
  return report;
}

/* ------------------------------------------------------------------ */
/* 目录重扫（§3.5 方式一：拷入目录 → rescan 热挂；移走 → missing 摘挂）    */
/* ------------------------------------------------------------------ */

let rescanBusy = false;
let importBusy = false;
let importingId = '';

export type RescanOutcome =
  | { ok: true; added: string[]; removed: string[]; total: number }
  | { ok: false; error: 'busy' };

/**
 * 重扫 plugins/：
 *  - 磁盘新增条目：enabled 且 status ok ⇒ 立即 import()+register 挂路由（ESM 热挂，不必重启）；
 *  - 内存有、磁盘消失（或目录不存在）⇒ 彻底摘除：摘路由、删注册表条目、剪持久化状态键；
 *    不再保留 missing 快照条目（清单以「目录存在」为准，消失即不进 items）。
 * 单飞：并发第二个请求直接 {ok:false,error:'busy'}。
 */
export async function rescanPlugins(features: FeatureGetter): Promise<RescanOutcome> {
  if (rescanBusy || importBusy) return { ok: false, error: 'busy' };
  rescanBusy = true;
  try {
    const fresh = loadPlugins();
    // §13.5：新落盘 / 状态文件缺条目的插件先补登记启用态，再决定热挂；
    // 补登记落盘后重读清单，新条目才能按补登记的 enabled 进入热挂判定。
    const registered = ensureRegisteredState(fresh.items);
    const scan = registered.added.length > 0 ? loadPlugins() : fresh;
    const freshIds = new Set(scan.items.map((r) => r.id));
    const added: string[] = [];
    const removed: string[] = [];

    for (const rec of scan.items) {
      if (!entries.has(rec.id)) {
        added.push(rec.id);
        if (rec.enabled && rec.status === 'ok') {
          await mountPlugin(rec.id, features);
        }
      }
    }

    for (const [id, entry] of entries) {
      const dirGone = !freshIds.has(id) || !existsSync(entry.record.dir);
      if (dirGone) {
        // 彻底摘除：摘路由 → 删注册表条目（同时清 pageMeta 派生源）→ 剪持久化状态键。
        const releasing = unmountPluginAndWait(id);
        entries.delete(id);
        removePersistedState(id);
        removed.push(id);
        await releasing;
      }
    }

    return { ok: true, added, removed, total: fresh.items.length };
  } finally {
    rescanBusy = false;
  }
}

/* ------------------------------------------------------------------ */
/* zip 包导入（§3.5 方式二：外部打好的包 → 六道闸 → 原子落盘 → 过 loader）  */
/* ------------------------------------------------------------------ */

export type ImportOutcome =
  | { ok: true; id: string; registered: boolean; warnings: string[] }
  | { ok: false; status: number; error: string; detail?: Record<string, unknown> };

function importFail(status: number, error: string, detail?: Record<string, unknown>): ImportOutcome {
  return { ok: false, status, error, detail };
}

/**
 * 剥离错误文案里的内部绝对路径 / file:// URL，避免导入失败响应把服务端目录结构透出给前端。
 * 保留错误类型与可读文案；路径片段统一替换为 `<path>`。
 */
function stripInternalPaths(msg: string): string {
  return msg
    .replace(/file:\/\/\/[^\s'")]+/g, '<path>')
    .replace(/[A-Za-z]:[\\/][^\s'")]*/g, '<path>');
}

/** 把未通过校验的包移入隔离区；移动失败则尽力删除，绝不在 plugins/ 留半个坏插件。 */
async function quarantinePlugin(id: string, targetDir: string): Promise<void> {
  try {
    mkdirSync(QUARANTINE_DIR, { recursive: true });
    const qDir = join(QUARANTINE_DIR, id);
    await cleanupDir(qDir);
    renameSync(targetDir, qDir);
  } catch {
    if (!await cleanupDir(targetDir)) throw new Error('隔离和清理插件均失败');
  }
}

/** 备份目录时间戳：<yyyyMMdd-HHmmss>。 */
function backupStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 导入 zip 包（裸二进制 Buffer；base64 形态由路由层解码后传入）。
 *
 * 闸位：① 体积/条目/解压总量 → ② zip slip → ③ 布局 + 文件名白名单 →
 *       ④ id 正则 / protected / 同名占用 → ⑤ 原子落盘（.incoming/<随机> → rename）→
 *       ⑥ 过 loader（schema / 依赖 / 路由冲突），不合格进 .quarantine。
 */
/** 导入选项：`force=true` 表示同名覆盖（先整份备份旧目录，保留原 enabled，失败回滚）。 */
export type ImportOptions = { force?: boolean };

export async function importPluginZip(
  buf: Buffer,
  features: FeatureGetter,
  options: ImportOptions = {},
): Promise<ImportOutcome> {
  if (importBusy || rescanBusy) return importFail(409, 'busy');

  const incomingSub = join(INCOMING_DIR, randomBytes(16).toString('hex'));
  importBusy = true;
  const epoch = shutdownEpoch;
  // 覆盖场景状态（提升到函数作用域，供外层 catch 回滚）。
  let backupDir: string | null = null;
  let backupRel: string | null = null;
  let preservedEnabled = false;
  let targetDir = '';
  const parkedDir = incomingSub + '.previous';
  let parked = false;
  let installed = false;
  let candidate: Entry | null = null;
  async function rollback(status: number, error: string, detail: Record<string, unknown> = {}): Promise<ImportOutcome> {
    const id = importingId;
    if (candidate) {
      candidate.rt.clearRoutes();
      await releaseEntry(candidate);
      if (candidate.cleaning) detail = { ...detail, cleanupPending: true };
    }
    try {
      if (installed) {
        if (parked) renameSync(targetDir, incomingSub + '.rejected');
        else await quarantinePlugin(id, targetDir);
      }
      if (parked) renameSync(parkedDir, targetDir);
      if (!await cleanupDir(incomingSub + '.rejected')) detail = { ...detail, cleanupPending: true };
      return importFail(status, error, { ...detail, rollback: 'complete', backup: backupRel });
    } catch (err) {
      console.error('[import] 回滚未完成', err);
      return importFail(500, 'persist_failed', { ...detail, rollback: 'incomplete', backup: backupRel });
    }
  }
  try {
    // 闸 1：包体实读长度二次校验（Content-Length 预判在路由层）
    if (buf.length > ZIP_LIMITS.maxBytes) {
      return importFail(413, 'too_large', { reason: `包体超过 ${Math.round(ZIP_LIMITS.maxBytes / 1024 / 1024)} MB 上限` });
    }

    let zipEntries: ZipEntry[];
    try {
      zipEntries = readZipEntries(buf, ZIP_LIMITS);
    } catch (err) {
      if (err instanceof ZipError) {
        const status = err.code === 'too_large' ? 413 : 400;
        return importFail(status, err.code, { reason: err.message });
      }
      throw err;
    }

    // 闸 3：布局判定（平铺 / 单层 <id>/ 包裹）
    const files = zipEntries.filter((e) => !e.isDirectory);
    if (files.length === 0) {
      return importFail(400, 'bad_layout', { reason: '包内没有文件条目' });
    }
    const flat = files.every((f) => !f.name.includes('/'));
    let prefix = '';
    if (!flat) {
      const firstSeg = files[0].name.split('/')[0];
      const single = files.every((f) => {
        const segs = f.name.split('/');
        if (segs[0] !== firstSeg) return false;
        const rest = segs.slice(1).join('/');
        // assets/ 子树允许 <id>/assets/... 多级；其余根文件必须恰好两段（<id>/<file>）。
        if (isAssetRel(rest)) return true;
        return segs.length === 2;
      });
      if (!single) {
        return importFail(400, 'bad_layout', { reason: '既非根目录平铺，也非单层 <id>/ 包裹（assets/ 子树除外）' });
      }
      prefix = `${firstSeg}/`;
    }

    // 闸 3：文件名白名单。根文件按 basename 比对 ZIP_IMPORT_ALLOWLIST；assets/ 子树按扩展名白名单 + 单文件大小上限。
    const norm = files.map((f) => ({ entry: f, rel: flat ? f.name : f.name.slice(prefix.length) }));
    for (const item of norm) {
      const verdict = validateImportEntry(item.rel, item.entry.data);
      if (!verdict.ok) {
        return importFail(verdict.status, verdict.code, { file: item.entry.name, reason: verdict.reason });
      }
    }

    const manifestItem = norm.find((n) => entryBasename(n.rel) === 'manifest.json');
    if (!manifestItem) {
      return importFail(400, 'manifest_invalid', { reason: '缺少 manifest.json' });
    }

    // manifest 解析 + 基础 schema 预检（完整校验在 rename 后过 loader 正式跑）
    let manifest: unknown;
    try {
      manifest = JSON.parse(manifestItem.entry.data.toString('utf8'));
    } catch {
      return importFail(400, 'manifest_invalid', { reason: 'manifest.json 不是合法 JSON' });
    }
    if (!isPlainObject(manifest)) {
      return importFail(400, 'manifest_invalid', { reason: 'manifest 顶层不是对象' });
    }
    const m = manifest;
    const id = typeof m.id === 'string' ? m.id : '';
    if (!PLUGIN_ID_RE.test(id)) {
      return importFail(400, 'manifest_invalid', { reason: 'id 不符合 ^[a-z0-9-]{1,32}$' });
    }
    if (isProtectedPlugin(id, m.protected === true)) {
      return importFail(403, 'protected_plugin', { id });
    }

    // 闸 4：同名已存在（loader 记录或磁盘目录）。不带 force 拒绝；带 force 先整份备份旧目录。
    const existingRec = loadPlugins().items.find((r) => r.id === id);
    if (existingRec?.protected) return importFail(403, 'protected_plugin', { id });
    importingId = id;
    const existingDir = join(PLUGINS_DIR, id);
    const existed = Boolean(existingRec) || existsSync(existingDir);
    const force = options.force === true;

    if (existed && !force) {
      return importFail(409, 'plugin_exists', {
        id,
        reason: '同名插件已存在；加 force=true 覆盖（会先备份旧版本）',
      });
    }

    // 停用后可立即升级。先等旧注册退出，超时在移动目录前失败。
    const live = entries.get(id);
    if (live?.idle && !await waitForRelease(live.idle)) return importFail(409, 'busy');
    if (live?.cleaning || epoch !== shutdownEpoch || live !== entries.get(id)) return importFail(409, 'busy');

    let persisted: boolean | undefined;
    try {
      persisted = readPersistedState()?.plugins[id]?.enabled;
    } catch {
      return importFail(500, 'persist_failed', { reason: '无法核对 plugins.json，请先检查启用态' });
    }
    if (existed && force) {
      preservedEnabled = typeof persisted === 'boolean' ? persisted : Boolean(existingRec?.enabled);
      mkdirSync(BACKUP_DIR, { recursive: true });
      const stamp = backupStamp(new Date()) + '-' + randomBytes(5).toString('hex');
      backupDir = join(BACKUP_DIR, `${id}-${stamp}`);
      try {
        const version = live?.generation;
        await cp(existingDir, backupDir, { recursive: true, force: false, errorOnExist: true });
        if (epoch !== shutdownEpoch || live !== entries.get(id) || live?.generation !== version) {
          return importFail(409, 'busy');
        }
      } catch (err) {
        console.error(`[import] 备份旧插件 ${id} 失败: ${(err as Error).message || String(err)}`);
        return importFail(500, 'backup_failed', { reason: '旧版本备份失败，已中止，原插件未改动' });
      }
      backupRel = `runtime/backup/${id}-${stamp}`;
    }

    // 闸 5：先解到 .incoming/<随机>，校验通过再 rename
    mkdirSync(INCOMING_DIR, { recursive: true });
    mkdirSync(incomingSub, { recursive: true });
    try {
      materializeEntries(zipEntries, incomingSub, ZIP_LIMITS);
    } catch (err) {
      if (err instanceof ZipError) {
        const status = err.code === 'too_large' ? 413 : 400;
        return importFail(status, err.code, { reason: err.message });
      }
      throw err;
    }

    const stagedDir = flat ? incomingSub : join(incomingSub, prefix.slice(0, -1));
    if (!existsSync(join(stagedDir, 'manifest.json'))) {
      return importFail(400, 'manifest_invalid', { reason: '临时目录内未找到 manifest.json' });
    }

    targetDir = join(PLUGINS_DIR, id);
    if (backupDir && existsSync(targetDir)) {
      // 原目录保留在同盘隐藏区，失败时用 rename 还原，独立备份不参与覆盖。
      renameSync(targetDir, parkedDir);
      parked = true;
    }
    renameSync(stagedDir, targetDir);
    installed = true;

    // 闸 6：实际安装路径上的 schema / 依赖 / 路由仍必须通过正式 loader。
    const fresh = loadPlugins();
    const rec = fresh.items.find((r) => r.id === id);
    if (!rec) return await rollback(400, 'manifest_invalid', { reason: 'loader 未收录该插件' });
    if (rec.status === 'conflict') return await rollback(409, 'route_conflict', { conflict: rec.error, routes: rec.routes });
    if (rec.problems.length > 0 || rec.status === 'broken' || rec.status === 'blocked') {
      return await rollback(400, 'manifest_invalid', { issues: rec.problems.slice(0, 5) });
    }

    const enabled = backupDir ? preservedEnabled : m.defaultEnabled === true;
    const previous = entries.get(id);
    const generation = previous?.generation;
    if (previous?.cleaning || epoch !== shutdownEpoch) return await rollback(409, 'busy');
    if (enabled) {
      const rt = createRuntime({ record: rec, features }) as InternalRuntime;
      candidate = { record: rec, rt, mod: null, meta: null, service: null, importMtime: null, registerError: null };
      if (!await registerEntry(candidate, features, 'staging')) {
        return await rollback(400, 'manifest_invalid', { reason: '注册挂载失败',
          registerError: candidate.registerError ? stripInternalPaths(candidate.registerError) : null });
      }
      if (epoch !== shutdownEpoch || previous !== entries.get(id) || generation !== previous?.generation) return await rollback(409, 'busy');
      const conflict = candidate.rt.routes.some(r => {
        const owner = usedRoutes.get(r.method + ' ' + r.path);
        return owner !== undefined && owner !== id;
      });
      if (conflict) return await rollback(409, 'route_conflict');
    }
    // 状态文件落盘至路由切换之间没有异步间隙。旧版直到这一刻仍可匹配。
    try {
      if (!persistPluginEnabledSync(id, enabled, { enabled: persisted })) {
        return await rollback(409, 'busy', { reason: '注册期间启用态已改变，请重新核对' });
      }
    } catch (error) {
      console.error('[import] 启用态落盘失败', error);
      return await rollback(500, 'persist_failed', { reason: '启用态落盘失败' });
    }
    if (previous) unmountPlugin(id);
    if (candidate) {
      entries.set(id, candidate);
      for (const r of candidate.rt.routes) usedRoutes.set(r.method + ' ' + r.path, id);
    } else {
      entries.delete(id);
    }
    const cleanupParked = parked;
    parked = installed = false;
    candidate = null;
    await previous?.idle;

    const warnings: string[] = [];
    if (cleanupParked && !await cleanupDir(parkedDir)) warnings.push('已保留备份，临时目录尚未清理');
    if (previous?.cleaning) warnings.push('旧版资源仍在清理，请检查插件日志');
    if (backupDir && backupRel) {
      warnings.push(`已覆盖同名插件，旧版本备份在 ${backupRel}`);
    }
    if (backupDir) {
      warnings.push(`已保留原有启用状态：enabled=${preservedEnabled}`);
    }
    if (enabled) {
      warnings.push('插件已热挂载；若侧栏未出现新入口，请刷新页面');
    } else if (backupDir) {
      warnings.push('插件仍为停用状态，手动启用后挂载生效');
    } else {
      warnings.push('插件已登记但默认停用，手动启用后挂载生效');
    }

    return { ok: true, id, registered: enabled, warnings };
  } catch (err) {
    console.error(`[import] 未预期异常: ${(err as Error).message || String(err)}`);
    return await rollback(500, 'persist_failed', { reason: '导入过程发生内部错误' });
  } finally {
    // 只清理本次解包目录，不动恢复备份或回滚未完成的 .previous。
    await cleanupDir(incomingSub);
    importingId = '';
    importBusy = false;
  }
}
