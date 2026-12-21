/**
 * anywhere —— 受控 LAN 安卓设备代理与数据层（W37-B）
 *
 * 职责：在 PC 侧监看并控制局域网里的 TARS-ANYWHERE 安卓盒子，四个端口各管一段能力：
 *   :3120 手机桥（TARS-ANYWHERE：健康 / 截图 / 动作）
 *   :3100 通讯桥（TARS-CONNECT 手机同构：握手 / 自由度 / 过程 / 通讯能力）
 *   :3210 移动面板（手机上的 TARS-CONNECT 面板）
 *   :3080 手机 DSH Web（401 也算进程在听）
 *
 * 硬边界（对应任务书 §1）：
 *  - 只出站到**局域网私网地址**（`validateLanTargetHost` 白名单），本模块不接受浏览器给的任意 URL；
 *  - 令牌只在服务端读取并塞进出站请求头，**绝不出现在任何返回体 / 错误文案 / 日志**；
 *  - 只用 Node `http` / `fs`，不引 `child_process`；多端口探活并行且单次 ≤1500ms，
 *    任一端口离线只标 `online:false`，绝不抛 500 拖死整体。
 *
 * 测试注入：所有网络目标、令牌来源、落盘路径都能由 `AnywhereDeps` 覆盖，单测全部打在 os.tmpdir() 夹具上。
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { HOST_PLATFORM } from '../../config.ts';
import { TARS_CONNECT_ROOT } from './paths.ts';

/* ------------------------------------------------------------------ */
/* 常量与类型                                                          */
/* ------------------------------------------------------------------ */

/** 目标配置落盘位置（原子写 + 备份；不含任何令牌）。 */
export const ANYWHERE_TARGET_FILE = path.join(TARS_CONNECT_ROOT, 'runtime', 'anywhere-target.json');
/** 令牌文件（纯服务端）：支持「纯文本 = x-tars-token」或 JSON `{tarsToken,consoleToken}`。 */
export const ANYWHERE_TOKEN_FILE = path.join(TARS_CONNECT_ROOT, 'runtime', 'anywhere-target.token');
/** 通讯桥配置（consoleToken 的既有真源，与 bridge-client 同口径）。 */
export const ANYWHERE_BRIDGE_CONFIG = path.join(TARS_CONNECT_ROOT, 'qq-bridge', 'config.json');

export const ANYWHERE_DEFAULT_PORTS = {
  tarsPort: 3120,
  bridgePort: 3100,
  connectPort: 3210,
  dshPort: 3080,
} as const;

/** 单端口探活上限：任务书要求 ≤1500ms。 */
export const ANYWHERE_PROBE_TIMEOUT_MS = 1500;
/** 受控动作转发上限（动作本身要等设备回执，比探活宽）。 */
export const ANYWHERE_ACT_TIMEOUT_MS = 8000;
/** 老投屏 / ADB 兜底端（monitor-app）默认端口：只监听 127.0.0.1，0 = 禁用兜底。 */
export const ANYWHERE_MONITOR_PORT = 3150;
/** 老投屏兜底取图的最短预算（adb screencap 慢，探活那 1500ms 不够）。 */
const MONITOR_SHOT_TIMEOUT_MS = 4000;
/** 单张截图上限；ctx.send 自身还有 8MB 硬顶。 */
const SHOT_MAX_BYTES = 7 * 1024 * 1024;
/** JSON 上游响应上限，防止异常端点把内存打满。 */
const JSON_MAX_BYTES = 512 * 1024;

export type AnywherePorts = {
  tarsPort: number;
  bridgePort: number;
  connectPort: number;
  dshPort: number;
};

export type AnywhereTarget = AnywherePorts & { host: string };

/** 依赖注入：测试全部指向临时目录与 mock 端口，生产走默认常量。 */
export type AnywhereDeps = {
  targetFile?: string;
  tokenFile?: string;
  bridgeConfigFile?: string;
  env?: Record<string, string | undefined>;
  /** 探活超时（钳在 200–1500ms）。 */
  timeoutMs?: number;
  /** 动作转发超时（钳在 1000–15000ms）。 */
  actTimeoutMs?: number;
  /**
   * 老投屏 / ADB 兜底端（`monitor-app`，只听 127.0.0.1）端口：默认 3150，`0` = 禁用兜底。
   * 单测必须显式给 `0`（或给 mock 端口），否则会误打本机真实 3150 破坏隔离。
   */
  monitorPort?: number;
  now?: () => number;
};

export type HostCheck = { ok: boolean; host: string; error?: string };

export type AnywhereTokens = { tarsToken: string; consoleToken: string };

export type AnywherePortState = {
  key: 'tars' | 'bridge' | 'connect' | 'dsh';
  label: string;
  port: number;
  online: boolean;
  auth: boolean;
  status: number;
  error: string | null;
};

export type AnywhereProcedure = {
  id: string;
  name: string;
  version: string;
  safe: boolean;
};

export type AnywhereCapabilities = {
  qq: boolean;
  wechat: boolean;
  sms: boolean;
  phone: boolean;
  others: string[];
};

export type AnywhereState = {
  ok: true;
  target: AnywhereTarget;
  targetSource: 'file' | 'env' | 'default';
  fetchedAt: string;
  online: boolean;
  summary: { online: number; total: number };
  tokensPresent: { tars: boolean; console: boolean };
  ports: {
    tars: AnywherePortState & { toolCount: number | null; shotAgeMs: number | null };
    bridge: AnywherePortState & { version: string | null };
    connect: AnywherePortState & { version: string | null };
    dsh: AnywherePortState & { listening: boolean };
  };
  bridge: {
    handoffOnline: boolean;
    handoffState: string | null;
    freedomOnline: boolean;
    mode: 'allowlist' | 'full_freedom' | 'unknown';
    brake: boolean | null;
    shizuku: boolean | null;
    proceduresOnline: boolean;
    capabilitiesOnline: boolean;
  };
  procedures: AnywhereProcedure[];
  capabilities: AnywhereCapabilities;
  /** 手机桥 auto-tasks 只读快照（已脱敏；老桥 404 / 离线恒空数组）。 */
  autoTasks: unknown[];
  autoTaskHistory: unknown[];
  /** 手机桥 idle-review 待复核快照；无待复核恒 null。 */
  idleReview: Record<string, unknown> | null;
  warnings: string[];
};

export type AnywhereShotResult = {
  ok: boolean;
  status: number;
  contentType: string;
  buffer: Buffer;
  error?: string;
  /** tars=手机桥 · bridge=通讯桥 · monitor=老投屏/ADB 兜底端。 */
  source?: 'tars' | 'bridge' | 'monitor';
};

export type AnywhereActionName =
  | 'tap'
  | 'swipe'
  | 'text'
  | 'key'
  | 'cancel-run'
  | 'freedom-mode'
  | 'procedure-run'
  | 'set-target'
  | 'auto-task'
  | 'idle-review';

/** 写动作白名单（唯一真源；index.ts 的门 5 也引本数组）。 */
export const ANYWHERE_ACTIONS: readonly AnywhereActionName[] = [
  'tap',
  'swipe',
  'text',
  'key',
  'cancel-run',
  'freedom-mode',
  'procedure-run',
  'set-target',
  'auto-task',
  'idle-review',
];

export type AnywhereActionResult = {
  ok: boolean;
  action: string;
  error?: string;
  detail?: string;
  upstreamStatus?: number;
  target?: AnywhereTarget;
  data?: unknown;
  /** 本次动作由哪条链路完成（缺省 = 手机桥 / 通讯桥；`monitor` = 老投屏 ADB 兜底）。 */
  via?: 'monitor';
};

const SWIPE_DIRECTIONS = ['up', 'down', 'left', 'right'];
const KEY_NAMES = ['back', 'home', 'recents', 'enter'];
const FREEDOM_MODES = ['allowlist', 'full_freedom'];

/* ------------------------------------------------------------------ */
/* 主机白名单（只收私网 / 回环 / .local / 单标签内网名）                 */
/* ------------------------------------------------------------------ */

/**
 * 严格校验目标主机串：只允许私网 IPv4、`localhost`、`.local` 域名或单标签内网名。
 * 任何公网 IP / 公网域名 / 带协议、路径、查询、片段的串 / 带凭据的串一律拒绝。
 */
export function validateLanTargetHost(rawHost: unknown): HostCheck {
  if (typeof rawHost !== 'string') return { ok: false, host: '', error: 'invalid_target_host' };
  const host = rawHost.trim();
  if (host === '') return { ok: false, host: '', error: 'invalid_target_host' };
  if (host.length > 253) return { ok: false, host, error: 'invalid_target_host' };
  // 协议 / 路径 / 凭据 / 端口 / 查询 / 片段 / 空白：一律不是裸主机名。
  if (/[\s/\\@?#:[\]<>"']/.test(host)) return { ok: false, host, error: 'invalid_target_host' };

  // 纯 IPv4：只放行私网与回环段。
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split('.').map((p) => Number(p));
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return { ok: false, host, error: 'invalid_target_host' };
    }
    const [a, b] = parts;
    const isPrivate =
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127);
    return isPrivate ? { ok: true, host } : { ok: false, host, error: 'public_target_host' };
  }

  const lower = host.toLowerCase();
  if (lower === 'localhost') return { ok: true, host: lower };
  // 合法 DNS 标签形状（字母数字开头结尾、中间可含连字符），整体 ≤253。
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(host)) {
    return { ok: false, host, error: 'invalid_target_host' };
  }
  if (lower.endsWith('.local')) return { ok: true, host: lower };
  // 单标签内网名（如 tars-box）放行；带点的其它域名一律视为公网。
  if (!lower.includes('.')) return { ok: true, host: lower };
  return { ok: false, host, error: 'public_target_host' };
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function envOf(deps: AnywhereDeps): Record<string, string | undefined> {
  return deps.env ?? process.env;
}

function nowMs(deps: AnywhereDeps): number {
  return typeof deps.now === 'function' ? deps.now() : Date.now();
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function probeTimeout(deps: AnywhereDeps): number {
  const raw = Number(deps.timeoutMs);
  return Number.isFinite(raw) && raw > 0
    ? clamp(Math.floor(raw), 200, ANYWHERE_PROBE_TIMEOUT_MS)
    : ANYWHERE_PROBE_TIMEOUT_MS;
}

function actTimeout(deps: AnywhereDeps): number {
  const raw = Number(deps.actTimeoutMs);
  return Number.isFinite(raw) && raw > 0 ? clamp(Math.floor(raw), 1000, 15000) : ANYWHERE_ACT_TIMEOUT_MS;
}

/**
 * 兜底端端口：未显式给 = 默认 3150（生产）；显式给 `0` = 禁用；非法值一律按禁用处理
 * （宁可没有兜底，也不去连一个没打算连的端口）。
 */
function monitorPortOf(deps: AnywhereDeps): number {
  if (deps.monitorPort === undefined || deps.monitorPort === null) return ANYWHERE_MONITOR_PORT;
  const n = toInt(deps.monitorPort);
  if (n === null || n < 0 || n > 65535) return 0;
  return n;
}

function readJsonSafe(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '').trim() || 'null');
  } catch {
    return null;
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function toInt(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && Number.isInteger(n) ? n : null;
}

function toBoolOrNull(v: unknown): boolean | null {
  if (v === true || v === false) return v;
  return null;
}

function strOrNull(v: unknown, max = 120): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s === '' ? null : s.slice(0, max);
}

function boundedText(v: unknown, max = 200): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'string' ? v : String(v);
  return s.length > max ? s.slice(0, max) : s;
}

/** 令牌合法性：非空、无控制字符（防响应头注入）、长度上限。 */
function cleanToken(v: unknown): string {
  if (typeof v !== 'string') return '';
  const t = v.trim();
  if (t === '' || t.length > 512) return '';
  if (/[\r\n\0]/.test(t)) return '';
  return t;
}

/* ------------------------------------------------------------------ */
/* 令牌读取（只在服务端；永不返回给前端）                                */
/* ------------------------------------------------------------------ */

/**
 * 读目标设备令牌。优先级：
 *  tars   ← env.TARS_ANDROID_TOKEN → 令牌文件（纯文本或 JSON.tarsToken）
 *  console ← env.TARS_ANDROID_CONSOLE_TOKEN → 令牌文件 JSON.consoleToken → qq-bridge/config.json.consoleToken
 * 任一路径异常一律降级空串（调用方据此跳过对应请求头），绝不抛。
 */
export function readAnywhereTokens(deps: AnywhereDeps = {}): AnywhereTokens {
  const env = envOf(deps);
  let tarsToken = cleanToken(env.TARS_ANDROID_TOKEN);
  let consoleToken = cleanToken(env.TARS_ANDROID_CONSOLE_TOKEN);

  const tokenFile = deps.tokenFile ?? ANYWHERE_TOKEN_FILE;
  let raw = '';
  try {
    raw = fs.readFileSync(tokenFile, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    raw = '';
  }
  if (raw !== '') {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const obj = asRecord(parsed);
    if (obj) {
      if (!tarsToken) tarsToken = cleanToken(obj.tarsToken ?? obj.tars ?? obj.xTarsToken);
      if (!consoleToken) consoleToken = cleanToken(obj.consoleToken ?? obj.console ?? obj.xConsoleToken);
    } else if (!tarsToken) {
      // 纯文本令牌文件：首行即 x-tars-token。
      tarsToken = cleanToken(raw.split(/\r?\n/)[0] ?? '');
    }
  }

  if (!consoleToken) {
    const cfgFile = deps.bridgeConfigFile ?? ANYWHERE_BRIDGE_CONFIG;
    const cfg = asRecord(readJsonSafe(cfgFile));
    consoleToken = cleanToken(cfg?.consoleToken);
  }

  return { tarsToken, consoleToken };
}

function tokenHeader(name: string, token: string): Record<string, string> {
  return token === '' ? {} : { [name]: token };
}

/**
 * 脱敏：把令牌明文从任意文案里抹掉，并顺手抹掉 `x-tars-token: ...` 这类头署名。
 * 所有错误文案 / detail 都必须过这里，保证响应体永不回显令牌。
 */
export function redactAnywhereText(raw: unknown, deps: AnywhereDeps = {}): string {
  let text = boundedText(raw, 300);
  if (text === '') return '';
  const { tarsToken, consoleToken } = readAnywhereTokens(deps);
  for (const secret of [tarsToken, consoleToken]) {
    if (secret !== '') text = text.split(secret).join('***');
  }
  text = text.replace(/(x-tars-token|x-console-token|authorization)\s*[:=]\s*\S+/gi, '$1: ***');
  text = text.replace(/\btoken\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}/gi, 'token: ***');
  return boundedText(text, 300);
}

/** 递归清洗上行业务回执：删密钥类键、抹掉令牌明文、截断超长串。 */
function scrubValue(value: unknown, tokens: AnywhereTokens, depth = 0): unknown {
  if (depth > 6) return null;
  if (typeof value === 'string') {
    let s = value;
    for (const secret of [tokens.tarsToken, tokens.consoleToken]) {
      if (secret !== '') s = s.split(secret).join('***');
    }
    return boundedText(s, 300);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => scrubValue(v, tokens, depth + 1));
  const obj = asRecord(value);
  if (!obj) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/token|secret|passw/i.test(k)) continue;
    out[k] = scrubValue(v, tokens, depth + 1);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 目标配置读写                                                        */
/* ------------------------------------------------------------------ */

function defaultTargetHost(env: Record<string, string | undefined>): string {
  const fromEnv = strOrNull(env.TARS_ANDROID_HOST, 253);
  if (fromEnv) return fromEnv;
  return HOST_PLATFORM === 'android' ? '127.0.0.1' : '192.168.3.81';
}

function pickPort(v: unknown, fallback: number): number {
  const n = toInt(v);
  return n !== null && n > 0 && n < 65536 ? n : fallback;
}

/**
 * 读当前目标：落盘文件 > env.TARS_ANDROID_HOST > 平台默认。
 * 文件里的 host 过白名单；不合法 = 忽略并记 warning（绝不把公网目标带进请求）。
 */
export function readAnywhereTarget(deps: AnywhereDeps = {}): {
  target: AnywhereTarget;
  source: 'file' | 'env' | 'default';
  warnings: string[];
} {
  const env = envOf(deps);
  const warnings: string[] = [];
  const fallbackHost = defaultTargetHost(env);
  const fallbackCheck = validateLanTargetHost(fallbackHost);
  const safeFallbackHost = fallbackCheck.ok ? fallbackCheck.host : '127.0.0.1';
  if (!fallbackCheck.ok) warnings.push('默认目标地址不是合法私网地址，已回退 127.0.0.1');

  const fileTarget = asRecord(readJsonSafe(deps.targetFile ?? ANYWHERE_TARGET_FILE));
  if (fileTarget) {
    const check = validateLanTargetHost(fileTarget.host);
    if (check.ok) {
      return {
        target: {
          host: check.host,
          tarsPort: pickPort(fileTarget.tarsPort, ANYWHERE_DEFAULT_PORTS.tarsPort),
          bridgePort: pickPort(fileTarget.bridgePort, ANYWHERE_DEFAULT_PORTS.bridgePort),
          connectPort: pickPort(fileTarget.connectPort, ANYWHERE_DEFAULT_PORTS.connectPort),
          dshPort: pickPort(fileTarget.dshPort, ANYWHERE_DEFAULT_PORTS.dshPort),
        },
        source: 'file',
        warnings,
      };
    }
    warnings.push('目标配置文件里的地址不合法，已忽略并回退默认值');
  }

  const envHost = strOrNull(env.TARS_ANDROID_HOST, 253);
  const envCheck = envHost ? validateLanTargetHost(envHost) : null;
  const host = envCheck && envCheck.ok ? envCheck.host : safeFallbackHost;
  if (envHost && envCheck && !envCheck.ok) warnings.push('TARS_ANDROID_HOST 不是合法私网地址，已回退默认值');
  return {
    target: {
      host,
      tarsPort: ANYWHERE_DEFAULT_PORTS.tarsPort,
      bridgePort: ANYWHERE_DEFAULT_PORTS.bridgePort,
      connectPort: ANYWHERE_DEFAULT_PORTS.connectPort,
      dshPort: ANYWHERE_DEFAULT_PORTS.dshPort,
    },
    source: envCheck && envCheck.ok ? 'env' : 'default',
    warnings,
  };
}

function stampLocal(d = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 原子落盘：先写同目录 tmp，再 rename；已有文件先备份。 */
function writeJsonAtomic(file: string, value: unknown): { ok: true } | { ok: false; error: string } {
  const dir = path.dirname(file);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(file)) {
      try {
        fs.copyFileSync(file, `${file}.bak-${stampLocal()}`);
      } catch {
        return { ok: false, error: 'backup_failed' };
      }
    }
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    return { ok: true };
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
    return { ok: false, error: 'write_failed' };
  }
}

/* ------------------------------------------------------------------ */
/* 出站 HTTP（只用 http，无 child_process）                             */
/* ------------------------------------------------------------------ */

type HttpReply = {
  ok: boolean;
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  error: string | null;
};

function httpRequest(opts: {
  host: string;
  port: number;
  path: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: Buffer | null;
  timeoutMs: number;
  maxBytes?: number;
}): Promise<HttpReply> {
  const maxBytes = opts.maxBytes ?? JSON_MAX_BYTES;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (reply: HttpReply): void => {
      if (settled) return;
      settled = true;
      resolve(reply);
    };
    const fail = (error: string): void => {
      finish({ ok: false, status: 0, headers: {}, body: Buffer.alloc(0), error });
    };

    let req: http.ClientRequest;
    try {
      req = http.request(
        {
          host: opts.host,
          port: opts.port,
          path: opts.path,
          method: opts.method ?? 'GET',
          headers: opts.headers ?? {},
          timeout: opts.timeoutMs,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              res.destroy();
              fail('response_too_large');
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            finish({
              ok: true,
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
              error: null,
            });
          });
          res.on('error', () => fail('upstream_error'));
        },
      );
    } catch {
      fail('unreachable');
      return;
    }

    req.on('timeout', () => {
      req.destroy();
      fail('timeout');
    });
    req.on('error', () => fail('unreachable'));
    if (opts.body && opts.body.length > 0) req.write(opts.body);
    req.end();
  });
}

function headerText(headers: Record<string, string | string[] | undefined>, name: string): string {
  const v = headers[name];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length > 0) return String(v[0]);
  return '';
}

type JsonProbe = {
  online: boolean;
  auth: boolean;
  status: number;
  error: string | null;
  data: unknown;
};

/** 探一个 JSON 端点：401/403 记 `online:true, auth:true`（进程在听），网络失败只降级不抛。 */
async function probeJson(
  host: string,
  port: number,
  pathName: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<JsonProbe> {
  const reply = await httpRequest({ host, port, path: pathName, headers, timeoutMs });
  if (!reply.ok) {
    return { online: false, auth: false, status: 0, error: reply.error, data: null };
  }
  const auth = reply.status === 401 || reply.status === 403;
  let data: unknown = null;
  if (!auth && reply.body.length > 0) {
    try {
      data = JSON.parse(reply.body.toString('utf8'));
    } catch {
      data = null;
    }
  }
  return { online: true, auth, status: reply.status, error: null, data };
}

/* ------------------------------------------------------------------ */
/* 多端口汇总探活                                                      */
/* ------------------------------------------------------------------ */

function portState(
  key: AnywherePortState['key'],
  label: string,
  port: number,
  probe: JsonProbe,
): AnywherePortState {
  return {
    key,
    label,
    port,
    online: probe.online,
    auth: probe.auth,
    status: probe.status,
    error: probe.online ? null : redactAnywhereText(probe.error ?? 'unreachable'),
  };
}

function normalizeProcedure(raw: unknown, index: number): AnywhereProcedure | null {
  const obj = asRecord(raw);
  if (!obj) {
    const name = strOrNull(raw);
    return name ? { id: `proc-${index + 1}`, name, version: '', safe: true } : null;
  }
  const id = strOrNull(obj.id ?? obj.key ?? obj.name, 64);
  const name = strOrNull(obj.name ?? obj.title ?? obj.id, 80);
  if (!id || !name) return null;
  const version = strOrNull(obj.version ?? obj.ver, 24) ?? '';
  const safe =
    obj.safe === true ||
    obj.readOnly === true ||
    obj.readonly === true ||
    obj.allowOutward === false ||
    obj.outward === false;
  return { id, name, version, safe };
}

function normalizeProcedures(data: unknown): AnywhereProcedure[] {
  const obj = asRecord(data);
  const list = Array.isArray(data) ? data : Array.isArray(obj?.items) ? obj?.items : Array.isArray(obj?.procedures) ? obj?.procedures : [];
  const out: AnywhereProcedure[] = [];
  list.slice(0, 20).forEach((item, i) => {
    const p = normalizeProcedure(item, i);
    if (p) out.push(p);
  });
  return out;
}

function normalizeCapabilities(data: unknown): AnywhereCapabilities {
  const result: AnywhereCapabilities = { qq: false, wechat: false, sms: false, phone: false, others: [] };
  const obj = asRecord(data);
  const source = obj ?? {};
  const list = Array.isArray(data)
    ? data
    : Array.isArray(obj?.capabilities)
      ? (obj?.capabilities as unknown[])
      : Array.isArray(obj?.items)
        ? (obj?.items as unknown[])
        : [];
  if (list.length > 0) {
    for (const item of list) {
      const name = typeof item === 'string' ? item : strOrNull(asRecord(item)?.id ?? asRecord(item)?.name, 24);
      if (!name) continue;
      const key = name.toLowerCase();
      if (key === 'qq' || key === 'wechat' || key === 'sms' || key === 'phone') result[key] = true;
      else result.others.push(key);
    }
    return result;
  }
  for (const key of ['qq', 'wechat', 'sms', 'phone'] as const) {
    result[key] = source[key] === true;
  }
  return result;
}

function normalizeMode(data: unknown): 'allowlist' | 'full_freedom' | 'unknown' {
  const obj = asRecord(data);
  const raw = strOrNull(obj?.mode ?? obj?.policyMode ?? obj?.policy, 32);
  if (!raw) return 'unknown';
  const v = raw.toLowerCase();
  if (v === 'allowlist' || v === 'allow-list' || v === 'whitelist') return 'allowlist';
  if (v === 'full_freedom' || v === 'full-freedom' || v === 'freedom') return 'full_freedom';
  return 'unknown';
}

function normalizeStateField(data: unknown): string | null {
  const obj = asRecord(data);
  return strOrNull(obj?.state ?? obj?.phase ?? obj?.status, 32);
}

/** auto-task / idle-review 子操作白名单。 */
const AUTO_TASK_OPS = ['add', 'cancel', 'run_due', 'clear_done'];
const IDLE_REVIEW_OPS = ['scan', 'mark_reviewed'];

/** 从上游回包取列表：数组本身或对象里的候选键；只留前 20 条并逐层脱敏。 */
function pickList(data: unknown, keys: readonly string[], tokens: AnywhereTokens): unknown[] {
  let list: unknown[] = [];
  if (Array.isArray(data)) {
    list = data;
  } else {
    const obj = asRecord(data);
    for (const k of keys) {
      if (Array.isArray(obj?.[k])) {
        list = obj[k] as unknown[];
        break;
      }
    }
  }
  return list.slice(0, 20).map((v) => scrubValue(v, tokens));
}

/** idle-review 回包归一：取 review 对象（或整体回包），没有就回 null，绝不报错。 */
function pickIdleReview(data: unknown, tokens: AnywhereTokens): Record<string, unknown> | null {
  const obj = asRecord(data);
  const review = asRecord(obj?.review ?? obj?.idleReview ?? (obj?.id ? obj : null));
  if (!review) return null;
  const scrubbed = scrubValue(review, tokens);
  return asRecord(scrubbed);
}

/**
 * 四端口并行汇总探活（单端口 ≤1500ms）。任一端口离线只标 `online:false`，
 * 绝不抛异常 / 绝不 500；返回体里没有任何令牌字段。
 */
export async function getAnywhereState(deps: AnywhereDeps = {}): Promise<AnywhereState> {
  const { target, source, warnings } = readAnywhereTarget(deps);
  const tokens = readAnywhereTokens(deps);
  const tarsHeaders = tokenHeader('x-tars-token', tokens.tarsToken);
  const consoleHeaders = tokenHeader('x-console-token', tokens.consoleToken);
  const timeoutMs = probeTimeout(deps);

  const [
    tarsHealth,
    bridgeHealth,
    handoff,
    freedom,
    procedures,
    capabilities,
    connectHealth,
    dshHealth,
    autoTasksProbe,
    idleReviewProbe,
  ] = await Promise.all([
    probeJson(target.host, target.tarsPort, '/api/health', tarsHeaders, timeoutMs),
    probeJson(target.host, target.bridgePort, '/api/health', consoleHeaders, timeoutMs),
    probeJson(target.host, target.bridgePort, '/api/handoff/status', consoleHeaders, timeoutMs),
    probeJson(target.host, target.bridgePort, '/api/phone/freedom/status', consoleHeaders, timeoutMs),
    probeJson(target.host, target.bridgePort, '/api/phone/procedures', consoleHeaders, timeoutMs),
    probeJson(target.host, target.bridgePort, '/api/comm/capabilities', consoleHeaders, timeoutMs),
    probeJson(target.host, target.connectPort, '/api/health', {}, timeoutMs),
    probeJson(target.host, target.dshPort, '/api/health', {}, timeoutMs),
    probeJson(target.host, target.bridgePort, '/api/phone/auto-tasks', consoleHeaders, timeoutMs),
    probeJson(target.host, target.bridgePort, '/api/phone/idle-review', consoleHeaders, timeoutMs),
  ]);

  const tarsData = asRecord(tarsHealth.data);
  const tools = Array.isArray(tarsData?.tools) ? (tarsData?.tools as unknown[]) : null;
  const toolCount = tools ? tools.length : toInt(tarsData?.toolCount);
  const shotAgeMs = toInt(tarsData?.shotAgeMs ?? asRecord(tarsData?.shot)?.ageMs);

  const bridgeData = asRecord(bridgeHealth.data);
  const connectData = asRecord(connectHealth.data);
  const freedomData = asRecord(freedom.data);
  const handoffData = asRecord(handoff.data);

  const ports: AnywhereState['ports'] = {
    tars: { ...portState('tars', '手机桥', target.tarsPort, tarsHealth), toolCount, shotAgeMs },
    bridge: { ...portState('bridge', '通讯桥', target.bridgePort, bridgeHealth), version: strOrNull(bridgeData?.version, 24) },
    connect: {
      ...portState('connect', '移动面板', target.connectPort, connectHealth),
      version: strOrNull(connectData?.version, 24),
    },
    dsh: { ...portState('dsh', 'DSH', target.dshPort, dshHealth), listening: dshHealth.online },
  };

  const onlineCount = [ports.tars, ports.bridge, ports.connect, ports.dsh].filter((p) => p.online).length;

  return {
    ok: true,
    target,
    targetSource: source,
    fetchedAt: new Date(nowMs(deps)).toISOString(),
    online: onlineCount > 0,
    summary: { online: onlineCount, total: 4 },
    tokensPresent: { tars: tokens.tarsToken !== '', console: tokens.consoleToken !== '' },
    ports,
    bridge: {
      handoffOnline: handoff.online,
      handoffState: normalizeStateField(handoffData),
      freedomOnline: freedom.online,
      mode: normalizeMode(freedomData),
      brake: toBoolOrNull(freedomData?.brake ?? freedomData?.stopped ?? freedomData?.cancelled ?? freedomData?.emergencyStop),
      shizuku: toBoolOrNull(freedomData?.shizuku ?? freedomData?.shizukuAvailable),
      proceduresOnline: procedures.online,
      capabilitiesOnline: capabilities.online,
    },
    procedures: normalizeProcedures(procedures.data),
    capabilities: normalizeCapabilities(capabilities.data),
    autoTasks: pickList(autoTasksProbe.data, ['autoTasks', 'tasks', 'items'], tokens),
    autoTaskHistory: pickList(autoTasksProbe.data, ['autoTaskHistory', 'history', 'done'], tokens),
    idleReview: pickIdleReview(idleReviewProbe.data, tokens),
    warnings: warnings.map((w) => redactAnywhereText(w, deps)),
  };
}

/* ------------------------------------------------------------------ */
/* 实时画面                                                            */
/* ------------------------------------------------------------------ */

function looksLikeJpeg(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function looksLikePng(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function imageContentType(headers: Record<string, string | string[] | undefined>, buf: Buffer): string {
  const ct = headerText(headers, 'content-type').toLowerCase().trim();
  if (ct.startsWith('image/')) return ct.split(';')[0];
  if (looksLikeJpeg(buf)) return 'image/jpeg';
  if (looksLikePng(buf)) return 'image/png';
  return '';
}

/**
 * 老投屏 / ADB 兜底取图：`http://127.0.0.1:${monitorPort}/api/shot`。
 * 该端由 `monitor-app/server.mjs` 提供（先试 :3101..:3103 老投屏帧，再退回 adb screencap）。
 * 只打回环地址，端口来自 deps（单测注入 mock 或 `0` 禁用），不接受任何外部 URL。
 */
async function fetchMonitorShot(deps: AnywhereDeps): Promise<AnywhereShotResult | null> {
  const port = monitorPortOf(deps);
  if (port <= 0) return null;
  const reply = await httpRequest({
    host: '127.0.0.1',
    port,
    path: '/api/shot',
    timeoutMs: Math.max(probeTimeout(deps), MONITOR_SHOT_TIMEOUT_MS),
    maxBytes: SHOT_MAX_BYTES,
  });
  if (!reply.ok || reply.status !== 200 || reply.body.length === 0) return null;
  const contentType = imageContentType(reply.headers, reply.body);
  if (contentType === '') return null;
  return { ok: true, status: 200, contentType, buffer: reply.body, source: 'monitor' };
}

/**
 * 取实时画面：先 `:3120/shot.jpg`（带 x-tars-token），失败兜底 `:3100/api/see/shot?source=local`
 * （带 x-console-token）；两路都没图且兜底端未禁用时，再走 `127.0.0.1:monitorPort/api/shot`
 * （老投屏帧 / adb 截图）。返回 `{ok, contentType, buffer}` 或固定离线错误码，不抛。
 */
export async function fetchAnywhereShot(deps: AnywhereDeps = {}): Promise<AnywhereShotResult> {
  const { target } = readAnywhereTarget(deps);
  const tokens = readAnywhereTokens(deps);
  const timeoutMs = probeTimeout(deps);

  const fromTars = await httpRequest({
    host: target.host,
    port: target.tarsPort,
    path: '/shot.jpg',
    headers: tokenHeader('x-tars-token', tokens.tarsToken),
    timeoutMs,
    maxBytes: SHOT_MAX_BYTES,
  });
  if (fromTars.ok && fromTars.status === 200) {
    const contentType = imageContentType(fromTars.headers, fromTars.body);
    if (contentType !== '' && fromTars.body.length > 0) {
      return { ok: true, status: 200, contentType, buffer: fromTars.body, source: 'tars' };
    }
  }

  const fromBridge = await httpRequest({
    host: target.host,
    port: target.bridgePort,
    path: '/api/see/shot?source=local',
    headers: tokenHeader('x-console-token', tokens.consoleToken),
    timeoutMs,
    maxBytes: SHOT_MAX_BYTES,
  });
  if (fromBridge.ok && fromBridge.status === 200) {
    const contentType = imageContentType(fromBridge.headers, fromBridge.body);
    if (contentType !== '' && fromBridge.body.length > 0) {
      return { ok: true, status: 200, contentType, buffer: fromBridge.body, source: 'bridge' };
    }
  }

  const fromMonitor = await fetchMonitorShot(deps);
  if (fromMonitor) return fromMonitor;

  return {
    ok: false,
    status: fromTars.ok ? fromTars.status : 0,
    contentType: '',
    buffer: Buffer.alloc(0),
    error: 'shot_unavailable',
  };
}

/* ------------------------------------------------------------------ */
/* 受控动作分发                                                        */
/* ------------------------------------------------------------------ */

function bad(action: string, error: string): AnywhereActionResult {
  return { ok: false, action, error };
}

/** 转发到目标设备并归一化回执；错误文案过脱敏，回执过递归清洗。 */
async function forwardAction(
  deps: AnywhereDeps,
  target: AnywhereTarget,
  action: string,
  port: number,
  pathName: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  tokens: AnywhereTokens,
): Promise<AnywhereActionResult> {
  const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const reply = await httpRequest({
    host: target.host,
    port,
    path: pathName,
    method: 'POST',
    headers: {
      ...headers,
      'content-type': 'application/json',
      'content-length': String(bodyBuf.length),
    },
    body: bodyBuf,
    timeoutMs: actTimeout(deps),
    maxBytes: JSON_MAX_BYTES,
  });

  if (!reply.ok) {
    const code = reply.error === 'timeout' ? 'upstream_timeout' : 'upstream_unreachable';
    return { ok: false, action, error: code };
  }

  let data: unknown = null;
  if (reply.body.length > 0) {
    try {
      data = JSON.parse(reply.body.toString('utf8'));
    } catch {
      data = null;
    }
  }
  const dataObj = asRecord(data);
  const upstreamOk = reply.status >= 200 && reply.status < 300 && (!dataObj || dataObj.ok !== false);
  if (upstreamOk) {
    return { ok: true, action, upstreamStatus: reply.status, data: scrubValue(data, tokens) };
  }
  return {
    ok: false,
    action,
    upstreamStatus: reply.status,
    error: 'upstream_error',
    detail: redactAnywhereText(dataObj?.error ?? dataObj?.detail ?? '', deps),
  };
}

/** 把手机桥口径的动作体换成兜底端 `/api/act` 的口径；换不出来（如按 index 点）返回 null。 */
function toMonitorActPayload(action: string, payload: Record<string, unknown>): Record<string, unknown> | null {
  if (action === 'tap') {
    const x = toInt(payload.x);
    const y = toInt(payload.y);
    if (x === null || y === null) return null;
    return { action: 'tap', x, y };
  }
  if (action === 'swipe') {
    if (typeof payload.direction === 'string' && payload.direction !== '') {
      return { action: 'swipe', direction: payload.direction, ms: payload.ms };
    }
    const x = toInt(payload.x);
    const y = toInt(payload.y);
    const x2 = toInt(payload.x2);
    const y2 = toInt(payload.y2);
    if (x === null || y === null || x2 === null || y2 === null) return null;
    return { action: 'swipe', x1: x, y1: y, x2, y2, ms: payload.ms };
  }
  if (action === 'key') {
    const key = typeof payload.key === 'string' ? payload.key : '';
    if (key === '') return null;
    return { action: 'key', key };
  }
  if (action === 'text') {
    const text = typeof payload.text === 'string' ? payload.text : '';
    if (text === '') return null;
    const out: Record<string, unknown> = { action: 'text', text };
    if (payload.submit === true) out.submit = true;
    return out;
  }
  return null;
}

/** 只有「手机桥根本不通」或「桥上没有这个动作端点」才值得换兜底端；参数错不该换。 */
function shouldFallbackToMonitor(result: AnywhereActionResult): boolean {
  if (result.ok) return false;
  if (result.error === 'upstream_unreachable') return true;
  if (result.error === 'upstream_error') return result.upstreamStatus === 401 || result.upstreamStatus === 404;
  return false;
}

/**
 * 兜底转发到 `127.0.0.1:monitorPort/api/act`（老投屏 ADB 通道）。
 * 返回 null 表示「这条兜底路不值得采信」（端口禁用、动作不可映射、兜底端也不通），
 * 调用方据此保留原始失败结果，绝不把兜底失败伪装成成功。
 */
async function forwardToMonitor(
  deps: AnywhereDeps,
  action: string,
  payload: Record<string, unknown>,
  tokens: AnywhereTokens,
): Promise<AnywhereActionResult | null> {
  const port = monitorPortOf(deps);
  if (port <= 0) return null;
  const monitorPayload = toMonitorActPayload(action, payload);
  if (!monitorPayload) return null;

  const bodyBuf = Buffer.from(JSON.stringify(monitorPayload), 'utf8');
  const reply = await httpRequest({
    host: '127.0.0.1',
    port,
    path: '/api/act',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(bodyBuf.length) },
    body: bodyBuf,
    timeoutMs: actTimeout(deps),
    maxBytes: JSON_MAX_BYTES,
  });
  if (!reply.ok) return null;

  let data: unknown = null;
  if (reply.body.length > 0) {
    try {
      data = JSON.parse(reply.body.toString('utf8'));
    } catch {
      data = null;
    }
  }
  const dataObj = asRecord(data);
  if (reply.status >= 200 && reply.status < 300 && (!dataObj || dataObj.ok !== false)) {
    return { ok: true, action, upstreamStatus: reply.status, data: scrubValue(data, tokens), via: 'monitor' };
  }
  // 兜底端明确拒绝（400 参数 / 409 adb 未就绪）：把它的中文原因带出去，比谎报「不可达」有用。
  if (reply.status === 400 || reply.status === 409) {
    return {
      ok: false,
      action,
      upstreamStatus: reply.status,
      error: 'upstream_error',
      detail: redactAnywhereText(dataObj?.error ?? dataObj?.detail ?? '', deps),
    };
  }
  return null;
}

/** 先走手机桥；只在「不可达 / 端点不存在」时才换老投屏兜底。 */
async function forwardOrMonitor(
  deps: AnywhereDeps,
  target: AnywhereTarget,
  action: string,
  port: number,
  pathName: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  tokens: AnywhereTokens,
): Promise<AnywhereActionResult> {
  const first = await forwardAction(deps, target, action, port, pathName, headers, payload, tokens);
  if (first.ok || !shouldFallbackToMonitor(first)) return first;
  const viaMonitor = await forwardToMonitor(deps, action, payload, tokens);
  return viaMonitor ?? first;
}

/**
 * 白名单动作分发。`set-target` 是本地落盘（过主机白名单），其余转发目标设备。
 * 入参不合法返回 `{ok:false, error:'bad_params'|…}`，不抛异常。
 */
export async function executeAnywhereAction(
  body: unknown,
  deps: AnywhereDeps = {},
): Promise<AnywhereActionResult> {
  const input = asRecord(body) ?? {};
  const action = String(input.action ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');

  if (!(ANYWHERE_ACTIONS as readonly string[]).includes(action)) {
    return bad(action || 'unknown', 'action_not_allowed');
  }

  const { target } = readAnywhereTarget(deps);
  const tokens = readAnywhereTokens(deps);
  const tarsHeaders = tokenHeader('x-tars-token', tokens.tarsToken);
  const consoleHeaders = tokenHeader('x-console-token', tokens.consoleToken);

  if (action === 'tap') {
    const index = toInt(input.index);
    const x = toInt(input.x);
    const y = toInt(input.y);
    let payload: Record<string, unknown>;
    if (index !== null && index >= 0) {
      payload = { action: 'tap', index };
    } else if (x !== null && y !== null && x >= 0 && y >= 0) {
      payload = { action: 'tap', x, y };
    } else {
      return bad(action, 'tap_requires_xy_or_index');
    }
    return forwardOrMonitor(deps, target, action, target.tarsPort, '/api/act', tarsHeaders, payload, tokens);
  }

  if (action === 'swipe') {
    const rawMs = toInt(input.ms);
    const ms = rawMs !== null ? clamp(rawMs, 50, 5000) : 300;
    const direction = String(input.direction ?? '')
      .trim()
      .toLowerCase();
    let payload: Record<string, unknown>;
    if (direction !== '') {
      if (!SWIPE_DIRECTIONS.includes(direction)) return bad(action, 'bad_direction');
      payload = { action: 'swipe', direction, ms };
    } else {
      const x = toInt(input.x);
      const y = toInt(input.y);
      const x2 = toInt(input.x2);
      const y2 = toInt(input.y2);
      if (x === null || y === null || x2 === null || y2 === null || x < 0 || y < 0 || x2 < 0 || y2 < 0) {
        return bad(action, 'swipe_requires_coords_or_direction');
      }
      payload = { action: 'swipe', x, y, x2, y2, ms };
    }
    return forwardOrMonitor(deps, target, action, target.tarsPort, '/api/act', tarsHeaders, payload, tokens);
  }

  if (action === 'text') {
    const text = typeof input.text === 'string' ? input.text : '';
    if (text.trim() === '' || text.length > 2000 || /\0/.test(text)) return bad(action, 'bad_text');
    const payload: Record<string, unknown> = { action: 'text', text };
    if (input.submit === true) payload.submit = true;
    return forwardOrMonitor(deps, target, action, target.tarsPort, '/api/act', tarsHeaders, payload, tokens);
  }

  if (action === 'key') {
    const key = String(input.key ?? '')
      .trim()
      .toLowerCase();
    if (!KEY_NAMES.includes(key)) return bad(action, 'bad_key');
    return forwardOrMonitor(deps, target, action, target.tarsPort, '/api/act', tarsHeaders, { action: 'key', key }, tokens);
  }

  if (action === 'cancel-run') {
    const payload = { clear: input.clear === true };
    return forwardAction(deps, target, action, target.bridgePort, '/api/phone/cancel-run', consoleHeaders, payload, tokens);
  }

  if (action === 'freedom-mode') {
    const mode = String(input.mode ?? '')
      .trim()
      .toLowerCase();
    if (!FREEDOM_MODES.includes(mode)) return bad(action, 'bad_mode');
    return forwardAction(
      deps,
      target,
      action,
      target.bridgePort,
      '/api/phone/freedom/mode',
      consoleHeaders,
      { mode },
      tokens,
    );
  }

  if (action === 'procedure-run') {
    const id = String(input.id ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return bad(action, 'bad_procedure_id');
    // 默认只读 / 安全运行；只有显式 allowOutward:true 才带上行权限。
    const allowOutward = input.allowOutward === true;
    return forwardAction(
      deps,
      target,
      action,
      target.bridgePort,
      '/api/phone/procedure-run',
      consoleHeaders,
      { id, allowOutward },
      tokens,
    );
  }

  if (action === 'auto-task') {
    const op = String(input.op ?? '')
      .trim()
      .toLowerCase();
    if (!AUTO_TASK_OPS.includes(op)) return bad(action, 'bad_op');
    const payload: Record<string, unknown> = { op };
    if (op === 'add') {
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      if (title === '' || title.length > 120 || /[\0\r\n]/.test(title)) return bad(action, 'bad_auto_task');
      payload.title = title;
      const at = strOrNull(input.at, 40);
      if (at) payload.at = at;
      const note = strOrNull(input.note, 200);
      if (note) payload.note = note;
    } else if (op === 'cancel') {
      const id = String(input.id ?? '').trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return bad(action, 'bad_auto_task');
      payload.id = id;
    }
    return forwardAction(deps, target, action, target.bridgePort, '/api/phone/auto-tasks', consoleHeaders, payload, tokens);
  }

  if (action === 'idle-review') {
    const op = String(input.op ?? '')
      .trim()
      .toLowerCase();
    if (!IDLE_REVIEW_OPS.includes(op)) return bad(action, 'bad_op');
    const payload: Record<string, unknown> = { op };
    if (op === 'mark_reviewed') {
      const id = String(input.id ?? '').trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return bad(action, 'bad_idle_review');
      payload.id = id;
    }
    if (input.force === true) payload.force = true;
    return forwardAction(deps, target, action, target.bridgePort, '/api/phone/idle-review', consoleHeaders, payload, tokens);
  }

  // set-target：严格过主机白名单后原子落盘，绝不写令牌。
  const check = validateLanTargetHost(input.host);
  if (!check.ok) return bad(action, check.error ?? 'invalid_target_host');

  const next: AnywhereTarget = {
    host: check.host,
    tarsPort: target.tarsPort,
    bridgePort: target.bridgePort,
    connectPort: target.connectPort,
    dshPort: target.dshPort,
  };
  const portFields = ['tarsPort', 'bridgePort', 'connectPort', 'dshPort'] as const;
  for (const field of portFields) {
    if (input[field] === undefined || input[field] === null) continue;
    const n = toInt(input[field]);
    if (n === null || n <= 0 || n >= 65536) return bad(action, 'bad_port');
    next[field] = n;
  }

  const saved = writeJsonAtomic(deps.targetFile ?? ANYWHERE_TARGET_FILE, next);
  if (!saved.ok) return bad(action, saved.error);
  return { ok: true, action, target: next };
}
