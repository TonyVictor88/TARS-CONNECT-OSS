'use strict';

/* anywhere · 远程手机（W37-B2 一等插件 UI）
   数据与动作全部走本插件自有核心路由：
     GET  /api/anywhere/state  四端口汇总（只读）
     GET  /api/anywhere/shot   实时画面二进制（只读）
     POST /api/anywhere/act    write-gate 五道门 + 白名单动作
   写动作统一走共享写闸 postWithWriteGate：一次性令牌由共享层现签（pluginId='anywhere'、
   family='anywhere'），本页不自签、不接触令牌字符串，不写浏览器/落地任何持久存储。
   DOM 只用 ctx.ui.el 与 textContent；动作控件一律 span + role=button + .opt-btn，
   本页显式补 44px 触屏热区。本页不写第二套配色与发光。 */

import { makeBlock } from '../_shared/blocks.js';
import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';

const STATE_PATH = '/api/anywhere/state';
const SHOT_PATH = '/api/anywhere/shot';
const ACT_PATH = '/api/anywhere/act';
const PLUGIN_ID = 'anywhere';
const ACTION_FAMILY = 'anywhere';

const PORT_DEFS = [
  { key: 'tars', label: '手机桥', hint: '3120' },
  { key: 'bridge', label: '通讯桥', hint: '3100' },
  { key: 'connect', label: '移动面板', hint: '3210' },
  { key: 'dsh', label: 'DSH Web', hint: '3080' },
];

const PORT_COLS = [
  { cls: 'name', label: '端口' },
  { cls: 'addr', label: '号' },
  { cls: 'state', label: '在线' },
  { cls: 'lat', label: '鉴权/状态' },
];

const PAIR_COLS = [
  { cls: 'name', label: '项' },
  { cls: 'addr', label: '取值' },
];

const PROC_COLS = [
  { cls: 'name', label: '过程' },
  { cls: 'addr', label: '版本' },
  { cls: 'state', label: '安全等级' },
  { cls: 'lat', label: '成功率 / 回退' },
  { cls: 'lat', label: '操作' },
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

/* 时间只展示到秒；不把 ISO 原文外露给界面。 */
function fmtTime(value) {
  if (value == null || value === '') return '未返回';
  let d;
  if (typeof value === 'number') d = new Date(value < 1e12 ? value * 1000 : value);
  else d = new Date(String(value));
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return String(value);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function boolText(v) {
  if (v === true) return '是';
  if (v === false) return '否';
  return '未返回';
}

function msText(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? String(Math.round(n)) + ' ms' : '—';
}

/* 读数板：结构全沿用壳层 .readout-*，不造新样式。 */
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

/* 动作控件：span + role=button；键鼠双通道；aria-disabled 拦截。 */
function actionBtn(ui, label, variant, opts) {
  const o = opts || {};
  const node = ui.el('span', 'opt-btn' + (variant ? ' ' + variant : ''));
  node.setAttribute('role', 'button');
  node.tabIndex = 0;
  node.setAttribute('aria-label', o.aria || label);
  node.appendChild(ui.el('span', null, label));
  node.style.minHeight = '44px';
  node.style.minWidth = '44px';
  node.style.width = 'auto';
  node.style.flex = '0 0 auto';
  if (o.disabled === true) node.setAttribute('aria-disabled', 'true');
  /* 确认类按钮：click 交给 createInlineConfirm 自带的唯一监听，本层不再叠加第二套 click/keydown。 */
  if (o.confirm === true) return node;
  const fire = (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (node.getAttribute('aria-disabled') === 'true') return;
    if (typeof o.onActivate === 'function') o.onActivate();
  };
  node.addEventListener('click', fire);
  node.addEventListener('keydown', (e) => {
    if (e && (e.key === 'Enter' || e.key === ' ')) fire(e);
  });
  return node;
}

/* W93：动作行自然内容宽 + 紧凑换行，保留 44px 触屏热区但不撑满整行。 */
function compactRow(ui) {
  const row = ui.el('div', 'anywhere-action-row action-row');
  row.style.display = 'flex';
  row.style.flexWrap = 'wrap';
  row.style.alignItems = 'center';
  row.style.gap = '8px';
  return row;
}

/* 状态灯：沿用壳层 .led 三态（state-ok / state-degraded / state-down），不新造发光。 */
function ledFor(ui, state, tip) {
  const node = ui.el('span', 'led' + (state ? ' ' + state : ''));
  node.setAttribute('aria-hidden', 'true');
  if (tip) node.title = tip;
  return node;
}

function humanize(res) {
  const raw = res && typeof res === 'object' && typeof res.error === 'string' ? res.error : '';
  if (raw === 'token_failed') return '未取到一次性令牌';
  if (raw === 'token_invalid') return '令牌无效或已被使用，请重试';
  if (raw === 'content_type') return '请求头不是 JSON';
  if (raw === 'origin_mismatch') return '来源校验未通过';
  if (raw === 'bad_json') return '请求体不是合法 JSON';
  if (raw === 'action_not_allowed') return '动作不在白名单';
  if (raw === 'invalid_target_host' || raw === 'bad_port') return '目标地址/端口不合法（只允许内网或回环）';
  if (raw === 'public_target_host') return '公网地址被拒绝（只允许局域网/回环）';
  if (raw === 'tap_requires_xy_or_index') return '点击缺少坐标';
  if (raw === 'swipe_requires_coords_or_direction') return '滑动缺少方向或坐标';
  if (raw === 'bad_direction') return '滑动方向不合法';
  if (raw === 'bad_key') return '按键不在白名单（back/home/recents/enter）';
  if (raw === 'bad_text') return '文本为空、超长或含非法字符';
  if (raw === 'bad_mode') return '自由度模式不合法';
  if (raw === 'bad_procedure_id') return '过程 id 不合法';
  if (raw === 'upstream_timeout') return '目标设备响应超时';
  if (raw === 'upstream_unreachable') return '目标设备不可达';
  if (raw === 'shot_unavailable') return '画面不可用（手机桥与通讯桥都没给图）';
  if (raw === 'upstream_error') return '目标设备返回错误';
  if (raw === 'inflight') return '同一动作正在执行，稍后重试';
  if (raw === 'anywhere_unavailable') return '采集端异常，已降级为空状态';
  if (raw) return '操作失败 · ' + raw;
  return '失败（后端未返回错误码）';
}

/* 稳定签名：只取会改变版面结构的字段。
   为什么必须排除 `fetchedAt`：它每次请求都会变，若直接 JSON.stringify(data)，
   2 秒一次的 update() 会永远判定「状态变了」→ replaceChildren + 重建整页 → 重设 <img src>，
   画面与排版就会来回跳。这里只对稳定结构做签名，时间戳走单独的 fetchedCell 原地更新。 */
function stableSignature(s) {
  const parts = [
    s.ok ? 1 : 0,
    s.error,
    s.host,
    s.targetSource,
    s.portOf('tars'), s.portOf('bridge'), s.portOf('connect'), s.portOf('dsh'),
    s.online ? 1 : 0,
    s.onlineCount,
    s.total,
    s.tokenText,
    s.ports.map(function (p) {
      return [p.key, p.port, p.online ? 1 : 0, p.auth ? 1 : 0, p.status, p.error].join('~');
    }).join('|'),
    [s.mode, s.brakeText, s.shizukuText, s.handoffText, s.freedomOnline ? 1 : 0, s.linkKey, s.linkText].join('~'),
    s.procedures.map(function (p) { return [p.id, p.name, p.version, p.safe ? 1 : 0].join('~'); }).join('|'),
    s.capList.join(',') + '/' + s.others.join(','),
    s.autoTasks.map(function (t) { return [t.id, t.periodType, t.safetyLevel, t.statusText].join('~'); }).join('|') + '#' + s.autoTasksCount,
    s.idleCandidates.map(function (c) { return [c.procedureId, c.consecutiveFailures, c.suggestion].join('~'); }).join('|') + '#' + s.idleCount,

    s.warnings.join('|'),
  ];
  return JSON.stringify(parts);
}

/* GET /api/anywhere/state 归一：只取界面需要的字段，缺项给安全默认值。 */
/* W48 · 自主任务队列 / 空闲复盘：server 字段归一与展示文案（缺项一律给安全默认，界面不抛）。 */
const AUTO_PERIOD_TYPES = ['once', 'interval', 'daily'];

function normPeriodType(raw) {
  const t = String(raw == null ? '' : raw).trim().toLowerCase();
  if (t === 'once' || t === 'one-shot' || t === 'oneshot') return 'once';
  if (t === 'interval' || t === 'every' || t === 'repeat') return 'interval';
  if (t === 'daily' || t === 'day' || t === 'night') return 'daily';
  return AUTO_PERIOD_TYPES.indexOf(t) >= 0 ? t : 'once';
}

function periodTextOf(type, value) {
  const t = normPeriodType(type);
  const raw = value == null ? '' : String(value).trim();
  if (t === 'once') return raw === '' ? '一次性' : '一次性 · ' + raw;
  if (t === 'daily') return raw === '' ? '每日' : '每日 ' + raw;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) {
    if (n % 60000 === 0) return '间隔 ' + String(n / 60000) + ' 分钟';
    if (n % 1000 === 0) return '间隔 ' + String(n / 1000) + ' 秒';
    return '间隔 ' + String(Math.round(n)) + ' ms';
  }
  return raw === '' ? '间隔' : '间隔 · ' + raw;
}

function autoSafetyText(raw) {
  const t = String(raw == null ? '' : raw).trim().toLowerCase();
  if (t === 'readonly' || t === 'read-only' || t === 'safe') return 'readonly（只读）';
  if (t === 'interactive' || t === 'touch') return 'interactive（可交互）';
  if (t === 'outward' || t === 'needs-outward' || t === 'send') return 'outward（需上行）';
  return t === '' ? '未返回' : t;
}

function autoTaskStatusText(status, result) {
  const st = String(status == null ? '' : status).trim();
  const rs = String(result == null ? '' : result).trim();
  if (st === '' && rs === '') return '待运行';
  if (rs === '') return st;
  if (st === '') return rs;
  return st + ' · ' + rs;
}

function normalizeState(raw) {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  const target = data && typeof data.target === 'object' && data.target ? data.target : {};
  const portsRaw = data && typeof data.ports === 'object' && data.ports ? data.ports : {};
  const ports = PORT_DEFS.map(function (def) {
    const p = portsRaw && typeof portsRaw[def.key] === 'object' && portsRaw[def.key] ? portsRaw[def.key] : {};
    const online = p.online === true;
    const auth = p.auth === true;
    const status = Number(p.status);
    return {
      key: def.key,
      label: def.label,
      hint: def.hint,
      port: p.port != null ? p.port : def.hint,
      online,
      auth,
      status: Number.isFinite(status) && status > 0 ? status : 0,
      error: typeof p.error === 'string' && p.error !== '' ? p.error : '',
      led: online ? (auth || status < 400 ? 'state-ok' : 'state-degraded') : 'state-down',
      authText: online ? (auth ? '需鉴权' : '免鉴权') : '—',
      statusText: online ? (status > 0 ? 'HTTP ' + status : '在听') : '离线',
    };
  });
  const summary = data && typeof data.summary === 'object' && data.summary ? data.summary : {};
  const online = Number(summary.online);
  const total = Number(summary.total);
  const bridge = data && typeof data.bridge === 'object' && data.bridge ? data.bridge : {};
  const caps = data && typeof data.capabilities === 'object' && data.capabilities ? data.capabilities : {};
  const capKeys = ['qq', 'wechat', 'sms', 'phone'];
  const capLabels = { qq: 'QQ', wechat: '微信', sms: '短信', phone: '电话' };
  const capList = capKeys.filter(function (k) { return caps[k] === true; }).map(function (k) { return capLabels[k]; });
  const others = Array.isArray(caps.others) ? caps.others.filter(function (x) { return typeof x === 'string' && x !== ''; }) : [];
  const tokens = data && typeof data.tokensPresent === 'object' && data.tokensPresent ? data.tokensPresent : {};

  /* W44：画面链路判定（手机桥 :3120 / 通讯桥 :3100 / 老投屏 ADB 兜底 :3150）。
     只按端口在线与桥回执判定，不看 fetchedAt ⇒ 签名稳定、状态栏不跳。 */
  const adbPort = (function () {
    const raw = (data ? pick(data, 'adbPort', 'fallbackPort') : undefined)
      ?? (bridge ? pick(bridge, 'adbPort', 'fallbackPort', 'mirrorPort') : undefined);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 3150;
  })();
  const adbOnline = !!(bridge && (bridge.adbFallback === true || bridge.mirrorOnline === true))
    || !!(data && data.adbFallback === true);
  const pTars = ports.filter(function (p) { return p.key === 'tars'; })[0];
  const pBridge = ports.filter(function (p) { return p.key === 'bridge'; })[0];
  let linkKey = 'none';
  let linkText = '无可用画面链路（手机桥与通讯桥都没给图）';
  if (pTars && pTars.online) {
    linkKey = 'tars';
    linkText = '手机桥 :' + pTars.port + ' 直连（优先档）';
  } else if (pBridge && pBridge.online) {
    linkKey = 'bridge';
    linkText = '通讯桥 :' + pBridge.port + ' 转发（手机桥回落）';
  } else if (adbOnline) {
    linkKey = 'adb';
    linkText = '老投屏 ADB 兜底 :' + String(adbPort) + '（最后手段，画面较慢）';
  }

  const procs = Array.isArray(data && data.procedures) ? data.procedures : [];
  const procedures = procs.map(function (it, i) {
    const o = it && typeof it === 'object' ? it : {};
    const id = String(o.id != null ? o.id : 'p' + (i + 1));
    const rateRaw = Number(o.successRate != null ? o.successRate : (o.success != null ? o.success : NaN));
    const fallbackRaw = Number(o.fallbackCount != null ? o.fallbackCount : (o.fallbacks != null ? o.fallbacks : (o.rollbacks != null ? o.rollbacks : NaN)));
    const runsRaw = Number(o.runs != null ? o.runs : (o.count != null ? o.count : NaN));
    const levelRaw = o.safetyLevel != null ? o.safetyLevel : (o.safety != null ? o.safety : undefined);
    return {
      id,
      name: String(o.name != null ? o.name : id),
      version: String(o.version != null ? o.version : '—'),
      safe: o.safe !== false,
      safetyLevel: levelRaw == null ? (o.safe === false ? 'needs-outward' : 'safe') : String(levelRaw),
      successRate: Number.isFinite(rateRaw) && rateRaw >= 0 ? rateRaw : null,
      fallbackCount: Number.isFinite(fallbackRaw) && fallbackRaw >= 0 ? fallbackRaw : null,
      runs: Number.isFinite(runsRaw) && runsRaw >= 0 ? runsRaw : null,
    };
  });

  /* W48 · 自主任务队列（state.autoTasks）：标题 / 周期 / 安全等级 / 状态与上次结果。 */
  const autoRaw = Array.isArray(data && data.autoTasks) ? data.autoTasks
    : (Array.isArray(data && data.autoTaskQueue) ? data.autoTaskQueue : []);
  const autoTasks = autoRaw.map(function (it, i) {
    const o = it && typeof it === 'object' ? it : {};
    const id = String(o.id != null ? o.id : 'task' + (i + 1));
    const periodType = normPeriodType(pick(o, 'periodType', 'period', 'recurrence', 'kind'));
    const periodValue = pick(o, 'intervalMs', 'time', 'at', 'value', 'everyMs');
    const safetyRaw = pick(o, 'safetyLevel', 'safety');
    const procRaw = pick(o, 'procedureId', 'procId', 'procedure');
    return {
      id,
      title: String(o.title != null ? o.title : (o.name != null ? o.name : id)),
      procedureId: String(procRaw != null ? procRaw : '—'),
      periodType,
      periodText: periodTextOf(periodType, periodValue),
      safetyLevel: String(safetyRaw != null ? safetyRaw : 'readonly'),
      safetyText: autoSafetyText(safetyRaw),
      statusText: autoTaskStatusText(pick(o, 'status', 'state'), pick(o, 'lastResult', 'lastError', 'result')),
      enabled: o.enabled !== false && o.status !== 'cancelled' && o.status !== 'canceled',
    };
  });

  /* W48 · 空闲 / 夜间复盘候选（state.idleReview.candidates）：过程名 / 连败 / 成功率 / 最后错误 / 建议。 */
  const idleRaw = data && typeof data.idleReview === 'object' && data.idleReview ? data.idleReview : {};
  const candRaw = Array.isArray(idleRaw.candidates) ? idleRaw.candidates
    : (Array.isArray(data && data.idleReviewCandidates) ? data.idleReviewCandidates : []);
  const idleCandidates = candRaw.map(function (it, i) {
    const o = it && typeof it === 'object' ? it : {};
    const procRaw = pick(o, 'procedureId', 'procId', 'id');
    const failsRaw = Number(pick(o, 'consecutiveFailures', 'failures', 'consecutive'));
    const rateRaw = Number(pick(o, 'successRate', 'success'));
    return {
      procedureId: String(procRaw != null ? procRaw : 'p' + (i + 1)),
      name: String(o.name != null ? o.name : (procRaw != null ? procRaw : 'p' + (i + 1))),
      consecutiveFailures: Number.isFinite(failsRaw) && failsRaw >= 0 ? failsRaw : 0,
      successRate: Number.isFinite(rateRaw) && rateRaw >= 0 ? rateRaw : null,
      lastError: String(pick(o, 'lastError', 'error') != null ? pick(o, 'lastError', 'error') : ''),
      suggestion: String(pick(o, 'suggestion', 'advice') != null ? pick(o, 'suggestion', 'advice') : '回退或重修（待判定）'),
    };
  });
  const idleScannedText = idleRaw.scannedAt == null ? '' : fmtTime(idleRaw.scannedAt);

  const out = {
    ok: !!(data && data.ok !== false),
    available: !!(data && data.ok !== false),
    error: data && typeof data.error === 'string' ? data.error : '',
    host: target.host != null ? String(target.host) : '未返回',
    targetSource: data && typeof data.targetSource === 'string' ? data.targetSource : 'default',
    portOf: function (key) {
      if (target[key + 'Port'] != null) return String(target[key + 'Port']);
      const def = PORT_DEFS.filter(function (d) { return d.key === key; })[0];
      return def ? def.hint : '—';
    },
    online: !!(data && data.online === true),
    onlineCount: Number.isFinite(online) ? online : 0,
    total: Number.isFinite(total) && total > 0 ? total : 4,
    ports,
    procedures,
    mode: typeof bridge.mode === 'string' ? bridge.mode : 'unknown',
    modeText: bridge.mode === 'full_freedom' ? 'full_freedom（全自由）'
      : bridge.mode === 'allowlist' ? 'allowlist（白名单）' : '未返回',
    brake: typeof bridge.brake === 'boolean' ? bridge.brake : null,
    brakeText: bridge.brake === true ? '已刹车' : bridge.brake === false ? '未刹车' : '未返回',
    shizuku: typeof bridge.shizuku === 'boolean' ? bridge.shizuku : null,
    shizukuText: bridge.shizuku === true ? '在线' : bridge.shizuku === false ? '离线' : '未返回',
    handoffText: bridge.handoffOnline === true ? (bridge.handoffState ? String(bridge.handoffState) : '在线') : '离线',
    freedomOnline: bridge.freedomOnline === true,
    capList,
    others,
    capText: capList.length === 0 && others.length === 0 ? '未返回' : capList.concat(others).join(' / '),
    tokenText: (tokens.tars === true ? 'tars 已配' : 'tars 未配') + ' · ' + (tokens.console === true ? 'console 已配' : 'console 未配'),
    linkKey,
    linkText,
    fetchedText: fmtTime(data && data.fetchedAt),
    procedures,
    proceduresOnline: bridge.proceduresOnline === true,
    warnings: Array.isArray(data && data.warnings) ? data.warnings.map(String) : [],
    /* 占位；下面用只含稳定结构字段的签名覆盖，绝不再对整包 data 做签名。 */
    autoTasks: autoTasks,
    autoTasksCount: autoTasks.length,
    idleCandidates: idleCandidates,
    idleCount: idleCandidates.length,
    idleScannedText: idleScannedText,

    signature: '',
  };
  out.signature = stableSignature(out);
  return out;
}
/* ------------------------------------------------------------------ */
/* 数据与动作                                                          */
/* ------------------------------------------------------------------ */

async function loadState(ctx) {
  let res;
  try {
    res = await ctx.api.get(STATE_PATH, { passthroughErrors: true });
  } catch (err) {
    res = { ok: false, error: err && err.message ? err.message : 'fetch_failed' };
  }
  const s = normalizeState(res);
  if (!s.ok && !s.error) s.error = 'anywhere_unavailable';
  return s;
}

/* 写动作统一经共享写闸：现签一次性令牌、防连点锁、按钮过渡态与错误归一都由 postWithWriteGate
   负责；本层只透传动作体与门禁族名（family='anywhere'，不传未在后端声明的具体动作族）。 */
async function postAct(ctx, body) {
  const payload = body == null ? {} : body;
  const actName = String(payload.action || 'act');
  return postWithWriteGate(ctx, {
    pluginId: PLUGIN_ID,
    family: ACTION_FAMILY,
    action: ACTION_FAMILY,
    url: ACT_PATH,
    method: 'POST',
    body: payload,
    /* 锁按动作名派生：同一动作防连点，不同动作（如刹车 cancel-run 与 set-target）互不阻塞，
       紧急刹车在其它动作在飞时仍可按下。 */
    lockKey: 'anywhere:act:' + actName,
    timeoutMs: 15000,
  });
}

function setResult(node, text, ok) {
  if (!node) return;
  node.textContent = text == null ? '' : String(text);
  node.classList.toggle('is-ok', ok === true);
  node.classList.toggle('is-err', ok === false);
}

async function runAct(ctx, host, label, body) {
  if (!host || host.dataset.busy === '1') return;
  host.dataset.busy = '1';
  setResult(host, label + '…', null);
  let res;
  try {
    res = await postAct(ctx, body);
  } catch (err) {
    res = { ok: false, error: err && err.message ? err.message : 'invoke_failed' };
  } finally {
    host.dataset.busy = '0';
  }
  if (res && res.ok === true) {
    setResult(host, label + '完成', true);
    if (typeof ctx.refresh === 'function') void ctx.refresh();
  } else {
    const reason = res && res.error ? String(res.error) : humanize(res);
    setResult(host, label + '失败：' + reason, false);
  }
}

/* ------------------------------------------------------------------ */
/* 区块 1 · 目标设备与四端口状态                                        */
/* ------------------------------------------------------------------ */

function buildTargetBlock(ui, ctx, body, s, st, pageState) {
  /* 抓取时间单独留一个可原地更新的 cell：结构没变时 update() 只改这里，
     不重建整页（否则 <img src> 会被重设，画面每 2 秒闪一次）。 */
  const fetchedCell = ui.el('span', null, s.fetchedText);
  if (s.fetchedText) fetchedCell.title = s.fetchedText;
  st.fetchedCell = fetchedCell;
  const rows = [
    ['当前目标', s.host + ' · ' + s.portOf('tars') + ' / ' + s.portOf('bridge') + ' / ' + s.portOf('connect') + ' / ' + s.portOf('dsh')],
    ['配置来源', s.targetSource === 'file' ? '落盘配置' : s.targetSource === 'env' ? '环境变量' : '平台默认'],
    ['画面链路', s.linkText],
    ['急停 / 自由度', s.brakeText + ' / ' + s.modeText],
    ['端口在线', s.onlineCount + ' / ' + s.total],
    ['设备令牌', s.tokenText],
    ['抓取时间', fetchedCell],
  ];
  body.appendChild(readout(ui, PAIR_COLS, rows, false));

  /* 离线标注：断连/异常时保留上次读数并切语义类名 is-offline，可见提示落在本节点；
     在线即复位清空。断连异常由 loadState 归一到 s.error/s.ok，不在此静默吞掉。 */
  const offlineNote = ui.el('div', 'action-hint');
  offlineNote.setAttribute('role', 'status');
  offlineNote.setAttribute('aria-live', 'polite');
  st.offlineNote = offlineNote;
  if (s.available) {
    body.classList.remove('is-offline');
    offlineNote.textContent = '';
  } else {
    body.classList.add('is-offline');
    offlineNote.textContent = '离线：设备暂不可达，保留上次读数；链路恢复后自动刷新。';
  }
  body.appendChild(offlineNote);

  const ledRow = ui.el('div', 'chip-row');
  s.ports.forEach(function (p) {
    const item = ui.el('div', 'chip-row');
    item.appendChild(ledFor(ui, p.led, p.label + ' · ' + p.statusText));
    const label = ui.el('span', null, p.label + ' :' + String(p.port));
    item.appendChild(label);
    ledRow.appendChild(item);
  });
  body.appendChild(ledRow);

  body.appendChild(readout(ui, PORT_COLS, s.ports.map(function (p) {
    return [p.label, String(p.port), p.online ? '在线' : '离线', p.authText + ' · ' + p.statusText];
  }), true));

  const presetWarn = s.mode === 'full_freedom'
    ? '当前全自由模式下所有动作直达真机；改目标地址前先确认对端设备就是你手上的那一台。'
    : '只允许私网 / 回环 / .local 地址；公网 IP 与域名在服务端第一道门即被拒绝。';
  body.appendChild(ui.el('div', 'action-hint', presetWarn));

  const row = compactRow(ui);
  const input = ui.el('input', 'tars-input');
  input.type = 'text';
  input.value = s.host;
  input.placeholder = '192.168.3.81';
  input.setAttribute('aria-label', '目标安卓设备的局域网地址');
  st.targetInput = input;
  const status = ui.el('div', 'setting-result');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  st.targetStatus = status;

  const saveBtn = actionBtn(ui, '保存目标地址', 'is-primary', {
    aria: '保存目标主机到服务端配置',
    disabled: !s.available,
    onActivate: () => {
      const host = String(input.value || '').trim();
      if (host === '') {
        setResult(status, '地址不能为空', false);
        return;
      }
      void runAct(ctx, status, '保存目标', { action: 'set-target', host: host });
    },
  });
  const probeBtn = actionBtn(ui, '重新探活', 'is-ghost', {
    aria: '重新探测四个端口',
    onActivate: () => {
      if (typeof ctx.refresh === 'function') void ctx.refresh();
    },
  });
  row.appendChild(saveBtn);
  row.appendChild(probeBtn);
  body.appendChild(row);
  body.appendChild(status);

  if (s.warnings.length > 0) {
    body.appendChild(ui.el('div', 'action-hint', '配置告警：' + s.warnings.join('；')));
  }
}

/* ------------------------------------------------------------------ */
/* 区块 2 · 实时画面与触控                                             */
/* ------------------------------------------------------------------ */

function buildScreenBlock(ui, ctx, body, s, st, pageState) {
  const holder = compactRow(ui);
  const shot = ui.el('img');
  shot.width = 200;
  shot.alt = '手机实时画面';
  shot.title = '点击画面即按自然尺寸映射发送 tap';
  /* 初始隐藏：<img> 在拿到有效字节前，浏览器会画一个默认裂图小图标 —— 那正是要消掉的破图。
     只有 load 成功才显示；error 立刻隐藏，只留状态行报错。 */
  shot.hidden = true;
  st.shot = shot;
  st.shotVisible = false;

  const status = ui.el('div', 'setting-result');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  st.screenStatus = status;

  const showShot = function () {
    shot.hidden = false;
    st.shotVisible = true;
  };
  const hideShot = function () {
    shot.hidden = true;
    st.shotVisible = false;
  };

  shot.addEventListener('load', function () {
    showShot();
    setResult(st.screenStatus, '画面已刷新', true);
  });
  shot.addEventListener('error', function () {
    hideShot();
    setResult(st.screenStatus, '画面不可用：手机桥与通讯桥都没返回图', false);
  });

  shot.addEventListener('click', (e) => {
    const nw = shot.naturalWidth;
    const nh = shot.naturalHeight;
    if (!nw || !nh) {
      setResult(st.screenStatus, '画面还没加载出自然尺寸，无法映射坐标', false);
      return;
    }
    const rect = shot.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.round((e.clientX - rect.left) * (nw / rect.width));
    const y = Math.round((e.clientY - rect.top) * (nh / rect.height));
    if (x < 0 || y < 0 || x >= nw || y >= nh) return;
    void runAct(ctx, st.screenStatus, '点按 ' + x + ',' + y, { action: 'tap', x: x, y: y });
  });

  // 先挂监听再设 src：任何一次失败都落在 error 分支上（隐藏 + 文案），不会漏出裂图。
  st.shotSeq = 0;
  shot.src = SHOT_PATH + '?t=' + Date.now() + '-' + st.shotSeq;

  holder.appendChild(shot);
  body.appendChild(holder);

  const topRow = compactRow(ui);
  /* 刷新画面：保持当前显示状态（已出图就继续显示旧帧，没出图就继续隐藏），
     只把状态行改成「刷新中…」；等 load 回来再切到「画面已刷新」。 */
  st.refreshShot = function () {
    st.shotSeq += 1;
    setResult(st.screenStatus, '刷新中…', null);
    shot.src = SHOT_PATH + '?t=' + Date.now() + '-' + st.shotSeq;
  };
  topRow.appendChild(actionBtn(ui, '刷新画面', 'is-ghost', {
    aria: '重新抓取一帧手机画面',
    onActivate: () => { if (typeof st.refreshShot === 'function') st.refreshShot(); },
  }));
  topRow.appendChild(actionBtn(ui, '返回 back', 'is-ghost', {
    aria: '发送返回键',
    disabled: !s.available,
    onActivate: () => { void runAct(ctx, status, '返回键', { action: 'key', key: 'back' }); },
  }));
  topRow.appendChild(actionBtn(ui, '桌面 home', 'is-ghost', {
    aria: '发送桌面键',
    disabled: !s.available,
    onActivate: () => { void runAct(ctx, status, '桌面键', { action: 'key', key: 'home' }); },
  }));
  topRow.appendChild(actionBtn(ui, '任务 recents', 'is-ghost', {
    aria: '发送任务切换键',
    disabled: !s.available,
    onActivate: () => { void runAct(ctx, status, '任务键', { action: 'key', key: 'recents' }); },
  }));
  body.appendChild(topRow);

  const swipeRow = compactRow(ui);
  const dirs = [
    { dir: 'up', label: '上滑' },
    { dir: 'down', label: '下滑' },
    { dir: 'left', label: '左滑' },
    { dir: 'right', label: '右滑' },
  ];
  dirs.forEach(function (d) {
    swipeRow.appendChild(actionBtn(ui, d.label, 'is-ghost', {
      aria: '发送 ' + d.label + ' 手势',
      disabled: !s.available,
      onActivate: () => { void runAct(ctx, status, d.label, { action: 'swipe', direction: d.dir, ms: 300 }); },
    }));
  });
  body.appendChild(swipeRow);

  const textRow = compactRow(ui);
  const textInput = ui.el('input', 'tars-input');
  textInput.type = 'text';
  textInput.placeholder = '要输入到手机的文本';
  textInput.setAttribute('aria-label', '要下发到手机的文本');
  st.textInput = textInput;
  textRow.appendChild(textInput);
  textRow.appendChild(actionBtn(ui, '发送文本', 'is-primary', {
    aria: '把文本发送到手机输入框',
    disabled: !s.available,
    onActivate: () => {
      const text = String(textInput.value || '');
      if (text.trim() === '') {
        setResult(status, '文本不能为空', false);
        return;
      }
      void runAct(ctx, status, '文本下发', { action: 'text', text: text });
    },
  }));
  body.appendChild(textRow);

  const debugRow = compactRow(ui);
  debugRow.appendChild(actionBtn(ui, '界面树摘要 brief', 'is-ghost', {
    aria: '读取手机界面树摘要（调试用，只读）',
    disabled: !s.available,
    onActivate: () => { void runAct(ctx, status, '读界面树', { action: 'brief' }); },
  }));
  body.appendChild(debugRow);
  body.appendChild(ui.el('div', 'action-hint',
    'brief 只读界面树摘要：服务端放行白名单时才可用；返回 action_not_allowed 说明后端未开，不是手机没连。'));
  body.appendChild(ui.el('div', 'action-hint',
    '点画面按图片自然尺寸换算 (x, y) 发 tap；滑动与按键只走白名单动作，坐标越界会被服务端拒绝。'));
  body.appendChild(status);
}
/* ------------------------------------------------------------------ */
/* 区块 3 · 自由度策略与紧急刹车                                       */
/* ------------------------------------------------------------------ */

function buildPolicyBlock(ui, ctx, body, s, st, pageState) {
  const rows = [
    ['自由度模式', s.modeText],
    ['刹车状态', s.brakeText],
    ['Shizuku', s.shizukuText],
    ['通讯桥', s.handoffText],
    ['通讯能力', s.capText],
  ];
  body.appendChild(readout(ui, PAIR_COLS, rows, false));

  const status = ui.el('div', 'setting-result');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  st.policyStatus = status;

  const policyRow = compactRow(ui);
  policyRow.appendChild(actionBtn(ui, '切回白名单', 'is-ghost', {
    aria: '把自由度切回 allowlist',
    disabled: !s.available,
    onActivate: () => { void runAct(ctx, status, '切回白名单', { action: 'freedom-mode', mode: 'allowlist' }); },
  }));
  const fullBtn = actionBtn(ui, '切到全自由', 'is-warn', {
    aria: '切到 full_freedom（需确认）',
    disabled: !s.available,
    confirm: true,
  });
  const fullConfirm = createInlineConfirm(fullBtn, { confirmText: '再点确认切全自由', ttlMs: 3000 });
  fullConfirm.onClick(() => {
    void runAct(ctx, status, '切到全自由', { action: 'freedom-mode', mode: 'full_freedom' });
  });
  policyRow.appendChild(fullBtn);
  body.appendChild(policyRow);

  const brakeRow = compactRow(ui);
  const stopBtn = actionBtn(ui, '紧急刹车 STOP', 'is-danger', {
    aria: '立即中断正在执行的动作（需确认）',
    disabled: !s.available,
    confirm: true,
  });
  const stopConfirm = createInlineConfirm(stopBtn, { confirmText: '再点确认刹车', ttlMs: 3000 });
  stopConfirm.onClick(() => {
    void runAct(ctx, status, '紧急刹车', { action: 'cancel-run', clear: false });
  });
  brakeRow.appendChild(stopBtn);
  brakeRow.appendChild(actionBtn(ui, '解除刹车', 'is-ghost', {
    aria: '解除刹车，恢复受控下发',
    disabled: !s.available,
    onActivate: () => { void runAct(ctx, status, '解除刹车', { action: 'cancel-run', clear: true }); },
  }));
  body.appendChild(brakeRow);

  body.appendChild(ui.el('div', 'action-hint',
    '白名单模式下只有已登记的受控动作能下发；全自由模式必须显式确认。刹车不改变目标配置。'));
  body.appendChild(status);
}

/* ------------------------------------------------------------------ */
/* 区块 4 · phone-evolve 已学过程                                       */
/* ------------------------------------------------------------------ */

function safetyTextOf(pr) {
  const level = String(pr.safetyLevel || '').toLowerCase();
  if (level === 'needs-outward' || level === 'outward' || level === 'unsafe') return '需上行';
  if (level === 'safe' || level === 'readonly') return '安全';
  return pr.safe === false ? '需上行' : '安全';
}

function rateTextOf(pr) {
  const rate = pr.successRate == null ? null : Number(pr.successRate);
  const rateText = rate == null ? '—' : (rate <= 1 ? Math.round(rate * 100) + '%' : Math.round(rate) + '%');
  const fb = pr.fallbackCount == null ? '—' : String(pr.fallbackCount);
  const runs = pr.runs == null ? '' : '（' + pr.runs + ' 次）';
  return rateText + ' / 回退 ' + fb + runs;
}

function buildProcedureBlock(ui, ctx, body, s, st, pageState) {
  const procs = Array.isArray(s.procedures) ? s.procedures : [];
  if (!procs.length) {
    body.appendChild(ui.el('div', 'action-hint',
      s.available ? '通讯桥没有登记已学过程；在手机上跑一次 phone-evolve 学习后这里会出现列表。'
        : '状态未就绪，过程列表暂不可读。'));
    return;
  }
  const status = ui.el('div', 'setting-result');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  st.procStatus = status;

  const rows = procs.map(function (pr) {
    const tryBtn = actionBtn(ui, '试跑', pr.safe ? 'is-ghost' : 'is-warn', {
      aria: '试跑过程 ' + pr.name,
      disabled: !s.available,
      onActivate: () => {
        void runAct(ctx, status, '试跑 ' + pr.name, {
          action: 'procedure-run',
          id: pr.id,
          allowOutward: pr.safe !== true,
        });
      },
    });
    return [pr.name, pr.version, safetyTextOf(pr), rateTextOf(pr), tryBtn];
  });
  body.appendChild(readout(ui, PROC_COLS, rows, true));
  body.appendChild(ui.el('div', 'action-hint',
    '安全过程默认 allowOutward=false；只有标记「需上行」的过程才带外发权限，试跑前先确认设备状态；成功率/回退来自服务端透出，未透出显示 —。'));
  body.appendChild(status);
}

/* ------------------------------------------------------------------ */
/* 页面组装                                                            */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 区块 5 · 自主任务队列与夜间复盘（W48）                              */
/* ------------------------------------------------------------------ */

const AUTO_COLS = [
  { cls: 'name', label: '日程' },
  { cls: 'addr', label: '周期' },
  { cls: 'state', label: '安全等级' },
  { cls: 'lat', label: '状态 / 上次结果' },
  { cls: 'lat', label: '操作' },
];

const IDLE_COLS = [
  { cls: 'name', label: '过程' },
  { cls: 'addr', label: '连败' },
  { cls: 'state', label: '成功率' },
  { cls: 'lat', label: '最后错误' },
  { cls: 'lat', label: '系统建议' },
];

function buildAutoBlock(ui, ctx, body, s, st, pageState) {
  const tasks = Array.isArray(s.autoTasks) ? s.autoTasks : [];
  const cands = Array.isArray(s.idleCandidates) ? s.idleCandidates : [];

  /* —— 子区 1：自主日程 —— */
  body.appendChild(ui.el('div', 'block-sub', '自主日程 · 一次性 / 间隔 / 每日 · 只跑已登记过程'));

  const autoStatus = ui.el('div', 'setting-result');
  autoStatus.setAttribute('role', 'status');
  autoStatus.setAttribute('aria-live', 'polite');
  st.autoStatus = autoStatus;

  if (tasks.length === 0) {
    body.appendChild(ui.el('div', 'action-hint',
      '还没有自主日程：填下面一行即可新增（一次性 token 落盘，手机端按周期自行跑登记过的过程）。'));
  } else {
    const rows = tasks.map(function (t) {
      const cancelBtn = actionBtn(ui, '取消', 'is-ghost', {
        aria: '取消日程 ' + t.title,
        disabled: !s.available,
        confirm: true,
      });
      const cancelConfirm = createInlineConfirm(cancelBtn, { confirmText: '再点确认取消', ttlMs: 3000 });
      cancelConfirm.onClick(() => {
        void runAct(ctx, autoStatus, '取消日程 ' + t.title, { action: 'auto-task', op: 'cancel', id: t.id });
      });
      return [t.title, t.periodText, t.safetyText, t.statusText, cancelBtn];
    });
    body.appendChild(readout(ui, AUTO_COLS, rows, true));
  }

  const addRow = compactRow(ui);
  const titleIn = ui.el('input', 'tars-input');
  titleIn.type = 'text';
  titleIn.value = '';
  titleIn.placeholder = '日程标题（如：每晚整理群消息）';
  titleIn.setAttribute('aria-label', '自主日程标题');
  const procIn = ui.el('input', 'tars-input');
  procIn.type = 'text';
  procIn.value = '';
  procIn.placeholder = '过程 ID（phone-evolve 已登记）';
  procIn.setAttribute('aria-label', '自主日程过程 ID');
  const periodIn = ui.el('input', 'tars-input');
  periodIn.type = 'text';
  periodIn.value = '';
  periodIn.placeholder = '周期 once / interval / daily';
  periodIn.setAttribute('aria-label', '自主日程周期类型');
  const timeIn = ui.el('input', 'tars-input');
  timeIn.type = 'text';
  timeIn.value = '';
  timeIn.placeholder = '时间值：interval 填分钟 · daily/once 填 HH:MM';
  timeIn.setAttribute('aria-label', '自主日程时间值');
  st.autoInputs = [titleIn, procIn, periodIn, timeIn];
  pageState.autoInputs = st.autoInputs;
  addRow.appendChild(titleIn);
  addRow.appendChild(procIn);
  addRow.appendChild(periodIn);
  addRow.appendChild(timeIn);
  body.appendChild(addRow);

  const actRow = compactRow(ui);
  actRow.appendChild(actionBtn(ui, '新增轻量日程', 'is-primary', {
    aria: '新增一条自主日程',
    disabled: !s.available,
    onActivate: () => {
      const title = String(titleIn.value || '').trim();
      const procedureId = String(procIn.value || '').trim();
      const periodRaw = String(periodIn.value || '').trim().toLowerCase();
      const rawTime = String(timeIn.value || '').trim();
      if (title === '') { setResult(autoStatus, '标题不能为空', false); return; }
      if (procedureId === '') { setResult(autoStatus, '过程 ID 不能为空', false); return; }
      if (periodRaw !== '' && AUTO_PERIOD_TYPES.indexOf(periodRaw) < 0) {
        setResult(autoStatus, '周期只能是 once / interval / daily', false);
        return;
      }
      const periodType = normPeriodType(periodRaw);
      if (periodType !== 'once' && rawTime === '') {
        setResult(autoStatus, (periodType === 'interval' ? '间隔' : '每日') + '日程必须填时间值', false);
        return;
      }
      const payload = { action: 'auto-task', op: 'add', title: title, procedureId: procedureId, periodType: periodType, time: rawTime };
      if (periodType === 'interval') {
        const mins = Number(rawTime);
        if (Number.isFinite(mins) && mins > 0) payload.intervalMs = Math.round(mins * 60000);
      }
      void runAct(ctx, autoStatus, '新增日程 ' + title, payload);
    },
  }));
  actRow.appendChild(actionBtn(ui, '立即跑到期任务', 'is-ghost', {
    aria: '立刻执行所有到期的自主日程',
    disabled: !s.available,
    onActivate: () => {
      void runAct(ctx, autoStatus, '跑到期任务', { action: 'auto-task', op: 'run_due' });
    },
  }));
  body.appendChild(actRow);
  body.appendChild(ui.el('div', 'action-hint',
    '日程只复用 phone-evolve 已登记过程；安全等级沿用过程声明（readonly / interactive / outward），需上行才带外发权限。'));
  body.appendChild(autoStatus);

  /* —— 子区 2：空闲 / 夜间复盘 —— */
  body.appendChild(ui.el('div', 'block-sub', '空闲 / 夜间复盘 · 连败过程自动回退或重修'));

  const idleStatus = ui.el('div', 'setting-result');
  idleStatus.setAttribute('role', 'status');
  idleStatus.setAttribute('aria-live', 'polite');
  st.idleStatus = idleStatus;

  if (cands.length === 0) {
    body.appendChild(ui.el('div', 'action-hint',
      '暂无需要复盘的过程：连败未达阈值，当前版本保持健康'
      + (s.idleScannedText ? '（上次扫描 ' + s.idleScannedText + '）' : '') + '。'));
  } else {
    const rows = cands.map(function (c) {
      const rate = c.successRate == null ? '—' : String(Math.round(c.successRate)) + '%';
      return [c.name, String(c.consecutiveFailures), rate, c.lastError || '—', c.suggestion];
    });
    body.appendChild(readout(ui, IDLE_COLS, rows, true));
  }

  body.appendChild(actionBtn(ui, '立即复盘扫描', 'is-primary', {
    aria: '立刻扫描连败过程并给出回退/重修建议',
    disabled: !s.available,
    onActivate: () => {
      void runAct(ctx, idleStatus, '复盘扫描', { action: 'idle-review', op: 'scan' });
    },
  }));
  body.appendChild(ui.el('div', 'action-hint',
    '复盘只在空闲/夜间窗口跑：扫描到连败过程给出「回退 / 重修」建议，不自动改过程定义、不外发消息。'));
  body.appendChild(idleStatus);
}

function buildPage(ui, ctx, root, s, pageState) {
  const st = pageState;
  st.lastSig = s.signature;

  const targetBlock = makeBlock(ui, '目标设备', { sub: 'LAN 安卓盒子 · 四端口并行探活 · 只收内网地址' });
  buildTargetBlock(ui, ctx, targetBlock.body, s, st, pageState);
  root.appendChild(targetBlock.block);

  const screenBlock = makeBlock(ui, '实时画面与触控', { sub: '点画面 = tap · 方向滑动 · 系统按键 · 文本下发' });
  buildScreenBlock(ui, ctx, screenBlock.body, s, st, pageState);
  root.appendChild(screenBlock.block);

  const policyBlock = makeBlock(ui, '自由度与紧急刹车', { sub: 'allowlist ↔ full_freedom · Shizuku / 通讯桥 · STOP' });
  buildPolicyBlock(ui, ctx, policyBlock.body, s, st, pageState);
  root.appendChild(policyBlock.block);

  const procBlock = makeBlock(ui, 'phone-evolve 已学过程', { sub: '只跑登记过的过程 · 默认不带上行权限' });
  buildProcedureBlock(ui, ctx, procBlock.body, s, st, pageState);
  root.appendChild(procBlock.block);

  const autoBlock = makeBlock(ui, '自主任务队列与夜间复盘', { sub: '一次性 token · 只跑登记过程 · 空闲期给回退/重修建议' });
  buildAutoBlock(ui, ctx, autoBlock.body, s, st, pageState);
  root.appendChild(autoBlock.block);
  root.appendChild(procBlock.block);
}

export default {
  stage: 'P4',

  async render(ctx) {
    const ui = ctx.ui;
    const root = ui.el('div', 'page-section');
    const pageState = {
      lastSig: '',
      targetInput: null,
      textInput: null,
      shot: null,
      targetStatus: null,
      screenStatus: null,
      policyStatus: null,
      procStatus: null,
      fetchedCell: null,
      shotVisible: false,
      shotSeq: 0,
      refreshShot: null,
    };
    const s = await loadState(ctx);
    buildPage(ui, ctx, root, s, pageState);
    root.__anywherePage = pageState;
    return root;
  },

  async update(ctx, host) {
    const pageState = host && host.__anywherePage;
    if (!pageState) return;
    /* 正在输入或滚动画面时不动 DOM，避免打断触控/输入。 */
    const focused = typeof document !== 'undefined' ? document.activeElement : null;
    const autoFocused = focused && Array.isArray(pageState.autoInputs) && pageState.autoInputs.indexOf(focused) >= 0;
    if (focused && (focused === pageState.targetInput || focused === pageState.textInput || autoFocused)) return;
    const s = await loadState(ctx);
    if (!s) return;
    if (s.signature === pageState.lastSig) {
      /* 结构没变（只有 fetchedAt 在走）：只原地刷新「抓取时间」，
         绝不 replaceChildren / 重设 <img src>，否则画面与排版会每 2 秒跳一次。 */
      if (pageState.fetchedCell) {
        pageState.fetchedCell.textContent = s.fetchedText;
        pageState.fetchedCell.title = s.fetchedText;
      }
      return;
    }
    host.replaceChildren();
    buildPage(ctx.ui, ctx, host, s, pageState);
  },
};
