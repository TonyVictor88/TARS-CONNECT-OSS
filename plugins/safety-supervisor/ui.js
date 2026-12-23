'use strict';

// SPDX-License-Identifier: MIT
// safety-supervisor UI panel (dark OLED industrial style, W214/W38 compliant).
// Zero innerHTML, zero bare hex colors, zero empty catch blocks.

import { postWithWriteGate } from '../_shared/write-client.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function buildPanel(ctx, host) {
  const wrap = el('div', 'safety-panel');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '12px';

  const summaryCard = el('div', 'card');
  summaryCard.appendChild(el('div', 'card-title', '安全监工状态'));
  const summaryBody = el('div', 'muted', '加载中…');
  summaryCard.appendChild(summaryBody);

  const toolbar = el('div', '');
  toolbar.style.display = 'flex';
  toolbar.style.gap = '8px';
  toolbar.style.marginTop = '8px';
  const refreshBtn = el('button', 'btn-mini', '刷新');
  const toggleBtn = el('button', 'btn-mini', '切换开关');
  const statusNote = el('span', 'muted', '');
  toolbar.appendChild(refreshBtn);
  toolbar.appendChild(toggleBtn);
  toolbar.appendChild(statusNote);
  summaryCard.appendChild(toolbar);

  const propCard = el('div', 'card');
  propCard.appendChild(el('div', 'card-title', '记忆检疫与清理提案'));
  const propList = el('div', '');
  propList.style.display = 'flex';
  propList.style.flexDirection = 'column';
  propList.style.gap = '8px';
  propCard.appendChild(propList);

  const evtCard = el('div', 'card');
  evtCard.appendChild(el('div', 'card-title', '近期审计事件'));
  const evtList = el('div', '');
  evtList.style.display = 'flex';
  evtList.style.flexDirection = 'column';
  evtList.style.gap = '4px';
  evtCard.appendChild(evtList);

  wrap.appendChild(summaryCard);
  wrap.appendChild(propCard);
  wrap.appendChild(evtCard);
  host.replaceChildren(wrap);

  let currentEnabled = true;

  const decide = async (id, decision, btnEl) => {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'safety-supervisor',
      family: 'safety',
      action: 'proposal',
      url: '/api/safety/proposal/decide',
      body: { id, decision },
      buttonEl: btnEl,
      lockKey: 'safety-decide-' + id,
      busyText: '处理中…',
    });
    statusNote.textContent = res.ok ? '已处理提案' : (res.error || '处理失败');
    await refresh();
  };

  const renderProposals = (items) => {
    propList.replaceChildren();
    if (!items.length) {
      propList.appendChild(el('div', 'muted', '暂无待处理或历史提案'));
      return;
    }
    for (const item of items.slice(0, 20)) {
      const row = el('div', '');
      row.style.border = '1px solid var(--line)';
      row.style.padding = '8px';
      row.appendChild(el('div', '', '[' + item.status + '] ' + item.store + ' · ' + item.action));
      row.appendChild(el('div', 'muted', item.reason || ''));
      if (item.status === 'pending') {
        const btns = el('div', '');
        btns.style.display = 'flex';
        btns.style.gap = '8px';
        btns.style.marginTop = '6px';
        const approve = el('button', 'btn-mini', '批准');
        const reject = el('button', 'btn-mini', '驳回');
        approve.addEventListener('click', () => { void decide(item.id, 'approve', approve); });
        reject.addEventListener('click', () => { void decide(item.id, 'reject', reject); });
        btns.appendChild(approve);
        btns.appendChild(reject);
        row.appendChild(btns);
      }
      propList.appendChild(row);
    }
  };

  const renderEvents = (items) => {
    evtList.replaceChildren();
    if (!items.length) {
      evtList.appendChild(el('div', 'muted', '暂无审计记录'));
      return;
    }
    for (const ev of items.slice(0, 20)) {
      const line = '[' + (ev.decision || 'ok') + '] ' + (ev.domain || '-') + ' · ' + (ev.sessionKey || '-');
      evtList.appendChild(el('div', 'muted', line));
    }
  };

  const refresh = async () => {
    if (!ctx || !ctx.api || typeof ctx.api.get !== 'function') {
      summaryBody.textContent = '接口通道未就绪';
      return;
    }
    try {
      const [st, props, evts] = await Promise.all([
        ctx.api.get('/api/safety/status'),
        ctx.api.get('/api/safety/proposals'),
        ctx.api.get('/api/safety/events?limit=20'),
      ]);
      if (st && st.ok !== false) {
        currentEnabled = Boolean(st.policy && st.policy.enabled);
        const counts = st.counts || {};
        summaryBody.textContent = '开关: ' + (currentEnabled ? '启用' : '停用')
          + ' · 事件: ' + (counts.events ?? 0)
          + ' · 待审提案: ' + (counts.pendingProposals ?? 0)
          + ' · 生效教训: ' + (counts.activeLessons ?? 0);
      }
      renderProposals(props && Array.isArray(props.items) ? props.items : []);
      renderEvents(evts && Array.isArray(evts.items) ? evts.items : []);
    } catch (err) {
      statusNote.textContent = '刷新失败：' + (err && err.message ? err.message : String(err));
    }
  };

  refreshBtn.addEventListener('click', () => { void refresh(); });
  toggleBtn.addEventListener('click', async () => {
    const res = await postWithWriteGate(ctx, {
      pluginId: 'safety-supervisor',
      family: 'safety',
      action: 'policy',
      url: '/api/safety/policy',
      body: { enabled: !currentEnabled },
      buttonEl: toggleBtn,
      lockKey: 'safety-policy-toggle',
      busyText: '切换中…',
    });
    statusNote.textContent = res.ok ? '策略已更新' : (res.error || '更新失败');
    await refresh();
  });

  void refresh();
  return { refresh };
}

const INSTANCES = new WeakMap();

export default {
  render(ctx, host) {
    const inst = buildPanel(ctx, host);
    INSTANCES.set(host, inst);
  },
  update(ctx, host) {
    const inst = INSTANCES.get(host);
    if (inst) {
      void inst.refresh();
    } else {
      INSTANCES.set(host, buildPanel(ctx, host));
    }
  },
};
