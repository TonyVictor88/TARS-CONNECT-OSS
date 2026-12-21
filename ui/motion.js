/**
 * motion.js — TARS-CONNECT 二阶弹簧动效引擎（原生 ES Module）
 *
 * 数学形式与参数取值搬用自 LUMEN 框架：
 *   https://github.com/Xulijun180/LUMEN （C 语言 128×64 OLED 框架，AGPL-3.0）
 * 本项目仅搬用其二阶系统的数学形式与令牌参数取值，未复制其 C 源码；
 * 若后续引入 LUMEN 代码本体，须遵守 AGPL-3.0 许可。
 *
 * 二阶系统带零点： y + k1·y' + k2·y'' = x + k3·x'
 *   k1 = 2z/w, k2 = 1/w², k3 = r·z/w, w = 2πf
 *   f = 速度(Hz)  z = 阻尼比  r = 初始响应
 *   r > 0 第一帧即响应；r < 0 先反向蓄力；r = 0 纯弹簧。
 *
 * 核心能力：目标可随时改变，弹簧保留当前速度 —— 动画打一半反向要连续，不跳。
 */

'use strict';

/* ---- 工程常量（口径同 LUMEN lm_config.h / lm_anim.c） ------------------ */

const TAU = Math.PI * 2;

/** 积分器子步率（Hz）：每帧按此率切分子步，保证显式积分稳定。 */
const SPRING_HZ = 240;

/** 帧 dt 上限（秒）：掉帧 / 切后台回来不炸。 */
const MAX_DT = 0.05;

/** 静止阈值（值单位，≈px）：残差低于它 snap 到目标，避免阻尼尾巴在亚像素上抖。 */
const EPS = 0.5;

/** 速度静止阈值（值单位/s）：照抄 LUMEN eps·8。 */
const EPS_V = EPS * 8;

/** 速度倍率允许区间，默认 1.0；倍率作用于 f。 */
const SPEED_MIN = 0.5;
const SPEED_MAX = 1.5;
const SPEED_DEFAULT = 1.0;

/** 由设计参数 (f, z, r) 推导方程系数。speed 倍率作用于 f。 */
function coeffs(f, z, r) {
  const w = TAU * f;
  return {
    k1: (2 * z) / w,
    k2: 1 / (w * w),
    k3: (r * z) / w,
  };
}

/* ---- reduced-motion 检测 ---------------------------------------------- */

/**
 * 检测系统是否开启「减少动态效果」。
 * 成立时 Spring.update 直接落位，不做过渡；无 window / matchMedia 环境降级为 false。
 * @returns {boolean}
 */
export function respectReducedMotion() {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
    } catch {
      return false;
    }
  }
  return false;
}

/* ---- 弹簧实例 ---------------------------------------------------------- */

/**
 * 二阶弹簧。状态：value（输出 y）、vel（y'）、target（输入 x）。
 * 打断安全：set() 只改目标，不清 vel；update 保留当前速度继续积分。
 */
export class Spring {
  /**
   * @param {number} f 速度 Hz
   * @param {number} z 阻尼比
   * @param {number} r 初始响应
   * @param {number} [initial=0] 初始值（value / target 同值起步）
   */
  constructor(f, z, r, initial = 0) {
    this._f = f;
    this._z = z;
    this._r = r;
    this._speed = SPEED_DEFAULT;
    this._co = coeffs(f, z, r);
    this.value = initial;
    this.target = initial;
    this._xp = initial;   // 上一帧输入，用于求 x'（阶跃冲量）
    this.vel = 0;
    this.rest = true;
  }

  /**
   * 设置速度倍率（0.5–1.5，默认 1.0）；倍率作用于 f，重算系数。
   * @param {number} mult
   * @returns {number} 实际生效倍率（已夹到区间内）
   */
  setSpeed(mult) {
    const m = Number.isFinite(mult) ? mult : SPEED_DEFAULT;
    this._speed = Math.min(SPEED_MAX, Math.max(SPEED_MIN, m));
    this._co = coeffs(this._f * this._speed, this._z, this._r);
    return this._speed;
  }

  /** 当前速度倍率。 */
  get speed() {
    return this._speed;
  }

  /**
   * 改目标。目标变化即解除静止；当前速度保留，不做清零。
   * @param {number} target
   */
  set(target) {
    if (target !== this.target) {
      this.target = target;
      this.rest = false;
    }
  }

  /** 追加速度冲量（外力 kick）。 */
  kick(velocity) {
    this.vel += velocity;
    this.rest = false;
  }

  /** 直接落位到指定值（清速度、置静止），用于初始化或强制对齐。 */
  snap(value) {
    this.value = this.target = this._xp = value;
    this.vel = 0;
    this.rest = true;
  }

  /**
   * 推进一帧。
   * @param {number} dt 距上一帧的秒数；内部钳到 MAX_DT（50ms）。
   */
  update(dt) {
    // reduced-motion：直落，不做过渡。
    if (respectReducedMotion()) {
      this.snap(this.target);
      return;
    }
    if (!(dt > 0)) return;
    if (dt > MAX_DT) dt = MAX_DT;

    const x = this.target;
    const xd = (x - this._xp) / dt;   // 阶跃输入 → 经 k3 的冲量
    this._xp = x;
    if (this.rest && xd === 0) return;

    const { k1, k3 } = this._co;
    let k2 = this._co.k2;

    const steps = Math.max(1, Math.ceil(dt * SPRING_HZ));
    const h = dt / steps;

    // 稳定性：k2 不低于显式子步可积分的下限（照抄 LUMEN 口径）。
    const k2min = Math.max((h * h) / 2 + (h * k1) / 2, h * k1);
    if (k2 < k2min) k2 = k2min;

    let y = this.value;
    let v = this.vel;
    for (let i = 0; i < steps; i++) {
      y += h * v;
      v += (h * (x + k3 * xd - y - k1 * v)) / k2;
    }
    this.value = y;
    this.vel = v;

    if (Math.abs(y - x) < EPS && Math.abs(v) < EPS_V) {
      this.value = x;
      this.vel = 0;
      this.rest = true;
    }
  }
}

/* ---- 运动令牌（取值原样搬自 LUMEN lm_anim.c，不许微调） ---------------- */

export const MOTION = {
  SNAPPY:     { f: 3.6, z: 0.82, r:  1.0 },
  CAROUSEL:   { f: 2.6, z: 0.78, r:  1.0 },
  SMOOTH:     { f: 2.2, z: 1.00, r:  0.6 },
  FOLLOW:     { f: 1.9, z: 0.90, r:  0.0 },
  BOUNCY:     { f: 2.8, z: 0.50, r:  1.0 },
  TOGGLE:     { f: 3.2, z: 0.62, r:  1.3 },
  GENTLE:     { f: 1.2, z: 1.00, r:  0.0 },
  ZOOM:       { f: 2.3, z: 0.78, r: -0.8 },
  PRESS:      { f: 6.0, z: 0.45, r:  0.0 },
  WOBBLE:     { f: 9.0, z: 0.22, r:  0.0 },
  EXIT:       { f: 2.8, z: 1.00, r: -0.5 },
  VU_ATTACK:  { f: 9.0, z: 0.75, r:  1.0 },
  VU_RELEASE: { f: 2.4, z: 1.00, r:  0.0 },
  PLATTER:    { f: 0.6, z: 1.00, r:  0.0 },
};

/* ---- 曲线令牌（baked cubic-bezier，与 motion.css 变量一一对应） -------- */

export const CURVES = {
  STANDARD:  'cubic-bezier(0.2, 0, 0, 1)',
  DECEL:     'cubic-bezier(0.05, 0.7, 0.1, 1)',
  ACCEL:     'cubic-bezier(0.3, 0, 0.8, 0.15)',
  OVERSHOOT: 'cubic-bezier(0.34, 1.45, 0.64, 1)',
  INOUT:     'cubic-bezier(0.65, 0, 0.35, 1)',
};

/* ---- 便利构造 ---------------------------------------------------------- */

/**
 * 按令牌名构造弹簧。
 * @param {keyof MOTION} token
 * @param {number} [initial=0]
 * @param {number} [speed=1.0] 速度倍率 0.5–1.5
 * @returns {Spring}
 */
export function spring(token, initial = 0, speed = SPEED_DEFAULT) {
  const m = MOTION[token];
  if (!m) throw new RangeError(`unknown motion token: ${token}`);
  const s = new Spring(m.f, m.z, m.r, initial);
  s.setSpeed(speed);
  return s;
}

/* ---- rAF 驱动器（无 requestAnimationFrame 环境降级为定时器） ---------- */

/**
 * 帧驱动器：优先 requestAnimationFrame；环境缺失时降级为 setTimeout 定频。
 * @param {(dt: number) => void} onTick 每帧回调，dt 为秒（已按 MAX_DT 钳制由 Spring 负责）
 * @param {number} [fps=60] 降级定时器的目标帧率
 * @returns {{ start: () => void, stop: () => void }}
 */
export function createDriver(onTick, fps = 60) {
  const hasRaf = typeof requestAnimationFrame === 'function';
  const hasTimer = typeof setTimeout === 'function';
  if (!hasRaf && !hasTimer) {
    throw new Error('createDriver: neither requestAnimationFrame nor setTimeout available');
  }
  const interval = 1000 / fps;
  let running = false;
  let rafId = 0;
  let timerId = 0;
  let last = 0;

  const frame = (now) => {
    if (!running) return;
    const t = typeof now === 'number' ? now : Date.now();
    const dt = last ? Math.min(MAX_DT, (t - last) / 1000) : 1 / 60;
    last = t;
    onTick(dt);
    if (!running) return;
    if (hasRaf) rafId = requestAnimationFrame(frame);
    else timerId = setTimeout(frame, interval);
  };

  return {
    start() {
      if (running) return;
      running = true;
      last = 0;
      if (hasRaf) rafId = requestAnimationFrame(frame);
      else timerId = setTimeout(frame, interval);
    },
    stop() {
      running = false;
      if (hasRaf) cancelAnimationFrame(rafId);
      else clearTimeout(timerId);
    },
  };
}

/* ---- 侧栏单游标装配（S2 阶段启用；本轮只交付能力，不在任何现有页面调用） ---- */

/**
 * 在侧栏容器内装配一条共享游标：弹簧跟随激活条目纵向位置，打断安全（保留速度）。
 * 发光分层（对齐设计纲领 L3/L2）：
 *   - 移动中：游标与激活项带 L3 peak（class `is-moving`）；
 *   - 落定后 glowIdleMs（默认 120ms，< 纲领 L3 上限 200ms）内衰减到 idle（class `is-idle`）。
 * 注意：本函数不被现有页面调用；配套样式（`.side-cursor` / `--side-glow-idle`）由 S2 阶段落盘。
 *
 * @param {HTMLElement} navEl 侧栏容器（需 position:relative）
 * @param {HTMLElement[]} items 条目元素列表，顺序与激活索引一致
 * @param {{token?: keyof MOTION, glowIdleMs?: number}} [opts]
 * @returns {{ setActive: (index: number) => void, destroy: () => void, cursor: HTMLElement, spring: Spring }}
 */
export function attachCursor(navEl, items, opts = {}) {
  if (!navEl || !Array.isArray(items)) {
    throw new TypeError('attachCursor: navEl and items[] are required');
  }
  const m = MOTION[opts.token || 'SNAPPY'] || MOTION.SNAPPY;
  const glowIdleMs = Number.isFinite(opts.glowIdleMs) ? opts.glowIdleMs : 120;

  const cursor = document.createElement('div');
  cursor.className = 'side-cursor';
  cursor.setAttribute('aria-hidden', 'true');
  navEl.appendChild(cursor);

  const firstTop = items[0] ? items[0].offsetTop : 0;
  const spring = new Spring(m.f, m.z, m.r, firstTop);
  let activeIndex = -1;
  let idleTimer = 0;

  const place = () => { cursor.style.top = spring.value + 'px'; };

  const driver = createDriver((dt) => {
    spring.update(dt);
    place();
    if (spring.rest) {
      driver.stop();
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        cursor.classList.remove('is-moving');
        cursor.classList.add('is-idle');
        const active = items[activeIndex];
        if (active) active.classList.remove('is-moving');
      }, glowIdleMs);
    }
  });

  function setActive(index) {
    activeIndex = index;
    const el = items[index];
    if (!el) return;
    clearTimeout(idleTimer);
    cursor.classList.add('is-moving');
    cursor.classList.remove('is-idle');
    items.forEach((it) => { if (it !== el) it.classList.remove('is-moving'); });
    el.classList.add('is-moving');

    if (respectReducedMotion()) {
      spring.snap(el.offsetTop);
      place();
      driver.stop();
      cursor.classList.remove('is-moving');
      cursor.classList.add('is-idle');
      return;
    }
    spring.set(el.offsetTop);   // 改目标不清速度，连续滑动
    driver.start();
  }

  function destroy() {
    driver.stop();
    clearTimeout(idleTimer);
    cursor.remove();
  }

  place();
  return { setActive, destroy, cursor, spring };
}

export { MAX_DT, EPS, SPRING_HZ };
