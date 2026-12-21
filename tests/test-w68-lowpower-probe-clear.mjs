// W68 · 低功耗选卡 / probe 残留 / standalone profile 回归
//
// 覆盖：
//   ① gpu-picker 必须等 close 再解析 stdout（Windows exit 早于 pipe 冲刷）
//   ② nvidia-smi ENOENT 时按 Windows 绝对路径兜底；显式 TARS_NVIDIA_SMI 不兜底
//   ③ cardsOnce 生产路径必须真查 queryGpuMem（不再因无 queryCards 直接 return []）
//   ④ llama-server 启动 spec 的 CUDA_VISIBLE_DEVICES 用 Best-Fit 选中卡 UUID
//   ⑤ probeModels 成功命中后清掉 stale 'probe:' 错误，并透出 selectedSource / activeBaseURL
//   ⑥ 8085/8084/8090 独立端点判 standalone，8080 才判 lmc；getLowPower 实况同口径
//
// 夹具纪律：全部用桩；不跑 nvidia-smi、不启动 llama-server、不写盘、不碰运行中的 :3210。

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import { parseGpuMemCsv, queryGpuMem } from '../server/data/local/gpu-picker.ts';
import {
  STANDALONE_MODELS,
  buildStandaloneLaunchSpec,
  getStandaloneModelsStatus,
} from '../server/data/local/standalone-llm.ts';
import { deriveLowPowerProfile, getLowPower } from '../server/data/local/low-power.ts';
import { createLowPowerCore } from '../qq-bridge/src/low-power.mjs';

const CSV = [
  '0, GPU-aaaa1111-2222-3333-4444-555566667777, NVIDIA GeForce RTX 3080, 24576, 10915, 13661',
  '1, GPU-bbbb1111-2222-3333-4444-555566667777, NVIDIA GeForce RTX 3080, 24576, 3132, 17122',
].join('\n');

const CARDS = parseGpuMemCsv(CSV);
assert.equal(CARDS.length, 2, 'CSV 夹具必须解析出两张卡');

const results = [];
let failed = 0;
async function test(name, run) {
  try {
    await run();
    results.push(`PASS ${name}`);
    console.log('PASS', name);
  } catch (error) {
    failed += 1;
    results.push(`FAIL ${name} — ${error?.message ?? error}`);
    console.error('FAIL', name, '—', error?.stack ?? error);
  }
}

/** 模拟 Windows 子进程：先 emit exit（stdout 还没 data），再 data，最后 close。 */
function fakeChild({ stdout = '', error = null } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.kill = () => {
    child.exitCode = 1;
    child.emit('close', 1, null);
    return true;
  };
  setTimeout(() => {
    if (error) {
      child.emit('error', error);
      child.emit('close', -1, null);
      return;
    }
    // 竞态复现：exit 先到，stdout 后到，close 最后到。
    child.emit('exit', 0, null);
    child.stdout.emit('data', Buffer.from(stdout, 'utf8'));
    child.exitCode = 0;
    child.emit('close', 0, null);
  }, 0);
  return child;
}

await test('W68-1 gpu-picker：exit 早于 stdout 冲刷时仍要等 close 并解析出卡', async () => {
  const cards = await queryGpuMem({
    env: {},
    spawn: () => fakeChild({ stdout: CSV }),
  });
  assert.equal(cards.length, 2, 'close 前已 exit 时不得读到空 stdout');
  assert.equal(cards[1].uuid, 'GPU-bbbb1111-2222-3333-4444-555566667777');
});

await test('W68-2 gpu-picker：ENOENT 走 Windows 绝对路径兜底；显式 TARS_NVIDIA_SMI 不兜底', async () => {
  const calls = [];
  const cards = await queryGpuMem({
    env: {},
    spawn: (exe) => {
      calls.push(exe);
      if (calls.length === 1) {
        const error = new Error('spawn nvidia-smi.exe ENOENT');
        error.code = 'ENOENT';
        return fakeChild({ error });
      }
      return fakeChild({ stdout: CSV });
    },
  });
  assert.equal(cards.length, 2, '兜底路径必须成功解析');
  assert.equal(calls[1], 'C:\\Windows\\System32\\nvidia-smi.exe', '第二跳应为 System32 绝对路径');

  const explicitCalls = [];
  const explicit = await queryGpuMem({
    env: { TARS_NVIDIA_SMI: 'D:\\custom\\nvidia-smi.exe' },
    spawn: (exe) => {
      explicitCalls.push(exe);
      const error = new Error('spawn ENOENT');
      error.code = 'ENOENT';
      return fakeChild({ error });
    },
  });
  assert.deepEqual(explicit, [], '显式路径失败必须回空');
  assert.equal(explicitCalls.length, 1, '显式 TARS_NVIDIA_SMI 不允许改试其他 exe');
});

await test('W68-3 cardsOnce：无 queryCards 时生产路径真调 queryGpuMem', async () => {
  let cardsCalls = 0;
  const status = await getStandaloneModelsStatus({
    env: { TARS_STANDALONE_MODELS_DIR: 'D:\\w68-missing-models' },
    platform: 'pc',
    lmcConfigPath: null,
    llamaServer: 'D:\\fake\\llama-server.exe',
    exists: () => false,
    walk: () => [],
    listDir: () => [],
    pickGpu: async () => ({ gpu: 'GPU-aaaa1111-2222-3333-4444-555566667777', note: 'stub', cards: CARDS, pickedCard: CARDS[0] }),
    queryGpuMem: async () => {
      cardsCalls += 1;
      return CARDS;
    },
  });
  assert.equal(status.ok, true);
  assert.equal(cardsCalls, 1, '生产路径必须调用真实/注入的 queryGpuMem 一次');
});

await test('W68-4 launch spec：Best-Fit 选中卡的 UUID 传给 CUDA_VISIBLE_DEVICES', async () => {
  const entry = STANDALONE_MODELS[0];
  const modelPath = `D:\\w68-models\\${entry.file}`;
  const mmprojPath = 'D:\\w68-models\\mmproj-F16.gguf';
  const result = await buildStandaloneLaunchSpec(
    {
      model: entry.file,
      modelPath,
      mmprojPath,
      port: 8085,
      ctxSize: 4096,
    },
    {
      lmcConfigPath: null,
      exists: (p) => p === modelPath || p === mmprojPath,
      sizeOf: (p) => (p === modelPath ? 10_600_000_000 : 500_000_000),
      listDir: () => [],
      walk: () => [],
      queryCards: async () => CARDS,
      pickGpu: async (_input, options) => ({
        gpu: options?.queryCards ? 'GPU-aaaa1111-2222-3333-4444-555566667777' : '',
        gpuIndex: '0',
        pickedCard: CARDS[0],
        cards: CARDS,
        note: 'best-fit stub',
      }),
    },
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.spec.env.CUDA_VISIBLE_DEVICES, 'GPU-aaaa1111-2222-3333-4444-555566667777');
  assert.equal(result.spec.env.CUDA_DEVICE_ORDER, 'PCI_BUS_ID');
});

await test('W68-5 probeModels：成功后清空 probe: 错误并透出 selectedSource/activeBaseURL', async () => {
  let modelCalls = 0;
  const core = createLowPowerCore({
    config: {
      mode: 'subtick',
      baseURL: 'http://127.0.0.1:8085/v1',
      standaloneEndpoints: [],
      timeoutMs: 500,
    },
    now: () => 1700000000000,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/models')) {
        modelCalls += 1;
        if (modelCalls === 1) return { ok: false, status: 500 };
        return { ok: true, json: async () => ({ data: [{ id: 'gemma-4-e4b-q4_k_m' }] }) };
      }
      throw new Error('unexpected fetch ' + url);
    },
  });

  await core.tick({ force: true });
  const failedStatus = core.getStatus();
  assert.match(String(failedStatus.lastError), /^probe:/, '首次全失败必须记 probe: 错误');

  await core.tick({ force: true });
  const okStatus = core.getStatus();
  assert.equal(okStatus.lastError, '', '命中后必须清掉 stale probe: 错误');
  assert.equal(okStatus.selectedSource, 'standalone');
  assert.equal(okStatus.activeBaseURL, 'http://127.0.0.1:8085/v1');
  assert.equal(okStatus.activeModel, 'gemma-4-e4b-q4_k_m');
});

await test('W68-6 deriveLowPowerProfile：8085/8084/8090 standalone，8080 lmc', () => {
  const p8085 = deriveLowPowerProfile({ mode: 'vrr', localModel: '', baseURL: 'http://127.0.0.1:8085/v1' });
  assert.deepEqual(p8085, { profile: 'standalone', standalonePort: 8085 });

  const p8084 = deriveLowPowerProfile({ mode: 'vrr', activeEndpointBaseURL: 'http://localhost:8084/v1' });
  assert.deepEqual(p8084, { profile: 'standalone', standalonePort: 8084 });

  const p8090 = deriveLowPowerProfile({ mode: 'vrr', baseURL: 'http://127.0.0.1:8090/v1' });
  assert.deepEqual(p8090, { profile: 'standalone', standalonePort: 8090 });

  const p8080 = deriveLowPowerProfile({ mode: 'vrr', baseURL: 'http://127.0.0.1:8080/v1' });
  assert.deepEqual(p8080, { profile: 'lmc', standalonePort: null });

  const pExplicit = deriveLowPowerProfile({ mode: 'vrr', localModel: 'standalone:8085' });
  assert.deepEqual(pExplicit, { profile: 'standalone', standalonePort: 8085 });
});

await test('W68-7 getLowPower 实况口径：config 8085 + 探测 gemma 必须 standalone 且 resolvedModel 正确', async () => {
  const snapshot = await getLowPower({
    probeBridge: async () => true,
    probeLmc: async (port) => (port === 8085
      ? { online: true, detectedModels: ['gemma-4-e4b-q4_k_m'], activeModel: 'gemma-4-e4b-q4_k_m', error: null }
      : { online: false, detectedModels: [], activeModel: null, error: 'offline' }),
    readConfig: () => ({
      mode: 'vrr',
      model: 'auto',
      localModel: '',
      baseURL: 'http://127.0.0.1:8085/v1',
      standaloneEndpoints: [],
    }),
    discover: async () => ({ localModels: [], gpuSelection: {} }),
    standalone: async () => ({ standaloneSpecs: [], standaloneManaged: [], standaloneError: null }),
    fetchBridgeStatus: async () => ({
      ok: true,
      mode: 'vrr',
      baseURL: 'http://127.0.0.1:8085/v1',
      selectedSource: 'none',
      detectedModels: [],
      activeModel: null,
      lastError: 'probe: fetch failed',
      notes: [],
      stats: {},
    }),
  });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.profile, 'standalone', '8085 独立端口不得再判 LMC');
  assert.equal(snapshot.standalonePort, 8085);
  assert.equal(snapshot.resolvedModel, 'gemma-4-e4b-q4_k_m');
  assert.equal(snapshot.activeEndpointBaseURL, 'http://127.0.0.1:8085/v1');
});

if (failed > 0) {
  console.error(`\n${failed} FAIL / ${results.length} total`);
  process.exitCode = 1;
} else {
  console.log(`\nALL PASS · ${results.length} cases · ${fileURLToPath(import.meta.url)}`);
}
