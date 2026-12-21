/**
 * 错误码单一来源（P0-2 门链统一）
 *
 * 所有写路由门链与业务失败码在此登记：错误码 → HTTP 状态 + 中文说明。
 * `/api/contract/spec` 的错误码表从本文件推导；新增错误码只改这里，不在路由里散落字面量。
 *
 * 分组：
 *  - GATE_*：write-gate.ts 五道门（含动作来源冲突）使用的固定码；
 *  - 业务码：各 handler 内部校验/落盘失败沿用的现存码，登记在此仅供契约页与前端对照，
 *    其判定逻辑仍留在各路由 handler 内。
 *
 * 注意：现存历史码与新规范码并存（`bad_request` 与 `bad_json`、`invalid_action` 与
 * `action_not_allowed`），迁移阶段不做"顺手统一"；状态以本表为准。
 */

/** 门链固定错误码（顺序即五道门顺序，供契约页按序推导）。 */
export const GATE_ERROR_CODES = [
  'origin_mismatch',
  'content_type',
  'bad_json',
  'token_invalid',
  'action_not_allowed',
  'bad_action',
] as const;

export type GateErrorCode = (typeof GATE_ERROR_CODES)[number];

export interface ErrorDef {
  /** HTTP 状态码。 */
  status: number;
  /** 中文说明（契约页/前端对照用，不直接进响应体）。 */
  message: string;
}

/** 错误码登记表：key = 响应体 `error` 字段原值。 */
export const ERROR_DEFS: Readonly<Record<string, ErrorDef>> = {
  /* ---------------- 门链五道门 + 动作来源冲突 ---------------- */
  origin_mismatch: {
    status: 403,
    message: '跨源请求被拒绝：Origin 与请求 Host 不一致。',
  },
  content_type: {
    status: 403,
    message: '请求必须声明 Content-Type: application/json。',
  },
  bad_json: {
    status: 400,
    message: '请求体不是合法的 JSON 对象。',
  },
  bad_request: {
    status: 400,
    message: '请求体非法或为空（历史码：部分路由解析失败沿用）。',
  },
  bad_action: {
    status: 400,
    message: '动作来源冲突：body.action 与路径尾段同时存在但不一致。',
  },
  token_invalid: {
    status: 403,
    message: '一次性 token 缺失、过期、已消费或绑定不匹配。',
  },
  action_not_allowed: {
    status: 400,
    message: '动作不在该端点白名单内。',
  },
  invalid_action: {
    status: 400,
    message: '动作不在白名单内（历史码：archive / system-ops 沿用）。',
  },
  action_not_declared: {
    status: 400,
    message: '动作不在该插件 manifest.actions[] 声明内（family / id 归一化均未命中）；system/system 为唯一特例。',
  },

  /* ---------------- 业务校验码（handler 内判定，登记备查） ---------------- */
  invalid_field: {
    status: 400,
    message: '请求体含白名单外字段。',
  },
  invalid_type: {
    status: 400,
    message: '字段类型不符要求。',
  },
  invalid_value: {
    status: 400,
    message: '字段值类型或枚举越界。',
  },
  invalid_enabled: {
    status: 400,
    message: 'body.enabled 必须是 boolean。',
  },
  invalid_plugin_id: {
    status: 400,
    message: 'pluginId 形态非法。',
  },
  plugin_not_found: {
    status: 404,
    message: '插件未注册。',
  },
  unknown_feature: {
    status: 404,
    message: '功能开关未注册。',
  },
  unknown_target: {
    status: 404,
    message: '操作目标不存在。',
  },
  path_escape: {
    status: 400,
    message: 'id 形态非法或路径逃逸。',
  },
  inflight: {
    status: 409,
    message: '同类写入正在进行中。',
  },
  config_corrupt: {
    status: 500,
    message: '基线配置损坏，拒绝覆写。',
  },
  backup_failed: {
    status: 500,
    message: '备份失败，操作中止。',
  },
  persist_failed: {
    status: 500,
    message: '落盘失败，原文件未改动。',
  },
  readback_mismatch: {
    status: 500,
    message: '读回比对不一致，已回滚备份。',
  },
  config_changed_outside_target: {
    status: 500,
    message: '目标键之外存在差异，拒绝写入。',
  },
  restore_intent_required: {
    status: 400,
    message: 'restore 需 dryRun:true 出清单或 confirm:true 执行。',
  },
  confirm_required: {
    status: 400,
    message: '高危动作需 confirm:true。',
  },
  see_unavailable: {
    status: 503,
    message: '陪看能力不可用：桥未在监听。',
  },
  bridge_ops_failed: {
    status: 500,
    message: '桥运维编排失败。',
  },
  protected_plugin: {
    status: 403,
    message: '受保护插件不可停用。',
  },
  mount_failed: {
    status: 500,
    message: '插件挂载失败。',
  },
  bad_zip: {
    status: 400,
    message: '导入包非法。',
  },
  too_large: {
    status: 413,
    message: '请求体或包体超过体积上限。',
  },
  feature_disabled: {
    status: 403,
    message: '功能开关未启用。',
  },
  plugin_error: {
    status: 500,
    message: '插件处理抛错。',
  },
  content_type_not_allowed: {
    status: 400,
    message: '响应 Content-Type 不在白名单。',
  },
  archive_not_found: {
    status: 404,
    message: '存档批次不存在。',
  },
  root_mismatch: {
    status: 409,
    message: '批次来源根与当前目标根不一致，拒绝恢复（防止旧批次覆盖新环境）。',
  },
  legacy_readonly: {
    status: 403,
    message: '旧批次（E:\\qq-agent\\archives）只读，不支持恢复 / 删除 / 导出。',
  },
  manifest_missing: {
    status: 500,
    message: '存档清单缺失。',
  },
  archive_too_large: {
    status: 413,
    message: '存档体积超限。',
  },
  space_guard: {
    status: 413,
    message: '空间守卫拦截：剩余空间或源体积不足。',
  },
  source_unavailable: {
    status: 500,
    message: '源不可用。',
  },
  busy: {
    status: 409,
    message: '操作繁忙。',
  },
  method_not_allowed: {
    status: 405,
    message: 'HTTP 方法不允许。',
  },
  invalid_group: {
    status: 400,
    message: '分组参数不合法',
  },
  group_not_found: {
    status: 404,
    message: '分组不存在',
  },
  group_exists: {
    status: 409,
    message: '分组名称已存在',
  },
  group_member_conflict: {
    status: 409,
    message: '服务已归属其他分组',
  },
};

/** 取错误码对应 HTTP 状态；未登记码回退 `fallback`（默认 500）。 */
export function statusForError(code: string, fallback = 500): number {
  const def = ERROR_DEFS[code];
  return def ? def.status : fallback;
}

/** 取错误码中文说明；未登记码返回空串。 */
export function messageForError(code: string): string {
  return ERROR_DEFS[code]?.message ?? '';
}
