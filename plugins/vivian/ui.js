/**
 * vivian · VIVIAN 智能体运行面（3220）面板页。
 *
 * 数据取自 /api/vivian/status：
 *   running / httpStatus / pid / latencyMs / lastError / target{url} /
 *   embed{known, allowed, xFrameOptions, cspFrameAncestors, reason} / descriptorConfigured
 *
 * 呈现口径：
 *  - 服务在跑且嵌入判定 allowed=true ⇒ iframe 内嵌 + 状态条 + 重载；
 *  - 服务在跑但判定 allowed=false ⇒ 不嵌，出降级卡：写明是哪条响应头挡住（XFO / CSP），
 *    并给「新标签页打开」出口；不做静默降级；
 *  - 服务未起 ⇒ 空态卡 + 声明驱动的动作区；动作按钮不在本页自造。
 *
 * R-F6：DOM 引用按页实例隔离（WeakMap，key = render 根节点）；孤儿节点一律重建。
 * 不持有 token；取数走 ctx.api.get，写动作走宿主 ctx.actions.render。
 */

import { resolveAgentName, agentNameMissing } from '../_shared/agent-name.js';
import { postWithWriteGate } from '../_shared/write-client.js';

'use strict';

const LOAD_TIMEOUT_MS = 12_000;

let warnedNoActionRenderer = false;

/** host(根节点) → 本页实例状态；切页后旧 root 出 DOM，state 随 WeakMap 回收。 */
const states = new WeakMap();

function createState(ctx) {
  return {
    ctx,
    root: null,
    bar: null,
    stage: null,
    lamp: null,
    latencyEl: null,
    probedEl: null,
    badgeEl: null,
    actionHost: null,
    actionHandle: null,
    frame: null,
    frameUrl: '',
    surface: { url: '', baseUrl: '', tokenSource: 'none', reason: null },
    overlay: null,
    overlayMsg: null,
    overlayLink: null,
    fallbackBox: null,
    watchdog: null,
    lastSig: '',
    // 双视图：默认 TUI；原生视图走既有 iframe 路径。不做持久化，每次进页回 TUI。
    view: 'tui',
    tuiBox: null,
    tuiFrame: null,
    tuiRows: null,
    toggleGroup: null,
    toggleTui: null,
    toggleNative: null,
    lastMr: null,
    // 会话流：/api/vivian/session 归一化记录 + 增量轮询游标；不持有票据。
    records: [],
    sessionId: null,
    sessionTitle: null,
    lastSeq: -1,
    sessionReason: null,
    streamHandle: null,
    sessionTimer: null,
    sessionLoad: null,
    sessionLoaded: false,
    // 来源过滤：'all' 或四类来源之一；仅作用于 TUI 会话流，原生视图不参与。
    sourceFilter: 'all',
    // TUI 三档视图：'compact'（精简扫读）/ 'full'（完整过程）/ 'raw'（原始 Raw）；不做持久化。
    tierMode: 'compact',
    // 降级诊断：非静默记录最近 20 条；顶部横幅同一时刻只挂一条。
    diagLog: [],
    diagCount: 0,
    banner: null,
    bannerTimer: null,
  };
}

function signature(mr) {
  if (!mr || mr.ok === false) return 'off';
  const e = mr.embed || {};
  return [
    mr.running === true,
    mr.authGated === true,
    mr.httpStatus == null ? '' : String(mr.httpStatus),
    mr.latencyMs == null ? '' : String(mr.latencyMs),
    mr.lastError || '',
    mr.manifestConfigured === true,
    mr.configError || '',
    e.known === true,
    e.allowed === true,
    e.reason || '',
    mr.pid == null ? '' : String(mr.pid),
    mr.probedAt || '',
    (mr.surface && mr.surface.tokenSource) || '',
  ].join('|');
}

function humanizeError(lastError) {
  if (!lastError) return null;
  if (lastError === 'connection_refused') return '连接被拒绝（3220 未监听）';
  if (lastError === 'timeout') return '探测超时（1500ms 内无响应）';
  if (lastError.startsWith('unreachable:')) return `网络不可达：${lastError.slice('unreachable:'.length)}`;
  return lastError;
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

/** 降级诊断：非静默记录最近 20 条并 console.warn；st 为空直接返回，不抛。 */
function noteDegrade(st, scope, err) {
  if (!st) return;
  const message = err instanceof Error ? err.message : (err == null ? 'unknown' : String(err));
  if (!Array.isArray(st.diagLog)) st.diagLog = [];
  st.diagLog.push({ at: new Date().toISOString(), scope: scope || 'unknown', message });
  if (st.diagLog.length > 20) st.diagLog.shift();
  st.diagCount = (st.diagCount || 0) + 1;
  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn('[vivian/ui] ' + (scope || 'unknown') + ' 降级：' + message);
  }
}

const BANNER_BORDER = { info: 'var(--led)', warn: 'var(--warn)', bad: 'var(--bad)' };
const BANNER_MAX_CHARS = 160;

function clearBannerTimer(st) {
  if (st && st.bannerTimer) {
    clearTimeout(st.bannerTimer);
    st.bannerTimer = null;
  }
}

function clearBanner(st) {
  if (!st || !st.banner) return;
  clearBannerTimer(st);
  st.banner.style.display = 'none';
  st.banner.replaceChildren();
}

/**
 * 顶部横幅：同一时刻只显示一条。文本只进 textContent，全文放 title；
 * 重试按钮回调 refreshStatus；关闭按钮清横幅。禁止 HTML 注入类接口。
 */
function showBanner(st, level, text, withRetry) {
  if (!st || !st.banner) return;
  const ui = st.ctx && st.ctx.ui;
  if (!ui) return;
  clearBannerTimer(st);
  const full = String(text || '');
  const clipped = full.length > BANNER_MAX_CHARS ? full.slice(0, BANNER_MAX_CHARS) + '…' : full;
  const banner = st.banner;
  banner.style.display = 'flex';
  banner.style.alignItems = 'center';
  banner.style.gap = '8px';
  banner.style.padding = '4px 8px';
  banner.style.fontSize = '12px';
  // 轻量样式：不再是 data-wf="frame" 的整块面板，只留上下细分隔线 + 左侧按级别的色条。
  banner.removeAttribute('data-wf');
  banner.style.background = 'transparent';
  banner.style.border = 'none';
  banner.style.borderTop = '1px solid var(--wf-border)';
  banner.style.borderBottom = '1px solid var(--wf-border)';
  banner.style.borderLeft = '2px solid ' + (BANNER_BORDER[level] || 'var(--wf-border)');
  banner.replaceChildren();

  const textEl = ui.el('span', null, clipped);
  textEl.style.flex = '1';
  textEl.style.minWidth = '0';
  textEl.style.overflow = 'hidden';
  textEl.style.textOverflow = 'ellipsis';
  textEl.style.whiteSpace = 'nowrap';
  textEl.title = full;
  banner.appendChild(textEl);

  if (withRetry) {
    const retryBtn = ui.el('button', 'tool-btn', '重试');
    retryBtn.type = 'button';
    retryBtn.addEventListener('click', () => { void refreshStatus(st); });
    banner.appendChild(retryBtn);
  }
  const closeBtn = ui.el('button', 'tool-btn', '×');
  closeBtn.type = 'button';
  closeBtn.addEventListener('click', () => clearBanner(st));
  banner.appendChild(closeBtn);
}

/**
 * 状态探测结果分流到横幅。
 * 卡面校正：ctx.api.get 从不抛异常——失败被 requestJson resolve 成
 * { ok:false, error:'HTTP <status>' | 'timeout' | 'aborted' | 'bad path' | <err.message> }；
 * 这里同时覆盖两条路径：catch 兜底真实 throw（err），以及 mr.ok === false 的静默失败（mr）。
 * reloading / authGated 都是正常响应字段，不是错误。
 */
function probeBanner(st, mr, err) {
  if (!st) return;
  const errMsg = err instanceof Error ? err.message : (err ? String(err) : '');
  const mrErr = (mr && typeof mr.error === 'string') ? mr.error : '';

  // 用户主动取消：不显示横幅。
  if (/aborted/i.test(errMsg) || mrErr === 'aborted') { clearBanner(st); return; }

  // 鉴权门（401/403）：引擎在线但本机访问票据失效——这是常规态，不是异常，
  // 不再刷横幅（原本每轮状态轮询都会弹一条「需刷新本机访问票据」，纯噪声）。
  const gated = (mr && mr.authGated === true)
    || /^HTTP 40[13]\b/.test(mrErr) || /^HTTP 40[13]\b/.test(errMsg);
  if (gated) { clearBanner(st); return; }

  // 脑区热重载中：正常过渡态，自动恢复。
  const reloading = !!(mr && (mr.state === 'reloading' || mr.reloading === true));
  if (reloading) {
    showBanner(st, 'warn', '脑区热重载中，自动恢复', true);
    clearBannerTimer(st);
    st.bannerTimer = setTimeout(() => clearBanner(st), 8000);
    return;
  }

  // 其它失败：5xx / timeout / 网络错误 / 真实 throw。
  if (!mr || mr.ok === false || err) {
    const summary = mrErr || errMsg || '未知错误';
    const detail = (mr && mr.statusMeta && mr.statusMeta.detail) || '';
    const text = '/api/vivian/status 请求失败：' + summary + (detail ? '（' + detail + '）' : '');
    showBanner(st, 'bad', text, true);
    return;
  }

  // 正常响应：清掉旧横幅。
  clearBanner(st);
}

function ensureOverlay(ui, st, url) {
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
  const msg = ui.el('span', null, '页面加载较慢或被嵌入策略拦截');
  msg.style.fontSize = '13px';
  msg.style.color = 'var(--fg-3)';
  const link = ui.el('a', 'tool-btn', '打开独立标签页');
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener');
  link.setAttribute('href', url);
  overlay.appendChild(msg);
  overlay.appendChild(link);
  st.overlay = overlay;
  st.overlayMsg = msg;
  st.overlayLink = link;
  return overlay;
}

function ensureFrame(ui, st, url, attach) {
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
    st.stage.appendChild(ensureOverlay(ui, st, url));
    st.frame = frame;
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

/** TUI 视图容器：复用 tui-log.css 的 tlx 框类名（不调日志流 builder），内层自滚，外层不出条。 */
function ensureTuiBox(ui, st) {
  if (!st.tierMode) st.tierMode = 'compact';
  if (st.tuiBox && st.tuiBox.isConnected) return st.tuiBox;

  /* 高度接力：本页 stage 是 block（非 flex 容器），scope 的 flex:1 不生效；
     这里内联绝对定位吃满 stage（stage 已 position:relative），框体不被内容顶高，
     内部 .tlx-stream 自滚，外层不出条。 */
  const scope = ui.el('div', 'tui-scope sl-tui');
  scope.style.position = 'absolute';
  scope.style.inset = '0';
  scope.style.minHeight = '0';
  scope.style.width = '100%';
  scope.style.display = 'flex';
  scope.style.flexDirection = 'column';
  scope.style.overflow = 'hidden';

  const frame = ui.el('div', 'tlx-frame');
  frame.style.flex = '1 1 auto';
  frame.style.minHeight = '0';
  frame.style.width = '100%';
  frame.style.display = 'flex';
  frame.style.flexDirection = 'column';

  // 标题行：单行左对齐等宽，无装饰角；外框由 .tui-scope 的 1px CSS 边框承担，
  // 标题与内容之间的分隔线走 .tlx-title 的 border-bottom（CSS，不拼字符框）。
  const titleRow = ui.el('div', 'tlx-title');
  const titleName = ui.el('span', 'tlx-title-name', ' ');
  titleRow.appendChild(titleName);

  // 来源过滤条：全部 / QQ / 聊天 / 陪看；自造按钮，样式沿用 tool-btn / state-on。
  const filterRow = ui.el('div', 'tlx-source-filter');
  filterRow.style.display = 'inline-flex';
  filterRow.style.gap = '4px';
  filterRow.style.padding = '2px 2ch';
  const chipBtns = {};
  for (const chip of SOURCE_CHIPS) {
    const btn = ui.el('button', 'tool-btn', chip.label);
    btn.type = 'button';
    btn.classList.toggle('state-on', chip.key === st.sourceFilter);
    btn.addEventListener('click', () => setSourceFilter(st, chip.key));
    filterRow.appendChild(btn);
    chipBtns[chip.key] = btn;
  }

  // W182-C：三档视图切换（精简扫读 / 完整过程 / 原始 Raw），纯 DOM 构造、不拼 HTML。
  const modeRow = ui.el('div', 'tui-mode-tabs');
  modeRow.setAttribute('role', 'tablist');
  const modeBtns = {};
  const modes = (globalThis.__TuiLog && globalThis.__TuiLog.TUI_MODE_OPTIONS) || [
    { id: 'compact', label: '精简扫读' },
    { id: 'full', label: '完整过程' },
    { id: 'raw', label: '原始 Raw' },
  ];
  for (const opt of modes) {
    const btn = ui.el('button', 'tui-mode-tab', opt.label);
    btn.type = 'button';
    btn.setAttribute('aria-selected', opt.id === (st.tierMode || 'compact') ? 'true' : 'false');
    btn.addEventListener('click', () => setTierMode(st, opt.id));
    btn.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); setTierMode(st, opt.id); }
    });
    modeRow.appendChild(btn);
    modeBtns[opt.id] = btn;
  }

  const viewport = ui.el('div', 'tlx-viewport');
  const stream = ui.el('div', 'tlx-stream');
  stream.tabIndex = 0;
  viewport.appendChild(stream);

  // 状态栏：纯文本左对齐，去角字符；内容口径不变。
  const status = ui.el('div', 'tlx-status');
  const statusText = ui.el('span', 'tlx-status-text', '');
  status.appendChild(statusText);

  frame.appendChild(titleRow);
  frame.appendChild(filterRow);
  frame.appendChild(modeRow);
  frame.appendChild(viewport);
  frame.appendChild(status);
  scope.appendChild(frame);

  st.tuiBox = scope;
  st.tuiFrame = frame;
  st.tuiRows = { titleName, statusText, stream, initialized: false, filterRow, chipBtns, modeRow, modeBtns };
  st.stage.appendChild(scope);
  return scope;
}

/** 摘除 TUI 盒（原生态挂载前调用，保证两套不同时挂着）。 */
function removeTuiBox(st) {
  stopSessionPoller(st);
  if (st.streamHandle && typeof st.streamHandle.destroy === 'function') {
    try { st.streamHandle.destroy(); } catch (err) { noteDegrade(st, 'session-stream-destroy', err); }
  }
  st.streamHandle = null;
  if (st.tuiBox) {
    st.tuiBox.remove();
    st.tuiBox = null;
    st.tuiFrame = null;
    st.tuiRows = null;
  }
}

/** 展示名串联：agentName → profile id；未取到预设名时标注，不静默错名。 */
function displayNameOf(st, mr) {
  const profileId = (st.ctx && st.ctx.module && st.ctx.module.id) || null;
  const missing = agentNameMissing(mr);
  const name = resolveAgentName(mr, null, profileId);
  return { name: name || profileId || '—', missing };
}

/** 同步壳层提示符行（.tui-prompt-arg）的命令名；宿主提示符默认挂 profile id。 */
function syncPromptName(st, mr) {
  const arg = document.querySelector('.tui-prompt .tui-prompt-arg');
  if (!arg) return;
  const { name, missing } = displayNameOf(st, mr);
  arg.textContent = missing ? `${name} (未取到预设名)` : name;
}

const SESSION_EMPTY_TEXT = {
  'no-session': '未找到会话记录。',
  'session-not-found': '指定会话不存在。',
  'read_failed': '会话读取失败，稍后自动重试。',
  'manifest_missing': '配置未就绪，暂无会话。',
};

function sessionEmptyText(reason) {
  return SESSION_EMPTY_TEXT[reason] || '暂无会话。';
}

const COLLAPSE_LABEL = {
  'request-header': '请求头',
  'request-context': '请求上下文',
  system: '系统消息',
};
const LONG_TEXT_CHARS = 600;
const LONG_TEXT_LINES = 8;

/** 后端 blockType → 流行样式。 */
const FOLD_KIND_MAP = {
  message: 'message',
  reasoning: 'reasoning',
  text: 'assistant-text',
  'tool-call': 'tool-call',
  'tool-result': 'tool-result',
  system: 'system/message',
  'request-header': 'request/header',
  'request-context': 'request/context',
};

/** 来源 → 行首标签；unknown 不挂标签（不喧宾夺主）。取值口径与后端 classifySessionSource 对齐。 */
const SOURCE_TAG_LABEL = {
  'qq-private': '[QQ]',
  'console-chat': '[聊天]',
  'console-watch': '[陪看]',
};

/** TUI 来源过滤条选项；顺序即展示顺序。 */
const SOURCE_CHIPS = [
  { key: 'all', label: '全部' },
  { key: 'qq-private', label: 'QQ' },
  { key: 'console-chat', label: '聊天' },
  { key: 'console-watch', label: '陪看' },
];

/** 归一化记录来源：旧记录缺 source 字段时安全回退 unknown，不报错、不猜测。 */
function sourceOf(rec) {
  return rec && typeof rec.source === 'string' && SOURCE_TAG_LABEL[rec.source] ? rec.source : 'unknown';
}

/** 行首来源标签：unknown / 未知来源不挂载；文本只进 textContent，不拼 HTML。 */
function appendSourceTag(ui, row, source) {
  const label = SOURCE_TAG_LABEL[source];
  if (!label) return null;
  const tag = ui.el('span', `tlx-src-tag tlx-src-${source}`);
  tag.textContent = label;
  tag.style.color = 'var(--tlx-faint)';
  row.appendChild(tag);
  return tag;
}

function shortSessionPrefix(sessionId) {
  const raw = String(sessionId || '').replace(/^session-/, '').trim();
  return raw ? `[${raw.slice(0, 8)}] ` : '';
}

function snapshotParts(text) {
  const header = /^[\t ]*【本次消息快照】[\t ]*\r?\n/m.exec(text);
  if (!header) return null;
  const start = header.index + header[0].length;
  const newline = text.indexOf('\n', start);
  const jsonEnd = newline === -1 ? text.length : newline;
  try {
    const snapshot = JSON.parse(text.slice(start, jsonEnd));
    if (!Array.isArray(snapshot?.messages) || !Array.isArray(snapshot?.recent)) return null;
  } catch {
    return null;
  }
  let end = jsonEnd;
  if (newline !== -1 && text.startsWith('以上消息已提供', newline + 1)) {
    const trailerEnd = text.indexOf('\n', newline + 1);
    end = trailerEnd === -1 ? text.length : trailerEnd;
  }
  return { before: text.slice(0, header.index).trimEnd(), body: text.slice(header.index, end), after: text.slice(end).trimStart() };
}

const RUNTIME_LINES = [
  /^【当前时间】\d{4}\/\d{1,2}\/\d{1,2}[\t ]+\d{1,2}:\d{2}:\d{2}（[^）]+）$/,
  /^【当前角色】.+（完整角色卡请调用 qq_get_prompt 查看）$/,
  /^【你的身份】你在 QQ 上的昵称是.+就是在叫你。$/,
  /^【会话令牌】\*{3}（(?:调用二代状态(?:\/发送)?工具时请在参数中带上此令牌|QQ 工具须使用本次唤醒给出的会话 key 与令牌；缺少或过期时不要猜测、不要切换目标重试)）$/,
  /^【提醒】你还没有完成回合收尾。请调用 qq_set_wake_config .+判断不需要你参与即可收尾。$/,
];

function runtimeParts(text) {
  const parts = [];
  const lines = text.split(/\r?\n/);
  const memoryEntry = /^\[(?:全局|会话|项目)\s*[:：][^\]]+\]\s+\[[^\]]+\]/;
  const memoryStart = lines[0]?.trim() === '可能相关的记忆，仅供参考：' && memoryEntry.test(lines[1]?.trim() || '');
  const add = (label, line) => {
    if (parts.at(-1)?.label === label && parts.length) parts.at(-1).body += '\n' + line;
    else parts.push({ label, body: line });
  };
  let inMemory = memoryStart;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const runtime = RUNTIME_LINES.some(pattern => pattern.test(line));
    if (inMemory && (runtime || /^【[^】]+】/.test(line))) inMemory = false;
    if (!line) {
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      const nextLine = lines[next]?.trim() || '';
      if (inMemory && !memoryEntry.test(nextLine)) inMemory = false;
      const label = inMemory ? '记忆检索' : parts.at(-1)?.label === '运行提示' &&
        RUNTIME_LINES.some(pattern => pattern.test(nextLine)) ? '运行提示' : null;
      while (i < next) add(label, lines[i++]);
      i--;
      continue;
    }
    add(inMemory ? '记忆检索' : runtime ? '运行提示' : null, lines[i]);
  }
  return parts.some(part => part.label) ? parts.filter(part => part.body.trim()) : null;
}

function messageParts(text) {
  const snapshot = snapshotParts(text);
  const split = value => runtimeParts(value) || (value ? [{ body: value }] : []);
  if (!snapshot) return runtimeParts(text);
  return [...split(snapshot.before), { label: '消息快照', body: snapshot.body }, ...split(snapshot.after)];
}

function qqOutgoingText(rec, st) {
  if (rec.name !== 'qq_send_message' && rec.name !== 'mcp__snowluma__qq_send_message') return '';
  let args;
  try { args = JSON.parse(rec.arguments); } catch { return ''; }
  let messages = args?.messages;
  if (typeof messages === 'string' && /^[\["]/.test(messages.trimStart())) {
    try { messages = JSON.parse(messages); } catch (err) { noteDegrade(st, 'qq-outgoing-parse', err); }
  }
  if (typeof messages === 'string') return messages;
  return Array.isArray(messages) && messages.every((message) => typeof message === 'string')
    ? messages.join('\n') : '';
}

function compactDetail(rec, text, st) {
  if (rec.blockType === 'tool-call') {
    return { label: `工具调用 · ${rec.name || 'tool'}`, body: String(rec.arguments ?? ''), outgoing: qqOutgoingText(rec, st) };
  }
  if (rec.blockType === 'reasoning') {
    const firstLine = text.trim().split(/[\r\n]/, 1)[0];
    const preview = Array.from(firstLine).slice(0, 120).join('');
    return { label: `思考 · ${preview}${text.trim().length > preview.length ? '…' : ''}`,
      body: text, oneLine: true, showSession: true };
  }
  if (rec.blockType === 'text') return null;
  if (rec.blockType === 'tool-result' && !rec.isError) {
    return { label: '工具结果', body: text };
  }
  if (rec.blockType === 'message' && /^={3,}\s*长期记忆\s*={3,}[\t ]*(?:\r?\n|$)/.test(text.trimStart())) {
    return { label: '长期记忆', body: text };
  }
  if (rec.blockType === 'message' && /^Current runtime context\. This snapshot supersedes earlier runtime-context snapshots\./.test(text.trimStart())) {
    return { label: '运行上下文', body: text };
  }
  if (Object.hasOwn(COLLAPSE_LABEL, rec.blockType)) {
    return { label: COLLAPSE_LABEL[rec.blockType], body: text };
  }
  if (text.length >= LONG_TEXT_CHARS || text.split('\n').length > LONG_TEXT_LINES) {
    const label = { message: '用户长消息', 'tool-result': '工具失败' }[rec.blockType] || '长文本';
    return { label, body: text, type: rec.blockType !== 'tool-result' };
  }
  return null;
}

function appendCompactDetail(ui, row, detail) {
  if (!detail.body.trim()) {
    row.appendChild(ui.el('span', null, detail.label));
    return;
  }
  const details = ui.el('details', 'sl-tui-detail');
  details.style.display = 'inline-block';
  details.style.maxWidth = '100%';
  details.style.verticalAlign = 'top';
  const summary = ui.el('summary', null, detail.label);
  summary.style.cursor = 'pointer';
  summary.style.overflowWrap = 'anywhere';
  if (detail.oneLine) {
    details.style.display = 'block';
    const preview = ui.el('span', null, detail.label);
    summary.textContent = '';
    preview.style.display = 'inline-block';
    preview.style.maxWidth = 'calc(100% - 2ch)';
    preview.style.verticalAlign = 'top';
    preview.style.whiteSpace = 'nowrap';
    preview.style.overflow = 'hidden';
    preview.style.textOverflow = 'ellipsis';
    summary.appendChild(preview);
  }
  details.appendChild(summary);
  const body = ui.el('div', 'tlx-fold-body');
  body.appendChild(ui.el('span', detail.type ? 'tlx-type-text' : null, detail.body));
  details.appendChild(body);
  row.appendChild(details);
}

function beginTyping(textEl) {
  const details = textEl.closest('.sl-tui-detail');
  if (!details) return;
  details.open = true;
  return () => { details.open = false; };
}

/** 记录 → mountStream 行载荷；折叠内容由本页面决定，共享层负责打字、追加和跟随。 */
function toStreamRow(rec, st) {
  const kind = FOLD_KIND_MAP[rec.blockType] || rec.blockType;
  const cleanText = String(rec.text || '').replace(/^\s*\r?\n+|\r?\n+\s*$/g, '');
  const parts = rec.blockType === 'message' ? messageParts(cleanText) : null;
  const detail = parts ? null : compactDetail(rec, cleanText, st);
  const row = {
    text: cleanText,
    kind,
    isError: !!rec.isError,
    detail,
    parts,
    seq: rec.seq,
    sessionId: rec.sessionId || null,
    sessionPrefix: shortSessionPrefix(rec.sessionId),
    blockIndex: typeof rec.blockIndex === 'number' ? rec.blockIndex : 0,
    collapsible: null,
    source: sourceOf(rec),
  };
  return row;
}

function rowHasVisibleContent(row) {
  return !!(row.kind === 'tool-call' || row.isError || row.text.trim());
}

function renderSessionRow(ui, st, rec, row) {
  row.style.whiteSpace = 'pre-wrap';
  row.style.overflowWrap = 'anywhere';
  if (rec.detail) {
    row.style.color = rec.isError ? 'var(--tlx-red)' : 'var(--tlx-dim)';
    row.style.textShadow = rec.isError ? '0 0 5px rgba(var(--bad-rgb), .32), 0 0 14px rgba(var(--bad-rgb), .10)' : '';
    if (rec.isError) row.style.fontWeight = 'bold';
    const detail = rec.detail.type || rec.detail.showSession
      ? { ...rec.detail, label: `${rec.sessionPrefix}${rec.detail.label}` } : rec.detail;
    appendCompactDetail(ui, row, detail);
    if (detail.outgoing?.trim()) {
      const outgoing = ui.el('div', 'tlx-qq-outgoing');
      outgoing.appendChild(ui.el('span', null, 'QQ 发送内容 · '));
      const message = ui.el('span', null, detail.outgoing);
      message.style.color = 'var(--tlx-fg)';
      outgoing.appendChild(message);
      row.appendChild(outgoing);
    }
    return;
  }
  if (rec.parts) {
    appendSourceTag(ui, row, rec.source);
    for (const { label, body } of rec.parts) {
      const block = ui.el('div');
      const detail = label ? { label, body } : compactDetail({ blockType: 'message' }, body, st);
      if (detail) appendCompactDetail(ui, block, { ...detail, type: false });
      else block.textContent = body;
      row.appendChild(block);
    }
    return;
  }
  if (rec.sessionPrefix) {
    const sp = ui.el('span', 'tlx-sess-prefix', rec.sessionPrefix);
    sp.style.color = 'var(--tlx-faint)';
    row.appendChild(sp);
  }
  appendSourceTag(ui, row, rec.source);
  if (rec.kind === 'message') {
    row.style.color = 'var(--tlx-fg)';
    const g = ui.el('span', 'tlx-src', '> ');
    g.style.color = 'var(--tlx-green)';
    g.style.textShadow = '0 0 5px rgba(var(--ok-rgb), .32), 0 0 14px rgba(var(--ok-rgb), .10)';
    row.appendChild(g);
  } else if (rec.kind === 'tool-result' && rec.isError) {
    row.style.color = 'var(--tlx-red)';
    row.style.textShadow = '0 0 5px rgba(var(--bad-rgb), .32), 0 0 14px rgba(var(--bad-rgb), .10)';
    row.appendChild(ui.el('span', null, rec.text ? `工具失败 · ${rec.text}` : '工具失败'));
    return;
  } else {
    row.style.color = 'var(--tlx-fg)';
  }
  row.appendChild(ui.el('span', 'tlx-type-text', rec.text));
}

/** 共享流缺失时仍使用同一行渲染，不挂光标或跟随滚动。 */
function makeFallbackRow(ui, st, rec) {
  const row = ui.el('div', `tlx-line tlx-session-row tlx-row-${rec.kind || 'line'}`);
  row.style.padding = '0 2ch';
  row.dataset.seq = String(rec.seq);
  row.dataset.blockType = rec.kind;
  if (rec.sessionId) row.dataset.sessionId = String(rec.sessionId);
  renderSessionRow(ui, st, rec, row);
  return row;
}

/** 渲染会话流：优先挂共享 mountStream；缺失时回退纯行渲染。 */
function renderSession(ui, st, delta) {
  const rows = st.tuiRows;
  if (!rows || !rows.stream) return;
  const T = globalThis.__TuiLog;
  const convert = (records) => {
    const tier = st.tierMode || 'compact';
    const out = [];
    for (const rec of records) {
      const t = (T && typeof T.tierOfRecord === 'function') ? T.tierOfRecord(rec) : 'T1';
      if (t === 'T3' && tier !== 'raw') continue;       // 噪音：compact/full 隐藏
      let row = toStreamRow(rec, st);
      if (t === 'T2' && tier === 'compact') {           // 过程：compact 压单行
        const text = String(row.text || '');
        row = { ...row, detail: null, parts: null, text: text.length > 120 ? text.slice(0, 120) + '…' : text };
      }
      if (rowHasVisibleContent(row)) out.push(row);
    }
    return out;
  };
  if (!st.streamHandle && typeof T?.mountStream === 'function') {
    rows.stream.replaceChildren();
    st.streamHandle = T.mountStream(rows.stream, {
      caret: true,
      follow: true,
      beginTyping,
      rowClass: (rec) => `tlx-row-${rec.kind || 'line'}`,
      renderRow: (rec, row) => renderSessionRow(ui, st, rec, row),
    });
    rows.initialized = false;
  }
  const initial = !rows.initialized;
  rows.initialized = true;
  const note = rows.stream.querySelector(':scope > .tlx-log-note');
  if (!st.records.length) {
    const empty = note || ui.el('div', 'tlx-line tlx-log-note');
    empty.style.padding = '0 2ch';
    empty.style.color = 'var(--tlx-faint)';
    empty.textContent = sessionEmptyText(st.sessionReason);
    if (!note) rows.stream.appendChild(empty);
    return;
  }
  note?.remove();
  const incoming = convert(initial ? st.records : delta.incoming);
  const trim = initial ? 0 : convert(delta.removed).length;
  if (st.streamHandle) {
    const handle = st.streamHandle;
    if (trim && !handle.trimStart) {
      handle.reset(convert(st.records)); // 兼容旧版共享脚本；整页刷新后走 trimStart。
      return;
    }
    if (trim) handle.trimStart(trim);
    handle.append(incoming, { instant: initial || delta.historical });
    return;
  }
  for (let i = 0; i < trim; i++) rows.stream.firstElementChild?.remove();
  for (const rec of incoming) rows.stream.appendChild(makeFallbackRow(ui, st, rec));
}

async function loadSession(st) {
  const incr = st.lastSeq >= 0;
  const sessionParam = incr && st.sessionId ? `&afterSession=${encodeURIComponent(st.sessionId)}` : '';
  const sourceParam = st.sourceFilter && st.sourceFilter !== 'all' ? `&source=${encodeURIComponent(st.sourceFilter)}` : '';
  const url = `/api/vivian/session?limit=200${incr ? `&afterSeq=${st.lastSeq}${sessionParam}` : ''}${sourceParam}`;
  const delta = { incoming: [], removed: [], historical: !st.sessionLoaded };
  try {
    const sr = await st.ctx.api.get(url);
    if (sr && sr.ok === true) {
      const sid = sr.sessionId || null;
      const incoming = (Array.isArray(sr.records) ? sr.records : []).map((r) => ({ ...r, sessionId: r.sessionId || sid }));
      st.sessionLoaded = true;
      // 换会话只换游标；即使新的会话暂时没记录，旧消息也不清屏。
      if (sid !== st.sessionId) st.lastSeq = -1;
      if (incoming.length) {
        const keyOf = (r) => `${r.sessionId || ''}:${r.seq}:${typeof r.blockIndex === 'number' ? r.blockIndex : 0}`;
        const seen = new Set(st.records.map(keyOf));
        // 工具调用兜底：同一次调用在 session.v4 里 assistant/message(tool-call) 与 tool/call 各落一条，
        // 后端已按 callId 收口；这里再按 (sessionId, callId) 兜一层，旧缓存 + 增量混拼时也不会渲染两遍。
        const callKeyOf = (r) => (r && r.blockType === 'tool-call' && typeof r.callId === 'string' && r.callId
          ? `${r.sessionId || ''}:${r.callId}`
          : '');
        const seenToolCalls = new Set();
        for (const r of st.records) {
          const ck = callKeyOf(r);
          if (ck) seenToolCalls.add(ck);
        }
        for (const r of incoming) {
          const k = keyOf(r);
          if (seen.has(k)) continue;
          const ck = callKeyOf(r);
          if (ck && seenToolCalls.has(ck)) continue;
          st.records.push(r);
          delta.incoming.push(r);
          seen.add(k);
          if (ck) seenToolCalls.add(ck);
        }
        if (st.records.length > 300) delta.removed = st.records.splice(0, st.records.length - 240);
      }
      st.sessionId = sid;
      for (const r of incoming) st.lastSeq = Math.max(st.lastSeq, Number.isFinite(r.seq) ? r.seq : -1);
      if (typeof sr.title === 'string' && sr.title) st.sessionTitle = sr.title;
      st.sessionReason = null;
    } else {
      st.sessionReason = (sr && sr.reason) || 'read_failed';
    }
  } catch {
    st.sessionReason = 'read_failed';
  }
  return delta;
}

/** 轮询、重载和宿主更新共用同一次拉取，游标与 DOM 按同一顺序推进。 */
function syncSession(st) {
  if (st.sessionLoad) return st.sessionLoad;
  st.sessionLoad = loadSession(st).then((delta) => {
    if (st.view === 'tui') renderSession(st.ctx.ui, st, delta);
  }).finally(() => { st.sessionLoad = null; });
  return st.sessionLoad;
}

/** 清空会话行缓存与增量游标；切换来源过滤时调用，避免旧行与新行混排、重复。 */
function resetSessionCache(st) {
  st.records = [];
  st.lastSeq = -1;
  st.sessionId = null;
  st.sessionLoaded = false;
  const rows = st.tuiRows;
  if (rows) rows.initialized = false;
  if (st.streamHandle) {
    try { st.streamHandle.reset([]); } catch (err) { noteDegrade(st, 'session-stream-reset', err); }
  }
  if (rows && rows.stream) rows.stream.replaceChildren();
}

/** 同步过滤条高亮态。 */
function syncSourceChips(st) {
  const chips = st.tuiRows && st.tuiRows.chipBtns;
  if (!chips) return;
  for (const chip of SOURCE_CHIPS) {
    const btn = chips[chip.key];
    if (btn) btn.classList.toggle('state-on', chip.key === st.sourceFilter);
  }
}

/** 切换来源过滤：重置游标与行缓存后全量重拉；仅 TUI 视图生效，原生视图不参与。 */
function setSourceFilter(st, key) {
  if (!SOURCE_CHIPS.some((c) => c.key === key)) return;
  if (st.sourceFilter === key) return;
  st.sourceFilter = key;
  resetSessionCache(st);
  syncSourceChips(st);
  if (st.view === 'tui') void syncSession(st).catch(console.warn);
}

/** 切换 TUI 三档视图：白名单外回退 compact；整屏重绘走既有 mountStream 重建路径。 */
function setTierMode(st, mode) {
  const allowed = (globalThis.__TuiLog && globalThis.__TuiLog.TUI_VIEW_MODES) || ['compact', 'full', 'raw'];
  const next = allowed.indexOf(mode) >= 0 ? mode : 'compact';
  if (st.tierMode === next) return;
  st.tierMode = next;
  const btns = st.tuiRows && st.tuiRows.modeBtns;
  if (btns) for (const id of Object.keys(btns)) btns[id].setAttribute('aria-selected', id === next ? 'true' : 'false');
  // 整屏重绘：丢句柄、重置初始化标记，沿用既有 mountStream 重建路径。
  if (st.streamHandle && typeof st.streamHandle.destroy === 'function') {
    try { st.streamHandle.destroy(); } catch (err) { noteDegrade(st, 'session-stream-destroy', err); }
  }
  st.streamHandle = null;
  if (st.tuiRows) st.tuiRows.initialized = false;
  if (st.view === 'tui') renderSession(st.ctx.ui, st, { incoming: [], removed: [], historical: true });
}

function stopSessionPoller(st) {
  if (st.sessionTimer) {
    clearInterval(st.sessionTimer);
    st.sessionTimer = null;
  }
  // 后台暂停若绑了 visibilitychange，这里一并摘掉，防监听泄漏
  if (st.sessionVisibilityHandler && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', st.sessionVisibilityHandler);
  }
  st.sessionVisibilityHandler = null;
}

function startSessionPoller(st) {
  stopSessionPoller(st);
  st.sessionTimer = setInterval(() => {
    if (!st.tuiBox || !st.tuiBox.isConnected) {
      stopSessionPoller(st);
      return;
    }
    // 后台标签页不轮询：切回前台由 visibilitychange 立即补一次
    if (typeof document !== 'undefined' && document.hidden) return;
    void syncSession(st).catch(console.warn);
  }, 1500);
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    st.sessionVisibilityHandler = () => {
      if (document.hidden) return;
      if (!st.tuiBox || !st.tuiBox.isConnected) {
        stopSessionPoller(st);
        return;
      }
      void syncSession(st).catch(console.warn);
    };
    document.addEventListener('visibilitychange', st.sessionVisibilityHandler);
  }
}

/** 用既有状态数据填充 TUI；文本只进 textContent，不拼 HTML。 */
function renderTui(ui, st, mr) {
  ensureTuiBox(ui, st);
  const rows = st.tuiRows;
  const { name } = displayNameOf(st, mr);
  rows.titleName.textContent = `DSH · 3220 · ${name}`;

  const running = mr && mr.running === true;
  const latency = mr && mr.running === true
    ? (mr.latencyMs == null ? '—' : `${mr.latencyMs} ms`)
    : '未起';
  const probed = (mr && mr.probedAt) || '—';

  // 当前档位标签：共享层 TUI_MODE_OPTIONS 取不到时回退档位 id。
  const tierOpts = (globalThis.__TuiLog && globalThis.__TuiLog.TUI_MODE_OPTIONS) || [];
  const tierId = st.tierMode || 'compact';
  const tierLabel = (tierOpts.find((o) => o.id === tierId) || {}).label || tierId;

  // 状态栏：running / 延迟 / 探测时间 / 档位 + 切换提示（提示不混进会话流）。
  rows.statusText.textContent = `${running ? 'running' : '未起'} · 延迟 ${latency} · ${probed} · [${tierLabel}] · 按 [原生] 切到 web 界面`;
}

/** 视图切换分段按钮（自造，不进宿主 actions.render）。 */
function ensureToggle(ui, st) {
  if (st.toggleGroup && st.toggleGroup.isConnected) return;
  const group = ui.el('div', 'sl-view-toggle');
  group.style.display = 'inline-flex';
  group.style.gap = '4px';
  group.style.marginLeft = 'auto';

  const tuiBtn = ui.el('button', 'tool-btn', 'TUI');
  tuiBtn.type = 'button';
  tuiBtn.classList.add('state-on');
  const natBtn = ui.el('button', 'tool-btn', '原生');
  natBtn.type = 'button';
  tuiBtn.addEventListener('click', () => setView(st, 'tui'));
  natBtn.addEventListener('click', () => setView(st, 'native'));

  group.appendChild(tuiBtn);
  group.appendChild(natBtn);
  st.toggleGroup = group;
  st.toggleTui = tuiBtn;
  st.toggleNative = natBtn;
}

async function setView(st, view) {
  if (st.view === view) return;
  st.view = view;
  st.toggleTui.classList.toggle('state-on', view === 'tui');
  st.toggleNative.classList.toggle('state-on', view === 'native');
  applyStatus(st.ctx.ui, st, st.lastMr, false);
  if (view === 'tui') {
    // 从原生切回 TUI 立即拉一次会话，按增量追加，不触发整页重置。
    startSessionPoller(st);
    await syncSession(st);
  } else {
    stopSessionPoller(st);
  }
}

function disposeActions(st) {
  if (st.actionHandle && typeof st.actionHandle.dispose === 'function') {
    try { st.actionHandle.dispose(); } catch (err) { noteDegrade(st, 'actions-dispose', err); }
  }
  st.actionHandle = null;
}

function hideFallback(st) {
  if (st.fallbackBox) {
    disposeActions(st);
    st.fallbackBox.remove();
    st.fallbackBox = null;
  }
}

/* 动作区：按钮由宿主 ctx.actions.render 统一渲染；渲染器缺席只 warn 一次，不自造按钮。 */
function buildActionArea(ui, st) {
  const box = ui.el('div');
  box.style.display = 'flex';
  box.style.gap = '10px';
  box.style.alignItems = 'center';
  box.style.flexWrap = 'wrap';
  box.style.minWidth = '0';
  box.style.maxWidth = '100%';

  const actionHost = ui.el('div', 'sl-actions');
  actionHost.style.display = 'flex';
  actionHost.style.flexWrap = 'wrap';
  actionHost.style.alignItems = 'center';
  actionHost.style.gap = '6px';
  actionHost.style.minWidth = '0';
  actionHost.style.maxWidth = '100%';
  box.appendChild(actionHost);
  st.actionHost = actionHost;

  const actions = st.ctx && st.ctx.actions;
  if (!actions || typeof actions.render !== 'function') {
    if (!warnedNoActionRenderer) {
      warnedNoActionRenderer = true;
      console.warn('[vivian] 宿主未提供 ctx.actions.render：动作按钮不渲染（声明见 manifest.actions[]）');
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

function showFallback(ui, st, mr, title, detail, withActions) {
  if (!st.fallbackBox || !st.fallbackBox.isConnected) {
    const box = ui.el('div', 'sl-empty');
    box.style.flex = '1 1 auto';
    box.style.minHeight = '0';
    box.style.display = 'flex';
    box.style.alignItems = 'center';
    box.style.justifyContent = 'center';
    box.style.padding = '16px';
    st.stage.appendChild(box);
    st.fallbackBox = box;
  }
  disposeActions(st);
  st.fallbackBox.replaceChildren();

  const actionNode = withActions ? buildActionArea(ui, st) : null;
  const detailNode = ui.emptyState(title, null, detail, actionNode);

  // 服务在跑时，降级卡附带「新标签页打开」出口（a 不是写动作）；出口地址不带票据。
  if (mr && mr.running === true && (mr.target || {}).url) {
    const openUrl = (st.surface && st.surface.baseUrl) || mr.target.url;
    const { name: fallbackName } = displayNameOf(st, mr);
    const link = ui.el('a', 'tool-btn', `新标签页打开 ${fallbackName}`);
    link.setAttribute('href', openUrl);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener');
    link.style.marginTop = '10px';
    detailNode.appendChild(link);
  }
  st.fallbackBox.appendChild(detailNode);
}

function applyStatus(ui, st, mr, attach) {
  const { name: displayName } = displayNameOf(st, mr);
  if (st.lamp && st.lamp.txt) st.lamp.txt.textContent = `3220 ${displayName}`;
  syncPromptName(st, mr);

  if (!mr || mr.ok === false) {
    removeFrame(st);
    hideFallback(st);
    if (st.view === 'tui') {
      renderTui(ui, st, null);
      st.latencyEl.textContent = '—';
      st.probedEl.textContent = '';
      st.badgeEl.textContent = '待探测';
      setLamp(st.lamp, false);
      return;
    }
    removeTuiBox(st);
    showFallback(ui, st, null, '接口未接入', '状态接口不可用，恢复后此处展示 3220 探活与嵌入结果。', false);
    st.latencyEl.textContent = '—';
    st.probedEl.textContent = '';
    st.badgeEl.textContent = '待探测';
    setLamp(st.lamp, false);
    return;
  }

  const e = mr.embed || {};
  setLamp(st.lamp, mr.running === true);
  st.latencyEl.textContent = mr.running === true
    ? (mr.latencyMs == null ? '—' : `${mr.latencyMs} ms`)
    : '未起';
  st.probedEl.textContent = mr.probedAt || '';

  const sm = mr.statusMeta;
  if (sm && sm.label) {
    st.badgeEl.textContent = String(sm.label);
  } else if (e.allowed === true) {
    st.badgeEl.textContent = mr.authGated === true ? `鉴权门 ${mr.httpStatus ?? ''}`.trim() : '可内嵌';
  } else if (e.allowed === false) {
    st.badgeEl.textContent = '禁止内嵌';
  } else {
    st.badgeEl.textContent = '待探测';
  }

  // TUI 视图：只刷新 TUI 面板，不挂 iframe；原生态下仍走下面既有 iframe / 降级卡逻辑。
  if (st.view === 'tui') {
    hideFallback(st);
    removeFrame(st);
    renderTui(ui, st, mr);
    return;
  }

  removeTuiBox(st);

  if (mr.running === true && e.allowed === true) {
    const surf = st.surface || {};
    if (surf.tokenSource === 'stdout-log' && surf.url) {
      hideFallback(st);
      ensureFrame(ui, st, surf.url, attach);
      return;
    }
    // 嵌入策略允许，但当前实例票据未能可编程取得：明确降级，不静默挂鉴权门。
    removeFrame(st);
    const note = surf.reason || '当前实例的鉴权票据未能从可编程来源取得，iframe 内仍会停在鉴权门。';
    showFallback(ui, st, mr, '面板内可嵌但鉴权未通过', note, false);
    return;
  }

  removeFrame(st);

  if (mr.running === true && e.allowed === false) {
    // 明确降级：哪条头挡住写清，不静默切回独立页。
    const parts = [e.reason || '嵌入被响应头策略拦截'];
    if (e.xFrameOptions) parts.push(`X-Frame-Options: ${e.xFrameOptions}`);
    if (e.cspFrameAncestors) parts.push(`frame-ancestors: ${e.cspFrameAncestors}`);
    showFallback(ui, st, mr, '面板内无法内嵌', parts.join('；'), false);
    return;
  }

  if (mr.running === true) {
    const sm = mr.statusMeta;
    const note = (sm && (sm.detail || sm.hint))
      ? [sm.detail, sm.hint].filter(Boolean).join(' ')
      : (mr.authGated === true
        ? `根路径返回 ${mr.httpStatus}（鉴权门，页面需带 token 查询参数）；可先在新标签页打开。`
        : '嵌入判定尚未就绪，可先在新标签页打开。');
    showFallback(ui, st, mr, (sm && sm.label) || '服务在线', note, false);
    return;
  }

  // 未起：空态 + 动作区；配置缺失时点明 VIVIAN.json 缺口。
  const reason = humanizeError(mr.lastError);
  const hint = mr.manifestConfigured === false
    ? `配置未就绪：${mr.configError || 'VIVIAN.json 缺失或字段无效'}`
    : '运行面尚未启动，可在面板内拉起（后台运行，不弹控制台）。';
  const { name: offlineName } = displayNameOf(st, mr);
  const offlineTitle = (mr.statusMeta && mr.statusMeta.label) || `${offlineName} 3220 未启动`;
  showFallback(ui, st, mr, offlineTitle, reason ? `${hint}（原因：${reason}）` : hint, true);
}

async function loadSurface(st) {
  try {
    const sr = await st.ctx.api.get('/api/vivian/surface');
    if (sr && sr.ok !== false) {
      st.surface = {
        url: sr.url || '',
        baseUrl: sr.baseUrl || '',
        tokenSource: sr.tokenSource || 'none',
        reason: sr.reason || null,
      };
    } else {
      noteDegrade(st, 'surface-read', sr && sr.error);
      st.surface = { url: '', baseUrl: '', tokenSource: 'none', reason: 'surface_read_failed' };
    }
  } catch (err) {
    noteDegrade(st, 'surface-read', err);
    st.surface = { url: '', baseUrl: '', tokenSource: 'none', reason: 'surface_read_failed' };
  }
}

async function refreshStatus(st) {
  if (!st || !st.ctx) return;
  let mr;
  try {
    mr = await st.ctx.api.get('/api/vivian/status');
  } catch (err) {
    probeBanner(st, null, err);
    return;
  }
  probeBanner(st, mr, null);
  await loadSurface(st);
  st.lastSig = signature(mr);
  st.lastMr = mr;
  applyStatus(st.ctx.ui, st, mr, false);
  if (st.view === 'tui') await syncSession(st);
}

/* ------------------------------------------------------------------ */
/* W230-B · BiliContext 水位只读条（方形 LED，零圆角；GET /api/vivian/bili-status） */
/* ------------------------------------------------------------------ */

function w230FmtK(n) {
  const num = Number(n) || 0;
  return `${Math.round(num / 1000)}K`;
}

/**
 * 构造紧凑单行读数条：LED + 文案；paint 只改文本与照明色，不写 DOM 结构。
 * 挂载后由 render 首刷与 update 周期刷共同驱动，页面隐藏时跳过。
 */
function createBrainRouteBar(ui, ctx) {
  const bar = ui.el('div', 'vivian-brain-route-bar');
  bar.style.cssText = 'display:flex;align-items:center;gap:8px;min-height:26px;padding:2px 8px;border-bottom:1px solid var(--line);background:var(--bg);font-size:11px;color:var(--fg-2);flex-wrap:wrap;';
  const badge = ui.el('span', 'vivian-br-badge', '路由: 云端主脑 · 大小脑分离');
  badge.style.cssText = 'font-weight:600;color:var(--fg-2);';
  const selectCss = 'padding:2px 6px;border:1px solid var(--line);font-size:11px;background:var(--bg-2);color:var(--fg);cursor:pointer;';
  const lblSource = ui.el('label', 'vivian-br-lbl', '主脑');
  lblSource.style.cssText = 'display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--fg-3);';
  const selSource = ui.el('select', 'sl-select vivian-br-source');
  selSource.style.cssText = selectCss;
  selSource.setAttribute('aria-label', '主脑路由');
  const optCloud = ui.el('option', '', '云端主脑');
  optCloud.value = 'cloud';
  const optLocal = ui.el('option', '', '本地 LMC (:8080)');
  optLocal.value = 'local';
  selSource.appendChild(optCloud);
  selSource.appendChild(optLocal);
  lblSource.appendChild(selSource);

  const lblSplit = ui.el('label', 'vivian-br-lbl', '大小脑');
  lblSplit.style.cssText = 'display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--fg-3);';
  const selSplit = ui.el('select', 'sl-select vivian-br-split');
  selSplit.style.cssText = selectCss;
  selSplit.setAttribute('aria-label', '大小脑分离模式');
  const optSplit = ui.el('option', '', '大小脑分离 (小脑 :8085)');
  optSplit.value = 'split';
  const optMerged = ui.el('option', '', '大小脑合一 (停 :8085)');
  optMerged.value = 'merged';
  selSplit.appendChild(optSplit);
  selSplit.appendChild(optMerged);
  lblSplit.appendChild(selSplit);

  const hint = ui.el('span', 'vivian-br-hint', '');
  hint.style.cssText = 'font-size:11px;color:var(--fg-3);';
  bar.appendChild(badge);
  bar.appendChild(lblSource);
  bar.appendChild(lblSplit);
  bar.appendChild(hint);
  let busy = false;
  let lastSource = 'cloud';
  let lastSplit = 'split';
  function formatShortTime(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleTimeString('zh-CN', { hour12: false });
    } catch (err) {
      void err;
      return '';
    }
  }
  function paint(snap) {
    const stName = snap && snap.state ? snap.state : 'CLOUD_PRIMARY';
    const eff = snap && snap.effective ? snap.effective : 'cloud';
    const isLocal = eff === 'local_lmc' || eff === 'local_split';
    const isSplit = typeof (snap && snap.splitCerebellum) === 'boolean'
      ? snap.splitCerebellum
      : (eff === 'local_split' || eff === 'cloud');
    lastSource = isLocal ? 'local' : 'cloud';
    lastSplit = isSplit ? 'split' : 'merged';
    selSource.value = lastSource;
    selSplit.value = lastSplit;
    selSource.disabled = busy;
    selSplit.disabled = busy;
    selSource.style.borderColor = isLocal ? 'var(--ok)' : 'var(--line)';
    selSplit.style.borderColor = isSplit ? 'var(--ok)' : 'var(--line)';
    const liveProbeOnline = snap && snap.lmcProbe && snap.lmcProbe.online === true;
    const liveProbeLen = liveProbeOnline && Number(snap.lmcProbe.maxModelLen) > 0
      ? Math.round(Number(snap.lmcProbe.maxModelLen) / 1024) + 'K'
      : '';
    const liveProbeTier = liveProbeOnline && snap.lmcProbe.tier
      ? String(snap.lmcProbe.tier).toUpperCase()
      : '';
    const tier = liveProbeLen || liveProbeTier || (snap && snap.tier ? String(snap.tier).toUpperCase() : '');
    const models = (liveProbeOnline && Array.isArray(snap.lmcProbe.models) && snap.lmcProbe.models.length > 0)
      ? snap.lmcProbe.models
      : (snap && Array.isArray(snap.lmcModels) ? snap.lmcModels : []);
    const primaryModel = models.find((m) => m && !String(m).startsWith('LMC')) || models[0] || '';
    const histCount = snap && Array.isArray(snap.history) ? snap.history.length : 0;
    const atStr = formatShortTime(snap && snap.updatedAt);
    const reasonStr = snap && snap.lastReason ? snap.lastReason : '';
    const errStr = snap && snap.lastError ? snap.lastError : '';
    const traceSuffix = [atStr, reasonStr, histCount ? '轨迹' + histCount + '条' : ''].filter(Boolean).join(' · ');
    const smallPort = snap && Number(snap.standalonePort) > 0 ? Number(snap.standalonePort) : 8085;
    const smallModel = snap && snap.standaloneModel ? String(snap.standaloneModel) : '独立小模型';
    if (stName === 'LOCAL_LMC_ACTIVE') {
      badge.textContent = '本地 ' + (tier || 'LMC') + (primaryModel ? ' (' + primaryModel + ')' : '') + ' · 大小脑合一';
      badge.style.color = 'var(--ok)';
      hint.textContent = '全会话走 :8080，小脑已停省显存' + (traceSuffix ? ' | ' + traceSuffix : '');
    } else if (stName === 'LOCAL_SPLIT_ACTIVE') {
      badge.textContent = '本地 ' + (tier || 'LMC') + (primaryModel ? ' (' + primaryModel + ')' : '') + ' · 大小脑分离';
      badge.style.color = 'var(--ok)';
      hint.textContent = '全会话走 :8080，' + smallModel + ' :' + smallPort + ' 负责旁路与低功耗' + (traceSuffix ? ' | ' + traceSuffix : '');
    } else if (stName === 'CLOUD_FALLBACK_LATCHED') {
      badge.textContent = 'LMC 离线 · 已锁存回云端';
      badge.style.color = 'var(--warn)';
      hint.textContent = (errStr || reasonStr || 'lmc_fallback') + ' · 请手动重切本地' + (traceSuffix ? ' | ' + traceSuffix : '');
    } else {
      badge.textContent = isSplit ? '云端主脑 · 大小脑分离' : '云端主脑 · 大小脑合一';
      badge.style.color = 'var(--fg-2)';
      const probeOnline = snap && snap.lmcProbe && snap.lmcProbe.online === true;
      const baseHint = probeOnline
        ? ':8080 LMC 在线' + (primaryModel ? ' (' + primaryModel + ')' : '') + ' 可切本地'
        : ':8080 LMC 离线（默认云端优先）';
      const splitHint = isSplit ? '小脑 :' + smallPort + ' 独立运行' : '小脑 :8085 已停';
      hint.textContent = (errStr ? '上次失败: ' + errStr + ' · ' : '') + splitHint + ' · ' + baseHint + (traceSuffix ? ' | ' + traceSuffix : '');
    }
    const tx = snap && snap.transition;
    if (tx && tx.phase !== 'confirmed') {
      badge.textContent = '切换未确认 · 上次记录 ' + snap.effective;
      badge.style.color = 'var(--warn)';
      hint.textContent = '目标 ' + tx.target + ' · 轮转 ' + tx.rotate + ' · 主脑 ' + tx.vivian
        + ' · 桥 ' + tx.bridge + ' · ' + (errStr || '请核对进度，勿重复提交');
      selSource.style.borderColor = 'var(--warn)';
      selSplit.style.borderColor = 'var(--warn)';
    } else if (tx && tx.cleanupError) {
      hint.textContent += ' · ' + tx.cleanupError;
    }
    const sample = snap && snap.lmcProbe;
    if (sample && sample.checking && !sample.observedAt && (!tx || tx.phase === 'confirmed')) {
      hint.textContent = ':8080 正在探测，尚无结果';
    } else if (sample && sample.observedAt) {
      hint.textContent += ' · 探测于 ' + formatShortTime(sample.observedAt) + (sample.checking ? '（复核中）' : '');
    }
    if (snap && Array.isArray(snap.history) && snap.history.length > 0) {
      bar.title = snap.history.slice(-5).map((h) => (h.at || '') + ' ' + h.from + '->' + h.to + ' [' + (h.ok ? 'OK' : 'FAIL') + '] ' + (h.error || h.reason || '')).join('\n');
    }
  }
  let readId = 0;
  async function refresh() {
    if (!bar.isConnected) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const id = ++readId;
    try {
      const data = ctx && ctx.api && typeof ctx.api.get === 'function'
        ? await ctx.api.get('/api/vivian/brain-route')
        : await fetch('/api/vivian/brain-route').then((r) => (r.ok ? r.json() : null));
      if (bar.isConnected && id === readId && data) paint(data);
    } catch (err) {
      if (bar.isConnected && id === readId) hint.textContent = '状态探测失败: ' + String(err && err.message ? err.message : err);
    }
  }
  async function doSwitchFromSelects() {
    if (busy) return;
    const source = selSource.value === 'local' ? 'local' : 'cloud';
    const split = selSplit.value !== 'merged';
    const mode = source === 'local'
      ? (split ? 'local_split' : 'local_lmc')
      : (split ? 'cloud' : 'cloud_merged');
    busy = true;
    readId++;
    selSource.disabled = true;
    selSplit.disabled = true;
    hint.textContent = split ? '正在同步主脑与独立小脑…' : '正在同步全会话并切换模式…';
    try {
      const res = await postWithWriteGate(ctx, {
        pluginId: 'vivian',
        family: 'vivian',
        action: 'brain-route',
        url: '/api/vivian/brain-route',
        timeoutMs: 35_000,
        body: { mode, source, split },
      });
      const payload = res && res.data ? res.data : res;
      if (payload && payload.ok === false) {
        selSource.value = lastSource;
        selSplit.value = lastSplit;
        hint.textContent = payload.detail || payload.error || '切换被拒绝';
      }
      await refresh();
    } catch (err) {
      selSource.value = lastSource;
      selSplit.value = lastSplit;
      hint.textContent = '切换异常: ' + String(err && err.message ? err.message : err);
      await refresh();
    } finally {
      busy = false;
      selSource.disabled = false;
      selSplit.disabled = false;
    }
  }
  selSource.addEventListener('change', () => void doSwitchFromSelects());
  selSplit.addEventListener('change', () => void doSwitchFromSelects());
  return { el: bar, refresh, paint };
}

function createBiliStatusBar(ui, ctx) {
  const bar = ui.el('div', 'vivian-bili-bar');
  bar.style.cssText = 'display:flex;align-items:center;gap:6px;height:22px;padding:0 4px 0 10px;border-left:1px solid var(--line);background:transparent;font-size:11px;color:var(--fg-3);flex:1 1 220px;min-width:0;overflow:hidden;white-space:nowrap;';

  const dot = ui.el('span', 'vivian-bili-dot');
  dot.style.cssText = 'width:7px;height:7px;display:inline-block;flex:0 0 auto;background:var(--fg-3);';
  const textEl = ui.el('span', 'vivian-bili-text', 'LiveCompact 就绪检测中…');
  textEl.style.minWidth = '0';
  textEl.style.overflow = 'hidden';
  textEl.style.textOverflow = 'ellipsis';

  bar.appendChild(dot);
  bar.appendChild(textEl);

  let inflight = false;

  function paint(snap) {
    const online = Boolean(snap) && snap.online === true;
    if (!online) {
      dot.style.background = 'var(--ok)';
      textEl.style.color = 'var(--fg-2)';
      bar.style.borderBottomColor = 'var(--line)';
      textEl.textContent = 'LiveCompact 已挂载（DSH 就地小切）';
      return;
    }
    const orch = Number(snap.orchestratorTokens) || 0;
    const folds = Number(snap.foldsTotal) || 0;
    const warn = snap.suppressed === true || (orch >= 112000 && folds === 0);
    dot.style.background = warn ? 'var(--warn)' : 'var(--ok)';
    textEl.style.color = warn ? 'var(--warn)' : 'var(--fg-2)';
    bar.style.borderBottomColor = warn ? 'var(--warn)' : 'var(--line)';
    const suffix = warn ? ' · 压缩受抑告警' : '';
    const masterShown = Number(snap.masterTokens) || orch;
    textEl.textContent =
      `LiveCompact 在线 · 会话 ${Number(snap.sessions) || 0} · 已折叠 ${folds} 次 · ` +
      `省下 ${w230FmtK(snap.tokensSaved)} tok · 主会话 ${w230FmtK(masterShown)} · ` +
      `缓存命中 ${Number(snap.hitPct) || 0}%${suffix}`;
  }

  bar.style.visibility = 'visible';

  async function refresh() {
    if (inflight || !bar.isConnected) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    inflight = true;
    try {
      const data = ctx && ctx.api && typeof ctx.api.get === 'function'
        ? await ctx.api.get('/api/vivian/bili-status')
        : await fetch('/api/vivian/bili-status').then((r) => (r.ok ? r.json() : null));
      if (!bar.isConnected) return;
      paint(data && typeof data === 'object' ? data : null);
    } catch (err) {
      if (bar.isConnected) paint(null);
      void err;
    } finally {
      inflight = false;
    }
  }

  return { el: bar, refresh, paint };
}

export default {
  stage: 'P2',

  async render(ctx) {
    const ui = ctx.ui;
    const st = createState(ctx);

    const root = ui.el('div', 'vivian-page');
    root.style.display = 'flex';
    root.style.flexDirection = 'column';
    root.style.flex = '1 1 auto';
    root.style.minHeight = '0';
    root.style.minWidth = '0';

    // ---- 顶部状态条：3220 灯 + 延迟 + 探测时间 + BiliContext（同行合并省一行） + 收起控制条开关 ----
    const bar = ui.el('div', 'sl-bar');
    bar.style.flex = 'none';
    bar.style.display = 'flex';
    bar.style.alignItems = 'center';
    bar.style.gap = '8px';
    bar.style.flexWrap = 'nowrap';
    bar.style.minHeight = '24px';
    bar.style.padding = '1px 6px';
    bar.style.borderBottom = '1px solid var(--line)';
    bar.style.overflow = 'hidden';

    const lamp = makeLamp(ui, '3220');
    const latencyEl = ui.el('span', 'sl-latency');
    latencyEl.style.fontFamily = 'var(--font-mono)';
    latencyEl.style.fontSize = '11px';
    latencyEl.style.color = 'var(--fg-3)';
    latencyEl.style.flex = '0 0 auto';
    latencyEl.textContent = '—';
    const probedEl = ui.el('span', 'sl-probed');
    probedEl.style.fontFamily = 'var(--font-mono)';
    probedEl.style.fontSize = '11px';
    probedEl.style.color = 'var(--fg-3)';
    probedEl.style.flex = '0 0 auto';
    const badgeEl = ui.el('span', 'sl-badge');
    badgeEl.style.fontSize = '11px';
    badgeEl.style.color = 'var(--fg-3)';
    badgeEl.style.flex = '0 0 auto';
    badgeEl.textContent = '待探测';

    bar.appendChild(lamp.wrap);
    bar.appendChild(latencyEl);
    bar.appendChild(probedEl);
    bar.appendChild(badgeEl);

    const biliBar = createBiliStatusBar(ui, ctx);
    st.biliBar = biliBar;
    bar.appendChild(biliBar.el);

    const brainBar = createBrainRouteBar(ui, ctx);
    st.brainBar = brainBar;

    // ---- 动作行：声明驱动的启停重启 + 本地重载（紧凑排布，可随脑路由条一键收起） ----
    const actionRow = ui.el('div', 'vivian-actions');
    actionRow.style.flex = 'none';
    actionRow.style.display = 'flex';
    actionRow.style.alignItems = 'center';
    actionRow.style.gap = '5px';
    actionRow.style.flexWrap = 'wrap';
    actionRow.style.minHeight = '24px';
    actionRow.style.padding = '1px 6px';
    actionRow.style.borderBottom = '1px solid var(--line)';

    let controlsCollapsed = false;
    const collapseBtn = ui.el('button', 'help-section-arrow', '收起');
    collapseBtn.type = 'button';
    collapseBtn.setAttribute('aria-expanded', 'true');
    collapseBtn.style.flex = '0 0 auto';
    collapseBtn.addEventListener('click', () => {
      controlsCollapsed = !controlsCollapsed;
      brainBar.el.style.display = controlsCollapsed ? 'none' : 'flex';
      actionRow.style.display = controlsCollapsed ? 'none' : 'flex';
      collapseBtn.textContent = controlsCollapsed ? '展开' : '收起';
      collapseBtn.setAttribute('aria-expanded', controlsCollapsed ? 'false' : 'true');
    });
    bar.appendChild(collapseBtn);

    // ---- 顶部告警横幅：鉴权门 / 热重载 / 探活失败分流；默认隐藏，同一时刻只一条 ----
    const banner = ui.el('div', 'vivian-banner');
    banner.style.display = 'none';

    // ---- 中间 stage：iframe / 降级卡 ----
    const stage = ui.el('div', 'sl-stage');
    stage.style.position = 'relative';
    stage.style.flex = '1 1 auto';
    stage.style.minHeight = '0';
    stage.style.minWidth = '0';
    stage.style.overflow = 'hidden';

    root.appendChild(bar);
    root.appendChild(brainBar.el);
    root.appendChild(actionRow);
    root.appendChild(banner);
    root.appendChild(stage);

    st.root = root;
    st.bar = bar;
    st.banner = banner;
    st.stage = stage;
    st.lamp = lamp;
    st.latencyEl = latencyEl;
    st.probedEl = probedEl;
    st.badgeEl = badgeEl;
    states.set(root, st);

    // 动作区先建（空态与降级卡共用同一宿主行；切态时由 disposeActions 回收句柄）。
    const actionArea = buildActionArea(ui, st);
    actionRow.appendChild(actionArea);

    // 本地重载按钮：只重探状态 / 重挂 iframe，不触发写动作。
    const reloadBtn = ui.el('button', 'tool-btn', '重载');
    reloadBtn.type = 'button';
    reloadBtn.addEventListener('click', () => {
      void refreshStatus(st);
    });
    actionRow.appendChild(reloadBtn);

    // 视图切换：自造分段按钮，不进宿主动作区。
    ensureToggle(ui, st);
    actionRow.appendChild(st.toggleGroup);

    let mr = null;
    try {
      mr = await ctx.api.get('/api/vivian/status');
    } catch (err) {
      probeBanner(st, null, err);
    }
    probeBanner(st, mr, null);
    await loadSurface(st);
    if (st.biliBar) void st.biliBar.refresh();
    if (st.brainBar) void st.brainBar.refresh();
    st.lastSig = signature(mr);
    st.lastMr = mr;
    applyStatus(ui, st, mr, true);
    if (st.view === 'tui') {
      await syncSession(st);
      startSessionPoller(st);
    }
    return root;
  },

  async update(ctx, host) {
    const st = states.get(host);
    if (!st) return;
    st.ctx = ctx;
    let mr;
    try {
      mr = await ctx.api.get('/api/vivian/status');
    } catch (err) {
      probeBanner(st, null, err);
      return;
    }
    probeBanner(st, mr, null);
    await loadSurface(st);
    if (st.biliBar) void st.biliBar.refresh();
    if (st.brainBar) void st.brainBar.refresh();
    const sig = signature(mr);
    if (sig === st.lastSig) {
      // 状态签名未变，但会话可能已推进；TUI 下按增量追加，不触发整页重置。
      // 仍更新快照，保证切「原生」时拿到的始终是最新的 status/surface。
      st.lastMr = mr;
      if (st.view === 'tui') await syncSession(st);
      return;
    }
    st.lastSig = sig;
    st.lastMr = mr;
    applyStatus(ctx.ui, st, mr, false);
    if (st.view === 'tui') await syncSession(st);
  },
};
