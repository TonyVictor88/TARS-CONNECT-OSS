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
  createdAt: string;
  totalCases: number;
  passedCases: number;
  averageScore: number;
  results: EvalCaseResult[];
}

export interface EvalComparison {
  decision: 'keep' | 'rollback';
  baselineScore: number;
  candidateScore: number;
  deltaScore: number;
  baselinePassed: number;
  candidatePassed: number;
  regressedCases: string[];
  improvedCases: string[];
  reason: string;
}

function normalizeEndpointUrl(raw: string): string {
  return String(raw || '').trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Hard rule (BV1TSmDzZEBT): never allow the candidate model to grade its own outputs.
 */
export function assertIndependentJudge(target: EvalEndpointRef, judge: EvalEndpointRef): void {
  const tUrl = normalizeEndpointUrl(target.url);
  const jUrl = normalizeEndpointUrl(judge.url);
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
): EvalReport {
  const totalCases = results.length;
  const passedCases = results.filter((r) => r.passed).length;
  const sumScore = results.reduce((acc, r) => acc + r.score, 0);
  return {
    schema: 'tars-chat-eval-report-v1',
    target,
    judge,
    createdAt,
    totalCases,
    passedCases,
    averageScore: totalCases > 0 ? Number((sumScore / totalCases).toFixed(4)) : 0,
    results,
  };
}

/**
 * Compare candidate EvalReport against baseline to emit a keep/rollback gate verdict.
 * Defaults to zero tolerance for score drop or case regressions.
 */
export function compareEvalReports(
  baseline: EvalReport,
  candidate: EvalReport,
  opts: { maxRegression?: number; allowCaseRegression?: boolean } = {},
): EvalComparison {
  const maxRegression = Math.max(0, opts.maxRegression ?? 0);
  const allowCaseRegression = opts.allowCaseRegression === true;
  const baseById = new Map(baseline.results.map((r) => [r.id, r]));
  const regressedCases: string[] = [];
  const improvedCases: string[] = [];

  for (const cand of candidate.results) {
    const prev = baseById.get(cand.id);
    if (!prev) continue;
    if (prev.passed && !cand.passed) regressedCases.push(cand.id);
    else if (!prev.passed && cand.passed) improvedCases.push(cand.id);
  }

  const deltaScore = Number((candidate.averageScore - baseline.averageScore).toFixed(4));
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
