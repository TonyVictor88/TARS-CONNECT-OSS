// 手机「网页正文」能力 —— 走 Chrome DevTools 协议（CDP）直接问 WebView 要 innerText。
//
// 为什么需要它（2026-10-26 真机打回）：uiautomator 的无障碍树里**没有**网页正文，
// 夸克/Chrome 这类 WebView 应用 dump 出来只剩工具栏，她只能靠截图「看」，读不到字。
// 而 WebView 调试口（localabstract:chrome_devtools_remote）能直接 eval，
// `document.body.innerText` 一句就是干净的正文 —— 比截图省 token，也比 dump 准。
//
// 五条纪律（都落在下面的代码里）：
//   1. **零第三方依赖**：项目里没有 `ws`，这里手写最小 WebSocket 客户端（握手 + 帧掩码 + 帧解析），
//      只够发 Runtime.evaluate 并收一条回包 —— 不为几次 eval 引一个库。
//   2. **配置不硬编码**：adb 路径 / serial 一律读 config.json 的 `socialV2.phone`
//      （`adbPath` / `preferSerial`），与 phone-adb.js 完全同源同优先级。
//   3. **不留转发**：端口 9222~9232 顺延，成功建了哪一条，finally 就删哪一条；
//      失败的尝试也逐个 `--remove`（幂等）。宁可多删一次，也不要留一条僵尸 forward。
//   4. **不许挂住**：/proc/net/unix 8s、forward 10s、/json 5s、WS 15s、可见性探测 3s/个且合计 ≤12s，
//      每一层都有自己的超时，任何一步失败都返回 `{ok:false, error}`（中文、可执行），绝不把异常抛给桥接。
//   5. **多标签按可见性选**（2026-10-26 真机打回）：`/json` 里 page 的顺序与「她正在看哪一个」无关，
//      按序取第一个 = 随机给她一页后台内容，比取不到更糟（错信息会被她当真）。所以先问
//      `document.visibilityState`，取第一个 `visible` 的；都问不到才退回队列第一个并标 `visible:false`。
//
// 失败文案是给**她**看的（会原样回给模型），所以每条都说清「下一步做什么」：
// 调试口没开 → 改用 phone_screenshot；WS 超时 → 稍等再试。

import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/** 与 phone-adb.js 同一份默认值（配置里没写时才用）。 */
const ADB_DEFAULT = 'E:\\APPS\\MUMU\\MuMuPlayer-12.0\\nx_main\\adb.exe';
const SERIAL_DEFAULT = '127.0.0.1:16384';

/** WebView 调试 socket 名。Chrome/夸克是 `chrome_devtools_remote`，纯 WebView 应用常带进程号后缀。 */
const SOCKET_EXACT = 'chrome_devtools_remote';
const SOCKET_RE = /@(chrome_devtools_remote|webview_devtools_remote_\d+)\b/;

/** 端口顺延区间：9222 被别的调试会话占着就往后挪，11 个足够。 */
const PORT_BASE = 9222;
const PORT_TRY = 11;

/** 各层超时（毫秒）。加起来是**最坏**耗时上限，任何一步都不会无限等。 */
const TIMEOUT = Object.freeze({
  unix: 8000,
  forward: 10000,
  json: 5000,
  ws: 15000
});

const ERR_NO_DEVICE = '模拟器未运行（adb devices 为空）';
const ERR_NO_SOCKET = '这台设备的浏览器没开放调试口（没找到 chrome_devtools_remote），网页正文取不到；改用 phone_screenshot 看';

const MAX_CHARS_DEFAULT = 20000;
const MAX_CHARS_CAP = 200000;

// ── 测试钩子（产品代码不引用；与 phone-adb.js 的 __test 同构） ────────────────
// 让「选哪台设备」这条判据在没有真机/模拟器的机器上也能覆盖：
// 替掉真正的 spawn、或直接给一份配置（preferSerial 的场景要能造）。
let spawnHook = null;
let cfgHook = null;

// ── 配置（每次重读，改 config.json 不用重启） ────────────────────────────────
// 与 phone-adb.js 的 phoneCfg() 同源同优先级：socialV2.phone.adbPath / preferSerial。
// 只取这个模块真正需要的项，不复制白名单/配额那些它用不上的东西。
function phoneCfg() {
  let c = {};
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    c = JSON.parse(text) || {};
  } catch {}
  const p = c.socialV2?.phone ?? {};
  const base = {
    enabled: p.enabled !== false,
    adbPath: String(p.adbPath || ADB_DEFAULT),
    serial: String(p.preferSerial || SERIAL_DEFAULT)
  };
  return typeof cfgHook === 'function' ? { ...base, ...(cfgHook() || {}) } : base;
}

// ── adb 调用（argv 直传，永不经过 shell） ────────────────────────────────────
function spawnAdb(args, { timeoutMs = 20000 } = {}) {
  const cfg = phoneCfg();
  if (typeof spawnHook === 'function') {
    return Promise.resolve()
      .then(() => spawnHook(args, { timeoutMs, adbPath: cfg.adbPath }))
      .then((r) => ({
        ok: r?.ok !== false,
        stdout: String(r?.stdout ?? ''),
        stderr: String(r?.stderr ?? ''),
        error: String(r?.error ?? '')
      }))
      .catch((e) => ({ ok: false, stdout: '', stderr: '', error: String(e?.message || e) }));
  }
  return new Promise((resolve) => {
    execFile(
      cfg.adbPath,
      args,
      { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: error ? String(error.message || error) : ''
        });
      }
    );
  });
}

function parseDeviceList(stdout) {
  const live = [];
  for (const line of String(stdout ?? '').split(/\r?\n/).slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === 'device') live.push(parts[0]);
  }
  return live;
}

const HOST_PORT_RE = /^[A-Za-z0-9._-]+:\d+$/;

let serialCache = { value: '', at: 0 };
/** 上一次 resolveSerial 拒绝给 serial 的原因（findSocket 拿它生成给她看的文案）。 */
let serialIssue = '';

async function devicesOnce() {
  const r = await spawnAdb(['devices'], { timeoutMs: 8000 });
  return r.ok ? { ok: true, live: parseDeviceList(r.stdout) } : { ok: false, live: [] };
}

/**
 * 当前可用 serial —— **只认配置里那台，绝不猜**。
 *
 * 2026-11-22 修复 S1 同源隐患（与 phone-adb.js 同一处隐患）：旧写法
 * `live.includes(cfg.serial) ? cfg.serial : (live[0] || '')` 在「配的 serial 不在线、而电脑上
 * 还插着别的安卓真机」时会**静默退回 live[0]**，于是 adb forward / 文本注入全打到另一台真机上
 * （她以为在操作 A，实际动了 B）。现在三条判据：
 *   ① 配的 serial 在线 ⇒ 就是它；
 *   ② 配的 serial 不在线、但形如 host:port（MuMu 起来后 adb server 不会自动发现它）⇒ 补一次 connect 再查；
 *   ③ 补完仍不在线 ⇒ 返回 `''`（**不回退** live[0]）；没配 serial 时只认**唯一**一台设备，多台一律 `''`。
 * 返回 `''` 的后果由调用方统一消化：adb() 回 null → findSocket 抛「目标设备不在线」→ 各 API 回 `{ok:false}`。
 * 缓存 10 秒，避免一次 pageText 里反复 spawn。
 */
async function resolveSerial() {
  if (serialCache.value && Date.now() - serialCache.at < 10_000) return serialCache.value;
  const want = String(phoneCfg().serial || '').trim();
  serialIssue = '';

  const first = await devicesOnce();
  if (!first.ok) return ''; // adb 本身不可用：沿用调用方的通用文案
  let live = first.live;

  // MuMu 起来后 adb server 不会自动发现它：只对 host:port 形态补这一次 connect
  // （`emulator-5554` 这类由 adb 自己管理的设备不需要，对它 connect 只会污染设备表）。
  if (want && !live.includes(want) && HOST_PORT_RE.test(want)) {
    await spawnAdb(['connect', want], { timeoutMs: 10000 });
    const again = await devicesOnce();
    if (again.ok) live = again.live;
  }

  let value = '';
  if (want) {
    if (live.includes(want)) {
      value = want;
    } else {
      // 🔴 不回退 live[0]：宁可不做，也不要把操作打到别的真机上。
      serialIssue = live.length
        ? `配置的目标设备 ${want} 不在线（adb devices 里是 ${live.join('、')}），为避免把操作打到别的真机上已停止；接通那台设备，或把 config.json 的 socialV2.phone.preferSerial 改成在线的这台`
        : `配置的目标设备 ${want} 不在线（adb devices 为空），检查设备/模拟器是否已启动`;
    }
  } else if (live.length === 1) {
    value = live[0]; // 只有一台，没有猜的余地
  } else if (live.length > 1) {
    serialIssue = `有 ${live.length} 台设备在线（${live.join('、')}）却没配置 preferSerial，无法确定该操作哪一台，为避免打错已停止；在 config.json 的 socialV2.phone.preferSerial 里指定`;
  }

  serialCache = { value, at: Date.now() };
  return value;
}

/** 带 `-s serial` 的 adb 调用；没设备返回 null。 */
async function adb(args, opts = {}) {
  const serial = await resolveSerial();
  if (!serial) return null;
  const r = await spawnAdb(['-s', serial, ...args], opts);
  return { ...r, serial };
}

/** 顶层错误对象：带 code，pageText 靠它决定文案（不靠匹配英文异常信息）。 */
function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const firstLine = (s) => String(s ?? '').trim().split(/\r?\n/)[0].trim();

// ── 探测：设备上有没有开调试口 ───────────────────────────────────────────────
/**
 * `/proc/net/unix` 里找 devtools socket。
 * 用 cat 而不是 `grep`：设备上的 grep 有无、能否匹配 `@` 前缀都不一定（busybox/toybox 差异），
 * 输出也就几十 KB，拿回来本地匹配最稳。
 */
async function findSocket() {
  const r = await adb(['shell', 'cat', '/proc/net/unix'], { timeoutMs: TIMEOUT.unix });
  // serialIssue 非空 ⇒ 是「目标设备不在线/不确定」这类主动拒绝，文案比「模拟器未运行」准确得多。
  if (!r) throw fail('no_device', serialIssue || ERR_NO_DEVICE);
  if (!r.ok) throw fail('no_device', `读不到设备的 socket 表：${firstLine(r.stderr) || r.error || 'adb 报错'}`);
  const out = r.stdout;
  if (!out.includes('@')) return { socket: '', serial: r.serial };
  // 精确名优先（Chrome/夸克走这条），再认带进程序号的 WebView socket。
  if (new RegExp(`@${SOCKET_EXACT}\\b`).test(out)) return { socket: SOCKET_EXACT, serial: r.serial };
  const m = SOCKET_RE.exec(out);
  return { socket: m ? m[1] : '', serial: r.serial };
}

/**
 * 调试口在不在。**只读**：不建转发，所以调用它不会留下任何状态。
 * 返回 `{ok:true, socket, serial}` 或 `{ok:false, error}`。
 */
export async function cdpAvailable() {
  if (!phoneCfg().enabled) {
    return { ok: false, error: '手机能力已在配置中关闭（socialV2.phone.enabled=false）' };
  }
  try {
    const found = await findSocket();
    if (!found.socket) return { ok: false, error: ERR_NO_SOCKET };
    return { ok: true, socket: found.socket, serial: found.serial };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

// ── HTTP：/json 目标列表 ─────────────────────────────────────────────────────
function getJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      done(fail('json_timeout', 'json timeout'));
    }, timeoutMs);
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { done(null, JSON.parse(body)); } catch { done(fail('json_parse', `目标列表不是 JSON：${body.slice(0, 120)}`)); }
      });
      res.on('error', (e) => done(fail('json', e.message)));
    });
    req.on('error', (e) => done(fail('json', e.message)));
  });
}

// ── 手写最小 WebSocket 客户端（只够一次 Runtime.evaluate） ────────────────────
function buildClientFrame(text) {
  const data = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  const head = [0x81]; // FIN + text
  if (data.length < 126) head.push(0x80 | data.length);
  else if (data.length < 65536) head.push(0x80 | 126, (data.length >> 8) & 255, data.length & 255);
  else {
    head.push(0x80 | 127, 0, 0, 0, 0,
      (data.length >>> 24) & 255, (data.length >> 16) & 255, (data.length >> 8) & 255, data.length & 255);
  }
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([Buffer.from(head), mask, masked]);
}

/**
 * 连上 webSocketDebuggerUrl，发一条 Runtime.evaluate，等 id 匹配的回包。
 *
 * 手写而不是用库：见文件头纪律 1。这里只实现「读」必需的路径 ——
 * 服务端帧不带掩码，可能分片（continuation）、可能夹 ping/pong，
 * 所以按帧解析并按 opcode 拼接，不做压缩扩展（握手时也不请求）。
 *
 * 所有失败都映射到 code：`ws_timeout` / `ws_closed` / `ws_http` / `eval`。
 */
function wsEvalOnce(wsUrl, expression, timeoutMs = TIMEOUT.ws) {   // 一次性连接，保留作参考；实际调用走下面的连接池
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket = null;
    let req = null;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 🔴 必须先发 WebSocket **close 帧**再断，不能直接 destroy：
      //    Chrome Android 对同一页面基本只认一个调试客户端，裸 destroy 不给对端「会话结束」的信号，
      //    那一条 attachment 会一直挂着 —— 实测 2026-10-26：一次成功调用之后，**下一次连接必挂**
      //    （连 page_text 都会 15 秒超时，必须 force-stop 浏览器才恢复）。
      //    close 帧 + end() 让对端先释放，再兜底 destroy。
      try {
        if (socket && !socket.destroyed && socket.writable) {
          const closeMask = crypto.randomBytes(4);
          socket.write(Buffer.concat([Buffer.from([0x88, 0x80]), closeMask])); // FIN + close，空载荷
          socket.end();
        }
      } catch {}
      // 等对端真的关掉（最多 800ms）再兜底 destroy：Chrome Android 的调试会话要看到
      // 完整的 close 握手才释放，自己先杀 socket 会让那条 attachment 一直挂着。
      const finalize = () => { try { socket?.destroy(); } catch {} if (err) reject(err); else resolve(val); };
      if (socket && !socket.destroyed) {
        let closed = false;
        const onClose = () => { if (!closed) { closed = true; finalize(); } };
        socket.once('close', onClose);
        setTimeout(() => { if (!closed) { closed = true; finalize(); } }, 800);
      } else {
        finalize();
      }
      try { req?.destroy(); } catch {}
      return;
    };
    const timer = setTimeout(() => done(fail('ws_timeout', 'ws timeout')), timeoutMs);

    let u;
    try { u = new URL(wsUrl); } catch { done(fail('ws_http', `webSocketDebuggerUrl 不合法：${wsUrl}`)); return; }

    const key = crypto.randomBytes(16).toString('base64');
    req = http.request({
      host: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13'
      }
    });
    req.on('response', (res) => {
      // 没升级成功（404/403）：把状态码带出去，别报「超时」误导人。
      done(fail('ws_http', `调试口拒绝了 WebSocket 握手（HTTP ${res.statusCode}）`));
    });
    req.on('error', (e) => done(fail('ws_http', `连不上调试口：${e.message}`)));
    req.on('upgrade', (_res, sock) => {
      socket = sock;
      socket.setNoDelay?.(true);
      socket.write(buildClientFrame(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: false }
      })));

      let buf = Buffer.alloc(0);
      let text = '';            // 分片累积
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2 && !settled) {
          const fin = (buf[0] & 0x80) !== 0;
          const opcode = buf[0] & 0x0f;
          const len0 = buf[1] & 0x7f;
          let off = 2;
          let len = len0;
          if (len0 === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len0 === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          if (buf.length < off + len) return;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);

          if (opcode === 0x8) { done(fail('ws_closed', '调试口主动关闭了连接')); return; }
          if (opcode === 0x9 || opcode === 0xA) continue; // ping / pong 与 payload 无关，忽略
          if (opcode === 0x1 || opcode === 0x0) {
            text += payload.toString('utf8');
            if (!fin) continue;
            const whole = text;
            text = '';
            let msg;
            try { msg = JSON.parse(whole); } catch { continue; } // 事件帧等非 JSON 忽略
            if (msg.id !== 1) continue;
            if (msg.error) { done(fail('eval', `CDP 报错：${msg.error.message || '未知错误'}`)); return; }
            if (msg.result?.exceptionDetails) {
              done(fail('eval', `页面里执行取正文的脚本失败：${msg.result.exceptionDetails.text || '异常'}`));
              return;
            }
            done(null, msg);
            return;
          }
        }
      });
      socket.on('close', () => done(fail('ws_closed', '调试口连接被关闭')));
      socket.on('error', (e) => done(fail('ws_closed', `调试口连接出错：${e.message}`)));
    });
    req.end();
  });
}

// ── 持久连接池（2026-10-26）──────────────────────────────────────────────────
// 为什么必须持久：Chrome Android 对同一 target 的 devtools 会话只认一个客户端，
// 而且**客户端断开后不释放** —— 实测「连一次、断一次」之后，第二次连接必挂到超时，
// 连 pageText 也会跟着卡死（必须 force-stop 浏览器才恢复）。
// 所以：同一 webSocketDebuggerUrl 只建一条长连接，请求按 id 多路复用，闲置才关。
const wsPool = new Map(); // wsUrl -> { url, socket, pending, nextId, buf, lastUsed, dead }

function wsPoolDrop(wsUrl, why) {
  const conn = wsPool.get(wsUrl);
  if (!conn) return;
  conn.dead = true;
  wsPool.delete(wsUrl);
  for (const [, p] of conn.pending) {
    try { p.reject(fail('ws_closed', why || '调试连接已关闭')); } catch {}
  }
  conn.pending.clear();
  try { conn.socket?.destroy(); } catch {}
}

function wsPoolDrain(conn) {
  while (conn.buf.length >= 2) {
    const opcode = conn.buf[0] & 0x0f;
    const len0 = conn.buf[1] & 0x7f;
    let off = 2;
    let len = len0;
    if (len0 === 126) {
      if (conn.buf.length < 4) return;
      len = conn.buf.readUInt16BE(2); off = 4;
    } else if (len0 === 127) {
      if (conn.buf.length < 10) return;
      len = Number(conn.buf.readBigUInt64BE(2)); off = 10;
    }
    if (conn.buf.length < off + len) return;
    const payload = conn.buf.subarray(off, off + len).toString('utf8');
    conn.buf = conn.buf.subarray(off + len);
    if (opcode === 0x8) { wsPoolDrop(conn.url, '调试端主动关闭'); return; }
    if (opcode !== 0x1) continue;   // ping/pong 等：这个池子不用
    let msg;
    try { msg = JSON.parse(payload); } catch { continue; }
    const p = conn.pending.get(Number(msg?.id));
    if (p) { conn.pending.delete(Number(msg.id)); p.resolve(msg); }
  }
}

function wsPoolConnect(wsUrl) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(wsUrl); } catch { reject(fail('ws_http', `webSocketDebuggerUrl 不合法：${wsUrl}`)); return; }
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13'
      }
    });
    let settled = false;
    req.on('response', (res) => {
      if (settled) return;
      settled = true;
      reject(fail('ws_http', `调试口拒绝了 WebSocket 握手（HTTP ${res.statusCode}）`));
    });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      reject(fail('ws_http', `连不上调试口：${e.message}`));
    });
    req.on('upgrade', (_res, socket) => {
      const conn = {
        url: wsUrl, socket, req,
        pending: new Map(), nextId: 1,
        buf: Buffer.alloc(0), lastUsed: Date.now(), dead: false
      };
      socket.setNoDelay?.(true);
      socket.on('data', (chunk) => {
        conn.buf = Buffer.concat([conn.buf, chunk]);
        try { wsPoolDrain(conn); } catch {}
      });
      socket.on('close', () => wsPoolDrop(wsUrl, '调试连接被对端关闭'));
      socket.on('error', () => wsPoolDrop(wsUrl, '调试连接出错'));
      wsPool.set(wsUrl, conn);
      settled = true;
      resolve(conn);
    });
    req.end();
  });
}

async function wsEval(wsUrl, expression, timeoutMs = TIMEOUT.ws) {
  let conn = wsPool.get(wsUrl);
  if (!conn || conn.dead) conn = await wsPoolConnect(wsUrl);
  conn.lastUsed = Date.now();
  const id = conn.nextId;
  conn.nextId += 1;
  const payload = JSON.stringify({
    id,
    method: 'Runtime.evaluate',
    params: { expression, returnByValue: true, awaitPromise: false }
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      conn.pending.delete(id);
      reject(fail('ws_timeout', 'ws timeout'));
    }, timeoutMs);
    conn.pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); }
    });
    try {
      conn.socket.write(buildClientFrame(payload));
    } catch (e) {
      conn.pending.delete(id);
      clearTimeout(timer);
      reject(fail('ws_closed', `写帧失败：${e?.message || e}`));
    }
  });
}

// 闲置回收：超过 120 秒没人用就发 close 帧正常关掉，别长期占着调试会话。
const wsPoolIdle = setInterval(() => {
  const now = Date.now();
  for (const [url, conn] of [...wsPool.entries()]) {
    if (now - conn.lastUsed <= 120000) continue;
    try {
      if (conn.socket && !conn.socket.destroyed && conn.socket.writable) {
        const m = crypto.randomBytes(4);
        conn.socket.write(Buffer.concat([Buffer.from([0x88, 0x80]), m]));
        conn.socket.end();
      }
    } catch {}
    wsPoolDrop(url, '闲置回收');
  }
}, 60000);
if (typeof wsPoolIdle.unref === 'function') wsPoolIdle.unref();


// ── 选目标页 ────────────────────────────────────────────────────────────────
/**
 * 把 `/json` 的目标排成候选队列（**不**决定最终取哪个，最终由 chooseVisible 按可见性定）。
 *
 * 排序判据：
 *   ① 只认 `type === 'page'` 且有 webSocketDebuggerUrl 的（后台 service worker / iframe 不是正文）；
 *   ② 有内容页优先：`about:blank`、`chrome://`、`devtools://` 这类空壳/内部页排后面；
 *   ③ 多个候选时，试着用前台包名去匹配目标（title/url/description 里出现包名即算命中）——
 *      CDP 目标本身不带包名，这条是「能匹配到更好」，匹配到就提到队首。
 */
async function rankTargets(targets, serial) {
  const pages = (Array.isArray(targets) ? targets : [])
    .filter((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl)
    .filter((t) => !/^(devtools|chrome-extension):/i.test(String(t.url || '')));
  if (!pages.length) return [];
  const blank = (t) => !t.url || /^(about:|chrome:)/i.test(String(t.url).trim());
  const real = pages.filter((t) => !blank(t));
  const pool = real.length ? real : pages;
  if (pool.length === 1) return pool;

  // 前台包名：只在多候选时才付这一次 adb（dumpsys window 约 1 秒）。
  let pkg = '';
  try {
    const win = await spawnAdb(['-s', serial, 'shell', 'dumpsys', 'window'], { timeoutMs: 8000 });
    if (win.ok) {
      const line = /mCurrentFocus=[^\n]*/.exec(win.stdout)?.[0] ?? '';
      pkg = (/[A-Za-z0-9_]+\.[A-Za-z0-9_.$]+\//.exec(line)?.[0] ?? '').replace(/\/$/, '');
    }
  } catch {}
  if (pkg) {
    const hit = pool.find((t) => `${t.url ?? ''} ${t.title ?? ''} ${t.description ?? ''}`.toLowerCase().includes(pkg.toLowerCase()));
    if (hit) return [hit, ...pool.filter((t) => t !== hit)];
  }
  return pool;
}

/** 可见性探测预算：每个 3 秒、整体 12 秒；3 是**首轮**标签数上限（见 chooseVisible 里的说明）。 */
const VISIBLE_PROBE_MAX = 3;
const VISIBLE_PROBE_MS = 3000;
const VISIBLE_TOTAL_MS = 12000;

/**
 * 按**可见性**定目标 —— 真机实测：Chrome 同时开着 4 个标签时 `/json` 的 page 列表是 4 条，
 * 顺序跟「她正在看哪一个」毫无关系，按序取第一个等于随机给她一页后台内容（比取不到更糟）。
 *
 * 判据：对候选逐个问 `document.visibilityState`，取**第一个** `'visible'` 的。
 * 一个都不 visible（或全探测失败/超时）⇒ 退回队列第一个，`visible:false` —— **不因此报错**：
 * 探测失败只是「不确定」，不等于没有正文，宁可给她一个可能不对的页面并标明未确认。
 *
 * 探测预算（每个 3 秒 / 合计 12 秒）：
 *   · 一次成功的探测在本地 adb 转发下只要几十毫秒，3 秒是**超时上限**而不是预期耗时；
 *   · 指令给的「最多试前 3 个」作为**首轮**上限，但真机 4 标签实测里可见的恰好是**第 4 个** ——
 *     硬卡 3 个会稳定读错页（ta 看到百度，我们回 example）。所以首轮 3 个都没命中时，
 *     只要总预算还剩 ≥3 秒就继续往后探：宁可多花几十毫秒，也不要给她错信息。
 */
async function chooseVisible(candidates) {
  const deadline = Date.now() + VISIBLE_TOTAL_MS;
  for (let i = 0; i < candidates.length; i++) {
    const left = deadline - Date.now();
    if (left < 300) break; // 总预算见底，别再建连接
    // 超出首轮上限后，要求剩余预算够一次完整探测才继续（保证不会拖到总超时之外）。
    if (i >= VISIBLE_PROBE_MAX && left < VISIBLE_PROBE_MS) break;
    const t = candidates[i];
    try {
      const msg = await wsEval(t.webSocketDebuggerUrl, 'document.visibilityState', Math.min(VISIBLE_PROBE_MS, left));
      if (String(msg?.result?.result?.value ?? '') === 'visible') return { target: t, visible: true };
    } catch {
      // 探测失败（超时/被拒/页面已关）当「不可见」，继续下一个 —— 探测本身绝不能让整次调用失败。
    }
  }
  return { target: candidates[0], visible: false };
}

// ── 转发（建哪条删哪条） ────────────────────────────────────────────────────
/**
 * 依次试 9222~9232，返回 `{port}`。端口被占（bind 失败）就顺延，其余错误立刻报。
 * **调用方必须**在 finally 里 `removeForward(port)`。
 */
async function createForward(socket) {
  let lastErr = '';
  for (let i = 0; i < PORT_TRY; i++) {
    const port = PORT_BASE + i;
    const r = await adb(['forward', `tcp:${port}`, `localabstract:${socket}`], { timeoutMs: TIMEOUT.forward });
    if (!r) throw fail('no_device', ERR_NO_DEVICE);
    if (r.ok) return { port };
    lastErr = firstLine(r.stderr) || firstLine(r.error) || 'adb forward 失败';
    // 端口占用 → 换下一个；别的错（设备掉线、socket 不存在）换端口也没用，直接报。
    if (!/address already in use|cannot bind|bind.*fail|failed to bind/i.test(lastErr)) {
      throw fail('forward', `调试口转发失败：${lastErr}`);
    }
    // 顺延前把这条失败的转发清掉（adb 有时建了一半）。
    await adb(['forward', '--remove', `tcp:${port}`], { timeoutMs: 5000 });
  }
  throw fail('forward', `调试口转发失败：9222~${PORT_BASE + PORT_TRY - 1} 全被占用（${lastErr}）`);
}

async function removeForward(port) {
  if (!port) return;
  try {
    const r = await adb(['forward', '--remove', `tcp:${port}`], { timeoutMs: 5000 });
    // 设备刚掉线时带 -s 的调用会被 adb 拒（找不到设备），但转发表还在 —— 不带 -s 再删一次。
    // `--remove` 对不存在的映射是幂等的，多删一次没有副作用。
    if (!r) await spawnAdb(['forward', '--remove', `tcp:${port}`], { timeoutMs: 5000 });
  } catch {
    try { await spawnAdb(['forward', '--remove', `tcp:${port}`], { timeoutMs: 5000 }); } catch {}
  }
}

// ── 对外 API ────────────────────────────────────────────────────────────────

/**
 * 取当前网页正文。
 *
 * 成功：`{ok:true, url, title, text, chars, truncated, visible}`
 *       （chars 是**实际返回**的字数，即截断后；visible 见下）
 * 失败：`{ok:false, error}`，error 是给她看的中文 + 下一步。
 *
 * 流程：找 socket → 建转发（端口顺延）→ `/json` 排候选 → **按可见性定目标**
 *       → WS eval `document.body.innerText` → **finally 删转发**。
 *
 * `visible`：true = 已验证是前台可见的那一页（多标签时逐个问 visibilityState 挑出来的；
 * 只有一个标签时必然可见，也算 true）；false = 一个 visible 都没探到，退回候选队列第一个，
 * 有可能是后台标签 —— 排查「读错页」先看这个。
 *
 * `maxChars` 的截断发生在**页面里**（`innerText.slice(0, maxChars)`），不是拿回来再切 ——
 * 一个长列表页的 innerText 动辄几百 KB，先传回来再截断等于把 CDP 通道当搬运工。
 */
export async function pageText({ maxChars = MAX_CHARS_DEFAULT } = {}) {
  if (!phoneCfg().enabled) {
    return { ok: false, error: '手机能力已在配置中关闭（socialV2.phone.enabled=false）' };
  }
  const n = Number(maxChars);
  const limit = Number.isFinite(n) && n > 0 ? Math.min(MAX_CHARS_CAP, Math.floor(n)) : MAX_CHARS_DEFAULT;

  let port = 0;
  try {
    const found = await findSocket();
    if (!found.socket) return { ok: false, error: ERR_NO_SOCKET };

    const fwd = await createForward(found.socket);
    port = fwd.port;

    let targets;
    try {
      targets = await getJson(`http://127.0.0.1:${port}/json`, TIMEOUT.json);
    } catch (error) {
      const why = error?.code === 'json_timeout'
        ? `${Math.round(TIMEOUT.json / 1000)} 秒内没响应`
        : (error?.message || '未知原因');
      return { ok: false, error: `调试口转发成功但读不到页面列表（${why}），稍等再试；还不行就改用 phone_screenshot 看` };
    }

    const candidates = await rankTargets(targets, found.serial);
    if (!candidates.length) {
      return { ok: false, error: '调试口里没有可读的网页（没有 page 目标），先在浏览器里打开一个页面再试' };
    }
    // 多标签时按可见性定目标（见 chooseVisible）；单标签不付这笔探测 ——
    // 只有一个 page 目标时它必然就是她看到的那一页，回执标 visible:true（不存在第二个可选目标，
    // 标 false 只会让排查时误以为「读错页」）。
    const { target, visible } = candidates.length > 1
      ? await chooseVisible(candidates)
      : { target: candidates[0], visible: true };

    // 一次 eval 同时拿 url/title/正文：页面里的 location/title 比 /json 那份更实时。
    // JSON.stringify 包一层是为了 returnByValue 只回一个字符串，三个字段一趟拿全。
    const expr = `(function(){var b=document.body;var t=b?(b.innerText||b.textContent||''):'';`
      + `return JSON.stringify({url:location.href,title:document.title,text:t.slice(0,${limit}),len:t.length});})()`;

    let msg;
    try {
      msg = await wsEval(target.webSocketDebuggerUrl, expr, TIMEOUT.ws);
    } catch (error) {
      if (error?.code === 'ws_timeout') {
        return { ok: false, error: `浏览器没在 ${Math.round(TIMEOUT.ws / 1000)} 秒内回应（可能页面还在加载），稍等再试` };
      }
      if (error?.code === 'ws_closed' || error?.code === 'ws_http') {
        return { ok: false, error: `${error.message}（这一页可能已经关闭或跳转了），稍等再试；还不行改用 phone_screenshot 看` };
      }
      return { ok: false, error: error?.message || '取网页正文失败' };
    }

    let payload;
    try {
      payload = JSON.parse(String(msg?.result?.result?.value ?? ''));
    } catch {
      return { ok: false, error: '页面返回的正文不是预期格式（可能这一页不是普通网页），改用 phone_screenshot 看' };
    }

    const text = String(payload?.text ?? '');
    const total = Number(payload?.len) || text.length;
    if (!text.trim()) {
      return {
        ok: false,
        error: `这一页取不到文字（${target.url || payload?.url || '未知地址'} 可能是纯图片页或还在加载），稍等再试或改用 phone_screenshot 看`
      };
    }
    return {
      ok: true,
      url: String(payload?.url || target.url || ''),
      title: String(payload?.title || target.title || ''),
      text,
      chars: text.length,
      truncated: total > text.length,
      // true = 这一页是**按可见性确认**过的（她正在看的那一页）；false = 没探到 visible，
      // 退回队列第一个，可能是后台标签 —— 排查「读错页」时先看这个字段。
      visible
    };
  } catch (error) {
    // 走到这里说明是设备层/转发层的错（no_device / forward / …），message 已经是中文可执行文案。
    return { ok: false, error: error?.message || String(error) };
  } finally {
    await removeForward(port);
  }
}

/**
 * 往当前网页的**焦点输入框**里写字。
 *
 * 为什么需要它：`adb shell input text`（phone-adb 的 typeText）只支持 ASCII，
 * 中文/全角/emoji 一个字也打不进去 —— 这是 Android 的限制，不是解析问题。
 * 网页不一样：浏览器内核有 CDP，可以直接往 DOM 元素里写值，绕开整个输入法。
 *
 * 约束：只写**已有焦点**的可编辑元素（没焦点就拒，绝不替她猜该填哪个框）。
 * 对 React/Vue 受控组件必须用原型上的原生 setter 写，再补发 input/change，
 * 否则框架会把值回滚成空。
 */
export async function insertText(text) {
  if (!phoneCfg().enabled) {
    return { ok: false, error: '手机能力已在配置中关闭（socialV2.phone.enabled=false）' };
  }
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (!s.length) return { ok: false, error: '要输入的内容是空的' };
  const chars = [...s].length;
  if (chars > 500) return { ok: false, error: `内容太长（${chars} 字，上限 500 字），分段写入` };
  const lit = JSON.stringify(s);

  let port = 0;
  try {
    const found = await findSocket();
    if (!found.socket) return { ok: false, error: ERR_NO_SOCKET };

    const fwd = await createForward(found.socket);
    port = fwd.port;

    let targets;
    try {
      targets = await getJson(`http://127.0.0.1:${port}/json`, TIMEOUT.json);
    } catch (error) {
      const why = error?.code === 'json_timeout'
        ? `${Math.round(TIMEOUT.json / 1000)} 秒内没响应`
        : (error?.message || '未知原因');
      return { ok: false, error: `调试口转发成功但读不到页面列表（${why}），稍等再试` };
    }

    const candidates = await rankTargets(targets, found.serial);
    if (!candidates.length) {
      return { ok: false, error: '没有可用的网页标签（先让手机浏览器打开网页再试）' };
    }
    const { target } = candidates.length > 1
      ? await chooseVisible(candidates)
      : { target: candidates[0] };

    // ①+② 一次连接做完「检查焦点 + 写入」。
    // 🔴 不能分两次 wsEval：Chrome Android 对同一页面基本只允许一个调试客户端，
    //    第一连接没及时释放时第二次连接会挂到超时，页面还会被占住（实测 2026-10-26：
    //    insertText 超时后连 pageText 一起卡死，必须 force-stop 浏览器才恢复）。
    //    受控组件（React/Vue）必须走原型 setter，否则框架 diff 会把值抹回空。
    const expr = '(function(){var t=' + lit + ';'
      + 'var el=document.activeElement;'
      + 'if(!el)return JSON.stringify({ok:false,reason:"no-active-element"});'
      + 'var tag=(el.tagName||"").toLowerCase();'
      + 'var editable=!!el.isContentEditable||tag==="input"||tag==="textarea";'
      + 'if(!editable)return JSON.stringify({ok:false,reason:"not-editable",tag:tag});'
      + 'var info={tag:tag,type:el.type||"",placeholder:el.placeholder||""};'
      + 'try{'
      + 'if(el.isContentEditable){el.focus();el.textContent=t;'
      + 'el.dispatchEvent(new InputEvent("input",{bubbles:true,data:t}));}'
      + 'else{var proto=tag==="textarea"?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;'
      + 'var setter=Object.getOwnPropertyDescriptor(proto,"value").set;'
      + 'setter.call(el,t);el.dispatchEvent(new Event("input",{bubbles:true}));'
      + 'el.dispatchEvent(new Event("change",{bubbles:true}));}'
      + '}catch(e){return JSON.stringify({ok:false,reason:"write-threw",tag:tag,msg:String(e&&e.message||e)});}'
      + 'var v=("value" in el)?el.value:(el.textContent||"");'
      + 'return JSON.stringify({ok:true,tag:info.tag,type:info.type,placeholder:info.placeholder,'
      + 'value:String(v).slice(0,200),url:location.href,title:document.title});})()';

    let msg;
    try {
      msg = await wsEval(target.webSocketDebuggerUrl, expr, TIMEOUT.ws);
    } catch (error) {
      if (error?.code === 'ws_timeout') {
        return { ok: false, error: `浏览器没在 ${Math.round(TIMEOUT.ws / 1000)} 秒内回应。若之后连 phone_page_text 也超时，说明这一页卡住了：重启手机浏览器（或 force-stop）再试` };
      }
      return { ok: false, error: `${error?.message || '连不上这一页'}（这一页可能已经关闭或跳转了）` };
    }

    let payload = null;
    try { payload = JSON.parse(String(msg?.result?.result?.value ?? '')); } catch { payload = null; }
    if (!payload) {
      return { ok: false, error: '页面没有返回结果（可能这一页不是普通网页），改用 phone_screenshot 看' };
    }
    if (!payload.ok) {
      if (payload.reason === 'no-active-element') {
        return { ok: false, error: '网页里没有选中的输入框：先用 phone_tap_xy 点一下那个框，再调用本工具' };
      }
      if (payload.reason === 'write-threw') {
        return { ok: false, error: `页面脚本在写入时抛错（${String(payload.msg || '').slice(0, 60)}），改用 phone_type 或手动输入` };
      }
      return { ok: false, error: `当前焦点不是输入框（是 <${payload.tag || '未知'}>），先用 phone_tap_xy 点中要填的框` };
    }

    // 回读校验：写进去的值必须真的等于要写的内容，否则算失败（别让静默假成功骗过去）
    const got = String(payload.value ?? '');
    if (got !== s) {
      const head = got.slice(0, s.length);
      if (head !== s && !got.includes(s)) {
        return { ok: false, error: `写进去了但读回来对不上（写入「${s.slice(0, 20)}」，框里「${got.slice(0, 20)}」），页面可能改写了内容` };
      }
    }

    return {
      ok: true,
      mode: 'js',
      chars,
      url: String(payload.url || target.url || ''),
      title: String(payload.title || target.title || ''),
      target: {
        tag: String(payload.tag || ''),
        type: String(payload.type || ''),
        placeholder: String(payload.placeholder || '')
      }
    };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  } finally {
    await removeForward(port);
  }
}

// ── 测试钩子（只在测试脚本里用；产品代码不引用） ─────────────────────────────
// 与 phone-adb.js 的 __test 同构：没有真机/模拟器也能验证「选哪台设备」这条判据，
// 不需要在产品代码里留测试分支。
export const __test = {
  setSpawnHook(fn) { spawnHook = typeof fn === 'function' ? fn : null; },
  setCfgHook(fn) { cfgHook = typeof fn === 'function' ? fn : null; },
  resetSerialCache() { serialCache = { value: '', at: 0 }; serialIssue = ''; },
  resolveSerial,
  getSerialIssue() { return serialIssue; },
  parseDeviceList
};
