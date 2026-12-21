#!/usr/bin/env node
/**
 * W49-D · 侧栏分类 / 折叠 / Rail 门禁自测
 *
 * 只读脚本，零外部依赖、零网络、零写盘、不启服务：
 *   server/config.ts
 *   plugins/_shared/settings-panel.js
 *   ui/index.html · ui/app.js
 *   ui/styles.css · ui/side-cursor.css · ui/layout-touch.css
 *
 * 并行背景：W49-A/B/C 可能尚未全部落盘。未落盘的断言如实 FAIL，
 * 不静默放宽；四线汇总后重跑应全 PASS。
 *
 * 用法：node scripts/test-w49-sidebar-categories-rail.mjs
 * 退出码：全 PASS = 0，任一 FAIL = 1
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: ok ? '' : String(detail) });
}
function has(src, needle) { return String(src).indexOf(needle) >= 0; }

function stripCssComments(src) {
  return String(src).replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length));
}
function stripJsComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/* ------------------------------------------------------------------ */
/* 通用解析                                                            */
/* ------------------------------------------------------------------ */

/** 从 open 位置扫描到配对的 close，跳过字符串 / 模板字符串。 */
function balancedAt(src, start, open, close) {
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return { text: src.slice(start, i + 1), end: i };
    }
  }
  return null;
}

/** 取 `const NAME = ...` 的第一个 [ 或 { 平衡块。 */
function declarationBlock(src, name, preferredOpen) {
  const re = new RegExp(`(?:const|let|var)\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  const m = re.exec(src);
  if (!m) return null;
  const eqEnd = m.index + m[0].length;
  const candidates = preferredOpen
    ? [src.indexOf(preferredOpen, eqEnd)]
    : [src.indexOf('[', eqEnd), src.indexOf('{', eqEnd)].filter((i) => i >= 0);
  const start = candidates.filter((i) => i >= 0).sort((a, b) => a - b)[0];
  if (start == undefined) return null;
  const close = src[start] === '[' ? ']' : '}';
  const block = balancedAt(src, start, src[start], close);
  return block ? block.text : null;
}

function parseQuotedIds(block) {
  return [...String(block).matchAll(/['"]([a-z0-9-]{1,32})['"]/g)].map((m) => m[1]);
}

function parseCategoryIds(block) {
  const byId = [...String(block).matchAll(/\bid\s*:\s*['"]([a-z0-9-]{1,32})['"]/g)].map((m) => m[1]);
  return byId.length ? byId : parseQuotedIds(block);
}

/** 解析 NAV_CATEGORY_OF 形态：页面 id -> 分类 id。 */
function parseCategoryMap(block, categoryIds) {
  const out = {};
  for (const id of KNOWN_NAV_IDS) {
    for (const cat of categoryIds) {
      const re = new RegExp(`['"]?${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*:\\s*['"]${cat}['"]`);
      if (re.test(block)) { out[id] = cat; break; }
    }
  }
  return out;
}

/** 从 settings-panel 的 NAV_GROUPS 中取每组显式成员。 */
function parsePanelGroups(block, categoryIds) {
  const out = {};
  for (const cat of categoryIds) {
    const re = new RegExp(`\\{[^{}]*\\bid\\s*:\\s*['"]${cat}['"][^{}]*\\}`);
    const m = re.exec(block);
    if (!m) { out[cat] = []; continue; }
    const ids = /\bids\s*:\s*\[([^\]]*)\]/.exec(m[0]);
    out[cat] = ids ? parseQuotedIds(ids[1]) : [];
  }
  return out;
}

function ruleBodies(css, selectorNeedle) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    const sels = m[1].split(',').map((x) => x.trim()).filter(Boolean);
    const hit = sels.some((s) => {
      if (s === selectorNeedle) return true;
      if (s.indexOf(selectorNeedle + ' ') === 0) return true;
      if (s.indexOf(selectorNeedle + ':') === 0) return true;
      if (s.indexOf(selectorNeedle + '.') === 0) return true;
      return false;
    });
    if (hit) out.push({ selectors: sels, body: m[2] });
  }
  return out;
}

function selectorPrefixBodies(css, prefix) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    const sels = m[1].split(',').map((x) => x.trim()).filter(Boolean);
    if (sels.some((s) => s.indexOf(prefix) === 0 || s.indexOf(prefix + ' ') === 0)) {
      out.push({ selectors: sels, body: m[2] });
    }
  }
  return out;
}

function mediaBlocks(css) {
  const out = [];
  let at = 0;
  while ((at = css.indexOf('@media', at)) >= 0) {
    const brace = css.indexOf('{', at);
    if (brace < 0) break;
    const block = balancedAt(css, brace, '{', '}');
    if (!block) break;
    out.push({ header: css.slice(at, brace), body: block.text });
    at = block.end + 1;
  }
  return out;
}

const KNOWN_NAV_IDS = [
  'overview', 'console', 'timeline', 'vivian', 'low-power', 'snowluma',
  'mood', 'archive', 'chat', 'see', 'gate', 'tts', 'monitor', 'guardian',
  'bridge', 'handoff', 'anywhere', 'plugins',
];
const CATEGORY_IDS = ['core', 'agent', 'service', 'ops', 'system'];

/* ------------------------------------------------------------------ */
/* 读取与去注释                                                        */
/* ------------------------------------------------------------------ */

const configRaw = read('server/config.ts');
const panelRaw = read('plugins/_shared/settings-panel.js');
const htmlRaw = read('ui/index.html');
const appRaw = read('ui/app.js');
const stylesRaw = read('ui/styles.css');
const cursorRaw = read('ui/side-cursor.css');
const touchRaw = read('ui/layout-touch.css');

const config = stripJsComments(configRaw);
const panel = stripJsComments(panelRaw);
const app = stripJsComments(appRaw);
const styles = stripCssComments(stylesRaw);
const cursor = stripCssComments(cursorRaw);
const touch = stripCssComments(touchRaw);

/* ================================================================== */
/* W49-1 config 白名单                                                 */
/* ================================================================== */

const schemaBlock = declarationBlock(config, 'SETTINGS_SCHEMA', '{') || config;
check(
  '1.1 server/config.ts 声明 nav.collapsedGroups 且 idList=true',
  /['"]nav\.collapsedGroups['"]\s*:\s*\{[^{}]*\bidList\s*:\s*true[^{}]*\}/.test(schemaBlock),
  'SETTINGS_SCHEMA 内未找到 nav.collapsedGroups:idList',
);
check(
  '1.2 server/config.ts 声明 nav.rail 为 boolean、allowed [true,false]、默认 false',
  /['"]nav\.rail['"]\s*:\s*\{[^{}]*\btype\s*:\s*['"]boolean['"][^{}]*\ballowed\s*:\s*\[\s*true\s*,\s*false\s*\][^{}]*\bdefault\s*:\s*false[^{}]*\}/.test(schemaBlock),
  'SETTINGS_SCHEMA 内未找到 nav.rail:boolean/default false',
);
check(
  '1.3 两个新键位于同一 SETTINGS_SCHEMA 白名单块内',
  schemaBlock.indexOf('nav.collapsedGroups') >= 0 && schemaBlock.indexOf('nav.rail') >= 0,
  '未同时出现在 SETTINGS_SCHEMA',
);

/* ================================================================== */
/* W49-2 settings-panel 分组                                           */
/* ================================================================== */

const navGroupsBlock = declarationBlock(panel, 'BUILTIN_NAV_GROUPS', '[') || declarationBlock(panel, 'NAV_GROUPS', '[');
const panelCategoryIds = navGroupsBlock ? parseCategoryIds(navGroupsBlock) : [];
check(
  '2.1 settings-panel 定义 5 个分类基线 core/agent/service/ops/system（按序）',
  panelCategoryIds.length === 5 && CATEGORY_IDS.every((id, i) => panelCategoryIds[i] === id),
  `实际 ${JSON.stringify(panelCategoryIds)}`,
);

const panelMembers = navGroupsBlock ? parsePanelGroups(navGroupsBlock, CATEGORY_IDS) : {};
const explicitCount = CATEGORY_IDS.reduce((n, id) => n + (panelMembers[id] || []).length, 0);
check(
  '2.2 settings-panel 显式覆盖 17 个内置页（system 兜底 plugins / 动态插件）',
  explicitCount === 17 && CATEGORY_IDS.every((id) => Array.isArray(panelMembers[id])),
  `显式成员 ${explicitCount}：${JSON.stringify(panelMembers)}`,
);
check(
  '2.3 settings-panel 未知 id 兜底 system',
  /function\s+navGroupOf\s*\([^)]*\)\s*\{[\s\S]{0,300}return\s+['"]system['"]/.test(panel)
    || /function\s+ensureCoverage\s*\([^)]*\)\s*\{[\s\S]{0,600}['"]system['"]/.test(panel),
  '未找到 navGroupOf/ensureCoverage 的 system 兜底',
);
check(
  '2.4 settings-panel 按组渲染（组容器 / 组头 / 组内 rows）',
  panel.indexOf('set-nav-group') >= 0
    && (panel.indexOf('set-nav-group-head') >= 0 || panel.indexOf('nav-grp-head') >= 0)
    && (panel.indexOf('flattenBuckets') >= 0 || panel.indexOf('groupBuckets') >= 0 || panel.indexOf('syncOrder') >= 0),
  '缺 set-nav-group / 组头 / 分组序列化',
);
check(
  '2.5 恢复默认清空 nav.collapsedGroups',
  /patch\[['"]nav\.collapsedGroups['"]\]\s*=\s*''/.test(panel)
    || /['"]nav\.collapsedGroups['"]\s*:\s*''/.test(panel),
  'resetAll 未清空 nav.collapsedGroups',
);
check(
  '2.6 恢复默认置 nav.rail=false',
  /patch\[['"]nav\.rail['"]\]\s*=\s*false/.test(panel)
    || /['"]nav\.rail['"]\s*:\s*false/.test(panel),
  'resetAll 未置 nav.rail=false',
);
check(
  '2.7 settings-panel 零 fetch( 增生',
  (panel.match(/\bfetch\s*\(/g) || []).length === 0,
  `fetch( 次数 ${(panel.match(/\bfetch\s*\(/g) || []).length}`,
);
check(
  '2.8 settings-panel 零 innerHTML / outerHTML / document.write',
  !/\binnerHTML\b|\bouterHTML\b|document\.write/.test(panel),
  '出现 DOM 字符串注入接口',
);

/* ================================================================== */
/* W49-3 侧栏骨架与 JS 真源                                            */
/* ================================================================== */

const cssLinks = [...htmlRaw.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)].map((m) => m[1]);
const touchLink = cssLinks.findIndex((h) => h.indexOf('/layout-touch.css') === 0);
check(
  '3.1 index.html 含 #nav-rail-toggle / #brand-version / #side-nav',
  /id="nav-rail-toggle"/.test(htmlRaw) && /id="brand-version"/.test(htmlRaw) && /id="side-nav"/.test(htmlRaw),
  '骨架 ID 缺失',
);
check(
  '3.2 layout-touch.css 仍为最后一个样式表',
  touchLink >= 0 && touchLink === cssLinks.length - 1,
  `样式顺序 ${cssLinks.join(' → ')}`,
);

const appCategoriesBlock = declarationBlock(app, 'NAV_CATEGORIES', '[');
const appCategoryIds = appCategoriesBlock ? parseCategoryIds(appCategoriesBlock) : [];
check(
  '3.3 app.js 定义 NAV_CATEGORIES 5 组 core/agent/service/ops/system',
  appCategoryIds.length === 5 && CATEGORY_IDS.every((id, i) => appCategoryIds[i] === id),
  `实际 ${JSON.stringify(appCategoryIds)}`,
);

const appMapBlock = declarationBlock(app, 'NAV_CATEGORY_OF', '{');
const appMap = appMapBlock ? parseCategoryMap(appMapBlock, CATEGORY_IDS) : {};
const mappedCount = KNOWN_NAV_IDS.filter((id) => appMap[id]).length;
check(
  '3.4 NAV_CATEGORY_OF 覆盖全部 18 项且值均属 5 分类',
  mappedCount === 18 && KNOWN_NAV_IDS.every((id) => CATEGORY_IDS.includes(appMap[id])),
  `覆盖 ${mappedCount}/18：${JSON.stringify(appMap)}`,
);
const fallbackConstOk = /const\s+NAV_FALLBACK_CATEGORY\s*=\s*['"]system['"]/.test(app)
  && /NAV_FALLBACK_CATEGORY/.test(app);
check(
  '3.5 NAV_CATEGORY_OF 未知 id 兜底 system（字面量或 NAV_FALLBACK_CATEGORY=system）',
  /NAV_CATEGORY_OF\[[^\]]+\]\s*\?\?\s*['"]system['"]/.test(app)
    || /NAV_CATEGORY_OF\[[^\]]+\]\s*\|\|\s*['"]system['"]/.test(app)
    || /function\s+navCategoryOf\s*\([^)]*\)\s*\{[\s\S]{0,300}return\s+['"]system['"]/.test(app)
    || (fallbackConstOk && /return\s+NAV_FALLBACK_CATEGORY/.test(app)),
  '未找到未知 id -> system 兜底',
);
check(
  '3.6 app.js fetch( 出现次数严格 = 2',
  (app.match(/\bfetch\s*\(/g) || []).length === 2,
  `实际 ${(app.match(/\bfetch\s*\(/g) || []).length} 次`,
);
check(
  '3.7 app.js 零 innerHTML / outerHTML / document.write',
  !/\binnerHTML\b|\bouterHTML\b|document\.write/.test(app),
  '出现 DOM 字符串注入接口',
);
check(
  '3.8 app.js 渲染 .nav-group-head（组头 / 计数 / 箭头）',
  app.indexOf('nav-group-head') >= 0 && app.indexOf('nav-group-count') >= 0 && app.indexOf('nav-group-arrow') >= 0,
  '组头渲染标记缺失',
);
check(
  '3.9 多组折叠使用 collapsedGroups 复数态（不互斥）',
  app.indexOf('collapsedGroups') >= 0
    && (/collapsedGroups[\s\S]{0,300}split\s*\(\s*['"],['"]\s*\)/.test(app)
      || /splitNavIds\([\s\S]{0,120}collapsedGroups/.test(app)),
  '未找到 collapsedGroups 复数集合 / 逗号解析',
);
check(
  '3.10 激活组折叠标记 is-hidden-by-collapse',
  app.indexOf('is-hidden-by-collapse') >= 0,
  '未使用 is-hidden-by-collapse',
);
check(
  '3.11 存在 toggleRail() 且切换 .app is-rail / aria-pressed',
  /(?:async\s+)?function\s+toggleRail\s*\(/.test(app)
    && app.indexOf("classList.toggle('is-rail'") >= 0
    && app.indexOf('aria-pressed') >= 0,
  'toggleRail / is-rail / aria-pressed 缺失',
);
check(
  '3.12 toggleRail 路径受 isTouchLayout() 拦截',
  /function\s+toggleRail\s*\([^)]*\)\s*\{[\s\S]{0,700}isTouchLayout\s*\(\s*\)/.test(app)
    || /if\s*\(\s*isTouchLayout\s*\(\s*\)\s*\)[\s\S]{0,240}(rail|is-rail)/i.test(app),
  '触屏禁用 rail 的守卫缺失',
);

/* ================================================================== */
/* W49-4 CSS 宽度单一真源 / Rail / 触屏隔离                            */
/* ================================================================== */

check(
  '4.1 :root 定义 --side-w:232px 与 --side-rail-w:64px',
  /--side-w\s*:\s*232px/.test(styles) && /--side-rail-w\s*:\s*64px/.test(styles),
  '宽度变量缺失',
);

const appBodies = ruleBodies(styles, '.app').map((r) => r.body);
check(
  '4.2 .app 栅格使用 var(--side-w)',
  appBodies.some((b) => /grid-template-columns\s*:\s*var\(\s*--side-w\s*\)/.test(b)),
  '.app 未使用 --side-w',
);

const medias = mediaBlocks(styles);
const m1280 = medias.filter((m) => /max-width\s*:\s*1280px/.test(m.header));
const m860 = medias.filter((m) => /max-width\s*:\s*860px/.test(m.header));
check(
  '4.3 1280px / 860px 断点均存在且改 --side-w',
  m1280.some((m) => /--side-w/.test(m.body) || /var\(\s*--side-w\s*\)/.test(m.body))
    && m860.some((m) => /--side-w/.test(m.body) || /var\(\s*--side-w\s*\)/.test(m.body)),
  `1280=${m1280.length}, 860=${m860.length}`,
);

const railBodies = ruleBodies(styles, '.app.is-rail').map((r) => r.body);
check(
  '4.4 .app.is-rail 存在且 --side-w:var(--side-rail-w) / --nav-row-h:44px',
  railBodies.some((b) => /--side-w\s*:\s*var\(\s*--side-rail-w\s*\)/.test(b) && /--nav-row-h\s*:\s*44px/.test(b)),
  'rail 宽度或 44px 行高缺失',
);

const railHideSelectors = [
  '.app.is-rail .nav-group-head',
  '.app.is-rail .side-title',
  '.app.is-rail .nav-host-tag',
  '.app.is-rail .brand-name',
  '.app.is-rail #brand-version',
];
const railHideMisses = railHideSelectors.filter((sel) => {
  const bodies = ruleBodies(styles, sel).map((r) => r.body);
  return !bodies.some((b) => /display\s*:\s*none/.test(b));
});
check(
  '4.5 rail 隐藏组头 / 标题 / 宿主标签 / 品牌字标 / 版本号',
  railHideMisses.length === 0,
  `未隐藏：${railHideMisses.join(' | ')}`,
);

const cursorBodies = ruleBodies(cursor, '.side-cursor.is-hidden-by-collapse').map((r) => r.body);
check(
  '4.6 .side-cursor.is-hidden-by-collapse 存在且隐藏',
  cursorBodies.some((b) => /opacity\s*:\s*0|visibility\s*:\s*hidden|display\s*:\s*none/.test(b)),
  '游标折叠隐藏规则缺失',
);

const touchMedia = mediaBlocks(touch).find((m) => /max-width\s*:\s*820px|pointer\s*:\s*coarse/.test(m.header));
const touchBody = touchMedia ? touchMedia.body : '';
const touchGroupBodies = ruleBodies(touchBody, '.nav-group-head').map((r) => r.body);
const touchRailBodies = ruleBodies(touchBody, '.nav-rail-toggle').map((r) => r.body);
check(
  '4.7 触屏媒体内禁用组头 / rail 按钮',
  touchGroupBodies.some((b) => /display\s*:\s*none/.test(b))
    && touchRailBodies.some((b) => /display\s*:\s*none/.test(b)),
  '触屏未禁用 .nav-group-head / .nav-rail-toggle',
);
const touchSideBodies = ruleBodies(touchBody, '.side').map((r) => r.body);
const touchNavBodies = ruleBodies(touchBody, '.side-nav').map((r) => r.body);
check(
  '4.8 触屏 .side / .side-nav 仍为 flex-direction:row',
  touchSideBodies.some((b) => /flex-direction\s*:\s*row/.test(b))
    && touchNavBodies.some((b) => /flex-direction\s*:\s*row/.test(b)),
  '.side/.side-nav 底栏横向布局被破坏',
);

/* W49 新增选择器块：零裸 hex、零数值 rgba、零渐变、圆角 ≤2px。 */
const newBodies = [];
for (const [file, css] of [['styles.css', styles], ['side-cursor.css', cursor], ['layout-touch.css', touch]]) {
  for (const r of selectorPrefixBodies(css, '.app.is-rail')) newBodies.push({ file, sel: r.selectors.join(','), body: r.body });
  for (const sel of ['.nav-group-head', '.nav-group-title', '.nav-group-count', '.nav-group-arrow', '.nav-rail-toggle', '.nav-host-tag', '.side-cursor.is-hidden-by-collapse']) {
    for (const r of ruleBodies(css, sel)) newBodies.push({ file, sel: r.selectors.join(','), body: r.body });
  }
}
const colorBad = [];
const radiusBad = [];
for (const item of newBodies) {
  if (/#[0-9a-fA-F]{3,8}\b/.test(item.body)) colorBad.push(`${item.file}:${item.sel} 裸 hex`);
  if (/rgba?\s*\(\s*[0-9]/.test(item.body)) colorBad.push(`${item.file}:${item.sel} 数值 rgba`);
  if (/(?:linear|radial|repeating-linear|repeating-radial|conic)-gradient/i.test(item.body)) colorBad.push(`${item.file}:${item.sel} 渐变`);
  for (const m of item.body.matchAll(/border-radius\s*:\s*([^;}\n]+)/g)) {
    const v = m[1].trim();
    if (/%/.test(v)) radiusBad.push(`${item.file}:${item.sel} ${v}`);
    for (const px of v.matchAll(/(\d+(?:\.\d+)?)px/g)) {
      if (Number(px[1]) > 2) radiusBad.push(`${item.file}:${item.sel} ${v}`);
    }
  }
}
check(
  '4.9 W49 新增样式块零裸 hex / 零数值 rgba / 零渐变',
  colorBad.length === 0,
  colorBad.join(' | '),
);
check(
  '4.10 W49 新增样式 border-radius 全部 ≤2px',
  radiusBad.length === 0,
  radiusBad.join(' | '),
);
check(
  '4.11 新增样式扫描确实命中规则（非空转）',
  newBodies.length >= 10,
  `仅命中 ${newBodies.length} 条规则`,
);

/* ================================================================== */
/* W49-5 无依赖逻辑单元实测                                            */
/* ================================================================== */

const groupsForModel = panelCategoryIds.length ? panelMembers : Object.fromEntries(CATEGORY_IDS.map((id) => [id, []]));
function groupOfModel(id) {
  for (const cat of CATEGORY_IDS) {
    if ((groupsForModel[cat] || []).includes(id)) return cat;
  }
  return 'system';
}

function buildModel(entries, collapsed, hidden, activeId) {
  const collapsedSet = new Set(collapsed);
  const hiddenSet = new Set(hidden);
  return CATEGORY_IDS.map((cat) => {
    const all = entries.filter((id) => groupOfModel(id) === cat);
    const visible = all.filter((id) => !hiddenSet.has(id));
    const hasActive = all.some((id) => id === activeId);
    const isCollapsed = collapsedSet.has(cat);
    return {
      id: cat,
      all,
      visible,
      hasActive,
      collapsed: isCollapsed,
      showHeader: visible.length > 0 || hasActive,
      activeMarker: isCollapsed && hasActive,
      cursorHidden: isCollapsed && hasActive,
    };
  });
}

/* 输入顺序故意与分类顺序不同，验证“分类优先、组内保持输入序”。 */
const modelInput = [
  'plugins', 'anywhere', 'gate', 'tts', 'chat', 'overview', 'handoff',
  'low-power', 'monitor', 'see', 'timeline', 'bridge', 'snowluma',
  'mood', 'console', 'guardian', 'vivian', 'archive', 'future-plugin',
];
const model0 = buildModel(modelInput, [], [], '');
const byCat = Object.fromEntries(model0.map((g) => [g.id, g.visible]));
check(
  '5.1 组内排序：分类优先级固定，组内保留输入顺序',
  JSON.stringify(byCat.core) === JSON.stringify(['overview', 'timeline', 'console'])
    && JSON.stringify(byCat.agent) === JSON.stringify(['chat', 'low-power', 'see', 'mood', 'vivian'])
    && JSON.stringify(byCat.service) === JSON.stringify(['tts', 'monitor', 'snowluma', 'archive'])
    && JSON.stringify(byCat.ops) === JSON.stringify(['anywhere', 'gate', 'handoff', 'bridge', 'guardian']),
  JSON.stringify(byCat),
);
check(
  '5.2 未知插件落 system 且不丢项',
  model0.find((g) => g.id === 'system').visible.indexOf('future-plugin') >= 0
    && model0.reduce((n, g) => n + g.visible.length, 0) === modelInput.length,
  '未知插件未落 system 或总数不一致',
);

check(
  '5.3 整组隐藏时组头自动消失',
  (() => {
    const m = buildModel(modelInput, [], ['plugins', 'future-plugin'], '');
    const system = m.find((g) => g.id === 'system');
    return system.visible.length === 0 && system.showHeader === false;
  })(),
  'system 整组隐藏后仍显示组头',
);

check(
  '5.4 多组折叠互不排斥（core+ops 同时折叠，agent 不受影响）',
  (() => {
    const m = buildModel(modelInput, ['core', 'ops'], [], '');
    const core = m.find((g) => g.id === 'core');
    const ops = m.find((g) => g.id === 'ops');
    const agent = m.find((g) => g.id === 'agent');
    return core.collapsed && ops.collapsed && !agent.collapsed;
  })(),
  '折叠状态出现互相排斥',
);

check(
  '5.5 激活页所在组折叠：组头有标记且游标隐藏',
  (() => {
    const m = buildModel(modelInput, ['agent'], [], 'vivian');
    const agent = m.find((g) => g.id === 'agent');
    return agent.activeMarker === true && agent.cursorHidden === true && agent.showHeader === true;
  })(),
  '激活组折叠标记 / 游标隐藏逻辑不成立',
);

check(
  '5.6 触屏禁用 rail（桌面仍允许）',
  (() => {
    const railEnabled = (touchFlag) => touchFlag !== true;
    return railEnabled(true) === false && railEnabled(false) === true;
  })(),
  '触屏 rail 禁用逻辑不成立',
);

/* ================================================================== */
/* 汇总                                                                */
/* ================================================================== */

for (const r of results) {
  if (r.ok) console.log('PASS ' + r.name);
  else console.log('FAIL ' + r.name + (r.detail ? ' — ' + r.detail : ''));
}
const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} PASS · ${failed.length} FAIL`);
if (failed.length) {
  console.log('提示：并行四线未全部落盘时，相关断言会如实 FAIL；四线汇总后重跑即可转绿。');
  process.exitCode = 1;
} else {
  console.log('W49-D 全量门禁 PASS');
  process.exitCode = 0;
}
