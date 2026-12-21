// plugins · 插件清单。核心 /api/plugins 已由服务端实现，本插件零注册（核心前缀被插件声明即 broken）。
export const pageMeta = { sub: '插件清单 · 启用/校验/重载（P2）', icon: 'puzzle', stage: 'P2', featureIds: [] };

export default {
  register() {}
};
