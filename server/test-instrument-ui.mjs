/* W215 · 纯框态 1px 主题分割线（零阴影 + 块间单像素横线 + 栏间单像素竖线）样式门禁
 *
 * 校验对象：ui/styles.css 末尾的 W189-BEGIN..W189-END 区块（W215 定稿，原样落盘）。
 *
 * 口径（卡面硬性要求）：
 *   1. 零阴影纪律：区块内 box-shadow / text-shadow 只准 `none`，禁止任何带模糊半径的值
 *      （全页上千节点重光栅化是拖动/缩放掉帧的根因）；
 *   2. 1px 单像素主题分割线：`.blocks > .block ~ .block::before` 为 1px 横线、色走 `--wf-hairline-block`；
 *      `.see-obs-docks` 三栏之间为 1px 竖线；
 *   3. 保留：纯框态 --text 向白 25% 混色、--line-strong: var(--wf-hairline)、.page-head/.side 去线、
 *      浮层 var(--bg) 保底、.inverse 保活、html[data-motion='off'] 动效归零；
 *   4. 零排版侵入与特效：0 font-family / 0 font-weight / 0 border-radius / 0 gradient( /
 *      0 backdrop-filter / 0 @keyframes / 0 裸 #hex / 0 数值 rgba()。
 *
 * 跑法：node server/test-instrument-ui.mjs
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const stylesPath = join(here, '..', 'ui', 'styles.css');
const css = readFileSync(stylesPath, 'utf8');

const BEGIN = '/* ===================== W189-BEGIN';
const END = '/* ===================== W189-END';

let pass = 0;
const fails = [];
function check(label, ok) {
  if (ok) {
    pass += 1;
    console.log('PASS · ' + label);
  } else {
    fails.push(label);
    console.log('FAIL · ' + label);
  }
}

function count(text, re) {
  const m = text.match(re);
  return m ? m.length : 0;
}

/* 注释按换行摊平，避免注释里的字样误伤统计 */
function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, ' '));
}

/* ---------- 区块切取 ---------- */
const beginIdx = css.indexOf(BEGIN);
const endIdx = css.indexOf(END);

check('0.1 styles.css 含 W189-BEGIN 区块', beginIdx >= 0);
check('0.2 styles.css 含 W189-END 收尾', endIdx > beginIdx);
check('0.3 区块唯一（未重复追加）', count(css, /\/\* =+ W189-BEGIN/g) === 1);

let blockRaw = '';
let block = '';
if (beginIdx >= 0 && endIdx > beginIdx) {
  const closeIdx = css.indexOf('*/', endIdx);
  blockRaw = css.slice(beginIdx, closeIdx + 2);
  block = stripCssComments(blockRaw);
}

const rules = [...block.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  sel: m[1].replace(/\s+/g, ' ').trim(),
  body: m[2],
}));
const ruleBy = (needle, predicate = () => true) => rules.find((r) => r.sel.includes(needle) && predicate(r));
const has = (needle) => block.includes(needle);

/* ---------- 1. 零阴影纪律（核心） ---------- */
const shadowValues = [...block.matchAll(/(box-shadow|text-shadow)\s*:\s*([^;]+);/g)].map((m) => ({
  prop: m[1],
  val: m[2].replace(/\s+/g, ' ').trim(),
}));
const badShadows = shadowValues.filter((s) => s.val !== 'none');
check(
  `1.1 区块内 box-shadow / text-shadow 只准 none（实测 ${shadowValues.length} 条，非 none 共 ${badShadows.length} 条）`,
  shadowValues.length > 0 && badShadows.length === 0,
);
check('1.2 存在 text-shadow: none 规则', shadowValues.some((s) => s.prop === 'text-shadow'));
check('1.3 存在 box-shadow: none 规则', shadowValues.some((s) => s.prop === 'box-shadow'));
check('1.4 区块内零 offset/blur 阴影写法（0 0 Npx 之类）', !/\d+px\s+\d+px\s+\d+px/.test(block));

/* ---------- 2. 统一居中单像素分隔线 ---------- */
const sep = ruleBy('.blocks > .block ~ .block::before');
check('2.1 分隔线规则 .blocks > .block ~ .block::before 在位', Boolean(sep));
check('2.2 分隔线 height: 1px', Boolean(sep) && /height:\s*1px/.test(sep.body));
check('2.3 分隔线左右各缩进 16px', Boolean(sep) && /left:\s*16px/.test(sep.body) && /right:\s*16px/.test(sep.body));
check('2.4 分隔线颜色走 var(--line)', Boolean(sep) && /background:\s*var\(--line\)/.test(sep.body));
check('2.5 分隔线为伪元素绝对定位（position: absolute + top: 0）', Boolean(sep) && /position:\s*absolute/.test(sep.body) && /top:\s*0/.test(sep.body));
check('2.6 嵌套块不再画分隔线（.block .block::before { content: none }）', /\.block \.block::before\{|\.block \.block::before\s*\{/.test(blockRaw.replace(/\n/g, '')) || Boolean(ruleBy('.block .block::before', (r) => /content:\s*none/.test(r.body))));

/* ---------- 3. 隐藏多余分隔元素 ---------- */
const hideRule = ruleBy('.blocks > .rule', (r) => /display:\s*none/.test(r.body));
check('3.1 .blocks > .rule / hr 被隐藏（display: none）', Boolean(hideRule) && hideRule.sel.includes('.blocks > hr'));
check('3.2 #page-body 侧多余分隔也隐藏', count(block, /#page-body > \.rule/g) > 0);

/* ---------- 4. 纯框态令牌 ---------- */
const glowRoot = rules.find((r) => r.sel.includes("html[data-wireframe-glow='on']") && /--text:/.test(r.body));
const rootBody = glowRoot ? glowRoot.body : '';
check(
  '4.1 --text 归一为 color-mix(in srgb, var(--led) 92%, var(--bg) 8%)（纯框态零灰白）',
  /--text:\s*color-mix\(\s*in srgb,\s*var\(--led\)\s+92%,\s*var\(--bg\)\s+8%\s*\)/.test(rootBody) &&
    !/ink-rgb/.test(rootBody),
);
check(
  '4.1b 次级文本令牌齐备（--text-dim/--text-faint/--fg-2/--fg-3/--fg-4/--led-ink）',
  /--text-dim:\s*color-mix\(\s*in srgb,\s*var\(--led\)\s+68%,\s*var\(--bg\)\s+32%\s*\)/.test(rootBody) &&
    /--text-faint:\s*color-mix\(\s*in srgb,\s*var\(--led\)\s+48%,\s*var\(--bg\)\s+52%\s*\)/.test(rootBody) &&
    /--fg-2:\s*var\(--text-dim\)/.test(rootBody) &&
    /--fg-3:\s*var\(--text-faint\)/.test(rootBody) &&
    /--fg-4:\s*var\(--text-faint\)/.test(rootBody) &&
    /--led-ink:\s*var\(--text-dim\)/.test(rootBody),
);
const rootLineStrong = rules.find((r) => r.sel.includes("html[data-wireframe-glow='on']") && /--line-strong:/.test(r.body));
check(
  '4.2 --line-strong 归零为 transparent（去除顶栏/侧栏/表行多余细线）',
  Boolean(rootLineStrong) && /--line-strong:\s*transparent\b/.test(rootLineStrong.body),
);
const hasRowHairline = rules.some(
  (r) =>
    r.sel.includes("html[data-wireframe-glow='on']") &&
    /\.(?:lp-row-main|info-table)\b/.test(r.sel) &&
    /border-bottom\s*:\s*1px\s+solid\b/i.test(r.body),
);
check(
  '4.2b 纯框态不再对 .lp-row-main / .info-table 画 1px border-bottom 行线',
  !hasRowHairline,
);
const hasShellBorder = rules.some(
  (r) =>
    r.sel.includes("html[data-wireframe-glow='on']") &&
    /\.(?:topbar|sidebar|side|page-head|status-band)\b/.test(r.sel) &&
    /border-(?:right|bottom)\s*:\s*1px\s+solid\b/i.test(r.body),
);
check(
  '4.2c 纯框态不再对顶栏/侧栏/状态条画 1px 边框线',
  !hasShellBorder,
);
check('4.3 --panel-border: var(--wf-border)', /--panel-border:\s*var\(--wf-border\)/.test(rootBody));
check('4.4 --surface / --line 归透明（无整页灰底）', /--surface:\s*transparent/.test(rootBody) && /--line:\s*transparent/.test(rootBody));
check('4.5 --fg / --oled-text 跟随 --text', /--fg:\s*var\(--text\)/.test(rootBody) && /--oled-text:\s*var\(--text\)/.test(rootBody));
/* W206：<html> 根画布必须自带不透明底 —— 实测缩窗时 htmlBg=rgba(0,0,0,0) 会露白屏。 */
const htmlRootBg = rules.find((r) => /^html$/.test(r.sel.replace(/\s+/g, ' ').trim()));
check(
  '4.6 html 根画布锁定 background-color: var(--bg)（缩窗不露白屏）',
  Boolean(htmlRootBg) && /background-color:\s*var\(--bg\)/.test(htmlRootBg.body),
);

/* ---------- 5. 外壳去线 / 浮层保底 / 反相保活 ---------- */
const chrome = rules.find((r) => r.sel.includes('.page-head') && r.sel.includes('.side') && /border-top-color:\s*transparent/.test(r.body));
check('5.1 .page-head / .side 等外壳四边去线', Boolean(chrome) && /border-bottom-color:\s*transparent/.test(chrome.body));
check('5.1b 外壳同时 box-shadow: none（清掉 .status-band 顶部发光线）', Boolean(chrome) && /box-shadow:\s*none/.test(chrome.body));
const modal = rules.find((r) => r.sel.includes('.set-modal-dialog') && /background:\s*var\(--bg\)/.test(r.body));
check('5.2 浮层/菜单保底 background: var(--bg)（防透字）', Boolean(modal));
check('5.3 浮层同时保留 1px --wf-border 描边', Boolean(modal) && /border:\s*1px solid var\(--wf-border\)/.test(modal.body));
const inverse = rules.find(
  (r) => r.sel.includes('.inverse') && r.sel.includes('.inverse *') && r.sel.includes('.opt-btn.is-active'),
);
check('5.4 .inverse 保活规则在位', Boolean(inverse));
check('5.5 .inverse 保持 color: var(--bg) + text-shadow: none', Boolean(inverse) && /color:\s*var\(--bg\)/.test(inverse.body) && /text-shadow:\s*none/.test(inverse.body));
/* W203：主滚动容器锁不透明底 —— .page-body 自身 overflow:hidden，真正滚动的是它的直接子内容根，
   给该层上不透明 var(--bg) 后视觉仍是纯黑，但 Chromium 可启用不透明快速合成滚动（长日志上下滑不整层重绘）。 */
const pageBodyScrollRoot = rules.find(
  (r) => r.sel.includes("html[data-wireframe-glow='on'] .page-body > *") && r.sel.includes(':not(.tui-prompt)'),
);
check(
  '5.6 主滚动容器（.page-body > *:not(.tui-prompt)）锁定 background-color: var(--bg)',
  Boolean(pageBodyScrollRoot) && /background-color:\s*var\(--bg\)/.test(pageBodyScrollRoot.body),
);

/* ---------- 6. 子级去框 / 外层留线 ---------- */
const innerRule = rules.find(
  (r) => r.sel.includes('.block .block') && r.sel.includes('.panel') && r.sel.includes('.kpi-card'),
);
check('6.1 子级容器（.block .block/.panel/.card/.kpi-card…）去底去线', Boolean(innerRule) && /background:\s*transparent/.test(innerRule.body) && /border-color:\s*transparent/.test(innerRule.body));
const outerRule = rules.find((r) => r.sel.includes('.block:not(.is-bare)'));
check(
  '6.2 最外层块纯框态走 border-color: transparent（去掉四周框线，不再有 1px 实框）',
  Boolean(outerRule) &&
    /border-color:\s*transparent/.test(outerRule.body) &&
    !/border:\s*1px solid/.test(outerRule.body),
);
check('6.2b 浮层仍保留 1px solid var(--wf-border) 描边', Boolean(modal) && /border:\s*1px solid var\(--wf-border\)/.test(modal.body));
const zeroShadowWhere = rules.find(
  (r) => r.sel.startsWith("html[data-wireframe-glow='on'] :where(") && /box-shadow:\s*none/.test(r.body),
);
check(
  '6.4 .led 不在零阴影 :where 列表内（状态灯珠保留自身微光）',
  Boolean(zeroShadowWhere) && !/(^|[\s,(])\.led\s*[,)]/.test(zeroShadowWhere.sel),
);
const blockSepOn = rules.find((r) => r.sel.includes("html[data-wireframe-glow='on'] .blocks > .block ~ .block::before"));
check(
  '6.3a 纯框态保留 1px 主题单像素分割线（display:block / height:1px / --wf-hairline-block）',
  Boolean(blockSepOn) &&
    !/display:\s*none/.test(blockSepOn.body) &&
    /display:\s*block/.test(blockSepOn.body) &&
    /height:\s*1px/.test(blockSepOn.body) &&
    /--wf-hairline-block/.test(blockSepOn.body),
);
/* .see-obs-dock 竖线规则落在 SEE-OBS-HAIRLINE 段（W189 区块外），故在全 css 上检索 */
const allRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  sel: m[1].replace(/\s+/g, ' ').trim(),
  body: m[2],
}));
const obsDockSep = allRules.find((r) => r.sel.includes('.see-obs-dock + .see-obs-dock') && /border-left:\s*1px solid/.test(r.body));
check('6.3b .see-obs-docks 三栏 1px 竖线（border-left: 1px solid）', Boolean(obsDockSep));

/* ---------- 7. 动效降级 ---------- */
check("7.1 含 html[data-motion='off'] 通配归零", /html\[data-motion=['"]off['"]\] \*/.test(blockRaw));
check('7.2 transition / animation 均为 none', /transition:\s*none/.test(block) && /animation:\s*none/.test(block));
check('7.3 无死选择器 data-motion="reduced"', !/data-motion=['"]reduced['"]/.test(blockRaw));

/* ---------- 8. 零排版侵入与特效 ---------- */
check('8.1 区块零 font-family', count(block, /font-family/gi) === 0);
check('8.2 区块零 font-weight', count(block, /font-weight/gi) === 0);
check('8.3 区块零 border-radius', count(block, /border-radius/gi) === 0);
check('8.4 区块零 gradient(', count(block, /gradient\(/gi) === 0);
check('8.5 区块零 backdrop-filter', count(block, /backdrop-filter/gi) === 0);
check('8.6 区块零 @keyframes', count(block, /@keyframes/gi) === 0);
const hexes = block.match(/#[0-9a-fA-F]{3,8}(?![-\w])/g) || [];
check(`8.7 区块零裸 #hex（实际 ${hexes.length}${hexes.length ? '：' + hexes.join(' ') : ''}）`, hexes.length === 0);
const numericRgba = block.match(/rgba?\(\s*\d/g) || [];
check(`8.8 区块零数值 rgba()（实际 ${numericRgba.length}）`, numericRgba.length === 0);

/* ---------- 9. 结构完整性 ---------- */
check('9.1 区块花括号平衡', count(blockRaw, /\{/g) === count(blockRaw, /\}/g));
check('9.2 区块在文件末尾（END 之后只剩空白）', css.slice(css.indexOf('*/', endIdx) + 2).trim() === '');
check('9.3 区块以 END 注释收尾', blockRaw.trimEnd().endsWith('*/'));

const hasBlockRelative = /\.block\s*\{[^}]*position\s*:\s*relative\b/.test(css);
check(
  '9.4 .block 声明 position: relative（锚定块间 1px ::before，防漂移至页顶）',
  hasBlockRelative,
);

const defaultFrameRule = rules.find(
  (r) =>
    r.sel.includes("not([data-style='oled'])") &&
    r.sel.includes('[data-wf="frame"]') &&
    !r.sel.includes("data-wireframe-glow='on'"),
);
check(
  '9.5 W189 默认态 [data-wf="frame"] 豁免 .see-obs-dock 与 .see-obs-stage（防误杀陪看台 1px 竖线）',
  Boolean(defaultFrameRule) &&
    defaultFrameRule.sel.includes(':not(.see-obs-dock)') &&
    defaultFrameRule.sel.includes(':not(.see-obs-stage)'),
);

check(
  '9.6 陪看台三栏竖线具备高特异度保护，且 .svc-group / .section-hairline 发光段落线与 settings 标签页保护到位',
  /\.see-obs-docks\s*>\s*\.see-obs-dock\s*\+\s*\.see-obs-dock\s*\{[\s\S]*?border-left\s*:\s*1px\s+solid\b/.test(css) &&
    /\.svc-group\s*\+\s*\.svc-group::before\b/.test(css) &&
    /\.section-hairline\s*\{/.test(css) &&
    /\.set-pane-host\s*>\s*\.blocks\s*>\s*\.block::before\b/.test(css),
);

/* ---------- 收尾 ---------- */
const total = pass + fails.length;
console.log('');
console.log(`结果：${pass}/${total} PASS，${fails.length} FAIL`);
if (fails.length) {
  console.log('失败项：');
  fails.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
}
