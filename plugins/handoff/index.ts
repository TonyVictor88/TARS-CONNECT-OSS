// handoff · 双端切换（W37-A 一等插件）。
// 核心 `/api/handoff` 与一次性 token 族（pluginId/family = handoff）已由 server/routes/handoff-ops.ts 提供，
// 插件不得重复声明核心保留前缀 ⇒ routes / actions 均为空，register 零注册。
export const pageMeta = {
  title: '双端切换',
  sub: '单 VIVIAN 活跃持有 · 手动授权切换 · 存档点与局域网互通',
  icon: 'swap',
  stage: 'P4',
  featureIds: [],
};

export default {
  register() {}
};