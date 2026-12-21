'use strict';

import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';

/* R-F6：DOM 引用按页实例隔离——state 挂在 render 返回的 root 上，update 从 host 取回；
   不用模块级变量长期持有节点，切页后旧节点随 #page-body 脱离文档并被回收。 */

/* §22 页面分块：根容器 .blocks；「当前桥状态 / 版本对照 / 切换操作」延续既有块；
   W34-P1-C 追加「单活手动交接 / 自动存档点 / 局域网互通」三块，全部走 /api/handoff。
   新增动作按钮按 docs/ui-rules.md R-D1 语义类：主写 .is-primary，异常接管 .is-warn，
   刷新探测 .is-ghost；两步确认条只在本文件内联展示，绝不自动切换。 */

/* 动作按钮走宿主 manifest.actions[] 声明式入口；本文件 handoff 与桥重启写动作统一经
   _shared/write-client 的 postWithWriteGate 现签一次性 token 后打目标写口，不在本文件
   接触任何 token 字符串，也不进 localStorage。 */
let warnedNoActions = false;

const HANDOFF_PATH = '/api/handoff';
/* P1-B 核心路由口径：一次性 token 绑定 pluginId='handoff'，族 'handoff'（见 handoff-ops.ts）。 */
const HANDOFF_PLUGIN_ID = 'handoff';
const HANDOFF_FAMILY = 'handoff';
/* 桥受控服务编排：pluginId='bridge'，族 'service'，动作 restart（见 manifest.actions 与 bridge-ops.ts）。 */
const BRIDGE_PLUGIN_ID = 'bridge';
const BRIDGE_SERVICE_FAMILY = 'service';
const BRIDGE_SERVICE_PATH = '/api/bridge/service';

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

/* readout 读数板（按页实例隔离，不持模块级节点）：替代壳层 ui.table/infoTable。 */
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

const PAIR_COLS = [
  { cls: 'name', label: '项' },
  { cls: 'addr', label: '取值' },
];

/* ---- W124-B：心智核心只读遥测（向量记忆 / 渠道分组）----
   纯只读：只 GET /api/memory/health 与 /api/channels/groups；失败 / 超时 / {ok:false}
   一律静默降级为「未启用 / 离线」与 —，不抛未捕获异常，也不阻塞既有 bridge 面板。
   零 HTML 拼接：只用 ui.el / document.createElement、textContent 与 replaceChildren。
   按页实例隔离（R-F6）：state 闭包随 render 返回的 root 走，异步回调先查 isConnected。 */
const W124_MEMORY_HEALTH_PATH = '/api/memory/health';
const W124_CHANNEL_GROUPS_PATH = '/api/channels/groups';
const W124_OFFLINE_TEXT = '未启用 / 离线';
const W124_TIMEOUT_MS = 4000;

function w124SafeEl(ui, tag, cls, text) {
  if (ui && typeof ui.el === 'function') return ui.el(tag, cls, text);
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = String(text);
  return el;
}

/* ctx.api.get 已把 4xx/5xx/超时压成 {ok:false} 并 resolve（不抛）；这里仍整体兜底，
   并保留无 ctx.api 时的同源 fetch 直连分支。 */
async function w124FetchJson(ctx, path) {
  try {
    if (ctx && ctx.api && typeof ctx.api.get === 'function') {
      const res = await ctx.api.get(path, { timeoutMs: W124_TIMEOUT_MS, passthroughErrors: true });
      return res && typeof res === 'object' ? res : null;
    }
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), W124_TIMEOUT_MS) : null;
    try {
      const resp = await fetch(path, {
        method: 'GET',
        credentials: 'same-origin',
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (!resp || !resp.ok) return null;
      const data = await resp.json();
      return data && typeof data === 'object' ? data : null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/* /api/memory/health 实际形状：{ ok, ready, mode, dim, count }（无 model/modelName）。 */
function normalizeMemoryHealth(raw) {
  if (!raw || typeof raw !== 'object' || raw.ok === false) {
    return { statusText: W124_OFFLINE_TEXT, countText: '—', modelText: '—' };
  }
  const mode = pick(raw, 'mode', 'status');
  const modeText = mode == null ? '' : String(mode);
  const ready = pick(raw, 'ready');
  let statusText = '在线';
  if (ready === false || modeText.indexOf('bm25') >= 0) statusText = '降级（BM25）';
  else if (ready === true || modeText.indexOf('onnx') >= 0) statusText = '在线（ONNX 向量）';

  const count = pick(raw, 'count', 'total', 'records', 'size');
  const countText = count == null ? '0' : String(count);

  const modelRaw = pick(raw, 'model', 'modelName', 'model_name') ?? mode;
  const dimRaw = pick(raw, 'dim');
  const dimNum = Number(dimRaw);
  const modelText = modelRaw == null
    ? '—'
    : (dimRaw != null && Number.isFinite(dimNum) ? String(modelRaw) + ' (' + dimNum + 'd)' : String(modelRaw));

  return { statusText, countText, modelText };
}

/* /api/channels/groups 实际形状：{ ok, groups:[{ groupId, label, channels:[...] }] }
   —— 顶层无 groupCount / roomCount，分组数与渠道数由数组长度推导。 */
function normalizeChannelGroups(raw) {
  if (!raw || typeof raw !== 'object' || raw.ok === false) {
    return {
      statusText: W124_OFFLINE_TEXT,
      groupCountText: '—',
      roomCountText: '—',
      summaryText: '—',
    };
  }
  const groups = Array.isArray(raw.groups) ? raw.groups : [];
  const groupCount = pick(raw, 'groupCount', 'group_count') ?? groups.length;

  let inferredRooms = 0;
  const labels = [];
  groups.forEach((g) => {
    if (!g || typeof g !== 'object') return;
    const rooms = Array.isArray(g.rooms) ? g.rooms.length : 0;
    const channels = Array.isArray(g.channels) ? g.channels.length : 0;
    const n = rooms > 0 ? rooms : channels;
    inferredRooms += n;
    const name = pick(g, 'label', 'groupId', 'id');
    if (name) labels.push(String(name) + '(' + n + ')');
  });

  const roomCount = pick(raw, 'roomCount', 'room_count') ?? inferredRooms;

  return {
    statusText: '在线',
    groupCountText: String(groupCount),
    roomCountText: String(roomCount),
    summaryText: labels.length > 0 ? labels.join(' · ') : '无已挂载分组',
  };
}

function createCoreTelemetryBlock(ui) {
  const section = w124SafeEl(ui, 'div', 'block');
  const head = w124SafeEl(ui, 'div', 'block-head');
  head.appendChild(w124SafeEl(ui, 'div', 'block-title', '心智核心只读遥测（记忆 / 渠道分组）'));
  section.appendChild(head);

  const body = w124SafeEl(ui, 'div', 'block-body');
  section.appendChild(body);

  const state = { body, lastSig: '', inflight: false };

  function paint(mem, ch) {
    const sig = [
      mem.statusText, mem.countText, mem.modelText,
      ch.statusText, ch.groupCountText, ch.roomCountText, ch.summaryText,
    ].join('|');
    if (sig === state.lastSig) return;
    state.lastSig = sig;

    const rows = [
      ['向量记忆状态', mem.statusText],
      ['向量记忆条目数', mem.countText],
      ['向量模型 / 模式', mem.modelText],
      ['渠道分组服务', ch.statusText],
      ['渠道分组数 (groupCount)', ch.groupCountText],
      ['归属房间 / 渠道数 (roomCount)', ch.roomCountText],
      ['分组摘要', ch.summaryText],
    ];
    state.body.replaceChildren(readoutBoard(ui, PAIR_COLS, rows, true));
  }

  /* 初始占位态：立即可见，无空白闪烁。 */
  paint(normalizeMemoryHealth(null), normalizeChannelGroups(null));

  async function refresh(ctx) {
    if (state.inflight) return;
    state.inflight = true;
    try {
      const [memRaw, chRaw] = await Promise.all([
        w124FetchJson(ctx, W124_MEMORY_HEALTH_PATH),
        w124FetchJson(ctx, W124_CHANNEL_GROUPS_PATH),
      ]);
      if (!section.isConnected) return;
      paint(normalizeMemoryHealth(memRaw), normalizeChannelGroups(chRaw));
    } catch {
      if (!section.isConnected) return;
      paint(normalizeMemoryHealth(null), normalizeChannelGroups(null));
    } finally {
      state.inflight = false;
    }
  }

  return { section, refresh };
}

function boolText(v) {
  if (v === true) return '是';
  if (v === false) return '否';
  return '未知';
}

function pick(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] != null && obj[key] !== '') return obj[key];
  }
  return undefined;
}

function pad2(n) { return String(n).padStart(2, '0'); }

/* 界面时间一律本地格式化到分钟，不把 ISO 原文外露（R-C9 附则）。 */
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
    const at = fmtTime(pick(value, 'at', 'time', 'ts', 'completedAt', 'completed_at', 'createdAt', 'created_at') ?? '');
    const fromRaw = pick(value, 'from', 'source', 'fromId', 'from_id');
    const toRaw = pick(value, 'to', 'target', 'toId', 'to_id');
    const from = fromRaw && typeof fromRaw === 'object' ? pick(fromRaw, 'id', 'selfId', 'self_id', 'name') : fromRaw;
    const to = toRaw && typeof toRaw === 'object' ? pick(toRaw, 'id', 'selfId', 'self_id', 'name') : toRaw;
    const route = from != null && to != null ? String(from) + ' → ' + String(to) : '';
    const type = pick(value, 'type', 'action');
    return [at !== '未返回' ? at : '', route || (type != null ? String(type) : '')].filter(Boolean).join(' · ') || '无记录';
  }
  return fmtTime(value);
}

function fmtTier(value) {
  if (value == null || value === '') return '未返回';
  if (typeof value === 'number') return value + ' 档';
  return String(value);
}

function workerAddr(hit, def) {
  const raw = hit ? pick(hit, 'url', 'addr', 'address', 'endpoint', 'host') : undefined;
  if (raw == null || raw === '') return def.addr;
  try {
    const u = new URL(String(raw));
    return u.port ? ':' + u.port : (u.host || String(raw));
  } catch {
    return String(raw);
  }
}

function normalizeWorker(raw, def) {
  const hit = raw && typeof raw === 'object' ? raw : null;
  const online = hit ? pick(hit, 'online', 'up', 'ok', 'reachable') : undefined;
  const status = hit ? String(pick(hit, 'status', 'state') ?? '').toLowerCase() : '';
  const latency = hit ? pick(hit, 'latencyMs', 'latency_ms', 'latency', 'rttMs', 'rtt_ms', 'ms') : undefined;
  let stateText = '未知';
  if (status === 'ok' || status === 'online' || online === true) stateText = '在线';
  else if (status === 'degraded') stateText = '降级';
  else if (status === 'unreachable' || status === 'offline' || online === false) stateText = '离线';
  else if (online == null && latency != null) stateText = '在线';
  const lat = latency == null ? '—' : (Number.isFinite(Number(latency)) ? Number(latency) + ' ms' : String(latency));
  return {
    id: def.id,
    label: def.label,
    addr: workerAddr(hit, def),
    stateText,
    latencyText: lat,
  };
}

function normalizeHandoff(raw) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  /* P1-B GET 聚合形状：{ ok, hostPlatform, platform, status:{...}, checkpoints:{...}, lanWorkers:{...} }。
     为兼容旧夹具 / 直连桥侧响应，也接受字段直接铺在顶层。 */
  const status = data && data.status && typeof data.status === 'object' ? data.status : data;
  const base = status && typeof status === 'object' ? status : {};
  const ok = !!(data && data.ok !== false && base.ok !== false);
  const selfId = pick(base, 'selfId', 'self_id', 'self', 'hostId', 'host_id');
  const platform = pick(base, 'platform', 'hostPlatform', 'host_platform', 'os')
    ?? (data ? pick(data, 'platform', 'hostPlatform', 'host_platform', 'os') : undefined);
  const holder = pick(base, 'holder', 'activeHolder', 'active_holder', 'owner', 'ownerId', 'owner_id');
  const role = String(pick(base, 'role', 'state') ?? '').toLowerCase();
  const peerOnline = pick(base, 'peerOnline', 'peer_online');
  const orphaned = !!(base && (base.orphaned === true || peerOnline === false
    || pick(base, 'peerReachable', 'peer_reachable') === false));
  const active = !!(base && (base.active === true || base.standby === false || role === 'active'
    || (holder != null && selfId != null && String(holder) === String(selfId))));
  const standby = !!(base && !active && (base.standby === true || base.active === false
    || role === 'standby' || role === 'standby-host'));
  const modeText = active ? 'active' : standby ? 'standby' : '未知';

  const cpSection = data && data.checkpoints && typeof data.checkpoints === 'object' ? data.checkpoints : null;
  const cpSummary = pick(base, 'checkpoints');
  const cpList = cpSection && Array.isArray(cpSection.checkpoints) ? cpSection.checkpoints : [];
  const cpLatestRaw = cpList[0]
    || (cpSection && cpSection.summary && typeof cpSection.summary === 'object' ? cpSection.summary.latest : null)
    || (cpSummary && typeof cpSummary === 'object' ? cpSummary.latest : null)
    || (data ? pick(data, 'checkpoint', 'lastCheckpoint', 'last_checkpoint', 'archivePoint') : null)
    || {};
  const cp = cpLatestRaw && typeof cpLatestRaw === 'object' ? cpLatestRaw : {};
  const cpAt = pick(cp, 'at', 'time', 'ts', 'createdAt', 'created_at')
    ?? (cpSummary ? pick(cpSummary, 'at', 'updatedAt', 'createdAt') : undefined)
    ?? (data ? pick(data, 'lastCheckpointAt', 'last_checkpoint_at') : undefined);
  const cpTier = pick(cp, 'tier', 'slot', 'level', 'name', 'reason');
  const cpSha = pick(cp, 'sha256', 'totalSha256', 'total_sha256', 'hash', 'digest', 'checksum');
  const cpVerifiedRaw = pick(cp, 'verified', 'shaOk', 'sha_ok', 'sha256Ok');
  let cpVerifiedText = boolText(cpVerifiedRaw);
  if (cpVerifiedRaw == null) cpVerifiedText = cpSha == null ? '未返回' : '已记录';
  const cpMirrorRaw = pick(cp, 'mirrorStatus', 'mirror', 'mirrorOk', 'offsite', 'offsiteStatus');
  let cpMirror = '未返回';
  if (cpMirrorRaw === true || cpMirrorRaw === 'ok' || cpMirrorRaw === 'synced') cpMirror = '已镜像';
  else if (cpMirrorRaw === false || cpMirrorRaw === 'missing' || cpMirrorRaw === 'none') cpMirror = '未镜像';
  else if (cpMirrorRaw != null) cpMirror = String(cpMirrorRaw);
  else {
    const policy = data && data.checkpointPolicy && typeof data.checkpointPolicy === 'object'
      ? data.checkpointPolicy : null;
    const mirrorEnabled = policy ? pick(policy, 'mirrorEnabled', 'mirror_enabled') : undefined;
    if (mirrorEnabled === true) cpMirror = '策略已启用';
    else if (mirrorEnabled === false) cpMirror = '未启用';
  }

  const lan = data && data.lanWorkers && typeof data.lanWorkers === 'object' ? data.lanWorkers : null;
  const list = (lan && Array.isArray(lan.workers) ? lan.workers : null)
    || (data ? (pick(data, 'workers', 'nodes', 'peers', 'workerNodes') || []) : []);
  const listArr = Array.isArray(list) ? list : [];
  const byKey = new Map();
  listArr.forEach((item) => {
    if (!item || typeof item !== 'object') return;
    [item.id, item.name, item.label].filter((k) => k != null).forEach((k) => byKey.set(String(k), item));
  });
  if (list && !Array.isArray(list) && typeof list === 'object') {
    Object.keys(list).forEach((k) => {
      if (list[k] && typeof list[k] === 'object') byKey.set(String(k), list[k]);
    });
  }
  const workers = WORKER_DEFS.map((def) => normalizeWorker(byKey.get(def.id) || null, def));

  return {
    raw,
    ok,
    available: ok,
    error: data && typeof data.error === 'string' ? data.error : '',
    selfId: selfId == null ? '未返回' : String(selfId),
    platform: platform == null ? '未返回' : String(platform),
    holder: holder == null ? '未返回' : String(holder),
    modeText,
    active,
    standby,
    orphaned,
    lastHandoffText: fmtHandoff(pick(base, 'lastHandoff', 'last_handoff', 'lastSwitch', 'last_switch')),
    checkpoint: {
      atText: fmtTime(cpAt),
      tierText: fmtTier(cpTier),
      shaText: cpSha == null ? '未返回' : String(cpSha),
      verifiedText: cpVerifiedText,
      mirrorText: cpMirror,
    },
    workers,
    signature: (() => {
      try { return JSON.stringify(data); } catch { return String(Date.now()); }
    })(),
  };
}

function humanize(res) {
  const raw = res && typeof res === 'object' && typeof res.error === 'string' ? res.error : '';
  if (raw === 'token_failed') return '鉴权失败（未取到一次性令牌）';
  if (raw === 'token_invalid') return '令牌无效或已被使用，请重试';
  if (raw === 'confirm_required') return '缺少确认位 confirm:true';
  if (raw === 'lock_busy') return '交接正在执行，稍后重试';
  if (raw === 'peer_offline') return '对端失联，无法常规交接';
  if (raw === 'not_implemented') return '服务端尚未接入交接接口';
  if (raw) return '操作失败 · ' + raw;
  return '失败（后端未返回错误码）';
}

async function postHandoff(ctx, body) {
  const action = body && typeof body.action === 'string' ? body.action : HANDOFF_FAMILY;
  return postWithWriteGate(ctx, {
    pluginId: HANDOFF_PLUGIN_ID,
    family: HANDOFF_FAMILY,
    action,
    url: HANDOFF_PATH,
    method: 'POST',
    body: body || {},
    lockKey: 'bridge:handoff:' + action,
    timeoutMs: 60_000,
  });
}

function setResult(node, text, ok) {
  if (!node) return;
  node.textContent = text == null ? '' : String(text);
  node.classList.toggle('is-ok', ok === true);
  node.classList.toggle('is-err', ok === false);
}

async function runHandoffAction(ctx, status, label, body) {
  if (!status || status.dataset.busy === '1') return;
  status.dataset.busy = '1';
  setResult(status, label + '…', null);
  let res;
  try {
    res = await postHandoff(ctx, body);
  } catch (err) {
    res = { ok: false, error: err && err.message ? err.message : 'invoke_failed' };
  } finally {
    status.dataset.busy = '0';
  }
  const ok = !!(res && res.ok === true);
  if (ok) {
    const detail = res && res.message ? ' · ' + String(res.message) : '';
    setResult(status, label + '完成' + detail, true);
    if (typeof ctx.refresh === 'function') void ctx.refresh();
  } else {
    const reason = res && res.error ? String(res.error) : humanize(res);
    setResult(status, label + '失败：' + reason, false);
  }
}

function actionButton(ui, label, variant) {
  const btn = ui.el('button', 'opt-btn ' + (variant || 'is-ghost'), label);
  btn.type = 'button';
  btn.style.width = 'auto';
  btn.style.flex = '0 0 auto';
  return btn;
}

/* W93：动作行用自然内容宽的紧凑换行组，不再由 grid 把按钮拉成整行大横条。 */
function compactRow(ui) {
  const row = ui.el('div', 'bridge-action-row action-row');
  row.style.display = 'flex';
  row.style.flexWrap = 'wrap';
  row.style.alignItems = 'center';
  row.style.gap = '8px';
  return row;
}

/* 内联确认条：只接受显式点击；取消不发请求。 */
function openConfirm(ui, host, opts) {
  host.replaceChildren();
  const box = ui.el('div', 'act-confirm');
  box.appendChild(ui.el('div', 'head', opts.head || '确认执行'));
  if (opts.note) box.appendChild(ui.el('div', 'act-note', opts.note));
  const row = compactRow(ui);
  const okBtn = actionButton(ui, opts.okLabel || '确认执行', 'is-warn');
  const cancelBtn = actionButton(ui, '取消', 'is-ghost');
  okBtn.setAttribute('aria-label', opts.okLabel || '确认执行');
  cancelBtn.addEventListener('click', () => host.replaceChildren());
  okBtn.addEventListener('click', () => {
    host.replaceChildren();
    opts.onConfirm();
  });
  row.appendChild(okBtn);
  row.appendChild(cancelBtn);
  box.appendChild(row);
  host.appendChild(box);
}

function makeBlock(ui, root, title) {
  const block = ui.el('div', 'block');
  const head = ui.el('div', 'block-head');
  head.appendChild(ui.el('div', 'block-title', title));
  const body = ui.el('div', 'block-body');
  block.appendChild(head);
  block.appendChild(body);
  root.appendChild(block);
  return { block, body };
}

function buildCurrent(ui, box, sw) {
  box.replaceChildren();

  if (!(sw && sw.ok)) {
    box.appendChild(ui.el('div', 'action-hint', '桥接不在线，只显示本机状态'));
    return;
  }

  const currentRows = [
    ['当前版本', sw.current || '未返回'],
    ['说明', sw.label || '未返回'],
    ['忙碌', boolText(sw.busy)],
    ['待用 token', sw.pendingTokens != null ? String(sw.pendingTokens) : '未返回'],
    ['上次切换', sw.lastSwitch || '无记录'],
  ];
  if (typeof sw.auditLog === 'string' && sw.auditLog) {
    currentRows.push(['审计日志', sw.auditLog]);
  }
  box.appendChild(readoutBoard(ui, PAIR_COLS, currentRows.map(([l, v]) => [l, v]), false));

  if (Array.isArray(sw.auditLog) && sw.auditLog.length) {
    sw.auditLog.slice(0, 10).forEach((line) => {
      box.appendChild(ui.el('div', 'action-hint', String(line)));
    });
  }
}

function buildVersion(ui, box, sw) {
  box.replaceChildren();
  if (!(sw && sw.ok)) return;

  const live = sw.live || {};
  const candidate = sw.candidate || {};
  const liveRows = [
    ['目录', live.dir || '未返回'],
    ['桥文件行数', live.bridgeLines != null ? String(live.bridgeLines) : '未返回'],
    ['合并标记', boolText(live.hasMergeStatus)],
  ];
  const candRows = [
    ['目录', candidate.dir || '未返回'],
    ['存在', boolText(candidate.exists)],
    ['桥文件行数', candidate.bridgeLines != null ? String(candidate.bridgeLines) : '未返回'],
  ];
  const candNote = ui.el('div', 'action-hint',
    '候选版本需人工准备：把线上目录复制为 qq-bridge-r2，面板不代做候选准备与自动切换。');

  const grid = ui.el('div', 'block-grid c2');
  const liveCell = ui.el('div');
  liveCell.appendChild(readoutBoard(ui, PAIR_COLS, liveRows.map(([l, v]) => [l, v]), false));
  const candCell = ui.el('div');
  candCell.appendChild(readoutBoard(ui, PAIR_COLS, candRows.map(([l, v]) => [l, v]), false));
  candCell.appendChild(candNote);
  grid.appendChild(liveCell);
  grid.appendChild(candCell);
  box.appendChild(grid);
}

/* 切换计划：线上 vs 候选目录 / 行数差异；文件清单接口未下发，只展示已有字段。 */
function fillPlan(ui, box, sw) {
  box.replaceChildren();
  const live = (sw && sw.live) || {};
  const cand = (sw && sw.candidate) || {};
  const rows = [
    ['线上目录', live.dir || '—'],
    ['线上行数', live.bridgeLines != null ? String(live.bridgeLines) : '—'],
    ['候选目录', cand.dir || '—'],
    ['候选存在', cand.exists === true ? '是' : '否'],
    ['候选行数', cand.bridgeLines != null ? String(cand.bridgeLines) : '—'],
  ];
  if (live.bridgeLines != null && cand.bridgeLines != null && cand.bridgeLines >= 0) {
    rows.push(['行数差异', (cand.bridgeLines - live.bridgeLines) + ' 行']);
  }
  rows.forEach(([k, v]) => {
    const line = ui.el('div', 'info-row');
    line.appendChild(ui.el('span', 'info-label', k));
    line.appendChild(ui.el('span', 'info-value', v));
    box.appendChild(line);
  });
  box.appendChild(ui.el('div', 'action-hint', '候选文件清单未由接口下发；差异以目录与行数为准。'));
}

/* 切换操作块：只读计划读数 + 桥重启按钮（两步内联确认）+ 宿主统一渲染的动作按钮。
   原「获取一次性 token / 查看切换计划 / 执行切换 / 回滚」四枚自造按钮已下线：
   token 由统一写闸签发，计划数据改为常显，写动作只剩 actions[] 里那三条。 */
function buildActionSection(ui, ctx, sw, actBox) {
  actBox.replaceChildren();

  const planBox = ui.el('div', 'ro-detail');
  fillPlan(ui, planBox, sw);
  actBox.appendChild(planBox);

  /* 桥重启：首点武装、ttl 内二点才触发；操作中按钮由 postWithWriteGate 禁用防连点，
     返回后立刻刷新一次状态。路由 POST /api/bridge/service，body { action: 'restart' }。 */
  const restartRow = compactRow(ui);
  const restartStatus = ui.el('div', 'setting-result');
  restartStatus.style.display = 'block';
  restartStatus.setAttribute('role', 'status');
  restartStatus.setAttribute('aria-live', 'polite');
  const restartBtn = actionButton(ui, '重启桥', 'is-warn');
  restartBtn.title = '重启 QQ 桥：先隐藏再优雅停，失败才强杀';
  const confirmRestart = createInlineConfirm(restartBtn, { confirmText: '再点确认重启', ttlMs: 3000 });
  confirmRestart.onClick(async () => {
    const res = await postWithWriteGate(ctx, {
      pluginId: BRIDGE_PLUGIN_ID,
      family: BRIDGE_SERVICE_FAMILY,
      action: BRIDGE_SERVICE_FAMILY,
      url: BRIDGE_SERVICE_PATH,
      method: 'POST',
      body: { action: 'restart' },
      buttonEl: restartBtn,
      lockKey: 'bridge:service:restart',
      timeoutMs: 20_000,
      busyText: '重启中…',
    });
    if (!res.ok) {
      setResult(restartStatus, '重启桥失败：' + (res.error || '未知错误'), false);
      return;
    }
    setResult(restartStatus, '重启桥完成', true);
    if (typeof ctx.refresh === 'function') void ctx.refresh();
  });
  restartRow.appendChild(restartBtn);
  actBox.appendChild(restartRow);
  actBox.appendChild(restartStatus);

  const actions = ctx.actions && typeof ctx.actions.render === 'function' ? ctx.actions : null;
  if (!actions) {
    if (!warnedNoActions) {
      warnedNoActions = true;
      console.warn('[bridge] 宿主未提供 ctx.actions.render，动作按钮不渲染（声明见 manifest.actions[]）');
    }
    actBox.appendChild(ui.el('div', 'action-hint', '动作按钮由宿主统一渲染；当前宿主未提供 ctx.actions，本页不显示按钮。'));
    return;
  }

  const host = compactRow(ui);
  actBox.appendChild(host);
  /* 桥页无多选目标：selection 恒为空，宿主按 enableWhen 自行决定可用性。 */
  actions.render(host, { selection: [] });
  actBox.appendChild(ui.el('div', 'action-hint', '写动作经统一门链：一次性 token 绑定动作族、同一时刻单飞。'));
}

/* ---- W34-P1-C：单 VIVIAN 手动交接 / 自动存档点 / 局域网互通 ---- */

function buildHolderBlock(ui, ctx, box, h) {
  box.replaceChildren();
  const rows = [
    ['selfId', h.selfId],
    ['platform', h.platform],
    ['active/standby', h.modeText],
    ['holder', h.holder],
    ['lastHandoff', h.lastHandoffText],
  ];
  box.appendChild(readoutBoard(ui, PAIR_COLS, rows, false));

  if (h.orphaned) {
    box.appendChild(ui.el('div', 'action-hint', '对端失联（orphaned: true）：必须人工确认，绝不自动切换。'));
  }
  if (!h.ok) {
    box.appendChild(ui.el('div', 'action-hint',
      '交接状态接口未就绪' + (h.error ? '（' + h.error + '）' : '') + '；写动作暂不可用，避免盲切。'));
  }

  const actionRow = compactRow(ui);
  const status = ui.el('div', 'setting-result');
  status.style.display = 'block';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const confirmHost = ui.el('div');

  const switchBtn = actionButton(ui, '手动授权交接给对端', 'is-warn');
  switchBtn.disabled = !h.ok;
  switchBtn.title = h.ok ? '需确认：先打存档点 → 同步连续记忆 → 切换主脑' : '交接状态接口未就绪';
  switchBtn.addEventListener('click', () => {
    openConfirm(ui, confirmHost, {
      head: '确认手动交接「单 VIVIAN」？',
      note: '先打存档点 → 同步连续记忆 → 切换主脑。不会自动执行，只有点「确认交接」才发请求。',
      okLabel: '确认交接',
      onConfirm: () => {
        void runHandoffAction(ctx, status, '手动交接', { action: 'switch', confirm: true });
      },
    });
  });
  actionRow.appendChild(switchBtn);

  if (h.orphaned) {
    const recoverBtn = actionButton(ui, '异常接管', 'is-warn');
    recoverBtn.disabled = !h.ok;
    recoverBtn.title = '对端失联时人工接管；不会自动切换';
    recoverBtn.addEventListener('click', () => {
      openConfirm(ui, confirmHost, {
        head: '确认异常接管？',
        note: '仅在确认对端失联后执行 recover：接管主脑并保留现场记录。本操作不会自动触发。',
        okLabel: '异常接管',
        onConfirm: () => {
          void runHandoffAction(ctx, status, '异常接管', { action: 'recover', confirm: true });
        },
      });
    });
    actionRow.appendChild(recoverBtn);
  }

  box.appendChild(actionRow);
  box.appendChild(confirmHost);
  box.appendChild(status);
}

function buildCheckpointBlock(ui, ctx, box, h) {
  box.replaceChildren();
  const cp = h.checkpoint;
  const rows = [
    ['最近存档点', cp.atText],
    ['档位', cp.tierText],
    ['SHA256 校验', cp.shaText + ' · ' + cp.verifiedText],
    ['异机镜像', cp.mirrorText],
  ];
  box.appendChild(readoutBoard(ui, PAIR_COLS, rows, false));
  box.appendChild(ui.el('div', 'action-hint', '自动策略：每 6h 脏检查；手动交接前强制生成存档点。'));

  const actionRow = compactRow(ui);
  const status = ui.el('div', 'setting-result');
  status.style.display = 'block';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const checkpointBtn = actionButton(ui, '立即生成存档点', 'is-primary');
  checkpointBtn.disabled = !h.ok;
  checkpointBtn.title = h.ok ? '立即生成存档点并校验 SHA256' : '交接状态接口未就绪';
  checkpointBtn.addEventListener('click', () => {
    void runHandoffAction(ctx, status, '生成存档点', {
      action: 'checkpoint', confirm: true,
    });
  });
  actionRow.appendChild(checkpointBtn);
  box.appendChild(actionRow);
  box.appendChild(status);
}

function buildWorkersBlock(ui, ctx, box, h) {
  box.replaceChildren();
  const rows = h.workers.map((w) => [w.label, w.addr, w.stateText, w.latencyText]);
  box.appendChild(readoutBoard(ui, WORKER_COLS, rows, true));
  box.appendChild(ui.el('div', 'action-hint',
    '互通节点只做重负载转交与镜像校验；探测失败只影响本块状态，不影响单活交接。'));

  const actionRow = compactRow(ui);
  const status = ui.el('div', 'setting-result');
  status.style.display = 'block';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const probeBtn = actionButton(ui, '刷新互通探测', 'is-ghost');
  probeBtn.disabled = !h.ok;
  probeBtn.title = h.ok ? '重新探测 lmc-vlm / tts / see-peer / phone-tools / mirror-backup' : '交接状态接口未就绪';
  probeBtn.addEventListener('click', () => {
    void runHandoffAction(ctx, status, '互通探测', {
      action: 'probe-workers', confirm: true,
    });
  });
  actionRow.appendChild(probeBtn);
  box.appendChild(actionRow);
  box.appendChild(status);
}

function buildHandoffArea(ui, ctx, area, h) {
  area.replaceChildren();
  const holder = makeBlock(ui, area, '单 VIVIAN 活跃持有者与手动授权切换');
  buildHolderBlock(ui, ctx, holder.body, h);
  const checkpoint = makeBlock(ui, area, '自动存档点（每 6h 脏检查 + 交接前强打）');
  buildCheckpointBlock(ui, ctx, checkpoint.body, h);
  const workers = makeBlock(ui, area, '局域网重负载互通节点');
  buildWorkersBlock(ui, ctx, workers.body, h);
}

function swSignature(sw) {
  if (!(sw && sw.ok)) return 'off';
  const live = sw.live || {};
  const candidate = sw.candidate || {};
  return [
    'on',
    sw.current,
    sw.label,
    sw.busy,
    sw.pendingTokens,
    sw.lastSwitch,
    live.dir,
    live.bridgeLines,
    live.hasMergeStatus,
    candidate.dir,
    candidate.exists,
    candidate.bridgeLines,
    JSON.stringify(sw.auditLog),
  ].join('|');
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

export default {
  stage: 'P2',
  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks');
    const state = {
      mainBox: null, versionBox: null, actBox: null, lastSig: '',
      handoffArea: null, handoffSig: '',
    };
    root.__bridgeState = state;

    const [sw, handoffRaw] = await Promise.all([
      ctx.api.get('/api/bridge/switch'),
      ctx.api.get(HANDOFF_PATH),
    ]);
    const handoff = normalizeHandoff(handoffRaw);

    const mainBlock = makeBlock(ui, root, '当前桥状态');
    state.mainBox = mainBlock.body;
    buildCurrent(ui, state.mainBox, sw);

    const versionBlock = makeBlock(ui, root, '版本对照');
    state.versionBox = versionBlock.body;
    buildVersion(ui, state.versionBox, sw);

    const actBlock = makeBlock(ui, root, '切换操作');
    state.actBox = actBlock.body;
    buildActionSection(ui, ctx, sw, state.actBox);

    const area = ui.el('div', 'handoff-area');
    root.appendChild(area);
    state.handoffArea = area;
    buildHandoffArea(ui, ctx, area, handoff);
    state.handoffSig = handoff.signature;

    /* W124-B：只读遥测块随 root 挂载，实例挂在 root.__w124CoreTelemetry 上（按页隔离）。 */
    const coreTelemetry = createCoreTelemetryBlock(ui);
    root.appendChild(coreTelemetry.section);
    root.__w124CoreTelemetry = coreTelemetry;
    void coreTelemetry.refresh(ctx);

    state.lastSig = swSignature(sw);
    return root;
  },

  async update(ctx, host) {
    const st = host && host.__bridgeState;
    if (!host || !st || !st.mainBox || !st.mainBox.isConnected) return;
    if (host && host.__w124CoreTelemetry) void host.__w124CoreTelemetry.refresh(ctx);
    const [sw, handoffRaw] = await Promise.all([
      ctx.api.get('/api/bridge/switch'),
      ctx.api.get(HANDOFF_PATH),
    ]);
    const handoff = normalizeHandoff(handoffRaw);

    const sig = swSignature(sw);
    const handoffChanged = handoff.signature !== st.handoffSig;
    if (sig === st.lastSig && !handoffChanged) return;

    const scroller = closestScroller(host);
    const prevTop = scroller.scrollTop;
    st.lastSig = sig;
    st.handoffSig = handoff.signature;
    buildCurrent(ctx.ui, st.mainBox, sw);
    if (st.versionBox && st.versionBox.isConnected) buildVersion(ctx.ui, st.versionBox, sw);
    if (st.handoffArea && st.handoffArea.isConnected) {
      buildHandoffArea(ctx.ui, ctx, st.handoffArea, handoff);
    }
    scroller.scrollTop = prevTop;
  },
};
