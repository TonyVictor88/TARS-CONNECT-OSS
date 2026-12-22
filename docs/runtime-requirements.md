# 开源运行资源和配置对照

本表为部署助手和维护者记录本版代码实际读取的位置。重新分发外部组件前，请由维护者确认版本、来源和适用的授权条件。

| 能力 | 最小依赖和核对方式 | 缺少时的处理 |
|---|---|---|
| 控制台 | `server/plugins/loader.ts` 与 `plugins/contract/index.ts` 优先读取 `tools/verify/plugin-rules.json`，缺失时回退内置 `server/plugins/plugin-rules.json`（随更新包分发，旧版升级也能拿到） | 两者皆缺或存在损坏覆盖件时会阻止启动。独立验证接口另需 `tools/verify/plugin-check-core.mjs`（缺失时 `/api/plugins/verify` 返回 `mode: "runtime-fallback"`） |
| 桥安装 | `qq-bridge/package.json` 声明依赖和 `scripts/patch-snowluma-sdk.mjs` 安装钩子，后者相对于桥目录 | 索取精确 SDK 版本、补丁和幂等性验证。体检列出的其余 scripts 路径需按实际命令补交 |
| 桥加载 | `whalelife-adapter.mjs` 静态导入 `qq-bridge/src/core/document-store.mjs`（MIT 净室实现） | 已内置纯 Node.js 实现，提供按会话/key 隔离、SHA-256 `revision` 乐观并发校验与原子落盘；`whalelife-adapter.mjs` 中其余意图子集仍保留原来源许可说明 |
| 普通文本聊天 | 聊天插件 → 桥 direct-chat → DSH 会话。需要已就绪的主脑和已挂载的聊天插件 | 检查聊天路径的模拟回执。独立模型端点响应不能替代此步骤 |
| 字幕 | 优先取 `socialV2.see.watch.subtitle.scriptPath`，再依次查项目根、桥根下的 `tools/subtitle-ocr/ocr.py`。显式路径建议为绝对路径 | Python 程序接受 `--min-score`，标准输入每行图片路径，标准输出逐行 JSON。需要工作程序、模型和离线样本。单独的 QQ 图片预读未验证 |
| QQ 图片预读 | 此版未定位独立图片 OCR 工作程序或调用协议 | 待提供入口和离线样本，不能通过字幕体检推断 |
| WD 标签器 | `plugins/wd-tagger/tagger-worker.py`，模型在 `runtime/models/wd-tagger/<modelId>/`。需 `model.onnx` 和 `selected_tags.csv` | `/api/wd-tagger/status` 可查文件和工作程序状态。缺模型时预热返回 `model_not_downloaded`，请先确认来源和用户意愿。标签结果不能替代文字识别 |
| Android | `scripts/android/pack-tars-anywhere.mjs` 要求 `SPEC.md`，控制台另需上面的规则。包内 `connect/` 与 `bridge/` 分离 | 确认桥到 server 的导入映射、移动端配置位置和宿主依赖。打包成功也需单独验证装载 |

### 字幕的离线验收

`enabled=false` 时不拉起进程。启用后先核对 `pythonPath` 或 `SUBTITLE_OCR_PYTHON` 和上述脚本，明确模型来源。体检只查文件，`inferenceVerified` 仍为 false。可用临时路径运行 `node --test server/test-image-ocr-worker.mjs`，测试替身模拟工作程序按输入的 `path` 原样回传一行 UTF-8 JSON。成功应含 `ok=true`、`lines` 数组（每项含 `text` 和 `score`）和耗时 `ms`，失败应含 `ok=false` 与 `why`。收到匹配结果后才能把工作程序记为就绪。测试未采集屏幕，也未验证真实模型的准确率。

## 配置核对

| 用途 | 运行代码 | 适配提示 |
|---|---|---|
| 会话主脑 | `dsh.baseUrl`、`dsh.privateReasoningEffort`、`dsh.groupReasoningEffort` | 先核对宿主，桥的默认地址为回环 3080。历史模板中的 `dsh.url`、`socialV2.*ReasoningEffort` 不自动迁移 |
| QQ | `snowluma.wsUrl`、`snowluma.accessToken`、顶层 `ownerQQ` | 同时核对 DSH 的 QQ 模式同步来源。不要沿用示例 QQ 号。普通模式按 `deny` 优先、`allow.private` 和 `allow.groups` 分别过滤 |
| 人设 | 编辑稿 `user-data/persona/instructions.md`，桥的检查来源 `vivian/persona/instructions.md`，控制台默认编辑 `vivian/plugins/dsh-superagent-vivian/prompts/vivian-persona-core.md` | 现有 `scripts/apply-vivian-persona.mjs` 有特定宿主约定。确认目标和重载才能标记生效 |
| 向量记忆 | `/api/memory` 的记录按作用域和 ID 更新，仅驻留于控制台进程，重启后需要重新写入 | 可设 `TARS_VECTOR_MEMORY_MAX_RECORDS` 为正整数。健康接口返回 `maxRecords`，未限制时为 null。超额新增返回 507，已有记录可更新，不自动淘汰 |
| 手机过程 | 桥启动时仅补齐缺失的 6 条 QQ 预置定义。库位置使用 `socialV2.phone.proceduresDir` 或桥的 `state/procedures` | 已有文件包括无法解析的文件保持原样。手动删除定义前设 `socialV2.phone.seedProcedures=false`，否则下次会补齐。显式关闭 `phone.enabled` 也会跳过。初始化不会执行手机操作 |
| 端口 | 控制台默认 3210，桥 `consolePort` 默认 3100。部分代理另读 `launcher-config.json` 的 `ports.bridgeCtrl` | 使用非默认端口时逐项核对，部分热同步仍固定 3100 |

## 分发自检

先核对 `node scripts/doctor.mjs --source --bridge --offline --json`，再对解包后的同名入口重复检查。源码资源和用户补充的外置资源需分开说明。当前 `tools/` 在忽略和更新保护范围内，不能只把规则放进本机后宣称发行包包含规则。公开资源的交付位置、更新方式及版权材料仍需维护者确定。
