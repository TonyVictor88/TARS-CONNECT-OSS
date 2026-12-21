/**
 * 受控服务生命周期编排（属主清单由插件自声明汇总）
 *
 * 职责：
 *  - 服务规格由已挂载插件的自声明汇总现算（buildServiceSpecs），按规格做 start / stop / restart；
 *  - 端口探活、owner PID 解析、树杀、多端口等待、partial 回收、审计日志；
 *  - 鉴权门链不在本模块：由路由层包裹（迁移后统一走 plugins/write-gate.ts 的 handleWrite）。
 *
 * 安全边界：
 *  - 入口路径 / cwd / 端口全部来自插件自声明汇总，不接受请求参数（命令 / 路径 / pid 一律不取前端）；
 *  - 被杀 PID 必须先经 netstat 端口归属解析、且端口命中该属主白名单；不按名字模糊匹配；
 *  - 审计日志只记 时间 / pluginId / action / pid / result / detail，不记 token、不记请求体；
 *  - 出站只连本机回环。
 */
import { existsSync, appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectPluginServiceDecls } from '../../plugins/runtime.ts';
import type { PluginServiceDecl } from '../../plugins/runtime.ts';
import { spawnHiddenWrap, findListenerPids, killTree } from './proc.ts';
import { probePort } from './bridge-client.ts';
import {
  NODE_EXE,
  NODE_PATH_DIR,
  TEMP_DIR,
  ensureTempDir,
  tempEnv,
} from './runtime-paths.ts';

/** 仓库根：server/data/local/service-ops.ts -> ../../../ => <repo>。 */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const LOG_DIR = join(REPO_ROOT, 'runtime', 'logs');
const OPS_LOG_FILE = join(LOG_DIR, 'service-ops.log');

/** PATH 前置目录：Node 目录与 System32，避免子进程内部分子命令解析不到。 */
const SYSTEM32_DIR = 'C:\\Windows\\System32';

const POLL_INTERVAL_MS = 150;
/** start 轮询就绪默认上限（插件声明 startTimeoutMs 可覆盖）。 */
const START_TIMEOUT_MS = 20_000;
/** stop 轮询释放默认上限。 */
const STOP_TIMEOUT_MS = 10_000;
/** restart 等旧端口释放默认上限。 */
const RELEASE_TIMEOUT_MS = 8_000;

/* ------------------------------------------------------------------ */
/* 服务规格（由已挂载插件自声明汇总现算；不在本文件写死属主清单）          */
/* ------------------------------------------------------------------ */

export type ServicePluginId = string;

/** 各动作声明超时（可选；stop/restart 编排与前端请求超时对齐用）。 */
export type ServiceActionTimeouts = {
  start?: number;
  stop?: number;
  restart?: number;
};

export type ServiceSpec = {
  pluginId: ServicePluginId;
  /** Node 解释器绝对路径。 */
  cmd: string;
  /** 入口脚本绝对路径（spawn 前 existsSync 校验）。 */
  script: string;
  /** 传给脚本的附加参数（无则空）。 */
  args: string[];
  /** 子进程工作目录（= 脚本同目录）。 */
  cwd: string;
  /** 白名单端口（监听归属只认这些；展示/查杀用）。 */
  ports: number[];
  /**
   * 解析 owner PID 用的端口集合（默认 = ports）。
   * 额外纳入 WebUI 端口（如 5099）：主端口离线未绑时，仍能从 WebUI 端口定位到同一进程树并收掉半成品。
   */
  locatePorts?: number[];
  /** 启动成功判定端口；缺省回退 ports。声明后就绪等待只认这组端口，
   *  不因附属端口（如 OneBot 3000/3001 未登录未开）拖累主判据。 */
  readyPorts?: number[];
  /** 命令行归属关键字（小写子串，任一命中才允许树杀；防 pid 复用误杀）。 */
  cmdlineKeywords: string[];
  /** 子进程 stdout/stderr 追加日志。 */
  logFile: string;
  /** start 轮询 LISTEN 上限。 */
  startTimeoutMs: number;
  /** stop 轮询释放上限。 */
  stopTimeoutMs: number;
  /** restart 等旧端口释放上限。 */
  releaseTimeoutMs: number;
  /** 插件声明的各动作超时（可选透传，供编排与前端超时对齐）。 */
  actionTimeouts?: ServiceActionTimeouts;
};

/** 服务规格表：从插件自声明现算（不缓存——插件可热挂载/摘挂，缓存会读到旧表；调用频率低）。
 *  customLifecycle=true 的插件（tts / vivian）由自己的路由编排进程，不生成 service-ops 规格；
 *  总控页仍由 collectPluginServiceDecls() 直接列出这些受控行。 */
function isNumberArray(v: unknown): v is number[] {
  return Array.isArray(v) && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** 读取插件声明的动作超时；非对象/空对象回 undefined。 */
function readActionTimeouts(v: unknown): ServiceActionTimeouts | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const o = v as Record<string, unknown>;
  const out: ServiceActionTimeouts = {};
  const start = finiteNumber(o.start);
  const stop = finiteNumber(o.stop);
  const restart = finiteNumber(o.restart);
  if (start !== undefined) out.start = start;
  if (stop !== undefined) out.stop = stop;
  if (restart !== undefined) out.restart = restart;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildServiceSpecs(): Record<string, ServiceSpec> {
  const specs: Record<string, ServiceSpec> = {};
  const decls: PluginServiceDecl[] = collectPluginServiceDecls();
  for (const decl of decls) {
    if (decl.customLifecycle === true) continue;
    const base = isAbsolute(decl.root) ? decl.root : join(REPO_ROOT, decl.root);
    const id = decl.pluginId;
    // 声明侧可选扩展字段：runtime 收集器若未转发则回退默认，不在此硬编码属主清单。
    const raw = decl as unknown as {
      readyPorts?: unknown;
      startTimeoutMs?: unknown;
      actionTimeouts?: unknown;
    };
    const actionTimeouts = readActionTimeouts(raw.actionTimeouts);
    specs[id] = {
      pluginId: id,
      cmd: NODE_EXE,
      script: join(base, decl.entry),
      args: [],
      cwd: base,
      ports: decl.ports ?? [],
      locatePorts: decl.locatePorts ?? decl.ports ?? [],
      readyPorts: isNumberArray(raw.readyPorts) ? raw.readyPorts : undefined,
      cmdlineKeywords: decl.cmdlineKeywords ?? [decl.entry],
      logFile: join(LOG_DIR, `service-${id}.log`),
      startTimeoutMs: finiteNumber(raw.startTimeoutMs) ?? START_TIMEOUT_MS,
      stopTimeoutMs: actionTimeouts?.stop ?? STOP_TIMEOUT_MS,
      releaseTimeoutMs: RELEASE_TIMEOUT_MS,
      actionTimeouts,
    };
  }
  return specs;
}

/** 取单服务规格；未声明返回 null（调用方必须处理 null，不许 fallback 到别的服务）。 */
export function getServiceSpec(id: string): ServiceSpec | null {
  return buildServiceSpecs()[id] ?? null;
}

/** 受控服务 id 列表（稳定顺序：按 id 升序）。
 *  批量入口只取此表；includeInBatch=false 的插件（tts / vivian）不进「全部启动 / 全部重启」，
 *  避免一次批量把重 GPU 的 TTS 或独立 DSH 界面拉起来。 */
export function listManagedServiceIds(): string[] {
  const ids: string[] = [];
  for (const decl of collectPluginServiceDecls()) {
    if (decl.customLifecycle === true) continue;
    if (decl.includeInBatch === false) continue;
    ids.push(decl.pluginId);
  }
  return ids.sort();
}

export const SERVICE_ACTIONS = ['start', 'stop', 'restart'] as const;
export type ServiceAction = (typeof SERVICE_ACTIONS)[number];

/** 归一动作串；不在白名单回 null。 */
export function normalizeServiceAction(raw: unknown): ServiceAction | null {
  if (typeof raw !== 'string') return null;
  const a = raw.trim().toLowerCase();
  return (SERVICE_ACTIONS as readonly string[]).includes(a) ? (a as ServiceAction) : null;
}

/* ------------------------------------------------------------------ */
/* 审计日志                                                             */
/* ------------------------------------------------------------------ */

/** 追加 service-ops.log：时间 / id / action / pid / result / detail（不记 token、不记请求体）。 */
export function logServiceOp(
  pluginId: string,
  action: string,
  pid: number | null,
  result: string,
  detail?: string,
): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const at = new Date().toISOString();
    const extra = detail ? ` detail=${detail}` : '';
    appendFileSync(
      OPS_LOG_FILE,
      `${at} id=${pluginId} action=${action} pid=${pid ?? '-'} result=${result}${extra}\n`,
      { encoding: 'utf8' },
    );
  } catch {
    /* 日志失败不影响请求主路径 */
  }
}

/* ------------------------------------------------------------------ */
/* 端口探活 / 等待                                                      */
/* ------------------------------------------------------------------ */

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function portsUpMap(ports: number[]): Promise<Record<number, boolean>> {
  const out: Record<number, boolean> = {};
  await Promise.all(
    ports.map(async (p) => {
      out[p] = await probePort(p, 600);
    }),
  );
  return out;
}

async function waitAllUp(ports: number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const map = await portsUpMap(ports);
    if (ports.every((p) => map[p])) return true;
    await sleep(POLL_INTERVAL_MS);
  }
  const map = await portsUpMap(ports);
  return ports.every((p) => map[p]);
}

async function waitAllFree(ports: number[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const map = await portsUpMap(ports);
    if (ports.every((p) => !map[p])) return true;
    await sleep(POLL_INTERVAL_MS);
  }
  const map = await portsUpMap(ports);
  return ports.every((p) => !map[p]);
}

/** 读日志末尾 n 行（start_timeout 回执用）；读不到回空数组。 */
function readTail(file: string, n = 10): string[] {
  try {
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim() !== '');
    return lines.slice(-n);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* owner PID 解析 + 树杀                                                */
/* ------------------------------------------------------------------ */

/** 从定位端口解析 owner PID（去重）；未监听端口不计入。 */
async function resolveOwnerPids(spec: ServiceSpec): Promise<number[]> {
  const ports = spec.locatePorts ?? spec.ports;
  const pids = new Set<number>();
  for (const port of ports) {
    for (const pid of await findListenerPids(port)) pids.add(pid);
  }
  return [...pids];
}

/* ------------------------------------------------------------------ */
/* 拉起                                                                 */
/* ------------------------------------------------------------------ */

/** 子进程 env：前置 Node 目录与 System32；PATH 大小写归一，删掉父进程残留的 `Path` 残键避免双键并存。 */
export function buildEnv(): NodeJS.ProcessEnv {
  const base = process.env.PATH ?? process.env.Path ?? '';
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.Path;
  env.PATH = [NODE_PATH_DIR, SYSTEM32_DIR, base].filter(Boolean).join(';');
  // bat / cmd 与 PowerShell 模块解析依赖这三项；父进程被剥时补齐，只加不删。
  env.SystemRoot = process.env.SystemRoot || 'C:\\Windows';
  env.ComSpec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
  env.PSModulePath = [
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules',
    process.env.PSModulePath || '',
  ].filter(Boolean).join(';');
  env.PYTHONIOENCODING = 'utf-8';
  // 2026-11-18 迁移：桥需从 vivian 自己的项目日志目录发现 DSH 启动 token（独立 home 实例把 dsh web: ...?token=... 写在这里）。
  // 缺这项时桥只会在 "连接 DSH 事件流… / 本次收到 0 帧" 之间死循环，面板卡片显示「降级」。
  env.DSH_EXTRA_LOG_DIRS = env.DSH_EXTRA_LOG_DIRS || join(REPO_ROOT, 'vivian', 'logs');
  // 临时目录落 J 盘树内：树内 exe 写 C 盘 Temp 会被安全软件 EPERM，TEMP/TMP 必须显式覆盖。
  ensureTempDir();
  Object.assign(env, tempEnv());
  return env;
}

type SpawnOutcome = { pid: number | null; error?: 'entry_missing' };

/**
 * 直起 Node：wscript VBS → 包装 bat（spawnHiddenWrap）→ `<node> <script> [args]`。
 *  - 禁用 `cmd /c start /b`（继承会话控制台，conhost 照样分配）与裸 Start-Process（随会话中断带走）；
 *  - 环境由 buildEnv() 随 wscript 继承，不拼进命令行；stdout/stderr 追加 spec.logFile 兜底；
 *  - 入口脚本不存在 → 不 spawn，回 entry_missing。
 * 命令行护栏：cmd / 脚本 / 路径全部来自插件自声明汇总规格，不接受前端输入。
 */
function spawnService(spec: ServiceSpec): SpawnOutcome {
  if (!existsSync(spec.script)) {
    return { pid: null, error: 'entry_missing' };
  }
  const child = spawnHiddenWrap(spec.cmd, spec.script, spec.args, {
    tag: spec.pluginId,
    cwd: spec.cwd,
    env: buildEnv(),
    logFile: spec.logFile,
  });
  return { pid: typeof child.pid === 'number' ? child.pid : null };
}

/* ------------------------------------------------------------------ */
/* 编排结果                                                             */
/* ------------------------------------------------------------------ */

export type ServiceResult = {
  ok: boolean;
  action: ServiceAction;
  ports: number[];
  pid: number | null;
  elapsedMs: number;
  already?: boolean;
  error?: string;
  /** 触发单飞互斥的服务 id（op_in_flight 回包用）。 */
  id?: string;
  /** 部分起来的端口（多端口服务 partial）。 */
  up?: number[];
  /** 未起来的端口。 */
  missing?: number[];
  /** 命令行护栏跳过、未动刀的 PID（pid 复用防护）。 */
  skipped?: number[];
  /** start_timeout 时回传日志尾 10 行。 */
  log?: string[];
};

/** 启动就绪判定端口：声明了 readyPorts 用它，否则回退 ports。 */
export function readyTargetsOf(spec: ServiceSpec): number[] {
  return spec.readyPorts && spec.readyPorts.length > 0 ? spec.readyPorts : spec.ports;
}

async function doStart(spec: ServiceSpec): Promise<ServiceResult> {
  const t0 = Date.now();
  const readyTargets = readyTargetsOf(spec);
  const before = await portsUpMap(readyTargets);
  if (readyTargets.every((p) => before[p])) {
    return { ok: true, action: 'start', ports: spec.ports, pid: null, elapsedMs: 0, already: true };
  }

  const spawned = spawnService(spec);
  if (spawned.error === 'entry_missing') {
    logServiceOp(spec.pluginId, 'start', null, 'entry_missing', `path=${spec.script}`);
    return {
      ok: false, action: 'start', ports: spec.ports, pid: null,
      elapsedMs: Date.now() - t0, error: 'entry_missing',
    };
  }
  const pid = spawned.pid;
  logServiceOp(spec.pluginId, 'start', pid, 'spawn');

  const up = await waitAllUp(readyTargets, spec.startTimeoutMs);
  const elapsedMs = Date.now() - t0;
  if (up) {
    logServiceOp(spec.pluginId, 'start', pid, 'up');
    return { ok: true, action: 'start', ports: spec.ports, pid, elapsedMs };
  }

  // 展示用全端口探活；失败判定只认 readyTargets。
  const upMap = await portsUpMap(spec.ports);
  const readyMap = await portsUpMap(readyTargets);
  const upPorts = spec.ports.filter((p) => upMap[p]);
  const missing = readyTargets.filter((p) => !readyMap[p]);
  logServiceOp(
    spec.pluginId, 'start', pid, 'start_timeout',
    `up=[${upPorts.join(',')}] missing=[${missing.join(',')}]`,
  );
  return {
    ok: false, action: 'start', ports: spec.ports, pid, elapsedMs,
    error: 'start_timeout', up: upPorts, missing, log: readTail(spec.logFile, 10),
  };
}

async function doStop(spec: ServiceSpec): Promise<ServiceResult> {
  const t0 = Date.now();
  const locate = spec.locatePorts ?? spec.ports;
  const upMap = await portsUpMap(locate);
  const upPorts = locate.filter((p) => upMap[p]);
  // 所有定位端口确实空闲 → 已停（幂等 already）。
  if (upPorts.length === 0) {
    return { ok: true, action: 'stop', ports: spec.ports, pid: null, elapsedMs: 0, already: true };
  }
  const pids = await resolveOwnerPids(spec);
  // 端口在听但解析不到 owner：不许回 already:true（误报已停、进程仍在跑是最危险路径）。
  if (pids.length === 0) {
    logServiceOp(spec.pluginId, 'stop', null, 'owner_unresolved', `ports=[${upPorts.join(',')}]`);
    return {
      ok: false, action: 'stop', ports: spec.ports, pid: null,
      elapsedMs: Date.now() - t0, error: 'owner_unresolved', missing: upPorts,
    };
  }
  logServiceOp(spec.pluginId, 'stop', pids[0], 'stop_request', `pids=[${pids.join(',')}]`);

  let stoppedAll = true;
  const skippedAll: number[] = [];
  for (const pid of pids) {
    const tree = await killTree(pid, {
      timeoutMs: spec.stopTimeoutMs,
      cmdlineKeywords: spec.cmdlineKeywords,
    });
    if (!tree.ok) {
      stoppedAll = false;
      logServiceOp(spec.pluginId, 'stop', pid, 'kill_tree_remaining', `remaining=[${tree.remaining.join(',')}]`);
    }
    if (tree.skipped.length > 0) {
      skippedAll.push(...tree.skipped);
      logServiceOp(spec.pluginId, 'stop', pid, 'skipped_pid', `skipped=[${tree.skipped.join(',')}]`);
    }
  }

  const freed = await waitAllFree(spec.locatePorts ?? spec.ports, spec.stopTimeoutMs);
  if (!freed || !stoppedAll) {
    logServiceOp(spec.pluginId, 'stop', pids[0], 'stop_timeout');
    return {
      ok: false, action: 'stop', ports: spec.ports, pid: pids[0],
      elapsedMs: Date.now() - t0, error: 'stop_timeout',
      skipped: skippedAll.length > 0 ? skippedAll : undefined,
    };
  }
  logServiceOp(spec.pluginId, 'stop', pids[0], 'stopped');
  return {
    ok: true, action: 'stop', ports: spec.ports, pid: pids[0],
    elapsedMs: Date.now() - t0,
    skipped: skippedAll.length > 0 ? skippedAll : undefined,
  };
}

async function doRestart(spec: ServiceSpec): Promise<ServiceResult> {
  const t0 = Date.now();
  const stopRes = await doStop(spec);
  // stop_timeout 视为旧进程没停干净；端口未释放绝不 spawn（防自锁撞端口）。
  if (!stopRes.ok) return { ...stopRes, action: 'restart' };

  const freed = await waitAllFree(spec.ports, spec.releaseTimeoutMs);
  if (!freed) {
    logServiceOp(spec.pluginId, 'restart', null, 'port_busy');
    return {
      ok: false, action: 'restart', ports: spec.ports, pid: null,
      elapsedMs: Date.now() - t0, error: 'port_busy',
    };
  }
  await sleep(300);
  const startRes = await doStart(spec);
  return { ...startRes, action: 'restart' };
}

/**
 * 多定位端口服务判定：locatePorts 含监听 ports 之外的端口（如 snowluma 5099 WebUI），
 * start 只起一端口时需按 locatePorts 回滚半成品，不留半个服务。
 */
function needsPartialRollback(spec: ServiceSpec): boolean {
  const locate = spec.locatePorts ?? spec.ports;
  return locate.some((p) => !spec.ports.includes(p));
}

/**
 * 多定位端口服务：start 只起一端口时回滚已起端口，不留半个服务；审计记 partial_rollback。
 */
async function runRollbackService(spec: ServiceSpec, action: ServiceAction): Promise<ServiceResult> {
  if (action === 'start') {
    const res = await doStart(spec);
    const up = res.up ?? [];
    const missing = res.missing ?? [];
    if (!res.ok && res.error === 'start_timeout') {
      const readyTargets = readyTargetsOf(spec);
      const readyMap = await portsUpMap(readyTargets);
      const readyAll = readyTargets.every((p) => readyMap[p]);
      // 防误杀：就绪端口已全部在听 = 进程已正常拉起（OneBot 未登录导致附属端口未开，不构成启动失败），
      // 严禁 tree-kill 刚拉起的进程。
      if (readyAll) {
        logServiceOp(spec.pluginId, 'start', res.pid, 'ready_keep', `ready=[${readyTargets.join(',')}]`);
        return { ...res, ok: true, already: true, error: undefined };
      }
      // 仅当就绪端口未齐、且定位端口上确有残余监听进程时，才回滚清扫半成品；无残余则不动刀。
      const locate = spec.locatePorts ?? spec.ports;
      const locateMap = await portsUpMap(locate);
      const residual = locate.some((p) => locateMap[p]);
      if (!residual) {
        return res;
      }
      const sweep = await doStop(spec);
      if (sweep.pid !== null) {
        logServiceOp(
          spec.pluginId, 'start', res.pid, 'partial_rollback',
          `up=[${up.join(',')}] missing=[${missing.join(',')}] swept=${sweep.pid}`,
        );
      }
      const error = up.length > 0 && missing.length > 0 ? 'partial' : 'start_timeout';
      return { ...res, error, ...(sweep.skipped && sweep.skipped.length > 0 ? { skipped: sweep.skipped } : {}) };
    }
    return res;
  }
  if (action === 'stop') return doStop(spec);
  return doRestart(spec);
}

/**
 * 模块级在飞操作集合：key = spec.pluginId。
 * 同服务的 start / stop / restart 单飞互斥，杜绝并发双击拉起双实例互抢端口。
 * PT-372 教训：释放必须落在 finally 的无条件路径上，任何 return / throw / 超时分支都不能泄漏，
 * 否则死实例会让互斥护栏永久误拦后续操作。
 */
const inflightOps = new Set<string>();

/** 属主服务编排入口：先过单飞互斥，再进实际编排。 */
export async function runService(spec: ServiceSpec, action: ServiceAction): Promise<ServiceResult> {
  const flightKey = spec.pluginId;
  if (inflightOps.has(flightKey)) {
    return {
      ok: false, action, ports: spec.ports, pid: null, elapsedMs: 0,
      error: 'op_in_flight', id: flightKey,
    };
  }
  inflightOps.add(flightKey);
  try {
    return await runServiceInner(spec, action);
  } finally {
    inflightOps.delete(flightKey);
  }
}

async function runServiceInner(spec: ServiceSpec, action: ServiceAction): Promise<ServiceResult> {
  if (needsPartialRollback(spec)) return runRollbackService(spec, action);
  if (action === 'stop') return doStop(spec);
  if (action === 'restart') return doRestart(spec);
  return doStart(spec);
}

/** 供路由层回包：把编排结果落成 {ok, ...}；失败状态码由路由层按 error 决定。 */
export function serviceResultPayload(res: ServiceResult): Record<string, unknown> {
  return { ...res };
}
