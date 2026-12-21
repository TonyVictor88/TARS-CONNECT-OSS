/**
 * tui-log.js · 日志流 TUI 渲染层（S4 · 纯新增，不接数据/接口/后端）
 *
 * 本文件只负责「字符栅格 + 制表符框线 + 跟随 + 命令行过滤 + 状态栏 + 作用域键盘」的
 * 视图层；数据取数、游标、容量窗口等管线仍由各插件 ui.js 自己持有。
 *
 * 装配口径（收口时由 index.html 统一接线，本文件不自行挂载）：
 *   <link rel="stylesheet" href="/tui-log.css">
 *   <script type="module" src="/tui-log.js"></script>
 * 未接线时各插件 ui.js 检测 `globalThis.__TuiLog` 缺失即回退旧渲染，本文件不污染全局。
 *
 * 视觉纪律（对齐 docs/界面-OLED发光屏-设计纲领.md）：
 *   - L0 无光：日志正文 / 普通行一律无 text-shadow、无 box-shadow；
 *   - 禁渐变、禁圆角、禁外投影、禁毛玻璃；线宽只 1px/2px；
 *   - 近黑底、冷骨白灰正文，不用纯黑 / 纯白；
 *   - TUI 区块内零 transition / 零 animation，唯一豁免：提示符光标 1s 方波闪烁；
 *   - 本块本就没有发光层，`data-led="off"` 时无需额外降级动作。
 *
 * 暴露：globalThis.__TuiLog = { buildPanel, mountStream, decideCollapsible, classifyLevel, parseFilter, LEVELS }
 */

'use strict';

/* IIFE 隔离：本文件可能被收口 <script> 与 CDP 注入各加载一次，块级声明不得跨副本冲突。 */
(function () {

/* ---------- 级别判定（颜色 + 文本双重编码：ERR/WARN/OK/INFO 字样本身在） ---------- */

const LEVELS = ['INFO', 'WARN', 'ERR', 'OK'];

const ERR_RE = /\bERR\b|\berror\b|失败|异常|不可用|拒绝|被拦|崩溃|超时|断连|❌/i;
const WARN_RE = /\bWARN\b|\bwarn\b|警告|跳过|入队|降级|离线|队列|回落/i;
const OK_RE = /\bOK\b|成功|放行|完成|已结束|注入|就绪|启动完成/i;

/** 由正文（及可选提示位）判定级别；返回 INFO/WARN/ERR/OK。纯函数。 */
function classifyLevel(body, hint) {
  const text = String(body == null ? '' : body) + ' ' + String(hint == null ? '' : hint);
  if (ERR_RE.test(text)) return 'ERR';
  if (WARN_RE.test(text)) return 'WARN';
  if (OK_RE.test(text)) return 'OK';
  return 'INFO';
}

/* ---------- 过滤语法：空格分词 + level:xxx / src:xxx / 纯文本包含（不做完整 DSL） ---------- */

/**
 * 解析过滤串。返回 { level, src, text: [...], raw }。
 *  - `level:err` 级别精确匹配（大小写不敏感）；
 *  - `src:bridge` 来源包含匹配（大小写不敏感）；
 *  - 其余 token 为纯文本包含，同时匹配消息与来源。
 */
function parseFilter(query) {
  const q = String(query == null ? '' : query).trim();
  const out = { level: null, src: null, text: [], raw: q };
  if (!q) return out;
  q.split(/\s+/).forEach((tok) => {
    const lv = tok.match(/^level:([a-z]+)$/i);
    if (lv) { out.level = lv[1].toUpperCase(); return; }
    const sr = tok.match(/^src:([^\s]+)$/i);
    if (sr) { out.src = sr[1].toLowerCase(); return; }
    out.text.push(tok.toLowerCase());
  });
  return out;
}

function entryMatches(entry, f) {
  if (f.level && entry.level !== f.level) return false;
  if (f.src && !String(entry.src || '').toLowerCase().includes(f.src)) return false;
  const hay = String(entry.msg || '').toLowerCase() + ' ' + String(entry.src || '').toLowerCase();
  return f.text.every((t) => hay.includes(t));
}

/* ---------- 小工具 ---------- */

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/** 字符 advance 计数：CJK / 全角记 2ch，其余记 1ch（本机无 CJK 等宽字体，按回退口径估宽）。 */
function chWidth(ch) {
  const code = ch.codePointAt(0) || 0;
  if (
    code >= 0x1100 && code <= 0x115F || code >= 0x2E80 && code <= 0xA4CF ||
    code >= 0xAC00 && code <= 0xD7A3 || code >= 0xF900 && code <= 0xFAFF ||
    code >= 0xFE30 && code <= 0xFE4F || code >= 0xFF00 && code <= 0xFF60 ||
    code >= 0xFFE0 && code <= 0xFFE6
  ) return 2;
  return 1;
}

/** 按 ch 预算截断来源列；超长尾部补 `~`。 */
function truncateSrc(text, budget) {
  const s = String(text == null ? '' : text);
  let w = 0, out = '';
  for (const ch of s) {
    const cw = chWidth(ch);
    if (w + cw > budget) return out + '~';
    out += ch; w += cw;
  }
  return out;
}

function padCell(text, width) {
  const s = String(text == null ? '' : text);
  if (s.length >= width) return s;
  return s + ' '.repeat(width - s.length);
}

function hms(date) {
  const d = date || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/* ---------- 作用域标记：html[data-tui-scope] 挂载 / 移除 ----------
 * 仅 timeline / console 两页的 TUI 面板使用本标记：面板创建时在 <html> 上设
 * data-tui-scope="tui"；root 脱离文档（MutationObserver 探测 isConnected）或
 * panel.destroy() 时注销；活动面板清空后移除属性。.tui-scope 类名保留兼容，
 * CSS 选择器不依赖本属性；设置页 / 服务控制 / 总览等 M3 页不得被标记。
 * 本属性是页面级 TUI 面板标记，与全局风格 data-style（html[data-style="tui"|"oled"]，
 * 由 style-map.js 的 applyStyle 写入）无关，两者不得互相覆盖：本函数只读/写
 * data-tui-scope，绝不动 data-style。 */
const activePanels = new Set();
let scopeObserver = null;

function applyScopeStyle() {
  const docRoot = document.documentElement;
  if (activePanels.size > 0) {
    docRoot.dataset.tuiScope = 'tui';
  } else {
    docRoot.removeAttribute('data-tui-scope');
  }
}

function disconnectScopeObserver() {
  if (!scopeObserver) return;
  scopeObserver.disconnect();
  scopeObserver = null;
}

function ensureScopeObserver() {
  if (scopeObserver || typeof MutationObserver === 'undefined') return;
  const host = document.getElementById('page-body');
  if (!host) return;
  scopeObserver = new MutationObserver(() => {
    let changed = false;
    activePanels.forEach((panel) => {
      if (panel.root && !panel.root.isConnected) {
        activePanels.delete(panel);
        changed = true;
      }
    });
    if (changed) applyScopeStyle();
    if (activePanels.size === 0) disconnectScopeObserver();
  });
  scopeObserver.observe(host, { childList: true, subtree: false });
}

function registerScope(panel) {
  activePanels.add(panel);
  ensureScopeObserver();
  applyScopeStyle();
}

function unregisterScope(panel) {
  if (activePanels.delete(panel)) applyScopeStyle();
  if (activePanels.size === 0) disconnectScopeObserver();
}

/* ---------- 流原语 mountStream（全站唯一实现：追加不重建 + 常驻光标 + 跟随 + 折叠行） ----------
 * 契约（供 console / timeline / DSH 会话流统一消费，各插件页不得各写一份）：
 *   mountStream(hostEl, { caret, follow, rowClass, renderRow, beginTyping })
 *     → { append(rows), reset(rows), trimStart(count), scrollToBottom(), isAtBottom(), destroy(), follow, setFollow }
 * 行记录：{ text, kind, collapsible?: Collapsible }
 * Collapsible = { label, metrics?: [{k,v}], preview, defaultOpen, bodyText }
 *   - label 类型中文名；metrics 可选体量（字符/行/参数…）；preview 纯文本摘要（原语截前 80 字符 + …）；
 *     bodyText 展开全文；折叠条由原语拼装：`▸ {label} · {metrics} · {preview}… · 点击展开/收起`。
 * - append 只在末尾新增节点；已有记录节点 DOM 引用不变（isSameNode 通过）。
 * - beginTyping(textEl) 可选：开始打字时调用，返回完成或快进到全文后的收尾函数。
 * - 光标块常驻最后一条记录之后；跟随中滚到底可见；用户上翻停跟时光标隐去，回到底部恢复。
 * - 折叠行：点击在同一节点上 toggle aria-expanded 与全文显隐，不重建节点；
 *   既有展开态在后续 append 时保持（节点未动，class/aria 不变）。
 * - 闪烁纯 CSS（.tlx-caret 1s step）；reduced-motion 常亮由 CSS 媒体查询兜底；不为光标起单独定时器。
 */
function mountStream(hostEl, opts) {
  opts = opts || {};
  let destroyed = false;
  let settling = false;
  let follow = opts.follow !== false;
  const records = [];
  const nodeByRecord = [];

  const caret = el('span', 'tlx-caret', '█');
  const TYPE_BASE_MS = 18;
  const TYPE_ROW_CAP_MS = 900;
  const TYPE_STEPS_CAP = 50;
  const TYPE_BURST_MAX = 4;
  let typeTimer = null;
  let typeJob = null;
  const typeQueue = [];
  const liveTimers = new Set();

  function typeEnabled() {
    if (typeof document !== 'undefined') {
      const ds = document.documentElement && document.documentElement.dataset;
      if (ds && (ds.tuiType === 'off' || ds.motion === 'off')) return false;
    }
    if (typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
    return true;
  }

  function laterType(fn, ms) {
    const h = setTimeout(() => { liveTimers.delete(h); fn(); }, ms);
    liveTimers.add(h);
    return h;
  }

  function isAtBottom() {
    return hostEl.scrollTop + hostEl.clientHeight >= hostEl.scrollHeight - BOTTOM_GAP;
  }

  function caretHostOf(row) {
    if (!row) return null;
    const body = row.querySelector(':scope > .tlx-fold-body');
    const bar = row.querySelector(':scope > .tlx-fold-bar');
    if (bar && body) return body.hidden ? bar : body;
    /* 流式叙事行：正文是行内 span，光标必须挂在它同一行的父节点末尾（正文之后），
       不能塞进 .tlx-type-text 内部 —— 打字机每帧重写 textContent 会把光标一起抹掉。 */
    const flowBody = row.querySelector(':scope > .tlx-flow-body');
    if (flowBody && flowBody.parentNode) return flowBody.parentNode;
    const msg = row.querySelector('.tlx-msg');
    if (msg) return msg;
    return row;
  }

  function buildRow(rec) {
    if (rec.collapsible === undefined) rec.collapsible = decideCollapsible(rec);
    const row = el('div', 'tlx-stream-row');
    const cls = typeof opts.rowClass === 'function' ? opts.rowClass(rec) : '';
    if (cls) row.className = (row.className + ' ' + cls).trim();
    if (rec.collapsible && collapsibleAllowed(rec, rec.collapsible)) {
      const col = rec.collapsible;
      const bodyText = col.bodyText != null ? col.bodyText : col.fullText;
      const bar = el('button', 'tlx-fold-bar');
      bar.type = 'button';
      const arrow = el('span', 'tlx-fold-arrow', col.defaultOpen ? '▾' : '▸');
      const label = el('span', 'tlx-fold-label', col.label || '记录');
      const metricNodes = [];
      if (Array.isArray(col.metrics)) {
        for (const m of col.metrics) {
          if (m && m.v != null && m.k) {
            metricNodes.push(el('span', 'tlx-fold-metric', `${Number(m.v).toLocaleString()} ${m.k}`));
          }
        }
      }
      const previewRaw = String(col.preview != null ? col.preview : '');
      const preview = el('span', 'tlx-fold-preview',
        previewRaw.length > FOLD_PREVIEW_LEN ? previewRaw.slice(0, FOLD_PREVIEW_LEN) + '…' : previewRaw);
      const hint = el('span', 'tlx-fold-hint', col.defaultOpen ? '点击收起' : '点击展开');
      bar.appendChild(arrow);
      bar.appendChild(label);
      metricNodes.forEach((n) => { bar.appendChild(el('span', 'tlx-fold-sep', '·')); bar.appendChild(n); });
      bar.appendChild(el('span', 'tlx-fold-sep', '·'));
      bar.appendChild(preview);
      bar.appendChild(el('span', 'tlx-fold-sep', '·'));
      bar.appendChild(hint);
      const body = el('div', 'tlx-fold-body');
      body.textContent = bodyText;
      body.hidden = !col.defaultOpen;
      bar.setAttribute('aria-expanded', String(!!col.defaultOpen));
      const toggle = () => {
        if (destroyed) return;
        const open = bar.getAttribute('aria-expanded') !== 'true';
        bar.setAttribute('aria-expanded', String(open));
        arrow.textContent = open ? '▾' : '▸';
        hint.textContent = open ? '点击收起' : '点击展开';
        body.hidden = !open;
        if (nodeByRecord[nodeByRecord.length - 1] === row) syncCaret();
      };
      bar.addEventListener('click', toggle);
      row.appendChild(bar);
      row.appendChild(body);
    } else if (typeof opts.renderRow === 'function') {
      opts.renderRow(rec, row);
    } else {
      row.appendChild(el('span', 'tlx-type-text', foldPlainText(rec)));
    }
    return row;
  }

  function syncCaret(anchorRow) {
    if (!opts.caret || !follow || !nodeByRecord.length || destroyed) {
      caret.remove();
      return;
    }
    const row = anchorRow || (typeJob && typeJob.node) || nodeByRecord[nodeByRecord.length - 1];
    const target = caretHostOf(row);
    if (!target) {
      caret.remove();
      return;
    }
    if (caret.parentNode !== target || target.lastElementChild !== caret) {
      target.appendChild(caret);
    }
  }

  function cancelType(instant) {
    if (typeTimer != null) { clearTimeout(typeTimer); liveTimers.delete(typeTimer); typeTimer = null; }
    const flush = (job) => {
      if (!job) return;
      if (instant) {
        job.node.hidden = false;
        job.textEl.textContent = job.full;
        if (job.finish) job.finish();
      }
    };
    flush(typeJob);
    typeJob = null;
    while (typeQueue.length) flush(typeQueue.shift());
  }

  function startNextType() {
    if (destroyed || !typeQueue.length) {
      typeJob = null;
      syncCaret();
      return;
    }
    const job = typeQueue.shift();
    job.node.hidden = false;
    if (!typeEnabled()) {
      job.textEl.textContent = job.full;
      while (typeQueue.length) { const q = typeQueue.shift(); q.node.hidden = false; q.textEl.textContent = q.full; }
      typeJob = null;
      syncCaret();
      if (follow) scrollToBottom();
      return;
    }
    if (typeof opts.beginTyping === 'function') job.finish = opts.beginTyping(job.textEl);
    typeJob = job;
    syncCaret(job.node);
    if (follow) scrollToBottom();
    const step = Math.max(1, Math.ceil(job.full.length / TYPE_STEPS_CAP));
    const ticks = Math.max(1, Math.ceil(job.full.length / step));
    const interval = Math.max(8, Math.min(TYPE_BASE_MS, TYPE_ROW_CAP_MS / ticks));
    const tick = () => {
      if (destroyed || typeJob !== job) return;
      if (!typeEnabled()) {
        cancelType(true);
        syncCaret();
        return;
      }
      job.shown = Math.min(job.full.length, job.shown + step);
      job.textEl.textContent = job.full.slice(0, job.shown);
      if (follow) scrollToBottom();
      if (job.shown >= job.full.length) {
        if (job.finish) {
          // 留一帧以上给完整正文，再切回摘要。
          typeTimer = laterType(() => {
            job.finish();
            if (follow) scrollToBottom();
            startNextType();
          }, 120);
        } else {
          startNextType();
        }
        return;
      }
      typeTimer = laterType(tick, interval);
    };
    typeTimer = laterType(tick, interval);
  }

  function enqueueTyping(nodes) {
    if (opts.typewriter === false || !typeEnabled()) return;
    const typable = [];
    for (const node of nodes) {
      const textEl = node.querySelector('.tlx-type-text');
      const full = textEl ? String(textEl.textContent || '') : '';
      if (!textEl || !full) continue;
      typable.push({ node, textEl, full });
    }
    const slots = TYPE_BURST_MAX - typeQueue.length;
    const targets = slots > 0 ? typable.slice(-slots) : [];
    for (const item of targets) {
      item.textEl.textContent = '';
      item.node.hidden = true;
      typeQueue.push({ node: item.node, textEl: item.textEl, full: item.full, shown: 0 });
    }
    if (!typeJob && typeQueue.length) startNextType();
  }

  function setFollow(on) {
    follow = !!on;
    syncCaret();
    if (typeof opts.onFollowChange === 'function') opts.onFollowChange(follow);
  }

  function append(incoming, appendOpts) {
    const arr = Array.isArray(incoming) ? incoming : [];
    if (!arr.length || destroyed) return [];
    if (!opts.beginTyping) cancelType(true);
    settling = true;
    const frag = document.createDocumentFragment();
    const newNodes = [];
    arr.forEach((rec) => {
      records.push(rec);
      const node = buildRow(rec);
      nodeByRecord.push(node);
      newNodes.push(node);
      frag.appendChild(node);
    });
    hostEl.appendChild(frag);
    settling = false;
    if (!(appendOpts && appendOpts.instant)) enqueueTyping(newNodes);
    syncCaret(); // 唯一闪动光标始终落在当前打字或最新消息句尾
    if (follow) scrollToBottom();
    return newNodes;
  }

  function reset(incoming) {
    cancelType(false);
    records.length = 0;
    nodeByRecord.length = 0;
    caret.remove();
    hostEl.querySelectorAll('.tlx-stream-row').forEach((n) => n.remove());
    append(incoming, { instant: true });
  }

  function trimStart(count) {
    if (destroyed || count <= 0) return;
    const removed = nodeByRecord.splice(0, count);
    records.splice(0, removed.length);
    if (removed.some((node) => node === typeJob?.node || typeQueue.some((job) => job.node === node))) {
      cancelType(true);
    }
    for (const node of removed) node.remove();
    syncCaret();
  }

  // 同帧去重：一帧只排一次滚动，避免密集 append 时堆几十个 rAF 回调互相打架
  let scrollRaf = 0;

  function scrollToBottom() {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (!hostEl) return;
      hostEl.scrollTop = hostEl.scrollHeight;
    });
  }

  function onWheel(e) {
    if (destroyed) return;
    if (e.deltaY < 0 && follow) setFollow(false);
  }

  function onScroll() {
    if (destroyed || settling) return;
    if (isAtBottom()) {
      if (!follow) setFollow(true);
    } else if (follow) {
      setFollow(false);
    }
  }

  hostEl.addEventListener('wheel', onWheel, { passive: true });
  hostEl.addEventListener('scroll', onScroll);

  function destroy() {
    destroyed = true;
    cancelType(false);
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
    hostEl.removeEventListener('wheel', onWheel);
    hostEl.removeEventListener('scroll', onScroll);
    caret.remove();
  }

  return {
    append, reset, trimStart, scrollToBottom, destroy, isAtBottom,
    typingState: () => ({ active: typeJob != null || typeQueue.length > 0, timers: liveTimers.size }),
    get follow() { return follow; },
    setFollow(on) { follow = !!on; syncCaret(); },
    host: hostEl,
  };
}

/* ---------- 面板 ---------- */

const BOTTOM_GAP = 8;

/**
 * 构建一个 TUI 日志面板。
 * @param {object} opts
 * @param {string} opts.title   标题条名，如 'TIMELINE' / 'CONSOLE'
 * @param {Array}  opts.entries  初始条目：{ time, level, src, msg, text?, _noiseToggle? }
 * @param {'table'|'stream'} [opts.variant='table'] 渲染变体：table＝原四列栅格；
 *        stream＝DSH 同款自由流式叙事行（无表头，时间/级别/来源/正文串成一句）。
 * @param {function} [opts.onFilterChange] 过滤串变化回调 (filterText)
 * @returns {{ root, setEntries, appendEntries, setFilter, state, destroy, focus }}
 */
function buildPanel(opts) {
  const title = String(opts && opts.title || 'TUI');
  const variant = opts && opts.variant === 'stream' ? 'stream' : 'table';
  const onFilterChange = typeof (opts && opts.onFilterChange) === 'function' ? opts.onFilterChange : null;

  const state = {
    entries: Array.isArray(opts && opts.entries) ? opts.entries.slice() : [],
    filter: '',
    follow: true,
    unread: 0,
  };

  /* ---- 骨架 ---- */
  const root = el('div', 'tui-scope');
  const frame = el('div', 'tlx-frame');

  /* 标题行：单行左对齐等宽，无装饰角；外框由 .tui-scope 的 1px CSS 边框承担，不再叠字符框线。 */
  const titleRow = el('div', 'tlx-title');
  titleRow.appendChild(el('span', 'tlx-title-name', title));

  /* 过滤提示符行：`>` + 输入框；流式模式下用底边线把提示行与叙事流隔开 */
  const prompt = el('div', 'tlx-prompt');
  if (variant === 'stream') prompt.classList.add('is-stream-prompt');
  prompt.appendChild(el('span', 'tlx-prompt-glyph', '>'));
  const input = el('input', 'tlx-filter');
  input.type = 'text';
  input.setAttribute('spellcheck', 'false');
  input.setAttribute('autocomplete', 'off');
  input.placeholder = 'level:err src:bridge 文本';
  prompt.appendChild(input);

  /* 表头（与数据行同列模板，left 一致）；流式模式无列，不渲染表头 */
  let head = null;
  if (variant === 'table') {
    head = el('div', 'tlx-row tlx-head');
    head.appendChild(el('span', 'tlx-c tlx-time', '时间'));
    head.appendChild(el('span', 'tlx-c tlx-level', '级别'));
    head.appendChild(el('span', 'tlx-c tlx-src', '来源'));
    head.appendChild(el('span', 'tlx-c tlx-msg', '消息'));
  }

  const viewport = el('div', 'tlx-viewport');
  const stream = el('div', 'tlx-stream');
  stream.tabIndex = 0;

  /* 流层唯一真源：追加不重建 / 常驻光标 / 跟随停跟 / 折叠行都走 mountStream；
     本面板只提供行内容（renderRow）与跟随态回写：table＝四列栅格，stream＝自由流式行。 */
  const streamBus = mountStream(stream, {
    caret: true,
    follow: true,
    rowClass: variant === 'stream' ? () => 'tlx-flow-row' : () => 'tlx-row',
    renderRow: (entry, rowEl) => {
      if (variant === 'stream') fillStreamRowInto(entry, rowEl);
      else fillRowInto(entry, rowEl);
    },
    onFollowChange: (on) => {
      state.follow = on;
      if (on) { state.unread = 0; unread.hidden = true; }
      syncStatus();
    },
  });

  const unread = el('div', 'tlx-unread');
  unread.hidden = true;
  viewport.appendChild(stream);
  viewport.appendChild(unread);

  const status = el('div', 'tlx-status');
  const statusText = el('span', 'tlx-status-text');
  status.appendChild(statusText);

  frame.appendChild(titleRow);
  frame.appendChild(prompt);
  if (head) frame.appendChild(head);
  frame.appendChild(viewport);
  frame.appendChild(status);
  root.appendChild(frame);

  /* ---- 行渲染（行节点由流原语 mountStream 创建，这里只填内容） ---- */

  function fillRowInto(entry, rowEl) {
    rowEl.dataset.level = entry.level;
    const time = el('span', 'tlx-c tlx-time', padCell(entry.time, 12));
    const lv = el('span', 'tlx-c tlx-level tlx-lv-' + entry.level.toLowerCase(), padCell(entry.level, 4));
    const src = el('span', 'tlx-c tlx-src', truncateSrc(entry.src, 14));
    const msg = el('span', 'tlx-c tlx-msg');
    const text = el('span', 'tlx-type-text', entry.msg);
    msg.appendChild(text);
    rowEl.appendChild(time); rowEl.appendChild(lv); rowEl.appendChild(src); rowEl.appendChild(msg);
    return { msg, text };
  }

  /* 流式语义前缀：级别 → 字标 + 颜色类（颜色与文字双重编码，不靠颜色单通道）。 */
  const STREAM_MARKS = {
    OK: { glyph: '✓ ', cls: 'tlx-lv-ok' },
    WARN: { glyph: '~ ', cls: 'tlx-lv-warn' },
    ERR: { glyph: '! ', cls: 'tlx-lv-err' },
    INFO: { glyph: '· ', cls: 'tlx-src' },
  };

  /* 流式叙事行：`[time] ✓ [src] 正文` 串成一句自由排版，来源完整不截断。
     正文是唯一 .tlx-type-text，打字机与句尾光标由 mountStream 统一驱动。 */
  function fillStreamRowInto(entry, rowEl) {
    const level = String(entry.level || 'INFO').toUpperCase();
    rowEl.dataset.level = level;
    if (entry._noiseToggle === true) {
      rowEl.classList.add('is-noise-toggle');
      rowEl.appendChild(el('span', 'tlx-flow-noise tlx-type-text', entry.msg));
      return;
    }
    if (entry.time != null && entry.time !== '') {
      rowEl.appendChild(el('span', 'tlx-time', '[' + entry.time + '] '));
    }
    const mark = STREAM_MARKS[level] || STREAM_MARKS.INFO;
    rowEl.appendChild(el('span', mark.cls, mark.glyph));
    if (entry.src != null && entry.src !== '') {
      rowEl.appendChild(el('span', 'tlx-src', '[' + entry.src + '] '));
    }
    rowEl.appendChild(el('span', 'tlx-type-text tlx-flow-body', entry.msg));
  }

  /* 统一视图字段：折叠判定只认 text/blockType，原始条目只有 msg。
     噪音占位（_noiseToggle）标 noise ⇒ decideCollapsible 恒不折；其余标 log ⇒
     只有超阈值（>600 字符或 >8 行）才落进 mountStream 的「长文本」折叠条。 */
  function toStreamRecord(entry) {
    if (variant !== 'stream' || !entry) return entry;
    const text = String(entry.text != null ? entry.text : entry.msg == null ? '' : entry.msg);
    const kind = entry._noiseToggle ? 'noise' : 'log';
    return Object.assign({}, entry, { text: text, blockType: kind, kind: kind });
  }

  /* ---- 打字机动效由 mountStream 统一承担（reset/历史直出，append 新消息逐字打字 + 光标跟随句尾） ---- */

  function visibleEntries() {
    const f = parseFilter(state.filter);
    return state.entries.filter((e) => entryMatches(e, f));
  }

  function renderRows() {
    streamBus.reset(visibleEntries().map(toStreamRecord));
    syncStatus();
    if (state.follow) scrollToBottom();
  }

  function syncStatus() {
    const f = parseFilter(state.filter);
    const shown = state.entries.filter((e) => entryMatches(e, f)).length;
    const parts = [
      state.entries.length + ' 条 / 显示 ' + shown + ' 条',
      state.follow ? '跟随中' : '已暂停',
    ];
    const seg = [];
    if (f.level) seg.push('level=' + f.level.toLowerCase());
    if (f.src) seg.push('src=' + f.src);
    if (f.text.length) seg.push('text=' + f.text.join(','));
    if (seg.length) parts.push('filter: ' + seg.join(' '));
    parts.push(hms());
    statusText.textContent = parts.join(' · ');
    if (!unread.hidden) {
      unread.textContent = '底部 · ' + state.unread + ' 条未读';
    }
  }

  function isAtBottom() { return streamBus.isAtBottom(); }

  function scrollToBottom() {
    /* 等一帧布局后再落底：构造期样式/尺寸可能尚未生效，直接赋值会被后续布局重置 */
    streamBus.scrollToBottom();
  }

  function markFollow(on) { streamBus.setFollow(on); }

  function showUnread() {
    if (state.unread <= 0) { unread.hidden = true; return; }
    unread.hidden = false;
    unread.textContent = '底部 · ' + state.unread + ' 条未读';
  }

  /* ---- 对外 API ---- */

  function setEntries(entries) {
    state.entries = Array.isArray(entries) ? entries.slice() : [];
    markFollow(true);
    renderRows();
    scrollToBottom();
  }

  function appendEntries(list) {
    const arr = Array.isArray(list) ? list : [];
    if (!arr.length) return;
    const f = parseFilter(state.filter);
    arr.forEach((e) => state.entries.push(e));
    const matched = arr.filter((e) => entryMatches(e, f));
    streamBus.append(matched.map(toStreamRecord));
    if (state.follow) {
      scrollToBottom();
    } else {
      state.unread += arr.length;
      showUnread();
    }
    syncStatus();
  }

  function setFilter(text) {
    state.filter = String(text == null ? '' : text);
    renderRows();
    if (onFilterChange) onFilterChange(state.filter);
  }

  function stateSnapshot() {
    return {
      follow: state.follow,
      unread: state.unread,
      total: state.entries.length,
      shown: visibleEntries().length,
      filter: state.filter,
      atBottom: isAtBottom(),
      typing: streamBus.typingState(),
    };
  }

  /* ---- 事件（作用域内绑定，不挂 window，不全站劫持） ----
     跟随 / 停跟 / 光标显隐由 mountStream 流原语统一判定；这里只留键盘与未读跳转。 */

  function jumpBottom() {
    markFollow(true);
    scrollToBottom();
  }

  stream.addEventListener('keydown', (e) => {
    if (e.key === 'Home') {
      e.preventDefault();
      stream.scrollTop = 0;
      markFollow(false);
    } else if (e.key === 'End') {
      e.preventDefault();
      jumpBottom();
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      stream.scrollTop -= stream.clientHeight;
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      stream.scrollTop += stream.clientHeight;
    } else if (e.key === 'g' && e.altKey) {
      e.preventDefault();
      jumpBottom();
    } else if (e.key === '/') {
      e.preventDefault();
      input.focus();
    }
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { input.blur(); return; }
    e.stopPropagation();
  });

  input.addEventListener('input', () => setFilter(input.value));

  unread.addEventListener('click', () => jumpBottom());
  unread.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jumpBottom(); }
  });

  /* 状态栏时钟 1s 刷新（只改文本，无动效） */
  const clock = setInterval(() => syncStatus(), 1000);

  function destroy() {
    streamBus.destroy();
    clearInterval(clock);
    unregisterScope(api);
    root.remove();
  }

  function focus() { stream.focus(); }

  renderRows();
  scrollToBottom();

  const api = { root, variant, setEntries, appendEntries, setFilter, state: stateSnapshot, destroy, focus, goBottom: jumpBottom, input, stream, typeTimers: () => streamBus.typingState().timers, typeActive: () => streamBus.typingState().active };
  root._panel = api; // 自测/驱动回指；不影响渲染
  registerScope(api);
  return api;
}

/* 折叠阈值（唯一真源：各插件页只调 decideCollapsible，不另写一套长度/类型判定）。
 * 下限闸：短内容一律直显，不出现折叠壳/箭头/提示/字符计数；只有达阈值的才折。
 *  - 全局下限：<300 字符 且 <3 行 ⇒ 不折（元数据类型除外）
 *  - tool/call 参数 <200 字符：单行 `→ name(完整参数)`；≥200 才折
 *  - tool/result（含错误）<300 字符：全文直显；≥300 才折
 *  - user/message <600 直显；≥600 才折；assistant 回复正文一律不折；reasoning <300 不折
 *  - request/header、request/context、system/message 为元数据，不论长短一律折
 *  - 摘要行若比正文还长 ⇒ 不折（实现上直接比长度） */
const FOLD_GLOBAL_CHAR = 300;
const FOLD_GLOBAL_LINES = 3;
const FOLD_TOOL_CALL_CHAR = 200;
const FOLD_TOOL_RESULT_CHAR = 300;
const FOLD_USER_MSG_CHAR = 600;
const FOLD_REASONING_CHAR = 300;
const FOLD_CHAR_LIMIT = 600;
const FOLD_LINE_LIMIT = 8;
const FOLD_TOOL_ARG_HEAD = 40;
const FOLD_PREVIEW_LEN = 80;
const FOLD_FORCED_KINDS = ['request/header', 'request/context', 'system/message'];
const FOLD_LABELS = {
  'request/header': '请求头',
  'request/context': '请求上下文',
  'system/message': '系统消息',
  'tool-call': '工具调用',
  'tool-result': '工具结果',
  'message': '用户消息',
  'reasoning': '思考',
};

function foldMetrics(text, lines) {
  const m = [{ k: '字符', v: text.length }];
  if (lines > 1) m.push({ k: '行', v: lines });
  return m;
}

/* 摘要行是否长于正文：label + metrics + preview 可见长度 ≥ 正文长度 ⇒ 折叠壳不划算，不折。 */
function foldSummaryTooLong(col, bodyText) {
  const summaryLen = String(col.label || '').length
    + (Array.isArray(col.metrics) ? col.metrics.reduce((s, m) => s + String(m.v).length + String(m.k).length, 0) : 0)
    + String(col.preview || '').length;
  return summaryLen >= String(bodyText || '').length;
}

/* 渲染层兜底：即便消费端传了 collapsible，正文命中下限/类型低阈值 ⇒ 忽略折叠、按普通行渲染。 */
function collapsibleAllowed(rec, col) {
  if (!col) return false;
  const bodyText = String(col.bodyText != null ? col.bodyText : col.fullText || '');
  const kind = rec.blockType || rec.kind || '';
  const lines = bodyText.split(/\r?\n/).length;
  if (FOLD_FORCED_KINDS.includes(kind)) return true;
  if (kind === 'tool-call') return bodyText.length >= FOLD_TOOL_CALL_CHAR;
  if (kind === 'tool-result') return bodyText.length >= FOLD_TOOL_RESULT_CHAR;
  if (kind === 'message') return bodyText.length >= FOLD_USER_MSG_CHAR;
  if (kind === 'reasoning') return bodyText.length >= FOLD_REASONING_CHAR;
  if (bodyText.length < FOLD_GLOBAL_CHAR && lines < FOLD_GLOBAL_LINES) return false;
  if (foldSummaryTooLong(col, bodyText)) return false;
  return true;
}

/* 不折叠时的普通行文本：tool/call 补 `→ name(参数)` 前缀，其余取正文。 */
function foldPlainText(rec) {
  const kind = rec.blockType || rec.kind || '';
  if (kind === 'tool-call') {
    const name = rec.name || 'tool';
    const args = String(rec.arguments != null ? rec.arguments : rec.text || '');
    return `→ ${name}(${args})`;
  }
  return String(rec.text || '');
}

function decideCollapsible(rec) {
  const kind = rec.blockType || rec.kind || '';
  const text = String(rec.text || '');
  const lines = text.split(/\r?\n/).length;

  // 噪音占位行（DEBUG 组开关）：点击是「展开噪音」语义，永不折叠，否则点击语义冲突。
  if (kind === 'noise') return null;

  // assistant 回复正文：一律不折。
  if (kind === 'assistant' || kind === 'assistant-text') return null;

  // 用户消息：<600 直显，≥600 才折。
  if (kind === 'message') {
    if (text.length < FOLD_USER_MSG_CHAR) return null;
    return { label: FOLD_LABELS[kind] || '用户消息', metrics: foldMetrics(text, lines), preview: text, bodyText: text, defaultOpen: false };
  }

  // 推理过程：<300 不折，≥300 才折。
  if (kind === 'reasoning') {
    if (text.length < FOLD_REASONING_CHAR) return null;
    return { label: FOLD_LABELS[kind] || '思考', metrics: foldMetrics(text, lines), preview: text, bodyText: text, defaultOpen: false };
  }

  if (kind === 'tool-call') {
    const name = rec.name || 'tool';
    const args = String(rec.arguments != null ? rec.arguments : rec.text || '');
    if (args.length < FOLD_TOOL_CALL_CHAR) return null; // 直显前缀由渲染层 foldPlainText 补
    return {
      label: FOLD_LABELS[kind] || kind,
      metrics: [{ k: '参数', v: args.length }],
      preview: `→ ${name}(${args.slice(0, FOLD_TOOL_ARG_HEAD)}…)`,
      bodyText: args,
      defaultOpen: false,
    };
  }

  if (kind === 'tool-result') {
    if (text.length < FOLD_TOOL_RESULT_CHAR) return null;
    return {
      label: FOLD_LABELS[kind] + (rec.isError ? '（错误）' : ''),
      metrics: foldMetrics(text, lines),
      preview: text,
      bodyText: text,
      defaultOpen: !!rec.isError,
    };
  }

  if (FOLD_FORCED_KINDS.includes(kind)) {
    return {
      label: FOLD_LABELS[kind] || kind,
      metrics: foldMetrics(text, lines),
      preview: text,
      bodyText: text,
      defaultOpen: false,
    };
  }

  // 长文本兜底：>600 字符或 >8 行，且仍过全局下限。
  const overLimit = text.length > FOLD_CHAR_LIMIT || lines > FOLD_LINE_LIMIT;
  const underFloor = text.length < FOLD_GLOBAL_CHAR && lines < FOLD_GLOBAL_LINES;
  if (overLimit && !underFloor) {
    return {
      label: '长文本',
      metrics: foldMetrics(text, lines),
      /* 摘要必须短于正文：preview 若直接给全文，foldSummaryTooLong 判定「摘要比正文还长」
         ⇒ 永不折叠。这里先截到 80 字符，展开后仍给完整 bodyText。 */
      preview: text.slice(0, FOLD_PREVIEW_LEN),
      bodyText: text,
      defaultOpen: false,
    };
  }
  return null;
}

/* ---------- W182-C：三档视图 + 令牌二次脱敏 ---------- */

/** 三档视图 id（顺序即 UI 顺序）。 */
var TUI_VIEW_MODES = ['compact', 'full', 'raw'];

/** 三档展示选项（label 用于 tab 文案）。 */
var TUI_MODE_OPTIONS = [
  { id: 'compact', label: '精简扫读' },
  { id: 'full', label: '完整过程' },
  { id: 'raw', label: '原始 Raw' },
];

/** 令牌二次脱敏：任何档位（含 raw）都强制生效。 */
function redactTuiTokens(input) {
  if (input == null) return '';
  let text = String(input);
  if (!text) return '';

  // 【会话令牌】xxx → 【会话令牌】***
  text = text.replace(/【会话令牌】[^\s】]*/g, '【会话令牌】***');

  // Authorization: Bearer <token>
  text = text.replace(/(Authorization\s*:\s*Bearer\s+)[^\s]+/gi, '$1***');

  // JWT：eyJ 开头三段点分
  text = text.replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '***');

  // 前缀串：sk- / tok- / xhh- / bili_
  text = text.replace(/\b(?:sk|tok|xhh)-[A-Za-z0-9_-]+|bili_[A-Za-z0-9_-]+/g, '***');

  // 键值形式：agent_token / console_token / x-console-token / x-tars-token / token（_ 与 - 两种写法）
  text = text.replace(
    /((?:agent[_-]token|console[_-]token|x[_-]console[_-]token|x[_-]tars[_-]token|token)\s*[:=]\s*)([^\s;&]+)/gi,
    '$1***'
  );

  return text;
}

/** 单条记录分档：返回 'T0' | 'T1' | 'T2' | 'T3'。 */
function tierOfRecord(rec) {
  if (rec == null) return 'T1';
  const text = String(rec.text ?? rec.body ?? '');
  const blockType = rec.blockType ?? rec.kind;

  if (/ERR|ERROR|FATAL|熔断|鉴权失败/.test(text)) return 'T0';
  if (text.includes('> Time sampled') || text.includes('►') || /heartbeat/i.test(text) || text.includes('心跳')) return 'T3';
  if (blockType === 'tool-call' || blockType === 'tool-result' ||
      /^\s*(thinking|Thinking|THINKING)\b/.test(text) || text.includes('[orchestr]')) return 'T2';
  return 'T1';
}

/** 原始记录 → 归一化块（含 tier，text 已过 redactTuiTokens）。 */
function classifyTuiBlocks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((rec, seq) => {
    const r = rec == null ? {} : rec;
    const rawText = String(r.text ?? r.body ?? '');
    const tier = tierOfRecord(r);
    return {
      text: redactTuiTokens(rawText),
      tier: tier,
      blockType: r.blockType ?? r.kind ?? '',
      isError: !!r.isError || tier === 'T0',
      source: r.source ?? r.src ?? r.role ?? '',
      seq: seq,
    };
  });
}

/** 按档位过滤：返回 { blocks, hiddenCounts, compactedCounts }。 */
function filterBlocksForMode(blocks, mode) {
  const list = Array.isArray(blocks) ? blocks : [];
  const safeMode = TUI_VIEW_MODES.indexOf(mode) >= 0 ? mode : 'compact';
  const hiddenCounts = { T0: 0, T1: 0, T2: 0, T3: 0 };
  const compactedCounts = { T0: 0, T1: 0, T2: 0, T3: 0 };

  if (safeMode === 'raw') {
    return {
      blocks: list.map((b) => ({ ...b, text: redactTuiTokens(b.text) })),
      hiddenCounts: hiddenCounts,
      compactedCounts: compactedCounts,
    };
  }

  const out = [];
  list.forEach((b) => {
    if (b.tier === 'T3') { hiddenCounts.T3 += 1; return; }
    if (safeMode === 'full') { out.push(b); return; }
    // compact：T2 压成单行摘要；T0 / T1 原样（T0 任何档位都不得折叠、不得丢弃）
    if (b.tier === 'T2') {
      const summary = b.text.length > 120 ? b.text.slice(0, 120) + '…' : b.text;
      out.push({ ...b, text: summary, compacted: true });
      compactedCounts.T2 += 1;
      return;
    }
    out.push(b);
  });
  return { blocks: out, hiddenCounts: hiddenCounts, compactedCounts: compactedCounts };
}

/** 渲染到容器：createElement + textContent + replaceChildren，禁 HTML 字符串注入。 */
function renderTuiLog(container, raw, options) {
  const opts = options == null ? {} : options;
  const mode = TUI_VIEW_MODES.indexOf(opts.mode) >= 0 ? opts.mode : 'compact';
  const classified = classifyTuiBlocks(raw);
  const result = filterBlocksForMode(classified, mode);

  if (typeof container.replaceChildren === 'function') container.replaceChildren();

  const doc = (typeof document !== 'undefined' && document) || null;
  const makeNode = () => (doc ? doc.createElement('div') : { className: '', textContent: '' });

  result.blocks.forEach((block) => {
    const node = makeNode();
    let cls = 'tui-block tui-block--' + block.tier.toLowerCase();
    if (block.tier === 'T0') cls += ' tui-block--err';
    if (block.tier === 'T2' && block.compacted) cls += ' tui-block--t2';
    node.className = cls;
    node.textContent = block.text;
    if (typeof container.appendChild === 'function') container.appendChild(node);
  });

  if (result.hiddenCounts.T3 > 0) {
    const note = makeNode();
    note.className = 'tui-log-filter-note';
    note.textContent = '已隐藏 ' + result.hiddenCounts.T3 + ' 条噪音';
    if (typeof container.appendChild === 'function') container.appendChild(note);
  }
}

globalThis.__TuiLog = {
  buildPanel, mountStream, decideCollapsible, classifyLevel, parseFilter, LEVELS,
  TUI_VIEW_MODES, TUI_MODE_OPTIONS, redactTuiTokens, classifyTuiBlocks, filterBlocksForMode, renderTuiLog, tierOfRecord,
};
})();
