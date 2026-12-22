# 给 AI Agent 的一键部署与配置提示词（AGENT-SETUP.md）

> **用法**：把下面「```」代码块里的整段文字**直接复制发给你的 AI 编程助手**（Antigravity / Claude Code / Codex / Cursor / Gemini CLI / Windsurf 等），它会自动帮你完成环境检查、依赖安装、配置生成、人设初始化与启动体检。

---

```text
请帮我在当前目录部署并配置好 TARS-CONNECT-OSS（一个开源的本地/云端 AI 机器人控制台框架）。

请严格按以下顺序执行，每一步都先实测再告诉我结果，不要跳过报错也不要编造成功：

1. 检查环境（Node.js >= 24 必需，其余可选）：
   - 运行 `node -v`，确认主版本号 >= 24；如果不足，请告诉我下载/升级地址（https://nodejs.org/）并暂停。
   - 运行 `powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1` 完成目录初始化与依赖检测。

2. 向我确认 3 项基本信息（用简单中文问我，没回答前不要乱填）：
   - 机器人名字与说话风格（例如：冷静毒舌助手 / 温暖搭子 / 极客技术伙伴）；
   - 大脑模型来源（DSH 独立安装且非必需，可按以下任一方式接入）：
     A) **独立安装的 DeepSeek Harness（DSH）**：确认用户自己的 DSH 所在地址（默认 `http://127.0.0.1:3220`）并写入 `dsh.url` / `dsh.profile`；升级 DSH 宿主不会覆盖 TARS 用户数据。
     B) **本机推理服务**：帮我探测 `http://127.0.0.1:8080/v1/models` 和 `http://127.0.0.1:11434/api/tags` 是否在线（无需安装 DSH）。
     C) **云端 OpenAI 兼容 API**：让我提供 `baseUrl`、`model` 和环境变量名（不要让我把明文 API Key 写进 Git 跟踪文件）。
     *(注：也支持后续继续由 Antigravity / Codex 等外部 Agent 直接调用本项目脚本与接口进行维护；不使用外部 Agent 的用户同样可以手动 3 步启动。)*
   - 是否接入 QQ 协议端（OneBot）：不需要就保持本地控制台模式；需要再让我填 `bot.qq`、`bot.ownerQQ` 和 `onebot.wsUrl/httpUrl`。

3. 安全写入配置与人设（不要覆盖我已有的自定义数据）：
   - 先阅读 `docs/templates-and-contracts.md` 了解所有人设模板、配置模板与 TARS 插件开发契约路径。
   - 更新 `qq-bridge/config.json`（保留 `deploy.updateRepo = "TonyVictor88/TARS-CONNECT-OSS"`）。
   - 安全默认值必须保持：`actionGate.allowDesktop = false`、`actionGate.allowPhone = false`、`actionGate.allowVoice = false`，除非我明确说要开启。
   - 如果我提供了 SillyTavern JSON / PNG 角色卡或零散设定，请**严格按 `docs/persona-conversion-guide.md` 清洗并转换**（清掉 `{{char}}`/`{{user}}`、`——`/`＝` 和反向禁令，避免本地模型乱说话），然后写入 `user-data/persona/instructions.md`；否则基于 `user-data/persona/instructions.example.md` 生成。
   - 如果以后要为 TARS 开发新插件，请严格参照 `plugins/_template/` 和 `plugins/contract/`。

4. 运行体检并修复阻断项：
   - 运行 `node .\scripts\doctor.mjs --json`。
   - 对每个 `status = "fail"` 的项给出准确原因并帮我修好；`status = "warn"` 的可选组件（FFmpeg / Python RapidOCR / OneBot）说明用途即可，不强求装齐。

5. 检查联网更新并汇报：
   - 运行 `node .\scripts\updater.mjs check --repo TonyVictor88/TARS-CONNECT-OSS --current 0.2.0`。
   - 告诉我怎么用 `start.bat` 启动控制台、访问地址是什么、以及以后如何通过 `updater.mjs` 升级（先审阅预览，包内数据不会替换 `user-data/` 和现有配置，迁移会备份并补齐缺失的配置键）。

安全红线：
- 严禁把我的 API Key、QQ 号或个人隐私提交到 Git 仓库。
- 严禁在未经我明确同意的情况下把 `allowDesktop` 或 `allowPhone` 设为 `true`。
- 严禁修改 `scripts/updater.mjs` 中的 `PROTECTED_PATHS` 保护清单。
```
