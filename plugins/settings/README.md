# 设置（settings）

运行信息 · 接口 · 开关 · 诊断。诊断自检与版本信息两个只读出口，外加唯一一个手动「检查更新」写动作。

## 职责边界

- 只读编排：自检走本机探活 + 看守账本直读；版本信息走 `server/data/local/version.ts` 唯一真源，插件自己不读 git、不读盘；
- **唯一联网动作**是 `POST /api/version/check`（内部 `git fetch`），仅在用户显式点击时触发；
- 只做只读比对，不做自动覆写升级：不 `git pull` / `reset` / `checkout`，不改工作区、不写盘；
- 本地源不可用时返回固定离线形状（200 + `ok:false`），不回落老面板代理。

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/selfcheck` | 本机探活 + 看守账本汇总；异常回落 `{ ok:false, error:'local_source_unavailable', items:[] }` |
| GET | `/api/version` | 版本 / 契约 / 能力 / 仓库状态（`readOnly`，`cacheMs 2500`，`timeoutMs 5000`，不联网）；异常回落 `version_unavailable` |
| POST | `/api/version/check` | 手动检查远端更新（`readOnly:false`，`timeoutMs 12000`）：`git fetch` → `ahead` / `behind` / `canFastForward`，返回同形状完整载荷 |

`GET /api/version` 固定字段见 `SPEC.md §2.4`：`service / version / contractVersion / capabilities /
bootShortCommit / bootCommit / bootAt / needsRestart / app / bridge / remote`，
其中 `app` / `bridge` 为 `RepoGitStatus`（`available, branch, commit, shortCommit, commitTime, commitSubject, tag, dirty, dirtyCount`）。

## 动作

| id | 文案 | 落点 |
|---|---|---|
| `set-save` | 保存 | `POST /api/settings`（核心端点白名单） |
| `set-reset` | 恢复默认 | `POST /api/settings` |

写操作在前端自签一次性 token（`POST /api/tokens {pluginId:'settings', action:'settings'}` → `x-tars-token`），
不把 token 存进任何持久化；`POST /api/version/check` 由 `server/plugins/runtime.ts` 统一拦同源 + JSON + token（单次有效、单飞）。

## 验收

```bash
node --check plugins/settings/index.ts
node tools/verify/plugin-check.mjs --dir plugins/settings   # 期望 0 FAIL / 0 WARN
```

在线验收（服务已在 3210 运行时）：`GET /api/version` 200 且 `app.available === true`；
`GET /api/version` **不**使 `remote.checkedAt` 变化（不联网）；手动 `POST /api/version/check` 后
`remote.checkedAt` 刷新，无 token / 跨源 / 非 JSON 一律 403。
