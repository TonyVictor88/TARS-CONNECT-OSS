/**
 * VIVIAN 插件 —— 可托管的智能体运行面
 *
 * 职责边界（三层架构口径）：
 *  - 本插件只做「托管」：探活 / 启停 / 重启 / 把画面端进面板；
 *  - 不解释她的会话内容，不代理她的工具调用；业务能力在她 DSH 侧的 MCP 那条腿上独立存在。
 *  - 换成别的宿主实现时，TARS 侧只需替换本插件、不动本体。
 *
 * 唯一配置源：仓库相对定位的 `vivian/VIVIAN.json`（从 plugins/vivian/ 出发
 * `../../vivian/VIVIAN.json`），代码内不写死仓库绝对路径；换机器 / 换项目位置只改 json。
 *
 * 路由（全部 /api/vivian/*）：
 *  - GET  /api/vivian/status   探活 + 抓取嵌入判定所需响应头（只读）
 *  - POST /api/vivian/start    启动（写门链 + token 族 vivian）
 *  - POST /api/vivian/stop     停止（三重归属校验，外来进程拒绝动刀）
 *  - POST /api/vivian/restart  停 → 等端口释放 → 起 → 探活；失败回落到「已停止」
 */
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import {
  findListenerPid,
  findListenerPids,
  getCmdline,
  isProcessAlive,
  spawnHiddenWrap,
  waitPortUp,
  killTree,
  stopPid,
  collectDescendantPids,
} from '../../server/data/local/proc.ts';
import {
  handleLmcFailureFallback,
  createBrainRouteMonitor,
  switchBrainRoute,
} from '../../server/data/local/brain-route.ts';
import { bridgeApi } from '../../server/data/local/bridge-client.ts';

const PLUGIN_ID = 'vivian';
const TOKEN_FAMILY = 'vivian';
const PROBE_TIMEOUT_MS = 1500;
const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 10_000;
const RELEASE_TIMEOUT_MS = 3_000;
const ALLOWED_ACTIONS = ['start', 'stop', 'restart'] as const;
type ServiceAction = (typeof ALLOWED_ACTIONS)[number];

const REQUIRED_CAPABILITIES = ['start', 'stop', 'restart', 'health', 'surface'];

/** VIVIAN.json 结构（TARS 插件只依赖这些字段）。 */
type VivianManifest = {
  service: {
    port: number;
    bind?: string;
    healthPath?: string;
    startCmd: string[];
    stopCmd?: string[];
    pidFileRel?: string;
  };
  capabilities: string[];
  surface: { mode: string; url: string };
  /** profile id（runtime.profile，回退顶层 id）；仅用于定位 profile 目录，不是显示名。 */
  profileId: string | null;
};

type OwnershipVerdict = 'managed' | 'matched' | 'foreign' | 'unresolved';
type Ownership = { verdict: OwnershipVerdict; reasons: string[] };

type OpResult = {
  ok: boolean;
  action: ServiceAction;
  pid: number | null;
  elapsedMs: number;
  already?: boolean;
  error?: string;
  detail?: string;
  skipped?: number[];
};

type EmbedVerdict = {
  known: boolean;
  allowed: boolean | null;
  xFrameOptions: string | null;
  cspFrameAncestors: string | null;
  reason: string | null;
};

type ProbeState = 'running' | 'reloading' | 'degraded' | 'stopped';

type ProbeResult = {
  running: boolean;
  state: ProbeState;
  reloading: boolean;
  degraded: boolean;
  degradedReason: string | null;
  authGated: boolean;
  httpStatus: number | null;
  latencyMs: number | null;
  lastError: string | null;
  embed: EmbedVerdict;
};

/** W182-C：状态友好的统一色调。 */
export type VivianStatusTone = 'ok' | 'info' | 'warn' | 'err';

/**
 * W182-C：状态友好文案。
 * 同时携带两套字段：前端现读 `code/label/detail/tone/hint/httpStatus`，
 * W182-G 冻结契约 C 读 `level/badgeText/summary/actionHint/technicalCode`；两边同源同值。
 */
export interface VivianStatusMeta {
  code: string;
  label: string;
  detail: string;
  tone: VivianStatusTone;
  hint: string;
  httpStatus: number | null;
  level: VivianStatusTone;
  badgeText: string;
  summary: string;
  actionHint: string;
  technicalCode: string;
}

export type BridgeSessionRow = {
  key?: unknown;
  canonicalKey?: unknown;
  sessionId?: unknown;
  owner?: unknown;
  isPrimary?: unknown;
  memberKeys?: unknown;
};

export type BridgeMasterRotationSummary = {
  rotated: Array<{
    roomKey: string;
    fromSessionId: string;
    toSessionId: string;
    tokens: number;
    source: 'qq-bridge';
    memberKeys: string[];
  }>;
  skipped: Array<{
    roomKey: string;
    sessionId: string;
    reason: string;
  }>;
  error: string | null;
};

/**
 * 同步轮转 qq-bridge 管理的唯一主/私聊会话（例如 private:<ownerQQ> + console:owner/watch）。
 * 纯依赖注入，便于离线单测；桥离线或无主会话时只记录状态，不阻塞 DSH 侧轮转结果。
 */
export async function rotateBridgeMasterSessions(deps: {
  fetchSessions?: () => Promise<{ sessions?: BridgeSessionRow[] }>;
  resetSession?: (key: string, cascade: boolean) => Promise<Record<string, unknown>>;
} = {}): Promise<BridgeMasterRotationSummary> {
  const fetchSessions = deps.fetchSessions ?? (() => bridgeApi<{ sessions?: BridgeSessionRow[] }>('/api/sessions', { method: 'GET', timeoutMs: 3500 }));
  const resetSession = deps.resetSession ?? ((key: string, cascade: boolean) =>
    bridgeApi<Record<string, unknown>>('/api/session/reset', {
      method: 'POST',
      body: { key, cascade },
      timeoutMs: 6000,
    }));

  const rotated: BridgeMasterRotationSummary['rotated'] = [];
  const skipped: BridgeMasterRotationSummary['skipped'] = [];
  let list: BridgeSessionRow[] = [];
  try {
    const resp = await fetchSessions();
    list = Array.isArray(resp?.sessions) ? resp.sessions : [];
  } catch (err: unknown) {
    return {
      rotated,
      skipped,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const targets = new Map<string, { sessionId: string; memberKeys: string[] }>();
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const sid = typeof row.sessionId === 'string' ? row.sessionId.trim() : '';
    const canonical = typeof row.canonicalKey === 'string' && row.canonicalKey.trim()
      ? row.canonicalKey.trim()
      : (typeof row.key === 'string' ? row.key.trim() : '');
    // 按策略只重置主人主会话（owner === true）与群聊会话（group:*），跳过非主人私聊。
    const isOwnerSession = row.owner === true;
    const isGroupSession = canonical.startsWith('group:');
    if ((!isOwnerSession && !isGroupSession) || !sid || !canonical || targets.has(canonical)) continue;
    const rawMembers = Array.isArray(row.memberKeys)
      ? row.memberKeys.map((m) => String(m ?? '').trim()).filter(Boolean)
      : [];
    const memberKeys = rawMembers.length > 0 ? Array.from(new Set(rawMembers)) : [canonical];
    targets.set(canonical, { sessionId: sid, memberKeys });
  }

  for (const [key, info] of targets) {
    const cascade = info.memberKeys.length > 1;
    try {
      await resetSession(key, cascade);
      rotated.push({
        roomKey: `bridge:${key}`,
        fromSessionId: info.sessionId,
        toSessionId: '(new-on-next-message)',
        tokens: 0,
        source: 'qq-bridge',
        memberKeys: info.memberKeys,
      });
    } catch (err: unknown) {
      skipped.push({
        roomKey: `bridge:${key}`,
        sessionId: info.sessionId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { rotated, skipped, error: null };
}

/** W182-C：把探活结果翻译成「人话」。纯函数，绝不抛。 */
export function buildFriendlyStatusMeta(
  probe: (Partial<ProbeResult> & { configError?: string | null; error?: string }) | null | undefined,
): VivianStatusMeta {
  try {
    const error = probe?.error ?? null;
    const configError = probe?.configError ?? null;
    const httpStatus = probe?.httpStatus ?? null;
    const state = probe?.state ?? null;
    const latencyMs = probe?.latencyMs ?? null;
    const degradedReason = probe?.degradedReason ?? null;

    let code: string;
    let label: string;
    let detail: string;
    let tone: VivianStatusTone;
    let hint: string;
    let technicalCode: string;

    if (!probe || error) {
      code = 'status_unavailable';
      label = '状态暂时读不到';
      detail = '状态接口暂时不可用，稍后自动重试。';
      tone = 'err';
      hint = '不用手动处理；若持续超过 1 分钟，再点一次「重新探测」。';
      technicalCode = `error: ${error ?? 'unknown'}`;
    } else if (configError) {
      code = 'config_missing';
      label = '配置没就绪';
      detail = 'VIVIAN.json 缺失或字段无效。';
      tone = 'warn';
      hint = `补齐 ${configError} 后重试。`;
      technicalCode = `configError: ${configError}`;
    } else if (probe.authGated === true) {
      code = 'auth_gated';
      label = '需要登录';
      detail = `服务在线，但页面要先登录（返回 ${httpStatus ?? '?'}）。`;
      tone = 'warn';
      hint = '点「新标签页打开」，按提示登录一次即可。';
      technicalCode = `HTTP ${httpStatus ?? '?'} (authGated)`;
    } else if (probe.degraded === true) {
      code = 'degraded';
      label = '降级运行';
      detail = '服务在线但处于降级状态。';
      tone = 'warn';
      hint = '可以继续用，功能可能受限；必要时重启 3220。';
      technicalCode = `degraded: ${degradedReason ?? 'unknown'}`;
    } else if (probe.reloading === true) {
      code = 'reloading';
      label = '正在重启';
      detail = '服务正在重启，界面稍后自动恢复。';
      tone = 'info';
      hint = '等 3–5 秒，页面会自动刷新状态。';
      technicalCode = 'state: reloading';
    } else if (probe.running === true) {
      code = 'running';
      label = '运行中';
      detail = `服务在线，延迟 ${latencyMs ?? '?'} ms。`;
      tone = 'ok';
      hint = '正常，无需操作。';
      technicalCode = `HTTP ${httpStatus ?? 200} (ok)`;
    } else {
      code = 'stopped';
      label = '未启动';
      detail = '服务当前没有运行。';
      tone = 'info';
      hint = '点下方「启动」按钮拉起（后台运行）。';
      technicalCode = `state: ${state ?? 'stopped'}`;
    }

    return {
      code,
      label,
      detail,
      tone,
      hint,
      httpStatus,
      level: tone,
      badgeText: label,
      summary: detail,
      actionHint: hint,
      technicalCode,
    };
  } catch {
    return {
      code: 'status_unavailable',
      label: '状态暂时读不到',
      detail: '状态接口暂时不可用，稍后自动重试。',
      tone: 'err',
      hint: '不用手动处理；若持续超过 1 分钟，再点一次「重新探测」。',
      httpStatus: null,
      level: 'err',
      badgeText: '状态暂时读不到',
      summary: '状态接口暂时不可用，稍后自动重试。',
      actionHint: '不用手动处理；若持续超过 1 分钟，再点一次「重新探测」。',
      technicalCode: 'error: unknown',
    };
  }
}

/**
 * surface 票据解析结果。
 *  - url：iframe 用地址；取到票据时带 `?token=...`（仅 query，不单独回吐票据字段）；
 *  - baseUrl：不带票据的根地址，供「新标签页打开」出口使用；
 *  - tokenSource：`stdout-log`（从 dsh web 启动日志解析）/ `none`（无可编程来源）。
 */
type SurfaceResolution = {
  url: string;
  baseUrl: string;
  tokenSource: 'stdout-log' | 'none';
  reason: string | null;
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function localNow(): string {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function readJsonFile<T>(file: string, fallback: T): T {
  try {
    if (!existsSync(file)) return fallback;
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJsonFile(file: string, obj: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

function normPath(s: string): string {
  return s.toLowerCase().replace(/[\\/]+$/, '').replace(/\//g, '\\');
}

/** 校验并归一化 VIVIAN.json；缺文件 / 字段缺失 / 类型不对一律回 reason，不猜默认值。 */
function normalizeManifest(raw: unknown, jsonPath: string): { ok: true; manifest: VivianManifest } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'VIVIAN.json 不是合法对象' };
  const o = raw as Record<string, unknown>;
  const svcRaw = o.service && typeof o.service === 'object' ? o.service as Record<string, unknown> : null;
  const surfRaw = o.surface && typeof o.surface === 'object' ? o.surface as Record<string, unknown> : null;
  if (!svcRaw) return { ok: false, reason: 'VIVIAN.json 缺 service 段' };
  if (!surfRaw) return { ok: false, reason: 'VIVIAN.json 缺 surface 段' };

  const port = typeof svcRaw.port === 'number' && Number.isInteger(svcRaw.port) && svcRaw.port > 0 ? svcRaw.port : null;
  if (port === null) return { ok: false, reason: 'service.port 必须是正整数' };
  const bind = typeof svcRaw.bind === 'string' && svcRaw.bind.trim() ? svcRaw.bind.trim() : '127.0.0.1';
  const healthPath = typeof svcRaw.healthPath === 'string' && svcRaw.healthPath.trim() ? svcRaw.healthPath.trim() : '/';
  const startCmd = Array.isArray(svcRaw.startCmd) ? svcRaw.startCmd.filter((a): a is string => typeof a === 'string' && a.trim() !== '') : [];
  if (startCmd.length === 0) return { ok: false, reason: 'service.startCmd 必须是非空字符串数组' };
  const stopCmd = Array.isArray(svcRaw.stopCmd) ? svcRaw.stopCmd.filter((a): a is string => typeof a === 'string' && a.trim() !== '') : [];
  const pidFileRel = typeof svcRaw.pidFileRel === 'string' && svcRaw.pidFileRel.trim() ? svcRaw.pidFileRel.trim() : null;
  const capabilities = Array.isArray(o.capabilities) ? o.capabilities.filter((c): c is string => typeof c === 'string') : [];
  const missingCaps = REQUIRED_CAPABILITIES.filter((c) => !capabilities.includes(c));
  if (missingCaps.length > 0) return { ok: false, reason: `capabilities 缺：${missingCaps.join(', ')}` };
  const surfaceMode = typeof surfRaw.mode === 'string' && surfRaw.mode.trim() ? surfRaw.mode.trim() : 'iframe';
  const surfaceUrl = typeof surfRaw.url === 'string' && surfRaw.url.trim() ? surfRaw.url.trim() : '';

  const runtimeRaw = o.runtime && typeof o.runtime === 'object' ? o.runtime as Record<string, unknown> : null;
  const profileFromRuntime = runtimeRaw && typeof runtimeRaw.profile === 'string' && runtimeRaw.profile.trim()
    ? runtimeRaw.profile.trim() : null;
  const profileFromId = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : null;
  const profileId = profileFromRuntime ?? profileFromId;

  return {
    ok: true,
    manifest: {
      service: { port, bind, healthPath, startCmd, stopCmd, pidFileRel },
      capabilities,
      surface: { mode: surfaceMode, url: surfaceUrl },
      profileId,
    },
  };
}

/** 去掉 YAML 标量两端引号；空串回 null。 */
function stripYamlScalar(raw: string): string | null {
  const t = raw.trim();
  if (t === '') return null;
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1).trim() || null;
  }
  return t;
}

/**
 * 从 cordis.patch.yml 文本里取 `preset-<id>` 段 config 下的显示名。
 * 结构：
 *   - insert:
 *       - id: preset-vivian
 *         name: '@scope/pkg-preset'      ← 包名，不是显示名
 *         config:
 *           id: vivian
 *           name: VIVIAN                  ← 要取的显示名
 * 找不到 preset 段 / config / 显示名，或结构变了 ⇒ null（不抛、不兜底字面量）。
 */
function parsePresetDisplayName(yaml: string): string | null {
  const lines = yaml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*-\s*id:\s*preset-[^\s]+\s*$/.test(lines[i])) continue;
    let configIdx = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s{2,4}-\s/.test(lines[j])) break;
      if (/^\s+config:\s*$/.test(lines[j])) { configIdx = j; break; }
    }
    if (configIdx < 0) continue;
    for (let j = configIdx + 1; j < lines.length; j++) {
      if (/^\s{2,4}-\s/.test(lines[j])) break;
      const m = lines[j].match(/^\s+name:\s*(.+?)\s*$/);
      if (m) {
        const v = stripYamlScalar(m[1]);
        if (v) return v;
      }
    }
  }
  return null;
}

/**
 * 读 profile 目录 cordis.patch.yml 取预设显示名；任何失败（文件缺失 / 读坏 / 结构变了 / 无 preset）
 * 一律回 null，不抛异常、不回退硬编码名。
 */
function resolveAgentName(vivianRoot: string, profileId: string | null): string | null {
  try {
    if (!profileId) return null;
    const ymlPath = path.join(vivianRoot, 'home', 'profiles', profileId, 'cordis.patch.yml');
    if (!existsSync(ymlPath)) return null;
    const text = readFileSync(ymlPath, 'utf8').replace(/^\uFEFF/, '');
    return parsePresetDisplayName(text);
  } catch {
    return null;
  }
}

/** 解析 CSP 里的 frame-ancestors 指令源列表；无该指令返回空数组（不构成限制）。 */
function parseFrameAncestors(csp: string): string[] {
  if (!csp) return [];
  for (const part of csp.split(';')) {
    const seg = part.trim();
    if (/^frame-ancestors\b/i.test(seg)) {
      return seg.split(/\s+/).slice(1).map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

/**
 * 嵌入判定：XFO DENY/SAMEORIGIN ⇒ 不可嵌；CSP frame-ancestors 显式列出且不含 3210 ⇒ 不可嵌；
 * 其余（无限制 / 未声明）⇒ 允许。判定依据随响应回包，前端不做静默降级。
 */
function judgeEmbed(xfoRaw: string | null, cspRaw: string | null): EmbedVerdict {
  const xfo = (xfoRaw || '').trim();
  const csp = (cspRaw || '').trim();
  const ancestors = parseFrameAncestors(csp);
  const xf = xfo.toLowerCase();
  if (xf === 'deny' || xf === 'sameorigin') {
    return {
      known: true, allowed: false, xFrameOptions: xfo || null,
      cspFrameAncestors: ancestors.join(' ') || null,
      reason: `X-Frame-Options: ${xf} 禁止跨源内嵌（3210 → 3220）`,
    };
  }
  if (ancestors.length > 0) {
    const ok = ancestors.some((a) =>
      a === '*' || a === "'self'" || a === 'http://127.0.0.1:3210' || a === 'http://localhost:3210',
    );
    if (!ok) {
      return {
        known: true, allowed: false, xFrameOptions: xfo || null,
        cspFrameAncestors: ancestors.join(' '),
        reason: `CSP frame-ancestors 不含 3210：${ancestors.join(' ')}`,
      };
    }
  }
  return {
    known: true, allowed: true, xFrameOptions: xfo || null,
    cspFrameAncestors: ancestors.join(' ') || null, reason: null,
  };
}

/** 探活目标端口：分类连接拒绝 / 超时 / 非 2xx，原样带回嵌入判定所需响应头。 */
async function probeTarget(bind: string, port: number, healthPath: string, surfaceUrl: string): Promise<ProbeResult> {
  const base = surfaceUrl || `http://${bind}:${port}${healthPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const res = await fetch(base, { signal: controller.signal, redirect: 'manual' });
    const latencyMs = Date.now() - t0;
    const embed = judgeEmbed(res.headers.get('x-frame-options'), res.headers.get('content-security-policy'));
    // 401/403 是服务已起、根路径被鉴权门拦住（dsh web 带 token 查询参数）；
    // 端口在听即判在线，authGated 单列，前端据此显示「鉴权门」而非 down。
    const authGated = res.status === 401 || res.status === 403;
    const dshState = (res.headers.get('x-dsh-state') || '').trim().toLowerCase();
    const degradedReason = res.headers.get('x-dsh-degraded-reason')
      || res.headers.get('x-dsh-reason')
      || res.headers.get('x-dsh-state-reason')
      || null;
    // DSH 热重载/降级期间端口仍在听：按 reloading/degraded 判在线，不误报离线。
    if (dshState === 'reloading' || res.status === 503) {
      return {
        running: true, state: 'reloading', reloading: true, degraded: false, degradedReason: null,
        authGated, httpStatus: res.status, latencyMs, lastError: null, embed,
      };
    }
    if (dshState === 'degraded') {
      return {
        running: true, state: 'degraded', reloading: false, degraded: true, degradedReason: degradedReason || '服务降级',
        authGated, httpStatus: res.status, latencyMs, lastError: null, embed,
      };
    }
    if (res.ok || authGated) {
      return {
        running: true, state: 'running', reloading: false, degraded: false, degradedReason: null,
        authGated, httpStatus: res.status, latencyMs, lastError: null, embed,
      };
    }
    return {
      running: true, state: 'degraded', reloading: false, degraded: true, degradedReason: degradedReason || `http_${res.status}`,
      authGated, httpStatus: res.status, latencyMs, lastError: null, embed,
    };
  } catch (err) {
    const latencyMs = Date.now() - t0;
    const e = err as NodeJS.ErrnoException & { cause?: { code?: string; name?: string } };
    const cause = e.cause ?? {};
    const code = e.code || cause.code || '';
    let lastError: string;
    if (e.name === 'AbortError') lastError = 'timeout';
    else if (code === 'ECONNREFUSED' || code === 'ECONNRESET') lastError = 'connection_refused';
    else if (code === 'ETIMEDOUT') lastError = 'timeout';
    else if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') lastError = `unreachable:${code}`;
    else lastError = `unreachable:${code || e.name || 'unknown'}`;
    return {
      running: false, state: 'stopped', reloading: false, degraded: false, degradedReason: null,
      authGated: false, httpStatus: null, latencyMs, lastError,
      embed: { known: false, allowed: null, xFrameOptions: null, cspFrameAncestors: null, reason: 'service_down' },
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 启动后等待 HTTP 就绪：reloading 视为「仍在启动」继续轮询，不立即判死；
 * 到 deadline 仍 reloading 则按在线返回（热重载可能比 START_TIMEOUT_MS 更长）。
 */
async function waitProbeReady(
  bind: string,
  port: number,
  healthPath: string,
  surfaceUrl: string,
  timeoutMs: number,
): Promise<ProbeResult> {
  const deadline = Date.now() + timeoutMs;
  let last = await probeTarget(bind, port, healthPath, surfaceUrl);
  while (last.state === 'reloading' && Date.now() < deadline) {
    await sleep(500);
    last = await probeTarget(bind, port, healthPath, surfaceUrl);
  }
  return last;
}

/* ---------------------------------------------------------------------------
 * 会话解析（模块顶层的纯函数层）
 *
 * 放在 register 之外是为了可单测：`tools/verify/test-vivian-session-dedup.mjs`
 * 直接 `import { parseSessionRecords } from '../../plugins/vivian/index.ts'`，
 * 不走插件注册、不碰路由与文件系统。默认导出接口不变，register 内直接复用。
 * ------------------------------------------------------------------------- */

/** 规范化会话记录：一条 = 界面上的一行（seq/blockIndex 定位，callId 供工具调用去重）。 */
export interface SessionRecord {
  seq: number;
  blockIndex: number;
  type: string;
  role: string;
  blockType: string;
  text: string;
  name?: string;
  isError?: boolean;
  time: number | null;
  turn?: number | null;
  step?: number | null;
  textLength?: number;
  lineCount?: number;
  toolCount?: number | null;
  arguments?: string;
  /** 工具调用唯一 id：同一次调用在 assistant/message 与 tool/call 两条记录里共用。 */
  callId?: string;
  /** 会话来源标注（C3）：仅由显式字段归类；无标记一律 unknown，不按 role/kind 猜测。 */
  source?: SessionSource;
}

/** 会话来源取值：QQ 私聊 / 控制台对话 / 控制台陪看 / 来源未知。 */
export type SessionSource = 'qq-private' | 'console-chat' | 'console-watch' | 'unknown';

/** source 过滤白名单；'all' 表示不过滤。 */
const SESSION_SOURCE_FILTERS: readonly string[] = ['qq-private', 'console-chat', 'console-watch', 'unknown', 'all'];

function sourceString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

/**
 * 记录 → 来源归类。只认记录上已有的显式标记，读取顺序：
 *   ① channel：'watch' → console-watch，'chat' → console-chat；
 *   ② via：record.via 或 detail.via === 'watch' → console-watch（KN-239 陪看投递标记）；
 *   ③ key/sourceKey/sessionKey：含 'console:watch' → console-watch，含 'console:owner' → console-chat，含 'private:' → qq-private；
 *   ④ 都没有 ⇒ 'unknown'（PT-528：宁可回退 unknown，也不用猜测替代显式字段）。
 * 全程防御性读取，任何异常按 unknown 收口，不抛错、不整条丢弃。
 */
function classifySessionSource(rec: SessionRecord): SessionSource {
  const r = rec as unknown as Record<string, unknown>;
  try {
    const channel = sourceString(r.channel).toLowerCase();
    if (channel === 'watch') return 'console-watch';
    if (channel === 'chat') return 'console-chat';

    const detail = r.detail && typeof r.detail === 'object' ? (r.detail as Record<string, unknown>) : null;
    const via = (sourceString(r.via) || sourceString(detail?.via)).toLowerCase();
    if (via === 'watch') return 'console-watch';

    const keyBlob = [r.key, r.sourceKey, r.sessionKey].map(sourceString).join(' ');
    if (/console:watch/i.test(keyBlob)) return 'console-watch';
    if (/console:owner/i.test(keyBlob)) return 'console-chat';
    if (/private:/i.test(keyBlob)) return 'qq-private';
  } catch {
    /* 字段缺失 / 类型异常：落到 unknown，不阻断整条记录 */
    void 0;
  }
  return 'unknown';
}

/**
 * 脱敏规则真源（红线）：
 *  - 日志行：含 `token=` / `?token=` 的行整行丢弃（首行 web URL 票据行首选整行不回传）；
 *  - Bearer / sk- / gwh_ / gwk_live_ 凭据段替换为 ***；
 *  - 会话记录：文本与工具参数走同一套替换，返回值任何位置不得出现票据串。
 */
const SECRET_REDACT: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer ***'],
  [/sk-[A-Za-z0-9._-]+/g, 'sk-***'],
  [/gwh_[A-Za-z0-9._-]+/g, 'gwh_***'],
  [/gwk_live_[A-Za-z0-9._-]+/g, 'gwk_live_***'],
  [/[0-9a-f]{40,}/gi, '***'],
];

const SECRET_KEY_RE = /^(token|tokenSecret|accessToken|secret|password|authorization|apiKey|api-key|appSecret|appsecret)$/i;

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
    .filter((t) => t.length > 0)
    .join('\n');
}

function sanitizeSessionText(text: string): string | null {
  if (!text) return null;
  if (/\btoken=|\?token=/i.test(text)) return null;
  let out = text;
  for (const [re, rep] of SECRET_REDACT) out = out.replace(re, rep);
  return out.trim().length > 0 ? out : null;
}

function textMetrics(text: string): { textLength: number; lineCount: number } {
  const lineCount = text ? text.split(/\r?\n/).length : 0;
  return { textLength: text.length, lineCount };
}

function redactSecrets(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(redactSecrets);
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) ? '***' : redactSecrets(v);
    }
    return out;
  }
  return node;
}

/** 工具 arguments 脱敏：JSON 内凭据键值替换为 ***；解析失败走字符串正则脱敏。 */
function sanitizeArguments(raw: unknown): string {
  if (raw == null) return '';
  if (typeof raw === 'string') {
    try {
      return JSON.stringify(redactSecrets(JSON.parse(raw)));
    } catch {
      let out = raw;
      for (const [re, rep] of SECRET_REDACT) out = out.replace(re, rep);
      return out;
    }
  }
  return JSON.stringify(redactSecrets(raw));
}

/**
 * 解析会话文本为规范化记录流。
 *
 * 去重口径：DSH 每次工具调用会连写两条 JSONL ——
 *   ① seq=N   `assistant/message`，content[] 里含 `{ type: 'tool-call', id: 'call_00_…' }`
 *   ② seq=N+1 `tool/call`，data 里含 `{ callId: 'call_00_…' }`
 * 前端只按 (seq, blockIndex) 去重，两条都产出就会在 TUI 里把同一次调用渲染两遍。
 * 因此这里在切片（afterSeq）之前按 callId 收口：先出现的 assistant/message 块保留，
 * 紧随其后的 tool/call 只用于补参数，不再产出第二条记录。callId 缺失（旧帧/裁剪帧）时
 * 退化为 (turn, step, name, arguments) 相邻去重。
 */
export function parseSessionRecords(text: string): { records: SessionRecord[]; title: string | null; parseFail: number } {
  const records: SessionRecord[] = [];
  const seenCallIds = new Set<string>();
  const callIdRecords = new Map<string, SessionRecord>();
  const seenSignatures = new Set<string>();
  let title: string | null = null;
  let parseFail = 0;

  const pickCallId = (first: unknown, second?: unknown): string => {
    for (const c of [first, second]) {
      if (typeof c === 'string' && c.trim()) return c.trim();
    }
    return '';
  };
  const signature = (rec: SessionRecord): string =>
    `${rec.turn ?? ''}|${rec.step ?? ''}|${rec.name || ''}|${rec.arguments ?? ''}`;
  const pushToolCall = (rec: SessionRecord, callId: string): void => {
    records.push(rec);
    seenSignatures.add(signature(rec));
    if (callId) {
      seenCallIds.add(callId);
      callIdRecords.set(callId, rec);
    }
  };

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let j: { type?: string; seq?: number; time?: number; data?: Record<string, unknown> };
    try {
      j = JSON.parse(line);
    } catch {
      parseFail++;
      continue;
    }
    const type = String(j.type || '');
    const seq = Number.isFinite(Number(j.seq)) ? Number(j.seq) : -1;
    const time = typeof j.time === 'number' ? j.time : null;
    const data = j.data && typeof j.data === 'object' ? j.data : {};

    if (type === 'session/title') {
      if (typeof data.title === 'string' && data.title) title = data.title;
      continue;
    }
    const turn = typeof data.turn === 'number' ? data.turn : null;
    const step = typeof data.step === 'number' ? data.step : null;

    if (type === 'user/message') {
      const t = sanitizeSessionText(contentText(data.content));
      if (t) records.push({ seq, blockIndex: 0, type, role: 'user', blockType: 'message', text: t, time, turn, step, ...textMetrics(t) });
      continue;
    }
    if (type === 'assistant/message') {
      const msg = (data.message && typeof data.message === 'object' ? data.message : {}) as Record<string, unknown>;
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      blocks.forEach((b, bi) => {
        const block = b as { type?: string; text?: string; name?: string; arguments?: unknown; id?: unknown; toolCallId?: unknown };
        const bt = String(block.type || '');
        if (bt === 'reasoning') {
          const t = sanitizeSessionText(block.text || '');
          if (t) records.push({ seq, blockIndex: bi, type, role: 'assistant', blockType: 'reasoning', text: t, time, turn, step, ...textMetrics(t) });
        } else if (bt === 'text') {
          const t = sanitizeSessionText(block.text || '');
          if (t) records.push({ seq, blockIndex: bi, type, role: 'assistant', blockType: 'text', text: t, time, turn, step, ...textMetrics(t) });
        } else if (bt === 'tool-call') {
          const callId = pickCallId(block.id, block.toolCallId);
          if (callId && seenCallIds.has(callId)) return;
          pushToolCall({
            seq, blockIndex: bi, type, role: 'assistant', blockType: 'tool-call',
            name: String(block.name || 'tool'), time, turn, step,
            arguments: sanitizeArguments(block.arguments),
            ...(callId ? { callId } : {}),
          }, callId);
        }
      });
      continue;
    }
    if (type === 'tool/call') {
      const callId = pickCallId(data.callId, data.id);
      const args = sanitizeArguments(data.arguments);
      if (callId && seenCallIds.has(callId)) {
        // 已在 assistant/message 里落过：只补空参数；不改 seq，afterSeq 游标保持稳定。
        const kept = callIdRecords.get(callId);
        if (kept && !kept.arguments && args) kept.arguments = args;
        continue;
      }
      const rec: SessionRecord = {
        seq, blockIndex: 0, type, role: 'tool', blockType: 'tool-call',
        name: String(data.name || 'tool'), time, turn, step, arguments: args,
        ...(callId ? { callId } : {}),
      };
      if (!callId && seenSignatures.has(signature(rec))) continue;
      pushToolCall(rec, callId);
      continue;
    }
    if (type === 'tool/result') {
      const msg = (data.message && typeof data.message === 'object' ? data.message : {}) as Record<string, unknown>;
      const t = sanitizeSessionText(contentText(msg.content));
      if (t) records.push({ seq, blockIndex: 0, type, role: 'tool', blockType: 'tool-result', text: t, isError: !!msg.isError, time, turn, step, ...textMetrics(t) });
      continue;
    }
    if (type === 'system/message' || type === 'developer/message') {
      const msg = (data.message && typeof data.message === 'object' ? data.message : {}) as Record<string, unknown>;
      const t = sanitizeSessionText(contentText(msg.content));
      if (t) records.push({ seq, blockIndex: 0, type, role: 'system', blockType: 'system', text: t, time, turn, step, ...textMetrics(t) });
      continue;
    }
    if (type === 'request/header') {
      const header = (data.header && typeof data.header === 'object' ? data.header : {}) as Record<string, unknown>;
      const tools = Array.isArray(header.tools) ? header.tools : [];
      const toolNames = tools
        .map((item) => (item && typeof item === 'object' && 'name' in item ? String((item as Record<string, unknown>).name || '') : ''))
        .filter(Boolean);
      const compactHeader = Array.isArray(header.tools)
        ? { ...header, tools: { count: tools.length, names: toolNames } }
        : header;
      const t = sanitizeSessionText(JSON.stringify(compactHeader));
      if (t) records.push({ seq, blockIndex: 0, type, role: 'system', blockType: 'request-header', text: t, time, turn, step, toolCount: tools.length, ...textMetrics(t) });
      continue;
    }
    if (type === 'request/context') {
      const t = sanitizeSessionText(JSON.stringify({
        provider: data.provider ?? null,
        model: data.model ?? null,
        contextWindow: data.contextWindow ?? null,
        systemPromptUpdate: data.systemPromptUpdate ?? null,
      }));
      if (t) records.push({ seq, blockIndex: 0, type, role: 'system', blockType: 'request-context', text: t, time, turn, step, ...textMetrics(t) });
      continue;
    }
    // 其余 type（permission/sandbox/approval/model/turn/step/…边界与噪音）静默跳过，不抛错。
  }
  records.sort((a, b) => a.seq - b.seq || a.blockIndex - b.blockIndex);
  return { records, title, parseFail };
}

export const pageMeta = {
  // title 故意不写：显示名唯一真源是 manifest.json 的 name（改一处即全站生效）。
  sub: '智能体运行面 · 托管呈现',
  icon: 'terminal',
  stage: 'P2',
  featureIds: [] as string[],
};

/* ------------------------------------------------------------------ */
/* W230-B · BiliContext（:18787 只读探测）水位快照                      */
/* ------------------------------------------------------------------ */

export interface BiliStatusSnapshot {
  ok: true;
  online: boolean;
  sessions: number;
  foldsTotal: number;
  tokensSaved: number;
  hitPct: number;
  masterTokens: number;
  orchestratorTokens: number;
  suppressed: boolean;
}

const BILI_OFFLINE_SNAPSHOT: BiliStatusSnapshot = {
  ok: true,
  online: false,
  sessions: 0,
  foldsTotal: 0,
  tokensSaved: 0,
  hitPct: 0,
  masterTokens: 0,
  orchestratorTokens: 0,
  suppressed: false,
};

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  } catch (err) {
    void err;
    return null;
  }
}

export interface BiliOverviewNormalized {
  sessions: number;
  foldsTotal: number;
  tokensSaved: number;
  hitPct: number;
}

/** 取出 /__bili/overview 的真实载荷：兼容嵌套 `{ overview: {...} }` 与旧版平铺。 */
function pickBiliOverviewRaw(raw: unknown): Record<string, unknown> {
  const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const nested = root.overview && typeof root.overview === 'object'
    ? (root.overview as Record<string, unknown>)
    : null;
  return nested ?? root;
}

/**
 * W237-A：把 overview 归一为四项水位，嵌套 / 平铺 / 空输入都能安全归零。
 * 旧版的 sessionCount / folds / savedTokens / cacheHitPct 别名一并兼容。
 */
export function normalizeBiliOverview(raw: unknown): BiliOverviewNormalized {
  const ov = pickBiliOverviewRaw(raw);
  const num = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };

  return {
    sessions: num(ov.sessions ?? ov.sessionCount),
    foldsTotal: num(ov.foldsTotal ?? ov.folds),
    tokensSaved: num(ov.tokensSaved ?? ov.savedTokens),
    hitPct: num(ov.hitPct ?? ov.cacheHitPct),
  };
}

/**
 * W230-B：读取 BiliContext 探测服务的水位快照。
 * 离线 / 超时 / 非 2xx 一律回落为 online:false 的零值快照，绝不把上游错误抛给管理面板。
 */
export async function fetchBiliStatusSnapshot(
  fetchImpl: typeof fetch = fetch,
): Promise<BiliStatusSnapshot> {
  const [overview, sessionsRaw] = await Promise.all([
    fetchJsonWithTimeout(fetchImpl, 'http://127.0.0.1:18787/__bili/overview', 1500),
    fetchJsonWithTimeout(fetchImpl, 'http://127.0.0.1:18787/__bili/sessions', 1500),
  ]);

  if (!overview && !sessionsRaw) {
    return { ...BILI_OFFLINE_SNAPSHOT };
  }

  const sessionsList: Array<Record<string, unknown>> = Array.isArray(sessionsRaw)
    ? (sessionsRaw as Array<Record<string, unknown>>)
    : Array.isArray(sessionsRaw?.sessions)
      ? (sessionsRaw.sessions as Array<Record<string, unknown>>)
      : [];

  // W237-A：/__bili/overview 真实返回是嵌套 `{ overview: {...} }`，先归一再取值。
  const ov = normalizeBiliOverview(overview);
  const sessions = ov.sessions || sessionsList.length;
  const foldsTotal = ov.foldsTotal;
  const tokensSaved = ov.tokensSaved;
  const hitPct = Math.round(ov.hitPct);

  let orchestratorTokens = 0;
  let masterTokens = 0;
  let suppressed = Boolean(pickBiliOverviewRaw(overview).suppressed);

  for (const item of sessionsList) {
    const id = String(item.sessionId ?? item.id ?? '').toLowerCase();
    const role = String(item.role ?? '').toLowerCase();
    const tokens = Number(item.contextTokens ?? item.tokens ?? 0) || 0;
    const foldCount = Number(item.foldCount ?? item.folds ?? 0) || 0;
    const isOrch = id.startsWith('orchestrator') || role === 'orchestrator';
    const isMaster = isOrch || id.includes('master') || role === 'master';

    if (isOrch && tokens > orchestratorTokens) {
      orchestratorTokens = tokens;
      if ((tokens >= 112000 && foldCount <= 0) || item.suppressed === true) {
        suppressed = true;
      }
    }
    if (isMaster && tokens > masterTokens) {
      masterTokens = tokens;
    }
    if (item.suppressed === true) {
      suppressed = true;
    }
  }

  return {
    ok: true,
    online: true,
    sessions,
    foldsTotal,
    tokensSaved,
    hitPct,
    masterTokens,
    orchestratorTokens,
    suppressed,
  };
}

/**
 * 本插件的受控服务声明（总控页由 /api/system/services 动态汇总，不再在 system-ops.ts 写 VIVIAN_DECL）。
 * 生命周期走本插件自己的 /api/vivian/start|stop|restart；customLifecycle=true 让 service-ops
 * 不生成 spawn 规格，也不进入「全部启动 / 全部重启」批量。
 */
// ── W242：生命周期单飞互斥锁（防连点 / 路由超时后重试并发撞车） ────────────────────
export type VivianLifecycleOp = 'start' | 'stop' | 'restart';

export interface SingleFlightConflict {
  ok: false;
  status: 409;
  error: 'op_in_flight';
  op: VivianLifecycleOp;
  startedAt: number;
}

export interface LifecycleSingleFlight {
  current(): { op: VivianLifecycleOp; startedAt: number } | null;
  run<T>(op: VivianLifecycleOp, task: () => Promise<T>): Promise<T | SingleFlightConflict>;
}

/** W242：同一时刻只允许一个生命周期动作在飞；命中即回 409 op_in_flight，异常也必定释放锁。 */
export function createLifecycleSingleFlight(nowFn: () => number = () => Date.now()): LifecycleSingleFlight {
  let inflightOp: { op: VivianLifecycleOp; startedAt: number } | null = null;

  return {
    current() {
      return inflightOp ? { ...inflightOp } : null;
    },
    async run<T>(op: VivianLifecycleOp, task: () => Promise<T>): Promise<T | SingleFlightConflict> {
      if (inflightOp) {
        return {
          ok: false,
          status: 409,
          error: 'op_in_flight',
          op: inflightOp.op,
          startedAt: inflightOp.startedAt,
        };
      }
      inflightOp = { op, startedAt: nowFn() };
      try {
        return await task();
      } finally {
        inflightOp = null;
      }
    },
  };
}

const lifecycleFlight = createLifecycleSingleFlight();

function escapeRegExp(raw: string): string {
  return String(raw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 判定用路径归一：统一小写 + 正斜杠 + 去重复分隔符，避免 D:\ 与 d:/ 误判。 */
function normPathForMatch(p: string): string {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .toLowerCase();
}

export interface OwnershipCheckInput {
  pid: number;
  commandLine: string;
  repoRoot: string;
  expectedProfile: string;
  port: number;
  recordedPid?: number | null;
}

export interface OwnershipCheckVerdict {
  ownership: 'owned' | 'foreign' | 'unknown';
  owned: boolean;
  reason: string;
}

/**
 * W242 修正：匹配真实 dsh 命令行形态，不再硬依赖旧路径 `dsh\resources\runtime\cli`：
 *  - 仓库隔离运行时：`<repo>\dsh\resources\runtime\cli\bin\dsh.cmd`（含 dsh/resources/runtime 锚点）；
 *  - 桌面版宿主：`<repo>\dsh\DeepSeek Harness.exe ... app.asar ... dsh-desktop-host\lib\cli.js`。
 * pid.json 缺失或陈旧时仍按命令行识别归属，杜绝误判 foreign 而拒停/拒启。
 */
export function assessOwnershipCheck(input: OwnershipCheckInput): OwnershipCheckVerdict {
  const pid = Number(input?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { ownership: 'unknown', owned: false, reason: 'invalid_pid' };
  }
  const cmdRaw = String(input?.commandLine || '').trim();
  if (!cmdRaw) {
    return { ownership: 'unknown', owned: false, reason: 'empty_cmdline' };
  }

  const normCmd = normPathForMatch(cmdRaw);
  const dshRoot = normPathForMatch(path.join(String(input.repoRoot || ''), 'dsh'));
  const hasRepoDsh = Boolean(dshRoot) && normCmd.includes(dshRoot);
  const hasDshRuntimeAnchor =
    normCmd.includes('deepseek harness.exe') ||
    normCmd.includes('dsh/resources/app.asar') ||
    normCmd.includes('dsh-desktop-host') ||
    normCmd.includes('dsh/resources/runtime');

  const profile = String(input.expectedProfile || 'vivian').trim();
  const port = Number(input.port);
  const profileRe = new RegExp(`(?:^|\\s)--profile(?:=|\\s+)["']?${escapeRegExp(profile)}["']?(?:\\s|$)`, 'i');
  const portRe = new RegExp(`(?:^|\\s)--port(?:=|\\s+)${escapeRegExp(String(port))}(?:\\s|$)`, 'i');

  const hasProfile = Boolean(profile) && profileRe.test(cmdRaw);
  const hasPort = Number.isInteger(port) && port > 0 && portRe.test(cmdRaw);

  if (hasRepoDsh && hasDshRuntimeAnchor && hasProfile && hasPort) {
    return { ownership: 'owned', owned: true, reason: 'cmdline_dsh_profile_port_match' };
  }
  if (Number(input.recordedPid) === pid && hasRepoDsh && hasDshRuntimeAnchor) {
    return { ownership: 'owned', owned: true, reason: 'pidfile_and_dsh_anchor_match' };
  }

  return {
    ownership: 'foreign',
    owned: false,
    reason: !hasRepoDsh
      ? 'repo_dsh_mismatch'
      : !hasDshRuntimeAnchor
        ? 'not_dsh_binary'
        : !hasProfile
          ? 'profile_mismatch'
          : 'port_mismatch',
  };
}

export interface WaitPortFreeDeps {
  probePort?: (port: number, timeoutMs: number) => Promise<boolean>;
  findListeningPid?: (port: number) => Promise<number | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface WaitPortFreeResult {
  free: boolean;
  listenerPid: number | null;
  probes: number;
}

/** 轻量 TCP 探测：连上表示仍被占用（true），ECONNREFUSED/超时表示空闲（false）。 */
async function defaultProbePort(port: number, timeoutMs = 300): Promise<boolean> {
  const { createConnection } = await import('node:net');
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const sock = createConnection({ host: '127.0.0.1', port });
    const done = (inUse: boolean) => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(inUse);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', (_err: unknown) => done(false));
  });
}

/**
 * W242：轮询期只跑轻量 probePort(300ms)，不再每 200ms 派生一次 netstat/PowerShell；
 * 仅在端口不可达或超时兜底时查一次监听 PID 做最终确认。
 */
export async function waitPortFreeProbe(
  port: number,
  timeoutMs = 10_000,
  deps: WaitPortFreeDeps = {},
): Promise<WaitPortFreeResult> {
  const probe = deps.probePort ?? defaultProbePort;
  const findPid = deps.findListeningPid ?? (async (_p: number) => null);
  const sleepFn = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());

  const deadline = now() + Math.max(300, timeoutMs);
  let probes = 0;

  while (now() < deadline) {
    probes += 1;
    const inUse = await probe(port, 300);
    if (!inUse) {
      const pid = await findPid(port);
      if (!pid) return { free: true, listenerPid: null, probes };
    }
    if (now() >= deadline) break;
    await sleepFn(200);
  }

  const finalPid = await findPid(port);
  return { free: !finalPid, listenerPid: finalPid, probes };
}

export interface ProcRow {
  pid: number;
  parentPid: number;
  commandLine?: string;
}

/** 纯 BFS 子孙 PID 收集（必须在停根进程之前快照，父进程退出后 PPID 断链）。 */
export function collectDescendantPidsFromTable(rootPid: number, rows: readonly ProcRow[]): number[] {
  const root = Number(rootPid);
  if (!Number.isSafeInteger(root) || root <= 0 || !Array.isArray(rows)) return [];
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    const pid = Number(row?.pid);
    const ppid = Number(row?.parentPid);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0) continue;
    const list = childrenByParent.get(ppid) ?? [];
    list.push(pid);
    childrenByParent.set(ppid, list);
  }

  const visited = new Set<number>([root]);
  const queue: number[] = [root];
  const descendants: number[] = [];

  while (queue.length > 0) {
    const cur = queue.shift() as number;
    const kids = childrenByParent.get(cur) ?? [];
    for (const childPid of kids) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      descendants.push(childPid);
      queue.push(childPid);
    }
  }
  return descendants;
}

function isPidAliveSync(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 4 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * W242：先验根归属 → 停根进程前快照子孙 → 停根 → 逆序清理仍存活的孤儿子孙。
 * 子孙是 MCP 子进程（snowluma / web-search-safe / bilibili-mcp），其命令行不带 --profile/--port，
 * 因此清理阶段绝不对子孙套主进程护栏。
 */
export async function executeOwnedStopSequence(params: {
  rootPid: number;
  rootCmdLine: string;
  repoRoot: string;
  expectedProfile: string;
  port: number;
  recordedPid?: number | null;
  collectDescendants: (pid: number) => Promise<number[]>;
  stopRoot: (pid: number) => Promise<void>;
  isAlive?: (pid: number) => boolean;
  killDescendant: (pid: number) => Promise<boolean>;
}): Promise<{
  ok: boolean;
  error?: string;
  ownership: OwnershipCheckVerdict;
  rootPid: number;
  killedDescendants: number[];
}> {
  const verdict = assessOwnershipCheck({
    pid: params.rootPid,
    commandLine: params.rootCmdLine,
    repoRoot: params.repoRoot,
    expectedProfile: params.expectedProfile,
    port: params.port,
    recordedPid: params.recordedPid,
  });

  if (!verdict.owned) {
    return {
      ok: false,
      error: 'foreign_process_refused',
      ownership: verdict,
      rootPid: params.rootPid,
      killedDescendants: [],
    };
  }

  const descendants = await params.collectDescendants(params.rootPid);
  await params.stopRoot(params.rootPid);

  const aliveCheck = params.isAlive ?? isPidAliveSync;
  const killedDescendants: number[] = [];
  for (const childPid of [...descendants].reverse()) {
    if (childPid === params.rootPid || childPid <= 4 || childPid === process.pid) continue;
    if (!aliveCheck(childPid)) continue;
    const killed = await params.killDescendant(childPid);
    if (killed) killedDescendants.push(childPid);
  }

  return { ok: true, ownership: verdict, rootPid: params.rootPid, killedDescendants };
}

export { assessOwnershipCheck as assessOwnership, waitPortFreeProbe as waitPortFree };

export const service = {
  label: 'DSH',
  root: 'vivian',
  entry: 'bin/start.bat',
  ports: [3220],
  locatePorts: [3220],
  cmdlineKeywords: ['vivian'],
  mode: 'ondemand',
  includeInBatch: false,
  tokenAction: 'vivian',
  customLifecycle: true,
  route: { start: '/api/vivian/start', stop: '/api/vivian/stop', restart: '/api/vivian/restart', bodyShape: 'empty' },
} as const;

export default {
  async register(ctx: {
    id: string;
    pluginDir: string;
    addRoute: (method: 'GET' | 'POST', path: string, handler: unknown, opts: unknown) => void;
    json: (res: ServerResponse, status: number, body: unknown) => void;
    log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  }) {
    // 仓库相对定位：plugins/vivian -> 仓库根 -> vivian/VIVIAN.json；不写死绝对盘符。
    const vivianRoot = path.resolve(ctx.pluginDir, '..', '..', 'vivian');
    const manifestPath = path.join(vivianRoot, 'VIVIAN.json');
    const runtimeDir = path.resolve(ctx.pluginDir, '..', '..', 'runtime', PLUGIN_ID);
    mkdirSync(runtimeDir, { recursive: true });
    const pidFile = path.join(runtimeDir, 'pid.json');
    const errorFile = path.join(runtimeDir, 'last-error.json');
    const outLog = path.join(runtimeDir, 'out.log');

    function readManifest(): { ok: true; manifest: VivianManifest } | { ok: false; reason: string } {
      if (!existsSync(manifestPath)) return { ok: false, reason: `VIVIAN.json missing（${path.relative(ctx.pluginDir, manifestPath)}）` };
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
      } catch (err) {
        return { ok: false, reason: `VIVIAN.json invalid：${(err as Error).message || String(err)}` };
      }
      return normalizeManifest(raw, manifestPath);
    }

    function recordedPid(manifest: VivianManifest | null): number | null {
      // 优先读她 pidFileRel；其次读本插件 runtime 记录。
      if (manifest?.service.pidFileRel) {
        const rel = joinSafe(vivianRoot, manifest.service.pidFileRel);
        const rec = readJsonFile<{ pid?: number }>(rel, {});
        if (typeof rec.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 0) return rec.pid;
      }
      const rec = readJsonFile<{ pid?: number }>(pidFile, {});
      return typeof rec.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null;
    }

    function joinSafe(root: string, rel: string): string {
      const joined = path.join(root, rel);
      const normRoot = normPath(root);
      const normJoined = normPath(joined);
      // 防路径逃逸：解析结果必须仍在 vivianRoot 内；加分隔符边界，
      // 否则同前缀的兄弟目录（如 vivian-other）会被误判为内部路径。
      if (normJoined !== normRoot && !normJoined.startsWith(normRoot + path.sep)) {
        return path.join(root, '__escaped__');
      }
      return joined;
    }

    function clearRecordedPid(): void {
      try {
        writeJsonFile(pidFile, { pid: null, clearedAt: new Date().toISOString(), source: 'managed' });
      } catch {
        /* 记录清理失败不阻断主路径 */
        void 0;
      }
    }

    function recordError(code: string, detail: string): void {
      try {
        writeJsonFile(errorFile, { code, detail, at: new Date().toISOString() });
      } catch {
        /* 审计落盘失败不回传前端 */
        void 0;
      }
    }

    function appendLog(line: string): void {
      try {
        appendFileSync(outLog, `${new Date().toISOString()} ${line}\n`, 'utf8');
      } catch {
        /* 日志失败不阻断主路径 */
        void 0;
      }
    }

    /**
     * 解析当前存活实例的 web 票据（每次请求现读，不缓存；票据随重启变）。
     *
     * 调研结论（见 README「token 落点」）：DSH web 的 launch token 是进程内随机字节，
     * 不落盘、不写环境变量、无本地元数据端点回吐；唯一持久化副本是 start.bat 重定向
     * 到 `logs/vivian-web-<时间戳>.log` 的 `dsh web: <url>?token=...` 行。
     * 新鲜度对齐：带 `[exit]` 行的是已退出实例，其旧票据一律不采用；候选按文件名
     * 时间戳倒序，取第一份「未退出 + URL 主机/端口与配置一致 + 票据长度合法」的日志。
     * 解析结果绝不写进 out.log / last-error，也不单独回吐票据字段。
     */
    /**
     * 挑出当前存活实例对应的 web 日志（唯一一套选文件规则，票据解析与日志回显共用）：
     * 倒序 → 跳过含 `[exit]` 的已退出实例 → 校验 URL 端口 / 主机与配置一致。
     * dirOk=false 表示 logs 目录不可读；hit=null 表示没有合格候选。
     */
    function pickCandidateLog(man: VivianManifest): { dirOk: boolean; hit: { name: string; full: string; raw: string } | null } {
      let entries: string[] = [];
      try {
        entries = readdirSync(path.join(vivianRoot, 'logs'));
      } catch {
        return { dirOk: false, hit: null };
      }
      const candidates = entries
        .filter((n) => /^vivian-web-.*\.log$/i.test(n))
        .sort((a, b) => (a < b ? 1 : -1));
      for (const name of candidates) {
        const full = path.join(vivianRoot, 'logs', name);
        let raw = '';
        try {
          raw = readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (/\[exit\]/.test(raw)) continue; // 已退出实例的旧票据不采用
        const m = raw.match(/dsh web:\s*(https?:\/\/\S+)/i);
        if (!m) continue;
        let printed: URL;
        try {
          printed = new URL(m[1]);
        } catch {
          continue;
        }
        if (printed.port !== String(man.service.port)) continue;
        const hostOk = printed.hostname === man.service.bind || printed.hostname === 'localhost';
        if (!hostOk) continue;
        return { dirOk: true, hit: { name, full, raw } };
      }
      return { dirOk: true, hit: null };
    }

    function resolveSurface(man: VivianManifest): SurfaceResolution {
      const baseUrl = man.surface.url || `http://${man.service.bind}:${man.service.port}${man.service.healthPath}`;
      const fallback: SurfaceResolution = { url: baseUrl, baseUrl, tokenSource: 'none', reason: null };
      const picked = pickCandidateLog(man);
      if (!picked.dirOk) return { ...fallback, reason: 'logs 目录不可读，无法解析 web 票据' };
      if (!picked.hit) return { ...fallback, reason: '未找到存活实例对应的 dsh web 票据（日志无有效 token 行）' };
      const m = picked.hit.raw.match(/dsh web:\s*(https?:\/\/\S+)/i);
      if (!m) return { ...fallback, reason: '未找到存活实例对应的 dsh web 票据（日志无有效 token 行）' };
      let printed: URL;
      try {
        printed = new URL(m[1]);
      } catch {
        return { ...fallback, reason: '未找到存活实例对应的 dsh web 票据（日志无有效 token 行）' };
      }
      const token = printed.searchParams.get('token');
      if (!token || token.length < 20) {
        return { ...fallback, reason: '未找到存活实例对应的 dsh web 票据（日志无有效 token 行）' };
      }
      const url = new URL(baseUrl);
      url.searchParams.set('token', token);
      return { url: url.href, baseUrl, tokenSource: 'stdout-log', reason: null };
    }

    /**
     * 三重归属校验（按她 dsh-cli 进程的真实命令行形状）：
     *  ① 端口：仅取 findListenerPids(port) 解析出的监听者，不按映像名模糊匹配；
     *  ② 命令行命中仓库内隔离运行时 `dsh\resources\runtime\cli`（不是桌面版安装目录）；
     *  ③ 命令行同时命中 `--profile vivian` 与 `--port <manifest.port>`；本插件记录 pid 判 managed。
     * 任一不满足 → foreign / unresolved，调用方拒绝动刀。
     * 注：监听器命令行不内嵌 DSH_HOME 路径（环境变量注入），故不把 home 路径作为归属腿；
     * 桌面版映像名同为 DeepSeek Harness.exe，但运行目录在 `J:\AI works\AGENTS\DSH DESK\`，
     * 不含仓库 dsh 运行时路径，也不带 `--profile vivian --port 3220`，三腿均不命中。
     */
    async function assessOwnership(pid: number, manifest: VivianManifest, recorded: number | null): Promise<Ownership> {
      if (recorded === pid && (await isProcessAlive(pid))) {
        return { verdict: 'managed', reasons: ['pid 与 pidFile / 本插件记录一致'] };
      }
      const cmd = await getCmdline(pid);
      if (!cmd) return { verdict: 'unresolved', reasons: ['命令行读取为空，无法归属'] };
      const repoRoot = path.resolve(vivianRoot, '..');
      const expectedProfile = manifest.profileId ?? 'vivian';
      // W242：统一走 assessOwnershipCheck，兼容桌面版 Harness / 仓库隔离运行时两种命令行形状。
      const check = assessOwnershipCheck({
        pid,
        commandLine: cmd,
        repoRoot,
        expectedProfile,
        port: manifest.service.port,
        recordedPid: recorded,
      });
      if (check.ownership === 'owned') return { verdict: 'matched', reasons: [check.reason] };
      if (check.ownership === 'foreign') return { verdict: 'foreign', reasons: [check.reason] };
      return { verdict: 'unresolved', reasons: [check.reason] };
    }

    async function aliveBusyPids(port: number): Promise<number[]> {
      const busy = await findListenerPids(port);
      const out: number[] = [];
      for (const p of busy) if (await isProcessAlive(p)) out.push(p);
      return out;
    }

    async function waitPortFree(port: number, timeoutMs: number): Promise<boolean> {
      // W242：轮询期只跑轻量 TCP probe，末次才查一次监听 PID，避免每 200ms 派生 netstat.exe。
      const res = await waitPortFreeProbe(port, timeoutMs, {
        findListeningPid: async (p: number) => {
          const list = await findListenerPids(p);
          return list.length > 0 ? list[0] : null;
        },
      });
      return res.free;
    }

    function buildEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.Path;
      for (const [k, v] of Object.entries(extra)) env[k] = v;
      return env;
    }

    /** 把相对 cmd 段拼成绝对路径；bat/cmd 走 cmd.exe 解释执行。 */
    function resolveCmd(segments: string[]): { interpreter: string; script: string; args: string[]; bat: boolean } | { error: string } {
      if (segments.length === 0) return { error: 'cmd 段为空' };
      const script = path.join(vivianRoot, ...segments);
      const ext = path.extname(script).toLowerCase();
      if (ext === '.bat' || ext === '.cmd') {
        const comSpec = process.env.ComSpec || 'cmd.exe';
        // bat 作为 /c 参数交给 cmd.exe；script 字段仅用于存在性检查，不进命令行（避免重复拼接路径）。
        return { interpreter: comSpec, script, args: ['/d', '/c', script], bat: true };
      }
      return { interpreter: script, script, args: [], bat: false };
    }

    async function doStart(): Promise<OpResult> {
      const t0 = Date.now();
      const manRes = readManifest();
      if (!manRes.ok) {
        return { ok: false, action: 'start', pid: null, elapsedMs: 0, error: 'manifest_missing', detail: manRes.reason };
      }
      const man = manRes.manifest;
      const port = man.service.port;

      const cmdRes = resolveCmd(man.service.startCmd);
      if ('error' in cmdRes) return { ok: false, action: 'start', pid: null, elapsedMs: Date.now() - t0, error: 'entry_invalid', detail: cmdRes.error };
      if (!existsSync(cmdRes.script)) {
        return { ok: false, action: 'start', pid: null, elapsedMs: Date.now() - t0, error: 'entry_missing', detail: `启动入口不存在：${path.relative(vivianRoot, cmdRes.script)}` };
      }

      const probe = await probeTarget(man.service.bind, port, man.service.healthPath, man.surface.url);
      if (probe.running) {
        return { ok: true, action: 'start', pid: await findListenerPid(port), elapsedMs: 0, already: true };
      }

      // 端口被占：归属判定。外来进程拒绝拉起；同归属但 HTTP 未就绪也不再 spawn，防撞端口。
      const busy = await aliveBusyPids(port);
      if (busy.length > 0) {
        const assess = await assessOwnership(busy[0], man, recordedPid(man));
        if (assess.verdict === 'foreign' || assess.verdict === 'unresolved') {
          return {
            ok: false, action: 'start', pid: busy[0], elapsedMs: Date.now() - t0,
            error: 'port_busy_foreign', detail: assess.reasons.join('；'),
          };
        }
        return {
          ok: false, action: 'start', pid: busy[0], elapsedMs: Date.now() - t0,
          error: 'port_busy_same', detail: '端口已被同归属进程占用但 HTTP 未就绪，请先停止或重启。',
        };
      }

      const child = spawnHiddenWrap(cmdRes.interpreter, cmdRes.bat ? '' : cmdRes.script, cmdRes.args, {
        tag: 'vivian',
        cwd: vivianRoot,
        env: buildEnv({ TARS_REPO_ROOT: path.resolve(vivianRoot, '..') }),
        logFile: outLog,
        breakawayFromJob: true,
      });
      const pid = typeof child.pid === 'number' ? child.pid : null;
      if (pid !== null) writeJsonFile(pidFile, { pid, startedAt: new Date().toISOString(), source: 'managed' });
      appendLog(`start spawn pid=${pid ?? '-'} cmd=${man.service.startCmd.join(' ')}`);

      const up = await waitPortUp(port, START_TIMEOUT_MS);
      const elapsedMs = Date.now() - t0;
      if (up) {
        // 记录 pid 以端口监听者为准（spawn 出来的 cmd.exe 只是包装进程）；取不到再退回包装 pid。
        const listener = await findListenerPid(port);
        const ownerPid = listener ?? pid;
        if (listener !== null) writeJsonFile(pidFile, { pid: listener, startedAt: new Date().toISOString(), source: 'managed', wrapperPid: pid });
        const re = await waitProbeReady(man.service.bind, port, man.service.healthPath, man.surface.url, START_TIMEOUT_MS);
        if (re.running) return { ok: true, action: 'start', pid: ownerPid, elapsedMs };
        return {
          ok: false, action: 'start', pid: ownerPid, elapsedMs, error: 'start_timeout',
          detail: `端口已监听但 HTTP 未就绪：${re.lastError ?? `HTTP ${re.httpStatus}`}`,
        };
      }
      return { ok: false, action: 'start', pid, elapsedMs, error: 'start_timeout', detail: '等待端口 LISTEN 超时' };
    }

    async function doStop(): Promise<OpResult> {
      const t0 = Date.now();
      const manRes = readManifest();
      if (!manRes.ok) {
        return { ok: false, action: 'stop', pid: null, elapsedMs: 0, error: 'manifest_missing', detail: manRes.reason };
      }
      const man = manRes.manifest;
      const port = man.service.port;

      const busy = await aliveBusyPids(port);
      if (busy.length === 0) return { ok: true, action: 'stop', pid: null, elapsedMs: 0, already: true };

      const recorded = recordedPid(man);
      // 任一 pid 归属不通过 → 整体拒绝，不先杀后查。
      for (const pid of busy) {
        const assess = await assessOwnership(pid, man, recorded);
        if (assess.verdict === 'foreign' || assess.verdict === 'unresolved') {
          return {
            ok: false, action: 'stop', pid, elapsedMs: Date.now() - t0,
            error: assess.verdict === 'foreign' ? 'foreign_owner' : 'owner_unresolved',
            detail: assess.reasons.join('；'),
          };
        }
      }

      // W242：停止顺序改为「快照子孙 → 停根 → 清理孤儿」。
      // MCP 子进程（snowluma / web-search-safe / bilibili-mcp）在主进程退出后会变成孤儿，
      // 且其命令行不带 --profile/--port，旧 killTree 护栏会把它们全部 skip 留下。
      const rootPid = busy[0];
      const rootCmd = await getCmdline(rootPid);
      const stopSegs = man.service.stopCmd && man.service.stopCmd.length > 0 ? man.service.stopCmd : ['bin', 'stop.bat'];
      const stopRes = resolveCmd(stopSegs);

      const stopRoot = async (pid: number): Promise<void> => {
        if (!('error' in stopRes) && existsSync(stopRes.script)) {
          spawnHiddenWrap(stopRes.interpreter, stopRes.bat ? '' : stopRes.script, stopRes.args, { tag: 'vivian-stop', cwd: vivianRoot, env: buildEnv({}), logFile: outLog });
          appendLog(`stop via script pids=[${busy.join(',')}] cmd=${stopSegs.join(' ')}`);
        } else {
          appendLog(`stop script 不存在，转树杀兜底 pids=[${busy.join(',')}]`);
        }
        const freed0 = await waitPortFree(port, RELEASE_TIMEOUT_MS);
        if (!freed0) {
          const guard = [
            normPath(path.join(path.resolve(vivianRoot, '..'), 'dsh', 'resources', 'runtime', 'cli')),
            `--profile ${(man.profileId ?? 'vivian').toLowerCase()}`,
            `--port ${port}`,
          ];
          const tree = await killTree(pid, { timeoutMs: STOP_TIMEOUT_MS, cmdlineKeywords: guard });
          if (!tree.ok) appendLog(`stop killTree incomplete pid=${pid}`);
        }
      };

      const seq = await executeOwnedStopSequence({
        rootPid,
        rootCmdLine: rootCmd,
        repoRoot: path.resolve(vivianRoot, '..'),
        expectedProfile: man.profileId ?? 'vivian',
        port,
        recordedPid: recorded,
        collectDescendants: collectDescendantPids,
        stopRoot,
        killDescendant: async (pid: number) => (await stopPid(pid)).stopped,
      });
      if (!seq.ok) {
        return {
          ok: false, action: 'stop', pid: rootPid, elapsedMs: Date.now() - t0,
          error: 'foreign_owner', detail: seq.ownership.reason,
        };
      }
      // 多监听者兜底：其余 pid 仍按带护栏 killTree 收尾
      for (const pid of busy.slice(1)) {
        await killTree(pid, { timeoutMs: STOP_TIMEOUT_MS, cmdlineKeywords: [`--port ${port}`] });
      }
      const freed = await waitPortFree(port, RELEASE_TIMEOUT_MS * 2);
      if (!freed) {
        return { ok: false, action: 'stop', pid: rootPid, elapsedMs: Date.now() - t0, error: 'stop_timeout', skipped: seq.killedDescendants };
      }
      clearRecordedPid();
      appendLog(`stop stopped pids=[${busy.join(',')}] killedDescendants=[${seq.killedDescendants.join(',')}]`);
      return { ok: true, action: 'stop', pid: rootPid, elapsedMs: Date.now() - t0 };
    }

    async function doRestart(): Promise<OpResult> {
      const t0 = Date.now();
      const stopRes = await doStop();
      // 旧进程没停干净 / 端口未释放，绝不再次拉起（防自锁撞端口）。
      if (!stopRes.ok) return { ...stopRes, action: 'restart' };
      const manRes = readManifest();
      const port = manRes.ok ? manRes.manifest.service.port : 3220;
      const freed = await waitPortFree(port, RELEASE_TIMEOUT_MS);
      if (!freed) {
        return { ok: false, action: 'restart', pid: stopRes.pid, elapsedMs: Date.now() - t0, error: 'port_busy', detail: '停止后端口未释放，拒绝再次拉起' };
      }
      await sleep(300);
      const startRes = await doStart();
      // 停止已成功、再起失败：服务安全停在「已停止」态，不报半死状态。
      return { ...startRes, action: 'restart' };
    }

    const statusHandler = async (_req: IncomingMessage, res: ServerResponse) => {
      try {
        const manRes = readManifest();
        if (!manRes.ok) {
          ctx.json(res, 200, {
            ok: true, running: false, state: 'stopped', reloading: false, degraded: false, degradedReason: null,
            authGated: false, httpStatus: null, pid: null, uptimeMs: null,
            latencyMs: null, lastError: null, manifestConfigured: false,
            configError: manRes.reason,
            target: { host: '127.0.0.1', port: null, url: null, healthPath: '/' },
            embed: { known: false, allowed: null, xFrameOptions: null, cspFrameAncestors: null, reason: 'manifest_missing' },
            agentName: null,
            probedAt: localNow(),
            statusMeta: buildFriendlyStatusMeta({ running: false, state: 'stopped', configError: manRes.reason }),
          });
          return;
        }
        const man = manRes.manifest;
        const probe = await probeTarget(man.service.bind, man.service.port, man.service.healthPath, man.surface.url);
        const pid = probe.running ? await findListenerPid(man.service.port) : null;
        const targetUrl = man.surface.url || `http://${man.service.bind}:${man.service.port}${man.service.healthPath}`;
        const surf = resolveSurface(man);
        const agentName = resolveAgentName(vivianRoot, man.profileId);
        ctx.json(res, 200, {
          ok: true,
          agentName,
          running: probe.running,
          state: probe.state,
          reloading: probe.reloading,
          degraded: probe.degraded,
          degradedReason: probe.degradedReason,
          authGated: probe.authGated,
          httpStatus: probe.httpStatus,
          pid,
          uptimeMs: null,
          latencyMs: probe.latencyMs,
          lastError: probe.lastError,
          target: { host: man.service.bind, port: man.service.port, url: targetUrl, healthPath: man.service.healthPath },
          embed: probe.embed,
          surface: { mode: man.surface.mode, url: surf.url, baseUrl: surf.baseUrl, tokenSource: surf.tokenSource, reason: surf.reason },
          manifestConfigured: true,
          configError: null,
          capabilities: man.capabilities,
          probedAt: localNow(),
          statusMeta: buildFriendlyStatusMeta(probe),
        });
      } catch (err) {
        ctx.json(res, 200, {
          ok: false, running: false, state: 'stopped', reloading: false, degraded: false, degradedReason: null,
          error: 'status 采集失败',
          detail: (err as Error).message || String(err),
          statusMeta: buildFriendlyStatusMeta({ error: (err as Error)?.message || String(err) }),
        });
      }
    };

    /**
     * 只读 surface 路由：每次请求现读票据并回带 iframe 地址。
     * url 可带 token query（iframe src 用）；不单独回吐票据字段，不进日志明文。
     */
    const surfaceHandler = async (_req: IncomingMessage, res: ServerResponse) => {
      try {
        const manRes = readManifest();
        if (!manRes.ok) {
          ctx.json(res, 200, {
            ok: false, configured: false, url: null, baseUrl: null,
            authGated: false, running: false, tokenSource: 'none', reason: manRes.reason,
          });
          return;
        }
        const man = manRes.manifest;
        const probe = await probeTarget(man.service.bind, man.service.port, man.service.healthPath, man.surface.url);
        const surf = resolveSurface(man);
        ctx.json(res, 200, {
          ok: true,
          configured: true,
          running: probe.running,
          authGated: probe.authGated,
          httpStatus: probe.httpStatus,
          url: surf.url,
          baseUrl: surf.baseUrl,
          tokenSource: surf.tokenSource,
          reason: surf.reason,
          embed: probe.embed,
        });
      } catch (err) {
        ctx.json(res, 200, {
          ok: false, error: 'surface 采集失败',
          detail: (err as Error).message || String(err),
        });
      }
    };

    /** lines 参数夹取：1..500，缺省 200；非数字回落默认。 */
    function clampLogLines(query: URLSearchParams | undefined): number {
      const raw = query ? query.get('lines') : null;
      const n = Number.parseInt(raw ?? '', 10);
      if (!Number.isFinite(n)) return 200;
      return Math.min(500, Math.max(1, n));
    }

    /**
     * 日志脱敏（红线）：
     *  - 含 `token=` / `?token=` 的行整行丢弃（首行 web URL 票据行首选整行不回传）；
     *  - Bearer / sk- / gwh_ / gwk_live_ 凭据段替换为 ***；
     *  - 只读不轮转、不清空；返回体任何位置不得出现票据串。
     * 规则真源是模块顶层的 SECRET_REDACT（会话记录共用同一套）。
     */
    function sanitizeLogLines(raw: string): string[] {
      return raw
        .split(/\r?\n/)
        .map((l) => l.replace(/\s+$/, ''))
        .filter((l) => l.length > 0)
        .filter((l) => !/\btoken=|\?token=/i.test(l))
        .map((l) => {
          let out = l;
          for (const [re, rep] of SECRET_REDACT) out = out.replace(re, rep);
          return out;
        })
        .filter((l) => l.length > 0);
    }

    /**
     * 只读日志路由：读最新一份存活实例 web 日志尾部 N 行，脱敏后回传。
     * 选文件规则复用 pickCandidateLog（与票据解析同一套）；失败 / 无文件 / 空态回结构化原因，不抛异常。
     */
    const logHandler = async (_req: IncomingMessage, res: ServerResponse, query: URLSearchParams) => {
      try {
        const manRes = readManifest();
        if (!manRes.ok) {
          ctx.json(res, 200, { ok: false, reason: 'manifest_missing', lines: [], count: 0 });
          return;
        }
        const man = manRes.manifest;
        const requested = clampLogLines(query);
        const picked = pickCandidateLog(man);
        if (!picked.dirOk) {
          ctx.json(res, 200, { ok: false, reason: 'dir-unreadable', lines: [], count: 0 });
          return;
        }
        if (!picked.hit) {
          ctx.json(res, 200, { ok: false, reason: 'no-file', lines: [], count: 0 });
          return;
        }
        const sanitized = sanitizeLogLines(picked.hit.raw);
        if (sanitized.length === 0) {
          ctx.json(res, 200, { ok: false, reason: 'empty', source: picked.hit.name, lines: [], count: 0 });
          return;
        }
        const tail = sanitized.slice(-requested);
        ctx.json(res, 200, {
          ok: true,
          reason: null,
          source: picked.hit.name,
          lines: tail,
          count: tail.length,
          requested,
          probedAt: localNow(),
        });
      } catch (err) {
        ctx.json(res, 200, { ok: false, reason: 'read_failed', detail: (err as Error).message || String(err), lines: [], count: 0 });
      }
    };

    /**
     * 会话流（只读）：多帧追加式 zstd 按魔数拆帧 → 逐帧解压 → 合并解析。
     * 会话目录只读；不轮转、不写回；尾帧不完整则该段 try/catch 跳过，接口不 500。
     */
    const SESSIONS_DIR = path.resolve(vivianRoot, 'home', 'sessions');
    const SESSION_MAGIC = Buffer.from([0x28, 0xB5, 0x2F, 0xFD]);

    interface SessionFile { id: string; file: string; mtimeMs: number; size: number }

    function listSessionFiles(): SessionFile[] {
      const out: SessionFile[] = [];
    let wsDirs: string[] = [];
      try {
        wsDirs = readdirSync(SESSIONS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch {
        return out;
      }
      for (const ws of wsDirs) {
        const wd = path.join(SESSIONS_DIR, ws);
        let sessDirs: string[] = [];
        try {
          sessDirs = readdirSync(wd, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
        } catch {
          continue;
        }
        for (const sd of sessDirs) {
          const file = path.join(wd, sd, 'session.v4.jsonl.zstd');
          try {
            const st = statSync(file);
            out.push({ id: sd, file, mtimeMs: st.mtimeMs, size: st.size });
          } catch {
            /* 缺文件跳过 */
            void 0;
          }
        }
      }
      return out;
    }

    function decompressSession(file: string): string {
      const raw = readFileSync(file);
      const offs: number[] = [];
      let i = 0;
      for (;;) {
        const p = raw.indexOf(SESSION_MAGIC, i);
        if (p < 0) break;
        offs.push(p);
        i = p + 4;
      }
      const parts: Buffer[] = [];
      for (let k = 0; k < offs.length; k++) {
        const start = offs[k];
        const end = k + 1 < offs.length ? offs[k + 1] : raw.length;
        try {
          parts.push(zstdDecompressSync(raw.subarray(start, end)));
        } catch {
          /* 不完整尾帧 / 坏帧跳过 */
          void 0;
        }
      }
      return Buffer.concat(parts).toString('utf8');
    }

    // 会话文本的脱敏 / 指标 / 解析全部走模块顶层纯函数（contentText、sanitizeSessionText、
    // textMetrics、sanitizeArguments、parseSessionRecords），此处不再保留闭包副本。

    const sessionHandler = async (_req: IncomingMessage, res: ServerResponse, query: URLSearchParams) => {
      try {
        const manRes = readManifest();
        if (!manRes.ok) {
          ctx.json(res, 200, { ok: false, reason: 'manifest_missing', records: [], count: 0 });
          return;
        }
        const sessionId = (query.get('session') || 'latest').trim() || 'latest';
        const files = listSessionFiles();
        if (files.length === 0) {
          ctx.json(res, 200, { ok: false, reason: 'no-session', sessionId: null, title: null, records: [], count: 0 });
          return;
        }
        const picked = sessionId === 'latest'
          ? files.slice().sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
          : files.find((f) => f.id === sessionId) || null;
        if (!picked) {
          ctx.json(res, 200, { ok: false, reason: 'session-not-found', sessionId, records: [], count: 0 });
          return;
        }
        let text: string;
        try {
          text = decompressSession(picked.file);
        } catch {
          ctx.json(res, 200, { ok: false, reason: 'read_failed', sessionId: picked.id, records: [], count: 0 });
          return;
        }
        const { records, title, parseFail } = parseSessionRecords(text);
        const afterSession = (query.get('afterSession') || '').trim();
        const afterSeqRaw = query.get('afterSeq');
        const afterSeqN = Number.isFinite(Number.parseInt(afterSeqRaw ?? '', 10)) ? Number.parseInt(afterSeqRaw ?? '', 10) : -1;
        const limitRaw = query.get('limit');
        const limitN = Number.parseInt(limitRaw ?? '', 10);
        const limit = Number.isFinite(limitN) ? Math.min(500, Math.max(1, limitN)) : 200;
        const sourceRaw = (query.get('source') || 'all').trim().toLowerCase();
        if (!SESSION_SOURCE_FILTERS.includes(sourceRaw)) {
          ctx.json(res, 400, { ok: false, error: 'bad_source', allowed: [...SESSION_SOURCE_FILTERS] });
          return;
        }
        const sourceFilter = sourceRaw === '' ? 'all' : sourceRaw;
        const sameSession = !afterSession || afterSession === picked.id;
        const seqFiltered = sameSession && afterSeqN >= 0 ? records.filter((r) => r.seq > afterSeqN) : records;
        // 标注来源：仅追加 source 字段，既有字段与结构逐字段保留（向后兼容硬要求）。
        const tagged = seqFiltered.map((r) => ({ ...r, source: classifySessionSource(r) }));
        const sources: Record<SessionSource, number> = { 'qq-private': 0, 'console-chat': 0, 'console-watch': 0, unknown: 0 };
        for (const r of tagged) sources[r.source] += 1;
        // 来源过滤在 afterSeq 游标之后、slice(-limit) 之前，保证 count 与返回条数自洽。
        const sourceFiltered = sourceFilter === 'all' ? tagged : tagged.filter((r) => r.source === sourceFilter);
        const filtered = sourceFiltered.slice(-limit);
        ctx.json(res, 200, {
          ok: true,
          sessionId: picked.id,
          title,
          updatedAt: new Date(picked.mtimeMs).toISOString(),
          count: filtered.length,
          parseFail,
          sources,
          records: filtered,
        });
      } catch (err) {
        ctx.json(res, 200, { ok: false, reason: 'read_failed', detail: (err as Error).message || String(err), records: [], count: 0 });
      }
    };

    const serviceHandler = async (req: IncomingMessage, res: ServerResponse) => {
      await handleWrite(req, res, {
        pluginId: PLUGIN_ID,
        tokenFamily: TOKEN_FAMILY,
        allowedActions: [...ALLOWED_ACTIONS],
        actionFrom: 'pathTail',
        handler: async ({ action, body }) => {
          const bodyActionRaw = typeof body.action === 'string' ? body.action.trim() : '';
          if (bodyActionRaw !== '' && !(ALLOWED_ACTIONS as readonly string[]).includes(bodyActionRaw)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_action', action: body.action, allowed: [...ALLOWED_ACTIONS] });
            return;
          }
          const normalized = (ALLOWED_ACTIONS as readonly string[]).includes(action) ? (action as ServiceAction) : null;
          if (normalized === null) {
            ctx.json(res, 400, { ok: false, error: 'action_not_allowed' });
            return;
          }

          // W242：同一时刻只允许一个生命周期动作在飞；并发命中直接 409 op_in_flight。
          const flightRes = await lifecycleFlight.run(normalized, () =>
            normalized === 'start' ? doStart() : normalized === 'stop' ? doStop() : doRestart(),
          );
          if ('status' in flightRes && (flightRes as SingleFlightConflict).status === 409) {
            const clash = flightRes as SingleFlightConflict;
            recordError('op_in_flight', `${clash.op} 仍在进行中（${clash.startedAt}）`);
            ctx.json(res, 409, { ok: false, error: 'op_in_flight', op: clash.op, startedAt: clash.startedAt });
            return;
          }
          const result = flightRes as OpResult;

          if (!result.ok) {
            const status = result.error === 'manifest_missing' || result.error === 'entry_invalid' || result.error === 'entry_missing' ? 503
              : result.error === 'foreign_owner' || result.error === 'port_busy_foreign' ? 409
              : 502;
            recordError(result.error || 'op_failed', result.detail || '');
            ctx.json(res, status, { ok: false, ...result });
            return;
          }
          ctx.json(res, 200, { ok: true, ...result });
        },
      });
    };

    ctx.addRoute('GET', '/api/vivian/status', statusHandler, { readOnly: true, timeoutMs: 8000 });
    ctx.addRoute('GET', '/api/vivian/surface', surfaceHandler, { readOnly: true, timeoutMs: 8000 });
    ctx.addRoute('GET', '/api/vivian/log', logHandler, { readOnly: true, timeoutMs: 8000 });
    ctx.addRoute('GET', '/api/vivian/session', sessionHandler, { readOnly: true, timeoutMs: 8000 });
    // W230-B：BiliContext 水位只读快照（离线即零值，绝不抛错到面板）。
    ctx.addRoute('GET', '/api/vivian/bili-status', async (_req, res) => {
      ctx.json(res, 200, await fetchBiliStatusSnapshot());
    }, { readOnly: true, timeoutMs: 2500 });
    // W242：冷启 DSH 实测 40–60s，旧 30s 会在成功前先超时；start/restart 提到 65s，stop 45s。
    ctx.addRoute('POST', '/api/vivian/start', serviceHandler, { readOnly: false, timeoutMs: 65_000, delegateTokenGate: true });
    ctx.addRoute('POST', '/api/vivian/stop', serviceHandler, { readOnly: false, timeoutMs: 45_000, delegateTokenGate: true });
    ctx.addRoute('POST', '/api/vivian/restart', serviceHandler, { readOnly: false, timeoutMs: 65_000, delegateTokenGate: true });

    const rotateRoomsHandler = async (req: IncomingMessage, res: ServerResponse) => {
      await handleWrite(req, res, {
        pluginId: PLUGIN_ID,
        tokenFamily: TOKEN_FAMILY,
        allowedActions: ['rotate-rooms'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const manifestResult = readManifest();
          const svc = manifestResult?.ok ? manifestResult.manifest?.service : undefined;
          const bind = typeof svc?.bind === 'string' && svc.bind.trim() ? svc.bind.trim() : '127.0.0.1';
          const port = typeof svc?.port === 'number' && Number.isInteger(svc.port) && svc.port > 0 ? svc.port : 3220;

          const bodyObj = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
          const force = bodyObj?.onlyOverLimit === false || bodyObj?.force === true;
          const includeMaster = bodyObj?.includeMaster === true;
          const tokenThreshold = typeof bodyObj?.tokenThreshold === 'number' && Number.isFinite(bodyObj.tokenThreshold) && bodyObj.tokenThreshold >= 0
            ? bodyObj.tokenThreshold
            : undefined;
          const roomKey = typeof bodyObj?.roomKey === 'string' && bodyObj.roomKey.trim() ? bodyObj.roomKey.trim() : undefined;
          const forwardBody = {
            ...(roomKey ? { roomKey } : {}),
            force,
            ...(includeMaster ? { includeMaster: true } : {}),
            ...(tokenThreshold !== undefined ? { tokenThreshold } : {}),
          };

          try {
            const upstreamRes = await fetch(`http://${bind}:${port}/api/vivian/rotate-rooms`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                host: `127.0.0.1:${port}`,
              },
              body: JSON.stringify(forwardBody),
              signal: AbortSignal.timeout(8000),
            });
            const rawText = await upstreamRes.text();
            let data: Record<string, unknown> | null = null;
            if (rawText) {
              try {
                const parsed: unknown = JSON.parse(rawText);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  data = parsed as Record<string, unknown>;
                }
              } catch {
                data = null;
              }
            }
            if (!upstreamRes.ok || !data || data.ok !== true) {
              const detail =
                (data && typeof data.detail === 'string' && data.detail) ||
                (data && typeof data.error === 'string' && data.error) ||
                (rawText ? rawText.slice(0, 300) : `HTTP ${upstreamRes.status}`);
              ctx.json(res, 502, {
                ok: false,
                error: 'rotate_failed',
                detail,
              });
              return;
            }
            const rotated = Array.isArray(data.rotated) ? [...data.rotated] : [];
            const skipped = Array.isArray(data.skipped) ? [...data.skipped] : [];
            let bridgeMaster: BridgeMasterRotationSummary | null = null;
            if (includeMaster && !roomKey) {
              bridgeMaster = await rotateBridgeMasterSessions();
              rotated.push(...bridgeMaster.rotated);
              skipped.push(...bridgeMaster.skipped);
            }
            ctx.json(res, 200, {
              ok: true,
              rotated,
              skipped,
              rotatedCount: rotated.length,
              ...(bridgeMaster ? {
                bridgeMasterRotated: bridgeMaster.rotated.length,
                bridgeMasterSkipped: bridgeMaster.skipped.length,
                ...(bridgeMaster.error ? { bridgeMasterError: bridgeMaster.error } : {}),
              } : {}),
            });
            return;
          } catch (err: unknown) {
            const detail = err instanceof Error ? err.message : String(err);
            ctx.json(res, 502, {
              ok: false,
              error: 'rotate_failed',
              detail,
            });
            return;
          }
        },
      });
    };

    ctx.addRoute('POST', '/api/vivian/rotate-rooms', rotateRoomsHandler, { readOnly: false, timeoutMs: 12_000, delegateTokenGate: true });

    // W248-C：VIVIAN 全本地化接管状态与手动切换（仅人工触发切换，默认云端优先）。
    const monitor = createBrainRouteMonitor({}, (detail) => ctx.log('warn', detail));
    monitor.refresh();
    ctx.addRoute('GET', '/api/vivian/brain-route', async (_req, res) => {
      const status = await monitor.read();
      if (!res.writableEnded && !res.destroyed) ctx.json(res, 200, { ok: true, ...status });
    }, { readOnly: true, timeoutMs: 3000 });

    ctx.addRoute('POST', '/api/vivian/brain-route', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: PLUGIN_ID,
        tokenFamily: TOKEN_FAMILY,
        allowedActions: ['brain-route'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          let mode: 'cloud' | 'cloud_merged' | 'local_lmc' | 'local_split' | null = null;
          if (obj.mode === 'local_lmc' || obj.mode === 'local_split' || obj.mode === 'cloud' || obj.mode === 'cloud_merged') {
            mode = obj.mode;
          } else if (obj.source === 'cloud' || obj.source === 'local') {
            const split = obj.split !== false;
            mode = obj.source === 'local'
              ? (split ? 'local_split' : 'local_lmc')
              : (split ? 'cloud' : 'cloud_merged');
          }
          if (!mode) {
            ctx.json(res, 400, { ok: false, error: 'invalid_mode', detail: 'mode 必须为 cloud、cloud_merged、local_lmc 或 local_split' });
            return;
          }
          const result = await switchBrainRoute(mode, {}, { reason: `manual_ui_${mode}` });
          if (!result.ok) {
            ctx.json(res, 409, result);
            return;
          }
          ctx.json(res, 200, result);
        },
      });
    }, { readOnly: false, timeoutMs: 35_000, delegateTokenGate: true });

    // 内部回环熔断兜底上报：仅允许从 LOCAL_LMC_ACTIVE 降级回 CLOUD_FALLBACK_LATCHED（绝不能反向切本地）。
    ctx.addRoute('POST', '/api/vivian/brain-route/fallback', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      let reason = 'lmc_connection_failed';
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (typeof parsed.reason === 'string' && parsed.reason.trim()) reason = parsed.reason.trim().slice(0, 120);
      } catch {}
      const out = await handleLmcFailureFallback(reason);
      ctx.json(res, out.error ? 409 : 200, { ok: !out.error, ...out });
    }, { readOnly: false, timeoutMs: 6000 });
    return monitor.dispose;
  },
};
