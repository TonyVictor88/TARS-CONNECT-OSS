# 让 AI 编程助手部署 TARS-CONNECT-OSS

把下面的提示词交给能访问项目目录的助手。它可以检查环境、生成配置和人设、定位故障。请先决定这次要验收哪些能力。项目方缺少的文件列在 [运行资源清单](docs/runtime-requirements.md)。

```text
请在本地协助我部署 TARS-CONNECT-OSS。保持已有账号、记忆、配置、人设和自装插件。不要上传原始日志、配置、截图和凭据。分清环境适配、项目方缺件和待我授权的操作。

1. 确认目标与现场
- 在含 package.json 和本文件的根目录运行 node -v，要求 Node.js 24 或以上（便携包优先使用 `runtime/node/node.exe -v`）。记录 package.json 版本、工作目录和已有运行文件，只汇报文件是否存在。
- 确认我需要控制台、**Lite 网页直聊（无需 QQ/DSH）**、QQ 桥接还是 Android。问清机器人名称、说话习惯、主脑来源和允许范围。仅检查控制台时不要索取 QQ 账号或模型密钥。Lite 网页直聊只需启用 `chat` 插件并在向导里填写 OpenAI 兼容地址、模型名与密钥，随后验证 `GET /api/chat/state` 返回 `200` 及一条模拟/测试回复。
- 先运行 node scripts/doctor.mjs --json --source --offline。仅在包含 qq-bridge/ 的完整版且需要桥接聊天时加 --bridge，QQ 加 --qq，手机包加 --android（core 核心包不要加 --bridge）。--source 只检查发行内容，不能判断用户配置和已安装依赖。
- 控制台插件规则已内置 `server/plugins/plugin-rules.json`（若本地存在 `tools/verify/plugin-rules.json` 则优先读取它）；bridge 需要 `qq-bridge/scripts/patch-snowluma-sdk.mjs` 和 `qq-bridge/src/core/document-store.mjs`（均已随仓内置）。首次从 `v0.2.2` 升级且使用了 `user-data/update-policy.json` 时，请从另行解压并校验的新版目录运行 `scripts/updater.mjs` 并指定 `--target` 为旧目录。手机还需 `SPEC.md` 和布局核对。缺件请向维护者索取版本与来源。不要生成空规则、改保护清单、跳过 postinstall 或猜测补丁。

2. 初始化与保留已有内容
- 阅读 docs/templates-and-contracts.md。先预览将创建的文件。Windows 下执行 powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup.ps1。已有配置、人设必须保留，合并前先备份并展示不含敏感值的增量。
- setup 只创建缺少的目录和模板，随后执行 --init --offline。模板待填会提示，其他阻断会返回非零。保留已初始化文件，按具体错误排查。根项目与 qq-bridge 是不同包。桥所需源码及钩子就绪、依赖来源确认后，才在 qq-bridge 中按 package.json 安装依赖，保留安装钩子。初始化不安装 DSH、协议端、模型和 OCR。
- 把我提供的角色卡或日常设定按 docs/persona-conversion-guide.md 转换为 user-data/persona/instructions.md，未提供时从示例生成并请我核对。不要把编辑稿直接覆盖到 Vivian。桥另读 vivian/persona/instructions.md，面板还有插件提示词。查明宿主装载目标、备份和重载方式后再导入，未能确认时写明「运行人设未验证」。

3. 依据实际读取字段适配
- 修改 qq-bridge/config.json 前核对 docs/runtime-requirements.md。**核心包（无 `qq-bridge/`）跳过桥配置，只需走 Lite 网页直聊**；完整版中，走桥接的普通控制台文本聊天才需单独启动桥及可用 DSH。确认实际 DSH 地址，写入 dsh.baseUrl（桥默认 http://127.0.0.1:3080）。不要把 Vivian 的 3220 当成通用 DSH 端口。dsh.url 和 llm.* 单独填写不能证明接通。
- 如需 QQ，确认协议端兼容性，核对 snowluma.wsUrl、snowluma.accessToken、顶层 ownerQQ、allow.private、allow.groups 和 deny。bot.ownerQQ 和 onebot.* 不能替代上述字段。空白名单默认不接收，不要替我设置 allowAllWhenEmpty 或授予群聊控制权。新旧字段冲突时逐项确认，保留原字段和未知键，不凭示例账号推断身份。
- 保持 socialV2.actionGate.enabled=true，未获明确授权时 allowDesktop、allowPhone、allowVoice、allowExternalFile 均为布尔 false。发现已有不同授权时暂停相关变更并告诉我，不能默默改权。不要把密钥粘到聊天或受版本控制的文件。不得修改更新器 PROTECTED_PATHS。

4. 分层验收
- 在根目录运行 node scripts/doctor.mjs --json --offline，追加已选能力参数。要求退出 0、恰好一个可解析 JSON、schema 为 tars-doctor-v1、version 匹配本地版本、ok 为 true 且 summary.fail 为 0。空输出、缺字段或执行中断均为未通过。列出每项 fail 的原因和下一步。可选项 warn 只影响对应能力。
- 基础条件满足后用 start.bat 启动控制台。它不负责启动独立 DSH 和 QQ 桥。桥入口为 qq-bridge/src/bridge.js，可能连接账号，只有在我确认宿主和授权后才启动。在另一终端执行 node scripts/doctor.mjs --json --live，按需追加 --port 3210、--bridge 或 --qq。核对 console_live、plugins_live 与预期的插件页面。体检对照当前目录的 runtime/state 实例记录、进程号、端口与包版本，另一安装或需重启的进程不能通过。若报插件异常，核对启用项的依赖、冲突和注册结果。停止当前安装的控制台用 stop.bat，非默认端口例如 stop.bat 3211。
- runtime=console_responding 说明当前控制台应答、启用项状态正常且有插件路由挂载，仍需逐项验证功能。桥的 /api/health 不证明 DSH 或 QQ 已登录。chatVerified=false 表示体检没有发消息。要求聊天时请另外用模拟提供方和隔离会话核对请求、响应以及回复目标。真实登录、外发、计费、设备操作都须我另行授权。
- 仅在完整版（存在 qq-bridge/src/bridge.js）且有桥接聊天需求时，可在项目根目录执行 node --test tests/test-direct-chat-schedule.mjs tests/test-message-delivery.mjs tests/test-turn-routing.mjs。它们分别使用模拟依赖验证面板调度、目标投递及 DSH 回合关联。core 核心包不含桥接文件，改为验证向导与推荐插件挂载（GET /api/plugins 中推荐项 enabled=true 且无 broken，并打开真实页面确认对应接口返回预期字段）。即使用例全通过，也要单独报告选定宿主、认证和真实链路的验证情况。缺件时保留缺件结论。
- 我同意联网查更新时才运行 node .\scripts\updater.mjs check --repo TonyVictor88/TARS-CONNECT-OSS --target .，汇报本地版本和远端版本。升级前用 --dry-run 预览并确认配置补缺，保留受保护的备份。

5. 交接
- 按已验证、待用户输入、项目方缺件、未验证四类汇报结果。列出版本、目标能力、创建或修改的文件名、检查命令与退出码、剩余风险和恢复办法。不得把模板存在、端口开放或模型列表响应写成聊天已可用。
- 如需跨会话接续，使用下方交接表。先核对当前版本与用户已有资料。只补缺项，已填写的人设无需重新生成。
```

## 跨会话交接

在原检查命令中加 `--handoff` 可生成精简 JSON，例如 `node scripts/doctor.mjs --offline --handoff`。它只输出到标准输出，默认离线，只有显式 `--live` 才按上文进行本机探测。它沿用本次检查的退出码，使用独立格式 `tars-handoff-v1`。完整诊断仍用 `--json` 且去掉 `--handoff`，仅在本机阅读。不要转交终端原始输出、标准错误、目录、账号、密钥、角色卡或聊天内容。

用户可选择保留这张表与精简 JSON。只填已核对的事实，未知填「未验证」。

| 内容 | 本轮记录 |
|---|---|
| 版本与时间 | 根包与桥包版本、公开提交 SHA 或发行标签、checkedAt |
| 用户已选范围 | 控制台、模型类型、聊天、QQ、人设、手机、声音或其他已选项，按需填 |
| 文件与来源 | 配置为示例、用户原有还是新建，人设编辑稿与运行来源分别记录，注明哪些已保留 |
| 验收证据 | scope、退出码、失败或警告的检查编号、已核实的插件挂载与模拟投递结果 |
| 仍待处理 | 待用户输入、维护者缺件、尚未验证的能力、下一条离线检查命令和恢复入口 |

接手时先读现场包版本、提交或发行标识并核对文件是否仍在。缺失版本、版本变化或文件变更均需重新核实。复跑原范围的离线体检，对照 `checks`。缺少检查项表示没有该项证据，`scope` 只代表检查参数，不能推断用户意愿。例如 `plugin_rules=fail` 且 `persona=ok`，保留人设编辑稿并索取规则，控制台和运行人设仍待验证。历史记录不授予启动账号、覆盖资料、外发、付费或设备控制权限。
