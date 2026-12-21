import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'ui', 'app.js');
const STYLES = path.join(ROOT, 'ui', 'styles.css');
const app = fs.readFileSync(APP, 'utf8');
const css = fs.readFileSync(STYLES, 'utf8');

function stripBlockComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '');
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
      i = end < 0 ? src.length : end - 1;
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

function declarationBlock(src, name) {
  const clean = stripBlockComments(src);
  const re = new RegExp(`(?:^|\\n)\\s*(?:const|let|var)\\s+${name}\\s*=`);
  const match = re.exec(clean);
  if (!match) return null;
  let start = match.index + match[0].length;
  while (start < clean.length && /\s/.test(clean[start])) start += 1;
  if (clean[start] !== '{' && clean[start] !== '[') return null;
  return balancedSlice(clean, start);
}

function functionSource(src, name) {
  const clean = stripBlockComments(src);
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = re.exec(clean);
  if (!match) return null;
  const bodyStart = clean.indexOf('{', match.index + match[0].length);
  if (bodyStart < 0) return null;
  const body = balancedSlice(clean, bodyStart);
  if (!body) return null;
  return clean.slice(match.index, bodyStart + body.length);
}

function evalLiteral(src, name) {
  const block = declarationBlock(src, name);
  assert.ok(block, `未找到 ${name}`);
  return vm.runInNewContext(`(${block})`, Object.create(null), { timeout: 1000 });
}

const ICONS = evalLiteral(app, 'ICONS');
const NAV = evalLiteral(app, 'NAV_CATEGORY_OF');
const MODULE_IDS = Object.keys(NAV);
const REQUIRED_ICON_IDS = [...MODULE_IDS, 'contract'];

const W87_ICON_IDS = [
  'overview', 'console', 'timeline', 'dsh', 'low-power', 'mood', 'chat', 'see', 'snowluma',
  'archive', 'tts', 'monitor', 'gate', 'guardian', 'bridge', 'handoff', 'anywhere', 'plugins', 'help',
];

const W87_PATHS = {
  overview: ['M3 3 H9 V9 H3 Z M11 3 H21 V9 H11 Z M3 11 H13 V21 H3 Z M15 11 H21 V16 H15 Z M15 18 H21 V21 H15 Z'],
  console: ['M5 3 H19 L21 5 V19 L19 21 H5 L3 19 V5 Z M7 7.5 L11.5 12 L7 16.5 L8.8 18.2 L15 12 L8.8 5.8 Z M13 16 H18 V18 H13 Z'],
  timeline: [
    'M12 2 A10 10 0 1 0 22 12 H18.5 A6.5 6.5 0 1 1 12 5.5 Z',
    'M11 6 H13 V12.8 L17 15.2 L16 17 L11 13.8 Z',
    'M16 3 H21 V8 H18.5 V5.5 H16 Z',
  ],
  dsh: ['M2 3 H22 L12 21 Z M7.5 6 L12 14 L16.5 6 Z', 'M10.5 7.5 H13.5 V10.5 H10.5 Z'],
  'low-power': ['M2 6 H18 V18 H2 Z M11 8 L6.5 13 H10 L9 17 L14.5 11.5 H11 Z M19.5 9 H22 V15 H19.5 Z'],
  mood: ['M12 2 L22 12 L12 22 L2 12 Z M6.5 12 H9.5 L11 8.5 L13 15.5 L14.5 11 H17.5 V13 H15.5 L13 18.5 L11 11.5 L10 13.5 H6.5 Z'],
  chat: ['M3 4 H19 L21 6 V15 H9 L4 20 V15 H3 Z M6.5 8.5 H17.5 V10.5 H6.5 Z'],
  see: [
    'M12 3 A9 9 0 1 0 21 12 H18 A6 6 0 1 1 12 6 Z M12 8.5 A3.5 3.5 0 1 0 15.5 12 A3.5 3.5 0 0 0 12 8.5 Z',
    'M16 3 H21 V8 H19 V5 H16 Z',
  ],
  snowluma: [
    'M12 2 L21 12 L12 22 L3 12 Z M12 6.5 L7.5 12 L12 17.5 L16.5 12 Z',
    'M12 9.5 L14.5 12 L12 14.5 L9.5 12 Z',
  ],
  archive: ['M3 3 H21 V21 H3 Z M6 6 V9 H18 V6 Z M6 11 V14 H18 V11 Z M6 16 V18 H12 V16 Z'],
  tts: ['M3 10 H5.5 V14 H3 Z M7 6 H9.5 V18 H7 Z M11 3 H13.5 V21 H11 Z M15 7 H17.5 V17 H15 Z M19 9.5 H21.5 V14.5 H19 Z'],
  monitor: [
    'M3 4 H21 V18 H3 Z M6 7 V15 H18 V7 Z',
    'M8 10 H16 V12 H8 Z',
    'M8 19.5 H16 V21 H8 Z',
  ],
  gate: ['M3 3 H9.5 V21 H3 Z M14.5 3 H21 V21 H14.5 Z M10.5 7 H13.5 V10 H10.5 Z M10.5 14 H13.5 V17 H10.5 Z'],
  guardian: ['M12 2 L21 5.5 V12 C21 17.2 16.8 20.2 12 22 C7.2 20.2 3 17.2 3 12 V5.5 Z M10.8 15.8 L7.2 12.2 L8.7 10.7 L10.8 12.8 L15.8 7.8 L17.3 9.3 Z'],
  bridge: ['M2 4 H22 V9 H17 V20 H13 V9 H11 V20 H7 V9 H2 Z'],
  handoff: [
    'M3 6 H16 L13 3 H17 L21 7.5 L17 12 H13 L16 9 H3 Z',
    'M21 15 H8 L11 12 H7 L3 16.5 L7 21 H11 L8 18 H21 Z',
  ],
  anywhere: [
    'M3 4 H13 V14 H3 Z M6 7 H10 V11 H6 Z',
    'M15 10 H21 V20 H11 V16 H15 Z',
    'M16 4 H20 V8 H16 Z',
  ],
  plugins: ['M3 3 H9 V9 H3 Z M11 3 H17 V9 H11 Z M3 11 H9 V17 H3 Z M11 11 H21 V21 H11 Z M14 14 V18 H18 V14 Z'],
  help: ['M5 3 H19 L21 5 V19 L19 21 H5 L3 19 V5 Z M11 15.5 H13 V17.5 H11 Z M11 13.5 C11 11.2 13.5 10.8 13.5 9.2 C13.5 8.3 12.8 7.7 11.9 7.7 C11 7.7 10.3 8.3 10.2 9.3 H8.2 C8.4 7.3 9.9 6 12 6 C14.2 6 15.7 7.2 15.7 9.1 C15.7 11.4 13 12 13 13.5 Z'],
};

test('W85 ICONS: 每个键都是非空数组，全部几何唯一', () => {
  const keys = Object.keys(ICONS);
  assert.ok(keys.length >= 20, `ICONS 键太少: ${keys.length}`);
  for (const key of keys) {
    assert.ok(Array.isArray(ICONS[key]) && ICONS[key].length > 0, `ICONS.${key} 不是非空数组`);
  }
  const serialized = keys.map((key) => JSON.stringify(ICONS[key]));
  assert.equal(new Set(serialized).size, keys.length, '存在重复图标几何');
});

test('W85 导航模块与壳入口均有独特非空图标', () => {
  assert.equal(MODULE_IDS.length, 18, 'NAV_CATEGORY_OF 不是 18 个模块');
  for (const id of REQUIRED_ICON_IDS) {
    assert.ok(Array.isArray(ICONS[id]) && ICONS[id].length > 0, `${id} 缺图标`);
  }
  const serialized = REQUIRED_ICON_IDS.map((id) => JSON.stringify(ICONS[id]));
  assert.equal(new Set(serialized).size, REQUIRED_ICON_IDS.length, '19 项图标存在撞车');

  for (const key of ['rail', 'chevron', 'settings', 'help', 'puzzle', 'gear']) {
    assert.ok(Array.isArray(ICONS[key]) && ICONS[key].length > 0, `壳入口 ${key} 缺图标`);
  }
});

test('W85 重点语义不再撞车', () => {
  const groups = [
    ['overview', 'plugins'],
    ['timeline', 'mood', 'tts'],
    ['monitor', 'timeline', 'tts'],
    ['archive', 'plugins'],
    ['see', 'eye'],
    ['guardian', 'shield'],
  ];
  for (const group of groups) {
    const values = group.map((id) => JSON.stringify(ICONS[id]));
    assert.equal(new Set(values).size, values.length, `语义撞车: ${group.join('/')}`);
  }
});

test('W87 钦点图标：19 枚实心 evenodd 且几何精确', () => {
  assert.equal(W87_ICON_IDS.length, 19, 'W87 钦点图标不是 19 枚');
  for (const id of W87_ICON_IDS) {
    const specs = ICONS[id];
    assert.ok(Array.isArray(specs) && specs.length > 0, `ICONS.${id} 缺图标`);
    assert.deepEqual(Array.from(specs, (spec) => spec.d), W87_PATHS[id], `${id} 几何不是钦点序列`);
    for (const spec of specs) {
      assert.equal(typeof spec, 'object', `${id} 不应出现裸 path 字符串`);
      assert.equal(spec.fill, true, `${id} 必须是实心路径`);
      assert.equal(spec.fillRule, 'evenodd', `${id} 必须使用 evenodd 挖空`);
      assert.equal(spec.type, undefined, `${id} 不应回退 circle/rect/line`);
    }
  }
  const serialized = W87_ICON_IDS.map((id) => JSON.stringify(ICONS[id]));
  assert.equal(new Set(serialized).size, 19, 'W87 19 枚存在重复几何');
});

test('W87-D DSH: CONTROL 倒三角机框 / 镂空通道 / 核心方核', () => {
  const dsh = ICONS.dsh;
  assert.ok(Array.isArray(dsh) && dsh.length === 2, 'DSH 应为 2 个实心片段');
  assert.equal(dsh[0].d, 'M2 3 H22 L12 21 Z M7.5 6 L12 14 L16.5 6 Z', 'DSH 外框/镂空通道不对');
  assert.deepEqual([dsh[0].fill, dsh[0].fillRule], [true, 'evenodd']);
  assert.equal(dsh[1].d, 'M10.5 7.5 H13.5 V10.5 H10.5 Z', 'DSH 核心方核路径不对');
  assert.deepEqual([dsh[1].fill, dsh[1].fillRule], [true, 'evenodd']);
  assert.ok(!JSON.stringify(dsh).includes('circle'), 'DSH 不允许回退圆形靶心');
  assert.ok(!/[CAQST]/.test(dsh.map((x) => x.d).join(' ')), 'DSH 外轮廓/通道必须全直线');
  assert.match(app, /m\.id === 'vivian' && ICONS\.dsh/, 'vivian 应继续映射 dsh');
  assert.notDeepEqual(ICONS.vivian, ICONS.dsh, 'vivian 旧几何应与 dsh 保持不同');
});

test('W85 图标渲染器使用 24×24、1.85 圆头且不拼 innerHTML', () => {
  const legacy = functionSource(app, 'iconSvg');
  assert.ok(legacy && /viewBox['",\s]+0 0 16 16/.test(legacy), 'legacy iconSvg 不应破坏 W50 的 16×16 契约');

  const side = functionSource(app, 'sideiconSvg');
  assert.ok(side, '缺少 sideiconSvg');
  assert.match(side, /viewBox['",\s]+0 0 24 24/);
  assert.match(side, /stroke-width['",\s]+1\.85/);
  assert.match(side, /stroke-linecap['",\s]+round/);
  assert.match(side, /stroke-linejoin['",\s]+round/);
  assert.doesNotMatch(side, /innerHTML/);

  const append = functionSource(app, 'appendIconSpec');
  assert.ok(append, '缺少 appendIconSpec');
  assert.match(append, /createElementNS/);
  assert.match(append, /setAttribute\('fill-rule', String\(spec\.fillRule\)\)/, 'appendIconSpec 未透传 fillRule');
  assert.doesNotMatch(append, /innerHTML/);

  const rail = evalLiteral(app, 'RAIL_24');
  const chevron = evalLiteral(app, 'CHEVRON_24');
  assert.ok(rail.length > 0 && chevron.length > 0);
  assert.notDeepEqual(rail, chevron);
});

test('W85 侧栏调用点已切到 sideiconSvg', () => {
  assert.match(app, /function buildNavButton[\s\S]*?sideiconSvg\(navIconKey\(m\)\)/);
  assert.match(app, /function renderTouchDrawer[\s\S]*?sideiconSvg\(navIconKey\(m\)\)/);
  assert.match(app, /function buildGroupHead[\s\S]*?sideiconSvg\('chevron'\)/);
  assert.match(app, /function initRailToggle[\s\S]*?sideiconSvg\('rail'\)/);
  assert.match(app, /function buildHelpMenu[\s\S]*?sideiconSvg\('settings'\)/);
});

test('W85 侧栏尺寸与 Rail 内缩徽章已落 CSS', () => {
  assert.match(css, /\.side-item svg \{\s*width: 18px;\s*height: 18px;[\s\S]*?stroke-width: 1\.85;/);
  assert.match(css, /\.app\.is-rail \.side-item svg \{ width: 20px; height: 20px; \}/);
  assert.match(css, /--rail-active-radius: 10px;/);
  assert.match(css, /\.app\.is-rail \.side-item\.is-active::after \{[\s\S]*?border-radius: var\(--rail-active-radius\)/);
  assert.match(css, /html \.app\.is-rail \.side-cursor \{ display: none; \}/);
  assert.match(css, /html body \.app\.is-rail \.side-item\.is-active \{ background: transparent; box-shadow: none; \}/);
});
