# 插件脚手架（_template）

**开工前只读两处**：`docs/plugin-onboarding.md` 的 **§零 一屏入口** 与 **§四 actions schema**；本目录是可复制的真样板（校验器 **28 PASS / 0 FAIL**，含 v1.6 视觉门禁与 W30-3/W30-5 选中态两项）。

复制本目录为 `plugins/<你的插件 id>`，改 `manifest.json` 的 `id/name/description`、`index.ts` 的 `pageMeta` 与路由、`ui.js` 的页面内容，然后跑校验：

```powershell
node tools\verify\plugin-check.mjs --id <你的插件 id>   # 单插件
node tools\verify\plugin-check.mjs --all                # 全仓回归（含 _template）
```

**六条照错就装不上/不许合并的硬规则（2026-11-23 现网实测 + 2026-12-23 查重红线）**：
1. `actions[].path` **必须 `/api/...`** 开头（写相对路径 → 离线 FAIL、在线 broken）；
2. `actions[].readOnly` **只允许省略或 `false`**，写 `true` 直接拒载；只读走路由级 `readOnly`；
3. `index.ts` 必须 `export const pageMeta`（title/sub/icon/stage/featureIds），缺了校验 FAIL；
4. `index.ts` **不是可选**，缺文件插件注册即 broken；
5. **视觉红线（v1.6）**：`ui.js` / 自有 `.css` 禁渐变、禁外部 `box-shadow`、`border-radius >2px` 直接 FAIL；硬编码色彩 WARN（详见 §视觉红线）。
6. **强制查重红线（2026-12-23）**：**严禁新建与现有插件重名、重 API 路由或同业务域重叠的插件**（如过去的 `saves ↔ archive`、`onboarding ↔ contract`、`safety-supervisor ↔ gate`）。开工前必先扫 `plugins/` 与 `registry/index.json`；能并入现有插件的必须并入。上线前必跑 `node scripts/doctor.mjs --json --source --offline`，要求 `plugin_duplicates: ok`（校验函数：`findDuplicatePluginCapabilities` in `server/plugins/loader.ts`），CI 单测同步拦截。

上线要**先取 token**（`POST /api/tokens`，TTL 600s、单次有效；`pluginId` 必须等于目标写端点的插件 id，`rescan` 例外绑定 `plugins`），再 `POST /api/plugins/rescan` → `POST /api/plugins/<id>/enabled {"enabled":true}`。

判定核心在 `tools/verify/plugin-check-core.mjs`：本 CLI 与在线 `/api/plugins/verify` 复用同一套规则（单一真源），离线与在线结论必须一致。

## 包结构

| 文件 | 必需 | 说明 |
|---|---|---|
| `manifest.json` | 是 | id / name / version / kind / stage / permissions / routes / actions / ui 声明 |
| `index.ts` | 是 | 默认导出 `{ register(ctx), onDisable? }`，并 `export const pageMeta`；可选 `export const service`（服务行） |
| `ui.js` | 有页面则必需 | 默认导出 `{ stage, render(ctx), update(ctx, host) }` |
| `README.md` | 建议 | 职责、依赖、验收口径 |

## 页面元数据（§13.2）

`index.ts` 必须导出 `pageMeta`，标题 / 副标题 / 图标 / 阶段 / 功能开关以此为唯一真源；壳层 `ui/app.js` 的 `MODULES` 表只是兜底，禁止为新页往表里加行。

```ts
export const pageMeta = {
  title: '示例插件',
  sub: '一句话副标题',
  icon: 'puzzle',
  stage: 'P1',
  featureIds: [],
};
```

`stage` 取值：`now | P1 | P2 | P3 | P4`；`featureIds` 必须是 `manifest.featureIds` 的子集。

## 可选：服务声明 `export const service`（契约 §14，概念名 serviceDecl）

插件要不要出现在「服务控制」/ `GET /api/system/services`，由 `index.ts` 顶层导出 `service` 决定；**不导出就不产生服务行**。`index.ts` 里保留了一段完整注释示例（有端口 / 零端口逻辑服务两种）。

| 字段 | 必填 | 说明 |
|---|---|---|
| `root` / `entry` | 是 | 服务根 + 入口；缺任一 → 声明被丢弃（插件不 broken） |
| `ports` | 否 | 前端端口列 + 默认探活；零端口写 `[]` |
| `readyPorts` / `locatePorts` / `cmdlineKeywords` | 否 | 就绪判据 / 定位端口 / 命令行关键字 |
| `label` | 否 | 总控页显示名，缺省用插件 id |
| `mode` | 否 | `resident` / `ondemand` / `external`，缺省由 `modeOf(id)` 兜底 |
| `includeInBatch` | 否 | `false` = 不进「全部启动 / 全部重启」 |
| `tokenAction` | 否 | 该行 token action 族，缺省 `service` |
| `customLifecycle` | 否 | `true` = 生命周期走插件自己的路由，`service-ops` 不生成 spawn 规格 |
| `route` | 否 | `{start,stop,restart,bodyShape?}`，缺省 `/api/<id>/service` + `{action}` |
| `healthPath` | 否 | 零端口逻辑探活；必须 `/api/` 开头（现行仅 low-power 接线，见契约 §14.5） |
| `actionTimeouts` | 否 | `{start?,stop?,restart?}`，随行下发给前端保险丝 |

## 共享 UI 与视觉红线（契约 §15）

- **骨架**：`import { makeBlock } from '../_shared/blocks.js'`（本模板已用），不要手写 `.block/.block-head/...`。
- **服务控制**：`import { buildServiceControlBlock, stopServiceControlPolling } from '../_shared/service-control.js'`；总览 / 设置页同一个 renderer，离开页面停轮询。
- **动作条**：声明了 `actions[]` 就用 `ctx.actions.render(host, {selection})`，不自造按钮、不自己写「确定吗」。
- **禁渐变**：`linear-gradient` / `radial-gradient` / `repeating-*` / `conic-gradient` 一律不用；实心纯底 `var(--bg)` / `var(--surface)`。
- **禁外部阴影**：仅允许 `box-shadow: none`、`var(--rule-glow-weak|led)`、`inset`。
- **全站直角**：`border-radius` 每角 `0`（原则）/ `1px` / `2px`；>2px、`50%`、`999px` 一律 FAIL。
- **颜色只走 token**：`--bg --surface --line --line-strong --led --text --text-dim --text-faint --ok --warn --bad`；不写十六进制 / `rgba()` / `hsl()` 独立色值。
- **DOM 安全**：只用 `ui.el` / `textContent`；禁用 `innerHTML` / `outerHTML` / `document.write` / `eval`；按钮走 `span[role=button]`，不写 `el('button')`。

> 视觉项由 `plugin-check-core.mjs` 静态扫描 `ui.js` + 插件目录内全部 `.css`：红线 1–3 为 FAIL，硬编码色彩为 WARN；改完必须 `--all` 实跑。

### 选中态规范（契约 v1.6 §15.6 · W30-5）

切换器 / 筛选条 / tab 的「选中」一律复用壳层既有控件，插件目录内不另起一套：

| 场景 | 用（唯一允许） | 禁止 |
|---|---|---|
| 主按钮型切换 | `.opt-btn` + `is-active`（动态 `classList.toggle('is-active', 命中)`） | 静态字面量里写死 `is-active` |
| 筛选片 / 标签切换 | `.filter-chip` + `is-active`，或用 `aria-checked="true"` / `aria-pressed="true"` 表达选中 | 自造 chip 控件、只靠颜色不挂状态位 |
| 选中态视觉 | **实心不透明底 + 高对比前景**（对比度 ≥ 4.5:1，反相成立） | `.is-ghost` 描边冒充选中；用 `:hover` 底色顶替选中态 |
| 静态徽章 / 计数 / 版本号 | 只作静态展示 | **禁挂** `is-active`（那是状态位，不是可切换控件） |
| 空 / 不可用动作 | `aria-disabled="true"` | 用 `aria-checked` 表示「未选中且不可用」 |
| 破坏性动作二次确认 | 壳层 `.is-armed` | 插件自造确认弹层 / 自写「确定吗」 |

- 选中配色只取 `:root` token（`--led` / `--led-hi` / `--surface` / `--bg` / `--text`…），插件目录内**禁止**自写渐变、外部阴影、大圆角（渲染红线照旧生效）。
- 门禁分两层：离线 `plugin-check` 静态扫 `ui.js`（选中态两项 WARN）；在线探针把 `getComputedStyle` 采样喂给 `tools/verify/k14-judge.mjs` 导出的 `judgeActiveStates()`，校验真实计算样式反相成立、`.is-ghost` / `:hover` 未覆写、静态节点未误亮。
- 空集口径与 K14 一致：未采到任何选中态样本 → PASS 但注明「结构未验」，必须在非 OLED 档真正选中一次后复验。

## 进程拉起口径（§13.4 · 硬边界）

**禁止**在插件的 `index.ts` / `ui.js` 里直接 `spawn` / `exec` / `execFile` / `fork` 外部可执行程序。校验器命中即 FAIL。

### 反例（禁止）

```ts
import { spawn } from 'node:child_process';
spawn(process.execPath, ['some-script.js'], { windowsHide: true });
exec('powershell -File something.ps1');
```

> 注：node 解释器统一用仓内 `runtime\node\node.exe`，可用环境变量 `TARS_NODE_EXE` 覆盖；插件代码不要写死任何盘符路径。

### 正确做法（二选一）

1. **仓库包装脚本**：外部引擎的拉起收口到仓库内 `tools/<name>.ps1` —— 隐藏窗口、stdout/stderr 落日志、写 pid、等端口起来、失败非零退出；插件只经仓库隐藏启动入口调这个包装脚本，不自己拼命令行。
2. **仓库内隐藏启动包装**：调 `server/data/local/proc.ts` 导出的 `spawnHidden(cmd, args, opts)`（`windowsHide` + 日志 fd + `unref`），不要裸用 `node:child_process`。

判据是「有没有直接构造外部可执行命令行」，不是「有没有 import child_process」：只引用仓库内包装函数不算违规；直接调外部 exe / ps1 / 脚本一律违规。

## 接入与生效边界

- 新增目录：`POST /api/plugins/rescan` → 需要启用再 `POST /api/plugins/<id>/enabled {"enabled":true}`，**不用重启服务**。
- 改 `index.ts`：`POST /api/plugins/<id>/reload`，运行时按 mtime 换新 URL 重新 import。
- 改 `ui.js`：直接刷页面（`/plugins/<id>/ui.js` 是 `no-store` 直读盘）。
- 停用插件：`ui.js` 立即 404，导航随之消失，这是设计。
