# 斜杠快捷指令契约与速查（Slash Commands）

> 适用范围：`qq-bridge` 的主人斜杠命令（`runOwnerSlashCommand`），仅对 `ownerQQ` 放行。  
> 在 **Team / `dsh-superagent` 模式**下，系统存在唯一主脑（`master-brain`）与多个 `room-*` 群/私聊房间会话。

---

## 一、模型切换类（最常用）

| 指令 | 作用范围 | 行为与注意事项 |
| :--- | :--- | :--- |
| `/models [local]` | 只读查询 | 列出当前可用模型与 `#编号`（`local` 只看本地网关） |
| `/model global <模型\|档位\|#编号>` | **全局（主脑 + 全部群/私聊 + 全部 `room-*`）** | 持久化写 `config.json`，同步全部 `roleGroups` 并对所有活跃 `orchestrator-*` / `room-*` 执行 `selectModel` |
| `/model global clear` | 全局 | 清除全部角色分组的模型覆盖，回落全局默认 |
| `/model se <模型\|档位>` | **仅当前群/私聊会话** | 兼容旧表 `state.sessions[key]` 与 `dsh-superagent` 最新 `room-*` 会话；统一走 `modelProfiles` 别名解析（`local` 固定解析为 `lmc/LMC CHAT`，不拿网关物理模型名撞 DSH） |
| `/model <群号> <模型\|档位>` | **从私聊/控制台直切指定群** | 例：`/model 642809585 gemini`、`/model 642809585 local`（也支持 `/model group:<群号> <模型>` 与 `/model private:<QQ号> <模型>`） |
| `/model <分组> <模型\|#编号\|clear>` | 指定角色分组 | 如 `/model master gemini`、`/model master local`、`/model master clear` |
| `/model <模型\|档位>` | 当前房间所属分组 | 回执会明确说明仅改了哪个分组；要整只机器人一起切请用 `/model global <模型>` |

### 当前常用快捷档位（`config.json` → `dsh.modelProfiles`）
- `local` → `lmc / LMC CHAT`（本地网关别名）
- `gemini` → `google / gemini-helium`
- `deepseek` / `cloud` → `deepseek-official / deepseek-flash`
- `gpt` → `maru-code / gpt-6.2-sol`

---

## 二、路由与会话维护类

| 指令 | 别名 | 作用 |
| :--- | :--- | :--- |
| `/help` | — | 查看当前模式下的完整指令列表 |
| `/status` | — | 查看当前房间分组、生效模型与主脑状态 |
| `/route [cloud\|lmc\|split]` | `/brain`、`/cloud`、`/local`、`/split` | 查看或切换主脑/本地路由三模式（云端主用 / 本地 `LMC CHAT` 全接管 / 大小脑分离） |
| `/reset [master]` | `/new` | 重置当前房间上下文（并同步轮转 `room-*`）或重建唯一主脑 |
| `/compact [master]` | `/compass` | 压缩当前房间或主脑上下文 |
| `/rotate [master\|all]` | — | 强制轮转当前房间、主脑或全部房间会话 |

---

## 三、分组、发言态与软技能类

| 指令 | 别名 | 作用 |
| :--- | :--- | :--- |
| `/groups` | — | 查看全部角色分组与绑定模型 |
| `/assign <roomKey> <groupId>` | — | 将房间绑定到指定角色分组 |
| `/tickets` | — | 查看当前房间工单状态 |
| `/silent` | `/quiet` | 切换当前会话为静默模式 |
| `/active` | `/speak` | 恢复当前会话为活跃模式 |
| `/role [名称]` | — | 非 Team 模式下查看或切换角色预设 |
| `/skills` / `/skill <名称>` | — | 查看或调用软技能本 |

---

## 四、维护红线（回归门禁）

- 每次修改 `runOwnerSlashCommand`、`applyGlobalModel`、`applySessionModel` 或 `resolveShortcutOrCatalogModel` 后，必须跑：
  ```powershell
  node --test server/test-slash-commands-audit.mjs
  ```
- `local` 档必须优先读取配置别名（`profiles.local.model` / `LMC CHAT`），禁止直接把网关返回的物理模型名塞给 DSH `selectModel`。
