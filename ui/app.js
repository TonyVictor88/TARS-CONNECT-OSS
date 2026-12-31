/**
 * TARS-CONNECT(rewrite) · 前端公共层（插件化 · 动态加载页面）
 *
 * 新增一页 = 在 plugins/<id>/ui.js 导出默认入口（接收 ctx，返回 Element），并在 MODULES
 * 补一条元数据；不要改 index.html 与 styles.css 的骨架类；页面取数只用 ctx.api.get。
 *
 * 架构（契约 v1 §6 / 施工图 §3）：
 *  - MODULES 只存元数据（id/title/sub/icon/stage/featureIds），页面体在 plugins/<id>/ui.js；
 *  - 公共层负责路由、导航、状态带、轮询与 ctx 注入；ui.js 入口只产出 DOM 片段；
 *  - 取数只在公共层 refresh() 内发生（Promise.allSettled 并发五个只读接口，5 秒一轮）；
 *  - 页面要重绘调 ctx.refresh()，要改副标题调 ctx.setSub(...)，模块内部不发网络请求。
 */

'use strict';

import { createActionsApi } from '/plugins/_shared/actions.js';
import { renderSettingsPanel } from '/plugins/_shared/settings-panel.js';
import { NAV_GROUP_OF, groupSummary } from '/plugins/_shared/alert-group.js';
import { applyStyle, applyTuiFontSize } from '/plugins/_shared/style-map.js';
import { respectReducedMotion, spring, createDriver, attachCursor } from '/motion.js?v=20261117b';
import { initGlobalTarsSelects } from '/tars-select.js?v=20261226c';

const ENDPOINTS = {
  overview: '/api/overview',
  features: '/api/features',
  status: '/api/status',
  health: '/api/health',
  plugins: '/api/plugins',
  watchdog: '/api/watchdog/health',
  handoff: '/api/handoff',
};

/* ---- W103-2 SuperAgent 徽章 · 角色分组模型矩阵（外壳层） ----
   编排代理接口路径唯一真源：面板取数与全部写操作从这里拼，不在多处重复硬编码 URL。
   路由尚未挂载 / 桥未起时，前端按 404/405/503 与网络失败优雅降级：徽章灰态、面板空态，
   不弹错误框、不阻塞页面；写操作失败只在面板内给状态提示。 */
const ORCH = {
  readiness: '/api/bridge/orchestrator/readiness',
  groups: '/api/bridge/orchestrator/role-groups',
  models: '/api/bridge/orchestrator/models',
  model: (groupId) => '/api/bridge/orchestrator/role-groups/' + encodeURIComponent(groupId) + '/model',
  assign: '/api/bridge/orchestrator/role-groups/assign',
  upsert: '/api/bridge/orchestrator/role-groups/upsert',
  remove: (groupId) => '/api/bridge/orchestrator/role-groups/' + encodeURIComponent(groupId),
};

/* 桥侧斜杠命令唯一真源（qq-bridge runOwnerSlashCommand 命令表）。
   面板入口只从这里取命令模板，禁止在按钮回调里手拼命令字符串。
   注意：活跃 Worker 数量当前没有任何接口暴露，徽章上的 Worker 计数恒为「—」，
   不允许编造数字；待 DSH 在线且后端透出子代理计数后再接入真实值。 */
const SLASH_COMMANDS = {
  groups: { label: '/groups', hint: '列出全部角色分组', build: () => '/groups' },
  tickets: { label: '/tickets', hint: '工单状态（Team 模式下无独立工单）', build: () => '/tickets' },
  assign: { label: '/assign', hint: '把指定房间归入目标分组', build: (p) => '/assign ' + p.memberKey + ' ' + p.groupId },
  model: { label: '/model', hint: '为指定分组设置模型', build: (p) => '/model ' + p.groupId + ' ' + p.model },
  reset: { label: '/reset', hint: '只清当前房间上下文，主脑不受影响', build: () => '/reset' },
  resetMaster: { label: '/reset master', hint: '重建唯一主脑（重后果，需二次确认）', build: () => '/reset master' },
};
const SVG_NS = 'http://www.w3.org/2000/svg';
/* 轮询间隔：默认回落 5000ms；真实值启动时与每轮 refresh 从 /api/settings 读回。
   0 = 关闭自动刷新（保留手动刷新按钮）；非法/缺失/读失败回落 5000 并在状态栏给原因小字。 */
const POLL_FALLBACK_MS = 5000;
let pollIntervalMs = POLL_FALLBACK_MS;
let pollTimer = null;
let pollPaused = false;
let pollHint = '';
/* 时间显示态：来自 /api/settings 的 time.hours(24|12) 与 time.withDate(bool)；默认 24h 不带日期。 */
let TIME_HOURS = 24;
let TIME_WITH_DATE = false;
const API_TIMEOUT_MS = 8000;

/* 图标词表：W85 起按 24×24 栅格绘制（局部实心块/圆点作负空间）；坐标 0.5 对齐，
   主轮廓 1.85 圆头描边。legacy iconSvg 仍保留 16×16 兼容签名供 W50 契约读取，
   侧栏实际渲染统一走 sideiconSvg（18px 展开 / 20px Rail）。
   grid=刻度表 · terminal=屏幕 · clock=时间轴 · layers=雪 · monitor=仪表 · archive=档案盒
   shield=闸门 · heart=波形 · eye=菱形框 · swap=桥 · gear=设置 · puzzle=拼图 · braces=花括号 */
const ICONS = {
  /* W85：24×24 符号化图标表。每键仍是数组（W50 契约），元素可为 path 字符串或结构化片段：
     { d, fill:true, opacity } / { type:'circle'|'rect'|'line', ... }；渲染统一走 sideiconSvg，
     只用 createElementNS，不拼 DOM 字符串。实心块用作负空间/仪表衬底，主轮廓保持强识别度。 */
  grid: ['M3 3 H21 V21 H3 Z', 'M3 9 H21', 'M3 15 H21', 'M9 3 V21', 'M15 3 V21'],
  terminal: [
    'M3 4 H21 V20 H3 Z',
    'M6 8 L9 11 L6 14',
    'M12 15 H17',
    { d: 'M3 4 H21 V7 H3 Z', fill: true, opacity: 0.16 },
  ],
  clock: [
    'M12 3 C7 3 3 7 3 12 C3 17 7 21 12 21 C17 21 21 17 21 12 C21 7 17 3 12 3 Z',
    'M12 7 V12 H16',
    'M12 12 L15 15',
    { type: 'circle', cx: 12, cy: 12, r: 1.2, fill: true, opacity: 0.9 },
  ],
  layers: [
    'M12 3 L21 8 L12 13 L3 8 Z',
    'M3 12 L12 17 L21 12',
    'M3 16 L12 21 L21 16',
    { d: 'M12 3 L21 8 L12 13 L3 8 Z', fill: true, opacity: 0.14 },
  ],
  monitor: [
    { d: 'M3 4 H21 V18 H3 Z M6 7 V15 H18 V7 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M8 10 H16 V12 H8 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M8 19.5 H16 V21 H8 Z', fill: true, fillRule: 'evenodd' },
  ],
  archive: [
    { d: 'M3 3 H21 V21 H3 Z M6 6 V9 H18 V6 Z M6 11 V14 H18 V11 Z M6 16 V18 H12 V16 Z', fill: true, fillRule: 'evenodd' },
  ],
  entity: [
    { d: 'M5 3 H19 L21 5 V19 L19 21 H5 L3 19 V5 Z M6 6 V18 H18 V6 Z', fill: true, fillRule: 'evenodd' },
    { type: 'circle', cx: 12, cy: 10, r: 2.35, fill: true, opacity: 1 },
    { d: 'M8 17.5 L9.3 13.7 H14.7 L16 17.5 Z', fill: true, fillRule: 'evenodd' },
  ],
  knowledge: [
    { d: 'M2.5 5 H9.5 L11.3 6.6 V20 L9.5 18.8 H2.5 Z M4.8 8.4 H9 V10.1 H4.8 Z M4.8 11.9 H9 V13.6 H4.8 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M21.5 5 H14.5 L12.7 6.6 V20 L14.5 18.8 H21.5 Z M15 8.4 H19.2 V10.1 H15 Z M15 11.9 H19.2 V13.6 H15 Z', fill: true, fillRule: 'evenodd' },
  ],
  shield: [
    'M12 3 L20 6 V12 C20 17 16 19 12 21 C8 19 4 17 4 12 V6 Z',
    'M12 7 V17',
    { type: 'circle', cx: 12, cy: 12, r: 1.4, fill: true, opacity: 0.9 },
  ],
  heart: [
    'M12 21 C9 18 3 15 3 10 C3 6 7 4 10 7 L12 9 L14 7 C17 4 21 6 21 10 C21 15 15 18 12 21 Z',
    'M5 11 H9 L11 8 L13 14 L15 11 H19',
  ],
  eye: [
    'M2 12 C5 7 9 5 12 5 C15 5 19 7 22 12 C19 17 15 19 12 19 C9 19 5 17 2 12 Z',
    { type: 'circle', cx: 12, cy: 12, r: 2.2, fill: true, opacity: 0.9 },
  ],
  swap: ['M3 8 H16', 'M13 5 L16 8 L13 11', 'M21 16 H8', 'M11 13 L8 16 L11 19'],
  gear: [
    'M12 3 L15 4.5 L18 6 V10 L20 12 L18 14 V18 L15 19.5 L12 21 L9 19.5 L6 18 V14 L4 12 L6 10 V6 Z',
    'M12 8 V16',
    { type: 'circle', cx: 12, cy: 12, r: 2.4, fill: true, opacity: 0.22 },
  ],
  puzzle: [
    'M4 5 H11 V11 H4 Z',
    'M14 13 H21 V19 H14 Z',
    'M7 11 V14',
    'M7 14 H14',
    'M16 8 V5',
    'M18 8 V5',
    { d: 'M4 5 H11 V11 H4 Z', fill: true, opacity: 0.14 },
  ],
  braces: ['M7 4 H4 V20 H7', 'M17 4 H20 V20 H17', 'M8 8 H16', 'M8 12 H16', 'M8 16 H13'],
  tag: [
    { d: 'M3 5 A2 2 0 0 1 5 3 H11.5 L20.6 12.1 A1.8 1.8 0 0 1 20.6 14.7 L14.7 20.6 A1.8 1.8 0 0 1 12.1 20.6 L3 11.5 Z M7.5 6 A1.5 1.5 0 1 0 7.5 9 A1.5 1.5 0 1 0 7.5 6 Z', fill: true, fillRule: 'evenodd' },
  ],

  /* —— W87 钦点几何：19 枚模块/壳图标全部实心 + evenodd —— */
  overview: [
    { d: 'M3 3 H9 V9 H3 Z M11 3 H21 V9 H11 Z M3 11 H13 V21 H3 Z M15 11 H21 V16 H15 Z M15 18 H21 V21 H15 Z', fill: true, fillRule: 'evenodd' },
  ],
  console: [
    { d: 'M5 3 H19 L21 5 V19 L19 21 H5 L3 19 V5 Z M7 7.5 L11.5 12 L7 16.5 L8.8 18.2 L15 12 L8.8 5.8 Z M13 16 H18 V18 H13 Z', fill: true, fillRule: 'evenodd' },
  ],
  timeline: [
    { d: 'M12 2 A10 10 0 1 0 22 12 H18.5 A6.5 6.5 0 1 1 12 5.5 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M11 6 H13 V12.8 L17 15.2 L16 17 L11 13.8 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M16 3 H21 V8 H18.5 V5.5 H16 Z', fill: true, fillRule: 'evenodd' },
  ],
  vivian: [
    'M12 2 L20 6 V12 L16 21 H8 L4 12 V6 Z',
    'M12 7 L16 12 L12 17 L8 12 Z',
    { d: 'M12 7 L16 12 L12 17 L8 12 Z', fill: true, opacity: 0.18 },
  ],
  'low-power': [
    { d: 'M2 6 H18 V18 H2 Z M11 8 L6.5 13 H10 L9 17 L14.5 11.5 H11 Z M19.5 9 H22 V15 H19.5 Z', fill: true, fillRule: 'evenodd' },
  ],
  snowluma: [
    { d: 'M12 2 L21 12 L12 22 L3 12 Z M12 6.5 L7.5 12 L12 17.5 L16.5 12 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M12 9.5 L14.5 12 L12 14.5 L9.5 12 Z', fill: true, fillRule: 'evenodd' },
  ],
  mood: [
    { d: 'M12 2 L22 12 L12 22 L2 12 Z M6.5 12 H9.5 L11 8.5 L13 15.5 L14.5 11 H17.5 V13 H15.5 L13 18.5 L11 11.5 L10 13.5 H6.5 Z', fill: true, fillRule: 'evenodd' },
  ],
  chat: [
    { d: 'M3 4 H19 L21 6 V15 H9 L4 20 V15 H3 Z M6.5 8.5 H17.5 V10.5 H6.5 Z', fill: true, fillRule: 'evenodd' },
  ],
  see: [
    { d: 'M12 3 A9 9 0 1 0 21 12 H18 A6 6 0 1 1 12 6 Z M12 8.5 A3.5 3.5 0 1 0 15.5 12 A3.5 3.5 0 0 0 12 8.5 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M16 3 H21 V8 H19 V5 H16 Z', fill: true, fillRule: 'evenodd' },
  ],
  gate: [
    { d: 'M3 3 H9.5 V21 H3 Z M14.5 3 H21 V21 H14.5 Z M10.5 7 H13.5 V10 H10.5 Z M10.5 14 H13.5 V17 H10.5 Z', fill: true, fillRule: 'evenodd' },
  ],
  tts: [
    { d: 'M3 10 H5.5 V14 H3 Z M7 6 H9.5 V18 H7 Z M11 3 H13.5 V21 H11 Z M15 7 H17.5 V17 H15 Z M19 9.5 H21.5 V14.5 H19 Z', fill: true, fillRule: 'evenodd' },
  ],
  guardian: [
    { d: 'M12 2 L21 5.5 V12 C21 17.2 16.8 20.2 12 22 C7.2 20.2 3 17.2 3 12 V5.5 Z M10.8 15.8 L7.2 12.2 L8.7 10.7 L10.8 12.8 L15.8 7.8 L17.3 9.3 Z', fill: true, fillRule: 'evenodd' },
  ],
  bridge: [
    { d: 'M2 4 H22 V9 H17 V20 H13 V9 H11 V20 H7 V9 H2 Z', fill: true, fillRule: 'evenodd' },
  ],
  handoff: [
    { d: 'M3 6 H16 L13 3 H17 L21 7.5 L17 12 H13 L16 9 H3 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M21 15 H8 L11 12 H7 L3 16.5 L7 21 H11 L8 18 H21 Z', fill: true, fillRule: 'evenodd' },
  ],
  anywhere: [
    { d: 'M3 4 H13 V14 H3 Z M6 7 H10 V11 H6 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M15 10 H21 V20 H11 V16 H15 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M16 4 H20 V8 H16 Z', fill: true, fillRule: 'evenodd' },
  ],
  plugins: [
    { d: 'M3 3 H9 V9 H3 Z M11 3 H17 V9 H11 Z M3 11 H9 V17 H3 Z M11 11 H21 V21 H11 Z M14 14 V18 H18 V14 Z', fill: true, fillRule: 'evenodd' },
  ],
  contract: [
    'M7 3 H5 V21 H7',
    'M17 3 H19 V21 H17',
    'M9 9 H15',
    'M9 13 H15',
    'M9 17 H13',
  ],
  dsh: [
    /* W87-D：CONTROL 倒三角机框 + 镂空通道 + 核心方核；全直线，无圆形靶盘。 */
    { d: 'M2 3 H22 L12 21 Z M7.5 6 L12 14 L16.5 6 Z', fill: true, fillRule: 'evenodd' },
    { d: 'M10.5 7.5 H13.5 V10.5 H10.5 Z', fill: true, fillRule: 'evenodd' },
  ],
  settings: [
    'M4 7 H20',
    'M4 12 H20',
    'M4 17 H20',
    { type: 'circle', cx: 8, cy: 7, r: 2.2, fill: true, opacity: 0.9 },
    { type: 'circle', cx: 16, cy: 12, r: 2.2, fill: true, opacity: 0.9 },
    { type: 'circle', cx: 10, cy: 17, r: 2.2, fill: true, opacity: 0.9 },
  ],
  help: [
    { d: 'M5 3 H19 L21 5 V19 L19 21 H5 L3 19 V5 Z M11 15.5 H13 V17.5 H11 Z M11 13.5 C11 11.2 13.5 10.8 13.5 9.2 C13.5 8.3 12.8 7.7 11.9 7.7 C11 7.7 10.3 8.3 10.2 9.3 H8.2 C8.4 7.3 9.9 6 12 6 C14.2 6 15.7 7.2 15.7 9.1 C15.7 11.4 13 12 13 13.5 Z', fill: true, fillRule: 'evenodd' },
  ],
  /* —— 收拢箭头：W50 旧 16px 契约键保留；sideiconSvg 对 rail/chevron 使用 24px 专用几何 —— */
  rail: ['M2.5 2.5 V13.5', 'M13 8 H5.5', 'M9 4.5 L5.5 8 L9 11.5'],
  chevron: ['M4.5 6 L8 9.5 L11.5 6'],
};

/* W85 收起按钮 / 分组箭头的 24px 专用几何（与 W50 的 legacy ICONS.rail 契约解耦） */
const RAIL_24 = ['M3 3 V21', 'M21 12 H7', 'M12 6.5 L6 12 L12 17.5'];
const CHEVRON_24 = ['M6 9 L12 15 L18 9'];

/* 运行态 */

const state = {
  raw: { overview: null, features: null, status: null, health: null, plugins: null, watchdog: null, handoff: null },
  plugins: null,
  current: null,
  subOverride: null,
  helpOpen: false,
  bootHidden: false,
  pageRoot: null,
  pageEmpty: false,
  hubSection: null,
  emptyRepairAt: 0,
  statusbar: null,
  ops: null,
  opsLast: null,
  helpMenu: null,
  helpSection: null,
};

/* 侧栏自定义排序 / 隐藏偏好（落盘走 /api/settings 的 nav.order / nav.hidden，逗号分隔 id 列表）。
   available=false = 接口不可用或旧服务端未透出这两个键：侧栏按现状全量渲染，不假装支持。 */
const navPrefs = { available: true, order: '', hidden: '', collapsedGroups: new Set(), rail: false, serverBacked: true, customGroups: null };

/* 折叠分组 / 收拢侧栏的 localStorage 降级键（设置接口缺键或不可用时是真源） */
const NAV_RAIL_LS_KEY = 'tars.nav.rail';
const NAV_COLLAPSED_LS_KEY = 'tars.nav.collapsedGroups';
const NAV_GROUPS_LS_KEY = 'tars.nav.groups';

function navLocalStorage() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

function readNavLocalRail() {
  const ls = navLocalStorage();
  if (!ls) return false;
  try { return ls.getItem(NAV_RAIL_LS_KEY) === 'true'; } catch { return false; }
}

function readNavLocalGroups() {
  const ls = navLocalStorage();
  if (!ls) return [];
  try { return splitNavIds(ls.getItem(NAV_COLLAPSED_LS_KEY) || ''); } catch { return []; }
}

/* 本地即时落盘：隐私模式 / 配额满时静默失败（内存态仍生效） */
function writeNavLocal(rail, groups) {
  const ls = navLocalStorage();
  if (!ls) return;
  try {
    ls.setItem(NAV_RAIL_LS_KEY, rail ? 'true' : 'false');
    ls.setItem(NAV_COLLAPSED_LS_KEY, groups.join(','));
  } catch { /* 忽略：本地写失败不影响界面 */ }
}

/* 自定义分组（nav.groups）：合法形态 [{id,title,ids:[...]}]，其余一律判非法返回 null。
   组 id 唯一、组数 ≤ 16、ids 全为合法 id 片段，任何不合法都不落进界面。 */
function parseCustomGroups(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    if (raw.trim() === '') return null;
    try { data = JSON.parse(raw); } catch { return null; }
  }
  if (!Array.isArray(data) || data.length === 0 || data.length > 16) return null;
  const out = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') return null;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!/^[a-z0-9-]{1,32}$/.test(id)) return null;
    if (out.some((g) => g.id === id)) return null;
    const ids = Array.isArray(item.ids) ? item.ids.filter((x) => typeof x === 'string' && /^[a-z0-9-]{1,32}$/.test(x)) : [];
    const title = typeof item.title === 'string' && item.title.trim() !== '' ? item.title.trim().slice(0, 24) : id;
    out.push({ id, title, ids });
  }
  return out.length ? out : null;
}

function readNavLocalGroupsDef() {
  const ls = navLocalStorage();
  if (!ls) return null;
  try { return parseCustomGroups(ls.getItem(NAV_GROUPS_LS_KEY) || ''); } catch { return null; }
}

/* 服务端分组定义镜像到本地：设置接口缺键 / 离线时仍能沿用同一套分组 */
function writeNavGroupsDef(groups) {
  const ls = navLocalStorage();
  if (!ls) return;
  try {
    if (Array.isArray(groups) && groups.length) ls.setItem(NAV_GROUPS_LS_KEY, JSON.stringify(groups));
    else ls.removeItem(NAV_GROUPS_LS_KEY);
  } catch { /* 忽略：本地写失败不影响界面 */ }
}

/* 引导与设置：侧栏不再单列「设置 / 插件契约」，两项收口到帮助页；帮助页真身插件 id 仍为
   contract（manifest / 路由 / ui.js 缓存不动）。hash 别名在 resolveHash 一处收口：
   #contract → #help；#settings → #help/settings；#help/<section> 子路径原样透传给页面自解析。 */
const HELP_MODULE_ID = 'contract';
const HELP_HASH_PREFIX = 'help';
const HELP_SECTIONS = ['quick', 'gate', 'schema', 'install', 'settings'];
/* 不在侧栏渲染、但保留全量层路由直达的模块 id（导航移除项与 Hub 子页；偏好串里残留同样静默忽略）。 */
const NAV_SUPPRESSED = new Set([
  'settings', 'contract',
  'console', 'guardian', 'monitor',
  'anywhere', 'wd-tagger',
  'entity', 'knowledge',
  'snowluma', 'bridge', 'handoff',
  'low-power', 'mood', 'timeline',
  'marketplace', 'satellite',
]);

/* Hub 家族映射：将 28 插件收拢为 9 个主入口，子页通过页内 .hub-subtabs 动态挂载原插件 ui.js（零删改、零断链）。 */
const HUB_FAMILIES = {
  archive: [
    { id: 'archive', label: '槽位与快照' },
    { id: 'entity', label: '人物卡与基线' },
    { id: 'knowledge', label: '知识库与梗本' },
    { id: 'archive/memory', moduleId: 'archive', virtualSection: 'memory', label: '记忆与覆盖' },
  ],
  overview: [
    { id: 'overview', label: '总览大盘' },
    { id: 'console', label: '控制台日志' },
    { id: 'guardian', label: '看守守护' },
    { id: 'monitor', label: '运行监看' },
  ],
  see: [
    { id: 'see', label: '浮窗与陪看' },
    { id: 'anywhere', label: '远程手机' },
    { id: 'wd-tagger', label: 'WD 图签器' },
  ],
  vivian: [
    { id: 'vivian', label: 'DSH 运行面' },
    { id: 'snowluma', label: 'SnowLuma' },
    { id: 'bridge', label: '桥切换' },
    { id: 'handoff', label: '双端切换' },
  ],
  gate: [
    { id: 'gate', label: '动作闸与熔断' },
    { id: 'low-power', label: '态势感知' },
    { id: 'mood', label: '情绪统计' },
    { id: 'timeline', label: '事件时间线' },
  ],
  plugins: [
    { id: 'plugins', label: '已装插件' },
    { id: 'marketplace', label: '插件市场' },
  ],
};

const HUB_PARENT_OF = {};
Object.keys(HUB_FAMILIES).forEach((parentId) => {
  HUB_FAMILIES[parentId].forEach((tab) => {
    if (!tab.virtualSection && tab.id !== parentId) {
      HUB_PARENT_OF[tab.id] = parentId;
    }
  });
});

function hubParentId(id) {
  return (id && HUB_PARENT_OF[id]) || id || '';
}

function hubFamilyFor(id) {
  const parent = hubParentId(id);
  return (parent && HUB_FAMILIES[parent]) ? { parentId: parent, tabs: HUB_FAMILIES[parent] } : null;
}

/* ---- 侧栏分类唯一真源：grouped nav 的排序、标题与折叠粒度都从这里取 ----
   5 分类固定顺序输出；内置模块显式映射（注册表外的新插件回落 system）；
   帮助真身 HELP_MODULE_ID(contract) 不入分类，仍走 .side-foot 帮助入口。 */
const NAV_CATEGORIES = [
  { id: 'daily', title: '日常' },
  { id: 'foundation', title: '实体底座' },
  { id: 'adapters', title: '大脑与接入' },
  { id: 'system', title: '治理与系统' },
];
const NAV_CATEGORY_OF = {
  overview: 'daily', chat: 'daily', see: 'daily', 'low-power': 'daily',
  entity: 'foundation', archive: 'foundation', knowledge: 'foundation',
  vivian: 'adapters', tts: 'adapters', mood: 'adapters', 'wd-tagger': 'adapters',
  snowluma: 'adapters', anywhere: 'adapters', bridge: 'adapters', handoff: 'adapters',
  gate: 'system', plugins: 'system', marketplace: 'system', settings: 'system',
  contract: 'system', guardian: 'system', monitor: 'system', console: 'system', timeline: 'system',
};
const NAV_FALLBACK_CATEGORY = 'system';

/* 当前生效的分组定义：有合法自定义分组就用它（组序 / 组名 / 成员全听用户），否则用默认 5 组 */
function activeNavCategories() {
  const custom = navPrefs.customGroups;
  if (Array.isArray(custom) && custom.length > 0) {
    return custom.map((g) => ({ id: g.id, title: g.title || g.id, ids: Array.isArray(g.ids) ? g.ids : [] }));
  }
  return NAV_CATEGORIES;
}

function navCategoryOf(id, mod) {
  const custom = navPrefs.customGroups;
  if (Array.isArray(custom) && custom.length > 0) {
    for (const g of custom) {
      if (Array.isArray(g.ids) && g.ids.indexOf(id) >= 0) return g.id;
    }
    /* 未列入任何组的页面（含新装插件）归入最后一个分组，绝不丢页 */
    return custom[custom.length - 1].id;
  }
  if (mod && typeof mod.navCategory === 'string' && NAV_CATEGORIES.some((c) => c.id === mod.navCategory)) {
    return mod.navCategory;
  }
  if (typeof id !== 'string' || id === '' || id === HELP_MODULE_ID) return NAV_FALLBACK_CATEGORY;
  return NAV_CATEGORY_OF[id] || NAV_FALLBACK_CATEGORY;
}

/* ---- 动效层级唯一派生点（一处真源，组件不许各自再读 dataset.motion 或 matchMedia） ----
 * full = 完整动效；lite = 只留状态过渡，不放入场滚动；off = 直落无动画。
 * 优先级：系统 prefers-reduced-motion 压过设置档；设置档取自 <html data-motion>（applyShellSettings 写回）。
 * 引擎侧直落由 Spring.update 内部再兜一层；这里是外壳层的统一判断出口。 */
function motionLevel() {
  if (respectReducedMotion()) return 'off';
  const v = document.documentElement.dataset.motion;
  return v === 'off' ? 'off' : v === 'lite' ? 'lite' : 'full';
}
/* 有任何动效（full / lite）；off 与 reduced-motion 一律 false。 */
function motionAllowed() { return motionLevel() !== 'off'; }
/* 完整动效档：入场弹簧 / 数字滚动只在 full 跑；lite 下直落。 */
function motionFull() { return motionLevel() === 'full'; }

/* 告警白名单（落盘走 /api/settings 的 alert.ids，逗号分隔 target id）。
   空数组 = 全部目标参与告警；非空 = 只有列出的 id 参与。 */
const alertPrefs = { ids: [] };

function splitNavIds(raw) {
  if (typeof raw !== 'string' || raw === '') return [];
  return raw.split(',').map((s) => s.trim()).filter((s) => /^[a-z0-9-]{1,32}$/.test(s));
}

/* 从 /api/settings 响应回填导航偏好；缺键 / 失败 → 降级（available=false）。 */
function applyNavPrefs(settingsRes) {
  const localGroups = readNavLocalGroups();
  const localRail = readNavLocalRail();
  const localCustom = readNavLocalGroupsDef();
  if (!settingsRes || settingsRes.ok === false || !settingsRes.settings) {
    navPrefs.available = false;
    navPrefs.serverBacked = false;
    navPrefs.collapsedGroups = new Set(localGroups);
    navPrefs.rail = localRail;
    navPrefs.customGroups = localCustom;
    return;
  }
  const s = settingsRes.settings;
  const hasOrder = Object.prototype.hasOwnProperty.call(s, 'nav.order');
  const hasRail = Object.prototype.hasOwnProperty.call(s, 'nav.rail');
  const hasGroups = Object.prototype.hasOwnProperty.call(s, 'nav.groups');
  navPrefs.available = hasOrder;
  navPrefs.serverBacked = hasOrder && hasRail;
  navPrefs.order = typeof s['nav.order'] === 'string' ? s['nav.order'] : '';
  navPrefs.hidden = typeof s['nav.hidden'] === 'string' ? s['nav.hidden'] : '';
  const hasCollapsed = Object.prototype.hasOwnProperty.call(s, 'nav.collapsedGroups');
  const groupsRaw = typeof s['nav.collapsedGroups'] === 'string' ? s['nav.collapsedGroups'] : '';
  const serverGroups = splitNavIds(groupsRaw);
  navPrefs.collapsedGroups = new Set(hasCollapsed ? serverGroups : localGroups);
  navPrefs.rail = typeof s['nav.rail'] === 'boolean' ? s['nav.rail'] : localRail;
  /* nav.groups：合法 JSON 数组非空 → 自定义分组；空串 / 缺键 / 非法 → null 退回默认 5 组 */
  const custom = parseCustomGroups(s['nav.groups']);
  navPrefs.customGroups = custom || (hasGroups ? null : localCustom);
  /* 服务端显式空串 = 已恢复默认 5 组：本地镜像同步清空，避免下次降级又把旧分组翻回来 */
  if (custom) writeNavGroupsDef(custom);
  else if (hasGroups) writeNavGroupsDef(null);
}

/* 从 /api/settings 回填告警白名单；缺键 / 失败 → 空数组（全部参与）。 */
function applyAlertPrefs(settingsRes) {
  const raw = settingsRes && settingsRes.settings ? settingsRes.settings['alert.ids'] : undefined;
  alertPrefs.ids = splitNavIds(typeof raw === 'string' ? raw : '');
}

/* 空态修复：数据后到导致首屏空态留存时，1s 防抖重挂载一次；60s 冷却防抖动 */
const EMPTY_REPAIR_DELAY_MS = 1000;
const EMPTY_REPAIR_COOLDOWN_MS = 60000;
let emptyRepairTimer = null;

/* 基础 DOM 助手（全部 createElement + textContent，禁止字符串拼 DOM） */

function $(id) { return document.getElementById(id); }

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function setText(node, text) {
  if (node) node.textContent = text == null ? '' : String(text);
}

let inboxFirstHash = '#entity';
async function refreshInboxBadge() {
  const badge = $('inbox-badge');
  if (!badge) return;
  try {
    const data = await fetchJson('/api/inbox/pending', 2500);
    const total = Number(data && data.total) || 0;
    const items = Array.isArray(data && data.items) ? data.items : [];
    if (total <= 0 || items.length === 0) {
      badge.hidden = true;
      return;
    }
    inboxFirstHash = items[0].hash || '#entity';
    badge.textContent = '待确认 ' + total;
    badge.title = items.map((x) => `${x.label}: ${x.count}`).join(' / ');
    badge.style.color = 'var(--warn)';
    badge.style.borderColor = 'var(--warn)';
    badge.hidden = false;
    if (!badge.dataset.bound) {
      badge.dataset.bound = '1';
      badge.addEventListener('click', () => {
        try { location.hash = inboxFirstHash; } catch { /* noop */ }
      });
    }
  } catch {
    badge.hidden = true;
  }
}

/* 统一时间出口：24h / 12h 制式 + 是否带日期；状态栏、last-update、日志行都走这里，随设置联动。 */
function fmtClock(date) {
  const t = date || new Date();
  const p = (n) => String(n).padStart(2, '0');
  let h = t.getHours();
  if (TIME_HOURS === 12) {
    h = h % 12;
    if (h === 0) h = 12;
  }
  const hm = p(h) + ':' + p(t.getMinutes()) + ':' + p(t.getSeconds());
  if (TIME_WITH_DATE) return p(t.getMonth() + 1) + '-' + p(t.getDate()) + ' ' + hm;
  return hm;
}

function hms(date) {
  return fmtClock(date);
}

function stateClass(stateName) {
  if (stateName === 'ok') return 'state-ok';
  if (stateName === 'degraded') return 'state-degraded';
  if (stateName === 'down') return 'state-down';
  return 'state-unknown';
}

function iconSvg(key) {
  const paths = ICONS[key] || [];
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.25');
  svg.setAttribute('stroke-linecap', 'square');
  svg.setAttribute('stroke-linejoin', 'miter');
  svg.setAttribute('shape-rendering', 'geometricPrecision');
  paths.forEach((d) => {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  });
  return svg;
}

/* W85 侧栏符号图标：24×24 网格、18px 展开 / 20px Rail（CSS 覆盖）、1.85 圆头描边。
   支持 ICONS 里的结构化片段：path 字符串、{d,fill,opacity}、circle/rect/line。
   每个节点都用 createElementNS 构造；不拼 DOM 字符串，不引入颜色字面量。 */
function appendIconSpec(svg, spec) {
  if (!spec) return;
  if (typeof spec === 'string') {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', spec);
    svg.appendChild(p);
    return;
  }
  if (typeof spec !== 'object') return;
  const filled = spec.fill === true || spec.fill === 'currentColor';
  const nodeType = spec.type === 'circle' || spec.type === 'rect' || spec.type === 'line' ? spec.type : 'path';
  const node = document.createElementNS(SVG_NS, nodeType);
  if (nodeType === 'circle') {
    node.setAttribute('cx', String(spec.cx));
    node.setAttribute('cy', String(spec.cy));
    node.setAttribute('r', String(spec.r));
  } else if (nodeType === 'rect') {
    node.setAttribute('x', String(spec.x));
    node.setAttribute('y', String(spec.y));
    node.setAttribute('width', String(spec.w));
    node.setAttribute('height', String(spec.h));
    if (spec.rx != null) node.setAttribute('rx', String(spec.rx));
  } else if (nodeType === 'line') {
    node.setAttribute('x1', String(spec.x1));
    node.setAttribute('y1', String(spec.y1));
    node.setAttribute('x2', String(spec.x2));
    node.setAttribute('y2', String(spec.y2));
  } else {
    node.setAttribute('d', String(spec.d || ''));
  }
  if (filled) {
    node.setAttribute('fill', 'currentColor');
    node.setAttribute('stroke', 'none');
    if (spec.opacity != null) node.setAttribute('fill-opacity', String(spec.opacity));
  } else if (spec.opacity != null) {
    node.setAttribute('stroke-opacity', String(spec.opacity));
  }
  if (spec.fillRule) node.setAttribute('fill-rule', String(spec.fillRule));
  svg.appendChild(node);
}

function sideiconSvg(key) {
  let specs = ICONS[key];
  if (key === 'rail') specs = RAIL_24;
  else if (key === 'chevron') specs = CHEVRON_24;
  if (!specs || !specs.length) specs = ICONS.grid;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.85');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('shape-rendering', 'geometricPrecision');
  specs.forEach((spec) => appendIconSpec(svg, spec));
  return svg;
}

/* 公共取数层：轮询接口与页面代理通道 */

/* 轮询只读接口：带 AbortController 超时保护，避免某个 core 接口卡死后拖住整轮
   Promise.allSettled / boot 首帧挂载；失败抛错仍由 refresh() 的 allSettled 兜底。 */
async function fetchJson(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || API_TIMEOUT_MS);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

/* 共用请求：GET/POST 同一套超时、JSON 解析与错误语义；
   passthroughErrors 时非 2xx 响应体 JSON 原样透出（protected_plugin / token_invalid /
   method_not_allowed 等业务错误码不被吞成通用失败）。 */
async function requestJson(method, path, opts) {
  const timeoutMs = (opts && opts.timeoutMs) || API_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  /* W182-A：调用方可传 opts.signal（弹窗关闭 / 重开时取消在飞请求），与内部超时共用同一个 ctrl。 */
  const outerSignal = opts && opts.signal ? opts.signal : null;
  const relayAbort = () => ctrl.abort();
  if (outerSignal) {
    if (outerSignal.aborted) ctrl.abort();
    else if (typeof outerSignal.addEventListener === 'function') outerSignal.addEventListener('abort', relayAbort);
  }
  const headers = {};
  let bodyPayload;
  if (opts && opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyPayload = JSON.stringify(opts.body);
  }
  if (opts && opts.token) headers['X-TARS-Token'] = String(opts.token);
  try {
    const res = await fetch(path, {
      method: method || 'GET',
      headers,
      body: bodyPayload,
      cache: 'no-store',
      signal: ctrl.signal,
    });
    let parsed = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    if (opts?.deliveryReceipt && (!parsed || typeof parsed.ok !== 'boolean' || (!res.ok && parsed.ok))) {
      return { ok: false, error: 'invalid_receipt', deliveryUnknown: true };
    }
    if (!res.ok) {
      if (opts && opts.passthroughErrors && parsed && typeof parsed === 'object') {
        return { ...parsed, httpStatus: res.status };
      }
      return { ok: false, httpStatus: res.status, error: 'HTTP ' + res.status };
    }
    return parsed && typeof parsed === 'object' ? parsed : { ok: true, value: parsed };
  } catch (err) {
    if (opts?.deliveryReceipt) return { ok: false, error: 'request_unconfirmed', deliveryUnknown: true };
    /* 调用方主动取消（弹窗关了 / 又开了新的）不算错误，上层按 aborted 静默丢弃。 */
    if (outerSignal && outerSignal.aborted) return { ok: false, error: 'aborted' };
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
    if (outerSignal && typeof outerSignal.removeEventListener === 'function') {
      outerSignal.removeEventListener('abort', relayAbort);
    }
  }
}

async function apiGet(path, opts) {
  if (typeof path !== 'string' || !path.startsWith('/api/')) {
    return { ok: false, error: 'bad path', items: [] };
  }
  const res = await requestJson('GET', path, opts || {});
  if (res && typeof res === 'object' && res.ok === false && !Array.isArray(res.items)) {
    res.items = [];
  }
  return res;
}

/* 受控 POST：ctx.api.post(path, body, opts?)；opts 允许 { token, timeoutMs, passthroughErrors }。
   同源相对路径；Content-Type: application/json；opts.token 时带 X-TARS-Token 头。
   passthroughErrors 仅由调用方显式开启：非 2xx 的业务错误体 JSON 原样透出，不被压成通用 HTTP 状态；
   未开启时维持原行为（压成 {ok:false,error:'HTTP <status>'}）。其它调用方默认不透传，行为不变。
   返回解析后的 JSON；失败（含 4xx 业务错误体 / 网络超时）一律 resolve 为 {ok:false,error}，不抛。 */
async function apiPost(path, body, opts) {
  if (typeof path !== 'string' || !path.startsWith('/api/')) {
    return { ok: false, error: 'bad path' };
  }
  return requestJson('POST', path, {
    body: body == null ? {} : body,
    token: opts && opts.token,
    timeoutMs: opts && opts.timeoutMs,
    passthroughErrors: !!(opts && opts.passthroughErrors),
    deliveryReceipt: opts?.deliveryReceipt === true,
  });
}

/* W188-A：单飞防重入 —— 上一轮 refresh 未结束就再来的调用只记一次「末轮待补跑」，
   不叠加并发请求。轮询抖动 / F5 连按 / 设置变更广播撞在同一轮里时，最多多跑一轮。 */
let refreshInFlight = null;
let refreshQueued = false;

async function refresh() {
  if (refreshInFlight) {
    refreshQueued = true;
    return refreshInFlight;
  }
  const flight = (async () => {
    try {
      return await refreshOnce();
    } finally {
      refreshInFlight = null;
    }
  })();
  refreshInFlight = flight;
  const out = await flight;
  if (refreshQueued) {
    refreshQueued = false;
    /* 补跑延到微任务尾部：调用方 await 的这一轮已经结束，调用栈不会叠加。 */
    queueMicrotask(() => { void refresh(); });
  }
  return out;
}

async function refreshOnce() {
  const keys = ['overview', 'features', 'status', 'health', 'plugins', 'watchdog', 'handoff'];
  const urls = [ENDPOINTS.overview, ENDPOINTS.features, ENDPOINTS.status, ENDPOINTS.health, ENDPOINTS.plugins, ENDPOINTS.watchdog, ENDPOINTS.handoff];
  const results = await Promise.allSettled(urls.map((u) => fetchJson(u)));
  let anyOk = false;
  let pluginItems;
  const failures = [];
  results.forEach((r, i) => {
    const key = keys[i];
    if (r.status === 'fulfilled') {
      state.raw[key] = r.value;
      if (key === 'plugins') {
        pluginItems = Array.isArray(r.value.items) ? r.value.items : [];
      } else if (key !== 'handoff') {
        anyOk = true;
      }
    } else {
      state.raw[key] = null;
      if (key === 'plugins') {
        pluginItems = null;
      } else if (key !== 'handoff') {
        /* plugins 只影响插件清单，不计入核心可用性；handoff 是轻探测，失败静默降级；
           原因归一只取核心五条。 */
        failures.push({ key, err: r.reason });
      }
    }
  });
  state.plugins = pluginItems;
  /* 掉线判定先于告警条：五条核心接口全灭 = 3210 后端整体失联。
     首轮 boot 也走这里，因此首屏直接断连会立刻摘掉 #boot-mask 并露出掉线弹窗。 */
  if (anyOk) {
    exitOffline();
  } else {
    enterOffline(describeFailures(failures));
  }
  hideBoot();
  hideLoadLine();
  updateAlert(!anyOk);
  setText($('last-update'), '更新于 ' + hms());
  void refreshInboxBadge();
  void refreshSavePlaque();
  fillBrand();
  reconcileAfterPlugins();
  updateStatusbar();
  syncOpsAvailability();
  patchPage();
  renderHandoffBadge();
  // W103-2：编排分组随同一轮刷新取数；失败静默降级，不进核心可用性判定，不另起独立轮询
  void refreshRoleGroups().then(() => renderSaBadge());
  repairIfEmpty();
  // 每轮回读设置，使轮询间隔/关闭态在不重启页面的前提下生效；失败回落 5000。
  void syncPollFromSettings();
}

/* 旧 #alert-bar 保留（元素 ID 契约不破）：整体掉线时由外侧遮罩接管，条本身收起；
   局部降级（部分接口还在但已有失败）时仍按原样显示。 */
function updateAlert(show) {
  const bar = $('alert-bar');
  if (!bar) return;
  bar.hidden = !show || offline.on;
  if (show) {
    setText($('alert-text'), offline.on ? '面板服务已离线（127.0.0.1:3210 无响应）' : '无法连接本机服务');
  }
}

/* 全局告警级别（自测口径保留）：扫 /api/status 全部目标；degraded / down 进告警，ok / auth 正常。
   侧栏条目点按分组单独判定（见 syncNavAlert）；本函数不再驱动页头点或窗口标题前缀。 */
function alertSeverity() {
  const all = (state.raw.status && Array.isArray(state.raw.status.services)) ? state.raw.status.services : [];
  /* 白名单非空时只统计列出的 target；空数组 = 全部参与。 */
  const svcs = alertPrefs.ids.length === 0 ? all : all.filter((s) => s && alertPrefs.ids.includes(s.id));
  if (svcs.some((s) => s && s.state === 'down')) return 'down';
  if (svcs.some((s) => s && s.state === 'degraded')) return 'degraded';
  return 'ok';
}

/* 侧栏条目告警点：优先走 NAV_GROUP_OF 分组映射；未登记的动态插件自动匹配 /api/status 中同名服务 id，
   实现新增插件零改外壳代码即可获得侧栏告警点。 */
function syncNavAlert(btn, m) {
  if (!btn || !m) return;
  const groupId = NAV_GROUP_OF[m.id];
  const existing = btn.querySelector('.nav-alert-dot');
  const services = (state.raw.status && Array.isArray(state.raw.status.services)) ? state.raw.status.services : [];
  let tone = 'ok';
  let hasTarget = false;
  if (groupId) {
    hasTarget = true;
    tone = groupSummary(groupId, services, alertPrefs.ids.join(',')).tone;
  } else {
    const dynSvc = services.find((s) => s && s.id === m.id);
    if (dynSvc) {
      hasTarget = true;
      tone = dynSvc.state === 'down' ? 'bad' : (dynSvc.state === 'degraded' ? 'warn' : 'ok');
    }
  }
  if (!hasTarget) {
    if (existing) existing.remove();
    return;
  }
  let dot = existing;
  if (!dot) {
    dot = el('span', 'nav-alert-dot');
    btn.appendChild(dot);
  }
  dot.classList.toggle('is-down', tone === 'bad');
  dot.classList.toggle('is-degraded', tone === 'warn');
  dot.classList.toggle('is-ok', tone === 'ok');
  dot.hidden = tone === 'ok';
  dot.setAttribute('aria-label', tone === 'ok' ? '' : (tone === 'bad' ? '存在不可用服务' : '存在降级服务'));
}

function hideBoot() {
  if (state.bootHidden) return;
  const mask = $('boot-mask');
  if (mask) mask.hidden = true;
  state.bootHidden = true;
}

function fillBrand() {
  const ov = state.raw.overview || state.raw.health;
  const ver = $('brand-version');
  if (ver) ver.textContent = ov && ov.version ? 'v' + ov.version : '';
}

/* 品牌区规线（纯 CSS / DOM，无图片）；品牌文本只由 .brand-name 写一处 */
function buildBrand() {
  const brand = document.querySelector('.brand');
  if (!brand || $('.brand-rule')) return;
  const version = $('brand-version');
  const rule = el('span', 'brand-rule');
  if (version) brand.insertBefore(rule, version); else brand.appendChild(rule);
}

/* ---- 全局常驻存档身份牌（#save-plaque）：位于 .brand 下、#side-nav 上 ---- */
const savePlaqueState = {
  loaded: false,
  ok: false,
  activeSlotId: 'default',
  agentName: '',
  memoryEngine: 'bm25',
  snapshotCount: 0,
  slotCount: 0,
  busy: false,
  flashText: '',
};

function renderSavePlaque() {
  const plaque = $('save-plaque');
  if (!plaque) return;
  const dot = plaque.querySelector('.save-plaque-dot');
  const slotEl = plaque.querySelector('.save-plaque-slot');
  const metaEl = plaque.querySelector('.save-plaque-meta');
  const railBtn = plaque.querySelector('.save-plaque-rail-btn');
  const quickBtn = plaque.querySelector('[data-role="quick-save"]');

  const label = savePlaqueState.agentName
    ? savePlaqueState.agentName + ' · ' + savePlaqueState.activeSlotId
    : savePlaqueState.activeSlotId;
  if (dot) {
    dot.classList.remove('is-ok', 'is-warn', 'is-err');
    if (!savePlaqueState.loaded) dot.classList.add('is-warn');
    else if (savePlaqueState.ok) dot.classList.add('is-ok');
    else dot.classList.add('is-err');
  }
  if (slotEl) {
    setText(slotEl, savePlaqueState.ok ? label : (savePlaqueState.loaded ? '存档接口待连' : '读取存档中…'));
    slotEl.title = label;
  }
  if (metaEl) {
    if (savePlaqueState.flashText) {
      setText(metaEl, savePlaqueState.flashText);
    } else if (savePlaqueState.ok) {
      setText(metaEl, '快照 ' + savePlaqueState.snapshotCount + ' · 槽位 ' + savePlaqueState.slotCount + ' · ' + savePlaqueState.memoryEngine);
    } else {
      setText(metaEl, '换脑不失忆 · .tars-save');
    }
  }
  if (railBtn) {
    railBtn.title = '当前存档：' + label + '（点击打开存档中心）';
    railBtn.setAttribute('aria-label', '存档中心 ' + label);
  }
  if (quickBtn) {
    quickBtn.disabled = savePlaqueState.busy;
    setText(quickBtn, savePlaqueState.busy ? '保存中…' : '快存 S');
  }
}

async function refreshSavePlaque() {
  try {
    const slotsRes = await apiGet('/api/saves/slots', { passthroughErrors: true });
    if (!slotsRes || slotsRes.ok === false) {
      savePlaqueState.loaded = true;
      savePlaqueState.ok = false;
      renderSavePlaque();
      return;
    }
    const activeSlotId = String(slotsRes.activeSlotId || 'default');
    const slots = Array.isArray(slotsRes.slots) ? slotsRes.slots : [];
    const cur = slots.find((s) => s && s.slotId === activeSlotId) || slots[0] || null;
    savePlaqueState.activeSlotId = activeSlotId;
    savePlaqueState.agentName = cur && cur.agentName ? String(cur.agentName) : '';
    savePlaqueState.memoryEngine = cur && cur.memoryEngine ? String(cur.memoryEngine) : 'bm25';
    savePlaqueState.slotCount = slots.length;
    savePlaqueState.ok = true;
    savePlaqueState.loaded = true;
    const snapRes = await apiGet('/api/saves/snapshots?slotId=' + encodeURIComponent(activeSlotId), { passthroughErrors: true });
    if (snapRes && snapRes.ok !== false && Array.isArray(snapRes.snapshots)) {
      savePlaqueState.snapshotCount = snapRes.snapshots.length;
    }
  } catch (err) {
    void err;
    savePlaqueState.loaded = true;
    savePlaqueState.ok = false;
  }
  renderSavePlaque();
}

async function triggerQuickSaveSnapshot() {
  if (savePlaqueState.busy) return;
  savePlaqueState.busy = true;
  savePlaqueState.flashText = '正在创建快照…';
  renderSavePlaque();
  try {
    const res = await apiPost('/api/saves/snapshots', {
      slotId: savePlaqueState.activeSlotId || 'default',
      label: 'quick-plaque',
    }, { passthroughErrors: true });
    if (res && res.ok !== false) {
      savePlaqueState.flashText = '快存成功 · ' + hms();
      await refreshSavePlaque();
      setTimeout(() => {
        savePlaqueState.flashText = '';
        renderSavePlaque();
      }, 2800);
    } else {
      savePlaqueState.flashText = '快存失败: ' + String((res && res.error) || 'error');
    }
  } catch (err) {
    savePlaqueState.flashText = '快存异常: ' + String(err && err.message ? err.message : err);
  } finally {
    savePlaqueState.busy = false;
    renderSavePlaque();
  }
}

function ensureSavePlaque() {
  const existing = $('save-plaque');
  if (existing) { renderSavePlaque(); return existing; }
  const side = document.querySelector('.side');
  const nav = $('side-nav');
  if (!side) return null;

  const plaque = el('section', 'save-plaque');
  plaque.id = 'save-plaque';
  plaque.setAttribute('aria-label', '当前激活存档槽位');

  const head = el('div', 'save-plaque-head');
  head.appendChild(el('span', 'save-plaque-dot'));
  head.appendChild(el('span', 'save-plaque-kicker', 'ACTIVE SAVE · .TARS-SAVE'));
  plaque.appendChild(head);

  const slotLine = el('div', 'save-plaque-slot', '读取存档中…');
  plaque.appendChild(slotLine);

  const metaLine = el('div', 'save-plaque-meta', '换脑不失忆 · .tars-save');
  plaque.appendChild(metaLine);

  const actions = el('div', 'save-plaque-actions');
  const openBtn = el('button', 'save-plaque-btn is-primary', '存档中心');
  openBtn.type = 'button';
  openBtn.dataset.role = 'open-archive';
  openBtn.addEventListener('click', () => goModule('archive'));
  const quickBtn = el('button', 'save-plaque-btn', '快存 S');
  quickBtn.type = 'button';
  quickBtn.dataset.role = 'quick-save';
  quickBtn.addEventListener('click', () => { void triggerQuickSaveSnapshot(); });
  actions.appendChild(openBtn);
  actions.appendChild(quickBtn);
  plaque.appendChild(actions);

  const railBtn = el('button', 'save-plaque-rail-btn');
  railBtn.type = 'button';
  railBtn.appendChild(sideiconSvg('archive'));
  railBtn.addEventListener('click', () => goModule('archive'));
  plaque.appendChild(railBtn);

  if (nav && nav.parentNode === side) side.insertBefore(plaque, nav);
  else side.appendChild(plaque);
  renderSavePlaque();
  return plaque;
}

/* 顶部 1px 加载进度线：全站唯一循环动画；数据到达后 150ms 淡出 */
function buildLoadLine() {
  const app = $('app');
  if (!app || $('.load-line')) return;
  const line = el('div', 'load-line');
  line.id = 'load-line';
  app.appendChild(line);
}

function hideLoadLine() {
  const line = $('load-line');
  if (line) line.classList.add('is-hidden');
}

/* ================= 掉线态（面板 3210 后端整体失联） =================
 * 判定：一轮 refresh() 里 overview / status / health / watchdog / features 全部失败 = !anyOk。
 *       首屏 boot 的首次 refresh 同样走这里，所以「还没就绪就断连」也会立刻摘掉 #boot-mask，
 *       露出明确掉线态，而不是卡死在「正在载入控制台…」。
 * 表现：黑白滤镜与交互锁定只加在 #app（.is-offline）；错误弹窗 #offline-overlay 挂在 #app
 *       外侧，因此不继承滤镜，保持 OLED 高清反差与鲜红 --bad 故障标。
 * 恢复：/api/health 探针 200 即解除遮罩与滤镜，并立刻补跑一次完整 refresh() 拉回鲜活色。
 *
 * 恢复按钮的可行性边界（不做无权限假设）：
 *   纯浏览器 JS 永远无法直接 spawn 进程。唯一可行通道是自定义协议处理器
 *   tars-connect://start（HKCU\Software\Classes 注册，无需管理员/UAC），
 *   由 TarsConnectLauncher.exe 静默唤醒已在托盘常驻的实例走 RECOVER（不新开第二个窗口）。
 *   协议未注册时浏览器静默丢弃请求，因此这里不依赖返回值，只用 15s 探针窗口做兜底判定，
 *   失败后露出手动可复制的启动命令与「立即重连」。
 */
const OFFLINE_RETRY_IDLE_MS = 3000;      /* 静默等待期：每 3s 自动探一次 /api/health */
const OFFLINE_RETRY_FAST_MS = 1000;      /* 点「恢复面板服务」后：1s 一次密集探测 */
const OFFLINE_RETRY_WINDOW_MS = 15000;   /* 密集探测窗口：15s 内不恢复就露出手动兜底 */
const OFFLINE_PROBE_TIMEOUT_MS = 1200;   /* 单次健康探针超时，必须远小于轮询的 8s */
const OFFLINE_PROTOCOL_URI = 'tars-connect://start';
const OFFLINE_HINT_IDLE = '说明：上方倒计时仅检测服务是否已恢复，不会自动重启进程；点击「恢复面板服务」可唤醒启动器拉起，也可点桌面「TARS-CONNECT」图标。';
/* 手动兜底命令：与 index.html 里 #offline-cmd 的静态文本同值。
   HTML 那份负责「脚本没跑到也能看见」，这份负责「复制按钮永不空转」，两处同改。 */
const OFFLINE_START_CMD = 'powershell -NoProfile -Command "Start-Process -FilePath \'<TARS_ROOT>\\dist\\TARS-CONNECT.exe\'"';

const offline = {
  on: false,
  since: null,
  reason: '—',
  streak: 0,
  probing: false,        /* 正在 15s 密集探测窗口内 */
  probeStart: 0,
  recoverFailed: false,  /* 协议唤起 + 密集探测都没成，已露出手动兜底 */
  probeBusy: false,      /* 单探针门闩，防倒计时与手点叠成并发 */
  nextRetryAt: 0,
  tickTimer: null,
};

/* /api/health 快速探针：只判 200，超时/拒连都算失败，永不抛。 */
async function probeHealth(timeoutMs) {
  // 复用 fetchJson（唯一取数层）：非 2xx / 超时 / 解析失败一律算探针失败，永不抛
  try {
    await fetchJson(ENDPOINTS.health, timeoutMs || OFFLINE_PROBE_TIMEOUT_MS);
    return true;
  } catch {
    return false;
  }
}

/* 失败原因归一：把 fetch 原始异常压成面板上能读的一行，不透传 stack / 完整 URL。 */
function describeFailures(failures) {
  if (!failures || failures.length === 0) return '全部核心接口失败';
  const msgs = failures.map((f) => (f.err && f.err.message ? String(f.err.message) : String(f.err || '')));
  if (msgs.some((m) => /abort/i.test(m))) {
    return '请求超时（' + Math.round(API_TIMEOUT_MS / 1000) + 's 内无响应）';
  }
  const http = msgs.find((m) => /^HTTP \d{3}$/.test(m));
  if (http) return http + '（服务端错误）';
  if (msgs.some((m) => /failed to fetch|networkerror|load failed|net::/i.test(m))) {
    return 'ERR_CONNECTION_REFUSED（127.0.0.1:3210 连接被拒绝）';
  }
  const first = msgs.find((m) => m !== '');
  return first ? first.slice(0, 80) : '全部核心接口失败';
}

/* ---- W62：自定义 LED 色（theme.ledColor）的运行时真源 ----
   合法值只有空串（默认冰蓝，交给 :root 令牌）或 #RRGGBB；settings 缺键/脏值时读 localStorage 降级。
   掉线态必须清掉内联变量，让 html[data-conn="offline"] 的无彩暗灰规则接管（内联样式优先级高于样式表）。 */
const LED_COLOR_RE = /^(?:|#[0-9a-fA-F]{6})$/;
const LED_COLOR_STORAGE_KEY = 'theme.ledColor';
const LED_COLOR_VARS = [
  '--led', '--led-rgb', '--led-hi', '--led-dim', '--led-track',
  '--text', '--text-dim', '--text-faint',
  '--led-hi-rgb', '--core-rgb', '--led-core',
];
let ledColorValue = '';

function readLedColorFallback() {
  try {
    const raw = localStorage.getItem(LED_COLOR_STORAGE_KEY);
    return typeof raw === 'string' && LED_COLOR_RE.test(raw) ? raw : '';
  } catch {
    return '';
  }
}

function normalizeLedColor(raw) {
  const v = typeof raw === 'string' ? raw.trim() : '';
  return LED_COLOR_RE.test(v) ? v : '';
}

/* W92：LED 色相联动派生。先用归一化色调方向保住深色自定义色的色相，
   再对三级文字做 WCAG 对比度兜底（最低 10 / 6.5 / 4.5），避免暗红把白字拉灰。 */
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
    mix(248, tr, 0.14), mix(248, tg, 0.14), mix(248, tb, 0.14),
  ], 14.0);
  const textDim = lift([
    mix(210, Math.round(tr * 0.9), 0.18), mix(210, Math.round(tg * 0.9), 0.18), mix(210, Math.round(tb * 0.9), 0.18),
  ], 9.8);
  const textFaint = lift([
    mix(176, Math.round(tr * 0.8), 0.18), mix(176, Math.round(tg * 0.8), 0.18), mix(176, Math.round(tb * 0.8), 0.18),
  ], 7.2);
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

function clearLedColorVars() {
  const root = document.documentElement;
  LED_COLOR_VARS.forEach((name) => root.style.removeProperty(name));
}

/* 三档派生全部在客户端算，CSS 侧只拿到具体色值，不在规则里写死第二份调色板。 */
function applyLedColor(raw) {
  ledColorValue = normalizeLedColor(raw);
  if (offline.on || !ledColorValue) {
    clearLedColorVars();
    return;
  }
  const hex = ledColorValue.slice(1);
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const vars = deriveLedVars(r, g, b);
  const root = document.documentElement;
  root.style.setProperty('--led', ledColorValue);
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

/* ---- W175：磷光辉光强度（--glow-strength）运行时真源 ----
   设置页滑块写 localStorage['tars_glow_strength']（0~100 百分数，默认 8 ≈ 1/12 柔和微光）；
   启动/轮询时回读并写回 <html> 内联变量，CSS 侧所有 text-shadow 由它统一驱动。
   settings 里有 theme.glowStrength（0~1 小数）时以它为真源，缺键才读 localStorage 兜底。 */
const GLOW_STORAGE_KEY = 'tars_glow_strength';
const GLOW_DEFAULT_PCT = 8;
const GLOW_STEP = 2;
let glowStrengthValue = GLOW_DEFAULT_PCT / 100;

function clampGlowPct(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return GLOW_DEFAULT_PCT;
  return Math.min(100, Math.max(0, Math.round(n / GLOW_STEP) * GLOW_STEP));
}

function readGlowFallback() {
  try {
    const raw = localStorage.getItem(GLOW_STORAGE_KEY);
    if (raw == null || raw === '') return GLOW_DEFAULT_PCT;
    return clampGlowPct(raw);
  } catch {
    return GLOW_DEFAULT_PCT;
  }
}

function applyGlowStrength(raw) {
  const pct = clampGlowPct(raw);
  glowStrengthValue = pct / 100;
  document.documentElement.style.setProperty('--glow-strength', String(glowStrengthValue));
  return pct;
}

/* ---- W189-A：纯框发光（wireframe glow）运行时真源 ----
   设置键真源 theme.wireframeGlow（后端 SETTINGS_SCHEMA 布尔键，默认 false）；
   首屏防闪靠 index.html <head> 内联引导脚本先读 localStorage 挂 dataset，
   这里负责「保存后立即生效 / 未保存关闭弹窗按已保存值回滚」，并把值镜像进
   localStorage['tars.theme.wireframeGlow'] 供下次首屏提前点亮。 */
const WIREFRAME_GLOW_STORAGE_KEY = 'tars.theme.wireframeGlow';

function applyWireframeGlow(enabled) {
  const on = enabled === true;
  const root = document.documentElement;
  if (on) root.dataset.wireframeGlow = 'on';
  else delete root.dataset.wireframeGlow;
  try {
    localStorage.setItem(WIREFRAME_GLOW_STORAGE_KEY, on ? '1' : '0');
  } catch {
    /* 隐私模式禁用 localStorage 时只影响下次首屏的提前点亮，不阻断本次生效 */
  }
  return on;
}

/* ---- W178：外观弹窗「LED 辉光强度」滑块（就地取代原「LED 发光 开/关」开关） ----
   用户口径：开关本身就是强度问题 —— 0% 等同关灯（data-led="off"，与原关灯语义完全一致），
   8% 为默认柔和微光（≈1/12），100% 为强磷光。强度真源仍是 --glow-strength；
   持久化只落 localStorage（后端 SETTINGS_SCHEMA 未收录 theme.glowStrength，写了会被 400 拒），
   settings 里若将来出现 theme.glowStrength（0~1 小数）仍优先读它。 */
const GLOW_ROW_LABEL = 'LED 辉光强度';

function glowPct() {
  return clampGlowPct(Math.round(glowStrengthValue * 100));
}

/* 0% 只关闭辉光（--glow-strength: 0），保持 data-led='on' 保留当前 LED 色彩，不变黑白。 */
function applyLedFromGlow(pct) {
  const v = clampGlowPct(pct);
  document.documentElement.dataset.led = 'on';
  return v;
}

function setGlowPct(raw, opts) {
  const v = applyGlowStrength(raw);
  applyLedFromGlow(v);
  if (!opts || opts.persist !== false) {
    try { localStorage.setItem(GLOW_STORAGE_KEY, String(v)); }
    catch { /* 隐私模式 / 配额满：本次会话仍生效，只是不持久化 */ }
  }
  return v;
}

function glowStateText(pct) {
  if (pct <= 0) return '已关闭';
  if (pct === GLOW_DEFAULT_PCT) return '默认微光';
  return '自定义强度';
}

/* 共享面板渲染完「LED 发光」开关行后就地换成滑块；幂等，同一次弹窗重复渲染不会叠加第二处。 */
function mountGlowRow(body) {
  if (!body || typeof body.querySelectorAll !== 'function') return;
  const rows = body.querySelectorAll('.set-block-appearance .setting-row');
  for (const row of rows) {
    const label = row.querySelector('.setting-label');
    if (!label) continue;
    const txt = (label.textContent || '').trim();
    if (txt !== GLOW_ROW_LABEL && txt !== 'LED 发光') continue;
    if (row.dataset.glowRow === '1') continue;
    const ctl = row.querySelector('.setting-control');
    if (!ctl) continue;
    row.dataset.glowRow = '1';
    row.classList.add('is-glow-row');
    label.textContent = GLOW_ROW_LABEL;
    ctl.replaceChildren(buildGlowControl());
  }
}

function buildGlowControl() {
  const wrap = el('span', 'glow-ctl');
  const slider = el('input', 'glow-slider');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '100';
  slider.step = String(GLOW_STEP);
  slider.setAttribute('aria-label', 'LED 辉光强度（百分比；0% 关闭发光）');
  const val = el('span', 'glow-slider-val');
  const state = el('span', 'glow-state');
  const reset = el('span', 'tool-btn glow-reset', '恢复默认');
  reset.setAttribute('role', 'button');
  reset.setAttribute('tabindex', '0');
  reset.setAttribute('aria-label', 'LED 辉光强度恢复默认 8%');

  const paint = (pct) => {
    const v = clampGlowPct(pct);
    slider.value = String(v);
    setText(val, v + '%');
    setText(state, glowStateText(v));
    state.dataset.glowState = v <= 0 ? 'off' : (v === GLOW_DEFAULT_PCT ? 'default' : 'custom');
    slider.setAttribute('aria-valuetext', v <= 0 ? '已关闭' : v + '%');
  };

  slider.addEventListener('input', () => paint(setGlowPct(slider.value)));
  const toDefault = () => paint(setGlowPct(GLOW_DEFAULT_PCT));
  reset.addEventListener('click', toDefault);
  reset.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    toDefault();
  });

  paint(glowPct());
  wrap.appendChild(slider);
  wrap.appendChild(val);
  wrap.appendChild(state);
  wrap.appendChild(reset);
  return wrap;
}

/* 只画 DOM：灰化类、掉线属性、遮罩显隐、按钮复位。与网络无关，自检可直接调用。 */
function applyOfflineDom(on) {
  const app = $('app');
  const overlay = $('offline-overlay');
  if (app) app.classList.toggle('is-offline', on);
  document.documentElement.classList.toggle('is-offline', on);
  /* data-conn 是 W62 熄灯态的样式开关：全站失色 + 仅告警框红光的 CSS 只认这个属性。 */
  document.documentElement.dataset.conn = on ? 'offline' : 'online';
  if (on) clearLedColorVars();
  else applyLedColor(ledColorValue);
  if (overlay) overlay.hidden = !on;
  const btn = $('offline-recover');
  if (btn && !on) {
    btn.disabled = false;
    btn.textContent = '恢复面板服务';
  }
  if (on) focusOfflinePrimary();
}

function focusOfflinePrimary() {
  const overlay = $('offline-overlay');
  const btn = $('offline-recover');
  if (!overlay || !btn) return;
  const active = document.activeElement;
  if (active && active !== document.body && overlay.contains(active)) return;
  try { btn.focus({ preventScroll: true }); }
  catch { try { btn.focus(); } catch { /* 忽略：焦点失败不影响掉线态 */ } }
}

function offlineRetryText() {
  const now = Date.now();
  if (offline.probing) {
    const left = Math.max(0, OFFLINE_RETRY_WINDOW_MS - (now - offline.probeStart));
    return '正在尝试拉起并等待 3210 恢复…（1s 一次，剩 ' + Math.ceil(left / 1000) + 's）';
  }
  const secs = (Math.max(0, offline.nextRetryAt - now) / 1000).toFixed(1);
  if (offline.recoverFailed) return '自动拉起未生效 · 仍每 3s 仅探测（下次 ' + secs + 's）';
  return secs + 's 后重新检测服务是否恢复（仅探测，不自动重启）';
}

function offlineHintText() {
  if (offline.probing) return '正在通过 tars-connect://start 唤起本机启动器；也可随时点「立即重连」直接探测。';
  if (offline.recoverFailed) return '协议唤起未生效。请用下方命令或桌面图标手动拉起，之后再点「立即重连」。';
  return OFFLINE_HINT_IDLE;
}

function renderOffline() {
  if (!offline.on) return;
  const since = offline.since ? hms(offline.since) : '—';
  setText($('offline-since'), offline.streak > 1 ? since + '（连续 ' + offline.streak + ' 轮失败）' : since);
  setText($('offline-reason'), offline.reason);
  setText($('offline-retry'), offlineRetryText());
  setText($('offline-hint'), offlineHintText());
  const btn = $('offline-recover');
  if (btn) {
    btn.disabled = offline.probing;
    btn.textContent = offline.probing ? '正在尝试拉起…' : '恢复面板服务';
  }
  const fb = $('offline-fallback');
  if (fb) fb.hidden = !offline.recoverFailed;
  /* HTML 静态骨架被裁剪/被模板覆盖时，命令区仍要有内容，复制按钮不能空转 */
  const cmd = $('offline-cmd');
  if (cmd && !(cmd.textContent || '').trim()) setText(cmd, OFFLINE_START_CMD);
}

function enterOffline(reason) {
  offline.streak += 1;
  offline.reason = reason || '全部核心接口失败';
  if (!offline.on) {
    offline.on = true;
    offline.since = new Date();
    offline.probing = false;
    offline.recoverFailed = false;
    offline.probeBusy = false;
    offline.nextRetryAt = Date.now() + OFFLINE_RETRY_IDLE_MS;
    applyOfflineDom(true);
    startOfflineTick();
  }
  renderOffline();
}

/* 解除掉线态；返回 true 表示确实是从掉线恢复过来的。 */
function exitOffline() {
  if (!offline.on) return false;
  offline.on = false;
  offline.streak = 0;
  offline.probing = false;
  offline.recoverFailed = false;
  offline.probeBusy = false;
  offline.nextRetryAt = 0;
  stopOfflineTick();
  applyOfflineDom(false);
  hideBoot();
  hideLoadLine();
  return true;
}

function startOfflineTick() {
  stopOfflineTick();
  offline.tickTimer = setInterval(offlineTick, 400);
}

function stopOfflineTick() {
  if (offline.tickTimer) {
    clearInterval(offline.tickTimer);
    offline.tickTimer = null;
  }
}

/* 400ms 一拍：刷倒计时文案 + 到点探一次 /api/health；探针本身有门闩不并发。 */
async function offlineTick() {
  if (typeof document !== 'undefined' && document.hidden) return;
  if (!offline.on) { stopOfflineTick(); return; }
  try {
    if (!offline.probeBusy && Date.now() >= offline.nextRetryAt) {
      offline.probeBusy = true;
      const ok = await probeHealth(OFFLINE_PROBE_TIMEOUT_MS);
      offline.probeBusy = false;
      if (!offline.on) return;
      if (ok) { recoverOnline(); return; }
      if (offline.probing && Date.now() - offline.probeStart >= OFFLINE_RETRY_WINDOW_MS) {
        offline.probing = false;
        offline.recoverFailed = true;
      }
      offline.nextRetryAt = Date.now() + (offline.probing ? OFFLINE_RETRY_FAST_MS : OFFLINE_RETRY_IDLE_MS);
    }
    renderOffline();
  } catch { /* 单拍异常不终止倒计时；下一拍继续 */ }
}

/* 探针 200：解除黑白/遮罩，并立刻补跑一次完整 refresh 拉回全部页面鲜活色与数据。 */
function recoverOnline() {
  if (!exitOffline()) return;
  void refresh();
}

/* 浏览器 JS 无法直接 spawn exe：唯一通道是自定义协议处理器。
   用隐藏 iframe 触发（不导航走本页）；未注册时浏览器静默丢弃，失败由 15s 窗口兜底。 */
function launchRecoverProtocol() {
  try {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.setAttribute('title', 'tars-connect 协议唤起');
    frame.src = OFFLINE_PROTOCOL_URI;
    document.body.appendChild(frame);
    setTimeout(() => { try { frame.remove(); } catch { /* 已移除 */ } }, 4000);
  } catch { /* 静默：任何异常都不阻断 15s 探针窗口 */ }
}

/* 「恢复面板服务」：
 *   1) 先高优先级探一次 /api/health —— 面板其实已恢复（或正在重启过渡中）就立即解除黑白与弹窗；
 *   2) 真失联才唤起 tars-connect://start，并进入 15s 密集探测（1s 一次）；
 *   3) 15s 未通 → 露出手动兜底（可复制命令 + 立即重连）。
 * 注意 gesture 上下文：浏览器只允许在用户手势内唤起外部协议，而第 1 步的 await 会吃掉手势。
 * 因此兜底展开后的再次点击走「同步唤起」分支（见下方 recoverFailed 分支），保证那一次是真的
 * 在手势里发起的；首次点击的唤起在 WebView2 下仍可用，失败也有手动命令兜底，不假装成功。 */
async function attemptRecover() {
  if (!offline.on || offline.probing) return;
  /* 已确认离线后的再次点击：不 await，直接在手势内同步唤起协议 */
  if (offline.recoverFailed) {
    offline.recoverFailed = false;
    offline.probing = true;
    offline.probeStart = Date.now();
    offline.probeBusy = false;
    offline.nextRetryAt = Date.now() + OFFLINE_RETRY_FAST_MS;
    renderOffline();
    launchRecoverProtocol();
    return;
  }
  const btn = $('offline-recover');
  if (btn) btn.disabled = true;
  setText($('offline-copy-note'), '');
  const ok = await probeHealth(OFFLINE_PROBE_TIMEOUT_MS);
  if (ok) { recoverOnline(); return; }
  if (!offline.on) return;
  offline.probing = true;
  offline.probeStart = Date.now();
  offline.probeBusy = true;      /* 先占门闩，避免 tick 在协议唤起期间抢先探测 */
  offline.nextRetryAt = Date.now() + OFFLINE_RETRY_FAST_MS;
  renderOffline();
  launchRecoverProtocol();
  offline.probeBusy = false;
}

async function copyText(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try { await navigator.clipboard.writeText(text); return true; }
    catch { /* 落回 execCommand */ }
  }
  try {
    const sink = document.createElement('textarea');
    sink.value = text;
    sink.setAttribute('readonly', 'readonly');
    sink.className = 'offline-copy-sink';
    document.body.appendChild(sink);
    sink.select();
    const ok = document.execCommand('copy');
    sink.remove();
    return ok === true;
  } catch {
    return false;
  }
}

function bindOfflineEvents() {
  const recover = $('offline-recover');
  if (recover) recover.addEventListener('click', () => { void attemptRecover(); });
  const reconnect = $('offline-reconnect');
  if (reconnect) reconnect.addEventListener('click', () => { void refresh(); });
  const copy = $('offline-copy');
  if (copy) {
    copy.addEventListener('click', () => {
      const code = $('offline-cmd');
      const note = $('offline-copy-note');
      const text = code ? (code.textContent || '') : '';
      if (!text) {
        if (note) { note.classList.add('is-err'); setText(note, '没有可复制的启动命令'); }
        return;
      }
      void copyText(text).then((ok) => {
        if (!note) return;
        note.classList.toggle('is-err', !ok);
        setText(note, ok ? '已复制到剪贴板' : '复制失败，请手动选中命令复制');
        clearTimeout(copy._noteTimer);
        copy._noteTimer = setTimeout(() => setText(note, ''), 4000);
      });
    });
  }
}

/* 自测钩子：强制进出掉线态并断言 DOM 契约，不需要真停服务。供 CDP 验收调用。
   已处掉线态时直接跳过，避免污染现场。 */
function offlineSelfTest() {
  if (offline.on) return { skipped: true, reason: '当前已处掉线态，自检不注入' };
  const app = $('app');
  const overlay = $('offline-overlay');
  const fallback = $('offline-fallback');
  const checks = [];
  enterOffline('自测注入：ERR_CONNECTION_REFUSED');
  checks.push(['进入后 #app 带 is-offline', !!(app && app.classList.contains('is-offline'))]);
  checks.push(['进入后 #offline-overlay 可见', !!(overlay && !overlay.hidden)]);
  checks.push(['进入后 #app 计算样式含 grayscale', !!(app && /grayscale/.test(getComputedStyle(app).filter))]);
  checks.push(['遮罩不在 #app 内（不受滤镜污染）', !!(overlay && app && !app.contains(overlay))]);
  offline.recoverFailed = true;
  renderOffline();
  checks.push(['15s 未恢复后兜底命令区展开', !!(fallback && !fallback.hidden)]);
  exitOffline();
  checks.push(['退出后 #app 无 is-offline', !!(app && !app.classList.contains('is-offline'))]);
  checks.push(['退出后 #offline-overlay 隐藏', !!(overlay && overlay.hidden)]);
  checks.push(['退出后 #app 无灰度滤镜', !!(app && !/grayscale/.test(getComputedStyle(app).filter))]);
  checks.push(['退出后 #alert-bar 未被点亮', !!($('alert-bar') && $('alert-bar').hidden)]);
  return { pass: checks.every((c) => c[1]), checks: checks.map((c) => ({ name: c[0], pass: c[1] })) };
}

/* 页头只保留标题/副标题与工具条；不注入编号或英文代码名 */
function ensurePageChrome() {
  const codeEl = $('page-code');
  if (codeEl) codeEl.remove();
  const meta = $('page-meta');
  if (meta) meta.remove();
}

/* 公共片段（经 ctx.ui 暴露给插件页，严格 8 个键） */

function emptyState(title, meta, hint, actionNode) {
  const box = el('div', 'empty-state');
  box.appendChild(el('span', 'empty-title', title));
  if (meta != null) box.appendChild(el('span', 'empty-meta', meta));
  if (hint != null) box.appendChild(el('span', 'empty-hint', hint));
  if (actionNode instanceof Node) box.appendChild(actionNode);
  return box;
}

function section(title, children) {
  const sec = el('div', 'page-section');
  sec.appendChild(el('div', 'section-title', title));
  (children || []).forEach((c) => sec.appendChild(c));
  return sec;
}

/* KPI 数值缓存：同一数字轮询未变不重动；变化时弹簧 count-up（SMOOTH 临界阻尼，数字不过冲）
   + 一次性底衬淡出。off / reduced-motion 直落；lite 直落数字、保留底衬高亮。 */
const kpiPrev = new Map();

function kpiCard(num, label, stateName) {
  const c = el('div', 'kpi-card');
  if (stateName) c.classList.add(stateName);
  const numEl = el('div', 'kpi-num');
  c.appendChild(numEl);
  c.appendChild(el('div', 'kpi-label', label));
  const raw = num == null ? '' : String(num);
  const target = Number(raw);
  const prev = kpiPrev.has(label) ? kpiPrev.get(label) : null;
  kpiPrev.set(label, target);
  if (!Number.isFinite(target)) { numEl.textContent = raw; return c; }
  if (prev == null || prev === target) { numEl.textContent = raw; return c; }
  if (!motionAllowed()) { numEl.textContent = raw; return c; }
  c.classList.add('flash-once');
  if (!motionFull()) { numEl.textContent = raw; return c; }
  const s = spring('SMOOTH', prev);
  s.set(target);
  const driver = createDriver((dt) => {
    s.update(dt);
    numEl.textContent = String(Math.round(s.value));
    if (s.rest) {
      driver.stop();
      numEl.textContent = raw;
    }
  });
  driver.start();
  return c;
}

function infoTable(rows) {
  const wrap = el('div', 'dt-wrap');
  const box = el('table', 'info-table');
  const body = el('tbody');
  (rows || []).forEach(([label, value]) => {
    const row = el('tr', 'info-row');
    row.appendChild(el('td', 'info-label', label));
    row.appendChild(el('td', 'info-value', value == null ? '—' : String(value)));
    body.appendChild(row);
  });
  box.appendChild(body);
  wrap.appendChild(box);
  return wrap;
}

function table(headers, rows) {
  const wrap = el('div', 'dt-wrap');
  const t = el('table', 'data-table');
  const head = el('thead');
  const headRow = el('tr', 'dt-head');
  (headers || []).forEach((h) => headRow.appendChild(el('th', 'dt-cell', h)));
  head.appendChild(headRow);
  const body = el('tbody');
  (rows || []).forEach((r) => {
    const row = el('tr', 'dt-row');
    (r || []).forEach((cell) => {
      const td = el('td', 'dt-cell');
      if (cell instanceof Node) td.appendChild(cell);
      else td.textContent = cell == null ? '' : String(cell);
      row.appendChild(td);
    });
    body.appendChild(row);
  });
  t.appendChild(head);
  t.appendChild(body);
  wrap.appendChild(t);
  return wrap;
}

function stageMark(stage) {
  const s = el('span', 'stage-mark');
  s.classList.add(String(stage).toLowerCase());
  s.dataset.stage = stage;
  s.textContent = stage;
  return s;
}

function riskTag(risk) {
  const tag = el('span', 'tag');
  if (risk === 'high') tag.classList.add('tag-risk-high');
  else if (risk === 'medium') tag.classList.add('tag-risk-medium');
  tag.textContent = risk || '—';
  return tag;
}

/* 全局六灯状态条已下线：服务状态只在总览页自身表格与页底状态栏 ok/warn 计数展示。 */

function renderLamps() {
  // 全局六灯状态条已下线：服务状态只在总览页自身表格与页底状态栏 ok/warn 计数展示。
  const band = $('status-band');
  if (band) band.hidden = true;
  const row = $('lamp-row');
  if (!row) return;
  row.replaceChildren();
  return;
}

/* ---- 单活位置徽标：轻探测 /api/handoff，失败静默降级（不点亮告警、不阻塞页面） ----
   只读紧凑徽标；点击跳 bridge 页管理交接。字段兼容 snake_case / 常见别名，缺字段不编造。 */
function handoffBadgeInfo(data) {
  if (!data || typeof data !== 'object' || data.ok === false) return null;
  /* P1-B GET 聚合形状把单活字段放在 data.status；兼容旧夹具直铺顶层。 */
  const s = data.status && typeof data.status === 'object' ? data.status : data;
  if (!s || typeof s !== 'object' || s.ok === false) return null;
  const selfId = s.selfId ?? s.self_id ?? s.self ?? '';
  const platform = s.platform ?? s.hostPlatform ?? s.host_platform ?? data.platform ?? '';
  const holder = s.holder ?? s.activeHolder ?? s.active_holder ?? s.owner ?? '';
  const role = String(s.role ?? s.state ?? s.mode ?? '').toLowerCase();
  const peerOnline = s.peerOnline ?? s.peer_online;
  const orphaned = s.orphaned === true || peerOnline === false
    || s.peerReachable === false || s.peer_reachable === false;
  const detail = [selfId ? 'self ' + selfId : '', platform ? 'platform ' + platform : '',
    holder ? 'holder ' + holder : ''].filter(Boolean).join(' · ');
  if (orphaned) {
    return { label: '失联警示', tone: 'danger', detail: detail || '对端失联，需人工确认是否异常接管' };
  }
  const active = s.active === true || s.standby === false || role === 'active'
    || s.activeHolder === selfId || (holder !== '' && selfId !== '' && String(holder) === String(selfId));
  if (active) {
    const p = String(platform).toLowerCase();
    const phone = /android|iphone|ipad|ios|mobile|phone|anywhere/.test(p);
    return { label: phone ? '手机主脑' : '电脑主脑', tone: 'ok', detail };
  }
  if (s.active === false || s.standby === true || role === 'standby' || role === 'standby-host') {
    return { label: '待机', tone: 'idle', detail };
  }
  return null;
}

function renderHandoffBadge() {
  const main = document.querySelector('.page-head-main');
  if (!main) return;
  const info = handoffBadgeInfo(state.raw.handoff);
  let badge = $('handoff-badge');
  if (!info) {
    if (badge) badge.remove();
    return;
  }
  if (!badge) {
    badge = el('button', 'tool-btn handoff-badge');
    badge.type = 'button';
    badge.id = 'handoff-badge';
    badge.addEventListener('click', () => {
      // W37-A：页头单活徽标直达一等插件「双端切换」；该插件未启用/无法加载时回落桥切换页，入口不失效
      const hasHandoff = allEntries().some((m) => m.id === 'handoff');
      if (hasHandoff) { goModule('handoff'); return; }
      goModule('bridge');
    });
  }
  badge.className = 'tool-btn handoff-badge';
  if (info.tone === 'danger') badge.classList.add('tool-btn-danger');
  else if (info.tone === 'idle') badge.classList.add('handoff-badge-idle');
  badge.textContent = '单活 · ' + info.label;
  badge.setAttribute('aria-label', '当前活跃主脑：' + info.label + '，点击进入双端切换');
  badge.title = (info.detail ? info.detail + ' · ' : '') + '点击进入「双端切换」管理交接';
  if (!badge.isConnected) main.appendChild(badge);
}

/* ---- W103-2 页头 SuperAgent 徽章 + 角色分组模型矩阵面板（外壳级，覆盖任意页面含对话页） ---- */

/* 外壳级运行态：非轮询核心接口，不进 state.raw；面板节点与渲染序号用于丢弃过期异步结果。 */
const saState = {
  reachable: false,
  readiness: { ready: false, phase: 'starting', reason: 'initializing' },
  groups: null,
  modelCatalog: null,
  catalogError: '',
  probeError: '',
  panel: null,
};
/* 面板内临时选择态：供 /assign、/model 斜杠入口取参数，不回写后端。 */
const rgSelection = { memberKey: '', groupId: '', provider: '', model: '', reasoningEffort: '' };

/* 内置组判定：system===true，或 defaultForScopes 非空；其余算自定义组。
   不硬编码内置组数量或 id 清单，全部由数据驱动。 */
function isBuiltinGroup(g) {
  return !!g && (g.system === true || (Array.isArray(g.defaultForScopes) && g.defaultForScopes.length > 0));
}

/* 成员 key 脱敏：只留前缀类型（group:/private:/console:）与末 4 位，不整串打印。 */
function maskMemberKey(key) {
  if (typeof key !== 'string' || key.trim() === '') return '—';
  const raw = key.trim();
  const idx = raw.indexOf(':');
  const type = idx >= 0 ? raw.slice(0, idx) : 'key';
  const tail = idx >= 0 ? raw.slice(idx + 1) : raw;
  const last4 = tail.length > 4 ? tail.slice(-4) : tail;
  return type + ':…' + last4;
}

/* 拉取就绪态与角色分组；桥已知离线且当前不在 bridge 页时跳过 role-groups 请求，避免反复 503 刷屏。 */
function isBridgeKnownDown() {
  const ov = state.raw && state.raw.overview;
  const svcs = ov && Array.isArray(ov.services) ? ov.services : null;
  if (!svcs || !svcs.length) return false;
  const b = svcs.find((s) => s && s.id === 'bridge');
  if (!b) return false;
  return b.state === 'down' || b.up === false;
}

async function refreshRoleGroups() {
  const onBridge = Boolean(state.current && state.current.id === 'bridge');
  const authBlocked = Boolean(saState.authBlockedUntil && Date.now() < saState.authBlockedUntil && !onBridge);
  const skipGroups = (isBridgeKnownDown() && !onBridge) || authBlocked;
  const [readyRes, res] = await Promise.all([
    apiGet(ORCH.readiness, { passthroughErrors: true }),
    skipGroups ? Promise.resolve({ ok: false, error: authBlocked ? 'owner-channel-required' : 'bridge_offline' }) : apiGet(ORCH.groups, { passthroughErrors: true }),
  ]);
  if (!skipGroups && res && (res.httpStatus === 403 || res.error === 'owner-channel-required')) {
    saState.authBlockedUntil = Date.now() + 60_000;
  } else if (res && res.ok !== false) {
    saState.authBlockedUntil = 0;
  }
  const readiness = readyRes && typeof readyRes === 'object' && readyRes.phase
    ? { ready: readyRes.ready === true, phase: String(readyRes.phase), reason: String(readyRes.reason || ''), opsDetail: String(readyRes.opsDetail || '') }
    : { ready: false, phase: 'reloading', reason: '脑区热重载中', opsDetail: 'readiness_unreachable' };
  saState.readiness = readiness;
  const rg = res && typeof res === 'object' ? res.roleGroups : null;
  if (readiness.ready && res && res.ok !== false && rg && typeof rg === 'object' && rg.groups && typeof rg.groups === 'object') {
    saState.reachable = true;
    saState.groups = rg;
    saState.probeError = '';
  } else {
    saState.reachable = false;
    saState.groups = (res && res.ok !== false && rg && typeof rg === 'object' && rg.groups) ? rg : null;
    saState.probeError = !readiness.ready
      ? (readiness.reason || readiness.phase)
      : ((res && typeof res.error === 'string' && res.error) || 'orchestrator_offline');
  }
}

/* 模型目录只读拉取：失败/离线时留空数组，换模型展开自动退回手动输入，不阻断分组视图。 */
async function refreshModelCatalog() {
  const res = await apiGet(ORCH.models, { passthroughErrors: true });
  const groups = res && Array.isArray(res.groups) ? res.groups : [];
  saState.modelCatalog = { groups };
  saState.catalogError = (res && res.ok === false)
    ? ((typeof res.error === 'string' && res.error) || 'model_catalog_offline')
    : '';
}

/* 目录防御性归一：只认 id/name 与 models[].id/name/reasoning.efforts，坏条丢弃。 */
function modelCatalogGroups() {
  const groups = saState.modelCatalog && Array.isArray(saState.modelCatalog.groups) ? saState.modelCatalog.groups : [];
  return groups.filter((group) => group && typeof group.id === 'string' && group.id
    && Array.isArray(group.models)).map((group) => ({
      id: group.id,
      name: typeof group.name === 'string' && group.name ? group.name : group.id,
      models: group.models.filter((model) => model && typeof model.id === 'string' && model.id)
        .map((model) => ({
          id: model.id,
          name: typeof model.name === 'string' && model.name ? model.name : model.id,
          reasoning: model.reasoning && typeof model.reasoning === 'object' ? model.reasoning : { efforts: [] }
        }))
    }));
}

function catalogGroup(providerId) {
  return modelCatalogGroups().find((group) => group.id === providerId) || null;
}

function catalogModel(providerId, modelId) {
  const group = catalogGroup(providerId);
  return group ? (group.models.find((model) => model.id === modelId) || null) : null;
}

/* 模型思考档位：只取合法 id/name；空数组 = 模型未声明档位，UI 显示「默认」。 */
function catalogEfforts(model) {
  const efforts = model && model.reasoning && Array.isArray(model.reasoning.efforts) ? model.reasoning.efforts : [];
  return efforts.filter((effort) => effort && typeof effort.id === 'string' && effort.id)
    .map((effort) => ({
      id: effort.id,
      name: typeof effort.name === 'string' && effort.name ? effort.name : effort.id
    }));
}

/* 分组排序：内置组置顶，组内按 id 稳定排序。 */
function groupEntries() {
  const groups = (saState.groups && saState.groups.groups) || {};
  const list = Object.values(groups).filter((g) => g && typeof g === 'object');
  list.sort((a, b) => {
    const ab = isBuiltinGroup(a) ? 0 : 1;
    const bb = isBuiltinGroup(b) ? 0 : 1;
    if (ab !== bb) return ab - bb;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
  return list;
}

/* 页头 SuperAgent 徽章：与单活徽章同款 tool-btn 造型，单活位置注入 .page-head-main。
   可达：「SuperAgent · 主脑在线」，tooltip 写内置组数与归组房间总数；
   不可达：灰态「SuperAgent · 未接线」，不弹错误、不阻塞。
   Worker 计数无真实接口：恒显「Worker —」，title 注明需 DSH 在线，绝不编数字。 */
function renderSaBadge() {
  const main = document.querySelector('.page-head-main');
  if (!main) return;
  let badge = $('sa-badge');
  if (!badge) {
    badge = el('button', 'tool-btn sa-badge');
    badge.type = 'button';
    badge.id = 'sa-badge';
    badge.addEventListener('click', () => openRoleGroupsPanel());
  }
  const online = saState.reachable;
  const rd = saState.readiness || { ready: false, phase: 'starting', reason: '' };
  badge.className = 'tool-btn sa-badge' + (online ? '' : ' sa-badge-idle');
  let title;
  if (online) {
    const groups = Object.values((saState.groups && saState.groups.groups) || {});
    const builtinN = groups.filter(isBuiltinGroup).length;
    const memberTotal = groups.reduce((n, g) => n + (Array.isArray(g.members) ? g.members.length : 0), 0);
    title = '内置组 ' + builtinN + ' · 归组房间 ' + memberTotal + '；点击打开角色分组模型矩阵';
  } else {
    title = '等待 SuperAgent 就绪（' + (rd.reason || saState.probeError || rd.phase) + '）；需桥与 DSH 完全就绪后自动切绿';
  }
  const label = online ? 'SuperAgent · 主脑在线' : ('SuperAgent · ' + (rd.phase === 'degraded' ? '等待就绪' : '热重载中'));
  const workerLabel = 'Worker —';
  // 可见文案 = 主状态 + 分隔 + Worker；aria-label 与可见文案同序同义，分隔符对读屏隐藏。
  badge.setAttribute('aria-label', label + '，' + workerLabel + '；' + title);
  badge.title = title;
  badge.replaceChildren();
  badge.appendChild(el('span', 'sa-badge-label', label));
  const sep = el('span', 'sa-badge-sep', '·');
  sep.setAttribute('aria-hidden', 'true');
  badge.appendChild(sep);
  const worker = el('span', 'sa-badge-worker', workerLabel);
  worker.title = '活跃 Worker 数量需 DSH 在线后由后端透出，当前无真实接口，不显示估算值';
  badge.appendChild(worker);
  if (!badge.isConnected) main.appendChild(badge);
}

/* 彻底摘除面板：摘监听、摘 backdrop、清状态。幂等；关闭与幽灵残留回收共用。
   opts.noFocus：回收残留时不把焦点还给已失活的上一个节点。 */
function resetSaPanel(opts) {
  const m = saState.panel;
  if (!m) return null;
  saState.panel = null;
  if (m.onKey) document.removeEventListener('keydown', m.onKey);
  if (m.backdrop && m.backdrop.parentElement) m.backdrop.remove();
  if (!opts || !opts.noFocus) {
    if (m.lastFocus && typeof m.lastFocus.focus === 'function') m.lastFocus.focus();
  }
  return m;
}

function closeRoleGroupsPanel() {
  resetSaPanel();
}

/* 面板是否真实在屏：状态存在且 backdrop 仍连接到文档。
   只看 saState.panel 会留幽灵态——backdrop 被外部摘掉后 panel 残留，再点徽章只会走关闭分支，
   面板永远打不开；因此「已开」必须以 DOM 连接为准。 */
function saPanelOpen() {
  const m = saState.panel;
  return !!(m && m.backdrop && m.backdrop.isConnected);
}

async function openRoleGroupsPanel() {
  // 已在屏 → 切换关闭。
  if (saPanelOpen()) { closeRoleGroupsPanel(); return; }
  // 状态残留但 DOM 已失（幽灵）：先回收残留监听与节点，再正常打开，不当成「已开」去 toggle。
  if (saState.panel) resetSaPanel({ noFocus: true });
  const backdrop = el('div', 'rg-backdrop');
  backdrop.id = 'rg-panel';
  const dialog = el('div', 'rg-dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'rg-title');
  const body = el('div', 'rg-body');
  dialog.appendChild(body);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);
  const m = { backdrop, body, lastFocus: document.activeElement, renderSeq: 0, onKey: null };
  saState.panel = m;
  const close = () => closeRoleGroupsPanel();
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  m.onKey = (e) => { if (e && e.key === 'Escape') { e.preventDefault(); close(); } };
  document.addEventListener('keydown', m.onKey);

  const seq = ++m.renderSeq;
  body.appendChild(el('div', 'rg-loading', '正在加载角色分组…'));
  await Promise.all([refreshRoleGroups(), refreshModelCatalog()]);
  if (saState.panel !== m || m.renderSeq !== seq || !m.backdrop.isConnected) return;
  renderRoleGroupsBody(m);
}

/* 面板状态提示行：成功/失败都只在面板内回显，不弹全局错误框。 */
function setSaStatus(el, text, isErr) {
  if (!el) return;
  el.hidden = false;
  el.textContent = text == null ? '' : String(text);
  el.classList.toggle('is-err', !!isErr);
}

/* 编排写操作：先取一次性 token，再发写请求。
   族口径对齐同文件桥运维写路由先例（pluginId 'bridge'、family 'service'，manifest actions 已声明）；
   若服务端后续给编排路由改绑其它 tokenFamily，此 action 随服务端真源调整。
   token 拿不到也继续发一次：路由自身门链会判定；前端只如实回显成败，不阻断按钮。 */
async function orchWrite(method, path, body) {
  const tok = await apiPost('/api/tokens', { pluginId: 'bridge', action: 'service' });
  const token = (tok && tok.ok === true && typeof tok.token === 'string') ? tok.token : null;
  const opts = { passthroughErrors: true };
  if (token) opts.token = token;
  return method === 'DELETE'
    ? await requestJson('DELETE', path, opts)
    : await apiPost(path, body || {}, opts);
}

/* 对话通道发送：先取 chat 族 token 再 POST /api/chat/send（body {text, key?}）。
   通道不可用（404 / token 失败 / 下游 503）降级为复制剪贴板 + 命令明文展示，仍可用、不报错。 */
async function sendViaChat(text, statusEl) {
  const tok = await apiPost('/api/tokens', { pluginId: 'chat', action: 'chat-reset' });
  const token = (tok && tok.ok === true && typeof tok.token === 'string') ? tok.token : null;
  if (token) {
    const res = await apiPost('/api/chat/send', { text }, { token, passthroughErrors: true });
    if (res && res.ok !== false) {
      setSaStatus(statusEl, '已发送：' + text + (res && res.reply ? ' · 桥回复：' + String(res.reply) : ''), false);
      return;
    }
  }
  const copied = await copyTextToClipboard(text);
  setSaStatus(statusEl, '对话通道不可用，命令已' + (copied.ok ? '复制到剪贴板' : '选中，请手动复制') + '：' + text, true);
}

function renderRoleGroupsBody(m) {
  const body = m.body;
  body.replaceChildren();

  const head = el('div', 'rg-head');
  const title = el('div', 'rg-title', '角色分组模型矩阵');
  title.id = 'rg-title';
  const closeBtn = el('button', 'rg-close tool-btn', '×');
  closeBtn.type = 'button';
  closeBtn.title = '关闭';
  closeBtn.setAttribute('aria-label', '关闭面板');
  closeBtn.addEventListener('click', () => closeRoleGroupsPanel());
  head.appendChild(title);
  head.appendChild(closeBtn);
  body.appendChild(head);

  const statusEl = el('div', 'rg-status');
  statusEl.hidden = true;

  if (!saState.reachable) {
    const rd = saState.readiness || {};
    const empty = el('div', 'rg-empty');
    empty.appendChild(el('span', 'empty-title', rd.phase === 'degraded' ? '心智核心等待就绪' : '心智核心后台同步中'));
    empty.appendChild(el('span', 'empty-meta', rd.reason || '脑区热重载中'));
    const opsText = rd.opsDetail || saState.probeError || '';
    if (opsText) {
      const details = document.createElement('details');
      details.className = 'empty-ops-details';
      const summary = el('summary', 'empty-hint', '运维诊断（仅后台查看）');
      details.appendChild(summary);
      details.appendChild(el('span', 'empty-meta', opsText));
      empty.appendChild(details);
    }
    body.appendChild(empty);
    body.appendChild(statusEl);
    return;
  }

  const entries = groupEntries();
  const tableWrap = el('div', 'rg-table-wrap');
  const table = el('table', 'rg-table');
  const thead = el('thead');
  const headRow = el('tr');
  ['组名', '当前模型', '思考强度', '绑定房间', '动作'].forEach((h) => {
    headRow.appendChild(el('th', 'rg-th', h));
  });
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = el('tbody');
  entries.forEach((g) => tbody.appendChild(buildGroupRow(m, g, entries, statusEl)));
  table.appendChild(tbody);
  tableWrap.appendChild(table);
  body.appendChild(tableWrap);

  body.appendChild(buildUpsertForm(m, statusEl));
  body.appendChild(buildSlashRow(statusEl));
  body.appendChild(buildResetRow(statusEl));
  body.appendChild(statusEl);
}

function buildGroupRow(m, g, entries, statusEl) {
  const row = el('tr', 'rg-row');
  const builtin = isBuiltinGroup(g);

  const nameCell = el('td', 'rg-cell rg-cell-name');
  nameCell.appendChild(el('span', 'rg-name', g.name || g.id));
  if (builtin) nameCell.appendChild(el('span', 'rg-tag-builtin', '内置'));
  nameCell.appendChild(el('div', 'rg-group-id', g.id));
  row.appendChild(nameCell);

  const model = g.model && typeof g.model === 'object' ? g.model : null;
  const modelCell = el('td', 'rg-cell');
  modelCell.appendChild(el('span', 'rg-model', model ? (String(model.provider || '') + '/' + String(model.model || '')) : '跟随全局默认'));
  row.appendChild(modelCell);

  const effortCell = el('td', 'rg-cell');
  effortCell.appendChild(el('span', 'rg-effort', (model && model.reasoningEffort) ? String(model.reasoningEffort) : '—（跟随全局）'));
  row.appendChild(effortCell);

  const members = Array.isArray(g.members) ? g.members : [];
  const memCell = el('td', 'rg-cell rg-cell-members');
  const memCount = el('button', 'rg-members');
  memCount.type = 'button';
  memCount.textContent = String(members.length) + ' 房间';
  const memList = el('div', 'rg-member-list');
  memList.hidden = true;
  if (members.length === 0) {
    memList.appendChild(el('div', 'rg-member', '—'));
  } else {
    members.forEach((mk) => memList.appendChild(el('div', 'rg-member', maskMemberKey(mk))));
  }
  memCount.title = members.map(maskMemberKey).join('\n');
  memCount.addEventListener('click', () => { memList.hidden = !memList.hidden; });
  memCell.appendChild(memCount);
  memCell.appendChild(memList);
  row.appendChild(memCell);

  const actCell = el('td', 'rg-cell rg-actions');
  const modelBtn = el('button', 'rg-btn', '换模型');
  modelBtn.type = 'button';
  const assignBtn = el('button', 'rg-btn', '归组');
  assignBtn.type = 'button';
  const delBtn = el('button', 'rg-btn rg-btn-danger', '删除');
  delBtn.type = 'button';
  if (builtin) {
    delBtn.disabled = true;
    delBtn.title = '内置组不允许删除';
  }
  actCell.appendChild(modelBtn);
  actCell.appendChild(assignBtn);
  actCell.appendChild(delBtn);
  row.appendChild(actCell);

  const expRow = el('tr', 'rg-expander-row');
  const expCell = el('td', 'rg-expander');
  expCell.colSpan = 5;
  expRow.appendChild(expCell);

  modelBtn.addEventListener('click', () => {
    expCell.replaceChildren();
    expCell.appendChild(buildModelExpander(m, g, expCell, statusEl));
  });
  assignBtn.addEventListener('click', () => {
    expCell.replaceChildren();
    expCell.appendChild(buildAssignExpander(m, g, entries, expCell, statusEl));
  });
  if (!builtin) {
    delBtn.addEventListener('click', () => {
      if (delBtn.dataset.armed !== '1') {
        delBtn.dataset.armed = '1';
        delBtn.textContent = '确认删除？';
        return;
      }
      deleteGroup(g, statusEl, () => { refreshRoleGroups().then(() => renderRoleGroupsBody(m)); });
    });
  }

  const frag = document.createDocumentFragment();
  frag.appendChild(row);
  frag.appendChild(expRow);
  return frag;
}

function rgOption(value, text) {
  const opt = document.createElement('option');
  opt.value = value;
  opt.textContent = String(text == null ? '' : text);
  return opt;
}

function rgField(labelText, control) {
  const label = el('label', 'rg-field');
  label.appendChild(el('span', 'rg-field-label', labelText));
  label.appendChild(control);
  return label;
}

/* 目录不可用时的兜底：显式 provider/model 两个文本框 + 可选思考强度。 */
function buildManualModelEditor(model, allowEmpty) {
  const current = model && typeof model === 'object' ? model : null;
  const provider = el('input', 'rg-input');
  provider.type = 'text';
  provider.placeholder = 'provider-id';
  provider.value = current && current.provider ? String(current.provider) : '';
  const modelInput = el('input', 'rg-input');
  modelInput.type = 'text';
  modelInput.placeholder = 'model-id';
  modelInput.value = current && current.model ? String(current.model) : '';
  const effort = el('input', 'rg-input');
  effort.type = 'text';
  effort.placeholder = '思考强度（可留空）';
  effort.value = current && current.reasoningEffort ? String(current.reasoningEffort) : '';
  const box = el('div', 'rg-model-editor');
  box.appendChild(el('span', 'rg-group-id', allowEmpty ? '模型目录不可用，可留空或手动指定' : '模型目录不可用，手动指定 provider 与模型'));
  box.appendChild(rgField('Provider', provider));
  box.appendChild(rgField('模型', modelInput));
  box.appendChild(rgField('思考强度', effort));
  return {
    node: box,
    read: () => {
      const providerId = provider.value.trim();
      const modelId = modelInput.value.trim();
      if (!providerId && !modelId && allowEmpty) return null;
      if (!providerId || !modelId) return false;
      const value = { provider: providerId, model: modelId };
      const effortId = effort.value.trim();
      if (effortId) value.reasoningEffort = effortId;
      return value;
    }
  };
}

/* 目录可用时的三联动：Provider → 模型 → 思考强度；当前值不在目录里也保留为可选项。 */
function buildCatalogModelEditor(model, allowEmpty) {
  const current = model && typeof model === 'object' ? model : null;
  const providerSelect = el('select', 'rg-select');
  providerSelect.setAttribute('aria-label', 'Provider');
  const modelSelect = el('select', 'rg-select');
  modelSelect.setAttribute('aria-label', '模型');
  const effortSelect = el('select', 'rg-select');
  effortSelect.setAttribute('aria-label', '思考强度');
  const box = el('div', 'rg-model-editor');
  box.appendChild(rgField('Provider', providerSelect));
  box.appendChild(rgField('模型', modelSelect));
  box.appendChild(rgField('思考强度', effortSelect));

  const fillProviders = () => {
    providerSelect.replaceChildren();
    providerSelect.appendChild(rgOption('', allowEmpty ? '跟随全局默认' : '请选择 Provider'));
    for (const group of modelCatalogGroups()) {
      providerSelect.appendChild(rgOption(group.id, group.name + '（' + group.id + '）'));
    }
    const wanted = current && current.provider ? String(current.provider) : '';
    if (wanted && !catalogGroup(wanted)) providerSelect.appendChild(rgOption(wanted, wanted + '（目录中未找到）'));
    providerSelect.value = wanted || '';
  };

  const fillModels = () => {
    modelSelect.replaceChildren();
    const providerId = providerSelect.value;
    const group = providerId ? catalogGroup(providerId) : null;
    if (!group) {
      modelSelect.appendChild(rgOption('', '先选 Provider'));
      modelSelect.disabled = true;
      return;
    }
    modelSelect.disabled = false;
    for (const item of group.models) {
      modelSelect.appendChild(rgOption(item.id, item.name + '（' + item.id + '）'));
    }
    const wanted = current && current.model ? String(current.model) : '';
    if (wanted && !group.models.some((item) => item.id === wanted)) {
      modelSelect.appendChild(rgOption(wanted, wanted + '（目录中未找到）'));
    }
    if (wanted && Array.from(modelSelect.options).some((opt) => opt.value === wanted)) {
      modelSelect.value = wanted;
    } else if (modelSelect.options.length) {
      modelSelect.selectedIndex = 0;
    }
  };

  const fillEfforts = () => {
    effortSelect.replaceChildren();
    const providerId = providerSelect.value;
    const provider = providerId ? catalogGroup(providerId) : null;
    const modelItem = provider ? provider.models.find((item) => item.id === modelSelect.value) : null;
    effortSelect.disabled = !modelItem;
    effortSelect.appendChild(rgOption('', '默认（模型自行决定）'));
    if (!modelItem) return;
    const efforts = catalogEfforts(modelItem);
    for (const item of efforts) {
      effortSelect.appendChild(rgOption(item.id, item.name + '（' + item.id + '）'));
    }
    const stored = current && current.reasoningEffort ? String(current.reasoningEffort) : '';
    const wanted = stored && efforts.some((item) => item.id === stored)
      ? stored
      : (efforts.find((item) => item.id !== 'off') || {}).id || '';
    if (stored && !efforts.some((item) => item.id === stored)) {
      effortSelect.appendChild(rgOption(stored, stored + '（目录中未找到）'));
    }
    effortSelect.value = wanted;
  };

  fillProviders();
  fillModels();
  fillEfforts();
  providerSelect.addEventListener('change', () => { fillModels(); fillEfforts(); });
  modelSelect.addEventListener('change', fillEfforts);

  return {
    node: box,
    read: () => {
      const providerId = providerSelect.value.trim();
      const modelId = modelSelect.value.trim();
      if (!providerId && !modelId && allowEmpty) return null;
      if (!providerId || !modelId) return false;
      const value = { provider: providerId, model: modelId };
      const effortId = effortSelect.value.trim();
      if (effortId) value.reasoningEffort = effortId;
      return value;
    }
  };
}

/* 目录优先走三联动；目录为空 / 离线自动退回手动输入。 */
function buildModelEditor(model, allowEmpty) {
  return modelCatalogGroups().length
    ? buildCatalogModelEditor(model, allowEmpty)
    : buildManualModelEditor(model, allowEmpty);
}

function buildModelExpander(m, g, expCell, statusEl) {
  const box = el('div', 'rg-expander-box');
  const editor = buildModelEditor(g.model, false);
  rgSelection.groupId = g.id;
  rgSelection.provider = g.model && g.model.provider ? String(g.model.provider) : '';
  rgSelection.model = g.model && g.model.model ? String(g.model.model) : '';
  rgSelection.reasoningEffort = g.model && g.model.reasoningEffort ? String(g.model.reasoningEffort) : '';
  const okBtn = el('button', 'rg-btn rg-btn-primary', '确定');
  okBtn.type = 'button';
  const resetBtn = el('button', 'rg-btn', '恢复默认');
  resetBtn.type = 'button';
  const cancelBtn = el('button', 'rg-btn', '取消');
  cancelBtn.type = 'button';
  const apply = (model) => {
    void orchWrite('POST', ORCH.model(g.id), { model }).then((res) => {
      if (res && res.ok !== false) {
        setSaStatus(statusEl, model ? ('已更新分组 ' + g.id + ' 的模型') : ('已恢复分组 ' + g.id + ' 为全局默认'), false);
        refreshRoleGroups().then(() => renderRoleGroupsBody(m));
      } else {
        setSaStatus(statusEl, '模型更新失败：' + ((res && res.error) || '未知错误'), true);
      }
    });
  };
  okBtn.addEventListener('click', () => {
    const model = editor.read();
    if (!model) { setSaStatus(statusEl, '请选择 Provider 与模型，或用「恢复默认」清空分组模型', true); return; }
    rgSelection.groupId = g.id;
    rgSelection.provider = model.provider;
    rgSelection.model = model.model;
    rgSelection.reasoningEffort = model.reasoningEffort || '';
    apply(model);
  });
  resetBtn.addEventListener('click', () => apply(null));
  cancelBtn.addEventListener('click', () => expCell.replaceChildren());
  box.appendChild(editor.node);
  box.appendChild(okBtn);
  box.appendChild(resetBtn);
  box.appendChild(cancelBtn);
  return box;
}

function buildAssignExpander(m, g, entries, expCell, statusEl) {
  const box = el('div', 'rg-expander-box');
  const input = el('input', 'rg-input');
  input.type = 'text';
  input.placeholder = '房间 key（group:xxx / private:xxx）';
  const select = el('select', 'rg-select');
  entries.forEach((e) => {
    const opt = document.createElement('option');
    opt.value = e.id;
    opt.textContent = (e.name || e.id) + '（' + e.id + '）';
    select.appendChild(opt);
  });
  select.value = g.id;
  rgSelection.groupId = g.id;
  input.addEventListener('input', () => { rgSelection.memberKey = input.value.trim(); });
  select.addEventListener('change', () => { rgSelection.groupId = select.value; });
  const okBtn = el('button', 'rg-btn rg-btn-primary', '确定');
  okBtn.type = 'button';
  const cancelBtn = el('button', 'rg-btn', '取消');
  cancelBtn.type = 'button';
  okBtn.addEventListener('click', () => {
    const memberKey = input.value.trim();
    const groupId = select.value;
    if (!memberKey || !groupId) { setSaStatus(statusEl, '请填写房间 key 并选择目标组', true); return; }
    void orchWrite('POST', ORCH.assign, { memberKey, groupId }).then((res) => {
      if (res && res.ok !== false) {
        setSaStatus(statusEl, '已把 ' + maskMemberKey(memberKey) + ' 归入 ' + groupId, false);
        refreshRoleGroups().then(() => renderRoleGroupsBody(m));
      } else {
        setSaStatus(statusEl, '归组失败：' + ((res && res.error) || '未知错误'), true);
      }
    });
  });
  cancelBtn.addEventListener('click', () => expCell.replaceChildren());
  box.appendChild(input);
  box.appendChild(select);
  box.appendChild(okBtn);
  box.appendChild(cancelBtn);
  return box;
}

function buildUpsertForm(m, statusEl) {
  const wrap = el('div', 'rg-form');
  wrap.appendChild(el('div', 'rg-section-title', '新增 / 更新组'));
  const idInput = el('input', 'rg-input');
  idInput.type = 'text';
  idInput.placeholder = '组 id（小写字母 / 数字 / 连字符）';
  const nameInput = el('input', 'rg-input');
  nameInput.type = 'text';
  nameInput.placeholder = '组名称';
  const modelEditor = buildModelEditor(null, true);
  const okBtn = el('button', 'rg-btn rg-btn-primary', '保存组');
  okBtn.type = 'button';
  okBtn.addEventListener('click', () => {
    const groupId = idInput.value.trim();
    const name = nameInput.value.trim();
    const model = modelEditor.read();
    if (!groupId || !name) { setSaStatus(statusEl, '组 id 与名称必填', true); return; }
    if (model === false) { setSaStatus(statusEl, '请同时选择 Provider 与模型，或全部留空跟随默认', true); return; }
    void (async () => {
      const res = await orchWrite('POST', ORCH.upsert, { groupId, name });
      if (!res || res.ok === false) {
        setSaStatus(statusEl, '保存组失败：' + ((res && res.error) || '未知错误'), true);
        return;
      }
      if (model) {
        const modelRes = await orchWrite('POST', ORCH.model(groupId), { model });
        if (!modelRes || modelRes.ok === false) {
          setSaStatus(statusEl, '组已保存，但模型设置失败：' + ((modelRes && modelRes.error) || '未知错误'), true);
          refreshRoleGroups().then(() => renderRoleGroupsBody(m));
          return;
        }
      }
      setSaStatus(statusEl, '已保存组 ' + groupId, false);
      refreshRoleGroups().then(() => renderRoleGroupsBody(m));
    })();
  });
  wrap.appendChild(idInput);
  wrap.appendChild(nameInput);
  wrap.appendChild(modelEditor.node);
  wrap.appendChild(okBtn);
  return wrap;
}

function deleteGroup(g, statusEl, onDone) {
  void orchWrite('DELETE', ORCH.remove(g.id)).then((res) => {
    if (res && res.ok !== false) {
      setSaStatus(statusEl, '已删除组 ' + g.id, false);
      onDone();
    } else {
      setSaStatus(statusEl, '删除组失败：' + ((res && res.error) || '未知错误'), true);
    }
  });
}

function buildSlashRow(statusEl) {
  const wrap = el('div', 'rg-slash');
  wrap.appendChild(el('div', 'rg-section-title', '斜杠入口'));
  const row = el('div', 'rg-slash-buttons');
  const cmdPreview = el('code', 'rg-cmd');
  cmdPreview.hidden = true;

  const mkBtn = (key) => {
    const c = SLASH_COMMANDS[key];
    const btn = el('button', 'rg-btn', c.label);
    btn.type = 'button';
    btn.title = c.hint;
    btn.addEventListener('click', () => {
      let cmd = '';
      if (key === 'assign') {
        if (!rgSelection.memberKey || !rgSelection.groupId) {
          setSaStatus(statusEl, '请先在分组行的「归组」展开里选择房间与目标组', true);
          return;
        }
        cmd = c.build({ memberKey: rgSelection.memberKey, groupId: rgSelection.groupId });
      } else if (key === 'model') {
        if (!rgSelection.groupId || !rgSelection.model) {
          setSaStatus(statusEl, '请先在分组行的「换模型」展开里选择分组并填写模型', true);
          return;
        }
        cmd = c.build({ groupId: rgSelection.groupId, model: rgSelection.model });
      } else {
        cmd = c.build({});
      }
      cmdPreview.textContent = cmd;
      cmdPreview.hidden = false;
      void sendViaChat(cmd, statusEl);
    });
    return btn;
  };

  ['groups', 'tickets', 'assign', 'model'].forEach((k) => row.appendChild(mkBtn(k)));
  wrap.appendChild(row);
  wrap.appendChild(cmdPreview);
  return wrap;
}

function buildResetRow(statusEl) {
  const wrap = el('div', 'rg-reset');
  wrap.appendChild(el('div', 'rg-section-title', '会话重置'));
  const row = el('div', 'rg-reset-row');

  const resetBtn = el('button', 'rg-btn', '重置当前房 (/reset)');
  resetBtn.type = 'button';
  resetBtn.title = SLASH_COMMANDS.reset.hint;
  resetBtn.addEventListener('click', () => void sendViaChat(SLASH_COMMANDS.reset.build({}), statusEl));

  const masterBtn = el('button', 'rg-btn rg-btn-warn', '重置主脑 (/reset master)');
  masterBtn.type = 'button';
  masterBtn.title = SLASH_COMMANDS.resetMaster.hint;
  let armed = false;
  masterBtn.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      masterBtn.textContent = '确认重建主脑？再点一次';
      setSaStatus(statusEl, '重建唯一主脑会丢弃现有主脑会话上下文；确认请再点一次', true);
      return;
    }
    armed = false;
    masterBtn.textContent = '重置主脑 (/reset master)';
    void sendViaChat(SLASH_COMMANDS.resetMaster.build({}), statusEl);
  });

  const desc = el('div', 'rg-reset-desc', '「重置当前房」只清当前房间上下文，主脑不受影响；「重置主脑」重建唯一主脑，属于重后果操作。');
  row.appendChild(resetBtn);
  row.appendChild(masterBtn);
  wrap.appendChild(row);
  wrap.appendChild(desc);
  return wrap;
}

/* 模块兜底元数据表（非真源）：导航标题/副标题/图标/阶段/featureIds 优先取后端清单透出的
   record.pageMeta；此表仅在 pageMeta 缺字段、或后端未透出时回落。页面体在 plugins/<id>/ui.js。 */

const MODULES = [
  { id: 'overview', title: '总览', sub: '全局状态 · 服务探测', icon: 'grid', stage: 'now', featureIds: [], args: '--all' },
  { id: 'console', title: '控制台', sub: '日志流 · 三源筛选', icon: 'terminal', stage: 'P1', featureIds: [], args: '--src=qq-bridge' },
  { id: 'timeline', title: '时间线', sub: '事件脉络 · 按时间排列', icon: 'clock', stage: 'P1', featureIds: [], args: '--limit=50' },
  { id: 'snowluma', title: 'SnowLuma', sub: '反代服务 · 镜像 P2', icon: 'layers', stage: 'P2', featureIds: ['snowlumaMirror'], args: '--mirror=p2' },
  { id: 'tts', title: '语音合成', sub: 'Breeze TTS 2 · LoRA r4-500', icon: 'layers', stage: 'now', featureIds: [], args: '--voice=synth' },
  { id: 'monitor', title: '监看', sub: '监看镜像 · 本机 3150 → 镜像 3151', icon: 'monitor', stage: 'P2', featureIds: ['monitorMirror'], args: '--mirror=3151' },
  { id: 'archive', title: '存档', sub: '持续备份 · P3 接入', icon: 'archive', stage: 'P3', featureIds: ['continuityBackup'], args: '--backup=continuous' },
  { id: 'gate', title: '动作闸', sub: '受控动作 · 全部默认关闭', icon: 'shield', stage: 'P2', featureIds: ['bridgeSwitch'], args: '--gate=readwrite' },
  { id: 'guardian', title: '看守守护', sub: '看守兜底 · 接管/交还', icon: 'shield', stage: 'P3', featureIds: [], args: '--adopt=none' },
  { id: 'vivian', title: 'DSH', sub: '智能体运行面 · 托管呈现', icon: 'terminal', stage: 'P2', featureIds: [], args: '--self=runtime' },
  { id: 'low-power', title: '态势感知', sub: '挡位总览 · 感知遥测 · 跨房态势流', icon: 'low-power', stage: 'P4', featureIds: [], args: '--awareness=all' },
  { id: 'chat', title: '对话', sub: 'VIVIAN 直聊 · 模型与会话控制', icon: 'terminal', stage: 'now', featureIds: [], args: '--session=console:owner' },
  { id: 'mood', title: '情绪', sub: '情绪统计 · P4 接入', icon: 'heart', stage: 'P4', featureIds: [], args: '--emotion=all' },
  { id: 'see', title: '陪看', sub: '陪看会话 · P4 接入', icon: 'eye', stage: 'P4', featureIds: [], args: '--session=current' },
  { id: 'bridge', title: '桥切换', sub: '当前桥状态 · 切换受控', icon: 'swap', stage: 'P2', featureIds: ['bridgeSwitch'], args: '--switch=status' },
  { id: 'handoff', title: '双端切换', sub: '单 VIVIAN 活跃持有 · 手动授权切换 · 存档点与局域网互通', icon: 'swap', stage: 'P4', featureIds: [], args: '--handoff=status' },
  { id: 'anywhere', title: '远程手机', sub: '手机侧随时接入 · P4 接入', icon: 'monitor', stage: 'P4', featureIds: [], args: '--anywhere=remote' },
  { id: 'settings', title: '设置', sub: '运行信息 · 接口 · 开关 · 诊断', icon: 'gear', stage: 'now', featureIds: [], args: '--info=all' },
  { id: 'plugins', title: '插件', sub: '插件清单 · 启用/校验/重载（P2）', icon: 'puzzle', stage: 'P2', featureIds: [], args: '--list=all' },
  { id: 'contract', title: '插件契约', sub: '契约 v1.1 · 从源码推导', icon: 'braces', stage: 'now', featureIds: [], args: '--spec' },
];

/* 动态加载页面 ui.js（唯一一处真动态 import，id 先过正则校验） */

const uiCache = new Map();

async function loadUi(id) {
  if (!/^[a-z0-9-]{1,32}$/.test(id)) throw new Error('非法插件 id');
  if (uiCache.has(id)) return uiCache.get(id);
  const mod = await import('/plugins/' + id + '/ui.js');
  uiCache.set(id, mod);
  return mod;
}

/* 路由与导航 */

function hashId() { return (location.hash || '').replace(/^#/, ''); }

/* 后端插件记录 → 导航条目（§13.2：优先取后端透出的 pageMeta 自描述；缺字段再回落 MODULES 兜底表） */
function entryFromPlugin(p) {
  const mod = MODULES.find((x) => x.id === p.id);
  const pm = p && p.pageMeta && typeof p.pageMeta === 'object' ? p.pageMeta : null;
  const pmIcon = pm && ICONS[pm.icon] ? pm.icon : null;
  return {
    id: p.id,
    title: (pm && pm.title) || p.name || (mod ? mod.title : p.id),
    sub: (pm && pm.sub) || (mod ? mod.sub : '插件目录已发现 · 界面未内置'),
    icon: pmIcon || (ICONS[p.icon] ? p.icon : 'grid'),
    stage: (pm && pm.stage) || (mod ? mod.stage : (p.stage || 'P2')),
    featureIds: Array.isArray(pm && pm.featureIds) ? pm.featureIds : (mod ? mod.featureIds : (Array.isArray(p.featureIds) ? p.featureIds : [])),
    actions: Array.isArray(p.actions) ? p.actions : (mod && Array.isArray(mod.actions) ? mod.actions : []),
    compatibleOnHost: p.compatibleOnHost !== false,
    navCategory: typeof p.navCategory === 'string' ? p.navCategory : (mod ? mod.navCategory : null),
    topologyRole: typeof p.topologyRole === 'string' ? p.topologyRole : null,
    chrome: p.chrome && typeof p.chrome === 'object' ? p.chrome : null,
    args: mod ? mod.args : '',
  };
}

/* 全量条目（路由解析与直达用，不受隐藏/排序偏好影响）：
   - 首屏 / 数据未到（state.plugins === null）：先全量渲染 MODULES，不白屏；
   - 数据到达后：只取 enabled === true 的项，顺序按 MODULES 声明顺序；
     注册表外的新插件追加在后（按 order 稳定排序）。 */
function allEntries() {
  const entries = [];
  const seen = new Set();
  const push = (entry) => {
    if (!entry || !entry.id || seen.has(entry.id)) return;
    seen.add(entry.id);
    entries.push(entry);
  };
  if (!Array.isArray(state.plugins)) { MODULES.forEach((m) => push({ ...m })); return entries; }
  const enabled = new Map();
  state.plugins.forEach((p) => { if (p && p.enabled === true) enabled.set(p.id, p); });
  MODULES.forEach((m) => {
    const p = enabled.get(m.id);
    if (p) push(entryFromPlugin(p));
  });
  const known = new Set(MODULES.map((m) => m.id));
  const extra = [...enabled.values()].filter((p) => !known.has(p.id));
  extra.sort((a, b) => (a.order == null ? 999 : a.order) - (b.order == null ? 999 : b.order));
  extra.forEach((p) => push(entryFromPlugin(p)));
  return entries;
}

/* 可见条目（仅侧栏渲染用）：在全量之上应用 nav.order 重排 + nav.hidden 过滤。
   - 排序串里未出现的条目（新插件）按全量派生顺序追加末尾；串里未知 id 忽略；
   - 隐藏只作用于侧栏，currentFromHash / goModule 仍走全量层，直达不受影响；
   - 降级（available=false）时原样返回全量。 */
function visibleEntries() {
  // 导航移除项（settings / contract）只留在全量层供直达，不进侧栏；偏好串里残留同样忽略。
  const all = allEntries().filter((m) => !NAV_SUPPRESSED.has(m.id));
  if (!navPrefs.available) return all;
  const order = splitNavIds(navPrefs.order);
  const hidden = new Set(splitNavIds(navPrefs.hidden));
  if (order.length === 0 && hidden.size === 0) return all;
  const byId = new Map(all.map((m) => [m.id, m]));
  const out = [];
  const seen = new Set();
  order.forEach((id) => {
    if (seen.has(id) || NAV_SUPPRESSED.has(id)) return; // 重复 id / 已移除项按首次出现保留，避免重复 DOM id
    const m = byId.get(id);
    if (m && !hidden.has(id)) { out.push(m); seen.add(id); }
  });
  all.forEach((m) => {
    if (!seen.has(m.id) && !hidden.has(m.id)) out.push(m);
  });
  return out;
}

/* 导航条目（侧栏层，沿用旧名供 renderNav / patchNav / 自测句柄调用）。 */
function navEntries() {
  return visibleEntries();
}

/* 解析 hash 为 { moduleId, section, raw, redirected }；旧别名在此一处收口，
   不在各路由函数里重复判断。section 为 help/ 后第一段；未知名目仍透传，由页面自解析。 */
function resolveHash(raw) {
  const h = (raw || '').trim().replace(/^#/, '');
  if (h === 'contract') {
    return { moduleId: HELP_MODULE_ID, section: 'schema', raw: HELP_HASH_PREFIX + '/schema', redirected: true };
  }
  if (h === 'settings') {
    /* W58：直达设置悬浮窗；不再重定向到帮助页，避免打断当前页面。 */
    return { moduleId: null, section: 'settings', raw: 'settings', redirected: false, modal: true };
  }
  if (h === 'archive/memory') {
    return { moduleId: 'archive', section: 'memory', raw: 'archive/memory', redirected: false };
  }
  if (h === HELP_HASH_PREFIX || h.startsWith(HELP_HASH_PREFIX + '/')) {
    const rest = h.slice((HELP_HASH_PREFIX + '/').length);
    const section = rest ? rest.split('/')[0] : null;
    return { moduleId: HELP_MODULE_ID, section, raw: h, redirected: false };
  }
  return { moduleId: h, section: null, raw: h, redirected: false };
}

/* 帮助页 hash 派生：真身模块 contract 对外一律写作 help[/<section>]。 */
function helpHashFor(section) {
  return section ? HELP_HASH_PREFIX + '/' + section : HELP_HASH_PREFIX;
}

function currentFromHash() {
  const parsed = resolveHash(hashId());
  const entries = allEntries();
  return entries.find((m) => m.id === parsed.moduleId)
    || entries.find((m) => m.id === parsed.raw)
    || entries[0];
}

/* 折叠隐藏既有语义（hidden）也落到行内 display，避免 .side-item 的 display:flex 盖掉 [hidden] */
function setNavEntryVisible(node, visible) {
  if (!node) return;
  node.hidden = !visible;
  node.style.display = visible ? '' : 'none';
}

/* 图标键解析：18 个内置页优先用与 id 同名的专属图标（彻底摆脱旧 pageMeta.icon 撞车）；
   动态插件没有专属键时回落其 pageMeta.icon，再回落 grid。 */
function navIconKey(m) {
  if (m && m.id === 'vivian' && ICONS.dsh) return 'dsh';
  if (m && typeof m.id === 'string' && ICONS[m.id]) return m.id;
  if (m && typeof m.icon === 'string' && ICONS[m.icon]) return m.icon;
  return 'grid';
}

function buildNavButton(m) {
  const btn = el('button', 'side-item');
  btn.type = 'button';
  btn.id = 'nav-' + m.id;
  btn.setAttribute('aria-label', m.title);
  btn.title = m.title;
  btn.appendChild(sideiconSvg(navIconKey(m)));
  btn.appendChild(el('span', 'side-title', m.title));
  if (m.compatibleOnHost === false) {
    btn.classList.add('is-incompatible');
    btn.appendChild(el('span', 'tag nav-host-tag', 'PC专用'));
    btn.title = m.title + ' · PC专用（当前宿主可能无法运行，仍可切页查看）';
  }
  btn.addEventListener('click', () => goModule(m.id));
  return btn;
}

function syncNavActive(btn, m) {
  const curId = state.current ? state.current.id : '';
  const active = !!(curId && (curId === m.id || hubParentId(curId) === m.id));
  btn.classList.toggle('is-active', active);
  if (active) btn.setAttribute('aria-current', 'page');
  else btn.removeAttribute('aria-current');
}

/* ---- 触屏底部导航与「更多模块」抽屉（仅 ≤820px / coarse pointer 启用） ----
   DOM 全部 createElement + textContent；桌面不改变侧栏结构，只保留 hidden 的更多按钮。 */
const TOUCH_MEDIA = '(max-width: 820px), (max-width: 1024px) and (pointer: coarse)';
let touchDrawerSig = '';

function isTouchLayout() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia(TOUCH_MEDIA).matches;
}

function closeTouchDrawer() {
  const drawer = $('touch-drawer');
  const more = $('touch-more');
  if (drawer) drawer.hidden = true;
  if (more) more.setAttribute('aria-expanded', 'false');
}

function openTouchDrawer() {
  if (!isTouchLayout()) return;
  const drawer = $('touch-drawer');
  const more = $('touch-more');
  if (!drawer) return;
  renderTouchDrawer();
  drawer.hidden = false;
  if (more) more.setAttribute('aria-expanded', 'true');
  const close = drawer.querySelector('.touch-drawer-close');
  if (close) close.focus();
}

function toggleTouchDrawer() {
  const drawer = $('touch-drawer');
  if (!drawer) return;
  if (drawer.hidden) openTouchDrawer(); else closeTouchDrawer();
}

function touchEntryActive(m) {
  const curId = state.current ? state.current.id : '';
  return !!(curId && (curId === m.id || hubParentId(curId) === m.id));
}

function syncTouchDrawerActive() {
  const drawer = $('touch-drawer');
  if (!drawer) return;
  drawer.querySelectorAll('.touch-drawer-item').forEach((item) => {
    if (touchEntryActive({ id: item.dataset.navId })) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
}

function renderTouchDrawer() {
  const drawer = $('touch-drawer');
  if (!drawer || !isTouchLayout()) return;
  const entries = navEntries();
  const sig = entries.map((m) => m.id + (m.compatibleOnHost === false ? '!' : '')).join('|')
    + '#' + (state.current ? state.current.id : '');
  if (sig === touchDrawerSig && drawer.firstChild) return;
  touchDrawerSig = sig;
  drawer.replaceChildren();

  const panel = el('div', 'touch-drawer-panel');
  const head = el('div', 'touch-drawer-head');
  head.appendChild(el('span', null, '更多模块'));
  const close = el('button', 'touch-drawer-close', '关闭');
  close.type = 'button';
  close.addEventListener('click', closeTouchDrawer);
  head.appendChild(close);

  const list = el('div', 'touch-drawer-list');
  entries.forEach((m) => {
    const item = el('button', 'touch-drawer-item');
    item.type = 'button';
    item.dataset.navId = m.id;
    item.setAttribute('aria-label', m.title + (m.compatibleOnHost === false ? ' · PC专用' : ''));
    item.appendChild(sideiconSvg(navIconKey(m)));
    item.appendChild(el('span', 'side-title', m.title));
    if (m.compatibleOnHost === false) {
      item.classList.add('is-incompatible');
      item.appendChild(el('span', 'tag nav-host-tag', 'PC专用'));
    }
    if (touchEntryActive(m)) item.setAttribute('aria-current', 'page');
    item.addEventListener('click', () => {
      closeTouchDrawer();
      goModule(m.id);
    });
    list.appendChild(item);
  });

  panel.appendChild(head);
  panel.appendChild(list);
  drawer.appendChild(panel);
}

function syncTouchPrimary() {
  const nav = $('side-nav');
  if (!nav) return;
  const entries = navEntries();
  const primary = entries.slice(0, 4).map((m) => m.id);
  const activeId = state.current ? state.current.id : '';
  if (activeId && !primary.includes(activeId)) {
    if (primary.length >= 4) primary[primary.length - 1] = activeId;
    else primary.push(activeId);
  }
  nav.querySelectorAll('.side-item').forEach((btn) => {
    const id = btn.id ? btn.id.slice(4) : '';
    btn.classList.toggle('is-touch-primary', primary.includes(id));
  });
}

function syncTouchLayout() {
  const touch = isTouchLayout();
  const more = $('touch-more');
  if (more) more.hidden = !touch;
  applyRailState();
  if (!touch) {
    closeTouchDrawer();
    const nav = $('side-nav');
    if (nav) nav.querySelectorAll('.side-item').forEach((btn) => btn.classList.remove('is-touch-primary'));
  } else {
    syncTouchPrimary();
    renderTouchDrawer();
  }
  patchNav();
}

function initTouchLayout() {
  const more = $('touch-more');
  if (more) {
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleTouchDrawer();
    });
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mq = window.matchMedia(TOUCH_MEDIA);
    const onChange = () => syncTouchLayout();
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onChange);
  }
  syncTouchLayout();
}

/* ---- 侧栏单游标（S2 接线）：attachCursor 来自 motion.js，配套样式来自 side-cursor.css ----
   renderNav 会 replaceChildren 清掉游标，patchNav 用条目签名决定重建还是只更新激活索引。
   motion=off / reduced-motion 不装配（激活态仍由 .side-item.is-active 底色高亮可辨）。 */
let navCursor = null;
let navCursorSig = '';
function syncNavCursor() {
  if (isTouchLayout() || !motionAllowed()) {
    if (navCursor) { navCursor.destroy(); navCursor = null; navCursorSig = ''; }
    return;
  }
  const nav = $('side-nav');
  if (!nav) return;
  // 组头是 button.nav-group-head，天然不进 .side-item 序列；折叠组条目不进游标序列
  const items = [...nav.querySelectorAll('.side-item')].filter((b) => !b.hidden);
  if (!items.length) {
    if (navCursor) { navCursor.destroy(); navCursor = null; navCursorSig = ''; }
    return;
  }
  const sig = items.map((b) => b.id).join('|');
  if (!navCursor || sig !== navCursorSig || !navCursor.cursor.isConnected) {
    if (navCursor) navCursor.destroy();
    navCursor = attachCursor(nav, items, { token: 'SNAPPY', glowIdleMs: 120 });
    navCursorSig = sig;
  }
  const idx = items.findIndex((b) => b.classList.contains('is-active'));
  // 激活路由被折叠在组里：游标标 is-hidden-by-collapse，避免 offsetTop=0 跳顶
  const cursorNode = navCursor && navCursor.cursor ? navCursor.cursor : nav.querySelector('.side-cursor');
  if (cursorNode && cursorNode.classList) cursorNode.classList.toggle('is-hidden-by-collapse', idx < 0);
  if (idx >= 0) navCursor.setActive(idx);
}

/* ---- 侧栏分组与收拢（组头、多组折叠、rail 态、偏好落盘） ---- */
let navStructureSig = '';

function navRailOn() {
  const app = $('app');
  return !!(app && app.classList.contains('is-rail'));
}

/* 当前可见条目按分类分组；触屏布局不出组头（单层扁平，与底部导航一致） */
function navGroups() {
  const entries = navEntries();
  if (isTouchLayout()) return [{ id: null, title: '', entries }];
  const buckets = new Map();
  entries.forEach((m) => {
    const cat = navCategoryOf(m.id, m);
    if (!buckets.has(cat)) buckets.set(cat, []);
    buckets.get(cat).push(m);
  });
  const out = [];
  activeNavCategories().forEach((c) => {
    /* 空组也出组头：新建分组后左侧栏立刻可见，用户能确认增删改名已生效 */
    out.push({ id: c.id, title: c.title, entries: buckets.get(c.id) || [] });
  });
  return out;
}

function navGroupCollapsed(catId) {
  return !!(catId && navPrefs.collapsedGroups.has(catId));
}

/* 收拢态（is-rail）下条目一律可见（图标态），折叠只记在偏好里；触屏布局不折叠 */
function navEntryCollapsed(m) {
  if (isTouchLayout() || navPrefs.rail) return false;
  return navGroupCollapsed(navCategoryOf(m.id, m));
}

function syncGroupHeadActive(head, group) {
  if (!head || !group || !group.id) return;
  const activeId = state.current ? state.current.id : '';
  const parentId = hubParentId(activeId);
  const inGroup = group.entries.some((m) => m.id === activeId || m.id === parentId);
  const collapsed = navGroupCollapsed(group.id);
  head.classList.toggle('is-group-active', collapsed && inGroup);
  if (collapsed && inGroup) head.setAttribute('aria-current', 'page');
  else head.removeAttribute('aria-current');
}

function buildGroupHead(group) {
  const collapsed = navGroupCollapsed(group.id);
  const btn = el('button', 'nav-group-head');
  btn.type = 'button';
  btn.id = 'nav-group-head-' + group.id;
  btn.dataset.group = group.id;
  btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  btn.setAttribute('aria-controls', 'nav-group-items-' + group.id);
  btn.setAttribute('aria-label', group.title + '（' + (collapsed ? '已折叠' : '已展开') + '）');
  btn.title = (collapsed ? '展开' : '折叠') + ' · ' + group.title;
  const arrow = el('span', 'nav-group-arrow');
  arrow.appendChild(sideiconSvg('chevron'));
  btn.appendChild(arrow);
  btn.appendChild(el('span', 'nav-group-title', group.title));
  btn.appendChild(el('span', 'nav-group-count', String(group.entries.length)));
  const toggle = () => { toggleNavGroup(group.id); };
  btn.addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
  btn.addEventListener('keydown', (e) => {
    if (!e) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); toggle(); }
  });
  return btn;
}

function toggleNavGroup(catId) {
  if (isTouchLayout() || !catId) return;
  const nav = $('side-nav');
  const hadFocus = !!(nav && nav.contains(document.activeElement));
  if (navGroupCollapsed(catId)) navPrefs.collapsedGroups.delete(catId);
  else navPrefs.collapsedGroups.add(catId);
  persistNavPrefs();
  patchNav();
  const head = $('nav-group-head-' + catId);
  // 折叠/展开触发全量重建：焦点若原本在侧栏内（组头或组内条目）迁回该组头，
  // 避免焦点掉进 display:none 的条目或落到 body
  if (head && hadFocus) head.focus();
}

function applyRailState() {
  const app = $('app');
  const touch = isTouchLayout();
  const on = !touch && navPrefs.rail === true;
  if (app) app.classList.toggle('is-rail', on);
  const btn = $('nav-rail-toggle');
  if (btn) {
    const label = on ? '展开侧栏' : '收拢侧栏';
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }
}

function toggleRail() {
  if (isTouchLayout()) return;
  navPrefs.rail = !navPrefs.rail;
  applyRailState();
  persistNavPrefs();
  patchNav();
  const hm = state.helpMenu;
  if (hm && hm.menu && !hm.menu.hidden) positionHelpMenu();
}

function initRailToggle() {
  const btn = $('nav-rail-toggle');
  if (!btn) return;
  if (!btn.firstChild) btn.appendChild(sideiconSvg('rail'));
  btn.addEventListener('click', (e) => { e.stopPropagation(); toggleRail(); });
  applyRailState();
}

/* 偏好写回：内存 + localStorage 立即生效；再异步走一次性 token + /api/settings（失败不崩） */
let navPersistTimer = null;
function persistNavPrefs() {
  const groups = [...navPrefs.collapsedGroups];
  writeNavLocal(navPrefs.rail, groups);
  if (navPersistTimer) clearTimeout(navPersistTimer);
  navPersistTimer = setTimeout(async () => {
    navPersistTimer = null;
    const tok = await apiPost('/api/tokens', { pluginId: 'settings', action: 'settings' });
    if (!tok || tok.ok === false || typeof tok.token !== 'string' || !tok.token) return;
    await apiPost('/api/settings', {
      settings: { 'nav.rail': navPrefs.rail === true, 'nav.collapsedGroups': groups.join(',') },
    }, { token: tok.token });
  }, 400);
}

function currentNavStructureSig() {
  const groups = navGroups();
  const body = groups.map((g) => (g.id || '-') + ':' + g.entries.map((m) => m.id + (m.compatibleOnHost === false ? '!' : '')).join(',')).join('|');
  const custom = Array.isArray(navPrefs.customGroups)
    ? navPrefs.customGroups.map((g) => g.id + '[' + g.title + '](' + g.ids.join('+') + ')').join('|')
    : 'default';
  return body + '#' + (isTouchLayout() ? 't' : 'd') + '#' + (navPrefs.rail ? 'r' : 'x') + '#' + [...navPrefs.collapsedGroups].sort().join(',') + '#' + custom;
}

/* 首屏全量构建（数据未到前）；之后一律走 patchNav 增量对齐 */
function renderNav() {
  const nav = $('side-nav');
  if (!nav) return;
  applyRailState();
  nav.replaceChildren();
  navGroups().forEach((group) => {
    if (group.id) {
      const head = buildGroupHead(group);
      syncGroupHeadActive(head, group);
      nav.appendChild(head);
    }
    group.entries.forEach((m) => {
      const btn = buildNavButton(m);
      syncNavActive(btn, m);
      syncNavAlert(btn, m);
      setNavEntryVisible(btn, !navEntryCollapsed(m));
      nav.appendChild(btn);
    });
  });
  navStructureSig = currentNavStructureSig();
  syncTouchPrimary();
  renderTouchDrawer();
  syncNavCursor();
}

/* 增量对齐：结构签名（分类分组 / 顺序 / 折叠 / rail / 布局）不变时只刷新选中态、文案与可见性；
   签名变化才整体重建（组头随之重建）。 */
function patchNav() {
  const nav = $('side-nav');
  if (!nav) return;
  applyRailState();
  const sig = currentNavStructureSig();
  if (!nav.firstChild || sig !== navStructureSig) { renderNav(); return; }
  navGroups().forEach((group) => {
    const head = group.id ? $('nav-group-head-' + group.id) : null;
    if (head) syncGroupHeadActive(head, group);
    group.entries.forEach((m) => {
      const node = $('nav-' + m.id);
      if (!node) return;
      syncNavActive(node, m);
      syncNavAlert(node, m);
      setNavEntryVisible(node, !navEntryCollapsed(m));
      if (node.getAttribute('aria-label') !== m.title) node.setAttribute('aria-label', m.title);
      if (node.title !== m.title) node.title = m.title;
      const titleSpan = node.querySelector('.side-title');
      if (titleSpan && titleSpan.textContent !== m.title) titleSpan.textContent = m.title;
    });
  });
  syncTouchPrimary();
  renderTouchDrawer();
  syncNavCursor();
}

function showRouteNotice(message) {
  state.routeNotice = message ? String(message) : null;
  const body = $('page-body');
  if (!body) return;
  const old = body.querySelector(':scope > .route-notice-bar');
  if (old) old.remove();
  if (!state.routeNotice) return;
  const bar = el('div', 'route-notice-bar');
  bar.style.display = 'flex';
  bar.style.alignItems = 'center';
  bar.style.justifyContent = 'space-between';
  bar.style.gap = '12px';
  bar.style.padding = '8px 12px';
  bar.style.marginBottom = '10px';
  bar.style.border = '1px solid var(--warn)';
  bar.style.background = 'var(--surface-2)';
  bar.style.color = 'var(--fg)';
  bar.style.fontSize = '12px';
  bar.appendChild(el('span', 'route-notice-text', state.routeNotice));
  const closeBtn = el('button', 'tool-btn', '知道了');
  closeBtn.type = 'button';
  closeBtn.addEventListener('click', () => {
    state.routeNotice = null;
    bar.remove();
  });
  bar.appendChild(closeBtn);
  body.insertBefore(bar, body.firstChild);
}

function goModule(id, section) {
  const entries = allEntries();
  const exact = entries.find((x) => x.id === id);
  const m = exact || entries.find((x) => x.id === 'overview') || entries[0];
  if (!m) return;
  state.current = m;
  state.subOverride = null;
  state.routeNotice = !exact && id
    ? '页面「' + String(id) + '」对应插件未启用或不可用，已切换至「' + m.title + '」（可在插件市场或插件管理中开启）。'
    : null;
  if (m.id === HELP_MODULE_ID) {
    if (section !== undefined) state.helpSection = section;
    state.hubSection = null;
  } else if (m.id === 'archive' && section === 'memory') {
    state.hubSection = 'memory';
  } else {
    state.hubSection = null;
  }
  const hash = m.id === HELP_MODULE_ID
    ? helpHashFor(state.helpSection)
    : (m.id === 'archive' && state.hubSection === 'memory' ? 'archive/memory' : m.id);
  history.replaceState(null, '', '#' + hash);
  const app = $('app');
  if (app) app.dataset.view = m.id;
  patchNav();
  closeTouchDrawer();
  syncTouchDrawerActive();
  mountPage(true);
}

/* 全停空态：没有任何已启用插件时，#page-body 给中文空态，不白屏、不抛异常 */
function showAllDisabledEmpty() {
  const body = $('page-body');
  setText($('page-title'), '控制台');
  setText($('page-subtitle'), '没有已启用的插件');
  if (!body) return;
  body.replaceChildren();
  body.appendChild(emptyState('没有已启用的插件', null, '所有插件均已停用；启用任一插件后，此处将显示对应页面。'));
  state.pageRoot = null;
}

/* 插件列表变化后对齐当前页：
   当前页被停用 → 优先跳「总览」，总览也停用 → 第一个可用项；全停 → 空态。
   只按插件启用轴对齐，侧栏隐藏偏好不在这里跳页。 */
function reconcileAfterPlugins() {
  const entries = allEntries();
  const currentId = state.current ? state.current.id : null;
  const stillHere = entries.find((m) => m.id === currentId);
  const target = stillHere || entries.find((m) => m.id === 'overview') || entries[0] || null;

  if (!target) {
    state.current = null;
    history.replaceState(null, '', '#');
    patchNav();
    showAllDisabledEmpty();
    return;
  }
  if (!state.current || state.current.id !== target.id) {
    state.current = target;
    state.subOverride = null;
    state.helpSection = target.id === HELP_MODULE_ID ? state.helpSection : null;
    history.replaceState(null, '', '#' + (target.id === HELP_MODULE_ID ? helpHashFor(state.helpSection) : target.id));
    const app = $('app');
    if (app) app.dataset.view = target.id;
    patchNav();
    mountPage(true);
    return;
  }
  /* 同 id：清单后到，用后端条目刷新页头元数据（title/sub/icon/stage/featureIds），
     不动 state.current.id 与路由；兜底期建的 current 可能仍是 MODULES 旧名，就地对齐并重绘页头。 */
  state.current.title = target.title;
  state.current.sub = target.sub;
  state.current.icon = target.icon;
  state.current.stage = target.stage;
  state.current.featureIds = target.featureIds || [];
  patchNav();
  setText($('page-title'), state.current.title);
  const subText = state.subOverride || state.current.sub;
  const subEl = $('page-subtitle');
  setText(subEl, subText);
  if (subEl) subEl.title = subText || '';
}

/* 轮询 / 自测入口：写入插件列表并对齐导航与当前页 */
function syncPlugins(items) {
  state.plugins = Array.isArray(items) ? items : null;
  reconcileAfterPlugins();
}

/* ctx 注入与页面渲染 */

function enabledFeatureIds() {
  const items = (state.raw.features && state.raw.features.items) || [];
  return items.filter((i) => i && i.enabled === true).map((i) => i.id);
}

function makeCtx(m) {
  // 写动作声明直接从原始清单取（state.raw.plugins.items）；不依赖导航条目 m 对象的新鲜度
  // （兜底期创建的 current 对象可能未随插件到达刷新，m.actions 未必回填）。
  const rawPlugin = (state.raw.plugins && Array.isArray(state.raw.plugins.items))
    ? state.raw.plugins.items.find((p) => p && p.id === m.id)
    : null;
  const ctx = {
    data: {
      overview: state.raw.overview,
      features: state.raw.features,
      status: state.raw.status,
      health: state.raw.health,
      plugins: state.raw.plugins,
    },
    module: {
      id: m.id, title: m.title, sub: m.sub, icon: m.icon,
      stage: m.stage, featureIds: m.featureIds || [], args: m.args || '',
    },
    features: enabledFeatureIds(),
    go(id) { goModule(id); },
    refresh() { return refresh(); },
    setSub(text) { state.subOverride = text; const subEl = $('page-subtitle'); setText(subEl, text); if (subEl) subEl.title = text || ''; },
    api: { get: apiGet, post: apiPost },
    ui: { el, emptyState, kpiCard, section, infoTable, table, stageMark, riskTag },
    tokenPlugin: m.id,
    defaultTimeoutMs: 30_000,
    resultRender: typeof m.resultRender === 'function' ? m.resultRender : undefined,
    onResult: typeof m.onResult === 'function' ? m.onResult : undefined,
  };
  // 写动作统一出口：声明取自原始清单 manifest（rawPlugin.actions）；可用性 / 确认 / 回执由共享 actions 内核接管。
  ctx.actions = createActionsApi(ctx, {
    getDecls: () => (Array.isArray(rawPlugin && rawPlugin.actions) ? rawPlugin.actions : []),
  });
  return ctx;
}

function renderHeaderExtras(m) {
  const tools = document.querySelector('.page-head-tools');
  if (!tools) return;
  // 页头只保留五项：标题、副标题、阶段标记、更新时间、操作；不再追加第六枚提示标签。
  tools.querySelectorAll('.stage-mark, .tag-off').forEach((n) => n.remove());
  tools.insertBefore(stageMark(m.stage), tools.firstChild);
}

function helpCard(m) {
  const card = el('div', 'page-section');
  card.appendChild(el('div', 'section-title', '本页说明'));
  card.appendChild(infoTable([
    ['页面', m.title], ['副标题', m.sub], ['阶段', m.stage],
    ['数据', m.featureIds && m.featureIds.length ? '功能开关：' + m.featureIds.join(', ') : '公共只读接口，每 5 秒轮询'],
  ]));
  return card;
}

function buildFallback(m, err) {
  const root = el('div');
  const reason = err && err.message ? String(err.message) : String(err || '未知错误');
  const short = reason.length > 120 ? reason.slice(0, 117) + '…' : reason;
  const retry = el('button', 'tool-btn', '重试');
  retry.type = 'button';
  retry.addEventListener('click', () => { uiCache.delete(m.id); mountPage(false); });
  root.appendChild(emptyState('插件界面未内置或加载失败', m.stage, short, retry));
  return root;
}

/* === 壳层 TUI：提示符行（跨 patch 恒定，不加过渡） + 常驻页底状态栏 === */

function ensurePrompt(body, m) {
  if (body) {
    body.querySelectorAll(':scope > .tui-prompt').forEach((n) => n.remove());
  }
  const args = m && m.args ? String(m.args) : '';
  const cmdText = m && m.id ? (m.id + (args ? ' ' + args : '')) : '';
  const titleEl = $('page-title');
  if (titleEl) {
    if (cmdText) titleEl.title = '> ' + cmdText;
    else titleEl.removeAttribute('title');
  }
  const main = document.querySelector('.page-head-main');
  if (!main) return;
  let prompt = main.querySelector(':scope > .tui-prompt');
  if (!cmdText) {
    if (prompt) prompt.remove();
    return;
  }
  if (!prompt) {
    prompt = el('div', 'tui-prompt');
    const sub = $('page-subtitle');
    if (sub && sub.parentElement === main) main.insertBefore(prompt, sub.nextSibling);
    else main.appendChild(prompt);
  }
  prompt.title = '> ' + cmdText;
  prompt.replaceChildren();
  prompt.appendChild(el('span', 'tui-prompt-cmd tui-prompt-glyph', '> '));
  prompt.appendChild(el('span', 'tui-prompt-arg', cmdText));
  /* 行末光标块：紧跟命令/参数文本之后；双类 tui-cursor / caret 兼容两套查询 */
  prompt.appendChild(el('span', 'tui-cursor caret'));
}

function buildStatusbar() {
  if (state.statusbar) return;
  const page = document.querySelector('.page');
  if (!page) return;
  const bar = el('footer', 'tui-statusbar');
  const left = el('span', 'tui-sb-left');
  const mid = el('span', 'tui-sb-center');
  const right = el('span', 'tui-sb-right');
  bar.appendChild(left);
  bar.appendChild(mid);
  bar.appendChild(right);
  bar.style.flex = 'none'; // 常驻条不参与纵向压缩，高度恒定 26px
  page.appendChild(bar);
  state.statusbar = { bar, left, mid, right };
  updateStatusbar();
}

function updateStatusbar() {
  const sb = state.statusbar;
  if (!sb) return;
  setText(sb.left, '[' + location.host + ']');
  const items = Array.isArray(state.plugins) ? state.plugins : [];
  const n = items.length;
  const ok = items.filter((p) => p && p.status === 'ok').length;
  setText(sb.mid, n + ' plugins · ok ' + ok + ' / warn ' + (n - ok));
  setText(sb.right, hms() + '   F1 帮助  F5 刷新');
}

/* === 顶栏「操作」下拉菜单（单入口；5 项固定动作） === */

function toggleHelp() {
  state.helpOpen = !state.helpOpen;
  mountPage();
}

function closeOpsMenu() {
  const ops = state.ops;
  if (!ops) return;
  ops.menu.hidden = true;
  ops.trigger.setAttribute('aria-expanded', 'false');
  ops.trigger.classList.remove('is-open');
}

function openOpsMenu() {
  const ops = state.ops;
  if (!ops) return;
  ops.menu.hidden = false;
  ops.trigger.setAttribute('aria-expanded', 'true');
  ops.trigger.classList.add('is-open');
}

function toggleOpsMenu() {
  const ops = state.ops;
  if (!ops) return;
  if (ops.menu.hidden) openOpsMenu(); else closeOpsMenu();
}

function syncOpsAvailability() {
  const ops = state.ops;
  if (!ops) return;
  const clearable = !!(state.current && state.current.id === 'console');
  ops.clearItem.disabled = !clearable;
}

/* === 设置悬浮窗（常规桌面软件样式：遮罩 + 居中对话框；内容复用共享设置分页面板） ===
   关闭方式：右上角 × / 点遮罩 / Esc；关闭时移除监听与节点，下次打开重新取数，避免旧值残留。 */
function settingsPanelCtx() {
  const plugins = Array.isArray(state.plugins) ? state.plugins : [];
  return {
    ui: { el },
    api: { get: apiGet, post: apiPost },
    data: {
      plugins,
      /* 告警分类目标清单来自 /api/status 的 services；原始数据挂在 state.raw.status。
         历史缺陷：这里曾传 state.status（全文件从未赋值）→ 弹窗永远拿 null，目标清单空。
         兼容两种形状：raw.status 直接是 status 对象（含 services），或嵌套在 raw.status.status 下。 */
      status: (() => {
        const raw = state.raw && state.raw.status;
        if (raw && Array.isArray(raw.services)) return raw;
        if (raw && raw.status && Array.isArray(raw.status.services)) return raw.status;
        if (state.status && Array.isArray(state.status.services)) return state.status;
        return raw || state.status || null;
      })(),
      health: (state.raw && state.raw.health) || state.health || null,
      overview: (state.raw && state.raw.overview) || state.overview || null,
    },
    tokenPlugin: 'settings',
    defaultTimeoutMs: 30000,
  };
}

function closeSettingsModal() {
  const m = state.settingsModal;
  if (!m) return;
  /* W189-A：未保存的预览态（纯框发光等 0ms 预览）按已保存值无痕回滚，再摘节点。 */
  if (m.handle && typeof m.handle.previewRevert === 'function') {
    try {
      m.handle.previewRevert();
    } catch {
      /* 回滚失败不阻塞关窗：下一次 settings 轮询回读会再拉回已保存值 */
    }
  }
  /* W189-A：未保存的预览态（纯框发光等 0ms 预览）按已保存值无痕回滚，再摘节点。 */
  if (m.handle && typeof m.handle.previewRevert === 'function') {
    try {
      m.handle.previewRevert();
    } catch {
      /* 回滚失败不阻塞关窗：下一次 settings 轮询回读会再拉回已保存值 */
    }
  }
  m.renderSeq += 1; // 丢弃尚未返回的异步渲染结果
  /* W182-A：取消在飞取数，晚到的响应不再往已摘除的节点里写。 */
  if (m.ctrl && typeof m.ctrl.abort === 'function') m.ctrl.abort();
  m.ctrl = null;
  state.settingsModal = null;
  document.removeEventListener('keydown', m.onKey);
  if (m.backdrop && m.backdrop.parentElement) m.backdrop.remove();
  if (m.lastFocus && typeof m.lastFocus.focus === 'function') m.lastFocus.focus();
}

function openSettingsModal(opts) {
  closeSettingsModal();
  const backdrop = el('div', 'set-modal-backdrop');
  backdrop.id = 'set-modal-backdrop';

  const dialog = el('div', 'set-modal-dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'set-content-title');

  const body = el('div', 'set-modal-body');
  body.id = 'set-modal-body';
  dialog.appendChild(body);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

  const m = { backdrop, dialog, body, closeBtn: null, renderSeq: 0, ctrl: new AbortController(), lastFocus: document.activeElement };
  state.settingsModal = m;
  const close = () => closeSettingsModal();
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  const onKey = (e) => {
    if (!e || e.key !== 'Escape') return;
    if (!state.settingsModal) return;
    e.preventDefault();
    close();
  };
  m.onKey = onKey;
  document.addEventListener('keydown', onKey);

  const initialTab = opts && typeof opts.initialTab === 'string' ? opts.initialTab : 'appearance';
  const seq = ++m.renderSeq;
  /* W182-A：不再挂「正在加载设置…」裸文本 —— 共享面板会在同一同步段内把固定双栏壳
     （含静态左栏）挂进 body，慢取数只由右栏 150ms 骨架接管，外层零位移。 */
  Promise.resolve(renderSettingsPanel(settingsPanelCtx(), body, {
    initialTab,
    modal: true,
    signal: m.ctrl.signal,
    onClose: close,
    onHelp: () => {
      closeSettingsModal();
      goModule(HELP_MODULE_ID, null);
    },
  }))
    .then((handle) => {
      if (!state.settingsModal || state.settingsModal !== m || m.renderSeq !== seq) return;
      /* W178：外观页的「LED 发光」开关行就地换成「LED 辉光强度」滑块（共享面板不在本卡白名单，只能后处理） */
      mountGlowRow(body);
      m.handle = handle;
      m.closeBtn = handle && handle.closeBtn ? handle.closeBtn : null;
      if (m.closeBtn && typeof m.closeBtn.focus === 'function') m.closeBtn.focus();
    })
    .catch((err) => {
      if (!state.settingsModal || state.settingsModal !== m || m.renderSeq !== seq) return;
      body.replaceChildren(el('div', 'setting-hint', '设置加载失败：' + String((err && err.message) || err)));
    });
}


/* === 左下角直达设置入口（W58）===
   单按钮「⚙ 设置」：点击立刻弹出居中悬浮窗，不再展开二级菜单，也不打断当前页面。
   引导与契约入口收进悬浮窗左侧栏最下方（见 settings-panel.js）。 */
function positionHelpMenu() {}
function closeHelpMenu() {}

function openSettingsFromSideEntry() {
  openSettingsModal({ initialTab: 'appearance' });
}

function openHelpMenu() {
  openSettingsFromSideEntry();
}

function toggleHelpMenu() {
  openSettingsFromSideEntry();
}

function buildHelpMenu() {
  const trigger = $('help-entry');
  if (!trigger) return;
  trigger.replaceChildren();
  trigger.classList.add('side-settings-entry');
  trigger.title = '打开设置';
  trigger.setAttribute('aria-label', '打开设置');
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.removeAttribute('aria-expanded');
  const icon = el('span', 'side-foot-entry-icon');
  icon.appendChild(sideiconSvg('settings'));
  trigger.appendChild(icon);
  trigger.appendChild(el('span', 'side-foot-entry-label', '设置'));

  const activate = (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    openSettingsModal({ initialTab: 'appearance' });
  };
  trigger.addEventListener('click', activate);
  trigger.addEventListener('keydown', (e) => {
    if (!e) return;
    if (e.key === 'Enter' || e.key === ' ') activate(e);
  });
  state.helpMenu = { trigger, menu: null };
}


async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return { ok: true, method: 'clipboard' };
    }
    throw new Error('clipboard unavailable');
  } catch (clipErr) {
    try {
      const ta = el('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const done = document.execCommand('copy');
      ta.remove();
      if (done) return { ok: true, method: 'execCommand' };
      throw new Error('execCommand copy failed');
    } catch (fallbackErr) {
      const ta = el('textarea', 'ops-copy-fallback');
      ta.value = text;
      ta.readOnly = true;
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      return { ok: false, error: '已选中，按 Ctrl+C', fallback: true };
    }
  }
}

async function copyDiagnostics() {
  const [selfcheck, watchdog, pluginsRes, status] = await Promise.all([
    apiGet('/api/selfcheck'),
    apiGet('/api/watchdog/health'),
    apiGet('/api/plugins'),
    apiGet('/api/status'),
  ]);
  const summary = pluginsRes && typeof pluginsRes === 'object' && pluginsRes.summary ? pluginsRes.summary : pluginsRes;
  const payload = {
    exportedAt: new Date().toISOString(),
    selfcheck,
    watchdog,
    plugins: summary,
    status,
  };
  const res = await copyTextToClipboard(JSON.stringify(payload, null, 2));
  state.opsLast = res;
  return res;
}

async function copyCurrentPage() {
  const m = state.current;
  if (!m) return null;
  const data = {};
  ['overview', 'features', 'status', 'health', 'plugins'].forEach((k) => {
    if (state.raw[k] != null) data[k] = state.raw[k];
  });
  const payload = {
    module: {
      id: m.id, title: m.title, sub: m.sub, stage: m.stage,
      icon: m.icon, args: m.args || '', featureIds: m.featureIds || [],
    },
    data,
  };
  const res = await copyTextToClipboard(JSON.stringify(payload, null, 2));
  state.opsLast = res;
  return res;
}

function clearCurrentPage() {
  const m = state.current;
  if (!m || m.id !== 'console') return;
  const root = state.pageRoot;
  const st = root && root._console;
  if (!st || !st.stream) return;
  st.cleared = true;
  st.follow = true;
  st.pausedCount = 0;
  st.buffer = [];
  while (st.stream.firstChild) st.stream.removeChild(st.stream.firstChild);
  st.stream.appendChild(emptyState('已本地清屏', '', '本次日志流已在本地清空，等待下一轮数据到达后恢复展示。'));
}

function buildOpsMenu() {
  const tools = document.querySelector('.page-head-tools');
  if (!tools) return;

  // 原三个散图标按钮从侧栏/工具条移除；id 改挂菜单项（刷新/自检）或保留隐藏锚点（帮助）
  const oldRefresh = $('btn-refresh');
  const oldSelfcheck = $('btn-selfcheck');
  const oldHelp = $('btn-help');
  if (oldRefresh && oldRefresh.parentElement) oldRefresh.parentElement.removeChild(oldRefresh);
  if (oldSelfcheck && oldSelfcheck.parentElement) oldSelfcheck.parentElement.removeChild(oldSelfcheck);
  if (oldHelp && oldHelp.parentElement) oldHelp.parentElement.removeChild(oldHelp);

  const trigger = el('button', 'tool-btn ops-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.title = '操作';
  trigger.appendChild(sideiconSvg('puzzle'));
  trigger.appendChild(el('span', 'ops-trigger-label', '操作'));

  const menu = el('div', 'ops-menu');
  menu.setAttribute('role', 'menu');
  menu.hidden = true;

  const mkItem = (id, label, action) => {
    const item = el('button', 'ops-item');
    item.type = 'button';
    if (id) item.id = id;
    item.setAttribute('role', 'menuitem');
    item.textContent = label;
    item.addEventListener('click', () => {
      action();
      closeOpsMenu();
    });
    menu.appendChild(item);
    return item;
  };

  const refreshItem = mkItem('btn-refresh', '刷新', () => { refresh(); });
  const selfcheckItem = mkItem('btn-selfcheck', '自检', async () => {
    await refresh();
    setText($('last-update'), '自检于 ' + hms());
  });
  const diagItem = mkItem(null, '导出诊断', () => { copyDiagnostics(); });
  const clearItem = mkItem(null, '清屏', () => { clearCurrentPage(); });
  const copyItem = mkItem(null, '复制当前页数据', () => { copyCurrentPage(); });

  const helpAnchor = el('button', 'ops-help-anchor');
  helpAnchor.type = 'button';
  helpAnchor.id = 'btn-help';
  helpAnchor.hidden = true;
  helpAnchor.addEventListener('click', () => toggleHelp());

  tools.appendChild(trigger);
  tools.appendChild(menu);
  tools.appendChild(helpAnchor);

  state.ops = { trigger, menu, refreshItem, selfcheckItem, diagItem, clearItem, copyItem, helpAnchor };

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleOpsMenu();
  });
  menu.addEventListener('click', (e) => e.stopPropagation());
}

/* 切页入场收敛（纲领「必禁 6」：整页淡入 → 只给变化的行/块入场）：
   ① 页头一条 2px 亮线左→右扫一次（side-cursor.css .page-head.sweep::after，220ms 不循环）；
   ② 只给本次新挂载的 .block / .kpi-row 加 .mo-fade-in（opacity-only，STANDARD 曲线）。
   不再对 #page-body 整体跑 opacity+translateY 弹簧；off / lite / reduced-motion 全直落。 */
let pageSweepTimer = 0;
function playPageEnter(body, node) {
  if (!body || !motionAllowed() || !motionFull()) return;
  const head = document.querySelector('.page-head');
  if (head) {
    head.classList.remove('sweep');
    void head.offsetWidth; // 强制回流，重启一次性光扫
    head.classList.add('sweep');
    clearTimeout(pageSweepTimer);
    pageSweepTimer = setTimeout(() => head.classList.remove('sweep'), 260);
  }
  if (!node) return;
  const blocks = [...node.querySelectorAll('.block, .kpi-row')];
  const targets = blocks.length ? blocks : [node];
  targets.forEach((el) => {
    el.classList.remove('mo-fade-in');
    void el.offsetWidth;
    el.classList.add('mo-fade-in');
  });
}

function buildHubSubtabs(m) {
  const fam = hubFamilyFor(m && m.id);
  if (!fam) return null;
  const enabledIds = new Set(allEntries().map((e) => e.id));
  const tabs = fam.tabs.filter((t) => t.virtualSection || enabledIds.has(t.id));
  if (tabs.length < 2) return null;
  const bar = el('div', 'hub-subtabs');
  bar.setAttribute('role', 'tablist');
  bar.setAttribute('aria-label', fam.parentId + ' 子视图');
  tabs.forEach((tab) => {
    const active = tab.virtualSection
      ? (m.id === tab.moduleId && state.hubSection === tab.virtualSection)
      : (!state.hubSection && m.id === tab.id);
    const btn = el('button', 'hub-subtab' + (active ? ' is-active' : ''), tab.label);
    btn.type = 'button';
    btn.dataset.hubTab = tab.id;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.addEventListener('click', () => {
      if (tab.virtualSection) goModule(tab.moduleId, tab.virtualSection);
      else goModule(tab.id, null);
    });
    bar.appendChild(btn);
  });
  return bar;
}

async function buildArchiveMemoryPanel(ctx) {
  const root = el('div', 'archive-mem-panel');
  const statusCard = el('div', 'archive-mem-card');
  statusCard.appendChild(el('div', 'archive-mem-title', '存档槽位与 SHA-256 快照（.tars-save）'));
  const slotRow = el('div', 'archive-mem-row');
  const slotSel = el('select', 'archive-mem-select');
  const btnSwitch = el('button', 'archive-mem-btn', '切换激活槽位');
  btnSwitch.type = 'button';
  const snapInput = el('input', 'archive-mem-input');
  snapInput.placeholder = '快照标签（如 pre-upgrade）';
  const btnSnap = el('button', 'archive-mem-btn is-primary', '创建快照 S');
  btnSnap.type = 'button';
  slotRow.appendChild(slotSel);
  slotRow.appendChild(btnSwitch);
  slotRow.appendChild(snapInput);
  slotRow.appendChild(btnSnap);
  statusCard.appendChild(slotRow);
  const snapList = el('div', 'archive-mem-list');
  statusCard.appendChild(snapList);
  root.appendChild(statusCard);

  const writeCard = el('div', 'archive-mem-card');
  writeCard.appendChild(el('div', 'archive-mem-title', '写入新事实 / 锁定核心记忆（同 factKey 自动覆盖旧事实）'));
  const writeRow = el('div', 'archive-mem-row');
  const inContent = el('input', 'archive-mem-input');
  inContent.placeholder = '记忆内容（如：办公机改为组网优先同步，传送盘兜底）';
  const inFactKey = el('input', 'archive-mem-input');
  inFactKey.style.maxWidth = '180px';
  inFactKey.placeholder = '可选 factKey（如 office-sync）';
  const lockWrap = el('label', 'archive-mem-check');
  const cbLock = el('input');
  cbLock.type = 'checkbox';
  lockWrap.appendChild(cbLock);
  lockWrap.appendChild(el('span', null, '锁定不衰减'));
  const btnRemember = el('button', 'archive-mem-btn is-primary', '写入记忆');
  btnRemember.type = 'button';
  writeRow.appendChild(inContent);
  writeRow.appendChild(inFactKey);
  writeRow.appendChild(lockWrap);
  writeRow.appendChild(btnRemember);
  writeCard.appendChild(writeRow);
  root.appendChild(writeCard);

  const searchCard = el('div', 'archive-mem-card');
  searchCard.appendChild(el('div', 'archive-mem-title', '记忆检索与覆盖溯源（active vs superseded）'));
  const searchRow = el('div', 'archive-mem-row');
  const inQuery = el('input', 'archive-mem-input');
  inQuery.placeholder = '输入关键词检索（留空查看最近记忆）';
  const supWrap = el('label', 'archive-mem-check');
  const cbSup = el('input');
  cbSup.type = 'checkbox';
  cbSup.checked = true;
  supWrap.appendChild(cbSup);
  supWrap.appendChild(el('span', null, '含已被覆盖旧事实'));
  const btnSearch = el('button', 'archive-mem-btn', '检索');
  btnSearch.type = 'button';
  searchRow.appendChild(inQuery);
  searchRow.appendChild(supWrap);
  searchRow.appendChild(btnSearch);
  searchCard.appendChild(searchRow);
  const notice = el('div', 'archive-mem-meta', '');
  searchCard.appendChild(notice);
  const hitList = el('div', 'archive-mem-list');
  searchCard.appendChild(hitList);
  root.appendChild(searchCard);

  let activeSlotId = savePlaqueState.activeSlotId || 'default';

  async function loadSlotsAndSnapshots() {
    const slotsRes = await ctx.api.get('/api/saves/slots', { passthroughErrors: true });
    slotSel.replaceChildren();
    if (slotsRes && slotsRes.ok !== false) {
      activeSlotId = String(slotsRes.activeSlotId || 'default');
      const slots = Array.isArray(slotsRes.slots) ? slotsRes.slots : [];
      slots.forEach((s) => {
        const opt = el('option', null, (s.agentName || s.slotId) + ' (' + s.slotId + ')');
        opt.value = s.slotId;
        if (s.slotId === activeSlotId) opt.selected = true;
        slotSel.appendChild(opt);
      });
    }
    const snapRes = await ctx.api.get('/api/saves/snapshots?slotId=' + encodeURIComponent(activeSlotId), { passthroughErrors: true });
    snapList.replaceChildren();
    const snaps = (snapRes && Array.isArray(snapRes.snapshots)) ? snapRes.snapshots.slice(0, 6) : [];
    if (snaps.length === 0) {
      snapList.appendChild(el('div', 'archive-mem-meta', '暂无快照记录，建议点击上方「创建快照 S」。'));
      return;
    }
    snaps.forEach((sn) => {
      const row = el('div', 'archive-mem-row');
      const info = el('span', 'archive-mem-meta', (sn.snapshotId || sn.id || 'snap') + ' · ' + (sn.label || 'manual'));
      info.style.flex = '1 1 auto';
      const btnRestore = el('button', 'archive-mem-btn', '回档 L');
      btnRestore.type = 'button';
      btnRestore.addEventListener('click', () => {
        void ctx.api.post('/api/saves/restore', { slotId: activeSlotId, snapshotId: sn.snapshotId || sn.id }, { passthroughErrors: true })
          .then((res) => {
            setText(notice, res && res.ok !== false ? '已回档至快照: ' + (sn.snapshotId || sn.id) : '回档失败: ' + String((res && res.error) || 'error'));
            void refreshSavePlaque();
            void runSearch();
          });
      });
      row.appendChild(info);
      row.appendChild(btnRestore);
      snapList.appendChild(row);
    });
  }

  async function runSearch() {
    const res = await ctx.api.post('/api/saves/search', {
      slotId: activeSlotId,
      query: String(inQuery.value || '').trim(),
      topK: 20,
      includeSuperseded: cbSup.checked,
    }, { passthroughErrors: true });
    hitList.replaceChildren();
    if (!res || res.ok === false) {
      setText(notice, '记忆检索失败: ' + String((res && res.error) || 'unavailable'));
      return;
    }
    const hits = Array.isArray(res.hits) ? res.hits : [];
    setText(notice, '槽位 ' + activeSlotId + ' · 返回 ' + hits.length + ' 条记忆');
    if (hits.length === 0) {
      hitList.appendChild(el('div', 'archive-mem-meta', '未命中记忆条目（可切换关键词或勾选「含已被覆盖旧事实」）。'));
      return;
    }
    hits.forEach((h) => {
      const entry = (h && h.entry) ? h.entry : h;
      const isSup = !!(entry && entry.supersededBy);
      const item = el('div', 'archive-mem-item' + (isSup ? ' is-superseded' : ''));
      const badges = el('div', 'archive-mem-badges');
      badges.appendChild(el('span', 'archive-mem-badge ' + (isSup ? 'is-warn' : 'is-ok'), isSup ? '已被覆盖' : '生效中'));
      if (entry && entry.locked) badges.appendChild(el('span', 'archive-mem-badge is-led', '锁定'));
      if (entry && entry.factKey) badges.appendChild(el('span', 'archive-mem-badge', 'key:' + entry.factKey));
      if (typeof (entry && entry.citeCount) === 'number') badges.appendChild(el('span', 'archive-mem-badge', '引用 ' + entry.citeCount));
      if (isSup) badges.appendChild(el('span', 'archive-mem-meta', '→ ' + entry.supersededBy));
      item.appendChild(badges);
      item.appendChild(el('div', 'archive-mem-content', String((entry && entry.content) || '')));
      if (h && typeof h.score === 'number') {
        item.appendChild(el('div', 'archive-mem-meta', '相关度 ' + h.score.toFixed(3)));
      }
      hitList.appendChild(item);
    });
  }

  btnSwitch.addEventListener('click', () => {
    const target = slotSel.value;
    if (!target) return;
    void ctx.api.post('/api/saves/active', { slotId: target }, { passthroughErrors: true }).then((res) => {
      if (res && res.ok !== false) {
        activeSlotId = target;
        setText(notice, '已切换激活槽位: ' + target);
        void loadSlotsAndSnapshots();
        void refreshSavePlaque();
        void runSearch();
      } else {
        setText(notice, '切换失败: ' + String((res && res.error) || 'error'));
      }
    });
  });

  btnSnap.addEventListener('click', () => {
    const label = String(snapInput.value || '').trim() || 'manual-ui';
    void ctx.api.post('/api/saves/snapshots', { slotId: activeSlotId, label }, { passthroughErrors: true }).then((res) => {
      if (res && res.ok !== false) {
        snapInput.value = '';
        setText(notice, '已创建快照: ' + label);
        void loadSlotsAndSnapshots();
        void refreshSavePlaque();
      } else {
        setText(notice, '创建快照失败: ' + String((res && res.error) || 'error'));
      }
    });
  });

  btnRemember.addEventListener('click', () => {
    const content = String(inContent.value || '').trim();
    if (!content) { setText(notice, '请先填写记忆内容。'); return; }
    const factKey = String(inFactKey.value || '').trim() || undefined;
    void ctx.api.post('/api/saves/remember', {
      slotId: activeSlotId,
      content,
      factKey,
      locked: cbLock.checked,
      scope: 'public',
      source: 'archive-memory-ui',
    }, { passthroughErrors: true }).then((res) => {
      if (res && res.ok !== false) {
        inContent.value = '';
        setText(notice, '已写入记忆' + (factKey ? '（factKey=' + factKey + '）' : ''));
        void runSearch();
      } else {
        setText(notice, '写入失败: ' + String((res && res.error) || 'error'));
      }
    });
  });

  btnSearch.addEventListener('click', () => { void runSearch(); });
  cbSup.addEventListener('change', () => { void runSearch(); });
  inQuery.addEventListener('keydown', (e) => {
    if (e && e.key === 'Enter') { void runSearch(); }
  });

  await loadSlotsAndSnapshots();
  await runSearch();
  return root;
}

let mountGen = 0;

async function mountPage(enter) {
  const gen = ++mountGen;
  const m = state.current;
  if (!m) return;
  /* data-view 唯一写入点：深链直入走 boot→mountPage（不经 goModule），也必须让宽屏栅格作用域命中。 */
  const app0 = $('app');
  if (app0 && app0.dataset.view !== m.id) app0.dataset.view = m.id;
  const body0 = $('page-body');
  if (body0) body0.dataset.module = m.id;
  setText($('page-title'), m.title);
  const subText = (m.id === 'archive' && state.hubSection === 'memory')
    ? '记忆治理 · 覆盖溯源与快照回档'
    : (state.subOverride || m.sub);
  const subEl = $('page-subtitle');
  setText(subEl, subText);
  if (subEl) subEl.title = subText || '';
  renderHeaderExtras(m);
  ensurePageChrome();
  renderHandoffBadge();
  renderSaBadge();
  renderLamps();
  const body = $('page-body');
  if (!body) return;
  // CP-04: Invoke optional idempotent unmount hook on previous page (only cleans browser subscriptions;
  // never stops backend tasks explicitly started by the user).
  if (state.pageRoot && state.pageModuleId) {
    const prevId = state.pageModuleId;
    const prevRoot = state.pageRoot;
    state.pageRoot = null;
    state.pageModuleId = null;
    void loadUi(prevId)
      .then((prevMod) => {
        if (prevMod && typeof prevMod.default === 'object' && typeof prevMod.default.unmount === 'function') {
          prevMod.default.unmount(makeCtx({ id: prevId }), prevRoot);
        }
      })
      .catch(() => { /* ignore optional unmount failure */ });
  }
  body.replaceChildren();
  ensurePrompt(body, m);
  if (state.routeNotice) showRouteNotice(state.routeNotice);
  const hubSubtabs = buildHubSubtabs(m);
  if (hubSubtabs) body.appendChild(hubSubtabs);
  if (state.helpOpen) body.appendChild(helpCard(m));
  const chromeSlot = el('div', 'plugin-chrome-slot');
  const isVirtualArchiveMem = (m.id === 'archive' && state.hubSection === 'memory');
  if (!isVirtualArchiveMem) body.appendChild(chromeSlot);
  const loadingHint = el('div', 'empty-state page-loading', '正在载入「' + m.title + '」…');
  body.appendChild(loadingHint);
  let node = null;
  let failure = null;
  const ctx = makeCtx(m);
  if (!isVirtualArchiveMem) {
    void Promise.resolve()
      .then(async () => {
        let pluginMeta = Array.isArray(state.plugins) ? state.plugins.find((p) => p && p.id === m.id) : null;
        if (!pluginMeta || pluginMeta.enabled === false) {
          const fresh = await apiGet('/api/plugins', { passthroughErrors: true });
          if (fresh && Array.isArray(fresh.plugins)) {
            state.plugins = fresh.plugins;
            pluginMeta = fresh.plugins.find((p) => p && p.id === m.id) || pluginMeta;
          }
        }
        if (!pluginMeta) return null;
        const chromeMod = await import('/plugins/_shared/plugin-chrome.js');
        if (gen !== mountGen || state.current !== m || !chromeSlot.isConnected) return null;
        if (chromeMod && typeof chromeMod.mountPluginChrome === 'function') {
          return chromeMod.mountPluginChrome(chromeSlot, {
            plugin: pluginMeta,
            ctx,
            onRefresh: () => { void refresh(); },
            onDisabled: () => {
              void refresh().then(() => { goModule('overview'); });
            },
          });
        }
        return null;
      })
      .catch((err) => {
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn('[app] plugin-chrome mount skipped:', err && err.message ? err.message : String(err));
        }
      });
  }
  try {
    if (isVirtualArchiveMem) {
      node = await buildArchiveMemoryPanel(ctx);
    } else {
      const mod = await loadUi(m.id);
      if (gen !== mountGen || state.current !== m) return;
      const out = await mod.default.render(ctx);
      if (gen !== mountGen || state.current !== m) return;
      if (!(out instanceof Element)) throw new Error('页面未返回 Element');
      node = out;
    }
  } catch (err) {
    failure = err;
  }
  if (gen !== mountGen || state.current !== m) return;
  if (loadingHint.parentNode === body) loadingHint.remove();
  if (failure) {
    node = buildFallback(m, failure);
    state.pageRoot = null; // 兜底/失败态：patchPage 不接管
  } else if (node) {
    state.pageRoot = isVirtualArchiveMem ? null : node;
    state.pageModuleId = isVirtualArchiveMem ? null : m.id;
  }
  if (node) body.appendChild(node);
  // 空态标记：render 抛错，或页面根节点内出现统一空态盒 `.empty-state`，都视为空态，供后续修复判定。
  const empty = failure != null || !!(node && node.querySelector('.empty-state'));
  state.pageEmpty = !!empty;
  syncOpsAvailability();
  if (enter) playPageEnter(body, node);
}

/* 当前模块本轮 raw 是否已有可用数据（空态修复的触发前提）。 */
function moduleHasData(m) {
  if (!m) return false;
  if (m.id === 'plugins') return Array.isArray(state.plugins) && state.plugins.length > 0;
  if (m.id === 'overview') return state.raw.overview != null;
  return !!(state.raw.status || state.raw.health || state.raw.overview || state.raw.features);
}

/* 空态修复：首屏竞态导致空态留存、而本轮 raw 已到数据时，1s 防抖重挂载一次；60s 内最多一次。 */
function scheduleEmptyRepair() {
  if (emptyRepairTimer) return;
  const now = Date.now();
  if (now - state.emptyRepairAt < EMPTY_REPAIR_COOLDOWN_MS) return;
  emptyRepairTimer = setTimeout(async () => {
    emptyRepairTimer = null;
    state.emptyRepairAt = Date.now();
    state.pageEmpty = false;
    await mountPage(false);
  }, EMPTY_REPAIR_DELAY_MS);
}

function repairIfEmpty() {
  if (!state.pageEmpty) return;
  if (!moduleHasData(state.current)) return;
  scheduleEmptyRepair();
}

/* 增量刷新：页面本体已挂载成功时，调插件 update(ctx, host) 原地更新；
   无 update 接口 / 模块加载失败 / update 抛错 / 兜底态一律不重建 #page-body，
   也不增删 #page-body 的直接子节点。 */
async function patchPage() {
  const gen = mountGen;
  const m = state.current;
  if (!m) return;
  const root = state.pageRoot;
  if (!(root instanceof Element)) return;
  let mod;
  try {
    mod = await loadUi(m.id);
  } catch (err) {
    console.warn('[tars] patchPage 模块加载失败: ' + (err && err.message ? err.message : String(err)));
    return;
  }
  if (gen !== mountGen || state.current !== m) return;
  if (!mod || typeof mod.default !== 'object' || typeof mod.default.update !== 'function') return;
  try {
    await mod.default.update(makeCtx(m), root);
  } catch (err) {
    console.warn('[tars] patchPage update 失败: ' + (err && err.message ? err.message : String(err)));
  }
}

/* === 彩蛋：雪线缆车站档案（品牌名 5 连点 / Ctrl+Shift+T；界面无任何提示入口） === */

const EGG_CLICK_WINDOW_MS = 600;

let eggRoot = null;
let eggClickCount = 0;
let eggLastClickAt = 0;

function openEgg() {
  if (eggRoot || document.querySelector('[data-egg]')) return; // 幂等：已打开直接忽略

  const root = document.createElement('div');
  root.setAttribute('data-egg', '');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '站点档案：雪线缆车站');
  root.setAttribute('aria-modal', 'true');
  root.className = 'egg-overlay';

  const card = document.createElement('div');
  card.className = 'egg-card';

  const meta = document.createElement('div');
  meta.className = 'egg-meta';
  const metaLeft = document.createElement('span');
  metaLeft.className = 'egg-meta-side egg-meta-left egg-meta-led';
  metaLeft.textContent = 'NIGHT-SNOW-DREAM';
  const metaRight = document.createElement('span');
  metaRight.className = 'egg-meta-side egg-meta-right';
  metaRight.textContent = 'ARCHIVE · 2026-09-19';
  meta.appendChild(metaLeft);
  meta.appendChild(metaRight);

  const eggImgPath = '/assets/egg/snowline.jpg';
  const img = document.createElement('img');
  img.src = eggImgPath;
  img.alt = 'NIGHT-SNOW-DREAM — 雪线缆车站档案';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.addEventListener('error', () => {
    if (!img.isConnected) return;
    img.replaceWith(el('div', 'egg-img-err', '[IMG ERR] ' + eggImgPath));
  });

  card.appendChild(meta);
  card.appendChild(img);

  const foot = document.createElement('div');
  foot.className = 'egg-foot';
  const footLeft = document.createElement('span');
  footLeft.className = 'egg-foot-side egg-foot-left';
  footLeft.textContent = '46°N · 12.8°E · SITE ARCHIVE · TARS-CONNECT';
  const footRight = document.createElement('span');
  footRight.className = 'egg-foot-side egg-foot-right';
  footRight.textContent = '点击任意处 / ESC 关闭';
  foot.appendChild(footLeft);
  foot.appendChild(footRight);

  root.appendChild(card);
  root.appendChild(foot);

  const onEggKey = (e) => {
    if (e.key === 'Escape') closeEgg();
  };
  const closeEgg = () => {
    if (!eggRoot) return;
    root.removeEventListener('click', closeEgg);
    document.removeEventListener('keydown', onEggKey);
    const brand = document.querySelector('.brand-name');
    root.remove();
    eggRoot = null;
    if (brand) {
      brand.tabIndex = -1;
      brand.focus();
    }
  };
  root.addEventListener('click', closeEgg);
  document.addEventListener('keydown', onEggKey);

  eggRoot = root;
  document.body.appendChild(root);
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.add('egg-on')));
}

function bindEggTriggers() {
  const brand = document.querySelector('.brand-name');
  if (brand) {
    brand.addEventListener('click', () => {
      const now = Date.now();
      if (now - eggLastClickAt >= EGG_CLICK_WINDOW_MS) eggClickCount = 1;
      else eggClickCount += 1;
      eggLastClickAt = now;
      if (eggClickCount >= 5) {
        eggClickCount = 0;
        eggLastClickAt = 0;
        openEgg();
      }
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && (e.key === 'T' || e.key === 't')) {
      e.preventDefault();
      openEgg();
    }
  });
}

/* 按压反馈：PRESS 令牌（时长/曲线见 motion.css --mo-dur-press / --mo-curve-decel）。
   document 委托，覆盖后挂载的插件按钮；只收动作类按钮。侧栏导航行 .side-item 维持既有底色高亮，
   不做缩放（宽行缩读起来像噪音）。off / reduced-motion 不挂按压类；设置运行中切 off 清残留。 */
const PRESS_SELECTOR = '.tool-btn, .ops-item, .help-item, .filter-chip, .opt-btn, .set-snackbar-action, .m3-btn-filled, .m3-btn-outlined, .m3-btn-text';
function pressTarget(e) {
  const t = e.target && typeof e.target.closest === 'function' ? e.target.closest(PRESS_SELECTOR) : null;
  if (!t || t.disabled) return null;
  return t;
}
function bindPressFeedback() {
  document.addEventListener('pointerdown', (e) => {
    if (!motionAllowed()) return;
    const t = pressTarget(e);
    if (t) t.classList.add('mo-press', 'is-pressed');
  });
  const release = (e) => {
    const t = pressTarget(e);
    if (t) t.classList.remove('is-pressed');
  };
  document.addEventListener('pointerup', release);
  document.addEventListener('pointercancel', release);
  document.addEventListener('focusout', release);
  document.addEventListener('pointerout', (e) => {
    const t = pressTarget(e);
    if (!t) return;
    if (e.relatedTarget && t.contains(e.relatedTarget)) return;
    t.classList.remove('is-pressed');
  });
  /* 设置项运行中切到 off：清掉残留按压类，不留过渡残留。 */
  document.addEventListener('tars:settings-changed', () => {
    if (!motionAllowed()) {
      document.querySelectorAll('.is-pressed').forEach((n) => n.classList.remove('is-pressed'));
    }
  });
}

/* TOGGLE 令牌接线：设置开关（.set-switch / .led-switch）点击后加一次性 .mo-toggle。
   BOUNCY 走 styles.css §30 的 toast 曲线；WOBBLE 由 motion.css 的 .setting-result.is-err 规则承担；
   PRESS 见上。数值唯一真源在 motion.js 的 MOTION 令牌 / motion.css 的 --mo-* 变量。 */
function bindMotionFeedback() {
  document.addEventListener('click', (e) => {
    if (!motionAllowed()) return;
    const t = e.target && typeof e.target.closest === 'function'
      ? e.target.closest('.set-switch, .led-switch') : null;
    if (!t || t.getAttribute('aria-disabled') === 'true') return;
    t.classList.remove('mo-toggle');
    void t.offsetWidth;
    t.classList.add('mo-toggle');
    clearTimeout(t._moToggleTimer);
    t._moToggleTimer = setTimeout(() => t.classList.remove('mo-toggle'), 200);
  });
  document.addEventListener('tars:settings-changed', () => {
    if (!motionAllowed()) document.querySelectorAll('.mo-toggle').forEach((n) => n.classList.remove('mo-toggle'));
  });
}

/* 事件绑定与启动 */

function bindEvents() {
  const retry = $('alert-retry');
  if (retry) retry.addEventListener('click', () => refresh());
  bindOfflineEvents();
  bindPressFeedback();
  bindMotionFeedback();
  window.addEventListener('hashchange', () => {
    const parsed = resolveHash(hashId());
    if (parsed.modal === true) {
      openSettingsModal({ initialTab: 'appearance' });
      return;
    }
    if (parsed.redirected) history.replaceState(null, '', '#' + parsed.raw);
    if (parsed.moduleId === HELP_MODULE_ID) state.helpSection = parsed.section;
    state.hubSection = parsed.moduleId === 'archive' ? parsed.section : null;
    goModule(parsed.moduleId, parsed.section);
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F1') {
      e.preventDefault();
      toggleHelp();
    } else if (e.key === 'F5') {
      e.preventDefault();
      refresh();
    } else if (e.key === 'Escape') {
      closeOpsMenu();
      closeHelpMenu();
      closeTouchDrawer();
      closeRoleGroupsPanel();
    }
  });
  document.addEventListener('click', (e) => {
    closeOpsMenu();
    closeHelpMenu();
    const t = e.target;
    if (!(t && typeof t.closest === 'function' && t.closest('#touch-drawer, #touch-more'))) {
      closeTouchDrawer();
    }
  });
  /* 设置页落盘后广播：壳层重读 settings 并应用外观/时间/轮询/导航偏好，不整页刷新。 */
  document.addEventListener('tars:settings-changed', () => { void syncPollFromSettings(); });
  /* W188-A：切后台暂停自动轮询，切回前台立即补刷一轮并恢复定时器（不重复起表）。 */
  document.addEventListener('visibilitychange', () => {
    const hidden = document.hidden === true;
    if (hidden === pollPaused) return;
    pollPaused = hidden;
    restartPollTimer();
    if (!hidden) void refresh();
  });
}

/* 轮询间隔解析：3000/10000 直接采用；0 = 关闭；5000/缺失 = 回落默认；其余非法回落并给原因。 */
function parsePollMs(raw) {
  if (raw === 0 || raw === '0') return { ms: 0, hint: '自动刷新已关闭' };
  if (raw === 3000 || raw === '3000') return { ms: 3000, hint: '' };
  if (raw === 10000 || raw === '10000') return { ms: 10000, hint: '' };
  if (raw === 5000 || raw === '5000' || raw == null) return { ms: POLL_FALLBACK_MS, hint: '' };
  return { ms: POLL_FALLBACK_MS, hint: '轮询间隔非法，回落 5 秒' };
}

function restartPollTimer() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  /* W188-A：后台标签页（document.hidden）暂停自动轮询 —— 省电，也不和前台操作抢同一批只读接口。 */
  if (pollIntervalMs > 0 && !pollPaused) pollTimer = setInterval(pollTick, pollIntervalMs);
}

/* 定时器回调统一走这里：即便 visibilitychange 漏了一拍，隐藏态也不发请求。 */
function pollTick() {
  if (pollPaused || document.hidden === true) return;
  void refresh();
}

function updatePollHint() {
  const sb = state.statusbar;
  if (!sb) return;
  let hintEl = sb.mid.querySelector('.poll-hint');
  if (!hintEl) {
    hintEl = el('span', 'poll-hint');
    sb.mid.appendChild(hintEl);
  }
  hintEl.textContent = pollHint ? ' · ' + pollHint : '';
  hintEl.hidden = !pollHint;
}

function applyPollSetting(settingsRes) {
  if (settingsRes && settingsRes.ok === false) {
    pollIntervalMs = POLL_FALLBACK_MS;
    pollHint = '设置读取失败，自动刷新按 5 秒回落';
  } else {
    const raw = settingsRes && settingsRes.settings ? settingsRes.settings['poll.intervalMs'] : undefined;
    const parsed = parsePollMs(raw);
    pollIntervalMs = parsed.ms;
    pollHint = parsed.hint;
  }
  restartPollTimer();
  updatePollHint();
}

/* 壳层外观与时间态：读 settings 写到 <html> dataset 与时间变量；
   切页 / 刷新 / 重启后由 boot 与每轮 refresh 回读重建，不再只活在设置页。 */
function applyShellSettings(settingsRes) {
  const s = settingsRes && settingsRes.settings ? settingsRes.settings : null;
  if (!s) return;
  const d = document.documentElement.dataset;
  /* W178：辉光强度先定，开关态由它派生 —— 0% = 熄灯（data-led="off"），>0 = 点亮；
     原「LED 发光」开关已由强度滑块取代，theme.led 不再单独决定亮灭。 */
  const glowSetting = s['theme.glowStrength'];
  applyGlowStrength(typeof glowSetting === 'number' ? glowSetting * 100 : readGlowFallback());
  d.led = 'on';
  d.density = s['theme.density'] ?? 'compact';
  d.motion = s['theme.motion'] ?? 'full';
  /* 缺键才用 localStorage 兜底；显式空串是「回默认冰蓝」，不能被旧本地值劫持。 */
  applyLedColor(typeof s['theme.ledColor'] === 'string' ? s['theme.ledColor'] : readLedColorFallback());
  applyStyle(s['theme.style']);
  applyTuiFontSize(s['theme.tuiFontSize']);
  /* W189-A：纯框发光由已保存的布尔键决定；未保存的预览态只在面板闭包内，关弹窗即回到这里。 */
  applyWireframeGlow(s['theme.wireframeGlow'] === true);
  /* W189-A：纯框发光由已保存的布尔键决定；未保存的预览态只在面板闭包内，关弹窗即回到这里。 */
  applyWireframeGlow(s['theme.wireframeGlow'] === true);
  TIME_HOURS = s['time.hours'] === 12 ? 12 : 24;
  TIME_WITH_DATE = s['time.withDate'] === true;
  syncNavCursor();
}

async function syncPollFromSettings() {
  const res = await apiGet('/api/settings');
  applyPollSetting(res);
  applyShellSettings(res);
  applyNavPrefs(res);
  applyAlertPrefs(res);
  patchNav();
}

function startPolling() {
  restartPollTimer();
}

async function boot() {
  initGlobalTarsSelects();
  const parsed0 = resolveHash(hashId());
  if (parsed0.redirected) history.replaceState(null, '', '#' + parsed0.raw);
  state.helpSection = parsed0.moduleId === HELP_MODULE_ID ? parsed0.section : null;
  state.hubSection = parsed0.moduleId === 'archive' ? parsed0.section : null;
  state.current = currentFromHash();
  buildBrand();
  initRailToggle();
  ensureSavePlaque();
  buildLoadLine();
  renderNav();
  buildStatusbar();
  buildOpsMenu();
  buildHelpMenu();
  bindEvents();
  initTouchLayout();
  bindEggTriggers();
  // 先等首轮 refresh 拿到 raw 再挂载，避免插件 render 拿到 undefined 走进空态分支后永久留存。
  /* 首屏死等保护：单接口超时是 8s，而「打开面板却只看到载入中」5s 就已经太久。
     5s 还没拿到首轮结果就先露出掉线态（遮罩在 #app 外侧且层级高于 #boot-mask），
     后续 refresh 的真实结论会校正它——真恢复就自动解除，不残留误判。 */
  const bootGuard = setTimeout(() => {
    if (!offline.on) {
      enterOffline('首次连接超时（' + Math.round(API_TIMEOUT_MS / 1000) + 's 内无结果）');
      hideBoot();
    }
  }, 5000);
  await refresh();
  clearTimeout(bootGuard);
  // 后端发现的插件不在 MODULES 兜底表：refresh 前 allEntries() 只有兜底条目，hash 失配会落到
  // entries[0]（总览）。插件清单到位后必须按 hash 重算当前页并重绘导航，再挂载直链目标。
  state.current = currentFromHash();
  state.subOverride = null;
  patchNav();
  // 首帧挂载前先落地壳层设置：data-style / data-motion / tuiFontSize / 导航排序必须就位，
  // 否则首帧先用默认值闪一下再重绘。apiGet 自带 8s 超时，这里再加一道兜底竞速，
  // 保证设置接口异常时也不卡死启动（超时后按当前默认态挂载，不阻断后续轮询）。
  await Promise.race([
    syncPollFromSettings(),
    new Promise((resolve) => setTimeout(resolve, API_TIMEOUT_MS)),
  ]);
  mountPage(true);
  if (parsed0.modal === true) openSettingsModal({ initialTab: 'appearance' });
  else if (!offline.on) void maybeOpenOnboardingWizard();
  syncOpsAvailability();
  startPolling();
}

async function maybeOpenOnboardingWizard() {
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('tars.onboarding.done') === '1') return;
    if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('tars.onboarding.dismissed') === '1') return;
    const status = await apiGet('/api/onboarding/status');
    if (!status || status.ok === false || status.done === true) {
      if (status && status.done === true && typeof localStorage !== 'undefined') {
        try { localStorage.setItem('tars.onboarding.done', '1'); } catch { /* ignore */ }
      }
      return;
    }
    const mod = await loadUi('contract');
    if (mod && typeof mod.openWizardModal === 'function') {
      const contractMeta = allEntries().find((e) => e && e.id === 'contract') || { id: 'contract', title: '引导与设置' };
      const wctx = makeCtx(contractMeta);
      mod.openWizardModal(wctx, wctx.ui);
    }
  } catch { /* 向导弹窗加载失败不阻塞主界面 */ }
}

/* 自测句柄：只读暴露内部状态与受控动作，供 CDP 验收；不改变插件页 ctx 形状 */
if (typeof window !== 'undefined') {
  window.__tars = {
    get state() { return state; },
    navEntries, allEntries, patchNav, goModule, refresh, syncPlugins,
    hubFamilies: () => HUB_FAMILIES,
    savePlaqueState: () => ({ ...savePlaqueState }),
    alertSeverity,
    navPrefs: () => ({ ...navPrefs }),
    alertPrefs: () => [...alertPrefs.ids],
    apiGet, apiPost,
    toggleHelp, openOpsMenu, closeOpsMenu, syncOpsAvailability,
    openHelpMenu, closeHelpMenu, toggleHelpMenu, resolveHash,
    openRoleGroupsPanel, closeRoleGroupsPanel,
    saState: () => ({ reachable: saState.reachable, probeError: saState.probeError, hasPanel: !!saState.panel }),
    helpSection: () => state.helpSection,
    motionLevel,
    pollState: () => ({ intervalMs: pollIntervalMs, hint: pollHint, timerActive: pollTimer != null }),
    /* 掉线态自测面：只读快照 + 强制进出 + DOM 断言，供 CDP 验收；不改变插件页 ctx 形状 */
    offlineState: () => ({
      on: offline.on,
      since: offline.since ? offline.since.toISOString() : null,
      reason: offline.reason,
      streak: offline.streak,
      probing: offline.probing,
      recoverFailed: offline.recoverFailed,
      nextRetryInMs: Math.max(0, offline.nextRetryAt - Date.now()),
      appOfflineClass: !!(document.getElementById('app')
        && document.getElementById('app').classList.contains('is-offline')),
      overlayHidden: !!(document.getElementById('offline-overlay')
        && document.getElementById('offline-overlay').hidden),
      alertBarHidden: !!(document.getElementById('alert-bar')
        && document.getElementById('alert-bar').hidden),
      bootHidden: !!(document.getElementById('boot-mask')
        && document.getElementById('boot-mask').hidden),
    }),
    offlineEnter: enterOffline,
    offlineExit: exitOffline,
    offlineProbe: probeHealth,
    offlineAttemptRecover: attemptRecover,
    offlineSelfTest,
    /* W175/W178：辉光强度自测面（读值 + 受控写值；写值同时联动 data-led 与 localStorage） */
    glowStrength: () => glowStrengthValue,
    glowPct,
    setGlowStrength: (pct) => setGlowPct(pct),
    /* W189-A：纯框发光宿主口 —— 面板拨动开关 0ms 预览、关弹窗回滚都走这一个函数。 */
    applyWireframeGlow,
    /* W189-A：纯框发光宿主口 —— 面板拨动开关 0ms 预览、关弹窗回滚都走这一个函数。 */
    applyWireframeGlow,
    mountGlowRow,
    shellState: () => ({
      hours: TIME_HOURS,
      withDate: TIME_WITH_DATE,
      led: document.documentElement.dataset.led,
      density: document.documentElement.dataset.density,
      motion: document.documentElement.dataset.motion,
      style: document.documentElement.dataset.style,
      motionLevel: motionLevel(),
      clock: fmtClock(),
    }),
  };
}

boot().catch((err) => console.warn('[tars] boot 失败: ' + (err && err.message ? err.message : String(err))));
