/**
 * W97-CORE 角色分组纯函数模块（契约 G2 §2.3 / §1.2，设计 §5.1、§5.2）。
 *
 * 纯函数模块：零 I/O —— 不 import fs/path/http/net/child_process，
 * 不起定时器，不读 process.env；除本文件内自实现的 ownerQQ 归一外无外部依赖。
 *
 * 持久化状态结构（state/social-v2.json 的 socialV2.roleGroups）：
 * {
 *   version: 1,
 *   updatedAt: <number>,
 *   updatedBy: <string>,
 *   groups: { [groupId]: RoleGroup }
 * }
 *
 * RoleGroup:
 * {
 *   id, name, description, system, agentPreset,
 *   model: { provider, model, reasoningEffort? } | null,
 *   modelEpoch: <正整数>,
 *   members: <string[]>,
 *   defaultForScopes: <string[]>,
 *   updatedAt, updatedBy
 * }
 */

/** 内置分组 ID 常量（顺序即默认状态树中的键序）。 */
export const DEFAULT_ROLE_GROUP_IDS = Object.freeze({
  MASTER: 'master-brain',
  GROUP_OPS: 'group-ops',
  PRIVATE_ASSISTANT: 'private-assistant',
  RESEARCH_HELPER: 'research-helper'
});

/** 内置分组定义（system 标记以契约 §1.2 为准：仅 master-brain 为 system:true）。 */
const BUILTIN_DEFS = Object.freeze([
  {
    id: 'master-brain',
    name: '主脑核心',
    description: '唯一顶层 VIVIAN 主脑（private:owner + console:owner + console:watch）',
    system: true,
    agentPreset: 'vivian',
    defaultForScopes: ['master']
  },
  {
    id: 'group-ops',
    name: 'QQ 群外勤组',
    description: '默认承接所有未显式归组的 QQ 群子代理',
    system: false,
    agentPreset: 'vivian-qq-child',
    defaultForScopes: ['group']
  },
  {
    id: 'private-assistant',
    name: '外部私聊助手组',
    description: '默认承接所有非主人 QQ 私聊子代理',
    system: false,
    agentPreset: 'vivian-qq-child',
    defaultForScopes: ['external-private']
  },
  {
    id: 'research-helper',
    name: '专项研究组',
    description: '主脑按需委派的独立研究/查证子代理组',
    system: false,
    agentPreset: 'vivian-qq-child',
    defaultForScopes: []
  }
]);

/** slug 校验：小写字母 / 数字 / 连字符，2..40 字符。 */
const SLUG_RE = /^[a-z0-9-]{2,40}$/;

/** 普通对象判定（排除 null 与数组）。 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 深度克隆纯数据（对象 / 数组 / 标量），保证变更器不回写入参。 */
function deepClone(value) {
  if (Array.isArray(value)) return value.map(deepClone);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = deepClone(entry);
    return out;
  }
  return value;
}

/** 按 ID 取内置分组定义，自定义组返回 null。 */
function builtinDef(id) {
  return BUILTIN_DEFS.find((def) => def.id === id) || null;
}

/** 构造一个内置分组的默认实例。 */
function defaultGroup(def, now) {
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    system: def.system,
    agentPreset: def.agentPreset,
    model: null,
    modelEpoch: 1,
    members: [],
    defaultForScopes: [...def.defaultForScopes],
    updatedAt: typeof now === 'number' ? now : 0,
    updatedBy: 'system'
  };
}

/**
 * 归一化主人 QQ：兼容 number / string，去前导零，校验正安全整数；非法返回 ''。
 * 口径与 session-aliases 的 normalizeOwnerId 一致，本模块零依赖故文件内自实现。
 */
function normalizeOwnerIdLocal(value) {
  if (value === undefined || value === null) return '';
  const s = String(value).trim();
  if (!s || !/^\d+$/.test(s)) return '';
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) return '';
  return String(n);
}

/** 校验并归一化 scope 字符串列表；非法输入回落 fallback。 */
function normalizeScopeList(list, fallback) {
  if (!Array.isArray(list)) return Array.isArray(fallback) ? [...fallback] : [];
  return list.filter((scope) => typeof scope === 'string' && scope !== '');
}

/**
 * 创建默认角色分组状态树。
 * @param {number} now 时间戳（毫秒），默认 0
 * @returns 全新状态对象（深拷贝，与其他实例互不引用）
 */
export function createRoleGroupsState(now = 0) {
  const groups = {};
  for (const def of BUILTIN_DEFS) groups[def.id] = defaultGroup(def, now);
  return {
    version: 1,
    updatedAt: typeof now === 'number' ? now : 0,
    updatedBy: 'system',
    groups
  };
}

/**
 * 校验并归一化模型覆盖对象。
 * 合法 { provider, model, reasoningEffort? }（provider/model 为非空字符串，
 * reasoningEffort 若是字符串则保留，否则丢弃该字段）→ 返回新对象；
 * null / undefined / 缺 provider 或 model → null。不抛错，不返回原引用。
 */
export function normalizeModelOverride(input) {
  if (!isPlainObject(input)) return null;
  const provider = input.provider;
  const model = input.model;
  if (typeof provider !== 'string' || provider.trim() === '') return null;
  if (typeof model !== 'string' || model.trim() === '') return null;
  const out = { provider, model };
  if (typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim() !== '') {
    out.reasoningEffort = input.reasoningEffort;
  }
  return out;
}

/** 清洗单个分组条目；损坏字段安全降级，不抛错。 */
function sanitizeGroup(key, entry) {
  const def = builtinDef(key);
  const system = def ? def.system : false;
  const name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name : (def ? def.name : key);
  const description = typeof entry.description === 'string' ? entry.description : (def ? def.description : '');
  const agentPreset = typeof entry.agentPreset === 'string' && entry.agentPreset.trim() !== ''
    ? entry.agentPreset
    : (def ? def.agentPreset : 'vivian-qq-child');
  const model = normalizeModelOverride(entry.model);
  const modelEpoch = Number.isInteger(entry.modelEpoch) && entry.modelEpoch >= 1 ? entry.modelEpoch : 1;
  const members = Array.isArray(entry.members)
    ? entry.members.filter((member) => typeof member === 'string' && member !== '')
    : [];
  const defaultForScopes = Array.isArray(entry.defaultForScopes) && entry.defaultForScopes.every(
    (scope) => typeof scope === 'string' && scope !== ''
  )
    ? [...entry.defaultForScopes]
    : (def ? [...def.defaultForScopes] : []);
  const updatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
  const updatedBy = typeof entry.updatedBy === 'string' && entry.updatedBy !== '' ? entry.updatedBy : 'system';
  return { id: key, name, description, system, agentPreset, model, modelEpoch, members, defaultForScopes, updatedAt, updatedBy };
}

/**
 * 清洗与补齐内置系统分组，损坏字段安全降级，不抛错。
 * groups 非对象 → 重建默认；缺内置组 → 补回；system 按内置 ID 强制；
 * members 非数组 → []；defaultForScopes 非法 → 内置默认；model 走 normalizeModelOverride；
 * modelEpoch 非正整数 → 1。合法输入幂等（内容保持不变）。
 */
export function sanitizeRoleGroupsState(raw) {
  if (!isPlainObject(raw)) return createRoleGroupsState(0);

  const version = Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : 1;
  const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : 0;
  const updatedBy = typeof raw.updatedBy === 'string' && raw.updatedBy !== '' ? raw.updatedBy : 'system';

  const groups = {};
  if (isPlainObject(raw.groups)) {
    for (const [key, entry] of Object.entries(raw.groups)) {
      if (!isPlainObject(entry)) continue;
      groups[key] = sanitizeGroup(key, entry);
    }
  }
  for (const def of BUILTIN_DEFS) {
    if (!groups[def.id]) groups[def.id] = defaultGroup(def, 0);
  }
  return { version, updatedAt, updatedBy, groups };
}

/** 按 key 与主人号归类路由 scope：'master' | 'group' | 'external-private' | ''。 */
function classifyScope(key, ownerId) {
  if (typeof key !== 'string') return '';
  if (key === 'console:owner' || key === 'console:watch') return 'master';
  if (ownerId && key === `private:${ownerId}`) return 'master';
  if (key.startsWith('group:')) return 'group';
  if (key.startsWith('private:')) return 'external-private';
  return '';
}

/**
 * 解析房间 key 归属的分组（设计 §5.1 顺序）：
 * ① 显式 members 命中该 key 的组；
 * ② 按 key 类型匹配 defaultForScopes 的分组（同 scope 多组取 groups 键序第一个）；
 * ③ 兜底 group-ops / private-assistant / master-brain（对应三类 scope）。
 * 永不返回 null：兜底 master-brain；若 master-brain 也被删则返回 null。
 * ownerQQ 兼容数字 / 字符串，做前导零归一。
 */
export function resolveRoleGroupForKey(roleGroupsState, key, ownerQQ) {
  const groups = isPlainObject(roleGroupsState) && isPlainObject(roleGroupsState.groups)
    ? roleGroupsState.groups
    : null;
  if (!groups) return null;

  const owner = normalizeOwnerIdLocal(ownerQQ);
  const scope = classifyScope(key, owner);

  // ① 显式 members 优先
  for (const group of Object.values(groups)) {
    if (Array.isArray(group.members) && group.members.includes(key)) return group;
  }

  // ② defaultForScopes 匹配（键序第一个）
  if (scope) {
    for (const group of Object.values(groups)) {
      if (Array.isArray(group.defaultForScopes) && group.defaultForScopes.includes(scope)) return group;
    }
  }

  // ③ 兜底
  const fallbackId = scope === 'group'
    ? DEFAULT_ROLE_GROUP_IDS.GROUP_OPS
    : scope === 'external-private'
      ? DEFAULT_ROLE_GROUP_IDS.PRIVATE_ASSISTANT
      : DEFAULT_ROLE_GROUP_IDS.MASTER;
  return groups[fallbackId] || groups[DEFAULT_ROLE_GROUP_IDS.MASTER] || null;
}

/** 从全局默认 dsh 配置提取生效模型；缺 provider/model → null。 */
function modelFromDshCfg(cfg) {
  if (!isPlainObject(cfg)) return null;
  const provider = cfg.provider;
  const model = cfg.model;
  if (typeof provider !== 'string' || provider.trim() === '') return null;
  if (typeof model !== 'string' || model.trim() === '') return null;
  const out = { provider, model };
  out.reasoningEffort = typeof cfg.reasoningEffort === 'string' ? cfg.reasoningEffort : null;
  return out;
}

/**
 * 解析分组最终生效模型（设计 §5.1 覆盖顺序）：
 * 分组 model 非空 → 返回分组覆盖（新引用）；否则回落 defaultDshCfg；
 * 分组不存在 → 回落 defaultDshCfg；defaultDshCfg 也缺 → null。
 */
export function resolveEffectiveModelForGroup(roleGroupsState, groupId, defaultDshCfg) {
  const group = isPlainObject(roleGroupsState) && isPlainObject(roleGroupsState.groups) && typeof groupId === 'string'
    ? roleGroupsState.groups[groupId]
    : null;
  if (group && isPlainObject(group.model)) return { ...group.model };
  return modelFromDshCfg(defaultDshCfg);
}

/** 深拷贝状态入参；入参非法时给一个空底座，避免变更器踩空。 */
function cloneState(state) {
  return deepClone(isPlainObject(state) ? state : {});
}

/**
 * 增改分组（纯函数，深拷贝入参，不修改原 state）。
 * 新建自定义组：system:false、modelEpoch:1、members:[]、defaultForScopes:[]；
 * 已存在则合并 name/description/agentPreset/defaultForScopes（不改 id/system/model）；
 * 不允许通过 payload 把非内置组改成 system:true。
 * slug 不合法 → { state: 原引用, changed:false, error:'invalid-slug' }；
 * 无实质变化 → changed:false 且 state 为原引用。
 */
export function upsertRoleGroup(state, payload, { by = '', at = Date.now() } = {}) {
  if (!isPlainObject(payload) || typeof payload.id !== 'string' || !SLUG_RE.test(payload.id)) {
    return { state, changed: false, error: 'invalid-slug' };
  }
  const id = payload.id;
  const base = cloneState(state);
  if (!isPlainObject(base.groups)) base.groups = {};
  const existing = base.groups[id];

  if (!existing) {
    const group = {
      id,
      name: typeof payload.name === 'string' && payload.name.trim() !== '' ? payload.name : id,
      description: typeof payload.description === 'string' ? payload.description : '',
      system: false,
      agentPreset: typeof payload.agentPreset === 'string' && payload.agentPreset.trim() !== ''
        ? payload.agentPreset
        : 'vivian-qq-child',
      model: null,
      modelEpoch: 1,
      members: [],
      defaultForScopes: normalizeScopeList(payload.defaultForScopes, []),
      updatedAt: typeof at === 'number' ? at : Date.now(),
      updatedBy: typeof by === 'string' ? by : ''
    };
    base.groups[id] = group;
    base.version = Number.isInteger(base.version) && base.version >= 1 ? base.version : 1;
    base.updatedAt = group.updatedAt;
    base.updatedBy = group.updatedBy;
    return { state: base, changed: true, groupId: id, group };
  }

  const def = builtinDef(id);
  const next = { ...existing };
  if (typeof payload.name === 'string' && payload.name.trim() !== '') next.name = payload.name;
  if (typeof payload.description === 'string') next.description = payload.description;
  if (typeof payload.agentPreset === 'string' && payload.agentPreset.trim() !== '') {
    next.agentPreset = payload.agentPreset;
  }
  if (Array.isArray(payload.defaultForScopes)) {
    next.defaultForScopes = normalizeScopeList(payload.defaultForScopes, existing.defaultForScopes);
  }
  next.system = def ? def.system : false; // 强制：payload 不能抬升 system 标记

  if (JSON.stringify(existing) === JSON.stringify(next)) {
    return { state, changed: false, groupId: id };
  }
  next.updatedAt = typeof at === 'number' ? at : Date.now();
  next.updatedBy = typeof by === 'string' ? by : '';
  base.groups[id] = next;
  base.updatedAt = next.updatedAt;
  base.updatedBy = next.updatedBy;
  return { state: base, changed: true, groupId: id, group: next };
}

/**
 * 删除非系统分组。master-brain（system:true）拒绝删除 →
 * { state: 原引用, changed:false, error:'system-group-protected' }；
 * 不存在 → changed:false, error:'not-found'；成功则删组并带走其 members，changed:true。
 */
export function deleteRoleGroup(state, groupId, { by = '', at = Date.now() } = {}) {
  const groups = isPlainObject(state) && isPlainObject(state.groups) ? state.groups : null;
  const group = groups && typeof groupId === 'string' ? groups[groupId] : null;
  if (!group) return { state, changed: false, error: 'not-found' };
  if (group.system === true) return { state, changed: false, error: 'system-group-protected' };

  const base = cloneState(state);
  const removedMembers = Array.isArray(base.groups[groupId].members)
    ? [...base.groups[groupId].members]
    : [];
  delete base.groups[groupId];
  base.updatedAt = typeof at === 'number' ? at : Date.now();
  base.updatedBy = typeof by === 'string' ? by : '';
  return { state: base, changed: true, groupId, removedMembers };
}

/**
 * 把成员 key 分配到分组。同一 memberKey 只能属于一个组：先从前属组 members 移除。
 * memberKey 非空字符串、groupId 存在才生效；已在该组 → changed:false；成功 → changed:true。
 */
export function assignMemberToRoleGroup(state, memberKey, groupId, { by = '', at = Date.now() } = {}) {
  if (typeof memberKey !== 'string' || memberKey === '') {
    return { state, changed: false, error: 'invalid-member-key' };
  }
  const groups = isPlainObject(state) && isPlainObject(state.groups) ? state.groups : null;
  const target = groups && typeof groupId === 'string' ? groups[groupId] : null;
  if (!target) return { state, changed: false, error: 'not-found' };

  let priorId = '';
  for (const [gid, group] of Object.entries(groups)) {
    if (Array.isArray(group.members) && group.members.includes(memberKey)) {
      priorId = gid;
      break;
    }
  }
  if (priorId === groupId) return { state, changed: false, groupId, memberKey };

  const base = cloneState(state);
  if (priorId && Array.isArray(base.groups[priorId].members)) {
    base.groups[priorId].members = base.groups[priorId].members.filter((member) => member !== memberKey);
  }
  const targetGroup = base.groups[groupId];
  if (!Array.isArray(targetGroup.members)) targetGroup.members = [];
  targetGroup.members.push(memberKey);
  targetGroup.updatedAt = typeof at === 'number' ? at : Date.now();
  targetGroup.updatedBy = typeof by === 'string' ? by : '';
  base.updatedAt = targetGroup.updatedAt;
  base.updatedBy = targetGroup.updatedBy;
  return { state: base, changed: true, groupId, memberKey };
}

/**
 * 设置分组模型覆盖。modelOverride 走 normalizeModelOverride；传 null = 清除覆盖恢复默认。
 * 组不存在 → changed:false, error:'not-found'；内容变化时 modelEpoch 自增 1 并写 updatedAt/updatedBy；
 * 无变化 → changed:false。
 */
export function setRoleGroupModel(state, groupId, modelOverride, { by = '', at = Date.now() } = {}) {
  const groups = isPlainObject(state) && isPlainObject(state.groups) ? state.groups : null;
  const group = groups && typeof groupId === 'string' ? groups[groupId] : null;
  if (!group) return { state, changed: false, error: 'not-found' };

  const nextModel = normalizeModelOverride(modelOverride);
  const prevModel = isPlainObject(group.model) ? { ...group.model } : null;
  if (JSON.stringify(prevModel) === JSON.stringify(nextModel)) {
    return { state, changed: false, groupId, model: prevModel, modelEpoch: group.modelEpoch };
  }

  const base = cloneState(state);
  const targetGroup = base.groups[groupId];
  const prevEpoch = Number.isInteger(targetGroup.modelEpoch) && targetGroup.modelEpoch >= 1
    ? targetGroup.modelEpoch
    : 1;
  targetGroup.model = nextModel;
  targetGroup.modelEpoch = prevEpoch + 1;
  targetGroup.updatedAt = typeof at === 'number' ? at : Date.now();
  targetGroup.updatedBy = typeof by === 'string' ? by : '';
  base.updatedAt = targetGroup.updatedAt;
  base.updatedBy = targetGroup.updatedBy;
  return { state: base, changed: true, groupId, model: nextModel, modelEpoch: targetGroup.modelEpoch };
}
