/**
 * 写路由统一门链（P0-2，单一入口）
 *
 * 全仓写路由的门链判断收敛到 `handleWrite` 一处；各路由只保留业务校验与落盘编排。
 *
 * 五道门固定顺序：
 *  1. `origin_mismatch` 403 —— 同源门（缺 Origin 视为同源，同 runtime 口径）
 *  2. `content_type`    403 —— Content-Type 必须含 application/json
 *  3. `bad_json`        400 —— body 必须是合法 JSON 对象（历史路由可沿用 `bad_request`）
 *  4. `token_invalid`   403 —— 一次性绑定 token（单插件 / 多归属依次核销）
 *  5. `action_not_allowed` 400 —— 动作白名单（历史路由可沿用 `invalid_action`）
 *  6. → `handler(ctx)`，ctx 至少含 `action / body / pluginId / tokenId`
 *
 * 回包口径：成功由 handler 自行写 `{ok:true, ...}`；门链失败统一
 * `{ok:false, error, detail?}`。错误码与 HTTP 状态以 `errors.ts` 登记表为准。
 *
 * 动作来源 `actionFrom`：
 *  - `'body'`     只取 `body.action`；
 *  - `'pathTail'` 只取请求路径最后一段（如 `/api/monitor/upstream/start`）；
 *  - `'auto'`（默认）先取 `body.action`，缺省取路径尾段；两者都有但归一化后不一致
 *    ⇒ 400 `bad_action`。
 * 动作白名单比较复用 `runtime.ts` 的 `actionFamily()` 归一化，不另造一套。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { appendFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  verifyBoundToken,
  isJsonContentType,
  readJsonObject,
  actionFamily,
} from './runtime.ts';
import { statusForError } from './errors.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SLOW_LOG_DIR = join(REPO_ROOT, 'runtime', 'logs');
const SLOW_LOG_FILE = join(SLOW_LOG_DIR, 'write-gate.log');

/**
 * 同源判定（全仓唯一实现）：缺 origin 视为同源（本机 app 窗口 / CLI 脚本无 origin）；
 * 有 origin 则先校验协议仅允许 http(s)，再比对 host:port —— 挡掉 file:/javascript:/data:
 * 等非 HTTP 协议伪造，同时不影响无 Origin 的本机 CLI 脚本。
 */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin.trim() === '') return true;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
  const host = req.headers.host;
  if (typeof host !== 'string' || host === '') return true;
  let hostUrl: URL;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    return false;
  }
  return originUrl.hostname === hostUrl.hostname && originUrl.port === hostUrl.port;
}

/** 内部别名：门 1 与导出包装统一走 `checkOrigin`，使私有实现名只出现在定义行。 */
const originCheck = sameOrigin;

/** 导出包装：供插件 runtime 分发层兜底同源门复用；实现唯一来源仍是本文件 `sameOrigin`。 */
export function checkOrigin(req: IncomingMessage): boolean {
  return originCheck(req);
}

/** 动作来源取值策略。 */
export type WriteActionFrom = 'body' | 'pathTail' | 'auto';

/** handler 收到的上下文。 */
export interface WriteHandlerCtx {
  /** 归一化前的原始动作串（body.action 或路径尾段）；无动作端点为空串。 */
  action: string;
  /** 已解析的 JSON body；`requireJsonBody:false` 时排空后给 `{}`。 */
  body: Record<string, unknown>;
  /** 主插件 id；无 token 门的发放端为 `null`。 */
  pluginId: string | null;
  /** 请求携带的 `x-tars-token` 原值（审计/排查用，不回传前端）。 */
  tokenId: string;
}

export interface WriteGateOptions {
  /** 主插件 id；传 `null` 表示本端点不做 token 门（如 `/api/tokens` 发放端）。 */
  pluginId: string | null;
  /** 该端点接受的动作白名单；缺省 / 空数组 = 不做动作门。 */
  allowedActions?: readonly string[];
  /** 业务 handler：五道门全过后调用，回包由它负责写。 */
  handler: (ctx: WriteHandlerCtx) => Promise<void> | void;
  /** 慢写阈值（ms）：超过则往 `runtime/logs/write-gate.log` 追加一条记录，不改回包。 */
  slowMs?: number;

  /* ---------------- 以下为兼容现状与多归属的可选扩展 ---------------- */

  /** token 动作族；缺省 = `pluginId`。 */
  tokenFamily?: string;
  /** 多归属插件 id 清单：依次核销，任一命中即过（features 场景）。 */
  tokenPluginIds?: readonly string[];
  /** 动作来源策略，默认 `'auto'`。 */
  actionFrom?: WriteActionFrom;
  /** JSON 解析失败沿用的历史错误码，默认 `'bad_json'`。 */
  badJsonError?: string;
  /** 动作白名单失败沿用的历史错误码，默认 `'action_not_allowed'`。 */
  actionDeniedError?: string;
  /** 仅排空 body、不校验 JSON 对象（bridge-ops 现状语义）。默认 `true` 校验。 */
  requireJsonBody?: boolean;
  /**
   * 是否校验 Content-Type 为 JSON（门 2），默认 `true`。二进制/zip 上传端点传 `false`，
   * 形态识别（json / zip / octet-stream）留在 handler 内，未知类型由 handler 拒。
   */
  requireContentType?: boolean;
  /**
   * handleWrite 是否读取请求流，默认 `true`。传 `false` 时门 3 完全不碰流（body={}），
   * 原始字节由 handler 自行读取（zip 上传场景；排空/解析口径见 requireJsonBody）。
   */
  consumeStream?: boolean;
}

function writeJson(
  res: ServerResponse,
  status: number,
  payload: Record<string, unknown>,
): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** 取路径最后一段（去 query）；无段返回空串。 */
function pathTailOf(url: string | undefined): string {
  if (!url) return '';
  const q = url.indexOf('?');
  const path = q === -1 ? url : url.slice(0, q);
  const segs = path.split('/').filter((s) => s !== '');
  return segs.length === 0 ? '' : segs[segs.length - 1];
}

type ResolvedAction = { value: string; conflict: boolean };

function resolveAction(
  req: IncomingMessage,
  body: Record<string, unknown>,
  from: WriteActionFrom,
): ResolvedAction {
  const bodyAction = typeof body.action === 'string' ? body.action.trim() : '';
  const pathTail = pathTailOf(req.url);

  if (from === 'body') return { value: bodyAction, conflict: false };
  if (from === 'pathTail') return { value: pathTail, conflict: false };

  // 'auto'：两者都有 ⇒ 归一化后必须一致，否则判动作来源冲突。
  if (bodyAction !== '' && pathTail !== '') {
    if (actionFamily(bodyAction) !== actionFamily(pathTail)) {
      return { value: bodyAction, conflict: true };
    }
    return { value: bodyAction, conflict: false };
  }
  return { value: bodyAction !== '' ? bodyAction : pathTail, conflict: false };
}

/** 慢写记录：尽力追加，失败不影响主路径、不进响应体。 */
function logSlowWrite(pluginId: string | null, action: string, ms: number): void {
  try {
    mkdirSync(SLOW_LOG_DIR, { recursive: true });
    const line = `${new Date().toISOString()} [slow] plugin=${pluginId ?? '-'} action=${action || '-'} ms=${ms}\n`;
    appendFileSync(SLOW_LOG_FILE, line, { encoding: 'utf8' });
  } catch {
    /* 日志失败不影响请求主路径 */
  }
}

/**
 * 写路由统一入口。
 *
 * 示例（单插件 + body 动作 + 白名单）：
 * ```ts
 * await handleWrite(req, res, {
 *   pluginId: 'archive',
 *   allowedActions: ['create', 'verify', 'restore', 'delete', 'export', 'snapshot'],
 *   handler: ({ body, action }) => { /* 业务编排 *\/ },
 * });
 * ```
 */
export async function handleWrite(
  req: IncomingMessage,
  res: ServerResponse,
  opts: WriteGateOptions,
): Promise<void> {
  const { pluginId, allowedActions, handler, slowMs } = opts;
  const started = Date.now();
  const token =
    typeof req.headers['x-tars-token'] === 'string' ? req.headers['x-tars-token'] : '';

  // 门 1：同源门
  if (!checkOrigin(req)) {
    writeJson(res, statusForError('origin_mismatch', 403), { ok: false, error: 'origin_mismatch' });
    return;
  }

  // 门 2：Content-Type（二进制/zip 上传端点可跳过，形态识别留在 handler）
  if (opts.requireContentType !== false && !isJsonContentType(req)) {
    writeJson(res, statusForError('content_type', 403), { ok: false, error: 'content_type' });
    return;
  }

  // 门 3：JSON body（可配置为仅排空不校验对象；或完全不碰流，由 handler 自读 raw）
  let body: Record<string, unknown>;
  if (opts.consumeStream === false) {
    body = {};
  } else if (opts.requireJsonBody === false) {
    await readJsonObject(req);
    body = {};
  } else {
    const parsed = await readJsonObject(req);
    if (parsed === null) {
      const code = opts.badJsonError ?? 'bad_json';
      writeJson(res, statusForError(code, 400), { ok: false, error: code });
      return;
    }
    body = parsed;
  }

  // 门 4：一次性绑定 token（pluginId 为 null 且未给多归属清单时跳过，仅发放端使用）
  const tokenIds =
    opts.tokenPluginIds && opts.tokenPluginIds.length > 0
      ? [...opts.tokenPluginIds]
      : pluginId !== null && pluginId !== undefined
        ? [pluginId]
        : [];
  if (tokenIds.length > 0) {
    const family = opts.tokenFamily ?? pluginId ?? null;
    let tokenOk = false;
    for (const pid of tokenIds) {
      if (verifyBoundToken(token, pid, family)) {
        tokenOk = true;
        break;
      }
    }
    if (!tokenOk) {
      writeJson(res, statusForError('token_invalid', 403), { ok: false, error: 'token_invalid' });
      return;
    }
  }

  // 动作解析 + 门 5：动作白名单
  const action = resolveAction(req, body, opts.actionFrom ?? 'auto');
  const hasWhitelist = !!(allowedActions && allowedActions.length > 0);
  if (action.conflict && hasWhitelist) {
    writeJson(res, statusForError('bad_action', 400), { ok: false, error: 'bad_action' });
    return;
  }
  if (hasWhitelist) {
    const norm = actionFamily(action.value);
    const allowed = allowedActions.map((a) => actionFamily(a));
    if (!allowed.includes(norm)) {
      const code = opts.actionDeniedError ?? 'action_not_allowed';
      const payload: Record<string, unknown> = { ok: false, error: code };
      if (code === 'invalid_action') {
        payload.action = action.value;
        payload.allowed = [...allowedActions];
      }
      writeJson(res, statusForError(code, 400), payload);
      return;
    }
  }

  // 业务 handler
  await handler({
    action: action.value,
    body,
    pluginId: pluginId ?? null,
    tokenId: token,
  });

  // 慢写记录（不改回包）
  if (typeof slowMs === 'number' && Number.isFinite(slowMs) && slowMs > 0) {
    const ms = Date.now() - started;
    if (ms > slowMs) logSlowWrite(pluginId, action.value, ms);
  }
}
