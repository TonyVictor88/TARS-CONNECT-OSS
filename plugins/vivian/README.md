# vivian · VIVIAN 智能体运行面插件（3220）

把跑在 `http://127.0.0.1:3220/` 的 VIVIAN DeepSeek Harness 网页版接进 TARS 面板。

## 能力声明（可托管的智能体运行面）

本插件声明的是一套与具体产品解耦的「可托管运行面」能力，共五项：

| 能力 | 落点 |
|---|---|
| `start` | `POST /api/vivian/start` |
| `stop` | `POST /api/vivian/stop` |
| `restart` | `POST /api/vivian/restart` |
| `health` | `GET /api/vivian/status`（探活 + 响应头快照） |
| `surface` | `GET /api/vivian/surface`（现读票据 + iframe 地址）；`ui.js` 内嵌或明确降级卡 |

换成别的宿主实现时（换端口、换免 token 方案、甚至换 computer-use 类宿主），TARS 侧只需替换本插件、不动本体。

## 职责边界：托管能力 ≠ 业务能力

- **本插件只做托管**：让这个进程活着（探活 / 启停 / 重启）、把画面端进面板。
- **不解释她的会话内容，不代理她的工具调用**；她的 QQ 收发、语音、note/task/alarm 等业务能力，在她 DSH 侧的 MCP 那条腿上独立存在，不经过 TARS。
- 三层边界：业务逻辑不进 `server/**`；跨插件私有状态不读不写；本插件只管 3220 这一份实例。
- 不连带启动其它服务（如 SnowLuma 这类不常驻的依赖）；其它服务交给服务控制页。

## 文件清单

| 文件 | 作用 |
|---|---|
| `manifest.json` | 插件声明：id/路由/actions/权限/页面元信息 |
| `index.ts` | 管理面：探活、启动、停止、重启、归属校验、嵌入头判定 |
| `ui.js` | 呈现面：状态条、动作区、iframe 或明确降级卡 |
| `VIVIAN.example.json` | 配置 schema 样例；真配置在仓库 `vivian/VIVIAN.json` |
| `README.md` | 本文件 |

## 路由表（全部 `/api/vivian/*`）

| 方法 | 路径 | 只读 | 说明 |
|---|---|---|---|
| GET | `/api/vivian/status` | 是 | 探活端口；回 `running / authGated / httpStatus / pid / latencyMs / lastError / target / embed / surface / manifestConfigured / configError / capabilities` |
| GET | `/api/vivian/surface` | 是 | 每次请求现读票据并回 `{ url, baseUrl, tokenSource, authGated, httpStatus, running, embed, reason }`；`url` 可带 token query（iframe src 用），不单独回吐票据字段 |
| POST | `/api/vivian/start` | 否 | 按 `VIVIAN.json` 的 `startCmd` 拉起；已起则幂等回 `already` |
| POST | `/api/vivian/stop` | 否 | 三重归属校验通过后停掉这一份；外来进程拒绝动刀 |
| POST | `/api/vivian/restart` | 否 | 停 → 等端口释放 → 起 → 探活；再起失败安全停在「已停止」 |

保留前缀（`/api/plugins`、`/api/health`、`/api/status`、`/api/overview`、`/api/features`、`/plugins/`）一律未占用。

## 配置：`vivian/VIVIAN.json`（唯一真相，仓库相对定位）

从 `plugins/vivian/` 到配置是 `../../vivian/VIVIAN.json`；**代码内不写死仓库绝对盘符**，换机器 / 换项目位置只改 json、不改代码。

```json
{
  "service": { "port": 3220, "bind": "127.0.0.1", "healthPath": "/",
               "startCmd": ["bin", "start.bat"], "pidFileRel": "logs/service.pid" },
  "capabilities": ["start", "stop", "restart", "health", "surface"],
  "surface": { "mode": "iframe", "url": "http://127.0.0.1:3220/" }
}
```

| 字段 | 含义 |
|---|---|
| `service.port` | 探活端口（正整数，必填） |
| `service.bind` | 绑定地址，缺省 `127.0.0.1` |
| `service.healthPath` | 探活路径，缺省 `/` |
| `service.startCmd` | 相对 `vivian/` 的启动命令段（必填，非空字符串数组） |
| `service.stopCmd` | 相对 `vivian/` 的停止命令段；缺省约定 `bin/stop.bat` |
| `service.pidFileRel` | 她的 pid 文件相对路径（归属校验记录 pid 来源之一） |
| `capabilities` | 必须含 `start/stop/restart/health/surface`，缺项判 invalid |
| `surface.mode / url` | 呈现方式与面板内目标地址 |

**缺失 / 无效口径**：文件不存在 → `manifest_missing`；JSON 解析失败或字段缺失/类型错 → `manifest_invalid`；插件不猜默认值、不静默降级。`pidFileRel` 做路径逃逸校验，解析结果必须仍在 `vivian/` 内。`runtime / channels / data / archive` 段本插件不依赖，忽略。

## 停止归属：三重校验（防误杀）

停止前对目标端口上每个存活 PID 逐条判定，**任一不通过整体拒绝，不先杀后查**：

1. **端口**：仅取监听 3220 的 PID（netstat 解析），不按映像名 / 名字模糊匹配；
2. **仓库隔离运行时**：命令行命中仓库内 `dsh\resources\runtime\cli` 路径片段（不是桌面版安装目录）；
3. **profile + 端口标记**：命令行同时命中 `--profile vivian` 与 `--port 3220`；本插件 / pidFile 记录的 PID 直接判 `managed`。

判定结果：`managed` / `matched` 可停；`foreign`（对不上）或 `unresolved`（命令行读不到）拒绝，回 `foreign_owner` / `owner_unresolved`。

**桌面版（`DeepSeek Harness.exe`，19387）为何不会被命中**：它不在 3220 监听列表；命令行不含仓库 dsh 运行时路径，也不带 `--profile vivian --port 3220`；工作目录在 `J:\AI works\AGENTS\DSH DESK\`。三条腿都会把它排除。

> 已知限制：跨进程读取 CWD 在 Windows 上无公开接口（Win32_Process 不暴露工作目录），归属以命令行内嵌标记为准。

停止优先走她自己的 `stopCmd` 脚本（缺省 `bin/stop.bat`，脚本内部另有一轮端口 + profile + dsh 标记 + 用户目录引用校验）；脚本未收干净且 PID 仍判归属，才由 `killTree` 带命令行护栏关键字兜底，串号 / pid 复用跳过不动刀。

## 重启闭环与失败回滚

- 先 `stop`；旧进程没停干净或端口未释放（`port_busy`），**绝不再次拉起**（防自锁撞端口）。
- 端口释放后等待 300ms 再 `start`。
- 停止成功、再起失败：服务安全停在「已停止」态，回执带 `start_timeout` / `manifest_missing` 与原因，不停在半死状态。
- 启动成功后记录 pid 以端口监听者为准（spawn 出来的 `cmd.exe` 只是包装进程），包装 pid 另存 `wrapperPid`。

## 探活口径：401 鉴权门

3220 根路径被鉴权门拦住（dsh web 页面需带启动时签发的 token 查询参数）。探活把 `401 / 403` 单独标 `authGated=true`、`running=true`（端口在听即在线），与连接拒绝 / 超时 / 非 2xx 区分开；前端徽标显示「鉴权门 401」，不误报 down。

**token 口径**：token 只在当次请求的局部变量里流转，不落盘、不进插件日志明文、不进面板可见文本；本插件不硬编码任何 token。iframe src 可带 `?token=...`（query 不是可见文本）；「新标签页打开」出口用不带票据的 `baseUrl`。

## web 票据落点调研（2026-11-17 实测）

**结论**：DSH web 的 launch token 是进程内随机字节（`randomBytes` 存内存 Map），**不落盘、不写环境变量、无本地元数据端点回吐**；唯一持久化副本是 `start.bat` 重定向到 `vivian/logs/vivian-web-<时间戳>.log` 的 `dsh web: http://127.0.0.1:3220/?token=...` 行。

- **四种形式核对**：`printed`（stdout 打印）与 `opened`（开浏览器）都只在内存票据上拼 URL；`runtime-context` 快照规则不存 web URL；`DSH_WEB_URL` 环境变量解析出的是**不带票据的根地址**（`appRootUrl()`）。
- **源码核对**（app.asar 内 `dsh-desktop-host`）：`BrowserAuth.launchToken = processLaunchToken(owner)`，`processLaunchToken` 命中内存 Map 否则 `randomBytes(SECRET_BYTES)`；`authenticatedUrl(baseUrl)` 仅把票据塞进 query；根交换 `/` 或 `/connect` 验票后签 30 天 cookie 并 303 跳干净地址。cookie 签名密钥存在 `$DSH_HOME/.credentials.yaml`（`client-connection/browser-session`），与 launch token 是两回事，不能反推票据。
- **CLI 开关实锤**（`dsh web --help` 原始输出）：无 `--no-auth` / 免鉴权开关；`--public-url` 只用于广告地址、**grants no trust**；`--trusted-host` 只放宽 `/api` browser-trust 围栏的主机/端口，不替代 launch token；另有 `--tls-cert/--tls-key`。
- **本地端点探测**：`/`、`/connect`、`/api`、`/index.html` 无票均 401；`/health`、`/meta`、`/context`、`/runtime-context`、`/favicon.ico` 404；没有免鉴权回吐票据/URL 的元数据端点。

**插件解析口径**（`resolveSurface`，每次请求现读、不缓存）：

1. 列 `vivian/logs/vivian-web-*.log`，按文件名时间戳倒序；
2. 跳过含 `[exit]` 行的已退出实例（旧票据不采用）；
3. 解析 `dsh web: <url>`，校验主机为配置 bind/localhost、端口为配置端口、票据长度 ≥20；
4. 命中则把票据拼到配置根地址上回 `url`，`tokenSource="stdout-log"`；否则 `tokenSource="none"` 并带 `reason`，前端走明确降级卡，不静默挂鉴权门。

**若未来要彻底免票据**（替代方案，均未在本插件内实施）：本地反向代理在根交换时注入票据 / 把 3220 挂到受信前缀后用 `--public-url` + `--trusted-host`；DSH 侧是否提供配置化免鉴权需以后续版本 help 为准，当前版本无此开关。

## 呈现面：iframe 判定口径

探活时抓取 `X-Frame-Options` 与 `Content-Security-Policy`，后端判好 `embed.allowed` 再给前端：

- `X-Frame-Options: DENY / SAMEORIGIN` ⇒ 不可嵌（3210 → 3220 跨源）；
- CSP `frame-ancestors` 显式列出且不含 `http://127.0.0.1:3210` / `'self'` / `*` ⇒ 不可嵌；
- 其余 ⇒ 可嵌。

不可嵌时前端走降级卡：写明哪条头挡住（附原始头值）+「新标签页打开」出口；**不静默降级**，判定依据随状态回包留给面板与报告。

> 2026-11-17 实测 401 响应头：无 `x-frame-options`、无 `content-security-policy`，嵌入策略层面不拦截；已鉴权页面是否另发限制头，待服务稳定后复测。

## services[] 与告警点

- 服务控制聚合里有一条 `{ id:'vivian', state, detail, latencyMs }`（端口 3220，属主插件 `vivian`）。仓库侧没有「插件向 services[] 贡献状态」的注册钩子（`runtime.ts` 0 命中），该行是在核心聚合声明表里以最小改动追加的一条，不改聚合结构。
- 告警分组在 `_shared/alert-group.js` 单独挂 `vivian` 组与侧栏映射；她是核心链路，哑掉独立可见，不进「其它服务」兜底组。
- 看守（watchdog）只遍历 `SERVICE_SPECS` 内的 bridge/snowluma/monitor，不接管 vivian；她的生命周期只由本插件编排；批量 start-all/stop-all 也不纳入 vivian。

## 验收口径

- 离线：`node tools\verify\plugin-check.mjs --id vivian`，0 FAIL、退出码 0。
- 在线：`GET /api/plugins` 出现 `vivian` 且 `status:"ok"`、`pageMeta` 非空、`enabled:true`；侧栏出现该页；`GET /plugins/vivian/ui.js` 200 且字节数等于磁盘；`GET /api/vivian/status` 200；`GET /api/vivian/surface` 200 且 `tokenSource=stdout-log`；起停闭环拉回成功；桌面版 PID 操作前后一致；QQ 桥 3100 前后仍 `up`。
- 呈现：iframe 实际渲染出已鉴权的 DSH 界面（不再是 "dsh web authentication required" 鉴权门文字）；截图存 `runtime/vivian/iframe-after-token.png`。

## 未执行项（如实记录）

- **真断桥验证（停 3100 QQ 桥）未执行**：3100 是用户正在用的生产服务，停桥会打断在线聊天。替代间接证据：3220 启动过程中 `netstat` 不出现对 3100 的连接；MCP 是调用时才连（工具报错而非进程崩）。需要真断桥结论时，另找窗口手动停 3100 复测。
- 核心聚合声明 / 共享映射改动属 `server/**` 启动期模块，插件级 `reload` 不重挂；需走正规 `/api/system/restart` 重启一次面板后，`/api/system/services` 的 vivian 行与告警分组才生效。
