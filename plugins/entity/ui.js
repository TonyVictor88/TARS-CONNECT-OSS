// SPDX-License-Identifier: MIT
'use strict';

import { postWithWriteGate } from '../_shared/write-client.js';

/**
 * entity · 可挂载实体包（人物卡 / 身份配置 / 演进权限 / 漂移闸与体检）
 * 原则：零轮询、零硬编码人设、零裸 #hex/rgba、零 innerHTML、零空 catch。
 * 更新器仅替换代码目录；user-data/saves/<slotId>/ 永不覆盖。
 */

const DRIFT_LEVEL_LABEL = {
  stable: '稳定',
  mild: '轻度波动',
  high: '高漂移',
};

const ACTOR_LABEL = {
  owner: '主人',
  entity: '本体',
  system: '系统',
};

const VERDICT_LABEL = {
  allow: '已放行',
  pending_review: '待审批',
  blocked: '已拦截',
  owner_saved: '已存基线',
  approved: '已批准',
  rejected: '已驳回',
  rollback_baseline: '回滚基线',
  rollback_previous: '撤销上次',
};

function parseCsvList(raw) {
  return String(raw || '')
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseLinesList(raw, maxItems = 8) {
  return String(raw || '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, maxItems);
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function formatCustomDates(list) {
  if (!Array.isArray(list) || list.length === 0) return '';
  return list
    .filter((item) => item && item.mmdd && item.label)
    .map((item) => {
      const prefix = Number.isInteger(Number(item.year)) ? `${item.year}-${item.mmdd}` : item.mmdd;
      return `${prefix}:${item.label}`;
    })
    .join('\n');
}

function parseCustomDates(raw) {
  const out = [];
  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const full = t.match(/^(\d{4})-(\d{2}-\d{2})\s*[:：=]\s*(.+)$/);
    if (full) {
      out.push({
        year: Number(full[1]),
        mmdd: full[2],
        label: full[3].trim().slice(0, 24),
        pinnedByOwner: true,
      });
      continue;
    }
    const short = t.match(/^(\d{2}-\d{2})\s*[:：=]\s*(.+)$/);
    if (short) {
      out.push({
        mmdd: short[1],
        label: short[2].trim().slice(0, 24),
        pinnedByOwner: true,
      });
    }
  }
  return out;
}

function formatDateTime(ts) {
  if (!ts || !Number.isFinite(Number(ts))) return '—';
  const d = new Date(Number(ts));
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function styleEntityBtn(btn, isAccent) {
  btn.style.border = isAccent
    ? '1px solid color-mix(in srgb, var(--led) 48%, transparent)'
    : '1px solid var(--line-strong)';
  btn.style.background = isAccent
    ? 'color-mix(in srgb, var(--led) 10%, transparent)'
    : 'color-mix(in srgb, var(--led) 4%, transparent)';
  btn.style.color = isAccent ? 'var(--led-hi)' : 'var(--fg)';
  btn.style.borderRadius = '3px';
  btn.style.cursor = 'pointer';
  return btn;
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
  row.style.gridTemplateColumns = '136px 1fr';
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

function uiTextRow(ui, text, level) {
  const row = ui.el('div', 'entity-health-row', text);
  row.style.fontSize = '12px';
  row.style.fontFamily = 'var(--font-mono)';
  row.style.padding = '6px 10px';
  const color = level === 'warn' ? 'var(--warn)' : (level === 'err' ? 'var(--err)' : 'var(--fg-2)');
  const borderColor = level === 'warn' ? 'var(--warn)' : (level === 'err' ? 'var(--err)' : 'var(--led)');
  row.style.borderLeft = `2px solid ${borderColor}`;
  row.style.background = 'var(--bg)';
  row.style.color = color;
  return row;
}

function paintSelfEditToggle(st) {
  const on = st.selfEditEnabled !== false;
  st.selfEditBtn.textContent = on ? '本体自主补充：开（含漂移闸）' : '本体自主补充：关';
  styleEntityBtn(st.selfEditBtn, on);
  st.policyMetaEl.textContent = `漂移阈值 ${st.maxDriftScore} · 连续自改上限 ${st.maxAutoEdits} 次（锁死字段：显示名、主人称呼、必回词、主人置顶纪念日）`;
}

function renderDriftSection(st, drift) {
  const d = drift || {};
  const score = Number(d.currentScore || 0);
  const level = d.level || 'stable';
  const levelText = DRIFT_LEVEL_LABEL[level] || level;
  const edits = Number(d.editsSinceBaseline || 0);
  const pending = Array.isArray(d.pending) ? d.pending : [];
  const audit = Array.isArray(d.recentAudit) ? d.recentAudit : [];
  const baselineText = d.baselineAt ? `基线 ${formatDateTime(d.baselineAt)}` : '基线未建立';

  st.driftSummaryEl.textContent = `漂移分 ${score}/100（${levelText}）· 距主人确认自改 ${edits} 次 · 待审批提案 ${pending.length} 条 · ${baselineText}`;
  st.driftSummaryEl.style.color = level === 'high' ? 'var(--err)' : (level === 'mild' ? 'var(--warn)' : 'var(--led-hi)');

  /* 待主人审批列表 */
  st.pendingList.replaceChildren();
  if (pending.length === 0) {
    st.pendingHeader.hidden = true;
  } else {
    st.pendingHeader.hidden = false;
    for (const prop of pending) {
      const card = st.ui.el('div', 'entity-pending-card');
      card.style.display = 'flex';
      card.style.flexDirection = 'column';
      card.style.gap = '6px';
      card.style.padding = '8px 10px';
      card.style.background = 'var(--bg)';
      card.style.borderLeft = '2px solid var(--warn)';

      const meta = [
        prop.id,
        formatDateTime(prop.createdAt),
        `漂移 ${Number(prop.score || 0)}/100`,
        (prop.changedFields || []).join('/'),
        (prop.reasons || []).join('/'),
      ].filter(Boolean).join(' · ');
      const metaEl = st.ui.el('div', 'entity-pending-meta', meta);
      metaEl.style.fontSize = '11.5px';
      metaEl.style.fontFamily = 'var(--font-mono)';
      metaEl.style.color = 'var(--warn)';
      card.appendChild(metaEl);

      if (prop.note) {
        const noteEl = st.ui.el('div', 'entity-pending-note', `说明：${prop.note}`);
        noteEl.style.fontSize = '12px';
        noteEl.style.color = 'var(--fg-2)';
        card.appendChild(noteEl);
      }

      const btns = st.ui.el('div', 'entity-pending-actions');
      btns.style.display = 'flex';
      btns.style.gap = '8px';
      const approveBtn = styleEntityBtn(st.ui.el('button', 'tool-btn', '批准并更新基线'), true);
      approveBtn.type = 'button';
      const rejectBtn = styleEntityBtn(st.ui.el('button', 'tool-btn', '驳回'), false);
      rejectBtn.type = 'button';

      const handleDecision = async (decision, btnEl) => {
        const res = await postWithWriteGate(st.ctx, {
          pluginId: 'entity',
          family: 'entity',
          action: 'entity',
          url: '/api/entity/pending',
          body: { slotId: st.currentSlotId, proposalId: prop.id, decision },
          buttonEl: btnEl,
          lockKey: `entity:pending:${prop.id}`,
          busyText: '处理中…',
        });
        if (!res.ok) {
          setStatusText(st.driftStatusEl, res.error || '审批失败', true);
          return;
        }
        if (res.data && res.data.snapshot) applySnapshot(st, res.data.snapshot);
        setStatusText(st.driftStatusEl, decision === 'approve' ? `已批准提案 ${prop.id} 并更新主人基线` : `已驳回提案 ${prop.id}`, false);
      };

      approveBtn.addEventListener('click', () => { void handleDecision('approve', approveBtn); });
      rejectBtn.addEventListener('click', () => { void handleDecision('reject', rejectBtn); });
      btns.appendChild(approveBtn);
      btns.appendChild(rejectBtn);
      card.appendChild(btns);
      st.pendingList.appendChild(card);
    }
  }

  /* 近期实体变更审计（最多 5 条） */
  st.auditList.replaceChildren();
  const recent = audit.slice(0, 5);
  if (recent.length === 0) {
    st.auditList.appendChild(uiTextRow(st.ui, '暂无实体变更审计记录。', 'ok'));
  } else {
    for (const entry of recent) {
      const line = [
        formatDateTime(entry.at),
        ACTOR_LABEL[entry.actor] || entry.actor || '系统',
        VERDICT_LABEL[entry.verdict] || entry.verdict || '',
        `漂移 ${Number(entry.score || 0)}`,
        Array.isArray(entry.changedFields) && entry.changedFields.length ? entry.changedFields.join(',') : '',
        entry.note || '',
      ].filter(Boolean).join(' · ');
      const lvl = entry.verdict === 'blocked' ? 'err' : (entry.verdict === 'pending_review' ? 'warn' : 'ok');
      st.auditList.appendChild(uiTextRow(st.ui, line, lvl));
    }
  }
}

function applySnapshot(st, snap) {
  if (!st || !snap || !snap.ok || !snap.active) return;
  const active = snap.active;
  const cfg = active.config || {};
  const pol = cfg.selfEditPolicy || {};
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
  syncSlotSwitchState(st);

  st.displayNameInput.value = cfg.displayName || '';
  st.nicknamesInput.value = Array.isArray(cfg.nicknames) ? cfg.nicknames.join(', ') : '';
  st.mustReplyInput.value = Array.isArray(cfg.mustReplyKeywords) ? cfg.mustReplyKeywords.join(', ') : '';
  st.ownerLabelInput.value = cfg.ownerLabel || '主人';
  st.summaryInput.value = cfg.personaSummary || '';
  st.evolvingNotesInput.value = Array.isArray(cfg.evolvingNotes) ? cfg.evolvingNotes.join('\n') : '';
  st.customDatesInput.value = formatCustomDates(cfg.customDates);

  st.selfEditEnabled = pol.enabled !== false;
  st.maxDriftScore = Number.isFinite(Number(pol.maxDriftScore)) ? Number(pol.maxDriftScore) : 55;
  st.maxAutoEdits = Number.isFinite(Number(pol.maxAutoEdits)) ? Number(pol.maxAutoEdits) : 5;
  paintSelfEditToggle(st);

  st.slotPathEl.textContent = `槽位目录：${stats.relativePath || ('user-data/saves/' + st.currentSlotId)} · ${active.hasEntityFile ? 'entity.json 已创建' : '尚未保存 entity.json（当前使用通用默认值）'}`;
  st.boundaryEl.textContent = snap.updateBoundary || '升级仅替换代码目录，槽位目录永不覆盖。';

  st.statPersona.v.textContent = stats.hasPersona ? `${stats.personaChars} 字` : '未建卡';
  if (st.statPersona.s) st.statPersona.s.textContent = stats.hasPersona ? `更新 ${formatDateTime(stats.personaUpdatedAt)}` : 'L1-self/persona.md';
  st.statEpisodic.v.textContent = String(stats.episodicCount ?? 0);
  st.statSelfMem.v.textContent = String(stats.selfMemoryCount ?? 0);
  st.statSlang.v.textContent = String(stats.slangCount ?? 0);
  st.statSkills.v.textContent = String(stats.skillsCount ?? 0);

  st.layersGrid.replaceChildren();
  const layers = snap.cognitiveLayers && Array.isArray(snap.cognitiveLayers.layers) ? snap.cognitiveLayers.layers : [];
  for (const ly of layers) {
    const card = st.ui.el('div', 'entity-layer-card');
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.gap = '4px';
    card.style.padding = '10px 12px';
    card.style.background = 'var(--bg)';
    card.style.border = '1px solid var(--line-soft)';
    card.style.borderLeft = ly.state === 'warn' ? '2px solid var(--warn)' : '2px solid var(--led)';
    const head = st.ui.el('div', 'entity-layer-label', ly.label || ly.id);
    head.style.fontSize = '12.5px';
    head.style.fontWeight = '600';
    head.style.color = ly.state === 'warn' ? 'var(--warn)' : 'var(--led-hi)';
    const own = st.ui.el('div', 'entity-layer-owner', ly.owner || '');
    own.style.fontSize = '11.5px';
    own.style.color = 'var(--fg-2)';
    const det = st.ui.el('div', 'entity-layer-detail', ly.detail || '');
    det.style.fontSize = '11px';
    det.style.fontFamily = 'var(--font-mono)';
    det.style.color = 'var(--text-faint)';
    card.appendChild(head);
    card.appendChild(own);
    card.appendChild(det);
    st.layersGrid.appendChild(card);
  }

  renderDriftSection(st, snap.drift);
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
  const kbTotal = Number(res.knowledge && res.knowledge.total || 0);
  const kbErr = Number(res.knowledge && res.knowledge.errorCount || 0);
  const kbWarn = Number(res.knowledge && res.knowledge.warnCount || 0);
  setStatusText(
    st.healthStatus,
    `只读体检完成（${formatDateTime(res.checkedAt)}）：自我记忆 ${selfCount} 条 · 黑话 ${slangCount} 条（慎用提示 ${slangNotes}）· 知识库 ${kbTotal} 条（错误 ${kbErr}/提醒 ${kbWarn}）· 高危异常 ${totalFlags} 项`,
    totalFlags > 0
  );
  if (totalFlags === 0 && kbWarn === 0) {
    st.healthList.appendChild(uiTextRow(st.ui, '未检测到人设篡改、越狱注入、AI 自认污染或知识库错误条目。', 'ok'));
    return;
  }
  const pushItems = (kind, items) => {
    for (const item of items || []) {
      const body = [
        item.term || item.id || 'entry',
        Array.isArray(item.reasons) ? item.reasons.join('/') : '',
        item.text || '',
      ].filter(Boolean).join(' · ');
      st.healthList.appendChild(uiTextRow(st.ui, `[${kind}] ${body}`, 'warn'));
    }
  };
  pushItems('自我记忆', res.selfMemory && res.selfMemory.suspicious);
  pushItems('黑话库', res.slang && res.slang.suspicious);
  for (const f of (res.knowledge && Array.isArray(res.knowledge.findings) ? res.knowledge.findings : [])) {
    st.healthList.appendChild(
      uiTextRow(st.ui, `[知识库] ${f.term || f.rule} · ${f.rule} · ${f.detail || ''}`, f.severity === 'error' ? 'err' : 'warn')
    );
  }
}

async function fetchEntitySnapshot(ctx) {
  return ctx.api.get('/api/entity');
}

function syncSlotSwitchState(st) {
  if (!st || !st.slotSelect || !st.switchBtn || !st.slotPendingHint) return;
  const selected = st.slotSelect.value;
  const changed = Boolean(selected && selected !== st.currentSlotId);
  styleEntityBtn(st.switchBtn, changed);
  st.slotPendingHint.hidden = !changed;
  st.slotPendingHint.textContent = changed ? `已选新槽位「${selected}」，点击「切换挂载槽位」后生效` : '';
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
    selfEditEnabled: true,
    maxDriftScore: 55,
    maxAutoEdits: 5,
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
  const switchBtn = styleEntityBtn(ui.el('button', 'tool-btn', '切换挂载槽位'), false);
  switchBtn.type = 'button';
  st.switchBtn = switchBtn;
  const refreshBtn = styleEntityBtn(ui.el('button', 'tool-btn', '刷新'), false);
  refreshBtn.type = 'button';
  slotRow.appendChild(st.slotSelect);
  slotRow.appendChild(switchBtn);
  slotRow.appendChild(refreshBtn);
  b1.appendChild(slotRow);

  st.slotPendingHint = ui.el('div', 'entity-slot-pending', '');
  st.slotPendingHint.style.fontSize = '11.5px';
  st.slotPendingHint.style.color = 'var(--warn)';
  st.slotPendingHint.hidden = true;
  b1.appendChild(st.slotPendingHint);

  st.slotSelect.addEventListener('change', () => syncSlotSwitchState(st));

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
  st.evolvingNotesInput = makeTextarea(ui, '每行一条，记录角色近期自我认知与偏好变化（本体可补充，最多 8 条）', 3);
  st.customDatesInput = makeTextarea(ui, '每行一条 YYYY-MM-DD:标签 或 MM-DD:标签，例如 2026-01-01:纪念日', 3);

  b1.appendChild(makeFieldRow(ui, '角色显示名', st.displayNameInput));
  b1.appendChild(makeFieldRow(ui, '昵称 / 别名', st.nicknamesInput, '门控判定与唤醒提示从这里动态读取，不写死在开源代码里。'));
  b1.appendChild(makeFieldRow(ui, '群聊必回关键词', st.mustReplyInput));
  b1.appendChild(makeFieldRow(ui, '主人称呼', st.ownerLabelInput));
  b1.appendChild(makeFieldRow(ui, '一句话人设摘要', st.summaryInput));
  b1.appendChild(makeFieldRow(ui, '演进笔记（可变）', st.evolvingNotesInput, '受漂移闸保护：越狱/出戏内容自动拦截，大幅变动进待审批。'));
  b1.appendChild(makeFieldRow(ui, '自定义纪念日', st.customDatesInput, '支持带起始年份自动算周年；主人保存的日期自动置顶保护，本体不可删除。'));

  const policyRowWrap = ui.el('div', 'entity-policy-wrap');
  policyRowWrap.style.display = 'flex';
  policyRowWrap.style.flexWrap = 'wrap';
  policyRowWrap.style.alignItems = 'center';
  policyRowWrap.style.gap = '10px';
  st.selfEditBtn = styleEntityBtn(ui.el('button', 'tool-btn', '本体自主补充：开（含漂移闸）'), true);
  st.selfEditBtn.type = 'button';
  st.policyMetaEl = ui.el('span', 'entity-policy-meta', '');
  st.policyMetaEl.style.fontSize = '11.5px';
  st.policyMetaEl.style.color = 'var(--text-faint)';
  policyRowWrap.appendChild(st.selfEditBtn);
  policyRowWrap.appendChild(st.policyMetaEl);
  b1.appendChild(makeFieldRow(ui, '本体自主补充权限', policyRowWrap));
  paintSelfEditToggle(st);

  const actionRow = ui.el('div', 'entity-actions');
  actionRow.style.display = 'flex';
  actionRow.style.flexWrap = 'wrap';
  actionRow.style.alignItems = 'center';
  actionRow.style.gap = '10px';
  const saveBtn = styleEntityBtn(ui.el('button', 'tool-btn', '保存实体配置并更新基线'), true);
  saveBtn.type = 'button';
  const snapBtn = styleEntityBtn(ui.el('button', 'tool-btn', '立刻打个快照'), false);
  snapBtn.type = 'button';
  const archiveJumpBtn = styleEntityBtn(ui.el('button', 'tool-btn', '打开存档'), false);
  archiveJumpBtn.type = 'button';
  st.statusEl = ui.el('span', 'entity-status', '');
  st.statusEl.style.fontSize = '12px';
  actionRow.appendChild(saveBtn);
  actionRow.appendChild(snapBtn);
  actionRow.appendChild(archiveJumpBtn);
  actionRow.appendChild(st.statusEl);
  b1.appendChild(actionRow);
  root.appendChild(b1);

  /* 01.5 四层解耦架构（大脑 / 小脑 / 人设 / 人格） */
  const bLayers = makeBlock(ui, '四层解耦架构（大脑与人设分离）');
  st.layersGrid = ui.el('div', 'entity-layers-grid');
  st.layersGrid.style.display = 'grid';
  st.layersGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(210px, 1fr))';
  st.layersGrid.style.gap = '8px';
  bLayers.appendChild(st.layersGrid);
  root.appendChild(bLayers);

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

  /* 03 人设一致性与漂移监测 */
  const b3 = makeBlock(ui, '人设一致性与漂移监测');
  const driftBar = ui.el('div', 'entity-drift-bar');
  driftBar.style.display = 'flex';
  driftBar.style.flexWrap = 'wrap';
  driftBar.style.alignItems = 'center';
  driftBar.style.justifyContent = 'space-between';
  driftBar.style.gap = '10px';
  st.driftSummaryEl = ui.el('div', 'entity-drift-summary', '漂移分 0/100（稳定）');
  st.driftSummaryEl.style.fontSize = '12.5px';
  st.driftSummaryEl.style.fontFamily = 'var(--font-mono)';
  st.driftSummaryEl.style.color = 'var(--led-hi)';

  const rollbackWrap = ui.el('div', 'entity-rollback-btns');
  rollbackWrap.style.display = 'flex';
  rollbackWrap.style.flexWrap = 'wrap';
  rollbackWrap.style.gap = '8px';
  const rbBaseBtn = styleEntityBtn(ui.el('button', 'tool-btn', '恢复到主人基线'), false);
  rbBaseBtn.type = 'button';
  const rbPrevBtn = styleEntityBtn(ui.el('button', 'tool-btn', '撤销上次修改'), false);
  rbPrevBtn.type = 'button';
  rollbackWrap.appendChild(rbBaseBtn);
  rollbackWrap.appendChild(rbPrevBtn);
  driftBar.appendChild(st.driftSummaryEl);
  driftBar.appendChild(rollbackWrap);
  b3.appendChild(driftBar);

  st.driftStatusEl = ui.el('div', 'entity-drift-status', '');
  st.driftStatusEl.style.fontSize = '12px';
  b3.appendChild(st.driftStatusEl);

  st.pendingHeader = ui.el('div', 'entity-subhead', '待主人审批的高漂移修改');
  st.pendingHeader.style.fontSize = '12px';
  st.pendingHeader.style.color = 'var(--warn)';
  st.pendingHeader.hidden = true;
  st.pendingList = ui.el('div', 'entity-pending-list');
  st.pendingList.style.display = 'flex';
  st.pendingList.style.flexDirection = 'column';
  st.pendingList.style.gap = '6px';
  b3.appendChild(st.pendingHeader);
  b3.appendChild(st.pendingList);

  const auditHeader = ui.el('div', 'entity-subhead', '近期实体变更审计（最新 5 条）');
  auditHeader.style.fontSize = '12px';
  auditHeader.style.color = 'var(--fg-3)';
  st.auditList = ui.el('div', 'entity-audit-list');
  st.auditList.style.display = 'flex';
  st.auditList.style.flexDirection = 'column';
  st.auditList.style.gap = '4px';
  b3.appendChild(auditHeader);
  b3.appendChild(st.auditList);

  const healthBar = ui.el('div', 'entity-health-bar');
  healthBar.style.display = 'flex';
  healthBar.style.flexWrap = 'wrap';
  healthBar.style.alignItems = 'center';
  healthBar.style.gap = '10px';
  healthBar.style.marginTop = '4px';
  const healthBtn = styleEntityBtn(ui.el('button', 'tool-btn', '运行只读体检'), false);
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
  st.selfEditBtn.addEventListener('click', () => {
    st.selfEditEnabled = !st.selfEditEnabled;
    paintSelfEditToggle(st);
    setStatusText(st.statusEl, '权限已变更，请点击「保存实体配置并更新基线」生效。', false);
  });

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
        evolvingNotes: parseLinesList(st.evolvingNotesInput.value, 8),
        customDates: parseCustomDates(st.customDatesInput.value),
        selfEditPolicy: {
          enabled: st.selfEditEnabled !== false,
          maxDriftScore: st.maxDriftScore,
          maxAutoEdits: st.maxAutoEdits,
        },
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
    setStatusText(st.statusEl, `已保存到 user-data/saves/${st.currentSlotId}/entity.json 并更新基线（桥接 :3100 将在 15s 内自动感知）`, false);
  });

  snapBtn.addEventListener('click', async () => {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'entity',
      family: 'entity',
      action: 'entity',
      url: '/api/entity/snapshot',
      body: { slotId: st.currentSlotId, label: 'entity-manual' },
      buttonEl: snapBtn,
      lockKey: 'entity:snapshot',
      busyText: '快照中…',
    });
    if (!res.ok) {
      setStatusText(st.statusEl, res.error || '快照失败', true);
      return;
    }
    const snapId = res.data && res.data.snapshot && res.data.snapshot.snapshotId ? res.data.snapshot.snapshotId : '';
    setStatusText(st.statusEl, `已创建连带人设+记忆的原子快照：${snapId}`, false);
  });

  archiveJumpBtn.addEventListener('click', () => {
    try { location.hash = '#archive'; } catch { /* noop */ }
  });

  const handleRollback = async (target, btnEl) => {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'entity',
      family: 'entity',
      action: 'entity',
      url: '/api/entity/rollback',
      body: { slotId: st.currentSlotId, target },
      buttonEl: btnEl,
      lockKey: `entity:rollback:${target}`,
      busyText: '回滚中…',
    });
    if (!res.ok) {
      setStatusText(st.driftStatusEl, res.error || '回滚失败', true);
      return;
    }
    if (res.data && res.data.snapshot) applySnapshot(st, res.data.snapshot);
    setStatusText(st.driftStatusEl, target === 'baseline' ? '已恢复到主人基线' : '已撤销上次修改', false);
  };

  rbBaseBtn.addEventListener('click', () => { void handleRollback('baseline', rbBaseBtn); });
  rbPrevBtn.addEventListener('click', () => { void handleRollback('previous', rbPrevBtn); });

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
