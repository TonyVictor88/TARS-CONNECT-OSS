# TARS-CONNECT-OSS

**在你的电脑上，养一个看得见屏幕、读得懂群聊、记得住人设、能安全可控操作电脑、并且支持更新包无痛升级的本地 AI 机器人。**

> 协议：MIT（见 [LICENSE](./LICENSE)） · 当前版本：`v0.2.2` · 更新日志：[CHANGELOG.md](./CHANGELOG.md) · 模板与契约总索引：[docs/templates-and-contracts.md](./docs/templates-and-contracts.md)

---

## 项目来源

`TARS-CONNECT-OSS` 脱胎于一套在真实日常环境中长期运行的个人 AI 伴侣与本地多模型控制台系统。最初它只是为了解决几个很具体的痛点：

- 聊天机器人接了 QQ 却“看不清图、跟不上群聊上下文、动不动触发 `429` 失联”；
- 本地模型与云端模型切换全靠手改配置文件，状态不同步，还容易把长对话搞爆；
- 想让 AI 陪看屏幕甚至帮忙点一下电脑，但没有统一的权限闸门、急停开关与操作审计；
- 每次升级代码都提心吊胆，生怕覆盖自己辛苦调好的人设、记忆、配置和插件。

于是我们将整套系统里的**个人隐私、聊天记忆、API Key、第三方闭源权重与本机硬编码路径全部剥离脱敏**，保留最核心、可复用的控制台框架、桥接层、安全闸门、体检工具与更新包升级机制，开源为 **TARS-CONNECT-OSS**。

---

## 项目目标与愿景

1. **人人可部署的本地机器人底座**：普通用户下载后不需要懂一堆散落的脚本，既可以 3 步手动启动，也可以直接把 [AGENT-SETUP.md](./AGENT-SETUP.md) 交给自己的 AI Agent（Antigravity / Codex / Claude Code / Cursor 等）全自动完成环境检查、配置与人设导入。
2. **代码与数据彻底分离、按更新包无痛升级**：所有版本均以 **GitHub Release 更新包（`.zip` + `manifest.json` + `SHA-256`）** 发布；更新包跳过用户数据、记忆和人设，现有配置只补缺省键。可用 `--dry-run` 预览变更，按 `.rollback/` 中的备份回滚。
3. **默认安全、边界清晰**：电脑键鼠、手机控制、语音外呼等高权限动作默认全部关闭，须在控制台手动放行；群聊天然隔离危险操作，零隐式越权。
4. **完全解耦的开放生态**：不强制绑定任何单一模型或主脑——可接本地 `llama.cpp` / `Ollama` / `ninfer-all` / 任意 OpenAI 兼容 API，也可独立挂载 `DSH` 主脑，方便社区按契约扩展自己的插件。

---

## 核心应用场景

| 场景 | 你能用它做什么 |
| :--- | :--- |
| **QQ 群聊 / 私聊常驻 AI 伴侣** | 接入 OneBot/QQ 桥接，支持群聊多轮语境理解、表情互动、图片 `1600px` 清晰度与 CPU RapidOCR 预读，让 AI 真正“看清图里的字再开口”。 |
| **自主陪伴与屏幕共看（三档互斥）** | `只陪看`（只读看屏与字幕，零风险）→ `通用键鼠`（本地模型通过 `desktop_control` 操控键鼠，帧去重 + `batch<=8` + 一键急停）→ `Lumine 2 小脑`（预留独立游戏 AI Sidecar 接口）。 |
| **本地 / 云端混合大脑控制台** | 在同一界面统一管理本地推理引擎与云端模型路由；遇到云端配额耗尽（`429`）时可自动降级回本地兜底，避免群聊卡死。 |
| **SillyTavern / 通用角色卡无损迁移** | 附带 [persona-conversion-guide.md](./docs/persona-conversion-guide.md) 与 `doctor.mjs` 完整性校验，让你的 AI Agent 把现有角色卡转换为防乱说话、零占位符残留的人设文件。 |
| **AI Agent 协作与插件二次开发** | 自带 `plugins/_template/` 开发骨架与 `plugins/contract/` 契约文档，所有前端改动遵循统一色板与卫生规范（`W38` / `W214`），便于个人或团队持续扩展功能模块。 |

---

## 架构一览

```mermaid
flowchart LR
    U["用户 / QQ 群聊 / 私聊"] --> B["qq-bridge 桥接层"]
    UI["TARS Web 控制台 (server/ + ui/ + plugins/)"] <--> B
    B --> G["安全动作闸 (actionGate)"]
    G --> D["desktop_control / 只读陪看 / 扩展插件"]
    B --> M["主脑路由 (解耦)"]
    M --> L1["本地引擎 (Ollama / llama.cpp / ninfer-all)"]
    M --> L2["云端 API (OpenAI 兼容 / Gemini / DeepSeek)"]
    M --> L3["独立 DSH 主脑 (可选)"]
    UP["GitHub Releases 更新包 (.zip + manifest.json)"] --> UPG["scripts/updater.mjs (SHA-256 + 备份 + 回滚)"]
```

---

## 部署模式（可按需自由组合，互不强绑定）

| 组件 / 路径 | 说明 | 是否必需 |
| :--- | :--- | :--- |
| **TARS 控制台**（本仓库） | 界面、插件、动作闸、`doctor.mjs` 与更新包升级器 | 必需 |
| **DSH 主脑**（独立文件夹安装） | 与本仓库完全解耦，升级或换版本不影响 TARS；在 `config.json` 填 `dsh.url`（默认 `http://127.0.0.1:3220`）即可接入 | 可选 |
| **本地 / 云端模型** | 不装 DSH 也能直接接 Ollama / llama.cpp / 任意 OpenAI 兼容 API（填 `llm.baseUrl`） | 二选一或搭配 |
| **外部 Agent 控制**（Antigravity / Codex / Claude Code 等） | 可直接用你的 AI Agent 执行 `AGENT-SETUP.md` 完成部署、转换角色卡，或调用本仓库 CLI/接口 | 可选（不用也能手动 3 步跑） |

---

## 最省心用法：让你的 AI Agent 帮你部署

打开 [AGENT-SETUP.md](./AGENT-SETUP.md)，把里面的整段提示词**复制发给你的 AI 编程助手**（Antigravity / Claude Code / Codex / Cursor / Gemini CLI 等），它会自动帮你完成环境检查、配置、人设初始化（含 **SillyTavern JSON/PNG 角色卡按 [persona-conversion-guide.md](./docs/persona-conversion-guide.md) 无损转换**）与全链路体检。

开发新插件或查契约直接看：[docs/templates-and-contracts.md](./docs/templates-and-contracts.md)（直达 `plugins/_template/`、`plugins/contract/` 与默认人设模板）。

---

## 手动快速开始（Windows）

**前置要求**：[Node.js >= 24](https://nodejs.org/)（用于直跑 TypeScript）。`ffmpeg`、`Python / RapidOCR`、`QQ / OneBot` 均为可选增强。

```powershell
# 1. 初始化目录、config.json 与默认人设模板（不覆盖已有用户数据）
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1

# 2. 全链路体检（支持 --json）
node .\scripts\doctor.mjs

# 3. 双击 start.bat 启动控制台（http://127.0.0.1:3210）
#    停止：双击 stop.bat
```

---

控制台按模块位置解析仓库根，与启动目录无关。旧批次只读目录默认在 `legacy/archives`，如需沿用其他位置请显式设置 `TARS_LEGACY_ARCHIVE_DIR`。已有 `TARS_ARCHIVE_ROOT` 只重定向 Vivian 和新归档，不能重定向桥配置。两个归档目录请保持分离。

## 联网更新（按更新包部署，代码/数据严格分离，一键回滚）

本仓库通过 **GitHub Releases 更新包** 分发（每次发行包含 `tars-connect-oss-v<version>.zip` 与校验清单 `manifest.json`）。以下路径不会从更新包直接覆盖或删除。
`qq-bridge/config.json`、`qq-bridge/state/`、`user-data/`、`state/`、`logs/`、`archives/`、`persona/`、`runtime/`、`.env`、`dsh/`、`SnowLuma/`、`tools/`。

应用前请停用写入服务并核对预览中的 `created`、`replaced` 和 `migrateConfig`。配置迁移会单独备份原文件并补齐缺失字段，已有字段值保留。请保护含原始配置的本地备份。应用出错时更新器尝试撤回本次写入，若进程中断，请使用对应的 `backupDir` 手动回滚。新格式备份只删除本次新增且内容未变化的文件，遇到 `conflicts` 请保留现场、逐项核对。旧格式备份缺少哈希和新增清单，只能覆盖恢复已有副本。

发行维护者请在独立 Git 仓库中执行 `node scripts/pack-release.mjs`，它只打包已提交的 HEAD。增加内置插件、资源或运行时组件时同步核对发行清单及安装验收。

### 方式一：拉取并部署最新更新包

```powershell
# 1. 检查 GitHub Releases 是否有新版本更新包
node .\scripts\updater.mjs check --repo TonyVictor88/TARS-CONNECT-OSS --target .

# 2. 预览将更新的更新包内容（不实际写入磁盘）
node .\scripts\updater.mjs upgrade --repo TonyVictor88/TARS-CONNECT-OSS --target . --dry-run

# 3. 自动下载 manifest.json + .zip 更新包 → 校验大小与 SHA-256 → 备份到 .rollback/txn-*/ → 应用更新并幂等迁移配置
node .\scripts\updater.mjs upgrade --repo TonyVictor88/TARS-CONNECT-OSS --target .
```

### 方式二：离线 / 手动更新包部署

```powershell
# 1. 校验本地下载的更新包 SHA-256
node .\scripts\updater.mjs verify --zip .\tars-connect-oss-v0.2.2.zip --sha256 <hex>

# 2. 预览更新（不写入）
node .\scripts\updater.mjs apply --zip .\tars-connect-oss-v0.2.2.zip --sha256 <hex> --target . --dry-run

# 3. 正式应用更新包
node .\scripts\updater.mjs apply --zip .\tars-connect-oss-v0.2.2.zip --sha256 <hex> --target .

# 4. 如需一键回滚到更新前状态
node .\scripts\updater.mjs rollback --backup .\.rollback\<实际备份目录名> --target .
```

---

## 安全默认值

- `actionGate.enabled = true`
- `actionGate.allowDesktop = false`（需在控制台手动放行）
- `actionGate.allowPhone = false`
- `actionGate.allowVoice = false`

兼容提示：启用总闸时，桌面、手机、语音和外部文件只接受显式布尔值 `true` 放行。旧配置缺失这些字段时会保持关闭，请在控制台逐项核对。关闭总闸或整段配置缺失时仍沿用旧版的旁路语义，不应视作安全配置。
- 群聊禁止调用 `desktop_control`，并默认拦截 `ctrl+alt+del`、`win+l`、`ctrl+shift+esc`。

---

## 欢迎交流与反馈

如果这个项目对你有帮助，欢迎点一个 **Star** ⭐，或者通过 **Issues / Pull Requests** 分享你的插件、场景和改进建议！
