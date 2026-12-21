# TARS-CONNECT-OSS

开源版 **TARS 控制台 + 专属 DSH 桥接 + 自主陪伴与本机键鼠操控框架**（已脱敏，不含任何个人隐私、聊天记忆、API Key 或闭源第三方宿主权重）。

> 协议：MIT（见 [LICENSE](./LICENSE)）

## 核心特性

- **插件化控制台**（`server/` + `ui/` + `plugins/`）：统一线框/语义色规范（`W38` / `W214`）。
- **自主陪伴三档互斥交互**（`plugins/see`）：
  - `只陪看`：只读看屏与字幕（不碰键鼠）
  - `通用键鼠`：本机通用模型通过 `desktop_control` 直接操控键鼠（内置前后帧 SHA-256 去重与 `batch<=8` 批处理，默认关闭写闸需手动开启）
  - `Lumine 2 小脑`：预留接口，可按需挂载独立游戏 AI Sidecar
- **代码与用户数据严格分离**：更新器只更新代码目录，永不覆盖 `qq-bridge/config.json`、`user-data/`、`state/`、`logs/`。
- **联网更新（GitHub Releases + SHA-256）**：内置 `scripts/updater.mjs`，支持版本检查、校验与配置幂等迁移。

## 快速开始（Windows）

```powershell
# 1. 运行一键初始化（自动创建隔离目录与 config.json，不覆盖已有数据）
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1

# 2. 编辑 qq-bridge\config.json，填入你的：
#    - bot.qq / bot.ownerQQ
#    - llm.baseUrl / model（任意 OpenAI 兼容接口或本地推理服务）
#    - onebot.wsUrl / httpUrl（可选，如需接入 QQ 协议端）

# 3. 跑通脱敏与更新器自检
node --test .\server\test-oss-hygiene.mjs
```

## 联网更新

```powershell
# 检查 GitHub Releases 最新版本
node .\scripts\updater.mjs check --repo <owner>/TARS-CONNECT-OSS --current 0.1.0

# 校验下载包 SHA-256
node .\scripts\updater.mjs verify --zip .\tars-connect-oss-v0.1.0.zip --sha256 <hex>
```

## 第三方组件说明

本仓库**不包含**以下外部组件（请按需自行部署并在 `config.json` 指向本地路径/端口）：
- DeepSeek Harness（DSH）桌面宿主
- OneBot / SnowLuma QQ 协议端
- 本地推理引擎与模型权重（如 llama.cpp / vLLM / Lumine 2）
- FFmpeg 与 TTS 引擎

## 安全默认值

面向新用户的 `qq-bridge/config.example.json` 默认：
- `actionGate.enabled = true`
- `actionGate.allowDesktop = false`（需在控制台手动放行）
- `actionGate.allowPhone = false`
- `actionGate.allowVoice = false`
- 群聊禁止调用 `desktop_control`，并默认拦截 `ctrl+alt+del`、`win+l`、`ctrl+shift+esc`。
