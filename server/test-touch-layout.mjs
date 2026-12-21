#!/usr/bin/env node
/**
 * test-touch-layout.mjs —— W34-P1-C 触屏/双端 UI 静态回归（2026-11-23）
 *
 * 只读白名单内五个文件，不联网、不启服务、不写盘、不读环境变量与时间：
 *   ui/layout-touch.css · ui/index.html · ui/app.js
 *   plugins/bridge/ui.js · server/test-touch-layout.mjs
 *
 * 钉住：
 *   ① layout-touch.css 只在 `(max-width: 820px), (pointer: coarse)` 内生效，44px 热区、
 *      safe-area-inset-bottom、OLED token、无亮色/渐变覆盖；
 *   ② index.html 的 CSS 顺序：layout-touch.css 位于全部既有样式之后，且保留骨架 ID；
 *   ③ app.js：并发轻探测 /api/handoff、单活徽标、compatibleOnHost=false 的「PC专用」标记、
 *      触屏底部导航与「更多模块」抽屉；
 *   ④ plugins/bridge/ui.js：手动交接 confirm 门、异常接管、存档点、互通探测、
 *      一次性 token、零 innerHTML / 零 localStorage。
 *
 * 用法：node server\test-touch-layout.mjs → 全 PASS 退出码 0，任一 FAIL 退出码 1
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: ok ? '' : detail });
}

function stripCssComments(src) {
  return String(src).replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length));
}
function stripJsComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/* ------------------------------------------------------------------ */
/* 1) ui/layout-touch.css                                              */
/* ------------------------------------------------------------------ */
const touchCssRaw = read('ui/layout-touch.css');
const touchCss = stripCssComments(touchCssRaw);

const mediaNeedle = '@media (max-width: 820px), (pointer: coarse)';
const mediaAt = touchCss.indexOf(mediaNeedle);
check('1.1 layout-touch.css 使用指定媒体查询（≤820px 或粗指针）', mediaAt >= 0, '未找到 ' + mediaNeedle);
check(
  '1.2 layout-touch.css 规则全部落在媒体查询块内（不污染桌面 ≥1280px）',
  mediaAt >= 0 && !/@media\s*\(min-width:\s*(?:1280|1920)px\)/i.test(touchCss)
    && !/^\s*\.app\s*\{/m.test(touchCss.slice(0, mediaAt)),
  '媒体查询之前出现裸 .app 规则或反向桌面断点',
);

const touchBody = mediaAt >= 0 ? touchCss.slice(mediaAt) : '';
check('1.3 底栏 / 抽屉支持 env(safe-area-inset-bottom)', /env\(\s*safe-area-inset-bottom/i.test(touchBody));
check('1.4 触控热区最小 44px', /min-height\s*:\s*44px/i.test(touchBody) && /min-width\s*:\s*44px/i.test(touchBody));
check(
  '1.5 主交互控件覆盖 44px 热区（tool-btn / filter-chip / 表单 / 按钮）',
  /\.tool-btn[\s\S]{0,500}min-height\s*:\s*44px/i.test(touchBody)
    && /\.filter-chip[\s\S]{0,500}min-height\s*:\s*44px/i.test(touchBody)
    && /input\s*,[\s\S]{0,160}min-height\s*:\s*44px/i.test(touchBody),
);
check(
  '1.6 桌面侧栏转为移动底栏 + 更多模块抽屉',
  /\.side\s*\{[\s\S]{0,400}flex-direction\s*:\s*row/i.test(touchBody)
    && /\.side-nav\s*\{[\s\S]{0,500}flex-direction\s*:\s*row/i.test(touchBody)
    && /\.touch-drawer\s*\{/i.test(touchBody)
    && /\.touch-more-toggle\s*\{/i.test(touchBody),
);
check(
  '1.7 多列栅格在窄屏折成单列（c2/c3/c4）',
  /\.block-grid\.c2[\s\S]{0,300}grid-template-columns\s*:\s*minmax\(0,\s*1fr\)/i.test(touchBody),
);
check(
  '1.8 宽表 / 读数板 overflow-x:auto，不横向撑破页面',
  /\.readout-wrap[\s\S]{0,260}overflow-x\s*:\s*auto/i.test(touchBody)
    || /\.data-table[\s\S]{0,260}overflow-x\s*:\s*auto/i.test(touchBody),
);
check(
  '1.9 只沿用 OLED token，不造亮色主题 / 不叠加渐变',
  !/linear-gradient|radial-gradient|repeating-(?:linear|radial)-gradient|conic-gradient/i.test(touchCss)
    && !/data-theme\s*=\s*["']?light|data-style\s*=\s*["']?light/i.test(touchCss)
    && !/#fff(?:fff)?\b/i.test(touchCss)
    && /var\(--bg\)/.test(touchBody) && /var\(--led\)/.test(touchBody),
);

/* ------------------------------------------------------------------ */
/* 2) ui/index.html                                                    */
/* ------------------------------------------------------------------ */
const html = read('ui/index.html');
const cssLinks = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)].map((m) => m[1]);
const touchLink = cssLinks.findIndex((h) => h.startsWith('/layout-touch.css'));
const tuiLink = cssLinks.findIndex((h) => h.startsWith('/tui-log.css'));
check('2.1 index.html 引入 /layout-touch.css?v=20261123a', html.includes('/layout-touch.css?v=20261123a'));
check(
  '2.2 layout-touch.css 位于既有 CSS 顺序末尾（晚于 tui-log.css）',
  touchLink >= 0 && tuiLink >= 0 && touchLink === cssLinks.length - 1 && touchLink > tuiLink,
  `顺序 ${cssLinks.join(' → ')}`,
);
check('2.3 viewport 增加 viewport-fit=cover（安全区生效前提）', /viewport-fit=cover/i.test(html));
check(
  '2.4 保留骨架与既有挂载点 ID',
  ['app', 'side-nav', 'page-body', 'page-title', 'page-subtitle', 'status-band', 'lamp-row', 'alert-bar']
    .every((id) => html.includes('id="' + id + '"')),
);
check(
  '2.5 增加触屏 More 按钮与抽屉挂载点（默认 hidden）',
  /id="touch-more"[^>]*hidden/.test(html) && /id="touch-drawer"[^>]*hidden/.test(html),
);

/* ------------------------------------------------------------------ */
/* 3) ui/app.js                                                        */
/* ------------------------------------------------------------------ */
const app = stripJsComments(read('ui/app.js'));
check('3.1 并发轻探测 GET /api/handoff', /handoff:\s*'\/api\/handoff'/.test(app) && /ENDPOINTS\.handoff/.test(app));
check(
  '3.2 handoff 失败不计入核心离线判定（静默降级）',
  /key\s*!==\s*'handoff'/.test(app),
);
check(
  '3.3 页头单活徽标四态文案',
  ['手机主脑', '电脑主脑', '待机', '失联警示'].every((s) => app.includes(s)),
);
check(
  '3.4 徽标点击跳 bridge 页',
  /handoff-badge[\s\S]{0,500}goModule\('bridge'\)/.test(app),
);
check(
  '3.5 compatibleOnHost=false 保留入口并标 PC专用',
  /compatibleOnHost\s*!==\s*false/.test(app)
    && app.includes('PC专用')
    && /classList\.add\('is-incompatible'\)/.test(app),
);
check(
  '3.6 触屏底部导航 / 更多模块抽屉逻辑',
  /TOUCH_MEDIA\s*=\s*'\(max-width: 820px\), \(pointer: coarse\)'/.test(app)
    && /function renderTouchDrawer\(/.test(app)
    && /function syncTouchPrimary\(/.test(app)
    && /touch-drawer/.test(app),
);
check(
  '3.7 触屏下不装配桌面侧栏游标',
  /function syncNavCursor\(\)\s*\{[\s\S]{0,120}isTouchLayout\(\)/.test(app),
);

/* ------------------------------------------------------------------ */
/* 4) plugins/bridge/ui.js                                             */
/* ------------------------------------------------------------------ */
const bridgeRaw = read('plugins/bridge/ui.js');
const bridge = stripJsComments(bridgeRaw);
check('4.1 零 innerHTML / outerHTML / document.write', !/\binnerHTML\b|\bouterHTML\b|document\.write/.test(bridge));
check('4.2 零 eval / new Function / 内联 onclick', !/\beval\s*\(|new\s+Function\s*\(|\bonclick\s*=/.test(bridge));
check('4.3 零 localStorage / sessionStorage', !/\blocalStorage\b|\bsessionStorage\b/.test(bridge));
check(
  '4.4 一次性 token 经 /api/tokens 现签（pluginId=handoff / family=handoff），token 仅局部变量',
  bridge.includes("'/api/tokens'") && /TOKEN_PLUGIN = 'handoff'/.test(bridge)
    && /TOKEN_ACTION = 'handoff'/.test(bridge)
    && /let token = null/.test(bridge) && /token = null/.test(bridge),
);
check('4.5 接 GET / POST /api/handoff', bridge.includes("HANDOFF_PATH = '/api/handoff'") && /ctx\.api\.get\(HANDOFF_PATH\)/.test(bridge));
check(
  '4.6 手动交接必须显式确认后发 action switch + confirm true',
  /手动授权交接给对端/.test(bridge)
    && /action:\s*'switch',\s*confirm:\s*true/.test(bridge)
    && /先打存档点/.test(bridge)
    && /同步连续记忆/.test(bridge)
    && /切换主脑/.test(bridge)
    && /openConfirm\(/.test(bridge),
);
check(
  '4.7 orphaned=true 才显示异常接管，action recover',
  /orphaned/.test(bridge) && /异常接管/.test(bridge) && /action:\s*'recover'/.test(bridge),
);
check(
  '4.8 存档点与互通探测动作齐全',
  /action:\s*'checkpoint'/.test(bridge) && /action:\s*'probe-workers'/.test(bridge)
    && /lmc-vlm/.test(bridge) && /phone-tools/.test(bridge) && /mirror-backup/.test(bridge),
);
check(
  '4.9 按钮语义：主写 is-primary / 手动与接管 is-warn，不混用 is-active',
  /actionButton\(ui, '立即生成存档点', 'is-primary'\)/.test(bridge)
    && /actionButton\(ui, '手动授权交接给对端', 'is-warn'\)/.test(bridge)
    && /actionButton\(ui, '异常接管', 'is-warn'\)/.test(bridge)
    && !/\bis-active\b/.test(bridge),
);
check(
  '4.10 渲染只读字段 selfId / platform / active/standby / holder / lastHandoff',
  ['selfId', 'platform', 'active/standby', 'holder', 'lastHandoff'].every((k) => bridge.includes(k)),
);
check(
  '4.11 不在插件内写第二套选中态/发光（零 box-shadow / 渐变 / 硬编码颜色）',
  !/box-shadow\s*:|linear-gradient|radial-gradient|#[0-9a-fA-F]{3,8}\b|rgba?\(/i.test(bridge),
);

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} · ${r.name}${r.ok || !r.detail ? '' : ' —— ' + r.detail}`);
}
const fail = results.filter((r) => !r.ok).length;
console.log(`\n结果：${results.length - fail}/${results.length} PASS，${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
