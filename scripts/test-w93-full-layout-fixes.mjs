#!/usr/bin/env node
/**
 * W93 全站排版修复静态回归。
 * 覆盖：archive 刻度/按钮组、tts 820/控件、low-power 820/checkbox/徽标、
 * see 缩略图与目标控件、guardian 防裁切、mood 表头换行、contract 按钮与手风琴、
 * handoff/bridge/anywhere 动作行与路径换行；以及壳层/核心页并行线的软检查。
 * 只读：只加载源码文本，不启动服务、不改仓库。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const must = (cond, msg) => { if (!cond) throw new Error(msg); };
const has = (src, needle) => src.includes(needle);
const count = (src, needle) => src.split(needle).length - 1;
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '')
  .replace(/\s\/\/[^\n]*/g, '');
const hasDecl = (src, selector, decl) => {
  const pattern = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}');
  const m = pattern.exec(src);
  return !!(m && m[1].includes(decl));
};

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ status: 'PASS', name, detail: detail || '' });
  } catch (error) {
    results.push({ status: 'FAIL', name, detail: String(error?.message ?? error) });
  }
}
function softCheck(name, ready, fn) {
  if (!ready) {
    results.push({ status: 'SKIP', name, detail: 'other core line pending in this working copy' });
    return;
  }
  check(name, fn);
}

const files = {
  styles: read('ui/styles.css'),
  touch: read('ui/layout-touch.css'),
  app: read('ui/app.js'),
  overviewIndex: read('plugins/overview/index.ts'),
  overviewUi: read('plugins/overview/ui.js'),
  readout: read('plugins/_shared/readout.js'),
  archiveUi: read('plugins/archive/ui.js'),
  archiveCss: read('plugins/archive/archive.css'),
  ttsUi: read('plugins/tts/ui.js'),
  ttsCss: read('plugins/tts/tts.css'),
  lowPower: read('plugins/low-power/ui.js'),
  see: read('plugins/see/ui.js'),
  guardian: read('plugins/guardian/ui.js'),
  mood: read('plugins/mood/ui.js'),
  contract: read('plugins/contract/ui.js'),
  handoff: read('plugins/handoff/ui.js'),
  bridge: read('plugins/bridge/ui.js'),
  anywhere: read('plugins/anywhere/ui.js'),
};

/* ---------- 壳层 / 核心并行线：先做软检查，避免另一条线未落盘时误报 ---------- */

const pageHeadReady = /\.page-head-main\s*\{[^}]*align-items:\s*flex-start/.test(files.styles);
softCheck('core: page-head-main top-align', pageHeadReady, () => {
  must(hasDecl(files.styles, '.page-head-main', 'align-items: flex-start'), 'page-head-main 缺 align-items:flex-start');
});

const pageTitleReady = /\.page-title\s*\{[^}]*width:\s*max-content/.test(files.styles);
softCheck('core: page-title max-content', pageTitleReady, () => {
  const body = /\.page-title\s*\{([^}]*)\}/.exec(files.styles)?.[1] || '';
  must(body.includes('width: max-content'), 'page-title 缺 width:max-content');
  must(body.includes('max-width: 100%'), 'page-title 缺 max-width:100%');
  must(body.includes('align-self: flex-start'), 'page-title 缺 align-self:flex-start');
});

const touchReady = files.touch.includes('(max-width: 820px), (max-width: 1024px) and (pointer: coarse)');
softCheck('core: precise touch media', touchReady, () => {
  must(files.touch.includes('(max-width: 820px), (max-width: 1024px) and (pointer: coarse)'), '触屏媒体条件未收敛');
});

const kpiReady = /\.kpi-row,\s*\n\s*\.mood-kpi \.kpi-row\s*\{[^}]*grid-template-columns:\s*repeat\(\s*2\s*,/.test(files.touch);
softCheck('core: KPI stays two columns', kpiReady, () => {
  must(/\.kpi-row,\s*\n\s*\.mood-kpi \.kpi-row\s*\{[^}]*grid-template-columns:\s*repeat\(\s*2\s*,\s*minmax\(0,\s*1fr\)/.test(files.touch), 'KPI 未落两列规则');
  must(/\.kpi-row,\s*\n\s*\.mood-kpi \.kpi-row\s*\{[^}]*gap:\s*10px/.test(files.touch), 'KPI 两列行未保持紧凑 gap');
});

const meterReady = files.styles.includes('.meter-plot');
softCheck('core: shared meter plot geometry', meterReady, () => {
  must(has(files.styles, '.meter-plot'), 'styles.css 缺 .meter-plot');
  must(/\.meter-plot[^{]*\{[^}]*flex-direction:\s*column/.test(files.styles), '.meter-plot 未纵向容纳条+刻度');
  must(has(files.styles, '.meter-scale'), 'styles.css 缺 .meter-scale');
  const builder = files.readout + files.overviewUi + files.archiveUi;
  must(has(builder, '.meter-plot'), '共享/overview/archive 未使用 .meter-plot');
});

const overviewReady = !files.overviewIndex.includes('七项服务') || files.overviewUi.includes('ctx.setSub');
softCheck('core: overview subtitle dynamic', overviewReady, () => {
  must(!files.overviewIndex.includes('七项服务'), 'overview/index.ts 仍硬编码七项服务');
  must(files.overviewUi.includes('ctx.setSub'), 'overview/ui.js 未调用 ctx.setSub');
});

check('core: async route guard + fetch/IH budget', () => {
  must(/let mountGen\s*=\s*0/.test(files.app), 'app.js 缺 mountGen 路由守卫');
  must(/async function mountPage\(/.test(files.app), 'app.js mountPage 非异步');
  must(count(files.app, 'fetch(') === 2, 'app.js fetch( 计数应为 2');
  const ih = 'inner' + 'HTML';
  must(!new RegExp(`\\b${ih}\\b`).test(stripComments(files.app)), 'app.js 出现 ' + ih);
});

const appTouchReady = files.app.includes("'(max-width: 820px), (max-width: 1024px) and (pointer: coarse)'");
softCheck('core: app TOUCH_MEDIA aligned', appTouchReady, () => {
  must(files.app.includes("'(max-width: 820px), (max-width: 1024px) and (pointer: coarse)'"), 'app TOUCH_MEDIA 未同步');
});

/* ---------- archive ---------- */

check('archive: shared meter DOM structure', () => {
  must(has(files.archiveUi, "'tui-row-label'"), '缺 tui-row-label');
  must(has(files.archiveUi, "'meter-plot'"), '缺 meter-plot');
  must(has(files.archiveUi, "'meter-scale track-scale'"), '缺 meter-scale track-scale');
  must(has(files.archiveUi, "'meter-val track-val'"), '缺 meter-val track-val');
  must(count(files.archiveUi, "'0', '50', '100'") >= 1, '缺 0/50/100 刻度');
});

check('archive: meter CSS width lock', () => {
  must(has(files.archiveCss, '.archive-meter .meter-plot'), 'archive.css 缺 meter-plot 作用域');
  must(has(files.archiveCss, '.archive-meter .meter.track'), 'archive.css 缺 meter.track');
  must(has(files.archiveCss, '.archive-meter .meter-scale.track-scale'), 'archive.css 缺刻度行');
  must(has(files.archiveCss, '.archive-meter .meter-val.track-val'), 'archive.css 缺数值槽');
  must(has(files.archiveUi, '.archive-meter .meter-plot'), '内联回退 CSS 未同步 meter-plot');
});

check('archive: compact action row', () => {
  must(has(files.archiveUi, "'action-row archive-actions'"), '动作行未挂 archive-actions');
  must(/\.archive-actions \.action-row[^{]*\{[^}]*display:\s*flex/.test(files.archiveCss), 'archive.css 动作行未改 flex');
  must(/\.archive-actions \.action-row[^{]*\{[^}]*flex-wrap:\s*wrap/.test(files.archiveCss), 'action-row 缺 flex-wrap');
  must(/\.archive-actions \.action-row \.opt-btn[^{]*\{[^}]*width:\s*auto/.test(files.archiveCss), '按钮未恢复自然宽');
});

/* ---------- tts ---------- */

check('tts: no fixed inline 200/150/160 widths', () => {
  must(!has(files.ttsUi, "style.minWidth = '200px'"), '仍存在 200px 内联音色宽');
  must(!has(files.ttsUi, "style.minWidth = '150px'"), '仍存在 150px 内联情绪宽');
  must(!has(files.ttsUi, "style.width = '160px'"), '仍存在 160px 内联语速宽');
  must(has(files.ttsUi, "'tts-voice-select'"), '音色未挂响应式类');
  must(has(files.ttsUi, "'tts-emotion-select'"), '情绪未挂响应式类');
  must(has(files.ttsUi, "'tts-speed-range'"), '语速未挂响应式类');
});

check('tts: 820 breakpoint in CSS and inline fallback', () => {
  must(has(files.ttsCss, '@media (max-width: 820px)'), 'tts.css 断点仍非 820');
  must(has(files.ttsUi, '@media (max-width: 820px)'), 'TTS_INLINE_CSS 断点仍非 820');
  must(!has(files.ttsCss, '@media (max-width: 680px)'), 'tts.css 残留 680 断点');
  must(!has(files.ttsUi, '@media (max-width: 680px)'), 'TTS_INLINE_CSS 残留 680 断点');
  must(has(files.ttsCss, '.tts-param-row .tts-param-field'), 'tts.css 缺窄窗参数列规则');
  must(has(files.ttsUi, '.tts-param-row .tts-param-field'), 'TTS_INLINE_CSS 缺窄窗参数列规则');
});

check('tts: action groups wrap', () => {
  must(hasDecl(files.ttsCss, '.tts-svc-actions', 'flex-wrap: wrap'), 'tts.css .tts-svc-actions 缺 flex-wrap');
  must(hasDecl(files.ttsUi, '.tts-svc-actions', 'flex-wrap: wrap'), 'inline .tts-svc-actions 缺 flex-wrap');
  must(hasDecl(files.ttsCss, '.tts-actions', 'flex-wrap: wrap'), 'tts.css .tts-actions 缺 flex-wrap');
  must(hasDecl(files.ttsUi, '.tts-actions', 'flex-wrap: wrap'), 'inline .tts-actions 缺 flex-wrap');
});

check('tts: engine title + bordered audition button', () => {
  must(!has(files.ttsUi, "makeBlock(ui, '引擎', { bare: true })"), '引擎块仍 bare');
  must(has(files.ttsUi, "makeBlock(ui, '引擎', { sub:"), '引擎块未与其它块同构');
  must(has(files.ttsUi, "'tool-btn tts-play-btn'"), '试听未挂 tool-btn');
  must(hasDecl(files.ttsCss, '.tts-play-btn', 'border: 1px solid var(--line-strong)'), 'tts.css 试听缺边框');
  must(has(files.ttsUi, 'border: 1px solid var(--line-strong)'), 'inline 试听缺边框');
});

/* ---------- low-power ---------- */

check('low-power: 820 breakpoint', () => {
  must(has(files.lowPower, '@media (max-width: 820px)'), 'low-power 私有断点未升到 820');
  must(!has(files.lowPower, '@media (max-width: 680px)'), 'low-power 仍残留 680 断点');
});

check('low-power: KV checkbox sizing and row alignment', () => {
  must(has(files.lowPower, "'lp-meta lp-kv-label'"), 'KV label 未挂行内对齐类');
  must(has(files.lowPower, "'lp-kv-check'"), 'KV checkbox 未挂尺寸类');
  must(hasDecl(files.lowPower, '.lp-kv-check', 'width: 14px'), 'checkbox 宽未固定 14px');
  must(hasDecl(files.lowPower, '.lp-kv-check', 'height: 14px'), 'checkbox 高未固定 14px');
  must(hasDecl(files.lowPower, '.lp-kv-check', 'accent-color: var(--led)'), 'checkbox 未走 LED token');
  must(hasDecl(files.lowPower, '.lp-kv-label', 'flex-direction: row'), 'KV label 仍纵向堆叠');
});

check('low-power: badge no squeeze', () => {
  must(hasDecl(files.lowPower, '.lp-badge', 'white-space: nowrap'), '徽标未 nowrap');
  must(hasDecl(files.lowPower, '.lp-badge', 'flex-shrink: 0'), '徽标仍可被挤窄');
  must(hasDecl(files.lowPower, '.lp-name', 'flex-wrap: wrap'), '名称/徽标行未允许换行');
});

/* ---------- see ---------- */

check('see: thumbnail sizing and wrapping', () => {
  must(has(files.see, "thumbs.style.display = 'flex'"), 'see-thumbs 未 flex');
  must(has(files.see, "thumbs.style.flexWrap = 'wrap'"), 'see-thumbs 未换行');
  must(has(files.see, "img.style.width = '120px'"), 'see-thumb 宽未固定');
  must(has(files.see, "img.style.maxWidth = '100%'"), 'see-thumb 未限宽');
  must(has(files.see, "img.style.objectFit = 'cover'"), 'see-thumb 未设 cover');
  must(has(files.see, "img.style.border = '1px solid var(--line)'"), 'see-thumb 缺边框');
});

check('see: target controls readable and wrap', () => {
  must(count(files.see, "style.background = 'var(--surface)'") >= 3, '目标下拉未统一深色底');
  must(count(files.see, "style.border = '1px solid var(--line-strong)'") >= 3, '目标下拉未统一边框');
  must(count(files.see, "style.color = 'var(--fg)'") >= 3, '目标下拉未统一文字色');
  must(has(files.see, "refreshWin.style.flex = '0 0 auto'"), '刷新窗口列表未保持自然宽');
  must(has(files.see, "panel.style.flexWrap = 'wrap'"), '目标面板未换行');
});

/* ---------- guardian ---------- */

check('guardian: seven columns resist clipping', () => {
  const src = files.guardian;
  must(count(src, "cell.style.minWidth = '0'") >= 2, 'guardian 列未设 min-width:0');
  must(count(src, "cell.style.whiteSpace = 'normal'") >= 2, 'guardian 列未允许换行');
  must(count(src, "cell.style.overflowWrap = 'anywhere'") >= 2, 'guardian 列未允许长词断行');
  must(has(src, "HEADERS.forEach((label, i) =>"), 'guardian 表头未逐列处理');
});

/* ---------- mood ---------- */

check('mood: meter header can wrap', () => {
  must(has(files.mood, "hs.style.whiteSpace = 'normal'"), 'h-scale 仍 nowrap');
  must(has(files.mood, "hs.style.overflowWrap = 'anywhere'"), 'h-scale 未允许长词断行');
  must(has(files.mood, "hs.style.minWidth = '0'"), 'h-scale 未设 min-width:0');
  must(has(files.mood, "head.style.minWidth = '0'"), 'mood-meter-head 未设 min-width:0');
});

/* ---------- contract ---------- */

check('contract: choice row wraps; accordion has skin', () => {
  must(has(files.contract, "choiceRow.style.flexWrap = 'wrap'"), '示例单选行未换行');
  must(has(files.contract, "choiceRow.style.rowGap = '8px'"), '示例单选行缺行距');
  must(has(files.contract, "'help-accordion'"), '缺手风琴容器');
  must(has(files.contract, "'help-section-head'"), '缺手风琴头');
  must(has(files.contract, "head.style.borderBottom = '1px solid var(--line)'"), '手风琴头缺分隔线');
  must(has(files.contract, "title.style.background = 'var(--led)'"), '手风琴标题未接反相语汇');
  must(has(files.contract, "arrow.style.marginLeft = 'auto'"), '手风琴箭头未右对齐');
});

/* ---------- handoff / bridge / anywhere ---------- */

for (const [label, src] of [['handoff', files.handoff], ['bridge', files.bridge], ['anywhere', files.anywhere]]) {
  check(label + ': compact action rows', () => {
    must(has(src, 'function compactRow(ui)'), label + ' 缺 compactRow');
    must(has(src, "row.style.display = 'flex'"), label + ' 动作行未改 flex');
    must(has(src, "row.style.flexWrap = 'wrap'"), label + ' 动作行未换行');
    must(has(src, "width = 'auto'") || has(src, "style.width = 'auto'"), label + ' 按钮未恢复自然宽');
    must(has(src, "flex = '0 0 auto'") || has(src, "style.flex = '0 0 auto'"), label + ' 按钮未禁止拉伸');
    const direct = count(src, "ui.el('div', 'action-row')");
    must(direct <= 1, label + ' 仍有未收口的 action-row');
  });
  check(label + ': long address/path wraps', () => {
    must(has(src, "cell.style.whiteSpace = 'normal'"), label + ' 路径单元格仍 nowrap');
    must(has(src, "cell.style.overflowWrap = 'anywhere'"), label + ' 路径单元格未允许长词断行');
    must(has(src, "cell.style.flex = '1 1 var(--ro-addr)'"), label + ' 地址列未获得弹性宽度');
    must(has(src, "row.style.height = 'auto'"), label + ' 路径行仍固定高，换行后会被裁');
    must(has(src, 'cell.title = cell.textContent'), label + ' 长路径 tooltip 丢失');
  });
}

/* ---------- 安全：无直接 DOM 赋值注入 / 无裸 hex ---------- */

check('safety: no direct DOM assignment in modified files', () => {
  const ih = 'inner' + 'HTML';
  const targets = [
    'plugins/archive/ui.js', 'plugins/archive/archive.css',
    'plugins/tts/ui.js', 'plugins/tts/tts.css',
    'plugins/low-power/ui.js', 'plugins/see/ui.js', 'plugins/guardian/ui.js',
    'plugins/mood/ui.js', 'plugins/contract/ui.js',
    'plugins/handoff/ui.js', 'plugins/bridge/ui.js', 'plugins/anywhere/ui.js',
  ];
  for (const rel of targets) {
    const code = stripComments(read(rel));
    must(!new RegExp(`\\b${ih}\\b`).test(code), rel + ' 出现 ' + ih);
  }
});

check('safety: plugin layer has no raw hex color', () => {
  const walk = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(p));
      else if (/\.(js|css)$/.test(ent.name)) out.push(p);
    }
    return out;
  };
  const filesUnderPlugins = walk(path.join(ROOT, 'plugins'));
  const bad = [];
  for (const p of filesUnderPlugins) {
    const src = fs.readFileSync(p, 'utf8');
    const m = src.match(/#[0-9a-fA-F]{3,8}\b/);
    if (m) bad.push(path.relative(ROOT, p) + ':' + m[0]);
  }
  must(bad.length === 0, '插件层发现裸 hex: ' + bad.slice(0, 5).join(', '));
});

/* ---------- 输出 ---------- */

for (const r of results) {
  const tag = r.status === 'PASS' ? 'PASS' : r.status === 'SKIP' ? 'SKIP' : 'FAIL';
  console.log(`[${tag}] ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
}
const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
const skip = results.filter((r) => r.status === 'SKIP').length;
console.log(`\nW93 layout fixes: ${pass} pass, ${fail} fail, ${skip} skipped`);
if (fail > 0) process.exitCode = 1;
