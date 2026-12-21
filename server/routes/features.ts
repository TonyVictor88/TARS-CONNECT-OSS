/**
 * /api/features —— 功能开关读写（核心路由）
 *
 *  - GET  /api/features 免 token：返回注册表条目，enabled = 落盘 override ?? defaultEnabled；
 *  - POST /api/features/<id> 一次性绑定 token（pluginId = 归属该 feature 的插件，
 *    动作族 = featureId 小写）：body 只收 { enabled: boolean }；
 *      白名单外字段 → 400 invalid_field；非布尔 / 缺键 → 400 invalid_value；
 *      id 不存在 → 404 unknown_feature；
 *      原子写 runtime/features.json，成功后返回四项快照（items[]，与 GET 同形状）。
 *  - 高风险写类（bridgeSwitch / continuityBackup）默认 false，开关本身不触发任何业务动作，
 *    只改功能显隐态；业务写接口仍由各自插件路由单独鉴权。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  FEATURES,
  featureItems,
  featureSummary,
  featurePayload,
} from '../features/registry.ts';
import { readOverrides, writeOverride } from '../features/store.ts';
import { formatLocalTime } from '../config.ts';
import { loadPlugins } from '../plugins/loader.ts';
import { handleWrite } from '../plugins/write-gate.ts';

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** featureId → 归属插件 id 清单（manifest featureIds 静态声明；先注册者在前）。 */
function ownersOf(featureId: string): string[] {
  const owners: string[] = [];
  for (const rec of loadPlugins().items) {
    if (Array.isArray(rec.featureIds) && rec.featureIds.includes(featureId)) {
      owners.push(rec.id);
    }
  }
  return owners;
}

/** GET /api/features（免 token）。 */
export function handleFeaturesGet(_req: IncomingMessage, res: ServerResponse): void {
  sendJson(res, 200, featurePayload(readOverrides()));
}

/**
 * POST /api/features/<id> { enabled: boolean }
 * 门链走 `handleWrite`：同源 → JSON → 一次性绑定 token（归属插件 × 族=featureId 小写，
 * 任一归属插件核销即过）→ body 白名单；`unknown_feature` 为业务校验，留在 handler。
 */
export async function handleFeatureIdPost(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const def = FEATURES.find((f) => f.id === id);
  // 未知 feature 无归属插件：不进 token 门，由 handler 回 404（保留现状前置 404 口径）。
  const owners = def ? ownersOf(id) : [];

  await handleWrite(req, res, {
    pluginId: null,
    tokenPluginIds: owners,
    tokenFamily: id.toLowerCase(),
    badJsonError: 'bad_request',
    handler: async ({ body }) => {
      if (!def) {
        sendJson(res, 404, { ok: false, error: 'unknown_feature', id });
        return;
      }

      const keys = Object.keys(body);
      if (keys.length !== 1 || keys[0] !== 'enabled') {
        const extra = keys.find((k) => k !== 'enabled');
        sendJson(res, 400, { ok: false, error: 'invalid_field', field: extra || 'enabled' });
        return;
      }
      if (typeof body.enabled !== 'boolean') {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'enabled' });
        return;
      }

      const result = await writeOverride(id, body.enabled);
      if (!result.ok) {
        sendJson(res, 500, { ok: false, error: result.error || 'persist_failed' });
        return;
      }

      const overrides = readOverrides();
      const items = featureItems(overrides);
      const summary = featureSummary(overrides);
      const item = items.find((i) => i.id === id) || null;
      sendJson(res, 200, { ok: true, time: formatLocalTime(), item, items, summary });
    },
  });
}
