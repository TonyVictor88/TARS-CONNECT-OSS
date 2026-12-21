/**
 * tts-ops · Breeze TTS 9881 引擎启停领域模块（插件侧唯一进程动刀点）
 *
 * 职责：
 *  - 端口归属判定：只认「端口监听者 + 命令行命中 breeze_infer.api + 目标端口」的进程；
 *  - start / stop / restart 编排：启动走 tts-guard.ps1（与 start-infer-9881.bat 参数一致），
 *    停止走 killTree（带命令行护栏），重启 = 停 → 等端口释放 → 起；
 *  - 单飞互斥：同一时刻只允许一个启停动作，并发请求回 op_in_flight；
 *  - 状态只读：findListenerPids + getCmdline + /health，不回传任何敏感配置。
 *
 * 安全边界：
 *  - endpoint 只接受回环主机（127.0.0.1 / localhost），端口由 endpoint 解析；
 *  - 杀进程前一律过归属校验；外来进程（含 9883 / 9882）绝不误杀；
 *  - PowerShell 子进程 windowsHide，参数全部来自本文件常量与整数端口，不拼用户文本；
 *  - 本模块不碰 HTTP 鉴权（token 校验在 write-gate）。
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  findListenerPids,
  getCmdline,
  isProcessAlive,
  killTree,
} from './proc.ts';
import { pickBestFitGpu, type GpuMem } from './gpu-picker.ts';
import { SETTINGS_FILE } from '../../config.ts';

const DEFAULT_ENDPOINT = 'http://127.0.0.1:9881';
const DEFAULT_PORT = 9881;
/** 仓外第三方件（E:\APPS\tts-launch）：启动守卫 ps1 / 锁目录，可用 TARS_TTS_GUARD_PS1 / TARS_TTS_LOCK_DIR 覆盖。 */
const GUARD_PS1 = process.env.TARS_TTS_GUARD_PS1 || 'E:\\APPS\\tts-launch\\tts-guard.ps1';
const LOCK_DIR = process.env.TARS_TTS_LOCK_DIR || 'E:\\APPS\\tts-launch\\.locks';
const PS_EXE =
  process.env.TARS_PWSH || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
/** 仓外第三方件（E:\APPS\BreezeTTS2）：与 start-infer-9881.bat 对齐的引擎参数（模型 / 工作目录 / 日志 / 解释器），可用 env 覆盖。 */
const ENGINE_WORKDIR = process.env.TARS_TTS_ENGINE_WORKDIR || 'E:\\APPS\\BreezeTTS2\\breeze-tts';
const ENGINE_PY = process.env.TARS_TTS_ENGINE_PY || 'E:\\APPS\\BreezeTTS2\\.venv\\Scripts\\python.exe';
const ENGINE_LOG = process.env.TARS_TTS_ENGINE_LOG || 'E:\\APPS\\BreezeTTS2\\runs\\api_server.log';
const ENGINE_MODEL = process.env.TARS_TTS_ENGINE_MODEL || 'E:\\APPS\\BreezeTTS2\\runs\\r4-000500';
/** 守卫自身轮询 180s；外层多留 20s 余量后杀掉 PowerShell。 */
const GUARD_TIMEOUT_SEC = 180;
const GUARD_KILL_MS = (GUARD_TIMEOUT_SEC + 20) * 1000;

/* ---------- TTS 选卡（best-fit：优先占用余量最小但放得下的卡） ---------- */
/** 放得下的门限（MiB）。实测 TTS 峰值约 7579 MiB，默认留余量到 9000。 */
const GPU_NEED_MIB = Number(process.env.TARS_TTS_GPU_NEED_MIB || 9000);

/** 模块级：最近一次选卡说明，供 start 成功时回给面板（便于验收，不涉敏感信息）。 */
let lastGpuNote = '';

const HEALTH_TIMEOUT_MS = 1500;
const STOP_TIMEOUT_MS = 15_000;
const RELEASE_TIMEOUT_MS = 5_000;
/** 禁止模糊匹配的邻居：9883（另一 TTS 引擎实例）/ 9882（workbench）。 */
const OTHER_PORTS = [9882, 9883];

export type TtsOwnership = 'idle' | 'owned' | 'foreign' | 'unresolved';
export type TtsOpAction = 'start' | 'stop' | 'restart';

export type TtsServiceStatus = {
  ok: boolean;
  running: boolean;
  ready: boolean;
  port: number | null;
  pid: number | null;
  owned: boolean;
  ownership: TtsOwnership;
  endpoint: string;
  detail: string;
  lanOpen: boolean;
  configuredHost: '127.0.0.1' | '0.0.0.0';
  boundHost: string | null;
  needsRestart: boolean;
  error?: string;
};

export type TtsOpResult = {
  ok: boolean;
  action: TtsOpAction;
  pid: number | null;
  elapsedMs: number;
  already?: boolean;
  error?: string;
  detail?: string;
};

type Target = { endpoint: string; port: number };

/* ------------------------------------------------------------------ */
/* 端点解析与归属判定                                                   */
/* ------------------------------------------------------------------ */

function resolveTarget(endpoint?: string): { ok: true; target: Target } | { ok: false; detail: string } {
  const raw = (endpoint ?? '').trim() || DEFAULT_ENDPOINT;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, detail: '无法解析引擎地址：' + raw };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, detail: '引擎地址只支持 http(s)：' + raw };
  }
  const host = url.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') {
    return { ok: false, detail: '引擎地址只允许本机回环（127.0.0.1 / localhost）：' + raw };
  }
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, detail: '引擎端口不合法：' + raw };
  }
  const pathPart = url.pathname.replace(/\/+$/, '');
  return { ok: true, target: { endpoint: url.origin + pathPart, port } };
}

/**
 * 读取 `runtime/settings.json` 中的 `tts.lanOpen`。
 * 缺失、损坏、结构不符或值非布尔 true 一律安全回落 false（启停链路绝不被设置文件拖垮）。
 */
export function readTtsLanOpenSetting(): boolean {
  try {
    if (!existsSync(SETTINGS_FILE)) return false;
    let raw = readFileSync(SETTINGS_FILE, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw) as { settings?: unknown };
    if (!parsed || typeof parsed !== 'object' || !parsed.settings || typeof parsed.settings !== 'object') {
      return false;
    }
    return (parsed.settings as Record<string, unknown>)['tts.lanOpen'] === true;
  } catch {
    return false;
  }
}

/** 设置值 → 引擎绑定白名单；未传值时读当前设置。 */
export function resolveTtsBindHost(lanOpen?: boolean): '127.0.0.1' | '0.0.0.0' {
  const open = typeof lanOpen === 'boolean' ? lanOpen : readTtsLanOpenSetting();
  return open ? '0.0.0.0' : '127.0.0.1';
}

/**
 * 从引擎命令行解析 `--host <ip>` / `--host=<ip>`；缺省返回 null。
 * 只做字符串提取，不在这里做白名单校验（归属判定由 isOwnedTts9881Cmd 负责）。
 */
export function parseBoundHost(cmd: string): '127.0.0.1' | '0.0.0.0' | string | null {
  const m = String(cmd || '').match(/--host(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/i);
  const value = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  return value || null;
}

/**
 * 目标引擎命令行归属判定（小写后同时满足）：
 *  ① 含 breeze_infer.api；
 *  ② 含 `--port <port>` / `--port=<port>`（整词边界，避免 98810 串号）；
 *  ③ 不得是 9883 / 9882 邻居或无关 Python/Node（由 ①② 联合排除）。
 */
export function isOwnedTts9881Cmd(cmd: string, port: number = DEFAULT_PORT): boolean {
  const lower = String(cmd || '').toLowerCase();
  if (!lower.includes('breeze_infer.api')) return false;
  const p = Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT;
  for (const other of OTHER_PORTS) {
    if (p === other) continue;
    if (lower.includes(`--port ${other}`) || lower.includes(`--port=${other}`)) return false;
  }
  const re = new RegExp(`--port(?:=|\\s+)${p}(?=\\s|$)`);
  return re.test(lower);
}

type OwnershipAssessment = { ownership: 'owned' | 'foreign' | 'unresolved'; pid: number; detail: string };

async function assessPid(pid: number, port: number): Promise<OwnershipAssessment> {
  const cmd = await getCmdline(pid);
  if (!cmd) {
    return { ownership: 'unresolved', pid, detail: 'pid=' + String(pid) + ' 命令行读取为空，无法确认归属' };
  }
  if (isOwnedTts9881Cmd(cmd, port)) {
    return { ownership: 'owned', pid, detail: 'breeze_infer.api + --port ' + String(port) + ' 均命中' };
  }
  const brief = cmd.length > 160 ? cmd.slice(0, 160) + '…' : cmd;
  return { ownership: 'foreign', pid, detail: 'pid=' + String(pid) + ' 不是目标引擎：' + brief };
}

/* ------------------------------------------------------------------ */
/* 探活与小工具                                                        */
/* ------------------------------------------------------------------ */

type HealthProbe = { ready: boolean; detail: string; httpStatus: number | null };

async function probeHealth(endpoint: string): Promise<HealthProbe> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), HEALTH_TIMEOUT_MS);
  try {
    const r = await fetch(endpoint + '/health', { signal: ctl.signal });
    if (r.status === 503) return { ready: false, detail: 'loading', httpStatus: 503 };
    if (!r.ok) return { ready: false, detail: 'http_' + String(r.status), httpStatus: r.status };
    const j = (await r.json().catch(() => null)) as { status?: string; sample_rate?: number } | null;
    if (j && j.status === 'ok') {
      const rate = typeof j.sample_rate === 'number' ? j.sample_rate : 0;
      return { ready: true, detail: rate > 0 ? 'ok · ' + String(rate) + ' Hz' : 'ok', httpStatus: 200 };
    }
    return {
      ready: false,
      detail: j && typeof j.status === 'string' ? j.status : 'unknown',
      httpStatus: r.status,
    };
  } catch (err) {
    const e = err as { name?: string; message?: string };
    return {
      ready: false,
      detail: e?.name === 'AbortError' ? 'timeout' : e?.message || 'unreachable',
      httpStatus: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitPortFree(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await findListenerPids(port)).length === 0) return true;
    await sleep(200);
  }
  return (await findListenerPids(port)).length === 0;
}

/** 守卫输出按 GBK 解码（ps1 里 chcp 936 口径）；解码器不可用时退回 utf8。 */
function decodeChunk(buf: Buffer): string {
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

/** 只留尾部若干行给 detail，避免把整段日志塞进响应。 */
function tailText(text: string, lines = 6): string {
  const arr = String(text || '')
    .replace(/\r/g, '')
    .split('\n')
    .filter((s) => s.trim() !== '');
  return arr.slice(-lines).join(' | ').slice(0, 600);
}

/* ------------------------------------------------------------------ */
/* 启动守卫                                                            */
/* ------------------------------------------------------------------ */

/**
 * 选卡：复用 gpu-picker 的 best-fit 口径（fit 内余量最小优先，全不够回落最大 free）。
 * - 无卡 / 查询失败 / 关闭开关 → 回 '0'（旧行为）；成功 → 回 UUID。
 */
async function pickGpuForTts(): Promise<string> {
  const result = await pickBestFitGpu({ needMiB: GPU_NEED_MIB, fallbackZero: true, allowDisableEnv: true });
  lastGpuNote = result.note;
  return result.gpu;
}

async function runGuard(
  port: number,
  bindHost: '127.0.0.1' | '0.0.0.0',
): Promise<{ code: number; output: string }> {
  const gpu = await pickGpuForTts();
  return new Promise((resolve) => {
    // ArgString 是单个 argv token：不能按空格拆成多个参数，否则 ps1 收不到完整命令行。
    const argString = `-m breeze_infer.api ${ENGINE_MODEL} --host ${bindHost} --port ${port}`;
    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      GUARD_PS1,
      '-Port',
      String(port),
      '-HealthPath',
      '/health',
      '-LockName',
      `infer-${port}.pid`,
      '-Gpu',
      gpu,
      '-Role',
      `engine-A-${port}`,
      '-IsEngine',
      '-TimeoutSec',
      String(GUARD_TIMEOUT_SEC),
      '-WorkDir',
      ENGINE_WORKDIR,
      '-PyExe',
      ENGINE_PY,
      '-LogFile',
      ENGINE_LOG,
      '-ArgString',
      argString,
    ];

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(PS_EXE, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, output: String((err as Error)?.message || err) });
      return;
    }

    let out = '';
    let settled = false;
    let exitTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitTimer) clearTimeout(exitTimer);
      // 孙进程（python 引擎）会继承管道句柄导致 close 永不触发，退出时主动断开管道。
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      resolve({ code, output: out });
    };
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        /* ignore */
      }
      finish(-1);
    }, GUARD_KILL_MS);

    child.stdout?.on('data', (d: Buffer) => {
      out += decodeChunk(d);
    });
    child.stderr?.on('data', (d: Buffer) => {
      out += decodeChunk(d);
    });
    child.on('error', (err) => {
      out += String((err as Error)?.message || err);
      finish(-1);
    });
    child.on('exit', (code) => {
      exitTimer = setTimeout(() => finish(code ?? -1), 120);
    });
    child.on('close', (code) => finish(code ?? -1));
  });
}

/* ------------------------------------------------------------------ */
/* 状态                                                                */
/* ------------------------------------------------------------------ */

export async function getTtsServiceStatus(endpoint?: string): Promise<TtsServiceStatus> {
  const lanOpen = readTtsLanOpenSetting();
  const configuredHost = resolveTtsBindHost(lanOpen);
  const raw = (endpoint ?? '').trim() || DEFAULT_ENDPOINT;
  const t = resolveTarget(endpoint);
  if (!t.ok) {
    return {
      ok: false,
      running: false,
      ready: false,
      port: null,
      pid: null,
      owned: false,
      ownership: 'unresolved',
      endpoint: raw,
      detail: t.detail,
      lanOpen,
      configuredHost,
      boundHost: null,
      needsRestart: false,
      error: 'bad_endpoint',
    };
  }
  const { endpoint: ep, port } = t.target;
  const pids = await findListenerPids(port);
  if (pids.length === 0) {
    return {
      ok: true,
      running: false,
      ready: false,
      port,
      pid: null,
      owned: false,
      ownership: 'idle',
      endpoint: ep,
      detail: '端口未监听',
      lanOpen,
      configuredHost,
      boundHost: null,
      needsRestart: false,
    };
  }

  let ownership: TtsOwnership = 'owned';
  let ownershipDetail = '';
  for (const pid of pids) {
    const a = await assessPid(pid, port);
    if (a.ownership !== 'owned') {
      ownership = a.ownership;
      ownershipDetail = a.detail;
      break;
    }
    ownershipDetail = a.detail;
  }

  const boundHost =
    ownership === 'owned' ? parseBoundHost((await getCmdline(pids[0])) || '') : null;
  const needsRestart =
    ownership === 'owned' && boundHost !== null && boundHost !== configuredHost;

  const health =
    ownership === 'owned'
      ? await probeHealth(ep)
      : { ready: false, detail: '归属未确认，跳过健康探测', httpStatus: null };

  return {
    ok: true,
    running: true,
    ready: health.ready,
    port,
    pid: pids[0],
    owned: ownership === 'owned',
    ownership,
    endpoint: ep,
    detail: health.ready ? health.detail : ownership === 'owned' ? health.detail : ownershipDetail,
    lanOpen,
    configuredHost,
    boundHost,
    needsRestart,
  };
}

/* ------------------------------------------------------------------ */
/* 单飞互斥                                                            */
/* ------------------------------------------------------------------ */

/** 模块级单飞锁：仅记录当前动作名，不排队、不等待。 */
let inFlight: string | null = null;

async function runExclusive(
  action: TtsOpAction,
  fn: () => Promise<TtsOpResult>,
): Promise<TtsOpResult> {
  if (inFlight !== null) {
    return {
      ok: false,
      action,
      pid: null,
      elapsedMs: 0,
      error: 'op_in_flight',
      detail: inFlight + ' 正在执行，请等待完成后再试',
    };
  }
  inFlight = action;
  try {
    return await fn();
  } finally {
    inFlight = null;
  }
}

/* ------------------------------------------------------------------ */
/* 启动 / 停止 / 重启                                                   */
/* ------------------------------------------------------------------ */

export function startTtsService(endpoint?: string): Promise<TtsOpResult> {
  return runExclusive('start', () => doStart(endpoint));
}

export function stopTtsService(endpoint?: string): Promise<TtsOpResult> {
  return runExclusive('stop', () => doStop(endpoint));
}

export function restartTtsService(endpoint?: string): Promise<TtsOpResult> {
  return runExclusive('restart', () => doRestart(endpoint));
}

async function doStart(endpoint?: string): Promise<TtsOpResult> {
  const t0 = Date.now();
  const t = resolveTarget(endpoint);
  if (!t.ok) {
    return { ok: false, action: 'start', pid: null, elapsedMs: 0, error: 'bad_endpoint', detail: t.detail };
  }
  const { endpoint: ep, port } = t.target;
  const bindHost = resolveTtsBindHost();

  // 端口已监听：先判归属，外来进程一律不动。
  const busy = await findListenerPids(port);
  if (busy.length > 0) {
    for (const pid of busy) {
      const a = await assessPid(pid, port);
      if (a.ownership !== 'owned') {
        return {
          ok: false,
          action: 'start',
          pid,
          elapsedMs: Date.now() - t0,
          error: 'port_busy_foreign',
          detail: a.detail,
        };
      }
    }
    const h = await probeHealth(ep);
    if (h.ready) {
      return { ok: true, action: 'start', pid: busy[0], elapsedMs: Date.now() - t0, already: true };
    }
    return {
      ok: false,
      action: 'start',
      pid: busy[0],
      elapsedMs: Date.now() - t0,
      error: 'start_failed',
      detail: '端口已被本引擎占用但 /health 未就绪（' + h.detail + '）；等待加载或改用重启',
    };
  }

  if (!existsSync(GUARD_PS1)) {
    return {
      ok: false,
      action: 'start',
      pid: null,
      elapsedMs: Date.now() - t0,
      error: 'entry_missing',
      detail: '启动守卫不存在：' + GUARD_PS1,
    };
  }

  const run = await runGuard(port, bindHost);
  const pid = (await findListenerPids(port))[0] ?? null;
  const elapsedMs = Date.now() - t0;

  if (run.code !== 0) {
    // 守卫退出码：3 端口被占但健康未过 / 4 实例上限 / 5 锁被占 / 1 启动失败
    const codeMap: Record<number, string> = {
      3: 'port_busy_foreign',
      4: 'engine_limit_reached',
      5: 'lock_busy',
    };
    return {
      ok: false,
      action: 'start',
      pid,
      elapsedMs,
      error: codeMap[run.code] ?? 'start_failed',
      detail: tailText(run.output) || 'tts-guard.ps1 退出码 ' + String(run.code),
    };
  }

  const h = await probeHealth(ep);
  if (!h.ready) {
    return {
      ok: false,
      action: 'start',
      pid,
      elapsedMs,
      error: 'start_failed',
      detail: '守卫已退出但 /health 未就绪：' + h.detail,
    };
  }
  return { ok: true, action: 'start', pid, elapsedMs, detail: lastGpuNote || undefined };
}

/** 停止完成后清理同端口陈旧锁文件：只清刚停掉的 PID 或已不存在的进程锁，绝不误删活实例锁。 */
async function cleanStaleLock(port: number, stoppedPids: number[] = []): Promise<void> {
  const lockFile = join(LOCK_DIR, `infer-${port}.pid`);
  if (!existsSync(lockFile)) return;
  try {
    const raw = readFileSync(lockFile, 'utf8').trim();
    const lockedPid = Number.parseInt(raw, 10);
    if (!Number.isInteger(lockedPid) || lockedPid <= 0) {
      rmSync(lockFile, { force: true });
      return;
    }
    if (stoppedPids.includes(lockedPid) || !(await isProcessAlive(lockedPid))) {
      rmSync(lockFile, { force: true });
    }
  } catch {
    /* 锁清理失败不影响 stop 主结果 */
  }
}

async function doStop(endpoint?: string): Promise<TtsOpResult> {
  const t0 = Date.now();
  const t = resolveTarget(endpoint);
  if (!t.ok) {
    return { ok: false, action: 'stop', pid: null, elapsedMs: 0, error: 'bad_endpoint', detail: t.detail };
  }
  const { port } = t.target;

  const busy = await findListenerPids(port);
  if (busy.length === 0) {
    await cleanStaleLock(port);
    return { ok: true, action: 'stop', pid: null, elapsedMs: 0, already: true };
  }

  // 任一 pid 归属不通过 → 整单拒绝，不先杀后查。
  for (const pid of busy) {
    const a = await assessPid(pid, port);
    if (a.ownership !== 'owned') {
      return {
        ok: false,
        action: 'stop',
        pid,
        elapsedMs: Date.now() - t0,
        error: 'foreign_owner',
        detail: a.detail,
      };
    }
  }

  const guardKeywords = ['breeze_infer.api', `--port ${port}`, `--port=${port}`];
  for (const pid of busy) {
    if (!(await isProcessAlive(pid))) continue;
    const r = await killTree(pid, { timeoutMs: STOP_TIMEOUT_MS, cmdlineKeywords: guardKeywords });
    if (!r.ok) {
      return {
        ok: false,
        action: 'stop',
        pid,
        elapsedMs: Date.now() - t0,
        error: 'stop_failed',
        detail:
          '进程未完全退出：remaining=' + r.remaining.join(',') +
          (r.skipped.length > 0 ? '；跳过=' + r.skipped.join(',') : ''),
      };
    }
  }

  if (!(await waitPortFree(port, RELEASE_TIMEOUT_MS))) {
    return {
      ok: false,
      action: 'stop',
      pid: busy[0],
      elapsedMs: Date.now() - t0,
      error: 'stop_failed',
      detail: '进程已停但端口仍被监听',
    };
  }
  await cleanStaleLock(port, busy);
  return { ok: true, action: 'stop', pid: busy[0], elapsedMs: Date.now() - t0 };
}

async function doRestart(endpoint?: string): Promise<TtsOpResult> {
  const t0 = Date.now();
  const stopRes = await doStop(endpoint);
  // 旧进程没停干净 / 端口未释放，绝不再次拉起（防自锁撞端口）。
  if (!stopRes.ok) {
    return { ...stopRes, action: 'restart', elapsedMs: Date.now() - t0 };
  }

  const t = resolveTarget(endpoint);
  if (!t.ok) {
    return { ok: false, action: 'restart', pid: stopRes.pid, elapsedMs: Date.now() - t0, error: 'bad_endpoint', detail: t.detail };
  }
  if (!(await waitPortFree(t.target.port, RELEASE_TIMEOUT_MS))) {
    return {
      ok: false,
      action: 'restart',
      pid: stopRes.pid,
      elapsedMs: Date.now() - t0,
      error: 'stop_failed',
      detail: '停止后端口未释放，拒绝再次拉起',
    };
  }

  const startRes = await doStart(endpoint);
  return { ...startRes, action: 'restart', elapsedMs: Date.now() - t0 };
}
