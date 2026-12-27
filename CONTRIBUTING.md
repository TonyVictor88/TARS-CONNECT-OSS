# 参与贡献（Contributing to TARS-CONNECT-OSS）

欢迎为 **TARS-CONNECT-OSS** 贡献代码、插件、角色卡模板或文档改进！本仓库主打 **Node.js 24+ 零构建、纯原生 JS/CSS、全动态插件架构**，上手门槛极低。

---

## 1. 本地开发（无需 `npm install`）

```powershell
git clone https://github.com/TonyVictor88/TARS-CONNECT-OSS.git
cd TARS-CONNECT-OSS
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1
node .\server\index.ts --port 3210
```

> 后端直接由 Node 24 原生执行 TypeScript，前端在 `ui/` 与 `plugins/*/ui.js` 中刷新浏览器即可生效。

---

## 2. 开发一个全动态插件

推荐直接复制骨架目录 `plugins/_template/` 开始：

1. 在 `plugins/<your-id>/manifest.json` 中声明路由、权限与可选动态元数据：
   - `navCategory`：`"daily" | "foundation" | "adapters" | "system"`（默认侧栏分组）
   - `topologyRole`：`"runtime" | "adapter" | "brain" | "actuator" | "observer"`（自动接入总览动态拓扑）
   - `chrome`：`{ "hide": false, "nativeServiceBar": false }`（通用顶栏控制条提示）
   - `upstream` / `updatePolicy`：如封装第三方开源项目，声明合法 `https://` 仓库链接与更新策略
2. 如需接入独立大模型/外部 CLI 大脑，请查阅 [docs/brain-plugin-contract.md](./docs/brain-plugin-contract.md) 并导出 `registerBrains(registry)`。
3. 所有界面变更必须严格遵守 [docs/ui-style-guide.md](./docs/ui-style-guide.md)（纯黑冷青色板、直角 ≤2px、零裸 `#hex`、零 `innerHTML`、零空 `catch {}`）。

### 发布社区插件（无需把代码合入主仓）

社区作者可以把插件代码保留在**自己的 GitHub 仓库**中，按以下两步即可上架或分享安装：

1. **在自己的 GitHub 仓库发布 Release `.zip`**（目录顶层或子目录包含 `manifest.json` + `index.ts` / `ui.js`，可附带 `plugins-manifest.json`）：
   - 用户可直接打开 TARS 控制台 → **插件市场** → **从 GitHub 安装**，粘贴 `owner/repo` 或 Release `.zip` 链接一键校验安装。
2. **上架到官方插件市场目录**：向本仓的 `registry/index.json` 提交一个仅含几行元数据的 PR（无需提交插件源码）：
   ```json
   {
     "id": "my-plugin",
     "name": "我的社区插件",
     "category": "actuators",
     "version": "1.0.0",
     "tier": 2,
     "core": false,
     "repo": "your-name/tars-plugin-my-plugin",
     "downloadUrl": "https://github.com/your-name/tars-plugin-my-plugin/releases/download/v1.0.0/my-plugin-1.0.0.zip",
     "sha256": "<64位小写SHA-256>",
     "requires": { "node": ">=24", "os": ["win32", "linux", "darwin"], "gpuVramMb": 0 },
     "permissions": ["api:register:get", "ui:render"],
     "installMode": "direct",
     "riskTier": "low",
     "description": "一句话说明插件用途"
   }
   ```

---

## 3. 提交 PR 前必跑门禁

```powershell
# 开源脱敏与安全卫生
node --test server/test-oss-hygiene.mjs

# 前端色板与插件卫生审计
node --test server/test-w38-color-audit.mjs server/test-w214-plugins-hygiene.mjs

# 核心解耦与动态插件架构回归
node --test tests/test-v0410-retest-fixes.mjs tests/test-dynamic-plugin-architecture.mjs
```

### 提交红线（CI 强制拦截）
- 严禁提交任何个人隐私、真实 QQ 号、API Key、凭据文件或本机绝对路径；
- 严禁修改冻结的 9 成员 `PluginCtx` 与 8 键 `ctx.ui`；
- 核心代码与 `core` 变体严禁静态引入 `qq-bridge/`；
- 严禁在前端使用 `innerHTML`、`eval`、裸 `#hex`（`:root` 除外）或绕过 `write-client.js` 裸调 `/api/tokens`。

---

## 4. 交流与选题

- 在 **[GitHub Discussions](https://github.com/TonyVictor88/TARS-CONNECT-OSS/discussions)** 分享你的想法或自研插件 Showcase；
- 在 **[Issues](https://github.com/TonyVictor88/TARS-CONNECT-OSS/issues)** 提交 Bug 报告或新插件提案。
