/**
 * W38-C · 全站颜色与链接合规自动化门禁
 *
 * 只读审计，不修改 ui/ 或 plugins/。
 * 退出码：0 = 全部规则通过；1 = 至少一条规则检出违规。
 *
 * 覆盖：
 *   1) ui/styles.css 全局 a / a:link / a:visited 与语义按钮链接的 visited 兜底；
 *      plugins/see/ui.js 的「去完整对话页」链接类与内联颜色。
 *   2) 颜色字面量只允许在 ui/styles.css 第 1 节 :root 与 html[data-led="off"] 内；
 *      其余 ui CSS 零裸 hex / 零数值 rgb(a)；tui-log 的 --tlx-* 必须映射 var(--...)。
 *   3) plugins/** 零命名紫色 / 零规则外裸 hex；plugins/<name>/index.ts 的独立 HTML
 *      回退只允许任务书列出的 12 个系统 :root 同源色。
 *
 * 输出：每条规则 PASS / FAIL，违规精确到 文件:行:列 + 代码片段。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const HEX_RE = /#[0-9A-Fa-f]{3,8}\b/g;
const NUMERIC_COLOR_RE = /\b(?:rgba?|hsla?)\s*\(\s*(?:\d|\.\d)/g;
const NAMED_COLOR_RE = /\b(?:purple|violet|magenta|fuchsia|rebeccapurple|darkblue)\b/gi;

/** 任务书允许 plugins/<name>/index.ts 独立 HTML 回退使用的系统 :root 同源色。 */
const SYSTEM_ROOT_HEX = new Set([
  '#07090a', '#0c0f11', '#1a2126', '#26313a',
  '#dce3e6', '#9daab0', '#7a878e', '#6cbbd8',
  '#e6f3f8', '#57b98f', '#bfa05c', '#bf6363',
]);

/** 任务书点名禁止的规则外色（比较时统一小写）。 */
const BANNED_HEX = new Set(['#c678dd', '#d98a2b', '#d9534f', '#0d161b']);

const OTHER_UI_CSS = [
  'ui/tui-log.css',
  'ui/theme-oled.css',
  'ui/layout-touch.css',
  'ui/side-cursor.css',
  'ui/m3.css',
  'ui/layout-wide.css',
  'ui/style-profile.css',
  'ui/motion.css',
];

const TLX_COLOR_RE = /--tlx-(?:bg|fg|time|dim|faint|line|red|yellow|green|cyan|blue|magenta)\s*:\s*([^;]+);/g;

let rulePass = 0;
let ruleFail = 0;

function rel(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function walk(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(full, exts));
    } else if (entry.isFile() && exts.includes(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

/**
 * 去注释但保留换行 / 字符偏移，保证 line:col 与原文一致。
 * JS/TS 额外去除 // 行注释；HTML 去除 <!-- -->。
 */
function stripComments(text, ext) {
  const isJs = ext === '.js' || ext === '.ts';
  const isHtml = ext === '.html';
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];

    if (c === '/' && n === '*') {
      let j = i + 2;
      while (j < text.length && !(text[j] === '*' && text[j + 1] === '/')) j += 1;
      const end = j < text.length ? j + 2 : text.length;
      for (let k = i; k < end; k += 1) out += text[k] === '\n' ? '\n' : ' ';
      i = end;
      continue;
    }

    if (isHtml && text.slice(i, i + 4) === '<!--') {
      let j = i + 4;
      while (j < text.length && text.slice(j, j + 3) !== '-->') j += 1;
      const end = j < text.length ? j + 3 : text.length;
      for (let k = i; k < end; k += 1) out += text[k] === '\n' ? '\n' : ' ';
      i = end;
      continue;
    }

    if (isJs && c === '/' && n === '/') {
      let j = i;
      while (j < text.length && text[j] !== '\n') j += 1;
      for (let k = i; k < j; k += 1) out += ' ';
      i = j;
      continue;
    }

    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i += 1;
      let escaped = false;
      while (i < text.length) {
        const ch = text[i];
        out += ch;
        i += 1;
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === quote) {
          break;
        }
      }
      continue;
    }

    out += c;
    i += 1;
  }
  return out;
}

function lineCol(text, index) {
  const before = text.slice(0, index);
  const line = before.split('\n').length;
  const lineStart = before.lastIndexOf('\n') + 1;
  return { line, col: index - lineStart + 1 };
}

function firstLine(text, line) {
  const lines = text.split('\n');
  return (lines[line - 1] || '').trim().slice(0, 180);
}

function item(file, text, index, note) {
  const { line, col } = lineCol(text, index);
  return {
    file: rel(file),
    line,
    col,
    note,
    snippet: firstLine(text, line),
  };
}

function missing(file) {
  return { file: rel(file), line: 0, col: 0, note: '文件缺失 / 无法读取', snippet: '' };
}

function finish(label, violations, detail) {
  if (violations.length > 0) {
    ruleFail += 1;
    console.log(`FAIL · ${label}`);
    for (const v of violations) {
      console.log(`  ${v.file}:${v.line}:${v.col}: ${v.note}${v.snippet ? ' | ' + v.snippet : ''}`);
    }
    return false;
  }
  rulePass += 1;
  console.log(`PASS · ${label}${detail ? ' · ' + detail : ''}`);
  return true;
}

function collectHex(text) {
  const out = [];
  // 每次新建 RegExp，避免 lastIndex 泄漏。
  const re = new RegExp(HEX_RE.source, 'g');
  let m = null;
  while ((m = re.exec(text)) !== null) out.push({ index: m.index, value: m[0] });
  return out;
}

function collectNumericColor(text) {
  const out = [];
  const re = new RegExp(NUMERIC_COLOR_RE.source, 'gi');
  let m = null;
  while ((m = re.exec(text)) !== null) out.push({ index: m.index, value: m[0] });
  return out;
}

function collectNamedColor(text) {
  const out = [];
  const re = new RegExp(NAMED_COLOR_RE.source, 'gi');
  let m = null;
  while ((m = re.exec(text)) !== null) out.push({ index: m.index, value: m[0] });
  return out;
}

/** 返回从 marker 的 { 开始配对的块范围；index 指向 marker。 */
function blockRange(src, marker, from = 0) {
  const idx = src.indexOf(marker, from);
  if (idx < 0) return null;
  const open = src.indexOf('{', idx);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return { start: idx, end: i + 1 };
    }
  }
  return { start: idx, end: src.length };
}

function blankRange(src, range) {
  if (!range) return src;
  let out = src.slice(0, range.start);
  for (let i = range.start; i < range.end; i += 1) out += src[i] === '\n' ? '\n' : ' ';
  return out + src.slice(range.end);
}

function cssRules(css) {
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m = null;
  while ((m = re.exec(css)) !== null) {
    const selector = m[1].trim();
    const body = m[2];
    if (selector !== '') {
      rules.push({
        selector,
        selectors: selector.split(',').map((s) => s.trim()),
        body,
        index: m.index,
      });
    }
  }
  return rules;
}

function rulesWithColor(rules, target, colorRe) {
  return rules.filter((r) => r.selectors.includes(target) && colorRe.test(r.body));
}

function addFileViolations(list, file, text, matches, note) {
  for (const m of matches) list.push(item(file, text, m.index, note));
}

// ---------- 1. 链接默认色 ----------

{
  const file = path.join(ROOT, 'ui/styles.css');
  const violations = [];
  let raw = '';
  try {
    raw = readText(file);
  } catch {
    violations.push(missing(file));
  }
  const css = raw ? stripComments(raw, '.css') : '';
  const rules = css ? cssRules(css) : [];
  const pass = [];
  const ledColor = /\bcolor\s*:\s*var\(\s*--led\s*\)/;
  const anyVar = /\bcolor\s*:\s*var\(\s*--[A-Za-z0-9_-]+\s*\)/;

  for (const target of ['a', 'a:link', 'a:visited']) {
    if (rulesWithColor(rules, target, ledColor).length === 0) {
      violations.push({ file: rel(file), line: 0, col: 0, note: `缺少全局 ${target} { color: var(--led) }`, snippet: '' });
    } else {
      pass.push(target);
    }
  }

  for (const target of ['a.tool-btn:visited', 'a.btn-mini:visited']) {
    if (rulesWithColor(rules, target, anyVar).length === 0) {
      violations.push({ file: rel(file), line: 0, col: 0, note: `缺少 ${target} 的 color: var(--...) 兜底`, snippet: '' });
    } else {
      pass.push(target);
    }
  }

  const seeVisited = rulesWithColor(rules, '.see-jump-chat:visited', anyVar);
  if (seeVisited.length === 0) {
    violations.push({ file: rel(file), line: 0, col: 0, note: '缺少 .see-jump-chat:visited 的 color: var(--...) 兜底', snippet: '' });
  } else {
    pass.push('.see-jump-chat:visited');
  }

  finish('1.1 ui/styles.css 全局 a/link/visited 封死浏览器默认蓝紫', violations,
    violations.length === 0 ? pass.join(' + ') : '');
}

{
  const file = path.join(ROOT, 'plugins/see/ui.js');
  const violations = [];
  let raw = '';
  try {
    raw = readText(file);
  } catch {
    violations.push(missing(file));
  }
  if (raw) {
    const src = stripComments(raw, '.js');
    const linkRe = /ui\.el\(\s*['"]a['"]\s*,\s*['"]see-jump-chat['"]/;
    const textRe = /去完整对话页/;
    if (!linkRe.test(src)) {
      violations.push({ file: rel(file), line: 0, col: 0, note: "「去完整对话页」链接未使用 ui.el('a', 'see-jump-chat')", snippet: '' });
    }
    if (!textRe.test(src)) {
      violations.push({ file: rel(file), line: 0, col: 0, note: '缺少「去完整对话页」文案', snippet: '' });
    }

    const jumpAt = src.indexOf('const jump = ui.el(');
    const jumpBlock = jumpAt >= 0 ? src.slice(jumpAt, jumpAt + 1400) : src;
    const colorRe = /jump\.style\.color\s*=\s*(['"`])([^'"`]*)\1/g;
    let m = null;
    while ((m = colorRe.exec(jumpBlock)) !== null) {
      const value = m[2].trim();
      if (!/^var\(--led/.test(value)) {
        violations.push({
          file: rel(file),
          line: lineCol(raw, jumpAt + m.index).line,
          col: lineCol(raw, jumpAt + m.index).col,
          note: `jump.style.color 必须用 var(--led...)，当前为 ${value}`,
          snippet: firstLine(raw, lineCol(raw, jumpAt + m.index).line),
        });
      }
    }
  }
  finish('1.2 plugins/see/ui.js 跳转链接类与内联颜色', violations,
    violations.length === 0 ? 'see-jump-chat + var(--led...)' : '');
}

// ---------- 2. ui CSS 色值边界 ----------

{
  const files = walk(path.join(ROOT, 'ui'), ['.css']);
  const violations = [];
  for (const file of files) {
    const raw = readText(file);
    const css = stripComments(raw, '.css');
    for (const m of collectHex(css)) {
      if (BANNED_HEX.has(m.value.toLowerCase())) {
        violations.push(item(file, raw, m.index, `禁止的规则外色 ${m.value}`));
      }
    }
  }
  finish('2.1 ui/** 无任务书点名的禁止色', violations,
    files.length ? `${files.length} 个 CSS 已扫` : '无 CSS');
}

{
  const file = path.join(ROOT, 'ui/styles.css');
  const violations = [];
  let raw = '';
  try {
    raw = readText(file);
  } catch {
    violations.push(missing(file));
  }
  const css = raw ? stripComments(raw, '.css') : '';
  const rootRange = css ? blockRange(css, ':root {') : null;
  if (!rootRange) {
    violations.push({ file: rel(file), line: 0, col: 0, note: '缺少第 1 节 :root 色板块', snippet: '' });
  }

  const ranges = [];
  if (rootRange) ranges.push(rootRange);
  if (css) {
    let from = 0;
    let r = null;
    while ((r = blockRange(css, 'html[data-led="off"] {', from)) !== null) {
      ranges.push(r);
      from = r.end;
    }
  }

  let outside = css;
  for (const r of ranges.sort((a, b) => b.start - a.start)) outside = blankRange(outside, r);

  for (const m of collectHex(outside)) {
    violations.push(item(file, raw, m.index, '非 :root / html[data-led="off"] 裸 hex'));
  }
  finish('2.2 ui/styles.css 第 1 节 :root 与 off 块之外零裸 hex', violations,
    violations.length === 0 ? 'root/off 之外 0 个 #hex' : '');
}

{
  const violations = [];
  let checked = 0;
  for (const relPath of OTHER_UI_CSS) {
    const file = path.join(ROOT, relPath);
    if (!fs.existsSync(file)) {
      violations.push(missing(file));
      continue;
    }
    checked += 1;
    const raw = readText(file);
    const css = stripComments(raw, '.css');
    for (const m of collectHex(css)) {
      violations.push(item(file, raw, m.index, `其他 ui CSS 裸 hex ${m.value}`));
    }
    for (const m of collectNumericColor(css)) {
      violations.push(item(file, raw, m.index, `其他 ui CSS 数值色字面量 ${m.value}`));
    }
  }
  finish('2.3 其他 ui CSS 零裸 hex / 零数值 rgba / hsl', violations,
    violations.length === 0 ? `${checked} 个文件` : '');
}

{
  const file = path.join(ROOT, 'ui/tui-log.css');
  const violations = [];
  if (!fs.existsSync(file)) {
    violations.push(missing(file));
  } else {
    const raw = readText(file);
    const css = stripComments(raw, '.css');
    const re = new RegExp(TLX_COLOR_RE.source, 'g');
    let m = null;
    let count = 0;
    while ((m = re.exec(css)) !== null) {
      count += 1;
      if (!/var\(\s*--/.test(m[1])) {
        violations.push(item(file, raw, m.index, `--tlx-* 颜色变量未映射 var(--...): ${m[1].trim()}`));
      }
    }
    if (count === 0) {
      violations.push({ file: rel(file), line: 0, col: 0, note: '未找到任何 --tlx-* 颜色变量', snippet: '' });
    }
  }
  finish('2.4 ui/tui-log.css 的 --tlx-* 颜色变量全部映射 var(--...)', violations,
    violations.length === 0 ? '--tlx-bg/fg/time/... 全映射' : '');
}

{
  const files = walk(path.join(ROOT, 'ui'), ['.html']);
  const violations = [];
  for (const file of files) {
    const raw = readText(file);
    const html = stripComments(raw, '.html');
    for (const m of collectHex(html)) {
      if (!SYSTEM_ROOT_HEX.has(m.value.toLowerCase())) {
        violations.push(item(file, raw, m.index, `ui HTML 规则外裸 hex ${m.value}`));
      }
    }
    for (const m of collectNamedColor(html)) {
      violations.push(item(file, raw, m.index, `ui HTML 禁用命名色 ${m.value}`));
    }
  }
  finish('2.5 ui/**/*.html 仅系统 :root 同源 hex，禁命名紫', violations,
    files.length ? `${files.length} 个 HTML` : '无 HTML');
}

{
  const files = walk(path.join(ROOT, 'ui'), ['.js']);
  const violations = [];
  for (const file of files) {
    const raw = readText(file);
    const src = stripComments(raw, '.js');
    for (const m of collectHex(src)) {
      if (BANNED_HEX.has(m.value.toLowerCase())) {
        violations.push(item(file, raw, m.index, `ui JS 点名禁止色 ${m.value}`));
      }
    }
    for (const m of collectNamedColor(src)) {
      violations.push(item(file, raw, m.index, `ui JS 禁用命名色 ${m.value}`));
    }
  }
  finish('2.6 ui/**/*.js 零命名紫 / 零点名禁止色', violations,
    files.length ? `${files.length} 个 JS` : '无 JS');
}

{
  // W41：全站文本类表单控件必须有暗色兜底，否则未配独立样式的 <input> 会退化成浏览器纯白底。
  const file = path.join(ROOT, 'ui/styles.css');
  const violations = [];
  let raw = '';
  try {
    raw = readText(file);
  } catch {
    violations.push(missing(file));
  }
  const css = raw ? stripComments(raw, '.css') : '';
  const rules = css ? cssRules(css) : [];
  const declValue = (rule, prop) => {
    const m = rule.body.match(new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+)`, 'i'));
    return m ? m[1].trim() : '';
  };
  const isInputSel = (s) => /^input(?![-\w])/.test(s);
  // 兜底只接文本 / 数字 / 搜索类 input：原生 checkbox / radio / file / range 必须显式排除。
  const excludesNativeKinds = (s) => ['checkbox', 'radio', 'file', 'range'].every((k) =>
    new RegExp(`:not\\(\\s*\\[type\\s*=\\s*['"]?${k}['"]?\\s*\\]`).test(s));
  const fallback = rules.find((r) => r.selectors.some((s) => isInputSel(s) && excludesNativeKinds(s)));

  if (!fallback) {
    violations.push({
      file: rel(file), line: 0, col: 0,
      note: '缺少全站文本类 input 暗色兜底（选择器须用 :not 排除 checkbox / radio / file / range）',
      snippet: '',
    });
  } else {
    const bg = declValue(fallback, 'background');
    const fg = declValue(fallback, 'color');
    const bd = declValue(fallback, 'border');
    if (!/^var\(\s*--bg\s*\)$/.test(bg)) {
      violations.push({
        file: rel(file), line: 0, col: 0,
        note: `全站 input 兜底 background 必须是 var(--bg)（当前 ${bg || '缺失'}），否则仍是浏览器白底`,
        snippet: '',
      });
    }
    if (!/^var\(\s*--fg\s*\)$/.test(fg)) {
      violations.push({
        file: rel(file), line: 0, col: 0,
        note: `全站 input 兜底 color 必须是 var(--fg)（当前 ${fg || '缺失'}）`,
        snippet: '',
      });
    }
    if (!/1px\s+solid\s+var\(/.test(bd)) {
      violations.push({
        file: rel(file), line: 0, col: 0,
        note: `全站 input 兜底必须写 1px solid var(--line-strong) 类边界（当前 ${bd || '缺失'}）`,
        snippet: '',
      });
    }
    for (const target of ['select', 'textarea']) {
      if (!fallback.selectors.includes(target)) {
        violations.push({
          file: rel(file), line: 0, col: 0,
          note: `全站暗色兜底未覆盖 ${target}（应与 input 同一组规则）`,
          snippet: '',
        });
      }
    }
  }

  const focusRule = rules.find((r) => r.selectors.some((s) => /:focus-visible/.test(s))
    && /(?:^|[;{\s])outline\s*:\s*1px\s+solid\s+var\(\s*--focus\s*\)/.test(r.body));
  if (!focusRule) {
    violations.push({
      file: rel(file), line: 0, col: 0,
      note: '全站文本类表单控件缺少 :focus-visible { outline: 1px solid var(--focus) } 兜底',
      snippet: '',
    });
  }

  finish('2.7 ui/styles.css 全站文本类 input / select / textarea 暗色兜底（--bg / --fg / border）', violations,
    violations.length === 0 ? 'input:not(checkbox/radio/file/range) + select + textarea → var(--bg)/var(--fg)' : '');
}

// ---------- 3. plugins 层 ----------

{
  const files = walk(path.join(ROOT, 'plugins'), ['.css', '.js', '.ts']);
  const violations = [];
  for (const file of files) {
    const raw = readText(file);
    const src = stripComments(raw, path.extname(file));
    for (const m of collectNamedColor(src)) {
      violations.push(item(file, raw, m.index, `plugins 禁用命名色 ${m.value}`));
    }
  }
  finish('3.1 plugins/** 零命名紫色 / 零 magenta', violations,
    files.length ? `${files.length} 个文件` : '无文件');
}

{
  const files = walk(path.join(ROOT, 'plugins'), ['.css', '.js', '.ts']);
  const violations = [];
  let allowedIndexHex = 0;
  for (const file of files) {
    const raw = readText(file);
    const ext = path.extname(file);
    const src = stripComments(raw, ext);
    const relPath = rel(file);
    const isPluginIndexTs = /^plugins\/[^/]+\/index\.ts$/.test(relPath);

    for (const m of collectHex(src)) {
      const lower = m.value.toLowerCase();
      if (BANNED_HEX.has(lower)) {
        violations.push(item(file, raw, m.index, `plugins 禁止规则外色 ${m.value}`));
        continue;
      }
      if (isPluginIndexTs) {
        if (SYSTEM_ROOT_HEX.has(lower)) {
          allowedIndexHex += 1;
        } else {
          violations.push(item(file, raw, m.index, `plugins/*/index.ts 只允许系统 :root 同源 hex，检出 ${m.value}`));
        }
      } else {
        violations.push(item(file, raw, m.index, `plugins 非 index.ts 禁止任意裸 hex ${m.value}`));
      }
    }
  }
  finish('3.2 plugins/** 零裸 hex（index.ts 仅系统 :root 12 色）', violations,
    violations.length === 0 ? `index.ts 同源 hex ${allowedIndexHex} 处` : '');
}

{
  const files = walk(path.join(ROOT, 'plugins'), ['.css', '.js']);
  const violations = [];
  for (const file of files) {
    const raw = readText(file);
    const src = stripComments(raw, path.extname(file));
    for (const m of collectHex(src)) {
      violations.push(item(file, raw, m.index, `插件 CSS / UI CSS-in-JS 禁止写死 #hex fallback：${m.value}`));
    }
  }
  finish('3.3 插件 .css 与 .ui CSS-in-JS 字符串零 #hex fallback', violations,
    files.length ? `${files.length} 个 CSS/JS` : '无文件');
}

{
  // W41：anywhere 不得跨插件借用 low-power 动态注入的 .lp-num，必须用全站 .tars-input。
  const file = path.join(ROOT, 'plugins/anywhere/ui.js');
  const violations = [];
  let raw = '';
  try {
    raw = readText(file);
  } catch {
    violations.push(missing(file));
  }
  if (raw) {
    const src = stripComments(raw, '.js');
    const lpAt = src.search(/\blp-num\b/);
    if (lpAt >= 0) {
      violations.push(item(file, raw, lpAt, '仍引用外部插件专属类 .lp-num（应改用全站 .tars-input）'));
    }
    if (!/ui\.el\(\s*['"]input['"]\s*,\s*['"]tars-input['"]\s*\)/.test(src)) {
      violations.push({
        file: rel(file), line: 0, col: 0,
        note: "未使用 ui.el('input', 'tars-input') 统一暗色文本输入框",
        snippet: '',
      });
    }
    // 同一元素连写两遍 style.minHeight 是白条修复期的旧债，等价声明回潮即失败。
    const dupMinHeight = /(?:^|\n)([ \t]*)(\w+)\.style\.minHeight\s*=\s*['"]44px['"];[ \t]*\n[ \t]*\2\.style\.minHeight\s*=\s*['"]44px['"];/g;
    let m = null;
    while ((m = dupMinHeight.exec(src)) !== null) {
      violations.push(item(file, raw, m.index, `重复赋值 ${m[2]}.style.minHeight = '44px'（应由 .tars-input 统一样式处理）`));
    }
  }
  finish('3.4 plugins/anywhere/ui.js 不借用 .lp-num、改 .tars-input 且无重复 minHeight', violations,
    violations.length === 0 ? 'lp-num=0，tars-input 已接入' : '');
}

{
  // 全局表单小控件与定制下拉框美术同步门禁（淘汰浏览器默认白底弹层与亮蓝控件）
  const violations = [];
  const cssFile = path.join(ROOT, 'ui/styles.css');
  const selFile = path.join(ROOT, 'ui/tars-select.js');
  const appFile = path.join(ROOT, 'ui/app.js');
  const cfgFile = path.join(ROOT, 'server/config.ts');
  const idxFile = path.join(ROOT, 'server/index.ts');

  const cssRaw = fs.existsSync(cssFile) ? stripComments(readText(cssFile), '.css') : '';
  if (!/color-scheme\s*:\s*dark/.test(cssRaw)) {
    violations.push({ file: rel(cssFile), line: 0, col: 0, note: '缺少全局 color-scheme: dark', snippet: '' });
  }
  for (const token of ['.tars-select-trigger', '.tars-select-menu', '.tars-select-opt', "input[type='checkbox']", "input[type='range']"]) {
    if (!cssRaw.includes(token)) {
      violations.push({ file: rel(cssFile), line: 0, col: 0, note: `缺少全局控件样式 ${token}`, snippet: '' });
    }
  }
  if (!fs.existsSync(selFile)) {
    violations.push(missing(selFile));
  } else {
    const selRaw = readText(selFile);
    const selSrc = stripComments(selRaw, '.js');
    if (/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(selSrc)) {
      violations.push({ file: rel(selFile), line: 0, col: 0, note: 'ui/tars-select.js 禁用 HTML 注入 API', snippet: '' });
    }
    for (const m of collectHex(selSrc)) {
      violations.push(item(selFile, selRaw, m.index, `ui/tars-select.js 禁止裸 hex ${m.value}`));
    }
  }
  if (!fs.existsSync(appFile) || !readText(appFile).includes('initGlobalTarsSelects')) {
    violations.push({ file: rel(appFile), line: 0, col: 0, note: 'ui/app.js 未挂载 initGlobalTarsSelects()', snippet: '' });
  }
  if (!fs.existsSync(cfgFile) || !readText(cfgFile).includes("'tars-select.js'")) {
    violations.push({ file: rel(cfgFile), line: 0, col: 0, note: "STATIC_ALLOWLIST 缺少 'tars-select.js'", snippet: '' });
  }
  if (!fs.existsSync(idxFile) || !readText(idxFile).includes("'tars-select.js'")) {
    violations.push({ file: rel(idxFile), line: 0, col: 0, note: "MIME 映射缺少 'tars-select.js'", snippet: '' });
  }
  finish('2.8 全局下拉框与表单小控件美术同步（color-scheme / tars-select / checkbox / range）', violations,
    violations.length === 0 ? 'ui/tars-select.js + styles.css + app.js + 白名单已闭环' : '');
}

// ---------- 汇总 ----------

const total = rulePass + ruleFail;
console.log(`[W38 color audit] root=${ROOT} · ${total} 条规则`);
console.log(`结果：${rulePass} PASS / ${ruleFail} FAIL`);
if (ruleFail > 0) process.exitCode = 1;
