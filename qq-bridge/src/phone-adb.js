// 手机能力（MuMu 12 / Android）——**她动手机的唯一一条腿**。
//
// 设计取向与 action-gate.js 同源：能力要能用，但**判据必须写在代码里**，不靠提示词。
// 这个模块对外只暴露「语义动作」（点第几个元素 / 返回 / 打字 / 开某个 App），
// 刻意**不暴露任意坐标**：外部只能给 index，坐标由本模块从自己缓存的 dump 里算。
//
// 四条硬约束（都在下面的函数里逐条落地，注释标了「约束 N」）：
//   1. tapIndex 只接受 **60 秒内**自己 dump 出来的 index；index → bounds → 中心点，
//      全程不接受调用方传入 x/y。屏幕变了就要求她重新 dump（宁可多看一眼，不要点错）。
//   2. openApp 只允许 socialV2.phone.appWhitelist 里的包名。
//   3. typeText 只写进**当前焦点且可编辑**的控件，过滤 shell 元字符，长度 ≤ 200。
//   4. 没有 shell：所有 adb 调用都是 argv 数组直传（execFile），永不拼 `sh -c`、
//      永不用字符串拼命令 —— 这里不存在可以被注入的解析器。
//
// 2026-10-25 提速改造（模型往返次数才是瓶颈，adb 只占 5 秒/轮）：
//   · tap / back / home / openApp 成功后**顺带**回一份 `after` 摘要（前台 + 元素数 + 前 8 条，
//     **没有坐标**），省掉「点完再 dump 一次」那一整轮推理；但全量缓存照样作废，
//     要继续操作必须重新 phone_dump（约束 1 不变）。
//   · 这份内部 dump **不占看屏配额**（配额在 bridge.js，只对 screenshot/dump 扣）。
//   · 截图超过体积上限**先压缩**（ffmpeg 降尺寸 + 转 JPEG），压不动才只回摘要、不传图（见 screenshot()）。
//
// 2026-10-25 二次改造（真机实测打回）：原来「超体积就跳过」在**网页类应用**上是灾难 ——
// 夸克这种 WebView 应用，uiautomator 只给出 16 个工具栏元素（后退/多窗口/语音/菜单），
// 网页正文一个都不在无障碍树里。于是 dump 看不见正文、截图又被体积闸拦掉，她等于瞎的。
// 所以：体积闸改成「压缩闸」（PNG → 降采样 → JPEG，逐级压到上限以内），
// 并且 dump 在「元素少 + 前台是浏览器类包名」时补一句「要看正文请用截图」——
// 反过来劝她优先 dump 的那句旧提示，对 WebView 是**错的**，已改写。
//
// 另外：模拟器没起时**任何函数**都返回 `{ok:false, error: ERR_NO_DEVICE}`，不抛异常
// （桥接那边会把它原样回给模型，抛出去只会变成 500 + 一段看不懂的栈）。

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 截图压缩复用项目里既有的两条实现：ffmpeg 定位（唯一实现）与「写文件 + stdio:'ignore'」调用纪律。
// 本机实测：没有 Pillow（python 无 PIL）、没有 ImageMagick，ffmpeg 在 tools/ffmpeg/ffmpeg.exe（config 已配）。
import { resolveFfmpeg } from './voice-core.js';
import { runFfmpeg } from './media-normalize.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/** MuMu 12 自带的 adb（与 _env/agent-loop.py 原型用的同一个）。 */
const ADB_DEFAULT = 'E:\\APPS\\MUMU\\MuMuPlayer-12.0\\nx_main\\adb.exe';
/** MuMu 实例 0 的默认 serial。**只认它自己**：不在线就报错，绝不退到设备表里第一台（见 resolveSerial）。 */
const SERIAL_DEFAULT = '127.0.0.1:16384';

export const ERR_NO_DEVICE = '模拟器未运行（adb devices 为空）';
const ERR_ENABLED_OFF = '手机能力已在配置中关闭（socialV2.phone.enabled=false）';

const DEFAULTS = Object.freeze({
  // 3 → 5（2026-10-25）：一轮「点进去看看」的最小闭环是 dump → tap → dump，
  // 中途任何一次重试（界面没变/点了没反应/想再确认一眼）就正好爆在 3 上，实测就是
  // 14:26:32 那次「看屏已达上限」。给到 5 才容得下「一次完整动作 + 一次纠错 + 一次收尾」。
  maxScreensPerRound: 5,
  dumpTtlMs: 60000,
  typeMaxChars: 200,
  // 网页类应用（WebView）的包名特征。dump 出来的元素很少时，用它判断「是不是正文压根不在树里」。
  // 匹配方式是**子串 + 忽略大小写**（com.quark.browser、com.UCMobile 都能命中），
  // 所以一个 browser 通吃不了全部：firefox / opera / mqqbrowser 这些都得显式列。
  // 想改判据不用动代码：config 的 socialV2.phone.webviewPackages 给了数组就整份替换。
  webviewPackages: [
    'quark', 'chrome', 'chromium', 'browser', 'webview', 'mqqbrowser', 'ucmobile', 'ucbrowser',
    'sogou', 'baidu', 'firefox', 'opera', 'vivaldi', 'edge', 'brave', 'kiwi', 'yandex'
  ]
});

// 图片压缩阶梯（2026-10-25 真机实测：1080×1920 的夸克页面 PNG 476 KB）。
// 每条 = 长边目标 + ffmpeg 的 -q:v（2 最好 / 31 最差）。实测这张图 1400 长边 q:v 3 就是 121 KB，
// 所以绝大多数屏一轮就过；下面几档是给「照片类满屏」兜底的，越往后越糊但至少能看见。
// 为什么用 -q:v 而不是 quality 百分比：ffmpeg 的 mjpeg 只有 qscale，没有 0-100 的质量参数；
// 括号里是对应的近似 JPEG 质量，方便和「80/70/60」这种说法对齐。
const SHOT_LADDER = Object.freeze([
  { edge: 1400, qv: 3 }, // ≈ q90
  { edge: 1400, qv: 6 }, // ≈ q75
  { edge: 1080, qv: 6 }, // ≈ q75，尺寸再降一档
  { edge: 1080, qv: 8 }, // ≈ q65
  { edge: 900, qv: 8 }   // ≈ q65，最小档
]);

// 截图裁剪（2026-10-26，opt-in：只有 opts.crop === true 才走）：
// 正文区取**面积最大**的元素（`scrollable` 优先 —— 列表/网页的正文容器通常可滚），
// ffmpeg 先 crop 再缩。两道闸门防止「越裁越糟」：
//   · 拿不到元素表（未过期 dump 之外也没抓到树）、或没有任何带 bounds 的元素 → 静默不裁；
//   · 选中元素面积 < 屏幕 30% → 静默不裁（那多半是某一行的按钮，不是正文）。
// 2026-10-26 真机打回（第二版）：crop 原来**只在「超体积要压」那条路上**交给 ffmpeg，
// 没超上限的截图直接走原路返回，crop 被静默丢掉（94 KB 的桌面截图正是该裁的那类）。
// 现在 crop 是**独立入口**：只要算出正文区就无条件过 ffmpeg；元素表优先取未过期 dump，
// 取不到就内部 readUiTree() 现抓一次（不写 dumpCache、不扣看屏配额）。
const SHOT_CROP_MIN_RATIO = 0.3;
// maxEdge 容许区间。不传 → 用 SHOT_LADDER 的第一档（1400），即**改造前的老行为**。
const SHOT_EDGE_MIN = 720;
const SHOT_EDGE_MAX = 1600;

/** 长边目标规整：非数字/≤0 → 默认档；否则四舍五入后夹进 [720, 1600]。 */
function clampMaxEdge(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return SHOT_LADDER[0].edge;
  return Math.min(SHOT_EDGE_MAX, Math.max(SHOT_EDGE_MIN, Math.round(n)));
}

// 动作之后「隔多久再截摘要」——点完/返回完界面有转场动画，立刻 dump 拿到的常常还是旧屏。
// 这个等待远小于一次模型往返（10~20s），是纯赚的。
const SUMMARY_SETTLE_MS = 700;
// 开 App 的冷启动/闪屏更长，等久一点（仍然比「她自己再发一轮 dump」便宜）。
const SUMMARY_SETTLE_OPENAPP_MS = 1800;
// 截图体积上限：超过就**先压缩**（见 screenshot() 里那段解释）。
const SCREENSHOT_MAX_BYTES_DEFAULT = 400_000;

// ── 配置 ────────────────────────────────────────────────────────────────────
// 每次调用都重读 config.json：她（或控制台）改白名单/上限后不必重启 DSH 就生效。
// 读盘失败一律回落到默认值 —— 配置坏了不该让「看屏」整个瘫掉。
/** 测试钩子：覆盖 phoneCfg() 的个别字段（单测模拟「换了 preferSerial / 刻意留空」）。 */
let cfgOverride = null;

function phoneCfg() {
  let c = {};
  try {
    let text = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    c = JSON.parse(text) || {};
  } catch {}
  const p = c.socialV2?.phone ?? {};
  const cfg = {
    enabled: p.enabled !== false,
    adbPath: String(p.adbPath || ADB_DEFAULT),
    serial: String(p.preferSerial || SERIAL_DEFAULT),
    appWhitelist: Array.isArray(p.appWhitelist) ? p.appWhitelist.map((s) => String(s).trim()).filter(Boolean) : [],
    maxScreensPerRound: Number.isFinite(Number(p.maxScreensPerRound)) ? Number(p.maxScreensPerRound) : DEFAULTS.maxScreensPerRound,
    dumpTtlMs: Number.isFinite(Number(p.dumpTtlMs)) ? Number(p.dumpTtlMs) : DEFAULTS.dumpTtlMs,
    // 网页类包名特征：配置里给了数组就**整份替换**（想只留夸克就写 ["quark"]），没给用上面的默认表。
    webviewPackages: Array.isArray(p.webviewPackages) && p.webviewPackages.length
      ? p.webviewPackages.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
      : DEFAULTS.webviewPackages,
    // ffmpeg 定位：phone.ffmpegPath → 环境变量 → voice.ffmpegPath（与 media-normalize 同一优先级）。
    ffmpegPath: String(p.ffmpegPath || process.env.FFMPEG_PATH || c.socialV2?.voice?.ffmpegPath || '')
  };
  // 测试钩子（见 __test.setCfgOverride）：只覆盖本次读取的结果，产品代码永不设置它。
  return cfgOverride ? { ...cfg, ...cfgOverride } : cfg;
}

// ── adb 调用（唯一出口） ────────────────────────────────────────────────────
// 只有一个真正 spawn 的地方；测试通过 __test.setSpawnHook 顶替它，就能在**没有模拟器**的
// 机器上跑全部越权用例（不需要改产品代码分支）。
let spawnHook = null;

function realSpawn(args, { timeoutMs = 20000, encoding = 'utf8' } = {}) {
  const cfg = phoneCfg();
  return new Promise((resolve) => {
    execFile(
      cfg.adbPath,
      args,
      { timeout: timeoutMs, encoding, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const out = encoding === 'buffer' ? Buffer.from(stdout ?? []) : String(stdout ?? '');
        resolve({
          ok: !error,
          stdout: out,
          stderr: String(stderr ?? ''),
          error: error ? String(error.message || error) : ''
        });
      }
    );
  });
}

function spawnAdb(args, opts) {
  return spawnHook ? spawnHook(args, opts) : realSpawn(args, opts);
}

/**
 * 解析当前可用的 serial —— **只认配置里那一台，绝不猜**。
 *
 * 判据（2026-11-22 收紧，防「MuMu 离线时静默点真机」）：
 *   · 配了目标（cfg.serial 非空，含默认 SERIAL_DEFAULT）：只认它自己。不在线就是没有设备，
 *     **绝不退到 `live[0]`** —— 电脑上插着真机时，退一步就等于把她的手指按到别人的手机上。
 *   · 刻意不指定（cfg.serial 为空）：只有**唯一一台**才认；多台或零台一律回空（拒绝猜选）。
 *
 * **必须自动 connect**（2026-10-25 实测）：MuMu 实例起来后 adb server 并不会自己发现它，
 * `adb devices` 返回空表；手动 `adb connect 127.0.0.1:16384` 之后才出现 `device`。
 * 2026-11-22 补：connect 的条件从「设备表为空」改成「目标不在表里」—— 表非空但那是别的设备时，
 * 原来那版会直接跳到 `live[0]`，正是上面那个事故。只对 host:port 形态的目标 connect：
 * `emulator-5554` 这类由 adb 自己管理的设备不需要（对它 connect 只会污染设备表）。
 */
let serialCache = { value: '', at: 0, target: '' };
/** 最近一次探测结果：给 noDevice() 说清「为什么没有设备」（不再一律说「adb devices 为空」）。 */
let lastProbe = { target: '', live: [], reason: '', detail: '', at: 0 };

const SERIAL_HOSTPORT_RE = /^[A-Za-z0-9._-]+:\d+$/;

function parseDeviceList(stdout) {
  const live = [];
  for (const line of String(stdout ?? '').split(/\r?\n/).slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === 'device') live.push(parts[0]);
  }
  return live;
}

/**
 * 纯函数：从**已确认在线**的设备表里挑一台（不 spawn、不读配置，单测可直接打）。
 * 目标非空 ⇒ 命中才算数，不在表里回 ''；目标为空 ⇒ 只有 live.length === 1 才认它。
 */
function pickSerial(target, live) {
  const t = String(target ?? '').trim();
  const list = Array.isArray(live) ? live : [];
  if (t) return list.includes(t) ? t : '';
  return list.length === 1 ? list[0] : '';
}

async function resolveSerial() {
  const cfg = phoneCfg();
  const target = String(cfg.serial ?? '').trim();
  // 缓存按 target 校验：配置换了目标就不复用旧值；空值（未命中）从不被当成有效缓存。
  if (serialCache.value && serialCache.target === target && Date.now() - serialCache.at < 10_000) {
    return serialCache.value;
  }
  const r = await spawnAdb(['devices'], { timeoutMs: 8000 });
  if (!r.ok) {
    lastProbe = { target, live: [], reason: 'adb-error', detail: String(r.stderr || r.error || '').trim(), at: Date.now() };
    serialCache = { value: '', at: Date.now(), target };
    return '';
  }
  let live = parseDeviceList(r.stdout);
  if (target && !live.includes(target) && SERIAL_HOSTPORT_RE.test(target)) {
    await spawnAdb(['connect', target], { timeoutMs: 10000 });
    const again = await spawnAdb(['devices'], { timeoutMs: 8000 });
    if (again.ok) live = parseDeviceList(again.stdout);
  }
  const value = pickSerial(target, live);
  lastProbe = { target, live, reason: value ? '' : 'miss', detail: '', at: Date.now() };
  serialCache = { value, at: Date.now(), target };
  return value;
}

/** 带 `-s serial` 的 adb 调用；没有设备时返回 null（调用方统一回 noDevice()）。 */
async function adb(args, opts = {}) {
  const serial = await resolveSerial();
  if (!serial) return null;
  const r = await spawnAdb(['-s', serial, ...args], opts);
  return { ...r, serial };
}

/** 把「没有设备」说清到能直接判断：目标是谁、在线的是谁、为什么没连上。 */
function noDeviceError() {
  const p = lastProbe;
  if (p.reason === 'adb-error') {
    return `无法查询 adb 设备列表（${p.detail || 'adb 调用失败'}）${p.target ? `；配置的目标设备 ${p.target} 未确认在线` : ''}`;
  }
  if (p.target) {
    return p.live.length
      ? `配置的目标设备 ${p.target} 不在线（当前在线：${p.live.join(', ')}）；已拒绝改用其它设备，避免误操作真机`
      : `模拟器未运行：配置的目标设备 ${p.target} 不在线（adb devices 为空）`;
  }
  if (p.live.length > 1) {
    return `检测到 ${p.live.length} 台设备（${p.live.join(', ')}），但没指定要用哪一台；请在 config.json 的 socialV2.phone.preferSerial 里写明，拒绝自动猜选`;
  }
  return ERR_NO_DEVICE;
}

function noDevice(extra = {}) {
  return {
    ok: false,
    error: noDeviceError(),
    code: 'no_device',
    target: lastProbe.target || '',
    online: lastProbe.live.slice(),
    ...extra
  };
}

function offIfDisabled() {
  return phoneCfg().enabled ? null : { ok: false, error: ERR_ENABLED_OFF };
}

/**
 * 「先确认有设备」这一关单独抽出来，给那些**不直接调 adb 但依赖屏幕状态**的动作
 * （tap / swipe / type）用。理由：没有设备时最先该说的是「模拟器没起」，
 * 而不是「先 phone_dump」—— 后者会让她去 dump 一个根本 dump 不出来的屏幕。
 */
async function requireDevice() {
  const serial = await resolveSerial();
  return serial ? null : noDevice();
}

// ── UI 树解析 ──────────────────────────────────────────────────────────────
// 不用 xml 库（零依赖）：uiautomator dump 的格式极其固定，只要正确跳过**属性值里的 `>`**
// 就够用。`(?:[^>"]|"[^"]*")*` 这一段就是为此写的 —— 属性值里出现 `>` 时不会被提前截断。
//
// 为什么要真的建树（2026-10-25 真机实测教训）：安卓设置页里一行是
//   `TAP "" [0,42][1080,179]`（可点、无文字） + 子节点 `TEXT "网络和互联网"`（有文字、不可点）。
// 只做扁平解析的话，她看到的是一个**没有名字的可点框**和一个**点不动的文字**，
// 只能靠坐标猜哪行是哪行 —— 这正是原型 agent-loop.py 点错页面的根因之一。
// 所以这里建父子树，对「可点但自己没文字」的节点补一个 `label`（取后代第一个非空文字）。
const NODE_TAG_RE = /<node\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|<\/node>/g;
const ATTR_RE = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*"([^"]*)"/g;

function decodeXmlEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try { return String.fromCodePoint(Number(d)); } catch { return ''; }
    })
    .replace(/&amp;/g, '&');
}

/** `[x1,y1][x2,y2]` → {x1,y1,x2,y2}；解析不出来返回 null（不猜）。 */
export function parseBounds(raw) {
  const m = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(String(raw ?? ''));
  if (!m) return null;
  const b = { x1: Number(m[1]), y1: Number(m[2]), x2: Number(m[3]), y2: Number(m[4]) };
  if (![b.x1, b.y1, b.x2, b.y2].every(Number.isFinite)) return null;
  return b;
}

function parseAttrs(raw) {
  const attrs = {};
  ATTR_RE.lastIndex = 0;
  let a;
  while ((a = ATTR_RE.exec(raw)) !== null) attrs[a[1]] = decodeXmlEntities(a[2]);
  return attrs;
}

/** 建树（保留文档顺序）。返回根节点数组。 */
function buildNodeTree(xml) {
  const roots = [];
  const stack = [];
  NODE_TAG_RE.lastIndex = 0;
  let m;
  while ((m = NODE_TAG_RE.exec(String(xml ?? ''))) !== null) {
    if (m[0] === '</node>') { stack.pop(); continue; }
    const node = { attrs: parseAttrs(m[1]), children: [] };
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(node);
    else roots.push(node);
    if (m[2] !== '/') stack.push(node);
  }
  return roots;
}

/** 后代里第一个非空文字（可点容器自己没字时用它当 label）。深度有限，防病态 XML 爆栈。 */
function firstDescendantLabel(node, depth = 0) {
  if (depth > 6) return '';
  for (const child of node.children) {
    const own = String(child.attrs.text ?? '').trim() || String(child.attrs['content-desc'] ?? '').trim();
    if (own) return own.slice(0, 60);
    const deeper = firstDescendantLabel(child, depth + 1);
    if (deeper) return deeper;
  }
  return '';
}

/**
 * 把一份 uiautomator XML 解析成扁平元素表（index 从 1 开始，与原型 agent-loop.py 一致）。
 *
 * 收哪些节点：有文字 / 有 content-desc / 可点 / 可长按 / 可滚动 / 可编辑。
 * 纯布局容器（无文字、不可点）一律丢掉 —— 它们只会白占模型的上下文。
 * `label` = 自己的文字/描述；可点但自己没字时，取后代第一个文字（见上面那段注释）。
 */
export function parseUiXml(xml) {
  const elements = [];
  let rootPackage = '';
  // 2026-10-26：WebView「空叶子」标记。Chromium 的虚拟无障碍树是**异步**建起来的，
  // dump 早一步就会拿到一个不带宽高、也没有任何子节点的 `android.webkit.WebView`——
  // 这时候元素表里可能只剩工具栏，正文一个字都没有。这个标记就是给 dump() 的重试判据用的。
  let webviewLeaf = false;
  const walk = (node) => {
    const a = node.attrs;
    const pkg = a.package || '';
    if (!rootPackage && pkg) rootPackage = pkg;
    const cls = a.class || '';
    if (/WebView/i.test(cls) && node.children.length === 0) webviewLeaf = true;
    const text = String(a.text ?? '').trim();
    const desc = String(a['content-desc'] ?? '').trim();
    const clickable = a.clickable === 'true';
    const longClickable = a['long-clickable'] === 'true';
    const scrollable = a.scrollable === 'true';
    const editable = a.editable === 'true' || /EditText$/i.test(cls);
    const focused = a.focused === 'true';
    if (text || desc || clickable || longClickable || scrollable || editable) {
      elements.push({
        index: elements.length + 1,
        text,
        desc,
        label: text || desc || (clickable ? firstDescendantLabel(node) : ''),
        bounds: parseBounds(a.bounds),
        clickable,
        className: cls,
        packageName: pkg,
        editable,
        focused,
        scrollable,
        // 2026-11-22 补采（原来是 parse 了却丢掉）：resource-id 是定位控件最稳的一把钥匙
        // （文案会变、位置会变，id 一般不变），longClickable 决定她该不该用长按而不是点。
        // 两个字段都**追加在末尾**，前面所有字段名与顺序原样保留，老调用方逐字节兼容。
        resId: String(a['resource-id'] ?? '').trim(),
        longClickable
      });
    }
    for (const child of node.children) walk(child);
  };
  for (const root of buildNodeTree(xml)) walk(root);
  return { package: rootPackage, elements, webviewLeaf };
}

// ── dump 缓存（tapIndex / swipe(i) / typeText 的唯一坐标来源） ───────────────
let dumpCache = { at: 0, serial: '', elements: [], package: '' };

function invalidateDump(reason) {
  dumpCache = { at: 0, serial: '', elements: [], package: '', invalidReason: reason };
}

/**
 * 约束 1 的前半段：拿一份**未过期**的 dump。
 * 过期 → 报「屏幕信息过期，先 phone_dump」，绝不退化成「用旧坐标再点一次」。
 */
function freshDump() {
  const ttl = phoneCfg().dumpTtlMs;
  if (!dumpCache.at || !dumpCache.elements.length) {
    return { ok: false, error: '当前没有可用的屏幕信息，先调用 phone_dump 看屏' };
  }
  if (Date.now() - dumpCache.at > ttl) {
    return { ok: false, error: `屏幕信息过期（超过 ${Math.round(ttl / 1000)} 秒），先 phone_dump` };
  }
  return { ok: true, cache: dumpCache };
}

// ── 对外 API ───────────────────────────────────────────────────────────────

/**
 * 从 `dumpsys window` 的输出里抠前台组件名。
 * 行格式形如 `mCurrentFocus=Window{1a2b u0 com.tencent.mobileqq/.SplashActivity}`：
 * **不能**取第一个空格后的词（那是 u0 这种 display id），要取带 `/` 的组件名。
 */
function parseFocus(stdout) {
  const line = /mCurrentFocus=[^\n]*/.exec(String(stdout ?? ''))?.[0] ?? '';
  const comp = /([A-Za-z0-9_]+\.[A-Za-z0-9_.$]+\/[A-Za-z0-9_.$]+)/.exec(line);
  if (comp) return comp[1];
  const bare = /mCurrentFocus=\S+ ([^\s}]+)/.exec(line);
  return bare ? bare[1] : '';
}

/** 当前前台组件（拿不到就是空串；**不是错误**）。 */
async function foregroundWindow() {
  const win = await adb(['shell', 'dumpsys', 'window'], { timeoutMs: 15000 });
  if (!win?.ok) return '';
  return parseFocus(win.stdout);
}

/** 模拟器 + 前台应用概况。status 不消耗看屏配额，但它确实读的是屏幕状态。 */
export async function phoneStatus() {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const r = await adb(['shell', 'getprop', 'ro.build.version.release'], { timeoutMs: 8000 });
    if (!r) return noDevice({ running: false });
    if (!r.ok) return { ok: false, running: true, error: `adb 调用失败：${r.stderr || r.error}`.trim() };
    const cfg = phoneCfg();
    const out = {
      ok: true,
      running: true,
      serial: r.serial,
      android: String(r.stdout).trim() || '?',
      foreground: '?',
      whitelist: cfg.appWhitelist,
      installedWhitelist: [],
      dump: { at: dumpCache.at || null, count: dumpCache.elements.length },
      limits: { maxScreensPerRound: cfg.maxScreensPerRound, dumpTtlMs: cfg.dumpTtlMs, typeMaxChars: DEFAULTS.typeMaxChars }
    };
    // 前台窗口：dumpsys window 输出较大但稳定；读不到就留 '?'（不是错误）。
    const fg = await foregroundWindow();
    if (fg) out.foreground = fg;
    // 白名单里哪些**真的装着**：让她（和运维）一眼看出白名单是否写错，不用另外查。
    const apps = await listApps();
    if (apps.ok) out.installedWhitelist = cfg.appWhitelist.filter((p) => apps.packages.includes(p));
    return out;
  } catch (error) {
    return { ok: false, error: `查询手机状态失败：${error?.message ?? error}` };
  }
}

/** 读 PNG 的 IHDR 尺寸（IHDR 永远是第一个 chunk，宽高在第 16/20 字节，大端）。读不出返回 null。 */
function pngSize(buf) {
  try {
    if (buf.length < 24 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  } catch { return null; }
}

// ffmpeg 的测试钩子：只为了让测试脚本能断言**真正传给 ffmpeg 的 argv**
// （runFfmpeg 把 stderr 全 ignore 了，产品侧不诊断细节）。产品代码永不设置它。
let ffmpegHook = null;

function callFfmpeg(ffmpeg, args, opts) {
  return ffmpegHook ? ffmpegHook(ffmpeg, args, opts) : runFfmpeg(ffmpeg, args, opts);
}

/**
 * 把超限的截图压进 maxBytes 以内：**先降尺寸、再降质量**，按 SHOT_LADDER 逐级试，够了就停。
 *
 * 为什么走 ffmpeg：本机没有 Pillow（`import PIL` 直接 ModuleNotFoundError），也没有 ImageMagick；
 * 而 ffmpeg 是这个项目**本来就依赖**的东西（voice / media-normalize 全在用，config 里也有路径），
 * 再装一个 sharp/jimp 只为缩一张图不值得。命令只做三件事：
 *   -vf crop=w:h:x:y,scale=W:H:flags=lanczos → 需要裁剪时先裁再缩（W/H 由 IHDR 算好，不写表达式，避免转义坑）
 *   -q:v N                        → mjpeg 的量化档（这是 ffmpeg 唯一的质量旋钮）
 *   输出 .jpg                     → PNG 转 JPEG，文字页实测体积掉到 1/4 以下
 *
 * 返回 { ok, buffer?, bytes, rounds, width?, height?, finalEdge?, crop?, error? }；`rounds` 是**真跑了几次** ffmpeg，
 * 用来在回执里说清「压了几轮」（她也需要知道图糊到什么程度了）。
 *
 * 2026-10-26：加了 `crop` / `maxEdge` 两个可选参数（都由 screenshot() 传进来，默认值不变）：
 *   · crop = {x,y,w,h} 时滤镜链变成 `crop=w:h:x:y,scale=...`（**先裁再缩**）；
 *   · maxEdge 是第一档的长边目标，往后各档只往下走（min(阶梯, maxEdge)）。
 * 不传这两个参数时，行为与改造前逐字节一致（第一档 1400 正是 SHOT_LADDER[0].edge）。
 */
async function compressShot(buf, maxBytes, { crop = null, maxEdge = SHOT_LADDER[0].edge } = {}) {
  const size = pngSize(buf);
  if (!size) return { ok: false, rounds: 0, error: '读不出 PNG 尺寸（IHDR 异常）' };
  // 裁剪之后，缩放的目标尺寸要按**裁完那块**算，不能还按整屏算（否则正文被缩得比预期小）。
  const srcW = crop ? crop.w : size.width;
  const srcH = crop ? crop.h : size.height;
  const cropFilter = crop ? `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},` : '';
  const ffmpeg = resolveFfmpeg({ ffmpegPath: phoneCfg().ffmpegPath || null });
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-shot-'));
    const inFile = path.join(dir, 'shot.png');
    fs.writeFileSync(inFile, buf);
    let rounds = 0;
    let lastError = '';
    let smallest = 0;
    for (const step of SHOT_LADDER) {
      rounds += 1;
      // 第一档用调用方要的长边（maxEdge），后面各档只往下走：
      // 她要大就真给大（中文小字），压不进上限了再按原阶梯退。
      const edge = rounds === 1 ? maxEdge : Math.min(step.edge, maxEdge);
      // 只缩不放：长边已经比目标小就保持原尺寸，只靠 q:v 压。
      const scale = Math.min(1, edge / Math.max(srcW, srcH));
      const width = Math.max(2, Math.round(srcW * scale) & ~1);
      const height = Math.max(2, Math.round(srcH * scale) & ~1);
      const outFile = path.join(dir, `shot-${rounds}.jpg`);
      const run = await callFfmpeg(ffmpeg, [
        '-v', 'error', '-y', '-i', inFile,
        '-vf', `${cropFilter}scale=${width}:${height}:flags=lanczos`,
        '-q:v', String(step.qv),
        outFile
      ], { timeoutMs: 15000 });
      if (!run.ok) { lastError = run.error; continue; }
      let out = null;
      try {
        const stat = fs.statSync(outFile);
        if (stat.isFile() && stat.size > 0) out = fs.readFileSync(outFile);
      } catch {}
      if (!out) { lastError = 'ffmpeg 没产出文件'; continue; }
      if (out.length <= maxBytes) {
        return {
          ok: true, buffer: out, bytes: out.length, rounds, width, height,
          finalEdge: Math.max(width, height), crop
        };
      }
      smallest = smallest ? Math.min(smallest, out.length) : out.length;
      lastError = `第 ${rounds} 轮（${width}×${height} q:v ${step.qv}）仍有 ${Math.round(out.length / 1024)} KB`;
    }
    return { ok: false, rounds, smallest, error: lastError || '所有档位都超限' };
  } catch (error) {
    return { ok: false, rounds: 0, error: `压缩失败：${error?.message ?? error}` };
  } finally {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  }
}

/**
 * 算「正文区」的裁剪框（opts.crop === true 时才被调用）。返回 {x,y,w,h} 或 null（null = 静默不裁）。
 *
 * 取法：元素表里面积最大的元素，`scrollable` 优先 —— 列表/网页的正文容器通常可滚，
 * 而铺满屏的背景容器不可滚。所有闸门都在这里，调用方拿 null 就照原样出图，不报错：
 *   · crop 不是 true / 没有屏幕尺寸 → null
 *   · 取不到元素表（dump 过期/被作废，且内部 readUiTree 也失败）→ null
 *   · 选中面积 < 屏幕 30%（那多半是某一行按钮，裁了只会更瞎）→ null
 *   · 裁完宽或高 < 2 → null
 *
 * **元素表来源（2026-10-26 修）**：先试 `freshDump()`；它不可用（点一下就被 invalidateDump
 * 作废，这时裁剪就彻底没得算）就**内部抓一次树**。用 `readUiTree()` 而不是 `dump()`：
 * 不写 dumpCache（否则「缓存已作废」的安全语义会被截图悄悄破坏），且不扣看屏配额。
 * 抓取失败只是「不裁」，绝不向上抛——截图本身不能因为裁不了而失败。
 *
 * 坐标一律贴回画面内，并按偶数对齐（mjpeg 的 yuv420 要求宽高为偶数，奇数会直接编码失败）。
 */
async function planCrop(enabled, size) {
  if (enabled !== true || !size?.width || !size?.height) return null;
  let elements = null;
  const fresh = freshDump();
  if (fresh.ok) elements = fresh.cache.elements;
  if (!elements || !elements.some((e) => e.bounds)) {
    try {
      const tree = await readUiTree();
      if (tree?.ok) elements = tree.elements;
    } catch { elements = null; }
  }
  const withBounds = (elements || []).filter((e) => e.bounds);
  if (!withBounds.length) return null;
  const scrollables = withBounds.filter((e) => e.scrollable);
  const pool = scrollables.length ? scrollables : withBounds;
  let best = null;
  let bestArea = 0;
  for (const el of pool) {
    const b = el.bounds;
    const w = b.x2 - b.x1;
    const h = b.y2 - b.y1;
    if (!(w > 0 && h > 0)) continue;
    const area = w * h;
    if (area > bestArea) { bestArea = area; best = b; }
  }
  if (!best) return null;
  if (bestArea < size.width * size.height * SHOT_CROP_MIN_RATIO) return null;
  const clampV = (v, hi) => Math.min(hi, Math.max(0, Math.round(v)));
  const x = clampV(best.x1, size.width);
  const y = clampV(best.y1, size.height);
  const x2 = clampV(best.x2, size.width);
  const y2 = clampV(best.y2, size.height);
  const cx = x - (x % 2);
  const cy = y - (y % 2);
  const w = Math.floor((x2 - cx) / 2) * 2;
  const h = Math.floor((y2 - cy) / 2) * 2;
  if (w < 2 || h < 2) return null;
  return { x: cx, y: cy, w, h };
}

/**
 * 截屏（base64）。这是「看屏」的一条腿，与 dump 共用每轮配额（配额在桥接里）。
 *
 * 体积闸 → **压缩闸**（2026-10-25 真机打回后改）：
 *   一台 1080×1920 的 MuMu，`screencap -p` 出来的 PNG 实测 466 KB（页面越花越大），base64 还要再涨 1/3。
 *   上一版的做法是「超过上限就不传图、只回一句摘要，劝她改用 phone_dump 看屏」——
 *   在**网页类应用上这条建议是错的**：夸克（WebView）的 uiautomator 树里只有 16 个工具栏元素
 *   （后退/多窗口/语音搜索/菜单），网页正文一个都不在。于是 dump 看见的是空页面、截图又被拦掉，
 *   她彻底看不见内容，只能点屏幕边缘那圈按钮（用户原话：「只能点周边一圈」）。
 *   现在改成：超过上限**先压**（降尺寸 + PNG→JPEG，逐级试到 ≤ maxBytes），压下来了就照常返图；
 *   只有极端到五档都压不进上限时才 skipped（这时桥接不扣配额，因为图确实没送到她面前）。
 *
 * 为什么不是「在设备端缩到 720p」：`screencap` 不支持指定分辨率，`wm size` 改的是全局显示，
 * 会影响她随后的点按坐标（bounds 全变），副作用远大于收益 —— 所以压缩放在本地用 ffmpeg 做。
 *
 * **正常体积（≤ maxBytes）走原路**：不调 ffmpeg、不加 compressed 字段、多一个字节的延迟都不付。
 * （唯一例外是 opts.crop === true：裁剪本身必须过一遍 ffmpeg，这条是调用方主动选的。）
 *
 * maxBytes 可由调用方给（桥接的 HTTP 体里透传），默认 400000。
 * opts.maxEdge：最终长边目标，夹在 720~1600，不传 = 1400（SHOT_LADDER 第一档，即改造前的老行为）。
 * opts.crop：true 时按 planCrop() 算出的正文区先裁再缩；拿不到合法裁剪区就**静默不裁**，照原样出图。
 * 回执里的 `crop`（对象 / false）与 `finalEdge` 就是告诉她「这一眼裁剪没有、长边多少」——
 * token 花在哪儿得让她看得见。
 */
export async function screenshot(opts = {}) {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const wanted = Number(opts?.maxBytes);
    const maxBytes = Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : SCREENSHOT_MAX_BYTES_DEFAULT;
    const maxEdge = clampMaxEdge(opts?.maxEdge);
    const r = await adb(['exec-out', 'screencap', '-p'], { timeoutMs: 20000, encoding: 'buffer' });
    if (!r) return noDevice();
    if (!r.ok) return { ok: false, error: `截屏失败：${r.stderr || r.error}`.trim() };
    let buf = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout ?? []);
    // PNG 头 89 50 4E 47：不是 PNG 就说明拿到的是别的东西（例如错误文本），别把垃圾喂给模型。
    // 🔴 不能只判首字节：多屏设备（实测三星 Galaxy Z Flip5 折叠屏）会在 stdout 里先吐一行
    //    `[Warning] Multiple displays were found, but no display id was specified! ...`，
    //    把 PNG 顶到后面 —— 首字节判等会把它误判成"截屏失败"。改为按魔数定位。
    //    另注：这台设备上 `screencap -d <id>` 反而全部返回 0 字节，**必须不带 -d**（已实测），
    //    所以不要"为了消警告"去加 -d 参数。
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const magicAt = buf.indexOf(pngMagic);
    if (magicAt < 0) {
      return { ok: false, error: '截屏返回的不是 PNG（可能是 adb 报错文本）' };
    }
    if (magicAt > 0) buf = buf.subarray(magicAt);
    const size = pngSize(buf);
    const cropPlan = await planCrop(opts?.crop, size);
    const kb = (n) => `${Math.round(n / 1024)} KB`;
    // 这句跟着走「网页类应用」的事实：旧文案劝她优先 dump，在 WebView 上是**反向误导**。
    const webviewTail = '若页面是浏览器/网页类应用，元素树（phone_dump）通常读不到网页正文，请以截图为准。';
    // 两个**独立**入口都通 ffmpeg：① 图超体积；② 调用了 crop 且算出了正文区。
    // ② 不看体积 —— 裁剪的目的是省 token，不是「超限了才救一下」（94 KB 的桌面截图正该裁）。
    if (buf.length > maxBytes || cropPlan) {
      const shot = await compressShot(buf, maxBytes, { crop: cropPlan, maxEdge });
      if (shot.ok) {
        return {
          ok: true,
          compressed: true,
          origBytes: buf.length,
          bytes: shot.bytes,
          maxBytes,
          rounds: shot.rounds,
          size: `${shot.width}×${shot.height}`,
          crop: shot.crop || false,
          finalEdge: shot.finalEdge,
          image: { mimeType: 'image/jpeg', data: shot.buffer.toString('base64') },
          note: `截图已压缩后返回（原 ${kb(buf.length)} → ${kb(shot.bytes)}，压了 ${shot.rounds} 轮，${shot.width}×${shot.height} JPEG，上限 ${kb(maxBytes)}）。${shot.crop ? `已裁到正文区 ${shot.crop.w}×${shot.crop.h}（${shot.crop.x},${shot.crop.y}）后再缩。` : ''}${webviewTail}`
        };
      }
      // 图本身没超限（只是选了裁剪）：ffmpeg 挂了也**不能把图丢了**，退回原图 PNG。
      if (buf.length <= maxBytes) {
        return {
          ok: true,
          bytes: buf.length,
          crop: false,
          image: { mimeType: 'image/png', data: buf.toString('base64') },
          note: `裁剪没成功（${shot.rounds} 轮，${shot.error}），已按原图返回。${webviewTail}`
        };
      }
      // 压不动：skipped=true 让桥接**不扣看屏配额**（这一眼确实没送到她面前）。
      return {
        ok: true,
        skipped: true,
        compressed: false,
        origBytes: buf.length,
        bytes: buf.length,
        maxBytes,
        rounds: shot.rounds,
        crop: false,
        note: `截图太大（${kb(buf.length)}，上限 ${kb(maxBytes)}），已尝试压缩 ${shot.rounds} 轮仍超限（最小 ${kb(shot.smallest || buf.length)}，${shot.error}），已跳过传输。${webviewTail}`
      };
    }
    // 要了裁剪却没算出正文区（树读不到 / 正文区不足屏幕 30%）：静默按原图返回，但如实回报 crop:false。
    if (opts?.crop === true) {
      return {
        ok: true,
        bytes: buf.length,
        crop: false,
        image: { mimeType: 'image/png', data: buf.toString('base64') },
        note: `没算出有效正文区（界面树不可用，或最大元素不足屏幕 30%），已按原图返回，未裁剪。${webviewTail}`
      };
    }
    // 没调 crop + 不超限：一个字节的 ffmpeg 都不花，字段形状和改造前一致。
    return { ok: true, bytes: buf.length, image: { mimeType: 'image/png', data: buf.toString('base64') } };
  } catch (error) {
    return { ok: false, error: `截屏失败：${error?.message ?? error}` };
  }
}

/**
 * 读一份界面树（**不写缓存**）。
 * dump() 与动作回执摘要（summarizeScreen）共用这一条，区别只在于要不要更新 dumpCache。
 */
async function readUiTree() {
  const d = await adb(['shell', 'uiautomator', 'dump', '/sdcard/ui.xml'], { timeoutMs: 30000 });
  if (!d) return noDevice();
  if (!d.ok) return { ok: false, error: `dump 失败：${d.stderr || d.error}`.trim() };
  const cat = await adb(['exec-out', 'cat', '/sdcard/ui.xml'], { timeoutMs: 20000 });
  if (!cat) return noDevice();
  if (!cat.ok) return { ok: false, error: `读取界面树失败：${cat.stderr || cat.error}`.trim() };
  const xml = String(cat.stdout ?? '');
  if (xml.length < 40 || !xml.includes('<hierarchy')) {
    return { ok: false, error: '界面树为空（可能正处于动画/黑屏，稍后再试）' };
  }
  const parsed = parseUiXml(xml);
  if (!parsed.elements.length) {
    // 空的错也要把包名/WebView 叶子标记带出去：dump() 靠这两个判断「是不是可以重试一次」。
    return {
      ok: false,
      error: '这一屏没有可交互/可读的元素（界面可能全图形化）',
      elements: [],
      package: parsed.package,
      webviewLeaf: parsed.webviewLeaf
    };
  }
  return { ok: true, serial: cat.serial, elements: parsed.elements, package: parsed.package, webviewLeaf: parsed.webviewLeaf };
}

/**
 * 动作回执里的 `after` 摘要（2026-10-25 提速改造 ①）。
 *
 * 为什么要有它：点完必须再 `phone_dump` 才知道点没点对，而那是一次**完整的模型往返**
 * （实测 10~20s，一轮里能占掉 100 秒）。这里在 tap/back/home/openApp 内部顺带读一次屏，
 * 只回 `foreground / count / top[]`，够她判断「点对了没」。
 *
 * 三条纪律：
 *   · **不写 dumpCache**：全量缓存照样作废（安全设计不变）。要看全量/要继续操作，必须重新 phone_dump。
 *   · **不给坐标**：摘要里没有 bounds，避免她拿摘要当第二份 dump 用（坐标只认 fresh dump）。
 *   · 失败不影响动作本身：返回 `{ error }`，动作的成功回执照旧。
 */
async function summarizeScreen() {
  try {
    const tree = await readUiTree();
    if (!tree.ok) return { error: tree.error };
    const fg = await foregroundWindow();
    // 相邻同名去重：安卓的列表行常常是「可点容器(无字/子字) + 同名 TEXT 子节点」成对出现，
    // 原样给会把 8 条额度浪费一半。保留先出现的那条（通常是可点的容器）。
    const top = [];
    let prev = null;
    for (const e of tree.elements) {
      const label = String(e.label || e.text || e.desc || '').replace(/\s+/g, ' ').slice(0, 30) || '(无文字)';
      if (label === prev) continue;
      prev = label;
      top.push({ label, clickable: !!e.clickable });
      if (top.length >= 8) break;
    }
    return {
      foreground: fg || '?',
      count: tree.elements.length,
      top,
      // 这句必须跟着走：摘要不是 dump，别让她拿上面那 8 条去 tap。
      hint: '以上只是摘要（无坐标）；要继续操作先 phone_dump'
    };
  } catch (error) {
    return { error: `读完界面失败：${error?.message ?? error}` };
  }
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 「这一屏是网页类应用、而且树里几乎没东西」的判断（2026-10-25 真机教训）。
 *
 * 现象：夸克打开网页时 uiautomator 只给 16 个元素（后退/多窗口/语音搜索/菜单 + 几个无字的
 * WebView 容器），正文全在 WebView 自己的渲染层里，**不在无障碍树**。她于是「能点到按钮，看不见内容」。
 * 判据两条同时成立才提示：① 元素数 ≤ 阈值（默认 20，正常页面动辄几十上百）；
 * ② 包名命中 webviewPackages（可配置的宽松子串表，不写死夸克）。
 * 返回提示文案；不命中返回 ''（正常页面一个字都不多给）。
 */
const WEBVIEW_FEW_ELEMENTS = 20;
const WEBVIEW_HINT = '本页是网页类应用，元素树可能不含正文；需要看内容请用 phone_screenshot。';

function webviewHint(pkg, count) {
  if (!count || count > WEBVIEW_FEW_ELEMENTS) return '';
  const name = String(pkg || '').toLowerCase();
  if (!name) return '';
  const hit = phoneCfg().webviewPackages.some((k) => name.includes(k));
  return hit ? WEBVIEW_HINT : '';
}

// WebView 空树重试的等待时长：400ms 够 Chromium 那棵虚拟树把节点灌进来，
// 又远小于一次模型往返，误判也只亏 0.4 秒。
const WEBVIEW_RETRY_MS = 400;

/**
 * 「这份 dump 疑似是 WebView 还没填充的空树」—— 换成大白话：看到的是个空浏览器壳。
 *
 * 判据（全部成立才算，别把正常页面拖进重试）：
 *   ① 前台包名命中 phoneCfg().webviewPackages（夸克/Chrome/各种浏览器）；
 *   ② 树里有 `className` 含 WebView 的元素**且它是叶子**（没有任何子节点）—— 树填好了就不会是叶子；
 *      或者 ③ 元素数 ≤ 3 且一个 clickable 都没有（工具栏都还没出来，等于空壳）。
 * 返回 true 只表示「值得再抓一次」，不代表重试一定有用；dump() 里用完就完，不循环。
 */
function suspectBlankWebview(tree) {
  const name = String(tree?.package ?? '').toLowerCase();
  if (!name) return false;
  if (!phoneCfg().webviewPackages.some((k) => name.includes(k))) return false;
  if (tree.webviewLeaf) return true;
  const els = Array.isArray(tree.elements) ? tree.elements : [];
  return els.length <= 3 && !els.some((e) => e.clickable);
}

/** 无障碍树 dump：解析成元素表并写进缓存（tap/swipe/type 只认这份缓存）。 */
export async function dump() {
  const off = offIfDisabled();
  if (off) return off;
  try {
    let tree = await readUiTree();
    // WebView 空树重试（2026-10-26）：Chromium 的虚拟无障碍树是异步构建的，
    // 第一次 dump 常常只拿到「WebView 叶子 + 工具栏」，或者干脆 0 个元素；
    // 等 400ms 再抓一次，正文才进来。**只重试一次，不循环**：
    // 真·图形化页面等多久都是空，多等只会拖慢她。
    if (suspectBlankWebview(tree)) {
      await settle(WEBVIEW_RETRY_MS);
      const again = await readUiTree();
      // 「第二次再定结果」：
      //   · 第二次成功 → 以它为准（哪怕还是空，那也是等过之后的真答案）；
      //   · 第二次自己失败（动画/黑屏）→ 第一次成功就保留第一次，两次都失败就报第二次的错。
      if (again.ok || !tree.ok) tree = again;
    }
    if (!tree.ok) return tree;
    dumpCache = { at: Date.now(), serial: tree.serial, elements: tree.elements, package: tree.package };
    const out = {
      ok: true,
      at: dumpCache.at,
      count: tree.elements.length,
      package: tree.package,
      ttlMs: phoneCfg().dumpTtlMs,
      elements: tree.elements
    };
    // 元素少时补一句「正文不在树里」：不命中就完全不出现，别给正常页面加噪音。
    const hint = webviewHint(tree.package, tree.elements.length);
    if (hint) out.hint = hint;
    return out;
  } catch (error) {
    return { ok: false, error: `看屏失败：${error?.message ?? error}` };
  }
}

/**
 * 点在「上一次 dump 里的第 index 个元素」上。
 * 约束 1：**只认 index**，坐标由 bounds 现算；60 秒外的缓存一律拒绝。
 */
export async function tapIndex(index) {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const n = Number(index);
    if (!Number.isInteger(n) || n < 1) return { ok: false, error: 'index 必须是 ≥1 的整数（来自 phone_dump）' };
    const nodev = await requireDevice();
    if (nodev) return nodev;
    const fresh = freshDump();
    if (!fresh.ok) return fresh;
    const el = fresh.cache.elements.find((e) => e.index === n);
    if (!el) {
      return { ok: false, error: `index ${n} 不在上一次 dump 里（共 ${fresh.cache.elements.length} 个元素），先 phone_dump` };
    }
    if (!el.bounds) return { ok: false, error: `元素 ${n} 没有可用的 bounds，换一个元素` };
    const { x1, y1, x2, y2 } = el.bounds;
    if (x2 <= x1 || y2 <= y1) return { ok: false, error: `元素 ${n} 的 bounds 是零面积，无法点击` };
    const cx = Math.round((x1 + x2) / 2);
    const cy = Math.round((y1 + y2) / 2);
    const r = await adb(['shell', 'input', 'tap', String(cx), String(cy)], { timeoutMs: 15000 });
    if (!r) return noDevice();
    if (!r.ok) return { ok: false, error: `点按失败：${r.stderr || r.error}`.trim() };
    // 点完这一屏大概率变了：主动作废缓存，逼下一次操作重新 dump（宁可多看一次，不要点错）。
    invalidateDump('tap');
    // 顺带回一张「点完长什么样」的摘要，替掉她那一次额外 phone_dump（省整整一轮模型往返）。
    // 先等转场动画落定；摘要**不写缓存**，所以缓存依旧是作废状态。
    await settle(SUMMARY_SETTLE_MS);
    const after = await summarizeScreen();
    return { ok: true, tapped: n, at: { x: cx, y: cy }, label: el.label || el.text || el.desc || '', after };
  } catch (error) {
    return { ok: false, error: `点按失败：${error?.message ?? error}` };
  }
}

// ── 显式坐标动作（2026-10-26 新增：tapXY / longPress / drag） ────────────────
// 顶部那段「刻意不暴露任意坐标」说的是**默认**路径。这三个是它之外**显式的例外**：
// WebView 正文、Canvas 游戏、视频进度条这些东西压根不在无障碍树里，只给 index 等于没有手。
// 但边界照样写死在代码里，只是从「不给坐标」改成「坐标必须干净」：
//   · 四个坐标一律只认**非负整数**（null / '' / '1.5' / -1 / true 全拒）—— adb 只吃整数，猜不得；
//   · longPress 仍然是 index 优先：给了 index 就照 tapIndex 那套 fresh dump 校验走，坐标是退路；
//   · 时长一律夹在区间内（长按 300~5000，拖动 100~3000），一次误传不能把手指按在屏上十分钟；
//   · 成功一律作废 dumpCache（照 tap/swipe 的纪律：动了屏幕就得重新看，不拿旧坐标续点）。

/** 坐标规整：整数或纯整数字符串 → 数字；其余（null / '' / true / 1.5 / NaN / 负数）→ null。 */
function toCoord(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 ? v : null;
  if (typeof v === 'string') return /^\d+$/.test(v.trim()) ? Number(v.trim()) : null;
  return null;
}

/** 时长规整：非正数/非数字 → 默认值；否则四舍五入后夹进 [min, max]。 */
function clampDuration(v, dflt, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 点在**绝对坐标**上（像素）。给网页正文/Cavas 这类「树里没有元素」的地方用。 */
export async function tapXY(x, y) {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const px = toCoord(x);
    const py = toCoord(y);
    if (px === null || py === null) return { ok: false, error: 'x / y 必须是 ≥0 的整数像素坐标' };
    const nodev = await requireDevice();
    if (nodev) return nodev;
    const r = await adb(['shell', 'input', 'tap', String(px), String(py)], { timeoutMs: 15000 });
    if (!r) return noDevice();
    if (!r.ok) return { ok: false, error: `点按失败：${r.stderr || r.error}`.trim() };
    invalidateDump('tapXY');
    // 顺带回一张摘要（照 tapIndex 的规矩）：摘要不写缓存、不带坐标，缓存依旧是作废状态。
    await settle(SUMMARY_SETTLE_MS);
    return { ok: true, tapped: { x: px, y: py }, after: await summarizeScreen() };
  } catch (error) {
    return { ok: false, error: `点按失败：${error?.message ?? error}` };
  }
}

/**
 * 长按。两种指定方式：给 `x,y` 直接用；只给 `index` 就从 fresh dump 的 bounds 取中心点。
 *
 * 实现是 `input swipe x y x y <ms>`（起点=终点），这是 `input` 里唯一能控时长的手势 ——
 * 安卓没有 `input longpress`，`input tap` 也不接受时长参数。
 */
export async function longPress({ x, y, index, durationMs } = {}) {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const ms = clampDuration(durationMs, 800, 300, 5000);
    const gaveXY = [x, y].some((v) => v !== undefined && v !== null && v !== '');
    const gaveIndex = index !== undefined && index !== null && index !== '';
    const nodev = await requireDevice();
    if (nodev) return nodev;
    let px = toCoord(x);
    let py = toCoord(y);
    if (px === null || py === null) {
      // 坐标没给或不干净：只有「压根没给坐标」才允许退到 index；给了脏坐标直接报错，不偷偷换成 index。
      if (gaveXY) return { ok: false, error: 'x / y 必须是 ≥0 的整数像素坐标' };
      if (!gaveIndex) {
        return { ok: false, error: '长按要指定位置：给 x,y 坐标，或给 phone_dump 里的 index' };
      }
      const n = Number(index);
      if (!Number.isInteger(n) || n < 1) return { ok: false, error: 'index 必须是 ≥1 的整数（来自 phone_dump）' };
      const fresh = freshDump();
      if (!fresh.ok) return fresh;
      const el = fresh.cache.elements.find((e) => e.index === n);
      if (!el) {
        return { ok: false, error: `index ${n} 不在上一次 dump 里（共 ${fresh.cache.elements.length} 个元素），先 phone_dump` };
      }
      if (!el.bounds) return { ok: false, error: `元素 ${n} 没有可用的 bounds，换一个元素` };
      const { x1, y1, x2, y2 } = el.bounds;
      if (x2 <= x1 || y2 <= y1) return { ok: false, error: `元素 ${n} 的 bounds 是零面积，无法长按` };
      px = Math.round((x1 + x2) / 2);
      py = Math.round((y1 + y2) / 2);
    }
    const r = await adb(
      ['shell', 'input', 'swipe', String(px), String(py), String(px), String(py), String(ms)],
      { timeoutMs: ms + 15000 }
    );
    if (!r) return noDevice();
    if (!r.ok) return { ok: false, error: `长按失败：${r.stderr || r.error}`.trim() };
    invalidateDump('longPress');
    await settle(SUMMARY_SETTLE_MS);
    return { ok: true, target: { x: px, y: py }, durationMs: ms, after: await summarizeScreen() };
  } catch (error) {
    return { ok: false, error: `长按失败：${error?.message ?? error}` };
  }
}

/**
 * 从 A 拖到 B。同样是 `input swipe x1 y1 x2 y2 <ms>`，区别只在起止点不同。
 * 四个坐标**都要**（不做「缺一个就当 0」这种兜底 —— 拖错地方的代价比报错大）。
 */
export async function drag({ fromX, fromY, toX, toY, durationMs } = {}) {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const ms = clampDuration(durationMs, 300, 100, 3000);
    const ax = toCoord(fromX);
    const ay = toCoord(fromY);
    const bx = toCoord(toX);
    const by = toCoord(toY);
    if (ax === null || ay === null || bx === null || by === null) {
      return { ok: false, error: '拖动要四个坐标 fromX / fromY / toX / toY，都必须是 ≥0 的整数像素' };
    }
    const nodev = await requireDevice();
    if (nodev) return nodev;
    const r = await adb(
      ['shell', 'input', 'swipe', String(ax), String(ay), String(bx), String(by), String(ms)],
      { timeoutMs: ms + 15000 }
    );
    if (!r) return noDevice();
    if (!r.ok) return { ok: false, error: `拖动失败：${r.stderr || r.error}`.trim() };
    invalidateDump('drag');
    await settle(SUMMARY_SETTLE_MS);
    return { ok: true, from: { x: ax, y: ay }, to: { x: bx, y: by }, durationMs: ms, after: await summarizeScreen() };
  } catch (error) {
    return { ok: false, error: `拖动失败：${error?.message ?? error}` };
  }
}

async function keyEvent(code) {
  const r = await adb(['shell', 'input', 'keyevent', String(code)], { timeoutMs: 15000 });
  if (!r) return noDevice();
  if (!r.ok) return { ok: false, error: `按键失败：${r.stderr || r.error}`.trim() };
  return { ok: true };
}

/** 返回键（KEYCODE_BACK）。 */
export async function back() {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const r = await keyEvent(4);
    if (r.ok) {
      invalidateDump('back');
      await settle(SUMMARY_SETTLE_MS);
      return { ...r, after: await summarizeScreen() };
    }
    return r;
  } catch (error) {
    return { ok: false, error: `返回失败：${error?.message ?? error}` };
  }
}

/** Home 键（KEYCODE_HOME）。 */
export async function home() {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const r = await keyEvent(3);
    if (r.ok) {
      invalidateDump('home');
      await settle(SUMMARY_SETTLE_MS);
      return { ...r, after: await summarizeScreen() };
    }
    return r;
  } catch (error) {
    return { ok: false, error: `回桌面失败：${error?.message ?? error}` };
  }
}

// 屏幕尺寸（swipe 的起止点靠它算）；不缓存太久，避免改分辨率后一直滑错。
//
// ⚠️ 横竖屏：实测这台 MuMu 会旋转（rotation=1 时 bounds 宽到 1920，而 `wm size` 永远回
// 物理尺寸 1080x1920）。所以**优先用最近一份 dump 的实际范围**（它天生带当前方向的坐标），
// 只有没有 dump 时才退回 `wm size` + 旋转角判断。写死 1080x1920 一定会滑错方向。
let sizeCache = { value: null, at: 0, serial: '' };

async function screenSize(serial) {
  if (dumpCache.elements.length && Date.now() - dumpCache.at < 60000) {
    let w = 0;
    let h = 0;
    for (const el of dumpCache.elements) {
      if (!el.bounds) continue;
      w = Math.max(w, el.bounds.x2);
      h = Math.max(h, el.bounds.y2);
    }
    if (w > 0 && h > 0) return { w, h };
  }
  if (sizeCache.value && sizeCache.serial === serial && Date.now() - sizeCache.at < 60000) return sizeCache.value;
  const r = await adb(['shell', 'wm', 'size'], { timeoutMs: 10000 });
  if (!r?.ok) return null;
  const all = [...String(r.stdout).matchAll(/(\d+)\s*x\s*(\d+)/g)];
  if (!all.length) return null;
  const last = all[all.length - 1]; // Override size 在 Physical size 之后，取最后一个
  let w = Number(last[1]);
  let h = Number(last[2]);
  if (!(w > 0 && h > 0)) return null;
  const win = await adb(['shell', 'dumpsys', 'window'], { timeoutMs: 15000 });
  const rot = Number((/mRotation=ROTATION_(\d+)/.exec(String(win?.stdout ?? '')) || [])[1]);
  if (rot === 1 || rot === 3) { const t = w; w = h; h = t; }
  const size = { w, h };
  sizeCache = { value: size, at: Date.now(), serial };
  return size;
}

/**
 * 滑动。dir: up/down/left/right（up = 手指往上推 = 内容往下翻）。
 * i 可选：给了就从那个元素的中心起手（例如在某个列表里翻），同样只认 fresh dump 的 index。
 */
export async function swipe(dir, index) {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const d = String(dir ?? '').trim().toLowerCase();
    if (!['up', 'down', 'left', 'right'].includes(d)) {
      return { ok: false, error: 'dir 只能是 up / down / left / right' };
    }
    const nodev = await requireDevice();
    if (nodev) return nodev;
    let start = null;
    if (index !== undefined && index !== null && index !== '') {
      const fresh = freshDump();
      if (!fresh.ok) return fresh;
      const el = fresh.cache.elements.find((e) => e.index === Number(index));
      if (!el || !el.bounds) return { ok: false, error: `index ${index} 不在上一次 dump 里，先 phone_dump` };
      start = {
        x: Math.round((el.bounds.x1 + el.bounds.x2) / 2),
        y: Math.round((el.bounds.y1 + el.bounds.y2) / 2)
      };
    }
    const serial = await resolveSerial();
    if (!serial) return noDevice();
    const size = await screenSize(serial);
    if (!size) return { ok: false, error: '取不到屏幕尺寸（wm size 失败），无法滑动' };
    const cx = start?.x ?? Math.round(size.w / 2);
    const cy = start?.y ?? Math.round(size.h / 2);
    const dx = Math.round(size.w * 0.25);
    const dy = Math.round(size.h * 0.25);
    let x1 = cx, y1 = cy, x2 = cx, y2 = cy;
    if (d === 'up') { y1 = cy + dy; y2 = cy - dy; }
    if (d === 'down') { y1 = cy - dy; y2 = cy + dy; }
    if (d === 'left') { x1 = cx + dx; x2 = cx - dx; }
    if (d === 'right') { x1 = cx - dx; x2 = cx + dx; }
    const clampX = (v) => Math.max(0, Math.min(size.w - 1, v));
    const clampY = (v) => Math.max(0, Math.min(size.h - 1, v));
    const r = await adb(
      ['shell', 'input', 'swipe', String(clampX(x1)), String(clampY(y1)), String(clampX(x2)), String(clampY(y2)), '300'],
      { timeoutMs: 15000 }
    );
    if (!r) return noDevice();
    if (!r.ok) return { ok: false, error: `滑动失败：${r.stderr || r.error}`.trim() };
    invalidateDump('swipe');
    // 照 tapIndex 的规矩补一张摘要：滑完这一屏已经变了，她自己再 dump 一次就是整轮往返。
    // 摘要**不写缓存**（缓存上面刚被作废），所以要继续操作仍然得重新 phone_dump。
    await settle(SUMMARY_SETTLE_MS);
    const after = await summarizeScreen();
    return { ok: true, direction: d, from: { x: clampX(x1), y: clampY(y1) }, to: { x: clampX(x2), y: clampY(y2) }, after };
  } catch (error) {
    return { ok: false, error: `滑动失败：${error?.message ?? error}` };
  }
}

/** 输入框里是否「现在就能写」：焦点 + 可编辑，且来自 fresh dump。 */
function focusedEditableTarget() {
  const fresh = freshDump();
  if (!fresh.ok) return fresh;
  const el = fresh.cache.elements.find((e) => e.focused && e.editable);
  if (!el) {
    return { ok: false, error: '没有处于焦点的输入框（先点一下输入框，再 phone_dump 确认它 focused=true），拒绝盲打字' };
  }
  return { ok: true, element: el };
}

/**
 * 打字。约束 3 三条一起上：
 *   ① 只写进**当前焦点且可编辑**的控件（没有就拒，绝不「先点一下再打」替她猜）；
 *   ② 过滤 shell 元字符 `; | & $ ( ) ` < >`，命中就整条拒；
 *   ③ 长度上限 200 字（按码点数，不是字节）。
 * 编码：空格 → `%s`（`input text` 的约定）。命令仍以 argv 直传，不经过任何 shell。
 */
export async function typeText(text) {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const s = typeof text === 'string' ? text : String(text ?? '');
    if (!s.length) return { ok: false, error: '要输入的内容是空的' };
    const chars = [...s].length;
    if (chars > DEFAULTS.typeMaxChars) {
      return { ok: false, error: `输入内容太长（${chars} 字，上限 ${DEFAULTS.typeMaxChars} 字），分段输入或换种方式` };
    }
    const meta = /[;|&$()`<>]/.exec(s);
    if (meta) {
      return { ok: false, error: `输入内容包含不允许的字符「${meta[0]}」（shell 元字符），拒绝执行` };
    }
    if (/[\x00-\x1f]/.test(s)) return { ok: false, error: '输入内容包含控制字符（换行/制表等），拒绝执行' };
    const nodev = await requireDevice();
    if (nodev) return nodev;
    const target = focusedEditableTarget();
    if (!target.ok) return target;
    const encoded = s.replace(/ /g, '%s');
    const r = await adb(['shell', 'input', 'text', encoded], { timeoutMs: 20000 });
    if (!r) return noDevice();
    if (!r.ok) return { ok: false, error: `输入失败：${r.stderr || r.error}`.trim() };
    // 输入会改这一屏（候选词、按钮态），作废缓存。
    invalidateDump('type');
    return { ok: true, typed: chars, target: { index: target.element.index, className: target.element.className } };
  } catch (error) {
    return { ok: false, error: `输入失败：${error?.message ?? error}` };
  }
}

/** 已安装应用包名列表（给运维核对白名单用；不进 MCP 工具面）。 */
export async function listApps() {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const r = await adb(['shell', 'pm', 'list', 'packages'], { timeoutMs: 20000 });
    if (!r) return noDevice();
    if (!r.ok) return { ok: false, error: `列应用失败：${r.stderr || r.error}`.trim() };
    const packages = String(r.stdout)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('package:'))
      .map((l) => l.slice('package:'.length).trim())
      .filter(Boolean)
      .sort();
    return { ok: true, count: packages.length, packages };
  } catch (error) {
    return { ok: false, error: `列应用失败：${error?.message ?? error}` };
  }
}

/**
 * 打开指定 App。**约束 2**：包名必须在 socialV2.phone.appWhitelist 里，否则一律拒。
 * 用 monkey 的 LAUNCHER 入口（不需要知道 Activity 名），argv 直传，不拼 shell。
 */
export async function openApp(pkg) {
  const off = offIfDisabled();
  if (off) return off;
  try {
    const name = String(pkg ?? '').trim();
    if (!name) return { ok: false, error: '包名不能为空' };
    if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(name)) {
      return { ok: false, error: '包名格式不合法（应形如 com.tencent.mobileqq）' };
    }
    const cfg = phoneCfg();
    if (!cfg.appWhitelist.includes(name)) {
      return { ok: false, error: `「${name}」不在白名单，拒绝打开（可用：${cfg.appWhitelist.join(' / ') || '空'}）` };
    }
    const r = await adb(
      ['shell', 'monkey', '-p', name, '-c', 'android.intent.category.LAUNCHER', '1'],
      { timeoutMs: 20000 }
    );
    if (!r) return noDevice();
    const outText = `${r.stdout}\n${r.stderr}`;
    if (!r.ok || /No activities found|aborted|Error/i.test(outText)) {
      return { ok: false, error: `启动失败：${(r.stderr || r.stdout || r.error).trim().slice(0, 300) || '未知原因'}` };
    }
    invalidateDump('openApp');
    await settle(SUMMARY_SETTLE_OPENAPP_MS);
    return { ok: true, package: name, after: await summarizeScreen() };
  } catch (error) {
    return { ok: false, error: `打开 App 失败：${error?.message ?? error}` };
  }
}

// ── 测试钩子（只在测试脚本里用；产品代码不引用） ─────────────────────────────
// 允许「没有模拟器也能验证判据」：替掉 spawn、直接塞一份 dump 缓存（用来测 60 秒过期）。
export const __test = {
  setSpawnHook(fn) { spawnHook = typeof fn === 'function' ? fn : null; },
  setFfmpegHook(fn) { ffmpegHook = typeof fn === 'function' ? fn : null; },
  setDumpCache(cache) {
    dumpCache = {
      at: Number(cache?.at ?? 0),
      serial: String(cache?.serial ?? 'test'),
      elements: Array.isArray(cache?.elements) ? cache.elements : [],
      package: String(cache?.package ?? '')
    };
  },
  getDumpCache() { return dumpCache; },
  clearDumpCache() { invalidateDump('test'); },
  resetSerialCache() {
    serialCache = { value: '', at: 0, target: '' };
    lastProbe = { target: '', live: [], reason: '', detail: '', at: 0 };
    sizeCache = { value: null, at: 0, serial: '' };
  },
  /** 覆盖 phoneCfg() 的个别字段（测 preferSerial 变更 / 刻意留空）；传 null 复原。 */
  setCfgOverride(patch) { cfgOverride = patch && typeof patch === 'object' ? patch : null; },
  getSerialCache() { return { ...serialCache }; },
  resolveSerial,
  pickSerial,
  parseUiXml,
  parseBounds,
  planCrop,
  clampMaxEdge,
  phoneCfg
};
