#!/usr/bin/env node
/**
 * W51/W52 · 低功耗四档 + 陪看一键 + WGC 能力对齐 静态/行为回归
 *
 * 只读业务源码，不启服务、不联网、不写盘、不碰真实模型目录。
 * 覆盖：
 *   ① deriveLowPowerProfile 四态（off / mechanical / standalone / lmc）
 *   ② server/index.ts 已挂 /api/low-power/standalone 与 /api/see/vrr
 *   ③ see-ops.ts handleSeeVrr 默认 startWatch=true 并委托 activateStandaloneForVrr
 *   ④ plugins/see/ui.js 一键按钮 + 唯一 Cinema 入口
 *   ⑤ mcp-snowluma-safe.js qq_watch_together oneclick → /api/see/vrr，桥侧 watch 降级
 *   ⑥ bridge.js seeCaptureBackendNow 真探测 gfxcapture + captureCapabilities
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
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

/* ① 四档 profile：行为直接 import TS（Node 24 strip-only） */
await checkAsync('W52-1 deriveLowPowerProfile 四态（off / mechanical / standalone / lmc）', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'server/data/local/low-power.ts')).href + '?w52=' + Date.now());
  must(typeof mod.deriveLowPowerProfile === 'function', '缺少 deriveLowPowerProfile 导出');
  const cases = [
    [{ mode: 'off' }, 'off', null],
    [{ mode: 'subtick' }, 'mechanical', null],
    [{ mode: 'vrr', localModel: 'standalone:8084' }, 'standalone', 8084],
    [{ mode: 'vrr', selectedSource: 'standalone' }, 'standalone', null],
    [{ mode: 'vrr', localModel: 'lmc:chat' }, 'lmc', null],
    [{ mode: 'unexpected' }, 'mechanical', null],
  ];
  for (const [input, profile, port] of cases) {
    const got = mod.deriveLowPowerProfile(input);
    must(got.profile === profile, `profile ${JSON.stringify(input)} 期望 ${profile} 实得 ${got.profile}`);
    must(got.standalonePort === port, `port ${JSON.stringify(input)} 期望 ${port} 实得 ${got.standalonePort}`);
  }
  return '6 组输入 → off / mechanical / standalone(8084) / standalone(选中) / lmc / 未知降 mechanical';
});

/* ② index.ts 路由挂载 */
check('W52-2 index.ts 挂载 /api/low-power/standalone 与 /api/see/vrr', () => {
  const src = read('server/index.ts');
  must(src.includes("pathname === '/api/low-power/standalone'"), 'index.ts 未挂 /api/low-power/standalone');
  must(src.includes('handleLowPowerStandalonePost'), 'index.ts 未调用 handleLowPowerStandalonePost');
  must(src.includes("pathname === '/api/see/vrr'"), 'index.ts 未挂 /api/see/vrr');
  must(/handleSeeVrr\?:/.test(src) && /await seeVrr\(req, res\)/.test(src), 'index.ts 未分发 handleSeeVrr');
  return '两条 POST 路由 + 处理器分发齐备';
});

/* ③ handleSeeVrr 一键语义 */
check('W52-3 handleSeeVrr：默认 startWatch=true、委托 activateStandaloneForVrr、走 handleWrite', () => {
  const src = read('server/routes/see-ops.ts');
  must(/export async function handleSeeVrr\(/.test(src), '缺少 handleSeeVrr 导出');
  must(/startWatch = body\.startWatch === undefined \? true : body\.startWatch/.test(src), 'startWatch 默认值不是 true');
  must(/activateStandaloneForVrr\(\{/.test(src), '未委托 activateStandaloneForVrr');
  must(/bridgeApi\('\/api\/see\/watch'/.test(src), '未通过 bridgeApi 开陪看');
  const block = src.slice(src.indexOf('export async function handleSeeVrr('));
  must(/handleWrite\(req, res, \{/.test(block.slice(0, 300)), 'handleSeeVrr 未走 handleWrite 单一入口');
  return 'default startWatch=true + activateStandaloneForVrr + bridgeApi watch';
});

/* ④ 陪看 UI 一键按钮 / 唯一 Cinema 入口 */
check('W52-4 see/ui.js 一键按钮走 /api/see/vrr，Cinema 入口不重复', () => {
  const src = read('plugins/see/ui.js');
  must(src.includes('一键启动陪看（拉起模型 + 接管 VRR + 开看）'), '缺少一键启动按钮文案');
  must(/postSeeWrite\(ctx, '\/api\/see\/vrr'/.test(src), '一键按钮未走 /api/see/vrr');
  must(/startWatch: true/.test(src), '一键按钮未带 startWatch: true');
  must(count(src, "seePseudoButton(ui, '一键启动陪看") === 1, '一键启动按钮必须唯一');
  must(count(src, "seePseudoButton(ui, '挂载本地电影（Cinema 模式）'") === 1, 'Cinema 入口不得重复');
  return '1 个一键按钮 + 1 个 Cinema 入口，startWatch: true';
});

/* ⑤ MCP oneclick */
check('W52-5 qq_watch_together oneclick → /api/see/vrr，桥侧 watch 可降级', () => {
  const src = read('qq-bridge/src/mcp-snowluma-safe.js');
  must(/action: z\.enum\(\['oneclick'/.test(src), 'oneclick 未进 action 枚举');
  must(count(src, "if (action === 'oneclick')") === 1, 'oneclick 分支必须唯一');
  must(/tarsPostJson\('\/api\/see\/vrr'/.test(src), 'oneclick 未打 /api/see/vrr');
  must(/startWatch: true/.test(src), 'oneclick 未带 startWatch: true');
  must(/agentApi\('\/api\/see\/watch'/.test(src), '3210 不可达时缺少桥侧 /api/see/watch 降级');
  return '枚举 + 唯一分支 + 面板 VRR + 桥侧 watch 降级';
});

/* ⑥ W51 WGC 真探测与脱敏摘要 */
check('W52-6 bridge.js seeCaptureBackendNow 真探测 gfxcapture，并回 captureCapabilities', () => {
  const src = read('qq-bridge/src/bridge.js');
  must(/probeGfxcaptureSync/.test(src), 'bridge 未导入/调用 probeGfxcaptureSync');
  const block = src.slice(src.indexOf('function seeCaptureBackendNow('), src.indexOf('function seeCaptureBackendNow(') + 1200);
  must(/caps\?\.gfxcapture === true/.test(block), 'seeCaptureBackendNow 未按 gfxcapture 真值判 wgc');
  must(/process\.platform === 'win32' \? 'gdigrab' : 'copyfromscreen'/.test(block), '缺少平台兜底');
  must(count(src, 'captureCapabilities: seeCaptureCapabilitiesSummary()') === 2, '未运行/运行态快照都要带 captureCapabilities');
  must(/gfxcapture: !!caps\?\.gfxcapture/.test(src) && /ddagrab: !!caps\?\.ddagrab/.test(src) && /version: String\(caps\?\.version \|\| ''\)/.test(src), '摘要字段不齐或可能泄露路径');
  return 'gfxcapture 真探测 + 2 处脱敏摘要';
});

/* ⑥b see.js gdigrab 词汇归一 */
await checkAsync('W52-7 see.js normalizeCaptureMode 把 gdigrab 归一为 gdi', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, 'qq-bridge/src/see.js')).href + '?w52=' + Date.now());
  must(mod.normalizeCaptureMode('gdigrab') === 'gdi', 'gdigrab 未归一为 gdi');
  must(mod.normalizeCaptureMode('wgc') === 'wgc', 'wgc 被误改');
  must(typeof mod.probeGfxcaptureSync === 'function', 'probeGfxcaptureSync 未导出');
  return 'gdigrab→gdi / wgc 保持 / probeGfxcaptureSync 已导出';
});

for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
}
const fail = results.filter((r) => !r.ok).length;
console.log(`\nW51/W52 合计 ${results.length} 项：PASS ${results.length - fail}，FAIL ${fail}`);
process.exit(fail > 0 ? 1 : 0);
