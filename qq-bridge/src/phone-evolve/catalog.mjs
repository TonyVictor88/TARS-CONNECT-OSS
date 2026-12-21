/**
 * phone-evolve · 目录检索 + 安全分级闸门
 *
 * 借鉴 evolution-computer-use（MIT）`catalog.ts` 的检索/安全分级分层。核心只有一条：
 * **外发类过程默认拒跑**。发消息、发动态这类动作一旦被「学」进自动回放，出错就是对外事故；
 * 所以 `safetyLevel === 'outward'` 必须由调用方显式传 `allowOutward: true` 才放行，
 * 而 `readonly` / `interactive` 默认放行，先把只读查询类过程跑稳。
 */

import { SAFETY_LEVELS } from './format.mjs';

/** 闸门拒绝码（调用方按 code 判断，不解析中文）。 */
export const GATE_CODES = Object.freeze({
  OK: 'ok',
  OUTWARD_BLOCKED: 'outward_blocked',
  INVALID_SAFETY: 'invalid_safety_level'
});

/**
 * 单个过程能否执行。
 * @param {object} proc 过程（或其摘要，只要有 safetyLevel 即可）
 * @param {{allowOutward?: boolean, policyMode?: string}} [opts]
 * @returns {{allowed:boolean, code:string, safetyLevel:string, reason:string}}
 */
export function gateProcedure(proc, { allowOutward = false, policyMode = '' } = {}) {
  const safety = proc?.safetyLevel ?? 'readonly';
  if (!SAFETY_LEVELS.includes(safety)) {
    return {
      allowed: false,
      code: GATE_CODES.INVALID_SAFETY,
      safetyLevel: String(safety),
      reason: `过程安全分级「${safety}」不在白名单 ${SAFETY_LEVELS.join(' / ')}，拒绝执行`
    };
  }
  // W45：full_freedom 只对「过程自身声明 authorizedChannel === true」的通道放行；
  // 其余情况仍然严拦，默认行为不变。
  const freedomChannel = policyMode === 'full_freedom' && proc?.authorizedChannel === true;
  if (safety === 'outward' && allowOutward !== true && !freedomChannel) {
    return {
      allowed: false,
      code: GATE_CODES.OUTWARD_BLOCKED,
      safetyLevel: safety,
      reason:
        '这是外发类过程（会发消息/发动态），默认被安全闸门拦截；' +
        '确认要跑必须显式允许外发（allowOutward: true），或 policyMode=full_freedom 且过程声明 authorizedChannel=true。' +
        '一期只放行 readonly / interactive。'
    };
  }
  return { allowed: true, code: GATE_CODES.OK, safetyLevel: safety, reason: '' };
}

function haystackOf(proc) {
  const parts = [
    proc?.id,
    proc?.title,
    proc?.appPkg,
    proc?.description,
    ...(Array.isArray(proc?.keywords) ? proc.keywords : []),
    ...(Array.isArray(proc?.tags) ? proc.tags : [])
  ];
  return parts.filter((x) => typeof x === 'string' && x).join('\n').toLowerCase();
}

function scoreOf(proc, { appPkg }) {
  let score = 0;
  if (appPkg) {
    const want = appPkg.toLowerCase();
    const have = String(proc?.appPkg ?? '').toLowerCase();
    if (have === want) score += 100;
    else if (have.includes(want) || want.includes(have)) score += 40;
  }
  const rate = Number(proc?.successRate);
  if (Number.isFinite(rate)) score += rate * 10;
  if (proc?.version > 1) score += 1; // 同条件下偏向磨合过的版本
  return score;
}

/**
 * 在过程摘要列表里检索。
 * @param {Array<object>} list library.list() 的返回
 * @param {{appPkg?:string, q?:string, safetyLevel?:string}} [query]
 * @returns {Array<object>} 命中项，按相关度/成功率排序
 */
export function searchProcedures(list, { appPkg = '', q = '', safetyLevel = '' } = {}) {
  const items = Array.isArray(list) ? list : [];
  const wantPkg = String(appPkg ?? '').trim().toLowerCase();
  const terms = String(q ?? '')
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const hits = items.filter((proc) => {
    if (safetyLevel && String(proc?.safetyLevel ?? 'readonly') !== safetyLevel) return false;
    if (wantPkg) {
      const have = String(proc?.appPkg ?? '').toLowerCase();
      if (!have || !(have === wantPkg || have.includes(wantPkg) || wantPkg.includes(have))) return false;
    }
    if (terms.length) {
      const hay = haystackOf(proc);
      if (!terms.every((t) => hay.includes(t))) return false;
    }
    return true;
  });

  return hits
    .map((proc) => ({ proc, score: scoreOf(proc, { appPkg: wantPkg }) }))
    .sort((a, b) => b.score - a.score || (b.proc.updatedAt ?? 0) - (a.proc.updatedAt ?? 0))
    .map((x) => x.proc);
}

/**
 * 给库实例套一层检索/取用门面。
 * @param {{list:Function, loadProcedure:Function}} library
 */
export function createCatalog(library) {
  if (!library || typeof library.list !== 'function' || typeof library.loadProcedure !== 'function') {
    throw new TypeError('createCatalog 需要过程库实例（至少实现 list / loadProcedure）');
  }
  return {
    /** 检索过程摘要。 */
    async list(query = {}) {
      return searchProcedures(await library.list(), query);
    },

    /** 安全闸门（对摘要也适用）。 */
    gate: gateProcedure,

    /** 取当前生效版本的本体。 */
    async get(id) {
      return library.loadProcedure(id);
    },

    /** 检索 + 闸门，返回第一条「允许执行」的过程摘要；都不行返回 null。 */
    async pick(query = {}, { allowOutward = false } = {}) {
      for (const proc of searchProcedures(await library.list(), query)) {
        if (gateProcedure(proc, { allowOutward }).allowed) return proc;
      }
      return null;
    }
  };
}
