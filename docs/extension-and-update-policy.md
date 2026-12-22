# 扩展边界与更新策略（Core / Brain / Channel 分离）

本说明面向自写插件、接入自定义主脑，或移除了 QQ / OneBot 通讯链路的二次开发用户，说明如何在升级 `TARS-CONNECT-OSS` 时避免覆盖自定义内容或复活已移除组件。

## 1. 三层分离模型

| 层级 | 默认目录 / 组件 | 职责 | 升级策略 |
| :--- | :--- | :--- | :--- |
| **Core（控制台核心）** | `server/`、`ui/`、`scripts/`、内置 `plugins/` | 界面框架、插件加载、动作闸、健康体检、更新回滚 | 随发行更新包升级 |
| **Brain（可插拔主脑）** | 外部 `dsh` / 本地推理 / 云端 API / 自定义适配器 | 模型推理与会话调度，通过配置或插件接入 | 主脑独立维护；配置与 `launcher-config.json` 受保护 |
| **Channel（可选通道）** | `qq-bridge/`、`plugins/bridge/`、`plugins/snowluma/` | QQ / OneBot 等具体通讯链路 | 默认随包升级；若已移除或自建替代链路，请在 `update-policy.json` 中跳过 |

## 2. 受保护路径（永不覆盖或删除）

更新器 `scripts/updater.mjs` 默认保护以下路径（详见 `PROTECTED_PATHS`）：

- 用户配置与运行时：`qq-bridge/config.json`、`qq-bridge/state/`、`qq-bridge/runtime-hints.json`、`launcher-config.json`、`.env`、`user-data/`、`state/`、`logs/`、`archives/`、`persona/`、`runtime/`、`dsh/`、`SnowLuma/`、`tools/`、`.rollback/`、`.git/`
- 自定义插件目录：`plugins/custom/`、`user-data/plugins/`

> 建议：自写插件优先放在 `plugins/custom/` 或 `user-data/plugins/` 下；避免直接修改内置核心文件，以降低后续升级合并成本。

## 3. 按需跳过组件：`user-data/update-policy.json`

如果移除了 QQ 链路、或 Fork 维护了自己的 `qq-bridge/` / 某个内置插件，可在受保护目录 `user-data/` 下创建 `update-policy.json`：

```json
{
  "skipComponents": [
    "qq-bridge",
    "plugins/bridge",
    "plugins/snowluma"
  ],
  "preservePaths": [
    "plugins/my-custom-adapter",
    "qq-bridge/src/custom-router.mjs"
  ]
}
```

### 字段说明

- `skipComponents`：整块跳过的可选组件相对路径前缀。命中后，更新包中的对应文件**不会写入目标目录**；若 `qq-bridge` 或 `qq-bridge/config.json` 在跳过范围内，配置补缺迁移也会同步跳过。
- `preservePaths`：希望保留本地修改、暂不跟随上游覆盖的具体文件或目录相对路径前缀。

### 安全校验规则

- 仅允许仓库内**相对 POSIX 路径**（使用 `/` 分隔，可带末尾 `/`）。
- 禁止绝对路径、盘符/冒号（`:`）、反斜杠（`\`）、空字符、`.` 或 `..` 路径穿越段。
- `user-data/update-policy.json` 若 JSON 损坏或包含非法路径，更新器会在**任何写入前中止**并返回错误（fail-closed），避免静默覆盖受保护组件。

## 4. 预览与执行流程

> **从 `v0.2.2` 首次升级提示**：`v0.2.2` 自带的旧更新器尚未实现 `loadUpdatePolicy`。如果你已配置 `user-data/update-policy.json`，请先解压新版更新包到临时目录，再**运行新版目录里的 `scripts/updater.mjs`** 并把 `--target` 指向旧安装目录，确保跳过策略在首次升级即生效。

```powershell
# 1. 预览本次更新（检查 created / replaced / skippedProtected / skippedPolicy / migrateConfig）
node .\scripts\updater.mjs upgrade --repo TonyVictor88/TARS-CONNECT-OSS --target . --dry-run

# 2. 确认无误后正式应用（自动备份至 .rollback/txn-*/，失败自动回滚）
node .\scripts\updater.mjs upgrade --repo TonyVictor88/TARS-CONNECT-OSS --target .
```

## 5. 文档存储与许可说明

- `qq-bridge/src/core/document-store.mjs` 为本项目基于纯 Node.js 内置模块**净室重写的 MIT 实现**（按会话与 key 隔离、SHA-256 `revision` 乐观并发校验、临时文件原子替换、拒绝符号链接与路径穿越）。
- `qq-bridge/src/whalelife-adapter.mjs` 中仍保留源自 `whalelife-plugin-autonomy` 的意图 CRUD 与参数校验适配逻辑；对应归属说明与 `AGPL-3.0-only` 提示已按实保留，若需彻底剥离上游许可约束，可按自有业务需求单独替换或禁用该适配层。
