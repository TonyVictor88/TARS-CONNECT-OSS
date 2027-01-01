/**
 * TARS-CONNECT(rewrite) · 全局配置
 *
 * 约束（见 SPEC.md §3.1）：
 *  - Node 24 strip-only 直跑 .ts，禁止 enum / namespace / 参数属性 / 装饰器
 *  - 相对 import 必须带 .ts 后缀
 *  - 路径不许写死项目根，一律用相对本文件的推法
 */
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SERVICE_NAME = 'tars-connect-rewrite';

/** 契约版本（与 version.ts 同源，version.ts 处转发本值）。 */
export const CONTRACT_VERSION = 'v1.1';

/**
 * 服务版本：单真源 = 同仓 package.json 的 version；读不到 / 解析失败回退 '0.2.0'。
 * 路径相对本文件推算（server/config.ts → ../package.json），不写死项目根。
 */
export const SERVICE_VERSION: string = (() => {
  try {
    const raw = readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8');
    const pkg = JSON.parse(raw.replace(/^\uFEFF/, '')) as { version?: unknown };
    const v = typeof pkg.version === 'string' ? pkg.version.trim() : '';
    return v !== '' ? v : '0.2.0';
  } catch {
    return '0.2.0';
  }
})();

export const DEFAULT_PORT = 3210;

/* ------------------------------------------------------------------ */
/* 双端宿主平台识别（PC / Android PRoot）                               */
/* ------------------------------------------------------------------ */

/** 宿主平台：`pc` = Windows/桌面；`android` = 手机 PRoot/Termux 容器。 */
export type HostPlatform = 'pc' | 'android';

/** 显式平台覆盖环境变量：`TARS_PLATFORM=pc|android` 优先于任何自动判定。 */
export const HOST_PLATFORM_ENV = 'TARS_PLATFORM';

/** Android/PRoot 特征路径（只读存在性判定，不访问 /proc）。 */
export const ANDROID_PROOT_MARKER = '/sdcard/tars-anywhere';

/** Android/PRoot 特征环境变量（任一非空即视为 Android 运行面）。 */
export const ANDROID_ENV_MARKERS = ['DSH_GO_RUNTIME_ROOT', 'ANDROID_ROOT', 'ANDROID_DATA', 'TERMUX_VERSION'] as const;

/**
 * 解析宿主平台（可注入，便于单测模拟 Linux PRoot）：
 *  1. `env.TARS_PLATFORM` 显式 `pc` / `android` 覆盖；
 *  2. 非 linux 平台（win32/darwin/…）一律 `pc`；
 *  3. linux 下命中 PRoot/Android 特征（`/sdcard/tars-anywhere` 或特征环境变量）→ `android`；
 *  4. 其余 `pc`。
 *
 * 判定只读、无副作用、不抛错；不在 Windows 上把缺失的 Android 路径当故障。
 */
export function resolveHostPlatform(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  pathExists: (p: string) => boolean = existsSync,
): HostPlatform {
  const override = typeof env[HOST_PLATFORM_ENV] === 'string' ? env[HOST_PLATFORM_ENV].trim().toLowerCase() : '';
  if (override === 'pc' || override === 'android') return override;

  if (platform !== 'linux') return 'pc';

  for (const key of ANDROID_ENV_MARKERS) {
    const v = env[key];
    if (typeof v === 'string' && v.trim() !== '') return 'android';
  }
  try {
    if (pathExists(ANDROID_PROOT_MARKER)) return 'android';
  } catch {
    /* 路径不可读按未命中处理，绝不因此抛错 */
  }
  return 'pc';
}

/** 本进程宿主平台快照（启动期一次判定；需要动态判定时调用 resolveHostPlatform）。 */
export const HOST_PLATFORM: HostPlatform = resolveHostPlatform();

/* ------------------------------------------------------------------ */
/* 手机端能力桥（dsh-app-phone，默认 127.0.0.1:3120）                    */
/* ------------------------------------------------------------------ */

export const PHONE_BRIDGE_DEFAULT_HOST = '127.0.0.1';
export const PHONE_BRIDGE_DEFAULT_PORT = 3120;
export const PHONE_BRIDGE_URL_ENV = 'TARS_PHONE_BRIDGE_URL';
export const PHONE_BRIDGE_PORT_ENV = 'TARS_PHONE_BRIDGE_PORT';

export type PhoneBridgeConfig = {
  host: string;
  port: number;
  /** 归一化后的 `http://host:port`（无尾斜杠）。 */
  baseUrl: string;
  /** 来源：`env-url` / `env-port` / `default`。 */
  source: 'env-url' | 'env-port' | 'default';
};

function validPort(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

/**
 * 探测手机端能力桥配置（默认 `127.0.0.1:3120`）。
 * 允许 `TARS_PHONE_BRIDGE_URL`（完整 URL）或 `TARS_PHONE_BRIDGE_PORT` 覆盖；非法值静默回默认。
 */
export function resolvePhoneBridgeConfig(env: NodeJS.ProcessEnv = process.env): PhoneBridgeConfig {
  const rawUrl = typeof env[PHONE_BRIDGE_URL_ENV] === 'string' ? env[PHONE_BRIDGE_URL_ENV].trim() : '';
  if (rawUrl !== '') {
    try {
      const u = new URL(rawUrl);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.port) {
        const port = validPort(u.port);
        if (port !== null) {
          return { host: u.hostname || PHONE_BRIDGE_DEFAULT_HOST, port, baseUrl: `${u.protocol}//${u.host}`, source: 'env-url' };
        }
      }
    } catch {
      /* 非法 URL 回退端口/默认 */
    }
  }
  const envPort = validPort(env[PHONE_BRIDGE_PORT_ENV]);
  if (envPort !== null) {
    return {
      host: PHONE_BRIDGE_DEFAULT_HOST,
      port: envPort,
      baseUrl: `http://${PHONE_BRIDGE_DEFAULT_HOST}:${envPort}`,
      source: 'env-port',
    };
  }
  return {
    host: PHONE_BRIDGE_DEFAULT_HOST,
    port: PHONE_BRIDGE_DEFAULT_PORT,
    baseUrl: `http://${PHONE_BRIDGE_DEFAULT_HOST}:${PHONE_BRIDGE_DEFAULT_PORT}`,
    source: 'default',
  };
}

/**
 * 静态资源白名单（防目录穿越），SPEC §2.1。
 * `layout-touch.css` 是 W34-P1-C 的移动端/触屏适配样式层（仅新增入口，不改既有顺序）。
 */
export const STATIC_ALLOWLIST = ['index.html', 'satellite.html', 'satellite.js', 'tinyasr-client.js', 'styles.css', 'app.js', 'motion.css', 'motion.js', 'side-cursor.css', 'tui-log.css', 'tui-log.js', 'tars-select.js', 'layout-wide.css', 'theme-oled.css', 'm3.css', 'style-profile.css', 'layout-touch.css'] as const;

/** 桥配置文件（DSH 端口来源）；路径真源在 data/local/paths.ts（BRIDGE_DIR/config.json） */
import { BRIDGE_CONFIG } from './data/local/paths.ts';
export { BRIDGE_CONFIG };

/**
 * DSH 端口兜底值：本仓隔离运行面 DSH（VIVIAN 运行面）固定监听 3220。
 * 旧桌面版 Web 调试口 19387 已随「DSH 桌面版」监控一并退役，不再作兜底。
 */
export const DSH_FALLBACK_PORT = 3220;

/** 超时，SPEC §2.6 */
export const TCP_TIMEOUT_MS = 800;
export const HTTP_TIMEOUT_MS = 1500;
export const OVERALL_BUDGET_MS = 3000;

/**
 * 相对本文件推算：server/config.ts -> ../ui => <repo>/ui
 */
export const UI_DIR = fileURLToPath(new URL('../ui', import.meta.url));

/**
 * 精确白名单静态资源映射（只这三个 key，不许通配、不许目录拼接）。
 * 路径一律相对本文件推算，不写死项目根。
 */
export const ASSET_ROUTES = {
  '/assets/fonts/DIN-1451-Mittelschrift.ttf': fileURLToPath(new URL('../assets/fonts/DIN-1451-Mittelschrift.ttf', import.meta.url)),
  '/assets/fonts/DIN-1451-FetteBreitschrift.ttf': fileURLToPath(new URL('../assets/fonts/DIN-1451-FetteBreitschrift.ttf', import.meta.url)),
  '/assets/fonts/DIN-2014-Bold.ttf': fileURLToPath(new URL('../assets/fonts/DIN-2014-Bold.ttf', import.meta.url)),
  '/assets/fonts/EngschriftDIN1422W01-D.ttf': fileURLToPath(new URL('../assets/fonts/EngschriftDIN1422W01-D.ttf', import.meta.url)),
  '/assets/fonts/MiSans-Regular.otf': fileURLToPath(new URL('../assets/fonts/MiSans-Regular.otf', import.meta.url)),
  '/assets/fonts/MiSans-Demibold.otf': fileURLToPath(new URL('../assets/fonts/MiSans-Demibold.otf', import.meta.url)),
  '/assets/egg/snowline.jpg': fileURLToPath(new URL('../assets/egg/snowline.jpg', import.meta.url)),
  '/assets/icons/16.png': fileURLToPath(new URL('../assets/icons/16.png', import.meta.url)),
  '/assets/icons/20.png': fileURLToPath(new URL('../assets/icons/20.png', import.meta.url)),
  '/assets/icons/24.png': fileURLToPath(new URL('../assets/icons/24.png', import.meta.url)),
  '/assets/icons/32.png': fileURLToPath(new URL('../assets/icons/32.png', import.meta.url)),
  '/assets/icons/40.png': fileURLToPath(new URL('../assets/icons/40.png', import.meta.url)),
  '/assets/icons/48.png': fileURLToPath(new URL('../assets/icons/48.png', import.meta.url)),
  '/assets/icons/64.png': fileURLToPath(new URL('../assets/icons/64.png', import.meta.url)),
  '/assets/icons/96.png': fileURLToPath(new URL('../assets/icons/96.png', import.meta.url)),
  '/assets/icons/128.png': fileURLToPath(new URL('../assets/icons/128.png', import.meta.url)),
  '/assets/icons/256.png': fileURLToPath(new URL('../assets/icons/256.png', import.meta.url)),
} as const;

/** 与 ASSET_ROUTES 逐 key 对应的 Content-Type（.ttf → font/ttf，.otf → font/otf，.jpg → image/jpeg）。 */
export const ASSET_CONTENT_TYPE: Readonly<Record<string, string>> = {
  '/assets/fonts/DIN-1451-Mittelschrift.ttf': 'font/ttf',
  '/assets/fonts/DIN-1451-FetteBreitschrift.ttf': 'font/ttf',
  '/assets/fonts/DIN-2014-Bold.ttf': 'font/ttf',
  '/assets/fonts/EngschriftDIN1422W01-D.ttf': 'font/ttf',
  '/assets/fonts/MiSans-Regular.otf': 'font/otf',
  '/assets/fonts/MiSans-Demibold.otf': 'font/otf',
  '/assets/egg/snowline.jpg': 'image/jpeg',
  '/assets/icons/16.png': 'image/png',
  '/assets/icons/20.png': 'image/png',
  '/assets/icons/24.png': 'image/png',
  '/assets/icons/32.png': 'image/png',
  '/assets/icons/40.png': 'image/png',
  '/assets/icons/48.png': 'image/png',
  '/assets/icons/64.png': 'image/png',
  '/assets/icons/96.png': 'image/png',
  '/assets/icons/128.png': 'image/png',
  '/assets/icons/256.png': 'image/png',
};

/* ------------------------------------------------------------------ */
/* 核心设置项白名单（设置中心后端：GET 回传枚举 / POST 校验，唯一真源）    */
/* ------------------------------------------------------------------ */

/** 设置值类型：布尔 / 字符串枚举 / 整数枚举。 */
export type SettingValueType = 'boolean' | 'string' | 'number';

export type SettingSchemaEntry = {
  type: SettingValueType;
  /** 允许取值枚举（boolean 键为 [true, false]）。 */
  allowed: readonly (string | number | boolean)[];
  /** 默认值。 */
  default: string | number | boolean;
  /** true = 自由字符串（不走枚举），由路由按类型/长度/URL 形态校验。 */
  freeform?: boolean;
  /** true = 逗号分隔的页面 id 列表（空串允许；非空按 idList 正则校验）。 */
  idList?: boolean;
  /** true = nav.groups 自定义分组 JSON（非 URL 形态，按分组结构校验）。 */
  navGroups?: boolean;
  /** true = 严格十六进制颜色（空串允许，表示回到默认冰蓝；非空只允许 #RRGGBB）。 */
  hexColor?: boolean;
};

/**
 * 设置项白名单（键 → 允许值 → 默认）。
 *  - GET /api/settings 据此回传 enums 与 defaults；
 *  - POST /api/settings 据此逐键校验；不在表内的键一律 400 invalid_value，
 *    不许静默接受、不许自动纠正。
 */
export const SETTINGS_SCHEMA: Readonly<Record<string, SettingSchemaEntry>> = {
  'theme.motion': { type: 'string', allowed: ['full', 'lite', 'off'], default: 'full' },
  'theme.led': { type: 'boolean', allowed: [true, false], default: true },
  'theme.ledColor': { type: 'string', allowed: [], default: '', hexColor: true },
  'theme.density': { type: 'string', allowed: ['compact', 'comfortable'], default: 'compact' },
  'theme.style': { type: 'string', allowed: ['tui', 'm3'], default: 'tui' },
  'theme.tuiFontSize': { type: 'number', allowed: [11, 12, 13, 14, 15, 16], default: 12 },
  /* W189-A：纯框发光开关（唯一真源）。布尔严校由 routes/settings.ts 的 valueMatches 按 type 直接判
     typeof === 'boolean'，'true' / 1 / null 一律 400；set-reset 时按 default 归回 false。 */
  'theme.wireframeGlow': { type: 'boolean', allowed: [true, false], default: false },
  'poll.intervalMs': { type: 'number', allowed: [3000, 5000, 10000, 0], default: 5000 },
  'console.keepLines': { type: 'number', allowed: [300, 600, 1200], default: 300 },
  'console.filterDebugNoise': { type: 'boolean', allowed: [true, false], default: true },
  'time.hours': { type: 'number', allowed: [24, 12], default: 24 },
  'time.withDate': { type: 'boolean', allowed: [true, false], default: false },
  'dshWebUrl': { type: 'string', allowed: [], default: '', freeform: true },
  'nav.order': { type: 'string', allowed: [], default: '', idList: true },
  'nav.hidden': { type: 'string', allowed: [], default: '', idList: true },
  'nav.collapsedGroups': { type: 'string', allowed: [], default: '', idList: true },
  'nav.rail': { type: 'boolean', allowed: [true, false], default: false },
  'nav.groups': { type: 'string', allowed: [], default: '', navGroups: true },
  'alert.ids': { type: 'string', allowed: [], default: '', idList: true },
  'tts.lanOpen': { type: 'boolean', allowed: [true, false], default: false },
};

/** 核心设置 token 绑定：pluginId 与动作族（与内置 settings 插件同 id）。 */
export const SETTINGS_PLUGIN_ID = 'settings';
export const SETTINGS_ACTION_FAMILY = 'settings';

/** 设置持久化文件：<repo>/runtime/settings.json（路径写死，不接受任何用户输入拼接）。 */
export const SETTINGS_FILE = fileURLToPath(new URL('../runtime/settings.json', import.meta.url));

/* ------------------------------------------------------------------ */
/* 外部导入（§3.5 zip 包）限额与白名单 —— 唯一真源，routes/zip.ts 复用    */
/* ------------------------------------------------------------------ */

/** 上传包体积上限：20 MB（Content-Length 预判 + 实读长度二次校验）。 */
export const ZIP_IMPORT_MAX_BYTES = 20 * 1024 * 1024;
/** 解压后总量上限：32 MB（防 zip bomb，解压过程中累计中断）。 */
export const ZIP_IMPORT_MAX_UNZIPPED = 32 * 1024 * 1024;
/** 包内条目数上限。 */
export const ZIP_IMPORT_MAX_ENTRIES = 200;
/** 包内允许出现的文件名（basename 白名单；manifest.json 必需）。assets/ 子树另见 PLUGIN_ASSET_* 规则。 */
export const ZIP_IMPORT_ALLOWLIST = ['manifest.json', 'index.ts', 'ui.js', 'README.md'] as const;

/**
 * 插件包内 `assets/` 子树规则（导入落盘与受控静态通道共用同一份）。
 *  - 仅允许下列扩展名；其余扩展名的 assets 条目按 unexpected_file 拒；
 *  - 单文件大小上限 PLUGIN_ASSET_MAX_BYTES；总量仍受 ZIP_IMPORT_MAX_UNZIPPED 约束；
 *  - 条目名穿越（.. / 绝对路径 / 盘符 / 反斜杠）由 zip.ts 词法 + safeResolve 前缀比对双重拒绝。
 */
export const PLUGIN_ASSET_DIR = 'assets';
export const PLUGIN_ASSET_EXT_CONTENT_TYPE = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
} as const;
/** 插件包内单个 assets 文件大小上限：1 MB。 */
export const PLUGIN_ASSET_MAX_BYTES = 1 * 1024 * 1024;
/** 导入/重扫这类全局管理动作绑定的内置管理插件 id（token 绑定口径复用现有 /api/tokens 链路）。 */
export const IMPORT_ADMIN_PLUGIN_ID = 'plugins';

export type ServiceTarget = {
  id: string;
  label: string;
  host: string;
  port: number | 'dynamic';
  mode: 'tcp' | 'http';
  httpPath?: string;
  note?: string;
  /** 401/403 视为正常态（如 OneBot 本来就要令牌），不进 auth 档 */
  authAsOk?: boolean;
};

/**
 * 探测目标 —— 本机 / 远端共 8 项，顺序与 id 不许改。
 * 「DSH 桌面版」（`dsh-desktop`，进程探活 DeepSeek Harness.exe）已移除：
 * 桌面版不再纳入面板监控；DSH 只保留 `dsh-web` 这一条指向本仓运行面（3220）的调试口。
 */
export const TARGETS: ServiceTarget[] = [
  {
    id: 'bridge',
    label: 'QQ 桥',
    host: '127.0.0.1',
    port: 3100,
    mode: 'http',
    httpPath: '/api/status',
    note: '只读接口免令牌（实测 200）',
  },
  {
    id: 'snowluma',
    label: 'OneBot HTTP（需令牌）',
    host: '127.0.0.1',
    port: 3000,
    mode: 'http',
    httpPath: '/get_status',
    authAsOk: true,
    note: 'OneBot 本来就要令牌；401 属正常，不降级',
  },
  {
    id: 'snowluma-ws',
    label: 'SnowLuma WS',
    host: '127.0.0.1',
    port: 3001,
    mode: 'tcp',
    note: 'OneBot 事件源',
  },
  {
    id: 'lmc',
    label: 'LMC 本地模型',
    host: '127.0.0.1',
    port: 8080,
    mode: 'http',
    httpPath: '/v1/models',
    note: 'OpenAI 兼容，实测 200',
  },
  {
    id: 'tts',
    label: 'Breeze TTS 2',
    host: '127.0.0.1',
    port: 9881,
    mode: 'http',
    httpPath: '/health',
    note: '主通道 = TARS 面板 + VIVIAN QQ 语音，只探 /health 不合成',
  },
  {
    id: 'vivian-voice',
    label: 'VIVIAN 语音链路',
    host: '127.0.0.1',
    port: 3100,
    mode: 'http',
    httpPath: '/api/socialV2/voice-status',
    note: '桥侧只读状态；5xx = 最近合成失败或引擎不可达，失败只在这里报，不再往 QQ 发提示',
  },
  {
    id: 'dsh-web',
    label: 'DSH Web 调试口',
    host: '127.0.0.1',
    port: 'dynamic',
    mode: 'http',
    httpPath: '/',
    authAsOk: true,
    note: '端口优先取信息中枢（runtime/state/hub-brain-config.json），回退 qq-bridge/config.json 的 dsh.baseUrl（当前 3220 = 本仓 VIVIAN 运行面 DSH；读不到才兜底 3220）；401/403=需令牌（正常），200=ok，连接拒=down',
  },
  {
    id: 'box',
    label: '盒子 TARS',
    host: '192.168.3.81',
    port: 3120,
    mode: 'http',
    httpPath: '/api/health',
    note: '远端盒子，不是本机；实测 200',
  },
];

/* ------------------------------------------------------------------ */
/* 端口解析                                                            */
/* ------------------------------------------------------------------ */

function parsePortArg(argv: string[]): number | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' || a === '-p') {
      const v = Number(argv[i + 1]);
      if (Number.isInteger(v) && v > 0 && v < 65536) return v;
      return null;
    }
    if (a.startsWith('--port=')) {
      const v = Number(a.slice('--port='.length));
      if (Number.isInteger(v) && v > 0 && v < 65536) return v;
      return null;
    }
  }
  return null;
}

/**
 * 本服务端口：--port N > PORT 环境变量 > 3210
 */
export const SELF_PORT: number = (() => {
  const fromArg = parsePortArg(process.argv.slice(2));
  if (fromArg !== null) return fromArg;
  const fromEnv = Number(process.env.PORT);
  if (Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536) return fromEnv;
  return DEFAULT_PORT;
})();

/* ------------------------------------------------------------------ */
/* DSH 端口动态解析（SPEC §2.5）                                        */
/* ------------------------------------------------------------------ */

export type DshPortInfo = {
  port: number;
  /** true = 从 qq-bridge/config.json 成功解析；false = 走了兜底 */
  resolved: boolean;
  /** 兜底原因（解析失败时给出人话，写进 detail） */
  reason: string | null;
};

let dshCache: DshPortInfo | null = null;

function fallback(reason: string): DshPortInfo {
  return { port: DSH_FALLBACK_PORT, resolved: false, reason };
}

/**
 * 优先从信息中枢真源（runtime/state/hub-brain-config.json）解析 DSH 端口，
 * 缺省回退 qq-bridge/config.json，任何异常兜底 3220（本仓运行面），不抛错。
 * 结果缓存在模块级变量里，读一次就缓存。
 */
export function resolveDshPortInfo(): DshPortInfo {
  if (dshCache) return dshCache;
  const parseBaseUrlPort = (baseUrl: unknown, originLabel: string): DshPortInfo | null => {
    if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return null;
    try {
      const parsed = new URL(baseUrl.trim());
      if (!parsed.port) return fallback(`${originLabel} dsh.baseUrl 未指定端口：${baseUrl}`);
      const port = Number(parsed.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        return fallback(`${originLabel} dsh.baseUrl 端口非法：${parsed.port}`);
      }
      return { port, resolved: true, reason: null };
    } catch {
      return fallback(`${originLabel} dsh.baseUrl 不是合法 URL：${baseUrl}`);
    }
  };
  let info: DshPortInfo | null = null;
  try {
    const hubFile = join(dirname(dirname(BRIDGE_CONFIG)), 'runtime', 'state', 'hub-brain-config.json');
    const hubRaw = readFileSync(hubFile, 'utf8').replace(/^\uFEFF/, '');
    const hubCfg = JSON.parse(hubRaw) as { selection?: { baseUrl?: unknown } };
    info = parseBaseUrlPort(hubCfg?.selection?.baseUrl, '信息中枢');
  } catch {
    info = null;
  }
  if (!info || !info.resolved) {
    try {
      let raw = readFileSync(BRIDGE_CONFIG, 'utf8');
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      const cfg = JSON.parse(raw) as { dsh?: { baseUrl?: unknown } };
      info = parseBaseUrlPort(cfg?.dsh?.baseUrl, 'qq-bridge/config.json')
        ?? fallback('信息中枢与 qq-bridge/config.json 均缺少 dsh.baseUrl');
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e && e.code === 'ENOENT') {
        info = fallback('找不到信息中枢与 qq-bridge/config.json');
      } else if (e && e.code === 'EACCES') {
        info = fallback('无权限读取 qq-bridge/config.json');
      } else {
        info = fallback(`读取 DSH 配置失败：${(e && e.message) || String(err)}`);
      }
    }
  }
  dshCache = info;
  return info;
}

/**
 * SPEC §3.1 要求的简化版：只要端口号。
 */
export function resolveDshPort(): number {
  return resolveDshPortInfo().port;
}

/* ------------------------------------------------------------------ */
/* 本机本地时间格式化（SPEC §2.2 / §3.3）                                */
/* ------------------------------------------------------------------ */

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * 本机本地时区 ISO 风格时间，如 2026-11-14T18:20:00+08:00
 * 自己算 offset，不许用 toISOString()（那是 UTC）。
 */
export function formatLocalTime(d: Date = new Date()): string {
  const offsetMin = -d.getTimezoneOffset(); // UTC+8 => -(-480) = 480
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const offH = pad2(Math.floor(abs / 60));
  const offM = pad2(abs % 60);
  const base =
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  return `${base}${sign}${offH}:${offM}`;
}

/**
 * 本机时区名，例如 Asia/Shanghai
 */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
  } catch {
    return 'Local';
  }
}

/**
 * 运行时长的人话形式，例如 "12秒" / "3分12秒"
 */
export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}秒`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  if (m < 60) return rest ? `${m}分${rest}秒` : `${m}分`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (h < 24) return mm ? `${h}时${mm}分` : `${h}时`;
  const d = Math.floor(h / 24);
  return `${d}天${h % 24}时`;
}
