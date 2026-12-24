/**
 * contract · 插件契约（v1.1，受保护只读插件）
 *
 * 三条只读路由（自身注册，不占 /api/plugins 前缀）：
 *  - GET /api/contract/spec     机器可读契约 JSON；各段从本仓真实源码正则推导，
 *                               任一段抽取为空即 {ok:false,error:'spec_derive_failed',section}，不回退硬编码副本
 *  - GET /api/contract/doc      docs/plugin-contract.md 原文（仅此一个写死路径）
 *  - GET /api/contract/example 真实插件三文件原文（id 过正则 + 目录前缀比对 + 固定文件名白名单）
 *
 * 安全边界：不 import 任何本地 server/ 模块；读源码一律 node:fs + 相对本文件的绝对 URL 定位。
 */
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';
import type { ServerResponse } from 'node:http';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const RUNTIME_TS = resolve(REPO_ROOT, 'server', 'plugins', 'runtime.ts');
const LOADER_TS = resolve(REPO_ROOT, 'server', 'plugins', 'loader.ts');
const ERRORS_TS = resolve(REPO_ROOT, 'server', 'plugins', 'errors.ts');
const ZIP_TS = resolve(REPO_ROOT, 'server', 'plugins', 'zip.ts');
const PLUGINS_ROUTE_TS = resolve(REPO_ROOT, 'server', 'routes', 'plugins.ts');
const TOKENS_ROUTE_TS = resolve(REPO_ROOT, 'server', 'routes', 'tokens.ts');
const SERVER_INDEX_TS = resolve(REPO_ROOT, 'server', 'index.ts');
const APP_JS = resolve(REPO_ROOT, 'ui', 'app.js');
const DOC_MD = resolve(REPO_ROOT, 'docs', 'plugin-contract.md');
const PLUGINS_DIR = resolve(REPO_ROOT, 'plugins');
/** 共享规则真源：优先 tools/verify/plugin-rules.json，回退内置 server/plugins/plugin-rules.json。 */
const LEGACY_RULES_JSON = resolve(REPO_ROOT, 'tools', 'verify', 'plugin-rules.json');
const BUILTIN_RULES_JSON = resolve(REPO_ROOT, 'server', 'plugins', 'plugin-rules.json');
const RULES_JSON = existsSync(LEGACY_RULES_JSON) ? LEGACY_RULES_JSON : BUILTIN_RULES_JSON;

/** 规则表形状（仅本派生段需要的字段；结构与 plugin-rules.json 对齐）。 */
type RulesShape = {
  coreActionPaths: string[];
  coreSegments: string[];
  enums: {
    stage: string[];
    kind: string[];
    style: string[];
    method: string[];
    multi: string[];
    enableWhen: { exact: string[]; param: { prefix: string; idRe: string; suffix: string }[] };
  };
};

/**
 * 读共享规则表；缺失 / 解析失败 / 结构缺键 → 返回 null（由 buildSpec 归到 rules_json 段失败）。
 * 不回退硬编码副本：枚举与白名单只能来自这份真源。
 */
function loadRules(): RulesShape | null {
  let raw: string;
  try {
    raw = readFileSync(RULES_JSON, 'utf8');
  } catch {
    return null;
  }
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const r = parsed as Partial<RulesShape>;
  const en = r.enums;
  const arr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (!en || typeof en !== 'object') return null;
  for (const k of ['stage', 'kind', 'style', 'method', 'multi'] as const) {
    if (!arr(en[k])) return null;
  }
  if (!arr(r.coreActionPaths) || !arr(r.coreSegments)) return null;
  const ew = en.enableWhen;
  if (!ew || !arr(ew.exact) || !Array.isArray(ew.param)) return null;
  return r as RulesShape;
}

function escapeReLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 由 JSON 的 exact + param 构造 enableWhen 正则源码文本（与 loader.ts#buildEnableWhenRe 同一拼装口径）。 */
function buildEnableWhenPatternSource(spec: { exact: string[]; param: { prefix: string; idRe: string; suffix: string }[] }): string {
  const parts = spec.exact.map(escapeReLiteral);
  for (const p of spec.param) {
    parts.push(`${escapeReLiteral(p.prefix)}(${p.idRe})${escapeReLiteral(p.suffix)}`);
  }
  return `^(${parts.join('|')})$`;
}

const EXAMPLE_ID_RE = /^[a-z0-9-]{1,32}$/;
const EXAMPLE_FILES = ['manifest.json', 'index.ts', 'ui.js'] as const;

/* ------------------------------------------------------------------ */
/* 源码读取与抽取辅助                                                   */
/* ------------------------------------------------------------------ */

function readSource(absPath: string): string {
  return readFileSync(absPath, 'utf8');
}

/** 取 `export type <Name> = { ... };` 花括号内文本；括号配平，找不到返回 null。 */
function extractTypeBlock(src: string, typeName: string): string | null {
  const start = src.indexOf(`export type ${typeName} = {`);
  if (start < 0) return null;
  const open = src.indexOf('{', start);
  if (open < 0) return null;
  let depth = 0;
  let close = -1;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close < 0) return null;
  return src.slice(open + 1, close);
}

/** 解析类型块逐行成员：name / 签名（类型或方法形参）/ 行尾注释 note。 */
function parseTypedMembers(block: string) {
  const out: { name: string; signature: string; note: string }[] = [];
  for (const raw of block.split('\n')) {
    let line = raw;
    let note = '';
    const cIdx = line.indexOf('//');
    if (cIdx >= 0) {
      note = line.slice(cIdx + 2).trim();
      line = line.slice(0, cIdx);
    }
    line = line.replace(/;\s*$/, '').trim();
    if (!line) continue;
    let m = line.match(/^([A-Za-z_]\w*)\s*\(([^)]*)\)\s*:\s*([^]+?)$/);
    if (m) {
      out.push({ name: m[1], signature: `${m[1]}(${m[2].trim()}): ${m[3].trim()}`, note });
      continue;
    }
    m = line.match(/^([A-Za-z_]\w*)(\?)?\s*:\s*([^]+?)$/);
    if (m) {
      out.push({ name: m[1], signature: m[3].trim(), note });
    }
  }
  return out;
}

/** 抽 `const NAME = [ 'a', 'b' ]` 数组内字符串字面量。 */
function extractStringArray(src: string, constName: string): string[] {
  const re = new RegExp(`${constName}\\s*=\\s*\\[([\\s\\S]*?)\\]`);
  const m = src.match(re);
  if (!m) return [];
  const items: string[] = [];
  const itemRe = /'([^']*)'/g;
  let im: RegExpExecArray | null;
  while ((im = itemRe.exec(m[1])) !== null) items.push(im[1]);
  return items;
}

/** 抽 `const NAME = 8 * 1024 * 1024` 纯数字乘法表达式并求积；非法/非正数返回 null。 */
function extractNumberExpr(src: string, constName: string): number | null {
  const re = new RegExp(`${constName}\\s*=\\s*([0-9\\s*()+-]+)`);
  const m = src.match(re);
  if (!m) return null;
  const expr = m[1].trim();
  if (!/^[\d\s*]+$/.test(expr)) return null;
  const nums = expr.split('*').map((s) => Number(s.trim()));
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) return null;
  return nums.reduce((a, b) => a * b, 1);
}

/** 抽 `const NAME = /.../` 正则源码文本（去掉首尾斜杠与标志）。 */
function extractRegexSource(src: string, constName: string): string | null {
  const re = new RegExp(`${constName}\\s*=\\s*(/[^/]+/[a-z]*)`);
  const m = src.match(re);
  if (!m) return null;
  const lit = m[1];
  const lastSlash = lit.lastIndexOf('/');
  return lit.slice(1, lastSlash);
}

/** 按花括号深度抽返回对象的顶层键（嵌套对象/方法体内的键不计入）。 */
function extractTopLevelKeys(block: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (const rawLine of block.split('\n')) {
    const opens = (rawLine.match(/{/g) || []).length;
    const closes = (rawLine.match(/}/g) || []).length;
    const m = rawLine.match(/^\s*(?:([A-Za-z_]\w+)\s*:|([A-Za-z_]\w+)\s*\()/);
    if (m && depth === 1) {
      const name = m[1] || m[2];
      if (name && !keys.includes(name)) keys.push(name);
    }
    depth += opens - closes;
  }
  return keys;
}
/** 抽某函数定义的形参列表文本：`function name(a, b)` → "a, b"。 */
function extractFnParams(appSrc: string, fnName: string): string | null {
  const re = new RegExp(`function\\s+${fnName}\\s*\\(([^)]*)\\)`);
  const m = appSrc.match(re);
  return m ? m[1].trim() : null;
}

/** 错误码人话表（展示层；code 与 HTTP 状态均从源码抽取，本表只补语义说明）。 */
const ERROR_MEANING: Record<string, string> = {
  permission_denied: 'POST 路由未声明 api:register:post 权限',
  bad_json: '请求体不是合法 JSON 对象',
  feature_disabled: '关联 featureId 未启用（perAction 只读动作跳过）',
  token_invalid: '一次性 token 缺失 / 过期 / 已消费 / 绑定不匹配',
  content_type: 'Content-Type 未声明 application/json',
  origin_mismatch: 'Origin 与 Host 不同源',
  inflight: '同一 method+path 已有在飞请求（单飞）',
  timeout: 'handler 超过 timeoutMs，运行时兜底超时',
  plugin_error: 'handler 抛错；stack 只进插件日志，不进响应体',
  plugin_not_found: '插件 id 非法或未注册',
  invalid_enabled: 'body.enabled 必须是 boolean',
  protected_plugin: '受保护插件不可停用',
  persist_failed: '启用态原子写盘失败（原文件未动）',
  mount_failed: '挂载插件运行时失败',
  invalid_plugin_id: 'token 申请的 pluginId 不合法',
  invalid_action: 'token 申请的 action 为空',
  method_not_allowed: '该路由不允许此 HTTP 方法',
  not_found: '资源不存在',
  ui_not_found: '插件 ui.js 不存在',
  asset_not_found: '静态资源不存在',
  bad_path: '路径逃逸出允许目录',
  too_large: 'zip 包体 / 解压总量 / 条目数超限',
  bad_zip: '不是合法 zip（中央目录读不出 / CRC 不符 / base64 非法）',
  bad_zip_entry: '条目名非法（.. / 绝对路径 / 盘符 / UNC / 反斜杠逃逸）',
  bad_layout: '包层级不符（既非平铺也非单层 <id>/ 包裹）',
  unexpected_file: '出现白名单外的文件名',
  manifest_invalid: '缺 manifest.json 或 schema 不合格 / 注册挂载失败',
  plugin_exists: '同名插件已存在（绝不静默覆盖）',
  route_conflict: '声明路由与既有插件冲突（响应带冲突 method+path）',
  busy: '同类操作在飞，单飞拒绝并发',
};

/** 从 server 源码聚合错误码 → HTTP 状态（首次出现为准）。errors.ts 登记表为单一真源。 */
function collectErrorCodes(sources: string[], errorsSrc: string = ''): { code: string; httpStatus: number; meaning: string }[] {
  const seen = new Map<string, number>();
  const rejectRe = /sendReject\(\s*res,\s*(\d{3})\s*,\s*'([a-z_]+)'/g;
  const jsonRe = /sendJson\(\s*res,\s*(\d{3})\s*,[\s\S]{0,160}?error:\s*'([a-z_]+)'/g;
  // runtime 导入装配层的失败分支：importFail(status, 'code', ...)
  const importRe = /importFail\(\s*(\d{3})\s*,\s*'([a-z_]+)'/g;
  // zip 解析层：new ZipError('code', ...)；too_large=413，其余 400
  const zipRe = /new ZipError\(\s*'([a-z_]+)'/g;
  for (const src of sources) {
    let m: RegExpExecArray | null;
    while ((m = rejectRe.exec(src)) !== null) {
      if (!seen.has(m[2])) seen.set(m[2], Number(m[1]));
    }
    while ((m = jsonRe.exec(src)) !== null) {
      if (!seen.has(m[2])) seen.set(m[2], Number(m[1]));
    }
    while ((m = importRe.exec(src)) !== null) {
      if (!seen.has(m[2])) seen.set(m[2], Number(m[1]));
    }
    while ((m = zipRe.exec(src)) !== null) {
      if (!seen.has(m[1])) seen.set(m[1], m[1] === 'too_large' ? 413 : 400);
    }
  }
  // errors.ts ERROR_DEFS 登记表：code → status（单一真源；未在路由字面量里出现的码在此补齐）。
  if (errorsSrc) {
    const defRe = /^\s*([a-z_]+):\s*\{\s*status:\s*(\d{3})/gm;
    let dm: RegExpExecArray | null;
    while ((dm = defRe.exec(errorsSrc)) !== null) {
      if (!seen.has(dm[1])) seen.set(dm[1], Number(dm[2]));
    }
  }
  return Array.from(seen.entries()).map(([code, httpStatus]) => ({
    code,
    httpStatus,
    meaning: ERROR_MEANING[code] || '见 errors.ts 登记表或源码对应拒绝分支',
  }));
}

/** 从 runtime.ts handle() 内按代码顺序抽写路由门：check 注释 + errorCode。 */
function collectRuntimeGates(runtimeSrc: string) {
  const handleStart = runtimeSrc.indexOf('async function handle(');
  const handleEnd = runtimeSrc.indexOf('function actionFamilyNameOf', handleStart);
  const body = handleStart >= 0 ? runtimeSrc.slice(handleStart, handleEnd > handleStart ? handleEnd : undefined) : '';
  const gates: { step: number; check: string; errorCode: string }[] = [];
  const lines = body.split('\n');
  let pendingNote = '';
  let step = 0;
  for (const line of lines) {
    const note = line.match(/^\s*\/\/\s*(门\s*\d?[：:].*)$/);
    if (note) {
      pendingNote = note[1].trim();
      continue;
    }
    const m = line.match(/sendReject\(\s*res,\s*\d{3}\s*,\s*'([a-z_]+)'/);
    if (m) {
      step += 1;
      gates.push({ step, check: pendingNote || '写路由安全门', errorCode: m[1] });
      pendingNote = '';
    }
  }
  return gates;
}

/** 从 routes/plugins.ts handlePluginAction 抽管理接口门顺序。 */
function collectAdminGates(pluginsSrc: string) {
  const start = pluginsSrc.indexOf('export async function handlePluginAction');
  const body = start >= 0 ? pluginsSrc.slice(start) : '';
  const gates: { step: number; check: string; errorCode: string }[] = [];
  const lines = body.split('\n');
  let pendingNote = '';
  let step = 0;
  for (const line of lines) {
    const note = line.match(/^\s*\/\/\s*(门\s*\d?[：:].*)$/);
    if (note) {
      pendingNote = note[1].trim();
      continue;
    }
    const m = line.match(/sendJson\(\s*res,\s*\d{3}\s*,[\s\S]{0,120}?error:\s*'([a-z_]+)'/);
    if (m) {
      step += 1;
      gates.push({ step, check: pendingNote || '管理接口校验门', errorCode: m[1] });
      pendingNote = '';
    }
  }
  return gates;
}

/* ------------------------------------------------------------------ */
/* spec 组装                                                           */
/* ------------------------------------------------------------------ */

interface SpecFailure { ok: false; error: 'spec_derive_failed'; section: string }

export function buildSpec(): Record<string, unknown> | SpecFailure {
  let runtimeSrc: string;
  let loaderSrc: string;
  let zipSrc: string;
  let pluginsSrc: string;
  let tokensSrc: string;
  let indexSrc: string;
  let appSrc: string;
  let errorsSrc = '';
  try {
    runtimeSrc = readSource(RUNTIME_TS);
    loaderSrc = readSource(LOADER_TS);
    zipSrc = readSource(ZIP_TS);
    pluginsSrc = readSource(PLUGINS_ROUTE_TS);
    tokensSrc = readSource(TOKENS_ROUTE_TS);
    indexSrc = readSource(SERVER_INDEX_TS);
    appSrc = readSource(APP_JS);
    // errors.ts 由门链单元新建；尚未落地时为空串，错误码仍从其余源码正则聚合（不自建第二份表）。
    if (existsSync(ERRORS_TS)) errorsSrc = readSource(ERRORS_TS);
  } catch (err) {
    return { ok: false, error: 'spec_derive_failed', section: 'source_read' };
  }

  // --- 共享规则表（枚举 / 核心端点白名单 / 核心保留段）：唯一真源 plugin-rules.json，不在此另抄副本 ---
  const rules = loadRules();
  if (!rules) {
    return { ok: false, error: 'spec_derive_failed', section: 'rules_json' };
  }

  // --- ctx 成员（runtime.ts PluginCtx）---
  const ctxBlock = extractTypeBlock(runtimeSrc, 'PluginCtx');
  if (!ctxBlock) return { ok: false, error: 'spec_derive_failed', section: 'runtime_ctx' };
  const ctxMembers = parseTypedMembers(ctxBlock);
  if (ctxMembers.length === 0) return { ok: false, error: 'spec_derive_failed', section: 'runtime_ctx' };

  // --- responseSinks（v1.2）：白名单 / 上限 / 禁改头 / 允许头，全部从 runtime.ts 常量推导 ---
  const sendWhitelist = extractStringArray(runtimeSrc, 'SEND_CONTENT_TYPE_WHITELIST');
  const sendMaxBytes = extractNumberExpr(runtimeSrc, 'SEND_MAX_BYTES');
  const sendForbiddenExact = extractStringArray(runtimeSrc, 'SEND_FORBIDDEN_HEADER_EXACT');
  const sendForbiddenPrefix = extractStringArray(runtimeSrc, 'SEND_FORBIDDEN_HEADER_PREFIX');
  const sendAllowedHeaders = extractStringArray(runtimeSrc, 'SEND_ALLOWED_HEADERS');
  const responseSinks = {
    json: 'ctx.json',
    binary: 'ctx.send',
    contentTypeWhitelist: sendWhitelist,
    maxBytes: sendMaxBytes,
    forbiddenHeaders: [...sendForbiddenExact, ...sendForbiddenPrefix],
    allowedHeaders: sendAllowedHeaders,
  };
  if (
    sendWhitelist.length === 0 ||
    sendMaxBytes === null ||
    sendMaxBytes <= 0 ||
    responseSinks.forbiddenHeaders.length === 0
  ) {
    return { ok: false, error: 'spec_derive_failed', section: 'response_sinks' };
  }

  // --- addRoute 选项（runtime.ts RouteOpts）---
  const optsBlock = extractTypeBlock(runtimeSrc, 'RouteOpts');
  if (!optsBlock) return { ok: false, error: 'spec_derive_failed', section: 'route_opts' };
  const routeOptions = parseTypedMembers(optsBlock).map((f) => ({
    name: f.name,
    type: f.signature,
    default: f.name === 'readOnly' ? '必填，无默认' : '可选',
    note: f.note,
  }));
  if (routeOptions.length === 0) return { ok: false, error: 'spec_derive_failed', section: 'route_opts' };

  // --- 命名与保留规则 ---
  // id/version 正则仍留在 loader.ts 源码字面量；stage/kind 枚举来自共享规则表 JSON（G2 后 loader 已不持字面量数组）。
  const idPattern = extractRegexSource(loaderSrc, 'PLUGIN_ID_RE');
  const versionPattern = extractRegexSource(loaderSrc, 'VERSION_RE');
  const stages = rules.enums.stage;
  const kinds = rules.enums.kind;
  const reservedPrefixes = extractStringArray(runtimeSrc, 'RESERVED_PREFIXES');
  if (!idPattern || !versionPattern || stages.length === 0 || kinds.length === 0) {
    return { ok: false, error: 'spec_derive_failed', section: 'loader_constants' };
  }
  if (reservedPrefixes.length === 0) {
    return { ok: false, error: 'spec_derive_failed', section: 'reserved_prefixes' };
  }
  const kindRules = {
    idPattern,
    versionPattern,
    stages,
    kinds,
    reservedPrefixes,
    coreSegments: rules.coreSegments,
    coreActionPaths: rules.coreActionPaths,
  };

  // --- manifest 字段表：字段名从 loader.ts 读取/校验段抽取 ---
  const loaderFieldRe = /\bm\.([A-Za-z_]\w*)/g;
  const loaderFields = new Set<string>();
  let fm: RegExpExecArray | null;
  while ((fm = loaderFieldRe.exec(loaderSrc)) !== null) loaderFields.add(fm[1]);
  const requiredFields = new Set<string>();
  const reqRe = /缺少必填字段\s+`?([A-Za-z_]\w*)`?/g;
  let rm: RegExpExecArray | null;
  while ((rm = reqRe.exec(loaderSrc)) !== null) requiredFields.add(rm[1]);

  const fieldMeta: Record<string, { type: string; required: boolean; def: string; note: string }> = {
    contract: { type: 'string', required: true, def: '"v1"', note: '契约 schema 版本，固定 "v1"' },
    id: { type: 'string', required: true, def: '—', note: '与目录名一致，匹配 id 正则' },
    name: { type: 'string', required: true, def: '—', note: '侧栏显示名，≤12 汉字' },
    version: { type: 'string', required: true, def: '—', note: '严格 x.y.z' },
    kind: { type: 'string', required: true, def: '—', note: 'builtin | local' },
    origin: { type: 'string', required: false, def: '"new"', note: 'v1.3：legacy=老面板已有功能迁移；successor=承接老面板职责新写；new=老面板没有；缺省 new' },
    stage: { type: 'string', required: true, def: '—', note: '阶段标记：now / P1 / P2 / P3 / P4' },
    order: { type: 'number', required: true, def: '0', note: '侧栏排序，1–99' },
    icon: { type: 'string', required: false, def: "''", note: 'app.js ICONS 已存在的键' },
    description: { type: 'string', required: false, def: "''", note: '插件页详情说明，≤40 汉字' },
    deps: { type: 'string[]', required: false, def: '[]', note: '依赖的插件 id，缺失或 broken → 本插件 blocked' },
    featureIds: { type: 'string[]', required: false, def: '[]', note: '关联后端 feature 启用态' },
    permissions: { type: 'string[]', required: true, def: '[]', note: '默认拒绝；未声明即无对应能力' },
    protected: { type: 'boolean', required: false, def: 'false', note: 'v1.1：true = 受保护，不可停用' },
    defaultEnabled: { type: 'boolean', required: false, def: 'false', note: 'runtime/plugins.json 未登记时的缺省启用态' },
    routes: { type: 'RouteDef[]', required: false, def: '[]', note: '声明式路由清单，须与 addRoute 一致' },
    actions: { type: 'ActionDef[]', required: false, def: '[]', note: 'v1.4：写按钮声明；枚举/字面量纪律由 loader.validateActions 校验，非法项丢弃记 problem' },
    ui: { type: 'object', required: false, def: '—', note: '{ entry:"ui.js" }；无 ui.js 须省略' },
  };
  const manifestSchema = {
    fields: Object.entries(fieldMeta)
      .filter(([name]) => loaderFields.has(name) || name === 'contract' || name === 'protected' || name === 'defaultEnabled' || name === 'ui' || name === 'origin')
      .map(([name, meta]) => ({
        name,
        type: meta.type,
        required: requiredFields.has(name),
        default: meta.def,
        note: meta.note,
      })),
  };
  if (manifestSchema.fields.length === 0) {
    return { ok: false, error: 'spec_derive_failed', section: 'manifest_schema' };
  }

  // --- actions[] schema（v1.4）：枚举 / 正则 / 字段名全部从 loader.ts validateActions 推导，不手抄副本 ---
  const vaStart = loaderSrc.indexOf('export function validateActions(');
  let vaBody = '';
  if (vaStart >= 0) {
    const braceOpen = loaderSrc.indexOf('{', vaStart);
    let depth = 0;
    for (let i = braceOpen; i < loaderSrc.length; i += 1) {
      if (loaderSrc[i] === '{') depth += 1;
      else if (loaderSrc[i] === '}') { depth -= 1; if (depth === 0) { vaBody = loaderSrc.slice(vaStart, i); break; } }
    }
  }
  const actionFieldRe = /\bitem\.([A-Za-z_]\w*)/g;
  const actionFields = Array.from(new Set(Array.from(vaBody.matchAll(actionFieldRe)).map((m) => m[1])));
  const actionIdPattern = extractRegexSource(loaderSrc, 'ACTION_ID_RE');
  // 动作枚举来自共享规则表 JSON；只有动作 id 正则仍留在 loader.ts 源码字面量。
  const actionStyles = rules.enums.style;
  const actionMethods = rules.enums.method;
  const actionMultis = rules.enums.multi;
  const actionEnableWhenPattern = buildEnableWhenPatternSource(rules.enums.enableWhen);
  if (
    !actionIdPattern ||
    actionStyles.length === 0 ||
    actionMethods.length === 0 ||
    actionMultis.length === 0 ||
    !actionEnableWhenPattern ||
    actionFields.length === 0
  ) {
    return { ok: false, error: 'spec_derive_failed', section: 'actions_schema' };
  }
  manifestSchema.actions = {
    validatedBy: 'server/plugins/loader.ts#validateActions',
    idPattern: actionIdPattern,
    familyPattern: actionIdPattern,
    styles: actionStyles,
    methods: actionMethods,
    multis: actionMultis,
    enableWhenPattern: actionEnableWhenPattern,
    coreActionPaths: rules.coreActionPaths,
    fields: actionFields,
    pathBinding:
      'path 必须命中本插件 routes 中同 method、非 readOnly 路由，或命中核心端点白名单；跨插件命名空间记 action_path_foreign，核心端点未进白名单记 action_path_not_core_whitelisted，自有路由未声明记 action_path_not_declared',
  };

  // --- 错误码（runtime + 管理接口 + token 入口 + 静态层 + zip 解析层 + errors.ts 集中表）---
  const errorCodes = collectErrorCodes([runtimeSrc, pluginsSrc, tokensSrc, indexSrc, zipSrc], errorsSrc);
  if (errorCodes.length === 0) return { ok: false, error: 'spec_derive_failed', section: 'error_codes' };

  // --- 门顺序 ---
  const gateOrder = [
    { layer: 'runtime-post', gates: collectRuntimeGates(runtimeSrc) },
    { layer: 'admin-action', gates: collectAdminGates(pluginsSrc) },
  ];

  // --- 前端 ctx 顶层成员（app.js makeCtx）---
  // 现状：makeCtx 内先 `const ctx = { ... }` 字面量、末尾 `return ctx`；按花括号配平取该字面量块。
  const ctxStart = appSrc.indexOf('function makeCtx(m)');
  const ctxObjIdx = ctxStart >= 0 ? appSrc.indexOf('const ctx = {', ctxStart) : -1;
  let ctxBlockApp = '';
  if (ctxObjIdx >= 0) {
    const open = appSrc.indexOf('{', ctxObjIdx);
    let depth = 0;
    for (let i = open; i < appSrc.length; i += 1) {
      if (appSrc[i] === '{') depth += 1;
      else if (appSrc[i] === '}') {
        depth -= 1;
        if (depth === 0) { ctxBlockApp = appSrc.slice(open + 1, i); break; }
      }
    }
  }
  const uiCtxMembers: { name: string; note: string }[] = [];
  const ctxNotes: Record<string, string> = {
    data: '核心接口最近结果：overview / features / status / health / plugins',
    module: '当前插件元数据：id / title / sub / icon / stage / featureIds',
    features: '当前启用的 feature id 数组',
    go: 'go(id) 跳转到指定插件页',
    refresh: 'refresh() 触发整轮刷新（update 内禁止调用）',
    setSub: 'setSub(text) 修改页头副标题',
    api: 'api.get(path) / api.post(path, body, opts?) 取数与写操作',
    ui: '8 个 DOM 构造 helper（见 uiHelpers）',
  };
  for (const name of extractTopLevelKeys(ctxBlockApp)) {
    uiCtxMembers.push({ name, note: ctxNotes[name] || '' });
  }
  if (uiCtxMembers.length === 0) return { ok: false, error: 'spec_derive_failed', section: 'ui_ctx' };

  // --- 前端 8 个 helper（app.js ctx.ui 键 + 函数签名）---
  const uiKeysMatch = appSrc.match(/ui:\s*\{([^}]*)\}/);
  if (!uiKeysMatch) return { ok: false, error: 'spec_derive_failed', section: 'ui_helpers' };
  const uiHelperNames = uiKeysMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
  const uiHelpers = uiHelperNames.map((name) => ({
    name,
    signature: extractFnParams(appSrc, name) ? `${name}(${extractFnParams(appSrc, name)})` : name,
    note: '',
  }));
  if (uiHelpers.length === 0) return { ok: false, error: 'spec_derive_failed', section: 'ui_helpers' };

  // --- 前端硬规则（rule 名对应源码禁区；note 标注依据位置）---
  const uiRules = [
    { rule: 'no_innerHTML', note: '禁用 innerHTML / outerHTML / document.write / eval 调用，数据一律 textContent 渲染' },
    { rule: 'no_fetch', note: '插件 ui.js 内 fetch( 命中必须为 0；取数只走 ctx.api.get / ctx.api.post' },
    { rule: 'no_external_dep', note: '无外链 CDN / 字体 / 图片；只允许 data: 与本机 / 路径' },
    { rule: 'render_into_host', note: '只渲染传入 host 内部的数据块，不碰 host 之外的 DOM 结构' },
    { rule: 'update_idempotent', note: 'update(ctx,host) 幂等：签名未变直接 return，不整页替换、不调 ctx.refresh()' },
  ];

  const conventions = {
    layout: 'plugins/<id>/{manifest.json,index.ts,ui.js}',
    defaultDeny: true,
    isolation: '单插件故障只影响自身路由，进程不退、其余插件照常',
    noCrossPluginImport: "index.ts 禁止 from '../'；共享能力只能通过 ctx",
    lifecycle: 'discover → validate(manifest) → resolve(deps) → import(index.ts) → register(addRoute) → mounted',
    stateFile: 'runtime/plugins.json',
    docFile: 'docs/plugin-contract.md',
    // §3.5 外部 zip 导入：限额 / 白名单 / id 规则 / 布局 / 错误码（数值与 server/config.ts 唯一真源对齐）
    importZip: {
      maxBytes: 8 * 1024 * 1024,
      maxUnzipped: 32 * 1024 * 1024,
      maxEntries: 200,
      allowlist: ['manifest.json', 'index.ts', 'ui.js', 'README.md'],
      idRule: idPattern,
      layout: ['flat', 'single-dir'],
      errorCodes: [
        'too_large',
        'bad_zip',
        'bad_zip_entry',
        'bad_layout',
        'unexpected_file',
        'manifest_invalid',
        'protected_plugin',
        'plugin_exists',
        'route_conflict',
        'persist_failed',
        'token_invalid',
      ],
    },
  };

  /* W190 · 能力与外观契约（静态声明，非源码推导）：只登记已落盘的实机能力，
     未实现的能力宁可缺席也不写进契约 —— 这一段既是页面「能力与外观契约」节的唯一真源，
     也随 /api/contract/spec 一起被外部读取。 */
  const capabilityContract = {
    appearance: [
      {
        tag: 'theme.wireframeGlow',
        text: '设置 → 外观 → 纯框发光；布尔键（默认 false）。开启后隐藏深灰底与普通分割线，只保留核心结构边界框，边界与文字辉光随 --led-rgb / --glow-strength 走；弹层/浮层仍是纯黑底，防穿透看清下层。',
      },
      {
        tag: '首屏防闪',
        text: 'index.html 的 <head> 在样式表之前先读 localStorage[tars.theme.wireframeGlow] 挂 data-wireframe-glow，随后由 /api/settings 的已保存值校准，避免先画深灰底再跳成纯框。',
      },
      {
        tag: '默认外观',
        text: '默认「莱茵精密仪器风」：等宽读数板 + LED 冰蓝单色 + 细线框；界面风格另有 TUI 字符风 / Material 3 两档可切。',
      },
      {
        tag: 'data-motion',
        text: 'html[data-motion] 三档：full 完整 / lite 精简 / off 关闭；系统偏好 or 用户选择降级时按 reduced 语义只留必要的显隐反馈，不做位移与缩放。',
      },
      {
        tag: '令牌约束',
        text: '颜色 / 线 / 底只能引用宿主令牌 var(--surface)、var(--line)、var(--panel-border)、var(--led-rgb)、var(--glow-strength)；插件页面不得写裸色值，否则纯框模式下会露出一块深灰底。',
      },
    ],
    singleEntity: [
      { tag: 'InboundCoalescer', text: '同一房间的入站消息按时间窗语义聚拢后再进模型，避免逐条触发把上下文切碎。' },
      {
        tag: 'SessionRotator',
        text: '会话自动轮转：96k 软转（快照续接上下文）、128k 房间强转、164k 主会话强转；群聊轮转后下次按新子会话重建，主域无可换主会话时只做快照与记账并如实回报 rotated=false。',
      },
      {
        tag: 'SubconsciousGate',
        text: '潜意识门控：热跟聊窗口 180s；接话概率按挡位取值（休眠 0 / 旁观 0.4 / 活跃 1）；冷却 30s，并且活跃挡位不受冷却拦截。',
      },
      { tag: '主动心跳', text: '主动心跳默认开启（FF_W179_SPONTANEOUS 只有显式置 0 才关）。' },
    ],
    performance: [
      {
        tag: '后台暂停轮询',
        text: '面板 document.hidden 时暂停 5s 自动轮询，切回前台立即补刷一轮再恢复定时器，避免后台白跑。',
      },
      { tag: '单飞去重', text: 'refresh() 单飞：上一轮未结束时的重复调用只记一次末轮补跑，不叠加并发请求。' },
      { tag: 'getLowPower 短缓存', text: '后端 getLowPower 2.5s 短缓存，多个面板同时轮询也只打一次底层探测。' },
      { tag: '离线退避', text: ':8080 探测在离线态按 10s 退避重试，不在断连时高频重连。' },
      { tag: '设置弹窗', text: '设置弹窗 Zero-CLS：固定双栏骨架先落位、慢取数只由 150ms 骨架接管；/api/settings 走 30s SWR 缓存，写成功后立即作废快照。' },
      { tag: '局部重绘', text: '插件 update(ctx,host) 幂等：状态签名未变直接 return；感知区等块各自比对轻量签名后再决定是否重建 DOM。' },
    ],
    entityBridge: [
      { tag: '资源命名空间', text: '所有软件资源统一使用 platform:accountId:kind:nativeId:gen（formatResourceKey），防跨平台同号串域与退群重入沿用旧批准。' },
      { tag: '发现≠准入', text: '未授权资源只存有时效的元数据候选项（DiscoveryRegistry），绝不缓存正文、绝不进主脑；拒绝后进入冷却期避免弹窗轰炸。' },
      { tag: '默认拒绝+交集', text: 'GrantTable 独立于 .tars-save（读档不复活撤销权限）；跨域输出受众取交集，私聊+群=空，严禁模型自改配置。' },
      { tag: '短路径压延迟', text: 'routeEventFastPath：未授权/发现/查状态=0 次 LLM；单域常规回复=1 跳直起草；仅跨软件长任务才升级规划器。' },
      { tag: '事件驱动禁轮询', text: '资源发现与权限申请默认挂接原生事件触发器（入群通知/未准入元数据事件/手动检查），设计上默认不加 setInterval 轮询以压低系统负担。' },
      { tag: '单一准入真源', text: '下游 Agent/宿主严禁维护第二份白名单，统一以接入桥为唯一真源；会话清晰分工为 master / group / external_private / task 四类。' },
      { tag: '零硬编码环境', text: '业务代码与插件严禁写死群号、QQ 号、角色名/唤醒词正则；身份、名单、唤醒词全部从单一运行时配置源动态读取，缺结构化事实宁可中性也不正则硬猜。' },
      { tag: '归一化单一实体', text: '通道统一投影为 owner_private / group_public / external_private / console；master 单向发布 ExecutiveDirective，共享受众隔离承诺账本，外发出口过 0ms 一致性硬仲裁闸。' },
      { tag: '接新软件 3 步', text: '① 实现薄适配器 emit(PerceptionEvent) / read(cursor) / act(intent)；② 用 sanitizePerceptionEvent 洗信封并挂 formatResourceKey；③ 复用 gate 发现面板与 GrantTable，勿反向导入 qq-bridge/。' },
    ],
    autoUpdater: [
      { tag: '全自动默认', text: '点击「一键全自动更新」先执行 dry-run（校验大小与 SHA-256）；无冲突且无本地分叉改动时自动备份至 .rollback/ 并无感升级，无需 Agent 介入。' },
      { tag: 'Agent 介入边界', text: '仅当检测到本地定制分叉（如私有仓 bridge.js）、文件冲突、校验失败、配置损坏或 apply 异常时，自动安全暂停并弹出可复制的提示词弹窗。' },
      { tag: '提示词脱敏', text: '介入提示词仅含版本号、暂停原因、冲突/分叉文件名与回滚目录，绝不包含 .env、API Key 或 config.json 密钥。' },
    ],
  };

  return {
    ok: true,
    contractVersion: '1.6',
    generatedAt: new Date().toISOString(),
    kindRules,
    manifestSchema,
    routeOptions,
    gateOrder,
    errorCodes,
    ctxMembers,
    responseSinks,
    uiCtxMembers,
    uiHelpers,
    uiRules,
    conventions,
    capabilityContract,
  };
}

/* ------------------------------------------------------------------ */
/* 三条路由 handler                                                    */
/* ------------------------------------------------------------------ */

export function handleSpec(ctx: { json: (res: unknown, status: number, body: unknown) => void }, res: unknown): void {
  const spec = buildSpec();
  if (spec.ok === false) {
    ctx.json(res, 500, spec);
    return;
  }
  ctx.json(res, 200, spec);
}

export function handleDoc(res: ServerResponse): void {
  if (!existsSync(DOC_MD)) {
    const fallback = JSON.stringify({ ok: false, error: 'doc_missing' });
    res.writeHead(404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(fallback),
      'Cache-Control': 'no-cache',
    });
    res.end(fallback);
    return;
  }
  const text = readFileSync(DOC_MD, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-cache',
  });
  res.end(text);
}

export function handleExample(
  ctx: { json: (res: unknown, status: number, body: unknown) => void },
  res: unknown,
  query: URLSearchParams,
): void {
  const id = (query.get('id') || 'timeline').trim();

  if (!EXAMPLE_ID_RE.test(id)) {
    ctx.json(res, 400, { ok: false, error: 'invalid_plugin_id', id });
    return;
  }

  const dir = resolve(PLUGINS_DIR, id);
  const dirInside = dir === PLUGINS_DIR || dir.startsWith(PLUGINS_DIR + sep);
  if (!dirInside) {
    ctx.json(res, 400, { ok: false, error: 'bad_path', id });
    return;
  }

  const body: { ok: boolean; id: string; manifest: string | null; index: string | null; ui: string | null } = {
    ok: true,
    id,
    manifest: null,
    index: null,
    ui: null,
  };

  for (const name of EXAMPLE_FILES) {
    const file = resolve(dir, name);
    const fileInside = file === PLUGINS_DIR || file.startsWith(PLUGINS_DIR + sep);
    if (!fileInside) {
      ctx.json(res, 400, { ok: false, error: 'bad_path', id });
      return;
    }
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    if (name === 'manifest.json') body.manifest = text;
    else if (name === 'index.ts') body.index = text;
    else body.ui = text;
  }

  ctx.json(res, 200, body);
}

export const pageMeta = { sub: '教程 · 引导 · 契约 · 设置', icon: 'braces', stage: 'now', featureIds: [] };

export default {
  async register(ctx: {
    addRoute: (method: string, path: string, handler: (...args: unknown[]) => Promise<void> | void, opts: Record<string, unknown>) => void;
    json: (res: unknown, status: number, body: unknown) => void;
  }) {
    ctx.addRoute('GET', '/api/contract/spec', (_req, res, _query) => handleSpec(ctx, res), {
      readOnly: true,
      cacheMs: 2500,
      timeoutMs: 8000,
    });
    ctx.addRoute('GET', '/api/contract/doc', (_req, res) => handleDoc(res as ServerResponse), {
      readOnly: true,
      cacheMs: 2500,
      timeoutMs: 8000,
    });
    ctx.addRoute('GET', '/api/contract/example', (_req, res, query) => handleExample(ctx, res, query), {
      readOnly: true,
      cacheMs: 2500,
      timeoutMs: 8000,
    });
  },
};
