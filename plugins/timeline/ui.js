/**
 * timeline · 时间线（P1）
 * 竖向「时间 · 源 · 类型 · 摘要 · 时长」事件脉络；数据取自 /api/timeline?limit=50。
 * 范围（1h/6h/24h/全部）与「仅聊天事件」为前端过滤，默认 24h 全量；连续静默段折叠成一行。
 * 筛选 / 刷新为只读控件，用 span + tabIndex 承载（不造 <button>）；写动作才进 manifest.actions[]。
 *
 * R-F6：DOM 引用按页实例隔离——state 挂在 render 返回的 root 上，update 从 host 取回；
 * 不用模块级变量长期持有节点，切页后旧节点随 #page-body 脱离文档并被回收。
 */

'use strict';

import { noisePlaceholderEntry, partitionNoise, readFilterEnabled } from '../_shared/log-filter.js';

const RANGES = [
  { id: '1h', label: '1h', ms: 3600e3 },
  { id: '6h', label: '6h', ms: 21600e3 },
  { id: '24h', label: '24h', ms: 86400e3 },
  { id: 'all', label: '全部', ms: Infinity },
];

const GAP_MS = 10 * 60e3;

/* ---------- TUI 渲染层适配（S4） ----------
 * __TuiLog 由 ui/tui-log.js 提供（收口时由 index.html 挂接线）；全局缺失即回退旧读数板，
 * 不影响取数管线、接口与后端。TUI 面板只消费派生视图模型，不碰原始 rounds。 */
function tuiPanel() {
  return (typeof globalThis !== 'undefined' && globalThis.__TuiLog) || null;
}

function tuiEntryOf(r) {
  const level = r.ok === true ? 'OK' : (r.status === 'blocked' || r.hasBlocked) ? 'ERR' : 'INFO';
  const msg = ((r.summary || '').trim() || '无摘要') + ' · ' + typeOf(r) + (r.durMs ? ' · ' + durText(r.durMs) : '');
  return { time: fmtClock(r.from), level, src: sourceOf(r.key), msg };
}

/* ---------- SnowLuma 日志行并入（与控制台同一份 /api/logs 源） ----------
 * 时间线后端聚合不含 SnowLuma 原始日志；视图层额外拉 src=snowluma，按同一 TUI 条目
 * 形状并入面板。只消费只读 GET，不改时间线取数引擎与服务端聚合。 */
const SNOW_PARSE_RE = /^(\d{2}:\d{2}:\d{2}) \[([^\]]+)\] (.*)$/;

function snowEntryOf(line) {
  const text = String(line == null ? '' : line);
  const m = text.match(SNOW_PARSE_RE);
  const body = m ? m[3] : text;
  const Lib = tuiPanel();
  const level = Lib ? Lib.classifyLevel(body, 'snowluma') : 'INFO';
  return { time: m ? m[1] : '', level, src: 'snowluma', msg: body };
}

/** 读 DEBUG 噪音折叠开关；规则与设置键真源在 _shared/log-filter.js，缺键/失败默认开。 */
async function loadNoisePref(ctx, state) {
  try {
    const r = await ctx.api.get('/api/settings');
    state.filterNoise = readFilterEnabled(r);
  } catch {
    state.filterNoise = true;
  }
}

async function fetchSnowEntries(ctx, state) {
  try {
    const r = await ctx.api.get('/api/logs?src=snowluma');
    const lines = r && Array.isArray(r.lines) ? r.lines : [];
    const tail = lines.slice(-120);
    const view = state.filterNoise ? partitionNoise(tail) : { kept: tail, noise: [] };
    state.snowNoise = view.noise;
    state.snowEntries = view.kept.map(snowEntryOf);
  } catch {
    state.snowEntries = [];
    state.snowNoise = [];
  }
}

/** 并入时间线面板的 SnowLuma 条目：折叠态把占位行放顶部，展开态补回噪音行。 */
function snowViewEntries(state) {
  const kept = state.snowEntries || [];
  if (!state.filterNoise || !state.snowNoise || !state.snowNoise.length) return kept;
  if (state.expandNoise) {
    return [noisePlaceholderEntry(state.snowNoise.length, true)].concat(state.snowNoise.map(snowEntryOf), kept);
  }
  return [noisePlaceholderEntry(state.snowNoise.length, false)].concat(kept);
}

/* 面板视图模型：TUI 条目 + 与之一一对应的稳定键。
   折叠占位行放顶部（s:noiseBar），下方按「旧 → 新」铺回合与 SnowLuma 日志，
   这样底部追加新事件/新日志时前缀不变、恒走 appendEntries 逐字打出。 */
function timelineView(state, visible) {
  const entries = [];
  const keys = [];
  const snow = snowViewEntries(state);
  const headBar = snow.length && snow[0]._noiseToggle ? snow[0] : null;
  if (headBar) {
    entries.push(headBar);
    keys.push('s:noiseBar');
  }
  for (let i = visible.length - 1; i >= 0; i -= 1) {
    const r = visible[i];
    entries.push(tuiEntryOf(r));
    keys.push('r:' + roundKeyOf(r));
  }
  const snowBody = headBar ? snow.slice(1) : snow;
  snowBody.forEach((e) => {
    entries.push(e);
    keys.push('s:' + entrySig(e));
  });
  return { entries, keys };
}

/* ---------- 纯判定 / 格式化 ---------- */

function sourceOf(key) {
  if (!key) return '未知';
  if (key.startsWith('group:')) return '群 ' + key.slice(6);
  if (key.startsWith('private:')) return '私聊 ' + key.slice(8);
  return key;
}

function typeOf(r) {
  if (r.status === 'blocked' || r.hasBlocked) return '被拦';
  if ((r.sendCount || 0) > 0) return '已发送';
  if ((r.recvCount || 0) > 0) return '已接收';
  return '静默';
}

function stateOf(r) {
  if (r.ok === true) return 'state-ok';
  if (r.status === 'blocked') return 'state-down';
  return 'state-unknown';
}

function durText(ms) {
  if (!ms || ms <= 0) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  return m + '分' + (s % 60 ? ' ' + (s % 60) + 's' : '');
}

function fmtClock(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const m = iso.match(/(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : iso;
}

function inRange(r, now, ms) {
  if (!Number.isFinite(ms)) return true;
  return typeof r.start === 'number' && (now - r.start) <= ms;
}

function isChat(r) {
  return (r.sendCount || 0) > 0 || (r.recvCount || 0) > 0;
}

function closestScroller(node) {
  let cur = node;
  while (cur && cur !== document.body) {
    const ov = getComputedStyle(cur).overflowY;
    if (ov && ov !== 'visible' && ov !== 'clip') return cur;
    cur = cur.parentElement;
  }
  return node;
}

function roundsSignature(rounds) {
  return (rounds || []).map((r) => [
    r && r.start, r && r.end, r && r.key, r && r.summary, r && r.ok, r && r.status,
  ].join('~')).join('|');
}

/* ---------- 增量判定：稳定回合键 + SnowLuma 原始行指纹 ----------
 * 面板是追加快照：只要「新序列 = 已铺序列 + 尾部新增」，就只把尾部片段交给
 * appendEntries 逐字流出；一旦范围 / 仅聊天 / 噪音展开变化，或窗口滑出把头部顶掉，
 * 前缀不成立，退回 setEntries 全量重铺。 */
function roundKeyOf(r) {
  return [r.start || '', r.end || '', r.key || '', r.summary || '', r.status || '', r.ok].join('|');
}

function entrySig(e) {
  return [e.time, e.level, e.src, e.msg].join('|');
}

function isAppendOnly(prevKeys, nextKeys) {
  if (!prevKeys.length || nextKeys.length <= prevKeys.length) return false;
  for (let i = 0; i < prevKeys.length; i += 1) {
    if (prevKeys[i] !== nextKeys[i]) return false;
  }
  return true;
}

/* SnowLuma 尾巴指纹：轮询只改日志流时也要触发重绘（时间线 rounds 不变）。 */
function snowSig(state) {
  const kept = state.snowEntries || [];
  return kept.map(entrySig).join('|') + '#' + (state.snowNoise || []).length + (state.filterNoise ? '1' : '0');
}

/** 一轮取数的变化指纹：时间线 + SnowLuma 尾巴 + 噪音展开态。 */
function changeSig(r, rounds, state) {
  return (r && r.ok === false ? 'off' : 'on') + '|' + roundsSignature(rounds)
    + '|' + snowSig(state) + '|' + (state.expandNoise ? 'x' : '-');
}

/* 末行内容变化（典型：折叠噪音计数 88 → 91）：前缀全对、长度不变 ⇒ 只就地改末行文本，
   不重铺整屏，免得每轮轮询都把流清一遍。 */
function tailOnlyChanged(prevKeys, nextKeys) {
  if (!prevKeys.length || prevKeys.length !== nextKeys.length) return false;
  for (let i = 0; i < prevKeys.length - 1; i += 1) {
    if (prevKeys[i] !== nextKeys[i]) return false;
  }
  return prevKeys[prevKeys.length - 1] !== nextKeys[nextKeys.length - 1];
}

function patchTailRow(tui, entry) {
  const rows = tui && tui.stream ? tui.stream.children : null;
  const row = rows && rows.length ? rows[rows.length - 1] : null;
  const text = row && typeof row.querySelector === 'function' ? row.querySelector('.tlx-type-text') : null;
  if (!text) return false;
  text.textContent = entry.msg;
  return true;
}

/* ---------- readout 读数板 ---------- */

/* 时间线不画引导线：摘要列吃满剩余宽度；固定列只留时长 / 时间，源与类型并入摘要行元信息。 */
const COLS = [
  { cls: 'led', label: '' },
  { cls: 'name', label: '摘要' },
  { cls: 'http', label: '时长' },
  { cls: 'time', label: '时间' },
];

function readoutBoard(ui, rows, head) {
  const wrap = ui.el('div', 'readout-wrap');
  const board = ui.el('div', 'readout');
  if (head) {
    const h = ui.el('div', 'readout-head');
    COLS.forEach((c) => h.appendChild(ui.el('span', c.cls === 'leader' ? 'leader' : (c.cls === 'time' ? 'ro-time' : 'ro-' + c.cls), c.label || '')));
    board.appendChild(h);
  }
  rows.forEach((r) => {
    const row = ui.el('div', 'readout-row');
    COLS.forEach((c, i) => {
      const cell = ui.el('span', c.cls === 'leader' ? 'leader' : (c.cls === 'time' ? 'ro-time' : 'ro-' + c.cls));
      if (c.cls === 'name') cell.style.flex = '1 1 auto';
      if (c.cls === 'http' || c.cls === 'time') { cell.style.minWidth = '0'; cell.style.overflow = 'hidden'; }
      const v = r == null ? null : r[i];
      if (v instanceof Node) cell.appendChild(v);
      else { cell.textContent = v == null ? '' : String(v); if (cell.textContent) cell.title = cell.textContent; }
      row.appendChild(cell);
    });
    board.appendChild(row);
  });
  wrap.appendChild(board);
  return wrap;
}

/* ---------- 派生视图模型 ---------- */

function visibleRounds(rounds, rangeMs, chatOnly, now) {
  return (rounds || []).filter((r) => inRange(r, now, rangeMs) && (!chatOnly || isChat(r)));
}

/* chip 计数：范围档按 rounds 现数（不叠加仅聊天过滤，与控制台源计数同口径）；
   仅聊天档数命中发言的会话段。SnowLuma 行并入面板显示，不进分段计数。 */
function countRounds(rounds, now) {
  const out = { chat: 0 };
  RANGES.forEach((rg) => {
    out[rg.id] = (rounds || []).filter((r) => inRange(r, now, rg.ms)).length;
  });
  out.chat = (rounds || []).filter((r) => isChat(r)).length;
  return out;
}

/* 相邻两段间隔 > 10 分钟则插一行静默折叠段。 */
function buildRows(ui, rounds) {
  const rows = [];
  let prevEnd = null;
  rounds.forEach((r) => {
    if (prevEnd != null && typeof r.start === 'number' && r.start - prevEnd > GAP_MS) {
      const mins = Math.max(1, Math.round((r.start - prevEnd) / 60000));
      rows.push([null, '—— 静默 ' + mins + ' 分 ——', null, null]);
    }
    const led = ui.el('span', 'led');
    led.classList.add(stateOf(r));
    const label = (r.summary || '').trim() || '无摘要';
    const metaText = sourceOf(r.key) + ' · ' + typeOf(r);

    const nameCell = ui.el('span', 'ro-name');
    const labelEl = ui.el('span', 'ellipsis', label);
    labelEl.title = metaText;
    nameCell.appendChild(labelEl);

    const endCell = ui.el('span');
    endCell.title = (r.from || '') + (r.to ? '～' + r.to : '');
    const timeSpan = ui.el('span', null, (r.from || '') + (r.to ? '～' + r.to : ''));
    const jump = ui.el('a', 'btn-mini', '▸');
    jump.setAttribute('href', '#console');
    jump.style.textDecoration = 'none';
    jump.title = '定位到控制台 · ' + metaText;
    endCell.appendChild(timeSpan);
    endCell.appendChild(jump);
    rows.push([led, nameCell, durText(r.durMs), endCell]);
    prevEnd = typeof r.end === 'number' ? r.end : r.start;
  });
  return rows;
}

/* 密度条：按当前范围分 24 格，有事件亮、静默暗。 */
function buildDensity(ui, rounds, rangeMs, now) {
  const bar = ui.el('div', 'meter track');
  const BUCKETS = 24;
  const span = Number.isFinite(rangeMs) ? rangeMs : Math.max(...rounds.map((r) => now - r.start), 1);
  const counts = new Array(BUCKETS).fill(0);
  rounds.forEach((r) => {
    if (typeof r.start !== 'number') return;
    const ago = now - r.start;
    const idx = Math.min(BUCKETS - 1, Math.max(0, Math.floor((1 - ago / span) * BUCKETS)));
    counts[idx] += 1;
  });
  for (let i = 0; i < BUCKETS; i++) {
    const cell = ui.el('div', 'cell');
    if (counts[i] > 0) cell.classList.add('is-on');
    bar.appendChild(cell);
  }
  return bar;
}

/* ---------- 只读控件（span 承载，不是写动作，不进 actions[]） ---------- */

/* 范围 / 仅聊天 / 刷新是本地只读控件：用 span + tabIndex 承接，Enter/Space 等价点击。
   写动作才进 manifest.actions[]，本文件不造 <button>。 */
function onActivate(el, fn) {
  el.tabIndex = 0;
  el.addEventListener('click', (e) => fn(e));
  el.addEventListener('keydown', (e) => {
    if (!e || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    fn(e);
  });
  return el;
}

function renderControls(ui, state, handlers) {
  const head = ui.el('div', 'panel-head');
  const chipRow = ui.el('div', 'chip-row');
  chipRow.setAttribute('role', 'radiogroup');
  chipRow.setAttribute('aria-label', '时间范围');

  const rangeChips = RANGES.map((rg) => {
    const chip = ui.el('span', 'filter-chip');
    chip.dataset.v = rg.id;
    chip.setAttribute('role', 'radio');
    chip.setAttribute('aria-checked', state.range === rg.id ? 'true' : 'false');
    if (state.range === rg.id) chip.classList.add('is-active');
    chip.appendChild(ui.el('span', 'chip-label', rg.label));
    const count = ui.el('span', 'chip-count', '0');
    chip.appendChild(count);
    onActivate(chip, () => handlers.onPickRange(rg.id));
    chipRow.appendChild(chip);
    return { chip, count };
  });

  const chatChip = ui.el('span', 'filter-chip');
  const chatCount = ui.el('span', 'chip-count', '0');
  chatChip.setAttribute('role', 'switch');
  chatChip.setAttribute('aria-checked', state.chatOnly ? 'true' : 'false');
  if (state.chatOnly) chatChip.classList.add('is-active');
  chatChip.appendChild(ui.el('span', 'chip-label', '仅聊天'));
  chatChip.appendChild(chatCount);
  onActivate(chatChip, () => handlers.onToggleChat());
  chipRow.appendChild(chatChip);
  head.appendChild(chipRow);

  const actions = ui.el('div', 'head-actions');
  const refresh = ui.el('span', 'tool-btn', '刷新');
  onActivate(refresh, () => handlers.onRefresh());
  actions.appendChild(refresh);
  head.appendChild(actions);

  /* 选中态只切高亮与 aria，不重建头部（保住焦点）；计数从已有 rounds 现数，不加接口。 */
  const sync = (counts) => {
    if (counts) {
      rangeChips.forEach(({ chip, count }) => { count.textContent = String(counts[chip.dataset.v] || 0); });
      chatCount.textContent = String(counts.chat || 0);
    }
    rangeChips.forEach(({ chip }) => {
      const on = chip.dataset.v === state.range;
      chip.classList.toggle('is-active', on);
      chip.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    const chatOn = !!state.chatOnly;
    chatChip.classList.toggle('is-active', chatOn);
    chatChip.setAttribute('aria-checked', chatOn ? 'true' : 'false');
  };

  return { head, sync, actions };
}

/* ---------- 动作按钮（声明化） ---------- */

/* 按钮一律由宿主按 manifest.actions[] 渲染；本插件无写动作，
   故 host 为空容器。渲染器未上线时只告警一次，不留老按钮兜底。 */
let actionsWarned = false;

function mountActions(ctx, host) {
  const acts = ctx && ctx.actions;
  if (!acts || typeof acts.render !== 'function') {
    if (!actionsWarned) {
      actionsWarned = true;
      console.warn('[timeline] ctx.actions 未提供，本页不渲染动作按钮');
    }
    return;
  }
  try {
    acts.render(host, { selection: [] });
  } catch (e) {
    if (!actionsWarned) {
      actionsWarned = true;
      console.warn('[timeline] ctx.actions.render 失败：' + (e && e.message ? e.message : String(e)));
    }
  }
}

/* ---------- 渲染 ---------- */

function renderBody(ui, state, bodyBox, r, rounds, now, opts) {
  const full = !!(opts && opts.full);
  if (!r || r.ok === false) {
    bodyBox.replaceChildren();
    state.renderedEntries = [];
    state.renderedKeys = [];
    bodyBox.appendChild(ui.emptyState('桥接不在线，只显示本机状态', '', '时间线接口当前不可用，恢复后此处按时间竖向排列事件脉络。'));
    return;
  }
  const range = RANGES.find((x) => x.id === state.range) || RANGES[2];
  const visible = visibleRounds(rounds, range.ms, state.chatOnly, now);

  const T = tuiPanel();
  if (T) {
    const view = timelineView(state, visible);
    const entries = view.entries;
    const keys = view.keys;
    if (!state.tui) {
      state.tui = T.buildPanel({ title: 'TIMELINE · 事件脉络', entries, variant: 'stream' });
      /* 占位行点击：折叠 / 展开 DEBUG 噪音组；条目身份按 renderedEntries 顺序对齐。 */
      state.tui.root.addEventListener('click', (e) => {
        const row = e.target && typeof e.target.closest === 'function'
          ? e.target.closest('.tlx-stream-row, .tlx-row')
          : null;
        if (!row) return;
        const rows = Array.prototype.filter.call(state.tui.stream.children, (n) => n.classList
          && (n.classList.contains('tlx-stream-row') || n.classList.contains('tlx-row')));
        const idx = rows.indexOf(row);
        const ent = state.renderedEntries[idx];
        if (row.classList.contains('is-noise-toggle') || (ent && ent._noiseToggle)) {
          state.expandNoise = !state.expandNoise;
          renderBody(ui, state, state.bodyBox, state.lastResult, state.rounds, Date.now(), { full: true });
        }
      });
      state.renderedEntries = entries;
      state.renderedKeys = keys;
      bodyBox.replaceChildren(state.tui.root);
      return;
    }
    /* 若顶部折叠噪音条计数变化，就地刷新其文本，不破坏后续增量追加判据。 */
    if (!full && entries[0] && entries[0]._noiseToggle && state.renderedEntries[0] && state.renderedEntries[0]._noiseToggle
      && entries[0].msg !== state.renderedEntries[0].msg && state.tui.stream && state.tui.stream.firstElementChild) {
      const barText = state.tui.stream.firstElementChild.querySelector('.tlx-type-text');
      if (barText) barText.textContent = entries[0].msg;
    }
    const appendOnly = isAppendOnly(state.renderedKeys, keys);
    const tailOnly = !appendOnly && tailOnlyChanged(state.renderedKeys, keys);
    if (full || (!appendOnly && !tailOnly)) {
      state.tui.setEntries(entries);
    } else if (appendOnly) {
      /* 尾部新增：只交增量片段，已有行 DOM 与滚动位置都不动。 */
      state.tui.appendEntries(entries.slice(state.renderedKeys.length));
    } else if (!patchTailRow(state.tui, entries[entries.length - 1])) {
      state.tui.setEntries(entries);
    }
    state.renderedEntries = entries;
    state.renderedKeys = keys;
    /* 复用既有 panel：只有脱离文档时才挂回；已在位时不清空 bodyBox，
       避免重挂节点把 .tlx-stream 的滚动位置归零。 */
    if (state.tui.root.parentNode !== bodyBox) bodyBox.replaceChildren(state.tui.root);
    return;
  }

  bodyBox.replaceChildren();
  const density = buildDensity(ui, visible, range.ms, now);
  bodyBox.appendChild(density);

  if (!visible.length) {
    bodyBox.appendChild(ui.emptyState('该范围内无事件', 'P1 · /api/timeline', '调整范围或取消「仅聊天事件」后，此处列出对应时间段的事件脉络。'));
    return;
  }
  bodyBox.appendChild(readoutBoard(ui, buildRows(ui, visible), true));
}

export default {
  stage: 'P1',

  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks');
    const state = {
      bodyBox: null, lastSig: '',
      range: '24h', chatOnly: true, rounds: null, lastResult: null,
      tui: null, snowEntries: [], snowNoise: [],
      filterNoise: true, expandNoise: false,
      renderedEntries: [], renderedKeys: [], controls: null,
    };
    root.__timelineState = state;

    /* 紧凑布局：不再造 `.block-head`（事件脉络标题层），只留一行范围 chips +
       仅聊天开关 + 刷新，下面紧贴流式终端框。少一层头，框就能吃满视口。 */
    const block = ui.el('div', 'block');
    const blockBody = ui.el('div', 'block-body');
    block.appendChild(blockBody);
    const controlsBox = ui.el('div', 'timeline-controls');
    state.bodyBox = ui.el('div', 'timeline-panel-body');
    blockBody.appendChild(controlsBox);
    blockBody.appendChild(state.bodyBox);
    root.appendChild(block);

    const r = await ctx.api.get('/api/timeline?limit=50');
    const rounds = r && Array.isArray(r.rounds) ? r.rounds : [];
    state.rounds = rounds;
    state.lastResult = r;
    await loadNoisePref(ctx, state);
    await fetchSnowEntries(ctx, state);
    const now = Date.now();

    const repaint = (opts) => renderBody(ui, state, state.bodyBox, state.lastResult, state.rounds, Date.now(), opts);

    const reload = async () => {
      const rr = await ctx.api.get('/api/timeline?limit=50');
      state.lastResult = rr;
      state.rounds = rr && Array.isArray(rr.rounds) ? rr.rounds : [];
      await fetchSnowEntries(ctx, state);
      repaint();
      controls.sync(countRounds(state.rounds, Date.now()));
    };

    const controls = renderControls(ui, state, {
      onPickRange: (id) => { state.range = id; controls.sync(countRounds(state.rounds, Date.now())); repaint({ full: true }); },
      onToggleChat: () => { state.chatOnly = !state.chatOnly; controls.sync(countRounds(state.rounds, Date.now())); repaint({ full: true }); },
      onRefresh: () => { void reload(); },
    });
    controlsBox.appendChild(controls.head);
    state.controls = controls;
    controls.sync(countRounds(state.rounds, now));

    mountActions(ctx, controls.actions);

    renderBody(ui, state, state.bodyBox, r, rounds, now);
    state.lastSig = changeSig(r, rounds, state);
    return root;
  },

  async update(ctx, host) {
    const st = host && host.__timelineState;
    if (!host || !st || !st.bodyBox || !st.bodyBox.isConnected) return;
    const r = await ctx.api.get('/api/timeline?limit=50');
    const rounds = r && Array.isArray(r.rounds) ? r.rounds : [];
    await loadNoisePref(ctx, st);
    await fetchSnowEntries(ctx, st);
    /* 变化指纹带上 SnowLuma 尾巴与噪音态：只有时间线没动、日志流有新增时也要重绘，
       否则新日志永远流不出来。 */
    const sig = changeSig(r, rounds, st);
    if (sig === st.lastSig) return;
    const scroller = closestScroller(host);
    const prevTop = scroller.scrollTop;
    st.lastSig = sig;
    st.rounds = rounds;
    st.lastResult = r;
    renderBody(ctx.ui, st, st.bodyBox, r, rounds, Date.now());
    if (st.controls) st.controls.sync(countRounds(rounds, Date.now()));
    scroller.scrollTop = prevTop;
  },
};
