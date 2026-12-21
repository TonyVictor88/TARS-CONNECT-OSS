/**
 * TARS-CONNECT(rewrite) · 探测引擎
 *
 * 约束（SPEC §3.2）：
 *  - TCP 用 node:net，HTTP 用 node:http（不要用 fetch：fetch 对 4xx 会 throw）
 *  - TCP connect 超时 800ms，HTTP 超时 1500ms
 *  - 判定三档 ok / degraded / down
 */
import net from 'node:net';
import http from 'node:http';
import type { HostPlatform, ServiceTarget } from './config.ts';
import { HOST_PLATFORM, TARGETS, TCP_TIMEOUT_MS, HTTP_TIMEOUT_MS } from './config.ts';

export type ProbeState = 'ok' | 'auth' | 'degraded' | 'down';

export type ProbeResult = {
  state: ProbeState;
  detail: string;
  latencyMs: number | null;
  httpStatus: number | null;
};

export type TcpProbe = {
  up: boolean;
  latencyMs: number | null;
  reason?: string;
};

export type HttpProbe = {
  up: boolean;
  status: number | null;
  latencyMs: number | null;
  reason?: string;
};

/** TCP 不通时的人话原因 */
function describeTcpError(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  const code = e && e.code;
  if (code === 'ECONNREFUSED') return '连接被拒';
  if (code === 'ETIMEDOUT') return '超时';
  if (code === 'EHOSTUNREACH') return '主机不可达';
  if (code === 'ENETUNREACH') return '网络不可达';
  if (code === 'EAI_AGAIN') return '域名解析失败';
  if (code === 'ECONNRESET') return '连接被重置';
  if (e && e.message) return e.message;
  return '连接失败';
}

/**
 * TCP 探测：只验证能不能连上，不发任何数据。
 */
export function probeTcp(host: string, port: number, timeoutMs: number = TCP_TIMEOUT_MS): Promise<TcpProbe> {
  return new Promise<TcpProbe>((resolve) => {
    const started = Date.now();
    let settled = false;

    const finish = (r: TcpProbe): void => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      resolve(r);
    };

    const socket = net.connect({ host, port });
    socket.setTimeout(timeoutMs);

    socket.once('connect', () => {
      finish({ up: true, latencyMs: Date.now() - started });
    });
    socket.once('timeout', () => {
      finish({ up: false, latencyMs: null, reason: '超时' });
    });
    socket.once('error', (err) => {
      finish({ up: false, latencyMs: null, reason: describeTcpError(err) });
    });
  });
}

/**
 * HTTP 探测：只关心状态码，不抛错。
 * 4xx/5xx 都算「有 HTTP 响应」，由调用方判定 ok / degraded。
 */
export function probeHttp(
  host: string,
  port: number,
  path: string,
  timeoutMs: number = HTTP_TIMEOUT_MS,
): Promise<HttpProbe> {
  return new Promise<HttpProbe>((resolve) => {
    const started = Date.now();
    let settled = false;

    const finish = (r: HttpProbe): void => {
      if (settled) return;
      settled = true;
      try {
        req.destroy();
      } catch {
        /* ignore */
      }
      resolve(r);
    };

    const req = http.request(
      {
        host,
        port,
        path,
        method: 'GET',
        agent: false,
        headers: {
          Accept: '*/*',
          Connection: 'close',
          'User-Agent': 'tars-connect-rewrite/0.1.0',
        },
      },
      (res) => {
        const status = res.statusCode ?? null;
        // 排空响应体，避免 socket 悬挂
        res.resume();
        res.once('end', () => {
          finish({ up: true, status, latencyMs: Date.now() - started });
        });
        res.once('error', () => {
          finish({ up: true, status, latencyMs: Date.now() - started });
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      finish({ up: false, status: null, latencyMs: null, reason: '超时' });
    });
    req.once('error', (err) => {
      finish({ up: false, status: null, latencyMs: null, reason: describeTcpError(err) });
    });
    req.end();
  });
}

export type ProbeTimeouts = { tcpMs: number; httpMs: number };

/**
 * 统一判定（四档：ok / auth / degraded / down）：
 *   TCP 不通                              → down
 *   TCP 通 + HTTP 2xx                     → ok
 *   TCP 通 + HTTP 401/403                 → auth（需凭据；不计入 degraded/broken 计数）
 *     · 目标标 authAsOk（OneBot 本来就要令牌）→ ok，detail 注明「需令牌（正常）」
 *   TCP 通 + HTTP 其它 4xx/5xx / 超时     → degraded
 *   仅 TCP 的服务，TCP 通                  → ok
 *
 * `timeouts` 可选，缺省沿用 Windows 既有 800/1500ms 口径（向后兼容）；
 * Android/远端 LAN 探测可传更短超时，保持非阻塞。
 */
export async function probeService(
  t: ServiceTarget,
  port: number,
  timeouts: Partial<ProbeTimeouts> = {},
): Promise<ProbeResult> {
  const tcp = await probeTcp(t.host, port, timeouts.tcpMs ?? TCP_TIMEOUT_MS);

  if (!tcp.up) {
    return {
      state: 'down',
      detail: tcp.reason || '连接失败',
      latencyMs: null,
      httpStatus: null,
    };
  }

  if (t.mode === 'tcp') {
    return {
      state: 'ok',
      detail: '端口在听',
      latencyMs: tcp.latencyMs,
      httpStatus: null,
    };
  }

  const httpRes = await probeHttp(t.host, port, t.httpPath || '/', timeouts.httpMs ?? HTTP_TIMEOUT_MS);

  if (!httpRes.up) {
    // TCP 通但 HTTP 没响应（超时/连接在握手后挂掉）——算降级，不是 down
    return {
      state: 'degraded',
      detail: `TCP 通 · HTTP ${httpRes.reason || '无响应'}`,
      latencyMs: tcp.latencyMs,
      httpStatus: null,
    };
  }

  const status = httpRes.status ?? 0;
  const latency = httpRes.latencyMs ?? tcp.latencyMs;

  if (status >= 200 && status < 300) {
    return {
      state: 'ok',
      detail: `HTTP ${status} · ${latency}ms`,
      latencyMs: latency,
      httpStatus: status,
    };
  }

  if (status === 401 || status === 403) {
    if (t.authAsOk === true) {
      return {
        state: 'ok',
        detail: `HTTP ${status} · 需令牌（正常）`,
        latencyMs: latency,
        httpStatus: status,
      };
    }
    return {
      state: 'auth',
      detail: `HTTP ${status} · 需凭据`,
      latencyMs: latency,
      httpStatus: status,
    };
  }

  return {
    state: 'degraded',
    detail: `TCP 通 · HTTP ${status}`,
    latencyMs: latency,
    httpStatus: status,
  };
}

/* ------------------------------------------------------------------ */
/* 双端平台感知探测计划（P1-B）                                          */
/* ------------------------------------------------------------------ */

/**
 * Android/PRoot 专用目标（dsh-app-phone 能力桥 `:3120`）。
 * 手机 DSH Web `:3080` 由 `buildPlatformTargets('android')` 把既有 `dsh-web`
 * 从 Windows 动态端口改写为固定 3080，不重复起一条同端口探测。
 */
export const ANDROID_PLATFORM_TARGETS: readonly ServiceTarget[] = [
  {
    id: 'dsh-app-phone',
    label: '手机能力桥',
    host: '127.0.0.1',
    port: 3120,
    mode: 'http',
    httpPath: '/api/health',
    authAsOk: true,
    note: 'dsh-app-phone 手机端能力桥；默认 127.0.0.1:3120',
  },
];

/**
 * 纯桌面进程/局域网盒子目标：Android 端标记 `applicable=false`（skipped），
 * 不把「Windows 桌面进程缺失」误判成 degraded/down。
 */
export const PC_ONLY_TARGET_IDS: readonly string[] = ['snowluma', 'snowluma-ws', 'lmc', 'tts', 'box'];

/** 远端 LAN 重负载端口探测短超时（非阻塞；区别于本机回环的既有 800/1500ms）。 */
export const LAN_PROBE_SHORT_TIMEOUT_MS = 500;

export type PlatformProbeTarget = ServiceTarget & {
  /** 当前平台是否应探测；false = 该平台不存在此服务，结果记 skipped 而不是 down。 */
  applicable: boolean;
  /** 不适用原因（如 `pc_only`）；applicable=true 时为 null。 */
  skipReason: string | null;
  /** true = 远端 LAN 探测走短超时。 */
  shortTimeout: boolean;
};

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/**
 * 构造平台探测计划（纯函数、可注入，便于单测）。
 *  - `pc`：与既有 TARGETS 完全一致（8 项，顺序不变），全部 applicable；
 *  - `android`：`dsh-web` 优先落到 `:3080` 手机 Web，追加 `dsh-app-phone`（`:3120`），
 *    PC 专用目标标 skipped；远端 LAN 目标标 shortTimeout。
 */
export function buildPlatformTargets(
  platform: HostPlatform = HOST_PLATFORM,
  base: readonly ServiceTarget[] = TARGETS,
): PlatformProbeTarget[] {
  const out: PlatformProbeTarget[] = [];
  for (const t of base) {
    let target: ServiceTarget = t;
    if (platform === 'android' && t.id === 'dsh-web' && t.port === 'dynamic') {
      // 手机 PRoot 里没有 Windows 桌面 DSH；手机 Web 固定 3080。
      target = {
        ...t,
        port: 3080,
        note: 'Android/PRoot 手机 DSH Web（:3080）；不再按 Windows 桌面动态端口判定',
      };
    }
    const pcOnly = platform === 'android' && PC_ONLY_TARGET_IDS.includes(t.id);
    out.push({
      ...target,
      applicable: !pcOnly,
      skipReason: pcOnly ? 'pc_only' : null,
      shortTimeout: !isLoopbackHost(target.host),
    });
  }

  if (platform === 'android') {
    for (const extra of ANDROID_PLATFORM_TARGETS) {
      if (out.some((t) => t.id === extra.id)) continue;
      out.push({ ...extra, applicable: true, skipReason: null, shortTimeout: !isLoopbackHost(extra.host) });
    }
  }
  return out;
}

export type PlatformProbeService = {
  id: string;
  label: string;
  host: string;
  port: number;
  state: ProbeState | 'skipped';
  detail: string;
  latencyMs: number | null;
  httpStatus: number | null;
  applicable: boolean;
  skipReason: string | null;
};

export type PlatformProbePayload = {
  platform: HostPlatform;
  summary: { ok: number; auth: number; degraded: number; down: number; skipped: number; total: number };
  services: PlatformProbeService[];
};

/**
 * 按平台并发探测；不适用的目标返回 `state:'skipped'`，绝不误记 down。
 * 单个目标失败只影响自身；本函数不抛错。
 */
export async function probePlatformTargets(platform: HostPlatform = HOST_PLATFORM): Promise<PlatformProbePayload> {
  const targets = buildPlatformTargets(platform);
  const services: PlatformProbeService[] = [];

  await Promise.all(
    targets.map(async (t) => {
      const port = typeof t.port === 'number' ? t.port : 0;
      if (!t.applicable) {
        services.push({
          id: t.id,
          label: t.label,
          host: t.host,
          port,
          state: 'skipped',
          detail: '当前平台不适用（纯桌面服务）',
          latencyMs: null,
          httpStatus: null,
          applicable: false,
          skipReason: t.skipReason,
        });
        return;
      }
      try {
        const shortMs = t.shortTimeout ? LAN_PROBE_SHORT_TIMEOUT_MS : undefined;
        const r = await probeService(
          t,
          port,
          shortMs === undefined ? {} : { tcpMs: shortMs, httpMs: shortMs },
        );
        services.push({
          id: t.id,
          label: t.label,
          host: t.host,
          port,
          state: r.state,
          detail: r.detail,
          latencyMs: r.latencyMs,
          httpStatus: r.httpStatus,
          applicable: true,
          skipReason: null,
        });
      } catch (err) {
        services.push({
          id: t.id,
          label: t.label,
          host: t.host,
          port,
          state: 'down',
          detail: `探测异常：${(err as Error)?.message || String(err)}`,
          latencyMs: null,
          httpStatus: null,
          applicable: true,
          skipReason: null,
        });
      }
    }),
  );

  // 保持平台计划顺序，不因并发完成顺序漂移。
  const order = new Map(targets.map((t, i) => [t.id, i]));
  services.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

  const count = (s: PlatformProbeService['state']): number => services.filter((x) => x.state === s).length;
  return {
    platform,
    summary: {
      ok: count('ok'),
      auth: count('auth'),
      degraded: count('degraded'),
      down: count('down'),
      skipped: count('skipped'),
      total: services.length,
    },
    services,
  };
}

/** 平台总览字段（并入 /api/overview 时使用，明确标出当前宿主平台与专用端口）。 */
export function platformOverview(platform: HostPlatform = HOST_PLATFORM): {
  platform: HostPlatform;
  probeTargetCount: number;
  primaryPorts: { dshWeb: number; phoneBridge: number; bridgeCtrl: number };
} {
  const targets = buildPlatformTargets(platform);
  const dsh = targets.find((t) => t.id === 'dsh-web');
  const phone = targets.find((t) => t.id === 'dsh-app-phone');
  return {
    platform,
    probeTargetCount: targets.length,
    primaryPorts: {
      dshWeb: typeof dsh?.port === 'number' ? dsh.port : 0,
      phoneBridge: typeof phone?.port === 'number' ? phone.port : 3120,
      bridgeCtrl: 3100,
    },
  };
}
