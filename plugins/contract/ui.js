'use strict';

import { renderSettingsPanel } from '../_shared/settings-panel.js';
import { postWithWriteGate, createInlineConfirm } from '../_shared/write-client.js';

/**
 * contract · 引导与设置页（id 保留 contract，受保护只读）
 * 五节折叠栏：快速开始 / 路由与写门 / 契约参考 / 打包与安装 / 设置。
 * 契约规范来自 /api/contract/spec 与 /api/contract/example；设置面板由 _shared/settings-panel.js 单实现挂载。
 * 全 createElement / textContent，不拼 HTML。
 * update(ctx, host)：契约签名未变直接 return；变了只重画内部数据块，并转发设置面板句柄更新。
 */

/* R-F6：DOM 引用与交互选择按页实例隔离——state 挂在 render 返回的 root 上
   （root.__contractState），update 从 host 取回；不用模块级变量长期持有节点。 */

const EXAMPLE_CHOICES = [
  { id: 'timeline', label: 'timeline · 只读' },
  { id: 'gate', label: 'gate · 写 + feature 门' },
  { id: 'bridge', label: 'bridge · perAction 分流' },
];

/* 引导与设置文案：逐字取自仓库内 docs/plugin-onboarding.md（§零 一屏入口 / §一 文件结构 /
   §四 actions schema / §4.1 token 口径 / §六 开关边界），页面内一律用相对说法，不出现宿主机路径。 */

/* ① 快速开始 · 一句话指令（§零 L18，去掉宿主机绝对路径） */
const QUICK_LEAD = '读仓库内 docs/plugin-onboarding.md §零 + §四，复制 plugins/_template 改成 plugins/<id>，在仓库根跑 node tools/verify/plugin-check.mjs --id <id> 到 0 FAIL，再按 §4.1 取 token 调 rescan/enabled。';

/* ① 文件结构树（§一 L25-30）：四文件各自职责 */
const QUICK_TREE = [
  { path: 'manifest.json', role: '必需 · 缺它这个目录根本不进清单' },
  { path: 'index.ts', role: '必需 · 默认导出 { register(ctx), onDisable? }，并 export const pageMeta' },
  { path: 'ui.js', role: '可选 · 没有则只做后端能力、面板无页；有它就必须声明 ui:render' },
  { path: 'README.md', role: '建议 · 写清这插件干什么、依赖什么、怎么验' },
];

/* ① 四步（§零 1-4） */
const QUICK_STEPS = [
  '样板就是真源：复制 plugins/_template/（manifest.json + index.ts + ui.js + README.md），不要从零写。',
  '改四处：manifest.json 的 id/name/description → index.ts 的 pageMeta（title/sub/icon/stage）+ 你的路由 → ui.js 的渲染。',
  '一条命令定生死：在仓库根跑 node tools/verify/plugin-check.mjs --id <id>，必须 0 FAIL（退出码 0）才能上线。',
  '上线两步（都要先取 token，见「路由与写门」）：POST /api/plugins/rescan → POST /api/plugins/<id>/enabled {"enabled":true}。',
];

/* ② 路由与写门 · 红线（§四 L88/L91） */
const GATE_RULES = [
  { tag: 'actions[].path', text: '必须 /api/... 绝对路径、以 / 开头（写成 api/xxx 会离线 FAIL + 在线 broken），且与本插件 routes[] 同 method 的一条 path 完全一致。' },
  { tag: 'actions[].readOnly', text: '只允许省略或 false；声明 true → 在线直接拒载 broken。只读能力走路由级 readOnly（ctx.addRoute(..., { readOnly: true })），动作本质是写。' },
  { tag: 'readOnly 层级', text: 'readOnly 是 addRoute 的路由级 hard boolean，不是 actions[] 的字段；actions 不承担只读标记。' },
];

/* ② 取 token 真口径（§4.1 L117-122） */
const GATE_TOKENS = [
  { tag: 'POST 令牌签发', text: '当场签发：申请时不需要 x-tars-token，只要 Origin: http://127.0.0.1:3210 + JSON；调写接口时头带 x-tars-token。' },
  { tag: 'TTL 600s', text: '单次有效（用一次即作废）：每次写入前重新申请，不要缓存复用。' },
  { tag: 'pluginId', text: '必须等于目标写端点的插件 id；唯一例外 rescan / import 这两个管理端点，绑定 plugins 插件。' },
  { tag: 'runtime/token', text: '不是写门钥匙，拿它打写接口是 403 token_invalid。' },
];

/* ④ 打包与安装（目录 → zip → 插件管理页上传；不教手动拷本地路径） */
const INSTALL_STEPS = [
  '目录结构：先在 plugins/<id>/ 内放齐 manifest.json / index.ts / ui.js / README.md，目录名必须等于 manifest.id。',
  '打 zip：压缩包根目录必须是 <plugin-id>/（不能把散文件直接压在 zip 根）。',
  '上传安装：到插件管理页上传该 zip，由受控通道解包落位；不要手动拷到某个本地路径。',
  '安装后：校验 manifest → 落到 plugins/<id> → 热注册 → 出现在插件管理页；默认未启用，需手动启用后才挂载路由与页面。',
];

/* 指路（仓库内相对路径） */
const ONBOARD_REFS = [
  'docs/plugin-onboarding.md（§零 / §一 / §四 / §4.1 / §六）',
  'plugins/_template/README.md',
];

/* readout 读数板（按页实例隔离，不持模块级节点）：替代壳层 ui.table。
   通用映射：首列 ro-name，其后插 .leader 引导线，剩余列依次 addr/lat/http/time。 */
/* 列宽走既有 flex 读数板体系：固定列 `flex:0 0 <w>px`，弹性列 `flex:1 1 0`；不用 grid 模板。 */
function applyCellWidth(cell, w) {
  if (w === '1fr' || w == null) { cell.style.flex = '1 1 0'; cell.style.minWidth = '0'; }
  else { cell.style.flex = `0 0 ${w}`; }
}

function readoutBoard(ui, cols, rows, head, widths) {
  const wrap = ui.el('div', 'readout-wrap');
  const board = ui.el('div', 'readout');
  if (head) {
    const h = ui.el('div', 'readout-head');
    cols.forEach((c, i) => {
      const cell = ui.el('span', (c.cls === 'leader' ? 'leader' : 'ro-' + c.cls), c.label || '');
      applyCellWidth(cell, widths && widths[i]);
      h.appendChild(cell);
    });
    board.appendChild(h);
  }
  (rows || []).forEach((r) => {
    const row = ui.el('div', 'readout-row');
    cols.forEach((c, i) => {
      const cell = ui.el('span', (c.cls === 'leader' ? 'leader' : 'ro-' + c.cls));
      applyCellWidth(cell, widths && widths[i]);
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

function genericCols(headers) {
  const cols = [{ cls: 'name', label: headers[0] || '' }];
  const rest = ['addr', 'lat', 'http', 'time'];
  for (let i = 1; i < headers.length; i++) cols.push({ cls: rest[i - 1] || 'addr', label: headers[i] });
  return cols;
}

function readoutTable(ui, headers, rows, widths) {
  const mapped = (rows || []).map((r) => {
    const out = [r && r[0]];
    for (let i = 1; r && i < r.length; i++) out.push(r[i]);
    return out;
  });
  return readoutBoard(ui, genericCols(headers), mapped, true, widths);
}

function sigOf(spec, example, currentExampleId) {
  if (!spec || spec.ok === false) return 'spec:off';
  const parts = [
    String(spec.contractVersion),
    String((spec.ctxMembers || []).length),
    String((spec.routeOptions || []).length),
    String((spec.errorCodes || []).length),
    String((spec.uiHelpers || []).length),
    String((spec.uiCtxMembers || []).length),
    String(((spec.responseSinks && spec.responseSinks.contentTypeWhitelist) || []).length),
    currentExampleId,
    example ? String((example.index || '').length) : '0',
    example ? String((example.ui || '').length) : '0',
  ];
  return parts.join('|');
}

function countLines(text) {
  return text == null ? 0 : String(text).split('\n').length;
}

function langOf(name) {
  if (name === 'manifest.json' || name === 'spec.json') return 'JSON';
  if (/\.ts$/i.test(name)) return 'TS';
  if (/\.js$/i.test(name)) return 'JS';
  return 'TXT';
}

/* 阈值：行数 > 8 或字符 > 400 才折叠；短片段内联，不开折叠 */
function shouldFold(text) {
  if (text == null) return false;
  const s = String(text);
  return countLines(s) > 8 || s.length > 400;
}

function fillCode(ui, codeEl, text) {
  codeEl.replaceChildren();
  const lines = text == null ? [] : String(text).split('\n');
  lines.forEach((line, i) => {
    codeEl.appendChild(ui.el('span', 'cf-ln', String(i + 1)));
    codeEl.appendChild(document.createTextNode(line));
    if (i < lines.length - 1) codeEl.appendChild(document.createTextNode('\n'));
  });
}

/* ---------- 只读控件（span 承载，不是写动作，不进 actions[]） ---------- */

/* 复制 / 示例切换是本地只读控件：用 span + tabIndex 承接，Enter/Space 等价点击。
   写动作才进 manifest.actions[]，本文件不造 <button>。 */
function onActivate(el, fn) {
  el.tabIndex = 0;
  el.addEventListener('click', (e) => fn(e));
  el.addEventListener('keydown', (e) => {
    if (!e || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    fn(e);
  });
  return el;
}

async function copyText(text, node, focusTarget) {
  const value = text == null ? '' : String(text);
  try {
    await navigator.clipboard.writeText(value);
    node.textContent = '已复制';
  } catch {
    if (focusTarget && typeof focusTarget.focus === 'function') {
      focusTarget.focus();
      const range = document.createRange();
      range.selectNodeContents(focusTarget);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
    node.textContent = '已全选 · Ctrl+C 复制';
  }
}

/* ---------- 动作按钮（声明化） ---------- */

/* 本插件无写动作（routes 全为 GET 只读），manifest.actions[] 为空；
   按钮一律交宿主渲染器，未上线时只告警一次，不留老按钮兜底。 */
let actionsWarned = false;

function mountActions(ctx, host) {
  const acts = ctx && ctx.actions;
  if (!acts || typeof acts.render !== 'function') {
    if (!actionsWarned) {
      actionsWarned = true;
      console.warn('[contract] ctx.actions 未提供，本页不渲染动作按钮');
    }
    return;
  }
  try {
    acts.render(host, { selection: [] });
  } catch (e) {
    if (!actionsWarned) {
      actionsWarned = true;
      console.warn('[contract] ctx.actions.render 失败：' + (e && e.message ? e.message : String(e)));
    }
  }
}

/* 代码块：超阈值走 <details class="code-fold">（默认收起），短片段返回裸 pre。
   返回 { root, fold, setText }；setText 只更新 code 文本与 cf-meta，不动展开态。 */
function createCodeBlock(ui, opts) {
  const name = opts.name || '';
  const lang = opts.lang || langOf(name);
  let text = opts.text == null ? '' : String(opts.text);

  if (!shouldFold(text)) {
    const pre = ui.el('pre', 'dt-cell-mono');
    pre.textContent = text;
    return {
      root: pre,
      fold: false,
      setText(next) {
        text = next == null ? '' : String(next);
        pre.textContent = text;
      },
    };
  }

  const details = ui.el('details', 'code-fold');
  details.setAttribute('aria-expanded', 'false');

  const summary = ui.el('summary');
  const mark = ui.el('span', 'cf-mark', '[+]');
  const nm = ui.el('span', 'cf-name', name);
  const meta = ui.el('span', 'cf-meta', '');
  summary.appendChild(mark);
  summary.appendChild(nm);
  summary.appendChild(meta);

  const body = ui.el('div', 'cf-body');
  const bar = ui.el('div', 'cf-bar');
  const langTag = ui.el('span', 'cf-lang', lang);
  const copyBtn = ui.el('span', 'btn-mini', '⧉');
  copyBtn.title = '复制原文';
  bar.appendChild(langTag);
  bar.appendChild(copyBtn);

  const pre = ui.el('pre', 'cf-code');
  const code = ui.el('code');
  pre.appendChild(code);
  body.appendChild(bar);
  body.appendChild(pre);
  details.appendChild(summary);
  details.appendChild(body);

  const renderMeta = () => { meta.textContent = countLines(text) + ' 行 · ' + lang; };
  const renderCode = () => { fillCode(ui, code, text); };

  details.addEventListener('toggle', () => {
    const open = details.open;
    details.setAttribute('aria-expanded', String(open));
    mark.textContent = open ? '[-]' : '[+]';
  });

  // Enter 显式翻转（Space 走原生 keyup 激活）；翻转仍经 toggle 事件同步 aria/mark
  summary.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      details.open = !details.open;
    }
  });

  onActivate(copyBtn, () => { void copyText(text, copyBtn, code); });

  renderMeta();
  renderCode();

  return {
    root: details,
    fold: true,
    setText(next) {
      text = next == null ? '' : String(next);
      renderMeta();
      renderCode();
    },
  };
}

/* 容器内挂载或复用已有块；复用路径只 setText，保留展开态与节点身份。
   R-F6：缓存块脱离文档（!isConnected）时重建，不往孤儿节点上写。 */
function mountOrSetBlock(ui, wrap, holder, opts) {
  if (!holder.block || !holder.block.root || !holder.block.root.isConnected) {
    holder.block = createCodeBlock(ui, opts);
    wrap.replaceChildren();
    wrap.appendChild(holder.block.root);
  } else {
    holder.block.setText(opts.text);
  }
}

/* 最小可跑片段（结构骨架；真实路由注册 / 错误口径见「契约参考」节，片段内不出现宿主机路径）。 */
const SAMPLE_MANIFEST = [
  '{',
  '  "contract": "v1",',
  '  "id": "my-plugin",',
  '  "name": "我的插件",',
  '  "version": "0.1.0",',
  '  "stage": "now",',
  '  "permissions": ["api:register:get", "ui:render"],',
  '  "routes": [],',
  '  "actions": [],',
  '  "ui": { "entry": "ui.js" }',
  '}',
].join('\n');

const SAMPLE_INDEX = [
  "export const pageMeta = {",
  "  title: '我的插件',",
  "  sub: '一句话说明',",
  "  icon: 'braces',",
  "  stage: 'now',",
  "  featureIds: [],",
  "};",
  '',
  'export async function register(ctx) {',
  '  // 路由注册与写门口径见「契约参考」「路由与写门」两节',
  '}',
].join('\n');

const SAMPLE_UI = [
  "'use strict';",
  '',
  'export default {',
  "  stage: 'now',",
  '  async render(ctx) {',
  "    const root = ctx.ui.el('div', 'blocks');",
  "    root.appendChild(ctx.ui.el('div', 'block-title', '我的插件页面'));",
  '    return root;',
  '  },',
  '};',
].join('\n');

function fillQuick(ui, box) {
  box.replaceChildren();

  box.appendChild(ui.el('div', 'onboard-lead', QUICK_LEAD));

  box.appendChild(ui.el('div', 'section-title', '文件结构'));
  QUICK_TREE.forEach((f) => {
    const row = ui.el('div', 'onboard-rule');
    row.appendChild(ui.el('span', 'onboard-rule-tag', f.path));
    row.appendChild(ui.el('div', 'onboard-rule-text', f.role));
    box.appendChild(row);
  });

  box.appendChild(ui.el('div', 'section-title', '四步上手'));
  QUICK_STEPS.forEach((line, i) => {
    const row = ui.el('div', 'onboard-step');
    row.appendChild(ui.el('span', 'onboard-step-no', String(i + 1)));
    row.appendChild(ui.el('div', 'onboard-step-text', line));
    box.appendChild(row);
  });

  box.appendChild(ui.el('div', 'section-title', '最小可跑片段'));
  [
    { name: 'manifest.json', lang: 'JSON', text: SAMPLE_MANIFEST },
    { name: 'index.ts', lang: 'TS', text: SAMPLE_INDEX },
    { name: 'ui.js', lang: 'JS', text: SAMPLE_UI },
  ].forEach((s) => box.appendChild(createCodeBlock(ui, s).root));
}

function fillGate(ui, box) {
  box.replaceChildren();

  box.appendChild(ui.el('div', 'section-title', '动作红线'));
  GATE_RULES.forEach((r) => {
    const row = ui.el('div', 'onboard-rule');
    row.appendChild(ui.el('span', 'onboard-rule-tag', r.tag));
    row.appendChild(ui.el('div', 'onboard-rule-text', r.text));
    box.appendChild(row);
  });

  box.appendChild(ui.el('div', 'section-title', '取 token（§4.1）'));
  GATE_TOKENS.forEach((r) => {
    const row = ui.el('div', 'onboard-rule');
    row.appendChild(ui.el('span', 'onboard-rule-tag', r.tag));
    row.appendChild(ui.el('div', 'onboard-rule-text', r.text));
    box.appendChild(row);
  });
}

function fillInstall(ui, box) {
  box.replaceChildren();

  INSTALL_STEPS.forEach((line, i) => {
    const row = ui.el('div', 'onboard-step');
    row.appendChild(ui.el('span', 'onboard-step-no', String(i + 1)));
    row.appendChild(ui.el('div', 'onboard-step-text', line));
    box.appendChild(row);
  });

  box.appendChild(ui.el('div', 'section-title', '指路'));
  ONBOARD_REFS.forEach((ref) => {
    box.appendChild(ui.el('div', 'onboard-ref', ref));
  });
}

function fillManifestTable(ui, box, fields) {
  box.replaceChildren();
  const rows = (fields || []).map((f) => {
    const req = ui.el('span', f.required ? 'led is-lit' : 'led');
    return [f.name, f.type, req, f.default || '—', f.note || ''];
  });
  box.appendChild(readoutTable(ui, ['字段', '类型', '必填', '默认', '说明'], rows, ['150px', '92px', '52px', '1fr', '150px']));
}

function fillCtxTable(ui, box, members, columns, widths) {
  box.replaceChildren();
  const rows = (members || []).map((m) => [m.name, m.signature || m.note || '', m.note || '']);
  box.appendChild(readoutTable(ui, columns, rows, widths));
}

function fillOptionTable(ui, box, options) {
  box.replaceChildren();
  const rows = (options || []).map((o) => [o.name, o.type, o.default || '—', o.note || '']);
  box.appendChild(readoutTable(ui, ['选项', '类型', '默认', '说明'], rows, ['150px', '92px', '120px', '1fr']));
}

function fillGateTable(ui, box, gateOrder) {
  box.replaceChildren();
  const rows = [];
  (gateOrder || []).forEach((layer) => {
    (layer.gates || []).forEach((g) => {
      rows.push([layer.layer, String(g.step), g.check, g.errorCode]);
    });
  });
  box.appendChild(readoutTable(ui, ['层', '步', '校验', '错误码'], rows, ['56px', '56px', '1fr', '150px']));
}

function fillErrorTable(ui, box, codes) {
  box.replaceChildren();
  const rows = (codes || []).map((c) => [c.code, String(c.httpStatus), c.meaning || '']);
  box.appendChild(readoutTable(ui, ['错误码', 'HTTP', '常见原因'], rows, ['120px', '64px', '1fr']));
}

function fillRuleList(ui, box, rules) {
  box.replaceChildren();
  (rules || []).forEach((r) => {
    const row = ui.el('div', 'info-row');
    row.appendChild(ui.el('td', 'info-label', r.rule));
    row.appendChild(ui.el('td', 'info-value', r.note || ''));
    box.appendChild(row);
  });
}

function fillExample(ui, box, blocks, example) {
  box.replaceChildren();
  Object.keys(blocks).forEach((k) => { delete blocks[k]; });
  if (!example || example.ok === false) {
    box.appendChild(ui.emptyState('示例未取到', 'GET /api/contract/example', '契约示例接口暂不可用，恢复后此处展示真实插件三文件原文。'));
    return;
  }

  const files = [
    { name: 'manifest.json', text: example.manifest },
    { name: 'index.ts', text: example.index },
    { name: 'ui.js', text: example.ui },
  ];
  files.forEach((f) => {
    if (f.text == null) return;
    const block = createCodeBlock(ui, { name: f.name, text: f.text });
    blocks[f.name] = block;
    box.appendChild(block.root);
  });
}

function makeBlock(ui, title) {
  const b = ui.el('div', 'block');
  const head = ui.el('div', 'block-head');
  head.appendChild(ui.el('div', 'block-title', title));
  const body = ui.el('div', 'block-body');
  b.appendChild(head);
  b.appendChild(body);
  return { b, body };
}

/* ---- 折叠页栏（accordion）：六节标题行可点，role=button + aria-expanded + aria-controls，键盘可达 ---- */

const SECTIONS = [
  { id: 'quick', title: '快速开始' },
  { id: 'gate', title: '路由与写门' },
  { id: 'schema', title: '契约参考' },
  { id: 'capability', title: '能力与外观契约' },
  { id: 'install', title: '打包与安装' },
  { id: 'settings', title: '设置' },
];

const ONBOARD_DONE_KEY = 'tars.onboarding.done';
const WIZARD_BACKDROP_ID = 'tars-wizard-backdrop';

export function isOnboardingDone() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(ONBOARD_DONE_KEY) === '1';
  } catch {
    return false;
  }
}

function setOnboardingDone(done) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (done) localStorage.setItem(ONBOARD_DONE_KEY, '1');
    else localStorage.removeItem(ONBOARD_DONE_KEY);
  } catch { /* ignore storage restrictions */ }
}

function styleActionBtn(el, primary) {
  el.setAttribute('role', 'button');
  el.style.display = 'inline-flex';
  el.style.alignItems = 'center';
  el.style.justifyContent = 'center';
  el.style.minHeight = '28px';
  el.style.padding = '0 12px';
  el.style.fontSize = '12px';
  el.style.lineHeight = '1';
  el.style.whiteSpace = 'nowrap';
  el.style.cursor = 'pointer';
  el.style.borderRadius = '2px';
  el.style.userSelect = 'none';
  if (primary) {
    el.style.background = 'var(--led)';
    el.style.color = 'var(--bg)';
    el.style.border = '1px solid var(--led)';
    el.style.fontWeight = '600';
  } else {
    el.style.background = 'var(--bg)';
    el.style.color = 'var(--led)';
    el.style.border = '1px solid var(--led)';
  }
  return el;
}

function styleInput(el) {
  el.style.minHeight = '30px';
  el.style.padding = '4px 10px';
  el.style.background = 'var(--bg)';
  el.style.color = 'var(--ink)';
  el.style.border = '1px solid var(--line)';
  el.style.borderRadius = '2px';
  el.style.fontSize = '12px';
  return el;
}

async function wizardPostJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return res.json();
}

function fillWizard(ui, box, ctx, hooks) {
  const wrap = ui.el('div', '');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '12px';

  const makeStep = (no, title) => {
    const s = ui.el('div', '');
    s.style.border = '1px solid var(--line)';
    s.style.background = 'var(--panel)';
    s.style.padding = '12px 14px';
    const head = ui.el('div', '');
    head.style.display = 'flex';
    head.style.alignItems = 'center';
    head.style.gap = '8px';
    head.style.marginBottom = '6px';
    const badge = ui.el('span', '', String(no));
    badge.style.display = 'inline-flex';
    badge.style.alignItems = 'center';
    badge.style.justifyContent = 'center';
    badge.style.width = '20px';
    badge.style.height = '20px';
    badge.style.fontSize = '11px';
    badge.style.fontWeight = '600';
    badge.style.background = 'var(--led)';
    badge.style.color = 'var(--bg)';
    const label = ui.el('span', '', title);
    label.style.color = 'var(--ink)';
    label.style.fontWeight = '600';
    label.style.fontSize = '13px';
    head.appendChild(badge);
    head.appendChild(label);
    s.appendChild(head);
    return s;
  };

  const s1 = makeStep(1, '环境与 CLI 自动体检');
  const s1Row = ui.el('div', '');
  s1Row.style.display = 'flex';
  s1Row.style.alignItems = 'center';
  s1Row.style.justifyContent = 'space-between';
  s1Row.style.gap = '10px';
  s1Row.style.flexWrap = 'wrap';
  const probeBody = ui.el('div', '', '体检中…');
  probeBody.style.color = 'var(--ink)';
  probeBody.style.fontSize = '12px';
  probeBody.style.flex = '1 1 280px';
  const reprobeBtn = styleActionBtn(onActivate(ui.el('span', 'wizard-btn', '重新体检'), () => { void runProbe(); }), false);
  s1Row.appendChild(probeBody);
  s1Row.appendChild(reprobeBtn);
  s1.appendChild(s1Row);

  const s2 = makeStep(2, '推荐运行风味与 Lite 直连配置');
  const flavorBody = ui.el('div', 'muted', '等待体检结果…');
  flavorBody.style.fontSize = '12px';
  const cfgRow = ui.el('div', '');
  cfgRow.style.display = 'flex';
  cfgRow.style.flexWrap = 'wrap';
  cfgRow.style.alignItems = 'center';
  cfgRow.style.gap = '8px';
  cfgRow.style.marginTop = '8px';
  const baseUrlInput = styleInput(ui.el('input', 'tars-input'));
  baseUrlInput.placeholder = 'OpenAI 兼容 baseUrl';
  baseUrlInput.style.minWidth = '210px';
  baseUrlInput.style.flex = '1 1 210px';
  const modelInput = styleInput(ui.el('input', 'tars-input'));
  modelInput.placeholder = '模型名';
  modelInput.style.minWidth = '140px';
  const apiKeyInput = styleInput(ui.el('input', 'tars-input'));
  apiKeyInput.type = 'password';
  apiKeyInput.placeholder = 'API Key（本地可留空）';
  apiKeyInput.style.minWidth = '160px';
  const saveCfgBtn = styleActionBtn(ui.el('span', 'wizard-btn', '保存 Lite 配置'), false);
  const cfgNote = ui.el('span', 'muted', '');
  cfgNote.style.fontSize = '12px';
  cfgRow.appendChild(baseUrlInput);
  cfgRow.appendChild(modelInput);
  cfgRow.appendChild(apiKeyInput);
  cfgRow.appendChild(saveCfgBtn);
  cfgRow.appendChild(cfgNote);
  s2.appendChild(flavorBody);
  s2.appendChild(cfgRow);

  const s3 = makeStep(3, '创建并激活 .tars-save 存档槽');
  const slotRow = ui.el('div', '');
  slotRow.style.display = 'flex';
  slotRow.style.flexWrap = 'wrap';
  slotRow.style.alignItems = 'center';
  slotRow.style.gap = '8px';
  slotRow.style.marginTop = '4px';
  const slotInput = styleInput(ui.el('input', 'tars-input'));
  slotInput.value = 'default';
  slotInput.placeholder = '槽位 ID';
  const agentInput = styleInput(ui.el('input', 'tars-input'));
  agentInput.value = 'AI 伙伴';
  agentInput.placeholder = '伙伴名称';
  const createSlotBtn = styleActionBtn(ui.el('span', 'wizard-btn', '创建并激活'), false);
  const slotNote = ui.el('span', 'muted', '');
  slotNote.style.fontSize = '12px';
  slotRow.appendChild(slotInput);
  slotRow.appendChild(agentInput);
  slotRow.appendChild(createSlotBtn);
  slotRow.appendChild(slotNote);
  s3.appendChild(slotRow);

  const s4 = makeStep(4, '勾选启用插件');
  const pluginBox = ui.el('div', '');
  pluginBox.style.display = 'grid';
  pluginBox.style.gridTemplateColumns = 'repeat(auto-fill, minmax(220px, 1fr))';
  pluginBox.style.gap = '8px';
  pluginBox.style.marginTop = '6px';
  const applyRow = ui.el('div', '');
  applyRow.style.display = 'flex';
  applyRow.style.flexWrap = 'wrap';
  applyRow.style.gap = '8px';
  applyRow.style.marginTop = '10px';
  applyRow.style.alignItems = 'center';
  const applyBtn = styleActionBtn(ui.el('span', 'wizard-btn', '应用勾选'), false);
  const applyNote = ui.el('span', 'muted', '');
  applyNote.style.fontSize = '12px';
  applyRow.appendChild(applyBtn);
  applyRow.appendChild(applyNote);
  s4.appendChild(pluginBox);
  s4.appendChild(applyRow);

  wrap.appendChild(s1);
  wrap.appendChild(s2);
  wrap.appendChild(s3);
  wrap.appendChild(s4);
  box.appendChild(wrap);

  const FLAVOR_LABELS = {
    'local-api': '本地推理 API（检测到 Ollama / OpenAI 兼容服务）',
    'external-cli': 'Tier 2 外部 CLI 沙箱（检测到本地已安装 CLI）',
    'lite-cloud-api': 'Lite 零桥直连模式（任意 OpenAI 兼容云端 API）',
  };

  let checkboxes = [];

  const runProbe = async () => {
    try {
      const [r, lc, mk] = await Promise.all([
        ctx.api.get('/api/onboarding/probe'),
        ctx.api.get('/api/onboarding/lite-config'),
        ctx.api.get('/api/marketplace/index').catch(() => null),
      ]);
      if (r && r.ok !== false) {
        const c = r.clis || {};
        const found = Object.keys(c).filter((k) => c[k]);
        probeBody.textContent = '系统: ' + r.platform + '/' + r.arch
          + ' · Node: ' + r.nodeVersion
          + ' · 内存: ' + r.totalMemGb + ' GB'
          + ' · CPU: ' + r.cpus + ' 核'
          + ' · 已检测工具: ' + (found.length ? found.join(', ') : '无');
        flavorBody.textContent = '推荐：' + (FLAVOR_LABELS[r.recommendedFlavor] || r.recommendedFlavor);
      }
      if (lc && lc.ok !== false) {
        baseUrlInput.value = lc.baseUrl || '';
        modelInput.value = lc.model || '';
        agentInput.value = lc.agentName || 'AI 伙伴';
        slotInput.value = lc.saveSlot || 'default';
        cfgNote.textContent = lc.configured ? ('已配置' + (lc.hasApiKey ? '（含密钥）' : '')) : '未配置';
      }
      if (mk && Array.isArray(mk.items)) {
        pluginBox.replaceChildren();
        checkboxes = [];
        for (const item of mk.items) {
          if (!item.installed || item.id === 'plugins') continue;
          const label = ui.el('label', '');
          label.style.display = 'flex';
          label.style.gap = '6px';
          label.style.alignItems = 'center';
          label.style.fontSize = '12px';
          label.style.color = 'var(--ink)';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = Boolean(item.enabled);
          label.appendChild(cb);
          label.appendChild(ui.el('span', '', item.name + ' (' + item.id + ')'));
          pluginBox.appendChild(label);
          checkboxes.push({ id: item.id, initial: Boolean(item.enabled), cb });
        }
      }
    } catch (err) {
      probeBody.textContent = '体检异常：' + (err && err.message ? err.message : String(err));
    }
  };

  onActivate(saveCfgBtn, () => {
    void wizardPostJson('/api/onboarding/lite-config', {
      baseUrl: baseUrlInput.value.trim(),
      model: modelInput.value.trim(),
      apiKey: apiKeyInput.value.trim(),
      agentName: agentInput.value.trim() || 'AI 伙伴',
      saveSlot: slotInput.value.trim() || 'default',
    }).then((res) => {
      apiKeyInput.value = '';
      cfgNote.textContent = res && res.ok ? '已保存（不回显密钥）' : ((res && res.error) || '保存失败');
    }).catch((err) => { cfgNote.textContent = '保存异常：' + (err && err.message ? err.message : String(err)); });
  });

  onActivate(createSlotBtn, () => {
    const slotId = slotInput.value.trim() || 'default';
    const agentName = agentInput.value.trim() || 'AI 伙伴';
    void (async () => {
      try {
        const created = await wizardPostJson('/api/saves/slots', { slotId, agentName });
        const active = await wizardPostJson('/api/saves/active', { slotId });
        slotNote.textContent = active && active.ok
          ? ('已激活槽位 ' + slotId + (created && created.ok ? '（新建）' : '（复用既有）'))
          : ((active && active.error) || '激活失败');
      } catch (err) {
        slotNote.textContent = '建槽异常：' + (err && err.message ? err.message : String(err));
      }
    })();
  });

  onActivate(applyBtn, () => {
    void (async () => {
      const changed = checkboxes.filter((x) => x.cb.checked !== x.initial);
      if (!changed.length) { applyNote.textContent = '没有改动'; return; }
      let okCount = 0;
      let failCount = 0;
      for (const item of changed) {
        const res = await postWithWriteGate(ctx, {
          pluginId: item.id,
          family: 'enabled',
          action: 'enabled',
          url: '/api/plugins/' + item.id + '/enabled',
          body: { enabled: item.cb.checked },
          lockKey: 'contract-onboard-' + item.id,
        });
        if (res.ok) { item.initial = item.cb.checked; okCount += 1; }
        else { failCount += 1; }
      }
      applyNote.textContent = '已应用：成功 ' + okCount + ' 项，失败 ' + failCount + ' 项';
      if (hooks && typeof hooks.onStatus === 'function') hooks.onStatus(applyNote.textContent);
    })();
  });

  return { runProbe };
}

export function openWizardModal(ctx, uiArg) {
  const ui = uiArg || (ctx && ctx.ui);
  if (!ui || typeof document === 'undefined') return null;
  const existing = document.getElementById(WIZARD_BACKDROP_ID);
  if (existing) existing.remove();

  const lastFocus = document.activeElement;
  const backdrop = ui.el('div', 'set-modal-backdrop');
  backdrop.id = WIZARD_BACKDROP_ID;
  backdrop.style.padding = '20px';

  const dialog = ui.el('div', 'set-modal-dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'tars-wizard-title');
  dialog.style.background = 'var(--bg)';
  dialog.style.border = '1px solid var(--line)';
  dialog.style.width = 'min(820px, 94vw)';
  dialog.style.height = 'auto';
  dialog.style.maxHeight = '86vh';
  dialog.style.display = 'flex';
  dialog.style.flexDirection = 'column';
  dialog.style.overflow = 'hidden';

  const head = ui.el('div', '');
  head.style.display = 'flex';
  head.style.alignItems = 'center';
  head.style.justifyContent = 'space-between';
  head.style.gap = '12px';
  head.style.padding = '14px 18px';
  head.style.borderBottom = '1px solid var(--line)';
  const titleWrap = ui.el('div', '');
  titleWrap.style.display = 'flex';
  titleWrap.style.alignItems = 'center';
  titleWrap.style.gap = '10px';
  titleWrap.style.flexWrap = 'wrap';
  const titleBadge = ui.el('span', '', '首次启动向导');
  titleBadge.id = 'tars-wizard-title';
  titleBadge.style.display = 'inline-flex';
  titleBadge.style.alignItems = 'center';
  titleBadge.style.minHeight = '24px';
  titleBadge.style.padding = '2px 10px';
  titleBadge.style.background = 'var(--led)';
  titleBadge.style.color = 'var(--bg)';
  titleBadge.style.fontWeight = '600';
  titleBadge.style.fontSize = '13px';
  const sub = ui.el('span', 'muted', '4 步完成环境体检、模型直连、存档槽与插件启用');
  sub.style.fontSize = '12px';
  titleWrap.appendChild(titleBadge);
  titleWrap.appendChild(sub);

  const closeBtn = styleActionBtn(ui.el('span', 'wizard-btn', '×'), false);
  closeBtn.setAttribute('aria-label', '关闭首次启动向导');
  closeBtn.style.minWidth = '28px';
  closeBtn.style.padding = '0';
  closeBtn.style.fontSize = '15px';
  closeBtn.style.border = '1px solid var(--line)';
  closeBtn.style.color = 'var(--ink)';
  head.appendChild(titleWrap);
  head.appendChild(closeBtn);

  const body = ui.el('div', '');
  body.style.padding = '16px 18px';
  body.style.overflowY = 'auto';
  body.style.flex = '1 1 auto';
  body.style.minHeight = '0';

  const foot = ui.el('div', '');
  foot.style.display = 'flex';
  foot.style.alignItems = 'center';
  foot.style.justifyContent = 'space-between';
  foot.style.gap = '10px';
  foot.style.flexWrap = 'wrap';
  foot.style.padding = '12px 18px';
  foot.style.borderTop = '1px solid var(--line)';
  const footNote = ui.el('span', 'muted', '后续可随时在「引导与设置」中点击「首次启动向导」再次打开');
  footNote.style.fontSize = '12px';
  const footBtns = ui.el('div', '');
  footBtns.style.display = 'flex';
  footBtns.style.gap = '8px';
  footBtns.style.alignItems = 'center';

  const close = () => {
    document.removeEventListener('keydown', onKey);
    if (backdrop.parentElement) backdrop.remove();
    if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
  };
  const onKey = (e) => {
    if (e && e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };

  const laterBtn = styleActionBtn(ui.el('span', 'wizard-btn', '稍后再说'), false);
  laterBtn.style.border = '1px solid var(--line)';
  laterBtn.style.color = 'var(--ink)';
  const finishBtn = styleActionBtn(
    ui.el('span', 'wizard-btn', isOnboardingDone() ? '完成并关闭' : '完成向导（不再自动弹出）'),
    true,
  );
  footBtns.appendChild(laterBtn);
  footBtns.appendChild(finishBtn);
  foot.appendChild(footNote);
  foot.appendChild(footBtns);

  dialog.appendChild(head);
  dialog.appendChild(body);
  dialog.appendChild(foot);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

  onActivate(closeBtn, close);
  onActivate(laterBtn, close);
  onActivate(finishBtn, () => {
    setOnboardingDone(true);
    close();
  });
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  document.addEventListener('keydown', onKey);

  const wiz = fillWizard(ui, body, ctx, { onStatus: (msg) => { footNote.textContent = msg; } });
  void wiz.runProbe();
  return { close };
}

let currentAccordion = null;

/* 深链：#help / #help/<name>；外壳负责 #contract→#help、#settings→#help/settings 洗路由。 */
function sectionFromHash() {
  const h = (typeof location !== 'undefined' && location.hash) || '';
  const m = h.match(/#help(?:\/([a-z]+))?/);
  if (!m) return null;
  return m[1] || 'quick';
}

function setSection(acc, sec, expand) {
  sec.body.hidden = !expand;
  sec.head.setAttribute('aria-expanded', String(expand));
  sec.head.classList.toggle('is-open', expand);
}

function buildAccordion(ui) {
  const root = ui.el('div', 'help-accordion');
  root.style.display = 'block';
  root.style.minWidth = '0';
  const sections = {};
  const accRef = { root, sections };
  SECTIONS.forEach((def) => {
    const head = ui.el('div', 'help-section-head');
    head.style.display = 'flex';
    head.style.alignItems = 'center';
    head.style.justifyContent = 'space-between';
    head.style.gap = '8px';
    head.style.padding = '8px 10px';
    head.style.borderBottom = '1px solid var(--line)';
    head.style.cursor = 'pointer';
    head.setAttribute('role', 'button');
    head.tabIndex = 0;
    head.id = 'help-head-' + def.id;
    head.setAttribute('aria-controls', 'help-body-' + def.id);
    head.setAttribute('aria-expanded', 'false');
    const title = ui.el('span', 'help-section-title', def.title);
    title.style.display = 'inline-flex';
    title.style.alignItems = 'center';
    title.style.minHeight = '24px';
    title.style.padding = '2px 9px';
    title.style.background = 'var(--led)';
    title.style.color = 'var(--bg)';
    const arrow = ui.el('span', 'help-section-arrow', '▾');
    arrow.style.flex = '0 0 auto';
    arrow.style.marginLeft = 'auto';
    head.appendChild(title);
    head.appendChild(arrow);

    const body = ui.el('div', 'help-section-body');
    body.style.padding = '8px 10px';
    body.id = 'help-body-' + def.id;
    body.hidden = true;

    const sec = { def, head, body };
    onActivate(head, () => setSection(accRef, sec, sec.body.hidden));

    root.appendChild(head);
    root.appendChild(body);
    sections[def.id] = sec;
  });
  currentAccordion = accRef;
  return accRef;
}

/* 模块作用域入口：外壳 / 深链按节名展开对应折叠节（手风琴互斥）。 */
export function openSection(name) {
  if (!currentAccordion) return;
  const sec = currentAccordion.sections[name];
  if (!sec) return;
  Object.keys(currentAccordion.sections).forEach((k) => {
    setSection(currentAccordion, currentAccordion.sections[k], k === name);
  });
  /* 深链直开：定位到目标节标题，确保展开节滚入可视区（不在视口才滚动，就近对齐）。 */
  if (sec.head && typeof sec.head.scrollIntoView === 'function') {
    sec.head.scrollIntoView({ block: 'nearest' });
  }
}

function buildShell(ui) {
  const root = ui.el('div', 'blocks');

  const headBox = ui.el('div', 'group-head');
  const titleBox = ui.el('div');
  titleBox.appendChild(ui.el('div', 'page-title', '引导与设置'));
  const meta = ui.el('span', 'page-meta', '');
  meta.style.display = 'block';
  meta.style.marginTop = '12px';
  titleBox.appendChild(meta);
  headBox.appendChild(titleBox);
  const headBtns = ui.el('div', '');
  headBtns.style.display = 'flex';
  headBtns.style.alignItems = 'center';
  headBtns.style.gap = '8px';
  headBtns.style.flexWrap = 'wrap';
  const openWizardBtn = styleActionBtn(ui.el('span', 'wizard-btn', '首次启动向导'), true);
  openWizardBtn.title = '打开首次启动向导弹窗';
  const copyAll = ui.el('span', 'tool-btn', '复制全部 JSON');
  copyAll.title = '复制契约规范全文';
  headBtns.appendChild(openWizardBtn);
  headBtns.appendChild(copyAll);
  headBox.appendChild(headBtns);
  const actionsHost = ui.el('div', 'head-actions');
  headBox.appendChild(actionsHost);
  root.appendChild(headBox);

  const acc = buildAccordion(ui);
  root.appendChild(acc.root);
  const sec = acc.sections;

  /* ① 快速开始（静态摘录，不依赖 spec 接口：骨架建成即填充） */
  const quickBox = sec.quick.body;
  fillQuick(ui, quickBox);

  /* ② 路由与写门 */
  const gateTextBox = sec.gate.body;
  fillGate(ui, gateTextBox);

  /* ③ 契约参考：现有 readout 表与代码折叠折入本节 */
  const schemaBody = sec.schema.body;

  const manifest = makeBlock(ui, 'manifest 字段');
  schemaBody.appendChild(manifest.b);
  const manifestBox = manifest.body;

  const index = makeBlock(ui, 'index.ts 后端入口');
  schemaBody.appendChild(index.b);
  const ctxBox = ui.el('div');
  const optBox = ui.el('div');
  const indexPreHead = ui.el('div', 'group-head');
  const indexWrap = ui.el('div', 'dt-wrap');
  const indexHolder = { block: null };
  index.body.appendChild(ctxBox);
  index.body.appendChild(optBox);
  index.body.appendChild(indexPreHead);
  index.body.appendChild(indexWrap);

  const sink = makeBlock(ui, '二进制输出 · ctx.send');
  schemaBody.appendChild(sink.b);
  const sinkNote = ui.el('div', 'info-row');
  sinkNote.appendChild(ui.el('td', 'info-label', '说明'));
  sinkNote.appendChild(ui.el('td', 'info-value', '音频 / 图片 / 下载类响应走 ctx.send；content-type 受白名单约束，单次 ≤ 8MB，禁改响应头不会写进响应。下方清单由运行时常量推导。'));
  const sinkWrap = ui.el('div', 'dt-wrap');
  const sinkHolder = { block: null };
  sink.body.appendChild(sinkNote);
  sink.body.appendChild(sinkWrap);

  const uiBlock = makeBlock(ui, 'ui.js 前端页面');
  schemaBody.appendChild(uiBlock.b);
  const uiCtxBox = ui.el('div');
  const helperBox = ui.el('div');
  const ruleBox = ui.el('div');
  const uiPreHead = ui.el('div', 'group-head');
  const uiWrap = ui.el('div', 'dt-wrap');
  const uiHolder = { block: null };
  uiBlock.body.appendChild(uiCtxBox);
  uiBlock.body.appendChild(helperBox);
  uiBlock.body.appendChild(ruleBox);
  uiBlock.body.appendChild(uiPreHead);
  uiBlock.body.appendChild(uiWrap);

  const gate = makeBlock(ui, '门与错误码');
  schemaBody.appendChild(gate.b);
  const gateBox = ui.el('div');
  const errorBox = ui.el('div');
  gate.body.appendChild(gateBox);
  gate.body.appendChild(errorBox);

  const example = makeBlock(ui, '真实插件示例');
  schemaBody.appendChild(example.b);
  const choiceRow = ui.el('div', 'group-head');
  choiceRow.style.flexWrap = 'wrap';
  choiceRow.style.alignItems = 'center';
  choiceRow.style.rowGap = '8px';
  choiceRow.setAttribute('role', 'radiogroup');
  choiceRow.setAttribute('aria-label', '示例插件');
  const exampleBox = ui.el('div');
  example.body.appendChild(choiceRow);
  example.body.appendChild(exampleBox);

  /* ④ 打包与安装 */
  const installBox = sec.install.body;
  fillInstall(ui, installBox);

  /* ④.5 能力与外观契约（静态骨架空箱，等 spec 到位后按唯一真源填充） */
  const capabilityBox = sec.capability.body;

  /* ⑤ 设置：面板由 _shared 单实现挂载（render 阶段异步填充） */
  const settingsBox = sec.settings.body;

  return {
    root,
    meta,
    openWizardBtn,
    copyAll,
    actionsHost,
    acc,
    quickBox,
    manifestBox,
    ctxBox,
    optBox,
    indexPreHead,
    indexWrap,
    indexHolder,
    sinkWrap,
    sinkHolder,
    uiCtxBox,
    helperBox,
    ruleBox,
    uiPreHead,
    uiWrap,
    uiHolder,
    gateBox,
    errorBox,
    choiceRow,
    exampleBox,
    installBox,
    capabilityBox,
    settingsBox,
    gateTextBox,
    exampleBlocks: {},
  };
}

/* 示例切换：span + role=radio，选中项保持高亮，不重建整页。 */
function wireChoices(ui, choiceRow, state, onPick) {
  choiceRow.replaceChildren();
  EXAMPLE_CHOICES.forEach((choice) => {
    const on = choice.id === state.currentExampleId;
    const node = ui.el('span', 'tool-btn', choice.label);
    node.setAttribute('role', 'radio');
    node.setAttribute('aria-checked', on ? 'true' : 'false');
    if (on) node.classList.add('is-active');
    node.title = on ? '当前示例' : '查看 ' + choice.id + ' 插件原文';
    onActivate(node, () => {
      if (choice.id === state.currentExampleId) return;
      state.currentExampleId = choice.id;
      onPick();
    });
    choiceRow.appendChild(node);
  });
}

/* ISO 时间戳按本机时区格式化为本地时间，不硬编码时区偏移。 */
function fmtLocal(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function renderData(ui, state, spec, example) {
  const r = state && state.refs;
  if (!r) return;

  if (spec && spec.ok !== false) {
    r.meta.textContent = '契约 v' + String(spec.contractVersion || '1.1') + ' · 生成于 ' + fmtLocal(spec.generatedAt);
    fillManifestTable(ui, r.manifestBox, (spec.manifestSchema && spec.manifestSchema.fields) || []);
    fillCtxTable(ui, r.ctxBox, spec.ctxMembers || [], ['成员', '签名', '说明'], ['128px', '214px', '1fr']);
    fillOptionTable(ui, r.optBox, spec.routeOptions || []);
    fillCtxTable(ui, r.uiCtxBox, spec.uiCtxMembers || [], ['成员', '说明'], ['128px', '1fr']);
    fillHelperTable(ui, r.helperBox, spec.uiHelpers || []);
    fillRuleList(ui, r.ruleBox, spec.uiRules || []);
    fillGateTable(ui, r.gateBox, spec.gateOrder || []);
    fillErrorTable(ui, r.errorBox, spec.errorCodes || []);

    const indexExample = example && example.index ? example.index : '';
    mountOrSetBlock(ui, r.indexWrap, r.indexHolder, { name: 'index.ts', lang: 'TS', text: indexExample });
    r.indexPreHead.replaceChildren();
    r.indexPreHead.appendChild(ui.el('span', 'section-title', '最小只读路由示例（timeline/index.ts）'));

    const sinkText = spec.responseSinks ? JSON.stringify(spec.responseSinks, null, 2) : '';
    mountOrSetBlock(ui, r.sinkWrap, r.sinkHolder, { name: 'responseSinks.json', lang: 'JSON', text: sinkText });

    const uiExample = example && example.ui ? example.ui : '';
    mountOrSetBlock(ui, r.uiWrap, r.uiHolder, { name: 'ui.js', lang: 'JS', text: uiExample });
    r.uiPreHead.replaceChildren();
    r.uiPreHead.appendChild(ui.el('span', 'section-title', '最小页面示例（timeline/ui.js）'));

    state.copyAllText = JSON.stringify(spec, null, 2);
    fillCapability(ui, r.capabilityBox, spec.capabilityContract);
  } else {
    r.meta.textContent = '契约规范暂不可用';
    fillCapability(ui, r.capabilityBox, null);
  }

  fillExample(ui, r.exampleBox, r.exampleBlocks, example);
}

function fillHelperTable(ui, box, helpers) {
  box.replaceChildren();
  const rows = (helpers || []).map((h) => [h.name, h.signature || '']);
  box.appendChild(readoutTable(ui, ['helper', '签名'], rows, ['150px', '1fr']));
}

/* W190：能力与外观契约 —— 文案唯一真源在 index.ts 的 capabilityContract（随 /api/contract/spec 下发），
   本页只做渲染，不另抄一份口径；spec 缺失或该段为空时给一行说明而不是画空表。 */
function fillCapability(ui, box, cap) {
  box.replaceChildren();
  const groups = [
    { key: 'appearance', title: '外观与交互', cols: ['项', '口径'] },
    { key: 'singleEntity', title: '单实体 · 语义聚拢与轮转', cols: ['项', '口径'] },
    { key: 'performance', title: '态势感知与性能', cols: ['项', '口径'] },
  ];
  const all = cap && typeof cap === 'object' ? cap : null;
  const hasAny = !!all && groups.some((g) => Array.isArray(all[g.key]) && all[g.key].length > 0);
  if (!hasAny) {
    box.appendChild(ui.el('div', 'setting-hint', '契约规范暂不可用，能力清单等下次取数成功后再显示。'));
    return;
  }
  groups.forEach((g) => {
    const items = Array.isArray(all[g.key]) ? all[g.key] : [];
    if (items.length === 0) return;
    const blk = makeBlock(ui, g.title);
    box.appendChild(blk.b);
    const rows = items.map((it) => [String(it && it.tag ? it.tag : ''), String(it && it.text ? it.text : '')]);
    blk.body.appendChild(readoutTable(ui, g.cols, rows, ['150px', '1fr']));
  });
}

async function loadExample(ctx, id) {
  const r = await ctx.api.get('/api/contract/example?id=' + encodeURIComponent(id));
  return r && r.ok !== false ? r : null;
}

export default {
  stage: 'P2',

  async render(ctx) {
    const ui = ctx.ui;
    const state = { refs: null, lastSig: '', currentExampleId: 'timeline', copyAllText: '', settingsHandle: null };
    state.refs = buildShell(ui);
    const root = state.refs.root;
    root.__contractState = state;

    onActivate(state.refs.openWizardBtn, () => {
      openWizardModal(ctx, ui);
    });
    onActivate(state.refs.copyAll, () => {
      if (!state.copyAllText) return;
      void copyText(state.copyAllText, state.refs.copyAll, null);
    });

    const spec = await ctx.api.get('/api/contract/spec');
    let example = await loadExample(ctx, state.currentExampleId);

    mountActions(ctx, state.refs.actionsHost);

    const rebindChoices = () => {
      wireChoices(ui, state.refs.choiceRow, state, () => {
        void (async () => {
          example = await loadExample(ctx, state.currentExampleId);
          rebindChoices();
          renderData(ui, state, spec, example);
        })();
      });
    };
    rebindChoices();

    renderData(ui, state, spec, example);
    state.lastSig = sigOf(spec, example, state.currentExampleId);

    /* ⑤ 设置：共用 _shared 单实现面板（与 #settings 薄壳同一份） */
    state.settingsHandle = await renderSettingsPanel(ctx, state.refs.settingsBox);

    /* 深链展开：#help/<name>；默认展开快速开始（首次启动向导改为独立弹窗 + 顶部按钮触发） */
    openSection(sectionFromHash() || 'quick');

    return root;
  },

  async update(ctx, host) {
    if (!host || !(host instanceof Element)) return;
    const st = host.__contractState;
    if (!st || !st.refs) return;
    const ui = ctx.ui;
    const spec = await ctx.api.get('/api/contract/spec');
    const example = await loadExample(ctx, st.currentExampleId);
    const sig = sigOf(spec, example, st.currentExampleId);
    if (sig !== st.lastSig) {
      st.lastSig = sig;
      renderData(ui, st, spec, example);
    }
    if (st.settingsHandle && typeof st.settingsHandle.update === 'function') {
      await st.settingsHandle.update(ctx);
    }
  },
};
