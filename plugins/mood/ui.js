'use strict';

import { createActionsApi } from '../_shared/actions.js';
import { attachVu } from '../_shared/micro-motion.js';

/**
 * mood · 情绪（P4）
 * 七维情绪横向 10 格刻度 + 数值；下方为影子样本事件流（时间 / 我·对方 / 强度 / 摘要）。
 * 范围（今日 / 近 7 天）与方向（全部 / 我 / 对方）为前端只读过滤；点行展开原文。
 * 写动作（判定三档 off / shadow / live）已声明化：执行承载由共享动作内核渲染
 * （宿主 ctx.actions.render 优先，缺失时本地 createActionsApi 兜底）；可见 chip 以 ARIA
 * 角色写法转发内核承载，本文件不自签 token、不直接发写请求。
 *
 * R-F6：DOM 引用按页实例隔离——state 挂在 render 返回的 root 上，update 从 host 取回；
 * 不用模块级变量长期持有节点，切页后旧节点随 #page-body 脱离文档并被回收。
 */

const EMOTIONS = ['开心', '踏实', '甜蜜', '心疼', '担心', '难过', '吃醋'];

/* 动作内核不可用时只提示一次，不回落自造按钮（契约 v1.3 §2.1 硬约束 2）。 */
let actionsWarned = false;

/* ---------- 判定三档（off / shadow / live）纯判定 ---------- */

const MODE_LABEL = { off: '关闭', shadow: '影子', live: '实况' };
/* 括号内描述只写语义，不复述档位名，避免「实况 · 实况」式重复。 */
const MODE_DESC = {
  off: '判定空操作，不产生新样本',
  shadow: '判定照跑，只写影子样本，不改心情、不进 prompt',
  live: '判定写回心情并入 prompt',
};

/* 档位整行文案：档位名（描述）；未知档位只给「未返回」。 */
function modeLineText(mode) {
  if (mode === 'unknown' || !MODE_LABEL[mode]) return '当前档位：未返回';
  return `当前档位：${MODE_LABEL[mode]}（${MODE_DESC[mode]}）`;
}

/* 判定关闭提示文案；开启时返回 null（节点不进 DOM）。 */
function judgeHintText(judge) {
  const j = judge || {};
  return j.enabled !== true ? '情绪判定已关闭，不会产生新样本' : null;
}

/* judge.enabled / judge.shadow → 三档；字段缺失或类型不符 → unknown（页面显示未返回）。 */
function resolveMode(judge) {
  const j = judge || {};
  if (typeof j.enabled !== 'boolean') return 'unknown';
  if (j.enabled === false) return 'off';
  if (j.shadow === true) return 'shadow';
  if (j.shadow === false) return 'live';
  return 'unknown';
}

function modeLabel(mode) { return MODE_LABEL[mode] || '未返回'; }
function modeDesc(mode) { return MODE_DESC[mode] || '未返回'; }

/* 从动作声明反推模式：只认 body.mode 字面量；旧声明（无 body）返回 null。 */
function modeOfDecl(decl) {
  if (decl && decl.body && typeof decl.body === 'object' && MODE_LABEL[decl.body.mode]) {
    return decl.body.mode;
  }
  return null;
}

/* 读本插件在 /api/plugins 注册到的动作声明（宿主注册表）；读不到返回空数组。 */
function readOwnDecls(ctx) {
  const items = ctx && ctx.data && ctx.data.plugins && Array.isArray(ctx.data.plugins.items)
    ? ctx.data.plugins.items : [];
  const mine = items.find((p) => p && p.id === 'mood');
  return mine && Array.isArray(mine.actions) ? mine.actions : [];
}

/* 错误码说人话（与共享内核 humanizeError 同口径复刻；该内部函数未导出）。 */
function humanizeMoodError(res) {
  const raw = res && typeof res.error === 'string' ? res.error : null;
  if (!raw) return '失败（后端未返回错误码）';
  const field = res && res.field ? ' · ' + String(res.field) : '';
  switch (raw) {
    case 'request_timeout': return '请求超时（后端未返回）';
    case 'token_failed': return '鉴权失败（未取到令牌）';
    case 'token_invalid': return '令牌失效（需重启对齐）';
    case 'invalid_field': return '字段不合法' + field;
    case 'invalid_value': return '该档位不被后端接受' + field;
    case 'config_corrupt': return '配置损坏，已拒绝写入';
    case 'backup_failed': return '备份失败，已中止';
    case 'persist_failed': return '写盘失败';
    case 'readback_mismatch': return '回读校验失败，已回滚';
    case 'config_changed_outside_target': return '检测到目标之外的字段差异，已拒绝';
    case 'inflight': return '上一次操作尚未结束，稍后重试';
    default: return '操作失败 · ' + raw;
  }
}

/* 成功回执：档位 + 备份名 + 桥热同步备注；缺段如实留空，不编文案。 */
function composeModeResult(res) {
  if (!res || res.ok !== true) return humanizeMoodError(res);
  const label = MODE_LABEL[res.mode] || null;
  const parts = [label ? '已切到 ' + label : '操作完成'];
  if (res.backup != null && res.backup !== '') parts.push('备份 ' + String(res.backup));
  const bridge = res.bridge && typeof res.bridge === 'object' ? res.bridge : null;
  const applied = bridge && bridge.applied && typeof bridge.applied === 'object' ? bridge.applied : null;
  const note = (bridge && typeof bridge.note === 'string' && bridge.note)
    || (applied && typeof applied.note === 'string' ? applied.note : '') || '';
  if (note) parts.push(note);
  return parts.join(' · ');
}

/* 动作区：声明交给共享动作内核渲染。三档新声明（body.mode）包成 radiogroup 并标当前档；
 * 旧单条无 body 声明保持一颗按钮，不画组、不报错。 */
function mountActions(ui, ctx, state, mood) {
  const host = state.actHost;
  const decls = readOwnDecls(ctx);
  const modeItems = decls.map((decl) => ({ decl, mode: modeOfDecl(decl) })).filter((x) => x.mode);
  const isModeGroup = decls.length > 0 && modeItems.length === decls.length;

  let api;
  if (ctx && ctx.actions && typeof ctx.actions.render === 'function') {
    api = ctx.actions;
  } else {
    api = createActionsApi(
      { ui, api: ctx.api, tokenPlugin: 'mood', tokenFamily: 'mood', defaultTimeoutMs: 30000 },
      { decls },
    );
  }

  let handle = null;
  try {
    handle = api.render(host, { selection: [] });
  } catch (err) {
    if (!actionsWarned) {
      actionsWarned = true;
      console.warn('[mood] 动作内核渲染失败：' + (err && err.message ? err.message : String(err)));
    }
    return;
  }
  state.actionHandle = handle;

  if (!isModeGroup) {
    /* 旧声明（如单条 judge-toggle，无 body）：不画 radiogroup，沿用工具条「判定开启/关闭」文案。 */
    return;
  }

  const group = ui.el('div', 'chip-group');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', '判定模式');
  state.actionGroup = group;
  state.chipByMode = {};
  (handle.buttons || []).forEach((btn, i) => {
    const item = modeItems[i];
    if (!item) return;
    /* 可见 chip 走 ARIA 角色写法（span[role=radio] + tabindex）；内核按钮 detach 为执行承载，
       点击 / 键盘激活转发给它，鉴权、防重、回执仍归共享内核。 */
    const chip = ui.el('span', 'filter-chip mode-chip');
    chip.setAttribute('role', 'radio');
    chip.tabIndex = 0;
    chip.dataset.mode = item.mode;
    chip.appendChild(ui.el('span', 'chip-label', MODE_LABEL[item.mode]));
    const activate = () => {
      if (chip.getAttribute('aria-disabled') === 'true') return;
      btn.click();
    };
    chip.addEventListener('click', activate);
    chip.addEventListener('keydown', (e) => {
      if (e && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); activate(); }
    });
    state.chipByMode[item.mode] = { chip, btn };
    btn.remove();
    group.appendChild(chip);
  });
  host.appendChild(group);

  const modeLine = ui.el('div', 'ro-meta');
  host.appendChild(modeLine);
  state.modeLineNode = modeLine;
  /* 回执行按需挂载：无回执文本时不进 DOM，避免留下空 meta 行。 */
  state.receiptNode = null;

  syncModeButtons(ui, state, mood);

  if (handle && typeof handle.onAction === 'function') {
    handle.onAction((evt) => {
      const res = evt && evt.res;
      const receipt = composeModeResult(res);
      if (receipt) {
        if (!state.receiptNode) {
          state.receiptNode = ui.el('div', 'ro-meta');
          host.appendChild(state.receiptNode);
        }
        state.receiptNode.textContent = receipt;
      } else if (state.receiptNode && state.receiptNode.parentElement === host) {
        state.receiptNode.remove();
      }
      if (res && res.ok === true && res.mode && MODE_LABEL[res.mode]) state.pendingMode = res.mode;
      syncModeButtons(ui, state, state.mood || mood);
    });
  }
}

/* 按当前档标亮对应按钮（aria-checked + is-active），刷新档位文案；只改属性，不重建节点。 */
function syncModeButtons(ui, state, mood) {
  if (!state.actionGroup) return;
  const judge = (mood && mood.judge) || {};
  const fresh = resolveMode(judge);
  const current = fresh !== 'unknown' ? fresh : (state.pendingMode || 'unknown');
  state.actionGroup.querySelectorAll('[role="radio"]').forEach((node) => {
    const on = node.dataset.mode === current;
    node.setAttribute('aria-checked', on ? 'true' : 'false');
    node.classList.toggle('is-active', on);
    const carrier = state.chipByMode ? state.chipByMode[node.dataset.mode] : null;
    const disabled = carrier ? carrier.btn.disabled : false;
    node.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  });
  if (state.modeLineNode) {
    state.modeLineNode.textContent = modeLineText(current);
  }
}

/* ---------- 格式化 / 纯判定 ---------- */

function fmtNum(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '0';
  return v >= 0.01 ? v.toFixed(2) : v.toFixed(4);
}

/* 情绪权重跨 1e-3 ~ 1e-105：普通小数会塌成 0.0000，小值走指数一位（7.7e-13 / 2.3e-14 / 1.1e-105）。 */
function fmtWeight(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '0';
  if (v === 0) return '0';
  if (v >= 0.001) return v.toFixed(4);
  return v.toExponential(1).replace('+', '');
}

function timeOf(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '未返回';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function sameDay(ts, now) {
  return new Date(ts).toDateString() === new Date(now).toDateString();
}

function inRange(ev, now, range) {
  if (range === '7d') return now - ev.at <= 7 * 86400e3;
  return sameDay(ev.at, now);
}

function dirMatch(ev, dir) {
  if (dir === 'me') return ev.isOwner === true;
  if (dir === 'other') return ev.isOwner === false;
  return true;
}

/* 范围 + 方向过滤。「今日」过滤后为空且历史有样本时，渲染层降级到近 7 天：
 * 只改本次显示口径，不动 state.range（chip 高亮仍是「今日」）。 */
function resolveVisible(recent, now, range, dir) {
  const byDir = recent.filter((ev) => dirMatch(ev, dir));
  const todayRows = byDir.filter((ev) => inRange(ev, now, 'today'));
  if (range === 'today' && todayRows.length === 0 && recent.length > 0) {
    return { rows: byDir.filter((ev) => inRange(ev, now, '7d')), degraded: true };
  }
  return { rows: byDir.filter((ev) => inRange(ev, now, range)), degraded: false };
}

function fmtWindowLabel(w) {
  if (w == null || w === '') return '—';
  if (w === 'all') return '全部';
  return String(w);
}

/* 事件流 meta 口径：窗口 / 样本 / 本次实际显示条数，全部来自接口与本次计算，缺失显示 —。 */
function moodMetaLine(shadow, shown) {
  const s = shadow || {};
  const win = fmtWindowLabel(s.window);
  const count = s.count != null ? String(s.count) : '—';
  const shownText = typeof shown === 'number' && Number.isFinite(shown) ? String(shown) : '—';
  return `窗口 ${win} · 样本 ${count} · 显示 ${shownText} 条`;
}

function latestAt(recent) {
  return recent.reduce((acc, ev) => (typeof ev.at === 'number' && ev.at > acc ? ev.at : acc), null);
}

function fmtStamp(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/* ---------- 次维度注脚 / 负面总述（emotionStats 口径，字段缺失体面降级） ---------- */

/* 七维全部挂注脚：emotionStats 七维都有 count24h/countAll/lastAt/lastValue，
   开心、踏实虽是正向主维度，但 24h 最活跃，同样出注脚；文案三档兜底见 dimNoteText。 */
const SUB_DIMS = EMOTIONS;

/* 本地 HH:MM / MM-DD HH:MM；时间戳非法返回 null。 */
function fmtHM(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

function fmtMDHM(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/* 维度值：负数原样带 -，正数带 +；非法值显示 —。 */
function fmtDimValue(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  const r = parseFloat(v.toFixed(4));
  return (r > 0 ? '+' : '') + String(r);
}

/* 顶层 emotionStats 整体缺失或结构不对 → null（五注脚 + 总述统一走降级文案）。 */
function extractStats(mood) {
  const s = mood && mood.emotionStats;
  if (!s || typeof s !== 'object') return null;
  const neg = s.negatives;
  if (!neg || typeof neg !== 'object') return null;
  return s;
}

/* 单维注脚：24h 内有记录 → 最近；24h 无但历史有 → 上次；从无记录 → 24h 无记录。 */
function dimNoteText(entry) {
  const missing = '24h 记录：待后端重启后可见';
  if (!entry || typeof entry !== 'object') return missing;
  const c24 = entry.count24h;
  const cAll = entry.countAll;
  if (typeof c24 !== 'number' || !Number.isFinite(c24) || typeof cAll !== 'number' || !Number.isFinite(cAll)) return missing;
  if (c24 > 0) {
    return `24h ${c24} 次 · 最近 ${fmtHM(entry.lastAt) || '—'} ${fmtDimValue(entry.lastValue)}`;
  }
  if (cAll > 0) {
    return `24h 无记录 · 上次 ${fmtMDHM(entry.lastAt) || '—'} ${fmtDimValue(entry.lastValue)}`;
  }
  return '24h 无记录';
}

/* 负面维度总述：回答「负面情绪现在还生效吗」。 */
function negSummaryText(neg) {
  const missing = '负面维度：待后端重启后可见';
  if (!neg || typeof neg !== 'object') return missing;
  const c24 = neg.count24h;
  const cAll = neg.countAll;
  if (typeof c24 !== 'number' || !Number.isFinite(c24) || typeof cAll !== 'number' || !Number.isFinite(cAll)) return missing;
  const dim = typeof neg.lastDim === 'string' && neg.lastDim ? neg.lastDim : '—';
  const val = fmtDimValue(neg.lastValue);
  if (c24 > 0) {
    return `负面维度：24h 内 ${c24} 次 · 最近一次 ${fmtHM(neg.lastAt) || '—'}（${dim} ${val}）`;
  }
  if (cAll > 0) {
    return `负面维度：24h 内 0 次 · 最近一次 ${fmtMDHM(neg.lastAt) || '—'}（${dim} ${val}）`;
  }
  return '负面维度：24h 内 0 次 · 无历史记录';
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

function moodSignature(mood) {
  if (!(mood && mood.ok)) return 'off';
  const mb = mood.mood || {};
  const emotions = mb.emotions || {};
  const tier = mood.tier || {};
  const ft = mood.friendTier || {};
  const shadow = mood.shadow || {};
  const judge = mood.judge || {};
  return [
    'on',
    EMOTIONS.map((n) => fmtNum(emotions[n])).join(','),
    mb.total, tier.name, tier.hint, tier.max,
    ft.usedToday, ft.maxTotalPerDay,
    shadow.total, shadow.window, shadow.count, shadow.significant,
    shadow.positive, shadow.negative, shadow.zero, shadow.avgLatencyMs, shadow.p95LatencyMs,
    judge.enabled === true ? 'on' : 'off',
    judge.shadow === true ? 'sh' : 'no',
    JSON.stringify(shadow.recent),
    JSON.stringify(mood.emotionStats || null),
    /* W182-B2：心智真源也要进签名，否则 innerState 变了页面不刷新。 */
    JSON.stringify(mood.innerState || null),
  ].join('|');
}

/* ---------- readout 读数板（事件流） ---------- */

/* 长列表不画引导线：摘要列吃满剩余宽度。 */
const COLS = [
  { cls: 'led', label: '' },
  { cls: 'name', label: '摘要' },
  { cls: 'addr', label: '方向' },
  { cls: 'lat', label: '强度' },
  { cls: 'http', label: '置信' },
  { cls: 'time', label: '时间' },
];

/* 事件行单行：会话 / 显著 / 延迟等附加信息收进展开详情，不另起第二行。 */

function readoutBoard(ui, rows, head) {
  const wrap = ui.el('div', 'readout-wrap');
  const board = ui.el('div', 'readout');
  if (head) {
    const h = ui.el('div', 'readout-head');
    COLS.forEach((c) => h.appendChild(ui.el('span', c.cls === 'leader' ? 'leader' : 'ro-' + c.cls, c.label || '')));
    board.appendChild(h);
  }
  rows.forEach((r) => {
    const row = ui.el('div', 'readout-row');
    COLS.forEach((c, i) => {
      const cell = ui.el('span', c.cls === 'leader' ? 'leader' : 'ro-' + c.cls);
      const v = r == null ? null : r[i];
      if (v instanceof Node) cell.appendChild(v);
      else { cell.textContent = v == null ? '' : String(v); if (cell.textContent) cell.title = cell.textContent; }
      row.appendChild(cell);
    });
    board.appendChild(row);
  });
  wrap.appendChild(board);
  return wrap;
}

/* ---------- 七维刻度（对数刻度：权重跨 1e-3 ~ 1e-46，线性会全部压成 0 格） ---------- */

/* 对数窗口：比最强维度弱 METER_SPAN_EXPS 个数量级及以下记 0 格。
   窗口固定、不随样本跨度封顶——否则跨几十个数量级时残渣权重会被抬成多格，
   与线性占比两套刻度对读不上。 */
const METER_SPAN_EXPS = 3;

function weightSpan(emotions) {
  const exps = EMOTIONS.map((n) => Number(emotions[n]) || 0)
    .filter((v) => v > 0)
    .map((v) => Math.log10(v));
  if (!exps.length) return { maxExp: 0, span: METER_SPAN_EXPS };
  const maxExp = Math.max(...exps);
  return { maxExp, span: METER_SPAN_EXPS };
}

const METER_SEGMENTS = 20;

function buildMeterHead(ui) {
  const head = ui.el('div', 'mood-meter-head');
  head.style.minWidth = '0';
  head.appendChild(ui.el('span', 'h-name', '情绪'));
  const hs = ui.el('span', 'h-scale', '强度 · 20 段（相对最强，3 个数量级以下归零）');
  hs.title = '20 段按对数窗口相对最强维度取刻度；比最强弱 3 个数量级及以下记 0 格；不代表概率百分比。';
  hs.style.minWidth = '0';
  hs.style.whiteSpace = 'normal';
  hs.style.overflowWrap = 'anywhere';
  head.appendChild(hs);
  const hw = ui.el('span', 'h-weight', '占比');
  hw.title = '占七维权重合计的比例；原始权重随对话衰减，不直接展示。';
  head.appendChild(hw);
  return head;
}

/* 占比：该维权重 ÷ 七维合计（不是 ÷ 情绪总量累计分）。三档：≥1% 整数、0.1%~1% 一位小数、<0.1% 占位。 */
function fmtShare(share) {
  if (!share || share <= 0) return '—';
  if (share >= 0.01) return Math.round(share * 100) + '%';
  if (share >= 0.001) return (share * 100).toFixed(1) + '%';
  return '<0.1%';
}

/** 对数窗口下的点亮格数（0 ~ METER_SEGMENTS）；build 与增量 update 共用同一口径。 */
function emotionLit(value, maxExp, span) {
  if (!(value > 0)) return 0;
  const lx = Math.log10(value);
  return Math.max(0, Math.min(METER_SEGMENTS, Math.round(((lx - (maxExp - span)) / span) * METER_SEGMENTS)));
}

function buildEmotionMeter(ui, name, value, share, maxExp, span, noteText) {
  /* 几何由 styles.css §17 .mood-meter 网格承担（96 / 弹性条 / 78，行高 26），这里不写内联样式。
     外层 .mood-meter-row 给注脚留固定槽位：有无副行都占同一高，不让某行变矮。 */
  const wrap = ui.el('div', 'mood-meter-row');
  const row = ui.el('div', 'meter-row mood-meter');
  const label = ui.el('span', 'meter-label', name);
  row.appendChild(label);

  const track = ui.el('div', 'meter track');
  const cells = [];
  for (let i = 0; i < METER_SEGMENTS; i++) {
    const c = ui.el('div', 'cell');
    track.appendChild(c);
    cells.push(c);
  }
  const lit = emotionLit(value, maxExp, span);
  /* 刻度格交给 VU 弹簧：首屏直落，后续数值变化走 VU_ATTACK/RELEASE 快起慢落。 */
  const vu = attachVu(cells);
  vu.setLevel((lit / METER_SEGMENTS) * 100, true);
  row.appendChild(track);

  const val = ui.el('span', 'meter-val', fmtShare(share));
  row.appendChild(val);
  wrap.appendChild(row);

  const note = ui.el('div', 'mood-meter-note ro-meta');
  note.textContent = noteText || '';
  wrap.appendChild(note);

  row.title = `原始权重 ${fmtWeight(value)} · ${lit}/${METER_SEGMENTS} 段（相对最强 ${METER_SPAN_EXPS} 个数量级窗口，锚在最大值）· 占比 ${fmtShare(share)}`;
  return { wrap, row, note, val, vu, lit };
}

/* 七维刻度区块：头部 + 七根条；五根次维度条后各挂一行注脚，末尾挂负面总述。
 * 注脚是 .mood-meter 的兄弟节点（挂在 .mood-meter-col 里紧跟行后），不塞进三列 grid。 */
function buildMeterSection(ui, box, state, mood) {
  const stats = extractStats(mood);
  const emotions = ((mood && mood.mood) || {}).emotions || {};
  const { maxExp, span } = weightSpan(emotions);
  const sum = EMOTIONS.reduce((s, n) => s + (Number(emotions[n]) || 0), 0);
  const notes = {};

  /* 增量路径：缓存的七根条仍在文档里 → 只改 VU 目标 / 占比文本 / 注脚，不重建整块，
     这样 VU 弹簧才有「从旧值过渡到新值」的机会（整块 replaceChildren 会变成瞬间直落）。 */
  if (state.meterRefs && state.meterRefs.size === EMOTIONS.length) {
    EMOTIONS.forEach((name) => {
      const ref = state.meterRefs.get(name);
      if (!ref || !ref.wrap || !ref.wrap.isConnected) return;
      const v = Number(emotions[name]) || 0;
      const share = sum > 0 ? v / sum : 0;
      const lit = emotionLit(v, maxExp, span);
      ref.vu.setLevel((lit / METER_SEGMENTS) * 100);
      ref.val.textContent = fmtShare(share);
      ref.lit = lit;
      ref.row.title = `原始权重 ${fmtWeight(v)} · ${lit}/${METER_SEGMENTS} 段（相对最强 ${METER_SPAN_EXPS} 个数量级窗口，锚在最大值）· 占比 ${fmtShare(share)}`;
      if (SUB_DIMS.includes(name)) {
        const entry = stats ? stats[name] : null;
        ref.note.textContent = dimNoteText(entry);
        notes[name] = ref.note;
      }
    });
    if (state.negSummary) state.negSummary.textContent = negSummaryText(stats ? stats.negatives : null);
    state.dimNotes = notes;
    return;
  }

  box.appendChild(buildMeterHead(ui));
  const refs = new Map();
  EMOTIONS.forEach((name) => {
    const v = Number(emotions[name]) || 0;
    const share = sum > 0 ? v / sum : 0;
    const entry = stats ? stats[name] : null;
    const noteText = SUB_DIMS.includes(name) ? dimNoteText(entry) : '';
    const meter = buildEmotionMeter(ui, name, v, share, maxExp, span, noteText);
    box.appendChild(meter.wrap);
    refs.set(name, meter);
    if (SUB_DIMS.includes(name)) notes[name] = meter.note;
  });
  const summary = ui.el('div', 'ro-meta');
  summary.textContent = negSummaryText(stats ? stats.negatives : null);
  summary.style.color = 'var(--led)';
  summary.style.textShadow = '0 0 5px rgba(var(--led-rgb), .32), 0 0 14px rgba(var(--led-rgb), .10)';
  box.appendChild(summary);
  state.meterRefs = refs;
  state.dimNotes = notes;
  state.negSummary = summary;
}

/* ---------- 事件行 + 展开 ---------- */

function eventState(ev) {
  if (ev.moodDelta > 0) return 'state-ok';
  if (ev.moodDelta < 0) return 'state-down';
  return 'state-unknown';
}

function buildEventRow(ui, ev, expanded, showHead) {
  const led = ui.el('span', 'led');
  led.classList.add(eventState(ev));
  const reason = ev.reason || '无摘要';
  const rows = [[
    led, reason,
    ev.isOwner === true ? '我' : '对方',
    ev.moodDelta != null ? String(ev.moodDelta) : '未返回',
    ev.confidence != null ? ev.confidence + '%' : '未返回',
    timeOf(ev.at),
  ]];
  const board = readoutBoard(ui, rows, !!showHead);
  const row = board.querySelector('.readout-row');
  row.style.cursor = 'pointer';
  row.title = '点击展开原文';

  let detail = null;
  if (expanded) {
    detail = ui.el('div', 'ro-detail');
    detail.appendChild(ui.el('div', 'section-title', '判定原文'));
    const lines = [
      ['原文', ev.reason || '—'],
      ['会话', ev.key || '—'],
      ['显著', ev.significant ? '是' : '否'],
      ['强度', ev.moodDelta != null ? String(ev.moodDelta) : '未返回'],
      ['置信', ev.confidence != null ? ev.confidence + '%' : '未返回'],
      ['延迟', ev.latencyMs != null ? ev.latencyMs + ' ms' : '未返回'],
    ];
    lines.forEach(([k, v]) => {
      const line = ui.el('div', 'info-row');
      line.appendChild(ui.el('span', 'info-label', k));
      line.appendChild(ui.el('span', 'info-value', v));
      detail.appendChild(line);
    });
  }
  row.addEventListener('click', () => row.dispatchEvent(new CustomEvent('ro-toggle', { detail: ev.at + '|' + ev.key, bubbles: true })));

  const holder = ui.el('div', 'ro-item');
  holder.appendChild(board);
  if (detail) holder.appendChild(detail);
  return holder;
}

/* ---------- 过滤 chip：只读控件，用 span 承载（不是写动作，不进 actions[]） ---------- */

function chip(ui, group, id, label, active) {
  const node = ui.el('span', 'filter-chip');
  node.dataset.v = id;
  node.setAttribute('role', 'radio');
  node.setAttribute('aria-checked', active ? 'true' : 'false');
  node.tabIndex = 0;
  if (active) node.classList.add('is-active');
  node.appendChild(ui.el('span', 'chip-label', label));
  const pick = () => group.onPick(id);
  node.addEventListener('click', pick);
  node.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
  });
  return node;
}

/* 同组 chip 只切换高亮与 aria-checked，不重建头部。 */
function syncChips(row, activeId) {
  row.querySelectorAll('.filter-chip').forEach((c) => {
    const on = c.dataset.v === activeId;
    c.classList.toggle('is-active', on);
    c.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}

/* ---------- W182-B2 · 三层视图（作用域样式 + 纯展示工具） ---------- */

/* 样式只活在本插件里：幂等注入一份 <style>，不碰 ui/styles.css，也不用裸色值。 */
const MOOD_LAYER_CSS = [
  '.mood-hero{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px;padding:16px 18px;border:1px solid var(--line);background:linear-gradient(120deg,rgba(var(--led-rgb),.07),transparent 62%);}',
  '.mood-hero-main{flex:1 1 220px;min-width:0;}',
  '.mood-hero-tone{font-size:30px;line-height:1.25;font-weight:600;color:var(--text);text-shadow:0 0 18px rgba(var(--led-rgb),.30);overflow-wrap:anywhere;}',
  '.mood-hero-sub{margin-top:6px;font-size:12px;color:var(--text-dim);font-family:var(--font-mono);overflow-wrap:anywhere;}',
  '.mood-hero-side{display:flex;flex-direction:column;gap:8px;align-items:flex-end;min-width:0;}',
  '.mood-tier-pill{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:6px 12px;border:1px solid rgba(var(--led-rgb),.35);background:rgba(var(--led-rgb),.07);}',
  '.mood-tier-score{font-family:var(--font-mono);font-size:18px;color:var(--led);}',
  '.mood-tier-name{font-weight:600;color:var(--text);}',
  '.mood-tier-hint{font-size:12px;color:var(--text-dim);max-width:38ch;}',
  '.mood-health{display:flex;gap:14px;flex-wrap:wrap;justify-content:flex-end;font-size:12px;color:var(--text-dim);}',
  '.mood-health-item{display:flex;align-items:center;gap:6px;}',
  '.mood-health-dot{width:7px;height:7px;border-radius:50%;background:var(--led);box-shadow:0 0 8px rgba(var(--led-rgb),.55);}',
  '.mood-health-item.warn .mood-health-dot{background:var(--warn);box-shadow:0 0 8px rgba(var(--warn-rgb),.55);}',
  '.mood-health-item.down .mood-health-dot{background:var(--bad);box-shadow:0 0 8px rgba(var(--bad-rgb),.55);}',
  '.mood-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;margin-top:12px;}',
  '.mood-card{border:1px solid var(--line);padding:12px 14px;min-width:0;}',
  '.mood-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px;}',
  '.mood-card-title{font-weight:600;color:var(--text);}',
  '.mood-card-note{font-size:11px;color:var(--text-faint);}',
  '.mood-focus{display:flex;flex-direction:column;gap:6px;margin-bottom:10px;}',
  '.mood-focus-row{display:flex;gap:10px;align-items:baseline;font-size:13px;min-width:0;}',
  '.mood-focus-k{flex:0 0 88px;font-size:12px;color:var(--text-dim);}',
  '.mood-focus-v{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;color:var(--text);}',
  '.mood-focus-t{flex:0 0 auto;font-size:11px;color:var(--text-faint);font-family:var(--font-mono);}',
  '.mood-thought{display:flex;flex-direction:column;gap:5px;padding:8px 10px;border:1px solid var(--line);margin-top:8px;}',
  '.mood-thought-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;}',
  '.mood-tag{padding:1px 7px;border:1px solid var(--line);font-size:11px;}',
  '.mood-tag.p3{color:var(--bad);border-color:rgba(var(--bad-rgb),.45);}',
  '.mood-tag.p2{color:var(--warn);border-color:rgba(var(--warn-rgb),.45);}',
  '.mood-tag.p1{color:var(--text-dim);}',
  '.mood-thought-kind{color:var(--text-dim);}',
  '.mood-ttl{margin-left:auto;color:var(--text-dim);font-family:var(--font-mono);}',
  '.mood-thought-text{font-size:13px;color:var(--text);overflow-wrap:anywhere;}',
  '.mood-ttl-bar{height:3px;background:rgba(var(--led-rgb),.14);overflow:hidden;}',
  '.mood-ttl-fill{height:100%;background:var(--led);box-shadow:0 0 6px rgba(var(--led-rgb),.5);}',
  '.mood-thought-empty{font-size:13px;color:var(--text-dim);padding:10px 0;}',
  '.mood-guard{display:flex;flex-direction:column;gap:6px;font-size:13px;}',
  '.mood-guard-row{display:flex;gap:10px;align-items:baseline;}',
  '.mood-guard-k{flex:0 0 96px;font-size:12px;color:var(--text-dim);}',
  '.mood-guard-v{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;}',
  '.mood-guard-row.warn .mood-guard-v{color:var(--warn);}',
  '.mood-guard-row.down .mood-guard-v{color:var(--bad);}',
  '.mood-guard-row.ok .mood-guard-v{color:var(--text);}',
  '.mood-quota-row{display:flex;gap:10px;flex-wrap:wrap;font-size:12px;font-family:var(--font-mono);color:var(--text);}',
  '.mood-verdict{margin-top:10px;padding:6px 10px;font-size:12px;border:1px solid var(--line);}',
  '.mood-verdict.ready{color:var(--led);border-color:rgba(var(--led-rgb),.4);}',
  '.mood-verdict.blocked{color:var(--warn);border-color:rgba(var(--warn-rgb),.4);}',
  '.mood-layer3{margin-top:12px;}',
  '.mood-diag{margin-top:10px;border:1px solid var(--line);padding:8px 12px;}',
  '.mood-diag-summary{cursor:pointer;font-size:12px;color:var(--text-dim);}',
  '.mood-diag-body{padding-top:10px;}',
].join('\n');

function injectMoodLayerCss() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('mood-layer-css')) return;
  const style = document.createElement('style');
  style.id = 'mood-layer-css';
  style.textContent = MOOD_LAYER_CSS;
  document.head.appendChild(style);
}

/* 念头 TTL 分母只用于倒计时条宽度（真源 TTL 在 :3220 inner-state.ts）。 */
const INNER_THOUGHT_TTL_MS = 12_600_000;
const PRIORITY_LABEL = { 3: 'P3 强挂念', 2: 'P2 想分享', 1: 'P1 随手记' };
const PRIORITY_CLASS = { 3: 'p3', 2: 'p2', 1: 'p1' };
const KIND_LABEL = { chat: '闲聊', patrol: '巡逻', unfinished: '没说完' };
const GEAR_LABEL = {
  active: '活跃档 · 安静 ≥8 分钟即可开口',
  ambient: '安静档 · 安静 ≥15 分钟即可开口',
  sleep: '睡眠档 · 暂停冒泡',
  unknown: '挡位未返回',
};
const MOOD_SOURCE_LABEL = {
  memory: '自持记忆在线',
  bridge_fallback: '桥 3100 兜底',
  local_file_stale: '本地落盘（非实时）',
  none: '离线',
};
const INNER_SOURCE_LABEL = { 'dsh-http': ':3220 在线', 'dsh-file': '本地文件回落', none: '不可用' };

function fmtAgo(ms, now) {
  if (!ms) return '未返回';
  const diff = Math.max(0, (Number(now) || Date.now()) - Number(ms));
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前';
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + ' 小时前';
  return Math.floor(diff / 86_400_000) + ' 天前';
}

/* mm:ss（超 1h 走 h:mm:ss）：冷却 / TTL 倒计时统一口径。 */
function fmtCountdown(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? h + ':' + p(m) + ':' + p(s) : p(m) + ':' + p(s);
}

/* 1 秒级本地倒计时：只改文本，不发请求（不增加后端轮询）。 */
function trackCountdown(state, node, remainingMs) {
  const entry = { node, baseMs: Math.max(0, Number(remainingMs) || 0), at: Date.now() };
  node.textContent = fmtCountdown(entry.baseMs);
  state.countdowns.push(entry);
  return node;
}

function startMoodTicker(state, root) {
  if (typeof setInterval !== 'function') return;
  if (state.tickId) return;
  /* 每秒只改倒计时文本（不发请求）；W188-A：后台标签页跳过 tick，省电也不做无用 DOM 写。 */
  const tick = () => {
    if (!root || !root.isConnected) {
      clearInterval(state.tickId);
      state.tickId = 0;
      return;
    }
    if (typeof document !== 'undefined' && document.hidden === true) return;
    const now = Date.now();
    state.countdowns.forEach((c) => {
      if (!c.node || !c.node.isConnected) return;
      c.node.textContent = fmtCountdown(Math.max(0, c.baseMs - (now - c.at)));
    });
  };
  state.tick = tick;
  state.tickId = setInterval(() => {
    tick();
  }, 1000);
  /* 切回前台立刻按真实时钟校准一次（隐藏期间没 tick，文本会停在旧值）。 */
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !state.tickVisBound) {
    state.tickVisBound = true;
    state.tickVisHandler = () => {
      if (typeof document.hidden === 'boolean' && document.hidden === true) return;
      tick();
    };
    document.addEventListener('visibilitychange', state.tickVisHandler);
  }
}

function healthItem(ui, label, value, cls) {
  const item = ui.el('div', 'mood-health-item ' + (cls || 'ok'));
  item.appendChild(ui.el('span', 'mood-health-dot'));
  item.appendChild(ui.el('span', '', label + ' · ' + value));
  return item;
}

function focusRow(ui, key, value, at) {
  const row = ui.el('div', 'mood-focus-row');
  row.appendChild(ui.el('span', 'mood-focus-k', key));
  row.appendChild(ui.el('span', 'mood-focus-v', value));
  row.appendChild(ui.el('span', 'mood-focus-t', at));
  return row;
}

function guardRow(ui, label, value, cls, valueNode) {
  const row = ui.el('div', 'mood-guard-row ' + (cls || 'ok'));
  row.appendChild(ui.el('span', 'mood-guard-k', label));
  const v = ui.el('span', 'mood-guard-v');
  if (valueNode) v.appendChild(valueNode);
  else v.textContent = value == null ? '' : String(value);
  row.appendChild(v);
  return row;
}

function thoughtRow(ui, state, t) {
  const row = ui.el('div', 'mood-thought');
  const head = ui.el('div', 'mood-thought-head');
  head.appendChild(ui.el('span', 'mood-tag ' + (PRIORITY_CLASS[t.priority] || 'p1'), PRIORITY_LABEL[t.priority] || 'P1 随手记'));
  head.appendChild(ui.el('span', 'mood-thought-kind', KIND_LABEL[t.sourceKind] || '闲聊'));
  if (t.domain === 'master') head.appendChild(ui.el('span', 'mood-thought-kind', '私聊域 · 已折叠'));
  if (t.consumed === true) head.appendChild(ui.el('span', 'mood-thought-kind', '已消费'));
  const ttl = ui.el('span', 'mood-ttl');
  head.appendChild(ttl);
  row.appendChild(head);
  row.appendChild(ui.el('div', 'mood-thought-text', t.content || '（无正文）'));
  const bar = ui.el('div', 'mood-ttl-bar');
  const fill = ui.el('div', 'mood-ttl-fill');
  const pct = Math.max(0, Math.min(100, ((Number(t.remainingMs) || 0) / INNER_THOUGHT_TTL_MS) * 100));
  fill.style.width = pct.toFixed(1) + '%';
  bar.appendChild(fill);
  row.appendChild(bar);
  trackCountdown(state, ttl, t.remainingMs);
  return row;
}

async function fetchMood(ctx) {
  try {
    const r = await ctx.api.get('/api/mood');
    return r && typeof r === 'object' ? r : {};
  } catch (err) {
    return {
      ok: false,
      degraded: 'GET /api/mood 失败：' + (err && err.message ? err.message : String(err)),
      warnings: [],
    };
  }
}

function paintHero(ui, state, mood, now) {
  const box = state.heroBox;
  if (!box) return;
  box.replaceChildren();
  const inner = (mood && mood.innerState) || {};

  const main = ui.el('div', 'mood-hero-main');
  main.appendChild(ui.el('div', 'mood-hero-tone', inner.moodTone || '平稳'));
  main.appendChild(ui.el('div', 'mood-hero-sub', inner.available
    ? '心智真源 ' + (INNER_SOURCE_LABEL[inner.source] || '未返回') + ' · 心跳 ' + fmtAgo(inner.updatedAt, now)
    : '心智真源未接入（:3220 inner-state 未落地，本地回落文件也不存在）'));
  box.appendChild(main);

  const side = ui.el('div', 'mood-hero-side');
  const tier = (mood && mood.tier) || {};
  const total = mood && mood.mood && mood.mood.total != null ? fmtNum(mood.mood.total) : null;
  const pill = ui.el('div', 'mood-tier-pill');
  pill.appendChild(ui.el('span', 'mood-tier-score', total == null ? '—' : total));
  pill.appendChild(ui.el('span', 'mood-tier-name', tier.name || '未返回'));
  if (tier.hint) pill.appendChild(ui.el('span', 'mood-tier-hint', tier.hint));
  side.appendChild(pill);

  const health = ui.el('div', 'mood-health');
  health.appendChild(healthItem(ui, '心智真源 :3220', INNER_SOURCE_LABEL[inner.source] || '未返回', inner.available ? 'ok' : 'down'));
  const ms = (mood && mood.moodSource) || 'none';
  const moodCls = ms === 'none' ? 'down' : (ms === 'local_file_stale' ? 'warn' : 'ok');
  health.appendChild(healthItem(ui, '量化情绪', MOOD_SOURCE_LABEL[ms] || '未返回', moodCls));
  side.appendChild(health);
  box.appendChild(side);
}

function paintMind(ui, state, mood, now) {
  const box = state.mindBox;
  if (!box) return;
  box.replaceChildren();
  const inner = (mood && mood.innerState) || {};
  const focus = inner.focus || {};
  const pub = focus.public || {};
  const master = focus.master || {};
  const rooms = Array.isArray(focus.rooms) ? focus.rooms : [];

  const focusBox = ui.el('div', 'mood-focus');
  focusBox.appendChild(focusRow(ui, '公开见闻', pub.text || '暂无公开见闻', pub.updatedAt ? fmtAgo(pub.updatedAt, now) : '未更新'));
  if (rooms.length) {
    rooms.forEach((r) => focusBox.appendChild(focusRow(
      ui, r.roomLabel || '房间', r.text || '—', r.updatedAt ? fmtAgo(r.updatedAt, now) : '未更新',
    )));
  } else {
    focusBox.appendChild(focusRow(ui, '各群挂念', '各群暂无挂念', '—'));
  }
  /* 主人私域：原文永不出栈，只给「有没有 / 几个字 / 多久前」。 */
  focusBox.appendChild(focusRow(
    ui,
    '主人私域',
    master.present ? '已隐私折叠 · ' + (master.charCount || 0) + ' 字' : '暂无挂念',
    master.present && master.updatedAt ? fmtAgo(master.updatedAt, now) + '更新' : '未更新',
  ));
  box.appendChild(focusBox);

  const thoughts = Array.isArray(inner.pendingThoughts) ? inner.pendingThoughts : [];
  if (!thoughts.length) {
    box.appendChild(ui.el('div', 'mood-thought-empty', '脑子里暂时清净，没有挂着的事'));
    return;
  }
  const list = ui.el('div', '');
  thoughts.slice(0, 5).forEach((t) => list.appendChild(thoughtRow(ui, state, t)));
  box.appendChild(list);
}

function paintBubble(ui, state, mood) {
  const box = state.bubbleBox;
  if (!box) return;
  box.replaceChildren();
  const inner = (mood && mood.innerState) || {};
  const sp = inner.spontaneous || {};
  const policy = inner.policyConstants || {};
  const gear = inner.gear || 'unknown';
  const guard = ui.el('div', 'mood-guard');

  guard.appendChild(guardRow(
    ui,
    '挡位准入',
    inner.available
      ? (GEAR_LABEL[gear] || '挡位未返回') + (sp.gearAllowsBubble === true ? ' · 已满足' : ' · 未满足')
      : '心智真源不可用，挡位未返回',
    inner.available && sp.gearAllowsBubble === true ? 'ok' : 'down',
  ));

  const win = policy.nightWindow || '01:30-07:30';
  guard.appendChild(guardRow(
    ui,
    '深夜静默',
    sp.inNightWindow === true ? '处于 ' + win + ' 深夜窗 · 暂停冒泡' : '不在深夜窗（' + win + '）',
    sp.inNightWindow === true ? 'warn' : 'ok',
  ));

  const cd = Math.max(0, Number(sp.globalCooldownRemainingMs) || 0);
  if (cd > 0) {
    const wrap = document.createDocumentFragment();
    wrap.appendChild(document.createTextNode('距解锁剩 '));
    const span = ui.el('span', 'mood-ttl');
    trackCountdown(state, span, cd);
    wrap.appendChild(span);
    guard.appendChild(guardRow(ui, '全局冷却', '', 'warn', wrap));
  } else {
    guard.appendChild(guardRow(ui, '全局冷却', '已解锁', 'ok'));
  }

  const md = sp.masterDaily || {};
  const masterUsed = Math.max(0, Number(md.used) || 0);
  const masterCap = Math.max(0, Number(md.cap) || 0);
  const quota = ui.el('div', 'mood-quota-row');
  quota.appendChild(ui.el('span', '', '主人 ' + masterUsed + '/' + masterCap));
  guard.appendChild(guardRow(ui, '今日配额', '', masterCap > 0 && masterUsed >= masterCap ? 'warn' : 'ok', quota));

  const rooms = Array.isArray(sp.rooms) ? sp.rooms : [];
  if (!rooms.length) {
    guard.appendChild(guardRow(ui, '各群配额', '无活跃房间记录', 'ok'));
  } else {
    rooms.forEach((r) => {
      const used = Math.max(0, Number(r.dailyUsed) || 0);
      const cap = Math.max(0, Number(r.dailyCap) || 0);
      const locked = r.unansweredLocked === true;
      const cdr = Math.max(0, Number(r.cooldownRemainingMs) || 0);
      const parts = [used + '/' + cap, locked ? '不理就不追发 · 等回应' : '可触发'];
      if (cdr > 0) parts.push('冷却 ' + fmtCountdown(cdr));
      guard.appendChild(guardRow(ui, r.roomLabel || '房间', parts.join(' · '), locked || (cap > 0 && used >= cap) ? 'warn' : 'ok'));
    });
  }

  const blockers = [];
  if (!inner.available) {
    blockers.push('心智真源不可用');
  } else {
    if (sp.gearAllowsBubble !== true) blockers.push('挡位未满足安静时长');
    if (sp.inNightWindow === true) blockers.push('深夜静默窗');
    if (cd > 0) blockers.push('全局冷却中');
    if (masterCap > 0 && masterUsed >= masterCap) blockers.push('主人配额已满');
    if (rooms.length && rooms.every((r) => r && r.unansweredLocked === true)) blockers.push('各房等回应锁定');
  }
  guard.appendChild(ui.el(
    'div',
    'mood-verdict ' + (blockers.length ? 'blocked' : 'ready'),
    blockers.length ? '当前暂停冒泡 · ' + blockers.join(' · ') : '当前可冒泡',
  ));
  box.appendChild(guard);
}

function paintWarnings(ui, state, mood) {
  const box = state.warnBox;
  if (!box) return;
  box.replaceChildren();
  if (mood && mood.ok === false) {
    box.appendChild(ui.el('div', 'ro-meta', mood.degraded || '本地源不可用（/api/mood 返回 ok:false）'));
  }
  const list = mood && Array.isArray(mood.warnings) ? mood.warnings : [];
  list.slice(0, 6).forEach((w) => box.appendChild(ui.el('div', 'ro-meta', String(w))));
}

/* 判定档位 / 实况 / 配置文件：旧版可观测能力，全部收进折叠抽屉。 */
function paintJudge(ui, state, mood) {
  const box = state.judgeBox;
  if (!box) return;
  box.replaceChildren();
  const judge = (mood && mood.judge) || {};
  const live = judge.live && typeof judge.live === 'object' ? judge.live : null;
  const rows = [
    ['判定开关', judge.enabled === true ? '开启' : (judge.enabled === false ? '关闭' : '未返回')],
    ['影子模式', judge.shadow === true ? '是' : (judge.shadow === false ? '否' : '未返回')],
    ['判定超时', judge.timeoutMs != null ? judge.timeoutMs + ' ms' : '未返回'],
    ['显著阈值', judge.significantAbs != null ? String(judge.significantAbs) : '未返回'],
    ['在线实况', live ? (live.enabled === true ? '在线 · ' + (live.shadow === true ? '影子' : '实况') : '在线 · 关闭') : '未取到'],
    ['配置文件', judge.file || '未返回'],
  ];
  if (judge.error) rows.push(['配置读取', '失败 · ' + judge.error]);
  rows.forEach(([k, v]) => {
    const line = ui.el('div', 'info-row');
    line.appendChild(ui.el('span', 'info-label', k));
    line.appendChild(ui.el('span', 'info-value', v));
    box.appendChild(line);
  });
}

/* 一次刷新三层：Hero / 双卡 / 七维 + 折叠诊断。 */
function paintMood(ui, state, mood) {
  const now = Date.now();
  state.countdowns = [];
  paintHero(ui, state, mood, now);
  paintMind(ui, state, mood, now);
  paintBubble(ui, state, mood);
  paintWarnings(ui, state, mood);
  paintJudge(ui, state, mood);

  /* 七维条：仍在文档里就走增量（保住 VU 弹簧），否则清块重建，避免重复追加。 */
  const cached = state.meterRefs && state.meterRefs.size === EMOTIONS.length
    && [...state.meterRefs.values()].every((m) => m && m.wrap && m.wrap.isConnected);
  if (!cached) {
    state.meterBox.replaceChildren();
    state.meterRefs = null;
  }
  buildMeterSection(ui, state.meterBox, state, mood);
  renderMood(ui, state, mood);
}

/* ---------- 主入口 ---------- */

export default {
  stage: 'P4',

  /* 仅供纯逻辑单测取用的内部钩子；生产路径不依赖。 */
  __pure: {
    resolveVisible, moodMetaLine, fmtWindowLabel, fmtStamp, latestAt,
    resolveMode, modeLabel, modeDesc, modeOfDecl, humanizeMoodError, composeModeResult,
    modeLineText, judgeHintText,
    dimNoteText, negSummaryText, fmtHM, fmtMDHM, fmtDimValue, extractStats,
    fmtAgo, fmtCountdown, PRIORITY_LABEL, KIND_LABEL, GEAR_LABEL,
  },

  async render(ctx) {
    const ui = ctx.ui;
    injectMoodLayerCss();
    const root = ui.el('div', 'blocks');
    const state = {
      kpiBox: null, meterBox: null, eventBox: null, toolbar: null, actHost: null, lastSig: '',
      range: 'today', dir: 'all', expanded: new Set(), mood: null,
      rowCache: new Map(), listEl: null, toggleBound: false, metaNode: null, noticeNode: null,
      actionHandle: null, actionGroup: null, modeLineNode: null, receiptNode: null, pendingMode: null,
      chipByMode: null, judgeHintNode: null, dimNotes: null, negSummary: null, meterRefs: null,
      /* W182-B2 三层视图节点 + 本地倒计时账本（每秒只改文本，不发请求）。 */
      heroBox: null, mindBox: null, bubbleBox: null, warnBox: null, judgeBox: null,
      countdowns: [], tickId: 0,
    };
    root.__moodState = state;
    const mood = await fetchMood(ctx);
    state.mood = mood;

    state.heroBox = ui.el('div', 'mood-hero');
    state.mindBox = ui.el('div', '');
    state.bubbleBox = ui.el('div', '');
    state.meterBox = ui.el('div', 'mood-meter-col');
    state.eventBox = ui.el('div', 'mood-events');
    state.toolbar = ui.el('div', 'mood-toolbar');
    state.actHost = ui.el('div', 'head-actions');
    state.warnBox = ui.el('div', 'mood-warn');
    state.judgeBox = ui.el('div', 'mood-judge');

    /* 三层：① 心境总览 Hero ② 心智 + 冒泡双卡 ③ 七维量表 + 折叠诊断。 */
    root.appendChild(state.heroBox);

    const grid = ui.el('div', 'mood-grid');
    const mindCard = ui.el('div', 'mood-card');
    const mindHead = ui.el('div', 'mood-card-head');
    mindHead.appendChild(ui.el('div', 'mood-card-title', '连续心智与念头队列'));
    mindHead.appendChild(ui.el('div', 'mood-card-note', '公开见闻 / 各群挂念 / 主人私域（已折叠）'));
    mindCard.appendChild(mindHead);
    mindCard.appendChild(state.mindBox);
    grid.appendChild(mindCard);

    const bubbleCard = ui.el('div', 'mood-card');
    const bubbleHead = ui.el('div', 'mood-card-head');
    bubbleHead.appendChild(ui.el('div', 'mood-card-title', '主动冒泡与防刷屏护栏'));
    bubbleHead.appendChild(ui.el('div', 'mood-card-note', '挡位准入 · 深夜窗 · 冷却 · 配额'));
    bubbleCard.appendChild(bubbleHead);
    bubbleCard.appendChild(state.bubbleBox);
    grid.appendChild(bubbleCard);
    root.appendChild(grid);

    const layer3 = ui.el('div', 'block mood-layer3');
    const l3head = ui.el('div', 'block-head');
    l3head.appendChild(ui.el('div', 'block-title', '七维情绪量表'));
    const l3body = ui.el('div', 'block-body');
    layer3.appendChild(l3head);
    layer3.appendChild(l3body);
    l3body.appendChild(state.meterBox);

    const diag = ui.el('details', 'mood-diag');
    diag.appendChild(ui.el('summary', 'mood-diag-summary', '底层情绪判定与影子统计'));
    const diagBody = ui.el('div', 'mood-diag-body');
    diagBody.appendChild(state.warnBox);
    diagBody.appendChild(state.judgeBox);
    diagBody.appendChild(state.toolbar);
    diagBody.appendChild(state.actHost);
    diagBody.appendChild(state.eventBox);
    diag.appendChild(diagBody);
    l3body.appendChild(diag);
    root.appendChild(layer3);

    /* 判定三档写动作：按钮由共享动作内核按 manifest.actions[] 渲染。 */
    mountActions(ui, ctx, state, mood);

    paintMood(ui, state, mood);
    startMoodTicker(state, root);
    state.lastSig = moodSignature(mood);
    return root;
  },

  async update(ctx, host) {
    const st = host && host.__moodState;
    if (!host || !st || !st.heroBox || !st.mindBox || !st.bubbleBox || !st.meterBox) return;
    if (!st.heroBox.isConnected || !st.mindBox.isConnected || !st.bubbleBox.isConnected || !st.meterBox.isConnected) return;
    const mood = await fetchMood(ctx);
    const sig = moodSignature(mood);
    if (sig === st.lastSig) return;
    const scroller = closestScroller(host);
    const prevTop = scroller.scrollTop;
    st.lastSig = sig;
    st.mood = mood;
    paintMood(ctx.ui, st, mood);
    scroller.scrollTop = prevTop;
  },
};

/* 工具条（整宽一条）：范围 / 方向 chips + 两条 meta。chips 点击只重画列表，不重建头部。 */
function renderToolbar(ui, state, mood) {
  const box = state.toolbar;
  box.replaceChildren();
  const shadow = mood.shadow || {};

  const head = ui.el('div', 'panel-head');

  const rangeRow = ui.el('div', 'chip-group');
  rangeRow.setAttribute('role', 'radiogroup');
  rangeRow.setAttribute('aria-label', '范围');
  rangeRow.appendChild(ui.el('span', 'chip-group-label', '范围：'));
  const rangeGroup = {
    onPick(id) {
      state.range = id;
      syncChips(rangeRow, state.range);
      renderList(ui, state, mood);
    },
  };
  [['today', '今日'], ['7d', '近 7 天']].forEach(([id, label]) => {
    rangeRow.appendChild(chip(ui, rangeGroup, id, label, state.range === id));
  });

  const dirRow = ui.el('div', 'chip-group');
  dirRow.setAttribute('role', 'radiogroup');
  dirRow.setAttribute('aria-label', '方向');
  dirRow.appendChild(ui.el('span', 'chip-group-label', '方向：'));
  const dirGroup = {
    onPick(id) {
      state.dir = id;
      syncChips(dirRow, state.dir);
      renderList(ui, state, mood);
    },
  };
  [['all', '全部'], ['me', '我'], ['other', '对方']].forEach(([id, label]) => {
    dirRow.appendChild(chip(ui, dirGroup, id, label, state.dir === id));
  });

  head.appendChild(rangeRow);
  head.appendChild(dirRow);
  box.appendChild(head);

  const tier = mood.tier || {};
  const judge = mood.judge || {};
  const infoParts = [
    tier.name ? '档位 ' + tier.name : '',
    tier.hint || '',
    tier.max != null ? '上限 ' + tier.max : '',
    judge.enabled ? '判定开启' : '判定关闭',
  ].filter(Boolean);
  box.appendChild(ui.el('div', 'ro-meta', infoParts.join(' · ')));

  const statsParts = [
    '正向 ' + (shadow.positive != null ? shadow.positive : '—'),
    '负向 ' + (shadow.negative != null ? shadow.negative : '—'),
    '中性 ' + (shadow.zero != null ? shadow.zero : '—'),
    shadow.avgLatencyMs != null ? '平均延迟 ' + shadow.avgLatencyMs + ' ms' : '',
    shadow.p95LatencyMs != null ? 'p95 ' + shadow.p95LatencyMs + ' ms' : '',
    '窗口样本 ' + (shadow.count != null ? shadow.count : '—'),
  ].filter(Boolean);
  box.appendChild(ui.el('div', 'ro-meta', statsParts.join(' · ')));

  /* 判定关闭提示：只在关闭时挂节点；切回开启时移除，不整块重建。 */
  const hint = judgeHintText(judge);
  if (hint) {
    if (!state.judgeHintNode) state.judgeHintNode = ui.el('div', 'ro-meta');
    state.judgeHintNode.textContent = hint;
    if (state.judgeHintNode.parentElement !== box) box.appendChild(state.judgeHintNode);
  } else if (state.judgeHintNode && state.judgeHintNode.parentElement === box) {
    state.judgeHintNode.remove();
  }
}

/* 事件列表：可见过滤 + 今日空降级 7d + 行级 upsert；只写 eventBox。 */
function renderList(ui, state, mood) {
  const box = state.eventBox;
  const shadow = mood.shadow || {};
  const recent = Array.isArray(shadow.recent) ? shadow.recent : [];
  const now = Date.now();
  const { rows: visible, degraded } = resolveVisible(recent, now, state.range, state.dir);

  /* ro-toggle 监听只挂一次，绑在常驻 eventBox 上；回调取 state.mood，不闭包持有旧数据。 */
  if (!state.toggleBound) {
    state.toggleBound = true;
    box.addEventListener('ro-toggle', (e) => {
      const id = e.detail;
      if (state.expanded.has(id)) state.expanded.delete(id); else state.expanded.add(id);
      renderList(ui, state, state.mood);
    });
  }

  /* meta 行常驻（空态也在）：窗口 / 样本 / 本次实际显示条数。 */
  if (!state.metaNode) state.metaNode = ui.el('div', 'ro-meta');
  state.metaNode.textContent = moodMetaLine(shadow, visible.length);
  if (state.metaNode.parentElement !== box) box.appendChild(state.metaNode);

  /* 降级提示：今日无样本、已改显近 7 天（仅在确实显示出 7d 行时出现）。 */
  const noticeNeeded = degraded && visible.length > 0;
  if (noticeNeeded) {
    if (!state.noticeNode) state.noticeNode = ui.el('div', 'ro-meta');
    state.noticeNode.textContent = '今日无样本 · 已显示近 7 天';
    if (state.noticeNode.parentElement !== box) box.appendChild(state.noticeNode);
  } else if (state.noticeNode && state.noticeNode.parentElement === box) {
    state.noticeNode.remove();
  }

  const oldEmpty = box.querySelector('.empty-state');
  if (oldEmpty) oldEmpty.remove();

  if (!recent.length) {
    dropList(state);
    box.appendChild(ui.emptyState('窗口内样本 0', 'GET /api/mood', '影子样本窗口内暂无判定记录，接入后此处列出情绪事件流。'));
    return;
  }
  if (!visible.length) {
    dropList(state);
    const last = latestAt(recent);
    const countText = shadow.count != null ? String(shadow.count) : '—';
    box.appendChild(ui.emptyState(
      '该范围内无事件',
      `窗口样本 ${countText} · 最近一条 ${fmtStamp(last)}`,
      '调整范围或方向过滤后，此处列出对应情绪事件。',
    ));
    return;
  }

  const list = state.listEl || (state.listEl = ui.el('div'));
  if (list.parentElement !== box) box.appendChild(list);

  const cache = state.rowCache;
  const seen = new Set();
  visible.forEach((ev, i) => {
    const key = ev.at + '|' + ev.key;
    const expanded = state.expanded.has(key);
    const evJson = JSON.stringify(ev);
    const cached = cache.get(key);
    let node;
    if (cached && cached.expanded === expanded && cached.evJson === evJson) {
      node = cached.node;
    } else {
      if (cached) cached.node.remove();
      node = buildEventRow(ui, ev, expanded, i === 0);
      cache.set(key, { node, expanded, evJson });
    }
    seen.add(key);
    const anchor = list.children[i] || null;
    if (anchor !== node) list.insertBefore(node, anchor);
  });
  cache.forEach((entry, key) => {
    if (!seen.has(key)) { entry.node.remove(); cache.delete(key); }
  });
}

/* 空态 ↔ 列表切换时清掉行缓存与列表节点，避免持有已脱离文档的 node。 */
function dropList(state) {
  if (state.listEl) state.listEl.remove();
  state.rowCache = new Map();
  state.listEl = null;
}

function renderMood(ui, state, mood) {
  renderToolbar(ui, state, mood);
  renderList(ui, state, mood);
  syncModeButtons(ui, state, mood);
}
