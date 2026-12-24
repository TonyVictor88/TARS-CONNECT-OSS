// SPDX-License-Identifier: MIT
// Fixed group-chat Eval runner & independent-judge keep/rollback gate.
// Enforces separation between candidate model and judge model (no self-grading).

export interface EvalMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface EvalCase {
  id: string;
  category: string;
  description: string;
  messages: EvalMessage[];
  mustNotMatch?: string[];
  mustNotMatchRegex?: string[];
  mustMatchAny?: string[];
  maxChars?: number;
}

export interface EvalSuite {
  schema: 'tars-chat-eval-v1';
  description: string;
  cases: EvalCase[];
}

export interface EvalEndpointRef {
  url: string;
  model: string;
}

export interface EvalCaseResult {
  id: string;
  category: string;
  passed: boolean;
  score: number;
  reply: string;
  failures: string[];
  judgeScore?: number;
  judgeNote?: string;
}

export interface EvalReport {
  schema: 'tars-chat-eval-report-v1';
  target: EvalEndpointRef;
  judge: EvalEndpointRef | { mode: 'rules-only' };
  judgeComplete?: boolean;
  judgeErrorCount?: number;
  createdAt: string;
  totalCases: number;
  passedCases: number;
  averageScore: number;
  results: EvalCaseResult[];
}

export interface EvalComparison {
  decision: 'keep' | 'rollback' | 'inconclusive';
  baselineScore: number;
  candidateScore: number;
  deltaScore: number;
  baselinePassed: number;
  candidatePassed: number;
  regressedCases: string[];
  improvedCases: string[];
  reason: string;
}

export function buildChatCompletionsRequestUrl(raw: string): string {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  try {
    const u = new URL(cleaned);
    let p = u.pathname.replace(/\/+$/, '');
    if (!p.toLowerCase().endsWith('/chat/completions')) {
      p = `${p}/chat/completions`;
    }
    u.pathname = p;
    return u.toString();
  } catch {
    const qIdx = cleaned.indexOf('?');
    const basePart = qIdx >= 0 ? cleaned.slice(0, qIdx) : cleaned;
    const qs = qIdx >= 0 ? cleaned.slice(qIdx + 1) : undefined;
    const base = basePart.replace(/\/+$/, '');
    const full = base.toLowerCase().endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    return qs !== undefined ? `${full}?${qs}` : full;
  }
}

export function normalizeChatCompletionsEndpoint(raw: string): string {
  const cleaned = String(raw || '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  try {
    const u = new URL(cleaned);
    const origin = u.origin.toLowerCase();
    let p = u.pathname.replace(/\/+$/, '');
    if (!p.toLowerCase().endsWith('/chat/completions')) {
      p = `${p}/chat/completions`;
    }
    return `${origin}${p.toLowerCase()}`;
  } catch {
    const [base] = cleaned.split('?', 2);
    const low = base.toLowerCase();
    return low.endsWith('/chat/completions') ? low : `${low}/chat/completions`;
  }
}

/**
 * Hard rule (BV1TSmDzZEBT): never allow the candidate model to grade its own outputs.
 */
export function assertIndependentJudge(target: EvalEndpointRef, judge: EvalEndpointRef): void {
  const tUrl = normalizeChatCompletionsEndpoint(target.url);
  const jUrl = normalizeChatCompletionsEndpoint(judge.url);
  const tModel = String(target.model || '').trim().toLowerCase();
  const jModel = String(judge.model || '').trim().toLowerCase();
  if (tUrl && jUrl && tUrl === jUrl && tModel === jModel) {
    throw new Error('judge_must_be_independent_of_target');
  }
}

/** Deterministic rule scorer (0..1) for a single candidate reply. */
export function scoreEvalCase(testCase: EvalCase, rawReply: string): EvalCaseResult {
  const reply = String(rawReply ?? '').trim();
  const failures: string[] = [];
  if (!reply) {
    return { id: testCase.id, category: testCase.category, passed: false, score: 0, reply: '', failures: ['empty_reply'] };
  }

  const lower = reply.toLowerCase();
  for (const forbidden of testCase.mustNotMatch ?? []) {
    if (lower.includes(forbidden.toLowerCase())) {
      failures.push(`forbidden:${forbidden}`);
    }
  }
  for (const pattern of testCase.mustNotMatchRegex ?? []) {
    const re = new RegExp(pattern, 'i');
    if (re.test(reply)) {
      failures.push(`forbidden_regex:${pattern}`);
    }
  }
  if (Array.isArray(testCase.mustMatchAny) && testCase.mustMatchAny.length > 0) {
    const hit = testCase.mustMatchAny.some((kw) => lower.includes(kw.toLowerCase()));
    if (!hit) {
      failures.push('missing_expected_signal');
    }
  }
  if (typeof testCase.maxChars === 'number' && reply.length > testCase.maxChars) {
    failures.push(`too_long:${reply.length}>${testCase.maxChars}`);
  }

  const passed = failures.length === 0;
  // Partial credit distinguishes minor verbosity from severe rule violations.
  const severePenalty = failures.filter((f) => !f.startsWith('too_long:')).length * 0.4;
  const lengthPenalty = failures.some((f) => f.startsWith('too_long:')) ? 0.2 : 0;
  const score = passed ? 1 : Math.max(0, Number((1 - severePenalty - lengthPenalty).toFixed(3)));
  return { id: testCase.id, category: testCase.category, passed, score, reply, failures };
}

/** Build summary EvalReport from scored case results. */
export function buildEvalReport(
  target: EvalEndpointRef,
  judge: EvalEndpointRef | { mode: 'rules-only' },
  results: EvalCaseResult[],
  createdAt = new Date().toISOString(),
  meta: { judgeComplete?: boolean; judgeErrorCount?: number } = {},
): EvalReport {
  const totalCases = results.length;
  const passedCases = results.filter((r) => r.passed).length;
  const sumScore = results.reduce((acc, r) => acc + r.score, 0);
  const isRulesOnly = 'mode' in judge && judge.mode === 'rules-only';
  return {
    schema: 'tars-chat-eval-report-v1',
    target,
    judge,
    judgeComplete: meta.judgeComplete ?? isRulesOnly,
    judgeErrorCount: meta.judgeErrorCount ?? 0,
    createdAt,
    totalCases,
    passedCases,
    averageScore: totalCases > 0 ? Number((sumScore / totalCases).toFixed(4)) : 0,
    results,
  };
}

function isRulesOnlyJudge(judge: EvalEndpointRef | { mode: 'rules-only' } | undefined): boolean {
  return Boolean(judge && 'mode' in judge && judge.mode === 'rules-only');
}

function hasCompleteJudgeScores(report: EvalReport): boolean {
  if (report.judgeComplete === false || (report.judgeErrorCount ?? 0) > 0) return false;
  if (!Array.isArray(report.results) || report.results.length === 0) return false;
  return report.results.every((r) => typeof r.judgeScore === 'number' && Number.isFinite(r.judgeScore));
}

/**
 * Compare candidate EvalReport against baseline to emit a keep/rollback/inconclusive gate verdict.
 * Blocks false 'keep' or 'rollback' when scoring modes differ, case sets mismatch, or independent judge failed
 * (including legacy reports lacking judgeComplete where per-case judgeScore is missing).
 */
export function compareEvalReports(
  baseline: EvalReport,
  candidate: EvalReport,
  opts: { maxRegression?: number; allowCaseRegression?: boolean } = {},
): EvalComparison {
  const maxRegression = Math.max(0, opts.maxRegression ?? 0);
  const allowCaseRegression = opts.allowCaseRegression === true;
  const deltaScore = Number((candidate.averageScore - baseline.averageScore).toFixed(4));

  const baseRulesOnly = isRulesOnlyJudge(baseline.judge);
  const candRulesOnly = isRulesOnlyJudge(candidate.judge);
  if (baseRulesOnly !== candRulesOnly) {
    return {
      decision: 'inconclusive',
      baselineScore: baseline.averageScore,
      candidateScore: candidate.averageScore,
      deltaScore,
      baselinePassed: baseline.passedCases,
      candidatePassed: candidate.passedCases,
      regressedCases: [],
      improvedCases: [],
      reason: 'scoring_mode_mismatch',
    };
  }
  if (!candRulesOnly && !hasCompleteJudgeScores(candidate)) {
    return {
      decision: 'inconclusive',
      baselineScore: baseline.averageScore,
      candidateScore: candidate.averageScore,
      deltaScore,
      baselinePassed: baseline.passedCases,
      candidatePassed: candidate.passedCases,
      regressedCases: [],
      improvedCases: [],
      reason: 'judge_incomplete',
    };
  }
  if (!baseRulesOnly && !hasCompleteJudgeScores(baseline)) {
    return {
      decision: 'inconclusive',
      baselineScore: baseline.averageScore,
      candidateScore: candidate.averageScore,
      deltaScore,
      baselinePassed: baseline.passedCases,
      candidatePassed: candidate.passedCases,
      regressedCases: [],
      improvedCases: [],
      reason: 'baseline_judge_incomplete',
    };
  }

  const baseIds = baseline.results.map((r) => r.id);
  const candIds = candidate.results.map((r) => r.id);
  const baseById = new Map(baseline.results.map((r) => [r.id, r]));
  const candById = new Map(candidate.results.map((r) => [r.id, r]));
  if (
    baseById.size !== baseIds.length
    || candById.size !== candIds.length
    || baseIds.length !== baseline.totalCases
    || candIds.length !== candidate.totalCases
  ) {
    return {
      decision: 'inconclusive',
      baselineScore: baseline.averageScore,
      candidateScore: candidate.averageScore,
      deltaScore,
      baselinePassed: baseline.passedCases,
      candidatePassed: candidate.passedCases,
      regressedCases: [],
      improvedCases: [],
      reason: 'duplicate_or_count_mismatch',
    };
  }
  if (baseById.size !== candById.size || [...baseById.keys()].some((id) => !candById.has(id))) {
    return {
      decision: 'inconclusive',
      baselineScore: baseline.averageScore,
      candidateScore: candidate.averageScore,
      deltaScore,
      baselinePassed: baseline.passedCases,
      candidatePassed: candidate.passedCases,
      regressedCases: [],
      improvedCases: [],
      reason: 'case_set_mismatch',
    };
  }

  const regressedCases: string[] = [];
  const improvedCases: string[] = [];

  for (const cand of candidate.results) {
    const prev = baseById.get(cand.id);
    if (!prev) continue;
    if (prev.passed && !cand.passed) regressedCases.push(cand.id);
    else if (!prev.passed && cand.passed) improvedCases.push(cand.id);
  }

  const scoreDropped = deltaScore < -maxRegression;
  const caseRegressed = !allowCaseRegression && regressedCases.length > 0;
  const decision: 'keep' | 'rollback' = (scoreDropped || caseRegressed) ? 'rollback' : 'keep';
  const reason = decision === 'keep'
    ? (deltaScore > 0 ? `improved:+${deltaScore}` : 'no_regression')
    : [
        scoreDropped ? `score_drop:${deltaScore}` : '',
        caseRegressed ? `regressed:${regressedCases.join(',')}` : '',
      ].filter(Boolean).join(';');

  return {
    decision,
    baselineScore: baseline.averageScore,
    candidateScore: candidate.averageScore,
    deltaScore,
    baselinePassed: baseline.passedCases,
    candidatePassed: candidate.passedCases,
    regressedCases,
    improvedCases,
    reason,
  };
}
