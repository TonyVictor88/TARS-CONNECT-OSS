// W17-LP-TARS-PLUGIN 回归（卡 261123100815-f07c / 线 L-261123-E898）
//
// 钉住七件事：
//   ① POST 参数白名单与区间（normalizeLowPowerPatch 纯函数）：baseURL 一律拒、越界拒、未知键拒；
//   ② model='auto' 的本机解析（resolveModelChoice）：多模型优先 LMC CHAT，其次 activeModel；
//   ③ GET 全离线兜底：固定离线结构、绝不抛 500；
//   ④ 桥在线路径：bridgeOnline=true、notes 脱敏（非法 scope 丢弃）、stats 只透五个计数；
//   ⑤ 本地落盘兜底（saveLowPowerConfig）：tmp config.json 上验证备份 + 原子写 + 读回 + baseURL 固定；
//   ⑥ HTTP 门链：无 token 403；带会话签发的一次性 token 走通「桥透传」与「本地兜底」两条路径；
//   ⑦ 插件元数据：manifest 与 pageMeta 一致、register 注册 GET /api/low-power（readOnly）。
//
// 夹具纪律：不写生产配置（落盘全部指向 os.tmpdir() 里的临时 config.json）；
// 不启动 3210/3100；桥与 LMC 全部用桩；不碰 qq-bridge/ 与 server 的其它模块。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  AWARENESS_DEGRADED,
  asLmcCircuitState,
  getLowPower,
  isAcceptableModelName,
  normalizeAwarenessState,
  normalizeHeartbeatIntervalMs,
  normalizeLowPowerPatch,
  offlineAwareness,
  offlineSnapshot,
  probeAwareness,
  proxyAwarenessGear,
  proxyLowPowerPost,
  resolveModelChoice,
  sanitizeNotes,
  saveLowPowerConfig,
  normalizeStats,
  LOW_POWER_DEFAULTS,
  LOW_POWER_NUM_RANGES,
  LOW_POWER_CACHE_MS,
  LMC_OFFLINE_BACKOFF_MS,
  invalidateLowPowerCache,
  lowPowerCacheStats,
  resetLowPowerRuntimeState,
} from '../server/data/local/low-power.ts';
import { extractAwarenessIntent, handleLowPowerLifecycle, handleLowPowerPost } from '../server/routes/low-power-ops.ts';
import { probeLowPowerLiveness } from '../server/routes/system-ops.ts';
import { issueBoundToken, buildServiceDecl } from '../server/plugins/runtime.ts';
import lowPowerPlugin, { pageMeta, service } from '../plugins/low-power/index.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
let failures = 0;
let passes = 0;

async function test(name, run) {
  try {
    await run();
    passes += 1;
    console.log('PASS', name);
  } catch (error) {
    failures += 1;
    console.error('FAIL', name, '—', error?.stack ?? error);
  }
}

/* ---------------- 夹具 ---------------- */

function makeReq({ method = 'POST', url = '/api/low-power', headers = {}, body = null } = {}) {
  const chunks = body === null ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
  const req = Readable.from(chunks);
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json', ...headers };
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
    getHeader() {
      return undefined;
    },
  };
}

function tmpConfigPath(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w17-lp-' + tag + '-'));
  return { dir, file: path.join(dir, 'config.json') };
}

const BASE_CONFIG = {
  consolePort: 3210,
  socialV2: {
    enabled: true,
    mood: { judge: { enabled: true, shadow: false } },
    lowPower: { mode: 'subtick', model: 'auto', standbyIntervalMs: 600000, baseURL: 'http://127.0.0.1:8080/v1' },
  },
};

const OFFLINE_LMC = { online: false, detectedModels: [], activeModel: null, error: 'lmc_unreachable:refused' };
const ONLINE_LMC = { online: true, detectedModels: ['LMC-A', 'LMC CHAT'], activeModel: 'LMC-A', error: null };

/* ---------------- 纯函数层 ---------------- */

await test('W17-LP-1 POST 白名单：baseURL/未知键/越界/类型错全部拒', () => {
  const ok = normalizeLowPowerPatch({ mode: 'vrr', highIntervalMs: 30000, triggerNow: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.patch.mode, 'vrr');
  assert.equal(ok.patch.highIntervalMs, 30000);
  assert.equal(ok.patch.triggerNow, true);

  assert.deepEqual(normalizeLowPowerPatch({ baseURL: 'http://8.8.8.8/v1' }), { ok: false, error: 'invalid_field', field: 'baseURL' });
  assert.deepEqual(normalizeLowPowerPatch({ mode: 'off', evil: 1 }), { ok: false, error: 'invalid_field', field: 'evil' });
  assert.deepEqual(normalizeLowPowerPatch({ mode: 'turbo' }), { ok: false, error: 'invalid_value', field: 'mode' });
  assert.deepEqual(normalizeLowPowerPatch({ highIntervalMs: 999 }), { ok: false, error: 'invalid_value', field: 'highIntervalMs' });
  assert.deepEqual(normalizeLowPowerPatch({ standbyIntervalMs: 99999999 }), { ok: false, error: 'invalid_value', field: 'standbyIntervalMs' });
  assert.deepEqual(normalizeLowPowerPatch({ triggerNow: 'yes' }), { ok: false, error: 'invalid_value', field: 'triggerNow' });
  assert.deepEqual(normalizeLowPowerPatch({}), { ok: false, error: 'invalid_field', field: 'body' });
  assert.deepEqual(normalizeLowPowerPatch(null), { ok: false, error: 'invalid_field', field: 'body' });
  // model 允许 'auto' 与本地模型名，拒绝带协议/斜杠的地址形态
  assert.equal(normalizeLowPowerPatch({ model: 'auto' }).ok, true);
  assert.equal(normalizeLowPowerPatch({ model: 'LMC CHAT' }).ok, true);
  assert.deepEqual(normalizeLowPowerPatch({ model: 'https://api.openai.com' }), { ok: false, error: 'invalid_value', field: 'model' });
});

await test('W17-LP-2 model=auto 解析：优先 LMC CHAT，其次 activeModel，最后回落默认', () => {
  assert.equal(resolveModelChoice({ requested: 'auto', detectedModels: ['LMC-A', 'LMC CHAT'], activeModel: 'LMC-A' }).effective, 'LMC CHAT');
  assert.equal(resolveModelChoice({ requested: 'auto', detectedModels: ['LMC-A'], activeModel: 'LMC-A' }).effective, 'LMC-A');
  assert.equal(resolveModelChoice({ requested: 'auto', detectedModels: [], activeModel: null }).effective, 'LMC CHAT');
  assert.equal(resolveModelChoice({ requested: 'LMC-A', detectedModels: ['LMC CHAT'] }).effective, 'LMC-A');
  assert.equal(resolveModelChoice({}).requested, 'auto');
  assert.equal(resolveModelChoice({}).source, 'auto:default');

  assert.equal(isAcceptableModelName('auto'), true);
  assert.equal(isAcceptableModelName('LMC CHAT'), true);
  assert.equal(isAcceptableModelName('a/b'), false);
  assert.equal(isAcceptableModelName('http://x'), false);
  assert.equal(isAcceptableModelName(''), false);
});

await test('W17-LP-3 notes 脱敏 + stats 归一：非法 scope 丢弃、只留六个计数', () => {
  const notes = sanitizeNotes([
    { at: 1, scope: 'private:123', saw: '私聊原句', note: 'n' },
    { at: 2, scope: 'group:456789', saw: 's', feeling: 'f', note: '应该保持安静', tier: 'high' },
    { at: 3, scope: 'owner_private', saw: 's3', note: 'n3', tier: 'night' },
    { at: 4, scope: '', saw: 'x', note: 'y' },
  ]);
  assert.equal(notes.length, 2);
  assert.equal(notes[0].scope, 'group:456789');
  assert.equal(notes[1].scope, 'owner_private');
  assert.ok(!JSON.stringify(notes).includes('private:123'), '不允许把会话 key 透出到前端');

  const stats = normalizeStats({ ticks: 7, gateSkipped: 3.4, heartbeats: 2.6, llmCalls: -1, softWakes: 2, errors: 1, evil: 99 });
  assert.deepEqual(Object.keys(stats).sort(), ['errors', 'gateSkipped', 'heartbeats', 'llmCalls', 'softWakes', 'ticks']);
  assert.equal(stats.ticks, 7);
  assert.equal(stats.gateSkipped, 3);
  assert.equal(stats.heartbeats, 3, '心跳计数同样四舍五入归一');
  assert.equal(stats.llmCalls, 0);
  assert.equal(stats.evil, undefined);

  // W31 心跳计数：缺省 0、负数截断 0、非数字回落 0、小数四舍五入。
  assert.equal(normalizeStats(null).heartbeats, 0);
  assert.equal(normalizeStats({}).heartbeats, 0);
  assert.equal(normalizeStats({ heartbeats: -5 }).heartbeats, 0);
  assert.equal(normalizeStats({ heartbeats: 'abc' }).heartbeats, 0);
  assert.equal(normalizeStats({ heartbeats: 1.6 }).heartbeats, 2);
});

/* ---------------- 数据层 ---------------- */

await test('W17-LP-4 GET 全离线：固定兜底结构，绝不抛 500', async () => {
  const snapshot = await getLowPower({
    probeBridge: async () => false,
    probeLmc: async () => OFFLINE_LMC,
    readConfig: () => ({ mode: 'subtick', model: 'auto', standbyIntervalMs: 600000 }),
  });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.bridgeOnline, false);
  assert.equal(snapshot.lmcOnline, false);
  assert.equal(snapshot.mechanicalFallback, true);
  assert.equal(snapshot.tier, 'offline');
  assert.equal(snapshot.mode, 'subtick');
  assert.equal(snapshot.model, 'auto');
  assert.deepEqual(snapshot.detectedModels, []);
  assert.equal(snapshot.activeModel, null);
  assert.deepEqual(snapshot.notes, []);
  assert.match(String(snapshot.baseURL), /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  for (const k of ['ticks', 'gateSkipped', 'heartbeats', 'llmCalls', 'softWakes', 'errors']) {
    assert.equal(snapshot.stats[k], 0);
  }
  assert.equal(Array.isArray(snapshot.warnings) && snapshot.warnings.length > 0, true);
});

await test('W17-LP-5 GET 桥在监听但接口失败：同样降级，不冒泡', async () => {
  const snapshot = await getLowPower({
    probeBridge: async () => true,
    probeLmc: async () => ONLINE_LMC,
    readConfig: () => ({ mode: 'vrr', model: 'auto' }),
    fetchBridgeStatus: async () => {
      throw new Error('HTTP 404');
    },
  });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.bridgeOnline, false);
  assert.equal(snapshot.lmcOnline, true);
  assert.match(String(snapshot.bridgeError), /bridge_api/);
});

await test('W17-LP-6 GET 桥在线：状态透出干净（notes 脱敏 / stats 归一 / auto→LMC CHAT）', async () => {
  const snapshot = await getLowPower({
    probeBridge: async () => true,
    probeLmc: async () => ONLINE_LMC,
    readConfig: () => ({ mode: 'vrr', model: 'auto', standbyIntervalMs: 600000 }),
    fetchBridgeStatus: async () => ({
      ok: true,
      mode: 'vrr',
      tier: 'high',
      refreshIntervalMs: 60000,
      heartbeatIntervalMs: 1800000,
      lastTickAt: 1700000000000,
      lastLlmAt: 1700000001000,
      lastError: '',
      stats: { ticks: 5, gateSkipped: 3, heartbeats: 4, llmCalls: 2, softWakes: 1, errors: 0, secret: 1 },
      notes: [
        { at: 11, scope: 'private:123', saw: '原文', note: 'x' },
        { at: 12, scope: 'owner_private', saw: '私聊安静', feeling: '平稳', note: '保持安静', tier: 'high' },
      ],
    }),
  });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.bridgeOnline, true);
  assert.equal(snapshot.mode, 'vrr');
  assert.equal(snapshot.tier, 'high');
  assert.equal(snapshot.refreshIntervalMs, 60000);
  assert.equal(snapshot.heartbeatIntervalMs, 1800000);
  assert.equal(snapshot.model, 'auto');
  assert.equal(snapshot.resolvedModel, 'LMC CHAT');
  assert.equal(snapshot.notes.length, 1);
  assert.equal(snapshot.notes[0].scope, 'owner_private');
  assert.equal(snapshot.stats.secret, undefined);
  assert.equal(snapshot.stats.heartbeats, 4);
  assert.equal(snapshot.stats.llmCalls, 2);
  assert.equal(snapshot.bridgeError, null);
});

/* ---------------- W31：时间感知 / 心跳承接 ---------------- */

await test('W31-LP-19 心跳间隔白名单：60000..14400000，坏值回落默认且原有区间不坏', () => {
  const ok = normalizeLowPowerPatch({ heartbeatIntervalMs: 2700000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.patch.heartbeatIntervalMs, 2700000);
  assert.equal(normalizeLowPowerPatch({ heartbeatIntervalMs: 60000 }).ok, true, '下界内可写');
  assert.equal(normalizeLowPowerPatch({ heartbeatIntervalMs: 14400000 }).ok, true, '上界内可写');
  assert.deepEqual(normalizeLowPowerPatch({ heartbeatIntervalMs: 59999 }), { ok: false, error: 'invalid_value', field: 'heartbeatIntervalMs' });
  assert.deepEqual(normalizeLowPowerPatch({ heartbeatIntervalMs: 14400001 }), { ok: false, error: 'invalid_value', field: 'heartbeatIntervalMs' });
  assert.deepEqual(normalizeLowPowerPatch({ heartbeatIntervalMs: 'soon' }), { ok: false, error: 'invalid_value', field: 'heartbeatIntervalMs' });

  // 默认 45 分钟（W31-1 桥侧同口径）；缺省 / 坏值 / 越界一律回落默认。
  assert.equal(LOW_POWER_DEFAULTS.heartbeatIntervalMs, 2700000);
  assert.equal(normalizeHeartbeatIntervalMs(undefined), 2700000);
  assert.equal(normalizeHeartbeatIntervalMs('bad'), 2700000);
  assert.equal(normalizeHeartbeatIntervalMs(999), 2700000);
  assert.equal(normalizeHeartbeatIntervalMs(14400001), 2700000);
  assert.equal(normalizeHeartbeatIntervalMs(3600000), 3600000);

  // 原有四个数值区间原样保留（既有严格校验单测不受影响）。
  assert.deepEqual(LOW_POWER_NUM_RANGES.highIntervalMs, [15000, 600000]);
  assert.deepEqual(LOW_POWER_NUM_RANGES.standbyIntervalMs, [60000, 3600000]);
  assert.deepEqual(LOW_POWER_NUM_RANGES.nightIntervalMs, [300000, 7200000]);
  assert.deepEqual(LOW_POWER_NUM_RANGES.softWakeCooldownMs, [60000, 7200000]);
  assert.deepEqual(LOW_POWER_NUM_RANGES.heartbeatIntervalMs, [60000, 14400000]);
});

await test('W31-LP-20 GET 心跳间隔与心跳计数兼容透传：桥新版优先，老桥/坏值回 config 或默认', async () => {
  const viaBridge = await getLowPower({
    probeBridge: async () => true,
    probeLmc: async () => ONLINE_LMC,
    readConfig: () => ({ mode: 'vrr', model: 'auto', heartbeatIntervalMs: 3600000 }),
    fetchBridgeStatus: async () => ({
      ok: true,
      mode: 'vrr',
      heartbeatIntervalMs: 1800000,
      stats: { ticks: 1, heartbeats: 2 },
      notes: [],
    }),
  });
  assert.equal(viaBridge.heartbeatIntervalMs, 1800000, '桥新版合法值优先透出');
  assert.equal(viaBridge.stats.heartbeats, 2);

  const badBridge = await getLowPower({
    probeBridge: async () => true,
    probeLmc: async () => ONLINE_LMC,
    readConfig: () => ({ mode: 'vrr', heartbeatIntervalMs: 3600000 }),
    fetchBridgeStatus: async () => ({ ok: true, mode: 'vrr', heartbeatIntervalMs: 999, notes: [] }),
  });
  assert.equal(badBridge.heartbeatIntervalMs, 3600000, '桥坏值回落到 config.json 的合法值');

  const offline = await getLowPower({
    probeBridge: async () => false,
    probeLmc: async () => OFFLINE_LMC,
    readConfig: () => ({ mode: 'subtick' }),
  });
  assert.equal(offline.heartbeatIntervalMs, LOW_POWER_DEFAULTS.heartbeatIntervalMs);
  assert.equal(offline.stats.heartbeats, 0);
});

await test('W17-LP-7 本地落盘兜底：备份 + 原子写 + 读回，baseURL 固定本机、triggerNow 不落盘', async () => {
  const { dir, file } = tmpConfigPath('save');
  fs.writeFileSync(file, JSON.stringify(BASE_CONFIG, null, 2), 'utf8');
  const saved = await saveLowPowerConfig(
    { mode: 'vrr', highIntervalMs: 30000, model: 'auto', triggerNow: true },
    { configFile: file },
  );
  assert.equal(saved.ok, true);
  assert.equal(saved.config.mode, 'vrr');
  assert.equal(saved.config.highIntervalMs, 30000);
  assert.equal(saved.config.baseURL, 'http://127.0.0.1:8080/v1');
  assert.equal(saved.config.triggerNow, undefined, 'triggerNow 不能落盘');
  assert.ok(fs.existsSync(saved.backup), '必须先留一份备份');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.socialV2.lowPower.mode, 'vrr');
  assert.equal(after.socialV2.lowPower.model, 'auto');
  assert.equal(after.socialV2.mood.judge.enabled, true, '目标段之外的字段不许动');
  fs.rmSync(dir, { recursive: true, force: true });
});

await test('W17-LP-8 桥透传：桥离线回 bridge_offline，桥在线走 3100 POST', async () => {
  const offline = await proxyLowPowerPost({ mode: 'vrr' }, { probeBridge: async () => false });
  assert.deepEqual(offline, { ok: false, error: 'bridge_offline' });

  const online = await proxyLowPowerPost(
    { mode: 'vrr' },
    { probeBridge: async () => true, post: async (body) => ({ ok: true, mode: body.mode, applied: { mode: 'vrr' }, rejected: [] }) },
  );
  assert.equal(online.ok, true);
  assert.equal(online.via, 'bridge');
  assert.equal(online.response.mode, 'vrr');
});

/* ---------------- HTTP 门链与编排 ---------------- */

function newToken() {
  return issueBoundToken('low-power', 'low-power').token;
}

await test('W17-LP-9 POST 无 token：403 token_invalid（门链在场）', async () => {
  const req = makeReq({ body: { mode: 'off' } });
  const res = makeRes();
  await handleLowPowerPost(req, res, {});
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).error, 'token_invalid');
});

await test('W19B-LP-10 POST 走桥透传：model=auto 原样透传 :3100，不被服务端覆写', async () => {
  const req = makeReq({ headers: { 'x-tars-token': newToken() }, body: { mode: 'vrr', model: 'auto' } });
  const res = makeRes();
  let seen = null;
  await handleLowPowerPost(req, res, {
    snapshot: async () => ({ activeModel: 'LMC-A', detectedModels: ['LMC-A', 'LMC CHAT'] }),
    proxyPost: async (body) => {
      seen = body;
      return { ok: true, via: 'bridge', response: { ok: true, mode: 'vrr', model: 'auto', applied: { mode: 'vrr', model: 'auto' }, rejected: [] } };
    },
  });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.via, 'bridge');
  assert.equal(body.model, 'auto', '响应里 model 必须回 auto，不能回写死后的具体模型名');
  assert.equal(body.resolvedModel, 'LMC CHAT', 'resolvedModel 仍是实测解析结果，供前端展示');
  assert.equal(seen.model, 'auto', '透传给 :3100 的 body 必须是 auto（现网 bug 回归点：不得覆写成具体模型名）');
  assert.ok(Array.isArray(body.warnings) && body.warnings.length > 0, '模型=auto 且实测到 activeModel 时要给跟随提示');
  assert.match(String(body.warnings[0]), /auto|跟随/);

  // 具体模型名同样原样透传
  const r2 = makeRes();
  let seen2 = null;
  await handleLowPowerPost(makeReq({ headers: { 'x-tars-token': newToken() }, body: { model: 'LMC-A' } }), r2, {
    snapshot: async () => ({ activeModel: 'LMC-A', detectedModels: ['LMC-A'] }),
    proxyPost: async (body) => { seen2 = body; return { ok: true, response: { ok: true, model: 'LMC-A', rejected: [] } }; },
  });
  assert.equal(JSON.parse(r2.body).model, 'LMC-A');
  assert.equal(seen2.model, 'LMC-A');

  // 探不到 activeModel：不硬塞 warning，且 auto 仍原样透传
  const r3 = makeRes();
  let seen3 = null;
  await handleLowPowerPost(makeReq({ headers: { 'x-tars-token': newToken() }, body: { model: 'auto' } }), r3, {
    snapshot: async () => ({ activeModel: null, detectedModels: [] }),
    proxyPost: async (body) => { seen3 = body; return { ok: true, response: { ok: true, model: 'auto', rejected: [] } }; },
  });
  const b3 = JSON.parse(r3.body);
  assert.equal(b3.model, 'auto');
  assert.equal(seen3.model, 'auto');
  assert.deepEqual(b3.warnings, []);
});

await test('W17-LP-11 POST baseURL / 越界数值：400 拒绝且不落盘', async () => {
  const r1 = makeRes();
  await handleLowPowerPost(makeReq({ headers: { 'x-tars-token': newToken() }, body: { baseURL: 'http://8.8.8.8/v1' } }), r1, {});
  assert.equal(r1.status, 400);
  assert.equal(JSON.parse(r1.body).error, 'invalid_field');
  assert.equal(JSON.parse(r1.body).field, 'baseURL');

  const r2 = makeRes();
  await handleLowPowerPost(makeReq({ headers: { 'x-tars-token': newToken() }, body: { nightIntervalMs: 60000 } }), r2, {});
  assert.equal(r2.status, 400);
  assert.equal(JSON.parse(r2.body).error, 'invalid_value');
  assert.equal(JSON.parse(r2.body).field, 'nightIntervalMs');
});

await test('W19B-LP-12 POST 桥离线：本地兜底落盘（tmp config），200 via=config 不出 500，且 auto 不被覆写', async () => {
  const { dir, file } = tmpConfigPath('post');
  fs.writeFileSync(file, JSON.stringify(BASE_CONFIG, null, 2), 'utf8');
  const req = makeReq({ headers: { 'x-tars-token': newToken() }, body: { mode: 'subtick', highIntervalMs: 30000, model: 'auto' } });
  const res = makeRes();
  await handleLowPowerPost(req, res, {
    snapshot: async () => ({ activeModel: null, detectedModels: [] }),
    proxyPost: async () => ({ ok: false, error: 'bridge_offline' }),
    saveConfig: (patch) => saveLowPowerConfig(patch, { configFile: file }),
  });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.via, 'config');
  assert.equal(body.saved, true);
  assert.equal(body.model, 'auto', '8080 离线兜底场景也不许把 auto 覆写成具体模型名');
  assert.match(String(body.bridge && body.bridge.note), /重启/);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.socialV2.lowPower.mode, 'subtick');
  assert.equal(after.socialV2.lowPower.highIntervalMs, 30000);
  assert.equal(after.socialV2.lowPower.model, 'auto', '落盘后的 config.json 里必须还是 auto（开啥用啥）');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- 插件元数据与路由注册 ---------------- */

await test('W17-LP-13 manifest 与 pageMeta：三档动作 + 四挡切挡 / 权限 / 路由齐备且一致', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugins/low-power/manifest.json'), 'utf8'));
  assert.equal(manifest.contract, 'v1');
  assert.equal(manifest.id, 'low-power');
  assert.equal(manifest.name, '态势感知');
  assert.equal(manifest.version, '1.0.0');
  assert.equal(manifest.kind, 'local');
  assert.equal(manifest.origin, 'new');
  assert.equal(manifest.stage, 'P4');
  assert.equal(manifest.order, 7);
  assert.equal(manifest.icon, 'clock');
  assert.equal(manifest.description, '低功耗常驻 · 自动切挡与跨房感知中枢');
  assert.deepEqual(manifest.permissions, ['api:register:get', 'api:register:post', 'ui:render']);
  assert.deepEqual(manifest.routes, [
    { method: 'GET', path: '/api/low-power', readOnly: true },
    { method: 'POST', path: '/api/low-power', readOnly: false },
    { method: 'POST', path: '/api/low-power/start', readOnly: false },
    { method: 'POST', path: '/api/low-power/stop', readOnly: false },
    { method: 'POST', path: '/api/low-power/restart', readOnly: false },
    { method: 'POST', path: '/api/low-power/standalone', readOnly: false },
    { method: 'GET', path: '/api/low-power/activity-policy', readOnly: true },
    { method: 'POST', path: '/api/low-power/activity-policy', readOnly: false },
    { method: 'POST', path: '/api/low-power/activity-pause', readOnly: false },
  ]);
  assert.equal(manifest.actions.length, 7, '三条既有 mode 动作 + 四条切挡动作');
  const modes = manifest.actions.filter((a) => a.body && a.body.mode).map((a) => a.body.mode).sort();
  assert.deepEqual(modes, ['off', 'subtick', 'vrr'], '既有三条 mode 动作必须原样保留');
  for (const a of manifest.actions) {
    assert.equal(a.family, 'low-power');
    assert.equal(a.path, '/api/low-power');
    assert.equal(a.method, 'POST');
    assert.equal(a.enableWhen, 'always');
    assert.equal(a.multi, 'single');
    assert.notEqual(a.readOnly, true);
  }
  // W172：四条切档 → 一律 POST /api/low-power，body 只带 gear/gearPolicy 白名单字段
  const gearActions = manifest.actions.filter((a) => a.body && (a.body.gear || a.body.gearPolicy));
  assert.equal(gearActions.length, 4);
  const expected = [
    { id: 'gear-sleep', label: '休眠静默', body: { gear: 'sleep', gearPolicy: 'manual' } },
    { id: 'gear-ambient', label: '旁观轻感知', body: { gear: 'ambient', gearPolicy: 'manual' } },
    { id: 'gear-active', label: '活跃直连', body: { gear: 'active', gearPolicy: 'manual' } },
    { id: 'policy-auto', label: '恢复自动切挡', body: { gearPolicy: 'auto' } },
  ];
  for (const exp of expected) {
    const hit = gearActions.filter((a) => a.id === exp.id);
    assert.equal(hit.length, 1, '缺少切挡动作 ' + exp.id);
    assert.equal(hit[0].label, exp.label);
    assert.deepEqual(hit[0].body, exp.body);
    assert.deepEqual(hit[0].resultKeys, ['gear', 'gearPolicy', 'via']);
  }

  assert.equal(pageMeta.title, '态势感知');
  assert.equal(pageMeta.sub, '低功耗常驻 · 自动切挡与跨房感知中枢');
  assert.equal(pageMeta.icon, 'clock');
  assert.equal(pageMeta.stage, 'P4');
  assert.deepEqual(pageMeta.featureIds, []);
  // manifest 与 pageMeta 必须严格一致（卡片标题 / 副标题同源）
  assert.equal(manifest.name, pageMeta.title);
  assert.equal(manifest.description, pageMeta.sub);

  // 动态服务声明（W20A）：无端口 + 逻辑探活 + 独立生命周期三路由
  assert.equal(service.label, '态势感知');
  assert.equal(service.root, 'low-power');
  assert.equal(service.entry, 'low-power-ops.ts');
  assert.deepEqual(service.ports, []);
  assert.equal(service.mode, 'ondemand');
  assert.equal(service.includeInBatch, false);
  assert.equal(service.customLifecycle, true);
  assert.equal(service.tokenAction, 'low-power');
  assert.equal(service.healthPath, '/api/low-power');
  assert.deepEqual(service.route, {
    start: '/api/low-power/start',
    stop: '/api/low-power/stop',
    restart: '/api/low-power/restart',
    bodyShape: 'empty',
  });
  // service.route 三条路径必须在 manifest.routes 里都登记为 POST 可写路由
  for (const act of ['start', 'stop', 'restart']) {
    const hit = manifest.routes.filter((r) => r.method === 'POST' && r.path === service.route[act]);
    assert.equal(hit.length, 1, 'service.route.' + act + ' 未在 manifest.routes 注册');
    assert.equal(hit[0].readOnly, false);
  }
});

await test('W17-LP-14 插件 register：注册 GET /api/low-power（readOnly），handler 回 200 且不抛', async () => {
  const routes = [];
  const ctx = {
    addRoute(method, routePath, handler, opts) {
      routes.push({ method, path: routePath, handler, opts });
    },
    json(res, status, payload) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
  };
  await lowPowerPlugin.register(ctx);
  assert.equal(routes.length, 1);
  assert.equal(routes[0].method, 'GET');
  assert.equal(routes[0].path, '/api/low-power');
  assert.equal(routes[0].opts.readOnly, true);
  assert.equal(typeof routes[0].handler, 'function');

  const res = makeRes();
  await routes[0].handler({ method: 'GET', url: '/api/low-power', headers: {} }, res);
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.ok('bridgeOnline' in body);
  assert.ok('lmcOnline' in body);
  assert.ok('mechanicalFallback' in body);
  assert.ok('stats' in body);
});

/* ---------------- W20B：service 声明 / 生命周期 / 无端口逻辑探活 ---------------- */

await test('W20B-LP-15 buildServiceDecl：customLifecycle / healthPath / route / actionTimeouts 合法映射', () => {
  const decl = buildServiceDecl('low-power', {
    root: 'plugins/low-power',
    entry: 'index.ts',
    label: '低功耗常驻',
    ports: [],
    mode: 'resident',
    customLifecycle: true,
    healthPath: '/api/low-power',
    route: {
      start: '/api/low-power/start',
      stop: '/api/low-power/stop',
      restart: '/api/low-power/restart',
      bodyShape: 'empty',
    },
    actionTimeouts: { start: 5000, stop: 5000, restart: 5000 },
  });
  assert.ok(decl, '合法声明必须被构造出来');
  assert.equal(decl.customLifecycle, true);
  assert.equal(decl.healthPath, '/api/low-power');
  assert.equal(decl.mode, 'resident');
  assert.deepEqual(decl.ports, []);
  assert.deepEqual(decl.route, {
    start: '/api/low-power/start',
    stop: '/api/low-power/stop',
    restart: '/api/low-power/restart',
    bodyShape: 'empty',
  });
  assert.equal(decl.actionTimeouts.start, 5000);

  // healthPath 白名单：外部地址 / 路径穿越 / 非 /api/ 前缀一律丢字段（声明本身仍合法）。
  const evilHttp = buildServiceDecl('x', { root: 'a', entry: 'b', healthPath: 'http://8.8.8.8/v1' });
  assert.equal(evilHttp.healthPath, undefined);
  const evilTraversal = buildServiceDecl('x', { root: 'a', entry: 'b', healthPath: '/api/../secret' });
  assert.equal(evilTraversal.healthPath, undefined);
  const evilPrefix = buildServiceDecl('x', { root: 'a', entry: 'b', healthPath: '/other/low-power' });
  assert.equal(evilPrefix.healthPath, undefined);
});

await test('W20B-LP-16 生命周期三路由：token 门 + start/stop/restart 真改状态', async () => {
  const { dir, file } = tmpConfigPath('lifecycle');
  const seed = {
    consolePort: 3210,
    socialV2: { enabled: true, mood: { judge: { enabled: true } }, lowPower: { mode: 'off', model: 'auto' } },
  };
  fs.writeFileSync(file, JSON.stringify(seed, null, 2), 'utf8');

  let current = 'off';
  let writes = 0;
  let lastBridgeBody = null;
  const deps = {
    snapshot: async () => ({ mode: current, lmcOnline: true, activeModel: 'LMC-A', detectedModels: ['LMC-A', 'LMC CHAT'] }),
    proxyPost: async (body) => {
      lastBridgeBody = body;
      current = body.mode;
      return { ok: true, via: 'bridge', response: { ok: true, mode: body.mode, applied: body, rejected: [] } };
    },
    saveConfig: async (patch) => {
      writes += 1;
      const r = await saveLowPowerConfig(patch, { configFile: file });
      if (r.ok) current = r.config.mode;
      return r;
    },
  };

  // 无 token：403 token_invalid（门链在场）
  const noTok = makeRes();
  await handleLowPowerLifecycle(makeReq({ url: '/api/low-power/start', body: {} }), noTok, 'start', deps);
  assert.equal(noTok.status, 403);
  assert.equal(JSON.parse(noTok.body).error, 'token_invalid');

  // start（off → vrr，因为 LMC 在线）
  const startRes = makeRes();
  await handleLowPowerLifecycle(
    makeReq({ url: '/api/low-power/start', headers: { 'x-tars-token': newToken() }, body: {} }),
    startRes,
    'start',
    deps,
  );
  assert.equal(startRes.status, 200);
  const started = JSON.parse(startRes.body);
  assert.equal(started.ok, true);
  assert.equal(started.mode, 'vrr', 'LMC 在线时启动应回到动态常驻');
  assert.equal(started.pid, null, '无端口插件 pid 恒 null');
  assert.equal(typeof started.elapsedMs, 'number');

  // start 再点一次：已运行 ⇒ 只回最新状态，不重复落盘
  const before = writes;
  const againRes = makeRes();
  await handleLowPowerLifecycle(
    makeReq({ url: '/api/low-power/start', headers: { 'x-tars-token': newToken() }, body: {} }),
    againRes,
    'start',
    deps,
  );
  const again = JSON.parse(againRes.body);
  assert.equal(againRes.status, 200);
  assert.equal(again.mode, 'vrr');
  assert.equal(again.already, true);
  assert.equal(writes, before, '已运行的 start 不得重复落盘');

  // stop ⇒ off + portsReleased
  const stopRes = makeRes();
  await handleLowPowerLifecycle(
    makeReq({ url: '/api/low-power/stop', headers: { 'x-tars-token': newToken() }, body: {} }),
    stopRes,
    'stop',
    deps,
  );
  assert.equal(stopRes.status, 200);
  const stopped = JSON.parse(stopRes.body);
  assert.equal(stopped.mode, 'off');
  assert.equal(stopped.portsReleased, true);

  // restart 在 off ⇒ subtick（绝不停在 off）
  const restartOffRes = makeRes();
  await handleLowPowerLifecycle(
    makeReq({ url: '/api/low-power/restart', headers: { 'x-tars-token': newToken() }, body: {} }),
    restartOffRes,
    'restart',
    deps,
  );
  const restartedOff = JSON.parse(restartOffRes.body);
  assert.equal(restartOffRes.status, 200);
  assert.equal(restartedOff.mode, 'subtick');

  // restart 在运行中 ⇒ 保留现模式 + triggerNow
  lastBridgeBody = null;
  const restartOnRes = makeRes();
  await handleLowPowerLifecycle(
    makeReq({ url: '/api/low-power/restart', headers: { 'x-tars-token': newToken() }, body: {} }),
    restartOnRes,
    'restart',
    deps,
  );
  const restartedOn = JSON.parse(restartOnRes.body);
  assert.equal(restartOnRes.status, 200);
  assert.equal(restartedOn.mode, 'subtick');
  assert.equal(lastBridgeBody.triggerNow, true, '运行中重启必须带 triggerNow 立刻巡检一跳');
  assert.equal(lastBridgeBody.mode, 'subtick');

  // 动作白名单：路径尾段与白名单不同族（start 处理器打 restart 路径）⇒ action_not_allowed。
  // 注意：actionFamily() 把 start/stop 归为同一 'enabled' 族（只用于 token 复用语义），
  // 该族内互换不构成越权；真正的越权口径须用 restart 这类未归族的动作验证。
  const wrongAct = makeRes();
  await handleLowPowerLifecycle(
    makeReq({ url: '/api/low-power/restart', headers: { 'x-tars-token': newToken() }, body: {} }),
    wrongAct,
    'start',
    deps,
  );
  assert.equal(wrongAct.status, 400);
  assert.equal(JSON.parse(wrongAct.body).error, 'action_not_allowed');

  fs.rmSync(dir, { recursive: true, force: true });
});

await test('W20B-LP-17 无端口逻辑探活：桥在线且非 off 才 up，异常一律 down', async () => {
  const upRun = await probeLowPowerLiveness(async () => ({ bridgeOnline: true, mode: 'subtick' }));
  assert.equal(upRun.up, true);
  assert.equal(upRun.pid, null);
  assert.equal(typeof upRun.latencyMs, 'number');

  const upVrr = await probeLowPowerLiveness(async () => ({ bridgeOnline: true, mode: 'vrr' }));
  assert.equal(upVrr.up, true);

  const off = await probeLowPowerLiveness(async () => ({ bridgeOnline: true, mode: 'off' }));
  assert.equal(off.up, false, 'off 必须判 idle');

  const bridgeDown = await probeLowPowerLiveness(async () => ({ bridgeOnline: false, mode: 'vrr' }));
  assert.equal(bridgeDown.up, false, '桥离线必须判 idle');

  const thrown = await probeLowPowerLiveness(async () => { throw new Error('boom'); });
  assert.equal(thrown.up, false, '探活异常绝不冒泡');

  const empty = await probeLowPowerLiveness(async () => ({}));
  assert.equal(empty.up, false);
});

await test('W20B-LP-18 接线静态检查：runtime healthPath / system-ops 逻辑探活 / index.ts 三路由分发', () => {
  const runtimeSrc = fs.readFileSync(path.join(REPO_ROOT, 'server/plugins/runtime.ts'), 'utf8');
  assert.match(runtimeSrc, /healthPath\?: string/);
  assert.match(runtimeSrc, /isSafeHealthPath/);

  const sysSrc = fs.readFileSync(path.join(REPO_ROOT, 'server/routes/system-ops.ts'), 'utf8');
  assert.match(sysSrc, /export async function probeLowPowerLiveness/);
  assert.match(sysSrc, /decl\.id === 'low-power'/);

  const idxSrc = fs.readFileSync(path.join(REPO_ROOT, 'server/index.ts'), 'utf8');
  assert.match(idxSrc, /handleLowPowerLifecycle/);
  assert.match(idxSrc, /\\\/api\\\/low-power\\\/\(start\|stop\|restart\)/);

  const opsSrc = fs.readFileSync(path.join(REPO_ROOT, 'server/routes/low-power-ops.ts'), 'utf8');
  assert.match(opsSrc, /export async function handleLowPowerLifecycle/);
  assert.match(opsSrc, /actionFrom: 'pathTail'/);
});

await test('W45-LP-19 独立小模型：下方外用整块已下线，主控小模型模式与独立路由保留', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'plugins/low-power/ui.js'), 'utf8');
  assert.ok(!src.includes('独立本地小模型（Qwen3.5-9B / Gemma-4-E4B · 不进 LMC）'), '下方外用整块卡片必须已移除');
  assert.ok(!src.includes('仅启动（给看图/外用）'), '下方「仅启动（给看图/外用）」入口不得再渲染');
  assert.ok(!src.includes('renderStandalone(ctx, st, s)'), '主渲染不得再调用外用卡渲染器');
  assert.ok(!src.includes('root.appendChild(saBlock.block)'), '下方外用卡不得挂进页面');
  assert.match(src, /standaloneManaged/, '必须消费服务端 standaloneManaged');
  assert.match(src, /standaloneSpecs/, '必须消费服务端 standaloneSpecs');
  assert.match(src, /'\/api\/low-power\/standalone'/, '启停必须走独立路由 /api/low-power/standalone');
  assert.match(src, /8084/, '默认端口 8084 必须可见');
  assert.match(src, /8085/, '默认端口 8085 必须可见');
  assert.match(src, /localModel: m\.id/, '主控小模型模式必须把 localModel 设为 standalone:<port>');
  assert.match(src, /activate: true/, '主控小模型启动必须带 activate: true');
  /* 注释里允许出现「禁用 innerHTML」这类说明；只审真实代码行。 */
  const codeOnly = src.split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
  assert.ok(!/\.innerHTML\s*=/.test(codeOnly), 'UI 红线：零 innerHTML 赋值');
  assert.ok(!/localStorage\.|window\.localStorage/.test(codeOnly), 'UI 红线：零 localStorage');
  assert.ok(!/(^|[^\w.])eval\s*\(/.test(codeOnly), 'UI 红线：零 eval');
  assert.ok(!/#[0-9a-fA-F]{3,6}/.test(src.split('LP_CSS')[0]), '逻辑区不得硬编码色值');
});

await test('W47-LP-20 独立小模型状态口径：8080 离线不误报、starting/failed 真反馈、主控小模型切换保留', async () => {
  const uiPath = path.join(REPO_ROOT, 'plugins/low-power/ui.js');
  const src = fs.readFileSync(uiPath, 'utf8');

  /* 状态判定必须消费服务端实际端点字段，而不是只认 8080。 */
  assert.match(src, /activeEndpointBaseURL/, '必须读 activeEndpointBaseURL');
  assert.match(src, /activeEndpointOnline/, '必须读 activeEndpointOnline（缺失时回落 lmcOnline）');
  assert.match(src, /standaloneManaged/, '必须读 standaloneManaged 生命周期');
  assert.match(src, /在线 · 独立模型 /, '顶部/表内必须能显示「在线 · 独立模型 :端口」');
  assert.match(src, /在线 · LMC /, 'LMC 在线口径必须仍然可见');

  /* W61：下方「仅启动给看图/外用」整块已下线；四档主控与主控小模型启动链路必须完整保留。 */
  assert.match(src, /\['mechanical', '机械模式'/, '四档主控必须有「机械模式」');
  assert.match(src, /\['standalone', '小模型模式'/, '四档主控必须有「小模型模式」');
  assert.match(src, /\['lmc', 'LMC 动态'/, '四档主控必须有「LMC 动态」');
  assert.match(src, /\['off', '关闭'/, '四档主控必须有「关闭」');
  assert.ok(!src.includes('仅启动（给看图/外用）'), '下方外用入口必须已下线');
  assert.ok(!src.includes('activate: false'), '下方仅启动动作必须已下线');
  assert.ok(!src.includes('LMC 复用参数：'), '下方外用卡参数行必须已下线');
  assert.match(src, /activate: true/, '主控小模型启动必须带 activate: true');
  // 现行 ui.js 把启动请求写成多行对象，并在末尾追加 ...saOpts.start（仅 ctxSize/noKvOffload/gpuLayers/vramLimitMiB，
  // 不会覆盖 action/modelId/port/activate）；门禁口径仍要求同一调用里 start + activate:true 齐备。
  assert.match(
    src,
    /postStandalone\(ctx, \{[\s\S]{0,240}?action: 'start'[\s\S]{0,240}?modelId: m\.modelId[\s\S]{0,240}?port: m\.port[\s\S]{0,240}?activate: true/,
    '主控小模型模式必须走 start + activate:true',
  );
  assert.match(src, /启动加载中/, 'starting 态纯函数必须可见');
  assert.match(src, /启动失败/, 'failed 态纯函数必须可见');
  assert.match(src, /lastError/, 'failed 必须带出真实 lastError');
  assert.match(src, /localModel: m\.id/, '切主脑必须把 localModel 指向 standalone:<port>');

  /* 行为：纯函数直接验证（import 无副作用：不碰 document）。 */
  const mod = await import(pathToFileURL(uiPath).href + '?w47=' + Date.now());
  const pure = mod.default && mod.default.__pure ? mod.default.__pure : null;
  assert.ok(pure && typeof pure.endpointView === 'function', 'ui.js 必须导出 __pure.endpointView 供行为断言');
  const spec = [{
    modelId: 'Qwen3.5-9B-Q8_0', label: 'Qwen3.5-9B', portSuggested: 8084, present: true,
    needMiB: 6200, mmprojPath: 'C:/models/mmproj.gguf',
    gpu: { index: '1', freeMiB: 8000, note: 'gpu: ok' }, lmcParamsSummary: '128K · fa=on · kv=q4_0',
  }];
  const base = { config: { baseURL: 'http://127.0.0.1:8080/v1' }, lmcOnline: false, standaloneSpecs: spec };
  const withManaged = (status, lastError) => ({
    ...base,
    standaloneManaged: [{ modelId: 'Qwen3.5-9B-Q8_0', port: 8084, status, lastError: lastError || '', pid: 99, logTail: [] }],
  });

  const running = pure.endpointView(withManaged('running'));
  assert.equal(running.state, 'standalone', '独立端点 running 时不能被 8080 离线带偏');
  assert.equal(running.label, '在线 · 独立模型 :8084');

  const starting = pure.endpointView(withManaged('starting'));
  assert.equal(starting.state, 'starting');
  assert.equal(starting.label, '启动加载中…');

  const failed = pure.endpointView(withManaged('failed', 'CUDA OOM: 显存不足'));
  assert.equal(failed.state, 'failed');
  assert.equal(failed.label, '启动失败');
  assert.match(failed.detail, /CUDA OOM/, 'failed 必须透出真实 lastError');

  const lmc = pure.endpointView({ config: { baseURL: 'http://127.0.0.1:8080/v1' }, lmcOnline: true });
  assert.equal(lmc.state, 'lmc');
  assert.equal(lmc.label, '在线 · LMC :8080');

  const offline = pure.endpointView({ lmcOnline: false });
  assert.equal(offline.state, 'offline', '两个端点都没有才允许判离线');

  const card = pure.standaloneSnapshot(withManaged('running')).models[0];
  assert.equal(card.status, 'running');
  assert.equal(card.params, '128K · fa=on · kv=q4_0');
  assert.equal(card.needMiB, 6200);
  assert.equal(card.gpuIndex, '1');
  assert.equal(card.gpuFreeMiB, 8000);
  assert.equal(card.mmproj, true, 'mmproj 已配必须可见');
  assert.equal(card.pid, 99);

  /* 零红线复核（沿用 W45 口径）。 */
  const codeOnly = src.split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
  assert.ok(!/\.innerHTML\s*=/.test(codeOnly), 'UI 红线：零 innerHTML 赋值');
  assert.ok(!/localStorage\.|window\.localStorage/.test(codeOnly), 'UI 红线：零 localStorage');
  assert.ok(!/(^|[^\w.])eval\s*\(/.test(codeOnly), 'UI 红线：零 eval');
});

/* ---------------- W172：态势感知（切挡 / 遥测 / 三端口降级） ---------------- */

const AWARENESS_KEYS = [
  'gear', 'gearPolicy', 'gearEpoch', 'sleepPhase', 'reason',
  'lastActiveAt', 'telemetry', 'recentItems', 'degradedFlags',
];

await test('W172-LP-21 GET 快照必带 awareness 九键 + 遥测四计数（在线/离线两条路）', async () => {
  const offline = await getLowPower({
    probeBridge: async () => false,
    probeLmc: async () => OFFLINE_LMC,
    readConfig: () => ({ mode: 'subtick', model: 'auto' }),
    awareness: async () => offlineAwareness(['vivian_offline', 'bridge_offline', 'lmc_offline']),
  });
  assert.deepEqual(Object.keys(offline.awareness).sort(), [...AWARENESS_KEYS].sort());
  assert.deepEqual(offline.awareness.degradedFlags.includes('vivian_offline'), true);
  for (const k of ['writesTotal', 'dedupDropped', 'forwardPreExpandedCount', 'mediaPreResolvedCount']) {
    assert.equal(typeof offline.awareness.telemetry[k], 'number', 'telemetry.' + k + ' 必须是数字');
  }
  // 既有顶层字段一个都不许少（向后兼容）
  for (const k of [
    'ok', 'bridgeOnline', 'lmcOnline', 'detectedModels', 'activeModel', 'mechanicalFallback',
    'mode', 'tier', 'model', 'stats', 'notes', 'config', 'standaloneSpecs', 'standaloneManaged',
    'standaloneError', 'activeEndpointOnline', 'warnings', 'awareness',
  ]) {
    assert.ok(k in offline, '既有顶层字段缺失：' + k);
  }

  const online = await getLowPower({
    probeBridge: async () => true,
    probeLmc: async () => ONLINE_LMC,
    readConfig: () => ({ mode: 'vrr', model: 'auto' }),
    fetchBridgeStatus: async () => ({ ok: true, mode: 'vrr', notes: [] }),
    awareness: async () => ({
      gear: 'active', gearPolicy: 'manual', gearEpoch: 7,
      sleepPhase: 'awake', reason: 'owner_active', lastActiveAt: 1700000000000,
      telemetry: { writesTotal: 9, dedupDropped: 2, forwardPreExpandedCount: 1, mediaPreResolvedCount: 3 },
      recentItems: [{ roomKey: 'group:1', text: 'x' }], degradedFlags: [],
    }),
  });
  assert.equal(online.awareness.gear, 'active');
  assert.equal(online.awareness.gearPolicy, 'manual');
  assert.equal(online.awareness.telemetry.writesTotal, 9);
  assert.equal(online.awareness.recentItems.length, 1);

  // awareness 探测自身抛错也必须降级成安全形状，不冒泡
  const thrown = await getLowPower({
    probeBridge: async () => false,
    probeLmc: async () => OFFLINE_LMC,
    readConfig: () => ({ mode: 'subtick' }),
    awareness: async () => { throw new Error('boom'); },
  });
  assert.equal(thrown.ok, true);
  assert.deepEqual(thrown.awareness.degradedFlags, ['awareness_probe_failed']);
});

await test('W172-LP-22 probeAwareness：三端口全离线只填标记 / 3220 在线按形状映射 / 3100 纯文本兜底', async () => {
  // ① 三端口全离线：绝不抛，三个标记齐备
  const allOff = await probeAwareness({
    getJson: async () => ({ ok: false, error: 'refused' }),
    probeLmc: async () => false,
  });
  assert.deepEqual(Object.keys(allOff).sort(), [...AWARENESS_KEYS].sort());
  for (const flag of ['vivian_offline', 'bridge_offline', 'lmc_offline']) {
    assert.ok(allOff.degradedFlags.includes(flag), '缺降级标记 ' + flag);
  }
  assert.equal(allOff.gear, 'ambient', '离线回落旁观挡');
  assert.equal(allOff.gearPolicy, 'auto');
  assert.deepEqual(allOff.recentItems, []);

  // ② 3220 在线：挡位/遥测/最近动态按形状映射，文本里的 trigger_id 必须剔除
  const vivianOn = await probeAwareness({
    getJson: async (port, pathname) => {
      if (pathname.startsWith('/api/vivian/awareness-state')) {
        return {
          ok: true,
          data: {
            ok: true,
            gear: 'sleep',
            gearPolicy: 'manual',
            gearEpoch: 12,
            sleepPhase: 'deep',
            reason: 'owner_away trigger_id=abc-123',
            lastActiveAt: 1700000002000,
            telemetry: { writesTotal: 4, dedupDropped: 1, forwardPreExpandedCount: 2, mediaPreResolvedCount: 5 },
            recentItems: Array.from({ length: 12 }, (_, i) => ({ roomKey: 'group:' + i, text: 't' + i })),
          },
        };
      }
      return { ok: false, error: 'refused' };
    },
    probeLmc: async () => true,
  });
  assert.equal(vivianOn.gear, 'sleep');
  assert.equal(vivianOn.gearPolicy, 'manual');
  assert.equal(vivianOn.gearEpoch, 12);
  assert.equal(vivianOn.sleepPhase, 'deep');
  assert.equal(vivianOn.lastActiveAt, 1700000002000);
  assert.equal(vivianOn.telemetry.forwardPreExpandedCount, 2);
  assert.equal(vivianOn.recentItems.length, 8, '最近动态最多 8 条');
  assert.ok(!JSON.stringify(vivianOn).includes('trigger_id'), '态势里不得出现 trigger_id 字面量');
  assert.deepEqual(vivianOn.degradedFlags, [], '三端口都在线不应有降级标记');

  // ③ 3220 离线、3100 有纯文本：兜底成最近动态，只降级不报错
  const bridgeOnly = await probeAwareness({
    getJson: async (port, pathname) => {
      if (pathname.includes('/working-memory')) return { ok: true, data: { ok: true, text: '- 群里在聊固件\n- 私聊问进度' } };
      return { ok: false, error: 'refused' };
    },
    probeLmc: async () => false,
  });
  assert.ok(bridgeOnly.degradedFlags.includes('vivian_offline'));
  assert.ok(bridgeOnly.degradedFlags.includes('lmc_offline'));
  assert.ok(!bridgeOnly.degradedFlags.includes('bridge_offline'));
  assert.equal(bridgeOnly.reason, 'bridge_working_memory_only');
  assert.equal(bridgeOnly.recentItems.length, 2);
  assert.match(String(bridgeOnly.recentItems[0].text), /固件/);

  // ④ 3220 回包非法：安全回落固定形状，不抛
  const bad = normalizeAwarenessState(null, []);
  assert.equal(bad.gear, 'ambient');
  assert.ok(bad.degradedFlags.includes(AWARENESS_DEGRADED.badPayload));
});

await test('W172-LP-23 proxyAwarenessGear：先 3220 后 3100，双挂如实回 awareness_offline 不抛', async () => {
  const viaVivian = await proxyAwarenessGear({ gear: 'active', gearPolicy: 'manual' }, {
    postVivian: async (body) => ({ ok: true, gear: body.gear, gearPolicy: body.gearPolicy }),
    postBridge: async () => { throw new Error('不应走到桥'); },
  });
  assert.equal(viaVivian.ok, true);
  assert.equal(viaVivian.via, 'vivian');
  assert.equal(viaVivian.response.gear, 'active');

  const viaBridge = await proxyAwarenessGear({ gear: 'sleep' }, {
    postVivian: async () => { throw new Error('vivian_down'); },
    postBridge: async (body) => ({ ok: true, gear: body.gear }),
  });
  assert.equal(viaBridge.ok, true);
  assert.equal(viaBridge.via, 'bridge');

  const dead = await proxyAwarenessGear({ gear: 'sleep' }, {
    postVivian: async () => { throw new Error('vivian_down'); },
    postBridge: async () => { throw new Error('bridge_down'); },
  });
  assert.equal(dead.ok, false);
  assert.match(String(dead.error), /^awareness_offline/);
});

await test('W172-LP-24 切挡写闸：白名单校验 + token 门 + 成功/双挂降级都回 200', async () => {
  // 意图解析（纯函数）
  assert.equal(extractAwarenessIntent({ mode: 'vrr' }), null);
  assert.deepEqual(extractAwarenessIntent({ gear: 'active', gearPolicy: 'manual' }), {
    ok: true, payload: { gear: 'active', gearPolicy: 'manual' },
  });
  assert.deepEqual(extractAwarenessIntent({ gear: 'turbo' }), { ok: false, error: 'invalid_value', field: 'gear' });
  assert.deepEqual(extractAwarenessIntent({ gearPolicy: 'sometimes' }), { ok: false, error: 'invalid_value', field: 'gearPolicy' });

  // 无 token：仍然 403，切挡不能绕过门链
  const noTok = makeRes();
  await handleLowPowerPost(makeReq({ body: { gear: 'sleep', gearPolicy: 'manual' } }), noTok, {
    awarenessPost: async () => ({ ok: true, via: 'vivian', response: { gear: 'sleep' } }),
  });
  assert.equal(noTok.status, 403);
  assert.equal(JSON.parse(noTok.body).error, 'token_invalid');

  // 非法挡位：400 invalid_value
  const badGear = makeRes();
  await handleLowPowerPost(makeReq({ headers: { 'x-tars-token': newToken() }, body: { gear: 'turbo' } }), badGear, {
    awarenessPost: async () => { throw new Error('不应走到透传'); },
  });
  assert.equal(badGear.status, 400);
  assert.equal(JSON.parse(badGear.body).field, 'gear');

  // 合法切挡：走 3220（via vivian），200 且回 gear/gearPolicy
  let seenPayload = null;
  const okRes = makeRes();
  await handleLowPowerPost(makeReq({ headers: { 'x-tars-token': newToken() }, body: { gear: 'active', gearPolicy: 'manual' } }), okRes, {
    awarenessPost: async (payload) => {
      seenPayload = payload;
      return { ok: true, via: 'vivian', response: { ok: true, gear: 'active', gearPolicy: 'manual' } };
    },
  });
  assert.equal(okRes.status, 200);
  const okBody = JSON.parse(okRes.body);
  assert.equal(okBody.ok, true);
  assert.equal(okBody.via, 'vivian');
  assert.equal(okBody.gear, 'active');
  assert.deepEqual(seenPayload, { gear: 'active', gearPolicy: 'manual' });

  // 上游双挂：仍然 200，只带 ok:false + awareness_offline，绝不 500
  const degraded = makeRes();
  await handleLowPowerPost(makeReq({ headers: { 'x-tars-token': newToken() }, body: { gearPolicy: 'auto' } }), degraded, {
    awarenessPost: async () => ({ ok: false, error: 'awareness_offline:all_down' }),
  });
  assert.equal(degraded.status, 200);
  const degBody = JSON.parse(degraded.body);
  assert.equal(degBody.ok, false);
  assert.match(String(degBody.error), /awareness_offline/);
  assert.equal(degBody.via, null);

  // 切挡请求不得落进配置白名单（gear 会被当 unknown field 400 的回归点）
  const afterGearRes = makeRes();
  await handleLowPowerPost(
    makeReq({ headers: { 'x-tars-token': newToken() }, body: { gear: 'sleep', gearPolicy: 'manual' } }),
    afterGearRes,
    { awarenessPost: async () => ({ ok: true, via: 'bridge', response: { gear: 'sleep', gearPolicy: 'manual' } }) },
  );
  assert.equal(afterGearRes.status, 200);
  assert.equal(JSON.parse(afterGearRes.body).via, 'bridge');
});

/* ---------------- W179：只读遥测增量（Wave 1，5 个可选字段） ---------------- */

const W179_TELE_KEYS = [
  'writesTotal', 'dedupDropped', 'forwardPreExpandedCount', 'mediaPreResolvedCount',
  'pendingThoughtsCount', 'spontaneousSentToday', 'subconsciousDropped',
  'sessionRotationsTotal', 'lmcCircuitState',
];

await test('W179-LP-25 遥测增量九键：离线兜底全 0 / closed，旧载荷（无新字段）100% 兼容不报错', async () => {
  // ① 离线兜底：九个键齐备，新字段缺省 0 / 'closed'
  const off = offlineAwareness(['vivian_offline']);
  assert.deepEqual(Object.keys(off.telemetry).sort(), [...W179_TELE_KEYS].sort());
  for (const k of ['pendingThoughtsCount', 'spontaneousSentToday', 'subconsciousDropped', 'sessionRotationsTotal']) {
    assert.equal(off.telemetry[k], 0, '离线兜底 telemetry.' + k + ' 必须是 0');
  }
  assert.equal(off.telemetry.lmcCircuitState, 'closed', "离线兜底 lmcCircuitState 必须是 'closed'");

  // ② 旧载荷：只有四个老计数（模拟 :3220 未升级），不得抛、不得改变老字段
  const legacy = normalizeAwarenessState({
    gear: 'active', gearPolicy: 'auto', gearEpoch: 3,
    telemetry: { writesTotal: 7, dedupDropped: 1, forwardPreExpandedCount: 2, mediaPreResolvedCount: 4 },
  });
  assert.equal(legacy.gear, 'active');
  assert.equal(legacy.telemetry.writesTotal, 7);
  assert.equal(legacy.telemetry.mediaPreResolvedCount, 4);
  assert.equal(legacy.telemetry.pendingThoughtsCount, 0);
  assert.equal(legacy.telemetry.spontaneousSentToday, 0);
  assert.equal(legacy.telemetry.subconsciousDropped, 0);
  assert.equal(legacy.telemetry.sessionRotationsTotal, 0);
  assert.equal(legacy.telemetry.lmcCircuitState, 'closed');
  assert.deepEqual(legacy.degradedFlags, [], '旧载荷缺新字段不得被当成降级');

  // ③ 上游已升级：新字段按形状映射（telemetry 内优先，其次快照平铺）
  const fresh = normalizeAwarenessState({
    gear: 'ambient',
    telemetry: {
      writesTotal: 1, dedupDropped: 0, forwardPreExpandedCount: 0, mediaPreResolvedCount: 0,
      pendingThoughtsCount: 12, spontaneousSentToday: 5, subconsciousDropped: 9,
      sessionRotationsTotal: 34, lmcCircuitState: 'open',
    },
  });
  assert.equal(fresh.telemetry.pendingThoughtsCount, 12);
  assert.equal(fresh.telemetry.spontaneousSentToday, 5);
  assert.equal(fresh.telemetry.subconsciousDropped, 9);
  assert.equal(fresh.telemetry.sessionRotationsTotal, 34);
  assert.equal(fresh.telemetry.lmcCircuitState, 'open');

  // ④ 脏值一律安全回落：负数/小数/字符串/非法熔断态
  const dirty = normalizeAwarenessState({
    gear: 'sleep',
    pendingThoughtsCount: 6,
    telemetry: {
      pendingThoughtsCount: -3, spontaneousSentToday: 1.5, subconsciousDropped: 'abc',
      sessionRotationsTotal: null, lmcCircuitState: 'HALF_OPEN',
    },
  });
  assert.equal(dirty.telemetry.pendingThoughtsCount, 0, '负数/非安全整数回落 0');
  assert.equal(dirty.telemetry.spontaneousSentToday, 0, '小数回落 0');
  assert.equal(dirty.telemetry.subconsciousDropped, 0, '非数字回落 0');
  assert.equal(dirty.telemetry.sessionRotationsTotal, 0, 'null 回落 0');
  assert.equal(dirty.telemetry.lmcCircuitState, 'closed', '非法熔断态回落 closed');
  assert.equal(asLmcCircuitState('OPEN'), 'open', '熔断态大小写不敏感');
  assert.equal(asLmcCircuitState(undefined), 'closed');
});

await test('W179-LP-26 GET 快照透出遥测增量（在线/离线两条路）+ UI 只读徽标接线静态检查', async () => {
  // ① 离线：快照 telemetry 必带九个键
  const offlineSnap = await getLowPower({
    probeBridge: async () => false,
    probeLmc: async () => OFFLINE_LMC,
    readConfig: () => ({ mode: 'subtick' }),
    awareness: async () => offlineAwareness(['offline_snapshot']),
  });
  assert.deepEqual(Object.keys(offlineSnap.awareness.telemetry).sort(), [...W179_TELE_KEYS].sort());

  // ② 在线：新字段原样透出，老字段不动
  const onlineSnap = await getLowPower({
    probeBridge: async () => true,
    probeLmc: async () => ONLINE_LMC,
    readConfig: () => ({ mode: 'vrr', model: 'auto' }),
    fetchBridgeStatus: async () => ({ ok: true, mode: 'vrr', notes: [] }),
    awareness: async () => normalizeAwarenessState({
      gear: 'active',
      telemetry: {
        writesTotal: 9, dedupDropped: 2, forwardPreExpandedCount: 1, mediaPreResolvedCount: 3,
        pendingThoughtsCount: 4, spontaneousSentToday: 2, subconsciousDropped: 1,
        sessionRotationsTotal: 8, lmcCircuitState: 'open',
      },
    }),
  });
  assert.equal(onlineSnap.awareness.telemetry.writesTotal, 9);
  assert.equal(onlineSnap.awareness.telemetry.pendingThoughtsCount, 4);
  assert.equal(onlineSnap.awareness.telemetry.spontaneousSentToday, 2);
  assert.equal(onlineSnap.awareness.telemetry.subconsciousDropped, 1);
  assert.equal(onlineSnap.awareness.telemetry.sessionRotationsTotal, 8);
  assert.equal(onlineSnap.awareness.telemetry.lmcCircuitState, 'open');

  // ③ UI 接线：只读徽标全部落位，三挡位按钮与遥测卡片容器不得被打断
  const uiSrc = fs.readFileSync(path.join(REPO_ROOT, 'plugins/low-power/ui.js'), 'utf8');
  for (const token of [
    'pendingThoughtsCount', 'spontaneousSentToday', 'subconsciousDropped',
    'sessionRotationsTotal', 'lmcCircuitState',
  ]) {
    assert.ok(uiSrc.includes(token), 'ui.js 必须消费 ' + token);
  }
  for (const token of ['pendingThoughts', 'spontaneousSentToday', 'subconsciousDropped', 'sessionRotationsTotal', 'lmcCircuitState']) {
    assert.ok(uiSrc.includes(token), 'readAwareness 必须归一出 ' + token);
  }
  assert.match(uiSrc, /'gear-sleep', 'gear-ambient', 'gear-active'/, '三挡位按钮清单不得破坏');
  assert.match(uiSrc, /lp-telemetry-grid-w179/, 'W179 遥测行容器必须存在');
  assert.match(uiSrc, /setTeleCard\(/, 'W179 徽标渲染器必须存在');
  assert.match(uiSrc, /telemetryW179/, '必须区分「上游真给了字段」与「0 兜底」，避免把未升级冒充成真实读数');

  // ④ 只读边界：ui.js 不得新增写遥测的能力（无 POST 到 awareness-gear 之外的新写口）
  assert.ok(!/api\/vivian\/awareness-telemetry/.test(uiSrc), 'UI 不得自造遥测写接口');
});

/* ---------------- W188-B：生产路径单飞 / 短缓存 / :8080 退避 ---------------- */

/** 造一组「全桩」deps：桥离线、LMC 结果可编程、时间可推。 */
function makeDeps({ onProbe, now = () => 1_700_000_000_000 } = {}) {
  return {
    probeBridge: async () => false,
    probeLmc: async () => {
      if (onProbe) await onProbe();
      return { ...OFFLINE_LMC };
    },
    readConfig: () => ({ mode: 'subtick', model: 'auto', standbyIntervalMs: 600000 }),
    awareness: () => Promise.resolve(offlineAwareness(['test_stub'])),
    now,
  };
}

await test('W188-LP-27 单飞去重 + 2.5s 短缓存：并发只探一次、命中不再出站、写后立刻重探', async () => {
  resetLowPowerRuntimeState();
  let probes = 0;
  const deps = makeDeps({ onProbe: async () => { await new Promise((r) => setTimeout(r, 40)); } });
  const counted = { ...deps, probeLmc: async (p) => { probes += 1; return deps.probeLmc(p); } };
  const before = lowPowerCacheStats();
  assert.equal(before.cached, false);
  assert.equal(LOW_POWER_CACHE_MS, 2500);

  // ① 并发三发：底层探针只跑一次，三路拿到同一对象（单飞去重）。
  const [a, b, c] = await Promise.all([
    getLowPower(counted, { forceCache: true }),
    getLowPower(counted, { forceCache: true }),
    getLowPower(counted, { forceCache: true }),
  ]);
  assert.equal(probes, 1, '并发三发只许出站一次');
  assert.equal(a, b, '并发调用必须复用同一个 in-flight 结果');
  assert.equal(b, c);
  assert.equal(a.ok, true);
  assert.equal(lowPowerCacheStats().coalesced, 2);

  // ② 2.5s 内顺序再打：命中缓存，零出站。
  const d = await getLowPower(counted, { forceCache: true });
  assert.equal(probes, 1, '缓存窗口内不得再出站');
  assert.equal(lowPowerCacheStats().hits, 1);
  assert.equal(d, a, '命中缓存必须返回同一份快照');
  assert.equal(lowPowerCacheStats().cached, true);

  // ③ 写操作失效后，下一次必须重探（不读旧值）。
  invalidateLowPowerCache();
  assert.equal(lowPowerCacheStats().cached, false);
  const e = await getLowPower(counted, { forceCache: true });
  assert.equal(probes, 2, '写后失效必须立刻重探一次');
  assert.notEqual(e, a);

  // ④ 注入 deps 的默认行为：不缓存、不退避（保住既有用例的确定性）。
  const plain = await getLowPower(counted);
  const plain2 = await getLowPower(counted);
  assert.equal(probes, 4, '未显式 forceCache 时两次调用各探一次');
  assert.notEqual(plain, plain2);
  resetLowPowerRuntimeState();
});

await test('W188-LP-28 :8080 离线退避 10s：窗口内零出站且秒回，超窗再探；同轮只探一次 8080', async () => {
  resetLowPowerRuntimeState();
  assert.equal(LMC_OFFLINE_BACKOFF_MS, 10_000);
  let probes = 0;
  let clock = 1_700_000_000_000;
  const deps = makeDeps({ now: () => clock });
  const slow = { ...deps, probeLmc: async () => { probes += 1; await new Promise((r) => setTimeout(r, 120)); return { ...OFFLINE_LMC }; } };

  // ① 首轮：真探一次，离线即上退避。
  const first = await getLowPower(slow, { forceBackoff: true });
  assert.equal(probes, 1);
  assert.equal(first.lmcOnline, false);
  assert.equal(lowPowerCacheStats().backoffArmed, true);

  // ② 退避窗口内第二发：零出站、不等 120ms 超时、错误码可辨。
  const t0 = Date.now();
  const second = await getLowPower(slow, { forceBackoff: true });
  const elapsed = Date.now() - t0;
  assert.equal(probes, 1, '退避窗口内不得再对 :8080 出站');
  assert.equal(lowPowerCacheStats().backoffSuppressed, 1);
  assert.equal(second.lmcOnline, false);
  assert.equal(second.lastError, 'lmc_offline_backoff');
  assert.ok(elapsed < 1000, '退避命中不许再等 8080 超时（阈值远低于 1500ms 探针超时），实际 ' + elapsed + 'ms');

  // ③ 退避窗口再打一次仍是抑制。
  await getLowPower(slow, { forceBackoff: true });
  assert.equal(probes, 1);
  assert.equal(lowPowerCacheStats().backoffSuppressed, 2);

  // ④ 超窗后重新探活（可自愈）。
  clock += LMC_OFFLINE_BACKOFF_MS + 1;
  await getLowPower(slow, { forceBackoff: true });
  assert.equal(probes, 2, '退避超窗必须重新探活');

  // ⑤ 同轮只探一次 8080：桥在线 + active 端口即 8080 时，一轮也只 +1。
  resetLowPowerRuntimeState();
  let bridgeProbes = 0;
  const onlineDeps = {
    ...makeDeps(),
    probeLmc: async () => { bridgeProbes += 1; return { ...ONLINE_LMC }; },
    probeBridge: async () => true,
    fetchBridgeStatus: async () => ({ ok: true, mode: 'vrr', baseURL: 'http://127.0.0.1:8080/v1', tier: 'standby' }),
  };
  await getLowPower(onlineDeps, { forceBackoff: true });
  assert.equal(bridgeProbes, 1, '桥在线那一轮也只许探一次 8080（active 端点复用同一结果）');

  // ⑥ 静态接线：同轮 awareness 的 8080 探活必须复用 lmcP，不许再打第二发。
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server/data/local/low-power.ts'), 'utf8');
  assert.match(src, /probeAwareness\(\{\s*ports,\s*probeLmc:/, 'probeAwareness 必须注入复用式 probeLmc');
  assert.match(src, /port === ports\.localModel \? \(await lmcP\)\.online === true/, 'awareness 的 8080 探活必须复用 lmcP');
  assert.match(src, /lmc_offline_backoff/, '退避命中必须带可辨错误码');
  resetLowPowerRuntimeState();
});

console.log('');
if (failures > 0) {
  console.error('W17-LP-PLUGIN 回归：' + failures + ' 项失败');
  process.exit(1);
}
console.log('W17-LP-PLUGIN 回归全绿（' + passes + ' 项）');
