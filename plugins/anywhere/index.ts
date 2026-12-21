/**
 * anywhere · 远程手机（W37-B）
 *
 * 三条路由，全部落在本插件命名空间：
 *   GET  /api/anywhere/state  只读 —— 四端口汇总探活 + 自由度 / 过程 / 通讯能力（令牌只在服务端）
 *   GET  /api/anywhere/shot   只读 —— 实时画面二进制（ctx.send：image/jpeg + Cache-Control: no-store）
 *   POST /api/anywhere/act    写   —— 复用 write-gate 的 handleWrite 五道门，白名单动作转发目标设备
 *
 * 边界：不引 child_process、不出公网、不把任何设备令牌写进响应体 / 错误文案 / 日志。
 * 门链委托：POST 路由带 `delegateTokenGate`，token 门完全交给 write-gate 门 4（避免单次 token 被消费两次）。
 */
import {
  ANYWHERE_ACTIONS,
  executeAnywhereAction,
  fetchAnywhereShot,
  getAnywhereState,
} from '../../server/data/local/anywhere.ts';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import { validateActionIntent, type EmbodimentAction } from '../../server/data/local/embodiment-bus.ts';

export function mapAnywhereActionToEmbodiment(action: string, body: Record<string, unknown> = {}): EmbodimentAction {
  if (action === 'cancel-run' || body.emergencyStop === true) return 'stop';
  if (action === 'status') return 'status';
  if (action === 'trace') return 'trace';
  if (action === 'pause') return 'pause';
  if (action === 'freedom-mode' || action === 'set_goal') return 'set_goal';
  return 'start';
}

export function guardAnywhereActionIntent(
  action: string,
  body: Record<string, unknown> = {},
  opts: { safetyPaused?: boolean } = {},
) {
  const mapped = mapAnywhereActionToEmbodiment(action, body);
  return validateActionIntent(
    {
      adapter: 'android-remote',
      action: mapped,
      goal: mapped === 'set_goal' ? String(body.mode || body.goal || action) : undefined,
      emergencyStop: mapped === 'stop',
    },
    opts,
  );
}

export const pageMeta = {
  sub: 'LAN 安卓桥 · 屏幕监看与受控遥操',
  icon: 'monitor',
  stage: 'P4',
  featureIds: [],
};

const PLUGIN_ID = 'anywhere';
const TOKEN_FAMILY = 'anywhere';

/**
 * 插件门 5 白名单前移：brief 在 W122 新增，数据层 ANYWHERE_ACTIONS 尚未收录，
 * 故在插件层先行放开本集合（不改动导入的 ANYWHERE_ACTIONS 本体）。
 * 注意：server/data/local/anywhere.ts 的 ANYWHERE_ACTIONS（第 169-180 行）与
 * executeAnywhereAction（第 1137-1145 行）目前仍无 brief，且全文无
 * procedureId/periodType/time/intervalMs 字段处理；因此本改动只让插件门 5 放行 brief，
 * 真正执行仍会被数据层以 400 action_not_allowed 拒绝——不得声称 end-to-end 已通，
 * 配套 server 补丁（2b）不在本卡白名单。
 */
const ANYWHERE_WRITE_ACTIONS: readonly string[] = [...ANYWHERE_ACTIONS, 'brief'];

/**
 * 提取自主日程 4 字段（procedureId / periodType / time / intervalMs）并做最小类型校验：
 * - 字段存在但类型 / 取值不合法 → 走既有 400 错误通道（bad_procedure_id / bad_params）；
 * - 字段缺失不在插件层拒绝，必填性留给数据层配套 2b 判定；
 * - 合法值原样保留，不做 trim / 换算 / 重命名，绝不静默丢弃。
 */
function extractScheduleFields(body: Record<string, unknown>): {
  ok: boolean;
  error?: string;
  detail?: string;
  payload: Record<string, unknown>;
} {
  const payload: Record<string, unknown> = { ...body };
  const procedureId = payload.procedureId;
  if (procedureId !== undefined && procedureId !== null) {
    if (typeof procedureId !== 'string' || procedureId.trim() === '') {
      return { ok: false, error: 'bad_procedure_id', detail: 'procedureId 必须为非空字符串', payload };
    }
  }
  const periodType = payload.periodType;
  if (periodType !== undefined && periodType !== null) {
    if (typeof periodType !== 'string' || !['once', 'interval', 'daily'].includes(periodType)) {
      return { ok: false, error: 'bad_params', detail: 'periodType 必须为 once / interval / daily', payload };
    }
  }
  const time = payload.time;
  if (time !== undefined && time !== null) {
    if (typeof time !== 'string') {
      return { ok: false, error: 'bad_params', detail: 'time 必须为字符串', payload };
    }
  }
  const intervalMs = payload.intervalMs;
  if (intervalMs !== undefined && intervalMs !== null) {
    if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      return { ok: false, error: 'bad_params', detail: 'intervalMs 必须为正数毫秒数', payload };
    }
  }
  return { ok: true, payload };
}

/** 业务错误 → HTTP 状态（门链失败的状态由 write-gate 自己写，不在此列）。 */
function statusForActionError(error: string | undefined): number {
  switch (error) {
    case 'action_not_allowed':
    case 'tap_requires_xy_or_index':
    case 'swipe_requires_coords_or_direction':
    case 'bad_direction':
    case 'bad_key':
    case 'bad_text':
    case 'bad_mode':
    case 'bad_procedure_id':
    case 'bad_params':
    case 'bad_port':
    case 'bad_op':
    case 'bad_auto_task':
    case 'bad_idle_review':
    case 'invalid_target_host':
    case 'public_target_host':
      return 400;
    case 'outward_blocked':
      return 403;
    case 'upstream_timeout':
      return 504;
    case 'upstream_unreachable':
    case 'shot_unavailable':
      return 503;
    case 'upstream_error':
      return 502;
    case 'write_failed':
    case 'backup_failed':
      return 500;
    default:
      return 502;
  }
}

export default {
  async register(ctx) {
    ctx.addRoute(
      'GET',
      '/api/anywhere/state',
      async (req, res) => {
        try {
          const state = await getAnywhereState();
          ctx.json(res, 200, state);
        } catch {
          // 兜底降级：绝不把内部异常 / 目标令牌吐给前端。
          ctx.json(res, 200, {
            ok: false,
            error: 'anywhere_unavailable',
            target: null,
            online: false,
            summary: { online: 0, total: 4 },
            ports: null,
            procedures: [],
            capabilities: { qq: false, wechat: false, sms: false, phone: false, others: [] },
            autoTasks: [],
            autoTaskHistory: [],
            idleReview: null,
          });
        }
      },
      { readOnly: true, timeoutMs: 8000 },
    );

    ctx.addRoute(
      'GET',
      '/api/anywhere/shot',
      async (req, res) => {
        let shot;
        try {
          shot = await fetchAnywhereShot();
        } catch {
          shot = { ok: false, status: 0, contentType: '', buffer: Buffer.alloc(0), error: 'shot_unavailable' };
        }
        if (shot.ok && shot.buffer.length > 0 && shot.contentType.startsWith('image/')) {
          try {
            ctx.send(res, {
              contentType: shot.contentType,
              body: shot.buffer,
              headers: { 'Cache-Control': 'no-store' },
            });
            return;
          } catch {
            /* ctx.send 拒绝（超限 / 类型）→ 落下面的 JSON 离线形状 */
          }
        }
        ctx.json(res, 503, { ok: false, error: 'shot_unavailable', source: shot.source ?? null });
      },
      { readOnly: true, timeoutMs: 8000 },
    );

    ctx.addRoute(
      'POST',
      '/api/anywhere/act',
      async (req, res) => {
        await handleWrite(req, res, {
          pluginId: PLUGIN_ID,
          tokenFamily: TOKEN_FAMILY,
          allowedActions: ANYWHERE_WRITE_ACTIONS,
          actionFrom: 'body',
          handler: async ({ body, action }) => {
            const busGuard = guardAnywhereActionIntent(action, body, { safetyPaused: body.safetyPaused === true });
            if (!busGuard.ok) {
              ctx.json(res, 409, { ok: false, action, error: busGuard.error });
              return;
            }
            // W122：在插件边界显式保全自主日程 4 字段（procedureId/periodType/time/intervalMs），
            // 避免它们在门链与转发桥之间被静默丢弃；合法值原样透传给数据层，不做业务改写。
            const schedule = extractScheduleFields(body);
            if (!schedule.ok) {
              ctx.log('warn', `act ${action} rejected schedule field: ${schedule.error}`);
              const badStatus = statusForActionError(schedule.error);
              const badPayload: Record<string, unknown> = {
                ok: false,
                action,
                error: schedule.error,
              };
              if (typeof schedule.detail === 'string' && schedule.detail !== '') badPayload.detail = schedule.detail;
              ctx.json(res, badStatus, badPayload);
              return;
            }
            const result = await executeAnywhereAction(schedule.payload);
            if (result.ok) {
              ctx.log('info', `act ${action} ok`);
              ctx.json(res, 200, result);
              return;
            }
            ctx.log('warn', `act ${action} failed ${result.error ?? 'unknown'}`);
            const status = statusForActionError(result.error);
            const payload: Record<string, unknown> = {
              ok: false,
              action: result.action || action,
              error: result.error ?? 'anywhere_action_failed',
            };
            if (typeof result.detail === 'string' && result.detail !== '') {
              payload.detail = result.detail;
            } else if (action === 'brief' && result.error === 'action_not_allowed') {
              // 降级说明：数据层配套 2b 未落地，brief 尚未收录进 ANYWHERE_ACTIONS；
              // 插件层只先行放行门 5，执行层拒绝时沿用既有错误形状，不新增前端渲染字段。
              payload.detail = '数据层尚未收录 brief 动作（依赖 W122 配套 server 补丁），本轮在插件层放行后仍被执行层拒绝';
            }
            if (typeof result.upstreamStatus === 'number' && result.upstreamStatus > 0) {
              payload.upstreamStatus = result.upstreamStatus;
            }
            ctx.json(res, status, payload);
          },
        });
      },
      { readOnly: false, delegateTokenGate: true, timeoutMs: 15000 },
    );
  },
};
