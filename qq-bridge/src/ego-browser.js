// ego lite 浏览器封装（给 Vivian 的 qq_browser 用）。
//
// 为什么不是 Playwright：
//   ego lite 是 Citro Labs 的 Chromium 分支，专门给外部 agent 用；它自带一个
//   `ego-browser` CLI，每次调用都是**一个新的 Node 进程**，脚本用官方给的
//   `taskSpace()/page()` 小 API 操作浏览器。它故意不是 Playwright，方法名像但行为不同，
//   所以这里只调官方文档列出的少数方法（goto / snapshot / click / fill / evaluate / close），
//   不猜 `locator()` 之类。
//
// 本模块只做三件事：**找 exe、起进程、解析结果**。业务判断（能不能开、该不该开）
// 全在 bridge.js 的路由层。这样 MCP / 桥 / 测试可以共用同一套进程封装。
//
// 三个关键实现选择（都是实测踩出来的）：
//   1. 脚本走 **stdin**，不走 `-e` 参数：
//        · exe 路径含空格 + 版本号，用 shell 必炸；spawn 传 argv 才安全。
//        · `-e` 的脚本要经过 Windows 命令行，长度有上限、引号/中文都可能被改写。
//        实测 stdin 方式中文与引号原样送达（`ego-browser nodejs < file.mjs` 是官方用法）。
//   2. **console.log 在 ego-browser 里走 stderr，不是 stdout**（v0.6.2.7 实测）。
//        所以协议定为：脚本最后打一行 `__EGO__{json}`，两个流都扫、取最后一个。
//        其余输出一律当日志，不参与业务。
//   3. 同一 taskSpace 并发操作会互相抢页面 ⇒ 模块内用一个 promise 队列**串行化**。
//        桥是单进程，所以这个队列对全部会话生效（她同一时刻只做一件事，正合适）。
//
// 安全边界（调用方还要再过一遍）：
//   · 不实现上传/下载：当前动作集不暴露 setInputFiles / waitForFileChooser / download.saveAs，
//     也不设 Page.setDownloadBehavior；后续若加文件落盘能力，必须先落在房间沙箱目录并过
//     resolveRoomSandboxPath 的 containment 校验（禁止绝对路径、禁止 .. 穿越）。
//   · open 只允许 http/https；导航/点击/后退/填写/滚动/read 之后都对最终 page.url() 复检
//     （checkFinalUrls，单一真源），命中本机/内网/非 http(s) 一律拦截报错。
//   · ref 必须是正整数；text 有长度上限；
//   · 所有外部输入都用 JSON.stringify 注入脚本，绝不做字符串拼接。
//   · 内网防护与 safe-fetch 同口径：拒绝内网 IP 字面量 / *.local · *.internal · *.lan 后缀 /
//     单标签主机名 / URL 内嵌凭据（真浏览器能直连控制台与路由器，这一面不能只拦协议）。
//   · read 双取（snapshot ＋ document.body.innerText），快照太短或纯数字表时用可见正文兜底。
//
// W133-B 房间隔离（fail-closed）：
//   · 外部房间（group:* / 非主人 private:*）调用时，任务空间强制派生为 vivian-qq-room-<safeKey>，
//     与主人 vivian-qq 及其它房间互不共用会话/标签页；safeKey 只保留 [a-z0-9-]，不含路径分隔符。
//   · 房间路径必须存在显式隔离标记（roomProfileId / roomEgoServerName / roomSandboxDir，或对应
//     环境变量）才放行；缺标记直接抛 ROOM_NOT_ISOLATED，绝不默认回落到 Default / Profile 8 或主人空间。
//   · owner / console:owner 路径与改前完全等价：走默认任务空间，不做房间鉴权与隔离校验。
//
// W133-A 安全加固（在 W133-B 之上补齐「隔离真的生效」与「全动作终态复检」）：
//   · 通道判定只认服务端验签后注入的 body.verifiedChannel === 'owner'；请求体自报的 body.channel
//     一律不可信（群友能构造请求体，等于自称主人），未验签/非 owner 全按房间规则处理。
//   · 隔离标记必须真正落到进程与空间上：roomProfileId → taskSpace(spaceId, { profileId })；
//     roomEgoServerName → `ego-browser --ego-server-name=<name> nodejs`。空间已存在但 profileId 与要求
//     不符 → ROOM_PROFILE_MISMATCH(409)，绝不静默复用主人 Default / Profile 8 里的登录态。
//   · checkFinalUrls 升级为 async：字符串校验（assertSafeUrl）之外，对每个 hostname 调 web-fetch.js 的
//     resolveAndCheck 做 DNS A/AAAA 校验，阻断 DNS rebinding 指向本机/内网；open/read/click/fill/
//     scroll/back 全部复检，fill/scroll/back 复检失败先关页面再报错。
//   · fill 前在页面内检测目标：存在 input[type=password] 或登录/支付敏感表单 → SENSITIVE_FORM(403)，
//     绝不把用户输入/凭据打进真实登录或支付页。
//   · 上传/下载永久禁用：动作面明确拒绝 upload/download 一类动作，也不引入 setInputFiles / 下载落盘。
//
// 站点插件扩展位（B站 / 小黑盒等后续接入）：registerBrowserHook 按 host 注册钩子；当前动作链
// 不强制调用任何钩子，POST /api/browser 既有契约（action/url/ref/text/dy）不变。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
// W133-A：终态 URL 的 DNS 层复检复用 safe-fetch 既有的 resolveAndCheck（单一真源，不另写一套私网判据）。
import { resolveAndCheck } from './web-fetch.js';

const MARKER = '__EGO__';
const DEFAULT_TASK_SPACE = 'vivian-qq';
// W133-B：外部房间任务空间前缀。房间之间、房间与主人空间互不共用会话/标签页状态。
const ROOM_SPACE_PREFIX = 'vivian-qq-room-';
const MAX_SAFE_KEY_LEN = 40;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_SCRIPT_STDOUT = 4 * 1024 * 1024; // 快照偶尔很大，留足余量但别让内存失控
const MAX_TEXT_CHARS = 4000;               // read 回给模型的正文上限
const MAX_ELEMENTS = 30;                   // read 回给模型的可交互元素上限
const MAX_FILL_CHARS = 2000;
// 快照正文短到这个长度就算「只吐了骨架」（雪球/东财/行情站常见：snapshot 只有几个导航词，
// 真正的数字表在 iframe/canvas/富客户端里）。这时 read 用 document.body.innerText 兜底。
const MIN_SNAPSHOT_CHARS = 120;
// 等待渲染稳定的预算：networkidle 只给 2.5 秒（站点有长轮询/心跳时永远 idle 不了），
// 再加 400ms 让首屏异步填充完成。取「温和」值，不把 open 拖成几十秒。
const RENDER_IDLE_MS = 2500;
const RENDER_SETTLE_MS = 400;
const LOCAL_UTC_OFFSET_MIN = 8 * 60;       // 馆内约定：时间戳一律按 UTC+8 表述
export class BrowserError extends Error {
  constructor(message, code = 'BROWSER_ERROR', status = 400) {
    super(message);
    this.name = 'BrowserError';
    this.code = code;
    this.status = status;
  }
}

// ── exe 发现 ────────────────────────────────────────────────────────────────

function versionParts(v) {
  return String(v).split(/[.\-_]/).map((n) => Number(n) || 0);
}

function compareVersion(a, b) {
  const pa = versionParts(a);
  const pb = versionParts(b);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

function applicationRoots() {
  const roots = [];
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
    if (!base) continue;
    roots.push(path.join(base, 'Citro Labs', 'ego lite', 'Application'));
    roots.push(path.join(base, 'ego lite', 'Application'));
  }
  // 少数机器会装在 LOCALAPPDATA\Citro Labs 下（非 Programs）；扫不到就跳过
  if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'Citro Labs', 'ego lite', 'Application'));
  return [...new Set(roots)];
}

/**
 * 找 ego-browser.exe：优先显式路径（config 的 socialV2.browser.exe / 环境变量），
 * 否则扫 `.../ego lite/Application/<版本>/ego-browser.exe` 取**最高版本**。
 * 不写死版本号 —— 升级后目录会变，写死等于下次升级就静默失效。
 *
 * @returns {{exe:string, version:string}|null}
 */
export function detectEgo(explicitPath) {
  const candidates = [];
  const explicit = String(explicitPath ?? process.env.EGO_BROWSER_EXE ?? '').trim();
  if (explicit) candidates.push(explicit);
  for (const root of applicationRoots()) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory() || !/^\d+(\.\d+)+/.test(ent.name)) continue;
      const exe = path.join(root, ent.name, 'ego-browser.exe');
      if (fs.existsSync(exe)) candidates.push(exe);
    }
  }
  const hits = [];
  for (const exe of candidates) {
    try {
      if (!fs.existsSync(exe)) continue;
      // 版本号取所在目录名（例如 .../Application/0.6.2.7/ego-browser.exe）
      const dirName = path.basename(path.dirname(exe));
      hits.push({ exe, version: /^\d+(\.\d+)+/.test(dirName) ? dirName : 'unknown' });
    } catch {}
  }
  if (!hits.length) return null;
  hits.sort((a, b) => compareVersion(b.version, a.version));
  return hits[0];
}

// ── 串行队列 ────────────────────────────────────────────────────────────────

// 给离线单测留注入点（任务 W-EGO-UPGRADE）：默认仍是真 spawn / 真 exe 探测。
let spawnFn = (...args) => spawn(...args);
let detectFn = (...args) => detectEgo(...args);
// W133-A：终态 DNS 复检的注入点（单测里换成同步 fake，绝不在测试时真查 DNS）。
let resolveFn = (...args) => resolveAndCheck(...args);

let queueTail = Promise.resolve();
function enqueue(fn) {
  const run = queueTail.then(fn, fn);
  // 队列本身不能因为某次失败而断掉
  queueTail = run.then(() => {}, () => {});
  return run;
}

// ── 进程调用 ────────────────────────────────────────────────────────────────

function tail(text, max = 4000) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(-max) : s;
}

/**
 * 解析脚本协议行：最后一行 `__EGO__{json}`。
 * ego-browser 把脚本的 console 输出写到 stderr（v0.6.2.7 实测），所以两个流都扫。
 * 解析失败返回 null —— 调用方据此判「没拿到结果」，绝不把日志当结果。
 */
function parseMarker(text) {
  if (!text) return null;
  const lines = String(text).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const idx = lines[i].indexOf(MARKER);
    if (idx < 0) continue;
    const raw = lines[i].slice(idx + MARKER.length).trim();
    if (!raw) continue;
    try { return JSON.parse(raw); } catch { return null; }
  }
  return null;
}

function killTree(pid) {
  if (!pid) return;
  // Windows 上 child.kill() 只杀 exe 本身，ego-browser 还会 spawn 子进程；
  // taskkill /T 才是整棵树。失败再退回 process.kill（由调用方兜底）。
  try {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  } catch {
    try { process.kill(pid); } catch {}
  }
}

/**
 * 跑一段 ego-browser Node 脚本（stdin 方式），返回进程结果 + 协议行解析结果。
 *
 * 返回值：
 *   { ok, code, ms, data, stdout, stderr, timedOut?, error? }
 *   · ok=true 仅当「进程正常退出」且「拿到了 __EGO__ 结果行」；
 *   · 超时会杀整个进程树，并等 close（最多再等 1.5 秒）后返回 timedOut:true。
 *
 * 所有调用串行执行（见 enqueue）：同一 taskSpace 并发操作会互相抢页面。
 */
export function runEgoScript(script, { timeoutMs = DEFAULT_TIMEOUT_MS, exe, egoServerName = '' } = {}) {
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  return enqueue(() => new Promise((resolve) => {
    const found = detectFn(exe);
    const startedAt = Date.now();
    if (!found) {
      resolve({ ok: false, code: 'NO_EXE', ms: 0, data: null, stdout: '', stderr: '', error: '没找到 ego-browser.exe（ego lite 可能没装）' });
      return;
    }
    let child;
    try {
      // W133-A：房间调用必须绑到独立的 ego server（该 server 用自己的独立干净 profile）。
      // 实测 CLI 不接受 --user-data-dir，所以隔离唯一的入口就是这个 server 名；放在子命令前
      // （`ego-browser --ego-server-name=X nodejs`）—— 这是程序级选项的标准位置。
      const serverName = String(egoServerName ?? '').trim();
      const argv = ['nodejs'];
      if (serverName) argv.unshift(`--ego-server-name=${serverName}`);
      child = spawnFn(found.exe, argv, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, code: 'SPAWN_ERROR', ms: Date.now() - startedAt, data: null, stdout: '', stderr: '', error: `启动 ego-browser 失败：${error?.message ?? error}` });
      return;
    }

    let stdout = '';
    let stderr = '';
    let finished = false;
    let timedOut = false;
    let timer = null;
    const finish = (payload) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve({
        ...payload,
        exe: found.exe,
        version: found.version,
        ms: Date.now() - startedAt,
        stdout: tail(stdout),
        stderr: tail(stderr)
      });
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (stdout.length < MAX_SCRIPT_STDOUT) stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length < MAX_SCRIPT_STDOUT) stderr += chunk; });
    child.stdin.on('error', () => {}); // 进程提前退出时写 stdin 会 EPIPE，忽略即可

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      // taskkill 之后 close 一般会来；万一不来，1.5 秒后强制收尾，绝不把桥挂住。
      setTimeout(() => finish({ ok: false, code: 'TIMEOUT', timedOut: true, data: null, error: `操作超时（${limit} 毫秒），已终止浏览器脚本` }), 1500);
    }, limit);

    child.on('error', (error) => {
      finish({ ok: false, code: 'SPAWN_ERROR', data: null, error: `启动 ego-browser 失败：${error?.message ?? error}` });
    });
    child.on('close', (code) => {
      // 超时分支已经 kill 了进程，close 会以非 0 退出码回来；不要把超时误报成「脚本失败」。
      if (finished) return;
      if (timedOut) {
        finish({ ok: false, code: 'TIMEOUT', timedOut: true, data: null, error: `操作超时（${limit} 毫秒），已终止浏览器脚本` });
        return;
      }
      const data = parseMarker(stderr) ?? parseMarker(stdout);
      if (!data) {
        finish({ ok: false, code: code ?? -1, data: null, error: '浏览器脚本没有返回结果（见 stderr）' });
        return;
      }
      finish({ ok: code === 0, code: code ?? -1, data });
    });

    child.stdin.end(script, 'utf8');
  }));
}

// ── 脚本片段 ────────────────────────────────────────────────────────────────

/** 统一的脚本开头：拿到我们的 taskSpace（含房间 profile 绑定），并挑一个可用的 Page（p1 优先）。 */
function pagePrelude(taskSpaceName, profileId = '') {
  return `
const __EGO_NAME = ${JSON.stringify(taskSpaceName)};
// W133-A：房间空间必须跑在指定的独立干净 profile 上；空串表示不强制（owner 路径行为不变）。
const __EGO_PROFILE = ${JSON.stringify(String(profileId ?? ''))};
const __emit = (obj) => console.log(${JSON.stringify(MARKER)} + JSON.stringify(obj));
// ego lite 0.6.3.x 的 taskSpace() 只接受空间 id，传名字会抛 "Session with given id not found."
// 旧版接受名字 —— 这里先按名字/id 解析出真实空间对象，找不到返回 null。
async function __resolveSpace(name) {
  try {
    const __spaces = await listTaskSpaces();
    return __spaces.find((s) => s.name === name || String(s.id) === String(name)) || null;
  } catch (__e) {
    return null;
  }
}
const __space = await __resolveSpace(__EGO_NAME);
if (__EGO_PROFILE && __space) {
  // 只对「已存在的空间」做一致性强校验：空间不存在时由下面的 taskSpace(name,{profileId}) 新建，
  // 新建走隔离 server 上的干净 profile，不需要拒绝（否则新房间的第一次调用永远 409）。
  // 已存在却拿不到 profileId 也算不符 —— fail-closed，宁可拒绝也不复用来路不明的空间。
  const __have = String((__space.profileId !== undefined ? __space.profileId : __space.profile) ?? "").trim();
  if (__have !== __EGO_PROFILE) {
    __emit({
      __egoErrorCode: "ROOM_PROFILE_MISMATCH",
      __egoError: "房间空间 " + __EGO_NAME + " 的 profileId=" + (__have || "∅") +
        " 与要求 " + __EGO_PROFILE + " 不一致，拒绝复用（绝不回落到 Default / Profile 8 的登录态）。"
    });
    throw new Error("ROOM_PROFILE_MISMATCH");
  }
}
const __ref = __space && __space.id !== undefined ? __space.id : __EGO_NAME;
const __task = (!__space && __EGO_PROFILE) ? await taskSpace(__ref, { profileId: __EGO_PROFILE }) : await taskSpace(__ref);
const __pages = await __task.pages();
let __page = __pages.find((p) => p.label === "p1") || __pages[0];
if (!__page) __page = await __task.newPage();
`;
}

/**
 * 把动作脚本包进 try/catch：脚本里抛的错（例如 ref 失效）也变成一条 `__EGO__` 结果，
 * 而不是只剩一句进程栈。这样模型拿到的是「Unknown ref: 999; take a new snapshot」
 * 这种可照着做的信息，而不是「脚本没有返回结果」。
 */
function actionScript(taskSpaceName, body, profileId = '') {
  return `${pagePrelude(taskSpaceName, profileId)}
try {
${body}
} catch (__err) {
  __emit({ __egoError: String((__err && __err.message) || __err) });
}
`;
}

/**
 * 统一解读进程结果：超时 / 脚本内异常 / 根本没结果，三种都翻成人话。
 * 失败一律抛 BrowserError（路由层据此给状态码），成功返回 data。
 */
function unwrapResult(res, { label = '浏览器操作', ref } = {}) {
  if (res.code === 'TIMEOUT' || res.timedOut) {
    throw new BrowserError(res.error || `操作超时（${label}）`, 'TIMEOUT', 504);
  }
  const egoError = res.data && typeof res.data === 'object' ? res.data.__egoError : '';
  if (egoError) {
    // W133-A：脚本内可以带结构化错误码（如 ROOM_PROFILE_MISMATCH），路由层据此给准确状态码。
    const egoCode = String((res.data && res.data.__egoErrorCode) || '').trim() || 'EGO_ACTION_FAILED';
    const status = egoCode === 'ROOM_PROFILE_MISMATCH' ? 409 : 502;
    const message = egoCode === 'EGO_ACTION_FAILED' && ref ? decorateRefError(egoError, ref) : String(egoError).slice(0, 500);
    throw new BrowserError(message, egoCode, status);
  }
  if (!res.ok || !res.data) {
    const code = res.code === 'NO_EXE' || res.code === 'SPAWN_ERROR' ? 'NO_EGO' : 'EGO_FAILED';
    throw new BrowserError(res.error || `${label}失败`, code, 502);
  }
  return res.data;
}

// ── 单个动作 ────────────────────────────────────────────────────────────────

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
// 内网主机名后缀：浏览器是「真浏览器」，能直连本机与局域网服务（控制台/路由器/NAS），
// 所以校验面必须和内网防护对齐，不能只拦协议。
const LOCAL_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan'];
const BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

/** 单标签主机名（`http://intranet`、`http://nas`）：没有点、也不是 IPv6 字面量。 */
function isSingleLabelHost(host) {
  return !host.includes('.') && !host.includes(':');
}

/** IPv4 字面量的私网/环回/链路本地/CGNAT 判定（按任务口径：10/8、127/8、172.16/12、192.168/16、169.254/16、198.18/15）。 */
function isPrivateIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])].map((n, i) => (i < 2 ? Number(m[i + 1]) : Number(m[i + 1])));
  const o1 = Number(m[1]), o2 = Number(m[2]);
  if ([o1, o2, Number(m[3]), Number(m[4])].some((o) => o > 255)) return true;  // 畸形写法一律拒
  if (o1 === 0 || o1 === 10 || o1 === 127) return true;
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
  if (o1 === 192 && o2 === 168) return true;
  if (o1 === 169 && o2 === 254) return true;
  if (o1 === 198 && (o2 === 18 || o2 === 19)) return true;             // 198.18/15（Fake-IP 常用段）
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true;                // 100.64/10 CGNAT
  return false;
}

/** IPv6 字面量（URL 里 hostname 带方括号）：环回 / ULA / 链路本地 / v4-mapped 私网。 */
function isPrivateIpv6(host) {
  const v6 = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!v6.includes(':')) return false;
  if (v6 === '::1' || v6 === '::') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(v6)) return true;                       // fc00::/7 ULA
  if (/^fe[89ab][0-9a-f]:/.test(v6)) return true;                       // fe80::/10 链路本地
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(v6);
  if (mapped) return isPrivateIpv4(mapped[1]);
  return false;
}

/**
 * 本机时间戳（UTC+8，精确到分钟 + 星期）。
 * 用于 read/搜索结果的「今天几号」上下文 —— 模型最容易错的就是相对日期。
 * 不依赖 Intl/本地时区：固定 +8 小时换算，跨机一致。
 */
export function localStamp(now = new Date()) {
  const shifted = new Date(now.getTime() + LOCAL_UTC_OFFSET_MIN * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const y = shifted.getUTCFullYear();
  const mo = pad(shifted.getUTCMonth() + 1);
  const d = pad(shifted.getUTCDate());
  const hh = pad(shifted.getUTCHours());
  const mi = pad(shifted.getUTCMinutes());
  const wk = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][shifted.getUTCDay()];
  return {
    stamp: `${y}-${mo}-${d} ${hh}:${mi} ${wk}`,
    iso: `${y}-${mo}-${d}T${hh}:${mi}:00+08:00`,
    timeZone: 'UTC+8'
  };
}

/**
 * open 的 URL 校验：只允许 http/https，且必须落在公网。
 * 明确拒绝 file: / javascript: / data: / about: / chrome: —— 防本地文件读取与注入；
 * 同时拒绝 URL 内嵌凭据、内网 IP 字面量、内网后缀（*.local / *.internal / *.lan …）、
 * 单标签主机名（intranet / nas / localhost 这类）。公网域名一律放行。
 */
export function assertSafeUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new BrowserError('open 需要 url', 'BAD_URL', 400);
  if (text.length > 2048) throw new BrowserError('网址太长（超过 2048 字符）', 'BAD_URL', 400);
  let parsed;
  try { parsed = new URL(text); } catch { throw new BrowserError(`网址格式不对：${text.slice(0, 120)}`, 'BAD_URL', 400); }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new BrowserError(`只允许打开 http:// 或 https:// 网址，不接受 ${parsed.protocol}`, 'BAD_URL', 400);
  }
  if (parsed.username || parsed.password) {
    throw new BrowserError('网址不能带用户名/密码（凭据不要写进 URL）', 'BAD_URL', 400);
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new BrowserError('网址缺少主机名', 'BAD_URL', 400);
  if (BLOCKED_HOSTS.has(host)) throw new BrowserError(`不允许打开本机地址：${host}`, 'BAD_URL', 400);
  if (LOCAL_HOST_SUFFIXES.some((suf) => host.endsWith(suf))) {
    throw new BrowserError(`不允许打开内网主机名：${host}`, 'BAD_URL', 400);
  }
  if (isSingleLabelHost(host)) throw new BrowserError(`不允许打开单标签内网主机名：${host}`, 'BAD_URL', 400);
  if (isPrivateIpv4(host) || isPrivateIpv6(host)) {
    throw new BrowserError(`不允许打开内网/本机 IP：${host}`, 'BAD_URL', 400);
  }
  return parsed.toString();
}

// ── W133-B：房间身份归一化 / 通道分类 / 隔离闸门 ────────────────────────────────

/**
 * 房间 key → 任务空间 safeKey：只保留 [a-z0-9-]，其余字符折叠成单个 '-'，去掉首尾 '-'。
 * 不含路径分隔符（/ \ : 等），长度受限；归一化后若原始信息超出预算，补一段确定性短哈希
 * 后缀，避免两个不同房间在截断后撞名。空归一化结果直接抛错（fail-closed）。
 */
export function normalizeRoomSafeKey(raw) {
  const text = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!text) {
    throw new BrowserError('房间标识无法归一化（缺少可安全用于空间名的字符）', 'BAD_ROOM_KEY', 400);
  }
  if (text.length <= MAX_SAFE_KEY_LEN) return text;
  // 截断后追加短哈希，保证 group:111… 与 group:111…2 在同名前缀下仍可区分。
  let hash = 0;
  const source = String(raw ?? '');
  for (let i = 0; i < source.length; i += 1) hash = (hash * 31 + source.charCodeAt(i)) >>> 0;
  return `${text.slice(0, MAX_SAFE_KEY_LEN - 7)}-${hash.toString(36).slice(0, 6)}`;
}

/** 派生房间专用任务空间名：vivian-qq-room-<safeKey>。 */
export function roomSpaceName(key) {
  return ROOM_SPACE_PREFIX + normalizeRoomSafeKey(key);
}

/**
 * 通道分类：owner / room（W133-A 起只认服务端验签结果）。
 *   · body.verifiedChannel === 'owner'（桥接服务端验签后注入）→ owner；
 *   · 显式 options.ownerKey 命中，或 key === 'console:owner' → owner（这两个都是服务端侧口径，不是请求体自报）；
 *   · 其余带 key 的会话 → room；无 key 沿用改前默认（主人 status 路径）。
 * 请求体里的 body.channel 一律忽略 —— 群友能自己构造请求体，自称 owner 等于绕过全部隔离。
 */
function classifyChannel(body, options) {
  const rawKey = String(body?.key ?? '').trim();
  if (String(body?.verifiedChannel ?? '').trim() === 'owner') return 'owner';
  const ownerKey = String(options?.ownerKey ?? '').trim();
  if (rawKey === 'console:owner' || (ownerKey && rawKey === ownerKey)) return 'owner';
  return rawKey ? 'room' : 'owner';
}

/** 主人浏览器的那两个 profile：房间隔离若把目标指到它们，等于没隔离（fail-closed 拒绝）。 */
const OWNER_PROFILE_NAMES = new Set(['default', 'profile 8']);

/**
 * 读隔离配置：显式 options 优先，其次环境变量（bridge.js 只转发白名单字段，
 * 所以生产上隔离配置实际由 EGO_ROOM_PROFILE_ID / EGO_ROOM_SERVER_NAME / EGO_ROOM_SANDBOX_DIR 提供）。
 */
function readIsolationConfig(options) {
  const pick = (key, envKey) => String(options?.[key] ?? process.env[envKey] ?? '').trim();
  return {
    profileId: pick('roomProfileId', 'EGO_ROOM_PROFILE_ID'),
    egoServerName: pick('roomEgoServerName', 'EGO_ROOM_SERVER_NAME'),
    sandboxDir: pick('roomSandboxDir', 'EGO_ROOM_SANDBOX_DIR')
  };
}

/** 房间隔离标记：显式配置（config 转发或环境变量）才算已隔离；缺任一标记即未隔离。 */
function hasRoomIsolation(options) {
  const iso = readIsolationConfig(options);
  return Boolean(iso.profileId || iso.egoServerName || iso.sandboxDir);
}

/**
 * 解析本次动作要用的任务空间（含必须真正生效的隔离绑定）。
 * owner 通道：{ taskSpace: options.taskSpace || vivian-qq, profileId:'', egoServerName:'' }，与改前等价；
 * room 通道：必须已隔离，否则抛 ROOM_NOT_ISOLATED（403），绝不回落到默认/主人空间；
 *            隔离若指向主人 profile（Default / Profile 8）同样按未隔离拒绝；
 *            已隔离则用派生的 vivian-qq-room-<safeKey>，并把 profileId / egoServerName 一并带出去，
 *            由 runAction 真正落到 taskSpace(spaceId, { profileId }) 与 --ego-server-name。
 */
function resolveTaskSpace(body, options) {
  const channel = classifyChannel(body, options);
  if (channel === 'owner') {
    return { channel, taskSpace: String(options?.taskSpace || DEFAULT_TASK_SPACE), profileId: '', egoServerName: '' };
  }
  const iso = readIsolationConfig(options);
  if (!iso.profileId && !iso.egoServerName && !iso.sandboxDir) {
    throw new BrowserError(
      '房间浏览器未配置隔离（缺 roomProfileId / roomEgoServerName / roomSandboxDir），已按 fail-closed 拒绝；不会回落到主人或默认 profile。',
      'ROOM_NOT_ISOLATED',
      403
    );
  }
  if (iso.profileId && OWNER_PROFILE_NAMES.has(iso.profileId.toLowerCase())) {
    throw new BrowserError(
      `房间隔离 profile 指向主人浏览器 profile（${iso.profileId}），等于没有隔离，已按 fail-closed 拒绝。`,
      'ROOM_NOT_ISOLATED',
      403
    );
  }
  return {
    channel,
    taskSpace: roomSpaceName(String(body?.key ?? '')),
    profileId: iso.profileId,
    egoServerName: iso.egoServerName
  };
}

/**
 * 最终 URL 复检（单一真源，禁止在各动作里另写一套规则）。
 * 导航 / 点击 / 后退 / 填写 / 滚动 / read 完成后，对当前页与弹出新页的最终地址统一过
 * assertSafeUrl；任一不安全即抛 UNSAFE_REDIRECT（403）。空地址跳过（由各动作自己判空）。
 */
function unsafeRedirectError(text, label, detail) {
  return new BrowserError(
    `检测到不安全的最终地址（${label}）：${String(text ?? '').slice(0, 120)} — ${detail}`,
    'UNSAFE_REDIRECT',
    403
  );
}

/**
 * 本机（以及任何装了 TUN fake-IP 代理的机器）的真实情况：**全部公网域名**都被解析到
 * 198.18.0.0/15（实测 xueqiu / baidu / example 全是 198.18.0.11x，Clash 一类 TUN 的假地址空间）。
 * 这一段不是「域名指向了内网主机」，而是本机代理自己的假 IP —— 照搬内网判据会让浏览器
 * 一个公网站都打不开（既有回归用例实测 3 条直接挂）。
 * 所以只对「来自域名解析、且落在 198.18/15」这一种情况放行：
 *   · IP 字面量（http://198.18.0.1:9090 打代理控制口这类写法）仍由 assertSafeUrl 在字符串层拦掉；
 *   · 192.168 / 10 / 127 等真实内网段永远不放行。
 */
const FAKE_IP_SEGMENT = /^198\.(?:18|19)\./;

function isFakeIpDeny(reason) {
  const match = /\((\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\)/.exec(String(reason ?? ''));
  return Boolean(match && FAKE_IP_SEGMENT.test(match[1]));
}

/**
 * 最终 URL 复检（单一真源，禁止在各动作里另写一套规则）。
 * 导航 / 点击 / 后退 / 填写 / 滚动 / read 完成后，对当前页与弹出新页的最终地址统一过两道：
 *   ① assertSafeUrl 字符串校验（协议 / 凭据 / 内网字面量 / 内网后缀 / 单标签主机名）；
 *   ② DNS 层校验（复用 web-fetch.js 的 resolveAndCheck），所有 A/AAAA 全部要落在公网 ——
 *      这是唯一能挡住 DNS rebinding 的闸（域名先解析到公网再翻回 127.0.0.1 的玩法）。
 * 任一不安全即抛 UNSAFE_REDIRECT（403）。空地址跳过（由各动作自己判空）。
 * W133-A 起改为 async（DNS 是异步的），所有调用点必须 await。
 */
export async function checkFinalUrls(urls, label = '页面') {
  for (const raw of urls ?? []) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    let safe;
    try {
      safe = assertSafeUrl(text);
    } catch (err) {
      throw unsafeRedirectError(text, label, err?.message ?? err);
    }
    let host = '';
    try { host = new URL(safe).hostname; } catch { host = ''; }
    if (!host) continue;
    let denied = null;
    try {
      // allowLoopback=false：浏览器能直连本机控制台/路由器，「本机」在这里同样是禁区。
      denied = await resolveFn(host, false, AbortSignal.timeout(5000));
    } catch (err) {
      // 解析失败按拒绝处理（fail-closed）：真浏览器此时也打不开这一页。
      denied = `域名解析失败: ${err?.message ?? err}`;
    }
    if (denied && !isFakeIpDeny(denied)) throw unsafeRedirectError(text, label, denied);
  }
}

/**
 * 终态复检失败后的收尾：先把当前页面关掉，再抛原始错误。
 * 理由：复检失败的页面可能已经落在内网（或被 DNS rebinding 带去本机），
 * 留在空间里等着下一次动作就等于留着一条已经建立的通道。
 * 关页失败不覆盖原始报错。
 */
async function closePageAfterUnsafe(ctx) {
  try {
    await runEgoScript(actionScript(ctx.taskSpace, 'await __page.close();\n__emit({ closed: true });', ctx.profileId), {
      timeoutMs: 15000,
      exe: ctx.exe,
      egoServerName: ctx.egoServerName
    });
  } catch {
    /* 关页只是收尾；失败不影响原始拒绝结论 */
  }
}

/**
 * 房间沙箱路径 containment 校验。后续文件/下载落盘能力唯一允许的写盘口径：
 *   · 拒绝绝对路径；拒绝含 `..` 的片段；解析后必须位于沙箱根之内。
 * 当前动作集尚未开放文件写盘，此函数为先置护栏，供后续插件/下载能力复用。
 */
export function resolveRoomSandboxPath(baseDir, userPath) {
  const base = path.resolve(String(baseDir ?? ''));
  const raw = String(userPath ?? '');
  if (!raw) throw new BrowserError('缺少文件路径', 'BAD_PATH', 400);
  if (path.isAbsolute(raw)) throw new BrowserError('禁止使用绝对路径', 'BAD_PATH', 400);
  if (raw.split(/[\\/]/).includes('..')) throw new BrowserError('禁止路径穿越（..）', 'BAD_PATH', 400);
  const resolved = path.resolve(base, raw);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new BrowserError('路径越出房间沙箱目录', 'BAD_PATH', 400);
  }
  return resolved;
}

// ── 站点插件扩展位（B站 / 小黑盒等后续接入，当前动作链不强制调用）────────────────

const siteHooks = [];

/**
 * 注册站点钩子：`{ match(host, url) => boolean, onOpen?, onAction? }`。
 * 后续站点专用插件（如 B站列表/字幕、小黑盒价格）在此挂接；不改变 POST /api/browser 契约。
 */
export function registerBrowserHook(hook) {
  if (hook && typeof hook.match === 'function') siteHooks.push(hook);
}

/** 按最终 URL 匹配已注册钩子；URL 非法时返回空数组（不抛断主流程）。 */
export function matchSiteHooks(url) {
  let host = '';
  try { host = new URL(String(url ?? '')).hostname; } catch { return []; }
  return siteHooks.filter((h) => {
    try { return h.match(host, String(url ?? '')); } catch { return false; }
  });
}

function assertRef(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 100000) throw new BrowserError('ref 必须是 read 返回的正整数编号', 'BAD_REF', 400);
  return n;
}

const ACTION_TIMEOUTS = {
  status: 15000,
  open: 40000,
  read: 35000,
  click: 35000,
  fill: 35000,
  scroll: 25000,
  back: 30000,
  close: 25000
};

/**
 * 底层动作执行（不含鉴权/审计，由 handleBrowserRequest 统一包）。
 * 返回 `{ ok:true, ... }`；失败抛 BrowserError。
 */
async function runAction(action, payload, options) {
  // W133-A：任务空间 + 隔离绑定由通道分类 / 隔离闸门统一解析
  // （owner 等价改前；room 未隔离直接抛错；已隔离则带出必须落到进程与空间上的 profile / server）。
  const space = resolveTaskSpace(payload, options);
  const taskSpaceName = space.taskSpace;
  const profileId = space.profileId;
  const egoServerName = space.egoServerName;
  const exe = options.exe;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : (ACTION_TIMEOUTS[action] ?? DEFAULT_TIMEOUT_MS);
  const maxChars = Math.min(8000, Math.max(500, Number(options.maxTextChars) || MAX_TEXT_CHARS));
  const maxElements = Math.min(80, Math.max(1, Number(options.maxElements) || MAX_ELEMENTS));
  // 唯一出进程口：房间动作自动带上 --ego-server-name（独立 server + 独立干净 profile）。
  const run = (script, timeout = timeoutMs) => runEgoScript(script, { timeoutMs: timeout, exe, egoServerName });
  const check = (urls, label) => checkFinalUrls(urls, label);

  if (action === 'status') {
    const script = `
let __out = { taskSpace: ${JSON.stringify(taskSpaceName)}, spaceId: null, url: "", title: "", spaces: 0 };
try {
  const __spaces = await listTaskSpaces();
  __out.spaces = __spaces.length;
  const __own = __spaces.find((s) => s.name === ${JSON.stringify(taskSpaceName)});
  if (__own) {
    __out.spaceId = __own.id;
    try {
      const __t = await taskSpace(__own.id);
      const __ps = await __t.pages();
      if (__ps[0]) { __out.url = await __ps[0].url(); __out.title = await __ps[0].title(); }
    } catch {}
  }
} catch (__err) {
  __out.__egoError = String((__err && __err.message) || __err);
}
console.log(${JSON.stringify(MARKER)} + JSON.stringify(__out));
`;
    const res = await run(script);
    const data = unwrapResult(res, { label: '浏览器状态查询' });
    return { ok: true, action, ...data, exe: res.exe, version: res.version };
  }

  if (action === 'open') {
    const url = assertSafeUrl(payload.url);
    // goto 之后不马上返回：财经/资讯站的数字表与列表是异步填的，只等 load 会拿到「加载骨架」。
    // 这里多等 2.5s 的 networkidle（站点带长轮询时必然 idle 不了，所以必须 catch 掉再往下走），
    // 再加 400ms 让首屏异步填充完成 —— 温和预算，不把 open 拖成几十秒。
    const script = actionScript(taskSpaceName, `
await __page.goto(${JSON.stringify(url)}, { timeout: 30000 });
await __page.waitForLoadState("networkidle", { timeout: ${RENDER_IDLE_MS} }).catch(() => {});
await __page.waitForTimeout(${RENDER_SETTLE_MS});
// 雪球/东财这类站会在导航中把旧 page 换掉（ego 里表现为 "page pN was closed"），
// 取 url/title 失败时重新挑一次页面，避免「其实已经打开」被报成失败。
async function __relookupPage() {
  try {
    const __ps2 = await __task.pages();
    const __cand = __ps2.find((q) => q && q.label === "p1") || __ps2.find((q) => q);
    if (__cand) { __page = __cand; return true; }
  } catch (__e2) {}
  return false;
}
let __url = "";
let __title = "";
try { __url = await __page.url(); __title = await __page.title(); } catch (__e) {}
if (!__url) {
  if (await __relookupPage()) {
    try { __url = await __page.url(); __title = await __page.title(); } catch (__e3) {}
  }
}
__emit({ url: __url, title: __title, settled: true });`, profileId);
    const data = unwrapResult(await run(script), { label: '打开网页' });
    await check([data.url], 'open');
    return { ok: true, action, url: data.url, title: data.title, settled: true };
  }

  if (action === 'read') {
    // 双取：语义快照（带 ref 的可交互元素）＋ 可见正文（document.body.innerText）。
    // 雪球/东财/行情类的数字表、canvas 与富客户端在 snapshot 里常常只剩几个导航词，
    // 真正能读的正文在 innerText 里 —— 两个都取回来，交给 assembleReadText 决定谁当正文。
    const script = actionScript(taskSpaceName, `
const __url = await __page.url();
if (String(__url).startsWith("chrome-error://")) {
  __emit({ url: __url, title: "", text: "", bodyText: "", error: "这一页没加载出来（浏览器停在了错误页）" });
} else {
  const __snap = await __page.snapshot();
  let __bodyText = "";
  try {
    __bodyText = await __page.evaluate(() => {
      const __b = document.body;
      return String((__b && (__b.innerText || __b.textContent)) || "");
    });
  } catch (__e1) {}
  let __meta = {};
  try {
    __meta = await __page.evaluate(() => ({
      lang: String((document.documentElement && document.documentElement.lang) || ""),
      readyState: String(document.readyState || "")
    }));
  } catch (__e2) {}
  __emit({ url: __url, title: await __page.title(), text: String(__snap || ""), bodyText: __bodyText, meta: __meta });
}`, profileId);
    const data = unwrapResult(await run(script), { label: '读取页面' });
    await check([data.url], 'read');
    const snapText = stripSnapshotHeader(String(data.text ?? ''));
    const bodyText = normalizeVisibleText(data.bodyText);
    const assembled = assembleReadText({ snapshotText: snapText, bodyText, maxChars });
    const all = extractElements(snapText);
    return {
      ok: true,
      action,
      url: data.url,
      title: data.title,
      error: data.error || undefined,
      text: assembled.text.slice(0, maxChars),
      chars: assembled.text.length,
      truncated: assembled.text.length > maxChars,
      textSource: assembled.textSource,
      bodyChars: bodyText.length,
      pageMeta: pickPageMeta(data.meta),
      viewedAt: localStamp().stamp,
      elements: all.slice(0, maxElements),
      elementCount: all.length
    };
  }
  if (action === 'click') {
    const ref = assertRef(payload.ref);
    const script = actionScript(taskSpaceName, `
await __page.click(${JSON.stringify(`ref=${ref}`)}, { label: "click ref ${ref}" });
await __page.waitForLoadState("load", { timeout: 8000 }).catch(() => {});
// 点击可能打开新标签页：收集空间内全部页面的最终地址，交桥侧统一复检（含 popup 新页）。
const __allUrls = [];
try {
  for (const __p of await __task.pages()) {
    try { const __u = await __p.url(); if (__u) __allUrls.push(__u); } catch (__e4) {}
  }
} catch (__e5) {}
__emit({ url: await __page.url(), title: await __page.title(), allUrls: __allUrls });`, profileId);
    const data = unwrapResult(await run(script), { label: '点击', ref });
    await check([data.url, ...(Array.isArray(data.allUrls) ? data.allUrls : [])], 'click');
    return { ok: true, action, ref, url: data.url, title: data.title };
  }

  if (action === 'fill') {
    const ref = assertRef(payload.ref);
    const text = String(payload.text ?? '');
    if (!text) throw new BrowserError('fill 需要 text（要填的内容）', 'BAD_TEXT', 400);
    if (text.length > MAX_FILL_CHARS) throw new BrowserError(`fill 内容太长（上限 ${MAX_FILL_CHARS} 字）`, 'BAD_TEXT', 400);
    // W133-A 敏感目标检测：这一页只要有密码框或登录/支付表单，就绝不往里填 ——
    // 群友可以借 fill 把凭据/银行卡打进真实登录页，这是能挡住的那道闸（在页面里判，桥侧不猜 ref 是什么元素）。
    const script = actionScript(taskSpaceName, `
const __sensitive = await __page.evaluate(() => {
  if (document.querySelector('input[type="password"], input[autocomplete="current-password"], input[autocomplete="new-password"]')) {
    return "页面存在密码输入框（input[type=password]）";
  }
  const __formRe = /login|signin|sign-in|log-in|passwd|password|auth|pay|payment|paypal|checkout|billing|cvv|card/i;
  for (const __f of Array.from(document.querySelectorAll("form"))) {
    const __mark = [__f.id, __f.name, __f.className, __f.getAttribute("action")].filter(Boolean).join(" ");
    if (__mark && __formRe.test(__mark)) return "页面存在登录/支付敏感表单：" + __mark.slice(0, 80);
  }
  const __inputRe = /passwd|password|cvv|cardnumber|card-number|card_number/i;
  for (const __i of Array.from(document.querySelectorAll("input, textarea"))) {
    const __mark = [__i.name, __i.id, __i.type, __i.autocomplete].filter(Boolean).join(" ");
    if (__mark && __inputRe.test(__mark)) return "页面存在敏感输入项：" + __mark.slice(0, 80);
  }
  return "";
});
if (__sensitive) {
  __emit({ url: await __page.url(), sensitive: __sensitive, chars: 0 });
} else {
  await __page.fill(${JSON.stringify(`ref=${ref}`)}, ${JSON.stringify(text)});
  __emit({ url: await __page.url(), chars: ${JSON.stringify(text.length)} });
}`, profileId);
    const data = unwrapResult(await run(script), { label: '填写', ref });
    if (data.sensitive) {
      throw new BrowserError(`拒绝在敏感表单上填写：${data.sensitive}`, 'SENSITIVE_FORM', 403);
    }
    // 全动作终态复检：fill 本身不导航，但页面可能已经被站点跳去内网；失败先关页再报错。
    try {
      await check([data.url], 'fill');
    } catch (err) {
      await closePageAfterUnsafe({ taskSpace: taskSpaceName, profileId, exe, egoServerName });
      throw err;
    }
    return { ok: true, action, ref, chars: text.length, url: data.url };
  }

  if (action === 'scroll') {
    const raw = Number(payload.dy);
    const dy = Number.isFinite(raw) ? Math.round(Math.max(-20000, Math.min(20000, raw || 800))) : 800;
    const script = actionScript(taskSpaceName, `
const __y = await __page.evaluate((dy) => { window.scrollBy(0, dy); return window.scrollY; }, ${JSON.stringify(dy)});
__emit({ url: await __page.url(), dy: ${JSON.stringify(dy)}, scrollY: __y });`, profileId);
    const data = unwrapResult(await run(script), { label: '滚动' });
    // 全动作终态复检（W133-A）：滚动可能触发懒加载跳到别的域，复检失败先关页再报错。
    try {
      await check([data.url], 'scroll');
    } catch (err) {
      await closePageAfterUnsafe({ taskSpace: taskSpaceName, profileId, exe, egoServerName });
      throw err;
    }
    return { ok: true, action, dy, scrollY: data.scrollY, url: data.url };
  }

  if (action === 'back') {
    const script = actionScript(taskSpaceName, `
await __page.evaluate(() => { history.back(); });
await __page.waitForTimeout(300);
await __page.waitForLoadState("load", { timeout: 8000 }).catch(() => {});
__emit({ url: await __page.url(), title: await __page.title() });`, profileId);
    const data = unwrapResult(await run(script), { label: '后退' });
    // 全动作终态复检（W133-A）：history.back 是最容易回到「先公网后内网」那一页的路径。
    try {
      await check([data.url], 'back');
    } catch (err) {
      await closePageAfterUnsafe({ taskSpace: taskSpaceName, profileId, exe, egoServerName });
      throw err;
    }
    return { ok: true, action, url: data.url, title: data.title };
  }

  if (action === 'close') {
    const script = actionScript(taskSpaceName, `
await __page.close();
const __left = (await __task.pages()).length;
__emit({ closed: true, left: __left });`, profileId);
    const data = unwrapResult(await run(script), { label: '关闭页面' });
    return { ok: true, action, left: data.left };
  }

  throw new BrowserError(`未知动作：${action}`, 'BAD_ACTION', 400);
}


/**
 * 规整 innerText：折叠行尾与空白、压掉连续空行。
 * 页面正文常带 \r\n、NBSP、全角空格与成串空行，原样回给模型只是浪费 token。
 */
function normalizeVisibleText(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\u00a0\u3000]/g, ' ')
    .replace(/[ ]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** innerText 只回两份有用的版面元信息，别把整个 head 塞给模型。 */
function pickPageMeta(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const out = {};
  if (raw.lang) out.lang = String(raw.lang).slice(0, 20);
  if (raw.readyState) out.readyState = String(raw.readyState).slice(0, 20);
  return Object.keys(out).length ? out : undefined;
}

/**
 * 决定 read 回给模型的正文（任务书 #1 的 innerText 兜底判据）：
 *   ① 快照够长（>= MIN_SNAPSHOT_CHARS）→ 以快照为准；只有 body 是**另一份**正文时才追加
 *      「可见正文」段（正文前半段与快照重合就跳过，避免同一段话回两遍）；
 *   ② 快照太短（骨架页 / 纯数字表 / canvas / 富客户端）而 body 有字 → 直接拿 body 当正文
 *      （textSource=innerText）—— 这就是「不再回『没有可读文字』」的那条；
 *   ③ 两边都没字 → 原样返回（调用方仍拿到 ok:true + 空 text，错误语义不变）。
 */
function assembleReadText({ snapshotText, bodyText, maxChars }) {
  const snap = String(snapshotText ?? '');
  const body = String(bodyText ?? '');
  const budget = Math.max(200, Number(maxChars) || MAX_TEXT_CHARS);
  const overlap = !!body && !!snap && snap.includes(body.slice(0, 80));
  if (snap.length >= MIN_SNAPSHOT_CHARS) {
    if (!body || overlap) return { text: snap, textSource: 'snapshot' };
    const room = budget - snap.length - 40;
    if (room < 80) return { text: snap, textSource: 'snapshot' };
    return { text: snap + '\n\n— 可见正文（document.body.innerText）—\n' + body.slice(0, room), textSource: 'snapshot+innerText' };
  }
  if (body) return { text: body, textSource: 'innerText' };
  return { text: snap, textSource: 'snapshot' };
}

/** 仅供离线单测注入假进程 / 假 exe 探测；生产路径永不调用（默认仍是真 spawn / 真探测）。 */
function setSpawn(fn) { spawnFn = typeof fn === 'function' ? fn : (...a) => spawn(...a); }
function setDetectEgo(fn) { detectFn = typeof fn === 'function' ? fn : (...a) => detectEgo(...a); }
/** 仅供离线单测注入假 DNS 解析；默认仍走 web-fetch.js 的 resolveAndCheck（绝不真查 DNS）。 */
function setResolveAndCheck(fn) { resolveFn = typeof fn === 'function' ? fn : (...a) => resolveAndCheck(...a); }

/**
 * 去掉 ego 快照的首行页签摘要（`[p1 "标题" | space "名字"(3): 1 managed …]`）。
 * 那一行对模型只有噪音：页签信息在 status 里，正文从 root 开始更省 token。
 */
function stripSnapshotHeader(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.length && /^\[p\d+ /.test(lines[0])) lines.shift();
  return lines.join('\n').replace(/^\n+/, '').replace(/\s+$/, '');
}

function decorateRefError(message, ref) {
  const raw = String(message ?? '');
  // 快照/页面变化后旧 ref 会失效：把技术错误翻成她能照着做的一句话。
  if (/ref|locator|selector|not found|no element|stale/i.test(raw)) {
    return `没有找到编号 #${ref} 的元素（页面可能变了）。先 read 重新拿一遍编号再操作。原始错误：${raw.slice(0, 300)}`;
  }
  return raw || `点击/填写 #${ref} 失败`;
}

// ── 快照解析：从 ego 的语义快照里取「带 ref 的可交互元素」──────────────────
//
// ego 的 snapshot 长这样（缩进表示层级）：
//   anchor [ref=2, loc=href:/second.html, url=...]
//     text "去第二页"
//   textbox [ref=3, loc=css:input[name="name"]]
//     text "your name"
//
// 所以不需要自己造 ref 体系 —— 直接用 ego 的 ref（跨进程有效，实测）。
// 只要页面变了就重新 read（每次 read 都是新快照，天然不会用旧编号）。
export function extractElements(snapshotText) {
  const lines = String(snapshotText ?? '').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^(\s*)(\S+)\s+\[ref=(\d+)([^\]]*)\]/);
    if (!m) continue;
    const indent = m[1].length;
    let name = '';
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next.trim()) continue;
      const nextIndent = (next.match(/^\s*/) ?? [''])[0].length;
      if (nextIndent <= indent) break;
      const textMatch = next.match(/^\s*text\s+"(.*)"\s*$/);
      if (textMatch) name = textMatch[1];
      break;
    }
    out.push({
      ref: Number(m[3]),
      role: m[2],
      name: name.slice(0, 80),
      disabled: /\bdisabled\b/.test(m[4] || '')
    });
  }
  return out;
}

// ── 对外入口（桥接路由调用）─────────────────────────────────────────────────

/**
 * 桥接 `/api/browser` 的业务分发。
 *
 * 入参：`body = { action, url?, ref?, text?, dy? }`；
 *       `options = { taskSpace?, exe?, timeoutMs?, maxTextChars?, maxElements? }`（来自 config）。
 *
 * 返回：`{ ok:true, ... }` 或 `{ ok:false, error, code, status }`。
 * **不抛异常** —— 路由层只管 sendJson，错误统一在这里翻成人话。
 */
export async function handleBrowserRequest(body, options = {}) {
  const action = String(body?.action ?? '').trim().toLowerCase();
  const allowed = ['status', 'open', 'read', 'click', 'fill', 'scroll', 'back', 'close'];
  const startedAt = Date.now();
  // W133-A：上传/下载能力在本模块永久禁用 —— 动作面直接拒，不给「先传文件/先下载再提交」留口子。
  const forbidden = ['upload', 'download', 'setinputfiles', 'filechooser', 'saveas'];
  if (forbidden.includes(action)) {
    return { ok: false, error: '文件上传/下载能力在本模块永久禁用（W133-A 交互门控）', code: 'ACTION_FORBIDDEN', status: 403 };
  }
  if (!allowed.includes(action)) {
    return { ok: false, error: `action 必须是 ${allowed.join(' / ')} 之一`, code: 'BAD_ACTION', status: 400 };
  }
  try {
    const result = await runAction(action, body ?? {}, options);
    auditLog(action, { url: result.url, ref: result.ref, chars: result.chars, ms: Date.now() - startedAt });
    return result;
  } catch (error) {
    const status = error instanceof BrowserError ? error.status : 500;
    const code = error instanceof BrowserError ? error.code : 'BROWSER_ERROR';
    auditLog(action, { url: body?.url, ref: body?.ref, error: String(error?.message ?? error), ms: Date.now() - startedAt });
    return { ok: false, error: String(error?.message ?? error), code, status };
  }
}

/**
 * 审计日志：每次动作一行。走 console.error ⇒ 进桥接的 stderr（宿主日志）。
 * 不打印 text 内容（可能含隐私），只打长度。
 */
function auditLog(action, extra = {}) {
  const parts = [`action=${action}`];
  if (extra.url) parts.push(`url=${String(extra.url).slice(0, 200)}`);
  if (extra.ref !== undefined) parts.push(`ref=${extra.ref}`);
  if (extra.chars !== undefined) parts.push(`chars=${extra.chars}`);
  if (extra.error) parts.push(`error=${String(extra.error).replace(/\s+/g, ' ').slice(0, 200)}`);
  if (extra.ms !== undefined) parts.push(`ms=${extra.ms}`);
  console.error(`[ego] ${parts.join(' ')}`);
}

/** 给 MCP / 运维用的轻量状态（不做鉴权，只回答「装没装、能不能连上」）。 */
export async function status(options = {}) {
  return handleBrowserRequest({ action: 'status' }, options);
}

export const __test__ = {
  parseMarker, compareVersion, extractElements, assertSafeUrl, localStamp, normalizeVisibleText, assembleReadText,
  setSpawn, setDetectEgo, setResolveAndCheck,
  // W133-A：隔离解析的内部函数暴露给单测做断言（不改变生产行为）。
  classifyChannel, readIsolationConfig, hasRoomIsolation, resolveTaskSpace, roomSpaceName, normalizeRoomSafeKey,
  pagePrelude, actionScript, checkFinalUrls
};
