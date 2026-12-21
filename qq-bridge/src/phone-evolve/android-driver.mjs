/**
 * phone-evolve · 安卓驱动（把过程动词映射到手机操作）
 *
 * 借鉴 evolution-computer-use（MIT）的轻驱动接口抽象，适配 TARS 的安卓手脚：
 * 兼容 `phone-adb.js`（`openApp` / `dump` / `tapIndex` / `typeText` / `back`）、
 * `phone-remote.js`（AutoX `setText` 中文输入、`brief`）与后续 `phone-freedom.mjs`
 * 的同名接口。底层驱动从外部注入，本文件**不直接碰 adb / 网络**，纯编排 + 护栏。
 *
 * 四条护栏（每个动作前后都走一遍）：
 *   1. `signal.aborted` 急停：动作前先看、await 回来再看，已急停立刻结构化返回，不继续下一步；
 *   2. `require` 设备校验：`platform` 必须 android；`serial` 要求则必须与驱动声明的一致，
 *      驱动没声明 serial 时**拒绝猜设备**（承 S1 真机教训）；
 *   3. 锚点只认 resId / desc / text（见 format.mjs），没有任何像素坐标入口；
 *   4. 所有失败都返回 `{ ok:false, code, error, snapshot }`，不抛异常给回放主路径。
 */

import { matchAnchorInUiTree, describeAnchor, summarizeElements, PRESS_KEYS, SWIPE_DIRECTIONS } from './format.mjs';

/** 底层驱动 → 本适配器的方法别名表（后写优先，但只取第一个存在的函数）。 */
const ALIASES = Object.freeze({
  openApp: ['openApp', 'open', 'launch'],
  dump: ['dumpUiTree', 'dump', 'uiTree', 'dumpTree'],
  tapIndex: ['tapIndex', 'tap'],
  longPressIndex: ['longPressIndex', 'longPress'],
  swipe: ['swipeByDirection', 'swipe'],
  typeText: ['typeText', 'inputText', 'setText'],
  pressKey: ['pressKey', 'keyEvent', 'press'],
  back: ['back'],
  home: ['home', 'goHome', 'pressHome', 'homeScreen'],
  brief: ['brief', 'screenBrief', 'summarize']
});

function pickMethod(driver, names) {
  for (const name of names) {
    if (typeof driver?.[name] === 'function') return driver[name].bind(driver);
  }
  return null;
}

function resolveAdapter(driver) {
  if (!driver || typeof driver !== 'object') {
    throw new TypeError('createAndroidDriver 需要注入底层驱动对象');
  }
  const adapter = {};
  for (const [key, names] of Object.entries(ALIASES)) adapter[key] = pickMethod(driver, names);
  // 底层同名不同签名：phone-remote 有 longPressIndex(index, ms) / swipeByDirection(dir, ms)；
  // phone-adb 只有 longPress({index,durationMs}) / swipe(dir)。这里收敛成同一签名，
  // 绝不把像素坐标从过程层传下去。
  if (typeof driver.longPressIndex === 'function') {
    adapter.longPressIndex = (index, ms) => driver.longPressIndex(index, ms);
  } else if (typeof driver.longPress === 'function') {
    adapter.longPressIndex = (index, ms) => driver.longPress({ index, durationMs: ms });
  }
  if (typeof driver.swipeByDirection === 'function') {
    adapter.swipe = (direction, ms) => driver.swipeByDirection(direction, ms);
  } else if (typeof driver.swipe === 'function') {
    adapter.swipe = (direction) => driver.swipe(direction);
  }
  if (!adapter.dump) throw new TypeError('底层驱动缺少 dumpUiTree / dump（读界面树是回放的最低要求）');
  if (!adapter.tapIndex) throw new TypeError('底层驱动缺少 tapIndex / tap（没有点按能力无法回放）');
  return adapter;
}

function msgOf(error) {
  return error?.message ?? String(error);
}

/**
 * 一屏摘要（**不含坐标**）。失败诊断与 `brief` 共用这一份形状。
 * @param {{ok?:boolean, elements?:Array, package?:string, serial?:string}} dumpResult
 */
export function snapshotOfTree(dumpResult, { max = 8 } = {}) {
  const elements = Array.isArray(dumpResult?.elements) ? dumpResult.elements : [];
  const { count, top } = summarizeElements(elements, { max });
  return {
    package: String(dumpResult?.package ?? ''),
    serial: String(dumpResult?.serial ?? ''),
    count,
    top: top.map((t) => t.label)
  };
}

/** 元素上可读的文字（extract 用）。 */
export function nodeValue(node) {
  return String(node?.text ?? node?.desc ?? node?.label ?? '').trim();
}

function normalizeDump(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'dump_failed', error: '底层驱动没有返回界面树' };
  }
  if (raw.ok === false) {
    return { ok: false, code: 'dump_failed', error: String(raw.error ?? '读界面树失败') };
  }
  const elements = Array.isArray(raw.elements) ? raw.elements : Array.isArray(raw.nodes) ? raw.nodes : [];
  return {
    ok: true,
    elements,
    package: String(raw.package ?? raw.pkg ?? ''),
    activity: String(raw.activity ?? raw.activityName ?? raw.topActivity ?? ''),
    secureWindow: raw.secureWindow === true || raw.flagSecure === true,
    serial: String(raw.serial ?? ''),
    webviewLeaf: !!raw.webviewLeaf,
    hint: raw.hint ? String(raw.hint) : ''
  };
}

/**
 * 建安卓驱动。
 * @param {object} opts
 * @param {object} opts.driver 底层驱动（phone-adb / phone-remote / phone-freedom）
 * @param {string} [opts.serial] 当前设备 serial（用于 require 校验；不传则视为未声明）
 * @param {AbortSignal|null} [opts.signal] 急停信号
 * @param {object|null} [opts.require] 设备要求（也可运行时 bindRequirement）
 * @param {number} [opts.pollMs] wait 轮询间隔
 * @param {number} [opts.defaultTimeoutMs] wait 默认超时
 * @param {Function} [opts.log]
 */
export function createAndroidDriver({
  driver,
  serial = '',
  signal = null,
  require: required = null,
  pollMs = 250,
  defaultTimeoutMs = 5000,
  log = () => {}
} = {}) {
  const adapter = resolveAdapter(driver);
  let signalRef = signal;
  let requiredRef = required && typeof required === 'object' ? required : null;

  function abortState() {
    if (!signalRef?.aborted) return null;
    const reason = signalRef.reason;
    const reasonText = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
    return {
      ok: false,
      aborted: true,
      code: 'aborted',
      error: `已急停（AbortSignal）${reasonText ? `：${reasonText}` : ''}`,
      action: 'abort'
    };
  }

  function checkRequirement(req) {
    if (!req || typeof req !== 'object') return { ok: true };
    const platform = req.platform ?? 'android';
    if (platform !== 'android') {
      return {
        ok: false,
        code: 'platform_mismatch',
        error: `过程要求 platform=${platform}，本驱动只支持 android`
      };
    }
    const want = String(req.serial ?? '').trim();
    if (!want) return { ok: true };
    const have = String(serialRef ?? '').trim();
    if (!have) {
      return {
        ok: false,
        code: 'device_unknown',
        error: `过程绑定设备 ${want}，但驱动未声明 serial —— 拒绝猜设备（防打错真机）`
      };
    }
    if (have !== want) {
      return {
        ok: false,
        code: 'device_mismatch',
        error: `设备错配：过程要求 ${want}，当前驱动是 ${have}`
      };
    }
    return { ok: true };
  }

  let serialRef = String(serial ?? '');

  /** 动作入口统一的「急停 + 设备」前置检查；返回 null 表示可以继续。 */
  function preflight(action) {
    const aborted = abortState();
    if (aborted) return { ...aborted, action };
    const req = checkRequirement(requiredRef);
    if (!req.ok) return { ...req, action };
    return null;
  }

  function postflight(action) {
    const aborted = abortState();
    if (!aborted) return null;
    return { ...aborted, action };
  }

  function asResult(raw, extra) {
    if (!raw || typeof raw !== 'object') {
      return { ok: false, code: 'driver_no_result', error: '底层驱动没有返回结果', ...extra };
    }
    if (raw.ok === false) {
      return { ...raw, ok: false, ...extra, error: String(raw.error ?? '底层动作失败') };
    }
    return { ...raw, ok: true, ...extra };
  }

  async function dump() {
    const blocked = preflight('dump');
    if (blocked) return blocked;
    try {
      const normalized = normalizeDump(await adapter.dump());
      if (!normalized.ok) return normalized;
      const after = postflight('dump');
      return after || normalized;
    } catch (error) {
      return { ok: false, code: 'dump_failed', error: `读界面树失败：${msgOf(error)}` };
    }
  }

  async function brief() {
    const blocked = preflight('brief');
    if (blocked) return blocked;
    try {
      if (adapter.brief) {
        const raw = await adapter.brief();
        const after = postflight('brief');
        if (after) return after;
        const result = asResult(raw, { action: 'brief' });
        if (result.ok) {
          result.package = String(result.package ?? '');
          result.count = Number(result.count ?? 0);
          result.top = Array.isArray(result.top) ? result.top.slice(0, 8) : [];
        }
        return result;
      }
      const tree = await dump();
      if (!tree.ok) return { ...tree, action: 'brief' };
      const { count, top } = summarizeElements(tree.elements);
      return {
        ok: true,
        action: 'brief',
        package: tree.package,
        count,
        top: top.map((t) => t.label),
        hint: '以上只是摘要（无坐标）；要继续操作先 dump'
      };
    } catch (error) {
      return { ok: false, code: 'brief_failed', error: `取屏摘要失败：${msgOf(error)}` };
    }
  }

  async function open(pkg) {
    const blocked = preflight('open');
    if (blocked) return blocked;
    const name = String(pkg ?? '').trim();
    if (!name) return { ok: false, code: 'missing_pkg', error: 'open 缺少包名', action: 'open' };
    if (!adapter.openApp) {
      return { ok: false, code: 'unsupported', error: '底层驱动没有 openApp，无法开应用', action: 'open' };
    }
    try {
      const r = asResult(await adapter.openApp(name), { action: 'open', package: name });
      const after = postflight('open');
      return after || r;
    } catch (error) {
      return { ok: false, code: 'open_failed', error: `打开 App 失败：${msgOf(error)}`, action: 'open' };
    }
  }

  async function click(anchor) {
    const blocked = preflight('click');
    if (blocked) return blocked;
    const tree = await dump();
    if (!tree.ok) return { ...tree, action: 'click' };
    const match = matchAnchorInUiTree(tree.elements, anchor);
    if (!match.ok) {
      return {
        ok: false,
        code: match.code === 'invalid_anchor' ? 'invalid_anchor' : 'anchor_not_found',
        action: 'click',
        anchor: describeAnchor(anchor),
        error: `找不到锚点 ${describeAnchor(anchor)}`,
        snapshot: snapshotOfTree(tree)
      };
    }
    const index = Number(match.node.index);
    if (!Number.isInteger(index) || index < 1) {
      return {
        ok: false,
        code: 'bad_element_index',
        action: 'click',
        anchor: describeAnchor(anchor),
        error: `命中的元素没有可用 index（${match.node.index}）`,
        snapshot: snapshotOfTree(tree)
      };
    }
    try {
      const r = asResult(await adapter.tapIndex(index), {
        action: 'click',
        index,
        matchedBy: match.field,
        label: nodeValue(match.node).slice(0, 60),
        snapshot: snapshotOfTree(tree)
      });
      const after = postflight('click');
      return after || r;
    } catch (error) {
      return {
        ok: false,
        code: 'click_failed',
        action: 'click',
        error: `点按失败：${msgOf(error)}`,
        snapshot: snapshotOfTree(tree)
      };
    }
  }

  async function longPress(anchor, ms = 800) {
    const blocked = preflight('longPress');
    if (blocked) return blocked;
    const tree = await dump();
    if (!tree.ok) return { ...tree, action: 'longPress' };
    const match = matchAnchorInUiTree(tree.elements, anchor);
    if (!match.ok) {
      return {
        ok: false,
        code: match.code === 'invalid_anchor' ? 'invalid_anchor' : 'anchor_not_found',
        action: 'longPress',
        anchor: describeAnchor(anchor),
        error: `找不到长按锚点 ${describeAnchor(anchor)}`,
        snapshot: snapshotOfTree(tree)
      };
    }
    const index = Number(match.node.index);
    if (!Number.isInteger(index) || index < 1) {
      return {
        ok: false,
        code: 'bad_element_index',
        action: 'longPress',
        anchor: describeAnchor(anchor),
        error: `命中的元素没有可用 index（${match.node.index}）`,
        snapshot: snapshotOfTree(tree)
      };
    }
    if (!adapter.longPressIndex) {
      return { ok: false, code: 'unsupported', action: 'longPress', error: '底层驱动没有 longPressIndex / longPress' };
    }
    const durationMs = Number.isInteger(Number(ms)) && Number(ms) >= 100 && Number(ms) <= 2000 ? Number(ms) : 800;
    try {
      const r = asResult(await adapter.longPressIndex(index, durationMs), {
        action: 'longPress',
        index,
        durationMs,
        matchedBy: match.field,
        label: nodeValue(match.node).slice(0, 60),
        snapshot: snapshotOfTree(tree)
      });
      const after = postflight('longPress');
      return after || r;
    } catch (error) {
      return {
        ok: false,
        code: 'long_press_failed',
        action: 'longPress',
        error: `长按失败：${msgOf(error)}`,
        snapshot: snapshotOfTree(tree)
      };
    }
  }

  async function swipe(direction, ms = 300) {
    const blocked = preflight('swipe');
    if (blocked) return blocked;
    const dir = String(direction ?? '').trim().toLowerCase();
    if (!SWIPE_DIRECTIONS.includes(dir)) {
      return {
        ok: false,
        code: 'invalid_direction',
        action: 'swipe',
        error: `滑动方向「${direction ?? ''}」不在白名单 ${SWIPE_DIRECTIONS.join('/')}`
      };
    }
    const durationMs = Number.isInteger(Number(ms)) && Number(ms) >= 100 && Number(ms) <= 2000 ? Number(ms) : 300;
    if (!adapter.swipe) {
      return { ok: false, code: 'unsupported', action: 'swipe', error: '底层驱动没有 swipeByDirection / swipe' };
    }
    try {
      const r = asResult(await adapter.swipe(dir, durationMs), {
        action: 'swipe',
        direction: dir,
        ms: durationMs
      });
      const after = postflight('swipe');
      return after || r;
    } catch (error) {
      return { ok: false, code: 'swipe_failed', action: 'swipe', error: `滑动失败：${msgOf(error)}` };
    }
  }

  async function type(anchor, text) {
    const blocked = preflight('type');
    if (blocked) return blocked;
    const value = typeof text === 'string' ? text : String(text ?? '');
    if (!value.length) {
      return { ok: false, code: 'empty_text', action: 'type', error: '要输入的内容是空的' };
    }
    let clicked = null;
    if (anchor) {
      clicked = await click(anchor);
      if (!clicked.ok) return { ...clicked, action: 'type' };
    }
    if (!adapter.typeText) {
      return { ok: false, code: 'unsupported', action: 'type', error: '底层驱动没有 typeText / setText' };
    }
    try {
      const r = asResult(await adapter.typeText(value), {
        action: 'type',
        typed: [...value].length,
        clicked: clicked ? { index: clicked.index, matchedBy: clicked.matchedBy } : null
      });
      const after = postflight('type');
      return after || r;
    } catch (error) {
      return { ok: false, code: 'type_failed', action: 'type', error: `输入失败：${msgOf(error)}` };
    }
  }

  async function press(key) {
    const blocked = preflight('press');
    if (blocked) return blocked;
    const name = String(key ?? '').trim().toUpperCase();
    if (!PRESS_KEYS.includes(name)) {
      return {
        ok: false,
        code: 'invalid_key',
        action: 'press',
        error: `按键「${key ?? ''}」不在白名单 ${PRESS_KEYS.join('/')}`
      };
    }
    if (!adapter.pressKey) {
      return { ok: false, code: 'unsupported', action: 'press', error: '底层驱动没有 pressKey / keyEvent' };
    }
    try {
      const r = asResult(await adapter.pressKey(name), { action: 'press', key: name });
      const after = postflight('press');
      return after || r;
    } catch (error) {
      return { ok: false, code: 'press_failed', action: 'press', error: `按键失败：${msgOf(error)}` };
    }
  }

  async function home() {
    const blocked = preflight('home');
    if (blocked) return blocked;
    if (!adapter.home && !adapter.pressKey) {
      return { ok: false, code: 'unsupported', action: 'home', error: '底层驱动没有 home / pressKey' };
    }
    try {
      const r = adapter.home
        ? asResult(await adapter.home(), { action: 'home' })
        : asResult(await adapter.pressKey('HOME'), { action: 'home', key: 'HOME' });
      const after = postflight('home');
      return after || r;
    } catch (error) {
      return { ok: false, code: 'home_failed', action: 'home', error: `回桌面失败：${msgOf(error)}` };
    }
  }

  async function back() {
    const blocked = preflight('back');
    if (blocked) return blocked;
    if (!adapter.back) {
      return { ok: false, code: 'unsupported', action: 'back', error: '底层驱动没有 back' };
    }
    try {
      const r = asResult(await adapter.back(), { action: 'back' });
      const after = postflight('back');
      return after || r;
    } catch (error) {
      return { ok: false, code: 'back_failed', action: 'back', error: `返回失败：${msgOf(error)}` };
    }
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

  /**
   * 轮询等锚点出现 —— 不硬 sleep（硬等要么慢要么不稳）。
   * 超时返回 `wait_timeout` + 最后一屏摘要，供上层精准诊断。
   */
  async function wait(anchor, timeoutMs = defaultTimeoutMs) {
    const blocked = preflight('wait');
    if (blocked) return blocked;
    const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 0 ? Number(timeoutMs) : defaultTimeoutMs;
    const startedAt = Date.now();
    const deadline = startedAt + limit;
    let attempts = 0;
    let lastSnapshot = null;
    let lastError = '';

    for (;;) {
      const tree = await dump();
      attempts += 1;
      if (tree.ok) {
        lastSnapshot = snapshotOfTree(tree);
        const match = matchAnchorInUiTree(tree.elements, anchor);
        if (match.ok) {
          return {
            ok: true,
            action: 'wait',
            found: true,
            index: Number(match.node.index),
            matchedBy: match.field,
            label: nodeValue(match.node).slice(0, 60),
            attempts,
            waitedMs: Date.now() - startedAt,
            anchor: describeAnchor(anchor)
          };
        }
        lastError = match.reason;
      } else if (tree.code === 'aborted') {
        return tree;
      } else {
        lastError = tree.error;
      }

      const aborted = postflight('wait');
      if (aborted) return aborted;
      if (Date.now() >= deadline) {
        return {
          ok: false,
          code: 'wait_timeout',
          action: 'wait',
          anchor: describeAnchor(anchor),
          attempts,
          waitedMs: Date.now() - startedAt,
          error: `等了 ${Date.now() - startedAt}ms 仍没出现锚点 ${describeAnchor(anchor)}${lastError ? `（${lastError}）` : ''}`,
          snapshot: lastSnapshot
        };
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }

  /** 单次校验：只看一眼，不轮询。`found:false` 由上层按 K 算法判失败/容忍。 */
  async function check(anchor) {
    const blocked = preflight('check');
    if (blocked) return blocked;
    const tree = await dump();
    if (!tree.ok) return { ...tree, action: 'check' };
    const match = matchAnchorInUiTree(tree.elements, anchor);
    return {
      ok: true,
      action: 'check',
      found: match.ok,
      anchor: describeAnchor(anchor),
      matchedBy: match.ok ? match.field : '',
      node: match.ok ? match.node : null,
      value: match.ok ? nodeValue(match.node) : '',
      snapshot: snapshotOfTree(tree)
    };
  }

  /** 读一个元素的文字。`found:false` 或空文字都交给上层按 K 算法判。 */
  async function extract(anchor) {
    const blocked = preflight('extract');
    if (blocked) return blocked;
    const tree = await dump();
    if (!tree.ok) return { ...tree, action: 'extract' };
    const match = matchAnchorInUiTree(tree.elements, anchor);
    return {
      ok: true,
      action: 'extract',
      found: match.ok,
      anchor: describeAnchor(anchor),
      matchedBy: match.ok ? match.field : '',
      value: match.ok ? nodeValue(match.node) : '',
      node: match.ok ? match.node : null,
      snapshot: snapshotOfTree(tree)
    };
  }

  const api = {
    platform: 'android',
    get serial() {
      return serialRef;
    },
    get signal() {
      return signalRef;
    },
    setSignal(next) {
      signalRef = next || null;
      return api;
    },
    setSerial(next) {
      serialRef = String(next ?? '');
      return api;
    },
    bindRequirement(req) {
      requiredRef = req && typeof req === 'object' ? req : null;
      return api;
    },
    verifyRequirement(req = requiredRef) {
      return checkRequirement(req);
    },
    info() {
      return {
        platform: 'android',
        serial: serialRef,
        require: requiredRef,
        methods: Object.keys(ALIASES).filter((k) => !!adapter[k])
      };
    },
    dump,
    brief,
    open,
    click,
    longPress,
    swipe,
    type,
    press,
    wait,
    check,
    extract,
    back,
    home
  };
  return api;
}
