# TARS-CONNECT-OSS

开源版 **TARS 控制台 + 专属 DSH 桥接 + 自主陪伴与本机键鼠操控框架**（已脱敏，不含任何个人隐私、聊天记忆、API Key 或闭源第三方宿主权重）。

> 协议：MIT（见 [LICENSE](./LICENSE)） · 当前版本：`v0.2.1` · 更新日志：[CHANGELOG.md](./CHANGELOG.md) · 模板与契约总索引：[docs/templates-and-contracts.md](./docs/templates-and-contracts.md)

## 最省心用法：让你的 AI Agent 帮你部署

打开 [AGENT-SETUP.md](./AGENT-SETUP.md)，把里面的整段提示词**复制发给你的 AI 编程助手**（Antigravity / Claude Code / Codex / Cursor / Gemini CLI 等），它会自动帮你完成环境检查、配置、人设初始化（含 **SillyTavern JSON/PNG 角色卡按 [persona-conversion-guide.md](./docs/persona-conversion-guide.md) 无损转换**）与全链路体检。

开发新插件或查契约直接看：[docs/templates-and-contracts.md](./docs/templates-and-contracts.md)（直达 `plugins/_template/`、`plugins/contract/` 与默认人设模板）。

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

## 联网更新（代码/数据严格分离，支持一键回滚）

更新器**只覆盖代码文件**，永不碰 `qq-bridge/config.json`、`qq-bridge/state/`、`user-data/`、`state/`、`logs/`、`archives/`、`persona/`。

```powershell
# 1. 检查 GitHub Releases 最新版本
node .\scripts\updater.mjs check --repo TonyVictor88/TARS-CONNECT-OSS --current 0.2.0

# 2. 校验下载包 SHA-256
node .\scripts\updater.mjs verify --zip .\tars-connect-oss-v0.2.0.zip --sha256 <hex>

# 3. 预览将更新的文件（不实际写入）
node .\scripts\updater.mjs apply --zip .\tars-connect-oss-v0.2.0.zip --sha256 <hex> --target . --dry-run

# 4. 正式更新（自动备份到 .rollback/<时间戳>/ 并幂等补齐新配置项）
node .\scripts\updater.mjs apply --zip .\tars-connect-oss-v0.2.0.zip --sha256 <hex> --target .

# 5. 如需回滚
node .\scripts\updater.mjs rollback --backup .\.rollback\<时间戳> --target .
```

## 核心特性

- **插件化控制台**（`server/` + `ui/` + `plugins/`）：统一线框/语义色规范（`W38` / `W214`）。
- **自主陪伴三档互斥交互**（`plugins/see`）：
  - `只陪看`：只读看屏与字幕（不碰键鼠）
  - `通用键鼠`：本机通用模型通过 `desktop_control` 直接操控键鼠（前后帧 SHA-256 去重、`batch<=8`、默认关闭写闸需手动开启）
  - `Lumine 2 小脑`：预留接口，可按需挂载独立游戏 AI Sidecar
- **CPU RapidOCR 图片预读**：看图前自动提取图内文字，与 `1600px` 清晰度及焦点锚点一起交给模型。

## 安全默认值

- `actionGate.enabled = true`
- `actionGate.allowDesktop = false`（需在控制台手动放行）
- `actionGate.allowPhone = false`
- `actionGate.allowVoice = false`
- 群聊禁止调用 `desktop_control`，并默认拦截 `ctrl+alt+del`、`win+l`、`ctrl+shift+esc`。
