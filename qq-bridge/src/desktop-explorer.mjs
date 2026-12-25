// VIVIAN 桌面自主探索与技能闭环纯逻辑核心（零全局单例 · 零外部依赖 · 显式依赖注入）
//
// 目标闭环：
//   目标 + 主动性挡位 → 意识到自己在做什么（awarenessBrief） → Try/Diff/Stuck 反思
//   → 完成后自动起草 vivian-skills 草稿（draft, enabled=false，需主人审批转正）
//   → 复用时记录成败次数，连续失败达阈值自动标 needsReexplore=true 触发重新探索。

import fs from 'node:fs';
import path from 'node:path';

export const EXPLORATION_LEVELS = Object.freeze(['off', 'passive', 'curious', 'proactive']);

/** 态势感知 HeatLevel → 桌面探索主动性唯一映射（SSOT：不另设第二套开关）。 */
export const HEAT_TO_EXPLORATION_MAP = Object.freeze({
  quiet: 'off',
  normal: 'passive',
  active: 'curious',
  realtime: 'proactive',
});

export function mapHeatToExplorationLevel(heatLevel) {
  const key = String(heatLevel ?? '').trim().toLowerCase();
  return HEAT_TO_EXPLORATION_MAP[key] ?? 'off';
}

function downgradeExplorationOne(level) {
  const idx = EXPLORATION_LEVELS.indexOf(level);
  return idx <= 0 ? 'off' : EXPLORATION_LEVELS[idx - 1];
}

const LEVEL_DEFAULTS = Object.freeze({
  off:       { enabled: false, maxStepsPerGoal: 0,  stuckThreshold: 2, autoDraftOnSuccess: false, staleAfterConsecutiveFails: 2, idleBeforeExploreSec: 0,   allowSelfInitiated: false },
  passive:   { enabled: true,  maxStepsPerGoal: 12, stuckThreshold: 2, autoDraftOnSuccess: true,  staleAfterConsecutiveFails: 2, idleBeforeExploreSec: 120, allowSelfInitiated: false },
  curious:   { enabled: true,  maxStepsPerGoal: 18, stuckThreshold: 2, autoDraftOnSuccess: true,  staleAfterConsecutiveFails: 2, idleBeforeExploreSec: 45,  allowSelfInitiated: true  },
  proactive: { enabled: true,  maxStepsPerGoal: 28, stuckThreshold: 2, autoDraftOnSuccess: true,  staleAfterConsecutiveFails: 2, idleBeforeExploreSec: 25,  allowSelfInitiated: true  },
});

function clampInt(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function cleanLine(raw, maxLen = 160) {
  return String(raw ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/** 归一探索策略（四档可调主动性：off / passive / curious / proactive）。 */
export function normalizeExplorationPolicy(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const level = EXPLORATION_LEVELS.includes(String(src.level ?? '').trim())
    ? String(src.level).trim()
    : 'curious';
  const base = LEVEL_DEFAULTS[level];
  return {
    level,
    enabled: src.enabled !== undefined ? src.enabled === true : base.enabled,
    allowSelfInitiated: src.allowSelfInitiated !== undefined ? src.allowSelfInitiated === true : base.allowSelfInitiated,
    maxStepsPerGoal: base.enabled ? clampInt(src.maxStepsPerGoal, base.maxStepsPerGoal, 1, 40) : 0,
    stuckThreshold: clampInt(src.stuckThreshold, base.stuckThreshold, 2, 6),
    autoDraftOnSuccess: src.autoDraftOnSuccess !== undefined ? src.autoDraftOnSuccess === true : base.autoDraftOnSuccess,
    staleAfterConsecutiveFails: clampInt(src.staleAfterConsecutiveFails, base.staleAfterConsecutiveFails, 1, 5),
    idleBeforeExploreSec: clampInt(src.idleBeforeExploreSec, base.idleBeforeExploreSec, 0, 600),
  };
}

/** 生成符合 vivian-skills.mjs 约束的 slug（小写字母/数字/连字符，≤48）。 */
function slugifyGoal(text) {
  const ascii = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  let hash = 0;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i += 1) {
    hash = ((hash << 5) - hash + s.charCodeAt(i)) >>> 0;
  }
  const suffix = hash.toString(36).slice(0, 6);
  return (ascii ? `exp-${ascii}-${suffix}` : `exp-task-${suffix}`).slice(0, 48);
}

/**
 * 创建一个单目标自主探索会话（带自我意识锚点：目标 / 当前意图 / 阶段 / 步数预算 / 教训）。
 */
export function createExplorationSession({
  goal,
  targetApp = '',
  activeSkillSlug = '',
  policy: rawPolicy = {},
  now = () => Date.now(),
} = {}) {
  const policy = normalizeExplorationPolicy(rawPolicy);
  const cleanGoal = cleanLine(goal, 120);
  if (!cleanGoal) {
    throw new Error('exploration goal is required');
  }
  const state = {
    goal: cleanGoal,
    targetApp: cleanLine(targetApp, 60),
    activeSkillSlug: cleanLine(activeSkillSlug, 48),
    phase: policy.enabled ? 'orienting' : 'aborted',
    currentIntent: policy.enabled ? `观察当前界面，规划如何完成「${cleanGoal}」` : '自主探索已关闭（level=off）',
    startedAt: now(),
    finishedAt: null,
    stuckStreak: 0,
    steps: [],
    lessons: [],
    abortReason: policy.enabled ? '' : 'policy_disabled',
    policy,
  };

  function recordStep({ action, intent = '', changed = true, ok = true, note = '', reflectionHint = '' } = {}) {
    if (!policy.enabled || state.phase === 'done' || state.phase === 'aborted') {
      return { accepted: false, phase: state.phase, abortReason: state.abortReason || 'already_finished' };
    }
    const stepNo = state.steps.length + 1;
    const entry = {
      step: stepNo,
      action: cleanLine(action, 40) || 'act',
      intent: cleanLine(intent || state.currentIntent, 120),
      changed: changed !== false,
      ok: ok !== false,
      note: cleanLine(note, 140),
      at: now(),
    };
    state.steps.push(entry);

    if (entry.ok && entry.changed) {
      state.stuckStreak = 0;
      state.phase = 'acting';
    } else {
      state.stuckStreak += 1;
      if (!entry.ok && entry.note) {
        addLesson(`第 ${stepNo} 步「${entry.action}」失败：${entry.note}`);
      }
      if (state.stuckStreak >= policy.stuckThreshold) {
        state.phase = 'stuck';
        addLesson(reflectionHint || `连续 ${state.stuckStreak} 步无进展，应切换入口或向主人确认`);
      } else {
        state.phase = 'reflecting';
      }
    }

    if (state.steps.length >= policy.maxStepsPerGoal) {
      state.phase = 'aborted';
      state.abortReason = 'step_budget_exhausted';
      state.finishedAt = now();
      return {
        accepted: true,
        budgetExhausted: true,
        stuck: state.phase === 'stuck',
        phase: state.phase,
        step: entry,
        reflectionHint: `已达到单目标步数上限（${policy.maxStepsPerGoal} 步），停止盲试并总结当前进展。`,
      };
    }

    return {
      accepted: true,
      budgetExhausted: false,
      stuck: state.phase === 'stuck',
      phase: state.phase,
      step: entry,
      reflectionHint: state.phase === 'stuck'
        ? (reflectionHint || `连续 ${state.stuckStreak} 步无变化：暂停原思路，说明你现在正在做什么并换路径或请主人确认。`)
        : '',
    };
  }

  function setIntent(intent, phase = 'acting') {
    state.currentIntent = cleanLine(intent, 120);
    if (['orienting', 'acting', 'reflecting', 'stuck'].includes(phase)) state.phase = phase;
  }

  function addLesson(lesson) {
    const clean = cleanLine(lesson, 160);
    if (!clean) return;
    if (!state.lessons.includes(clean) && state.lessons.length < 10) {
      state.lessons.push(clean);
    }
  }

  function finish(summary = '') {
    state.phase = 'done';
    state.finishedAt = now();
    if (summary) addLesson(`完成摘要：${summary}`);
    return snapshot();
  }

  function abort(reason = 'aborted_by_caller') {
    state.phase = 'aborted';
    state.abortReason = cleanLine(reason, 80);
    state.finishedAt = now();
    return snapshot();
  }

  /** 自我意识简报：让 Vivian 在每轮决策前明确知道自己在做什么、进度如何、有无卡住。 */
  function awarenessBrief() {
    const appPart = state.targetApp ? `｜软件：${state.targetApp}` : '';
    const skillPart = state.activeSkillSlug ? `｜复用技能：${state.activeSkillSlug}` : '';
    const last = state.steps.length ? state.steps[state.steps.length - 1] : null;
    const lastPart = last ? `最近一步：#${last.step} ${last.action}（${last.ok && last.changed ? '有变化' : '无进展/失败'}）` : '尚未执行动作';
    const alert = state.phase === 'stuck'
      ? `⚠️ 卡住提示：连续 ${state.stuckStreak} 步无进展，先停下换策略或问主人。`
      : '';
    return [
      `【当前意识】目标：${state.goal}${appPart}${skillPart}`,
      `阶段：${state.phase}（${state.steps.length}/${policy.maxStepsPerGoal} 步）｜当前意图：${state.currentIntent}｜${lastPart}`,
      alert,
    ].filter(Boolean).join('\n');
  }

  function snapshot() {
    return {
      ...state,
      steps: state.steps.map((s) => ({ ...s })),
      lessons: [...state.lessons],
      policy: { ...policy },
    };
  }

  return { recordStep, setIntent, addLesson, finish, abort, awarenessBrief, snapshot };
}

/**
 * 把成功的探索会话整理为 vivian-skills.mjs 的 propose 草稿载荷（严格不含伪造系统段头）。
 * 注意：只能落 draft + enabled=false，需主人审批后才成为 active 正式技能。
 */
export function buildDraftSkillFromSession(sessionSnapshot) {
  const s = sessionSnapshot && typeof sessionSnapshot === 'object' ? sessionSnapshot : null;
  if (!s || s.phase !== 'done') {
    return { ok: false, error: 'only_done_session_can_draft' };
  }
  const okSteps = Array.isArray(s.steps) ? s.steps.filter((st) => st.ok && st.changed) : [];
  if (!okSteps.length) {
    return { ok: false, error: 'no_effective_steps' };
  }
  const appLabel = s.targetApp ? `[${s.targetApp}] ` : '';
  const title = cleanLine(`${appLabel}${s.goal}`, 76);
  const summary = cleanLine(
    `探索沉淀（${okSteps.length} 步有效操作）：${s.targetApp ? `在 ${s.targetApp} 中` : ''}完成「${s.goal}」`,
    190
  );
  const stepLines = okSteps.slice(0, 12).map((st, idx) => `${idx + 1}. ${st.action}：${st.intent || st.note || '推进界面'}`);
  if (Array.isArray(s.lessons) && s.lessons.length) {
    stepLines.push('');
    stepLines.push('踩坑与注意：');
    for (const l of s.lessons.slice(0, 5)) stepLines.push(`- ${l}`);
  }
  const triggers = [s.goal];
  if (s.targetApp) triggers.push(s.targetApp);
  const tags = ['desktop-explore'];
  if (s.targetApp) tags.push(String(s.targetApp).toLowerCase().slice(0, 24));
  return {
    ok: true,
    payload: {
      slug: slugifyGoal(`${s.targetApp}-${s.goal}`),
      title,
      summary,
      steps: stepLines.join('\n').slice(0, 1900),
      triggers: triggers.map((t) => cleanLine(t, 56)).filter(Boolean).slice(0, 6),
      tags: tags.filter(Boolean).slice(0, 6),
    },
  };
}

/**
 * 记录某个正式技能在真实复用时的成败统计；连续失败达阈值时自动标记 needsReexplore=true。
 */
export function recordSkillOutcome(statsMap, slug, { ok = true, reason = '', now = Date.now() } = {}, rawPolicy = {}) {
  const key = cleanLine(slug, 48);
  if (!key) return null;
  const policy = normalizeExplorationPolicy(rawPolicy);
  const prev = (statsMap && statsMap[key]) || {
    uses: 0,
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    needsReexplore: false,
    lastUsedAt: null,
    lastReason: '',
  };
  const next = {
    uses: prev.uses + 1,
    successes: prev.successes + (ok ? 1 : 0),
    failures: prev.failures + (ok ? 0 : 1),
    consecutiveFailures: ok ? 0 : (prev.consecutiveFailures + 1),
    needsReexplore: ok ? false : (prev.consecutiveFailures + 1 >= policy.staleAfterConsecutiveFails),
    lastUsedAt: now,
    lastReason: cleanLine(reason, 120),
  };
  if (statsMap && typeof statsMap === 'object') statsMap[key] = next;
  return next;
}

/**
 * 按态势感知统一主动性 + 显卡让路 + 用户键鼠空闲，判定此刻是否允许桌面探索。
 * 用户正在使用电脑（userIdleSec < idleBeforeExploreSec）时绝不自发抢前台操控资源。
 */
export function evaluateExplorationAllowance({
  heatLevel = 'normal',
  effectiveBlocked = false,
  blockedReason = '',
  gpuBusy = false,
  userIdleSec = 0,
  selfInitiated = true,
  overridePolicy = {},
} = {}) {
  const baseLevel = mapHeatToExplorationLevel(heatLevel);
  const effLevel = gpuBusy === true ? downgradeExplorationOne(baseLevel) : baseLevel;
  const policy = normalizeExplorationPolicy({ ...overridePolicy, level: effLevel });

  if (!policy.enabled || effLevel === 'off') {
    return { allowed: false, level: effLevel, heatLevel, reason: 'heat_quiet_or_off', policy };
  }
  if (selfInitiated) {
    if (effectiveBlocked === true) {
      return { allowed: false, level: effLevel, heatLevel, reason: blockedReason || 'awareness_blocked', policy };
    }
    if (!policy.allowSelfInitiated) {
      return { allowed: false, level: effLevel, heatLevel, reason: 'passive_only_on_normal_heat', policy };
    }
    const idle = Number(userIdleSec);
    if (!Number.isFinite(idle) || idle < policy.idleBeforeExploreSec) {
      return {
        allowed: false,
        level: effLevel,
        heatLevel,
        reason: 'user_active_no_steal',
        userIdleSec: Number.isFinite(idle) ? idle : 0,
        requiredIdleSec: policy.idleBeforeExploreSec,
        policy,
      };
    }
  }
  return { allowed: true, level: effLevel, heatLevel, reason: 'ok', policy };
}

/**
 * 创建带落盘统计与 vivian-skills 草稿沉淀的桌面探索运行时（无全局单例）。
 */
export function createExplorationRuntime({
  baseDir,
  skillsStore = null,
  getIdleSec = async () => ({ ok: false, idleSec: 0 }),
  readHeatState = () => ({ heatLevel: 'normal', paused: false, gpuBusy: false, blockedReason: '' }),
  now = () => Date.now(),
} = {}) {
  const statsFile = baseDir ? path.join(path.resolve(baseDir), 'vivian-skills', 'explore-stats.json') : '';
  let activeSession = null;

  function loadStats() {
    if (!statsFile) return {};
    try {
      if (!fs.existsSync(statsFile)) return {};
      const parsed = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveStats(stats) {
    if (!statsFile) return false;
    fs.mkdirSync(path.dirname(statsFile), { recursive: true });
    const tmp = `${statsFile}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(stats, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, statsFile);
    return true;
  }

  async function getAllowance({ selfInitiated = true } = {}) {
    const heat = readHeatState() || {};
    const idleRes = selfInitiated ? await getIdleSec() : { ok: true, idleSec: 0 };
    const allowance = evaluateExplorationAllowance({
      heatLevel: heat.heatLevel || 'normal',
      effectiveBlocked: heat.paused === true || heat.blocked === true,
      blockedReason: heat.paused ? 'user_pause' : (heat.blockedReason || ''),
      gpuBusy: heat.gpuBusy === true,
      userIdleSec: idleRes && idleRes.ok ? idleRes.idleSec : 0,
      selfInitiated,
    });
    return { ...allowance, idleOk: Boolean(idleRes && idleRes.ok), idleSec: idleRes?.idleSec ?? 0, heatSource: heat.source || 'default' };
  }

  async function startSession({ goal, targetApp = '', activeSkillSlug = '', selfInitiated = false } = {}) {
    const allowance = await getAllowance({ selfInitiated });
    if (!allowance.allowed) {
      return { ok: false, error: allowance.reason, allowance };
    }
    activeSession = createExplorationSession({
      goal,
      targetApp,
      activeSkillSlug,
      policy: allowance.policy,
      now,
    });
    return {
      ok: true,
      allowance,
      awarenessBrief: activeSession.awarenessBrief(),
      session: activeSession.snapshot(),
    };
  }

  async function finishAndDraft({ summary = '', actor = {} } = {}) {
    if (!activeSession) return { ok: false, error: 'no_active_session' };
    const snap = activeSession.finish(summary);
    let draftResult = null;
    if (snap.policy.autoDraftOnSuccess && skillsStore && typeof skillsStore.proposeSkill === 'function') {
      const built = buildDraftSkillFromSession(snap);
      if (built.ok) {
        draftResult = skillsStore.proposeSkill(built.payload, actor);
      } else {
        draftResult = built;
      }
    }
    activeSession = null;
    return { ok: true, session: snap, draft: draftResult };
  }

  function recordOutcome(slug, { ok = true, reason = '' } = {}) {
    const stats = loadStats();
    const heat = readHeatState() || {};
    const level = mapHeatToExplorationLevel(heat.heatLevel || 'normal');
    const updated = recordSkillOutcome(stats, slug, { ok, reason, now: now() }, { level });
    if (updated) saveStats(stats);
    return updated;
  }

  function getStatus() {
    const stats = loadStats();
    const staleSkills = Object.entries(stats)
      .filter(([, v]) => v && v.needsReexplore === true)
      .map(([slug, v]) => ({ slug, consecutiveFailures: v.consecutiveFailures, lastReason: v.lastReason }));
    return {
      ok: true,
      activeSession: activeSession ? activeSession.snapshot() : null,
      awarenessBrief: activeSession ? activeSession.awarenessBrief() : '',
      stats,
      staleSkills,
    };
  }

  return {
    getAllowance,
    startSession,
    getActiveSession: () => activeSession,
    finishAndDraft,
    recordOutcome,
    getStatus,
  };
}

/**
 * Versioned skill promotion lifecycle with 1-click Undo rollback (OpenClaw-inspired):
 *   draft -> verified (requires passing replay verification) -> active -> rolled_back
 * Persists atomically inside `<baseDir>/vivian-skills/lifecycle.json`. Zero global singletons.
 */
export function createSkillLifecycleManager({ baseDir, now = () => Date.now() } = {}) {
  const filePath = baseDir ? path.join(path.resolve(baseDir), 'vivian-skills', 'lifecycle.json') : '';
  let memStore = {};

  function loadAll() {
    if (!filePath) return memStore;
    try {
      if (!fs.existsSync(filePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveAll(data) {
    if (!filePath) {
      memStore = data;
      return true;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, filePath);
    return true;
  }

  function registerDraft(slug, payload = {}) {
    const key = cleanLine(slug, 48);
    if (!key) return { ok: false, error: 'invalid_slug' };
    const all = loadAll();
    const prev = all[key];
    const nextVersion = (prev?.version ?? 0) + 1;
    all[key] = {
      slug: key,
      status: 'draft',
      version: nextVersion,
      payload: { ...payload },
      history: prev ? [...(prev.history || []).slice(-9), { version: prev.version, status: prev.status, payload: prev.payload, at: prev.updatedAt }] : [],
      verifiedAt: null,
      promotedAt: null,
      updatedAt: now(),
    };
    saveAll(all);
    return { ok: true, entry: all[key] };
  }

  function recordReplayVerification(slug, { passed = false, note = '' } = {}) {
    const key = cleanLine(slug, 48);
    const all = loadAll();
    const entry = all[key];
    if (!entry) return { ok: false, error: 'skill_not_found' };
    entry.verification = { passed: passed === true, note: cleanLine(note, 160), at: now() };
    if (passed === true) {
      entry.status = 'verified';
      entry.verifiedAt = now();
    } else if (entry.status === 'verified') {
      entry.status = 'draft';
    }
    entry.updatedAt = now();
    saveAll(all);
    return { ok: true, entry };
  }

  function promoteSkill(slug) {
    const key = cleanLine(slug, 48);
    const all = loadAll();
    const entry = all[key];
    if (!entry) return { ok: false, error: 'skill_not_found' };
    if (entry.status !== 'verified' || entry.verification?.passed !== true) {
      return { ok: false, error: 'replay_verification_required' };
    }
    entry.history = [...(entry.history || []).slice(-9), { version: entry.version, status: entry.status, payload: entry.payload, at: entry.updatedAt }];
    entry.status = 'active';
    entry.promotedAt = now();
    entry.updatedAt = now();
    saveAll(all);
    return { ok: true, entry };
  }

  function undoPromotion(slug) {
    const key = cleanLine(slug, 48);
    const all = loadAll();
    const entry = all[key];
    if (!entry) return { ok: false, error: 'skill_not_found' };
    const hist = Array.isArray(entry.history) ? entry.history : [];
    if (hist.length === 0) return { ok: false, error: 'no_previous_snapshot' };
    const previous = hist.pop();
    entry.history = hist;
    entry.version = previous.version;
    entry.payload = previous.payload;
    entry.status = previous.status === 'active' ? 'active' : 'rolled_back';
    entry.updatedAt = now();
    saveAll(all);
    return { ok: true, entry, restoredFromVersion: previous.version };
  }

  function getSkill(slug) {
    const key = cleanLine(slug, 48);
    const all = loadAll();
    return all[key] ?? null;
  }

  return { registerDraft, recordReplayVerification, promoteSkill, undoPromotion, getSkill, listAll: () => loadAll() };
}
