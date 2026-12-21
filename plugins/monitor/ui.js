/**
 * monitor · 监看端 WebUI 整页嵌入。
 * 数据取自 /api/monitor/status：
 *   upstream {port, up, latencyMs, probedAt} / mirror {port, requestedPort, up, iframeUrl, reason?} /
 *   links {bridge:{port,up}, cast:{port,up}} / actions {start}
 * 页面结构：顶部状态条（3150 灯 + 延迟 + 最近探测时间）→ 中间 iframe → 底部链路行
 * （本机 3150 监看端 → 插件镜像 3151 → 投屏端口动态取自 status，三盏 6×6 灯）。
 * R-F6：DOM 引用按页实例隔离（WeakMap，key = render 根节点）；复用缓存 DOM 的路径先查
 *   isConnected，孤儿节点一律重建。禁止模块级变量长期持有 DOM 节点。
 * update(ctx, host)：轮询增量，只原地改灯态/端口文案/空态；签名未变 DOM 零变化；
 * 不调壳层整轮刷新入口，不整页重建，不发 fetch（取数只走 ctx.api.get）。
 *
 * 动作按钮（契约 v1.3 §2.1）：本页**不造按钮**。写动作（拉起上游）声明在
 * manifest.actions[]，由宿主 ctx.actions.render(host, { selection }) 统一渲染四档样式、
 * 可用性求值、点前确认与点后审计。宿主未提供 ctx.actions 时不画任何按钮，
 * 只 console.warn 一次 —— 不许回退到自造按钮。
 */

'use strict';

import { createPollGuard } from '../_shared/poll-guard.js';

const LOAD_TIMEOUT_MS = 12_000;

/** 渲染器缺席只提示一次：避免每 5 秒轮询刷满控制台。 */
let warnedNoActionRenderer = false;

/** host(根节点) → 本页实例状态；切页后旧 root 出 DOM，state 随 WeakMap 回收。 */
const states = new WeakMap();

function createState(ctx) {
  return {
    ctx,
    root: null,
    bar: null,
    stage: null,
    lampUp: null,
    lampUpLink: null,
    lampMirror: null,
    lampCast: null,
    latencyEl: null,
    probedEl: null,
    frame: null,
    frameUrl: '',
    overlay: null,
    overlayMsg: null,
    overlayLink: null,
    emptyBox: null,
    actionHandle: null,
    selection: [],
    watchdog: null,
    // 轮询守卫：唯一定时器来源，root 离体后由 poll-guard 自停；随 WeakMap 回收。
    poller: null,
    // 离线态：最后一次成功取数的本地时间戳；offline 标记当前是否处于失联置灰。
    lastSuccessAt: null,
    offline: false,
    // 用量卡片（P1-1）：卡片/表体只挂在 state 上，随 WeakMap 回收
    usageCard: null,
    usageBody: null,
    usageSeen: false,
    lastSig: '',
  };
}

function signature(mr) {
  if (!mr || mr.ok === false) return 'off';
  const m = mr.mirror || {};
  const u = mr.upstream || {};
  const c = (mr.links && mr.links.cast) || {};
  return [
    !!(u.up),
    u.latencyMs == null ? '' : String(u.latencyMs),
    u.probedAt || '',
    m.up === true,
    m.port == null ? '' : String(m.port),
    m.reason || '',
    c.up === true,
    c.port == null ? '' : String(c.port),
  ].join('|');
}

/* 本地时间戳 HH:MM:SS（24h），仅用于离线态「最后成功时间」展示。 */
function fmtClock(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/* 在线：去灰并记录本次成功时刻；失联/失败：置灰，保留最后成功时间供时间戳展示。
   置灰/去灰只走 classList + textContent，不做危险 DOM 注入，不写内联颜色/滤镜/圆角。 */
function markOnline(st) {
  if (!st || !st.root) return;
  st.offline = false;
  st.lastSuccessAt = Date.now();
  st.root.classList.remove('is-offline');
}

function markOffline(st) {
  if (!st || !st.root) return;
  st.offline = true;
  st.root.classList.add('is-offline');
}

/* 离线态时间戳文案：有最后成功时刻就展示，从未连通则降级提示。 */
function offlineStampText(st) {
  if (st.lastSuccessAt == null) return '离线 · 尚未连通';
  return `离线 · 最后成功 ${fmtClock(st.lastSuccessAt)}`;
}

function makeLamp(ui, label) {
  const wrap = ui.el('span', 'sl-lamp');
  wrap.style.display = 'inline-flex';
  wrap.style.alignItems = 'center';
  wrap.style.gap = '6px';
  const led = ui.el('span', 'led state-down');
  const txt = ui.el('span', null, label);
  txt.style.fontSize = '12px';
  txt.style.whiteSpace = 'nowrap';
  wrap.appendChild(led);
  wrap.appendChild(txt);
  return { wrap, led, txt };
}

function setLamp(lamp, up) {
  if (!lamp) return;
  lamp.led.className = up === true ? 'led state-ok' : 'led state-down';
}

function clearWatchdog(st) {
  if (st.watchdog) {
    clearTimeout(st.watchdog);
    st.watchdog = null;
  }
}

function armWatchdog(st) {
  clearWatchdog(st);
  if (st.overlay) st.overlay.style.display = 'none';
  st.watchdog = setTimeout(() => {
    if (st.overlay) st.overlay.style.display = 'flex';
  }, LOAD_TIMEOUT_MS);
}

function onFrameLoad(st) {
  return () => {
    clearWatchdog(st);
    if (st.overlay) st.overlay.style.display = 'none';
  };
}

/* 超时提示层：一句说明 + 一个「打开独立标签页」链接（a 不是按钮，也不触发写动作）。
   iframe 卡住时的兜底出口，不参与动作声明。 */
function ensureOverlay(ui, st) {
  if (st.overlay && st.overlay.isConnected) return st.overlay;
  const overlay = ui.el('div', 'sl-overlay');
  overlay.style.position = 'absolute';
  overlay.style.inset = '0';
  overlay.style.display = 'none';
  overlay.style.flexDirection = 'column';
  overlay.style.alignItems = 'center';
  overlay.style.justifyContent = 'center';
  overlay.style.gap = '10px';
  overlay.style.background = 'var(--bg)';
  const msg = ui.el('span', null, '监看端没响应（3150 可能没起）');
  msg.style.fontSize = '13px';
  msg.style.color = 'var(--fg-3)';
  const link = ui.el('a', 'tool-btn', '打开独立标签页');
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener');
  link.style.display = 'none';
  overlay.appendChild(msg);
  overlay.appendChild(link);
  st.overlay = overlay;
  st.overlayMsg = msg;
  st.overlayLink = link;
  return overlay;
}

function ensureFrame(ui, st, url, attach) {
  // 关键防线：缓存的 frame 若已脱离文档（切页孤儿节点），必须重建到当前 stage。
  if (!st.frame || !st.frame.isConnected) {
    const frame = document.createElement('iframe');
    frame.style.width = '100%';
    frame.style.height = '100%';
    frame.style.border = '0';
    frame.style.display = 'block';
    frame.setAttribute('loading', 'eager');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.addEventListener('load', onFrameLoad(st));
    st.stage.appendChild(frame);
    st.stage.appendChild(ensureOverlay(ui, st));
    st.frame = frame;
  }
  if (st.overlayLink && st.overlayLink.getAttribute('href') !== url) {
    st.overlayLink.setAttribute('href', url);
    st.overlayLink.style.display = '';
  }
  st.frameUrl = url;
  const prev = st.frame.getAttribute('data-base-src');
  if (attach || prev !== url) {
    st.frame.setAttribute('data-base-src', url);
    st.frame.setAttribute('src', url);
    armWatchdog(st);
  }
}

function removeFrame(st) {
  if (st.frame) {
    st.frame.remove();
    st.frame = null;
  }
  if (st.overlay) {
    st.overlay.remove();
    st.overlay = null;
    st.overlayMsg = null;
    st.overlayLink = null;
  }
  st.frameUrl = '';
  clearWatchdog(st);
}

/* 释放声明渲染器交回的一次性句柄：宿主可能在跑确认计时器，切态前先收掉。 */
function disposeActions(st) {
  if (st.actionHandle && typeof st.actionHandle.dispose === 'function') {
    try { st.actionHandle.dispose(); } catch { /* 渲染器自管清理 */ }
  }
  st.actionHandle = null;
}

function hideEmpty(st) {
  if (st.emptyBox) {
    disposeActions(st);
    st.emptyBox.remove();
    st.emptyBox = null;
  }
}

/* 动作区：只给宿主容器，按钮由 ctx.actions.render(host, { selection }) 画。
   渲染器缺席 ⇒ 容器留空 + 只 warn 一次，不回退自造按钮。 */
function buildActionArea(ui, st) {
  const box = ui.el('div');
  box.style.display = 'flex';
  box.style.gap = '10px';
  box.style.alignItems = 'center';
  box.style.flexWrap = 'wrap';

  const actionHost = ui.el('div', 'sl-actions');
  actionHost.style.display = 'inline-flex';
  actionHost.style.alignItems = 'center';
  actionHost.style.gap = '6px';
  box.appendChild(actionHost);

  const actions = st.ctx && st.ctx.actions;
  if (!actions || typeof actions.render !== 'function') {
    if (!warnedNoActionRenderer) {
      warnedNoActionRenderer = true;
      console.warn('[monitor] 宿主未提供 ctx.actions.render：动作按钮不渲染（声明见 manifest.actions[]）');
    }
    return box;
  }
  const handle = actions.render(actionHost, { selection: st.selection || [] });
  st.actionHandle = handle || null;
  if (st.actionHandle && typeof st.actionHandle.onAction === 'function') {
    st.actionHandle.onAction((evt) => {
      if (evt && evt.ok === false) return;
      void refreshStatus(st);
    });
  }
  return box;
}

/* 空态：外层 .sl-empty 容器结构不变；动作区只在「上游未起」时给出。 */
function showEmpty(ui, st, mr, title, hint, reason, withActions) {
  if (!st.emptyBox || !st.emptyBox.isConnected) {
    const emptyBox = ui.el('div', 'sl-empty');
    emptyBox.style.flex = '1 1 auto';
    emptyBox.style.minHeight = '0';
    emptyBox.style.display = 'flex';
    emptyBox.style.alignItems = 'center';
    emptyBox.style.justifyContent = 'center';
    st.stage.appendChild(emptyBox);
    st.emptyBox = emptyBox;
  }
  disposeActions(st);
  st.emptyBox.replaceChildren();
  const detail = reason ? `${hint}（原因：${reason}）` : hint;
  const actionNode = withActions ? buildActionArea(ui, st) : null;
  st.emptyBox.appendChild(ui.emptyState(title, null, detail, actionNode));
}

function applyStatus(ui, st, mr, attach) {
  if (!mr || mr.ok === false) {
    markOffline(st);
    removeFrame(st);
    showEmpty(ui, st, mr, '接口未接入', '状态接口不可用，恢复后此处展示镜像与探活结果。', null, false);
    st.latencyEl.textContent = '—';
    st.probedEl.textContent = offlineStampText(st);
    setLamp(st.lampUp, false);
    setLamp(st.lampUpLink, false);
    setLamp(st.lampMirror, false);
    setLamp(st.lampCast, false);
    return;
  }

  markOnline(st);

  const u = mr.upstream || {};
  const m = mr.mirror || {};
  const c = (mr.links && mr.links.cast) || {};

  setLamp(st.lampUp, u.up === true);
  setLamp(st.lampUpLink, u.up === true);
  setLamp(st.lampMirror, m.up === true);
  setLamp(st.lampCast, c.up === true);
  st.lampCast.txt.textContent = c.up === true ? `投屏 ${c.port || ''}` : '投屏 未配置';

  st.latencyEl.textContent = u.up === true
    ? (u.latencyMs == null ? '—' : `${u.latencyMs} ms`)
    : '未起';
  st.probedEl.textContent = u.probedAt || '';

  if (u.up === true && m.up === true && m.iframeUrl) {
    hideEmpty(st);
    ensureFrame(ui, st, m.iframeUrl, attach);
  } else if (u.up !== true) {
    // 上游（3150）未起：不嵌空白 iframe，出灰态卡 + 声明驱动的「拉起」动作区。
    removeFrame(st);
    showEmpty(ui, st, mr, '监看端 3150 未启动',
      '监看端尚未启动，可在面板内隐藏拉起（后台运行，不弹控制台）。', m.reason || null, true);
  } else {
    removeFrame(st);
    showEmpty(ui, st, mr, '镜像源未起', '镜像监听未起，状态每 5 秒自动重探。', m.reason || null, false);
  }
}

async function refreshStatus(st) {
  if (!st || !st.ctx) return;
  let mr;
  try {
    mr = await st.ctx.api.get('/api/monitor/status');
  } catch {
    // 请求失败必须显式置灰，不能 return 后保留上一次的 iframe/绿灯。
    st.lastSig = 'off';
    applyStatus(st.ctx.ui, st, null, false);
    return;
  }
  st.lastSig = signature(mr);
  applyStatus(st.ctx.ui, st, mr, false);
}

/* ---- 用量卡片：最近对话花费与 KV Cache 命中（P1-1） ----
   取数只走 ctx.api.get（文件头口径：本页不发 fetch / XHR）。
   接口失败 / 超时 / ok:false ⇒ 表内一行灰字「用量接口不可用」，绝不影响 iframe 与三盏灯。 */

/* 常驻轮询周期 10 秒：状态与用量同一脉冲，由 poll-guard 统一驱动（沿用迁移前原节拍）。 */
const POLL_MS = 10_000;
const USAGE_API = '/api/tars/usage/recent-conversations?limit=10&lowCacheThreshold=0.5';
const LOW_CACHE_TIP = '前缀缓存未命中偏高，请检查提示词开头是否混入动态时间戳';
const USAGE_COLUMNS = ['会话', '模型', '轮次', '输入', '缓存读', '输出', '花费', '命中率'];

function fmtTokenCount(value) {
  const n = Number(value) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(Math.round(n));
}

function fmtCost(value) {
  return '¥' + (Number(value) || 0).toFixed(4);
}

function fmtHitRate(value) {
  return ((Number(value) || 0) * 100).toFixed(1) + '%';
}

/* 卡片骨架：表头固定，tbody 由 renderUsageRows 原地 replaceChildren 重填。 */
function buildUsageCard(ui) {
  const card = ui.el('div', 'usage-card');
  card.style.flex = 'none';
  card.style.maxWidth = '100%';
  card.style.minWidth = '0';
  card.style.boxSizing = 'border-box';
  card.style.maxHeight = 'clamp(88px, 22vh, 180px)';
  card.style.overflow = 'auto';
  card.style.padding = '2px 8px 4px';
  card.style.borderBottom = '1px solid var(--line)';
  card.style.fontSize = '12px';

  const table = ui.el('table');
  table.style.width = '100%';
  table.style.borderCollapse = 'collapse';
  table.style.fontFamily = 'var(--font-mono)';
  table.style.fontSize = '12px';

  const head = ui.el('thead');
  const headRow = ui.el('tr');
  for (const name of USAGE_COLUMNS) {
    const th = ui.el('th', null, name);
    th.style.textAlign = name === '会话' || name === '模型' ? 'left' : 'right';
    th.style.color = 'var(--fg-3)';
    th.style.fontWeight = '500';
    th.style.padding = '2px 6px';
    th.style.whiteSpace = 'nowrap';
    headRow.appendChild(th);
  }
  head.appendChild(headRow);
  table.appendChild(head);

  const body = ui.el('tbody');
  table.appendChild(body);
  card.appendChild(table);
  return { card, body };
}

/* 一行灰字兜底：接口不可用 / 无数据，不抛错、不挡住 iframe 与三盏灯。 */
function showUsageNote(ui, body, msg) {
  const tr = ui.el('tr');
  const td = ui.el('td', null, msg); // textContent：绝不用 innerHTML 拼表格（label 来自 key）
  td.colSpan = USAGE_COLUMNS.length;
  td.style.color = 'var(--fg-3)';
  td.style.padding = '2px 6px';
  tr.appendChild(td);
  body.replaceChildren(tr);
}

function renderUsageRows(ui, st, data) {
  const body = st.usageBody;
  if (!body || !body.isConnected) return;
  const convs = data && data.ok === true && Array.isArray(data.conversations) ? data.conversations : [];
  if (convs.length === 0) {
    showUsageNote(ui, body, data && data.ok === true ? '暂无最近用量' : '用量接口不可用');
    return;
  }
  const rows = [];
  for (const c of convs) {
    const tr = ui.el('tr');
    const cells = [
      [c && (c.label || c.sessionKey), 'left'],
      [c && c.model, 'left'],
      [c && c.steps, 'right'],
      [fmtTokenCount(c && c.inputTokens), 'right'],
      [fmtTokenCount(c && c.cacheReadTokens), 'right'],
      [fmtTokenCount(c && c.outputTokens), 'right'],
      [fmtCost(c && c.cost), 'right'],
      [fmtHitRate(c && c.cacheHitRate), 'right'],
    ];
    for (let i = 0; i < cells.length; i += 1) {
      const td = ui.el('td', null, cells[i][0] == null ? '' : String(cells[i][0]));
      td.style.textAlign = cells[i][1];
      td.style.padding = '2px 6px';
      td.style.whiteSpace = 'nowrap';
      if (i === 0 || i === 1) {
        td.style.maxWidth = '200px';
        td.style.overflow = 'hidden';
        td.style.textOverflow = 'ellipsis';
      }
      if (i === cells.length - 1 && c && c.lowCacheAlert === true) {
        td.className = 'badge-danger';
        // 宿主样式里没有 .badge-danger 时，这组内联红底兜底仍然生效（W174-A：色值走 :root 变量，零裸 hex）
        td.style.background = 'rgba(var(--bad-rgb), .18)';
        td.style.color = 'var(--led-dot-bad)';
        td.style.textShadow = '0 0 8px rgba(var(--bad-rgb), .55)';
        td.style.borderRadius = '3px';
        td.setAttribute('title', LOW_CACHE_TIP);
      }
      tr.appendChild(td);
    }
    rows.push(tr);
  }
  body.replaceChildren(...rows);
}

/* isConnected 守卫：render 刚返回时 root 还没进 DOM，这不算「切页」，放行首刷；
   挂上过又离体才是真切页，之后一律不请求。 */
function usageActive(st) {
  if (!st || !st.usageCard) return false;
  if (st.usageCard.isConnected) {
    st.usageSeen = true;
    return true;
  }
  return st.usageSeen !== true;
}

async function refreshUsage(st) {
  if (!st || !st.ctx || !usageActive(st)) return;
  let data = null;
  try {
    data = await st.ctx.api.get(USAGE_API);
  } catch {
    data = null; // 请求失败只落灰字，不影响三盏灯
  }
  if (!st.usageCard || !st.usageCard.isConnected) return; // 请求期间切页：丢弃结果
  renderUsageRows(st.ctx.ui, st, data);
}

export default {
  stage: 'P2',

  async render(ctx) {
    const ui = ctx.ui;
    const st = createState(ctx);

    const root = ui.el('div', 'monitor-page');
    root.style.display = 'flex';
    root.style.flexDirection = 'column';
    root.style.flex = '1 1 auto';
    root.style.minHeight = '0';
    root.style.minWidth = '0';
    root.style.maxWidth = '100%';
    root.style.overflowY = 'auto';

    // ---- 顶部状态条：3150 灯 + 延迟 + 最近探测时间 ----
    const bar = ui.el('div', 'sl-bar');
    bar.style.flex = 'none';
    bar.style.display = 'flex';
    bar.style.alignItems = 'center';
    bar.style.gap = '12px';
    bar.style.flexWrap = 'wrap';
    bar.style.minHeight = '28px';
    bar.style.padding = '2px 8px';
    bar.style.borderBottom = '1px solid var(--line)';

    const lampUp = makeLamp(ui, '3150 监看端');
    const latencyEl = ui.el('span', 'sl-latency');
    latencyEl.style.fontFamily = 'var(--font-mono)';
    latencyEl.style.fontSize = '12px';
    latencyEl.style.color = 'var(--fg-3)';
    latencyEl.style.minWidth = '0';
    latencyEl.textContent = '—';
    const probedEl = ui.el('span', 'sl-probed');
    probedEl.style.fontFamily = 'var(--font-mono)';
    probedEl.style.fontSize = '12px';
    probedEl.style.color = 'var(--fg-3)';
    probedEl.style.minWidth = '0';
    bar.appendChild(lampUp.wrap);
    bar.appendChild(latencyEl);
    bar.appendChild(probedEl);

    // ---- 用量卡片：最近对话花费 + KV Cache 命中（取数走 ctx.api.get，不发 fetch） ----
    const usage = buildUsageCard(ui);
    const usageCard = usage.card;
    st.usageCard = usageCard;
    st.usageBody = usage.body;
    let usageCollapsed = typeof window !== 'undefined' && (window.innerHeight < 740 || window.innerWidth < 820);
    usageCard.style.display = usageCollapsed ? 'none' : '';
    const usageToggleBtn = ui.el('button', 'tool-btn', usageCollapsed ? '展开用量' : '收起用量');
    usageToggleBtn.type = 'button';
    usageToggleBtn.style.marginLeft = 'auto';
    usageToggleBtn.addEventListener('click', () => {
      usageCollapsed = !usageCollapsed;
      usageCard.style.display = usageCollapsed ? 'none' : '';
      usageToggleBtn.textContent = usageCollapsed ? '展开用量' : '收起用量';
    });
    bar.appendChild(usageToggleBtn);

    // ---- 中间 stage：iframe / 空态 ----
    const stage = ui.el('div', 'sl-stage');
    stage.style.position = 'relative';
    stage.style.flex = '1 1 auto';
    stage.style.minHeight = '220px';
    stage.style.minWidth = '0';

    // ---- 底部链路行：3150 监看端 → 3151 镜像 → 投屏（端口取自 status） ----
    const linkRow = ui.el('div', 'sl-links');
    linkRow.style.flex = 'none';
    linkRow.style.display = 'flex';
    linkRow.style.alignItems = 'center';
    linkRow.style.gap = '10px';
    linkRow.style.flexWrap = 'wrap';
    linkRow.style.minHeight = '28px';
    linkRow.style.padding = '2px 8px';
    linkRow.style.borderTop = '1px solid var(--line)';

    const lampUpLink = makeLamp(ui, '3150 监看端');
    const lampMirror = makeLamp(ui, '3151 镜像');
    const lampCast = makeLamp(ui, '投屏 未配置');
    const arrow1 = ui.el('span', null, '→');
    arrow1.style.color = 'var(--fg-3)';
    arrow1.style.fontSize = '12px';
    const arrow2 = ui.el('span', null, '→');
    arrow2.style.color = 'var(--fg-3)';
    arrow2.style.fontSize = '12px';
    linkRow.appendChild(lampUpLink.wrap);
    linkRow.appendChild(arrow1);
    linkRow.appendChild(lampMirror.wrap);
    linkRow.appendChild(arrow2);
    linkRow.appendChild(lampCast.wrap);

    root.appendChild(bar);
    root.appendChild(usageCard);
    root.appendChild(stage);
    root.appendChild(linkRow);

    st.root = root;
    st.bar = bar;
    st.stage = stage;
    st.lampUp = lampUp;
    st.lampUpLink = lampUpLink;
    st.lampMirror = lampMirror;
    st.lampCast = lampCast;
    st.latencyEl = latencyEl;
    st.probedEl = probedEl;
    // 轮询统一交给 createPollGuard：后台标签页零请求、上一轮未回不重叠、root 离体自停、
    // 切回前台且间隔够则补刷一次。本页不另建自管定时器，也不自己判 document.hidden。
    // 守卫只 start 一次；stop() 为终态，root 离体后由守卫自停，不写 stop 后再 start 的死代码。
    st.poller = createPollGuard({
      root,
      intervalMs: POLL_MS,
      task: async () => {
        await refreshStatus(st);
        await refreshUsage(st);
      },
      onError: () => { markOffline(st); },
    });
    st.poller.start();
    void refreshUsage(st);
    states.set(root, st);

    let mr = null;
    try {
      mr = await ctx.api.get('/api/monitor/status');
    } catch {
      mr = null;
    }
    st.lastSig = signature(mr);
    applyStatus(ui, st, mr, true);
    return root;
  },

  async update(ctx, host) {
    const st = states.get(host);
    if (!st) return;
    void refreshUsage(st);
    st.ctx = ctx;
    let mr;
    try {
      mr = await ctx.api.get('/api/monitor/status');
    } catch {
      st.lastSig = 'off';
      applyStatus(ctx.ui, st, null, false);
      return;
    }
    const sig = signature(mr);
    if (sig === st.lastSig) return;
    st.lastSig = sig;
    applyStatus(ctx.ui, st, mr, false);
  },
};
