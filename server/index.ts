/**
 * TARS-CONNECT(rewrite) · 服务入口
 *
 * 约束（SPEC §3.5）：
 *  - 绑 127.0.0.1，不绑 0.0.0.0
 *  - 只允许 GET（HEAD 作为无 body 的 GET 一并放行，curl -I 自检要用）
 *  - 响应头加 Cache-Control: no-cache
 *  - 顶层 catch 兜未捕获异常，不许进程静默死掉
 *  - 路径不许写死项目根
 */
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, sep, extname } from 'node:path';
import { UI_DIR, SELF_PORT, STATIC_ALLOWLIST, ASSET_ROUTES, ASSET_CONTENT_TYPE, PLUGIN_ASSET_DIR, PLUGIN_ASSET_EXT_CONTENT_TYPE, PLUGIN_ASSET_MAX_BYTES, formatLocalTime, HOST_PLATFORM } from './config.ts';
import { platformOverview } from './probe.ts';
import { PLUGINS_DIR, loadPlugins, setRuntimeStatusProvider } from './plugins/loader.ts';
import { mountAllPlugins, getMountedRuntimes, setBrainRegistry } from './plugins/runtime.ts';
import { BrainRegistry } from './runtime/brain-registry.ts';
import { registerBuiltinBrains } from './runtime/builtin-brains.ts';
import { createBrainsApiHandler } from './routes/brains-api.ts';
import type { FeatureGetter } from './plugins/runtime.ts';
import { instanceId, recordInstance } from './instance.ts';
import { handleHealth } from './routes/health.ts';
import { handleStatus } from './routes/status.ts';
import { handleOverview } from './routes/overview.ts';
import {
  handlePluginList,
  handlePluginDetail,
  handlePluginVerify,
  handlePluginAction,
  handlePluginRescan,
  handlePluginImport,
  handlePluginInstall,
  handlePluginExport,
} from './routes/plugins.ts';
import { handleSettingsGet, handleSettingsPost } from './routes/settings.ts';
import { handleGatePost } from './routes/gate.ts';
import { handleGuardianAdopt } from './routes/guardian.ts';
import { isPluginRuntimeFlagActive } from './core/plugin-runtime-flags.ts';
import { handleBridgeRestart, handleBridgeHide, handleBridgeService, handleBridgeOrchestrator } from './routes/bridge-ops.ts';
import { createMemoryApiHandler } from './routes/memory-api.ts';
import { createSavesApiHandler } from './routes/saves-api.ts';
import { createOnboardingApiHandler } from './routes/onboarding-api.ts';
import { createUpdaterApiHandler } from './routes/updater-api.ts';
import { createDoctorApiHandler } from './routes/doctor-api.ts';
import { createActivityPolicyHandler } from './routes/activity-policy-api.ts';
import { createChannelGroupsHandler } from './routes/channel-groups.ts';
import { createHubStatusHandler } from './routes/hub-status.ts';
import { createHubBrainModelHandler } from './routes/hub-brain-model.ts';
import { createInboxApiHandler } from './routes/inbox-api.ts';
import { createPluginUpdaterHandlers } from './plugins/package-updater.ts';
import { probeAwareness } from './data/local/low-power.ts';
import { readBrainRouteState } from './data/local/brain-route.ts';
import { queryGpuMem } from './data/local/gpu-picker.ts';
import { getTtsServiceStatus } from './data/local/tts-ops.ts';
import { evaluateGpuContention } from './core/activity-policy.ts';
import { bridgeApi } from './data/local/bridge-client.ts';

const handleMemoryApi = createMemoryApiHandler();
const handleSavesApi = createSavesApiHandler();
const handleOnboardingApi = createOnboardingApiHandler();
const handleUpdaterApi = createUpdaterApiHandler();
const handleDoctorApi = createDoctorApiHandler();
const hubBrainModel = createHubBrainModelHandler();
const handleHubStatus = createHubStatusHandler({
  getBrainConfig: () => hubBrainModel.store.summary(),
});
const brainRegistry = new BrainRegistry({ defaultBrainId: 'openai-compat' });
registerBuiltinBrains(brainRegistry);
setBrainRegistry(brainRegistry);
const handleBrainsApi = createBrainsApiHandler({ registry: brainRegistry });
const handleInboxApi = createInboxApiHandler();
const pluginUpdater = createPluginUpdaterHandlers();

function createGpuProbeCache(ttlMs = 3000) {
  let cachedAt = 0;
  let cached = evaluateGpuContention({});
  let inflight: Promise<ReturnType<typeof evaluateGpuContention>> | null = null;
  return async () => {
    const now = Date.now();
    if (cachedAt > 0 && now - cachedAt < ttlMs) return cached;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const [cards, tts] = await Promise.all([
          queryGpuMem().catch(() => []),
          getTtsServiceStatus().catch(() => null),
        ]);
        const rawTargetGpu = process.env.TARS_INFERENCE_GPU_INDEX;
        const targetGpuIndex = rawTargetGpu !== undefined && rawTargetGpu !== '' && Number.isInteger(Number(rawTargetGpu)) && Number(rawTargetGpu) >= 0
          ? Number(rawTargetGpu)
          : null;
        cached = evaluateGpuContention({
          cards,
          ttsRunning: Boolean(tts && tts.running === true),
          targetGpuIndex,
        });
        cachedAt = Date.now();
        return cached;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
}

const probeGpuContention = createGpuProbeCache(3000);

const handleActivityPolicy = createActivityPolicyHandler({
  getContext: async () => {
    const [aw, br, gpu] = await Promise.all([
      probeAwareness().catch(() => null),
      Promise.resolve().then(() => readBrainRouteState()).catch(() => null),
      probeGpuContention().catch(() => evaluateGpuContention({})),
    ]);
    const eff = br?.effective || '';
    const desired = br?.desired || '';
    const switching = br?.transition?.phase === 'switching';
    const isAutoFallback = eff === 'cloud' && desired !== 'cloud';
    const profile = switching
      ? 'route_switching'
      : eff === 'local_split'
        ? 'local_split'
        : eff === 'local_lmc'
          ? 'local_shared'
          : eff === 'cloud'
            ? (isAutoFallback ? 'cloud_auto_fallback' : 'cloud_manual')
            : 'unverified';
    const awRec = aw as { gear?: string; degradedFlags?: string[]; schedulerConfirmed?: boolean } | null;
    const vivianOffline = Boolean(awRec?.degradedFlags?.includes('vivian_offline'));
    const dshAwake = (!awRec || vivianOffline) ? null : awRec.gear !== 'sleep';
    return {
      profile,
      dshAwake,
      schedulerConfirmed: Boolean(awRec && !vivianOffline && awRec.schedulerConfirmed === true),
      gpuBusy: gpu.gpuBusy,
      gpuReasons: gpu.reasons,
      gpuFreeMiB: gpu.freeMiB,
      gpuUsedRatio: gpu.usedRatio,
      targetGpuIndex: gpu.targetGpuIndex,
      ttsRunning: gpu.ttsRunning,
      routeSwitching: switching,
      appliedRevision: Number.isInteger((aw as { appliedRevision?: unknown } | null)?.appliedRevision)
        ? Number((aw as { appliedRevision: number }).appliedRevision)
        : null,
      lastDecisionAt: Number.isFinite(Number((aw as { lastDecisionAt?: unknown } | null)?.lastDecisionAt))
        ? Number((aw as { lastDecisionAt: number }).lastDecisionAt)
        : null,
      lastDecisionReason: typeof (aw as { lastDecisionReason?: unknown } | null)?.lastDecisionReason === 'string'
        ? (aw as { lastDecisionReason: string }).lastDecisionReason
        : null,
    };
  },
});
const handleChannelGroups = createChannelGroupsHandler();
import { handleSnowlumaService } from './routes/snowluma-service.ts';
import { createSystemOpsHandlers } from './routes/system-ops.ts';
import { handleSystemBot } from './routes/system-bot.ts';
import { handleActionLogGet } from './routes/action-log.ts';
import { startServiceWatchdog } from './data/local/service-watchdog.ts';
import { handleArchivePost, handleArchiveDetail } from './routes/archive-ops.ts';
import { handleHandoffGet, handleHandoffPost, handleTokenIssueDual } from './routes/handoff-ops.ts';
import { handleFeaturesGet, handleFeatureIdPost } from './routes/features.ts';
import { handleMoodPost } from './routes/mood-ops.ts';
import { handleUsageRecentConversations } from './routes/usage-ops.ts';
import { handlePersonaCore, handlePersonaRollback } from './routes/persona-ops.ts';
import { handleLowPowerLifecycle, handleLowPowerPost, handleLowPowerStandalonePost } from './routes/low-power-ops.ts';
import {
  handleSeeLook,
  handleSeeWatchStart,
  handleSeeWatchStop,
  handleSeeAsk,
  handleSeePreviewBinary,
  handleSeeStream,
} from './routes/see-ops.ts';
/* W51-B/C 交界：see-ops 的 handleSeeVrr 由 W51-C 落地；命名空间导入使本文件在 C 落盘前仍可启动。 */
import * as seeOps from './routes/see-ops.ts';
import { FEATURES, DEFAULT_TRUE_IDS } from './features/registry.ts';
import { readOverrides, migrateDefaults } from './features/store.ts';
import { ensureTempDir, tempEnv } from './data/local/runtime-paths.ts';

// 本体与所有继承它的子进程，临时目录落 J 盘树内（树内 exe 写 C 盘 Temp 会被安全软件 EPERM）。
Object.assign(process.env, tempEnv());
ensureTempDir();

const HOST = resolveBindHost(process.env.TARS_BIND_HOST);

/** W69：PC 默认仍绑 127.0.0.1；仅显式 TARS_BIND_HOST 可切到回环或 0.0.0.0。 */
function resolveBindHost(raw: unknown): string {
  const host = String(raw ?? '').trim();
  if (!host) return '127.0.0.1';
  if (host === '0.0.0.0' || host === 'localhost' || host === '::1') return host;
  const parts = host.split('.');
  if (parts.length === 4) {
    const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
    if (nums[0] === 127 && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return host;
    }
  }
  throw new Error(`TARS_BIND_HOST 非法：${host}（仅允许回环地址或 0.0.0.0）`);
}

/** FeatureGetter：落盘 override ?? 注册表默认值（§2.5 / 口径 e）。 */
const features: FeatureGetter = (featureId) => {
  const def = FEATURES.find((f) => f.id === featureId);
  if (!def) return false;
  const ov = readOverrides();
  return Object.prototype.hasOwnProperty.call(ov, featureId) ? ov[featureId] : def.defaultEnabled;
};

/** 已挂载的插件运行时：一律走 getMountedRuntimes() 活表 getter，挂/摘后每次现取。 */

const MIME: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8',
  'satellite.html': 'text/html; charset=utf-8',
  'satellite.js': 'text/javascript; charset=utf-8',
  'tinyasr-client.js': 'text/javascript; charset=utf-8',
  'styles.css': 'text/css; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'motion.css': 'text/css; charset=utf-8',
  'motion.js': 'text/javascript; charset=utf-8',
  'side-cursor.css': 'text/css; charset=utf-8',
  'tui-log.css': 'text/css; charset=utf-8',
  'tui-log.js': 'text/javascript; charset=utf-8',
  'tars-select.js': 'text/javascript; charset=utf-8',
  'layout-wide.css': 'text/css; charset=utf-8',
  'theme-oled.css': 'text/css; charset=utf-8',
  'm3.css': 'text/css; charset=utf-8',
  'style-profile.css': 'text/css; charset=utf-8',
  'layout-touch.css': 'text/css; charset=utf-8',
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

function sendText(res: ServerResponse, status: number, text: string, contentType = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-cache',
  });
  res.end(text);
}

type PluginAction = 'enabled' | 'reload' | 'doctor' | 'uninstall';

type PluginMatch =
  | { kind: 'list' }
  | { kind: 'verify' }
  | { kind: 'rescan' }
  | { kind: 'import' }
  | { kind: 'install' }
  | { kind: 'install-github' }
  | { kind: 'detail'; id: string }
  | { kind: 'export'; id: string }
  | { kind: 'action'; id: string; action: PluginAction };

const PLUGIN_ACTIONS: readonly PluginAction[] = ['enabled', 'reload', 'doctor', 'uninstall'];

/**
 * 识别 /api/plugins 下的路由（两段/单段行为保持不变，另扩三段动作）。
 *  - /api/plugins                → list
 *  - /api/plugins/verify         → verify（固定段，优先于 :id 匹配）
 *  - /api/plugins/rescan         → rescan（固定段，POST 重扫）
 *  - /api/plugins/install        → install（固定段，POST 安装 zip，主端点）
 *  - /api/plugins/import         → import（固定段，POST 导入 zip，install 兼容别名）
 *  - /api/plugins/<seg>         → detail（单段，不含 / 或 \）
 *  - /api/plugins/<id>/<action>  → action（action ∈ enabled|reload|doctor）
 */
function matchPluginsRoute(pathname: string): PluginMatch | null {
  if (pathname === '/api/plugins') return { kind: 'list' };
  if (pathname === '/api/plugins/verify') return { kind: 'verify' };
  if (pathname === '/api/plugins/rescan') return { kind: 'rescan' };
  if (pathname === '/api/plugins/install') return { kind: 'install' };
  if (pathname === '/api/plugins/install-github') return { kind: 'install-github' };
  if (pathname === '/api/plugins/import') return { kind: 'import' };
  const prefix = '/api/plugins/';
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  if (rest === '' || rest.includes('\\')) return null;
  const parts = rest.split('/');
  if (parts.length === 1) return { kind: 'detail', id: parts[0] };
  if (parts.length === 2 && parts[1] === 'export') {
    return { kind: 'export', id: parts[0] };
  }
  if (parts.length === 2 && (PLUGIN_ACTIONS as readonly string[]).includes(parts[1])) {
    return { kind: 'action', id: parts[0], action: parts[1] as PluginAction };
  }
  return null;
}

/**
 * 某 pathname 已注册的插件方法集合（供 405 的 Allow 头使用）；无注册方法时回退 GET, HEAD。
 */
function methodsRegisteredFor(pathname: string): string {
  const methods = new Set<string>();
  for (const rt of getMountedRuntimes()) {
    for (const r of rt.routesFor(pathname)) methods.add(r.method);
  }
  return methods.size === 0 ? 'GET, HEAD' : Array.from(methods).join(', ');
}

/**
 * 静态文件白名单（SPEC §2.1）：只允许这三个文件名，防目录穿越。
 */
function staticNameFor(pathname: string): string | null {
  if (pathname === '/' || pathname === '/index.html') return 'index.html';
  const name = pathname.replace(/^\//, '');
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) return null;
  return (STATIC_ALLOWLIST as readonly string[]).includes(name) ? name : null;
}

async function serveStatic(res: ServerResponse, name: string): Promise<void> {
  const file = join(UI_DIR, name);
  try {
    const buf = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[name] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e && e.code === 'ENOENT') {
      // UI 文件还没写出来 —— 优雅降级，不让进程死掉
      sendJson(res, 503, {
        error: 'ui 文件缺失',
        detail: `${name} 还不存在（UI 由前端代理负责写入）`,
        uiDir: UI_DIR,
      });
      return;
    }
    sendJson(res, 500, { error: '读取静态文件失败', detail: (e && e.message) || String(err) });
  }
}

/**
 * 前端插件代码通道：GET /plugins/<id>/ui.js（独立于静态白名单的受控通道）。
 *  - id 先过 ^[a-z0-9-]{1,32}$，再必须在已注册插件表里存在且 enabled===true；
 *  - 路径只允许 resolve(pluginsDir, id, 'ui.js')，前缀比对确认落在 plugins\ 内；
 *  - 文件不存在 → 404 JSON { ok:false, error:'ui_not_found', id }。
 */
const UI_JS_RE = /^\/plugins\/([a-z0-9-]{1,32})\/ui\.js$/;
const SHARED_JS_RE = /^\/plugins\/_shared\/([a-z0-9-]+)\.js$/;
/** 插件包内 assets 子树：/plugins/<id>/assets/<rel...>；rel 另行做穿越防护与扩展名白名单。 */
const PLUGIN_ASSET_RE = /^\/plugins\/([a-z0-9-]{1,32})\/assets\/(.+)$/;

async function serveJsAsset(res: ServerResponse, file: string): Promise<void> {
  const buf = await readFile(file);
  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
}

async function servePluginUiJs(res: ServerResponse, pathname: string): Promise<boolean> {
  const m = pathname.match(UI_JS_RE);
  if (m) {
    const id = m[1];

    const record = loadPlugins().items.find((r) => r.id === id);
    if (!record || !record.enabled) {
      sendJson(res, 404, { ok: false, error: 'not_found', id });
      return true;
    }
    // ui:render：未声明该权限的插件不向前端下发 ui.js（与未注册同 404 口径，不泄露存在性）。
    if (!record.permissions.includes('ui:render')) {
      sendJson(res, 404, { ok: false, error: 'ui_not_found', id });
      return true;
    }

    const file = resolve(PLUGINS_DIR, id, 'ui.js');
    const inside = file === PLUGINS_DIR || file.startsWith(PLUGINS_DIR + sep);
    if (!inside) {
      sendJson(res, 400, { ok: false, error: 'bad_path', id });
      return true;
    }

    if (!existsSync(file)) {
      sendJson(res, 404, { ok: false, error: 'ui_not_found', id });
      return true;
    }

    await serveJsAsset(res, file);
    return true;
  }

  /* 跨插件共享前端模块：/_shared/<name>.js，不挂插件注册表，路径仍限定在 plugins\ 内。 */
  const s = pathname.match(SHARED_JS_RE);
  if (s) {
    const file = resolve(PLUGINS_DIR, '_shared', `${s[1]}.js`);
    const inside = file.startsWith(PLUGINS_DIR + sep);
    if (!inside) {
      sendJson(res, 400, { ok: false, error: 'bad_path' });
      return true;
    }
    if (!existsSync(file)) {
      sendJson(res, 404, { ok: false, error: 'shared_not_found', name: s[1] });
      return true;
    }
    await serveJsAsset(res, file);
    return true;
  }

  return false;
}

/** 插件根级样式表：/plugins/<id>/<name>.css；守卫口径同 ui.js（已注册 + enabled + ui:render）。 */
const PLUGIN_ROOT_CSS_RE = /^\/plugins\/([a-z0-9-]{1,32})\/([a-z0-9-]+\.css)$/;

async function servePluginRootCss(res: ServerResponse, pathname: string): Promise<boolean> {
  const m = pathname.match(PLUGIN_ROOT_CSS_RE);
  if (!m) return false;
  const id = m[1];

  const record = loadPlugins().items.find((r) => r.id === id);
  if (!record || !record.enabled) {
    sendJson(res, 404, { ok: false, error: 'not_found', id });
    return true;
  }
  if (!record.permissions.includes('ui:render')) {
    sendJson(res, 404, { ok: false, error: 'ui_not_found', id });
    return true;
  }

  const file = resolve(PLUGINS_DIR, id, m[2]);
  const inside = file === PLUGINS_DIR || file.startsWith(PLUGINS_DIR + sep);
  if (!inside) {
    sendJson(res, 400, { ok: false, error: 'bad_path', id });
    return true;
  }
  if (!existsSync(file)) {
    sendJson(res, 404, { ok: false, error: 'css_not_found', id });
    return true;
  }

  const buf = await readFile(file);
  res.writeHead(200, {
    'Content-Type': 'text/css; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
  return true;
}

/**
 * 插件包内 assets 子树通道：GET /plugins/<id>/assets/<rel>。
 *  - 守卫与 ui.js 同一口径：record 必须已注册且 enabled===true，不放松；
 *  - rel 拒绝 .. / 反斜杠 / 编码穿越 / 空段；resolve 前缀比对落在 <id>/assets/ 内；
 *  - 扩展名须在 PLUGIN_ASSET_EXT_CONTENT_TYPE 白名单；单文件 ≤ PLUGIN_ASSET_MAX_BYTES；
 *  - 文件不存在 → 404 asset_not_found；不命中返回 false 交后续通道。
 */
async function servePluginAsset(res: ServerResponse, pathname: string): Promise<boolean> {
  const m = pathname.match(PLUGIN_ASSET_RE);
  if (!m) return false;
  const id = m[1];
  let rel = m[2];

  if (pathname.includes('\\') || /(%2e|%2E)/.test(pathname) || pathname.includes('..')) return false;
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return false;
  }
  if (rel.includes('\\') || rel.includes('..') || rel.startsWith('/')) return false;
  const segs = rel.split('/');
  if (segs.some((s) => s === '' || s === '.')) return false;

  const record = loadPlugins().items.find((r) => r.id === id);
  if (!record || !record.enabled) {
    sendJson(res, 404, { ok: false, error: 'not_found', id });
    return true;
  }
  // assets 属界面资源，与 ui.js 同一 ui:render 门。
  if (!record.permissions.includes('ui:render')) {
    sendJson(res, 404, { ok: false, error: 'asset_not_found', id });
    return true;
  }

  const ext = extname(rel).toLowerCase();
  const contentType = (PLUGIN_ASSET_EXT_CONTENT_TYPE as Record<string, string>)[ext];
  if (!contentType) {
    sendJson(res, 400, { ok: false, error: 'bad_path', id, reason: 'assets 扩展名不在白名单' });
    return true;
  }

  const assetRoot = resolve(PLUGINS_DIR, id, PLUGIN_ASSET_DIR);
  const file = resolve(assetRoot, rel);
  const inside = file === assetRoot || file.startsWith(assetRoot + sep);
  if (!inside) {
    sendJson(res, 400, { ok: false, error: 'bad_path', id });
    return true;
  }
  if (!existsSync(file)) {
    sendJson(res, 404, { ok: false, error: 'asset_not_found', id });
    return true;
  }

  const buf = await readFile(file);
  if (buf.length > PLUGIN_ASSET_MAX_BYTES) {
    sendJson(res, 413, { ok: false, error: 'too_large', id });
    return true;
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(buf);
  return true;
}

/**
 * 精确白名单静态资源（assets/ 下的两个 DIN 字体 + 一张彩蛋图）。
 *  - pathname 必须与 ASSET_ROUTES 的 key 逐字相等（hasOwnProperty 判定）；
 *  - 含 `..`、`%2e`、反斜杠、或编码穿越段的路径一律不命中，落到原有 404 JSON；
 *  - 不命中返回 false，交由后续逻辑（不自己覆盖别的路由）；
 *  - 文件读失败（ENOENT）→ 404 JSON，不影响进程；
 *  - 接线顺序：插件 runtime 之后、静态白名单之前（插件只注册 /api 前缀，不会撞 /assets/）。
 */
function serveAsset(res: ServerResponse, pathname: string): boolean {
  if (pathname.includes('\\')) return false;
  if (/(%2e|%2E)/.test(pathname)) return false;
  if (pathname.includes('..')) return false;
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes('..') || decoded.includes('\\')) return false;

  if (!Object.prototype.hasOwnProperty.call(ASSET_ROUTES, pathname)) return false;
  const file = (ASSET_ROUTES as Record<string, string>)[pathname];
  let buf: Buffer;
  try {
    buf = readFileSync(file);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e && e.code === 'ENOENT') {
      sendJson(res, 404, { ok: false, error: 'asset_not_found' });
    } else {
      sendJson(res, 500, { error: '读取资源失败', detail: (e && e.message) || String(err) });
    }
    return true;
  }
  const contentType = ASSET_CONTENT_TYPE[pathname] || 'application/octet-stream';
  // 字体可长缓存（max-age=86400）；彩蛋图 no-cache
  const cache = pathname.endsWith('.jpg') ? 'no-cache' : 'max-age=86400';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Cache-Control': cache,
  });
  res.end(buf);
  return true;
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  void (async () => {
    const method = (req.method || 'GET').toUpperCase();
    let pathname = '/';
    let query = new URLSearchParams();
    try {
      const u = new URL(req.url || '/', `http://${HOST}:${SELF_PORT}`);
      pathname = u.pathname;
      query = u.searchParams;
    } catch {
      pathname = '/';
    }

    // 路由级 405 白名单（SPEC §13.2）：
    //  - GET  /api/plugins、GET /api/plugins/:id 仅 GET（HEAD 作为无 body 的 GET 一并放行）
    //  - POST /api/plugins/verify 仅 POST
    const pluginRoute = matchPluginsRoute(pathname);
    if (pluginRoute) {
      const isPostOnly =
        pluginRoute.kind === 'verify' ||
        pluginRoute.kind === 'action' ||
        pluginRoute.kind === 'rescan' ||
        pluginRoute.kind === 'import' ||
        pluginRoute.kind === 'install' ||
        pluginRoute.kind === 'install-github';
      const allowed = isPostOnly ? ['POST'] : ['GET', 'HEAD'];
      const allowHeader = isPostOnly ? 'POST' : 'GET';
      if (!allowed.includes(method)) {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': allowHeader,
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: allowHeader }, null, 2));
        return;
      }
    }

    if (pathname === '/favicon.ico') {
      // 204 空响应 —— 不要 404，Edge 会打错误日志（PT-514）
      res.writeHead(204, { 'Cache-Control': 'no-cache' });
      res.end();
      return;
    }

    if (pathname === '/api/health') {
      const mountedPlugins = getMountedRuntimes().filter(rt => rt.routes.length > 0 && !rt.errors.size).length;
      sendJson(res, 200, { ...handleHealth(), instanceId, mountedPlugins });
      return;
    }

    if (pathname === '/api/status') {
      try {
        const payload = await handleStatus();
        // 双端平台感知：总览/状态响应明确标出宿主平台（PC / Android PRoot）。
        sendJson(res, 200, { ...payload, platform: HOST_PLATFORM });
      } catch (err) {
        // 探测层兜底已经生效；这里再兜一层，绝不让接口 500
        sendJson(res, 200, {
          ok: false,
          error: 'status 采集失败',
          detail: (err as Error)?.message || String(err),
          platform: HOST_PLATFORM,
          time: new Date().toISOString(),
          summary: { ok: 0, degraded: 0, down: 0, total: 0 },
          services: [],
        });
      }
      return;
    }

    if (pathname === '/api/overview') {
      try {
        const payload = await handleOverview();
        // platformOverview 提供当前宿主的主探测端口（手机 3080/3120，PC 沿用动态 DSH 端口）。
        sendJson(res, 200, { ...payload, platform: HOST_PLATFORM, platformOverview: platformOverview() });
      } catch (err) {
        // 与 /api/status 同一套兜底：绝不让接口 500
        sendJson(res, 200, {
          ok: false,
          error: 'overview 采集失败',
          detail: (err as Error)?.message || String(err),
          platform: HOST_PLATFORM,
          time: formatLocalTime(),
          summary: { ok: 0, degraded: 0, down: 0, total: 0 },
          services: [],
        });
      }
      return;
    }

    if (pathname === '/api/features') {
      if (method === 'GET' || method === 'HEAD') {
        handleFeaturesGet(req, res);
        return;
      }
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        'Allow': 'GET',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: 'GET' }, null, 2));
      return;
    }

    // POST /api/features/<id>：一次性 token（归属插件 × 族）+ body 白名单，落盘后回四项快照。
    const featureIdMatch = pathname.match(/^\/api\/features\/([a-zA-Z0-9-]+)$/);
    if (featureIdMatch) {
      if (method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'POST',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: 'POST' }, null, 2));
        return;
      }
      await handleFeatureIdPost(req, res, featureIdMatch[1]);
      return;
    }

    // 一次性 token 发放入口（§C.8）：自身不需要 token
    if (pathname === '/api/tokens') {
      if (method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'POST',
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: 'POST' }, null, 2));
        return;
      }
      await handleTokenIssueDual(req, res);
      return;
    }

    // 核心设置接口（保留前缀 /api/settings，由核心实现，先于插件运行时分发）
    if (pathname === '/api/settings') {
      if (method === 'GET' || method === 'HEAD') {
        await handleSettingsGet(req, res);
        return;
      }
      if (method === 'POST') {
        await handleSettingsPost(req, res);
        return;
      }
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        'Allow': 'GET, POST',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: 'GET, POST' }, null, 2));
      return;
    }

    // /api/settings/xxx 子路径一律 404（核心保留前缀，不向插件开放）
    if (pathname.startsWith('/api/settings/')) {
      sendJson(res, 404, { ok: false, error: 'not_found', path: pathname });
      return;
    }

    // /api/handoff：GET 并行汇聚桥侧只读（桥离线 200 bridge_unavailable）；
    // POST 走统一写门链（一次性 token pluginId='handoff'）并转发桥侧 :3100。
    // 核心路由先于插件运行时分发，不占插件命名空间前缀以外路径。
    if (pathname === '/api/handoff') {
      if (method === 'GET' || method === 'HEAD') {
        await handleHandoffGet(req, res);
        return;
      }
      if (method === 'POST') {
        await handleHandoffPost(req, res);
        return;
      }
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        'Allow': 'GET, POST',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: 'GET, POST' }, null, 2));
      return;
    }

    // /api/handoff/* 子路径一律 404（核心保留前缀，不向插件开放）
    if (pathname.startsWith('/api/handoff/')) {
      sendJson(res, 404, { ok: false, error: 'not_found', path: pathname });
      return;
    }

    // /api/gate：POST 由核心落盘（一次性 token + 白名单 + 原子写 + 读回比对）；
    // GET/HEAD 下放插件，由本机直读 config.json + 桥在线值提供，不再代理老面板 3110。
    if (pathname === '/api/gate') {
      if (method === 'POST') {
        await handleGatePost(req, res);
        return;
      }
    }

    // /api/archive：POST 五动作（create/verify/restore/delete/export）由核心路由处理，
    // 不走插件 feature 门；GET/HEAD 无 id 下放插件 runtime 直读批次列表，
    // 带 ?id= 时由核心读该批次 manifest 详情（只读，无 token）。
    if (pathname === '/api/archive') {
      if (method === 'POST') {
        await handleArchivePost(req, res);
        return;
      }
      if ((method === 'GET' || method === 'HEAD') && query.get('id')) {
        handleArchiveDetail(res, query.get('id') as string);
        return;
      }
    }

    // /api/mood：POST 语义判定开关由核心路由落盘（一次性 token + 备份 + 原子写 + 读回）；
    // GET/HEAD 下放插件 runtime 直读影子样本与配置判定。
    if (pathname === '/api/mood' && method === 'POST') {
      await handleMoodPost(req, res);
      return;
    }

    if (pathname === '/api/tars/usage/recent-conversations' && (method === 'GET' || method === 'HEAD')) {
      await handleUsageRecentConversations(req, res);
      return;
    }

    if (pathname === '/api/tars/persona/core' && (method === 'GET' || method === 'HEAD' || method === 'POST')) {
      await handlePersonaCore(req, res);
      return;
    }

    if (pathname === '/api/tars/persona/rollback' && method === 'POST') {
      await handlePersonaRollback(req, res);
      return;
    }

    // /api/low-power：POST 配置写回由核心路由处理（一次性 token + 白名单校验 +
    // 桥在线透传 3100 / 桥离线本地兜底落盘，明确提示重启生效，不崩 500）；
    // GET/HEAD 下放 plugins/low-power runtime 只读（LMC 探活 + 桥实时状态 + 离线兜底）。
    if (pathname === '/api/low-power' && method === 'POST') {
      await handleLowPowerPost(req, res);
      return;
    }
    // W51-B：独立小模型生命周期（action start/stop/use，一次性 token + 端口白名单）。
    if (pathname === '/api/low-power/standalone') {
      if (method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'POST',
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', allow: 'POST' }, null, 2));
        return;
      }
      await handleLowPowerStandalonePost(req, res);
      return;
    }
    // W20B：生命周期三路由（无端口插件按语义 start / stop / restart；门链与 token 族同配置写）。
    const lpLifecycleMatch = pathname.match(/^\/api\/low-power\/(start|stop|restart)$/);
    if (lpLifecycleMatch) {
      if (method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'POST',
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', allow: 'POST' }, null, 2));
        return;
      }
      await handleLowPowerLifecycle(req, res, lpLifecycleMatch[1] as 'start' | 'stop' | 'restart');
      return;
    }
    // W51-B：陪看 VRR 接管（W51-C 在 see-ops 导出 handleSeeVrr；未落盘时明确 503 而不是 404）。
    if (pathname === '/api/see/vrr') {
      if (method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'POST',
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', allow: 'POST' }, null, 2));
        return;
      }
      const seeVrr = (seeOps as unknown as { handleSeeVrr?: (a: IncomingMessage, b: ServerResponse) => Promise<void> }).handleSeeVrr;
      if (typeof seeVrr === 'function') {
        await seeVrr(req, res);
        return;
      }
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify({ ok: false, error: 'see_vrr_not_ready', detail: 'W51-C handleSeeVrr 尚未落盘' }, null, 2));
      return;
    }
    // W229-C：陪看流（MJPEG 长连）与二进制预览两条只读 GET 直通桥 3100，零整包缓冲。
    if (method === 'GET' && pathname === '/api/see/stream') {
      await handleSeeStream(req, res, new URL(req.url || '/', `http://${HOST}:${SELF_PORT}`));
      return;
    }
    if (method === 'GET' && (pathname === '/api/see/preview' || (pathname === '/api/see' && query.get('want') === 'preview'))) {
      await handleSeePreviewBinary(req, res, new URL(req.url || '/', `http://${HOST}:${SELF_PORT}`));
      return;
    }
    // /api/see/*：四条 POST 陪看写路由由核心路由代理桥 3100（一次性 token + JSON 门，
    // 桥离线 503 see_unavailable）；只读 GET 已由上方直通与插件 runtime 各自承接。
    if (method === 'POST') {
      if (pathname === '/api/see/watch/stop') {
        await handleSeeWatchStop(req, res);
        return;
      }
      if (pathname === '/api/see/watch') {
        await handleSeeWatchStart(req, res);
        return;
      }
      if (pathname === '/api/see/ask') {
        await handleSeeAsk(req, res);
        return;
      }
      if (pathname === '/api/see') {
        await handleSeeLook(req, res);
        return;
      }
    }

    // guardian 看守接管开关（核心路由：一次性绑定 token，族 watchdog）
    const guardianMatch = pathname.match(/^\/api\/watchdog\/([a-z-]+)\/adopt$/);
    if (guardianMatch) {
      if (method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'POST',
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', allow: 'POST' }, null, 2));
        return;
      }
      if (!isPluginRuntimeFlagActive('guardian')) {
        sendJson(res, 403, { ok: false, error: 'plugin_disabled', pluginId: 'guardian' });
        return;
      }
      await handleGuardianAdopt(req, res, guardianMatch[1]);
      return;
    }

    // W103TA：编排组管理代理（/api/bridge/orchestrator/*）在既有 bridge 精确路由之前分发，
    // 只命中本前缀，不改变 /api/bridge/restart|hide|service 的既有顺序与鉴权。
    if (pathname === '/api/bridge/orchestrator' || pathname.startsWith('/api/bridge/orchestrator/')) {
      await handleBridgeOrchestrator(req, res);
      return;
    }

    if (pathname.startsWith('/api/saves/')) {
      if (await handleSavesApi(req, res, pathname, query)) return;
    }

    if (pathname.startsWith('/api/onboarding/')) {
      if (await handleOnboardingApi(req, res, pathname)) return;
    }

    if (pathname.startsWith('/api/updater/')) {
      if (await handleUpdaterApi(req, res, pathname)) return;
    }

    if (pathname === '/api/hub/status') {
      if (await handleHubStatus(req, res, pathname)) return;
    }

    if (pathname === '/api/hub/brain-model') {
      if (await hubBrainModel.handle(req, res, pathname)) return;
    }

    if (pathname === '/api/inbox/pending') {
      if (await handleInboxApi(req, res, pathname)) return;
    }

    if (pathname === '/api/brains' || pathname.startsWith('/api/brains/')) {
      if (await handleBrainsApi(req, res, pathname)) return;
    }

    if (pathname === '/api/plugins/updates/check') {
      await pluginUpdater.handleCheck(req, res);
      return;
    }

    if (pathname === '/api/plugins/updates/apply') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }
      await pluginUpdater.handleApply(req, res, features);
      return;
    }

    if (pathname === '/api/plugins/install-github') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }
      await pluginUpdater.handleInstallFromGithub(req, res, features);
      return;
    }

    if (pathname.startsWith('/api/doctor/')) {
      if (await handleDoctorApi(req, res, pathname)) return;
    }

    if (method === 'GET' && pathname === '/api/desktop/explore') {
      try {
        const upstream = await bridgeApi('/api/desktop/explore', { timeoutMs: 4000 });
        sendJson(res, 200, upstream);
      } catch (err) {
        sendJson(res, 200, { ok: false, error: 'bridge_unreachable', detail: String((err as Error)?.message ?? err).slice(0, 80) });
      }
      return;
    }

    if (pathname === '/api/low-power/activity-policy' || pathname === '/api/low-power/activity-pause') {
      if (await handleActivityPolicy(req, res, pathname)) return;
    }

    if (pathname.startsWith('/api/memory/')) {
      if (process.env.FF_W115B_MEMORY_API === '0') {
        sendJson(res, 503, { ok: false, error: 'FEATURE_DISABLED', feature: 'FF_W115B_MEMORY_API' });
        return;
      }
      if (await handleMemoryApi(req, res, pathname)) return;
    }

    if (pathname === '/api/channels/groups') {
      if (process.env.FF_W115C_GROUPS_API === '0') {
        sendJson(res, 503, { ok: false, error: 'FEATURE_DISABLED', feature: 'FF_W115C_GROUPS_API' });
        return;
      }
      if (handleChannelGroups(req, res, pathname)) return;
    }

    // 桥运维：restart（隐藏启动 + 自检）/ hide（只隐藏不杀），核心路由直连，token 族 bridge
    if (pathname === '/api/bridge/restart' || pathname === '/api/bridge/hide') {
      if (method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'POST',
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', allow: 'POST' }, null, 2));
        return;
      }
      if (pathname === '/api/bridge/restart') {
        await handleBridgeRestart(req, res);
      } else {
        await handleBridgeHide(req, res);
      }
      return;
    }

    // 桥受控服务编排（核心路由直连，不进插件 runtime；门链走 handleWrite）
    if (pathname === '/api/bridge/service') {
      if (method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'POST',
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', allow: 'POST' }, null, 2));
        return;
      }
      await handleBridgeService(req, res);
      return;
    }

    // SnowLuma 属主服务编排（核心路由直连，不进插件 runtime；门链走 handleWrite）
    if (pathname === '/api/snowluma/service') {
      if (method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'POST',
          'Cache-Control': 'no-cache',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', allow: 'POST' }, null, 2));
        return;
      }
      await handleSnowlumaService(req, res);
      return;
    }

    // 写动作点击审计：GET /api/system/action-log（只读，不走写门链，最近 50 条）
    if (pathname === '/api/system/action-log') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'GET',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: 'GET' }, null, 2));
        return;
      }
      handleActionLogGet(req, res);
      return;
    }

    // 受控服务：GET /api/system/services 聚合只读；POST /api/system/services 批量启停编排
    if (pathname === '/api/system/services') {
      if (method === 'GET' || method === 'HEAD') {
        await systemOps.handleServicesGet(req, res);
        return;
      }
      if (method === 'POST') {
        await systemOps.handleServicesPost(req, res);
        return;
      }
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        'Allow': 'GET, POST',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: 'GET, POST' }, null, 2));
      return;
    }

    // 自定义分组：GET /api/system/service-groups 聚合只读；POST 走统一写门链（create/update/delete/reorder）
    if (pathname === '/api/system/service-groups') {
      if (method === 'GET' || method === 'HEAD') {
        await systemOps.handleGroupsGet(req, res);
        return;
      }
      if (method === 'POST') {
        await systemOps.handleGroupsPost(req, res);
        return;
      }
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        'Allow': 'GET, POST',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: 'GET, POST' }, null, 2));
      return;
    }

    // 机器人状态只读聚合：GET /api/system/bot（无写门、无 token；handler 由 system-bot.ts 提供）
    if (pathname === '/api/system/bot') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'GET',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: 'GET' }, null, 2));
        return;
      }
      const botStatus = await handleSystemBot();
      sendJson(res, 200, botStatus);
      return;
    }

    // 系统运维：shutdown / restart（核心路由直连，一次性绑定 token，族 system）
    if (pathname === '/api/system/shutdown' || pathname === '/api/system/restart') {
      if (method !== 'POST') {
        res.writeHead(405, {
          'Content-Type': 'application/json; charset=utf-8',
          'Allow': 'POST',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow: 'POST' }, null, 2));
        return;
      }
      if (pathname === '/api/system/shutdown') {
        await systemOps.handleShutdown(req, res);
      } else {
        await systemOps.handleRestart(req, res);
      }
      return;
    }

    if (pluginRoute?.kind === 'list') {
      sendJson(res, 200, handlePluginList());
      return;
    }

    if (pluginRoute?.kind === 'verify') {
      sendJson(res, 200, await handlePluginVerify());
      return;
    }

    if (pluginRoute?.kind === 'detail') {
      let seg = pathname.slice('/api/plugins/'.length);
      try {
        seg = decodeURIComponent(seg);
      } catch {
        sendJson(res, 404, { ok: false, error: 'plugin_not_found', id: seg });
        return;
      }
      const detail = handlePluginDetail(seg);
      if (detail.status === 'not_found') {
        sendJson(res, 404, detail.body);
      } else {
        sendJson(res, 200, detail.body);
      }
      return;
    }

    if (pluginRoute?.kind === 'export') {
      handlePluginExport(res, pluginRoute.id);
      return;
    }

    if (pluginRoute?.kind === 'action') {
      await handlePluginAction(req, res, pluginRoute.id, pluginRoute.action, features);
      return;
    }

    if (pluginRoute?.kind === 'rescan') {
      await handlePluginRescan(req, res, features);
      return;
    }

    if (pluginRoute?.kind === 'install') {
      await handlePluginInstall(req, res, features);
      return;
    }

    if (pluginRoute?.kind === 'import') {
      await handlePluginImport(req, res, features);
      return;
    }

    // 插件运行时分发：核心路由判断之后、静态资源判断之前（§2.5 接线顺序）
    for (const rt of getMountedRuntimes()) {
      const matched = rt.match(method, pathname);
      if (matched) {
        await rt.handle(req, res, matched, query);
        return;
      }
    }

    // 未命中任何插件路由：非 GET/HEAD 才 405；Allow 取该 pathname 已注册方法
    if (method !== 'GET' && method !== 'HEAD') {
      const allow = methodsRegisteredFor(pathname);
      res.writeHead(405, {
        'Content-Type': 'application/json; charset=utf-8',
        'Allow': allow,
        'Cache-Control': 'no-cache',
      });
      res.end(JSON.stringify({ ok: false, error: 'method_not_allowed', method, allow }, null, 2));
      return;
    }

    if (await servePluginUiJs(res, pathname)) {
      return;
    }

    // 插件根级样式表：/plugins/<id>/<name>.css，守卫口径同 ui.js。
    if (await servePluginRootCss(res, pathname)) {
      return;
    }

    // 插件包内 assets 子树：守卫口径同 ui.js（已注册且 enabled），扩展名/穿越/上限受控。
    if (await servePluginAsset(res, pathname)) {
      return;
    }

    // 精确白名单 assets：插件 runtime 之后、静态白名单之前
    if (serveAsset(res, pathname)) {
      return;
    }

    const staticName = staticNameFor(pathname);
    if (staticName) {
      await serveStatic(res, staticName);
      return;
    }

    sendJson(res, 404, { error: 'not found', path: pathname });
  })().catch((err) => {
    console.error('[tars-connect] 未捕获的请求处理异常:', err);
    try {
      sendJson(res, 500, { error: 'internal error', detail: (err as Error)?.message || String(err) });
    } catch {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
  });
});

/** 系统运维处理器：闭包持有 server 引用，供 shutdown/restart 收尾编排。 */
const systemOps = createSystemOpsHandlers(server);

/**
 * listen 阶段失败（端口被占用 / 权限不足 / 地址不可用……）
 *
 * 绝不能只 log 就完事：那样进程会变成「活着但什么都没干」的空壳 ——
 * 不监听任何端口，却占着进程槽位、退出码是 0，自动化验收会误判成「服务已启动」。
 * 所以这里直接以非零退出码退出。
 */
server.on('error', (err: NodeJS.ErrnoException) => {
  const code = (err && err.code) || 'UNKNOWN';
  const message = (err && err.message) || String(err);
  console.error(`[tars-connect] HTTP server error: ${code} — ${message}`);
  if (code === 'EADDRINUSE') {
    console.error(
      `[tars-connect] 端口 ${SELF_PORT} 已被占用 —— 换个端口再起：--port ${SELF_PORT + 10}`,
    );
    console.error(
      `[tars-connect] （也可以先关掉占用该端口的进程：netstat -ano | findstr :${SELF_PORT}）`,
    );
  } else {
    console.error(
      `[tars-connect] 无法监听 ${HOST}:${SELF_PORT} —— 检查端口可用性与权限后重试`,
    );
  }
  process.exit(1);
});

// 顶层兜底：进程不许静默死掉
process.on('uncaughtException', (err) => {
  console.error('[tars-connect] uncaughtException:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[tars-connect] unhandledRejection:', reason);
});

async function boot(): Promise<void> {
  try {
    const migration = await migrateDefaults(DEFAULT_TRUE_IDS);
    if (migration.preservedDisabled?.length) {
      console.log(`[features] 保留原有关闭设置 ${migration.preservedDisabled.join(', ')}，如需启用请在控制台复核`);
    }
    const loaded = loadPlugins();
    await mountAllPlugins(loaded.items, features);
    // 活 provider：每次 loadPlugins() 现算 runtime 最新状态（含请求期新发生的 broken）；
    // 注册期 broken/conflict 由 rt.errors 携带，优先级高于请求期 fault。
    setRuntimeStatusProvider(() => {
      const map = new Map<string, { status: 'broken' | 'conflict'; error: string }>();
      for (const rt of getMountedRuntimes()) {
        for (const [pid, reason] of rt.errors) {
          const status = rt.fault?.status === 'conflict' ? 'conflict' : 'broken';
          map.set(pid, { status, error: reason });
        }
      }
      return map;
    });
    // §12.5 受控服务看守：仅对期望 up 的 resident / 手动拉起的 ondemand 退避重试；内存态，不落盘。
    startServiceWatchdog();
  } catch (err) {
    console.error('[tars-connect] 插件运行时装载失败（降级为空运行时）：', err);
  }
  server.listen(SELF_PORT, HOST, () => {
    recordInstance(server, SELF_PORT);
    console.log(`TARS-CONNECT(rewrite) listening on http://${HOST}:${SELF_PORT}`);
    console.log(`[tars-connect] ui dir: ${UI_DIR}`);
  });
}

if (process.env.TARS_W69_TEST_IMPORT !== '1') void boot();

export { server, resolveBindHost };
