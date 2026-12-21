// server/test-w214-plugins-hygiene.mjs
// W214 Wave 3 全局插件卫生门禁：
// 扫描全部非设置插件 plugins/<name>/ui.js（排除 _shared / _template / settings / see），
// 强校验轮询守卫、零空 catch、零裸 /api/tokens、零危险 DOM 注入、零违规样式硬编码。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS_DIR = path.join(ROOT, 'plugins');
const EXCLUDED_PLUGINS = new Set(['_shared', '_template', 'settings', 'see']);

function discoverTargetPlugins() {
  if (!fs.existsSync(PLUGINS_DIR)) return [];
  return fs
    .readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !EXCLUDED_PLUGINS.has(d.name))
    .map((d) => ({
      name: d.name,
      relPath: `plugins/${d.name}/ui.js`,
      absPath: path.join(PLUGINS_DIR, d.name, 'ui.js'),
    }))
    .filter((p) => fs.existsSync(p.absPath))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** 计算偏移量对应的 1-based 行号。 */
function lineOf(src, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (src.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** 剥离注释内容但保留换行符，避免注释触发误报且保持行号精确。 */
function stripCommentsPreserveLines(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (m, pre) => pre + ' '.repeat(m.length - pre.length));
}

function collectMatches(src, re) {
  const hits = [];
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const rx = new RegExp(re.source, flags);
  let m;
  while ((m = rx.exec(src)) !== null) {
    hits.push({ line: lineOf(src, m.index), text: m[0].trim() });
    if (m.index === rx.lastIndex) rx.lastIndex += 1;
  }
  return hits;
}

const TARGETS = discoverTargetPlugins();

test('W214-00 扫描目标非空（应覆盖全部非设置业务插件）', () => {
  assert.ok(TARGETS.length > 0, `未在 ${PLUGINS_DIR} 发现目标插件 ui.js`);
});

test('W214-01 轮询守卫：含 setInterval 必须同时含 document.hidden 或导入 poll-guard.js', () => {
  const violations = [];
  for (const p of TARGETS) {
    const code = stripCommentsPreserveLines(fs.readFileSync(p.absPath, 'utf8'));
    if (!/\bsetInterval\s*\(/.test(code)) continue;
    const hasHidden = /\bdocument\.hidden\b/.test(code);
    const hasPollGuard = /_shared\/poll-guard\.js/.test(code) || /\bcreatePollGuard\b/.test(code);
    if (!hasHidden && !hasPollGuard) {
      const lines = collectMatches(code, /\bsetInterval\s*\(/).map((h) => h.line);
      violations.push(`${p.relPath} (setInterval L${lines.join(',')}) 缺少 poll-guard.js 或 document.hidden 门控`);
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('W214-02 零空 catch：严禁空 catch {} / catch (e) {} 静默吞错', () => {
  const violations = [];
  const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
  for (const p of TARGETS) {
    // 保留注释：允许显式写明原因的降级注释（如 catch { /* ignore localStorage */ }），
    // 彻底封杀无任何语句与注释的裸空 catch {}。
    const raw = fs.readFileSync(p.absPath, 'utf8');
    for (const hit of collectMatches(raw, EMPTY_CATCH_RE)) {
      violations.push(`${p.relPath}:${hit.line} 存在裸空 catch: ${hit.text}`);
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('W214-03 写门禁收口：裸调 /api/tokens 次数必须为 0（统一走 write-client.js）', () => {
  const violations = [];
  for (const p of TARGETS) {
    const code = stripCommentsPreserveLines(fs.readFileSync(p.absPath, 'utf8'));
    for (const hit of collectMatches(code, /['"`][^'"`]*\/api\/tokens\b[^'"`]*['"`]/g)) {
      violations.push(`${p.relPath}:${hit.line} 存在裸调 /api/tokens: ${hit.text}`);
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('W214-04 DOM 注入红线：零 innerHTML / outerHTML / insertAdjacentHTML / document.write', () => {
  const violations = [];
  const UNSAFE_DOM_RE = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/g;
  for (const p of TARGETS) {
    const code = stripCommentsPreserveLines(fs.readFileSync(p.absPath, 'utf8'));
    for (const hit of collectMatches(code, UNSAFE_DOM_RE)) {
      violations.push(`${p.relPath}:${hit.line} 违规 DOM API: ${hit.text}`);
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('W214-05 样式卫生红线：零违规 border-radius、零 backdrop-filter、零裸 #hex', () => {
  const violations = [];
  const BORDER_RADIUS_RE = /border-radius\s*:\s*([^;}"'`]+)/gi;
  const ALLOWED_RADIUS_RE = /^(?:0(?:px)?|50%|var\(--[a-z0-9-_]+\)|none|inherit|initial)(?:\s+(?:0(?:px)?|50%|var\(--[a-z0-9-_]+\)))*$/i;
  const BACKDROP_RE = /\bbackdrop-filter\s*:/gi;
  // 匹配 3/4/6/8 位十六进制色值（排除 url(#id) / href="#..." 等非色值锚点）
  const BARE_HEX_RE = /(?:[:\s,(])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;

  for (const p of TARGETS) {
    const code = stripCommentsPreserveLines(fs.readFileSync(p.absPath, 'utf8'));

    for (const hit of collectMatches(code, BORDER_RADIUS_RE)) {
      const val = hit.text.split(':').slice(1).join(':').replace(/!important/i, '').trim();
      if (!ALLOWED_RADIUS_RE.test(val)) {
        violations.push(`${p.relPath}:${hit.line} 违规 border-radius: ${val}`);
      }
    }
    for (const hit of collectMatches(code, BACKDROP_RE)) {
      violations.push(`${p.relPath}:${hit.line} 禁止使用 backdrop-filter`);
    }
    for (const hit of collectMatches(code, BARE_HEX_RE)) {
      violations.push(`${p.relPath}:${hit.line} 存在裸 #hex 色值: ${hit.text}`);
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'));
});
