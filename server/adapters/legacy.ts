/**
 * 老面板（legacy）适配层 —— 给插件 / 路由用的只读工具模块，不是路由。
 *
 * 职责：
 *  - 探活本机老面板端口（TCP connect，500ms 级）后再转发 HTTP；
 *  - 统一超时、统一失败降级形状，任何异常都不抛到调用方；
 *  - 进程内缓存按 path 作 key，TTL 由调用方用 cacheMs 传，默认 0 = 不缓存。
 *
 * 安全边界：
 *  - 只允许出站到本机回环地址（127.0.0.1 / localhost / ::1），其它主机名直接判失败；
 *  - 本文件不引用任何外部域名；老面板地址只能指向回环。
 */
import net from 'node:net';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const DEFAULT_TIMEOUT_MS = 8000;
const PROBE_TIMEOUT_MS = 500;

/**
 * 老面板基础地址。**默认关闭**：留空即直接返回离线形状，绝不发请求到 3110。
 * 仅当显式配置时才允许接本机回环上游：`TARS_LEGACY_BASE` 优先，
 * 其次 `TARS_LEGACY_PORT`（拼成 http://127.0.0.1:<port>）；setLegacyBase() 同理。
 */
let legacyBase: string = (() => {
  const fromBase = process.env.TARS_LEGACY_BASE;
  if (typeof fromBase === 'string' && fromBase.trim() !== '') return fromBase.trim();
  const fromPort = Number(process.env.TARS_LEGACY_PORT);
  if (Number.isInteger(fromPort) && fromPort > 0 && fromPort < 65536) {
    return `http://127.0.0.1:${fromPort}`;
  }
  return '';
})();

export function setLegacyBase(base: string): void {
  legacyBase = base;
}

export function getLegacyBase(): string {
  return legacyBase;
}

export type LegacyOpts = {
  timeoutMs?: number;
  cacheMs?: number;
};

export type LegacyGetResult = Record<string, unknown> | LegacyGetFailure;

export type LegacyGetFailure = {
  ok: false;
  error: 'legacy panel offline' | 'legacy panel timeout' | 'legacy panel bad response';
  items: [];
};

export type LegacyRawResult = {
  ok: boolean;
  status: number;
  contentType: string;
  buffer: Buffer;
};

type CacheEntry = { at: number; value: unknown };
const cache = new Map<string, CacheEntry>();

/** 解析并校验基础地址；非回环主机名返回 null（按坏响应降级，不发起出站）。 */
function resolveBase(): URL | null {
  let u: URL;
  try {
    u = new URL(legacyBase);
  } catch {
    return null;
  }
  if (!LOCAL_HOSTS.has(u.hostname)) return null;
  return u;
}

/** TCP 探活：只验端口在听，不发任何业务数据。 */
function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (up: boolean): void => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      resolve(up);
    };
    const socket = net.connect({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function cacheGet(key: string, ttlMs: number): unknown | undefined {
  if (ttlMs <= 0) return undefined;
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > ttlMs) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function cacheSet(key: string, ttlMs: number, value: unknown): void {
  if (ttlMs <= 0) return;
  cache.set(key, { at: Date.now(), value });
}

function fail(error: LegacyGetFailure['error']): LegacyGetFailure {
  return { ok: false, error, items: [] };
}

function rawFailure(): LegacyRawResult {
  return { ok: false, status: 0, contentType: '', buffer: Buffer.alloc(0) };
}

/**
 * legacyGet —— 取 JSON。
 * 老面板离线 / 超时 / 非 2xx / 非 JSON 一律返回固定失败形状，绝不抛异常。
 */
export async function legacyGet(path: string, opts?: LegacyOpts): Promise<LegacyGetResult> {
  const cacheMs = opts?.cacheMs ?? 0;
  const cached = cacheGet(path, cacheMs);
  if (cached !== undefined) return cached as LegacyGetResult;

  const base = resolveBase();
  if (!base) return fail('legacy panel bad response');

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const port = Number(base.port) || 80;

  const up = await tcpProbe(base.hostname, port, PROBE_TIMEOUT_MS);
  if (!up) return fail('legacy panel offline');

  let res: Response;
  try {
    res = await fetch(base.origin + path, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json' },
    });
  } catch (err) {
    const name = (err as Error | undefined)?.name;
    return fail(name === 'AbortError' ? 'legacy panel timeout' : 'legacy panel offline');
  }

  if (!res.ok) return fail('legacy panel bad response');

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) return fail('legacy panel bad response');

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    return fail('legacy panel bad response');
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return fail('legacy panel bad response');
  }

  const out = data as Record<string, unknown>;
  cacheSet(path, cacheMs, out);
  return out;
}

/**
 * legacyRaw —— 二进制透传（如 see 截图），不解析 body。
 * 失败时返回 ok:false + 空 buffer；绝不抛异常。
 */
export async function legacyRaw(path: string, opts?: LegacyOpts): Promise<LegacyRawResult> {
  const cacheMs = opts?.cacheMs ?? 0;
  const cached = cacheGet(path, cacheMs);
  if (cached !== undefined) return cached as LegacyRawResult;

  const base = resolveBase();
  if (!base) return rawFailure();

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const port = Number(base.port) || 80;

  const up = await tcpProbe(base.hostname, port, PROBE_TIMEOUT_MS);
  if (!up) return rawFailure();

  let res: Response;
  try {
    res = await fetch(base.origin + path, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: '*/*' },
    });
  } catch {
    return rawFailure();
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  const out: LegacyRawResult = {
    ok: res.ok,
    status: res.status ?? 0,
    contentType: res.headers.get('content-type') || '',
    buffer,
  };
  if (out.ok) cacheSet(path, cacheMs, out);
  return out;
}
