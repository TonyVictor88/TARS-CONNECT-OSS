#!/usr/bin/env node
/**
 * W92 LED hue sync regression (source + pure-function + contrast checks).
 * Read-only: loads the shipped JS/CSS text, evaluates only declared pure functions.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const appSrc = read('ui/app.js');
const panelSrc = read('plugins/_shared/settings-panel.js');
const stylesSrc = read('ui/styles.css');
const m3Src = read('ui/m3.css');

const LED_VARS = [
  '--led', '--led-rgb', '--led-hi', '--led-dim', '--led-track',
  '--text', '--text-dim', '--text-faint',
  '--led-hi-rgb', '--core-rgb', '--led-core',
];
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
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  must(start >= 0, 'missing function ' + name);
  const open = src.indexOf('{', start);
  must(open >= 0, 'missing body ' + name);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('unclosed function ' + name);
}
function loadFn(src, name, sandbox = {}) {
  vm.createContext(sandbox);
  vm.runInContext(extractFn(src, name) + `;globalThis.__fn = ${name};`, sandbox);
  return sandbox.__fn;
}
function extractVar(src, name) {
  const start = src.indexOf('const ' + name + ' =');
  must(start >= 0, 'missing declaration ' + name);
  const semi = src.indexOf(';', start);
  must(semi > start, 'unclosed declaration ' + name);
  return src.slice(start, semi + 1);
}
function parseRgb(value) {
  const m = /rgba?\(([^)]+)\)/.exec(value);
  must(m, 'not an rgb()/rgba() value: ' + value);
  const parts = m[1].split(',').map((v) => Number(v.trim()));
  must(parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite), 'bad rgb channels: ' + value);
  return parts.slice(0, 3);
}
function relLum(rgb) {
  const s = rgb.map((v) => {
    const n = v / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
}
function contrast(rgb, bg) {
  const a = relLum(rgb), b = relLum(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
function hexToRgb(hex) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}
function assertHueOrder(rgb, order, label) {
  for (let i = 0; i < order.length - 1; i++) {
    must(rgb[order[i]] > rgb[order[i + 1]], label + ' expected ' + order.join('>') + ', got ' + rgb.join(','));
  }
}

/* 1. 11-variable declaration/write/remove surface in both implementations. */
check('W92-1 app + panel declare and write all 11 LED-derived vars; empty clears all 11', () => {
  const appVars = extractVar(appSrc, 'LED_COLOR_VARS');
  const panelVars = extractVar(panelSrc, 'LED_COLOR_VARS');
  for (const [label, decl] of [['app', appVars], ['panel', panelVars]]) {
    for (const name of LED_VARS) must(decl.includes(`'${name}'`), label + ' missing ' + name);
    must(decl.match(/'--[a-z-]+'/g).length === 11, label + ' must declare exactly 11 vars');
  }
  for (const name of ['--text', '--text-dim', '--text-faint', '--led-hi-rgb', '--core-rgb', '--led-core']) {
    must(appSrc.includes(`setProperty('${name}'`), 'app missing setProperty ' + name);
    must(panelSrc.includes(`setProperty('${name}'`), 'panel missing setProperty ' + name);
  }
  must(/if \(offline\.on \|\| !ledColorValue\) \{[\s\S]*?clearLedColorVars\(\)/.test(appSrc), 'app must clear on empty/offline');
  must(/if \(on\) clearLedColorVars\(\)/.test(appSrc), 'applyOfflineDom(true) must clear all vars');
  must(/if \(!v\) \{[\s\S]*?LED_COLOR_VARS\.forEach/.test(panelSrc), 'panel must clear all vars on empty value');

  const fakeStyle = {
    values: new Map(),
    setProperty(k, v) { this.values.set(k, String(v)); },
    removeProperty(k) { this.values.delete(k); },
  };
  const appSandbox = {
    document: { documentElement: { style: fakeStyle } },
    LED_COLOR_VARS: LED_VARS,
  };
  const clear = loadFn(appSrc, 'clearLedColorVars', appSandbox);
  LED_VARS.forEach((name) => fakeStyle.setProperty(name, 'x'));
  clear();
  must(fakeStyle.values.size === 0, 'app clearLedColorVars did not remove all 11');
  return '11 vars declared + set + cleared';
});

/* 2. Both pure derivations are byte-identical and pass hue/contrast contracts. */
check('W92-2 app/panel derivations identical; presets hue-shift and WCAG contrast pass', () => {
  const appDerive = loadFn(appSrc, 'deriveLedVars', {});
  const panelDerive = loadFn(panelSrc, 'deriveLedVars', {});
  const cases = [
    { hex: '#F5B041', label: 'amber', hue: 'r>g>b' },
    { hex: '#3DDC97', label: 'jade', hue: 'g>b' },
    { hex: '#E6EDF3', label: 'nebula-white', hue: 'neutral' },
    { hex: '#FF5C5C', label: 'dark-red', hue: 'r>g' },
    { hex: '#330000', label: 'deep-red', hue: 'contrast-only' },
  ];
  for (const item of cases) {
    const [r, g, b] = hexToRgb(item.hex);
    const a = appDerive(r, g, b), p = panelDerive(r, g, b);
    must(JSON.stringify(a) === JSON.stringify(p), 'app/panel derivation drift for ' + item.label);
    const text = parseRgb(a.text), dim = parseRgb(a.textDim), faint = parseRgb(a.textFaint);
    if (item.hue === 'r>g>b') { assertHueOrder(text, [0, 1, 2], 'amber text'); assertHueOrder(dim, [0, 1, 2], 'amber dim'); assertHueOrder(faint, [0, 1, 2], 'amber faint'); }
    if (item.hue === 'g>b') { must(text[1] > text[2] && text[1] > text[0], 'jade text not green'); must(dim[1] > dim[2] && dim[1] > dim[0], 'jade dim not green'); must(faint[1] > faint[2] && faint[1] > faint[0], 'jade faint not green'); }
    if (item.hue === 'r>g') { must(text[0] > text[1] && text[0] > text[2], 'red text not warm'); must(dim[0] > dim[1] && dim[0] > dim[2], 'red dim not warm'); must(faint[0] > faint[1] && faint[0] > faint[2], 'red faint not warm'); }
    if (item.hue === 'neutral') { [text, dim, faint].forEach((c) => must(Math.max(...c) - Math.min(...c) <= 6, 'white preset not neutral: ' + c.join(','))); }
    for (const bg of [[7, 9, 10], [11, 13, 15]]) {
      must(contrast(text, bg) >= 10, item.label + ' --text contrast<10');
      must(contrast(dim, bg) >= 6.5, item.label + ' --text-dim contrast<6.5');
      must(contrast(faint, bg) >= 4.5, item.label + ' --text-faint contrast<4.5');
    }
  }
  return '5 presets / 2 backgrounds: text>=10, dim>=6.5, faint>=4.5';
});

/* 3. Runtime 11-variable write and offline/empty removal actually execute. */
check('W92-3 applyLedColor writes 11 vars; offline/empty removes them', () => {
  const style = {
    values: new Map(),
    setProperty(k, v) { this.values.set(k, String(v)); },
    removeProperty(k) { this.values.delete(k); },
  };
  const sandbox = {
    document: { documentElement: { style } },
    localStorage: { getItem: () => null },
    offline: { on: false },
    LED_COLOR_VARS: LED_VARS,
    LED_COLOR_RE: /^(?:|#[0-9a-fA-F]{6})$/,
  };
  vm.createContext(sandbox);
  const code = [
    extractVar(appSrc, 'LED_COLOR_VARS'),
    "const LED_COLOR_RE = /^(?:|#[0-9a-fA-F]{6})$/;",
    "let ledColorValue = '';",
    extractFn(appSrc, 'deriveLedVars'),
    extractFn(appSrc, 'clearLedColorVars'),
    extractFn(appSrc, 'normalizeLedColor'),
    extractFn(appSrc, 'applyLedColor'),
    'globalThis.__apply = applyLedColor; globalThis.__offline = offline;',
  ].join('\n');
  vm.runInContext(code, sandbox);
  sandbox.__apply('#F5B041');
  must(style.values.size === 11, 'applyLedColor must set 11 vars, got ' + style.values.size);
  must(style.values.get('--text') && style.values.get('--led-core'), 'missing text/core writes');
  sandbox.__offline.on = true;
  sandbox.__apply('#F5B041');
  must(style.values.size === 0, 'offline applyLedColor must remove all 11');
  sandbox.__offline.on = false;
  sandbox.__apply('');
  must(style.values.size === 0, 'empty applyLedColor must remove all 11');

  const panelStyle = {
    values: new Map(),
    setProperty(k, v) { this.values.set(k, String(v)); },
    removeProperty(k) { this.values.delete(k); },
  };
  const panelSandbox = {
    document: { documentElement: { style: panelStyle } },
    LED_COLOR_VARS: LED_VARS,
    canonicalLedColor: (v) => v,
  };
  vm.createContext(panelSandbox);
  vm.runInContext(extractVar(panelSrc, 'LED_COLOR_VARS') + '\n' + extractFn(panelSrc, 'deriveLedVars') + '\n' + extractFn(panelSrc, 'setPanelLedColor') + '\nglobalThis.__setPanel = setPanelLedColor;', panelSandbox);
  panelSandbox.__setPanel('#F5B041');
  must(panelStyle.values.size === 11, 'setPanelLedColor must set 11 vars, got ' + panelStyle.values.size);
  panelSandbox.__setPanel('');
  must(panelStyle.values.size === 0, 'setPanelLedColor empty must remove all 11');
  return '11 writes + offline/empty clears';
});

/* 4. W92 CSS contract from the just-merged CSS line. */
check('W92-4 set-nav active is inverse LED glow; rule glows follow --led-rgb', () => {
  must(/--rule-glow-weak:\s*0 0 6px rgba\(var\(--led-rgb\), \.18\)/.test(stylesSrc), 'rule-glow-weak not LED-derived');
  must(/--rule-glow-led:\s*0 0 6px rgba\(var\(--led-rgb\), \.38\)/.test(stylesSrc), 'rule-glow-led not LED-derived');
  must(/\.set-nav-tab\.is-tab-active,\s*\.set-nav-tab\.is-active\s*\{[\s\S]*?background:\s*var\(--led\);[\s\S]*?color:\s*var\(--bg\);[\s\S]*?box-shadow:\s*0 0 8px rgba\(var\(--led-rgb\), \.32\), 0 0 18px rgba\(var\(--led-rgb\), \.18\)/.test(stylesSrc), 'TUI active inverse glow missing');
  must(/html\[data-style="oled"\] \.set-nav-tab\.is-tab-active,[\s\S]*?html\[data-style="m3"\] \.set-nav-tab\.is-tab-active[\s\S]*?background:\s*var\(--led\);[\s\S]*?color:\s*var\(--bg\)/.test(m3Src), 'M3/OLED active inverse missing');
  must(/html\[data-led="off"\] \.set-nav-tab\.is-tab-active/.test(stylesSrc), 'TUI off state missing');
  must(/html\[data-led="off"\]\[data-style="oled"\] \.set-nav-tab\.is-tab-active/.test(m3Src), 'M3/OLED off state missing');
  return 'inverse glow + LED-derived rule glows linked';
});

/* 5. W62 redlines. */
check('W92-5 app fetch=2/innerHTML=0; panel fetch=0/innerHTML=0/HEX6=0', () => {
  const app = stripComments(appSrc);
  const panel = stripComments(panelSrc);
  must(count(app, 'fetch(') === 2, 'app fetch count changed: ' + count(app, 'fetch('));
  must(count(app, 'innerHTML') === 0, 'app innerHTML present');
  must(count(panel, 'fetch(') === 0, 'panel fetch present');
  must(count(panel, 'innerHTML') === 0, 'panel innerHTML present');
  must((panel.match(/#[0-9a-fA-F]{6}/g) || []).length === 0, 'panel contains naked hex literal');
  return '2/0 + 0/0 + 0 hex';
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.detail ? ' — ' + r.detail : ''));
console.log(`\nW92 ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
