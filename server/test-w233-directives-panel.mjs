// server/test-w233-directives-panel.mjs
//
// W233-C：主脑盯梢指令（directives）与临时控档覆盖（controlOverride）从 :3100 桥态
// 透传到 TARS 面板的只读视图。本测钉五件事：
//   ① 插件侧白名单化：字段裁剪 / 上限 16 / 优先级夹 0–10 / status 小写 / 去重；
//   ② 桥态优先、顶层兜底、都没有时绝不造空键；
//   ③ ui.js 纯视图模型：active 优先 → priority 降序 → expiresAt 升序，过期自动判定；
//   ④ 只读渲染：既有四段断言不破，空态给「主脑暂未下发额外盯梢指令」；
//   ⑤ 签名敏感性（否则刷新手势会吞掉指令变化）+ 静态红线。
//
// 夹具纪律：不启动 3100/3210，不改生产配置，不碰 qq-bridge/ 与 vivian/。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  MAX_LOW_POWER_DIRECTIVES,
  enrichLowPowerResponse,
  normalizeLowPowerControlOverride,
  normalizeLowPowerDirectives,
} from '../plugins/low-power/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_JS_PATH = path.resolve(__dirname, '../plugins/low-power/ui.js');
const NOW = Date.UTC(2026, 11, 3, 6, 0, 0);

function createMockDom() {
  function makeNode(tag, textContent = '') {
    let ownText = String(textContent || '');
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
      setAttribute(k, v) { this.attributes[k] = String(v); },
      addEventListener() {},
      replaceChildren(...kids) { this.children = kids; },
    };
    return node;
  }

  function flattenText(node) {
    if (!node) return '';
    const parts = [String(node.textContent || '')];
    for (const child of node.children || []) parts.push(flattenText(child));
    return parts.filter(Boolean).join(' ');
  }

  const document = {
    body: makeNode('body'),
    createElement: (tag) => makeNode(tag),
    createTextNode: (t) => makeNode('#text', t),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const ui = {
    el(tag, className, textContent) {
      const n = makeNode(tag, textContent == null ? '' : textContent);
      if (className) n.className = className;
      return n;
    },
  };

  return { document, ui, flattenText };
}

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

  const runnable = src
    .replace(/^\s*import\s+[^;]+;\s*$/gm, '')
    .replace(/\bexport\s+default\s+/g, 'globalThis.__LP_UI_EXPORT__ = ');

  vm.runInNewContext(runnable, sandbox, { filename: 'plugins/low-power/ui.js' });
  const helpers = sandbox.__LOW_POWER_UI_W231__;
  assert.ok(helpers, 'ui.js 必须暴露 __LOW_POWER_UI_W231__');
  assert.ok(sandbox.__LP_UI_EXPORT__, 'export default 必须能在沙箱里取到');
  return { helpers, ui, flattenText, src };
}

function directiveSet() {
  return [
    { id: 'd-low', roomKey: 'room:a', instruction: '低频盯梢', priority: 1, status: 'active', expiresAt: NOW + 600000 },
    { id: 'd-high', roomKey: 'room:b', instruction: '高频盯梢', priority: 9, status: 'active', expiresAt: NOW + 900000 },
    { id: 'd-soon', roomKey: 'room:c', instruction: '快到期盯梢', priority: 1, status: 'active', expiresAt: NOW + 60000 },
    { id: 'd-done', roomKey: 'room:a', instruction: '已命中盯梢', priority: 5, status: 'matched', expiresAt: null },
    { id: 'd-exp', roomKey: 'room:a', instruction: '早过期盯梢', priority: 3, status: 'active', expiresAt: NOW - 60000 },
  ];
}

// ── ① 插件侧白名单化 ────────────────────────────────────────────────────────
test('W233-01 normalizeLowPowerDirectives 白名单：字段裁剪 / 上限 / 夹值 / 去重', () => {
  const raw = [
    { id: ' d1 ', roomKey: 'room:1', instruction: '  盯梢\u0000第一行\n第二行  ', once: true, priority: 99, status: 'ACTIVE', expiresAt: '1700000000000', lastMatchedAt: null, secret: 'x' },
    { id: 'd1', instruction: '重复 id 必须丢掉', priority: 5 },
    { id: 'd2', instruction: '', priority: 1 },
    { id: 'd3', instruction: '优先级负数夹到 0', priority: -7, expiresAt: 'abc' },
    null,
    'not-object',
  ];
  const list = normalizeLowPowerDirectives(raw);
  assert.equal(list.length, 2);
  assert.deepEqual(Object.keys(list[0]).sort(), ['expiresAt', 'id', 'instruction', 'lastMatchedAt', 'once', 'priority', 'roomKey', 'status']);
  assert.equal(list[0].id, 'd1');
  assert.equal(list[0].instruction, '盯梢 第一行 第二行');
  assert.equal(list[0].priority, 10);
  assert.equal(list[0].status, 'active');
  assert.equal(list[0].expiresAt, 1700000000000);
  assert.equal(list[0].once, true);
  assert.equal(list[1].priority, 0);
  assert.equal(list[1].expiresAt, null);

  const many = Array.from({ length: 40 }, (_, i) => ({ id: 'x' + i, instruction: 'i' + i }));
  assert.equal(normalizeLowPowerDirectives(many).length, MAX_LOW_POWER_DIRECTIVES);
  assert.equal(normalizeLowPowerDirectives('nope').length, 0);
});

test('W233-02 normalizeLowPowerControlOverride：非法回 null，字段白名单', () => {
  assert.equal(normalizeLowPowerControlOverride(null), null);
  assert.equal(normalizeLowPowerControlOverride([1]), null);
  assert.equal(normalizeLowPowerControlOverride('paused'), null);
  const ov = normalizeLowPowerControlOverride({ paused: true, boosted: 'yes', pauseUntil: NOW, pulseOverrideUntil: 'x', pauseReason: ' 主脑处理长任务 ', extra: 1 });
  assert.deepEqual(Object.keys(ov).sort(), ['boosted', 'pauseReason', 'pauseUntil', 'paused', 'pulseOverrideUntil']);
  assert.equal(ov.paused, true);
  assert.equal(ov.boosted, false);
  assert.equal(ov.pauseUntil, NOW);
  assert.equal(ov.pulseOverrideUntil, null);
  assert.equal(ov.pauseReason, '主脑处理长任务');
});

// ── ② 桥态优先 / 顶层兜底 ───────────────────────────────────────────────────
test('W233-03 enrichLowPowerResponse：pipeline.directives 优先，顶层兜底，缺失不造键', async () => {
  const snapshot = {
    config: { mode: 'subtick', localModel: 'qwen' },
    stats: {},
    bridgeOnline: true,
    statsSource: 'live',
    notes: [],
  };

  const noKeys = await enrichLowPowerResponse(snapshot, { now: () => NOW });
  assert.deepEqual(noKeys.pipeline.directives, []);
  assert.equal(noKeys.pipeline.controlOverride, null);
  assert.equal(Object.prototype.hasOwnProperty.call(noKeys, 'directives'), false, '无桥态数据时不得外露 directives 键');

  const fromTop = await enrichLowPowerResponse({
    ...snapshot,
    directives: [{ id: 'top', instruction: '顶层指令', priority: 2 }],
    controlOverride: { boosted: true, pulseOverrideUntil: NOW + 30000 },
  }, { now: () => NOW });
  assert.equal(fromTop.pipeline.directives.length, 1);
  assert.equal(fromTop.pipeline.directives[0].id, 'top');
  assert.equal(fromTop.pipeline.controlOverride.boosted, true);

  const fromPipe = await enrichLowPowerResponse({
    ...snapshot,
    directives: [{ id: 'top-loses', instruction: '应被 pipeline 覆盖' }],
    pipeline: {
      directives: [{ id: 'pipe', instruction: '桥态指令', priority: 4 }],
      controlOverride: { paused: true, pauseReason: '长任务' },
    },
  }, { now: () => NOW });
  assert.equal(fromPipe.pipeline.directives.length, 1);
  assert.equal(fromPipe.pipeline.directives[0].id, 'pipe');
  assert.equal(fromPipe.pipeline.directives[0].priority, 4);
  assert.equal(fromPipe.pipeline.controlOverride.paused, true);
  assert.equal(fromPipe.pipeline.controlOverride.pauseReason, '长任务');
});

// ── ③ 纯视图模型排序与过期判定 ──────────────────────────────────────────────
test('W233-04 buildDirectivesView 排序 / 过期自动判定 / 覆盖徽标', () => {
  const { helpers } = loadUiInSandbox();
  const snapshot = { pipeline: { directives: directiveSet(), controlOverride: { boosted: true, pulseOverrideUntil: NOW + 120000 } } };
  const view = helpers.buildDirectivesView(snapshot, NOW);

  const ids = view.items.map((it) => it.id);
  assert.equal(ids.join(','), 'd-high,d-soon,d-low,d-done,d-exp', 'active 优先 → priority 降序 → expiresAt 升序，非 active 排后');
  assert.equal(view.activeCount, 3);
  assert.equal(view.items[4].status, 'expired', '过期时间已到的 active 必须显示为 expired');
  assert.equal(view.items[3].status, 'matched');
  assert.equal(view.items[0].remainingText, '15:00');
  assert.equal(view.items[2].remainingText, '10:00');
  assert.equal(view.overrideBadge.kind, 'boosted');
  assert.equal(view.overrideBadge.shortLabel, '主脑 5s 脉冲盯梢');

  const paused = helpers.buildDirectivesView({ pipeline: { controlOverride: { paused: true, pauseUntil: NOW + 90000, pauseReason: '长任务' } } }, NOW);
  assert.equal(paused.overrideBadge.kind, 'paused');
  assert.match(paused.overrideBadge.label, /主脑暂停中/);
  assert.match(paused.overrideBadge.label, /长任务/);
  assert.equal(paused.items.length, 0);

  const empty = helpers.buildDirectivesView({}, NOW);
  assert.equal(empty.totalCount, 0);
  assert.equal(empty.emptyText, '主脑暂未下发额外盯梢指令');
  assert.equal(empty.overrideBadge, null);
});

// ── ④ 只读渲染：四段不破 + 空态文案 ────────────────────────────────────────
test('W233-05 renderPipelineLoopSection 追加指令区且不动四段文案', () => {
  const { helpers, ui, flattenText } = loadUiInSandbox();
  const snapshot = {
    bridgeOnline: true,
    statsSource: 'live',
    pipeline: {
      stage: 'watching',
      heartbeat: { rateSec: 20, mode: 'steady', pulseRemainingMs: null, lastActionAt: NOW - 5000 },
      schedule: { mode: 'subtick' },
      counters: { ticks: 12, gateSkipped: 1, heartbeats: 4, llmCalls: 2, softWakes: 1, errors: 0 },
      recentSparks: [],
      directives: directiveSet(),
      controlOverride: { paused: true, pauseReason: '长任务' },
    },
    stats: { ticks: 12, gateSkipped: 1, heartbeats: 4, llmCalls: 2, softWakes: 1, errors: 0 },
  };
  const box = helpers.renderPipelineLoopSection(ui, snapshot, NOW);
  const flat = flattenText(box);
  assert.match(flat, /20s 稳态/);
  assert.match(flat, /主脑暂停中/);
  assert.match(flat, /主脑盯梢指令/);
  assert.match(flat, /高频盯梢/);
  assert.match(flat, /已过期/);

  const empty = helpers.renderPipelineLoopSection(ui, { bridgeOnline: false, pipeline: null }, NOW);
  assert.match(flattenText(empty), /主脑暂未下发额外盯梢指令/);
});

// ── ⑤ 签名敏感 + 静态红线 ──────────────────────────────────────────────────
test('W233-06 w231Signature 必须对 directives / controlOverride 变化敏感', () => {
  const { helpers } = loadUiInSandbox();
  const base = { bridgeOnline: true, statsSource: 'live', pipeline: { directives: directiveSet(), controlOverride: { boosted: true, pulseOverrideUntil: NOW + 120000 } } };
  const sig0 = helpers.w231Signature(base);

  const changedStatus = JSON.parse(JSON.stringify(base));
  changedStatus.pipeline.directives[0].status = 'matched';
  assert.notEqual(helpers.w231Signature(changedStatus), sig0, 'status 变化必须改签名');

  const changedPriority = JSON.parse(JSON.stringify(base));
  changedPriority.pipeline.directives[1].priority = 2;
  assert.notEqual(helpers.w231Signature(changedPriority), sig0, 'priority 变化必须改签名');

  const added = JSON.parse(JSON.stringify(base));
  added.pipeline.directives.push({ id: 'd-new', instruction: '新指令', priority: 6, status: 'active' });
  assert.notEqual(helpers.w231Signature(added), sig0, '新增指令必须改签名');

  const overrideOff = JSON.parse(JSON.stringify(base));
  overrideOff.pipeline.controlOverride = { paused: true };
  assert.notEqual(helpers.w231Signature(overrideOff), sig0, '控档覆盖变化必须改签名');

  assert.equal(helpers.w231Signature(JSON.parse(JSON.stringify(base))), sig0, '同一快照必须稳定');
});

test('W233-07 静态红线：零危险 DOM sink / 零裸 hex / 零数值 rgba / 零 backdrop / 零空 catch / 零非零圆角', () => {
  const src = fs.readFileSync(UI_JS_PATH, 'utf8');
  assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(src), false, '出现危险 DOM sink');
  assert.equal(/(?:[:\s,(])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/.test(src), false, '出现裸 #hex');
  assert.equal(/backdrop-filter\s*:/i.test(src), false, '出现 backdrop-filter');
  assert.equal(/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(src), false, '出现空 catch');
  assert.equal(/(?:style\.|cssText)[^\n;]*(?:#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d)/i.test(src), false, '出现内联色值');
  const radius = src.match(/border-radius\s*:\s*([^;}"'`]+)/gi) || [];
  for (const decl of radius) {
    const value = decl.split(':').slice(1).join(':').trim();
    assert.equal(/^(0|50%|var\(--[\w-]+\))$/.test(value), true, `违规圆角：${decl}`);
  }
});
