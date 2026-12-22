// snowluma · 自持镜像：把本机 5099 WebUI 反代到本插件持有的回环端口，随插件启停。
// 上游 host 固定 127.0.0.1，端口仅取自 readPorts()/常量，不接受任何请求参数、Header 或目标 URL 参与（防 SSRF）。
// 镜像端口选择：env TARS_SNOWLUMA_MIRROR_PORT → runtime/settings.json → readPorts().snowlumaMirror → 首选 3111 → 回退 5111。
import http from 'node:http';
import net from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readPorts } from '../../server/data/local/paths.ts';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import {
  ensureSnowlumaAuto,
  getEffectiveToken,
  getPublicAutoStatus,
  invalidateTokenOn401,
  refreshSnowlumaProcesses,
  saveAutoConfig,
  startAutoWatcher,
  stopAutoWatcher,
} from '../../server/data/local/snowluma-auto.ts';

const UPSTREAM_HOST = '127.0.0.1';
const UPSTREAM_PORT = 5099;
const ONEBT_HTTP_PORT = 3000;
const ONEBT_WS_PORT = 3001;
const MIRROR_PREFERRED_PORT = 3111;
const MIRROR_FALLBACK_PORT = 5111;
const PROBE_TIMEOUT_MS = 800;
const UPSTREAM_HEADERS_TIMEOUT_MS = 30_000;
const SETTINGS_MIRROR_PORT_KEYS = ['snowluma.mirrorPort', 'snowlumaMirrorPort'] as const;

/** 前端产物实际读取的令牌 localStorage 键（取自 5099 bundle，不猜）。 */
const TOKEN_STORAGE_KEY = 'snowluma_token';
/** 镜像自托管的引导脚本路径：外链同源脚本（不依赖内联脚本执行）。 */
const BOOTSTRAP_PATH = '/__snowluma-bootstrap.js';
/** settings.json 内命名空间键（核心 settings 白名单不含此键，GET /api/settings 不会回吐）。 */
const SETTINGS_TOKEN_KEY = 'snowluma.token';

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

function probeUp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let socket: net.Socket;
    const finish = (up: boolean): void => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(up);
    };
    socket = net.connect({ host: UPSTREAM_HOST, port });
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function validPort(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

function readSettingsMirrorPort(dir: string): number | null {
  if (!dir) return null;
  try {
    const file = path.join(dir, '..', '..', 'runtime', 'settings.json');
    if (!existsSync(file)) return null;
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const settings = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).settings : null;
    if (!settings || typeof settings !== 'object') return null;
    for (const k of SETTINGS_MIRROR_PORT_KEYS) {
      const p = validPort((settings as Record<string, unknown>)[k]);
      if (p !== null) return p;
    }
    return null;
  } catch {
    return null;
  }
}

function readConfiguredPort(key: string): number | null {
  try {
    const ports = readPorts() as Record<string, unknown>;
    return validPort(ports[key]);
  } catch {
    return null;
  }
}

function resolveUpstreamPort(): number {
  return readConfiguredPort('snowlumaWeb') ?? UPSTREAM_PORT;
}

function resolveRequestedPort(): number {
  const fromEnv = validPort(process.env.TARS_SNOWLUMA_MIRROR_PORT);
  if (fromEnv !== null) return fromEnv;
  const fromSettings = readSettingsMirrorPort(pluginDir);
  if (fromSettings !== null) return fromSettings;
  return readConfiguredPort('snowlumaMirror') ?? MIRROR_PREFERRED_PORT;
}

/* ------------------------------------------------------------------ */
/* 令牌解析（env → settings.json；绝不进响应体/日志/可见 DOM）            */
/* ------------------------------------------------------------------ */

let pluginDir = '';

function readSettingsToken(dir: string): string | null {
  try {
    const file = path.join(dir, '..', '..', 'runtime', 'settings.json');
    if (!existsSync(file)) return null;
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const settings = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).settings : null;
    const v = settings && typeof settings === 'object' ? (settings as Record<string, unknown>)[SETTINGS_TOKEN_KEY] : null;
    return typeof v === 'string' && v.trim() !== '' ? v : null;
  } catch {
    return null;
  }
}

function resolveToken(): string | null {
  const env = process.env.TARS_SNOWLUMA_TOKEN;
  if (typeof env === 'string' && env.trim() !== '') return env.trim();
  const fromSettings = readSettingsToken(pluginDir);
  if (fromSettings !== null) return fromSettings;
  return getEffectiveToken();
}

/** 镜像 HTML 首次进入时最多等自动登录这么久，超时也照常回页面（不挂死）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 引导脚本正文：把令牌写进 localStorage；不用 eval、不回显令牌到 DOM。 */
function bootstrapScriptBody(token: string): string {
  return `(function(){try{localStorage.setItem(${JSON.stringify(TOKEN_STORAGE_KEY)},${JSON.stringify(token)});}catch(e){}})();\n`;
}

/** HTML 里挂同源外链引导脚本（内联脚本在部分宿主下不执行，外链同源不受此限）。 */
function injectBootstrapTag(html: string, token: string): string {
  const tag = `<script src="${BOOTSTRAP_PATH}"></script>`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, `$&${tag}`);
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${tag}</head>`);
  return html + tag;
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
      '这个端口只给面板里的 SnowLuma 页用（本机回环 127.0.0.1），其它来源的 Host 已被拒绝。'),
  );
}

function send503(res: ServerResponse, reason: string): void {
  const detail = reason
    ? `SnowLuma 界面（本机 5099）暂时连不上：${reason}。可回到面板稍后重试。`
    : 'SnowLuma 界面（本机 5099）暂时连不上，可回到面板稍后重试。';
  sendHtml(
    res,
    503,
    htmlPage('上游未响应', 'SnowLuma 界面未响应', detail),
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
  // ① 复制请求头，剥逐跳头，只把 host 换成上游回环地址；上游 host/端口只取自 readPorts()/常量，绝不接受请求参数、Header 或目标 URL。
  const upstreamPort = resolveUpstreamPort();
  const headers: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    headers[k] = v as string | string[];
  }
  headers.host = `${UPSTREAM_HOST}:${upstreamPort}`;

  const upReq = http.request(
    { host: UPSTREAM_HOST, port: upstreamPort, method: req.method || 'GET', path: req.url || '/', headers },
    (upRes) => {
      // ② 拿到响应头立刻取消等头超时（30s 只用于等响应头，避免掐死 SSE 长流）。
      upReq.setTimeout(0);
      // ③ 剥掉 CSP / X-Frame-Options 等 frame 限制响应头。
      const outHeaders: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (STRIP_RESPONSE_HEADERS.has(k.toLowerCase())) continue;
        outHeaders[k] = v as string | string[];
      }

      // 上游 /api/* 返回 401：说明缓存 token 已失效（5099 重启等），清掉内存 token。
      const reqPathname = (req.url || '').split('?')[0];
      if (upRes.statusCode === 401 && reqPathname.startsWith('/api/') && reqPathname !== '/api/login') {
        invalidateTokenOn401();
      }

      const tok = resolveToken();
      const contentType = String(upRes.headers['content-type'] || '');
      const contentEncoding = String(upRes.headers['content-encoding'] || '');

      if (contentType.includes('text/html') && contentEncoding === '') {
        // HTML：先确保有 token（首次进入镜像时快速等待一轮自动登录），再挂同源外链引导脚本。
        const chunks: Buffer[] = [];
        upRes.on('data', (chunk: Buffer) => { chunks.push(chunk); });
        upRes.on('end', () => {
          void (async () => {
            try {
              let body = Buffer.concat(chunks).toString('utf8');
              let token = tok;
              if (token === null) {
                const auto = getPublicAutoStatus();
                if (auto.enabled && auto.autoLogin && auto.hasPassword && !auto.authLocked) {
                  await Promise.race([
                    ensureSnowlumaAuto({ reason: 'mirror_html' }).catch(() => null),
                    sleep(2500),
                  ]);
                  token = resolveToken();
                }
              }
              if (token !== null) body = injectBootstrapTag(body, token);
              outHeaders['content-length'] = String(Buffer.byteLength(body));
              res.writeHead(upRes.statusCode || 502, outHeaders);
              res.end(body);
            } catch {
              try { res.destroy(); } catch { /* ignore */ }
            }
          })();
        });
        upRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
        return;
      }

      // JS 模块体：把令牌写入语句前置进产物（模块必定执行，不依赖内联/外链脚本）。
      const pathname = (req.url || '').split('?')[0];
      if (tok !== null && contentType.includes('javascript') && pathname.endsWith('.js') && contentEncoding === '') {
        const chunks: Buffer[] = [];
        upRes.on('data', (chunk: Buffer) => { chunks.push(chunk); });
        upRes.on('end', () => {
          try {
            let body = Buffer.concat(chunks).toString('utf8');
            body = `try{localStorage.setItem(${JSON.stringify(TOKEN_STORAGE_KEY)},${JSON.stringify(tok)});}catch(e){}\n` + body;
            outHeaders['content-length'] = String(Buffer.byteLength(body));
            res.writeHead(upRes.statusCode || 502, outHeaders);
            res.end(body);
          } catch {
            try { res.destroy(); } catch { /* ignore */ }
          }
        });
        upRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
        return;
      }

      // ④ 非 HTML（静态/JSON/SSE/压缩体）直接 pipe 不缓冲。
      res.writeHead(upRes.statusCode || 502, outHeaders);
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
  // 引导脚本：同源外链，写 localStorage；未配置令牌 → 404，不回吐任何内容。
  if ((req.url || '').split('?')[0] === BOOTSTRAP_PATH) {
    const tok = resolveToken();
    if (tok === null) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('not found');
      return;
    }
    const body = bootstrapScriptBody(tok);
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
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
      ctx.log('info', `镜像监听 ${UPSTREAM_HOST}:${port}（首选 ${requested}）`);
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
  ctx.log('warn', `镜像未起：${mirror.reason}`);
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

async function buildStatus(): Promise<Record<string, unknown>> {
  const upstreamPort = resolveUpstreamPort();
  const [upUp, httpUp, wsUp] = await Promise.all([
    probeUp(upstreamPort),
    probeUp(ONEBT_HTTP_PORT),
    probeUp(ONEBT_WS_PORT),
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
    upstream: { port: upstreamPort, up: upUp },
    mirror: mirrorBlock,
    onebot: {
      http: { port: ONEBT_HTTP_PORT, up: httpUp },
      ws: { port: ONEBT_WS_PORT, up: wsUp },
    },
    // 只暴露是否已配置：布尔位，绝不回吐令牌原文。
    auth: { configured: resolveToken() !== null },
    // 自动登录 / 指定 QQ 注入的完整脱敏配置与运行态（含 processes 摘要，绝不含密码/令牌）。
    auto: getPublicAutoStatus(),
    note: mirror.up
      ? '镜像由本插件持有，停用插件即释放端口'
      : `镜像未起：${mirror.reason || '未知原因'}`,
  };
}

export const pageMeta = { sub: '反代服务 · 镜像 P2', icon: 'layers', stage: 'P2', featureIds: ['snowlumaMirror'] };

export default {
  async register(ctx: {
    pluginDir: string;
    addRoute: (method: 'GET' | 'POST', path: string, handler: unknown, opts: unknown) => void;
    json: (res: ServerResponse, status: number, body: unknown) => void;
    log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  }) {
    pluginDir = ctx.pluginDir ?? '';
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

    ctx.addRoute('GET', '/api/snowluma/status', statusHandler, { readOnly: true, timeoutMs: 3000 });
    // 兼容旧入口：同一 payload。
    ctx.addRoute('GET', '/api/mirror/snowluma', statusHandler, { readOnly: true, timeoutMs: 3000 });

    /* --- 自动登录 / 指定 QQ 注入（脱敏状态 + 写门链） --- */

    const autoGetHandler = async (
      _req: IncomingMessage,
      res: ServerResponse,
      query: URLSearchParams,
    ) => {
      try {
        const refresh = query instanceof URLSearchParams && query.get('refresh') === '1';
        if (refresh) {
          // 只刷进程清单；未启用/熔断时绝不触发登录，避免密码错反复 401 被限流。
          await refreshSnowlumaProcesses();
        }
        ctx.json(res, 200, { ok: true, ...getPublicAutoStatus() });
      } catch (err) {
        ctx.json(res, 200, {
          ok: false,
          error: 'auto_status_failed',
          detail: (err as Error).message || String(err),
        });
      }
    };

    const autoWriteHandler = async (req: IncomingMessage, res: ServerResponse) => {
      await handleWrite(req, res, {
        pluginId: 'snowluma',
        tokenFamily: 'auto',
        allowedActions: ['save', 'run'],
        actionFrom: 'body',
        handler: async ({ action, body }) => {
          if (action === 'save') {
            const rawTarget = body.targetUin;
            if (
              'targetUin' in body &&
              (typeof rawTarget !== 'string' || (rawTarget !== '' && !/^\d{5,15}$/.test(rawTarget)))
            ) {
              ctx.json(res, 400, { ok: false, error: 'invalid_target_uin' });
              return;
            }
            const saved = saveAutoConfig(body);
            if (!saved.ok) {
              ctx.json(res, 400, { ok: false, error: saved.error });
              return;
            }
            let runResult: unknown = null;
            if (saved.config.enabled) {
              runResult = await ensureSnowlumaAuto({ reason: 'config_save' });
            }
            ctx.json(res, 200, {
              ok: true,
              action: 'save',
              auto: getPublicAutoStatus(),
              runResult,
            });
            return;
          }
          if (action === 'run') {
            const result = await ensureSnowlumaAuto({ force: true, reason: 'manual_run' });
            ctx.json(res, 200, {
              ok: result.ok !== false,
              action: 'run',
              ...result,
              auto: getPublicAutoStatus(),
            });
            return;
          }
          ctx.json(res, 400, { ok: false, error: 'action_not_allowed' });
        },
      });
    };

    ctx.addRoute('GET', '/api/snowluma/auto', autoGetHandler, { readOnly: true, timeoutMs: 8000 });
    ctx.addRoute('POST', '/api/snowluma/auto', autoWriteHandler, {
      readOnly: false,
      timeoutMs: 15000,
      delegateTokenGate: true,
    });

    await startMirror(ctx);
    startAutoWatcher();
  },

  /** 可选停用钩子：runtime 摘挂时调用，释放自持镜像端口并停掉自动看守。 */
  async onDisable(): Promise<void> {
    stopAutoWatcher();
    stopMirror();
  },
};

/** 本插件拥有的本机服务：由 server 插件运行时收集，不在中央常量表写死。 */
export const service = {
  root: 'SnowLuma',
  entry: 'index.mjs',
  ports: [3000, 3001],
  locatePorts: [3000, 3001, 5099],
  /** 启动成功判据端口：5099 WebUI 已在听即说明进程正常拉起；
   *  不因 QQ 未登录导致 3000/3001 未开而误判启动失败并 tree-kill 刚拉起的进程。 */
  readyPorts: [5099],
  /** start 轮询就绪上限（覆盖编排默认 20s）。 */
  startTimeoutMs: 30_000,
  /** 各动作编排超时（stop/restart 轮询与前端请求超时对齐用）。 */
  actionTimeouts: { start: 45_000, stop: 20_000, restart: 60_000 },
  cmdlineKeywords: ['index.mjs'],
  label: 'SnowLuma',
  route: { start: '/api/snowluma/service', stop: '/api/snowluma/service', restart: '/api/snowluma/service', bodyShape: 'action' },
} as const;

/** 脱敏自动登录状态（路2 路由层 import 用）：只暴露布尔位与元数据，绝不含密码 / token 明文。 */
export { getPublicAutoStatus };
