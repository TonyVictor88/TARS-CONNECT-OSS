#!/usr/bin/env node
/**
 * W50-D 门禁：自定义分组（nav.groups）严格校验、NASA/OLED 图标与收拢箭头方向、
 * 设置面板分组 CRUD、CSS/触屏红线。
 *
 * 纯 Node ESM；只读工作区源码，不启动服务、不写盘、不访问网络。
 * 判据：全部 PASS 退出码 0；任一 FAIL 退出码 1。
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'ui', 'app.js');
const STYLES = path.join(ROOT, 'ui', 'styles.css');
const TOUCH = path.join(ROOT, 'ui', 'layout-touch.css');
const PANEL = path.join(ROOT, 'plugins', '_shared', 'settings-panel.js');
const CONFIG = path.join(ROOT, 'server', 'config.ts');
const SETTINGS = path.join(ROOT, 'server', 'routes', 'settings.ts');

const results = [];
let passCount = 0;

function check(name, ok, detail = '') {
  const pass = !!ok;
  results.push({ name, pass, detail });
  if (pass) passCount += 1;
  const tail = detail ? ' · ' + String(detail).replace(/\s+/g, ' ').slice(0, 240) : '';
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${tail}`);
  return pass;
}

function checkEqual(name, actual, expected) {
  return check(name, Object.is(actual, expected), `got=${String(actual)} want=${String(expected)}`);
}

function readText(file, label) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    check(`读取 ${label}`, text.length > 0, `${text.length} bytes`);
    return text;
  } catch (err) {
    check(`读取 ${label}`, false, err && err.message);
    return '';
  }
}

function stripBlockComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '');
}

function stripAllComments(src) {
  return stripBlockComments(src).replace(/(^|[ \t])\/\/[^\n]*/g, '$1');
}

function balancedSlice(src, start) {
  const pairs = { '{': '}', '[': ']', '(': ')' };
  const open = src[start];
  const close = pairs[open];
  if (!close) return null;
  let depth = 0;
  let quote = null;
  let escaping = false;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (escaping) { escaping = false; continue; }
      if (ch === '\\') { escaping = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) return null;
      i = end + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i + 2);
      if (end < 0) return src.slice(start);
      i = end - 1;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

function declarationBlock(src, name, expectedOpen) {
  const clean = stripBlockComments(src);
  const re = new RegExp(`(?:^|\\n)\\s*(?:const|let|var)\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  const match = re.exec(clean);
  if (!match) return null;
  let start = match.index + match[0].length;
  while (start < clean.length && /\s/.test(clean[start])) start += 1;
  if (clean[start] !== expectedOpen) return null;
  return balancedSlice(clean, start);
}

function functionBlock(src, name) {
  const clean = stripBlockComments(src);
  const re = new RegExp(`(?:async\\s+)?function\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`);
  const match = re.exec(clean);
  if (!match) return null;
  const bodyStart = clean.indexOf('{', match.index + match[0].length);
  if (bodyStart < 0) return null;
  return balancedSlice(clean, bodyStart);
}

function functionSource(src, name) {
  const clean = stripBlockComments(src);
  const re = new RegExp(`(?:async\\s+)?function\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`);
  const match = re.exec(clean);
  if (!match) return null;
  const bodyStart = clean.indexOf('{', match.index + match[0].length);
  if (bodyStart < 0) return null;
  const body = balancedSlice(clean, bodyStart);
  if (!body) return null;
  return clean.slice(match.index, bodyStart + body.length);
}

function evalLiteral(block, label) {
  try {
    return vm.runInNewContext(`(${block})`, Object.create(null), { timeout: 1000 });
  } catch (err) {
    check(`解析 ${label}`, false, err && err.message);
    return null;
  }
}

function ruleBodies(css, selector) {
  const bodies = [];
  let from = 0;
  const target = selector.trim();
  while (from < css.length) {
    const at = css.indexOf(target, from);
    if (at < 0) break;
    const brace = css.indexOf('{', at + target.length);
    if (brace < 0) break;
    let depth = 1;
    let i = brace + 1;
    let quote = null;
    for (; i < css.length; i += 1) {
      const ch = css[i];
      if (quote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    bodies.push(css.slice(brace + 1, i));
    from = i + 1;
  }
  return bodies;
}

function hasAnyBody(bodies, regex) {
  return bodies.some((body) => regex.test(body));
}

function pxValues(body, prop) {
  const out = [];
  const re = new RegExp(`${prop}\\s*:\\s*([^;}]+)`, 'g');
  let m;
  while ((m = re.exec(body))) {
    const nums = [...m[1].matchAll(/(-?\d+(?:\.\d+)?)\s*px/g)].map((x) => Number(x[1]));
    out.push(...nums);
  }
  return out;
}

function maxPx(bodies, prop) {
  const vals = bodies.flatMap((body) => pxValues(body, prop));
  return vals.length ? Math.max(...vals) : null;
}

function colorViolations(text) {
  const out = [];
  if (/#[0-9a-fA-F]{3,8}\b/.test(text)) out.push('裸 hex');
  if (/rgba?\(\s*\d/.test(text)) out.push('数值 rgba');
  if (/(?:linear|radial|conic)-gradient\s*\(/i.test(text)) out.push('渐变');
  for (const m of text.matchAll(/border-radius\s*:\s*([^;}]+)/g)) {
    const value = m[1].trim();
    for (const n of value.matchAll(/(-?\d+(?:\.\d+)?)\s*px/g)) {
      if (Number(n[1]) > 2) out.push('圆角>2px:' + n[0]);
    }
    if (/(^|\s)(?:50|100)%/.test(value) || /\b999px\b/.test(value)) out.push('圆角过大:' + value);
  }
  return [...new Set(out)];
}

/* ---------------------------------------------------------------------------
 * W50-1 后端 nav.groups Schema 与严格校验
 * ------------------------------------------------------------------------- */

const appSrc = readText(APP, 'ui/app.js');
const stylesSrc = readText(STYLES, 'ui/styles.css');
const touchSrc = readText(TOUCH, 'ui/layout-touch.css');
const panelSrc = readText(PANEL, 'plugins/_shared/settings-panel.js');
const settingsSrc = readText(SETTINGS, 'server/routes/settings.ts');

let configModule = null;
try {
  configModule = await import(pathToFileURL(CONFIG).href);
  check('导入 server/config.ts', true);
} catch (err) {
  check('导入 server/config.ts', false, err && err.message);
}

let navGroupsEntry = null;
if (configModule && configModule.SETTINGS_SCHEMA) {
  navGroupsEntry = configModule.SETTINGS_SCHEMA['nav.groups'] || null;
}
check('SETTINGS_SCHEMA[nav.groups] 存在', !!navGroupsEntry, navGroupsEntry ? JSON.stringify(navGroupsEntry) : 'missing');
checkEqual('nav.groups.default = 空串', navGroupsEntry ? navGroupsEntry.default : null, '');
checkEqual('nav.groups.type = string', navGroupsEntry ? navGroupsEntry.type : null, 'string');
checkEqual('nav.groups.navGroups = true', navGroupsEntry ? navGroupsEntry.navGroups : null, true);

try {
  await import(pathToFileURL(SETTINGS).href);
  check('导入 server/routes/settings.ts', true);
} catch (err) {
  check('导入 server/routes/settings.ts', false, err && err.message);
}

check('settings.ts 含 isValidNavGroupsJson', settingsSrc.includes('function isValidNavGroupsJson'));
check('valueMatches 走 navGroups 专属分支', /entry\.navGroups\s*===\s*true[\s\S]{0,180}isValidNavGroupsJson\s*\(v\)/.test(settingsSrc));
check('navGroups 校验限制 4096 字符', /v\.length\s*>\s*4096/.test(settingsSrc));
check('navGroups 校验限制 1–16 组', /arr\.length\s*<\s*1\s*\|\|\s*arr\.length\s*>\s*16/.test(settingsSrc));
check('navGroups 校验页面成员全局互斥', /pageSeen\.has\(pid\)/.test(settingsSrc));

let validateNavGroups = null;
try {
  const isPlainSrc = functionSource(settingsSrc, 'isPlainObject');
  const validatorSrc = functionSource(settingsSrc, 'isValidNavGroupsJson');
  if (!isPlainSrc || !validatorSrc) throw new Error('函数抽取失败');
  const js = `${stripTypeScriptTypes(isPlainSrc, { mode: 'strip' })}\n${stripTypeScriptTypes(validatorSrc, { mode: 'strip' })}\n;globalThis.__w50Validate = isValidNavGroupsJson;`;
  const sandbox = Object.create(null);
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox, { timeout: 1000 });
  validateNavGroups = sandbox.__w50Validate;
  check('沙箱装载 isValidNavGroupsJson', typeof validateNavGroups === 'function');
} catch (err) {
  check('沙箱装载 isValidNavGroupsJson', false, err && err.message);
}

const validGroupsJson = JSON.stringify([{ id: 'custom-1', title: '常用驾驶舱', ids: ['overview', 'console'] }]);
const g = (id, title, ids) => ({ id, title, ids });

const validatorCases = [
  ['空串放行（恢复默认）', '', true],
  ['合法 custom-1 放行', validGroupsJson, true],
  ['恰好 4096 字符放行', validGroupsJson.padEnd(4096, ' '), true],
  ['超 4096 字符拒绝', validGroupsJson.padEnd(4097, ' '), false],
  ['坏 JSON 拒绝', '{', false],
  ['非字符串拒绝', 42, false],
  ['空数组拒绝', '[]', false],
  ['非对象成员拒绝', '[null]', false],
  ['组重复 id 拒绝', JSON.stringify([g('dup', '甲', ['overview']), g('dup', '乙', ['console'])]) , false],
  ['成员跨组重复拒绝', JSON.stringify([g('a', '甲', ['see']), g('b', '乙', ['see'])]) , false],
  ['标题空拒绝', JSON.stringify([g('a', '   ', ['overview'])]) , false],
  ['标题带控制字符拒绝', JSON.stringify([g('a', 'A\u0001B', ['overview'])]) , false],
  ['标题超 24 字拒绝', JSON.stringify([g('a', 'x'.repeat(25), ['overview'])]) , false],
  ['组 id 非法字符拒绝', JSON.stringify([g('Custom_1', '甲', ['overview'])]) , false],
  ['页面 id 非法字符拒绝', JSON.stringify([g('a', '甲', ['Overview'])]) , false],
  ['超过 16 组拒绝', JSON.stringify(Array.from({ length: 17 }, (_, i) => g(`g${i}`, `组${i}`, [`p${i}`]))) , false],
  ['单组超过 64 成员拒绝', JSON.stringify([g('a', '甲', Array.from({ length: 65 }, (_, i) => `p${i}`))]) , false],
];

for (const [label, value, expected] of validatorCases) {
  const actual = typeof validateNavGroups === 'function' ? validateNavGroups(value) : undefined;
  checkEqual(`nav.groups 边界 · ${label}`, actual, expected);
}

/* ---------------------------------------------------------------------------
 * W50-2 收拢箭头方向 + 19 项 NASA/OLED 专属图标
 * ------------------------------------------------------------------------- */

const ICONS_BLOCK = declarationBlock(appSrc, 'ICONS', '{');
let ICONS = null;
if (ICONS_BLOCK) {
  ICONS = evalLiteral(ICONS_BLOCK, 'ICONS');
  if (ICONS) check('解析 ICONS 图标表', true, Object.keys(ICONS).length + ' keys');
} else {
  check('解析 ICONS 图标表', false, '未找到 const ICONS = {...}');
}

const SIDE_MODULE_IDS = [
  'overview', 'console', 'timeline', 'vivian', 'low-power', 'snowluma', 'mood', 'archive', 'chat',
  'see', 'gate', 'tts', 'monitor', 'guardian', 'bridge', 'handoff', 'anywhere', 'plugins',
];
const REQUIRED_ICON_IDS = [...SIDE_MODULE_IDS, 'contract'];

if (ICONS) {
  const railText = (ICONS.rail || []).join(' ');
  check('ICONS.rail 存在', Array.isArray(ICONS.rail) && ICONS.rail.length > 0);
  check('ICONS.rail 箭头指向左侧 L5.5 8', /(?:L)?5\.5\s+8/.test(railText), railText);
  check('ICONS.rail 不再使用右指旧路径', !railText.includes('M11 5 L14 8 L11 11'), railText);
  check('ICONS.rail 有左侧停靠线', /M2\.5\s+2\.5\s+V13\.5/.test(railText), railText);
  check('ICONS.chevron 存在', Array.isArray(ICONS.chevron) && ICONS.chevron.length > 0);

  const missing = REQUIRED_ICON_IDS.filter((id) => !Array.isArray(ICONS[id]) || ICONS[id].length === 0);
  check('18 侧栏模块 + contract 均有独立图标键', missing.length === 0, missing.join(','));
  const serialized = REQUIRED_ICON_IDS.map((id) => JSON.stringify(ICONS[id] || []));
  check('19 项图标 path 集合互不相同', new Set(serialized).size === REQUIRED_ICON_IDS.length,
    `unique=${new Set(serialized).size}/${REQUIRED_ICON_IDS.length}`);
  check('rail / chevron 与 19 项图标不重复', new Set([...serialized, JSON.stringify(ICONS.rail), JSON.stringify(ICONS.chevron)]).size === REQUIRED_ICON_IDS.length + 2);
} else {
  check('ICONS.rail 存在', false, 'ICONS 未解析');
  check('ICONS.chevron 存在', false, 'ICONS 未解析');
  check('18 侧栏模块 + contract 均有独立图标键', false, 'ICONS 未解析');
  check('19 项图标 path 集合互不相同', false, 'ICONS 未解析');
}

const iconSvgBody = functionBlock(appSrc, 'iconSvg');
check('iconSvg 使用精细线宽 1.25', !!iconSvgBody && /stroke-width['",\s]+1\.25/.test(iconSvgBody));
check('iconSvg 保持 fill=none', !!iconSvgBody && /fill['",\s]+none/.test(iconSvgBody));
check('iconSvg 保持 stroke-linecap=square', !!iconSvgBody && /stroke-linecap['",\s]+square/.test(iconSvgBody));
check('iconSvg 保持 stroke-linejoin=miter', !!iconSvgBody && /stroke-linejoin['",\s]+miter/.test(iconSvgBody));
check('iconSvg 保持 16×16 viewBox', !!iconSvgBody && /viewBox['",\s]+0 0 16 16/.test(iconSvgBody));

const navIconKeyBody = functionBlock(appSrc, 'navIconKey');
check('navIconKey 优先使用 ICONS[m.id]', !!navIconKeyBody && /ICONS\[m\.id\]/.test(navIconKeyBody) && /return m\.id/.test(navIconKeyBody));
check('buildNavButton 走 navIconKey', /function buildNavButton[\s\S]*?iconSvg\(navIconKey\(m\)\)/.test(appSrc));

const buildGroupHeadBody = functionBlock(appSrc, 'buildGroupHead');
check('buildGroupHead 使用 chevron SVG', !!buildGroupHeadBody && /iconSvg\('chevron'\)/.test(buildGroupHeadBody));
check('buildGroupHead 不再使用 ▸/▾ 文本箭头', !!buildGroupHeadBody && !/[▸▾]/.test(buildGroupHeadBody));

/* ---------------------------------------------------------------------------
 * W50-3 自定义分组消费 + 设置面板 CRUD + 无依赖沙箱
 * ------------------------------------------------------------------------- */

check('app.js 声明 tars.nav.groups localStorage 键', /NAV_GROUPS_LS_KEY\s*=\s*'tars\.nav\.groups'/.test(appSrc));
check('navPrefs 含 customGroups', /navPrefs\s*=\s*\{[\s\S]*?customGroups\s*:/.test(appSrc));
check('app.js 含 parseCustomGroups 解析器', /function parseCustomGroups\s*\(/.test(appSrc) && /JSON\.parse/.test(appSrc));
check('app.js 服务端缺键时读 localStorage 分组', /function readNavLocalGroupsDef[\s\S]*?NAV_GROUPS_LS_KEY/.test(appSrc));
check('app.js 解析 settings[nav.groups]', /s\['nav\.groups'\]|settings\['nav\.groups'\]/.test(appSrc));
check('app.js 含 activeNavCategories()', /function activeNavCategories\s*\(/.test(appSrc));
check('navCategoryOf 支持自定义组顺序', /function navCategoryOf[\s\S]*?customGroups/.test(appSrc));
check('未映射页面回落最后一个自定义组', /return custom\[custom\.length\s*-\s*1\]\.id/.test(appSrc));
check('currentNavStructureSig 纳入自定义分组', /function currentNavStructureSig[\s\S]*?customGroups/.test(appSrc));
checkEqual('app.js fetch( 字数严格 = 2', (appSrc.match(/fetch\(/g) || []).length, 2);
checkEqual('app.js innerHTML/outerHTML/document.write = 0', (appSrc.match(/innerHTML|outerHTML|document\.write/g) || []).length, 0);

check('settings-panel 含 .nav-grp-toolbar', panelSrc.includes('nav-grp-toolbar'));
check('settings-panel 含 .nav-grp-select 跨组下拉', panelSrc.includes('nav-grp-select'));
check('settings-panel 含新建分组', panelSrc.includes('新建分组') && /function addGroup\s*\(/.test(panelSrc));
check('settings-panel 含重命名', panelSrc.includes('重命名') && /function startRename\s*\(/.test(panelSrc));
check('settings-panel 含组序调整', panelSrc.includes('上移组') && panelSrc.includes('下移组') && /function moveGroup\s*\(/.test(panelSrc));
check('settings-panel 含删组退回', panelSrc.includes('删除分组') && /fallback\.ids\.push/.test(panelSrc));
check('settings-panel 最后一组禁删', /groupsState\.length\s*<=\s*1/.test(panelSrc));
check('settings-panel 未映射页面自动补到 system/末组', /function ensureCoverage[\s\S]*?system[\s\S]*?groupsState\.length\s*-\s*1/.test(panelSrc));
check('settings-panel 恢复默认清空 nav.groups', /patch\['nav\.groups'\]\s*=\s*''/.test(panelSrc) && /'nav\.groups'\s*:\s*''/.test(panelSrc));
checkEqual('settings-panel fetch( = 0', (panelSrc.match(/fetch\(/g) || []).length, 0);
checkEqual('settings-panel innerHTML/outerHTML/document.write = 0', (panelSrc.match(/innerHTML|outerHTML|document\.write/g) || []).length, 0);

/* 无依赖沙箱：完全按服务端/面板契约复现分组移动、删组回落、未知页兜底。 */
const SANDBOX_ENTRIES = [...SIDE_MODULE_IDS, 'settings', 'contract'];
function cloneGroups(list) {
  return list.map((item) => ({ id: item.id, title: item.title, ids: [...item.ids] }));
}
function movePage(groups, pageId, targetId) {
  groups.forEach((item) => { item.ids = item.ids.filter((id) => id !== pageId); });
  const target = groups.find((item) => item.id === targetId);
  if (target) target.ids.push(pageId);
}
function fallbackIndex(groups, deletingId) {
  let idx = groups.findIndex((item) => item.id === 'system' && item.id !== deletingId);
  if (idx < 0) idx = groups.length - 1;
  return idx;
}
function deleteGroupSandbox(groups, groupId) {
  if (groups.length <= 1) return groups;
  const idx = groups.findIndex((item) => item.id === groupId);
  if (idx < 0) return groups;
  const target = groups[idx];
  let fb = fallbackIndex(groups, groupId);
  if (fb === idx) fb = idx === 0 ? 1 : 0;
  const fallback = groups[fb];
  target.ids.forEach((id) => fallback.ids.push(id));
  groups.splice(idx, 1);
  return groups;
}
function ensureCoverageSandbox(groups, entries) {
  const known = new Set(entries);
  groups.forEach((item) => { item.ids = item.ids.filter((id) => known.has(id)); });
  const covered = new Set(groups.flatMap((item) => item.ids));
  entries.forEach((id) => {
    if (covered.has(id)) return;
    let idx = groups.findIndex((item) => item.id === 'system');
    if (idx < 0) idx = groups.length - 1;
    groups[idx].ids.push(id);
    covered.add(id);
  });
  return groups;
}

const sandboxGroups = cloneGroups([
  { id: 'core', title: '总览与日常', ids: ['overview', 'console', 'timeline'] },
  { id: 'agent', title: '智能体与陪伴', ids: ['vivian', 'low-power', 'mood', 'chat', 'see'] },
  { id: 'service', title: '服务接入', ids: ['snowluma', 'archive', 'tts', 'monitor'] },
  { id: 'ops', title: '运维与切换', ids: ['gate', 'guardian', 'bridge', 'handoff', 'anywhere'] },
  { id: 'system', title: '插件与系统', ids: ['settings', 'contract'] },
]);
sandboxGroups.push({ id: 'custom-watch', title: '自定义监看', ids: [] });
movePage(sandboxGroups, 'see', 'custom-watch');
movePage(sandboxGroups, 'monitor', 'custom-watch');
ensureCoverageSandbox(sandboxGroups, SANDBOX_ENTRIES);

const watch = sandboxGroups.find((item) => item.id === 'custom-watch');
check('沙箱 · see/monitor 已移入 custom-watch', !!watch && watch.ids.includes('see') && watch.ids.includes('monitor'));
check('沙箱 · 移动后无跨组重复', SANDBOX_ENTRIES.every((id) => sandboxGroups.filter((item) => item.ids.includes(id)).length === 1));

deleteGroupSandbox(sandboxGroups, 'custom-watch');
ensureCoverageSandbox(sandboxGroups, SANDBOX_ENTRIES);
check('沙箱 · 删组后 custom-watch 不存在', !sandboxGroups.some((item) => item.id === 'custom-watch'));
const systemAfterDelete = sandboxGroups.find((item) => item.id === 'system');
check('沙箱 · 删组成员归回兜底组 system', !!systemAfterDelete && systemAfterDelete.ids.includes('see') && systemAfterDelete.ids.includes('monitor'));
check('沙箱 · 删组后所有页面仍唯一覆盖', SANDBOX_ENTRIES.every((id) => sandboxGroups.filter((item) => item.ids.includes(id)).length === 1));

const withUnknown = [...SANDBOX_ENTRIES, 'foo-plugin'];
ensureCoverageSandbox(sandboxGroups, withUnknown);
const systemAfterUnknown = sandboxGroups.find((item) => item.id === 'system');
check('沙箱 · 未知插件 foo-plugin 自动落 system', !!systemAfterUnknown && systemAfterUnknown.ids.includes('foo-plugin'));
check('沙箱 · 未知插件加入后无页面丢失', withUnknown.every((id) => sandboxGroups.some((item) => item.ids.includes(id))));

/* ---------------------------------------------------------------------------
 * W50-4 CSS / 触屏红线
 * ------------------------------------------------------------------------- */

const stylesNoComments = stripAllComments(stylesSrc);
const touchNoComments = stripAllComments(touchSrc);

const railRules = ruleBodies(stylesNoComments, '.app.is-rail .nav-rail-toggle svg');
check('.app.is-rail .nav-rail-toggle svg 旋转 180deg', hasAnyBody(railRules, /rotate\(\s*180deg\s*\)/));

const arrowRules = ruleBodies(stylesNoComments, '.nav-group-head[aria-expanded="false"] .nav-group-arrow svg');
check('折叠态 chevron 旋转 -90deg', hasAnyBody(arrowRules, /rotate\(\s*-90deg\s*\)/));

const sideSvgRules = ruleBodies(stylesNoComments, '.side-item svg');
const sideW = maxPx(sideSvgRules, 'width');
const sideH = maxPx(sideSvgRules, 'height');
check('.side-item svg 尺寸 >= 14px', sideW != null && sideH != null && sideW >= 14 && sideH >= 14, `w=${sideW} h=${sideH}`);

check('styles.css 含 .nav-grp-toolbar 规则', ruleBodies(stylesNoComments, '.nav-grp-toolbar').length > 0);
check('styles.css 含 .nav-grp-select 规则', ruleBodies(stylesNoComments, '.nav-grp-select').length > 0);

/* 只扫 W50 新增样式块与 W50 修改的图标/箭头规则，避开 §1 设计 token 基线。 */
const w50Start = stylesSrc.indexOf('W50 自定义分组管理控件');
const w50End = stylesSrc.indexOf('§29', w50Start);
const w50NewBlock = w50Start >= 0 && w50End > w50Start ? stripAllComments(stylesSrc.slice(w50Start, w50End)) : '';
const w50IconBodies = [
  ...railRules,
  ...ruleBodies(stylesNoComments, '.nav-rail-toggle svg'),
  ...ruleBodies(stylesNoComments, '.nav-group-arrow'),
  ...ruleBodies(stylesNoComments, '.nav-group-arrow svg'),
  ...arrowRules,
  ...sideSvgRules,
  ...ruleBodies(stylesNoComments, '.app.is-rail .side-item svg'),
  ...ruleBodies(stylesNoComments, '.side-item:not(.is-active):hover svg'),
].join('\n');
const scandText = w50NewBlock + '\n' + w50IconBodies;
check('W50 新样式块已定位', w50NewBlock.length > 0, `${w50NewBlock.length} chars`);
check('W50 CSS 零裸 hex', !/#[0-9a-fA-F]{3,8}\b/.test(scandText));
check('W50 CSS 零数值 rgba', !/rgba?\(\s*\d/.test(scandText));
check('W50 CSS 零渐变', !/(?:linear|radial|conic)-gradient\s*\(/i.test(scandText));
const w50ColorBad = colorViolations(scandText);
check('W50 CSS 圆角 <= 2px 且无其他色值红线', w50ColorBad.length === 0, w50ColorBad.join(' / '));

const touchToolbarRules = ruleBodies(touchNoComments, '.nav-grp-toolbar');
const touchSelectRules = ruleBodies(touchNoComments, '.nav-grp-select');
check('触屏 .nav-grp-toolbar 热区 >= 44px', hasAnyBody(touchToolbarRules, /min-height\s*:\s*44px/));
check('触屏 .nav-grp-select 热区 >= 44px', hasAnyBody(touchSelectRules, /min-height\s*:\s*44px/));
check('触屏 .nav-group-head 隐藏', hasAnyBody(ruleBodies(touchNoComments, '.nav-group-head'), /display\s*:\s*none/));
check('触屏 .nav-rail-toggle 隐藏', hasAnyBody(ruleBodies(touchNoComments, '.nav-rail-toggle'), /display\s*:\s*none/));
check('触屏 .side 保持横向底栏', hasAnyBody(ruleBodies(touchNoComments, '.side'), /flex-direction\s*:\s*row/));
check('触屏 .side-nav 保持横向底栏', hasAnyBody(ruleBodies(touchNoComments, '.side-nav'), /flex-direction\s*:\s*row/));

/* ---------------------------------------------------------------------------
 * 汇总
 * ------------------------------------------------------------------------- */

const total = results.length;
const failed = results.filter((item) => !item.pass);
console.log('');
if (failed.length === 0) {
  console.log(`W50-D PASS ${passCount}/${total}`);
  process.exit(0);
} else {
  console.log(`W50-D FAIL ${passCount}/${total}`);
  for (const item of failed) console.log(`  - ${item.name}${item.detail ? ' · ' + item.detail : ''}`);
  process.exit(1);
}
