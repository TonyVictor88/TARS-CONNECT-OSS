// server/test-w231-lowpower-panel.mjs
//
// W231-D：low-power 面板新增「独立小模型运行时实况 / 四段式态势感知闭环 / Recent Sparks」。
// 本测只做三件事：
//   ① 把 ui.js 丢进 vm 沙箱，直接验纯视图模型与零风险渲染器（不启动壳层）；
//   ② 静态红线：零危险 DOM sink、零裸 hex、零数值 rgba、零非零圆角、零 backdrop/box-shadow、零空 catch；
//   ③ 结构约束：三个 block 只在 render() 建一次；runtime/pipeline 变化必须进 signatureOf（否则刷新被吞）。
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
      // 与真实 DOM 对齐：写 textContent 会清掉既有子节点（replaceSection 依赖这一语义）。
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

  function flattenText(node) {
    if (!node) return '';
    if (typeof node === 'string') return node;
    const parts = [];
    if (node.textContent) parts.push(node.textContent);
    if (Array.isArray(node.children)) {
      for (const ch of node.children) parts.push(flattenText(ch));
    }
    return parts.join(' ').trim();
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

  return { document, ui, flattenText };
}

/**
 * ui.js 顶层是壳层模块：剥离 import、把 `export default {...}` 改写成 const 绑定，
 * 否则 vm.runInNewContext 会在 `export` 上直接 Unexpected token。
 */
function loadUiInSandbox() {
  const src = fs.readFileSync(UI_JS_PATH, 'utf8');
  const { document, ui, flattenText } = createMockDom();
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

  // 顶层 export default 在 vm 里非法：改写成挂到 globalThis 的赋值，沙箱即可取到默认导出。
  const runnable = src
    .replace(/^\s*import\s+[^;]+;\s*$/gm, '')
    .replace(/\bexport\s+default\s+/g, 'globalThis.__LP_UI_EXPORT__ = ');

  vm.runInNewContext(runnable, sandbox, { filename: 'plugins/low-power/ui.js' });
  const helpers = sandbox.__LOW_POWER_UI_W231__;
  assert.ok(helpers, 'ui.js 必须暴露 __LOW_POWER_UI_W231__');
  assert.ok(sandbox.__LP_UI_EXPORT__, 'export default 必须能在沙箱里取到');
  return { helpers, pure: sandbox.__LP_UI_EXPORT__.__pure, ui, flattenText, src };
}

function newFragmentOf(src) {
  const start = src.indexOf('W231-D：独立小模型运行时实况');
  const end = src.indexOf("/* ---------- 基础控件 ---------- */", start);
  assert.equal(start > 0, true, 'W231-D 新增段必须存在');
  assert.equal(end > start, true, 'W231-D 新增段必须落在基础控件之前');
  return src.slice(start, end);
}

function w231CssOf(src) {
  return src.split('\n').filter((l) => l.indexOf('.lp-w231') >= 0).join('\n');
}

// ── ① 静态红线 ──────────────────────────────────────────────────────────────
test('W231-01 全文件红线：零危险 DOM sink / 零裸 hex / 零 backdrop / 零违规圆角 / 零空 catch', () => {
  const src = fs.readFileSync(UI_JS_PATH, 'utf8');
  assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(src), false, '出现危险 DOM sink');
  assert.equal(/(?:[:\s,(])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/.test(src), false, '出现裸 #hex');
  assert.equal(/\bbackdrop-filter\s*:/i.test(src), false, '出现 backdrop-filter');
  assert.equal(/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(src), false, '出现空 catch');
  const radius = src.match(/border-radius\s*:\s*([^;}"'`]+)/gi) || [];
  radius.forEach((hit) => {
    const val = hit.split(':').slice(1).join(':').replace(/!important/i, '').trim();
    assert.match(val, /^(?:0(?:px)?|50%|var\(--[a-z0-9-_]+\)|none|inherit|initial)$/i, '违规 border-radius: ' + val);
  });
});

test('W231-02 新增段红线：零数值 rgba / 零 box-shadow / 零硬编码色 / 只用 .lp-telemetry-card', () => {
  const src = fs.readFileSync(UI_JS_PATH, 'utf8');
  const frag = newFragmentOf(src);
  assert.equal(/\b(?:rgba?|hsla?)\s*\(\s*(?:\d|\.\d)/i.test(frag), false, '新增段出现数值 rgba/hsl');
  assert.equal(/box-shadow\s*:/i.test(frag), false, '新增段出现 box-shadow');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(frag), false, '新增段出现裸 hex');
  assert.equal(/backdrop-filter/i.test(frag), false, '新增段出现 backdrop-filter');
  assert.equal(/lp-telemetry-cell/.test(frag), false, '不许使用未定义的 .lp-telemetry-cell');
  assert.equal(/lp-telemetry-card/.test(frag), true, '必须复用 .lp-telemetry-card');
});

test('W231-03 新增 CSS：色彩只走 var(--...)', () => {
  const src = fs.readFileSync(UI_JS_PATH, 'utf8');
  const css = w231CssOf(src);
  assert.equal(css.length > 0, true, '必须注入 .lp-w231-* 样式');
  const colorDecls = css.match(/(?:^|[;{\s])(?:background|color|border-color|border)\s*:\s*([^;}\n]+)/g) || [];
  assert.equal(colorDecls.length > 0, true, '应有颜色相关声明');
  colorDecls.forEach((decl) => {
    assert.match(decl, /var\(--/, '颜色声明必须走 :root 变量: ' + decl.trim());
  });
});

// ── ② 结构约束：block 只建一次 + 签名必须覆盖新字段 ────────────────────────
test('W231-04 三个 block 只在 render() 建一次，applyStatus 只更新内容', () => {
  const src = fs.readFileSync(UI_JS_PATH, 'utf8');
  ['独立小模型运行时实况（对等 LMC 仪表阵列）', '四段式态势感知闭环 & 动态心率条', '小脑最近思考流（Recent Sparks）']
    .forEach((title) => {
      const hits = src.split(title).length - 1;
      assert.equal(hits, 1, title + ' 必须只出现一次（轮询里重复建块会翻倍）');
    });
  assert.match(src, /st\.runtimeBox/, '必须挂 st.runtimeBox');
  assert.match(src, /st\.pipelineBox/, '必须挂 st.pipelineBox');
  assert.match(src, /st\.sparksBox/, '必须挂 st.sparksBox');
  const s = src.indexOf('function applyStatus(');
  const e = src.indexOf('async function refresh(', s);
  assert.equal(s > 0 && e > s, true, 'applyStatus 必须存在');
  assert.equal(src.slice(s, e).includes('makeBlock('), false, 'applyStatus 里绝不能再建 block');
  assert.match(src.slice(s, e), /renderW231Sections\(/, 'applyStatus 必须调用 W231 刷新');
});

test('W231-05 signatureOf 覆盖 runtime/pipeline/sparks：字段变了签名必须变（否则刷新被吞）', () => {
  const { pure } = loadUiInSandbox();
  const base = {
    runtime: { status: 'running', vramMiB: 1024, ctxUsed: 10 },
    pipeline: { heartbeat: { mode: 'steady', rateSec: 20 }, counters: { softWakes: 0 }, recentSparks: [] },
  };
  const s0 = pure.signatureOf(base);

  const vramUp = pure.signatureOf({ ...base, runtime: { ...base.runtime, vramMiB: 2048 } });
  assert.notEqual(vramUp, s0, 'VRAM 变化必须改变签名');

  const statusDown = pure.signatureOf({ ...base, runtime: { ...base.runtime, status: 'stopped' } });
  assert.notEqual(statusDown, s0, '进程状态变化必须改变签名');

  const pulse = pure.signatureOf({ ...base, pipeline: { ...base.pipeline, heartbeat: { mode: 'pulse', rateSec: 5 } } });
  assert.notEqual(pulse, s0, '心率模式变化必须改变签名');

  const spark = pure.signatureOf({ ...base, pipeline: { ...base.pipeline, recentSparks: [{ at: 1, verdict: 'wake', sparkSummary: 'x' }] } });
  assert.notEqual(spark, s0, '思考流变化必须改变签名');

  assert.equal(pure.signatureOf({ ...base }), s0, '同一份快照签名必须稳定');
});

// ── ③ 运行时实况 ────────────────────────────────────────────────────────────
test('W231-06 runtime 读数：VRAM/Context/KV/tok·s/槽位/累计全部按格式输出', () => {
  const { helpers, ui, flattenText } = loadUiInSandbox();
  const view = helpers.buildRuntimeMetricsView({
    runtime: {
      profile: 'standalone', endpointId: 'standalone:8084', model: 'gemma-4-e4b',
      status: 'running', pid: 18420, uptimeSec: 1800,
      vramMiB: 10420, vramTotalMiB: 24576, rssMiB: 1420,
      ctxUsed: 1380, ctxMax: 8192, kvCacheRatio: 0.168, kvCacheTokens: 1380, kvPrefixHitRatio: 0.82,
      promptTokPerSec: 412.5, genTokPerSec: 38.4, slotsBusy: 0, slotsTotal: 1,
      totalPromptTokens: 142800, totalPredictedTokens: 11200, activeError: null,
    },
  });
  const byKey = Object.fromEntries(view.cards.map((c) => [c.key, c]));
  assert.equal(view.cards.length, 8);
  assert.equal(byKey.vram.value, '10420 / 24576 MiB');
  assert.equal(byKey.ctx.value, '1380 / 8192');
  assert.equal(byKey.kv.value, '16.8% · 82%');
  assert.equal(byKey.slots.value, '0 / 1');
  assert.equal(byKey.prompt_tps.value, '412.5 t/s');
  assert.equal(byKey.gen_tps.value, '38.4 t/s');
  assert.equal(byKey.tokens.value, '142.8K / 11.2K');
  assert.equal(byKey.proc.value, 'PID 18420 · 正常');

  const dom = helpers.renderRuntimeMetricsSection(ui, {
    runtime: { profile: 'standalone', endpointId: 'standalone:8084', status: 'stopped', activeError: 'standalone_8084_stopped' },
  });
  const domText = flattenText(dom);
  assert.match(domText, /standalone_8084_stopped/);
  assert.equal(domText.includes('lmc_offline_backoff'), false);

  const sanitized = helpers.buildRuntimeMetricsView({ runtime: { profile: 'standalone', status: 'degraded', activeError: 'lmc_offline_backoff' } });
  assert.equal(sanitized.activeError, '');
});

test('W231-07 runtime 缺字段：全部降级为 —，绝不显示假 0', () => {
  const { helpers } = loadUiInSandbox();
  const view = helpers.buildRuntimeMetricsView({});
  assert.equal(view.status, 'stopped');
  view.cards.forEach((c) => {
    assert.notEqual(c.value, '0 MiB');
    assert.equal(typeof c.value, 'string');
  });
  assert.equal(view.cards.find((c) => c.key === 'vram').value, '—');
  assert.equal(view.cards.find((c) => c.key === 'kv').value, '—');
});

// ── ④ 四段式闭环 & 心率条 ──────────────────────────────────────────────────
test('W231-08 pipeline：5s 脉冲 / 20s 稳态 / 离线磁盘快照横幅', () => {
  const { helpers, ui, flattenText } = loadUiInSandbox();
  const now = 1764730000000;
  const pulse = helpers.buildPipelineLoopView({
    pipeline: {
      bridgeOnline: true, statsSource: 'live',
      heartbeat: { rateSec: 5, mode: 'pulse', pulseRemainingMs: (4 * 60 + 12) * 1000 },
      schedule: { conversationState: 'ongoing', nextTickAt: now + 90 * 1000, nextReason: 'pulse_active', suppressedThemesCount: 2 },
      counters: { gateSkipped: 14, softWakes: 3 },
    },
  }, now);
  assert.equal(pulse.stages[0].value, '5s 脉冲 · 剩 04:12');
  assert.equal(pulse.stages[1].value, '距下次感知 01:30 · pulse_active');
  assert.equal(pulse.stages[2].value, 'ongoing · Gate0 拦截 14');
  assert.equal(pulse.stages[3].value, '软唤醒 3 / 抑制主题 2');
  assert.equal(pulse.showDiskCacheBanner, false);

  const offlineDom = helpers.renderPipelineLoopSection(ui, {
    pipeline: {
      bridgeOnline: false, statsSource: 'disk_cache',
      heartbeat: { rateSec: 20, mode: 'steady', pulseRemainingMs: 0 },
      schedule: { conversationState: 'resting', nextReason: 'quiet_cache', suppressedThemesCount: 0 },
      counters: { gateSkipped: 5, softWakes: 1 },
    },
  }, now);
  const offlineText = flattenText(offlineDom);
  assert.match(offlineText, /20s 稳态/);
  assert.match(offlineText, /QQ 桥 :3100 离线 · 显示磁盘最近快照（非虚假 0）/);
});

test('W231-09 pipeline 空快照：四段仍在、不报错、不编数', () => {
  const { helpers } = loadUiInSandbox();
  const view = helpers.buildPipelineLoopView({});
  assert.equal(view.stages.length, 4);
  assert.equal(view.stages[0].value, '20s 稳态');
  assert.equal(view.stages[1].value, '待命 · 待命');
  assert.equal(view.stages[3].value, '软唤醒 0 / 抑制主题 0');
});

// ── ⑥ 真两轮刷新：runtime 字段变化后容器内容确实换掉 ────────────────────────
test('W231-11 renderW231Sections 两轮：runtime 变化后画面内容真更新（不是只改签名）', () => {
  const { helpers, ui, flattenText } = loadUiInSandbox();
  const st = { runtimeBox: ui.el('div'), pipelineBox: ui.el('div'), sparksBox: ui.el('div'), w231Sig: '' };
  const ctx = { ui };
  helpers.renderW231Sections(ctx, st, {
    runtime: { status: 'running', endpointId: 'standalone:8084', vramMiB: 1024, vramTotalMiB: 8192 },
    pipeline: { heartbeat: { mode: 'steady', rateSec: 20 } },
  });
  const first = flattenText(st.runtimeBox);
  assert.match(first, /1024 \/ 8192 MiB/);

  helpers.renderW231Sections(ctx, st, {
    runtime: { status: 'running', endpointId: 'standalone:8084', vramMiB: 4096, vramTotalMiB: 8192 },
    pipeline: { heartbeat: { mode: 'pulse', rateSec: 5 } },
  });
  const second = flattenText(st.runtimeBox);
  assert.match(second, /4096 \/ 8192 MiB/, '第二轮必须换成新读数');
  assert.equal(second.includes('1024 / 8192 MiB'), false, '旧内容必须被清掉');
  assert.match(flattenText(st.pipelineBox), /5s 脉冲/, '心率条也要跟着换');

  // 同一份快照重复渲染：签名相同必须短路，不重建（防抖）。
  const before = st.w231Sig;
  helpers.renderW231Sections(ctx, st, {
    runtime: { status: 'running', endpointId: 'standalone:8084', vramMiB: 4096, vramTotalMiB: 8192 },
    pipeline: { heartbeat: { mode: 'pulse', rateSec: 5 } },
  });
  assert.equal(st.w231Sig, before, '同快照签名不变，应短路');
});

// ── ⑤ Recent Sparks ────────────────────────────────────────────────────────
test('W231-10 sparks：最多 5 条、兼容旧 note、空态兜底', () => {
  const { helpers, ui, flattenText } = loadUiInSandbox();
  const emptyDom = helpers.renderRecentSparksSection(ui, { pipeline: { recentSparks: [] } });
  assert.match(flattenText(emptyDom), /暂无小脑念头记录/);

  const six = Array.from({ length: 6 }, (_, i) => ({
    at: 1764730000000 + i * 60000,
    verdict: i === 0 ? 'wake_explore_or_plan' : 'stay_quiet',
    confidence: 0.85,
    sparkSummary: i === 5 ? '第6条应被截断' : '念头摘要 ' + (i + 1),
    themeKey: 'theme_' + (i + 1),
    conversationState: 'ongoing',
  }));
  six[1] = { at: 1764730060000, note: '旧格式兼容笔记' };

  const listDom = helpers.renderRecentSparksSection(ui, { pipeline: { recentSparks: six } });
  assert.equal(listDom.children.length, 5, '最多渲染 5 条（第 6 条必须截断）');
  const listText = flattenText(listDom);
  assert.match(listText, /wake_explore_or_plan/);
  assert.match(listText, /旧格式兼容笔记/);
  assert.equal(listText.includes('第6条应被截断'), false);
});
