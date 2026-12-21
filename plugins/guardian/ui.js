'use strict';

/* guardian · 看守守护页。取数只用 ctx.api.get；写动作一律走 ctx.actions.render
   （manifest.actions[] 声明：接管/交还 × gateway/tts），本文件不再自造按钮、不再自取 token。

   §22 页面分块：根容器 .blocks；「看守兜底」一个 .block，7 列 readout 读数板，
   错误回执走块副标。7 列列宽 14/12/9/11/10/11/33 由内联 flex 保持，备注列允许换行，
   不回退此前「备注列被裁」的修复。

   R-F6：DOM 引用按页实例隔离——state 挂在 render 返回的 root 上，
   不用模块级变量长期持有节点，切页后旧节点随 #page-body 脱离文档并被回收。 */

/* 7 列弹性基准（%）：目标 / 意图 / 在线 / 端口 / 累计重启 / 看守方 / 备注 */
const COL_FLEX = ['0 0 14%', '0 0 12%', '0 0 9%', '0 0 11%', '0 0 10%', '0 0 11%', '1 1 33%'];
const HEADERS = ['目标', '意图', '在线', '端口', '累计重启', '看守方', '备注'];

/* ctx.actions 缺失时只告警一次，不画任何按钮（禁止老按钮兜底） */
let ACTIONS_WARNED = false;

function actionsApi(ctx) {
  if (ctx && ctx.actions && typeof ctx.actions.render === 'function') return ctx.actions;
  if (!ACTIONS_WARNED) {
    ACTIONS_WARNED = true;
    console.warn('[guardian] ctx.actions 不可用：动作按钮不渲染（不回退自造按钮）');
  }
  return null;
}

function signature(items) {
  if (!Array.isArray(items)) return 'off';
  return items
    .map((it) => [it.id, it.desired, it.alive, it.port, it.restarts, it.supervisedBy, it.note].join('~'))
    .join('|');
}

function fmtPort(p) {
  return p == null ? '—' : String(p);
}

function aliveText(alive) {
  return alive === true ? '在听' : alive === false ? '不在' : '未知';
}

/* 看守方只读文本：接管/交还已声明为 actions[]，由宿主渲染器出按钮。 */
function supervisedText(supervisedBy) {
  return supervisedBy === 'guardian' ? 'guardian' : 'none';
}

function buildRow(ui, it) {
  return [
    it.id,
    it.desired,
    aliveText(it.alive),
    fmtPort(it.port),
    String(it.restarts),
    supervisedText(it.supervisedBy),
    it.note,
  ];
}

function buildBoard(ui, box, items) {
  box.replaceChildren();
  const wrap = ui.el('div', 'readout-wrap');
  const board = ui.el('div', 'readout');

  const head = ui.el('div', 'readout-head');
  HEADERS.forEach((label, i) => {
    const cell = ui.el('span', null, label);
    cell.style.flex = COL_FLEX[i];
    cell.style.minWidth = '0';
    cell.style.whiteSpace = 'normal';
    cell.style.overflowWrap = 'anywhere';
    head.appendChild(cell);
  });
  board.appendChild(head);

  items.forEach((it) => {
    const row = ui.el('div', 'readout-row');
    row.style.height = 'auto';
    row.style.alignItems = 'flex-start';
    const cells = buildRow(ui, it);
    cells.forEach((v, i) => {
      const cell = ui.el('span');
      cell.style.flex = COL_FLEX[i];
      cell.style.minWidth = '0';
      cell.style.whiteSpace = 'normal';
      cell.style.overflowWrap = 'anywhere';
      cell.textContent = v == null ? '' : String(v);
      if (cell.textContent) cell.title = cell.textContent;
      row.appendChild(cell);
    });
    board.appendChild(row);
  });
  wrap.appendChild(board);
  box.appendChild(wrap);
}

export default {
  stage: 'P3',
  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks');
    const state = { lastSig: '' };
    root.__guardianState = state;

    const data = await ctx.api.get('/api/watchdog/health');
    const items = Array.isArray(data.items) ? data.items : [];

    const block = ui.el('div', 'block');
    const head = ui.el('div', 'block-head');
    head.appendChild(ui.el('div', 'block-title', '看守兜底'));
    const body = ui.el('div', 'block-body');
    const sub = ui.el('div', 'block-sub');
    block.appendChild(head);
    block.appendChild(body);
    block.appendChild(sub);
    root.appendChild(block);

    buildBoard(ui, body, items);
    state.lastSig = signature(items);

    /* 动作按钮：托管给 ctx.actions（本页动作不依赖选中集合，selection 传空数组）。 */
    const actions = actionsApi(ctx);
    if (actions) {
      head.style.flexWrap = 'wrap';
      head.style.gap = '8px';
      const host = ui.el('div', 'block-actions');
      host.style.display = 'flex';
      host.style.flexWrap = 'wrap';
      host.style.gap = '6px';
      host.style.maxWidth = '100%';
      head.appendChild(host);
      actions.render(host, { selection: [] });
    }
    return root;
  },

  async update(ctx, host) {
    const state = host && host.__guardianState;
    if (!host || !state) return;
    const data = await ctx.api.get('/api/watchdog/health');
    const items = Array.isArray(data.items) ? data.items : [];
    const sig = signature(items);
    if (sig === state.lastSig) return;
    state.lastSig = sig;
    const body = host.querySelector('.block-body');
    if (body) buildBoard(ctx.ui, body, items);
  },
};
