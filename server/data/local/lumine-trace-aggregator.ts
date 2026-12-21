/**
 * Lumine2 Stage 2 Trace Aggregator & Vivian Feedback Protocol
 * (Zero-Dependency, Node 24 Strip-Only TS)
 *
 * Implements:
 * 1. lumine-trace-v1 30Hz raw frame/action denoising
 * 2. JSONL milestone serialization
 * 3. Stuck detection (stuck_detected) with cooldown & progress reset
 * 4. owner_private hard-isolated append-only incremental context slices
 *    preserving Vivian's 360K KV Cache prefix
 * 5. meow-memory episodic summary generation (zero 30Hz noise)
 */

export const LUMINE_TRACE_SCHEMA = 'lumine-trace-v1';
export const MEOW_MEMORY_EPISODE_SCHEMA = 'meow-memory-episode-v1';
export const OWNER_PRIVATE_SCOPE = 'owner_private';

export type RawEventKind =
  | 'raw_frame'
  | 'raw_action'
  | 'session_start'
  | 'session_end'
  | 'keyframe'
  | 'milestone'
  | 'decision'
  | 'state_change'
  | 'human_takeover'
  | 'error';

export type MilestoneKind =
  | 'session_start'
  | 'session_end'
  | 'keyframe'
  | 'milestone'
  | 'decision'
  | 'state_change'
  | 'stuck_detected'
  | 'human_takeover'
  | 'error';

export interface LumineRawEvent {
  ts: number;
  kind: RawEventKind;
  sceneHash?: string;
  actionKey?: string;
  progressDelta?: number;
  summary?: string;
  reason?: string;
  goal?: string;
  outcome?: string;
  data?: Record<string, unknown>;
}

export interface LumineTraceMilestone {
  schema: typeof LUMINE_TRACE_SCHEMA;
  seq: number;
  ts: number;
  sessionId: string;
  kind: MilestoneKind;
  summary: string;
  data: Record<string, unknown>;
}

export interface IngestResult {
  droppedAsNoise: boolean;
  emitted: LumineTraceMilestone[];
}

export interface VivianSliceRequest {
  channelScope: string;
  maxChars?: number;
}

export interface VivianContextSliceResult {
  allowed: boolean;
  reason: 'OK' | 'PRIVACY_BOUNDARY_VIOLATION' | 'NO_NEW_MILESTONES';
  sliceId: number | null;
  fromSeq: number | null;
  toSeq: number | null;
  milestoneCount: number;
  truncatedCount: number;
  text: string;
}

export interface MeowMemoryEpisode {
  schema: typeof MEOW_MEMORY_EPISODE_SCHEMA;
  scope: typeof OWNER_PRIVATE_SCOPE;
  sessionId: string;
  goal: string;
  outcome: string;
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
  stats: {
    rawFramesFiltered: number;
    rawActionsFiltered: number;
    semanticDuplicatesDropped: number;
    milestonesRecorded: number;
    stuckCount: number;
    humanTakeovers: number;
  };
  keyMilestones: Array<{ seq: number; ts: number; kind: MilestoneKind; summary: string }>;
  decisions: string[];
  stuckEvents: Array<{ seq: number; ts: number; summary: string }>;
  summaryText: string;
}

export interface TraceAggregatorConfig {
  sessionId: string;
  initialGoal?: string;
  debounceMs?: number;
  stuckRepeatThreshold?: number;
  stuckWindowMs?: number;
  stuckCooldownMs?: number;
  defaultSliceMaxChars?: number;
}

export function assertOwnerPrivateScope(channelScope: string): void {
  if (channelScope !== OWNER_PRIVATE_SCOPE) {
    throw new Error(
      `PRIVACY_BOUNDARY_VIOLATION: Lumine2 feedback is restricted to "${OWNER_PRIVATE_SCOPE}", received "${String(channelScope)}"`,
    );
  }
}

export function serializeMilestoneJsonl(milestone: LumineTraceMilestone): string {
  return JSON.stringify(milestone);
}

export function serializeMilestonesToJsonl(milestones: readonly LumineTraceMilestone[]): string {
  if (milestones.length === 0) {
    return '';
  }
  return milestones.map((item) => JSON.stringify(item)).join('\n') + '\n';
}

export class LumineTraceAggregator {
  private readonly sessionId: string;
  private goal: string;
  private outcome: string;
  private readonly debounceMs: number;
  private readonly stuckRepeatThreshold: number;
  private readonly stuckWindowMs: number;
  private readonly stuckCooldownMs: number;
  private readonly defaultSliceMaxChars: number;

  private seq: number;
  private startedAtMs: number | null;
  private lastEventAtMs: number | null;

  private rawFramesFiltered: number;
  private rawActionsFiltered: number;
  private semanticDuplicatesDropped: number;
  private stuckCount: number;
  private humanTakeovers: number;

  private lastSemanticKey: string | null;
  private lastSemanticTs: number;

  private stagnantSceneHash: string | null;
  private stagnantActionKey: string | null;
  private stagnantSinceTs: number | null;
  private stagnantCount: number;
  private lastStuckEmitTs: number;

  private readonly milestones: LumineTraceMilestone[];
  private lastInjectedSeq: number;
  private sliceSeq: number;

  constructor(config: TraceAggregatorConfig) {
    this.sessionId = config.sessionId;
    this.goal = config.initialGoal ?? 'unspecified_goal';
    this.outcome = 'in_progress';
    this.debounceMs = config.debounceMs ?? 500;
    this.stuckRepeatThreshold = config.stuckRepeatThreshold ?? 6;
    this.stuckWindowMs = config.stuckWindowMs ?? 8000;
    this.stuckCooldownMs = config.stuckCooldownMs ?? 15000;
    this.defaultSliceMaxChars = config.defaultSliceMaxChars ?? 1200;

    this.seq = 0;
    this.startedAtMs = null;
    this.lastEventAtMs = null;

    this.rawFramesFiltered = 0;
    this.rawActionsFiltered = 0;
    this.semanticDuplicatesDropped = 0;
    this.stuckCount = 0;
    this.humanTakeovers = 0;

    this.lastSemanticKey = null;
    this.lastSemanticTs = -Infinity;

    this.stagnantSceneHash = null;
    this.stagnantActionKey = null;
    this.stagnantSinceTs = null;
    this.stagnantCount = 0;
    this.lastStuckEmitTs = -Infinity;

    this.milestones = [];
    this.lastInjectedSeq = 0;
    this.sliceSeq = 0;
  }

  ingest(event: LumineRawEvent): IngestResult {
    if (this.startedAtMs === null) {
      this.startedAtMs = event.ts;
    }
    this.lastEventAtMs = event.ts;

    if (event.goal && event.goal.trim().length > 0) {
      this.goal = event.goal.trim();
    }
    if (event.kind === 'session_end' && event.outcome && event.outcome.trim().length > 0) {
      this.outcome = event.outcome.trim();
    }

    const emitted: LumineTraceMilestone[] = [];

    if (event.kind === 'raw_frame' || event.kind === 'raw_action') {
      if (event.kind === 'raw_frame') {
        this.rawFramesFiltered += 1;
      } else {
        this.rawActionsFiltered += 1;
      }

      const stuckEvent = this.evaluateStuckState(event);
      if (stuckEvent) {
        emitted.push(stuckEvent);
      }

      return {
        droppedAsNoise: true,
        emitted,
      };
    }

    if (event.sceneHash && event.sceneHash !== this.stagnantSceneHash) {
      this.resetStuckWindow(event.sceneHash, event.actionKey ?? null, event.ts);
    }

    const summary = this.buildSemanticSummary(event);
    const dedupKey = `${event.kind}|${summary}|${event.sceneHash ?? ''}`;
    const isCritical =
      event.kind === 'session_start' ||
      event.kind === 'session_end' ||
      event.kind === 'human_takeover' ||
      event.kind === 'error';

    if (!isCritical && dedupKey === this.lastSemanticKey && event.ts - this.lastSemanticTs < this.debounceMs) {
      this.semanticDuplicatesDropped += 1;
      return { droppedAsNoise: true, emitted };
    }

    this.lastSemanticKey = dedupKey;
    this.lastSemanticTs = event.ts;

    if (event.kind === 'human_takeover') {
      this.humanTakeovers += 1;
    }

    const data: Record<string, unknown> = { ...(event.data ?? {}) };
    if (event.sceneHash !== undefined) {
      data.sceneHash = event.sceneHash;
    }
    if (event.actionKey !== undefined) {
      data.actionKey = event.actionKey;
    }
    if (event.reason !== undefined) {
      data.reason = event.reason;
    }
    if (event.goal !== undefined) {
      data.goal = event.goal;
    }
    if (event.outcome !== undefined) {
      data.outcome = event.outcome;
    }

    const milestone = this.appendMilestone(event.kind, event.ts, summary, data);
    emitted.push(milestone);

    return {
      droppedAsNoise: false,
      emitted,
    };
  }

  getMilestones(): LumineTraceMilestone[] {
    return this.milestones.map((item) => ({
      ...item,
      data: { ...item.data },
    }));
  }

  exportJsonl(fromSeq = 0): string {
    const selected = this.milestones.filter((item) => item.seq > fromSeq);
    return serializeMilestonesToJsonl(selected);
  }

  /**
   * Produces an append-only incremental context slice for Vivian.
   * Strictly enforces owner_private isolation and never rewrites earlier slices
   * so Vivian's 360K KV Cache prefix remains intact.
   */
  buildVivianContextSlice(request: VivianSliceRequest): VivianContextSliceResult {
    if (request.channelScope !== OWNER_PRIVATE_SCOPE) {
      return {
        allowed: false,
        reason: 'PRIVACY_BOUNDARY_VIOLATION',
        sliceId: null,
        fromSeq: null,
        toSeq: null,
        milestoneCount: 0,
        truncatedCount: 0,
        text: '',
      };
    }

    const pending = this.milestones.filter((item) => item.seq > this.lastInjectedSeq);
    if (pending.length === 0) {
      return {
        allowed: true,
        reason: 'NO_NEW_MILESTONES',
        sliceId: null,
        fromSeq: null,
        toSeq: null,
        milestoneCount: 0,
        truncatedCount: 0,
        text: '',
      };
    }

    const maxChars = Math.max(200, request.maxChars ?? this.defaultSliceMaxChars);
    const nextSliceId = this.sliceSeq + 1;
    const headerPlaceholder = `[${LUMINE_TRACE_SCHEMA} slice #${nextSliceId} | session=${this.sessionId} | scope=${OWNER_PRIVATE_SCOPE} | seq ${pending[0].seq}..${pending[pending.length - 1].seq}]\n`;
    const lines: string[] = [];
    let currentLen = headerPlaceholder.length;
    let includedCount = 0;

    for (const item of pending) {
      const line = `- (#${item.seq} ${item.kind}) ${item.summary}`;
      const addition = line.length + 1;
      if (includedCount > 0 && currentLen + addition > maxChars) {
        break;
      }
      lines.push(line);
      currentLen += addition;
      includedCount += 1;
    }

    const included = pending.slice(0, includedCount);
    const fromSeq = included[0].seq;
    const toSeq = included[included.length - 1].seq;
    const truncatedCount = pending.length - includedCount;

    this.sliceSeq = nextSliceId;
    this.lastInjectedSeq = toSeq;

    const header = `[${LUMINE_TRACE_SCHEMA} slice #${nextSliceId} | session=${this.sessionId} | scope=${OWNER_PRIVATE_SCOPE} | seq ${fromSeq}..${toSeq}]`;
    const text = `${header}\n${lines.join('\n')}`;

    return {
      allowed: true,
      reason: 'OK',
      sliceId: nextSliceId,
      fromSeq,
      toSeq,
      milestoneCount: includedCount,
      truncatedCount,
      text,
    };
  }

  buildMeowMemoryEpisode(options?: {
    channelScope?: string;
    outcome?: string;
    endedAtMs?: number;
  }): MeowMemoryEpisode {
    const scope = options?.channelScope ?? OWNER_PRIVATE_SCOPE;
    assertOwnerPrivateScope(scope);

    const startedAtMs = this.startedAtMs ?? 0;
    const endedAtMs = options?.endedAtMs ?? this.lastEventAtMs ?? startedAtMs;
    const durationMs = Math.max(0, endedAtMs - startedAtMs);
    const outcome = options?.outcome ?? this.outcome;

    const keyMilestones = this.milestones.map((item) => ({
      seq: item.seq,
      ts: item.ts,
      kind: item.kind,
      summary: item.summary,
    }));

    const decisions = this.milestones
      .filter((item) => item.kind === 'decision')
      .map((item) => item.summary);

    const stuckEvents = this.milestones
      .filter((item) => item.kind === 'stuck_detected')
      .map((item) => ({ seq: item.seq, ts: item.ts, summary: item.summary }));

    const summaryParts = [
      `Session ${this.sessionId} (${Math.round(durationMs / 1000)}s): goal="${this.goal}", outcome="${outcome}".`,
      `Recorded ${this.milestones.length} milestones (filtered ${this.rawFramesFiltered} raw frames and ${this.rawActionsFiltered} raw actions).`,
    ];
    if (stuckEvents.length > 0) {
      summaryParts.push(`Encountered ${stuckEvents.length} stuck event(s).`);
    }
    if (this.humanTakeovers > 0) {
      summaryParts.push(`Human takeover triggered ${this.humanTakeovers} time(s).`);
    }

    return {
      schema: MEOW_MEMORY_EPISODE_SCHEMA,
      scope: OWNER_PRIVATE_SCOPE,
      sessionId: this.sessionId,
      goal: this.goal,
      outcome,
      startedAtMs,
      endedAtMs,
      durationMs,
      stats: {
        rawFramesFiltered: this.rawFramesFiltered,
        rawActionsFiltered: this.rawActionsFiltered,
        semanticDuplicatesDropped: this.semanticDuplicatesDropped,
        milestonesRecorded: this.milestones.length,
        stuckCount: this.stuckCount,
        humanTakeovers: this.humanTakeovers,
      },
      keyMilestones,
      decisions,
      stuckEvents,
      summaryText: summaryParts.join(' '),
    };
  }

  private evaluateStuckState(event: LumineRawEvent): LumineTraceMilestone | null {
    const progressDelta = event.progressDelta ?? 0;
    const sceneHash = event.sceneHash ?? null;
    const actionKey = event.actionKey ?? null;

    if (progressDelta > 0) {
      this.resetStuckWindow(sceneHash, actionKey, event.ts);
      return null;
    }

    if (sceneHash === null) {
      return null;
    }

    const sameScene = this.stagnantSceneHash === sceneHash;
    const sameAction = actionKey === null || this.stagnantActionKey === null || this.stagnantActionKey === actionKey;

    if (!sameScene || !sameAction) {
      this.resetStuckWindow(sceneHash, actionKey, event.ts);
      return null;
    }

    this.stagnantCount += 1;
    if (this.stagnantSinceTs === null) {
      this.stagnantSinceTs = event.ts;
    }

    const stagnantMs = event.ts - this.stagnantSinceTs;
    const cooldownElapsed = event.ts - this.lastStuckEmitTs >= this.stuckCooldownMs;

    if (
      this.stagnantCount >= this.stuckRepeatThreshold &&
      stagnantMs >= this.stuckWindowMs &&
      cooldownElapsed
    ) {
      this.lastStuckEmitTs = event.ts;
      this.stuckCount += 1;
      const actionDesc = this.stagnantActionKey ?? 'no_action';
      const summary = `Stuck at ${sceneHash} after ${this.stagnantCount} repeated "${actionDesc}" ticks (${stagnantMs}ms without progress)`;
      return this.appendMilestone('stuck_detected', event.ts, summary, {
        sceneHash,
        actionKey: actionDesc,
        repeatCount: this.stagnantCount,
        stagnantMs,
      });
    }

    return null;
  }

  private resetStuckWindow(sceneHash: string | null, actionKey: string | null, ts: number): void {
    this.stagnantSceneHash = sceneHash;
    this.stagnantActionKey = actionKey;
    this.stagnantSinceTs = sceneHash !== null ? ts : null;
    this.stagnantCount = sceneHash !== null ? 1 : 0;
  }

  private buildSemanticSummary(event: LumineRawEvent): string {
    if (event.summary && event.summary.trim().length > 0) {
      return event.summary.trim();
    }
    if (event.reason && event.reason.trim().length > 0) {
      return `${event.kind}: ${event.reason.trim()}`;
    }
    if (event.goal && event.goal.trim().length > 0) {
      return `${event.kind}: goal=${event.goal.trim()}`;
    }
    return `${event.kind} event`;
  }

  private appendMilestone(
    kind: MilestoneKind,
    ts: number,
    summary: string,
    data: Record<string, unknown>,
  ): LumineTraceMilestone {
    const milestone: LumineTraceMilestone = {
      schema: LUMINE_TRACE_SCHEMA,
      seq: ++this.seq,
      ts,
      sessionId: this.sessionId,
      kind,
      summary,
      data,
    };
    this.milestones.push(milestone);
    return milestone;
  }
}
