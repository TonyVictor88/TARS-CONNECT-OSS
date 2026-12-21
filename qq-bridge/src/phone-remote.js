// 手机操作（AutoX 无障碍）——桥在 PRoot 里直接用文件队列指挥手机。
//
// 为什么不走 HTTP：TARS-ANYWHERE 服务（127.0.0.1:3120）干的活本质上就是「把动作写成文件」，
// 而桥和 AutoX 在同一台手机上，桥能直接读写 /sdcard/...，绕开服务少一跳、少一个会挂的进程。
//
// 目录契约（与 tars-anywhere / AutoX 共享，双方都按这个读写）：
//   <dataDir>/cmd/<uuid>.json   桥写，AutoX 每 400ms 取一条
//   <dataDir>/done/<uuid>.json  AutoX 执行完挪进来，追加 ok / error / doneAt（dump 还有 data）
//   <dataDir>/shot.jpg          AutoX 约 900ms 覆盖写一张
//   <dataDir>/state.json        AutoX 心跳 {"ts":<ms>,"screen":{...},"ok":true}
//
// 硬约束：
//   1. 任何方法都不抛异常，失败一律返回 {ok:false,error}（调用方直接回给模型）。
//   2. 动作文件必须原子落盘（先写 .tmp 再 rename），否则 AutoX 会读到半个 JSON。
//   3. id 只由 crypto.randomUUID() 生成并校验 36 位 uuid 形状，路径一律 path.join，
//      调用方给的坐标/文本进不了文件路径 —— 不存在路径注入。
//   4. 超时要把 cmd 文件删掉：AutoX 掉线时不能留一整队过期动作慢慢堆。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// W35-P2-C：自由度策略 / 红线黑名单 / 急停都由 phone-freedom 提供（本层只做前置闸，不另发明规则）。
import { checkFreedomSafety, FREEDOM_MODES, DEFAULT_POLICY_MODE } from './phone-freedom.mjs';

const DEFAULT_DATA_DIR = '/sdcard/tars-anywhere';
const DEFAULT_TIMEOUT_MS = 8000;
/** 需要过急停 + 自由度闸的动作（读类 dump/screenshot 不受急停影响，否则急停后没法看屏复位）。 */
const WRITE_ACTIONS = new Set(['tap', 'longPress', 'swipe', 'drag', 'text', 'key', 'openApp']);
// 界面节点树比单次点击慢，给 dump 多两秒（大列表/网页类应用更深）。
const DUMP_TIMEOUT_MS = 10000;
const POLL_MS = 150;
// 心跳超过 5 秒没更新就认为 AutoX 不在跑（它每 400ms 取一次队列）。
const AGENT_ALIVE_MS = 5000;
// uuid v4 的字符串形态；只有这个形状的 id 才允许拼进路径（防路径注入）。
const ID_RE = /^[0-9a-f-]{36}$/;
const PAGE_TEXT_MAX = 4000;
// 拿不到 state.json 时的兜底分辨率。**这台设备是 SM-F731U / 1080×2640**（实测），
// 旧兜底（1080×1920 那一档）会让方向滑动的起手点算在屏高的 72%（≈1382px），在 2640 高的
// 屏上偏上、滑动距离也短一截 —— 见 swipeByDirection。
const FALLBACK_SCREEN = { w: 1080, h: 2640 };
const SWIPE_DIRS = ['up', 'down', 'left', 'right'];
// 方向滑动的起止比例：避开状态栏/手势区，也不从正中间起划（有些列表要长划才动）。
const SWIPE_RATIO_NEAR = 0.72;
const SWIPE_RATIO_FAR = 0.28;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms > 0 ? ms : 0));

// 错误对象尽量给一句话，别把整段栈丢给模型。
function errText(e) {
  if (e && typeof e.message === 'string' && e.message) return e.message;
  return String(e);
}

export function createPhoneRemote({
  dataDir = DEFAULT_DATA_DIR,
  log = () => {},
  appWhitelist = [],
  // W35-P2-C：策略 / 急停 / Shizuku 一律可注入；缺省 policyMode='allowlist' 不改变既有行为。
  policyMode = DEFAULT_POLICY_MODE,
  brakeSignal = null,
  shizukuRunner = null,
  sendTimeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const safeLog = typeof log === 'function' ? log : () => {};
  let root = '';
  try {
    root = path.resolve(String(dataDir || DEFAULT_DATA_DIR));
  } catch {
    root = '';
  }

  const cmdDir = root ? path.join(root, 'cmd') : '';
  const doneDir = root ? path.join(root, 'done') : '';
  const shotPath = root ? path.join(root, 'shot.jpg') : '';
  const statePath = root ? path.join(root, 'state.json') : '';
  const BAD_ROOT = { ok: false, error: 'bad_data_dir' };
  const mode = FREEDOM_MODES.includes(policyMode) ? policyMode : DEFAULT_POLICY_MODE;
  const defaultTimeoutMs = Number.isFinite(Number(sendTimeoutMs)) && Number(sendTimeoutMs) > 0
    ? Number(sendTimeoutMs)
    : DEFAULT_TIMEOUT_MS;

  /** 急停读数：注入函数 / 控制器 / null；任何读取失败都按「未置位」（读不炸，写再闸）。 */
  function brakeAborted() {
    try {
      if (typeof brakeSignal === 'function') {
        const r = brakeSignal();
        return r === true || (r && typeof r === 'object' && r.aborted === true);
      }
      if (brakeSignal && typeof brakeSignal.isAborted === 'function') {
        return brakeSignal.isAborted() === true;
      }
    } catch {
      return false;
    }
    return false;
  }

  /** 当前前台包名（AutoX 的 state.json 里给了就取；没给就空，不猜）。 */
  function currentForegroundPkg() {
    const st = readJsonQuiet(statePath);
    if (!st || typeof st !== 'object') return '';
    const raw = st.pkg ?? st.package ?? st.foregroundPkg ?? '';
    return String(raw || '').trim().slice(0, 200);
  }

  /** 写动作统一前置闸：急停 → 自由度红线。返回 null 表示放行。 */
  function preflight(action, args = {}) {
    if (brakeAborted()) {
      safeLog('[phone-remote] 急停已置位，拦截 ' + action);
      return {
        ok: false,
        blocked: true,
        reasonCode: 'emergency_brake',
        requiresOwnerApproval: false,
        reason: '急停已置位，动作已中止',
      };
    }
    const safety = checkFreedomSafety({
      mode,
      action,
      pkg: args.pkg,
      appName: args.appName,
      text: args.text,
      command: args.command,
      path: args.path,
      foregroundPkg: currentForegroundPkg(),
    });
    if (safety.blocked === true) {
      safeLog('[phone-remote] 红线拦截 ' + action + ' reasonCode=' + safety.reasonCode);
      return safety;
    }
    return null;
  }

  // 缺陷 1（P0）：安卓通道的 openApp 此前**一处校验都没有** —— 传任意已装包名就真的开起来，
  // 等于绕过全部应用边界。白名单来源必须与 adb 通道**同一份**（socialV2.phone.appWhitelist，
  // 见 bridge 的 getPhoneRemote），不在这里另发明一套。
  // 桥上以 getter 形式注入（配置热更新后立刻生效）；传数组则按快照用。
  // **取不到就是空表，空表 = 全拒** —— 绝不保留「没配就放行」这条后门。
  function appWhitelistNow() {
    try {
      const raw = typeof appWhitelist === 'function' ? appWhitelist() : appWhitelist;
      return Array.isArray(raw) ? raw.map((s) => String(s).trim()).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  // cmd/ 与 done/ 可能第一次用时还不存在（AutoX 那边也会建，但不能指望它）。
  function ensureDirs() {
    fs.mkdirSync(cmdDir, { recursive: true });
    fs.mkdirSync(doneDir, { recursive: true });
  }

  // 原子写：.tmp 写满再 rename。rename 覆盖失败（某些文件系统/Windows 语义）就删目标再来，
  // 再失败就退回直接写正本 —— 宁可有一次非原子写，也不能让动作发不出去。
  function writeAtomic(file, text) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, text, { encoding: 'utf8' });
    try {
      fs.renameSync(tmp, file);
      return;
    } catch {
      // 落到下面的「删目标重试」
    }
    try {
      fs.unlinkSync(file);
    } catch {}
    try {
      fs.renameSync(tmp, file);
    } catch {
      fs.writeFileSync(file, text, { encoding: 'utf8' });
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }

  // 读不到 / 半截 JSON 一律当「还没好」，由轮询继续等（AutoX 正常是整文件 rename，不会半截）。
  function readJsonQuiet(file) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      if (!raw) return null;
      const obj = JSON.parse(raw);
      return obj && typeof obj === 'object' ? obj : null;
    } catch {
      return null;
    }
  }

  // 日志只记动作与参数；文本类动作只记长度，不把用户输入抄进日志。
  function describe(action, args) {
    if (action === 'text') return 'len=' + String(args.text || '').length;
    if (action === 'key') return 'key=' + args.key;
    if (action === 'openApp') return 'pkg=' + args.pkg;
    if (action === 'tap' || action === 'longPress') return `x=${args.x} y=${args.y}`;
    if (action === 'swipe' || action === 'drag') return `x=${args.x} y=${args.y} -> ${args.x2},${args.y2} ms=${args.ms}`;
    return '';
  }

  async function send(action, args = {}, timeoutMs = defaultTimeoutMs) {
    let id = '';
    try {
      if (!root) return BAD_ROOT;
      if (WRITE_ACTIONS.has(String(action))) {
        const gate = preflight(String(action), args);
        if (gate) return gate;
      }
      ensureDirs();
      id = crypto.randomUUID();
      if (!ID_RE.test(id)) return { ok: false, error: 'bad_id' };

      const record = { id, action: String(action), ...args, ts: Date.now() };
      const cmdPath = path.join(cmdDir, id + '.json');
      const donePath = path.join(doneDir, id + '.json');
      writeAtomic(cmdPath, JSON.stringify(record));
      safeLog('[phone-remote] ' + action + ' ' + describe(action, args));

      const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
      while (Date.now() < deadline) {
        const rec = readJsonQuiet(donePath);
        if (rec) {
          if (rec.ok === true) return { ok: true, data: rec.data };
          return { ok: false, error: rec.error || 'agent_error' };
        }
        await sleep(Math.min(POLL_MS, deadline - Date.now()));
      }

      // 超时：删掉没人取走的命令，别让 AutoX 掉线后积一队过期动作。
      try {
        fs.unlinkSync(cmdPath);
      } catch {}
      return { ok: false, error: 'timeout', id };
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  }

  // 纯读：心跳 + 5 秒内算活着。state.json 的 ts 缺失时退到文件 mtime。
  //
  // 缺陷 4（假离线）：这台设备上 /sdcard/tars-anywhere/state.json **根本不存在**（AutoX 只写
  // cmd/done），旧实现直接回 {ok:false,error:'no_state'}，桥把它翻译成「AutoX 通道不可用」，
  // 于是 phone_status 恒 running:false —— 可 dump 明明是好的。她会以为手机挂了，从此不敢操作。
  // 现在 no_state / state_invalid / 心跳过期 三种情况都走**探活**：真发一条 dump，能拿回节点
  // 就算活着；no_state 降级成回执里的 warn 字段（不是致命错误），只有探活也失败才 ok:false。
  async function status() {
    try {
      if (!root) return BAD_ROOT;
      let st = null;
      try {
        st = fs.statSync(statePath);
      } catch {
        st = null;
      }
      const obj = st ? readJsonQuiet(statePath) : null;
      let warn = '';
      if (st && obj) {
        const ts = Number(obj.ts);
        const base = Number.isFinite(ts) && ts > 0 ? ts : st.mtimeMs;
        const ageMs = Math.max(0, Date.now() - base);
        if (ageMs < AGENT_ALIVE_MS) return { ok: true, alive: true, ts: base, ageMs, state: obj };
        warn = 'state_stale';
      } else {
        warn = st ? 'state_invalid' : 'no_state';
      }
      const probe = await dump();
      const nodes = probe.ok && probe.data && Array.isArray(probe.data.nodes) ? probe.data.nodes : null;
      if (nodes && nodes.length) {
        return {
          ok: true,
          alive: true,
          probe: 'dump',
          warn,
          ts: 0,
          ageMs: 0,
          state: { ok: true, screen: probe.data.screen ?? null, nodes: nodes.length }
        };
      }
      return {
        ok: false,
        error: warn + '_probe_failed',
        warn,
        probeError: probe.ok ? 'no_nodes' : String(probe.error || 'agent_error')
      };
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  }

  // 纯读：只指路 + 报新鲜度，不传图（传不传由桥上层的体积/配额闸决定）。
  async function screenshot() {
    try {
      if (!root) return BAD_ROOT;
      let st;
      try {
        st = fs.statSync(shotPath);
      } catch {
        return { ok: false, error: 'no_shot' };
      }
      if (!st.isFile() || st.size <= 0) return { ok: false, error: 'no_shot' };
      return {
        ok: true,
        path: shotPath,
        mtimeMs: st.mtimeMs,
        ageMs: Math.max(0, Date.now() - st.mtimeMs)
      };
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  }

  async function tap(x, y) {
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return { ok: false, error: 'bad_coords' };
    return send('tap', { x: Math.round(px), y: Math.round(py) });
  }

  // 兼容旧工具名（bridge 里的 phone_tap_xy）。
  async function tapXy(x, y) {
    return tap(x, y);
  }

  // 缺陷 2（100% 死工具）：`phone_tap` 的 MCP schema 只收 index、不收 x/y，而这条通道只认 x/y，
  // 两边对不上 → 该工具永远 400。修法选「让 index 通道真的能用」（而不是标废弃）：
  // 先 dump 一次、按节点 bounds 折算中心点再点。理由是工具的**唯一入参就是 index**，
  // 标废弃等于让 phone_tap 永久消失，而 phone_dump 明明已经回传了 bounds（b:[x1,y1,x2,y2]），
  // 折算一次 dump 的成本（这台设备 <1s）远小于「模型看得见 index 却点不了」的代价。
  // 编号口径必须与桥上 phone_dump 完全一致：**data.nodes 的顶层顺序、从 1 起**（不递归 children），
  // 否则模型看到的 index 与点到的元素会错位 —— 这比报错更难查。
  async function tapIndex(index) {
    const i = Number(index);
    if (!Number.isInteger(i) || i < 1) return { ok: false, error: 'bad_index' };
    const r = await dump();
    if (!r.ok) return r;
    const nodes = r.data && Array.isArray(r.data.nodes) ? r.data.nodes : null;
    if (!nodes) return { ok: false, error: 'no_nodes' };
    const n = nodes[i - 1];
    if (!n) return { ok: false, error: `没有第 ${i} 个元素（当前只有 ${nodes.length} 个）` };
    const box = Array.isArray(n.b) && n.b.length === 4 ? n.b.map(Number) : null;
    // 真机上 AutoX 的 b 并不总是能用的：实测 34 个节点里有 19 个是
    // [0,207,-753,592] 这种 x2<x1 的退化矩形（右对齐控件的坐标），中心点会算到屏幕外去
    // （x=-376）。这种情况**必须拒绝**并把她指向 phone_tap_xy —— 对着屏幕外点一下再回 ok
    // 就是本次审计要根除的「假成功」，比报错更难查。
    const { w, h } = screenSize();
    const sane = box
      && box.every((v) => Number.isFinite(v))
      && box[2] > box[0]
      && box[3] > box[1]
      && box[0] >= 0
      && box[1] >= 0
      && box[2] <= w
      && box[3] <= h;
    if (!sane) {
      const label = String(n.t || n.d || n.text || n.desc || '').trim().slice(0, 20);
      return {
        ok: false,
        error: `第 ${i} 个元素${label ? `（「${label}」）` : ''}的 bounds 不可用：${JSON.stringify(box)}，请用 phone_tap_xy 直接传坐标`
      };
    }
    const x = Math.round((box[0] + box[2]) / 2);
    const y = Math.round((box[1] + box[3]) / 2);
    const res = await tap(x, y);
    if (!res.ok) return res;
    return { ok: true, tapped: `(${x}, ${y})`, index: i, bounds: { x1: box[0], y1: box[1], x2: box[2], y2: box[3] } };
  }

  async function longPress(x, y, ms = 800) {
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return { ok: false, error: 'bad_coords' };
    const d = Number.isFinite(Number(ms)) ? Math.max(1, Math.round(Number(ms))) : 800;
    return send('longPress', { x: Math.round(px), y: Math.round(py), ms: d });
  }

  // 缺陷 6（100% 死工具）：`phone_long_press` 的 MCP schema 同时收 index 与 x/y，但安卓通道
  // 收到 index 直接回 400「不支持 index 长按」，而 AutoX 的 longPress 只认 x/y（没有 index 字段）
  // ⇒ 只要模型按 schema 给 index，这个工具就永远失败。修法与 tapIndex 同源（不改 tapIndex 本身，
  // 只把它的三段结构照抄一遍）：先 dump、按节点 bounds 折算中心点，再交给 longPress 发 x/y。
  // 编号口径同样必须与 phone_dump 一致：data.nodes 顶层顺序、从 1 起（不递归 children）。
  async function longPressIndex(index, ms = 800) {
    const i = Number(index);
    if (!Number.isInteger(i) || i < 1) return { ok: false, error: 'bad_index' };
    const r = await dump();
    if (!r.ok) return r;
    const nodes = r.data && Array.isArray(r.data.nodes) ? r.data.nodes : null;
    if (!nodes) return { ok: false, error: 'no_nodes' };
    const n = nodes[i - 1];
    if (!n) return { ok: false, error: `没有第 ${i} 个元素（当前只有 ${nodes.length} 个）` };
    const box = Array.isArray(n.b) && n.b.length === 4 ? n.b.map(Number) : null;
    // 判据与 tapIndex 逐条一致：真机 34 个节点里 19 个 b 是 [0,207,-753,592] 这种 x2<x1 的退化
    // 矩形，中心点会落到屏幕外（x=-376）。长按对着屏幕外按一下再回 ok 就是「假成功」——
    // 长按比点击更危险（可能触发未知控件的长按菜单 / 拖拽），所以**照样拒绝**，指向 x/y 直传。
    const { w, h } = screenSize();
    const sane = box
      && box.every((v) => Number.isFinite(v))
      && box[2] > box[0]
      && box[3] > box[1]
      && box[0] >= 0
      && box[1] >= 0
      && box[2] <= w
      && box[3] <= h;
    if (!sane) {
      const label = String(n.t || n.d || n.text || n.desc || '').trim().slice(0, 20);
      return {
        ok: false,
        error: `第 ${i} 个元素${label ? `（「${label}」）` : ''}的 bounds 不可用：${JSON.stringify(box)}，该节点没有有效 bounds，请用 x/y 直接长按`
      };
    }
    const x = Math.round((box[0] + box[2]) / 2);
    const y = Math.round((box[1] + box[3]) / 2);
    const res = await longPress(x, y, ms);
    if (!res.ok) return res;
    return { ok: true, pressed: `(${x}, ${y})`, index: i, bounds: { x1: box[0], y1: box[1], x2: box[2], y2: box[3] } };
  }

  async function swipe(x, y, x2, y2, ms = 300) {
    const box = [x, y, x2, y2].map(Number);
    if (!box.every((n) => Number.isFinite(n))) return { ok: false, error: 'bad_coords' };
    const d = Number.isFinite(Number(ms)) ? Math.max(1, Math.round(Number(ms))) : 300;
    return send('swipe', {
      x: Math.round(box[0]),
      y: Math.round(box[1]),
      x2: Math.round(box[2]),
      y2: Math.round(box[3]),
      ms: d
    });
  }

  // 屏幕尺寸：state.json 的 screen{w,h} 优先，拿不到退兜底常量（1080×2640，这台 SM-F731U）。
  // 缺陷 5：旧兜底按 1080×1920 那一档算，swipe{dir:up} 落在 [540,1382,540,538] —— 起手点偏上、距离也短。
  function screenSize() {
    try {
      const obj = readJsonQuiet(statePath);
      const w = Math.round(Number(obj?.screen?.w));
      const h = Math.round(Number(obj?.screen?.h));
      if (Number.isFinite(w) && w > 1 && Number.isFinite(h) && h > 1) return { w, h, from: 'state' };
    } catch {}
    return { w: FALLBACK_SCREEN.w, h: FALLBACK_SCREEN.h, from: 'fallback' };
  }

  // 方向 → 四点。AutoX 只认四个点，工具层只给 up/down/left/right。
  // 几何口径与旧的 swipeBoxForDirection 一致（28%~72%），只是尺寸来源改对了。
  async function swipeByDirection(dir, ms = 300) {
    const d = String(dir ?? '').toLowerCase();
    if (!SWIPE_DIRS.includes(d)) return { ok: false, error: 'bad_dir' };
    const { w, h, from } = screenSize();
    const cx = Math.round(w / 2);
    const cy = Math.round(h / 2);
    const near = Math.round(h * SWIPE_RATIO_NEAR);
    const far = Math.round(h * SWIPE_RATIO_FAR);
    let box;
    if (d === 'up') box = [cx, near, cx, far];
    else if (d === 'down') box = [cx, far, cx, near];
    else if (d === 'left') box = [Math.round(w * 0.8), cy, Math.round(w * 0.2), cy];
    else box = [Math.round(w * 0.2), cy, Math.round(w * 0.8), cy];
    const r = await swipe(box[0], box[1], box[2], box[3], ms);
    if (!r.ok) return r;
    return { ok: true, swipe: box, screen: { w, h }, screenFrom: from };
  }

  async function drag(x, y, x2, y2, ms = 800) {
    const box = [x, y, x2, y2].map(Number);
    if (!box.every((n) => Number.isFinite(n))) return { ok: false, error: 'bad_coords' };
    const d = Number.isFinite(Number(ms)) ? Math.max(1, Math.round(Number(ms))) : 800;
    return send('drag', {
      x: Math.round(box[0]),
      y: Math.round(box[1]),
      x2: Math.round(box[2]),
      y2: Math.round(box[3]),
      ms: d
    });
  }

  async function back() {
    return send('key', { key: 'back' });
  }

  async function home() {
    return send('key', { key: 'home' });
  }

  async function recents() {
    return send('key', { key: 'recents' });
  }

  // 往当前焦点输入框打字：AutoX 走 setText，中文不需要输入法。
  async function typeText(text) {
    try {
      const s = String(text ?? '');
      if (!s) return { ok: false, error: 'empty_text' };
      return send('text', { text: s });
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  }

  async function openApp(pkg) {
    try {
      const p = String(pkg ?? '').trim();
      if (!p) return { ok: false, error: 'bad_pkg' };
      if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(p)) {
        return { ok: false, error: '包名格式不合法（应形如 com.tencent.mobileqq）' };
      }
      // 缺陷 1（P0 安全）：这一行以前**不存在** —— {"package":"com.estrongs.android.pop"} 会真的
      // 开起未授权的 ES 文件浏览器。判据与文案照抄 phone-adb.js 的 openApp（同一份白名单、
      // 同一句话），两条腿不许有宽严差异。
      // full_freedom：默认放行日常 App，只拦不可绕过红线（金融/凭据/破坏性）。
      if (mode === 'full_freedom') {
        const safety = checkFreedomSafety({ mode, action: 'openApp', pkg: p });
        if (safety.blocked === true) return safety;
        return send('openApp', { pkg: p });
      }
      const allow = appWhitelistNow();
      if (!allow.includes(p)) {
        return { ok: false, error: `「${p}」不在白名单，拒绝打开（可用：${allow.join(' / ') || '空'}）` };
      }
      return send('openApp', { pkg: p });
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  }

  // 界面节点树，data.nodes 是树根数组（子节点在 children / nodes 里）。
  async function dump() {
    return send('dump', {}, DUMP_TIMEOUT_MS);
  }

  // 把 dump 里的文本拼成一段可读文字：去空、去重、上限 4000 字。
  // 缺陷 3（假成功）：AutoX 的 dump 给的是 **t / d**（节点形如
  // {"t":"设置","d":"设置","c":"TextView","b":[...],"k":true}），旧代码只读 text/desc，
  // 于是永远 chars:0,count:0 却回 ok:true。现在按 t/d 读，**并兼容 text/desc**（老格式不断）。
  async function pageText() {
    try {
      const r = await dump();
      if (!r.ok) return r;
      const nodes = r.data && Array.isArray(r.data.nodes) ? r.data.nodes : null;
      if (!nodes) return { ok: false, error: 'no_nodes' };

      const seen = new Set();
      const parts = [];
      const walk = (list) => {
        for (const n of list) {
          if (!n || typeof n !== 'object') continue;
          for (const key of ['t', 'd', 'text', 'desc']) {
            const v = n[key];
            if (typeof v !== 'string') continue;
            const t = v.trim();
            if (!t || seen.has(t)) continue;
            seen.add(t);
            parts.push(t);
          }
          for (const key of ['children', 'nodes']) {
            if (Array.isArray(n[key])) walk(n[key]);
          }
        }
      };
      walk(nodes);

      const text = parts.join(' | ').slice(0, PAGE_TEXT_MAX);
      // 有节点但一个字的文本都没有 —— 这不是「成功」，别用 ok:true 骗上层（假成功就是这次审计
      // 最想根除的东西）。空屏（桌面/纯图形界面）是正常状态，所以给 ok:true + warn。
      return { ok: true, text, count: parts.length, warn: parts.length ? '' : 'no_text_in_nodes' };
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  }

  // W45：pressKey 是 keyevent 的收敛版 —— 只放行 back / home / recents。
  // 「接收任意键名」看着方便，实则是把音量键、电源键、拨号键都交出去的后门，这里必须白名单。
  async function pressKey(key) {
    const k = String(key ?? '').trim().toLowerCase();
    const KEYS = ['back', 'home', 'recents'];
    if (!KEYS.includes(k)) return { ok: false, error: `bad_key（只允许 ${KEYS.join(' / ')}）` };
    return send('key', { key: k });
  }

  // W45：brief = 一屏速读。与 pageText 同一份节点树抽取，上层只要那段字（带 count/warn 便于判空屏）。
  async function brief() {
    return pageText();
  }

  return {
    // W35-P2-C：策略模式、急停控制器只读引用（桥侧 /api/phone/cancel-run 直接 trip）。
    policyMode: mode,
    brake: brakeSignal,
    shizuku: shizukuRunner,
    send,
    status,
    screenshot,
    tap,
    tapXy,
    tapIndex,
    longPress,
    longPressIndex,
    swipe,
    swipeByDirection,
    drag,
    back,
    home,
    recents,
    typeText,
    openApp,
    dump,
    pageText,
    // W45：过程驱动补充的两个方法（bridgeProcedureDriver 的 autox 分支要用）。
    pressKey,
    brief
  };
}
