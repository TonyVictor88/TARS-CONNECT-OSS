/**
 * console · 控制台（P1）
 * 终端语义日志流：render 首挂载取数并铺首屏；update 只做增量追加。
 * - DOM 窗口 / 内存窗口由设置项 console.keepLines 驱动（后端枚举 300/600/1200，默认 300）；
 *   内存窗口 ≥ DOM 窗口 6 倍并带硬上限；设置读失败 / 缺失 / 非法时回落 300 并留一行说明；
 * - 默认追尾，用户上滑暂停并提示「已暂停 · 新 N 条 ↓」；
 * - 判滑动以「文件字节水位」为准：/api/logs 回显的 offset 是「读完最后一条完整行后的字节位置」，
 *   两次 offset 之差 = 本轮新增行占用的净字节数；从批末按 UTF-8 字节回推，能正好落在行边界才算数。
 *   字节数是唯一确定的证据，同秒同字节的连块、满窗前滑都不会让它失真；
 * - 二级防线是「原始行前缀一致性」：拿不到 offset 差时（src=all 的合并形状 offset 恒 0、
 *   首次、切源），把内存里的原始行窗口与本轮未筛选行逐行严格比对，取最长公共前缀；
 *   头部没变就精确取出新增后缀，同秒同字节连块、满窗前滑都不会静默丢行；
 * - 三级防线才是「本批序号+内容」签名游标（附位置 idx / 批长 len / 同签名行数 occ）：
 *   仅在既无 offset 又无可用原始行窗口时兜底，先比对尾部 5 条，未命中再按序号位置核对
 *   四道检查，不做 DOM 全量 diff；
 * - 只经 ctx.api.get 取数；update 不触发整页刷新，只用 createElement + textContent，不直连网络。
 *
 * 筛选与动作分层：
 * - 头部行左侧 chips（视图切换：全部 / 桥 / SnowLuma / 看守），每个 chip 带计数；
 * - 头部行右侧操作条（清屏），与视图切换不同形、不同容器；
 * - 清屏为本地动作：保留清屏前内存窗口，inline 条提示「已本地清屏 · 隐藏 N 条」并可一键恢复；
 * - 空源 chip 灰态，空态给出原因并提供「回到全部」。
 *
 * 可读性层（不改日志原文与终端语义）：
 * - 每行 `.log-entry` 包 `.log-row` 三列网格（时间 62 / 来源 84 / 文本 1fr）；
 * - 文本内可识别的数字/单位/分隔符拆成 `.num` `.unit` `.sep` 子节点，
 *   拼接回的 textContent 与原日志逐字一致；
 * - 单行省略的行点击展开 `.tui-row-detail` 多行块，再点收起；可同时展开多行，
 *   展开态不被后续增量追加踩掉；新追加行挂 `.fresh` 90ms 一次性淡出后摘类。
 *
 * §22 页面分块：根容器 .blocks；两个 .block —— 顶部「筛选工具带」与「日志流」。
 * 筛选块不给 .block-head / .block-sub：来源 chips、清屏、右侧统计计数全压在一行工具带里
 * （超宽自然折行，回落说明独占一行），把高度全部让给日志流；
 * 日志块同样不带 .block-head，TUI 面板（variant:stream）直接铺满，与 DSH 页观感一致。
 *
 * 动作声明：本页零写动作（index.ts 只注册 GET /api/logs），故 manifest.actions[] 为空数组，
 * 页面上不存在任何 POST。chips / 清屏 / 恢复 / 回到全部都是纯本地视图控件
 * （不改数据、不出网、不落盘），不属于 §2.1 的动作按钮，因此不经 ctx.actions.render 渲染。
 */

'use strict';

import { noisePlaceholderEntry, partitionNoise, readFilterEnabled } from '../_shared/log-filter.js';

const noisePlaceholder = noisePlaceholderEntry;

/* 容量兜底与硬上限保护；运行期容量来自设置项 console.keepLines（见 resolveKeepLines）。 */
const SETTINGS_KEY = 'console.keepLines';
const DEFAULT_KEEP = 300;
const ALLOWED_KEEP = [300, 600, 1200];
const HARD_DOM_MAX = 1200;
const HARD_MEM_MAX = 12000;
const MIN_MEM_CAP = 2000;
const MEM_MULTIPLIER = 6;
const SETTINGS_REFRESH_MS = 5000;
const TAIL_N = 5;
const BOTTOM_GAP = 24;

const DEFAULT_FILTERS = [
  { id: 'all', label: '全部', src: 'all', tag: null, countKey: 'all' },
  { id: 'bridge', label: 'QQ 桥', src: 'bridge', tag: '[bridge]', countKey: 'bridge' },
  { id: 'snowluma', label: 'SnowLuma', src: 'snowluma', tag: '[snowluma]', countKey: 'snowluma' },
  { id: 'watch', label: '看守', src: 'watchdog', tag: '[watchdog]', countKey: 'watchdog' },
];

const LINE_RE = /^(\d{2}:\d{2}:\d{2}) \[([^\]]+)\] (.*)$/;

/* 数字 / 单位 / 分隔符拆分：只识别下列模式，切出来的子串都是原文切片，不做改写。 */
const NUM_RE = /\d+(?:\.\d+)?/;
const UNIT_RE = /^(ms|µs|us|kb|mb|gb|bit|bps|%|px|s|b)(?=\s|[^A-Za-z]|$)/i;
const SLASH_RE = /^(\s*)\/(\s*)/;
const PORT_COLON_RE = /^:(\d)/;

function buildFilterList(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return DEFAULT_FILTERS.slice();
  const list = [{ id: 'all', label: '全部', src: 'all', tag: null, countKey: 'all' }];
  const seen = new Set(['all']);
  for (const s of sources) {
    if (!s || typeof s.id !== 'string' || !s.id) continue;
    const id = s.id === 'watchdog' ? 'watch' : s.id;
    if (seen.has(id)) continue;
    seen.add(id);
    list.push({
      id,
      label: typeof s.label === 'string' && s.label.trim() ? s.label.trim() : s.id,
      src: s.id,
      tag: typeof s.tag === 'string' && s.tag.trim() ? s.tag.trim() : `[${s.id}]`,
      countKey: s.id,
    });
  }
  return list;
}

function filterOf(id, filters) {
  const list = Array.isArray(filters) && filters.length ? filters : DEFAULT_FILTERS;
  return list.find((f) => f.id === id || f.src === id) || list[0];
}

function logsPath(id, filters) {
  const f = filterOf(id, filters);
  return '/api/logs?src=' + encodeURIComponent(f.src);
}

/** 解析默认回落容量（DOM 300 · 内存 ≥2000）。 */
function fallbackKeep(reason) {
  return {
    dom: DEFAULT_KEEP,
    mem: Math.max(MIN_MEM_CAP, DEFAULT_KEEP * MEM_MULTIPLIER),
    note: reason,
    raw: null,
  };
}

/**
 * 按设置响应解析容量档位；非法 / 缺失 / 读失败一律回落默认 300，并带一行说明原因。
 * 白名单与后端 SETTINGS_SCHEMA 对齐（300 / 600 / 1200），前端只做防御性复核。
 */
function resolveKeepLines(payload) {
  if (!payload || typeof payload !== 'object' || !payload.settings || typeof payload.settings !== 'object') {
    return fallbackKeep('设置接口未返回有效配置，已回落默认 ' + DEFAULT_KEEP + ' 行');
  }
  const raw = payload.settings[SETTINGS_KEY];
  if (raw == null) {
    return fallbackKeep('设置项「控制台保留行数」缺失，已回落默认 ' + DEFAULT_KEEP + ' 行');
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || !ALLOWED_KEEP.includes(n)) {
    return fallbackKeep('保留行数值非法（' + String(raw) + '），已回落默认 ' + DEFAULT_KEEP + ' 行');
  }
  const dom = Math.min(n, HARD_DOM_MAX);
  const mem = Math.min(HARD_MEM_MAX, Math.max(MIN_MEM_CAP, dom * MEM_MULTIPLIER));
  return { dom, mem, note: null, raw: n };
}

/** 把解析出的容量写进状态；容量变小时立即裁剪 DOM / 内存窗口，不重建页面。 */
function applyCaps(st, resolved) {
  st.domCap = resolved.dom;
  st.memCap = resolved.mem;
  st.keepRaw = resolved.raw;
  if (st.capNote) {
    if (resolved.note) {
      st.capNote.textContent = resolved.note;
      st.capNote.style.display = '';
    } else {
      st.capNote.textContent = '';
      st.capNote.style.display = 'none';
    }
  }
  if (st.buffer && st.buffer.length > st.memCap) {
    st.buffer = st.buffer.slice(-st.memCap);
  }
  if (st.rawBuf && st.rawBuf.length > st.memCap) {
    st.rawBuf = st.rawBuf.slice(-st.memCap);
  }
  if (st.stream && st.stream.children.length > st.domCap) trimDom(st);
}

/** 经壳层 ctx.api 读设置（ui.js 不直连 fetch）；节流重读，失败回落默认并留说明。 */
async function loadSettings(ctx, st, force) {
  const now = Date.now();
  if (!force && st.settingsBusy) return;
  if (!force && now - st.settingsAt < SETTINGS_REFRESH_MS) return;
  st.settingsBusy = true;
  let payload = null;
  try {
    const r = await ctx.api.get('/api/settings');
    if (r && r.ok !== false) payload = r;
  } catch {
    payload = null;
  }
  st.settingsBusy = false;
  st.settingsAt = now;
  const resolved = payload
    ? resolveKeepLines(payload)
    : fallbackKeep('设置接口读取失败，已回落默认 ' + DEFAULT_KEEP + ' 行');
  applyCaps(st, resolved);
  /* DEBUG 噪音折叠开关：规则与设置键真源在 _shared/log-filter.js，缺键/失败默认开。 */
  st.filterNoise = readFilterEnabled(payload);
}

function parseLine(line) {
  const text = String(line == null ? '' : line);
  const m = text.match(LINE_RE);
  if (m) return { time: m[1], source: m[2], body: m[3] };
  return { time: '', source: '', body: text };
}

/* ---------- TUI 渲染层适配（S4） ----------
 * __TuiLog 由 ui/tui-log.js 提供；全局缺失时 useTui=false，整条旧 DOM 管线原样保留。
 * 适配层只换 DOM 落点：取数 / offset 水位 / 前缀一致性 / 签名游标等引擎一律不动。 */
function tuiLib() {
  return (typeof globalThis !== 'undefined' && globalThis.__TuiLog) || null;
}

function tuiEntryOf(line) {
  const p = parseLine(line);
  const Lib = tuiLib();
  const level = Lib ? Lib.classifyLevel(p.body, p.source) : 'INFO';
  return { time: p.time, level, src: p.source, msg: p.body };
}

/** 内容签名 = 时间 + 正文。只用于「同一位置」的内容核对，本身不作游标身份。 */
function contentSig(line) {
  const p = parseLine(line);
  return p.time + '\u0001' + p.body;
}

/**
 * 行签名 = 本批序号 + 内容。序号让「同秒同字节的连块」里每一行都拿到不同签名，
 * 因此尾部快匹配命中即同一位置，不会把连块中任意一条误当成游标。
 * 纯函数：同 (line, ord) 恒定返回同一串；同一行同一序号重复调用幂等。
 */
function signature(line, ord) {
  return String(ord) + '\u0001' + contentSig(line);
}

/** 本批里与给定内容签名完全相同的行数（用于识别窗口滑动把同签名行挤出）。 */
function countContent(vis, content) {
  let n = 0;
  for (let i = 0; i < vis.length; i++) {
    if (contentSig(vis[i]) === content) n++;
  }
  return n;
}

/** 以 vis[idx] 为游标：记住签名、内容、位置、批长与同签名行数，供下轮定位。 */
function makeCursor(vis, idx) {
  if (idx < 0 || idx >= vis.length) return null;
  const content = contentSig(vis[idx]);
  return { key: signature(vis[idx], idx), content, idx, len: vis.length, occ: countContent(vis, content) };
}

function visibleOf(lines, id, filters) {
  const f = filterOf(id, filters);
  return f.tag ? lines.filter((l) => String(l || '').includes(f.tag)) : lines.slice();
}

/* ---------- DEBUG 噪音折叠（规则真源 ../_shared/log-filter.js，timeline 共用同一模块） ---------- */

/**
 * 渲染侧分区：过滤开时把 DEBUG 噪音行摘进 noiseBuf，只把 kept 交给面板/旧视口；
 * 过滤关时原样返回全量。内部 buffer / rawBuf 引擎仍持有未筛行，游标与水位比对不受影响。
 */
function partitionView(vis, st) {
  if (!st.filterNoise) return { kept: vis.slice(), noise: [] };
  const { kept, noise } = partitionNoise(vis);
  return { kept, noise };
}

/** 旧视口折叠占位行（span 语义承载，不造 <button>）。 */
function buildNoiseBar(ui, count, expanded) {
  const bar = ui.el('div', 'log-noise-bar');
  bar.setAttribute('role', 'button');
  bar.tabIndex = 0;
  bar.dataset.noiseToggle = '1';
  bar.textContent = noisePlaceholder(count, expanded).msg;
  return bar;
}

/* ---------- 行选择器兼容（TUI 面板两种形态） ----------
 * 面板行由 ui/tui-log.js 的流原语创建，行类随外壳形态变化：
 *   - 表格形态（默认）：.tlx-row（行上同时挂 .tlx-stream-row）
 *   - 流形态（variant: 'stream'）：.tlx-flow-row（行上同样挂 .tlx-stream-row）
 * 因此「按行遍历 / 按行定位」只认 .tlx-stream-row，并把旧 .tlx-row 一并纳入，
 * 两种形态下取值一致、序号对齐（都在 stream 内，光标块挂在行内部不算行）。 */
/** stream 下的行节点数组（按 DOM 顺序），表头 / 状态栏不在 stream 内，天然排除。
 *  两种行类都收（.tlx-stream-row 必在；.tlx-row / .tlx-flow-row 只是形态标记），
 *  querySelectorAll 对同时带两类名的节点只返回一次，序号不会重。 */
function streamRows(stream) {
  if (!stream || typeof stream.querySelectorAll !== 'function') return [];
  return Array.prototype.slice.call(stream.querySelectorAll('.tlx-stream-row, .tlx-row'));
}

/** 噪音占位行：先认 data-noise-toggle 标记，再退回「—— 」文案前缀（占位行不一定在末行）。
 *  首次按文案认出来后补打标记，后续（含打字机动效尚未铺完文案时）都能稳定命中。 */
function findNoiseRow(rows) {
  for (const row of rows) {
    if (row.dataset && row.dataset.noiseToggle) return row;
    const t = row.querySelector('.tlx-type-text');
    if (t && String(t.textContent).startsWith('—— ')) {
      if (row.dataset) row.dataset.noiseToggle = '1';
      return row;
    }
  }
  return null;
}

/** 增量后就地刷新占位行文案；按文案前缀定位（占位行不一定在末行）。 */
function refreshNoisePlaceholder(st) {
  const count = st.noiseBuf ? st.noiseBuf.length : 0;
  const msg = st.filterNoise && count ? noisePlaceholder(count, st.expandNoise).msg : null;
  if (st.tui) {
    const barRow = findNoiseRow(streamRows(st.tui.stream));
    if (!barRow || !msg) return;
    const text = barRow.querySelector('.tlx-type-text');
    if (text) text.textContent = msg;
    return;
  }
  const bar = st.stream && st.stream.querySelector('.log-noise-bar');
  if (!msg) { if (bar) bar.remove(); return; }
  if (bar) bar.textContent = msg;
}

const UTF8 = typeof TextEncoder === 'function' ? new TextEncoder() : null;

/**
 * 一条日志行在文件里的 UTF-8 字节数（不含行尾符）。
 * 汉字一字 3 字节，所以绝对不能用 String.length 当字节数。与 fs 读到的 Buffer 长度同口径。
 */
function utf8Bytes(s) {
  const text = String(s == null ? '' : s);
  if (UTF8) return UTF8.encode(text).length;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i += 1; }
    else n += 3;
  }
  return n;
}

/**
 * 从批末向前累加 UTF-8 字节，求「正好凑够 bytes 字节」的末尾行数。
 * 每行占 utf8Bytes(行) + nlBytes（行尾符）字节，口径同 server/data/local/logs.ts 的 splitLines。
 * 凑不整（跨过行边界）就返回 null —— 那说明这批行和字节数对不上，交由调用方重建，绝不猜。
 */
function tailLineCount(lines, bytes, nlBytes) {
  let need = bytes;
  for (let i = lines.length - 1; i >= 0; i--) {
    need -= utf8Bytes(lines[i]) + nlBytes;
    if (need === 0) return lines.length - i;
    if (need < 0) return null; // 越过行边界：字节数与行数不能整除
  }
  return null; // 需要的字节比整窗还多：窗口承载不了这次增量
}

/**
 * 用 offset 差算出本轮新增的末尾行数。
 * 行尾符先按 LF（1 字节）算，不成立再按 CRLF（2 字节）算；两种都对不上返回 null。
 * 实测 E:/qq-agent/qq-bridge/state/bridge.log 为纯 LF、无 BOM、无空行（1307 行 = 95605 字节逐字节对平）。
 */
function newLinesByBytes(lines, deltaBytes) {
  if (!(deltaBytes > 0)) return 0;
  for (const nlBytes of [1, 2]) {
    const n = tailLineCount(lines, deltaBytes, nlBytes);
    if (n != null) return n;
  }
  return null;
}

function appendPlain(host, text) {
  if (text) host.appendChild(document.createTextNode(text));
}

/**
 * 把正文拆成 文本 / .num / .unit / .sep 子节点。
 * 所有节点的 textContent 按原顺序拼回必须与 body 逐字一致（只切不改写）。
 */
function fillLogText(ui, host, body) {
  let rest = body;
  for (;;) {
    const m = rest.match(NUM_RE);
    if (!m) {
      appendPlain(host, rest);
      return;
    }
    const at = m.index;
    appendPlain(host, rest.slice(0, at));
    host.appendChild(ui.el('span', 'num', m[0]));
    rest = rest.slice(at + m[0].length);

    const um = rest.match(UNIT_RE);
    if (um) {
      host.appendChild(ui.el('span', 'unit', um[0]));
      rest = rest.slice(um[0].length);
    }

    const sm = rest.match(SLASH_RE);
    if (sm) {
      appendPlain(host, sm[1]);
      host.appendChild(ui.el('span', 'sep', '/'));
      appendPlain(host, sm[2]);
      rest = rest.slice(sm[0].length);
      continue;
    }

    const pm = rest.match(PORT_COLON_RE);
    if (pm) {
      host.appendChild(ui.el('span', 'sep', ':'));
      rest = rest.slice(1);
    }
  }
}

function buildEntry(ui, line, fresh) {
  const p = parseLine(line);
  const entry = ui.el('div', 'log-entry');
  const row = ui.el('div', 'log-row');

  row.appendChild(ui.el('span', 'log-time', p.time));
  row.appendChild(ui.el('span', 'log-source', p.source ? '[' + p.source + ']' : ''));

  const text = ui.el('span', 'log-text');
  fillLogText(ui, text, p.body);
  text.title = p.body;
  row.appendChild(text);

  const detail = ui.el('div', 'tui-row-detail');
  detail.textContent = p.body;
  detail.hidden = true;

  entry.appendChild(row);
  entry.appendChild(detail);
  entry._row = row;
  entry._detail = detail;
  row._entry = entry;

  if (fresh) row.classList.add('fresh');
  return entry;
}

function isAtBottom(stream) {
  return stream.scrollTop + stream.clientHeight >= stream.scrollHeight - BOTTOM_GAP;
}

function scrollToBottom(st) {
  if (st.tui) { st.tui.goBottom(); return; }
  st.settingScroll = true;
  requestAnimationFrame(() => {
    st.stream.scrollTop = st.stream.scrollHeight;
    st.settingScroll = false;
  });
}

function showPause(st) {
  if (!st.pauseBar) return;
  st.pauseBar.textContent = '已暂停 · 新 ' + st.pausedCount + ' 条 ↓';
  st.pauseBar.classList.add('is-on');
  st.pauseBar.style.display = '';
}

function hidePause(st) {
  if (!st.pauseBar) return;
  st.pauseBar.classList.remove('is-on');
  st.pauseBar.style.display = 'none';
}

function syncPauseBar(st) {
  if (st.follow) hidePause(st);
  else if (st.pausedCount > 0) showPause(st);
}

function clearStream(st) {
  // 清流就该连空态一起清 —— TUI 模式 setEntries([]) 只清条目、DOM 里的 .empty-state
  // 不动，若不在这一处统一处理，每个调用点都得自己补一次，漏一处就是叠占位/残留占位。
  if (st.tui) { st.tui.setEntries([]); stripEmptyState(st); return; }
  while (st.stream.firstChild) st.stream.removeChild(st.stream.firstChild);
}

function stripEmptyState(st) {
  const host = st.tui ? st.tui.root : st.stream;
  // 必须清「全部」：TUI 模式下 clearStream() 只清条目、不删 DOM 节点，
  // 空态若按 querySelector 只删第一个，点一次筛选就会多叠一份占位。
  host.querySelectorAll('.empty-state').forEach((n) => n.remove());
}

function seedFrom(st, vis, raw) {
  clearStream(st);
  st.buffer = vis.slice(-st.memCap);
  // 原始行窗口（未筛选）只供前缀比对：src=all 的 offset 恒 0，签名法在满窗连块下不完备，
  // 需要一个能逐行严格对齐的基准。清屏恢复 / 筛选切换都靠 seedFrom 重置它。
  st.rawBuf = Array.isArray(raw) ? raw.slice(-st.memCap) : null;

  const view = partitionView(vis, st);
  st.noiseBuf = view.noise;
  const shown = st.expandNoise ? vis.slice(-st.domCap) : view.kept.slice(-st.domCap);
  if (st.tui) {
    const entries = shown.map(tuiEntryOf);
    if (st.filterNoise && view.noise.length) entries.push(noisePlaceholder(view.noise.length, st.expandNoise));
    st.renderedEntries = entries;
    st.tui.setEntries(entries);
  } else {
    shown.forEach((line) => st.stream.appendChild(buildEntry(st.ui, line, false)));
    if (st.filterNoise && view.noise.length) {
      st.stream.appendChild(buildNoiseBar(st.ui, view.noise.length, st.expandNoise));
    }
  }
  st.cursor = vis.length ? makeCursor(vis, vis.length - 1) : null;
}

/** 按后端下发的动态 sources[] 同步顶部筛选 chips（零闪烁，仅签名变化时重建）。 */
function reconcileFilters(ctx, st, sources) {
  if (!Array.isArray(sources) || sources.length === 0 || !st.chipRow) return;
  const next = buildFilterList(sources);
  const sig = next.map((f) => `${f.id}:${f.label}`).join('|');
  if (sig === st.filterSig) return;
  st.filterSig = sig;
  st.filters = next;
  if (!next.some((f) => f.id === st.filter)) {
    st.filter = 'all';
  }
  st.chips.forEach((c) => {
    try { c.chip.remove(); } catch { /* noop */ }
  });
  st.chips = [];
  next.forEach((f) => {
    const chip = st.ui.el('span', 'filter-chip');
    const on = st.filter === f.id;
    chip.setAttribute('role', 'radio');
    chip.setAttribute('aria-checked', on ? 'true' : 'false');
    chip.tabIndex = 0;
    const label = st.ui.el('span', 'chip-label', f.label);
    const count = st.ui.el('span', 'chip-count', '0');
    chip.appendChild(label);
    chip.appendChild(count);
    if (on) chip.classList.add('is-active');
    bindActivate(chip, () => onSwitchFilter(ctx, st, f.id));
    if (st.clearBtn && st.clearBtn.parentNode === st.chipRow) {
      st.chipRow.insertBefore(chip, st.clearBtn);
    } else {
      st.chipRow.appendChild(chip);
    }
    st.chips.push({ id: f.id, chip, labelEl: label, countEl: count });
  });
}

/** 用后端 counts 回填各 chip 计数；空源 chip 置灰（全部除外）。 */
function applyCounts(st, counts) {
  if (!counts) return;
  st.chips.forEach((c) => {
    const f = filterOf(c.id, st.filters);
    const n = Number(counts[f.countKey] || 0);
    c.countEl.textContent = String(n);
    c.chip.classList.toggle('is-empty', n === 0 && f.id !== 'all');
  });
}

function applyStats(st, lines, counts) {
  const list = Array.isArray(st.filters) && st.filters.length ? st.filters : DEFAULT_FILTERS;
  const nonAll = list.filter((f) => f.id !== 'all');
  const segs = [];
  for (const f of nonAll) {
    const n = counts && Number.isFinite(Number(counts[f.countKey]))
      ? Number(counts[f.countKey])
      : lines.filter((l) => String(l || '').includes(f.tag)).length;
    if (n > 0 || segs.length < 3) {
      segs.push(f.label + ' ' + n);
    }
    if (segs.length >= 5) break;
  }
  const extra = nonAll.length > segs.length ? ` · 共 ${nonAll.length} 源` : '';
  const text = segs.join(' · ') + extra;
  if (st.countEl.textContent !== text) st.countEl.textContent = text;
}

async function fetchLines(ctx, st) {
  const r = await ctx.api.get(logsPath(st.filter, st.filters));
  if (!r || r.ok === false) return { offline: true, lines: [], counts: null, sources: null, src: null, offset: null };
  return {
    offline: false,
    lines: Array.isArray(r.lines) ? r.lines : [],
    counts: r.counts || null,
    sources: Array.isArray(r.sources) ? r.sources : null,
    src: typeof r.src === 'string' ? r.src : null,
    // offset = 后端读完最后一条完整行后的字节位置（下次从这里读），文件以换行结尾时即文件大小。
    offset: typeof r.offset === 'number' && Number.isFinite(r.offset) ? r.offset : null,
  };
}

/** 记住本轮响应的字节水位；src 一并记，换源（各文件独立基址）时自动失效。 */
function rememberOffset(st, data) {
  st.offset = Number.isFinite(data.offset) ? data.offset : null;
  st.offsetSrc = data.src;
}

/**
 * 同一来源两次 offset 之差 = 本轮新增的净字节数。
 * 拿不到可比基础时返回 null：首次 / 切源 / src=all（合并形状 offset 恒 0）/
 * offset 缺失。负数留给调用方判轮转。
 */
function offsetGap(st, data) {
  const now = data.offset;
  const prev = st.offset;
  if (!Number.isFinite(now) || !Number.isFinite(prev)) return null;
  if (now <= 0 || prev <= 0) return null;
  if (data.src == null || data.src !== st.offsetSrc) return null;
  return now - prev;
}

/**
 * 三级防线（前缀一致性）的注释见 planDelta。
 * 用 st.rawBuf（原始行窗口，未筛选）与本轮 raw（未筛选）逐行严格比对，求最长公共前缀 L：
 *   L === rawBuf.length && raw 更长  ⇒ 新增 = raw.slice(L)，精确（同秒同字节连块也不失真）；
 *   L === rawBuf.length && 等长      ⇒ 无新增（空数组，幂等）；
 *   L <  rawBuf.length               ⇒ 窗口头部变了（前滑 / 轮转 / 批变短 / 筛选切换）⇒ null 重建；
 *   rawBuf 为空 / 缺失               ⇒ null（交给 locateDelta 兜底）。
 * 必须在 raw（未筛选）上比：拿 vis 比会把筛选切换误判成滑动。
 * 短路：一旦某行不等立刻退出，不把整窗比完。
 */
function prefixDelta(buf, raw) {
  if (!Array.isArray(buf) || buf.length === 0) return null;
  if (!Array.isArray(raw)) return null;
  const cap = Math.min(buf.length, raw.length);
  let L = 0;
  while (L < cap && buf[L] === raw[L]) L++;
  return L === buf.length ? raw.slice(L) : null;
}

/**
 * 二级防线（签名法）：拿不到 offset 差时才用。定位游标在新一批可见行中的位置，返回应追加的新行。
 * 快速路径：尾部 TAIL_N 条按「序号+内容」签名逐条精确比对，无新增即空 delta；
 * 慢速路径：签名未命中说明批往后长了，按序号推进——游标仍在 cur.idx，其后全部算新增；
 * 返回 null 表示游标已不可信（轮转 / 批变短 / 该序号已换行 / 同签名行被挤出窗口），调用方重建兜底。
 * 注意：序号是「位置」不是「身份」，满窗（MAX_LINES 顶满）前滑后同一序号指向另一物理行，
 * 同秒同字节连块下 signature 仍可能相等 ⇒ 此路径在满窗边界本就不完备，
 * 故仅在既无 offset 又无可用原始行窗口时兜底。
 */
function locateDelta(st, vis) {
  const cur = st.cursor;
  if (cur == null) return vis.slice();

  const from = Math.max(0, vis.length - TAIL_N);
  for (let i = from; i < vis.length; i++) {
    if (signature(vis[i], i) === cur.key) return vis.slice(i + 1);
  }

  if (vis.length < cur.len) return null; // 批变短：轮转 / 截断
  if (cur.idx >= vis.length) return null;
  if (contentSig(vis[cur.idx]) !== cur.content) return null; // 该序号上已换行：滑窗或轮转
  if (countContent(vis, cur.content) < cur.occ) return null; // 同签名行被挤出窗口，序号不可信
  return vis.slice(cur.idx + 1);
}

/**
 * 决定本轮追加什么。返回 null = 游标不可信，调用方 seedFrom 重建；返回数组（可为空）= 要追加的行。
 * 一级（唯一确定证据）：offset 差 = 本轮新增行占用的净字节数，从批末按字节回推出整数行数。
 *   Δ==0 ⇒ 空 delta（幂等）；Δ<0 ⇒ 轮转 / 截断，必须重建；凑不出整数行 ⇒ 无法确定，必须重建。
 * 二级（前缀一致性）：拿不到 offset 差时（src=all 的合并形状 offset 恒 0、首次、切源），
 *   用原始行窗口与本轮 raw 逐行严格比对；头部一致即精确取出新增后缀，头部变了就重建。
 * 三级（兜底）：既拿不到 offset 差、原始行窗口也缺失时，才退回签名法 locateDelta。
 * 新增行先按原始响应切（不先过滤），再套当前筛选，保证与 vis 的后缀一一对应。
 */
function planDelta(st, data, vis) {
  const raw = data.lines;
  const gap = offsetGap(st, data);
  if (gap != null) {
    if (gap === 0) return [];
    if (gap < 0) return null;
    const n = newLinesByBytes(raw, gap);
    if (n == null) return null;
    // 附加核对：水位在涨，批长不可能变短（批长只可能顶在上限或按新增行数增长）。
    if (st.cursor != null && raw.length < st.cursor.len) return null;
    return visibleOf(raw.slice(raw.length - n), st.filter, st.filters);
  }
  const byPrefix = prefixDelta(st.rawBuf, raw);
  if (byPrefix != null) return visibleOf(byPrefix, st.filter, st.filters);
  // 有原始行窗口但头部对不上（前滑 / 轮转 / 批变短）⇒ 直接重建，不再降级签名法。
  if (Array.isArray(st.rawBuf) && st.rawBuf.length) return null;
  return locateDelta(st, vis);
}

/**
 * 声明式可点控件：不是原生可点元素，故手动补 role / 键位。
 * 鼠标 click 与键盘 Enter / Space 走同一条 fire 路径，键位分支 preventDefault 抑制默认滚动。
 */
function bindActivate(node, fire) {
  node.addEventListener('click', () => fire());
  node.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      fire();
    }
  });
  return node;
}

function streamHost(st) {
  return st.tui ? st.tui.root : st.stream;
}

function showEmptySource(ctx, st, f) {
  clearStream(st); // 内含清空态，这里不要再补一次
  const back = ctx.ui.el('span', 'link-btn', '回到全部');
  back.setAttribute('role', 'button');
  back.tabIndex = 0;
  bindActivate(back, () => onSwitchFilter(ctx, st, 'all'));
  streamHost(st).appendChild(ctx.ui.emptyState(
    '该源当前无日志',
    f.label,
    '上游日志文件为空，暂无记录；可切回全部查看其它来源。',
    back,
  ));
  st.cursor = null;
  st.buffer = [];
  st.rawBuf = null;
}

async function reload(ctx, st) {
  st.ui = ctx.ui;
  let data;
  try {
    data = await fetchLines(ctx, st);
  } catch {
    data = { offline: true, lines: [], counts: null, sources: null, src: null, offset: null };
  }
  reconcileFilters(ctx, st, data.sources);
  const vis = visibleOf(data.lines, st.filter, st.filters);
  applyCounts(st, data.counts);
  applyStats(st, data.lines, data.counts);
  rememberOffset(st, data); // 首屏铺完要把字节水位记下来，下一轮才有得比
  clearStream(st);
  hideClearBar(st);

  if (data.offline) {
    streamHost(st).appendChild(ctx.ui.emptyState('本地日志暂不可用', '', '本机链路与插件日志当前读取失败，恢复后自动按来源展示。'));
    st.cursor = null;
    st.buffer = [];
    st.rawBuf = null;
    return;
  }
  if (!vis.length) {
    showEmptySource(ctx, st, filterOf(st.filter, st.filters));
    return;
  }
  seedFrom(st, vis, data.lines);
  scrollToBottom(st);
}

function trimDom(st) {
  if (st.tui) return; // TUI 模型由面板自管；旧 DOM 裁剪只作用于旧管线
  if (st.stream.children.length <= st.domCap) return;
  const anchor = st.follow ? null : st.stream.scrollTop;
  while (st.stream.children.length > st.domCap) {
    st.stream.removeChild(st.stream.firstChild);
  }
  if (anchor != null) {
    st.settingScroll = true;
    st.stream.scrollTop = anchor;
    st.settingScroll = false;
  }
}

function appendDelta(ctx, st, delta, vis, raw) {
  stripEmptyState(st);
  // 原始行窗口随本轮响应整体刷新（与 st.buffer 的可见行窗口各管各的）。
  st.rawBuf = Array.isArray(raw) ? raw.slice(-st.memCap) : null;
  if (st.tui) {
    delta.forEach((line) => {
      st.buffer.push(line);
      if (st.buffer.length > st.memCap) st.buffer.shift();
    });
    const dView = st.filterNoise ? partitionNoise(delta) : { kept: delta, noise: [] };
    if (dView.noise.length) st.noiseBuf.push(...dView.noise);
    st.tui.appendEntries(dView.kept.map(tuiEntryOf));
    st.renderedEntries = st.renderedEntries.concat(dView.kept.map(tuiEntryOf));
    refreshNoisePlaceholder(st);
    // 游标落在本批末条（序号 = 批长-1），不是「最后一条 delta 的签名」——delta 可能只有几行。
    st.cursor = makeCursor(vis, vis.length - 1);
    return;
  }
  const dView = st.filterNoise ? partitionNoise(delta) : { kept: delta, noise: [] };
  if (dView.noise.length) st.noiseBuf.push(...dView.noise);
  for (const line of dView.kept) {
    st.buffer.push(line);
    if (st.buffer.length > st.memCap) st.buffer.shift();
    const entry = buildEntry(ctx.ui, line, true);
    st.stream.appendChild(entry);
    const row = entry._row;
    setTimeout(() => row.classList.remove('fresh'), 120);
  }
  refreshNoisePlaceholder(st);
  // 游标落在本批末条（序号 = 批长-1），不是「最后一条 delta 的签名」——delta 可能只有几行。
  st.cursor = makeCursor(vis, vis.length - 1);
  trimDom(st);
  if (st.follow) {
    scrollToBottom(st);
  } else {
    st.pausedCount += delta.length;
    showPause(st);
  }
}

async function refreshIncremental(ctx, st) {
  let data;
  try {
    data = await fetchLines(ctx, st);
  } catch {
    return; // 取数失败：不动 DOM
  }
  if (data.offline) return; // 离线保持现状，不重绘

  reconcileFilters(ctx, st, data.sources);
  const vis = visibleOf(data.lines, st.filter, st.filters);
  applyCounts(st, data.counts);
  applyStats(st, data.lines, data.counts);

  const delta = planDelta(st, data, vis);
  rememberOffset(st, data);
  if (delta == null) {
    // 游标 / 水位不可信：服务端轮转、截断、或增量无法在行边界上对上，整视图重建兜底
    seedFrom(st, vis, data.lines);
    scrollToBottom(st);
    return;
  }

  if (st.cleared) {
    if (!delta.length) return; // 清屏后尚无新行，保留本地清屏态
    st.cleared = false;
    hideClearBar(st);
  }

  if (!delta.length) return; // 数据签名没变：完全不动 DOM
  appendDelta(ctx, st, delta, vis, data.lines);
}

function bindEvents(st) {
  if (st.tui) return; // TUI 面板自管跟随 / 滚动 / 键盘 / 未读条，旧监听不重复挂
  const stream = st.stream;

  stream.addEventListener('wheel', (e) => {
    if (e.deltaY < 0 && st.follow) st.follow = false;
    syncPauseBar(st);
  }, { passive: true });

  stream.addEventListener('scroll', () => {
    if (st.settingScroll) return;
    if (isAtBottom(stream)) {
      if (!st.follow) {
        st.follow = true;
        st.pausedCount = 0;
        hidePause(st);
      }
    } else {
      st.follow = false;
    }
  });

  stream.addEventListener('keydown', (e) => {
    const bar = e.target && typeof e.target.closest === 'function' ? e.target.closest('.log-noise-bar') : null;
    if (bar && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleNoiseBar(); return; }
    if (e.key === 'Home') {
      e.preventDefault();
      st.settingScroll = true;
      stream.scrollTop = 0;
      st.follow = false;
      st.settingScroll = false;
      syncPauseBar(st);
    } else if (e.key === 'End') {
      e.preventDefault();
      st.follow = true;
      st.pausedCount = 0;
      hidePause(st);
      scrollToBottom(st);
    }
  });

  // 点击占位行：折叠 / 展开 DEBUG 噪音组。
  const toggleNoiseBar = () => {
    st.expandNoise = !st.expandNoise;
    seedFrom(st, st.buffer, st.rawBuf);
    if (st.follow) scrollToBottom(st);
  };

  // 点击行：展开/收起详情块；委托监听，行被回收后无需解绑。
  stream.addEventListener('click', (e) => {
    const target = e.target;
    const bar = target && typeof target.closest === 'function' ? target.closest('.log-noise-bar') : null;
    if (bar) { toggleNoiseBar(); return; }
    const row = target && typeof target.closest === 'function' ? target.closest('.log-row') : null;
    const entry = row && row._entry;
    if (!entry) return;
    const detail = entry._detail;
    const opening = detail.hidden;
    detail.hidden = !opening;
    row.classList.toggle('is-expanded', opening);
  });

  st.pauseBar.addEventListener('click', () => {
    st.follow = true;
    st.pausedCount = 0;
    hidePause(st);
    scrollToBottom(st);
  });
}

async function onSwitchFilter(ctx, st, id) {
  if (st.filter === id) return;
  st.filter = id;
  st.cleared = false;
  st.clearedBuffer = [];
  st.clearedRawBuf = null;
  st.follow = true;
  st.pausedCount = 0;
  st.cursor = null;
  st.buffer = [];
  st.rawBuf = null;
  hideClearBar(st);
  st.chips.forEach((c) => {
    const on = c.id === id;
    c.chip.classList.toggle('is-active', on);
    c.chip.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  await reload(ctx, st);
}

function showClearBar(st, hidden) {
  if (!st.clearBar || !st.clearMsg) return;
  st.clearMsg.textContent = '已本地清屏 · 隐藏 ' + hidden + ' 条';
  st.clearBar.style.display = '';
}

function hideClearBar(st) {
  if (!st.clearBar) return;
  st.clearBar.style.display = 'none';
}

function onClear(ctx, st) {
  // 保留清屏前内存窗口，供「恢复」回填；清屏后只追加水位线之后的新行，不回填历史。
  st.clearedBuffer = st.buffer.slice();
  st.clearedRawBuf = st.rawBuf ? st.rawBuf.slice() : null;
  const hidden = st.clearedBuffer.length;
  st.cleared = true;
  st.follow = true;
  st.pausedCount = 0;
  st.buffer = [];
  hidePause(st);
  clearStream(st);
  showClearBar(st, hidden);
}

function onRestore(ctx, st) {
  if (!st.cleared) return;
  const vis = st.clearedBuffer.slice();
  const raw = st.clearedRawBuf;
  st.clearedBuffer = [];
  st.clearedRawBuf = null;
  st.cleared = false;
  hideClearBar(st);
  seedFrom(st, vis, raw);
  scrollToBottom(st);
}

export default {
  stage: 'P1',

  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'blocks');
    const st = {
      filter: 'all',
      cleared: false,
      clearedBuffer: [],
      clearedRawBuf: null,
      follow: true,
      settingScroll: false,
      pausedCount: 0,
      cursor: null,
      offset: null,
      offsetSrc: null,
      buffer: [],
      rawBuf: null,
      domCap: DEFAULT_KEEP,
      memCap: Math.max(MIN_MEM_CAP, DEFAULT_KEEP * MEM_MULTIPLIER),
      keepRaw: null,
      capNote: null,
      settingsAt: 0,
      settingsBusy: false,
      ui,
      root,
      stream: null,
      viewport: null,
      countEl: null,
      pauseBar: null,
      clearBar: null,
      clearMsg: null,
      chipRow: null,
      clearBtn: null,
      filters: DEFAULT_FILTERS.slice(),
      filterSig: '',
      chips: [],
      tui: null,
      filterNoise: true,
      noiseBuf: [],
      expandNoise: false,
      renderedEntries: [],
    };
    root._console = st;
    const Lib = tuiLib();

    /* 块 1：筛选工具带（单行：动态来源 chips 左 · 清屏 · 统计计数贴右；不带块头 / 块副标，
       超宽自然折行，回落说明独占一行，高度全部留给日志流） */
    const filterBlock = ui.el('div', 'block console-filter');
    const clearBtn = ui.el('span', 'tool-btn', '清屏');
    clearBtn.setAttribute('role', 'button');
    clearBtn.tabIndex = 0;
    bindActivate(clearBtn, () => onClear(ctx, st));
    const chipRow = ui.el('div', 'chip-row');
    chipRow.setAttribute('role', 'radiogroup');
    st.chipRow = chipRow;
    st.clearBtn = clearBtn;
    DEFAULT_FILTERS.forEach((f) => {
      const chip = ui.el('span', 'filter-chip');
      const on = st.filter === f.id;
      chip.setAttribute('role', 'radio');
      chip.setAttribute('aria-checked', on ? 'true' : 'false');
      chip.tabIndex = 0;
      const label = ui.el('span', 'chip-label', f.label);
      const count = ui.el('span', 'chip-count', '0');
      chip.appendChild(label);
      chip.appendChild(count);
      if (on) chip.classList.add('is-active');
      bindActivate(chip, () => onSwitchFilter(ctx, st, f.id));
      chipRow.appendChild(chip);
      st.chips.push({ id: f.id, chip, labelEl: label, countEl: count });
    });
    st.filterSig = DEFAULT_FILTERS.map((f) => `${f.id}:${f.label}`).join('|');
    chipRow.appendChild(clearBtn);
    const countEl = ui.el('div', 'log-stats');
    const capNote = ui.el('div', 'gate-note');
    capNote.style.display = 'none';
    const filterBody = ui.el('div', 'block-body');
    filterBody.appendChild(chipRow);
    filterBody.appendChild(countEl);
    filterBody.appendChild(capNote);
    filterBlock.appendChild(filterBody);
    root.appendChild(filterBlock);

    /* 块 2：日志流（TUI 面板 / 旧视口 + 暂停条 + 本地清屏条，二选一）。
       不再叠 .block-head —— 面板自带标题行，重复块头只会白吃掉一行高度。 */
    const streamBlock = ui.el('div', 'block console-stream-block');
    const streamBody = ui.el('div', 'block-body');

    let viewport = null, stream = null, pauseBar = null, clearBar = null, clearMsg = null;
    if (Lib) {
      const panel = Lib.buildPanel({ title: 'CONSOLE · 动态链路日志流', entries: [], variant: 'stream' });
      st.tui = panel;
      st.stream = panel.stream;
      streamBody.appendChild(panel.root);
      /* 占位行点击：折叠 / 展开 DEBUG 噪音组。
         定位双保险：① 行自带 data-noise-toggle 或「—— 」文案 ⇒ 直接认占位行，
         不依赖序号（用户用面板筛选时 DOM 行会少于 st.renderedEntries，序号会错位）；
         ② 否则回落到 st.renderedEntries 顺序对齐（行类兼容 .tlx-stream-row / .tlx-row）。 */
      panel.root.addEventListener('click', (e) => {
        const hit = e.target && typeof e.target.closest === 'function'
          ? e.target.closest('.tlx-stream-row, .tlx-row')
          : null;
        if (!hit || !panel.stream.contains(hit)) return;
        let toggle = !!(hit.dataset && hit.dataset.noiseToggle) || !!(findNoiseRow([hit]));
        if (!toggle) {
          const ent = st.renderedEntries[streamRows(panel.stream).indexOf(hit)];
          toggle = !!(ent && ent._noiseToggle);
        }
        if (!toggle) return;
        st.expandNoise = !st.expandNoise;
        seedFrom(st, st.buffer, st.rawBuf);
        if (st.follow) scrollToBottom(st);
      });
    } else {
      viewport = ui.el('div', 'log-viewport');
      stream = ui.el('div', 'log-stream');
      stream.tabIndex = 0;
      viewport.appendChild(stream);
      pauseBar = ui.el('div', 'log-paused');
      pauseBar.style.display = 'none';
      viewport.appendChild(pauseBar);

      clearBar = ui.el('div', 'clear-bar');
      clearBar.style.display = 'none';
      clearMsg = ui.el('span', 'clear-bar-msg');
      const restoreBtn = ui.el('span', 'link-btn', '恢复');
      restoreBtn.setAttribute('role', 'button');
      restoreBtn.tabIndex = 0;
      bindActivate(restoreBtn, () => onRestore(ctx, st));
      clearBar.appendChild(clearMsg);
      clearBar.appendChild(restoreBtn);
      viewport.appendChild(clearBar);
      streamBody.appendChild(viewport);
    }

    streamBlock.appendChild(streamBody);
    root.appendChild(streamBlock);

    st.viewport = viewport;
    st.countEl = countEl;
    st.capNote = capNote;
    st.pauseBar = pauseBar;
    st.clearBar = clearBar;
    st.clearMsg = clearMsg;

    bindEvents(st);
    await loadSettings(ctx, st, true);
    await reload(ctx, st);
    return root;
  },

  async update(ctx, host) {
    const st = host && host._console;
    if (!st) return;
    await loadSettings(ctx, st, false);
    await refreshIncremental(ctx, st);
  },
};

export const __pure = {
  buildFilterList,
  filterOf,
  visibleOf,
  resolveKeepLines,
};
