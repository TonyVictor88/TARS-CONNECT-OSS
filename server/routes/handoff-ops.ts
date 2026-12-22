/**
 * `/api/handoff` 统一控制路由（P1-B 核心路由）
 *
 * GET  /api/handoff —— 并行只读汇聚桥侧（本机 :3100）：
 *        /api/handoff/status · /api/checkpoints · /api/lan-workers
 *      再附本机 `hostPlatform` 与统一 `checkpointPolicy`。
 *      桥离线优雅返回 HTTP 200 `{ ok:false, error:'bridge_unavailable', ... }`，绝不 500；
 *      响应深度脱敏，绝不下发 `consoleToken` / `apiKey` / `password` 等敏感值。
 *
 * POST /api/handoff —— 严格复用 `server/plugins/write-gate.ts` 的 `handleWrite` 五道门：
 *       ① 同源 ② Content-Type: application/json ③ 合法 JSON 对象
 *       ④ 一次性绑定 token（pluginId='handoff'，族 'handoff'）
 *       ⑤ 动作白名单 ['switch','recover','checkpoint','probe-workers']
 *      过门后转发到桥侧对应端点，并携带服务端读取的 `x-console-token` + `x-vivian-csrf: '1'`。
 *
 * 安全边界：
 *  - 出站只连本机回环（env 仅用于验收夹具指向 mock bridge，不来自请求参数）；
 *  - 桥侧响应进入本路由后统一 `redactSensitive` 深拷贝脱敏；
 *  - 失败回包只给错误码 / HTTP 状态，不回传 token、不回传请求头。
 */
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite, checkOrigin } from '../plugins/write-gate.ts';
import { tryIssueBoundToken } from '../plugins/runtime.ts';
import { handleTokenIssue } from './tokens.ts';
import { readBridgeConsoleToken } from '../data/local/bridge-client.ts';
import { readPorts } from '../data/local/paths.ts';
import { readCheckpointPolicy } from '../data/local/checkpoint-policy.ts';
import type { CheckpointPolicyRead } from '../data/local/checkpoint-policy.ts';
import { HOST_PLATFORM, formatLocalTime } from '../config.ts';
import type { HostPlatform } from '../config.ts';

/** 一次性 token 绑定的插件 id / 族（与 P1-C 前端 `POST /api/tokens {pluginId:'handoff'}` 对齐）。 */
export const HANDOFF_PLUGIN_ID = 'handoff';
export const HANDOFF_TOKEN_FAMILY = 'handoff';

export const HANDOFF_ACTIONS = ['switch', 'recover', 'checkpoint', 'probe-workers'] as const;
export type HandoffAction = (typeof HANDOFF_ACTIONS)[number];

/** 写动作 → 桥侧 :3100 端点（与 qq-bridge/src/bridge.js 接线契约一致）。 */
export const HANDOFF_ACTION_ENDPOINTS: Readonly<Record<HandoffAction, string>> = {
  switch: '/api/handoff/switch',
  recover: '/api/handoff/recover',
  checkpoint: '/api/checkpoints/run',
  'probe-workers': '/api/lan-workers/probe',
};

/** GET 汇聚的桥侧只读端点。 */
export const HANDOFF_READ_PATHS = {
  status: '/api/handoff/status',
  checkpoints: '/api/checkpoints',
  lanWorkers: '/api/lan-workers',
} as const;

/**
 * DSH SuperAgent 交接必保清单（仅相对路径与语义标签，不含宿主绝对路径或任何令牌）：
 * 确保切换主机或恢复存档点后，房间子代理注册表（roomSubagents）与角色分组（roleGroups）上下文不丢失。
 */
export const SUPERAGENT_HANDOFF_ARTIFACTS = [
  { id: 'orchestrator-sqlite', relPath: 'vivian/state/orchestrator.sqlite', required: true, scope: 'dsh-superagent' },
  { id: 'orchestrator-sqlite-wal', relPath: 'vivian/state/orchestrator.sqlite-wal', required: false, scope: 'dsh-superagent' },
  { id: 'orchestrator-sqlite-shm', relPath: 'vivian/state/orchestrator.sqlite-shm', required: false, scope: 'dsh-superagent' },
  { id: 'role-groups-config', relPath: 'vivian/state/role-groups.json', required: false, scope: 'dsh-superagent' },
  { id: 'runtime-settings', relPath: 'runtime/settings.json', required: true, scope: 'tars-runtime' },
] as const;

/** 把 DSH SuperAgent 必保文件并入只读 checkpointPolicy 视图（幂等去重，不修改原对象）。 */
export function withSuperagentCheckpointPolicy(
  policy: CheckpointPolicyRead,
): CheckpointPolicyRead & {
  superagentArtifacts: typeof SUPERAGENT_HANDOFF_ARTIFACTS;
  requiredArtifacts: readonly string[];
  include?: readonly string[];
} {
  const base = policy as unknown as Record<string, unknown>;
  const existingInclude = Array.isArray(base.include)
    ? base.include.filter((item): item is string => typeof item === 'string')
    : [];
  const mergedInclude = Array.from(new Set([
    ...existingInclude,
    ...SUPERAGENT_HANDOFF_ARTIFACTS.map((a) => a.relPath),
  ]));
  const requiredArtifacts = SUPERAGENT_HANDOFF_ARTIFACTS.map((a) => a.relPath);
  return {
    ...policy,
    ...(Array.isArray(base.include) ? { include: mergedInclude } : {}),
    requiredArtifacts,
    superagentArtifacts: SUPERAGENT_HANDOFF_ARTIFACTS,
  };
}

/** 转发 checkpoint / switch / recover 到桥侧前，补齐 DSH SuperAgent 必保清单（不覆盖调用方自定义项）。 */
export function enrichHandoffForwardBody(
  action: HandoffAction,
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (action !== 'checkpoint' && action !== 'switch' && action !== 'recover') return body;
  const existing = Array.isArray(body.requiredArtifacts)
    ? body.requiredArtifacts.filter((item): item is string => typeof item === 'string')
    : [];
  const requiredArtifacts = Array.from(new Set([
    ...existing,
    ...SUPERAGENT_HANDOFF_ARTIFACTS.map((a) => a.relPath),
  ]));
  return {
    ...body,
    requiredArtifacts,
    includeSuperagentState: body.includeSuperagentState !== false,
  };
}

/* ------------------------------------------------------------------ */
/* W44 · 算力切分视图（手机本地能力 vs PC 局域网供给）                    */
/* ------------------------------------------------------------------ */

/**
 * 展示层模板：只描述「有哪些算力、在哪个端口」，不含任何令牌、绝对路径或内部实现。
 *
 * 为什么不 import `qq-bridge/src/lan-workers.mjs`：Android 包内 server 在 `connect/`、
 * 桥在 `bridge/`，跨包相对路径不可靠；这一层只做**只读视图**，探测与登记仍以桥侧
 * lan-workers 为准（可用桥回包给同 id 标 online，不重复造探测逻辑）。
 */
export type ComputeSplitScope = 'phone-local' | 'pc-lan';

export type ComputeSplitItem = {
  id: string;
  label: string;
  port: number;
  capability: string;
  healthPath: string;
  scope: ComputeSplitScope;
  /** 手机本地项固定回环；PC 局域网项给 `http://<PC私网IP>:port` 提示。 */
  urlHint: string;
  /** 仅 PC 局域网项：桥侧 `/api/lan-workers` 回包同 id 在线时置 true。 */
  online?: boolean;
};

/** 手机本地能力（只跑机械兜底 subtick，不背重模型）。 */
export const PHONE_LOCAL_CAPABILITIES: ReadonlyArray<{
  id: string;
  label: string;
  port: number;
  capability: string;
  healthPath: string;
}> = [
  { id: 'phone-tools', label: '手机能力桥（系统 App）', port: 3120, capability: 'phone', healthPath: '/api/health' },
  { id: 'comm-bridge', label: '手机通讯桥', port: 3100, capability: 'comm', healthPath: '/api/health' },
  { id: 'tars-touch', label: '触屏版 TARS', port: 3210, capability: 'tars', healthPath: '/api/health' },
  { id: 'dsh-web', label: 'DSH Web', port: 3080, capability: 'dsh', healthPath: '/api/health' },
];

/** PC 局域网供给（6 类算力 / 8 条端口，含独立小模型三档）。 */
export const PC_LAN_SUPPLY_TEMPLATE: ReadonlyArray<{
  id: string;
  label: string;
  port: number;
  capability: string;
  healthPath: string;
  weight: string;
}> = [
  { id: 'lmc-vlm', label: 'LMC 网关（视觉/推理）', port: 8080, capability: 'vision', healthPath: '/v1/models', weight: 'heavy' },
  { id: 'tts', label: '局域网 TTS', port: 9881, capability: 'tts', healthPath: '/health', weight: 'heavy' },
  { id: 'standalone-llm-8090', label: 'PC 独立小模型 :8090', port: 8090, capability: 'llm', healthPath: '/v1/models', weight: 'heavy' },
  { id: 'standalone-llm-8084', label: 'PC 独立小模型 :8084', port: 8084, capability: 'llm', healthPath: '/v1/models', weight: 'heavy' },
  { id: 'standalone-llm-8085', label: 'PC 独立小模型 :8085', port: 8085, capability: 'llm', healthPath: '/v1/models', weight: 'heavy' },
  { id: 'pc-onebot', label: 'PC OneBot 出站', port: 3001, capability: 'onebot', healthPath: '/health', weight: 'medium' },
  { id: 'see-peer', label: '对端看屏', port: 3100, capability: 'see', healthPath: '/api/lease', weight: 'medium' },
  { id: 'mirror-backup', label: '镜像备份', port: 9878, capability: 'mirror', healthPath: '/health', weight: 'light' },
];

/** 私网 IPv4 判定（10/8 · 172.16/12 · 192.168/16 · 127/8），用于枚举本机可给手机用的地址。 */
export function isPrivateLanIpv4(address: string): boolean {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(address ?? '').trim());
  if (!m) return false;
  const o = [m[1], m[2], m[3], m[4]].map((s) => (/^\d{1,3}$/.test(s) ? Number(s) : -1));
  if (o.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = o;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 127;
}

export type DetectedLanHost = { iface: string; address: string };

type LanInterfaceEntry = { address: string; family: string | number; internal?: boolean };
export type LanInterfaceMap = Record<string, LanInterfaceEntry[] | undefined>;

/**
 * 从 `os.networkInterfaces()` 枚举本机私网 IPv4（跳过回环/未指派），供用户与手机配置 lanWorkers。
 * 只回 `{ iface, address }`，不带 MAC / 掩码 / 任何令牌。
 */
export function listPcLanHosts(
  interfaces: LanInterfaceMap = os.networkInterfaces() as unknown as LanInterfaceMap,
): DetectedLanHost[] {
  const out: DetectedLanHost[] = [];
  const seen = new Set<string>();
  for (const [iface, addrs] of Object.entries(interfaces ?? {})) {
    for (const a of addrs ?? []) {
      if (!a || a.internal) continue;
      const family = typeof a.family === 'string' ? a.family : String(a.family);
      if (family !== 'IPv4' && family !== '4') continue;
      if (!isPrivateLanIpv4(a.address)) continue;
      if (seen.has(a.address)) continue;
      seen.add(a.address);
      out.push({ iface, address: a.address });
    }
  }
  return out;
}

/** 从桥 `/api/lan-workers` 回包里取 workers 数组（形状不符只回空数组，绝不抛）。 */
function pickLanWorkers(data: unknown): Array<Record<string, unknown>> {
  if (!data || typeof data !== 'object') return [];
  const list = (data as Record<string, unknown>).workers;
  if (!Array.isArray(list)) return [];
  return list.filter((w): w is Record<string, unknown> => !!w && typeof w === 'object');
}

/**
 * 只读算力切分：`phoneLocal`（手机本地能力）对 `pcLanSupply`（PC 局域网供给）。
 * 有桥回包时给同 id 标 `online`（`online===true` 或 `status==='ok'` 视为在线），否则全部不标。
 */
export function buildComputeSplit(options: { lanWorkers?: unknown; lanHosts?: DetectedLanHost[] } = {}) {
  const onlineIds = new Set(
    pickLanWorkers(options.lanWorkers)
      .filter((w) => w.online === true || w.status === 'ok')
      .map((w) => String(w.id ?? '')),
  );
  const hosts = Array.isArray(options.lanHosts) ? options.lanHosts : listPcLanHosts();
  const primaryHost = hosts[0]?.address ?? '<PC私网IP>';
  return {
    phoneLocal: PHONE_LOCAL_CAPABILITIES.map((t) => ({
      ...t,
      scope: 'phone-local' as ComputeSplitScope,
      urlHint: `http://127.0.0.1:${t.port}`,
    })),
    pcLanSupply: PC_LAN_SUPPLY_TEMPLATE.map((t) => ({
      ...t,
      scope: 'pc-lan' as ComputeSplitScope,
      urlHint: `http://${primaryHost}:${t.port}`,
      online: onlineIds.has(t.id),
    })),
    note: '手机本地只跑机械兜底 subtick；重模型在 PC 独立端口 8090/8084/8085 起，手机经局域网 lanWorkers 探活取用。',
  };
}

/** 验收夹具覆盖桥地址（仅服务端进程环境，不接受请求参数）。 */
export const HANDOFF_BRIDGE_URL_ENV = 'TARS_HANDOFF_BRIDGE_URL';
/** 验收夹具覆盖控制台令牌；生产缺省从桥 config.json / state 读取。 */
export const HANDOFF_CONSOLE_TOKEN_ENV = 'TARS_HANDOFF_CONSOLE_TOKEN';

const BRIDGE_GET_TIMEOUT_MS = 1500;
const BRIDGE_POST_TIMEOUT_MS = 8000;
const LOOPBACK = '127.0.0.1';
const BRIDGE_DEFAULT_PORT = 3100;

/** 从 `TARS_HANDOFF_BRIDGE_URL` 或 launcher 端口表解析桥基址（只允许 http/https）。 */
export function resolveBridgeBase(env: NodeJS.ProcessEnv = process.env): string {
  const raw = typeof env[HANDOFF_BRIDGE_URL_ENV] === 'string' ? env[HANDOFF_BRIDGE_URL_ENV].trim() : '';
  if (raw !== '') {
    try {
      const u = new URL(raw);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname) {
        return `${u.protocol}//${u.host}${u.pathname.replace(/\/$/, '')}`;
      }
    } catch {
      /* 非法 URL 回退 launcher 端口 */
    }
  }
  let port = BRIDGE_DEFAULT_PORT;
  try {
    const p = readPorts().bridgeCtrl;
    if (Number.isInteger(p) && p > 0 && p < 65536) port = p;
  } catch {
    /* 读不到端口表用 3100 */
  }
  return `http://${LOOPBACK}:${port}`;
}

/** 服务端读取桥控制台令牌；env 覆盖仅用于本地验收夹具。 */
export function resolveConsoleToken(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env[HANDOFF_CONSOLE_TOKEN_ENV] === 'string' ? env[HANDOFF_CONSOLE_TOKEN_ENV].trim() : '';
  if (override !== '') return override;
  try {
    return readBridgeConsoleToken();
  } catch {
    return '';
  }
}

/** 动作归一化：大小写 / 下划线 / 空格统一成连字符，便于白名单后查表。 */
export function normalizeHandoffAction(action: string): HandoffAction | null {
  const norm = action.trim().toLowerCase().replace(/[\s_]+/g, '-');
  return (HANDOFF_ACTIONS as readonly string[]).includes(norm) ? (norm as HandoffAction) : null;
}

/* ------------------------------------------------------------------ */
/* 脱敏                                                                 */
/* ------------------------------------------------------------------ */

const SENSITIVE_KEY_RE = /(token|secret|password|passwd|apikey|api[_-]?key|authorization|cookie)/i;
const REDACTED = '[REDACTED]';
const MAX_DEPTH = 10;

/**
 * 深拷贝并脱敏：敏感键名整值替换，字符串中出现的已知令牌片段一并抹掉。
 * 非对象值原样返回；循环引用按 `[Circular]` 截断，绝不抛错。
 */
export function redactSensitive(value: unknown, secret = ''): unknown {
  const seen = new WeakSet<object>();
  const needle = typeof secret === 'string' && secret.length >= 6 ? secret : '';

  const walk = (v: unknown, depth: number): unknown => {
    if (v === null || v === undefined) return v;
    const t = typeof v;
    if (t === 'string') {
      let s = v as string;
      if (needle !== '' && s.includes(needle)) s = s.split(needle).join(REDACTED);
      return s;
    }
    if (t === 'number' || t === 'boolean') return v;
    if (t !== 'object') return String(v);
    if (depth >= MAX_DEPTH) return '[Truncated]';

    const obj = v as object;
    if (seen.has(obj)) return '[Circular]';
    seen.add(obj);

    if (Array.isArray(obj)) return obj.map((item) => walk(item, depth + 1));

    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(obj as Record<string, unknown>)) {
      // 敏感键整键剔除（连键名都不下发），避免任何「键在不泄值」的误读。
      if (SENSITIVE_KEY_RE.test(k)) continue;
      out[k] = walk(val, depth + 1);
    }
    return out;
  };

  return walk(value, 0);
}

/* ------------------------------------------------------------------ */
/* 桥请求                                                               */
/* ------------------------------------------------------------------ */

type BridgeReply = {
  /** HTTP 2xx 且响应体可解析（或空）时 true。 */
  ok: boolean;
  /** 0 = 网络层失败（不可达 / 超时），非 0 = 真实 HTTP 状态。 */
  status: number;
  data: unknown;
  error: string | null;
  latencyMs: number;
};

function parseMaybeJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** 调本机桥（GET/POST）；失败以结构化结果返回，绝不抛错。 */
function bridgeRequest(
  base: string,
  pathname: string,
  method: 'GET' | 'POST',
  body: Record<string, unknown> | null,
  token: string,
  timeoutMs: number,
): Promise<BridgeReply> {
  return new Promise<BridgeReply>((resolve) => {
    const started = Date.now();

    let u: URL;
    try {
      u = new URL(pathname, `${base.replace(/\/$/, '')}/`);
    } catch {
      resolve({ ok: false, status: 0, data: null, error: 'bridge_url_invalid', latencyMs: 0 });
      return;
    }

    const isHttps = u.protocol === 'https:';
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Connection: 'close',
      'User-Agent': 'tars-connect-rewrite/0.1.0',
    };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    if (token !== '') headers['x-console-token'] = token;
    if (method === 'POST') headers['x-vivian-csrf'] = '1';

    let settled = false;
    const finish = (r: BridgeReply): void => {
      if (settled) return;
      settled = true;
      try {
        creq.destroy();
      } catch {
        /* ignore */
      }
      resolve(r);
    };

    const creq = (isHttps ? https : http).request(
      {
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (cres) => {
        const chunks: Buffer[] = [];
        cres.on('data', (c: Buffer) => chunks.push(c));
        cres.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = cres.statusCode ?? 0;
          const data = parseMaybeJson(text);
          const okFlag = data && typeof data === 'object' ? (data as { ok?: unknown }).ok : undefined;
          const ok = status >= 200 && status < 300 && okFlag !== false;
          finish({
            ok,
            status,
            data,
            error: ok ? null : `bridge_http_${status}`,
            latencyMs: Date.now() - started,
          });
        });
        cres.once('error', () => {
          finish({ ok: false, status: 0, data: null, error: 'bridge_response_error', latencyMs: Date.now() - started });
        });
      },
    );

    creq.on('timeout', () => finish({ ok: false, status: 0, data: null, error: 'bridge_timeout', latencyMs: Date.now() - started }));
    creq.once('error', (err) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      finish({
        ok: false,
        status: 0,
        data: null,
        error: code === 'ECONNREFUSED' ? 'bridge_unavailable' : code || 'bridge_unreachable',
        latencyMs: Date.now() - started,
      });
    });

    if (payload) creq.write(payload);
    creq.end();
  });
}

/* ------------------------------------------------------------------ */
/* 响应工具                                                             */
/* ------------------------------------------------------------------ */

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** 策略摘要：只给策略字段与来源，不给服务器绝对路径。 */
type PolicyViewInput = CheckpointPolicyRead & {
  superagentArtifacts?: readonly unknown[];
  requiredArtifacts?: readonly string[];
};
function policyView(read: PolicyViewInput): Record<string, unknown> {
  return {
    ok: read.ok,
    source: read.source,
    error: read.error,
    version: read.policy.version,
    intervalHours: read.policy.intervalHours,
    intervalMs: read.policy.intervalMs,
    dirtyHashDedupe: read.policy.dirtyHashDedupe,
    retention: read.policy.retention,
    mirrorEnabled: read.policy.mirrorEnabled,
    ...(read.requiredArtifacts ? { requiredArtifacts: read.requiredArtifacts } : {}),
    ...(read.superagentArtifacts ? { superagentArtifacts: read.superagentArtifacts } : {}),
  };
}

export type HandoffDeps = {
  env?: NodeJS.ProcessEnv;
  hostPlatform?: HostPlatform;
  bridgeBase?: string;
  consoleToken?: string;
  now?: () => string;
  getTimeoutMs?: number;
  postTimeoutMs?: number;
};

/* ------------------------------------------------------------------ */
/* GET /api/handoff                                                     */
/* ------------------------------------------------------------------ */

/**
 * 并行汇聚桥侧三份只读数据 + 本机平台/策略。
 * 任一桥端点失败都不影响其它分节；全部不可达时 `ok:false / bridge_unavailable` 但仍是 200。
 */
export async function handleHandoffGet(
  _req: IncomingMessage,
  res: ServerResponse,
  deps: HandoffDeps = {},
): Promise<void> {
  const env = deps.env ?? process.env;
  const hostPlatform = deps.hostPlatform ?? HOST_PLATFORM;
  const base = deps.bridgeBase ?? resolveBridgeBase(env);
  const token = deps.consoleToken ?? resolveConsoleToken(env);
  const timeoutMs = deps.getTimeoutMs ?? BRIDGE_GET_TIMEOUT_MS;
  const now = deps.now ?? (() => formatLocalTime());
  const policy = readCheckpointPolicy(env);

  const [statusReply, checkpointsReply, lanWorkersReply] = await Promise.all([
    bridgeRequest(base, HANDOFF_READ_PATHS.status, 'GET', null, token, timeoutMs),
    bridgeRequest(base, HANDOFF_READ_PATHS.checkpoints, 'GET', null, token, timeoutMs),
    bridgeRequest(base, HANDOFF_READ_PATHS.lanWorkers, 'GET', null, token, timeoutMs),
  ]);

  const sections = [
    { id: 'status', reply: statusReply, data: statusReply.data },
    { id: 'checkpoints', reply: checkpointsReply, data: checkpointsReply.data },
    { id: 'lanWorkers', reply: lanWorkersReply, data: lanWorkersReply.data },
  ] as const;

  const errors = sections
    .filter((s) => !s.reply.ok)
    .map((s) => ({ section: s.id, error: s.reply.error, status: s.reply.status }));

  const reachable = sections.some((s) => s.reply.status !== 0);
  const anyOk = sections.some((s) => s.reply.ok);

  const detectedPcLanHosts = listPcLanHosts();
  const computeSplit = buildComputeSplit({
    lanWorkers: lanWorkersReply.ok ? lanWorkersReply.data : null,
    lanHosts: detectedPcLanHosts,
  });

  const common = {
    hostPlatform,
    checkpointPolicy: policyView(withSuperagentCheckpointPolicy(policy)),
    bridge: { origin: base, online: reachable },
    computeSplit,
    detectedPcLanHosts,
    generatedAt: now(),
  };

  if (!reachable || !anyOk) {
    sendJson(res, 200, {
      ok: false,
      error: reachable ? 'bridge_error' : 'bridge_unavailable',
      ...common,
      platform: hostPlatform,
      status: statusReply.ok ? redactSensitive(statusReply.data, token) : null,
      checkpoints: checkpointsReply.ok ? redactSensitive(checkpointsReply.data, token) : null,
      lanWorkers: lanWorkersReply.ok ? redactSensitive(lanWorkersReply.data, token) : null,
      errors,
    });
    return;
  }

  const rawStatus = statusReply.data;
  const bridgePlatform =
    rawStatus && typeof rawStatus === 'object' && typeof (rawStatus as { platform?: unknown }).platform === 'string'
      ? ((rawStatus as { platform: string }).platform as HostPlatform)
      : hostPlatform;

  sendJson(res, 200, {
    ok: true,
    hostPlatform,
    platform: bridgePlatform,
    ...common,
    status: redactSensitive(rawStatus, token),
    checkpoints: redactSensitive(checkpointsReply.data, token),
    lanWorkers: redactSensitive(lanWorkersReply.data, token),
    errors,
  });
}

/* ------------------------------------------------------------------ */
/* POST /api/handoff                                                    */
/* ------------------------------------------------------------------ */

/**
 * 写动作统一入口：五道门全部复用 `handleWrite`，过门后转发桥侧。
 * `action` 缺失 / 非法由门 5 拒；本 handler 只做查表与出站编排。
 */
export async function handleHandoffPost(
  req: IncomingMessage,
  res: ServerResponse,
  deps: HandoffDeps = {},
): Promise<void> {
  const env = deps.env ?? process.env;
  const hostPlatform = deps.hostPlatform ?? HOST_PLATFORM;
  const base = deps.bridgeBase ?? resolveBridgeBase(env);
  const token = deps.consoleToken ?? resolveConsoleToken(env);
  const timeoutMs = deps.postTimeoutMs ?? BRIDGE_POST_TIMEOUT_MS;
  const now = deps.now ?? (() => formatLocalTime());

  await handleWrite(req, res, {
    pluginId: HANDOFF_PLUGIN_ID,
    tokenFamily: HANDOFF_TOKEN_FAMILY,
    allowedActions: HANDOFF_ACTIONS,
    actionFrom: 'body',
    handler: async ({ action, body }) => {
      const normalized = normalizeHandoffAction(action);
      if (normalized === null) {
        // 理论上门 5 已拦；保留防御分支，避免任何未知动作出站。
        sendJson(res, 400, { ok: false, error: 'action_not_allowed', action });
        return;
      }

      // 转发体剥离 action（桥端点按 URL 判动作，不接受客户端自述覆盖）。
      const forward: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(body)) {
        if (k === 'action') continue;
        forward[k] = v;
      }

      const reply = await bridgeRequest(
        base,
        HANDOFF_ACTION_ENDPOINTS[normalized],
        'POST',
        enrichHandoffForwardBody(normalized, forward),
        token,
        timeoutMs,
      );

      if (reply.status === 0) {
        sendJson(res, 503, {
          ok: false,
          error: reply.error === 'bridge_timeout' ? 'bridge_timeout' : 'bridge_unavailable',
          action: normalized,
          hostPlatform,
          bridge: { origin: base, online: false },
          generatedAt: now(),
        });
        return;
      }

      if (!reply.ok) {
        const failure = reply.data as { reconciliationRequired?: boolean; stage?: string } | null;
        let detail = reply.error;
        if (failure?.reconciliationRequired) detail = '交接结果待核对，可能双活，请先检查两端角色';
        else if (normalized === 'switch' && failure?.stage === 'precondition' && (!forward.targetId || !forward.targetUrl)) {
          detail = '缺少对端 targetId 或 targetUrl，未执行交接';
        } else if (normalized === 'recover' && failure?.stage === 'restore') detail = '未能恢复，请核对存档点和跳过项';
        sendJson(res, reply.status >= 400 ? reply.status : 502, {
          ok: false,
          error: 'bridge_error',
          action: normalized,
          status: reply.status,
          detail,
          hostPlatform,
          bridge: redactSensitive(reply.data, token),
          generatedAt: now(),
        });
        return;
      }

      sendJson(res, 200, {
        ok: true,
        action: normalized,
        hostPlatform,
        latencyMs: reply.latencyMs,
        bridge: redactSensitive(reply.data, token),
        generatedAt: now(),
      });
    },
  });
}

/* ------------------------------------------------------------------ */
/* /api/tokens 的 handoff 分支（核心伪插件不落 plugins/ 目录）           */
/* ------------------------------------------------------------------ */

/** `/api/tokens` body 上限（正常只有几十字节；防恶意巨块占用内存）。 */
const TOKEN_BODY_MAX_BYTES = 256 * 1024;

type BufferedBody =
  | { ok: true; chunks: Buffer[]; text: string }
  | { ok: false; status: number; error: string };

/**
 * 读取原始 body（只用于 `/api/tokens` 判定 pluginId）。
 * 超限不 destroy 连接：继续排空，避免客户端看到重置；最后回 413。
 */
function readRawBody(req: IncomingMessage, limit: number): Promise<BufferedBody> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', () => {
      if (tooLarge) {
        resolve({ ok: false, status: 413, error: 'body_too_large' });
        return;
      }
      resolve({ ok: true, chunks, text: Buffer.concat(chunks).toString('utf8') });
    });
    req.once('error', () => resolve({ ok: false, status: 400, error: 'bad_request' }));
  });
}

/** 用已缓冲的 body 重建一个可被 `readJsonObject` 顺序读取的请求对象（保留 headers/method/url）。 */
function replayRequest(req: IncomingMessage, chunks: Buffer[]): IncomingMessage {
  const stream = Readable.from(chunks.length > 0 ? chunks : [Buffer.alloc(0)]) as unknown as Record<string, unknown>;
  stream.method = req.method;
  stream.url = req.url;
  stream.headers = req.headers;
  stream.rawHeaders = req.rawHeaders;
  stream.httpVersion = req.httpVersion;
  stream.httpVersionMajor = req.httpVersionMajor;
  stream.httpVersionMinor = req.httpVersionMinor;
  return stream as unknown as IncomingMessage;
}

/**
 * 一次性 token 签发：`pluginId='handoff'` 走核心白名单（不要求 plugins/ 下有同名目录），
 * 其余 pluginId 原样交回 `routes/tokens.ts`（正常插件 / 管理动作 / 系统特例口径不变）。
 *
 * 为什么需要这一层：`routes/tokens.ts` 要求 pluginId 在插件注册表里存在；handoff 是核心路由，
 * 不落 plugins/ 目录，若不在此单独放行，P1-C 前端 `POST /api/tokens {pluginId:'handoff'}`
 * 会被 404 plugin_not_found 卡死。只放行 `handoff` 一个 id，绑定族固定 `handoff`，不放宽其它动作。
 */
export async function handleTokenIssueDual(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // 先过同源门（坏 Origin 不读 body，直接交回原发放器走统一 403 口径）。
  if (!checkOrigin(req)) {
    await handleTokenIssue(req, res);
    return;
  }

  const buffered = await readRawBody(req, TOKEN_BODY_MAX_BYTES);
  if (!buffered.ok) {
    sendJson(res, buffered.status, { ok: false, error: buffered.error });
    return;
  }

  let pluginId = '';
  if (buffered.text.trim() !== '') {
    try {
      const parsed = JSON.parse(buffered.text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const v = (parsed as Record<string, unknown>).pluginId;
        if (typeof v === 'string') pluginId = v.trim();
      }
    } catch {
      /* 非法 JSON 交回原发放器 → bad_json */
    }
  }

  const replay = replayRequest(req, buffered.chunks);
  if (pluginId === HANDOFF_PLUGIN_ID) {
    await handleHandoffTokenIssue(replay, res);
    return;
  }
  await handleTokenIssue(replay, res);
}

/**
 * handoff 一次性 token 发放（实际门链仍复用 handleWrite：同源 → JSON → 合法对象）：
 * 只接受 `pluginId='handoff'`，动作限定 `handoff` / switch / recover / checkpoint / probe-workers，
 * 统一绑族 `handoff`（`write-gate` 的 `verifyBoundToken(token,'handoff','handoff')` 才认）。
 */
export async function handleHandoffTokenIssue(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: null,
    handler: async ({ body }) => {
      const pluginId = typeof body.pluginId === 'string' ? body.pluginId.trim() : '';
      if (pluginId !== HANDOFF_PLUGIN_ID) {
        sendJson(res, 400, { ok: false, error: 'invalid_plugin_id' });
        return;
      }

      const rawAction = typeof body.action === 'string' ? body.action.trim() : '';
      if (rawAction === '') {
        sendJson(res, 400, { ok: false, error: 'invalid_action' });
        return;
      }

      const accepted = rawAction.toLowerCase() === HANDOFF_TOKEN_FAMILY || normalizeHandoffAction(rawAction) !== null;
      if (!accepted) {
        sendJson(res, 400, {
          ok: false,
          error: 'action_not_declared',
          pluginId: HANDOFF_PLUGIN_ID,
          action: rawAction,
        });
        return;
      }

      const issued = tryIssueBoundToken(HANDOFF_PLUGIN_ID, HANDOFF_TOKEN_FAMILY);
      if (!issued) {
        sendJson(res, 429, { ok: false, error: 'token_capacity' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        token: issued.token,
        expiresAt: issued.expiresAt,
        pluginId: HANDOFF_PLUGIN_ID,
        action: rawAction,
        family: HANDOFF_TOKEN_FAMILY,
      });
    },
  });
}
