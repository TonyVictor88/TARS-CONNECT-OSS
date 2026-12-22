# Changelog

## v0.2.2 (2026-12-22)
- 重写 **README.md**：补充完整的**项目来源**、**项目目标与愿景**、**五大核心应用场景**、架构图与**基于更新包的联网更新部署说明**。
- 升级 **scripts/updater.mjs**：新增 `upgrade` 命令（`upgradeFromRelease`）与 `readCurrentVersion`，自动从 GitHub Releases 读取 `manifest.json`、下载 `.zip` 更新包、校验文件大小与 `SHA-256`、保护用户数据目录、备份 `.rollback/` 并幂等迁移新配置字段。
- 同步 `package.json` 版本号至 `0.2.2`，补充 `OSS-9` 更新包全链路单测。

## v0.2.1 (2026-12-21)
- 补齐 `assets/`（应用图标、favicon、`.ico`、`DIN` / `MiSans` 字体），修复开源包静态资源 404。
- 新增 **docs/persona-conversion-guide.md**：给用户自己的 AI Agent 使用的角色卡（SillyTavern V2/V3 JSON、PNG `chara`、纯文本）无损转换与防乱说话清洗规范。
- 新增 **docs/templates-and-contracts.md**：统一索引人设模板、角色卡转换规范、配置模板、`plugins/_template/` 插件开发骨架、`plugins/contract/` 契约规范与 CLI 工具，并在 `AGENT-SETUP.md` 和 `README.md` 显式指向。
- 升级 **scripts/doctor.mjs**：补齐 `validatePersonaText` 人设完整性与卫生校验（检查空文件、过短/过长、未替换 `{{...}}` 占位符、破折号 `——` 与全角等号 `＝`）。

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
