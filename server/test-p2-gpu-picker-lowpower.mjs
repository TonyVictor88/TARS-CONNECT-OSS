// W35-P2-A 回归（卡 261123182610-6ca1 / 线 L-261123-487D）
//
// 钉住六件事：
//   ① gpu-picker 解析与 Best-Fit 口径：fit 内 pick free 最小者、全不够回落 free 最大者、失败不抛；
//   ② 选卡 note 文案与历史 TTS 口径逐字一致，且 tts-ops 零重复复用 gpu-picker（不再自带 nvidia-smi）；
//   ③ low-power 独立小模型发现：LMC / standalone / GGUF 三段来源，估算 needMiB 后交 Best-Fit 选卡；
//   ④ Strict Non-LMC：standalone / gguf 条目绝不写 LMC、绝不拉起进程、端点只限本机回环；
//   ⑤ POST 白名单：外网 URL / 未登记端口 / 路径穿越一律 400，合法本机端点与 GGUF 预设可写；
//   ⑥ GET 透传 localModels / gpuSelection / localModel，UI 下拉三分组与 Best-Fit 副行文案在位。
//
// 夹具纪律：全部注入桩（queryCards / probeEndpoint / listGguf），不跑 nvidia-smi、不探真端口、
// 不扫真盘、不写 LMC（含 _instances.json）、不碰生产 config.json。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { Readable } from 'node:stream';

import {
  GPU_PICK_TIMEOUT_MS,
  parseGpuMemCsv,
  pickBestFitGpu,
  pickFromCards,
  queryGpuMem,
} from '../server/data/local/gpu-picker.ts';
import {
  discoverLocalModels,
  estimateNeedMiB,
  getLowPower,
  ggufScanDirs,
  isLoopbackEndpoint,
  normalizeLowPowerPatch,
  offlineSnapshot,
  resolveActiveEndpoint,
  standalonePorts,
  saveLowPowerConfig,
  LOW_POWER_DEFAULTS,
  LOW_POWER_MODEL_NAMES,
  scanGgufDir,
} from '../server/data/local/low-power.ts';
import { handleLowPowerPost, handleLowPowerStandalonePost } from '../server/routes/low-power-ops.ts';
import { issueBoundToken } from '../server/plugins/runtime.ts';
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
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

/* ---------------- 公共夹具 ---------------- */

const UUID_A = 'GPU-aaaaaaaa-1111-2222-3333-444444444444';
const UUID_B = 'GPU-bbbbbbbb-1111-2222-3333-444444444444';
const UUID_C = 'GPU-cccccccc-1111-2222-3333-444444444444';

const CARDS = [
  { index: '0', uuid: UUID_A, name: 'NVIDIA GeForce RTX 4090', total: 24564, used: 1000, free: 23564 },
  { index: '1', uuid: UUID_B, name: 'NVIDIA GeForce RTX 4090', total: 24564, used: 7867, free: 16697 },
  { index: '2', uuid: UUID_C, name: 'NVIDIA GeForce RTX 3060', total: 12288, used: 9000, free: 3288 },
];

const queryCards = async () => CARDS.map((c) => ({ ...c }));

/* ---------------- ① 解析与 Best-Fit ---------------- */

await test('P2-A-1 parseGpuMemCsv：CSV 解析合规、名字含逗号、N/A 与坏 UUID 跳过', () => {
  const text = [
    '0, ' + UUID_A + ', NVIDIA GeForce RTX 4090, 24564, 1000, 23564',
    '1, ' + UUID_B + ', NVIDIA A100, PCIe, 40960, 100, 40860',
    '2, N/A, N/A, N/A, N/A, N/A',
    '3, not-a-uuid, Bad Card, 1024, 0, 1024',
    '',
  ].join('\r\n');
  const cards = parseGpuMemCsv(text);
  assert.equal(cards.length, 2, 'N/A 行与坏 UUID 行必须跳过');
  assert.deepEqual(cards[0], {
    index: '0', uuid: UUID_A, name: 'NVIDIA GeForce RTX 4090', total: 24564, used: 1000, free: 23564,
  });
  assert.equal(cards[1].name, 'NVIDIA A100, PCIe', '名字里的逗号不得截断');
  assert.equal(cards[1].free, 40860);
  assert.deepEqual(parseGpuMemCsv(''), []);
  assert.equal(GPU_PICK_TIMEOUT_MS, 5000);
});

await test('P2-A-2 pickFromCards：fit 内优先 free 最小、平手按 index，全不够回落 free 最大', () => {
  const fit = pickFromCards(CARDS, 9000);
  assert.equal(fit.pickedCard.index, '1', '23564 与 16697 都放得下 9000，应选余量更小的 1 号卡');
  assert.equal(fit.pickedCard.free, 16697);

  const tie = pickFromCards([
    { index: '2', uuid: UUID_C, name: 'b', total: 100, used: 10, free: 50 },
    { index: '0', uuid: UUID_A, name: 'a', total: 100, used: 10, free: 50 },
  ], 10);
  assert.equal(tie.pickedCard.index, '0', 'free 平手时按 index 字典序');

  const fallback = pickFromCards(CARDS, 30000);
  assert.equal(fallback.pickedCard.index, '0', '全不够阈值时回落 free 最大的卡');
  assert.equal(fallback.pickedCard.free, 23564);
});

await test('P2-A-3 pickBestFitGpu：成功回 UUID + TTS 同款 note；关闭开关 / 无卡回兜底值', async () => {
  const fit = await pickBestFitGpu({ needMiB: 9000, fallbackZero: true }, { queryCards });
  assert.equal(fit.gpu, UUID_B, '选卡对外传 UUID，不传 smi index');
  assert.equal(fit.pickedCard.index, '1');
  assert.equal(fit.note, 'gpu: NVIDIA GeForce RTX 4090(smi 1) free=16697MiB 需>=9000MiB');
  assert.equal(fit.cards.length, 3);

  const fallback = await pickBestFitGpu({ needMiB: 30000, fallbackZero: true }, { queryCards });
  assert.equal(fallback.gpu, UUID_A);
  assert.match(fallback.note, /无卡满足 30000MiB，回落余量最大的/);
  assert.match(fallback.note, /free=23564MiB/);

  const none = await pickBestFitGpu({ needMiB: 9000, fallbackZero: true }, { queryCards: async () => [] });
  assert.equal(none.gpu, '0');
  assert.match(none.note, /查询失败，回落 0/);
  const noneStrict = await pickBestFitGpu({ needMiB: 9000, fallbackZero: false }, { queryCards: async () => [] });
  assert.equal(noneStrict.gpu, '');
  assert.match(noneStrict.note, /查询失败，无可用显卡/);

  const disabled = await pickBestFitGpu(
    { needMiB: 9000, fallbackZero: true, allowDisableEnv: true },
    { queryCards, env: { TARS_TTS_GPU_PICK: '0' } },
  );
  assert.equal(disabled.gpu, '0');
  assert.match(disabled.note, /固定 0 号卡/);
  const notDisabled = await pickBestFitGpu(
    { needMiB: 9000, fallbackZero: true, allowDisableEnv: false },
    { queryCards, env: { TARS_TTS_GPU_PICK: '0' } },
  );
  assert.equal(notDisabled.gpu, UUID_B, 'allowDisableEnv:false 时忽略 TARS_TTS_GPU_PICK=0');
});

await test('P2-A-4 queryGpuMem：nvidia-smi 不存在也绝不抛，超时/失败回空数组', async () => {
  const cards = await queryGpuMem({ env: { TARS_NVIDIA_SMI: 'tars-no-such-smi-xyz.exe' } });
  assert.deepEqual(cards, []);
});

/* ---------------- ② TTS 共用零破坏 ---------------- */

await test('P2-A-5 TTS 零重复复用：tts-ops 只调 gpu-picker，不再自带 nvidia-smi 解析', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server/data/local/tts-ops.ts'), 'utf8');
  assert.match(src, /from '\.\/gpu-picker\.ts'/, 'tts-ops 必须 import 公共选卡模块');
  assert.match(src, /pickBestFitGpu\(\{ needMiB: GPU_NEED_MIB, fallbackZero: true, allowDisableEnv: true \}\)/,
    'TTS 口径必须原样委托 gpu-picker');
  assert.doesNotMatch(src, /nvidia-smi/i, 'tts-ops 不得再自行 spawn nvidia-smi');
  assert.doesNotMatch(src, /function\s+queryGpuMem|function\s+parseGpuMemCsv/, '不得保留重复实现');
  assert.match(src, /lastGpuNote = result\.note/, 'lastGpuNote 仍取自公共选卡 note');

  // note 格式与历史 TTS 文案逐字一致（free=…MiB 需>=…MiB）。
  const legacy = fs.readFileSync(path.join(REPO_ROOT, 'server/data/local/gpu-picker.ts'), 'utf8');
  assert.match(legacy, /free=\$\{c\.free\}MiB 需>=\$\{needMiB\}MiB/);
});

/* ---------------- ③ 独立小模型发现 + Best-Fit ---------------- */

const GGUF_FILES = [
  { path: 'J:\\AI PROJECTS\\edge-models\\Qwen3.5-9B-Q8_0.gguf', name: 'Qwen3.5-9B-Q8_0', size: 9_400_000_000 },
  { path: 'J:\\AI PROJECTS\\edge-models\\Gemma-4-E4B-it-Q4_K_M.gguf', name: 'Gemma-4-E4B-it-Q4_K_M', size: 5_600_000_000 },
];

function discoveryDeps(overrides = {}) {
  return {
    env: { TARS_LOW_POWER_ENDPOINTS: '8086' },
    ports: { localModel: 8080 },
    lmc: { online: true, detectedModels: ['LMC CHAT'], activeModel: 'LMC CHAT' },
    probeEndpoint: async (endpoint) => endpoint.endsWith(':8084'),
    listGguf: async () => GGUF_FILES.map((f) => ({ ...f })),
    queryCards,
    ...overrides,
  };
}

await test('P2-A-6 discoverLocalModels：LMC / standalone / GGUF 三段来源 + 估算 needMiB', async () => {
  const { localModels, gpuSelection } = await discoverLocalModels(discoveryDeps());
  const bySource = (s) => localModels.filter((m) => m.source === s);

  assert.equal(bySource('lmc').length, 1, 'LMC 已探测模型应作为 lmc 条目');
  assert.equal(bySource('lmc')[0].id, 'lmc:LMC CHAT');
  assert.equal(bySource('lmc')[0].available, true);

  const standalone = bySource('standalone');
  assert.deepEqual(standalone.map((m) => m.id), ['standalone:8090', 'standalone:8084', 'standalone:8085', 'standalone:8086'],
    '默认 8090/8084/8085 + env 追加 8086');
  assert.equal(standalone.find((m) => m.id === 'standalone:8084').available, true);
  assert.equal(standalone.find((m) => m.id === 'standalone:8085').available, false, '探不到也保留条目，available:false');
  for (const m of standalone) {
    assert.equal(m.endpoint, 'http://127.0.0.1:' + m.id.split(':')[1], '端点锁死本机回环');
  }

  const gguf = bySource('gguf-preset');
  assert.equal(gguf.length, 2);
  assert.equal(gguf.find((m) => m.id === 'gguf:Qwen3.5-9B-Q8_0').needMiB, 10800);
  assert.equal(gguf.find((m) => m.id === 'gguf:Gemma-4-E4B-it-Q4_K_M').needMiB, 6400);
  assert.equal(gguf[0].endpoint.startsWith('file://'), true, 'GGUF 预设是本地文件，不是网络端点');

  assert.equal(gpuSelection.needMiB, 10800, '选卡按可用候选里最大 needMiB');
  assert.equal(gpuSelection.pickedIndex, '1', '10800 放得下且余量最小的是 1 号卡');
  assert.equal(gpuSelection.pickedUuid, UUID_B);
  assert.equal(gpuSelection.freeMiB, 16697);
  assert.match(gpuSelection.note, /free=16697MiB 需>=10800MiB/);
});

await test('P2-A-7 Strict Non-LMC：不写 LMC / 不拉进程 / 发现结果不污染 lmc 清单', async () => {
  const lmc = { online: true, detectedModels: ['LMC CHAT'], activeModel: 'LMC CHAT' };
  const before = JSON.stringify(lmc);
  const { localModels } = await discoverLocalModels(discoveryDeps({ lmc }));
  assert.equal(JSON.stringify(lmc), before, '发现过程不得改动 LMC 探测结果对象');
  assert.equal(localModels.some((m) => m.source === 'lmc' && m.id.indexOf('standalone:') >= 0), false);

  const src = fs.readFileSync(path.join(REPO_ROOT, 'server/data/local/low-power.ts'), 'utf8');
  assert.doesNotMatch(src, /_instances\.json/, '低功耗模块绝不能碰 LMC 实例清单');
  assert.doesNotMatch(src, /LMC[\\/]local-lmc/i, '低功耗模块绝不能引用 LMC 目录');
  assert.doesNotMatch(src, /spawn\(|execFile\(/, '发现流程不得拉起任何进程');
  // standalone 探活只做回环 TCP 探测（probePort），不发业务请求。
  assert.match(src, /return probePort\(port, STANDALONE_PROBE_TIMEOUT_MS\)/);
});

await test('P2-A-8 discoverLocalModels：无卡 / 关闭发现 / 探测抛错均降级，不 throw', async () => {
  const noCard = await discoverLocalModels(discoveryDeps({ queryCards: async () => [] }));
  assert.equal(noCard.gpuSelection.pickedIndex, '');
  assert.equal(noCard.gpuSelection.freeMiB, 0);
  assert.match(noCard.gpuSelection.note, /查询失败/);

  const off = await discoverLocalModels({ env: { TARS_LOW_POWER_DISCOVERY: '0' } });
  assert.deepEqual(off.localModels, []);
  assert.equal(off.gpuSelection.note, 'gpu: 探测失败');

  const boom = await discoverLocalModels(discoveryDeps({
    listGguf: async () => { throw new Error('disk gone'); },
    probeEndpoint: async () => { throw new Error('probe boom'); },
  }));
  assert.equal(Array.isArray(boom.localModels), true, '单点失败不得整单 throw');
});

await test('P2-A-9 估算与端口/目录契约：estimateNeedMiB / standalonePorts / ggufScanDirs', () => {
  assert.equal(estimateNeedMiB('Qwen3.5-9B-Q8_0.gguf'), 10800);
  assert.equal(estimateNeedMiB('Gemma-4-E4B-it-Q4_K_M.gguf'), 6400);
  assert.equal(estimateNeedMiB('other-model', 1048576), 2, '未知模型按文件字节 1.15 倍向上取整');
  assert.equal(estimateNeedMiB('other-model'), 0);

  assert.deepEqual(standalonePorts({}), [8090, 8084, 8085], 'W45：补全 8090 备用档');
  assert.deepEqual(standalonePorts({ TARS_LOW_POWER_ENDPOINTS: '8086, 8087，8087' }), [8090, 8084, 8085, 8086, 8087]);
  assert.deepEqual(ggufScanDirs({}), ['J:\\AI PROJECTS\\edge-models']);
  assert.equal(ggufScanDirs({ TARS_LOW_POWER_GGUF_DIRS: 'D:\\m1;D:\\m2' }).length, 3);
});

/* ---------------- ④ 回环与 POST 白名单 ---------------- */

await test('P2-A-10 isLoopbackEndpoint：只认 127.0.0.1 / localhost 的 http(s)', () => {
  assert.equal(isLoopbackEndpoint('http://127.0.0.1:8084'), true);
  assert.equal(isLoopbackEndpoint('http://localhost:8084/v1'), true);
  assert.equal(isLoopbackEndpoint('https://LOCALHOST:8085'), true);
  assert.equal(isLoopbackEndpoint('http://8.8.8.8:8084'), false);
  assert.equal(isLoopbackEndpoint('http://127.0.0.1.evil.com:8084'), false);
  assert.equal(isLoopbackEndpoint('file:///J:/x.gguf'), false);
  assert.equal(isLoopbackEndpoint('ftp://127.0.0.1:8084'), false);
  assert.equal(isLoopbackEndpoint(123), false);
});

await test('P2-A-11 normalizeLowPowerPatch：外网 URL / 未登记端口 / 路径穿越全拒，本机端点可写', () => {
  const ext = normalizeLowPowerPatch({ localModel: 'http://8.8.8.8:8084/v1' });
  assert.deepEqual(ext, { ok: false, error: 'invalid_value', field: 'localModel' });
  assert.deepEqual(normalizeLowPowerPatch({ localModel: 'http://localhost.evil.com:8084' }),
    { ok: false, error: 'invalid_value', field: 'localModel' });
  assert.deepEqual(normalizeLowPowerPatch({ localModel: 'standalone:9999' }),
    { ok: false, error: 'invalid_value', field: 'localModel' });
  assert.deepEqual(normalizeLowPowerPatch({ localModel: 'gguf:../../secret' }),
    { ok: false, error: 'invalid_value', field: 'localModel' });
  // baseURL 仍然一律拒（安全铁律不因新增 localModel 而松动）。
  assert.deepEqual(normalizeLowPowerPatch({ baseURL: 'http://127.0.0.1:8080/v1' }),
    { ok: false, error: 'invalid_field', field: 'baseURL' });

  const okStandalone = normalizeLowPowerPatch({ localModel: 'standalone:8084' });
  assert.equal(okStandalone.ok, true);
  assert.equal(okStandalone.patch.localModel, 'standalone:8084');
  const okUrl = normalizeLowPowerPatch({ localModel: 'http://127.0.0.1:8085' });
  assert.equal(okUrl.ok, true);
  const okGguf = normalizeLowPowerPatch({ localModel: 'gguf:Qwen3.5-9B-Q8_0' });
  assert.equal(okGguf.ok, true);
  const clear = normalizeLowPowerPatch({ localModel: '' });
  assert.equal(clear.ok, true);
  assert.equal(clear.patch.localModel, '', '空串用于切回 LMC 时清除独立端点');

  // 与既有白名单/区间/动作字段共存（8086 需先在 env 里登记为可用端点）。
  const prevEndpoints = process.env.TARS_LOW_POWER_ENDPOINTS;
  process.env.TARS_LOW_POWER_ENDPOINTS = '8086';
  try {
    const combo = normalizeLowPowerPatch({ mode: 'vrr', localModel: 'standalone:8086', triggerNow: true });
    assert.equal(combo.ok, true);
    assert.equal(combo.patch.mode, 'vrr');
    assert.equal(combo.patch.localModel, 'standalone:8086');
    assert.equal(combo.patch.triggerNow, true);
    assert.deepEqual(combo.rejected, []);
  } finally {
    if (prevEndpoints === undefined) delete process.env.TARS_LOW_POWER_ENDPOINTS;
    else process.env.TARS_LOW_POWER_ENDPOINTS = prevEndpoints;
  }
  assert.equal(LOW_POWER_DEFAULTS.localModel, '');
});

/* ---------------- ⑤ GET 透传 ---------------- */

await test('P2-A-12 GET 透传：localModels / gpuSelection / localModel 原样带出（离线与桥在线两条路）', async () => {
  const discovery = {
    localModels: [
      { id: 'standalone:8084', label: '独立模型 :8084', source: 'standalone', endpoint: 'http://127.0.0.1:8084', available: true, needMiB: 0 },
    ],
    gpuSelection: {
      pickedIndex: '1', pickedUuid: UUID_B, pickedName: 'NVIDIA GeForce RTX 4090',
      freeMiB: 16697, needMiB: 10800, note: 'gpu: NVIDIA GeForce RTX 4090(smi 1) free=16697MiB 需>=10800MiB',
    },
  };

  const offline = await getLowPower({
    probeBridge: async () => false,
    probeLmc: async () => ({ online: false, detectedModels: [], activeModel: null, error: 'refused' }),
    readConfig: () => ({ mode: 'subtick', model: 'auto', localModel: 'standalone:8084' }),
    discover: async () => discovery,
  });
  assert.deepEqual(offline.localModels, discovery.localModels);
  assert.deepEqual(offline.gpuSelection, discovery.gpuSelection);
  assert.equal(offline.localModel, 'standalone:8084');

  // W45：独立小模型托管状态（每个模型各自 Best-Fit 卡）必须原样透出，两条路都要有。
  const standaloneSnap = {
    standaloneSpecs: [
      {
        modelId: 'qwen3.5-9b-q8_0', label: 'Qwen3.5-9B-Q8_0', modelFile: 'Qwen3.5-9B-Q8_0.gguf',
        modelPath: 'J:/AI PROJECTS/edge-models/Qwen3.5-9B-GGUF/Qwen3.5-9B-Q8_0.gguf', present: true,
        mmprojPath: 'J:/AI PROJECTS/edge-models/Qwen3.5-9B-GGUF/mmproj-BF16.gguf', needMiB: 11490,
        portSuggested: 8084, specError: null,
        gpu: { index: '1', uuid: UUID_B, freeMiB: 16697, note: 'gpu: free=16697MiB 需>=11490MiB' },
        running: null,
      },
    ],
    standaloneManaged: [{ modelId: 'qwen3.5-9b-q8_0', pid: 4242, port: 8084, startedAt: 1, args: ['--model', 'x'], logTail: [] }],
    standaloneError: null,
  };
  const offlineWithStandalone = await getLowPower({
    probeBridge: async () => false,
    probeLmc: async () => ({ online: false, detectedModels: [], activeModel: null, error: 'refused' }),
    readConfig: () => ({ mode: 'subtick', model: 'auto', localModel: 'standalone:8084' }),
    discover: async () => discovery,
    standalone: async () => standaloneSnap,
  });
  assert.deepEqual(offlineWithStandalone.standaloneSpecs, standaloneSnap.standaloneSpecs);
  assert.deepEqual(offlineWithStandalone.standaloneManaged, standaloneSnap.standaloneManaged);
  assert.equal(offlineWithStandalone.standaloneError, null);
  assert.equal(offlineWithStandalone.standaloneSpecs[0].gpu.uuid, UUID_B, 'UUID 原样带出');
  assert.equal(offlineWithStandalone.standaloneSpecs[0].gpu.freeMiB, 16697, 'freeMiB 原样带出');
  assert.match(offlineWithStandalone.standaloneSpecs[0].mmprojPath, /mmproj-BF16\.gguf/, 'mmprojPath 原样带出');
  assert.equal(offlineWithStandalone.standaloneSpecs[0].portSuggested, 8084);

  const online = await getLowPower({
    probeBridge: async () => true,
    probeLmc: async () => ({ online: true, detectedModels: ['LMC CHAT'], activeModel: 'LMC CHAT', error: null }),
    readConfig: () => ({ mode: 'vrr', model: 'auto', localModel: 'gguf:Qwen3.5-9B-Q8_0' }),
    fetchBridgeStatus: async () => ({ ok: true, mode: 'vrr', notes: [] }),
    discover: async () => discovery,
    standalone: async () => standaloneSnap,
  });
  assert.deepEqual(online.localModels, discovery.localModels);
  assert.deepEqual(online.gpuSelection, discovery.gpuSelection);
  assert.equal(online.localModel, 'gguf:Qwen3.5-9B-Q8_0');
  assert.deepEqual(online.standaloneSpecs, standaloneSnap.standaloneSpecs);
  assert.deepEqual(online.standaloneManaged, standaloneSnap.standaloneManaged);
  assert.equal(online.standaloneManaged[0].pid, 4242);

  // 兜底结构必须始终带这些字段（UI 不因缺字段报错）。
  const bare = offlineSnapshot({ config: { mode: 'subtick' } });
  assert.deepEqual(bare.localModels, []);
  assert.equal(typeof bare.gpuSelection, 'object');
  assert.equal(bare.localModel, '');
  assert.deepEqual(bare.standaloneSpecs, []);
  assert.deepEqual(bare.standaloneManaged, []);
  assert.equal(bare.standaloneError, null);

  // 托管快照抛错 ⇒ 只降级空列表，GET 不 500。
  const boomStandalone = await getLowPower({
    probeBridge: async () => false,
    probeLmc: async () => ({ online: false, detectedModels: [], activeModel: null, error: 'refused' }),
    readConfig: () => ({ mode: 'subtick', model: 'auto', localModel: '' }),
    discover: async () => discovery,
    standalone: async () => { throw new Error('standalone boom'); },
  });
  assert.deepEqual(boomStandalone.standaloneSpecs, []);
  assert.equal(boomStandalone.standaloneManaged.length, 0);
});

await test('P2-A-12b 活跃端点探活：8080 离线但 8084 在线 + vrr ⇒ 在线且不机械降级', async () => {
  const discovery8084 = {
    localModels: [{ id: 'standalone:8084', label: '独立模型 :8084', source: 'standalone', endpoint: 'http://127.0.0.1:8084', available: true, needMiB: 0 }],
    gpuSelection: { pickedIndex: '', pickedUuid: '', pickedName: '', freeMiB: 0, needMiB: 0, note: '' },
  };
  const noStandalone = async () => ({ standaloneSpecs: [], standaloneManaged: [], standaloneError: null });

  const online8084 = await getLowPower({
    ports: { localModel: 8080, bridgeCtrl: 3100 },
    probeBridge: async () => true,
    probeLmc: async (port) => (port === 8084
      ? { online: true, detectedModels: ['Qwen3.5-9B'], activeModel: 'Qwen3.5-9B', error: null }
      : { online: false, detectedModels: [], activeModel: null, error: 'refused' }),
    readConfig: () => ({ mode: 'vrr', model: 'auto', localModel: 'standalone:8084' }),
    fetchBridgeStatus: async () => ({ ok: true, mode: 'vrr', notes: [] }),
    discover: async () => ({ localModels: [], gpuSelection: discovery8084.gpuSelection }),
    standalone: noStandalone,
  });
  assert.equal(online8084.activeEndpointBaseURL, 'http://127.0.0.1:8084/v1');
  assert.equal(online8084.activeEndpointOnline, true, '活跃端点 8084 在线');
  assert.equal(online8084.lmcOnline, true, '活跃端点在线 ⇒ 不得再按 8080 误报 LMC 离线');
  assert.equal(online8084.mechanicalFallback, false, 'vrr + 8084 在线不得机械降级');
  assert.deepEqual(online8084.warnings, []);
  assert.equal(online8084.resolvedModel, 'Qwen3.5-9B', '按活跃端点实测模型解析');

  const offline8084 = await getLowPower({
    ports: { localModel: 8080, bridgeCtrl: 3100 },
    probeBridge: async () => true,
    probeLmc: async () => ({ online: false, detectedModels: [], activeModel: null, error: 'refused' }),
    readConfig: () => ({ mode: 'vrr', model: 'auto', localModel: 'standalone:8084' }),
    fetchBridgeStatus: async () => ({ ok: true, mode: 'vrr', notes: [] }),
    discover: async () => ({ localModels: [], gpuSelection: discovery8084.gpuSelection }),
    standalone: noStandalone,
  });
  assert.equal(offline8084.activeEndpointOnline, false);
  assert.equal(offline8084.mechanicalFallback, true, '活跃端点离线且无其它在线 ⇒ 机械降级');
  assert.match(String(offline8084.warnings[0]), /:8084/, '提示点名实际端口 8084');
  assert.doesNotMatch(String(offline8084.warnings[0]), /:8080/, '不再把错因写死给 8080');

  // 端点解析纯函数：standalone / 回环 URL / 桥回包 / 公网拒绝回默认。
  assert.deepEqual(resolveActiveEndpoint({ localModel: 'standalone:8084', ports: { localModel: 8080 } }),
    { baseURL: 'http://127.0.0.1:8084/v1', port: 8084, kind: 'standalone' });
  assert.equal(resolveActiveEndpoint({ localModel: 'http://127.0.0.1:8085/v1', ports: { localModel: 8080 } }).port, 8085);
  assert.deepEqual(resolveActiveEndpoint({ bridgeBaseURL: 'http://127.0.0.1:8080/v1', ports: { localModel: 8080 } }),
    { baseURL: 'http://127.0.0.1:8080/v1', port: 8080, kind: 'lmc' });
  assert.deepEqual(resolveActiveEndpoint({ localModel: 'http://8.8.8.8:8084/v1', ports: { localModel: 8080 } }),
    { baseURL: 'http://127.0.0.1:8080/v1', port: 8080, kind: 'lmc' });
});

await test('P2-A-12c 保存派生 baseURL：localModel=standalone:8084 落盘 8084，清空回 8080', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w47-lowpower-'));
  const cfg = path.join(tmp, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ socialV2: { lowPower: { mode: 'vrr', localModel: 'standalone:8084', baseURL: 'http://127.0.0.1:8080/v1' } } }), 'utf8');

  const r1 = await saveLowPowerConfig({ mode: 'vrr' }, { configFile: cfg });
  assert.equal(r1.ok, true, '保存成功');
  assert.equal(r1.config.baseURL, 'http://127.0.0.1:8084/v1', '按 localModel 派生 baseURL，不硬写 8080');

  const r2 = await saveLowPowerConfig({ localModel: '' }, { configFile: cfg });
  assert.equal(r2.ok, true);
  assert.equal(r2.config.baseURL, 'http://127.0.0.1:8080/v1', '清空选择后回默认 LMC 端口');
  fs.rmSync(tmp, { recursive: true, force: true });
});

/* ---------------- ⑥ UI 分组与选卡文案 ---------------- */

await test('P2-A-13 UI 下拉三分组 + Best-Fit 副行 + 无 innerHTML', () => {
  const ui = fs.readFileSync(path.join(REPO_ROOT, 'plugins/low-power/ui.js'), 'utf8');
  assert.match(ui, /LMC（:8080）/, 'LMC 组');
  assert.match(ui, /独立本地小模型（不进 LMC）/, '独立小模型组');
  assert.match(ui, /GGUF 预设（本机直跑）/, 'GGUF 预设组');
  assert.match(ui, /optgroup/, '必须用 optgroup 分组');
  assert.match(ui, /'local:' \+ m\.id/, '本地条目 value 走 local: 前缀');
  assert.match(ui, /推荐填高负载卡 GPU ' \+ pickedIndex \+ ' · free=' \+ freeText \+ ' MiB'/, 'Best-Fit 选卡副行文案');
  assert.match(ui, /gpu\.pickedIndex/, '副行读 gpuSelection.pickedIndex');
  assert.match(ui, /gpu\.freeMiB/, '副行读 gpuSelection.freeMiB');
  assert.match(ui, /gpu\.note/, '副行 title 带选卡说明');
  assert.match(ui, /standalone\.length === 0 && ggufPresets\.length === 0/, 'LMC 离线但仍有本地候选时下拉不得禁用');
  assert.match(ui, /localModel: picked\.slice\('local:'\.length\)/, '选本地模型发 localModel');
  assert.doesNotMatch(ui, /\.innerHTML\s*=/, '禁止 innerHTML（契约 §15.3）');
});


/* ---------------- 安全静态补充 ---------------- */

await test('P2-A-14 安全静态：不引 8083、白名单不含两个独立模型、mmproj 排除锚点在位', () => {
  const lpSrc = fs.readFileSync(path.join(REPO_ROOT, 'server/data/local/low-power.ts'), 'utf8');
  assert.ok(!lpSrc.includes('8083'), '低功耗层不得出现 8083 端口');
  assert.ok(!LOW_POWER_MODEL_NAMES.includes('Qwen3.5-9B'), 'Qwen3.5-9B 不进 LMC 模型白名单');
  assert.ok(!LOW_POWER_MODEL_NAMES.includes('Gemma-4-E4B'), 'Gemma-4-E4B 不进 LMC 模型白名单');
  assert.match(lpSrc, /mmproj-/, '默认 GGUF 扫描必须排除 mmproj-*');
});



await test('P2-A-15 scanGgufDir：递归下探子目录、排除 mmproj、size 透传估算', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w35-gguf-'));
  try {
    fs.mkdirSync(path.join(root, 'model-a'), { recursive: true });
    fs.mkdirSync(path.join(root, 'model-b', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'model-a', 'weight.gguf'), Buffer.alloc(2 * 1048576, 1));
    fs.writeFileSync(path.join(root, 'model-a', 'mmproj-F16.gguf'), Buffer.alloc(1024, 2));
    fs.writeFileSync(path.join(root, 'model-b', 'sub', 'w2.gguf'), Buffer.alloc(4 * 1048576, 3));
    const entries = await scanGgufDir(root);
    const names = entries.map((e) => e.name);
    assert.ok(names.includes('weight'), '根层与一级子目录的 .gguf 必须扫到');
    assert.ok(names.includes('w2'), '二级子目录的 .gguf 必须下探到');
    assert.ok(!names.some((n) => n.startsWith('mmproj-')), 'mmproj-* 必须排除');
    const weight = entries.find((e) => e.name === 'weight');
    assert.equal(weight.size, 2 * 1048576, 'size 必须透传');
    assert.equal(estimateNeedMiB('weight', weight.size), Math.ceil(2 * 1.15), '未知模型按字节 1.15 倍估算');
    const realDir = 'J:\\AI PROJECTS\\edge-models';
    if (fs.existsSync(realDir)) {
      const real = await scanGgufDir(realDir);
      assert.ok(real.length >= 1, '真机 edge-models 至少应扫到 1 个 .gguf');
      assert.ok(!real.some((e) => e.name.startsWith('mmproj-')), '真机列表不得含 mmproj-*');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
await test('P2-A-16 桥在线 localModel：服务端 best-effort 本地兜底落盘，桥 rejected 如实透出不吞', async () => {
  // A. 桥侧把 localModel 回进 rejected；服务端仍本地落盘一次，主回包 200 且 localModelSaved=true。
  const savedCallsA = [];
  const resA = makeRes();
  await handleLowPowerPost(
    makeReq({ headers: { 'x-tars-token': newToken() }, body: { mode: 'vrr', localModel: 'standalone:8084' } }),
    resA,
    {
      snapshot: async () => ({ activeModel: null, detectedModels: [] }),
      proxyPost: async () => ({ ok: true, response: { ok: true, mode: 'vrr', rejected: ['localModel'] } }),
      saveConfig: async (patch) => { savedCallsA.push(patch); return { ok: true, saved: true, backup: null, config: {} }; },
    },
  );
  assert.equal(resA.status, 200, '兜底落盘失败也不得 500；本场景落盘成功更应 200');
  const bodyA = JSON.parse(resA.body);
  assert.equal(bodyA.via, 'bridge');
  assert.deepEqual(savedCallsA, [{ localModel: 'standalone:8084' }], '只带 localModel 这一键落盘，调用一次');
  assert.deepEqual(bodyA.rejected, ['localModel'], '桥侧 rejected 如实透出，不吞');
  assert.equal(bodyA.localModel, 'standalone:8084', '响应继续回显 localModel');
  assert.equal(bodyA.localModelSaved, true);

  // B. 兜底落盘抛错：主回包仍 200 不 500，标记 localModelSaved=false。
  const resB = makeRes();
  await handleLowPowerPost(
    makeReq({ headers: { 'x-tars-token': newToken() }, body: { mode: 'vrr', localModel: 'standalone:8084' } }),
    resB,
    {
      snapshot: async () => ({ activeModel: null, detectedModels: [] }),
      proxyPost: async () => ({ ok: true, response: { ok: true, mode: 'vrr', rejected: ['localModel'] } }),
      saveConfig: async () => { throw new Error('disk gone'); },
    },
  );
  assert.equal(resB.status, 200, 'saveConfig 抛错不得把主回包打成 500');
  const bodyB = JSON.parse(resB.body);
  assert.equal(bodyB.via, 'bridge');
  assert.equal(bodyB.localModelSaved, false);
  assert.deepEqual(bodyB.rejected, ['localModel']);

  // C. patch 不带 localModel 时不触发兜底落盘。
  const savedCallsC = [];
  const resC = makeRes();
  await handleLowPowerPost(
    makeReq({ headers: { 'x-tars-token': newToken() }, body: { mode: 'vrr' } }),
    resC,
    {
      snapshot: async () => ({ activeModel: null, detectedModels: [] }),
      proxyPost: async () => ({ ok: true, response: { ok: true, mode: 'vrr', rejected: [] } }),
      saveConfig: async (patch) => { savedCallsC.push(patch); return { ok: true, saved: true, backup: null, config: {} }; },
    },
  );
  assert.equal(resC.status, 200);
  assert.equal(savedCallsC.length, 0, '无 localModel 键时不做兜底落盘');
});

/* ---------------- ⑦ W45 托管启停路由 ---------------- */

await test('P2-A-17 POST /api/low-power/standalone：同一 handleWrite 门链 + start/stop + 端口只认独立档', async () => {
  const started = [];
  const deps = {
    start: async (input) => {
      started.push(input);
      return {
        ok: true, already: false, modelId: 'qwen3.5-9b-q8_0', pid: 4242, port: input.port ?? 8084,
        gpu: { index: '1', uuid: UUID_B, freeMiB: 16697, note: 'gpu: free=16697MiB 需>=11490MiB' },
        llamaServer: 'D:\\fake\\llama-server.exe', args: ['--model', 'x'], logTail: [],
      };
    },
    stop: () => ({ ok: true, stopped: 1, models: ['qwen3.5-9b-q8_0'] }),
  };

  // start：过门链后回实际端口与选卡
  const resStart = makeRes();
  await handleLowPowerStandalonePost(
    makeReq({ url: '/api/low-power/standalone', headers: { 'x-tars-token': newToken() }, body: { action: 'start', modelId: 'qwen3.5-9b-q8_0' } }),
    resStart,
    deps,
  );
  assert.equal(resStart.status, 200, resStart.body);
  const bodyStart = JSON.parse(resStart.body);
  assert.equal(bodyStart.ok, true);
  assert.equal(bodyStart.pid, 4242);
  assert.equal(bodyStart.port, 8084);
  assert.equal(bodyStart.gpu.uuid, UUID_B, '启动后返回实际选卡');
  assert.equal(started.length, 1);
  assert.equal(started[0].port, undefined, '未指定端口时交给 standalone-llm 用模型默认端口');

  // stop：幂等停止
  const resStop = makeRes();
  await handleLowPowerStandalonePost(
    makeReq({ url: '/api/low-power/standalone', headers: { 'x-tars-token': newToken() }, body: { action: 'stop', modelId: 'gemma' } }),
    resStop,
    deps,
  );
  assert.equal(resStop.status, 200, resStop.body);
  assert.equal(JSON.parse(resStop.body).stopped, 1);

  // 端口只认 8084/8085/8090：8080（LMC）、8083（ninfermax）、9000 一律 400
  for (const port of [8080, 8083, 9000]) {
    const resPort = makeRes();
    await handleLowPowerStandalonePost(
      makeReq({ url: '/api/low-power/standalone', headers: { 'x-tars-token': newToken() }, body: { action: 'start', modelId: 'gemma', port } }),
      resPort,
      deps,
    );
    assert.equal(resPort.status, 400, `端口 ${port} 必须 400`);
    assert.equal(JSON.parse(resPort.body).field, 'port');
  }

  // 缺 modelId ⇒ 400 invalid_value；缺 token ⇒ 403 token_invalid（门链在场）
  const resNoModel = makeRes();
  await handleLowPowerStandalonePost(
    makeReq({ url: '/api/low-power/standalone', headers: { 'x-tars-token': newToken() }, body: { action: 'start' } }),
    resNoModel,
    deps,
  );
  assert.equal(resNoModel.status, 400);
  assert.equal(JSON.parse(resNoModel.body).field, 'modelId');

  const resNoToken = makeRes();
  await handleLowPowerStandalonePost(
    makeReq({ url: '/api/low-power/standalone', body: { action: 'start', modelId: 'gemma' } }),
    resNoToken,
    deps,
  );
  assert.equal(resNoToken.status, 403);
  assert.equal(JSON.parse(resNoToken.body).error, 'token_invalid');

  // 非法 action ⇒ 400 action_not_allowed（白名单只放行 start/stop）
  const resBadAction = makeRes();
  await handleLowPowerStandalonePost(
    makeReq({ url: '/api/low-power/standalone', headers: { 'x-tars-token': newToken() }, body: { action: 'restart', modelId: 'gemma' } }),
    resBadAction,
    deps,
  );
  assert.equal(resBadAction.status, 400);
  assert.equal(JSON.parse(resBadAction.body).error, 'action_not_allowed');

  // Android 拒绝 ⇒ 409 + offloadHint，前端据此提示走局域网
  const resAndroid = makeRes();
  await handleLowPowerStandalonePost(
    makeReq({ url: '/api/low-power/standalone', headers: { 'x-tars-token': newToken() }, body: { action: 'start', modelId: 'gemma' } }),
    resAndroid,
    {
      start: async () => ({
        ok: false, error: 'android_not_supported', detail: 'Android 端不托管',
        offloadHint: { ports: [8084, 8085, 8090], target: 'pc-standalone-llm', detail: 'PC 起、局域网取用' },
      }),
      stop: deps.stop,
    },
  );
  assert.equal(resAndroid.status, 409);
  const bodyAndroid = JSON.parse(resAndroid.body);
  assert.equal(bodyAndroid.error, 'android_not_supported');
  assert.deepEqual(bodyAndroid.offloadHint.ports, [8084, 8085, 8090]);
});

/* ---------------- 汇总 ---------------- */
console.log('');
if (failures > 0) {
  console.error('W35-P2-A 回归：' + failures + ' 项失败');
  process.exit(1);
}
console.log('W35-P2-A 回归全绿（17 项）');
