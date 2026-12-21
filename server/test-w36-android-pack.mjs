/**
 * W36-2 单测：安卓真机双端同构打包与同步上线脚手架
 *
 * 覆盖：
 *  1. 手机配置模板：manual + android-f731u-3100 + snowluma.enabled:false + full_freedom + 45 分钟心跳 + 零令牌 + lanWorkers 占位
 *  2. 零密钥拦截器：JSON/YAML/JS 密钥字段、Bearer、PEM 私钥命中；路径/变量名/占位符不误伤
 *  3. 真仓库打包：布局、瘦身（无 test-*.mjs / node_modules / .cache / vivian / .incoming / .bak）
 *  4. manifest：逐文件 SHA256 复算一致，篡改后校验必须失败
 *  5. 假密钥注入：打包器拒绝产出，且报错不泄露明文
 *  6. 迷你源树：排除规则（test/.incoming/.bak/.cache）与 --dry-run / --json 行为
 *  7. start-android-connect.sh：语法（sh -n，有 sh 时）+ POSIX/无 PC 路径/无开机自启/端口与令牌自检 + install 冒烟
 *  8. mcp-comm-entry.yml：已改挂 dsh-app-phone，遗留 mcp-snowluma-safe.js 只剩注释、零令牌、无 PC 路径
 *
 * 全程只写 os.tmpdir() 夹具；不 adb push、不启停任何在线服务。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w36-android-pack-'));
const PACK_SCRIPT = path.join(REPO, 'scripts', 'android', 'pack-tars-anywhere.mjs');
const START_SCRIPT = path.join(REPO, 'scripts', 'android', 'start-android-connect.sh');
const MCP_YML = path.join(REPO, 'scripts', 'android', 'mcp-comm-entry.yml');

const P = await import(pathToFileURL(PACK_SCRIPT).href);

const results = [];
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function test(name, fn) {
  try {
    fn();
    results.push({ ok: true, name });
  } catch (e) {
    results.push({ ok: false, name, err: (e && e.message) || String(e) });
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    results.push({ ok: true, name });
  } catch (e) {
    results.push({ ok: false, name, err: (e && e.message) || String(e) });
  }
}

/* ------------------------------------------------------------------ */
/* 夹具工具                                                            */
/* ------------------------------------------------------------------ */

function walk(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(abs, base));
    else if (ent.isFile()) out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out.sort();
}

function sha256(abs) {
  return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
}

function write(rel, content) {
  const abs = path.join(TMP, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

const FAKE_SECRET = 'k9Xq2Lm7Np4Rt8Vw3Yz6Bc1Df5Gh0Jk2';

/* ------------------------------------------------------------------ */
/* 1. 配置模板                                                         */
/* ------------------------------------------------------------------ */

test('手机配置模板：manual / android-f731u-3100 / snowluma.enabled:false / full_freedom', () => {
  const cfg = P.buildAndroidConfigTemplate();
  assert(cfg.role.mode === 'manual', `role.mode=${cfg.role.mode}`);
  assert(cfg.role.instanceId === 'android-f731u-3100', `role.instanceId=${cfg.role.instanceId}`);
  assert(!/localhost/i.test(cfg.role.instanceId), 'role.instanceId 绝不能用 localhost-3100');
  assert(cfg.role.platform === 'android', 'role.platform 应为 android');
  assert(cfg.snowluma.enabled === false, 'snowluma.enabled 必须 false');
  assert(cfg.androidQq.enabled === true, 'androidQq.enabled 必须 true');
  assert(cfg.socialV2.phone.policyMode === 'full_freedom', 'policyMode 必须 full_freedom');
  assert(cfg.socialV2.phone.enabled === true, 'phone.enabled 必须 true');
  assert(cfg.socialV2.lowPower.heartbeatIntervalMs === 45 * 60 * 1000, '心跳必须是 45 分钟');
  assert(cfg.socialV2.lowPower.mode === 'subtick', 'lowPower.mode 应为 subtick');
  assert(cfg.socialV2.lowPower.localModel === '', 'localModel 留空 = 走本地 LMC');
  assert(cfg.dsh.baseUrl === 'http://127.0.0.1:3080', 'dsh.baseUrl 应指向手机 DSH :3080');
  assert(cfg.consolePort === 3100 && cfg.consoleBind === '127.0.0.1', '控制台必须只在回环 :3100');
  assert(cfg.consoleToken === '', 'consoleToken 必须是空占位');
  assert(cfg.dsh.authToken === '', 'dsh.authToken 必须是空占位');
  assert(cfg.role.token === '', 'role.token 必须是空占位');
  assert(!JSON.stringify(cfg).includes(FAKE_SECRET), '模板里不应出现任何真实凭据');
  assert(JSON.stringify(cfg).includes('phone'), '模板应可序列化');
  /* W44：lanWorkers 占位模板（PC LAN 示例 + fallback=local） */
  const lan = cfg.socialV2.lanWorkers;
  assert(lan && typeof lan === 'object', '缺 socialV2.lanWorkers 占位模板');
  assert(lan.enabled === false, 'lanWorkers 默认应 enabled=false（手机先跑本地）');
  assert(lan.fallback === 'local', `lanWorkers.fallback=${lan.fallback}（缺省必须回落本地）`);
  assert(Array.isArray(lan.hosts) && lan.hosts.length >= 1 && /^192\.168\./.test(String(lan.hosts[0])),
    'lanWorkers.hosts 应带 PC 局域网示例（192.168.x）');
  assert(Array.isArray(lan.workers) && lan.workers.length >= 3, 'lanWorkers.workers 应预置算力占位');
  for (const w of lan.workers) {
    assert(typeof w.id === 'string' && w.id !== '', 'lanWorkers.worker 缺 id');
    assert(typeof w.url === 'string' && /^http:\/\/192\.168\./.test(w.url), `worker ${w.id} 的 url 应是 PC LAN 示例`);
    assert(w.enabled === false, `worker ${w.id} 默认应关闭`);
  }
  assert(P.scanTextForSecrets(JSON.stringify(cfg), 'cfg').length === 0, '模板（含 lanWorkers）未通过零密钥自检');
});

/* ------------------------------------------------------------------ */
/* 2. 零密钥拦截器                                                     */
/* ------------------------------------------------------------------ */

test('零密钥：JSON/YAML/JS 密钥字段都命中', () => {
  const cases = [
    `{"consoleToken": "${FAKE_SECRET}"}`,
    `consoleToken: "${FAKE_SECRET}"`,
    `const consoleToken = '${FAKE_SECRET}';`,
    `const accessToken = "${FAKE_SECRET}"`,
    `{ "apiKey": "${FAKE_SECRET}" }`,
  ];
  for (const text of cases) {
    const found = P.scanTextForSecrets(text, 'x.json');
    assert(found.length >= 1, `未拦截：${text}`);
    assert(found.every((f) => f.relPath === 'x.json' && typeof f.line === 'number'), '发现项结构不对');
  }
});

test('零密钥：Bearer / PEM 私钥命中', () => {
  assert(P.scanTextForSecrets(`Authorization: Bearer ${FAKE_SECRET}`, 'a.txt').some((f) => f.kind === 'bearer_token'), 'Bearer 未拦截');
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----';
  assert(P.scanTextForSecrets(pem, 'k.pem').some((f) => f.kind === 'private_key'), 'PEM 未拦截');
});

test('零密钥：路径 / 环境变量名 / 变量引用 / 占位符不误伤', () => {
  const clean = [
    `const tokenFile = '/sdcard/PhoneAgent/bridge.token';`,
    `const tokenPath = '/root/qqagent/state/console-token';`,
    `const apiKeyEnv = 'DEEPSEEK_API_KEY';`,
    `const token = req.headers.authorization;`,
    `token: authToken`,
    `max_tokens: body.max_tokens`,
    `{"consoleToken": ""}`,
    `consoleToken: "xxx"`,
    `"token": "…"`,
    `bearer <token>`,
    `consoleToken = process.env.TARS_CONSOLE_TOKEN`,
  ];
  for (const text of clean) {
    const found = P.scanTextForSecrets(text, 'ok.js');
    assert(found.length === 0, `误伤：${text} → ${JSON.stringify(found)}`);
  }
});

test('零密钥：随机高熵串命中（不是只认键名）', () => {
  assert(P.scanTextForSecrets(`const blob = "${FAKE_SECRET}";`, 'b.js').some((f) => f.kind === 'high_entropy'), '高熵串未拦截');
});

/* ------------------------------------------------------------------ */
/* 3. 真仓库打包（瘦身 + 布局）                                        */
/* ------------------------------------------------------------------ */

const REAL_OUT = path.join(TMP, 'real-pack');
let realManifest = null;

await testAsync('真仓库打包成功且体积瘦身', async () => {
  const r = P.packTo(REAL_OUT, { sourceRoot: REPO, force: true });
  assert(r.ok, `打包失败：${r.error || ''} ${JSON.stringify(r.findings || [])}`);
  realManifest = r.manifest;
  const rels = walk(REAL_OUT);
  assert(rels.length > 100, `文件太少？${rels.length}`);
  /* W44：新版桥核心资产点名审计必须齐（缺一件真机就会 404） */
  assert(realManifest.coreAssets && realManifest.coreAssets.ok === true,
    `核心资产审计未通过：${JSON.stringify(realManifest.coreAssets)}`);
  for (const rel of P.CORE_BRIDGE_FILES.concat(P.CORE_VERIFY_FILES)) {
    const packRel = rel.startsWith('qq-bridge/') ? rel.replace(/^qq-bridge\//, 'bridge/') : 'connect/' + rel.replace(/^tools\//, 'tools/');
    assert(rels.includes(packRel), `核心资产没进包：${packRel}`);
  }
  assert(rels.some((r2) => /^bridge\/src\/phone-evolve\/[^/]+\.mjs$/.test(r2)), 'phone-evolve 目录未进包');
  /* W45：phone-evolve 目录内每个 .mjs 都必须进包（新增 seed-procedures.mjs 不许被规则漏掉）。 */
  const evolveSrcDir = path.join(REPO, 'qq-bridge', 'src', 'phone-evolve');
  const evolveFiles = fs.existsSync(evolveSrcDir) ? fs.readdirSync(evolveSrcDir).filter((n) => n.endsWith('.mjs')) : [];
  for (const n of evolveFiles) {
    assert(rels.includes('bridge/src/phone-evolve/' + n), `phone-evolve 文件没进包：${n}`);
  }
  assert(typeof P.CORE_PHONE_EVOLVE_SEED === 'string' && P.CORE_PHONE_EVOLVE_SEED.endsWith('seed-procedures.mjs'),
    'W45 种子过程清单常量缺失');
  /* W46：cinema 模块（AT1 落盘即必须进包；未落盘时只校验规则常量口径）。 */
  assert(typeof P.CORE_SEE_CINEMA === 'string' && P.CORE_SEE_CINEMA.endsWith('see-cinema.mjs'),
    'W46 cinema 模块常量缺失');
  if (fs.existsSync(path.join(REPO, 'qq-bridge', 'src', 'see-cinema.mjs'))) {
    assert(rels.includes('bridge/src/see-cinema.mjs'), 'see-cinema.mjs 未进包');
  }
  /* W48：VIVIAN 自主日程 / 闲时复盘模块（落盘即必须进包；未落盘时只校验常量与目录规则）。 */
  assert(typeof P.CORE_AUTO_TASKS === 'string' && P.CORE_AUTO_TASKS.endsWith('phone-evolve/auto-tasks.mjs'),
    'W48 auto-tasks 模块常量缺失');
  assert(typeof P.CORE_IDLE_REVIEW === 'string' && P.CORE_IDLE_REVIEW.endsWith('phone-evolve/idle-review.mjs'),
    'W48 idle-review 模块常量缺失');
  for (const rel of [P.CORE_AUTO_TASKS, P.CORE_IDLE_REVIEW]) {
    if (!fs.existsSync(path.join(REPO, ...rel.split('/')))) continue;
    const packRel = rel.replace(/^qq-bridge\//, 'bridge/');
    assert(rels.includes(packRel), `W48 模块没进包：${packRel}`);
    assert(realManifest.coreAssets.expected.includes(rel), `W48 模块未进入核心资产点名清单：${rel}`);
  }
  /* W54：语音回退 / 推屏源 / AutoX 推屏 / Termux 备份 / DSH Go 验收五件必须纳管进包。 */
  assert(Array.isArray(P.CORE_W54_FILES) && P.CORE_W54_FILES.length === 5, 'W54 核心资产映射应恰有 5 件');
  for (const item of P.CORE_W54_FILES) {
    assert(typeof item.src === 'string' && typeof item.rel === 'string', 'W54 映射结构不对');
    assert(fs.existsSync(path.join(REPO, ...item.src.split('/'))), 'W54 源文件缺席：' + item.src);
    assert(rels.includes(item.rel), `W54 文件没进包：${item.rel}`);
    assert(realManifest.coreAssets.expected.includes(item.src), `W54 文件未进入核心资产点名清单：${item.src}`);
  }
  /* W53/W55：设置分页壳与悬浮窗依赖的 PC 最新前端资产必须同步进包。 */
  assert(rels.includes('connect/plugins/_shared/settings-panel.js'), 'settings-panel.js 未进包');
  assert(rels.includes('connect/ui/app.js'), 'ui/app.js 未进包');
  const panelText = fs.readFileSync(path.join(REAL_OUT, 'connect/plugins/_shared/settings-panel.js'), 'utf8');
  assert(panelText.includes('set-shell') && panelText.includes('set-nav-tabs'), '包内 settings-panel 不是 W55 分页壳版本');
  const appText = fs.readFileSync(path.join(REAL_OUT, 'connect/ui/app.js'), 'utf8');
  assert(appText.includes('set-modal-backdrop') && appText.includes('openSettingsModal'), '包内 app.js 不是 W55 悬浮窗版本');
  // 瘦身：测试脚本 / 依赖 / 缓存 / 运行态目录一律不进包。
  assert(!rels.some((r2) => /(^|\/)test-.*\.mjs$/.test(r2)), '包里混进了 test-*.mjs');
  assert(!rels.some((r2) => r2.split('/').includes('node_modules')), '包里混进了 node_modules');
  assert(!rels.some((r2) => r2.split('/').includes('.cache')), '包里混进了 .cache');
  assert(!rels.some((r2) => r2.split('/').includes('.incoming')), '包里混进了插件 .incoming');
  assert(!rels.some((r2) => r2.split('/').includes('.quarantine')), '包里混进了插件 .quarantine');
  assert(!rels.some((r2) => r2.startsWith('vivian/')), '包里混进了 vivian/');
  assert(!rels.some((r2) => r2.startsWith('dist/')), '包里混进了 dist/');
  assert(!rels.some((r2) => r2.startsWith('archives/')), '包里混进了 archives/');
  assert(!rels.some((r2) => /\.bak[.-]/.test(r2) || /\.broken-/.test(r2) || /\.keep-/.test(r2)), '包里混进了备份文件');
  assert(realManifest.counts.bytes < 35 * 1024 * 1024, `包太大：${realManifest.counts.bytes}`);
  assert(realManifest.counts.files < 400, `文件太多：${realManifest.counts.files}`);
});

test('包布局：connect/bridge/autox/config/scripts + touch 布局 + 字体图标', () => {
  const rels = walk(REAL_OUT);
  const has = (p) => rels.includes(p);
  for (const p of [
    'connect/package.json',
    'connect/SPEC.md',
    'connect/server/index.ts',
    'connect/ui/index.html',
    'connect/ui/layout-touch.css',
    'connect/ui/layout-wide.css',
    'connect/plugins/low-power/index.ts',
    'connect/assets/fonts/DIN-2014-Bold.ttf',
    'connect/assets/fonts/MiSans-Regular.otf',
    'connect/assets/icons/16.png',
    'connect/assets/icons/256.png',
    'connect/assets/egg/snowline.jpg',
    'bridge/package.json',
    'bridge/src/bridge.js',
    'bridge/src/phone-freedom.mjs',
    'bridge/src/mcp-snowluma-safe.js',
    'bridge/node_modules.manifest.json',
    'autox/notify-comm-agent.js',
    'config/config.android.template.json',
    'scripts/start-android-connect.sh',
    'scripts/mcp-comm-entry.yml',
    'manifest.json',
  ]) {
    assert(has(p), `缺文件：${p}`);
  }
  assert(fs.statSync(path.join(REAL_OUT, 'connect/ui/layout-touch.css')).size > 0, 'layout-touch.css 为空');
  // 兼容性文件保留（防止未改全的 import 直接报错），但依赖没整包携带。
  assert(!fs.existsSync(path.join(REAL_OUT, 'bridge/node_modules')), '默认不应携带 bridge/node_modules');
});

test('manifest：逐文件 SHA256 复算一致', async () => {
  const r = P.verifyManifest(REAL_OUT);
  assert(r.ok, `verifyManifest 失败：${r.errors.join('；')}`);
  const m = r.manifest;
  assert(m.version === P.PACK_VERSION, `version=${m.version}`);
  assert(m.deployRoot === '/sdcard/stg/vivian-connect-v2', `deployRoot=${m.deployRoot}`);
  assert(m.zeroKeyCheck.ok === true, 'zeroKeyCheck.ok 应为 true');
  assert(m.zeroKeyCheck.findings.length === 0, 'zeroKeyCheck 不应有发现');
  assert(m.entrypoints.start === 'scripts/start-android-connect.sh', 'start 入口不对');
  const rels = walk(REAL_OUT).filter((p) => p !== 'manifest.json');
  assert(rels.length === m.files.length, `manifest 文件数 ${m.files.length} != 实际 ${rels.length}`);
  for (const f of m.files) {
    const abs = path.join(REAL_OUT, ...f.path.split('/'));
    assert(fs.existsSync(abs), `清单里有不存在的文件：${f.path}`);
    assert(sha256(abs) === f.sha256, `SHA256 不符：${f.path}`);
  }
});

test('manifest：篡改任一文件后校验必须失败', () => {
  const target = path.join(REAL_OUT, 'connect', 'SPEC.md');
  const original = fs.readFileSync(target);
  try {
    fs.writeFileSync(target, Buffer.concat([original, Buffer.from('\n<!-- tampered -->\n')]));
    const r = P.verifyManifest(REAL_OUT);
    assert(r.ok === false, '篡改后 verifyManifest 仍然通过');
    assert(r.errors.some((e) => e.includes('SHA256')), `错误信息应提到 SHA256：${r.errors.join('；')}`);
  } finally {
    fs.writeFileSync(target, original);
  }
  assert(P.verifyManifest(REAL_OUT).ok, '还原后校验应重新通过');
});

test('包内配置模板可用且零令牌', () => {
  const raw = fs.readFileSync(path.join(REAL_OUT, 'config/config.android.template.json'), 'utf8');
  const cfg = JSON.parse(raw);
  assert(cfg.role.mode === 'manual' && cfg.role.instanceId === 'android-f731u-3100', 'role 预设丢失');
  assert(cfg.snowluma.enabled === false, 'snowluma.enabled 丢失');
  assert(cfg.socialV2.phone.policyMode === 'full_freedom', 'policyMode 丢失');
  assert(!raw.includes(FAKE_SECRET), '模板里出现了测试密钥');
  assert(P.scanTextForSecrets(raw, 'config/android').length === 0, '模板自身未通过零密钥自检');
});

/* ------------------------------------------------------------------ */
/* 4. 假密钥注入：必须拒绝产出                                        */
/* ------------------------------------------------------------------ */

function buildMiniSource() {
  const root = path.join(TMP, 'mini-src');
  const put = (rel, content) => {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  put('package.json', JSON.stringify({ name: 'mini-connect', version: '1.2.3', type: 'module' }, null, 2));
  put('SPEC.md', '# mini SPEC\n');
  put('server/index.ts', 'console.log("mini");\n');
  put('server/test-must-not-ship.mjs', '// test\n');
  put('server/data/local/state.ts', 'export const x = 1;\n');
  put('ui/index.html', '<!doctype html><title>mini</title>\n');
  put('ui/layout-touch.css', 'body{--touch:1}\n');
  put('ui/.cache/junk.js', '// cache\n');
  put('plugins/demo/index.js', 'export const demo = 1;\n');
  put('plugins/demo/index.js.bak-20260101', '// backup\n');
  put('plugins/.incoming/quarantine.js', '// incoming\n');
  put('assets/fonts/a.ttf', Buffer.from([0, 1, 2, 3]));
  put('assets/fonts/b.otf', Buffer.from([0, 1, 2, 4]));
  put('assets/icons/16.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  put('assets/egg/snowline.jpg', Buffer.from([0xff, 0xd8, 0xff]));
  put('qq-bridge/package.json', JSON.stringify({ name: 'mini-bridge', version: '0.9.0', type: 'module' }, null, 2));
  put('qq-bridge/src/bridge.js', 'export const bridge = 1;\n');
  put('qq-bridge/src/bridge.js.bak-1', '// old\n');
  put('qq-bridge/src/mcp-snowluma-safe.js', 'export const legacy = 0;\n');
  put('scripts/android/notify-comm-agent.js', '// autox agent\n');
  /* W54：非 optional 的打包清单件，迷你源树也要放桩，避免全量打包报 missing。 */
  put('scripts/android/see-push.js', '// autox see push stub\n');
  put('scripts/android/backup-vivian.sh', '#!/usr/bin/env sh\n');
  put('scripts/android/verify-dshgo.mjs', '// verify dshgo stub\n');
  put('scripts/android/start-android-connect.sh', fs.readFileSync(START_SCRIPT));
  put('scripts/android/mcp-comm-entry.yml', fs.readFileSync(MCP_YML));
  put('vivian/temp/huge.js', '// 3GB tree marker\n');
  return root;
}

const MINI_SRC = buildMiniSource();
const MINI_OUT = path.join(TMP, 'mini-pack');

await testAsync('假密钥注入：打包器拒绝产出且不泄露明文', async () => {
  // 往迷你源树注入一个假 consoleToken（32+ 位）。
  const leakFile = path.join(MINI_SRC, 'qq-bridge', 'src', 'leak.js');
  fs.writeFileSync(leakFile, `export const o = { "consoleToken": "${FAKE_SECRET}" };\n`, 'utf8');
  const out = path.join(TMP, 'blocked-pack');
  const r = P.packTo(out, { sourceRoot: MINI_SRC, force: true });
  assert(r.ok === false, '带假密钥仍产出成功');
  assert(/零密钥/.test(r.error || ''), `错误信息应说明零密钥拦截：${r.error}`);
  assert((r.findings || []).some((f) => f.relPath === 'bridge/src/leak.js'), `发现项应定位 leak.js：${JSON.stringify(r.findings)}`);
  const dumped = JSON.stringify(r);
  assert(!dumped.includes(FAKE_SECRET), '报错对象泄露了明文密钥');
  assert(!fs.existsSync(out) || fs.readdirSync(out).length === 0, '拒绝产出时不应留下半成品');
  fs.rmSync(leakFile);
});

await testAsync('迷你源树：排除规则与 --dry-run / --json', async () => {
  const r = P.packTo(MINI_OUT, { sourceRoot: MINI_SRC, force: true });
  assert(r.ok, `迷你打包失败：${r.error || ''} ${JSON.stringify(r.findings || [])}`);
  const rels = walk(MINI_OUT);
  const has = (p) => rels.includes(p);
  assert(has('connect/package.json'), '缺 connect/package.json');
  assert(has('connect/server/index.ts'), '缺 server/index.ts');
  assert(has('connect/server/data/local/state.ts'), '嵌套 server 文件丢失');
  assert(has('connect/ui/layout-touch.css'), '缺 layout-touch.css');
  assert(has('connect/plugins/demo/index.js'), '正常插件未打包');
  assert(has('connect/assets/icons/16.png'), '图标未打包');
  assert(has('bridge/src/mcp-snowluma-safe.js'), '兼容性文件应保留');
  assert(!has('connect/server/test-must-not-ship.mjs'), '测试脚本未剔除');
  assert(!has('connect/ui/.cache/junk.js'), '.cache 未剔除');
  assert(!has('connect/plugins/demo/index.js.bak-20260101'), '.bak 未剔除');
  assert(!has('connect/plugins/.incoming/quarantine.js'), '.incoming 未剔除');
  assert(!has('bridge/src/bridge.js.bak-1'), 'bridge .bak 未剔除');
  assert(!rels.some((p2) => p2.startsWith('vivian/')), 'vivian 未剔除');
  assert(!has('bridge/node_modules.manifest.json'), '没有 node_modules 时不应生成依赖清单');

  const dryOut = path.join(TMP, 'dry-pack');
  const dry = spawnSync(process.execPath, [PACK_SCRIPT, '--dry-run', '--source-root', MINI_SRC, '--out', dryOut], { encoding: 'utf8' });
  assert(dry.status === 0, `--dry-run 退出码 ${dry.status}：${dry.stderr}`);
  assert(/\[dry-run\]/.test(dry.stdout), '--dry-run 没有输出计划');
  assert(!fs.existsSync(dryOut), '--dry-run 不应落盘');

  const json = spawnSync(process.execPath, [PACK_SCRIPT, '--json', '--source-root', MINI_SRC, '--out', dryOut], { encoding: 'utf8' });
  assert(json.status === 0, `--json 退出码 ${json.status}：${json.stderr}`);
  const parsed = JSON.parse(json.stdout);
  assert(parsed.ok === true && parsed.counts.files > 0, `--json 输出不对：${json.stdout.slice(0, 200)}`);
  assert(parsed.zeroKeyCheck.ok === true, '--json 里 zeroKeyCheck 应为 true');

  // 输出目录非空且没带 --force：必须拒绝覆盖。
  const nonEmpty = spawnSync(process.execPath, [PACK_SCRIPT, '--source-root', MINI_SRC, '--out', MINI_OUT], { encoding: 'utf8' });
  assert(nonEmpty.status === 2, `非空输出目录应拒绝（exit 2），实际 ${nonEmpty.status}`);
  assert(/非空/.test(nonEmpty.stderr), `应提示输出目录非空：${nonEmpty.stderr}`);
});

/* ------------------------------------------------------------------ */
/* 5. start-android-connect.sh 自检                                    */
/* ------------------------------------------------------------------ */

/** 交给 Git-Bash/PRoot 的路径统一用正斜杠，避免 MSYS 把 `J:\` 当转义。 */
const shPath = (p) => p.split(path.sep).join('/');

const START_TEXT = fs.readFileSync(START_SCRIPT, 'utf8');

function findSh() {
  const candidates = [
    process.env.SH,
    'C:\\Program Files\\Git\\bin\\sh.exe',
    'C:\\Program Files\\Git\\usr\\bin\\sh.exe',
    'C:\\Program Files (x86)\\Git\\bin\\sh.exe',
    'sh',
    'bash',
  ].filter(Boolean);
  // 用「能不能看见这个 Windows 路径」判定：WSL 的 bash 会把 J:/... 当 Linux 路径，直接排除。
  const canSee = (cand) => {
    try {
      const r = spawnSync(cand, ['-c', 'test -f "$1"', 'x', shPath(START_SCRIPT)], { encoding: 'utf8', timeout: 5000 });
      return r.status === 0;
    } catch {
      return false;
    }
  };
  for (const c of candidates) {
    if (canSee(c)) return c;
  }
  return '';
}

const SH = findSh();

test('start 脚本：POSIX shebang + 无 PC 路径 + 端口/令牌/子命令', () => {
  const first = START_TEXT.split('\n')[0];
  assert(first === '#!/usr/bin/env sh', `shebang 应为 #!/usr/bin/env sh，实际 ${first}`);
  assert(!/^[A-Za-z]:[\\/]/m.test(START_TEXT), '出现 Windows 盘符路径');
  assert(!/\/mnt\/[a-z]\//.test(START_TEXT), '出现 WSL /mnt 路径');
  assert(!/E:\\qq-agent|C:\\Users|\.workbuddy/i.test(START_TEXT), '出现 PC 绝对路径');
  assert(/TARS_BRIDGE_PORT:-3100/.test(START_TEXT), '缺 :3100 默认端口');
  assert(/TARS_CONNECT_PORT:-3210/.test(START_TEXT), '缺 :3210 默认端口');
  assert(/TARS_PHONE_PORT:-3120/.test(START_TEXT), '缺 :3120 能力桥');
  assert(/TARS_DSH_WEB_PORT:-3080/.test(START_TEXT), '缺 :3080 协作说明');
  assert(/TARS_PLATFORM=android/.test(START_TEXT), '缺 TARS_PLATFORM=android');
  assert(/\/sdcard\/PhoneAgent\/bridge\.token/.test(START_TEXT), '缺本地令牌文件路径');
  assert(/install\)/.test(START_TEXT) && /status\)/.test(START_TEXT), '缺 install/status 子命令');
  assert(/TARS_ALLOW_MISSING_TOKEN/.test(START_TEXT), '缺缺令牌时的显式放行开关');
  // 零开机自启：不许碰 crontab / systemd / rc 脚本 / /etc 写入。
  assert(!/\b(?:crontab|systemctl|rc-update|update-rc\.d)\b/.test(START_TEXT), '出现开机自启相关命令');
  assert(!/>>?\s*\/etc\//.test(START_TEXT), '出现写 /etc 的重定向');
  assert(!/(?:>>?|cp|mv|install)\s+[^\n]*(?:\.bashrc|\.profile|rc\.local)/.test(START_TEXT), '出现写 shell 启动脚本');
  // 不代拉起 :3120 / :3080（只探活）。
  assert(!/nohup[^\n]*(?:3120|3080)/.test(START_TEXT), '不应由本脚本拉起 :3120/:3080');
  assert(!/\badb\b/.test(START_TEXT), '脚本不应调用 adb');
});

test('start 脚本：shell 语法检查（有 sh 时 sh -n）', () => {
  if (!SH) {
    // 没有 sh 时退化为结构自检：case/esac、if/fi、引号成对。
    const cases = (START_TEXT.match(/^\s*case\s/gm) || []).length;
    const esacs = (START_TEXT.match(/^\s*esac\s*$/gm) || []).length;
    assert(cases === esacs, `case/esac 不配对：${cases}/${esacs}`);
    const ifs = (START_TEXT.match(/^\s*if\s/gm) || []).length;
    const fis = (START_TEXT.match(/^\s*fi\s*$/gm) || []).length;
    assert(ifs === fis, `if/fi 不配对：${ifs}/${fis}`);
    return;
  }
  const r = spawnSync(SH, ['-n', shPath(START_SCRIPT)], { encoding: 'utf8', timeout: 15000 });
  assert(r.status === 0, `sh -n 失败：${r.stderr || r.stdout}`);
});

await testAsync('start 脚本：在迷你包上 install + status 冒烟', async () => {
  if (!SH) return; // 无 sh 的机器跳过执行，静态检查已覆盖
  const root = MINI_OUT;
  const env = {
    ...process.env,
    TARS_ANYWHERE_ROOT: shPath(root),
    TARS_RUN_DIR: shPath(path.join(TMP, 'run')),
    TARS_TOKEN_FILE: shPath(path.join(TMP, 'no-such-token')),
    TARS_NODE: shPath(process.execPath),
    TARS_BRIDGE_PORT: '39100',
    TARS_CONNECT_PORT: '39210',
    TARS_PHONE_PORT: '39312',
    TARS_DSH_WEB_PORT: '39308',
    TARS_SKIP_TOKEN_SYNC: '1',
  };
  const packScriptInMini = shPath(path.join(root, 'scripts', 'start-android-connect.sh'));
  const inst = spawnSync(SH, [packScriptInMini, 'install'], { encoding: 'utf8', env, timeout: 30000 });
  assert(inst.status === 0, `install 退出码 ${inst.status}：${inst.stderr || inst.stdout}`);
  assert(fs.existsSync(path.join(root, 'bridge', 'config.json')), 'install 未生成 bridge/config.json');
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'bridge', 'config.json'), 'utf8'));
  assert(cfg.role.instanceId === 'android-f731u-3100', 'install 生成配置不对');
  assert(cfg.consoleToken === '', 'install 不应凭空写入令牌（token 文件不存在）');
  const before = fs.readFileSync(path.join(root, 'bridge', 'config.json'), 'utf8');
  const inst2 = spawnSync(SH, [packScriptInMini, 'install'], { encoding: 'utf8', env, timeout: 30000 });
  assert(inst2.status === 0, 'install 第二次应幂等');
  assert(fs.readFileSync(path.join(root, 'bridge', 'config.json'), 'utf8') === before, 'install 第二次覆盖了现场配置');

  const st = spawnSync(SH, [packScriptInMini, 'status'], { encoding: 'utf8', env, timeout: 30000 });
  assert(st.status === 0, `status 退出码 ${st.status}：${st.stderr || st.stdout}`);
  assert(/包根/.test(st.stdout) && /令牌/.test(st.stdout), `status 输出不完整：${st.stdout.slice(0, 200)}`);
});

/* ------------------------------------------------------------------ */
/* 6. mcp-comm-entry.yml                                               */
/* ------------------------------------------------------------------ */

test('MCP 片段：改挂 dsh-app-phone，遗留 snowluma 只在注释里', () => {
  const text = fs.readFileSync(MCP_YML, 'utf8');
  const active = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert(/serverName:\s*dsh-app-phone/.test(active), '没有挂 dsh-app-phone');
  assert(/transport:\s*http/.test(active), 'dsh-app-phone 应为 http transport');
  assert(/url:\s*'http:\/\/127\.0\.0\.1:3120\/mcp'/.test(active), '缺 :3120 /mcp 地址');
  assert(!/mcp-snowluma-safe\.js/.test(active), '遗留 mcp-snowluma-safe.js 仍是生效配置');
  assert(!/^\s*-?\s*serverName:\s*snowluma\b/m.test(active), '遗留 snowluma server 仍生效');
  assert(/^\s*-\s*insert:/m.test(text), '缺 cordis insert 片段结构');
  assert(!/[A-Za-z]:\\/.test(active), '生效配置里出现 Windows 路径');
  assert(!/consoleToken\s*:|accessToken\s*:/.test(active), '片段里写了令牌字段');
  assert(P.scanTextForSecrets(text, 'scripts/mcp-comm-entry.yml').length === 0, 'MCP 片段未通过零密钥自检');
  // 说明段必须覆盖系统通讯桥的两条腿。
  assert(/qq-bridge（:3100）/.test(text), '缺 :3100 通讯桥说明');
  assert(/TARS-CONNECT 本体（:3210/.test(text), '缺 :3210 TARS 说明');
  assert(/\/api\/phone\/inbound-comm/.test(text), '缺手机通知入站能力说明');
});

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */

const total = results.length;
const failed = results.filter((r) => !r.ok);
for (const r of results) {
  if (r.ok) console.log(`✅ ${r.name}`);
  else console.log(`❌ ${r.name}\n   ${r.err}`);
}
console.log(`\nW36-2 安卓打包单测：${total - failed.length}/${total} 通过${SH ? `（sh=${SH}）` : '（无 sh，语法走静态检查）'}`);
console.log(`夹具目录：${TMP}`);

if (failed.length === 0) {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
}
process.exitCode = failed.length === 0 ? 0 : 1;
