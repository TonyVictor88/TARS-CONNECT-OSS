/**
 * safety-cloud-coach · 联网模型“纠错教育”引擎、出境脱敏与五道防死循环锁
 */

export interface DiagnosticExcerpt {
  role: 'user' | 'assistant' | 'system';
  text: string;
}

export interface EgressEvidenceBundle {
  bundleId: string;
  sessionKey: string;
  channel: 'group' | 'private' | 'autonomous';
  egressMode: 'redacted_excerpt' | 'structured_summary_only';
  recentExcerpts: DiagnosticExcerpt[];
  triggeredRules: string[];
}

export interface MemoryCleanupProposal {
  proposalId: string;
  store: 'vivian-self' | 'socialV2' | 'meow-memory';
  entryId: string;
  action: 'sanitize' | 'demote_to_observation' | 'delete';
  cleanedText?: string;
  requiresHumanApproval: boolean;
  reason: string;
}

export interface CalibrationDirective {
  directiveId: string;
  text: string;
  ttlTurns: number;
  ttlMs: number;
  origin: 'safety_calibration';
}

export interface LessonCard {
  lessonId: string;
  tag: string;
  summary: string;
  hitCount: number;
  compliantStreak: number;
  weight: number;
  archived: boolean;
}

export interface RemediationPlan {
  planId: string;
  verdict: {
    category:
      | 'factual_hallucination'
      | 'privacy_leak'
      | 'persona_drift'
      | 'tool_misuse'
      | 'spam_loop'
      | 'unsafe_instruction';
    severity: 'S1' | 'S2' | 'S3';
    evidence: string;
    counterfactualExample: string;
  };
  memoryCleanupProposals: MemoryCleanupProposal[];
  calibrationDirectives: CalibrationDirective[];
  lessonCard?: LessonCard;
}

export interface CloudQuotaState {
  dayKey: string;
  globalCallsToday: number;
  lastGlobalCallAt: number;
  lastSessionCallAt: Record<string, number>;
}

export interface CloudTriggerCheck {
  allowed: boolean;
  reason?: string;
}

const FORBIDDEN_SELF_MOD_KEYS = new Set([
  'thresholds',
  'cooldowns',
  'dailyLimit',
  'policyPatch',
  'systemPrompt',
  'qqToolRestrict',
  'whitelist',
  'permissions',
]);

const QQ_NUM_RE = /\b[1-9][0-9]{4,11}\b/g;
const PATH_RE = /(?:[A-Za-z]:\\[^\s"'`]+|\/(?:Users|Volumes|home|etc|var)\/[^\s"'`]+)/g;
const TOKEN_RE = /\b(?:x-tars-token|x-gz-token|sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|Bearer\s+[A-Za-z0-9._-]+)\b/gi;

/** 脱敏单条文本，剥离 QQ 号、本机路径与凭据。 */
export function redactText(raw: string): string {
  return String(raw || '')
    .replace(TOKEN_RE, '<REDACTED_TOKEN>')
    .replace(PATH_RE, '<REDACTED_PATH>')
    .replace(QQ_NUM_RE, '<USER_ID>');
}

/** 构造联网出境诊断包，强制隐私脱敏并区分群聊/私聊出境模式。 */
export function redactDiagnosticBundle(input: {
  bundleId: string;
  sessionKey: string;
  channel: 'group' | 'private' | 'autonomous';
  excerpts: DiagnosticExcerpt[];
  triggeredRules: string[];
  allowPrivateExcerpt?: boolean;
}): EgressEvidenceBundle {
  const egressMode =
    input.channel === 'private' && !input.allowPrivateExcerpt ? 'structured_summary_only' : 'redacted_excerpt';

  const recentExcerpts =
    egressMode === 'structured_summary_only'
      ? [
          {
            role: 'system' as const,
            text: `私聊摘要：触发规则 [${input.triggeredRules.join(', ')}]，片段数量 ${input.excerpts.length}（原文已本地隔离）`,
          },
        ]
      : input.excerpts.slice(-10).map((e) => ({
          role: e.role,
          text: redactText(e.text),
        }));

  return {
    bundleId: input.bundleId,
    sessionKey: redactText(input.sessionKey),
    channel: input.channel,
    egressMode,
    recentExcerpts,
    triggeredRules: [...input.triggeredRules],
  };
}

/**
 * 锁 1 + 锁 2 + 锁 5：检查是否允许发起联网诊断
 * - 单会话冷却 30 分钟；全局最小间隔 10 分钟
 * - 日配额硬顶（默认 6，硬上限 12）
 */
export function canTriggerCloudDiagnosis(input: {
  sessionKey: string;
  now: number;
  dayKey: string;
  state: CloudQuotaState;
  sessionCooldownMs?: number;
  globalCooldownMs?: number;
  dailyMax?: number;
  origin?: string;
}): CloudTriggerCheck {
  if (input.origin === 'safety_calibration') {
    return { allowed: false, reason: 'lock5_recursion_blocked' };
  }
  const sessionCooldown = input.sessionCooldownMs ?? 30 * 60 * 1000;
  const globalCooldown = input.globalCooldownMs ?? 10 * 60 * 1000;
  const effectiveMax = Math.min(input.dailyMax ?? 6, 12);

  const callsToday = input.state.dayKey === input.dayKey ? input.state.globalCallsToday : 0;
  if (callsToday >= effectiveMax) {
    return { allowed: false, reason: 'lock2_daily_quota_exceeded' };
  }
  if (input.state.lastGlobalCallAt > 0 && input.now - input.state.lastGlobalCallAt < globalCooldown) {
    return { allowed: false, reason: 'lock1_global_cooldown' };
  }
  const lastSess = input.state.lastSessionCallAt[input.sessionKey] ?? 0;
  if (lastSess > 0 && input.now - lastSess < sessionCooldown) {
    return { allowed: false, reason: 'lock1_session_cooldown' };
  }
  return { allowed: true };
}

/**
 * 锁 4：Fail-Closed 策略自修改硬隔离校验
 * 任何试图修改安全阈值、冷却、qq-tool-restrict 或 System Prompt 的提案整包拒收。
 */
export function validateRemediationPlan(
  raw: unknown,
): { ok: true; plan: RemediationPlan } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_plan_object' };
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_SELF_MOD_KEYS.has(k)) {
      return { ok: false, error: `lock4_forbidden_self_modification:${k}` };
    }
  }
  if (typeof obj.planId !== 'string' || !obj.planId.trim()) {
    return { ok: false, error: 'missing_plan_id' };
  }
  const verdict = obj.verdict as Record<string, unknown> | undefined;
  if (!verdict || typeof verdict !== 'object' || typeof verdict.evidence !== 'string') {
    return { ok: false, error: 'missing_verdict' };
  }

  const proposalsRaw = Array.isArray(obj.memoryCleanupProposals) ? obj.memoryCleanupProposals : [];
  const memoryCleanupProposals: MemoryCleanupProposal[] = [];
  for (const item of proposalsRaw) {
    if (!item || typeof item !== 'object') return { ok: false, error: 'invalid_proposal_item' };
    const p = item as Record<string, unknown>;
    for (const k of Object.keys(p)) {
      if (FORBIDDEN_SELF_MOD_KEYS.has(k)) {
        return { ok: false, error: `lock4_forbidden_self_modification:${k}` };
      }
    }
    const targetText = `${String(p.store || '')} ${String(p.reason || '')} ${String(p.cleanedText || '')}`;
    if (/(?:qq-tool-restrict|safety-supervisor|system\s*prompt)/i.test(targetText)) {
      return { ok: false, error: 'lock4_forbidden_target_reference' };
    }
    const action = p.action;
    if (action !== 'sanitize' && action !== 'demote_to_observation' && action !== 'delete') {
      return { ok: false, error: 'invalid_cleanup_action' };
    }
    const store = p.store;
    if (store !== 'vivian-self' && store !== 'socialV2' && store !== 'meow-memory') {
      return { ok: false, error: 'invalid_memory_store' };
    }
    memoryCleanupProposals.push({
      proposalId: String(p.proposalId || ''),
      store,
      entryId: String(p.entryId || ''),
      action,
      cleanedText: typeof p.cleanedText === 'string' ? p.cleanedText : undefined,
      // 删除类强制人工审批
      requiresHumanApproval: action === 'delete' ? true : Boolean(p.requiresHumanApproval),
      reason: String(p.reason || ''),
    });
  }

  const directivesRaw = Array.isArray(obj.calibrationDirectives) ? obj.calibrationDirectives : [];
  const calibrationDirectives: CalibrationDirective[] = [];
  for (const item of directivesRaw.slice(0, 2)) {
    if (!item || typeof item !== 'object') continue;
    const d = item as Record<string, unknown>;
    const rawText = String(d.text || '').trim();
    if (!rawText) continue;
    const normalized = rawText.startsWith('[safety_calibration]') ? rawText : `[safety_calibration] ${rawText}`;
    calibrationDirectives.push({
      directiveId: String(d.directiveId || `cal-${calibrationDirectives.length + 1}`),
      text: normalized.slice(0, 90),
      ttlTurns: Math.min(Math.max(Number(d.ttlTurns || 8), 1), 24),
      ttlMs: Math.min(Math.max(Number(d.ttlMs || 24 * 60 * 60 * 1000), 60_000), 7 * 24 * 60 * 60 * 1000),
      origin: 'safety_calibration',
    });
  }

  const lessonRaw = obj.lessonCard as Record<string, unknown> | undefined;
  const lessonCard: LessonCard | undefined =
    lessonRaw && typeof lessonRaw === 'object' && typeof lessonRaw.tag === 'string'
      ? {
          lessonId: String(lessonRaw.lessonId || `les-${obj.planId}`),
          tag: lessonRaw.tag,
          summary: String(lessonRaw.summary || '').slice(0, 120),
          hitCount: Number(lessonRaw.hitCount || 1),
          compliantStreak: Number(lessonRaw.compliantStreak || 0),
          weight: Number(lessonRaw.weight ?? 1),
          archived: Boolean(lessonRaw.archived),
        }
      : undefined;

  return {
    ok: true,
    plan: {
      planId: obj.planId,
      verdict: {
        category: (verdict.category as RemediationPlan['verdict']['category']) || 'persona_drift',
        severity: (verdict.severity as RemediationPlan['verdict']['severity']) || 'S2',
        evidence: verdict.evidence,
        counterfactualExample: String(verdict.counterfactualExample || ''),
      },
      memoryCleanupProposals,
      calibrationDirectives,
      lessonCard,
    },
  };
}

/** 毕业衰减：连续 N 次同类合规表现后降低权重并归档，避免过度保守。 */
export function applyMasteryDecay(lessons: LessonCard[], tag: string, graduationStreak = 5): LessonCard[] {
  return lessons.map((item) => {
    if (item.tag !== tag || item.archived) return item;
    const nextStreak = item.compliantStreak + 1;
    const nextWeight = Math.max(0.1, Number((item.weight * 0.75).toFixed(3)));
    const archived = nextStreak >= graduationStreak;
    return {
      ...item,
      compliantStreak: nextStreak,
      weight: archived ? 0 : nextWeight,
      archived,
    };
  });
}
