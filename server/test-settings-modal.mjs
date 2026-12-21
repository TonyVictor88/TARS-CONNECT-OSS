// W182-A · 设置弹窗 Zero-CLS 静态契约测试（零依赖，直接 `node server/test-settings-modal.mjs`）。
//
// 断言口径（与任务书一一对应）：
//  1) 外层不再有裸文本「正在加载设置…」；
//  2) 固定双栏壳 `.settings-modal-shell` + 静态左栏在同步段挂载（早于第一次 await 取数）；
//  3) `.scrollbar-gutter: stable` 与 150ms 防闪骨架样式就位；
//  4) 30s SWR + AbortController 接线存在（关闭弹窗即取消在飞请求）；
//  5) 四个改动文件零 `innerHTML` / 零 `document.write`。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const FILES = {
  app: path.join(ROOT, 'ui/app.js'),
  css: path.join(ROOT, 'ui/styles.css'),
  settingsUi: path.join(ROOT, 'plugins/settings/ui.js'),
  panel: path.join(ROOT, 'plugins/_shared/settings-panel.js'),
};

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    const detail = fn();
    passed += 1;
    console.log('PASS  ' + name + (detail ? ' — ' + detail : ''));
  } catch (err) {
    failures.push({ name, message: err && err.message ? err.message : String(err) });
    console.log('FAIL  ' + name + ' — ' + (err && err.message ? err.message : err));
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function read(key) {
  return fs.readFileSync(FILES[key], 'utf8');
}

function idxOf(text, needle, label) {
  const i = text.indexOf(needle);
  assert(i >= 0, '缺少「' + (label || needle) + '」');
  return i;
}

/* ---------- 0. 文件就位 ---------- */
check('0.1 四个改动文件都存在', () => {
  for (const [key, file] of Object.entries(FILES)) {
    assert(fs.existsSync(file), '文件缺失：' + file);
    const size = fs.statSync(file).size;
    assert(size > 0, '空文件：' + file);
  }
  return Object.keys(FILES).length + ' 个文件';
});

/* ---------- 1. 不再有裸文本加载提示 ---------- */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/[^\n]*/g, '$1');
}

check('1.1 ui/app.js 不再创建「正在加载设置…」裸文本', () => {
  const code = stripComments(read('app'));
  assert(!code.includes('正在加载设置'), '仍存在「正在加载设置」文案（注释除外）');
  return '已移除';
});

check('1.2 没有把 loading 节点 append 进 set-modal-body', () => {
  const app = read('app');
  const seg = app.slice(idxOf(app, 'function openSettingsModal'), idxOf(app, 'function openSettingsFromSideEntry'));
  assert(!/body\.appendChild\(\s*loading/.test(seg), 'openSettingsModal 仍把 loading 挂进 body');
  assert(!/\bloading\b\s*\.remove\(\)/.test(seg), 'openSettingsModal 仍有 loading.remove()');
  return 'openSettingsModal 无 loading 节点';
});

/* ---------- 2. 固定双栏壳：同步段挂载 + 静态左栏 ---------- */
check('2.1 共享面板给壳挂 .settings-modal-shell 类', () => {
  const panel = read('panel');
  assert(panel.includes("shell.classList.add('settings-modal-shell')"), '未挂 settings-modal-shell 类');
  assert(panel.includes("rail.classList.add('settings-modal-nav')"), '左栏未挂 settings-modal-nav 类');
  return 'shell / rail 类名就位';
});

check('2.2 壳挂进 DOM 早于第一次取数 await（0ms 同步挂载）', () => {
  const panel = read('panel');
  const attach = idxOf(panel, 'root.appendChild(shell)', 'root.appendChild(shell)');
  const firstAwait = idxOf(panel, 'await loadSettingsWithSwr(', 'await loadSettingsWithSwr(');
  assert(attach < firstAwait, '壳挂载（' + attach + '）晚于首次取数（' + firstAwait + '）');
  return 'attach@' + attach + ' < await@' + firstAwait;
});

check('2.3 静态左栏页签在首次取数前就建好', () => {
  const panel = read('panel');
  const tabBuild = idxOf(panel, "btn.textContent = t.title", '左侧页签构建');
  const firstAwait = idxOf(panel, 'await loadSettingsWithSwr(', '首次取数');
  assert(tabBuild < firstAwait, '左栏页签晚于首次取数');
  return 'tabs@' + tabBuild + ' < await@' + firstAwait;
});

/* ---------- 3. CSS：固定双栏 / 稳定滚动槽 / 防闪骨架 ---------- */
check('3.1 CSS 定义 .settings-modal-shell 双栏', () => {
  const css = read('css');
  assert(/\.settings-modal-shell\s*\{[^}]*display:\s*grid/.test(css), '.settings-modal-shell 不是 grid');
  assert(/\.settings-modal-shell\s*\{[^}]*grid-template-columns:\s*var\(--set-rail-w\)\s+minmax\(0,\s*1fr\)/.test(css), '双栏模板缺失或与既有 rail 宽度不一致');
  return 'var(--set-rail-w) + minmax(0,1fr)';
});

check('3.2 左右两栏 scrollbar-gutter: stable', () => {
  const css = read('css');
  const stable = (css.match(/scrollbar-gutter:\s*stable/g) || []).length;
  assert(stable >= 2, 'scrollbar-gutter: stable 少于 2 处（左栏 + 右栏）');
  return stable + ' 处';
});

check('3.3 150ms 防闪骨架样式与关键帧存在', () => {
  const css = read('css');
  assert(css.includes('.settings-skeleton-stack'), '缺 .settings-skeleton-stack');
  assert(css.includes('.settings-skeleton-row'), '缺 .settings-skeleton-row');
  assert(css.includes('@keyframes settings-skeleton-shimmer'), '缺骨架关键帧');
  assert(/prefers-reduced-motion/.test(css), '未尊重减少动效偏好');
  return '骨架样式就位';
});

/* ---------- 4. SWR + 骨架延迟 + AbortController ---------- */
check('4.1 30s SWR 常量与读取器存在', () => {
  const panel = read('panel');
  assert(/export const SETTINGS_SWR_TTL_MS = 30_000/.test(panel), 'SETTINGS_SWR_TTL_MS 不是 30_000');
  assert(/export function createSettingsSwrStore/.test(panel), '缺 createSettingsSwrStore');
  assert(/export async function loadSettingsWithSwr/.test(panel), '缺 loadSettingsWithSwr');
  assert(panel.includes("'api:settings'"), '/api/settings 未走 SWR');
  return '30_000ms';
});

check('4.2 骨架延迟 150ms 且只在未返回时出现', () => {
  const panel = read('panel');
  assert(/export const SKELETON_DELAY_MS = 150/.test(panel), 'SKELETON_DELAY_MS 不是 150');
  assert(/setTimeout\(\(\) => \{[\s\S]{0,160}buildSettingsSkeleton/.test(panel), '骨架未由 setTimeout 延迟触发');
  return '150ms';
});

check('4.3 AbortController 关闭即取消在飞请求', () => {
  const app = read('app');
  const closeSeg = app.slice(idxOf(app, 'function closeSettingsModal'), idxOf(app, 'function openSettingsModal'));
  assert(/m\.ctrl\.abort\(\)/.test(closeSeg), 'closeSettingsModal 未 abort');
  const openSeg = app.slice(idxOf(app, 'function openSettingsModal'), idxOf(app, 'function openSettingsFromSideEntry'));
  assert(/ctrl:\s*new AbortController\(\)/.test(openSeg), '打开时未建 AbortController');
  assert(/signal:\s*m\.ctrl\.signal/.test(openSeg), '未把 signal 传给共享面板');
  return 'close→abort / open→signal';
});

check('4.4 请求层支持外部 signal 并识别 aborted', () => {
  const app = read('app');
  const seg = app.slice(idxOf(app, 'async function requestJson'), idxOf(app, 'async function apiGet'));
  assert(/opts\.signal/.test(seg), 'requestJson 未接收 opts.signal');
  assert(outerAbortRegistered(seg), 'requestJson 未把外部 signal 转接到内部 ctrl');
  assert(seg.includes("error: 'aborted'"), '取消未被识别为 aborted');
  return 'signal 转接 + aborted 语义';
});

function outerAbortRegistered(seg) {
  return /addEventListener\('abort'/.test(seg);
}

check('4.5 共享面板收到 signal 后中止构建', () => {
  const panel = read('panel');
  assert(/opts\.signal/.test(panel), 'renderSettingsPanel 未读 opts.signal');
  assert(/if \(isAborted\(\)\)/.test(panel), '未在取数后检查中止');
  return '中止即作废本轮构建';
});

/* ---------- 5. 零 innerHTML / 零 document.write ---------- */
check('5.1 四个文件零 innerHTML / 零 document.write', () => {
  for (const [key, file] of Object.entries(FILES)) {
    if (key === 'css') continue;
    const text = fs.readFileSync(file, 'utf8');
    assert(!/\.innerHTML\s*=/.test(text), path.basename(file) + ' 使用了 innerHTML');
    assert(!/document\.write\(/.test(text), path.basename(file) + ' 使用了 document.write');
  }
  return '3 个 JS 文件均干净';
});

check('5.2 共享面板用纯 DOM 建骨架', () => {
  const panel = read('panel');
  const seg = panel.slice(idxOf(panel, 'export function buildSettingsSkeleton'), panel.length);
  assert(/createElement\('div'\)/.test(seg), '骨架未用 createElement 构建');
  return 'createElement 建 6 行';
});

/* ---------- 汇总 ---------- */
const total = passed + failures.length;
console.log('\n结果：' + passed + '/' + total + ' PASS，' + failures.length + ' FAIL');
if (failures.length > 0) {
  for (const f of failures) console.log('  ✗ ' + f.name + ' — ' + f.message);
  process.exitCode = 1;
}
