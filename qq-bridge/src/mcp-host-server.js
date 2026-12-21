// SnowLuma 网关状态 + 本机 TARS 服务控制 MCP server（stdio）。
// 由 DSH 的 MCP 客户端 spawn（cordis.patch.yml 里 mcp-snowluma-host 行）。
//
// 工具：
//   snowluma_status   —— 检查网关是否在线（只读：HTTP get_login_info）与账号信息
//   tts_service       —— 查看 / 启停 / 重启本机 Breeze TTS 2（9881），经 TARS-CONNECT 执行
//
// ── 为什么这里**没有**启停 SnowLuma 的工具（2026-09-20 移除，不要加回来）────────────
//
// 曾经有 `start_snowluma` / `stop_snowluma`（`spawn launcher.bat` / `taskkill`），默认关闭、
// 需要 `snowluma.allowProcessControl: true` 才注册。它们被移除，理由不是"危险"，而是**许可**：
//
//   SnowLuma EULA §5.4（中文为准）：「除事先取得著作权人的书面授权外，您仅可为 LICENSE 允许的
//   非商业用途，以专有组件随本软件提供的形式运行该组件；不得复制、修改、单独再分发或再许可该组件。
//   **将其并入第三方安装包或 Docker 镜像、通过自动化脚本部署**，或者将其用于任何商业用途，
//   均须事先取得书面授权。」
//
// 原生组件是**专有组件**；由本程序**程序化启动/结束**它，落在"通过自动化脚本部署"的射程内。
// 即便是"用户已装好、我们帮忙拉起"，也不值得为这点便利去踩一条需要书面授权的条款。
//
// 设计不变量 L6（见规划集 QSH_PLAN.md §6.0）：**QSH 只探测、不部署**——
// 永不安装、复制、打包或自动部署 SnowLuma 及其原生组件，也不程序化启停其进程。
// 用户在 QQ 侧不可用时得到的应该是**可操作的提示**（"请自行启动 SnowLuma"），而不是被代劳。
//
// ── 为什么 tts_service 是"转交 TARS"而不是自己 spawn（2026-11-18，卡 261118223729-bf7c）──
//
// TTS 的启停规则（一次性写令牌、动作闸 actionGate、面板可见）都长在 TARS-CONNECT 里。
// MCP 这侧只做**客户端**：拿一次性 token 再调 /api/tts/<action>，不自己 spawn/kill，
// 免得两处各有一套生命周期判断而互相打架。目标地址**只允许回环**：这个工具的存在意义
// 是管本机引擎，绝不能被配置或环境变量引去对外网发请求。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const DEFAULT_TARS_URL = 'http://127.0.0.1:3210';
const TTS_ACTIONS = ['status', 'start', 'stop', 'restart'];
/** 回环名单：URL.hostname 对 IPv6 会带方括号，两种写法都收。 */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function loadConfig() {
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function getConfig() {
  return loadConfig();
}

function getHostConfig() {
  const c = getConfig();
  const httpUrl = (c.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const homeDir = c.snowluma?.homeDir ?? (c.snowluma?.launcherPath ? path.dirname(c.snowluma.launcherPath) : '');
  return { httpUrl, homeDir, token: c.snowluma?.accessToken ?? '' };
}

async function gatewayInfo() {
  const { httpUrl, token } = getHostConfig();
  try {
    const res = await fetch(`${httpUrl}/get_login_info`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请改为 OneBot HTTP API 地址）' : '';
      return { reachable: false, httpStatus: res.status, ...(hint ? { hint } : {}) };
    }
    const body = await res.json();
    if (body?.status === 'ok' && body?.retcode === 0) {
      return { reachable: true, online: true, user_id: body.data?.user_id, nickname: body.data?.nickname };
    }
    return { reachable: true, online: false, retcode: body?.retcode, wording: body?.wording };
  } catch (error) {
    return { reachable: false, error: String(error?.message ?? error) };
  }
}

// ── TARS-CONNECT 地址 ───────────────────────────────────────────────────────────

/**
 * 解析目标 TARS-CONNECT 地址。
 * 优先级：`TARS_CONNECT_URL` 环境变量 → `config.json` 的 `tarsUrl` → 127.0.0.1:3210。
 * 只接受 `http://` ＋ 回环主机名；其它一律拒绝（返回 `{ok:false, error:'non_loopback_blocked'}`），
 * 调用方直接把它当结果返回，**不会**向外网发任何请求。
 *
 * @returns {{ok: true, baseUrl: string} | {ok: false, error: string, detail: string}}
 */
export function getTarsBaseUrl() {
  const c = getConfig();
  const raw = process.env.TARS_CONNECT_URL || c.tarsUrl || DEFAULT_TARS_URL;
  const candidate = String(raw).trim().replace(/\/+$/, '');
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: 'invalid_tars_url', detail: `TARS-CONNECT 地址不是合法 URL：${candidate}` };
  }
  if (url.protocol !== 'http:') {
    return { ok: false, error: 'non_loopback_blocked', detail: `只允许回环 http:// 地址（收到 ${url.protocol}//）：拒绝请求。` };
  }
  if (!LOOPBACK_HOSTNAMES.has(url.hostname)) {
    return { ok: false, error: 'non_loopback_blocked', detail: `只允许回环地址（127.0.0.1 / localhost / ::1），收到 ${url.hostname}：拒绝请求。` };
  }
  return { ok: true, baseUrl: candidate };
}

// ── 动作闸 ─────────────────────────────────────────────────────────────────────

/**
 * TTS 控权的动作闸检查。语义与 src/action-gate.js 对齐（只有显式 true/false 才算数）：
 *  - `status` 是只读面，**永不经过闸**；
 *  - 写动作要求 `socialV2.actionGate.enabled === true` 才生效；
 *  - `lockAll === true` 压过细分开关，直接拒；
 *  - `allowTtsControl === false` 时单独拒 TTS 控权（缺字段/其它值一律放行）。
 *
 * @param {'status'|'start'|'stop'|'restart'} action
 * @param {unknown} [rawGate] 覆盖用的 `socialV2.actionGate` 原始值（单测用；缺省读 config.json）
 * @returns {{allowed: true} | {allowed: false, ok: false, blocked: true, error: string, detail: string}}
 */
export function checkTtsControlGate(action, rawGate) {
  if (action === 'status') return { allowed: true };
  const raw = rawGate !== undefined ? rawGate : getConfig().socialV2?.actionGate;
  const ag = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (ag.enabled !== true) return { allowed: true };
  if (ag.lockAll === true) {
    return {
      allowed: false,
      ok: false,
      blocked: true,
      error: 'action_gate_locked',
      detail: '动作闸已完全限制（lockAll）：禁止执行 TTS 启停或重启。管理员可在 TARS 面板解除。'
    };
  }
  if (ag.allowTtsControl === false) {
    return {
      allowed: false,
      ok: false,
      blocked: true,
      error: 'tts_control_disabled',
      detail: '动作闸已关闭 TTS 启停控制（allowTtsControl=false）。管理员可在 TARS 面板开启。'
    };
  }
  return { allowed: true };
}

// ── TTS 控制（TARS-CONNECT 客户端）────────────────────────────────────────────

async function readJsonSafe(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function failureFrom(error, action, stage) {
  const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
  return {
    ok: false,
    action,
    error: timedOut ? 'timeout' : 'tars_unreachable',
    detail: timedOut
      ? `请求 TARS-CONNECT 超时（${stage}）。若 TTS 正在冷启动，稍后再查 status。`
      : `无法连接 TARS-CONNECT（${stage}）：${String(error?.message ?? error)}`
  };
}

async function fetchTtsStatus(baseUrl, action, fetchImpl) {
  const first = await fetchImpl(`${baseUrl}/api/tts/status`, { signal: AbortSignal.timeout(8000) });
  // 旧版 TARS 还没有 /api/tts/status：回退 health，至少给出「引擎在不在」。
  if (first.status === 404) {
    const health = await fetchImpl(`${baseUrl}/api/tts/health`, { signal: AbortSignal.timeout(8000) });
    const data = await readJsonSafe(health);
    return {
      ok: health.ok,
      action,
      source: '/api/tts/health',
      httpStatus: health.status,
      ...(health.ok ? {} : { error: 'tars_http_error' }),
      data
    };
  }
  const data = await readJsonSafe(first);
  return {
    ok: first.ok,
    action,
    source: '/api/tts/status',
    httpStatus: first.status,
    ...(first.ok ? {} : { error: 'tars_http_error' }),
    data
  };
}

/**
 * 执行一次 TTS 控制。导出供单测直接调用（默认走全局 fetch 打本机 TARS-CONNECT）。
 *
 * 写动作顺序：动作闸 → `POST /api/tokens`（一次性绑定令牌）→ `POST /api/tts/<action>`
 * （`x-tars-token`）。HTTP 状态与 JSON 一律整理成干净对象返回；网络错误/超时/离线都被捕获，
 * 不抛未捕获异常（MCP 进程不能因为 TARS 没起就崩）。
 *
 * @param {'status'|'start'|'stop'|'restart'} action
 * @param {{baseUrl?: string, fetchImpl?: typeof fetch, actionGate?: unknown}} [opts]
 *   `baseUrl` 缺省走 getTarsBaseUrl()（回环校验仍然生效）；`actionGate` 覆盖闸配置（单测用）。
 */
export async function executeTtsService(action, opts = {}) {
  if (!TTS_ACTIONS.includes(action)) {
    return { ok: false, action, error: 'invalid_action', detail: `action 必须是 ${TTS_ACTIONS.join(' / ')}。` };
  }

  const gate = checkTtsControlGate(action, opts.actionGate);
  if (!gate.allowed) {
    const { allowed, ...blocked } = gate;
    return { ...blocked, action };
  }

  let baseUrl = opts.baseUrl;
  if (!baseUrl) {
    const resolved = getTarsBaseUrl();
    if (!resolved.ok) return { ok: false, action, error: resolved.error, detail: resolved.detail };
    baseUrl = resolved.baseUrl;
  }
  const fetchImpl = opts.fetchImpl ?? fetch;

  let stage = action === 'status' ? 'GET /api/tts/status' : 'POST /api/tokens';
  try {
    if (action === 'status') return await fetchTtsStatus(baseUrl, action, fetchImpl);

    const tokenRes = await fetchImpl(`${baseUrl}/api/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'tts', action: 'tts' }),
      signal: AbortSignal.timeout(8000)
    });
    const tokenBody = await readJsonSafe(tokenRes);
    const token = typeof tokenBody?.token === 'string' ? tokenBody.token : '';
    if (!tokenRes.ok || !token) {
      return {
        ok: false,
        action,
        stage: 'token',
        error: 'token_issue_failed',
        httpStatus: tokenRes.status,
        detail: 'TARS-CONNECT 未发放一次性写令牌（/api/tokens）；TTS 启停未执行。',
        data: tokenBody
      };
    }

    stage = `POST /api/tts/${action}`;
    const timeoutMs = action === 'stop' ? 35_000 : 195_000;
    const res = await fetchImpl(`${baseUrl}/api/tts/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-tars-token': token },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs)
    });
    const data = await readJsonSafe(res);
    return {
      ok: res.ok,
      action,
      httpStatus: res.status,
      ...(tokenBody?.expiresAt ? { tokenExpiresAt: tokenBody.expiresAt } : {}),
      ...(res.ok ? {} : { error: 'tars_http_error' }),
      data
    };
  } catch (error) {
    return failureFrom(error, action, stage);
  }
}

// ── MCP server ────────────────────────────────────────────────────────────────

const server = new McpServer({ name: 'snowluma-host', version: '0.3.0-r1' });

server.tool(
  'snowluma_status',
  '检查 SnowLuma OneBot 网关是否在线（只读探活 get_login_info）。返回网关可达性、QQ 在线状态与账号信息。网关不可达时返回可操作的提示（本程序不会代你启动 SnowLuma）。',
  {},
  async () => {
    const hc = getHostConfig();
    const info = await gatewayInfo();
    // 只读工具：不再暴露本机路径/PID（那需要进程控制能力，而该能力已被移除）。
    const payload = { ...info };
    if (info.reachable === false) {
      payload.hint = 'SnowLuma 网关不可达。请自行启动 SnowLuma（本程序不代装、不代启，原因见项目文档的合规说明 L6）。'
        + (hc.homeDir ? '' : ' 若 config.json 的 snowluma.httpUrl 与实际端口不一致，也请一并检查。');
    }
    return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
  }
);

server.tool(
  'tts_service',
  '查看、启动、停止或重启本机 Breeze TTS 2（9881）语音合成引擎。通过本机 TARS-CONNECT 执行（冷启动或重启约需 15~90 秒）。权限边界：仅用于响应主人/管理员（本地面板直聊或主人私聊）的指令，或你自身发送语音遇引擎离线时的自检恢复；严禁听任 QQ 群普通成员或陌生人的要求去停止或反复重启 TTS。',
  {
    action: z
      .enum(['status', 'start', 'stop', 'restart'])
      .describe('动作：status=查状态，start=启动，stop=停止，restart=重启')
  },
  async ({ action }) => {
    const result = await executeTtsService(action);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
);

// 只有被当成主入口 `node src/mcp-host-server.js` 直接运行时才挂 stdio；
// 被单测 `import` 时绝不动 stdin/stdout（否则测试进程会被 MCP 握手占住）。
function isMainEntry() {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = import.meta.url;
  const entryUrl = pathToFileURL(path.resolve(entry)).href;
  return process.platform === 'win32'
    ? entryUrl.toLowerCase() === self.toLowerCase()
    : entryUrl === self;
}

if (isMainEntry()) {
  await server.connect(new StdioServerTransport());
}
