// WhaleLife vision v0.5.0 —— 看屏核心引擎的 TARS 适配层（WL-1）
//
// 上游项目：WhaleLife（https://github.com/iinukami/whalelife）
// 上游插件：whalelife-plugin-vision（https://github.com/iinukami/whalelife-plugin-vision）
// 上游作者：iinukami 及其 WhaleLife 贡献者
// 上游许可：AGPL-3.0（本文件为衍生作品，同样以 AGPL-3.0 提供；分发/修改须保留本声明与仓库地址）
//
// TARS 适配修改说明（2026-11-22，WL-1）：
//   · 上游 vision v0.5.0 的「看一帧 / 连续观察 / 运动聚焦裁剪」思路移植到 TARS 的 qq-bridge；
//   · 抓屏与裁剪不在本文件实现：由调用方注入 `deps.grabFrame` / `deps.cropAndResize`
//     （TARS 实现在 qq-bridge/src/see.js：captureScreenTargetFrame / cropImageBuffer / frameToLumaGrid）；
//   · 不引入第三方依赖（不装 sharp），灰度网格 / 裁剪全部走本机 ffmpeg 能力；
//   · 返回结构对齐 TARS 冻结契约第 1 节（ok / mode / target / targetLabel / observedSeconds /
//     selectedTimes / focus / motion / frames / receipt），失败时同样带 receipt；
//   · 🔴 任何代码、日志、错误文案都不打印明文 QQ 号、Token 或路径密码。

const GRID_W = 16;
const GRID_H = 9;
const GRID_LEN = GRID_W * GRID_H;      // 16×9 = 144 个灰度格
const ACTIVE_DIFF = 0.08;              // 单格平均变化超过它才算「在动」（0..1 归一化灰度差）
const PEAK_MIN = 0.15;                 // 峰值不够明显 ⇒ 判为没有聚焦区域
const AREA_MIN = 0.03;                 // 变化面积占比下限（低于它就是零星抖动）
const AREA_MAX = 0.55;                 // 变化面积占比上限（高于它就是整屏乱跳，不是聚焦）
const FOCUS_MARGIN = 0.06;             // 聚焦框外扩边距（归一化）
const FOCUS_MIN_SIDE = 0.15;           // 聚焦框最小宽高（归一化）
const OVERVIEW_MAX_SIDE = 640;
const FOCUS_MAX_SIDE = 1600;
const MAX_OBSERVE_FRAMES = 48;         // 连续观察的总帧上限，防止 60s × 6fps 把内存/ffmpeg 拖死
const ALLOWED_FPS = [1, 2, 4, 6];

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

function round3(n) {
  return Math.round(Number(n) * 1000) / 1000;
}

/** 取一帧的灰度网格：接受 `number[144]` 或 `{ grid: number[144] }`；形状不对返回 null。 */
function gridOf(frame) {
  const grid = Array.isArray(frame) ? frame : (frame && Array.isArray(frame.grid) ? frame.grid : null);
  if (!grid || grid.length !== GRID_LEN) return null;
  for (let i = 0; i < GRID_LEN; i += 1) {
    const v = Number(grid[i]);
    if (!Number.isFinite(v)) return null;
  }
  return grid;
}

/**
 * 运动聚焦框：只看「相邻帧之间持续在变的那些格子」落在屏幕的哪一块。
 *
 * @param {Array<number[] | {grid:number[], atMs?:number}>} gridFrames 至少 2 帧 16×9 灰度网格
 * @returns {{x:number, y:number, width:number, height:number} | null} 归一化 0..1
 *
 * 判据（对齐契约 §1.1）：
 *   · 有效变化面积占比不在 0.03..0.55 ⇒ null（零星抖动不算、整屏乱跳也不算）；
 *   · 峰值不明显 ⇒ null（画面整体没动，或者只是全局缓慢漂移）；
 *   · 命中时框外扩 0.06 边距，最小宽高 0.15，最后钳制在 [0,1]。
 */
export function detectMotionFocusBox(gridFrames) {
  const frames = (Array.isArray(gridFrames) ? gridFrames : []).map(gridOf).filter(Boolean);
  if (frames.length < 2) return null;

  const acc = new Float64Array(GRID_LEN);
  let pairs = 0;
  for (let f = 1; f < frames.length; f += 1) {
    const prev = frames[f - 1];
    const next = frames[f];
    for (let i = 0; i < GRID_LEN; i += 1) {
      acc[i] += Math.abs(Number(next[i]) - Number(prev[i])) / 255;
    }
    pairs += 1;
  }
  if (!pairs) return null;
  for (let i = 0; i < GRID_LEN; i += 1) acc[i] /= pairs;

  let peak = 0;
  for (let i = 0; i < GRID_LEN; i += 1) if (acc[i] > peak) peak = acc[i];
  if (peak < PEAK_MIN) return null;

  // 阈值取「绝对下限」与「峰值的一半」中较大的那个：只有真正跟着峰值一起动的格子算聚焦区，
  // 否则整屏轻微抖动会把框拉成整屏。
  const threshold = Math.max(ACTIVE_DIFF, peak * 0.5);
  const activeCells = [];
  for (let i = 0; i < GRID_LEN; i += 1) if (acc[i] >= threshold) activeCells.push(i);
  if (!activeCells.length) return null;

  // 连通性：真正的聚焦区是一片连着的区域；噪点/棋盘式的零星抖动会散成很多孤立格子。
  // 🔴 没有这一步，随机噪声会被当成「占了 20% 面积的聚焦框」（实测过）。
  const isActive = (idx) => activeCells.includes(idx);
  const visited = new Set();
  let bestComponent = null;
  for (const start of activeCells) {
    if (visited.has(start)) continue;
    const queue = [start];
    const comp = [];
    visited.add(start);
    while (queue.length) {
      const cur = queue.pop();
      comp.push(cur);
      const col = cur % GRID_W;
      const row = Math.floor(cur / GRID_W);
      const neighbors = [
        col > 0 ? cur - 1 : -1,
        col < GRID_W - 1 ? cur + 1 : -1,
        row > 0 ? cur - GRID_W : -1,
        row < GRID_H - 1 ? cur + GRID_W : -1
      ];
      for (const nb of neighbors) {
        if (nb < 0 || visited.has(nb) || !isActive(nb)) continue;
        visited.add(nb);
        queue.push(nb);
      }
    }
    if (!bestComponent || comp.length > bestComponent.length) bestComponent = comp;
  }
  const ratio = activeCells.length / GRID_LEN;
  if (ratio < AREA_MIN || ratio > AREA_MAX) return null;
  if (!bestComponent || bestComponent.length < Math.max(3, Math.ceil(activeCells.length * 0.6))) return null;

  let minCol = GRID_W;
  let maxCol = -1;
  let minRow = GRID_H;
  let maxRow = -1;
  for (const i of bestComponent) {
    const col = i % GRID_W;
    const row = Math.floor(i / GRID_W);
    if (col < minCol) minCol = col;
    if (col > maxCol) maxCol = col;
    if (row < minRow) minRow = row;
    if (row > maxRow) maxRow = row;
  }

  // 以格子中心算框，避免边界格子只覆盖半格却当整格用。
  const cellW = 1 / GRID_W;
  const cellH = 1 / GRID_H;
  let x = minCol * cellW;
  let y = minRow * cellH;
  let width = (maxCol - minCol + 1) * cellW;
  let height = (maxRow - minRow + 1) * cellH;

  // 外扩边距 + 最小宽高（先扩再钳制，保证钳制后仍然不小于下限 —— 除非贴边）。
  const padX = Math.max(FOCUS_MARGIN, (FOCUS_MIN_SIDE - width) / 2);
  const padY = Math.max(FOCUS_MARGIN, (FOCUS_MIN_SIDE - height) / 2);
  x -= padX;
  y -= padY;
  width += padX * 2;
  height += padY * 2;
  x = Math.min(1, Math.max(0, x));
  y = Math.min(1, Math.max(0, y));
  width = Math.min(1 - x, Math.max(FOCUS_MIN_SIDE, width));
  height = Math.min(1 - y, Math.max(FOCUS_MIN_SIDE, height));
  if (width <= 0 || height <= 0) return null;

  return { x: round3(x), y: round3(y), width: round3(width), height: round3(height) };
}

/** 相邻两帧网格的平均绝对变化（0..1）；网格不可用时返回 null。 */
function gridDiffScore(a, b) {
  const ga = gridOf(a);
  const gb = gridOf(b);
  if (!ga || !gb) return null;
  let sum = 0;
  for (let i = 0; i < GRID_LEN; i += 1) sum += Math.abs(Number(gb[i]) - Number(ga[i])) / 255;
  return sum / GRID_LEN;
}

/**
 * 连续观察的关键帧挑选（对齐 vision v0.5.0）。
 *
 * @param {Array<{buffer?:Buffer, grid?:number[], atMs:number}>} samples 采样序列（按时间正序）
 * @param {number} [maxFrames=6] 2..8
 * @returns {Array} 按时间顺序返回的选中样本（含首帧与末帧）
 *
 * 规则：样本数不超上限 ⇒ 全选；否则必留首末，其余名额按「相邻帧变化峰值」贪心挑选，
 * 挑不满时用均匀覆盖补齐 —— 宁可均匀，也不要全挤在同一个动作上。
 */
export function selectObserveKeyframes(samples, maxFrames = 6) {
  const list = (Array.isArray(samples) ? samples : [])
    .filter((s) => s && Number.isFinite(Number(s.atMs)));
  const cap = clampInt(maxFrames, 2, 8, 6);
  if (!list.length) return [];
  if (list.length <= cap) return list.slice();

  const last = list.length - 1;
  const picked = new Set([0, last]);
  const middleNeeded = cap - 2;

  // 每个中间帧的「代表强度」= 与前后邻居变化量的较大者（两端相邻变化都算上）。
  const scores = new Map();
  for (let i = 1; i < last; i += 1) {
    const prevScore = gridDiffScore(list[i - 1], list[i]);
    const nextScore = gridDiffScore(list[i], list[i + 1]);
    const value = Math.max(prevScore ?? 0, nextScore ?? 0);
    scores.set(i, value);
  }

  const isAdjacent = (i) => picked.has(i - 1) || picked.has(i) || picked.has(i + 1);
  const candidates = [...scores.keys()].sort((a, b) => (scores.get(b) - scores.get(a)) || (a - b));
  for (const i of candidates) {
    if (picked.size >= 2 + middleNeeded) break;
    if (isAdjacent(i)) continue;
    picked.add(i);
  }
  // 候选全被「相邻」挡掉（例如只有 3 个中间帧）⇒ 放宽相邻限制，按分数补。
  if (picked.size < 2 + middleNeeded) {
    for (const i of candidates) {
      if (picked.size >= 2 + middleNeeded) break;
      if (picked.has(i)) continue;
      picked.add(i);
    }
  }
  // 还是没有（网格全缺、分数全 0 也不影响排序）⇒ 均匀覆盖补齐。
  if (picked.size < 2 + middleNeeded) {
    const need = 2 + middleNeeded - picked.size;
    for (let k = 1; k <= need; k += 1) {
      let idx = Math.round((k * list.length) / (need + 1));
      idx = Math.min(last - 1, Math.max(1, idx));
      while (picked.has(idx) && idx < last - 1) idx += 1;
      if (!picked.has(idx)) picked.add(idx);
    }
  }

  return [...picked].sort((a, b) => a - b).map((i) => list[i]);
}

/** 把 buffer 类入参统一成 Buffer；不是二进制就返回 null。 */
function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value.length ? value : null;
  if (value instanceof Uint8Array) return value.length ? Buffer.from(value) : null;
  return null;
}

function base64Of(buffer) {
  return Buffer.from(buffer).toString('base64');
}

/** 一帧压到 overview 尺寸（长边 <= 640）；裁剪依赖缺失或失败时原样返回（绝不伪造）。 */
async function toOverviewBuffer(buffer, cropAndResize) {
  const src = asBuffer(buffer);
  if (!src) return null;
  if (typeof cropAndResize !== 'function') return src;
  try {
    const out = await cropAndResize({ buffer: src, crop: { x: 0, y: 0, width: 1, height: 1 }, maxSide: OVERVIEW_MAX_SIDE });
    const buf = asBuffer(out);
    return buf || src;
  } catch {
    return src;
  }
}

/** 网格计算：优先用注入依赖，其次用样本自带 grid，最后才去借 see.js 的 ffmpeg 能力。 */
async function gridForShot(shot, deps) {
  // 抓帧侧已经算好网格（测试注入 / 未来优化）⇒ 直接用，省一次解码。
  const own = shot && Array.isArray(shot.grid) ? gridOf(shot.grid) : null;
  if (own) return own;
  const fromDep = typeof deps.frameToGrid === 'function'
    ? deps.frameToGrid
    : (typeof deps.frameToLumaGrid === 'function' ? deps.frameToLumaGrid : null);
  if (fromDep) {
    try {
      return gridOf(await fromDep(shot.buffer));
    } catch {
      return null;
    }
  }
  try {
    const mod = await import('./see.js');
    if (typeof mod.frameToLumaGrid === 'function') {
      const grid = await mod.frameToLumaGrid(shot.buffer);
      return Array.isArray(grid) && grid.length === GRID_LEN ? grid.map(Number) : null;
    }
  } catch {
    return null;
  }
  return null;
}

/** 运动摘要（0..1 归一化变化）：网格不足两帧 ⇒ null。 */
function buildMotionSummary(grids) {
  const valid = grids.map(gridOf).filter(Boolean);
  if (valid.length < 2) return null;
  const diffs = [];
  for (let i = 1; i < valid.length; i += 1) {
    const a = valid[i - 1];
    const b = valid[i];
    let sum = 0;
    for (let k = 0; k < GRID_LEN; k += 1) sum += Math.abs(Number(b[k]) - Number(a[k])) / 255;
    diffs.push(sum / GRID_LEN);
  }
  const mean = diffs.reduce((s, n) => s + n, 0) / diffs.length;
  const max = Math.max(...diffs);
  const lastDiff = diffs[diffs.length - 1];
  const prevDiff = diffs.length > 1 ? diffs[diffs.length - 2] : lastDiff;
  let trend = 'still';
  if (mean < 0.02) trend = 'still';
  else if (max > 0.10 && lastDiff > prevDiff * 1.5) trend = 'rising';
  else if (mean >= 0.06) trend = 'active';
  else trend = 'settled';
  return {
    frames: valid.length,
    meanDiff: round3(mean),
    maxDiff: round3(max),
    lastDiff: round3(lastDiff),
    trend
  };
}

function makeReceipt({ mode, target, targetLabel = '', frames = 0, focusApplied = false, observedSeconds = 0 }) {
  return {
    action: 'screen_view',
    mode,
    target,
    targetLabel: String(targetLabel || ''),
    frameCount: Number(frames) || 0,
    focusApplied: focusApplied === true,
    observedSeconds: Number(observedSeconds) || 0
  };
}

/**
 * 看屏入口（契约 §1.3）。
 *
 * @param {object} opts { mode, target, seconds, sampleFps, maxFrames, focus, title, region }
 * @param {object} deps { grabFrame, cropAndResize?, frameToGrid? }
 * @returns {Promise<object>} 统一契约对象（失败也带 receipt，绝不抛栈）
 */
export async function screenView(opts = {}, deps = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const dep = deps && typeof deps === 'object' ? deps : {};
  const mode = options.mode === 'observe' ? 'observe' : 'snapshot';
  const target = ['window', 'screen', 'region'].includes(options.target) ? options.target : 'window';
  const focusMode = options.focus === 'whole' ? 'whole' : 'auto';
  const title = String(options.title ?? '').trim();
  const region = String(options.region ?? '').trim();
  const grabFrame = typeof dep.grabFrame === 'function' ? dep.grabFrame : null;
  const cropAndResize = typeof dep.cropAndResize === 'function' ? dep.cropAndResize : null;

  if (!grabFrame) {
    return {
      ok: false,
      error: '缺少 grabFrame 依赖（TARS 侧传 see.captureScreenTargetFrame）',
      receipt: makeReceipt({ mode, target })
    };
  }

  const grab = async () => {
    try {
      const shot = await grabFrame({ target, title, region });
      if (!shot || shot.ok === false) {
        return { ok: false, error: String(shot?.error || '抓屏失败'), targetLabel: String(shot?.targetLabel || '') };
      }
      const buffer = asBuffer(shot.buffer);
      if (!buffer) return { ok: false, error: '抓屏返回的不是有效图像 Buffer', targetLabel: '' };
      return {
        ok: true,
        buffer,
        // 抓帧侧若已算好 16×9 网格就带过来，省一次解码（测试注入也走这条路）。
        ...(Array.isArray(shot.grid) ? { grid: shot.grid } : {}),
        targetLabel: String(shot.targetLabel || ''),
        width: Number(shot.width) || 0,
        height: Number(shot.height) || 0
      };
    } catch (error) {
      return { ok: false, error: `抓屏异常：${error?.message ?? error}`, targetLabel: '' };
    }
  };

  // ── snapshot：只抓一帧 ───────────────────────────────────────────────────
  if (mode === 'snapshot') {
    const started = Date.now();
    const shot = await grab();
    if (!shot.ok) {
      return { ok: false, error: shot.error, receipt: makeReceipt({ mode, target, targetLabel: shot.targetLabel }) };
    }
    const atMs = Date.now();
    const overview = await toOverviewBuffer(shot.buffer, cropAndResize);
    const frames = overview
      ? [{ role: 'overview', atMs, base64: base64Of(overview), mime: 'image/jpeg' }]
      : [];
    const observedSeconds = round1((Date.now() - started) / 1000);
    return {
      ok: true,
      mode,
      target,
      targetLabel: shot.targetLabel,
      observedSeconds,
      selectedTimes: [0],
      focus: { mode: focusMode, applied: false, crop: null, reason: 'snapshot 模式只交付整帧，不做局部特写（要看局部请用 observe）' },
      motion: null,
      frames,
      receipt: makeReceipt({ mode, target, targetLabel: shot.targetLabel, frames: frames.length, observedSeconds })
    };
  }

  // ── observe：连续采样 → 关键帧 → 聚焦特写 ─────────────────────────────────
  const seconds = clampNumber(options.seconds, 2, 60, 10);
  const fpsRaw = Number(options.sampleFps);
  const sampleFps = ALLOWED_FPS.includes(fpsRaw) ? fpsRaw : 2;
  const maxFrames = clampInt(options.maxFrames, 2, 8, 6);
  const intervalMs = Math.round(1000 / sampleFps);
  const capFrames = Math.min(MAX_OBSERVE_FRAMES, Math.floor(seconds * sampleFps) + 1);
  const started = Date.now();
  const samples = [];
  const errors = [];
  let targetLabel = '';

  for (let index = 0; index < capFrames; index += 1) {
    if (index > 0) {
      const sleep = Math.min(intervalMs, Math.max(0, seconds * 1000 - (Date.now() - started)));
      if (sleep > 0) await new Promise((resolve) => setTimeout(resolve, sleep));
    }
    if (Date.now() - started > seconds * 1000 + intervalMs && index > 0) break;
    const shot = await grab();
    if (!shot.ok) {
      errors.push(shot.error);
      if (!samples.length && index === 0) {
        return {
          ok: false,
          error: shot.error,
          receipt: makeReceipt({ mode, target, targetLabel: shot.targetLabel, observedSeconds: round1((Date.now() - started) / 1000) })
        };
      }
      continue;
    }
    if (!targetLabel) targetLabel = shot.targetLabel;
    const grid = await gridForShot(shot, dep);
    samples.push({ buffer: shot.buffer, grid, atMs: Date.now(), width: shot.width, height: shot.height });
  }

  if (!samples.length) {
    const observedSeconds = round1((Date.now() - started) / 1000);
    return {
      ok: false,
      error: errors.length ? errors.join('；') : '连续观察没有抓到任何一帧',
      receipt: makeReceipt({ mode, target, observedSeconds })
    };
  }

  const observedSeconds = round1((Date.now() - started) / 1000);
  const keyframes = selectObserveKeyframes(samples, maxFrames);
  const firstAt = samples[0].atMs;
  const selectedTimes = keyframes.map((s) => round1((Number(s.atMs) - firstAt) / 1000));
  const grids = samples.map((s) => s.grid).filter(Boolean);
  const motion = buildMotionSummary(grids);

  const frames = [];
  for (const sample of keyframes) {
    const overview = await toOverviewBuffer(sample.buffer, cropAndResize);
    if (!overview) continue;
    frames.push({ role: 'overview', atMs: sample.atMs, base64: base64Of(overview), mime: 'image/jpeg' });
  }

  let focus = {
    mode: focusMode,
    applied: false,
    crop: null,
    reason: focusMode === 'whole' ? '按 focus=whole 只要整帧，不做局部特写' : '变化不集中或没有可用的裁剪依赖'
  };
  if (focusMode === 'auto') {
    const box = detectMotionFocusBox(grids);
    if (!box) {
      focus.reason = grids.length < 2 ? '灰度网格不足，无法判断聚焦区域（绝不伪造）' : '画面全静或整屏乱跳，没有可聚焦区域';
    } else if (typeof cropAndResize !== 'function') {
      focus.reason = '未注入 cropAndResize，无法裁剪局部特写';
    } else {
      // 峰值帧：取「与前一帧变化最大」的那一帧；网格全缺时退到末帧。
      let peakIndex = samples.length - 1;
      let peakScore = -1;
      for (let i = 1; i < samples.length; i += 1) {
        const score = gridDiffScore(samples[i - 1].grid, samples[i].grid);
        if (score !== null && score > peakScore) { peakScore = score; peakIndex = i; }
      }
      const peakSample = samples[peakIndex] || samples[samples.length - 1];
      if (frames.length < maxFrames) {
        try {
          const cropped = asBuffer(await cropAndResize({ buffer: peakSample.buffer, crop: box, maxSide: FOCUS_MAX_SIDE }));
          if (cropped) {
            frames.push({ role: 'focus', atMs: peakSample.atMs, base64: base64Of(cropped), mime: 'image/jpeg', crop: box });
            focus = { mode: focusMode, applied: true, crop: box, reason: '相邻帧变化集中在局部区域，已对峰值帧裁剪局部特写' };
          } else {
            focus.reason = '裁剪没有产出可用图像，按未应用处理';
          }
        } catch (error) {
          focus.reason = `裁剪失败：${error?.message ?? error}`;
        }
      } else {
        focus.reason = '关键帧已占满 maxFrames 名额，未追加局部特写';
      }
    }
  }

  const receipt = makeReceipt({
    mode, target, targetLabel, frames: frames.length, focusApplied: focus.applied, observedSeconds
  });
  return {
    ok: true,
    mode,
    target,
    targetLabel,
    observedSeconds,
    selectedTimes,
    focus,
    motion,
    frames,
    receipt,
    ...(errors.length ? { warnings: errors.slice(0, 5) } : {})
  };
}
