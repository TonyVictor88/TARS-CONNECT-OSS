/**
 * phone-evolve · VIVIAN 自主任务队列（自动任务）
 *
 * 定位：把「一次性 / 周期 / 每日」任务与安全闸门、历史记录、原子落盘收在一个小模块里。
 * 硬边界：
 *  - 只处理本机回环的 App 自动化，不拼 shell、不碰坐标；
 *  - 每条任务先过 gateProcedure：outward 默认严拦，必须显式 allowOutward
 *    或 policyMode=full_freedom 且 authorizedChannel=true 才放行；
 *  - 落盘一律 tmp + rename，坏文件按不存在处理，绝不把崩溃抛给回放主路径。
 */

import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { gateProcedure } from './catalog.mjs';
import { PROCEDURE_ID_RE, SAFETY_LEVELS } from './format.mjs';

export const AUTO_TASK_KINDS = Object.freeze(['once', 'interval', 'daily']);
export const AUTO_TASK_MODES = Object.freeze(['procedure', 'explore']);
export const MAX_AUTO_TASKS = 50;
export const MAX_TASK_HISTORY = 30;

/** 仓库根下的 vivian/auto-tasks.json（本文件在 qq-bridge/src/phone-evolve/）。 */
export const DEFAULT_AUTO_TASKS_FILE = path.resolve(
  fileURLToPath(new URL('../../../vivian/auto-tasks.json', import.meta.url))
);

const INTERVAL_MIN_MS = 60_000;
const INTERVAL_MAX_MS = 86_400_000;
const DAILY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const TITLE_MAX = 80;
const GOAL_MAX = 500;
const STATE_SCHEMA = 1;

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function charLen(value) {
  return Array.from(String(value)).length;
}

function asBool(value) {
  return value === true;
}

function validDateMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function clampInt(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function parseDaily(value) {
  const s = textOf(value);
  const m = DAILY_RE.exec(s);
  if (!m) return null;
  return { at: `${m[1]}:${m[2]}`, hour: Number(m[1]), minute: Number(m[2]) };
}

function nextDailyAt(daily, now) {
  const base = new Date(now);
  const next = new Date(base.getFullYear(), base.getMonth(), base.getDate(), daily.hour, daily.minute, 0, 0);
  if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  return next.getTime();
}

function isQuietHour(now) {
  const hour = new Date(now).getHours();
  return hour >= 23 || hour < 8;
}

/** 输入校验：合法返回 {ok:true, task}（task 不含 id/status，由 store 补），否则 {ok:false, errors}。 */
export function validateAutoTaskInput(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['任务必须是对象'] };
  }

  const title = textOf(raw.title);
  if (!title) errors.push('title 必填');
  else if (charLen(title) > TITLE_MAX) errors.push(`title 最多 ${TITLE_MAX} 字`);

  const kind = textOf(raw.kind).toLowerCase();
  if (!AUTO_TASK_KINDS.includes(kind)) errors.push(`kind 必须是 ${AUTO_TASK_KINDS.join(' / ')}`);

  const mode = textOf(raw.mode).toLowerCase() || 'procedure';
  if (!AUTO_TASK_MODES.includes(mode)) errors.push(`mode 必须是 ${AUTO_TASK_MODES.join(' / ')}`);

  const safetyLevel = textOf(raw.safetyLevel).toLowerCase() || 'readonly';
  if (!SAFETY_LEVELS.includes(safetyLevel)) errors.push(`safetyLevel 必须是 ${SAFETY_LEVELS.join(' / ')}`);

  const authorizedChannel = asBool(raw.authorizedChannel);
  const quietSkip = asBool(raw.quietSkip);

  let procedureId = '';
  let goal = '';
  const appPkg = textOf(raw.appPkg);
  if (mode === 'procedure') {
    procedureId = textOf(raw.procedureId);
    if (!procedureId) errors.push('mode=procedure 必须给 procedureId');
    else if (!PROCEDURE_ID_RE.test(procedureId)) errors.push('procedureId 不合法（只允许字母数字 . _ -，且不能以符号开头）');
  } else if (mode === 'explore') {
    goal = textOf(raw.goal);
    if (!goal) errors.push('mode=explore 必须给 goal');
    else if (charLen(goal) > GOAL_MAX) errors.push(`goal 最多 ${GOAL_MAX} 字`);
  }
  if (appPkg && charLen(appPkg) > 120) errors.push('appPkg 最多 120 字');

  let runAt = null;
  let intervalMs = null;
  let dailyAt = null;
  if (kind === 'once') {
    runAt = validDateMs(raw.runAt);
    if (runAt === null) errors.push('kind=once 必须给合法 runAt（毫秒时间戳）');
  } else if (kind === 'interval') {
    const clamped = clampInt(raw.intervalMs, INTERVAL_MIN_MS, INTERVAL_MAX_MS);
    if (clamped === null) errors.push(`kind=interval 必须给 intervalMs（${INTERVAL_MIN_MS}..${INTERVAL_MAX_MS}，超出会钳位）`);
    else intervalMs = clamped;
  } else if (kind === 'daily') {
    const parsed = parseDaily(raw.dailyAt ?? raw.at ?? raw.time);
    if (!parsed) errors.push("kind=daily 必须给 'HH:MM' 字符串（00:00..23:59）");
    else dailyAt = parsed.at;
  }

  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    task: {
      title,
      kind,
      mode,
      procedureId: mode === 'procedure' ? procedureId : '',
      goal: mode === 'explore' ? goal : '',
      appPkg,
      safetyLevel,
      authorizedChannel,
      quietSkip,
      runAt,
      intervalMs,
      dailyAt,
    },
  };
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

function emptyState() {
  return { schema: STATE_SCHEMA, updatedAt: 0, tasks: [], history: [] };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return emptyState();
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks.filter((t) => t && typeof t === 'object' && typeof t.id === 'string').slice(0, MAX_AUTO_TASKS).map((t) => ({
      id: String(t.id),
      title: String(t.title ?? '').slice(0, TITLE_MAX),
      kind: AUTO_TASK_KINDS.includes(t.kind) ? t.kind : 'once',
      mode: AUTO_TASK_MODES.includes(t.mode) ? t.mode : 'procedure',
      procedureId: String(t.procedureId ?? ''),
      goal: String(t.goal ?? ''),
      appPkg: String(t.appPkg ?? ''),
      safetyLevel: SAFETY_LEVELS.includes(t.safetyLevel) ? t.safetyLevel : 'readonly',
      authorizedChannel: t.authorizedChannel === true,
      quietSkip: t.quietSkip === true,
      runAt: validDateMs(t.runAt),
      intervalMs: clampInt(t.intervalMs, INTERVAL_MIN_MS, INTERVAL_MAX_MS),
      dailyAt: parseDaily(t.dailyAt)?.at ?? null,
      status: ['pending', 'active', 'done', 'blocked', 'cancelled'].includes(t.status) ? t.status : 'pending',
      createdAt: validDateMs(t.createdAt) ?? 0,
      nextRunAt: validDateMs(t.nextRunAt),
      lastRunAt: validDateMs(t.lastRunAt),
      lastResult: String(t.lastResult ?? ''),
      lastError: String(t.lastError ?? '').slice(0, 500),
    }))
    : [];
  const history = Array.isArray(raw.history)
    ? raw.history.filter((h) => h && typeof h === 'object').slice(-MAX_TASK_HISTORY).map((h) => ({
      at: validDateMs(h.at) ?? 0,
      taskId: String(h.taskId ?? ''),
      title: String(h.title ?? '').slice(0, TITLE_MAX),
      status: String(h.status ?? ''),
      code: String(h.code ?? ''),
      reason: String(h.reason ?? '').slice(0, 500),
      error: String(h.error ?? '').slice(0, 500),
    }))
    : [];
  return { schema: STATE_SCHEMA, updatedAt: validDateMs(raw.updatedAt) ?? 0, tasks, history };
}

function computeNextRun(task, now) {
  if (task.kind === 'once') return null;
  if (task.kind === 'interval') return now + (task.intervalMs ?? INTERVAL_MIN_MS);
  if (task.kind === 'daily') {
    const parsed = parseDaily(task.dailyAt);
    return parsed ? nextDailyAt(parsed, now) : null;
  }
  return null;
}

function cloneTask(task) {
  return { ...task };
}

function historyEntry(task, at, status, extra = {}) {
  return {
    at,
    taskId: task.id,
    title: task.title,
    status,
    code: String(extra.code ?? ''),
    reason: String(extra.reason ?? '').slice(0, 500),
    error: String(extra.error ?? '').slice(0, 500),
  };
}

/**
 * 持久化任务库。方法：
 *  - addTask / cancelTask / clearDone：异步（会原子落盘）
 *  - listTasks / dueTasks / getState：同步（读内存快照）
 *  - runDueTasks：异步（逐条过 gateProcedure，再调注入 runner）
 */
export function createAutoTaskStore({ file = DEFAULT_AUTO_TASKS_FILE, clock = () => Date.now() } = {}) {
  if (typeof file !== 'string' || !file.trim()) throw new TypeError('createAutoTaskStore 需要合法 file 路径');
  const storeFile = path.resolve(file.trim());

  let state;
  try {
    state = normalizeState(JSON.parse(readFileSync(storeFile, 'utf8')));
  } catch {
    state = emptyState(); // 不存在 / 坏文件：按空库处理，绝不抛
  }

  let writeChain = Promise.resolve();
  let opChain = Promise.resolve();

  function persist() {
    const snapshot = JSON.stringify({ ...state, updatedAt: Number(clock()) || Date.now() }, null, 2) + '\n';
    writeChain = writeChain.then(() => writeAtomic(storeFile, snapshot));
    return writeChain;
  }

  function exclusive(fn) {
    const prev = opChain;
    let release;
    opChain = new Promise((resolve) => { release = resolve; });
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  function trimHistory() {
    if (state.history.length > MAX_TASK_HISTORY) state.history = state.history.slice(-MAX_TASK_HISTORY);
  }

  function scheduleOf(input, now) {
    if (input.kind === 'once') return { status: 'pending', nextRunAt: input.runAt };
    if (input.kind === 'interval') return { status: 'active', nextRunAt: now + input.intervalMs };
    const parsed = parseDaily(input.dailyAt);
    return { status: 'active', nextRunAt: parsed ? nextDailyAt(parsed, now) : null };
  }

  function addTask(raw) {
    return exclusive(async () => {
      const checked = validateAutoTaskInput(raw);
      if (!checked.ok) return checked;
      if (state.tasks.length >= MAX_AUTO_TASKS) {
        return { ok: false, errors: [`任务上限 ${MAX_AUTO_TASKS} 条（先 clearDone / cancel 旧任务）`] };
      }
      const now = Number(clock()) || Date.now();
      const task = {
        id: randomUUID(),
        ...checked.task,
        createdAt: now,
        lastRunAt: null,
        lastResult: '',
        lastError: '',
        ...scheduleOf(checked.task, now),
      };
      state.tasks.push(task);
      await persist();
      return { ok: true, task: cloneTask(task) };
    });
  }

  function cancelTask(id) {
    return exclusive(async () => {
      const target = state.tasks.find((t) => t.id === String(id));
      if (!target) return { ok: false, code: 'not_found' };
      if (target.status !== 'done' && target.status !== 'cancelled') {
        target.status = 'cancelled';
        target.nextRunAt = null;
        target.lastResult = 'cancelled';
        state.history.push(historyEntry(target, Number(clock()) || Date.now(), 'cancelled'));
        trimHistory();
        await persist();
      }
      return { ok: true, task: cloneTask(target) };
    });
  }

  function listTasks() {
    return {
      ok: true,
      tasks: state.tasks.map(cloneTask),
      history: state.history.map((h) => ({ ...h })),
      total: state.tasks.length,
      active: state.tasks.filter((t) => t.status === 'pending' || t.status === 'active').length,
    };
  }

  function clearDone() {
    return exclusive(async () => {
      const before = state.tasks.length;
      state.tasks = state.tasks.filter((t) => t.status !== 'done');
      const removed = before - state.tasks.length;
      if (removed > 0) await persist();
      return { ok: true, removed };
    });
  }

  function dueTasks(now = Number(clock()) || Date.now()) {
    return state.tasks
      .filter((t) => (t.status === 'pending' || t.status === 'active') && t.nextRunAt !== null && t.nextRunAt <= now)
      .filter((t) => !(t.quietSkip && isQuietHour(now)))
      .map(cloneTask);
  }

  function runDueTasks({ now = Number(clock()) || Date.now(), runner, brakeActive = false, policyMode = '', allowOutward = false } = {}) {
    if (brakeActive === true) {
      return Promise.resolve({ ok: false, aborted: true, code: 'brake_active' });
    }
    if (typeof runner !== 'function') {
      return Promise.resolve({ ok: false, error: 'runner_missing', detail: 'runDueTasks 需要注入 runner(task)' });
    }

    return exclusive(async () => {
      const at = Number(now) || Number(clock()) || Date.now();
      const due = dueTasks(at);
      const results = [];
      let ran = 0;
      let blocked = 0;
      let failed = 0;

      for (const dueTask of due) {
        // dueTasks 返回的是快照；真正落状态必须写回 state.tasks 里的活对象，否则 done/nextRunAt 会丢。
        const task = state.tasks.find((t) => t.id === dueTask.id) ?? dueTask;
        const gate = gateProcedure(
          { safetyLevel: task.safetyLevel, authorizedChannel: task.authorizedChannel },
          { policyMode, allowOutward }
        );
        if (!gate.allowed) {
          blocked += 1;
          task.lastResult = `blocked:${gate.code}`;
          task.lastError = gate.reason;
          if (task.kind === 'once') {
            task.status = 'blocked';
            task.nextRunAt = null;
          } else {
            task.lastRunAt = at;
            task.nextRunAt = computeNextRun(task, at);
          }
          state.history.push(historyEntry(task, at, 'blocked', { code: gate.code, reason: gate.reason }));
          results.push({ taskId: task.id, status: 'blocked', code: gate.code });
          continue;
        }

        ran += 1;
        task.lastRunAt = at;
        try {
          const result = await runner(task);
          const ok = result?.ok !== false;
          const errorText = result?.error ? String(result.error).slice(0, 500) : '';
          task.lastResult = ok ? 'ok' : 'error';
          task.lastError = errorText;
          if (!ok) failed += 1;
          state.history.push(historyEntry(task, at, ok ? 'ok' : 'error', { error: errorText }));
          results.push({ taskId: task.id, status: ok ? 'ok' : 'error', error: errorText });
        } catch (error) {
          failed += 1;
          const errorText = String(error?.message ?? error).slice(0, 500);
          task.lastResult = 'error';
          task.lastError = errorText;
          state.history.push(historyEntry(task, at, 'error', { error: errorText }));
          results.push({ taskId: task.id, status: 'error', error: errorText });
        }

        if (task.kind === 'once') {
          task.status = 'done';
          task.nextRunAt = null;
        } else {
          task.nextRunAt = computeNextRun(task, at);
        }
      }

      trimHistory();
      if (due.length) await persist();
      return { ok: true, ran, blocked, failed, skipped: 0, results };
    });
  }

  return {
    file: storeFile,
    addTask,
    cancelTask,
    listTasks,
    clearDone,
    dueTasks,
    runDueTasks,
  };
}
