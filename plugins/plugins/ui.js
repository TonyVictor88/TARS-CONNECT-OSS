'use strict';

/**
 * plugins · 插件管理页（分组列表 · 照 DSH 插件页骨架）
 *
 * 四组（内置优先，同一插件不重复出现）：
 *  - 运行中：enabled === true && status === 'ok'
 *  - 已停用：enabled === false || status === 'disabled'
 *  - 内置  ：protected === true
 *  - 异常  ：status === 'broken'
 *
 * 启停 / 安装等写接口统一走 _shared/write-client 写闸（内部现签一次性令牌、进程内防连点、按钮过渡态）；
 * 重载 / 诊断为只读直连。后端业务错误由写闸归一成可读提示，不静默吞错。
 * update(ctx, host)：签名未变零增删；变了只改行内部，归属变化时移动行节点，不整页重建。
 */

import { buildMeter } from '../_shared/readout.js';
import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';

const GROUP_DEFS = [
  { id: 'running', title: '运行中' },
  { id: 'disabled', title: '已停用' },
  { id: 'builtin', title: '内置' },
  { id: 'broken', title: '异常' },
];

const MENU_ITEMS = [
  { action: 'reload', label: '重载' },
  { action: 'doctor', label: '诊断' },
  { action: 'manifest', label: '查看 manifest' },
  { action: 'copy-id', label: '复制 id' },
  { action: 'open', label: '查看页面' },
];
const CONFIRM_MS = 4000;
const ID_RE_HINT = '^[a-z0-9-]{1,32}$';
/* 与后端 ZIP_IMPORT_MAX_BYTES 对齐的前端预检上限（20 MB）；超限直接本地拦下，不发请求。 */
const INSTALL_MAX_BYTES = 20 * 1024 * 1024;

/* R-F6：DOM 引用与交互选择按页实例隔离——inst 挂在 render 返回的 root 上
   （root.__pluginsState），update 从 host 取回；不用模块级变量长期持有节点。 */
function freshUiState() {
  return {
    selectedId: null,
    actions: null,
    example: null,
    exampleLoaded: false,
    filterText: '',
    addOpen: false,
    originFilter: 'all',
  };
}

/* ctx.actions 缺失时只告警一次，且不画任何动作按钮（禁止老按钮兜底）。 */
let ACTIONS_WARNED = false;

function actionsApi(ctx) {
  if (ctx && ctx.actions && typeof ctx.actions.render === 'function') return ctx.actions;
  if (!ACTIONS_WARNED) {
    ACTIONS_WARNED = true;
    console.warn('[plugins] ctx.actions 不可用：动作按钮不渲染（不回退自造按钮）');
  }
  return null;
}

/* 非动作控件（导航 / 复制 / 筛选 / 面板开合 / 只读诊断）用 span[tabindex] 承接，
   Enter/Space 等价点击；本文件不再造 <button>，写动作只在 manifest.actions[] 声明。 */
function onActivate(el, fn) {
  el.tabIndex = 0;
  el.addEventListener('click', fn);
  el.addEventListener('keydown', (e) => {
    if (!e || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    fn(e);
  });
  return el;
}

/* ------------------------------------------------------------------ */
/* 纯判定                                                              */
/* ------------------------------------------------------------------ */

function isProtected(p) {
  return !!p && (p.protected === true || p.id === 'plugins');
}

function routeCount(p) {
  return Array.isArray(p.routes) ? p.routes.length : 0;
}

function groupOf(p) {
  if (isProtected(p)) return 'builtin';
  if (p.status === 'broken') return 'broken';
  if (p.enabled === false || p.status === 'disabled') return 'disabled';
  if (p.enabled === true && p.status === 'ok') return 'running';
  return 'disabled';
}

/* 来源分类：legacy=老 TARS 面板已有功能迁移；successor=兜底；new=本仓新增。
   origin 字段由 manifest 经 /api/plugins 透出；缺失时按 id 兜底，再缺归 new。 */
const LEGACY_IDS = ['overview', 'console', 'timeline', 'snowluma', 'monitor', 'archive', 'gate', 'mood', 'see', 'bridge'];
const SUCCESSOR_IDS = ['guardian'];
const ORIGIN_LABEL = { legacy: '基础功能', successor: '兜底', new: '新增' };
const COMPOSITION_LABEL = {
  native: '原生',
  'mcp-stdio': 'MCP·stdio',
  'mcp-http': 'MCP·http',
  cli: 'CLI',
  sidecar: 'Sidecar',
  proxy: '代理',
  'ui-only': '纯界面',
};
const ORIGIN_CHIPS = [
  { id: 'all', label: '全部' },
  { id: 'legacy', label: '基础功能' },
  { id: 'new', label: '新增' },
  { id: 'successor', label: '兜底' },
];

function originOf(p) {
  if (!p) return 'new';
  if (p.origin === 'legacy' || p.origin === 'successor' || p.origin === 'new') return p.origin;
  if (LEGACY_IDS.includes(p.id)) return 'legacy';
  if (SUCCESSOR_IDS.includes(p.id)) return 'successor';
  return 'new';
}

/* 方括号状态标记：与状态灯并存；标记文本不染色（颜色由 CSS 限定在三色内） */
function bracketOf(p) {
  if (isProtected(p)) return '[BUILTIN]';
  if (p.status === 'broken') return '[ERR]';
  if (p.enabled === false || p.status === 'disabled') return '[OFF]';
  if (p.enabled === true && p.status === 'ok') return '[OK]';
  return '[WARN]';
}

function lampClass(p) {
  if (p.status === 'broken') return 'state-down';
  if (p.enabled === false || p.status === 'disabled') return 'state-unknown';
  if (p.status === 'ok') return 'state-ok';
  return 'state-degraded';
}

function switchLabel(p) {
  if (isProtected(p)) return '内置';
  return p.enabled === true ? '运行中' : '已停用';
}

function metaText(p) {
  const parts = [p.id, 'v' + (p.version || '未返回'), routeCount(p) + ' 路由'];
  return parts.join(' · ');
}

/* readout 读数板（按页实例隔离，不持模块级节点）：替代壳层 ui.table/infoTable。 */
function readoutBoard(ui, cols, rows, head) {
  const wrap = ui.el('div', 'readout-wrap');
  const board = ui.el('div', 'readout');
  if (head) {
    const h = ui.el('div', 'readout-head');
    cols.forEach((c) => h.appendChild(ui.el('span', (c.cls === 'leader' ? 'leader' : 'ro-' + c.cls), c.label || '')));
    board.appendChild(h);
  }
  (rows || []).forEach((r) => {
    const row = ui.el('div', 'readout-row');
    cols.forEach((c, i) => {
      const cell = ui.el('span', (c.cls === 'leader' ? 'leader' : 'ro-' + c.cls));
      const v = r == null ? null : r[i];
      if (v instanceof Node) {
        cell.appendChild(v);
      } else {
        cell.textContent = v == null ? '' : String(v);
        if (cell.textContent) cell.title = cell.textContent;
      }
      row.appendChild(cell);
    });
    board.appendChild(row);
  });
  wrap.appendChild(board);
  return wrap;
}

const PAIR_COLS = [
  { cls: 'name', label: '项' },
  { cls: 'addr', label: '取值' },
];

const ROUTE_COLS = [
  { cls: 'name', label: '路径' },
  { cls: 'addr', label: '插件' },
  { cls: 'http', label: '方法' },
  { cls: 'time', label: 'UI' },
];

const FOLD_LINES = 8;
const FOLD_CHARS = 400;

function shouldFoldText(text) {
  const t = String(text == null ? '' : text);
  return t.split('\n').length > FOLD_LINES || t.length > FOLD_CHARS;
}

function countTextLines(text) {
  return String(text == null ? '' : text).split('\n').length;
}

/* FileReader 读文件为 base64（剥掉 dataURL 前缀）；失败 reject 原始错误。 */
function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || '');
      const comma = url.indexOf(',');
      resolve(comma >= 0 ? url.slice(comma + 1) : url);
    };
    reader.onerror = () => reject(reader.error || new Error('read_failed'));
    reader.readAsDataURL(file);
  });
}

/* 折叠块：原生 <details>，默认收起；复制从变量取原文，不带行号 */
function buildCodeFold(ui, opts) {
  const name = opts.name || '';
  const lang = opts.lang || 'JSON';
  const text = opts.text == null ? '' : String(opts.text);
  const meta = opts.meta || '';

  const details = ui.el('details', 'code-fold');
  details.open = false;
  details.setAttribute('aria-expanded', 'false');

  const summaryEl = ui.el('summary', 'cf-summary');
  const mark = ui.el('span', 'cf-mark', '[+]');
  const nm = ui.el('span', 'cf-name', name);
  const metaEl = ui.el('span', 'cf-meta', meta);
  summaryEl.appendChild(mark);
  summaryEl.appendChild(nm);
  summaryEl.appendChild(metaEl);

  const body = ui.el('div', 'cf-body');
  const bar = ui.el('div', 'cf-bar');
  bar.appendChild(ui.el('span', 'cf-lang', lang));
  const copyBtn = ui.el('span', 'btn-mini', '复制');
  bar.appendChild(copyBtn);

  const pre = ui.el('pre', 'cf-code');
  const code = ui.el('code');
  text.split('\n').forEach((line, i) => {
    code.appendChild(ui.el('span', 'cf-ln', String(i + 1)));
    code.appendChild(ui.el('span', 'cf-line', line));
  });
  pre.appendChild(code);
  body.appendChild(bar);
  body.appendChild(pre);
  details.appendChild(summaryEl);
  details.appendChild(body);

  const sync = () => {
    const open = details.open === true;
    details.setAttribute('aria-expanded', open ? 'true' : 'false');
    mark.textContent = open ? '[-]' : '[+]';
  };
  details.addEventListener('toggle', sync);
  summaryEl.addEventListener('keydown', (e) => {
    if (!e || e.key !== 'Enter') return;
    e.preventDefault();
    details.open = !details.open;
    sync();
  });
  onActivate(copyBtn, async () => {
    try {
      await navigator.clipboard.writeText(text);
      copyBtn.textContent = '已复制';
    } catch {
      copyBtn.textContent = 'Ctrl+C';
    }
  });
  sync();
  return details;
}

/* ---------- 启用比例刻度条：统一走 _shared/readout.js#buildMeter ---------- */

function ratioPct(num, den) {
  if (!den || den <= 0) return 0;
  const pct = Math.round((Number(num) / Number(den)) * 100);
  return Math.max(0, Math.min(100, pct));
}

function applyRatioMeter(ref, pct, num, den, state, reason) {
  if (!ref) return;
  let text = pct + '% · ' + num + ' / ' + den;
  if (reason) text += ' · ' + reason;
  ref.setValue(pct, text, state);
}

function pluginSignature(plugins) {
  if (plugins == null) return 'plugins:null';
  const items = Array.isArray(plugins.items) ? plugins.items : [];
  const parts = ['plugins:ok', String(items.length)];
  items.forEach((p) => {
    parts.push([
      p.id, p.name || '', p.version || '', p.stage || '',
      String(p.enabled === true), String(p.status || ''),
      String(p.protected === true), String(routeCount(p)),
      Array.isArray(p.composition) ? p.composition.join(',') : '',
    ].join('~'));
  });
  return parts.join('|');
}

/* ------------------------------------------------------------------ */
/* DOM 构建（全部 createElement + textContent，不拼字符串 DOM）          */
/* ------------------------------------------------------------------ */

function buildRowNode(ui, p, state) {
  const row = ui.el('div', 'tui-row');
  row.dataset.pid = p.id;

  const gutter = ui.el('span', 'tui-gutter');
  row.appendChild(gutter);

  const lamp = ui.el('span', 'led');
  lamp.classList.add(lampClass(p));
  row.appendChild(lamp);

  row.appendChild(ui.el('span', 'tui-bracket', bracketOf(p)));

  const main = ui.el('div', 'tui-row-main');
  const line1 = ui.el('div', 'tui-row-line1');
  line1.appendChild(ui.el('span', 'tui-row-name', p.name || p.id));
  line1.appendChild(ui.stageMark(p.stage || 'P2'));
  const origin = originOf(p);
  const badge = ui.el('span', 'tag tag-origin-' + origin, ORIGIN_LABEL[origin]);
  badge.title = origin === 'legacy' ? '老 TARS 面板已有功能迁移而来' : origin === 'successor' ? '兜底守护能力' : '本仓新增能力';
  line1.appendChild(badge);
  const comps = Array.isArray(p.composition) ? p.composition : [];
  comps.forEach((comp) => {
    const label = COMPOSITION_LABEL[comp] || comp;
    const cb = ui.el('span', 'tag', label);
    cb.dataset.composition = comp;
    cb.style.border = '1px solid var(--line-strong)';
    cb.style.color = (comp === 'mcp-stdio' || comp === 'mcp-http')
      ? 'var(--led-hi)'
      : (comp === 'cli' || comp === 'sidecar')
        ? 'var(--warn)'
        : 'var(--fg-2)';
    line1.appendChild(cb);
  });
  main.appendChild(line1);
  row.dataset.origin = origin;
  main.appendChild(ui.el('span', 'tui-row-meta', metaText(p)));
  main.appendChild(ui.el('span', 'tui-row-error'));
  row.appendChild(main);

  const end = ui.el('div', 'tui-row-end');

  const sw = ui.el('span', 'led-switch');
  sw.setAttribute('role', 'switch');
  sw.tabIndex = 0;
  sw.setAttribute('aria-label', '启用 ' + (p.name || p.id));
  sw.appendChild(ui.el('span', 'thumb'));
  sw.appendChild(ui.el('span', 'label', switchLabel(p)));
  end.appendChild(sw);

  const moreBtn = ui.el('span', 'more-btn', '⋯');
  moreBtn.setAttribute('aria-haspopup', 'menu');
  moreBtn.tabIndex = 0;
  end.appendChild(moreBtn);

  const menu = ui.el('div', 'more-menu');
  menu.hidden = true;
  MENU_ITEMS.forEach((item) => {
    const mi = ui.el('span', 'menu-item', item.label);
    mi.dataset.action = item.action;
    mi.tabIndex = 0;
    menu.appendChild(mi);
  });
  end.appendChild(menu);

  row.appendChild(end);

  if (state.selectedId === p.id) row.classList.add('is-active');
  applyRowStateNode(ui, row, p, state);
  return row;
}

function applyRowStateNode(ui, row, p, state) {
  const lamp = row.querySelector('.led');
  if (lamp) {
    [...lamp.classList].forEach((c) => { if (c.indexOf('state-') === 0) lamp.classList.remove(c); });
    lamp.classList.add(lampClass(p));
  }

  const bracket = row.querySelector('.tui-bracket');
  if (bracket) bracket.textContent = bracketOf(p);

  const name = row.querySelector('.tui-row-name');
  if (name) name.textContent = p.name || p.id;
  const meta = row.querySelector('.tui-row-meta');
  if (meta) meta.textContent = metaText(p);
  const mark = row.querySelector('.stage-mark');
  if (mark) {
    const stage = p.stage || 'P2';
    mark.dataset.stage = stage;
    mark.textContent = stage;
  }
  const err = row.querySelector('.tui-row-error');
  if (err) {
    err.textContent = p.status === 'broken' ? (p.error || 'Problem') : '';
  }

  const sw = row.querySelector('.led-switch');
  if (sw) {
    const checked = p.enabled === true;
    sw.setAttribute('aria-checked', checked ? 'true' : 'false');
    const label = sw.querySelector('.label');
    if (label) label.textContent = switchLabel(p);
    const locked = isProtected(p);
    if (locked) {
      sw.disabled = true;
      sw.setAttribute('disabled', '');
      sw.setAttribute('aria-disabled', 'true');
      sw.title = '内置插件不可停用';
    } else {
      sw.disabled = false;
      sw.removeAttribute('disabled');
      sw.removeAttribute('aria-disabled');
      sw.title = '';
    }
  }

  const gutter = row.querySelector('.tui-gutter');
  if (gutter) gutter.textContent = row.classList.contains('is-active') ? '> ' : '';
}

function refreshGroupEmpty(ui, lists) {
  Object.values(lists).forEach((list) => {
    if (!list) return;
    const rows = [...list.children].filter((n) => n.classList && n.classList.contains('tui-row') && !n.hidden);
    let empty = list.querySelector('.tui-group-empty');
    if (rows.length === 0) {
      if (!empty) {
        empty = ui.el('div', 'tui-group-empty', '无');
        list.appendChild(empty);
      }
    } else if (empty) {
      empty.remove();
    }
  });
}

function renderRoutesInto(ui, refs, items, filterText) {
  if (!refs.routeList) return;
  const q = (filterText || '').trim().toLowerCase();
  const rows = [];
  items.forEach((p) => {
    (Array.isArray(p.routes) ? p.routes : []).forEach((r) => {
      rows.push({
        id: p.id,
        method: r.method || 'GET',
        path: r.path || '',
        ui: '/plugins/' + p.id + '/ui.js',
      });
    });
  });
  refs.routeList.replaceChildren();
  let shown = 0;
  const routeRows = [];
  rows.forEach((r) => {
    const hay = (r.method + ' ' + r.path + ' ' + r.id + ' ' + r.ui).toLowerCase();
    if (q && hay.indexOf(q) === -1) return;
    routeRows.push([r.path, r.id, r.method, r.ui]);
    shown += 1;
  });
  if (routeRows.length) refs.routeList.appendChild(readoutBoard(ui, ROUTE_COLS, routeRows, true));
  if (refs.routeEmpty) refs.routeEmpty.hidden = shown > 0;
}

function resolveRefs(host) {
  const groupLists = {};
  GROUP_DEFS.forEach((g) => {
    const sec = host.querySelector('[data-group="' + g.id + '"] .tui-group-list');
    groupLists[g.id] = sec;
  });
  if (Object.values(groupLists).some((x) => !x)) return null;
  return {
    groupLists,
    routeList: host.querySelector('.route-list'),
    routeEmpty: host.querySelector('.route-empty'),
    filterInput: host.querySelector('.tui-filter'),
    resultBox: host.querySelector('.plugin-result'),
  };
}

/* ------------------------------------------------------------------ */
/* 页面主入口                                                          */
/* ------------------------------------------------------------------ */

export default {
  stage: 'P2',

  async render(ctx) {
    const inst = {
      uiState: freshUiState(),
      refs: null,
      ratioMeter: null,
      sig: '',
    };
    const ui = ctx.ui;
    const root = ui.el('div', 'plugin-root blocks');
    root.__pluginsState = inst;
    inst.ratioMeter = null;
    const plugins = ctx.data && ctx.data.plugins;

    if (plugins == null) {
      root.appendChild(ui.emptyState(
        '接口未接入', 'GET /api/plugins',
        '/api/plugins 未返回数据；接入后此处列出全部插件清单、状态与声明路由。',
      ));
      inst.sig = 'plugins:null';
      return root;
    }

    const items = Array.isArray(plugins.items) ? plugins.items : [];
    const state = inst.uiState;
    const plSum = plugins.summary;
    const enabledCount = plSum && plSum.enabled != null ? plSum.enabled : items.filter((p) => p && p.enabled === true).length;
    const totalCount = plSum && plSum.total != null ? plSum.total : items.length;

    /* 页头：标题 + 说明 + 工具区（可见文字按钮仅 刷新 / 添加插件 / 工具 三个） */
    const head = ui.el('div', 'plugin-head');
    const headMain = ui.el('div', 'plugin-head-main');
    headMain.appendChild(ui.el('div', 'plugin-title', '插件'));
    const tools = ui.el('div', 'plugin-tools');
    /* 动作按钮全部由宿主按 manifest.actions[] 渲染（本插件只声明 rescan）。 */
    const actionsHost = ui.el('div', 'plugin-actions');
    const btnRefresh = ui.el('span', 'tool-btn', '刷新');
    const btnAdd = ui.el('span', 'tool-btn', '添加插件');
    const btnMore = ui.el('span', 'tool-btn', '工具');
    const toolMenu = ui.el('div', 'more-menu');
    toolMenu.hidden = true;
    const toolVerify = ui.el('span', 'menu-item', '校验全部');
    toolVerify.tabIndex = 0;
    toolMenu.appendChild(toolVerify);
    tools.appendChild(actionsHost);
    tools.appendChild(btnRefresh);
    tools.appendChild(btnAdd);
    tools.appendChild(btnMore);
    tools.appendChild(toolMenu);
    head.appendChild(headMain);
    head.appendChild(tools);
    root.appendChild(head);

    /* 来源分类计数（summary.origin 优先，缺失时从 items 自己数，不显示 0） */
    const originCounts = { legacy: 0, successor: 0, new: 0 };
    const sumOrigin = plSum && plSum.origin;
    items.forEach((p) => { originCounts[originOf(p)] += 1; });
    if (sumOrigin) {
      if (sumOrigin.legacy != null) originCounts.legacy = sumOrigin.legacy;
      if (sumOrigin.successor != null) originCounts.successor = sumOrigin.successor;
      if (sumOrigin.new != null) originCounts.new = sumOrigin.new;
    }

    const originNote = ui.el('div', 'plugins-origin-note',
      '基础功能 = 老 TARS 面板已有功能迁移而来；新增 = 本仓新能力。');
    root.appendChild(originNote);

    const originKpi = ui.el('div', 'kpi-row');
    originKpi.appendChild(ui.kpiCard(String(originCounts.legacy), '基础功能'));
    originKpi.appendChild(ui.kpiCard(String(originCounts.new), '新增'));
    originKpi.appendChild(ui.kpiCard(String(originCounts.successor), '兜底'));
    root.appendChild(originKpi);

    const originChipRow = ui.el('div', 'chip-row');
    originChipRow.style.flexWrap = 'wrap';
    const originChips = ORIGIN_CHIPS.map((c) => {
      const chip = ui.el('span', 'filter-chip');
      chip.tabIndex = 0;
      chip.dataset.origin = c.id;
      chip.appendChild(ui.el('span', 'chip-label', c.label));
      const n = c.id === 'all' ? items.length : originCounts[c.id];
      chip.appendChild(ui.el('span', 'chip-count', String(n)));
      if (state.originFilter === c.id) chip.classList.add('is-active');
      originChipRow.appendChild(chip);
      return chip;
    });
    root.appendChild(originChipRow);

    /* 启用比例刻度条：enabled / total（复用 .meter/.track 同一套样式；颜色由 broken 计数决定，不按百分比） */
    const meterBox = ui.el('div', 'meter-box');
    const brokenCount = plSum && plSum.broken != null ? plSum.broken : items.filter((p) => p && p.status === 'broken').length;
    const rState = brokenCount > 0 ? 'err' : 'ok';
    const rReason = brokenCount > 0 ? 'broken ' + brokenCount : '';
    inst.ratioMeter = buildMeter(ui, {
      label: '启用比例', pct: ratioPct(enabledCount, totalCount),
      num: enabledCount, den: totalCount, tone: rState, reason: rReason,
    });
    meterBox.appendChild(inst.ratioMeter.row);
    root.appendChild(meterBox);

    /* 结果区：最近一次操作的真实结果（成功文案 / 后端原样 error） */
    const resultBox = ui.el('div', 'plugin-result');
    resultBox.hidden = true;
    root.appendChild(resultBox);

    /* 四组分组列表：每组一个 .block，卡片两列栅格。 */
    const groupLists = {};
    const groupSecs = {};
    const groupsWrap = ui.el('div', 'block-grid c2');
    GROUP_DEFS.forEach((g) => {
      const sec = ui.el('div', 'block');
      sec.setAttribute('data-group', g.id);
      const head = ui.el('div', 'block-head');
      head.appendChild(ui.el('div', 'block-title', g.title));
      const body = ui.el('div', 'block-body');
      const list = ui.el('div', 'tui-group-list');
      list.appendChild(ui.el('div', 'tui-group-empty', '无'));
      body.appendChild(list);
      sec.appendChild(head);
      sec.appendChild(body);
      groupsWrap.appendChild(sec);
      groupLists[g.id] = list;
      groupSecs[g.id] = sec;
    });
    root.appendChild(groupsWrap);

    /* 已停用组为 0 时不把右栏空着：整组隐藏、列表改单栏铺满。 */
    const syncGroupLayout = () => {
      const disabledList = groupLists.disabled;
      const disabledSec = groupSecs.disabled;
      const visible = disabledList
        ? [...disabledList.children].filter((row) => row.classList
          && row.classList.contains('tui-row') && !row.hidden && row.dataset && row.dataset.pid)
        : [];
      if (disabledSec) disabledSec.hidden = visible.length === 0;
      groupsWrap.style.gridTemplateColumns = visible.length ? '' : 'minmax(0, 1fr)';
    };

    /* 来源正交过滤：先按 origin 过滤，再归入运行中/已停用等分组；不重排侧栏、不改 order。 */
    const applyOriginFilter = () => {
      Object.values(groupLists).forEach((list) => {
        if (!list) return;
        [...list.children].forEach((row) => {
          if (!row.dataset || !row.dataset.pid) return;
          row.hidden = state.originFilter !== 'all' && row.dataset.origin !== state.originFilter;
        });
        const vis = [...list.children].filter((r) => r.classList && r.classList.contains('tui-row') && !r.hidden);
        let empty = list.querySelector('.tui-group-empty');
        if (!vis.length) {
          if (!empty) { empty = ui.el('div', 'tui-group-empty', '无'); list.appendChild(empty); }
        } else if (empty) { empty.remove(); }
      });
      syncGroupLayout();
    };
    originChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        state.originFilter = chip.dataset.origin;
        originChips.forEach((c) => c.classList.toggle('is-active', c === chip));
        applyOriginFilter();
      });
    });
    applyOriginFilter();

    /* 声明与路由（对应 DSH Components）：method + path + ui.js 地址，顶部过滤 */
    const routesSec = ui.el('div', 'block plugin-routes');
    const routesHead = ui.el('div', 'block-head');
    routesHead.appendChild(ui.el('div', 'block-title', '声明与路由'));
    const filterInput = ui.el('input', 'tui-filter');
    filterInput.type = 'text';
    filterInput.placeholder = '过滤';
    filterInput.value = state.filterText;
    routesHead.appendChild(filterInput);
    const routeBody = ui.el('div', 'block-body');
    const routeList = ui.el('div', 'route-list');
    const routeEmpty = ui.el('div', 'route-empty', '没有匹配的条目。');
    routeEmpty.hidden = true;
    routeBody.appendChild(routeList);
    routeBody.appendChild(routeEmpty);
    routesSec.appendChild(routesHead);
    routesSec.appendChild(routeBody);
    root.appendChild(routesSec);

    /* 添加插件引导面板：模板取自契约示例接口；zip 安装走下方上传通路。 */
    const addPanel = ui.el('section', 'add-panel');
    addPanel.hidden = !state.addOpen;
    const steps = ui.el('ol', 'add-steps');
    [
      '① 在 plugins\\ 下建目录 plugins\\<id>\\，id 匹配 ' + ID_RE_HINT + '，全仓唯一',
      '② 写入 manifest.json / index.ts / ui.js；模板见下，权限与路由按需声明、不多要',
      '③ 重启进程；ESM 不热加载代码，新目录在重启后出现在清单',
    ].forEach((s) => steps.appendChild(ui.el('li', 'add-step', s)));
    addPanel.appendChild(steps);
    const templateBox = ui.el('div', 'add-templates');
    addPanel.appendChild(templateBox);

    /* 第三张卡：安装 .zip 包。文件选择 → FileReader 读 base64 → 经写闸上传；
       结果与后端业务错误展示在结果区，成功后刷新清单（新插件默认停用，手动启用）。 */
    const importCard = ui.el('div', 'add-import');
    const importHead = ui.el('div', 'add-import-head');
    importHead.appendChild(ui.el('span', 'add-import-title', '安装插件（.zip）'));
    importCard.appendChild(importHead);
    const importBody = ui.el('div', 'add-import-body');
    const fileInput = ui.el('input', 'add-import-input');
    fileInput.type = 'file';
    fileInput.accept = '.zip,application/zip,application/x-zip-compressed';
    fileInput.hidden = true;
    const pickBtn = ui.el('span', 'tool-btn', '选择 .zip 安装');
    onActivate(pickBtn, () => { fileInput.click(); });
    const installStatus = ui.el('div', 'add-import-status');
    const installStatusText = ui.el('span', 'add-import-status-text',
      '上传后服务端解包校验；新插件默认停用，需手动启用。');
    installStatus.appendChild(installStatusText);
    const installMeta = ui.el('div', 'add-import-meta');
    const forceBtn = ui.el('span', 'tool-btn add-import-force', '覆盖并备份');
    forceBtn.hidden = true;
    importBody.appendChild(fileInput);
    importBody.appendChild(pickBtn);
    importBody.appendChild(installStatus);
    importBody.appendChild(installMeta);
    importBody.appendChild(forceBtn);
    importCard.appendChild(importBody);
    addPanel.appendChild(importCard);

    const pendingFile = { current: null };
    onActivate(forceBtn, () => {
      if (pendingFile.current) void runInstall(pendingFile.current, installMeta, installStatusText, true);
    });

    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (file) void runInstall(file, installMeta, installStatusText);
    });

    const linkRow = ui.el('div', 'add-links');
    const dirWrap = ui.el('div', 'add-dir');
    dirWrap.appendChild(ui.el('span', 'add-path-label', '插件目录'));
    const dirText = ui.el('span', 'add-path', 'plugins\\（相对进程工作目录）');
    const dirCopy = ui.el('span', 'tool-btn', '复制路径');
    dirWrap.appendChild(dirText);
    dirWrap.appendChild(dirCopy);
    const contractLink = ui.el('span', 'link-btn', '去插件契约页');
    linkRow.appendChild(dirWrap);
    linkRow.appendChild(contractLink);
    addPanel.appendChild(linkRow);

    /* 重新扫描已升格为 actions[]（rescan），按钮由宿主渲染在工具区，此处只留引导文案。 */
    const rescanRow = ui.el('div', 'add-links');
    rescanRow.appendChild(ui.el('span', 'add-note', '或：把插件目录拷到 plugins\\ 后点工具区「重新扫描」'));
    addPanel.appendChild(rescanRow);
    root.appendChild(addPanel);

    /* ---------------- 闭包内数据与动作 ---------------- */

    const liveItems = () => (
      ctx.data && ctx.data.plugins && Array.isArray(ctx.data.plugins.items)
        ? ctx.data.plugins.items
        : []
    );
    const findItem = (id) => liveItems().find((x) => x && x.id === id) || null;

    const showResult = (label, text, opts) => {
      resultBox.hidden = false;
      resultBox.replaceChildren();
      const wantFold = opts && opts.fold === true && shouldFoldText(text);
      if (wantFold) {
        const head = ui.el('div', 'result-head');
        head.appendChild(ui.el('span', 'result-label', label));
        resultBox.appendChild(head);
        resultBox.appendChild(buildCodeFold(ui, {
          name: opts.name || label,
          lang: opts.lang || 'JSON',
          text,
          meta: opts.summary || '',
        }));
        return;
      }
      resultBox.appendChild(readoutBoard(ui, PAIR_COLS, [[label, text == null ? '—' : String(text)]], false));
    };

    /* 失败回执：保留后端业务码，并透传 detail（错误体已 passthroughErrors）。 */
    const errorText = (resp, fallback) => {
      const code = resp && typeof resp.error === 'string' && resp.error ? resp.error : fallback;
      const detail = resp && typeof resp.detail === 'string' && resp.detail ? ' · ' + resp.detail : '';
      return String(code || '失败') + detail;
    };

    /* 写动作（启停 / 安装）统一经 postWithWriteGate：令牌签发、防连点锁、按钮过渡态与
       业务错误归一都由 _shared/write-client 负责，本页不再自签令牌或自管 disabled。 */

    /* 安装插件：类型/体积前端预检 → base64 → 上传 → 结果回显 → 刷新清单。 */
    const runInstall = async (file, metaEl, statusEl, force = false) => {
      pendingFile.current = file;
      const name = file.name || 'plugin.zip';
      if (!/\.zip$/i.test(name) && !/zip/i.test(file.type || '')) {
        showResult('安装插件', '仅支持 .zip 包：' + name);
        return;
      }
      if (file.size > INSTALL_MAX_BYTES) {
        showResult('安装插件', `包体 ${file.size} 字节超过上限 ${INSTALL_MAX_BYTES} 字节`);
        return;
      }
      showResult('安装插件', '读取文件…');
      let base64;
      try {
        base64 = await readFileAsBase64(file);
      } catch (err) {
        showResult('安装插件', (err && err.message) || '文件读取失败');
        return;
      }
      if (metaEl) metaEl.textContent = `${name} · ${file.size} 字节`;
      if (statusEl) statusEl.textContent = '上传中…';
      showResult('安装插件', '上传中…');
      const res = await postWithWriteGate(ctx, {
        pluginId: 'plugins',
        family: 'import',
        action: 'import',
        url: '/api/plugins/install',
        body: { zipBase64: base64, force: force === true },
        buttonEl: force === true ? forceBtn : null,
        lockKey: 'plugins:install',
        busyText: '上传中…',
      });
      if (!res.ok) {
        const reason = res.error || '安装失败';
        showResult('安装插件', reason, {
          fold: true, name: 'install 响应', lang: 'JSON', summary: name,
        });
        const isExists = reason.indexOf('plugin_exists') !== -1;
        if (isExists) {
          forceBtn.hidden = false;
          if (statusEl) statusEl.textContent = '同名插件已存在，覆盖会先备份旧版本';
        } else {
          forceBtn.hidden = true;
          if (statusEl) statusEl.textContent = '安装失败：' + reason;
        }
        return;
      }
      const resp = res.data || {};
      forceBtn.hidden = true;
      const registered = resp.registered === true;
      const warnings = Array.isArray(resp.warnings) ? resp.warnings.map((w) => String(w)) : [];
      const resultLines = [`已安装 ${resp.id} · registered=${registered ? 'true' : 'false'}`];
      warnings.forEach((w) => { resultLines.push('warnings: ' + w); });
      showResult('安装插件', resultLines.join('\n'), {
        fold: true, name: 'install 响应', lang: 'JSON', summary: String(resp.id),
      });
      if (metaEl) {
        metaEl.textContent = warnings.length > 0 ? `warnings: ${warnings.join('；')}` : '无警告';
      }
      if (statusEl) statusEl.textContent = `已安装 ${resp.id} · registered=${registered ? 'true' : 'false'}（${registered ? '已挂载' : '未挂载，需手动启用'}）`;
      ctx.refresh();
    };

    const moveRowToGroup = (row, item) => {
      const target = groupLists[groupOf(item)];
      if (row.parentElement !== target) target.appendChild(row);
      refreshGroupEmpty(ui, groupLists);
    };

    const runToggle = async (item, row, sw) => {
      if (isProtected(item)) return;
      const nextEnabled = item.enabled !== true;
      const action = nextEnabled ? 'enable' : 'disable';
      showResult('启停', '请求中…');
      const res = await postWithWriteGate(ctx, {
        pluginId: item.id,
        family: 'enabled',
        action,
        url: '/api/plugins/' + item.id + '/enabled',
        body: { enabled: nextEnabled },
        lockKey: 'plugins:toggle:' + item.id,
        timeoutMs: 30_000,
        busyText: '处理中…',
      });
      if (!res.ok) {
        showResult('启停', res.error || '失败');
        return;
      }
      const resp = res.data || {};
      item.enabled = resp.enabled != null ? resp.enabled : nextEnabled;
      item.status = item.enabled === true
        ? (item.status === 'disabled' ? 'ok' : item.status)
        : 'disabled';
      applyRowStateNode(ui, row, item, state);
      moveRowToGroup(row, item);
      showResult(
        '启停',
        item.enabled === true ? '已启用 ' + (item.name || item.id) : '已停用 ' + (item.name || item.id),
      );
      ctx.refresh();
    };

    /* reload / doctor / verify 为诊断只读（核心不验写令牌，见 server/routes/plugins.ts），
       直接 POST，不经写闸令牌签发。 */
    const postDiagnostic = async (targetPath) => {
      if (!ctx.api || typeof ctx.api.post !== 'function') return { ok: false, error: 'api_post_unavailable' };
      try {
        return (await ctx.api.post(targetPath, {}, {
          timeoutMs: 60_000,
          passthroughErrors: true,
        })) || { ok: false, error: 'empty_response' };
      } catch (err) {
        return { ok: false, error: (err && err.message) || 'request_failed' };
      }
    };

    const runReload = async (item) => {
      showResult('重载', '请求中…');
      const resp = await postDiagnostic('/api/plugins/' + item.id + '/reload');
      if (!resp || resp.ok === false) {
        showResult('重载', errorText(resp, '失败'));
        return;
      }
      const reloadText = JSON.stringify(resp, null, 2);
      showResult('重载', reloadText, {
        fold: true, name: 'reload 响应', lang: 'JSON',
        summary: item.id + (resp.version ? ' · v' + resp.version : ''),
      });
      ctx.refresh();
    };

    const runDoctor = async (item) => {
      showResult('诊断', '请求中…');
      const resp = await postDiagnostic('/api/plugins/' + item.id + '/doctor');
      if (!resp || resp.ok === false) {
        showResult('诊断', errorText(resp, '失败'));
        return;
      }
      const n = Array.isArray(resp.routes) ? resp.routes.length : 0;
      const doctorText = JSON.stringify(resp, null, 2);
      showResult('诊断', doctorText, {
        fold: true, name: 'doctor 响应', lang: 'JSON',
        summary: 'ok:' + (resp.ok === true) + ' · ' + n + ' 项',
      });
      ctx.refresh();
    };

    /* 全量体检同为只读（不改盘、不 import 插件代码），不需要 token。 */
    const runVerify = async () => {
      showResult('校验', '请求中…');
      const resp = await postDiagnostic('/api/plugins/verify');
      if (!resp || resp.ok === false) {
        showResult('校验', errorText(resp, '失败'));
        return;
      }
      const list = Array.isArray(resp.items) ? resp.items : [];
      const okCount = list.filter((x) => x && x.ok === true).length;
      if (resp.mode === 'runtime-fallback') {
        showResult('校验', '加载状态正常：' + okCount + ' 项 ok（共 ' + list.length + '；独立校验器未提供，仅检查加载健康度）');
      } else {
        showResult('校验', '校验完成：' + okCount + ' 项 ok（共 ' + list.length + '）');
      }
    };

    const showManifest = async (item) => {
      showResult('查看 manifest', '请求中…');
      let resp = null;
      if (ctx.api && typeof ctx.api.get === 'function') {
        try { resp = await ctx.api.get('/api/plugins/' + item.id); } catch { resp = null; }
      }
      const manifest = resp && resp.ok !== false ? resp.manifest : null;
      if (manifest == null) {
        showResult('查看 manifest', (resp && resp.error) || 'manifest 未返回');
        return;
      }
      const text = typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2);
      showResult('查看 manifest', text, { fold: true, name: 'manifest', lang: 'JSON' });
    };

    const copyId = async (item) => {
      const value = item.id;
      try {
        await navigator.clipboard.writeText(value);
        showResult('复制 id', '已复制 ' + value);
      } catch {
        showResult('复制 id', '请手动复制：' + value);
      }
    };

    /* 模板片段：契约示例接口不可用时显示未就绪，复制按钮禁用，不假装成功 */
    const renderTemplates = () => {
      templateBox.replaceChildren();
      const ex = state.example;
      if (!ex || ex.ok === false) {
        templateBox.appendChild(ui.el('div', 'add-note', '契约接口未就绪'));
        return;
      }
      const files = [
        { label: 'manifest.json', lang: 'JSON', text: ex.manifest },
        { label: 'index.ts', lang: 'TS', text: ex.index },
        { label: 'ui.js', lang: 'JS', text: ex.ui },
      ];
      files.forEach((f) => {
        const text = f.text == null ? '' : String(f.text);
        const meta = countTextLines(text) + ' 行 · ' + f.lang;
        const fold = buildCodeFold(ui, {
          name: f.label, lang: f.lang, text, meta,
        });
        if (text.length === 0) {
          const copyEl = fold.querySelector('.btn-mini');
          if (copyEl) {
            copyEl.style.opacity = '0.45';
            copyEl.style.pointerEvents = 'none';
            copyEl.tabIndex = -1;
          }
        }
        templateBox.appendChild(fold);
      });
    };

    const ensureExample = async () => {
      if (state.exampleLoaded) { renderTemplates(); return; }
      state.exampleLoaded = true;
      if (ctx.api && typeof ctx.api.get === 'function') {
        try {
          const r = await ctx.api.get('/api/contract/example?id=timeline');
          state.example = r && r.ok !== false ? r : null;
        } catch {
          state.example = null;
        }
      } else {
        state.example = null;
      }
      renderTemplates();
    };

    /* 初始铺行 + 路由列表 */
    items.forEach((p) => groupLists[groupOf(p)].appendChild(buildRowNode(ui, p, state)));
    refreshGroupEmpty(ui, groupLists);
    renderRoutesInto(ui, { routeList, routeEmpty }, items, state.filterText);

    if (!items.length) {
      root.appendChild(ui.emptyState(
        '插件目录为空', 'plugins\\',
        '在 plugins\\ 下建目录后重启进程。',
      ));
    }

    /* ---------------- 事件委托 ---------------- */

    const closeMenus = () => {
      root.querySelectorAll('.more-menu').forEach((m) => { m.hidden = true; });
    };

    /* 二次确认 gate：createInlineConfirm 自身已绑 click 监听，这里只惰性创建并经 onClick
       注册确认后的真实动作，绝不再挂第二个 click 监听，也不用 arm() 返回值判真假。
       WeakMap 按元素缓存，避免同一开关/菜单项重复建 gate 导致监听叠加。 */
    const toggleGates = new WeakMap();
    const reloadGates = new WeakMap();

    const ensureToggleGate = (sw, item, row) => {
      let gate = toggleGates.get(sw);
      if (!gate) {
        /* gate 绑在纯文本子节点 .label 上：文案只覆盖 label 文本，不动 .thumb 结构。 */
        const label = sw.querySelector('.label');
        gate = createInlineConfirm(label, { confirmText: '再点确认停用', ttlMs: CONFIRM_MS });
        gate.onClick(() => {
          const cur = findItem(row.dataset.pid) || item;
          void runToggle(cur, row, sw);
        });
        toggleGates.set(sw, gate);
      }
      return gate;
    };

    const ensureReloadGate = (mi, item) => {
      let gate = reloadGates.get(mi);
      if (!gate) {
        gate = createInlineConfirm(mi, { confirmText: '再点确认重载', ttlMs: CONFIRM_MS });
        gate.onClick(() => {
          const row = mi.closest('.tui-row');
          const cur = row ? findItem(row.dataset.pid) : null;
          if (cur) void runReload(cur);
        });
        reloadGates.set(mi, gate);
      }
      return gate;
    };

    groupsWrap.addEventListener('click', (e) => {
      const target = e.target;
      if (!target || typeof target !== 'object') return;
      const row = target.closest('.tui-row');
      if (!row || !groupsWrap.contains(row)) return;
      const item = findItem(row.dataset.pid);
      if (!item) return;

      const sw = target.closest('.led-switch');
      if (sw) {
        if (sw.disabled || sw.getAttribute('aria-disabled') === 'true') return;
        /* 点在 .label 上：click 由 gate 自身监听处理 arm/确认，委托不再介入，避免双触发。 */
        if (target.closest('.label')) return;
        const gate = ensureToggleGate(sw, item, row);
        if (item.enabled === true) {
          /* 停用方向：复用底座状态机 arm()（=handleClick），首点 arm、二点内部 reset + onConfirm。 */
          gate.arm();
        } else {
          void runToggle(item, row, sw);
        }
        return;
      }
      const moreBtn = target.closest('.more-btn');
      if (moreBtn) {
        const menu = row.querySelector('.more-menu');
        const willOpen = menu.hidden;
        closeMenus();
        menu.hidden = !willOpen;
        return;
      }
      const menuItem = target.closest('.menu-item');
      if (menuItem) {
        const action = menuItem.dataset.action;
        closeMenus();
        if (action === 'reload') ensureReloadGate(menuItem, item);
        else if (action === 'doctor') void runDoctor(item);
        else if (action === 'manifest') void showManifest(item);
        else if (action === 'copy-id') void copyId(item);
        else if (action === 'open') ctx.go(item.id);
        return;
      }

      /* 行选中：左侧竖条 + 内容前 "> " 前缀；选中集合同步给动作渲染器 */
      state.selectedId = state.selectedId === item.id ? null : item.id;
      root.querySelectorAll('.tui-row.is-active').forEach((r) => r.classList.remove('is-active'));
      if (state.selectedId) row.classList.add('is-active');
      const gutter = row.querySelector('.tui-gutter');
      if (gutter) gutter.textContent = row.classList.contains('is-active') ? '> ' : '';
      if (state.actions && typeof state.actions.setSelection === 'function') {
        state.actions.setSelection(state.selectedId ? [state.selectedId] : []);
      }
    });

    groupsWrap.addEventListener('keydown', (e) => {
      if (!e.target || typeof e.target !== 'object') return;
      if (e.key === 'Enter' || e.key === ' ') {
        const actTarget = e.target.closest('.more-btn, .menu-item');
        if (actTarget) {
          e.preventDefault();
          actTarget.click();
          return;
        }
      }
      const sw = e.target.closest('.led-switch');
      if (!sw) return;
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      if (sw.disabled || sw.getAttribute('aria-disabled') === 'true') return;
      sw.click();
    });

    root.addEventListener('click', (e) => {
      if (!e.target || typeof e.target !== 'object') return;
      if (!e.target.closest('.more-btn') && !e.target.closest('.more-menu')) closeMenus();
    });

    filterInput.addEventListener('input', () => {
      state.filterText = filterInput.value;
      renderRoutesInto(ui, { routeList, routeEmpty }, liveItems(), state.filterText);
    });

    onActivate(btnRefresh, () => { void ctx.refresh(); });
    onActivate(btnAdd, () => {
      state.addOpen = !state.addOpen;
      addPanel.hidden = !state.addOpen;
      btnAdd.setAttribute('aria-expanded', state.addOpen ? 'true' : 'false');
      if (state.addOpen) void ensureExample();
    });
    onActivate(btnMore, () => {
      const willOpen = toolMenu.hidden;
      closeMenus();
      toolMenu.hidden = !willOpen;
      btnMore.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });
    onActivate(toolVerify, () => { toolMenu.hidden = true; void runVerify(); });
    onActivate(contractLink, () => { ctx.go('contract'); });
    onActivate(dirCopy, async () => {
      const value = 'plugins\\';
      try {
        await navigator.clipboard.writeText(value);
        dirCopy.textContent = '已复制';
      } catch {
        dirCopy.textContent = '已全选 · Ctrl+C 复制';
      }
    });

    /* 动作按钮：宿主按 manifest.actions[] 渲染（本插件仅声明 rescan，always 不依赖选中）。 */
    const actions = actionsApi(ctx);
    if (actions) {
      state.actions = actions;
      actions.render(actionsHost, { selection: state.selectedId ? [state.selectedId] : [] });
    }

    inst.sig = pluginSignature(plugins);
    inst.refs = { groupLists, groupSecs, groupsWrap, routeList, routeEmpty, filterInput, resultBox };
    inst.syncGroupLayout = syncGroupLayout;
    return root;
  },

  async update(ctx, host) {
    if (!host || typeof host !== 'object' || typeof host.appendChild !== 'function') return;
    const inst = host.__pluginsState;
    if (!inst) return;
    const uiState = inst.uiState;
    const plugins = ctx.data && ctx.data.plugins;
    const sig = pluginSignature(plugins);
    if (inst.sig === sig) return;

    const refs = inst.refs || resolveRefs(host);
    if (!refs || !refs.groupLists) {
      inst.sig = sig;
      return;
    }

    const ui = ctx.ui;
    const items = Array.isArray(plugins && plugins.items) ? plugins.items : [];

    const existing = new Map();
    Object.values(refs.groupLists).forEach((list) => {
      if (!list || !list.isConnected) return;
      [...list.children].forEach((row) => {
        if (row && row.dataset && row.dataset.pid) existing.set(row.dataset.pid, row);
      });
    });

    const seen = new Set();
    items.forEach((p) => {
      let row = existing.get(p.id);
      if (row) {
        applyRowStateNode(ui, row, p, uiState);
      } else {
        row = buildRowNode(ui, p, uiState);
      }
      const target = refs.groupLists[groupOf(p)];
      if (row.parentElement !== target) target.appendChild(row);
      seen.add(p.id);
    });
    existing.forEach((row, id) => { if (!seen.has(id)) row.remove(); });

    refreshGroupEmpty(ui, refs.groupLists);
    /* 复用来 origin 过滤状态：update 重建/移动行后按 uiState.originFilter 重新隐藏。 */
    Object.values(refs.groupLists).forEach((list) => {
      if (!list) return;
      [...list.children].forEach((row) => {
        if (!row.dataset || !row.dataset.pid) return;
        row.hidden = uiState.originFilter !== 'all' && row.dataset.origin !== uiState.originFilter;
      });
    });
    if (typeof inst.syncGroupLayout === 'function') inst.syncGroupLayout();
    renderRoutesInto(ui, refs, items, uiState.filterText);

    /* 启用比例刻度条就地刷新：只换 is-on/is-warn/is-err 类与数值文本，不重建整条；颜色由 broken 计数决定。
       复用缓存刻度条前先验 isConnected，脱离文档则跳过（下次 render 重建）。 */
    const upSum = plugins && plugins.summary;
    const upEnabled = upSum && upSum.enabled != null ? upSum.enabled : items.filter((p) => p && p.enabled === true).length;
    const upTotal = upSum && upSum.total != null ? upSum.total : items.length;
    const upBroken = upSum && upSum.broken != null ? upSum.broken : items.filter((p) => p && p.status === 'broken').length;
    const upState = upBroken > 0 ? 'err' : 'ok';
    const upReason = upBroken > 0 ? 'broken ' + upBroken : '';
    if (inst.ratioMeter && inst.ratioMeter.row && inst.ratioMeter.row.isConnected) {
      applyRatioMeter(inst.ratioMeter, ratioPct(upEnabled, upTotal), upEnabled, upTotal, upState, upReason);
    }

    inst.sig = sig;
  },
};
