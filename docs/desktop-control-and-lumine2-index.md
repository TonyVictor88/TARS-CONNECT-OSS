# 电脑操控能力总索引（防丢失）

> 用途：以后无论是查「本机通用模型怎么操作电脑」还是「之前自动玩游戏的 Lumine 2 放哪了」，直接看这一份索引。

## 1. 当前启用：本机通用模型桌面操控（`desktop_control`）

- **适用模型**：现有 `LMC CHAT` / `gemma-4` / Vivian 主脑（无需额外加载专用权重）
- **核心模块**：`<TARS_ROOT>\qq-bridge\src\desktop-control.mjs`
- **帧变化去重**：复用 `<TARS_ROOT>\qq-bridge\src\frame-diff-guard.mjs`（默认滑窗 12 帧 / 上限 36 帧，静止帧自动去重）
- **动作闸**：`<TARS_ROOT>\qq-bridge\src\action-gate.js`（新增 `allowDesktop`，默认放行，显式 `false` 关闭）
- **HTTP 接口**：
  - `GET http://127.0.0.1:3100/api/desktop/status`（查屏幕分辨率 / 光标 / 活动窗口 / 滑窗状态）
  - `POST http://127.0.0.1:3100/api/desktop/control`（支持 `status | screenshot | move | click | drag | scroll | type | key | focus_window | wait | batch`）
- **MCP 工具入口**：`desktop_control`（已注册进 `qq-bridge/src/mcp-snowluma-safe.js` 的 `TOOL_CATALOG` 与 `TOOL_SUMMARY`，并通过 `WAKE_TOOL_GUIDE_LITE_V2` 唤醒提示直接露出）
- **典型调用示例**：
  - `qq_tool_call(name="desktop_control", args={action:"status"})`
  - `qq_tool_call(name="desktop_control", args={action:"screenshot"})`
  - `qq_tool_call(name="desktop_control", args={action:"batch", steps:[{action:"click", x:500, y:500}, {action:"type", text:"你好", pressEnter:true}]})`
- **速率与安全边界**：
  - 单步模型往返约 `0.3~0.5 次/秒`，`batch` 可在单次 PowerShell 调用内合并最多 `8` 步。
  - 默认拦截群聊调用（仅控制台/主人私聊可用），默认拦截 `ctrl+alt+del` / `win+l` / `ctrl+shift+escape`。
  - 单测：`<TARS_ROOT>\server\test-desktop-control.mjs`（`DC-1` ~ `DC-6`）。

## 2. 留置备用：Lumine 2 专用游戏 AI 小脑 Sidecar（未启用）

- **本地仓库**：`<LUMINE2_ROOT>`
- **本地权重（BF16 19.33 GB，未删除）**：`<LUMINE2_ROOT>\weights\Lumine2`
- **接入代码（已完成定界）**：
  - `<TARS_ROOT>\server\data\local\gpu-compute-arbiter.ts`
  - `<TARS_ROOT>\server\data\local\lumine-trace-aggregator.ts`
- **RhineLibrary 架构文档**：
  - `<AI_WORKSPACE>
- **频率参考**：
  - 原版 RTX 5090 D v2：`5 Hz` 视觉 + `30 Hz` 键鼠切片（200 ms/步）。
  - 双 RTX 3080 20GB（`sm_86`）定界预算：需量化为 `Q4_K_M`（~7.8 GB）或 `W4A16/AWQ`（~8.4 GB）放 GPU 1；System 1 约 `2.5~4.3 Hz`，System 2 约 `0.8~1.6 Hz`。
