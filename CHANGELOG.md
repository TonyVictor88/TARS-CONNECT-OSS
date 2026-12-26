# Changelog

## v0.4.13 (2026-12-26)
清零 `v0.4.12` 独立复测全部 8 项问题，采用全新补丁版本号发布以确保更新器可正确检测到版本变更（解决 `412-04`）。

### 关键修复（v0.4.12 复测全量闭环）
- **412-01 实体提案审批跨进程互斥锁**：`server/core/entity-pack.mjs` 新增同槽 `entity-tx.lock` 跨进程锁。审批写入与崩后恢复共用互斥锁；普通读取遇到活跃写事务绝不回滚或删除 `entity-tx.json`，而是安全返回事务前的一致快照，并发写入返回 `entity_tx_busy`；持有进程退出后自动回收陈旧锁并完成恢复。
- **412-02 大脑选择文件损坏 fail-closed**：`server/routes/brains-api.ts` 新增 `readBrainSelectionStrict()` 严格区分「首次缺失」与「文件损坏/不可读/缺 `brainId`」。损坏或 `{}` 时 `GET /api/brains` 报 `selectionCorrupt: true`（`activeBrainId: null`），`POST /api/chat/send` 返回 `503`（`recorded: false`），绝不静默回退到旧 Lite 地址或覆盖原件。
- **412-03 宽屏总览与窄屏拓扑布局修复**：`ui/layout-wide.css` 移除 `#overview` 下脆弱的 `.block:nth-child` 12 栏规则，改回整宽弹性纵排，修复 `>=1920px` 下状态栏被挤压至 `122px` 的问题；`ui/styles.css` 补充 `@media (max-width: 1180px)` 单栏折行规则，消除 `1024px` 拓扑卡片重叠。
- **412-04 正式补丁版本号升级**：从 `0.4.12` 递增至 **`0.4.13`**，避免同版本替换附件导致更新器检测不到变化。
- **412-05 Core 与 Full 安装形态解耦**：`plugins/overview/ui.js` 新增 `detectInstallMode()`，严格区分安装形态（`core` / `full`）、实际聊天路径（`lite` / `bridge`）与服务可用性；`core` 包 Lite 直聊正常时不再误标 `FULL` 或建议拉起未安装的 QQ 桥。
- **412-06 单源日志按需读取与尾读预算**：`plugins/console/index.ts` 新增 `512 KiB` 首次尾读预算与按文件元信息（`resolvedPath + name + ino + birth + size + mtimeMs`）键控的 `countCache`；选中小日志重复轮询时，无关大日志不再被整文件重复读取。
- **412-07 日志增量游标文件代次（`fileSig`）**：复合游标支持可选 `offset@fileSig` 代次标记（100% 兼容旧 `b=...,s=...,w=...`），同长度新日志文件轮转立即触发 `reset: true` 并完整读取新文件开头。
- **412-08 本机兼容接口真实标签**：`plugins/chat/index.ts` 与 `plugins/chat/ui.js` 对 `openai-compat` / `lite` 端点区分回环与远端，诚实标注为「兼容接口 · 本机地址，计费未知」（`本机兼容`）或「兼容接口 · 路由/计费未知」（`兼容接口`），不再误标「线上云端」。

## v0.4.12 (2026-12-26)
清零 `v0.4.11` 独立复测全部 5 项缺陷，落地总览驾驶舱与通用插件控制条重构，并将控制台日志升级为动态多源发现。

### 关键修复（v0.4.11 复测全量闭环）
- **411-01 已选大脑停用 fail-closed**：显式选中的大脑插件停用/未注册时，聊天发送严格返回 `503 brain_not_registered`（`recorded: false`），绝不静默回退到原 Lite 接口或泄漏历史，并保留用户选择以便重载自恢复。
- **411-02 统一目的地解析与跨提供方会话隔离**：`GET /api/chat/state`、`/status` 与 `POST /api/chat/send` 共用统一目的地解析器（`brainId + provider + model`），**跨提供方一律隔离新会话**、同一提供方内切模型默认保留上下文并实时展示当前实际模型；独立大脑插件支持免配 Lite 直接对话。
- **410-04 续 三文件提案批准预写日志事务**：`server/core/entity-pack.mjs` 引入 `entity-tx.json` 预写日志，`entity.json` / `entity-baseline.json` / `entity-pending.json` 任一步遇 `EBUSY` 或进程中断均可即时补偿回滚或在重启后自动恢复（不覆盖后续人工编辑）。
- **411-03 后台查词保护人工修订**：`createKnowledgeResearchQueue` 启用 `skipExisting: true`，异步查词返回时遇已有手工条目（`owner:manual`）跳过覆盖并通知丢弃，绝不误报入库成功。
- **411-04 内置 `openai-compat` 健康探测复用向导配置**：`POST /api/brains/health` 与 `registerBuiltinBrains` 读取 `user-data/lite-chat.json` 并严格遵循 `apiKeyCleared` 清除语义，零凭据回传前端。

### 界面与控制台升级
- **总览驾驶舱重构**：新增顶部健康总灯带、精简机器人状态条、第三套「现场操作」双栏 SVG 实时拓扑与节点检查器（Full 5 节点 / Lite 3 节点）、3 组默认折叠技术区及暗色 OLED 选中态视觉优化。
- **通用插件控制条**：由壳层统一挂载在业务插件页顶部（不改动冻结 9 成员 `PluginCtx`），自动提供状态灯、版本、核心保护、经校验 `https://` 上游链接、托管服务启停/重启、受控升级、热重载与两步确认停用。
- **控制台动态多源日志**：`#console` 自动发现 `QQ 桥` / `SnowLuma` / `看守` / `DSH 主脑` / `runtime/logs/service-*.log` / `runtime/plugin-*.log` 并动态生成筛选 chip，完全兼容旧三源游标契约。
- **全站微调**：`role-groups` 遇离线或 `403` 自动退避、插件市场启停后同步刷新壳层导航、`#entity` 切槽提示、`#chat` 多行输入框防裁切、`#archive` 全选/清空防孤立换行、`#service-control` 窄屏横向防裁切。

## v0.4.11 (2026-12-26)
全面清零 `v0.4.10`/main 独立复测全部 9 项缺陷（含 `core` 变体启动解耦与发行包补齐），落地统一可插拔大脑注册表 `BrainRegistry`，并完成全 9 页开箱即用与 UX 审计收口。

- **`core` 与 `qq-bridge/` 彻底解耦 & 发行包闭环（#01–#02）**：
  - 将 `entity-pack.mjs`、`cognitive-layers.mjs`、`chat-knowledge.js`、`knowledge-inspector.mjs` 迁至 `server/core/` 作为唯一真源，`qq-bridge/src/` 保留向后兼容 re-export shim；`plugins/entity/index.ts` 将 `self-memory-store.mjs` 与 `slang-learner.js` 改为可选动态导入。
  - `scripts/pack-release.mjs`（`corePlugins` + `bundledPlugins`）与 `registry/index.json` 纳入 `entity` 与 `knowledge`；`.github/workflows/oss-ci.yml` 新增 `full` + `core` 双变体解压拉起冒烟门禁（校验 5 个核心端点返回 HTTP 200）。
- **实体槽位初始化、快照回滚与审批原子性修复（#03–#04）**：
  - `TarsSaveBus` 新增幂等 `ensureSlot()` / `hasSlot()`；`/api/entity/{config,snapshot}` 自动补全未初始化槽位，`/api/entity/switch` 强校验目标槽位存在（404）。
  - `SnapshotMeta` 新增 `absentOptionalFiles` 并在 `restoreSnapshot` 中补偿删除快照时不存在的可选文件（兼容历史旧快照）。
  - `resolvePendingEntityProposal` 改为先落盘 `entity.json` 与 `entity-baseline.json`，成功后再移除待审提案，防止写入 `EBUSY` 丢单。
- **知识库并发/跨槽/损毁保护与非破坏性导入（#05–#07）**：
  - `runIdleKnowledgePatrol` 在异步查证前后与写回前重读磁盘 `unresolved-memes.json`，不再覆盖并发新增或重开已忽略条目。
  - `createKnowledgeResearchQueue` 支持槽位与读档代际绑定（`captureContext` / `onDropped`）；`qq-bridge/src/bridge.js` 使用 `mtimeMs` 实现切槽/改实体 `0ms` 即时失效，并补充一次性旧库迁移标记。
  - 新增 `loadKnowledgeStoreStrict` / `loadUnresolvedMemesStrict` 与 `skipExisting`：损毁文件拒绝覆写（HTTP `409`），`importLegacyKnowledgeToSlot` 默认不覆写已有词条（严格保护 `owner:manual`）。
- **态势感知回执与旧版永久近实时收敛（#08–#09）**：
  - `server/data/local/low-power.ts` 完整保留 `appliedRevision`、`lastDecisionAt`、`lastDecisionReason`。
  - `loadActivityPolicyWithMeta` 将旧版 v0.4.6 永久 `localDefault: "realtime"` 与无过期覆盖自动收敛为 `normal` 并透出 `migrationNotice`；`plugins/low-power/ui.js` 修复继承全局近实时的高亮与倒计时展示。
- **统一可插拔大脑注册表（`BrainRegistry`）**：
  - 新增 `server/runtime/brain-registry.ts`、`server/runtime/builtin-brains.ts`（内置 `openai-compat`、`gemini-cli`、`codex-cli`、`claude-cli`）、`server/routes/brains-api.ts`（`GET /api/brains`、`POST /api/brains/active`、`POST /api/brains/health`）与契约文档 `docs/brain-plugin-contract.md`。
  - `server/plugins/runtime.ts` 支持插件导出 `registerBrains(registry)`（零修改冻结 9 成员 `PluginCtx`、归属隔离、卸载自动清理）；`plugins/chat/index.ts` Lite 模式按需动态调用统一调度入口。
- **开箱体验与全 9 页 UX 审计修复**：
  - 为全部 12 个核心页清单（`overview`、`chat`、`entity`、`knowledge`、`archive`、`gate`、`marketplace`、`plugins`、`settings`、`contract`、`guardian`、`low-power`）补齐 `"defaultEnabled": true`，全新安装即可直达完整控制台。
  - `ui/app.js`：`#contract` 自动跳至 `#help/schema` 并展开「契约参考」；未启用页面回退增加可关闭提示条；插件切页增加轻量加载占位消除空白闪烁。
  - `plugins/knowledge/ui.js` 折叠外部 Agent CLI 命令块；`plugins/_shared/service-control.js` 动态显示当前服务端口。
- **测试**：新增 `tests/test-v0410-retest-fixes.mjs` 与 `tests/test-brain-registry.mjs` 并纳入 CI，全量 106 个测试文件 **546/546 通过**。

## v0.4.10 (2026-12-25)
落地实体包（`entity`）与槽位隔离知识库（`knowledge`）双核心底座、四层认知解耦架构、时间意义感知（含自定义纪念日）与空闲知识库自巡检。

## v0.4.9 (2026-12-25)
全面落地两期实测视频（Skydive 本地复刻 + 看视频插件三件套原理解析）精华与下一阶段三项王牌能力：**HSV 因果切点检测 + 陪看稳健护栏 + 多屏预取与后台操控接线 + 准双工语音纯核 + 第二通道 Webhook 适配器 + 探索技能回放晋升与一键 Undo**。

- **#see 陪看底层与桌面操控全面接线**：
  - 新增 `qq-bridge/src/hsv-cut-detector.mjs`：零模型三通道 HSV（环形色相距离 + 低饱和度降权 + 块运动补偿面积分数 + `0.4s` 跨帧叠化差分），因果输出 `cutsPerSecond`（杜绝概率/速率混用 30× 误判与积分阈值自抵消陷阱）。
  - 新增 `qq-bridge/src/companion-loop-rules.mjs`：拆分系统可用性（`windowAlive`）与用户意图（`userExplicitlyClosed`）防休眠/心跳抖动误挂断；新增插话重写脚本队列（`popPendingForRewrite`）与「先占座再叫醒」（`reserveFrameAndWake`）。
  - 新增 `qq-bridge/src/frame-prefetch-buffer.mjs`（多屏独立缓存禁拼图 + 非阻塞预取）与 `qq-bridge/src/background-input-driver.mjs`（复用 `dual_input.py` 后台键鼠，缺驱动/窗口硬拒绝不抢前台鼠标）。
  - `qq-bridge/src/desktop-control.mjs`、`qq-bridge/src/bridge.js` 与 `qq-bridge/src/mcp-snowluma-safe.js` 全线接通 `ui_tree`（UI Automation 只读控件树）、`inputMode=background` 与 `prefetchBuffer`（描述与枚举严格对齐）。
- **P0 信息中枢真数据面与受控插件更新器**：
  - 新增 `server/routes/hub-status.ts`（`GET /api/hub/status`）与 `server/plugins/package-updater.ts`（`GET /api/plugins/updates/check` + `POST /api/plugins/updates/apply`：含 GitHub API `403/429` 直链回退、精确 `sizeBytes` + `SHA-256` 校验与自动备份回滚）。
  - `server/memory/vector-store.ts` `health()` 补齐真实容量水位字段（`fillPercent` / `triggerPercent` / `shouldCompress` / `entries` / `maxEntries`）。
- **下一阶段三项王牌纯逻辑核**：
  - **准双工语音**（`server/core/duplex-voice.ts`）：短首句分句、流式 ASR 半句早决策（`act_now` / `wait_more` / `abort_and_revise`）与世代号打断语音队列。
  - **第二通道薄适配器**（`server/adapters/webhook-channel-adapter.ts`）：零 `qq-bridge` 依赖，复用 `entity-bridge.ts` 唯一资源键、默认拒绝与零未授权正文泄漏，实战验证跨平台同号零串域。
  - **技能库闭环**（`qq-bridge/src/desktop-explorer.mjs`）：`createSkillLifecycleManager` 支持 `draft → verified（必须过回放校验）→ active → 一键 Undo` 原子版本回滚。
- **测试与 CI**：新增 `tests/test-p0-hub-and-updater.mjs`、`tests/test-skydive-desktop-upgrades.mjs`、`tests/test-see-hsv-and-companion-rules.mjs`、`tests/test-duplex-and-webhook-adapter.mjs` 并全部纳入 `.github/workflows/oss-ci.yml`。

## v0.4.8 (2026-12-25)
落地可选第三方上游归属与分层更新策略契约（`upstream` + `updatePolicy`），升级插件市场与总览页信息拓扑，明确 `Entity-First` 信息中枢（Hub）与 `qq-bridge` 协议适配器（Adapter）边界。

- **插件上游归属与分层更新契约（向后兼容 `contract: "v1"`）**：
  - `server/plugins/loader.ts` + `server/plugins/plugin-rules.json`（及 `tools/verify/plugin-rules.json`）：新增可选 `upstream`（`name` / `repo` 严格限定无凭据 `https://` URL / `license` / `version` / `commit` / `author` / `notice`）与 `updatePolicy`（`manual` \| `verified_zip` \| `external_managed`，缺省 `manual`）；非法形态仅告警降级，不拒载老插件。
  - `server/routes/plugins.ts` 与 `plugins/marketplace/index.ts`：对外暴露 `upstream`、`updatePolicy` 及统计字段 `stats.upstreamBacked`、`stats.updatePolicies`。
  - 5 份经核实的插件清单补齐真实上游信息：`tts`（`Breeze TTS 2` / `Apache-2.0` / `external_managed`）、`see`（`WhaleLife` v`0.5.0` / `AGPL-3.0-only` / `manual`）、`wd-tagger`（`SmilingWolf/wd-swinv2-tagger-v3` / `manual`）、`mood`（`dsh-feiyu-mood` v`0.8.5` / `Yuuyuko-uu Plugin License 1.2` / `manual`）、`snowluma`（`@snowluma/runtime` v`2.1.1` / `external_managed`）。
- **文档与架构边界固化**：
  - `docs/entity-bridge-contract.md` 与 `docs/templates-and-contracts.md`：明确 `server/core/entity-bridge.ts` 演进为薄规则中枢（Hub），`qq-bridge` 保持 QQ 协议适配器（Adapter）定位，并写明禁止盲跑 `git pull && pip install -U`。
- **插件市场与总览页 UI 升级**：
  - `plugins/marketplace/ui.js`：新增 `第三方上游` 状态筛选标签；卡片展示上游来源、更新策略、注意事项及安全的 `noopener noreferrer` 外链（仅 `verified_zip` 提供受控 ZIP 更新入口）。
  - `plugins/overview/ui.js`：`运行总览` 新增零额外轮询的上游组件与更新策略摘要行及 `#marketplace` 跳转按钮；`消息链路` 升级为 `消息链路（适配器 → 信息中枢）` 单行 5 节点拓扑与下方全宽无截断详情栏。
- **测试与 CI**：新增 `tests/test-plugin-upstream-and-hub.mjs` 并纳入 `.github/workflows/oss-ci.yml`。

## v0.4.7 (2026-12-24)
全面修复 GPT `v0.4.6` 复测 9 项问题、落地 DSH 启动 token 动态自愈、新增 SnowLuma 日常 QQ 四域操作与自感知桌面探索闭环，并默认静默 `#see` 实时预览防拖卡看视频。

- **GPT `v0.4.6` 复测全量修复（#01–#09）与双卡 GPU 精细探测**：
  - `server/core/activity-policy.ts` / `server/routes/activity-policy-api.ts`：拆分临时 30 分钟增强字段 `localBoost` / `override.boost`（到期恢复基础档不覆盖原档）；损坏/截断 `activity-policy.json` 抛 `ActivityPolicyCorruptError` 返回 `503 policy_corrupt` 并冻结写入保留原件；群白名单改正向确认 `allowlisted === true`；返回 `schedulerReceipt`（未确认时显示「已保存，等待调度器确认 rX」）；`evaluateGpuContention` 新增 `targetGpuIndex`（`TARS_INFERENCE_GPU_INDEX`）与 `ttsBusy`，避免双卡机器误降档。
  - `server/data/local/low-power.ts` / `server/routes/low-power-ops.ts`：显式布尔 `schedulerConfirmed` 优先于 `schedulerOwner` 推断；拒绝 HTTP 200 `{ ok: false }` 业务拒绝且不回落第二写端；支持 `TARS_DSH_AUTHORITATIVE=1`，失败不回显目标档位。
  - `plugins/low-power/index.ts` / `plugins/low-power/ui.js`：完整透传 `passiveOnly`、前台轮询按 `scope` 同步策略并丢弃过期回包；新增只读折叠卡 `03 桌面探索与失效技能（随上方热度联动）`；`server/test-low-power-plugin.mjs` 补齐路由期望并纳入门禁。
- **DSH 启动 token 动态自愈（零配置）**：
  - `qq-bridge/src/dsh-client.js` / `qq-bridge/src/bridge.js`：未传 `DSH_EXTRA_LOG_DIRS` 时自动按 `mtimeMs` 最新优先回扫同级 `../vivian/logs` 与 `../dsh/logs`（兼容 `vivian-web-00000000-*.log` 异常日期名）；事件流收到 `0 帧` 断开时自动调用 `api.invalidateAuth()` 重扫换证。
- **SnowLuma 日常 QQ 拓展四域操作**：
  - 新增纯逻辑核 `qq-bridge/src/qq-daily-ops.mjs`、统一路由 `POST /api/socialV2/daily-op` 与 4 个紧凑 Zod v4 MCP 工具（`qq_group_notice` / `qq_group_file` / `qq_qzone` / `qq_social_manage`）；高危动作默认仅限主人私聊触发，上传硬拦敏感文件与系统目录。
- **自主陪伴 `#see` 降耗修复与低延迟优化**：
  - `plugins/see/ui.js` / `plugins/see/obs-model.js`：进页面默认改为 `预览：静止`（零抓屏、零 DWM 开销），实时预览流降为 `5 fps / 640px`；修复 `listSeeShots` 倒序取错最旧冷启动样本（`6658ms` → `1041ms`）并改名「看屏响应」。
  - `qq-bridge/src/see.js`：`gfxcapture` 缩放改为 `flags=fast_bilinear`（本机 30 帧 `2515→1566ms`，提速 38%）。
- **桌面自主探索 MVP（与态势感知统一主动性）**：
  - 新增 `qq-bridge/src/desktop-explorer.mjs` 与 `qq-bridge/src/desktop-idle.mjs`（Win32 `GetLastInputInfo` fail-closed 防抢鼠）；直接映射态势感知热度（`quiet→off / normal→passive / active→curious / realtime→proactive`）；`frame-diff-guard.mjs` 补连续 2 步无变化 `stuck` 反思；`bridge.js` 挂载 `/api/desktop/explore` 接通 `vivian-skills` 草稿沉淀与 `explore-stats.json` 失效重探统计；`server/index.ts` 新增 `GET /api/desktop/explore` 只读代理。
- **测试与 CI**：新增 `tests/test-qq-daily-ops.mjs`、`tests/test-desktop-explorer.mjs`、`tests/test-dsh-token-selfheal.mjs` 与 `server/test-low-power-plugin.mjs` 并纳入 `.github/workflows/oss-ci.yml`。

## v0.4.6 (2026-12-24)
态势感知大升级、M0 三个实锤 Bug 修复与全站美术规范统一版本：收敛首屏交互为「陪伴状态与热度」、新增 `activity-policy` 纯逻辑核与受控 API、彻底区分按钮与无底线左侧发光竖标小标题，并收紧体检模板新建按钮风险交互。

- **态势感知（`low-power`）大升级 & M0 修复**：
  - 修复跨房未读阻塞：`qq-bridge/src/low-power.mjs` 的 `evaluateL0HardGate()` 改为优先取焦点房 `ctx.focus.unread`。
  - 消除旁路假倒计时：`passiveOnly=true` 时清空 `nextTickAt`，界面如实显示「桥仅采集 · DSH 未报告下次检查时间」。
  - 统一静默窗与权威写边界：`qq-bridge/src/bridge.js` 共用 `sharedQuietWindow`；`server/data/local/low-power.ts` 新增 `strictDshAuthoritative` 禁回落写桥，并在 `normalizeAwarenessState()` 透传 `schedulerOwner` / `schedulerConfirmed` / `passiveMode` / `scheduledFor`。
  - 新增 `server/core/activity-policy.ts` 与 `server/routes/activity-policy-api.ts`（`GET/POST /api/low-power/activity-policy`、`POST /api/low-power/activity-pause`）：4 档热度（`安静 / 日常 / 活跃 / 近实时 30 分钟临时增强`）、`local_split` / `local_shared` / `cloud_manual` / `cloud_auto_fallback` 独立策略空间、自动回云强制 `paidCallsAllowed: false`、群聊三锁齐备硬封 `0/4%/8%` 禁冷启动、GPU 争用降档、无人回应指数退避（封顶 60 分钟）、`expectedRevision` `409` 乐观锁与原子写盘。
  - 重构 `plugins/low-power/ui.js` 首屏为「陪伴状态与热度」+ 2 个折叠区（`01 本次判断依据与最近记录`、`02 高级设置与服务诊断`），保留全部既有能力并通过实机浏览器验收（修复 `Array.from(root.childNodes)` 节点搬移死循环）。
- **全站美术规范统一与风险按钮降级**：
  - `ui/styles.css` 统一全局 `.block-title` 与 `.help-section-title` 为「无填充底色 + 左侧 `3px` 发光竖标 + 无底线」，移除 `.help-section-arrow` 上的 `transform: rotate(180deg)` 修复「收起」倒转。
  - 新增正式规范 `docs/ui-style-guide.md` 并在 `docs/templates-and-contracts.md` 建立索引。
  - `server/routes/doctor-api.ts` 与 `plugins/contract/ui.js`：检测到已有 `vivian/persona/instructions.md` 时将 `persona` 降为 `提示` 并引导 AI 协助；缺失模板按钮去掉高亮主色并增加页内二次确认。
- **测试与 CI**：新增 `tests/test-activity-policy-and-m0.mjs` 并纳入 `.github/workflows/oss-ci.yml`。

## v0.4.5 (2026-12-24)
降低上手门槛、严守安全边界版本：在「引导、帮助与契约」上线纯离线可视化体检修复卡片，并在首次启动向导改为「选择主脑程序 → 手动填写」，杜绝自动扫端口或误触计费探测。

- **可视化体检与修复卡片（零新插件、零轮询）**：
  - 新增 `server/routes/doctor-api.ts` 并挂载于 `server/index.ts`：
    - `GET /api/doctor/report`：强制 `offline: true`（绝不自动探测 `8080`/`11434` 或外部 API），将检查项归入「基础运行与插件 / 桥接与安全配置 / 人设与主脑状态 / 可选增强组件」4 张分组卡片，并按 `阻断 → 提示 → 正常` 排序与脱敏路径/密钥。
    - `POST /api/doctor/init-missing`：仅支持 `persona` / `bridge_config` 两个安全模板白名单，校验同源并使用 `COPYFILE_EXCL` 写入；目标文件已存在时返回 `409 already_exists`，绝不覆盖用户数据或放开权限。
  - `plugins/contract/ui.js` 新增 **`体检与修复`** 折叠节（`#help/doctor`），每项严格限三类安全动作（跳转手动核对 / 缺失模板初始化 / 复制安装提示命令），并提供一键复制脱敏 `tars-handoff-v1` 交接 JSON。
  - `plugins/overview/ui.js` 在「运行总览」底部增加单行轻量体检摘要与 `#help/doctor` 跳转按钮。
  - `scripts/doctor.mjs` 导出 `buildHandoff()` 并补齐此前遗漏的 `plugin_duplicates` 白名单字段。
- **首次启动向导升级（强制手动填写）**：
  - `plugins/contract/ui.js` 移除旧版 `qwen2.5:7b` 硬编码预填，改为清晰的 4 类主脑程序选择器（`OpenAI 兼容 API（手动）` / `本地推理引擎` / `外部 CLI 主脑` / `DSH Pro 主脑`），用户明确选定后再手动填写对应参数。
- **测试与 CI**：新增 `tests/test-doctor-cards-and-api.mjs` 并纳入 `.github/workflows/oss-ci.yml`。

## v0.4.4 (2026-12-24)
稳定性加固、全动态化与插件中心统一版本：完整修净 GPT `v0.4.3` 独立复测全部 7 项问题，主发行包内置官方哈希基线，并将发现接口与动态唤醒元信息同步至开源 `qq-bridge`。

- **`v0.4.3` 独立复测全量修复（`V043-01`、`MAIN43-01..06`）**：
  - `V043-01`：`plugins/gate/ui.js` 移除不存在的 `ctx.actions.invoke`，统一改为 `postWithWriteGate`。
  - `MAIN43-01`：`scripts/updater.mjs` 与 `server/routes/updater-api.ts` 新增 `VARIANT_SPECS` 与 `detectInstallVariant()`，严格锁定 `core` / `full` / `core-portable` / `full-portable`，禁止跨形态回退拉包。
  - `MAIN43-02`：新增归一化 SHA-256 基线校验（`runtime/official-hashes.json` → 发行包根目录 `official-hashes.json`）并在缺失基线且 `requireBaseline: true` 时保守暂停（`baseline_unverified`）。
  - `MAIN43-03`：自动更新在 preflight → apply 之间锁定 `expectedVersion` 与 `expectedSha256`，并在落盘后校验 `readCurrentVersion()`，消除竞态伪成功。
  - `MAIN43-04..06`：`DiscoveryRegistry` 改用 `persistDiscoveryStrict()` + 失败原地回滚（HTTP `500 discovery_persist_failed`）；校验 `GET /api/discovery/pending` 的 `ok: false` 与结构异常；`GET /api/gate/executive` 严格拦截损坏 JSON 与业务错误并按实际受众回显。
- **发行包内置官方哈希基线**：
  - `scripts/pack-release.mjs` 直接向全部 4 个主发行包写入根目录 `official-hashes.json`（含 `version`、`variant`、`commit` 与非受保护文件归一化 SHA-256），并在 `manifest*.json` 中标注 `variant` 与 `officialBaselineFile`。
  - `scripts/updater.mjs` 的 `detectInstallVariant()` 与 `loadOfficialHashes()` 兼容 `runtime/official-hashes.json` 与包内根目录 `official-hashes.json`。
- **开源 `qq-bridge` 动态化与资源发现同步**：
  - 移除 `'private:100000000'` 兜底硬编码，改从 `cfg.ownerQQ` 动态推导。
  - 管理端 `GET /api/status` 新增动态 `botQQ` / `botName` / `wakeKeywords`（智能体视图维持精简隔离）。
  - 新增只读、仅元数据接口 `GET /api/discovery/pending`（拒绝 `x-agent-token` / `x-agent-call` 返回 `403`，可选 `?scan=1` 走 OneBot `POST /get_group_list` 且如实回报错误，零轮询、零消息正文）。
  - 在 `appendSocialV2Message` 之前计算 `atSelf` / `quoteSelf` / `atOthers` 并随 `wakeKeywords` 透传至 `publishSuperagentEvent`（保留 OSS 既有第 13 参数 `sourceAccountId`，`mentionMeta` 置为可选第 14 参数）。
- **归一化实体、帮助指南与插件市场统一**：
  - `plugins/contract/ui.js` 升级为正式《引导、帮助与契约》（含人类指引与可复制 AI 提示词，移除重复设置面板）。
  - `plugins/gate` 新增「统一意识 · 主控口径与跨通道承诺」卡片，并与 `bridgeSwitch` 解耦。
  - `plugins/marketplace` 统一接管已安装、未安装、`local_only` 与更新统计/筛选视图。

## v0.4.3 (2026-12-24)
稳定性收口与通用软件桥（Entity-First v0.1）版本：修净 `v0.4.2` 独立复测全部 6 项问题、统一 `W143-A` 名单判据，并落地零 `qq-bridge` 依赖的通用软件桥纯核心与 `gate` 只读资源发现面板。

- **`v0.4.2` 复测修复（`V042-01` → `V042-06`）**：
  - `V042-01`：`server/memory/idle-compaction.ts` 与 `server/routes/saves-api.ts` 新增 `snapshot_only` 状态——未绑定运行时压缩器时如实返回 `compacted: false`、`afterTokens: null`、`estimatedAfterTokens` 与 `note: 'runtime_compactor_unbound'`，并按 `(slotId, sessionId, currentSeq)` 去重防止重放反复建快照。
  - `V042-02`：`scripts/pack-plugins.mjs` 改用 `--prefix=<id>/` 打包，不放宽 `ZIP_IMPORT_ALLOWLIST`；`tts` 与 `archive` 通过真实 `importPluginZip`，官方直装达到 **9/9（13 包中 9/13）**。
  - `V042-03`：`server/runtime/brain-contract.ts` `assembleUserWithDelta` 支持 `memoryItems` 并精确返回 `includedMemoryIds` / `truncatedMemoryIds`；`plugins/chat/index.ts` 仅对完整进入请求且生成成功的记忆累加 `citeCount`。
  - `V042-04`：`tests/test-v043-memory-and-market.mjs` 在缺失 `plugins/tts` 的 `core` 树下跳过该目录并通过独立 `assets/sample.css` 夹具验证白名单契约。
  - `V042-05` / `V042-06`：`server/eval/chat-eval.ts` 仅去 `pathname` 尾斜杠（保留 `?route=TeamA/`），并在 `compareEvalReports` 拦截重复 case ID 与行数不符（`duplicate_or_count_mismatch` / `inconclusive`）。
- **权限判据统一（`W143-A`）**：
  - `qq-bridge/src/mcp-snowluma-safe.js` 主人跨群只读前置分支改为复用 `isAllowed(access.allowGroups, access.denyGroups, gid, access.allowAllWhenEmpty)`。
- **通用软件桥（Entity-First v0.1）**：
  - 新增纯核心 `server/core/entity-bridge.ts` 与契约图档 `docs/entity-bridge-contract.md`：提供 `formatResourceKey`（`platform:accountId:kind:nativeId:gen`）、`sanitizePerceptionEvent`、`DiscoveryRegistry`、`GrantTable`、`intersectAudiences` 与 `routeEventFastPath`（0 LLM 直返 / 1 跳单域 / 跨软件规划）。
  - `plugins/gate` 新增「通用软件桥 · 资源发现（仅元数据）」只读面板与 `GET /api/gate/discovery`、`POST /api/gate/discovery/check`、`POST /api/gate/discovery/reject` 路由（未连接桥或缺失成员接口时诚实报 `unavailable`，绝不将“无消息”视为“未入群”）。
- **验证**：全量 `oss-ci.yml`（86 文件 / 444+ 单测）、真实 `importPluginZip`（9/9 direct）与模拟 `core`（无 `qq-bridge`/`plugins/tts`）均通过。

## v0.4.2 (2026-12-23)
稳定收口与生态闭环版本：完成多轮独立复测全部阻断与体验问题修复，上线动态记忆引用加权、空闲两阶段整理入口、10 用例独立裁判 Eval 门禁与透明化插件市场注册表。

- **安全与动作闸 / 独立监管（`ddd2f52` → `c88a582` → `90b2240`）**：
  - 区分 `bridge_config_missing` 与 `config_corrupt`，缺失配置显示中性提示「未找到 QQ 桥配置（未连接）」。
  - `decideProposal()` 严格按待审状态原子提交：先写盘成功再更新内存与豁免（防止 `EBUSY` 写失败后重试误报 `idempotent: true`）；同决幂等 `200`，异决返回 **HTTP `409`**（区分 `rejected` 与 `false_positive`）；`ui/app.js` + `write-client.js` 独立透传 `httpStatus` 与 `errorCode`。
  - 监管区轮询与动作闸签名解耦，停留页面自动刷新新事件与提案；裁决刷新与定时轮询共用单调 `safetySeq` 序号丢弃迟到响应；左侧离线提示改为独立 `.block.gate-offline-note`，修复展开第 13 条后自动折叠的问题。
  - 修复窄屏（`1300×820`）提案长文按钮重叠与 `setup.ps1` 失败重试标记（`logs/.setup-pending`）。
- **记忆引擎与评测门禁（`d3b3efe` → `90b2240` → `8760fb3`）**：
  - `TarsSaveBus` 新增 `citeCount` / `lastCitedAt`、`computeDynamicMemoryFactor()` 与带锁 `recordCitation()`；`plugins/chat` 在 Lite 回复成功后自动累加引用计数；`/api/saves/search` 支持可选 `recordCitations`，新增 `POST /api/saves/cite` 与 `POST /api/saves/idle-compact`（两阶段：先快照固化、后压缩）。
  - 新增 `eval/chat-eval-suite-v1.json`（10 用例零提示中文群聊套件）与 `scripts/run-chat-eval.mjs`；强制独立裁判，拦截 `/v1` 与 `/v1/chat/completions` 等价端点自评；保留请求 URL 路径大小写与查询参数；裁判缺分、旧报告逐题缺 `judgeScore`、评分模式或用例集合不一致一律输出 `inconclusive`（退出码 `2`）。
- **界面对齐与插件市场分包（`fd75b54` → `8760fb3`）**：
  - 修复侧栏 `.side-item` / `.nav-group-head` 在短窗口下被 flex 挤压重叠的问题，缩进态选中徽章改为居中 `40×40` 正方形（红点贴右上角不挤偏图标）。
  - `registry/index.json` 与 `plugins/marketplace` 新增透明的 `installMode`（`direct` / `bundled` / `protected`）与 `riskTier`（`low` / `medium` / `high`）；**不放宽 `ZIP_IMPORT_ALLOWLIST`**，将 `tts.css` / `archive.css` 迁入 `assets/`，官方直装 ZIP 范围提升至 **9 / 13**（`see` / `wd-tagger` / `vivian` 标为 `bundled`，`contract` 维持 `protected`）。
- **边界说明**：误报豁免集合目前仅驻留运行期内存；完整版含 Python sidecar 的组件随发行包安装。
- **验证**：GitHub Actions 全部通过（`oss-ci.yml` 85 文件 / 435+ 单测、离线 `doctor` 0 失败）。

## v0.4.1 (2026-12-23)
稳定性与界面收口版本：修复 `v0.4.0` 新插件 UI 崩溃、精简并整合重复页面、完成核心 P0/P1 解耦与安全修复，并升级 `overview` 精密读数排版。

- **插件 UI 契约修复与去重整合**：
  - 修复 `plugins/safety-supervisor/ui.js` 与 `plugins/marketplace/ui.js` 的 `render(ctx)` 返回 `Element` 契约，消除 `replaceChildren` 崩溃；`marketplace` 侧栏图标改为独立双块拼图 SVG（`puzzle`）。
  - 将 `.tars-save` 存档槽/检索/快照管理并入 **`plugins/archive/ui.js`**，移除独立的 `plugins/saves/`。
  - 将首次启动向导改为独立居中弹窗（首次打开控制台自动弹出），在 **`plugins/contract/ui.js`**（`#help`）顶部只保留一个 **`首次启动向导`** 按钮可随时重开，移除独立的 `plugins/onboarding/`；向导弹窗与按钮严格回归原生 `.tool-btn` / `.tars-input` / `.block` / `.set-modal-dialog` 样式（零橙白焦点框、零自定义色值）。
- **`overview` 精密读数 + 消息链路排版**：
  - `运行总览` 升级为三列无图表精密读数（`服务正常`、`插件启用`、`响应延迟` 纯数字 `.readout`），新增可点击 **`消息链路`** 节点与右侧详情面板，100% 沿用既有深色 OLED 发光色令牌。
- **核心解耦与安全加固（P0/P1）**：
  - 新增 `server/core/{action-gate-constants,channel-groups,model-prices,plugin-runtime-flags}.ts`，消除 `server/routes/{gate,channel-groups,usage-ops}.ts` 对 `qq-bridge/` 的静态导入以及 `server/index.ts` 对 `plugins/guardian/` 的静态导入。
  - 修复 `server/data/local/guardian.ts` 缺失 `stopSupervisor()` 导致的定时器泄漏。
  - 统一 `ensureRegisteredState()` 与 `loader.ts` 的 `defaultEnabled` 口径（省略即 `false`）。
  - 锁定 `server/routes/memory-api.ts` 不再信任请求体 `body.caller`，强制服务端 `public` 回环域。
  - `server/index.ts` `migration.preservedDisabled?.length` 防御式访问。
  - 新增 `tests/test-v041-decouple-and-closure.mjs`（屏蔽 `qq-bridge/` / `plugins/guardian/` 的模块加载验证、`guardian` 启停清理、`/api/memory/*` 防伪造、以及端到端 `.tars-save` 换脑召回/双槽与群隔离/快照回退），并纳入 `oss-ci.yml`。

## v0.4.0 (2026-12-23)
里程碑版本：完成「极简主干 + 插件市场 + `.tars-save` 四层存档 + Lite 无桥开箱 + 沙箱 CLI / MCP」全链路闭环（深色 OLED 风格，全离线单测全绿）。

- **`.tars-save` 四层存档总线与 S/L 快照回滚**：新增 `server/memory/tars-save.ts` 与 `server/routes/saves-api.ts`（`/api/saves/*`），支持多槽位隔离、`owner_private` 底层物理硬过滤、待审检疫审批及 SHA-256 完整性校验 S/L 一键读档回滚。
- **自有 MIT 记忆引擎（零 Cordis/DSH 绑定）**：新增 `server/memory/tars-memory-engine.ts` 并升级 `server/memory/embed-client.ts`（WordPiece 分词 + CPU ONNX `bge-small-zh-v1.5` 推理 + 5 分钟空闲自动卸载；缺模型时优雅无感回退纯 BM25）。
- **Lite 零桥直连模式 & 分级大脑契约**：新增 `server/runtime/brain-contract.ts`（`IBrainRuntime` Tier 1–3 + KV-Cache 安全尾段增量装配器 `assembleUserWithDelta`）与 `server/runtime/openai-compat-runtime.ts`；`plugins/chat` 在 `qq-bridge:3100` 未启动且配置 Lite 参数时自动直连 OpenAI 兼容 API 开聊，并将硬编码角色名改为模板化 `AI 伙伴`。
- **共享自主内核、沙箱外部 CLI 与零依赖 MCP**：新增 `server/runtime/world-blackboard.ts`、`cli-subprocess-runner.ts`、`gemini-cli-runtime.ts`（附 `codex`/`claude` 同构预设）及 `mcp-memory-server.ts`（严守跨房隐私隔离）。
- **四大全新深色 OLED 核心面板**：
  - `plugins/marketplace`：五大分类静态注册表（`registry/index.json`）、兼容徽章、权限透明审查、**一键启用/停用**与**本地插件 ZIP 校验安装**；
  - `plugins/onboarding`：4 步交互向导（环境/CLI 体检 → **保存 Lite 直连配置** → **创建并激活 `.tars-save` 槽位** → **一键勾选启用插件**）；
  - `plugins/saves`：`.tars-save` 存档槽、检索、快照与读档回滚管理页；
  - `plugins/safety-supervisor`：安全监工状态、检疫提案审批与审计事件面板（复用现有控制器）。
- **独立插件分包工具**：新增 `scripts/pack-plugins.mjs`，从已提交 `HEAD` 为官方插件生成独立 `.zip` 与 `plugins-manifest.json`（含 `SHA-256`）。
- **开源门面升级**：重写 `README.md` 首屏，补充 Slogan、Lite 3 行开箱命令及与 OpenClaw / AstrBot / MaiBot / Project AIRI 的横向对比表。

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
