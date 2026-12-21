#!/usr/bin/env node
/**
 * W53-D · 设置页 + 侧栏自定义分组统一回归（只读）
 *
 * 覆盖报告 §3.6 的 9 条缺口：
 *   1 parseCustomGroups 上限 16（9/16 有效、17 回退 null）
 *   2 navGroups() 空自定义组也输出组头
 *   3 settings 实际类名全部有 CSS 规则
 *   4 .set-nav-row 桌面 4 列 + --ctl-h 统一控件变量
 *   5 M3 .set-switch / .led-switch 轨道同尺寸
 *   6 layout-wide 用 .set-block-* 稳定类名，settings 不再 nth-child(1..7)
 *   7 layout-touch 无 .settings-grid 死选择器，.set-nav-row 显式两行
 *   8 settings toolButton 保留 .tool-btn、7 块类名、busy 禁用、result 按块
 *   9 告警 debounce/排队、DSH 保存贴输入、fetch=0/innerHTML=0
 *
 * 只读源码 + vm 沙箱；不启服务、不联网、不写盘、不改产品代码。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readCode = (rel) => read(rel)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail: detail || '' });
  } catch (error) {
    results.push({ name, ok: false, detail: String(error?.message ?? error) });
  }
}
const must = (cond, msg) => { if (!cond) throw new Error(msg); };
const count = (src, needle) => src.split(needle).length - 1;

/* ---------- CSS 小工具 ---------- */
function cssRules(src) {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of code.matchAll(re)) {
    const selector = m[1].trim().replace(/\s+/g, ' ');
    const body = m[2];
    if (!selector || selector.startsWith('@')) continue;
    rules.push({ selector, body });
  }
  return rules;
}
function ruleFor(rules, selectorText) {
  return rules.find((r) => r.selector.split(',').some((s) => s.trim() === selectorText));
}
function gridTracks(value) {
  // grid-template-columns 是空格分隔的轨道，逗号只在 minmax() 内部；按顶层空白切分。
  let depth = 0;
  let cur = '';
  const parts = [];
  for (const ch of String(value)) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (/\s/.test(ch) && depth === 0) { if (cur.trim()) parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('缺少函数 ' + name);
  const next = src.indexOf('\nfunction ', start + 1);
  return src.slice(start, next < 0 ? src.length : next);
}

/* ---------- 1. parseCustomGroups 上限 16 ---------- */
check('W53-1 parseCustomGroups 上限 16：9 组/16 组有效，17 组回退 null', () => {
  const app = readCode('ui/app.js');
  const fn = extractFn(app, 'parseCustomGroups');
  const sandbox = vm.runInNewContext(`${fn}\n;({ parseCustomGroups });`, {}, { timeout: 5000 });
  const groups = (n) => Array.from({ length: n }, (_, i) => ({ id: 'g-' + i, title: '组' + i, ids: [] }));
  must(sandbox.parseCustomGroups(groups(9))?.length === 9, '9 组必须全量接受');
  must(sandbox.parseCustomGroups(groups(16))?.length === 16, '16 组必须全量接受');
  must(sandbox.parseCustomGroups(groups(17)) === null, '17 组必须整体回退 null');
  const withEmpty = sandbox.parseCustomGroups([{ id: 'empty', title: '空组', ids: [] }]);
  must(withEmpty?.length === 1 && withEmpty[0].ids.length === 0, 'ids:[] 空组必须合法保留');
  return '9/16 接受、17 回退、空 ids 保留';
});

/* ---------- 2. navGroups 空组也出组头 ---------- */
check('W53-2 navGroups() 对空自定义组 entries:[] 也输出组头', () => {
  const app = readCode('ui/app.js');
  const fn = extractFn(app, 'navGroups');
  const entries = [{ id: 'p1' }, { id: 'p2' }];
  const sandbox = vm.runInNewContext(`${fn}\n;({ navGroups });`, {
    navEntries: () => entries,
    isTouchLayout: () => false,
    navCategoryOf: () => 'g1',
    activeNavCategories: () => [{ id: 'g1', title: '一组' }, { id: 'empty', title: '空组' }],
    Map,
  }, { timeout: 5000 });
  const out = sandbox.navGroups();
  must(out.length === 2, '空组必须输出，不能只剩有成员的组');
  const empty = out.find((g) => g.id === 'empty');
  must(empty && empty.title === '空组' && Array.isArray(empty.entries) && empty.entries.length === 0, '空组必须是 entries:[] 的组头');
  return '2 组输出，空组 entries=0';
});

/* ---------- 3. 实际分组类名都有 CSS ---------- */
check('W53-3 settings 实际分组类名全部有 CSS 规则', () => {
  const css = readCode('ui/styles.css');
  const classes = [
    'nav-grp-add', 'nav-grp-act', 'nav-grp-acts', 'nav-grp-rename',
    'set-nav-group', 'set-nav-group-head', 'set-nav-group-title',
    'set-nav-group-count', 'set-nav-rows',
  ];
  const missing = classes.filter((c) => !(new RegExp('\\.' + c + '(?![\\w-])[^{}]*\\{').test(css)));
  must(missing.length === 0, '缺 CSS 规则的类名：' + missing.join(', '));
  return classes.length + ' 个类名全部命中规则';
});

/* ---------- 4. set-nav-row 4 列 + --ctl-h ---------- */
check('W53-4 .set-nav-row 桌面 4 列网格，且存在 --ctl-h 统一控件变量', () => {
  const css = readCode('ui/styles.css');
  const rules = cssRules(css);
  const base = ruleFor(rules, '.set-nav-row');
  must(base, '缺少 .set-nav-row 规则');
  const tracks = /grid-template-columns:\s*([^;]+);/.exec(base.body);
  must(tracks, '.set-nav-row 必须是 grid 并声明列');
  must(gridTracks(tracks[1]).length === 4, '.set-nav-row 必须是 4 列（handle/main/select/switch），实得 ' + tracks[1]);
  must(/--ctl-h\s*:/.test(css), '缺少 --ctl-h 统一控件高度变量');
  return '4 列：' + tracks[1].trim();
});

/* ---------- 5. M3 开关同尺寸 ---------- */
check('W53-5 M3 下 .set-switch 与 .led-switch 轨道尺寸一致', () => {
  const css = readCode('ui/m3.css');
  const rules = cssRules(css);
  const track = (name) => rules.find((r) => r.selector.includes('.' + name) && /\bwidth\s*:\s*[^;]+;/.test(r.body) && /\bheight\s*:\s*[^;]+;/.test(r.body));
  const setRule = track('set-switch');
  const ledRule = track('led-switch');
  must(setRule, 'M3 缺少 .set-switch 轨道尺寸规则');
  must(ledRule, 'M3 缺少 .led-switch 轨道尺寸规则');
  const wh = (r) => {
    const w = /width\s*:\s*([^;]+);/.exec(r.body)[1].trim();
    const h = /height\s*:\s*([^;]+);/.exec(r.body)[1].trim();
    return w + '/' + h;
  };
  must(wh(setRule) === wh(ledRule), '.set-switch 与 .led-switch 轨道不同：' + wh(setRule) + ' vs ' + wh(ledRule));
  return '双开关同轨：' + wh(setRule);
});

/* ---------- 6. layout-wide 稳定类名 ---------- */
check('W53-6 layout-wide 用 .set-block-* 稳定类名，settings 不再 nth-child(1..7)', () => {
  const wide = readCode('ui/layout-wide.css');
  const blocks = new Set([...wide.matchAll(/set-block-([a-z0-9-]+)/g)].map((m) => m[1]));
  must(blocks.size >= 7, 'set-block-* 至少 7 块，实得 ' + blocks.size);
  must(blocks.has('service'), '必须包含 set-block-service');
  must(!/#app\[data-view="settings"\][^{]*nth-child\([1-7]\)/.test(wide), 'settings 块布局不得再依赖 nth-child(1..7)');
  return '7 块类名：' + [...blocks].slice(0, 8).join('/');
});

/* ---------- 7. layout-touch 死选择器 + 两行 ---------- */
check('W53-7 layout-touch 无 .settings-grid 死选择器，.set-nav-row 显式两行', () => {
  const touch = readCode('ui/layout-touch.css');
  must(!/\.settings-grid(?![a-zA-Z0-9_-])/.test(touch), '.settings-grid 是死选择器，必须删除');
  const rules = cssRules(touch);
  const row = rules.find((r) => r.selector.includes('.set-nav-row') && /grid-template-areas/.test(r.body));
  must(row, '触屏 .set-nav-row 缺少 grid-template-areas 两行布局');
  const areas = /grid-template-areas:\s*([^;]+);/.exec(row.body)[1];
  const rows = [...areas.matchAll(/"([^"]+)"/g)].map((m) => m[1].trim());
  must(rows.length === 2, '触屏 .set-nav-row 必须显式两行，实得 ' + rows.length);
  must(rows[0].split(/\s+/).length === 3 && rows[1].split(/\s+/).length === 3, '两行都必须是 3 区（handle/main|select/switch）');
  return rows.join(' / ');
});

/* ---------- 8. settings 面板结构与 busy/result ---------- */
check('W53-8 toolButton 保留 .tool-btn、7 块类名、S.busy 禁用、result 按块', () => {
  const src = readCode('plugins/_shared/settings-panel.js');
  const tool = extractFn(src, 'toolButton');
  must(/'tool-btn\s*'\s*\+\s*' '\s*\+\s*cls|'tool-btn '\s*\+\s*cls|cls\s*\+\s*' '+'"'"'tool-btn/.test(tool), 'toolButton 必须把 .tool-btn 与专用类同时保留（不能 cls || tool-btn）');

  const blocks = new Set([...src.matchAll(/set-block-([a-z0-9-]+)/g)].map((m) => m[1]));
  must(blocks.size >= 7, 'settings-panel 至少 7 个 set-block-* 类名，实得 ' + blocks.size);
  must(blocks.has('service'), '必须包含 set-block-service');

  const nav = extractFn(src, 'buildNavControlBlock');
  must(/S\.busy/.test(nav), '导航块未处理 S.busy');
  must(count(nav, 'aria-disabled') >= 6, 'S.busy 必须同步到分组控件 aria-disabled（至少 6 处），实得 ' + count(nav, 'aria-disabled'));
  const css = readCode('ui/styles.css');
  must(/\.nav-grp-act\[aria-disabled="true"\]/.test(css), '缺少 .nav-grp-act[aria-disabled="true"] 视觉态');

  must(count(src, 'addBlockResult(') >= 2, '必须用 addBlockResult 给每个块建独立 .setting-result');
  must(count(src, 'S.resultEls[') >= 2, '必须按块键取 S.resultEls[blockKey]');
  must(/S\.resultEls\s*=\s*\{\}/.test(src), 'S.resultEls 必须是按块对象');
  return blocks.size + ' 块 / busy aria≥6 / result 按块';
});

/* ---------- 9. 告警排队 + DSH 保存贴输入 + 红线 ---------- */
check('W53-9 告警 debounce/排队、DSH 保存贴输入、fetch=0/innerHTML=0', () => {
  const src = readCode('plugins/_shared/settings-panel.js');
  const alert = extractFn(src, 'buildAlertBlock');
  must(/debounce|queue|pending|coalesce|setTimeout/.test(alert), '告警复选框缺少 debounce/排队逻辑');

  const dsh = extractFn(src, 'buildDshWebRow');
  const inputAt = dsh.indexOf('input');
  const saveAt = dsh.search(/保存|set-save/);
  must(inputAt >= 0, 'DSH 行缺少 URL 输入框');
  must(saveAt > inputAt, 'DSH 保存按钮必须贴在输入框之后（同一行内），不能只挂块头');
  must(/保存|set-save/.test(dsh), 'DSH 行缺少保存按钮');

  must(count(src, 'fetch(') === 0, 'settings-panel.js 必须零 fetch(');
  must(count(src, 'innerHTML') === 0, 'settings-panel.js 必须零 innerHTML');
  return 'alert queue + DSH 行内保存 + zero fetch/innerHTML';
});

for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
}
const fail = results.filter((r) => !r.ok).length;
console.log(`\nW53 合计 ${results.length} 项：PASS ${results.length - fail}，FAIL ${fail}`);
process.exit(fail > 0 ? 1 : 0);
