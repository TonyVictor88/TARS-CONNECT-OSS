/**
 * chat · 「对话」页：① 模型与会话控制（读数板 + 快捷动作/命令） ② VIVIAN 直聊 TUI。
 *
 * 数据只走 ctx.api.get('/api/chat/state')；写操作统一走 _shared/write-client 的一次性令牌
 * 写门禁（postWithWriteGate），DOM 只用 ui.el + textContent，不拼 HTML 字符串。
 *
 * 呈现口径：
 *  - 读数板写清「当前模型是线上云端还是本地 LMC」、8080/3220 在线状态、思考强度与模式；
 *  - 消息流交给 globalThis.__TuiLog.mountStream（typewriter 由 .tlx-type-text 触发，
 *    句尾闪动光标由 caret:true 提供）；共享流层缺失时回退纯行渲染，不报错；
 *  - 首次 reset + 后续按 msg.id / msg.seq 增量 append，不清屏重刷。
 */

'use strict';

import { makeBlock } from '../_shared/blocks.js';
import { postWithWriteGate } from '../_shared/write-client.js';
import { createPollGuard } from '../_shared/poll-guard.js';

const PLUGIN_ID = 'chat';
const POLL_MS = 4000;
const SEND_TIMEOUT_MS = 65_000;
const EFFORTS = ['low', 'medium', 'high', 'max'];

/* W85-A：控制区只保留「动作条未覆盖」的命令，按语义分组；直发与填入输入框明确区分。
   /new、/status、/model cloud、/model local 已由上方 ctx.actions 提供，此处不再重复。 */
const COMMAND_GROUPS = [
  {
    id: 'model',
    title: '模型与路由',
    hint: '直发命令 · 指定切换会填入输入框',
    items: [
      { label: '查看模型 (/models)', value: '/models', kind: 'send' },
      { label: 'LMC 列表 (/models local)', value: '/models local', kind: 'send' },
      { label: '视觉眼 → 本地 (/model se local)', value: '/model se local', kind: 'send' },
      { label: '视觉眼 → 云端 (/model se cloud)', value: '/model se cloud', kind: 'send' },
      { label: '指定切换 (/model …)', value: '/model ', kind: 'fill' },
    ],
  },
  {
    id: 'session',
    title: '会话控制与技能',
    hint: '直发命令 · 技能名可先填入再发送',
    items: [
      { label: '压缩上下文 (/compact)', value: '/compact', kind: 'send' },
      { label: '强制轮转 (/rotate)', value: '/rotate', kind: 'send' },
      { label: '静默模式 (/silent)', value: '/silent', kind: 'send' },
      { label: '恢复活跃 (/active)', value: '/active', kind: 'send' },
      { label: '技能列表 (/skills)', value: '/skills', kind: 'send' },
      { label: '填入技能 (/skill …)', value: '/skill ', kind: 'fill' },
      { label: '命令帮助 (/help)', value: '/help', kind: 'send' },
    ],
  },
];

/* 仅作用于本插件 .chat-ctrl-panel 内部；不覆盖全局 .readout / .act-bar。 */
const CTRL_CSS = `
.chat-ctrl-panel { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.chat-ctrl-panel .readout-row { gap: 10px; min-width: 0; }
.chat-ctrl-panel .chat-ctrl-key {
  flex: 0 0 104px;
  width: 104px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-ctrl-panel .chat-ctrl-value {
  flex: 1 1 240px;
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
  line-height: 1.5;
}
.chat-ctrl-panel .chat-ctrl-extra { flex: 0 1 auto; min-width: 0; }
.chat-ctrl-panel .chat-ctrl-group {
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--line);
  background: var(--panel, var(--bg));
}
.chat-ctrl-panel .chat-ctrl-group__head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 7px;
}
.chat-ctrl-panel .chat-ctrl-group__title {
  color: var(--fg);
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: .12em;
}
.chat-ctrl-panel .chat-ctrl-group__hint {
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: .04em;
}
.chat-ctrl-panel .chat-ctrl-btns { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
.chat-ctrl-panel .chat-ctrl-btn {
  max-width: 100%;
  white-space: normal;
  text-align: left;
  line-height: 1.35;
}
.chat-ctrl-panel .chat-ctrl-btn.is-fill { border-style: dashed; }
.chat-composer {
  border-top: 1px solid rgba(var(--led-rgb), .28);
  background: var(--surface, var(--bg));
}
.chat-stream-viewport {
  min-height: 360px;
  height: clamp(360px, calc(100vh - 300px), 760px);
  max-height: none;
}
.chat-composer .opt-btn.is-ghost {
  border: 1px solid var(--line-strong);
}
.chat-composer .chat-composer-input {
  background: var(--bg);
  border: 1px solid rgba(var(--led-rgb), .46);
  color: var(--fg);
  box-shadow: inset 0 0 0 1px rgba(var(--led-rgb), .10);
  transition: border-color .15s ease, box-shadow .15s ease;
}
.chat-composer .chat-composer-input:hover {
  border-color: rgba(var(--led-rgb), .75);
}
.chat-composer .chat-composer-input:focus {
  border-color: var(--led);
  box-shadow: inset 0 0 0 1px var(--led), 0 0 12px rgba(var(--led-rgb), .26);
}
.chat-composer .chat-composer-input::placeholder {
  color: var(--text-dim);
  opacity: .92;
}
@media (max-width: 680px) {
  .chat-ctrl-panel .chat-ctrl-key { flex: 1 1 100%; width: 100%; }
  .chat-ctrl-panel .chat-ctrl-value { flex: 1 1 100%; }
}
`;

const MONO = 'var(--font-mono)';
const DIM = 'var(--text-dim)';
const HI = 'var(--led-hi)';

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

/** 可聚焦伪按钮（span[role=button][tabindex=0]）：click 与 Enter/Space 都触发。 */
function pseudoButton(ui, text, className, onClick) {
  const node = ui.el('span', className || 'opt-btn is-ghost', text);
  node.role = 'button';
  node.tabIndex = 0;
  const fire = (event) => {
    event.preventDefault();
    onClick();
  };
  node.addEventListener('click', fire);
  node.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') fire(event);
  });
  return node;
}

function hms(at) {
  const date = at ? new Date(at) : new Date();
  const d = Number.isNaN(date.getTime()) ? new Date() : date;
  const pad = (n) => String(n).padStart(2, '0');
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

function normalizeMessage(raw) {
  const src = raw !== null && typeof raw === 'object' ? raw : {};
  const role = src.role === 'user' || src.role === 'assistant' || src.role === 'system' ? src.role : 'system';
  const channel = src.channel === 'watch' || src.channel === 'chat' ? src.channel : 'chat';
  const speaker = src.speaker === 'owner' || src.speaker === 'vivian' || src.speaker === 'system-fact' ? src.speaker : null;
  return {
    id: typeof src.id === 'string' && src.id !== '' ? src.id : null,
    seq: typeof src.seq === 'number' && Number.isFinite(src.seq) ? src.seq : null,
    role,
    speaker,
    channel,
    text: typeof src.text === 'string' ? src.text : '',
    at: typeof src.at === 'string' && src.at !== '' ? src.at : null,
  };
}

function messageKey(msg) {
  if (msg.id) return 'id:' + msg.id;
  if (msg.seq !== null) return 'seq:' + String(msg.seq);
  return 'sig:' + msg.role + '|' + msg.text;
}

function isLocalLmcModel(model) {
  const src = model !== null && typeof model === 'object' ? model : {};
  const provider = typeof src.provider === 'string' ? src.provider : '';
  const name = typeof src.model === 'string' ? src.model : '';
  return provider === 'lmc' || /LMC/i.test(name);
}

function modelText(model) {
  const src = model !== null && typeof model === 'object' ? model : {};
  const provider = typeof src.provider === 'string' && src.provider !== '' ? src.provider : '—';
  const name = typeof src.model === 'string' && src.model !== '' ? src.model : '—';
  if (isLocalLmcModel(src)) {
    return provider + ' / ' + name + '（本地 LMC）';
  }
  if (src.mode === 'lite' || provider === 'openai-compat') {
    const isLoopback = src.isLoopback === true;
    return provider + ' / ' + name + (isLoopback
      ? '（兼容接口 · 本机地址，计费未知）'
      : '（兼容接口 · 路由/计费未知）');
  }
  return provider + ' / ' + name + '（线上云端）';
}

function effortText(model) {
  const src = model !== null && typeof model === 'object' ? model : {};
  const effort = typeof src.reasoningEffort === 'string' && src.reasoningEffort !== '' ? src.reasoningEffort : '—';
  let mode = '云端';
  if (src.usingFallback === true) mode = '云端兜底';
  else if (isLocalLmcModel(src)) mode = '本地';
  else if (src.mode === 'lite' || src.provider === 'openai-compat') mode = src.isLoopback === true ? '本机兼容' : '兼容接口';
  return effort + ' · ' + mode;
}

function portText(payload) {
  const m = payload && payload.model && typeof payload.model === 'object' ? payload.model : {};
  const active = typeof m.lmcActiveModel === 'string' && m.lmcActiveModel !== '' ? m.lmcActiveModel : '';
  const lmcSeg = payload.lmcUp === true
    ? 'LMC 8080 在线' + (active ? '（已检出: ' + active + '）' : '（已连接）')
    : 'LMC 8080 离线（开启后自动检出本地模型）';
  return lmcSeg + ' · DSH 3220 ' + (payload.dshUp === true ? '在线' : '离线');
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return String(n) + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(2) + ' MB';
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('read_failed'));
    reader.readAsDataURL(file);
  });
}

function errorText(res) {
  if (!res || typeof res !== 'object') return '无响应';
  const code = typeof res.error === 'string' && res.error !== '' ? res.error : 'unknown_error';
  const detail = typeof res.detail === 'string' && res.detail !== '' ? res.detail : '';
  return detail ? code + ' · ' + detail : code;
}

/* ------------------------------------------------------------------ */
/* 读数板                                                              */
/* ------------------------------------------------------------------ */

function readoutRow(ui, label) {
  const row = ui.el('div', 'readout-row');
  row.style.height = 'auto';
  row.style.minHeight = '26px';
  row.style.flexWrap = 'wrap';
  row.style.padding = '3px 0';

  const key = ui.el('span', 'chat-ctrl-key', label);
  key.style.color = DIM;
  key.style.fontSize = '11px';
  key.style.letterSpacing = '.06em';
  key.style.fontFamily = MONO;
  key.title = label;

  const value = ui.el('span', 'chat-ctrl-value');
  value.style.fontFamily = MONO;
  value.style.fontSize = '12px';
  value.style.color = HI;
  value.style.textShadow = '0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10)';

  const extra = ui.el('div', 'chat-ctrl-extra');
  extra.style.display = 'flex';
  extra.style.flexWrap = 'wrap';
  extra.style.alignItems = 'center';
  extra.style.gap = '6px';

  row.appendChild(key);
  row.appendChild(value);
  row.appendChild(extra);
  return { row, value, extra };
}

/* ------------------------------------------------------------------ */
/* 消息流                                                              */
/* ------------------------------------------------------------------ */

const ROLE_COLOR = { user: 'var(--ok)', assistant: 'var(--fg)', system: 'var(--fg-2)' };

function prefixOf(msg) {
  const stamp = hms(msg.at);
  if (msg.role === 'user') return '> [' + stamp + '] 你：';
  if (msg.role === 'assistant') return '[' + stamp + '] VIVIAN：';
  return '· [' + stamp + '] [CMD] ';
}

/** 每行：角色前缀（纯文本）+ 正文（.tlx-type-text 触发打字动效与句尾光标）。 */
function paintRow(ui, msg, row) {
  row.style.whiteSpace = 'pre-wrap';
  row.style.wordBreak = 'break-word';
  row.style.overflowWrap = 'anywhere';
  row.style.color = ROLE_COLOR[msg.role] || ROLE_COLOR.system;
  row.style.textShadow = msg.role === 'user' ? '0 0 5px rgba(var(--ok-rgb), .32), 0 0 14px rgba(var(--ok-rgb), .10)' : '';
  row.appendChild(ui.el('span', 'tlx-source-tag', (msg.channel === 'watch' ? '[陪看]' : '[聊天]') + ' '));
  row.appendChild(ui.el('span', null, prefixOf(msg)));
  row.appendChild(ui.el('span', 'tlx-type-text', msg.text));
}

function plainRow(ui, msg) {
  const row = ui.el('div', 'tlx-stream-row');
  paintRow(ui, msg, row);
  return row;
}

/** 兜底渲染的贴底判定：scrollTop + 视口高 ≥ 可滚高 - 8px（容差与 tui-log BOTTOM_GAP 一致）视为在底部。 */
function isStreamAtBottom(el) {
  if (!el) return true;
  return el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
}

/** 共享流层优先；缺失时回退纯行渲染（无打字/光标，但结构与数据不变）。 */
function ensureStream(ui, st) {
  const T = (typeof globalThis !== 'undefined' && globalThis.__TuiLog) || null;
  if (T && typeof T.mountStream === 'function') {
    st.streamHandle = T.mountStream(st.streamEl, {
      caret: true,
      follow: true,
      renderRow: (rec, row) => paintRow(ui, rec, row),
    });
    st.streamHandle.reset([]);
    return;
  }
  st.streamHandle = {
    reset(rows) {
      st.streamEl.replaceChildren();
      rows.forEach((msg) => st.streamEl.appendChild(plainRow(ui, msg)));
    },
    append(rows) {
      rows.forEach((msg) => st.streamEl.appendChild(plainRow(ui, msg)));
      /* 兜底渲染贴底：仅当用户本来就在底部才落底；向上翻阅历史时不强制跳回底部。
         共享流层 mountStream 自带 follow 跟随/停跟，不走此判断。 */
      if (isStreamAtBottom(st.streamEl)) st.streamEl.scrollTop = st.streamEl.scrollHeight;
    },
  };
  st.streamHandle.reset([]);
}

function resetStream(st, rows) {
  st.seen.clear();
  st.localSeq = 0;
  st.streamHandle.reset(rows);
  rows.forEach((msg) => st.seen.add(messageKey(msg)));
  st.initialized = true;
}

/** 服务器消息：首次 reset，之后按 id/seq 增量 append；会话切换时重铺基线。 */
function applyServerMessages(st, rawMessages, sessionId) {
  const list = Array.isArray(rawMessages)
    ? rawMessages.map(normalizeMessage).filter((msg) => msg.text.trim() !== '')
    : [];
  const nextSession = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
  const watchList = list.filter((msg) => msg.channel === 'watch');
  const chatList = list.filter((msg) => msg.channel !== 'watch');

  if (st.initialized && nextSession !== null && st.sessionId !== null && nextSession !== st.sessionId) {
    resetStream(st, chatList);
    st.sessionId = nextSession;
    st.watchSeen.clear();
    st.watchCount = watchList.length;
    refreshWatchHint(st);
    return;
  }
  st.sessionId = nextSession !== null ? nextSession : st.sessionId;

  if (!st.initialized) {
    resetStream(st, chatList);
    st.watchSeen.clear();
    st.watchCount = watchList.length;
    refreshWatchHint(st);
    return;
  }

  const fresh = [];
  chatList.forEach((msg) => {
    const key = messageKey(msg);
    if (st.seen.has(key)) return;
    st.seen.add(key);
    fresh.push(msg);
  });
  watchList.forEach((msg) => {
    const key = messageKey(msg);
    if (st.watchSeen.has(key)) return;
    st.watchSeen.add(key);
    st.watchCount += 1;
  });
  if (fresh.length > 0) st.streamHandle.append(fresh);
  refreshWatchHint(st);
}

/** 陪看计数提示：watch 条目不进普通聊天流，只在此显示一行计数。 */
function refreshWatchHint(st) {
  if (!st.watchHint) return;
  if (st.watchCount > 0) {
    st.watchHint.textContent = '陪看观察 ' + String(st.watchCount) + ' 条：请到陪看面板查看';
    st.watchHint.style.display = 'flex';
  } else {
    st.watchHint.textContent = '';
    st.watchHint.style.display = 'none';
  }
}

/** 本地回显（仅在下游失败时用）：与服务器消息同形，不参与服务器游标。 */
function appendLocal(st, role, text) {
  st.localSeq += 1;
  const msg = { id: 'local-' + String(st.localSeq), seq: null, role, text, at: new Date().toISOString() };
  st.seen.add(messageKey(msg));
  st.streamHandle.append([msg]);
}

/* ------------------------------------------------------------------ */
/* 取数与写操作                                                        */
/* ------------------------------------------------------------------ */

/**
 * 写闸薄封装：统一走 _shared/write-client 的 postWithWriteGate——内部现签一次性令牌、
 * 进程内防连点锁、按钮 disabled 与临时文案在 finally 恢复；业务失败也归一成 ok:false。
 * 返回形状对齐旧 postWithToken 调用方：{ ok, error, messages?, sessionId? }，不改调用方契约。
 */
async function postChatWrite(ctx, opts) {
  const res = await postWithWriteGate(ctx, {
    pluginId: PLUGIN_ID,
    family: 'chat',
    action: opts.action,
    url: opts.url,
    body: opts.body,
    buttonEl: opts.buttonEl,
    lockKey: opts.lockKey,
    timeoutMs: SEND_TIMEOUT_MS,
    busyText: opts.busyText,
    deliveryReceipt: opts.url === '/api/chat/send',
  });
  const data = res && res.data && typeof res.data === 'object' ? res.data : null;
  return {
    ok: !!(res && res.ok && data),
    recorded: data?.recorded === true,
    deliveryUnknown: data?.deliveryUnknown === true || Boolean(res?.ok && !data),
    error: res && res.error ? res.error : null,
    wake: data && data.wake,
    messages: data && Array.isArray(data.messages) ? data.messages : undefined,
    sessionId: data && typeof data.sessionId === 'string' ? data.sessionId : undefined,
  };
}

function setStatus(st, text) {
  if (st.statusText) st.statusText.textContent = text;
}

/**
 * 当前陪看上下文（W35-P3-A）：「附带此刻看的屏」开关打开后，发消息前取一次陪看快照。
 * GET /api/see/watch 是 see 插件已声明的只读路由（壳层按路由归属放行，不按页面），
 * 只读源名与有没有帧，不碰图、不带 token。
 */
async function fetchSeeContext(ctx) {
  try {
    const payload = await ctx.api.get('/api/see/watch', { timeoutMs: 6000 });
    if (!payload || payload.ok === false) return null;
    return {
      running: payload.running === true,
      hasFrame: payload.hasFrame === true,
      source: typeof payload.source === 'string' ? payload.source : '',
      sourceName: typeof payload.sourceName === 'string' ? payload.sourceName : '',
    };
  } catch {
    return null;
  }
}

/** 发消息前按开关决定要不要附「此刻在看哪块屏」的一句话（命令不附，避免污染 /model 之类）。 */
async function decorateOutgoing(st, text) {
  if (!st.attachSee || text === '' || text.charAt(0) === '/') return text;
  const see = await fetchSeeContext(st.ctx);
  const label = see ? String(see.sourceName || see.source || '') : '';
  if (see && see.hasFrame === true && label) {
    setStatus(st, '已附上当前看屏：' + label);
    return '【此刻我在看：' + label + '】\n' + text;
  }
  setStatus(st, '未在陪看，本条未附看屏上下文');
  return text;
}

function renderState(st, payload) {
  const mText = modelText(payload.model);
  st.modelValue.textContent = mText;
  st.portsValue.textContent = portText(payload);
  const eText = effortText(payload.model);
  st.effortValue.textContent = eText;
  if (st.ctrlSubEl) {
    const dshTag = payload.dshUp === true ? 'DSH 在线' : (payload.lmcUp === true ? 'LMC 在线' : 'Lite/离线');
    st.ctrlSubEl.textContent = mText + ' · ' + eText + ' · ' + dshTag;
  }
  const effort = payload.model && typeof payload.model.reasoningEffort === 'string' ? payload.model.reasoningEffort : '';
  st.effortButtons.forEach((btn, index) => {
    const on = EFFORTS[index] === effort;
    btn.className = 'opt-btn ' + (on ? 'is-primary' : 'is-ghost');
  });
  if (st.lmcModelsExtra) {
    st.lmcModelsExtra.replaceChildren();
    const detected = payload.model && Array.isArray(payload.model.lmcModels) ? payload.model.lmcModels : [];
    const curModel = payload.model && typeof payload.model.model === 'string' ? payload.model.model : '';
    detected.forEach((id) => {
      const btn = pseudoButton(
        st.ctx.ui,
        '切本地: ' + id,
        'opt-btn ' + (curModel === id ? 'is-primary' : 'is-ghost'),
        () => { void switchTargetModel(st, id); },
      );
      st.lmcModelsExtra.appendChild(btn);
    });
  }
  const sid = typeof payload.sessionId === 'string' && payload.sessionId !== '' ? payload.sessionId.slice(0, 10) : '无会话';
  setStatus(
    st,
    (payload.bridgeOnline === true ? 'bridge 在线' : 'bridge 离线')
      + ' · ' + sid
      + ' · ' + (payload.busy === true ? '忙碌' : '空闲')
      + ' · ' + (payload.role ? '角色 ' + payload.role : '默认角色')
      + ' · 轮询 ' + String(POLL_MS / 1000) + 's',
  );
}

async function loadState(st) {
  let payload = null;
  try {
    payload = await st.ctx.api.get('/api/chat/state');
  } catch {
    payload = null;
  }
  if (!payload || payload.ok !== true) {
    setStatus(st, '状态读取失败 · 下一轮重试');
    return;
  }
  renderState(st, payload);
  applyServerMessages(st, payload.messages, payload.sessionId);
}

function renderAttachmentsBar(st) {
  if (!st.attachBar) return;
  st.attachBar.replaceChildren();
  if (!Array.isArray(st.attachments) || st.attachments.length === 0) {
    st.attachBar.style.display = 'none';
    return;
  }
  st.attachBar.style.display = 'flex';
  st.attachments.forEach((item, idx) => {
    const chip = st.ctx.ui.el('span', 'opt-btn is-ghost');
    chip.style.display = 'inline-flex';
    chip.style.alignItems = 'center';
    chip.style.gap = '6px';
    chip.style.fontSize = '11px';
    const label = st.ctx.ui.el('span', null, '📎 ' + item.name + ' (' + formatBytes(item.size) + ')');
    const rm = pseudoButton(st.ctx.ui, '×', 'opt-btn is-ghost', () => {
      st.attachments.splice(idx, 1);
      renderAttachmentsBar(st);
    });
    rm.style.padding = '0 4px';
    chip.appendChild(label);
    chip.appendChild(rm);
    st.attachBar.appendChild(chip);
  });
}

async function addFilesToComposer(st, fileList) {
  const files = Array.from(fileList || []);
  for (const file of files) {
    if (st.attachments.length >= 6) {
      setStatus(st, '单次最多附加 6 个文件');
      break;
    }
    const used = st.attachments.reduce((n, item) => n + (item.dataBase64?.length || 0), 0);
    if (used + 4 * Math.ceil(file.size / 3) > 12 * 1024 * 1024) {
      setStatus(st, '附件编码后总请求超过 12 MiB，请分批发送');
      continue;
    }
    if (file.size > 8 * 1024 * 1024) {
      setStatus(st, '文件过大（上限 8MB）：' + file.name);
      continue;
    }
    try {
      const dataBase64 = await readFileAsBase64(file);
      st.attachments.push({
        name: file.name || ('file-' + String(st.attachments.length + 1)),
        type: file.type || 'application/octet-stream',
        size: file.size || 0,
        dataBase64,
      });
    } catch {
      setStatus(st, '读取文件失败：' + file.name);
    }
  }
  renderAttachmentsBar(st);
}

async function sendText(st, raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  const hasAttachments = Array.isArray(st.attachments) && st.attachments.length > 0;
  if ((text === '' && !hasAttachments) || st.sending) return;
  st.sending = true;
  const outboundAttachments = hasAttachments ? st.attachments.slice() : [];
  // 「附带此刻看的屏」：只在真正要发文字时取一次看屏上下文（命令/纯附件不附）。
  const outboundText = await decorateOutgoing(st, text);
  const payload = outboundAttachments.length > 0
    ? { text: outboundText, attachments: outboundAttachments }
    : { text: outboundText };
  // Base64 仅含 ASCII。只编码元数据，避免为预检额外拷贝大附件。
  const metadata = JSON.stringify(payload, (key, value) => key === 'dataBase64' ? '' : value);
  const wireBytes = new TextEncoder().encode(metadata).length
    + outboundAttachments.reduce((n, item) => n + (item.dataBase64?.length || 0), 0);
  if (outboundText.length > 4000 || wireBytes > 12 * 1024 * 1024) {
    st.sending = false;
    setStatus(st, '未发送，请保留在 4000 字以内，含附件编码的请求不超过 12 MiB');
    return;
  }
  if (st.input.value.trim() === text) st.input.value = '';
  st.attachments = (st.attachments || []).filter(item => !outboundAttachments.includes(item));
  renderAttachmentsBar(st);
  setStatus(st, '发送中…');

  const res = await postChatWrite(st.ctx, {
    action: 'chat-reset',
    url: '/api/chat/send',
    body: payload,
    buttonEl: st.sendBtn,
    lockKey: 'chat:send',
    busyText: '发送中…',
  });
  st.sending = false;

  if (res && res.ok === true) {
    if (Array.isArray(res.messages) && res.messages.length > 0) {
      applyServerMessages(st, res.messages, res.sessionId);
    }
    await loadState(st);
    if (res.wake && !res.wake.queued) setStatus(st, '已记录，未安排唤醒 · ' + (res.wake.hint || res.wake.reason));
    return;
  }

  if (res?.recorded || res?.deliveryUnknown) {
    await loadState(st);
    setStatus(st, res.recorded ? '消息已记录，投递异常 · ' + errorText(res) : '投递未确认，请先核对历史，避免重复发送');
    return;
  }

  const fallbackLabel = outboundAttachments.length > 0
    ? (outboundText ? outboundText + ' ' : '') + outboundAttachments.map((a) => '[附件:' + a.name + ']').join(' ')
    : outboundText;
  appendLocal(st, 'user', fallbackLabel);
  appendLocal(st, 'system', '发送失败：' + errorText(res));
  setStatus(st, '发送失败 · ' + errorText(res));
}

async function switchTargetModel(st, target) {
  setStatus(st, '切换模型 → ' + target);
  const res = await postChatWrite(st.ctx, {
    action: 'chat-local',
    url: '/api/chat/model',
    body: { target, scope: 'global' },
    lockKey: 'chat:model',
  });
  if (res && res.ok === true) {
    await loadState(st);
    return;
  }
  setStatus(st, '切换失败 · ' + errorText(res));
}

async function switchEffort(st, effort) {
  setStatus(st, '切换思考强度 → ' + effort);
  const res = await postChatWrite(st.ctx, {
    action: 'chat-cloud',
    url: '/api/chat/model',
    body: { reasoningEffort: effort },
    lockKey: 'chat:model',
  });
  if (res && res.ok === true) {
    await loadState(st);
    return;
  }
  setStatus(st, '切换失败 · ' + errorText(res));
}

/** 填入输入框但不发送：给 /model、/skill 这类需要补参数的交互用，避免空命令刷屏。 */
function fillComposer(st, value) {
  if (!st.input) return;
  st.input.value = value;
  st.input.focus();
  setStatus(st, '已填入「' + value + '」，补全参数后回车发送');
}

function commandButton(st, item) {
  const isFill = item.kind === 'fill';
  const btn = pseudoButton(
    st.ctx.ui,
    item.label + (isFill ? ' · 填入' : ''),
    'opt-btn is-ghost chat-ctrl-btn' + (isFill ? ' is-fill' : ''),
    () => {
      if (isFill) {
        fillComposer(st, item.value);
        return;
      }
      void sendText(st, item.value);
    },
  );
  btn.title = isFill ? '只填入输入框，不会立即发送' : '直接发送该命令';
  return btn;
}

function mountCommandGroups(st, host) {
  const ui = st.ctx.ui;
  COMMAND_GROUPS.forEach((group) => {
    const box = ui.el('div', 'chat-ctrl-group');
    const head = ui.el('div', 'chat-ctrl-group__head');
    head.appendChild(ui.el('span', 'chat-ctrl-group__title', group.title));
    head.appendChild(ui.el('span', 'chat-ctrl-group__hint', group.hint));
    box.appendChild(head);

    const buttons = ui.el('div', 'chat-ctrl-btns');
    group.items.forEach((item) => buttons.appendChild(commandButton(st, item)));
    box.appendChild(buttons);
    host.appendChild(box);
  });
}

/* ------------------------------------------------------------------ */
/* 页面                                                               */
/* ------------------------------------------------------------------ */

export default {
  stage: 'now',

  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks');

    const st = {
      ctx,
      root,
      sending: false,
      initialized: false,
      sessionId: null,
      seen: new Set(),
      watchSeen: new Set(),
      watchCount: 0,
      localSeq: 0,
      streamEl: null,
      streamHandle: null,
      statusText: null,
      modelValue: null,
      ctrlSubEl: null,
      portsValue: null,
      lmcModelsExtra: null,
      effortValue: null,
      effortButtons: [],
      attachments: [],
      attachBar: null,
      input: null,
      poller: null,
      /* W35-P3-A：触屏「附带此刻看的屏」开关。默认关（不改变老行为）。 */
      attachSee: false,
      seeToggle: null,
    };

    /* --- 块 1：模型与会话控制 ------------------------------------- */

    if (typeof document === 'undefined' || document.getElementById('tars-chat-ctrl-css') === null) {
      const style = ui.el('style');
      style.id = 'tars-chat-ctrl-css';
      style.textContent = CTRL_CSS;
      root.appendChild(style);
    }

    const control = makeBlock(ui, '模型与会话控制');
    const ctrlPanel = ui.el('div', 'chat-ctrl-panel');
    control.body.appendChild(ctrlPanel);
    /* 默认收起顶部控制区，把主视口高度留给直聊流与输入框；折叠态标题栏实时展示当前模型与链路摘要。 */
    let ctrlCollapsed = true;
    control.body.style.display = 'none';
    const ctrlHead = control.block.querySelector('.block-head');
    if (ctrlHead) {
      st.ctrlSubEl = ctrlHead.querySelector('.block-sub');
      const ctrlToggle = pseudoButton(ui, '展开', 'help-section-arrow', () => {
        ctrlCollapsed = !ctrlCollapsed;
        control.body.style.display = ctrlCollapsed ? 'none' : '';
        ctrlToggle.textContent = ctrlCollapsed ? '展开' : '收起';
        ctrlToggle.setAttribute('aria-expanded', ctrlCollapsed ? 'false' : 'true');
      });
      ctrlToggle.setAttribute('aria-expanded', 'false');
      ctrlToggle.style.marginLeft = 'auto';
      ctrlHead.appendChild(ctrlToggle);
    }

    const actionHost = ui.el('div', 'act-bar');
    actionHost.style.display = 'flex';
    actionHost.style.flexWrap = 'wrap';
    actionHost.style.gap = '8px';
    actionHost.style.marginBottom = '10px';
    ctrlPanel.appendChild(actionHost);
    const actionHandle = ctx.actions && typeof ctx.actions.render === 'function'
      ? ctx.actions.render(actionHost)
      : null;
    if (actionHandle && typeof actionHandle.onAction === 'function') {
      actionHandle.onAction(() => { void loadState(st); });
    }

    const readout = ui.el('div', 'readout');

    const modelRow = readoutRow(ui, '当前模型');
    st.modelValue = modelRow.value;
    readout.appendChild(modelRow.row);

    /* 标签缩短为「LMC / DSH」：端口细节由右侧状态文案给出，避免固定列溢出压住状态。 */
    const portRow = readoutRow(ui, 'LMC / DSH');
    st.portsValue = portRow.value;
    st.portsValue.title = 'LMC 8080 / DSH 3220';
    st.lmcModelsExtra = portRow.extra;
    readout.appendChild(portRow.row);

    const effortRow = readoutRow(ui, '思考强度与模式');
    st.effortValue = effortRow.value;
    EFFORTS.forEach((effort) => {
      const btn = pseudoButton(ui, effort, 'opt-btn is-ghost', () => { void switchEffort(st, effort); });
      st.effortButtons.push(btn);
      effortRow.extra.appendChild(btn);
    });
    readout.appendChild(effortRow.row);

    const readoutWrap = ui.el('div', 'readout-wrap');
    readoutWrap.appendChild(readout);
    ctrlPanel.appendChild(readoutWrap);

    /* 命令按语义分组；/new、/status、/model cloud、/model local 已由动作条覆盖，不重复。 */
    mountCommandGroups(st, ctrlPanel);
    control.body.appendChild(ctrlPanel);
    root.appendChild(control.block);

    /* --- 块 2：VIVIAN 直聊 TUI ------------------------------------ */

    const chat = makeBlock(ui, 'VIVIAN 直聊', { sub: 'console:owner' });

    const scope = ui.el('div', 'tui-scope');
    const frame = ui.el('div', 'tlx-frame');

    const viewport = ui.el('div', 'tlx-viewport chat-stream-viewport');
    viewport.style.webkitOverflowScrolling = 'touch';
    const streamEl = ui.el('div', 'tlx-stream');
    streamEl.tabIndex = 0;
    viewport.appendChild(streamEl);

    const attachBar = ui.el('div', 'act-bar');
    attachBar.style.display = 'none';
    attachBar.style.flexWrap = 'wrap';
    attachBar.style.gap = '6px';
    attachBar.style.padding = '6px 10px';
    attachBar.style.borderTop = '1px solid var(--line)';

    const fileInput = ui.el('input');
    fileInput.type = 'file';
    fileInput.multiple = true;
    fileInput.style.display = 'none';
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length > 0) {
        void addFilesToComposer(st, fileInput.files);
        fileInput.value = '';
      }
    });

    const prompt = ui.el('div', 'tlx-prompt chat-composer');
    prompt.style.alignItems = 'center';
    prompt.style.gap = '8px';
    prompt.style.flexWrap = 'wrap';
    prompt.style.padding = '12px calc(12px + env(safe-area-inset-right, 0px)) calc(12px + env(safe-area-inset-bottom, 0px)) calc(12px + env(safe-area-inset-left, 0px))';

    const attachBtn = pseudoButton(ui, '[+ 文件/图片]', 'opt-btn is-ghost', () => {
      fileInput.click();
    });
    // 触屏：热区 ≥44px，窄屏也不会缩成一点点。
    const touch = (node) => {
      node.style.minHeight = '44px';
      node.style.minWidth = '44px';
      node.style.display = 'inline-flex';
      node.style.alignItems = 'center';
      node.style.justifyContent = 'center';
      node.style.padding = '0 8px';
      return node;
    };
    touch(attachBtn);
    const glyph = ui.el('span', 'tlx-prompt-glyph', '>');
    const input = ui.el('textarea', 'tlx-filter chat-composer-input');
    input.rows = 2;
    input.style.resize = 'vertical';
    input.style.minHeight = '58px';
    input.style.maxHeight = '148px';
    input.style.boxSizing = 'border-box';
    input.style.lineHeight = '1.45';
    input.style.padding = '9px 12px';
    input.placeholder = '输入消息（Enter 发送 · Shift+Enter 换行 · 支持拖拽/粘贴文件，或输入 /help /compact /model local）';
    input.autocomplete = 'off';
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey) return;
      event.preventDefault();
      void sendText(st, input.value);
    });
    input.addEventListener('paste', (event) => {
      const items = event.clipboardData && event.clipboardData.files;
      if (items && items.length > 0) {
        event.preventDefault();
        void addFilesToComposer(st, items);
      }
    });
    frame.addEventListener('dragover', (event) => {
      event.preventDefault();
    });
    frame.addEventListener('drop', (event) => {
      event.preventDefault();
      const files = event.dataTransfer && event.dataTransfer.files;
      if (files && files.length > 0) {
        void addFilesToComposer(st, files);
      }
    });

    const sendBtn = touch(pseudoButton(ui, '[发送]', 'opt-btn is-primary', () => { void sendText(st, input.value); }));

    /* TinyASR 本地 WASM 语音输入按钮（网页端零显存、零后端依赖；按需加载 35.5MB 模型）。 */
    let chatVoiceRec = null;
    let chatVoiceBusy = false;
    const voiceBtn = touch(pseudoButton(ui, '[语音]', 'opt-btn is-ghost', async () => {
      if (chatVoiceBusy) return;
      if (chatVoiceRec) {
        chatVoiceBusy = true;
        const rec = chatVoiceRec;
        chatVoiceRec = null;
        voiceBtn.textContent = '[识别中…]';
        voiceBtn.classList.remove('is-primary');
        voiceBtn.classList.add('is-ghost');
        setStatus(st, 'TinyASR 本地转写中…');
        try {
          const out = await rec.stopAndTranscribe({ lang: 'zh-Hans', beam: 1 });
          if (out && out.text) {
            input.value = input.value ? input.value.trimEnd() + ' ' + out.text : out.text;
            input.focus();
            setStatus(st, 'TinyASR 识别完成 (' + (out.elapsedMs || 0) + 'ms)');
          } else {
            setStatus(st, '未检测到清晰语音');
          }
        } catch (err) {
          setStatus(st, 'TinyASR 识别失败：' + (err && err.message ? err.message : '未知错误'));
        } finally {
          voiceBtn.textContent = '[语音]';
          chatVoiceBusy = false;
        }
        return;
      }

      const tiny = window.TarsTinyAsr;
      if (!tiny || !tiny.isSupported()) {
        const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SR) {
          setStatus(st, '当前环境不支持 TinyASR WASM 或 SpeechRecognition');
          return;
        }
        const rec = new SR();
        rec.lang = 'zh-CN';
        rec.interimResults = false;
        setStatus(st, '正在使用浏览器语音识别…');
        rec.onresult = (ev) => {
          const txt = ev.results && ev.results[0] && ev.results[0][0] ? ev.results[0][0].transcript : '';
          if (txt) {
            input.value = input.value ? input.value.trimEnd() + ' ' + txt : txt;
            input.focus();
            setStatus(st, '浏览器语音识别完成');
          }
        };
        rec.onerror = () => {
          setStatus(st, '浏览器语音识别失败');
        };
        rec.start();
        return;
      }

      chatVoiceBusy = true;
      try {
        await tiny.load((msg) => setStatus(st, msg));
        chatVoiceRec = await tiny.startRecorder();
        voiceBtn.textContent = '[停止录音]';
        voiceBtn.classList.remove('is-ghost');
        voiceBtn.classList.add('is-primary');
        setStatus(st, '录音中（TinyASR 本地 WASM），再点「停止录音」转文字');
      } catch (err) {
        setStatus(st, '无法启动录音：' + (err && err.message ? err.message : '请检查麦克风权限'));
      } finally {
        chatVoiceBusy = false;
      }
    }));
    voiceBtn.title = 'TinyASR 本地 WASM 语音识别（点击开始/停止录音）';

    /* W35-P3-A：「附带此刻看的屏」——发消息前自动附当前屏源提示（默认关，不改老行为）。 */
    const seeToggle = touch(pseudoButton(ui, '附带此刻看的屏', 'opt-btn is-ghost', () => {
      st.attachSee = !st.attachSee;
      seeToggle.classList.toggle('is-active', st.attachSee);
      seeToggle.setAttribute('aria-pressed', st.attachSee ? 'true' : 'false');
      seeToggle.textContent = '附带此刻看的屏' + (st.attachSee ? ' · 开' : '');
      setStatus(st, st.attachSee ? '已开：发消息前附上当前看屏来源' : '已关：不附看屏上下文');
    }));
    seeToggle.setAttribute('aria-pressed', 'false');
    seeToggle.title = '开场陪看后，发消息会自动带一句「此刻我在看哪块屏」';
    st.seeToggle = seeToggle;

    prompt.appendChild(fileInput);
    prompt.appendChild(attachBtn);
    prompt.appendChild(glyph);
    prompt.appendChild(input);
    prompt.appendChild(seeToggle);
    prompt.appendChild(voiceBtn);
    prompt.appendChild(sendBtn);

    const status = ui.el('div', 'tlx-status');
    const statusText = ui.el('span', 'tlx-status-text', '连接中…');
    status.appendChild(statusText);

    frame.appendChild(viewport);
    const watchHint = ui.el('div', 'tlx-watch-hint');
    watchHint.style.display = 'none';
    watchHint.style.padding = '4px 10px';
    watchHint.style.color = DIM;
    watchHint.style.fontSize = '11px';
    watchHint.style.fontFamily = MONO;
    frame.appendChild(watchHint);
    frame.appendChild(attachBar);
    frame.appendChild(prompt);
    frame.appendChild(status);
    scope.appendChild(frame);
    chat.body.appendChild(scope);
    root.appendChild(chat.block);

    st.streamEl = streamEl;
    st.watchHint = watchHint;
    st.attachBar = attachBar;
    st.input = input;
    st.sendBtn = sendBtn;
    st.statusText = statusText;
    ensureStream(ui, st);

    /* 首次取数；会话/消息拉取轮询统一交给 createPollGuard：后台标签页跳过、上一轮未回不重叠、
       root 离体自停、切回前台且间隔达标补刷一次。轮询仅作降级兜底，SSE 主路径不在此处。 */
    void loadState(st);
    st.poller = createPollGuard({
      root,
      intervalMs: POLL_MS,
      task: () => loadState(st),
      minResumeGapMs: 1500,
      onError: (err) => {
        setStatus(st, '轮询异常：' + (err && err.message ? err.message : '未知错误'));
      },
    });
    st.poller.start();

    return root;
  },
};
