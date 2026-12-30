/**
 * gate · VIVIAN 行为闸（真拨块）
 *
 * 数据源：GET /api/gate（本机直读 qq-bridge/config.json 的 actionGate 为权威值，
 * 桥 3100 在线时读回在线值叠加；不再代理老面板 3110）。
 * 结构：actionGate.{enabled,lockAll,allowSend,allowVoice,allowFileWrite,
 * allowExternalFile,allowMemoryWrite,allowPhone,allowDesktop}；bridge.{online,port,live,gateSupported}；summary 原文。
 *
 * 分组：
 *  总控  总闸 enabled / 全锁 lockAll
 *  行为闸 发消息 / 语音 / 写文件 / 写记忆 / 打电话
 *
 * 写链路（统一走 _shared/write-client 的 postWithWriteGate，内部现签一次性 token 并带令牌落盘）：
 *  ① POST /api/gate {<key>: <newValue>}，pluginId='gate'，族 / action='gate'；
 *  ② 成功：行内就地更新开关态 / 当前值 / 来源列，结果行给出 backup 文件名与桥同步状态，
 *     随后 ctx.refresh() 一次；
 *  ③ 失败：行内红字透出后端真实 error（token_invalid / invalid_field /
 *     invalid_type / config_corrupt / readback_mismatch 等原样），开关回滚原状态；
 *     不弹窗、不整页刷新。全锁 / 解锁破坏性动作经 createInlineConfirm 二次确认。
 *
 * 保护约束：lockAll=true 时界面挂一行提示「全锁开启 · 单门仍可修改，实际行为以 lockAll 为准」；
 * 不在前端自行加业务拦截，后端接受就写。
 *
 * §22 页面分块：根容器 .blocks；「总控 / 行为闸」两个 .block，块头 .block-title，
 * 告警与回执走 .block-sub；拨块行不进 readout。
 *
 * update(ctx, host) 幂等：签名未变直接 return；变化只就地改值文本、来源与开关态，
 * 不增删行、不主动调 ctx.refresh()。
 */

'use strict';

import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';

const PLUGIN_ID = 'gate';
const ACTION = 'gate';

const CONTROLS = [
  { key: 'enabled', label: '总闸', onText: '已启用', offText: '已关闭' },
  { key: 'lockAll', label: '全锁（一键全封）', onText: '已全封', offText: '未开启' },
];

const ACTIONS = [
  { key: 'allowSend', label: '发消息', onText: '放行', offText: '已封', isActionGate: true },
  { key: 'allowVoice', label: '语音', onText: '放行', offText: '已封', isActionGate: true },
  { key: 'allowFileWrite', label: '写文件', onText: '放行', offText: '已封', isActionGate: true },
  { key: 'allowExternalFile', label: '外部文件', onText: '放行', offText: '已封', isActionGate: true },
  { key: 'allowMemoryWrite', label: '写记忆', onText: '放行', offText: '已封', isActionGate: true },
  { key: 'allowDesktop', label: '桌面操控', onText: '放行', offText: '已封', isActionGate: true },
  { key: 'allowPhone', label: '手机操控', onText: '放行', offText: '已封', isActionGate: true },
];

const ALL_GATES = CONTROLS.concat(ACTIONS);

function renderSafetyKVRows(ui, container, rows) {
  container.replaceChildren();
  for (const [label, value] of rows) {
    const row = ui.el('div', 'readout-row');
    row.style.display = 'flex';
    row.style.justifyContent = 'space-between';
    row.style.gap = '12px';
    row.appendChild(ui.el('span', 'readout-k', label));
    row.appendChild(ui.el('span', 'readout-v', String(value)));
    container.appendChild(row);
  }
}

function renderSafetyList(ui, container, items, emptyText, formatter) {
  container.replaceChildren();
  if (!Array.isArray(items) || items.length === 0) {
    container.appendChild(ui.el('div', 'block-sub', emptyText));
    return;
  }
  for (const item of items.slice(0, 12)) {
    const line = ui.el('div', 'readout-row');
    line.style.display = 'flex';
    line.style.justifyContent = 'space-between';
    line.style.gap = '8px';
    const [left, right] = formatter(item);
    line.appendChild(ui.el('span', 'readout-k', left));
    line.appendChild(ui.el('span', 'readout-v', right));
    container.appendChild(line);
  }
}

async function fetchSafetySnapshot(ctx) {
  const [st, ev, pr, wd] = await Promise.all([
    ctx.api.get('/api/safety-supervisor/status'),
    ctx.api.get('/api/safety-supervisor/events'),
    ctx.api.get('/api/safety-supervisor/proposals'),
    ctx.api.get('/api/safety-supervisor/watchdog/status').catch(() => null),
  ]);
  return {
    status: st || {},
    events: Array.isArray(ev?.items) ? ev.items : [],
    proposals: Array.isArray(pr?.items) ? pr.items : [],
    lessons: Array.isArray(pr?.lessons) ? pr.lessons : [],
    watchdog: wd || null,
  };
}

const PENDING_PAGE_SIZE = 12;

function getGateStateFromBodies(bodies) {
  return bodies && bodies.root ? (bodies.root.__gateState || null) : null;
}

function safetySignature(snap) {
  const st = (snap && snap.status) || {};
  const policy = st.policy || {};
  const quota = st.quota || {};
  const counts = st.counts || {};
  const circuit = st.circuit || {};
  const evPart = (Array.isArray(snap && snap.events) ? snap.events : [])
    .slice(0, 12)
    .map((e) => `${e.id || e.ts || ''}:${e.severity || ''}:${e.decision || ''}`)
    .join(',');
  const prPart = (Array.isArray(snap && snap.proposals) ? snap.proposals : [])
    .map((p) => `${p.id || ''}:${p.status || ''}:${p.resolution || ''}`)
    .join(',');
  const wd = (snap && snap.watchdog && snap.watchdog.watchdog) || st.watchdog || {};
  const wdDsh = (snap && snap.watchdog && snap.watchdog.dsh) || {};
  const wdLast = wd.lastReview || null;
  return [
    String(policy.enabled !== false),
    String(circuit.global || 'NORMAL'),
    String(quota.used ?? 0),
    String(quota.max ?? 6),
    String(counts.events ?? 0),
    String(counts.pendingProposals ?? 0),
    String(counts.activeLessons ?? 0),
    String(wd.enabled !== false),
    String(wd.intervalMs ?? 0),
    String(wdLast ? `${wdLast.ts}:${wdLast.category}` : 'none'),
    String(wdDsh.reachable ? (wdDsh.busy ? 'busy' : 'idle') : 'off'),
    String(wdDsh.model || ''),
    evPart,
    prPart,
  ].join('|');
}

function renderSafetyProposals(ctx, ui, bodies, items, lastFeedback = '', pendingLimit = PENDING_PAGE_SIZE) {
  const container = bodies.proposals;
  container.replaceChildren();
  const note = ui.el(
    'div',
    'block-sub',
    '批准/驳回按提案 ID 即时落盘并跨重启保留；快照回滚暂未接入存储写入器（仅保留备份记录）。',
  );
  const feedback = ui.el('div', 'block-sub', lastFeedback || '');
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) {
    container.appendChild(ui.el('div', 'block-sub', '暂无检疫或纠错提案'));
    if (lastFeedback) container.appendChild(feedback);
    container.appendChild(note);
    return;
  }

  const pending = list.filter((p) => p && p.status === 'pending');
  const history = list.filter((p) => p && p.status !== 'pending');

  const appendProposalRow = (p) => {
    const row = ui.el('div', 'readout-row');
    row.style.display = 'flex';
    row.style.flexWrap = 'wrap';
    row.style.justifyContent = 'space-between';
    row.style.alignItems = 'flex-start';
    row.style.gap = '8px';
    row.style.height = 'auto';
    row.style.minHeight = '26px';
    row.style.padding = '6px 0';
    const label = `[${p.status}] ${p.store}/${p.entryId} · ${p.reason || ''}`;
    const kEl = ui.el('span', 'readout-k', label);
    kEl.style.whiteSpace = 'normal';
    kEl.style.overflowWrap = 'anywhere';
    kEl.style.flex = '1 1 200px';
    kEl.style.minWidth = '0';
    row.appendChild(kEl);

    const right = ui.el('span', 'readout-v');
    right.style.display = 'flex';
    right.style.flexWrap = 'wrap';
    right.style.alignItems = 'center';
    right.style.justifyContent = 'flex-end';
    right.style.gap = '6px';
    right.style.flex = '0 0 auto';
    right.style.whiteSpace = 'nowrap';
    if (p.action) right.appendChild(ui.el('span', 'block-sub', String(p.action)));

    if (p.status === 'pending' && p.id && ctx) {
      const decisions = [
        ['approved', '批准', 'opt-btn'],
        ['rejected', '驳回', 'opt-btn'],
        ['false_positive', '误报', 'opt-btn'],
      ];
      for (const [decision, btnLabel, cls] of decisions) {
        const btn = ui.el('span', cls, btnLabel);
        btn.setAttribute('role', 'button');
        btn.setAttribute('tabindex', '0');
        btn.dataset.proposalId = String(p.id);
        btn.dataset.decision = decision;
        const runDecision = async () => {
          feedback.textContent = `正在提交提案 ${p.id}：${btnLabel}...`;
          const res = await postWithWriteGate(ctx, {
            pluginId: PLUGIN_ID,
            family: 'safety-supervisor',
            action: 'safety-proposal',
            url: '/api/safety-supervisor/proposal-decision',
            body: { proposalId: p.id, decision },
            lockKey: `gate-proposal-${p.id}`,
          });
          if (!res || !res.ok) {
            const stObj = getGateStateFromBodies(bodies);
            const curLimit = stObj ? stObj.pendingLimit : pendingLimit;
            const isProposalConflict = !!(res && (res.errorCode === 'proposal_already_decided' || (res.error && String(res.error).includes('proposal_already_decided'))));
            if (isProposalConflict) {
              const conflictMsg = `该提案（${p.id}）已被其他窗口裁决，已刷新最新状态`;
              const mySeq = stObj ? ((stObj.safetySeq = (stObj.safetySeq || 0) + 1)) : 0;
              if (stObj) stObj.lastFeedback = conflictMsg;
              feedback.textContent = conflictMsg;
              try {
                const snap = await fetchSafetySnapshot(ctx);
                if (stObj && mySeq !== stObj.safetySeq) return;
                if (stObj) stObj.safetySig = safetySignature(snap);
                paintSafetySnapshot(ctx, ui, bodies, snap, conflictMsg, curLimit);
              } catch (err) {
                if (stObj && mySeq !== stObj.safetySeq) return;
                feedback.textContent = `${conflictMsg}，但刷新失败：${String(err?.message || err)}`;
              }
              return;
            }
            const errTxt = (res && res.error) ? String(res.error) : 'request_failed';
            const failMsg = `裁决失败（${p.id}）：${errTxt}`;
            if (stObj) stObj.lastFeedback = failMsg;
            feedback.textContent = failMsg;
            return;
          }
          const stObj = getGateStateFromBodies(bodies);
          const curLimit = stObj ? stObj.pendingLimit : pendingLimit;
          const mySeq = stObj ? ((stObj.safetySeq = (stObj.safetySeq || 0) + 1)) : 0;
          const msg = res.data && res.data.idempotent ? `提案 ${p.id} 已按相同决定处理` : `已${btnLabel}提案 ${p.id}`;
          if (stObj) stObj.lastFeedback = msg;
          feedback.textContent = msg;
          try {
            const snap = await fetchSafetySnapshot(ctx);
            if (stObj && mySeq !== stObj.safetySeq) return;
            if (stObj) stObj.safetySig = safetySignature(snap);
            paintSafetySnapshot(ctx, ui, bodies, snap, msg, curLimit);
          } catch (err) {
            if (stObj && mySeq !== stObj.safetySeq) return;
            feedback.textContent = `${msg}，但刷新失败：${String(err?.message || err)}`;
          }
        };
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          void runDecision();
        });
        btn.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            void runDecision();
          }
        });
        right.appendChild(btn);
      }
    }
    row.appendChild(right);
    container.appendChild(row);
  };

  if (pending.length > 0) {
    container.appendChild(ui.el('div', 'block-sub', `待审提案（${pending.length} 条）`));
    const shownPending = pending.slice(0, pendingLimit);
    for (const p of shownPending) appendProposalRow(p);
    if (pending.length > shownPending.length) {
      const rest = pending.length - shownPending.length;
      const moreBtn = ui.el('span', 'opt-btn', `显示更多待审（剩余 ${rest} 条）`);
      moreBtn.setAttribute('role', 'button');
      moreBtn.setAttribute('tabindex', '0');
      moreBtn.style.alignSelf = 'flex-start';
      moreBtn.style.marginTop = '6px';
      const expand = (e) => {
        if (e) e.preventDefault();
        const nextLimit = pendingLimit + PENDING_PAGE_SIZE;
        const stObj = getGateStateFromBodies(bodies);
        if (stObj) stObj.pendingLimit = nextLimit;
        renderSafetyProposals(ctx, ui, bodies, list, feedback.textContent || '', nextLimit);
      };
      moreBtn.addEventListener('click', expand);
      moreBtn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') expand(e);
      });
      container.appendChild(moreBtn);
    }
  } else {
    container.appendChild(ui.el('div', 'block-sub', '当前无待审提案'));
  }

  if (history.length > 0) {
    const histTitle = ui.el('div', 'block-sub', `最近已处理（显示 ${Math.min(history.length, 12)} / ${history.length} 条）`);
    histTitle.style.marginTop = '10px';
    container.appendChild(histTitle);
    for (const p of history.slice(0, 12)) appendProposalRow(p);
  }

  container.appendChild(feedback);
  container.appendChild(note);
}

function paintSafetySnapshot(ctx, ui, bodies, snap, lastFeedback = '', pendingLimit = PENDING_PAGE_SIZE) {
  const st = snap.status || {};
  const policy = st.policy || {};
  const quota = st.quota || {};
  const counts = st.counts || {};
  const circuit = st.circuit || {};
  const wdWrap = snap.watchdog || {};
  const wd = wdWrap.watchdog || st.watchdog || {};
  const wdDsh = wdWrap.dsh || {};
  const wdStateText = wdDsh.reachable
    ? (wdDsh.busy ? '思考复盘中' : (wdDsh.exists ? '待命' : '首次唤醒时创建'))
    : 'DSH 离线';
  const wdModelText = wdDsh.model ? `${wdDsh.model} (${wdDsh.reasoningEffort || 'high'})` : `跟随主模型 (${wdDsh.reasoningEffort || 'high'})`;
  const intervalMin = Math.round((Number(wd.intervalMs) || 30 * 60 * 1000) / 60000);
  const wdFreqText = wd.enabled === false ? '已暂停' : `每 ${intervalMin} 分钟`;
  const wdLast = wd.lastReview || null;
  const wdLastText = wdLast
    ? `[${wdLast.category}] ${String(wdLast.summary || '').slice(0, 48)}`
    : '尚未复盘';

  renderSafetyKVRows(ui, bodies.overview, [
    ['监管总开关', policy.enabled !== false ? '已启用' : '已暂停'],
    ['全局熔断状态', circuit.global || 'NORMAL'],
    ['今日联网诊断配额', `${quota.used ?? 0} / ${quota.max ?? 6}`],
    ['累计审计事件 / 待审提案', `${counts.events ?? 0} / ${counts.pendingProposals ?? 0}`],
    ['活跃教训卡 (LessonCard)', `${counts.activeLessons ?? 0}`],
    ['看门狗会话 (DSH)', `${wdStateText} · ${wdModelText}`],
    ['看门狗巡检周期', wdFreqText],
    ['上次看门狗复盘', wdLastText],
  ]);

  const activeLessons = (Array.isArray(snap.lessons) ? snap.lessons : []).filter((l) => l && !l.archived);
  if (activeLessons.length > 0) {
    const lt = ui.el('div', 'block-sub', `近期教训卡（${activeLessons.length} 条）：`);
    lt.style.marginTop = '8px';
    bodies.overview.appendChild(lt);
    for (const l of activeLessons.slice(-4).reverse()) {
      const lRow = ui.el('div', 'block-sub', `· [${l.tag || 'lesson'}] ${l.summary || ''}（命中 ${l.hitCount ?? 1} 次）`);
      bodies.overview.appendChild(lRow);
    }
  }

  const wdBar = ui.el('div', 'tlx-chip-row');
  wdBar.style.display = 'flex';
  wdBar.style.flexWrap = 'wrap';
  wdBar.style.alignItems = 'center';
  wdBar.style.gap = '6px';
  wdBar.style.marginTop = '8px';
  const wdNote = ui.el('span', 'block-sub', '');
  const applyWdConfig = async (patch, label) => {
    wdNote.textContent = `正在更新看门狗：${label}…`;
    const r = await postWithWriteGate(ctx, {
      pluginId: PLUGIN_ID,
      family: 'safety-supervisor',
      action: 'watchdog-config',
      url: '/api/safety-supervisor/watchdog/config',
      body: patch,
      lockKey: 'gate-watchdog-config',
    });
    if (r && r.ok) {
      const nextSnap = await fetchSafetySnapshot(ctx);
      const stObj = getGateStateFromBodies(bodies);
      if (stObj) stObj.safetySig = safetySignature(nextSnap);
      paintSafetySnapshot(ctx, ui, bodies, nextSnap, `已切换看门狗：${label}`, pendingLimit);
    } else {
      wdNote.textContent = `更新失败：${String((r && r.error) || 'request_failed')}`;
    }
  };
  for (const [label, patch] of [
    ['15分', { watchdogEnabled: true, watchdogIntervalMs: 15 * 60 * 1000 }],
    ['30分', { watchdogEnabled: true, watchdogIntervalMs: 30 * 60 * 1000 }],
    ['60分', { watchdogEnabled: true, watchdogIntervalMs: 60 * 60 * 1000 }],
    ['停巡检', { watchdogEnabled: false }],
  ]) {
    const b = ui.el('button', 'tool-btn', label);
    b.type = 'button';
    b.addEventListener('click', () => { void applyWdConfig(patch, label); });
    wdBar.appendChild(b);
  }
  wdBar.appendChild(wdNote);
  bodies.overview.appendChild(wdBar);

  renderSafetyList(ui, bodies.events, snap.events, '暂无异常安全事件', (e) => [
    `[${e.severity || 'S1'}] ${e.sessionKey || ''} · ${(e.reasons || []).join(',')}`,
    `${e.decision || 'allow'}`,
  ]);

  renderSafetyProposals(ctx, ui, bodies, snap.proposals, lastFeedback, pendingLimit);
}

function makeSafetyBlock(ui, titleText) {
  const block = ui.el('section', 'block');
  const head = ui.el('div', 'block-head');
  head.style.display = 'flex';
  head.style.flexWrap = 'wrap';
  head.style.alignItems = 'center';
  head.style.gap = '10px';
  const titleEl = ui.el('div', 'block-title', titleText);
  titleEl.style.flex = '0 0 auto';
  titleEl.style.whiteSpace = 'nowrap';
  head.appendChild(titleEl);
  const body = ui.el('div', 'block-body');
  block.appendChild(head);
  block.appendChild(body);
  return { block, head, body };
}

async function fetchGate(ctx) {
  let g = null;
  try {
    g = await ctx.api.get('/api/gate');
  } catch {
    g = null;
  }
  return g;
}

function isOnline(g) {
  return !!g && typeof g === 'object' && g.actionGate && typeof g.actionGate === 'object';
}

function stateOf(v, def) {
  const onTxt = (def && def.onText) || '开';
  const offTxt = (def && def.offText) || '关';
  if (v === true) return { text: onTxt, on: true };
  if (v === false) return { text: offTxt, on: false };
  return { text: '未知', on: null };
}

function checkedOn(sw) {
  const v = sw.getAttribute('aria-checked');
  return v === 'true';
}

function gateSignature(g) {
  if (!isOnline(g)) return 'offline';
  const ag = g.actionGate;
  const br = g.bridge || {};
  const parts = [g.summary || '', String(br.online), String(br.port)];
  ALL_GATES.forEach(({ key }) => {
    parts.push(String(ag[key]));
    parts.push(sourceTag(br, key, ag), String(br.live && br.live[key]));
  });
  return parts.join('|');
}

/* R-F6：DOM 引用按页实例隔离——cache 挂在 render 返回的 root 上（root.__gateState），
   update 从 host 取回；不用模块级变量长期持有节点，切页后旧节点随 #page-body 脱离文档回收。 */

/* 告警 / 结论行按固定顺序重渲染到总控块副标位；不做跨节点 insertBefore 锚点维护。 */
function renderNotes(ui, noteBox, g) {
  noteBox.replaceChildren();
  const notes = [];
  if (typeof g === 'object' && g && typeof g.summary === 'string' && g.summary) {
    notes.push(ui.el('div', 'gate-summary', g.summary));
  }
  const bridge = (g && g.bridge) || {};
  if (!isOnline(g)) {
    notes.push(ui.el('div', 'gate-warn', '无法读取动作闸状态，请检查桥配置并刷新'));
  } else if (bridge.online === false) {
    const port = bridge.port != null ? String(bridge.port) : '3100';
    notes.push(ui.el('div', 'gate-warn', 'QQ 桥 ' + port + ' 未连接 · 闸状态可能不是实际生效值'));
  }
  const ag = g && g.actionGate;
  if (bridge.online && (!bridge.live || !bridge.gateSupported)) {
    notes.push(ui.el('div', 'gate-warn', '桥的动作闸尚未确认，以下显示配置文件值'));
  } else if (bridge.online && ag && ALL_GATES.some(d => bridge.live[d.key] !== ag[d.key])) {
    notes.push(ui.el('div', 'gate-warn', '桥端和配置文件不同，请核对运行版本及实际权限后再操作'));
  }
  if (ag && ag.lockAll === true) {
    notes.push(ui.el('div', 'gate-warn', '全锁开启 · 单门仍可修改，实际行为以全锁为准'));
  }
  notes.forEach((n) => noteBox.appendChild(n));
  noteBox.style.display = notes.length ? '' : 'none';
}

function sourceTag(bridge, key, ag) {
  const live = bridge && bridge.live;
  if (!bridge || !bridge.online || !bridge.gateSupported || !live || typeof live[key] !== 'boolean') {
    return '配置文件';
  }
  return live[key] === ag[key] ? '' : '桥值不同';
}

function buildRow(ui, def, danger) {
  const row = ui.el('div', 'gate-row gate-grid' + (danger ? ' is-danger' : ''));
  row.dataset.key = def.key;

  const nameCell = ui.el('span', 'gate-cell gate-cell-name');
  nameCell.appendChild(ui.el('span', 'tui-row-name', def.label));
  row.appendChild(nameCell);

  const switchCell = ui.el('span', 'gate-cell gate-cell-switch');
  const sw = ui.el('span', 'led-switch');
  sw.setAttribute('role', 'switch');
  sw.setAttribute('tabindex', '0');
  sw.setAttribute('aria-label', def.label);
  sw.title = def.label + ' · 内部键 ' + def.key;
  sw.appendChild(ui.el('span', 'thumb'));
  const label = ui.el('span', 'label');
  sw.appendChild(label);
  const spinner = ui.el('span', 'spinner');
  spinner.style.display = 'none';
  sw.appendChild(spinner);
  switchCell.appendChild(sw);
  row.appendChild(switchCell);

  const srcCell = ui.el('span', 'gate-cell gate-cell-src');
  row.appendChild(srcCell);

  const timeCell = ui.el('span', 'gate-cell gate-cell-time');
  timeCell.textContent = '—';
  row.appendChild(timeCell);

  const errEl = ui.el('div', 'tui-row-error');
  row.appendChild(errEl);

  row.title = def.label + ' · 内部键 ' + def.key;
  return { row, sw, label, src: srcCell, time: timeCell, errEl, spinner, busy: false };
}

function applyRow(refs, def, ag, bridge) {
  const st = stateOf(ag[def.key], def);
  refs.label.textContent = st.text;
  refs.sw.setAttribute('aria-checked', st.on === null ? 'mixed' : String(st.on));
  refs.sw.classList.toggle('is-blocked', Boolean(def.isActionGate && st.on === false));
  refs.sw.title = '点击切换「' + def.label + '」（当前：' + st.text + '）';
  const src = sourceTag(bridge, def.key, ag);
  refs.src.textContent = src || '桥值一致';
  refs.src.title = src ? '显示文件值 · ' + src : '本项文件值与桥端一致，执行仍受总闸和全锁影响';
}

function setBusy(refs, busy) {
  refs.busy = busy;
  refs.sw.setAttribute('aria-busy', busy ? 'true' : 'false');
  refs.spinner.style.display = busy ? '' : 'none';
  refs.sw.setAttribute('tabindex', busy ? '-1' : '0');
}

function showResult(rootRefs, ok, text) {
  if (!rootRefs.resultEl) return;
  const el = rootRefs.resultEl;
  el.classList.toggle('is-ok', ok === true);
  el.classList.toggle('is-err', ok !== true);
  el.textContent = text;
}

function backupName(backup) {
  if (typeof backup !== 'string' || backup === '') return '未知备份';
  const idx = backup.lastIndexOf('\\');
  const idx2 = backup.lastIndexOf('/');
  const cut = Math.max(idx, idx2);
  return cut >= 0 ? backup.slice(cut + 1) : backup;
}

async function persistKey(ctx, def, refs, rootRefs) {
  if (refs.busy) return;
  const prev = checkedOn(refs.sw);
  const next = !prev;

  setBusy(refs, true);
  refs.errEl.textContent = '';

  let res;
  try {
    // 统一写闸：内部现签一次性 token、带令牌发起 POST、翻译业务错误；本层不自签 token。
    res = await postWithWriteGate(ctx, {
      pluginId: PLUGIN_ID,
      family: ACTION,
      action: ACTION,
      url: '/api/gate',
      method: 'POST',
      body: { [def.key]: next },
      lockKey: 'gate:' + def.key,
      timeoutMs: 15000,
    });
  } catch (err) {
    /* 通道底层抛错再兜一层：严禁静默吞错，错误原样透出到行内红字。 */
    res = {
      ok: false,
      status: 0,
      data: null,
      error: String((err && err.message) || err || 'request_failed'),
    };
  }

  if (res && res.ok === true) {
    // 成功：就地更新（读回值优先，回落 next）
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const readback = data.readback && typeof data.readback === 'object' ? data.readback : {};
    const appliedValue = Object.prototype.hasOwnProperty.call(readback, def.key)
      ? readback[def.key]
      : next;
    const nextSt = stateOf(appliedValue === true, def);
    refs.label.textContent = nextSt.text;
    refs.sw.setAttribute('aria-checked', String(appliedValue === true));
    refs.sw.classList.toggle('is-blocked', Boolean(def.isActionGate && appliedValue !== true));

    const backup = backupName(data.backup);
    const syncNote = data.bridgeSynced === true ? ' · 桥已热同步' : ' · 桥未确认同步，请核对实际权限';
    showResult(rootRefs, true, `[OK] 写闸已落盘 · backup=${backup}${syncNote}`);
    // 写盘落定后整页刷新一次，让来源列与 summary 对齐最新快照。
    void ctx.refresh();
  } else {
    // 失败：红字透出真实 error，开关回滚写入前原状态
    const err = (res && res.error) || 'unknown';
    if (res && (res.status === 409 || err === 'config_changed')) void ctx.refresh();
    refs.errEl.textContent = String(err);
    showResult(rootRefs, false, String(err));
    const prevSt = stateOf(prev, def);
    refs.label.textContent = prevSt.text;
    refs.sw.setAttribute('aria-checked', String(prev));
    refs.sw.classList.toggle('is-blocked', Boolean(def.isActionGate && !prev));
  }

  setBusy(refs, false);
}

function bindRowEvents(ctx, root, rows, rootRefs) {
  root.addEventListener('click', (e) => {
    const target = e.target;
    if (!target || typeof target !== 'object') return;
    const sw = target.closest && target.closest('.led-switch');
    if (!sw) return;
    e.preventDefault();
    const row = sw.closest('.gate-row');
    if (!row) return;
    const refs = rows.get(row.dataset.key);
    if (refs) void persistKey(ctx, ALL_GATES.find((d) => d.key === row.dataset.key), refs, rootRefs);
  });
  root.addEventListener('keydown', (e) => {
    const target = e.target;
    if (!target || typeof target !== 'object') return;
    const sw = target.closest && target.closest('.led-switch');
    if (!sw) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    const row = sw.closest('.gate-row');
    if (!row) return;
    const refs = rows.get(row.dataset.key);
    if (refs) void persistKey(ctx, ALL_GATES.find((d) => d.key === row.dataset.key), refs, rootRefs);
  });
}

export default {
  stage: 'P2',

  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks');
    const g = await fetchGate(ctx);

    if (typeof ctx.setSub === 'function') {
      ctx.setSub('VIVIAN 行为门');
    }

    /* 始终使用双列布局，确保 core 无桥配置或桥配置损坏时，右侧独立监管仍可正常展示与审批。 */
    const shell = ui.el('div', 'tui-scope gate-shell');
    root.appendChild(shell);
    root.style.display = 'grid';
    root.style.gridTemplateColumns = 'repeat(auto-fit, minmax(460px, 1fr))';
    root.style.gap = '16px';
    root.style.alignItems = 'start';
    root.style.height = 'auto';
    root.style.overflow = 'visible';
    shell.style.minWidth = '0';
    shell.style.flex = '0 0 auto';
    shell.style.height = 'auto';
    shell.style.minHeight = 'auto';
    shell.style.overflow = 'visible';

    const rows = new Map();
    let rootRefs = { noteBox: null, resultEl: null, note: null, lockBtn: null };

    if (!isOnline(g)) {
      const missing = !!(g && g.error === 'bridge_config_missing');
      /* 使用独立 .block 提示而非全局 .empty-state：防止宿主 app.js 的整页空态修复反复重挂载并折叠右侧待审列表（DDD-03）。 */
      const offlineBlock = ui.el('section', 'block gate-offline-note');
      const head = ui.el('div', 'block-head');
      head.appendChild(ui.el('div', 'block-title', missing ? '未找到 QQ 桥配置（未连接）' : '动作闸状态不可用'));
      offlineBlock.appendChild(head);
      const body = ui.el('div', 'block-body');
      body.appendChild(ui.el(
        'div',
        'block-sub',
        missing
          ? '未检测到 qq-bridge/config.json，动作闸开关已停用；核心包（core）可忽略，完整包（full）请检查初始化或配置文件。右侧独立安全监管与提案审批仍可正常使用。'
          : '桥配置解析失败，请检查 qq-bridge/config.json 是否为合法 JSON 后刷新此页；右侧独立安全监管仍可使用。',
      ));
      offlineBlock.appendChild(body);
      shell.appendChild(offlineBlock);
    } else {
    const ag = g.actionGate;
    const bridge = g.bridge || {};

    /* 块 1：总控（结论 / 告警走块副标；与行为闸视觉分层，全锁加重标记） */
    const master = ui.el('div', 'gate-master');
    /* 一层外框由 .tui-scope 承担；总控块不再叠第二层边框，避免框中框。 */
    master.style.border = '0';
    master.style.padding = '12px 14px 0';
    const masterHead = ui.el('div', 'gate-master-head');
    masterHead.appendChild(ui.el('div', 'block-title', '总控 · 全局生效'));
    master.appendChild(masterHead);
    const masterSub = ui.el('div', 'block-sub');
    masterSub.style.display = 'none';
    master.appendChild(masterSub);
    renderNotes(ui, masterSub, g);
    CONTROLS.forEach((def) => {
      const refs = buildRow(ui, def, def.key === 'lockAll');
      rows.set(def.key, refs);
      applyRow(refs, def, ag, bridge);
      master.appendChild(refs.row);
    });

    /* 一键全锁 / 解锁：破坏性动作走内联二次确认；createInlineConfirm.onClick 触发真实写闸。 */
    const lockDef = CONTROLS.find((d) => d.key === 'lockAll');
    const lockRefs = rows.get('lockAll');
    const lockBtn = ui.el('span', 'opt-btn is-warn gate-lock-btn');
    lockBtn.setAttribute('role', 'button');
    lockBtn.setAttribute('tabindex', '0');
    lockBtn.textContent = ag.lockAll === true ? '解锁全部' : '一键全封';
    const lockConfirm = createInlineConfirm(lockBtn, { confirmText: '再点确认', ttlMs: 3000 });
    lockConfirm.onClick(() => {
      if (lockDef && lockRefs) void persistKey(ctx, lockDef, lockRefs, rootRefs);
    });
    lockBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        lockBtn.click();
      }
    });
    let gameModeOn = false;
    const gameModeDef = { key: 'gameMode', label: '游戏免打扰模式', onText: '已开启', offText: '未开启' };
    const gameRefs = buildRow(ui, gameModeDef, false);
    gameRefs.label.textContent = '读取中';
    gameRefs.src.textContent = '停TTS/小脑·机械模式';
    gameRefs.row.title = '开启后立即停用 TTS (:9888) 与本地小脑 (:8085) 释放显存，并将 Vivian 切到机械模式';
    const paintGameMode = (on, updatedAt) => {
      gameModeOn = Boolean(on);
      gameRefs.label.textContent = gameModeOn ? gameModeDef.onText : gameModeDef.offText;
      gameRefs.sw.setAttribute('aria-checked', String(gameModeOn));
      gameRefs.src.textContent = gameModeOn ? '已释显存·机械模式' : '常规模式';
      if (updatedAt) {
        const d = new Date(updatedAt);
        if (!Number.isNaN(d.getTime())) gameRefs.time.textContent = d.toTimeString().slice(0, 8);
      }
    };
    const loadGameMode = async () => {
      try {
        const gm = await ctx.api.get('/api/gate/game-mode');
        paintGameMode(Boolean(gm && gm.enabled), gm && gm.updatedAt);
      } catch (err) {
        gameRefs.label.textContent = '未知';
        gameRefs.errEl.textContent = '读取失败：' + String((err && err.message) || err);
      }
    };
    const toggleGameMode = async () => {
      if (gameRefs.busy) return;
      const want = !gameModeOn;
      setBusy(gameRefs, true);
      gameRefs.errEl.textContent = '';
      try {
        const res = await postWithWriteGate(ctx, {
          pluginId: PLUGIN_ID,
          family: 'game-mode',
          action: 'game-mode',
          url: '/api/gate/game-mode',
          body: { enabled: want },
          lockKey: 'gate-game-mode',
          timeoutMs: 14_000,
        });
        if (res && res.ok && res.data && res.data.ok) {
          paintGameMode(res.data.enabled, new Date().toISOString());
          const steps = res.data.steps || {};
          showResult(
            rootRefs,
            true,
            res.data.enabled
              ? '游戏免打扰模式已开启：TTS=' + (steps.ttsStopped ? '已停' : '待确认') + ' · 小脑=' + (steps.smallBrainStopped ? '已停' : '待确认') + ' · Vivian=机械模式'
              : '游戏免打扰模式已关闭：Vivian 已恢复 ' + (steps.lowPowerMode || 'vrr') + (steps.ttsNote ? '（' + steps.ttsNote + '）' : ''),
          );
        } else {
          paintGameMode(gameModeOn);
          const msg = '切换失败：' + String((res && res.error) || 'unknown');
          gameRefs.errEl.textContent = msg;
          showResult(rootRefs, false, msg);
        }
      } catch (err) {
        paintGameMode(gameModeOn);
        const msg = '切换失败：' + String((err && err.message) || err);
        gameRefs.errEl.textContent = msg;
        showResult(rootRefs, false, msg);
      } finally {
        setBusy(gameRefs, false);
      }
    };
    gameRefs.sw.addEventListener('click', () => { void toggleGameMode(); });
    gameRefs.sw.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void toggleGameMode();
      }
    });
    master.appendChild(gameRefs.row);
    master.appendChild(lockBtn);
    shell.appendChild(master);
    void loadGameMode();

    /* 块 2：行为闸（紧凑表格：动作门 | 开关状态（点击切换） | 同步状态 | 最近变更；开关固定列宽右对齐） */
    const action = ui.el('div', 'gate-table');
    const headRow = ui.el('div', 'gate-thead gate-grid');
    ['动作门', '状态（点击切换）', '同步源', '最近变更'].forEach((label, i) => {
      headRow.appendChild(ui.el('span', 'gate-cell gate-thead-cell' + (i === 1 ? ' gate-cell-switch' : ''), label));
    });
    action.appendChild(headRow);
    ACTIONS.forEach((def) => {
      const refs = buildRow(ui, def, false);
      rows.set(def.key, refs);
      applyRow(refs, def, ag, bridge);
      action.appendChild(refs.row);
    });

    const resultEl = ui.el('div', 'gate-result gate-note');
    const note = ui.el('div', 'gate-note', '改动经一次性 token 鉴权后落盘 · 失败自动回滚');
    const actionSub = ui.el('div', 'gate-action-sub');
    actionSub.appendChild(resultEl);
    actionSub.appendChild(note);
    action.appendChild(actionSub);
    shell.appendChild(action);

    /* 底部状态行：门数 · 桥状态 · 取数时刻（纯文本左对齐，无角字符） */
    const status = ui.el('div', 'tlx-status');
    const statusText = ui.el('span', 'tlx-status-text');
    const onlineTxt = bridge.online === false ? '桥未连接' : '桥在线';
    const hms = new Date().toTimeString().slice(0, 8);
    statusText.textContent = ALL_GATES.length + ' 门 · ' + onlineTxt + ' · ' + hms;
    status.appendChild(statusText);
    shell.appendChild(status);

    rootRefs = { noteBox: masterSub, resultEl, note, lockBtn };
    bindRowEvents(ctx, root, rows, rootRefs);
    }

    /* 合并安全与监管三块视图（态势与四态熔断 / 实时事件 / 检疫与提案）收进右列；窄屏/竖屏自动折行上下排列 */
    const rightCol = ui.el('div', 'gate-safety-col');
    rightCol.style.display = 'flex';
    rightCol.style.flexDirection = 'column';
    rightCol.style.gap = '16px';
    rightCol.style.minWidth = '0';
    const sbOverview = makeSafetyBlock(ui, '安全态势与四态熔断控制');
    const sbExecutive = makeSafetyBlock(ui, '统一意识 · 主控口径与跨通道承诺');
    const sbDiscovery = makeSafetyBlock(ui, '通用软件桥 · 资源发现（仅元数据）');
    const sbEvents = makeSafetyBlock(ui, '实时监管事件流');
    const sbProposals = makeSafetyBlock(ui, '记忆检疫与联网纠错提案');
    rightCol.appendChild(sbOverview.block);
    rightCol.appendChild(sbExecutive.block);
    rightCol.appendChild(sbDiscovery.block);
    rightCol.appendChild(sbEvents.block);
    rightCol.appendChild(sbProposals.block);
    root.appendChild(rightCol);

    if (ctx && ctx.actions && typeof ctx.actions.render === 'function') {
      const actionHost = ui.el('div', 'block-actions');
      actionHost.style.display = 'flex';
      actionHost.style.flexWrap = 'wrap';
      actionHost.style.gap = '6px';
      actionHost.style.flex = '1 1 100%';
      actionHost.style.maxWidth = '100%';
      sbOverview.head.appendChild(actionHost);
      ctx.actions.render(actionHost, { family: 'safety-supervisor', selection: [] });
      const hiddenLabels = new Set(['应用闸位', '审计上报', '提案裁决', '快照回滚', '检查新增资源', '暂缓拒绝资源', '更新主控口径', '更新跨通道承诺', '提交看门狗方案', '配置看门狗周期']);
      Array.from(actionHost.children).forEach((btn) => {
        if (hiddenLabels.has(String(btn.textContent || '').trim())) {
          btn.style.display = 'none';
        }
      });
    }

    const paintDiscovery = (snap, noteText) => {
      sbDiscovery.body.replaceChildren();
      const pol = snap && snap.policy ? snap.policy : null;
      const polText = !pol || !pol.present
        ? '策略配置：未检测到 QQ 桥配置（核心模式或未连接）'
        : pol.status === 'corrupt'
          ? '策略配置：文件损坏，已停止写入'
          : `策略配置：白名单群 ${pol.allowGroupsCount} · 黑名单群 ${pol.denyGroupsCount} · 空名单放行=${pol.allowAllWhenEmpty ? '开' : '关'}`;
      sbDiscovery.body.appendChild(ui.el('div', 'block-sub', polText));
      const statusRow = ui.el('div', 'tlx-chip-row');
      statusRow.style.display = 'flex';
      statusRow.style.flexWrap = 'wrap';
      statusRow.style.alignItems = 'center';
      statusRow.style.gap = '8px';
      statusRow.style.marginTop = '8px';
      const checkBtn = ui.el('button', 'tool-btn', '主动检查新增资源');
      checkBtn.type = 'button';
      const msgEl = ui.el('span', 'block-sub', noteText || (snap && snap.message) || '尚未主动检查；不将“无消息”视为“未入群”。');
      checkBtn.addEventListener('click', async () => {
        checkBtn.disabled = true;
        msgEl.textContent = '正在核对桥状态与成员列表接口…';
        try {
          const r = await postWithWriteGate(ctx, {
            pluginId: PLUGIN_ID,
            family: 'safety-supervisor',
            action: 'discovery-check',
            url: '/api/gate/discovery/check',
            body: {},
            buttonEl: checkBtn,
            lockKey: 'gate-discovery-check',
          });
          if (r && r.ok && r.data) {
            paintDiscovery(r.data, r.data.message || '检查完成');
          } else {
            msgEl.textContent = `检查失败：${String((r && r.error) || 'request_failed')}`;
          }
        } catch (err) {
          msgEl.textContent = `检查失败：${String((err && err.message) || err)}`;
        } finally {
          checkBtn.disabled = false;
        }
      });
      statusRow.appendChild(checkBtn);
      statusRow.appendChild(msgEl);
      sbDiscovery.body.appendChild(statusRow);

      const pending = Array.isArray(snap && snap.pending) ? snap.pending : [];
      if (pending.length > 0) {
        for (const item of pending) {
          const row = ui.el('div', 'block-sub');
          row.style.display = 'flex';
          row.style.justifyContent = 'space-between';
          row.style.alignItems = 'center';
          row.style.gap = '8px';
          row.style.marginTop = '6px';
          row.appendChild(ui.el('span', '', `待审：${item.resource}（观察 ${item.seenCount || 1} 次）`));
          const rejBtn = ui.el('button', 'tool-btn', '暂缓拒绝');
          rejBtn.type = 'button';
          rejBtn.addEventListener('click', async () => {
            rejBtn.disabled = true;
            try {
              const r = await postWithWriteGate(ctx, {
                pluginId: PLUGIN_ID,
                family: 'safety-supervisor',
                action: 'discovery-reject',
                url: '/api/gate/discovery/reject',
                body: { resource: item.resource },
                buttonEl: rejBtn,
                lockKey: `gate-disc-rej-${item.resource}`,
              });
              if (r && r.ok && r.data) {
                paintDiscovery(r.data, `已暂缓 ${item.resource}（冷却期内不重复提醒）`);
              } else {
                msgEl.textContent = `操作失败：${String((r && r.error) || 'request_failed')}`;
              }
            } catch (err) {
              msgEl.textContent = `操作失败：${String((err && err.message) || err)}`;
            } finally {
              rejBtn.disabled = false;
            }
          });
          row.appendChild(rejBtn);
          sbDiscovery.body.appendChild(row);
        }
      }
      if (snap && snap.boundaryNote) {
        const bNote = ui.el('div', 'block-sub', snap.boundaryNote);
        bNote.style.marginTop = '8px';
        sbDiscovery.body.appendChild(bNote);
      }
    };

    const paintExecutive = (snap, noteText) => {
      sbExecutive.body.replaceChildren();
      const online = Boolean(snap && snap.online);
      const execErr = snap && snap.error ? String(snap.error) : '';
      const ex = online && snap.directive ? snap.directive : null;
      const statusText = !online
        ? (execErr
            ? `主脑 DSH 状态读取异常（${execErr}），请勿误判为未设置口径`
            : '主脑 DSH 未连接（纯核心模式或服务重启中；连接后可在此下发跨通道统一口径）')
        : ex
          ? `当前主控口径 rev=${ex.revision} · 范围=${ex.audience === 'public_groups' ? '仅公开群' : '全部外部通道'}`
          : '当前未设置主控口径（所有通道按默认自由互动）';
      sbExecutive.body.appendChild(ui.el('div', 'block-sub', statusText));

      const stanceInput = ui.el('input', 'tool-input');
      stanceInput.type = 'text';
      stanceInput.placeholder = '统一方向 / 立场（如：今天统一口径下周发布）';
      stanceInput.value = ex && ex.stance ? String(ex.stance) : '';
      stanceInput.style.width = '100%';
      stanceInput.style.marginTop = '6px';
      stanceInput.disabled = !online;
      sbExecutive.body.appendChild(stanceInput);

      const ruleInput = ui.el('input', 'tool-input');
      ruleInput.type = 'text';
      ruleInput.placeholder = '跨通道禁区，逗号分隔（如：不要剧透定价, 别提内测密码）';
      ruleInput.value = ex && Array.isArray(ex.doNotSay) ? ex.doNotSay.join(', ') : '';
      ruleInput.style.width = '100%';
      ruleInput.style.marginTop = '6px';
      ruleInput.disabled = !online;
      sbExecutive.body.appendChild(ruleInput);

      const exBtnRow = ui.el('div', 'tlx-chip-row');
      exBtnRow.style.display = 'flex';
      exBtnRow.style.flexWrap = 'wrap';
      exBtnRow.style.alignItems = 'center';
      exBtnRow.style.gap = '6px';
      exBtnRow.style.marginTop = '6px';

      const audSelect = ui.el('select', 'tool-input');
      const optAll = ui.el('option', '', '全部外部通道');
      optAll.value = 'all_channels';
      const optGrp = ui.el('option', '', '仅公开群');
      optGrp.value = 'public_groups';
      audSelect.appendChild(optAll);
      audSelect.appendChild(optGrp);
      audSelect.value = ex && ex.audience === 'public_groups' ? 'public_groups' : 'all_channels';
      audSelect.disabled = !online;
      exBtnRow.appendChild(audSelect);

      const msgEl = ui.el('span', 'block-sub', noteText || '');

      const reloadExec = async (okMsg) => {
        try {
          const fresh = await ctx.api.get('/api/gate/executive');
          paintExecutive(fresh, okMsg);
        } catch (err) {
          msgEl.textContent = `刷新失败：${String((err && err.message) || err)}`;
        }
      };

      const saveBtn = ui.el('button', 'tool-btn', '下发统一口径');
      saveBtn.type = 'button';
      saveBtn.disabled = !online;
      saveBtn.addEventListener('click', async () => {
        const rules = String(ruleInput.value || '')
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 5);
        saveBtn.disabled = true;
        msgEl.textContent = '正在下发...';
        try {
          const r = await postWithWriteGate(ctx, {
            pluginId: PLUGIN_ID,
            family: 'safety-supervisor',
            action: 'executive-update',
            url: '/api/gate/executive',
            body: {
              stance: String(stanceInput.value || '').trim(),
              doNotSay: rules,
              audience: audSelect.value === 'public_groups' ? 'public_groups' : 'all_channels',
            },
            lockKey: 'gate-executive-save',
          });
          if (r && r.ok) {
            const chosenAud = audSelect.value === 'public_groups' ? '仅公开群' : '全部外部通道';
            await reloadExec(`已下发（${chosenAud}下一轮遵循）`);
          } else {
            msgEl.textContent = `下发失败：${String((r && r.error) || 'request_failed')}`;
          }
        } catch (err) {
          msgEl.textContent = `下发失败：${String((err && err.message) || err)}`;
        } finally {
          saveBtn.disabled = !online;
        }
      });
      exBtnRow.appendChild(saveBtn);

      const clearBtn = ui.el('button', 'tool-btn', '清空');
      clearBtn.type = 'button';
      clearBtn.disabled = !online || !ex;
      clearBtn.addEventListener('click', async () => {
        clearBtn.disabled = true;
        try {
          const r = await postWithWriteGate(ctx, {
            pluginId: PLUGIN_ID,
            family: 'safety-supervisor',
            action: 'executive-update',
            url: '/api/gate/executive',
            body: { clear: true },
            lockKey: 'gate-executive-clear',
          });
          if (r && r.ok) await reloadExec('已清空统一口径');
          else msgEl.textContent = `清空失败：${String((r && r.error) || 'request_failed')}`;
        } catch (err) {
          msgEl.textContent = `清空失败：${String((err && err.message) || err)}`;
        } finally {
          clearBtn.disabled = !online;
        }
      });
      exBtnRow.appendChild(clearBtn);
      exBtnRow.appendChild(msgEl);
      sbExecutive.body.appendChild(exBtnRow);

      const cmHeader = ui.el('div', 'block-sub', '跨通道承诺与进行中事项（私聊条目绝不泄入公开群）：');
      cmHeader.style.marginTop = '10px';
      sbExecutive.body.appendChild(cmHeader);

      const cmAddRow = ui.el('div', 'tlx-chip-row');
      cmAddRow.style.display = 'flex';
      cmAddRow.style.gap = '6px';
      cmAddRow.style.marginTop = '4px';
      const cmInput = ui.el('input', 'tool-input');
      cmInput.type = 'text';
      cmInput.placeholder = '新增承诺/事项（如：晚点发群链接）';
      cmInput.style.flex = '1 1 160px';
      cmInput.disabled = !online;
      const cmAud = ui.el('select', 'tool-input');
      const cmPub = ui.el('option', '', '公开');
      cmPub.value = 'public';
      const cmPriv = ui.el('option', '', '仅私聊');
      cmPriv.value = 'owner_private';
      cmAud.appendChild(cmPub);
      cmAud.appendChild(cmPriv);
      cmAud.disabled = !online;
      const cmAddBtn = ui.el('button', 'tool-btn', '记下');
      cmAddBtn.type = 'button';
      cmAddBtn.disabled = !online;
      cmAddBtn.addEventListener('click', async () => {
        const text = String(cmInput.value || '').trim();
        if (!text) return;
        cmAddBtn.disabled = true;
        try {
          const r = await postWithWriteGate(ctx, {
            pluginId: PLUGIN_ID,
            family: 'safety-supervisor',
            action: 'commitment-update',
            url: '/api/gate/commitments',
            body: { action: 'add', text, audience: cmAud.value === 'public' ? 'public' : 'owner_private' },
            lockKey: 'gate-commitment-add',
          });
          if (r && r.ok) await reloadExec('已记入跨通道承诺账本');
          else msgEl.textContent = `记录失败：${String((r && r.error) || 'request_failed')}`;
        } catch (err) {
          msgEl.textContent = `记录失败：${String((err && err.message) || err)}`;
        } finally {
          cmAddBtn.disabled = !online;
        }
      });
      cmAddRow.appendChild(cmInput);
      cmAddRow.appendChild(cmAud);
      cmAddRow.appendChild(cmAddBtn);
      sbExecutive.body.appendChild(cmAddRow);

      const cms = online && Array.isArray(snap.commitments) ? snap.commitments : [];
      if (cms.length === 0) {
        const empty = ui.el('div', 'block-sub', '暂无进行中承诺');
        empty.style.marginTop = '6px';
        sbExecutive.body.appendChild(empty);
      } else {
        for (const c of cms.slice(0, 8)) {
          const cRow = ui.el('div', 'block-sub');
          cRow.style.display = 'flex';
          cRow.style.justifyContent = 'space-between';
          cRow.style.alignItems = 'center';
          cRow.style.gap = '8px';
          cRow.style.marginTop = '4px';
          const tag = c.audience === 'public' ? '公开' : c.audience === 'room' ? `房:${c.sourceRoomKey || ''}` : '私聊';
          cRow.appendChild(ui.el('span', '', `[${tag}] ${String(c.text || '')}`));
          const doneBtn = ui.el('button', 'tool-btn', '已完成');
          doneBtn.type = 'button';
          doneBtn.addEventListener('click', async () => {
            doneBtn.disabled = true;
            try {
              const r = await postWithWriteGate(ctx, {
                pluginId: PLUGIN_ID,
                family: 'safety-supervisor',
                action: 'commitment-update',
                url: '/api/gate/commitments',
                body: { action: 'done', id: String(c.id || '') },
                lockKey: `gate-cm-done-${c.id || ''}`,
              });
              if (r && r.ok) await reloadExec('已标记完成');
            } catch (err) {
              msgEl.textContent = `操作失败：${String((err && err.message) || err)}`;
            } finally {
              doneBtn.disabled = false;
            }
          });
          cRow.appendChild(doneBtn);
          sbExecutive.body.appendChild(cRow);
        }
      }
    };

    try {
      const execJson = await ctx.api.get('/api/gate/executive');
      paintExecutive(execJson, '');
    } catch (err) {
      sbExecutive.body.appendChild(ui.el('div', 'block-sub', `统一意识加载失败：${String((err && err.message) || err)}`));
    }

    try {
      const discResp = await fetch('/api/gate/discovery', { cache: 'no-store' });
      const discJson = discResp.ok ? await discResp.json() : null;
      paintDiscovery(discJson, '');
    } catch (err) {
      sbDiscovery.body.appendChild(ui.el('div', 'block-sub', `发现状态加载失败：${String((err && err.message) || err)}`));
    }

    const safetyBodies = {
      root,
      overview: sbOverview.body,
      events: sbEvents.body,
      proposals: sbProposals.body,
    };
    let initialSafetySig = '';
    try {
      const snap = await fetchSafetySnapshot(ctx);
      initialSafetySig = safetySignature(snap);
      paintSafetySnapshot(ctx, ui, safetyBodies, snap, '', PENDING_PAGE_SIZE);
    } catch (err) {
      sbOverview.body.appendChild(ui.el('div', 'block-sub', `监管加载失败：${String(err?.message || err)}`));
    }

    root.__gateState = {
      sig: gateSignature(g),
      refs: { ...rootRefs, rows },
      safetyBodies,
      safetySig: initialSafetySig,
      safetySeq: 0,
      safetyInFlight: false,
      pendingLimit: PENDING_PAGE_SIZE,
      lastFeedback: '',
    };
    return root;
  },

  async update(ctx, host) {
    if (!host || !(host instanceof Element)) return;
    const st = host.__gateState;
    if (!st) return;
    const ui = ctx.ui;

    const refreshSafety = async () => {
      if (!st.safetyBodies || st.safetyInFlight) return;
      st.safetyInFlight = true;
      const seq = (st.safetySeq || 0) + 1;
      st.safetySeq = seq;
      try {
        const snap = await fetchSafetySnapshot(ctx);
        if (seq !== st.safetySeq || !host.isConnected) return;
        const nextSig = safetySignature(snap);
        if (nextSig !== st.safetySig) {
          st.safetySig = nextSig;
          paintSafetySnapshot(ctx, ui, st.safetyBodies, snap, st.lastFeedback || '', st.pendingLimit || PENDING_PAGE_SIZE);
        }
      } catch (err) {
        console.warn('[gate/safety-supervisor] update failed:', err);
      } finally {
        st.safetyInFlight = false;
      }
    };

    const g = await fetchGate(ctx);
    const sig = gateSignature(g);
    if (st.sig !== sig) {
      const refs = st.refs;
      if (refs && refs.rows && refs.rows.size > 0) {
        if (!isOnline(g)) {
          refs.rows.forEach((rowRef, key) => {
            if (!rowRef || !rowRef.row || !rowRef.row.isConnected) return;
            const def = ALL_GATES.find((d) => d.key === key);
            if (def) applyRow(rowRef, def, {}, {});
          });
          if (refs.noteBox) renderNotes(ui, refs.noteBox, g);
        } else {
          const ag = g.actionGate;
          const bridge = g.bridge || {};
          if (refs.noteBox) renderNotes(ui, refs.noteBox, g);
          refs.rows.forEach((rowRef, key) => {
            if (!rowRef || !rowRef.row || !rowRef.row.isConnected) return;
            const def = ALL_GATES.find((d) => d.key === key);
            if (def) applyRow(rowRef, def, ag, bridge);
          });
          /* 全锁按钮文案跟随当前 lockAll 读回态：已全封 → 解锁全部，否则 → 一键全封。 */
          const lockRowRef = refs.rows.get('lockAll');
          if (refs.lockBtn && lockRowRef) {
            const locked = lockRowRef.sw.getAttribute('aria-checked') === 'true';
            refs.lockBtn.textContent = locked ? '解锁全部' : '一键全封';
          }
        }
      }
      st.sig = sig;
    }

    /* DDD-02：无论动作闸签名是否变化（包括缺桥/配置损坏的 offline 态），独立刷新监管事件与提案。 */
    await refreshSafety();
  },
};
