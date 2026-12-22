'use strict';

/* handoff · 双端切换（W37-A 一等插件）
   数据与动作全部走核心路由 /api/handoff（GET 汇聚 / POST 五道门写），本插件不注册任何自有路由；
   写动作统一走 _shared/write-client 的 postWithWriteGate：一次性 token 签发、进程内防连点与
   错误译法都由底座负责，本页不自签 token、不落 localStorage / 任何持久存储。
   DOM 只用 ctx.ui.el 与 textContent；动作控件一律 span + role=button + .opt-btn。
   本页不写第二套选中态与发光：颜色/边框/阴影全交给壳层 token。 */

import { makeBlock } from '../_shared/blocks.js';
import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';

const HANDOFF_PATH = '/api/handoff';
const TOKEN_PLUGIN = 'handoff';
const TOKEN_FAMILY = 'handoff';

const WORKER_DEFS = [
  { id: 'lmc-vlm', label: 'lmc-vlm', addr: ':8080' },
  { id: 'tts', label: 'tts', addr: ':9881' },
  { id: 'see-peer', label: 'see-peer', addr: '—' },
  { id: 'phone-tools', label: 'phone-tools', addr: ':3120' },
  { id: 'mirror-backup', label: 'mirror-backup', addr: '—' },
];

const WORKER_COLS = [
  { cls: 'name', label: '节点' },
  { cls: 'addr', label: '地址' },
  { cls: 'state', label: '状态' },
  { cls: 'lat', label: '延迟' },
];

const PAIR_COLS = [
  { cls: 'name', label: '项' },
  { cls: 'addr', label: '取值' },
];

function pick(obj) {
  const keys = Array.prototype.slice.call(arguments, 1);
  if (!obj || typeof obj !== 'object') return undefined;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] != null && obj[k] !== '') return obj[k];
  }
  return undefined;
}

function pad2(n) { return String(n).padStart(2, '0'); }

/* 时间一律本地化到分钟；不把 ISO 原文外露。 */
function fmtTime(value) {
  if (value == null || value === '') return '未返回';
  let d;
  if (typeof value === 'number') d = new Date(value < 1e12 ? value * 1000 : value);
  else d = new Date(String(value));
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return String(value);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function fmtHandoff(value) {
  if (value == null || value === '') return '无记录';
  if (typeof value === 'object') {
    const at = fmtTime(pick(value, 'at', 'time', 'ts', 'completedAt', 'completed_at', 'createdAt'));
    const fromRaw = pick(value, 'from', 'source', 'fromId', 'from_id');
    const toRaw = pick(value, 'to', 'target', 'toId', 'to_id');
    const from = fromRaw && typeof fromRaw === 'object' ? pick(fromRaw, 'id', 'selfId', 'name') : fromRaw;
    const to = toRaw && typeof toRaw === 'object' ? pick(toRaw, 'id', 'selfId', 'name') : toRaw;
    const route = from != null && to != null ? String(from) + ' → ' + String(to) : '';
    if (value.reconciliationRequired) return '结果待核对，可能双活 · ' + route + ' · ' + String(value.transactionId || '');
    const type = pick(value, 'type', 'action');
    return [at !== '未返回' ? at : '', route || (type != null ? String(type) : '')].filter(Boolean).join(' · ') || '无记录';
  }
  return fmtTime(value);
}

function boolText(v) {
  if (v === true) return '是';
  if (v === false) return '否';
  return '未返回';
}

/* 读数板（替代整屏表格）：结构类全部沿用壳层 .readout-*，不造新样式。 */
function readout(ui, cols, rows, head) {
  const wrap = ui.el('div', 'readout-wrap');
  const board = ui.el('div', 'readout');
  if (head) {
    const h = ui.el('div', 'readout-head');
    cols.forEach((c) => h.appendChild(ui.el('span', 'ro-' + c.cls, c.label || '')));
    board.appendChild(h);
  }
  (rows || []).forEach((r) => {
    const row = ui.el('div', 'readout-row');
    if (cols.some((c) => c.cls === 'addr')) {
      row.style.height = 'auto';
      row.style.alignItems = 'flex-start';
      row.style.padding = '6px 0';
    }
    cols.forEach((c, i) => {
      const cell = ui.el('span', 'ro-' + c.cls);
      if (c.cls === 'addr') {
        cell.style.whiteSpace = 'normal';
        cell.style.overflowWrap = 'anywhere';
        cell.style.flex = '1 1 var(--ro-addr)';
      }
      const v = r == null ? null : r[i];
      if (v instanceof Node) cell.appendChild(v);
      else {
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

/* 动作控件：span + role=button（壳层 .opt-btn 负责静止/选中/悬停态与 44px 触屏热区）。 */
function actionBtn(ui, label, variant, opts) {
  const o = opts || {};
  const node = ui.el('span', 'opt-btn' + (variant ? ' ' + variant : ''));
  node.setAttribute('role', 'button');
  node.tabIndex = 0;
  node.setAttribute('aria-label', o.aria || label);
  node.appendChild(ui.el('span', null, label));
  if (o.disabled === true) node.setAttribute('aria-disabled', 'true');
  const fire = (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (node.getAttribute('aria-disabled') === 'true') return;
    if (typeof o.onActivate === 'function') o.onActivate();
  };
  node.addEventListener('click', fire);
  node.addEventListener('keydown', (e) => {
    if (e && (e.key === 'Enter' || e.key === ' ')) fire(e);
  });
  node.style.width = 'auto';
  node.style.flex = '0 0 auto';
  return node;
}

/* W93：动作行用自然内容宽的紧凑换行组，不再由 grid 把按钮拉成整行大横条。 */
function compactRow(ui) {
  const row = ui.el('div', 'action-row');
  row.style.display = 'flex';
  row.style.flexWrap = 'wrap';
  row.style.alignItems = 'center';
  row.style.gap = '8px';
  return row;
}

function humanize(res) {
  const raw = res && typeof res === 'object' && typeof res.error === 'string' ? res.error : '';
  if (raw === 'token_failed') return '鉴权失败（未取到一次性令牌）';
  if (raw === 'token_invalid') return '令牌无效或已被使用，请重试';
  if (raw === 'confirm_required') return '缺少确认位 confirm:true';
  if (raw === 'lock_busy') return '交接正在执行，稍后重试';
  if (raw === 'peer_offline') return '对端失联，无法常规交接';
  if (raw === 'bridge_unavailable') return '桥侧离线（本机 :3100 不可达），动作暂不可用';
  if (raw === 'not_implemented') return '服务端尚未接入交接接口';
  if (raw) return '操作失败 · ' + raw;
  return '失败（后端未返回错误码）';
}

function normalizeHandoff(raw) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  /* GET 聚合形状 { ok, hostPlatform, platform, status:{...}, checkpoints:{...}, lanWorkers:{...} }；
     兼容直连桥侧响应（字段铺在顶层）。 */
  const statusObj = data && data.status && typeof data.status === 'object' ? data.status : data;
  const base = statusObj && typeof statusObj === 'object' ? statusObj : {};
  const ok = !!(data && data.ok !== false && base.ok !== false);
  const selfId = pick(base, 'selfId', 'self_id', 'self', 'hostId', 'host_id');
  const platform = pick(base, 'platform', 'hostPlatform', 'host_platform', 'os')
    ?? (data ? pick(data, 'platform', 'hostPlatform', 'host_platform', 'os') : undefined);
  const holder = pick(base, 'holder', 'activeHolder', 'active_holder', 'owner', 'ownerId');
  const modeRaw = pick(base, 'mode', 'handoffMode', 'handoff_mode', 'policy');
  const role = String(pick(base, 'role', 'state') ?? '').toLowerCase();
  const peerOnline = pick(base, 'peerOnline', 'peer_online');
  const orphaned = !!(base && (base.orphaned === true || peerOnline === false
    || pick(base, 'peerReachable', 'peer_reachable') === false));
  const active = !!(base && (base.active === true || base.standby === false || role === 'active'
    || (holder != null && selfId != null && String(holder) === String(selfId))));
  const standby = !!(base && !active && (base.standby === true || base.active === false
    || role === 'standby' || role === 'standby-host'));

  const cpSection = data && data.checkpoints && typeof data.checkpoints === 'object' ? data.checkpoints : null;
  const cpSummary = pick(base, 'checkpoints');
  const cpList = cpSection && Array.isArray(cpSection.checkpoints) ? cpSection.checkpoints : [];
  const cpLatest = cpList[0]
    || (cpSection && cpSection.summary && typeof cpSection.summary === 'object' ? cpSection.summary.latest : null)
    || (cpSummary && typeof cpSummary === 'object' ? cpSummary.latest : null)
    || (data ? pick(data, 'checkpoint', 'lastCheckpoint', 'last_checkpoint') : null)
    || {};
  const cp = cpLatest && typeof cpLatest === 'object' ? cpLatest : {};
  const cpAt = pick(cp, 'at', 'time', 'ts', 'createdAt')
    ?? (cpSummary ? pick(cpSummary, 'at', 'updatedAt', 'createdAt') : undefined)
    ?? (data ? pick(data, 'lastCheckpointAt', 'last_checkpoint_at') : undefined);
  const cpTier = pick(cp, 'tier', 'slot', 'level', 'name', 'reason');
  const cpSha = pick(cp, 'sha256', 'totalSha256', 'hash', 'digest', 'checksum');
  const cpVerified = pick(cp, 'verified', 'shaOk', 'sha256Ok');
  const cpMirror = pick(cp, 'mirrorStatus', 'mirror', 'mirrorOk', 'offsite');

  const lan = data && data.lanWorkers && typeof data.lanWorkers === 'object' ? data.lanWorkers : null;
  const listRaw = (lan && Array.isArray(lan.workers) ? lan.workers : null)
    || (data ? (pick(data, 'workers', 'nodes', 'peers') || []) : []);  const byKey = new Map();
  (Array.isArray(listRaw) ? listRaw : []).forEach((item) => {
    if (!item || typeof item !== 'object') return;
    [item.id, item.name, item.label].filter((k) => k != null).forEach((k) => byKey.set(String(k), item));
  });
  const workers = WORKER_DEFS.map((def) => {
    const hit = byKey.get(def.id) || null;
    const raw = hit ? pick(hit, 'url', 'addr', 'address', 'endpoint', 'host') : undefined;
    const stateRaw = hit ? pick(hit, 'state', 'status', 'health', 'ok') : undefined;
    let stateText = '未探测';
    if (stateRaw === true || stateRaw === 'ok' || stateRaw === 'up' || stateRaw === 'online') stateText = '在线';
    else if (stateRaw === false || stateRaw === 'down' || stateRaw === 'offline' || stateRaw === 'unreachable') stateText = '离线';
    else if (stateRaw != null) stateText = String(stateRaw);
    const lat = hit ? pick(hit, 'latencyMs', 'latency', 'rtt', 'ms') : undefined;
    return {
      label: def.label,
      addr: raw == null || raw === '' ? def.addr : String(raw),
      stateText,
      latencyText: lat == null ? '—' : String(lat) + ' ms',
    };
  });

  /* W44：存档点计数（0 个要提示先打点再切换；不猜、不伪造） */
  const cpCountRaw = pick(cpSection, 'count', 'total', 'sum')
    ?? (cpList.length > 0 ? cpList.length : pick(cpSummary, 'count', 'total'));
  const cpCount = Number.isFinite(Number(cpCountRaw)) && Number(cpCountRaw) >= 0
    ? Number(cpCountRaw)
    : cpList.length;

  /* W44：算力分工对照（GET 里给 computeSplit 就照给；缺则退化为「节点地址判定」） */
  const splitRaw = data ? pick(data, 'computeSplit', 'compute_split', 'split') : undefined;
  const splitItems = [];
  const pushSplit = (name, where, host) => {
    const n = name == null ? '' : String(name);
    if (!n) return;
    const w = String(where || '').toLowerCase();
    splitItems.push({
      name: n,
      whereText: /pc|lan|remote|peer|局域网|远程/.test(w) ? 'PC 局域网' : '盒子本地',
      host: host == null ? '' : String(host),
    });
  };
  if (Array.isArray(splitRaw)) {
    splitRaw.forEach((it) => {
      if (!it || typeof it !== 'object') return;
      pushSplit(pick(it, 'name', 'id', 'label', 'node'), pick(it, 'where', 'executor', 'side', 'owner'), pick(it, 'host', 'url', 'endpoint', 'addr'));
    });
  } else if (splitRaw && typeof splitRaw === 'object') {
    const locals = Array.isArray(splitRaw.local) ? splitRaw.local : [];
    const pcs = Array.isArray(splitRaw.pcLan) ? splitRaw.pcLan : (Array.isArray(splitRaw.pc) ? splitRaw.pc : []);
    locals.forEach((it) => {
      if (it && typeof it === 'object') pushSplit(pick(it, 'name', 'id', 'label'), 'local', pick(it, 'host', 'url'));
      else pushSplit(it, 'local', '');
    });
    pcs.forEach((it) => {
      if (it && typeof it === 'object') pushSplit(pick(it, 'name', 'id', 'label'), 'pcLan', pick(it, 'host', 'url'));
      else pushSplit(it, 'pcLan', '');
    });
  }

  /* W44：PC 局域网主机清单（GET 若带 detectedPcLanHosts 就原样展示） */
  const pcHostsRaw = (data ? pick(data, 'detectedPcLanHosts', 'detected_pc_lan_hosts', 'pcLanHosts') : undefined)
    || (lan ? pick(lan, 'hosts', 'detectedHosts') : undefined);
  const pcHosts = (Array.isArray(pcHostsRaw) ? pcHostsRaw : [])
    .map((h) => (h && typeof h === 'object' ? pick(h, 'host', 'addr', 'url') : h))
    .filter((h) => h != null && String(h) !== '')
    .map(String);

  /* W44：老版桥 / 缺手势路由的兼容判定（只报原因，不假装可用） */
  const caps = data && data.capabilities && typeof data.capabilities === 'object' ? data.capabilities : null;
  const gesturesOk = caps ? caps.gestures !== false : pick(base, 'gestures') !== false;
  const hasCpSection = !!(data && data.checkpoints && typeof data.checkpoints === 'object');
  const hasLanSection = !!lan;
  const legacyBridge = ok && !hasCpSection && !hasLanSection;
  const legacyText = !gesturesOk
    ? '对端桥缺手势路由（gestures 未注册）：远程点按/滑动可能失败，切换前请先升级 qq-bridge。'
    : legacyBridge
      ? '对端桥是老版本：GET 未返回存档点与互通聚合，存档状态与算力分工不可见，建议升级后再切换。'
      : '';

  return {
    ok,
    available: ok,
    error: data && typeof data.error === 'string' ? data.error : '',
    checkpointCount: cpCount,
    split: splitItems,
    pcLanHosts: pcHosts,
    legacyText,
    gesturesOk,
    selfId: selfId == null ? '未返回' : String(selfId),
    platform: platform == null ? '未返回' : String(platform),
    holder: holder == null ? '未返回' : String(holder),
    modeText: modeRaw == null ? 'manual' : String(modeRaw),
    active,
    standby,
    roleText: active ? 'active' : standby ? 'standby' : '未知',
    orphaned,
    lastHandoffText: fmtHandoff(pick(base, 'lastHandoff', 'last_handoff', 'lastSwitch', 'last_switch')),
    checkpoint: {
      atText: fmtTime(cpAt),
      tierText: cpTier == null ? '未返回' : String(cpTier),
      shaText: cpSha == null ? '未返回' : String(cpSha),
      verifiedText: cpVerified == null ? (cpSha == null ? '未返回' : '已记录') : boolText(cpVerified),
      mirrorText: cpMirror == null ? '未返回' : String(cpMirror),
    },
    workers,
    signature: (function () {
      try { return JSON.stringify(data); } catch (e) { return String(Date.now()); }
    })(),
  };
}

async function loadHandoff(ctx) {
  let res;
  try {
    res = await ctx.api.get(HANDOFF_PATH, { passthroughErrors: true });
  } catch (err) {
    res = { ok: false, error: err && err.message ? err.message : 'fetch_failed' };
  }
  const h = normalizeHandoff(res);
  if (!h.ok && !h.error) h.error = 'bridge_unavailable';
  return h;
}

async function postHandoff(ctx, body) {
  const action = body && typeof body.action === 'string' ? body.action : 'handoff';
  return postWithWriteGate(ctx, {
    pluginId: TOKEN_PLUGIN,
    family: TOKEN_FAMILY,
    url: HANDOFF_PATH,
    body,
    lockKey: 'handoff:' + action,
    timeoutMs: 60000,
  });
}

function setResult(node, text, ok) {
  if (!node) return;
  node.textContent = text == null ? '' : String(text);
  node.classList.toggle('is-ok', ok === true);
  node.classList.toggle('is-err', ok === false);
}

async function runAction(ctx, host, label, body) {
  if (!host || host.dataset.busy === '1') return;
  host.dataset.busy = '1';
  setResult(host, label + '…', null);
  let res;
  try {
    res = await postHandoff(ctx, body);
  } catch (err) {
    res = { ok: false, error: err && err.message ? err.message : 'invoke_failed' };
  } finally {
    host.dataset.busy = '0';
  }
  if (res && res.ok === true) {
    const detailRaw = (res.data && res.data.message) || res.message;
    const detail = detailRaw ? ' · ' + String(detailRaw) : '';
    setResult(host, label + '完成' + detail, true);
    if (typeof ctx.refresh === 'function') void ctx.refresh();
  } else {
    setResult(host, label + '失败：' + (res?.error || humanize(res)), false);
    if (body.action === 'switch' && typeof ctx.refresh === 'function') void ctx.refresh();
  }
}

/* 区块 1 · 单 VIVIAN 活跃持有状态卡 */
function buildHolderBlock(ui, ctx, body, h, st, pageState) {
  const rows = [
    ['本端 id', h.selfId],
    ['本端平台', h.platform],
    ['本端角色', h.roleText + (h.active ? '（正在持有）' : h.standby ? '（待机中）' : '')],
    ['当前持有端', h.holder],
    ['切换模式', h.modeText],
    ['上次交接', h.lastHandoffText],
  ];
  body.appendChild(readout(ui, PAIR_COLS, rows, false));
  body.appendChild(ui.el('div', 'action-hint',
    h.ok
      ? '同一时刻只有一个 VIVIAN 活跃持有；切换必须先打存档点并同步连续记忆，绝不静默自动切换。'
      : '交接状态未就绪' + (h.error ? '（' + h.error + '）' : '') + '，写动作暂不可用。'));
  if (h.orphaned) {
    body.appendChild(ui.el('div', 'action-hint', '原持有端失联：可人工确认接管（recover），接管会保留现场记录。'));
  }
  if (h.legacyText) {
    body.appendChild(ui.el('div', 'action-hint', h.legacyText));
  }
  const note = ui.el('div', 'setting-result');
  note.setAttribute('role', 'status');
  note.setAttribute('aria-live', 'polite');
  st.holderStatus = note;
  body.appendChild(note);
}

/* 区块 2 · 手动授权切换与异常接管 */
function buildActionBlock(ui, ctx, body, h, st, pageState) {
  const row = compactRow(ui);
  /* 区块内稳定的执行结果位（多条动作共用）。 */
  const status = ui.el('div', 'setting-result');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  st.actionStatus = status;
  body.appendChild(row);

  /* 目标接管节点：优先取与本端不同的持有端 id；识别不到时统称「对端」。 */
  const peerId = h.holder && h.holder !== '未返回' && h.holder !== h.selfId ? h.holder : '对端';

  const switchBtn = actionBtn(ui, '手动授权切换给对端', 'is-warn', {
    aria: '手动授权切换给对端（需二次确认）',
    disabled: !h.ok,
  });
  const switchGate = createInlineConfirm(switchBtn, {
    confirmText: '再点确认：把主控交给 ' + peerId,
    ttlMs: 3000,
  });
  switchGate.onClick(() => {
    if (!h.ok) return;
    void runAction(ctx, st.actionStatus, '手动切换', { action: 'switch', confirm: true });
  });
  row.appendChild(switchBtn);

  if (h.orphaned) {
    const recoverBtn = actionBtn(ui, '异常失联手工接管', 'is-warn', {
      aria: '异常失联手工接管（需二次确认）',
      disabled: !h.ok,
    });
    const recoverGate = createInlineConfirm(recoverBtn, {
      confirmText: '再点确认：本机接管主控（原持有端 ' + peerId + ' 失联）',
      ttlMs: 3000,
    });
    recoverGate.onClick(() => {
      if (!h.ok) return;
      void runAction(ctx, st.actionStatus, '异常接管', { action: 'recover', confirm: true });
    });
    row.appendChild(recoverBtn);
  }

  body.appendChild(ui.el('div', 'action-hint',
    h.orphaned
      ? '常规切换要求对端可达；对端已失联时走异常接管。'
      : '对端可达时走常规切换；失联时本块会出现异常接管入口。'));
  body.appendChild(status);
}

/* 区块 3 · 自动存档点与手动生成 */
function buildCheckpointBlock(ui, ctx, body, h, st) {
  const cp = h.checkpoint;
  const rows = [
    ['最近存档点', cp.atText],
    ['档位', cp.tierText],
    ['SHA256 校验', cp.shaText + ' · ' + cp.verifiedText],
    ['异机镜像', cp.mirrorText],
  ];
  body.appendChild(readout(ui, PAIR_COLS, rows, false));
  body.appendChild(ui.el('div', 'action-hint', '自动策略：每 6h 脏检查；手动交接前强制生成存档点。'));
  if (h.checkpointCount === 0) {
    body.appendChild(ui.el('div', 'action-hint',
      '当前存档点为 0 个：建议先点一次「立即生成存档点」再切换，避免空档交接时丢现场。'));
  }

  const row = compactRow(ui);
  const status = ui.el('div', 'setting-result');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const btn = actionBtn(ui, '立即生成存档点', 'is-primary', {
    aria: '立即生成存档点',
    disabled: !h.ok,
    onActivate: () => { if (h.ok) void runAction(ctx, status, '生成存档点', { action: 'checkpoint', confirm: true }); },
  });
  row.appendChild(btn);
  body.appendChild(row);
  st.checkpointStatus = status;
  body.appendChild(status);
}

/* 区块 4 · 局域网重算力 Worker 互通 */
function buildWorkersBlock(ui, ctx, body, h, st) {
  body.appendChild(readout(ui, WORKER_COLS, h.workers.map(function (w) {
    return [w.label, w.addr, w.stateText, w.latencyText];
  }), true));
  body.appendChild(ui.el('div', 'action-hint',
    '互通节点只承担重负载转交与镜像校验；探测失败只影响本块，不影响单活交接。'));

  /* W44：算力分工对照 —— 哪些跑在盒子本地、哪些由 PC 局域网提供。 */
  if (h.split.length > 0) {
    body.appendChild(ui.el('div', 'action-hint', '算力分工（盒子本地 vs PC 局域网）'));
    body.appendChild(readout(ui, [
      { cls: 'name', label: '能力' },
      { cls: 'addr', label: '运行侧' },
      { cls: 'state', label: '地址' },
    ], h.split.map(function (it) { return [it.name, it.whereText, it.host || '—']; }), true));
  }
  if (h.pcLanHosts.length > 0) {
    body.appendChild(ui.el('div', 'action-hint', '探测到的 PC 局域网主机：' + h.pcLanHosts.join(' / ')));
  }
  if (h.split.length === 0 && h.pcLanHosts.length === 0) {
    body.appendChild(ui.el('div', 'action-hint',
      '未探测到 PC 局域网重算力：本机将按本地能力跑（重活会自动回落本地或机械兜底）。'));
  }

  const row = compactRow(ui);
  const status = ui.el('div', 'setting-result');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const btn = actionBtn(ui, '探测互通', 'is-ghost', {
    aria: '重新探测局域网互通节点',
    disabled: !h.ok,
    onActivate: () => { if (h.ok) void runAction(ctx, status, '互通探测', { action: 'probe-workers', confirm: true }); },
  });
  row.appendChild(btn);
  body.appendChild(row);
  st.workersStatus = status;
  body.appendChild(status);
}

function buildPage(ui, ctx, root, h, pageState) {
  const st = pageState;
  st.lastSig = h.signature;

  const holderBlock = makeBlock(ui, '单 VIVIAN 活跃持有', { sub: '本端 / 持有端 / 模式 / 上次交接' });
  buildHolderBlock(ui, ctx, holderBlock.body, h, st, pageState);
  root.appendChild(holderBlock.block);

  const actionBlock = makeBlock(ui, '手动授权切换与异常接管', { sub: '显式确认后执行 · 不会自动切换' });
  buildActionBlock(ui, ctx, actionBlock.body, h, st, pageState);
  root.appendChild(actionBlock.block);

  const cpBlock = makeBlock(ui, '自动存档点', { sub: '每 6h 脏检查 · 交接前强打' });
  buildCheckpointBlock(ui, ctx, cpBlock.body, h, st);
  root.appendChild(cpBlock.block);

  const workersBlock = makeBlock(ui, '局域网重算力互通', { sub: '探测互通节点 · lmc-vlm / tts / see-peer / phone-tools / mirror-backup' });
  buildWorkersBlock(ui, ctx, workersBlock.body, h, st);
  root.appendChild(workersBlock.block);
}

export default {
  stage: 'P4',

  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'page-section');
    const pageState = {
      lastSig: '',
      confirmOpen: false,
      holderStatus: null,
      checkpointStatus: null,
      workersStatus: null,
    };
    const h = await loadHandoff(ctx);
    buildPage(ui, ctx, root, h, pageState);
    root.__handoffPage = pageState;
    return root;
  },

  async update(ctx, host) {
    const pageState = host && host.__handoffPage;
    if (!pageState) return;
    if (pageState.confirmOpen) return;
    const h = await loadHandoff(ctx);
    if (!h || h.signature === pageState.lastSig) return;
    host.replaceChildren();
    pageState.confirmOpen = false;
    buildPage(ctx.ui, ctx, host, h, pageState);
  },
};
