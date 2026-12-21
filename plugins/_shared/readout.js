/**
 * 读数板构造器（P0-3 渲染内核）：.readout-head/.readout-row 与 .ro-* 列的唯一来源。
 * 禁止插件自建 table / hr / .leader；列宽走既有 .ro-* 体系。
 * 显式模板逐列生成 grid-template-columns，head 与 row 共用同一套列宽（行高在 ui/styles.css §8）。
 */

'use strict';

const HEAD_COLS = [
  ['ro-name', '服务'],
  ['ro-addr', '端口'],
  ['ro-state', '状态'],
  ['ro-lat', '延迟'],
  ['ro-action', '操作'],
];

/**
 * 解析显式列模板字符串，按顺序返回每列定宽规则。
 * 数字段（如 "150"）→ 固定像素：grid 片段 '150px'、flex '0 0 150px'；
 * fr 段（如 "1fr"）→ 弹性：grid 'minmax(0,1fr)'、flex '1 1 0'。
 * 非法段容错回退弹性，不抛错。
 * @param {string} template 例 "150 92 52 1fr 150"
 * @returns {Array<{ grid: string, flex: string }>}
 */
export function parseTemplate(template) {
  const out = [];
  if (typeof template !== 'string') return out;
  template.trim().split(/\s+/).forEach((token) => {
    if (!token) return;
    const fr = /^(\d+(?:\.\d+)?)fr$/i.exec(token);
    if (fr) { out.push({ grid: 'minmax(0,1fr)', flex: '1 1 0' }); return; }
    const px = /^(\d+(?:\.\d+)?)$/.exec(token);
    if (px) {
      const basis = px[1] + 'px';
      out.push({ grid: basis, flex: '0 0 ' + basis });
      return;
    }
    out.push({ grid: 'minmax(0,1fr)', flex: '1 1 0' });
  });
  return out;
}

/**
 * 构造一块通用读数板。
 * @param {object} ui 壳层 helper（ui.el(tag, className, text)）
 * @param {Array<{ cls: string, label: string }>} cols 列定义；cls 含 ro- 前缀（如 ro-name）
 * @param {string} [template] 显式列模板字符串，逐列按顺序定宽
 * @returns {{ el: HTMLElement, head: HTMLElement, body: HTMLElement, addRow: (values: Array<Node|string|null>) => { row: HTMLElement, cells: HTMLElement[] } }}
 */
export function makeReadout(ui, cols, template) {
  const columns = Array.isArray(cols) ? cols : [];
  const rules = parseTemplate(template);
  const gridCols = rules.map((r) => r.grid).join(' ');

  const el = ui.el('div', 'readout');
  const head = ui.el('div', 'readout-head ro-grid');
  if (gridCols) head.style.gridTemplateColumns = gridCols;
  const body = ui.el('div');

  columns.forEach((col) => {
    const cls = (col && col.cls) || '';
    const label = col && col.label != null ? col.label : '';
    const cell = ui.el('span', cls, label);
    head.appendChild(cell);
  });

  function addRow(values) {
    const row = ui.el('div', 'readout-row ro-grid');
    if (gridCols) row.style.gridTemplateColumns = gridCols;
    const cells = [];
    const list = Array.isArray(values) ? values : [];
    columns.forEach((col, i) => {
      const cls = (col && col.cls) || '';
      const cell = ui.el('span', cls);
      const v = list[i];
      if (v instanceof Node) {
        cell.appendChild(v);
      } else if (v != null) {
        cell.textContent = String(v);
        cell.title = String(v);
      }
      row.appendChild(cell);
      cells.push(cell);
    });
    body.appendChild(row);
    return { row, cells };
  }

  el.appendChild(head);
  el.appendChild(body);
  return { el, head, body, addRow };
}

/** 构造表头行（兼容旧签名：默认五列 服务/端口/状态/延迟/操作）。 */
export function makeReadoutHead(ui) {
  const head = ui.el('div', 'readout-head ro-grid ro-grid--svc');
  HEAD_COLS.forEach(([cls, label]) => head.appendChild(ui.el('span', cls, label)));
  return head;
}

/**
 * 构造一行读数，返回各列引用；动作列由 actions.js 填充。
 * @returns {{ row: HTMLElement, name: HTMLElement, addr: HTMLElement, stateCell: HTMLElement,
 *             led: HTMLElement, stateText: HTMLElement, lat: HTMLElement, actions: HTMLElement }}
 */
export function makeReadoutRow(ui) {
  const row = ui.el('div', 'readout-row ro-grid ro-grid--svc');
  const name = ui.el('span', 'ro-name');
  const addr = ui.el('span', 'ro-addr');
  const stateCell = ui.el('span', 'ro-state');
  const led = ui.el('span', 'led');
  const stateText = ui.el('span');
  stateCell.appendChild(led);
  stateCell.appendChild(stateText);
  const lat = ui.el('span', 'ro-lat');
  const actions = ui.el('span', 'ro-action');
  row.appendChild(name);
  row.appendChild(addr);
  row.appendChild(stateCell);
  row.appendChild(lat);
  row.appendChild(actions);
  return { row, name, addr, stateCell, led, stateText, lat, actions };
}

/**
 * 标准占比刻度条。DOM 契约（ui/styles.css 的 .meter-plot / .meter / .track）：
 * .meter-row > .tui-row-label + .meter-plot > (.meter.track + .meter-scale.track-scale) + .meter-val.track-val
 * 只做 createElement + textContent，供 overview / plugins 共用，禁止插件另建一套刻度条。
 * @param {object} ui 壳层 helper
 * @param {{label?:string,pct?:number,num?:number,den?:number,unit?:string,reason?:string,
 *          valText?:string,tone?:'ok'|'warn'|'err',warn?:boolean,err?:boolean,
 *          cells?:number,scaleLabels?:string[]}} [opts]
 * @returns {{row:HTMLElement,cells:HTMLElement[],val:HTMLElement,plot:HTMLElement,
 *            scale:HTMLElement,unit:string,state:string,reason:string,
 *            setValue:(pct:number,valText?:string,state?:string)=>void}}
 */
export function buildMeter(ui, opts = {}) {
  const o = opts || {};
  const row = ui.el('div', 'meter-row');
  row.appendChild(ui.el('span', 'tui-row-label', String(o.label == null ? '' : o.label)));

  const plot = ui.el('div', 'meter-plot');
  const meter = ui.el('div', 'meter track');
  const count = Number.isInteger(o.cells) && o.cells > 0 ? Math.min(64, o.cells) : 10;
  const cells = [];
  for (let i = 0; i < count; i += 1) {
    const cell = ui.el('span', 'cell');
    meter.appendChild(cell);
    cells.push(cell);
  }
  plot.appendChild(meter);

  const labels = Array.isArray(o.scaleLabels) && o.scaleLabels.length
    ? o.scaleLabels
    : ['0', '50', '100'];
  const scale = ui.el('div', 'meter-scale track-scale');
  labels.forEach((label) => scale.appendChild(ui.el('span', null, String(label))));
  plot.appendChild(scale);

  const val = ui.el('span', 'meter-val track-val');
  row.appendChild(plot);
  row.appendChild(val);

  const unit = o.unit == null ? '' : String(o.unit);
  const reason = o.reason == null ? '' : String(o.reason);
  const state = o.tone === 'warn' || o.warn === true ? 'warn'
    : o.tone === 'err' || o.err === true ? 'err'
      : 'ok';

  const pctOf = (pct) => Math.max(0, Math.min(100, Number(pct) || 0));
  const paint = (pct, stateName) => {
    const level = pctOf(pct);
    const on = level > 0 ? Math.max(1, Math.round(level / 10)) : 0;
    const lit = Math.max(0, Math.min(cells.length, on));
    cells.forEach((cell, i) => {
      const isOn = i < lit;
      cell.classList.toggle('is-on', isOn);
      cell.classList.toggle('is-warn', isOn && stateName === 'warn');
      cell.classList.toggle('is-err', isOn && stateName === 'err');
      cell.classList.remove('is-over');
    });
    return level;
  };

  const textOf = (pct, valText) => {
    if (valText != null) return String(valText);
    let text = pctOf(pct) + '%';
    if (o.num != null || o.den != null) text += ' · ' + (o.num == null ? 0 : o.num) + ' / ' + (o.den == null ? 0 : o.den);
    if (unit) text += ' ' + unit;
    if (reason) text += ' · ' + reason;
    return text;
  };

  const setValue = (pct, valText, stateName) => {
    const nextState = stateName === 'warn' || stateName === 'err' ? stateName : 'ok';
    const level = paint(pct, nextState);
    val.textContent = textOf(level, valText);
  };

  const initialPct = pctOf(o.pct);
  paint(initialPct, state);
  val.textContent = textOf(initialPct, o.valText);

  return { row, cells, val, plot, scale, unit, state, reason, setValue };
}
