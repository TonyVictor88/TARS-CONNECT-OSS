'use strict';

// SPDX-License-Identifier: MIT
// Dark OLED .tars-save management UI (zero innerHTML, zero bare hex, zero empty catch).

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return res.json();
}

function buildSaves(ctx, host) {
  const wrap = el('div', 'saves-panel');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '12px';

  const slotCard = el('div', 'card');
  slotCard.appendChild(el('div', 'card-title', '.tars-save 存档槽'));
  const slotRow = el('div', '');
  slotRow.style.display = 'flex';
  slotRow.style.flexWrap = 'wrap';
  slotRow.style.gap = '8px';
  slotRow.style.alignItems = 'center';
  const slotSelect = el('select', 'tars-input');
  const slotIdInput = el('input', 'tars-input');
  slotIdInput.placeholder = '新槽位 ID (小写)';
  const agentInput = el('input', 'tars-input');
  agentInput.placeholder = '伙伴名称';
  const createBtn = el('button', 'btn-mini', '新建槽位');
  const switchBtn = el('button', 'btn-mini', '设为当前');
  const note = el('span', 'muted', '');
  slotRow.appendChild(slotSelect);
  slotRow.appendChild(switchBtn);
  slotRow.appendChild(slotIdInput);
  slotRow.appendChild(agentInput);
  slotRow.appendChild(createBtn);
  slotRow.appendChild(note);
  slotCard.appendChild(slotRow);

  const memCard = el('div', 'card');
  memCard.appendChild(el('div', 'card-title', '记忆写入与检索（BM25 / 可选 ONNX 混合重排）'));
  const memRow = el('div', '');
  memRow.style.display = 'flex';
  memRow.style.flexWrap = 'wrap';
  memRow.style.gap = '8px';
  const memInput = el('input', 'tars-input');
  memInput.placeholder = '输入记忆内容或搜索词…';
  memInput.style.minWidth = '240px';
  const saveMemBtn = el('button', 'btn-mini', '记住');
  const searchBtn = el('button', 'btn-mini', '检索');
  const snapBtn = el('button', 'btn-mini', '新建快照 (S)');
  memRow.appendChild(memInput);
  memRow.appendChild(saveMemBtn);
  memRow.appendChild(searchBtn);
  memRow.appendChild(snapBtn);
  const memList = el('div', '');
  memList.style.marginTop = '8px';
  memList.style.display = 'flex';
  memList.style.flexDirection = 'column';
  memList.style.gap = '4px';
  memCard.appendChild(memRow);
  memCard.appendChild(memList);

  const snapCard = el('div', 'card');
  snapCard.appendChild(el('div', 'card-title', 'S/L 快照与读档回滚'));
  const snapList = el('div', '');
  snapList.style.display = 'flex';
  snapList.style.flexDirection = 'column';
  snapList.style.gap = '6px';
  snapCard.appendChild(snapList);

  wrap.appendChild(slotCard);
  wrap.appendChild(memCard);
  wrap.appendChild(snapCard);
  host.replaceChildren(wrap);

  let activeSlot = 'default';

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
        const label = s.slotId + ' · ' + s.agentName + (s.slotId === activeSlot ? ' [当前]' : '');
        const opt = Object.assign(el('option', '', label), { value: s.slotId });
        if (s.slotId === activeSlot) opt.selected = true;
        slotSelect.appendChild(opt);
      }
      if (!slots.length) {
        note.textContent = '暂无存档槽，请先新建';
      } else {
        note.textContent = '当前槽位：' + activeSlot;
      }
      await loadSnapshots();
    } catch (err) {
      note.textContent = '加载失败：' + (err && err.message ? err.message : String(err));
    }
  };

  const loadSnapshots = async () => {
    try {
      const targetSlot = slotSelect.value || activeSlot;
      if (!targetSlot) return;
      const data = await ctx.api.get('/api/saves/snapshots?slotId=' + encodeURIComponent(targetSlot));
      snapList.replaceChildren();
      const items = data && Array.isArray(data.snapshots) ? data.snapshots : [];
      if (!items.length) {
        snapList.appendChild(el('div', 'muted', '暂无快照'));
        return;
      }
      for (const s of items.slice(0, 15)) {
        const row = el('div', '');
        row.style.display = 'flex';
        row.style.gap = '8px';
        row.style.alignItems = 'center';
        const info = el('span', 'muted', s.snapshotId + ' · ' + (s.label || 'manual'));
        const restoreBtn = el('button', 'btn-mini', '读档回滚 (L)');
        restoreBtn.addEventListener('click', async () => {
          try {
            const res = await postJson('/api/saves/restore', { slotId: targetSlot, snapshotId: s.snapshotId });
            note.textContent = res && res.ok ? '已回滚至 ' + s.snapshotId : ((res && res.error) || '回滚失败');
            await loadSnapshots();
          } catch (err) {
            note.textContent = '回滚异常：' + (err && err.message ? err.message : String(err));
          }
        });
        row.appendChild(info);
        row.appendChild(restoreBtn);
        snapList.appendChild(row);
      }
    } catch (err) {
      note.textContent = '快照读取失败：' + (err && err.message ? err.message : String(err));
    }
  };

  createBtn.addEventListener('click', async () => {
    const slotId = (slotIdInput.value || '').trim();
    const agentName = (agentInput.value || '').trim() || 'AI 伙伴';
    try {
      const res = await postJson('/api/saves/slots', { slotId, agentName });
      note.textContent = res && res.ok ? '已新建 ' + slotId : ((res && res.error) || '创建失败');
      slotIdInput.value = '';
      await loadSlots();
    } catch (err) {
      note.textContent = '创建失败：' + (err && err.message ? err.message : String(err));
    }
  });

  switchBtn.addEventListener('click', async () => {
    const slotId = slotSelect.value;
    if (!slotId) return;
    try {
      const res = await postJson('/api/saves/active', { slotId });
      note.textContent = res && res.ok ? '已切换到 ' + slotId : ((res && res.error) || '切换失败');
      await loadSlots();
    } catch (err) {
      note.textContent = '切换失败：' + (err && err.message ? err.message : String(err));
    }
  });

  saveMemBtn.addEventListener('click', async () => {
    const content = (memInput.value || '').trim();
    if (!content) return;
    try {
      const res = await postJson('/api/saves/remember', { slotId: slotSelect.value || activeSlot, scope: 'public', content });
      note.textContent = res && res.ok ? '已写入记忆' : ((res && res.error) || '写入失败');
      memInput.value = '';
    } catch (err) {
      note.textContent = '写入失败：' + (err && err.message ? err.message : String(err));
    }
  });

  searchBtn.addEventListener('click', async () => {
    const query = (memInput.value || '').trim();
    try {
      const res = await postJson('/api/saves/search', { slotId: slotSelect.value || activeSlot, query, topK: 8 });
      memList.replaceChildren();
      const hits = res && Array.isArray(res.hits) ? res.hits : [];
      if (!hits.length) {
        memList.appendChild(el('div', 'muted', '无命中'));
        return;
      }
      for (const h of hits) {
        memList.appendChild(el('div', 'muted', '[' + (res.mode || 'bm25') + ' ' + Number(h.score || 0).toFixed(2) + '] ' + (h.entry && h.entry.content)));
      }
    } catch (err) {
      note.textContent = '检索失败：' + (err && err.message ? err.message : String(err));
    }
  });

  snapBtn.addEventListener('click', async () => {
    try {
      const res = await postJson('/api/saves/snapshots', { slotId: slotSelect.value || activeSlot, label: 'manual' });
      note.textContent = res && res.ok ? '已保存快照' : ((res && res.error) || '快照失败');
      await loadSnapshots();
    } catch (err) {
      note.textContent = '快照失败：' + (err && err.message ? err.message : String(err));
    }
  });

  slotSelect.addEventListener('change', () => { void loadSnapshots(); });
  void loadSlots();
  return { refresh: loadSlots };
}

const INSTANCES = new WeakMap();

export default {
  render(ctx, host) {
    INSTANCES.set(host, buildSaves(ctx, host));
  },
  update(ctx, host) {
    const inst = INSTANCES.get(host);
    if (inst) void inst.refresh();
    else INSTANCES.set(host, buildSaves(ctx, host));
  },
};
