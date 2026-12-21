/**
 * W34-P1-B 单测：Node 24 双端统一底座（平台感知 + 插件双端元数据 + handoff/checkpoint）
 *
 * 覆盖：
 *  1. `layout-touch.css` 进入静态白名单
 *  2. `resolveHostPlatform` 在模拟 Linux PRoot / 显式覆盖下的判定
 *  3. 手机能力桥默认 127.0.0.1:3120
 *  4. 平台探测计划：PC 既有目标不变；Android 识别 :3080 / :3120，PC 专用标 skipped
 *  5. 插件 `platforms` / `capabilities` / `compatibleOnHost` 向后兼容
 *  6. `checkpoint-policy` 6h / 14-5-3 / 校验 / 原子读写 / 坏文件降级
 *  7. GET /api/handoff：并行汇聚、深度脱敏（绝不出现 consoleToken）、桥离线 200 降级
 *  8. POST /api/handoff：五道门（同源/Content-Type/JSON/token/动作）+ 合法 switch 转发
 *
 * 全程只写 os.tmpdir() 夹具；mock bridge 走临时端口，绝不触碰运行中的 :3100 / :3210。
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p1b-dual-'));
const POLICY_FILE = path.join(TMP, 'checkpoint-policy.json');

// 固定本进程宿主为 pc，避免 CI/手机上影响「老插件 100% 兼容」断言；平台函数仍可注入模拟。
process.env.TARS_PLATFORM = 'pc';
process.env.TARS_CHECKPOINT_POLICY_FILE = POLICY_FILE;

const mod = async (rel) => import(pathToFileURL(path.join(REPO, rel)).href);
const C = await mod('server/config.ts');
const P = await mod('server/probe.ts');
const L = await mod('server/plugins/loader.ts');
const CP = await mod('server/data/local/checkpoint-policy.ts');
const H = await mod('server/routes/handoff-ops.ts');
const LW = await mod('qq-bridge/src/lan-workers.mjs');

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
/* 1. 静态白名单                                                       */
/* ------------------------------------------------------------------ */
test('STATIC_ALLOWLIST 放行 layout-touch.css 且保留既有条目', () => {
  assert(C.STATIC_ALLOWLIST.includes('layout-touch.css'), 'layout-touch.css 未加入白名单');
  for (const n of ['index.html', 'styles.css', 'app.js', 'm3.css', 'style-profile.css']) {
    assert(C.STATIC_ALLOWLIST.includes(n), `既有白名单条目丢失：${n}`);
  }
});

/* ------------------------------------------------------------------ */
/* 2. 平台识别                                                         */
/* ------------------------------------------------------------------ */
test('resolveHostPlatform：显式覆盖优先', () => {
  assert(C.resolveHostPlatform({ TARS_PLATFORM: 'android' }, 'win32') === 'android', 'override android 失效');
  assert(C.resolveHostPlatform({ TARS_PLATFORM: 'pc' }, 'linux') === 'pc', 'override pc 应压过 linux 特征');
  assert(C.resolveHostPlatform({ TARS_PLATFORM: ' PC ' }, 'linux') === 'pc', '覆盖值应 trim/大小写不敏感');
});

test('resolveHostPlatform：linux 普通环境判 pc', () => {
  assert(C.resolveHostPlatform({}, 'linux', () => false) === 'pc', '无特征 linux 应为 pc');
  assert(C.resolveHostPlatform({}, 'win32') === 'pc', 'win32 应为 pc');
  assert(C.resolveHostPlatform({}, 'darwin') === 'pc', 'darwin 应为 pc');
});

test('resolveHostPlatform：模拟 Linux PRoot 判 android', () => {
  assert(C.resolveHostPlatform({ ANDROID_ROOT: '/system' }, 'linux', () => false) === 'android', 'ANDROID_ROOT 未识别');
  assert(
    C.resolveHostPlatform({ DSH_GO_RUNTIME_ROOT: '/root/tars' }, 'linux', () => false) === 'android',
    'DSH_GO_RUNTIME_ROOT 未识别',
  );
  assert(C.resolveHostPlatform({ TERMUX_VERSION: '0.118' }, 'linux', () => false) === 'android', 'Termux 特征未识别');
  assert(
    C.resolveHostPlatform({}, 'linux', (p) => p === '/sdcard/tars-anywhere') === 'android',
    '/sdcard/tars-anywhere 特征路径未识别',
  );
});

test('HOST_PLATFORM 快照合法', () => {
  assert(C.HOST_PLATFORM === 'pc' || C.HOST_PLATFORM === 'android', `HOST_PLATFORM 非法：${C.HOST_PLATFORM}`);
  assert(C.HOST_PLATFORM === 'pc', '测试进程已固定 TARS_PLATFORM=pc，快照应为 pc');
});

/* ------------------------------------------------------------------ */
/* 3. 手机能力桥                                                       */
/* ------------------------------------------------------------------ */
test('手机能力桥默认 127.0.0.1:3120', () => {
  const cfg = C.resolvePhoneBridgeConfig({});
  assert(cfg.host === '127.0.0.1' && cfg.port === 3120, `默认配置错误：${JSON.stringify(cfg)}`);
  assert(cfg.source === 'default', '默认来源应为 default');
});
test('手机能力桥 env 覆盖与非法值回退', () => {
  const byPort = C.resolvePhoneBridgeConfig({ TARS_PHONE_BRIDGE_PORT: '4120' });
  assert(byPort.port === 4120 && byPort.source === 'env-port', '端口覆盖失效');
  const byUrl = C.resolvePhoneBridgeConfig({ TARS_PHONE_BRIDGE_URL: 'http://127.0.0.1:5120' });
  assert(byUrl.port === 5120 && byUrl.source === 'env-url', 'URL 覆盖失效');
  const bad = C.resolvePhoneBridgeConfig({ TARS_PHONE_BRIDGE_PORT: '99999', TARS_PHONE_BRIDGE_URL: 'not a url' });
  assert(bad.port === 3120, '非法覆盖应回默认 3120');
});

/* ------------------------------------------------------------------ */
/* 4. 平台探测计划                                                     */
/* ------------------------------------------------------------------ */
test('PC 探测计划与既有 TARGETS 完全一致', () => {
  const plan = P.buildPlatformTargets('pc');
  assert(plan.length === C.TARGETS.length, `PC 目标数漂移：${plan.length} != ${C.TARGETS.length}`);
  assert(plan.every((t) => t.applicable === true), 'PC 端不应有 skipped 目标');
  assert(
    plan.map((t) => t.id).join(',') === C.TARGETS.map((t) => t.id).join(','),
    'PC 目标顺序被改动',
  );
});

test('Android 计划识别 :3080 / :3120，PC 专用标 skipped', () => {
  const plan = P.buildPlatformTargets('android');
  const dsh = plan.find((t) => t.id === 'dsh-web');
  assert(dsh && dsh.port === 3080, `android dsh-web 应落到 3080：${dsh && dsh.port}`);
  const phone = plan.find((t) => t.id === 'dsh-app-phone');
  assert(phone && phone.port === 3120 && phone.applicable, '缺少 :3120 dsh-app-phone');
  const snow = plan.find((t) => t.id === 'snowluma');
  assert(snow && snow.applicable === false && snow.skipReason === 'pc_only', 'PC 专用 snowluma 未标 skipped');
  const box = plan.find((t) => t.id === 'box');
  assert(box && box.shortTimeout === true, '远端 LAN 盒子应走短超时');
});

test('platformOverview 明确标出平台与主端口', () => {
  const pc = P.platformOverview('pc');
  assert(pc.platform === 'pc', 'pc platform 字段错误');
  assert(pc.primaryPorts.bridgeCtrl === 3100 && pc.primaryPorts.phoneBridge === 3120, '主端口字段错误');
  const android = P.platformOverview('android');
  assert(android.platform === 'android' && android.primaryPorts.dshWeb === 3080, 'android 3080 未标明');
});

/* ------------------------------------------------------------------ */
/* 5. 插件双端元数据                                                   */
/* ------------------------------------------------------------------ */
test('platforms 缺省 = 全端通用，非法值只降级不拒载', () => {
  assert(L.normalizePluginPlatforms(undefined).join(',') === 'pc,android', '缺省应为全端');
  assert(L.normalizePluginPlatforms(['android']).join(',') === 'android', '单端声明错误');
  const warns = [];
  const fallback = L.normalizePluginPlatforms('nope', warns);
  assert(fallback.join(',') === 'pc,android', '非法 platforms 应回全端');
  assert(warns.length === 1, '非法 platforms 应记 1 条 warning');
});

test('compatibleOnHost 计算正确', () => {
  assert(L.computeCompatibleOnHost(['pc', 'android'], 'pc') === true, '全端在 pc 应兼容');
  assert(L.computeCompatibleOnHost(['pc', 'android'], 'android') === true, '全端在 android 应兼容');
  assert(L.computeCompatibleOnHost(['android'], 'pc') === false, 'android-only 在 pc 应不兼容');
  assert(L.computeCompatibleOnHost(['android'], 'android') === true, 'android-only 在 android 应兼容');
  assert(L.computeCompatibleOnHost(L.normalizePluginPlatforms(undefined), 'pc') === true, '缺省应在 pc 兼容');
});

test('capabilities 缺省 []，去重且忽略非法条目', () => {
  assert(L.normalizePluginCapabilities(undefined).length === 0, '缺省 capabilities 应为空');
  const caps = L.normalizePluginCapabilities(['tts', ' tts ', 'see', 3, '']);
  assert(caps.join(',') === 'tts,see', `capabilities 规范化错误：${caps.join(',')}`);
});

test('既有插件 100% 向后兼容（不含 _template 共享脚手架）', () => {
  const expected = fs
    .readdirSync(path.join(REPO, 'plugins'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_')).length;
  const loaded = L.loadPlugins();
  assert(expected >= 18, `仓内插件目录少于 18：${expected}`);
  assert(loaded.summary.total === expected, `插件总数漂移：${loaded.summary.total} != ${expected}`);
  for (const r of loaded.items) {
    assert(Array.isArray(r.platforms) && r.platforms.includes('pc') && r.platforms.includes('android'), `${r.id} platforms 未回默认全端`);
    assert(Array.isArray(r.capabilities), `${r.id} capabilities 不是数组`);
    assert(r.compatibleOnHost === true, `${r.id} 在 pc 上 compatibleOnHost 应为 true`);
  }
});

/* ------------------------------------------------------------------ */
/* 6. checkpoint-policy                                                */
/* ------------------------------------------------------------------ */
test('统一策略常量：6h / 14-5-3 / 默认关镜像', () => {
  assert(CP.CHECKPOINT_INTERVAL_HOURS === 6, '周期必须 6h');
  assert(CP.CHECKPOINT_INTERVAL_MS === 6 * 3600 * 1000, '周期毫秒错误');
  assert(CP.DEFAULT_CHECKPOINT_POLICY.retention.cycles === 14, '周期点保留应 14');
  assert(CP.DEFAULT_CHECKPOINT_POLICY.retention.preHandoff === 5, 'pre-handoff 应 5');
  assert(CP.DEFAULT_CHECKPOINT_POLICY.retention.full === 3, 'full 应 3');
  assert(CP.DEFAULT_CHECKPOINT_POLICY.dirtyHashDedupe === true, '脏哈希去重默认应开');
  assert(CP.DEFAULT_CHECKPOINT_POLICY.mirrorEnabled === false, '镜像默认应关');
});

test('validateCheckpointPolicy 硬约束', () => {
  const ok = CP.validateCheckpointPolicy({ ...CP.DEFAULT_CHECKPOINT_POLICY, mirrorEnabled: true });
  assert(ok.ok === true, '合法策略被拒');
  assert(CP.validateCheckpointPolicy({ ...CP.DEFAULT_CHECKPOINT_POLICY, intervalHours: 12 }).ok === false, '12h 应被拒');
  assert(CP.validateCheckpointPolicy({ ...CP.DEFAULT_CHECKPOINT_POLICY, intervalMs: 1000 }).ok === false, '错 intervalMs 应被拒');
  assert(
    CP.validateCheckpointPolicy({ ...CP.DEFAULT_CHECKPOINT_POLICY, retention: { cycles: 15, preHandoff: 5, full: 3 } }).ok === false,
    'cycles 超上限应被拒',
  );
  assert(
    CP.validateCheckpointPolicy({ ...CP.DEFAULT_CHECKPOINT_POLICY, retention: { cycles: 14, preHandoff: 6, full: 3 } }).ok === false,
    'preHandoff 超上限应被拒',
  );
  assert(CP.validateCheckpointPolicy(null).ok === false, 'null 应被拒');
  assert(CP.validateCheckpointPolicy({ ...CP.DEFAULT_CHECKPOINT_POLICY, mirrorEnabled: 'yes' }).ok === false, '非布尔镜像开关应被拒');
});

test('mergeCheckpointPolicy 局部覆盖', () => {
  const merged = CP.mergeCheckpointPolicy({ mirrorEnabled: true });
  assert(merged.ok && merged.policy.mirrorEnabled === true, '镜像开关合并失败');
  assert(merged.policy.retention.cycles === 14, '合并不应丢默认保留数');
});

test('策略读写：缺失回默认 / 原子写 / 读回 / 坏文件降级', () => {
  const env = { TARS_CHECKPOINT_POLICY_FILE: path.join(TMP, 'nested', 'policy.json') };
  const missing = CP.readCheckpointPolicy(env);
  assert(missing.ok && missing.source === 'default', '缺失文件应回默认');

  const written = CP.writeCheckpointPolicy({ ...CP.DEFAULT_CHECKPOINT_POLICY, mirrorEnabled: true }, env);
  assert(written.ok === true, `写入失败：${written.error}`);
  const readBack = CP.readCheckpointPolicy(env);
  assert(readBack.ok && readBack.source === 'file', '写入后应读回 file 来源');
  assert(readBack.policy.mirrorEnabled === true, '镜像开关未落盘');

  const badWrite = CP.writeCheckpointPolicy({ ...CP.DEFAULT_CHECKPOINT_POLICY, intervalHours: 12 }, env);
  assert(badWrite.ok === false, '非法策略不应写盘');

  fs.writeFileSync(env.TARS_CHECKPOINT_POLICY_FILE, '{ broken json', 'utf8');
  const fallback = CP.readCheckpointPolicy(env);
  assert(fallback.ok === false && fallback.source === 'fallback', '坏 JSON 应降级 fallback');
  assert(fallback.policy.intervalHours === 6, '降级策略应回统一默认');
});

/* ------------------------------------------------------------------ */
/* 7/8. 临时 server + mock bridge                                      */
/* ------------------------------------------------------------------ */
function jsonReply(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const bridgeCalls = [];
const mockBridge = http.createServer(async (req, res) => {
  const text = await readBody(req);
  bridgeCalls.push({ method: req.method, url: req.url, headers: req.headers, body: text });
  const url = req.url || '';
  if (req.method === 'GET' && url === '/api/handoff/status') {
    jsonReply(res, 200, {
      ok: true,
      selfId: 'pc-test-3100',
      platform: 'pc',
      role: 'active',
      holder: 'pc-test-3100',
      lastHandoff: null,
      orphaned: false,
      consoleToken: 'BRIDGE-SECRET-CONSOLE-TOKEN',
      nested: { accessToken: 'NESTED-SECRET', safe: 'kept' },
    });
    return;
  }
  if (req.method === 'GET' && url === '/api/checkpoints') {
    jsonReply(res, 200, { ok: true, items: [{ id: 'snap-1', tier: 'full', sha256: 'abc', apiKey: 'CHECKPOINT-SECRET' }] });
    return;
  }
  if (req.method === 'GET' && url === '/api/lan-workers') {
    jsonReply(res, 200, { ok: true, workers: [{ id: 'lmc-vlm', online: true, latencyMs: 12 }] });
    return;
  }
  if (req.method === 'POST' && url === '/api/handoff/switch') {
    const parsed = JSON.parse(text || '{}');
    jsonReply(res, 200, { ok: true, switched: true, to: parsed.targetId, confirm: parsed.confirm });
    return;
  }
  if (req.method === 'POST' && url === '/api/checkpoints/run') {
    jsonReply(res, 200, { ok: true, checkpoint: 'snap-test' });
    return;
  }
  jsonReply(res, 404, { ok: false, error: 'mock_not_found', url });
});

const mockPort = await new Promise((resolve) => {
  mockBridge.listen(0, '127.0.0.1', () => resolve(mockBridge.address().port));
});

const DEPS = {
  env: { TARS_CHECKPOINT_POLICY_FILE: path.join(TMP, 'server-policy.json') },
  hostPlatform: 'pc',
  bridgeBase: `http://127.0.0.1:${mockPort}`,
  consoleToken: 'test-console-token',
  getTimeoutMs: 1200,
  postTimeoutMs: 2000,
};

const testServer = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.pathname === '/api/tokens') {
    void H.handleTokenIssueDual(req, res);
    return;
  }
  if (u.pathname === '/api/handoff') {
    if (req.method === 'POST') {
      void H.handleHandoffPost(req, res, DEPS);
      return;
    }
    void H.handleHandoffGet(req, res, DEPS);
    return;
  }
  jsonReply(res, 404, { ok: false, error: 'not_found' });
});

const serverPort = await new Promise((resolve) => {
  testServer.listen(0, '127.0.0.1', () => resolve(testServer.address().port));
});

function request(method, pathname, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(body, 'utf8');
    const h = { ...headers };
    if (payload) h['content-length'] = String(payload.length);
    const req = http.request(
      { host: '127.0.0.1', port: serverPort, path: pathname, method, headers: h, timeout: 5000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* 非 JSON 留 null */
          }
          resolve({ status: res.statusCode, text, json });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('test client timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/* ---------------- GET 在线：汇聚 + 脱敏 ---------------- */
await testAsync('GET /api/handoff 在线汇聚三份数据并带平台/策略', async () => {
  const r = await request('GET', '/api/handoff');
  assert(r.status === 200, `状态码应 200，实际 ${r.status}`);
  assert(r.json.ok === true, '在线时应 ok:true');
  assert(r.json.hostPlatform === 'pc', 'hostPlatform 错误');
  assert(r.json.status && r.json.status.selfId === 'pc-test-3100', '桥 status 未汇聚');
  assert(r.json.checkpoints && r.json.checkpoints.items.length === 1, 'checkpoints 未汇聚');
  assert(r.json.lanWorkers && r.json.lanWorkers.workers.length === 1, 'lanWorkers 未汇聚');
  assert(r.json.checkpointPolicy && r.json.checkpointPolicy.intervalHours === 6, 'checkpointPolicy 未附带');
});

await testAsync('GET /api/handoff 深度脱敏：无 consoleToken / apiKey / token 值', async () => {
  const r = await request('GET', '/api/handoff');
  const text = JSON.stringify(r.json);
  assert(!text.includes('BRIDGE-SECRET-CONSOLE-TOKEN'), '泄漏 consoleToken 值');
  assert(!text.includes('NESTED-SECRET'), '泄漏嵌套 token 值');
  assert(!text.includes('CHECKPOINT-SECRET'), '泄漏存档点敏感值');
  assert(!/consoleToken/i.test(text), '响应仍出现 consoleToken 键');
  assert(!/"apiKey"/.test(text), '响应仍出现 apiKey 键');
  assert(r.json.status.nested && r.json.status.nested.safe === 'kept', '非敏感字段不应被误删');
});

/* ---------------- W44 · 局域网重算力卸荷（buildLanWorkersForPeer + computeSplit） ---------------- */

await testAsync('W44-1 buildLanWorkersForPeer：私网 IPv4 / *.local 放行并生成 8 条可探活登记', () => {
  for (const host of ['192.168.3.81', '10.0.0.5', '172.20.1.9', '127.0.0.1', 'phone.local']) {
    const r = LW.buildLanWorkersForPeer(host);
    assert(r.ok === true, `host ${host} 应放行：${JSON.stringify(r)}`);
    assert(r.host === host.toLowerCase(), `host 应小写归一：${r.host}`);
    assert(r.workers.length === 8, `应展开 8 条登记，实际 ${r.workers.length}`);
    assert(r.workers.every((w) => w.url.startsWith(`http://${host.toLowerCase()}:`)), '登记 url 未指向给定主机');
    const ids = new Set(r.workers.map((w) => w.id));
    for (const id of ['lmc-vlm', 'tts', 'standalone-llm-8090', 'standalone-llm-8084', 'standalone-llm-8085', 'pc-onebot', 'see-peer', 'mirror-backup']) {
      assert(ids.has(id), `缺登记项 ${id}`);
    }
    assert(r.workers.every((w) => w.timeoutMs <= 1500), '探测预算必须夹在 1500ms 内');
  }
  assert(LW.DEFAULT_LAN_WORKERS.length === 5, '默认 5 项必须保持不变（桥侧契约）');
  assert(LW.HEAVY_COMPUTE_CATALOG.length === 8, '重算力目录应为 8 条');
  const partial = LW.buildLanWorkersForPeer('192.168.3.81', { ports: [8090, 8084] });
  assert(partial.workers.length === 2, 'ports 裁剪应生效');
});

await testAsync('W44-2 buildLanWorkersForPeer：公网 / 普通域名 / 异常字符一律拒且不抛', () => {
  for (const host of ['8.8.8.8', '1.2.3.4', 'example.com', 'localhost', '999.1.1.1', '172.32.1.1', '192.168.1.1/24', '192.168.1.1;rm -rf /', 'evil.local/../x', '']) {
    let r;
    try {
      r = LW.buildLanWorkersForPeer(host);
    } catch (e) {
      throw new Error(`buildLanWorkersForPeer 不应抛：${JSON.stringify(host)} → ${e}`);
    }
    assert(r.ok === false && r.error === 'invalid_host', `host ${JSON.stringify(host)} 应拒：${JSON.stringify(r)}`);
    assert(Array.isArray(r.workers) && r.workers.length === 0, '拒绝时不得返回 workers');
  }
});

await testAsync('W44-3 GET /api/handoff 带 computeSplit 与 detectedPcLanHosts，且不漏令牌', async () => {
  const r = await request('GET', '/api/handoff');
  assert(r.status === 200, `状态码应 200，实际 ${r.status}`);
  const cs = r.json.computeSplit;
  assert(cs && Array.isArray(cs.phoneLocal) && cs.phoneLocal.length === 4, '手机本地能力清单应为 4 项');
  assert(cs.phoneLocal.every((i) => i.scope === 'phone-local' && /^http:\/\/127\.0\.0\.1:\d+$/.test(i.urlHint)), '手机本地项必须回环');
  assert(['3120', '3100', '3210', '3080'].every((p) => cs.phoneLocal.some((i) => i.port === Number(p))), '手机本地端口不全');
  assert(Array.isArray(cs.pcLanSupply) && cs.pcLanSupply.length === 8, 'PC 局域网供给应为 8 条');
  assert(cs.pcLanSupply.every((i) => i.scope === 'pc-lan' && /^http:\/\/\S+:\d+$/.test(i.urlHint)), 'PC 供给项应带 url 提示');
  const lmc = cs.pcLanSupply.find((i) => i.id === 'lmc-vlm');
  assert(lmc && lmc.online === true, '桥回包里的 lmc-vlm 应被标注在线');
  assert(Array.isArray(r.json.detectedPcLanHosts), 'detectedPcLanHosts 必须是数组');
  assert(r.json.detectedPcLanHosts.every((h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h.address) && typeof h.iface === 'string'), '只列私网 IPv4 与网卡名');
  assert(!/consoleToken|apiKey|secret/i.test(JSON.stringify(cs)), 'computeSplit 不得出现敏感键');
});

/* ---------------- /api/tokens 核心 handoff 分支 ---------------- */
async function issueHandoffToken(action = 'handoff') {
  return request('POST', '/api/tokens', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pluginId: 'handoff', action }),
  });
}

await testAsync('/api/tokens 为 handoff 签发一次性 token（不要求 plugins/handoff 目录）', async () => {
  const r = await issueHandoffToken('handoff');
  assert(r.status === 200, `handoff 签发应 200，实际 ${r.status} ${r.text}`);
  assert(r.json.ok === true && typeof r.json.token === 'string' && r.json.token.length >= 16, 'token 未签发');
  assert(r.json.pluginId === 'handoff' && r.json.family === 'handoff', 'token 绑定口径错误');
  const byAction = await issueHandoffToken('switch');
  assert(byAction.status === 200, `按动作名签发应 200：${byAction.status} ${byAction.text}`);
});

await testAsync('/api/tokens handoff 非法 action → 400 action_not_declared', async () => {
  const r = await issueHandoffToken('nuke');
  assert(r.status === 400 && r.json.error === 'action_not_declared', `实际 ${r.status} ${r.text}`);
});

/* ---------------- POST 五道门 ---------------- */
await testAsync('POST 门 1：异源 Origin → 403 origin_mismatch', async () => {
  const r = await request('POST', '/api/handoff', {
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ action: 'switch', confirm: true }),
  });
  assert(r.status === 403 && r.json.error === 'origin_mismatch', `实际 ${r.status} ${r.text}`);
});

await testAsync('POST 门 2：非 JSON Content-Type → 403 content_type', async () => {
  const r = await request('POST', '/api/handoff', {
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  });
  assert(r.status === 403 && r.json.error === 'content_type', `实际 ${r.status} ${r.text}`);
});

await testAsync('POST 门 3：非法 JSON → 400 bad_json', async () => {
  const r = await request('POST', '/api/handoff', {
    headers: { 'content-type': 'application/json' },
    body: '{ not json',
  });
  assert(r.status === 400 && r.json.error === 'bad_json', `实际 ${r.status} ${r.text}`);
});

await testAsync('POST 门 4：缺一次性 token → 403 token_invalid', async () => {
  const r = await request('POST', '/api/handoff', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'switch', confirm: true }),
  });
  assert(r.status === 403 && r.json.error === 'token_invalid', `实际 ${r.status} ${r.text}`);
});

await testAsync('POST 门 5：非法 action → 400 action_not_allowed', async () => {
  const issued = await issueHandoffToken('handoff');
  assert(issued.status === 200 && issued.json.token, '前置 token 签发失败');
  const r = await request('POST', '/api/handoff', {
    headers: { 'content-type': 'application/json', 'x-tars-token': issued.json.token },
    body: JSON.stringify({ action: 'nuke', confirm: true }),
  });
  assert(r.status === 400 && r.json.error === 'action_not_allowed', `实际 ${r.status} ${r.text}`);
});

let usedToken = null;
await testAsync('POST 放行合法 switch + confirm:true，并带 x-console-token / x-vivian-csrf', async () => {
  const issued = await issueHandoffToken('handoff');
  assert(issued.status === 200 && issued.json.token, '前置 token 签发失败');
  usedToken = issued.json.token;
  const r = await request('POST', '/api/handoff', {
    headers: { 'content-type': 'application/json', 'x-tars-token': usedToken },
    body: JSON.stringify({ action: 'switch', targetId: 'android-test', targetUrl: 'http://127.0.0.1:3210', confirm: true }),
  });
  assert(r.status === 200, `合法 switch 应 200，实际 ${r.status} ${r.text}`);
  assert(r.json.ok === true && r.json.action === 'switch', '回包动作错误');
  assert(r.json.bridge && r.json.bridge.switched === true, '桥侧回执未透传');

  const call = [...bridgeCalls].reverse().find((c) => c.method === 'POST' && c.url === '/api/handoff/switch');
  assert(call, 'mock bridge 未收到 switch 转发');
  assert(call.headers['x-console-token'] === 'test-console-token', '未携带服务端 console token');
  assert(call.headers['x-vivian-csrf'] === '1', '未携带 x-vivian-csrf: 1');
  const forwarded = JSON.parse(call.body || '{}');
  assert(forwarded.targetId === 'android-test' && forwarded.confirm === true, '请求体未正确转发');
  assert(forwarded.action === undefined, 'action 不应透传给桥端点');
});

await testAsync('一次性 token 复用 → 403 token_invalid', async () => {
  assert(usedToken, '前置测试未拿到 token');
  const r = await request('POST', '/api/handoff', {
    headers: { 'content-type': 'application/json', 'x-tars-token': usedToken },
    body: JSON.stringify({ action: 'switch', confirm: true }),
  });
  assert(r.status === 403 && r.json.error === 'token_invalid', `复用 token 应被拒：${r.status} ${r.text}`);
});

/* ---------------- GET 离线降级 ---------------- */
await testAsync('GET /api/handoff 桥离线 → 200 bridge_unavailable（不 500）', async () => {
  await new Promise((resolve) => mockBridge.close(resolve));
  const r = await request('GET', '/api/handoff');
  assert(r.status === 200, `离线也应 200，实际 ${r.status}`);
  assert(r.json.ok === false && r.json.error === 'bridge_unavailable', `离线错误码错误：${r.text}`);
  assert(r.json.hostPlatform === 'pc', '离线仍应带 hostPlatform');
  assert(r.json.checkpointPolicy && r.json.checkpointPolicy.intervalHours === 6, '离线仍应带 checkpointPolicy');
  assert(!/consoleToken/i.test(r.text), '离线响应不应出现 consoleToken');
});

/* ------------------------------------------------------------------ */
/* 收尾                                                                */
/* ------------------------------------------------------------------ */
await new Promise((resolve) => testServer.close(resolve));
fs.rmSync(TMP, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
console.log(`\n[test-p1-dual-platform] ${results.length - failed.length}/${results.length} PASS`);
for (const r of results) {
  if (r.ok) console.log(`PASS · ${r.name}`);
  else console.log(`FAIL · ${r.name} · ${r.err}`);
}
if (failed.length > 0) {
  console.error(`\n${failed.length} 项 FAIL`);
  process.exit(1);
}
console.log('\n全部 PASS');
