// VIVIAN 桌面自主探索与技能闭环纯逻辑核心（零全局单例 · 零外部依赖 · 显式依赖注入）
//
// 目标闭环：
//   目标 + 主动性挡位 → 意识到自己在做什么（awarenessBrief） → Try/Diff/Stuck 反思
//   → 完成后自动起草 vivian-skills 草稿（draft, enabled=false，需主人审批转正）
//   → 复用时记录成败次数，连续失败达阈值自动标 needsReexplore=true 触发重新探索。

export const EXPLORATION_LEVELS = Object.freeze(['off', 'passive', 'curious', 'proactive']);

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
