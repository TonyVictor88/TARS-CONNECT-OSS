/**
 * phone-evolve · 0-LLM 确定性回放引擎
 *
 * 借鉴 evolution-computer-use（MIT）的 `run.ts`：成功路径**一次模型调用都不发** ——
 * 过程是纯语义脚本，回放就是照着敲：open → click(锚点) → check → extract。
 * 只有失败那一步才需要把 LLM 叫醒看现场（诊断里带齐步骤号/锚点/一屏摘要/修复建议）。
 *
 * 两条算法：
 *   · **K（空即失败）**：check/extract 匹配不到或读到空串，默认算失败 —— 否则
 *     一个「列表暂时没人发言」的空结果会被当成成功，回放报告里全是假的绿。
 *     确实允许空的地方（如列表检索）在步骤上标 `allowEmpty: true`，降级为 warn 不误报。
 *   · **V（自动回退）**：由 library.rollbackIfUnstable() 实现；本文件在
 *     runProcedureById 里失败落账后调用它，回退结果挂在 `rolledBack`/`rollback` 上。
 */

import { validateProcedure, describeAnchor, stepAnchor } from './format.mjs';
import { gateProcedure } from './catalog.mjs';
import { createAndroidDriver } from './android-driver.mjs';
import fs from 'node:fs';
import { classifyUncontrollablePopup, isLockSettingsContext } from '../phone-freedom.mjs';

/** 这些失败不是「过程/版本不行」，不该记运行统计、更不该触发回退。 */
const NON_RUN_CODES = new Set([
  'aborted',
  'outward_blocked',
  'invalid_procedure',
  'invalid_safety_level',
  'device_mismatch',
  'device_unknown',
  'platform_mismatch',
  'procedure_not_found'
]);

function readAbort(signal) {
  if (!signal?.aborted) return null;
  const reason = signal.reason;
  const text = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  return {
    ok: false,
    aborted: true,
    code: 'aborted',
    error: `已急停（AbortSignal）${text ? `：${text}` : ''}`,
    llmCalls: 0
  };
}

const GUARD_SECRET_RE = /(token|password|passwd|pin|secret|credential|authorization)/i;

/** W54：脱出事件只留结构化字段，绝不带屏幕原文 / token / 密码值。 */
export function sanitizeGuardEvent(raw = {}) {
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (GUARD_SECRET_RE.test(k)) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 160);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 8).map((x) => String(x).slice(0, 40));
  }
  return out;
}

/** W54：事件落盘一行 JSONL（追加写；调用方给绝对路径）。 */
export function recordGuardEvent(filePath, event) {
  if (!filePath) return false;
  try {
    fs.appendFileSync(filePath, JSON.stringify(sanitizeGuardEvent(event)) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

function screenTextOf(dump) {
  const list = Array.isArray(dump?.elements) ? dump.elements : [];
  return list
    .map((e) => String(e?.text ?? e?.desc ?? e?.label ?? e?.contentDescription ?? '').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 1200);
}

/** W54：每步执行前的屏幕护栏；只读 dump，不点弹窗。 */
async function inspectGuard(dev, state, opts) {
  let dump = null;
  try { dump = await dev.dump(); } catch { return null; }
  if (!dump || dump.ok !== true) return null;
  const pkg = String(dump.package ?? '');
  const activity = String(dump.activity ?? '');
  const text = screenTextOf(dump);
  const sig = pkg + '|' + activity + '|' + text;
  const nowMs = Number.isFinite(Number(opts?.now?.())) ? Number(opts.now()) : Date.now();
  if (sig === state.sig) {
    state.count += 1;
  } else {
    state.sig = sig;
    state.count = 1;
    state.since = nowMs;
  }
  const timeoutMs = Number.isFinite(Number(opts?.guardTimeoutMs)) ? Math.max(0, Number(opts.guardTimeoutMs)) : 8000;
  // 同屏 3 次且真的持续 >= timeoutMs 才算卡死；正常回放的快速步骤不误伤。
  const stuck = state.count >= 3 && nowMs - Number(state.since ?? nowMs) >= timeoutMs;
  const hit = classifyUncontrollablePopup({
    pkg,
    activity,
    text,
    secureWindow: dump.secureWindow === true,
    unchangedCount: stuck ? state.count : 0,
  });
  if (!hit) return null;
  const lock = isLockSettingsContext({ pkg, activity, text }) || hit.category === 'lock_settings';
  return { ...hit, pkg, activity, lock };
}

function anchorOf(step) {
  return stepAnchor(step);
}

/**
 * 失败现场的修复提示：只让模型看这一步，别整段重推。
 */
export function buildRepairHint({ step, index, anchor, snapshot, proc, error, code }) {
  const lines = [];
  lines.push(`第 ${index + 1} 步 ${step?.action ?? '?'} 失败（${code || 'error'}）：${error || '未知错误'}`);
  if (anchor) lines.push(`目标锚点：${describeAnchor(anchor)}`);
  if (snapshot) {
    const top = Array.isArray(snapshot.top) && snapshot.top.length ? snapshot.top.join(' / ') : '（没有可读文字）';
    lines.push(`当前界面：${snapshot.package || '?'}｜${snapshot.count ?? 0} 个元素｜可见：${top}`);
  }
  const nextVersion = Number(proc?.version ?? 1) + 1;
  lines.push(
    `修复建议：只需要看这一步现场——重新 dump 一次，把目标换成 resId 优先的锚点` +
      `（resId → content-desc → text），改这一步后存成 v${nextVersion} 再回放；旧版本仍可自动回退。`
  );
  return lines.join('\n');
}

async function safeBrief(driver) {
  if (typeof driver?.brief !== 'function') return null;
  try {
    const b = await driver.brief();
    if (!b?.ok) return null;
    return {
      package: String(b.package ?? ''),
      count: Number(b.count ?? 0),
      top: Array.isArray(b.top) ? b.top.slice(0, 8) : []
    };
  } catch {
    return null;
  }
}

async function execStep(step, proc, driver) {
  const anchor = anchorOf(step);
  switch (step.action) {
    case 'open':
      return driver.open(step.pkg ?? proc.appPkg);
    case 'click':
      return driver.click(anchor);
    case 'longPress':
      return driver.longPress(anchor);
    case 'swipe':
      return driver.swipe(step.direction, step.ms);
    case 'type':
      return driver.type(anchor, step.text ?? step.value ?? '');
    case 'press':
      return driver.press(step.key ?? step.name);
    case 'wait':
      return driver.wait(anchor, step.timeoutMs);
    case 'check':
      return driver.check(anchor);
    case 'extract':
      return driver.extract(anchor);
    case 'brief':
      return driver.brief();
    case 'back':
      return driver.back();
    case 'home':
      return driver.home();
    case 'home':
      return driver.home();
    default:
      return { ok: false, code: 'unknown_action', error: `未知动作 ${step.action}` };
  }
}

/**
 * 回放一条过程。
 *
 * @param {object} proc 过程本体（需已通过 validateProcedure）
 * @param {object} driver 安卓驱动实例，或可直接注入的底层驱动（自动包一层 createAndroidDriver）
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal] 急停
 * @param {boolean} [opts.allowOutward] 是否放行 outward 过程（默认 false）
 * @param {string} [opts.serial] 包一层底层驱动时的设备 serial
 * @param {number} [opts.pollMs] wait 轮询间隔
 * @param {number} [opts.defaultTimeoutMs] wait 默认超时
 * @returns {Promise<object>} 成功 `{ok:true, llmCalls:0, ...}`；
 *   失败 `{ok:false, failedStepIndex, failedAnchor, snapshotBrief, repairHint, llmCalls:0}`；
 *   急停 `{ok:false, aborted:true, code:'aborted'}`。
 */
export async function runProcedure(proc, driver, opts = {}) {
  const signal = opts.signal ?? null;
  const earlyAbort = readAbort(signal);
  if (earlyAbort) return earlyAbort;

  // W54：home 是脱出专用动作（format 白名单暂未收录）；只在校验副本里映射成 press HOME，
  // 执行仍用原步骤，保证 home 别名真正被调用，又不动 format.mjs。
  const validationProc = Array.isArray(proc?.steps)
    ? { ...proc, steps: proc.steps.map((st) => (st?.action === 'home' ? { ...st, action: 'press', key: 'HOME' } : st)) }
    : proc;
  const check = validateProcedure(validationProc);
  if (!check.ok) {
    return { ok: false, code: 'invalid_procedure', errors: check.errors, error: check.errors.join('；'), llmCalls: 0 };
  }

  const gate = gateProcedure(proc, {
    allowOutward: opts.allowOutward === true,
    policyMode: opts.policyMode ?? ''
  });
  if (!gate.allowed) {
    return {
      ok: false,
      code: gate.code,
      safetyLevel: gate.safetyLevel,
      error: gate.reason,
      llmCalls: 0
    };
  }

  let dev;
  if (driver && typeof driver.click === 'function' && typeof driver.dump === 'function') {
    dev = driver;
    if (typeof dev.setSignal === 'function') dev.setSignal(signal);
    if (typeof dev.bindRequirement === 'function') dev.bindRequirement(proc.require ?? null);
  } else {
    try {
      dev = createAndroidDriver({
        driver,
        serial: opts.serial ?? '',
        signal,
        require: proc.require ?? null,
        pollMs: opts.pollMs,
        defaultTimeoutMs: opts.defaultTimeoutMs,
        log: opts.log
      });
    } catch (error) {
      return {
        ok: false,
        code: 'driver_unavailable',
        error: `安卓驱动不可用：${error?.message ?? error}`,
        llmCalls: 0
      };
    }
  }

  if (typeof dev.verifyRequirement === 'function') {
    const req = dev.verifyRequirement(proc.require ?? null);
    if (!req?.ok) {
      return { ok: false, code: req?.code ?? 'device_mismatch', error: req?.error ?? '设备校验失败', llmCalls: 0 };
    }
  }

  const results = [];
  const warnings = [];
  let lastSnapshot = null;
  const guardState = { sig: '', count: 0, since: 0 };

  for (let i = 0; i < proc.steps.length; i += 1) {
    const aborted = readAbort(signal);
    if (aborted) {
      return { ...aborted, failedStepIndex: i, completedSteps: results.length, warnings, results };
    }
    const externalBrake = typeof opts.brake?.isAborted === 'function' && opts.brake.isAborted() === true;
    if (externalBrake) {
      return {
        ok: false, aborted: true, code: 'aborted', error: '急停已置位，不执行任何动作', llmCalls: 0,
        failedStepIndex: i, completedSteps: results.length, warnings, results,
      };
    }

    const step = proc.steps[i];

    // W54：每步 preflight 只读看屏；命中锁屏设置/不可控弹窗绝不点击，立即 back → home。
    if (opts.guardScreens !== false) {
      const guard = await inspectGuard(dev, guardState, opts);
      if (guard) {
        let backOk = false;
        let homeOk = false;
        try { const rb = await dev.back(); backOk = rb?.ok === true; } catch { /* 记录失败但继续 home */ }
        try { const rh = await dev.home(); homeOk = rh?.ok === true; } catch { /* 脱出失败也不硬等 */ }
        const eventCode = guard.lock ? 'lock_settings_blocked' : 'skipped_uncontrollable_popup';
        const event = sanitizeGuardEvent({
          type: eventCode,
          eventCode,
          at: Number(opts.now?.() ?? Date.now()),
          procedureId: String(proc.id ?? ''),
          step: i,
          kind: guard.category,
          category: guard.category,
          pkg: guard.pkg,
          activity: guard.activity,
          action: 'back_then_home',
          escapedActions: ['back', 'home'],
          backOk,
          homeOk,
          note: guard.lock ? '禁设锁屏/密码：已 back+home 脱出，不点设置' : '不点验证码/不输密码/不绕生物识别',
        });
        recordGuardEvent(opts.eventLogPath, event);
        return {
          ok: false,
          code: eventCode,
          skipped: true,
          uncontrollable: true,
          category: guard.category,
          eventCode,
          guardEvent: event,
          escapedActions: ['back', 'home'],
          backOk,
          homeOk,
          failedStepIndex: i,
          failedAction: step.action,
          completedSteps: results.length,
          warnings,
          results,
          llmCalls: 0,
        };
      }
    }
    const anchor = anchorOf(step);
    let r;
    try {
      r = await execStep(step, proc, dev);
    } catch (error) {
      r = { ok: false, code: 'step_threw', error: `第 ${i + 1} 步异常：${error?.message ?? error}` };
    }

    if (r?.code === 'aborted' || r?.aborted) {
      const abortInfo = readAbort(signal) || {};
      return {
        ...abortInfo,
        ok: false,
        aborted: true,
        code: 'aborted',
        error: r?.error ?? abortInfo.error ?? '已急停',
        failedStepIndex: i,
        failedAction: step.action,
        completedSteps: results.length,
        warnings,
        results,
        llmCalls: 0
      };
    }
    if (r?.snapshot) lastSnapshot = r.snapshot;

    if (!r || r.ok !== true) {
      const snapshot = r?.snapshot ?? lastSnapshot ?? (await safeBrief(dev));
      const error = r?.error ?? '动作失败';
      return {
        ok: false,
        code: r?.code ?? 'step_failed',
        error,
        failedStepIndex: i,
        failedAction: step.action,
        failedAnchor: anchor ? describeAnchor(anchor) : null,
        snapshotBrief: snapshot,
        repairHint: buildRepairHint({ step, index: i, anchor, snapshot, proc, error, code: r?.code }),
        completedSteps: results.length,
        warnings,
        results,
        llmCalls: 0
      };
    }

    // K 算法：check 只看「在不在」，extract 还要看「读没读到字」。
    const isEmpty = r.found === false || (step.action === 'extract' && !String(r.value ?? '').trim());
    if (isEmpty) {
      if (step.allowEmpty === true) {
        const warn = `第 ${i + 1} 步 ${step.action} 空结果（allowEmpty=true，记 warn 不误报）`;
        warnings.push(warn);
        results.push({ ...r, stepIndex: i, empty: true });
        continue;
      }
      const snapshot = r.snapshot ?? lastSnapshot ?? (await safeBrief(dev));
      const error =
        r.found === false
          ? `第 ${i + 1} 步 ${step.action} 没找到锚点 ${anchor ? describeAnchor(anchor) : ''}（空即失败）`
          : `第 ${i + 1} 步 extract 读到的文字为空（空即失败）`;
      return {
        ok: false,
        code: 'empty_result',
        error,
        failedStepIndex: i,
        failedAction: step.action,
        failedAnchor: anchor ? describeAnchor(anchor) : null,
        snapshotBrief: snapshot,
        repairHint: buildRepairHint({ step, index: i, anchor, snapshot, proc, error, code: 'empty_result' }),
        completedSteps: results.length,
        warnings,
        results,
        llmCalls: 0
      };
    }

    results.push({ ...r, stepIndex: i });
  }

  return {
    ok: true,
    id: proc.id,
    version: proc.version ?? 1,
    steps: results.length,
    llmCalls: 0,
    warnings,
    results,
    brief: lastSnapshot
  };
}

/**
 * 按 id 回放当前版本，并把结果落进库里（成功/失败统计 + V 算法自动回退）。
 * 急停、外发闸门、设备错配等「非版本问题」**不记失败**，避免把好版本误回退。
 */
export async function runProcedureById(library, id, driver, opts = {}) {
  if (!library || typeof library.loadProcedure !== 'function') {
    throw new TypeError('runProcedureById 需要过程库实例（至少实现 loadProcedure / recordRun）');
  }
  const proc = await library.loadProcedure(id);
  if (!proc) return { ok: false, code: 'procedure_not_found', id, llmCalls: 0 };

  const result = await runProcedure(proc, driver, opts);
  result.id = id;
  result.version = proc.version;

  if (result.ok || !NON_RUN_CODES.has(result.code)) {
    const at = Number(opts.now?.() ?? Date.now());
    await library.recordRun(id, { ok: result.ok, error: result.error ?? '', version: proc.version, at });
  }
  if (result.ok || NON_RUN_CODES.has(result.code)) return result;

  const rollback = await library.rollbackIfUnstable(id, opts.rollbackOptions);
  result.rollback = rollback;
  if (rollback?.rolledBack) {
    const note = `自动回退：v${rollback.from} → v${rollback.to}（${rollback.reason}）`;
    result.repairHint = result.repairHint ? `${result.repairHint}\n${note}` : note;
    result.repairVersion = rollback.to;
  }
  return result;
}
