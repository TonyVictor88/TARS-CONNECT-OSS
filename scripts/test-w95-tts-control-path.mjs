#!/usr/bin/env node
/**
 * W95 TTS 语音通道控制路径回归。
 * 硬检查（本线必须全过）：tts/ui.js + tts.css 的三开关、9881 共享/重启、
 * pcBaseUrl 保存、820 响应式、0 直接 DOM 注入、0 裸 hex。
 * 软检查（AT3 后端并行线）：config / tts-ops / index.ts / manifest 就绪后自动转硬校验。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const must = (cond, msg) => { if (!cond) throw new Error(msg); };
const has = (src, needle) => src.includes(needle);
const count = (src, needle) => src.split(needle).length - 1;
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

const ui = read('plugins/tts/ui.js');
const css = read('plugins/tts/tts.css');
const results = [];
const pending = [];
function checkAsync(name, fn) {
  const rec = { status: 'PASS', name, detail: '' };
  results.push(rec);
  const p = Promise.resolve()
    .then(fn)
    .then((detail) => { rec.detail = detail || ''; })
    .catch((error) => {
      rec.status = 'FAIL';
      rec.detail = String(error?.message ?? error);
    });
  pending.push(p);
}
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ status: 'PASS', name, detail: detail || '' });
  } catch (error) {
    results.push({ status: 'FAIL', name, detail: String(error?.message ?? error) });
  }
}
function softCheck(name, ready, fn) {
  if (!ready) {
    results.push({ status: 'SKIP', name, detail: 'AT3 backend line not landed in this working copy' });
    return;
  }
  checkAsync(name, fn);
}

/* ---------- 前端本线硬检查 ---------- */

check('ui: control block and route wired', () => {
  must(has(ui, '语音通道与局域网控制'), '缺控制区块标题');
  must(has(ui, "'/api/tts/voice-control'"), '缺 GET/POST 路由');
  must(has(ui, "action: 'tts'"), '写令牌 action 不是 tts');
  must(has(ui, "addRow('voice'"), '缺 AI 语音总开关行');
  must(has(ui, "addRow('tts'"), '缺 TTS 合成开关行');
  must(has(ui, "addRow('lan'"), '缺 9881 共享开关行');
  must(has(ui, 'voiceEnabled'), '缺 voiceEnabled 写参');
  must(has(ui, 'ttsEnabled'), '缺 ttsEnabled 写参');
  must(has(ui, 'lanOpen'), '缺 lanOpen 写参');
  must(has(ui, 'applyRestart'), '缺 applyRestart 重启写参');
  must(has(ui, 'pcBaseUrl'), '缺 pcBaseUrl 保存写参');
});

check('ui: bridge / LAN / Android states', () => {
  must(has(ui, '本机桥 3100 离线'), '缺桥离线只读提示');
  must(has(ui, "platform === 'android'"), '缺 Android 平台判断');
  must(has(ui, '仅 PC 宿主侧生效'), '缺 Android 共享开关说明');
  must(has(ui, '当前绑定：'), '缺当前绑定展示');
  must(has(ui, 'engine.lanUrl'), '缺局域网访问地址');
  must(has(ui, 'engine.needsRestart'), '缺重启判定');
  must(has(ui, '需重启 9881 生效'), '缺醒目重启提示');
  must(has(ui, '立即重启 9881 生效'), '缺立即重启按钮');
});

check('ui: pcBaseUrl editor + validation + busy lock', () => {
  must(has(ui, '保存回连地址'), '缺保存按钮');
  must(has(ui, '填入本机局域网地址'), '缺 LAN 地址快捷填充');
  must(has(ui, "placeholder = 'http://192.168.3.50:9881'"), '缺预填占位');
  must(has(ui, 'new URL(raw)'), '缺回连地址校验');
  must(has(ui, "url.protocol !== 'http:'"), '校验未限制 http');
  must(has(ui, "url.protocol !== 'https:'"), '校验未限制 https');
  must(has(ui, 'st.voiceBusy'), '缺单飞 busy 锁');
  must(has(ui, 'st.voiceLoading'), '缺拉取/写入互斥');
  must(has(ui, 'applyVoiceControl(st, null)'), '控制接口不可用时未降级为只读');
});

check('ui: polling + graceful degradation', () => {
  must(has(ui, 'loadVoiceControl(ctx, st, true)'), '首屏未拉 voice-control');
  must(has(ui, 'loadVoiceControl(ctx, st, false)'), 'update 未轮询 voice-control');
  must(has(ui, '控制接口暂不可用'), '缺后端未就绪提示');
  must(has(ui, '语音通道状态已同步'), '缺成功同步提示');
  must(has(ui, 'aria-live'), '缺回执无障碍播报');
});

check('css/ui: 820 media sync and control class set', () => {
  must(has(css, '@media (max-width: 820px)'), 'tts.css 缺 820');
  must(has(ui, '@media (max-width: 820px)'), 'TTS_INLINE_CSS 缺 820');
  for (const cls of [
    '.tts-ctl-list', '.tts-ctl-row', '.tts-ctl-copy', '.tts-ctl-meta',
    '.tts-ctl-act', '.tts-ctl-switch', '.tts-ctl-btn', '.tts-ctl-url',
    '.tts-ctl-input', '.tts-ctl-warn', '.tts-ctl-note',
  ]) {
    must(has(css, cls), 'tts.css 缺 ' + cls);
    must(has(ui, cls), 'TTS_INLINE_CSS 缺 ' + cls);
  }
  must(has(css, '.tts-ctl-input {'), '缺输入框规则');
  must(has(css, 'box-sizing: border-box'), '输入框未 box-sizing');
  must(has(css, 'max-width: 100%'), '输入框未限宽');
  must(/\.tts-ctl-btn\s*\{\s*width:\s*auto;/.test(css), '820 下按钮未恢复内容宽');
});

check('security: 0 direct DOM injection / 0 raw hex', () => {
  const ih = 'inner' + 'HTML';
  must(!new RegExp(`\\b${ih}\\b`).test(stripComments(ui)), 'tts/ui.js 出现 ' + ih);
  const hex = /#[0-9a-fA-F]{3,8}\b/;
  must(!hex.test(stripComments(ui)), 'tts/ui.js 出现裸 hex');
  must(!hex.test(stripComments(css)), 'tts.css 出现裸 hex');
});

/* ---------- 后端并行线：有则实调，无则显式 SKIP ---------- */

const configSrc = read('server/config.ts');
const configReady = configSrc.includes('tts.lanOpen');
softCheck('backend: config tts.lanOpen default false', configReady, () => {
  must(configSrc.includes('tts.lanOpen'), 'config.ts 缺 tts.lanOpen');
  const near = configSrc.slice(Math.max(0, configSrc.indexOf('tts.lanOpen') - 120), configSrc.indexOf('tts.lanOpen') + 220);
  must(near.includes('false'), 'tts.lanOpen 未见 default false');
  must(/type:\s*'boolean'|boolean/.test(near), 'tts.lanOpen 未声明 boolean');
});

const opsSrc = read('server/data/local/tts-ops.ts');
const opsReady = ['readTtsLanOpenSetting', 'resolveTtsBindHost', 'parseBoundHost']
  .every((name) => opsSrc.includes('export function ' + name));
softCheck('backend: tts-ops exports and pure behavior', opsReady, async () => {
  const modUrl = pathToFileURL(path.join(ROOT, 'server/data/local/tts-ops.ts')).href + '?w95=' + Date.now();
  const mod = await import(modUrl);
  must(typeof mod.resolveTtsBindHost === 'function', '缺 resolveTtsBindHost');
  must(typeof mod.parseBoundHost === 'function', '缺 parseBoundHost');
  must(typeof mod.readTtsLanOpenSetting === 'function', '缺 readTtsLanOpenSetting');
  must(mod.resolveTtsBindHost(false) === '127.0.0.1', 'resolveTtsBindHost(false) 不是本机');
  must(mod.resolveTtsBindHost(true) === '0.0.0.0', 'resolveTtsBindHost(true) 不是全网段');
  must(mod.parseBoundHost('... --host 0.0.0.0 --port 9881') === '0.0.0.0', 'parseBoundHost 未解析 0.0.0.0');
  must(/--host\s+\$\{bindHost\}/.test(opsSrc), 'runGuard 未动态使用 bindHost');
});

const indexSrc = read('plugins/tts/index.ts');
const routeReady = indexSrc.includes('/api/tts/voice-control');
softCheck('backend: index.ts route + write gate + private URL', routeReady, () => {
  must(indexSrc.includes("'/api/tts/voice-control'"), 'index.ts 缺 voice-control 路由');
  must(indexSrc.includes('handleWrite'), '未走 handleWrite');
  must(indexSrc.includes('bridgeApi'), '未走 bridgeApi');
  must(/private|私网|lan|isSafe/i.test(indexSrc), '未见私网 URL 校验');
});

const manifestSrc = read('plugins/tts/manifest.json');
const manifestReady = manifestSrc.includes('/api/tts/voice-control');
softCheck('backend: manifest declares voice-control', manifestReady, () => {
  must(manifestSrc.includes('/api/tts/voice-control'), 'manifest 缺路由声明');
  must(/GET/.test(manifestSrc) && /POST/.test(manifestSrc), 'manifest 未同时声明 GET/POST');
});

/* ---------- 输出 ---------- */

await Promise.all(pending);
for (const r of results) {
  const tag = r.status === 'PASS' ? 'PASS' : r.status === 'SKIP' ? 'SKIP' : 'FAIL';
  console.log(`[${tag}] ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
}
const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
const skip = results.filter((r) => r.status === 'SKIP').length;
console.log(`\nW95 TTS control path: ${pass} pass, ${fail} fail, ${skip} skipped`);
if (fail > 0) process.exitCode = 1;
