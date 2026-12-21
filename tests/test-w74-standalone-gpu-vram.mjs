// W74 · 独立小模型 Best-Fit 选卡 / 96K 默认 / KV·层数·显存上限卸载
//
// 夹具纪律：全部用桩；不跑 nvidia-smi、不启动 llama-server、不碰 :8084 / :8085 / :3210。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_CTX_SIZE,
  DEFAULT_GPU_LAYERS,
  STANDALONE_MODELS,
  adjustStandaloneNeedMiB,
  buildStandaloneLaunchSpec,
  standaloneParamsSummary,
} from '../server/data/local/standalone-llm.ts';
import { pickFromCards } from '../server/data/local/gpu-picker.ts';
import {
  LOW_POWER_DEFAULTS,
  normalizeLowPowerPatch,
  readLocalLowPowerConfig,
  saveLowPowerConfig,
} from '../server/data/local/low-power.ts';

const ENTRY = STANDALONE_MODELS[0];
const MODEL_PATH = 'D:\\w74-models\\' + ENTRY.file;
const MMPROJ_PATH = 'D:\\w74-models\\mmproj-F16.gguf';
const CARDS = [
  { index: '0', uuid: 'GPU-aaaa1111-2222-3333-4444-555566667777', name: 'RTX 4090 A', total: 24564, used: 1000, free: 19300 },
  { index: '1', uuid: 'GPU-bbbb1111-2222-3333-4444-555566667777', name: 'RTX 4090 B', total: 24564, used: 7400, free: 17100 },
];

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

function makeSpecDeps(overrides = {}) {
  return {
    lmcConfigPath: null,
    estimateNeed: () => 10800,
    exists: (p) => p === MODEL_PATH || p === MMPROJ_PATH,
    sizeOf: (p) => (p === MODEL_PATH ? 10_600_000_000 : 500_000_000),
    listDir: () => [],
    walk: () => [],
    queryCards: async () => CARDS,
    pickGpu: async (input) => {
      const picked = pickFromCards(CARDS, input.needMiB).pickedCard;
      return { gpu: picked.uuid, pickedCard: picked, cards: CARDS, note: 'best-fit stub' };
    },
    ...overrides,
  };
}

await test('W74-1 Best-Fit：两张卡都放得下时塞进余量更小的 GPU 1，并显式锁单卡', async () => {
  const result = await buildStandaloneLaunchSpec(
    { model: ENTRY.id, modelPath: MODEL_PATH, mmprojPath: MMPROJ_PATH },
    makeSpecDeps(),
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.spec.gpuUuid, CARDS[1].uuid, '必须选 free 更小的 GPU 1，而不是空卡 GPU 0');
  assert.equal(result.spec.gpuIndex, '1');
  assert.equal(result.spec.env.CUDA_VISIBLE_DEVICES, CARDS[1].uuid);
  assert.equal(result.spec.env.CUDA_DEVICE_ORDER, 'PCI_BUS_ID');
  const a = result.spec.args;
  assert.equal(a[a.indexOf('--split-mode') + 1], 'none');
  assert.equal(a[a.indexOf('--device') + 1], 'CUDA0');
});

await test('W74-2 默认 96K（98304），摘要不再写死 128K', async () => {
  assert.equal(DEFAULT_CTX_SIZE, 98304);
  assert.equal(LOW_POWER_DEFAULTS.standaloneCtxSize, 98304);
  const result = await buildStandaloneLaunchSpec(
    { model: ENTRY.id, modelPath: MODEL_PATH, mmprojPath: MMPROJ_PATH },
    makeSpecDeps(),
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.spec.ctxSize, 98304);
  const a = result.spec.args;
  assert.equal(a[a.indexOf('--ctx-size') + 1], '98304');
  assert.match(standaloneParamsSummary(result.spec), /^96K/);
  assert.doesNotMatch(standaloneParamsSummary(result.spec), /128K/);
});

await test('W74-3 no-kv-offload / n-gpu-layers / vram 上限全部落到 argv，且 needMiB 联动下调', async () => {
  const result = await buildStandaloneLaunchSpec(
    {
      model: ENTRY.id,
      modelPath: MODEL_PATH,
      mmprojPath: MMPROJ_PATH,
      ctxSize: 65536,
      noKvOffload: true,
      gpuLayers: 24,
      vramLimitMiB: 8000,
    },
    makeSpecDeps(),
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.spec.noKvOffload, true);
  assert.equal(result.spec.gpuLayers, 24);
  assert.equal(result.spec.vramLimitMiB, 8000);
  assert.ok(result.spec.needMiB <= 8000, '显存上限必须收口 needMiB');
  const a = result.spec.args;
  assert.ok(a.includes('--no-kv-offload'));
  assert.equal(a[a.indexOf('--n-gpu-layers') + 1], '24');
  assert.equal(a[a.indexOf('--fit') + 1], 'on');
  assert.equal(a[a.indexOf('--fit-target') + 1], String(CARDS[1].total - 8000));
  assert.match(standaloneParamsSummary(result.spec), /64K/);
  assert.match(standaloneParamsSummary(result.spec), /no-kv-offload/);
  assert.match(standaloneParamsSummary(result.spec), /ngl=24/);
});

await test('W74-4 越界参数必须拒绝，0 层 / 0 上限仍合法', async () => {
  assert.equal(adjustStandaloneNeedMiB(10800, { ctxSize: 98304 }) > 512, true);
  assert.equal(adjustStandaloneNeedMiB(10800, { gpuLayers: 0 }), 512);
  const badCtx = await buildStandaloneLaunchSpec(
    { model: ENTRY.id, modelPath: MODEL_PATH, ctxSize: 200000 },
    makeSpecDeps(),
  );
  assert.equal(badCtx.ok, false);
  assert.equal(badCtx.error, 'invalid_ctx');
  const badLayers = await buildStandaloneLaunchSpec(
    { model: ENTRY.id, modelPath: MODEL_PATH, gpuLayers: 1000 },
    makeSpecDeps(),
  );
  assert.equal(badLayers.ok, false);
  assert.equal(badLayers.error, 'invalid_gpu_layers');
  const badVram = await buildStandaloneLaunchSpec(
    { model: ENTRY.id, modelPath: MODEL_PATH, vramLimitMiB: -1 },
    makeSpecDeps(),
  );
  assert.equal(badVram.ok, false);
  assert.equal(badVram.error, 'invalid_vram_limit');
  const badKv = await buildStandaloneLaunchSpec(
    { model: ENTRY.id, modelPath: MODEL_PATH, noKvOffload: 'yes' },
    makeSpecDeps(),
  );
  assert.equal(badKv.ok, false);
  assert.equal(badKv.error, 'invalid_no_kv_offload');

  const zero = await buildStandaloneLaunchSpec(
    { model: ENTRY.id, modelPath: MODEL_PATH, gpuLayers: 0, vramLimitMiB: 0 },
    makeSpecDeps(),
  );
  assert.equal(zero.ok, true, JSON.stringify(zero));
  assert.equal(zero.spec.gpuLayers, 0);
  assert.equal(zero.spec.vramLimitMiB, 0);
});

await test('W74-5 配置 patch：接受 96K/布尔/0 层/0 上限，拒绝越界与错误类型', () => {
  const ok = normalizeLowPowerPatch({
    standaloneCtxSize: 98304,
    standaloneNoKvOffload: true,
    standaloneGpuLayers: 24,
    standaloneVramLimitMiB: 0,
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.patch.standaloneCtxSize, 98304);
  assert.equal(ok.patch.standaloneNoKvOffload, true);
  assert.equal(ok.patch.standaloneGpuLayers, 24);
  assert.equal(ok.patch.standaloneVramLimitMiB, 0);

  const nulls = normalizeLowPowerPatch({ standaloneGpuLayers: null, standaloneVramLimitMiB: null });
  assert.equal(nulls.ok, true, JSON.stringify(nulls));
  assert.equal(nulls.patch.standaloneGpuLayers, DEFAULT_GPU_LAYERS);
  assert.equal(nulls.patch.standaloneVramLimitMiB, 0);

  const bad = normalizeLowPowerPatch({ standaloneCtxSize: 131073 });
  assert.equal(bad.ok, false);
  assert.equal(bad.field, 'standaloneCtxSize');
  const badKv = normalizeLowPowerPatch({ standaloneNoKvOffload: 'true' });
  assert.equal(badKv.ok, false);
  assert.equal(badKv.field, 'standaloneNoKvOffload');
});

await test('W74-6 配置落盘/读回：socialV2.lowPower 持久化 96K 与卸载参数', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w74-lowpower-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ socialV2: { lowPower: {} } }), 'utf8');
  const saved = await saveLowPowerConfig({
    standaloneCtxSize: 98304,
    standaloneNoKvOffload: true,
    standaloneGpuLayers: 24,
    standaloneVramLimitMiB: 8000,
  }, { configFile: file });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const read = readLocalLowPowerConfig(file);
  assert.equal(read.standaloneCtxSize, 98304);
  assert.equal(read.standaloneNoKvOffload, true);
  assert.equal(read.standaloneGpuLayers, 24);
  assert.equal(read.standaloneVramLimitMiB, 8000);
});

if (failures > 0) {
  console.error(`W74 回归失败：${failures} 项 FAIL`);
  process.exitCode = 1;
} else {
  console.log('W74 回归全绿：6 项 PASS');
}
