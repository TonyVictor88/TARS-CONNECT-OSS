#!/usr/bin/env node
/**
 * test-p3-lan-see-chat.mjs —— W35-P3-A · 局域网双向看屏 + 同屏实时互动（2026-11-23）
 *
 * 覆盖三块硬要求：
 *   1. qq-bridge/src/see.js：跨端屏源的**合法性**（只收局域网/回环）、**拒公网 URL**、
 *      **零 token 泄露**（公开视图只有 id/name/kind/urlSafe/alive）、对端探测 3 秒封顶。
 *   2. server/routes/see-ops.ts：写路由仍**严格**走 write-gate 五道门 + 服务端注入 consoleToken，
 *      并补齐 peer 屏源的清单 / 预览 / 新增 / 切换 / 提问透传（不新开未声明路由）。
 *   3. plugins/see/ui.js 与 plugins/chat/ui.js：无 innerHTML/outerHTML/document.write/eval/
 *      localStorage/sessionStorage/裸 fetch；触屏热区 ≥44px；屏源切换条、内嵌问一句、
 *      「附带此刻看的屏」开关等交互节点齐备。
 *
 * 只读源码 + 纯函数；不启服务、不写盘、不联网（唯一一次实测是本机向 TEST-NET 地址探测，
 * 用来证明超时确实在 3 秒量级，不发真实业务请求）。同输入同输出。
 *
 * 用法：node server\test-p3-lan-see-chat.mjs   → 全 PASS 退出码 0，任一 FAIL 退出码 1
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateLanUrl,
  upsertPeerSource,
  removePeerSource,
  publicSeeSourceView,
  normalizeSeeSources,
  probePeerSource,
} from '../qq-bridge/src/see.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

/** 去 JS 注释（块注释按原换行数摊空行；`//` 排除 http:// 这类协议前缀）。 */
function stripJsComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => '\n'.repeat((m.match(/\n/g) || []).length))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
}

/** 禁止字面量：命中即 FAIL（注释先剥掉，避免文档里的说明被误判）。 */
const BANNED_UI = [
  [/\binnerHTML\b/, 'innerHTML'],
  [/\bouterHTML\b/, 'outerHTML'],
  [/\bdocument\s*\.\s*write\s*\(/, 'document.write'],
  [/\beval\s*\(/, 'eval('],
  [/\blocalStorage\b/, 'localStorage'],
  [/\bsessionStorage\b/, 'sessionStorage'],
  [/(^|[^.\w])fetch\s*\(/, '裸 fetch('],
  [/\bel\s*\(\s*['"]button['"]/, "el('button') 字面量"],
];

function scanUi(label, rel) {
  const raw = read(rel);
  const code = stripJsComments(raw);
  const hits = BANNED_UI.filter(([re]) => re.test(code)).map(([, name]) => name);
  check(`${label} 无 DOM/存储硬红线（innerHTML / fetch / localStorage …）`, hits.length === 0, hits.join(' / '));
  return code;
}

/* ================================================================== */
/* 1) see.js · 纯函数契约                                              */
/* ================================================================== */

check(
  '1.1 see.js 导出局域网屏源三件套（validateLanUrl / upsertPeerSource / removePeerSource）',
  typeof validateLanUrl === 'function' && typeof upsertPeerSource === 'function' && typeof removePeerSource === 'function',
);

const ACCEPT_HOSTS = [
  'http://127.0.0.1:3100',
  'http://localhost:3100',
  'http://192.168.3.50:3100',
  'https://10.0.0.2:8443',
  'http://172.20.1.5:3100',
  'http://169.254.10.9:3100',
  'http://100.101.1.2:3100',
  'http://box.local:3100',
  'http://tars-box:3100',
  'http://[::1]:3100',
  'http://[fd00::1]:3100',
];
const accepted = ACCEPT_HOSTS.map((u) => validateLanUrl(u));
check(
  '1.2 validateLanUrl 收局域网/回环地址（含 hostname / IPv6 / CGNAT）',
  accepted.every((r) => r.ok === true),
  ACCEPT_HOSTS.filter((_, i) => !accepted[i].ok).join(', ') || '',
);

const REJECT_HOSTS = [
  'http://example.com:3100',
  'https://api.deepseek.com',
  'http://8.8.8.8',
  'http://172.32.0.1:3100',
  'http://[2001:4860:4860::8888]:3100',
  'http://user:pass@192.168.1.2:3100',
  'ftp://192.168.1.2',
  'http://192.168.1.2:3100/?x=1',
  'http://192.168.1.2:3100/#a',
  'http://192.168.1.2/path',
  'javascript:alert(1)',
  '',
];
const rejected = REJECT_HOSTS.map((u) => validateLanUrl(u));
check(
  '1.3 validateLanUrl 拒公网 / 带凭据 / 非 http(s) / 带 query·hash·路径',
  rejected.every((r) => r.ok === false),
  REJECT_HOSTS.filter((_, i) => rejected[i].ok).join(', ') || '',
);

const base = [{ id: 'local', name: '本机', kind: 'local' }];
const TOKEN = 'SECRET-CONSOLE-TOKEN-XYZ';
const added = upsertPeerSource(base, { id: 'pc', name: '  书房 PC  ', url: 'http://192.168.1.9:3100', token: TOKEN });
check(
  '1.4 upsertPeerSource 新增对端屏：id/name 归一、token 留在配置用 sources',
  added.ok === true
    && added.replaced === false
    && added.sources.length === 2
    && added.sources[1].kind === 'peer'
    && added.sources[1].url === 'http://192.168.1.9:3100'
    && added.sources[1].name === '书房 PC'
    && added.sources[1].token === TOKEN,
  JSON.stringify(added.ok ? added.sources : added),
);

const view = added.ok ? publicSeeSourceView(added.sources[1]) : {};
const viewKeys = Object.keys(view).sort();
check(
  '1.5 publicSeeSourceView 只暴露五项（id/name/kind/urlSafe/alive），零 token / 零原始 url',
  JSON.stringify(viewKeys) === JSON.stringify(['alive', 'id', 'kind', 'name', 'urlSafe'])
    && !/token/i.test(JSON.stringify(view))
    && !JSON.stringify(view).includes(TOKEN)
    && view.id === 'pc'
    && typeof view.urlSafe === 'string'
    && view.urlSafe.includes('192.168.1.9')
    && !Object.prototype.hasOwnProperty.call(view, 'url'),
  JSON.stringify(view),
);

const updated = upsertPeerSource(added.ok ? added.sources : base, {
  id: 'pc',
  name: '书房 PC 2',
  url: 'https://192.168.1.10:8443',
});
check(
  '1.6 upsertPeerSource 同 id 覆盖（不增条数、就地替换、replaced=true）',
  updated.ok === true
    && updated.replaced === true
    && updated.sources.filter((s) => s.kind === 'peer').length === 1
    && updated.sources[1].url === 'https://192.168.1.10:8443'
    && updated.sources[1].name === '书房 PC 2',
  JSON.stringify(updated.ok ? updated.sources : updated),
);

check(
  '1.7 upsertPeerSource 拒 id=local / 大写 id / 非法 id / 公网 url / 超长 token',
  upsertPeerSource(base, { id: 'local', url: 'http://192.168.1.9:3100' }).ok === false
    && upsertPeerSource(base, { id: 'PC', url: 'http://192.168.1.9:3100' }).ok === false
    && upsertPeerSource(base, { id: '1pc', url: 'http://192.168.1.9:3100' }).ok === false
    && upsertPeerSource(base, { id: 'pc', url: 'http://example.com:3100' }).ok === false
    && upsertPeerSource(base, { id: 'pc', url: 'http://192.168.1.9:3100', token: 'x'.repeat(201) }).ok === false,
);

let capped = base;
for (let i = 0; i < 12; i += 1) {
  const r = upsertPeerSource(capped, { id: 'peer' + String(i), url: 'http://192.168.1.' + String(10 + i) + ':3100' });
  capped = r.ok ? r.sources : capped;
}
check(
  '1.8 upsertPeerSource 对端条数封顶（12 块后再加被拒）',
  capped.filter((s) => s.kind === 'peer').length === 12
    && upsertPeerSource(capped, { id: 'peer-over', url: 'http://192.168.1.99:3100' }).ok === false,
);

const removed = removePeerSource(added.ok ? added.sources : base, 'pc');
check(
  '1.9 removePeerSource 删对端保本机；幂等；拒删 local / 非法 id',
  removed.ok === true
    && removed.removed === true
    && removed.sources.length === 1
    && removed.sources[0].id === 'local'
    && removePeerSource(removed.sources, 'pc').ok === true
    && removePeerSource(removed.sources, 'pc').removed === false
    && removePeerSource(removed.sources, 'local').ok === false
    && removePeerSource(removed.sources, 'BAD ID').ok === false,
);

/* 老契约不动：normalizeSeeSources 仍按老口径收 peer（含公网配置；新增白名单只作用于「新增」），
   且出口一律剥 token —— 这次改动不该让老配置里一块屏突然消失。 */
const legacy = normalizeSeeSources([
  { id: 'local', name: '本机', kind: 'local' },
  { id: 'old', name: '老盒子', kind: 'peer', url: 'http://192.168.1.20:3100', token: TOKEN },
]);
check(
  '1.10 normalizeSeeSources 老契约保持（老配置照收），公开视图仍不泄 token',
  legacy.length === 2
    && legacy[1].kind === 'peer'
    && legacy[1].token === TOKEN
    && !JSON.stringify(publicSeeSourceView(legacy[1])).includes(TOKEN),
);

const probeStarted = Date.now();
const probeRes = await probePeerSource(
  { id: 'gone', name: '已关机的平板', kind: 'peer', url: 'http://192.0.2.1:3100' },
  { timeoutMs: 60_000 },
);
const probeMs = Date.now() - probeStarted;
check(
  '1.11 probePeerSource 对端不可达时快速标 alive:false（≤3s 量级，不阻塞看屏/对话）',
  probeRes.alive === false && probeMs < 4500,
  `${probeMs} ms / ${JSON.stringify(probeRes)}`,
);
check(
  '1.12 probePeerSource 超时上限写死 3000ms（调用方传更大值也不放宽）',
  /PEER_PROBE_TIMEOUT_MS\s*=\s*3000/.test(read('qq-bridge/src/see.js'))
    && /Math\.min\([^;\n]*PEER_PROBE_TIMEOUT_MS\)/.test(read('qq-bridge/src/see.js')),
);

/* ================================================================== */
/* 2) see-ops.ts · 五道门 + 服务端注入 token                            */
/* ================================================================== */

const opsRaw = read('server/routes/see-ops.ts');
const ops = stripJsComments(opsRaw);
const HANDLERS = ['handleSeeLook', 'handleSeeWatchStart', 'handleSeeWatchStop', 'handleSeeAsk', 'handleSeeVrr'];

check(
  '2.1 see-ops.ts 五个 handler 全部走 handleWrite（五道门单一入口）',
  HANDLERS.every((fn) => new RegExp(`export async function ${fn}\\(`).test(ops))
    && (ops.match(/handleWrite\s*\(/g) || []).length === HANDLERS.length
    && /from '\.\.\/plugins\/write-gate\.ts'/.test(ops),
  `handleWrite ×${(ops.match(/handleWrite\s*\(/g) || []).length}`,
);
check(
  '2.2 每条写路由都绑定 pluginId=SEE_PLUGIN_ID（token 族 see，一次性核销）',
  (ops.match(/pluginId:\s*SEE_PLUGIN_ID/g) || []).length === HANDLERS.length,
);
check(
  '2.3 see-ops.ts 不自己实现门、也不读控制台令牌（由 bridge-client 统一注入）',
  !/sameOrigin|isJsonContentType|verifyBoundToken|actionFamily/.test(ops)
    && !/consoleToken|readBridgeConsoleToken|x-console-token/i.test(ops),
);
check(
  '2.4 响应体不含 token（sendJson 载荷里没有 token 字段）',
  !/sendJson\([^;]{0,400}?\btoken\s*[:=]/.test(ops),
);
check(
  '2.5 局域网屏清单 / 预览子命令齐备（want:sources / want:preview + bridgeRaw 取帧）',
  /want === 'sources'/.test(ops)
    && /want === 'preview'/.test(ops)
    && /bridgeRaw\(/.test(ops)
    && /PREVIEW_MAX_BYTES/.test(ops),
);
check(
  '2.6 安全新增对端屏：本地先过局域网白名单，再交桥 POST /api/see/peers',
  /parsePeerInput\(body\.peer\)/.test(ops)
    && /bridgeApi\('\/api\/see\/peers'/.test(ops)
    && /isLanHost\(/.test(ops)
    && /禁止公网地址/.test(ops),
);
check(
  '2.7 source 切换透传：look / watch / ask 都带 source（id 形状先校验）',
  /payload\.source = sourceRaw/.test(ops)
    && /payload\.source = source/.test(ops)
    && /cleanSourceId\(/.test(ops)
    && /payload\.source = src|payload\.source = source/.test(ops),
);

/* ================================================================== */
/* 3) 插件 UI · 无硬红线 + 交互节点                                     */
/* ================================================================== */

const seeUi = scanUi('3.1 plugins/see/ui.js', 'plugins/see/ui.js');
check(
  '3.2 看屏屏源条：本机/对端切换 + 窄屏横向滚动 + 选中态动态（is-active/aria-pressed）',
  /'see-src-strip'/.test(seeUi)
    && /dataset\.source|setAttribute\('data-source'/.test(seeUi)
    && /overflowX = 'auto'/.test(seeUi)
    && /classList\.toggle\('is-active'/.test(seeUi)
    && /aria-pressed/.test(seeUi),
);
check(
  '3.3 触屏热区 ≥44px（屏源按钮 / 输入框 / 互动按钮）',
  (seeUi.match(/minHeight = '44px'/g) || []).length >= 2
    && (seeUi.match(/minWidth = '44px'/g) || []).length >= 1,
);
check(
  '3.4 预览 + 内嵌「问她一句 / 即刻互动」：同页呈现 VIVIAN 回复并给完整对话页入口',
  /'see-preview'/.test(seeUi)
    && /'see-inline-ask'/.test(seeUi)
    && /即刻互动/.test(seeUi)
    && /state\.inlineReply\.textContent = 'VIVIAN：'/.test(seeUi)
    && /jump\.href = '#chat'/.test(seeUi),
);
check(
  '3.5 屏源清单 / 预览都走受控写入口（/api/see + 一次性 see token），不拼裸地址',
  /postSeeWrite\(ctx, '\/api\/see', \{ want: 'sources' \}/.test(seeUi)
    && /postSeeWrite\(ctx, '\/api\/see', \{ want: 'preview', source: target \}/.test(seeUi)
    && /signSeeToken\(/.test(seeUi),
);

const chatUi = scanUi('3.6 plugins/chat/ui.js', 'plugins/chat/ui.js');
check(
  '3.7 聊天页「附带此刻看的屏」开关：aria-pressed + 动态 is-active + 取当前陪看源',
  /'附带此刻看的屏'/.test(chatUi)
    && /attachSee/.test(chatUi)
    && /aria-pressed/.test(chatUi)
    && /classList\.toggle\('is-active'/.test(chatUi)
    && /\/api\/see\/watch/.test(chatUi)
    && /【此刻我在看：/.test(chatUi),
);
check(
  '3.8 聊天页触屏舒适间距：输入/发送热区 ≥44px、底栏换行不遮挡消息流',
  /minHeight = '44px'/.test(chatUi)
    && /minWidth = '44px'/.test(chatUi)
    && /flexWrap = 'wrap'/.test(chatUi)
    && /safe-area-inset-bottom/.test(chatUi),
);
check(
  '3.9 预览破图防御：初始隐藏 + load/error 监听；失败清 src 并隐藏，成功拿到合法帧才显示',
  /img\.hidden = true/.test(seeUi)
    && /img\.style\.display = 'none'/.test(seeUi)
    && /addEventListener\('load'/.test(seeUi)
    && /addEventListener\('error'/.test(seeUi)
    && /img\.removeAttribute\('src'\)/.test(seeUi)
    && /naturalWidth > 0/.test(seeUi)
    && /img\.hidden = false/.test(seeUi)
    && /img\.style\.display = 'block'/.test(seeUi)
    && /res\.ok === true/.test(seeUi)
    && /已隐藏预览图/.test(seeUi),
);

/* ================================================================== */
/* 汇总                                                                */
/* ================================================================== */
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} · ${r.name}${r.ok || !r.detail ? '' : ` —— ${r.detail}`}`);
}
const fail = results.filter((r) => !r.ok).length;
console.log(`\n结果：${results.length - fail}/${results.length} PASS，${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
