# TARS-CONNECT-OSS 对齐本地实况的重构与推广落地计划

> 本文以 2026-12-23 对 `J:\AI PG\TARS-CONNECT` 与 `J:\AI PG\TARS-CONNECT-OSS`（`v0.3.2`）的本地实盘核验为准，修正两份外部战略/路线图文档中的未对齐假设，并给出分 Wave 可执行清单。

---

## 一、与外部文档的 6 项真实差异核对

| 主题 | 外部文档假设 | 本地实盘真相 | 修正策略 |
| :--- | :--- | :--- | :--- |
| **`meow-memory` 许可与现状** | 需先确认 License、从零剥离 Cordis/DSH | 本地 `vivian/.../meow-memory` v`0.32.6` 已核实为 **`MIT`**；`server/memory/` 已有 `scope-guard.ts` / `vector-store.ts` / `embed-client.ts`，但 **`vector-store.ts` 仅内存 `Map` 未落盘**，且 **`embed-client.ts:55` 为 `return null` 空桩** | 不重造轮子：先以纯 Node BM25 落盘 `.tars-save` 四层存档总线，再按需接入 `qq-bridge/vendor/meow-memory-0.32.6/lib/{embed.js, vecrank.js}` 真实 ONNX 推理 |
| **`safety-supervisor` 现状** | 需在 Core / 市场新建完整版 | `server/data/local/{safety-supervisor.ts, safety-rules.ts, safety-cloud-coach.ts}` 已存在并随 OSS 分发；仅缺少独立前端面板插件目录 | 复用现有控制器与规则，补齐 UI 面板与 `.tars-save` 检疫区对接 |
| **UI Kit 基础** | 新建 `core/ui/kit/` | `plugins/_shared/` 已有 12 个共享模块（`actions.js` / `blocks.js` / `poll-guard.js` / `service-control.js` / `settings-panel.js` / `write-client.js` / `agent-name.js` 等），且已受 `W38`/`W214` 门禁守护 | 在 `plugins/_shared/` + `ui/styles.css` 上增量补齐亮色变量、Drawer / Toast / Stepper / Schema 表单，绝不另起第二套 UI Kit |
| **对话直连解耦** | 内置 `chat` 裸跑可对话 | 现役 `plugins/chat/index.ts` 硬连 `127.0.0.1:3100`（`qq-bridge`），无桥即无法对话 | 新增主干 `server/runtime/openai-compat-runtime.ts`（Lite 零桥直连 OpenAI 兼容 API），与桥模式并存并共享 `IBrainRuntime` |
| **外部 CLI 实机环境** | 以 Codex / Claude Code / Ollama / `uv` 为首批验证 | 当前开发机实测仅装 `node v24.19.0` 与 `gemini` CLI（无 `codex`/`claude`/`ollama`/`uv`） | 通用 `cli-subprocess-runner` 抽象不变，首批实机 CLI 适配器优先验证 `gemini`，同时保留 `codex`/`claude` 同构模板；Python 隔离兼容 `venv` 与 `uv` |
| **命名与隐私去痕** | 需彻底去私有化 | `plugins/chat/manifest.json`、`index.ts` 等处仍保留作者角色名 `VIVIAN`；`whalelife-adapter.mjs` 仍含 `plugin-autonomy` 的 `AGPL-3.0-only` 意图校验片段 | Core / 内置默认文案改走 `agent-name` 可配置模板；`whalelife-adapter.mjs` 严格保留在可选 `qq-bridge` 通道包内，绝不进 Core |

---

## 二、分 Wave 落地路线（单主干、零破坏增量演进）

### Wave 1（本轮已落地 · 零破坏核心底座）
- **`.tars-save` 四层存档总线**（`server/memory/tars-save.ts`）：
  - 目录契约：`saves/<slot-id>/{save.manifest.json, L1-self/, L2-episodic/, L3-social/, L4-blackboard/, quarantine/, snapshots/}`；
  - 复用 `server/memory/scope-guard.ts` 实施 `owner_private` / `group:<id>` / `public` 底层物理硬过滤；
  - 纯 Node 零新依赖 BM25 检索与持久化读写、原子写与路径穿越防护；
  - SHA-256 增量快照（`createSnapshot` / `listSnapshots` / `restoreSnapshot`）与待审检疫区（`quarantineEntry` / `resolveQuarantine`）。
- **KV-Cache 友好增量上下文与分级大脑契约**（`server/runtime/brain-contract.ts`）：
  - 正式定义 `IBrainRuntime`（Tier 1 基础对话核 / Tier 2 自主工具核 / Tier 3 旗舰原生核）；
  - 实现 `ContextDeltaAssembler`：静态 `systemPrompt` 恒定不变，动态记忆召回、情绪状态与校准提示仅按 token/字符预算游标追加于 `user` 尾段，严禁击穿长上下文 KV Prefix Cache。
- **Lite 零桥 OpenAI 兼容运行时**（`server/runtime/openai-compat-runtime.ts`）：
  - 纯 Node 24 原生 `fetch` 实现，零第三方依赖，支持 Gemini / DeepSeek / Ollama / 本地 LMC `:8080` 等 OpenAI 兼容接口；
  - 明确支持注入 `fetchImpl` 以便 100% 离线单测。
- **离线单测与 CI 门禁**：`tests/test-tars-save-and-runtime.mjs` 接入 `.github/workflows/oss-ci.yml`。

### Wave 2（路由挂载 + Lite 对话 + 记忆与存档 UI）
- 将 `.tars-save` 总线挂载为控制台受控路由（新建/切换槽位、检索/写入/检疫审批、S/L 快照回滚、`.tars-save.zip` 导出导入默认剥离密钥与路径）。
- 升级 `plugins/chat` 增加 **Lite 直连模式**（无 `qq-bridge:3100` 时自动走 `openai-compat-runtime`，有桥时保持现役路径），彻底打通“3 分钟零中间件开箱对话”。
- 在 `plugins/_shared/` 增量补齐纸感亮色变量与通用抽屉/Toast/Stepper 组件，落地「记忆与存档」与「安全中心（复用 `safety-supervisor`）」界面。
- 将 `plugins/chat` 等内置文案中的硬编码角色名改为模板化显示（保留用户自定义）。

### Wave 3（插件市场 V2 + `meow-memory` ONNX 向量增强）
- 定稿 `manifest.json` V2（补充 `meta`、`requires`、`configSchema`）与静态 `registry/index.json`（五大分类 + SHA-256 校验）。
- 落地 `plugins/marketplace` 后端安装器与商店 UI（支持搜索、分类筛选、兼容徽章、安装前权限透明确认、`onEnable`/`onDisable` 清理）。
- 打通 `embed-client.ts` 的真实 CPU ONNX 推理与 5 分钟空闲自动卸载（可选下载 `bge-small-zh-v1.5`，异常自动无感回退纯 BM25）。

### Wave 4（共享自主内核 + 外部 CLI + 旗舰拆包）
- 抽出 `WorldStateBlackboard`、自适应节拍/显著性闸门与主干本地 MCP Server（直连 `.tars-save` 暴露 `memory_search` / `memory_remember` / `watch_recall`）。
- 落地 `cli-subprocess-runner`（超时强杀、进程树清理、空目录沙箱、聊天态禁原生 Shell），先以本机已安装的 `gemini` CLI 跑通首个 Tier 2 外部 CLI 适配器，并附 `codex`/`claude` 同构模板。
- 将现役 DSH 封装为 Tier 3 插件 `runtime-dsh-pro`，将 `qq-bridge` 收敛为纯通道插件并补充 Discord / Telegram 最小适配器模板。

### Wave 5（一键启动包 + 4 步向导 + 开源推广）
- 实现 4 步首次启动 Web 向导（硬件/CLI 自动体检 → 选运行风味 → 新建或导入 `.tars-save` → 按需勾选官方插件）。
- 升级中英双语 `README.md`（增加与 OpenClaw / AstrBot / MaiBot / Project AIRI 的客观对比表、Lite 3 行 Quickstart、KV Cache 与安全治理 Slogan）。
- 录制 20–30 秒一镜到底实机演示 GIF/视频：① 陪看回溯；② 陪玩 5ms 抢鼠让权；③ 安全面板拦截脏记忆并 S/L 一键读档回滚。
- 按硬核架构复盘贴节奏发布至 Reddit `r/LocalLLaMA`、Hacker News（Show HN）、B 站、V2EX / Linux.do 并提报 `awesome-*` 榜单。

---

## 三、全程工程红线
1. **静态门禁**：所有新增模块过 `node --check`、零 `innerHTML`、零裸 `#hex`、零空 `catch {}`、离线单测全过、GitHub Actions `OSS CI` 全绿。
2. **KV Prefix Cache 不变量**：任何动态状态只允许经 `ContextDeltaAssembler` 追加在 `user` 尾段，禁止改动静态 `systemPrompt`。
3. **Fail-Closed 默认安全**：`owner_private` 跨房硬隔离在存储总线底层执行；任何高危记忆修改/恢复前先落带 SHA-256 的快照；外部 CLI 对话态默认禁原生 Shell；AGPL 适配层绝不进入 Core。
