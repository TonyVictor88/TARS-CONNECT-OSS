<div align="center">

<img src="./docs/images/banner-dark.svg" alt="TARS-CONNECT-OSS — Local-First AI Companion & Dynamic Plugin Console" width="100%" />

<p align="center">
  <strong>简体中文</strong> · <a href="./README_EN.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/TonyVictor88/TARS-CONNECT-OSS/actions/workflows/oss-ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/TonyVictor88/TARS-CONNECT-OSS/oss-ci.yml?style=flat-square&label=OSS%20CI" alt="OSS CI" /></a>
  <a href="https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/latest"><img src="https://img.shields.io/github/v/release/TonyVictor88/TARS-CONNECT-OSS?style=flat-square&color=6CBBD8&label=Release" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/Node.js-24%2B%20Zero--Build-3DDC97?style=flat-square" alt="Node 24 Zero-Build" />
  <img src="https://img.shields.io/badge/Tests-567%20Passing-3DDC97?style=flat-square" alt="567 Tests Passing" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-6CBBD8?style=flat-square" alt="License MIT" /></a>
  <a href="#欢迎交流与反馈"><img src="https://img.shields.io/badge/QQ%20%E4%BA%A4%E6%B5%81%E7%BE%A4-1141377556-12B7F5?style=flat-square" alt="QQ Group" /></a>
</p>

<p align="center">
  <strong>把你自己的 AI 伙伴安全地接进桌面与聊天频道：换模型不失忆、陪看屏幕有 600ms 急停、所有能力皆为动态插件。</strong><br/>
  裸跑仅需 <code>Node.js 24+</code>，零 <code>npm install</code>、零构建步骤、零云端锁死。
</p>

<p align="center">
  <a href="https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/latest"><strong>下载最新版发行包</strong></a> ·
  <a href="#60-秒跑起来3-选-1">60 秒跑起来</a> ·
  <a href="#实机界面一览">界面画廊</a> ·
  <a href="#10-行写一个全动态插件">插件开发</a> ·
  <a href="./AGENT-SETUP.md">让 AI 助手帮你装</a> ·
  <a href="https://github.com/TonyVictor88/TARS-CONNECT-OSS/discussions">Discussions</a>
</p>

<img src="./docs/images/overview-cockpit.png" alt="TARS-CONNECT Overview Cockpit — Dynamic Topology & A2 Blade Rack" width="96%" />

</div>

---

## 为什么试试 TARS-CONNECT？

| 痛点 | TARS-CONNECT 怎么做 |
| :--- | :--- |
| **换一个模型就像换了一个人** | **`.tars-save` 四层存档总线 + 人设与大脑物理分离**：人格、记忆、关系、黑话按槽位独立落盘，随时切本地/云端模型都不失忆，支持 SHA-256 校验与 S/L 快照回滚。 |
| **不敢给 AI 放开电脑权限** | **默认全关的统一动作闸 + 600ms 急停**：桌面键鼠、屏幕陪看、语音、外部文件全部默认关闭，需手动授权；内建四态熔断、隐私域硬过滤与记忆检疫审批。 |
| **装个本地项目配半天 Python / Docker** | **纯 Node.js 24 零构建裸跑**：无需 `npm install`、无需打包编译，克隆后 2 行命令直接启动 OLED 控制台；所有升级走校验 ZIP + 自动备份回滚。 |
| **加新软件/通道得改核心代码** | **全动态插件总线**：通道、大脑、执行器全部以插件形态挂载，声明端口和角色后，总览拓扑、刀片机架、服务探测、侧栏告警与控制台日志全部自动长出来。 |

### 开箱兼容的模型与生态

- **本地模型**：Ollama · llama.cpp · LM Studio · vLLM · 任意 OpenAI 兼容本地端点（专为长上下文 KV 缓存优化：静态 System Prompt + `user` 尾段增量注入）
- **云端 & 外部 CLI 大脑**：DeepSeek · Gemini · OpenAI 兼容 API · Gemini CLI · Codex CLI · Claude CLI（通过统一 `BrainRegistry` 插拔）
- **角色与通道**：SillyTavern 角色卡导入（见 [角色卡转换指南](./docs/persona-conversion-guide.md)） · Web 直聊（开箱即用） · 可选 QQ / OneBot 桥接 · 可选语音 TTS / 屏幕陪看

---

## 60 秒跑起来（3 选 1）

> 前置条件：仅需 **[Node.js >= 24](https://nodejs.org/)**。无 QQ 需求选 `core`，需要 QQ 桥接与全套扩展选 `full`。

### 方式 1：最省心 — 让你的 AI 编程助手全自动部署

打开 **[AGENT-SETUP.md](./AGENT-SETUP.md)**，把里面的提示词直接发给你的 **Cursor / Claude Code / Codex / Antigravity / Gemini CLI**，它会帮你检查环境、初始化配置、导入角色卡并跑完体检报告。

### 方式 2：下载正式发行包，双击即用

1. 前往 **[GitHub Releases 最新版](https://github.com/TonyVictor88/TARS-CONNECT-OSS/releases/latest)** 下载：
   - **`tars-connect-oss-core-v*.zip`**（纯 Web 对话 / 实体 / 记忆 / 安全治理，零 QQ 依赖）
   - **`tars-connect-oss-v*.zip`**（完整版，含可选 QQ 桥源码与全套插件）
2. 解压后双击 **`start.bat`**（自动打开 `http://127.0.0.1:3210`）。
3. 跟着首次启动的 **4 步引导向导** 填入你的本地/云端 OpenAI 兼容端点，直接开聊。

### 方式 3：开发者源码直跑（零 `npm install`）

```powershell
git clone https://github.com/TonyVictor88/TARS-CONNECT-OSS.git
cd TARS-CONNECT-OSS
powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1
node .\server\index.ts
```

浏览器打开 **`http://127.0.0.1:3210`** 即可进入控制台（停止服务运行 `stop.bat`）。

---

## 实机界面一览

<div align="center">

| 总览驾驶舱（动态拓扑 + 高密度 A2 刀片机架） | 插件市场（风险分层 + 受控 ZIP 升级） |
| :---: | :---: |
| <img src="./docs/images/overview-cockpit.png" alt="Overview Cockpit" width="100%" /> | <img src="./docs/images/marketplace.png" alt="Plugin Marketplace" width="100%" /> |
| **实体包与四层认知解耦（人设/大脑分离 + 漂移闸）** | **统一安全与动作闸（四态熔断 + 权限发现）** |
| <img src="./docs/images/entity-pack.png" alt="Entity Pack" width="100%" /> | <img src="./docs/images/gate-safety.png" alt="Safety Gate" width="100%" /> |

</div>

---

## 10 行写一个全动态插件

TARS-CONNECT 的核心不是写死的单体应用，而是**插件驱动的动态控制台**。把你的扩展放进 `plugins/<your-id>/` 并提供一份声明式 `manifest.json`：

```json
{
  "contract": "v1",
  "id": "my-tool",
  "name": "我的扩展",
  "version": "0.1.0",
  "kind": "local",
  "stage": "now",
  "navCategory": "adapters",
  "topologyRole": "actuator",
  "chrome": { "nativeServiceBar": false },
  "permissions": ["api:register:get", "ui:render"],
  "routes": [{ "method": "GET", "path": "/api/my-tool/status", "readOnly": true }]
}
```

只要挂载启用，系统会**零核心改动**自动完成 6 件事：
1. **服务探测（`/api/status`）** 自动纳入其声明端口；
2. **信息中枢（`/api/hub/status`）** 按 `topologyRole` 归位；
3. **总览拓扑图** 自动为其分配节点、坐标与扇出连线；
4. **服务控制 A2 刀片机架** 自动生成状态舱、延迟尺与分段启停钮；
5. **侧栏导航** 按 `navCategory` 归类并在离线时自动亮起告警点；
6. **控制台日志** 自动读取 `manifest.json` 的中文名生成筛选标签。

完整骨架见 `plugins/_template/` 与 [docs/templates-and-contracts.md](./docs/templates-and-contracts.md)，插拔大脑见 [docs/brain-plugin-contract.md](./docs/brain-plugin-contract.md)。

---

## 架构一览

```mermaid
flowchart LR
    U["用户 · Web 直聊 / QQ / 自定义通道插件"] --> HUB["Entity-First 信息中枢 (server/core/)"]
    HUB --> SAV[".tars-save 四层存档 & 槽位知识库"]
    HUB --> GATE["安全与动作闸 · 600ms 急停 · 记忆检疫"]
    HUB --> BR["BrainRegistry 可插拔大脑路由"]
    BR --> L1["本地引擎 (Ollama / llama.cpp / LMC)"]
    BR --> L2["云端 API (OpenAI 兼容 / DeepSeek / Gemini)"]
    BR --> L3["外部 CLI / 独立 SuperAgent 主脑"]
    GATE --> ACT["动态执行器插件 (TTS / 屏幕陪看 / 桌面控制 / 自定义)"]
```

---

## 进阶参考（按需展开）

<details>
<summary><strong>横向定位对比（对比 OpenClaw / AstrBot / MaiBot / Project AIRI）</strong></summary>

| 维度 | **TARS-CONNECT-OSS** | **OpenClaw** | **AstrBot** | **MaiBot** | **Project AIRI** |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 本地优先、强安全治理的单一自我具身陪伴与插件控制台 | 全能个人执行 Agent | 多 IM 通用 Agent 框架 | QQ 拟人数字生命 | 开源 AI VTuber |
| **安全与防呆** | 四道写门 + 隐私域硬隔离 + 记忆检疫/S&L 回滚 + 600ms 急停 | 通用权限 | 通用权限 | 群聊拟人为主 | 表现力为主 |
| **长上下文 KV 缓存** | 静态 System Prompt + `user` 尾段增量注入，保长上下文命中 | 云端多轮为主 | 插件易改前缀 | QQ 语境为主 | 轻量对话为主 |
| **换脑不失忆** | `.tars-save` 四层存档总线 + `BrainRegistry` + 人设大脑物理分离 | 扁平文件 | 插件依赖 | 内置记忆库 | 实验底座 |
| **运行依赖** | **裸跑仅需 Node 24**，零构建、零 `innerHTML` | TS + 多端网关 | Python 3.12+ | Python + Dashboard | Vue / WebGPU |

</details>

<details>
<summary><strong>默认安全闸配置（Safe-by-Default）与回滚说明</strong></summary>

所有高危执行动作在开箱模板中默认关闭，仅在用户显式启用后放行：
- `actionGate.allowDesktop = false`（桌面键鼠操控默认关闭）
- `actionGate.allowPhone = false`（手机外设执行默认关闭）
- `actionGate.allowVoice = false`（主动语音发送默认关闭）
- `actionGate.allowExternalFile = false`（外部文件写入默认关闭）

</details>

<details>
<summary><strong>发行包升级、SHA-256 校验与一键回滚命令</strong></summary>

升级器严格保护以下用户数据路径不被覆盖或删除：`user-data/`、`qq-bridge/config.json`、`qq-bridge/state/`、`plugins/custom/`、`archives/`、`persona/`、`runtime/`、`.env`、`logs/`、`dsh/`、`SnowLuma/`、`tools/`。

```powershell
# 检查最新版本
node .\scripts\updater.mjs check --repo TonyVictor88/TARS-CONNECT-OSS --target .

# 预览变更（不改磁盘）
node .\scripts\updater.mjs upgrade --repo TonyVictor88/TARS-CONNECT-OSS --target . --dry-run

# 校验大小与 SHA-256 -> 自动备份到 .rollback/ -> 应用更新
node .\scripts\updater.mjs upgrade --repo TonyVictor88/TARS-CONNECT-OSS --target .

# 按备份目录回滚
node .\scripts\updater.mjs rollback --backup .\.rollback\<备份目录名> --target .
```

更多跳过组件与更新策略见 [docs/extension-and-update-policy.md](./docs/extension-and-update-policy.md)。

</details>

<details>
<summary><strong>体检工具、独立裁判 Eval 与全部文档索引</strong></summary>

- **离线/在线体检**：`node .\scripts\doctor.mjs --offline --json` / `--live --json`
- **10 用例独立裁判 Eval**：`node .\scripts\run-chat-eval.mjs`（强制拦截等价端点自评）
- **核心文档**：
  - [AGENT-SETUP.md](./AGENT-SETUP.md) — AI 编程助手全自动部署提示词
  - [CHANGELOG.md](./CHANGELOG.md) — 完整版本变更日志
  - [CONTRIBUTING.md](./CONTRIBUTING.md) — 贡献指南与插件开发规范
  - [docs/ui-style-guide.md](./docs/ui-style-guide.md) — 暗黑 OLED 仪器美术与交互规范
  - [docs/brain-plugin-contract.md](./docs/brain-plugin-contract.md) — 可插拔大脑注册表契约
  - [docs/entity-bridge-contract.md](./docs/entity-bridge-contract.md) — Entity-First 通用软件桥契约
  - [docs/persona-conversion-guide.md](./docs/persona-conversion-guide.md) — SillyTavern / 通用角色卡导入指南
  - [docs/runtime-requirements.md](./docs/runtime-requirements.md) — 运行资源与可选组件清单
  - [docs/roadmap.md](./docs/roadmap.md) — 演进路线图

</details>

---

## 欢迎交流与反馈

- **GitHub Discussions**：[项目讨论区](https://github.com/TonyVictor88/TARS-CONNECT-OSS/discussions)（角色卡分享、自研插件 Showcase、架构讨论与问答）
- **技术交流 QQ 群**：**`1141377556`**（部署答疑、本地模型调优与体验反馈）
- **参与贡献**：查看 [CONTRIBUTING.md](./CONTRIBUTING.md)，欢迎通过 [Issues](https://github.com/TonyVictor88/TARS-CONNECT-OSS/issues) 提 Bug 或提交你的自定义插件 PR！

如果这个项目对你有启发，欢迎点一颗 **Star** ⭐ 支持我们继续演进！
