/**
 * SnowLuma 属主服务编排路由（POST /api/snowluma/service）
 *
 * 三动作：start / stop / restart；白名单端口 3000（OneBot HTTP）/ 3001（OneBot WS）。
 * 编排全部在 data/local/service-ops.ts；本文件只接门链与响应，不直接碰进程 / 端口归属。
 *
 * 门链：统一走 plugins/write-gate.ts 的 handleWrite（五道门单一入口）：
 *  同源 → Content-Type → JSON → 一次性绑定 token（pluginId='snowluma'，族 'service'）→ 动作白名单。
 *
 * 安全边界：
 *  - 出站只连本机回环；入口脚本 / cwd / 端口全部来自插件自声明汇总规格；
 *  - 不接受前端传命令 / 路径 / pid；响应不回传服务端绝对路径、不回传 token。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../plugins/write-gate.ts';
import {
  SERVICE_ACTIONS,
  normalizeServiceAction,
  runService,
  getServiceSpec,
} from '../data/local/service-ops.ts';
import { setManualUp, suspendAndClear, clearSuspend } from '../data/local/service-mode.ts';
import { ensureSnowlumaAuto, getPublicAutoStatus } from '../data/local/snowluma-auto.ts';
import { probePort } from '../data/local/bridge-client.ts';
import { recordAction } from '../data/local/action-log.ts';

const PLUGIN_ID = 'snowluma';
/** token 绑定族：与 /api/tokens 签发的 action='service' 同族（actionFamily 归一后 'service'）。 */
const TOKEN_FAMILY = 'service';
/** OneBot 状态端口：3000 HTTP / 3001 WS；QQ 未登录时可能都不开，不代表进程没起来。 */
const ONEBT_HTTP_PORT = 3000;
const ONEBT_WS_PORT = 3001;
/** start/restart 后自动登录注入的等待上限（ms）；超时不翻转启动结果。 */
const AUTO_INJECT_GUARD_MS = 6_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * POST /api/snowluma/service  body { action: 'start'|'stop'|'restart' }
 * 启动成功判据以插件声明的 readyPorts（5099 WebUI）为准：5099 在听即进程已正常拉起；
 * 3000/3001 是 OneBot 登录态端口，QQ 未登录时未开不算启动失败，也不回滚已拉起的进程。
 */
export async function handleSnowlumaService(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: PLUGIN_ID,
    tokenFamily: TOKEN_FAMILY,
    allowedActions: SERVICE_ACTIONS,
    actionFrom: 'body',
    handler: async ({ action }) => {
      const normalized = normalizeServiceAction(action);
      if (normalized === null) {
        sendJson(res, 400, { ok: false, error: 'action_not_allowed' });
        return;
      }
      const spec = getServiceSpec('snowluma');
      if (!spec) {
        sendJson(res, 503, { ok: false, error: 'service_decl_missing' });
        return;
      }
      let result: Awaited<ReturnType<typeof runService>>;
      try {
        result = await runService(spec, normalized);
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          error: 'snowluma_service_failed',
          detail: (err as Error).message || String(err),
        });
        return;
      }
      if (!result.ok) {
        // 同服务上一次 start/stop/restart 仍在飞 → 409（防双击起双实例互抢 5099）；其余失败仍 502。
        if (result.error === 'op_in_flight') {
          // 直连路由不走 runtime.handle，由本分支自己落一条拒绝审计（带短机器码）；502 分支不落审计。
          recordAction({
            pluginId: PLUGIN_ID,
            actionId: normalized,
            method: 'POST',
            path: '/api/snowluma/service',
            ok: false,
            ms: 0,
            error: 'op_in_flight',
          });
          sendJson(res, 409, { ok: false, ...result });
        } else {
          sendJson(res, 502, { ok: false, ...result });
        }
        return;
      }
      // §12.5 期望态：start/restart 成功清抑制并抬 up 覆盖；stop 成功写持久抑制、清 up 覆盖。
      // 幂等 already 不登记；失败（409/502 提前返回）不写抑制。
      if (result.already !== true) {
        if (normalized === 'stop') suspendAndClear(PLUGIN_ID);
        else { clearSuspend(PLUGIN_ID); setManualUp(PLUGIN_ID); }
      }
      // start/restart 成功后触发一次带上限保护的自动登录 + 注入；
      // 注入失败/超时不翻转 result.ok（5099 进程已拉起，登录态另见回包 auto / onebotReady）。
      if (normalized === 'start' || normalized === 'restart') {
        await Promise.race([
          ensureSnowlumaAuto({ force: true, reason: 'service_start' }).catch(() => null),
          sleep(AUTO_INJECT_GUARD_MS),
        ]);
      }
      const auto = getPublicAutoStatus();
      const onebotReady =
        (await probePort(ONEBT_HTTP_PORT, 800)) || (await probePort(ONEBT_WS_PORT, 800));
      sendJson(res, 200, { ok: true, ...result, auto, onebotReady });
    },
  });
}
