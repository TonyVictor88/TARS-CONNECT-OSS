/**
 * phone-evolve · 过程格式与安卓语义锚点解析
 *
 * 移植/改写自 evolution-computer-use（chenkezhen480，MIT）的 `format.ts` 与 `Anchor` 思路：
 * 只保留「过程 = 一串语义步骤」这一层，去掉桌面像素坐标依赖。桌面版靠截图坐标重放，
 * 安卓这边有 uiautomator 的 `resource-id` / `content-desc` / `text`，语义锚点远比坐标稳，
 * 而且省掉每次回放都要截图送模型的成本。
 *
 * 硬规则（本文件负责守住）：
 *   1. 锚点优先级固定为 resId → content-desc → text，**绝不允许退回裸像素坐标**；
 *   2. 锚点里的 text 默认按「子串」匹配，要精确/正则必须显式开 `exact` / `regex`；
 *   3. 正则只在 `regex: true` 时解释，且过长度与嵌套量词白名单（防 ReDoS 拖死桥）；
 *   4. 过程步骤里出现 `x` / `y` 一律判非法 —— 这条分支是安卓，不认桌面坐标。
 *
 * 归属说明：设计来源 evolution-computer-use（MIT）。本文件为适配灰域/TARS 的独立实现，
 * 不含其原始源码；按 MIT 要求保留出处。
 */

/** 安全分级：readonly（只看）/ interactive（可点可输入）/ outward（会对外发东西）。 */
export const SAFETY_LEVELS = Object.freeze(['readonly', 'interactive', 'outward']);

/** 过程 id 白名单：首字符字母数字，后续允许 . _ -，长度 1~64。防路径穿越的第一道闸。 */
export const PROCEDURE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 安卓包名（与 phone-adb.js 的 openApp 校验保持同一形状）。 */
export const APP_PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;

/** 步骤动词白名单。桌面版的 script / 网页动作在这里一律不存在。 */
export const STEP_ACTIONS = Object.freeze([
  'open', // 打开 App
  'click', // 点锚点
  'longPress', // 长按锚点
  'swipe', // 按方向滑动（只认 direction + 可选 ms，不认像素）
  'type', // 往锚点（或当前焦点框）输入
  'press', // 按键
  'wait', // 轮询等锚点出现
  'check', // 校验锚点存在（K 算法：空即失败）
  'extract', // 读锚点文字（K 算法：空即失败）
  'brief', // 取一屏摘要
  'back' // 返回
]);

/** swipe 允许的方向（沿用 phone-remote / phone-adb 的四向口径）。 */
export const SWIPE_DIRECTIONS = Object.freeze(['up', 'down', 'left', 'right']);

/** press 允许的键（只放行不会误伤设备的）。 */
export const PRESS_KEYS = Object.freeze([
  'BACK',
  'HOME',
  'ENTER',
  'MENU',
  'TAB',
  'DEL',
  'SPACE',
  'VOLUME_UP',
  'VOLUME_DOWN'
]);

const MAX_PATTERN_LEN = 200;
const MAX_ANCHOR_FIELD_LEN = 300;
const MAX_TITLE_LEN = 200;
const MAX_STEPS = 200;

/** 明显会炸的正则形状（嵌套量词）。不是完整 ReDoS 检测，只是白名单式的粗筛。 */
const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)[+*{]/;

/**
 * 编译锚点里的正则。返回 RegExp 或 null（null = 非法，调用方按「不匹配」处理）。
 * 只认长度 ≤ 200、能编译、且没有嵌套量词的模式。
 */
export function safeRegex(pattern) {
  const src = String(pattern ?? '');
  if (!src || src.length > MAX_PATTERN_LEN) return null;
  if (NESTED_QUANTIFIER_RE.test(src)) return null;
  try {
    return new RegExp(src, 'i');
  } catch {
    return null;
  }
}

/**
 * 把用户写的锚点规整成内部形状。支持字符串简写（等价 `{ text }`）。
 * 返回对象始终带 `empty` / `invalid` 两个判定位，调用方不用再猜。
 */
export function normalizeAnchor(input) {
  const out = {
    resId: '',
    desc: '',
    text: '',
    className: '',
    exact: false,
    regex: false,
    empty: true,
    invalid: ''
  };
  let raw = input;
  if (typeof raw === 'string') raw = { text: raw };
  if (!raw || typeof raw !== 'object') return out;

  // AutoX 节点简写与标准字段共存：t→text、d→desc、c→className、r/id→resId。
  const anchorAliases = {
    resId: ['resId', 'r', 'id'],
    desc: ['desc', 'd'],
    text: ['text', 't'],
    className: ['className', 'c']
  };
  for (const key of ['resId', 'desc', 'text', 'className']) {
    for (const alias of anchorAliases[key]) {
      const v = raw[alias];
      if (typeof v === 'string' && v.trim()) {
        out[key] = v.trim().slice(0, MAX_ANCHOR_FIELD_LEN);
        break;
      }
    }
  }
  out.exact = raw.exact === true || raw.mode === 'exact';
  out.regex = raw.regex === true || raw.mode === 'regex';
  out.empty = !out.resId && !out.desc && !out.text && !out.className;

  // 正则白名单：只对文本类字段（desc/text/className）生效，resId 永远按字符串比。
  if (out.regex) {
    for (const key of ['desc', 'text', 'className']) {
      if (!out[key]) continue;
      if (!safeRegex(out[key])) {
        out.invalid = `正则非法或过长（${key}=${out[key].slice(0, 40)}）`;
        break;
      }
    }
  }
  return out;
}

/** 锚点是否为空（空锚点不允许进过程，也不允许拿去匹配）。 */
export function anchorIsEmpty(anchor) {
  return normalizeAnchor(anchor).empty;
}

/** 锚点是否合法（空 / 非法正则都算不合法）。 */
export function anchorIsValid(anchor) {
  const a = normalizeAnchor(anchor);
  return !a.empty && !a.invalid;
}

/** 人读的锚点描述，给诊断/日志用。 */
export function describeAnchor(anchor) {
  const a = normalizeAnchor(anchor);
  if (a.empty) return '(空锚点)';
  const parts = [];
  if (a.resId) parts.push(`resId=${a.resId}`);
  if (a.desc) parts.push(`desc${a.regex ? '~/' : a.exact ? '=' : '~'}"${a.desc}"${a.regex ? '/' : ''}`);
  if (a.text) parts.push(`text${a.regex ? '~/' : a.exact ? '=' : '~'}"${a.text}"${a.regex ? '/' : ''}`);
  if (a.className) parts.push(`class~"${a.className}"`);
  return parts.join(' + ');
}

// ── 安卓语义树字段读取 ────────────────────────────────────────────────────
// 与 phone-adb.js `parseUiXml()` 的元素表对齐：resId / desc / text / label / className。
// 只认这些语义字段；bounds 只用于点按中心点计算，绝不参与匹配。

function readField(node, field) {
  if (!node || typeof node !== 'object') return '';
  // AutoX 节点简写（t / d / c / r / id）与标准字段共存，标准字段优先。
  if (field === 'resId') return String(node.resId ?? node.resourceId ?? node.r ?? node.id ?? '').trim();
  if (field === 'desc') {
    return String(node.desc ?? node.contentDesc ?? node['content-desc'] ?? node.d ?? '').trim();
  }
  if (field === 'className') return String(node.className ?? node.class ?? node.c ?? '').trim();
  // text：自己的文字优先；可点容器自己没字时退到 label（parseUiXml 的后代首文字）。
  const own = String(node.text ?? node.t ?? '').trim();
  if (own) return own;
  return String(node.label ?? '').trim();
}

/** 锚点优先级的四个 tier（resId 最高，绝无坐标）。 */
const TIERS = Object.freeze(['resId', 'desc', 'text', 'className']);

function matchResId(value, pattern, exact) {
  if (!value || !pattern) return false;
  if (value === pattern) return true;
  if (exact) return false;
  // 简写白名单：`btn_ok` 可命中 `com.x:id/btn_ok`（只按 :id/ 或 / 边界收尾，防子串误命中）。
  return value.endsWith(`:id/${pattern}`) || value.endsWith(`/${pattern}`);
}

function matchText(value, pattern, { exact, regex }) {
  if (!value || !pattern) return false;
  if (regex) {
    const re = safeRegex(pattern);
    return re ? re.test(value) : false;
  }
  if (exact) return value === pattern;
  return value.toLowerCase().includes(pattern.toLowerCase());
}

/**
 * 在安卓 UI 元素表里按「resId → content-desc → text」优先级找锚点。
 *
 * 注意这里是**分 tier** 扫描：先把所有节点的 resId 比完，再轮到 desc，再轮到 text。
 * 不是「按节点顺序先看谁有字」—— 否则一个文案撞车的邻居会抢走 resId 精准命中的目标。
 *
 * @param {Array<object>} nodes phone-adb `parseUiXml()` 的元素表
 * @param {object|string} anchor 锚点
 * @returns {{ok:boolean, found:boolean, node?:object, field?:string, tier?:string,
 *            value?:string, anchor:object, tried?:string[], reason?:string, count?:number}}
 */
export function matchAnchorInUiTree(nodes, anchor) {
  const list = Array.isArray(nodes) ? nodes : [];
  const a = normalizeAnchor(anchor);
  if (a.empty) return { ok: false, found: false, anchor: a, reason: '锚点为空（至少要 resId / desc / text 之一）' };
  if (a.invalid) return { ok: false, found: false, anchor: a, reason: a.invalid, code: 'invalid_anchor' };

  const tried = [];
  for (const field of TIERS) {
    const pattern = a[field];
    if (!pattern) continue;
    for (const node of list) {
      const value = readField(node, field);
      if (!value) continue;
      const hit = field === 'resId' ? matchResId(value, pattern, a.exact) : matchText(value, pattern, a);
      if (hit) {
        return { ok: true, found: true, node, field, tier: field, value, anchor: a };
      }
    }
    tried.push(field);
  }
  return {
    ok: false,
    found: false,
    anchor: a,
    tried,
    count: list.length,
    reason: `界面树里没有匹配的锚点（按优先级试过 ${tried.join(' → ')}）`
  };
}

/** 一屏元素表的紧凑文本摘要（无坐标），用于失败现场与日志。 */
export function summarizeElements(nodes, { max = 8 } = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  const top = [];
  let prev = '';
  for (const node of list) {
    const label = String(readField(node, 'text') || readField(node, 'desc') || node?.label || '')
      .replace(/\s+/g, ' ')
      .slice(0, 30);
    if (!label || label === prev) continue;
    prev = label;
    top.push({ label, clickable: !!node.clickable, resId: readField(node, 'resId') });
    if (top.length >= max) break;
  }
  return { count: list.length, top };
}

// ── 过程 Schema 校验 ──────────────────────────────────────────────────────

/** 步骤里出现 x/y 一律非法（安卓分支不认桌面像素坐标）。 */
function coordinateError(step, where) {
  for (const key of ['x', 'y']) {
    if (step[key] !== undefined && step[key] !== null && step[key] !== '') {
      return `${where} 不允许携带坐标 ${key}（安卓过程只认语义锚点，不认裸像素）`;
    }
  }
  if (step.anchor && typeof step.anchor === 'object') {
    for (const key of ['x', 'y']) {
      if (step.anchor[key] !== undefined && step.anchor[key] !== null && step.anchor[key] !== '') {
        return `${where} 的 anchor 不允许携带坐标 ${key}（安卓过程只认语义锚点，不认裸像素）`;
      }
    }
  }
  return '';
}

/** 步骤的锚点：显式 `anchor`，或 click/longPress/wait/check/extract 的 `text` 简写。 */
export function stepAnchor(step) {
  if (!step || typeof step !== 'object') return null;
  if (step.anchor && typeof step.anchor === 'object') return step.anchor;
  if (typeof step.anchor === 'string' && step.anchor.trim()) return { text: step.anchor };
  if (
    typeof step.text === 'string' &&
    step.text.trim() &&
    ['click', 'longPress', 'wait', 'check', 'extract'].includes(step.action)
  ) {
    return { text: step.text };
  }
  return null;
}

/**
 * 校验一条过程。返回 `{ ok, errors[] }`，不抛异常（库层直接透传给调用方）。
 */
export function validateProcedure(proc, { requireId = true } = {}) {
  const errors = [];
  const push = (msg) => errors.push(msg);

  if (!proc || typeof proc !== 'object' || Array.isArray(proc)) {
    return { ok: false, errors: ['过程必须是一个对象'] };
  }
  if (requireId) {
    if (typeof proc.id !== 'string' || !proc.id.trim()) push('缺少 id');
    else if (!PROCEDURE_ID_RE.test(proc.id.trim())) push(`id 「${proc.id}」不合法（只允许字母数字 . _ -，且不能以符号开头）`);
  }
  if (typeof proc.title !== 'string' || !proc.title.trim()) push('缺少 title');
  else if (proc.title.length > MAX_TITLE_LEN) push(`title 太长（上限 ${MAX_TITLE_LEN} 字）`);

  if (proc.appPkg !== undefined && proc.appPkg !== null && proc.appPkg !== '') {
    if (typeof proc.appPkg !== 'string' || !APP_PKG_RE.test(proc.appPkg.trim())) {
      push(`appPkg 「${proc.appPkg}」不是合法安卓包名`);
    }
  }

  const safety = proc.safetyLevel ?? 'readonly';
  if (!SAFETY_LEVELS.includes(safety)) push(`safetyLevel 「${safety}」不在白名单 ${SAFETY_LEVELS.join(' / ')}`);

  if (proc.require !== undefined && proc.require !== null) {
    if (typeof proc.require !== 'object' || Array.isArray(proc.require)) push('require 必须是对象');
    else {
      const platform = proc.require.platform ?? 'android';
      if (platform !== 'android') push(`require.platform 只能是 android（收到 ${platform}）`);
      if (proc.require.serial !== undefined && proc.require.serial !== null) {
        if (typeof proc.require.serial !== 'string' || !proc.require.serial.trim()) push('require.serial 必须是非空字符串');
        else if (proc.require.serial.length > 120) push('require.serial 太长');
      }
    }
  }

  if (!Array.isArray(proc.steps) || proc.steps.length === 0) {
    push('steps 必须是非空数组');
  } else if (proc.steps.length > MAX_STEPS) {
    push(`步骤太多（${proc.steps.length}，上限 ${MAX_STEPS}）`);
  } else {
    proc.steps.forEach((step, i) => {
      const where = `第 ${i + 1} 步`;
      if (!step || typeof step !== 'object') return push(`${where} 不是对象`);
      const action = step.action;
      if (!STEP_ACTIONS.includes(action)) {
        return push(`${where} 的 action 「${action}」不在白名单 ${STEP_ACTIONS.join(' / ')}`);
      }
      const coordErr = coordinateError(step, where);
      if (coordErr) push(coordErr);

      const anchor = stepAnchor(step);
      const needsAnchor = ['click', 'longPress', 'wait', 'check', 'extract'].includes(action);
      if (needsAnchor && !anchor) return push(`${where}（${action}）缺少锚点 anchor / text`);
      if (anchor) {
        const a = normalizeAnchor(anchor);
        if (a.empty) push(`${where}（${action}）锚点为空`);
        if (a.invalid) push(`${where}（${action}）${a.invalid}`);
      }
      if (action === 'swipe') {
        const direction = String(step.direction ?? '').trim().toLowerCase();
        if (!SWIPE_DIRECTIONS.includes(direction)) {
          push(`${where}（swipe）direction 只能是 ${SWIPE_DIRECTIONS.join(' / ')}（收到「${step.direction ?? ''}」）`);
        }
        if (step.ms !== undefined && step.ms !== null && step.ms !== '') {
          const ms = Number(step.ms);
          if (!Number.isInteger(ms) || ms < 100 || ms > 2000) {
            push(`${where}（swipe）ms 必须是 100..2000 的整数（收到「${step.ms}」）`);
          }
        }
      }
      if (action === 'type') {
        if (typeof step.text !== 'string' && typeof step.value !== 'string') {
          push(`${where}（type）缺少要输入的文字 text`);
        } else if (String(step.text ?? step.value).length === 0) {
          push(`${where}（type）输入文字不能为空`);
        }
        if (anchor && normalizeAnchor(anchor).empty) push(`${where}（type）锚点为空`);
      }
      if (action === 'open') {
        const pkg = step.pkg ?? proc.appPkg;
        if (!pkg) push(`${where}（open）缺少包名 pkg，过程本身也没有 appPkg`);
        else if (!APP_PKG_RE.test(String(pkg))) push(`${where}（open）包名「${pkg}」不合法`);
      }
      if (action === 'press') {
        const key = String(step.key ?? step.name ?? '').toUpperCase();
        if (!PRESS_KEYS.includes(key)) push(`${where}（press）按键「${step.key ?? step.name ?? ''}」不在白名单 ${PRESS_KEYS.join('/')}`);
      }
      if (action === 'wait' && step.timeoutMs !== undefined) {
        const t = Number(step.timeoutMs);
        if (!Number.isFinite(t) || t < 0) push(`${where}（wait）timeoutMs 必须是非负数`);
      }
      if (step.allowEmpty !== undefined && typeof step.allowEmpty !== 'boolean') {
        push(`${where} 的 allowEmpty 必须是布尔值`);
      }
    });
  }

  if (proc.version !== undefined) {
    if (!Number.isInteger(proc.version) || proc.version < 1) push('version 必须是 ≥1 的整数');
  }

  return { ok: errors.length === 0, errors };
}

/** 建一条空白过程的默认骨架（库/测试用）。 */
export function emptyProcedure(id, title = '') {
  return {
    id,
    title,
    appPkg: '',
    safetyLevel: 'readonly',
    version: 1,
    require: { platform: 'android' },
    steps: [],
    createdAt: 0,
    updatedAt: 0
  };
}
