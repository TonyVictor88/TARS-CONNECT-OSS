/**
 * 桥运维写接口（核心路由，POST /api/bridge/restart · /api/bridge/hide · /api/bridge/service）
 *
 * 为什么走核心路由而不是插件 ctx.addRoute：
 *  - 插件写路由第二道门是 featureEnabled(featureId)，当前 feature 全量 enabled=false，
 *    插件内注册的 POST 会被 feature 门挡 403；既有写动作（gate / guardian / plugins action）
 *    同样走核心路由，这里沿用同一先例。
 *  - restart/hide 编排在 data/local/proc.ts；service 生命周期编排复用 data/local/service-ops.ts；
 *    本路由只做鉴权与响应，不直接碰进程 / 窗口。
 *
 * 闸位顺序：统一走 write-gate.ts 的 handleWrite（同源 → Content-Type → JSON → 一次性绑定 token → 动作白名单）。
 *
 * 安全边界：
 *  - 出站只连本机回环；进程定位按「端口归属 + 命令行关键字」双条件；
 *  - hide 只隐藏窗口不杀进程；restart 先隐藏再优雅停，失败才强杀；
 *  - 响应不回传服务端绝对路径、不回传 token。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleWrite } from '../plugins/write-gate.ts';
import { restartBridge, hideBridge } from '../data/local/proc.ts';
import {
  SERVICE_ACTIONS,
  normalizeServiceAction,
  runService,
  getServiceSpec,
} from '../data/local/service-ops.ts';
import { setManualUp, suspendAndClear, clearSuspend } from '../data/local/service-mode.ts';
import {
  orchestratorRoleGroups,
  orchestratorModels,
  orchestratorReadiness,
  setRoleGroupModel,
  assignRoleGroup,
  upsertRoleGroup,
  deleteRoleGroup,
} from '../data/local/bridge-client.ts';

const PLUGIN_ID = 'bridge';
/** 绑定族：与 /api/tokens 签发的 action='service' 同族。 */
const SERVICE_FAMILY = 'service';

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * POST /api/bridge/restart
 * 隐藏启动新桥进程并轮询 3100 LISTEN（≤10s），断言前后均无可见控制台。
 * 门链统一走 `handleWrite`；本端点仅排空 body、不校验 JSON 对象形态（现状语义）。
 */
export async function handleBridgeRestart(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: PLUGIN_ID,
    requireJsonBody: false,
    handler: async () => {
      let result: Awaited<ReturnType<typeof restartBridge>>;
      try {
        result = await restartBridge();
      } catch (err) {
        sendJson(res, 500, { ok: false, error: 'bridge_ops_failed', detail: (err as Error).message || String(err) });
        return;
      }

      if (!result.ok) {
        sendJson(res, 502, { ok: false, ...result });
        return;
      }
      sendJson(res, 200, { ok: true, ...result });
    },
  });
}

/**
 * POST /api/bridge/hide
 * 只隐藏桥窗口（SW_HIDE + owner 一并隐藏），不杀进程。
 */
export async function handleBridgeHide(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: PLUGIN_ID,
    requireJsonBody: false,
    handler: async () => {
      let result: Awaited<ReturnType<typeof hideBridge>>;
      try {
        result = await hideBridge();
      } catch (err) {
        sendJson(res, 500, { ok: false, error: 'bridge_ops_failed', detail: (err as Error).message || String(err) });
        return;
      }

      if (!result.ok) {
        sendJson(res, 502, { ok: false, ...result });
        return;
      }
      sendJson(res, 200, { ok: true, ...result });
    },
  });
}

/**
 * POST /api/bridge/service  body { action: 'start'|'stop'|'restart' }
 * 桥（3100）受控生命周期；编排复用 data/local/service-ops.ts，本端点不另写进程/端口逻辑。
 * 失败码沿用编排结果：start_timeout / port_busy / stop_timeout / entry_missing。
 */
export async function handleBridgeService(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleWrite(req, res, {
    pluginId: PLUGIN_ID,
    tokenFamily: SERVICE_FAMILY,
    allowedActions: SERVICE_ACTIONS,
    actionFrom: 'body',
    handler: async ({ action }) => {
      const normalized = normalizeServiceAction(action);
      if (normalized === null) {
        sendJson(res, 400, { ok: false, error: 'action_not_allowed' });
        return;
      }
      const spec = getServiceSpec('bridge');
      if (!spec) {
        sendJson(res, 503, { ok: false, error: 'service_decl_missing' });
        return;
      }
      let result: Awaited<ReturnType<typeof runService>>;
      try {
        result = await runService(spec, normalized);
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          error: 'bridge_service_failed',
          detail: (err as Error).message || String(err),
        });
        return;
      }
      if (!result.ok) {
        sendJson(res, 502, { ok: false, ...result });
        return;
      }
      // §12.5 期望态：start/restart 成功清抑制并抬 up 覆盖；stop 成功写持久抑制、清 up 覆盖。
      // 幂等 already 不登记；失败（502 提前返回）不写抑制。
      if (result.already !== true) {
        if (normalized === 'stop') suspendAndClear(PLUGIN_ID);
        else { clearSuspend(PLUGIN_ID); setManualUp(PLUGIN_ID); }
      }
      sendJson(res, 200, { ok: true, ...result });
    },
  });
}

/* ------------------------------------------------------------------ */
/* W103-2 · 编排组（role-groups）本地代理路由                           */
/* ------------------------------------------------------------------ */
/*
 * 对外路径族（核心路由直连；index.ts 挂载片段作为待授权补丁另行交付）：
 *  GET    /api/bridge/orchestrator/models
 *  GET    /api/bridge/orchestrator/role-groups
 *  POST   /api/bridge/orchestrator/role-groups/:id/model
 *  POST   /api/bridge/orchestrator/role-groups/assign
 *  POST   /api/bridge/orchestrator/role-groups/upsert
 *  DELETE /api/bridge/orchestrator/role-groups/:id
 *
 * 门链口径：
 *  - GET 只读，不走写门（与 /api/system/action-log 同先例）；
 *  - 四条写路由统一走 handleWrite：pluginId='bridge'、actionFrom='body'；
 *  - token 族必须复用既有 SERVICE_FAMILY（'service'），不新造 bridge/orchestrator 族：
 *    plugins/bridge/manifest.json 的 actions 只声明 family=service，tokens.ts 对未在
 *    manifest 声明的族直接 400 action_not_declared，而 manifest 不在本任务白名单内不可改；
 *    若走缺省 tokenFamily（=pluginId 'bridge'），前端签不出 family='bridge' 的绑定 token，
 *    四条写路由会 100% 403 token_invalid。
 *  - DELETE 端点不带 body、也不带 Content-Type: application/json，因此同时置
 *    requireJsonBody:false（避免空 body 被 bad_json 400）与 requireContentType:false
 *    （避免门 2 content_type 403）；门 1 同源、门 4 绑定 token 仍然生效，只是不为没有
 *    body 的 DELETE 强要 JSON 头，不算放宽鉴权。其余三条 POST 要求合法 JSON 对象。
 *  - handleWrite 的门链不看 HTTP method（write-gate.ts 只判同源 / Content-Type /
 *    JSON / 绑定 token / 动作白名单），因此 DELETE 请求复用同一道门链；method 405
 *    由本文件分发层处理。
 *
 * 降级口径（沿用 see-ops.ts 习惯）：
 *  - 桥不在听 / 连接拒绝 / 超时 → 503 orchestrator_offline（带 reason）；
 *  - 桥业务错误（4xx 带 error 码，或 2xx 但 ok:false，如 owner-channel-required /
 *    master-brain-model-console-only / not-found）→ 原样透出上游 error 码与状态，不改写成 500；
 *  - 其余非 2xx → 502 orchestrator_upstream_error（带 upstreamStatus / detail）。
 * 响应不回传 token、不回传服务端绝对路径；端口只从 readPorts() 取，本文件不另造真源。
 */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/* 模型目录只回显 UI 必需字段，上游的 description / 路由 / 凭据类字段一律丢弃。
   文本去控制字符 + 压空白 + 限长，避免异常目录把大段内容或换行带进响应。 */
const MAX_CATALOG_GROUPS = 64;
const MAX_CATALOG_MODELS_PER_GROUP = 200;
const MAX_CATALOG_TEXT = 160;

function cleanCatalogText(value: unknown, max = MAX_CATALOG_TEXT): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

type CatalogEffort = { id: string; name: string };
type CatalogModel = {
  id: string;
  name: string;
  reasoning: { efforts: CatalogEffort[]; defaultEffort?: string };
};
type CatalogGroup = { id: string; name: string; models: CatalogModel[] };
type ModelCatalog = { groups: CatalogGroup[] };

/** 上游目录 → 脱敏后的 { groups:[{id,name,models:[{id,name,reasoning:{efforts,defaultEffort?}}]}] }。 */
function sanitizeModelCatalog(raw: unknown): ModelCatalog {
  if (!isPlainObject(raw) || !Array.isArray(raw.groups)) return { groups: [] };
  const groups: CatalogGroup[] = [];
  for (const groupRaw of raw.groups.slice(0, MAX_CATALOG_GROUPS)) {
    if (!isPlainObject(groupRaw)) continue;
    const id = cleanCatalogText(groupRaw.id, 120);
    if (!id) continue;
    const name = cleanCatalogText(groupRaw.name) || id;
    const models: CatalogModel[] = [];
    const modelsRaw = Array.isArray(groupRaw.models) ? groupRaw.models : [];
    for (const modelRaw of modelsRaw.slice(0, MAX_CATALOG_MODELS_PER_GROUP)) {
      if (!isPlainObject(modelRaw)) continue;
      const modelId = cleanCatalogText(modelRaw.id, 120);
      if (!modelId) continue;
      const modelName = cleanCatalogText(modelRaw.name) || modelId;
      const reasoningRaw = isPlainObject(modelRaw.reasoning) ? modelRaw.reasoning : {};
      const effortsRaw = Array.isArray(reasoningRaw.efforts) ? reasoningRaw.efforts : [];
      const efforts: CatalogEffort[] = [];
      for (const effortRaw of effortsRaw.slice(0, 12)) {
        if (!isPlainObject(effortRaw)) continue;
        const effortId = cleanCatalogText(effortRaw.id, 40);
        if (!effortId) continue;
        efforts.push({ id: effortId, name: cleanCatalogText(effortRaw.name, 80) || effortId });
      }
      const defaultEffort = cleanCatalogText(reasoningRaw.defaultEffort, 40);
      const reasoning: CatalogModel['reasoning'] = { efforts };
      if (defaultEffort) reasoning.defaultEffort = defaultEffort;
      models.push({ id: modelId, name: modelName, reasoning });
    }
    groups.push({ id, name, models });
  }
  return { groups };
}

type OrchBridgeError = Error & { statusCode?: number; business?: boolean };

/** 桥错误 → 本地响应：业务错误原样透出；离线/拒绝/超时 503；其余非 2xx 502。 */
function sendOrchBridgeError(res: ServerResponse, err: unknown): void {
  const e = err as OrchBridgeError;
  const upstreamStatus = typeof e.statusCode === 'number' ? e.statusCode : 0;
  const detail = e.message || String(err);
  // 上游业务错误（含 2xx 但 ok:false）：原样透出 error 码与上游状态，不改写成 500/502。
  if (e.business) {
    sendJson(res, upstreamStatus || 400, { ok: false, error: detail });
    return;
  }
  if (!upstreamStatus) {
    sendJson(res, 503, { ok: false, error: 'orchestrator_offline', reason: detail });
    return;
  }
  if (upstreamStatus >= 400 && upstreamStatus < 500) {
    sendJson(res, upstreamStatus, { ok: false, error: detail });
    return;
  }
  sendJson(res, 502, {
    ok: false,
    error: 'orchestrator_upstream_error',
    upstreamStatus,
    detail,
  });
}

/** 405：带 Allow 头，口径与 index.ts 既有路由一致。 */
function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  res.writeHead(405, {
    'Content-Type': 'application/json; charset=utf-8',
    Allow: allow,
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', allow }, null, 2));
}

/**
 * 统一编排组动作外壳：成功按既有形状回 200，失败交给 sendOrchBridgeError。
 * 五个端点共用这一处异常处理，保持错误码与离线降级语义不变。
 */
async function runOrchestratorAction(
  res: ServerResponse,
  action: () => Promise<unknown>,
  offlineFallback?: Record<string, unknown>,
): Promise<void> {
  try {
    const data = await action();
    sendJson(res, 200, { ok: true, ...(isPlainObject(data) ? data : {}) });
  } catch (err) {
    const e = err as OrchBridgeError;
    // 连接拒绝 / 超时没有 HTTP 状态码：只读模型目录允许降级为空目录；
    // 有状态码的上游错误（401/404/5xx）不掩盖，仍按原错误码回传。
    if (offlineFallback && !e.statusCode) {
      sendJson(res, 200, { ok: true, ...offlineFallback });
      return;
    }
    sendOrchBridgeError(res, err);
  }
}

/** GET 清单：只读，不走写门。 */
export async function handleOrchestratorList(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  await runOrchestratorAction(res, () => orchestratorRoleGroups());
}

/** GET /models：只读模型目录；DSH 离线时降级为空目录，不让面板报错。 */
export async function handleOrchestratorModels(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  await runOrchestratorAction(
    res,
    async () => sanitizeModelCatalog(await orchestratorModels()),
    { groups: [], offline: true },
  );
}

/** POST /:id/model：给组绑定模型。 */
export async function handleOrchestratorSetModel(
  req: IncomingMessage,
  res: ServerResponse,
  groupId: string,
): Promise<void> {
  await handleWrite(req, res, {
    pluginId: PLUGIN_ID,
    tokenFamily: SERVICE_FAMILY,
    requireJsonBody: true,
    actionFrom: 'body',
    handler: async ({ body }) => {
      if (body.model === undefined) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'model' });
        return;
      }
      await runOrchestratorAction(res, () => setRoleGroupModel(groupId, body.model));
    },
  });
}

/** POST /assign：把成员挂到组。 */
export async function handleOrchestratorAssign(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  await handleWrite(req, res, {
    pluginId: PLUGIN_ID,
    tokenFamily: SERVICE_FAMILY,
    requireJsonBody: true,
    actionFrom: 'body',
    handler: async ({ body }) => {
      const memberKey = typeof body.memberKey === 'string' ? body.memberKey.trim() : '';
      const groupId = typeof body.groupId === 'string' ? body.groupId.trim() : '';
      if (!memberKey || !groupId) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_value',
          field: !memberKey ? 'memberKey' : 'groupId',
        });
        return;
      }
      await runOrchestratorAction(res, () => assignRoleGroup(memberKey, groupId));
    },
  });
}

/** POST /upsert：新建 / 更新组。 */
export async function handleOrchestratorUpsert(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  await handleWrite(req, res, {
    pluginId: PLUGIN_ID,
    tokenFamily: SERVICE_FAMILY,
    requireJsonBody: true,
    actionFrom: 'body',
    handler: async ({ body }) => {
      const groupId = typeof body.groupId === 'string' ? body.groupId.trim() : '';
      if (!groupId) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'groupId' });
        return;
      }
      await runOrchestratorAction(res, () => upsertRoleGroup(body));
    },
  });
}

/** DELETE /:id：删除组（桥侧翻译为 POST { action:'delete', groupId }）。 */
export async function handleOrchestratorDelete(
  req: IncomingMessage,
  res: ServerResponse,
  groupId: string,
): Promise<void> {
  await handleWrite(req, res, {
    pluginId: PLUGIN_ID,
    tokenFamily: SERVICE_FAMILY,
    requireJsonBody: false,
    requireContentType: false,
    actionFrom: 'body',
    handler: async () => {
      if (!groupId.trim()) {
        sendJson(res, 400, { ok: false, error: 'invalid_value', field: 'groupId' });
        return;
      }
      await runOrchestratorAction(res, () => deleteRoleGroup(groupId));
    },
  });
}

/** GET 就绪态探测：同时校验 DSH /overview (200 & problems=[]) 与 /sources (200 & qq.state==='ready')。 */
export async function handleOrchestratorReadiness(
  _req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const data = await orchestratorReadiness();
  sendJson(res, 200, data);
}

const RE_ORCH_READINESS = /^\/api\/bridge\/orchestrator\/readiness\/?$/;
const RE_ORCH_MODELS = /^\/api\/bridge\/orchestrator\/models\/?$/;
const RE_ORCH_LIST = /^\/api\/bridge\/orchestrator\/role-groups\/?$/;
const RE_ORCH_MODEL = /^\/api\/bridge\/orchestrator\/role-groups\/([^/]+)\/model\/?$/;
const RE_ORCH_ASSIGN = /^\/api\/bridge\/orchestrator\/role-groups\/assign\/?$/;
const RE_ORCH_UPSERT = /^\/api\/bridge\/orchestrator\/role-groups\/upsert\/?$/;
const RE_ORCH_DELETE = /^\/api\/bridge\/orchestrator\/role-groups\/([^/]+)\/?$/;

/**
 * 编排组路由总入口：只解析一次 method + pathname，按形状正则分发到上面的细 handler。
 * 未命中本前缀时直接返回，交给 index.ts 既有兜底链；:id 支持 URL 编码。
 */
export async function handleBridgeOrchestrator(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
  } catch {
    pathname = '/';
  }

  if (RE_ORCH_READINESS.test(pathname)) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET');
      return;
    }
    await handleOrchestratorReadiness(req, res);
    return;
  }

  if (RE_ORCH_MODELS.test(pathname)) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET');
      return;
    }
    await handleOrchestratorModels(req, res);
    return;
  }

  if (RE_ORCH_LIST.test(pathname)) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET');
      return;
    }
    await handleOrchestratorList(req, res);
    return;
  }

  const modelMatch = pathname.match(RE_ORCH_MODEL);
  if (modelMatch) {
    if (method !== 'POST') {
      sendMethodNotAllowed(res, 'POST');
      return;
    }
    await handleOrchestratorSetModel(req, res, decodeURIComponent(modelMatch[1]));
    return;
  }

  if (RE_ORCH_ASSIGN.test(pathname)) {
    if (method !== 'POST') {
      sendMethodNotAllowed(res, 'POST');
      return;
    }
    await handleOrchestratorAssign(req, res);
    return;
  }

  if (RE_ORCH_UPSERT.test(pathname)) {
    if (method !== 'POST') {
      sendMethodNotAllowed(res, 'POST');
      return;
    }
    await handleOrchestratorUpsert(req, res);
    return;
  }

  const deleteMatch = pathname.match(RE_ORCH_DELETE);
  if (deleteMatch) {
    if (method !== 'DELETE') {
      sendMethodNotAllowed(res, 'DELETE');
      return;
    }
    await handleOrchestratorDelete(req, res, decodeURIComponent(deleteMatch[1]));
    return;
  }

  // 已进入本前缀但没有命中任何子路由：明确 404，不能让 index.ts 的挂载点空等。
  sendJson(res, 404, { ok: false, error: 'not_found' });
}
