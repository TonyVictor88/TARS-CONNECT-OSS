/**
 * Session alias / primary-key resolution pure functions（W96-2A-3 §A）。
 *
 * 纯函数模块：零 fs / I-O，不 import bridge.js，不启定时器，
 * 除 `process.env` 读取（isSessionAliasEnabled 唯一例外）外无全局副作用。
 */

/** 归属主人的两个 console 别名键（顺序即 mergeKeys 中的 console 次序）。 */
export const OWNER_CONSOLE_KEYS = Object.freeze(['console:owner', 'console:watch']);

/** 视为关闭的环境变量取值（trim + 小写后比较）。 */
export const OFF_VALUES = Object.freeze(new Set(['0', 'false', 'off']));

/** 普通对象判定（排除 null 与数组）。 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 统一归一化主人 QQ：接受 number 或 string（允许首尾空白、前导零），
 * 校验为正安全整数后返回无前导零十进制字符串；非法值一律返回 ''，绝不抛错。
 */
export function normalizeOwnerId(value) {
  if (value === undefined || value === null) return '';
  const s = String(value).trim();
  if (!s || !/^\d+$/.test(s)) return '';
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) return '';
  return String(n);
}

/** 通用 env 开关解析（默认开；仅 '0' | 'false' | 'off' 经 trim+lowercase 关闭）。 */
export function isEnvFlagEnabled(env, name) {
  const raw = env?.[name];
  if (typeof raw !== 'string') return true;
  return !OFF_VALUES.has(raw.trim().toLowerCase());
}

/**
 * A1: 别名开关。
 * `env` 可显式注入以便测试（不污染真实环境）；默认读 `process.env`。
 * 仅字符串取值落在 `'0' | 'false' | 'off'`（trim + 小写）时返回 false，
 * 其余一切情况（undefined、空串、'1'、'true'、'ON'、非字符串）返回 true。
 */
export function isSessionAliasEnabled(env = process.env) {
  return isEnvFlagEnabled(env, 'QQ_BRIDGE_SESSION_ALIAS');
}

/** Super Agent Team 模式开关，环境变量名 `QQ_BRIDGE_SUPER_AGENT_TEAM`（默认开）。 */
export function isSuperAgentTeamEnabled(env = process.env) {
  return isEnvFlagEnabled(env, 'QQ_BRIDGE_SUPER_AGENT_TEAM');
}

/**
 * A2: 判断键是否属于主人别名集合。
 * 命中 `private:<ownerQQ>`（兼容 number/string ownerQQ，内部归一化）或
 * `console:owner` / `console:watch`。非法入参不抛错，一律返回 false。
 */
export function isOwnerAliasKey(key, ownerQQ) {
  if (typeof key !== 'string') return false;
  if (OWNER_CONSOLE_KEYS.includes(key)) return true;
  const owner = normalizeOwnerId(ownerQQ);
  return owner !== '' && key === 'private:' + owner;
}

/** 判断 key 是否属于外部分会话：`group:*` 恒真；`private:*` 且非主人为真；其余假。 */
export function isExternalMessagingKey(key, ownerQQ) {
  if (typeof key !== 'string' || !key) return false;
  if (key.startsWith('group:')) return true;
  if (key.startsWith('private:')) return !isOwnerAliasKey(key, ownerQQ);
  return false;
}

/**
 * A4（私有 helper）: 列出 `state.sessions` 中值严格等于 `sid` 的键，保持对象键序。
 * 非对象 state / 无 sessions → 空数组。
 */
function keysPointingTo(sid, state) {
  if (!isPlainObject(state) || !isPlainObject(state.sessions)) return [];
  return Object.keys(state.sessions).filter((key) => state.sessions[key] === sid);
}

/**
 * A3: 把别名键解析回规范键。
 * 顺序：开关关闭原样返回 → 别名表命中 → 与 `sessionPrimary` 同 sid 时回落主键 → 原样返回。
 */
export function resolveCanonicalKey(key, state, { enabled = true } = {}) {
  if (enabled === false) return key;

  const alias = state?.sessionAliases?.[key];
  if (typeof alias === 'string' && alias !== '') return alias;

  const primary = state?.sessionPrimary;
  if (
    typeof primary === 'string' &&
    primary !== key &&
    typeof state?.sessions?.[key] === 'string' &&
    state.sessions[key] !== '' &&
    state.sessions[primary] === state.sessions[key]
  ) {
    return primary;
  }

  return key;
}

/**
 * A6: 确定性挑选某 sid 的主键。
 * 1. `sessionPrimary` 指向该 sid → 它；
 * 2. 否则成员中第一个 `private:*`；
 * 3. 否则成员中第一个键；
 * 4. 集合为空 → null。
 * 内部直接复用 A4，不调用 `keysForSession`，避免递归。
 */
export function primaryKeyFor(sid, state) {
  const sp = state?.sessionPrimary;
  if (typeof sp === 'string' && state?.sessions?.[sp] === sid) return sp;

  const members = keysPointingTo(sid, state);
  if (members.length === 0) return null;

  const privateKey = members.find((key) => typeof key === 'string' && key.startsWith('private:'));
  return privateKey ?? members[0];
}

/**
 * A5: 列出指向某 sid 的全部键（含别名键），去重；主键排第一位，
 * 其余保持 sessions 键序，别名键追加在尾部。成员为空 → `[]`。
 */
export function keysForSession(sid, state) {
  if (typeof sid !== 'string' || sid === '') {
    throw new TypeError('keysForSession: sid is required');
  }

  const base = keysPointingTo(sid, state);
  const baseSet = new Set(base);
  const extra = [];

  const aliases = state?.sessionAliases;
  if (isPlainObject(aliases)) {
    for (const key of Object.keys(aliases)) {
      if (!baseSet.has(key) && baseSet.has(aliases[key])) extra.push(key);
    }
  }

  const members = [...base, ...extra];
  const primary = primaryKeyFor(sid, state);
  if (primary !== null && members.includes(primary)) {
    return [primary, ...members.filter((key) => key !== primary)];
  }
  return members;
}

/**
 * A7: 把旧版 state 规范化为 v2（纯内存，零写盘）。
 * 返回 `{ state, changed, diff, policyError, archiveCandidates }`。
 *
 * - 只改值、不增删 sessions 键；sessionPolicies 原样保留。
 * - policy 冲突时不改任何东西，`state` 原样引用返回并带 `policyError`。
 * - 已是 v2 且对齐时幂等：返回入参同一引用，`changed=false`、`diff=[]`。
 * - `teamMode === true` 时移除所有外部分会话顶层映射（`group:*` 与非主人 `private:*`），
 *   待归档 sid 收集进 `archiveCandidates`；非 teamMode 时该字段为 `[]`。
 */
export function normalizeStateV2(raw, { ownerQQ, nowIso, migrationId = 'w96-c3-v2', teamMode = false } = {}) {
  // 入参校验（顺序固定）
  const owner = normalizeOwnerId(ownerQQ);
  if (!owner) {
    throw new TypeError('normalizeStateV2: ownerQQ is required');
  }
  if (!isPlainObject(raw)) {
    throw new TypeError('normalizeStateV2: raw state must be an object');
  }
  if (typeof nowIso !== 'string' || !nowIso.includes('T')) {
    throw new TypeError('normalizeStateV2: nowIso must be an ISO timestamp string');
  }

  const sessionsRaw = isPlainObject(raw.sessions) ? raw.sessions : {};
  const policiesRaw = isPlainObject(raw.sessionPolicies) ? raw.sessionPolicies : {};
  const migId = typeof migrationId === 'string' && migrationId !== '' ? migrationId : 'w96-c3-v2';

  const ownerKey = 'private:' + owner;
  const mergeKeys = [ownerKey, 'console:owner', 'console:watch'];

  // 2. policy 一致性检查（先做）：收集 mergeKeys 中存在于 policies 的键，保持 mergeKeys 顺序
  const policyKeys = mergeKeys.filter((key) => Object.prototype.hasOwnProperty.call(policiesRaw, key));
  const policyValues = [];
  const valueSeen = new Set();
  for (const key of policyKeys) {
    const value = policiesRaw[key];
    if (!valueSeen.has(value)) {
      valueSeen.add(value);
      policyValues.push(value);
    }
  }
  if (policyValues.length >= 2) {
    return {
      state: raw,
      changed: false,
      diff: [],
      policyError: {
        code: 'POLICY_MISMATCH',
        message: `session policies differ across owner/console keys: ${policyKeys.join(', ')}`,
        keys: policyKeys,
        values: policyValues,
      },
      archiveCandidates: [],
    };
  }

  // 3. 计算 activeSid：ownerKey → console:owner → console:watch → null
  let activeSid = null;
  if (typeof sessionsRaw[ownerKey] === 'string' && sessionsRaw[ownerKey] !== '') {
    activeSid = sessionsRaw[ownerKey];
  } else if (typeof sessionsRaw['console:owner'] === 'string' && sessionsRaw['console:owner'] !== '') {
    activeSid = sessionsRaw['console:owner'];
  } else if (typeof sessionsRaw['console:watch'] === 'string' && sessionsRaw['console:watch'] !== '') {
    activeSid = sessionsRaw['console:watch'];
  }

  // 4. 深拷贝（保留全部键）
  const next = JSON.parse(JSON.stringify(raw));
  if (!isPlainObject(next.sessions)) next.sessions = {};
  if (!isPlainObject(next.sessionPolicies)) next.sessionPolicies = {};

  // 5. 已存在的 mergeKeys 键统一指向 activeSid（不存在就不创建）
  if (activeSid !== null) {
    for (const key of mergeKeys) {
      if (Object.prototype.hasOwnProperty.call(next.sessions, key)) {
        next.sessions[key] = activeSid;
      }
    }
  }

  // 6. sessionAliases：保留已有条目；为已统一的 console 键建指向 ownerKey 的别名（绝不为 ownerKey 建自别名）
  if (!isPlainObject(next.sessionAliases)) next.sessionAliases = {};
  if (activeSid !== null) {
    for (const key of mergeKeys) {
      if (key === ownerKey) continue;
      if (Object.prototype.hasOwnProperty.call(next.sessions, key) && next.sessions[key] === activeSid) {
        next.sessionAliases[key] = ownerKey;
      }
    }
  }

  // 6.5 teamMode：移除所有外部分会话顶层映射（group:* 与非主人 private:*），并收集待归档 sid 清单
  const archiveCandidates = [];
  if (teamMode === true) {
    for (const key of Object.keys(next.sessions)) {
      if (!isExternalMessagingKey(key, owner)) continue;
      const sid = next.sessions[key];
      if (sid && sid !== activeSid) archiveCandidates.push({ key, sessionId: sid });
      delete next.sessions[key];
      delete next.sessionPolicies[key];
      delete next.sessionAliases[key];
    }
  }

  // 7. 顶层字段；已是 v2 且主键对齐时保留原 migratedAt，忽略新的 nowIso（幂等硬要求）
  const alreadyMigrated = raw.version === 2 && raw.sessionPrimary === ownerKey;
  next.sessionPrimary = ownerKey;
  next.version = 2;
  next.migrationId = migId;
  next.migratedAt =
    alreadyMigrated && typeof raw.migratedAt === 'string' && raw.migratedAt !== ''
      ? raw.migratedAt
      : nowIso;

  // 8. 幂等判定：与入参逐字节一致则返回入参同一引用
  if (JSON.stringify(next) === JSON.stringify(raw)) {
    return { state: raw, changed: false, diff: [], policyError: null, archiveCandidates: [] };
  }

  // 9. diff：顶层（version, sessionPrimary, migratedAt, migrationId）→ sessions（mergeKeys 序）→ sessionAliases（mergeKeys 序）
  const diff = [];
  const topFields = [
    ['version', next.version],
    ['sessionPrimary', next.sessionPrimary],
    ['migratedAt', next.migratedAt],
    ['migrationId', next.migrationId],
  ];
  for (const [field, to] of topFields) {
    const from = raw[field] ?? null;
    if (from !== to) diff.push({ path: field, from, to });
  }

  for (const key of mergeKeys) {
    if (!Object.prototype.hasOwnProperty.call(next.sessions, key)) continue;
    const from = sessionsRaw[key] ?? null;
    const to = next.sessions[key];
    if (from !== to) diff.push({ path: `sessions.${key}`, from, to });
  }

  const rawAliases = isPlainObject(raw.sessionAliases) ? raw.sessionAliases : {};
  for (const key of mergeKeys) {
    if (key === ownerKey) continue;
    if (!Object.prototype.hasOwnProperty.call(next.sessionAliases, key)) continue;
    const from = rawAliases[key] ?? null;
    const to = next.sessionAliases[key];
    if (from !== to) diff.push({ path: `sessionAliases.${key}`, from, to });
  }

  return { state: next, changed: true, diff, policyError: null, archiveCandidates };
}
