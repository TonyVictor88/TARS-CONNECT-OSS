/**
 * archive · 存档（P3）
 * 批次列表取自 /api/archive；备份 / 校验 / 恢复 / 删除 / 导出为写动作，需开启 continuityBackup，
 * 写接口还要一次性 token。列表本身只读、常开。
 *
 * 交互口径（本轮：多选 + 确认条）：
 *  - 行点击 = 切换该行选中（state.selectedIds: Set），再点一次取消；不做隐式默认选中；
 *  - 校验 / 删除 / 导出为 multi（逐条串行 POST，汇总一条回执）；恢复为 single（多选时禁用）；
 *  - 写动作发请求前由动作工厂弹确认条，逐条列目标；只有「确认执行」才发请求，「取消」不动选中；
 *  - 展开拉 GET /api/archive?id=<id> 读 manifest 真清单（文件 / 大小 / sha256 前 8，上限 200 行）；
 *  - 回执字段按后端真实契约展示：verify.files 是数字，missing/changed 取数组长度；
 *  - 备份为单一 kind:'persona' 白名单快照（预设 / 记忆 / 情绪 / 工具组），无档位开关。
 *
 * R-F6：DOM 引用按页实例隔离——state 挂在 render 返回的 root 上，update 从 host 取回；
 * 不用模块级变量长期持有节点，切页后旧节点随 #page-body 脱离文档并被回收。
 *
 * 依赖内核单元（契约 P0-3 §3.2 / §3.3 + §2.1 v1.3 K15）：
 *  - ../_shared/readout.js 导出 makeReadout(ui, cols, template)；
 *  - ../_shared/actions.js 导出 createActionsApi(ctx, opts)：宿主 ctx.actions.render 优先，
 *    未接线时本地用同一工厂兜底；确认条 / 可用性 / 串行 / 汇总均由工厂负责。
 * 本页自有的只读 / 本地态控件（详情 / 关闭 / 刷新 / 全选 / 清空）一律 span 语义元素，
 * 不在本文件创建 <button>。
 * 若内核尚未落地这些构造器 / 钩子，本文件 import 或闸门会失效；本页不自带降级实现、
 * 不复制私有读数板 / 按钮组构造器。
 */

'use strict';

import { makeReadout } from '../_shared/readout.js';
import { createActionsApi } from '../_shared/actions.js';
import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';

/* ---------- 插件样式表（幂等注入；先探 200，失败回退内联 <style>） ---------- */

const ARCHIVE_CSS_URL = '/plugins/archive/assets/archive.css?v=20261223';
const ARCHIVE_CSS_FALLBACK = [
  '.archive-group{margin:12px 0 4px;}',
  '.archive-group-head{display:flex;align-items:baseline;gap:8px;padding:6px 0;}',
  '.archive-group-title{font-weight:600;}',
  '.archive-group-count{opacity:.6;font-size:12px;}',
  '.archive-group-legacy .archive-group-title{color:var(--warn);text-shadow:0 0 5px rgba(var(--warn-rgb), .32), 0 0 14px rgba(var(--warn-rgb), .10);}',
  '.archive-reject-note{margin-top:6px;font-size:12px;color:var(--bad);text-shadow:0 0 5px rgba(var(--bad-rgb), .32), 0 0 14px rgba(var(--bad-rgb), .10);}',
  '.archive-meter .meter-row{display:flex;align-items:center;gap:10px;min-width:0;}',
  '.archive-meter .tui-row-label{flex:0 0 auto;font-family:var(--font-mono);font-size:12px;color:var(--text-dim);white-space:nowrap;}',
  '.archive-meter .meter-plot{display:flex;flex:1 1 auto;flex-direction:column;min-width:0;}',
  '.archive-meter .meter.track{display:flex;align-items:center;gap:1px;width:100%;}',
  '.archive-meter .meter .cell{flex:1 1 0;width:auto;}',
  '.archive-meter .meter-scale.track-scale{display:flex;width:100%;justify-content:space-between;font-family:var(--font-mono);font-size:10px;color:var(--text-faint);}',
  '.archive-meter .meter-val.track-val{flex:0 0 76px;text-align:right;font-family:var(--font-mono);white-space:nowrap;}',
  '.archive-actions .action-row,.action-row.archive-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;}',
  '.archive-actions .action-row .actions-box,.action-row.archive-actions .actions-box{flex:0 0 auto;max-width:100%;}',
  '.archive-actions .action-row .opt-btn,.action-row.archive-actions .opt-btn{flex:0 0 auto;width:auto;}',
].join('\n');

function injectFallbackCss() {
  if (document.getElementById('archive-plugin-css-fallback')) return;
  const style = document.createElement('style');
  style.id = 'archive-plugin-css-fallback';
  style.textContent = ARCHIVE_CSS_FALLBACK;
  document.head.appendChild(style);
}

function injectArchiveCss() {
  if (document.getElementById('archive-plugin-css') || document.getElementById('archive-plugin-css-fallback')) return;
  fetch(ARCHIVE_CSS_URL, { method: 'HEAD', cache: 'no-store' })
    .then((probe) => {
      if (!probe.ok) throw new Error('css_' + probe.status);
      const link = document.createElement('link');
      link.id = 'archive-plugin-css';
      link.rel = 'stylesheet';
      link.href = ARCHIVE_CSS_URL;
      link.onerror = () => { link.remove(); injectFallbackCss(); };
      document.head.appendChild(link);
    })
    .catch(() => injectFallbackCss());
}

/* W180-B：范围清单是纯读数块，样式随 ui.js 自带注入（archive.css 由别的卡维护，不在这里抢）。 */
const ARCHIVE_SCOPE_CSS = [
  '.archive-scope{margin:8px 0 4px;padding:8px 10px;border:1px solid var(--line);}',
  '.archive-scope-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;margin-bottom:6px;}',
  '.archive-scope-title{font-weight:600;font-size:12px;}',
  '.archive-scope-total{opacity:.65;font-size:12px;font-family:var(--font-mono);}',
  '.archive-scope-row{display:flex;align-items:center;gap:10px;padding:2px 0;font-size:12px;}',
  '.archive-scope-row .k{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
  '.archive-scope-row .t{flex:0 0 40px;opacity:.6;text-align:center;}',
  '.archive-scope-row .n{flex:0 0 76px;text-align:right;opacity:.75;font-family:var(--font-mono);}',
  '.archive-scope-row .s{flex:0 0 72px;text-align:right;font-family:var(--font-mono);}',
  '.archive-scope-deps{flex:0 0 auto;font-size:11px;color:var(--warn);}',
  '.archive-scope-note{margin-top:6px;font-size:12px;line-height:1.5;color:var(--text-dim);}',
].join('\n');

function injectScopeCss() {
  if (document.getElementById('archive-scope-css')) return;
  const style = document.createElement('style');
  style.id = 'archive-scope-css';
  style.textContent = ARCHIVE_SCOPE_CSS;
  document.head.appendChild(style);
}

/* ---------- 格式化 / 纯判定 ---------- */

function humanSize(bytes) {
  if (bytes == null) return '';
  const n = Number(bytes);
  if (!Number.isFinite(n)) return '';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

function fmtTime(iso) {
  if (!iso || typeof iso !== 'string') return '未返回';
  const d = iso.slice(0, 10);
  const m = iso.match(/(\d{2}:\d{2}:\d{2})/);
  return d + ' ' + (m ? m[1] : '');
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

function kindLabel(kind) {
  if (kind === 'persona') return '人格档';
  if (kind === 'full') return '全量档';
  if (kind === 'snapshot') return '全量快照';
  if (kind === 'manual') return '全量';
  return kind || '未知';
}

function shortId(id) {
  return typeof id === 'string' && id.length > 6 ? id.slice(-6) : String(id || '—');
}

/* K15（契约 §2.1 v1.3）：本页自有的只读 / 本地态控件一律用 span 语义元素，不造 <button>。
   - role=button：tabindex=0，Enter / Space 与点击等价触发；
   - role=checkbox：aria-checked 随点击 / 键盘同步切换。
   写动作按钮仍由共享动作工厂（ctx.actions.render / createActionsApi）产出，不在本文件创建。 */
function makeSpanControl(ui, cls, label, role) {
  const el = ui.el('span', cls, label);
  el.setAttribute('role', role);
  /* 交互 span 一律可聚焦：role=button / role=checkbox 都走键盘等价触发。 */
  el.setAttribute('tabindex', '0');
  if (role === 'checkbox') el.setAttribute('aria-checked', 'false');
  return el;
}

function bindActivate(el, handler) {
  el.addEventListener('click', (ev) => {
    ev.stopPropagation();
    handler();
  });
  el.addEventListener('keydown', (ev) => {
    if (ev.key === ' ' || ev.key === 'Enter') {
      ev.preventDefault();
      ev.stopPropagation();
      handler();
    }
  });
}

function itemSignature(items) {
  return (items || []).map((it) => [
    (it && it.id) || '', (it && it.atIso) || '', (it && it.kind) || '', it && it.bytes,
    it && it.files, it && it.manifestOk, (it && it.group) || '',
  ].join('~')).join('|');
}

/* ---------- 刻度条（保留上限占用） ---------- */

function ratioPct(num, den) {
  if (!den || den <= 0) return 0;
  const pct = Math.round((Number(num) / Number(den)) * 100);
  return Math.max(0, Math.min(100, pct));
}

function applyMeter(ref, pct, num, den, unit, state, reason) {
  const cells = ref.cells;
  let on = Math.round(pct / 10);
  if (pct > 0) on = Math.max(1, on);
  on = Math.max(0, Math.min(10, on));
  cells.forEach((cell, i) => {
    const lit = i < on;
    cell.classList.toggle('is-on', lit);
    cell.classList.toggle('is-warn', lit && state === 'warn');
    cell.classList.toggle('is-err', lit && state === 'err');
    cell.classList.remove('is-over');
  });
  let text = pct + '% · ' + num + ' / ' + den + (unit ? ' ' + unit : '');
  if (reason) text += ' · ' + reason;
  ref.val.textContent = text;
}

function meterState(items, keep) {
  const broken = (items || []).filter((it) => it && it.manifestOk === false).length;
  const over = keep != null && items.length > keep ? items.length - keep : 0;
  if (broken > 0) return { state: 'err', reason: '清单缺失 ' + broken };
  if (over > 0) return { state: 'err', reason: '超上限 ' + over };
  return { state: 'ok', reason: '' };
}

function buildMeter(ui, label, num, den, unit, state, reason) {
  const pct = ratioPct(num, den);
  const row = ui.el('div', 'meter-row');
  const labelEl = ui.el('span', 'tui-row-label', label);
  row.appendChild(labelEl);

  /* 与共享 meter 结构对齐：条与 0/50/100 刻度同处 .meter-plot，宽度天然一致。 */
  const plot = ui.el('div', 'meter-plot');
  const box = ui.el('div', 'meter track');
  const cells = [];
  for (let i = 0; i < 10; i++) {
    const cell = ui.el('div', 'cell');
    box.appendChild(cell);
    cells.push(cell);
  }
  plot.appendChild(box);

  const scale = ui.el('div', 'meter-scale track-scale');
  ['0', '50', '100'].forEach((t) => scale.appendChild(ui.el('span', null, t)));
  plot.appendChild(scale);
  row.appendChild(plot);

  const val = ui.el('span', 'meter-val track-val');
  row.appendChild(val);

  const ref = { row, cells, val, unit: unit || '', state: state || 'ok', reason: reason || '' };
  applyMeter(ref, pct, num, den, ref.unit, ref.state, ref.reason);
  return ref;
}

/* ---------- readout 读数板（共享构造器，列宽走显式模板） ---------- */

/* 批次表 7 列：led 竖条 18 / 批次号 1fr / 类型 76 / 时间 150 / 大小 92 / 校验 52 / 文件数+详情 156。 */
const BATCH_COLS = [
  { cls: 'ro-led', label: '' },
  { cls: 'ro-name', label: '批次号' },
  { cls: 'ro-kind', label: '类型' },
  { cls: 'ro-addr', label: '时间' },
  { cls: 'ro-lat', label: '大小' },
  { cls: 'ro-http', label: '校验' },
  { cls: 'ro-time', label: '文件数' },
];
const BATCH_TEMPLATE = '18 1fr 76 150 92 52 156';

/* 详情文件清单 3 列：文件 1fr / 大小 92 / sha256 前 8 位 92。 */
const DETAIL_COLS = [
  { cls: 'ro-name', label: '文件' },
  { cls: 'ro-lat', label: '大小' },
  { cls: 'ro-http', label: 'sha256' },
];
const DETAIL_TEMPLATE = '1fr 92 92';
const DETAIL_ROW_LIMIT = 200;

function detailBoard(ui, items) {
  const board = makeReadout(ui, DETAIL_COLS, DETAIL_TEMPLATE);
  items.slice(0, DETAIL_ROW_LIMIT).forEach((f) => {
    const sha = typeof f.sha256 === 'string' && f.sha256 ? f.sha256.slice(0, 8) : '—';
    board.addRow([f.name, humanSize(f.bytes), sha]);
  });
  const wrap = ui.el('div', 'readout-wrap');
  wrap.appendChild(board.el);
  return wrap;
}

/* ---------- 批次行 + 展开详情 ---------- */

function buildItemRow(ui, state, it, opts) {
  const expanded = !!opts.expanded;
  const selected = !!opts.selected;
  const led = ui.el('span', 'led');
  led.classList.add(it.manifestOk ? 'state-ok' : 'state-down');
  if (selected) led.classList.add('is-lit');
  const checkText = it.manifestOk ? '通过' : '缺失';
  const nameNode = ui.el('span');
  nameNode.appendChild(document.createTextNode(it.id));
  let chipCls = 'filter-chip is-empty';
  if (it.kind === 'persona' || it.kind === 'snapshot' || it.kind === 'full') chipCls = 'filter-chip';
  const chip = ui.el('span', chipCls);
  /* 类型徽章只做静态配色：persona 用 led 系中性强调，snapshot/full 用 warn；均复用 :root token，不写 is-active。 */
  if (it.kind === 'persona') {
    chip.style.color = 'var(--led)';
    chip.style.textShadow = '0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10)';
    chip.style.borderColor = 'var(--led-dim)';
  } else if (it.kind === 'snapshot' || it.kind === 'full') {
    chip.style.color = 'var(--warn)';
    chip.style.textShadow = '0 0 5px rgba(var(--warn-rgb), .32), 0 0 14px rgba(var(--warn-rgb), .10)';
    chip.style.borderColor = 'var(--warn)';
  }
  chip.appendChild(ui.el('span', 'chip-label', kindLabel(it.kind)));

  const board = makeReadout(ui, BATCH_COLS, BATCH_TEMPLATE);
  const { row, cells } = board.addRow([
    led, nameNode, chip, fmtTime(it.atIso), humanSize(it.bytes), checkText,
    (it.files != null ? it.files + ' 文件' : '—'),
  ]);
  /* 表头只挂在首行板上；其余行板摘掉共享构造器生成的表头节点。 */
  if (!opts.showHead) board.head.remove();

  row.style.cursor = 'pointer';
  row.title = '回车 / 空格 切换选中；点右侧「详情」展开清单';
  row.setAttribute('role', 'button');
  row.setAttribute('tabindex', '0');
  row.setAttribute('aria-selected', String(selected));
  row.classList.toggle('is-selected', selected);
  /* 选中态视觉（左 2px 青条 + 行底提亮 + 批号 fg）由 CSS .readout-row.is-selected 负责，不写 inline 覆盖。 */

  const tail = cells[cells.length - 1];
  const moreBtn = makeSpanControl(ui, 'opt-btn is-ghost ro-more', '详情', 'button');
  moreBtn.setAttribute('aria-expanded', String(expanded));
  bindActivate(moreBtn, () => {
    row.dispatchEvent(new CustomEvent('ro-detail-toggle', { detail: it.id, bubbles: true }));
  });
  tail.appendChild(moreBtn);
  if (selected) tail.appendChild(ui.el('span', 'row-flag', '已选中'));

  const holder = ui.el('div', 'ro-item');
  const wrap = ui.el('div', 'readout-wrap');
  wrap.appendChild(board.el);
  holder.appendChild(wrap);

  /* 整行 click / 键盘 = 只 toggle 选中，不碰展开；展开走行内「详情」按钮。 */
  row.addEventListener('click', () => {
    row.dispatchEvent(new CustomEvent('ro-select-toggle', { detail: it.id, bubbles: true }));
  });
  row.addEventListener('keydown', (ev) => {
    if (ev.key === ' ' || ev.key === 'Enter') {
      ev.preventDefault();
      row.dispatchEvent(new CustomEvent('ro-select-toggle', { detail: it.id, bubbles: true }));
    }
  });
  return holder;
}

/* 详情清单：先读缓存，未缓存则拉 GET /api/archive?id=<id>；行数上限 200。 */
async function fillDetail(ui, state, filesBox, id) {
  const cached = state.detailCache.get(id);
  if (cached && cached.loading) {
    filesBox.appendChild(ui.el('div', 'info-row', '正在读取文件清单…'));
    return;
  }
  if (cached && cached.error) {
    filesBox.appendChild(ui.el('div', 'info-row', '清单读取失败：' + cached.error));
    return;
  }
  if (cached && cached.ok) {
    renderDetailPayload(ui, filesBox, cached.data);
    return;
  }
  filesBox.appendChild(ui.el('div', 'info-row', '正在读取文件清单…'));
  state.detailCache.set(id, { loading: true });

  let res;
  try {
    res = await state.api.get('/api/archive?id=' + encodeURIComponent(id));
  } catch (e) {
    res = { ok: false, error: (e && e.message) || 'network' };
  }
  if (!filesBox.isConnected) return;

  if (!res || res.ok === false) {
    const err = (res && res.error) || 'unavailable';
    state.detailCache.set(id, { error: err });
    filesBox.replaceChildren();
    filesBox.appendChild(ui.el('div', 'info-row', '清单读取失败：' + err));
    return;
  }
  state.detailCache.set(id, { ok: true, data: res });
  renderDetailPayload(ui, filesBox, res);
}

function renderDetailPayload(ui, filesBox, d) {
  filesBox.replaceChildren();
  const items = Array.isArray(d.items) ? d.items : [];
  if (!items.length) {
    filesBox.appendChild(ui.el('div', 'info-row', '清单为空'));
    return;
  }
  filesBox.appendChild(detailBoard(ui, items));
  if (items.length > DETAIL_ROW_LIMIT) {
    const note = ui.el('div', 'info-row');
    note.appendChild(ui.el('span', 'info-label', '清单'));
    note.appendChild(ui.el('span', 'info-value', '共 ' + items.length + ' 条，只显示前 ' + DETAIL_ROW_LIMIT));
    filesBox.appendChild(note);
  }
}

/* ---------- 写动作声明与执行 ---------- */

/* 后端动作白名单（server/routes/archive-ops.ts）：create | snapshot | verify | restore | delete | export。
   前端 ctx 不下发 manifest，先从 /api/plugins 本插件记录的 actions[] 取声明；取不到再用本地兜底表。
   兜底表不含 snapshot：快照仅在后端声明 actions[] 中出现时才渲染（后端由他人单元接通）。 */
const ACTION_ID_WHITELIST = new Set(['create', 'verify', 'restore', 'delete', 'export', 'snapshot']);

/* fallback-actions（后端 actions[] 链路就绪后删）：本地兜底声明，文案与 manifest 对齐。
   multi: 'multi' 可多选逐条执行；'single' 一次只打 1 条，多选时禁用。
   confirmInBody: 后端 restore / delete 要求 body.confirm=true，由工厂 composeBody 注入。 */
const FALLBACK_DECLS = [
  { id: 'create', family: 'archive', label: '人格备份', style: 'primary', method: 'POST', path: '/api/archive', enableWhen: 'always', multi: 'single', body: { action: 'create' }, busyLabel: '备份中…' },
  { id: 'snapshot', family: 'archive', label: '全量备份', style: 'warn', method: 'POST', path: '/api/archive', enableWhen: 'always', multi: 'single', body: { action: 'snapshot' }, busyLabel: '复制中…' },
  { id: 'verify', family: 'archive', label: '校验', style: 'ghost', method: 'POST', path: '/api/archive', enableWhen: 'selected', multi: 'multi', body: { action: 'verify' } },
  { id: 'restore', family: 'archive', label: '恢复', style: 'warn', method: 'POST', path: '/api/archive', enableWhen: 'selected', multi: 'single', body: { action: 'restore' }, confirmInBody: true, busyLabel: '恢复中…' },
  { id: 'delete', family: 'archive', label: '删除', style: 'danger', method: 'POST', path: '/api/archive', enableWhen: 'selected', multi: 'multi', body: { action: 'delete' }, confirmInBody: true },
  { id: 'export', family: 'archive', label: '导出', style: 'ghost', method: 'POST', path: '/api/archive', enableWhen: 'selected', multi: 'multi', body: { action: 'export' } },
];

function readDeclaredActions(ctx) {
  const plugins = ctx.data && ctx.data.plugins && Array.isArray(ctx.data.plugins.items) ? ctx.data.plugins.items : [];
  const mine = plugins.find((p) => p && p.id === 'archive');
  return mine && Array.isArray(mine.actions) ? mine.actions : [];
}

function resolveActionDecls(ctx, state) {
  const declared = readDeclaredActions(ctx);
  const source = declared.length ? declared : FALLBACK_DECLS;
  /* multi 缺省时按动作 id 归一：校验 / 删除 / 导出逐条多选；恢复 / 备份 / 快照单条。
     恢复业务口径为 single（即使 manifest 误标 multi，也在此覆盖）。 */
  const MULTI_BY_ID = { verify: 'multi', delete: 'multi', export: 'multi', restore: 'single', create: 'single', snapshot: 'single' };
  const CONFIRM_IN_BODY = new Set(['restore', 'delete']);
  /* 确认条警示行：工厂 confirmNote 落地后渲染；{n} 由工厂替换为选中条数。
     恢复的"N 个文件"本应取后端覆盖文件数，当前静态声明拿不到逐条文件数，先保留 {n} 语义。 */
  const CONFIRM_NOTE_BY_ID = {
    delete: '不可撤销，文件同时从归档目录移除；旧批次只读不可删',
    restore: '恢复会覆盖当前 vivian 活文件（目标 {n} 个文件全部覆盖）；来源根不符的批次会被拒绝',
    export: '逐条导出，各生成一个 zip',
  };
  /* 确认键档位：delete 确认键做成危险色实心。 */
  const CONFIRM_STYLE_BY_ID = { delete: 'danger' };
  /* 禁用 title 覆盖工厂默认文案。 */
  const DISABLED_REASON_BY_ID = {
    delete: '删除一次可批量，确认后不可撤销',
    restore: '恢复一次只针对 1 条',
  };
  return source
    /* 拨块类动作（如 manifest 下发的 backup-toggle，family=continuitybackup、path 指向 /api/features/…）
       不属于写动作按钮：id 不在白名单、且无独立写语义，跳过；页面另由独立 led-switch 拨块控制。
       另：continuitybackup 为 token 族声明（仅用于让 POST /api/tokens 认可 continuitybackup 动作族），
       不参与动作栏渲染；id 不在白名单，同样在此被过滤。 */
    .filter((d) => d && d.label && ACTION_ID_WHITELIST.has(d.id))
    .map((d) => ({
      id: d.id,
      family: d.family || 'archive',
      label: d.label,
      style: d.style || 'ghost',
      method: d.method || 'POST',
      path: d.path || '/api/archive',
      enableWhen: d.enableWhen || 'selected',
      /* 恢复业务口径恒为 single：即使 manifest 误标 multi，也在此覆盖为单条。 */
      multi: d.id === 'restore' ? 'single' : (d.multi === 'multi' ? 'multi' : (MULTI_BY_ID[d.id] || 'single')),
      body: { action: d.id, ...(d.body || {}) },
      confirmInBody: CONFIRM_IN_BODY.has(d.id),
      confirmNote: CONFIRM_NOTE_BY_ID[d.id],
      confirmStyle: CONFIRM_STYLE_BY_ID[d.id],
      disabledReason: DISABLED_REASON_BY_ID[d.id],
      busyLabel: d.busyLabel || '执行中…',
    }));
}

function lastLine(log) {
  if (typeof log !== 'string' || log.trim() === '') return '';
  const lines = log.split(/\r?\n/).filter((l) => l.trim() !== '');
  return lines.length ? lines[lines.length - 1].trim() : '';
}

/* 单条回执文案：成功按动作格式化；失败回错误码 + 日志末行（PT-029：不看 res.ok 不写假成功）。
   工厂逐条串行调用，每条原始 res 经此格式化进汇总明细；不做页面层聚合。 */
function formatActionResult(decl, res) {
  if (!res || res.ok === false) {
    const err = (res && res.error) || 'unknown_error';
    const detail = (res && res.detail) || '';
    const tail = lastLine(res && res.log);
    let msg = err;
    if (detail) msg += ' · ' + detail;
    if (tail) msg += ' · 日志末行: ' + tail;
    return msg;
  }

  switch (decl.id) {
    case 'create': {
      const n = Number(res.fileCount || res.files || 0);
      const miss = Array.isArray(res.skipped) && res.skipped.length > 0 ? ' · 缺件 ' + res.skipped.length : '';
      const tag = res.kind === 'persona' ? '人格档' : (res.kind || '批次');
      return `新增${tag} ${res.id} · ${n} 文件 · ${humanSize(res.bytes) || '—'}${miss}`;
    }
    case 'snapshot': {
      const sn = Number(res.fileCount || res.files || 0);
      const sec = res.elapsedMs != null ? ` · 耗时 ${Math.round(Number(res.elapsedMs) / 1000)}s` : '';
      return `全量档 ${res.id} · ${sn} 文件 · ${humanSize(res.bytes) || '—'}${sec}`;
    }
    case 'verify': {
      const files = Number(res.files ?? 0);
      const missing = Array.isArray(res.missing) ? res.missing.length : 0;
      const changed = Array.isArray(res.changed) ? res.changed.length : 0;
      return `校验完成 · ${files} 文件 · 缺失 ${missing} · 改动 ${changed}`;
    }
    case 'restore':
      return `已恢复 ${shortId(res.id || '')} · ${res.restored ?? 0} 个文件`;
    case 'delete':
      return `已删除批次 ${res.id || ''}`;
    case 'export': {
      const zip = res.path || res.exportZip || '';
      const size = res.bytes != null ? ' · ' + humanSize(res.bytes) : '';
      return zip ? `已导出 ${zip}${size}` : '已导出 zip 归档';
    }
    default:
      return '完成';
  }
}

function orderedTargets(state) {
  return (state.items || []).filter((it) => state.selectedIds.has(it.id));
}

/* 工厂 getTargets：确认条逐条列目标（id · 类型 · 体积）。 */
function targetsForBar(state, sel) {
  const ids = new Set(sel || []);
  return (state.items || [])
    .filter((it) => ids.has(it.id))
    .map((it) => ({ id: it.id, kind: kindLabel(it.kind), size: humanSize(it.bytes) || '—' }));
}


/* ---------- W180-B：自动纳入范围清单（只读） ---------- */

function scopeKey(scope) {
  if (!scope) return 'none';
  if (scope.ok === false) return 'off';
  const t = scope.totals || {};
  return [scope.at || '', Number(t.modules) || 0, Number(t.files) || 0, Number(t.bytes) || 0].join('|');
}

function scopeTypeLabel(type) {
  return type === 'file' ? '文件' : '目录';
}

/* W180-A 的服务端清单字段尚未定稿：这里按常见别名取值，缺字段一律退成 0 / '—'，不抛错。 */
function scopeRowView(it) {
  const row = it && typeof it === 'object' ? it : {};
  const files = Number(row.files != null ? row.files : row.fileCount);
  const bytes = Number(row.bytes != null ? row.bytes : row.size);
  return {
    label: String(row.label || row.title || row.name || row.id || row.module || '—'),
    type: row.type === 'file' ? 'file' : 'dir',
    files: Number.isFinite(files) ? files : 0,
    bytes: Number.isFinite(bytes) ? bytes : 0,
    depsBytes: Number(row.depsBytes) || 0,
  };
}

function scopeTotalsView(scope) {
  const items = Array.isArray(scope && scope.items) ? scope.items.map(scopeRowView) : [];
  const t = (scope && scope.totals) || {};
  const files = Number(t.files);
  const bytes = Number(t.bytes);
  return {
    items,
    files: Number.isFinite(files) ? files : items.reduce((n, it) => n + it.files, 0),
    bytes: Number.isFinite(bytes) ? bytes : items.reduce((n, it) => n + it.bytes, 0),
    depsFiles: Number(t.depsFiles) || 0,
    depsBytes: Number(t.depsBytes) || 0,
    modules: Number.isFinite(Number(t.modules)) ? Number(t.modules) : items.length,
  };
}

/* 服务端 discoveredScopes 缺省（旧响应）时退成一行说明，不造空壳行。 */
function renderScope(ui, box, scope) {
  box.replaceChildren();
  const head = ui.el('div', 'archive-scope-head');
  head.appendChild(ui.el('span', 'archive-scope-title', '当前自动纳入的存档范围'));
  const view = scopeTotalsView(scope);
  if (view.items.length === 0) {
    head.appendChild(ui.el('span', 'archive-scope-total', scope && scope.ok === false ? '清单读取失败' : '暂无清单'));
    box.appendChild(head);
    box.appendChild(ui.el('div', 'archive-scope-note',
      '服务端未返回 discoveredScopes（旧版响应）：人格备份仍按人格白名单整包打包，范围随插件目录自动扩展。'));
    return;
  }
  head.appendChild(ui.el('span', 'archive-scope-total',
    view.modules + ' 个模块 · ' + view.files + ' 文件 · ' + humanSize(view.bytes)));
  box.appendChild(head);

  view.items.forEach((it) => {
    const row = ui.el('div', 'archive-scope-row');
    row.appendChild(ui.el('span', 'k', it.label));
    row.appendChild(ui.el('span', 't', scopeTypeLabel(it.type)));
    row.appendChild(ui.el('span', 'n', String(it.files)));
    row.appendChild(ui.el('span', 's', humanSize(it.bytes)));
    if (it.depsBytes > 0) row.appendChild(ui.el('span', 'archive-scope-deps', '含依赖 ' + humanSize(it.depsBytes)));
    box.appendChild(row);
  });

  const noteTipText = [
    '范围随已启用功能 / 插件清单自动扩展，放新插件目录即自动纳入。',
    'node_modules 与根级运行日志 logs 由全量备份剔除并标注来源；人格备份只收白名单内文件。',
  ].join('\n');
  if (view.depsFiles > 0) {
    const warnEl = ui.el('div', 'archive-scope-note', '当前人格范围含 ' + view.depsFiles + ' 个依赖文件（' + humanSize(view.depsBytes) + '）');
    warnEl.setAttribute('data-tars-tip', noteTipText);
    box.appendChild(warnEl);
  } else {
    head.setAttribute('data-tars-tip', noteTipText);
  }
}

function buildScopeSection(ui, box, state, scope) {
  const wrap = ui.el('div', 'archive-scope');
  state.scopeBox = wrap;
  state.scopeKey = scopeKey(scope);
  renderScope(ui, wrap, scope);
  box.appendChild(wrap);
}

function buildActionSection(ui, box, state, ctx, onToggleFeature) {
  const introRow = ui.el('div', 'action-hint');
  introRow.style.cssText = 'display:inline-flex;align-items:center;gap:4px;';
  introRow.appendChild(ui.el('span', null, '手动快照写入 archives/'));
  const introTip = ui.el('span', 'tars-tip-dot', '?');
  introTip.tabIndex = 0;
  introTip.setAttribute('data-tars-tip', '手动备份写入 archives/（独立于持续自动备份）。\n· 人格备份（轻量）：人格设定 / 记忆 / 情绪 / 工具组 / 状态 / 引用 / 插件。\n· 全量备份：整份瘦身归档（剔除 node_modules / 运行日志 / 大型二进制）。\n每次写动作现签一次性 token，执行前先在确认条核对目标。');
  introRow.appendChild(introTip);
  box.appendChild(introRow);

  /* 自动纳入范围清单：直接读 /api/archive 的 discoveredScopes，旧响应缺省时退成一行说明。 */
  buildScopeSection(ui, box, state, state.scope);

  const targetLine = ui.el('div', 'act-hint');
  state.targetLine = targetLine;
  box.appendChild(targetLine);
  refreshTargetLine(state);

  const toolbar = ui.el('div', 'plugin-actions');
  state.toolbar = toolbar;
  box.appendChild(toolbar);

  const actionsBox = ui.el('div', 'action-row archive-actions');
  toolbar.appendChild(actionsBox);

  const selectTools = ui.el('div', 'archive-select-tools');
  selectTools.style.display = 'inline-flex';
  selectTools.style.alignItems = 'center';
  selectTools.style.gap = '6px';
  selectTools.style.marginLeft = 'auto';
  selectTools.style.flex = '0 0 auto';
  selectTools.style.whiteSpace = 'nowrap';

  const allBtn = makeSpanControl(ui, 'opt-btn is-ghost', '全选', 'checkbox');
  /* 「清空」是动作按钮，不是反相开关：用 role=button + aria-disabled，避免空集时被全局选中态 CSS 点亮反相。 */
  const clearBtn = makeSpanControl(ui, 'opt-btn is-ghost', '清空', 'button');
  state.allToggle = allBtn;
  state.clearToggle = clearBtn;
  bindActivate(allBtn, () => {
    (state.items || []).forEach((it) => state.selectedIds.add(it.id));
    rerenderList(state);
  });
  bindActivate(clearBtn, () => {
    if (clearBtn.getAttribute('aria-disabled') === 'true') return;
    state.selectedIds.clear();
    rerenderList(state);
  });
  selectTools.appendChild(allBtn);
  selectTools.appendChild(clearBtn);
  toolbar.appendChild(selectTools);
  refreshLocalToggles(state);

  const decls = resolveActionDecls(ctx, state);
  /* 同一套实现两条接线路径：宿主已接线 ctx.actions.render 走宿主；未接线本地用 createActionsApi 工厂兜底。
     工厂负责四档样式 / 选中禁用 / 逐条串行 / 点前确认条 / 汇总；本页只供声明、选中集合、目标明细与回执格式化。 */
  const actionsApi = (ctx && ctx.actions && typeof ctx.actions.render === 'function')
    ? ctx.actions
    : createActionsApi(
      {
        ui,
        api: ctx.api,
        tokenPlugin: 'archive',
        tokenFamily: 'archive',
        defaultTimeoutMs: 30_000,
        /* 单条回执明细：复用本页格式化，保留 verify 缺失/变更、restore 恢复数、export zip 等逐条摘要。 */
        resultRender: (res, decl, targetId) => formatActionResult(decl, res, targetId),
        /* 逐条结果回调：delete 成功剪掉选中；create/restore 成功挂 is-flash 高亮。 */
        onResult: (item) => {
          if (!item || item.ok === false) return;
          if (item.action === 'delete' && item.target && item.target.id != null) {
            state.selectedIds.delete(item.target.id);
          }
          if ((item.action === 'create' || item.action === 'restore') && item.res && item.res.id) {
            state.highlightId = item.res.id;
          }
          rerenderList(state);
        },
      },
      {
        decls,
        getSelection: () => [...state.selectedIds],
        getTargets: (sel) => targetsForBar(state, sel),
      });
  const handle = actionsApi.render(actionsBox, { selection: [...state.selectedIds] });
  state.actionsGroup = {
    refresh() { if (handle && typeof handle.setSelection === 'function') handle.setSelection([...state.selectedIds]); },
    handle,
  };
  if (handle && typeof handle.onAction === 'function') {
    handle.onAction((evt) => { if (evt && evt.ok !== false) void ctx.refresh(); });
  }

  /* 主次分隔：主操作（首位 primary）与其余之间 16px + 1px --line 竖分隔；其余彼此 8px。 */
  const actBoxRow = actionsBox.firstElementChild;
  if (actBoxRow && actBoxRow.children.length > 1) {
    const primary = actBoxRow.children[0];
    const divider = ui.el('span');
    divider.style.width = '1px';
    divider.style.height = '20px';
    divider.style.background = 'var(--line)';
    divider.style.flex = 'none';
    primary.after(divider);
    actBoxRow.style.gap = '8px';
    primary.style.marginRight = '8px';
    divider.style.marginRight = '8px';
  }

  /* 持续自动备份：只控制"每次变更后自动存档"，不门控上面的手动动作。 */
  const switchRow = ui.el('div', 'lamp-row');
  const sw = ui.el('span', 'led-switch');
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-checked', state.feat && state.feat.enabled ? 'true' : 'false');
  sw.appendChild(ui.el('span', 'thumb'));
  const swLabel = ui.el('span', 'label', state.feat && state.feat.enabled ? '已开启' : '未开启');
  sw.appendChild(swLabel);
  sw.addEventListener('click', () => onToggleFeature(sw, swLabel));
  switchRow.appendChild(sw);
  switchRow.appendChild(ui.el('span', 'lamp-name', '持续备份：每次变更后自动存档'));
  box.appendChild(switchRow);
}

/* ---------- 主入口 ---------- */

export default {
  stage: 'P3',

  async render(ctx) {
    const ui = ctx.ui;
    injectArchiveCss();
    injectScopeCss();
    const root = ui.el('div', 'blocks');
    const state = {
      kpiBox: null, meterBox: null, bodyBox: null, actBox: null, toolbar: null,
      meter: null, lastSig: '', expanded: new Set(), feat: null, onRefresh: null,
      items: [], highlightId: null,
      selectedIds: new Set(), detailCache: new Map(), actionsGroup: null, targetLine: null,
      allToggle: null, clearToggle: null,
      scope: null, scopeBox: null, scopeKey: '',
      ui, api: ctx.api,
    };
    root.__archiveState = state;
    state.onRefresh = () => { void ctx.refresh(); };

    const [r, featR] = await Promise.all([
      ctx.api.get('/api/archive'),
      ctx.api.get('/api/features'),
    ]);
    const items = r && Array.isArray(r.items) ? r.items : [];
    const keep = r && typeof r.keep === 'number' && r.keep > 0 ? r.keep : null;
    const featItems = featR && Array.isArray(featR.items) ? featR.items : [];
    state.feat = featItems.find((f) => f.id === 'continuityBackup') || null;
    state.scope = r && r.discoveredScopes ? r.discoveredScopes : null;

    const makeBlock = (title) => {
      const b = ui.el('div', 'block');
      const head = ui.el('div', 'block-head');
      head.appendChild(ui.el('div', 'block-title', title));
      const body = ui.el('div', 'block-body');
      b.appendChild(head);
      b.appendChild(body);
      root.appendChild(b);
      return body;
    };

    state.kpiBox = ui.el('div', 'kpi-row');
    state.meterBox = ui.el('div', 'meter-box archive-meter');
    state.bodyBox = ui.el('div');
    state.actBox = ui.el('div');
    const overviewBody = makeBlock('存档概览');
    overviewBody.appendChild(state.kpiBox);
    overviewBody.appendChild(state.meterBox);
    /* 块序：概览 → 手动备份与校验（五按钮首屏可见）→ 批次列表。 */
    const actBody = makeBlock('手动备份与校验');
    actBody.appendChild(state.actBox);
    makeBlock('批次列表').appendChild(state.bodyBox);

    /* KPI：最新批次 / 校验通过 / 批次总数 / 保留上限 */
    const okCount = items.filter((it) => it.manifestOk !== false).length;
    state.kpiBox.appendChild(ui.kpiCard(items.length ? fmtTime(items[0].atIso) : '—', '最新批次'));
    state.kpiBox.appendChild(ui.kpiCard(okCount, '校验通过'));
    state.kpiBox.appendChild(ui.kpiCard(items.length, '批次总数'));
    state.kpiBox.appendChild(ui.kpiCard(keep != null ? String(keep) : '—', '保留上限'));

    if (r && r.ok !== false && keep != null) {
      const st = meterState(items, keep);
      state.meter = buildMeter(ui, '存档占用', items.length, keep, '批', st.state, st.reason);
      state.meterBox.appendChild(state.meter.row);
    }

    renderBody(ui, state, state.bodyBox, r, items);

    buildActionSection(
      ui, state.actBox, state, ctx,
      (sw, label) => toggleFeature(ctx, state, sw, label),
    );

    const saveSec = buildTarsSaveSection(ui, ctx);
    root.appendChild(saveSec);

    state.lastSig = sigOf(r, items);
    return root;
  },

  async update(ctx, host) {
    const st = host && host.__archiveState;
    if (!host || !st || !st.bodyBox || !st.bodyBox.isConnected) return;
    const r = await ctx.api.get('/api/archive');
    const items = r && Array.isArray(r.items) ? r.items : [];
    const keep = r && typeof r.keep === 'number' && r.keep > 0 ? r.keep : null;
    const sig = sigOf(r, items);
    if (sig === st.lastSig) return;
    const scroller = closestScroller(host);
    const prevTop = scroller.scrollTop;
    st.lastSig = sig;

    renderBody(ctx.ui, st, st.bodyBox, r, items);

    /* 范围清单通常不随批次变，只在服务端 at/总量变化时重绘，避免多余重建。 */
    const nextScope = r && r.discoveredScopes ? r.discoveredScopes : null;
    if (st.scopeBox && st.scopeBox.isConnected && scopeKey(nextScope) !== st.scopeKey) {
      st.scope = nextScope;
      st.scopeKey = scopeKey(nextScope);
      renderScope(ctx.ui, st.scopeBox, nextScope);
    }

    if (st.meterBox) st.meterBox.replaceChildren();
    if (r && r.ok !== false && keep != null) {
      const ms = meterState(items, keep);
      if (!st.meter || !st.meter.row || !st.meter.row.isConnected) {
        st.meter = buildMeter(ctx.ui, '存档占用', items.length, keep, '批', ms.state, ms.reason);
      }
      applyMeter(st.meter, ratioPct(items.length, keep), items.length, keep, st.meter.unit, ms.state, ms.reason);
      st.meterBox.appendChild(st.meter.row);
    } else {
      st.meter = null;
    }
    refreshActionsGroup(st);
    refreshTargetLine(st);
    scroller.scrollTop = prevTop;
  },
};

function sigOf(r, items) {
  const off = !r || r.ok === false;
  const keep = r && typeof r.keep === 'number' ? r.keep : -1;
  return (off ? 'off' : 'on') + '|' + keep + '|' + itemSignature(items);
}

function refreshActionsGroup(state) {
  if (state.actionsGroup && typeof state.actionsGroup.refresh === 'function') {
    state.actionsGroup.refresh();
  }
}

/* 操作目标行：无选中给 warn 引导；有选中列已选批次。随 selectedIds 实时联动。 */
function refreshTargetLine(state) {
  if (!state.targetLine) return;
  const n = state.selectedIds.size;
  if (n === 0) {
    state.targetLine.className = 'act-hint is-empty';
    state.targetLine.textContent = '未选中 —— 先在下方列表点选 1 条或多条';
    refreshLocalToggles(state);
    return;
  }
  const targets = orderedTargets(state);
  state.targetLine.className = 'act-target';
  state.targetLine.replaceChildren();
  const k = document.createElement('span');
  k.className = 'k';
  k.textContent = '目标：';
  const v = document.createElement('span');
  v.className = 'v';
  v.textContent = targets.map((it) => it.id).join('、');
  const nEl = document.createElement('span');
  nEl.className = 'n';
  nEl.textContent = `（${n} 条）`;
  state.targetLine.appendChild(k);
  state.targetLine.appendChild(v);
  state.targetLine.appendChild(nEl);
  refreshLocalToggles(state);
}

/* 全选 / 清空后整表重渲染，并重刷按钮可用性与目标行。 */
function rerenderList(state) {
  if (!state.bodyBox) return;
  renderBody(state.ui, state, state.bodyBox, { ok: true }, state.items || []);
  refreshActionsGroup(state);
  refreshTargetLine(state);
  refreshLocalToggles(state);
}

/* 本地开关同步：全选=选中集满（aria-checked + is-active 双同步）；清空=纯动作，空集时 aria-disabled。 */
function refreshLocalToggles(state) {
  if (state.allToggle) {
    const total = (state.items || []).length;
    const all = total > 0 && state.selectedIds.size === total;
    state.allToggle.setAttribute('aria-checked', String(all));
    state.allToggle.classList.toggle('is-active', all);
  }
  if (state.clearToggle) {
    const empty = state.selectedIds.size === 0;
    /* 清空不是复选框：绝不写 aria-checked，否则空集会被 .opt-btn[aria-checked="true"] 反相点亮。 */
    state.clearToggle.setAttribute('aria-disabled', String(empty));
  }
}

/* 列表下方的独立详情块：同时只展开 1 条；不影响 selectedIds 与按钮可用性。 */
function buildDetailBlock(ui, state, bodyBox, it) {
  const box = ui.el('div', 'ro-detail-block');
  const head = ui.el('div', 'panel-head');
  head.appendChild(ui.el('div', 'block-title', `批次详情 · ${it.id}`));
  const actions = ui.el('div', 'head-actions');
  const closeBtn = makeSpanControl(ui, 'opt-btn is-ghost ro-more', '关闭', 'button');
  bindActivate(closeBtn, () => {
    state.expanded.clear();
    renderBody(state.ui, state, bodyBox, { ok: true }, state.items || []);
    refreshActionsGroup(state);
    refreshTargetLine(state);
  });
  actions.appendChild(closeBtn);
  head.appendChild(actions);
  box.appendChild(head);

  const groupLabel = it.group === 'legacy' ? '旧批次（E:\\qq-agent）' : '当前批次';
  const metaLines = [
    ['路径', it.path || '未返回'],
    ['类型', kindLabel(it.kind)],
    ['分组', groupLabel],
    ['脱敏', it.redacted != null ? String(it.redacted) : '未返回'],
    ['大小', humanSize(it.bytes) || '未返回'],
    ['导出包', it.exportZip || '无'],
  ];
  metaLines.forEach(([k, v]) => {
    const line = ui.el('div', 'info-row');
    line.appendChild(ui.el('span', 'info-label', k));
    line.appendChild(ui.el('span', 'info-value', v));
    box.appendChild(line);
  });
  const filesBox = ui.el('div', 'detail-files');
  box.appendChild(filesBox);
  bodyBox.appendChild(box);
  fillDetail(ui, state, filesBox, it.id);
}

function renderBody(ui, state, bodyBox, r, items) {
  bodyBox.replaceChildren();
  state.items = items;
  /* 清掉已不存在批次的选中态与展开态；不做隐式默认选中。 */
  state.selectedIds = new Set([...state.selectedIds].filter((id) => items.some((it) => it.id === id)));
  state.expanded = new Set([...state.expanded].filter((id) => items.some((it) => it.id === id)));
  if (!r || r.ok === false) {
    refreshTargetLine(state);
    bodyBox.appendChild(ui.emptyState('桥接不在线，只显示本机状态', '', '存档接口当前不可用，恢复后此处列出备份批次与详情。'));
    return;
  }
  if (!items.length) {
    state.selectedIds.clear();
    state.expanded.clear();
    refreshTargetLine(state);
    bodyBox.appendChild(ui.emptyState('存档批次为空', 'P3 · /api/archive', '暂无备份批次，接入持续备份后此处列出批次、时间、类型与体积。'));
    return;
  }
  const head = ui.el('div', 'panel-head');
  const actions = ui.el('div', 'head-actions');
  const refreshBtn = makeSpanControl(ui, 'tool-btn', '刷新', 'button');
  bindActivate(refreshBtn, () => { if (state.onRefresh) state.onRefresh(); });
  actions.appendChild(refreshBtn);
  head.appendChild(actions);
  bodyBox.appendChild(head);

  refreshTargetLine(state);

  const list = ui.el('div');
  list.style.maxHeight = '420px';
  list.style.overflow = 'auto';
  /* 分组：当前批次（新归档根）/ 旧批次（E:\qq-agent，只读）。group 字段由后端读侧标注。 */
  const current = items.filter((it) => it.group !== 'legacy');
  const legacy = items.filter((it) => it.group === 'legacy');
  let rowIndex = 0;
  const renderGroup = (groupItems, title, extraCls) => {
    if (!groupItems.length) return;
    const group = ui.el('div', 'archive-group' + (extraCls ? ' ' + extraCls : ''));
    const head = ui.el('div', 'archive-group-head');
    head.appendChild(ui.el('span', 'archive-group-title', title));
    head.appendChild(ui.el('span', 'archive-group-count', `（${groupItems.length}）`));
    group.appendChild(head);
    groupItems.forEach((it) => {
      const holder = buildItemRow(ui, state, it, {
        expanded: state.expanded.has(it.id),
        selected: state.selectedIds.has(it.id),
        showHead: rowIndex === 0,
      });
      rowIndex += 1;
      if (state.highlightId && it.id === state.highlightId) holder.classList.add('is-flash');
      group.appendChild(holder);
    });
    list.appendChild(group);
  };
  renderGroup(current, '当前批次', 'archive-group-current');
  renderGroup(legacy, '旧批次（E:\\qq-agent）', 'archive-group-legacy');
  bodyBox.appendChild(list);

  /* 独立详情块：单条展开，点另一条的「详情」即切换。 */
  const expandedId = [...state.expanded][0];
  const expandedItem = expandedId ? items.find((it) => it.id === expandedId) : null;
  if (expandedItem) buildDetailBlock(ui, state, bodyBox, expandedItem);

  list.addEventListener('ro-select-toggle', (e) => {
    const id = e.detail;
    if (state.selectedIds.has(id)) state.selectedIds.delete(id);
    else state.selectedIds.add(id);
    renderBody(ui, state, bodyBox, r, items);
    refreshActionsGroup(state);
    refreshTargetLine(state);
  });
  list.addEventListener('ro-detail-toggle', (e) => {
    const id = e.detail;
    if (state.expanded.has(id)) state.expanded.clear();
    else state.expanded = new Set([id]);
    renderBody(ui, state, bodyBox, r, items);
  });
}

/* feature 开关：走统一写闸 postWithWriteGate 现签一次性 token 再 POST {enabled}；
   失败由底座译为可读错误并回滚拨块（feature_disabled / method_not_allowed / token_invalid 等）。 */
async function toggleFeature(ctx, state, sw, label) {
  const prev = sw.getAttribute('aria-checked') === 'true';
  const next = !prev;
  const res = await postWithWriteGate(ctx, {
    pluginId: 'archive',
    family: 'continuitybackup',
    url: '/api/features/continuityBackup',
    method: 'POST',
    body: { enabled: next },
  });
  if (res.ok) {
    sw.setAttribute('aria-checked', String(next));
    label.textContent = next ? '已开启' : '未开启';
    if (state.feat) state.feat.enabled = next;
  } else {
    label.textContent = '错误：' + (res.error || 'feature_disabled');
    sw.setAttribute('aria-checked', String(prev));
  }
}

/* ---------- .tars-save 四层记忆与存档槽（合并原独立 saves 插件） ---------- */
function saveToolBtn(ui, label, onClick) {
  const btn = ui.el('span', 'tool-btn', label);
  btn.setAttribute('role', 'button');
  btn.tabIndex = 0;
  btn.addEventListener('click', onClick);
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onClick();
    }
  });
  return btn;
}

async function savePostJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return res.json();
}

function buildTarsSaveSection(ui, ctx) {
  const box = ui.el('div', 'block');
  box.style.marginTop = '14px';
  box.style.padding = '12px';
  box.appendChild(ui.el('div', 'block-head', '.tars-save 四层记忆与存档槽（换脑不失忆 · S/L 快照）'));

  const row1 = ui.el('div', '');
  row1.style.display = 'flex';
  row1.style.flexWrap = 'wrap';
  row1.style.gap = '8px';
  row1.style.alignItems = 'center';
  row1.style.marginTop = '8px';

  const slotSelect = ui.el('select', 'tars-input');
  const slotIdInput = ui.el('input', 'tars-input');
  slotIdInput.placeholder = '新槽位 ID (小写)';
  const agentInput = ui.el('input', 'tars-input');
  agentInput.placeholder = '伙伴名称';
  const note = ui.el('span', 'muted', '加载中…');

  const row2 = ui.el('div', '');
  row2.style.display = 'flex';
  row2.style.flexWrap = 'wrap';
  row2.style.gap = '8px';
  row2.style.alignItems = 'center';
  row2.style.marginTop = '8px';
  const memInput = ui.el('input', 'tars-input');
  memInput.placeholder = '输入记忆内容或搜索词…';
  memInput.style.minWidth = '240px';
  const memList = ui.el('div', '');
  memList.style.marginTop = '8px';
  memList.style.display = 'flex';
  memList.style.flexDirection = 'column';
  memList.style.gap = '4px';

  const snapList = ui.el('div', '');
  snapList.style.marginTop = '8px';
  snapList.style.display = 'flex';
  snapList.style.flexDirection = 'column';
  snapList.style.gap = '6px';

  let activeSlot = 'default';

  const loadSnapshots = async () => {
    try {
      const targetSlot = slotSelect.value || activeSlot;
      if (!targetSlot) return;
      const data = await ctx.api.get('/api/saves/snapshots?slotId=' + encodeURIComponent(targetSlot));
      snapList.replaceChildren();
      const items = data && Array.isArray(data.snapshots) ? data.snapshots : [];
      if (!items.length) {
        snapList.appendChild(ui.el('div', 'muted', '暂无 .tars-save 快照'));
        return;
      }
      for (const s of items.slice(0, 12)) {
        const sr = ui.el('div', '');
        sr.style.display = 'flex';
        sr.style.gap = '8px';
        sr.style.alignItems = 'center';
        sr.appendChild(ui.el('span', 'muted', s.snapshotId + ' · ' + (s.label || 'manual')));
        sr.appendChild(saveToolBtn(ui, '读档回滚 (L)', () => {
          void (async () => {
            try {
              const res = await savePostJson('/api/saves/restore', { slotId: targetSlot, snapshotId: s.snapshotId });
              note.textContent = res && res.ok ? '已回滚至 ' + s.snapshotId : ((res && res.error) || '回滚失败');
              await loadSnapshots();
            } catch (err) {
              note.textContent = '回滚异常：' + (err && err.message ? err.message : String(err));
            }
          })();
        }));
        snapList.appendChild(sr);
      }
    } catch (err) {
      note.textContent = '快照读取失败：' + (err && err.message ? err.message : String(err));
    }
  };

  const loadSlots = async () => {
    try {
      const data = await ctx.api.get('/api/saves/slots');
      if (!data || data.ok === false) {
        note.textContent = (data && data.error) || '读取槽位失败';
        return;
      }
      activeSlot = data.activeSlotId || 'default';
      slotSelect.replaceChildren();
      const slots = Array.isArray(data.slots) ? data.slots : [];
      for (const s of slots) {
        const opt = Object.assign(ui.el('option', '', s.slotId + ' · ' + s.agentName + (s.slotId === activeSlot ? ' [当前]' : '')), { value: s.slotId });
        if (s.slotId === activeSlot) opt.selected = true;
        slotSelect.appendChild(opt);
      }
      note.textContent = slots.length ? ('当前槽位：' + activeSlot) : '暂无 .tars-save 存档槽，可在此新建';
      await loadSnapshots();
    } catch (err) {
      note.textContent = '加载失败：' + (err && err.message ? err.message : String(err));
    }
  };

  row1.appendChild(slotSelect);
  row1.appendChild(saveToolBtn(ui, '设为当前', () => {
    if (!slotSelect.value) return;
    void savePostJson('/api/saves/active', { slotId: slotSelect.value }).then((res) => {
      note.textContent = res && res.ok ? '已切换至 ' + slotSelect.value : ((res && res.error) || '切换失败');
      return loadSlots();
    }).catch((err) => { note.textContent = '切换异常：' + (err && err.message ? err.message : String(err)); });
  }));
  row1.appendChild(slotIdInput);
  row1.appendChild(agentInput);
  row1.appendChild(saveToolBtn(ui, '新建槽位', () => {
    const slotId = (slotIdInput.value || '').trim();
    const agentName = (agentInput.value || '').trim() || 'AI 伙伴';
    if (!slotId) { note.textContent = '请输入新槽位 ID'; return; }
    void savePostJson('/api/saves/slots', { slotId, agentName }).then((res) => {
      note.textContent = res && res.ok ? '已新建 ' + slotId : ((res && res.error) || '创建失败');
      slotIdInput.value = '';
      return loadSlots();
    }).catch((err) => { note.textContent = '创建异常：' + (err && err.message ? err.message : String(err)); });
  }));
  row1.appendChild(note);

  row2.appendChild(memInput);
  row2.appendChild(saveToolBtn(ui, '记住', () => {
    const content = (memInput.value || '').trim();
    if (!content) return;
    void savePostJson('/api/saves/remember', { slotId: slotSelect.value || activeSlot, scope: 'public', content }).then((res) => {
      note.textContent = res && res.ok ? '已写入记忆' : ((res && res.error) || '写入失败');
      memInput.value = '';
    }).catch((err) => { note.textContent = '写入异常：' + (err && err.message ? err.message : String(err)); });
  }));
  row2.appendChild(saveToolBtn(ui, '检索', () => {
    const query = (memInput.value || '').trim();
    void savePostJson('/api/saves/search', { slotId: slotSelect.value || activeSlot, query, topK: 8 }).then((res) => {
      memList.replaceChildren();
      const hits = res && Array.isArray(res.hits) ? res.hits : [];
      if (!hits.length) {
        memList.appendChild(ui.el('div', 'muted', '无命中'));
        return;
      }
      for (const h of hits) {
        memList.appendChild(ui.el('div', 'muted', '[' + (res.mode || 'bm25') + ' ' + Number(h.score || 0).toFixed(2) + '] ' + (h.entry && h.entry.content)));
      }
    }).catch((err) => { note.textContent = '检索异常：' + (err && err.message ? err.message : String(err)); });
  }));
  row2.appendChild(saveToolBtn(ui, '新建快照 (S)', () => {
    void savePostJson('/api/saves/snapshots', { slotId: slotSelect.value || activeSlot, label: 'manual' }).then((res) => {
      note.textContent = res && res.ok ? '已保存快照' : ((res && res.error) || '快照失败');
      return loadSnapshots();
    }).catch((err) => { note.textContent = '快照异常：' + (err && err.message ? err.message : String(err)); });
  }));

  slotSelect.addEventListener('change', () => { void loadSnapshots(); });
  box.appendChild(row1);
  box.appendChild(row2);
  box.appendChild(memList);
  box.appendChild(snapList);
  void loadSlots();
  return box;
}
