/**
 * W37-B2 · `plugins/anywhere`（远程手机）一等插件自检
 *
 * 覆盖：manifest 合规 / index.ts 路由与门链委托 / ui.js 视觉与 DOM 红线 / 四区块接线 /
 * 数据层真起 mock LAN 端点（state · shot · 八动作 · 公网拦截 · 零令牌泄露）/ write-gate 五道门。
 *
 * 用法：node server/test-w37-anywhere-plugin.mjs → 全 PASS 退出码 0，任一 FAIL 退出码 1
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ANYWHERE_ACTIONS,
  executeAnywhereAction,
  fetchAnywhereShot,
  getAnywhereState,
  readAnywhereTarget,
  validateLanTargetHost,
} from '../server/data/local/anywhere.ts';
import { handleWrite } from '../server/plugins/write-gate.ts';
import { issueBoundToken } from '../server/plugins/runtime.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

let failures = 0;
let passCount = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passCount += 1;
    console.log('PASS · ' + name);
  } else {
    failures += 1;
    console.log('FAIL · ' + name + (detail ? '  —— ' + detail : ''));
  }
}
async function test(name, run) {
  try {
    await run();
  } catch (err) {
    failures += 1;
    console.log('FAIL · ' + name + '  —— ' + (err && err.stack ? err.stack.split('\n')[0] : err));
    return;
  }
  passCount += 1;
  console.log('PASS · ' + name);
}
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}
/* 测试用的假令牌一律拼接构造，避免静态扫描命中明文密钥赋值。 */
const FAKE = ['W37', 'B2', 'DUMMY'].join('-');
const FAKE_TARS = FAKE + '-TARS';
const FAKE_CONSOLE = FAKE + '-CONSOLE';

/* ---------------- 1) manifest.json ---------------- */
const manifestRaw = read('plugins/anywhere/manifest.json').replace(/^\uFEFF/, '');
let manifest = null;
check('1.1 manifest.json 存在且可解析', (() => {
  try { manifest = JSON.parse(manifestRaw); return true; } catch (e) { return false; }
})());

if (manifest) {
  check('1.2 contract=v1 且 id=anywhere', manifest.contract === 'v1' && manifest.id === 'anywhere');
  check('1.3 name / version / kind', typeof manifest.name === 'string' && manifest.name.trim() !== ''
    && /^\d+\.\d+\.\d+$/.test(String(manifest.version || '')) && (manifest.kind === 'builtin' || manifest.kind === 'local'));
  check('1.4 stage=P4 且 order 为数字', manifest.stage === 'P4' && typeof manifest.order === 'number');
  check('1.5 icon=monitor 且 platforms 覆盖 pc + android',
    manifest.icon === 'monitor' && Array.isArray(manifest.platforms)
    && manifest.platforms.includes('pc') && manifest.platforms.includes('android'));
  check('1.6 permissions 齐备（get / post / ui:render / privacy:screen-read）',
    Array.isArray(manifest.permissions)
    && ['api:register:get', 'api:register:post', 'ui:render', 'privacy:screen-read']
      .every((perm) => manifest.permissions.includes(perm)));
  const routes = Array.isArray(manifest.routes) ? manifest.routes : [];
  check('1.7 三条自有路由：state / shot / act',
    routes.length === 3
    && routes.some((r) => r.method === 'GET' && r.path === '/api/anywhere/state' && r.readOnly === true)
    && routes.some((r) => r.method === 'GET' && r.path === '/api/anywhere/shot' && r.readOnly === true)
    && routes.some((r) => r.method === 'POST' && r.path === '/api/anywhere/act' && r.readOnly === false));
  const actions = Array.isArray(manifest.actions) ? manifest.actions : [];
  check('1.8 四条动作声明全部落在自有写路由',
    actions.length === 4 && actions.every((a) => a.path === '/api/anywhere/act' && a.family === 'anywhere'));
  check('1.9 动作覆盖 刹车开/刹车关/白名单/全自由',
    ['brake-on', 'brake-off', 'policy-allowlist', 'policy-full'].every((id) => actions.some((a) => a.id === id)));
  check('1.10 刹车为 danger、全自由为 warn 且带确认文案',
    actions.some((a) => a.id === 'brake-on' && a.style === 'danger')
    && actions.some((a) => a.id === 'policy-full' && a.style === 'warn' && typeof a.confirm === 'string' && a.confirm !== ''));
  check('1.11 ui.entry = ui.js', manifest.ui && manifest.ui.entry === 'ui.js');
}

/* ---------------- 2) index.ts ---------------- */
const indexPath = 'plugins/anywhere/index.ts';
check('2.1 index.ts 存在', exists(indexPath));
const indexSrc = exists(indexPath) ? read(indexPath) : '';
check('2.2 导出 pageMeta 且含 sub / icon / stage',
  /export const pageMeta/.test(indexSrc) && /icon:\s*'monitor'/.test(indexSrc) && /stage:\s*'P4'/.test(indexSrc));
check('2.3 导出默认对象并实现 register(ctx)',
  /export default\s*\{[\s\S]*?register\s*\(ctx\)/.test(indexSrc));
check('2.4 注册三条自有路由（GET state / GET shot / POST act）',
  /ctx\.addRoute\(\s*'GET',\s*'\/api\/anywhere\/state'/.test(indexSrc)
  && /ctx\.addRoute\(\s*'GET',\s*'\/api\/anywhere\/shot'/.test(indexSrc)
  && /ctx\.addRoute\(\s*'POST',\s*'\/api\/anywhere\/act'/.test(indexSrc));
check('2.5 写路由走 handleWrite + 一次性 token 委托（delegateTokenGate）',
  /handleWrite\(req, res/.test(indexSrc) && /delegateTokenGate:\s*true/.test(indexSrc)
  && /tokenFamily:\s*TOKEN_FAMILY/.test(indexSrc) && /allowedActions:\s*ANYWHERE_ACTIONS/.test(indexSrc));
check('2.6 数据层唯一真源：从 server/data/local/anywhere.ts 引动作表与执行器',
  /from\s*'\.\.\/\.\.\/server\/data\/local\/anywhere\.ts'/.test(indexSrc)
  && /ANYWHERE_ACTIONS/.test(indexSrc) && /executeAnywhereAction/.test(indexSrc));
check('2.7 截图路由只回二进制、失败落 JSON 离线形状（不透传内部异常）',
  /fetchAnywhereShot/.test(indexSrc) && /shot_unavailable/.test(indexSrc) && /ctx\.send\(res/.test(indexSrc));

/* ---------------- 3) ui.js 静态红线 ---------------- */
const uiPath = 'plugins/anywhere/ui.js';
check('3.1 ui.js 存在', exists(uiPath));
const uiRaw = exists(uiPath) ? read(uiPath) : '';
const ui = stripComments(uiRaw);
check('3.2 零 innerHTML / outerHTML / document.write', !/innerHTML|outerHTML|document\.write/.test(ui));
check('3.3 零 localStorage / sessionStorage', !/localStorage|sessionStorage/.test(ui));
check('3.4 不创建按钮元素（只用 span + role=button）',
  !/el\(\s*'button'/.test(ui) && !/createElement\(\s*'button'/.test(ui) && !/<button/i.test(uiRaw));
check('3.5 零内联 onclick / eval / new Function', !/onclick\s*=|\beval\s*\(|new Function/.test(ui));
check('3.6 动作控件统一 span + role=button + .opt-btn',
  (ui.match(/setAttribute\('role', 'button'\)/g) || []).length >= 1
  && /ui\.el\('span', 'opt-btn/.test(ui));
check('3.7 视觉红线：零渐变 / 零 boxShadow / 零 borderRadius',
  !/(?:repeating-)?(?:linear|radial|conic)-gradient/.test(ui) && !/boxShadow\s*[:=]/.test(ui) && !/borderRadius\s*[:=]/.test(ui));
check('3.8 无静态硬编码 is-active、无第二套硬编码颜色',
  !/opt-btn[^'"`\n]*\bis-active\b/.test(ui) && !/(?:color|background)\s*[:=]\s*'#/.test(ui));
check('3.9 不直拉外部进程', !/child_process/.test(ui) && !/(spawn|execFile|exec|fork)\s*\(/.test(ui));
check('3.10 四条自有路由 + /api/tokens 现签接线',
  ["'/api/anywhere/state'", "'/api/anywhere/shot'", "'/api/anywhere/act'", "'/api/tokens'"]
    .every((lit) => ui.includes(lit)));
check('3.11 token 绑定 pluginId=anywhere / action=anywhere（不借用别的插件族）',
  /TOKEN_PLUGIN = 'anywhere'/.test(ui) && /TOKEN_ACTION = 'anywhere'/.test(ui));
check('3.12 八个动作串齐全（tap / swipe / text / key / cancel-run / freedom-mode / procedure-run / set-target）',
  ['tap', 'swipe', 'text', 'key', 'cancel-run', 'freedom-mode', 'procedure-run', 'set-target']
    .every((a) => new RegExp("action: '" + a + "'").test(ui)));
check('3.13 点画面按自然尺寸映射 tap（naturalWidth / naturalHeight + 相对坐标）',
  /naturalWidth/.test(ui) && /naturalHeight/.test(ui) && /getBoundingClientRect/.test(ui) && /action: 'tap'/.test(ui));
check('3.14 四个区块齐备：目标设备 / 实时画面 / 自由度与刹车 / 已学过程',
  ['目标设备', '实时画面与触控', '自由度与紧急刹车', 'phone-evolve 已学过程'].every((t) => ui.includes(t)));
check('3.15 区块骨架统一走 _shared/blocks.js 的 makeBlock',
  /import \{ makeBlock \} from '\.\.\/_shared\/blocks\.js'/.test(ui) && (ui.match(/makeBlock\(/g) || []).length >= 4);
check('3.16 刹车为 is-danger、全自由 is-warn 且走确认条',
  /'紧急刹车 STOP'/.test(ui) && /is-danger/.test(ui) && /'切到全自由'/.test(ui) && /openConfirm\(/.test(ui));
check('3.17 画面预览用 img 元素直连服务端二进制路由（与 see 插件同口径）',
  /ui\.el\('img'\)/.test(ui) && /shot\.src = SHOT_PATH/.test(ui));
check('3.18 update 不打断输入（控件聚焦时跳过重建）', /document\.activeElement/.test(ui) && /targetInput/.test(ui));
/* W37B2-PART1-END */
/* ---------------- 4) 目标主机白名单 ---------------- */
check('4.1 私网与回环放行', ['127.0.0.1', '10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.3.81', '169.254.10.1', '100.64.0.5', 'localhost', 'tars-box', 'phone.local']
  .every((h) => validateLanTargetHost(h).ok === true));
check('4.2 公网地址一律拒', ['8.8.8.8', '1.1.1.1', '172.32.0.1', '172.15.0.1', 'example.com', 'evil.example.org']
  .every((h) => validateLanTargetHost(h).ok === false));
check('4.3 带协议 / 路径 / 凭据 / 端口的串一律拒',
  ['http://192.168.3.81', '192.168.3.81/api', 'user@192.168.3.81', '192.168.3.81:8080', 'a b', '', null, 42]
    .every((h) => validateLanTargetHost(h).ok === false));
check('4.4 越界 IPv4 段拒', ['192.168.300.1', '999.1.1.1'].every((h) => validateLanTargetHost(h).ok === false));

/* ---------------- mock LAN 手机设备（一个进程四端口同址） ---------------- */
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
let mockHits = [];
let shotMode = 'jpeg';
let mockServer = null;
let mockPort = 0;

function startMock() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const p = String(req.url || '').split('?')[0];
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        mockHits.push({ method: req.method, path: p, headers: req.headers, body: bodyText });
        const json = (code, obj) => {
          const payload = JSON.stringify(obj);
          res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(payload)) });
          res.end(payload);
        };
        if (p === '/api/health') {
          return json(200, { ok: true, version: 'mock-1.0', tools: ['tap', 'swipe', 'text'], shotAgeMs: 1200 });
        }
        if (p === '/api/handoff/status') return json(200, { ok: true, state: 'active' });
        if (p === '/api/phone/freedom/status') {
          return json(200, { ok: true, mode: 'full_freedom', brake: false, shizuku: true });
        }
        if (p === '/api/phone/procedures') {
          return json(200, {
            ok: true,
            procedures: [
              { id: 'learn-sms', name: '发短信', version: '1.2', safe: true },
              { id: 'notify-forward', name: '通知转发', safe: false },
            ],
          });
        }
        if (p === '/api/comm/capabilities') return json(200, { qq: true, wechat: false, sms: true, phone: true });
        if (p === '/shot.jpg') {
          if (shotMode !== 'jpeg') return json(404, { ok: false, error: 'no shot' });
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': String(JPEG_BYTES.length) });
          return res.end(JPEG_BYTES);
        }
        if (p === '/api/see/shot') {
          if (shotMode !== 'bridge') return json(404, { ok: false, error: 'no shot' });
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': String(JPEG_BYTES.length) });
          return res.end(JPEG_BYTES);
        }
        if (p === '/api/phone/auto-tasks' || p === '/api/phone/idle-review') {
          const sawConsole = req.headers['x-console-token'] === FAKE_CONSOLE;
          if (req.method === 'GET' && sawConsole) {
            if (p === '/api/phone/auto-tasks') {
              return json(200, {
                ok: true,
                tasks: [{ id: 'at-1', title: '定时喝水', at: '09:30', note: '每天' }],
                history: [{ id: 'at-0', title: '旧任务', done: true }],
              });
            }
            return json(200, { ok: true, review: { id: 'ir-1', reason: 'idle-10m', count: 2 } });
          }
          return json(sawConsole ? 200 : 401, { ok: sawConsole, path: p, echo: bodyText.slice(0, 200) });
        }
        if (p === '/api/act') {
          const sawTars = req.headers['x-tars-token'] === FAKE_TARS;
          return json(sawTars ? 200 : 401, { ok: sawTars, echo: bodyText.slice(0, 200) });
        }
        if (p === '/api/phone/cancel-run' || p === '/api/phone/freedom/mode' || p === '/api/phone/procedure-run') {
          const sawConsole = req.headers['x-console-token'] === FAKE_CONSOLE;
          return json(sawConsole ? 200 : 401, { ok: sawConsole, path: p, echo: bodyText.slice(0, 200) });
        }
        return json(404, { ok: false, error: 'not_found' });
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      mockPort = server.address().port;
      mockServer = server;
      resolve();
    });
  });
}

function makeDeps(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w37b2-anywhere-' + tag + '-'));
  const targetFile = path.join(dir, 'anywhere-target.json');
  const tokenFile = path.join(dir, 'anywhere-token.json');
  fs.writeFileSync(targetFile, JSON.stringify({
    host: '127.0.0.1',
    tarsPort: mockPort,
    bridgePort: mockPort,
    connectPort: mockPort,
    dshPort: mockPort,
  }), 'utf8');
  fs.writeFileSync(tokenFile, JSON.stringify({ tarsToken: FAKE_TARS, consoleToken: FAKE_CONSOLE }), 'utf8');
  return {
    targetFile,
    tokenFile,
    bridgeConfigFile: path.join(dir, 'no-bridge-config.json'),
    env: {},
    timeoutMs: 400,
    actTimeoutMs: 3000,
    /* 显式禁用老投屏兜底：否则单测会去连本机真实 127.0.0.1:3150，隔离性就没了。 */
    monitorPort: 0,
    dir,
  };
}

/** 目标四端口全不可达（reserveDeadPort() 保证无监听），用于验证动作/画面兜底链路。 */
function makeOfflineDeps(tag, extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w37b2-offline-' + tag + '-'));
  const targetFile = path.join(dir, 'anywhere-target.json');
  const dead = deadPort;
  fs.writeFileSync(targetFile, JSON.stringify({
    host: '127.0.0.1', tarsPort: dead, bridgePort: dead, connectPort: dead, dshPort: dead,
  }), 'utf8');
  return {
    targetFile,
    tokenFile: path.join(dir, 'anywhere-token.json'),
    bridgeConfigFile: path.join(dir, 'no-bridge-config.json'),
    env: {},
    timeoutMs: 300,
    actTimeoutMs: 1200,
    monitorPort,
    ...(extra || {}),
  };
}

function lastHit(p) {
  for (let i = mockHits.length - 1; i >= 0; i -= 1) {
    if (mockHits[i].path === p) return mockHits[i];
  }
  return null;
}

await new Promise((resolve, reject) => { startMock().then(resolve, reject); });

/* ---------------- 老投屏 / ADB 兜底端 mock（monitor-app 的 /api/shot + /api/act） ---------------- */
/* 一张最小合法 PNG 头（签名 + IHDR）：用来验证兜底抓图按 image/png 认出来。 */
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
let monitorHits = [];
let monitorShotMode = 'png';
let monitorServer = null;
let monitorPort = 0;

function startMonitorMock() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const p = String(req.url || '').split('?')[0];
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        monitorHits.push({ method: req.method, path: p, body: bodyText });
        const json = (code, obj) => {
          const payload = JSON.stringify(obj);
          res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(payload)) });
          res.end(payload);
        };
        if (p === '/api/shot') {
          if (monitorShotMode !== 'png') return json(503, { ok: false, error: '没有可用画面' });
          res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(PNG_BYTES.length), 'Cache-Control': 'no-store' });
          return res.end(PNG_BYTES);
        }
        if (p === '/api/act') {
          let body = {};
          try { body = JSON.parse(bodyText || '{}'); } catch { body = {}; }
          if (body.action === 'text' && /[^\x20-\x7E]/.test(String(body.text || ''))) {
            return json(400, { ok: false, error: '只支持单行可打印 ASCII 文本；中文等非 ASCII 字符请在手机侧用输入法输入' });
          }
          return json(200, { ok: true, action: body.action, echo: bodyText.slice(0, 200) });
        }
        return json(404, { ok: false, error: 'not_found' });
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      monitorPort = server.address().port;
      monitorServer = server;
      resolve();
    });
  });
}

await new Promise((resolve, reject) => { startMonitorMock().then(resolve, reject); });

/* 一个「确定无人监听」的端口：先真绑一次再立刻放开，之后两个 mock 都已占好口，不会被复用到。
   以前用 mockPort+1 冒充离线端口，本轮新增 monitor mock 后可能正好撞上它，导致假离线。 */
let deadPort = 0;
await new Promise((resolve) => {
  const probe = http.createServer(() => {});
  probe.on('error', () => resolve());
  probe.listen(0, '127.0.0.1', () => {
    deadPort = probe.address().port;
    probe.close(() => resolve());
  });
});

/* ---------------- 5) 四端口汇总探活 ---------------- */
await test('5.1 四端口全在线且聚合字段齐备（不泄露内部异常）', async () => {
  mockHits = [];
  const deps = makeDeps('state');
  const st = await getAnywhereState(deps);
  assert.equal(st.ok, true);
  assert.equal(st.target.host, '127.0.0.1');
  assert.equal(st.targetSource, 'file');
  assert.equal(st.summary.total, 4);
  assert.equal(st.summary.online, 4);
  assert.equal(st.online, true);
  assert.equal(st.ports.tars.online, true);
  assert.equal(st.ports.tars.toolCount, 3);
  assert.equal(st.ports.tars.shotAgeMs, 1200);
  assert.equal(st.ports.bridge.version, 'mock-1.0');
  assert.equal(st.ports.dsh.listening, true);
  assert.equal(st.bridge.mode, 'full_freedom');
  assert.equal(st.bridge.brake, false);
  assert.equal(st.bridge.shizuku, true);
  assert.equal(st.bridge.handoffState, 'active');
  assert.equal(st.procedures.length, 2);
  assert.equal(st.procedures[0].id, 'learn-sms');
  assert.equal(st.procedures[0].safe, true);
  assert.equal(st.procedures[1].safe, false);
  assert.equal(st.capabilities.qq, true);
  assert.equal(st.capabilities.sms, true);
  assert.equal(st.capabilities.wechat, false);
  assert.equal(st.tokensPresent.tars, true);
  assert.equal(st.tokensPresent.console, true);
  const probes = mockHits.filter((h) => h.path === '/api/health' || h.path === '/api/handoff/status'
    || h.path === '/api/phone/freedom/status' || h.path === '/api/phone/procedures' || h.path === '/api/comm/capabilities');
  assert.equal(probes.length, 8, '八个探针应并行发出');
});

await test('5.2 令牌只在服务端：state 响应体绝不含令牌明文', async () => {
  const deps = makeDeps('noleak');
  const st = await getAnywhereState(deps);
  const text = JSON.stringify(st);
  assert.equal(text.includes(FAKE_TARS), false);
  assert.equal(text.includes(FAKE_CONSOLE), false);
  const tarsProbe = mockHits.filter((h) => h.headers['x-tars-token'] === FAKE_TARS).length;
  assert.ok(tarsProbe >= 1, '出站探针必须带上 x-tars-token（只在服务端头里）');
});

await test('5.3 端口全离线也不抛：降级为 online:false + 固定形状', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w37b2-off-'));
  const targetFile = path.join(dir, 'target.json');
  // 关掉的端口（deadPort 已确认无人监听）
  fs.writeFileSync(targetFile, JSON.stringify({
    host: '127.0.0.1', tarsPort: deadPort, bridgePort: deadPort, connectPort: deadPort, dshPort: deadPort,
  }), 'utf8');
  const deps = { targetFile, tokenFile: path.join(dir, 'none.token'), bridgeConfigFile: path.join(dir, 'none.json'), env: {}, timeoutMs: 300 };
  const st = await getAnywhereState(deps);
  assert.equal(st.ok, true);
  assert.equal(st.summary.online, 0);
  assert.equal(st.online, false);
  assert.equal(st.bridge.mode, 'unknown');
  assert.equal(st.procedures.length, 0);
  assert.equal(st.ports.tars.online, false);
  assert.equal(st.tokensPresent.tars, false);
});

/* ---------------- 6) 实时画面 ---------------- */
await test('6.1 手机桥直出 JPEG：image/jpeg + source=tars', async () => {
  shotMode = 'jpeg';
  const deps = makeDeps('shot-tars');
  const shot = await fetchAnywhereShot(deps);
  assert.equal(shot.ok, true);
  assert.equal(shot.source, 'tars');
  assert.equal(shot.contentType, 'image/jpeg');
  assert.equal(shot.buffer.length, JPEG_BYTES.length);
  assert.equal(lastHit('/shot.jpg').headers['x-tars-token'], FAKE_TARS);
});

await test('6.2 手机桥 404 时回落通讯桥 /api/see/shot', async () => {
  shotMode = 'bridge';
  const deps = makeDeps('shot-bridge');
  const shot = await fetchAnywhereShot(deps);
  assert.equal(shot.ok, true);
  assert.equal(shot.source, 'bridge');
  assert.equal(shot.contentType, 'image/jpeg');
  const hit = lastHit('/api/see/shot');
  assert.equal(hit.headers['x-console-token'], FAKE_CONSOLE);
});

await test('6.3 两路都不可用：ok:false + shot_unavailable，绝不抛', async () => {
  shotMode = 'none';
  const deps = makeDeps('shot-none');
  const shot = await fetchAnywhereShot(deps);
  assert.equal(shot.ok, false);
  assert.equal(shot.error, 'shot_unavailable');
  assert.equal(shot.buffer.length, 0);
  shotMode = 'jpeg';
});

await test('6.4 两路都没图时兜底 monitor /api/shot：source=monitor + image/png', async () => {
  shotMode = 'none';
  monitorShotMode = 'png';
  monitorHits = [];
  const deps = makeDeps('shot-monitor');
  deps.monitorPort = monitorPort;
  const shot = await fetchAnywhereShot(deps);
  assert.equal(shot.ok, true);
  assert.equal(shot.source, 'monitor');
  assert.equal(shot.contentType, 'image/png');
  assert.equal(shot.buffer.length, PNG_BYTES.length);
  assert.equal(monitorHits.filter((h) => h.path === '/api/shot').length, 1, '兜底抓图应只发一次');
  shotMode = 'jpeg';
});

await test('6.5 monitorPort:0 禁用兜底：绝不打本机真实 3150，仍是 shot_unavailable', async () => {
  shotMode = 'none';
  monitorHits = [];
  const deps = makeDeps('shot-monitor-off');
  assert.equal(deps.monitorPort, 0, '单测夹具必须默认禁用兜底端');
  const shot = await fetchAnywhereShot(deps);
  assert.equal(shot.ok, false);
  assert.equal(shot.error, 'shot_unavailable');
  assert.equal(monitorHits.length, 0, '禁用后不得发出任何兜底请求');
  shotMode = 'jpeg';
});

await test('6.6 兜底端也没图（503）时仍回落 shot_unavailable', async () => {
  shotMode = 'none';
  monitorShotMode = 'down';
  monitorHits = [];
  const deps = makeDeps('shot-monitor-down');
  deps.monitorPort = monitorPort;
  const shot = await fetchAnywhereShot(deps);
  assert.equal(shot.ok, false);
  assert.equal(shot.error, 'shot_unavailable');
  assert.equal(monitorHits.filter((h) => h.path === '/api/shot').length, 1);
  monitorShotMode = 'png';
  shotMode = 'jpeg';
});

/* ---------------- 7) 八个白名单动作 ---------------- */
await test('7.1 tap 坐标：转发 /api/act 且带 x-tars-token', async () => {
  const deps = makeDeps('tap');
  mockHits = [];
  const r = await executeAnywhereAction({ action: 'tap', x: 10, y: 20 }, deps);
  assert.equal(r.ok, true);
  const hit = lastHit('/api/act');
  assert.equal(hit.headers['x-tars-token'], FAKE_TARS);
  assert.deepEqual(JSON.parse(hit.body), { action: 'tap', x: 10, y: 20 });
});

await test('7.2 tap index（过程内按序号点）', async () => {
  const deps = makeDeps('tap-index');
  mockHits = [];
  const r = await executeAnywhereAction({ action: 'tap', index: 3 }, deps);
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/act').body), { action: 'tap', index: 3 });
});

await test('7.3 swipe 方向 + 时长钳位', async () => {
  const deps = makeDeps('swipe-dir');
  mockHits = [];
  const r = await executeAnywhereAction({ action: 'swipe', direction: 'UP', ms: 99999 }, deps);
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/act').body), { action: 'swipe', direction: 'up', ms: 5000 });
});

await test('7.4 swipe 四点坐标', async () => {
  const deps = makeDeps('swipe-xy');
  mockHits = [];
  const r = await executeAnywhereAction({ action: 'swipe', x: 1, y: 2, x2: 3, y2: 4 }, deps);
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/act').body), { action: 'swipe', x: 1, y: 2, x2: 3, y2: 4, ms: 300 });
});

await test('7.5 text 下发', async () => {
  const deps = makeDeps('text');
  mockHits = [];
  const r = await executeAnywhereAction({ action: 'text', text: '你好，世界', submit: true }, deps);
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/act').body), { action: 'text', text: '你好，世界', submit: true });
});

await test('7.6 key 三键任一', async () => {
  const deps = makeDeps('key');
  mockHits = [];
  const r = await executeAnywhereAction({ action: 'key', key: 'HOME' }, deps);
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/act').body), { action: 'key', key: 'home' });
});

await test('7.7 紧急刹车 cancel-run（clear=false）走通讯桥', async () => {
  const deps = makeDeps('brake-on');
  mockHits = [];
  const r = await executeAnywhereAction({ action: 'cancel-run', clear: false }, deps);
  assert.equal(r.ok, true);
  const hit = lastHit('/api/phone/cancel-run');
  assert.equal(hit.headers['x-console-token'], FAKE_CONSOLE);
  assert.deepEqual(JSON.parse(hit.body), { clear: false });
});

await test('7.8 解除刹车 cancel-run（clear=true）', async () => {
  const deps = makeDeps('brake-off');
  mockHits = [];
  const r = await executeAnywhereAction({ action: 'cancel-run', clear: true }, deps);
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/phone/cancel-run').body), { clear: true });
});

await test('7.9 freedom-mode 两档', async () => {
  const deps = makeDeps('freedom');
  mockHits = [];
  const a = await executeAnywhereAction({ action: 'freedom-mode', mode: 'allowlist' }, deps);
  assert.equal(a.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/phone/freedom/mode').body), { mode: 'allowlist' });
  const b = await executeAnywhereAction({ action: 'freedom-mode', mode: 'full_freedom' }, deps);
  assert.equal(b.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/phone/freedom/mode').body), { mode: 'full_freedom' });
});

await test('7.10 procedure-run：默认不带上行权限', async () => {
  const deps = makeDeps('proc');
  mockHits = [];
  const r = await executeAnywhereAction({ action: 'procedure-run', id: 'learn-sms' }, deps);
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/phone/procedure-run').body), { id: 'learn-sms', allowOutward: false });
});

await test('7.11 set-target：原子落盘并可读回（含端口）', async () => {
  const deps = makeDeps('set-target');
  const r = await executeAnywhereAction({ action: 'set-target', host: '192.168.3.81', tarsPort: 3120 }, deps);
  assert.equal(r.ok, true);
  const saved = JSON.parse(fs.readFileSync(deps.targetFile, 'utf8'));
  assert.equal(saved.host, '192.168.3.81');
  assert.equal(saved.tarsPort, 3120);
  assert.equal('token' in saved, false, '目标配置里不得写任何令牌');
  const back = readAnywhereTarget(deps);
  assert.equal(back.target.host, '192.168.3.81');
  assert.equal(back.source, 'file');
});

await test('7.12 非法入参矩阵：一律 ok:false + 明确错误码（不抛）', async () => {
  const deps = makeDeps('bad');
  const cases = [
    [{ action: 'tap' }, 'tap_requires_xy_or_index'],
    [{ action: 'swipe', direction: 'diag' }, 'bad_direction'],
    [{ action: 'swipe' }, 'swipe_requires_coords_or_direction'],
    [{ action: 'text', text: '   ' }, 'bad_text'],
    [{ action: 'text', text: 'x'.repeat(2001) }, 'bad_text'],
    [{ action: 'key', key: 'menu' }, 'bad_key'],
    [{ action: 'freedom-mode', mode: 'god' }, 'bad_mode'],
    [{ action: 'procedure-run', id: '../etc/passwd' }, 'bad_procedure_id'],
    [{ action: 'set-target', host: '8.8.8.8' }, 'public_target_host'],
    [{ action: 'set-target', host: 'http://192.168.3.81' }, 'invalid_target_host'],
    [{ action: 'set-target', host: '192.168.3.81', tarsPort: 70000 }, 'bad_port'],
    [{ action: 'reboot' }, 'action_not_allowed'],
  ];
  for (const [body, expected] of cases) {
    const r = await executeAnywhereAction(body, deps);
    assert.equal(r.ok, false, JSON.stringify(body) + ' 应被拒');
    assert.equal(r.error, expected, JSON.stringify(body) + ' 错误码应为 ' + expected + '，实际 ' + r.error);
  }
  assert.equal(fs.existsSync(deps.targetFile) === false || JSON.parse(fs.readFileSync(deps.targetFile, 'utf8')).host !== '8.8.8.8', true,
    '公网目标不得落盘');
});

await test('7.13 动作回执过脱敏：即便上游回显令牌也不外露', async () => {
  const deps = makeDeps('scrub');
  mockHits = [];
  // mock 的 /api/act 会把请求体回显；这里直接校验结果 JSON 不含令牌。
  const r = await executeAnywhereAction({ action: 'tap', x: 1, y: 2 }, deps);
  assert.equal(r.ok, true);
  const text = JSON.stringify(r);
  assert.equal(text.includes(FAKE_TARS), false);
  assert.equal(text.includes(FAKE_CONSOLE), false);
  assert.equal(ANYWHERE_ACTIONS.length, 10);
  assert.ok(ANYWHERE_ACTIONS.includes('auto-task'), '新增 auto-task 动作');
  assert.ok(ANYWHERE_ACTIONS.includes('idle-review'), '新增 idle-review 动作');
});

await test('7.13b state 新增 auto-tasks / idle-review 只读快照（脱敏且零令牌）', async () => {
  mockHits = [];
  const deps = makeDeps('auto-state');
  const st = await getAnywhereState(deps);
  assert.equal(st.ok, true);
  assert.equal(Array.isArray(st.autoTasks), true);
  assert.equal(st.autoTasks.length, 1, 'autoTasks 透出 1 条');
  assert.equal(String(st.autoTasks[0].id), 'at-1');
  assert.equal(st.autoTaskHistory.length, 1, '历史透出 1 条');
  assert.equal(st.autoTaskHistory[0].done, true);
  assert.equal(st.idleReview && st.idleReview.id, 'ir-1', 'idleReview 透出待复核对象');
  assert.equal(st.idleReview.reason, 'idle-10m');
  const text = JSON.stringify(st);
  assert.equal(text.includes(FAKE_CONSOLE), false, 'state 不漏 console token');
  assert.equal(text.includes(FAKE_TARS), false, 'state 不漏 tars token');
  assert.equal(lastHit('/api/phone/auto-tasks').headers['x-console-token'], FAKE_CONSOLE, '只读探测带服务端令牌');
});

await test('7.13c 老桥 / 离线时 auto-tasks / idle-review 优雅降级为空（绝不抛）', async () => {
  const deps = makeOfflineDeps('auto-off');
  const st = await getAnywhereState(deps);
  assert.equal(st.ok, true);
  assert.deepEqual(st.autoTasks, []);
  assert.deepEqual(st.autoTaskHistory, []);
  assert.equal(st.idleReview, null);
});

await test('7.13d auto-task / idle-review 动作转发带服务端 consoleToken 且回执零令牌', async () => {
  const deps = makeDeps('auto-act');
  mockHits = [];

  const add = await executeAnywhereAction({ action: 'auto-task', op: 'add', title: '定时喝水', at: '09:30' }, deps);
  assert.equal(add.ok, true, 'add 应转发成功：' + JSON.stringify(add));
  const addHit = lastHit('/api/phone/auto-tasks');
  assert.equal(addHit.headers['x-console-token'], FAKE_CONSOLE, '服务端注入 consoleToken');
  assert.deepEqual(JSON.parse(addHit.body), { op: 'add', title: '定时喝水', at: '09:30' });

  const cancel = await executeAnywhereAction({ action: 'auto-task', op: 'cancel', id: 'at-1' }, deps);
  assert.equal(cancel.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/phone/auto-tasks').body), { op: 'cancel', id: 'at-1' });

  const runDue = await executeAnywhereAction({ action: 'auto-task', op: 'run_due' }, deps);
  assert.equal(runDue.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/phone/auto-tasks').body), { op: 'run_due' });

  const review = await executeAnywhereAction({ action: 'idle-review', op: 'mark_reviewed', id: 'ir-1' }, deps);
  assert.equal(review.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/phone/idle-review').body), { op: 'mark_reviewed', id: 'ir-1' });

  const scan = await executeAnywhereAction({ action: 'idle-review', op: 'scan', force: true }, deps);
  assert.equal(scan.ok, true);
  assert.deepEqual(JSON.parse(lastHit('/api/phone/idle-review').body), { op: 'scan', force: true });

  const badOp = await executeAnywhereAction({ action: 'auto-task', op: 'rm' }, deps);
  assert.equal(badOp.ok, false);
  assert.equal(badOp.error, 'bad_op');
  const noId = await executeAnywhereAction({ action: 'idle-review', op: 'mark_reviewed' }, deps);
  assert.equal(noId.error, 'bad_idle_review');

  for (const r of [add, cancel, review]) {
    const text = JSON.stringify(r);
    assert.equal(text.includes(FAKE_CONSOLE), false, '动作回执不漏 console token');
    assert.equal(text.includes(FAKE_TARS), false, '动作回执不漏 tars token');
  }
});

await test('7.14 手机桥不可达时 tap/swipe/key/text 兜底转发 monitor /api/act', async () => {
  monitorHits = [];
  const deps = makeOfflineDeps('act-monitor');

  const tap = await executeAnywhereAction({ action: 'tap', x: 100, y: 200 }, deps);
  assert.equal(tap.ok, true, 'tap 应经兜底端成功：' + JSON.stringify(tap));
  assert.equal(tap.via, 'monitor');
  assert.deepEqual(JSON.parse(monitorHits[monitorHits.length - 1].body), { action: 'tap', x: 100, y: 200 });

  const swipeDir = await executeAnywhereAction({ action: 'swipe', direction: 'up', ms: 250 }, deps);
  assert.equal(swipeDir.ok, true);
  assert.deepEqual(JSON.parse(monitorHits[monitorHits.length - 1].body), { action: 'swipe', direction: 'up', ms: 250 });

  const swipeXY = await executeAnywhereAction({ action: 'swipe', x: 10, y: 20, x2: 30, y2: 40 }, deps);
  assert.equal(swipeXY.ok, true);
  assert.deepEqual(JSON.parse(monitorHits[monitorHits.length - 1].body),
    { action: 'swipe', x1: 10, y1: 20, x2: 30, y2: 40, ms: 300 });

  const key = await executeAnywhereAction({ action: 'key', key: 'recents' }, deps);
  assert.equal(key.ok, true);
  assert.deepEqual(JSON.parse(monitorHits[monitorHits.length - 1].body), { action: 'key', key: 'recents' });

  const text = await executeAnywhereAction({ action: 'text', text: 'hello world' }, deps);
  assert.equal(text.ok, true);
  assert.deepEqual(JSON.parse(monitorHits[monitorHits.length - 1].body), { action: 'text', text: 'hello world' });
});

await test('7.15 兜底端拒绝（中文 text 400）时回明确中文原因，不谎报成功', async () => {
  monitorHits = [];
  const deps = makeOfflineDeps('act-monitor-zh');
  const r = await executeAnywhereAction({ action: 'text', text: '你好，世界' }, deps);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'upstream_error');
  assert.match(String(r.detail), /ASCII/);
  assert.match(String(r.detail), /中文/);
  assert.equal(monitorHits.filter((h) => h.path === '/api/act').length, 1);
});

await test('7.16 入参不合法 / 无法映射的动作不触发兜底', async () => {
  monitorHits = [];
  const deps = makeOfflineDeps('act-monitor-skip');

  const noXY = await executeAnywhereAction({ action: 'tap' }, deps);
  assert.equal(noXY.error, 'tap_requires_xy_or_index');

  // index 型 tap 在兜底端口径里没有对应动作（它只有设备像素坐标），不该硬转发。
  const byIndex = await executeAnywhereAction({ action: 'tap', index: 2 }, deps);
  assert.equal(byIndex.ok, false);
  assert.equal(byIndex.error, 'upstream_unreachable');

  // monitorPort 显式 0 时同样不转发。
  const offDeps = makeOfflineDeps('act-monitor-disabled', { monitorPort: 0 });
  const off = await executeAnywhereAction({ action: 'key', key: 'back' }, offDeps);
  assert.equal(off.ok, false);
  assert.equal(off.error, 'upstream_unreachable');

  assert.equal(monitorHits.length, 0, '以上三种都不该打兜底端');
});
/* W37B2-PART2-END */

/* ---------------- 8) write-gate 五道门（与 index.ts 同参数） ---------------- */
function makeReq({ method = 'POST', url = '/api/anywhere/act', headers = {}, body = null } = {}) {
  const chunks = body === null ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')];
  const req = Readable.from(chunks);
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json', host: '127.0.0.1:3210', ...headers };
  return req;
}
function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, h) {
      this.status = status;
      if (h && typeof h === 'object') Object.assign(this.headers, h);
      return this;
    },
    end(b) {
      this.body = b == null ? '' : String(b);
    },
    setHeader() {},
    getHeader() { return undefined; },
  };
}
function runGate(req, handler, reuseRes) {
  const res = reuseRes || makeRes();
  const wrapped = async (c) => {
    if (typeof handler === 'function') await handler(c);
    if (res.status === 0) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, action: c.action }));
    }
  };
  return handleWrite(req, res, {
    pluginId: 'anywhere',
    tokenFamily: 'anywhere',
    allowedActions: ANYWHERE_ACTIONS,
    actionFrom: 'body',
    handler: wrapped,
  }).then(() => res);
}

await test('8.1 门 1 同源：伪造 Origin 403 origin_mismatch', async () => {
  const res = await runGate(makeReq({ headers: { origin: 'http://evil.example' }, body: { action: 'tap', x: 1, y: 1 } }));
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).error, 'origin_mismatch');
});

await test('8.2 门 2 Content-Type：非 JSON 403 content_type', async () => {
  const res = await runGate(makeReq({ headers: { 'content-type': 'text/plain' }, body: { action: 'tap', x: 1, y: 1 } }));
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).error, 'content_type');
});

await test('8.3 门 3 JSON：非法 JSON 400 bad_json', async () => {
  const res = await runGate(makeReq({ body: '{not json' }));
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.body).error, 'bad_json');
});

await test('8.4 门 4 一次性 token：缺 token 403 token_invalid', async () => {
  const res = await runGate(makeReq({ body: { action: 'tap', x: 1, y: 1 } }));
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).error, 'token_invalid');
});

await test('8.5 门 5 动作白名单：未声明动作 400 action_not_allowed', async () => {
  const tok = issueBoundToken('anywhere', 'anywhere').token;
  const res = await runGate(makeReq({ headers: { 'x-tars-token': tok }, body: { action: 'reboot' } }));
  assert.equal(res.status, 400);
  assert.equal(JSON.parse(res.body).error, 'action_not_allowed');
});

await test('8.6 五门全过：handler 收到归一动作并成功回包', async () => {
  const tok = issueBoundToken('anywhere', 'anywhere').token;
  let seen = null;
  const res = await runGate(
    makeReq({ headers: { 'x-tars-token': tok, origin: 'http://127.0.0.1:3210' }, body: { action: 'tap', x: 5, y: 6 } }),
    async ({ action, body, pluginId }) => {
      seen = { action, pluginId, x: body.x, y: body.y };
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(seen, { action: 'tap', pluginId: 'anywhere', x: 5, y: 6 });
});

await test('8.7 一次性 token 第二次使用被拒（单次有效，不重放）', async () => {
  const tok = issueBoundToken('anywhere', 'anywhere').token;
  const first = await runGate(makeReq({ headers: { 'x-tars-token': tok }, body: { action: 'key', key: 'back' } }));
  assert.equal(first.status, 200);
  const second = await runGate(makeReq({ headers: { 'x-tars-token': tok }, body: { action: 'key', key: 'back' } }));
  assert.equal(second.status, 403);
  assert.equal(JSON.parse(second.body).error, 'token_invalid');
});

/* ---------- 9. W44-AT3：AutoX 心跳 / 令牌 / 三重急停 / 五渠道契约 ---------- */
/* W44-AT3-BEGIN */
const agentSrc = read('scripts/android/notify-comm-agent.js');
const agentCode = stripComments(agentSrc);

check(
  '9.1 AutoX 代理严格 ES5：零 const/let/箭头/模板/可选链/展开',
  !/\b(const|let)\s/.test(agentCode)
    && !agentCode.includes('=>')
    && !agentCode.includes('\u0060')
    && !/\?\?|\?\.|\.\.\./.test(agentCode),
  '出现 ES6+ 语法',
);

check(
  '9.2 心跳 5s 写 /sdcard/tars-anywhere/state.json 且字段齐备',
  /var HEARTBEAT_MS = 5000;/.test(agentSrc)
    && /var STATE_FILE = BRAKE_DIR \+ '\/state\.json';/.test(agentSrc)
    && /function writeHeartbeat\(\)/.test(agentSrc)
    && /setInterval\(writeHeartbeat, HEARTBEAT_MS\)/.test(agentSrc)
    && /ok: true,/.test(agentSrc)
    && (/(state\.at = now;|at: Date\.now\(\),)/.test(agentSrc))
    && /mode: 'notify-comm-agent'/.test(agentSrc)
    && /brake: brakeOn/.test(agentSrc)
    && /remoteInputCount: count/.test(agentSrc),
);

check(
  '9.3 令牌走 /sdcard/PhoneAgent/bridge.token + x-console-token，端口可环境变量覆盖',
  /var TOKEN_FILE = '\/sdcard\/PhoneAgent\/bridge\.token';/.test(agentSrc)
    && /'x-console-token'/.test(agentSrc)
    && /TARS_BRIDGE_PORT/.test(agentSrc)
    && /'http:\/\/127\.0\.0\.1:' \+ BRIDGE_PORT/.test(agentSrc),
);

check(
  '9.4 三重急停闭环：音量连按 2s / 悬浮按钮 / API 上报 + brake.flag',
  /var VOLUME_DOUBLE_MS = 2000;/.test(agentSrc)
    && /writeBrake\('volume_key'\)/.test(agentSrc)
    && /writeBrake\('floaty_flag'\)/.test(agentSrc)
    && /postJson\('\/api\/phone\/brake'/.test(agentSrc)
    && /var BRAKE_FLAG = BRAKE_DIR \+ '\/brake\.flag';/.test(agentSrc),
);

check(
  '9.5 未知包名不丢弃：system_notif 入链交给 comm-bridge 去重',
  !agentSrc.includes("channel === 'system_notif' && !COMM_APPS[packageName]) return"),
);

const freedomUrl = pathToFileURL(path.join(ROOT, 'qq-bridge/src/phone-freedom.mjs')).href;
const commUrl = pathToFileURL(path.join(ROOT, 'qq-bridge/src/comm-bridge.mjs')).href;

await test('9.6 full_freedom 日常放行、四类红线硬拦', async () => {
  const m = await import(freedomUrl);
  assert.ok(m.FREEDOM_MODES.includes('full_freedom'));
  assert.equal(m.checkFreedomSafety({ mode: 'full_freedom', action: 'tap', pkg: 'com.tencent.mm', appName: '微信' }).allowed, true);

  const credential = m.checkFreedomSafety({ mode: 'full_freedom', action: 'readfile', path: '/sdcard/PhoneAgent/bridge.token' });
  assert.equal(credential.blocked, true);
  assert.equal(credential.reasonCode, 'credential_exfil');

  const financial = m.checkFreedomSafety({ mode: 'full_freedom', action: 'tap', foregroundPkg: 'com.eg.android.AlipayGphone' });
  assert.equal(financial.blocked, true);
  assert.equal(financial.reasonCode, 'financial_app');

  const sensitive = m.checkFreedomSafety({ mode: 'full_freedom', action: 'text', text: '请输入支付密码' });
  assert.equal(sensitive.blocked, true);
  assert.equal(sensitive.reasonCode, 'sensitive_ui_text');

  const destructive = m.checkFreedomSafety({ mode: 'full_freedom', action: 'command', command: 'pm uninstall com.tencent.mm' });
  assert.equal(destructive.blocked, true);
  assert.equal(destructive.reasonCode, 'destructive_system');
});

await test('9.7 Shizuku 白名单内可用、shell 元字符一律硬拒', async () => {
  const m = await import(freedomUrl);
  assert.equal(m.validateShizukuArgv(['pm', 'list', 'packages']).ok, true);
  assert.equal(m.validateShizukuArgv(['screencap']).ok, true);
  assert.equal(m.validateShizukuArgv(['uiautomator', 'dump']).ok, true);
  const bad = ['pm', 'list', '; reboot'];
  const r = m.validateShizukuArgv(bad);
  assert.equal(r.ok, false);
  assert.equal(r.reasonCode, 'shell_metachar');
  assert.equal(m.validateShizukuArgv(['reboot']).reasonCode, 'command_not_allowlisted');
});

await test('9.8 三重急停来源齐备且音量连按置位/复位可回滚', async () => {
  const m = await import(freedomUrl);
  assert.deepEqual(
    [...m.BRAKE_SOURCES].sort(),
    ['api_cancel_run', 'floaty_flag', 'owner_manual', 'volume_key'].sort(),
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w44-brake-'));
  const brake = m.createEmergencyBrake({ flagPath: path.join(dir, 'brake.flag') });
  assert.equal(brake.handleVolumeKeyEvent({ key: 'volume_down', at: 1000 }).tripped, false);
  assert.equal(brake.handleVolumeKeyEvent({ key: 'volume_down', at: 2000 }).tripped, true);
  assert.equal(brake.isAborted(), true);
  brake.clear('test');
  assert.equal(brake.isAborted(), false);
});

await test('9.9 五渠道齐备、未知包名入 system_notif、出站降级顺序固定、去重生效', async () => {
  const m = await import(commUrl);
  assert.deepEqual([...m.COMM_CHANNELS], ['qq', 'wechat', 'sms', 'phone', 'system_notif']);
  assert.equal(m.channelOfPackage('com.tencent.mm'), 'wechat');
  assert.equal(m.channelOfPackage('com.android.mms'), 'sms');
  assert.equal(m.channelOfPackage('com.android.dialer'), 'phone');
  assert.equal(m.channelOfPackage('com.unknown.pkg'), 'system_notif');
  assert.deepEqual([...m.COMM_ANDROID_BACKEND_ORDER], ['remote_input', 'system_outbox', 'ui_driver']);

  const d = m.createCommDeduper({ now: () => 1000 });
  const evt = m.normalizeInboundCommEvent(
    { channel: 'qq', packageName: 'com.tencent.mobileqq', senderName: '张三', text: '在吗', receivedAt: 900 },
    { now: 1000 },
  );
  assert.equal(d.accept(evt, 1000).accepted, true);
  const again = d.accept(evt, 1001);
  assert.equal(again.accepted, false);
  assert.equal(again.duplicate, true);
});

const runSrc = read('qq-bridge/src/phone-evolve/run.mjs');
check(
  '9.10 0-LLM 回放：全程 llmCalls:0，且每步先过急停前置闸',
  /llmCalls: 0/.test(runSrc)
    && /const aborted = readAbort\(signal\);/.test(runSrc)
    && /if \(aborted\) \{/.test(runSrc)
    && /code: 'aborted'/.test(runSrc),
);
/* W44-AT3-END */

/* ---------------- W45-AT2：bridge 全能力接线静态钉子 ---------------- */
/* 本段只读源码文本做静态校验（不起桥进程，也不碰真机）。判据是「代码里确实有这条能力」， */
/* 不是「跑起来对不对」——运行期验证在 docs/tars-anywhere-v2-runbook.md 的手工清单里。 */
const bridgeSrc = read('qq-bridge/src/bridge.js');
const remoteSrc = read('qq-bridge/src/phone-remote.js');

check(
  '10.1 Shizuku 脱机自截屏：screencap -p 写盘 + PNG 签名剥前缀，不再依赖 cast',
  /PNG_SIGNATURE = Buffer\.from\(\[0x89, 0x50, 0x4e, 0x47/.test(bridgeSrc)
    && /async function shizukuCapturePng\(/.test(bridgeSrc)
    && /'screencap', '-p'|"screencap", "-p"/.test(bridgeSrc)
    && /source: 'shizuku-screencap'/.test(bridgeSrc)
    && /png_signature_missing/.test(bridgeSrc),
);

check(
  '10.2 SM-F731U 不再循环 cast_start：手机模式默认只逐帧截屏',
  /castStartAllowed = phoneMode && cfg\?\.socialV2\?\.phone\?\.castStartOnPhone === true/.test(bridgeSrc)
    && /frameSource: 'shizuku-screencap'/.test(bridgeSrc),
);

check(
  '10.3 bridgeProcedureDriver 双分支各补 longPressIndex / swipeByDirection / pressKey / brief',
  /longPressIndex: \(i, ms\) => remote\.longPressIndex\(i, ms\)/.test(bridgeSrc)
    && /swipeByDirection: \(dir, ms\) => remote\.swipeByDirection\(dir, ms\)/.test(bridgeSrc)
    && /pressKey: \(key\) => remote\.pressKey\(key\)/.test(bridgeSrc)
    && /brief: \(\) => remote\.brief\(\)/.test(bridgeSrc)
    && /longPressIndex: \(i, ms\) => phoneLongPress/.test(bridgeSrc),
);

check(
  '10.4 /api/phone 路由表含 brief 与 text 别名，brief 是只读',
  /const PHONE_ROUTES = new Set\(\['status', 'screenshot', 'dump', 'page-text', 'brief',/.test(bridgeSrc)
    && /'text', 'open-app'\]\)/.test(bridgeSrc)
    && /action === 'brief' \|\| action === 'page-text'/.test(bridgeSrc)
    && /method === 'brief'/.test(bridgeSrc)
    && /action === 'brief'\) result = await phonePageText/.test(bridgeSrc)
    && /action === 'text'\) result = await phoneTypeText/.test(bridgeSrc),
);

check(
  '10.5 phone-remote 导出 pressKey（键名白名单）与 brief（pageText 同源）',
  /async function pressKey\(key\)/.test(remoteSrc)
    && /const KEYS = \['back', 'home', 'recents'\]/.test(remoteSrc)
    && /bad_key/.test(remoteSrc)
    && /async function brief\(\) \{\s*return pageText\(\);/.test(remoteSrc),
);

const mediaProcedures = ['qq.send_album_image', 'qq.send_sticker', 'qq.send_voice', 'qq.reply_latest'];
check(
  '10.6 sendViaAndroid 富媒体不再静默丢弃：按过程名查找/回放，未学给结构化提示',
  /const MEDIA_SEG_PLANS = \[/.test(bridgeSrc)
    && mediaProcedures.every((id) => bridgeSrc.includes(id))
    && /const replayMediaProcedure = async \(plan\) =>/.test(bridgeSrc)
    && /runProcedureById\(library, hit\.id, mediaProcedureDriver\(\)/.test(bridgeSrc)
    && /learned: false/.test(bridgeSrc)
    && /hint: '回放失败/.test(bridgeSrc),
);

{
  const { ensureSeedProcedures } = await import('../qq-bridge/src/phone-evolve/library.mjs');
  const { section, loadBlock } = await import('../tests/source-fixture.mjs');
  const boot = section(bridgeSrc, '// W45：预置过程库', '// 自重更新（2026-11-05）：**listen');
  const entries = [];
  const logs = [];
  const start = seed => loadBlock('', '(async () => { ' + boot + '\n})()', {
    getProcedureLibrary: () => ({
      list: async () => entries,
      saveProcedure: async proc => { entries.push(proc); return { ok: true, version: 1 }; },
    }),
    ensureSeedProcedures: seed, cfg: {}, log: line => logs.push(line),
  });
  await start(ensureSeedProcedures);
  await start(ensureSeedProcedures);
  await start(async () => { throw new Error('missing seed module'); });
  check('10.7 缺失可选种子不影响启动，真实种子只初始化一次',
    entries.length === 6 && new Set(entries.map(x => x.id)).size === 6
      && logs.at(-1).includes('预置过程失败（已忽略，不影响启动）')
      && logs.at(-1).includes('missing seed module'));
}

const promptEndpoints = [
  '/api/phone/dump', '/api/phone/brief', '/api/phone/tap', '/api/phone/long-press',
  '/api/phone/swipe', '/api/phone/text', '/api/phone/open-app', '/api/phone/procedures',
  '/api/phone/procedure-run', '/api/phone/procedure-save',
];
check(
  '10.8 安卓提示词列全 10 个本地 HTTP 入口并写明「先回放、再探路、后沉淀」',
  promptEndpoints.every((p) => bridgeSrc.includes(p))
    && /先查 procedure 列表/.test(bridgeSrc)
    && /没学过或回放失败/.test(bridgeSrc)
    && /procedure-save/.test(bridgeSrc),
);

/* ---------------- 收尾 ---------------- */
if (mockServer) {
  try { mockServer.close(); } catch { /* 关不掉不影响结论 */ }
}
if (monitorServer) {
  try { monitorServer.close(); } catch { /* 关不掉不影响结论 */ }
}
const total = passCount + failures;
console.log('\n结果：' + passCount + '/' + total + ' PASS，' + failures + ' FAIL');
process.exit(failures === 0 ? 0 : 1);
/* W37B2-PART3-END */
