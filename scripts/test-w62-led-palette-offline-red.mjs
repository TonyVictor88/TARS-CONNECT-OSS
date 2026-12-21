#!/usr/bin/env node
/**
 * W62 LED 经典色 + 自定义调色盘 / 全站三级字体色 / 断线熄灯红光 / 告警分类目标清单修复
 * 只读源码回归；不启服务、不碰浏览器。判据：全部 check 通过且退出码 0。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');
const code = (rel) => stripComments(read(rel));
const count = (src, needle) => src.split(needle).length - 1;
const must = (cond, msg) => { if (!cond) throw new Error(msg); };

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail: detail || '' });
  } catch (error) {
    results.push({ name, ok: false, detail: String(error?.message ?? error) });
  }
}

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

const HEX6 = /#[0-9a-fA-F]{6}/g;

/* 1 后端 schema：theme.ledColor 与 hexColor 严格标记 */
check('W62-1 后端白名单新增 theme.ledColor（hexColor 严格 #RRGGBB，空串允许）', () => {
  const cfg = code('server/config.ts');
  must(/hexColor\?:\s*boolean/.test(cfg), 'SettingSchemaEntry 缺少 hexColor?: boolean');
  must(/'theme\.ledColor':[^\n]*default:\s*''[^\n]*hexColor:\s*true/.test(cfg), 'theme.ledColor 必须 default 空串并带 hexColor:true');
  const route = code('server/routes/settings.ts');
  must(/entry\.hexColor === true/.test(route), 'valueMatches 未优先处理 hexColor');
  must(/\^#\[0-9a-fA-F\]\{6\}\$/.test(route), 'hexColor 必须是严格 6 位十六进制正则');
  must(/v\.length === 0\) return true/.test(route), '空串必须允许（回默认冰蓝）');
  return 'schema + valueMatches(读写共用) 已严校';
});

/* 2 设置面板：5 个经典预设 + 原生 picker + 恢复默认，且插件层零裸 hex */
check('W62-2 设置面板 5 经典色预设 + input[type=color] + 恢复默认，色值零裸 hex', () => {
  const panel = code('plugins/_shared/settings-panel.js');
  must(/key:\s*'theme\.ledColor'/.test(panel) && /kind:\s*'led-color'/.test(panel), 'SETTING_ITEMS 缺少 theme.ledColor');
  must(/const LED_PRESETS = \[/.test(panel), '缺少 LED_PRESETS');
  must(count(panel, '{ id:') >= 5, '经典色预设必须至少 5 个');
  must(/--led-preset-ice/.test(panel) && /--led-preset-amber/.test(panel) && /--led-preset-jade/.test(panel), '预设必须引用 :root 变量名');
  must(/picker\.type = 'color'/.test(panel) && /led-color-picker/.test(panel), '缺少原生调色盘 input');
  must(/led-color-reset/.test(panel) && /恢复默认/.test(panel), '缺少恢复默认入口');
  must(/getComputedStyle\(document\.documentElement\)/.test(panel), '预设色必须从 :root 解析，不能复制 hex');
  must(/document\.documentElement\.style\.setProperty\('--led'/.test(panel), '缺少运行时 --led 写入');
  must(/--led-rgb/.test(panel), '缺少 --led-rgb 派生，发光/叠加会退回旧冰蓝');
  must(/persistKey\(ctx, S, item, next, prev\)/.test(panel), '颜色变更必须复用统一持久化 token 链路');
  must(/localStorage\.setItem\('theme\.ledColor'/.test(panel), '缺少 localStorage 兜底写入');
  must((panel.match(HEX6) || []).length === 0, '插件层出现裸 hex，color-audit 3.2/3.3 必挂');
  return '5 预设 + picker + reset，插件层 0 裸 hex';
});

/* 3 运行时 app：设置读取、空串回默认、localStorage 兜底 */
check('W62-3 ui/app.js 应用 theme.ledColor：合法即注入、空串清内联回冰蓝、缺键读 localStorage', () => {
  const app = code('ui/app.js');
  must(/const LED_COLOR_RE = \/\^\(\?:\|#\[0-9a-fA-F\]\{6\}\)\$\/;/.test(app), '缺少与后端同口径的 LED_COLOR_RE');
  const apply = extractFn(app, 'applyLedColor');
  must(/clearLedColorVars\(\)/.test(apply) && /setProperty\('--led'/.test(apply), 'applyLedColor 必须能写也能清');
  must(/removeProperty/.test(app) && /LED_COLOR_VARS/.test(app), '缺少内联变量清空实现');
  must(/--led-hi/.test(apply) && /--led-dim/.test(apply), '自定义色必须同步派生高光/暗底，避免残色');
  const shell = extractFn(app, 'applyShellSettings');
  must(/theme\.ledColor/.test(shell) && /readLedColorFallback/.test(shell), 'applyShellSettings 必须读 settings 并用 localStorage 兜底');
  return '在线注入 / 空串还原 / 本地兜底';
});

/* 4 断线熄灯：data-conn=offline、清内联、全场灰化、仅告警框红 */
check('W62-4 断线态 data-conn=offline：清内联 LED 变量，CSS 全场失色仅告警框用 --err', () => {
  const app = code('ui/app.js');
  const dom = extractFn(app, 'applyOfflineDom');
  must(/dataset\.conn = on \? 'offline' : 'online'/.test(dom), 'applyOfflineDom 未同步 data-conn');
  must(/if \(on\) clearLedColorVars\(\)/.test(dom), '断线时必须清掉内联 --led，否则压过 CSS 熄灯规则');
  must(/else applyLedColor\(ledColorValue\)/.test(dom), '恢复在线必须重放用户自定义色');

  const css = code('ui/styles.css');
  must(/html\[data-conn="offline"\]\s*\{[^}]*--led:\s*var\(--offline-dead-led\)/.test(css), '缺少 data-conn=offline 的 --led 暗灰覆写');
  must(/html\[data-conn="offline"\] #app\s*\{[^}]*filter:\s*grayscale\(1\)/.test(css), '掉线时 #app 必须灰化');
  const card = cssRules(css).find((r) => /data-conn="offline"/.test(r.selector) && /\.offline-card/.test(r.selector));
  must(card, '缺少掉线告警框专项规则');
  must(/var\(--err\)/.test(card.body) && /box-shadow/.test(card.body), '告警框必须用 --err 边框与红光晕');
  return '熄灯属性 + 灰化 + 唯一红光告警框';
});

/* 5 告警分类目标清单修复 */
check('W62-5 settingsPanelCtx 传 state.raw.status，告警分类目标清单不再恒空', () => {
  const app = code('ui/app.js');
  const ctx = extractFn(app, 'settingsPanelCtx');
  must(/state\.raw\.status/.test(ctx), 'settingsPanelCtx 必须读 state.raw.status');
  must(/Array\.isArray\(raw\.services\)/.test(ctx), '必须按 services 数组识别真正的 status 对象');
  must(!/status:\s*state\.status \|\| null/.test(ctx), '不得再直接传恒 undefined 的 state.status');
  return '弹窗 ctx 与契约页同源';
});

/* 6 三级字体色收敛 */
check('W62-6 字体三级：--fg / --fg-2 / --fg-3 各有唯一映射，状态色走语义变量', () => {
  const css = code('ui/styles.css');
  const rules = cssRules(css);
  const label = rules.filter((r) => r.selector.split(',').some((s) => s.trim() === '.setting-label')).pop();
  must(label && /color:\s*var\(--fg-2\)/.test(label.body), '.setting-label 必须升到 --fg-2');
  must(/\.setting-hint,[\s\S]*?color:\s*var\(--fg-3\)/.test(css), '三级说明必须仍用 --fg-3');
  const titleRule = rules.find((r) => {
    const sels = r.selector.split(',').map((s) => s.trim());
    return sels.includes('.page-title') && sels.includes('.section-title');
  });
  must(titleRule && /color:\s*var\(--bg\)/.test(titleRule.body), '.page-title / .section-title 必须用 --bg 反相字色');
  const whiteTitle = rules.find((r) => {
    const sels = r.selector.split(',').map((s) => s.trim());
    return (sels.includes('.page-title') || sels.includes('.section-title')) && /color:\s*var\(--fg\)/.test(r.body);
  });
  must(!whiteTitle, '.page-title / .section-title 不得被 --fg 白字覆盖');
  const numberRule = rules.find((r) => {
    const sels = r.selector.split(',').map((s) => s.trim());
    return ['.kpi-value', '.metric-value', '.info-value'].every((s) => sels.includes(s)) && /color:\s*var\(--fg\)/.test(r.body);
  });
  must(numberRule, 'KPI / metric / info 一级数值必须保留 --fg');
  must(/\.tool-btn,[\s\S]*?color:\s*var\(--fg-2\)/.test(css), '二级按钮必须显式用 --fg-2');
  return '一级/二级/三级各一处真源';
});

/* 7 门禁红线不回归 */
check('W62-7 红线：app.js fetch=2/innerHTML=0；settings-panel.js fetch=0/innerHTML=0', () => {
  const app = code('ui/app.js');
  const panel = code('plugins/_shared/settings-panel.js');
  must(count(app, 'fetch(') === 2, 'ui/app.js fetch( 必须恰为 2，实为 ' + count(app, 'fetch('));
  must(count(app, 'innerHTML') === 0, 'ui/app.js 不得出现 innerHTML');
  must(count(panel, 'fetch(') === 0, 'settings-panel.js fetch( 必须为 0');
  must(count(panel, 'innerHTML') === 0, 'settings-panel.js 不得出现 innerHTML');
  return 'fetch 2/0，innerHTML 0';
});

/* 8 主题扩展：OLED 故障色收口 --err，M3 继承 --led */
check('W62-8 theme-oled 故障色收口 --err；m3 主色继承 --led（断线同步熄灯）', () => {
  const oled = code('ui/theme-oled.css');
  must(/--offline-fault-glow: 0 0 8px var\(--err\)/.test(oled), 'OLED 故障灯应使用 --err 单一真源');
  must(/html\[data-conn="offline"\]/.test(oled), 'OLED 缺少 data-conn=offline 专项');
  const m3 = read('ui/m3.css');
  must(/--m3-primary:\s*var\(--led\)/.test(m3), 'M3 primary 必须继承 --led');
  must(/W62 M3 外观跟随/.test(m3), 'M3 缺少 W62 字体层级跟随规则');
  return '--err / --led 单一真源';
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.detail ? ' · ' + r.detail : ''));
}
console.log(`\nW62 ${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length === 0 ? 0 : 1;
