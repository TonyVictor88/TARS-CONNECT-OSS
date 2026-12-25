// SPDX-License-Identifier: MIT
'use strict';

import { postWithWriteGate } from '../_shared/write-client.js';

/**
 * entity · 可挂载实体包（人物卡 / 身份配置 / 记忆资产 / 一致性体检）
 * 原则：零轮询、零硬编码人设、零裸 #hex/rgba、零 innerHTML、零空 catch。
 * 更新器仅替换代码目录；user-data/saves/<slotId>/ 永不覆盖。
 */

function parseCsvList(raw) {
  return String(raw || '')
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatCustomDates(list) {
  if (!Array.isArray(list) || list.length === 0) return '';
  return list
    .filter((item) => item && item.mmdd && item.label)
    .map((item) => `${item.mmdd}:${item.label}`)
    .join('\n');
}

function parseCustomDates(raw) {
  const out = [];
  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const m = t.match(/^(\d{2}-\d{2})\s*[:：=]\s*(.+)$/);
    if (!m) continue;
    out.push({ mmdd: m[1], label: m[2].trim().slice(0, 24) });
  }
  return out;
}

function formatDateTime(ts) {
  if (!ts || !Number.isFinite(Number(ts))) return '—';
  const d = new Date(Number(ts));
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function makeBlock(ui, titleText) {
  const block = ui.el('section', 'panel-block entity-block');
  block.style.display = 'flex';
  block.style.flexDirection = 'column';
  block.style.gap = '10px';
  block.style.padding = '14px 16px';
  block.style.marginBottom = '12px';
  block.style.background = 'var(--bg-2)';
  block.style.border = '1px solid var(--line)';
  const title = ui.el('div', 'block-title', titleText);
  title.style.margin = '0';
  block.appendChild(title);
  return block;
}

function makeFieldRow(ui, labelText, controlEl, hintText) {
  const row = ui.el('div', 'entity-field');
  row.style.display = 'grid';
  row.style.gridTemplateColumns = '130px 1fr';
  row.style.gap = '10px';
  row.style.alignItems = 'start';
  const label = ui.el('label', 'entity-label', labelText);
  label.style.fontSize = '12.5px';
  label.style.color = 'var(--fg-2)';
  label.style.paddingTop = '6px';
  const right = ui.el('div', 'entity-control');
  right.style.display = 'flex';
  right.style.flexDirection = 'column';
  right.style.gap = '4px';
  right.style.minWidth = '0';
  right.appendChild(controlEl);
  if (hintText) {
    const hint = ui.el('div', 'entity-hint', hintText);
    hint.style.fontSize = '11.5px';
    hint.style.color = 'var(--text-faint)';
    right.appendChild(hint);
  }
  row.appendChild(label);
  row.appendChild(right);
  return row;
}

function makeStatCard(ui, labelText, valueText, subText) {
  const card = ui.el('div', 'entity-stat');
  card.style.display = 'flex';
  card.style.flexDirection = 'column';
  card.style.gap = '4px';
  card.style.padding = '10px 12px';
  card.style.border = '1px solid var(--line-soft)';
  card.style.background = 'var(--bg)';
  const k = ui.el('span', 'entity-stat-k', labelText);
  k.style.fontSize = '11.5px';
  k.style.color = 'var(--text-faint)';
  const v = ui.el('span', 'entity-stat-v', valueText);
  v.style.fontFamily = 'var(--font-mono)';
  v.style.fontSize = '18px';
  v.style.fontWeight = '600';
  v.style.color = 'var(--led-hi)';
  card.appendChild(k);
  card.appendChild(v);
  if (subText) {
    const s = ui.el('span', 'entity-stat-s', subText);
    s.style.fontSize = '11px';
    s.style.color = 'var(--fg-3)';
    card.appendChild(s);
  }
  return { card, v, s: card.querySelector('.entity-stat-s') };
}

function makeInput(ui, placeholder, value) {
  const inp = ui.el('input', 'tars-input');
  inp.type = 'text';
  inp.placeholder = placeholder || '';
  inp.value = value || '';
  inp.style.width = '100%';
  inp.style.padding = '6px 10px';
  inp.style.fontSize = '12.5px';
  return inp;
}

function makeTextarea(ui, placeholder, rows) {
  const ta = ui.el('textarea', 'tars-input');
  ta.rows = rows || 3;
  ta.placeholder = placeholder || '';
  ta.style.width = '100%';
  ta.style.padding = '6px 10px';
  ta.style.fontSize = '12.5px';
  ta.style.fontFamily = 'var(--font-mono)';
  ta.style.resize = 'vertical';
  return ta;
}

function setStatusText(el, text, isErr) {
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isErr ? 'var(--err)' : 'var(--fg-2)';
}

function applySnapshot(st, snap) {
  if (!st || !snap || !snap.ok || !snap.active) return;
  const active = snap.active;
  const cfg = active.config || {};
  const stats = active.stats || {};
  const slots = Array.isArray(snap.slots) ? snap.slots : [];

  st.currentSlotId = active.slotId || 'default';
  st.slotSelect.replaceChildren();
  for (const s of slots) {
    const opt = document.createElement('option');
    opt.value = s.slotId;
    opt.textContent = `${s.displayName || s.slotId}（${s.slotId}）${s.isActive ? ' · 当前' : ''}`;
    if (s.slotId === st.currentSlotId) opt.selected = true;
    st.slotSelect.appendChild(opt);
  }

  st.displayNameInput.value = cfg.displayName || '';
  st.nicknamesInput.value = Array.isArray(cfg.nicknames) ? cfg.nicknames.join(', ') : '';
  st.mustReplyInput.value = Array.isArray(cfg.mustReplyKeywords) ? cfg.mustReplyKeywords.join(', ') : '';
  st.ownerLabelInput.value = cfg.ownerLabel || '主人';
  st.summaryInput.value = cfg.personaSummary || '';
  st.customDatesInput.value = formatCustomDates(cfg.customDates);

  st.slotPathEl.textContent = `槽位目录：${stats.relativePath || ('user-data/saves/' + st.currentSlotId)} · ${active.hasEntityFile ? 'entity.json 已创建' : '尚未保存 entity.json（当前使用通用默认值）'}`;
  st.boundaryEl.textContent = snap.updateBoundary || '升级仅替换代码目录，槽位目录永不覆盖。';

  st.statPersona.v.textContent = stats.hasPersona ? `${stats.personaChars} 字` : '未建卡';
  if (st.statPersona.s) st.statPersona.s.textContent = stats.hasPersona ? `更新 ${formatDateTime(stats.personaUpdatedAt)}` : 'L1-self/persona.md';
  st.statEpisodic.v.textContent = String(stats.episodicCount ?? 0);
  st.statSelfMem.v.textContent = String(stats.selfMemoryCount ?? 0);
  st.statSlang.v.textContent = String(stats.slangCount ?? 0);
  st.statSkills.v.textContent = String(stats.skillsCount ?? 0);
}

function renderHealthResult(st, res) {
  st.healthList.replaceChildren();
  if (!res || !res.ok) {
    setStatusText(st.healthStatus, '体检失败：' + (res && res.error ? res.error : '未知错误'), true);
    return;
  }
  const totalFlags = Number(res.totalFlags || 0);
  const selfCount = Number(res.selfMemory && res.selfMemory.total || 0);
  const slangCount = Number(res.slang && res.slang.total || 0);
  const slangNotes = Number(res.slang && res.slang.noteCount || 0);
  setStatusText(
    st.healthStatus,
    `只读体检完成（${formatDateTime(res.checkedAt)}）：自我记忆 ${selfCount} 条 · 黑话 ${slangCount} 条（慎用提示 ${slangNotes}）· 高危/越狱异常 ${totalFlags} 项`,
    totalFlags > 0
  );
  if (totalFlags === 0) {
    const okRow = uiTextRow(st.ui, '未检测到人设篡改、越狱注入或 AI 自认污染条目。', false);
    st.healthList.appendChild(okRow);
    return;
  }
  const pushItems = (kind, items) => {
    for (const item of items || []) {
      const text = `[${kind}] ${item.term || item.id || 'entry'} · ${(item.reasons || []).join('/')} · ${item.text || ''}`;
      st.healthList.appendChild(uiTextRow(st.ui, text, true));
    }
  };
  pushItems('自我记忆', res.selfMemory && res.selfMemory.suspicious);
  pushItems('黑话库', res.slang && res.slang.suspicious);
}

function uiTextRow(ui, text, warn) {
  const row = ui.el('div', 'entity-health-row', text);
  row.style.fontSize = '12px';
  row.style.fontFamily = 'var(--font-mono)';
  row.style.padding = '6px 10px';
  row.style.borderLeft = warn ? '2px solid var(--warn)' : '2px solid var(--led)';
  row.style.background = 'var(--bg)';
  row.style.color = warn ? 'var(--warn)' : 'var(--fg-2)';
  return row;
}

async function fetchEntitySnapshot(ctx) {
  const r = await ctx.api.get('/api/entity');
  return r;
}

function buildEntityView(root, data, ui, ctx) {
  root.replaceChildren();
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.gap = '4px';
  root.style.maxWidth = '1040px';

  const st = {
    ui,
    ctx,
    currentSlotId: 'default',
  };

  /* 01 当前挂载实体 */
  const b1 = makeBlock(ui, '当前挂载实体');
  const slotRow = ui.el('div', 'entity-slot-row');
  slotRow.style.display = 'flex';
  slotRow.style.flexWrap = 'wrap';
  slotRow.style.alignItems = 'center';
  slotRow.style.gap = '8px';
  st.slotSelect = ui.el('select', 'tars-input');
  st.slotSelect.style.minWidth = '240px';
  st.slotSelect.style.padding = '6px 10px';
  st.slotSelect.style.fontSize = '12.5px';
  const switchBtn = ui.el('button', 'tool-btn', '切换挂载槽位');
  switchBtn.type = 'button';
  const refreshBtn = ui.el('button', 'tool-btn', '刷新');
  refreshBtn.type = 'button';
  slotRow.appendChild(st.slotSelect);
  slotRow.appendChild(switchBtn);
  slotRow.appendChild(refreshBtn);
  b1.appendChild(slotRow);

  st.slotPathEl = ui.el('div', 'entity-slot-path', '正在读取当前槽位…');
  st.slotPathEl.style.fontSize = '11.5px';
  st.slotPathEl.style.fontFamily = 'var(--font-mono)';
  st.slotPathEl.style.color = 'var(--text-faint)';
  b1.appendChild(st.slotPathEl);

  st.displayNameInput = makeInput(ui, '例如：你的角色名（留空则完全跟人物卡走）');
  st.nicknamesInput = makeInput(ui, '逗号分隔，例如：昵称1, 昵称2');
  st.mustReplyInput = makeInput(ui, '逗号分隔，群聊提到这些词时必响应');
  st.ownerLabelInput = makeInput(ui, '默认：主人');
  st.summaryInput = makeTextarea(ui, '一句话核心性格摘要（用于门控与唤醒精简提示，可选）', 2);
  st.customDatesInput = makeTextarea(ui, '每行一条 MM-DD:标签，例如 03-15:纪念日（自动注入时间意义感知）', 3);

  b1.appendChild(makeFieldRow(ui, '角色显示名', st.displayNameInput));
  b1.appendChild(makeFieldRow(ui, '昵称 / 别名', st.nicknamesInput, '门控判定与唤醒提示从这里动态读取，不写死在开源代码里。'));
  b1.appendChild(makeFieldRow(ui, '群聊必回关键词', st.mustReplyInput));
  b1.appendChild(makeFieldRow(ui, '主人称呼', st.ownerLabelInput));
  b1.appendChild(makeFieldRow(ui, '一句话人设摘要', st.summaryInput));
  b1.appendChild(makeFieldRow(ui, '自定义纪念日', st.customDatesInput, '与内置公历 / 农历 / 浮动节日自动合并。'));

  const actionRow = ui.el('div', 'entity-actions');
  actionRow.style.display = 'flex';
  actionRow.style.flexWrap = 'wrap';
  actionRow.style.alignItems = 'center';
  actionRow.style.gap = '10px';
  const saveBtn = ui.el('button', 'tool-btn', '保存实体配置');
  saveBtn.type = 'button';
  st.statusEl = ui.el('span', 'entity-status', '');
  st.statusEl.style.fontSize = '12px';
  actionRow.appendChild(saveBtn);
  actionRow.appendChild(st.statusEl);
  b1.appendChild(actionRow);
  root.appendChild(b1);

  /* 02 资产盘点（只读） */
  const b2 = makeBlock(ui, '资产盘点（只读）');
  const grid = ui.el('div', 'entity-stats-grid');
  grid.style.display = 'grid';
  grid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(150px, 1fr))';
  grid.style.gap = '8px';
  st.statPersona = makeStatCard(ui, '人物卡', '—', 'L1-self/persona.md');
  st.statEpisodic = makeStatCard(ui, '情景记忆', '—', 'L2-episodic');
  st.statSelfMem = makeStatCard(ui, '自我记忆', '—', 'self-memory');
  st.statSlang = makeStatCard(ui, '群黑话库', '—', 'slang.json');
  st.statSkills = makeStatCard(ui, '已学软技能', '—', 'skills');
  grid.appendChild(st.statPersona.card);
  grid.appendChild(st.statEpisodic.card);
  grid.appendChild(st.statSelfMem.card);
  grid.appendChild(st.statSlang.card);
  grid.appendChild(st.statSkills.card);
  b2.appendChild(grid);
  root.appendChild(b2);

  /* 03 人设一致性体检（按需触发，零轮询） */
  const b3 = makeBlock(ui, '人设一致性体检（按需只读）');
  const healthBar = ui.el('div', 'entity-health-bar');
  healthBar.style.display = 'flex';
  healthBar.style.flexWrap = 'wrap';
  healthBar.style.alignItems = 'center';
  healthBar.style.gap = '10px';
  const healthBtn = ui.el('button', 'tool-btn', '运行只读体检');
  healthBtn.type = 'button';
  st.healthStatus = ui.el('span', 'entity-health-status', '仅点击时扫描自我记忆与黑话库中的越狱/出戏污染，不自动修改任何条目。');
  st.healthStatus.style.fontSize = '12px';
  st.healthStatus.style.color = 'var(--text-faint)';
  healthBar.appendChild(healthBtn);
  healthBar.appendChild(st.healthStatus);
  st.healthList = ui.el('div', 'entity-health-list');
  st.healthList.style.display = 'flex';
  st.healthList.style.flexDirection = 'column';
  st.healthList.style.gap = '6px';
  b3.appendChild(healthBar);
  b3.appendChild(st.healthList);
  root.appendChild(b3);

  /* 04 更新安全边界 */
  const b4 = makeBlock(ui, '更新与隐私安全边界');
  st.boundaryEl = ui.el('div', 'entity-boundary', '升级仅替换代码目录（server/、ui/、plugins/、qq-bridge/src/），user-data/saves/<slotId>/ 永不覆盖。');
  st.boundaryEl.style.fontSize = '12px';
  st.boundaryEl.style.color = 'var(--fg-2)';
  b4.appendChild(st.boundaryEl);
  root.appendChild(b4);

  /* 事件绑定 */
  refreshBtn.addEventListener('click', async () => {
    setStatusText(st.statusEl, '刷新中…', false);
    try {
      const snap = await fetchEntitySnapshot(ctx);
      applySnapshot(st, snap);
      setStatusText(st.statusEl, '已刷新', false);
    } catch (err) {
      setStatusText(st.statusEl, '刷新失败：' + String((err && err.message) || err), true);
    }
  });

  switchBtn.addEventListener('click', async () => {
    const slotId = st.slotSelect.value;
    if (!slotId) return;
    const res = await postWithWriteGate(ctx, {
      pluginId: 'entity',
      family: 'entity',
      action: 'entity',
      url: '/api/entity/switch',
      body: { slotId },
      buttonEl: switchBtn,
      lockKey: 'entity:switch',
      busyText: '切换中…',
    });
    if (!res.ok) {
      setStatusText(st.statusEl, res.error || '切换失败', true);
      return;
    }
    if (res.data && res.data.snapshot) applySnapshot(st, res.data.snapshot);
    setStatusText(st.statusEl, `已切换挂载槽位至 ${slotId}（重启桥接后门控与时间感知全部切换）`, false);
  });

  saveBtn.addEventListener('click', async () => {
    const body = {
      slotId: st.currentSlotId,
      config: {
        displayName: st.displayNameInput.value.trim(),
        nicknames: parseCsvList(st.nicknamesInput.value),
        mustReplyKeywords: parseCsvList(st.mustReplyInput.value),
        ownerLabel: st.ownerLabelInput.value.trim() || '主人',
        personaSummary: st.summaryInput.value.trim(),
        customDates: parseCustomDates(st.customDatesInput.value),
      },
    };
    const res = await postWithWriteGate(ctx, {
      pluginId: 'entity',
      family: 'entity',
      action: 'entity',
      url: '/api/entity/config',
      body,
      buttonEl: saveBtn,
      lockKey: 'entity:save',
      busyText: '保存中…',
    });
    if (!res.ok) {
      setStatusText(st.statusEl, res.error || '保存失败', true);
      return;
    }
    if (res.data && res.data.snapshot) applySnapshot(st, res.data.snapshot);
    setStatusText(st.statusEl, `已保存到 user-data/saves/${st.currentSlotId}/entity.json`, false);
  });

  healthBtn.addEventListener('click', async () => {
    healthBtn.disabled = true;
    healthBtn.textContent = '体检中…';
    try {
      const r = await ctx.api.get('/api/entity/health-check');
      renderHealthResult(st, r);
    } catch (err) {
      setStatusText(st.healthStatus, '体检失败：' + String((err && err.message) || err), true);
    } finally {
      healthBtn.disabled = false;
      healthBtn.textContent = '运行只读体检';
    }
  });

  root._entityState = st;
  if (data && data.ok) {
    applySnapshot(st, data);
  } else {
    void fetchEntitySnapshot(ctx).then((snap) => applySnapshot(st, snap)).catch((err) => {
      setStatusText(st.statusEl, '读取失败：' + String((err && err.message) || err), true);
    });
  }
}

export default {
  stage: 'now',
  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks entity-page');
    let initial = null;
    try {
      initial = await fetchEntitySnapshot(ctx);
    } catch {
      initial = null;
    }
    buildEntityView(root, initial, ui, ctx);
    return root;
  },
  update(root, data) {
    if (root && root._entityState && data && data.ok) {
      applySnapshot(root._entityState, data);
    }
  },
};
