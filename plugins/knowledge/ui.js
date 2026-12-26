// SPDX-License-Identifier: MIT
'use strict';

import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';

/**
 * knowledge · 槽位隔离的知识库与本地梗理解闭环
 * 原则：零轮询、零裸 #hex/rgba、零 innerHTML、零空 catch、零 setInterval。
 */

const STATUS_LABEL = {
  verified: '已核实',
  candidate: '待核实',
  rejected: '已拒收',
};

const KIND_LABEL = {
  meme: '热梗',
  entity: '角色/指代',
  topic: '话题锚点',
};

const UNRESOLVED_STATUS_LABEL = {
  open: '待解',
  resolved: '已补全',
  dismissed: '已忽略',
};

const ACTOR_LABEL = {
  'idle-auto': '空闲自愈',
  entity: '本体纠错',
  owner: '主人',
  'cli-repair': 'CLI 纠错',
  'boot-migrate': '启动迁入',
  'bridge-api': '桥接口',
  system: '系统',
};

const RULE_LABEL = {
  missing_source_on_verified: '缺来源',
  hijack_or_injection_payload: '注入/劫持风险',
  invalid_scope_format: '作用域非法',
  empty_or_circular_meaning: '释义空/循环',
  duplicate_or_alias_collision: '重名/别名碰撞',
  stale_unverified_candidate: '长期未核实',
  hot_unresolved_meme: '高频未解梗',
};

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function formatDateTime(ts) {
  if (!ts || !Number.isFinite(Number(ts))) return '—';
  const d = new Date(Number(ts));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function styleBtn(btn, isAccent) {
  btn.style.border = isAccent
    ? '1px solid color-mix(in srgb, var(--led) 48%, transparent)'
    : '1px solid var(--line)';
  btn.style.background = isAccent
    ? 'color-mix(in srgb, var(--led) 10%, transparent)'
    : 'color-mix(in srgb, var(--led) 4%, transparent)';
  btn.style.color = isAccent ? 'var(--led-hi)' : 'var(--fg)';
  btn.style.borderRadius = '3px';
  btn.style.cursor = 'pointer';
  return btn;
}

function styleInput(el) {
  el.classList.add('tars-input');
  el.style.width = '100%';
  el.style.boxSizing = 'border-box';
  el.style.padding = '6px 10px';
  el.style.fontSize = '12.5px';
  return el;
}

function makeBlock(ui, titleText) {
  const block = ui.el('section', 'panel-block kb-block');
  block.style.display = 'flex';
  block.style.flexDirection = 'column';
  block.style.gap = '10px';
  block.style.padding = '14px 16px';
  block.style.marginBottom = '12px';
  block.style.background = 'var(--bg-2)';
  block.style.border = '1px solid var(--line)';
  const title = ui.el('div', 'block-title', titleText);
  title.style.fontSize = '13px';
  title.style.fontWeight = '600';
  title.style.color = 'var(--fg)';
  title.style.borderLeft = '2px solid var(--led)';
  title.style.paddingLeft = '8px';
  block.appendChild(title);
  return block;
}

function makeLabeledField(ui, labelText, inputEl) {
  const wrap = ui.el('label', 'kb-field');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '4px';
  const lbl = ui.el('span', 'kb-field-label', labelText);
  lbl.style.fontSize = '12px';
  lbl.style.color = 'var(--fg-2)';
  wrap.appendChild(lbl);
  wrap.appendChild(styleInput(inputEl));
  return wrap;
}

function setStatusText(el, msg, isErr) {
  if (!el) return;
  el.textContent = msg || '';
  el.style.color = isErr ? 'var(--err)' : 'var(--fg-2)';
}

function parseCsvList(raw) {
  return String(raw || '')
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function fetchJson(ctx, url) {
  const data = await ctx.api.get(url);
  if (!data || data.ok === false) {
    throw new Error(String((data && (data.detail || data.error)) || '请求失败'));
  }
  return data;
}

function makeMetricCard(ui, label, value, sub) {
  const card = ui.el('div', 'kb-metric');
  card.style.padding = '10px 12px';
  card.style.border = '1px solid var(--line)';
  card.style.background = 'var(--bg)';
  card.style.minWidth = '112px';
  card.style.flex = '1 1 112px';
  const lbl = ui.el('div', 'kb-metric-label', label);
  lbl.style.fontSize = '11.5px';
  lbl.style.color = 'var(--text-faint)';
  const val = ui.el('div', 'kb-metric-val', String(value));
  val.style.fontFamily = 'var(--font-mono)';
  val.style.fontSize = '20px';
  val.style.fontWeight = '600';
  val.style.color = 'var(--led-hi)';
  val.style.margin = '2px 0';
  const subEl = ui.el('div', 'kb-metric-sub', sub || '');
  subEl.style.fontSize = '11px';
  subEl.style.color = 'var(--fg-3)';
  card.appendChild(lbl);
  card.appendChild(val);
  card.appendChild(subEl);
  return { card, val, subEl };
}

function renderUnresolvedList(st) {
  const { ui, unresolvedHost, unresolvedItems } = st;
  unresolvedHost.textContent = '';
  const openItems = (unresolvedItems || []).filter((it) => it && it.status === 'open');
  if (openItems.length === 0) {
    const empty = ui.el('div', 'kb-empty', '当前没有待解梗词。遇到看不懂的梗或图，模型可调用 qq_knowledge_log_unresolved 自动记到这里。');
    empty.style.fontSize = '12px';
    empty.style.color = 'var(--fg-2)';
    unresolvedHost.appendChild(empty);
    return;
  }
  for (const item of openItems.slice(0, 20)) {
    const row = ui.el('div', 'kb-unresolved-row');
    row.style.display = 'flex';
    row.style.flexWrap = 'wrap';
    row.style.alignItems = 'center';
    row.style.justifyContent = 'space-between';
    row.style.gap = '8px';
    row.style.padding = '8px 10px';
    row.style.border = '1px solid var(--line)';
    row.style.background = 'var(--bg)';

    const info = ui.el('div', 'kb-unresolved-info');
    info.style.flex = '1 1 260px';
    info.style.display = 'flex';
    info.style.flexDirection = 'column';
    info.style.gap = '3px';
    const head = ui.el('div', 'kb-unresolved-head', `${item.term} · ${UNRESOLVED_STATUS_LABEL[item.status] || item.status} · 命中 ${item.hits || 1} 次 · ${item.roomKey || 'global'}`);
    head.style.fontSize = '13px';
    head.style.fontWeight = '600';
    head.style.color = 'var(--fg)';
    info.appendChild(head);
    if (item.context) {
      const ctxEl = ui.el('div', 'kb-unresolved-ctx', `上下文：${item.context}`);
      ctxEl.style.fontSize = '12px';
      ctxEl.style.color = 'var(--fg-2)';
      info.appendChild(ctxEl);
    }
    if (item.imageHint) {
      const imgEl = ui.el('div', 'kb-unresolved-img', `图线索：${item.imageHint}`);
      imgEl.style.fontSize = '12px';
      imgEl.style.color = 'var(--fg-2)';
      info.appendChild(imgEl);
    }

    const actions = ui.el('div', 'kb-unresolved-actions');
    actions.style.display = 'flex';
    actions.style.gap = '6px';
    const fillBtn = styleBtn(ui.el('button', 'tool-btn', '回填到录入框'), true);
    fillBtn.type = 'button';
    fillBtn.addEventListener('click', () => {
      st.resolveUnresolvedId = item.id;
      st.termInput.value = item.term || '';
      st.scopeInput.value = item.roomKey || 'global';
      st.kindSelect.value = item.kind === 'image_ref' ? 'meme' : (item.kind || 'meme');
      st.statusSelect.value = 'verified';
      st.sourceInput.value = st.sourceInput.value || 'owner:manual';
      setStatusText(st.formStatusEl, `已载入待解项「${item.term}」，补全释义后点击保存即可自动核销。`, false);
    });
    const dismissBtn = styleBtn(ui.el('button', 'tool-btn', '忽略'), false);
    dismissBtn.type = 'button';
    dismissBtn.addEventListener('click', async () => {
      const res = await postWithWriteGate(st.ctx, {
        pluginId: 'knowledge',
        family: 'knowledge',
        action: 'knowledge',
        url: '/api/knowledge/unresolved',
        body: { slotId: st.slotId, action: 'dismiss', id: item.id, note: '主人忽略' },
        buttonEl: dismissBtn,
        lockKey: `knowledge:dismiss:${item.id}`,
        busyText: '忽略中…',
      });
      if (!res.ok) {
        setStatusText(st.formStatusEl, '忽略失败：' + String(res.error || '操作失败'), true);
        return;
      }
      const data = res.data || {};
      if (data.snapshot) applySnapshot(st, data.snapshot);
      setStatusText(st.formStatusEl, `已忽略待解项「${item.term}」。`, false);
    });
    actions.appendChild(fillBtn);
    actions.appendChild(dismissBtn);

    row.appendChild(info);
    row.appendChild(actions);
    unresolvedHost.appendChild(row);
  }
}

function renderEntriesList(st) {
  const { ui, listHost, entries } = st;
  listHost.textContent = '';
  if (!Array.isArray(entries) || entries.length === 0) {
    const empty = ui.el('div', 'kb-empty', '未找到匹配词条。可点「从旧版迁入词库」或手动录入新词条。');
    empty.style.fontSize = '12px';
    empty.style.color = 'var(--fg-2)';
    listHost.appendChild(empty);
    return;
  }
  for (const e of entries) {
    const card = ui.el('div', 'kb-entry-card');
    card.style.padding = '10px 12px';
    card.style.border = '1px solid var(--line)';
    card.style.background = 'var(--bg)';
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.gap = '4px';

    const top = ui.el('div', 'kb-entry-top');
    top.style.display = 'flex';
    top.style.flexWrap = 'wrap';
    top.style.justifyContent = 'space-between';
    top.style.gap = '8px';
    const termEl = ui.el('span', 'kb-entry-term', e.term);
    termEl.style.fontSize = '13px';
    termEl.style.fontWeight = '600';
    termEl.style.color = 'var(--fg)';
    const metaText = [
      KIND_LABEL[e.kind] || e.kind,
      STATUS_LABEL[e.status] || e.status,
      e.scope || 'global',
      formatDateTime(e.updatedAt),
    ].join(' · ');
    const metaEl = ui.el('span', 'kb-entry-meta', metaText);
    metaEl.style.fontSize = '11px';
    metaEl.style.color = e.status === 'verified' ? 'var(--led-hi)' : 'var(--fg-2)';
    top.appendChild(termEl);
    top.appendChild(metaEl);
    card.appendChild(top);

    const meaningEl = ui.el('div', 'kb-entry-meaning', e.meaning || '（无释义）');
    meaningEl.style.fontSize = '12px';
    meaningEl.style.color = 'var(--fg)';
    card.appendChild(meaningEl);

    const subParts = [];
    if (Array.isArray(e.aliases) && e.aliases.length) subParts.push(`别名：${e.aliases.join(' / ')}`);
    if (Array.isArray(e.sources) && e.sources.length) subParts.push(`来源：${e.sources.join(' / ')}`);
    if (e.usage) subParts.push(`用法：${e.usage}`);
    if (subParts.length) {
      const subEl = ui.el('div', 'kb-entry-sub', subParts.join(' · '));
      subEl.style.fontSize = '11px';
      subEl.style.color = 'var(--fg-2)';
      card.appendChild(subEl);
    }

    const rowBtns = ui.el('div', 'kb-entry-actions');
    rowBtns.style.display = 'flex';
    rowBtns.style.flexWrap = 'wrap';
    rowBtns.style.gap = '6px';
    rowBtns.style.marginTop = '4px';

    const editBtn = styleBtn(ui.el('button', 'tool-btn', '装入编辑'), false);
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => {
      st.resolveUnresolvedId = '';
      st.termInput.value = e.term || '';
      st.kindSelect.value = e.kind || 'meme';
      st.scopeInput.value = e.scope || 'global';
      st.statusSelect.value = e.status || 'candidate';
      st.meaningInput.value = e.meaning || '';
      st.aliasesInput.value = Array.isArray(e.aliases) ? e.aliases.join(', ') : '';
      st.sourceInput.value = Array.isArray(e.sources) && e.sources.length ? e.sources.join(', ') : 'owner:manual';
      st.usageInput.value = e.usage || '';
      setStatusText(st.formStatusEl, `已装入「${e.term}」，修改后点击保存到知识库。`, false);
      st.termInput.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    });

    const delBtn = styleBtn(ui.el('button', 'tool-btn', '删除'), false);
    delBtn.type = 'button';
    const confirmDel = createInlineConfirm(delBtn, { confirmText: '再点确认删除', ttlMs: 3500 });
    confirmDel.onClick(async () => {
      const res = await postWithWriteGate(st.ctx, {
        pluginId: 'knowledge',
        family: 'knowledge',
        action: 'knowledge',
        url: '/api/knowledge/delete',
        body: { slotId: st.slotId, id: e.id },
        buttonEl: delBtn,
        lockKey: `knowledge:delete:${e.id}`,
        busyText: '删除中…',
      });
      if (!res.ok) {
        setStatusText(st.syncStatusEl, '删除失败：' + String(res.error || '操作失败'), true);
        return;
      }
      const data = res.data || {};
      if (data.snapshot) applySnapshot(st, data.snapshot);
      setStatusText(st.syncStatusEl, `已删除「${e.term}」。`, false);
    });

    rowBtns.appendChild(editBtn);
    rowBtns.appendChild(delBtn);
    card.appendChild(rowBtns);

    listHost.appendChild(card);
  }
}

function renderAuditList(st) {
  const { ui, auditHost, recentAudit } = st;
  if (!auditHost) return;
  auditHost.textContent = '';
  const list = Array.isArray(recentAudit) ? recentAudit : [];
  if (list.length === 0) {
    const empty = ui.el('div', 'kb-audit-empty', '暂无自动纠错或变更记录。');
    empty.style.fontSize = '12px';
    empty.style.color = 'var(--fg-2)';
    auditHost.appendChild(empty);
    return;
  }
  for (const row of list.slice(0, 15)) {
    const el = ui.el('div', 'kb-audit-row');
    el.style.padding = '6px 10px';
    el.style.border = '1px solid var(--line)';
    el.style.background = 'var(--bg)';
    el.style.fontSize = '11.5px';
    el.style.color = 'var(--fg-2)';
    const actor = ACTOR_LABEL[row.actor] || row.actor || '系统';
    const parts = [formatDateTime(row.at), actor, row.action || 'event'];
    if (row.term) parts.push(`「${row.term}」`);
    if (row.detail) parts.push(row.detail);
    el.textContent = parts.join(' · ');
    auditHost.appendChild(el);
  }
}

function renderCheckReport(st, report) {
  const { ui, checkHost } = st;
  checkHost.textContent = '';
  if (!report) return;
  const sum = ui.el(
    'div',
    'kb-check-summary',
    `巡检结果：${report.ok ? '通过（零错误）' : '发现错误'} · 错误 ${report.errorCount || 0} 条 · 提醒 ${report.warnCount || 0} 条 · 检查时间 ${formatDateTime(report.checkedAt)}`,
  );
  sum.style.fontSize = '12px';
  sum.style.fontWeight = '600';
  sum.style.color = (report.errorCount || 0) > 0 ? 'var(--err)' : 'var(--led-hi)';
  checkHost.appendChild(sum);

  const findings = Array.isArray(report.findings) ? report.findings : [];
  if (findings.length === 0) {
    const okMsg = ui.el('div', 'kb-check-ok', '7 项规则全部通过：来源齐全、作用域合法、无注入风险、无空/循环释义、无重名碰撞、无过期候选或高频未解梗。');
    okMsg.style.fontSize = '12px';
    okMsg.style.color = 'var(--fg-2)';
    checkHost.appendChild(okMsg);
    return;
  }
  for (const f of findings.slice(0, 40)) {
    const row = ui.el('div', 'kb-finding-row');
    row.style.padding = '7px 10px';
    row.style.border = '1px solid var(--line)';
    row.style.background = 'var(--bg)';
    row.style.fontSize = '12px';
    const sev = f.severity === 'error' ? '错误' : '提醒';
    const ruleName = RULE_LABEL[f.rule] || f.rule;
    const text = `[${sev} · ${ruleName}] ${f.term || f.entryId} — ${f.detail || ''}`;
    row.textContent = text;
    row.style.color = f.severity === 'error' ? 'var(--err)' : 'var(--fg)';
    checkHost.appendChild(row);
  }
}

function applySnapshot(st, snap) {
  if (!snap || !snap.ok) return;
  st.slotId = snap.slotId || '';
  st.entries = Array.isArray(snap.entries) ? snap.entries : [];
  st.unresolvedItems = Array.isArray(snap.unresolved) ? snap.unresolved : [];
  st.recentAudit = Array.isArray(snap.recentAudit) ? snap.recentAudit : [];
  const c = snap.counts || {};
  st.slotMetaEl.textContent = `当前槽位：${st.slotId || '—'} · 词库路径：${snap.knowledgePath || '—'} · 待解路径：${snap.unresolvedPath || '—'}`;
  st.mTotal.val.textContent = String(c.total ?? 0);
  st.mTotal.subEl.textContent = snap.source === 'slot' ? '已落盘槽位' : '尚未初始化';
  st.mVerified.val.textContent = String(c.verified ?? 0);
  st.mVerified.subEl.textContent = '参与 L0 脚注注入';
  st.mCandidate.val.textContent = String(c.candidate ?? 0);
  st.mCandidate.subEl.textContent = '待人工/Agent 核实';
  st.mUnresolved.val.textContent = String(c.openUnresolved ?? 0);
  st.mUnresolved.subEl.textContent = `累计 ${c.unresolvedTotal ?? 0} 条`;
  st.cliHost.textContent = '';
  for (const cmd of (Array.isArray(snap.cliHints) ? snap.cliHints : [])) {
    const code = uiElCode(st.ui, cmd);
    st.cliHost.appendChild(code);
  }
  renderUnresolvedList(st);
  renderEntriesList(st);
  renderAuditList(st);
}

function uiElCode(ui, text) {
  const el = ui.el('code', 'kb-cli-chip', text);
  el.style.display = 'block';
  el.style.padding = '6px 10px';
  el.style.fontSize = '12px';
  el.style.background = 'var(--bg)';
  el.style.border = '1px solid var(--line)';
  el.style.color = 'var(--led-hi)';
  el.style.userSelect = 'all';
  return el;
}

async function reloadList(st) {
  const q = encodeURIComponent(st.searchInput.value.trim());
  const status = encodeURIComponent(st.filterStatus.value);
  const url = `/api/knowledge?q=${q}&status=${status}&limit=50`;
  const snap = await fetchJson(st.ctx, url);
  applySnapshot(st, snap);
}

function buildKnowledgeView(root, initial, ui, ctx) {
  const st = {
    ui,
    ctx,
    slotId: '',
    entries: [],
    unresolvedItems: [],
    resolveUnresolvedId: '',
  };
  root.replaceChildren();
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.gap = '4px';

  // Block 01: Overview & Sync
  const b1 = makeBlock(ui, '01 概览与同步');
  st.slotMetaEl = ui.el('div', 'kb-slot-meta', '正在读取槽位知识库…');
  st.slotMetaEl.style.fontSize = '12px';
  st.slotMetaEl.style.color = 'var(--fg-2)';
  b1.appendChild(st.slotMetaEl);

  const metricRow = ui.el('div', 'kb-metrics-row');
  metricRow.style.display = 'flex';
  metricRow.style.flexWrap = 'wrap';
  metricRow.style.gap = '10px';
  st.mTotal = makeMetricCard(ui, '词条总数', '0', '—');
  st.mVerified = makeMetricCard(ui, '已核实', '0', '—');
  st.mCandidate = makeMetricCard(ui, '待核实', '0', '—');
  st.mUnresolved = makeMetricCard(ui, '待解梗本', '0', '—');
  metricRow.appendChild(st.mTotal.card);
  metricRow.appendChild(st.mVerified.card);
  metricRow.appendChild(st.mCandidate.card);
  metricRow.appendChild(st.mUnresolved.card);
  b1.appendChild(metricRow);

  const b1Btns = ui.el('div', 'kb-actions-row');
  b1Btns.style.display = 'flex';
  b1Btns.style.flexWrap = 'wrap';
  b1Btns.style.alignItems = 'center';
  b1Btns.style.gap = '8px';
  const importBtn = styleBtn(ui.el('button', 'tool-btn', '从旧版迁入词库'), true);
  importBtn.type = 'button';
  const refreshBtn = styleBtn(ui.el('button', 'tool-btn', '刷新'), false);
  refreshBtn.type = 'button';
  st.syncStatusEl = ui.el('span', 'kb-status', '');
  st.syncStatusEl.style.fontSize = '12px';
  b1Btns.appendChild(importBtn);
  b1Btns.appendChild(refreshBtn);
  b1Btns.appendChild(st.syncStatusEl);
  b1.appendChild(b1Btns);
  root.appendChild(b1);

  // Block 02: Unresolved Meme Ledger & Manual Entry
  const b2 = makeBlock(ui, '02 待解梗本与手动录入');
  st.unresolvedHost = ui.el('div', 'kb-unresolved-host');
  st.unresolvedHost.style.display = 'flex';
  st.unresolvedHost.style.flexDirection = 'column';
  st.unresolvedHost.style.gap = '8px';
  b2.appendChild(st.unresolvedHost);

  const formGrid = ui.el('div', 'kb-form-grid');
  formGrid.style.display = 'grid';
  formGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(180px, 1fr))';
  formGrid.style.gap = '10px';
  st.termInput = ui.el('input', 'kb-input');
  st.termInput.placeholder = '例如：尊嘟假嘟';
  st.kindSelect = ui.el('select', 'kb-select');
  for (const [v, t] of [['meme', '热梗'], ['entity', '角色/指代'], ['topic', '话题锚点']]) {
    const o = ui.el('option', '', t);
    o.value = v;
    st.kindSelect.appendChild(o);
  }
  st.scopeInput = ui.el('input', 'kb-input');
  st.scopeInput.value = 'global';
  st.scopeInput.placeholder = 'global 或 group:群号';
  st.statusSelect = ui.el('select', 'kb-select');
  for (const [v, t] of [['verified', '已核实'], ['candidate', '待核实'], ['rejected', '已拒收']]) {
    const o = ui.el('option', '', t);
    o.value = v;
    st.statusSelect.appendChild(o);
  }
  formGrid.appendChild(makeLabeledField(ui, '词条名称', st.termInput));
  formGrid.appendChild(makeLabeledField(ui, '类别', st.kindSelect));
  formGrid.appendChild(makeLabeledField(ui, '作用域', st.scopeInput));
  formGrid.appendChild(makeLabeledField(ui, '状态', st.statusSelect));
  b2.appendChild(formGrid);

  st.meaningInput = ui.el('textarea', 'kb-textarea');
  st.meaningInput.rows = 2;
  st.meaningInput.placeholder = '用大白话写清意思（避免只重复词条本身）';
  b2.appendChild(makeLabeledField(ui, '释义（必填）', st.meaningInput));

  const extraGrid = ui.el('div', 'kb-form-grid-2');
  extraGrid.style.display = 'grid';
  extraGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(220px, 1fr))';
  extraGrid.style.gap = '10px';
  st.aliasesInput = ui.el('input', 'kb-input');
  st.aliasesInput.placeholder = '逗号分隔，可选';
  st.sourceInput = ui.el('input', 'kb-input');
  st.sourceInput.value = 'owner:manual';
  st.sourceInput.placeholder = 'verified 热梗必填来源';
  st.usageInput = ui.el('input', 'kb-input');
  st.usageInput.placeholder = '什么时候用、避免误解，可选';
  extraGrid.appendChild(makeLabeledField(ui, '别名', st.aliasesInput));
  extraGrid.appendChild(makeLabeledField(ui, '来源', st.sourceInput));
  extraGrid.appendChild(makeLabeledField(ui, '用法说明', st.usageInput));
  b2.appendChild(extraGrid);

  const formActions = ui.el('div', 'kb-form-actions');
  formActions.style.display = 'flex';
  formActions.style.flexWrap = 'wrap';
  formActions.style.alignItems = 'center';
  formActions.style.gap = '8px';
  const saveBtn = styleBtn(ui.el('button', 'tool-btn', '保存到知识库'), true);
  saveBtn.type = 'button';
  const clearBtn = styleBtn(ui.el('button', 'tool-btn', '清空表单'), false);
  clearBtn.type = 'button';
  st.formStatusEl = ui.el('span', 'kb-status', '');
  st.formStatusEl.style.fontSize = '12px';
  formActions.appendChild(saveBtn);
  formActions.appendChild(clearBtn);
  formActions.appendChild(st.formStatusEl);
  b2.appendChild(formActions);
  root.appendChild(b2);

  // Block 03: Patrol Inspector & External Agent CLI
  const b3 = makeBlock(ui, '03 巡检查错与外部 Agent CLI');
  const b3Btns = ui.el('div', 'kb-check-actions');
  b3Btns.style.display = 'flex';
  b3Btns.style.flexWrap = 'wrap';
  b3Btns.style.alignItems = 'center';
  b3Btns.style.gap = '8px';
  const checkBtn = styleBtn(ui.el('button', 'tool-btn', '运行巡检查错'), true);
  checkBtn.type = 'button';
  const repairBtn = styleBtn(ui.el('button', 'tool-btn', '一键自动纠错'), false);
  repairBtn.type = 'button';
  st.checkStatusEl = ui.el('span', 'kb-status', '覆盖 7 项确定性规则，供 UI、空闲巡检与外部 Agent 共享。');
  st.checkStatusEl.style.fontSize = '12px';
  st.checkStatusEl.style.color = 'var(--fg-2)';
  b3Btns.appendChild(checkBtn);
  b3Btns.appendChild(repairBtn);
  b3Btns.appendChild(st.checkStatusEl);
  b3.appendChild(b3Btns);

  st.checkHost = ui.el('div', 'kb-check-host');
  st.checkHost.style.display = 'flex';
  st.checkHost.style.flexDirection = 'column';
  st.checkHost.style.gap = '6px';
  b3.appendChild(st.checkHost);

  const auditLabel = ui.el('div', 'kb-audit-label', '最近巡检与自愈记录（knowledge-audit.jsonl）：');
  auditLabel.style.fontSize = '12px';
  auditLabel.style.color = 'var(--fg-2)';
  b3.appendChild(auditLabel);
  st.auditHost = ui.el('div', 'kb-audit-host');
  st.auditHost.style.display = 'flex';
  st.auditHost.style.flexDirection = 'column';
  st.auditHost.style.gap = '4px';
  b3.appendChild(st.auditHost);

  const cliToggle = styleBtn(ui.el('button', 'tool-btn', '展开外部 Agent CLI 命令 ▾'), false);
  cliToggle.type = 'button';
  cliToggle.setAttribute('aria-expanded', 'false');
  const cliWrap = ui.el('div', 'kb-cli-wrap');
  cliWrap.hidden = true;
  cliWrap.style.display = 'none';
  cliWrap.style.flexDirection = 'column';
  cliWrap.style.gap = '6px';
  const cliLabel = ui.el('div', 'kb-cli-label', '外部 Agent 巡检命令（只读 JSON 输出，错误时退出码为 1）：');
  cliLabel.style.fontSize = '12px';
  cliLabel.style.color = 'var(--fg-2)';
  st.cliHost = ui.el('div', 'kb-cli-host');
  st.cliHost.style.display = 'flex';
  st.cliHost.style.flexDirection = 'column';
  st.cliHost.style.gap = '6px';
  cliWrap.appendChild(cliLabel);
  cliWrap.appendChild(st.cliHost);
  cliToggle.addEventListener('click', () => {
    const open = cliWrap.hidden;
    cliWrap.hidden = !open;
    cliWrap.style.display = open ? 'flex' : 'none';
    cliToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    cliToggle.textContent = open ? '收起外部 Agent CLI 命令 ▴' : '展开外部 Agent CLI 命令 ▾';
  });
  b3.appendChild(cliToggle);
  b3.appendChild(cliWrap);
  root.appendChild(b3);

  // Block 04: Search & Ledger
  const b4 = makeBlock(ui, '04 检索与词条台账');
  const searchRow = ui.el('div', 'kb-search-row');
  searchRow.style.display = 'flex';
  searchRow.style.flexWrap = 'wrap';
  searchRow.style.gap = '8px';
  st.searchInput = styleInput(ui.el('input', 'kb-search-input'));
  st.searchInput.style.flex = '1 1 220px';
  st.searchInput.style.width = 'auto';
  st.searchInput.placeholder = '输入词条、别名或释义关键词…';
  st.filterStatus = styleInput(ui.el('select', 'kb-filter-status'));
  st.filterStatus.style.flex = '0 0 120px';
  st.filterStatus.style.width = 'auto';
  for (const [v, t] of [['', '全部状态'], ['verified', '已核实'], ['candidate', '待核实'], ['rejected', '已拒收']]) {
    const o = ui.el('option', '', t);
    o.value = v;
    st.filterStatus.appendChild(o);
  }
  const searchBtn = styleBtn(ui.el('button', 'tool-btn', '检索'), true);
  searchBtn.type = 'button';
  searchRow.appendChild(st.searchInput);
  searchRow.appendChild(st.filterStatus);
  searchRow.appendChild(searchBtn);
  b4.appendChild(searchRow);

  st.listHost = ui.el('div', 'kb-list-host');
  st.listHost.style.display = 'flex';
  st.listHost.style.flexDirection = 'column';
  st.listHost.style.gap = '8px';
  b4.appendChild(st.listHost);
  root.appendChild(b4);

  // Event bindings
  importBtn.addEventListener('click', async () => {
    setStatusText(st.syncStatusEl, '正在安全迁入旧版词库…', false);
    const res = await postWithWriteGate(st.ctx, {
      pluginId: 'knowledge',
      family: 'knowledge',
      action: 'knowledge',
      url: '/api/knowledge/import-legacy',
      body: { slotId: st.slotId, includeSlang: true },
      buttonEl: importBtn,
      lockKey: 'knowledge:import-legacy',
      busyText: '迁入中…',
    });
    if (!res.ok) {
      setStatusText(st.syncStatusEl, '迁入失败：' + String(res.error || '操作失败'), true);
      return;
    }
    const data = res.data || {};
    if (data.snapshot) applySnapshot(st, data.snapshot);
    setStatusText(
      st.syncStatusEl,
      `迁入完成：chat-knowledge +${data.importedFromChatKnowledge || 0}，slang +${data.importedFromSlang || 0}，当前共 ${data.totalEntries || 0} 条。`,
      false,
    );
  });

  refreshBtn.addEventListener('click', async () => {
    try {
      refreshBtn.disabled = true;
      await reloadList(st);
      setStatusText(st.syncStatusEl, '已刷新。', false);
    } catch (err) {
      setStatusText(st.syncStatusEl, '刷新失败：' + String((err && err.message) || err), true);
    } finally {
      refreshBtn.disabled = false;
    }
  });

  clearBtn.addEventListener('click', () => {
    st.resolveUnresolvedId = '';
    st.termInput.value = '';
    st.meaningInput.value = '';
    st.aliasesInput.value = '';
    st.usageInput.value = '';
    st.scopeInput.value = 'global';
    st.sourceInput.value = 'owner:manual';
    setStatusText(st.formStatusEl, '表单已清空。', false);
  });

  saveBtn.addEventListener('click', async () => {
    const term = st.termInput.value.trim();
    const meaning = st.meaningInput.value.trim();
    if (!term || !meaning) {
      setStatusText(st.formStatusEl, '请填写词条名称与释义。', true);
      return;
    }
    const res = await postWithWriteGate(st.ctx, {
      pluginId: 'knowledge',
      family: 'knowledge',
      action: 'knowledge',
      url: '/api/knowledge/upsert',
      body: {
        slotId: st.slotId,
        resolveUnresolvedId: st.resolveUnresolvedId || '',
        entry: {
          term,
          kind: st.kindSelect.value,
          scope: st.scopeInput.value.trim() || 'global',
          status: st.statusSelect.value,
          meaning,
          aliases: parseCsvList(st.aliasesInput.value),
          sources: parseCsvList(st.sourceInput.value),
          usage: st.usageInput.value.trim(),
        },
      },
      buttonEl: saveBtn,
      lockKey: 'knowledge:upsert',
      busyText: '保存中…',
    });
    if (!res.ok) {
      setStatusText(st.formStatusEl, '保存失败：' + String(res.error || '操作失败'), true);
      return;
    }
    const data = res.data || {};
    st.resolveUnresolvedId = '';
    if (data.snapshot) applySnapshot(st, data.snapshot);
    setStatusText(st.formStatusEl, `已保存「${term}」（${data.action === 'updated' ? '更新' : '新增'}）。`, false);
  });

  checkBtn.addEventListener('click', async () => {
    try {
      checkBtn.disabled = true;
      setStatusText(st.checkStatusEl, '正在执行 7 项巡检规则…', false);
      const report = await fetchJson(ctx, '/api/knowledge/check');
      renderCheckReport(st, report);
      setStatusText(
        st.checkStatusEl,
        `完成：错误 ${report.errorCount || 0} 条 / 提醒 ${report.warnCount || 0} 条。`,
        (report.errorCount || 0) > 0,
      );
    } catch (err) {
      setStatusText(st.checkStatusEl, '巡检失败：' + String((err && err.message) || err), true);
    } finally {
      checkBtn.disabled = false;
    }
  });

  repairBtn.addEventListener('click', async () => {
    setStatusText(st.checkStatusEl, '正在执行安全自动纠错…', false);
    const res = await postWithWriteGate(st.ctx, {
      pluginId: 'knowledge',
      family: 'knowledge',
      action: 'knowledge',
      url: '/api/knowledge/repair',
      body: { slotId: st.slotId },
      buttonEl: repairBtn,
      lockKey: 'knowledge:repair',
      busyText: '纠错中…',
    });
    if (!res.ok) {
      setStatusText(st.checkStatusEl, '自动纠错失败：' + String(res.error || '操作失败'), true);
      return;
    }
    const data = res.data || {};
    if (data.snapshot) applySnapshot(st, data.snapshot);
    if (data.report) renderCheckReport(st, data.report);
    const s = (data.repair && data.repair.stats) || {};
    const totalFixed = (s.quarantinedHijack || 0) + (s.demotedMissingSource || 0) + (s.demotedCircularMeaning || 0) + (s.fixedInvalidScope || 0) + (s.mergedDuplicates || 0);
    setStatusText(
      st.checkStatusEl,
      totalFixed > 0
        ? `自动纠错完成：修正 ${totalFixed} 项（隔离 ${s.quarantinedHijack || 0} / 降级缺源 ${s.demotedMissingSource || 0} / 降级循环 ${s.demotedCircularMeaning || 0} / 修作用域 ${s.fixedInvalidScope || 0} / 合并重复 ${s.mergedDuplicates || 0}）。`
        : '无需修复：未发现可自动处理的确定性异常。',
      false,
    );
  });

  searchBtn.addEventListener('click', async () => {
    try {
      searchBtn.disabled = true;
      await reloadList(st);
    } catch (err) {
      setStatusText(st.syncStatusEl, '检索失败：' + String((err && err.message) || err), true);
    } finally {
      searchBtn.disabled = false;
    }
  });

  st.searchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      searchBtn.click();
    }
  });

  root._kbState = st;
  if (initial && initial.ok) {
    applySnapshot(st, initial);
  } else {
    void reloadList(st).catch((err) => {
      setStatusText(st.syncStatusEl, '读取失败：' + String((err && err.message) || err), true);
    });
  }
}

export default {
  stage: 'now',
  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks knowledge-page');
    let initial = null;
    try {
      initial = await fetchJson(ctx, '/api/knowledge');
    } catch (err) {
      initial = { ok: false, error: String((err && err.message) || err) };
    }
    buildKnowledgeView(root, initial, ui, ctx);
    return root;
  },
  update(root, data) {
    if (root && root._kbState && data && data.ok) {
      applySnapshot(root._kbState, data);
    }
  },
};
