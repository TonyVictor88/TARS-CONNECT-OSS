#!/usr/bin/env node
/**
 * test-ui-active-glow.mjs —— 选中态反相静态回归（W30-3，2026-11-23）
 *
 * 对应规矩：docs/ui-rules.md `R-C9` 反相灯块 / `R-D1` 控件语义 / `K11` 样式回归，
 * docs/plugin-contract.md §15.6。只读四个文件：
 *   ui/styles.css · ui/m3.css · plugins/_shared/actions.js · plugins/archive/ui.js
 * 不联网、不启服务、不写盘、不读环境变量与时间；同输入同输出。
 *
 * 用法：node server\test-ui-active-glow.mjs   → 全 PASS 退出码 0，任一 FAIL 退出码 1
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/** 去 CSS 注释但保留行号（块注释按原换行数摊成空行）。 */
function stripCssComments(src) {
  return String(src).replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length));
}

/** 极简 CSS 规则切分：返回 { selector, body, index }，index 为去注释后源码偏移。 */
function parseRules(css) {
  const code = stripCssComments(css);
  const rules = [];
  for (const m of code.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    rules.push({ selector: m[1].trim(), body: m[2], index: m.index ?? 0 });
  }
  return rules;
}

const byNeedles = (rules, ...needles) => rules.filter((r) => needles.every((n) => r.selector.includes(n)));
const hasDecl = (body, prop, value) => new RegExp(`${prop}\\s*:\\s*${value}`, 'i').test(body);



/** 去 JS 注释（块注释按原换行数摊空行；`//` 排除 `http://` 这类协议前缀）。 */
function stripJsComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** 选中反相三件套：--led 底 + --bg 字 + box-shadow 光晕。 */
const isInverse = (body) =>
  hasDecl(body, 'background', 'var\\(--led\\)') &&
  hasDecl(body, 'color', 'var\\(--bg\\)') &&
  /box-shadow\s*:\s*[^;]*12px/i.test(body);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
}

/* ------------------------------------------------------------------ */
/* 1) styles.css                                                       */
/* ------------------------------------------------------------------ */
const css = read('ui/styles.css');
const rules = parseRules(css);

/* 1.1 .opt-btn 选中反相（is-active / aria-checked / aria-pressed）源码晚于 is-ghost 与 hover */
const optBase = byNeedles(rules, '.opt-btn', 'is-active').filter(
  (r) => !r.selector.includes(':hover') && isInverse(r.body),
);
check(
  '1.1 .opt-btn 选中态存在整块反相（--led 底 / --bg 字 / 12px 光晕）',
  optBase.length > 0,
  optBase.length ? `命中 ${optBase.length} 条` : '未找到 .opt-btn 选中反相规则',
);

const optGhostRules = byNeedles(rules, '.opt-btn.is-ghost');
const optHoverRules = byNeedles(rules, '.opt-btn:hover').filter((r) => !r.selector.includes('is-active'));
const lastOptActive = optBase.length ? Math.max(...optBase.map((r) => r.index)) : -1;
const firstGhost = optGhostRules.length ? Math.min(...optGhostRules.map((r) => r.index)) : -1;
const lastHover = optHoverRules.length ? Math.max(...optHoverRules.map((r) => r.index)) : -1;
check(
  '1.2 选中反相晚于 .opt-btn.is-ghost 与 .opt-btn:hover（层叠不被压回透明）',
  lastOptActive > firstGhost && lastOptActive > lastHover,
  `选中@${lastOptActive} / ghost@${firstGhost} / hover@${lastHover}`,
);

/* 1.3 选中态 hover 保持反相（提亮到 --led-hi，字仍 --bg） */
const optActiveHover = byNeedles(rules, '.opt-btn', 'is-active', ':hover').filter(
  (r) => hasDecl(r.body, 'background', 'var\\(--led-hi\\)') && hasDecl(r.body, 'color', 'var\\(--bg\\)'),
);
check(
  '1.3 .opt-btn 选中态 hover 只提亮到 --led-hi（不退回亮字）',
  optActiveHover.length > 0,
  optActiveHover.length ? '' : '缺少 .opt-btn.is-active:hover 反相保持规则',
);

/* 1.4 .opt-btn.is-ghost 自身 hover / :active 反馈保留 */
const ghostHover = byNeeds('hover');
const ghostActive = byNeeds('active');
function byNeeds(pseudo) {
  return byNeedles(rules, '.opt-btn.is-ghost').filter((r) => r.selector.includes(`:${pseudo}`));
}
check(
  '1.4 .opt-btn.is-ghost 保留 hover 与 :active 反馈',
  ghostHover.length > 0 && ghostActive.length > 0,
  `hover ${ghostHover.length} 条 / active ${ghostActive.length} 条`,
);

/* 1.5 .filter-chip.is-active 存在反相，且压过 .is-empty（位置更晚 / 空态不排除选中） */
const chipActive = byNeedles(rules, '.filter-chip', 'is-active').filter(
  (r) => !r.selector.includes(':hover') && isInverse(r.body),
);
const chipEmpty = byNeedles(rules, '.filter-chip.is-empty');
const lastChipActive = chipActive.length ? Math.max(...chipActive.map((r) => r.index)) : -1;
const lastChipEmpty = chipEmpty.length ? Math.max(...chipEmpty.map((r) => r.index)) : -1;
const chipGuard = chipEmpty.some((r) => /:not\(\s*\.is-active/.test(r.selector));
check(
  '1.5 .filter-chip 选中反相存在，且 .is-empty 压不掉选中（晚于空态或有 :not(.is-active) 守卫）',
  chipActive.length > 0 && (lastChipActive > lastChipEmpty || chipGuard),
  `选中@${lastChipActive} / 空态@${lastChipEmpty} / 守卫=${chipGuard}`,
);
check(
  '1.6 .filter-chip 选中态 hover 保持反相',
  byNeedles(rules, '.filter-chip', 'is-active', ':hover').some(
    (r) => hasDecl(r.body, 'background', 'var\\(--led-hi\\)') && hasDecl(r.body, 'color', 'var\\(--bg\\)'),
  ),
);

/* 1.7 .tool-btn.is-active 选中反相存在 */
const toolActive = byNeedles(rules, '.tool-btn', 'is-active').filter(
  (r) => !r.selector.includes(':hover') && isInverse(r.body),
);
check('1.7 .tool-btn 选中态反相存在', toolActive.length > 0, toolActive.length ? '' : '缺少 .tool-btn.is-active 反相');

/* 1.8 .opt-btn.is-armed 独立二次确认态存在且不借用选中反相 */
const armed = byNeedles(rules, '.opt-btn', 'is-armed').filter((r) => !r.selector.includes(':hover'));
check(
  '1.8 .opt-btn.is-armed 独立二次确认态存在，且不套用选中反相（无 --led 底）',
  armed.length > 0 && !armed.every((r) => hasDecl(r.body, 'background', 'var\\(--led\\)')),
  armed.length ? '' : '缺少 .opt-btn.is-armed 规则',
);

/* ------------------------------------------------------------------ */
/* 2) ui/m3.css：OLED 档不得压平动作变体                                 */
/* ------------------------------------------------------------------ */
const m3Code = stripCssComments(read('ui/m3.css'));
const oledGeneric = m3Code.match(/html\[data-style="oled"\] .opt-btn:not\(/g) || [];
const excludesVariants =
  oledGeneric.length > 0 &&
  /is-primary/.test(m3Code) &&
  /is-warn/.test(m3Code) &&
  /is-danger/.test(m3Code) &&
  /:where\([\s\S]*is-primary[\s\S]*is-warn[\s\S]*is-danger[\s\S]*\)/.test(m3Code);
check(
  '2.1 OLED 档 html[data-style="oled"] .opt-btn 用 :not/:where 豁免 is-primary / is-warn / is-danger',
  excludesVariants,
  excludesVariants ? '' : 'OLED 通用 .opt-btn 规则缺少变体豁免',
);
check(
  '2.2 OLED 档保留 opt-btn 选中态规则（is-active / aria-checked）',
  /html\[data-style="oled"\] .opt-btn\.is-active/.test(m3Code) &&
    /html\[data-style="oled"\] .opt-btn\[aria-checked="true"\]/.test(m3Code),
);

/* ------------------------------------------------------------------ */
/* 3) plugins/_shared/actions.js：两段确认只走 is-armed                  */
/* ------------------------------------------------------------------ */
const actions = read('plugins/_shared/actions.js');
check(
  '3.1 actions.js 用 .is-armed 承载二次确认态',
  /classList\.(?:add|toggle)\(\s*['"]is-armed['"]/.test(actions),
);
check(
  '3.2 actions.js 不借用 is-active（选中态语义不得混用）',
  !/\bis-active\b/.test(actions),
  /\bis-active\b/.test(actions) ? '出现 is-active 字面量' : '',
);

/* ------------------------------------------------------------------ */
/* 4) plugins/archive/ui.js：清空动作与 persona 静态徽章                 */
/* ------------------------------------------------------------------ */
const archive = read('plugins/archive/ui.js');
const clearIdx = archive.indexOf("const clearBtn");
const clearWin = clearIdx >= 0 ? archive.slice(clearIdx, clearIdx + 400) : '';
check(
  '4.1 archive「清空」为 role=button 纯动作，不带 aria-checked',
  clearIdx >= 0 && /'button'/.test(clearWin) && !/aria-checked/.test(clearWin),
  clearIdx >= 0 ? '' : '未找到 clearBtn 定义',
);

const archiveCode = stripJsComments(archive);
const personaIdx = archiveCode.indexOf("it.kind === 'persona'");
const personaWin = personaIdx >= 0 ? archiveCode.slice(personaIdx, personaIdx + 300) : '';
check(
  '4.2 archive person 静态类型徽章不带 is-active',
  personaIdx >= 0 && !/is-active/.test(personaWin),
  personaIdx >= 0 ? '' : '未找到 persona 徽章分支',
);

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */
for (const r of results) {
  const line = `${r.ok ? 'PASS' : 'FAIL'} · ${r.name}${r.ok || !r.detail ? '' : ` —— ${r.detail}`}`;
  console.log(line);
}
const fail = results.filter((r) => !r.ok).length;
console.log(`\n结果：${results.length - fail}/${results.length} PASS，${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
