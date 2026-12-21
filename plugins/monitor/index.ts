// monitor · 自持监看镜像：把本机 3150 监看端界面反代到本插件持有的回环端口，随插件启停。
// 上游 host/端口全部硬编码 127.0.0.1:3150，不接受任何请求参数参与（防 SSRF）。
// 端口选择：env TARS_MONITOR_MIRROR_PORT → 首选 3151 → 回退 5151。
import http from 'node:http';
import net from 'node:net';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import {
  SERVICE_ACTIONS,
  normalizeServiceAction,
  runService,
  getServiceSpec,
} from '../../server/data/local/service-ops.ts';
import { findListenerPid } from '../../server/data/local/proc.ts';
import { setManualUp, suspendAndClear, clearSuspend } from '../../server/data/local/service-mode.ts';

const UPSTREAM_HOST = '127.0.0.1';
const UPSTREAM_PORT = 3150;
const BRIDGE_PORT = 3100;
const MIRROR_PREFERRED_PORT = 3151;
const MIRROR_FALLBACK_PORT = 5151;
/** 投屏端按序探活；与实际 monitor-app/server.mjs 的 CAST_PORTS 保持同序。 */
const CAST_PORTS = [3101, 3102, 3103];
const PROBE_TIMEOUT_MS = 800;
const UPSTREAM_HEADERS_TIMEOUT_MS = 30_000;

/** token 绑定族：与 /api/tokens 签发的 action='service' 同族。 */
const TOKEN_FAMILY = 'service';

/** 逐跳（hop-by-hop）请求头：转发前剥掉，不透传给上游。 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'trailer-encoding',
  'transfer-encoding',
  'upgrade',
]);

/** 响应头剥白名单：去掉 frame 相关限制，保证 iframe 可嵌入。 */
const STRIP_RESPONSE_HEADERS = new Set([
  'content-security-policy',
  'x-frame-options',
  'x-content-security-policy',
  'frame-options',
]);

type MirrorState = {
  server: Server | null;
  port: number | null;
  requestedPort: number;
  up: boolean;
  reason: string | null;
};

const mirror: MirrorState = {
  server: null,
  port: null,
  requestedPort: MIRROR_PREFERRED_PORT,
  up: false,
  reason: null,
};

/* ------------------------------------------------------------------ */
/* 探活（TCP 短超时；≤800ms，失败即 false，不挂着）                       */
/* ------------------------------------------------------------------ */

function probeTimed(port: number): Promise<{ up: boolean; latencyMs: number | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const started = Date.now();
    let socket: net.Socket;
    const finish = (up: boolean): void => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve({ up, latencyMs: up ? Date.now() - started : null });
    };
    socket = net.connect({ host: UPSTREAM_HOST, port });
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function resolveRequestedPort(): number {
  const env = Number(process.env.TARS_MONITOR_MIRROR_PORT);
  if (Number.isInteger(env) && env > 0 && env < 65536) return env;
  return MIRROR_PREFERRED_PORT;
}

/** 按序探活投屏端口：第一个 up 即返回；全失败回 null，不用固定 3101 冒充。 */
async function probeCastPorts(): Promise<{ port: number | null; up: boolean; latencyMs: number | null }> {
  for (const port of CAST_PORTS) {
    const r = await probeTimed(port);
    if (r.up) return { port, up: true, latencyMs: r.latencyMs };
  }
  return { port: null, up: false, latencyMs: null };
}

/* ------------------------------------------------------------------ */
/* 人话 HTML 页（421 / 503；不泄露内部路径、不吐裸 JSON）                 */
/* ------------------------------------------------------------------ */

function htmlPage(title: string, heading: string, detail: string): string {
  const body =
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />` +
    `<meta name="viewport" content="width=device-width, initial-scale=1" />` +
    `<title>${title}</title></head>` +
    `<body style="margin:0;background:#07090A;color:#DCE3E6;font-family:system-ui,sans-serif;padding:40px 24px;">` +
    `<h1 style="font-size:16px;font-weight:400;margin:0 0 12px 0;">${heading}</h1>` +
    `<p style="font-size:13px;line-height:1.7;margin:0;color:#9DAAB0;">${detail}</p>` +
    `</body></html>`;
  return body;
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

function send421(res: ServerResponse): void {
  sendHtml(
    res,
    421,
    htmlPage('连接来源不对', '连接来源不对',
      '这个端口只给面板里的「监看」页用（本机回环 127.0.0.1），其它来源的 Host 已被拒绝。'),
  );
}

function send503(res: ServerResponse, reason: string): void {
  const detail = reason
    ? `监看端（本机 3150）暂时连不上：${reason}。可回到面板稍后重试。`
    : '监看端（本机 3150）暂时连不上，可回到面板稍后重试。';
  sendHtml(
    res,
    503,
    htmlPage('上游未响应', '监看端未响应', detail),
  );
}

/* ------------------------------------------------------------------ */
/* 反向代理（六条）                                                       */
/* ------------------------------------------------------------------ */

function hostAllowed(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const h = String(hostHeader).toLowerCase().split(',')[0].trim();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

function proxyToUpstream(req: IncomingMessage, res: ServerResponse): void {
  // ① 复制请求头，剥逐跳头，只把 host 换成上游回环地址；上游 host/端口写死，不取请求参数。
  const headers: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    headers[k] = v as string | string[];
  }
  headers.host = `${UPSTREAM_HOST}:${UPSTREAM_PORT}`;

  const upReq = http.request(
    { host: UPSTREAM_HOST, port: UPSTREAM_PORT, method: req.method || 'GET', path: req.url || '/', headers },
    (upRes) => {
      // ② 拿到响应头立刻取消等头超时（30s 只用于等响应头，避免掐死长流）。
      upReq.setTimeout(0);
      // ③ 剥掉 CSP / X-Frame-Options 等 frame 限制响应头。
      const outHeaders: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (STRIP_RESPONSE_HEADERS.has(k.toLowerCase())) continue;
        outHeaders[k] = v as string | string[];
      }
      res.writeHead(upRes.statusCode || 502, outHeaders);
      // ④ 非 HTML（静态/JSON/截图流）直接 pipe 不缓冲。
      upRes.pipe(res);
      upRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    },
  );

  // ② 等响应头期间 30s 超时。
  upReq.setTimeout(UPSTREAM_HEADERS_TIMEOUT_MS, () => {
    upReq.destroy(new Error('upstream headers timeout'));
  });

  upReq.on('error', (err: NodeJS.ErrnoException) => {
    if (!res.headersSent) {
      send503(res, err && err.code ? err.code : (err && err.message) || '上游连接失败');
    } else {
      try { res.destroy(); } catch { /* ignore */ }
    }
  });

  // ⑥ 下游断开时释放上游连接。
  res.on('close', () => { try { upReq.destroy(); } catch { /* ignore */ } });

  // ⑤ 请求体原样透传。
  req.pipe(upReq);
}

function mirrorHandler(req: IncomingMessage, res: ServerResponse): void {
  if (mirror.port == null) {
    send503(res, '镜像源未起');
    return;
  }
  // Host 白名单：只认本机回环 + 本镜像端口；其它 Host → 421 人话页。
  if (!hostAllowed(req.headers.host, mirror.port)) {
    send421(res);
    return;
  }
  proxyToUpstream(req, res);
}

/* ------------------------------------------------------------------ */
/* 镜像起停                                                             */
/* ------------------------------------------------------------------ */

async function startMirror(ctx: { log: (level: 'info' | 'warn' | 'error', msg: string) => void }): Promise<void> {
  stopMirror();
  const requested = resolveRequestedPort();
  mirror.requestedPort = requested;
  const candidates =
    requested === MIRROR_FALLBACK_PORT ? [requested] : [requested, MIRROR_FALLBACK_PORT];

  let lastReason: string | null = null;
  for (const port of candidates) {
    const srv = http.createServer(mirrorHandler);
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        srv.once('error', rejectListen);
        srv.listen(port, UPSTREAM_HOST, () => resolveListen());
      });
      mirror.server = srv;
      mirror.port = port;
      mirror.up = true;
      mirror.reason = null;
      ctx.log('info', `监看镜像监听 ${UPSTREAM_HOST}:${port}（首选 ${requested}）`);
      return;
    } catch (err) {
      // EADDRINUSE 等：只记日志不退出主服务，落到回退端口；都失败则状态标 up=false。
      lastReason = (err as Error).message || String(err);
      try { srv.close(); } catch { /* ignore */ }
    }
  }

  mirror.up = false;
  mirror.port = null;
  mirror.reason = lastReason || '镜像端口均不可用';
  ctx.log('warn', `监看镜像未起：${mirror.reason}`);
}

function stopMirror(): void {
  if (mirror.server) {
    try {
      if (typeof mirror.server.closeAllConnections === 'function') mirror.server.closeAllConnections();
      mirror.server.close();
    } catch { /* ignore */ }
    mirror.server = null;
  }
  mirror.port = null;
  mirror.up = false;
  mirror.reason = null;
}

/* ------------------------------------------------------------------ */
/* 状态聚合                                                             */
/* ------------------------------------------------------------------ */

function localNow(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

async function buildStatus(): Promise<Record<string, unknown>> {
  const [up, bridge, cast] = await Promise.all([
    probeTimed(UPSTREAM_PORT),
    probeTimed(BRIDGE_PORT),
    probeCastPorts(),
  ]);

  const mirrorBlock = mirror.up && mirror.port != null
    ? {
        port: mirror.port,
        requestedPort: mirror.requestedPort,
        up: true,
        iframeUrl: `http://127.0.0.1:${mirror.port}/`,
      }
    : {
        port: mirror.port,
        requestedPort: mirror.requestedPort,
        up: false,
        iframeUrl: null,
        reason: mirror.reason || '镜像源未起',
      };

  return {
    ok: true,
    upstream: {
      port: UPSTREAM_PORT,
      up: up.up,
      latencyMs: up.latencyMs,
      probedAt: localNow(),
    },
    mirror: mirrorBlock,
    links: {
      bridge: { port: BRIDGE_PORT, up: bridge.up },
      cast: { port: cast.port, up: cast.up },
    },
    actions: {
      start: '/api/monitor/upstream/start',
      stop: '/api/monitor/upstream/stop',
      restart: '/api/monitor/upstream/restart',
    },
    note: mirror.up
      ? '监看镜像由本插件持有，停用插件即释放端口'
      : `镜像未起：${mirror.reason || '未知原因'}`,
  };
}

export const pageMeta = { sub: '监看镜像 · 本机 3150 → 镜像 3151', icon: 'monitor', stage: 'P2', featureIds: ['monitorMirror'] };

export default {
  async register(ctx: {
    addRoute: (method: 'GET' | 'POST', path: string, handler: unknown, opts: unknown) => void;
    json: (res: ServerResponse, status: number, body: unknown) => void;
    log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  }) {
    const statusHandler = async (req: IncomingMessage, res: ServerResponse) => {
      try {
        const payload = await buildStatus();
        ctx.json(res, 200, payload);
      } catch (err) {
        ctx.json(res, 200, {
          ok: false,
          error: 'status 采集失败',
          detail: (err as Error).message || String(err),
        });
      }
    };

    // 只读状态：上游监看端 3150 是否在跑 + 监听 PID + 探活耗时（不走写门链）。
    const upstreamStatusHandler = async (_req: IncomingMessage, res: ServerResponse) => {
      try {
        const probe = await probeTimed(UPSTREAM_PORT);
        const pid = probe.up ? await findListenerPid(UPSTREAM_PORT) : null;
        ctx.json(res, 200, {
          ok: true,
          up: probe.up,
          pid,
          ports: [UPSTREAM_PORT],
          latencyMs: probe.latencyMs,
        });
      } catch (err) {
        ctx.json(res, 200, {
          ok: false,
          up: false,
          pid: null,
          ports: [UPSTREAM_PORT],
          latencyMs: null,
          error: 'status 采集失败',
          detail: (err as Error).message || String(err),
        });
      }
    };

    // 写路由三动作（start/stop/restart）：门链统一走 handleWrite；动作取路径尾段。
    const serviceHandler = async (req: IncomingMessage, res: ServerResponse) => {
      await handleWrite(req, res, {
        pluginId: 'monitor',
        tokenFamily: TOKEN_FAMILY,
        allowedActions: SERVICE_ACTIONS,
        actionFrom: 'pathTail',
        handler: async ({ action, body }) => {
          // 动作以路径尾段为准；若 body 另带了动作串且不在白名单，按非法动作拒掉（不静默忽略）。
          const bodyActionRaw = typeof body.action === 'string' ? body.action.trim() : '';
          if (bodyActionRaw !== '' && normalizeServiceAction(body.action) === null) {
            ctx.json(res, 400, {
              ok: false,
              error: 'invalid_action',
              action: body.action,
              allowed: [...SERVICE_ACTIONS],
            });
            return;
          }
          const normalized = normalizeServiceAction(action);
          if (normalized === null) {
            ctx.json(res, 400, { ok: false, error: 'action_not_allowed' });
            return;
          }
          const spec = getServiceSpec('monitor');
          if (!spec) {
            ctx.json(res, 503, { ok: false, error: 'service_decl_missing' });
            return;
          }
          let result: Awaited<ReturnType<typeof runService>>;
          try {
            result = await runService(spec, normalized);
          } catch (err) {
            ctx.json(res, 500, {
              ok: false,
              error: 'monitor_service_failed',
              detail: (err as Error).message || String(err),
            });
            return;
          }
          if (!result.ok) {
            ctx.json(res, 502, { ok: false, ...result });
            return;
          }
          // §12.5 期望态：start/restart 成功清抑制并抬 up 覆盖；stop 成功写持久抑制、清 up 覆盖。
          // 幂等 already（本来就在跑/本来就停着）不登记，不把现状写成新期望。
          if (result.already !== true) {
            if (normalized === 'stop') suspendAndClear('monitor');
            else { clearSuspend('monitor'); setManualUp('monitor'); }
          }
          ctx.json(res, 200, { ok: true, ...result });
        },
      });
    };

    ctx.addRoute('GET', '/api/monitor/status', statusHandler, { readOnly: true, timeoutMs: 3000 });
    // 上游只读状态（前端轮询"监看端在跑没跑"）；与 /api/monitor/status 同口径，只回 3150 一行。
    ctx.addRoute('GET', '/api/monitor/upstream/status', upstreamStatusHandler, { readOnly: true, timeoutMs: 8000 });
    // 兼容旧入口：同一 payload。
    ctx.addRoute('GET', '/api/mirror/monitor', statusHandler, { readOnly: true, timeoutMs: 3000 });
    // 写路由：门链由 handleWrite 统一执行（token 绑定 monitor / 族 service）；不挂 feature 开关。
    // delegateTokenGate: true —— token 门委托 write-gate，runtime 不前置核销。
    ctx.addRoute('POST', '/api/monitor/upstream/start', serviceHandler, { readOnly: false, timeoutMs: 30_000, delegateTokenGate: true });
    ctx.addRoute('POST', '/api/monitor/upstream/stop', serviceHandler, { readOnly: false, timeoutMs: 30_000, delegateTokenGate: true });
    ctx.addRoute('POST', '/api/monitor/upstream/restart', serviceHandler, { readOnly: false, timeoutMs: 30_000, delegateTokenGate: true });

    await startMirror(ctx);
  },

  /** 可选停用钩子：runtime 摘挂时调用，释放自持镜像端口。 */
  async onDisable(): Promise<void> {
    stopMirror();
  },
};

/** 本插件拥有的本机服务：已迁入仓库 monitor-app 目录，用相对根路径。 */
export const service = {
  root: 'monitor-app',
  entry: 'server.mjs',
  ports: [3150],
  locatePorts: [3150],
  cmdlineKeywords: ['server.mjs'],
  label: '监看端',
  route: { start: '/api/monitor/upstream/start', stop: '/api/monitor/upstream/stop', restart: '/api/monitor/upstream/restart', bodyShape: 'empty' },
} as const;
