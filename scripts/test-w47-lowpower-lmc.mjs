// W47-AT2 · 低功耗端点解耦与 LMC 参数兼容 —— 静态 + 行为断言
//
// 判据（不靠"看起来改过"）：
//   ① bridge.js 的纯函数块（@w47-lowpower-begin/end 之间）被原样抽出来在空 vm 上下文里跑：
//      standalone:8084 / standalone:8085 → 回环 baseURL + 端点清单；公网 / 带凭据 / 错路径一律拒。
//   ② 告警口径：vrr 且活跃端点在线 ⇒ 不再输出「LMC 8080 离线」；全部离线 ⇒ 文案点明实探地址与模型状态。
//   ③ standalone-llm.ts 读 LMC 参数（llama_dir / LMC_LAUNCH_DEFAULTS）且 llama-server.exe 按 build 数字降序。
//
// 只读：不启动桥、不写 config、不联网。

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
let failed = 0;
const ok = (name, extra = '') => { results.push(`PASS ${name}${extra ? ' · ' + extra : ''}`); };
const bad = (name, extra = '') => { failed += 1; results.push(`FAIL ${name}${extra ? ' · ' + extra : ''}`); };
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// ── ① 抽出纯函数块并在空上下文里跑 ─────────────────────────────────────────
const bridgeSrc = read('qq-bridge/src/bridge.js');
const beginMark = '/* @w47-lowpower-begin';
const endMark = '/* @w47-lowpower-end';
const begin = bridgeSrc.indexOf(beginMark);
const end = bridgeSrc.indexOf(endMark, begin);
if (begin < 0 || end < 0) {
  bad('extract-helpers', '找不到 @w47-lowpower-begin/end 标记（bridge.js 未落本次改动？）');
} else {
  // begin 标记本身是一段块注释（后面还有几行说明），从它闭合的 */ 之后再取纯代码
  const bodyStart = bridgeSrc.indexOf('*/', begin);
  const slice = bridgeSrc.slice(bodyStart + 2, end);
  const sandbox = { URL, console, AbortController, setTimeout, clearTimeout, fetch: async () => { throw new Error('no-fetch-in-test'); } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  try {
    vm.runInContext(`${slice}\n;globalThis.__w47 = { w47LoopbackBaseUrl, w47ParseLowPowerTarget, w47MergeStandaloneEndpoint, w47LowPowerWarnings };`, sandbox, { timeout: 2000 });
    ok('extract-helpers', `${slice.split('\n').length} 行`);
  } catch (error) {
    bad('extract-helpers', `vm 执行失败：${error?.message ?? error}`);
  }
  const h = sandbox.__w47;
  if (!h || typeof h.w47ParseLowPowerTarget !== 'function') {
    bad('helpers-loaded', '纯函数块没导出到 __w47');
  } else {
    // standalone:8084 / 8085
    for (const port of [8084, 8085]) {
      const parsed = h.w47ParseLowPowerTarget(`standalone:${port}`);
      if (parsed.ok && parsed.baseURL === `http://127.0.0.1:${port}/v1` && parsed.id === `standalone-${port}` && parsed.model === 'auto') {
        ok(`map-standalone-${port}`, parsed.baseURL);
      } else bad(`map-standalone-${port}`, JSON.stringify(parsed));
    }
    // 回环 URL 原样
    const direct = h.w47ParseLowPowerTarget('http://127.0.0.1:8084/v1');
    if (direct.ok && direct.baseURL === 'http://127.0.0.1:8084/v1') ok('map-loopback-url', direct.baseURL);
    else bad('map-loopback-url', JSON.stringify(direct));
    // 公网 / 非回环 / 错路径 / 凭据 / 超范围端口：一律拒
    const rejects = [
      ['https://api.openai.com/v1', 'public-url'],
      ['http://192.168.1.5:8084/v1', 'lan-url'],
      ['http://user:pass@127.0.0.1:8084/v1', 'credential-url'],
      ['http://127.0.0.1:8084/v2', 'bad-path'],
      ['standalone:99999', 'bad-port'],
      ['', 'empty']
    ];
    for (const [value, label] of rejects) {
      const parsed = h.w47ParseLowPowerTarget(value);
      if (parsed.ok === false && typeof parsed.error === 'string') ok(`reject-${label}`);
      else bad(`reject-${label}`, `${JSON.stringify(value)} → ${JSON.stringify(parsed)}`);
    }
    // gguf: 只换模型名
    const gguf = h.w47ParseLowPowerTarget('gguf:Qwen3.5-9B-Q8_0');
    if (gguf.ok && gguf.model === 'Qwen3.5-9B-Q8_0' && !gguf.baseURL) ok('map-gguf-model', gguf.model);
    else bad('map-gguf-model', JSON.stringify(gguf));

    // 端点清单：去重 + 上限
    const list = [
      { id: 'standalone-8084', baseURL: 'http://127.0.0.1:8084/v1', model: 'auto' },
      { id: 'bad', baseURL: 'http://10.0.0.1:9999/v1', model: 'auto' }
    ];
    const merged = h.w47MergeStandaloneEndpoint(list, { id: 'standalone-8085', baseURL: 'http://127.0.0.1:8085/v1', model: 'auto' });
    const bases = merged.list.map((x) => x.baseURL);
    if (merged.list.length === 2 && bases.includes('http://127.0.0.1:8084/v1') && bases.includes('http://127.0.0.1:8085/v1')) {
      ok('merge-endpoints', bases.join(','));
    } else bad('merge-endpoints', JSON.stringify(merged));
    const dup = h.w47MergeStandaloneEndpoint(merged.list, { id: 'again', baseURL: 'http://127.0.0.1:8085/v1', model: 'auto' });
    if (dup.list.length === 2) ok('merge-dedupe');
    else bad('merge-dedupe', JSON.stringify(dup.list));

    // ── ② 告警口径 ───────────────────────────────────────────────────────
    const statusOnline = {
      mode: 'vrr',
      activeBaseURL: 'http://127.0.0.1:8084/v1',
      baseURL: 'http://127.0.0.1:8084/v1',
      config: { baseURL: 'http://127.0.0.1:8084/v1', standaloneEndpoints: [{ id: 'standalone-8085', baseURL: 'http://127.0.0.1:8085/v1', model: 'auto' }] },
      activeModel: 'Qwen3.5-9B-Q8_0'
    };
    const probeOnline = { online: true, baseURL: 'http://127.0.0.1:8084/v1', model: 'Qwen3.5-9B-Q8_0', probed: [{ baseURL: 'http://127.0.0.1:8084/v1', online: true }, { baseURL: 'http://127.0.0.1:8085/v1', online: false }] };
    const wOnline = h.w47LowPowerWarnings(statusOnline, probeOnline);
    if (Array.isArray(wOnline) && wOnline.length === 0) ok('warn-suppressed-when-online');
    else bad('warn-suppressed-when-online', JSON.stringify(wOnline));

    const probeOffline = { online: false, baseURL: '', model: '', probed: [{ baseURL: 'http://127.0.0.1:8084/v1', online: false }, { baseURL: 'http://127.0.0.1:8085/v1', online: false }] };
    const wOffline = h.w47LowPowerWarnings(statusOnline, probeOffline);
    const textOffline = Array.isArray(wOffline) ? wOffline.join(' ') : '';
    if (wOffline.length === 1 && /8084/.test(textOffline) && /8085/.test(textOffline) && /模型状态/.test(textOffline) && /机械模式/.test(textOffline)) {
      ok('warn-all-offline', textOffline.slice(0, 100));
    } else bad('warn-all-offline', textOffline || JSON.stringify(wOffline));

    // 非 vrr：不输出 vrr 专属告警（避免 subtick 也被说成「降级」）
    const wSubtick = h.w47LowPowerWarnings({ ...statusOnline, mode: 'subtick' }, probeOffline);
    if (Array.isArray(wSubtick) && wSubtick.length === 0) ok('warn-silent-in-subtick');
    else bad('warn-silent-in-subtick', JSON.stringify(wSubtick));
  }
}

// ── 静态接线：GET/POST 真的用了这套纯函数 ─────────────────────────────────
const staticChecks = [
  ['post-parses-localModel', /w47ParseLowPowerTarget\(body\.localModel\)/],
  ['post-merges-endpoints', /w47MergeStandaloneEndpoint\(/],
  ['post-forces-refresh', /forceRefresh[\s\S]{0,400}lowPower\.triggerNow\(\)/],
  ['get-uses-probe', /w47ProbeLowPowerEndpoints\(lpStatus\)/],
  ['get-exposes-warnings', /warnings: lpWarnings/],
  ['get-overrides-lmcOnline', /lmcOnline: lpProbe \? lpProbe\.online === true/],
  ['reject-non-loopback', /baseURL 必须是本机回环 http\(s\):\/\/<host>:<port>\/v1/]
];
for (const [name, re] of staticChecks) {
  if (re.test(bridgeSrc)) ok(name);
  else bad(name, 'bridge.js 里没找到对应接线');
}

// ── ③ standalone-llm.ts（W47-AT1 依赖）────────────────────────────────────
const tsPath = 'server/data/local/standalone-llm.ts';
if (!existsSync(join(ROOT, tsPath))) {
  results.push(`SKIP standalone-llm · 依赖未落盘（${tsPath} 不存在），本卡不代做`);
} else {
  const ts = read(tsPath);
  const checks = [
    ['ts-reads-lmc-config', /readLmcConfigObject/, /llama_dir/],
    ['ts-lmc-defaults', /LMC_LAUNCH_DEFAULTS/, /flash_attn/, /cache-type-k/],
    ['ts-numeric-build-sort', /llama-b\(\\d\+\)/, /b\.build - a\.build/],
    ['ts-no-lexical-only-sort', /绝不按字典序/]
  ];
  for (const [name, ...patterns] of checks) {
    const missing = patterns.filter((p) => !p.test(ts)).map((p) => p.source);
    if (!missing.length) ok(name);
    else bad(name, `缺 ${missing.join(' / ')}`);
  }
  // 静态证据之外再确认：真实磁盘上最新 llama-server.exe 的 build 号（有目录才算，读不到只记录）
  try {
    const { readdirSync, existsSync: ex } = await import('node:fs');
    const { join: j } = await import('node:path');
    const root = '<AI_WORKSPACE> qwen';
    if (ex(root)) {
      const builds = readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^llama-b\d+-bin-win-cuda/i.test(d.name))
        .map((d) => ({ name: d.name, build: Number((/^llama-b(\d+)/i.exec(d.name) || [])[1] || 0) }))
        .filter((x) => x.build > 0 && ex(j(root, x.name, 'llama-server.exe')))
        .sort((a, b) => b.build - a.build);
      if (builds.length) ok('ts-real-llama-dirs', `最新 b${builds[0].build}（共 ${builds.length} 个）`);
      else results.push('SKIP ts-real-llama-dirs · LMC 目录下没有可执行的 llama-server.exe');
    } else {
      results.push(`SKIP ts-real-llama-dirs · ${root} 不存在`);
    }
  } catch (error) {
    results.push(`SKIP ts-real-llama-dirs · 读取目录失败：${error?.message ?? error}`);
  }
}

console.log(results.join('\n'));
console.log(`TOTAL ${results.filter((r) => r.startsWith('PASS')).length} PASS, ${failed} FAIL, ${results.filter((r) => r.startsWith('SKIP')).length} SKIP`);
if (failed > 0) {
  console.error(`W47 LOW-POWER LCM TEST FAILED: ${failed}`);
  process.exit(1);
}
console.log('W47 LOW-POWER LMC TEST OK');
