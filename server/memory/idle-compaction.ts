// SPDX-License-Identifier: MIT
// Idle-boundary two-phase memory consolidation & background compaction scheduler.
// Pure decision core separated from I/O callbacks; zero global singletons.

export interface CompactionSessionSnapshot {
  sessionId: string;
  lastActivityAt: number;
  contextTokens: number;
  contextWindow: number;
  currentSeq: number;
  lastCompactedSeq?: number | null;
  active?: boolean;
}

export interface IdleCompactionPolicy {
  /** Minimum idle duration before consolidation/compaction may start (default: 30 min). */
  idleMs: number;
  /** Minimum context utilization ratio (0..1) required to trigger (default: 0.60). */
  pressureThreshold: number;
}

export const DEFAULT_IDLE_COMPACTION_POLICY: Readonly<IdleCompactionPolicy> = Object.freeze({
  idleMs: 30 * 60 * 1000,
  pressureThreshold: 0.6,
});

export type IdleCompactionDecisionReason =
  | 'eligible'
  | 'skipped_active'
  | 'skipped_not_idle'
  | 'skipped_low_pressure'
  | 'skipped_already_compacted';

export interface IdleCompactionDecision {
  eligible: boolean;
  reason: IdleCompactionDecisionReason;
  idleElapsedMs: number;
  pressureRatio: number;
}

/** Pure decision function: never triggers mid-turn, below idle window, or below pressure threshold. */
export function evaluateIdleCompaction(
  session: CompactionSessionSnapshot,
  policy: IdleCompactionPolicy = DEFAULT_IDLE_COMPACTION_POLICY,
  nowMs = Date.now(),
): IdleCompactionDecision {
  const idleElapsedMs = Math.max(0, nowMs - session.lastActivityAt);
  const pressureRatio = session.contextWindow > 0
    ? Math.max(0, session.contextTokens / session.contextWindow)
    : 0;

  if (session.active) {
    return { eligible: false, reason: 'skipped_active', idleElapsedMs, pressureRatio };
  }
  if (idleElapsedMs < policy.idleMs) {
    return { eligible: false, reason: 'skipped_not_idle', idleElapsedMs, pressureRatio };
  }
  if (session.contextWindow <= 0 || pressureRatio < policy.pressureThreshold) {
    return { eligible: false, reason: 'skipped_low_pressure', idleElapsedMs, pressureRatio };
  }
  if (
    typeof session.lastCompactedSeq === 'number'
    && Number.isFinite(session.lastCompactedSeq)
    && session.currentSeq <= session.lastCompactedSeq
  ) {
    return { eligible: false, reason: 'skipped_already_compacted', idleElapsedMs, pressureRatio };
  }
  return { eligible: true, reason: 'eligible', idleElapsedMs, pressureRatio };
}

export interface ConsolidateResult {
  ok: boolean;
  savedMemories?: number;
  error?: string;
}

export interface CompactResult {
  ok: boolean;
  /** False when only a phase-1 snapshot was taken and no runtime compaction actually ran. */
  applied?: boolean;
  afterTokens?: number;
  estimatedAfterTokens?: number;
  note?: string;
  error?: string;
}

export type IdleCompactionOutcomeStatus =
  | Exclude<IdleCompactionDecisionReason, 'eligible'>
  | 'aborted_consolidate_failed'
  | 'snapshot_only'
  | 'compact_failed'
  | 'compacted';

export interface IdleCompactionOutcome {
  sessionId: string;
  status: IdleCompactionOutcomeStatus;
  idleElapsedMs: number;
  pressureRatio: number;
  savedMemories: number;
  beforeTokens: number;
  afterTokens: number | null;
  estimatedAfterTokens?: number | null;
  note?: string;
  error?: string;
}

export interface IdleCompactionDeps {
  now?: () => number;
  policy?: Partial<IdleCompactionPolicy>;
  listSessions: () => Promise<CompactionSessionSnapshot[]> | CompactionSessionSnapshot[];
  consolidate: (session: CompactionSessionSnapshot) => Promise<ConsolidateResult>;
  compact: (session: CompactionSessionSnapshot) => Promise<CompactResult>;
  onAudit?: (outcome: IdleCompactionOutcome) => void;
}

/**
 * Create a dependency-injected idle compaction runner.
 * Enforces strict two-phase order: consolidate memories FIRST, compact ONLY after phase 1 succeeds.
 */
export function createIdleCompactionRunner(deps: IdleCompactionDeps): {
  runOnce: () => Promise<IdleCompactionOutcome[]>;
} {
  const nowFn = deps.now ?? (() => Date.now());
  const policy: IdleCompactionPolicy = {
    idleMs: deps.policy?.idleMs ?? DEFAULT_IDLE_COMPACTION_POLICY.idleMs,
    pressureThreshold: deps.policy?.pressureThreshold ?? DEFAULT_IDLE_COMPACTION_POLICY.pressureThreshold,
  };

  async function runOnce(): Promise<IdleCompactionOutcome[]> {
    const nowMs = nowFn();
    const sessions = await deps.listSessions();
    const outcomes: IdleCompactionOutcome[] = [];

    for (const session of sessions) {
      const decision = evaluateIdleCompaction(session, policy, nowMs);
      if (!decision.eligible) {
        const skipOutcome: IdleCompactionOutcome = {
          sessionId: session.sessionId,
          status: decision.reason as Exclude<IdleCompactionDecisionReason, 'eligible'>,
          idleElapsedMs: decision.idleElapsedMs,
          pressureRatio: decision.pressureRatio,
          savedMemories: 0,
          beforeTokens: session.contextTokens,
          afterTokens: null,
        };
        outcomes.push(skipOutcome);
        deps.onAudit?.(skipOutcome);
        continue;
      }

      // Phase 1: consolidate/flush memories BEFORE compacting context.
      let cons: ConsolidateResult;
      try {
        cons = await deps.consolidate(session);
      } catch (err) {
        cons = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!cons || !cons.ok) {
        const aborted: IdleCompactionOutcome = {
          sessionId: session.sessionId,
          status: 'aborted_consolidate_failed',
          idleElapsedMs: decision.idleElapsedMs,
          pressureRatio: decision.pressureRatio,
          savedMemories: 0,
          beforeTokens: session.contextTokens,
          afterTokens: null,
          error: cons?.error ?? 'consolidate_failed',
        };
        outcomes.push(aborted);
        deps.onAudit?.(aborted);
        continue;
      }

      // Phase 2: background compaction only after phase 1 succeeded cleanly.
      let comp: CompactResult;
      try {
        comp = await deps.compact(session);
      } catch (err) {
        comp = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      const finalOutcome: IdleCompactionOutcome = comp && comp.ok
        ? comp.applied === false
          ? {
              sessionId: session.sessionId,
              status: 'snapshot_only',
              idleElapsedMs: decision.idleElapsedMs,
              pressureRatio: decision.pressureRatio,
              savedMemories: Math.max(0, Math.floor(cons.savedMemories ?? 0)),
              beforeTokens: session.contextTokens,
              afterTokens: null,
              estimatedAfterTokens: typeof comp.estimatedAfterTokens === 'number' ? comp.estimatedAfterTokens : null,
              ...(comp.note ? { note: comp.note } : {}),
            }
          : {
              sessionId: session.sessionId,
              status: 'compacted',
              idleElapsedMs: decision.idleElapsedMs,
              pressureRatio: decision.pressureRatio,
              savedMemories: Math.max(0, Math.floor(cons.savedMemories ?? 0)),
              beforeTokens: session.contextTokens,
              afterTokens: typeof comp.afterTokens === 'number' ? comp.afterTokens : null,
            }
        : {
            sessionId: session.sessionId,
            status: 'compact_failed',
            idleElapsedMs: decision.idleElapsedMs,
            pressureRatio: decision.pressureRatio,
            savedMemories: Math.max(0, Math.floor(cons.savedMemories ?? 0)),
            beforeTokens: session.contextTokens,
            afterTokens: null,
            error: comp?.error ?? 'compact_failed',
          };
      outcomes.push(finalOutcome);
      deps.onAudit?.(finalOutcome);
    }

    return outcomes;
  }

  return { runOnce };
}
