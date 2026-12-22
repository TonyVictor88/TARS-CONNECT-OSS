/**
 * phone-evolve · 过程沉淀库（版本历史 + 运行统计 + V 算法回退）
 *
 * 借鉴 evolution-computer-use（MIT）的 `library.ts` / `runVersions()` 思路，落到 Node ESM：
 *   · 每条过程一个 JSON 文件，内部保存 v1、v2… 全部历史版本与逐版本运行统计；
 *   · 保存走「临时文件 → rename」原子落盘，断电/并发不会留下半截 JSON；
 *   · id 走 format.mjs 的白名单正则 + 落盘前再校验父目录，双保险防路径穿越；
 *   · **V 算法**：新版本（比如自修复出来的 v2）连续失败、而旧版本有稳定成功史时，
 *     自动把 currentVersion 降回「最新的高成功率版本」—— 防止越学越坏。
 *
 * 默认落点 `vivian/procedures/`，测试可注入临时目录；导入本模块**不会**创建任何目录，
 * 只有真正 save 时才 mkdir（避免测试/只读场景误碰 vivian）。
 */

import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateProcedure, PROCEDURE_ID_RE, SAFETY_LEVELS } from './format.mjs';

/** 仓库根下的 vivian/procedures/（本文件在 qq-bridge/src/phone-evolve/）。 */
export const DEFAULT_LIBRARY_DIR = path.resolve(
  fileURLToPath(new URL('../../../vivian/procedures/', import.meta.url))
);

const RECORD_SCHEMA = 1;
const DEFAULT_MAX_VERSIONS = 200;

/** V 算法默认参数：连续失败 2 次才考虑回退；候选旧版至少成功 2 次、成功率 ≥ 60%。 */
export const ROLLBACK_DEFAULTS = Object.freeze({
  maxConsecutiveFailures: 2,
  minSuccessCount: 2,
  minSuccessRate: 0.6
});

function isSafeId(id) {
  return typeof id === 'string' && PROCEDURE_ID_RE.test(id) && id !== '.' && id !== '..';
}

function sanitizeStats(input) {
  const s = input && typeof input === 'object' ? input : {};
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : 0);
  return {
    runs: num(s.runs),
    successCount: num(s.successCount),
    failCount: num(s.failCount),
    consecutiveFailures: num(s.consecutiveFailures),
    lastError: typeof s.lastError === 'string' ? s.lastError.slice(0, 500) : '',
    lastRunAt: num(s.lastRunAt)
  };
}

/** 成功率的唯一算法（0 次运行算 1.0，避免「没跑过的旧版」被当成坏版本）。 */
export function successRate(stats) {
  const s = sanitizeStats(stats);
  const total = s.successCount + s.failCount;
  if (total === 0) return 1;
  return s.successCount / total;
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
 * 建一个过程库实例。
 * @param {object} [opts]
 * @param {string} [opts.dir] 落盘目录（默认 vivian/procedures/，测试注入临时目录）
 * @param {() => number} [opts.clock] 时间源（测试可固定）
 * @param {number} [opts.maxVersions] 每条过程最多保留多少个历史版本
 */
export function createProcedureLibrary({
  dir = DEFAULT_LIBRARY_DIR,
  clock = () => Date.now(),
  maxVersions = DEFAULT_MAX_VERSIONS
} = {}) {
  const baseDir = path.resolve(String(dir));
  const locks = new Map(); // id → promise 链，进程内串行化同一过程的读改写

  function withLock(id, fn) {
    const prev = locks.get(id) || Promise.resolve();
    const run = prev.then(fn, fn);
    // 失败不许污染后续任务：只把「已结束」这件事传下去。
    locks.set(id, run.then(() => {}, () => {}));
    return run;
  }

  /** id → 绝对路径。父目录必须正好是 baseDir，任何越界直接抛。 */
  function procedurePath(id) {
    if (!isSafeId(id)) {
      const err = new Error(`过程 id 不合法：${id}`);
      err.code = 'INVALID_PROCEDURE_ID';
      throw err;
    }
    const file = path.resolve(baseDir, `${id}.json`);
    if (path.dirname(file).toLowerCase() !== baseDir.toLowerCase()) {
      const err = new Error(`过程路径越界：${id}`);
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    return file;
  }

  function normalizeRecord(raw, id) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.versions)) return null;
    const versions = raw.versions
      .filter((v) => v && typeof v === 'object' && Number.isInteger(v.version) && v.procedure)
      .map((v) => ({
        version: v.version,
        savedAt: Number(v.savedAt) || 0,
        note: typeof v.note === 'string' ? v.note : '',
        procedure: v.procedure,
        stats: sanitizeStats(v.stats)
      }))
      .sort((a, b) => a.version - b.version);
    if (!versions.length) return null;
    const currentVersion = Number.isInteger(raw.currentVersion)
      ? raw.currentVersion
      : versions[versions.length - 1].version;
    return {
      schema: RECORD_SCHEMA,
      id,
      currentVersion: versions.some((v) => v.version === currentVersion)
        ? currentVersion
        : versions[versions.length - 1].version,
      createdAt: Number(raw.createdAt) || versions[0].savedAt || 0,
      updatedAt: Number(raw.updatedAt) || versions[versions.length - 1].savedAt || 0,
      versions,
      stats: sanitizeStats(raw.stats),
      lastRollback: raw.lastRollback && typeof raw.lastRollback === 'object' ? raw.lastRollback : null,
      rollbacks: Array.isArray(raw.rollbacks) ? raw.rollbacks.slice(-20) : []
    };
  }

  async function readRecord(id) {
    if (!isSafeId(id)) return null;
    let text;
    try {
      text = await fs.readFile(procedurePath(id), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      return null; // 坏文件按不存在处理，绝不把崩溃抛给回放主路径
    }
    return normalizeRecord(raw, id);
  }

  async function writeRecord(record) {
    record.updatedAt = Number(clock()) || Date.now();
    await writeAtomic(procedurePath(record.id), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  }

  function summaryOf(record) {
    const current = record.versions.find((v) => v.version === record.currentVersion) || record.versions.at(-1);
    return {
      id: record.id,
      title: String(current.procedure.title ?? ''),
      appPkg: String(current.procedure.appPkg ?? ''),
      safetyLevel: SAFETY_LEVELS.includes(current.procedure.safetyLevel)
        ? current.procedure.safetyLevel
        : 'readonly',
      version: current.version,
      versionCount: record.versions.length,
      successCount: record.stats.successCount,
      failCount: record.stats.failCount,
      successRate: successRate(record.stats),
      lastError: record.stats.lastError,
      lastRunAt: record.stats.lastRunAt,
      updatedAt: record.updatedAt,
      description: String(current.procedure.description ?? ''),
      keywords: Array.isArray(current.procedure.keywords) ? current.procedure.keywords.map(String) : []
    };
  }

  const api = {
    dir: baseDir,
    procedurePath,

    /**
     * 保存一次过程修订：已有则版本号 +1，没有则 v1。
     * 校验不过返回 `{ ok:false, code:'invalid_procedure', errors }`，不写盘。
     */
    async saveProcedure(proc, { note = '', onlyIfMissing = false } = {}) {
      const check = validateProcedure(proc);
      if (!check.ok) {
        return { ok: false, code: 'invalid_procedure', errors: check.errors };
      }
      const id = proc.id.trim();
      if (!isSafeId(id)) {
        return { ok: false, code: 'invalid_procedure', errors: [`id 「${id}」不允许作为文件名`] };
      }
      return withLock(id, async () => {
        const at = Number(clock()) || Date.now();
        // Recheck under the same per-ID lock as manual saves.
        if (onlyIfMissing && existsSync(procedurePath(id))) return { ok: true, id, skipped: true };
        const existing = await readRecord(id);
        const versions = existing ? existing.versions.slice() : [];
        const version = versions.length ? Math.max(...versions.map((v) => v.version)) + 1 : 1;

        const stored = {
          ...proc,
          id,
          safetyLevel: proc.safetyLevel ?? 'readonly',
          version,
          createdAt: Number(proc.createdAt) || existing?.createdAt || at,
          updatedAt: at
        };
        versions.push({
          version,
          savedAt: at,
          note: typeof note === 'string' ? note.slice(0, 500) : '',
          procedure: stored,
          stats: sanitizeStats(null)
        });

        // 只裁最老的历史版本，当前版本永远在。
        while (versions.length > maxVersions) {
          const oldest = versions[0];
          if (oldest.version === existing?.currentVersion) break;
          versions.shift();
        }

        const record = existing || {
          schema: RECORD_SCHEMA,
          id,
          currentVersion: version,
          createdAt: at,
          updatedAt: at,
          versions: [],
          stats: sanitizeStats(null),
          lastRollback: null,
          rollbacks: []
        };
        record.versions = versions;
        // 存新版本即视作「切到新版」——自修复后的 v2 要真正被拿去跑。
        record.currentVersion = version;
        await writeRecord(record);
        return {
          ok: true,
          id,
          version,
          created: !existing,
          path: procedurePath(id),
          savedAt: at
        };
      });
    },

    /** 读当前生效版本的过程本体（附 version 字段）；不存在/坏文件/越界 id 一律 null。 */
    async loadProcedure(id) {
      const record = await readRecord(id);
      if (!record) return null;
      const current = record.versions.find((v) => v.version === record.currentVersion) || record.versions.at(-1);
      return { ...current.procedure, id: record.id, version: current.version };
    },

    /** 读某个具体历史版本。 */
    async getVersion(id, version) {
      const record = await readRecord(id);
      if (!record) return null;
      const v = record.versions.find((x) => x.version === Number(version));
      return v ? { ...v.procedure, id: record.id, version: v.version } : null;
    },

    /** 全量记录（调试用；正常检索走 list()）。 */
    async loadRecord(id) {
      return readRecord(id);
    },

    /** 版本与统计清单。 */
    async getHistory(id) {
      const record = await readRecord(id);
      if (!record) return null;
      return {
        id: record.id,
        currentVersion: record.currentVersion,
        stats: record.stats,
        lastRollback: record.lastRollback,
        rollbacks: record.rollbacks,
        versions: record.versions.map((v) => ({
          version: v.version,
          savedAt: v.savedAt,
          note: v.note,
          stats: v.stats,
          successRate: successRate(v.stats)
        }))
      };
    },

    /** 目录里所有过程摘要（按 updatedAt 倒序）。 */
    async list() {
      let names;
      try {
        names = await fs.readdir(baseDir);
      } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
      }
      const out = [];
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -'.json'.length);
        if (!isSafeId(id)) continue;
        const record = await readRecord(id);
        if (record) out.push(summaryOf(record));
      }
      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    },

    /**
     * 记一次运行结果（按版本分别累计 + 汇总累计）。
     * `ok:true` 清空该版本连续失败计数；`ok:false` 累加并记住 lastError。
     */
    async recordRun(id, { ok = false, error = '', version, at } = {}) {
      if (!isSafeId(id)) return { ok: false, code: 'invalid_procedure_id' };
      return withLock(id, async () => {
        const record = await readRecord(id);
        if (!record) return { ok: false, code: 'procedure_not_found' };
        const targetVersion = Number.isInteger(version) ? version : record.currentVersion;
        const entry = record.versions.find((v) => v.version === targetVersion);
        if (!entry) return { ok: false, code: 'version_not_found', version: targetVersion };

        const when = Number(at ?? clock()) || Date.now();
        const stats = entry.stats;
        if (ok) {
          stats.successCount += 1;
          stats.consecutiveFailures = 0;
          stats.lastError = '';
        } else {
          stats.failCount += 1;
          stats.consecutiveFailures += 1;
          stats.lastError = String(error ?? '').slice(0, 500);
        }
        stats.lastRunAt = when;

        record.stats.runs = (record.stats.runs || 0) + 1;
        if (ok) {
          record.stats.successCount += 1;
          record.stats.lastError = '';
        } else {
          record.stats.failCount += 1;
          record.stats.lastError = stats.lastError;
        }
        record.stats.lastRunAt = when;
        await writeRecord(record);
        return {
          ok: true,
          version: targetVersion,
          stats: { ...stats },
          successRate: successRate(stats)
        };
      });
    },

    /**
     * V 算法：当前版本连续失败到阈值，且存在「更老 + 成功过 + 成功率高」的版本时，
     * 把 currentVersion 退到其中版本号最大的那个。返回结构化结果，绝不抛异常。
     */
    async rollbackIfUnstable(id, opts = {}) {
      if (!isSafeId(id)) return { rolledBack: false, reason: '过程 id 不合法' };
      const cfg = { ...ROLLBACK_DEFAULTS, ...opts };
      return withLock(id, async () => {
        const record = await readRecord(id);
        if (!record) return { rolledBack: false, reason: '过程不存在' };
        if (record.versions.length <= 1) {
          return { rolledBack: false, reason: '只有 v1，没有可回退的旧版本' };
        }
        const current = record.versions.find((v) => v.version === record.currentVersion);
        if (!current) return { rolledBack: false, reason: '当前版本记录缺失' };
        if (current.stats.consecutiveFailures < cfg.maxConsecutiveFailures) {
          return {
            rolledBack: false,
            reason: `当前 v${current.version} 连续失败 ${current.stats.consecutiveFailures} 次，未到回退阈值 ${cfg.maxConsecutiveFailures}`
          };
        }

        const candidate = record.versions
          .filter((v) => v.version < current.version)
          .filter((v) => v.stats.successCount >= cfg.minSuccessCount)
          .filter((v) => successRate(v.stats) >= cfg.minSuccessRate)
          .sort((a, b) => b.version - a.version)[0];
        if (!candidate) {
          return {
            rolledBack: false,
            reason: `v${current.version} 虽连续失败，但没有「成功 ≥${cfg.minSuccessCount} 次且成功率 ≥${Math.round(cfg.minSuccessRate * 100)}%」的旧版`
          };
        }

        const when = Number(clock()) || Date.now();
        const reason = `v${current.version} 连续失败 ${current.stats.consecutiveFailures} 次（${current.stats.lastError || '无错误详情'}），自动回退到稳定版 v${candidate.version}（成功率 ${Math.round(successRate(candidate.stats) * 100)}%）`;
        record.currentVersion = candidate.version;
        record.lastRollback = {
          at: when,
          from: current.version,
          to: candidate.version,
          reason,
          trigger: {
            consecutiveFailures: current.stats.consecutiveFailures,
            lastError: current.stats.lastError
          }
        };
        record.rollbacks = [...record.rollbacks.slice(-19), record.lastRollback];
        await writeRecord(record);
        return {
          rolledBack: true,
          from: current.version,
          to: candidate.version,
          reason,
          candidate: {
            version: candidate.version,
            successCount: candidate.stats.successCount,
            failCount: candidate.stats.failCount,
            successRate: successRate(candidate.stats)
          }
        };
      });
    }
  };

  return api;
}

/**
 * 首次装机播种：把 QQ 首批种子过程落到过程库。
 *
 * 铁律（W45）：**只补缺，绝不覆盖**。判定顺序：
 *   1) 先 list() 拿已有 id（能正常读出来的过程）；
 *   2) 再用 procedurePath + existsSync 复核磁盘文件（坏 JSON 的 list 读不到，但那也是用户的文件，
 *      同样不许覆盖）；
 *   3) 只有两处都判定「不存在」才 saveProcedure 写 v1。
 * 因此 VIVIAN 自愈出来的 v2+、用户手改过的过程都安全。
 *
 * @param {{list:Function, saveProcedure:Function, procedurePath?:Function}} library 过程库实例
 * @param {Array<object>} [seeds] 种子数组，默认 QQ_SEED_PROCEDURES
 * @returns {Promise<{ok:boolean, created:number, skipped:number, failed:number, results:Array<object>}>}
 */
export async function ensureSeedProcedures(library, seeds) {
  if (!library || typeof library.list !== 'function' || typeof library.saveProcedure !== 'function') {
    throw new TypeError('ensureSeedProcedures 需要过程库实例（至少实现 list / saveProcedure）');
  }
  const seedList = seeds === undefined ? (await import('./seed-procedures.mjs')).QQ_SEED_PROCEDURES : seeds;
  if (!Array.isArray(seedList)) throw new TypeError('预置过程需要数组');
  const listed = await library.list();
  const knownIds = new Set((Array.isArray(listed) ? listed : []).map((x) => String(x?.id ?? '')));
  const results = [];

  for (const seed of seedList) {
    const id = String(seed?.id ?? '').trim();
    if (!id) {
      results.push({ id: '', ok: false, code: 'invalid_seed', reason: '种子缺少 id' });
      continue;
    }

    let onDisk = knownIds.has(id);
    if (!onDisk && typeof library.procedurePath === 'function') {
      try {
        onDisk = existsSync(library.procedurePath(id));
      } catch {
        // id 不合法等情况按「已有」处理更安全：宁可跳过，也不覆盖别人的文件。
        onDisk = true;
      }
    }
    if (onDisk) {
      results.push({ id, ok: true, skipped: true, reason: 'already_present' });
      continue;
    }

    const saved = await library.saveProcedure({ ...seed, id, version: 1 }, {
      onlyIfMissing: true,
      note: 'W45 初版种子（QQ 首次失败后凭 repairHint 自愈升级 v2）'
    });
    if (saved?.skipped === true && saved.ok) {
      results.push({ id, ok: true, skipped: true, reason: 'already_present' });
      continue;
    }
    if (saved?.ok !== true) {
      results.push({ id, ok: false, code: saved?.code || 'save_failed', errors: saved?.errors || [] });
      continue;
    }
    knownIds.add(id);
    results.push({ id, ok: true, created: true, version: saved.version });
  }

  const created = results.filter((r) => r.ok && r.created).length;
  const skipped = results.filter((r) => r.ok && r.skipped).length;
  const failed = results.filter((r) => !r.ok).length;
  return { ok: failed === 0, created, skipped, failed, results };
}

