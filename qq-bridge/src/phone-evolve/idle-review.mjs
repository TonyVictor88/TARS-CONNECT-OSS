/**
 * phone-evolve · 空闲期自动复盘器
 *
 * 定位：只做「现场打包」——扫过程库、挑出连续失败或成功率偏低的过程，
 * 生成给 VIVIAN 的紧凑复盘清单；零大模型调用、零外部依赖、不碰 App。
 *
 * 防骚扰：同一过程在冷却期内且失败次数没有新增时，不重复触发；
 * 状态走 `vivian/idle-review-state.json`，原子落盘（tmp + rename）。
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根下的 vivian/idle-review-state.json（本文件在 qq-bridge/src/phone-evolve/）。 */
export const DEFAULT_IDLE_REVIEW_STATE_FILE = path.resolve(
  fileURLToPath(new URL('../../../vivian/idle-review-state.json', import.meta.url))
);

const DEFAULT_COOLDOWN_MS = 12 * 3600 * 1000;
const STATE_SCHEMA = 1;
const MAX_TRACKED = 200;
const EPS = 1e-9;

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function rateOf(stats) {
  const success = Math.max(0, finiteNumber(stats?.successCount));
  const fail = Math.max(0, finiteNumber(stats?.failCount));
  const total = success + fail;
  if (total <= 0) return 1;
  return success / total;
}

function runsOf(stats) {
  const direct = finiteNumber(stats?.runs, -1);
  if (direct >= 0) return direct;
  return Math.max(0, finiteNumber(stats?.successCount)) + Math.max(0, finiteNumber(stats?.failCount));
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function writeAtomic(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.writeFile(tmp, text, 'utf8');
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * 扫描过程库，挑出需要复盘的过程。
 * 候选条件：consecutiveFailures > 0，或 runs >= 2 且 successRate < minSuccessRate。
 * 返回紧凑结构，不调用任何大模型。
 */
export async function scanProceduresForReview({
  library,
  now = Date.now(),
  minSuccessRate = 0.75,
  limit = 8,
} = {}) {
  const scannedAt = finiteNumber(now, Date.now());
  if (!library || typeof library.list !== 'function') {
    return {
      ok: false,
      error: 'library_invalid',
      scannedAt,
      total: 0,
      needReview: false,
      candidates: [],
      promptSummary: '',
    };
  }

  const threshold = Math.min(1, Math.max(0, finiteNumber(minSuccessRate, 0.75)));
  const cap = Math.max(1, Math.min(50, Math.floor(finiteNumber(limit, 8))));

  let listed;
  try {
    listed = await library.list();
  } catch (error) {
    return {
      ok: false,
      error: String(error?.message ?? error).slice(0, 500),
      scannedAt,
      total: 0,
      needReview: false,
      candidates: [],
      promptSummary: '',
    };
  }
  const list = Array.isArray(listed) ? listed : [];

  const candidates = [];
  for (const summary of list) {
    const id = textOf(summary?.id);
    if (!id) continue;

    // 先按契约调 loadProcedure(id)：拿标题 / appPkg / 当前版本兜底。
    let proc = null;
    try {
      if (typeof library.loadProcedure === 'function') proc = await library.loadProcedure(id);
    } catch {
      proc = null;
    }

    // 统计优先用 loadRecord（含 consecutiveFailures / 逐版本统计）；没有才退回 list 摘要。
    let record = null;
    try {
      if (typeof library.loadRecord === 'function') record = await library.loadRecord(id);
    } catch {
      record = null;
    }

    const stats = record?.stats ?? {
      runs: runsOf(summary),
      successCount: summary?.successCount,
      failCount: summary?.failCount,
      consecutiveFailures: summary?.consecutiveFailures,
      lastError: summary?.lastError,
    };
    const runs = runsOf(stats);
    const successRate = Number.isFinite(Number(summary?.successRate))
      ? Number(summary.successRate)
      : rateOf(stats);
    const consecutiveFailures = Math.max(0, finiteNumber(stats?.consecutiveFailures, finiteNumber(summary?.consecutiveFailures)));
    const currentVersion = finiteNumber(record?.currentVersion, finiteNumber(proc?.version, finiteNumber(summary?.version)));
    const lastError = textOf(stats?.lastError ?? summary?.lastError);

    const hit = consecutiveFailures > 0 || (runs >= 2 && successRate < threshold);
    if (!hit) continue;

    // 稳定旧版：非当前版本、成功率 >= 阈值、至少成功 2 次（与 library 回退口径一致）。
    let versions = [];
    try {
      if (typeof library.getHistory === 'function') {
        const history = await library.getHistory(id);
        versions = Array.isArray(history?.versions) ? history.versions : [];
      } else if (Array.isArray(record?.versions)) {
        versions = record.versions;
      }
    } catch {
      versions = Array.isArray(record?.versions) ? record.versions : [];
    }
    const hasStableFallback = versions.some((v) => {
      const version = finiteNumber(v?.version, -1);
      const vRate = Number.isFinite(Number(v?.successRate)) ? Number(v.successRate) : rateOf(v?.stats);
      const vSuccess = Math.max(0, finiteNumber(v?.stats?.successCount));
      return version !== currentVersion && vRate >= threshold && vSuccess >= 2;
    });

    candidates.push({
      id,
      title: textOf(proc?.title ?? summary?.title),
      appPkg: textOf(proc?.appPkg ?? summary?.appPkg),
      currentVersion,
      consecutiveFailures,
      successRate,
      lastError,
      hasStableFallback,
      suggestion: consecutiveFailures >= 2 && hasStableFallback ? 'rollback_recommended' : 'repair_needed',
      runs,
      lastRunAt: finiteNumber(stats?.lastRunAt ?? summary?.lastRunAt),
    });
  }

  candidates.sort((a, b) =>
    b.consecutiveFailures - a.consecutiveFailures
    || a.successRate - b.successRate
    || b.lastRunAt - a.lastRunAt
    || a.id.localeCompare(b.id)
  );
  const limited = candidates.slice(0, cap);

  const promptSummary = limited.length
    ? `需复盘 ${limited.length} 个过程：` + limited.map((c) =>
      `${c.id}(v${c.currentVersion} 连错${c.consecutiveFailures} 成功率${Math.round(c.successRate * 100)}% ${c.suggestion})`
    ).join('；')
    : '';

  return {
    ok: true,
    scannedAt,
    total: list.length,
    needReview: limited.length > 0,
    candidates: limited,
    promptSummary,
  };
}

function emptyState() {
  return { schema: STATE_SCHEMA, lastReviewedAt: 0, lastSummary: '', lastOk: null, reviews: {} };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return emptyState();
  const reviews = {};
  if (raw.reviews && typeof raw.reviews === 'object' && !Array.isArray(raw.reviews)) {
    for (const [id, value] of Object.entries(raw.reviews)) {
      if (!value || typeof value !== 'object') continue;
      reviews[id] = {
        at: finiteNumber(value.at),
        failures: Math.max(0, finiteNumber(value.failures)),
        successRate: Math.min(1, Math.max(0, finiteNumber(value.successRate, 1))),
      };
    }
  }
  return {
    schema: STATE_SCHEMA,
    lastReviewedAt: finiteNumber(raw.lastReviewedAt),
    lastSummary: textOf(raw.lastSummary).slice(0, 1000),
    lastOk: typeof raw.lastOk === 'boolean' ? raw.lastOk : null,
    reviews,
  };
}

function pruneReviews(reviews) {
  const entries = Object.entries(reviews).sort((a, b) => b[1].at - a[1].at);
  return Object.fromEntries(entries.slice(0, MAX_TRACKED));
}

/**
 * 防骚扰冷却追踪：只有候选存在且「新候选 / 冷却期外 / 失败次数新增 / 成功率变差」才放行。
 */
export function createIdleReviewTracker({
  file = DEFAULT_IDLE_REVIEW_STATE_FILE,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  clock = () => Date.now(),
} = {}) {
  if (typeof file !== 'string' || !file.trim()) throw new TypeError('createIdleReviewTracker 需要合法 file 路径');
  const stateFile = path.resolve(file.trim());
  const cooldown = Math.max(0, finiteNumber(cooldownMs, DEFAULT_COOLDOWN_MS));

  let state;
  try {
    state = normalizeState(JSON.parse(readFileSync(stateFile, 'utf8')));
  } catch {
    state = emptyState();
  }

  let pending = new Map();
  let writeChain = Promise.resolve();

  function persist() {
    const snapshot = JSON.stringify({ ...state, updatedAt: Number(clock()) || Date.now() }, null, 2) + '\n';
    writeChain = writeChain.then(() => writeAtomic(stateFile, snapshot));
    return writeChain;
  }

  function shouldTriggerReview(scanResult) {
    const candidates = Array.isArray(scanResult?.candidates) ? scanResult.candidates : [];
    if (candidates.length === 0) return false;
    const now = Number(clock()) || Date.now();
    const allowed = [];

    for (const candidate of candidates) {
      const id = textOf(candidate?.id);
      if (!id) continue;
      const prev = state.reviews[id];
      const failures = Math.max(0, finiteNumber(candidate?.consecutiveFailures));
      const rate = Math.min(1, Math.max(0, finiteNumber(candidate?.successRate, 1)));
      if (!prev) {
        allowed.push({ id, failures, successRate: rate });
      } else if (now - prev.at >= cooldown) {
        allowed.push({ id, failures, successRate: rate });
      } else if (failures > prev.failures + EPS) {
        allowed.push({ id, failures, successRate: rate });
      } else if (rate < prev.successRate - EPS) {
        allowed.push({ id, failures, successRate: rate });
      }
    }

    if (allowed.length === 0) return false;
    pending = new Map(allowed.map((item) => [item.id, item]));
    return true;
  }

  async function markReviewed({ ids = [], summary = '', ok = false } = {}) {
    const now = Number(clock()) || Date.now();
    const idList = Array.isArray(ids) ? ids.map(textOf).filter(Boolean) : [];
    for (const id of idList) {
      const snap = pending.get(id);
      const prev = state.reviews[id];
      state.reviews[id] = {
        at: now,
        failures: snap ? snap.failures : (prev?.failures ?? 0),
        successRate: snap ? snap.successRate : (prev?.successRate ?? 1),
      };
    }
    state.lastReviewedAt = now;
    state.lastSummary = textOf(summary).slice(0, 1000);
    state.lastOk = ok === true;
    state.reviews = pruneReviews(state.reviews);
    pending = new Map();
    await persist();
    return getState();
  }

  function getState() {
    return {
      ok: true,
      file: stateFile,
      cooldownMs: cooldown,
      lastReviewedAt: state.lastReviewedAt,
      lastSummary: state.lastSummary,
      lastOk: state.lastOk,
      count: Object.keys(state.reviews).length,
      reviews: clone(state.reviews),
    };
  }

  return { file: stateFile, shouldTriggerReview, markReviewed, getState };
}
