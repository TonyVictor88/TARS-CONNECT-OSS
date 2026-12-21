# low-power · 低功耗常驻（P4）

TARS-CONNECT 插件面板：把 QQ 桥 `W17 低功耗常驻底座` 的状态收在一个页面里看、在一个页面上改。
页面顶上是「通用启停与依赖控制」三行控件（调度 / QQ 桥 3100 / 本机 LMC 8080），下面是 Bento 双栏、
2×2 参数栅格与三行观察笔记时间线。

## 职责

- **只读（GET /api/low-power）**：读桥 3100 的 `GET /api/low-power` 实时状态 + 探本机 LMC 网关
  `http://127.0.0.1:8080/v1/models`（1.5s 短超时）拿 `detectedModels` / `activeModel`；
  桥离线或老版本没有该接口时，退读 `qq-bridge/config.json → socialV2.lowPower`，回固定离线结构
  （`tier:'offline'`、`mechanicalFallback:!lmcOnline`），**绝不 500**。
- **只读（GET /api/system/services）**：本页只取 `bridge` 与 `lmc` 两行，用于端口 / pid / 延迟 / 上下线
  与**行内动作集合**。页面不写死任何静态假按钮：某行有哪些动作、带不带 `confirm2`、token 族是什么，
  全部跟随该接口回包。
- **写（POST /api/low-power）**：核心路由 `server/routes/low-power-ops.ts`，统一走 `handleWrite`
  （同源 + JSON + 一次性绑定 token + 白名单）。白名单只放 `mode / model / highIntervalMs /
  standbyIntervalMs / nightIntervalMs / softWakeCooldownMs / triggerNow`；
  **`baseURL` 固定 `http://127.0.0.1:8080/v1`，出现即拒**（禁止把请求改发外部云端）。
  桥在线优先透传 3100（热生效）；桥离线则本地兜底落盘（备份 + 原子写 + 读回），提示重启后生效。
- **桥启停（POST /api/bridge/service）**：由 `server/routes/bridge-ops.ts` 的 `handleWrite` 收口
  （同源 → Content-Type → JSON → 一次性 token（`pluginId:'bridge'`、`tokenFamily:'service'`）
  → 动作白名单 start/stop/restart）。**本页签桥的 token 时绝不复用 low-power 的族**，按行
  `ownerPlugin + tokenFamily` 现签。

## 页面结构

| 区块 | 内容 |
|---|---|
| Hero 状态带 | 模式大字 + 档位 / 刷新周期 / 模型读数 + 三颗依赖灯（调度 / 桥 3100 / LMC 8080）+ 告警合流条（同义文案去重） |
| 通用启停与依赖控制 | 三行：低功耗常驻调度 / QQ 桥 / 本机 LMC。每行 = 状态 LED + 端口或模式读数 + 状态双行 + 主按钮 + `⋯` 菜单 + 行内回执 |
| 模式与节流观察（Bento c2） | 左卡：三档分段条 + LMC 模型选择（`auto` 开啥用啥）+ 重新探测；右卡：2×2 省流统计 + 省流率 + 最近巡检 / 最近调用 / 错误读数 |
| 动态刷新率周期参数（2×2） | 四格毫秒输入（各自标注范围与现值换算）+ 应用保存 + 立即巡检一跳 + 行内回执 |
| 小脑三行观察笔记 | 时间线（看到了什么 / 我的感觉 / 记一笔）+ 全部 / 仅私聊 / 仅群聊过滤；最多 30 条 |

## 三行控件交互（与 `_shared/service-control.js` 同一套范式）

- **启动免确认**；**停止 / 重启必须二次确认**（弹层取 `act.confirm2 || act.confirm`，无文案时用本地默认文案）。
- 动作不可用（`enableWhen:'service:bridge:up'` 而当前 down）直接 `aria-disabled`，不出假按钮。
- 每行动作成功或失败都写**行内回执**（`.lp-receipt`）：成功带 pid / 延迟，失败走 `humanize()` 人话映射。
- 本机 LMC 是外部只读行：只显示 `baseURL` / 模式读数 / 活跃模型，徽标「外部管理」，不给按钮。
- 调度行主按钮随状态翻转：`off → 启动`（回到上一次有效模式）、运行中 `→ 重启`（`triggerNow`），
  停止为危险色 + 确认；`⋯` 菜单给「立即巡检一跳 / 切到机械模式 / 切到 LMC 动态（LMC 离线则禁用）/ 关闭巡检」。

## 三档模式

| mode | 语义 | Token 消耗 |
|---|---|---|
| `off` | 关闭巡检 | 0 |
| `subtick` | 0 模型机械模式：只做 Gate 0 门控（无变化即拦截） | 0 |
| `vrr` | LMC 动态常驻：Gate 0 放行才调本机 `LMC CHAT`，产出三行观察笔记 | 极少（仅放行时） |

## 前端约束（契约 §八）

- 只用 `ui.el` / `textContent`，**禁用 `innerHTML`**；按钮一律 `span + role=button`，不写 `el('button')` 字面量。
- 本插件不 spawn/exec 任何进程，不读画面、不 import `child_process`（`plugin-check` 会钉）。
- 页面自带 3s 轮询（`GET /api/low-power` + `GET /api/system/services`），节点断开自动停表；
  `update(ctx, host)` 复用同一份状态对象，不重建 `#page-body`。
- 美术样式走注入的 `#lp-page-style`，只加 `.lp-*` 命名空间，不碰 `ui/styles.css`。
- 必须保留的导出形状：

```js
export default {
  stage: 'P4',
  __pure: { modeLabel, tierLabel, fmtInterval, fmtClock, scopeLabel, humanize, composeReceipt, signatureOf },
  async render(ctx) {},
  async update(ctx, host) {},
};
```

## 数据与安全

- 笔记只透出 `owner_private` / `group:<id>` 两种观察域，字段截断 200 字；响应不含 QQ 号与正文原句。
- 控制台令牌只在服务端读写，绝不进响应体；插件 UI 也不持令牌（每次写动作现签一次性 token）。
- 桥行 token 与 low-power token 分族：`low-power` 走 `{pluginId:'low-power', action:'low-power'}`，
  桥启停走 `{pluginId:'bridge', action:'service'}`。

## 验收

```powershell
cd <TARS_ROOT>
& "<TARS_ROOT>\launcher\node.exe" tools/verify/plugin-check.mjs --id low-power   # 必须 0 FAIL
& "<TARS_ROOT>\launcher\node.exe" --check plugins/low-power/ui.js                  # 语法门
& "<TARS_ROOT>\launcher\node.exe" --check server/index.ts
& "<TARS_ROOT>\launcher\node.exe" --check server/data/local/low-power.ts
& "<TARS_ROOT>\launcher\node.exe" --check server/routes/low-power-ops.ts
& "<TARS_ROOT>\launcher\node.exe" server/test-low-power-plugin.mjs                # 14 项全绿
```

页面真值（无头 Chrome，只读 GET，不动 3100/3210）：

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --headless=new --disable-gpu --no-sandbox `
  --virtual-time-budget=15000 --dump-dom "http://127.0.0.1:3210/#low-power"
```

判据：渲染区里 `<div class="lp-row">` ×3、`lp-receipt` ×3、`.lp-param` ×4、`.lp-card` ×2、`lp-timeline` ×1；
三行状态分别落「运行中 · 机械降级 / 在线（常驻调度）/ 离线 · 外部管理」。

上线：`POST /api/plugins/rescan`（token 绑 `plugins`）→ `POST /api/plugins/low-power/enabled {"enabled":true}`
（token 绑 `low-power`）。改 `ui.js` 直接刷页面（`?v=` 穿透缓存）；改 `index.ts` 用 `POST /api/plugins/low-power/reload`。

## 依赖

- 桥侧：`qq-bridge` 的 `GET/POST /api/low-power`（W17-LP-BRIDGE，默认 `mode:'subtick'`）。
- 内核：`server/data/local/bridge-client.ts`（桥令牌与回环客户端）、`server/plugins/write-gate.ts`。
- 服务清单真源：`GET /api/system/services`（`server/routes/system-ops.ts`）；桥启停写门
  `server/routes/bridge-ops.ts`。本机端口真源：`server/data/local/paths.ts`（`readPorts().localModel` 默认 8080）。
