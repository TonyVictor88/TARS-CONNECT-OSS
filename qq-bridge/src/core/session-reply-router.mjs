// session-reply-router.mjs
// 纯函数模块：零 fs/I-O，不 import bridge.js。
// 负责把一条会话的回复消息判定回发路由：console 防泄漏优先，其次 origin，最后回落主键。

import { OWNER_CONSOLE_KEYS, primaryKeyFor } from './session-aliases.mjs';

export const CONSOLE_CHANNEL = 'console';

/**
 * 按 key 前缀判定通道类型。非字符串 key 不抛错，返回 'unknown'。
 * @param {unknown} key
 * @returns {'console'|'qq-private'|'qq-group'|'unknown'}
 */
export function channelTypeOf(key) {
  if (typeof key !== 'string') return 'unknown';
  if (key.startsWith('console:')) return 'console';
  if (key.startsWith('private:')) return 'qq-private';
  if (key.startsWith('group:')) return 'qq-group';
  return 'unknown';
}

/**
 * 是否属于 owner console 键（console:owner / console:watch）。
 * 非字符串入参不抛错，返回 false。
 * @param {unknown} key
 * @returns {boolean}
 */
export function isConsoleKey(key) {
  return OWNER_CONSOLE_KEYS.includes(key);
}

/**
 * 判定回发路由。返回对象恰好四个键，键序固定：
 * { targetKey, channelType, mode, leakPrevented }
 *
 * 判定顺序：
 * 1. sessionId 缺失 → TypeError；
 * 2. 解析当前认领中的 console 键（activeConsoleTurnKey 优先，其次 activeConsoleKeys 首项）；
 * 3. 硬防泄漏（与 enabled 无关，优先级最高）：origin 是 console 键，或认领中存在 console 键；
 * 4. enabled === false → 原样回 origin；
 * 5. 合法 origin（sessions 中该键指向当前 sessionId）→ mode 'origin'；
 * 6. 回落主键 primaryKeyFor，取不到再回 origin。
 *
 * @param {{sessionId: string, originKey?: unknown, activeConsoleTurnKey?: unknown,
 *   activeConsoleKeys?: unknown[], state?: object, enabled?: boolean}} opts
 * @returns {{targetKey: (string|null), channelType: string, mode: string, leakPrevented: boolean}}
 */
export function resolveReplyRoute({
  sessionId,
  originKey,
  activeConsoleTurnKey = null,
  activeConsoleKeys = [],
  state,
  enabled = true,
} = {}) {
  // 1. sessionId 校验：非法入参抛 TypeError，不做静默兜底。
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new TypeError('resolveReplyRoute: sessionId is required');
  }

  // 2. 解析当前认领中的 console 键。
  let consoleTurnKey = null;
  if (isConsoleKey(activeConsoleTurnKey)) {
    consoleTurnKey = activeConsoleTurnKey;
  } else if (Array.isArray(activeConsoleKeys)) {
    const hit = activeConsoleKeys.find((k) => isConsoleKey(k));
    if (hit !== undefined) consoleTurnKey = hit;
  }

  // 3. 硬防泄漏（与 enabled 无关，优先级最高）。
  // 3a. origin 本身就是 console 键：永远落 origin 自己的会话，不被认领键覆盖，不算拦截。
  if (isConsoleKey(originKey)) {
    return {
      targetKey: originKey,
      channelType: CONSOLE_CHANNEL,
      mode: 'console',
      leakPrevented: false,
    };
  }
  // 3b. 认领中存在 console 键：非 console 来源的回复被拦截，强制回到 console，绝不落 QQ 通道。
  if (consoleTurnKey !== null) {
    return {
      targetKey: consoleTurnKey,
      channelType: CONSOLE_CHANNEL,
      mode: 'console',
      leakPrevented: true,
    };
  }

  // 4. 别名开关关闭：不做主键回落，原样回 origin。
  if (enabled === false) {
    const targetKey = typeof originKey === 'string' ? originKey : null;
    return {
      targetKey,
      channelType: channelTypeOf(originKey),
      mode: 'origin',
      leakPrevented: false,
    };
  }

  // 5. 合法 origin：state.sessions 中该键确实指向当前 sessionId。
  if (typeof originKey === 'string' && state?.sessions?.[originKey] === sessionId) {
    return {
      targetKey: originKey,
      channelType: channelTypeOf(originKey),
      mode: 'origin',
      leakPrevented: false,
    };
  }

  // 6. 回落主键：primaryKeyFor 取不到时再回 origin（非字符串 origin 给 null）。
  const primary = primaryKeyFor(sessionId, state);
  const targetKey = primary ?? (typeof originKey === 'string' ? originKey : null);
  return {
    targetKey,
    channelType: channelTypeOf(targetKey),
    mode: 'primary',
    leakPrevented: false,
  };
}
