#!/usr/bin/env node
/**
 * W46-AT5 · see 链路单测：WGC(gfxcapture) 优先 / gdigrab 降级 / cinema 本地观影 / 陪看锁与人格。
 *
 * 原则：
 *   - 纯原生 Node，零副作用：不弹 Chrome、不 spawn ffmpeg、不写盘、不联网；
 *   - 对已落盘的模块（AT1/AT2：see-cinema.mjs / see.js 的 gfxcapture）做真断言：
 *       see.js 的 buildGfxcaptureArgs 真调用（纯函数），argv 逐项核对；
 *       静态审计只用于「不该为测试而起的进程」那类（spawn / 常驻管道）；
 *   - 任何一项失败都必须 FAIL，绝不静默放宽成假 PASS，也不许再以 SKIP 糊过去；
 *   - bridge.js 体量大且启动即起服务，只做静态审计，不 import 执行。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SEE = path.join(ROOT, 'qq-bridge', 'src', 'see.js');
const MOTION = path.join(ROOT, 'qq-bridge', 'src', 'see-motion.js');
const CINEMA = path.join(ROOT, 'qq-bridge', 'src', 'see-cinema.mjs');
const BRIDGE = path.join(ROOT, 'qq-bridge', 'src', 'bridge.js');

const results = [];
function pass(name, detail) { results.push({ level: 'PASS', name, detail: detail || '' }); }
function fail(name, detail) { results.push({ level: 'FAIL', name, detail: detail || '' }); }

function read(p) { return fs.readFileSync(p, 'utf8'); }
function check(name, fn) {
  try {
    const detail = fn();
    pass(name, detail);
  } catch (err) {
    fail(name, err && err.message ? err.message : String(err));
  }
}
async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail || '');
  } catch (err) {
    fail(name, err && err.message ? err.message : String(err));
  }
}

/* ------------------------------------------------------------------ */
/* 1. see-motion：常驻采样器必须已接 WGC，并保留 gdigrab 降级            */
/* ------------------------------------------------------------------ */

check('see-motion：MotionSampler 已接 gfxcapture(WGC) 且保留 gdigrab 降级，argv 数组传参', () => {
  const src = read(MOTION);
  const m = src.match(/this\.proc = spawn\(([^\n]+)\);/);
  if (!m) throw new Error('未找到 MotionSampler 的 spawn 调用');
  if (!/this\.ffmpegPath, args/.test(m[1])) throw new Error('spawn 必须以 (ffmpegPath, args) 数组形式传参');
  if (/shell\s*:\s*true/.test(src)) throw new Error('禁止 shell:true');
  if (/child_process'\)[\s\S]{0,80}exec\(/.test(src)) throw new Error('禁止 exec 拼串');

  /* WGC 已接入：必须向 ffmpeg 递 gfxcapture 滤镜（不是只有注释提到）。 */
  if (!/['"`]gfxcapture=monitor_idx=\$\{/.test(src)) throw new Error('see-motion 未把 gfxcapture=monitor_idx=... 作为 ffmpeg 滤镜接入');
  if (!/probeGfxcaptureSync/.test(src)) throw new Error('see-motion 未探测 gfxcapture 能力（probeGfxcaptureSync）');
  if (!/backend:\s*'wgc'/.test(src) || !/backend:\s*'gdigrab'/.test(src)) {
    throw new Error('see-motion 必须显式区分 wgc / gdigrab 两种后端');
  }
  if (!/fallbackFromWgc/.test(src)) throw new Error('see-motion 缺少 WGC 失败后的 gdigrab 降级标记');
  if (!/'-f', 'gdigrab'/.test(src)) throw new Error('see-motion 丢了 gdigrab 兜底管道');
  return 'wgc 优先 + gdigrab 降级，argv 数组、无 shell';
});

/* ------------------------------------------------------------------ */
/* 2. see.js：buildGfxcaptureArgs 真调用 + 降级路径                     */
/* ------------------------------------------------------------------ */

await checkAsync('see.js：gfxcapture= 滤镜已接入，buildGfxcaptureArgs 实测 argv 合法且非法参数安静回退 gdi', async () => {
  const src = read(SEE);
  if (!/['"`]gfxcapture=/.test(src)) throw new Error('see.js 未把 gfxcapture=... 作为 ffmpeg 滤镜接入');
  if (/'gfxcapture=gfxcapture=/.test(src)) throw new Error('出现重复的 gfxcapture=gfxcapture=');

  const mod = await import(pathToFileURL(SEE).href + '?w46=' + Date.now());
  if (typeof mod.buildGfxcaptureArgs !== 'function') throw new Error('see.js 未导出 buildGfxcaptureArgs');

  /* 屏幕：monitor_idx + crop → 一条 gfxcapture=... 滤镜链，argv 直传、不带孤立引号。 */
  const screen = mod.buildGfxcaptureArgs({
    target: 'screen', monitorIdx: 0, crop: '640:360:0:0', out: 'C:/w46-probe/x.jpg', width: 1280, quality: 5
  });
  if (!screen || screen.ok !== true) throw new Error('抓屏参数构造失败：' + JSON.stringify(screen));
  if (!/^gfxcapture=monitor_idx=0:max_framerate=1/.test(screen.filter)) {
    throw new Error('抓屏滤镜链未以 gfxcapture=monitor_idx=0 起头：' + screen.filter);
  }
  if (!/,hwdownload,format=bgra,scale=1280:-1$/.test(screen.filter)) throw new Error('抓屏滤镜链缺少 hwdownload/bgra/scale 收尾：' + screen.filter);
  if (!screen.filter.includes('crop_left=0') || !screen.filter.includes('crop_top=0')) throw new Error('抓屏滤镜链未带 crop 参数：' + screen.filter);
  if (/["']/.test(screen.filter)) throw new Error('滤镜链含孤立引号（argv 直传，不能再包一层引号）：' + screen.filter);
  const screenChain = screen.args[screen.args.indexOf('-filter_complex') + 1];
  if (screenChain !== screen.filter) throw new Error('args 里的滤镜链与 filter 不一致');
  if (!screen.args.includes('-frames:v') || screen.args[screen.args.indexOf('-q:v') + 1] !== '5') throw new Error('argv 缺少单帧/画质参数');
  if (screen.args[screen.args.length - 1] !== 'C:/w46-probe/x.jpg') throw new Error('argv 末尾必须是输出路径');

  /* 窗口：hwnd 优先。 */
  const win = mod.buildGfxcaptureArgs({ target: 'window', hwnd: 12345, out: 'C:/w46-probe/w.jpg' });
  if (!win || win.ok !== true) throw new Error('窗口抓帧参数构造失败：' + JSON.stringify(win));
  if (!win.filter.startsWith('gfxcapture=hwnd=12345:max_framerate=1')) throw new Error('窗口滤镜链未用 hwnd：' + win.filter);

 /* 非法参数：不许把坏参数递给 ffmpeg，必须 {ok:false} 交回 gdi。 */
  const noOut = mod.buildGfxcaptureArgs({ target: 'screen', monitorIdx: 0 });
  if (noOut.ok !== false || noOut.reason !== 'bad-out') throw new Error('缺输出路径必须 bad-out，实得：' + JSON.stringify(noOut));
  const badMon = mod.buildGfxcaptureArgs({ target: 'screen', monitorIdx: 99, out: 'C:/w46-probe/x.jpg' });
  if (badMon.ok !== false || badMon.reason !== 'bad-monitor') throw new Error('monitor_idx 越界必须 bad-monitor，实得：' + JSON.stringify(badMon));
  const noWin = mod.buildGfxcaptureArgs({ target: 'window', out: 'C:/w46-probe/w.jpg' });
  if (noWin.ok !== false || noWin.reason !== 'bad-window') throw new Error('窗口无 hwnd/exe 必须 bad-window，实得：' + JSON.stringify(noWin));

  /* 降级路径仍在：gdigrab 探针 + 调用点（WGC 失败退 gdi/PrintWindow）。 */
  if (!/'gdigrab'/.test(src)) throw new Error('see.js 丢了 gdigrab 兜底');
  if (!/gfxcapture:\s*\/\\bgfxcapture\\b\//.test(src)) throw new Error('probeFfmpeg 未探测 gfxcapture 能力');
  if (!/gdigrab:\s*true/.test(src)) throw new Error('probeFfmpeg 未声明 gdigrab 可用');
  if (!/buildGfxcaptureArgs\(\{\s*target:\s*'window'/.test(src)) throw new Error('窗口抓帧未走 buildGfxcaptureArgs');
  if (!/buildGfxcaptureArgs\(\{\s*target:\s*'screen'/.test(src)) throw new Error('抓屏未走 buildGfxcaptureArgs');
  return 'gfxcapture 优先（screen/window 实测 argv）+ 非法参数回退 gdi + gdigrab 兜底';
});

/* ------------------------------------------------------------------ */
/* 3. see.js：publicSeeSourceView 只出协议+主机，token/凭据/路径/query 全剥 */
/* ------------------------------------------------------------------ */

await checkAsync('see.js：publicSeeSourceView 的 urlSafe 只留协议+主机，token/凭据/路径/query 不外泄', async () => {
  const mod = await import(pathToFileURL(SEE).href + '?w46=' + Date.now());
  if (typeof mod.publicSeeSourceView !== 'function') throw new Error('缺少 publicSeeSourceView 导出');
  const SECRET = 'SECRET-TOKEN-9f2a';
  const view = mod.publicSeeSourceView({
    id: 'peer1', name: '对端', kind: 'peer',
    url: 'http://u:secretpass@10.0.0.2:3100/private?token=leak', token: SECRET
  });
  const raw = JSON.stringify(view);
  if (view.urlSafe !== 'http://10.0.0.2:3100') throw new Error('urlSafe 必须只保留协议+主机，实得：' + String(view.urlSafe));
  if ('url' in view) throw new Error('出口不得带原始 url');
  if ('token' in view) throw new Error('出口不得带 token');
  for (const leak of ['secretpass', 'private', 'leak', SECRET]) {
    if (raw.includes(leak)) throw new Error('出口回显了敏感片段「' + leak + '」：' + raw);
  }
  return '出口字段：' + Object.keys(view).join(',');
});

/* ------------------------------------------------------------------ */
/* 4. see-cinema：字幕解析 / 增量 / 路径硬拒 / argv                      */
/* ------------------------------------------------------------------ */

await checkAsync('see-cinema.mjs：模块与 cinemaTick / cinemaGetFrame 导出', async () => {
  if (!fs.existsSync(CINEMA)) throw new Error('see-cinema.mjs 不存在');
  const mod = await import(pathToFileURL(CINEMA).href + '?w46=' + Date.now());
  if (typeof mod.cinemaTick !== 'function') throw new Error('缺少 cinemaTick');
  if (typeof mod.cinemaGetFrame !== 'function') throw new Error('缺少 cinemaGetFrame');
  return '导出齐全';
});

await checkAsync('see-cinema：公网地址与 .. 路径硬拒、cinemaGetFrame 走 argv 数组', async () => {
  if (!fs.existsSync(CINEMA)) throw new Error('see-cinema.mjs 不存在');
  const mod = await import(pathToFileURL(CINEMA).href + '?w46=' + Date.now());
  const bad = ['http://evil.example/x.srt', 'https://evil.example/y.ass', '../secret.srt', '..\\secret.srt', 'C:\\Windows\\x.srt'];
  for (const b of bad) {
    let rejected = false;
    try {
      const r = await mod.cinemaGetFrame({ file: b });
      if (!r || r.ok === false || r.error) rejected = true;
    } catch {
      rejected = true;
    }
    if (!rejected) throw new Error('未拒绝非法字幕路径：' + b);
  }
  const src = read(CINEMA);
  if (/shell\s*:\s*true/.test(src)) throw new Error('cinema 取帧禁止 shell:true');
  if (!/const args = \[/.test(src)) throw new Error('取帧参数必须落成 argv 数组');
  if (!/runExecFile\([^)]*,\s*args\s*[,)]/.test(src) && !/execFile\([^)]*args/.test(src)) {
    throw new Error('取帧必须以 argv 数组传参（runExecFile/execFile(exe, args)）');
  }
  return '5 类非法路径全拒 + argv 数组';
});

/* ------------------------------------------------------------------ */
/* 5. bridge.js：陪看锁 finally 释放 / cinema 进单一人格                 */
/* ------------------------------------------------------------------ */

check('bridge.js：/api/see/look 的 seeBusy 置 true 后在 finally 必释放（失败也不卡死）', () => {
  const src = read(BRIDGE);
  const i = src.indexOf('seeBusy = true');
  if (i < 0) throw new Error('缺少 seeBusy = true');
  const seg = src.slice(i, i + 12000);
  if (!/finally\s*\{[^}]*seeBusy = false/s.test(seg)) throw new Error('seeBusy 复位必须在 finally 内（失败路径也要释放）');
  const look = src.indexOf("url.pathname === '/api/see/look'");
  if (look < 0) throw new Error('未找到 /api/see/look 分发');
  if (!/429/.test(src.slice(look, look + 9000))) throw new Error('并发重复请求必须 429 拦');
  return 'true → try/finally → false，重入 429';
});

check('bridge.js：cinema 走同一 WATCH_FACT_PROMPT，人格不按来源分裂', () => {
  const src = read(BRIDGE);
  const seeSrc = read(SEE);
  if (!/WATCH_FACT_PROMPT/.test(src)) throw new Error('bridge 未引用 WATCH_FACT_PROMPT');
  if (!/export const WATCH_FACT_PROMPT\s*=/.test(seeSrc)) throw new Error('see.js 缺少 WATCH_FACT_PROMPT 唯一定义');
  const defs = (seeSrc.match(/export const WATCH_FACT_PROMPT\s*=/g) || []).length;
  if (defs !== 1) throw new Error('WATCH_FACT_PROMPT 必须唯一定义，当前 ' + defs + ' 份');
  if (/WATCH_FACT_PROMPT_(?:CINEMA|MOVIE)/.test(src + seeSrc)) throw new Error('出现按来源分裂的第二人格');
  if (!/cinema/i.test(seeSrc) || !fs.existsSync(CINEMA)) throw new Error('cinema 尚未接入 see.js 同一人格');
  return 'cinema 已接入同一人格';
});

/* ------------------------------------------------------------------ */
/* 汇总                                                               */
/* ------------------------------------------------------------------ */

console.log('# W46-AT5 see 链路单测（WGC / cinema / 陪看锁）');
let p = 0; let f = 0;
for (const r of results) {
  if (r.level === 'PASS') { p += 1; console.log('PASS  ' + r.name + (r.detail ? ' — ' + r.detail : '')); }
  else { f += 1; console.log('FAIL  ' + r.name + (r.detail ? ' — ' + r.detail : '')); }
}
console.log('----');
console.log('合计 ' + (p + f) + ' 项：PASS ' + p + '，FAIL ' + f + '，SKIP 0');
if (f > 0) process.exitCode = 1;
