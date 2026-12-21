// server/test-w232-panel-wiring.mjs
//
// W232-B：low-power 面板的四类接线缺陷回归——
//   ① Number(null) === 0 假零：所有读数先过 lpHasNum，缺值一律「—」，绝不渲染 0；
//   ② VRAM 卡 vramScope==='card' 两例：卡显存 / RSS 并排，缺 rss 时给「RSS — / 卡显存」；
//   ③ resolveAwarenessTrustView 三态：lmc_offline 不误杀 W179 五卡、独立端点在跑剔除该旗、核心阻断仍判不可信；
//   ④ Recent Sparks 兼容旧 note 与 saw/feeling/topic/branch。
// 加载方式与 test-w231-lowpower-panel.mjs 一致：剥离 import，`export default` 改写成
// `globalThis.__LP_UI_EXPORT__ = `（用 const 在 vm 里取不到，W231-D 已实证）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_JS_PATH = path.resolve(__dirname, '../plugins/low-power/ui.js');

function createMockDom() {
  function makeNode(tag, text = '') {
    let ownText = String(text || '');
    const node = {
      tagName: String(tag || '').toUpperCase(),
      className: '',
      children: [],
      attributes: Object.create(null),
      style: Object.create(null),
      get textContent() { return ownText; },
      set textContent(v) {
        ownText = String(v == null ? '' : v);
        if (ownText === '') node.children.length = 0;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      setAttribute(k, v) {
        this.attributes[k] = String(v);
      },
      addEventListener() {},
      removeEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    return node;
  }

  const document = {
    head: makeNode('head'),
    body: makeNode('body'),
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => makeNode('#text', text),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const ui = {
    el(tag, className, text) {
      const n = makeNode(tag, text == null ? '' : text);
      if (className) n.className = className;
      return n;
    },
  };

  return { document, ui };
}

function loadUiInSandbox() {
  const src = fs.readFileSync(UI_JS_PATH, 'utf8');
  const { document, ui } = createMockDom();
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
    Map,
    Set,
    document,
    window: null,
    globalThis: null,
    setTimeout: () => 0,
    clearTimeout: () => {},
    registerPlugin: () => {},
    TARS_PLUGINS: {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const runnable = src
    .replace(/^\s*import\s+[^;]+;\s*$/gm, '')
    .replace(/\bexport\s+default\s+/g, 'globalThis.__LP_UI_EXPORT__ = ');

  vm.runInNewContext(runnable, sandbox, { filename: 'plugins/low-power/ui.js' });
  const helpers = sandbox.__LOW_POWER_UI_W231__;
  assert.ok(helpers, 'ui.js 必须暴露 __LOW_POWER_UI_W231__');
  assert.ok(sandbox.__LP_UI_EXPORT__, 'export default 必须能在沙箱里取到');
  return { helpers, ui, src };
}

/** 取一个顶层函数的源码段，用于断言「里面不许再出现 Number.isFinite(Number(x)) 假零写法」。 */
function fnSourceOf(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.equal(start > 0, true, name + ' 必须存在');
  const end = src.indexOf('\n}\n', start);
  assert.equal(end > start, true, name + ' 必须能取到函数体结尾');
  return src.slice(start, end + 3);
}

const { helpers, src: UI_SRC } = loadUiInSandbox();
const {
  buildRuntimeMetricsView,
  buildPipelineLoopView,
  buildRecentSparksView,
  resolveAwarenessTrustView,
  lpHasNum,
} = helpers;

function cardOf(view, key) {
  const found = view.cards.find((c) => c.key === key);
  assert.ok(found, '缺少读数卡 ' + key);
  return found;
}

// ── ① 假零 ──────────────────────────────────────────────────────────────────
test('W232-01 lpHasNum：null / undefined / 空串 / boolean 都不是数字', () => {
  [null, undefined, '', true, false, '   ', NaN, 'abc', {}].forEach((bad) => {
    assert.equal(lpHasNum(bad), false, '不应认成数字：' + JSON.stringify(bad));
  });
  [0, '0', 12.5, '4096'].forEach((okVal) => {
    assert.equal(lpHasNum(okVal), true, '应认成数字：' + JSON.stringify(okVal));
  });
});

test('W232-02 假零四例：null 读数渲染成「—」，绝不出现 0 / 0 MiB、RSS 0 MiB、0 / 98304', () => {
  const view = buildRuntimeMetricsView({
    runtime: {
      profile: 'lmc',
      status: 'running',
      vramMiB: null,
      vramTotalMiB: null,
      rssMiB: null,
      ctxUsed: null,
      ctxMax: 98304,
      kvCacheTokens: null,
      kvCacheRatio: null,
      kvPrefixHitRatio: null,
      slotsBusy: null,
      slotsTotal: null,
      totalPromptTokens: 61,
      totalPredictedTokens: null,
      pid: null,
      uptimeSec: null,
    },
  });
  assert.equal(cardOf(view, 'vram').value, '—', 'vram 无值必须是 —');
  assert.equal(cardOf(view, 'vram').sub, 'RSS —', 'rss 无值必须是 RSS —');
  assert.equal(cardOf(view, 'ctx').value, '— / 98304', '只有 max 时必须是 — / max');
  assert.equal(cardOf(view, 'ctx').sub, 'KV —', 'kvCacheTokens 无值必须是 KV —');
  assert.equal(cardOf(view, 'tokens').value, '61 / —', 'tokens 只缺一侧也只该缺那一侧');
  assert.equal(cardOf(view, 'kv').value, '—', 'KV 比率与命中都缺时整卡 —');
  assert.equal(cardOf(view, 'slots').value, '—', '槽位缺值时不得是 0 / 0');

  const flat = JSON.stringify(view);
  ['0 / 0 MiB', 'RSS 0 MiB', '0 / 98304', '0.0% · 0%', '0 / 0'].forEach((bad) => {
    assert.equal(flat.includes(bad), false, '出现假零渲染：' + bad);
  });
});

test('W232-03 空串与布尔值同样按缺值处理', () => {
  const view = buildRuntimeMetricsView({
    runtime: { vramMiB: '', vramTotalMiB: '', ctxUsed: '', ctxMax: '', totalPromptTokens: '', totalPredictedTokens: '', vramScope: 'card', rssMiB: false },
  });
  assert.equal(cardOf(view, 'vram').value, '—');
  assert.equal(cardOf(view, 'vram').sub, '卡显存', 'card scope 且无 rss 时给「卡显存」');
  assert.equal(cardOf(view, 'ctx').value, '—');
  assert.equal(cardOf(view, 'tokens').value, '—');
});

test('W232-04 buildRuntimeMetricsView 源码里不再残留 Number.isFinite(Number(...)) 假零写法', () => {
  const fn = fnSourceOf(UI_SRC, 'buildRuntimeMetricsView');
  assert.equal(/Number\.isFinite\(\s*Number\(/.test(fn), false, '仍存在把 null 兜成 0 的 Number.isFinite(Number(x))');
  assert.equal(/==\s*null\s*\?\s*0/.test(fn), false, '仍存在 null 兜 0');
  const hits = fn.match(/lpHasNum\(/g) || [];
  assert.ok(hits.length >= 12, 'lpHasNum 应覆盖 vram/rss/ctx/kv/slots/tokens/pid/uptime 等，实际 ' + hits.length);
});

// ── ② card scope ───────────────────────────────────────────────────────────
test('W232-05 vramScope=card：显存与 RSS 并排，sub 带「卡显存」标记', () => {
  const view = buildRuntimeMetricsView({
    runtime: { vramMiB: 8540, vramTotalMiB: 20480, vramScope: 'card', rssMiB: 3849, ctxUsed: 1380, ctxMax: 8192, kvCacheTokens: 2048 },
  });
  assert.equal(cardOf(view, 'vram').value, '8540 / 20480 MiB');
  assert.equal(cardOf(view, 'vram').sub, 'RSS 3849 MiB · 卡显存');
  assert.equal(cardOf(view, 'ctx').value, '1380 / 8192');
  assert.equal(cardOf(view, 'ctx').sub, 'KV 2048 tok');
});

test('W232-06 vramScope=card 但缺 vramMiB：值「—」、sub 仍标「卡显存」', () => {
  const view = buildRuntimeMetricsView({ runtime: { vramScope: 'card', vramMiB: null, rssMiB: 3849 } });
  assert.equal(cardOf(view, 'vram').value, '—');
  assert.equal(cardOf(view, 'vram').sub, 'RSS 3849 MiB · 卡显存');
});

// ── ③ 态势可信度 ───────────────────────────────────────────────────────────
test('W232-07 trustView：lmc_offline 单独出现不误杀 W179 五卡', () => {
  const trust = resolveAwarenessTrustView(
    { profile: 'lmc', lmcOnline: false },
    { present: true, telemetryW179: true, lmcOnline: false, degradedFlags: ['lmc_offline'] },
  );
  assert.equal(trust.isStandaloneOnline, false);
  assert.equal(trust.hasBlockingFlag, false);
  assert.equal(trust.teleTrusted, true, 'lmc_offline 不是核心阻断，五卡应可信');
  assert.deepEqual(trust.effectiveFlags, ['lmc_offline']);
  assert.equal(trust.lmcCardLabel, 'LMC 8080');
});

test('W232-08 trustView：独立端点在跑时剔除 lmc_offline，卡片标题切「独立端点 :port」', () => {
  const trust = resolveAwarenessTrustView(
    { profile: 'standalone', activeEndpointOnline: true, standalonePort: 8084 },
    { present: true, telemetryW179: true, lmcOnline: false, degradedFlags: ['lmc_offline', 'bridge_offline'] },
  );
  assert.equal(trust.isStandaloneOnline, true);
  assert.deepEqual(trust.effectiveFlags, ['bridge_offline'], 'lmc_offline 必须被剔除，其余照留');
  assert.equal(trust.lmcCardLabel, '独立端点 :8084');
  assert.equal(trust.lmcValue, '在线');
  assert.equal(trust.degradedText, '降级：bridge_offline');
});

test('W232-09 trustView：核心阻断（vivian_offline）与遥测缺失都必须判不可信', () => {
  const blocked = resolveAwarenessTrustView(
    { profile: 'lmc' },
    { present: true, telemetryW179: true, lmcOnline: true, degradedFlags: ['vivian_offline'] },
  );
  assert.equal(blocked.hasBlockingFlag, true);
  assert.equal(blocked.teleTrusted, false, '核心阻断必须判不可信');

  const noTele = resolveAwarenessTrustView({ profile: 'lmc' }, { present: true, telemetryW179: false, degradedFlags: [] });
  assert.equal(noTele.teleTrusted, false, ':3220 未升级时不能当成可信');

  const noAw = resolveAwarenessTrustView({ profile: 'lmc' }, { present: false, telemetryW179: true, degradedFlags: [] });
  assert.equal(noAw.teleTrusted, false, '接口未就绪时不能当成可信');
});

test('W232-10 trustView 已接线：renderAwareness / Hero 都用它裁决，tele 卡片保留标题节点', () => {
  const awFn = fnSourceOf(UI_SRC, 'renderAwareness');
  assert.match(awFn, /resolveAwarenessTrustView\(s, aw\)/, 'renderAwareness 必须用快照 + aw 求裁决');
  assert.match(awFn, /trust\.teleTrusted/, 'teleTrusted 必须来自裁决');
  assert.match(awFn, /trust\.effectiveFlags/, '降级横幅必须用 effectiveFlags');
  assert.match(awFn, /tele\.lmc\.k\.textContent = trust\.lmcCardLabel/, '卡片标题必须能切成独立端点');
  const heroFn = fnSourceOf(UI_SRC, 'renderHero');
  assert.match(heroFn, /st\.ledLmcT\.textContent = heroTrust\.lmcCardLabel/, 'Hero 迷你灯标题同样要切');
  assert.match(UI_SRC, /st\.tele\[key\] = \{ k, v, sub \}/, 'addTeleCards 必须保存标题节点');
  assert.equal(/['"]LMC 8080 在线['"]/.test(UI_SRC), false, '不得再有写死的「LMC 8080 在线」标题');
});

// ── ④ Recent Sparks 兼容 ───────────────────────────────────────────────────
test('W232-11 sparks：兼容旧 note 与 saw / feeling / topic / branch', () => {
  const legacy = buildRecentSparksView({ pipeline: { recentSparks: [{ at: 1764746400000, note: '旧格式兼容笔记' }] } });
  assert.equal(legacy.items.length, 1);
  assert.equal(legacy.items[0].summary, '旧格式兼容笔记');
  assert.equal(legacy.items[0].verdict, 'legacy_note');

  const modern = buildRecentSparksView({
    pipeline: {
      recentSparks: [{
        at: 1764746400000,
        saw: '群里没人接话',
        feeling: '有点空',
        topic: '深夜闲聊',
        branch: 'wake_explore_or_plan',
        confidence: 0.42,
      }],
    },
  });
  assert.equal(modern.items[0].summary, '群里没人接话');
  assert.equal(modern.items[0].themeKey, '深夜闲聊');
  assert.equal(modern.items[0].confidenceText, '42%');

  const structured = buildRecentSparksView({
    pipeline: { recentSparks: [{ at: 1764746400000, sparkSummary: '结构化摘要优先', saw: '不该出现' }] },
  });
  assert.equal(structured.items[0].summary, '结构化摘要优先', 'sparkSummary 优先级最高');

  const empty = buildRecentSparksView({});
  assert.equal(empty.isEmpty, true);
  assert.equal(empty.items.length, 0);
});

test('W232-12 sparks 新字段必须进 w231Signature，否则内容变化会被旧签名吞掉', () => {
  const base = { pipeline: { recentSparks: [{ at: 1, saw: 'A' }] } };
  const changed = { pipeline: { recentSparks: [{ at: 1, saw: 'B' }] } };
  assert.notEqual(helpers.w231Signature(base), helpers.w231Signature(changed), 'saw 变化必须改签名');
  const topicA = { pipeline: { recentSparks: [{ at: 1, topic: '甲' }] } };
  const topicB = { pipeline: { recentSparks: [{ at: 1, topic: '乙' }] } };
  assert.notEqual(helpers.w231Signature(topicA), helpers.w231Signature(topicB), 'topic 变化必须改签名');
});

// ── 补充：动态心率 / :3100 lastActivityAt ──────────────────────────────────
test('W232-13 心率：显式 pulse 无 pulseRemainingMs 仍认 pulse；20s 稳态不许掉成 5s', () => {
  const pulse = buildPipelineLoopView({ pipeline: { heartbeat: { mode: 'pulse' } } }, 1000);
  assert.equal(pulse.stages[0].value, '5s 脉冲 · 剩 00:00');

  const steady = buildPipelineLoopView({ pipeline: { heartbeat: { mode: 'steady', rateSec: 20 } } }, 1000);
  assert.equal(steady.stages[0].value, '20s 稳态');

  const sleep = buildPipelineLoopView({ pipeline: { heartbeat: { mode: 'sleep', rateSec: 60 } } }, 1000);
  assert.equal(sleep.stages[0].value, '60s 休眠');
});

test('W232-14 :3100 lastActivityAt（ISO 串）能外推下次感知，不再一律「待命」', () => {
  const last = Date.parse('2026-12-03T10:00:00+08:00');
  const view = buildPipelineLoopView(
    { pipeline: { heartbeat: { mode: 'steady', rateSec: 20, lastActivityAt: '2026-12-03T10:00:00+08:00' } } },
    last + 10000,
  );
  assert.match(view.stages[1].value, /^距下次感知 00:10 · /, '应按 lastActivityAt + 20s 外推，剩 10s');

  const asNumber = buildPipelineLoopView(
    { pipeline: { heartbeat: { mode: 'pulse', rateSec: 5, lastActivityAt: last } } },
    last + 1000,
  );
  assert.match(asNumber.stages[1].value, /^距下次感知 00:04 · /);

  const nothing = buildPipelineLoopView({ pipeline: {} }, last);
  assert.equal(nothing.stages[1].value, '待命 · 待命', '无任何时间线索时才回待命');
});
