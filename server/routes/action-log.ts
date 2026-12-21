/**
 * GET /api/system/action-log —— 写动作点击审计只读出口（契约 v1.4）
 *
 *  - 只读：不走写门链、不需要 token、不登记任何副作用；
 *  - 返回环形缓冲最近 50 条（新的在前），并带当前条数与容量上限；
 *  - 不回传 token 明文 / 请求体 / 响应体。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  recentActionLog,
  actionLogLength,
  ACTION_LOG_CAP,
  ACTION_LOG_RECENT,
  ACTION_LOG_NOTE,
} from '../data/local/action-log.ts';

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** GET /api/system/action-log（HEAD 同形，无 body）。 */
export function handleActionLogGet(_req: IncomingMessage, res: ServerResponse): void {
  const items = recentActionLog(ACTION_LOG_RECENT);
  sendJson(res, 200, {
    ok: true,
    total: actionLogLength(),
    cap: ACTION_LOG_CAP,
    count: items.length,
    note: ACTION_LOG_NOTE,
    items,
  });
}
