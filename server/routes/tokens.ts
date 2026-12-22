/**
 * 一次性 token 发放入口（§C.8）
 *
 *  - POST /api/tokens  body {pluginId, action} → {ok:true, token, expiresAt}
 *  - 门：同源 + Content-Type: application/json；本接口自身不需要 token；
 *  - token：crypto.randomBytes(24).hex，绑 {pluginId, action}，TTL 600s，单次有效；
 *  - 单飞：同一 pluginId+action 已有未用未过期 token 时复用，不重复签发；
 *  - audit 只记内存里「谁申请了哪个动作 + 时间 + 是否消费」，绝不落 token 明文、不落盘。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadPlugins, PLUGIN_ID_RE } from '../plugins/loader.ts';
import { tryIssueBoundToken, actionFamily } from '../plugins/runtime.ts';
import { handleWrite } from '../plugins/write-gate.ts';

/**
 * 壳级管理动作族（`actionFamily` 归一后取值）：核心固定白名单，**不由 manifest.actions 声明**。
 * 覆盖 enable/disable（→enabled）、reload、doctor、rescan、import。token 仍绑目标 pluginId，
 * 不做万能 token；业务动作（service 等）仍必须命中 manifest 声明的 family（§12 口径不放宽）。
 */
const ADMIN_ACTION_FAMILIES = new Set(['enabled', 'reload', 'doctor', 'rescan', 'import']);

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

export async function handleTokenIssue(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // 本接口是 token 发放端：只过同源 / JSON 两门，不做 token 门（pluginId=null）。
  await handleWrite(req, res, {
    pluginId: null,
    handler: async ({ body }) => {
      const pluginId = body.pluginId;
      const action = body.action;

      if (typeof pluginId !== 'string' || !PLUGIN_ID_RE.test(pluginId)) {
        sendJson(res, 400, { ok: false, error: 'invalid_plugin_id' });
        return;
      }
      if (typeof action !== 'string' || action.trim() === '') {
        sendJson(res, 400, { ok: false, error: 'invalid_action' });
        return;
      }

      /* 系统级服务编排专用绑定对：不挂插件注册表，token 仍绑 {pluginId, family} 单次有效。
         system/system 是唯一系统特例；其余插件：
          - 壳级管理动作（enabled/reload/doctor/rescan/import）走核心固定白名单，不读 manifest.actions；
          - 业务动作先按 family 匹配；family 不中再按 action id 反查所属 family（§12 口径不放宽：
            id 与 family 都不在 actions[] 里才 400，绝不放行任意动作）。 */
      const rawAction = action.trim();
      const wanted = actionFamily(rawAction);
      const isSystemPair = pluginId === 'system' && rawAction.toLowerCase() === 'system';
      const isAdminAction = ADMIN_ACTION_FAMILIES.has(wanted);

      let family: string;
      if (isSystemPair) {
        family = 'system';
      } else {
        const rec = loadPlugins().items.find((r) => r.id === pluginId);
        if (!rec) {
          sendJson(res, 404, { ok: false, error: 'plugin_not_found', pluginId });
          return;
        }
        if (isAdminAction) {
          family = wanted;
        } else {
          const declared = new Set(rec.actions.map((a) => actionFamily(a.family)));
          if (declared.has(wanted)) {
            family = wanted;
          } else {
            const byId = rec.actions.find((a) => a.id === rawAction);
            if (!byId) {
              sendJson(res, 400, {
                ok: false,
                error: 'action_not_declared',
                pluginId,
                action: rawAction,
              });
              return;
            }
            family = actionFamily(byId.family);
          }
        }
      }

      const issued = tryIssueBoundToken(pluginId, family);
      if (!issued) {
        sendJson(res, 429, { ok: false, error: 'token_capacity' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        token: issued.token,
        expiresAt: issued.expiresAt,
        pluginId,
        action: rawAction,
        family,
      });
    },
  });
}
