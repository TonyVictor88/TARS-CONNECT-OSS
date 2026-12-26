# TARS-CONNECT-OSS

[![OSS CI](https://github.com/TonyVictor88/TARS-CONNECT-OSS/actions/workflows/oss-ci.yml/badge.svg)](https://github.com/TonyVictor88/TARS-CONNECT-OSS/actions/workflows/oss-ci.yml)
[![Release](https://img.shields.io/github/v/release/TonyVictor88/TARS-CONNECT-OSS)](https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/latest)
[![QQ 交流群](https://img.shields.io/badge/QQ%E4%BA%A4%E6%B5%81%E7%BE%A4-1141377556-12B7F5)](./README.md#欢迎交流与反馈)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**Built for Long-Context Local LLMs & Safe Embodied Companionship.**  
**面向长上下文本地大模型与安全治理的个人 AI 陪伴控制台：裸跑仅需 Node.js 24，无缝兼容联网 API 与外部 CLI，先构建虚拟具身底座，并为真实具身智能做好准备。**

[发行包下载](https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/latest) · [3 分钟开箱](#lite-3-分钟开箱无需-qq-桥) · [核心能力](#核心能力与-v042-亮点) · [更新日志](./CHANGELOG.md) · [模板与契约索引](./docs/templates-and-contracts.md) · [演进路线图](./docs/roadmap.md) · [QQ 交流群 `1141377556`](#欢迎交流与反馈)

---

## 选择你的发行包（`v0.4.11`）

| 发行包 | 类型 | 是否内置 Node | 适用场景 | 校验清单 |
| :--- | :--- | :--- | :--- | :--- |
| `tars-connect-oss-v0.4.11.zip` | `full` 完整版 | 需 Node ≥ 24 | 含控制台 + 可选 QQ 桥源码与完整组件 | `manifest.json` |
| `tars-connect-oss-core-v0.4.11.zip` | `core` 极简核心 | 需 Node ≥ 24 | 纯 Web 对话 / 记忆 / 实体 / 知识库 / 安全治理，不含 QQ 桥 | `manifest-core.json` |
| `tars-connect-oss-portable-v0.4.11.zip` | `full` 便携版 | 内置 Node `24.19.0` | Windows 免装环境，解压即用（完整版） | `manifest-portable.json` |
| `tars-connect-oss-core-portable-v0.4.11.zip` | `core` 便携版 | 内置 Node `24.19.0` | Windows 免装环境，解压即用（极简核心） | `manifest-core-portable.json` |

> `v0.4.11` Release 同时附带 `plugins-manifest.json` 与 **15 个独立插件 ZIP**（统一 `<id>/` 布局，包含默认启用的受保护底座 `entity`、`knowledge`、`archive` 等 12 个开箱核心页），新增统一可插拔大脑注册表 `BrainRegistry`（见 [docs/brain-plugin-contract.md](./docs/brain-plugin-contract.md)）并修复 `v0.4.10` 独立复测全部 9 项缺陷。每个主发行包内置 `official-hashes.json` 官方基线哈希清单，首次自动升级即可完成本地改动检测。完整 SHA-256 见对应 `manifest*.json`。通用软件桥契约见 [docs/entity-bridge-contract.md](./docs/entity-bridge-contract.md)。

---

## Lite 3 分钟开箱（无需 QQ 桥）

前置要求：**Node.js >= 24**（便携版已内置 Node `24.19.0`，可跳过安装）。

```powershell
# 1. 克隆并初始化配置模板（不覆盖已有用户数据）
git clone https://github.com/TonyVictor88/TARS-CONNECT-OSS.git && cd TARS-CONNECT-OSS
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1

# 2. 启动控制台（http://127.0.0.1:3210）
#    在 user-data/lite-chat.json 或环境变量 OPENAI_BASE_URL + OPENAI_MODEL 中填入任意 OpenAI 兼容端点即可开聊
node .\server\index.ts
```

控制台内置核心面板：
- **对话（`chat`）**：Lite 直连 / 桥接双模式，自动接入 `.tars-save` 记忆召回与引用强化。
- **存档与记忆（`archive`）**：整合历史批次备份与 `.tars-save` 四层存档槽、纯 BM25 / 可选 ONNX 检索、动态引用加权、空闲两阶段整理及 S/L 快照回滚。
- **安全与动作闸（`gate`）**：统一动作闸与安全中心（已并入原 `safety-supervisor`），提供动作开关、一键全封、四态熔断、审计事件、HTTP `409` 幂等冲突治理、记忆检疫与回滚。
- **插件市场（`marketplace`）**：五大分类静态注册表（`registry/index.json`），透明展示 `installMode`（`direct` / `bundled` / `protected`）与 `riskTier`（`low` / `medium` / `high`），支持一键启停与本地 ZIP 校验安装。
- **引导与设置（`contract`）**：内置 4 步首次启动向导弹窗（可随时在 `#help` 顶部重开）、契约参考与全局设置。

---

## 核心能力与 `v0.4.8` 亮点

1. **`.tars-save` 四层存档 + 动态记忆强化**：
   - 多槽位隔离、`owner_private` 底层物理硬过滤、待审检疫审批与 SHA-256 完整性校验 S/L 回滚；
   - Lite 回复成功后自动累加 `citeCount` / `lastCitedAt`（`computeDynamicMemoryFactor()`），提供 `POST /api/saves/cite` 与两阶段 `POST /api/saves/idle-compact`（先快照固化、后压缩）；`/api/memory/health` 暴露真实容量水位（`fillPercent` / `triggerPercent` / `shouldCompress`）。
2. **`Entity-First` 信息中枢与上游组件治理**：
   - `server/core/entity-bridge.ts` 作为薄规则中枢（Hub），`qq-bridge` 保持 QQ 协议适配器（Adapter）定位，通过 `GET /api/hub/status` 实时暴露授权、发现、适配器与路由分流读数；
   - `manifest.json` 支持可选 `upstream` 与 `updatePolicy`（`manual` / `verified_zip` / `external_managed`），插件市场支持官方 `plugins-manifest.json` SHA-256 核验与受控 ZIP 更新（严禁盲跑 `git pull && pip install -U`）。
3. **10 用例独立裁判 Eval 门禁**：
   - 内置 `eval/chat-eval-suite-v1.json` 与 `scripts/run-chat-eval.mjs`，强制独立裁判（拦截 `/v1` 与 `/v1/chat/completions` 等价端点自评），缺分或基线口径不一致统一返回 `inconclusive`（退出码 `2`）。
4. **长上下文 KV 缓存友好 & 换脑不失忆**：
   - `IBrainRuntime` Tier 1–3 分级契约 + 静态 System Prompt + `user` 尾段增量注入（`assembleUserWithDelta`），降低本地模型重复预填充开销。
5. **低门槛体检修复、主动陪伴与安全治理**：
   - 「引导与设置」提供纯离线可视化体检与修复卡片（绝不自动探测端口或误触计费），态势感知支持 4 档热度与双卡 GPU 精细探测；
   - 四道写门 + 默认全关的动作闸模板 + 600ms 急停与键鼠看门狗；前端零构建、零 `innerHTML`、严格遵循 `W38` 色板与 `W214` 卫生扫描。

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

## 项目来源与愿景

`TARS-CONNECT-OSS` 脱胎于一套在真实日常环境中长期运行的个人 AI 伴侣与本地多模型控制台系统。我们将**个人隐私、聊天记忆、API Key、第三方闭源权重与本机硬编码路径全部剥离脱敏**，保留可复用的控制台框架、桥接层、安全闸门、记忆引擎、体检工具与更新包升级机制。

- **终极目标**：在纯本地环境下以尽可能低的算力，让本地模型持续感知、思考与行动；同时无缝兼容联网大模型与外部 CLI——先构建虚拟具身底座，并为未来接入真实具身智能做好准备。
- **核心原则**：Core / Brain / Channel 解耦；统一动作闸与可迁移契约；所有升级走校验更新包 + `--dry-run` 预览 + `.rollback/` 自动回滚。

---

## 核心应用场景

| 场景 | 说明 |
| :--- | :--- |
| **Web / QQ 双模式 AI 伴侣** | 无桥时直接走 OpenAI 兼容 Lite 模式；接入 QQ / OneBot 桥接后支持群聊多轮语境、表情与图像处理（独立图片 OCR 预读入口需按宿主确认）。 |
| **自主陪伴与屏幕共看（三档互斥）** | `只陪看`（只读看屏与字幕）→ `通用键鼠`（本地模型 `desktop_control`，帧去重 + `batch<=8` + 一键急停）→ `Lumine 2 小脑`（预留游戏 AI Sidecar 接口）。 |
| **本地 / 云端混合大脑控制台** | 统一管理本地推理引擎与云端模型路由；遇到云端配额耗尽（`429`）时按宿主策略核对回退结果。 |
| **SillyTavern / 通用角色卡转换** | 按 [角色卡指南](./docs/persona-conversion-guide.md) 提取设定，并用 `doctor.mjs` 检查编辑稿。 |
| **AI Agent 协作与插件二次开发** | 自带 `plugins/_template/` 骨架与 `plugins/contract/` 契约文档；新增插件必须通过能力查重（`plugin_duplicates`）及 `W38` / `W214` 检查。 |

---

## 架构一览

```mermaid
flowchart LR
    U["用户 / Web 对话 / QQ 群聊与私聊"] --> UI["TARS Web 控制台 (server/ + ui/ + plugins/)"]
    U <--> B["可选 qq-bridge 桥接层"]
    UI <--> B
    UI --> SAV["记忆与存档 (.tars-save / BM25 / 可选 ONNX)"]
    UI --> G["统一安全与动作闸 (gate / actionGate)"]
    G --> D["desktop_control / 只读陪看 / 扩展插件"]
    UI --> M["分级大脑路由 (IBrainRuntime Tier 1-3)"]
    M --> L1["本地引擎 (Ollama / llama.cpp / ninfer-all)"]
    M --> L2["云端 API (OpenAI 兼容 / Gemini / DeepSeek)"]
    M --> L3["外部 CLI / 独立 DSH 主脑"]
    UP["GitHub Releases 更新包 (.zip + manifest*.json)"] --> UPG["scripts/updater.mjs (SHA-256 + 备份 + 回滚)"]
```

---

## 部署模式与当前交付边界

先读 [运行资源清单](./docs/runtime-requirements.md) 与 [扩展边界与更新策略](./docs/extension-and-update-policy.md)。

| 组件 / 路径 | 说明 | 是否必需 |
| :--- | :--- | :--- |
| **TARS 控制台**（本仓库） | 界面、插件、记忆总线、动作闸、`doctor.mjs`、`run-chat-eval.mjs` 与更新器 | 必需 |
| **DSH 主脑**（独立安装） | 通过 `dsh.baseUrl` 指向已确认服务（桥缺省回环 `3080`） | 桥接 Pro 编排需要 |
| **本地 / 云端模型** | 任意 OpenAI 兼容端点，或本地引擎 | 聊天与推理需要 |
| **Python Sidecar / QQ 桥** | `see` / `wd-tagger` / `tts` 等增强组件；无 QQ 需求可选 `core` 包 | 可选 |

> **当前版本未包含**：英文版 README、`core` Docker 镜像、`onboard` CLI 与桌面伴侣小窗（暂缓规划）。

---

## 最省心用法：让你的 AI Agent 帮你部署

打开 [AGENT-SETUP.md](./AGENT-SETUP.md)，把里面的整段提示词**复制发给你的 AI 编程助手**（Antigravity / Claude Code / Codex / Cursor / Gemini CLI 等），由助手检查环境、适配配置，按 [角色卡指南](./docs/persona-conversion-guide.md) 初始化人设并逐项汇报可用性。

开发新插件或查契约直接看：[docs/templates-and-contracts.md](./docs/templates-and-contracts.md)。

---

## 手动快速开始（Windows）

**前置要求**：[Node.js >= 24](https://nodejs.org/)（便携版已内置 Node `24.19.0`）。`ffmpeg`、`Python / RapidOCR`、`QQ / OneBot` 均为可选增强。

```powershell
# 1. 初始化目录、config.json 与默认人设模板（不覆盖已有用户数据）
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1

# 2. 离线预检
node .\scripts\doctor.mjs --offline --json

# 3. 双击 start.bat 启动控制台（http://127.0.0.1:3210）
#    另开终端执行 node .\scripts\doctor.mjs --live --json
#    停止当前实例用 stop.bat，可指定控制台端口，例如 stop.bat 3211
```

控制台按模块位置解析仓库根，与启动目录无关。旧批次只读目录默认在 `legacy/archives`（可用 `TARS_LEGACY_ARCHIVE_DIR` 覆盖）；`TARS_ARCHIVE_ROOT` 仅重定向 Vivian 和新归档，不重定向桥配置。

---

## 使用更新包升级与回滚

以下用户数据路径不会被更新包直接覆盖或删除：
`qq-bridge/config.json`、`qq-bridge/state/`、`qq-bridge/runtime-hints.json`、`launcher-config.json`、`plugins/custom/`、`user-data/plugins/`、`user-data/`、`state/`、`logs/`、`archives/`、`persona/`、`runtime/`、`.env`、`dsh/`、`SnowLuma/`、`tools/`。

如需跳过指定内置组件（例如移除 QQ 链路），请在 `user-data/update-policy.json` 配置 `skipComponents` 与 `preservePaths`（详见 [扩展边界与更新策略](./docs/extension-and-update-policy.md)）。

### 方式一：联网拉取并升级

```powershell
# 1. 检查 GitHub Releases 是否有新版本
node .\scripts\updater.mjs check --repo TonyVictor88/TARS-CONNECT-OSS --target .

# 2. 下载到临时目录并预览，不更改目标文件
node .\scripts\updater.mjs upgrade --repo TonyVictor88/TARS-CONNECT-OSS --target . --dry-run

# 3. 校验大小与 SHA-256 → 备份到 .rollback/txn-*/ → 应用更新并幂等迁移配置
node .\scripts\updater.mjs upgrade --repo TonyVictor88/TARS-CONNECT-OSS --target .
```

### 方式二：离线 / 手动更新包部署

```powershell
# 1. 校验本地下载的更新包 SHA-256（以 manifest.json 为准）
node .\scripts\updater.mjs verify --zip .\tars-connect-oss-v0.4.7.zip --sha256 <hex>

# 2. 预览变更
node .\scripts\updater.mjs apply --zip .\tars-connect-oss-v0.4.7.zip --sha256 <hex> --target . --dry-run

# 3. 正式应用更新包
node .\scripts\updater.mjs apply --zip .\tars-connect-oss-v0.4.7.zip --sha256 <hex> --target .

# 4. 停写后按实际备份目录回滚（rollback 会实际写入，不支持 --dry-run）
node .\scripts\updater.mjs rollback --backup .\.rollback\<实际备份目录名> --target .
```

---

## 新模板中的动作闸

以下字段位于 `qq-bridge/config.json` 的 `socialV2` 下：

- `actionGate.enabled = true`
- `actionGate.allowDesktop = false`（需在控制台手动放行）
- `actionGate.allowPhone = false`
- `actionGate.allowVoice = false`
- `actionGate.allowExternalFile = false`

启用总闸时，桌面、手机、语音和外部文件只接受显式布尔值 `true` 放行。旧配置缺失这些字段时会保持关闭；关闭总闸或整段配置缺失时仍沿用旧版旁路语义，不应视作安全配置。多人环境请先读 [桌面控制说明](./docs/desktop-control-and-lumine2-index.md) 并核对实际会话身份。

---

## 欢迎交流与反馈

- **技术交流 QQ 群**：**`1141377556`**（部署答疑、插件开发、本地模型调优与体验反馈）
- 如果这个项目对你有帮助，欢迎点一个 **Star** ⭐，或通过 **Issues / Pull Requests** 分享你的插件、场景与改进建议！
