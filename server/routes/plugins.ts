/**
 * 插件接口（SPEC §13.2 / §13.4）
 *
 * 只读：
 *  - GET  /api/plugins        列表（字段见 publicItem，不含 manifest 原文）
 *  - GET  /api/plugins/:id   单条详情（含 manifest 原文与近期错误）
 *  - POST /api/plugins/verify 全量只读体检（不改盘、不 import 插件代码）
 *
 * 写动作（三段式，§A）：
 *  - POST /api/plugins/:id/enabled  {enabled:boolean}  启停（原子写盘 + 立即挂/摘）
 *  - POST /api/plugins/:id/reload   真重载代码（runtime 按 mtime 清缓存重 import + 重挂路由，codeReloaded:true）
 *  - POST /api/plugins/:id/doctor   体检 + 已注册路由清单 + 最近一次 token 申请记录
 *
 * 鉴权：enabled 走一次性 token（内存绑定优先，旧文件 token 兼容）；reload/doctor 为诊断只读，不验 token。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { loadPlugins, PLUGIN_ID_RE, PLUGINS_DIR } from '../plugins/loader.ts';
import { packPluginDirToZip } from '../plugins/zip-pack.ts';
import type { ActionDef, PluginRecord } from '../plugins/loader.ts';
import {
  persistPluginEnabled,
  mountPlugin,
  unmountPluginAndWait,
  reloadPlugin,
  getDoctorInfo,
  lastTokenAudit,
  rescanPlugins,
  importPluginZip,
  getPluginPageMetaMap,
  collectPluginServiceDecls,
} from '../plugins/runtime.ts';
import type { FeatureGetter, PluginServiceDecl } from '../plugins/runtime.ts';
import { handleWrite } from '../plugins/write-gate.ts';
import {
  ZIP_IMPORT_MAX_BYTES,
  IMPORT_ADMIN_PLUGIN_ID,
} from '../config.ts';

/**
 * JSON 形态（{zipBase64}）body 文本上限：base64 膨胀 4/3，raw ≤20MB ⇒ 文本 ≤ ~26.7MiB，
 * 留余量到 30MiB。仅本导入路由局部放宽；其它路由的 JSON body 上限不受此常量影响。
 */
const JSON_BODY_MAX_BYTES = 30 * 1024 * 1024;

/** 插件来源分档（v1.3）：legacy 老面板迁移 / successor 承接职责新写 / new 老面板没有；缺省 new。 */
const ORIGIN_VALUES = ['legacy', 'successor', 'new'] as const;
type Origin = (typeof ORIGIN_VALUES)[number];
const DEFAULT_ORIGIN: Origin = 'new';

/** 从 manifest 原文读 origin；缺失、类型非法或取值不在三档内一律兜底 new，不许掉字段。 */
function readOrigin(manifest: unknown): Origin {
  if (manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest)) {
    const v = (manifest as Record<string, unknown>).origin;
    if (typeof v === 'string' && (ORIGIN_VALUES as readonly string[]).includes(v)) return v as Origin;
  }
  return DEFAULT_ORIGIN;
}

/** §13.2 pageMeta.stage 合法枚举（与 loader STAGES 同口径）。 */
const META_STAGES = ['now', 'P1', 'P2', 'P3', 'P4'] as const;

type PageMeta = { title: string; sub: string; icon: string; stage: string; featureIds: string[] };

function isPlainObjectMeta(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * §13.2 校验插件 `pageMeta`：非法只告警并降级 null，绝不拒载插件、不造假值。
 * `featureIds` 必须与 manifest 静态声明（`record.featureIds`）口径一致；出现未声明 id ⇒ 整条置 null。
 */
function validatePageMeta(raw: unknown, record: PluginRecord): { pageMeta: PageMeta | null; warnings: string[] } {
  const warnings: string[] = [];
  if (raw === null || raw === undefined) return { pageMeta: null, warnings };
  if (!isPlainObjectMeta(raw)) {
    warnings.push('pageMeta 不是对象，已降级为 null');
    return { pageMeta: null, warnings };
  }

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const sub = typeof raw.sub === 'string' ? raw.sub.trim() : '';
  const icon = typeof raw.icon === 'string' ? raw.icon.trim() : '';
  const stage = typeof raw.stage === 'string' ? raw.stage : '';
  const fids = raw.featureIds;

  // title 允许缺省：缺省时回落 manifest.name（唯一真源）。插件不必再抄一份显示名。
  if (sub === '') warnings.push('pageMeta.sub 必须为非空字符串');
  if (icon === '') warnings.push('pageMeta.icon 必须为非空字符串');
  if (!(META_STAGES as readonly string[]).includes(stage)) {
    warnings.push(`pageMeta.stage 非法：${String(raw.stage)}（仅允许 ${META_STAGES.join('|')}）`);
  }

  let featureIds: string[] = [];
  if (!Array.isArray(fids) || !fids.every((f) => typeof f === 'string' && f.trim() !== '')) {
    warnings.push('pageMeta.featureIds 必须为非空字符串数组');
  } else {
    featureIds = fids.map((f) => (f as string).trim());
    const unknownIds = featureIds.filter((f) => !record.featureIds.includes(f));
    if (unknownIds.length > 0) {
      warnings.push(`pageMeta.featureIds 含 manifest 未声明的 id：${unknownIds.join(', ')}`);
    }
  }

  if (warnings.length > 0) return { pageMeta: null, warnings };
  return { pageMeta: { title: title || record.name, sub, icon, stage, featureIds }, warnings };
}

/** 动作键：只认 start/stop/restart（body.action 优先，其次路径尾段）。 */
const SERVICE_ACTION_KEYS = new Set(['start', 'stop', 'restart']);
type ServiceActionKey = 'start' | 'stop' | 'restart';
type TimedAction = ActionDef & { timeoutMs?: number };

function serviceActionKey(action: ActionDef): ServiceActionKey | null {
  const bodyAction = action && action.body && typeof action.body.action === 'string'
    ? action.body.action.trim().toLowerCase()
    : '';
  if (SERVICE_ACTION_KEYS.has(bodyAction)) return bodyAction as ServiceActionKey;
  const path = action && typeof action.path === 'string' ? action.path.split('?')[0] : '';
  const tail = path.split('/').filter(Boolean).pop() || '';
  const lowered = tail.toLowerCase();
  return SERVICE_ACTION_KEYS.has(lowered) ? lowered as ServiceActionKey : null;
}

/**
 * 单一真源回填：把插件 service.actionTimeouts 的 start/stop/restart 值写进对应动作。
 * 不在 manifest.json 复制一份；解析不到动作键或未配置时保持原样，由前端回退 45s。
 */
export function enrichServiceActionTimeouts(
  actions: ActionDef[],
  timeouts?: PluginServiceDecl['actionTimeouts'],
): TimedAction[] {
  if (!Array.isArray(actions)) return [];
  return actions.map((action) => {
    const key = serviceActionKey(action);
    const timeout = key && timeouts ? Number(timeouts[key]) : NaN;
    if (!key || !Number.isFinite(timeout) || timeout <= 0) return action;
    return { ...action, timeoutMs: timeout };
  });
}

/** 列表对外字段映射：剥离内部 manifest 原文与 problems 清单（§13.2 字段口径）。 */
function publicItem(r: PluginRecord, metaRaw?: unknown, serviceDecl?: PluginServiceDecl) {
  const { pageMeta, warnings: metaWarnings } = validatePageMeta(metaRaw ?? null, r);
  return {
    id: r.id,
    name: r.name,
    version: r.version,
    kind: r.kind,
    origin: readOrigin(r.manifest),
    stage: r.stage,
    order: r.order,
    icon: r.icon,
    enabled: r.enabled,
    status: r.status,
    featureIds: r.featureIds,
    pageMeta,
    routes: r.routes,
    actions: enrichServiceActionTimeouts(r.actions, serviceDecl?.actionTimeouts),
    warnings: [...r.warnings, ...metaWarnings],
    deps: r.deps,
    description: r.description,
    updatedAt: r.updatedAt,
    error: r.error,
    protected: r.protected === true,
    platforms: r.platforms,
    capabilities: r.capabilities,
    compatibleOnHost: r.compatibleOnHost,
    upstream: r.upstream ?? null,
    references: Array.isArray(r.references) ? r.references : [],
    updatePolicy: r.updatePolicy ?? 'manual',
    composition: Array.isArray(r.composition) ? r.composition : [],
    navCategory: r.navCategory ?? null,
    topologyRole: r.topologyRole ?? null,
    chrome: r.chrome ?? null,
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

/**
 * GET /api/plugins
 */
export function handlePluginList(): {
  ok: boolean;
  time: string;
  items: ReturnType<typeof publicItem>[];
  summary: { total: number; enabled: number; broken: number; legacy: number; successor: number; new: number };
  runtimeError: string | null;
} {
  const result = loadPlugins();
  // 清单以「目录存在」为准：loadPlugins 只扫磁盘目录，目录消失的条目已在 rescan 时
  // 从注册表与状态文件彻底摘除，不在此凭内存/状态残留键补发 missing 条目。
  const metaMap = getPluginPageMetaMap();
  const serviceMap = new Map(collectPluginServiceDecls().map((d) => [d.pluginId, d]));
  const items = result.items.map((r) => publicItem(r, metaMap.get(r.id), serviceMap.get(r.id)));
  const countOrigin = (origin: Origin) => items.filter((i) => i.origin === origin).length;
  return {
    ok: true,
    time: result.time,
    items,
    summary: {
      total: items.length,
      enabled: result.summary.enabled,
      broken: result.summary.broken,
      legacy: countOrigin('legacy'),
      successor: countOrigin('successor'),
      new: countOrigin('new'),
    },
    runtimeError: result.runtimeError,
  };
}

export type PluginDetailResult =
  | { status: 'ok'; body: Record<string, unknown> }
  | { status: 'not_found'; body: { ok: false; error: 'not_found' | 'plugin_not_found'; id: string } };

/**
 * GET /api/plugins/:id —— id 必须再过一遍正则；非法或未命中均 404 JSON。
 */
export function handlePluginDetail(id: string): PluginDetailResult {
  if (!PLUGIN_ID_RE.test(id)) {
    return { status: 'not_found', body: { ok: false, error: 'plugin_not_found', id } };
  }
  const result = loadPlugins();
  const rec = result.items.find((r) => r.id === id);
  if (!rec) {
    return { status: 'not_found', body: { ok: false, error: 'plugin_not_found', id } };
  }
  return {
    status: 'ok',
    body: {
      ok: true,
      time: result.time,
      item: publicItem(rec, getPluginPageMetaMap().get(rec.id), collectPluginServiceDecls().find((d) => d.pluginId === rec.id)),
      manifest: rec.manifest ?? null,
      error: rec.error,
      runtimeError: result.runtimeError,
    },
  };
}

/**
 * 在线校验结果（与离线 `tools/verify/plugin-check-core.mjs` 同真源）。
 * items 为规则级明细；counts 为 pass/fail/warn 计数，原样回传供前端/闸门对拍。
 */
type VerifyCoreResult = {
  ok: boolean;
  items: { id: string; status: 'PASS' | 'FAIL' | 'WARN'; reason: string }[];
  counts: { pass: number; fail: number; warn: number };
};

/**
 * POST /api/plugins/verify —— 只读体检：静态判定复用离线校验器核心（plugin-check-core.mjs），
 * 不 import 插件代码、不执行插件逻辑、不改盘。core 加载失败时降级回 runtime 装载健康度，不抛 500。
 */
export async function handlePluginVerify(): Promise<{
  ok: boolean;
  mode: 'core' | 'runtime-fallback';
  time: string;
  runtimeError: string | null;
  counts: { pass: number; fail: number; warn: number } | null;
  items: { id: string; ok: boolean; problems: string[]; core: VerifyCoreResult | null }[];
}> {
  const result = loadPlugins();

  // 动态引入离线校验核心；单一判定真源，不在在线侧维护第二套 schema 规则。
  let coreMod: { checkPlugin: (opts: unknown) => Promise<VerifyCoreResult> } | null = null;
  let coreLoadError: string | null = null;
  try {
    coreMod = await import('../../tools/verify/plugin-check-core.mjs');
  } catch (err) {
    coreLoadError = err instanceof Error ? err.message : String(err);
  }

  const allDirs = readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'))
    .map((d) => join(PLUGINS_DIR, d.name));

  const coreByPlugin = new Map<string, VerifyCoreResult>();
  if (coreMod) {
    for (const dir of allDirs) {
      const id = basename(dir);
      try {
        coreByPlugin.set(id, await coreMod.checkPlugin({ dir, allDirs }));
      } catch (err) {
        coreByPlugin.set(id, {
          ok: false,
          items: [{ id, status: 'FAIL', reason: `core 执行异常：${err instanceof Error ? err.message : String(err)}` }],
          counts: { pass: 0, fail: 1, warn: 0 },
        });
      }
    }
  }

  const counts = coreMod ? { pass: 0, fail: 0, warn: 0 } : null;
  const items = result.items.map((r) => {
    const c = coreByPlugin.get(r.id) ?? null;
    if (c && counts) {
      counts.pass += c.counts.pass;
      counts.fail += c.counts.fail;
      counts.warn += c.counts.warn;
    }
    const problems = c
      ? c.items.filter((i) => i.status === 'FAIL').map((i) => `${i.id}: ${i.reason}`)
      : r.problems.slice();
    return {
      id: r.id,
      ok: c ? c.ok : r.status === 'ok' || r.status === 'disabled',
      problems,
      core: c,
    };
  });

  return {
    ok: items.every((x) => x.ok),
    mode: coreMod ? 'core' : 'runtime-fallback',
    time: result.time,
    runtimeError: result.runtimeError ?? coreLoadError,
    counts,
    items,
  };
}

/** 受保护插件：不可停用（§B.5）。内置硬编码 id 兜底；manifest.protected === true 同等对待。 */
const PROTECTED_IDS = new Set(['plugins']);
const UNINSTALL_PROTECTED_IDS = new Set(['plugins', 'marketplace', 'settings', 'overview', 'console', 'gate']);

export type PluginAction = 'enabled' | 'reload' | 'doctor' | 'uninstall';

/**
 * 三段式写动作分发（§A.1）。
 * 门链统一走 handleWrite：id 正则 / 存在性为业务前置 404；其后同源 → Content-Type →
 * JSON →（enabled）绑定 token → 动作白名单；reload/doctor 为诊断只读，不验 token。
 */
export async function handlePluginAction(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  action: PluginAction,
  features: FeatureGetter,
): Promise<void> {
  if (!PLUGIN_ID_RE.test(id)) {
    sendJson(res, 404, { ok: false, error: 'plugin_not_found', id });
    return;
  }

  const result = loadPlugins();
  const rec = result.items.find((r) => r.id === id);
  if (!rec) {
    sendJson(res, 404, { ok: false, error: 'plugin_not_found', id });
    return;
  }

  if (action === 'enabled') {
    // 门 4：一次性 token 绑目标插件 id，动作族 'enabled'。
    await handleWrite(req, res, {
      pluginId: id,
      tokenFamily: 'enabled',
      actionFrom: 'pathTail',
      allowedActions: ['enabled'],
      handler: async ({ body }) => {
        const enabled = body.enabled;
        if (typeof enabled !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'invalid_enabled', id, detail: 'body.enabled 必须是 boolean' });
          return;
        }

        const isProtected = PROTECTED_IDS.has(id) || rec.protected === true;
        if (isProtected && enabled === false) {
          sendJson(res, 403, { ok: false, error: 'protected_plugin', id });
          return;
        }

        // ① 原子写盘（失败不落盘、不摘挂）→ ② 立即 mount/unmount → ③ 返回
        try {
          await persistPluginEnabled(id, enabled);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: 'persist_failed', id, detail: (err as Error).message || String(err) });
          return;
        }

        if (enabled) {
          const mounted = await mountPlugin(id, features);
          if (!mounted.ok) {
            sendJson(res, 500, { ok: false, error: 'mount_failed', id, detail: mounted.detail });
            return;
          }
        } else {
          const disabled = await unmountPluginAndWait(id);
          if (disabled.cleanupPending) {
            sendJson(res, 200, { ok: true, id, enabled, cleanupPending: true, needsRestart: true });
            return;
          }
        }

        sendJson(res, 200, { ok: true, id, enabled, needsRestart: false });
      },
    });
    return;
  }

  if (action === 'uninstall') {
    await handleWrite(req, res, {
      pluginId: IMPORT_ADMIN_PLUGIN_ID,
      tokenFamily: 'import',
      actionFrom: 'pathTail',
      allowedActions: ['uninstall'],
      handler: async () => {
        const isProtected = UNINSTALL_PROTECTED_IDS.has(id) || rec.protected === true;
        if (isProtected) {
          sendJson(res, 403, { ok: false, error: 'protected_plugin', id });
          return;
        }
        const pluginsRoot = resolve(PLUGINS_DIR);
        const srcDir = resolve(pluginsRoot, id);
        if (!srcDir.startsWith(pluginsRoot + '\\') && !srcDir.startsWith(pluginsRoot + '/')) {
          sendJson(res, 400, { ok: false, error: 'invalid_plugin_path', id });
          return;
        }
        if (!existsSync(srcDir)) {
          sendJson(res, 404, { ok: false, error: 'plugin_dir_not_found', id });
          return;
        }

        const disabled = await unmountPluginAndWait(id);
        try {
          await persistPluginEnabled(id, false);
        } catch {
          /* Best-effort state cleanup before moving plugin dir to trash */
        }

        const repoRoot = resolve(pluginsRoot, '..');
        const trashRoot = join(repoRoot, 'user-data', 'plugin-trash');
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const trashName = `${id}-${stamp}`;
        const destDir = join(trashRoot, trashName);
        try {
          mkdirSync(trashRoot, { recursive: true });
          renameSync(srcDir, destDir);
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: 'uninstall_move_failed',
            id,
            detail: (err as Error).message || String(err),
          });
          return;
        }

        await rescanPlugins(features);
        sendJson(res, 200, {
          ok: true,
          id,
          trashedTo: `user-data/plugin-trash/${trashName}`,
          needsRestart: disabled.cleanupPending === true,
        });
      },
    });
    return;
  }

  // reload / doctor：诊断只读，不挂 token 门（pluginId=null 跳过门 4）；仍过同源 / JSON 门。
  await handleWrite(req, res, {
    pluginId: null,
    actionFrom: 'pathTail',
    handler: async () => {
      if (action === 'reload') {
        // §13.5 真重载：runtime 先摘除旧路由并 clearRoutes，再按 index.ts mtime 清模块缓存重 import、
        // 重新 register；manifest 快照由 reloadPlugin 内部 loadPlugins() 现取，这里再补一次现扫回显。
        const reloaded = await reloadPlugin(id, features);
        if (!reloaded.ok) {
          sendJson(res, 500, { ok: false, error: 'reload_failed', id, detail: reloaded.detail ?? null,
            restoredPrevious: reloaded.restoredPrevious === true });
          return;
        }
        const fresh = loadPlugins().items.find((r) => r.id === id);
        sendJson(res, 200, {
          ok: true,
          id,
          manifestReloaded: true,
          codeReloaded: true,
          version: fresh?.version ?? null,
          routes: reloaded.routes ?? [],
          needsRestart: reloaded.needsRestart,
        });
        return;
      }

      // doctor：verify 条目 + errors/fault + 已注册路由清单 + 最近一次 token 申请记录
      const info = getDoctorInfo(id);
      const audit = lastTokenAudit(id);
      sendJson(res, 200, {
        ok: true,
        id,
        verify: {
          id,
          ok: rec.status === 'ok' || rec.status === 'disabled',
          problems: rec.problems.slice(),
        },
        errors: info.errors,
        fault: info.fault,
        routes: info.routes,
        lastTokenRequest: audit,
      });
    },
  });
}

/* ------------------------------------------------------------------ */
/* 目录重扫 / zip 导入（§3.5 外部进入方式）                              */
/* ------------------------------------------------------------------ */

/** 读 raw body；累计超 limit 即中断（防无界内存解析），抛 too_large。 */
async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = chunk as Buffer;
    total += b.length;
    if (total > limit) {
      const err = new Error('body too large') as Error & { code?: string };
      err.code = 'too_large';
      throw err;
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

/** 严格 base64 解码：字符集 / 填充倍数 / 非空三重校验；非法返回 null。 */
function decodeZipBase64(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const clean = value.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  if (clean.length % 4 !== 0) return null;
  const buf = Buffer.from(clean, 'base64');
  return buf.length === 0 ? null : buf;
}

/**
 * POST /api/plugins/rescan —— 重扫 plugins/，新增热挂、消失条目彻底摘除（注册表 + 状态键）。
 * 门链统一走 handleWrite：同源 → JSON → 一次性 token（族 rescan，签发 pluginId:'plugins'）→ 单飞在 handler 内。
 */
export async function handlePluginRescan(
  req: IncomingMessage,
  res: ServerResponse,
  features: FeatureGetter,
): Promise<void> {
  await handleWrite(req, res, {
    pluginId: IMPORT_ADMIN_PLUGIN_ID,
    tokenFamily: 'rescan',
    actionFrom: 'pathTail',
    allowedActions: ['rescan'],
    handler: async () => {
      const outcome = await rescanPlugins(features);
      if (!outcome.ok) {
        sendJson(res, 409, { ok: false, error: 'busy' });
        return;
      }
      sendJson(res, 200, { ok: true, added: outcome.added, removed: outcome.removed, total: outcome.total });
    },
  });
}

/**
 * 导入 zip 包共享编排：`POST /api/plugins/install`（主端点）与 `POST /api/plugins/import`
 * （兼容别名，行为不变）复用同一条链路。
 * 两种 body 形态：
 *  1. Content-Type: application/zip（或 octet-stream）+ 裸二进制；
 *  2. Content-Type: application/json + { zipBase64: "<base64>" }（前端 ctx.api.post 唯一通路）。
 * 门链：同源 → 一次性 token（族 import）→ 动作白名单（import / install 两个路径尾段均接受）；
 * Content-Type 形态识别与 raw 读取留在 handler（requireContentType/consumeStream 关闭，
 * 避免门链把 zip/octet-stream 上传判死）。
 */
async function runPluginImport(
  req: IncomingMessage,
  res: ServerResponse,
  features: FeatureGetter,
): Promise<void> {
  const jsonLimitMb = Math.round(JSON_BODY_MAX_BYTES / 1024 / 1024);
  const zipLimitMb = Math.round(ZIP_IMPORT_MAX_BYTES / 1024 / 1024);
  await handleWrite(req, res, {
    pluginId: IMPORT_ADMIN_PLUGIN_ID,
    tokenFamily: 'import',
    actionFrom: 'pathTail',
    allowedActions: ['import', 'install'],
    requireContentType: false,
    consumeStream: false,
    handler: async () => {
      const ct = String(req.headers['content-type'] ?? '').toLowerCase();
      const isJson = ct.includes('application/json');
      const isZip =
        ct.includes('application/zip') ||
        ct.includes('application/x-zip-compressed') ||
        ct.includes('application/octet-stream');
      // force 覆盖开关：query `?force=true` 或 JSON body `force:true` 两种形式都认。
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1:3210');
      const queryForce = reqUrl.searchParams.get('force') === 'true';
      let bodyForce = false;

      let buf: Buffer;
      if (isJson) {
        const clen = Number(req.headers['content-length']);
        if (Number.isFinite(clen) && clen > JSON_BODY_MAX_BYTES) {
          sendJson(res, 413, { ok: false, error: 'too_large', reason: `JSON body 超过 ${jsonLimitMb} MiB 上限` });
          return;
        }
        let raw: Buffer;
        try {
          raw = await readRawBody(req, JSON_BODY_MAX_BYTES);
        } catch {
          sendJson(res, 413, { ok: false, error: 'too_large', reason: `JSON body 超过 ${jsonLimitMb} MiB 上限` });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString('utf8'));
        } catch {
          sendJson(res, 400, { ok: false, error: 'bad_zip', reason: 'JSON body 不是合法对象' });
          return;
        }
        if (!isPlainObjectBody(parsed)) {
          sendJson(res, 400, { ok: false, error: 'bad_zip', reason: 'JSON body 顶层不是对象' });
          return;
        }
        bodyForce = parsed.force === true;
        buf = decodeZipBase64(parsed.zipBase64);
        if (!buf) {
          sendJson(res, 400, { ok: false, error: 'bad_zip', reason: 'zipBase64 缺失或不是合法 base64' });
          return;
        }
      } else if (isZip) {
        const clen = Number(req.headers['content-length']);
        if (Number.isFinite(clen) && clen > ZIP_IMPORT_MAX_BYTES) {
          sendJson(res, 413, { ok: false, error: 'too_large', reason: `包体超过 ${zipLimitMb} MB 上限` });
          return;
        }
        try {
          buf = await readRawBody(req, ZIP_IMPORT_MAX_BYTES);
        } catch {
          sendJson(res, 413, { ok: false, error: 'too_large', reason: `包体超过 ${zipLimitMb} MB 上限` });
          return;
        }
      } else {
        sendJson(res, 403, { ok: false, error: 'content_type' });
        return;
      }

      const outcome = await importPluginZip(buf, features, { force: queryForce || bodyForce });
      if (outcome.ok) {
        sendJson(res, 200, {
          ok: true,
          id: outcome.id,
          registered: outcome.registered,
          warnings: outcome.warnings,
        });
        return;
      }
      sendJson(res, outcome.status, { ok: false, error: outcome.error, ...(outcome.detail ?? {}) });
    },
  });
}

/** POST /api/plugins/install —— 主安装端点（响应体 {ok,id,registered,warnings}）。 */
export async function handlePluginInstall(
  req: IncomingMessage,
  res: ServerResponse,
  features: FeatureGetter,
): Promise<void> {
  await runPluginImport(req, res, features);
}

/** POST /api/plugins/import —— 兼容别名，与 install 同一编排、同一响应体。 */
export async function handlePluginImport(
  req: IncomingMessage,
  res: ServerResponse,
  features: FeatureGetter,
): Promise<void> {
  await runPluginImport(req, res, features);
}

/** GET /api/plugins/:id/export —— 将已安装插件目录打包为标准 .zip 供下载或分享。 */
export function handlePluginExport(res: ServerResponse, id: string): void {
  if (!PLUGIN_ID_RE.test(id)) {
    sendJson(res, 404, { ok: false, error: 'plugin_not_found', id });
    return;
  }
  const rec = loadPlugins().items.find((r) => r.id === id);
  if (!rec) {
    sendJson(res, 404, { ok: false, error: 'plugin_not_found', id });
    return;
  }
  const pluginsRoot = resolve(PLUGINS_DIR);
  const srcDir = resolve(pluginsRoot, id);
  if (!srcDir.startsWith(pluginsRoot + '\\') && !srcDir.startsWith(pluginsRoot + '/')) {
    sendJson(res, 400, { ok: false, error: 'invalid_plugin_path', id });
    return;
  }
  if (!existsSync(srcDir)) {
    sendJson(res, 404, { ok: false, error: 'plugin_dir_not_found', id });
    return;
  }
  try {
    const zipBuf = packPluginDirToZip(srcDir, id);
    const ver = (rec.version || '0.0.0').replace(/[^0-9A-Za-z._-]/g, '');
    const fileName = `${id}-v${ver}.zip`;
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Content-Length': String(zipBuf.length),
      'Cache-Control': 'no-store',
    });
    res.end(zipBuf);
  } catch (err) {
    sendJson(res, 500, {
      ok: false,
      error: 'export_failed',
      id,
      detail: (err as Error).message || String(err),
    });
  }
}

function isPlainObjectBody(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
