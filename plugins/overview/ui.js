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
      label: def.label || (svc && (svc.label || svc.id)) || def.id,
      role: def.role,
      svc,
      state: svc ? (svc.state || 'unknown') : 'missing',
    };
  });
}

function deriveOverviewHero({ services, summary, plSum, brains, entity, inboxPending, installMode, chatState }) {
  const list = Array.isArray(services) ? services : [];
  // 区分「安装形态（core/full）」、「实际聊天路径（lite/bridge）」与「服务可用性」：
  // core 包不带 QQ 桥或未启用 bridge/snowluma 插件时，绝不误报 FULL 或建议一键拉起 QQ 桥。
  const bridgeInstalled = installMode
    ? installMode === 'full'
    : (list.some((s) => s && (s.id === 'bridge' || s.id === 'qq-bridge' || s.id === 'snowluma'))
      && !isCoreVariantFromPlugins(plSum));
  const mode = bridgeInstalled ? 'full' : 'lite';
  const visibleServices = mode === 'lite'
    ? list.filter((s) => s && s.id !== 'bridge' && s.id !== 'qq-bridge' && s.id !== 'snowluma' && s.id !== 'snowluma-ws')
    : list;
  const residentDown = visibleServices.filter((s) => s && isCoreService(s) && s.state === 'down');
  const degradedList = visibleServices.filter((s) => s && isCoreService(s) && s.state === 'degraded');
  const liteActive = Boolean(chatState && chatState.mode === 'lite' && chatState.brainAvailable === true);

  let verdictState = 'ok';
  let title = '';
  let badge = mode === 'lite' ? 'CORE · LITE 无桥直连' : 'FULL · 完整链路';
  if (!list.length && (!summary || !summary.total)) {
    verdictState = 'down';
    title = '面板后端探测中断 · 只读安全模式';
    badge = 'OFFLINE';
  } else if (chatState && chatState.selectionError) {
    verdictState = 'down';
    title = '大脑选择配置损坏 · 请重新选择大脑';
    badge = mode === 'lite' ? 'CORE · 需重选大脑' : 'FULL · 需重选大脑';
  } else if (mode === 'lite' && !chatState) {
    verdictState = 'degraded';
    title = '正在探测大脑与通道状态…';
    badge = 'CORE · 探测中';
  } else if (mode === 'lite' && chatState.brainAvailable !== true) {
    verdictState = 'degraded';
    title = chatState.liteConfigured === false
      ? '尚未配置对话模型 · 请先完成引导配置'
      : '当前大脑不可用 · 暂无法对话';
    badge = 'CORE · 待配置';
  } else if (liteActive && mode === 'lite') {
    verdictState = 'ok';
    title = 'Lite 无桥直连就绪 · Web 对话与记忆可用';
    badge = 'CORE · LITE 无桥直连';
  } else if (residentDown.length > 0) {
    verdictState = 'degraded';
    const names = residentDown.map((s) => String(s.label || s.id)).slice(0, 2).join('、');
    title = '部分降级 · ' + names + ' 未启动';
    badge = mode === 'lite' ? 'CORE · 降级' : 'FULL · 通道待拉起';
  } else if (degradedList.length > 0) {
    verdictState = 'degraded';
    const names = degradedList.map((s) => String(s.label || s.id)).slice(0, 2).join('、');
    title = '运行中（存在降级：' + names + '）';
  } else if (mode === 'lite') {
    verdictState = 'ok';
    title = 'Lite 无桥直连就绪 · Web 对话与记忆可用';
  } else {
    const okCount = summary && Number.isFinite(Number(summary.ok)) ? Number(summary.ok) : list.filter((s) => s && s.state === 'ok').length;
    const totalCount = summary && Number.isFinite(Number(summary.total)) ? Number(summary.total) : list.length;
    verdictState = 'ok';
    title = '全链路就绪 · ' + okCount + ' / ' + totalCount + ' 项服务在线';
  }

  const dshSvc = visibleServices.find((s) => s && s.id === 'dsh-web');
  const activeBrain = liteActive && chatState?.activeBrainId
    ? String(chatState.activeBrainId) + ' (Lite 直连)'
    : (dshSvc && dshSvc.state === 'ok'
      ? 'DSH SuperAgent (:' + (dshSvc.port || 3220) + ')'
      : (brains && brains.activeBrainId ? String(brains.activeBrainId) + ' (BrainRegistry)' : '未连接主脑'));
  const activeSlot = entity && entity.active && entity.active.slotId
    ? String(entity.active.slotId)
    : 'default';
  const pluginRatio = plSum && plSum.total != null
    ? (plSum.enabled || 0) + ' / ' + plSum.total
    : '—';
  const pendingCount = Number.isFinite(Number(inboxPending)) ? Math.max(0, Number(inboxPending)) : 0;

  const firstDown = residentDown.find((s) => s.id === 'bridge' || s.id === 'snowluma' || s.id === 'dsh-web') || residentDown[0] || null;
  const primaryAction = chatState && chatState.selectionError
    ? { kind: 'nav', hash: '#chat', label: '前往重选大脑' }
    : (mode === 'lite' && chatState && chatState.brainAvailable !== true)
      ? {
        kind: 'nav',
        hash: chatState.liteConfigured === false ? '#help/quick' : '#chat',
        label: chatState.liteConfigured === false ? '打开配置引导' : '检查大脑状态',
      }
      : firstDown
        ? {
          kind: 'heal',
          serviceId: firstDown.id,
          label: '一键拉起缺口（' + String(firstDown.label || firstDown.id).replace(/（.*?）/g, '').trim() + '）',
        }
        : {
          kind: 'nav',
          hash: '#chat',
          label: mode === 'lite' ? '进入 Lite 直聊' : '进入直聊',
        };

  return {
    mode,
    verdictState,
    title,
    badge,
    activeBrain,
    activeSlot,
    pluginRatio,
    pendingCount,
    primaryAction,
    residentDown,
  };
}

function isCoreVariantFromPlugins(plSum) {
  return Boolean(plSum && plSum.hasBridgePlugin === false);
}

function detectInstallMode(pl) {
  if (!pl || !Array.isArray(pl.items)) return null;
  // 413-04: 仅当真正的 QQ 通道插件（bridge / snowluma）已启用时才判定为 full，
  // 第三方非 QQ adapter 插件不应让总览误报或建议一键拉起 QQ 桥。
  const hasQqChannelPlugin = pl.items.some((p) => {
    if (!p || p.enabled === false) return false;
    return p.id === 'bridge' || p.id === 'snowluma';
  });
  return hasQqChannelPlugin ? 'full' : 'core';
}

function buildSvgEl(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  if (attrs) {
    Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, String(v)));
  }
  return node;
}

function distributeColumnY(count, idx) {
  if (count <= 1) return 50;
  if (count === 2) return idx === 0 ? 28 : 72;
  return Number((((idx + 0.5) / count) * 100).toFixed(2));
}

function canonicalMetaForNode(key, pluginId) {
  if (key === 'snowluma') return { navHash: '#snowluma', navLabel: '打开 SnowLuma', svcId: 'snowluma', role: '协议运行时' };
  if (key === 'qq-bridge' || key === 'bridge') return { navHash: '#bridge', navLabel: '打开 QQ 桥', svcId: 'bridge', role: '协议适配器' };
  if (key === 'entity-hub') return { navHash: '#entity', navLabel: '进入实体', svcId: null, role: 'Entity-First Hub' };
  if (key === 'dsh-web' || key === 'vivian') return { navHash: '#vivian', navLabel: '进入 DSH 页', svcId: 'vivian', role: '主脑运行面' };
  if (key === 'tts') return { navHash: '#tts', navLabel: '进入语音页', svcId: 'tts', role: '外部执行器' };
  const pid = pluginId || key;
  return { navHash: '#' + pid, navLabel: '进入页面', svcId: pid, role: '动态插件节点' };
}

function parseEndpointObj(endpoint, fallbackPort) {
  if (typeof endpoint === 'string' && endpoint.trim()) {
    const idx = endpoint.lastIndexOf(':');
    if (idx > 0) {
      return { host: endpoint.slice(0, idx), port: endpoint.slice(idx + 1) };
    }
    return { host: endpoint.trim(), port: fallbackPort || null };
  }
  return { host: '127.0.0.1', port: fallbackPort || null };
}

function resolveOption3Topology(services, hubStatus, brains, installMode, sysServices) {
  const list = Array.isArray(services) ? services : [];
  const svcById = new Map(list.filter((s) => s && s.id).map((s) => [String(s.id), s]));
  const sysList = Array.isArray(sysServices) ? sysServices : [];
  const sysById = new Map();
  sysList.filter(Boolean).forEach((r) => {
    if (r.id) sysById.set(String(r.id), r);
    if (r.ownerPlugin && !sysById.has(String(r.ownerPlugin))) sysById.set(String(r.ownerPlugin), r);
  });
  const baseNodes = resolveChainNodes(list, hubStatus);
  const hubBase = baseNodes.find((n) => n.key === 'entity-hub') || {
    key: 'entity-hub',
    label: '信息中枢',
    role: 'Entity-First Hub',
    svc: { id: 'entity-hub', label: '信息中枢', state: 'ok', host: '127.0.0.1', port: 3210, latencyMs: null, detail: formatHubDetail(hubStatus) },
    state: 'ok',
  };

  // 动态消费 /api/hub/status.adapters（存在非 console 角色时作为权威拓扑真源）
  const rawAdapters = hubStatus && Array.isArray(hubStatus.adapters)
    ? hubStatus.adapters.filter((a) => a && a.id && a.role && a.role !== 'console' && a.role !== 'observer')
    : [];
  const useDynamicAdapters = rawAdapters.length > 0;

  const mapAdapterToNode = (a) => {
    const key = String(a.id);
    const meta = canonicalMetaForNode(key, a.pluginId);
    const liveSvc = svcById.get(key) || (key === 'qq-bridge' ? svcById.get('bridge') : null) || null;
    const sysRow = sysById.get(key) || (a.pluginId ? sysById.get(String(a.pluginId)) : null) || null;
    const ep = parseEndpointObj(a.endpoint, liveSvc && liveSvc.port);
    const liveState = liveSvc && liveSvc.state && liveSvc.state !== 'unknown' ? liveSvc.state : null;
    const sysState = sysRow ? (sysRow.up ? 'ok' : 'down') : null;
    const state = liveState || sysState || (a.state || 'unknown');
    return {
      key,
      label: String(a.label || (liveSvc && liveSvc.label) || (sysRow && sysRow.label) || key),
      role: a.role === 'runtime' ? '协议运行时'
        : (a.role === 'adapter' ? '协议适配器'
          : (a.role === 'brain' ? '主脑运行面' : meta.role)),
      svc: liveSvc || {
        id: key,
        label: String(a.label || (sysRow && sysRow.label) || key),
        state,
        host: ep.host || (sysRow && sysRow.ports && sysRow.ports.length ? '127.0.0.1' : ''),
        port: ep.port || (sysRow && sysRow.ports && sysRow.ports[0]) || null,
        latencyMs: sysRow && Number.isFinite(Number(sysRow.latencyMs)) ? Number(sysRow.latencyMs) : null,
        detail: sysRow
          ? (sysRow.up ? '服务在线（动态探活）' : '服务未启动，可点击下方按钮拉起。')
          : ((a.label || key) + '（动态接入节点）'),
      },
      state,
      navHash: a.navHash || meta.navHash,
      navLabel: meta.navLabel,
      svcId: (sysRow && sysRow.id) || a.pluginId || meta.svcId,
    };
  };

  const runtimes = [];
  const adapters = [];
  const targets = [];

  if (useDynamicAdapters) {
    rawAdapters.forEach((a) => {
      const node = mapAdapterToNode(a);
      if (a.role === 'runtime') runtimes.push(node);
      else if (a.role === 'adapter') adapters.push(node);
      else targets.push(node);
    });
  } else {
    const hasLegacyBridge = installMode
      ? installMode === 'full'
      : list.some((s) => s && (s.id === 'bridge' || s.id === 'qq-bridge' || s.id === 'snowluma'));
    if (hasLegacyBridge) {
      baseNodes.forEach((n) => {
        if (n.key === 'entity-hub') return;
        const meta = canonicalMetaForNode(n.key);
        const enriched = { ...n, navHash: meta.navHash, navLabel: meta.navLabel, svcId: meta.svcId };
        if (n.key === 'snowluma') runtimes.push(enriched);
        else if (n.key === 'qq-bridge') adapters.push(enriched);
        else targets.push(enriched);
      });
    }
  }

  const hasIngress = runtimes.length > 0 || adapters.length > 0;
  const edgeState = (na, nb) => {
    if (!na || !nb) return 'idle';
    if (na.state === 'down' || nb.state === 'down') return 'down';
    if (na.state === 'degraded' || nb.state === 'degraded') return 'degraded';
    if (na.state === 'ok' && nb.state === 'ok') return 'ok';
    return 'idle';
  };

  // Lite / Core 模式：无任何 runtime/adapter 时，自动退化为「控制台宿主 -> 信息中枢 -> BrainRegistry (+ 动态执行器)」
  if (installMode === 'core' || !hasIngress) {
    const tarsSvc = svcById.get('tars') || { id: 'tars', label: '控制台宿主', state: 'ok', host: '127.0.0.1', port: 3210, detail: '本机控制台宿主运行中' };
    const brainId = (brains && brains.activeBrainId) || 'openai-compat';
    const brainCount = (brains && Array.isArray(brains.brains)) ? brains.brains.length : 0;
    const rightCol = [
      {
        key: 'brain-reg',
        label: '主脑引擎',
        role: 'BrainRegistry',
        svc: {
          id: 'brain-reg',
          label: '主脑引擎',
          state: 'ok',
          host: '127.0.0.1',
          port: brainId,
          latencyMs: null,
          detail: '当前激活大脑：' + brainId + (brainCount ? '（已注册 ' + brainCount + ' 个可插拔大脑）' : ''),
        },
        state: 'ok',
        navHash: '#chat',
        navLabel: '前往对话',
        svcId: null,
      },
      ...targets.filter((t) => t.key !== 'brain-reg'),
    ];
    let step = 1;
    const nodes = [
      { key: 'tars', step: String(step++).padStart(2, '0'), label: '控制台宿主', role: 'Web / Lite 入口', svc: tarsSvc, state: tarsSvc.state || 'ok', pos: { x: 14, y: 50 }, navHash: '#chat', navLabel: '打开直聊', svcId: null },
      { ...hubBase, step: String(step++).padStart(2, '0'), pos: { x: 47, y: 50 }, navHash: '#entity', navLabel: '进入实体', svcId: null },
      ...rightCol.map((n, idx) => ({
        ...n,
        step: String(step++).padStart(2, '0'),
        pos: { x: 86, y: distributeColumnY(rightCol.length, idx) },
      })),
    ];
    const edges = [
      { from: 'tars', to: 'entity-hub', state: hubBase.state },
      ...rightCol.map((n) => ({ from: 'entity-hub', to: n.key, state: edgeState(hubBase, n) })),
    ];
    return { mode: 'lite', nodes, edges };
  }

  // Full / 动态多通道模式：按列自动分配 X/Y 坐标与序号，为中枢→执行器预留充足的收束总线间距
  const fourCol = runtimes.length > 0 && adapters.length > 0;
  const colX = fourCol ? { rt: 10, ad: 31, hub: 53.5, tgt: 87.5 } : { rt: 14, ad: 14, hub: 47, tgt: 86 };
  let step = 1;
  const nodes = [];
  const placedRt = runtimes.map((n, idx) => {
    const out = { ...n, step: String(step++).padStart(2, '0'), pos: { x: colX.rt, y: distributeColumnY(runtimes.length, idx) } };
    nodes.push(out);
    return out;
  });
  const placedAd = adapters.map((n, idx) => {
    const out = { ...n, step: String(step++).padStart(2, '0'), pos: { x: colX.ad, y: distributeColumnY(adapters.length, idx) } };
    nodes.push(out);
    return out;
  });
  const placedHub = { ...hubBase, step: String(step++).padStart(2, '0'), pos: { x: colX.hub, y: 50 }, navHash: '#entity', navLabel: '进入实体', svcId: null };
  nodes.push(placedHub);
  const placedTgt = targets.map((n, idx) => {
    const out = { ...n, step: String(step++).padStart(2, '0'), pos: { x: colX.tgt, y: distributeColumnY(targets.length, idx) } };
    nodes.push(out);
    return out;
  });

  const edges = [];
  if (fourCol) {
    placedRt.forEach((rt) => {
      placedAd.forEach((ad) => edges.push({ from: rt.key, to: ad.key, state: edgeState(rt, ad) }));
    });
    placedAd.forEach((ad) => edges.push({ from: ad.key, to: 'entity-hub', state: edgeState(ad, placedHub) }));
  } else {
    [...placedRt, ...placedAd].forEach((n) => edges.push({ from: n.key, to: 'entity-hub', state: edgeState(n, placedHub) }));
  }
  placedTgt.forEach((t) => edges.push({ from: 'entity-hub', to: t.key, state: edgeState(placedHub, t) }));

  return { mode: 'full', nodes, edges };
}

function makeFoldSection(ui, num, title, contentNode) {
  const wrap = ui.el('div', 'ov-fold');
  const head = ui.el('div', 'ov-fold-head');
  head.setAttribute('role', 'button');
  head.tabIndex = 0;
  const titleEl = ui.el('div', 'block-title');
  const numSpan = ui.el('span', 'ov-node-step', num + '  ');
  titleEl.appendChild(numSpan);
  titleEl.appendChild(document.createTextNode(title));
  const pill = ui.el('span', 'help-section-arrow', '展开');
  pill.setAttribute('aria-expanded', 'false');
  head.appendChild(titleEl);
  head.appendChild(pill);

  const body = ui.el('div', 'ov-fold-body');
  body.hidden = true;
  if (contentNode) body.appendChild(contentNode);

  const toggle = () => {
    const open = body.hidden;
    body.hidden = !open;
    pill.textContent = open ? '收起' : '展开';
    pill.setAttribute('aria-expanded', open ? 'true' : 'false');
    head.classList.toggle('is-open', open);
  };
  head.addEventListener('click', toggle);
  head.addEventListener('keydown', (e) => {
    if (e && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); }
  });
  wrap.appendChild(head);
  wrap.appendChild(body);
  return { wrap, body, toggle };
}

function classifyTargetGroup(node) {
  const key = String(node.key || '').toLowerCase();
  const role = String(node.role || '').toLowerCase();
  const label = String(node.label || '').toLowerCase();
  if (role.includes('主脑') || role.includes('brain') || key === 'dsh-web' || key === 'vivian' || key === 'brain-reg') {
    return 'brain';
  }
  if (/^(see|monitor|asr|sensevoice|ocr|camera)$/.test(key) || /监看|态势|sensevoice|视觉|识别|ocr|感知/.test(label)) {
    return 'input';
  }
  return 'output';
}

function groupTopologyTargets(targets) {
  const defs = [
    { id: 'brain', label: '核心大脑', items: [] },
    { id: 'input', label: '感知输入', items: [] },
    { id: 'output', label: '输出执行', items: [] },
  ];
  const byId = new Map(defs.map((d) => [d.id, d]));
  targets.forEach((n) => {
    const gid = classifyTargetGroup(n);
    const bucket = byId.get(gid) || byId.get('output');
    bucket.items.push(n);
  });
  return defs.filter((d) => d.items.length > 0);
}

function formatBrainProvenance(hubStatus) {
  const bc = hubStatus && hubStatus.brainConfig;
  if (!bc || (!bc.provider && !bc.model)) return '';
  const srcLabel = bc.source === 'qq-slash' ? 'QQ 斜杠'
    : (bc.source === 'console' ? '控制台'
      : (bc.source === 'hud' ? '悬浮窗'
        : (bc.source === 'migration' ? '首次迁移' : String(bc.source || 'api'))));
  const actor = bc.actor ? (' (' + bc.actor + ')') : '';
  const effort = bc.reasoningEffort ? (' · ' + bc.reasoningEffort) : '';
  const rev = bc.rev != null ? (' · rev ' + bc.rev) : '';
  return '中枢主脑真源：' + (bc.provider || '—') + '/' + (bc.model || '—') + effort + rev + ' · 最近变更：' + srcLabel + actor;
}

function buildTopoCard(ui, n, state, services, ctx) {
  const btn = ui.el('button', 'ov-node is-flow');
  btn.type = 'button';
  btn.dataset.nodeKey = n.key;
  if (n.key === state.selectedChainKey) btn.classList.add('is-selected');
  if (n.state === 'down') btn.classList.add('is-down');
  else if (n.state === 'degraded') btn.classList.add('is-warn');
  btn.setAttribute('aria-pressed', n.key === state.selectedChainKey ? 'true' : 'false');

  const head = ui.el('div', 'ov-node-head');
  head.appendChild(ui.el('span', 'ov-node-step', n.step));
  head.appendChild(ui.el('span', 'led ' + stateClass(n.svc ? n.svc.state : 'down')));
  btn.appendChild(head);
  btn.appendChild(ui.el('div', 'ov-node-title', n.label));
  const latStr = n.svc && n.svc.latencyMs != null ? (' · ' + Math.round(Number(n.svc.latencyMs)) + 'ms') : '';
  btn.appendChild(ui.el('div', 'ov-node-sub', (n.svc ? stateText(n.svc.state) : '未接入') + latStr));

  btn.addEventListener('click', () => {
    state.selectedChainKey = n.key;
    renderChainTopology(ui, state, state.lastServices || services, ctx);
  });
  return btn;
}

function renderChainTopology(ui, state, services, ctx) {
  const host = state.chainBox;
  if (!host) return;
  if (state._topoResizeObserver) {
    try { state._topoResizeObserver.disconnect(); } catch { /* ignore stale observer */ }
    state._topoResizeObserver = null;
  }
  const topo = resolveOption3Topology(services, state.hubStatus, state.brainsInfo, state.installMode, state.sysServices);
  const { nodes, edges } = topo;
  if (!state.selectedChainKey || !nodes.some((n) => n.key === state.selectedChainKey)) {
    const broken = nodes.find((n) => n.state === 'down' || n.state === 'degraded');
    state.selectedChainKey = (broken || nodes.find((n) => n.key === 'entity-hub') || nodes[0]).key;
  }

  const area = ui.el('div', 'ov-map-area');
  const left = ui.el('div', 'ov-map-left');

  const legend = ui.el('div', 'ov-map-legend');
  const keys = ui.el('div', 'ov-map-keys');
  const kOk = ui.el('span', 'ov-map-key');
  kOk.appendChild(ui.el('i', 'ov-map-key-line'));
  kOk.appendChild(document.createTextNode('链路正常'));
  const kWarn = ui.el('span', 'ov-map-key');
  kWarn.appendChild(ui.el('i', 'ov-map-key-line is-warn'));
  kWarn.appendChild(document.createTextNode('中断 / 待命'));
  keys.appendChild(kOk);
  keys.appendChild(kWarn);
  legend.appendChild(keys);
  legend.appendChild(ui.el('span', 'ov-node-step', topo.mode === 'lite' ? 'LITE 拓扑 · 动态分组视图' : '现场操作拓扑 · 动态分组视图'));
  left.appendChild(legend);

  const wireClsOf = (st) => (st === 'down' ? 'ov-wire is-down' : (st === 'degraded' ? 'ov-wire is-warn' : (st === 'ok' ? 'ov-wire' : 'ov-wire is-idle')));

  // 划分左侧入站链（runtime / adapter）、中枢节点与右侧动态分组
  const hubNode = nodes.find((n) => n.key === 'entity-hub') || nodes[0];
  const hubX = hubNode && hubNode.pos ? hubNode.pos.x : 50;
  const ingressNodes = nodes.filter((n) => n.key !== hubNode.key && (n.pos ? n.pos.x < hubX : false));
  const targetNodes = nodes.filter((n) => n.key !== hubNode.key && (n.pos ? n.pos.x >= hubX : true));
  const targetGroups = groupTopologyTargets(targetNodes);

  // 入站按 X 列分组（如 SnowLuma 列 → QQ 桥 Adapter 列）
  const ingressColsMap = new Map();
  ingressNodes.forEach((n) => {
    const cx = String(n.pos ? n.pos.x : 0);
    const list = ingressColsMap.get(cx) || [];
    list.push(n);
    ingressColsMap.set(cx, list);
  });
  const ingressCols = [...ingressColsMap.entries()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([, list]) => list);

  const stage = ui.el('div', 'ov-topo-stage');
  const svg = buildSvgEl('svg', { class: 'ov-wires', preserveAspectRatio: 'none' });
  stage.appendChild(svg);

  // 1) 左段：入站列 + 信息中枢
  const chainWrap = ui.el('div', 'ov-topo-chain');
  const cardElByKey = new Map();
  ingressCols.forEach((colNodes) => {
    const colEl = ui.el('div', 'ov-topo-col');
    colNodes.forEach((n) => {
      const card = buildTopoCard(ui, n, state, services, ctx);
      cardElByKey.set(n.key, card);
      colEl.appendChild(card);
    });
    chainWrap.appendChild(colEl);
  });
  const hubColEl = ui.el('div', 'ov-topo-col');
  const hubCard = buildTopoCard(ui, hubNode, state, services, ctx);
  cardElByKey.set(hubNode.key, hubCard);
  hubColEl.appendChild(hubCard);
  chainWrap.appendChild(hubColEl);
  stage.appendChild(chainWrap);

  // 2) 中段：收束节点（连接模块）
  const okTotal = targetNodes.filter((n) => n.state === 'ok').length;
  const downTotal = targetNodes.filter((n) => n.state === 'down').length;
  const warnTotal = targetNodes.filter((n) => n.state === 'degraded').length;
  let junctionEl = null;
  if (targetNodes.length > 1) {
    const busWrap = ui.el('div', 'ov-topo-bus');
    const mod = ui.el('div', 'ov-junction is-flow');
    if (okTotal === 0 && downTotal > 0) mod.classList.add('is-down');
    else if (okTotal === 0 && warnTotal > 0) mod.classList.add('is-warn');
    else if (okTotal === 0) mod.classList.add('is-idle');
    const tipParts = ['收束总线 · ' + targetNodes.length + ' 路分发（' + targetGroups.length + ' 组）'];
    if (okTotal) tipParts.push(okTotal + ' 正常');
    if (downTotal) tipParts.push(downTotal + ' 不可达');
    if (warnTotal) tipParts.push(warnTotal + ' 降级');
    mod.title = tipParts.join(' · ');
    mod.setAttribute('aria-label', mod.title);
    mod.appendChild(ui.el('span', 'led ' + (okTotal > 0 ? 'state-ok' : (downTotal > 0 ? 'state-down' : 'state-unknown'))));
    mod.appendChild(ui.el('span', 'ov-junction-count', '×' + targetNodes.length));
    busWrap.appendChild(mod);
    stage.appendChild(busWrap);
    junctionEl = mod;
  }

  // 3) 右段：动态语义分组（核心大脑 / 感知输入 / 输出执行）
  const groupsWrap = ui.el('div', 'ov-topo-groups');
  const groupElList = [];
  targetGroups.forEach((g) => {
    const box = ui.el('div', 'ov-group');
    const gHead = ui.el('div', 'ov-group-head');
    gHead.appendChild(ui.el('span', 'ov-group-title', g.label));
    gHead.appendChild(ui.el('span', 'ov-group-count', String(g.items.length)));
    box.appendChild(gHead);

    const grid = ui.el('div', 'ov-group-grid');
    if (g.items.length === 1) grid.classList.add('is-single');
    g.items.forEach((n) => {
      const card = buildTopoCard(ui, n, state, services, ctx);
      cardElByKey.set(n.key, card);
      grid.appendChild(card);
    });
    box.appendChild(grid);
    groupsWrap.appendChild(box);

    const gOk = g.items.filter((n) => n.state === 'ok').length;
    const gDown = g.items.filter((n) => n.state === 'down').length;
    const gWarn = g.items.filter((n) => n.state === 'degraded').length;
    const gState = gOk > 0 ? 'ok' : (gDown > 0 ? 'down' : (gWarn > 0 ? 'degraded' : 'unknown'));
    groupElList.push({ el: box, state: gState });
  });
  stage.appendChild(groupsWrap);
  left.appendChild(stage);

  // 根据真实渲染坐标绘制 SVG 连线（零魔法百分比、零重叠、任意宽度严丝合缝）
  const drawWires = () => {
    if (!stage.isConnected) return;
    const sRect = stage.getBoundingClientRect();
    if (sRect.width < 10 || sRect.height < 10) return;
    svg.setAttribute('viewBox', '0 0 ' + sRect.width.toFixed(1) + ' ' + sRect.height.toFixed(1));
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    const rel = (el) => {
      const r = el.getBoundingClientRect();
      return {
        left: r.left - sRect.left,
        right: r.right - sRect.left,
        top: r.top - sRect.top,
        bottom: r.bottom - sRect.top,
        cx: r.left - sRect.left + r.width / 2,
        cy: r.top - sRect.top + r.height / 2,
      };
    };

    // 入站直连：仅画终点在 hubNode（含）之前的边
    edges.forEach((e) => {
      if (e.from === hubNode.key) return;
      const aEl = cardElByKey.get(e.from);
      const bEl = cardElByKey.get(e.to);
      if (!aEl || !bEl) return;
      const a = rel(aEl);
      const b = rel(bEl);
      const midX = ((a.right + b.left) / 2).toFixed(1);
      const d = Math.abs(a.cy - b.cy) < 1
        ? 'M ' + a.right.toFixed(1) + ' ' + a.cy.toFixed(1) + ' L ' + b.left.toFixed(1) + ' ' + b.cy.toFixed(1)
        : 'M ' + a.right.toFixed(1) + ' ' + a.cy.toFixed(1) + ' L ' + midX + ' ' + a.cy.toFixed(1) + ' L ' + midX + ' ' + b.cy.toFixed(1) + ' L ' + b.left.toFixed(1) + ' ' + b.cy.toFixed(1);
      svg.appendChild(buildSvgEl('path', { d, class: wireClsOf(e.state) }));
    });

    const hRect = rel(hubCard);
    if (junctionEl && groupElList.length > 0) {
      const jRect = rel(junctionEl);
      const trunkState = okTotal > 0 ? 'ok' : (downTotal > 0 ? 'down' : (warnTotal > 0 ? 'degraded' : 'unknown'));
      // 单干线：信息中枢右侧正中 → 收束节点左侧正中
      svg.appendChild(buildSvgEl('path', {
        d: 'M ' + hRect.right.toFixed(1) + ' ' + hRect.cy.toFixed(1) + ' L ' + jRect.left.toFixed(1) + ' ' + jRect.cy.toFixed(1),
        class: wireClsOf(trunkState),
      }));
      const gRects = groupElList.map((g) => ({ ...g, r: rel(g.el) }));
      const minGroupLeft = Math.min(...gRects.map((g) => g.r.left));
      const spineX = ((jRect.right + minGroupLeft) / 2);
      const spineYs = [jRect.cy, ...gRects.map((g) => g.r.cy)];
      const minY = Math.min(...spineYs);
      const maxY = Math.max(...spineYs);
      // 收束节点右侧短线接入垂直母线
      svg.appendChild(buildSvgEl('path', {
        d: 'M ' + jRect.right.toFixed(1) + ' ' + jRect.cy.toFixed(1) + ' L ' + spineX.toFixed(1) + ' ' + jRect.cy.toFixed(1),
        class: wireClsOf(trunkState),
      }));
      // 单色垂直母线（零实虚重叠）
      const spineCls = okTotal > 0 ? 'ov-wire is-bus' : (downTotal > 0 ? 'ov-wire is-bus-down' : 'ov-wire is-bus-idle');
      svg.appendChild(buildSvgEl('path', {
        d: 'M ' + spineX.toFixed(1) + ' ' + minY.toFixed(1) + ' L ' + spineX.toFixed(1) + ' ' + maxY.toFixed(1),
        class: spineCls,
      }));
      // 按组连接水平支路（仅各组表达自身通断）
      gRects.forEach((g) => {
        svg.appendChild(buildSvgEl('path', {
          d: 'M ' + spineX.toFixed(1) + ' ' + g.r.cy.toFixed(1) + ' L ' + g.r.left.toFixed(1) + ' ' + g.r.cy.toFixed(1),
          class: wireClsOf(g.state),
        }));
      });
    } else if (groupElList.length === 1) {
      const gRect = rel(groupElList[0].el);
      const midX = ((hRect.right + gRect.left) / 2).toFixed(1);
      const d = Math.abs(hRect.cy - gRect.cy) < 1
        ? 'M ' + hRect.right.toFixed(1) + ' ' + hRect.cy.toFixed(1) + ' L ' + gRect.left.toFixed(1) + ' ' + gRect.cy.toFixed(1)
        : 'M ' + hRect.right.toFixed(1) + ' ' + hRect.cy.toFixed(1) + ' L ' + midX + ' ' + hRect.cy.toFixed(1) + ' L ' + midX + ' ' + gRect.cy.toFixed(1) + ' L ' + gRect.left.toFixed(1) + ' ' + gRect.cy.toFixed(1);
      svg.appendChild(buildSvgEl('path', { d, class: wireClsOf(groupElList[0].state) }));
    }
  };

  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(drawWires);
  }
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(drawWires);
      else drawWires();
    });
    ro.observe(stage);
    state._topoResizeObserver = ro;
  }

  const downNodes = nodes.filter((n) => n.state === 'down');
  const foot = ui.el('div', 'ov-map-foot');
  const footMsg = downNodes.length
    ? '链路告警：' + downNodes.map((n) => n.label).join('、') + ' 当前未监听，点选节点可直接拉起'
    : '当前链路各活跃节点运行正常';
  foot.appendChild(ui.el('span', '', footMsg));
  const logBtn = ui.el('button', 'tool-btn', '查看实时日志 →');
  logBtn.type = 'button';
  logBtn.addEventListener('click', () => {
    if (typeof location !== 'undefined') location.hash = '#console';
  });
  foot.appendChild(logBtn);
  left.appendChild(foot);

  // Right: Selected Node Live Inspector (GPT Option 3)
  const sel = nodes.find((n) => n.key === state.selectedChainKey) || nodes[0];
  const insp = ui.el('div', 'ov-inspector');
  const inspHead = ui.el('div', 'ov-insp-head');
  const stRow = ui.el('div', 'ov-hero-head');
  stRow.appendChild(ui.el('span', 'led ' + stateClass(sel.svc ? sel.svc.state : 'down')));
  stRow.appendChild(ui.el('span', 'ov-node-step', sel.step + ' · ' + (sel.svc ? stateText(sel.svc.state) : '未接入')));
  inspHead.appendChild(stRow);
  inspHead.appendChild(ui.el('div', 'ov-insp-title', sel.label));
  inspHead.appendChild(ui.el('div', 'ov-insp-role', sel.role || '—'));
  insp.appendChild(inspHead);

  const metrics = ui.el('div', 'ov-insp-metrics');
  const m1 = ui.el('div', 'ov-insp-metric');
  m1.appendChild(ui.el('span', 'ov-insp-k', '端口 / 标识'));
  m1.appendChild(ui.el('span', 'ov-insp-v', (sel.svc && (serviceAddress(sel.svc) || sel.svc.port)) || '—'));
  const m2 = ui.el('div', 'ov-insp-metric');
  m2.appendChild(ui.el('span', 'ov-insp-k', '响应延迟'));
  m2.appendChild(ui.el('span', 'ov-insp-v', sel.svc ? serviceLatency(sel.svc) : '—'));
  metrics.appendChild(m1);
  metrics.appendChild(m2);
  insp.appendChild(metrics);

  const baseDetailText = (sel.svc && sel.svc.detail) || (sel.state === 'down' ? '端口未监听，可点击下方按钮尝试拉起或查看控制台日志。' : '节点在线。');
  const showProv = sel.key === 'entity-hub' || sel.key === 'dsh-web' || sel.key === 'vivian' || sel.key === 'brain-reg';
  const provLine = showProv ? formatBrainProvenance(state.hubStatus) : '';
  insp.appendChild(ui.el('div', 'ov-insp-detail', provLine ? (baseDetailText + '\n' + provLine) : baseDetailText));

  const actRow = ui.el('div', 'ov-insp-actions');
  const inspNote = ui.el('div', 'ov-insp-detail', '');
  inspNote.style.display = 'none';
  if (sel.svcId && ctx && ctx.api) {
    if (sel.state === 'down' || sel.state === 'unknown') {
      const startBtn = ui.el('button', 'tool-btn is-active', '启动 ' + sel.label);
      startBtn.type = 'button';
      startBtn.addEventListener('click', () => {
        void triggerQuickServiceAction(ctx, state, sel.svcId, 'start', startBtn, inspNote);
      });
      actRow.appendChild(startBtn);
    } else if (sel.state === 'ok') {
      const restartBtn = ui.el('button', 'tool-btn', '重启');
      restartBtn.type = 'button';
      restartBtn.addEventListener('click', () => {
        void triggerQuickServiceAction(ctx, state, sel.svcId, 'restart', restartBtn, inspNote);
      });
      const stopBtn = ui.el('button', 'tool-btn', '停止');
      stopBtn.type = 'button';
      stopBtn.addEventListener('click', () => {
        void triggerQuickServiceAction(ctx, state, sel.svcId, 'stop', stopBtn, inspNote);
      });
      actRow.appendChild(restartBtn);
      actRow.appendChild(stopBtn);
    }
  }
  if (sel.svc && sel.svc.openUrl) {
    const ext = ui.el('a', 'tool-btn', '打开 DSH ↗');
    ext.href = sel.svc.openUrl;
    ext.target = '_blank';
    ext.rel = 'noopener noreferrer';
    actRow.appendChild(ext);
  }
  if (sel.navHash) {
    const goBtn = ui.el('button', 'tool-btn', sel.navLabel || '进入页面');
    goBtn.type = 'button';
    goBtn.addEventListener('click', () => {
      if (typeof location !== 'undefined') location.hash = sel.navHash;
    });
    actRow.appendChild(goBtn);
  }
  insp.appendChild(actRow);
  insp.appendChild(inspNote);

  area.appendChild(left);
  area.appendChild(insp);
  host.replaceChildren(area);
}

async function triggerQuickServiceAction(ctx, state, svcId, actionId, triggerBtn, noteEl) {
  const showNote = (ok, msg) => {
    if (state && (!noteEl || (noteEl.dataset && noteEl.dataset.scope === 'hero'))) {
      state.heroNote = { ok, msg, at: Date.now() };
    }
    if (!noteEl) return;
    noteEl.textContent = msg;
    noteEl.style.display = '';
    noteEl.style.color = ok ? 'var(--ok)' : 'var(--warn)';
  };
  try {
    const res = await ctx.api.get('/api/system/services', { timeoutMs: 4000 });
    const rows = res && Array.isArray(res.services) ? res.services : [];
    if (state) state.sysServices = rows;
    const aliasMap = { 'dsh-web': 'vivian', 'qq-bridge': 'bridge', 'snowluma-ws': 'snowluma' };
    const resolvedId = aliasMap[svcId] || svcId;
    const target = rows.find((r) => r && (r.id === resolvedId || r.ownerPlugin === resolvedId || r.id === svcId || r.ownerPlugin === svcId));
    const act = target && Array.isArray(target.actions)
      ? target.actions.find((a) => a && a.id === actionId)
      : null;
    if (!target || !act || !act.path || !target.ownerPlugin || !target.tokenFamily) {
      showNote(false, '该节点未声明受控 ' + actionId + ' 动作，请在下方「服务控制」或插件页操作。');
      return;
    }
    const labelMap = { start: '启动', stop: '停止', restart: '重启' };
    const lbl = labelMap[actionId] || actionId;
    showNote(true, '正在' + lbl + ' ' + (target.label || target.id) + '…');
    const wr = await postWithWriteGate(ctx, {
      pluginId: target.ownerPlugin,
      family: target.tokenFamily,
      action: target.tokenFamily,
      url: act.path,
      body: act.body && typeof act.body === 'object' ? act.body : {},
      buttonEl: triggerBtn,
      lockKey: 'ov:quick:' + target.id + ':' + actionId,
      timeoutMs: Math.max(45_000, Number(act.timeoutMs) || 45_000),
      busyText: (act.busyLabel || (lbl + '中')) + '…',
    });
    if (wr.ok) {
      showNote(true, (target.label || target.id) + ' 已' + lbl + '。');
      const fresh = await ctx.api.get('/api/system/services', { timeoutMs: 4000 }).catch(() => null);
      if (fresh && Array.isArray(fresh.services) && state) state.sysServices = fresh.services;
      if (state && state.pulser) state.pulser.trigger();
    } else {
      showNote(false, lbl + '失败：' + String((wr.data && (wr.data.detail || wr.data.error)) || wr.error || 'unknown'));
    }
  } catch (err) {
    noteDegrade(state, 'quick-' + actionId, err);
    showNote(false, '执行异常：' + String((err && err.message) || err || 'unknown'));
  }
}

function renderHeroBar(ui, state, ctx, summary, services, plSum) {
  if (!state.heroBox) return;
  const h = deriveOverviewHero({
    services,
    summary,
    plSum,
    brains: state.brainsInfo,
    entity: state.entityInfo,
    inboxPending: state.inboxPending,
    installMode: state.installMode,
    chatState: state.chatState,
  });

  const bar = ui.el('div', 'ov-hero');
  const main = ui.el('div', 'ov-hero-main');
  const head = ui.el('div', 'ov-hero-head');
  head.appendChild(ui.el('span', 'led ' + stateClass(h.verdictState)));
  head.appendChild(ui.el('span', 'ov-hero-title', h.title));
  head.appendChild(ui.el('span', 'ov-hero-badge', h.badge));
  main.appendChild(head);

  const meta = ui.el('div', 'ov-hero-meta');
  const addMeta = (k, v, cls) => {
    const span = ui.el('span', '');
    span.appendChild(document.createTextNode(k + '：'));
    const strong = ui.el('strong', cls || '', v);
    span.appendChild(strong);
    meta.appendChild(span);
  };
  addMeta('主脑', h.activeBrain);
  addMeta('实体槽位', h.activeSlot);
  addMeta('插件启用', h.pluginRatio);
  addMeta('待办审批', h.pendingCount + ' 项', h.pendingCount > 0 ? 'state-degraded' : '');
  main.appendChild(meta);

  const heroNote = ui.el('div', 'setting-hint', '');
  heroNote.dataset.scope = 'hero';
  heroNote.style.marginTop = '4px';
  const freshNote = state.heroNote && (Date.now() - state.heroNote.at < 12_000) ? state.heroNote : null;
  if (freshNote && freshNote.msg) {
    heroNote.textContent = freshNote.msg;
    heroNote.style.display = '';
    heroNote.style.color = freshNote.ok ? 'var(--ok)' : 'var(--warn)';
  } else {
    heroNote.style.display = 'none';
  }
  main.appendChild(heroNote);

  const acts = ui.el('div', 'ov-hero-actions');
  const pBtn = ui.el('button', 'tool-btn is-active', h.primaryAction.label);
  pBtn.type = 'button';
  pBtn.addEventListener('click', () => {
    if (h.primaryAction.kind === 'heal') {
      void triggerQuickServiceAction(ctx, state, h.primaryAction.serviceId, 'start', pBtn, heroNote);
    } else if (typeof location !== 'undefined') {
      location.hash = h.primaryAction.hash || '#chat';
    }
  });
  acts.appendChild(pBtn);

  const gateBtn = ui.el('button', 'tool-btn', '安全与动作闸');
  gateBtn.type = 'button';
  gateBtn.addEventListener('click', () => { if (typeof location !== 'undefined') location.hash = '#gate'; });
  acts.appendChild(gateBtn);

  const refBtn = ui.el('button', 'tool-btn', '刷新探测');
  refBtn.type = 'button';
  refBtn.addEventListener('click', () => { if (state.pulser) state.pulser.trigger(); });
  acts.appendChild(refBtn);

  bar.appendChild(main);
  bar.appendChild(acts);
  state.heroBox.replaceChildren(bar);
}

function renderBotStrip(ui, state, botRes) {
  if (!state.botStripBox) return;
  const strip = ui.el('div', 'ov-bot-strip');
  const left = ui.el('div', 'ov-bot-strip-left');
  const online = Boolean(botRes && botRes.ok !== false && botRes.online !== false && (botRes.nickname || botRes.uin));
  const name = resolveAgentName(state.vivianStatus, botRes && botRes.nickname, VIVIAN_PROFILE_ID);
  left.appendChild(ui.el('span', 'led ' + (online ? 'state-ok' : 'state-unknown')));
  left.appendChild(ui.el('span', 'ov-bot-strip-name', '机器人 · ' + name));
  const uinText = botRes && botRes.uin ? ('QQ ' + String(botRes.uin)) : 'QQ 未连接';
  const liveState = online ? '在线' : (botRes && botRes.ok === false ? '桥离线（只读等待）' : '待命');
  const unreadTotal = botRes && botRes.unread && Number.isFinite(Number(botRes.unread.total))
    ? (' · 未读 ' + Number(botRes.unread.total))
    : '';
  left.appendChild(ui.el('span', 'ov-bot-strip-meta', uinText + ' · ' + liveState + unreadTotal));
  strip.appendChild(left);

  const right = ui.el('div', 'ov-hero-actions');
  const chatBtn = ui.el('button', 'tool-btn', '私聊会话');
  chatBtn.type = 'button';
  chatBtn.addEventListener('click', () => { if (typeof location !== 'undefined') location.hash = '#chat'; });
  const entityBtn = ui.el('button', 'tool-btn', '实体配置');
  entityBtn.type = 'button';
  entityBtn.addEventListener('click', () => { if (typeof location !== 'undefined') location.hash = '#entity'; });
  right.appendChild(chatBtn);
  right.appendChild(entityBtn);
  strip.appendChild(right);
  state.botStripBox.replaceChildren(strip);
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

    const services = Array.isArray(ov.services) ? ov.services : [];
    const pl = ctx.data && ctx.data.plugins;
    const plSum = pl && pl.summary;
    state.lastServices = services;
    state.installMode = detectInstallMode(pl);
    state.brainsInfo = null;
    state.entityInfo = null;
    state.chatState = null;
    state.inboxPending = 0;

    /* 第 1 层：顶部健康总灯带（Hero Status Bar） */
    state.heroBox = ui.el('div');
    root.appendChild(state.heroBox);
    state.kpiBox = state.heroBox;
    renderHeroBar(ui, state, ctx, summary, services, plSum);

    /* 第 1.5 层：机器人紧凑状态条 */
    let botRes = null;
    try {
      botRes = await ctx.api.get('/api/system/bot');
      if (!botRes || botRes.ok === false) probeBanner(state, botRes, null);
      else clearBanner(state);
    } catch (err) {
      probeBanner(state, null, err);
    }
    state.vivianStatus = resolveVivianFromOverview(services);
    state.botStripBox = ui.el('div');
    root.appendChild(state.botStripBox);
    renderBotStrip(ui, state, botRes);

    /* 第 2 层：GPT 方案 3「现场操作」左右双栏实时链路拓扑 */
    const chainBlock = makeBlock(ui, root, '实时链路拓扑（适配器 → 信息中枢 → 主脑）');
    state.chainBox = ui.el('div');
    chainBlock.body.appendChild(state.chainBox);
    renderChainTopology(ui, state, services, ctx);

    /* 并行加载轻量辅助上下文（/api/hub/status、/api/brains、/api/entity、/api/inbox/pending、/api/chat/state、/api/system/services），不阻塞首屏 */
    void (async () => {
      const [hs, br, ent, inb, cs, sys] = await Promise.all([
        ctx.api.get('/api/hub/status').catch((err) => { noteDegrade(state, 'hub-status', err); return null; }),
        ctx.api.get('/api/brains').catch((err) => { noteDegrade(state, 'brains', err); return null; }),
        ctx.api.get('/api/entity').catch((err) => { noteDegrade(state, 'entity', err); return null; }),
        ctx.api.get('/api/inbox/pending').catch((err) => { noteDegrade(state, 'inbox', err); return null; }),
        ctx.api.get('/api/chat/state').catch((err) => { noteDegrade(state, 'chat-state', err); return null; }),
        ctx.api.get('/api/system/services').catch((err) => { noteDegrade(state, 'sys-services', err); return null; }),
      ]);
      if (hs && hs.ok !== false) state.hubStatus = hs;
      if (br && br.ok !== false) state.brainsInfo = br;
      if (ent && ent.ok !== false) state.entityInfo = ent;
      if (cs && cs.ok !== false) state.chatState = cs;
      if (sys && Array.isArray(sys.services)) state.sysServices = sys.services;
      if (inb && inb.ok !== false && Number.isFinite(Number(inb.totalPending))) state.inboxPending = Number(inb.totalPending);
      if (state.heroBox && state.heroBox.isConnected) {
        renderHeroBar(ui, state, ctx, summary, state.lastServices || services, plSum);
      }
      if (state.chainBox && state.chainBox.isConnected) {
        renderChainTopology(ui, state, state.lastServices || services, ctx);
      }
    })();

    /* 第 3 层：受控服务控制矩阵（与设置页共用 _shared/service-control.js 单真源） */
    buildServiceControlBlock(ctx, root);

    /* 第 4 层：3 个默认折叠的技术详情区（首屏简洁不堆砌） */
    const foldsWrap = ui.el('div');

    // 折叠 01：端口探测明细与精密读数
    const fold1Content = ui.el('div');
    fold1Content.style.display = 'flex';
    fold1Content.style.flexDirection = 'column';
    fold1Content.style.gap = '12px';
    fold1Content.style.paddingTop = '10px';
    fold1Content.appendChild(buildPrecisionDeck(ui, state, summary, services, plSum));
    state.dshBox = buildDshEntry(ui, services);
    const svcHeadRow = ui.el('div', 'ov-hero-head');
    svcHeadRow.style.justifyContent = 'space-between';
    svcHeadRow.appendChild(ui.el('span', 'setting-hint', '各端口探测明细（每 5 秒增量更新）'));
    svcHeadRow.appendChild(state.dshBox);
    fold1Content.appendChild(svcHeadRow);
    state.svcBox = ui.el('div');
    if (services.length) {
      upsertServices(ui, state.svcBox, services, state.svcRows);
    } else {
      state.svcBox.appendChild(ui.emptyState('服务探测未接入', '', '接入后此处列出服务的状态、地址与探测结果。'));
    }
    fold1Content.appendChild(state.svcBox);
    foldsWrap.appendChild(makeFoldSection(ui, '01', '端口探测明细与精密读数', fold1Content).wrap);

    // 折叠 02：全局功能开关与离线体检
    const fold2Content = ui.el('div');
    fold2Content.style.display = 'flex';
    fold2Content.style.flexDirection = 'column';
    fold2Content.style.gap = '10px';
    fold2Content.style.paddingTop = '10px';
    const docRow = ui.el('div', '');
    docRow.style.display = 'flex';
    docRow.style.flexWrap = 'wrap';
    docRow.style.alignItems = 'center';
    docRow.style.justifyContent = 'space-between';
    docRow.style.gap = '8px';
    const docText = ui.el('span', 'setting-hint', '环境体检：加载中（默认纯离线静态核对）');
    const docGo = ui.el('button', 'tool-btn', '查看与修复');
    docGo.type = 'button';
    docGo.addEventListener('click', () => {
      try {
        if (typeof location !== 'undefined') location.hash = '#help/doctor';
      } catch (err) {
        noteDegrade(state, 'doctor-nav', err);
      }
    });
    docRow.appendChild(docText);
    docRow.appendChild(docGo);
    fold2Content.appendChild(docRow);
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

    state.featBox = ui.el('div');
    const feat = (ctx.data && ctx.data.features) || ov.features || null;
    const featItems = feat && Array.isArray(feat.items) ? feat.items : [];
    const featSummary = feat && feat.summary ? feat.summary : null;
    const enabledCount = featItems.filter((it) => it && it.enabled === true).length;
    const total = featItems.length || (ov.features && ov.features.total) || (featSummary && featSummary.total) || 0;
    if (featItems.length) {
      fold2Content.appendChild(ui.el('div', 'setting-hint', '功能开关：开启 ' + enabledCount + ' / ' + total));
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
    fold2Content.appendChild(state.featBox);
    foldsWrap.appendChild(makeFoldSection(ui, '02', '全局功能开关与离线体检', fold2Content).wrap);

    // 折叠 03：第三方上游组件与更新策略摘要
    const fold3Content = ui.el('div');
    fold3Content.style.display = 'flex';
    fold3Content.style.flexWrap = 'wrap';
    fold3Content.style.alignItems = 'center';
    fold3Content.style.justifyContent = 'space-between';
    fold3Content.style.gap = '8px';
    fold3Content.style.paddingTop = '10px';
    const upText = ui.el('span', 'setting-hint', formatUpstreamSummary(pl));
    state.upstreamText = upText;
    const upGo = ui.el('button', 'tool-btn', '打开插件市场');
    upGo.type = 'button';
    upGo.addEventListener('click', () => {
      try {
        if (typeof location !== 'undefined') location.hash = '#marketplace';
      } catch (err) {
        noteDegrade(state, 'market-nav', err);
      }
    });
    fold3Content.appendChild(upText);
    fold3Content.appendChild(upGo);
    foldsWrap.appendChild(makeFoldSection(ui, '03', '第三方上游组件与更新策略摘要', fold3Content).wrap);

    root.appendChild(foldsWrap);
    state.lastSig = sigOf(summary, services, plSum);
    return root;
  },

  async update(ctx, host) {
    const st = host && host.__overviewState;
    if (!host || !st || !st.kpiBox || !st.svcBox) return;
    if (!st.kpiBox.isConnected || !st.svcBox.isConnected) return;

    const ov = ctx.data && ctx.data.overview;
    const services = Array.isArray(ov && ov.services) ? ov.services : [];

    let botRes = null;
    try {
      botRes = await ctx.api.get('/api/system/bot');
      if (!botRes || botRes.ok === false) probeBanner(st, botRes, null);
      else clearBanner(st);
    } catch (err) {
      probeBanner(st, null, err);
    }
    st.vivianStatus = resolveVivianFromOverview(services);
    renderBotStrip(ctx.ui, st, botRes);

    if (st.dshBox && st.dshBox.isConnected) {
      const fresh = buildDshEntry(ctx.ui, services);
      st.dshBox.replaceChildren(...fresh.childNodes);
    }

    if (!ov) {
      probeBanner(st, null, new Error('overview_missing'));
      renderHeroBar(ctx.ui, st, ctx, { ok: 0, degraded: 0, down: 0, total: 0 }, [], null);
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
    st.installMode = detectInstallMode(pl);
    st.lastServices = services;

    renderHeroBar(ctx.ui, st, ctx, summary, services, plSum);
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
    renderChainTopology(ctx.ui, st, services, ctx);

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
export const __pure = {
  ovWriteViaGate,
  isCoreService,
  translateProbeError,
  summarizeUpstreamPlugins,
  formatUpstreamSummary,
  formatHubDetail,
  deriveOverviewHero,
  resolveOption3Topology,
};

function sigOf(summary, services, plSum) {
  const plPart = plSum ? (plSum.enabled || 0) + '/' + (plSum.total || 0) : 'na';
  return [
    summary.ok, summary.degraded, summary.down, summary.total,
    serviceSignature(services), plPart,
  ].join('|');
}
