// <插件名> · 一句话职责。复制 _template 后替换本注释、pageMeta 与注册逻辑。
// 后端能力：在 register(ctx) 里用 ctx.addRoute 注册路由；handler 抛错只进插件日志，不拖垮服务。
// 契约 v1.6：本文件可额外导出 `service`（概念名 serviceDecl），把「服务控制」行交给 /api/system/services 动态汇总。
//   没有服务就不写；写错/缺 root|entry 只会丢弃该声明，不会让插件 broken（详见 docs/plugin-contract.md §14）。

export const pageMeta = {
  // ⚠ 不要写 title：显示名的唯一真源是 manifest.json 的 name。
  // 后端会用它补 pageMeta.title（server/routes/plugins.ts），改 name 一处即全站生效。
  // 只有「侧栏名必须与 manifest.name 不同」时才显式写 title，并在注释里说明原因。
  sub: '一句话副标题',
  icon: 'puzzle',
  stage: 'P1',
  featureIds: [],
};

// 【可选】服务声明示例（契约 §14）。取消注释并改成真实值后，GET /api/system/services 会自动多一行：
//   有端口 / 由 service-ops 起进程：
// export const service = {
//   label: '示例服务',
//   root: '.',                       // 服务根目录（相对仓库根）
//   entry: 'tools/example.ps1',      // 相对 root 的入口
//   ports: [9999],                   // 前端「端口」列 + 默认探活
//   mode: 'ondemand',                // resident | ondemand | external
//   includeInBatch: false,           // false = 不进「全部启动 / 全部重启」
//   tokenAction: 'example',          // 该行一次性 token 的 action 族，缺省 'service'
//   route: { start: '/api/example/service', stop: '/api/example/service', restart: '/api/example/service' },
//   actionTimeouts: { start: 45_000, stop: 20_000, restart: 60_000 },
// } as const;
//   零端口逻辑服务：ports: [] + healthPath: '/api/<id>' + customLifecycle: true（当前逻辑探活仅 low-power 接线，见 §14.5）。

export default {
  register(ctx) {
    // 示例：注册一个只读 GET 路由（按需保留或删除）。
    // POST 路由必须在 manifest.permissions 声明 api:register:post。
    // ctx.addRoute(
    //   'GET',
    //   '/api/example/hello',
    //   async (_req, res) => {
    //     ctx.json(res, 200, { ok: true });
    //   },
    //   { readOnly: true },
    // );
  },
};
