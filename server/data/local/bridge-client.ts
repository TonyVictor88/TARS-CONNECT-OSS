/**
 * 直连本机桥（127.0.0.1:3100）的只读客户端。
 *
 * 与老面板 bridgeApi / bridgeRaw / probePort 同口径：
 *  - 控制台令牌只在服务端内存里读取与携带，绝不下发前端、不落本服务的响应体；
 *  - 只出站到本机回环；任何失败都以 reject 抛出，由调用方降级，不在此吞错。
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { BRIDGE_CONFIG, readPorts } from './paths.ts';

const HOST = '127.0.0.1';
const PROBE_TIMEOUT_MS = 700;

/** TCP 探活：只验端口在听，不发业务数据。 */
export function probePort(port: number, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host: HOST, port });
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
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/** 桥接控制台令牌：config.json 里合法的 consoleToken 优先，其次 state/console-token。 */
export function readBridgeConsoleToken(): string {
  try {
    const c = JSON.parse(fs.readFileSync(BRIDGE_CONFIG, 'utf8').replace(/^\uFEFF/, '')) as {
      consoleToken?: unknown;
    };
    const t = String((c && c.consoleToken) || '').trim();
    if (/^[A-Za-z0-9_-]{16,128}$/.test(t)) return t;
  } catch {
    /* 读不到就退到令牌文件 */
  }
  try {
    return fs.readFileSync(path.join(path.dirname(BRIDGE_CONFIG), 'state', 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

export type BridgeApiOptions = {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: Record<string, unknown> | null;
  timeoutMs?: number;
  /** 转发到 DSH orchestrator 管理接口：补同源守卫要求的请求头（不携带浏览器 Origin）。 */
  orchestrator?: boolean;
};

/** 调桥接管理 API（本机回环，控制台令牌鉴权）。2xx 且 data.ok !== false 才算成功。 */
export function bridgeApi<T = Record<string, unknown>>(
  pathname: string,
  { method = 'GET', body = null, timeoutMs = 4000, orchestrator = false }: BridgeApiOptions = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const ports = readPorts();
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers: Record<string, string> = {};
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    const token = readBridgeConsoleToken();
    if (token) headers['x-console-token'] = token;
    // DSH orchestrator 的 sameOrigin() 要求该标记；Node http.request 不会自动带 Origin，
    // 这里也刻意不读取、不透传浏览器的异源 Origin。
    if (orchestrator) headers['x-orchestrator-request'] = '1';

    const creq = http.request(
      { host: HOST, port: ports.bridgeCtrl, path: pathname, method, headers, timeout: timeoutMs },
      (cres) => {
        const chunks: Buffer[] = [];
        cres.on('data', (c: Buffer) => chunks.push(c));
        cres.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: unknown = null;
          try {
            data = JSON.parse(text);
          } catch {
            /* 非 JSON 一律当失败 */
          }
          const status = cres.statusCode ?? 0;
          if (status >= 200 && status < 300 && data && typeof data === 'object' && (data as { ok?: unknown }).ok !== false) {
            resolve(data as T);
            return;
          }
          const err = new Error(
            (data && typeof data === 'object' && (data as { error?: string }).error) || `桥接 API HTTP ${status}`,
          ) as Error & { statusCode?: number; business?: boolean };
          err.statusCode = status;
          // 业务错误（上游 2xx 但 ok:false，或 4xx 带 error 码）打标，供代理层原样透出，
          // 不与连接拒绝 / 超时 / 上游 5xx 混为一类。
          err.business = !!(data && typeof data === 'object' && (data as { ok?: unknown }).ok === false);
          reject(err);
        });
      },
    );
    creq.on('timeout', () => creq.destroy(new Error('桥接 API 超时')));
    creq.on('error', reject);
    if (payload) creq.write(payload);
    creq.end();
  });
}

export type BridgeRawResult = {
  status: number;
  contentType: string;
  buffer: Buffer;
};

/* ------------------------------------------------------------------ */
/* W103SE · DSH 编排模型目录只读代理客户端                              */
/* ------------------------------------------------------------------ */

/** DSH 模型目录路径：唯一真源，路由与客户端共用，不在调用点重复硬编码。 */
const ORCHESTRATOR_MODELS_PATH = '/orchestrator/api/models';

type DshLoopbackTarget = { host: string; port: number };

/**
 * DSH 只走回环。地址优先读桥配置里的 dsh.baseUrl（3220 等实际端口）；
 * 配置缺失 / 非 http / 非回环 / 端口非法时，退回 readPorts().dsh，绝不连外网。
 */
function readDshLoopbackTarget(): DshLoopbackTarget {
  try {
    const cfg = JSON.parse(fs.readFileSync(BRIDGE_CONFIG, 'utf8').replace(/^\uFEFF/, '')) as {
      dsh?: { baseUrl?: unknown };
    };
    const url = new URL(String(cfg?.dsh?.baseUrl || '').trim());
    const host = url.hostname === 'localhost' ? 'localhost' : url.hostname;
    if (url.protocol !== 'http:' || (host !== 'localhost' && host !== HOST)) {
      throw new Error('DSH 地址不是本机回环');
    }
    const port = Number(url.port || 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DSH 端口非法');
    return { host, port };
  } catch {
    return { host: HOST, port: readPorts().dsh };
  }
}

/**
 * 拉取 DSH 编排模型目录（GET /orchestrator/api/models）。
 * 只发同源守卫要求的 x-orchestrator-request，不携带控制台令牌 / 浏览器 Origin。
 * 返回上游 JSON 原对象；非 2xx / 非 JSON / ok:false 一律 reject，由路由决定降级。
 */
export function orchestratorModels(): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const target = readDshLoopbackTarget();
    const headers: Record<string, string> = {
      accept: 'application/json',
      'x-orchestrator-request': '1',
    };
    const creq = http.request(
      {
        host: target.host,
        port: target.port,
        path: ORCHESTRATOR_MODELS_PATH,
        method: 'GET',
        headers,
        timeout: 6000,
      },
      (cres) => {
        const chunks: Buffer[] = [];
        cres.on('data', (c: Buffer) => chunks.push(c));
        cres.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: unknown = null;
          try {
            data = JSON.parse(text);
          } catch {
            /* 非 JSON 一律当失败 */
          }
          const status = cres.statusCode ?? 0;
          if (status >= 200 && status < 300 && data && typeof data === 'object' && (data as { ok?: unknown }).ok !== false) {
            resolve(data as Record<string, unknown>);
            return;
          }
          const err = new Error(
            (data && typeof data === 'object' && (data as { error?: string }).error) || `DSH 模型目录 HTTP ${status}`,
          ) as Error & { statusCode?: number; business?: boolean };
          err.statusCode = status;
          err.business = !!(data && typeof data === 'object' && (data as { ok?: unknown }).ok === false);
          reject(err);
        });
      },
    );
    creq.on('timeout', () => creq.destroy(new Error('DSH 模型目录超时')));
    creq.on('error', reject);
    creq.end();
  });
}

function dshProbeJson(
  target: DshLoopbackTarget,
  pathname: string,
  timeoutMs = 3500,
): Promise<{ status: number; data: unknown }> {
  return new Promise((resolve) => {
    const creq = http.request(
      {
        host: target.host,
        port: target.port,
        path: pathname,
        method: 'GET',
        headers: { accept: 'application/json', 'x-orchestrator-request': '1' },
        timeout: timeoutMs,
      },
      (cres) => {
        const chunks: Buffer[] = [];
        cres.on('data', (c: Buffer) => chunks.push(c));
        cres.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data: unknown = null;
          try { data = JSON.parse(text); } catch {}
          resolve({ status: cres.statusCode ?? 0, data });
        });
      },
    );
    creq.on('timeout', () => { creq.destroy(); resolve({ status: 0, data: null }); });
    creq.on('error', () => resolve({ status: 0, data: null }));
    creq.end();
  });
}

export function sanitizeDshErrorForUi(raw: string): string {
  return String(raw ?? '')
    .replace(/[A-Za-z]:\\[^\s,;'"`]+/g, '<path>')
    .replace(/\bat\s+[^\n]+/g, '')
    .replace(/\b(ELOCKED|proper-lockfile|x-console-token)\b/gi, 'internal-lock')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

/**
 * 统一就绪态探测：必须同时满足 ① DSH HTTP 存活；② /overview HTTP 200 且 problems 为空数组；
 * ③ /sources HTTP 200 且已启用的 qq 来源 state === 'ready'，才返回 ready: true, phase: 'ready'。
 */
export async function orchestratorReadiness(): Promise<{
  ok: true;
  ready: boolean;
  phase: 'ready' | 'reloading' | 'degraded';
  reason: string;
  opsDetail?: string;
}> {
  const target = readDshLoopbackTarget();
  const [ov, src] = await Promise.all([
    dshProbeJson(target, '/orchestrator/api/overview'),
    dshProbeJson(target, '/orchestrator/api/sources'),
  ]);
  if (ov.status === 0 || ov.status === 404) {
    return { ok: true, ready: false, phase: 'reloading', reason: '脑区热重载中', opsDetail: ov.status === 0 ? 'dsh_offline' : `overview_http_${ov.status}` };
  }
  if (ov.status !== 200) {
    return { ok: true, ready: false, phase: 'reloading', reason: '脑区同步中', opsDetail: `overview_http_${ov.status}` };
  }
  const problems = (ov.data && typeof ov.data === 'object' && Array.isArray((ov.data as { problems?: unknown }).problems))
    ? (ov.data as { problems: Array<{ kind?: string; code?: string }> }).problems
    : null;
  if (!problems) return { ok: true, ready: false, phase: 'degraded', reason: '心智核心等待就绪', opsDetail: 'overview_invalid' };
  if (problems.length > 0) {
    const tags = sanitizeDshErrorForUi(problems.map((p) => String(p?.code || p?.kind || 'problem')).join(','));
    return { ok: true, ready: false, phase: 'degraded', reason: '心智核心等待就绪', opsDetail: `problems:${tags}` };
  }
  if (src.status !== 200 || !Array.isArray(src.data)) {
    return { ok: true, ready: false, phase: 'reloading', reason: '脑区同步中', opsDetail: `sources_http_${src.status}` };
  }
  const qq = (src.data as Array<{ id?: string; enabled?: boolean; state?: string }>).find((s) => s?.id === 'qq');
  if (qq && qq.enabled !== false && qq.state !== 'ready') {
    return { ok: true, ready: false, phase: 'degraded', reason: '渠道等待就绪', opsDetail: sanitizeDshErrorForUi(`qq_source_${qq.state || 'not_ready'}`) };
  }
  return { ok: true, ready: true, phase: 'ready', reason: '' };
}

/** 调桥、原样拿回字节（陪看帧用）；不解析 JSON。 */
export function bridgeRaw(pathname: string, { timeoutMs = 8000 }: { timeoutMs?: number } = {}): Promise<BridgeRawResult> {
  return new Promise((resolve, reject) => {
    const ports = readPorts();
    const headers: Record<string, string> = {};
    const token = readBridgeConsoleToken();
    if (token) headers['x-console-token'] = token;
    const creq = http.request(
      { host: HOST, port: ports.bridgeCtrl, path: pathname, method: 'GET', headers, timeout: timeoutMs },
      (cres) => {
        const chunks: Buffer[] = [];
        cres.on('data', (c: Buffer) => chunks.push(c));
        cres.on('end', () =>
          resolve({
            status: cres.statusCode ?? 0,
            contentType: String(cres.headers['content-type'] || ''),
            buffer: Buffer.concat(chunks),
          }),
        );
      },
    );
    creq.on('timeout', () => creq.destroy(new Error('桥接 API 超时')));
    creq.on('error', reject);
    creq.end();
  });
}

export interface BridgeStreamResult {
  ok: boolean;
  status: number;
  contentType: string;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage | null;
  error?: string;
}

/**
 * W229-C：向 qq-bridge (:3100) 发起流式 GET 请求（不整包 buffer 内存）。
 * - connectTimeoutMs 仅约束建连与收到响应头，响应头一到立刻清掉超时器，支持 OBS MJPEG 长连接；
 * - 外部 signal 中断（浏览器切静止/关页面/切源）立即 destroy() 上游请求，触发桥侧释放 ffmpeg。
 */
export function bridgeStream(
  pathname: string,
  opts: { signal?: AbortSignal; connectTimeoutMs?: number } = {},
): Promise<BridgeStreamResult> {
  return new Promise((resolve) => {
    const ports = readPorts();
    const headers: Record<string, string> = {
      accept: 'multipart/x-mixed-replace, image/jpeg, application/json',
    };
    const token = readBridgeConsoleToken();
    if (token) headers['x-console-token'] = token;

    if (opts.signal?.aborted) {
      resolve({ ok: false, status: 499, contentType: '', headers: {}, stream: null, error: 'client_aborted' });
      return;
    }

    const connectTimeoutMs = Math.max(1000, Number(opts.connectTimeoutMs) || 6000);
    let settled = false;
    let timedOut = false;

    const creq = http.request(
      { host: HOST, port: ports.bridgeCtrl, path: pathname, method: 'GET', headers },
      (cres) => {
        clearTimeout(connectTimer);
        if (settled) {
          cres.destroy();
          return;
        }
        settled = true;
        const status = cres.statusCode ?? 502;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          contentType: String(cres.headers['content-type'] || ''),
          headers: cres.headers,
          stream: cres,
        });
      },
    );

    const onAbort = (): void => {
      try { creq.destroy(); } catch { /* ignore */ }
      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
        resolve({ ok: false, status: 499, contentType: '', headers: {}, stream: null, error: 'client_aborted' });
      }
    };

    const connectTimer = setTimeout(() => {
      timedOut = true;
      try { creq.destroy(new Error('bridge_stream_connect_timeout')); } catch { /* ignore */ }
    }, connectTimeoutMs);

    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

    creq.on('error', (err: Error) => {
      clearTimeout(connectTimer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      const isAbort = Boolean(opts.signal?.aborted);
      resolve({
        ok: false,
        status: timedOut ? 504 : isAbort ? 499 : 502,
        contentType: '',
        headers: {},
        stream: null,
        error: timedOut ? 'bridge_stream_connect_timeout' : isAbort ? 'client_aborted' : (err?.message || 'bridge_unreachable'),
      });
    });

    creq.end();
  });
}

/* ------------------------------------------------------------------ */
/* W103-2 · 编排组（role-groups）本地代理客户端                          */
/* ------------------------------------------------------------------ */

/** 编排组上游路径：一处真源，禁止在各函数里重复硬编码前缀。 */
const ROLE_GROUPS_PATH = '/api/socialV2/role-groups';

/**
 * 拉取编排组清单（GET 上游根路径）。
 * 上游返回 { ok, roleGroups: { version, updatedAt, updatedBy, groups: { <id>: RoleGroup } } }；
 * 这里只透传形状，不对内置组数量做硬编码假设。
 */
export function orchestratorRoleGroups(): Promise<{ ok?: boolean; roleGroups?: unknown }> {
  return bridgeApi<{ ok?: boolean; roleGroups?: unknown }>(ROLE_GROUPS_PATH, {
    method: 'GET',
    timeoutMs: 6000,
    orchestrator: true,
  });
}

/** 给某个组绑定模型：POST /:id/model，body { model }。 */
export function setRoleGroupModel(groupId: string, model: unknown): Promise<Record<string, unknown>> {
  return bridgeApi(`${ROLE_GROUPS_PATH}/${encodeURIComponent(groupId)}/model`, {
    method: 'POST',
    body: { model },
    timeoutMs: 6000,
    orchestrator: true,
  });
}

/** 把成员挂到组：POST 上游根路径，body { action: 'assign', memberKey, groupId }。 */
export function assignRoleGroup(memberKey: string, groupId: string): Promise<Record<string, unknown>> {
  return bridgeApi(ROLE_GROUPS_PATH, {
    method: 'POST',
    body: { action: 'assign', memberKey, groupId },
    timeoutMs: 6000,
    orchestrator: true,
  });
}

/** 新建 / 更新组：POST 上游根路径，body { action: 'upsert', ...payload }。 */
export function upsertRoleGroup(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return bridgeApi(ROLE_GROUPS_PATH, {
    method: 'POST',
    body: { action: 'upsert', ...payload },
    timeoutMs: 8000,
    orchestrator: true,
  });
}

/**
 * 删除组：桥侧没有独立 DELETE 路由，删除动作同样走 POST 上游根路径、
 * body { action: 'delete', groupId }（见 qq-bridge/src/bridge.js 的 role-groups 分支）。
 * 这里只做语义翻译，不向上游发明新方法；本地对外仍暴露 DELETE 语义。
 */
export function deleteRoleGroup(groupId: string): Promise<Record<string, unknown>> {
  return bridgeApi(ROLE_GROUPS_PATH, {
    method: 'POST',
    body: { action: 'delete', groupId },
    timeoutMs: 6000,
    orchestrator: true,
  });
}
