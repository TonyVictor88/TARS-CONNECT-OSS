/**
 * 写动作点击审计（契约 v1.4 §2.1 冻结）
 *
 *  - 内存环形缓冲，上限 200 条；不落地、不记 token 明文；
 *  - 冻结五字段：`{ at, pluginId, actionId, ok, ms }`（k14-judge 只校验这五字段齐备）；
 *  - 附加字段：`method` / `path` 为排障附加；`error` 为「为什么拒」的短机器码附加字段；
 *    附加字段缺省省略，不改变冻结形状，不算违规；
 *  - 只读出口：`GET /api/system/action-log` 返回最近 50 条（新的在前）。
 *
 * 字段口径：
 *  - `at`：事件时刻，epoch 毫秒**数字**（`Date.now()`）；未采用 ISO 字符串；
 *  - `ok`：布尔成败，`2xx` ⇒ `true`，非 2xx ⇒ `false`；不是字符串状态码；
 *  - `ms`：处理耗时，**整数毫秒**（入库前 `Math.round`）；
 *  - `tokenId` 仅可传非明文短标识，缺省省略；
 *  - `error`：拒绝/失败原因的短机器码（白名单 `/^[a-z0-9_]{1,32}$/`），不合规一律丢弃。
 *
 * 安全边界：
 *  - `error` 只存短机器码，**绝不存**请求体、响应体、异常栈、token 值或任何自由文本；
 *  - 不存请求体、不存响应体、不存 token 值；
 *  - 环形满员最早一条被淘汰，进程重启即清空（与 tokenAudit 同口径，内存态）。
 */

/** 单条动作审计记录。冻结五字段 + 可选附加字段。 */
export type ActionLogEntry = {
  /** 事件时刻：epoch 毫秒数字（Date.now()）。 */
  at: number;
  pluginId: string;
  actionId: string;
  /** 附加字段：HTTP 方法（契约外，便于排障）。 */
  method?: string;
  /** 附加字段：请求路径（契约外，便于排障）。 */
  path?: string;
  /** 布尔成败：2xx ⇒ true。 */
  ok: boolean;
  /** 处理耗时：整数毫秒。 */
  ms: number;
  tokenId?: string;
  /** 附加字段：拒绝/失败原因的短机器码（合规白名单内）；不是自由文本，不合规不入库。 */
  error?: string;
};

/** 环形容量：200 条。 */
export const ACTION_LOG_CAP = 200;
/** 只读出口单次返回条数：最近 50 条。 */
export const ACTION_LOG_RECENT = 50;

/** 响应层说明：历史仅存内存环形缓冲，进程重启即清零（不做持久化，属另立决定）。 */
export const ACTION_LOG_NOTE = '历史未持久化，重启清零';

/** 审计错误码白名单：小写字母 / 数字 / 下划线，1–32 字符。入库校验共用。 */
const AUDIT_ERROR_RE = /^[a-z0-9_]{1,32}$/;

/** 判定是否为合规审计错误码；非字符串或不合规一律 false。 */
function isAuditErrorCode(code: unknown): code is string {
  return typeof code === 'string' && AUDIT_ERROR_RE.test(code);
}

const ring: ActionLogEntry[] = [];

/** 追加一条审计记录；超容量淘汰最早一条。入参 `at` 可注入便于测试，缺省取当前时间。 */
export function recordAction(entry: Omit<ActionLogEntry, 'at'> & { at?: number }): void {
  const record: ActionLogEntry = {
    at: entry.at ?? Date.now(),
    pluginId: entry.pluginId,
    actionId: entry.actionId,
    ...(entry.method !== undefined ? { method: entry.method } : {}),
    ...(entry.path !== undefined ? { path: entry.path } : {}),
    ok: entry.ok,
    ms: Math.round(entry.ms),
    ...(entry.tokenId !== undefined ? { tokenId: entry.tokenId } : {}),
    // error 白名单校验：不合规丢弃该字段，不写空串、不写 undefined 占位、不抛错。
    ...(isAuditErrorCode(entry.error) ? { error: entry.error } : {}),
  };
  ring.push(record);
  if (ring.length > ACTION_LOG_CAP) ring.shift();
}

/** 取最近 n 条（新的在前）；缺省 n=50，不超过环形容量。 */
export function recentActionLog(n: number = ACTION_LOG_RECENT): ActionLogEntry[] {
  const count = Math.min(Number.isFinite(n) && n > 0 ? Math.floor(n) : ACTION_LOG_RECENT, ring.length);
  return ring.slice(ring.length - count).reverse();
}

/** 当前环形缓冲条数（验收用：核对上限 200）。 */
export function actionLogLength(): number {
  return ring.length;
}
