# 模板与契约总索引（给用户与 AI Agent 快速定位）

在开始改人设、改配置或开发新插件前，先看本索引，避免重复造轮子或写错位置：

| 用途 | 路径 | 说明 |
| :--- | :--- | :--- |
| **开局引导提示词** | [AGENT-SETUP.md](../AGENT-SETUP.md) | 交给用户自己的 AI Agent 完成环境检查、配置、人设与分层验收 |
| **接续部署** | [跨会话交接](../AGENT-SETUP.md#跨会话交接) | 可选的脱敏交接表和 `doctor.mjs --handoff` 检查摘要。保留原有配置和编辑稿，按现场重新核实 |
| **默认人设模板** | [user-data/persona/instructions.example.md](../user-data/persona/instructions.example.md) | 标准三段式 Markdown 模板（`身份 / 说话方式 / 安全边界`）；初始化时拷贝为编辑稿 `instructions.md`，需另验宿主生效情况 |
| **角色卡转换规范** | [docs/persona-conversion-guide.md](./persona-conversion-guide.md) | 把 SillyTavern V2/V3 JSON、PNG `chara` 卡整理为 `instructions.md` 的清洗规则与防乱说话规范 |
| **配置文件模板** | [qq-bridge/config.example.json](../qq-bridge/config.example.json) | 含安全默认值（`allowDesktop`/`allowPhone`/`allowVoice`/`allowExternalFile` 默认关闭）与联网更新仓库地址 |
| **TARS 插件开发模板** | [plugins/_template/](../plugins/_template/) | 新增控制台插件的最小骨架（`manifest.json` + `index.ts` + `ui.js` + `README.md`） |
| **TARS 插件契约与规范** | [plugins/contract/](../plugins/contract/) | 插件路由、权限、视觉样式（`W38` / `W214`：零 `innerHTML`、零裸 `#hex`、零空 `catch`）及**强制查重红线**（`findDuplicatePluginCapabilities` + `doctor` `plugin_duplicates`：严禁重名、重路由或同域重叠插件） |
| **界面美术与交互规范** | [docs/ui-style-guide.md](./ui-style-guide.md) | 全站统一规则：按钮 vs 无底线左侧发光竖标小标题、禁文字容器 `rotate(180deg)`、高风险动作二次确认与 AI 引导 |
| **运行资源清单** | [docs/runtime-requirements.md](./runtime-requirements.md) | 关键缺件、真实字段、模式和宿主边界 |
| **分层体检 CLI** | [scripts/doctor.mjs](../scripts/doctor.mjs) | 检查 Node ≥ 24、发行资源、配置、人设、可选工具和服务协议 |
| **联网更新与回滚 CLI** | [scripts/updater.mjs](../scripts/updater.mjs) | GitHub Releases 检查、SHA-256 校验、代码/数据隔离应用与回滚 |
| **电脑操控总索引** | [docs/desktop-control-and-lumine2-index.md](./desktop-control-and-lumine2-index.md) | 本机通用键鼠 `desktop_control` 与预留 `Lumine 2` 游戏小脑说明 |
| **斜杠快捷指令契约** | [docs/slash-commands.md](./slash-commands.md) | `/model global|se`、`/route`、`/reset`、`/compact`、`/rotate`、`/groups`、`/silent` 全量说明与回归红线 |
| **`dsh-superagent` 设置导引** | [docs/superagent-setup-guide.md](./superagent-setup-guide.md) | 独立 DSH 接入、`cordis.patch.yml` 最小片段、单房间模型隔离、误归档自愈与热更新实践 |
| **扩展边界与更新策略** | [docs/extension-and-update-policy.md](./extension-and-update-policy.md) | Core / Brain / Channel 分离、自定义插件目录与 `user-data/update-policy.json` 跳过策略 |
| **通用软件桥规范（Entity-First）** | [docs/entity-bridge-contract.md](./entity-bridge-contract.md) | 后续接入新软件/平台统一规范：`server/core/entity-bridge.ts` 演进为薄规则中枢（Hub），`qq-bridge` 保持 QQ 协议适配器（Adapter）定位；3 步接入、`platform:accountId:kind:nativeId:gen` 唯一键、发现≠准入、默认拒绝与短路径路由 |
| **插件上游归属与分层更新（`contract: v1` 可选字段）** | `server/plugins/loader.ts` + `server/plugins/plugin-rules.json` | 可选 `upstream`（`name` / `repo` 仅限无凭据 `https://` / `license` / `version` / `commit` / `author` / `notice`）与 `updatePolicy`（`manual` \| `verified_zip` \| `external_managed`，缺省 `manual`）；严禁盲跑 `git pull && pip install -U`，全部向上兼容旧插件 |
| **自动更新与 Agent 介入边界** | `server/routes/updater-api.ts` + `scripts/updater.mjs` | 控制台「引导与设置」提供一键全自动更新：先 `dry-run` 检校 SHA-256，干净升级自动完成（无需 Agent）；遇到本地分叉/冲突/校验失败自动暂停并弹出脱敏提示词弹窗 |
| **演进路线图** | [docs/roadmap.md](./roadmap.md) | 从低算力虚拟具身智能到真实具身准备的分阶段架构与设计约束 |
| **对齐本地重构计划** | [docs/refactor-plan-aligned.md](./refactor-plan-aligned.md) | 与本地实况对齐后的 6 项差异核对及 Wave 1–5 落地清单 |
