// W59 · 安卓盒子三级资源自治守护（纯逻辑、可单测）
// 目标：低内存 / 过热 / RSS 膨胀时逐级降载，临界态停重任务并抢救 checkpoint；重启风暴熔断到 safe_minimal。
// 约束：不读真机、不写文件；所有采样由调用方注入。

export const RESOURCE_THRESHOLDS = Object.freeze({
  normalMemMiB: 650,
  warnMemMiB: 650,
  criticalMemMiB: 320,
  warnThermalC: 43,
  criticalThermalC: 47,
  warnRssMiB: 380,
  criticalRssMiB: 520,
  recoverMemMiB: 750,
  recoverThermalC: 40,
  restartWindowMs: 10 * 60 * 1000,
  restartLimit: 5,
});

/** 解析 /proc/meminfo 文本：只取本模块关心的四项，单位统一 MiB。 */
export function parseProcMeminfo(text) {
  const out = { memTotalMiB: null, memAvailableMiB: null, swapTotalMiB: null, swapFreeMiB: null };
  if (typeof text !== 'string') return out;
  const want = {
    MemTotal: 'memTotalMiB',
    MemAvailable: 'memAvailableMiB',
    SwapTotal: 'swapTotalMiB',
    SwapFree: 'swapFreeMiB',
  };
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z_]+):\s+(\d+)(?:\s+kB)?\s*$/.exec(line.trim());
    if (!m) continue;
    const key = want[m[1]];
    if (!key) continue;
    out[key] = Math.round(Number(m[2]) / 1024);
  }
  return out;
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 三级判定（纯函数）。previousLevel 用于回滞：从 warn/critical 回 normal 必须留余量。
 * 缺失的指标视为未知，不据此升级（避免把读不到的温度误判成过热）。
 */
export function evaluateResourceLevel(sample = {}, previousLevel = 'normal') {
  const mem = num(sample.memAvailableMiB);
  const thermal = num(sample.thermalC);
  const rss = num(sample.rssMiB);
  const reasons = [];
  let level = 'normal';

  if (mem !== null && mem < RESOURCE_THRESHOLDS.criticalMemMiB) { level = 'critical'; reasons.push('mem_critical'); }
  else if (mem !== null && mem < RESOURCE_THRESHOLDS.warnMemMiB) { level = 'warn'; reasons.push('mem_low'); }
  if (thermal !== null && thermal >= RESOURCE_THRESHOLDS.criticalThermalC) { level = 'critical'; reasons.push('thermal_critical'); }
  else if (thermal !== null && thermal >= RESOURCE_THRESHOLDS.warnThermalC && level !== 'critical') { level = 'warn'; reasons.push('thermal_high'); }
  if (rss !== null && rss >= RESOURCE_THRESHOLDS.criticalRssMiB) { level = 'critical'; reasons.push('rss_critical'); }
  else if (rss !== null && rss >= RESOURCE_THRESHOLDS.warnRssMiB && level !== 'critical') { level = 'warn'; reasons.push('rss_high'); }

  // 回滞：从降载态回 normal 需要高于阈值一定余量，避免临界点来回抖动。
  if (level === 'normal' && (previousLevel === 'warn' || previousLevel === 'critical')) {
    const memEnough = mem === null ? true : mem >= RESOURCE_THRESHOLDS.recoverMemMiB;
    const thermalOk = thermal === null ? true : thermal <= RESOURCE_THRESHOLDS.recoverThermalC;
    if (!memEnough || !thermalOk) {
      level = 'warn';
      reasons.push('hysteresis_hold');
    }
  }

  return {
    level,
    reasons,
    metrics: {
      memAvailableMiB: mem,
      swapFreeMiB: num(sample.swapFreeMiB),
      thermalC: thermal,
      rssMiB: rss,
      diskFreeMiB: num(sample.diskFreeMiB),
    },
  };
}

/** 每级对应的动作清单：critical/safe_minimal 停非核心重任务，只留通信与 subtick 门控。 */
export function resourcePlanFor(level) {
  if (level === 'critical' || level === 'safe_minimal') {
    return {
      pollMs: 15000,
      captureFrames: false,
      localOnnxTts: false,
      highFrequencyPolling: false,
      coreComm: true,
      subtickGate: true,
      cleanTemp: true,
      checkpoint: level === 'critical',
      blockHighFrequencyRestart: level === 'safe_minimal',
    };
  }
  if (level === 'warn') {
    return {
      pollMs: 6000,
      captureFrames: true,
      localOnnxTts: true,
      highFrequencyPolling: false,
      coreComm: true,
      subtickGate: true,
      cleanTemp: true,
      checkpoint: false,
      blockHighFrequencyRestart: false,
    };
  }
  return {
    pollMs: 2000,
    captureFrames: true,
    localOnnxTts: true,
    highFrequencyPolling: true,
    coreComm: true,
    subtickGate: true,
    cleanTemp: false,
    checkpoint: false,
    blockHighFrequencyRestart: false,
  };
}

/**
 * 有状态守护。opts:
 *   now()、restartWindowMs、restartLimit、onEmergencyCheckpoint()、onLevelChange(next, prev, decision)、
 *   onWarn(decision)、onNotify(text)、log(msg)
 * 返回：evaluate(sample)、recordRestart(at?)、resetBreaker()、getState()
 */
export function createAndroidResourceGuard(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const windowMs = Number.isFinite(opts.restartWindowMs) ? opts.restartWindowMs : RESOURCE_THRESHOLDS.restartWindowMs;
  const limit = Number.isFinite(opts.restartLimit) ? opts.restartLimit : RESOURCE_THRESHOLDS.restartLimit;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let level = 'normal';
  let breakerOpen = false;
  let restarts = [];
  let lastDecision = null;
  let checkpointCount = 0;

  function prune(at) {
    restarts = restarts.filter((ts) => at - ts < windowMs);
    // 熔断不是永久锁：窗口内不再出现新重启（计数自然衰减到阈值以下）就自动解除。
    if (breakerOpen && restarts.length < limit) {
      breakerOpen = false;
      if (level === 'safe_minimal') level = 'normal';
      log('restart-storm-breaker-reset count=' + restarts.length);
    }
  }

  function notify(text) {
    try { if (typeof opts.onNotify === 'function') opts.onNotify(text); } catch (e) { log('notify-failed: ' + (e && e.message)); }
  }

  function evaluate(sample = {}) {
    const at = now();
    prune(at);
    const previous = level;
    let decision;
    if (breakerOpen) {
      decision = {
        level: 'safe_minimal',
        reasons: ['restart_storm'],
        metrics: evaluateResourceLevel(sample, previous).metrics,
        actions: resourcePlanFor('safe_minimal'),
        restartBreaker: { open: true, count: restarts.length, windowMs },
        checkpoint: false,
      };
    } else {
      const base = evaluateResourceLevel(sample, previous);
      decision = {
        ...base,
        actions: resourcePlanFor(base.level),
        restartBreaker: { open: false, count: restarts.length, windowMs },
        checkpoint: false,
      };
    }
    level = decision.level;

    if (decision.level !== previous) {
      try {
        if (typeof opts.onLevelChange === 'function') opts.onLevelChange(decision.level, previous, decision);
      } catch (e) { log('level-hook-failed: ' + (e && e.message)); }
      if (decision.level === 'warn') {
        notify('盒子资源偏紧已自动降载');
        try { if (typeof opts.onWarn === 'function') opts.onWarn(decision); } catch (e) { log('warn-hook-failed'); }
      } else if (decision.level === 'critical') {
        notify('盒子资源临界：已暂停重任务并抢救记忆');
      } else if (decision.level === 'safe_minimal') {
        notify('重启风暴熔断：进入最小安全模式');
      }
    }

    // 只在进入 critical 的那一次触发 checkpoint，避免周期性重复写盘。
    if (decision.level === 'critical' && previous !== 'critical') {
      decision.checkpoint = true;
      checkpointCount += 1;
      try {
        if (typeof opts.onEmergencyCheckpoint === 'function') opts.onEmergencyCheckpoint(decision);
      } catch (e) {
        decision.checkpoint = false;
        log('checkpoint-failed: ' + (e && e.message));
      }
    }
    lastDecision = decision;
    return decision;
  }

  function recordRestart(at = now()) {
    prune(at);
    restarts.push(at);
    let entered = false;
    if (restarts.length >= limit && !breakerOpen) {
      breakerOpen = true;
      level = 'safe_minimal';
      entered = true;
      log('restart-storm-breaker-open count=' + restarts.length);
      notify('重启风暴熔断：进入最小安全模式');
    }
    return {
      allowed: !breakerOpen,
      enteredSafeMinimal: entered,
      count: restarts.length,
      limit,
      windowMs,
    };
  }

  function resetBreaker() {
    breakerOpen = false;
    restarts = [];
    level = 'normal';
  }

  function getState() {
    return {
      level,
      breakerOpen,
      restartCount: restarts.length,
      checkpointCount,
      last: lastDecision,
      actions: resourcePlanFor(level),
    };
  }

  return { evaluate, recordRestart, resetBreaker, getState };
}

