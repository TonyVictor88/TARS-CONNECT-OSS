# 对话（chat）

在 TARS 控制台里与 VIVIAN 直接对话（`console:owner` 面板会话），并切换线上 / 本地 LMC 模型与思考强度。

## 职责边界

- 只做**同机转发 + 形状归一**：会话、命令解析、DSH 投递、消息落盘都在 qq-bridge 侧；
- 不代理 OneBot，不进 QQ，不写任何业务状态文件；
- 控制台令牌（`qq-bridge/config.json` 的 `consoleToken`，回退 `qq-bridge/state/console-token`）
  只在服务端读取，仅用于出站请求头 `x-console-token`，绝不进响应体 / 日志 / 前端。

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/chat/state` | 探活 3100（桥）/ 8080（LMC）/ 3220（DSH），转发 `GET /api/direct-chat` 与 `GET /api/dsh/model`；下游未就绪时仍返回 200 + 完整默认字段 |
| POST | `/api/chat/send` | 校验 `text`（或 `action:"clear"`），转发 `POST /api/direct-chat` |
| POST | `/api/chat/model` | 转发 `{target, scope, key, reasoningEffort}` 到 `POST /api/dsh/model`；旧桥 404/405 时思考强度回退 `POST /api/dsh/effort` |

`GET /api/chat/state` 固定字段：

```
ok, bridgeOnline, key, sessionId, dshReady, dshUp, lmcUp, busy, role,
model { provider, model, reasoningEffort, localModel, cloudModel, override, usingFallback },
messages [{ id, seq, role, text, at }], commands []
```

## 动作（`ctx.actions.render` 统一渲染）

| id | 文案 | 落点 |
|---|---|---|
| `chat-cloud` | 切线上模型 | `POST /api/chat/model` · `{target:"cloud", scope:"global"}` |
| `chat-local` | 切本地 LMC | `POST /api/chat/model` · `{target:"local", scope:"global"}` |
| `chat-reset` | 重置会话 (/new) | `POST /api/chat/send` · `{text:"/new"}` |
| `chat-status` | 状态 (/status) | `POST /api/chat/send` · `{text:"/status"}` |

> `chat-status` 的 label 为「状态 (/status)」：动作声明硬上限 12 字，原「会话状态 (/status)」
> 超限会被 `loader.validateActions()` 拒载（`plugin-check` FAIL），故按上限收紧。

## 页面

1. **模型与会话控制**：4 个动作按钮 + 读数板（当前模型及线上/本地归属、LMC 8080 / DSH 3220 在线状态、
   思考强度 `low/medium/high/max` 切换、9 条快捷会话命令）。
2. **VIVIAN 直聊 TUI**：`__TuiLog.mountStream` 渲染消息流（`.tlx-type-text` 打字动效 + 句尾光标）；
   角色前缀为 `> [HH:MM:SS] 你：` / `[HH:MM:SS] VIVIAN：` / `· [HH:MM:SS] [CMD] `；
   首次 `reset`，之后按 `msg.id` / `msg.seq` 增量 `append`；底部 `>` 输入框 + `[发送]`（Enter 发送）。

写操作在前端自签一次性 token（`POST /api/tokens` → `x-tars-token`），不把 token 存进任何持久化。

## 验收

```bash
node --check plugins/chat/ui.js
node --check plugins/chat/index.ts
node tools/verify/plugin-check.mjs --dir plugins/chat --json   # 期望 fail: 0
deepsec shield scan plugins/chat --ignore-file deepsec-ignore.yaml
```

在线验收（服务已在 3210 运行时）：`GET /api/chat/state` 200 且字段齐全；页面读数板与直聊框出现；
直聊发送后消息落 `qq-bridge/state/direct-chat.json`，轮询追加显示。

> 注意：`/api/direct-chat` 与 `POST /api/dsh/model` 需桥进程加载到对应版本；桥未重启前会命中
> `downstream_unavailable` / 404，插件按设计静默降级（state 仍 200），重启桥后自动恢复。
