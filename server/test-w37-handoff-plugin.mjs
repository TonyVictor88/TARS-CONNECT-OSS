/**
 * W37-A · `plugins/handoff`（「双端切换」）一等插件接入自检
 *
 * 覆盖：manifest 合规 / index.ts pageMeta 与零注册 / ui.js 视觉与 DOM 红线 /
 * 四个核心动作接线（switch · recover · checkpoint · probe-workers）/ 一次性 token 现签 /
 * ui/app.js 的 MODULES 与页头徽标跳转 / runtime/plugins.json 启用登记。
 *
 * 用法：node server/test-w37-handoff-plugin.mjs → 全 PASS 退出码 0，任一 FAIL 退出码 1
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: ok ? '' : detail });
}

function stripJsComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/* ---------------- 1) manifest.json ---------------- */
const manifestPath = 'plugins/handoff/manifest.json';
check('1.1 manifest.json 存在', existsSync(join(ROOT, manifestPath)));

let manifest = null;
try {
  manifest = JSON.parse(read(manifestPath).replace(/^\uFEFF/, ''));
} catch (err) {
  check('1.2 manifest.json 可解析', false, String(err && err.message ? err.message : err));
}
if (manifest) {
  check('1.2 manifest.json 可解析', true);
  check('1.3 contract=v1 且 id=handoff', manifest.contract === 'v1' && manifest.id === 'handoff');
  check('1.4 name 非空', typeof manifest.name === 'string' && manifest.name.trim() !== '', 'name 缺失');
  check('1.5 version 三位', /^\d+\.\d+\.\d+$/.test(String(manifest.version || '')), 'version=' + manifest.version);
  check('1.6 kind=local', manifest.kind === 'local', 'kind=' + manifest.kind);
  check('1.7 stage=P4', manifest.stage === 'P4', 'stage=' + manifest.stage);
  check('1.8 order 为数字且 icon=swap', typeof manifest.order === 'number' && manifest.icon === 'swap');
  check(
    '1.9 platforms 覆盖 pc + android',
    Array.isArray(manifest.platforms) && manifest.platforms.includes('pc') && manifest.platforms.includes('android'),
  );
  check(
    '1.10 不重复声明核心路由：routes / actions 均为空',
    Array.isArray(manifest.routes) && manifest.routes.length === 0
      && Array.isArray(manifest.actions) && manifest.actions.length === 0,
    'routes=' + JSON.stringify(manifest.routes) + ' actions=' + JSON.stringify(manifest.actions),
  );
  check(
    '1.11 permissions 含 api:register:get + ui:render',
    Array.isArray(manifest.permissions) && manifest.permissions.includes('api:register:get')
      && manifest.permissions.includes('ui:render'),
  );
  check('1.12 ui.entry = ui.js', manifest.ui && manifest.ui.entry === 'ui.js');
}

/* ---------------- 2) index.ts ---------------- */
const indexPath = 'plugins/handoff/index.ts';
check('2.1 index.ts 存在', existsSync(join(ROOT, indexPath)));
const indexSrc = existsSync(join(ROOT, indexPath)) ? read(indexPath) : '';
check('2.2 导出 pageMeta', /export\s+const\s+pageMeta\s*=/.test(indexSrc));
check(
  '2.3 pageMeta 五字段齐备（title/sub/icon/stage/featureIds）',
  /title\s*:\s*'[^']+'/.test(indexSrc)
    && /sub\s*:\s*'[^']+'/.test(indexSrc)
    && /icon\s*:\s*'swap'/.test(indexSrc)
    && /stage\s*:\s*'P4'/.test(indexSrc)
    && /featureIds\s*:\s*\[\s*\]/.test(indexSrc),
);
check('2.4 默认导出存在且 register 为空实现', /export\s+default\s*\{/.test(indexSrc) && /register\s*\(\s*\)\s*\{\s*\}/.test(indexSrc));

/* ---------------- 3) ui.js 红线 ---------------- */
const uiPath = 'plugins/handoff/ui.js';
check('3.1 ui.js 存在', existsSync(join(ROOT, uiPath)));
const uiRaw = existsSync(join(ROOT, uiPath)) ? read(uiPath) : '';
const ui = stripJsComments(uiRaw);

check('3.2 零 innerHTML / outerHTML / document.write', !/\binnerHTML\b|\bouterHTML\b|document\.write/.test(ui));
check('3.3 零 localStorage / sessionStorage', !/\blocalStorage\b|\bsessionStorage\b/.test(ui));
check('3.4 不创建按钮元素（只用 span + role=button 表达动作）', !/el\(\s*'button'/.test(ui) && !/createElement\(\s*'button'/.test(ui) && !/<button/i.test(uiRaw));
check('3.5 零内联 onclick / eval / new Function', !/\bonclick\s*=/.test(ui) && !/\beval\s*\(/.test(ui) && !/new\s+Function\s*\(/.test(ui));
check(
  '3.6 动作控件为 span + role=button + .opt-btn',
  /ui\.el\('span',\s*'opt-btn/.test(ui) && /setAttribute\('role',\s*'button'\)/.test(ui),
);
check(
  '3.7 零渐变 / 零外部 box-shadow / 零 borderRadius / 零硬编码颜色',
  !/\b(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(/.test(ui)
    && !/box-shadow\s*:/.test(ui)
    && !/\bborderRadius\s*[:=]/.test(ui)
    && !/#[0-9a-fA-F]{3,8}\b/.test(ui)
    && !/\brgba?\s*\(/.test(ui),
);
check('3.8 不静态硬编码 is-active', !/(?:filter-chip|opt-btn|tool-btn)[^'"`\n]*\bis-active\b/.test(ui));
check('3.9 role=button 附近不混 aria-checked', !/role\s*[:=]\s*(['"`])button\1[\s\S]{0,240}aria-checked/.test(ui));

/* ---------------- 4) 接线：核心路由与动作 ---------------- */
check('4.1 GET /api/handoff（状态汇聚）', ui.includes("'/api/handoff'") && /ctx\.api\.get\(HANDOFF_PATH/.test(ui));
check('4.2 POST /api/handoff（写动作）', /ctx\.api\.post\(HANDOFF_PATH/.test(ui));
check(
  '4.3 一次性 token 经 /api/tokens 现签（pluginId=handoff / action=handoff）',
  ui.includes("'/api/tokens'") && /TOKEN_PLUGIN\s*=\s*'handoff'/.test(ui) && /TOKEN_ACTION\s*=\s*'handoff'/.test(ui),
);
check(
  '4.4 token 只存在当次闭包（使用后清空，不发持久存储）',
  /let token = null/.test(ui) && /token = null/.test(ui) && !/document\.cookie/.test(ui),
);
check(
  '4.5 四个动作齐全：switch / recover / checkpoint / probe-workers',
  /action:\s*'switch'/.test(ui) && /action:\s*'recover'/.test(ui)
    && /action:\s*'checkpoint'/.test(ui) && /action:\s*'probe-workers'/.test(ui),
);
check(
  '4.6 手动切换必须 confirm:true（不静默切换）',
  /action:\s*'switch',\s*confirm:\s*true/.test(ui) || /action:\s*'switch'[\s\S]{0,80}confirm:\s*true/.test(ui),
);
check(
  '4.7 手动切换前弹确认条（先存档点 → 同步连续记忆 → 切换活跃端）',
  /openConfirm\(/.test(ui) && /存档点/.test(ui) && /同步连续记忆/.test(ui),
);
check(
  '4.8 orphaned 时才出现异常接管入口',
  /orphaned/.test(ui) && /异常失联手工接管/.test(ui) && /action:\s*'recover'/.test(ui),
);
check(
  '4.9 按钮语义：切换/接管 is-warn，存档点 is-primary，互通探测 is-ghost',
  /'手动授权切换给对端',\s*'is-warn'/.test(ui)
    && /'立即生成存档点',\s*'is-primary'/.test(ui)
    && /'探测互通',\s*'is-ghost'/.test(ui),
);
check(
  '4.10 状态卡展示 selfId / platform / holder / mode / lastHandoff',
  ['selfId', 'platform', 'holder', 'modeText', 'lastHandoffText'].every((k) => ui.includes(k)),
);
check(
  '4.11 区块四件：活跃持有 / 动作条 / 存档点 / 局域网互通',
  ['单 VIVIAN 活跃持有', '手动授权切换与异常接管', '自动存档点', '局域网重算力互通'].every((k) => ui.includes(k)),
);
check(
  '4.12 页面走 _shared/blocks.js 的 makeBlock（不手写区块骨架）',
  /import\s*\{\s*makeBlock\s*\}\s*from\s*'\.\.\/_shared\/blocks\.js'/.test(ui),
);

/* ---------------- 4b) W44：算力分工对照 / 空存档点 / 老版桥提示 ---------------- */
check(
  '4.13 接入 computeSplit 与 detectedPcLanHosts（盒子本地 vs PC 局域网对照）',
  /computeSplit|compute_split/.test(ui)
    && /detectedPcLanHosts|detected_pc_lan_hosts|pcLanHosts/.test(ui)
    && /盒子本地/.test(ui) && /PC 局域网/.test(ui),
);
check(
  '4.14 checkpoints.count=0 时提示先打存档点再切换',
  /checkpointCount/.test(ui)
    && /立即生成存档点/.test(ui)
    && /0 个/.test(ui)
    && /再切换/.test(ui),
);
check(
  '4.15 老版桥 / 缺手势路由：明确提示原因（不静默）',
  /legacyText/.test(ui)
    && /老版本/.test(ui)
    && /gestures/.test(ui)
    && /升级/.test(ui),
);
check(
  '4.16 新增文案走 textContent（零 innerHTML）、无硬编码颜色',
  !/\binnerHTML\b/.test(ui)
    && !/#[0-9a-fA-F]{3,8}\b/.test(ui)
    && /ui\.el\('div',\s*'action-hint'/.test(ui),
);

/* ---------------- 5) ui/app.js 与 runtime/plugins.json ---------------- */
const app = stripJsComments(read('ui/app.js'));
check(
  '5.1 MODULES 含 handoff（icon swap / stage P4）',
  /\{\s*id:\s*'handoff'[\s\S]{0,200}icon:\s*'swap'[\s\S]{0,200}stage:\s*'P4'/.test(app),
);
check(
  '5.2 MODULES 含 anywhere（icon monitor / stage P4）',
  /\{\s*id:\s*'anywhere'[\s\S]{0,200}icon:\s*'monitor'[\s\S]{0,200}stage:\s*'P4'/.test(app),
);
check(
  '5.3 页头单活徽标点击直达 handoff 页',
  /handoff-badge[\s\S]{0,600}goModule\('handoff'\)/.test(app),
);
check(
  '5.4 handoff 不可用时徽标回落 bridge（入口不失效）',
  /handoff-badge[\s\S]{0,600}goModule\('bridge'\)/.test(app),
);

let pluginsJson = null;
try {
  pluginsJson = JSON.parse(read('runtime/plugins.json'));
} catch (err) {
  check('6.1 runtime/plugins.json 可解析', false, String(err && err.message ? err.message : err));
}
if (pluginsJson) {
  check('6.1 runtime/plugins.json 可解析', true);
  const p = pluginsJson.plugins || {};
  check('6.2 handoff 已登记且 enabled', !!p.handoff && p.handoff.enabled === true);
  check('6.3 anywhere 已登记且 enabled', !!p.anywhere && p.anywhere.enabled === true);
}

/* ---------------- 汇总 ---------------- */
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} · ${r.name}${r.ok || !r.detail ? '' : ' —— ' + r.detail}`);
}
const fail = results.filter((r) => !r.ok).length;
console.log(`\n结果：${results.length - fail}/${results.length} PASS，${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);