// W37-D 回归（卡 261123194651-ddd8 / 线 L-261123-5EC4；W45 扩到 13 项；W47 扩到 18 项）
//
// 钉住 H 件：
//   ① catalog 解析：id / gguf 文件名 / 别名 / 族名都能命中，未知模型给 unknown_model；
//   ② Best-Fit 选卡：Qwen3.5-9B(10800MiB) 只落在放得下的卡上，余量最小者优先（把大空卡留给大模型）；
//   ③ mmproj 自动配对：同目录家族词命中即挂 --mmproj（W45：子目录里唯一/无混放的 mmproj-BF16/F16 也直接配对）；
//   ④ Strictly Non-LMC：8080 / 8083 硬拒，非独立档端口（9000）也拒；
//   ⑤ 公网 / 0.0.0.0 绑定一律拒，127.0.0.1 与 localhost 放行；
//   ⑥ 缺文件 / 缺路径 / 显式 mmproj 不存在：回结构化 error，绝不抛；
//   ⑦ checkAndroidFit：availRam<2500 时对 Gemma-4-E4B 给 LMK 告警并推荐 Qwen3-1.7B / subtick；
//   ⑧ 选卡异常与「全卡不够」都不崩：gpuNote 说清楚，接口仍回 ok:true（预检不阻塞人工判断）；
//   ⑨ W45：CUDA_VISIBLE_DEVICES 传 UUID + PCI_BUS_ID；子目录 mmproj 配对；托管 start/stop 全生命周期（mock spawn）。
//
// 夹具纪律：全部用桩（不跑 nvidia-smi、不读真实模型目录、不启动任何进程、绝不碰 LMC）。
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ANDROID_MIN_AVAIL_MIB,
  DEFAULT_CTX_SIZE,
  FORBIDDEN_PORTS,
  LLAMA_ROOT_LMC,
  LLAMA_ROOT_PROJECTS,
  LMC_LAUNCH_DEFAULTS,
  STANDALONE_DEFAULT_PORT_BY_MODEL,
  STANDALONE_MODELS,
  STANDALONE_PORTS,
  buildStandaloneCommand,
  buildStandaloneLaunchSpec,
  checkAndroidFit,
  getStandaloneModelsStatus,
  llamaServerVersionLabel,
  pairMmproj,
  readLmcLaunchDefaults,
  resetManagedModels,
  resolveLlamaServer,
  resolveStandaloneModel,
  startStandaloneModel,
  stopStandaloneModel,
} from './data/local/standalone-llm.ts';

const MODULE_PATH = fileURLToPath(new URL('./data/local/standalone-llm.ts', import.meta.url));
const DIR = 'D:\\w37-models';
const MIB = 1024 * 1024;
const fileIn = (name) => path.join(DIR, name);

/** 三张卡：0 号几乎满、1 号大余量、2 号中等余量（用来验 best-fit「填满高负载」）。 */
const CARDS = [
  { index: '0', uuid: 'GPU-0000-aaaa', name: 'RTX 4090', total: 24564, used: 22000, free: 2564 },
  { index: '1', uuid: 'GPU-1111-bbbb', name: 'RTX 3090', total: 24576, used: 12000, free: 12576 },
  { index: '2', uuid: 'GPU-2222-cccc', name: 'RTX 3080', total: 10240, used: 1000, free: 9240 },
];

const QWEN_FILE = fileIn(STANDALONE_MODELS[0].file);
const GEMMA_FILE = fileIn(STANDALONE_MODELS[1].file);
const MMPROJ_FILE = fileIn('mmproj-gemma-4-E4B-f16.gguf');

/** 假文件系统 + 假显卡（全部可注入，零真实副作用）。 */
function fakeDeps({
  files = {},
  listing = {},
  cards = CARDS,
  pickGpu = null,
} = {}) {
  const sizes = new Map(Object.entries(files));
  const deps = {
    exists: (p) => sizes.has(p),
    sizeOf: (p) => (sizes.has(p) ? sizes.get(p) : null),
    listDir: (d) => listing[d] ?? [],
    env: {},
    queryCards: async () => cards,
    lmcConfigPath: null,
  };
  if (pickGpu) deps.pickGpu = pickGpu;
  return deps;
}

/** 默认文件集：Qwen 9B 约 9.9GiB、Gemma + 配套 mmproj。 */
function baseFiles() {
  return {
    [QWEN_FILE]: 10_600_000_000,
    [GEMMA_FILE]: 5_400_000_000,
    [MMPROJ_FILE]: 600 * MIB,
  };
}

function baseListing() {
  return {
    [DIR]: [
      STANDALONE_MODELS[0].file,
      STANDALONE_MODELS[1].file,
      'mmproj-gemma-4-E4B-f16.gguf',
      'mmproj-Qwen3.5-9B-f16.gguf',
    ],
  };
}

/* W45：真实盘形态（每个模型各自子目录 + 不带家族词的 mmproj-BF16/F16）+ 托管桩。 */
const SUB_DIR = path.join(DIR, 'models');
const QWEN_DIR = path.join(SUB_DIR, 'Qwen3.5-9B-GGUF');
const GEMMA_DIR = path.join(SUB_DIR, 'gemma-4-E4B-it-GGUF');
const LLAMA_EXE = 'D:\\fake\\llama-server.exe';

function managerDeps(overrides = {}) {
  const files = {
    [path.join(QWEN_DIR, STANDALONE_MODELS[0].file)]: 10_600_000_000,
    [path.join(QWEN_DIR, 'mmproj-BF16.gguf')]: 600 * MIB,
    [path.join(GEMMA_DIR, STANDALONE_MODELS[1].file)]: 5_400_000_000,
    [path.join(GEMMA_DIR, 'mmproj-F16.gguf')]: 500 * MIB,
    [LLAMA_EXE]: 1,
  };
  const listing = {
    [QWEN_DIR]: [STANDALONE_MODELS[0].file, 'mmproj-BF16.gguf'],
    [GEMMA_DIR]: [STANDALONE_MODELS[1].file, 'mmproj-F16.gguf'],
  };
  return {
    env: { TARS_STANDALONE_MODELS_DIR: SUB_DIR },
    exists: (p) => Object.prototype.hasOwnProperty.call(files, p),
    sizeOf: (p) => (Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null),
    listDir: (d) => listing[d] ?? [],
    walk: () => Object.keys(files).filter((p) => p !== LLAMA_EXE),
    queryCards: async () => CARDS,
    llamaServer: LLAMA_EXE,
    probePort: async () => false,
    probeHealth: async () => false,
    lmcConfigPath: null,
    ...overrides,
  };
}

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

await test('W37-D-1 catalog 解析：id / 文件名 / 别名 / 族名命中，未知给 null', () => {
  assert.equal(resolveStandaloneModel('qwen3.5-9b-q8_0').id, 'qwen3.5-9b-q8_0');
  assert.equal(resolveStandaloneModel('Qwen3.5-9B-Q8_0.gguf').id, 'qwen3.5-9b-q8_0');
  assert.equal(resolveStandaloneModel('x/y/Qwen3.5-9B-Q8_0.gguf').id, 'qwen3.5-9b-q8_0');
  assert.equal(resolveStandaloneModel('qwen3.5').id, 'qwen3.5-9b-q8_0');
  assert.equal(resolveStandaloneModel('gemma-4-E4B-it-Q4_K_M.gguf').id, 'gemma-4-e4b-q4_k_m');
  assert.equal(resolveStandaloneModel('gemma').id, 'gemma-4-e4b-q4_k_m');
  assert.equal(resolveStandaloneModel('llama-3-8b'), null);
  assert.equal(resolveStandaloneModel(''), null);
  assert.equal(resolveStandaloneModel(null), null);
  assert.equal(STANDALONE_MODELS.length, 2);
  assert.deepEqual(STANDALONE_PORTS, [8084, 8085, 8090]);
  assert.deepEqual(FORBIDDEN_PORTS, [8080, 8083]);
});

await test('W37-D-2 Qwen3.5-9B：默认 8084、best-fit 选放得下的紧卡、CUDA_VISIBLE_DEVICES 随卡', async () => {
  const res = await buildStandaloneLaunchSpec(
    { model: 'Qwen3.5-9B-Q8_0.gguf', modelsDir: DIR },
    fakeDeps({ files: baseFiles(), listing: {} }),
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  const spec = res.spec;
  assert.equal(spec.modelId, 'qwen3.5-9b-q8_0');
  assert.equal(spec.modelFile, STANDALONE_MODELS[0].file);
  assert.equal(spec.port, 8084);
  assert.equal(spec.host, '127.0.0.1');
  assert.equal(spec.needMiB, 10800, 'Qwen3.5-9B 走实测档位 10800MiB');
  assert.equal(spec.gpuIndex, '1', '10800MiB 只有 12576MiB 的卡放得下 → 选 1 号');
  assert.equal(spec.gpuUuid, 'GPU-1111-bbbb', '对外传 UUID，不传 smi index');
  assert.equal(spec.env.CUDA_VISIBLE_DEVICES, 'GPU-1111-bbbb', 'W45：CUDA_VISIBLE_DEVICES 必须传 UUID（多卡序错位防护）');
  assert.equal(spec.env.CUDA_DEVICE_ORDER, 'PCI_BUS_ID', 'W45：固定 PCI 总线序，与 UUID 口径一致');
  assert.match(String(spec.gpuNote), /free=12576/);
  assert.equal(spec.mmprojPath, null, 'Qwen 目录里没列 mmproj ⇒ 不挂');
  assert.deepEqual(Object.keys(spec).sort(), [
    'args', 'env', 'gpuIndex', 'gpuNote', 'gpuUuid', 'host', 'mmprojPath', 'modelFile',
    'modelId', 'modelPath', 'needMiB', 'port',
  ].sort());
  assert.equal(spec.args[0], '--model');
  assert.equal(spec.args[1], QWEN_FILE);
  assert.ok(spec.args.includes('--port') && spec.args.includes('8084'));
  assert.ok(spec.args.includes('--n-gpu-layers'));
  assert.ok(spec.args.includes(String(DEFAULT_CTX_SIZE)));
});

await test('W37-D-3 Gemma + mmproj 自动配对：挂 --mmproj，needMiB 追加投影占用，选更紧的卡', async () => {
  const res = await buildStandaloneLaunchSpec(
    { model: 'gemma-4-E4B-it-Q4_K_M.gguf', modelsDir: DIR },
    fakeDeps({ files: baseFiles(), listing: baseListing() }),
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  const spec = res.spec;
  assert.equal(spec.modelId, 'gemma-4-e4b-q4_k_m');
  assert.equal(spec.mmprojPath, MMPROJ_FILE, '同目录家族词命中的 mmproj 要自动配上');
  // 6400（Gemma 实测档）+ ceil(600*1.15)=690 → 7090；放得下的卡是 12576 与 9240 ⇒ best-fit 取 9240
  assert.equal(spec.needMiB, 6400 + Math.ceil(600 * 1.15));
  assert.equal(spec.gpuIndex, '2', '7090MiB 放得下的里余量最小是 9240MiB 的 2 号');
  assert.equal(spec.env.CUDA_VISIBLE_DEVICES, 'GPU-2222-cccc', 'W45：同样按 UUID 传卡');
  assert.equal(spec.env.CUDA_DEVICE_ORDER, 'PCI_BUS_ID');
  const i = spec.args.indexOf('--mmproj');
  assert.ok(i > 0, 'args 必须带 --mmproj');
  assert.equal(spec.args[i + 1], MMPROJ_FILE);

  // 同目录混放了别的家族 gguf + 本家族 mmproj ⇒ 只配对本家族那份（不误挂别人的）
  assert.equal(pairMmproj(DIR, STANDALONE_MODELS[0], {
    listDir: () => ['Qwen3.5-9B-Q8_0.gguf', 'gemma-4-E4B-it-Q4_K_M.gguf', 'mmproj-gemma-4-E4B-f16.gguf'],
    exists: () => true,
    sizeOf: () => 1,
  }), null, '混放 Gemma 家族时不得把 Gemma 投影挂给 Qwen');
  assert.equal(pairMmproj(DIR, STANDALONE_MODELS[1], {
    listDir: () => ['Qwen3.5-9B-Q8_0.gguf', 'gemma-4-E4B-it-Q4_K_M.gguf', 'mmproj-gemma-4-E4B-f16.gguf'],
    exists: () => true,
    sizeOf: () => 1,
  }), MMPROJ_FILE);
});

await test('W37-D-4 Strictly Non-LMC：8080 / 8083 硬拒，非独立档端口也拒', async () => {
  for (const port of FORBIDDEN_PORTS) {
    const res = await buildStandaloneLaunchSpec(
      { model: 'gemma', modelsDir: DIR, port },
      fakeDeps({ files: baseFiles(), listing: baseListing() }),
    );
    assert.equal(res.ok, false);
    assert.equal(res.error, 'port_conflict');
    assert.match(res.detail, /8080=LMC|8083=ninfermax/);
  }
  for (const port of [9881, 9000, 3210, 3100]) {
    const res = await buildStandaloneLaunchSpec(
      { model: 'gemma', modelsDir: DIR, port, modelPath: GEMMA_FILE },
      fakeDeps({ files: baseFiles(), listing: baseListing() }),
    );
    assert.equal(res.ok, false, `端口 ${port} 必须被拒`);
    assert.equal(res.error, 'port_not_standalone');
  }
  // 允许档里另两档可起
  for (const port of [8085, 8090]) {
    const res = await buildStandaloneLaunchSpec(
      { model: 'gemma', modelPath: GEMMA_FILE, port },
      fakeDeps({ files: baseFiles(), listing: baseListing() }),
    );
    assert.equal(res.ok, true, `端口 ${port} 应放行`);
    assert.equal(res.spec.port, port);
  }
});

await test('W37-D-5 公网绑定一律拒，127.0.0.1 / localhost 放行', async () => {
  for (const host of ['0.0.0.0', '192.168.1.10', '10.0.0.5', 'example.com']) {
    const res = await buildStandaloneLaunchSpec(
      { model: 'gemma', modelPath: GEMMA_FILE, host },
      fakeDeps({ files: baseFiles(), listing: baseListing() }),
    );
    assert.equal(res.ok, false, `host ${host} 必须拒`);
    assert.equal(res.error, 'public_bind_refused');
  }
  for (const host of ['127.0.0.1', 'localhost', 'LOCALHOST']) {
    const res = await buildStandaloneLaunchSpec(
      { model: 'gemma', modelPath: GEMMA_FILE, host },
      fakeDeps({ files: baseFiles(), listing: baseListing() }),
    );
    assert.equal(res.ok, true, `host ${host} 应放行`);
    assert.equal(res.spec.host, host.toLowerCase());
  }
});

await test('W37-D-6 缺件一律结构化报错，不抛', async () => {
  const unknown = await buildStandaloneLaunchSpec({ model: 'llama-3-8b', modelsDir: DIR }, fakeDeps({ files: {} }));
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown_model');

  const noPath = await buildStandaloneLaunchSpec({ model: 'gemma' }, fakeDeps({ files: baseFiles() }));
  assert.equal(noPath.ok, false);
  assert.equal(noPath.error, 'model_path_missing');

  const missing = await buildStandaloneLaunchSpec({ model: 'gemma', modelPath: GEMMA_FILE }, fakeDeps({ files: {} }));
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'model_file_missing');

  const badMmproj = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: GEMMA_FILE, mmprojPath: 'D:\\nope\\mmproj.gguf' },
    fakeDeps({ files: baseFiles() }),
  );
  assert.equal(badMmproj.ok, false);
  assert.equal(badMmproj.error, 'mmproj_missing');

  const badCtx = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: GEMMA_FILE, ctxSize: 128 },
    fakeDeps({ files: baseFiles(), listing: baseListing() }),
  );
  assert.equal(badCtx.ok, false);
  assert.equal(badCtx.error, 'invalid_ctx');
});

await test('W46-D-0 默认上下文 128K（131072）：两款小模型不传 ctxSize 即满档，显式覆盖与越界口径不变', async () => {
  assert.equal(DEFAULT_CTX_SIZE, 131072, 'W46：8084/8085 默认上下文必须是 128K（131072）');
  const cases = [
    { model: 'qwen3.5-9b-q8_0', modelPath: QWEN_FILE, port: 8084 },
    { model: 'gemma-4-e4b-q4_k_m', modelPath: GEMMA_FILE, port: 8085 },
  ];
  for (const c of cases) {
    const res = await buildStandaloneLaunchSpec(
      { model: c.model, modelPath: c.modelPath },
      fakeDeps({ files: baseFiles(), listing: baseListing() }),
    );
    assert.equal(res.ok, true, JSON.stringify(res));
    const spec = res.spec;
    const i = spec.args.indexOf('--ctx-size');
    assert.ok(i > 0, c.model + ' 必须显式带 --ctx-size');
    assert.equal(spec.args[i + 1], '131072', c.model + ' 默认必须直接以 131072 启动');
  }

  // 显式 ctxSize 仍然生效（不被默认值覆盖）。
  const explicit = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: GEMMA_FILE, ctxSize: 32768 },
    fakeDeps({ files: baseFiles(), listing: baseListing() }),
  );
  assert.equal(explicit.ok, true, JSON.stringify(explicit));
  const j = explicit.spec.args.indexOf('--ctx-size');
  assert.equal(explicit.spec.args[j + 1], '32768');

  // 上边界 131072 合法；131073 必须拒。
  const atLimit = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: GEMMA_FILE, ctxSize: 131072 },
    fakeDeps({ files: baseFiles(), listing: baseListing() }),
  );
  assert.equal(atLimit.ok, true, JSON.stringify(atLimit));
  const overLimit = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: GEMMA_FILE, ctxSize: 131073 },
    fakeDeps({ files: baseFiles(), listing: baseListing() }),
  );
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.error, 'invalid_ctx');
});

await test('W46-D-0 默认上下文 128K（131072）：两款小模型不传 ctxSize 即满档，显式覆盖与越界口径不变', async () => {
  assert.equal(DEFAULT_CTX_SIZE, 131072, 'W46：8084/8085 默认上下文必须是 128K（131072）');
  const cases = [
    { model: 'qwen3.5-9b-q8_0', modelPath: QWEN_FILE, port: 8084 },
    { model: 'gemma-4-e4b-q4_k_m', modelPath: GEMMA_FILE, port: 8085 },
  ];
  for (const c of cases) {
    const res = await buildStandaloneLaunchSpec(
      { model: c.model, modelPath: c.modelPath },
      fakeDeps({ files: baseFiles(), listing: baseListing() }),
    );
    assert.equal(res.ok, true, JSON.stringify(res));
    const spec = res.spec;
    const i = spec.args.indexOf('--ctx-size');
    assert.ok(i > 0, c.model + ' 必须显式带 --ctx-size');
    assert.equal(spec.args[i + 1], '131072', c.model + ' 默认必须直接以 131072 启动');
  }

  // 显式 ctxSize 仍然生效（不被默认值覆盖）。
  const explicit = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: GEMMA_FILE, ctxSize: 32768 },
    fakeDeps({ files: baseFiles(), listing: baseListing() }),
  );
  assert.equal(explicit.ok, true, JSON.stringify(explicit));
  const j = explicit.spec.args.indexOf('--ctx-size');
  assert.equal(explicit.spec.args[j + 1], '32768');

  // 上边界 131072 合法；131073 必须拒。
  const atLimit = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: GEMMA_FILE, ctxSize: 131072 },
    fakeDeps({ files: baseFiles(), listing: baseListing() }),
  );
  assert.equal(atLimit.ok, true, JSON.stringify(atLimit));
  const overLimit = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: GEMMA_FILE, ctxSize: 131073 },
    fakeDeps({ files: baseFiles(), listing: baseListing() }),
  );
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.error, 'invalid_ctx');
});

await test('W37-D-7 checkAndroidFit：低内存 + Gemma ⇒ LMK 告警并推荐 Qwen3-1.7B / subtick', () => {
  const warn = checkAndroidFit(5_400_000_000, 2000, 'gemma-4-E4B-it-Q4_K_M.gguf');
  assert.equal(warn.ok, false);
  assert.equal(warn.level, 'warn');
  assert.equal(warn.reason, 'lmk_risk');
  assert.match(warn.message, /LMK|杀进程/);
  assert.match(warn.message, /Gemma-4-E4B/);
  assert.ok(warn.recommend.includes('Qwen3-1.7B'));
  assert.ok(warn.recommend.includes('subtick'));

  // W44：低内存 + 重模型必须给 offloadHint，端口只能来自独立档（8084/8085/8090）
  assert.ok(warn.offloadHint && typeof warn.offloadHint === 'object', '低内存重模型应带 offloadHint');
  assert.equal(warn.offloadHint.target, 'pc-standalone-llm');
  assert.deepEqual(
    [...warn.offloadHint.ports].sort((a, b) => a - b),
    [8084, 8085, 8090],
    'offloadHint 端口必须等于 STANDALONE_PORTS（严禁 8080 LMC / 8083 ninfermax）',
  );
  assert.ok(!warn.offloadHint.ports.includes(8080) && !warn.offloadHint.ports.includes(8083), 'offloadHint 不得含 LMC/ninfermax 端口');
  assert.match(warn.offloadHint.detail, /lanWorkers|局域网/, 'offloadHint 要指明走局域网 lanWorkers 供给');

  // 阈值线上正好 2500MiB ⇒ 不告警
  assert.equal(checkAndroidFit(5_400_000_000, ANDROID_MIN_AVAIL_MIB, 'gemma-4-e4b').level, 'ok');
  assert.equal(checkAndroidFit(5_400_000_000, 5200, 'gemma-4-e4b').reason, 'avail_ok');
  assert.equal(checkAndroidFit(5_400_000_000, 5200, 'gemma-4-e4b').offloadHint, undefined, 'RAM 充足时不应给 offloadHint');
  // 轻量档在低内存下放行
  const light = checkAndroidFit(1_200_000_000, 1800, 'Qwen3-1.7B');
  assert.equal(light.ok, true);
  assert.equal(light.reason, 'light_ok');
  // 未探明可用 RAM ⇒ 也给 warn（不假装能跑）
  assert.equal(checkAndroidFit(5_400_000_000, 0, 'gemma-4-e4b').reason, 'avail_unknown');
});

await test('W37-D-8 选卡异常 / 全卡不够：不崩，note 说清楚', async () => {
  const broken = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: GEMMA_FILE },
    {
      ...fakeDeps({ files: baseFiles(), listing: baseListing(), cards: [] }),
      pickGpu: async () => { throw new Error('smi exploded'); },
    },
  );
  assert.equal(broken.ok, true, '预检不因选卡异常失败');
  assert.equal(broken.spec.gpuIndex, '');
  assert.equal(broken.spec.gpuUuid, '');
  assert.equal(broken.spec.env.CUDA_VISIBLE_DEVICES, '0', '无卡可分配时兜底 0 号，便于人工复核');
  assert.match(String(broken.spec.gpuNote), /异常|未分配/);

  const noCards = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: GEMMA_FILE },
    fakeDeps({ files: baseFiles(), listing: baseListing(), cards: [] }),
  );
  assert.equal(noCards.ok, true);
  assert.equal(noCards.spec.gpuIndex, '');
  assert.match(String(noCards.spec.gpuNote), /查询失败|无可用显卡/);

  // 需求超过所有卡 ⇒ 回落余量最大那张（保底能起），并说明不满足
  const tooBig = await buildStandaloneLaunchSpec(
    { model: 'Qwen3.5-9B-Q8_0.gguf', modelPath: QWEN_FILE },
    fakeDeps({
      files: baseFiles(),
      listing: {},
      cards: CARDS.map((c) => ({ ...c, free: 2000 })),
    }),
  );
  assert.equal(tooBig.ok, true);
  assert.equal(tooBig.spec.gpuIndex, '0');
  assert.match(String(tooBig.spec.gpuNote), /无卡满足 10800MiB/);
});

await test('W37-D-10 子目录 mmproj-BF16/F16：文件名不带家族词也自动配对（needMiB 追加投影）', async () => {
  const deps = managerDeps();
  const qwen = await buildStandaloneLaunchSpec(
    { model: 'qwen3.5-9b-q8_0', modelPath: path.join(QWEN_DIR, STANDALONE_MODELS[0].file) },
    deps,
  );
  assert.equal(qwen.ok, true, JSON.stringify(qwen));
  assert.equal(qwen.spec.mmprojPath, path.join(QWEN_DIR, 'mmproj-BF16.gguf'), '子目录唯一 mmproj 直接配对');
  assert.equal(qwen.spec.needMiB, 10800 + Math.ceil(600 * 1.15));

  const gemma = await buildStandaloneLaunchSpec(
    { model: 'gemma', modelPath: path.join(GEMMA_DIR, STANDALONE_MODELS[1].file) },
    deps,
  );
  assert.equal(gemma.ok, true, JSON.stringify(gemma));
  assert.equal(gemma.spec.mmprojPath, path.join(GEMMA_DIR, 'mmproj-F16.gguf'), '不带 gemma 家族词的 mmproj-F16 也要配上');
  assert.equal(gemma.spec.needMiB, 6400 + Math.ceil(500 * 1.15));
  // 子目录里混放了别的家族 gguf ⇒ 不误挂（宁可留空）
  assert.equal(pairMmproj(QWEN_DIR, STANDALONE_MODELS[1], {
    listDir: () => [STANDALONE_MODELS[0].file, 'mmproj-BF16.gguf'],
    exists: () => true,
    sizeOf: () => 1,
  }), null);
});

await test('W37-D-11 getStandaloneModelsStatus：每个模型各自的 Best-Fit 卡（UUID/index/freeMiB/mmprojPath）', async () => {
  resetManagedModels();
  const st = await getStandaloneModelsStatus(managerDeps());
  assert.equal(st.ok, true);
  assert.equal(st.platform, 'pc');
  assert.equal(st.modelsDir, SUB_DIR);
  assert.equal(st.llamaServer, LLAMA_EXE, 'llama-server 解析可注入');
  assert.equal(st.models.length, 2);

  const q = st.models.find((m) => m.modelId === 'qwen3.5-9b-q8_0');
  assert.equal(q.present, true);
  assert.equal(q.portSuggested, 8084);
  assert.equal(q.portSuggested, STANDALONE_DEFAULT_PORT_BY_MODEL['qwen3.5-9b-q8_0']);
  assert.equal(q.mmprojPath, path.join(QWEN_DIR, 'mmproj-BF16.gguf'));
  assert.equal(q.needMiB, 10800 + Math.ceil(600 * 1.15));
  assert.equal(q.gpu.uuid, 'GPU-1111-bbbb', '11490MiB 只有 12576 的 1 号卡放得下');
  assert.equal(q.gpu.index, '1');
  assert.equal(q.gpu.freeMiB, 12576);
  assert.equal(q.running, null);

  const g = st.models.find((m) => m.modelId === 'gemma-4-e4b-q4_k_m');
  assert.equal(g.portSuggested, 8085, '两款模型默认端口互不冲突');
  assert.equal(g.mmprojPath, path.join(GEMMA_DIR, 'mmproj-F16.gguf'));
  assert.equal(g.needMiB, 6400 + Math.ceil(500 * 1.15));
  assert.equal(g.gpu.uuid, 'GPU-2222-cccc', '6975MiB 放得下的里余量最小是 2 号卡');
  assert.equal(g.gpu.index, '2');
  assert.equal(g.gpu.freeMiB, 9240);

  // 模型缺失 ⇒ present:false + specError，不抛
  const onlyQwen = await getStandaloneModelsStatus(managerDeps({
    walk: () => [path.join(QWEN_DIR, STANDALONE_MODELS[0].file), path.join(QWEN_DIR, 'mmproj-BF16.gguf')],
  }));
  const missing = onlyQwen.models.find((m) => m.modelId === 'gemma-4-e4b-q4_k_m');
  assert.equal(missing.present, false);
  assert.equal(missing.specError, 'model_file_missing');
});

await test('W37-D-12 托管严格边界：Android 拒绝并回 offloadHint，8080 / 8083 与陌生端口一律拒', async () => {
  resetManagedModels();
  const st = await getStandaloneModelsStatus(managerDeps({ platform: 'android' }));
  assert.equal(st.ok, false);
  assert.equal(st.error, 'android_not_supported');
  assert.deepEqual([...st.offloadHint.ports].sort((a, b) => a - b), [8084, 8085, 8090]);
  assert.equal(st.offloadHint.target, 'pc-standalone-llm');

  const start = await startStandaloneModel({ model: 'qwen3.5-9b-q8_0' }, managerDeps({ platform: 'android' }));
  assert.equal(start.ok, false);
  assert.equal(start.error, 'android_not_supported');
  assert.ok(start.offloadHint && start.offloadHint.ports.includes(8090));

  for (const port of [8080, 8083, 9000]) {
    const res = await startStandaloneModel({ model: 'gemma', port }, managerDeps());
    assert.equal(res.ok, false, `端口 ${port} 必须拒`);
    assert.ok(['port_conflict', 'port_not_standalone'].includes(res.error), `端口 ${port} 错误码=${res.error}`);
  }
  // 陌生模型名也拒（不按前缀猜）
  const unknown = await startStandaloneModel({ model: 'llama-3-8b' }, managerDeps());
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown_model');
});

await test('W37-D-13 托管 start/stop 全生命周期（mock spawn，argv 数组、不拼 shell、只杀表内 pid）', async () => {
  resetManagedModels();
  const calls = [];
  const killed = [];
  let onExit;
  const spawn = (exe, args, opts) => {
    calls.push({ exe, args, opts });
    return {
      pid: 4242,
      on(event, fn) { if (event === 'exit') onExit = fn; },
      kill: () => true,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
    };
  };
  const deps = managerDeps({ spawn, kill: (pid) => { killed.push(pid); onExit(0); return true; } });

  const q = await startStandaloneModel({ model: 'qwen3.5-9b-q8_0' }, deps);
  assert.equal(q.ok, true, JSON.stringify(q));
  assert.equal(q.pid, 4242);
  assert.equal(q.port, 8084);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, LLAMA_EXE);
  assert.ok(Array.isArray(calls[0].args) && calls[0].args.every((a) => typeof a === 'string'));
  assert.equal(calls[0].args[0], '--model', 'argv 首参即 --model，无 shell 拼接');
  assert.ok(!calls[0].args.join(' ').includes('&&'), 'argv 里不得出现 shell 连接符');
  assert.equal(calls[0].opts.env.CUDA_VISIBLE_DEVICES, 'GPU-1111-bbbb');
  assert.equal(calls[0].opts.env.CUDA_DEVICE_ORDER, 'PCI_BUS_ID');

  // 幂等：同模型再 start 不重复拉起
  const again = await startStandaloneModel({ model: 'qwen3.5-9b-q8_0' }, deps);
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
  assert.equal(calls.length, 1);

  // 端口冲突（托管表内）：gemma 抢 8084
  const conflict = await startStandaloneModel({ model: 'gemma', port: 8084 }, deps);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, 'port_in_use');

  // 端口被外部服务占用：probePort=true ⇒ port_occupied，不冒险起
  const occupied = await startStandaloneModel({ model: 'gemma' }, managerDeps({ spawn, probePort: async () => true }));
  assert.equal(occupied.ok, false);
  assert.equal(occupied.error, 'port_occupied');

  // 状态里能看到 running
  const st = await getStandaloneModelsStatus(deps);
  const running = st.models.find((m) => m.modelId === 'qwen3.5-9b-q8_0').running;
  assert.equal(running.pid, 4242);
  assert.equal(running.port, 8084);
  assert.equal(st.managed.length, 1);

  // stop 只杀表内 pid
  const stop = stopStandaloneModel({ model: 'qwen3.5-9b-q8_0' }, deps);
  assert.equal(stop.ok, true);
  assert.equal(stop.stopped, 1);
  assert.deepEqual(killed, [4242]);
  const after = await getStandaloneModelsStatus(deps);
  assert.equal(after.models.find((m) => m.modelId === 'qwen3.5-9b-q8_0').running, null);

  // 幂等 stop：没在托管 ⇒ stopped:0
  const stop2 = stopStandaloneModel({ port: 8084 }, deps);
  assert.equal(stop2.ok, true);
  assert.equal(stop2.stopped, 0);
});

await test('W47-D-1 resolveLlamaServer：两处根目录合并、按 build 数字降序，绝不被字典序选到 b9297', () => {
  const dirs = {
    [LLAMA_ROOT_LMC]: ['llama-b9297-bin-win-cuda-13.1-x64', 'llama-b10545-bin-win-cuda-13.3-x64'],
    [LLAMA_ROOT_PROJECTS]: ['llama-b12648-bin-win-cuda-13.5-x64', 'llama-b12000-bin-win-cuda-13.5-x64'],
  };
  const exes = new Set();
  for (const [root, list] of Object.entries(dirs)) {
    for (const name of list) exes.add(path.join(root, name, 'llama-server.exe'));
  }
  const got = resolveLlamaServer({
    env: {},
    lmcConfigPath: null,
    listDir: (d) => dirs[d] ?? [],
    exists: (p) => exes.has(p),
  });
  assert.equal(
    got,
    path.join(LLAMA_ROOT_PROJECTS, 'llama-b12648-bin-win-cuda-13.5-x64', 'llama-server.exe'),
    'b12648 必须按数字最大胜出，不能被字典序 b9297 抢走',
  );
  assert.equal(llamaServerVersionLabel(got), 'llama-b12648');

  // 只有 LMC 根有 b10545、PROJECTS 根只有 b9297 ⇒ 必须选 b10545。
  const fallback = resolveLlamaServer({
    env: {},
    lmcConfigPath: null,
    listDir: (d) => d === LLAMA_ROOT_LMC ? ['llama-b10545-bin-win-cuda-13.3-x64'] : ['llama-b9297-bin-win-cuda-13.1-x64'],
    exists: (p) => p === path.join(LLAMA_ROOT_LMC, 'llama-b10545-bin-win-cuda-13.3-x64', 'llama-server.exe')
      || p === path.join(LLAMA_ROOT_PROJECTS, 'llama-b9297-bin-win-cuda-13.1-x64', 'llama-server.exe'),
  });
  assert.equal(
    fallback,
    path.join(LLAMA_ROOT_LMC, 'llama-b10545-bin-win-cuda-13.3-x64', 'llama-server.exe'),
    'b10545 > b9297',
  );
});

await test('W47-D-2 buildStandaloneCommand：补齐 LMC 的 -fa/-ctk/-ctv/--jinja/--parallel 与 128K ctx', async () => {
  const res = await buildStandaloneLaunchSpec(
    { model: 'qwen3.5-9b-q8_0', modelPath: QWEN_FILE },
    fakeDeps({ files: baseFiles(), listing: {} }),
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  const args = res.spec.args;
  const pair = (flag, value) => {
    const i = args.indexOf(flag);
    assert.ok(i > 0, `args 必须带 ${flag}`);
    assert.equal(args[i + 1], value, `${flag} 的值必须是 ${value}`);
  };
  pair('--ctx-size', '131072');
  pair('--alias', 'qwen3.5-9b-q8_0');
  pair('--flash-attn', 'on');
  pair('--cache-type-k', 'q4_0');
  pair('--cache-type-v', 'q4_0');
  pair('--cache-ram', '0');
  pair('--threads', '10');
  pair('--batch-size', '2048');
  pair('--ubatch-size', '512');
  pair('--parallel', '1');
  assert.ok(args.includes('--jinja'), '必须带 --jinja');
  assert.ok(args.includes('--metrics'), '必须带 --metrics');

  // 注入 LMC config：参数来自配置，但 parallel 仍锁 1（单路长上下文保护显存）。
  const injected = readLmcLaunchDefaults({
    lmcConfigPath: 'X:/fake/config.json',
    readFile: () => JSON.stringify({ flash_attn: 'off', kv_cache_k: 'q8_0', kv_cache_v: 'q8_0', batch_size: 1024, ubatch_size: 256, llama_threads: 8, cache_ram: 128, parallel: -1 }),
  });
  assert.equal(injected.flashAttn, 'off');
  assert.equal(injected.kvCacheK, 'q8_0');
  assert.equal(injected.kvCacheV, 'q8_0');
  assert.equal(injected.batchSize, 1024);
  assert.equal(injected.ubatchSize, 256);
  assert.equal(injected.threads, 8);
  assert.equal(injected.cacheRam, 128);
  assert.equal(injected.parallel, 1, '独立小模型不跟 LMC 的 -1（auto slots）走');

  // 配置缺失 ⇒ 回落实测默认常量。
  assert.deepEqual(
    readLmcLaunchDefaults({ lmcConfigPath: null }),
    LMC_LAUNCH_DEFAULTS,
  );
});

await test('W47-D-3 startStandaloneModel：子进程就绪窗口内早退 ⇒ ok:false + process_exited，不再假报已启动', async () => {
  resetManagedModels();
  const spawn = () => {
    const handlers = {};
    return {
      pid: 4343,
      kill: () => true,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: (event, cb) => {
        handlers[event] = cb;
        if (event === 'exit') setTimeout(() => cb(1, null), 5);
      },
    };
  };
  const r = await startStandaloneModel(
    { model: 'qwen3.5-9b-q8_0' },
    managerDeps({ spawn, startupWaitMs: 20 }),
  );
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, 'process_exited');
  assert.match(String(r.detail), /process_exited|code=1/);
  const st = await getStandaloneModelsStatus(managerDeps({ spawn, startupWaitMs: 20 }));
  const q = st.models.find((m) => m.modelId === 'qwen3.5-9b-q8_0');
  assert.equal(q.status, 'failed', '状态必须落 failed，不能显示 running');
  assert.equal(q.exitedCode, 1);
  assert.match(q.lastError, /process_exited/);
});

await test('W37-D-14 queryCards 为空时从 spec.gpuFreeMiB 回传真实余量，缺失回 null', async () => {
  resetManagedModels();
  const pickWithFree = async () => ({
    gpu: 'GPU-1111-bbbb',
    note: 'gpu: spec 余量',
    pickedCard: { index: '1', uuid: 'GPU-1111-bbbb', free: 12576 },
    cards: [],
  });
  const st = await getStandaloneModelsStatus(managerDeps({ queryCards: async () => [], pickGpu: pickWithFree }));
  const q = st.models.find((m) => m.modelId === 'qwen3.5-9b-q8_0');
  assert.equal(q.gpu.freeMiB, 12576, 'cards 为空也必须从 spec.gpuFreeMiB 回真实余量');
  assert.notEqual(q.gpu.freeMiB, 0, '缺失不得用 0 冒充');

  resetManagedModels();
  const pickNoFree = async () => ({ gpu: '', note: 'gpu: 未分配', pickedCard: null, cards: [] });
  const st2 = await getStandaloneModelsStatus(managerDeps({ queryCards: async () => [], pickGpu: pickNoFree }));
  const q2 = st2.models.find((m) => m.modelId === 'qwen3.5-9b-q8_0');
  assert.equal(q2.gpu.freeMiB, null, '余量缺失必须回 null');
});

await test('W37-D-9 node --check 无错（Node 24 strip-only 可通过）', () => {
  assert.doesNotThrow(() => {
    execFileSync(process.execPath, ['--check', MODULE_PATH], { stdio: 'pipe', windowsHide: true });
  });
});

console.log('');
if (failures > 0) {
  console.error('W37-D 回归：' + failures + ' 项失败');
  process.exit(1);
}
console.log('W37-D 回归全绿（19 项）');
