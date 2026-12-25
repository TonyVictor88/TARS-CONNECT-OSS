/**
 * overview · 总览（P1 前端契约 §3）
 * 数据取自核心轮询接口 ctx.data.overview / ctx.data.plugins；本页不发额外请求。
 * 三态：在线有数据 / 本机接口离线 / 服务列表为空。
 * 占比刻度条：插件启用比（enabled/total）、服务健康比（ok/total）；进度变化只换
 * .cell 的 is-on（由 _shared/micro-motion 的 VU_ATTACK/RELEASE 弹簧快起慢落驱动）
 * 与 .meter-val 文本，不重建整条。
 * update(ctx, host)：5 秒轮询增量；签名未变则 DOM 零变化。
 *
 * §22 页面分块：根容器 .blocks；「服务概览 / 探测明细 / 功能开关」三个 .block，
 * 块头 .block-head + .block-title，块体 .block-body；服务表走 .readout 读数板。
 *
 * 动作按钮（契约 v1.3 §2.1）：本页不等价于写页面 —— manifest.actions 为空数组，
 * 页内不造任何按钮。DSH 入口是纯外链（a）；未配置只显示原因文案，不画禁用假按钮。
 * 服务启停按钮由 _shared/service-control 提供（独立模块，不在本文件声明）。
 */

'use strict';

import { buildServiceControlBlock, SERVICE_ORDER, modeOf } from '../_shared/service-control.js';
import { resolveAgentName } from '../_shared/agent-name.js';
import { buildMeter } from '../_shared/readout.js';
import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';
import { createPollGuard } from '../_shared/poll-guard.js';

/** vivian 服务的 profile id（id 是标识，不是显示名；显示名真源走后端 agentName）。 */
const VIVIAN_PROFILE_ID = 'vivian';

/** overview 的 services 不下发 mode 时的常驻服务兜底名；只用于判定健康比颜色。 */
const RESIDENT_FALLBACK_IDS = new Set(['tars', 'bridge', 'snowluma']);

/* R-F6：DOM 引用按页实例隔离——state 挂在 render 返回的 root 上，update 从 host 取回；
   不用模块级变量长期持有节点，切页后旧节点随 #page-body 脱离文档并被回收。 */

/* O-1：降级记录。st 为空安全返回；diagLog 上限 20 条，diagCount 累计；console 判空后再 warn。
   不再写注释型空 catch：任何捕获到的异常都经此留痕。 */
function noteDegrade(st, scope, err) {
  if (!st) return;
  st.diagLog = Array.isArray(st.diagLog) ? st.diagLog : [];
  const raw = err && (err.message != null ? err.message : String(err));
  const message = raw == null || raw === '' ? 'unknown degrade' : String(raw);
  st.diagLog.push({ at: Date.now(), scope, message });
  if (st.diagLog.length > 20) st.diagLog.splice(0, st.diagLog.length - 20);
  st.diagCount = (Number(st.diagCount) || 0) + 1;
  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn('[overview] ' + scope + ': ' + message);
  }
}

function stateClass(name) {
  if (name === 'ok') return 'state-ok';
  if (name === 'reloading') return 'state-degraded';
  if (name === 'degraded') return 'state-degraded';
  if (name === 'down') return 'state-down';
  return 'state-unknown';
}

function stateText(name) {
  if (name === 'ok') return '正常';
  if (name === 'reloading') return '重载中';
  if (name === 'degraded') return '降级';
  if (name === 'down') return '不可达';
  return '未知';
}

function timeOnly(s) {
  if (!s || typeof s !== 'string') return '';
  const m = s.match(/(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : '';
}

/* readout 读数板（按页实例隔离，不持模块级节点）：替代壳层 ui.table/infoTable。
   cols: [{cls, label}]，cls ∈ led/name/addr/lat/http/time/state/risk；
   rows: 二维数组，单元格为字符串/数字/Node。 */
function readoutBoard(ui, cols, rows, head) {
  const wrap = ui.el('div', 'readout-wrap');
  const board = ui.el('div', 'readout');
  if (head) {
    const h = ui.el('div', 'readout-head');
    cols.forEach((c) => h.appendChild(ui.el('span', 'ro-' + c.cls, c.label || '')));
    board.appendChild(h);
  }
  (rows || []).forEach((r) => {
    const row = ui.el('div', 'readout-row');
    cols.forEach((c, i) => {
      const cell = ui.el('span', 'ro-' + c.cls);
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

/* §22 区块构件：返回 { block, head, actions, body }；标题反相灯块在左，操作位在右。 */
function makeBlock(ui, root, title, { actions } = {}) {
  const block = ui.el('div', 'block');
  const head = ui.el('div', 'block-head');
  head.appendChild(ui.el('div', 'block-title', title));
  const actBox = ui.el('div', 'block-actions');
  if (actions) actions.forEach((a) => actBox.appendChild(a));
  head.appendChild(actBox);
  const body = ui.el('div', 'block-body');
  block.appendChild(head);
  block.appendChild(body);
  root.appendChild(block);
  return { block, head, actions: actBox, body };
}

function serviceAddress(svc) {
  if (svc && svc.host && svc.port) return svc.host + ':' + svc.port;
  return '';
}

function serviceLatency(svc) {
  /* down 的耗时是连接被拒时间，不冒充延迟：down 一律 —，其余状态才显 ms。 */
  if (!svc || svc.state === 'down') return '—';
  if (svc.latencyMs != null) return String(svc.latencyMs) + ' ms';
  return '—';
}

function serviceHttp(svc) {
  if (svc && svc.http != null) return String(svc.http);
  return '';
}

/* 与服务控制块共用同一份排序（service-control 导出），两块顺序完全一致，不各写一份。 */
function orderedSvc(services) {
  const rank = new Map(SERVICE_ORDER.map((id, i) => [id, i]));
  return [...(services || [])].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id) : SERVICE_ORDER.length;
    const rb = rank.has(b.id) ? rank.get(b.id) : SERVICE_ORDER.length;
    return ra - rb;
  });
}

/** 严重性分档阈值：常驻/插件坏占比过半才判红；口径按占比，不按"有没有"。 */
const BAD_RATIO = 0.5;

/** 通用分档：插件启用比用；入参 total/down/degraded。reason 沿用原文案格式（不带 /total 重复）。 */
function severityOf(total, down, degraded) {
  if (!total) return { state: 'ok', reason: '' };
  if (down / total >= BAD_RATIO) return { state: 'err', reason: 'down ' + down };
  if (down > 0) return { state: 'warn', reason: 'down ' + down };
  if (degraded > 0) return { state: 'warn', reason: 'degraded ' + degraded };
  return { state: 'ok', reason: '' };
}

/**
 * 从 /api/overview 的 services 提取 vivian 行：优先 id='vivian'，退回 dsh-web。
 * 该载荷不下发 agentName；显示名仍由 resolveAgentName 走 bot.nickname → profile id。
 * 找不到返回 null（调用方按未知处理，不再另发 /api/vivian/status）。
 */
function resolveVivianFromOverview(services) {
  const list = Array.isArray(services) ? services : [];
  const svc = list.find((s) => s && s.id === 'vivian') || list.find((s) => s && s.id === 'dsh-web');
  if (!svc) return null;
  const agentName = typeof svc.agentName === 'string' && svc.agentName.trim() ? svc.agentName.trim() : null;
  return { ok: true, running: svc.state !== 'down', state: svc.state, agentName };
}

/**
 * 服务健康比颜色：只统计常驻服务；按需（monitor）/外部四项停着不参与判色。
 * 文案分母仍是全部（summary），只换颜色判定口径。首帧与 update 必须走同一个函数。
 * overview 的 services 不带 mode 时，按 RESIDENT_FALLBACK_IDS 识别常驻；
 * 两套识别都为空才退回 summary 全局分档，绝不让 down>0 恒绿。
 */
function healthSeverity(services, summary) {
  const list = Array.isArray(services) ? services : [];
  const byMode = list.filter((s) => modeOf(s) === 'resident');
  const resident = byMode.length > 0
    ? byMode
    : list.filter((s) => s && RESIDENT_FALLBACK_IDS.has(s.id));
  const residentDown = resident.filter((s) => s.state === 'down');
  const denom = resident.length || 0;
  const down = summary.down || 0;
  const degraded = summary.degraded || 0;
  if (denom && residentDown.length / denom >= BAD_RATIO) return { state: 'err', reason: 'down ' + down };
  if (residentDown.length > 0) return { state: 'warn', reason: 'down ' + down };
  if (!denom) return severityOf(summary.total || 0, down, degraded);
  if (degraded > 0) return { state: 'warn', reason: 'degraded ' + degraded };
  return { state: 'ok', reason: '' };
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

/* ---------- 机器人 · VIVIAN 块（只读 · GET /api/system/bot） ----------
   端点未上线时整块降级「等待后端字段」；上线后自动切真源。字段缺失显 —，不编造；
   不另造第二套 fallback 常量。块级 upsert：行/单元格引用复用，uptimeMs、lastRecvAt、
   lastSendAt、unread 数值每轮必变，只就地改文本，不进结构签名。 */

/** 在线状态四档判档：online===false 不可达；online===true 且 DSH 未就绪或会话暂停 → 降级；否则正常；缺失未知。 */
function botVerdict(bot) {
  if (!bot || bot.online == null) return { cls: 'state-unknown', text: stateText('unknown') };
  if (bot.online === false) return { cls: 'state-down', text: stateText('down') };
  if (bot.dshReady === false || bot.paused === true) return { cls: 'state-degraded', text: stateText('degraded') };
  return { cls: 'state-ok', text: stateText('ok') };
}

function botYesNo(v) { return v === true ? '是' : v === false ? '否' : '—'; }
/** 私聊允许：真数组 → N 个；布尔 → 是/否；其他（含 null/空串）→ —。 */
function botAllowed(v) {
  if (Array.isArray(v)) return v.length + ' 个';
  if (v === true) return '是';
  if (v === false) return '否';
  return '—';
}
function botGroups(b) { return Array.isArray(b.groups) ? b.groups.length : null; }

/** 运行时长：null / 空串 / 非有限数 → —；只有真的 >=0 数字才格式化；0 显 0秒。 */
function fmtUptime(ms) {
  if (ms == null || ms === '') return '—';
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  const s = Math.floor(n / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d > 0) return d + '天 ' + h + '时';
  if (h > 0) return h + '时 ' + m + '分';
  if (m > 0) return m + '分 ' + sec + '秒';
  return sec + '秒';
}

/** epoch 毫秒 → HH:MM:SS；空 / 非法 → —。 */
function fmtTs(ms) {
  if (ms == null || ms === '') return '—';
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (x) => String(x).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function botUnreadKeys(b) {
  const u = b && b.unread;
  return u && typeof u === 'object' ? Object.keys(u).sort() : [];
}
function botUnreadTotal(b) {
  const u = b && b.unread;
  if (!u || typeof u !== 'object') return 0;
  return Object.values(u).reduce((acc, n) => acc + (Number(n) || 0), 0);
}

/** 展示名：后端预设 agentName → bot.nickname → profile id；不写死显示名。 */
function botName(bot, agentStatus) {
  return resolveAgentName(agentStatus, bot && bot.nickname, VIVIAN_PROFILE_ID);
}

/** 收起态摘要：在线 · DSH 就绪 · 未读 N · 群 N；缺失段显 —。 */
function botMeta(bot) {
  const online = bot.online == null ? '—' : bot.online ? '在线' : '离线';
  const dsh = bot.dshReady === true ? '就绪' : bot.dshReady === false ? '未就绪' : '—';
  const groups = botGroups(bot) == null ? '—' : botGroups(bot);
  return online + ' · DSH ' + dsh + ' · 未读 ' + botUnreadTotal(bot) + ' · 群 ' + groups;
}

/** 结构签名：只留结构性字段；易变值（运行时长/收发时间/未读数）不参与重建判定。 */
function botSignature(b) {
  return [
    b.nickname ?? '', b.online ?? '', b.dshReady ?? '',
    b.paused ?? '', b.roleMode ?? '', botGroups(b) ?? '', botAllowed(b.privateAllowed), b.pid ?? '',
    botUnreadKeys(b).join(','),
  ].join('~');
}

/** 明细行声明（展开区）：label + 取值；volatile=true 的值每轮必变，复用行只改文本。 */
const BOT_FIELD_ROWS = [
  { key: 'dshReady', label: 'DSH 就绪', val: (b) => botYesNo(b.dshReady) },
  { key: 'paused', label: '会话暂停', val: (b) => (b.paused === true ? '已暂停' : b.paused === false ? '运行中' : '—') },
  { key: 'groups', label: '白名单群', val: (b) => (botGroups(b) == null ? '—' : botGroups(b) + ' 个') },
  { key: 'privateAllowed', label: '私聊', val: (b) => botAllowed(b.privateAllowed) },
  { key: 'pid', label: '进程 PID', val: (b) => (b.pid == null ? '—' : String(b.pid)) },
  { key: 'uptimeMs', label: '运行时长', val: (b) => fmtUptime(b.uptimeMs), volatile: true },
  { key: 'lastRecvAt', label: '最近收到', val: (b) => fmtTs(b.lastRecvAt), volatile: true },
  { key: 'lastSendAt', label: '最近发送', val: (b) => fmtTs(b.lastSendAt), volatile: true },
];

/** 折叠状态：默认永远收起，仅在当前页面加载期内记忆切换态；同时清掉遗留的 localStorage 持久化。 */
let botExpandedMem = false;
function botExpandedStored() {
  try {
    localStorage.removeItem('tars.bot.expanded');
  } catch (err) {
    /* 私密模式 / 存储被禁：不留注释型空 catch，经 noteDegrade 留痕；此处在 state 建立前，st 传空安全返回。 */
    noteDegrade(null, 'local-storage-expanded', err);
  }
  return botExpandedMem;
}
function botExpandedSave(open) {
  botExpandedMem = !!open;
}

/** 应用折叠态：只切 detail.hidden / 箭头 / aria-expanded，不重建 DOM；不写服务端。 */
function applyBotExpand(state, open) {
  state.botExpanded = open;
  const s = state.botSummary;
  if (!s) return;
  s.detail.hidden = !open;
  s.caretEl.textContent = open ? '▾' : '▸';
  s.summary.setAttribute('aria-expanded', open ? 'true' : 'false');
  botExpandedSave(open);
}

/** 首次建板：收起态一行摘要 + 展开区明细；引用存入页实例 state，后续轮询复用。 */
function renderBotBoard(ui, state, bot) {
  const body = state.botBody;
  body.replaceChildren();
  state.botRows.clear();
  state.botUnread.clear();

  /* 收起态一行：状态点 + 名称 + 状态词 + 紧凑摘要 + 展开指示；整行 ARIA button（不用 button 元素）。 */
  const summary = ui.el('div', 'bot-summary');
  summary.setAttribute('role', 'button');
  summary.setAttribute('tabindex', '0');
  const ledWrap = ui.el('span', 'ro-led');
  const ledDot = ui.el('span', 'led');
  ledWrap.appendChild(ledDot);
  const nameEl = ui.el('span', 'bot-summary-name');
  const stateEl = ui.el('span', 'bot-summary-state');
  const metaEl = ui.el('span', 'bot-summary-meta');
  const caretEl = ui.el('span', 'bot-summary-caret');
  summary.appendChild(ledWrap);
  summary.appendChild(nameEl);
  summary.appendChild(stateEl);
  summary.appendChild(metaEl);
  summary.appendChild(caretEl);
  body.appendChild(summary);

  const toggle = () => applyBotExpand(state, !state.botExpanded);
  summary.addEventListener('click', toggle);
  summary.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(); }
  });

  /* 展开区：角色行 + 明细行 + 未读容器；折叠时 hidden，不销毁、不重建。 */
  const detail = ui.el('div', 'bot-detail');
  const roleRow = ui.el('div', 'readout-row');
  roleRow.appendChild(ui.el('span', 'ro-name', '角色'));
  const roleEl = ui.el('span', 'ro-addr');
  roleRow.appendChild(roleEl);
  detail.appendChild(roleRow);

  const board = ui.el('div', 'readout');
  BOT_FIELD_ROWS.forEach((f) => {
    const row = ui.el('div', 'readout-row');
    row.appendChild(ui.el('span', 'ro-name', f.label));
    const value = ui.el('span', 'ro-addr');
    row.appendChild(value);
    board.appendChild(row);
    state.botRows.set(f.key, { row, value });
  });
  detail.appendChild(board);

  const unreadBox = ui.el('div', 'readout-wrap');
  const unreadBoard = ui.el('div', 'readout');
  unreadBox.appendChild(unreadBoard);
  detail.appendChild(unreadBox);
  body.appendChild(detail);

  state.botSummary = { summary, led: ledDot, nameEl, stateEl, metaEl, caretEl, detail };
  state.botHead = { led: ledDot, nameEl, roleEl };
  state.botUnreadBox = unreadBoard;

  applyBotExpand(state, !!state.botExpanded);
}

/** 机器人块刷新：无数据走等待态；有数据按签名决定是否重建骨架，其余就地改文本。 */
function refreshBot(ui, state, botRes) {
  const body = state.botBody;
  // 首帧 root 尚未挂进文档，body.isConnected 仍为 false；此时允许在脱离文档的子树上先挂占位/骨架，
  // 父级入文档后一并可见。isConnected 只用于判定既有骨架是否已被移除（脱离则重建），不作不渲染闸门。
  if (!body) return;
  const live = botRes && typeof botRes === 'object' && botRes.ok !== false;
  const bot = live ? botRes : null;

  if (!bot) {
    if (state.botLive !== false) {
      body.replaceChildren();
      body.appendChild(ui.emptyState('等待后端字段', '/api/system/bot', '接口接入后此处展示机器人的在线状态、DSH 就绪、会话与未读。'));
      state.botLive = false;
      state.botRows.clear();
      state.botUnread.clear();
      state.botSummary = null;
    }
    return;
  }

  const sig = botSignature(bot);
  const skeletonGone = state.botSummary && !state.botSummary.summary.isConnected;
  if (state.botLive !== true || sig !== state.botLastSig || skeletonGone) {
    renderBotBoard(ui, state, bot);
    state.botLive = true;
    state.botLastSig = sig;
  }

  const st = botVerdict(bot);
  const s = state.botSummary;
  s.led.className = 'led ' + st.cls + ((st.cls === 'state-ok' || st.cls === 'state-degraded') ? ' is-lit' : '');
  s.nameEl.textContent = botName(bot, state.vivianStatus);
  s.stateEl.textContent = st.text;
  s.metaEl.textContent = botMeta(bot);
  if (state.botHead && state.botHead.roleEl) {
    state.botHead.roleEl.textContent = bot.roleMode != null && bot.roleMode !== '' ? String(bot.roleMode) : '—';
  }

  BOT_FIELD_ROWS.forEach((f) => {
    const ref = state.botRows.get(f.key);
    if (ref) ref.value.textContent = f.val(bot);
  });

  const unread = bot.unread && typeof bot.unread === 'object' ? bot.unread : {};
  const keys = Object.keys(unread).sort();
  const present = new Set();
  keys.forEach((k) => {
    present.add(k);
    let ref = state.botUnread.get(k);
    if (!ref) {
      const row = ui.el('div', 'readout-row');
      const nameEl = ui.el('span', 'ro-name', k);
      const valEl = ui.el('span', 'ro-http');
      row.appendChild(nameEl);
      row.appendChild(valEl);
      state.botUnreadBox.appendChild(row);
      ref = { row, nameEl, valEl };
      state.botUnread.set(k, ref);
    }
    ref.nameEl.textContent = k;
    const n = unread[k];
    ref.valEl.textContent = (n == null ? '—' : String(n)) + ' 条未读';
  });
  [...state.botUnread.entries()].forEach(([k, ref]) => {
    if (!present.has(k)) { ref.row.remove(); state.botUnread.delete(k); }
  });
}

const SVC_COLS = [
  { cls: 'led', label: '' },
  { cls: 'name', label: '服务' },
  { cls: 'addr', label: '地址' },
  { cls: 'lat', label: '延迟' },
  { cls: 'http', label: 'HTTP' },
  { cls: 'time', label: '探测' },
];

const FEAT_COLS = [
  { cls: 'name', label: '功能' },
  { cls: 'risk', label: '风险' },
  { cls: 'addr', label: '阶段' },
  { cls: 'state', label: '状态' },
];

const FALLBACK_COLS = [
  { cls: 'name', label: '功能' },
  { cls: 'addr', label: '取值' },
];

/* DSH Web 入口：URL 由 /api/overview 在 dsh-web 服务上随附（指向本仓 DSH 运行面，当前 3220）。
   有 URL 就是一个纯外链（a，不是按钮、不触发写动作）；未配置时只给一行原因说明，
   不画「点了没反应」的假按钮 —— 动作按钮一律由 manifest.actions[] 声明、宿主渲染。 */
function buildDshEntry(ui, services) {
  const dsh = services && services.find((s) => s && s.id === 'dsh-web');
  const box = ui.el('div', 'action-row');
  if (!dsh) return box;
  if (dsh.openUrl) {
    const a = ui.el('a', 'tool-btn', '打开 DSH');
    a.href = dsh.openUrl;
    a.target = '_blank';
    a.rel = 'noopener';
    box.appendChild(a);
  } else {
    const hint = ui.el('span', 'block-sub', 'DSH 入口未配置');
    hint.title = dsh.openDisabledReason || '未配置 dsh web URL';
    box.appendChild(hint);
  }
  return box;
}

/* ---------- A 精密读数（KPI + 刻度条 + 延迟读数） & C 现场操作（Entity-First 信息中枢链路） ---------- */

const CHAIN_DEFS = [
  { id: 'snowluma', label: 'SnowLuma', role: '协议运行时', match: (s) => s.id === 'snowluma' || /snowluma/i.test(s.label || '') },
  { id: 'qq-bridge', label: 'QQ 桥 Adapter', role: '协议适配器', match: (s) => s.id === 'qq-bridge' || (s.id === 'bridge') || (/bridge|qq\s*桥/i.test((s.id || '') + ' ' + (s.label || '')) && !/dsh/i.test(s.id || '')) },
  {
    id: 'entity-hub',
    label: '信息中枢',
    role: 'Entity-First Hub',
    synthetic: true,
    match: () => false,
  },
  { id: 'dsh-web', label: 'DSH 主脑', role: '主脑运行面', match: (s) => s.id === 'dsh-web' || (/dsh/i.test((s.id || '') + ' ' + (s.label || '')) && !/tts|voice|语音/i.test((s.id || '') + ' ' + (s.label || ''))) },
  { id: 'tts', label: '语音合成', role: '外部执行器', match: (s) => s.id === 'tts' || /breeze|tts/i.test((s.id || '') + ' ' + (s.label || '')) },
];

function summarizeUpstreamPlugins(pl) {
  const items = pl && Array.isArray(pl.items) ? pl.items : [];
  let total = 0;
  let manual = 0;
  let verifiedZip = 0;
  let externalManaged = 0;
  items.forEach((it) => {
    if (!it || !it.upstream) return;
    total += 1;
    const pol = it.updatePolicy || 'manual';
    if (pol === 'external_managed') externalManaged += 1;
    else if (pol === 'verified_zip') verifiedZip += 1;
    else manual += 1;
  });
  return { total, manual, verifiedZip, externalManaged };
}

function formatUpstreamSummary(pl) {
  if (!pl || !Array.isArray(pl.items)) return '上游组件与更新策略：等待插件清单加载';
  const s = summarizeUpstreamPlugins(pl);
  return '上游组件：' + s.total + ' 个（手动核对 ' + s.manual + ' / 受控ZIP ' + s.verifiedZip + ' / 外部托管 ' + s.externalManaged + '）';
}

function toneClassOf(state) {
  if (state === 'err' || state === 'down') return 'state-down';
  if (state === 'warn' || state === 'degraded') return 'state-degraded';
  return 'state-ok';
}

function strokeVarOf(svcState) {
  if (svcState === 'down') return 'var(--bad)';
  if (svcState === 'degraded') return 'var(--warn)';
  if (svcState === 'ok') return 'var(--led)';
  return 'var(--fg-3)';
}

function pad2(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v < 10 && v >= 0 ? '0' + v : String(v);
}

function buildPrecisionDeck(ui, state, summary, services, plSum) {
  const deck = ui.el('div', 'ov-precision-deck');
  deck.style.display = 'grid';
  deck.style.gridTemplateColumns = 'repeat(auto-fit, minmax(240px, 1fr))';
  deck.style.gap = '20px';
  deck.style.alignItems = 'stretch';

  const makeCounterCard = (label) => {
    const card = ui.el('div', 'kpi-card');
    card.style.justifyContent = 'space-between';
    card.style.gap = '10px';
    const lbl = ui.el('div', 'kpi-label', label);
    const numWrap = ui.el('div', 'kpi-num');
    numWrap.style.display = 'flex';
    numWrap.style.alignItems = 'baseline';
    numWrap.style.gap = '6px';
    const big = ui.el('span', '', '—');
    const den = ui.el('span', '', '/ —');
    den.style.fontSize = '0.45em';
    den.style.color = 'var(--fg-3)';
    den.style.textShadow = 'none';
    numWrap.appendChild(big);
    numWrap.appendChild(den);
    const meterSlot = ui.el('div', '');
    card.appendChild(lbl);
    card.appendChild(numWrap);
    card.appendChild(meterSlot);
    return { card, big, den, meterSlot };
  };

  const svcCard = makeCounterCard('服务正常');
  const plCard = makeCounterCard('插件启用');

  const latCard = ui.el('div', 'kpi-card');
  latCard.style.justifyContent = 'space-between';
  latCard.style.gap = '10px';
  latCard.appendChild(ui.el('div', 'kpi-label', '响应延迟'));
  const latRows = ui.el('div', 'readout');
  latCard.appendChild(latRows);

  deck.appendChild(svcCard.card);
  deck.appendChild(plCard.card);
  deck.appendChild(latCard);

  state.precision = { svcCard, plCard, latRows };
  updatePrecisionDeck(ui, state, summary, services, plSum);
  return deck;
}

function updatePrecisionDeck(ui, state, summary, services, plSum) {
  const p = state.precision;
  if (!p) return;
  const hSev = healthSeverity(services, summary);
  p.svcCard.card.className = 'kpi-card ' + toneClassOf(hSev.state);
  p.svcCard.big.textContent = pad2(summary.ok || 0);
  p.svcCard.den.textContent = '/ ' + pad2(summary.total || 0);
  if (state.meters.health && state.meters.health.row && state.meters.health.row.parentElement === p.svcCard.meterSlot) {
    applyMeter(state.meters.health, ratioPct(summary.ok || 0, summary.total || 0), summary.ok || 0, summary.total || 0, state.meters.health.unit, hSev.state, hSev.reason);
  } else {
    state.meters.health = buildMeter(ui, {
      label: '健康', pct: ratioPct(summary.ok || 0, summary.total || 0),
      num: summary.ok || 0, den: summary.total || 0, tone: hSev.state, reason: hSev.reason,
    });
    state.meters.health.row.style.flexWrap = 'wrap';
    if (state.meters.health.row.firstElementChild) {
      state.meters.health.row.firstElementChild.style.whiteSpace = 'nowrap';
      state.meters.health.row.firstElementChild.style.flex = '0 0 auto';
    }
    p.svcCard.meterSlot.replaceChildren(state.meters.health.row);
  }

  if (plSum && plSum.total != null) {
    const pBroken = plSum.broken || 0;
    const pSev = severityOf(plSum.total, pBroken, 0);
    const pReason = pBroken > 0 ? 'broken ' + pBroken : '';
    p.plCard.card.className = 'kpi-card ' + toneClassOf(pSev.state);
    p.plCard.big.textContent = pad2(plSum.enabled || 0);
    p.plCard.den.textContent = '/ ' + pad2(plSum.total || 0);
    if (state.meters.plugin && state.meters.plugin.row && state.meters.plugin.row.parentElement === p.plCard.meterSlot) {
      applyMeter(state.meters.plugin, ratioPct(plSum.enabled || 0, plSum.total), plSum.enabled || 0, plSum.total, state.meters.plugin.unit, pSev.state, pReason);
    } else {
      state.meters.plugin = buildMeter(ui, {
        label: '启用', pct: ratioPct(plSum.enabled || 0, plSum.total),
        num: plSum.enabled || 0, den: plSum.total, tone: pSev.state, reason: pReason,
      });
      state.meters.plugin.row.style.flexWrap = 'wrap';
      if (state.meters.plugin.row.firstElementChild) {
        state.meters.plugin.row.firstElementChild.style.whiteSpace = 'nowrap';
        state.meters.plugin.row.firstElementChild.style.flex = '0 0 auto';
      }
      p.plCard.meterSlot.replaceChildren(state.meters.plugin.row);
    }
  } else {
    p.plCard.big.textContent = '—';
    p.plCard.den.textContent = '/ —';
  }

  const responding = orderedSvc(services).filter((s) => s && s.latencyMs != null && Number.isFinite(Number(s.latencyMs)));
  p.latRows.replaceChildren();
  if (responding.length) {
    const picks = responding.slice(0, 3);
    picks.forEach((s) => {
      const row = ui.el('div', 'readout-row');
      const name = String(s.label || s.id).replace(/（.*?）/g, '').trim();
      row.appendChild(ui.el('span', 'ro-name', name));
      row.appendChild(ui.el('span', 'ro-lat', Math.round(Number(s.latencyMs)) + ' ms'));
      p.latRows.appendChild(row);
    });
  } else {
    const row = ui.el('div', 'readout-row');
    row.appendChild(ui.el('span', 'ro-name', '状态'));
    row.appendChild(ui.el('span', 'ro-lat', '—'));
    p.latRows.appendChild(row);
  }
}

function formatHubDetail(hub) {
  if (!hub || hub.ok === false) return 'server/core/entity-bridge.ts · 薄规则核（仅身份键/准入/路由，不承载协议细节）';
  const rc = hub.routingCounts || {};
  const parts = [
    'server/core/entity-bridge.ts',
    '策略 rev ' + (hub.policyRev != null ? hub.policyRev : 1),
    '待审发现 ' + (hub.pendingDiscoveries || 0),
    '有效授权 ' + (hub.activeGrants || 0),
    '活跃节点 ' + (hub.activeAdapters || 0),
    '分流(0跳/1跳/规划/拒) ' + (rc.zeroHop || 0) + '/' + (rc.singleDomain || 0) + '/' + (rc.superAgentPlan || 0) + '/' + (rc.denied || 0),
    hub.killSwitchActive ? '急停激活' : '急停未触发',
  ];
  return parts.join(' · ');
}

function resolveChainNodes(services, hubStatus) {
  return CHAIN_DEFS.map((def, idx) => {
    if (def.synthetic) {
      const tarsSvc = services.find((s) => s && s.id === 'tars') || null;
      const hubState = hubStatus && hubStatus.killSwitchActive
        ? 'degraded'
        : (tarsSvc ? (tarsSvc.state || 'ok') : 'ok');
      return {
        key: def.id,
        step: '0' + (idx + 1),
        label: def.label,
        role: def.role,
        svc: {
          id: 'entity-hub',
          label: def.label,
          state: hubState,
          host: (tarsSvc && tarsSvc.host) || '127.0.0.1',
          port: (tarsSvc && tarsSvc.port) || 3210,
          latencyMs: tarsSvc ? tarsSvc.latencyMs : null,
          detail: formatHubDetail(hubStatus),
        },
        state: hubState,
      };
    }
    const svc = services.find((s) => s && def.match(s)) || null;
    return {
      key: def.id,
      step: '0' + (idx + 1),
      label: (svc && (svc.label || svc.id)) || def.label,
      role: def.role,
      svc,
      state: svc ? (svc.state || 'unknown') : 'missing',
    };
  });
}

function renderChainTopology(ui, state, services) {
  const host = state.chainBox;
  if (!host) return;
  const nodes = resolveChainNodes(services, state.hubStatus);
  if (!state.selectedChainKey || !nodes.some((n) => n.key === state.selectedChainKey)) {
    const broken = nodes.find((n) => n.state === 'down' || n.state === 'degraded');
    state.selectedChainKey = (broken || nodes.find((n) => n.key === 'entity-hub') || nodes[0]).key;
  }

  const layout = ui.el('div', '');
  layout.style.display = 'flex';
  layout.style.flexDirection = 'column';
  layout.style.gap = '12px';

  const flow = ui.el('div', '');
  flow.style.display = 'flex';
  flow.style.alignItems = 'center';
  flow.style.gap = '8px';
  flow.style.flexWrap = 'wrap';

  nodes.forEach((n, idx) => {
    if (idx > 0) {
      const arrow = ui.el('span', 'block-sub', '→');
      arrow.style.color = strokeVarOf(n.state);
      flow.appendChild(arrow);
    }
    const card = ui.el('div', 'tool-btn');
    if (n.key === state.selectedChainKey) card.classList.add('is-active');
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.style.height = 'auto';
    card.style.padding = '8px 12px';
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.alignItems = 'flex-start';
    card.style.gap = '4px';
    card.style.minWidth = '118px';
    const top = ui.el('div', '');
    top.style.display = 'flex';
    top.style.alignItems = 'center';
    top.style.gap = '6px';
    const led = ui.el('span', 'led ' + stateClass(n.svc ? n.svc.state : 'down'));
    top.appendChild(led);
    top.appendChild(ui.el('span', '', n.label));
    const sub = ui.el('span', '', n.step + ' · ' + n.role + ' · ' + (n.svc ? stateText(n.svc.state) : '未接入'));
    sub.style.fontSize = '11px';
    sub.style.opacity = '0.8';
    card.appendChild(top);
    card.appendChild(sub);
    const pick = () => {
      state.selectedChainKey = n.key;
      renderChainTopology(ui, state, state.lastServices || services);
    };
    card.addEventListener('click', pick);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
    });
    flow.appendChild(card);
  });

  const sel = nodes.find((n) => n.key === state.selectedChainKey) || nodes[0];
  const detail = ui.el('div', 'readout');
  const rows = [
    ['节点', sel.label],
    ['角色', sel.role || '—'],
    ['状态', sel.svc ? stateText(sel.svc.state) : '未接入'],
    ['地址', sel.svc ? serviceAddress(sel.svc) : '—'],
    ['延迟', sel.svc ? serviceLatency(sel.svc) : '—'],
    ['详情', (sel.svc && sel.svc.detail) || '—'],
  ];
  rows.forEach(([k, v]) => {
    const r = ui.el('div', 'readout-row');
    const keyEl = ui.el('span', 'ro-name', k);
    keyEl.style.flex = '0 0 64px';
    const val = ui.el('span', 'ro-addr', String(v));
    val.style.flex = '1 1 auto';
    val.style.whiteSpace = 'normal';
    val.style.wordBreak = 'break-word';
    val.title = String(v);
    r.appendChild(keyEl);
    r.appendChild(val);
    detail.appendChild(r);
  });

  layout.appendChild(flow);
  layout.appendChild(detail);
  host.replaceChildren(layout);
}

function buildKpis(ui, summary) {
  return [
    ui.kpiCard(summary.ok, '正常', 'state-ok'),
    ui.kpiCard(summary.degraded, '降级', 'state-degraded'),
    ui.kpiCard(summary.down, '不可达', 'state-down'),
    ui.kpiCard(summary.total, '合计'),
  ];
}

/**
 * 探测明细按 id upsert：行与单元格引用复用，延迟/时间/状态就地改文本，不 replaceChildren 整块重建；
 * 消失的行才移除。rowRefs 由页实例 state 持有（Map），切页随节点回收。
 */
function upsertServices(ui, box, services, rowRefs) {
  let wrap = box.querySelector('.readout-wrap');
  if (!wrap) {
    wrap = ui.el('div', 'readout-wrap');
    const board = ui.el('div', 'readout');
    const head = ui.el('div', 'readout-head');
    SVC_COLS.forEach((c) => head.appendChild(ui.el('span', 'ro-' + c.cls, c.label || '')));
    board.appendChild(head);
    wrap.appendChild(board);
    box.appendChild(wrap);
  }
  const board = wrap.querySelector('.readout');
  const present = new Set();
  orderedSvc(services).forEach((svc) => {
    present.add(svc.id);
    let ref = rowRefs.get(svc.id);
    if (!ref) {
      const row = ui.el('div', 'readout-row');
      const cells = {};
      SVC_COLS.forEach((c) => {
        const cell = ui.el('span', 'ro-' + c.cls);
        row.appendChild(cell);
        cells[c.cls] = cell;
      });
      board.appendChild(row);
      ref = { row, cells };
      rowRefs.set(svc.id, ref);
    }
    ref.cells.led.className = 'led ' + stateClass(svc.state);
    ref.cells.name.textContent = (svc && (svc.label || svc.id)) || '';
    ref.cells.name.title = (svc && svc.detail) || '';
    ref.cells.addr.textContent = serviceAddress(svc);
    ref.cells.lat.textContent = serviceLatency(svc);
    ref.cells.http.textContent = serviceHttp(svc);
    ref.cells.time.textContent = timeOnly(svc && svc.lastProbe);
  });
  [...rowRefs.entries()].forEach(([id, ref]) => {
    if (!present.has(id)) { ref.row.remove(); rowRefs.delete(id); }
  });
}

function serviceSignature(services) {
  /* 只取结构性字段（id/state/地址/http）；延迟与探测时间每轮都跳，不参与重建判定，
     行引用保留、就地更新文本，避免整表 replaceChildren 来回横跳。 */
  return orderedSvc(services)
    .map((svc) => [
      svc && svc.id,
      svc && svc.state,
      serviceAddress(svc),
      serviceHttp(svc),
    ].join('~'))
    .join('|');
}

/* ---------- 字符刻度进度条（10 格 8×12，gap 1px） ---------- */

function ratioPct(num, den) {
  if (!den || den <= 0) return 0;
  const pct = Math.round((Number(num) / Number(den)) * 100);
  return Math.max(0, Math.min(100, pct));
}

function applyMeter(meter, pct, num, den, unit, state, reason, immediate) {
  let text = pct + '% · ' + num + ' / ' + den + (unit ? ' ' + unit : '');
  if (reason) text += ' · ' + reason;
  meter.setValue(pct, text, state);
}

/* ---------- O-2 探测降级横幅 ---------- */

/** 把探测失败翻译成人话：err 优先；其次回包 error / status；兜底通用串。 */
function translateProbeError(res, err) {
  if (err) return (err && err.message != null) ? String(err.message) : String(err);
  if (res && typeof res === 'object') {
    if (res.error != null) return String(res.error);
    if (res.status != null) return 'HTTP ' + res.status;
  }
  return '探测无响应';
}

/** 失败 / 早退分支前挂横幅；st 或横幅未建安全返回。 */
function probeBanner(st, res, err) {
  if (!st || !st.banner) return;
  const level = err || !res || res.ok === false ? 'bad' : 'warn';
  st.banner.show(level, '探测失败（数据可能过期）：' + translateProbeError(res, err));
  noteDegrade(st, 'probe', err || res);
}

/** 正常返回时清横幅。 */
function clearBanner(st) {
  if (st && st.banner) st.banner.hide();
}

/**
 * 顶部降级红条：三态 info / warn / bad；颜色只走 CSS 变量 --led / --warn / --bad，
 * 底 --surface，边框 1px solid currentColor，字号 12px，挂 data-wf="frame"。
 * 8 秒自清；带「重试」与「×」；文本只进 textContent，超 160 字截断、全文放 title。
 */
function createBanner() {
  const el = document.createElement('div');
  el.dataset.wf = 'frame';
  el.style.display = 'flex';
  el.style.alignItems = 'center';
  el.style.gap = '8px';
  el.style.padding = '6px 10px';
  el.style.background = 'var(--surface)';
  el.style.border = '1px solid currentColor';
  el.style.fontSize = '12px';

  const msg = document.createElement('span');
  msg.style.flex = '1';
  msg.style.minWidth = '0';
  msg.style.overflow = 'hidden';
  msg.style.textOverflow = 'ellipsis';
  msg.style.whiteSpace = 'nowrap';
  el.appendChild(msg);

  const retryEl = document.createElement('button');
  retryEl.type = 'button';
  retryEl.textContent = '重试';
  const closeEl = document.createElement('button');
  closeEl.type = 'button';
  closeEl.textContent = '×';
  el.appendChild(retryEl);
  el.appendChild(closeEl);

  let timer = null;
  let visible = false;

  const levelColor = (level) => (level === 'bad' ? 'var(--bad)' : level === 'warn' ? 'var(--warn)' : 'var(--led)');
  function clearTimer() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
  }
  function hide() {
    visible = false;
    clearTimer();
    el.remove();
  }
  function show(level, text) {
    visible = true;
    el.style.color = levelColor(level);
    const full = String(text || '探测失败（数据可能过期）');
    msg.textContent = full.length > 160 ? full.slice(0, 160) + '…' : full;
    msg.title = full;
    clearTimer();
    timer = setTimeout(hide, 8000);
  }
  closeEl.addEventListener('click', hide);
  return { el, msg, retryEl, closeEl, show, hide, get visible() { return visible; } };
}

/* ---------- O-3 核心服务判定 + 批量重启二次确认 ---------- */

/* 核心服务判定关键字：gateway / bridge / main / 核心 / 网关 / 主服务；
 * 取 svc 的 id / name / slug / label 做大小写不敏感包含匹配。
 * 判定仅用于本页批量重启二次确认的风险口径；行级写动作层未落，需 _shared 后续卡接管。 */
const CORE_SERVICE_KEYWORDS = ['gateway', 'bridge', 'main', '核心', '网关', '主服务'];
function isCoreService(svc) {
  if (!svc || typeof svc !== 'object') return false;
  const fields = [svc.id, svc.name, svc.slug, svc.label]
    .filter((x) => typeof x === 'string' && x !== '')
    .map((x) => x.toLowerCase());
  return CORE_SERVICE_KEYWORDS.some((kw) => fields.some((f) => f.includes(kw.toLowerCase())));
}

/**
 * 批量按钮捕获阶段委托：.bulk-actions 内文案含「重启」的按钮才命中，找不到安全 no-op。
 * gate 惰性创建并缓存到 WeakMap，不对同一按钮重复创建；createInlineConfirm 自己已挂 click
 * 监听，本层绝不重复加第二个监听，也不用 arm() 的返回值做判定。
 * 未 armed ⇒ 拦截首点并 arm；已 armed ⇒ 放行，gate 自身监听 reset 并触发 onClick，
 * 原 service-control 监听执行真实动作，只一次。返回 detach 供卸载时摘监听。
 */
function attachBulkConfirm(root, state) {
  const gates = new WeakMap();
  function onCapture(e) {
    const target = e && e.target;
    if (!target || typeof target.closest !== 'function') return;
    const btn = target.closest('.bulk-actions button');
    if (!btn) return;
    if (!/重启/.test(btn.textContent || '')) return;
    let gate = gates.get(btn);
    if (!gate) {
      gate = createInlineConfirm(btn, { confirmText: '再点确认批量重启', ttlMs: 3000 });
      gates.set(btn, gate);
      gate.onClick(() => { if (state.pulser) state.pulser.trigger(); });
    }
    if (gate.armed) return;
    e.preventDefault();
    e.stopPropagation();
    gate.arm();
  }
  root.addEventListener('click', onCapture, true);
  return () => root.removeEventListener('click', onCapture, true);
}

/* ---------- O-4 收敛脉冲 ---------- */

/**
 * 1.5s 收敛脉冲：task 只读 GET /api/system/bot；连续 2 次结果一致（JSON 序列化比较）
 * 或跑满 6 次（9 秒）后自动 stop。后台跳过 / root 断开自停 / inflight 互斥 / 切回前台补刷
 * 均由 createPollGuard 负责，本层不另写 setInterval，也不自己判 document.hidden。
 */
function createConvergencePulser(ctx, st) {
  const MAX_RUNS = 6;
  let lastSig = null;
  let runs = 0;
  const guard = createPollGuard({
    root: st.root,
    intervalMs: 1500,
    task: async () => {
      let res = null;
      try {
        res = await ctx.api.get('/api/system/bot');
      } catch (err) {
        noteDegrade(st, 'convergence-pulse', err);
        return;
      }
      runs += 1;
      const sig = JSON.stringify(res == null ? null : res);
      if (lastSig != null && sig === lastSig) { guard.stop(); return; }
      lastSig = sig;
      if (runs >= MAX_RUNS) guard.stop();
    },
    onError: (err) => noteDegrade(st, 'convergence-pulse', err),
  });
  return {
    start: () => guard.start(),
    stop: () => guard.stop(),
    trigger: () => { guard.start(); void guard.trigger(); },
  };
}

/* ---------- O-5 预置写通道 ---------- */

/**
 * 写闸薄封装：补默认 pluginId='overview'、lockKey 前缀 overview:、timeoutMs 默认 15000；
 * 失败把 error 归一成非空字符串。本页按钮在 _shared，行级写动作待后续卡接管。
 * 内部签 token / 锁 / 按钮 disabled 与文案恢复都由 postWithWriteGate 负责，本层不自签 token。
 */
async function ovWriteViaGate(ctx, opts = {}) {
  const lockKey = 'overview:' + (opts.lockKey || opts.action || opts.family || 'write');
  const res = await postWithWriteGate(ctx, {
    pluginId: opts.pluginId || 'overview',
    family: opts.family,
    action: opts.action,
    url: opts.url,
    method: opts.method,
    body: opts.body,
    buttonEl: opts.buttonEl,
    lockKey,
    timeoutMs: Number(opts.timeoutMs) || 15000,
    busyText: opts.busyText,
    signal: opts.signal,
  });
  const ok = !!(res && res.ok);
  const error = ok ? null : ((res && res.error) ? String(res.error) : '操作失败');
  return { ok, status: res ? res.status : 0, data: res ? res.data : null, error };
}

export default {
  stage: 'now',
  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks');
    const state = { kpiBox: null, svcBox: null, dshBox: null, meterBox: null, featBox: null, meters: { plugin: null, health: null }, lastSig: '', svcRows: new Map(), botBody: null, botRows: new Map(), botUnread: new Map(), botHead: null, botSummary: null, botUnreadBox: null, botLastSig: '', botLive: null, vivianStatus: null, botExpanded: botExpandedStored(), root, banner: null, pulser: null, detachBulk: null, diagLog: [], diagCount: 0, hubStatus: null };
    root.__overviewState = state;

    /* O-2：横幅挂根节点最顶部；O-4：收敛脉冲器；O-3：批量重启二次确认捕获委托。
       卸载摘监听由 detachBulk 持有；轮询脉冲在 root 脱离文档后由 poll-guard 自停。 */
    state.banner = createBanner();
    root.prepend(state.banner.el);
    state.pulser = createConvergencePulser(ctx, state);
    state.detachBulk = attachBulkConfirm(root, state);
    state.banner.retryEl.addEventListener('click', () => { if (state.pulser) state.pulser.trigger(); });

    const ov = ctx.data && ctx.data.overview;

    if (!ov) {
      root.appendChild(ui.emptyState('本机接口暂不可用', '', '本机概览接口未接入，接入后此处展示各服务的状态、地址与探测结果。'));
      return root;
    }

    const summary = ov.summary || { ok: 0, degraded: 0, down: 0, total: 0 };
    if (typeof ctx.setSub === 'function' && ov.summary && Number.isFinite(Number(ov.summary.total))) {
      ctx.setSub('全局状态 · ' + summary.total + ' 项服务');
    }

    /* 块 1：精密读数总览（A 方案排版：服务正常 + 插件启用 + 响应延迟折线，严格沿用既有发光色令牌） */
    const services = Array.isArray(ov.services) ? ov.services : [];
    const pl = ctx.data && ctx.data.plugins;
    const plSum = pl && pl.summary;
    state.lastServices = services;
    const overviewBlock = makeBlock(ui, root, '运行总览');
    overviewBlock.body.appendChild(buildPrecisionDeck(ui, state, summary, services, plSum));
    state.kpiBox = overviewBlock.body;

    /* 轻量体检摘要入口：单次只读离线报告，完整卡片收口在「引导、帮助与契约 → 体检与修复」 */
    const docRow = ui.el('div', '');
    docRow.style.display = 'flex';
    docRow.style.flexWrap = 'wrap';
    docRow.style.alignItems = 'center';
    docRow.style.justifyContent = 'space-between';
    docRow.style.gap = '8px';
    docRow.style.marginTop = '10px';
    docRow.style.paddingTop = '8px';
    docRow.style.borderTop = '1px solid var(--line)';
    const docText = ui.el('span', 'setting-hint', '环境体检：加载中（默认纯离线静态核对）');
    const docGo = ui.el('span', 'tool-btn', '查看与修复');
    docGo.setAttribute('role', 'button');
    docGo.tabIndex = 0;
    const goDoctor = () => {
      try {
        if (typeof location !== 'undefined') location.hash = '#help/doctor';
      } catch (err) {
        noteDegrade(state, 'doctor-nav', err);
      }
    };
    docGo.addEventListener('click', goDoctor);
    docGo.addEventListener('keydown', (e) => {
      if (e && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); goDoctor(); }
    });
    docRow.appendChild(docText);
    docRow.appendChild(docGo);
    overviewBlock.body.appendChild(docRow);
    void (async () => {
      try {
        const rep = await ctx.api.get('/api/doctor/report');
        if (rep && rep.ok !== false && rep.summary) {
          const ds = rep.summary;
          docText.textContent = '环境体检：阻断 ' + ds.fail + ' / 提示 ' + ds.warn + ' / 正常 ' + ds.ok + '（纯离线静态核对）';
          docText.style.color = ds.fail > 0 ? 'var(--err)' : (ds.warn > 0 ? 'var(--warn)' : 'var(--ok)');
        } else {
          docText.textContent = '环境体检：暂不可用';
        }
      } catch (err) {
        noteDegrade(state, 'doctor-summary', err);
        docText.textContent = '环境体检：暂不可用';
      }
    })();

    /* 轻量上游来源与分层更新策略摘要（直接复用 ctx.data.plugins，零额外轮询） */
    const upRow = ui.el('div', '');
    upRow.style.display = 'flex';
    upRow.style.flexWrap = 'wrap';
    upRow.style.alignItems = 'center';
    upRow.style.justifyContent = 'space-between';
    upRow.style.gap = '8px';
    upRow.style.marginTop = '8px';
    upRow.style.paddingTop = '8px';
    upRow.style.borderTop = '1px solid var(--line)';
    const upText = ui.el('span', 'setting-hint', formatUpstreamSummary(pl));
    state.upstreamText = upText;
    const upGo = ui.el('span', 'tool-btn', '插件市场');
    upGo.setAttribute('role', 'button');
    upGo.tabIndex = 0;
    const goMarket = () => {
      try {
        if (typeof location !== 'undefined') location.hash = '#marketplace';
      } catch (err) {
        noteDegrade(state, 'market-nav', err);
      }
    };
    upGo.addEventListener('click', goMarket);
    upGo.addEventListener('keydown', (e) => {
      if (e && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); goMarket(); }
    });
    upRow.appendChild(upText);
    upRow.appendChild(upGo);
    overviewBlock.body.appendChild(upRow);

    /* 块 1a：消息链路（Entity-First 拓扑：适配器 → 信息中枢 → 主脑 → 执行器） */
    const chainBlock = makeBlock(ui, root, '消息链路（适配器 → 信息中枢）');
    state.chainBox = ui.el('div');
    chainBlock.body.appendChild(state.chainBox);
    renderChainTopology(ui, state, services);
    void (async () => {
      try {
        const hs = await ctx.api.get('/api/hub/status');
        if (hs && hs.ok !== false) {
          state.hubStatus = hs;
          if (state.chainBox && state.chainBox.isConnected) {
            renderChainTopology(ui, state, state.lastServices || services);
          }
        }
      } catch (err) {
        noteDegrade(state, 'hub-status', err);
      }
    })();

    /* 块 1b：机器人块（只读；独立拉 /api/system/bot；vivian 行复用上面 /api/overview 的 services，不再打 /api/vivian/status）。
       探测失败 / 异常先挂横幅（不改原有降级渲染逻辑）；正常返回清横幅。 */
    let botRes = null;
    try {
      botRes = await ctx.api.get('/api/system/bot');
      if (!botRes || botRes.ok === false) probeBanner(state, botRes, null);
      else clearBanner(state);
    } catch (err) {
      probeBanner(state, null, err);
    }
    const vivianRes = resolveVivianFromOverview(services);
    state.vivianStatus = vivianRes;
    const botTitle = `机器人 · ${resolveAgentName(vivianRes, botRes && botRes.nickname, VIVIAN_PROFILE_ID)}`;
    const botBlock = makeBlock(ui, root, botTitle);
    state.botBody = botBlock.body;
    refreshBot(ui, state, botRes);

    /* 块 2：服务控制（受控四服务启停 + 只读四行，与设置页共用同一个 renderer；首屏可见） */
    buildServiceControlBlock(ctx, root);

    /* 块 3：探测明细（服务 readout；DSH 入口挂块头右侧操作位） */
    state.dshBox = buildDshEntry(ui, services);
    const svcBlock = makeBlock(ui, root, '探测明细', { actions: [state.dshBox] });
    state.svcBox = ui.el('div');
    if (services.length) {
      upsertServices(ui, state.svcBox, services, state.svcRows);
    } else {
      state.svcBox.appendChild(ui.emptyState('服务探测未接入', '', '接入后此处列出服务的状态、地址与探测结果。'));
    }
    svcBlock.body.appendChild(state.svcBox);

    /* 块 4：功能开关 */
    const featBlock = makeBlock(ui, root, '功能开关');
    state.featBox = ui.el('div');
    const feat = (ctx.data && ctx.data.features) || ov.features || null;
    const featItems = feat && Array.isArray(feat.items) ? feat.items : [];
    const featSummary = feat && feat.summary ? feat.summary : null;
    const enabledCount = featItems.filter((it) => it && it.enabled === true).length;
    const total = featItems.length || (ov.features && ov.features.total) || (featSummary && featSummary.total) || 0;

    if (featItems.length) {
      const head = ui.el('div', 'block-sub', '开启 ' + enabledCount + ' / ' + total);
      featBlock.block.appendChild(head);
      const rows = featItems.map((it) => {
        const route = it.routes && it.routes[0] ? it.routes[0] : null;
        const stage = route && route.stage ? route.stage : '';
        return [
          it.title || it.id || '',
          it.risk || '—',
          stage,
          it.enabled === true ? '已启用' : '未启用',
        ];
      });
      state.featBox.appendChild(readoutBoard(ui, FEAT_COLS, rows, true));
    } else if (featSummary) {
      const summaryText = (featSummary.enabled != null ? featSummary.enabled : 0) + ' 项启用 / ' + (featSummary.total != null ? featSummary.total : 0) + ' 项';
      state.featBox.appendChild(readoutBoard(ui, FALLBACK_COLS, [['功能开关', summaryText]], true));
    } else {
      state.featBox.appendChild(ui.emptyState('暂无功能开关数据', '', '接入功能开关接口后此处列出可开启的受控功能。'));
    }
    featBlock.body.appendChild(state.featBox);
    featBlock.block.appendChild(ui.el('div', 'block-sub', '数据源 /api/features · 每 5 秒'));

    state.lastSig = sigOf(summary, services, plSum);
    return root;
  },

  async update(ctx, host) {
    const st = host && host.__overviewState;
    if (!host || !st || !st.kpiBox || !st.svcBox) return;
    if (!st.kpiBox.isConnected || !st.svcBox.isConnected) return;

    const ov = ctx.data && ctx.data.overview;
    const services = Array.isArray(ov && ov.services) ? ov.services : [];

    /* 机器人块独立 5s 刷新：就地 upsert，不参与服务签名早退；端点离线时保持等待态。
       探测失败 / 异常先挂横幅；正常返回清横幅。 */
    let botRes = null;
    try {
      botRes = await ctx.api.get('/api/system/bot');
      if (!botRes || botRes.ok === false) probeBanner(st, botRes, null);
      else clearBanner(st);
    } catch (err) {
      probeBanner(st, null, err);
    }
    const vivianRes = resolveVivianFromOverview(services);
    st.vivianStatus = vivianRes;
    refreshBot(ctx.ui, st, botRes);

    if (st.dshBox && st.dshBox.isConnected) {
      const fresh = buildDshEntry(ctx.ui, services);
      st.dshBox.replaceChildren(...fresh.childNodes);
    }

    if (!ov) {
      /* /api/overview 缺失导致静默清空：清空前先挂横幅，避免数据过期被当成空列表。 */
      probeBanner(st, null, new Error('overview_missing'));
      st.kpiBox.replaceChildren();
      st.svcBox.replaceChildren();
      return;
    }
    clearBanner(st);

    const summary = ov.summary || { ok: 0, degraded: 0, down: 0, total: 0 };
    if (typeof ctx.setSub === 'function' && ov.summary && Number.isFinite(Number(ov.summary.total))) {
      ctx.setSub('全局状态 · ' + summary.total + ' 项服务');
    }
    const pl = ctx.data && ctx.data.plugins;
    const plSum = pl && pl.summary;
    st.lastServices = services;

    /* 精密读数与延迟折线每轮刷新，节点复用不跳动。 */
    updatePrecisionDeck(ctx.ui, st, summary, services, plSum);
    if (st.upstreamText && st.upstreamText.isConnected) {
      st.upstreamText.textContent = formatUpstreamSummary(pl);
    }
    try {
      const hs = await ctx.api.get('/api/hub/status');
      if (hs && hs.ok !== false) st.hubStatus = hs;
    } catch (err) {
      noteDegrade(st, 'hub-status', err);
    }
    renderChainTopology(ctx.ui, st, services);

    /* 探测明细按 id 就地 upsert：行与单元格引用复用，延迟/时间/状态只改文本，节点身份不变；
       不依赖结构签名，每轮都刷新文本，不会整表 replaceChildren 来回横跳。 */
    if (services.length) {
      upsertServices(ctx.ui, st.svcBox, services, st.svcRows);
    } else {
      st.svcBox.replaceChildren();
      st.svcBox.appendChild(ctx.ui.emptyState('服务探测未接入', '', '接入后此处列出服务的状态、地址与探测结果。'));
      st.svcRows.clear();
    }

    st.lastSig = sigOf(summary, services, plSum);
  },
};

/* 可测纯函数导出：不破坏上面的 export default。 */
export const __pure = { ovWriteViaGate, isCoreService, translateProbeError, summarizeUpstreamPlugins, formatUpstreamSummary, formatHubDetail };

function sigOf(summary, services, plSum) {
  const plPart = plSum ? (plSum.enabled || 0) + '/' + (plSum.total || 0) : 'na';
  return [
    summary.ok, summary.degraded, summary.down, summary.total,
    serviceSignature(services), plPart,
  ].join('|');
}
