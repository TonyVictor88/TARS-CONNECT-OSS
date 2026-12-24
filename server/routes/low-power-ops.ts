/**
 * W17 · POST /api/low-power —— 「低功耗常驻」插件写路由（核心路由）
 *
 * 闸位：统一走 handleWrite（同源门 → Content-Type → JSON 门 → 一次性绑定 token → 动作白名单），
 * pluginId / tokenFamily 都是 'low-power'，token 由前端 POST /api/tokens {pluginId:'low-power', action:'low-power'} 现签。
 *
 * 业务白名单（normalizeLowPowerPatch，纯函数，单测断言）：
 *  - 放行 mode / model / highIntervalMs / standbyIntervalMs / nightIntervalMs / softWakeCooldownMs / triggerNow；
 *  - baseURL 一律拒收：服务端把地址写死本机 127.0.0.1:<localModel>/v1，绝不允许改成外部云端地址；
 *  - 数值越界 / 类型不符 ⇒ 400 invalid_value；白名单外键 ⇒ 400 invalid_field。
 *
 * 落盘顺序：
 *  ① 先读当前快照（拿 activeModel 用于 model='auto' 的实际解析）；
 *  ② 桥在线 ⇒ 透传 3100 POST /api/low-power（model 原样透传：'auto' 由桥侧每跳实测跟随，服务端
 *     绝不把它覆写成具体模型名——否则 config.json 里的 "auto" 会被永久写死；具体模型名同样原样透传）；
 *  ③ 桥离线 / 透传失败 ⇒ 本地兜底落盘 config.json 的 socialV2.lowPower（备份 + 原子写 + 读回），
 *     返回明确可读的状态（“重启桥后生效”），**绝不 500 崩脸**；
 *  ④ 桥回执里的 rejected 如实透出，不吞。
 *  ⑤ 桥在线且 patch 带 localModel 时，服务端再 best-effort 本地落盘一次（只带这一个键）：桥侧白名单不认
 *     该键时下一跳 GET 仍能从本机 config.json 读回；落盘失败不影响主回包（回 localModelSaved=false）。
 *
 * W20B · 生命周期三路由（POST /api/low-power/start|stop|restart）：
 *  - 与配置写共用同一套 handleWrite 门链与进程内串行锁，token 族仍是 'low-power'；
 *  - start：已运行 ⇒ 保持并回最新状态（already:true）；off ⇒ 启动到 vrr（LMC 在线）或 subtick；
 *  - stop：写 mode:'off'，回 portsReleased:true（无独立端口，停服即释放全部依赖）；
 *  - restart：off ⇒ subtick；运行中 ⇒ 保留现模式并带 triggerNow:true 立刻巡检一跳。
 *
 * 安全边界：控制台令牌只在服务端读取使用，绝不进响应体；响应不含 QQ 号 / 私聊正文。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../plugins/write-gate.ts';
import {
  AWARENESS_GEARS,
  AWARENESS_GEAR_POLICIES,
  getLowPower,
  normalizeLowPowerPatch,
  proxyAwarenessGear,
  proxyLowPowerPost,
  readLocalLowPowerConfig,
  resolveModelChoice,
  saveLowPowerConfig,
  type LowPowerDeps,
} from '../data/local/low-power.ts';
import {
  STANDALONE_DEFAULT_PORT_BY_MODEL,
  STANDALONE_PORTS,
  getStandaloneModelsStatus,
  resolveStandaloneModel,
  startStandaloneModel,
  stopStandaloneAndWait,
} from '../data/local/standalone-llm.ts';

const LOW_POWER_PLUGIN_ID = 'low-power';
const LIFECYCLE_ACTIONS = ['start', 'stop', 'restart'] as const;
export type LowPowerLifecycleAction = (typeof LIFECYCLE_ACTIONS)[number];

/** 进程内串行锁：避免两次写叠加造成读回/桥同步竞态。 */
let writeBusy = false;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** 测试可注入：所有真实副作用（快照 / 桥透传 / 本地落盘 / 小模型收回）都能替换成桩。 */
export type LowPowerOpsDeps = {
  snapshot?: (deps?: LowPowerDeps) => Promise<Record<string, unknown>>;
  proxyPost?: typeof proxyLowPowerPost;
  saveConfig?: typeof saveLowPowerConfig;
  /** W71：离开独立小模型模式时收回本服务托管的模型；默认 stopStandaloneAndWait。 */
  stop?: (input: { model?: string; port?: number }) => Record<string, unknown>;
  /** W172：切挡写透传（先 vivian 3220，再桥 3100 兜底）；默认 proxyAwarenessGear。 */
  awarenessPost?: typeof proxyAwarenessGear;
  strictDshAuthoritative?: boolean;
};

/** 切挡意图校验：只认 gear / gearPolicy 两个白名单字段，非法值一律 400。 */
export function extractAwarenessIntent(
  body: Record<string, unknown>,
): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string; field: string } | null {
  const hasGear = Object.prototype.hasOwnProperty.call(body ?? {}, 'gear');
  const hasPolicy = Object.prototype.hasOwnProperty.call(body ?? {}, 'gearPolicy');
  if (!hasGear && !hasPolicy) return null;
  const payload: Record<string, unknown> = {};
  if (hasGear) {
    const gear = typeof body.gear === 'string' ? body.gear.trim().toLowerCase() : '';
    if (!(AWARENESS_GEARS as readonly string[]).includes(gear)) {
      return { ok: false, error: 'invalid_value', field: 'gear' };
    }
    payload.gear = gear;
  }
  if (hasPolicy) {
    const policy = typeof body.gearPolicy === 'string' ? body.gearPolicy.trim().toLowerCase() : '';
    if (!(AWARENESS_GEAR_POLICIES as readonly string[]).includes(policy)) {
      return { ok: false, error: 'invalid_value', field: 'gearPolicy' };
    }
    payload.gearPolicy = policy;
  }
  return { ok: true, payload };
}

type WriteOutcome = { status: number; payload: Record<string, unknown> };

/**
 * 是否属于「离开独立小模型模式」：
 * - off / subtick：明确关闭或回 0 模型机械模式；
 * - vrr + 显式 localModel:''：从独立端点回 LMC 动态。
 * vrr + standalone:<port>（接管/恢复小模型）绝不算离开，不能误停。
 */
function leavesStandaloneMode(patch: Record<string, unknown>): boolean {
  const mode = patch.mode;
  if (mode === 'off' || mode === 'subtick') return true;
  return mode === 'vrr'
    && Object.prototype.hasOwnProperty.call(patch, 'localModel')
    && patch.localModel === '';
}

/** 成功写入配置后收回全部托管小模型；stop 失败不推翻配置成功，但如实回带错误。 */
async function standaloneReclaimFields(
  patch: Record<string, unknown>,
  deps: LowPowerOpsDeps,
): Promise<Record<string, unknown>> {
  if (!leavesStandaloneMode(patch)) return {};
  try {
    const out = await (deps.stop ?? stopStandaloneAndWait)({});
    if (out && out.ok === false) {
      return { standaloneStopped: Number(out.stopped) || 0, standaloneReclaimError: String(out.error ?? 'stop_failed') };
    }
    return { standaloneStopped: Number(out?.stopped) || 0 };
  } catch (error) {
    return { standaloneStopped: 0, standaloneReclaimError: String((error as Error)?.message ?? error) };
  }
}

/** 读当前快照；失败不抛，回空对象（写路径仍按白名单与兜底口径继续）。 */
async function readSnapshot(deps: LowPowerOpsDeps): Promise<Record<string, unknown>> {
  try {
    return await (deps.snapshot ?? getLowPower)({});
  } catch {
    return {};
  }
}

/**
 * 统一落盘编排：桥在线透传 3100，桥离线本地兜底落盘。
 * 返回 {status,payload}，由调用方（配置写 / 生命周期写）各自组装最终回包。
 */
async function applyPatch(
  patch: Record<string, unknown>,
  deps: LowPowerOpsDeps,
  rejected: string[],
): Promise<WriteOutcome> {
  // ① 读当前快照（桥离线时也在本地探 LMC），只为解析 model='auto'
  const snapshot = await readSnapshot(deps);

  const requestedModel = typeof patch.model === 'string' ? patch.model : null;
  const resolved = resolveModelChoice({
    requested: requestedModel,
    activeModel: snapshot.activeModel,
    detectedModels: snapshot.detectedModels,
  });

  // bridge（qq-bridge/src/low-power.mjs）已原生支持 model:'auto'（开啥用啥、多模型优先 LMC CHAT），
  // 因此一律原样透传：'auto' 与具体模型名都不改写，解析结果只用于响应里的 resolvedModel / warnings。
  const bridgeBody: Record<string, unknown> = { ...patch };
  if (requestedModel !== null && requestedModel !== 'auto') bridgeBody.model = resolved.effective;

  // ② 桥在线优先透传（热生效，不用重启）
  const proxied = await (deps.proxyPost ?? proxyLowPowerPost)(bridgeBody);
  if (proxied.ok) {
    const r = proxied.response;
    // 桥侧白名单不认 localModel 时可能把它回进 rejected；服务端再本地兜底落盘一次，保证下一跳 GET 能读回。
    let localModelSaved = true;
    if ('localModel' in patch) {
      try {
        const savedLocal = await (deps.saveConfig ?? saveLowPowerConfig)({ localModel: patch.localModel });
        localModelSaved = savedLocal.ok !== false;
      } catch {
        localModelSaved = false;
      }
    }
    // W74：桥侧白名单不认识独立小模型卸载键时，服务端仍本地落盘一份，保证下一跳 GET / 启动默认能读回。
    const standaloneKeys = ['standaloneCtxSize', 'standaloneNoKvOffload', 'standaloneGpuLayers', 'standaloneVramLimitMiB']
      .filter((key) => key in patch);
    let standaloneSaved: boolean | null = null;
    if (standaloneKeys.length > 0) {
      try {
        const savedSa = await (deps.saveConfig ?? saveLowPowerConfig)(
          Object.fromEntries(standaloneKeys.map((key) => [key, patch[key]])),
        );
        standaloneSaved = savedSa.ok !== false;
      } catch {
        standaloneSaved = false;
      }
    }
    return {
      status: 200,
      payload: {
        ok: true,
        via: 'bridge',
        mode: r.mode ?? patch.mode ?? snapshot.mode ?? null,
        model: requestedModel ?? (typeof r.model === 'string' ? r.model : null),
        localModel: typeof r.localModel === 'string' ? r.localModel : (typeof patch.localModel === 'string' ? patch.localModel : null),
        resolvedModel: resolved.effective,
        applied: r.applied ?? null,
        rejected: Array.isArray(r.rejected) ? r.rejected : rejected,
        localModelSaved,
        ...(standaloneSaved !== null ? { standaloneSaved } : {}),
        bridge: { online: true, applied: true, note: '已透传 3100 并热生效（low-power 配置已写回 qq-bridge/config.json）。' },
        // auto 不再由服务端改写：只在能实测到本机活动模型时给一条「桥侧跟随」的友好提示。
        warnings: resolved.requested === 'auto' && snapshot.activeModel
          ? [`model=auto 由桥侧实测跟随（当前本机活动模型 ${resolved.effective}，来源 ${resolved.source}）`]
          : [],
        ...(await standaloneReclaimFields(patch, deps)),
      },
    };
  }

  // ③ 桥离线 / 透传失败：本地兜底落盘，明确提示重启生效，不崩 500。
  const saved = await (deps.saveConfig ?? saveLowPowerConfig)(patch);
  if (!saved.ok) {
    return { status: 500, payload: { ok: false, error: saved.error } };
  }
  return {
    status: 200,
    payload: {
      ok: true,
      via: 'config',
      saved: true,
      mode: saved.config.mode ?? patch.mode ?? null,
      model: saved.config.model ?? requestedModel ?? 'auto',
      localModel: saved.config.localModel ?? patch.localModel ?? null,
      resolvedModel: resolved.effective,
      applied: patch,
      rejected,
      backup: saved.backup,
      bridge: {
        online: false,
        applied: false,
        note: `桥离线（${proxied.error}）：配置已落盘到 qq-bridge/config.json，桥重启后生效。`,
      },
      ...(await standaloneReclaimFields(patch, deps)),
    },
  };
}

/**
 * POST /api/low-power 编排。
 * @param req / res 原始 HTTP 对象（由 server/index.ts 分发进来）
 * @param deps 可选注入（单测用；生产不传）
 */
export async function handleLowPowerPost(
  req: IncomingMessage,
  res: ServerResponse,
  deps: LowPowerOpsDeps = {},
): Promise<void> {
  await handleWrite(req, res, {
    pluginId: LOW_POWER_PLUGIN_ID,
    tokenFamily: LOW_POWER_PLUGIN_ID,
    badJsonError: 'bad_request',
    handler: async ({ body }) => {
      // W172：切挡写优先分流（gear/gearPolicy 不属配置白名单，必须在 normalizeLowPowerPatch 之前）
      const intent = extractAwarenessIntent(body);
      if (intent && !intent.ok) {
        sendJson(res, 400, { ok: false, error: intent.error, field: intent.field });
        return;
      }
      if (intent && intent.ok) {
        if (writeBusy) {
          sendJson(res, 409, { ok: false, error: 'inflight' });
          return;
        }
        writeBusy = true;
        try {
          const strictDsh = deps.strictDshAuthoritative === true || process.env.TARS_DSH_AUTHORITATIVE === '1';
          const out = deps.awarenessPost
            ? await deps.awarenessPost(intent.payload)
            : await proxyAwarenessGear(intent.payload, { strictDshAuthoritative: strictDsh });
          const gear = out.ok ? (out.response.gear ?? null) : null;
          const gearPolicy = out.ok ? (out.response.gearPolicy ?? null) : null;
          // 切挡写失败绝不伪造成功或回显未确认的目标档位 (#03 fix)。
          sendJson(res, 200, out.ok
            ? { ok: true, gear, gearPolicy, via: out.via }
            : { ok: false, error: out.error, gear, gearPolicy, via: null });
        } finally {
          writeBusy = false;
        }
        return;
      }

      // 业务白名单校验（纯函数）
      const norm = normalizeLowPowerPatch(body);
      if (!norm.ok) {
        sendJson(res, 400, { ok: false, error: norm.error, field: norm.field });
        return;
      }

      if (writeBusy) {
        sendJson(res, 409, { ok: false, error: 'inflight' });
        return;
      }
      writeBusy = true;
      try {
        const out = await applyPatch(
          norm.patch as Record<string, unknown>,
          deps,
          Array.isArray(norm.rejected) ? norm.rejected : [],
        );
        sendJson(res, out.status, out.payload);
      } finally {
        writeBusy = false;
      }
    },
  });
}

/**
 * POST /api/low-power/{start|stop|restart} 生命周期编排（无独立端口，按语义启停）。
 * 门链与配置写完全一致（同源 / JSON / 一次性 token（族 low-power）/ 动作白名单）。
 */
export async function handleLowPowerLifecycle(
  req: IncomingMessage,
  res: ServerResponse,
  action: LowPowerLifecycleAction,
  deps: LowPowerOpsDeps = {},
): Promise<void> {
  if (!LIFECYCLE_ACTIONS.includes(action)) {
    sendJson(res, 400, { ok: false, error: 'invalid_action' });
    return;
  }
  await handleWrite(req, res, {
    pluginId: LOW_POWER_PLUGIN_ID,
    tokenFamily: LOW_POWER_PLUGIN_ID,
    // 动作取自路径尾段（/start|/stop|/restart），body 只作排空；前端可发 {}。
    actionFrom: 'pathTail',
    allowedActions: [action],
    requireJsonBody: false,
    badJsonError: 'bad_request',
    handler: async () => {
      const startedAt = Date.now();
      const snapshot = await readSnapshot(deps);
      const current = typeof snapshot.mode === 'string' ? snapshot.mode : '';
      const lmcOnline = snapshot.lmcOnline === true;

      // 已运行（非 off）的 start 只回最新状态，不重复落盘。
      if (action === 'start' && current !== '' && current !== 'off') {
        sendJson(res, 200, {
          ok: true,
          mode: current,
          pid: null,
          elapsedMs: Date.now() - startedAt,
          already: true,
        });
        return;
      }

      let patch: Record<string, unknown>;
      let restoreHint = '';
      if (action === 'stop') {
        patch = { mode: 'off' };
      } else if (action === 'start') {
        // W51：上次是小模型模式且该端口仍在 running ⇒ 恢复 vrr + 原 localModel；
        //       小模型没在跑就安全回机械/动态，绝不偷偷拉起 9B 重模型。
        const snapshotLocal = typeof snapshot.localModel === 'string' ? snapshot.localModel.trim() : '';
        const localHit = /^standalone:(\d+)$/.exec(snapshotLocal);
        const localPort = localHit ? Number(localHit[1]) : null;
        const managed = Array.isArray(snapshot.standaloneManaged) ? snapshot.standaloneManaged : [];
        const restoreRunning = localPort !== null && managed.some((m) => {
          const rec = m && typeof m === 'object' ? (m as Record<string, unknown>) : {};
          return Number(rec.port) === localPort && String(rec.status ?? '') === 'running';
        });
        if (restoreRunning && localPort !== null) {
          patch = { mode: 'vrr', localModel: `standalone:${localPort}` };
        } else {
          patch = { mode: lmcOnline ? 'vrr' : 'subtick' };
          if (localPort !== null) restoreHint = `上次的小模型端点 :${localPort} 未在运行，已回 ${lmcOnline ? 'LMC 动态' : '机械模式'}（不会自动拉起小模型）`;
        }
      } else if (current === '' || current === 'off') {
        patch = { mode: 'subtick' };
      } else {
        // 运行中重启：保留现模式，立刻巡检一跳。
        patch = { mode: current, triggerNow: true };
      }

      if (writeBusy) {
        sendJson(res, 409, { ok: false, error: 'inflight' });
        return;
      }
      writeBusy = true;
      try {
        const out = await applyPatch(patch, deps, []);
        if (out.status !== 200) {
          sendJson(res, out.status, out.payload);
          return;
        }
        const mode = typeof out.payload.mode === 'string' && out.payload.mode !== ''
          ? out.payload.mode
          : (typeof patch.mode === 'string' ? patch.mode : null);
        const payload: Record<string, unknown> = {
          ok: true,
          mode,
          pid: null,
          elapsedMs: Date.now() - startedAt,
          via: out.payload.via ?? null,
          ...(restoreHint ? { restoreHint } : {}),
        };
        // 无独立端口：停止即释放全部依赖（桥透传/落盘都断开，不再产笔记）。
        if (action === 'stop') payload.portsReleased = true;
        // W71：把 applyPatch 已执行的小模型收回结果透出给前端（0 也如实回报）。
        if ('standaloneStopped' in out.payload) payload.standaloneStopped = out.payload.standaloneStopped;
        if (typeof out.payload.standaloneReclaimError === 'string' && out.payload.standaloneReclaimError) {
          payload.standaloneReclaimError = out.payload.standaloneReclaimError;
        }
        sendJson(res, 200, payload);
      } finally {
        writeBusy = false;
      }
    },
  });
}

/* ------------------------------------------------------------------ */
/* W45 · POST /api/low-power/standalone —— 独立小模型托管启停          */
/* 同一 handleWrite 五道门 + 一次性 token（族 low-power）；            */
/* action='start'|'stop'|'use'，modelId 必填，port 只能取 8084/8085/8090。*/
/* W47：start 带 activate:true 时顺带把低功耗调度切到该端点（vrr/auto）；*/
/*      use 只切端点；stop 若停的是当前活跃端点会如实标注。              */
/* ------------------------------------------------------------------ */

export type LowPowerStandaloneDeps = LowPowerOpsDeps & {
  start?: (input: { model: string; port?: number; ctxSize?: number; noKvOffload?: boolean; gpuLayers?: number | null; vramLimitMiB?: number | null }) => Promise<Record<string, unknown>>;
};

const STANDALONE_ACTIONS = ['start', 'stop', 'use'] as const;

/** 接管低功耗要落的四个键：端点锁 127.0.0.1:<port>/v1，model 保持 auto（桥侧每跳实测跟随）。 */
function standaloneEndpointPatch(port: number): Record<string, unknown> {
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    localModel: `standalone:${port}`,
    mode: 'vrr',
    model: 'auto',
  };
}

/** 快照 localModel 是 'standalone:<port>' 时回该端口，否则 null（判断停掉的是不是当前活跃端点）。 */
function activeStandalonePort(snapshot: Record<string, unknown>): number | null {
  const raw = typeof snapshot.localModel === 'string' ? snapshot.localModel.trim() : '';
  if (!raw.startsWith('standalone:')) return null;
  const port = Number(raw.slice('standalone:'.length));
  return Number.isInteger(port) ? port : null;
}

/** start 的真实状态归一：优先读 out.status，其次按 ok 推（老版 standalone-llm 没有 status 字段）。 */
function standaloneStatusOf(out: Record<string, unknown>): 'starting' | 'running' | 'failed' {
  const raw = typeof out.status === 'string' ? out.status.trim().toLowerCase() : '';
  if (raw === 'starting' || raw === 'running' || raw === 'failed') return raw;
  return out.ok === true ? 'running' : 'failed';
}

/** 端口只允许独立档（8080 / 8083 永远不可能落进来）。W51：导出给 see-ops 复用同一份校验。 */
export function validateStandalonePort(raw: unknown): { ok: true; port: number | undefined } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, port: undefined };
  const n = Number(raw);
  if (!Number.isInteger(n) || !STANDALONE_PORTS.includes(n)) return { ok: false };
  return { ok: true, port: n };
}

/** W74：从 start body 读取并校验独立小模型卸载参数；body 缺省 ⇒ 交给 standalone-llm 的 96K/999/不限默认。 */
function readStandaloneStartOptions(body: Record<string, unknown>):
  | { ok: true; options: { ctxSize?: number; noKvOffload?: boolean; gpuLayers?: number | null; vramLimitMiB?: number | null } }
  | { ok: false; field: string } {
  const options: { ctxSize?: number; noKvOffload?: boolean; gpuLayers?: number | null; vramLimitMiB?: number | null } = {};
  const ctxRaw = body.ctxSize ?? body.standaloneCtxSize;
  if (ctxRaw !== undefined && ctxRaw !== null && ctxRaw !== '') {
    const n = Number(ctxRaw);
    if (!Number.isInteger(n) || n < 512 || n > 131072) return { ok: false, field: 'ctxSize' };
    options.ctxSize = n;
  }
  const kvRaw = body.noKvOffload ?? body.standaloneNoKvOffload;
  if (kvRaw !== undefined && kvRaw !== null) {
    if (typeof kvRaw !== 'boolean') return { ok: false, field: 'noKvOffload' };
    options.noKvOffload = kvRaw;
  }
  const layersRaw = body.gpuLayers ?? body.standaloneGpuLayers;
  if (layersRaw !== undefined && layersRaw !== null && layersRaw !== '') {
    const n = Number(layersRaw);
    if (!Number.isInteger(n) || n < 0 || n > 999) return { ok: false, field: 'gpuLayers' };
    options.gpuLayers = n;
  }
  const vramRaw = body.vramLimitMiB ?? body.standaloneVramLimitMiB;
  if (vramRaw !== undefined && vramRaw !== null && vramRaw !== '') {
    const n = Number(vramRaw);
    if (!Number.isInteger(n) || n < 0 || n > 262144) return { ok: false, field: 'vramLimitMiB' };
    options.vramLimitMiB = n;
  }
  return { ok: true, options };
}

/**
 * POST /api/low-power/standalone 编排：
 *  - start：argv 数组 spawn llama-server（127.0.0.1 + 独立端口），回 pid / port / gpu；
 *  - stop：只杀托管表内记录过的 pid，回 stopped 计数（未在托管 ⇒ stopped:0，幂等）；
 *  - Android 端托管被拒（409 + offloadHint），由 standalone-llm 统一给口径。
 */
export async function handleLowPowerStandalonePost(
  req: IncomingMessage,
  res: ServerResponse,
  deps: LowPowerStandaloneDeps = {},
): Promise<void> {
  await handleWrite(req, res, {
    pluginId: LOW_POWER_PLUGIN_ID,
    tokenFamily: LOW_POWER_PLUGIN_ID,
    actionFrom: 'body',
    allowedActions: [...STANDALONE_ACTIONS],
    badJsonError: 'bad_request',
    handler: async ({ action, body }) => {
      const modelRaw = typeof body.modelId === 'string' && body.modelId.trim() !== ''
        ? body.modelId
        : typeof body.model === 'string' && body.model.trim() !== '' ? body.model : '';
      const modelId = modelRaw.trim();
      if (modelId === '') {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'modelId' });
        return;
      }
      const portCheck = validateStandalonePort(body.port);
      if (!portCheck.ok) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'port', allowed: [...STANDALONE_PORTS] });
        return;
      }
      const optionsCheck = readStandaloneStartOptions(body);
      if (!optionsCheck.ok) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: optionsCheck.field });
        return;
      }

      if (writeBusy) {
        sendJson(res, 409, { ok: false, error: 'inflight' });
        return;
      }
      writeBusy = true;
      try {
        if (action === 'start') {
          const startedAt = Date.now();
          const persisted = readLocalLowPowerConfig();
          const out = await (deps.start ?? startStandaloneModel)({
            model: modelId,
            port: portCheck.port,
            ctxSize: optionsCheck.options.ctxSize ?? persisted.standaloneCtxSize,
            noKvOffload: optionsCheck.options.noKvOffload ?? persisted.standaloneNoKvOffload,
            gpuLayers: optionsCheck.options.gpuLayers ?? persisted.standaloneGpuLayers,
            vramLimitMiB: optionsCheck.options.vramLimitMiB ?? persisted.standaloneVramLimitMiB,
          });
          const status = standaloneStatusOf(out);
          if (out.ok !== true || status === 'failed') {
            const isAndroid = out.error === 'android_not_supported';
            const lastError = String(out.lastError ?? out.error ?? 'start_failed').slice(0, 200);
            const detail = String(out.detail ?? out.lastError ?? '').slice(0, 400);
            const logTail = Array.isArray(out.logTail)
              ? (out.logTail as unknown[]).map((line) => String(line).slice(0, 200)).slice(-3)
              : [];
            // 立即失败必须如实回失败（502；Android 宿主 409 + offloadHint），绝不假装启动成功。
            sendJson(res, isAndroid ? 409 : 502, {
              ok: false,
              action: 'start',
              status: 'failed',
              modelId,
              error: lastError,
              detail,
              ...(logTail.length ? { logTail } : {}),
              ...(out.offloadHint ? { offloadHint: out.offloadHint } : {}),
            });
            return;
          }
          const startedPort = Number(out.port);
          let activation: Record<string, unknown> | null = null;
          // 「启动并接管低功耗」：起来了才接管；接管本身失败只降级提示，不推翻已成功的启动。
          if (body.activate === true && Number.isInteger(startedPort) && STANDALONE_PORTS.includes(startedPort)) {
            const applied = await applyPatch(standaloneEndpointPatch(startedPort), deps, []);
            activation = {
              ok: applied.status === 200,
              baseURL: `http://127.0.0.1:${startedPort}/v1`,
              localModel: `standalone:${startedPort}`,
              mode: 'vrr',
              model: 'auto',
              via: applied.payload.via ?? null,
              note: applied.status === 200
                ? '已把低功耗调度切到该独立端点（mode=vrr / model=auto）。'
                : `启动成功但接管低功耗失败：${String(applied.payload.error ?? applied.status)}`,
            };
          }
          sendJson(res, 200, {
            ok: true,
            action: 'start',
            status,
            modelId: out.modelId ?? modelId,
            pid: out.pid ?? null,
            port: Number.isInteger(startedPort) ? startedPort : null,
            already: out.already === true,
            adopted: out.adopted === true,
            llamaServer: out.llamaServer ?? null,
            args: Array.isArray(out.args) ? out.args : [],
            gpuIndex: out.gpuIndex ?? '',
            gpuUuid: out.gpuUuid ?? '',
            ctxSize: out.ctxSize ?? null,
            noKvOffload: out.noKvOffload === true,
            gpuLayers: out.gpuLayers ?? null,
            vramLimitMiB: out.vramLimitMiB ?? null,
            elapsedMs: Date.now() - startedAt,
            ...(activation ? { activation } : {}),
            note: '独立小模型只绑 127.0.0.1 的独立端口（8084/8085/8090），未占用 8080 LMC / 8083 ninfermax。',
          });
          return;
        }

        if (action === 'use') {
          const usePort = portCheck.port;
          if (usePort === undefined) {
            sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'port', allowed: [...STANDALONE_PORTS] });
            return;
          }
          const applied = await applyPatch(standaloneEndpointPatch(usePort), deps, []);
          const snapshotAfter = await readSnapshot(deps);
          const managed = Array.isArray(snapshotAfter.standaloneManaged)
            ? snapshotAfter.standaloneManaged.some((m) => Number((m as Record<string, unknown>).port) === usePort)
            : false;
          if (applied.status !== 200) {
            sendJson(res, applied.status, {
              ok: false,
              action: 'use',
              port: usePort,
              error: String(applied.payload.error ?? 'use_failed'),
            });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            action: 'use',
            port: usePort,
            baseURL: `http://127.0.0.1:${usePort}/v1`,
            localModel: `standalone:${usePort}`,
            mode: 'vrr',
            model: 'auto',
            via: applied.payload.via ?? null,
            managed,
            note: `低功耗调度已切到 127.0.0.1:${usePort}（未动 LMC 8080 / ninfermax 8083）。`,
          });
          return;
        }

        const snapshotBefore = await readSnapshot(deps);
        const activeBefore = activeStandalonePort(snapshotBefore);
        const out = await (deps.stop ?? stopStandaloneAndWait)({ model: modelId, port: portCheck.port });
        if (out.ok !== true) {
          sendJson(res, 400, { ok: false, error: out.error, detail: out.detail });
          return;
        }
        const stoppedPort = portCheck.port !== undefined ? portCheck.port : null;
        const releasedActive = Number(out.stopped) > 0 && stoppedPort !== null && activeBefore === stoppedPort;
        sendJson(res, 200, {
          ok: true,
          action: 'stop',
          modelId,
          stopped: out.stopped,
          models: out.models,
          activeEndpoint: activeBefore === null ? null : `standalone:${activeBefore}`,
          activeEndpointReleased: releasedActive,
          ...(releasedActive
            ? { note: '停掉的正是当前低功耗活跃端点：下一跳探测失败后会回落机械模式，需要重新 start + use 才能回到独立小模型。' }
            : {}),
        });

      } finally {
        writeBusy = false;
      }
    },
  });
}

/* ------------------------------------------------------------------ */
/* W51 · 供陪看（see）一键「启动小模型并接管 VRR」复用的内部编排         */
/*                                                                     */
/* 边界：不新开 HTTP 门、不签 token；调用方（see-ops）已完成自己的     */
/* pluginId/family 门链。这里只共享 writeBusy 串行锁 + endpoint patch。  */
/* ------------------------------------------------------------------ */

export type ActivateStandaloneVrrDeps = LowPowerStandaloneDeps & {
  status?: typeof getStandaloneModelsStatus;
};

export type ActivateStandaloneVrrResult =
  | {
      ok: true;
      started: boolean;
      port: number;
      modelId: string;
      localModel: string;
      mode: 'vrr';
      adopted?: boolean;
      activation: Record<string, unknown> | null;
    }
  | { ok: false; status: number; error: string; detail?: string; logTail?: string[]; offloadHint?: unknown };

/**
 * 启动（或复用）一款独立小模型，并把低功耗切到该端点（mode='vrr' / model='auto'）。
 * - modelId 缺省：config.localModel 对应的 standalone 端口模型 → 首个 present 的 spec → 400 no_available_model；
 * - port 缺省：模型默认端口（8084/8085）→ 400；
 * - 已在 running：不重复 spawn，只做 endpoint patch（started:false）；
 * - 失败：Android 409（带 offloadHint）/ 其它 502（带 error/detail/logTail）。
 */
export async function activateStandaloneForVrr(
  input: { modelId?: unknown; port?: unknown } = {},
  deps: ActivateStandaloneVrrDeps = {},
): Promise<ActivateStandaloneVrrResult> {
  const portCheck = validateStandalonePort(input.port);
  if (!portCheck.ok) return { ok: false, status: 400, error: 'invalid_value', detail: 'port 只认 8084/8085/8090' };
  const rawModel = typeof input.modelId === 'string' ? input.modelId.trim() : '';

  if (writeBusy) return { ok: false, status: 409, error: 'inflight' };

  const snapshot = await readSnapshot(deps);
  const cfgLocal = typeof snapshot.localModel === 'string' ? snapshot.localModel.trim() : '';
  let status: Awaited<ReturnType<typeof getStandaloneModelsStatus>> | null = null;
  try {
    status = await (deps.status ?? getStandaloneModelsStatus)({});
  } catch {
    status = null;
  }
  const specs = Array.isArray(status?.models) ? status!.models : [];
  const managed = Array.isArray(status?.managed) ? status!.managed : [];

  let modelId = '';
  if (rawModel !== '') {
    const entry = resolveStandaloneModel(rawModel);
    if (!entry) return { ok: false, status: 400, error: 'invalid_value', detail: 'modelId 不在独立小模型白名单' };
    modelId = entry.id;
  } else {
    const localPortHit = /^standalone:(\d+)$/.exec(cfgLocal);
    const localPort = localPortHit ? Number(localPortHit[1]) : null;
    const wantedPort = portCheck.port ?? localPort;
    if (wantedPort !== null) {
      const bySpec = specs.find((s) => Number(s.portSuggested) === wantedPort);
      const byManaged = managed.find((m) => Number(m.port) === wantedPort);
      modelId = String(bySpec?.modelId ?? byManaged?.modelId ?? '').trim();
    }
    if (modelId === '') {
      const first = specs.find((s) => s.present === true);
      if (first) modelId = String(first.modelId ?? '').trim();
    }
    if (modelId === '') return { ok: false, status: 400, error: 'no_available_model' };
  }

  let port = portCheck.port;
  if (port === undefined) {
    const byModel = STANDALONE_DEFAULT_PORT_BY_MODEL[modelId];
    const bySpec = specs.find((s) => String(s.modelId ?? '').trim() === modelId);
    const candidate = Number.isInteger(byModel) ? byModel : Number(bySpec?.portSuggested);
    port = Number.isInteger(candidate) && STANDALONE_PORTS.includes(candidate) ? candidate : STANDALONE_PORTS[0];
  }
  if (!STANDALONE_PORTS.includes(port)) {
    return { ok: false, status: 400, error: 'invalid_value', detail: 'port 只认 8084/8085/8090' };
  }

  const running = managed.some((m) => Number(m.port) === port && String(m.status ?? '') === 'running')
    || managed.some((m) => String(m.modelId ?? '') === modelId && String(m.status ?? '') === 'running');

  writeBusy = true;
  try {
    let started = false;
    let adopted = false;
    if (!running) {
      const out = await (deps.start ?? startStandaloneModel)({ model: modelId, port });
      const outStatus = typeof out.status === 'string' ? out.status : (out.ok === true ? 'running' : 'failed');
      if (out.ok !== true || outStatus === 'failed') {
        const isAndroid = out.error === 'android_not_supported';
        const logTail = Array.isArray(out.logTail) ? (out.logTail as unknown[]).map((l) => String(l).slice(0, 200)).slice(-3) : [];
        return {
          ok: false,
          status: isAndroid ? 409 : 502,
          error: String(out.lastError ?? out.error ?? 'start_failed').slice(0, 200),
          detail: String(out.detail ?? out.lastError ?? '').slice(0, 400),
          ...(logTail.length ? { logTail } : {}),
          ...(out.offloadHint ? { offloadHint: out.offloadHint } : {}),
        };
      }
      started = true;
      adopted = out.adopted === true;
    } else {
      const runningRec = managed.find(
        (m) => String(m.status ?? '') === 'running' && (Number(m.port) === port || String(m.modelId ?? '') === modelId),
      );
      adopted = runningRec?.adopted === true;
    }
    const applied = await applyPatch(standaloneEndpointPatch(port), deps, []);
    return {
      ok: true,
      started,
      port,
      modelId,
      localModel: `standalone:${port}`,
      mode: 'vrr',
      adopted,
      activation: applied.status === 200
        ? {
            ok: true,
            baseURL: `http://127.0.0.1:${port}/v1`,
            localModel: `standalone:${port}`,
            mode: 'vrr',
            model: 'auto',
            via: applied.payload.via ?? null,
          }
        : {
            ok: false,
            baseURL: `http://127.0.0.1:${port}/v1`,
            localModel: `standalone:${port}`,
            mode: 'vrr',
            model: 'auto',
            error: String(applied.payload.error ?? applied.status),
          },
    };
  } finally {
    writeBusy = false;
  }
}

