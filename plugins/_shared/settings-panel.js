'use strict';

import { buildServiceControlBlock } from './service-control.js';
import { createActionsApi } from './actions.js';
import {
  ALERT_GROUPS, NAV_GROUP_OF, groupOfTarget, groupTargets, toneOfTarget, groupSummary,
} from './alert-group.js';
import { applyStyle, applyTuiFontSize } from './style-map.js';

/* ═══ W182-A：设置弹窗零闪烁（Zero-CLS）基础设施 ═══
 * 1) 30s SWR：只读取数结果进模块级缓存，重开弹窗 0ms 出内容、不重打接口；
 * 2) 150ms 防闪骨架：只有「确实慢」才出现，快响应全程零骨架、零跳动；
 * 3) AbortController：弹窗关闭 / 连续重开时取消在飞请求，晚到的响应不再落 DOM。
 * 红线：全部走 DOM API，零 innerHTML / 零 document.write。 */

export const SETTINGS_SWR_TTL_MS = 30_000;
export const SKELETON_DELAY_MS = 150;

export function createSettingsSwrStore({ ttlMs = SETTINGS_SWR_TTL_MS, now = () => Date.now() } = {}) {
  const store = new Map();
  return {
    ttlMs,
    get(key) {
      const hit = store.get(key);
      if (!hit) return { hit: false, fresh: false, data: null, age: Infinity };
      const age = now() - hit.fetchedAt;
      return { hit: true, fresh: age < ttlMs, data: hit.data, age };
    },
    set(key, data) { store.set(key, { data, fetchedAt: now() }); },
    invalidate(key) {
      if (key === undefined) store.clear();
      else store.delete(key);
    },
  };
}

/** 面板级单例：跨弹窗开关复用；只存数据，不持有任何 DOM。 */
const settingsSwr = createSettingsSwrStore();

/**
 * 30s SWR 读取。
 * - 新鲜命中：直接返回缓存，零网络；
 * - 陈旧命中：先返回缓存（0ms 出内容），后台静默回填，回来后只更新缓存；
 * - 未命中：走真实请求，`onShowSkeleton` 仅在超过 skeletonDelayMs 仍未返回时触发。
 */
export async function loadSettingsWithSwr(key, fetcher, {
  store = settingsSwr,
  skeletonDelayMs = SKELETON_DELAY_MS,
  onShowSkeleton,
  onData,
  onError,
  signal,
} = {}) {
  const aborted = () => !!(signal && signal.aborted);
  const entry = store.get(key);
  if (entry.hit) {
    if (typeof onData === 'function') onData(entry.data, { fromCache: true });
    if (entry.fresh) return entry.data;
    /* 陈旧缓存：后台回填，不阻塞本次渲染。 */
    Promise.resolve()
      .then(() => fetcher({ signal }))
      .then((fresh) => { if (fresh != null && !aborted()) store.set(key, fresh); })
      .catch(() => {});
    return entry.data;
  }

  let skeletonTimer = null;
  if (typeof onShowSkeleton === 'function') {
    skeletonTimer = setTimeout(() => { if (!aborted()) onShowSkeleton(); }, skeletonDelayMs);
  }
  try {
    const fresh = await fetcher({ signal });
    if (fresh != null && !aborted()) store.set(key, fresh);
    if (typeof onData === 'function') onData(fresh, { fromCache: false });
    return fresh;
  } catch (err) {
    if (!aborted() && typeof onError === 'function') onError(err);
    return null;
  } finally {
    if (skeletonTimer) clearTimeout(skeletonTimer);
  }
}

/** 防闪骨架：与真实设置行高度对齐的纯 DOM 行块（零 innerHTML）。 */
export function buildSettingsSkeleton(doc, rows = 6) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d) return null;
  const stack = d.createElement('div');
  stack.className = 'settings-skeleton-stack';
  stack.setAttribute('aria-busy', 'true');
  stack.setAttribute('aria-label', '设置加载中');
  for (let i = 0; i < rows; i += 1) {
    const row = d.createElement('div');
    row.className = 'settings-skeleton-row';
    stack.appendChild(row);
  }
  return stack;
}


/*
 * settings-panel · 设置面板单实现（_shared 共享层）
 *
 * 由 plugins/settings/ui.js 与 plugins/contract/ui.js 第⑤节共用，禁止两份会漂的实现。
 * 导出 renderSettingsPanel(ctx, host) → { update }：
 *  - 内部负责 /api/settings、/api/selfcheck、/api/watchdog/health、/api/version 取数与全部分区构建；
 *  - ctx.data / ctx.api / ctx.ui / ctx.actions 沿用宿主上下文；导航排序读 window.__tars 全量条目。
 *
 * 写动作声明来源：从 GET /api/plugins 清单里 settings 记录的 actions[] 取（后端 manifest 是唯一真源，
 * 不在面板里硬编码两条 decl 文案）。宿主 ctx.actions 可用时优先复用；否则用共享工厂 createActionsApi
 * 建局部实例兜底（tokenPlugin 必须为 settings：两条动作属主是 settings，写门按属主校验，绑 contract
 * 会 token_invalid）。同一个工厂、同一份声明，不出现第二套按钮实现。
 *
 * 生效链路与原 settings 页一致：
 *  - 改动走一次性 token：POST /api/tokens {pluginId:'settings',action:'settings'}
 *    → POST /api/settings {key,value}（带 X-TARS-Token）；
 *  - 成功：立刻写 dataset + 就地更新选中态，不整页刷新；dispatch tars:settings-changed；
 *  - 失败：结果区显示后端真实 error，UI 回滚到上一真实值。
 */

/* 告警分组 / 导航分组共享映射已外置到 ./alert-group.js（纯常量 + 纯函数，外壳与面板共用）。 */

/* ---- 设置键位与选项（白名单与后端 SETTINGS_SCHEMA 对齐；表外键一律不落盘） ---- */

const SETTING_ITEMS = [
  {
    group: 'appearance', key: 'theme.style', label: '界面风格', kind: 'radio',
    options: [
      { v: 'tui', t: 'TUI 字符风' },
      { v: 'm3', t: 'Material 3' },
    ],
  },
  /* W189-A：纯框发光 —— 键真源 theme.wireframeGlow（后端 SETTINGS_SCHEMA 布尔，默认 false）。
     拨动即时预览（0ms 走宿主 applyWireframeGlow），保存失败 / 关弹窗由已保存值无痕回滚。 */
  {
    group: 'appearance', key: 'theme.wireframeGlow', label: '纯框发光', kind: 'switch',
    desc: '隐藏深灰底与普通分割线，仅保留核心边界框并应用主题辉光',
    preview: 'wireframeGlow',
  },
  /* W189-A：纯框发光 —— 键真源 theme.wireframeGlow（后端 SETTINGS_SCHEMA 布尔，默认 false）。
     拨动即时预览（0ms 走宿主 applyWireframeGlow），保存失败 / 关弹窗由已保存值无痕回滚。 */
  {
    group: 'appearance', key: 'theme.wireframeGlow', label: '纯框发光', kind: 'switch',
    desc: '隐藏深灰底与普通分割线，仅保留核心边界框并应用主题辉光',
    preview: 'wireframeGlow',
  },
  {
    group: 'appearance', key: 'theme.motion', label: '动效强度', kind: 'radio',
    options: [{ v: 'full', t: '完整' }, { v: 'lite', t: '精简' }, { v: 'off', t: '关闭' }],
  },
  { group: 'appearance', key: 'theme.led', label: 'LED 发光', kind: 'switch' },
  /* W62：经典色预设 + 自定义调色盘；值只允许空串（默认冰蓝）或 #RRGGBB（后端 hexColor 严校）。 */
  { group: 'appearance', key: 'theme.ledColor', label: 'LED 灯光颜色', kind: 'led-color' },
  /* W62：经典色预设 + 自定义调色盘；值只允许空串（默认冰蓝）或 #RRGGBB（后端 hexColor 严校）。 */
  {
    group: 'appearance', key: 'theme.density', label: '信息密度', kind: 'radio',
    options: [{ v: 'compact', t: '紧凑' }, { v: 'comfortable', t: '舒适' }],
  },
  {
    group: 'appearance', key: 'theme.tuiFontSize', label: 'TUI 字号', kind: 'radio',
    options: [
      { v: 11, t: '11px' },
      { v: 12, t: '12px' },
      { v: 13, t: '13px' },
      { v: 14, t: '14px' },
      { v: 15, t: '15px' },
      { v: 16, t: '16px' },
    ],
  },
  {
    group: 'data', key: 'poll.intervalMs', label: '轮询间隔', kind: 'radio',
    options: [{ v: 3000, t: '3s' }, { v: 5000, t: '5s' }, { v: 10000, t: '10s' }, { v: 0, t: '关闭' }],
  },
  {
    group: 'data', key: 'console.keepLines', label: '控制台保留行数', kind: 'radio',
    options: [{ v: 300, t: '300' }, { v: 600, t: '600' }, { v: 1200, t: '1200' }],
  },
  {
    group: 'data', key: 'console.filterDebugNoise', label: '折叠 DEBUG 噪音', kind: 'switch',
  },
  {
    group: 'data', key: 'time.hours', label: '时间制式', kind: 'radio',
    options: [{ v: 24, t: '24 小时' }, { v: 12, t: '12 小时' }],
  },
  {
    group: 'data', key: 'time.withDate', label: '时间带日期', kind: 'switch',
  },
  { group: 'runtime', key: 'dshWebUrl', label: 'DSH Web URL', kind: 'text' },
];

/* W62 LED 经典色预设：色值真源在 ui/styles.css 的 :root（--led-preset-*），
   插件层只引用变量名、运行时 getComputedStyle 解析，绝不把裸 hex 写进 JS（color-audit 3.2/3.3 硬约束）。 */
const LED_PRESETS = [
  { id: 'ice', label: '冰蓝', varName: '--led-preset-ice' },
  { id: 'amber', label: '琥珀金', varName: '--led-preset-amber' },
  { id: 'jade', label: '翡翠绿', varName: '--led-preset-jade' },
  { id: 'white', label: '星云白', varName: '--led-preset-white' },
  { id: 'red', label: '暗室红', varName: '--led-preset-red' },
];
const LED_HEX_RE = /^(?:|#[0-9a-fA-F]{6})$/;
const LED_COLOR_VARS = [
  '--led', '--led-rgb', '--led-hi', '--led-dim', '--led-track',
  '--text', '--text-dim', '--text-faint',
  '--led-hi-rgb', '--core-rgb', '--led-core',
];

const GROUP_TITLES = {
  data: '数据与刷新',
  runtime: '运行与连接',
  about: '关于',
};

const PLUGIN_ID = 'settings';
const ACTION = 'settings';

/* M3 按钮档位映射（唯一一处）：动作声明 style → m3.css 组件变体类。
 * primary → Filled；warn → Outlined；ghost / danger → Text。
 * 变体类只在 <html data-style="oled"> 下被 m3.css 消费（设置档 m3 → oled 映射见 ./style-map.js）；
 * tui 档为零样式占位，不产生回归。 */
const M3_ACTION_VARIANT = {
  primary: 'm3-btn-filled',
  warn: 'm3-btn-outlined',
  ghost: 'm3-btn-text',
  danger: 'm3-btn-text',
};

/* ---- 声明化按钮与无 <button> 控件 ---- */

/* 渲染器缺失只警告一次；按契约不做老按钮兜底。 */
let actionsWarned = false;

/* 只读/本地动作按钮：span + tool-btn 承载（页内不新建 button 元素）。 */
/* W53：修饰类必须叠加在 .tool-btn 基础类上，不能整类替换（否则按钮退化成裸文本）。 */
function toolButton(ui, text, cls) {
  return ui.el('span', cls ? 'tool-btn ' + cls : 'tool-btn', text);
}

function setBtnText(btn, text) {
  if (!btn) return;
  btn.textContent = String(text);
}

/* span 按钮没有原生 disabled：用 aria-disabled + data-disabled 表达，点击前自查。 */
function setDisabled(node, on) {
  if (!node) return;
  node.dataset.disabled = on ? '1' : '0';
  node.setAttribute('aria-disabled', on ? 'true' : 'false');
  node.style.opacity = on ? '0.45' : '';
  node.style.cursor = on ? 'not-allowed' : '';
}

function isDisabled(node) {
  return !!(node && node.dataset && node.dataset.disabled === '1');
}

/* 单选芯片 / 开关：span 承载 + role + 键盘可达，不再新建 <button>。 */
function pressable(node, role, onPress) {
  if (role) node.setAttribute('role', role);
  node.tabIndex = 0;
  node.addEventListener('click', onPress);
  node.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onPress();
  });
}

/* 写按钮统一出口：声明从清单里 settings 记录的 actions[] 取（后端 manifest 唯一真源）。
   宿主属主就是 settings 时复用宿主 ctx.actions；属主不一致（如帮助页嵌入）时用共享工厂
   建局部实例兜底，tokenPlugin 绑 settings——写门按属主校验，绑别的插件会 token_invalid。
   同一个工厂、同一份声明，不出现第二套按钮实现。 */
function settingsRecord(ctx) {
  const items = pluginItems(ctx);
  return items.find((it) => it && it.id === PLUGIN_ID) || null;
}

function mountActions(ctx, host, handlers) {
  if (!host) return null;
  const record = settingsRecord(ctx);
  const decls = record && Array.isArray(record.actions) ? record.actions : [];

  /* 声明为空（后端校验未通过时会发生）：显式灰态说明，不静默少两个按钮。 */
  if (decls.length === 0) {
    host.replaceChildren();
    const reason = (record && record.error) || '后端未下发写动作声明';
    host.appendChild(ctx.ui.el('div', 'setting-hint', '写动作暂未下发：' + reason));
    return null;
  }

  const hostOwnsSettings = ctx && ctx.actions && typeof ctx.actions.render === 'function'
    && ctx.tokenPlugin === PLUGIN_ID;

  let api;
  if (hostOwnsSettings) {
    api = ctx.actions;
  } else {
    api = createActionsApi(
      {
        ui: ctx.ui,
        api: ctx.api,
        tokenPlugin: PLUGIN_ID,
        tokenFamily: ACTION,
        defaultTimeoutMs: 30_000,
      },
      { getDecls: () => decls },
    );
  }

  let handle = null;
  try {
    handle = api.render(host, { selection: [] });
  } catch (e) {
    if (!actionsWarned) {
      actionsWarned = true;
      console.warn('[settings-panel] 动作内核渲染失败：' + (e && e.message ? e.message : String(e)));
    }
    return null;
  }

  /* M3 变体挂类：声明与渲染返回的 buttons 按同一顺序对齐；映射常量见 M3_ACTION_VARIANT。 */
  if (handle && Array.isArray(handle.buttons)) {
    decls.forEach((decl, i) => {
      const btn = handle.buttons[i];
      const variant = decl && M3_ACTION_VARIANT[decl.style];
      if (btn && variant) btn.classList.add(variant);
    });
  }

  if (handle && typeof handle.onAction === 'function') {
    handle.onAction((a) => {
      /* 工厂事件对象字段为 action（兼容旧形状的 id）；按动作 id 分派到面板 handlers。 */
      const id = typeof a === 'string' ? a : (a && (a.action || a.id)) || '';
      const own = handlers && Object.prototype.hasOwnProperty.call(handlers, id);
      if (!own) return { ok: false, error: 'unknown_action' };
      return handlers[id](handle);
    });
  }
  return handle;
}


/* R-F6：DOM 引用与控件态按页实例隔离——state 挂在 render 返回的 root 上
   （root.__settingsState），update 从 host 取回；不用模块级变量长期持有节点。 */

/* ---- 基础取数与文案 ---- */

function healthInfo(ctx) {
  return (ctx.data && (ctx.data.health || ctx.data.overview)) || {};
}

function pluginItems(ctx) {
  const p = ctx.data && ctx.data.plugins;
  return p && Array.isArray(p.items) ? p.items : [];
}

/* 字段缺失时的明确原因（不许留空白，也不使用「未返回」字样）。 */
const MISSING = '接口未提供该字段';

function timeOf(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return MISSING;
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function eqVal(a, b) { return String(a) === String(b); }
function asBool(v) { return v === true; }

/* ---- 老面板自检 / 看守健康两块只读明细（保留原口径，并入第 3 组） ---- */

function panelText(p) {
  if (!p || typeof p !== 'object') return MISSING;
  const parts = [];
  if (p.port != null) parts.push('端口 ' + p.port);
  if (p.pid != null) parts.push('PID ' + p.pid);
  if (p.uptimeSec != null) parts.push('已运行 ' + p.uptimeSec + 's');
  return parts.join(' · ') || MISSING;
}

function watchdogText(w) {
  if (!w || typeof w !== 'object') return MISSING;
  const parts = [];
  if (w.desired) parts.push('期望 ' + w.desired);
  parts.push('启用 ' + (w.enabled === true ? '是' : w.enabled === false ? '否' : '未知'));
  if (w.restarts != null) parts.push('重启 ' + w.restarts + ' 次');
  if (w.gaveUp === true) parts.push('已放弃');
  return parts.join(' · ') || MISSING;
}

function panelWdText(p) {
  if (!p || typeof p !== 'object') return MISSING;
  const parts = [];
  if (p.desired) parts.push('期望 ' + p.desired);
  parts.push('自动恢复 ' + (p.revives === true ? '是' : p.revives === false ? '否' : '未知'));
  return parts.join(' · ') || MISSING;
}

/* 来源字段：后端兼容形状仍挂老面板 3110 标签；3110 已永久停用，显示层归一为「本面板」，
   不在页面上再带出 3110 地址。 */
function sourceText(src) {
  if (!src || typeof src !== 'string') return MISSING;
  if (/^3110\//.test(src)) return '本面板';
  return src;
}

function bridgeText(b) {
  if (!b || typeof b !== 'object') return MISSING;
  const state = b.state || (b.up === true ? '在线' : b.up === false ? '离线' : '未知');
  const parts = [state];
  if (b.port != null) parts.push('端口 ' + b.port);
  return parts.join(' · ') || MISSING;
}

function upText(o) {
  if (!o || typeof o !== 'object') return MISSING;
  const state = o.up === true ? '在线' : o.up === false ? '离线' : '未知';
  const parts = [state];
  if (o.desired) parts.push('期望 ' + o.desired);
  if (o.port != null) parts.push('端口 ' + o.port);
  if (o.restarts != null) parts.push('重启 ' + o.restarts);
  if (o.lastWhy) parts.push(String(o.lastWhy));
  return parts.join(' · ') || MISSING;
}

/* ---- /api/version 只读读数（缺接口 / 缺字段一律给明确文案，不阻断面板渲染） ---- */

const VER_NOT_CHECKED = '尚未联网检查（仅手动触发，不自动改写本地文件）';

/* 版本接口失败（老服务端 404 / 网络错）统一归一为 null，面板回落到 health.version。 */
function normalizeVersion(raw) {
  if (!raw || typeof raw !== 'object' || raw.ok === false) return null;
  return raw;
}

function appMetaOf(ver) {
  return ver && ver.app && typeof ver.app === 'object' ? ver.app : {};
}

/* 远端检查结果优先级：手动查到的结果（S.remote）> 服务端随版本下发的 remote。 */
function findRemote(ver, S) {
  if (S && S.remote && typeof S.remote === 'object') return S.remote;
  if (ver && ver.remote && typeof ver.remote === 'object') return ver.remote;
  return null;
}

/* 版本号：v0.2.0 · <shortCommit> (<branch>) · <tag>；git 信息不足时回落 health.version。 */
function versionHeadText(ver, h) {
  const fallback = h && h.version != null && String(h.version) !== '' ? String(h.version) : MISSING;
  if (!ver) return fallback;
  const app = appMetaOf(ver);
  const raw = ver.version || app.version || (h && h.version) || '';
  let head = '';
  if (raw != null && String(raw) !== '') head = /^v/i.test(String(raw)) ? String(raw) : 'v' + String(raw);
  const short = ver.shortCommit || app.shortCommit || '';
  const branch = ver.branch || app.branch || '';
  const tag = ver.tag || app.tag || '';
  const parts = [];
  if (head) parts.push(head);
  if (short) parts.push(String(short));
  let text = parts.join(' · ');
  if (branch) text += (text ? ' ' : '') + '(' + String(branch) + ')';
  if (tag && String(tag) !== head) text += (text ? ' · ' : '') + String(tag);
  return text || fallback;
}

/* 代码同步态：磁盘与进程是否同一个提交；needsRestart 时给醒目重启提示。 */
function syncStateText(ver) {
  if (!ver) return MISSING;
  const app = appMetaOf(ver);
  if (ver.needsRestart === true) {
    const run = ver.bootShortCommit || MISSING;
    const disk = app.shortCommit || ver.shortCommit || MISSING;
    return '⚠ 磁盘已更新（运行 ' + run + ' → 磁盘 ' + disk + '），建议重启 3210';
  }
  const short = app.shortCommit || ver.shortCommit || '';
  let text = short ? '进程与磁盘一致 (' + String(short) + ')' : '进程与磁盘一致';
  if (app.dirty === true) text += ' · 工作区有未提交改动';
  return text;
}

/* 桥接仓（qq-bridge）独立于主仓，版本号单独展示。 */
function bridgeVersionText(ver) {
  const b = ver && ver.bridge && typeof ver.bridge === 'object' ? ver.bridge : null;
  if (!b || (!b.shortCommit && !b.branch)) return '未检测到 Git 信息';
  let text = 'qq-bridge · ' + (b.shortCommit ? String(b.shortCommit) : MISSING);
  if (b.branch) text += ' (' + String(b.branch) + ')';
  if (b.dirty === true) text += ' · 有未提交改动';
  return text;
}

/* 远端更新检查：只陈述结果，不在页面里自动改写本地文件。
   checkedAt 是本进程「是否真的联网查过」的唯一凭据：未查过时后端默认 upToDate:true，
   不能据此显示「已同步」。 */
function remoteText(remote) {
  if (!remote || typeof remote !== 'object') return VER_NOT_CHECKED;
  if (remote.error) return '检查失败：' + String(remote.error);
  if (!remote.checkedAt) return VER_NOT_CHECKED;
  const up = remote.upstream ? String(remote.upstream) : '远端';
  if (remote.upToDate === true) {
    return '已与 ' + up + ' 同步（' + String(remote.checkedAt) + '）';
  }
  if (typeof remote.behind === 'number' && remote.behind > 0) {
    const tail = remote.canFastForward === true
      ? '（工作区干净，可执行 git pull --ff-only）'
      : '（存在本地改动或领先提交，请人工合并）';
    return '落后 ' + up + ' ' + remote.behind + ' 个提交' + tail;
  }
  if (typeof remote.ahead === 'number' && remote.ahead > 0) {
    return '领先 ' + up + ' ' + remote.ahead + ' 个提交';
  }
  return VER_NOT_CHECKED;
}

/* 客户端能力协商：桌面端与后续移动端共用同一份能力清单。 */
function capabilityText(ver) {
  const caps = ver && Array.isArray(ver.capabilities)
    ? ver.capabilities.filter((x) => typeof x === 'string' && x)
    : [];
  return caps.length ? caps.join(' · ') : MISSING;
}

/* needsRestart 的醒目提示：挂 is-warn 类，并在本文件内兜一层 warn 色（不依赖外部 CSS 改动）。 */
function applySyncWarn(node, warn) {
  if (!node) return;
  node.classList.toggle('is-warn', warn);
  node.style.color = warn ? 'var(--warn)' : '';
}

/* /api/selfcheck 只回 {ranAt, verdict, items[]}：按 id 从 items 取明细，
   不再从 selfcheck 顶层找 watchdog / panelWatchdog 键（那是 watchdog/health 的口径）。 */
function selfItemById(self, id) {
  const arr = self && Array.isArray(self.items) ? self.items : [];
  return arr.find((i) => i && i.id === id) || null;
}

function itemText(it) {
  if (!it) return MISSING;
  const parts = [];
  if (it.headline) parts.push(String(it.headline));
  if (it.detail) parts.push(String(it.detail));
  return parts.join(' · ') || MISSING;
}

function selfRowsOf(self) {
  return [
    ['面板', itemText(selfItemById(self, 'panel'))],
    ['桥', itemText(selfItemById(self, 'bridge'))],
    ['网关', itemText(selfItemById(self, 'gateway'))],
    ['TTS', itemText(selfItemById(self, 'tts'))],
  ];
}

function hbRowsOf(hb) {
  return [
    ['看守', watchdogText(hb.watchdog)],
    ['面板看守', panelWdText(hb.panelWatchdog)],
    ['时间', timeOf(hb.ts)],
    ['来源', sourceText(hb.source)],
  ];
}

/* ---- dataset 生效（壳层/控制台后续单元读 keepLines / pollMs） ---- */

/* W189-A：纯框发光的真源在壳层（dataset + localStorage 镜像），面板只把「已保存值」透传给宿主。
   宿主句柄缺失（老壳 / 单测环境）时静默跳过，绝不自己写 dataset 造第二份真源。 */
function applyHostWireframeGlow(on) {
  try {
    const host = typeof window !== 'undefined' ? window.__tars : null;
    if (host && typeof host.applyWireframeGlow === 'function') host.applyWireframeGlow(on === true);
  } catch {
    /* 预览失败不影响设置读写主流程 */
  }
}

function applyDatasets(S) {
  if (!S) return;
  const d = document.documentElement.dataset;
  d.motion = String(S.settings['theme.motion'] ?? 'full');
  d.led = S.settings['theme.led'] === true ? 'on' : 'off';
  /* W62：设置页改动立刻作用到运行时变量；空串回 :root 冰蓝。 */
  setPanelLedColor(typeof S.settings['theme.ledColor'] === 'string' ? S.settings['theme.ledColor'] : '');
  d.density = String(S.settings['theme.density'] ?? 'compact');
  applyStyle(S.settings['theme.style']);
  applyTuiFontSize(S.settings['theme.tuiFontSize']);
  /* W189-A：已保存值为准 —— 保存成功、保存失败回滚、关弹窗回滚都会经过这里。 */
  applyHostWireframeGlow(S.settings['theme.wireframeGlow'] === true);
  d.keepLines = String(S.settings['console.keepLines'] ?? 300);
  d.pollMs = String(S.settings['poll.intervalMs'] ?? 5000);
}

/* ---- 控件选中态同步 ---- */

function syncControls(S) {
  if (!S) return;
  for (const item of SETTING_ITEMS) {
    const ref = S.controls[item.key];
    if (!ref) continue;
    const cur = S.settings[item.key];
    if (item.kind === 'text') {
      if (ref.input && ref.input.value !== String(cur ?? '')) ref.input.value = String(cur ?? '');
      if (ref.openBtn) refreshOpenBtn(ref.openBtn, cur);
      continue;
    }
    if (item.kind === 'led-color') {
      if (typeof ref.update === 'function') ref.update(cur);
      continue;
    }
    if (item.kind === 'switch') {
      const on = asBool(cur);
      ref.node.setAttribute('aria-checked', String(on));
      const label = ref.node.querySelector('.label');
      if (label) label.textContent = on ? '开' : '关';
    } else {
      ref.node.querySelectorAll('.opt-btn').forEach((b) => {
        const active = eqVal(b.dataset.value, cur);
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-checked', String(active));
      });
    }
  }
}

function setRadioActive(S, item, next) {
  const ref = S.controls[item.key];
  if (!ref) return;
  ref.node.querySelectorAll('.opt-btn').forEach((b) => {
    const active = eqVal(b.dataset.value, next);
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-checked', String(active));
  });
}

function setSwitchState(sw, on) {
  sw.setAttribute('aria-checked', String(on));
  const label = sw.querySelector('.label');
  if (label) label.textContent = on ? '开' : '关';
}

/* ---- 结果区 ---- */

function showResult(S, ok, payload, blockKey) {
  if (!S) return;
  const el = (S.resultEls && blockKey && S.resultEls[blockKey]) || S.resultEl || null;
  if (!el) return;
  delete el.dataset.busy;
  el.classList.toggle('is-ok', ok === true);
  el.classList.toggle('is-err', ok !== true);
  let text;
  if (ok === true) {
    text = typeof payload === 'string' ? payload : '已保存';
  } else {
    const err = (payload && payload.error) || 'unknown';
    let extra = '';
    if (payload && Array.isArray(payload.allowed) && payload.allowed.length) {
      extra = ' · allowed: ' + payload.allowed.map((x) => String(x)).join(', ');
    }
    text = String(err) + extra;
  }
  el.textContent = text;
}

/* W53：每块一个 .setting-result；按块键取节点，缺省回落到首个块。 */
const BLOCK_OF_KEY = {
  theme: 'appearance',
  poll: 'data',
  console: 'data',
  time: 'data',
  dshWebUrl: 'runtime',
  'alert.ids': 'alert',
};

function blockOfKey(key) {
  const k = String(key || '');
  if (BLOCK_OF_KEY[k]) return BLOCK_OF_KEY[k];
  return BLOCK_OF_KEY[k.split('.')[0]] || 'appearance';
}

function addBlockResult(ui, S, blockEl, key) {
  const node = ui.el('div', 'setting-result');
  blockEl.appendChild(node);
  if (!S.resultEls) S.resultEls = {};
  S.resultEls[key] = node;
  if (!S.resultEl) S.resultEl = node;
  return node;
}

function showBusyStatus(S, blockKey, text) {
  const el = (S && S.resultEls && S.resultEls[blockKey]) || (S && S.resultEl) || null;
  if (!el) return;
  el.classList.remove('is-ok', 'is-err');
  el.dataset.busy = '1';
  el.textContent = String(text);
}

/* W53：busy 统一走这里，所有可写控件按块禁用/提示，不再静默 return。 */
function setBusyState(S, on) {
  S.busy = !!on;
  (S.busyHooks || []).forEach((fn) => { try { fn(!!on); } catch { /* 单个块刷新失败不阻断落盘 */ } });
}

function addBusyHook(S, fn) {
  if (!Array.isArray(S.busyHooks)) S.busyHooks = [];
  S.busyHooks.push(fn);
  try { fn(!!S.busy); } catch { /* 初始化不阻断渲染 */ }
}

/* ---- 写盘：token 流程 + 失败回滚 ---- */

/* 落盘成功后通知壳层重读 /api/settings 并应用外观/时间态；不整页刷新。 */
function notifyShellSettingsChanged() {
  /* W182-A：任何一次写成功都作废 /api/settings 的 SWR 快照，避免重开弹窗读到 30s 内的旧值。 */
  settingsSwr.invalidate('api:settings');
  if (typeof document !== 'undefined') document.dispatchEvent(new Event('tars:settings-changed'));
}

function revertTo(S, item, prev) {
  S.settings[item.key] = prev;
  applyDatasets(S);
  syncControls(S);
}

async function persistKey(ctx, S, item, next, prev) {
  const blockKey = blockOfKey(item.key);
  if (S.busy) {
    showResult(S, false, { error: '保存中，请稍候' }, blockKey);
    revertTo(S, item, prev);
    return { ok: false, error: 'busy' };
  }
  setBusyState(S, true);
  try {
    const tok = await ctx.api.post('/api/tokens', { pluginId: PLUGIN_ID, action: ACTION });
    if (!tok || tok.ok === false || !tok.token) {
      showResult(S, false, tok || { error: 'token_failed' }, blockKey);
      revertTo(S, item, prev);
      return { ok: false, error: 'token_failed' };
    }
    const res = await ctx.api.post('/api/settings', { key: item.key, value: next }, { token: tok.token });
    if (res && res.ok !== false) {
      S.settings[item.key] = next;
      applyDatasets(S);
      syncControls(S);
      notifyShellSettingsChanged();
      showResult(S, true, item.label + ' 已保存', blockKey);
      return { ok: true, key: item.key };
    }
    showResult(S, false, res || { error: 'unknown' }, blockKey);
    revertTo(S, item, prev);
    return res || { ok: false, error: 'unknown' };
  } finally {
    setBusyState(S, false);
  }
}

/* 恢复默认：全组合并成一条声明动作（manifest 的 set-reset），逐键写默认值。 */
async function resetAll(ctx, S) {
  if (S.busy) { showResult(S, false, { error: '保存中，请稍候' }, 'appearance'); return { ok: false, error: 'busy' }; }
  const prev = { ...S.settings };
  const patch = {};
  SETTING_ITEMS.forEach((i) => { patch[i.key] = S.defaults[i.key]; });
  patch['nav.order'] = '';
  patch['nav.hidden'] = '';
  patch['nav.collapsedGroups'] = '';
  patch['nav.rail'] = false;
  patch['nav.groups'] = '';
  setBusyState(S, true);
  try {
    const tok = await ctx.api.post('/api/tokens', { pluginId: PLUGIN_ID, action: ACTION });
    if (!tok || tok.ok === false || !tok.token) {
      showResult(S, false, tok || { error: 'token_failed' }, 'appearance');
      return { ok: false, error: 'token_failed' };
    }
    const res = await ctx.api.post('/api/settings', { settings: patch }, { token: tok.token });
    if (res && res.ok !== false) {
      Object.assign(S.settings, patch);
      applyDatasets(S);
      syncControls(S);
      notifyShellSettingsChanged();
      showResult(S, true, '全部设置已恢复默认', 'appearance');
      return { ok: true, count: SETTING_ITEMS.length };
    }
    showResult(S, false, res || { error: 'unknown' }, 'appearance');
    S.settings = prev;
    applyDatasets(S);
    syncControls(S);
    return res || { ok: false, error: 'unknown' };
  } finally {
    setBusyState(S, false);
  }
}

/* ---- 剪贴板：writeText 优先，回落选中并提示 Ctrl+C ---- */

async function copyText(S, text, btn, fallbackHint) {
  const value = text == null ? '' : String(text);
  try {
    await navigator.clipboard.writeText(value);
    setBtnText(btn, '已复制');
  } catch {
    let ta = S && S.fallbackTa;
    if (!ta || !ta.isConnected) {
      ta = document.createElement('textarea');
      ta.className = 'settings-fallback-ta';
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      if (S) S.fallbackTa = ta;
    }
    ta.value = value;
    ta.focus();
    ta.select();
    setBtnText(btn, fallbackHint || '已全选 · Ctrl+C 复制');
  }
}

function buildDiagnostic(ctx, S) {
  const items = pluginItems(ctx);
  return {
    exportedAt: new Date().toISOString(),
    health: ctx.data.health || null,
    overview: ctx.data.overview || null,
    status: ctx.data.status || null,
    plugins: {
      count: items.length,
      items: items.map((it) => ({ id: it.id, name: it.name, enabled: it.enabled, status: it.status })),
    },
    settings: S ? S.settings : null,
    version: (S && S.version) || null,
  };
}

/* 长文本阈值：行数 > 8 或字符 > 400 才走折叠；短文本内联一行。 */
function shouldFold(text) {
  const t = String(text == null ? '' : text);
  return t.split('\n').length > 8 || t.length > 400;
}

/* 统一代码折叠（原生 details；默认收起，不持久化，各块独立；复制取字符串原文，不带行号）。 */
function buildCodeFold(ui, S, { name, lang, text }) {
  const value = String(text == null ? '' : text);
  const lines = value.split('\n');
  const details = ui.el('details', 'code-fold');
  details.setAttribute('aria-expanded', 'false');

  const summary = ui.el('summary');
  const mark = ui.el('span', 'cf-mark', '[+]');
  const nm = ui.el('span', 'cf-name', name);
  const meta = ui.el('span', 'cf-meta', lines.length + ' 行 · ' + lang);
  summary.appendChild(mark);
  summary.appendChild(nm);
  summary.appendChild(meta);

  const body = ui.el('div', 'cf-body');
  const bar = ui.el('div', 'cf-bar');
  bar.appendChild(ui.el('span', 'cf-lang', lang));
  const copyBtn = toolButton(ui, '复制', 'btn-mini');
  bar.appendChild(copyBtn);

  const code = ui.el('pre', 'cf-code');
  const codeInner = ui.el('code');
  lines.forEach((line, i) => {
    codeInner.appendChild(ui.el('span', 'cf-ln', String(i + 1)));
    codeInner.appendChild(document.createTextNode(line));
    if (i < lines.length - 1) codeInner.appendChild(document.createTextNode('\n'));
  });
  code.appendChild(codeInner);
  body.appendChild(bar);
  body.appendChild(code);
  details.appendChild(summary);
  details.appendChild(body);

  details.addEventListener('toggle', () => {
    const open = details.open;
    details.setAttribute('aria-expanded', String(open));
    mark.textContent = open ? '[-]' : '[+]';
  });

  pressable(copyBtn, null, () => void copyText(S, value, copyBtn, '已全选 · Ctrl+C 复制'));
  return details;
}

/* ---- DOM 构件 ---- */

/* §22 区块构件：返回 { block, body, actBox }；标题反相灯块在左，操作位在右。 */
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
  return { block, body, actBox };
}

/* 只读行：返回 { row, val } 便于 update 就地改文本。 */
function roRow(ui, label, value) {
  const row = ui.el('div', 'setting-row');
  row.appendChild(ui.el('div', 'setting-label', label));
  const val = ui.el('div', 'setting-value', value == null ? MISSING : String(value));
  row.appendChild(val);
  return { row, val };
}

/* 本面板地址：当前实例端口派生，可新标签打开；老面板 3110 已永久停用，不再给地址。 */
function panelAddressRow(ui, port) {
  const row = ui.el('div', 'setting-row');
  row.appendChild(ui.el('div', 'setting-label', '本面板地址'));
  const right = ui.el('div', 'setting-control');
  const host = location.hostname || '127.0.0.1';
  const href = `http://${host}:${port}/`;
  const link = ui.el('a', 'setting-value');
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = href;
  right.appendChild(link);
  row.appendChild(right);
  return { row, link };
}

function hintRow(ui, text) {
  const row = ui.el('div', 'setting-hint-row');
  row.appendChild(ui.el('div', 'setting-hint', text));
  return row;
}

function settingRow(ui, label, controlNode) {
  const row = ui.el('div', 'setting-row');
  row.appendChild(ui.el('div', 'setting-label', label));
  const right = ui.el('div', 'setting-control');
  right.appendChild(controlNode);
  row.appendChild(right);
  return row;
}

/* ---- W62：LED 颜色（预设 + 自定义调色盘） ---- */

function cssVarHex(name) {
  if (typeof document === 'undefined' || !document.documentElement) return '';
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return LED_HEX_RE.test(raw) && raw !== '' ? raw : '';
  } catch {
    return '';
  }
}

function ledPresetHex(preset) {
  return cssVarHex(preset.varName);
}

function canonicalLedColor(v) {
  const raw = typeof v === 'string' ? v.trim() : '';
  if (!LED_HEX_RE.test(raw)) return '';
  const ice = ledPresetHex(LED_PRESETS[0]);
  return ice && raw.toLowerCase() === ice.toLowerCase() ? '' : raw;
}

/* W92：与 ui/app.js 同口径的 LED 色相/文字派生；插件层不写裸 hex，只产出 rgb/rgba。 */
function deriveLedVars(r, g, b) {
  const maxC = Math.max(r, g, b);
  const scale = maxC > 0 ? 255 / maxC : 1;
  const tr = maxC > 0 ? Math.round(r * scale) : 255;
  const tg = maxC > 0 ? Math.round(g * scale) : 255;
  const tb = maxC > 0 ? Math.round(b * scale) : 255;
  const mix = (a, b2, ratio) => Math.round(a * (1 - ratio) + b2 * ratio);
  const rgb = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
  const relLum = (c) => {
    const s = c.map((v) => {
      const n = v / 255;
      return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
  };
  const ratio = (c, bg) => {
    const a = relLum(c), b2 = relLum(bg);
    return (Math.max(a, b2) + 0.05) / (Math.min(a, b2) + 0.05);
  };
  const textBgs = [[7, 9, 10], [11, 13, 15]];
  const lift = (c, min) => {
    let out = c.slice();
    for (let i = 0; i < 80; i++) {
      if (textBgs.every((bg) => ratio(out, bg) >= min)) break;
      out = out.map((v) => mix(v, 255, 0.035));
    }
    return out;
  };
  const text = lift([
    mix(234, tr, 0.22), mix(234, tg, 0.22), mix(234, tb, 0.22),
  ], 10);
  const textDim = lift([
    mix(166, Math.round(tr * 0.78), 0.26), mix(166, Math.round(tg * 0.78), 0.26), mix(166, Math.round(tb * 0.78), 0.26),
  ], 6.5);
  const textFaint = lift([
    mix(128, Math.round(tr * 0.64), 0.26), mix(128, Math.round(tg * 0.64), 0.26), mix(128, Math.round(tb * 0.64), 0.26),
  ], 4.5);
  const hi = [mix(r, 255, 0.38), mix(g, 255, 0.38), mix(b, 255, 0.38)];
  const dim = [mix(r, 7, 0.82), mix(g, 9, 0.82), mix(b, 10, 0.82)];
  const track = [mix(r, 7, 0.62), mix(g, 9, 0.62), mix(b, 10, 0.62)];
  const hiRgb = [mix(r, 255, 0.72), mix(g, 255, 0.72), mix(b, 255, 0.72)];
  const coreRgb = [mix(r, 255, 0.58), mix(g, 255, 0.58), mix(b, 255, 0.58)];
  return {
    ledHi: rgb(hi),
    ledDim: rgb(dim),
    ledTrack: rgb(track),
    text: rgb(text),
    textDim: rgb(textDim),
    textFaint: rgb(textFaint),
    ledHiRgb: `${hiRgb[0]},${hiRgb[1]},${hiRgb[2]}`,
    coreRgb: `${coreRgb[0]},${coreRgb[1]},${coreRgb[2]}`,
    ledCore: `rgba(${coreRgb[0]},${coreRgb[1]},${coreRgb[2]},.90)`,
  };
}

/* 运行时写入：theme.ledColor 为空 → 清内联，回 :root 冰蓝；非空 → 主色 + RGB + 文字三级全部派生。 */
function setPanelLedColor(raw) {
  const v = canonicalLedColor(raw);
  const root = document.documentElement;
  if (!v) {
    LED_COLOR_VARS.forEach((n) => root.style.removeProperty(n));
    return;
  }
  const hex = v.slice(1);
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const vars = deriveLedVars(r, g, b);
  document.documentElement.style.setProperty('--led', v);
  root.style.setProperty('--led-rgb', `${r},${g},${b}`);
  root.style.setProperty('--led-hi', vars.ledHi);
  root.style.setProperty('--led-dim', vars.ledDim);
  root.style.setProperty('--led-track', vars.ledTrack);
  root.style.setProperty('--text', vars.text);
  root.style.setProperty('--text-dim', vars.textDim);
  root.style.setProperty('--text-faint', vars.textFaint);
  root.style.setProperty('--led-hi-rgb', vars.ledHiRgb);
  root.style.setProperty('--core-rgb', vars.coreRgb);
  root.style.setProperty('--led-core', vars.ledCore);
}

function writeLedColorFallback(v) {
  try {
    if (v) localStorage.setItem('theme.ledColor', v);
    else localStorage.removeItem('theme.ledColor');
  } catch { /* 本地降级失败不影响已落盘的服务端真值 */ }
}

function buildLedColor(ctx, S, ui, item, current) {
  const wrap = ui.el('div', 'led-color');
  const presetRow = ui.el('div', 'led-preset-group');
  const presetBtns = LED_PRESETS.map((preset) => {
    const btn = ui.el('span', 'led-preset');
    btn.dataset.preset = preset.id;
    btn.title = preset.label;
    const swatch = ui.el('span', 'led-preset-swatch');
    swatch.style.background = `var(${preset.varName})`;
    btn.appendChild(swatch);
    btn.appendChild(ui.el('span', 'led-preset-label', preset.label));
    btn.setAttribute('role', 'radio');
    presetRow.appendChild(btn);
    return { preset, btn };
  });
  wrap.appendChild(presetRow);

  const customRow = ui.el('div', 'led-color-custom');
  const picker = ui.el('input', 'led-color-picker');
  picker.type = 'color';
  picker.setAttribute('aria-label', '自定义 LED 灯光颜色');
  const currentText = ui.el('div', 'led-color-current');
  const resetBtn = ui.el('span', 'led-color-reset', '恢复默认');
  customRow.appendChild(picker);
  customRow.appendChild(currentText);
  customRow.appendChild(resetBtn);
  wrap.appendChild(customRow);

  const iceHex = ledPresetHex(LED_PRESETS[0]);
  const paint = (raw) => {
    const v = canonicalLedColor(raw);
    setPanelLedColor(v);
    const shown = v || iceHex;
    picker.value = shown;
    currentText.textContent = v ? v.toUpperCase() : `默认 · 冰蓝 (${iceHex.toUpperCase()})`;
    presetBtns.forEach(({ preset, btn }) => {
      const presetHex = ledPresetHex(preset);
      const active = presetHex ? presetHex.toLowerCase() === shown.toLowerCase() : false;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
    });
  };

  const commit = (raw) => {
    const next = canonicalLedColor(raw);
    const prev = S.settings[item.key] ?? '';
    if (eqVal(prev, next)) { paint(next); return; }
    paint(next);
    writeLedColorFallback(next);
    void persistKey(ctx, S, item, next, prev);
  };

  presetBtns.forEach(({ preset, btn }) => {
    pressable(btn, 'radio', () => {
      const hex = ledPresetHex(preset);
      commit(preset.id === 'ice' ? '' : hex);
    });
  });
  picker.addEventListener('input', () => paint(picker.value));
  picker.addEventListener('change', () => commit(picker.value));
  pressable(resetBtn, 'button', () => commit(''));

  paint(typeof current === 'string' ? current : '');
  return { node: wrap, update: paint };
}

function buildRadio(ctx, S, ui, item, current) {
  const group = ui.el('div', 'opt-group');
  group.dataset.key = item.key;
  item.options.forEach((opt) => {
    const b = ui.el('span', 'opt-btn', opt.t);
    b.dataset.value = String(opt.v);
    const active = eqVal(opt.v, current);
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-checked', String(active));
    pressable(b, 'radio', () => {
      const prev = S.settings[item.key];
      if (eqVal(prev, opt.v)) return;
      setRadioActive(S, item, opt.v);
      void persistKey(ctx, S, item, opt.v, prev);
    });
    group.appendChild(b);
  });
  return group;
}

function buildSwitch(ctx, S, ui, item, current) {
  const sw = ui.el('span', 'led-switch');
  const on = asBool(current);
  sw.setAttribute('aria-checked', String(on));
  sw.dataset.key = item.key;
  sw.appendChild(ui.el('span', 'thumb'));
  sw.appendChild(ui.el('span', 'label', on ? '开' : '关'));
  pressable(sw, 'switch', () => {
    const prev = asBool(S.settings[item.key]);
    const next = !prev;
    setSwitchState(sw, next);
    /* W189-A：带 preview 的开关先做 0ms 预览（只在内存生效，不写 localStorage 之外的任何状态）；
       保存失败 revertTo → applyDatasets 会用 prev 把预览撤掉。 */
    if (item.preview === 'wireframeGlow') applyHostWireframeGlow(next);
    void persistKey(ctx, S, item, next, prev);
  });
  return sw;
}

/* 打开按钮：配了带 token 的 URL 才可用；未配置置灰并给原因。不在本页自动抓 token。 */
function refreshOpenBtn(btn, url) {
  const has = typeof url === 'string' && url.trim() !== '';
  setDisabled(btn, !has);
  setBtnText(btn, has ? '打开 dsh web' : '未配置 dsh web URL');
  btn.dataset.url = has ? url.trim() : '';
}

/* ---- 页面排序 / 可见性控制块 ---- */

/* 全量页面条目取自壳层自测句柄（与侧栏同一份全量层）；壳层缺失 → 返回 null，块降级。 */
function shellNavEntries() {
  if (typeof window === 'undefined' || !window.__tars || typeof window.__tars.allEntries !== 'function') return null;
  try {
    const all = (window.__tars.allEntries() || []).map((e) => ({ id: e.id, title: e.title || e.id, sub: e.sub || '' }));
    /* 侧栏可见层 id：与全量差集即外壳抑制项（settings/contract 等已从侧栏移除的页）。
       用户主动隐藏的项不在此层、但在面板本地 hiddenSet 里，不算抑制，需保留在列表供恢复显示。
       抑制口径完全取自外壳句柄，面板不另抄一份抑制清单字面量。 */
    let visibleIds = new Set();
    if (typeof window.__tars.navEntries === 'function') {
      visibleIds = new Set((window.__tars.navEntries() || []).map((e) => e.id));
    }
    return { entries: all, visibleIds };
  } catch {
    return null;
  }
}

function parseNavOrder(raw) {
  if (typeof raw !== 'string' || raw === '') return [];
  return raw.split(',').map((s) => s.trim()).filter((s) => /^[a-z0-9-]{1,32}$/.test(s));
}

/* 拖拽手柄：六点握把（24 视框填充，视觉 24；热区由 .icon-btn 撑到 44×44）。 */
function navHandleSvg() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '24');
  svg.setAttribute('height', '24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'currentColor');
  const dots = [[8, 7], [16, 7], [8, 12], [16, 12], [8, 17], [16, 17]];
  dots.forEach(([cx, cy]) => {
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', String(cx));
    c.setAttribute('cy', String(cy));
    c.setAttribute('r', '1.7');
    svg.appendChild(c);
  });
  return svg;
}

/* ---- Snackbar（M3 反馈出口；成功 / 失败 / Undo 一律走这里，不用模态框） ---- */

function ensureSnackbar(S) {
  if (S.snackbar && S.snackbar.bar && S.snackbar.bar.isConnected) return S.snackbar;
  const bar = document.createElement('div');
  bar.className = 'set-snackbar';
  bar.setAttribute('role', 'status');
  bar.hidden = true;
  const msg = document.createElement('span');
  msg.className = 'set-snackbar-msg';
  const action = document.createElement('span');
  action.className = 'set-snackbar-action';
  action.tabIndex = 0;
  action.setAttribute('role', 'button');
  action.hidden = true;
  bar.appendChild(msg);
  bar.appendChild(action);
  document.body.appendChild(bar);
  S.snackbar = { bar, msg, action, timer: null };
  return S.snackbar;
}

function hideSnackbar(S) {
  if (!S || !S.snackbar) return;
  clearTimeout(S.snackbar.timer);
  S.snackbar.bar.classList.remove('is-show');
  S.snackbar.bar.hidden = true;
}

function showSnackbar(S, message, opts = {}) {
  const sb = ensureSnackbar(S);
  clearTimeout(sb.timer);
  sb.msg.textContent = String(message == null ? '' : message);
  const label = opts.actionLabel || '';
  sb.action.textContent = label;
  sb.action.hidden = !label;
  sb.action.onclick = null;
  sb.action.onkeydown = null;
  if (typeof opts.onAction === 'function') {
    const fire = () => { opts.onAction(); hideSnackbar(S); };
    sb.action.onclick = fire;
    sb.action.onkeydown = (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      fire();
    };
  }
  sb.bar.hidden = false;
  requestAnimationFrame(() => sb.bar.classList.add('is-show'));
  const dur = opts.durationMs == null ? 5000 : opts.durationMs;
  if (dur > 0) sb.timer = setTimeout(() => hideSnackbar(S), dur);
  return sb;
}

/* ---- FLIP 让位动画：DOM 重排前记录各行纵向位置，重排后反向定位再过渡归零 ---- */

function captureTops(listEl) {
  const m = new Map();
  [...listEl.children].forEach((r) => m.set(r, r.getBoundingClientRect().top));
  return m;
}

function animateTops(listEl, before) {
  const rows = [...listEl.children];
  rows.forEach((r) => {
    const prev = before.get(r);
    if (prev == null) return;
    const dy = prev - r.getBoundingClientRect().top;
    if (dy) {
      r.style.transform = `translateY(${dy}px)`;
      r.style.transition = 'none';
    }
  });
  requestAnimationFrame(() => {
    rows.forEach((r) => { r.style.transform = ''; r.style.transition = ''; });
  });
}

/* 导航偏好落盘：先写盘成功才改本地 S.settings 并重渲染；失败回显真实错误，本地态不乐观覆盖。 */
async function persistNav(ctx, S, patch) {
  if (S.busy) { showBusyStatus(S, 'nav', '保存中…'); return { ok: false, error: 'busy' }; }
  setBusyState(S, true);
  try {
    const tok = await ctx.api.post('/api/tokens', { pluginId: PLUGIN_ID, action: ACTION });
    if (!tok || tok.ok === false || !tok.token) {
      showResult(S, false, tok || { error: 'token_failed' }, 'nav');
      return { ok: false, error: 'token_failed' };
    }
    const res = await ctx.api.post('/api/settings', { settings: patch }, { token: tok.token });
    if (res && res.ok !== false) {
      Object.assign(S.settings, patch);
      applyDatasets(S);
      syncControls(S);
      notifyShellSettingsChanged();
      showResult(S, true, '页面顺序 / 可见性已保存', 'nav');
      return { ok: true };
    }
    showResult(S, false, res || { error: 'unknown' }, 'nav');
    return res || { ok: false, error: 'unknown' };
  } finally {
    setBusyState(S, false);
  }
}

function navDisplayIds(entries, orderRaw) {
  const byIdLocal = new Map(entries.map((e) => [e.id, e]));
  const order = parseNavOrder(orderRaw);
  const out = [];
  const seen = new Set();
  order.forEach((id) => {
    if (seen.has(id)) return; // 重复 id 按首次出现保留
    seen.add(id);
    if (byIdLocal.has(id)) out.push(id);
  });
  entries.forEach((e) => { if (!seen.has(e.id)) out.push(e.id); });
  return out;
}

/* 页面分类基线（nav.groups 为空/非法时的默认 5 组）；未知页面兜底到最后组（优先 system）。 */
const BUILTIN_NAV_GROUPS = [
  { id: 'core', title: '总览与日常', ids: ['overview', 'console', 'timeline'] },
  { id: 'agent', title: '智能体与陪伴', ids: ['vivian', 'low-power', 'mood', 'chat', 'see'] },
  { id: 'service', title: '服务接入', ids: ['snowluma', 'archive', 'tts', 'monitor'] },
  { id: 'ops', title: '运维与切换', ids: ['gate', 'guardian', 'bridge', 'handoff', 'anywhere'] },
  { id: 'system', title: '插件与系统', ids: [] },
];
const NAV_ID_RE = /^[a-z0-9-]{1,32}$/;

function cloneNavGroups(list) {
  return list.map((g) => ({ id: g.id, title: g.title, ids: (g.ids || []).slice() }));
}

/** 宽松解析 nav.groups（结构不符回 null；强校验真源在服务端 settings 路由）。 */
function parseNavGroupsRaw(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let arr;
  try { arr = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(arr) || arr.length < 1 || arr.length > 16) return null;
  const groupIds = new Set();
  const pageIds = new Set();
  const out = [];
  for (const g of arr) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) return null;
    const id = typeof g.id === 'string' ? g.id : '';
    if (!NAV_ID_RE.test(id) || groupIds.has(id)) return null;
    groupIds.add(id);
    const title = typeof g.title === 'string' ? g.title.trim() : '';
    if (title.length < 1 || title.length > 24) return null;
    if (/[\u0000-\u001f\u007f]/.test(g.title)) return null;
    if (!Array.isArray(g.ids) || g.ids.length > 64) return null;
    const ids = [];
    for (const pid of g.ids) {
      if (typeof pid !== 'string' || !NAV_ID_RE.test(pid) || pageIds.has(pid)) return null;
      pageIds.add(pid);
      ids.push(pid);
    }
    out.push({ id, title, ids });
  }
  return out;
}

function buildNavControlBlock(ctx, S, ui, root) {
  const navBlock = makeBlock(ui, root, '页面排序与可见性');
  navBlock.block.classList.add('set-nav-block', 'set-block-nav');
  addBlockResult(ui, S, navBlock.block, 'nav');
  const nav = shellNavEntries();
  const hasKey = Object.prototype.hasOwnProperty.call(S.settings, 'nav.order');

  /* 降级：接口未透出排序 / 分组键（旧服务端）或壳层全量条目不可用 → 一行灰字，控件不画。 */
  if (!nav || !Array.isArray(nav.entries) || nav.entries.length === 0 || !hasKey) {
    navBlock.body.appendChild(hintRow(ui, '当前服务端不支持页面排序 / 隐藏 / 分组，控件已禁用。'));
    return;
  }

  const hiddenSet = new Set(parseNavOrder(S.settings['nav.hidden']));
  /* 抑制项 = 全量里既不在侧栏可见层、也不是用户主动隐藏的页；与侧栏同一口径，不抄字面量。 */
  const suppressed = new Set(nav.entries.map((e) => e.id)
    .filter((id) => !nav.visibleIds.has(id) && !hiddenSet.has(id)));
  const entries = nav.entries.filter((e) => !suppressed.has(e.id));

  const byId = new Map(entries.map((e) => [e.id, e]));
  let orderIds = navDisplayIds(entries, S.settings['nav.order']);

  /* 分组状态：nav.groups 非空即用户自定义分组；空/非法回退 5 个内置默认组。 */
  let groupsState = parseNavGroupsRaw(S.settings['nav.groups']) || cloneNavGroups(BUILTIN_NAV_GROUPS);

  function groupIdOf(id) {
    for (const g of groupsState) if (g.ids.includes(id)) return g.id;
    return null;
  }

  /* 页面归属整理：剔除已不存在的页面；未落入任何组的新/未知页面并入兜底组（优先 system / 末组）。 */
  function ensureCoverage() {
    const known = new Set(entries.map((e) => e.id));
    groupsState.forEach((g) => { g.ids = g.ids.filter((id) => known.has(id)); });
    const covered = new Set();
    groupsState.forEach((g) => g.ids.forEach((id) => covered.add(id)));
    entries.forEach((e) => {
      if (covered.has(e.id)) return;
      let idx = groupsState.findIndex((g) => g.id === 'system');
      if (idx < 0) idx = groupsState.length - 1;
      groupsState[idx].ids.push(e.id);
      covered.add(e.id);
    });
  }
  ensureCoverage();

  function bucketsNow() {
    const b = new Map();
    groupsState.forEach((g) => b.set(g.id, []));
    orderIds.forEach((id) => {
      const gid = groupIdOf(id);
      if (gid && b.has(gid)) b.get(gid).push(id);
    });
    return b;
  }

  function flatFromBuckets(b) {
    const out = [];
    groupsState.forEach((g) => { (b.get(g.id) || []).forEach((id) => out.push(id)); });
    return out;
  }

  function syncOrder() {
    orderIds = flatFromBuckets(bucketsNow());
  }

  function groupsJson() {
    const b = bucketsNow();
    return JSON.stringify(groupsState.map((g) => ({ id: g.id, title: g.title, ids: (b.get(g.id) || []).slice() })));
  }

  function patchGroups() {
    syncOrder();
    return { 'nav.groups': groupsJson(), 'nav.order': orderIds.join(','), 'nav.hidden': [...hiddenSet].join(',') };
  }

  const resetBtn = toolButton(ui, '恢复默认', 'reset-btn');
  navBlock.actBox.appendChild(resetBtn);

  /* 自定义分组工具条：输入 + 新建（唯一入口，全部 el(...) 构造）。 */
  const grpBar = ui.el('div', 'nav-grp-toolbar');
  const grpInput = document.createElement('input');
  grpInput.type = 'text';
  grpInput.className = 'nav-grp-input';
  grpInput.maxLength = 24;
  grpInput.placeholder = '新分组名称（1–24 字）';
  const grpAdd = toolButton(ui, '新建分组', 'nav-grp-add');
  grpBar.appendChild(grpInput);
  grpBar.appendChild(grpAdd);
  navBlock.body.appendChild(grpBar);

  const list = ui.el('div', 'set-nav-list');
  navBlock.body.appendChild(list);

  /* W53：busy 时禁用组入口 / 组按钮 / 跨组下拉 / 拖拽柄 / 开关，并给块内状态行提示。 */
  const applyNavBusy = (busy) => {
    grpInput.disabled = !!busy;
    setDisabled(grpAdd, busy);
    list.querySelectorAll('.nav-grp-act').forEach((b) => setDisabled(b, busy || b.dataset.locked === '1'));
    list.querySelectorAll('.nav-grp-select').forEach((s) => {
      s.disabled = !!busy;
      s.setAttribute('aria-disabled', String(!!busy));
    });
    list.querySelectorAll('.set-nav-handle, .set-switch').forEach((n) => n.setAttribute('aria-disabled', String(!!busy)));
  };
  addBusyHook(S, (busy) => {
    applyNavBusy(busy);
    if (busy) showBusyStatus(S, 'nav', '保存中…');
  });

  const titleOf = (id) => { const e = byId.get(id); return e ? e.title : id; };
  const snapshotNow = () => ({
    order: orderIds.slice(),
    hidden: [...hiddenSet],
    collapsedGroups: S.settings['nav.collapsedGroups'] || '',
    rail: S.settings['nav.rail'] === true,
    groupsRaw: S.settings['nav.groups'] || '',
    groups: cloneNavGroups(groupsState),
  });
  const restoreSnapshot = (snap) => {
    orderIds = snap.order.slice();
    hiddenSet.clear();
    snap.hidden.forEach((x) => hiddenSet.add(x));
    groupsState = cloneNavGroups(snap.groups);
  };

  const targetIndexAt = (rowsEl, y) => {
    const rows = [...rowsEl.children];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i].getBoundingClientRect();
      if (y < r.top + r.height / 2) return i;
    }
    return rows.length - 1;
  };

  function moveGroup(gid, delta) {
    if (S.busy) { showBusyStatus(S, 'nav', '保存中…'); return; }
    const idx = groupsState.findIndex((g) => g.id === gid);
    const j = idx + delta;
    if (idx < 0 || j < 0 || j >= groupsState.length) return;
    const snap = snapshotNow();
    const [g] = groupsState.splice(idx, 1);
    groupsState.splice(j, 0, g);
    syncOrder();
    refreshRows();
    void commit(patchGroups(), snap, '已调整分组顺序', '撤销');
  }

  function deleteGroup(gid) {
    if (S.busy || groupsState.length <= 1) return;
    const idx = groupsState.findIndex((g) => g.id === gid);
    if (idx < 0) return;
    const target = groupsState[idx];
    let fallbackIdx = groupsState.findIndex((g) => g.id === 'system' && g.id !== gid);
    if (fallbackIdx < 0) fallbackIdx = idx === 0 ? 1 : 0;
    const fallback = groupsState[fallbackIdx];
    const snap = snapshotNow();
    const known = new Set(entries.map((e) => e.id));
    target.ids.forEach((id) => { if (known.has(id)) fallback.ids.push(id); });
    groupsState.splice(idx, 1);
    ensureCoverage();
    syncOrder();
    refreshRows();
    void commit(patchGroups(), snap, '已删除分组并合并成员', '撤销');
  }

  function addGroup(rawTitle) {
    if (S.busy) { showBusyStatus(S, 'nav', '保存中…'); return; }
    const title = String(rawTitle || '').trim();
    if (title.length < 1 || title.length > 24 || /[\u0000-\u001f\u007f]/.test(title)) {
      showSnackbar(S, '分组名需 1–24 字且不含控制字符', { durationMs: 5000 });
      return;
    }
    if (groupsState.length >= 16) {
      showSnackbar(S, '分组最多 16 组', { durationMs: 5000 });
      return;
    }
    let id = 'g-' + Date.now().toString(36);
    while (groupsState.some((g) => g.id === id)) id += 'x';
    const snap = snapshotNow();
    groupsState.push({ id, title, ids: [] });
    refreshRows();
    void commit(patchGroups(), snap, '已新建分组，可在下方用「移动到分组」把页面切入该组', '撤销');
  }

  function moveToGroup(pageId, gid) {
    if (S.busy) { showBusyStatus(S, 'nav', '保存中…'); return; }
    const from = groupIdOf(pageId);
    if (!from || from === gid) return;
    const target = groupsState.find((g) => g.id === gid);
    if (!target) return;
    const snap = snapshotNow();
    const src = groupsState.find((g) => g.id === from);
    if (src) src.ids = src.ids.filter((id) => id !== pageId);
    target.ids = target.ids.filter((id) => id !== pageId).concat([pageId]);
    syncOrder();
    refreshRows();
    void commit(patchGroups(), snap, '已调整页面分组', '撤销');
  }

  function startRename(gid, headEl, titleEl) {
    if (S.busy) { showBusyStatus(S, 'nav', '保存中…'); return; }
    const g = groupsState.find((x) => x.id === gid);
    if (!g) return;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'nav-grp-rename';
    input.maxLength = 24;
    input.value = g.title;
    headEl.replaceChild(input, titleEl);
    input.focus();
    input.select();
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      if (!save) { refreshRows(); return; }
      const t = input.value.trim();
      if (t.length < 1 || t.length > 24 || /[\u0000-\u001f\u007f]/.test(t)) {
        showSnackbar(S, '分组名需 1–24 字且不含控制字符', { durationMs: 5000 });
        refreshRows();
        return;
      }
      if (t === g.title) { refreshRows(); return; }
      const snap = snapshotNow();
      g.title = t;
      refreshRows();
      void commit(patchGroups(), snap, '已重命名分组', '撤销');
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  const refreshRows = () => {
    list.replaceChildren();
    const buckets = bucketsNow();
    groupsState.forEach((g, gIdx) => {
      const ids = buckets.get(g.id) || [];
      const box = ui.el('div', 'set-nav-group');
      box.dataset.group = g.id;
      const head = ui.el('div', 'set-nav-group-head');
      const titleEl = ui.el('span', 'set-nav-group-title', g.title);
      head.appendChild(titleEl);
      head.appendChild(ui.el('span', 'set-nav-group-count', String(ids.length)));
      const acts = ui.el('div', 'nav-grp-acts');
      const upBtn = toolButton(ui, '上移组', 'nav-grp-act');
      const downBtn = toolButton(ui, '下移组', 'nav-grp-act');
      const renameBtn = toolButton(ui, '重命名', 'nav-grp-act');
      const delBtn = toolButton(ui, '删除分组', 'nav-grp-act');
      setDisabled(delBtn, groupsState.length <= 1);
      delBtn.dataset.locked = groupsState.length <= 1 ? '1' : '0';
      upBtn.dataset.locked = gIdx === 0 ? '1' : '0';
      downBtn.dataset.locked = gIdx === groupsState.length - 1 ? '1' : '0';
      acts.appendChild(upBtn);
      acts.appendChild(downBtn);
      acts.appendChild(renameBtn);
      acts.appendChild(delBtn);
      head.appendChild(acts);
      pressable(upBtn, null, () => moveGroup(g.id, -1));
      pressable(downBtn, null, () => moveGroup(g.id, 1));
      pressable(renameBtn, null, () => startRename(g.id, head, titleEl));
      pressable(delBtn, null, () => { if (!isDisabled(delBtn)) deleteGroup(g.id); });
      box.appendChild(head);

      const rowsEl = ui.el('div', 'set-nav-rows');
      rowsEl.dataset.group = g.id;
      box.appendChild(rowsEl);
      list.appendChild(box);

      ids.forEach((id) => {
        const e = byId.get(id);
        if (!e) return;
        const row = ui.el('div', 'set-nav-row');
        row.dataset.id = id;
        row.dataset.group = g.id;

        const main = ui.el('div', 'set-nav-main');
        main.appendChild(ui.el('span', 'set-nav-title', e.title));
        main.appendChild(ui.el('span', 'set-nav-id', id));

        /* 拖拽手柄：唯一排序起点；44×44 热区，内 24 六点图标。 */
        const handle = ui.el('span', 'icon-btn set-nav-handle');
        handle.tabIndex = 0;
        handle.setAttribute('role', 'button');
        handle.title = '拖拽排序（仅同组内）';
        handle.setAttribute('aria-label', '拖拽排序：' + e.title);
        handle.appendChild(navHandleSvg());

        /* 紧凑跨组下拉：选目标分组即把该页并入目标组末尾并保存。 */
        const sel = document.createElement('select');
        sel.className = 'nav-grp-select';
        sel.title = '移动到分组';
        groupsState.forEach((g2) => {
          const opt = document.createElement('option');
          opt.value = g2.id;
          opt.textContent = g2.title;
          if (g2.id === g.id) opt.selected = true;
          sel.appendChild(opt);
        });
        sel.addEventListener('change', () => moveToGroup(id, sel.value));

        /* 统一 LED 方块拨块开关：开=显示 / 关=隐藏。 */
        const wrap = ui.el('span', 'set-switch-wrap');
        const sw = ui.el('span', 'set-switch');
        const isHidden = hiddenSet.has(id);
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', String(!isHidden));
        sw.title = isHidden ? '当前已隐藏 · 点击恢复显示' : '点击隐藏此页面（直达链接仍可访问）';
        const track = ui.el('span', 'set-switch-track');
        track.appendChild(ui.el('span', 'set-switch-thumb'));
        sw.appendChild(track);
        sw.appendChild(ui.el('span', 'set-switch-label', isHidden ? '隐藏' : '显示'));
        wrap.appendChild(sw);

        row.appendChild(handle);
        row.appendChild(main);
        row.appendChild(sel);
        row.appendChild(wrap);
        rowsEl.appendChild(row);

        bindRow(row, handle, sw, id, rowsEl);
      });
    });
    applyNavBusy(S.busy);
  };

  /* 提交落盘：成功 Snackbar 带 Undo；失败本地回滚 + 错误 Snackbar。沿用 persistNav 既有 token 机制。 */
  const commit = async (patch, snap, message, undoLabel) => {
    const r = await persistNav(ctx, S, patch);
    if (r.ok) {
      showSnackbar(S, message, {
        actionLabel: undoLabel,
        onAction: () => {
          restoreSnapshot(snap);
          refreshRows();
          const undoPatch = {
            'nav.order': orderIds.join(','),
            'nav.hidden': [...hiddenSet].join(','),
            'nav.collapsedGroups': String(snap.collapsedGroups || ''),
            'nav.rail': snap.rail === true,
            'nav.groups': String(snap.groupsRaw || ''),
          };
          void persistNav(ctx, S, undoPatch).then((rr) => {
            if (!rr.ok) showResult(S, false, rr || { error: 'unknown' }, 'nav');
          });
        },
      });
    } else {
      restoreSnapshot(snap);
      refreshRows();
      showSnackbar(S, '保存失败：' + ((r && r.error) || 'unknown'), { durationMs: 6000 });
    }
  };

  const bindRow = (row, handle, sw, id, rowsEl) => {
    const applyBusy = () => {
      const busy = S.busy;
      handle.setAttribute('aria-disabled', String(busy));
      sw.setAttribute('aria-disabled', String(busy));
    };
    applyBusy();

    pressable(sw, 'switch', () => {
      if (sw.getAttribute('aria-disabled') === 'true' || S.busy) return;
      const snap = snapshotNow();
      if (hiddenSet.has(id)) hiddenSet.delete(id); else hiddenSet.add(id);
      refreshRows();
      const patch = { 'nav.order': orderIds.join(','), 'nav.hidden': [...hiddenSet].join(',') };
      const nowHidden = hiddenSet.has(id);
      void commit(patch, snap, (nowHidden ? '已隐藏 ' : '已显示 ') + titleOf(id), '撤销');
    });

    /* 整行主区点击：聚焦 Switch，不触发二次切换。 */
    row.querySelector('.set-nav-main').addEventListener('click', () => {
      sw.focus();
    });

    /* 拖拽：Pointer Events，手柄为唯一拖拽起点；只在同分组内重排（跨组由下拉显式选择）。 */
    handle.addEventListener('pointerdown', (e) => {
      if (handle.getAttribute('aria-disabled') === 'true' || S.busy) return;
      e.preventDefault();
      const snap = snapshotNow();
      const startY = e.clientY;
      const groupId = groupIdOf(id);
      let moved = false;

      const onMove = (ev) => {
        if (!moved && Math.abs(ev.clientY - startY) <= 4) return;
        moved = true;
        row.classList.add('is-dragging');
        const buckets = bucketsNow();
        const arr = buckets.get(groupId) || [];
        const cur = arr.indexOf(id);
        if (cur < 0) return;
        const target = targetIndexAt(rowsEl, ev.clientY);
        if (target == null || target === cur) return;
        const beforeTops = captureTops(rowsEl);
        arr.splice(cur, 1);
        arr.splice(target, 0, id);
        orderIds = flatFromBuckets(buckets);
        rowsEl.insertBefore(row, rowsEl.children[target] || null);
        animateTops(rowsEl, beforeTops);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        row.classList.remove('is-dragging');
        if (moved && orderIds.join(',') !== snap.order.join(',')) {
          const patch = { 'nav.order': orderIds.join(','), 'nav.hidden': [...hiddenSet].join(',') };
          void commit(patch, snap, '已调整页面顺序', '撤销');
        } else {
          restoreSnapshot(snap);
          refreshRows();
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    /* 隐藏键盘能力：Alt+↑/↓ 在同组内移动一行；界面不展示任何提示或控件。 */
    handle.addEventListener('keydown', (e) => {
      if (!(e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown'))) return;
      e.preventDefault();
      if (handle.getAttribute('aria-disabled') === 'true' || S.busy) return;
      const delta = e.key === 'ArrowUp' ? -1 : 1;
      const buckets = bucketsNow();
      const arr = buckets.get(groupIdOf(id)) || [];
      const cur = arr.indexOf(id);
      const j = cur + delta;
      if (cur < 0 || j < 0 || j >= arr.length) return;
      const snap = snapshotNow();
      arr.splice(cur, 1);
      arr.splice(j, 0, id);
      orderIds = flatFromBuckets(buckets);
      refreshRows();
      const patch = { 'nav.order': orderIds.join(','), 'nav.hidden': [...hiddenSet].join(',') };
      void commit(patch, snap, '已调整页面顺序', '撤销');
    });
  };

  pressable(grpAdd, null, () => {
    addGroup(grpInput.value);
    grpInput.value = '';
  });
  grpInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    addGroup(grpInput.value);
    grpInput.value = '';
  });

  pressable(resetBtn, null, () => {
    if (S.busy) { showBusyStatus(S, 'nav', '保存中…'); return; }
    const snap = snapshotNow();
    groupsState = cloneNavGroups(BUILTIN_NAV_GROUPS);
    ensureCoverage();
    orderIds = entries.map((e) => e.id);
    hiddenSet.clear();
    syncOrder();
    refreshRows();
    void commit({ 'nav.order': '', 'nav.hidden': '', 'nav.groups': '', 'nav.collapsedGroups': '', 'nav.rail': false }, snap, '已恢复默认排序与可见性', '撤销');
  });

  refreshRows();
}

/* ---- 告警分类（alert.ids 白名单；空串 = 全部目标参与告警） ---- */

function alertTargets(ctx) {
  const st = ctx.data && ctx.data.status;
  const svcs = st && Array.isArray(st.services) ? st.services : [];
  return svcs.map((s) => ({ id: s.id, label: s.label || s.id, state: s.state })).filter((t) => t.id);
}

function parseAlertIds(raw) {
  if (typeof raw !== 'string' || raw === '') return [];
  return raw.split(',').map((s) => s.trim()).filter((s) => /^[a-z0-9-]{1,32}$/.test(s));
}

/* 保存告警白名单：与 nav.order / nav.hidden 同一套 token + POST /api/settings + 广播口径，不另起机制。 */
async function persistAlert(ctx, S, patch) {
  if (S.busy) return { ok: false, error: 'busy' };
  setBusyState(S, true);
  try {
    const tok = await ctx.api.post('/api/tokens', { pluginId: PLUGIN_ID, action: ACTION });
    if (!tok || tok.ok === false || !tok.token) {
      showResult(S, false, tok || { error: 'token_failed' }, 'alert');
      return { ok: false, error: 'token_failed' };
    }
    const res = await ctx.api.post('/api/settings', { settings: patch }, { token: tok.token });
    if (res && res.ok !== false) {
      Object.assign(S.settings, patch);
      applyDatasets(S);
      syncControls(S);
      notifyShellSettingsChanged();
      showResult(S, true, '告警分类已保存', 'alert');
      return { ok: true };
    }
    showResult(S, false, res || { error: 'unknown' }, 'alert');
    return res || { ok: false, error: 'unknown' };
  } finally {
    setBusyState(S, false);
  }
}

function buildAlertBlock(ctx, S, ui, root) {
  const targets = alertTargets(ctx);
  const alertBlock = makeBlock(ui, root, '告警分类');
  alertBlock.block.classList.add('set-block-alert');
  addBlockResult(ui, S, alertBlock.block, 'alert');

  /* 降级：清单不可用 → 一行灰字，控件不画。 */
  if (targets.length === 0) {
    alertBlock.body.appendChild(hintRow(ui, '当前服务端未返回告警目标清单，分类控件已禁用。'));
    return;
  }

  const whitelist = parseAlertIds(S.settings['alert.ids']);
  /* 空串 = 全部参与；非空 = 仅白名单内参与。 */
  const selected = new Set(whitelist.length === 0 ? targets.map((t) => t.id) : whitelist);
  const byId = new Map(targets.map((t) => [t.id, t]));

  alertBlock.body.appendChild(hintRow(ui, '勾选需要参与告警的目标；全部勾选表示全部参与（保存为空串），未勾选的目标不参与标题 / 侧栏告警。'));

  const list = ui.el('div', 'alertctl-list');
  alertBlock.body.appendChild(list);
  const applyAlertBusy = (busy) => {
    list.querySelectorAll('input[type=checkbox]').forEach((b) => { b.disabled = !!busy; });
  };
  addBusyHook(S, (busy) => {
    applyAlertBusy(busy);
    if (busy) showBusyStatus(S, 'alert', '保存中…');
  });

  /* 组内 ok/warn/bad 计数；按落盘白名单口径统计参与告警的目标。 */
  const summaryText = (groupId) => {
    const sum = groupSummary(groupId, targets, S.settings['alert.ids']);
    const parts = [];
    if (sum.ok) parts.push(sum.ok + ' 正常');
    if (sum.warn) parts.push(sum.warn + ' 降级');
    if (sum.bad) parts.push(sum.bad + ' 异常');
    return parts.length ? parts.join(' · ') : '无目标';
  };

  const rebuild = () => {
    list.replaceChildren();
    ALERT_GROUPS.forEach((g) => {
      const ids = groupTargets(g.id, targets);
      if (ids.length === 0) return;
      const groupBox = ui.el('div', 'alertctl-group');
      const head = ui.el('div', 'alertctl-group-head');
      head.appendChild(ui.el('span', 'alertctl-group-title', g.label));
      head.appendChild(ui.el('span', 'alertctl-summary', summaryText(g.id)));
      groupBox.appendChild(head);

      ids.forEach((id) => {
        const t = byId.get(id);
        if (!t) return;
        const row = ui.el('div', 'alertctl-row');
        row.dataset.id = id;
        const label = ui.el('label', 'alertctl-label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = selected.has(id);
        box.addEventListener('change', () => {
          if (box.checked) selected.add(id); else selected.delete(id);
          commit();
        });
        const name = ui.el('span', 'alertctl-title', t.label);
        const idTag = ui.el('span', 'alertctl-id', id);
        label.appendChild(box);
        label.appendChild(name);
        label.appendChild(idTag);
        row.appendChild(label);
        groupBox.appendChild(row);
      });
      list.appendChild(groupBox);
    });
  };

  /* W53：change 不立即提交——200ms debounce 合并连点；遇 busy 排队等锁释放，失败才回滚。 */
  let alertTimer = null;
  let alertPending = false;
  const flushAlert = () => {
    if (!alertPending) return;
    if (S.busy) { setTimeout(flushAlert, 120); return; }
    alertPending = false;
    const allIds = targets.map((t) => t.id);
    const isAll = allIds.every((id) => selected.has(id));
    const patch = { 'alert.ids': isAll ? '' : allIds.filter((id) => selected.has(id)).join(',') };
    void persistAlert(ctx, S, patch).then((r) => {
      if (r && r.error === 'busy') { alertPending = true; setTimeout(flushAlert, 120); return; }
      if (!r.ok) {
        /* 失败回滚到当前落盘值：白名单空即全勾，否则按白名单重建。 */
        selected.clear();
        const cur = parseAlertIds(S.settings['alert.ids']);
        if (cur.length === 0) targets.forEach((t) => selected.add(t.id));
        else cur.forEach((id) => selected.add(id));
      }
      rebuild();
    });
  };
  const commit = () => {
    alertPending = true;
    if (alertTimer) clearTimeout(alertTimer);
    alertTimer = setTimeout(() => { alertTimer = null; flushAlert(); }, 200);
  };

  rebuild();
}

function buildDshWebRow(ui, item, current) {
  const row = ui.el('div', 'setting-row');
  row.appendChild(ui.el('div', 'setting-label', item.label));
  const right = ui.el('div', 'setting-control');

  const input = ui.el('input', 'tui-filter');
  input.type = 'text';
  input.value = current || '';
  input.placeholder = 'http://127.0.0.1:3220/?token=…';
  input.autocomplete = 'off';
  input.spellcheck = false;

  /* W53：保存只作用于本行 URL；按钮贴输入行，未改动时禁用，避免误以为是全页保存。 */
  let committed = String(current || '').trim();
  const saveBtn = toolButton(ui, '保存', 'tool-input-save');
  const syncSaveState = () => {
    setDisabled(saveBtn, input.value.trim() === committed);
  };
  const setPristine = (v) => {
    committed = String(v || '').trim();
    syncSaveState();
  };
  input.addEventListener('input', syncSaveState);
  syncSaveState();

  const openBtn = toolButton(ui, '打开 dsh web');
  pressable(openBtn, null, () => {
    if (isDisabled(openBtn)) return;
    const url = (openBtn.dataset.url || '').trim();
    if (!url) return;
    window.open(url, '_blank', 'noopener');
  });
  refreshOpenBtn(openBtn, current);

  right.appendChild(input);
  right.appendChild(saveBtn);
  right.appendChild(openBtn);
  row.appendChild(right);
  return { row, input, openBtn, saveBtn, syncSaveState, setPristine };
}

/* 两列只读读数板（替代老 info-table / legacyTable；flex 行，不用 table 元素）。 */
function pairBoard(ui, rows) {
  const wrap = ui.el('div', 'readout-wrap');
  const board = ui.el('div', 'readout');
  rows.forEach(([label, value]) => {
    const row = ui.el('div', 'readout-row');
    const l = ui.el('span', 'ro-label', label);
    l.style.flex = '0 0 160px';
    l.style.minWidth = '0';
    const v = ui.el('span', 'ro-name', value == null ? '—' : String(value));
    row.appendChild(l);
    row.appendChild(v);
    board.appendChild(row);
  });
  wrap.appendChild(board);
  return wrap;
}

function setRowText(row, text) {
  const v = row && row.children ? row.children[1] : null;
  if (v && v.textContent !== text) v.textContent = text;
}

function setVal(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

/* ---- 签名：六键生效值 + 运行信息 + 自检 + 看守健康 ---- */

function signature(settingsRes, self, hb, h, ver, remote) {
  const parts = ['set'];
  const st = (settingsRes && settingsRes.settings) || {};
  SETTING_ITEMS.forEach((i) => parts.push(String(st[i.key])));
  if (h && h.version != null) parts.push(String(h.version));
  parts.push('ver', versionSig(ver, remote));
  if (self && self.ok) {
    parts.push('self:ok', self.caveat || '', ...selfRowsOf(self).map(([, v]) => v));
  } else {
    parts.push('self:off');
  }
  if (hb && hb.ok) {
    parts.push('hb:ok', ...hbRowsOf(hb).map(([, v]) => v));
  } else {
    parts.push('hb:off');
  }
  return parts.join('|');
}

/* 降级结构下按顺序回填 refs（render 正常路径不走这里）。
   块位置按标题定位（服务控制 / 排序 / 告警块数量变化不再让索引错位）；
   aboutVals[0] = 版本号、aboutVals[2] = 插件数 的索引契约保持不变（版本运维行追加在插件数之后）。 */
function blockByTitle(host, title) {
  /* 兼容 W55 分页壳：块不再挂在 host 直下，而是 host > .set-shell > .set-pane-host > .block */
  const blocks = [...host.querySelectorAll('.block')];
  return blocks.find((b) => {
    const t = b.querySelector('.block-title');
    return !!t && t.textContent === title;
  }) || null;
}

function rowValByLabel(block, label) {
  if (!block) return null;
  const labels = [...block.querySelectorAll('.setting-label')];
  const hit = labels.find((n) => n.textContent === label);
  const row = hit && hit.parentElement;
  return row ? row.querySelector('.setting-value') : null;
}

function resolveRefs(host) {
  const rt = blockByTitle(host, GROUP_TITLES.runtime);
  const about = blockByTitle(host, GROUP_TITLES.about);
  if (!rt || !about) return null;
  const rtVals = [...rt.querySelectorAll('.setting-value')];
  const aboutVals = [...about.querySelectorAll('.setting-value')];
  const boards = rt.querySelectorAll('.readout');
  return {
    portVal: rtVals[0] || null,
    panelLink: rtVals[1] || null,
    wdDesired: rtVals[2] || null,
    wdEnabled: rtVals[3] || null,
    wdRestarts: rtVals[4] || null,
    wdTime: rtVals[5] || null,
    caveatEl: rt.querySelector('.selfcheck-caveat'),
    selfBody: boards[0] || null,
    hbBody: boards[1] || null,
    aboutVersion: aboutVals[0] || null,
    aboutPlugins: aboutVals[2] || null,
    verSyncVal: rowValByLabel(about, '代码同步态'),
    bridgeVal: rowValByLabel(about, '桥接仓版本'),
    remoteVal: rowValByLabel(about, '远端更新检查'),
    capVal: rowValByLabel(about, '客户端能力'),
  };
}

function patchSelfcheck(refs, self) {
  const newCaveat = (self && typeof self.caveat === 'string' && self.caveat) ? self.caveat : '';
  if (refs.caveatEl) {
    refs.caveatEl.textContent = newCaveat;
    refs.caveatEl.hidden = !newCaveat;
  }
  if (refs.selfBody) {
    selfRowsOf(self).forEach(([, text], i) => {
      const row = refs.selfBody.children[i];
      if (row) setRowText(row, text);
    });
  }
}

function patchWatchdog(refs, hb) {
  const wd = (hb && hb.watchdog) || {};
  setVal(refs.wdDesired, wd.desired || MISSING);
  setVal(refs.wdEnabled, wd.enabled === true ? '是' : wd.enabled === false ? '否' : '未知');
  setVal(refs.wdRestarts, wd.restarts != null ? String(wd.restarts) : MISSING);
  setVal(refs.wdTime, timeOf(hb && hb.ts));
  if (refs.hbBody) {
    hbRowsOf(hb).forEach(([, text], i) => {
      const row = refs.hbBody.children[i];
      if (row) setRowText(row, text);
    });
  }
}

async function runSelfCheck(ctx, S, btn, refs) {
  if (isDisabled(btn)) return;
  setDisabled(btn, true);
  try {
    const [self, hb] = await Promise.all([
      ctx.api.get('/api/selfcheck'),
      ctx.api.get('/api/watchdog/health'),
    ]);
    patchSelfcheck(refs, self);
    patchWatchdog(refs, hb);
    showResult(S, true, '自检完成 ' + timeOf(Date.now()));
  } finally {
    setDisabled(btn, false);
  }
  void ctx.refresh();
}

/* 版本相关只读行就地刷新：版本号 / 代码同步态 / 桥接仓 / 远端结果 / 客户端能力。 */
function patchVersion(refs, ver, remote, h) {
  setVal(refs.aboutVersion, versionHeadText(ver, h));
  setVal(refs.verSyncVal, syncStateText(ver));
  applySyncWarn(refs.verSyncVal, !!(ver && ver.needsRestart === true));
  setVal(refs.bridgeVal, bridgeVersionText(ver));
  setVal(refs.remoteVal, remoteText(remote));
  setVal(refs.capVal, capabilityText(ver));
}

/* 轮询签名里的版本段：磁盘提交 / 漂移标记 / 桥接仓 / 能力 / 远端结果，任一变化才重绘。 */
function versionSig(ver, remote) {
  const app = appMetaOf(ver);
  const bridge = ver && ver.bridge && typeof ver.bridge === 'object' ? ver.bridge : {};
  const caps = ver && Array.isArray(ver.capabilities) ? ver.capabilities : [];
  const r = remote && typeof remote === 'object' ? remote : {};
  return [
    ver ? String(ver.version || '') : '',
    ver ? String(ver.shortCommit || '') : '',
    ver ? String(ver.branch || '') : '',
    ver ? String(ver.tag || '') : '',
    String(app.shortCommit || ''),
    app.dirty === true ? 'dirty' : '',
    ver && ver.needsRestart === true ? 'restart' : '',
    ver ? String(ver.bootShortCommit || '') : '',
    String(bridge.shortCommit || ''),
    String(bridge.branch || ''),
    bridge.dirty === true ? 'dirty' : '',
    caps.join(','),
    String(r.upstream || ''),
    r.upToDate === true ? 'up' : '',
    r.behind == null ? '' : String(r.behind),
    r.ahead == null ? '' : String(r.ahead),
    String(r.error || ''),
    String(r.checkedAt || ''),
  ].join('|');
}

async function runVersionCheck(ctx, S, btn, refs, h) {
  if (!S || S.versionChecking || isDisabled(btn)) return;
  S.versionChecking = true;
  setDisabled(btn, true);
  setBtnText(btn, '检查中…');
  try {
    const tok = await ctx.api.post('/api/tokens', { pluginId: PLUGIN_ID, action: ACTION });
    if (!tok || tok.ok === false || !tok.token) {
      showResult(S, false, tok || { error: 'token_failed' });
      return;
    }
    const res = await ctx.api.post('/api/version/check', {}, { token: tok.token, timeoutMs: 30_000 });
    if (!res || res.ok === false) {
      showResult(S, false, res || { error: 'unknown' });
      return;
    }
    /* 远端结果以本次手动检查为准（update 不覆盖）；顺带重取版本，刷新同步态与桥接仓。 */
    const remote = (res.remote && typeof res.remote === 'object') ? res.remote : res;
    S.remote = remote;
    const fresh = normalizeVersion(await ctx.api.get('/api/version').catch(() => null));
    if (fresh) S.version = fresh;
    patchVersion(refs, S.version, S.remote, h);
    /* fetch 失败由后端放在 remote.error 里（HTTP 仍是 200）：结果区按失败口径提示。 */
    if (remote && remote.error) showResult(S, false, { error: remote.error });
    else showResult(S, true, '更新检查完成 ' + timeOf(Date.now()));
  } finally {
    S.versionChecking = false;
    setDisabled(btn, false);
    setBtnText(btn, '检查更新');
  }
}

export async function renderSettingsPanel(ctx, host, opts) {
  const ui = ctx.ui;
  const root = host || ui.el('div', 'blocks');

  /* 清理上一轮回落复制框（按类名摘除，不持模块级引用） */
  document.querySelectorAll('textarea.settings-fallback-ta').forEach((t) => t.remove());

  /* W58：桌面软件式设置壳 —— 左侧 196px 分类栏（顶部小标题 + 底部引导），
     右侧内容区顶部只放当前分类大标题 / 说明 / 关闭按钮；不再套一层全宽顶栏。 */
  const SET_TABS = [
    { key: 'service', title: '服务控制', cls: 'set-block-service', desc: '启动与停止受控服务，查看守护与自检状态。' },
    { key: 'appearance', title: '外观', cls: 'set-block-appearance', desc: '主题、配色与动效偏好，改动即时生效。' },
    { key: 'nav', title: '页面与分组', cls: 'set-block-nav', desc: '侧栏排序、可见性与自定义分组。' },
    { key: 'alert', title: '告警分类', cls: 'set-block-alert', desc: '选择需要出现在告警栏的分类。' },
    { key: 'data', title: '数据与刷新', cls: 'set-block-data', desc: '轮询频率与数据保留策略。' },
    { key: 'runtime', title: '运行与连接', cls: 'set-block-runtime', desc: '桥接地址、宿主与连接诊断。' },
    { key: 'about', title: '关于', cls: 'set-block-about', desc: '版本、代码同步态与诊断导出。' },
  ];
  const wantTab = opts && typeof opts.initialTab === 'string' ? opts.initialTab : 'appearance';
  const initialTab = SET_TABS.some((t) => t.key === wantTab) ? wantTab : 'appearance';
  const shell = ui.el('div', 'set-shell');
  const rail = ui.el('div', 'set-nav-rail');
  const railTitle = ui.el('div', 'set-nav-title', '设置');
  const tabs = ui.el('div', 'set-nav-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', '设置分类');
  const content = ui.el('div', 'set-content');
  const contentHead = ui.el('div', 'set-content-head');
  const heading = ui.el('h2', 'set-content-title', SET_TABS.find((t) => t.key === initialTab).title);
  heading.id = 'set-content-title';
  const desc = ui.el('p', 'set-content-desc', SET_TABS.find((t) => t.key === initialTab).desc);
  const closeBtn = ui.el('button', 'set-content-close', '×');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', '关闭设置');
  closeBtn.title = '关闭设置（Esc）';
  if (opts && typeof opts.onClose === 'function') {
    closeBtn.addEventListener('click', () => opts.onClose());
  } else {
    closeBtn.hidden = true;
  }
  contentHead.appendChild(heading);
  contentHead.appendChild(desc);
  contentHead.appendChild(closeBtn);
  const paneHost = ui.el('div', 'set-pane-host');
  content.appendChild(contentHead);
  content.appendChild(paneHost);

  rail.appendChild(railTitle);
  rail.appendChild(tabs);
  const railFoot = ui.el('div', 'set-nav-foot');
  const helpBtn = ui.el('button', 'set-nav-help', '引导与契约');
  helpBtn.type = 'button';
  helpBtn.title = '打开引导与契约';
  helpBtn.appendChild(ui.el('span', 'set-nav-help-hint', '教程 · 约定 · 安全边界'));
  helpBtn.addEventListener('click', () => {
    if (opts && typeof opts.onHelp === 'function') opts.onHelp();
    else if (typeof location !== 'undefined') location.hash = '#help';
  });
  railFoot.appendChild(helpBtn);
  rail.appendChild(railFoot);
  shell.appendChild(rail);
  shell.appendChild(content);
  root.appendChild(shell);
  const pane = paneHost;

  /* W182-A：固定双栏壳在同步段就挂好（左栏页签此刻已可点，宽度/高度不随后续取数变化）；
     右栏留固定占位，只有取数真的慢过 150ms 才出骨架，避免「先空白后整块弹出」的跳动。 */
  shell.classList.add('settings-modal-shell');
  rail.classList.add('settings-modal-nav');
  content.classList.add('settings-modal-content');
  const abortSignal = opts && opts.signal ? opts.signal : null;
  const isAborted = () => !!(abortSignal && abortSignal.aborted);
  let skeletonEl = null;
  const skeletonTimer = setTimeout(() => {
    if (isAborted() || !pane.isConnected) return;
    if (pane.querySelector('.settings-skeleton-stack')) return;
    skeletonEl = buildSettingsSkeleton(document, 6);
    if (skeletonEl) pane.appendChild(skeletonEl);
  }, SKELETON_DELAY_MS);
  const dropSkeleton = () => {
    clearTimeout(skeletonTimer);
    if (skeletonEl && skeletonEl.parentElement) skeletonEl.remove();
    skeletonEl = null;
  };

  const tabButtons = [];
  SET_TABS.forEach((t) => {
    const btn = ui.el('button', 'set-nav-tab');
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('data-set-tab', t.key);
    btn.setAttribute('aria-selected', t.key === initialTab ? 'true' : 'false');
    btn.textContent = t.title;
    btn.addEventListener('click', () => activateSettingsTab(t.key));
    tabs.appendChild(btn);
    tabButtons.push(btn);
  });
  function activateSettingsTab(key) {
    const meta = SET_TABS.find((t) => t.key === key) || SET_TABS[0];
    heading.textContent = meta.title;
    desc.textContent = meta.desc;
    tabButtons.forEach((b) => {
      const on = b.getAttribute('data-set-tab') === key;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.classList.toggle('is-tab-active', on);
    });
    pane.querySelectorAll(':scope > .block').forEach((b) => {
      const match = SET_TABS.some((t) => t.key === key && b.classList.contains(t.cls));
      b.hidden = !match;
      b.classList.toggle('is-tab-active', match);
    });
  }

    /* 1. 设置生效值 + 默认 + 枚举（免 token）；走 30s SWR：重开弹窗直接吃缓存 */
    const settingsRes = await loadSettingsWithSwr(
      'api:settings',
      ({ signal }) => ctx.api.get('/api/settings', { signal }),
      { signal: abortSignal },
    );
    const S = {
      settings: (settingsRes && settingsRes.settings) || {},
      defaults: (settingsRes && settingsRes.defaults) || {},
      enums: (settingsRes && settingsRes.enums) || {},
      controls: {},
      resultEl: null,
      resultEls: {},
      busyHooks: [],
      fallbackTa: null,
      busy: false,
      version: null,
      remote: null,
      versionChecking: false,
    };
    const state = { S, refs: {}, sig: '' };
    root.__settingsState = state;
    applyDatasets(S);

    /* 2. 只读数据源（同样 30s SWR；版本接口缺失只回落 null，不阻塞渲染） */
    const [self, hb, rawVer] = await Promise.all([
      loadSettingsWithSwr('api:selfcheck', ({ signal }) => ctx.api.get('/api/selfcheck', { signal }), { signal: abortSignal }),
      loadSettingsWithSwr('api:watchdog-health', ({ signal }) => ctx.api.get('/api/watchdog/health', { signal }), { signal: abortSignal }),
      loadSettingsWithSwr('api:version', ({ signal }) => ctx.api.get('/api/version', { signal }), { signal: abortSignal }).catch(() => null),
    ]);
    /* 弹窗已被关掉（或又开了新的）时，这一轮构建直接作废，不往旧节点上写。 */
    if (isAborted()) {
      dropSkeleton();
      return { closeBtn, update: async () => {} };
    }
    /* 数据齐了：先摘骨架再落真实块，右栏高度不变。 */
    dropSkeleton();
    const ver = normalizeVersion(rawVer);
    S.version = ver;
    const h = healthInfo(ctx);
    const items = pluginItems(ctx);

    const refs = state.refs;

    /* ---- 块 0：服务控制（受控四服务 + 只读四行，共用 renderer，挂在右侧内容区） ---- */
    buildServiceControlBlock(ctx, pane);
    const svcBlock = pane.lastElementChild;
    if (svcBlock) {
      svcBlock.classList.add('set-block-service');
      addBlockResult(ui, S, svcBlock, 'service');
    }

    /* ---- 块 1：外观（外观块结果节点同时作为全局面板回执缺省槽） ---- */
    const appBlock = makeBlock(ui, pane, GROUP_TITLES.appearance);
    appBlock.block.classList.add('set-block-appearance');
    S.resultEl = addBlockResult(ui, S, appBlock.block, 'appearance');

    /* 字体：白名单无对应键 → 只读展示，不落盘、不伪造开关 */
    const fontRow = roRow(ui, '字体', '由服务端字体路由决定 · DIN 本体 / 系统回退');
    appBlock.body.appendChild(fontRow.row);

    const styleItem = SETTING_ITEMS.find((i) => i.key === 'theme.style');
    const styleGroup = buildRadio(ctx, S, ui, styleItem, S.settings[styleItem.key]);
    appBlock.body.appendChild(settingRow(ui, styleItem.label, styleGroup));
    S.controls[styleItem.key] = { kind: 'radio', node: styleGroup };

    /* W189-A：纯框发光开关（紧邻界面风格下方）。说明文字走 .setting-hint 纯文本，零 innerHTML。 */
    const wireItem = SETTING_ITEMS.find((i) => i.key === 'theme.wireframeGlow');
    const wireSw = buildSwitch(ctx, S, ui, wireItem, S.settings[wireItem.key]);
    appBlock.body.appendChild(settingRow(ui, wireItem.label, wireSw));
    appBlock.body.appendChild(ui.el('div', 'setting-hint', wireItem.desc));
    S.controls[wireItem.key] = { kind: 'switch', node: wireSw };

    const motionItem = SETTING_ITEMS.find((i) => i.key === 'theme.motion');
    const motionGroup = buildRadio(ctx, S, ui, motionItem, S.settings[motionItem.key]);
    appBlock.body.appendChild(settingRow(ui, motionItem.label, motionGroup));
    S.controls[motionItem.key] = { kind: 'radio', node: motionGroup };

    const ledItem = SETTING_ITEMS.find((i) => i.key === 'theme.led');
    const ledSw = buildSwitch(ctx, S, ui, ledItem, S.settings[ledItem.key]);
    appBlock.body.appendChild(settingRow(ui, ledItem.label, ledSw));
    S.controls[ledItem.key] = { kind: 'switch', node: ledSw };

    const ledColorItem = SETTING_ITEMS.find((i) => i.key === 'theme.ledColor');
    const ledColorCtl = buildLedColor(ctx, S, ui, ledColorItem, S.settings[ledColorItem.key]);
    appBlock.body.appendChild(settingRow(ui, ledColorItem.label, ledColorCtl.node));
    S.controls[ledColorItem.key] = { kind: 'led-color', node: ledColorCtl.node, update: ledColorCtl.update };

    const densityItem = SETTING_ITEMS.find((i) => i.key === 'theme.density');
    const densityGroup = buildRadio(ctx, S, ui, densityItem, S.settings[densityItem.key]);
    appBlock.body.appendChild(settingRow(ui, densityItem.label, densityGroup));
    S.controls[densityItem.key] = { kind: 'radio', node: densityGroup };

    const tuiSizeItem = SETTING_ITEMS.find((i) => i.key === 'theme.tuiFontSize');
    const tuiSizeGroup = buildRadio(ctx, S, ui, tuiSizeItem, S.settings[tuiSizeItem.key]);
    appBlock.body.appendChild(settingRow(ui, tuiSizeItem.label, tuiSizeGroup));
    S.controls[tuiSizeItem.key] = { kind: 'radio', node: tuiSizeGroup };

    /* ---- 块 1.5：页面排序与可见性（外观之后、数据与刷新之前） ---- */
    buildNavControlBlock(ctx, S, ui, pane);

    /* ---- 块 1.6：告警分类（alert.ids 白名单，空串 = 全部参与） ---- */
    buildAlertBlock(ctx, S, ui, pane);

    /* ---- 块 2：数据与刷新 ---- */
    const dataBlock = makeBlock(ui, pane, GROUP_TITLES.data);
    dataBlock.block.classList.add('set-block-data');
    addBlockResult(ui, S, dataBlock.block, 'data');

    const pollItem = SETTING_ITEMS.find((i) => i.key === 'poll.intervalMs');
    const pollGroup = buildRadio(ctx, S, ui, pollItem, S.settings[pollItem.key]);
    dataBlock.body.appendChild(settingRow(ui, pollItem.label, pollGroup));
    S.controls[pollItem.key] = { kind: 'radio', node: pollGroup };

    const keepItem = SETTING_ITEMS.find((i) => i.key === 'console.keepLines');
    const keepGroup = buildRadio(ctx, S, ui, keepItem, S.settings[keepItem.key]);
    dataBlock.body.appendChild(settingRow(ui, keepItem.label, keepGroup));
    S.controls[keepItem.key] = { kind: 'radio', node: keepGroup };

    const noiseItem = SETTING_ITEMS.find((i) => i.key === 'console.filterDebugNoise');
    const noiseSw = buildSwitch(ctx, S, ui, noiseItem, S.settings[noiseItem.key] ?? true);
    dataBlock.body.appendChild(settingRow(ui, noiseItem.label, noiseSw));
    S.controls[noiseItem.key] = { kind: 'switch', node: noiseSw };

    const hoursItem = SETTING_ITEMS.find((i) => i.key === 'time.hours');
    const hoursGroup = buildRadio(ctx, S, ui, hoursItem, S.settings[hoursItem.key]);
    dataBlock.body.appendChild(settingRow(ui, hoursItem.label, hoursGroup));
    S.controls[hoursItem.key] = { kind: 'radio', node: hoursGroup };

    const withDateItem = SETTING_ITEMS.find((i) => i.key === 'time.withDate');
    const withDateSw = buildSwitch(ctx, S, ui, withDateItem, S.settings[withDateItem.key]);
    dataBlock.body.appendChild(settingRow(ui, withDateItem.label, withDateSw));
    S.controls[withDateItem.key] = { kind: 'switch', node: withDateSw };
    const dataSub = ui.el('div', 'block-sub', '打开后时间显示为 11-15 19:20:14。');
    dataBlock.block.appendChild(dataSub);

    /* ---- 块 3：运行与连接 ---- */
    /* 写按钮宿主：声明动作由 ctx.actions.render 挂进来（保存 dsh web URL / 恢复默认）。 */
    const actHost = ui.el('span');
    actHost.style.display = 'inline-flex';
    actHost.style.alignItems = 'center';
    const selfBtn = toolButton(ui, '立即自检');
    const rtBlock = makeBlock(ui, pane, GROUP_TITLES.runtime, { actions: [actHost, selfBtn] });
    rtBlock.block.classList.add('set-block-runtime');
    addBlockResult(ui, S, rtBlock.block, 'runtime');

    const portRow = roRow(ui, '服务端口', location.port || (h.port != null ? String(h.port) : MISSING));
    rtBlock.body.appendChild(portRow.row);
    refs.portVal = portRow.val;

    const panelRow = panelAddressRow(ui, location.port || (h.port != null ? String(h.port) : MISSING));
    rtBlock.body.appendChild(panelRow.row);
    refs.panelLink = panelRow.link;
    rtBlock.body.appendChild(hintRow(ui, '老面板（3110）已停用，功能已并入本面板。'));

    const dshItem = SETTING_ITEMS.find((i) => i.key === 'dshWebUrl');
    const dshRow = buildDshWebRow(ui, dshItem, S.settings[dshItem.key]);
    rtBlock.body.appendChild(dshRow.row);
    S.controls[dshItem.key] = { kind: 'text', input: dshRow.input, openBtn: dshRow.openBtn, saveBtn: dshRow.saveBtn };
    rtBlock.body.appendChild(hintRow(ui, '粘贴当前 DSH 运行面（默认 3220）带 token 的 URL；改完点本行右侧「保存」——它只保存这一行 URL。本页不自动抓取 token，只落 runtime/settings.json。'));

    /* 本行保存：只提交 DSH URL；成功后把输入值记为干净基线并禁用按钮。 */
    const saveDshUrl = async () => {
      if (S.busy) { showBusyStatus(S, 'runtime', '保存中…'); return { ok: false, error: 'busy' }; }
      const prev = S.settings[dshItem.key];
      const next = dshRow.input.value.trim();
      const r = await persistKey(ctx, S, dshItem, next, prev);
      if (r && r.ok) dshRow.setPristine(next);
      return r;
    };
    pressable(dshRow.saveBtn, null, () => { if (!isDisabled(dshRow.saveBtn)) void saveDshUrl(); });

    /* 声明动作挂载：头部的 set-save 隐藏（同一动作已下移到输入行），set-reset 保留为唯一全局破坏性动作。 */
    const mountedActs = mountActions(ctx, actHost, {
      'set-save': async (handle) => {
        if (typeof handle.setBusy === 'function') handle.setBusy('set-save');
        try {
          return await saveDshUrl();
        } finally {
          if (typeof handle.setBusy === 'function') handle.setBusy(null);
        }
      },
      'set-reset': async (handle) => {
        if (typeof handle.setBusy === 'function') handle.setBusy('set-reset');
        try {
          return await resetAll(ctx, S);
        } finally {
          if (typeof handle.setBusy === 'function') handle.setBusy(null);
        }
      },
    });
    if (mountedActs && Array.isArray(mountedActs.buttons)) {
      mountedActs.buttons.forEach((b) => { if (b.textContent.trim() === '保存') b.hidden = true; });
    }

    const wd = (hb && hb.watchdog) || {};
    const wdDesired = roRow(ui, '期望态', wd.desired || MISSING);
    rtBlock.body.appendChild(wdDesired.row); refs.wdDesired = wdDesired.val;
    const wdEnabled = roRow(ui, '启用', wd.enabled === true ? '是' : wd.enabled === false ? '否' : '未知');
    rtBlock.body.appendChild(wdEnabled.row); refs.wdEnabled = wdEnabled.val;
    const wdRestarts = roRow(ui, '重启次数', wd.restarts != null ? String(wd.restarts) : MISSING);
    rtBlock.body.appendChild(wdRestarts.row); refs.wdRestarts = wdRestarts.val;
    const wdTime = roRow(ui, '最近自检时间', timeOf(hb && hb.ts));
    rtBlock.body.appendChild(wdTime.row); refs.wdTime = wdTime.val;

    pressable(selfBtn, null, () => void runSelfCheck(ctx, S, selfBtn, refs));

    /* 自检明细（老面板 /api/health 代理，含 caveat） */
    refs.caveatEl = ui.el('div', 'selfcheck-caveat setting-hint');
    refs.caveatEl.textContent = (self && typeof self.caveat === 'string' && self.caveat) ? self.caveat : '';
    refs.caveatEl.hidden = !refs.caveatEl.textContent;
    rtBlock.body.appendChild(refs.caveatEl);
    const selfWrap = pairBoard(ui, selfRowsOf(self));
    refs.selfBody = selfWrap.querySelector('.readout');
    rtBlock.body.appendChild(selfWrap);

    /* 看守健康 */
    const hbWrap = pairBoard(ui, hbRowsOf(hb));
    refs.hbBody = hbWrap.querySelector('.readout');
    rtBlock.body.appendChild(hbWrap);

    /* ---- 块 4：关于 ---- */
    const aboutBlock = makeBlock(ui, pane, GROUP_TITLES.about);
    aboutBlock.block.classList.add('set-block-about');
    addBlockResult(ui, S, aboutBlock.block, 'about');

    const versionRow = roRow(ui, '版本号', versionHeadText(ver, h));
    aboutBlock.body.appendChild(versionRow.row); refs.aboutVersion = versionRow.val;
    aboutBlock.body.appendChild(roRow(ui, '契约版本', 'v1.1').row);
    const pluginsRow = roRow(ui, '插件数', String(items.length));
    aboutBlock.body.appendChild(pluginsRow.row); refs.aboutPlugins = pluginsRow.val;

    /* 版本运维只读行：严格追加在「插件数」之后，aboutVals[0] / aboutVals[2] 索引不变。 */
    const verSyncRow = roRow(ui, '代码同步态', syncStateText(ver));
    aboutBlock.body.appendChild(verSyncRow.row);
    refs.verSyncVal = verSyncRow.val;
    applySyncWarn(refs.verSyncVal, !!(ver && ver.needsRestart === true));

    const bridgeRow = roRow(ui, '桥接仓版本', bridgeVersionText(ver));
    aboutBlock.body.appendChild(bridgeRow.row);
    refs.bridgeVal = bridgeRow.val;

    const remoteRow = ui.el('div', 'setting-row');
    remoteRow.appendChild(ui.el('div', 'setting-label', '远端更新检查'));
    const remoteRight = ui.el('div', 'setting-control');
    const remoteVal = ui.el('div', 'setting-value', remoteText(findRemote(ver, S)));
    remoteRight.appendChild(remoteVal);
    const checkBtn = toolButton(ui, '检查更新');
    remoteRight.appendChild(checkBtn);
    remoteRow.appendChild(remoteRight);
    aboutBlock.body.appendChild(remoteRow);
    refs.remoteVal = remoteVal;
    pressable(checkBtn, null, () => void runVersionCheck(ctx, S, checkBtn, refs, h));

    const capRow = roRow(ui, '客户端能力', capabilityText(ver));
    aboutBlock.body.appendChild(capRow.row);
    refs.capVal = capRow.val;
    aboutBlock.body.appendChild(roRow(ui, '仓库路径', './（仓库根 · 相对进程工作目录）').row);
    aboutBlock.body.appendChild(roRow(ui, '日志目录', 'runtime/').row);

    const logRow = ui.el('div', 'setting-row');
    logRow.appendChild(ui.el('div', 'setting-label', '打开日志文件'));
    const logRight = ui.el('div', 'setting-control');
    logRight.appendChild(ui.el('div', 'setting-value', 'runtime/plugin.log'));
    const logCopy = toolButton(ui, '复制路径');
    pressable(logCopy, null, () => void copyText(S, 'runtime/plugin.log', logCopy));
    logRight.appendChild(logCopy);
    logRow.appendChild(logRight);
    aboutBlock.body.appendChild(logRow);

    const diagRow = ui.el('div', 'setting-row');
    diagRow.appendChild(ui.el('div', 'setting-label', '导出诊断'));
    const diagRight = ui.el('div', 'setting-control');
    const diagBtn = toolButton(ui, '生成诊断');
    const diagFoldWrap = ui.el('div', 'diag-folds');
    pressable(diagBtn, null, () => {
      const diag = buildDiagnostic(ctx, S);
      const text = JSON.stringify(diag, null, 2);
      diagFoldWrap.replaceChildren();
      if (shouldFold(text)) {
        diagFoldWrap.appendChild(buildCodeFold(ui, S, { name: 'diagnostics.json', lang: 'JSON', text }));
      } else {
        diagFoldWrap.appendChild(ui.el('div', 'setting-value', text));
      }
    });
    diagRight.appendChild(diagBtn);
    diagRow.appendChild(diagRight);
    aboutBlock.body.appendChild(diagRow);
    aboutBlock.body.appendChild(diagFoldWrap);

    /* 分页落位：所有块都建好后再统一切换，保证默认页签里的控件已存在 */
    activateSettingsTab(initialTab);

    state.sig = signature(settingsRes, self, hb, h, ver, findRemote(ver, S));

  /* 生命周期句柄：update 只就地改只读数据块文本，不增删节点、不触发整页刷新回调。 */
  const panelRoot = root;
  return {
    closeBtn,
    /* W189-A：关弹窗（未保存）时由宿主调一次 —— 按已保存值把预览态撤干净，不落盘、不留痕。 */
    previewRevert() {
      try {
        applyDatasets(S);
        syncControls(S);
      } catch {
        /* 面板节点可能已摘除：忽略即可，壳层下一轮轮询仍会回读已保存值 */
      }
    },
    async update(ctx, hostArg) {
    const host = hostArg || panelRoot;
    if (!host || !(host instanceof Element)) return;
    const st = host.__settingsState;
    const S = st && st.S;
    const refs = (st && st.refs) || resolveRefs(host);
    if (!refs) return;
    const [self, hb, rawVer] = await Promise.all([
      ctx.api.get('/api/selfcheck'),
      ctx.api.get('/api/watchdog/health'),
      ctx.api.get('/api/version').catch(() => null),
    ]);
    const settingsRes = await ctx.api.get('/api/settings');
    const h = healthInfo(ctx);
    const ver = normalizeVersion(rawVer);
    const sig = signature(settingsRes, self, hb, h, ver, findRemote(ver, S));
    if (st && st.sig === sig) return;
    if (st) st.sig = sig;

    /* 轮询回读设置：与本地不一致才落 dataset + 控件，不重建区块 */
    if (S && settingsRes && settingsRes.settings) {
      let changed = false;
      for (const k of Object.keys(settingsRes.settings)) {
        if (!eqVal(S.settings[k], settingsRes.settings[k])) {
          S.settings[k] = settingsRes.settings[k];
          changed = true;
        }
      }
      if (changed) { applyDatasets(S); syncControls(S); }
    }

    const panelPort = location.port || (h.port != null ? String(h.port) : MISSING);
    setVal(refs.portVal, panelPort);
    if (refs.panelLink) {
      const href = `http://${location.hostname || '127.0.0.1'}:${panelPort}/`;
      refs.panelLink.href = href;
      refs.panelLink.textContent = href;
    }
    patchWatchdog(refs, hb);
    patchSelfcheck(refs, self);
    /* 版本接口偶发失败时保留上次读数，不用 null 覆盖已有展示。 */
    const shownVer = ver || (S && S.version) || null;
    if (S && ver) S.version = ver;
    patchVersion(refs, shownVer, findRemote(shownVer, S), h);
    setVal(refs.aboutPlugins, String(pluginItems(ctx).length));
    },
  };
}
