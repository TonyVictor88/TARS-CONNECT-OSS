/**
 * 系统运维（属主插件 `system`，逻辑插件、无 ui.js）
 *
 * 既有写接口（核心路由，门链保持现状，待后续统一迁 write-gate.ts）：
 *  POST /api/system/shutdown · /api/system/restart（本服务自身 3210 编排）。
 *
 * 只读聚合：GET /api/system/services
 *  自身行（tars）+ 插件自声明受控行（随插件启用/禁用、挂载/卸载即时多/少一行）+ 外部只读行（lmc/box），
 *  每行带 ownerPlugin、tokenFamily 与动作声明 actions[]。**本端点不实现任何启停编排**；
 *  插件受控服务的生命周期归各自属主插件端点。
 *
 * 既有写接口闸位顺序（与 bridge-ops.ts 一致，本轮未改动）：
 *  ① 同源门 → ② Content-Type: application/json → ③ 一次性绑定 token
 *     （pluginId='system'，动作族 'system'，单次有效）→ ④ action 白名单。
 *
 * 关键时序（既有）：
 *  - shutdown：先 writeHead(202) + end() 回执，再异步 server.close()，
 *    5 秒后 process.exit(0) 兜底；否则前端只看到断连、拿不到回执。
 *  - restart：先 close 自身监听 → 轮询确认 3210 真的释放 → 延迟 detached
 *    spawn 新 node 并 unref；没确认释放就 spawn 会撞端口起不来（防自锁）。
 *
 * 安全边界：
 *  - 只操作本服务自身（3210）；聚合只读探活，不触碰桥 / SnowLuma / LMC / TTS / DSH；
 *  - 出站只连本机回环 + 盒子固定内网地址；响应不回传服务端绝对路径、不回传 token。
 */
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { appendFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import net from 'node:net';
import { handleWrite } from '../plugins/write-gate.ts';
import { probePort } from '../data/local/bridge-client.ts';
import { findListenerPid, spawnHiddenWrap } from '../data/local/proc.ts';
import { NODE_EXE, tempEnv } from '../data/local/runtime-paths.ts';
import {
  getServiceSpec,
  listManagedServiceIds,
  runService,
} from '../data/local/service-ops.ts';
import type { ServiceAction } from '../data/local/service-ops.ts';
import { collectPluginServiceDecls, disableAllPlugins } from '../plugins/runtime.ts';
import type { PluginServiceDecl } from '../plugins/runtime.ts';
import { recordAction } from '../data/local/action-log.ts';
import { getLowPower } from '../data/local/low-power.ts';
import { modeOf, resolveDesired, idleOf, setManualUp, suspendAndClear, clearSuspend } from '../data/local/service-mode.ts';
import { instanceId } from '../instance.ts';
import { SELF_PORT } from '../config.ts';
import {
  MAX_GROUPS,
  MAX_MEMBERS_PER_GROUP,
  generateGroupId,
  validateGroupName,
  normalizeMemberList,
  findGroupByName,
  findMemberOwner,
  readGroupsLenient,
  readGroupsStrict,
  writeGroupsAtomic,
} from '../data/local/service-groups.ts';
import type { ServiceGroup, GroupsFile } from '../data/local/service-groups.ts';

const PLUGIN_ID = 'system';
const ACTION_FAMILY = 'system';
const ALLOWED_ACTIONS = ['shutdown', 'restart'] as const;
type SystemAction = (typeof ALLOWED_ACTIONS)[number];

/** 批量受控动作（start-all / stop-all / restart-all）；tars 自身一律排除，不留任何纳入自身的开关参数。 */
const BATCH_ACTIONS = ['start-all', 'stop-all', 'restart-all'] as const;
type BatchAction = (typeof BATCH_ACTIONS)[number];

/** 批量动作 → 单属主编排动作 + action-log 的 actionId。 */
const BATCH_PLAN: Record<BatchAction, { serviceAction: ServiceAction; actionId: string }> = {
  'start-all': { serviceAction: 'start', actionId: 'services-start-all' },
  'stop-all': { serviceAction: 'stop', actionId: 'services-stop-all' },
  'restart-all': { serviceAction: 'restart', actionId: 'services-restart-all' },
};

/** 批量启停的提示顺序：只影响批量启停的先后，不再决定有哪些服务（受控集合由插件自声明决定）。 */
const BATCH_ORDER_HINT: string[] = ['bridge', 'snowluma', 'monitor'];

/** 仓库根：server/routes/system-ops.ts -> ../../ => <repo> */
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const LOG_DIR = join(REPO_ROOT, 'runtime', 'logs');
const LOG_FILE = join(LOG_DIR, 'system-ops.log');

/** shutdown 兜底退出延迟（ms）：close() 等既有连接可能挂住，超时强退。 */
const SHUTDOWN_FALLBACK_MS = 5_000;
/** restart 等端口释放的最长时间（ms）。 */
const PORT_RELEASE_TIMEOUT_MS = 8_000;
/** 端口释放后、spawn 新实例前的延迟（ms），避免 TIME_WAIT / 残留句柄抢端口。 */
const SPAWN_DELAY_MS = 500;
/** 探活轮询间隔。 */
const POLL_INTERVAL_MS = 150;

/* ------------------------------------------------------------------ */
/* 聚合声明表（只读；启停编排归各属主插件端点，本文件不实现）              */
/* ------------------------------------------------------------------ */

type ActionStyle = 'primary' | 'warn' | 'danger' | 'ghost';

interface ActionDecl {
  /** 动作 id：start / stop / restart / shutdown。 */
  id: string;
  /** token 绑定族；属主端点落地后须与各自 gate 归一化口径对齐。 */
  family: string;
  label: string;
  style: ActionStyle;
  method: 'POST';
  path: string;
  body?: Record<string, unknown>;
  /** 两段确认提示语（纯中文文案字面量，省略=不需确认）。 */
  confirm?: string;
  /** true = 10s 内二次点击才发；省略 = 单击即执行。 */
  confirm2?: true;
  /** 执行中文案，≤10 字，缺省回退 label。 */
  busyLabel?: string;
  /** always | selected | service:<id>:up | feature:<featureId>:on。 */
  enableWhen: string;
  /** 回执白名单：只取这些响应字段拼执行文。 */
  resultKeys?: string[];
  /** 插件声明的该动作前端等待上限（ms）；缺省由前端/共享层兜底。 */
  timeoutMs?: number;
}

interface ServiceDecl {
  id: string;
  label: string;
  ownerPlugin: string | null;
  /** 前端列展示端口（= 插件声明 ports，原样下发，不随 readyPorts 扩展）。 */
  ports: number[];
  /** 内部探活端口集合（ports + readyPorts 去重）；不进 JSON 回包。 */
  probePorts?: number[];
  host?: string;
  managed: boolean;
  /** resident / ondemand / external；插件声明优先，缺省再由 modeOf(id) 兜底。 */
  mode?: 'resident' | 'ondemand' | 'external';
  /** 是否纳入「全部启动 / 全部重启」；tars 自身与 tts / vivian 为 false。 */
  includeInBatch?: boolean;
  /** 一次性 token 动作族；外部只读行为 null。 */
  tokenFamily: string | null;
  actions: ActionDecl[];
}

/** 本面板自身；不是插件服务。 */
const SELF_DECL: ServiceDecl = {
  id: 'tars',
  label: 'TARS 面板',
  ownerPlugin: 'system',
  ports: [SELF_PORT],
  managed: true,
  mode: 'resident',
  includeInBatch: false,
  tokenFamily: 'system',
  actions: [
    {
      id: 'restart', family: 'system', label: '重启', style: 'warn', method: 'POST',
      path: '/api/system/restart', body: { action: 'restart' },
      confirm: '再次点击确认重启：页面会短暂断连后自动恢复。', confirm2: true,
      busyLabel: '重启中', enableWhen: 'service:tars:up', resultKeys: ['pid', 'elapsedMs'],
    },
    {
      id: 'shutdown', family: 'system', label: '停止', style: 'danger', method: 'POST',
      path: '/api/system/shutdown', body: { action: 'shutdown' },
      confirm: '再次点击确认停止：窗口会断开，需重新双击 TARS-CONNECT.exe 启动。', confirm2: true,
      busyLabel: '停止中', enableWhen: 'service:tars:up', resultKeys: ['pid'],
    },
  ],
};

/**
 * 插件自声明的受控行：直接来自 collectPluginServiceDecls()，插件启用/禁用、挂载/卸载即多/少一行。
 * 不再要求插件先有 service-ops 规格：tts / vivian 走 customLifecycle，仍会作为受控行出现。
 */
function buildPluginManagedDecls(): ServiceDecl[] {
  const rows: ServiceDecl[] = [];
  for (const decl of collectPluginServiceDecls()) {
    const id = decl.pluginId;
    const label = decl.label || id;
    const family = decl.tokenAction || 'service';
    const shape = decl.route?.bodyShape ?? 'action';
    const pathFor = (act: ServiceAction): string => decl.route ? decl.route[act] : `/api/${id}/service`;
    const bodyFor = (act: ServiceAction) => (shape === 'empty' ? {} : { action: act });
    // 路1 契约：插件声明可带 readyPorts?: number[] 与 actionTimeouts?: { start?, stop?, restart? }；
    // 运行时声明尚未透传这些字段时按 undefined 兜底，探活/超时行为与现状一致。
    const ext = decl as PluginServiceDecl & {
      readyPorts?: number[];
      actionTimeouts?: Partial<Record<ServiceAction, number>>;
    };
    const probePorts = dedupPorts(decl.ports, ext.readyPorts);
    const timeoutFor = (act: ServiceAction): number | undefined => {
      const v = ext.actionTimeouts?.[act];
      return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
    };
    const tStart = timeoutFor('start');
    const tStop = timeoutFor('stop');
    const tRestart = timeoutFor('restart');
    rows.push({
      id,
      label,
      ownerPlugin: id,
      ports: decl.ports ?? [],
      probePorts,
      managed: true,
      mode: decl.mode,
      includeInBatch: decl.includeInBatch !== false,
      tokenFamily: family,
      actions: [
        { id: 'start', family, label: '启动', style: 'ghost', method: 'POST', path: pathFor('start'), body: bodyFor('start'), busyLabel: '启动中', enableWhen: 'always', resultKeys: ['pid', 'elapsedMs'], ...(tStart !== undefined ? { timeoutMs: tStart } : {}) },
        { id: 'stop', family, label: '停止', style: 'danger', method: 'POST', path: pathFor('stop'), body: bodyFor('stop'), confirm: `再次点击确认停止：${label} 会离线。`, confirm2: true, busyLabel: '停止中', enableWhen: `service:${id}:up`, resultKeys: ['pid', 'portsReleased', 'elapsedMs'], ...(tStop !== undefined ? { timeoutMs: tStop } : {}) },
        { id: 'restart', family, label: '重启', style: 'warn', method: 'POST', path: pathFor('restart'), body: bodyFor('restart'), confirm: `再次点击确认重启：${label} 离线片刻后恢复。`, confirm2: true, busyLabel: '重启中', enableWhen: `service:${id}:up`, resultKeys: ['pid', 'elapsedMs'], ...(tRestart !== undefined ? { timeoutMs: tRestart } : {}) },
      ],
    });
  }
  return rows;
}

/**
 * 外部托管的只读行（不是插件服务，不由本面板启停）：LMC / 盒子。
 * DSH 桌面版已按用户要求移出面板；tts 已升级为插件受控行（随 plugins/tts 挂载/卸载）。
 */
const EXTERNAL_SERVICE_DECLS: ServiceDecl[] = [
  { id: 'lmc', label: 'LMC 本地模型', ownerPlugin: null, ports: [8080], managed: false, mode: 'external', includeInBatch: false, tokenFamily: null, actions: [] },
  { id: 'box', label: '盒子 TARS', ownerPlugin: null, ports: [3120], host: '192.168.3.81', managed: false, mode: 'external', includeInBatch: false, tokenFamily: null, actions: [] },
];


/* ------------------------------------------------------------------ */
/* 基础工具                                                             */
/* ------------------------------------------------------------------ */

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** 追加系统运维日志：action/pid/at/result（不记 token、不记请求体）。 */
function logOp(action: string, pid: number, result: string, detail?: string): void {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const at = new Date().toISOString();
    const extra = detail ? ` detail=${detail}` : '';
    appendFileSync(LOG_FILE, `${at} action=${action} pid=${pid} result=${result}${extra}\n`, {
      encoding: 'utf8',
    });
  } catch {
    /* 日志失败不影响请求主路径 */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 轮询直到端口不再 LISTEN（探活 false 即视为释放）；超时返回 false。 */
async function waitPortFree(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probePort(port, 600))) return true;
    await sleep(POLL_INTERVAL_MS);
  }
  return false;
}

/** 直连探活：回是否在听与耗时；loopback 走 probePort 口径。 */
async function probeHost(host: string, port: number, timeoutMs = 700): Promise<{ up: boolean; latencyMs: number }> {
  const start = Date.now();
  const up = host === '127.0.0.1' || host === 'localhost'
    ? await probePort(port, timeoutMs)
    : await new Promise<boolean>((resolve) => {
        let settled = false;
        const socket = net.connect({ host, port });
        const finish = (v: boolean): void => {
          if (settled) return;
          settled = true;
          try { socket.destroy(); } catch { /* ignore */ }
          resolve(v);
        };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
      });
  return { up, latencyMs: Date.now() - start };
}

/** 多组端口去重保序；undefined 元素按空数组处理。 */
function dedupPorts(...lists: (number[] | undefined)[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const list of lists) {
    for (const p of list ?? []) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out;
}

/** 任一端口在听即视为在跑；回状态与整体耗时。 */
async function portStatus(host: string, ports: number[]): Promise<{ up: boolean; latencyMs: number }> {
  let latencyMs = 0;
  let up = false;
  for (const port of ports) {
    const st = await probeHost(host, port);
    latencyMs = Math.max(latencyMs, st.latencyMs);
    if (st.up) { up = true; break; }
  }
  return { up, latencyMs };
}

/** 逻辑探活结果（无端口插件专用；pid 恒为 null）。 */
export type LivenessProbe = { up: boolean; latencyMs: number; pid: number | null };

/**
 * 无独立端口的插件（low-power）逻辑探活：桥在线且模式非 off 即视为在役。
 * 短超时 + 异常兜底 up:false，任何情况都不抛、不阻塞总控列表。
 */
export async function probeLowPowerLiveness(
  readSnapshot: () => Promise<Record<string, unknown>> = () => getLowPower(),
): Promise<LivenessProbe> {
  const startedAt = Date.now();
  try {
    const lp = await readSnapshot();
    const up = !!lp && lp.bridgeOnline === true && lp.mode !== 'off';
    return { up, latencyMs: Date.now() - startedAt, pid: null };
  } catch {
    return { up: false, latencyMs: Date.now() - startedAt, pid: null };
  }
}


/* ------------------------------------------------------------------ */
/* 自身编排（shutdown / restart；门链统一走 write-gate.ts）               */
/* ------------------------------------------------------------------ */

/** 异步收尾：停收新连接，close 回调退出；5 秒兜底强退。 */
function beginShutdown(server: Server, action: SystemAction): void {
  setImmediate(() => {
    try {
      server.close(() => {
        logOp(action, process.pid, 'closed');
        process.exit(0);
      });
    } catch {
      /* close 抛错也走兜底退出 */
    }
    setTimeout(() => {
      logOp(action, process.pid, 'fallback_exit');
      process.exit(0);
    }, SHUTDOWN_FALLBACK_MS).unref();
  });
}

/**
 * 重启编排：停收新连接 + 停插件释放镜像端口 → 清 keep-alive 连接 → 确认 3210 释放 →
 * 延迟 detached spawn 新 node → 等 wscript 交接完成并记日志 → 自身退出。
 */
async function runRestart(server: Server): Promise<void> {
  const oldPid = process.pid;
  try {
    server.close();
  } catch {
    /* 忽略：后续兜底退出 */
  }
  // 等 202 回执发完后强制断开空闲 keep-alive 连接，并停插件释放 3111/3151 镜像端口，防止新旧实例抢端口。
  await sleep(120);
  try {
    (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  } catch {
    /* 忽略 */
  }
  try {
    await disableAllPlugins();
  } catch {
    /* 忽略 */
  }

  const released = await waitPortFree(SELF_PORT, PORT_RELEASE_TIMEOUT_MS);
  if (!released) {
    logOp('restart', oldPid, 'port_not_released');
    setTimeout(() => process.exit(0), SHUTDOWN_FALLBACK_MS).unref();
    return;
  }

  await sleep(SPAWN_DELAY_MS);
  let childPid: number | null = null;
  try {
    const child = spawnHiddenWrap(NODE_EXE, join(REPO_ROOT, 'server', 'index.ts'), [], {
      tag: 'tars-restart',
      cwd: REPO_ROOT,
      env: { ...process.env, ...tempEnv() },
      logFile: join(LOG_DIR, 'service-restart.log'),
    });
    childPid = typeof child.pid === 'number' ? child.pid : null;
    const handoff = await new Promise<string>((resolve) => {
      let done = false;
      const finish = (tag: string): void => {
        if (done) return;
        done = true;
        resolve(tag);
      };
      child.once('exit', (code, sig) => finish(`wscriptExit=${code ?? sig ?? 'null'}`));
      child.once('error', (e) => finish(`wscriptErr=${e.message || String(e)}`));
      setTimeout(() => finish('wscriptWait=timeout'), 2000).unref();
    });
    logOp('restart', oldPid, 'spawned', `newPid=${childPid ?? '?'} ${handoff}`);
  } catch (err) {
    logOp('restart', oldPid, 'spawn_failed', (err as Error).message || String(err));
  }

  setTimeout(() => process.exit(0), 300).unref();
}

/* ------------------------------------------------------------------ */
/* 处理器                                                               */
/* ------------------------------------------------------------------ */

export function createSystemOpsHandlers(server: Server) {
  /** POST /api/system/shutdown */
  async function handleShutdown(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await handleWrite(req, res, {
      pluginId: PLUGIN_ID,
      tokenFamily: ACTION_FAMILY,
      actionFrom: 'body',
      allowedActions: [...ALLOWED_ACTIONS],
      actionDeniedError: 'invalid_action',
      handler: ({ action, body }) => {
        const act = (action || '').toLowerCase() as SystemAction;
        if (act !== 'shutdown') {
          sendJson(res, 400, { ok: false, error: 'invalid_action' });
          return;
        }
        if (body.instanceId !== undefined && body.instanceId !== instanceId) {
          sendJson(res, 409, { ok: false, error: 'instance_mismatch' });
          return;
        }

        logOp('shutdown', process.pid, 'accepted');
        sendJson(res, 202, { ok: true, action: act, pid: process.pid, accepted: true });
        beginShutdown(server, act);
      },
    });
  }

  /** POST /api/system/restart */
  async function handleRestart(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await handleWrite(req, res, {
      pluginId: PLUGIN_ID,
      tokenFamily: ACTION_FAMILY,
      actionFrom: 'body',
      allowedActions: [...ALLOWED_ACTIONS],
      actionDeniedError: 'invalid_action',
      handler: ({ action }) => {
        const act = (action || '').toLowerCase() as SystemAction;
        if (act !== 'restart') return;

        logOp('restart', process.pid, 'accepted');
        sendJson(res, 202, { ok: true, action: act, pid: process.pid, accepted: true });
        setImmediate(() => {
          void runRestart(server);
        });
      },
    });
  }

  /**
   * POST /api/system/services  body { action: 'start-all'|'stop-all'|'restart-all' }
   * 按插件声明的受控服务批量编排（顺序见 BATCH_ORDER_HINT）；复用 service-ops 的 getServiceSpec + runService，
   * 本路由不另写启停逻辑。某家失败不中断其余；总体 ok 随逐项结果聚合。tars 自身不纳入批量。
   */
  async function handleServicesPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await handleWrite(req, res, {
      pluginId: PLUGIN_ID,
      tokenFamily: ACTION_FAMILY,
      actionFrom: 'body',
      allowedActions: [...BATCH_ACTIONS],
      actionDeniedError: 'invalid_action',
      handler: async ({ action }) => {
        const batch = (action || '').toLowerCase() as BatchAction;
        const plan = BATCH_PLAN[batch];
        if (!plan) {
          sendJson(res, 400, { ok: false, error: 'invalid_action', allowed: [...BATCH_ACTIONS] });
          return;
        }

        const ids = listManagedServiceIds();
        const order = [...BATCH_ORDER_HINT.filter((id) => ids.includes(id)), ...ids.filter((id) => !BATCH_ORDER_HINT.includes(id))];
        const t0 = Date.now();
        const results: Record<string, unknown>[] = [];
        for (const id of order) {
          const spec = getServiceSpec(id);
          let item: Record<string, unknown>;
          if (!spec) {
            item = { id, ok: false, error: 'service_decl_missing' };
            results.push(item);
            continue;
          }
          try {
            const svcRes = await runService(spec, plan.serviceAction);
            item = { id, ok: svcRes.ok, elapsedMs: svcRes.elapsedMs };
            if (svcRes.pid !== null) item.pid = svcRes.pid;
            if (svcRes.already) item.already = true;
            if (svcRes.error) item.error = svcRes.error;
            if (svcRes.up && svcRes.up.length > 0) item.up = svcRes.up;
            if (svcRes.missing && svcRes.missing.length > 0) item.missing = svcRes.missing;
            // §12.5 期望态：批量 start/restart 成功清抑制并抬 up 覆盖；stop 成功写持久抑制、清 up 覆盖。
            // 幂等 already（本来就在跑/本来就停着）不登记，不把现状写成新期望；失败不写抑制。
            if (svcRes.ok && svcRes.already !== true) {
              if (plan.serviceAction === 'stop') suspendAndClear(id);
              else { clearSuspend(id); setManualUp(id); }
            }
            recordAction({
              pluginId: PLUGIN_ID,
              actionId: plan.actionId,
              method: 'POST',
              path: '/api/system/services',
              ok: svcRes.ok,
              ms: svcRes.elapsedMs,
            });
          } catch (err) {
            const elapsedMs = Date.now() - t0;
            item = { id, ok: false, elapsedMs, error: 'plugin_error', detail: (err as Error).message || String(err) };
            recordAction({
              pluginId: PLUGIN_ID,
              actionId: plan.actionId,
              method: 'POST',
              path: '/api/system/services',
              ok: false,
              ms: elapsedMs,
            });
          }
          results.push(item);
        }

        const elapsedMs = Date.now() - t0;
        const ok = results.every((r) => r.ok === true);
        logOp(batch, process.pid, ok ? 'batch_ok' : 'batch_partial', `items=${results.length}`);
        sendJson(res, 200, { ok, action: batch, results, elapsedMs });
      },
    });
  }

  /** GET /api/system/services：纯聚合：tars 自身行 + 插件自声明行 + 外部只读行；行数随插件启停/挂载自动变化，不含启停逻辑。 */
  async function handleServicesGet(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const enrich = (decl: ServiceDecl, host: string, up: boolean, pid: number | null, latencyMs: number) => {
      // probePorts 是内部探活集合，不进 JSON 回包；前端列展示仍用 decl.ports。
      const { probePorts: _probePorts, ...publicDecl } = decl;
      return {
        ...publicDecl,
        host,
        up,
        pid,
        latencyMs,
        /* 插件声明 mode 优先；未声明才回退 service-mode.ts，避免 tts 等继续被认成 external。 */
        mode: decl.mode ?? modeOf(decl.id),
        desired: resolveDesired(decl.id, up),
        idle: idleOf(decl.id, up),
      };
    };
    const rowFrom = async (decl: ServiceDecl) => {
      const host = decl.host || '127.0.0.1';
      /* tars 即本进程自身：pid 直取，up 恒为当前进程。 */
      if (decl.id === 'tars') {
        return enrich(decl, host, true, process.pid, 0);
      }
      /* 探活/PID 解析基于扩展端口（ports + readyPorts 去重）；展示端口保持 decl.ports 原样。 */
      const probePorts = decl.probePorts && decl.probePorts.length > 0 ? decl.probePorts : decl.ports;
      /* 无独立端口插件（low-power）：走语义探活，不再拿 TCP 端口判死活。 */
      if (decl.id === 'low-power') {
        const live = await probeLowPowerLiveness();
        return enrich(decl, host, live.up, live.pid, live.latencyMs);
      }
      if (probePorts.length === 0) {
        if (decl.healthPath && decl.healthPath.startsWith('/api/')) {
          const t0 = Date.now();
          const selfPort = Number(process.env.TARS_PORT || process.env.PORT || 3210) || 3210;
          try {
            const r = await fetch('http://127.0.0.1:' + selfPort + decl.healthPath, {
              signal: AbortSignal.timeout(2000),
            });
            if (r.ok) {
              const j = (await r.json().catch(() => ({}))) as {
                up?: boolean;
                running?: boolean;
                active?: boolean;
                pid?: number;
                worker?: { state?: string; pid?: number };
              };
              const up = Boolean(j?.up === true || j?.running === true || j?.active === true || j?.worker?.state === 'ready');
              const pid = typeof j?.pid === 'number'
                ? j.pid
                : (typeof j?.worker?.pid === 'number' ? j.worker.pid : null);
              return enrich(decl, host, up, pid, Date.now() - t0);
            }
          } catch {
            /* fallback to down */
          }
        }
        // 声明了 zero 端口且无有效 healthPath 探活：按「无端口」判 down，不做空端口 TCP 探测。
        return enrich(decl, host, false, null, 0);
      }
      const st = await portStatus(host, probePorts);
      /* up 才查 PID：按 probePorts 顺序串行试，命中第一个真实在听的端口即停；全都不在听则返回 null。 */
      let pid: number | null = null;
      if (st.up && !decl.host) {
        for (const port of probePorts) {
          pid = await findListenerPid(port);
          if (pid !== null) break;
        }
      }
      return enrich(decl, host, st.up, pid, st.latencyMs);
    };
    const pluginRows = await Promise.all(buildPluginManagedDecls().map(rowFrom));
    const services = [await rowFrom(SELF_DECL), ...pluginRows, ...(await Promise.all(EXTERNAL_SERVICE_DECLS.map(rowFrom)))];
    /* §12.4 健康比输入：ok/total 分母仍是全部行；常驻口径单独计数 resident.{total,up,down}。 */
    const resident = services.filter((s) => s.mode === 'resident');
    const summary = {
      total: services.length,
      ok: services.filter((s) => s.up).length,
      resident: {
        total: resident.length,
        up: resident.filter((s) => s.up).length,
        down: resident.filter((s) => !s.up).length,
      },
    };
    sendJson(res, 200, { ok: true, services, summary });
  }

  /* ---------------------------------------------------------------- */
  /* 自定义分组：GET 只读；POST 走统一写门链（create/update/delete/reorder） */
  /* ---------------------------------------------------------------- */

  /** 当前允许入组的受控服务 id 池：现算自插件自声明行，天然不含 tars 与只读 lmc/box；禁止硬编码清单。 */
  function availableGroupIds(): string[] {
    return buildPluginManagedDecls().map((d) => d.id);
  }

  /**
   * 成员清单规范化 + 合法性校验：去重保序；非数组 / 含未知或只读 id / 超单组上限 → null（非法）。
   */
  function resolveGroupMembers(raw: unknown, available: string[]): string[] | null {
    const normalized = normalizeMemberList(raw);
    if (normalized === null) return null;
    const avail = new Set(available);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const member of normalized) {
      if (typeof member !== 'string' || !avail.has(member)) return null;
      if (!seen.has(member)) {
        seen.add(member);
        out.push(member);
      }
    }
    if (out.length > MAX_MEMBERS_PER_GROUP) return null;
    return out;
  }

  /** GET /api/system/service-groups：无 token 只读；宽松读，脏项回落空表。 */
  async function handleGroupsGet(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const available = availableGroupIds();
    const file: GroupsFile = await readGroupsLenient(available);
    sendJson(res, 200, { ok: true, updatedAt: file.updatedAt, groups: file.groups, available });
  }

  /** POST /api/system/service-groups：四动作统一走 handleWrite 五门；本处理器不自写同源 / Content-Type / token 判断。 */
  async function handleGroupsPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await handleWrite(req, res, {
      pluginId: PLUGIN_ID,
      tokenFamily: ACTION_FAMILY,
      actionFrom: 'body',
      allowedActions: ['create', 'update', 'delete', 'reorder'],
      actionDeniedError: 'invalid_action',
      handler: async ({ action, body }) => {
        const act = action;
        const t0 = Date.now();
        const available = availableGroupIds();

        /** 审计：成功与失败分支（400/404/409/500）都登记；error 只存合规短机器码。 */
        const audit = (ok: boolean, error?: string): void => {
          recordAction({
            pluginId: PLUGIN_ID,
            actionId: 'service-groups-' + act,
            method: 'POST',
            path: '/api/system/service-groups',
            ok,
            ms: Date.now() - t0,
            ...(error ? { error } : {}),
          });
        };

        // 坏基线保护：严格读返回 null 说明文件损坏 / 版本不符，拒绝覆写，不写盘。
        const baseline = await readGroupsStrict(available);
        if (baseline === null) {
          sendJson(res, 500, { ok: false, error: 'persist_failed' });
          audit(false, 'persist_failed');
          return;
        }
        const groups: ServiceGroup[] = baseline.groups.map((g) => ({ ...g, members: [...g.members] }));

        const reject = (status: number, error: string, extra?: Record<string, unknown>): void => {
          sendJson(res, status, { ok: false, error, ...extra });
          audit(false, error);
        };

        /** reassign 语义：把成员从其它组原子摘除（excludeId 为本次编辑的组时不动它自身）。 */
        const detachFromOtherGroups = (member: string, excludeId: string | undefined): void => {
          for (const g of groups) {
            if (g.id === excludeId) continue;
            g.members = g.members.filter((m) => m !== member);
          }
        };

        let nextGroups: ServiceGroup[];
        let editedId: string | undefined;

        if (act === 'create') {
          if (groups.length >= MAX_GROUPS) {
            reject(400, 'invalid_group');
            return;
          }
          const name = validateGroupName(body.name);
          if (typeof name !== 'string' || name === '') {
            reject(400, 'invalid_group');
            return;
          }
          const members = resolveGroupMembers(body.members, available);
          if (members === null) {
            reject(400, 'invalid_group');
            return;
          }
          if (findGroupByName(groups, name)) {
            reject(409, 'group_exists');
            return;
          }

          const reassign = body.reassign === true;
          const conflicts: { member: string; groupId: string; groupName: string }[] = [];
          for (const member of members) {
            const owner = findMemberOwner(groups, member);
            if (owner && !reassign) {
              conflicts.push({ member, groupId: owner.id, groupName: owner.name });
            }
          }
          if (conflicts.length > 0) {
            reject(409, 'group_member_conflict', { conflicts });
            return;
          }
          if (reassign) {
            for (const member of members) detachFromOtherGroups(member, undefined);
          }

          const group: ServiceGroup = { id: generateGroupId(), name, order: groups.length, members };
          nextGroups = [...groups, group];
          editedId = group.id;
        } else if (act === 'update') {
          const id = typeof body.id === 'string' ? body.id : '';
          const target = groups.find((g) => g.id === id);
          if (!target) {
            reject(404, 'group_not_found');
            return;
          }

          let name = target.name;
          if (body.name !== undefined) {
            const parsed = validateGroupName(body.name);
            if (typeof parsed !== 'string' || parsed === '') {
              reject(400, 'invalid_group');
              return;
            }
            name = parsed;
          }
          let members = target.members;
          if (body.members !== undefined) {
            const parsed = resolveGroupMembers(body.members, available);
            if (parsed === null) {
              reject(400, 'invalid_group');
              return;
            }
            members = parsed;
          }
          if (findGroupByName(groups, name, target.id)) {
            reject(409, 'group_exists');
            return;
          }

          const reassign = body.reassign === true;
          const conflicts: { member: string; groupId: string; groupName: string }[] = [];
          for (const member of members) {
            const owner = findMemberOwner(groups, member, target.id);
            if (owner && !reassign) {
              conflicts.push({ member, groupId: owner.id, groupName: owner.name });
            }
          }
          if (conflicts.length > 0) {
            reject(409, 'group_member_conflict', { conflicts });
            return;
          }
          if (reassign) {
            for (const member of members) detachFromOtherGroups(member, target.id);
          }

          target.name = name;
          target.members = [...members];
          nextGroups = [...groups];
          editedId = target.id;
        } else if (act === 'delete') {
          const id = typeof body.id === 'string' ? body.id : '';
          const target = groups.find((g) => g.id === id);
          if (!target) {
            reject(404, 'group_not_found');
            return;
          }
          nextGroups = groups.filter((g) => g.id !== id).map((g, i) => ({ ...g, order: i }));
        } else if (act === 'reorder') {
          const order = normalizeMemberList(body.order);
          if (order === null || order.length !== groups.length) {
            reject(400, 'invalid_group');
            return;
          }
          const ids = new Set(groups.map((g) => g.id));
          if (order.some((id) => typeof id !== 'string' || !ids.has(id))) {
            reject(400, 'invalid_group');
            return;
          }
          if (new Set(order).size !== order.length) {
            reject(400, 'invalid_group');
            return;
          }
          nextGroups = order.map((id, i) => {
            const g = groups.find((x) => x.id === id);
            return g ? { ...g, order: i } : { id, name: '', order: i, members: [] };
          });
        } else {
          // 白名单外动作理论上已被门 5 拦截；兜底拒绝。
          reject(400, 'invalid_action');
          return;
        }

        let persisted: { updatedAt: string | null; groups: ServiceGroup[] };
        try {
          persisted = await writeGroupsAtomic(nextGroups);
        } catch {
          reject(500, 'persist_failed');
          return;
        }

        const groupOut = editedId
          ? persisted.groups.find((g) => g.id === editedId)
          : undefined;
        sendJson(res, 200, {
          ok: true,
          updatedAt: persisted.updatedAt,
          groups: persisted.groups,
          ...(groupOut ? { group: groupOut } : {}),
        });
        audit(true);
      },
    });
  }

  return {
    handleShutdown,
    handleRestart,
    handleServicesGet,
    handleServicesPost,
    handleGroupsGet,
    handleGroupsPost,
  };
}
