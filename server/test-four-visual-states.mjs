/**
 * W217-C · 四态共存静态门禁（TUI / TUI+纯框 / M3 / M3+纯框）
 *
 * 视觉四态由两个 dataset 属性正交组合：
 *   data-style        ∈ {tui, oled(M3)}         ← 设置档 theme.style
 *   data-wireframe-glow ∈ {off, on}              ← 设置档 theme.wireframeGlow
 *
 * 本文件只做**静态源码断言**，不启服务、不动 runtime：
 *   1. 两处锚点齐备：ui/styles.css 的 W189-BEGIN..END、ui/m3.css 的 W216-M3-WIREFRAME-BEGIN..END；
 *   2. TUI 拼缝隔离：W189 里的负边距拼缝规则（.block-grid.c2 / .lp-telemetry-grid）必须挂在
 *      html:not([data-style='oled']) 前缀下，M3 下不得被 TUI 拼缝命中；
 *   3. M3+纯框分层：W216 块必须显式恢复表面层级与主题线框（--surface / --wf-border /
 *      --wf-hairline-block / .see-obs-dock + .see-obs-dock）；
 *   4. M3+纯框红线：零裸色、零数值 rgba、零渐变、零昂贵滤镜、零动画，且不覆写遮罩层与激活灯块。
 *
 * 跑法：node server/test-four-visual-states.mjs    （末行「结果：N/N PASS，0 FAIL」即全绿）
 */

import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const STYLES = join(ROOT, 'ui', 'styles.css');
const M3 = join(ROOT, 'ui', 'm3.css');

const results = [];
function check(name, fn) {
  try {
    const r = fn();
    if (r === false) throw new Error('断言为 false');
    results.push({ name, ok: true, detail: '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String((err && err.message) || err).slice(0, 300) });
  }
}

function readText(path, label) {
  if (!existsSync(path)) throw new Error(`${label} 不存在：${path}`);
  return readFileSync(path, 'utf8');
}

/** 截取 /* ===== TAG-BEGIN ===== *\/ … /* ===== TAG-END ===== *\/ 之间的原文（含两行锚点）。 */
function sliceBlock(text, tag) {
  const re = new RegExp('/\\*[^*]*' + tag + '\\s*=+[^*]*\\*/[\\s\\S]*?/\\*[^*]*' + tag.replace('BEGIN', 'END') + '\\s*=+[^*]*\\*/');
  const hit = text.match(re);
  return hit ? hit[0] : '';
}

/** 折叠空白：用于「结构与选择器」类断言，不受换行与缩进影响。 */
const flat = (s) => String(s).replace(/\s+/g, ' ').trim();
/** 去掉全部空白：用于令牌字面量断言，如 --wf-border: / --surface:color-mix(。 */
const squash = (s) => String(s).replace(/\s+/g, '');

const stylesText = readText(STYLES, 'ui/styles.css');
const m3Text = readText(M3, 'ui/m3.css');

const w189 = sliceBlock(stylesText, 'W189-BEGIN');
const w216 = sliceBlock(m3Text, 'W216-M3-WIREFRAME-BEGIN');

/* ---------------- 1. 锚点齐备 ---------------- */

check('1.1 ui/styles.css 含 W189-BEGIN..END 区块', () => {
  assert.ok(w189.length > 200, 'W189 区块缺失或过短（BEGIN/END 锚点不匹配）');
});

check('1.2 ui/m3.css 含 W216-M3-WIREFRAME-BEGIN..END 区块', () => {
  assert.ok(
    w216.length > 200,
    'W216 区块缺失（W217-B「ui/m3.css M3+纯框分层样式」尚未落盘）',
  );
});

check('1.3 两个区块的 BEGIN/END 锚点各只出现一次（无重复拼接）', () => {
  for (const [label, text, tag] of [
    ['W189', stylesText, 'W189-BEGIN'],
    ['W216-M3-WIREFRAME', m3Text, 'W216-M3-WIREFRAME-BEGIN'],
  ]) {
    const n = (text.match(new RegExp(tag.replace(/[-]/g, '\\-'), 'g')) || []).length;
    assert.equal(n, 1, `${label} 的 BEGIN 锚点出现 ${n} 次，应为 1 次`);
  }
});

/* ---------------- 2. TUI 拼缝隔离（W189） ---------------- */

const w189Flat = flat(w189);

check("2.1 W189 .block-grid.c2 拼缝挂在 html:not([data-style='oled']) 下", () => {
  assert.match(
    w189Flat,
    /html:not\(\[data-style='oled'\]\)\[data-wireframe-glow='on'\]\s*\.block-grid\.c2/,
    "缺 html:not([data-style='oled'])[data-wireframe-glow='on'] .block-grid.c2",
  );
});

check("2.2 W189 .lp-telemetry-grid 拼缝挂在 html:not([data-style='oled']) 下", () => {
  assert.match(
    w189Flat,
    /html:not\(\[data-style='oled'\]\)\[data-wireframe-glow='on'\]\s*\.lp-telemetry-grid/,
    "缺 html:not([data-style='oled'])[data-wireframe-glow='on'] .lp-telemetry-grid",
  );
});

check('2.3 W189 内无正向 oled 拼缝规则（M3 不得继承负边距拼缝）', () => {
  const lines = w189.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/\.(block-grid\.c[23]|lp-telemetry-grid)/.test(line)) continue;
    if (!/data-style='oled'/.test(line)) continue;
    if (/not\(\[data-style='oled'\]\)/.test(line)) continue;
    assert.fail(`W189 第 ${i + 1} 行把 M3 也纳入拼缝：${line.trim()}`);
  }
});

/* ---------------- 3. M3+纯框分层（W216） ---------------- */

const w216Flat = flat(w216);
const w216Squash = squash(w216);

/** 后面 9 条都依赖 W216 区块本体：区块缺失时一律 fail-closed，绝不因空串而假绿。 */
function requireW216() {
  assert.ok(
    w216.length > 200,
    'W216 区块缺失（W217-B「ui/m3.css M3+纯框分层样式」尚未落盘），本节无法判定',
  );
}

check("3.1 W216 作用域为 html[data-style='oled'][data-wireframe-glow='on']", () => {
  requireW216();
  assert.match(
    w216Flat,
    /html\[data-style='oled'\]\[data-wireframe-glow='on'\]/,
    "缺 html[data-style='oled'][data-wireframe-glow='on'] 作用域前缀",
  );
});

check('3.2 W216 显式恢复 --wf-border 主题线框令牌', () => {
  requireW216();
  assert.ok(w216Squash.includes('--wf-border:'), '缺 --wf-border: 覆盖');
});

check('3.3 W216 显式恢复 --wf-hairline-block 主块分隔线令牌', () => {
  requireW216();
  assert.ok(w216Squash.includes('--wf-hairline-block:'), '缺 --wf-hairline-block: 覆盖');
});

check('3.4 W216 用 color-mix 恢复 --surface 表面层级（不写死颜色）', () => {
  requireW216();
  assert.ok(w216Squash.includes('--surface:color-mix('), '缺 --surface: color-mix( 覆盖');
});

check('3.5 W216 恢复陪看台三栏竖线 .see-obs-dock + .see-obs-dock', () => {
  requireW216();
  assert.match(
    w216Squash,
    /\.see-obs-dock\+\.see-obs-dock/,
    '缺 .see-obs-dock + .see-obs-dock 规则',
  );
});

/* ---------------- 4. M3+纯框红线（W216） ---------------- */

const FORBIDDEN = [
  ['raw-hex', /#[0-9a-fA-F]{3,8}\b/, '裸 hex 颜色'],
  ['numeric-rgba', /rgba?\(\s*\d/i, '数值 rgba()/rgb()'],
  ['gradient', /gradient\s*\(/i, '渐变函数'],
  ['backdrop-filter', /backdrop-filter/i, 'backdrop-filter'],
  ['drop-shadow', /drop-shadow/i, 'drop-shadow 滤镜'],
  ['keyframes', /@keyframes/i, '动画关键帧'],
  ['backdrop-override', /\.set-modal-backdrop/, '覆写弹窗遮罩层'],
  ['active-glow-override', /\.(?:opt-btn|filter-chip|active-glow)\b/, '覆写激活灯块'],
  ['big-blur-ge-4px', /0\s+0\s+(?:[4-9]|[1-9]\d)px/, '≥4px 大模糊（昂贵滤镜）'],
];

check('4.1 W216 红线：零裸色 / 零数值 rgba / 零渐变', () => {
  requireW216();
  for (const [name, re, desc] of FORBIDDEN.slice(0, 3)) {
    const m = w216.match(re);
    assert.ok(!m, `命中 ${name}（${desc}）：${m ? m[0] : ''}`);
  }
});

check('4.2 W216 红线：零昂贵滤镜（backdrop-filter / drop-shadow / ≥4px 大模糊）', () => {
  requireW216();
  for (const [name, re, desc] of [FORBIDDEN[3], FORBIDDEN[4], FORBIDDEN[8]]) {
    const m = w216.match(re);
    assert.ok(!m, `命中 ${name}（${desc}）：${m ? m[0] : ''}`);
  }
});

check('4.3 W216 红线：零动画（@keyframes / animation 声明）', () => {
  requireW216();
  const kf = w216.match(/@keyframes/i);
  assert.ok(!kf, '命中 @keyframes（动画关键帧）');
  const anim = w216.match(/(?:^|[\s;{])animation\s*:/i);
  assert.ok(!anim, '命中 animation: 声明');
});

check('4.4 W216 红线：不覆写遮罩层与激活灯块', () => {
  requireW216();
  for (const [name, re, desc] of [FORBIDDEN[6], FORBIDDEN[7]]) {
    const m = w216.match(re);
    assert.ok(!m, `命中 ${name}（${desc}）：${m ? m[0] : ''}`);
  }
});

check('4.5 W216 块内花括号配平（未截断、未漏右括号）', () => {
  requireW216();
  const open = (w216.match(/\{/g) || []).length;
  const close = (w216.match(/\}/g) || []).length;
  assert.equal(open, close, `花括号不配平：{ ${open} 个，} ${close} 个`);
});

/* ---------------- 汇总 ---------------- */

const failed = results.filter((r) => !r.ok);
results.forEach((r) => {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} · ${r.name}${r.ok ? '' : ' · ' + r.detail}`);
});
console.log('');
console.log(`结果：${results.length - failed.length}/${results.length} PASS，${failed.length} FAIL`);
process.exit(failed.length === 0 ? 0 : 1);
