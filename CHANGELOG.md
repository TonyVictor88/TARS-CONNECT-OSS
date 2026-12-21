# Changelog

## v0.2.0 (2026-12-21)
- 新增 **AGENT-SETUP.md**：一段复制即可交给用户自己 AI Agent 软件（Antigravity / Claude Code / Codex / Cursor 等）完成全自动部署、体检与人设配置的提示词。
- 新增 **start.bat / stop.bat** 一键启停脚本，强制校验 Node.js >= 24。
- 新增 **scripts/doctor.mjs**（支持 `--json`）全链路体检 CLI：检查 Node 版本、配置、人设模板、端口占用、LLM 探活、FFmpeg/RapidOCR/OneBot 可选组件。
- 新增 **user-data/persona/instructions.example.md** 通用默认人设模板。
- 升级 **scripts/updater.mjs**：完整实现 `apply`（SHA-256 校验 + 备份 `.rollback/` + 严格跳过受保护目录原子替换）与 `rollback` 回滚命令。
- 新增 **scripts/pack-release.mjs** 自动化发行打包脚本与 GitHub Actions CI 工作流。
- 修复 `qq-bridge/config.example.json` 的默认 `deploy.updateRepo` 为真实仓库 `TonyVictor88/TARS-CONNECT-OSS`。
- 清理 `scripts/` 下的历史内部测试脚本，保持开源仓库目录整洁。

## v0.1.0 (2026-12-21)
- 首个脱敏开源骨架版本：MIT 协议、代码/数据隔离、`desktop_control`、三档线框自主陪伴页面、`test-oss-hygiene.mjs` 隐私门禁。
