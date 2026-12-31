/**
 * 插件发现层（SPEC §13.1 / §13.2 / §13.4 安全边界）
 *
 * 职责边界（P1 只读）：
 *  - 扫描 plugins/*\/manifest.json，做静态校验、依赖与路由冲突判定；
 *  - 合并 runtime/plugins.json 的启用态；
 *  - 不 import 插件代码、不调 register()、不改盘、不联网。
 *
 * 隔离口径：每个插件独立 try/catch，坏 manifest 只进该条 error 字段，
 * 绝不抛到顶层、绝不拖垮进程。
 */
import { readdirSync, lstatSync, readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatLocalTime, HOST_PLATFORM } from '../config.ts';
import type { HostPlatform } from '../config.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** <repo>/plugins —— 插件唯一允许来源目录（§13.4） */
export const PLUGINS_DIR = join(REPO_ROOT, 'plugins');
const RUNTIME_FILE = join(REPO_ROOT, 'runtime', 'plugins.json');

export const PLUGIN_ID_RE = /^[a-z0-9-]{1,32}$/;
const ID_RE = PLUGIN_ID_RE;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

/* ------------------------------------------------------------------ */
/* 共享规则真源（优先 tools/verify/plugin-rules.json，回退内置副本）     */
/* server/plugins/plugin-rules.json 随发行包更新，确保旧更新器跳过      */
/* tools/ 时控制台仍能正常加载；若用户放置了自定义/损坏覆盖件则严格报错。*/
/* ------------------------------------------------------------------ */

const LEGACY_RULES_PATH = join(REPO_ROOT, 'tools', 'verify', 'plugin-rules.json');
const BUILTIN_RULES_PATH = join(REPO_ROOT, 'server', 'plugins', 'plugin-rules.json');
const RULES_PATH = existsSync(LEGACY_RULES_PATH) ? LEGACY_RULES_PATH : BUILTIN_RULES_PATH;

type EnableWhenParam = { prefix: string; idRe: string; suffix: string };
type RulesShape = {
  coreActionPaths: string[];
  coreSegments: string[];
  enums: {
    stage: string[];
    kind: string[];
    style: string[];
    method: string[];
    multi: string[];
    updatePolicy?: string[];
    composition?: string[];
    enableWhen: { exact: string[]; param: EnableWhenParam[] };
  };
};

/** 读共享规则表；缺失 / 解析失败 / 缺键一律抛错，不允许静默用空集合启动（空集合会把核心端点动作误判 foreign）。 */
function loadRules(): RulesShape {
  let raw: string;
  try {
    raw = readFileSync(RULES_PATH, 'utf8');
  } catch (err) {
    throw new Error(
      `plugin-rules.json 加载失败（${RULES_PATH}）：${err instanceof Error ? err.message : String(err)}；规则表缺失，禁止以空集合静默启动。`,
    );
  }
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `plugin-rules.json 解析失败（${RULES_PATH}）：${err instanceof Error ? err.message : String(err)}；规则表损坏，禁止以空集合静默启动。`,
    );
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`plugin-rules.json 结构非法（${RULES_PATH}）：根节点须为对象。`);
  }
  const r = parsed as Partial<RulesShape>;
  const en = r.enums;
  if (!en || typeof en !== 'object') {
    throw new Error(`plugin-rules.json 缺 enums 段（${RULES_PATH}）。`);
  }
  const arr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
  for (const k of ['stage', 'kind', 'style', 'method', 'multi'] as const) {
    if (!arr(en[k])) throw new Error(`plugin-rules.json enums.${k} 须为字符串数组（${RULES_PATH}）。`);
  }
  if (!arr(r.coreActionPaths)) throw new Error(`plugin-rules.json coreActionPaths 须为字符串数组（${RULES_PATH}）。`);
  if (!arr(r.coreSegments)) throw new Error(`plugin-rules.json coreSegments 须为字符串数组（${RULES_PATH}）。`);
  const ew = en.enableWhen;
  if (!ew || !arr(ew.exact) || !Array.isArray(ew.param)) {
    throw new Error(`plugin-rules.json enums.enableWhen 结构非法（${RULES_PATH}）。`);
  }
  return r as RulesShape;
}

const RULES = loadRules();

function escapeReLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildEnableWhenRe(spec: { exact: string[]; param: EnableWhenParam[] }): RegExp {
  const parts = spec.exact.map(escapeReLiteral);
  for (const p of spec.param) {
    parts.push(`${escapeReLiteral(p.prefix)}(${p.idRe})${escapeReLiteral(p.suffix)}`);
  }
  return new RegExp(`^(${parts.join('|')})$`);
}

/** SPEC §13.1：builtin（随仓库发）| local（用户自己加的目录） */
const KINDS: readonly string[] = RULES.enums.kind;
const STAGES: readonly string[] = RULES.enums.stage;

/* ------------------------------------------------------------------ */
/* actions[] 声明 schema（契约 v1.4；审计 §4.1 枚举/字面量纪律）          */
/* ------------------------------------------------------------------ */

/** 动作 id / family 形状：与插件 id 同形，插件内唯一；family 只允许 ASCII 小写字母/数字/连字符。 */
export const ACTION_ID_RE = /^[a-z0-9-]{1,32}$/;
/** 按钮风格枚举（必填，无缺省回退；非法值直接拒载插件）。 */
export const ACTION_STYLES: readonly string[] = RULES.enums.style;
/** 本版只放 POST 写动作；GET 是读数表，不需要 token，不进 actions。 */
export const ACTION_METHODS: readonly string[] = RULES.enums.method;
/** multi 枚举：single=单目标；multi=可对多个选中目标批量执行（宿主逐条串行请求，不许合成一次）。 */
export const ACTION_MULTIS: readonly string[] = RULES.enums.multi;
/**
 * enableWhen 谓词：基础枚举 always|selected；受控扩展 service:<id>:up、feature:<featureId>:on。
 * 正则由共享规则表的 exact + param 构造，只认枚举，拒绝表达式。
 */
export const ACTION_ENABLE_WHEN_RE = buildEnableWhenRe(RULES.enums.enableWhen);
/** 核心保留前缀段（与 runtime.ts RESERVED_PREFIXES 对齐）：不算别的插件命名空间。 */
const ACTION_CORE_SEGMENTS = new Set(RULES.coreSegments);

/**
 * 核心端点白名单（完整路径，`METHOD path`）。
 *
 * 这些写路由的 handler 归**核心模块**实现，插件 manifest 只声明**入口按钮**（入口声明与路由所有权分开）：
 * 命中本集合的动作，路径归属校验不再要求出现在本插件 `routes[]` 里；白名单之外仍按
 * `action_path_foreign` / `action_path_not_declared` 拒载，不向任意路径放行。
 *
 * 路径清单以共享规则表 plugin-rules.json 为唯一真源（与离线校验器同一份），此处不另抄副本。
 */
export const CORE_ACTION_PATHS = new Set(RULES.coreActionPaths);

export type ActionDef = {
  id: string;
  family: string;
  label: string;
  style: string;
  method: string;
  path: string;
  enableWhen: string;
  multi: string;
  readOnly?: boolean;
  body?: Record<string, unknown>;
  confirm?: string;
  confirm2?: boolean;
  busyLabel?: string;
  resultKeys?: string[];
};

export type PluginStatus = 'ok' | 'broken' | 'blocked' | 'conflict' | 'disabled';

/** 插件可声明运行的宿主平台（双端通用插件元数据，契约扩展但向后兼容）。 */
export type PluginPlatform = 'pc' | 'android';
export const PLUGIN_PLATFORMS: readonly PluginPlatform[] = ['pc', 'android'];
/** 缺省 = 全端通用（既有 19 个老插件 100% 向后兼容）。 */
export const PLUGIN_DEFAULT_PLATFORMS: readonly PluginPlatform[] = ['pc', 'android'];

/**
 * 规范化 manifest.platforms（可选字段）：
 *  - 缺省 / null → `['pc','android']`；
 *  - 非数组 / 空数组 / 全部非法 → 记 warning 后回全端通用，**绝不因此拒载插件**；
 *  - 合法值大小写不敏感，去重保序。
 */
export function normalizePluginPlatforms(raw: unknown, warnings: string[] = []): PluginPlatform[] {
  if (raw === undefined || raw === null) return [...PLUGIN_DEFAULT_PLATFORMS];
  if (!Array.isArray(raw)) {
    warnings.push('platforms 必须是数组，已按全端通用处理');
    return [...PLUGIN_DEFAULT_PLATFORMS];
  }
  const out: PluginPlatform[] = [];
  for (const item of raw) {
    const v = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (v === 'pc' || v === 'android') {
      if (!out.includes(v)) out.push(v);
    } else {
      warnings.push(`platforms 含非法平台值（仅允许 pc|android）：${String(item)}`);
    }
  }
  if (out.length === 0) {
    warnings.push('platforms 未给出合法平台，已按全端通用处理');
    return [...PLUGIN_DEFAULT_PLATFORMS];
  }
  return out;
}

/** 当前宿主是否在该插件的 `platforms` 内（缺省全端通用 ⇒ true）。 */
export function computeCompatibleOnHost(
  platforms: readonly PluginPlatform[],
  host: HostPlatform = HOST_PLATFORM,
): boolean {
  return platforms.includes(host as PluginPlatform);
}

/** 规范化 manifest.capabilities（可选字段）：仅保留非空字符串，去重；非法形态降级空清单 + warning。 */
export function normalizePluginCapabilities(raw: unknown, warnings: string[] = []): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    warnings.push('capabilities 必须是字符串数组，已按空清单处理');
    return [];
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      warnings.push('capabilities 含非字符串 / 空串条目，已忽略');
      continue;
    }
    const v = item.trim();
    if (v.length > 64) {
      warnings.push(`capabilities 条目超过 64 字，已忽略：${v.slice(0, 24)}…`);
      continue;
    }
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/** 第三方上游开源项目归属元数据（可选，向后兼容 contract: "v1"）。 */
export type PluginUpdatePolicy = 'manual' | 'verified_zip' | 'external_managed';
export const PLUGIN_UPDATE_POLICIES: readonly PluginUpdatePolicy[] = (
  Array.isArray(RULES.enums.updatePolicy) && RULES.enums.updatePolicy.length > 0
    ? RULES.enums.updatePolicy.filter(
        (v): v is PluginUpdatePolicy => v === 'manual' || v === 'verified_zip' || v === 'external_managed',
      )
    : ['manual', 'verified_zip', 'external_managed']
);

export interface PluginUpstream {
  name: string;
  repo?: string;
  license?: string;
  version?: string;
  commit?: string;
  author?: string;
  notice?: string;
}

export interface PluginReference {
  name: string;
  repo?: string;
  category?: string;
  license?: string;
  note?: string;
}

function boundUpstreamText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim();
  if (!v) return undefined;
  return v.length > maxLen ? v.slice(0, maxLen) : v;
}

/**
 * 校验并规范化 manifest.upstream（可选字段）：
 *  - 缺省 / null → null（完全向后兼容既有插件）；
 *  - repo 只允许无凭据的合法 https:// URL（拒绝 http:/javascript:/data: 等）；
 *  - 非法形态仅记 warning 并安全降级，绝不因此拒载插件。
 */
export function normalizePluginUpstream(raw: unknown, warnings: string[] = []): PluginUpstream | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    warnings.push('upstream 必须是对象，已忽略');
    return null;
  }
  const name = boundUpstreamText(raw.name, 64);
  if (!name) {
    warnings.push('upstream.name 缺失或为空，已忽略');
    return null;
  }
  const out: PluginUpstream = { name };
  if (raw.repo !== undefined && raw.repo !== null && raw.repo !== '') {
    if (typeof raw.repo !== 'string') {
      warnings.push('upstream.repo 必须是字符串，已忽略');
    } else {
      const candidate = raw.repo.trim();
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || !parsed.hostname) {
          warnings.push(`upstream.repo 仅允许无凭据的 https:// 地址：${candidate.slice(0, 64)}`);
        } else {
          out.repo = parsed.toString();
        }
      } catch {
        warnings.push(`upstream.repo URL 非法，已忽略：${candidate.slice(0, 64)}`);
      }
    }
  }
  const license = boundUpstreamText(raw.license, 64);
  const version = boundUpstreamText(raw.version, 32);
  const commit = boundUpstreamText(raw.commit, 64);
  const author = boundUpstreamText(raw.author, 64);
  const notice = boundUpstreamText(raw.notice, 240);
  if (license) out.license = license;
  if (version) out.version = version;
  if (commit) out.commit = commit;
  if (author) out.author = author;
  if (notice) out.notice = notice;
  return out;
}

/**
 * 校验并规范化 manifest.references（可选参考生态/上游仓库列表，统一展示于通用插件控制栏）：
 *  - 缺省 / null → []；
 *  - 每项 repo 仅允许无凭据合法 https:// URL；最多保留 32 项。
 */
export function normalizePluginReferences(raw: unknown, warnings: string[] = []): PluginReference[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    warnings.push('references 必须是数组，已忽略');
    return [];
  }
  const out: PluginReference[] = [];
  for (let i = 0; i < raw.length && out.length < 32; i += 1) {
    const it = raw[i];
    if (!isPlainObject(it)) {
      warnings.push(`references[${i}] 必须是对象，已跳过`);
      continue;
    }
    const name = boundUpstreamText(it.name, 80);
    if (!name) {
      warnings.push(`references[${i}].name 缺失，已跳过`);
      continue;
    }
    const entry: PluginReference = { name };
    if (it.repo !== undefined && it.repo !== null && it.repo !== '') {
      if (typeof it.repo === 'string') {
        const candidate = it.repo.trim();
        try {
          const parsed = new URL(candidate);
          if (parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && parsed.hostname) {
            entry.repo = parsed.toString();
          } else {
            warnings.push(`references[${i}].repo 仅允许无凭据 https:// 地址，已忽略`);
          }
        } catch {
          warnings.push(`references[${i}].repo URL 非法，已忽略`);
        }
      }
    }
    const category = boundUpstreamText(it.category, 32);
    const license = boundUpstreamText(it.license, 40);
    const note = boundUpstreamText(it.note, 200);
    if (category) entry.category = category;
    if (license) entry.license = license;
    if (note) entry.note = note;
    out.push(entry);
  }
  return out;
}

/**
 * 规范化 manifest.updatePolicy（可选字段）：
 *  - 缺省 / null → 'manual'（禁止静默自动更新）；
 *  - 仅认 manual | verified_zip | external_managed（大小写不敏感）。
 */
export function normalizePluginUpdatePolicy(raw: unknown, warnings: string[] = []): PluginUpdatePolicy {
  if (raw === undefined || raw === null || raw === '') return 'manual';
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if ((PLUGIN_UPDATE_POLICIES as readonly string[]).includes(v)) {
    return v as PluginUpdatePolicy;
  }
  warnings.push(`updatePolicy 非法（仅允许 ${PLUGIN_UPDATE_POLICIES.join('|')}）：${String(raw)}，已回退 manual`);
  return 'manual';
}

export type PluginNavCategory = 'daily' | 'foundation' | 'adapters' | 'system';
export const PLUGIN_NAV_CATEGORIES: readonly PluginNavCategory[] = ['daily', 'foundation', 'adapters', 'system'];

/** 可选 manifest.navCategory：声明插件在侧栏的默认归属分类；非法值仅记 warning 并回退 null。 */
export function normalizePluginNavCategory(raw: unknown, warnings: string[] = []): PluginNavCategory | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if ((PLUGIN_NAV_CATEGORIES as readonly string[]).includes(v)) {
    return v as PluginNavCategory;
  }
  warnings.push(`navCategory 非法（仅允许 ${PLUGIN_NAV_CATEGORIES.join('|')}）：${String(raw)}，已忽略`);
  return null;
}

export type PluginTopologyRole = 'runtime' | 'adapter' | 'brain' | 'actuator' | 'observer';
export const PLUGIN_TOPOLOGY_ROLES: readonly PluginTopologyRole[] = ['runtime', 'adapter', 'brain', 'actuator', 'observer'];

/** 可选 manifest.topologyRole：声明插件在信息中枢动态拓扑中的角色层级；非法值仅记 warning 并回退 null。 */
export function normalizePluginTopologyRole(raw: unknown, warnings: string[] = []): PluginTopologyRole | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if ((PLUGIN_TOPOLOGY_ROLES as readonly string[]).includes(v)) {
    return v as PluginTopologyRole;
  }
  warnings.push(`topologyRole 非法（仅允许 ${PLUGIN_TOPOLOGY_ROLES.join('|')}）：${String(raw)}，已忽略`);
  return null;
}

export type PluginComposition = 'native' | 'mcp-stdio' | 'mcp-http' | 'cli' | 'sidecar' | 'proxy' | 'ui-only';
const DEFAULT_PLUGIN_COMPOSITIONS: readonly PluginComposition[] = [
  'native', 'mcp-stdio', 'mcp-http', 'cli', 'sidecar', 'proxy', 'ui-only',
];
export const PLUGIN_COMPOSITIONS: readonly PluginComposition[] = (
  Array.isArray(RULES.enums.composition) && RULES.enums.composition.length > 0
    ? RULES.enums.composition.filter(
        (v): v is PluginComposition => (DEFAULT_PLUGIN_COMPOSITIONS as readonly string[]).includes(v),
      )
    : DEFAULT_PLUGIN_COMPOSITIONS
);

/**
 * 可选 manifest.composition（多值数组）：声明插件构成方式（原生/MCP/CLI/Sidecar/代理/纯界面）。
 * 非法项仅记 warning 不拒载；缺省时按路由数量自动推断（0 路由 → ui-only，否则 native）。
 */
export function normalizePluginComposition(
  raw: unknown,
  routes: readonly DeclaredRoute[] = [],
  warnings: string[] = [],
): PluginComposition[] {
  const inferred: PluginComposition[] = routes.length === 0 ? ['ui-only'] : ['native'];
  if (raw === undefined || raw === null) return inferred;
  if (!Array.isArray(raw)) {
    warnings.push('composition 必须是数组，已按路由数自动推断');
    return inferred;
  }
  const out: PluginComposition[] = [];
  const seen = new Set<PluginComposition>();
  for (const item of raw) {
    const v = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if ((PLUGIN_COMPOSITIONS as readonly string[]).includes(v)) {
      const comp = v as PluginComposition;
      if (!seen.has(comp)) {
        seen.add(comp);
        out.push(comp);
      }
    } else {
      warnings.push(`composition 非法项（仅允许 ${PLUGIN_COMPOSITIONS.join('|')}）：${String(item)}，已忽略`);
    }
  }
  return out.length > 0 ? out : inferred;
}

export interface PluginChromeHints {
  hide?: boolean;
  nativeServiceBar?: boolean;
}

/** 可选 manifest.chrome：插件声明是否隐藏通用顶栏控制条或自带原生服务控制条。 */
export function normalizePluginChrome(raw: unknown, warnings: string[] = []): PluginChromeHints | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    warnings.push('chrome 必须是对象，已忽略');
    return null;
  }
  const out: PluginChromeHints = {};
  if (raw.hide !== undefined) {
    if (typeof raw.hide === 'boolean') out.hide = raw.hide;
    else warnings.push('chrome.hide 必须是布尔值，已忽略');
  }
  if (raw.nativeServiceBar !== undefined) {
    if (typeof raw.nativeServiceBar === 'boolean') out.nativeServiceBar = raw.nativeServiceBar;
    else warnings.push('chrome.nativeServiceBar 必须是布尔值，已忽略');
  }
  return Object.keys(out).length > 0 ? out : null;
}


export type DeclaredRoute = {
  method: string;
  path: string;
  readOnly: boolean;
};

export type PluginRecord = {
  id: string;
  name: string;
  version: string;
  kind: string;
  stage: string;
  order: number;
  icon: string;
  enabled: boolean;
  status: PluginStatus;
  featureIds: string[];
  routes: DeclaredRoute[];
  deps: string[];
  description: string;
  updatedAt: string | null;
  error: string | null;
  /** 插件目录绝对路径（runtime import 与受控通道使用） */
  dir: string;
  /** manifest.protected：true = 受保护，不可停用（v1.1）；缺省 false */
  protected: boolean;
  /** manifest.permissions 原始串清单（默认拒绝；runtime 注册期校验依据） */
  permissions: string[];
  /** manifest.platforms（可选）：缺省 ['pc','android'] 全端通用；不阻塞老插件。 */
  platforms: PluginPlatform[];
  /** manifest.capabilities（可选）：缺省 []；纯元数据，不参与权限判定。 */
  capabilities: string[];
  /** 计算字段：`platforms` 是否包含当前 `HOST_PLATFORM`（前端据此柔和置灰 PC 专用插件）。 */
  compatibleOnHost: boolean;
  /** manifest.upstream（可选）：第三方上游开源项目归属（仅展示与审计，不自动拉代码）。 */
  upstream: PluginUpstream | null;
  /** manifest.references（可选）：关联上游生态与参考仓库清单（统一收敛到通用插件控制栏弹层）。 */
  references: PluginReference[];
  /** manifest.updatePolicy（可选）：缺省 manual；绝不隐式执行 git pull / pip install -U。 */
  updatePolicy: PluginUpdatePolicy;
  /** manifest.composition（可选）：插件构成方式标签（多值）；缺省按路由数推断。 */
  composition: PluginComposition[];
  /** manifest.navCategory（可选）：侧栏默认分组。 */
  navCategory?: PluginNavCategory | null;
  /** manifest.topologyRole（可选）：信息中枢动态拓扑角色。 */
  topologyRole?: PluginTopologyRole | null;
  /** manifest.chrome（可选）：通用顶栏控制条显隐提示。 */
  chrome?: PluginChromeHints | null;
  /** manifest.actions[] 校验后的规范化动作清单（契约 v1.4）；动作声明非法 ⇒ 致命 problem，插件拒载 broken */
  actions: ActionDef[];
  /** 兼容线协议保留；动作校验已走 problems 致命通道，本字段现阶段恒为空 */
  warnings: string[];
  /** manifest 原文（解析后的对象），仅详情接口使用；列表响应序列化前剥离 */
  manifest: unknown;
  /** 内部体检问题清单：校验阶段 + 依赖/冲突阶段累计，命中即 broken */
  problems: string[];
};

export type PluginSummary = { total: number; enabled: number; broken: number };

export type PluginLoadResult = {
  ok: boolean;
  time: string;
  items: PluginRecord[];
  summary: PluginSummary;
  runtimeError: string | null;
};

type RuntimeEntry = { enabled: boolean; updatedAt: string | null };

/* ------------------------------------------------------------------ */
/* runtime 状态活 provider（§2.5：runtime 实际 broken/conflict 覆盖静态判定） */
/* ------------------------------------------------------------------ */

export type RuntimeStatusEntry = { status: 'broken' | 'conflict'; error: string };
export type RuntimeStatusProvider = () => Map<string, RuntimeStatusEntry>;

let runtimeStatusProvider: RuntimeStatusProvider | null = null;

/**
 * 注册「取当前运行时状态」的回调。loadPlugins() 每次调用时现算，
 * 不做启动期快照 —— 请求期新发生的 broken 也能被 /api/plugins 读到。
 * 注册期 broken/conflict 由 runtime.errors 携带，优先级高于请求期 fault。
 */
export function setRuntimeStatusProvider(fn: RuntimeStatusProvider | null): void {
  runtimeStatusProvider = fn;
}

function applyOverlay(records: PluginRecord[]): void {
  if (!runtimeStatusProvider) return;
  let current: Map<string, RuntimeStatusEntry> | null;
  try {
    current = runtimeStatusProvider();
  } catch {
    return;
  }
  if (!current) return;
  for (const r of records) {
    const hit = current.get(r.id);
    if (hit && (hit.status === 'broken' || hit.status === 'conflict')) {
      r.status = hit.status;
      r.error = hit.error;
    }
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/* ------------------------------------------------------------------ */
/* runtime/plugins.json 启用态合并（坏文件/坏键一律降级，不崩）          */
/* ------------------------------------------------------------------ */

function readRuntimeState(): { entries: Record<string, RuntimeEntry>; error: string | null } {
  let raw: string;
  try {
    raw = readFileSync(RUNTIME_FILE, 'utf8');
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e && e.code === 'ENOENT') {
      // 文件不存在 = 全部走 manifest 默认值，属正常降级，不算错误
      return { entries: {}, error: null };
    }
    return { entries: {}, error: `读取 runtime/plugins.json 失败：${e.message || String(err)}` };
  }

  let data: unknown;
  try {
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    data = JSON.parse(raw);
  } catch (err) {
    return { entries: {}, error: `runtime/plugins.json 解析失败：${(err as Error).message || String(err)}` };
  }
  if (!isPlainObject(data)) {
    return { entries: {}, error: 'runtime/plugins.json 顶层不是对象，已按默认启用态处理' };
  }

  // 实际落盘形状：{ updatedAt, plugins: { "<id>": { enabled, updatedAt? } } }（§13.1 示例为顶层直挂，
  // 以 P1 实际落盘为准：只认 data.plugins 段，顶层其它键不解释为插件态）。
  const pluginsObj = data.plugins;
  if (!isPlainObject(pluginsObj)) {
    return { entries: {}, error: 'runtime/plugins.json 缺少 plugins 段，已按默认启用态处理' };
  }

  const entries: Record<string, RuntimeEntry> = {};
  const badKeys: string[] = [];
  for (const [key, value] of Object.entries(pluginsObj)) {
    if (!isPlainObject(value)) {
      badKeys.push(key);
      continue;
    }
    if (typeof value.enabled !== 'boolean') {
      badKeys.push(key);
      continue;
    }
    const updatedAt =
      typeof value.updatedAt === 'string' && value.updatedAt.trim() !== '' ? value.updatedAt : null;
    entries[key] = { enabled: value.enabled, updatedAt };
  }
  const error = badKeys.length
    ? `runtime/plugins.json 有 ${badKeys.length} 个坏键已按默认值忽略：${badKeys.join(', ')}`
    : null;
  return { entries, error };
}

/* ------------------------------------------------------------------ */
/* 单插件扫描与静态校验                                                  */
/* ------------------------------------------------------------------ */

function placeholderRecord(dirName: string, error: string, problems: string[]): PluginRecord {
  return {
    id: dirName,
    name: '',
    version: '',
    kind: '',
    stage: '',
    order: 0,
    icon: '',
    enabled: false,
    status: 'broken',
    featureIds: [],
    routes: [],
    deps: [],
    description: '',
    updatedAt: null,
    error,
    dir: '',
    protected: false,
    permissions: [],
    platforms: [...PLUGIN_DEFAULT_PLATFORMS],
    capabilities: [],
    compatibleOnHost: computeCompatibleOnHost(PLUGIN_DEFAULT_PLATFORMS),
    upstream: null,
    references: [],
    updatePolicy: 'manual',
    composition: ['native'],
    navCategory: null,
    topologyRole: null,
    chrome: null,
    actions: [],
    warnings: [],
    manifest: null,
    problems,
  };
}

/** 校验 routes 声明数组，返回规范化后的路由；非法项记 problem。 */
function validateRoutes(raw: unknown, problems: string[]): DeclaredRoute[] {
  if (!Array.isArray(raw)) {
    problems.push('routes 不是数组');
    return [];
  }
  const routes: DeclaredRoute[] = [];
  raw.forEach((item, i) => {
    if (!isPlainObject(item)) {
      problems.push(`routes[${i}] 不是对象`);
      return;
    }
    const method = typeof item.method === 'string' ? item.method.trim() : '';
    const path = typeof item.path === 'string' ? item.path : '';
    if (!method) {
      problems.push(`routes[${i}].method 缺失或非字符串`);
      return;
    }
    if (!path.startsWith('/')) {
      problems.push(`routes[${i}].path 必须以 / 开头：${path}`);
      return;
    }
    // 路径字段不许带 .. 逃逸，也不许夹带反斜杠分隔
    if (path.includes('..') || path.includes('\\')) {
      problems.push(`routes[${i}].path 含非法分段：${path}`);
      return;
    }
    routes.push({
      method: method.toUpperCase(),
      path,
      readOnly: typeof item.readOnly === 'boolean' ? item.readOnly : false,
    });
  });
  return routes;
}

/** 判定值是否为可落 manifest 的字面量（string/number/boolean/null/纯对象/数组；禁函数/表达式/模板）。 */
function isActionLiteral(v: unknown): boolean {
  if (v === null) return true;
  const t = typeof v;
  if (t === 'string' || t === 'number' || t === 'boolean') return true;
  if (Array.isArray(v)) return v.every(isActionLiteral);
  if (isPlainObject(v)) return Object.values(v).every(isActionLiteral);
  return false;
}

/** 取 /api/<seg>/... 的首段；非 /api 前缀返回 null。 */
function pathFirstSegment(path: string): string | null {
  if (!path.startsWith('/api/')) return null;
  const rest = path.slice('/api/'.length);
  const seg = rest.split('/')[0];
  return seg === '' ? null : seg;
}

/**
 * 校验 actions[] 声明数组（契约 v1.4 / S2-a 定稿口径）。
 *  - **fail loud**：任一字段非法 ⇒ 直接向 `problems` 追加致命问题，该插件拒载（broken），
 *    不再丢单条动作留插件；也不进 warnings 桶。
 *  - path 未在本插件 routes 声明、或命中的是只读路由 ⇒ problem `action_path_not_declared`；
 *  - path 落在别的插件命名空间（首段是别的插件 id，且非核心保留段）⇒ problem `action_path_foreign`；
 *  - family 空或非 ASCII（不符 ASCII 小写字母/数字/连字符）⇒ 致命 problem；
 *  - style / enableWhen / multi 非法枚举值 ⇒ 致命 problem；
 *  - 字段只允许枚举值或字面量：禁表达式、禁函数、禁自由文本当 code。
 *
 * @param raw      manifest.actions 原始值
 * @param routes   本插件已校验声明的路由清单
 * @param problems 致命问题清单（就地追加；非空即 broken）
 * @param pluginId 当前插件 id（用于命名空间归属判定）
 */
export function validateActions(
  raw: unknown,
  routes: DeclaredRoute[],
  problems: string[],
  pluginId: string,
): ActionDef[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    problems.push('actions 不是数组');
    return [];
  }

  const out: ActionDef[] = [];
  const seenIds = new Set<string>();

  raw.forEach((item, i) => {
    const where = `actions[${i}]`;
    if (!isPlainObject(item)) {
      problems.push(`${where} 不是对象`);
      return;
    }

    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const family = typeof item.family === 'string' ? item.family.trim() : '';
    const label = typeof item.label === 'string' ? item.label : '';
    const method = typeof item.method === 'string' ? item.method.trim().toUpperCase() : '';
    const path = typeof item.path === 'string' ? item.path : '';

    if (!ACTION_ID_RE.test(id)) {
      problems.push(`${where}.id 不符合 ^[a-z0-9-]{1,32}$：${id}`);
      return;
    }
    if (seenIds.has(id)) {
      problems.push(`${where}.id 插件内重复：${id}`);
      return;
    }
    if (!ACTION_ID_RE.test(family)) {
      problems.push(`${where}.family 不符合 ^[a-z0-9-]{1,32}$：${family}`);
      return;
    }
    if (label.trim() === '' || label.length > 12) {
      problems.push(`${where}.label 必须为 ≤12 字纯文本`);
      return;
    }
    if (!(ACTION_METHODS as readonly string[]).includes(method)) {
      problems.push(`${where}.method 非法：${method}（本版仅允许 ${ACTION_METHODS.join('|')}）`);
      return;
    }
    if (path === '' || !path.startsWith('/')) {
      problems.push(`${where}.path 必须以 / 开头：${path}`);
      return;
    }
    if (path.includes('..') || path.includes('\\') || path.startsWith('//')) {
      problems.push(`${where}.path 含非法分段：${path}`);
      return;
    }

    // 路径归属：命中本插件已声明的写路由，或属于核心端点白名单（端点由核心模块实现，插件仅声明入口）；
    // 二者都不中 → 判未声明 / 跨插件命名空间。白名单之外仍 fail loud，不向任意路径放行。
    const routeHit = routes.find((r) => r.method === method && r.path === path);
    const ownedRoute = routeHit !== undefined && routeHit.readOnly !== true;
    const coreHit = CORE_ACTION_PATHS.has(`${method} ${path}`);
    if (!ownedRoute && !coreHit) {
      const seg = pathFirstSegment(path);
      if (seg !== null && seg !== pluginId && !ACTION_CORE_SEGMENTS.has(seg)) {
        problems.push(`action_path_foreign: ${where}.path 落在插件 ${seg} 命名空间：${path}`);
      } else {
        problems.push(`action_path_not_declared: ${where}.path 未在本插件 routes 声明为 ${method} 写路由：${path}`);
      }
      return;
    }

    // style 必填四档枚举，不做缺省回退；非法即拒载。
    const style = typeof item.style === 'string' ? item.style.trim() : '';
    if (!(ACTION_STYLES as readonly string[]).includes(style)) {
      problems.push(`${where}.style 非法：${String(item.style)}（仅允许 ${ACTION_STYLES.join('|')}）`);
      return;
    }

    // multi 必填枚举 single|multi。
    const multi = typeof item.multi === 'string' ? item.multi.trim() : '';
    if (!(ACTION_MULTIS as readonly string[]).includes(multi)) {
      problems.push(`${where}.multi 非法：${String(item.multi)}（仅允许 ${ACTION_MULTIS.join('|')}）`);
      return;
    }

    // readOnly 可选：动作按定义是写；只允许省略或 false，声明 true → 拒载。
    let readOnly: boolean | undefined;
    if (item.readOnly !== undefined) {
      if (item.readOnly !== false) {
        problems.push(`${where}.readOnly 只允许省略或 false（动作是写，声明 true 违例）`);
        return;
      }
      readOnly = false;
    }

    // body 只认字面量对象；禁模板/函数/路径拼接。
    let body: Record<string, unknown> | undefined;
    if (item.body !== undefined) {
      if (!isPlainObject(item.body) || !isActionLiteral(item.body)) {
        problems.push(`${where}.body 必须为纯字面量对象（禁表达式/函数/模板）`);
        return;
      }
      body = item.body as Record<string, unknown>;
    }

    // confirm / confirm2：纯文本两段确认；confirm2 仅认布尔 true。
    let confirm: string | undefined;
    if (item.confirm !== undefined) {
      if (typeof item.confirm !== 'string' || item.confirm.trim() === '') {
        problems.push(`${where}.confirm 必须为非空纯文本`);
        return;
      }
      confirm = item.confirm;
    }
    let confirm2: boolean | undefined;
    if (item.confirm2 !== undefined) {
      if (item.confirm2 !== true) {
        problems.push(`${where}.confirm2 仅允许 true（两段确认）`);
        return;
      }
      confirm2 = true;
    }

    let busyLabel: string | undefined;
    if (item.busyLabel !== undefined) {
      if (typeof item.busyLabel !== 'string' || item.busyLabel.length > 10) {
        problems.push(`${where}.busyLabel 必须为 ≤10 字纯文本`);
        return;
      }
      busyLabel = item.busyLabel;
    }

    const enableWhen = typeof item.enableWhen === 'string' ? item.enableWhen.trim() : '';
    if (!ACTION_ENABLE_WHEN_RE.test(enableWhen)) {
      problems.push(`${where}.enableWhen 非法：${enableWhen}（仅认 always|selected|service:<id>:up|feature:<featureId>:on）`);
      return;
    }

    let resultKeys: string[] | undefined;
    if (item.resultKeys !== undefined) {
      if (!Array.isArray(item.resultKeys) || !item.resultKeys.every((k) => typeof k === 'string' && k.trim() !== '')) {
        problems.push(`${where}.resultKeys 必须为非空字符串数组`);
        return;
      }
      resultKeys = item.resultKeys.map((k) => (k as string).trim());
    }

    seenIds.add(id);
    out.push({
      id,
      family,
      label,
      style,
      method,
      path,
      enableWhen,
      multi,
      ...(readOnly !== undefined ? { readOnly } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(confirm !== undefined ? { confirm } : {}),
      ...(confirm2 !== undefined ? { confirm2 } : {}),
      ...(busyLabel !== undefined ? { busyLabel } : {}),
      ...(resultKeys !== undefined ? { resultKeys } : {}),
    });
  });

  return out;
}

function validateStringList(raw: unknown, field: string, problems: string[]): string[] {
  if (!Array.isArray(raw)) {
    problems.push(`${field} 不是数组`);
    return [];
  }
  const out: string[] = [];
  raw.forEach((item, i) => {
    if (typeof item === 'string' && item.trim() !== '') out.push(item);
    else problems.push(`${field}[${i}] 不是非空字符串`);
  });
  return out;
}

function scanOne(
  dirName: string,
  runtime: Record<string, RuntimeEntry>,
): PluginRecord | null {
  const problems: string[] = [];
  const warnings: string[] = [];
  const pluginDir = resolve(PLUGINS_DIR, dirName);

  // 安全 1：lstatSync 判符号链接 —— 直接标 broken，不跟随链接
  let dirStat;
  try {
    dirStat = lstatSync(pluginDir);
  } catch (err) {
    return placeholderRecord(dirName, `无法读取插件目录：${(err as Error).message || String(err)}`, [
      `目录读取失败：${(err as Error).message || String(err)}`,
    ]);
  }
  if (dirStat.isSymbolicLink()) {
    return placeholderRecord(dirName, '插件目录是符号链接，已拒绝（§13.4）', ['符号链接目录已拒绝']);
  }
  // 普通文件（非目录、非链接）不是插件条目，静默跳过
  if (!dirStat.isDirectory()) {
    return null;
  }

  // 安全 2：解析后必须落在 plugins/ 之下，拒绝 .. 逃逸
  const inside = pluginDir === PLUGINS_DIR || pluginDir.startsWith(PLUGINS_DIR + sep);
  if (!inside) {
    return placeholderRecord(dirName, '插件目录逃逸出 plugins/ 边界，已拒绝', ['目录路径越界']);
  }

  const manifestPath = join(pluginDir, 'manifest.json');

  // 安全 3：manifest.json 本身也不许是符号链接
  let manifestStat;
  try {
    manifestStat = lstatSync(manifestPath);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    const msg = e && e.code === 'ENOENT' ? 'manifest.json 不存在' : `manifest.json 读取失败：${e.message || String(err)}`;
    return placeholderRecord(dirName, msg, [msg]);
  }
  if (manifestStat.isSymbolicLink()) {
    return placeholderRecord(dirName, 'manifest.json 是符号链接，已拒绝（§13.4）', ['符号链接 manifest 已拒绝']);
  }

  let rawText: string;
  try {
    rawText = readFileSync(manifestPath, 'utf8');
  } catch (err) {
    const msg = `manifest.json 读取失败：${(err as Error).message || String(err)}`;
    return placeholderRecord(dirName, msg, [msg]);
  }

  let raw: unknown;
  try {
    if (rawText.charCodeAt(0) === 0xfeff) rawText = rawText.slice(1);
    raw = JSON.parse(rawText);
  } catch (err) {
    const msg = `manifest JSON 解析失败：${(err as Error).message || String(err)}`;
    return placeholderRecord(dirName, msg, [msg]);
  }
  if (!isPlainObject(raw)) {
    const msg = 'manifest 顶层不是对象';
    return placeholderRecord(dirName, msg, [msg]);
  }

  // ---- 字段校验 ----
  const m = raw;
  const id = typeof m.id === 'string' ? m.id : '';
  if (id === '') problems.push('缺少必填字段 id');
  else if (!ID_RE.test(id)) problems.push(`id 不符合 ^[a-z0-9-]{1,32}$：${id}`);

  const name = typeof m.name === 'string' ? m.name : '';
  if (name === '') problems.push('缺少必填字段 name');

  const version = typeof m.version === 'string' ? m.version : '';
  if (version === '') problems.push('缺少必填字段 version');
  else if (!VERSION_RE.test(version)) problems.push(`version 不是 x.y.z：${version}`);

  const kind = typeof m.kind === 'string' ? m.kind : '';
  if (kind === '') problems.push('缺少必填字段 kind');
  else if (!(KINDS as readonly string[]).includes(kind)) problems.push(`kind 非法：${kind}（允许 ${KINDS.join('|')}）`);

  const stage = typeof m.stage === 'string' ? m.stage : '';
  if (stage === '') problems.push('缺少必填字段 stage');
  else if (!(STAGES as readonly string[]).includes(stage)) problems.push(`stage 非法：${stage}`);

  const order = typeof m.order === 'number' && Number.isFinite(m.order) ? m.order : null;
  if (order === null) problems.push('order 缺失或不是数字');

  const routes = validateRoutes(m.routes, problems);
  const deps = validateStringList(m.deps, 'deps', problems);
  const featureIds = validateStringList(m.featureIds, 'featureIds', problems);
  // 动作声明非法 = 致命 problem，直接拒载该插件（fail loud），不再落 warnings 桶。
  const actions = validateActions(m.actions, routes, problems, id);
  // permissions 缺省按空清单处理（默认拒绝）；仅当字段存在但非法时才记 problem
  const permissions: string[] = Array.isArray(m.permissions)
    ? validateStringList(m.permissions, 'permissions', problems)
    : [];

  // 双端通用元数据（可选）：缺省全端通用 / 空能力清单；非法值只记 warning，绝不拒载老插件。
  const platforms = normalizePluginPlatforms(m.platforms, warnings);
  const capabilities = normalizePluginCapabilities(m.capabilities, warnings);
  const compatibleOnHost = computeCompatibleOnHost(platforms);
  // 第三方上游归属与分层更新策略（可选）：向后兼容；repo 仅接受无凭据 https://。
  const upstream = normalizePluginUpstream(m.upstream, warnings);
  const references = normalizePluginReferences(m.references, warnings);
  const updatePolicy = normalizePluginUpdatePolicy(m.updatePolicy, warnings);
  const composition = normalizePluginComposition(m.composition, routes, warnings);
  const navCategory = normalizePluginNavCategory(m.navCategory, warnings);
  const topologyRole = normalizePluginTopologyRole(m.topologyRole, warnings);
  const chrome = normalizePluginChrome(m.chrome, warnings);

  // 权限-声明一致性（与 runtime 注册门、静态通道、离线 core 同口径）：缺声明记 problem → broken。
  const hasGetRoute = routes.some((r) => r.method === 'GET');
  if (hasGetRoute && !permissions.includes('api:register:get')) {
    problems.push('声明 GET 路由 ⇒ 权限 api:register:get 未声明');
  }
  const uiEntry = isPlainObject(m.ui) && typeof m.ui.entry === 'string' ? m.ui.entry : 'ui.js';
  if (existsSync(join(pluginDir, uiEntry)) && !permissions.includes('ui:render')) {
    problems.push('存在 ui.js ⇒ 权限 ui:render 未声明');
  }
  const shotRoute = routes.some((r) => /\/shot(\/|$)/.test(r.path));
  if (shotRoute && !permissions.includes('privacy:screen-read')) {
    problems.push('声明截图路由 ⇒ 权限 privacy:screen-read 未声明');
  }

  const icon = typeof m.icon === 'string' ? m.icon : '';
  const description = typeof m.description === 'string' ? m.description : '';

  // protected 保护位（v1.1）：仅认布尔 true；其它类型一律降级 false，不阻断加载
  const isProtected = m.protected === true;

  // 启用态：runtime 显式布尔 > manifest.defaultEnabled > false（§13.2）
  const runtimeEntry = id && runtime[id];
  const manifestDefault = typeof m.defaultEnabled === 'boolean' ? m.defaultEnabled : false;
  const enabled = runtimeEntry ? runtimeEntry.enabled : manifestDefault;
  const updatedAt = runtimeEntry ? runtimeEntry.updatedAt : null;

  const record: PluginRecord = {
    id,
    name,
    version,
    kind,
    stage,
    order: order === null ? 0 : order,
    icon,
    enabled,
    status: 'broken', // 占位，finalize 阶段按 problems/依赖/冲突重判
    featureIds,
    routes,
    deps,
    description,
    updatedAt,
    error: problems.length ? problems.join('；') : null,
    dir: pluginDir,
    protected: isProtected,
    permissions,
    platforms,
    capabilities,
    compatibleOnHost,
    upstream,
    references,
    updatePolicy,
    composition,
    navCategory,
    topologyRole,
    chrome,
    actions,
    warnings,
    manifest: raw,
    problems,
  };
  return record;
}

/* ------------------------------------------------------------------ */
/* 第二轮：依赖阻断 + 路由冲突 + 禁用态                                   */
/* ------------------------------------------------------------------ */

function finalizeStatus(records: PluginRecord[]): void {
  const byId = new Map(records.map((r) => [r.id, r]));
  const usedRoutes = new Map<string, string>();

  for (const r of records) {
    // 静态校验未过 → broken（以 problems 清单为准；占位 status 不作判据）
    if (r.problems.length > 0) {
      r.status = 'broken';
      continue;
    }

    // 依赖：未注册 / 不可用（被禁用或自身已异常）→ blocked
    const missing: string[] = [];
    for (const dep of r.deps) {
      const depRec = byId.get(dep);
      if (!depRec) {
        missing.push(`${dep}（未注册）`);
      } else if (!depRec.enabled || depRec.problems.length > 0 || depRec.status === 'blocked') {
        missing.push(`${dep}（被禁用或不可用）`);
      }
    }
    if (missing.length) {
      r.status = 'blocked';
      r.error = `依赖不满足：${missing.join('、')}`;
      r.problems.push(`依赖不满足：${missing.join('、')}`);
      continue;
    }

    // 路由冲突：同 method+path，先注册者胜，后者 conflict
    let conflict: string | null = null;
    for (const route of r.routes) {
      const key = `${route.method} ${route.path}`;
      const first = usedRoutes.get(key);
      if (first) {
        conflict = `路由与插件 ${first} 冲突：${route.method} ${route.path}`;
        break;
      }
    }
    if (conflict) {
      r.status = 'conflict';
      r.error = conflict;
      r.problems.push(conflict);
      continue;
    }
    for (const route of r.routes) usedRoutes.set(`${route.method} ${route.path}`, r.id);

    r.status = r.enabled ? 'ok' : 'disabled';
  }
}

/* ------------------------------------------------------------------ */
/* 已退役的官方旧插件（仅当 ID + 版本 + 全部文件 SHA-256 严格一致时退出导航） */
/* ------------------------------------------------------------------ */

export interface RetiredOfficialPluginSpec {
  version: string;
  files: Readonly<Record<string, string>>;
  variants?: ReadonlyArray<{ version: string; files: Readonly<Record<string, string>> }>;
}

export const RETIRED_OFFICIAL_PLUGINS: Readonly<Record<string, RetiredOfficialPluginSpec>> = {
  onboarding: {
    version: '1.1.0',
    files: {
      'index.ts': '4669ce1b5e53e8ba5d3bab0b75b589396b18da8cfd44434624f72b181f5ab43b',
      'manifest.json': 'cf5a4258411690c34582644864e71ecde6dbdc3b3bf5ce764bf396d721e7b22c',
      'ui.js': '5068b05a23613e9773c350072d6e71d00f47be14650873bad6b00065246955b6',
    },
  },
  saves: {
    version: '1.0.0',
    files: {
      'index.ts': '34bccefabfb2169fc2a7b228249de67f17a34f5ac3669c1b4c26136e8e37a457',
      'manifest.json': '48c34edceab2ef142b1f268c836249f829b9eb7482f6da7cf0eca588a398e699',
      'ui.js': '83ca003c7deec0aacc642607467d2221308e94b41554243ee962062935f61e84',
    },
  },
  'safety-supervisor': {
    version: '1.0.0',
    files: {
      'index.ts': 'd55b010c3d07a01a18717a752b6ce264a890cf9c7c9209bbc96c3b9be532d5e8',
      'manifest.json': '142463dade34fe01a3bef020ed039b4d928cd87df24c5c02ead05ba1c74349ec',
      'ui.js': 'c314ee70c93ac50cd133fb20796544d90ebf4adf6116743b663190771586b80b',
    },
    variants: [
      {
        // v0.4.0 official
        version: '1.0.0',
        files: {
          'index.ts': 'fb2d2b10961413a9815fd297d249bb8eca5b0b892c3dd8772e36c6a3506e12d2',
          'manifest.json': 'e6c0f3ffa093125179b835a95b2c9d4e5c8544e6c488cb9d2c69f28cdb294795',
          'ui.js': 'ea88e81953cdd48fffddfb861fba9c9231cac921a54f70c22372af3ca9c97e84',
        },
      },
      {
        // v0.4.1 official
        version: '1.0.0',
        files: {
          'index.ts': 'fb2d2b10961413a9815fd297d249bb8eca5b0b892c3dd8772e36c6a3506e12d2',
          'manifest.json': 'e6c0f3ffa093125179b835a95b2c9d4e5c8544e6c488cb9d2c69f28cdb294795',
          'ui.js': 'c314ee70c93ac50cd133fb20796544d90ebf4adf6116743b663190771586b80b',
        },
      },
    ],
  },
};

function matchesRetiredVariant(dirPath: string, dirName: string, variant: { version: string; files: Readonly<Record<string, string>> }): boolean {
  const entries = readdirSync(dirPath, { withFileTypes: true }).map((d) => d.name).sort();
  const expected = Object.keys(variant.files).sort();
  if (entries.length !== expected.length || entries.some((n, i) => n !== expected[i])) return false;
  for (const name of expected) {
    const full = join(dirPath, name);
    if (!lstatSync(full).isFile()) return false;
    const raw = readFileSync(full);
    const rawSha = createHash('sha256').update(raw).digest('hex');
    const lfSha = createHash('sha256').update(Buffer.from(raw.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')).digest('hex');
    if (rawSha !== variant.files[name] && lfSha !== variant.files[name]) return false;
  }
  const manifest = JSON.parse(readFileSync(join(dirPath, 'manifest.json'), 'utf8')) as { id?: unknown; version?: unknown };
  return manifest.id === dirName && manifest.version === variant.version;
}

export function isRetiredOfficialPluginDir(dirPath: string, dirName: string): boolean {
  const spec = RETIRED_OFFICIAL_PLUGINS[dirName];
  if (!spec) return false;
  try {
    const candidates = [{ version: spec.version, files: spec.files }, ...(spec.variants ?? [])];
    return candidates.some((variant) => matchesRetiredVariant(dirPath, dirName, variant));
  } catch {
    return false;
  }
}

export interface PluginDuplicateIssue {
  kind: 'name' | 'route' | 'domain';
  key: string;
  plugins: string[];
}

function normalizePluginLabel(name: string): string {
  return String(name ?? '').trim().toLowerCase().replace(/[\s·\-_()（）]/g, '');
}

function normalizeApiDomain(routePath: string): string {
  const m = /^\/api\/([a-z0-9-]+)/i.exec(String(routePath ?? '').trim());
  if (!m) return '';
  return m[1].toLowerCase().replace(/-(?:supervisor|manager|panel|center|view|ui)$/, '');
}

/**
 * 纯查重函数：检查多个插件之间是否存在重复显示名、重复 API 路由或重叠的业务域前缀。
 * 新增/审核插件时强制运行，防止再出现 safety-supervisor ↔ gate 或 saves ↔ archive 这类重复页。
 */
export function findDuplicatePluginCapabilities(records: ReadonlyArray<{
  id: string;
  name?: string;
  routes?: ReadonlyArray<{ method?: string; path?: string }>;
}>): PluginDuplicateIssue[] {
  const issues: PluginDuplicateIssue[] = [];
  const byName = new Map<string, Set<string>>();
  const byRoute = new Map<string, Set<string>>();
  const byDomain = new Map<string, Set<string>>();

  for (const rec of records) {
    if (!rec || !rec.id) continue;
    const normName = normalizePluginLabel(rec.name ?? '');
    if (normName) {
      if (!byName.has(normName)) byName.set(normName, new Set());
      byName.get(normName)!.add(rec.id);
    }
    for (const r of rec.routes ?? []) {
      const p = String(r?.path ?? '').trim();
      const method = String(r?.method ?? 'GET').toUpperCase();
      if (!p) continue;
      const routeKey = `${method} ${p}`;
      if (!byRoute.has(routeKey)) byRoute.set(routeKey, new Set());
      byRoute.get(routeKey)!.add(rec.id);

      const dom = normalizeApiDomain(p);
      // plugins / services / mirror 是多插件共用的通用基础设施前缀（例如 monitor 与 snowluma 各镜像不同端口）。
      if (dom && dom !== 'plugins' && dom !== 'services' && dom !== 'mirror') {
        if (!byDomain.has(dom)) byDomain.set(dom, new Set());
        byDomain.get(dom)!.add(rec.id);
      }
    }
  }

  for (const [key, set] of byName) {
    if (set.size > 1) issues.push({ kind: 'name', key, plugins: [...set].sort() });
  }
  for (const [key, set] of byRoute) {
    if (set.size > 1) issues.push({ kind: 'route', key, plugins: [...set].sort() });
  }
  for (const [key, set] of byDomain) {
    if (set.size > 1) issues.push({ kind: 'domain', key, plugins: [...set].sort() });
  }
  return issues;
}

/* ------------------------------------------------------------------ */
/* 对外入口                                                             */
/* ------------------------------------------------------------------ */

/**
 * 扫描并汇总全部插件。任何单插件异常都被隔离，返回值绝不抛错。
 */
export function loadPlugins(): PluginLoadResult {
  const time = formatLocalTime();
  const { entries: runtime, error: runtimeError } = readRuntimeState();

  const records: PluginRecord[] = [];
  let dirNames: string[] = [];
  try {
    // 含符号链接在内的全部条目都收下：symlink/文件的归类交给 scanOne 的 lstat 判据，
    // 不在 readdir 阶段静默跳过符号链接（§13.4 要求链接标 broken 暴露出来）。
    const dirents = readdirSync(PLUGINS_DIR, { withFileTypes: true });
    // 点开头目录一律不是插件：`.incoming`（导入临时区）/ `.quarantine`（冲突隔离区）
    // 以及任何其它隐藏目录都不得被扫成插件条目（§3.5 原子落盘与隔离流程的前置闸）。
    // 下划线开头是仓内共享模块区（`_shared`），不是插件目录，同样不扫成条目。
    dirNames = dirents
      .map((d) => d.name)
      .filter((n) => !n.startsWith('.') && !n.startsWith('_'));
  } catch (err) {
    // plugins 目录尚不存在 / 不可读 → 优雅降级为空列表，不崩
    console.error(`[plugins] 扫描 plugins 目录失败（降级为空列表）：${(err as Error).message || String(err)}`);
    dirNames = [];
  }

  for (const dirName of dirNames) {
    if (isRetiredOfficialPluginDir(join(PLUGINS_DIR, dirName), dirName)) {
      continue;
    }
    let record: PluginRecord | null;
    try {
      record = scanOne(dirName, runtime);
    } catch (err) {
      const msg = `扫描异常：${(err as Error).message || String(err)}`;
      record = placeholderRecord(dirName, msg, [msg]);
    }
    if (record) records.push(record);
  }

  finalizeStatus(records);
  applyOverlay(records);

  const summary: PluginSummary = {
    total: records.length,
    enabled: records.filter((r) => r.enabled).length,
    broken: records.filter((r) => r.status === 'broken').length,
  };

  return { ok: true, time, items: records, summary, runtimeError };
}
