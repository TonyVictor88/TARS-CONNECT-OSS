/**
 * agent-name · 智能体显示名解析单实现（_shared 共享层）。
 *
 * 唯一真源：后端从 profile 的 cordis.patch.yml 预设段读出 `status.agentName`；
 * 前端只做兜底串联，本模块不写任何名字字面量，也不回退到硬编码显示名。
 *
 * 优先级：`status.agentName` → 旁证名（如 bot.nickname）→ profile id（退路标识，不是显示名）。
 */

'use strict';

/** 非空字符串：null / undefined / 非字符串 / 去空白为空 ⇒ null。 */
function nonEmpty(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * 解析展示名。
 * @param {object|null|undefined} status 状态载荷（可读 agentName）
 * @param {string|null|undefined} fallbackName 旁证名（昵称等）
 * @param {string|null|undefined} profileId profile id（仅退路标识，不是显示名）
 * @returns {string|null} 三段都空 ⇒ null
 */
export function resolveAgentName(status, fallbackName, profileId) {
  const fromStatus = nonEmpty(status && status.agentName);
  if (fromStatus) return fromStatus;
  const fromFallback = nonEmpty(fallbackName);
  if (fromFallback) return fromFallback;
  return nonEmpty(profileId);
}

/** 预设名是否未取到（true 时调用方需在退路名旁标注，不许静默显示错名）。 */
export function agentNameMissing(status) {
  return nonEmpty(status && status.agentName) == null;
}
