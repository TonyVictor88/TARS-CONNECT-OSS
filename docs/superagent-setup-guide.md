# `dsh-superagent` 通用接入与设置导引

> 本导引仅面向 **开源版用户自行部署独立 DSH 实例** 时参考，不包含任何私有实例配置、密钥或角色人设。

## 1. 架构与职责边界

在 **Team / `dsh-superagent` 模式**下，DSH 与 `qq-bridge` / `TARS-CONNECT` 解耦部署：

- **TARS-CONNECT（`:3210`）**：控制台、插件管理、存档备份、健康体检；
- **`qq-bridge`（`:3100`）**：QQ OneBot v11 消息收发、媒体预处理、快捷指令路由；
- **独立 DSH（如 `:3220`）+ `dsh-superagent` 插件**：管理唯一主脑（`master-brain`）、角色分组（`roleGroups`）以及每个 QQ 群/私聊的可复用子会话。

> 建议始终保持 `dsh-superagent` 的 `stateDir` **独立于** `qq-bridge/state` 与桌面端 DSH 目录，供独占锁与 `orchestrator.sqlite` 使用。

## 2. `cordis.patch.yml` 最小配置片段

在独立 DSH profile 的 `cordis.patch.yml` 中按需声明以下四项（路径与端口请替换为你的本机实际值）：

```yaml
# 1) WebServer 必须绑定 loopback
- id: webserver
  config:
    host: 127.0.0.1
    port: 3220

# 2) dsh-superagent 机器级配置（独立 stateDir）
- id: dsh-superagent
  config:
    stateDir: '<你的独立状态目录>/superagent'
    promptMaxChars: 100000
    admissionContextMaxPages: 10
    admissionContextTimeoutMs: 15000

# 3) 可选：仅接 QQ 时关闭未使用的 Source
- id: dsh-superagent-github
  disabled: true
- id: dsh-superagent-feishu
  disabled: true

# 4) llm-pi-ai 自定义模型 provider 示例（注意 schema 约束）
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      my-provider:
        displayName: My Provider
        apiKeyEnv: MY_PROVIDER_API_KEY
        api: openai-completions
        baseURL: https://example.com/v1
        reasoning: medium
        requestImagePixelBudget: 4000000
        maxRequestImageBytes: 3500000
        models:
          - id: my-vision-model
            name: My Vision Model
            input:
              - text
              - image
            reasoningEfforts:
              off: null
              low: low
              medium: medium
              high: high
```

### 重要约束：模态字段只写 `text` / `image`

在当前 DSH `0.2.1` 中：
- `llm-pi-ai` 的 `input` schema **严格只允许 `["text", "image"]`**；写入 `"audio"` 或 `"video"` 会导致校验失败并隐藏该 `llm-pi-ai` 下的全部 provider。
- 音频与视频在宿主未提供原生 `saveAudio` / `saveVideo` 附件接口前，需通过抽关键帧 + ASR（如 Whisper）等方式兜底；接入第三方中转站前建议用真实音频/视频样本实测中转层是否透传而非静默丢弃。

## 3. 角色分组与单房间模型隔离

常见踩坑：**多个群默认共用同一个 `roleGroupId`（如 `group-ops`）**。如果切单群模型时直接修改共享 `roleGroup` 或调用 DSH 全局 `selectModel`，会连带改变其他群、主脑和 `agent-default-model`。

推荐分层：
1. **全局切换**（`/model global <模型>`）：同时更新默认配置与各 `roleGroup`；
2. **组级切换**（`/model group <groupId> <模型>`）：仅影响该分组下**未单独锁定**的房间；
3. **单房间覆盖**（`/model <群号> <模型>`）：写入该房间独立的持久化 `modelOverride`（优先级高于 `roleGroup.model`），切换时走热切接口（如 `hotSwitchSessionModel`），**不调用全局 `selectModel`、不改共享组、不切主脑路由**。

## 4. 活跃会话误归档自愈

DSH 内置 `ArchivedSessionGate` 会在 `agent/pre-step` 阶段直接拒绝已归档会话的新消息，表现为桥接正常透传唤醒但回合在几十毫秒内以 `reason: { kind: "blocked" }` 静默结束。

建议在自研 `dsh-superagent` 适配器里加两道低成本守卫：
1. **启动自愈**：扫描 `roomSubagents` 当前绑定的活跃 `subagentId`，若意外出现在 `workspaceRegistry.archivedSessionIds` 中，自动调用 `unarchiveSession(id)` 并告警；
2. **派发前自愈**：在 `ensureRoomSubagent()` 派发回合前复检同一条件（只解归档**当前活跃绑定**，绝不动历史轮转会话 `__r(N-1)`）。

## 5. 减少重启的实践

- 将提示词/`hint` 模板、备份限额与排除规则等易变参数外置为独立 JSON，按 `(mtimeMs, size)` 热读并保留 `last-known-good`（参考仓库内置的 `server/data/local/paths.ts` 与 `qq-bridge/src/hot-json.js` + `qq-bridge/runtime-hints.json`）；
- 模型切换尽量走热切接口，仅在修改 `cordis.patch.yml` 或插件编译产物时攒批重启一次。

## 6. 与 `qq-bridge` 联调检查清单

1. `node scripts/doctor.mjs --json --source --bridge --offline` 确认本地缺件与配置状态；
2. 在 DSH 控制台确认自定义 provider 正常出现在模型列表、无 `ValidationError`；
3. 若出现“工具调用已完成但最后一步报 `EMPTY_RESPONSE`”，可在 `qq-bridge/runtime-hints.json` 的 `finishTurn` 提示中要求模型输出一句简短内部记录（不发 QQ）后再结束本轮。
