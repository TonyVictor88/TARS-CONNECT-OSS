#!/usr/bin/env node
/**
 * W58 设置悬浮窗 UX 专项回归（只读源码）。
 *
 * 钉住用户反馈的三件事：
 *   1 左下角不再二级菜单，单击直达设置悬浮窗；
 *   2 悬浮窗是居中软件式布局：左栏分类 + 右栏大标题/说明/关闭，无叠床架屋的全宽顶栏；
 *   3 引导入口仍保留，M3 与触屏样式、红线计数齐全。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const code = (rel) => read(rel)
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

function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('缺少函数 ' + name);
  const next = src.indexOf('\nfunction ', start + 1);
  return src.slice(start, next < 0 ? src.length : next);
}

function cssRules(src) {
  const text = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    out.push({ selector: m[1].trim().replace(/\s+/g, ' '), body: m[2] });
  }
  return out;
}
const ruleFor = (rules, selector) => rules.filter((r) => r.selector.split(',').some((s) => s.trim() === selector)).pop();

/* 1. 左下角直达 */
check('W58-1 左下角入口直达设置：单击 openSettingsModal，不再展开二级菜单', () => {
  const app = code('ui/app.js');
  const fn = extractFn(app, 'buildHelpMenu');
  must(/openSettingsModal\(/.test(fn), 'buildHelpMenu 必须直接调用 openSettingsModal');
  must(/'设置'/.test(fn), '入口文案必须是「设置」');
  must(!/mkItem|help-menu|toggleHelpMenu\(/.test(fn), '入口不得再保留二级菜单/子项');
  must(/keydown/.test(fn) && /'Enter'/.test(fn), '入口必须支持键盘 Enter');
  const activate = extractFn(app, 'openSettingsFromSideEntry');
  must(/openSettingsModal\(\{ initialTab: 'appearance' \}\)/.test(activate), '直达入口应默认打开外观页');
  return '单按钮直达，无二级菜单';
});

/* 2. hash 兼容 */
check('W58-2 #settings 直接弹悬浮窗，W55 的 #help/settings 仍可用', () => {
  const app = code('ui/app.js');
  const hash = extractFn(app, 'resolveHash');
  must(/h === 'settings'/.test(hash) && /modal: true/.test(hash), '#settings 必须标记为 modal');
  must(/HELP_HASH_PREFIX/.test(hash) && /section/.test(hash), '#help/settings 路由必须保留');
  must(!/raw: HELP_HASH_PREFIX \+ '\/settings'/.test(hash), '#settings 不应再强制重定向到帮助页');
  must(/parsed\.modal === true/.test(app) && /parsed0\.modal === true/.test(app), '运行时与启动都必须响应 modal 标记');
  return '#settings modal，help/settings 保留';
});

/* 3. 左栏分类与底部引导 */
check('W58-3 左栏分类栏 ~196px，底部保留「引导与契约」', () => {
  const panel = code('plugins/_shared/settings-panel.js');
  must(/set-nav-rail/.test(panel), '缺少左栏容器 .set-nav-rail');
  must(/set-nav-title/.test(panel) && /'设置'/.test(panel), '左栏顶部缺少「设置」小标题');
  must(/set-nav-foot/.test(panel) && /引导与契约/.test(panel), '左栏底部缺少引导与契约入口');
  must(/set-nav-help/.test(panel) && /location\.hash = '#help'/.test(panel), '引导入口必须能回到 #help');
  const keys = ['service', 'appearance', 'nav', 'alert', 'data', 'runtime', 'about'];
  keys.forEach((k) => must(new RegExp("key: '" + k + "'").test(panel), '缺少分类 ' + k));
  return '7 分类 + 底部引导';
});

/* 4. 右栏标题/说明/关闭，不再全宽顶栏 */
check('W58-4 右栏大标题 + 说明 + 关闭按钮，无 set-modal-head 双层顶栏', () => {
  const panel = code('plugins/_shared/settings-panel.js');
  const app = code('ui/app.js');
  must(/set-content-head/.test(panel), '缺少右栏标题容器');
  must(/set-content-title/.test(panel) && /h2/.test(panel), '缺少当前分类大标题');
  must(/set-content-desc/.test(panel), '缺少一行说明');
  must(/set-content-close/.test(panel) && /关闭设置/.test(panel), '缺少右上角关闭按钮');
  must(/onClose/.test(panel), '关闭按钮必须接 opts.onClose');
  must(!/set-modal-head/.test(panel) && !/set-modal-head/.test(app), '不得再保留全宽 set-modal-head');
  must(!/set-modal-title/.test(app), '不得再保留旧 set-modal-title');
  return '标题/说明/关闭均在内容区';
});

/* 5. 居中悬浮窗尺寸与背景 */
check('W58-5 居中悬浮窗：960x740、12px 圆角、深色遮罩 + 6px 模糊', () => {
  const css = code('ui/styles.css');
  const rules = cssRules(css);
  const candidates = (selector) => rules.filter((r) => r.selector.split(',').some((s) => s.trim() === selector));
  const dialog = candidates('.set-modal-dialog').find((r) => /min\(960px/.test(r.body));
  must(dialog, '缺少 .set-modal-dialog（960px 基准）');
  must(/width:\s*min\(960px, 92vw\)/.test(dialog.body), '宽度必须是 min(960px, 92vw)');
  must(/height:\s*min\(740px, 86vh\)/.test(dialog.body), '高度必须是 min(740px, 86vh)');
  must(/border-radius:\s*var\(--set-modal-r\)/.test(dialog.body), '圆角必须走 --set-modal-r');
  must(/--set-modal-r:\s*12px/.test(css), 'M3 圆角基准 12px 缺失');
  const backdrop = candidates('.set-modal-backdrop').find((r) => /blur\(6px\)/.test(r.body));
  must(backdrop, '缺少 .set-modal-backdrop（blur 6px）');
  must(/backdrop-filter:\s*blur\(6px\)/.test(backdrop.body), '遮罩必须 blur(6px)');
  must(/color-mix\(/.test(backdrop.body), '遮罩背景必须用 color-mix');
  const shell = candidates('.set-shell').find((r) => /--set-rail-w/.test(r.body));
  must(shell && /--set-rail-w/.test(shell.body), '分栏必须使用 --set-rail-w');
  must(/--set-rail-w:\s*196px/.test(css), '左栏基准宽度必须 196px');
  return '960x740 + 12px + blur6';
});

/* 6. 窗内去套娃 */
check('W58-6 悬浮窗内隐藏块标题与外盒，设置行直接呈现', () => {
  const css = code('ui/styles.css');
  must(/\.set-modal-backdrop \.set-pane-host > \.block\s*\{[\s\S]*?background:\s*transparent/.test(css), '窗内 .block 必须透明去卡片');
  must(/\.set-modal-backdrop \.set-pane-host \.block-head \.block-title\s*\{[\s\S]*?display:\s*none/.test(css), '窗内必须隐藏重复块标题');
  must(/\.set-pane-host \.setting-row/.test(css), '窗内设置行需有独立节奏规则');
  return '无卡片套卡片';
});

/* 7. M3 与触屏 */
check('W58-7 M3 与触屏样式规则完整', () => {
  const m3 = code('ui/m3.css');
  must(/\.set-modal-dialog[\s\S]*?border-radius:\s*12px/.test(m3), 'M3 缺少 12px 弹窗圆角');
  must(/\.set-content-close/.test(m3), 'M3 缺少关闭按钮控件尺度');
  const touch = code('ui/layout-touch.css');
  must(/\.set-modal-dialog/.test(touch), '触屏缺少弹窗尺寸规则');
  must(/\.set-shell[\s\S]*?grid-template-columns:\s*132px minmax\(0, 1fr\)/.test(touch), '触屏必须保留 132px 左栏');
  must(/\.set-content-head/.test(touch) && /\.set-content-close/.test(touch), '触屏标题/关闭规则缺失');
  return 'M3 + touch 齐备';
});

/* 8. 红线 */
check('W58-8 红线：app fetch=2 / innerHTML=0，panel fetch=0 / innerHTML=0', () => {
  const app = code('ui/app.js');
  const panel = code('plugins/_shared/settings-panel.js');
  must(count(app, 'fetch(') === 2, 'ui/app.js fetch( 必须保持 2，实得 ' + count(app, 'fetch('));
  must(count(app, 'innerHTML') === 0, 'ui/app.js innerHTML 必须为 0');
  must(count(panel, 'fetch(') === 0, 'settings-panel.js fetch( 必须为 0');
  must(count(panel, 'innerHTML') === 0, 'settings-panel.js innerHTML 必须为 0');
  return '2/0 + 0/0';
});

for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
}
const fail = results.filter((r) => !r.ok).length;
console.log(`\nW58 合计 ${results.length} 项：PASS ${results.length - fail}，FAIL ${fail}`);
process.exit(fail > 0 ? 1 : 0);
