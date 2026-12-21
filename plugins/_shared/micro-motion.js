/**
 * micro-motion — 插件侧共享微动 helper（设计纲领 §五 S5「数字与仪表」）
 *
 * 真源：docs/界面-OLED发光屏-设计纲领.md §五 S5、docs/动效-LUMEN-映射.md §三。
 * 令牌与积分器全部取自只读依赖 /motion.js（ui/motion.js），本文件不自创曲线：
 *   - VU_ATTACK（f9 z.75 r1）快起 ≈33ms 到 90%，驱动条体上升；
 *   - VU_RELEASE（f2.4 z1 r0）慢落 ≈266ms 到 90%，驱动条体回落；
 *   - SMOOTH（f2.2 z1 r.6）临界阻尼不过冲，驱动 KPI 数字逐位滚动。
 *
 * 纪律：
 *   - 只用于仪表条与数字，不碰日志 TUI 区（ui/tui-log.js 与 .tui-* 保持零动效）；
 *   - 换向用 Spring.kick 过继当前速度（公共 API），位置不跳、速度不丢；
 *   - prefers-reduced-motion 或 <html data-motion="off"> 一律直落，不启动 driver。
 */

import { spring, createDriver, respectReducedMotion } from '/motion.js?v=20261117b';

/** 动效关闭判定：系统减少动态 或 外壳设置档 off。 */
export function motionOff() {
  if (respectReducedMotion()) return true;
  if (typeof document !== 'undefined' && document.documentElement) {
    return document.documentElement.dataset.motion === 'off';
  }
  return false;
}

function clampPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

/**
 * attachVu(cells) — 给一组刻度格装 VU 快起慢落驱动。
 * helper 只 toggle `is-on`，is-warn/is-err/is-over 等语义类由调用方保留。
 *
 * @param {HTMLElement[]} cells 刻度格（.cell），顺序即低→高
 * @returns {{setLevel:(pct:number, immediate?:boolean)=>void, destroy:()=>void, level:()=>number}}
 */
export function attachVu(cells) {
  const list = Array.isArray(cells) ? cells : [];
  const n = list.length;
  if (!n) return { setLevel() {}, destroy() {}, level: () => 0 };

  const attack = spring('VU_ATTACK', 0);
  const release = spring('VU_RELEASE', 0);
  let active = attack;
  let level = 0;
  let target = 0;
  let lastLit = -1;
  let destroyed = false;

  const paint = () => {
    const lit = Math.max(0, Math.min(n, Math.round((level / 100) * n)));
    if (lit === lastLit) return;
    lastLit = lit;
    for (let i = 0; i < n; i += 1) list[i].classList.toggle('is-on', i < lit);
  };

  const driver = createDriver((dt) => {
    active.update(dt);
    level = active.value;
    paint();
    if (active.rest) {
      driver.stop();
      level = target;
      paint();
    }
  });

  function setLevel(pct, immediate) {
    if (destroyed) return;
    target = clampPct(pct);
    if (immediate === true || motionOff()) {
      driver.stop();
      attack.snap(target);
      release.snap(target);
      active = attack;
      level = target;
      paint();
      return;
    }
    const next = target > level ? attack : release;
    if (next !== active) {
      const v = active.vel;    // 打断安全：速度过继，不丢
      next.snap(level);        // 位置对齐，不跳变
      next.kick(v);
      active = next;
    }
    active.set(target);        // set 只改目标，不清速度
    driver.start();
  }

  function destroy() {
    destroyed = true;
    driver.stop();
  }

  return { setLevel, destroy, level: () => level };
}

/**
 * createVuMeter(ui, opts) — 建一条刻度 VU 条，几何沿用现有 .meter/.track/.cell 类。
 * @returns {{el:HTMLElement, cells:HTMLElement[], setLevel, destroy, level}}
 */
export function createVuMeter(ui, opts = {}) {
  const el = ui.el('div', 'meter track');
  if (opts.className) el.classList.add(opts.className);
  const segments = Number.isInteger(opts.segments) && opts.segments > 0 ? opts.segments : 10;
  const cells = [];
  for (let i = 0; i < segments; i += 1) {
    const c = ui.el('div', 'cell');
    el.appendChild(c);
    cells.push(c);
  }
  const vu = attachVu(cells);
  return { el, cells, setLevel: vu.setLevel, destroy: vu.destroy, level: vu.level };
}

/**
 * rollNumber(el, to, opts) — KPI 滚动数字（逐位滚动；SMOOTH 临界阻尼不过冲）。
 * 与宿主 ui.kpiCard 同口径；给没有 kpiCard 的页（tts）本地数字用。
 * @param {{decimals?:number, from?:number, immediate?:boolean}} [opts]
 * @returns {{cancel:()=>void}}
 */
export function rollNumber(el, to, opts = {}) {
  const cancelNoop = { cancel() {} };
  if (!el) return cancelNoop;
  const decimals = Number.isInteger(opts.decimals) && opts.decimals >= 0 ? opts.decimals : 0;
  const raw = to == null ? '' : String(to);
  const target = Number(raw);
  if (!Number.isFinite(target)) {
    el.textContent = raw;
    return cancelNoop;
  }
  const from = Number.isFinite(opts.from) ? opts.from : (Number(el.__rollValue) || 0);
  const fmt = (v) => (decimals > 0 ? v.toFixed(decimals) : String(Math.round(v)));
  if (opts.immediate === true || from === target || motionOff()) {
    el.textContent = raw;
    el.__rollValue = target;
    return cancelNoop;
  }
  const s = spring('SMOOTH', from);
  s.set(target);
  let cancelled = false;
  const driver = createDriver((dt) => {
    if (cancelled) return;
    s.update(dt);
    el.__rollValue = s.value;   // 逐帧记录，连续合成时从当前显示值起步，不跳
    el.textContent = fmt(s.value);
    if (s.rest) {
      driver.stop();
      el.textContent = raw;
      el.__rollValue = target;
    }
  });
  driver.start();
  return {
    cancel() {
      cancelled = true;
      driver.stop();
    },
  };
}
