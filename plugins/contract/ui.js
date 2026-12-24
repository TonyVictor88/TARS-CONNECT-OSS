'use strict';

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

/* ① 正式帮助中心：面向所有人类用户的零门槛上手指南（置顶展示） */
const HUMAN_GUIDE_STEPS = [
  '启动控制台：双击 start.bat（或 node server/index.ts）打开 http://127.0.0.1:3210；首次使用点顶部「首次启动向导」按 4 步填完即可。',
  '无 QQ 也能聊：在「对话」页配置任意 OpenAI 兼容地址与模型（Lite 直连模式），自动接入 .tars-save 四层存档与记忆。',
  '接入 QQ 桥（全自动发现）：新群/新私聊触发事件后会自动申请，管理员只需私聊发 /allow add <群号>（或 /allow add private <QQ号>）。QQ 桥是唯一准入真源，机器人昵称、QQ 号与唤醒词全部动态读取，无需改源码或填双份名单。',
  '统一主意识（告别左右脑互搏）：在主人私聊/控制台说清方向，或在「安全与动作闸 → 统一意识」卡片下发主控口径、跨通道禁区（0ms 拦截外发）与跨通道承诺账本（私聊条目绝不泄露至公开群）。',
  '全自动更新：点本页顶部「检查更新 → 一键全自动更新」。无冲突自动备份至 .rollback/ 并无感升级；如遇本地定制分叉/冲突会自动安全暂停并弹出可复制的脱敏 AI 提示词。',
  '交流与反馈：技术交流 QQ 群 1141377556（部署答疑、插件开发、本地模型调优与体验反馈）。',
];

/* ① 面向所有 AI Agent 的一键复制协作契约 */
const AI_GUIDE_PROMPT = [
  '你正在协助操作 TARS-CONNECT 控制台与扩展生态，请严格遵守以下唯一真源与红线：',
  '1. 【单一准入真源】群/私聊白名单只允许保存在接入桥 qq-bridge/config.json，严禁在下游宿主或插件再维护第二份列表；会话角色统一分为 master / group / external_private / task。',
  '2. 【零硬编码环境】严禁写死群号、QQ 号、角色名/唤醒词正则；身份、名单、唤醒词与投递目标必须从运行时配置源（如 /api/status 或事件信封）动态读取，缺结构化事实宁可降级中性也不要用文本正则硬猜。',
  '3. 【事件驱动禁轮询】资源发现、权限申请与状态同步优先使用原生事件触发器，默认不新增 setInterval 后台轮询。',
  '4. 【归一化单一实体】通道统一投影为 owner_private / group_public / external_private / console；master 单向发布非隐私主控口径（ExecutiveDirective），共享受众隔离承诺账本（EntityCommitment），外发出口过 0ms 一致性硬仲裁闸。',
  '5. 【安全与更新边界】发现≠准入；默认拒绝且读档不复活已撤销权限；更新器先 dry-run 校验 SHA-256，遇到本地分叉/冲突立即暂停并输出脱敏提示词，绝不打印或提交 .env / API Key / token。',
  '6. 【开发与验证闭环】新增插件前必须查重，复制 plugins/_template/ 并跑 node tools/verify/plugin-check.mjs --id <id> 到 0 FAIL；前端严禁拼接 HTML 字符串、硬编码色值、数值透明色与空异常吞没；社区交流 QQ 群：1141377556。',
].join('\n');

/* ① 快速开始 · 插件开发一句话指令（§零 L18，去掉宿主机绝对路径） */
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

  box.appendChild(ui.el('div', 'section-title', '新手与日常使用指南（零门槛 · 所有人照做）'));
  HUMAN_GUIDE_STEPS.forEach((line, i) => {
    const row = ui.el('div', 'onboard-step');
    row.appendChild(ui.el('span', 'onboard-step-no', String(i + 1)));
    row.appendChild(ui.el('div', 'onboard-step-text', line));
    box.appendChild(row);
  });

  const aiHead = ui.el('div', 'group-head');
  aiHead.style.marginTop = '12px';
  aiHead.appendChild(ui.el('span', 'section-title', '给所有 AI Agent 的统一操作契约（可整段复制）'));
  const copyAiBtn = ui.el('span', 'tool-btn', '复制 AI 指南');
  copyAiBtn.setAttribute('role', 'button');
  aiHead.appendChild(copyAiBtn);
  box.appendChild(aiHead);
  const aiPre = ui.el('pre', 'dt-cell-mono');
  aiPre.textContent = AI_GUIDE_PROMPT;
  aiPre.style.whiteSpace = 'pre-wrap';
  onActivate(copyAiBtn, () => { void copyText(AI_GUIDE_PROMPT, copyAiBtn, aiPre); });
  box.appendChild(aiPre);

  box.appendChild(ui.el('div', 'section-title', '插件开发快速开始'));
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

/* ---- 折叠页栏（accordion）：七节标题行可点，role=button + aria-expanded + aria-controls，键盘可达 ---- */

const SECTIONS = [
  { id: 'quick', title: '快速开始' },
  { id: 'doctor', title: '体检与修复' },
  { id: 'gate', title: '路由与写门' },
  { id: 'schema', title: '契约参考' },
  { id: 'capability', title: '能力与外观契约' },
  { id: 'install', title: '打包与安装' },
  { id: 'settings', title: '设置' },
];

const ONBOARD_DONE_KEY = 'tars.onboarding.done';
const ONBOARD_DISMISSED_KEY = 'tars.onboarding.dismissed';
const WIZARD_BACKDROP_ID = 'tars-wizard-backdrop';

export function isOnboardingDone() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(ONBOARD_DONE_KEY) === '1';
  } catch {
    return false;
  }
}

function setOnboardingDismissed() {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(ONBOARD_DISMISSED_KEY, '1');
  } catch { /* ignore storage restrictions */ }
}

function setOnboardingDone(done) {
  try {
    if (typeof localStorage !== 'undefined') {
      if (done) localStorage.setItem(ONBOARD_DONE_KEY, '1');
      else localStorage.removeItem(ONBOARD_DONE_KEY);
    }
    if (done && typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(ONBOARD_DISMISSED_KEY, '1');
    }
  } catch { /* ignore storage restrictions */ }
  void fetch('/api/onboarding/status', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ done: Boolean(done) }),
  }).catch(() => { /* ignore offline persistence error; localStorage still holds state */ });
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
  const wrap = ui.el('div', 'blocks');
  wrap.style.gap = '10px';

  const makeStep = (no, title, hint) => {
    const s = ui.el('div', 'block');
    const head = ui.el('div', 'block-head');
    head.appendChild(ui.el('div', 'block-title', no + ' · ' + title));
    const body = ui.el('div', 'block-body');
    if (hint) {
      const h = ui.el('div', 'setting-hint', hint);
      h.style.marginBottom = '8px';
      body.appendChild(h);
    }
    s.appendChild(head);
    s.appendChild(body);
    return { s, body };
  };

  const makeLabeledInput = (labelText, placeholder, type) => {
    const boxEl = ui.el('div', '');
    boxEl.style.display = 'flex';
    boxEl.style.flexDirection = 'column';
    boxEl.style.gap = '4px';
    boxEl.style.flex = '1 1 180px';
    boxEl.style.minWidth = '160px';
    boxEl.appendChild(ui.el('span', 'setting-hint', labelText));
    const inp = ui.el('input', 'tars-input');
    if (type) inp.type = type;
    inp.placeholder = placeholder || '';
    boxEl.appendChild(inp);
    return { boxEl, inp };
  };

  const goAndClose = (hash) => {
    try { if (typeof location !== 'undefined') location.hash = hash; } catch { /* ignore */ }
    if (hooks && typeof hooks.onClose === 'function') hooks.onClose();
  };

  let mode = 'dual-brain';
  let probeText = '正在检查电脑环境…';
  let checkboxes = [];

  // Step 1: Direction choice first (showcases TARS's real value proposition!)
  const s1 = makeStep(1, '先选你要怎么用 TARS', 'TARS 的核心优势是「大小脑协同」和「插件接入」；自带网页直聊只是轻量体验通道，你可以按需要选一个方向开始。');
  const modeGrid = ui.el('div', '');
  modeGrid.style.display = 'grid';
  modeGrid.style.gridTemplateColumns = 'repeat(auto-fit, minmax(210px, 1fr))';
  modeGrid.style.gap = '10px';

  const MODES = [
    {
      id: 'dual-brain',
      title: '大小脑 + 自主协作（推荐）',
      desc: '主脑负责复杂思考与工具，小脑/本地模型负责低算力日常响应，配合插件跨平台行动。',
    },
    {
      id: 'plugins',
      title: 'QQ 桥 / 多通道 + 插件扩展',
      desc: '按需接入 QQ、实时陪看（See）、本地语音（TTS）、视觉标签等能力，随插随用。',
    },
    {
      id: 'lite',
      title: '极简网页直聊（轻量体验）',
      desc: '仅用来快速测试单个模型接口，功能精简，不会改动已有大小脑或 QQ 桥配置。',
    },
  ];

  const modeBtns = new Map();
  MODES.forEach((m) => {
    const card = ui.el('div', '');
    card.dataset.wf = 'frame';
    card.style.border = '1px solid var(--wf-border, var(--line))';
    card.style.padding = '12px';
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.justifyContent = 'space-between';
    card.style.gap = '8px';
    card.style.cursor = 'pointer';
    const top = ui.el('div', '');
    top.style.display = 'flex';
    top.style.flexDirection = 'column';
    top.style.gap = '6px';
    const title = ui.el('div', '', m.title);
    title.style.fontSize = '13px';
    title.style.color = 'var(--fg)';
    const desc = ui.el('div', 'setting-hint', m.desc);
    top.appendChild(title);
    top.appendChild(desc);
    const pickBtn = ui.el('span', 'tool-btn', '选择此方向');
    pickBtn.setAttribute('role', 'button');
    card.appendChild(top);
    card.appendChild(pickBtn);
    const select = () => {
      mode = m.id;
      syncModeView();
    };
    card.addEventListener('click', select);
    onActivate(pickBtn, (e) => {
      if (e && e.stopPropagation) e.stopPropagation();
      select();
    });
    modeBtns.set(m.id, { card, pickBtn });
    modeGrid.appendChild(card);
  });
  s1.body.appendChild(modeGrid);

  // Step 2: Context-aware guidance & config based on chosen direction
  const s2 = makeStep(2, '按你的方向开始', '');
  const s2Host = ui.el('div', '');
  s2.body.appendChild(s2Host);

  // Panel A: Dual-brain + SuperAgent (recommended)
  const panelDual = ui.el('div', '');
  panelDual.style.display = 'flex';
  panelDual.style.flexDirection = 'column';
  panelDual.style.gap = '10px';
  const probeLine = ui.el('div', '', probeText);
  probeLine.style.fontSize = '12.5px';
  const dualSteps = ui.el('div', 'readout');
  [
    ['① 接主脑', '启动或连接你的 DSH 主脑（负责推理、工具与复杂任务），入口在左侧「DSH Pro 编排」。'],
    ['② 配小脑', '按需在「低功耗 / 路由」里接本地低算力模型负责日常闲聊，降低云端开销。'],
    ['③ 装插件', '去「插件市场」按需开启 QQ 桥、实时陪看（See）、本地语音（TTS）等扩展。'],
  ].forEach(([k, v]) => {
    const r = elReadoutRow(ui, k, v);
    dualSteps.appendChild(r);
  });
  const dualBtns = ui.el('div', '');
  dualBtns.style.display = 'flex';
  dualBtns.style.flexWrap = 'wrap';
  dualBtns.style.gap = '8px';
  dualBtns.style.alignItems = 'center';
  const dualQuickNote = ui.el('span', 'setting-hint', '');
  const enableDualBtn = ui.el('span', 'tool-btn is-active', '一键启用推荐组件');
  onActivate(enableDualBtn, () => {
    void (async () => {
      const targetIds = ['overview', 'vivian', 'low-power', 'chat', 'archive', 'marketplace', 'gate'];
      dualQuickNote.textContent = '正在检查并启用推荐组件...';
      let installed = [];
      try {
        const listResp = await ctx.api.get('/api/plugins');
        if (listResp && Array.isArray(listResp.items)) installed = listResp.items;
      } catch (err) {
        dualQuickNote.textContent = '读取插件列表失败：' + (err && err.message ? err.message : String(err));
        return;
      }
      const byId = new Map(installed.map((it) => [it.id, it]));
      let okCount = 0;
      let failCount = 0;
      let brokenCount = 0;
      let skippedCount = 0;
      const failedIds = [];
      for (const id of targetIds) {
        const row = byId.get(id);
        if (!row) { skippedCount += 1; continue; }
        const healthy = row.enabled && row.status !== 'broken' && row.status !== 'error' && !row.error;
        if (healthy) continue;
        const res = await postWithWriteGate(ctx, {
          pluginId: id,
          family: 'enabled',
          action: 'enabled',
          url: '/api/plugins/' + id + '/enabled',
          body: { enabled: true },
          lockKey: 'contract-dual-enable-' + id,
        });
        if (res.ok) okCount += 1;
        else { failCount += 1; failedIds.push(id); }
      }
      // 刷新真实运行状态，避免把 enabled=true 但 status=broken 的组件误报为已启用。
      try {
        const afterResp = await ctx.api.get('/api/plugins');
        if (afterResp && Array.isArray(afterResp.items)) {
          const afterById = new Map(afterResp.items.map((it) => [it.id, it]));
          for (const id of targetIds) {
            const row = afterById.get(id);
            if (!row) continue;
            if (row.enabled && (row.status === 'broken' || row.status === 'error' || row.error)) {
              brokenCount += 1;
              if (!failedIds.includes(id)) failedIds.push(id);
            }
          }
        }
      } catch (_err) {
        // 刷新失败时保留上面的逐项结果
      }
      if (okCount || failCount || brokenCount) {
        const parts = [];
        if (okCount) parts.push('已启用 ' + okCount + ' 项');
        if (failCount) parts.push('启用失败 ' + failCount + ' 项');
        if (brokenCount) parts.push('挂载异常 ' + brokenCount + ' 项（' + failedIds.join(', ') + '）');
        if (skippedCount) parts.push('未安装 ' + skippedCount + ' 项已跳过');
        dualQuickNote.textContent = parts.join('，');
      } else {
        dualQuickNote.textContent = skippedCount
          ? ('已安装推荐组件均已正常启用（未安装 ' + skippedCount + ' 项已跳过）')
          : '推荐组件均已正常启用';
      }
      void runProbe();
    })();
  });
  dualBtns.appendChild(enableDualBtn);
  dualBtns.appendChild(onActivate(ui.el('span', 'tool-btn', '打开 DSH / 大小脑'), () => goAndClose('#vivian')));
  dualBtns.appendChild(onActivate(ui.el('span', 'tool-btn', '打开插件市场'), () => goAndClose('#marketplace')));
  dualBtns.appendChild(onActivate(ui.el('span', 'tool-btn', '重新检查环境'), () => { void runProbe(); }));
  panelDual.appendChild(probeLine);
  panelDual.appendChild(dualSteps);
  panelDual.appendChild(dualBtns);
  panelDual.appendChild(dualQuickNote);

  // Panel B: Plugins & Channels
  const panelPlugins = ui.el('div', '');
  panelPlugins.style.display = 'flex';
  panelPlugins.style.flexDirection = 'column';
  panelPlugins.style.gap = '10px';
  panelPlugins.appendChild(ui.el('div', 'setting-hint', '常用功能已经默认勾好；想浏览更多分类、安装插件 ZIP 或看权限说明，直接打开「插件市场」。'));
  const pluginBox = ui.el('div', '');
  pluginBox.style.display = 'grid';
  pluginBox.style.gridTemplateColumns = 'repeat(auto-fill, minmax(220px, 1fr))';
  pluginBox.style.gap = '8px';
  const applyRow = ui.el('div', '');
  applyRow.style.display = 'flex';
  applyRow.style.flexWrap = 'wrap';
  applyRow.style.gap = '8px';
  applyRow.style.alignItems = 'center';
  const applyBtn = ui.el('span', 'tool-btn is-active', '应用功能开关');
  const openMarketBtn = onActivate(ui.el('span', 'tool-btn', '打开插件市场'), () => goAndClose('#marketplace'));
  const applyNote = ui.el('span', 'setting-hint', '');
  applyRow.appendChild(applyBtn);
  applyRow.appendChild(openMarketBtn);
  applyRow.appendChild(applyNote);
  panelPlugins.appendChild(pluginBox);
  panelPlugins.appendChild(applyRow);

  // Panel C: Brain program selector + manual configuration (never auto-probes paid APIs or local ports!)
  const panelLite = ui.el('div', '');
  panelLite.style.display = 'flex';
  panelLite.style.flexDirection = 'column';
  panelLite.style.gap = '10px';
  panelLite.appendChild(ui.el('div', 'setting-hint', '先选择你实际使用的主脑程序，再手动填写地址与凭据（安全边界：向导绝不自动扫描端口或触发计费探测）。'));
  const brainRow = ui.el('div', '');
  brainRow.style.display = 'flex';
  brainRow.style.flexWrap = 'wrap';
  brainRow.style.gap = '8px';
  const brainGuide = ui.el('div', 'readout');
  const liteFormWrap = ui.el('div', '');
  liteFormWrap.style.display = 'flex';
  liteFormWrap.style.flexDirection = 'column';
  liteFormWrap.style.gap = '10px';
  const cfgRow = ui.el('div', '');
  cfgRow.style.display = 'flex';
  cfgRow.style.flexWrap = 'wrap';
  cfgRow.style.alignItems = 'flex-end';
  cfgRow.style.gap = '10px';
  const urlF = makeLabeledInput('接口地址（手动填写）', '例：https://api.example.com/v1');
  urlF.boxEl.style.flex = '1.4 1 230px';
  const modelF = makeLabeledInput('模型名字（手动填写）', '例：你的模型 ID');
  const keyF = makeLabeledInput('API 密钥（本地模型可留空）', '粘贴你的密钥', 'password');
  const baseUrlInput = urlF.inp;
  const modelInput = modelF.inp;
  const apiKeyInput = keyF.inp;
  const saveBar = ui.el('div', '');
  saveBar.style.display = 'flex';
  saveBar.style.flexWrap = 'wrap';
  saveBar.style.alignItems = 'center';
  saveBar.style.gap = '10px';
  const saveCfgBtn = ui.el('span', 'tool-btn is-active', '保存网页直聊设置');
  const enableChatBtn = ui.el('span', 'tool-btn', '启用网页对话插件');
  enableChatBtn.hidden = true;
  const cfgNote = ui.el('span', 'setting-hint', '请选定主脑程序后手动填写，未确认前不会发起任何请求。');
  saveBar.appendChild(saveCfgBtn);
  saveBar.appendChild(enableChatBtn);
  saveBar.appendChild(cfgNote);

  const BRAIN_PROGRAMS = [
    {
      id: 'openai_compat',
      label: 'OpenAI 兼容 API（手动）',
      showLiteForm: true,
      note: '手动填写服务商提供的 Base URL、模型 ID 与 API 密钥；仅写入本机 user-data/lite-chat.json。',
      rows: [],
    },
    {
      id: 'local_engine',
      label: '本地推理引擎',
      showLiteForm: true,
      note: '手动填写你的本地推理服务地址（如 Ollama / llama.cpp / ninfer-all），向导不自动扫端口，密钥可留空。',
      rows: [['说明', '确认本地推理服务已手动启动后，再填入实际监听的 http://127.0.0.1:<端口>/v1 与模型名。']],
    },
    {
      id: 'external_cli',
      label: '外部 CLI 主脑',
      showLiteForm: false,
      note: '适合已有 gemini / codex / claude CLI 的开发者，请在终端完成登录与授权。',
      rows: [
        ['前置', '在终端确认目标 CLI 已安装并完成账号登录（本向导不代读登录态、不调用付费命令）。'],
        ['接入', '按 docs/superagent-setup-guide.md 核对外部主脑配置后，前往左侧「DSH Pro 编排」或「设置」检查连接。'],
      ],
    },
    {
      id: 'dsh_pro',
      label: 'DSH Pro 主脑',
      showLiteForm: false,
      note: '使用独立 DSH 服务承担推理与多工具协作，请手动确认 dsh.baseUrl。',
      rows: [
        ['配置', '在 qq-bridge/config.json 手动核对 dsh.baseUrl（不自动猜测或替换）。'],
        ['入口', '点击上方「大小脑 + 自主协作（推荐）」可一键跳转「DSH Pro 编排」页面。'],
      ],
    },
  ];
  let selectedBrain = 'openai_compat';
  const brainBtnMap = new Map();
  const renderBrainSelection = () => {
    const def = BRAIN_PROGRAMS.find((b) => b.id === selectedBrain) || BRAIN_PROGRAMS[0];
    brainBtnMap.forEach((btn, id) => {
      btn.className = id === def.id ? 'tool-btn is-active' : 'tool-btn';
      btn.setAttribute('aria-pressed', id === def.id ? 'true' : 'false');
    });
    brainGuide.replaceChildren();
    def.rows.forEach(([k, v]) => brainGuide.appendChild(elReadoutRow(ui, k, v)));
    brainGuide.hidden = def.rows.length === 0;
    liteFormWrap.hidden = !def.showLiteForm;
    cfgNote.textContent = def.note;
  };
  BRAIN_PROGRAMS.forEach((b) => {
    const btn = ui.el('span', 'tool-btn', b.label);
    btn.setAttribute('role', 'button');
    onActivate(btn, () => {
      selectedBrain = b.id;
      renderBrainSelection();
      if (b.showLiteForm) baseUrlInput.focus();
    });
    brainBtnMap.set(b.id, btn);
    brainRow.appendChild(btn);
  });
  cfgRow.appendChild(urlF.boxEl);
  cfgRow.appendChild(modelF.boxEl);
  cfgRow.appendChild(keyF.boxEl);
  liteFormWrap.appendChild(cfgRow);
  liteFormWrap.appendChild(saveBar);
  panelLite.appendChild(brainRow);
  panelLite.appendChild(brainGuide);
  panelLite.appendChild(liteFormWrap);
  renderBrainSelection();

  s2Host.appendChild(panelDual);
  s2Host.appendChild(panelPlugins);
  s2Host.appendChild(panelLite);

  // Step 3: Compact optional partner save slot (only shown prominently when in lite mode, subtle note otherwise)
  const s3 = makeStep(3, '独立记忆存档（可选）', '给网页直聊 / 跨模型换脑建一个独立存档槽；不影响你现有的 vivian 人设与老数据。');
  const slotRow = ui.el('div', '');
  slotRow.style.display = 'flex';
  slotRow.style.flexWrap = 'wrap';
  slotRow.style.alignItems = 'flex-end';
  slotRow.style.gap = '10px';
  const agentF = makeLabeledInput('伙伴名字', '例：小助手');
  agentF.inp.value = 'AI 伙伴';
  const slotF = makeLabeledInput('存档编号（一般不用改）', 'default');
  slotF.inp.value = 'default';
  const agentInput = agentF.inp;
  const slotInput = slotF.inp;
  const createSlotBtn = ui.el('span', 'tool-btn', '保存并启用存档');
  const slotNote = ui.el('span', 'setting-hint', '');
  slotRow.appendChild(agentF.boxEl);
  slotRow.appendChild(slotF.boxEl);
  slotRow.appendChild(createSlotBtn);
  slotRow.appendChild(slotNote);
  s3.body.appendChild(slotRow);

  const syncModeView = () => {
    modeBtns.forEach(({ pickBtn }, id) => {
      const active = id === mode;
      pickBtn.className = active ? 'tool-btn is-active' : 'tool-btn';
      pickBtn.textContent = active ? '已选择' : '选择此方向';
    });
    panelDual.hidden = mode !== 'dual-brain';
    panelPlugins.hidden = mode !== 'plugins';
    panelLite.hidden = mode !== 'lite';
    s3.s.hidden = mode === 'plugins';
  };
  syncModeView();

  wrap.appendChild(s1.s);
  wrap.appendChild(s2.s);
  wrap.appendChild(s3.s);
  box.appendChild(wrap);

  function elReadoutRow(uiHelper, k, v) {
    const r = uiHelper.el('div', 'readout-row');
    const name = uiHelper.el('span', 'ro-name', k);
    name.style.whiteSpace = 'nowrap';
    name.style.flex = '0 0 88px';
    const val = uiHelper.el('span', 'ro-addr', v);
    val.style.flex = '1 1 auto';
    val.style.whiteSpace = 'normal';
    r.appendChild(name);
    r.appendChild(val);
    return r;
  }

  const verifyChatReady = async () => {
    try {
      const chatState = await ctx.api.get('/api/chat/state');
      if (chatState && chatState.ok !== false) {
        enableChatBtn.hidden = true;
        return { ready: true, detail: '对话接口已就绪（尚未发送真实测试消息）' };
      }
      enableChatBtn.hidden = false;
      return { ready: false, detail: '对话插件未就绪' };
    } catch {
      enableChatBtn.hidden = false;
      return { ready: false, detail: '对话插件（chat）尚未启用，请点「启用网页对话插件」后再去「对话」页' };
    }
  };

  onActivate(enableChatBtn, () => {
    void (async () => {
      cfgNote.textContent = '正在启用网页对话插件...';
      const res = await postWithWriteGate(ctx, {
        pluginId: 'chat',
        family: 'enabled',
        action: 'enabled',
        url: '/api/plugins/chat/enabled',
        body: { enabled: true },
        lockKey: 'contract-enable-chat',
      });
      if (!res.ok) {
        cfgNote.textContent = '启用失败：' + (res.error || '请稍后在扩展列表重试');
        return;
      }
      const check = await verifyChatReady();
      cfgNote.textContent = check.ready ? '已启用网页对话插件，可去左侧「对话」页体验' : check.detail;
      void runProbe({ preserveCfgNote: true });
    })();
  });

  const runProbe = async (opts) => {
    const preserveCfgNote = Boolean(opts && opts.preserveCfgNote);
    try {
      const [r, lc, pluginsResp] = await Promise.all([
        ctx.api.get('/api/onboarding/probe'),
        ctx.api.get('/api/onboarding/lite-config'),
        ctx.api.get('/api/plugins').catch((err) => ({ ok: false, _err: err })),
      ]);
      if (r && r.ok !== false) {
        const c = r.clis || {};
        const found = Object.keys(c).filter((k) => c[k]);
        const osName = r.platform === 'win32' ? 'Windows' : r.platform === 'darwin' ? 'macOS' : r.platform;
        probeText = '环境就绪 · ' + osName + ' · 内存 ' + r.totalMemGb + ' GB · 已检测工具：' + (found.length ? found.join('、') : '无');
        probeLine.textContent = probeText;
      }
      if (lc && lc.ok !== false) {
        baseUrlInput.value = lc.baseUrl || '';
        modelInput.value = lc.model || '';
        agentInput.value = lc.agentName || 'AI 伙伴';
        slotInput.value = lc.saveSlot || 'default';
        if (!preserveCfgNote) {
          cfgNote.textContent = lc.configured ? ('配置已保存' + (lc.hasApiKey ? '（已保存密钥）' : '')) : '尚未填写';
        }
      }
      pluginBox.replaceChildren();
      checkboxes = [];
      const coreItems = pluginsResp && pluginsResp.ok !== false && Array.isArray(pluginsResp.items)
        ? pluginsResp.items
        : null;
      if (!coreItems) {
        applyNote.textContent = '读取已安装插件失败，请点「重新检查环境」重试';
      } else {
        const hiddenIds = new Set(['plugins', 'contract', 'guardian']);
        for (const item of coreItems) {
          if (!item || !item.id || hiddenIds.has(item.id)) continue;
          const label = ui.el('label', '');
          label.title = item.id;
          label.style.display = 'flex';
          label.style.gap = '6px';
          label.style.alignItems = 'center';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = Boolean(item.enabled);
          label.appendChild(cb);
          label.appendChild(ui.el('span', '', item.name || item.id));
          pluginBox.appendChild(label);
          checkboxes.push({ id: item.id, initial: Boolean(item.enabled), cb });
        }
        const chatRow = coreItems.find((x) => x && x.id === 'chat');
        enableChatBtn.hidden = Boolean(chatRow && chatRow.enabled);
      }
    } catch (err) {
      probeLine.textContent = '环境检查失败，可直接点右下角跳过：' + (err && err.message ? err.message : String(err));
    }
  };

  onActivate(saveCfgBtn, () => {
    void wizardPostJson('/api/onboarding/lite-config', {
      baseUrl: baseUrlInput.value.trim(),
      model: modelInput.value.trim(),
      apiKey: apiKeyInput.value.trim(),
      agentName: agentInput.value.trim() || 'AI 伙伴',
      saveSlot: slotInput.value.trim() || 'default',
    }).then(async (res) => {
      apiKeyInput.value = '';
      if (!(res && res.ok)) {
        cfgNote.textContent = (res && res.error) || '保存失败，请检查地址和模型名';
        return;
      }
      const chatCheck = await verifyChatReady();
      cfgNote.textContent = chatCheck.ready
        ? '配置已保存（' + chatCheck.detail + '）'
        : ('配置已保存，但' + chatCheck.detail);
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
          ? ('已启用「' + agentName + '」存档' + (created && created.ok ? '' : '（复用已有存档）'))
          : ((active && active.error) || '保存失败');
      } catch (err) {
        slotNote.textContent = '保存异常：' + (err && err.message ? err.message : String(err));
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
      applyNote.textContent = '已更新：成功 ' + okCount + ' 项' + (failCount ? '，失败 ' + failCount + ' 项' : '');
      if (hooks && typeof hooks.onStatus === 'function') hooks.onStatus(applyNote.textContent);
    })();
  });

  return { runProbe };
}

const UPDATER_MODAL_ID = 'tars-updater-prompt-backdrop';

function openAgentPromptModal(ui, payload) {
  if (!ui || typeof document === 'undefined') return null;
  const existing = document.getElementById(UPDATER_MODAL_ID);
  if (existing) existing.remove();

  const lastFocus = document.activeElement;
  const backdrop = ui.el('div', 'set-modal-backdrop');
  backdrop.id = UPDATER_MODAL_ID;

  const dialog = ui.el('div', 'set-modal-dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'tars-updater-prompt-title');
  dialog.style.width = 'min(760px, 94vw)';
  dialog.style.height = 'auto';
  dialog.style.maxHeight = '84vh';

  const head = ui.el('div', 'block-head');
  head.style.padding = '12px 16px';
  head.style.justifyContent = 'space-between';
  head.style.gap = '12px';
  const titleWrap = ui.el('div', '');
  titleWrap.style.display = 'flex';
  titleWrap.style.alignItems = 'center';
  titleWrap.style.gap = '10px';
  titleWrap.style.flexWrap = 'wrap';
  const titleBadge = ui.el('span', 'block-title', '需要 Agent 介入');
  titleBadge.id = 'tars-updater-prompt-title';
  const sub = ui.el('span', 'setting-hint', '自动更新已安全暂停，未覆盖你的用户数据与配置');
  titleWrap.appendChild(titleBadge);
  titleWrap.appendChild(sub);

  const closeBtn = ui.el('span', 'tool-btn', '×');
  closeBtn.setAttribute('role', 'button');
  closeBtn.setAttribute('aria-label', '关闭介入提示词弹窗');
  head.appendChild(titleWrap);
  head.appendChild(closeBtn);

  const body = ui.el('div', '');
  body.style.padding = '14px 16px';
  body.style.overflowY = 'auto';
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '10px';

  const reason = String((payload && (payload.reason || payload.error)) || 'update_paused');
  const detail = payload && payload.detail ? `（${String(payload.detail)}）` : '';
  body.appendChild(ui.el('div', 'block-sub', `暂停原因：${reason}${detail}`));
  body.appendChild(ui.el('div', 'setting-hint', '把下面这段脱敏提示词直接复制给你的 AI 编程助手即可安全合并或排障：'));

  const area = ui.el('textarea', 'tars-input');
  area.readOnly = true;
  area.rows = 12;
  area.style.width = '100%';
  area.style.fontFamily = 'var(--font-mono, monospace)';
  area.style.lineHeight = '1.5';
  area.value = String((payload && payload.agentPrompt) || '请检查当前 TARS-CONNECT 更新异常并保护用户数据。');
  body.appendChild(area);

  const foot = ui.el('div', 'block-head');
  foot.style.padding = '10px 16px';
  foot.style.justifyContent = 'space-between';
  foot.style.gap = '10px';
  foot.style.flexWrap = 'wrap';
  const footNote = ui.el('span', 'setting-hint', '提示词已自动剔除密钥与敏感配置。');
  const footBtns = ui.el('div', '');
  footBtns.style.display = 'flex';
  footBtns.style.gap = '8px';
  const copyBtn = ui.el('span', 'tool-btn is-active', '复制提示词');
  copyBtn.setAttribute('role', 'button');
  const dismissBtn = ui.el('span', 'tool-btn', '关闭');
  dismissBtn.setAttribute('role', 'button');
  footBtns.appendChild(copyBtn);
  footBtns.appendChild(dismissBtn);
  foot.appendChild(footNote);
  foot.appendChild(footBtns);

  dialog.appendChild(head);
  dialog.appendChild(body);
  dialog.appendChild(foot);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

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

  onActivate(closeBtn, close);
  onActivate(dismissBtn, close);
  onActivate(copyBtn, () => { void copyText(area.value, copyBtn, area); });
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  document.addEventListener('keydown', onKey);
  return { close };
}

export function openWizardModal(ctx, uiArg) {
  const ui = uiArg || (ctx && ctx.ui);
  if (!ui || typeof document === 'undefined') return null;
  const existing = document.getElementById(WIZARD_BACKDROP_ID);
  if (existing) existing.remove();

  const lastFocus = document.activeElement;
  const backdrop = ui.el('div', 'set-modal-backdrop');
  backdrop.id = WIZARD_BACKDROP_ID;

  const dialog = ui.el('div', 'set-modal-dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'tars-wizard-title');
  dialog.style.width = 'min(840px, 94vw)';
  dialog.style.height = 'auto';
  dialog.style.maxHeight = '86vh';

  const head = ui.el('div', 'block-head');
  head.style.padding = '12px 16px';
  head.style.justifyContent = 'space-between';
  head.style.gap = '12px';
  const titleWrap = ui.el('div', '');
  titleWrap.style.display = 'flex';
  titleWrap.style.alignItems = 'center';
  titleWrap.style.gap = '10px';
  titleWrap.style.flexWrap = 'wrap';
  const titleBadge = ui.el('span', 'block-title', '首次启动向导');
  titleBadge.id = 'tars-wizard-title';
  const sub = ui.el('span', 'setting-hint', '简单设置一下就能开聊，全部步骤都可跳过');
  titleWrap.appendChild(titleBadge);
  titleWrap.appendChild(sub);

  const closeBtn = ui.el('span', 'tool-btn', '×');
  closeBtn.setAttribute('role', 'button');
  closeBtn.setAttribute('aria-label', '关闭首次启动向导');
  head.appendChild(titleWrap);
  head.appendChild(closeBtn);

  const body = ui.el('div', '');
  body.style.padding = '14px 16px';
  body.style.overflowY = 'auto';
  body.style.flex = '1 1 auto';
  body.style.minHeight = '0';

  const foot = ui.el('div', 'block-head');
  foot.style.padding = '10px 16px';
  foot.style.justifyContent = 'space-between';
  foot.style.gap = '10px';
  foot.style.flexWrap = 'wrap';
  const footNote = ui.el('span', 'setting-hint', '后续可随时在「引导与设置」中点击「首次启动向导」再次打开');
  const footBtns = ui.el('div', '');
  footBtns.style.display = 'flex';
  footBtns.style.gap = '8px';
  footBtns.style.alignItems = 'center';

  const close = (dismissOnly) => {
    if (dismissOnly) setOnboardingDismissed();
    document.removeEventListener('keydown', onKey);
    if (backdrop.parentElement) backdrop.remove();
    if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
  };
  const onKey = (e) => {
    if (e && e.key === 'Escape') {
      e.preventDefault();
      close(true);
    }
  };

  const laterBtn = ui.el('span', 'tool-btn', '跳过并进入');
  laterBtn.setAttribute('role', 'button');
  const finishBtn = ui.el('span', 'tool-btn is-active', isOnboardingDone() ? '完成并关闭' : '完成（不再自动弹出）');
  finishBtn.setAttribute('role', 'button');
  footBtns.appendChild(laterBtn);
  footBtns.appendChild(finishBtn);
  foot.appendChild(footNote);
  foot.appendChild(footBtns);

  dialog.appendChild(head);
  dialog.appendChild(body);
  dialog.appendChild(foot);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

  onActivate(closeBtn, () => close(true));
  onActivate(laterBtn, () => close(true));
  onActivate(finishBtn, () => {
    setOnboardingDone(true);
    close(false);
  });
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close(true);
  });
  document.addEventListener('keydown', onKey);

  const wiz = fillWizard(ui, body, ctx, {
    onStatus: (msg) => { footNote.textContent = msg; },
    onClose: () => close(false),
  });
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
  sec.head.style.borderLeftColor = expand ? 'var(--led)' : 'var(--line-strong)';
  sec.head.style.borderBottomColor = expand ? 'var(--led)' : 'var(--line-strong)';
  if (sec.title) {
    sec.title.style.color = expand ? 'var(--led-hi)' : 'var(--fg)';
  }
  if (sec.indexEl) {
    sec.indexEl.style.color = expand ? 'var(--led)' : 'var(--text-faint)';
  }
  if (sec.arrow) {
    sec.arrow.textContent = expand ? '收起 ▴' : '展开 ▾';
    sec.arrow.style.color = expand ? 'var(--led-hi)' : 'var(--led)';
    sec.arrow.style.borderColor = expand ? 'var(--led)' : 'var(--line-strong)';
  }
}

function buildAccordion(ui) {
  const root = ui.el('div', 'help-accordion');
  root.style.display = 'block';
  root.style.minWidth = '0';
  const sections = {};
  const accRef = { root, sections };
  SECTIONS.forEach((def, idx) => {
    const head = ui.el('div', 'help-section-head');
    head.style.display = 'flex';
    head.style.alignItems = 'center';
    head.style.justifyContent = 'space-between';
    head.style.gap = '12px';
    head.style.padding = '12px 14px';
    head.style.marginTop = '8px';
    head.style.border = 'none';
    head.style.borderBottom = '1px solid var(--line-strong)';
    head.style.borderLeft = '3px solid var(--line-strong)';
    head.style.background = 'transparent';
    head.style.cursor = 'pointer';
    head.setAttribute('role', 'button');
    head.tabIndex = 0;
    head.id = 'help-head-' + def.id;
    head.setAttribute('aria-controls', 'help-body-' + def.id);
    head.setAttribute('aria-expanded', 'false');
    const num = (idx + 1 < 10 ? '0' : '') + String(idx + 1);
    const indexEl = ui.el('span', 'help-section-index', num);
    indexEl.style.flex = '0 0 auto';
    indexEl.style.fontSize = '12px';
    indexEl.style.fontVariantNumeric = 'tabular-nums';
    indexEl.style.color = 'var(--text-faint)';
    indexEl.style.letterSpacing = '0.06em';
    const title = ui.el('span', 'help-section-title', def.title);
    title.style.display = 'inline-flex';
    title.style.alignItems = 'center';
    title.style.flex = '0 0 auto';
    title.style.background = 'transparent';
    title.style.color = 'var(--fg)';
    title.style.fontSize = '14px';
    title.style.fontWeight = '600';
    title.style.letterSpacing = '0.04em';
    title.style.padding = '0';
    const rail = ui.el('span', 'help-section-rail', '');
    rail.style.flex = '1 1 auto';
    rail.style.height = '1px';
    rail.style.background = 'var(--line)';
    rail.style.minWidth = '24px';
    const arrow = ui.el('span', 'help-section-arrow', '展开 ▾');
    arrow.style.flex = '0 0 auto';
    arrow.style.display = 'inline-flex';
    arrow.style.alignItems = 'center';
    arrow.style.padding = '2px 10px';
    arrow.style.fontSize = '12.5px';
    arrow.style.fontWeight = '600';
    arrow.style.lineHeight = '1.3';
    arrow.style.color = 'var(--led)';
    arrow.style.border = '1px solid var(--line-strong)';
    arrow.style.whiteSpace = 'nowrap';
    head.appendChild(indexEl);
    head.appendChild(title);
    head.appendChild(rail);
    head.appendChild(arrow);

    const body = ui.el('div', 'help-section-body');
    body.style.padding = '12px 14px 14px 18px';
    body.style.borderLeft = '1px solid var(--line-strong)';
    body.id = 'help-body-' + def.id;
    body.hidden = true;

    const sec = { def, head, body, arrow, title, indexEl };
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
  titleBox.appendChild(ui.el('div', 'page-title', '引导、帮助与契约'));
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
  const openWizardBtn = ui.el('span', 'tool-btn is-active', '首次启动向导');
  openWizardBtn.setAttribute('role', 'button');
  openWizardBtn.title = '打开首次启动向导弹窗';
  const checkUpdateBtn = ui.el('span', 'tool-btn', '检查更新');
  checkUpdateBtn.setAttribute('role', 'button');
  checkUpdateBtn.title = '检查 GitHub Releases 新版本';
  const autoUpdateBtn = ui.el('span', 'tool-btn', '一键全自动更新');
  autoUpdateBtn.setAttribute('role', 'button');
  autoUpdateBtn.title = '先 dry-run 校验再自动更新；遇到本地分叉/冲突自动暂停并弹出 Agent 提示词';
  const copyAll = ui.el('span', 'tool-btn', '复制全部 JSON');
  copyAll.title = '复制契约规范全文';
  headBtns.appendChild(openWizardBtn);
  headBtns.appendChild(checkUpdateBtn);
  headBtns.appendChild(autoUpdateBtn);
  headBtns.appendChild(copyAll);
  const updateStatusEl = ui.el('span', 'setting-hint', '更新器默认全自动；如需 Agent 介入会自动弹出提示词。');
  headBox.appendChild(headBtns);
  headBox.appendChild(updateStatusEl);
  const actionsHost = ui.el('div', 'head-actions');
  headBox.appendChild(actionsHost);
  root.appendChild(headBox);

  const acc = buildAccordion(ui);
  root.appendChild(acc.root);
  const sec = acc.sections;

  /* ① 快速开始（静态摘录，不依赖 spec 接口：骨架建成即填充） */
  const quickBox = sec.quick.body;
  fillQuick(ui, quickBox);

  /* ①.5 体检与修复（离线静态检查卡片，点击后按需加载，零端口盲扫） */
  const doctorBox = sec.doctor.body;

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
    checkUpdateBtn,
    autoUpdateBtn,
    updateStatusEl,
    copyAll,
    actionsHost,
    acc,
    quickBox,
    doctorBox,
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
    { key: 'entityBridge', title: '通用软件桥与接软件规范（Entity-First）', cols: ['规范', '要求'] },
    { key: 'autoUpdater', title: '自动更新与 Agent 介入边界', cols: ['机制', '口径'] },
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

function fillDoctorCards(ui, box, ctx) {
  box.replaceChildren();
  const bar = ui.el('div', '');
  bar.style.display = 'flex';
  bar.style.flexWrap = 'wrap';
  bar.style.alignItems = 'center';
  bar.style.gap = '8px';
  bar.style.marginBottom = '10px';
  const summaryEl = ui.el('span', 'setting-hint', '点击「重新体检」执行纯离线静态核对（不扫描外部 API 或本地端口）。');
  const rerunBtn = ui.el('span', 'tool-btn is-active', '重新体检');
  rerunBtn.setAttribute('role', 'button');
  const copyHandoffBtn = ui.el('span', 'tool-btn', '复制脱敏交接给 AI');
  copyHandoffBtn.setAttribute('role', 'button');
  const noteEl = ui.el('div', 'setting-hint', '安全边界：仅提供跳转核对、缺失模板初始化与脱敏交接；绝不自动放开权限、覆盖已有文件或执行 shell。');
  noteEl.style.marginBottom = '10px';
  bar.appendChild(rerunBtn);
  bar.appendChild(copyHandoffBtn);
  bar.appendChild(summaryEl);
  const cardsHost = ui.el('div', '');
  cardsHost.style.display = 'flex';
  cardsHost.style.flexDirection = 'column';
  cardsHost.style.gap = '10px';
  box.appendChild(bar);
  box.appendChild(noteEl);
  box.appendChild(cardsHost);

  let lastHandoff = null;
  let busy = false;

  const badgeStyle = (el, status) => {
    el.style.display = 'inline-block';
    el.style.flex = '0 0 46px';
    el.style.textAlign = 'center';
    el.style.padding = '1px 6px';
    el.style.fontSize = '11px';
    el.style.border = '1px solid var(--line)';
    if (status === 'fail') {
      el.textContent = '阻断';
      el.style.color = 'var(--err)';
      el.style.borderColor = 'var(--err)';
    } else if (status === 'warn') {
      el.textContent = '提示';
      el.style.color = 'var(--warn)';
      el.style.borderColor = 'var(--warn)';
    } else {
      el.textContent = '正常';
      el.style.color = 'var(--ok)';
      el.style.borderColor = 'var(--ok)';
    }
  };

  const renderReport = (rep) => {
    cardsHost.replaceChildren();
    if (!rep || rep.ok === false) {
      summaryEl.textContent = '体检接口暂不可用：' + String((rep && rep.error) || 'unavailable');
      return;
    }
    lastHandoff = rep.handoff || null;
    const s = rep.summary || { ok: 0, warn: 0, fail: 0, total: 0 };
    summaryEl.textContent = '离线体检 · 阻断 ' + s.fail + ' / 提示 ' + s.warn + ' / 正常 ' + s.ok + '（共 ' + s.total + ' 项）';
    const groups = Array.isArray(rep.groups) ? rep.groups : [];
    groups.forEach((g) => {
      const counts = g.counts || { fail: 0, warn: 0, ok: 0 };
      const blk = makeBlock(ui, g.title + '（阻断 ' + counts.fail + ' / 提示 ' + counts.warn + ' / 正常 ' + counts.ok + '）');
      if (g.desc) {
        const desc = ui.el('div', 'setting-hint', g.desc);
        desc.style.marginBottom = '8px';
        blk.body.appendChild(desc);
      }
      const list = ui.el('div', '');
      list.style.display = 'flex';
      list.style.flexDirection = 'column';
      list.style.gap = '6px';
      (g.items || []).forEach((it) => {
        const row = ui.el('div', '');
        row.style.display = 'flex';
        row.style.flexWrap = 'wrap';
        row.style.alignItems = 'flex-start';
        row.style.gap = '8px';
        row.style.padding = '8px 10px';
        row.style.border = '1px solid var(--line)';
        const badge = ui.el('span', '');
        badgeStyle(badge, it.status);
        const textCol = ui.el('div', '');
        textCol.style.flex = '1 1 260px';
        textCol.style.minWidth = '0';
        const titleEl = ui.el('div', '', it.title || it.id);
        titleEl.style.color = 'var(--fg)';
        titleEl.style.fontSize = '12.5px';
        const detailEl = ui.el('div', 'setting-hint', it.detail || '');
        textCol.appendChild(titleEl);
        textCol.appendChild(detailEl);
        if (it.fix && it.status !== 'ok') {
          const fixEl = ui.el('div', 'setting-hint', '建议：' + it.fix);
          fixEl.style.marginTop = '2px';
          textCol.appendChild(fixEl);
        }
        row.appendChild(badge);
        row.appendChild(textCol);

        const rem = it.remediation || { action: 'none' };
        if (rem.action === 'navigate' && rem.targetHash) {
          const goBtn = ui.el('span', 'tool-btn', rem.label || '前往处理');
          goBtn.setAttribute('role', 'button');
          onActivate(goBtn, () => {
            try {
              if (typeof location !== 'undefined') location.hash = rem.targetHash;
            } catch (err) {
              summaryEl.textContent = '跳转失败：' + String((err && err.message) || err);
            }
          });
          row.appendChild(goBtn);
        } else if (rem.action === 'init_template' && rem.template) {
          const actWrap = ui.el('div', '');
          actWrap.style.display = 'flex';
          actWrap.style.flexDirection = 'column';
          actWrap.style.alignItems = 'flex-end';
          actWrap.style.gap = '6px';
          const btnRow = ui.el('div', '');
          btnRow.style.display = 'flex';
          btnRow.style.flexWrap = 'wrap';
          btnRow.style.gap = '6px';
          const aiBtn = ui.el('span', 'tool-btn', '复制指引交给 AI');
          aiBtn.setAttribute('role', 'button');
          onActivate(aiBtn, () => {
            if (!lastHandoff) {
              noteEl.textContent = '尚未生成体检结果，请先点击「重新体检」。';
              return;
            }
            const guideText = '请协助核对 TARS-CONNECT 的缺失模板项（' + String(it.id) + '）。先确认宿主实际读取的配置文件/人设路径，切勿覆盖已有数据或创建双份人设草稿。\n\n'
              + JSON.stringify(lastHandoff, null, 2);
            void copyText(guideText, aiBtn, null);
          });
          const initBtn = ui.el('span', 'tool-btn', rem.label || '谨慎新建草稿');
          initBtn.setAttribute('role', 'button');
          initBtn.style.borderColor = 'var(--warn)';
          initBtn.style.color = 'var(--warn)';
          const confirmBox = ui.el('div', '');
          confirmBox.style.display = 'none';
          confirmBox.style.alignItems = 'center';
          confirmBox.style.gap = '6px';
          confirmBox.style.flexWrap = 'wrap';
          const warnTip = ui.el('span', 'setting-hint', '注意：新建模板可能与现有运行文件并存；不确定请交给 AI 协助');
          warnTip.style.color = 'var(--warn)';
          const confirmBtn = ui.el('span', 'tool-btn', '确认仅在缺失时创建');
          confirmBtn.setAttribute('role', 'button');
          confirmBtn.style.borderColor = 'var(--err)';
          confirmBtn.style.color = 'var(--err)';
          const cancelBtn = ui.el('span', 'tool-btn', '取消');
          cancelBtn.setAttribute('role', 'button');
          confirmBox.appendChild(warnTip);
          confirmBox.appendChild(confirmBtn);
          confirmBox.appendChild(cancelBtn);
          onActivate(initBtn, () => {
            confirmBox.style.display = 'flex';
          });
          onActivate(cancelBtn, () => {
            confirmBox.style.display = 'none';
          });
          onActivate(confirmBtn, () => {
            confirmBox.style.display = 'none';
            void (async () => {
              try {
                const resp = await fetch('/api/doctor/init-missing', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ template: rem.template }),
                });
                const j = await resp.json().catch(() => null);
                if (resp.ok && j && j.ok) {
                  noteEl.textContent = '已从模板创建草稿：' + String(j.created || '') + '（未覆盖已有文件，权限保持默认关闭）。';
                  void loadReport();
                } else {
                  noteEl.textContent = '未创建：' + String((j && j.error) || ('HTTP ' + resp.status));
                }
              } catch (err) {
                noteEl.textContent = '初始化请求异常：' + String((err && err.message) || err);
              }
            })();
          });
          btnRow.appendChild(aiBtn);
          btnRow.appendChild(initBtn);
          actWrap.appendChild(btnRow);
          actWrap.appendChild(confirmBox);
          row.appendChild(actWrap);
        } else if (rem.action === 'manual') {
          const aiBtn = ui.el('span', 'tool-btn', rem.label || '复制脱敏交接给 AI');
          aiBtn.setAttribute('role', 'button');
          onActivate(aiBtn, () => {
            if (!lastHandoff) {
              noteEl.textContent = '尚未生成体检结果，请先点击「重新体检」。';
              return;
            }
            void copyText(JSON.stringify(lastHandoff, null, 2), aiBtn, null);
          });
          row.appendChild(aiBtn);
        } else if (rem.action === 'copy_cmd' && rem.commandHint) {
          const cmdBtn = ui.el('span', 'tool-btn', rem.label || '复制命令');
          cmdBtn.setAttribute('role', 'button');
          onActivate(cmdBtn, () => { void copyText(rem.commandHint, cmdBtn, null); });
          row.appendChild(cmdBtn);
        }
        list.appendChild(row);
      });
      blk.body.appendChild(list);
      cardsHost.appendChild(blk.b);
    });
  };

  const loadReport = async () => {
    if (busy) return;
    busy = true;
    summaryEl.textContent = '正在执行离线体检…';
    try {
      const rep = await ctx.api.get('/api/doctor/report');
      renderReport(rep);
    } catch (err) {
      summaryEl.textContent = '体检请求失败：' + String((err && err.message) || err);
    } finally {
      busy = false;
    }
  };

  onActivate(rerunBtn, () => { void loadReport(); });
  onActivate(copyHandoffBtn, () => {
    if (!lastHandoff) {
      noteEl.textContent = '尚未生成体检结果，请先点击「重新体检」。';
      return;
    }
    void copyText(JSON.stringify(lastHandoff, null, 2), copyHandoffBtn, null);
  });

  void loadReport();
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
    let updaterBusy = false;
    onActivate(state.refs.checkUpdateBtn, () => {
      if (updaterBusy) return;
      updaterBusy = true;
      state.refs.updateStatusEl.textContent = '正在检查 GitHub Releases 最新版本…';
      void (async () => {
        try {
          const r = await ctx.api.get('/api/updater/check');
          if (!r || r.ok === false) {
            state.refs.updateStatusEl.textContent = `检查未完成：${String((r && r.error) || 'unavailable')}`;
            if (r && r.agentPrompt) openAgentPromptModal(ui, r);
            return;
          }
          state.refs.updateStatusEl.textContent = r.hasUpdate
            ? `发现新版本 v${r.latestVersion}（当前 v${r.currentVersion}），可点击「一键全自动更新」。`
            : `已是最新版本 v${r.currentVersion}。`;
        } catch (err) {
          state.refs.updateStatusEl.textContent = `检查异常：${String((err && err.message) || err)}`;
        } finally {
          updaterBusy = false;
        }
      })();
    });
    onActivate(state.refs.autoUpdateBtn, () => {
      if (updaterBusy) return;
      updaterBusy = true;
      state.refs.updateStatusEl.textContent = '正在执行 dry-run 安全预检并自动更新…';
      void (async () => {
        try {
          const r = await ctx.api.post('/api/updater/auto-upgrade', {});
          if (r && r.mode === 'up_to_date') {
            state.refs.updateStatusEl.textContent = `已是最新版本 v${r.latestVersion}，无需更新。`;
            return;
          }
          if (r && r.ok && r.mode === 'auto_applied') {
            state.refs.updateStatusEl.textContent = `已自动更新至 v${r.toVersion}（新增 ${r.createdCount || 0} / 更新 ${r.replacedCount || 0}），备份位于 ${r.backupDir || '.rollback/'}，重启控制台生效。`;
            return;
          }
          state.refs.updateStatusEl.textContent = `已安全暂停自动更新（${String((r && (r.reason || r.error)) || 'needs_agent')}），已弹出 Agent 介入提示词。`;
          openAgentPromptModal(ui, r || { reason: 'needs_agent' });
        } catch (err) {
          const detail = String((err && err.message) || err);
          state.refs.updateStatusEl.textContent = `自动更新异常：${detail}`;
          openAgentPromptModal(ui, { reason: 'request_exception', detail });
        } finally {
          updaterBusy = false;
        }
      })();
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

    /* ⑤ 设置已唯一收口至「设置」页（#settings），本页仅保留入口说明，不再挂载第二份设置面板。 */
    state.refs.settingsBox.replaceChildren();
    state.refs.settingsBox.appendChild(ui.el('div', 'setting-hint', '系统设置与运行诊断已统一收口至左侧「设置」页（避免双份入口状态混淆）。'));
    const goSettingsBtn = ui.el('span', 'tool-btn is-active', '前往设置页');
    goSettingsBtn.setAttribute('role', 'button');
    goSettingsBtn.style.marginTop = '8px';
    goSettingsBtn.style.display = 'inline-block';
    onActivate(goSettingsBtn, () => {
      try {
        if (typeof location !== 'undefined') location.hash = '#settings';
      } catch (err) {
        state.refs.updateStatusEl.textContent = '跳转失败：' + String((err && err.message) || err);
      }
    });
    state.refs.settingsBox.appendChild(goSettingsBtn);
    state.settingsHandle = null;

    /* ①.5 可视化体检修复卡片（默认离线静态核对，无后台轮询、无端口盲扫） */
    fillDoctorCards(ui, state.refs.doctorBox, ctx);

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
