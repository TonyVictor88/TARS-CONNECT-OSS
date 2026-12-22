// W71 回归：切到机械模式 / 关闭 / LMC 时，前后端统一收回本服务托管的独立小模型。
//
// 钉住四件事：
//   ① POST /api/low-power 的 off / subtick / vrr+localModel:'' 触发 stop；vrr+standalone:<port> 与 start 不误停；
//   ② POST /api/low-power/stop（生命周期 stop）同样触发收回；
//   ③ 真实 stopStandaloneModel({}) 对 adopted 外部进程只摘表、绝不 kill；只 kill 本服务 spawned 的 pid；
//   ④ plugins/low-power/ui.js 里 off / mechanical / lmc / runMode 全部经唯一 helper，停止循环只出现一次。
//
// 夹具纪律：后端全部注入桩；真实 stop 用假 spawn / 假 pid，不启动任何进程、不碰用户 :3210。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  handleLowPowerLifecycle,
  handleLowPowerPost,
} from '../server/routes/low-power-ops.ts';
import { issueBoundToken } from '../server/plugins/runtime.ts';
import {
  STANDALONE_MODELS,
  listManagedModels,
  resetManagedModels,
  startStandaloneModel,
  stopStandaloneModel,
} from '../server/data/local/standalone-llm.ts';

let failures = 0;
async function test(name, run) {
  try {
    await run();
    console.log('PASS', name);
  } catch (error) {
    failures += 1;
    console.error('FAIL', name, '—', error?.stack ?? error);
  }
}

/* ---------------- HTTP 夹具 ---------------- */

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

function newToken() {
  return issueBoundToken('low-power', 'low-power').token;
}

const SNAP_STANDALONE = {
  mode: 'vrr',
  localModel: 'standalone:8085',
  activeModel: 'LMC-A',
  detectedModels: ['LMC-A'],
  lmcOnline: true,
};

function makeBackendDeps(overrides = {}) {
  const state = { stopCalls: 0, stopInputs: [] };
  const deps = {
    snapshot: async () => ({ ...SNAP_STANDALONE }),
    proxyPost: async (body) => ({
      ok: true,
      via: 'bridge',
      response: { ok: true, mode: body.mode, localModel: body.localModel, applied: body, rejected: [] },
    }),
    stop: async (input) => {
      state.stopCalls += 1;
      state.stopInputs.push(input);
      return { ok: true, stopped: 2, models: ['qwen3.5-9b-q8_0', 'gemma-4-e4b-q4_k_m'] };
    },
    ...overrides,
  };
  return { deps, state };
}

async function postLowPower(body, deps) {
  const res = makeRes();
  await handleLowPowerPost(makeReq({ headers: { 'x-tars-token': newToken() }, body }), res, deps);
  return { status: res.status, body: JSON.parse(res.body) };
}

async function life(action, deps, url = `/api/low-power/${action}`) {
  const res = makeRes();
  await handleLowPowerLifecycle(makeReq({ url, headers: { 'x-tars-token': newToken() }, body: {} }), res, action, deps);
  return { status: res.status, body: JSON.parse(res.body) };
}

/* ---------------- ① / ② 后端契约 ---------------- */

await test('W71-RC-1 从 standalone:8085 切 subtick / off / vrr+空 localModel 都收回；vrr+standalone 不误停', async () => {
  const cases = [
    ['subtick', { mode: 'subtick' }, 1],
    ['off', { mode: 'off' }, 1],
    ['vrr 回 LMC（localModel 空串）', { mode: 'vrr', localModel: '' }, 1],
    ['vrr 停留 standalone:8085', { mode: 'vrr', localModel: 'standalone:8085' }, 0],
    ['vrr 停留 standalone:8085 + triggerNow', { mode: 'vrr', localModel: 'standalone:8085', triggerNow: true }, 0],
  ];
  for (const [name, body, expectCalls] of cases) {
    const { deps, state } = makeBackendDeps();
    const out = await postLowPower(body, deps);
    assert.equal(out.status, 200, `${name} 应 200：${JSON.stringify(out.body)}`);
    assert.equal(out.body.ok, true, `${name} 应成功`);
    assert.equal(state.stopCalls, expectCalls, `${name} 的 stop 调用次数`);
    if (expectCalls === 1) {
      assert.equal(out.body.standaloneStopped, 2, `${name} 应回带停掉数量`);
    } else {
      assert.equal('standaloneStopped' in out.body, false, `${name} 不得凭空回带 standaloneStopped`);
    }
  }
});

await test('W71-RC-2 桥离线本地落盘路径同样收回，并回带 standaloneStopped', async () => {
  const { deps, state } = makeBackendDeps({
    proxyPost: async () => ({ ok: false, error: 'bridge_offline' }),
    saveConfig: async () => ({ ok: true, config: { mode: 'subtick' }, backup: 'x.bak' }),
  });
  const out = await postLowPower({ mode: 'subtick' }, deps);
  assert.equal(out.status, 200);
  assert.equal(out.body.via, 'config');
  assert.equal(state.stopCalls, 1);
  assert.equal(out.body.standaloneStopped, 2);
});

await test('W71-RC-3 生命周期 stop 收回；start 不误停', async () => {
  {
    const { deps, state } = makeBackendDeps();
    const out = await life('stop', deps);
    assert.equal(out.status, 200);
    assert.equal(out.body.mode, 'off');
    assert.equal(out.body.portsReleased, true);
    assert.equal(state.stopCalls, 1, 'stop 动作必须收回托管小模型');
    assert.equal(out.body.standaloneStopped, 2);
  }
  {
    const { deps, state } = makeBackendDeps({
      snapshot: async () => ({ mode: 'off', lmcOnline: true, activeModel: 'LMC-A', detectedModels: ['LMC-A'] }),
    });
    const out = await life('start', deps);
    assert.equal(out.status, 200);
    assert.equal(out.body.mode, 'vrr');
    assert.equal(state.stopCalls, 0, 'start 是进入 vrr，不得收回小模型');
    assert.equal('standaloneStopped' in out.body, false);
  }
});

/* ---------------- ③ 真实 stopStandaloneModel 守卫 ---------------- */

const DIR = 'D:\\w71-models';
const MODEL = STANDALONE_MODELS[0];
const MODEL_PATH = path.join(DIR, MODEL.file);
const LLAMA_EXE = 'D:\\w71-tools\\llama-server.exe';
const CARDS = [{ index: '0', uuid: 'GPU-W71', name: 'RTX 4090', total: 24564, used: 1000, free: 23564 }];

function fakeManagerDeps(overrides = {}) {
  const files = new Map([[MODEL_PATH, 11_200_000_000], [LLAMA_EXE, 1]]);
  return {
    env: { TARS_STANDALONE_MODELS_DIR: DIR },
    exists: (p) => files.has(p),
    sizeOf: (p) => (files.has(p) ? files.get(p) : null),
    listDir: (d) => (d === DIR ? [MODEL.file] : []),
    walk: () => [MODEL_PATH],
    queryGpuMem: async () => CARDS,
    llamaServer: LLAMA_EXE,
    lmcConfigPath: null,
    startupWaitMs: 0,
    ...overrides,
  };
}

function fakeChild(pid) {
  return {
    pid,
    on(event, fn) { if (event === 'exit') this.exit = fn; },
    stdout: { on() {} },
    stderr: { on() {} },
  };
}

await test('W71-RC-4 adopted 外部进程只摘表不 kill；spawned 进程才 kill', async () => {
  resetManagedModels();
  const adopted = await startStandaloneModel(
    { model: MODEL.id, port: 8084 },
    fakeManagerDeps({
      probePort: async () => true,
      probeHealth: async () => true,
      pidOfPort: () => 777001,
    }),
  );
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.equal(adopted.adopted, true, '端口已有健康同款模型 ⇒ 必须走 adopt');
  assert.equal(listManagedModels().length, 1);

  const killed = [];
  const outAdopted = stopStandaloneModel({}, { kill: (pid) => { killed.push(pid); return true; } });
  assert.equal(outAdopted.ok, true);
  assert.equal(outAdopted.stopped, 1);
  assert.deepEqual(killed, [], 'adopted 记录绝不能 kill 外部进程');
  assert.equal(listManagedModels().length, 0, 'adopted 记录必须摘表，避免继续占端口');

  resetManagedModels();
  const child = fakeChild(777002);
  const spawned = await startStandaloneModel(
    { model: MODEL.id, port: 8084 },
    fakeManagerDeps({
      probePort: async () => false,
      probeHealth: async () => false,
      spawn: () => child,
    }),
  );
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  assert.equal(spawned.adopted, undefined);
  assert.equal(listManagedModels().length, 1);

  const killedSpawned = [];
  const outSpawned = stopStandaloneModel({}, { kill: (pid) => { killedSpawned.push(pid); child.exit(0); return true; } });
  assert.equal(outSpawned.ok, true);
  assert.equal(outSpawned.stopped, 1);
  assert.deepEqual(killedSpawned, [777002], '本服务 spawn 的 pid 才允许 kill');
  assert.equal(listManagedModels().length, 0);
  resetManagedModels();
});

/* ---------------- ④ 前端结构：唯一 helper + 所有离开路径 ---------------- */

await test('W71-RC-5 ui.js 所有离开小模型路径统一走 stopRunningStandalone，停止循环只一份', () => {
  const uiPath = fileURLToPath(new URL('../plugins/low-power/ui.js', import.meta.url));
  const src = fs.readFileSync(uiPath, 'utf8');

  assert.equal(
    (src.match(/action: 'stop'/g) || []).length,
    1,
    "停止 action 只允许出现在唯一 helper 内，不能在各分支重复写循环",
  );
  assert.match(src, /async function stopRunningStandalone\(ctx, st\)/);

  const helperStart = src.indexOf('async function stopRunningStandalone');
  const helperEnd = src.indexOf('\nasync function ', helperStart + 1);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, 'helper 函数体必须可定位');
  const helper = src.slice(helperStart, helperEnd);
  assert.match(helper, /standaloneSnapshot\(/);
  assert.match(helper, /m\.status !== 'running' && m\.status !== 'starting'/);
  assert.match(helper, /postStandalone\(ctx, \{ action: 'stop'/);

  const runModeBlock = src.slice(src.indexOf('const runMode = async (target)'), src.indexOf('const canModel'));
  assert.match(runModeBlock, /stopRunningStandalone\(ctx, st\)/, 'runMode(off/subtick) 必须走 helper');

  const offBlock = src.slice(src.indexOf("if (profileKey === 'off')"), src.indexOf("if (profileKey === 'mechanical')"));
  assert.match(offBlock, /stopRunningStandalone\(ctx, st\)/, 'off 档必须走 helper');

  const mechBlock = src.slice(src.indexOf("if (profileKey === 'mechanical')"), src.indexOf("if (profileKey === 'lmc')"));
  assert.match(mechBlock, /stopRunningStandalone\(ctx, st\)/, 'mechanical 档必须走 helper');

  const lmcBlock = src.slice(src.indexOf("if (profileKey === 'lmc')"), src.indexOf('st.wantStandalone = true', src.indexOf("if (profileKey === 'lmc')")));
  assert.match(lmcBlock, /stopRunningStandalone\(ctx, st\)/, 'lmc 档必须走 helper');
  assert.doesNotMatch(lmcBlock, /for \(const m of .*models\)/, 'lmc 档不得再保留 W64 的重复循环');

  assert.equal(
    (src.match(/await stopRunningStandalone\(ctx, st\)/g) || []).length,
    4,
    'off / mechanical / lmc / runMode 共 4 处调用同一 helper',
  );
});

/* ---------------- 收尾 ---------------- */

if (failures > 0) {
  console.error(`W71 回归失败：${failures} 项 FAIL`);
  process.exitCode = 1;
} else {
  console.log('W71 回归全绿：5 项 PASS');
}
