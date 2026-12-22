# Changelog

## v0.3.2 (2026-12-22)
- 修复 **`V031-01`（P1）**：`qq-bridge/src/core/document-store.mjs` 禁止凭锁龄接管活进程/状态不明的锁（仅在 `ESRCH` 确认进程已死时回收），并在 `rename` 提交前再次校验锁 `token` 归属，失锁立即中止。
- 修复 **`V031-02`（P1）**：锁文件独占创建后若元数据写入失败（如 `ENOSPC`），立即关闭并清理空锁；硬崩溃遗留的 0 字节/不可解析锁仅在超过 `staleLockMs` 且二次核对一致后安全回收。
- 修复 **`V031-03`（P2）**：`readLockMeta` / 锁竞争读取遇 Windows 瞬态 `EPERM`、`EBUSY`、`EACCES` 时在截止时间内短退避重试；持续拒绝则保留原始错误抛出。
- 修复 **CI Windows 8.3 短路径兼容**：`scripts/pack-release.mjs` 改用 `fs.realpathSync.native()` 与 Windows 大小写归一，解决 `windows-latest` Runner 下 `RUNNER~1` vs `runneradmin` 误判。
- 新增 `V031-01`、`V031-02`、`V031-03` 共 4 条回归测试，GitHub Actions `OSS CI` 全绿通过。

## v0.3.1 (2026-12-22)
- 修复 **`V030-01`（P0）**：新增可随旧更新器覆盖的内置规则 `server/plugins/plugin-rules.json`；`server/plugins/loader.ts`、`plugins/contract/index.ts` 与 `scripts/doctor.mjs` 统一改为优先读取 `tools/verify/plugin-rules.json`（保留用户自定义，损坏覆盖件仍严格报错），缺失时自动回退内置副本，解决 `v0.2.2` 直接升级后因旧更新器跳过 `tools/` 导致控制台无法启动的问题。
- 修复 **`V030-02`（P1）**：为 MIT 净室 `qq-bridge/src/core/document-store.mjs` 补齐跨进程独占文件锁（`${docPath}.lock`，`wx` 创建 + PID/token + 死进程/超时锁安全回收 + Windows NTFS 瞬态 `EPERM`/`EBUSY` 读写重试）；`whalelife-adapter.mjs` 的 `#editInterruptions` 在版本冲突时自动重读重试，彻底消除桥追加与 MCP 查询并发丢记录。
- 改进 **`V030-04`（P2）**：`/api/plugins/verify` 返回显式 `mode: "core" | "runtime-fallback"`，插件页在缺少独立校验器时准确提示“仅检查加载健康度”。
- 改进 **`V030-03`（P2）与 CI 补缺**：补充从 `v0.2.2` 首次使用 `update-policy.json` 升级的迁移提示，并将 `server/test-hot-json.mjs` 与 `tests/test-rules-and-verify-mode.mjs` 纳入 `oss-ci.yml`。
- 恢复随包分发 **`plugins/snowluma/`**（WebUI 镜像插件，仅包含 `manifest.json` / `index.ts` / `ui.js`）：将 `.gitignore` 的 `SnowLuma/` 锚定为 `/SnowLuma/`，避免在 Windows 上误忽略插件目录。
- 同步愿景与路线图（`README.md`、`docs/roadmap.md`）：明确纯本地低算力基线与联网高智可增强，桌面端为主、Android 仅作延伸。

## v0.3.0 (2026-12-22)
- 合并 **PR #1**（`nishiyigeyigeyige:fix/oss-reliability`，74 个提交）：全面强化更新器事务原子回滚、动作闸持久化、插件生命周期、日志隐私过滤、分片/投递/路由隔离回归与 `oss-ci.yml`。
- 新增 **MIT 净室 `DocumentStore`**（`qq-bridge/src/core/document-store.mjs`）：纯 Node.js 内置模块实现按会话与 key 隔离、256 KiB 上限、SHA-256 `revision` 乐观并发、串行写锁、原子替换、拒绝符号链接与路径穿越；替换原先外部 AGPL `document-store.mjs` 引用。`whalelife-adapter.mjs` 中其余意图校验子集仍保留原 `AGPL-3.0-only` 归属声明。
- 补齐发行必需资源：`tools/verify/plugin-rules.json` 与 `qq-bridge/scripts/patch-snowluma-sdk.mjs`，`doctor.mjs --json --source --bridge --offline` 达到 `fail: 0`（`plugin_rules: ok`、`bridge_files: ok`）。
- 升级 **scripts/updater.mjs**：新增 `launcher-config.json`、`qq-bridge/runtime-hints.json`、`plugins/custom`、`user-data/plugins` 到 `PROTECTED_PATHS`；支持 **`user-data/update-policy.json`**（`skipComponents` / `preservePaths`）按需跳过可选组件或保留本地修改，遇越界/损坏策略在写入前 fail-closed 中止。
- 增强热更新与备份：人格备份上限放宽至 `50 MB` 并跳过临时/大归档文件；新增 `createHotJsonReader`、`qq-bridge/src/hot-json.js` 与 `runtime-hints.json` 热读提示；`cli-ops.ts` 支持按目标超时。
- 新增文档：[docs/superagent-setup-guide.md](./docs/superagent-setup-guide.md) 与 [docs/extension-and-update-policy.md](./docs/extension-and-update-policy.md)。
- 明确桌面端产品边界：主运行平台聚焦 Linux / macOS / Windows，Android 仅作延伸使用，不再推进 PC/Android 主备切换。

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
