/**
 * guardian 写接口（核心路由，POST /api/watchdog/:id/adopt）
 *
 * 闸位顺序（与 gate.ts 一致）：
 *  ① 同源门 → ② Content-Type: application/json → ③ 一次性绑定 token
 *     （pluginId='guardian'，动作族 'watchdog'，单次有效）
 *
 * 入参：:id ∈ gateway | tts；body { adopt: boolean }。
 * 落盘由 data/local/guardian.ts 原子写 runtime/guardian.json；本路由不直接碰状态文件。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../plugins/write-gate.ts';
import { setAdopt } from '../data/local/guardian.ts';

const PLUGIN_ID = 'guardian';
const ACTION_FAMILY = 'watchdog';
const ADOPTABLE = new Set(['gateway', 'tts']);

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export async function handleGuardianAdopt(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
): Promise<void> {
  await handleWrite(req, res, {
    pluginId: PLUGIN_ID,
    tokenFamily: ACTION_FAMILY,
    badJsonError: 'bad_json',
    handler: async ({ body }) => {
      if (!ADOPTABLE.has(id)) {
        sendJson(res, 404, { ok: false, error: 'unknown_target', id });
        return;
      }
      if (typeof body.adopt !== 'boolean') {
        sendJson(res, 400, { ok: false, error: 'invalid_type', field: 'adopt' });
        return;
      }

      const result = setAdopt(id, body.adopt);
      if (!result.ok) {
        sendJson(res, 400, { ok: false, error: result.error || 'adopt_failed', id });
        return;
      }
      sendJson(res, 200, { ok: true, id: result.id, adopt: result.adopt });
    },
  });
}
