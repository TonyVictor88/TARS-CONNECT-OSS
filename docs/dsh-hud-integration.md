# DSH 自主陪伴（HUD）插件集成与热切同步补丁指南

> 本指南记录 `dsh-superagent` 宿主侧与 TARS-CONNECT Live HUD 配套的四项通用能力调整（已去敏，不含任何个人路径、密钥、QQ 号或人设内容），方便插件升级后快速对齐。

## 1. 真正终止忙碌回合：`POST /api/vivian/hud-cancel`

TARS-CONNECT 在收到用户喊停（`Alt+Shift+X` / 双击 `Esc` / 自然停指令）时，仅递增本地 `generation` 无法停掉 DSH 内部正在执行的回合。需在宿主 `Sessions` 类新增：

```ts
cancelHudSession(): { ok: boolean; sessionId: string; cancelled: boolean; reason?: string } {
  const agent = this.ctx.agents.get(HUD_SESSION_ID as SessionId)
  if (!agent) return { ok: true, sessionId: HUD_SESSION_ID, cancelled: false, reason: 'session_absent' }
  if (agent.status === 'idle') {
    this.turnSideEffectSessions.delete(HUD_SESSION_ID)
    return { ok: true, sessionId: HUD_SESSION_ID, cancelled: false, reason: 'session_idle' }
  }
  try {
    agent.cancel({ kind: 'user' }, { keepInbox: false })
    this.turnSideEffectSessions.delete(HUD_SESSION_ID)
    return { ok: true, sessionId: HUD_SESSION_ID, cancelled: true }
  } catch (err) {
    return { ok: false, sessionId: HUD_SESSION_ID, cancelled: false, reason: String((err as Error)?.message || err) }
  }
}
```

并在 `http.ts` 暴露 `POST /api/vivian/hud-cancel`。

## 2. 修复空闲 AOT 压缩：`POST /api/vivian/hud-compact`

`compactHudSession()` **必须优先通过 `this.ctx.agents.get(HUD_SESSION_ID)` 获取活跃 `Agent`**（`workspaceRegistry.getSession()` 在部分 DSH 版本返回不到活实例，会误判 `session_absent`）：

```ts
const agent = (this.ctx.agents.get(HUD_SESSION_ID as SessionId)
  ?? this.ctx.workspaceRegistry?.getSession?.(HUD_SESSION_ID as SessionId)) as
  | (Agent & { compact?: () => Promise<unknown>; session?: { compact?: () => Promise<unknown> } })
  | undefined
```

配合 TARS-CONNECT 侧 `plugins/see/index.ts` 的 `scheduleIdleAotCompact()`（阈值 `3 帧 / 1200ms`，`≥ 8 帧` 触发 `400ms` 紧急压缩，并置空 `lastToolObs.imageBase64` 流式丢弃旧帧大图），可防止长程游戏会话无限膨胀。

## 3. 动态全局模型覆盖（零硬编码会话白名单）

`syncBrainRouteModels(overrideGlobalCloud?)` 不应硬编码 `masterId` / `startsWith('room-')` / `HUD_SESSION_ID`，而是动态枚举全部活跃会话：

1. 合并 `ctx.agents.list()`（或 `values()`）、`this.bindings.keys()` 与持久化 `roomBindings`（去重为 `Map<string, Agent>`）；
2. 云端模式优先级：**显式单房 `modelOverride` > 角色组 `roleGroup.model` > 全局模型**；
3. 本地接管模式：清空过期 `modelOverride`，统一热切到本地别名；
4. `ensureHudSession()` **不再**仅在本地模式下热切，而是每次唤醒都调用 `syncHudSessionModel()` 对齐当前全局路由；
5. 在 `http.ts` 暴露 `POST /api/vivian/hud-sync-model`（内部调用 `syncBrainRouteModels(override)`），供 TARS-CONNECT `POST /api/hub/brain-model` 变更后主动推送。

## 4. Windows 桌面键鼠权限弹窗（官方配置口径）

在独立 DSH profile 的 `cordis.patch.yml` 中，使用 `@deepseek-ai/dsh-cua-windows` 官方提供的配置项即可关闭系统级键鼠逐会话确认弹窗：

```yaml
- id: cua-windows
  name: '@deepseek-ai/dsh-cua-windows'
  config:
    agentPreset: ptc
    requireSystemInputApproval: false
```

### 关于「逐应用权限弹窗」的说明

- `@deepseek-ai/dsh-cua` 当前版本（`ApplicationAccess`）**未暴露**全局免弹窗配置项（如 `autoAllowAllApps`）；应用级授权仅在用户在界面点击「总是允许」后按应用持久化保存在 `cua_permissions_*.json` 中。
- 如需跨所有软件/游戏零逐应用弹窗操控，请优先让 HUD 会话调用 TARS-CONNECT 自带的 **`mcp_tars-hud_hud_observe` / `mcp_tars-hud_hud_act`** 工具链（统一受 TARS「操控模式 + 桌面操控闸门 + 双击 `Esc`」保护，无需逐应用弹 DSH 授权窗）。
