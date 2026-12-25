// SPDX-License-Identifier: MIT
// Zero-model, zero-dependency 3-channel HSV cut detector & causal density rate tracker.
// Implements the 3 mandatory patches over naive luma/RGB frame diff:
//   1. Circular hue distance: min(|dh|, 360 - |dh|) (prevents red/magenta wraparound false cuts).
//   2. Low-saturation downweighting: w = min(satA, satB) / 255 (prevents identical grays firing fake cuts).
//   3. Block motion compensation: measures fraction of grid blocks without a close neighbor match
//      instead of naive pixel magnitude, plus a 0.4s lookback diff to catch slow cross-dissolves.
//   4. Causal density rate in cutsPerSecond (decoupled from FPS to prevent 30x unit mismatch).

export function rgbToHsv(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : (d / max) * 255;
  const v = max * 255;
  return { h, s, v };
}

/** Circular hue distance normalized to [0, 1]. */
export function circularHueDiff(h1, h2) {
  const raw = Math.abs(h1 - h2) % 360;
  const arc = raw > 180 ? 360 - raw : raw;
  return arc / 180;
}

/**
 * Downweighted 3-channel HSV difference between two pixels [0, 100].
 * Low-saturation pixels (grays/blacks/whites) downweight hue differences.
 */
export function hsvPixelScore(a, b) {
  const minSatWeight = Math.min(a.s, b.s) / 255;
  const dh = circularHueDiff(a.h, b.h) * minSatWeight;
  const ds = Math.abs(a.s - b.s) / 255;
  const dv = Math.abs(a.v - b.v) / 255;
  return ((dh + ds + dv) / 3) * 100;
}

/**
 * Compute per-block average HSV features over a flat RGB(A) image buffer.
 */
export function extractBlockHsvGrid(rgbBuf, width, height, { cols = 8, rows = 6, channels = 4 } = {}) {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const gx = Math.max(1, Math.floor(cols));
  const gy = Math.max(1, Math.floor(rows));
  const stride = channels === 3 ? 3 : 4;
  const grid = new Array(gx * gy);

  for (let by = 0; by < gy; by += 1) {
    const y0 = Math.floor((by * h) / gy);
    const y1 = Math.max(y0 + 1, Math.floor(((by + 1) * h) / gy));
    for (let bx = 0; bx < gx; bx += 1) {
      const x0 = Math.floor((bx * w) / gx);
      const x1 = Math.max(x0 + 1, Math.floor(((bx + 1) * w) / gx));
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        const rowBase = y * w * stride;
        for (let x = x0; x < x1; x += 1) {
          const idx = rowBase + x * stride;
          if (idx + 2 >= rgbBuf.length) continue;
          sr += rgbBuf[idx];
          sg += rgbBuf[idx + 1];
          sb += rgbBuf[idx + 2];
          count += 1;
        }
      }
      const cell = count > 0 ? rgbToHsv(sr / count, sg / count, sb / count) : { h: 0, s: 0, v: 0 };
      grid[by * gx + bx] = cell;
    }
  }
  return { cols: gx, rows: gy, cells: grid };
}

/**
 * Motion-compensated area-fraction score between two block grids [0, 100].
 * Returns the percentage of blocks in `curr` that have NO close neighbor within ±1 block in `prev`.
 */
export function computeMotionCompensatedScore(prevGrid, currGrid, { blockThreshold = 14 } = {}) {
  if (!prevGrid || !currGrid || prevGrid.cols !== currGrid.cols || prevGrid.rows !== currGrid.rows) {
    return { score: 0, unmatchedBlocks: 0, totalBlocks: 0 };
  }
  const { cols, rows } = currGrid;
  const totalBlocks = cols * rows;
  let unmatched = 0;
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const c = currGrid.cells[y * cols + x];
      let best = Infinity;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= rows) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          if (nx < 0 || nx >= cols) continue;
          const p = prevGrid.cells[ny * cols + nx];
          const diff = hsvPixelScore(p, c);
          if (diff < best) best = diff;
        }
      }
      if (best >= blockThreshold) unmatched += 1;
    }
  }
  return {
    score: Math.round((unmatched / Math.max(1, totalBlocks)) * 1000) / 10,
    unmatchedBlocks: unmatched,
    totalBlocks,
  };
}

/**
 * Causal real-time HSV cut & dissolve detector.
 * Uses an absolute per-frame threshold (never self-canceling average * seconds)
 * and reports density in `cutsPerSecond` (never per-frame probability).
 */
export function createCausalHsvCutDetector({
  cutThreshold = 24,
  dissolveThreshold = 32,
  blockThreshold = 14,
  lookbackMs = 400,
  minCutGapMs = 350,
  densityWindowMs = 3000,
} = {}) {
  let prevGrid = null;
  let lastCutAt = -Infinity;
  const history = []; // [{ at, grid }]
  const cutTimes = []; // epoch ms of recent cuts inside densityWindowMs

  function pruneHistory(nowMs) {
    const keepAfter = nowMs - Math.max(lookbackMs * 2, 1000);
    while (history.length > 0 && history[0].at < keepAfter) history.shift();
    const winStart = nowMs - densityWindowMs;
    while (cutTimes.length > 0 && cutTimes[0] < winStart) cutTimes.shift();
  }

  function findLookbackGrid(nowMs) {
    const target = nowMs - lookbackMs;
    let chosen = null;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i].at <= target) {
        chosen = history[i];
        break;
      }
    }
    return chosen;
  }

  function pushGrid(grid, nowMs = Date.now()) {
    pruneHistory(nowMs);
    if (!prevGrid) {
      prevGrid = grid;
      history.push({ at: nowMs, grid });
      return {
        isCut: false,
        kind: 'initial',
        instantScore: 0,
        dissolveScore: 0,
        cutsPerSecond: 0,
      };
    }

    const instant = computeMotionCompensatedScore(prevGrid, grid, { blockThreshold });
    const lookback = findLookbackGrid(nowMs);
    const dissolve = lookback
      ? computeMotionCompensatedScore(lookback.grid, grid, { blockThreshold })
      : { score: 0 };

    const gapOk = nowMs - lastCutAt >= minCutGapMs;
    let isCut = false;
    let kind = 'none';
    if (gapOk && instant.score >= cutThreshold) {
      isCut = true;
      kind = 'hard_cut';
    } else if (gapOk && dissolve.score >= dissolveThreshold) {
      isCut = true;
      kind = 'dissolve';
    }
    if (isCut) {
      lastCutAt = nowMs;
      cutTimes.push(nowMs);
    }

    prevGrid = grid;
    history.push({ at: nowMs, grid });
    pruneHistory(nowMs);

    const cutsPerSecond = Math.round((cutTimes.length / (densityWindowMs / 1000)) * 100) / 100;
    return {
      isCut,
      kind,
      instantScore: instant.score,
      dissolveScore: dissolve.score,
      cutsPerSecond,
    };
  }

  function pushRgbFrame(rgbBuf, width, height, { cols = 8, rows = 6, channels = 4, nowMs = Date.now() } = {}) {
    const grid = extractBlockHsvGrid(rgbBuf, width, height, { cols, rows, channels });
    return pushGrid(grid, nowMs);
  }

  function reset() {
    prevGrid = null;
    lastCutAt = -Infinity;
    history.length = 0;
    cutTimes.length = 0;
  }

  return { pushGrid, pushRgbFrame, reset };
}
