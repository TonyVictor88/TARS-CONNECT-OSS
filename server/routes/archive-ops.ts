/**
 * 存档写接口（核心路由，POST /api/archive）
 *
 * 动作集合（全部走同一个 POST，动作在请求体）：
 *   create（persona 人格档）| snapshot（full 全量档）| verify | restore | delete | export
 *
 * 四道门（顺序与 server/routes/gate.ts 一致）：
 *   ① 同源门 → ② Content-Type: application/json → ③ 一次性绑定 token
 *      （pluginId='archive'，族 'archive'，单次有效）→ ④ 动作白名单。
 *
 * 🔴 本路由**不走插件 feature 门**：continuityBackup 只管「持续自动备份」，
 *    不该门控手动动作；feature 闸在插件 runtime 分发层，核心路由先于它接线。
 *
 * 动作参数：
 *   create            {} → persona 人格档（轻量，≤10MB）
 *   snapshot          {} → full 全量档（瘦身，可复原项进 excluded 标来源）
 *   verify            { id }
 *   restore           { id, dryRun:true } 只出覆盖清单；{ id, confirm:true } 才执行；
 *                     root 与当前 vivian 源根不一致 → 403 root_mismatch 并回原因
 *   delete            { id, confirm:true }；旧批次（E:\qq-agent）只读，403 legacy_readonly
 *   export            { id }
 *
 * 安全边界：
 *   - id 必须过批次 id 形状正则（persona-/snap-/旧 \d{8}-\d{6}）+ resolve 前缀比对，逃逸 → 400 path_escape；
 *   - 错误响应不泄露服务端绝对路径（成功响应里的路径是用户已授权批次路径）；
 *   - 本模块不读环境变量以外的外部配置，不出站。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../plugins/write-gate.ts';
import {
  createArchive,
  createSnapshot,
  verifyArchive,
  planRestore,
  executeRestore,
  deleteArchive,
  exportArchive,
  getArchiveDetail,
  type OpsResult,
} from '../data/local/archive.ts';

const ARCHIVE_PLUGIN_ID = 'archive';

const ACTIONS = ['create', 'snapshot', 'verify', 'restore', 'delete', 'export'] as const;
type ArchiveAction = (typeof ACTIONS)[number];

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** 把数据层 OpsResult 落成 HTTP 响应。 */
function sendResult(res: ServerResponse, result: OpsResult): void {
  if (result.ok) {
    sendJson(res, 200, { ok: true, ...result.value });
    return;
  }
  sendJson(res, result.status, { ok: false, error: result.error, detail: result.detail });
}

/** 从 body 取合法 id 字符串；非法返回 null（路由映射 400 path_escape）。 */
function pickId(body: Record<string, unknown>): string | null {
  const id = body.id;
  if (typeof id !== 'string') return null;
  const trimmed = id.trim();
  return trimmed === '' ? null : trimmed;
}

export async function handleArchivePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: ARCHIVE_PLUGIN_ID,
    allowedActions: ACTIONS,
    actionFrom: 'body',
    actionDeniedError: 'invalid_action',
    handler: async ({ body, action }) => {
      const act = action as ArchiveAction;

      if (act === 'create') {
        // persona 人格档（默认轻量档）；白名单源清单与 10MB 上限在数据层。
        sendResult(res, await createArchive());
        return;
      }

      if (act === 'snapshot') {
        // full 全量档（瘦身）；node_modules / logs / 可下载二进制进 excluded，安全阀在数据层。
        sendResult(res, await createSnapshot());
        return;
      }

      // verify / restore / delete / export 都要合法 id
      const id = pickId(body);
      if (id === null) {
        sendJson(res, 400, { ok: false, error: 'path_escape', detail: 'missing_or_invalid_id' });
        return;
      }

      if (act === 'verify') {
        sendResult(res, await verifyArchive(id));
        return;
      }

      if (act === 'export') {
        sendResult(res, await exportArchive(id));
        return;
      }

      if (act === 'restore') {
        // 高危：dryRun 只出清单不写盘；confirm 严格 true 才执行。
        if (body.dryRun === true) {
          sendResult(res, await planRestore(id));
          return;
        }
        if (body.confirm === true) {
          sendResult(res, await executeRestore(id));
          return;
        }
        sendJson(res, 400, { ok: false, error: 'restore_intent_required', detail: 'restore 需 dryRun:true 出清单或 confirm:true 执行' });
        return;
      }

      if (act === 'delete') {
        if (body.confirm !== true) {
          sendJson(res, 400, { ok: false, error: 'confirm_required', detail: 'delete 需 confirm:true' });
          return;
        }
        sendResult(res, await deleteArchive(id));
      }
    },
  });
}

/**
 * 批次详情只读查询：GET /api/archive?id=<yyyyMMdd-HHmmss>。
 * 不经过写接口四道门（无 token / 无写副作用）；id 形状与前缀比对在数据层做，逃逸 400。
 */
export function handleArchiveDetail(res: ServerResponse, rawId: string): void {
  sendResult(res, getArchiveDetail(rawId));
}
