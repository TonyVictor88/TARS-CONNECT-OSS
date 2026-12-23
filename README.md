# TARS-CONNECT-OSS

**Built for Long-Context Local LLMs & Safe Embodied Companionship.**  
**在纯本地环境下以尽可能低的算力，让本地模型像人一样持续感知、思考与行动；无缝兼容联网大模型与外部 CLI，先构建虚拟具身底座，并为真实具身智能做准备。**

> 协议：MIT（见 [LICENSE](./LICENSE)） · 当前已发布：`v0.4.1` · 更新日志：[CHANGELOG.md](./CHANGELOG.md) · 模板与契约总索引：[docs/templates-and-contracts.md](./docs/templates-and-contracts.md)

---

## Lite 3 分钟开箱（无需 QQ 桥 / 零额外中间件）

前置要求：**Node.js >= 24**。

```powershell
# 1. 克隆并初始化配置模板
git clone https://github.com/TonyVictor88/TARS-CONNECT-OSS.git && cd TARS-CONNECT-OSS
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1

# 2. 启动控制台（http://127.0.0.1:3210），配置 user-data/lite-chat.json 或 OPENAI_BASE_URL + OPENAI_MODEL 即可开聊
node .\server\index.ts
```

控制台内置：**对话（Lite / 桥接双模式）** · **记忆与存档（`.tars-save` + 纯 BM25 / 可选 ONNX + S/L 回滚）** · **安全中心（`safety-supervisor`）** · **插件市场（五大分类静态注册表）** · **首次向导（4 步体检）**。

---

## 赛道定位与横向对比

| 维度 | **TARS-CONNECT-OSS** | **OpenClaw** | **AstrBot** | **MaiBot** | **Project AIRI** |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 本地优先、强安全治理的单一自我具身陪伴平台 | 全能个人执行 Agent | 多 IM 通用 Agent 框架 | QQ 拟人数字生命 | 开源 AI VTuber |
| **安全与防呆** | 四道写门 + 隐私域物理硬隔离 + 记忆检疫/S&L 回滚 + 600ms 急停 | 通用权限 | 通用权限 | 群聊拟人为主 | 表现力为主 |
| **长上下文 KV 缓存** | 静态 System Prompt + `user` 尾段增量注入，保长上下文 KV 命中 | 云端多轮为主 | 插件易改前缀 | QQ 语境为主 | 轻量对话为主 |
| **换脑不失忆** | `.tars-save` 四层存档总线 + `IBrainRuntime` Tier 1–3 | 扁平文件 | 插件依赖 | 内置记忆库 | 实验底座 |
| **运行依赖** | **裸跑仅需 Node 24**，零构建、零 `innerHTML` | TS + 多端网关 | Python 3.12+ | Python + Dashboard | Vue / WebGPU |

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

**终极目标：在纯本地环境下以尽可能低的算力，让本地模型像人一样持续感知、思考与行动；同时无缝兼容联网大模型，接入更强云端智慧时同样获得完整能力——先构建虚拟具身智能底座，并为将来接入真实具身智能做好准备。**

围绕这一目标，本项目坚持以下原则：

1. **纯本地低算力基线，联网高智可增强**：纯本地模式下通过主脑/小脑分层与事件驱动降低开销，让普通本机也能常驻；接入云端大模型时直接复用同一套工具、记忆与感知通道，释放更高阶的推理与决策能力。
2. **统一动作闸与可迁移契约**：桌面操控、聊天通道、只读陪看与预留游戏/硬件侧车共用统一的权限总闸（`actionGate`）、急停与审计边界；默认模板关闭桌面写操作、手机操作、语音和外部文件。
3. **Core / Brain / Channel 解耦**：主体以 Linux / macOS / Windows 桌面端为虚拟具身宿主（Android 仅作延伸使用），未来可将虚拟执行器替换为真实传感器与执行端，无需推倒重来（详见 [演进路线图](./docs/roadmap.md)）。
4. **可部署、可升级、可回滚**：可交给自己的 AI 编程助手按 [AGENT-SETUP.md](./AGENT-SETUP.md) 协助部署（先核对 [运行资源清单](./docs/runtime-requirements.md)）；升级走更新包与 `--dry-run` 预览，支持自定义跳过策略与 `.rollback/` 自动回滚。


---

## 核心应用场景

| 场景 | 你能用它做什么 |
| :--- | :--- |
| **QQ 群聊 / 私聊常驻 AI 伴侣** | 接入 OneBot/QQ 桥接，支持群聊多轮语境理解、表情互动、支持图像处理。独立图片 OCR 预读入口尚需确认。 |
| **自主陪伴与屏幕共看（三档互斥）** | `只陪看`（只读看屏与字幕，需确认画面范围和隐私）→ `通用键鼠`（本地模型通过 `desktop_control` 操控键鼠，帧去重 + `batch<=8` + 一键急停）→ `Lumine 2 小脑`（预留独立游戏 AI Sidecar 接口）。 |
| **本地 / 云端混合大脑控制台** | 在同一界面统一管理本地推理引擎与云端模型路由；遇到云端配额耗尽（`429`）时需结合宿主策略核对回退结果。 |
| **SillyTavern / 通用角色卡转换** | 助手按[角色卡指南](./docs/persona-conversion-guide.md) 提取设定，用 `doctor.mjs` 检查编辑稿，运行时装载另行核对。 |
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
    M --> L3["独立 DSH 主脑 (普通聊天)"]
    UP["GitHub Releases 更新包 (.zip + manifest.json)"] --> UPG["scripts/updater.mjs (SHA-256 + 备份 + 回滚)"]
```

---

## 部署模式与当前交付边界

先读 [运行资源清单](docs/runtime-requirements.md) 与 [扩展边界与更新策略](docs/extension-and-update-policy.md)。控制台插件规则、桥安装补丁及 MIT 净室文档存储已随仓内置；Android 包仍需核对 `SPEC.md` 与布局。

| 组件 / 路径 | 说明 | 是否必需 |
| :--- | :--- | :--- |
| **TARS 控制台**（本仓库） | 界面、插件、动作闸、`doctor.mjs` 与更新包升级器 | 必需 |
| **DSH 主脑**（独立安装） | 通过 `dsh.baseUrl` 指向已确认的服务，桥缺省回环 3080 | 普通文本聊天需要 |
| **本地 / 云端模型** | 模型管理与列表探测可单独验证，`llm.baseUrl` 不能替代聊天适配 | 依宿主而定 |
| **编程助手** | 建议按 `AGENT-SETUP.md` 进行环境适配、配置、人设与逐项验收 | 推荐 |

---

## 最省心用法：让你的 AI Agent 帮你部署

打开 [AGENT-SETUP.md](./AGENT-SETUP.md)，把里面的整段提示词**复制发给你的 AI 编程助手**（Antigravity / Claude Code / Codex / Cursor / Gemini CLI 等），由助手检查环境、适配配置，按 [角色卡指南](./docs/persona-conversion-guide.md) 初始化人设并逐项汇报可用性。

开发新插件或查契约直接看：[docs/templates-and-contracts.md](./docs/templates-and-contracts.md)（直达 `plugins/_template/`、`plugins/contract/` 与默认人设模板）。

---

## 手动快速开始（Windows）

**前置要求**：[Node.js >= 24](https://nodejs.org/)（用于直跑 TypeScript）。`ffmpeg`、`Python / RapidOCR`、`QQ / OneBot` 均为可选增强。

```powershell
# 1. 初始化目录、config.json 与默认人设模板（不覆盖已有用户数据）
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1

# 2. 根据提示补齐官方资源并填写人设，再运行离线预检
node .\scripts\doctor.mjs --offline --json

# 3. 双击 start.bat 启动控制台（http://127.0.0.1:3210）
#    另开终端执行 node .\scripts\doctor.mjs --live --json
#    停止当前实例用 stop.bat，可指定控制台端口，例如 stop.bat 3211
```

---

控制台按模块位置解析仓库根，与启动目录无关。旧批次只读目录默认在 `legacy/archives`，如需沿用其他位置请显式设置 `TARS_LEGACY_ARCHIVE_DIR`。已有 `TARS_ARCHIVE_ROOT` 只重定向 Vivian 和新归档，不能重定向桥配置。两个归档目录请保持分离。

## 使用更新包与本地备份

本仓库通过 **GitHub Releases 更新包** 分发（每次发行包含 `tars-connect-oss-v<version>.zip` 与校验清单 `manifest.json`）。以下路径不会从更新包直接覆盖或删除。
`qq-bridge/config.json`、`qq-bridge/state/`、`qq-bridge/runtime-hints.json`、`launcher-config.json`、`plugins/custom/`、`user-data/plugins/`、`user-data/`、`state/`、`logs/`、`archives/`、`persona/`、`runtime/`、`.env`、`dsh/`、`SnowLuma/`、`tools/`。

如果你移除了 QQ 链路或需要跳过指定内置组件，可在 `user-data/update-policy.json` 配置 `skipComponents` 与 `preservePaths`（详见 [扩展边界与更新策略](./docs/extension-and-update-policy.md)）。

应用前请停用写入服务并核对预览中的 `created`、`replaced` 和 `migrateConfig`。配置迁移会单独备份原文件并补齐缺失字段，已有字段值保留。请保护含原始配置的本地备份。应用出错时更新器尝试撤回本次写入，若进程中断，请使用对应的 `backupDir` 手动回滚。新格式备份只删除本次新增且内容未变化的文件，遇到 `conflicts` 请保留现场、逐项核对。旧格式备份缺少哈希和新增清单，只能覆盖恢复已有副本。

发行维护者请在独立 Git 仓库中执行 `node scripts/pack-release.mjs`，它只打包已提交的 HEAD。增加内置插件、资源或运行时组件时同步核对发行清单及安装验收。

### 方式一：拉取并部署最新更新包

```powershell
# 1. 检查 GitHub Releases 是否有新版本更新包
node .\scripts\updater.mjs check --repo TonyVictor88/TARS-CONNECT-OSS --target .

# 2. 下载到临时目录并预览，不更改目标文件
node .\scripts\updater.mjs upgrade --repo TonyVictor88/TARS-CONNECT-OSS --target . --dry-run

# 3. 自动下载 manifest.json + .zip 更新包 → 校验大小与 SHA-256 → 备份到 .rollback/txn-*/ → 应用更新并幂等迁移配置
node .\scripts\updater.mjs upgrade --repo TonyVictor88/TARS-CONNECT-OSS --target .
```

### 方式二：离线 / 手动更新包部署

```powershell
# 1. 校验本地下载的更新包 SHA-256
node .\scripts\updater.mjs verify --zip .\tars-connect-oss-v0.4.1.zip --sha256 <hex>

# 2. 解压到临时目录并预览，不更改目标文件
node .\scripts\updater.mjs apply --zip .\tars-connect-oss-v0.4.1.zip --sha256 <hex> --target . --dry-run

# 3. 正式应用更新包
node .\scripts\updater.mjs apply --zip .\tars-connect-oss-v0.4.1.zip --sha256 <hex> --target .

# 4. 停写后指定本次返回的 backupDir。rollback 会实际写入，不支持 --dry-run。
node .\scripts\updater.mjs rollback --backup .\.rollback\<实际备份目录名> --target .
```

---

## 新模板中的动作闸

以下字段位于 `qq-bridge/config.json` 的 `socialV2` 下。

- `actionGate.enabled = true`
- `actionGate.allowDesktop = false`（需在控制台手动放行）
- `actionGate.allowPhone = false`
- `actionGate.allowVoice = false`
- `actionGate.allowExternalFile = false`

兼容提示：启用总闸时，桌面、手机、语音和外部文件只接受显式布尔值 `true` 放行。旧配置缺失这些字段时会保持关闭，请在控制台逐项核对。关闭总闸或整段配置缺失时仍沿用旧版的旁路语义，不应视作安全配置。

默认模板关闭群聊桌面写入。状态和截图的边界不同，不能从桌面写入开关推断截图权限。多人环境请先读[桌面控制说明](./docs/desktop-control-and-lumine2-index.md)并核对实际会话身份。

---

## 欢迎交流与反馈

如果这个项目对你有帮助，欢迎点一个 **Star** ⭐，或者通过 **Issues / Pull Requests** 分享你的插件、场景和改进建议！
