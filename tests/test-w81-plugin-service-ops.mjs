#!/usr/bin/env node
/**
 * W81-2 静态 + 回填单测（纯离线，不起停任何服务、不做任何写请求）
 *
 * 覆盖：
 *  - actions.js：passthroughErrors、45s 下限 + decl.timeoutMs 足额；
 *  - low-power/ui.js：postService 45s 兜底与透传，桥行无 20s 硬编码；
 *  - plugins/plugins/ui.js：启停 30s、重载/诊断 60s 与透传；
 *  - server/routes/plugins.ts：actionTimeouts 单真源回填，snowluma 45/20/60。
 *
 * 运行：node --experimental-strip-types tests/test-w81-plugin-service-ops.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
  console.log('PASS ' + msg);
}

/* ---------------- actions.js ---------------- */
const actions = read('../plugins/_shared/actions.js');
ok(actions.includes('passthroughErrors: true'), '共享动作条业务请求透传 passthroughErrors');
ok(/Math\.max\(45_000,\s*Number\(decl && decl\.timeoutMs\)/.test(actions)
  || /Math\.max\(45_000,\s*Number\(decl\.timeoutMs\)/.test(actions), '共享动作条 45s 下限');
ok(/Number\(decl && decl\.timeoutMs\)/.test(actions), '共享动作条读取 decl.timeoutMs');
ok(actions.includes('actionTimeoutMs(decl)'), 'postOne/defaultInvoke 复用统一超时函数');

/* ---------------- low-power/ui.js ---------------- */
const lowPower = read('../plugins/low-power/ui.js');
ok(lowPower.includes("ctx.api.post('/api/tokens', { pluginId: owner, action: family }, { passthroughErrors: true })"),
  'low-power 服务行 token 请求透传');
ok(/timeoutMs:\s*Math\.max\(45_000,\s*Number\(act\.timeoutMs\)\s*\|\|\s*45_000\)/.test(lowPower),
  'low-power 服务行业务请求 45s 下限');
ok(/postService\([\s\S]*?passthroughErrors:\s*true/.test(lowPower), 'low-power 服务行业务请求透传');
const postServiceBlock = lowPower.slice(lowPower.indexOf('async function postService'), lowPower.indexOf('/* ---------- 二次确认'));
ok(!/20000/.test(postServiceBlock), 'postService 不再有 20000 硬编码兜底');

/* ---------------- plugins/plugins/ui.js ---------------- */
const pluginPage = read('../plugins/plugins/ui.js');
ok(pluginPage.includes('passthroughErrors: true'), '插件管理页 token/业务请求透传');
ok(/timeoutMs:\s*Number\(timeoutMs\)\s*>\s*0\s*!==?\s*Number\(timeoutMs\)\s*:\s*30_000/.test(pluginPage)
  || /timeoutMs:\s*Number\(timeoutMs\)\s*>\s*0\s*\?\s*Number\(timeoutMs\)\s*:\s*30_000/.test(pluginPage),
  '插件管理页显式 30s 兜底');
ok(pluginPage.includes("item.id, action, '/api/plugins/' + item.id + '/enabled', { enabled: nextEnabled }, 30_000"),
  '启用/停用传 30s');
ok(/timeoutMs:\s*60_000,\s*passthroughErrors:\s*true/.test(pluginPage), '重载/诊断 60s + 透传');
ok(pluginPage.includes('errorText(resp'), '失败回执保留业务码 + detail');

/* ---------------- server/routes/plugins.ts ---------------- */
const routes = read('../server/routes/plugins.ts');
ok(routes.includes('collectPluginServiceDecls'), '/api/plugins 读取已挂载 service 声明');
ok(routes.includes('actionTimeouts'), '回填 actionTimeouts');
ok(routes.includes('export function enrichServiceActionTimeouts'), '回填函数可单测');
ok(routes.includes('body.action') && routes.includes("path.split('/')"), '动作键从 body.action / 路径尾段解析');

/* ---------------- 动态夹具：snowluma 45/20/60 ---------------- */
const { enrichServiceActionTimeouts } = await import('../server/routes/plugins.ts');
const snowActions = [
  { id: 'service-start', family: 'service', label: '启动', style: 'primary', method: 'POST', path: '/api/snowluma/service', enableWhen: 'always', multi: 'single', body: { action: 'start' } },
  { id: 'service-stop', family: 'service', label: '停止', style: 'ghost', method: 'POST', path: '/api/snowluma/service', enableWhen: 'always', multi: 'single', body: { action: 'stop' } },
  { id: 'service-restart', family: 'service', label: '重启', style: 'ghost', method: 'POST', path: '/api/snowluma/service', enableWhen: 'always', multi: 'single', body: { action: 'restart' } },
  { id: 'auto-save', family: 'auto', label: '保存', style: 'ghost', method: 'POST', path: '/api/snowluma/auto', enableWhen: 'always', multi: 'single', body: { action: 'save' } },
];
const timed = enrichServiceActionTimeouts(snowActions, { start: 45_000, stop: 20_000, restart: 60_000 });
assert.deepEqual(timed.map((a) => a.timeoutMs), [45_000, 20_000, 60_000, undefined], 'snowluma 超时回填 45/20/60，auto 不误填');
console.log('PASS snowluma 回填 45000/20000/60000（auto 保持缺省）');
passed += 1;

const monitorActions = [
  { id: 'upstream-start', family: 'service', label: '拉起', style: 'primary', method: 'POST', path: '/api/monitor/upstream/start', enableWhen: 'always', multi: 'single' },
];
const monitorTimed = enrichServiceActionTimeouts(monitorActions, { start: 50_000 });
assert.equal(monitorTimed[0].timeoutMs, 50_000, '无 body.action 时按路径尾段回填');
console.log('PASS 路径尾段 start 回填 50000');
passed += 1;

const noTimeout = enrichServiceActionTimeouts(snowActions, undefined);
assert.equal(noTimeout[0].timeoutMs, undefined, '未配置 actionTimeouts 保持缺省');
console.log('PASS 未配置 actionTimeouts 保持缺省');
passed += 1;

console.log(`\n${passed} 项通过`);
console.log(`ROOT=${ROOT}`);
