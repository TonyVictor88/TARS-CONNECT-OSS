# 电脑操控能力总索引（防丢失）

> 用途：以后无论是查「本机通用模型怎么操作电脑」还是「之前自动玩游戏的 Lumine 2 放哪了」，直接看这一份索引。

## 1. 本机通用模型桌面操控（`desktop_control`）

- **适用模型**：现有 `LMC CHAT` / `gemma-4` / Vivian 主脑（无需额外加载专用权重）
- **核心模块**：`<TARS_ROOT>\qq-bridge\src\desktop-control.mjs`
- **帧变化去重**：复用 `<TARS_ROOT>\qq-bridge\src\frame-diff-guard.mjs`（默认滑窗 12 帧 / 上限 36 帧，静止帧自动去重）
- 新模板启用 `socialV2.actionGate.enabled`，关闭 `allowDesktop`。总闸启用时，桌面写入需要显式布尔 `true` 且未被全锁拦截。旧配置缺总闸或总闸被关闭时仍可能旁路，先用离线体检和控制台回读确认。
- **HTTP 接口**：
  - `GET http://127.0.0.1:3100/api/desktop/status`（查屏幕分辨率 / 光标 / 活动窗口 / 滑窗状态）
  - `POST http://127.0.0.1:3100/api/desktop/control`（支持 `status | screenshot | move | click | drag | scroll | type | key | focus_window | wait | batch`）
- **MCP 工具入口**：`desktop_control`（已注册进 `qq-bridge/src/mcp-snowluma-safe.js` 的 `TOOL_CATALOG` 与 `TOOL_SUMMARY`，并通过 `WAKE_TOOL_GUIDE_LITE_V2` 唤醒提示直接露出）
- **典型调用示例**：
  - `qq_tool_call(name="desktop_control", args={action:"status"})`
  - `qq_tool_call(name="desktop_control", args={action:"screenshot"})`
  - `qq_tool_call(name="desktop_control", args={action:"batch", steps:[{action:"click", x:500, y:500}, {action:"type", text:"你好", pressEnter:true}]})`
- **速率与安全边界**：
  - 默认最小动作间隔 80 ms，单批最多 8 步。桥按顺序执行并在每步前检查取消。已经放行的单步可能完成。
  - 模板中 `socialV2.desktop.allowGroupCaller=false`。桥按当前会话信息拦截群聊写请求，现有私聊标识不足以证明发起者是主人。状态和截图走单独路径。多用户环境先核实可信身份、画面来源及权限，不要自动开放桌面控制。
  - 默认拦截 `ctrl+alt+del`、`win+l`、`ctrl+shift+escape`。快捷急停和界面按钮都会请求关闭桌面闸和停止陪玩。分别核对两项回执，离线或未确认时请现场复核。
  - 离线验证可运行 `node --test tests/test-desktop-queue.mjs tests/test-desktop-stop.mjs`。测试使用模拟执行器。
  - 单测：`<TARS_ROOT>\server\test-desktop-control.mjs`（`DC-1` ~ `DC-6`）。

## 2. 留置备用：Lumine 2 专用游戏 AI 小脑 Sidecar（未启用）

- `<LUMINE2_ROOT>` 表示另行提供的宿主目录。模型权重和本机环境由使用者确认来源后配置，公开包未附带这些权重。
- **接入代码（已完成定界）**：
  - `<TARS_ROOT>\server\data\local\gpu-compute-arbiter.ts`
  - `<TARS_ROOT>\server\data\local\lumine-trace-aggregator.ts`
- 以下为原环境的频率参考，未在当前公开包上复测。
  - 原版 RTX 5090 D v2：`5 Hz` 视觉 + `30 Hz` 键鼠切片（200 ms/步）。
  - 双 RTX 3080 20GB（`sm_86`）定界预算：需量化为 `Q4_K_M`（~7.8 GB）或 `W4A16/AWQ`（~8.4 GB）放 GPU 1；System 1 约 `2.5~4.3 Hz`，System 2 约 `0.8~1.6 Hz`。
