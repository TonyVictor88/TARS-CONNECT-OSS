#!/usr/bin/env node
/**
 * W58 · 「低功耗小模型模式切不过去」专项回归（卡 261124190410-aeac / 线 L-261124-7840）
 *
 * 纯离线、可复跑：不启动任何真实进程、不联网、不碰真实模型目录、不读 8084 运行态。
 * 覆盖任务书四类断点：
 *   ① 未启动模型时点「小模型模式」不回弹、进配置态、展开下拉、可触发 standalone start + activate；
 *   ② 已启动（running）模型时点「小模型模式」直接切 VRR 接管、不重复 spawn；
 *   ③ 后端 standalone 启动参数构建 / 端口与模型校验 / activate:true 与 mode 衔接；
 *   ④ 失败错误信息透传（error/detail/logTail 必须出现在回执或响应里，不吞错）。
 *
 * 夹具纪律：后端行为断言全部用桩（queryCards / walk / probePort / probeHealth / spawn / proxyPost），
 * 不跑 nvidia-smi、不读 LMC config、不 spawn llama-server、不写盘。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail: detail || '' });
  } catch (error) {
    results.push({ name, ok: false, detail: String(error?.message ?? error) });
  }
}
async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || '' });
  } catch (error) {
    results.push({ name, ok: false, detail: String(error?.message ?? error) });
  }
}
const must = (cond, msg) => { if (!cond) throw new Error(msg); };
const count = (src, needle) => src.split(needle).length - 1;

/* ──────────────────────────── ① 前端：未启动进配置态 ──────────────────────────── */

const uiSrc = read('plugins/low-power/ui.js');

check('W58-A1 四档主控齐备，standalone 分支展开小模型配置行并聚焦下拉', () => {
  must(/\['mechanical', '机械模式'/.test(uiSrc), '缺少「机械模式」档');
  must(/\['standalone', '小模型模式'/.test(uiSrc), '缺少「小模型模式」档');
  must(/\['lmc', 'LMC 动态'/.test(uiSrc), '缺少「LMC 动态」档');
  must(/\['off', '关闭'/.test(uiSrc), '缺少「关闭」档');
  // 点小模型模式必须把 saLine 展开（不能被禁用 / 静默回弹机械模式），并把焦点落到下拉。
  must(/st\.saLine\.style\.display\s*=\s*''/.test(uiSrc), 'standalone 分支未展开 saLine 配置行');
  must(/st\.saSel\.focus\(\)/.test(uiSrc), '展开后未聚焦小模型下拉');
  return '四档齐备；standalone 分支展开 saLine + focus saSel';
});

check('W58-A2 启动动作可达：下拉 change → runSa；running 直切 VRR，未运行走 start+activate', () => {
  // 启动动作至少有一种可达路径：下拉 change 监听（显式「启动并切入」按钮为可选增强，不强制唯一实现）。
  must(/st\.saSel\.addEventListener\('change'/.test(uiSrc), '下拉 change 未挂接 runSa');
  must(/void runSa\(\)/.test(uiSrc), 'change 监听未触发 runSa');
  // 已运行：直接切 VRR 接管，不重新拉起。
  must(/postLowPower\(ctx, \{ mode: 'vrr', localModel: m\.id, model: 'auto' \}\)/.test(uiSrc), 'running 态未走 postLowPower vrr/localModel/model=auto');
  // 未运行：standalone start + activate:true。
  must(/postStandalone\(ctx, \{ action: 'start', modelId: m\.modelId, port: m\.port, activate: true \}\)/.test(uiSrc), '未运行态未提交 standalone start + activate:true');
  return 'change→runSa；running→VRR 接管；否则→start+activate:true';
});

check('W58-A3 失败不吞错：saErrorText 收集 error/detail/logTail/message，回执拼接透传', () => {
  must(/function saErrorText\(res\)/.test(uiSrc), '缺少 saErrorText 失败回执汇总函数');
  must(/typeof res\.error === 'string'/.test(uiSrc), 'saErrorText 未收集 error');
  must(/typeof res\.detail === 'string'/.test(uiSrc), 'saErrorText 未收集 detail');
  must(/res\.logTail/.test(uiSrc), 'saErrorText 未收集 logTail');
  must(/typeof res\.message === 'string'/.test(uiSrc), 'saErrorText 未收集 message');
  must(/saErrorText\(res\)/.test(uiSrc), 'runSa 失败回执未拼接 saErrorText');
  return 'error / detail / logTail 尾行 / message 四级错误全透传';
});

check('W58-A4 modelId 兜底：两款预设在后端缺 specs/managed 时仍解析出非空 modelId', () => {
  must(/SA_FALLBACK_MODEL_ID\s*=/.test(uiSrc), '缺少 SA_FALLBACK_MODEL_ID 兜底表');
  must(/qwen:\s*'Qwen3\.5-9B-Q8_0'/.test(uiSrc), 'Qwen3.5-9B 兜底 modelId 缺失');
  must(/gemma:\s*'gemma-4-E4B-it-Q4_K_M'/.test(uiSrc), 'Gemma-4-E4B 兜底 modelId 缺失');
  must(/SA_FALLBACK_MODEL_ID\[d\.key\]/.test(uiSrc), 'standaloneSnapshot 兜底链未接 SA_FALLBACK_MODEL_ID');
  return 'Qwen3.5-9B(8084) / Gemma-4-E4B(8085) 永远有非空兜底 modelId';
});

check('W58-A5 既有禁词不回归：低功耗卡不得复活已迁走的接管主脑文案', () => {
  must(!uiSrc.includes('启动并接管 VRR'), '不得出现已迁走的「启动并接管 VRR」');
  must(!uiSrc.includes('切为低功耗主脑'), '不得出现已迁走的「切为低功耗主脑」');
  return '两条禁词均未出现';
});

await checkAsync('W58-A6 行为：空快照两款模型可见、stopped 且非 running（不回弹机械态）', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'plugins/low-power/ui.js')).href + '?w58=' + Date.now());
  const snap = mod.default && mod.default.__pure && mod.default.__pure.standaloneSnapshot;
  must(typeof snap === 'function', 'ui.js 未导出 __pure.standaloneSnapshot');
  const empty = snap({});
  must(Array.isArray(empty.models) && empty.models.length === 2, `模型项应为 2，实得 ${empty.models.length}`);
  const q = empty.models.find((m) => m.port === 8084);
  const g = empty.models.find((m) => m.port === 8085);
  must(q && g, '8084 / 8085 两款预设必须可见');
  must(q.modelId && g.modelId, '两款 modelId 必须非空（兜底链生效）');
  must(q.status === 'stopped' && g.status === 'stopped', '空快照两款都应 stopped');
  must(q.running === false && g.running === false, '空快照不得误报 running');
  return `兜底 modelId=${q.modelId} / ${g.modelId}，均 stopped`;
});

await checkAsync('W58-A7 行为：running 项被识别为接管态，failed 项透出 lastError 与日志尾', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'plugins/low-power/ui.js')).href + '?w58b=' + Date.now());
  const snap = mod.default.__pure.standaloneSnapshot;
  const live = snap({ standaloneManaged: [{ modelId: 'qwen3.5-9b-q8_0', port: 8084, status: 'running', pid: 58640 }] });
  const qLive = live.models.find((m) => m.port === 8084);
  const gLive = live.models.find((m) => m.port === 8085);
  must(qLive.running === true && qLive.status === 'running', '8084 running 项必须识别为 running');
  must(gLive.running === false, '8085 未在跑不得报 running');

  const failed = snap({ standaloneManaged: [{ port: 8085, status: 'failed', lastError: 'llama-server exited code=1', logTail: ['mmproj load failed'] }] });
  const gFail = failed.models.find((m) => m.port === 8085);
  must(gFail.status === 'failed', 'failed 项状态必须落 failed');
  must(/exited code=1/.test(gFail.lastError || ''), 'failed 项必须带出真实 lastError');
  must(/mmproj load failed/.test(gFail.logLine || ''), 'failed 项必须带出日志尾行');
  return 'running 识别 / failed 错误与日志尾透出';
});

/* ──────────────────────────── ③ 后端：参数构建 / 校验 / 接管衔接 ──────────────────────────── */

const llm = await import(pathToFileURL(path.join(ROOT, 'server/data/local/standalone-llm.ts')).href + '?w58=' + Date.now());
/* runtime/ops 必须与 write-gate 内的 verifyBoundToken 共用同一模块实例（token 表是模块级 Map），
   不能带查询后缀，否则会拿到空表导致 403 token_invalid。 */
const rt = await import(pathToFileURL(path.join(ROOT, 'server/plugins/runtime.ts')).href);
const ops = await import(pathToFileURL(path.join(ROOT, 'server/routes/low-power-ops.ts')).href);
const {
  STANDALONE_MODELS,
  STANDALONE_PORTS,
  DEFAULT_CTX_SIZE,
  resetManagedModels,
  buildStandaloneLaunchSpec,
  startStandaloneModel,
  getStandaloneModelsStatus,
  resolveStandaloneModel,
} = llm;

/* W61：冷启动健康宽限必须放宽到 150s，且进程早退观察窗口保持短窗口（不拖住启动回包）。 */
check('W58-A5b 冷启动 health_timeout 放宽到 150s，早退观察仍走 600ms', () => {
  const llmSrc = read('server/data/local/standalone-llm.ts');
  must(/STANDALONE_HEALTH_TIMEOUT_MS\s*=\s*150_000/.test(llmSrc), '缺少 STANDALONE_HEALTH_TIMEOUT_MS = 150_000');
  must(/deps\.healthTimeoutMs\s*\?\?\s*STANDALONE_HEALTH_TIMEOUT_MS/.test(llmSrc), '健康宽限未改走 healthTimeoutMs / 150s');
  must(/startupWaitMs\s*\?\?\s*STANDALONE_READY_GRACE_MS/.test(llmSrc), '早退观察窗口不得被 150s 拖长');
  return 'health=150s / early-exit=600ms';
});

/* W64：点小模型模式后轮询不得回弹 LMC；saLine 必须有显式启动按钮。 */
await checkAsync('W64-A 点击小模型模式后连续轮询仍保持 standalone，不回落 LMC', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'plugins/low-power/ui.js')).href + '?w64=' + Date.now());
  const active = mod.default && mod.default.__pure && mod.default.__pure.modeUiActive;
  must(typeof active === 'function', 'ui.js 未导出 __pure.modeUiActive');
  const intent = { wantStandalone: true };
  for (let i = 0; i < 5; i += 1) {
    const got = active(intent, { profile: 'lmc', mode: 'vrr', lmcOnline: true });
    must(got === 'standalone', `第 ${i + 1} 次轮询应保持 standalone，实得 ${got}`);
  }
  must(active({ wantStandalone: false }, { profile: 'standalone' }) === 'standalone', '服务端真实 standalone 必须保持');
  must(active({ wantStandalone: false }, { profile: 'starting' }) === 'standalone', '服务端 starting 必须保持');
  must(active({ wantStandalone: false }, { profile: 'lmc' }) === 'lmc', '未点小模型时必须按服务端 LMC');
  return '意图态连续 5 次轮询不回弹；真实 standalone/starting 优先';
});

check('W64-B saLine 显式启动按钮 + 轮询只按 uiActive 显示', () => {
  must(/st\.saGoB = btn\(ui, '启动并切入'/.test(uiSrc), 'saLine 缺少常驻显式「启动并切入」按钮');
  must(/onClick: \(\) => \{ void runSa\(\); \}/.test(uiSrc), '显式按钮未直接调用 runSa');
  must(/立即接管/.test(uiSrc), '已运行项未切到「立即接管」文案');
  must(/st\.saLine\.style\.display = uiActive === 'standalone'/.test(uiSrc), 'saLine 显隐未按 uiActive 保持');
  must(/四档模式 \/ 模型选择/.test(uiSrc), '模式栏标题未改为「四档模式 / 模型选择」');
  must(/action: 'stop', modelId: m\.modelId, port: m\.port/.test(uiSrc), '切回 LMC 未先停托管小模型');
  must(/mode: 'vrr', localModel: '', model: 'auto'/.test(uiSrc), '切回 LMC 未复位 auto');
  return '显式按钮 + 立即接管 + uiActive 显隐 + LMC 复位 auto';
});

const MIB = 1024 * 1024;
const DIR = 'D:\\w58-models';
const LLAMA_EXE = 'D:\\fake\\llama-server.exe';
const QWEN_FILE = path.join(DIR, STANDALONE_MODELS[0].file);
const GEMMA_FILE = path.join(DIR, STANDALONE_MODELS[1].file);
const MMPROJ_FILE = path.join(DIR, 'mmproj-gemma-4-E4B-f16.gguf');

function baseFiles() {
  return {
    [QWEN_FILE]: 10_600_000_000,
    [GEMMA_FILE]: 5_400_000_000,
    [MMPROJ_FILE]: 600 * MIB,
    [LLAMA_EXE]: 1,
  };
}
function baseListing() {
  return { [DIR]: [STANDALONE_MODELS[0].file, STANDALONE_MODELS[1].file, 'mmproj-gemma-4-E4B-f16.gguf'] };
}
function fakeDeps(over = {}) {
  const sizes = new Map(Object.entries(baseFiles()));
  return {
    env: {},
    lmcConfigPath: null,
    exists: (p) => sizes.has(p),
    sizeOf: (p) => (sizes.has(p) ? sizes.get(p) : null),
    listDir: (d) => baseListing()[d] ?? [],
    walk: () => [QWEN_FILE, GEMMA_FILE, MMPROJ_FILE],
    queryCards: async () => [
      { index: '0', uuid: 'GPU-w58-aaaa', name: 'RTX 3080', total: 24564, used: 1000, free: 22000 },
      { index: '1', uuid: 'GPU-w58-bbbb', name: 'RTX 3080', total: 24564, used: 2000, free: 20000 },
    ],
    ...over,
  };
}

await checkAsync('W58-B1 启动参数构建：Qwen 8084 / Gemma 8085，128K ctx，Gemma 自动配 mmproj', async () => {
  const q = await buildStandaloneLaunchSpec({ model: STANDALONE_MODELS[0].id, modelPath: QWEN_FILE }, fakeDeps());
  must(q.ok === true, JSON.stringify(q));
  must(q.spec.port === 8084, `Qwen 默认端口应为 8084，实得 ${q.spec.port}`);
  must(q.spec.args[0] === '--model' && q.spec.args[1] === QWEN_FILE, 'argv 首参 --model 指向 Qwen gguf');
  const ci = q.spec.args.indexOf('--ctx-size');
  must(ci > 0 && q.spec.args[ci + 1] === String(DEFAULT_CTX_SIZE), '默认上下文必须 131072');
  must(q.spec.args.includes('--n-gpu-layers'), '必须带 --n-gpu-layers 全量卸载');

  const g = await buildStandaloneLaunchSpec({ model: STANDALONE_MODELS[1].id, modelPath: GEMMA_FILE }, fakeDeps());
  must(g.ok === true, JSON.stringify(g));
  must(g.spec.port === 8085, `Gemma 默认端口应为 8085，实得 ${g.spec.port}`);
  must(g.spec.mmprojPath === MMPROJ_FILE, '同目录家族词命中的 mmproj 必须自动配上');
  const mi = g.spec.args.indexOf('--mmproj');
  must(mi > 0 && g.spec.args[mi + 1] === MMPROJ_FILE, 'argv 必须带 --mmproj 指向投影文件');
  return 'Qwen:8084 / Gemma:8085 + 128K + Gemma mmproj 配对';
});

await checkAsync('W58-B2 端口与模型校验：LMC/ninfermax/陌生端口拒，陌生模型拒', async () => {
  for (const port of [8080, 8083]) {
    const r = await buildStandaloneLaunchSpec({ model: STANDALONE_MODELS[1].id, modelPath: GEMMA_FILE, port }, fakeDeps());
    must(r.ok === false && r.error === 'port_conflict', `端口 ${port} 必须 port_conflict，实得 ${JSON.stringify(r)}`);
  }
  for (const port of [9000, 3100, 3210]) {
    const r = await buildStandaloneLaunchSpec({ model: STANDALONE_MODELS[1].id, modelPath: GEMMA_FILE, port }, fakeDeps());
    must(r.ok === false && r.error === 'port_not_standalone', `端口 ${port} 必须 port_not_standalone，实得 ${r.error}`);
  }
  const unknown = await buildStandaloneLaunchSpec({ model: 'llama-3-8b' }, fakeDeps());
  must(unknown.ok === false && unknown.error === 'unknown_model', '陌生模型必须 unknown_model');
  must(resolveStandaloneModel('Qwen3.5-9B-Q8_0.gguf').id === STANDALONE_MODELS[0].id, '文件名解析回 Qwen 条目');
  must(resolveStandaloneModel('gemma').id === STANDALONE_MODELS[1].id, '族名 gemma 回 Gemma 条目');
  return '8080/8083 硬拒；9000/3100/3210 拒；未知模型拒；别名解析正常';
});

await checkAsync('W58-B3 端口健康且模型匹配 → adopt 接管复用：不重复 spawn，回 adopted/already/running', async () => {
  resetManagedModels();
  let spawnCount = 0;
  const deps = fakeDeps({
    probePort: async () => true,
    probeHealth: async () => true,
    spawn: () => { spawnCount += 1; throw new Error('adopt 路径不得 spawn'); },
  });
  const res = await startStandaloneModel({ model: STANDALONE_MODELS[0].id }, deps);
  must(res.ok === true, JSON.stringify(res));
  must(res.already === true, '接管复用必须 already:true');
  must(res.adopted === true, '接管外部进程必须 adopted:true');
  must(res.status === 'running', '接管态必须 running');
  must(spawnCount === 0, `adopt 路径不得 spawn，实际 spawn ${spawnCount} 次`);
  must(res.port === 8084, '接管端口沿用 8084');
  return `adopted:true / already:true / running，spawn=0，端口 ${res.port}`;
});

await checkAsync('W58-B4 状态派生：无托管记录但端点健康 → external adopted（pid=null，不写托管表杀进程）', async () => {
  resetManagedModels();
  const deps = fakeDeps({
    probeHealth: async () => true,
    queryCards: async () => [],
    llamaServer: 'D:\\fake\\llama-server.exe',
  });
  const st = await getStandaloneModelsStatus(deps);
  must(st.ok === true, JSON.stringify(st));
  const q = st.managed.find((m) => m.modelId === STANDALONE_MODELS[0].id);
  must(q, '健康端点必须被派生进 managed 列表');
  must(q.adopted === true, '派生记录必须 adopted:true');
  must(q.source === 'adopted', '来源必须 source:adopted');
  must(q.pid === null, '外部 adopted 记录 pid 必须为 null（stop 不得杀外部进程）');
  must(q.status === 'running', '派生视图必须 running');
  return 'external adopted：adopted/source 齐，pid=null';
});

await checkAsync('W58-B5 启动失败透传：子进程早退落 failed，结构化 error/detail 不吞错', async () => {
  resetManagedModels();
  const spawn = () => {
    const handlers = {};
    return {
      pid: 4343,
      kill: () => true,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: (event, cb) => { handlers[event] = cb; if (event === 'exit') setTimeout(() => cb(1, null), 5); },
    };
  };
  const deps = fakeDeps({ spawn, startupWaitMs: 20, probePort: async () => false, llamaServer: LLAMA_EXE });
  const r = await startStandaloneModel({ model: STANDALONE_MODELS[0].id }, deps);
  must(r.ok === false, JSON.stringify(r));
  must(r.error === 'process_exited', `早退错误码应为 process_exited，实得 ${r.error}`);
  must(String(r.detail ?? '').length > 0 || String(r.lastError ?? '').length > 0, '失败必须带 detail/lastError 排障信息');
  const st = await getStandaloneModelsStatus(deps);
  const q = st.models.find((m) => m.modelId === STANDALONE_MODELS[0].id);
  must(q.status === 'failed', '失败状态必须落 failed，不能显示 running');
  return 'process_exited + detail 透出 + 状态 failed';
});

/* ──────────────────────────── ③ 后端：vrr 衔接，不被 mechanicalFallback 打回 ──────────────────────────── */

const lp = await import(pathToFileURL(path.join(ROOT, 'server/data/local/low-power.ts')).href + '?w58=' + Date.now());

check('W58-C1 offlineSnapshot：subtick 恒机械；vrr 下独立端点在线不算 0 模型机械模式；全离线才回落', () => {
  const snap = (over) => lp.offlineSnapshot({
    config: { mode: 'vrr', localModel: '', model: 'auto' },
    active: { baseURL: '', port: 0, online: false },
    standalone: { standaloneManaged: [] },
    discovery: { localModels: [] },
    ...over,
  });
  // subtick 恒算机械模式。
  const sub = snap({ config: { mode: 'subtick' } });
  must(sub.mechanicalFallback === true, 'subtick 必须 mechanicalFallback=true');

  // vrr + 活跃端点离线 + 独立托管 running ⇒ 不打回机械模式。
  const vrrLive = snap({
    config: { mode: 'vrr', localModel: 'standalone:8084', model: 'auto' },
    standalone: { standaloneManaged: [{ status: 'running', port: 8084 }] },
  });
  must(vrrLive.mechanicalFallback === false, 'vrr 且独立端点在线时不得判机械模式');
  must(vrrLive.profile === 'standalone', `profile 应为 standalone，实得 ${vrrLive.profile}`);

  // vrr + 活跃离线 + 无任何独立在线 ⇒ 回落机械模式。
  const vrrDead = snap({});
  must(vrrDead.mechanicalFallback === true, 'vrr 全离线时必须回落机械模式');
  return 'subtick=true；vrr+独立在线=false；vrr 全离线=true';
});

/* ──────────────────────────── ④ 路由层：参数兼容 / 失败透传 / activate 衔接 ──────────────────────────── */

const opsSrc = read('server/routes/low-power-ops.ts');

check('W58-D1 路由静态：modelId/model 双字段兼容；失败 502 带 error/detail/logTail；activate 落 bridge', () => {
  must(/body\.modelId === 'string'/.test(opsSrc) && /body\.model === 'string'/.test(opsSrc), 'modelId 与 model 双字段必须都兼容');
  must(/sendJson\(res, isAndroid \? 409 : 502, \{/.test(opsSrc), 'start 失败必须回 502（Android 409）');
  must(/error: lastError/.test(opsSrc), '502 回包必须带 error');
  must(/detail/.test(opsSrc), '502 回包必须带 detail');
  must(/logTail/.test(opsSrc), '502 回包必须带 logTail');
  must(/applyPatch\(standaloneEndpointPatch\(startedPort\)/.test(opsSrc), 'activate:true 必须把独立端点 patch 落回桥/配置');
  must(/adopted: out\.adopted === true/.test(opsSrc), 'start 回包必须回传 adopted 标记');
  must(/validateStandalonePort/.test(opsSrc), '端口校验必须走 validateStandalonePort 白名单');
  return '双字段兼容 + 502 三级错误 + activate patch + adopted 回包';
});

await checkAsync('W58-D2 validateStandalonePort：只认 8084/8085/8090，其余端口拒，缺省放行', async () => {
  for (const port of STANDALONE_PORTS) {
    const r = ops.validateStandalonePort(port);
    must(r.ok === true && r.port === port, `端口 ${port} 应放行`);
  }
  for (const port of [8080, 8083, 9000, 3100, 3210, 9999]) {
    const r = ops.validateStandalonePort(port);
    must(r.ok === false, `端口 ${port} 必须被拒`);
  }
  const empty = ops.validateStandalonePort(undefined);
  must(empty.ok === true && empty.port === undefined, '缺省端口必须放行（交给模型默认档）');
  return '白名单 8084/8085/8090；8080/8083/陌生端口拒；undefined 放行';
});

/* 路由行为桩：门链 token 用运行时签发，副作用（快照/桥透传/落盘）全部注入桩。 */
function makeReq({ method = 'POST', url = '/api/low-power/standalone', headers = {}, body = null } = {}) {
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
    writeHead(status, h) { this.status = status; if (h && typeof h === 'object') Object.assign(this.headers, h); return this; },
    end(b) { this.body = b == null ? '' : String(b); },
    setHeader() {},
    getHeader() { return undefined; },
  };
}
const token = () => rt.issueBoundToken('low-power', 'low-power').token;
const quietDeps = {
  snapshot: async () => ({}),
  proxyPost: async () => ({ ok: true, response: { mode: 'vrr', model: 'auto', localModel: 'standalone:8084' } }),
  saveConfig: async () => ({ ok: true, config: {} }),
};

await checkAsync('W58-D3 路由行为：start 失败回 502 且 error/detail/logTail 全透出，不假报成功', async () => {
  const res = makeRes();
  const start = async () => ({
    ok: false,
    error: 'process_exited',
    detail: 'code=1 · gguf load failed',
    lastError: 'process_exited',
    logTail: ['chat template parse failed', 'exit(1)'],
  });
  await ops.handleLowPowerStandalonePost(
    makeReq({ headers: { 'x-tars-token': token() }, body: { action: 'start', modelId: 'qwen3.5-9b-q8_0' } }),
    res,
    { ...quietDeps, start },
  );
  must(res.status === 502, `失败必须 502，实得 ${res.status}`);
  const body = JSON.parse(res.body);
  must(body.ok === false, '失败回包 ok 必须 false');
  must(/process_exited/.test(body.error || ''), '回包 error 必须透出真实错误码');
  must(/gguf load failed/.test(body.detail || ''), '回包 detail 必须透出排障详情');
  must(Array.isArray(body.logTail) && body.logTail.length > 0, '回包必须带 logTail 尾行');
  return `502 + error/detail/logTail 透出（${body.logTail.length} 行日志尾）`;
});

await checkAsync('W58-D4 路由行为：start 成功 + activate:true → 200，activation 落 vrr/auto/standalone:8084', async () => {
  const res = makeRes();
  const started = [];
  const start = async (input) => {
    started.push(input);
    return { ok: true, modelId: 'qwen3.5-9b-q8_0', pid: 4242, port: 8084, already: false, adopted: false, status: 'running', llamaServer: 'D:\\fake\\llama-server.exe', args: ['--model', 'x'], logTail: [] };
  };
  await ops.handleLowPowerStandalonePost(
    makeReq({ headers: { 'x-tars-token': token() }, body: { action: 'start', modelId: 'qwen3.5-9b-q8_0', activate: true } }),
    res,
    { ...quietDeps, start },
  );
  must(res.status === 200, `成功必须 200，实得 ${res.status} · ${res.body}`);
  const body = JSON.parse(res.body);
  must(body.ok === true, '成功回包 ok 必须 true');
  must(body.port === 8084, '回包端口必须 8084');
  must(body.activation && body.activation.ok === true, 'activate 接管必须成功');
  must(body.activation.mode === 'vrr', 'activation.mode 必须 vrr');
  must(body.activation.localModel === 'standalone:8084', 'activation.localModel 必须 standalone:8084');
  must(body.activation.model === 'auto', 'activation.model 必须 auto（桥侧实测跟随）');
  must(started[0].model === 'qwen3.5-9b-q8_0', 'start 桩收到的模型名必须透传');
  return '200 + activation(vrr/auto/standalone:8084) 落桥衔接';
});

await checkAsync('W58-D5 路由行为：body 用 model 字段（非 modelId）也能进到 start，参数名不匹配不得 400', async () => {
  const res = makeRes();
  const started = [];
  const start = async (input) => {
    started.push(input);
    return { ok: true, modelId: 'gemma-4-e4b-q4_k_m', pid: 4243, port: 8085, already: false, adopted: false, status: 'running', llamaServer: 'x', args: [], logTail: [] };
  };
  await ops.handleLowPowerStandalonePost(
    makeReq({ headers: { 'x-tars-token': token() }, body: { action: 'start', model: 'gemma-4-e4b-q4_k_m', activate: false } }),
    res,
    { ...quietDeps, start },
  );
  must(res.status === 200, `model 字段提交必须放行，实得 ${res.status} · ${res.body}`);
  must(started.length === 1 && started[0].model === 'gemma-4-e4b-q4_k_m', 'model 字段必须兼容进 start 入参');
  return 'model/modelId 双字段兼容，不被参数名不匹配挡在 400';
});

/* activateStandaloneForVrr 的 adopted 语义：按实际来源判，不与「已在托管 running」划等号。
   adopted 只看回包字段本身，不用 activation 作为替代断言。 */
const QWEN_SPEC = { modelId: 'qwen3.5-9b-q8_0', present: true, portSuggested: 8084 };

await checkAsync('W58-D6 activateForVrr：spawned 新拉起 → started:true, adopted:false', async () => {
  const started = [];
  const start = async (input) => {
    started.push(input);
    // 正常 spawn 回包不带 adopted 字段（等价 adopted 缺省 false）。
    return { ok: true, status: 'running', port: 8084, modelId: 'qwen3.5-9b-q8_0', pid: 4242, already: false, args: [], logTail: [] };
  };
  const out = await ops.activateStandaloneForVrr(
    { modelId: 'qwen3.5-9b-q8_0', port: 8084 },
    { ...quietDeps, start, status: async () => ({ ok: true, models: [QWEN_SPEC], managed: [] }) },
  );
  must(out.ok === true, JSON.stringify(out));
  must(out.started === true, '走过 start 分支必须 started:true');
  must(out.adopted === false, '正常 spawn 新拉 adopted 必须 false，不得按 running 误判');
  must(out.port === 8084 && out.localModel === 'standalone:8084' && out.mode === 'vrr', '回包端点/模式字段不齐');
  must(started.length === 1 && started[0].model === 'qwen3.5-9b-q8_0', 'start 桩必须被调用一次');
  return 'spawned: started=true / adopted=false';
});

await checkAsync('W58-D7 activateForVrr：复用外部 adopted 端点 → started:false, adopted:true，不重复 spawn', async () => {
  const managed = [{ port: 8084, modelId: 'qwen3.5-9b-q8_0', status: 'running', adopted: true, source: 'adopted' }];
  const start = async () => { throw new Error('adopt 复用路径不得调用 start/spawn'); };
  const out = await ops.activateStandaloneForVrr(
    { modelId: 'qwen3.5-9b-q8_0', port: 8084 },
    { ...quietDeps, start, status: async () => ({ ok: true, models: [QWEN_SPEC], managed }) },
  );
  must(out.ok === true, JSON.stringify(out));
  must(out.started === false, '复用已在运行端点必须 started:false');
  must(out.adopted === true, '外部 adopt 记录的 adopted 必须透传为 true');
  must(out.port === 8084 && out.localModel === 'standalone:8084', '回包端点字段不齐');
  return 'adopt: started=false / adopted=true / 未 spawn';
});

await checkAsync('W58-D8 activateForVrr：start 失败 502 透传 error/detail/logTail，adopted 不得为 true', async () => {
  const start = async () => ({
    ok: false,
    error: 'process_exited',
    detail: 'code=1 · gguf load failed',
    lastError: 'process_exited',
    logTail: ['chat template parse failed', 'exit(1)'],
  });
  const out = await ops.activateStandaloneForVrr(
    { modelId: 'qwen3.5-9b-q8_0', port: 8084 },
    { ...quietDeps, start, status: async () => ({ ok: true, models: [QWEN_SPEC], managed: [] }) },
  );
  must(out.ok === false, JSON.stringify(out));
  must(out.status === 502, '失败必须 502');
  must(/process_exited/.test(out.error || ''), 'error 必须透出真实错误码');
  must(/gguf load failed/.test(out.detail || ''), 'detail 必须透出排障详情');
  must(Array.isArray(out.logTail) && out.logTail.length === 2, 'logTail 两行必须透出');
  must(out.adopted !== true, '失败回包 adopted 不得为 true');
  return '502 + error/detail/logTail 透出，adopted≠true';
});

/* ──────────────────────────── 汇总 ──────────────────────────── */

for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
}
const fail = results.filter((r) => !r.ok).length;
console.log(`\nW58 合计 ${results.length} 项：PASS ${results.length - fail}，FAIL ${fail}`);
process.exit(fail > 0 ? 1 : 0);
