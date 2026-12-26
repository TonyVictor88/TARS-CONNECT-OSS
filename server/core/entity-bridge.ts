// SPDX-License-Identifier: MIT
// Universal Software Bridge pure core (Entity-First v0.1).
// Zero global singletons, zero qq-bridge imports, safe for both `core` and `full` packages.
// Enforces namespaced resources, metadata-only discovery, default-deny grants, audience intersection,
// monotonic revocation/kill-switch, and short-path routing to keep loop latency low.

export type BridgeId = string;

export type BridgeAction =
  | 'discover'
  | 'read'
  | 'history'
  | 'reply'
  | 'publish'
  | 'memory.search'
  | 'memory.propose'
  | 'desktop.act';

const ALLOWED_ACTIONS: ReadonlySet<BridgeAction> = new Set([
  'discover',
  'read',
  'history',
  'reply',
  'publish',
  'memory.search',
  'memory.propose',
  'desktop.act',
]);

export interface ResourceRef {
  readonly platform: string;
  readonly accountId: string;
  readonly kind: string;
  readonly nativeId: string;
  /** Monotonic membership/attachment generation; bump on leave+rejoin so old grants never carry over. */
  readonly generation: number;
}

/**
 * Build a collision-proof canonical resource key (`platform:accountId:kind:nativeId:gen`).
 * Prevents cross-platform same-ID collisions (e.g., two channels both having groupId "123").
 */
export function formatResourceKey(ref: ResourceRef): BridgeId {
  const seg = (v: string, field: string): string => {
    const s = String(v ?? '').trim();
    if (!s || /[:\s/\\]/.test(s)) {
      throw new Error(`invalid_resource_${field}`);
    }
    return s;
  };
  const gen = Number.isInteger(ref.generation) && ref.generation >= 0 ? ref.generation : -1;
  if (gen < 0) throw new Error('invalid_resource_generation');
  return `${seg(ref.platform, 'platform')}:${seg(ref.accountId, 'accountId')}:${seg(ref.kind, 'kind')}:${seg(ref.nativeId, 'nativeId')}:${gen}`;
}

export interface PerceptionEvent {
  readonly id: BridgeId;
  readonly resource: BridgeId;
  readonly kind: 'discovered' | 'changed' | 'mentioned';
  readonly receivedAt: number;
  readonly expiresAt: number;
  readonly ref?: BridgeId;
}

/** Reconstruct a minimal PerceptionEvent from untrusted adapter JSON; drops all extra fields (body/identity/paths). */
export function sanitizePerceptionEvent(raw: unknown, nowMs = Date.now()): PerceptionEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  const resource = typeof r.resource === 'string' ? r.resource.trim() : '';
  const kind = r.kind;
  if (!id || !resource) return null;
  if (kind !== 'discovered' && kind !== 'changed' && kind !== 'mentioned') return null;
  const receivedAt = typeof r.receivedAt === 'number' && Number.isFinite(r.receivedAt) ? r.receivedAt : nowMs;
  const expiresAt = typeof r.expiresAt === 'number' && Number.isFinite(r.expiresAt) ? r.expiresAt : receivedAt + 60_000;
  if (expiresAt <= receivedAt) return null;
  const ref = typeof r.ref === 'string' && r.ref.trim() ? r.ref.trim() : undefined;
  return ref ? { id, resource, kind, receivedAt, expiresAt, ref } : { id, resource, kind, receivedAt, expiresAt };
}

export interface AppCapability {
  readonly resource: BridgeId;
  readonly action: BridgeAction;
  readonly audience: BridgeId;
}

export interface PermissionRequest {
  readonly id: BridgeId;
  readonly task: BridgeId;
  readonly principal: BridgeId;
  readonly trigger: BridgeId;
  readonly view: BridgeId;
  readonly need: AppCapability;
  readonly intent: BridgeId;
  readonly policyRev: number;
  readonly expiresAt: number;
}

export type TrustDecision =
  | { readonly state: 'deny'; readonly reason: string }
  | { readonly state: 'ask'; readonly request: PermissionRequest }
  | { readonly state: 'allow'; readonly grantRef: BridgeId; readonly expiresAt: number };

export type BrainSessionResult =
  | { readonly kind: 'draft'; readonly text: string }
  | { readonly kind: 'proposal'; readonly option: BridgeId }
  | { readonly kind: 'failed'; readonly reason: string };

export interface ScopedBrainSession {
  readonly id: BridgeId;
  readonly tier: 1 | 2 | 3;
  readonly view: BridgeId;
  run(
    input: Readonly<{ task: BridgeId; turn: BridgeId; text: string }>,
    signal: AbortSignal,
  ): Promise<BrainSessionResult>;
  close(): Promise<void>;
}

/**
 * Compute allowed audience intersection across multiple inputs.
 * Any outbound draft may only target audiences present in EVERY contributing input's allow-set.
 */
export function intersectAudiences(sets: ReadonlyArray<ReadonlyArray<BridgeId>>): BridgeId[] {
  if (!sets.length) return [];
  let acc = new Set(sets[0].filter(Boolean));
  for (let i = 1; i < sets.length; i += 1) {
    const next = new Set(sets[i].filter(Boolean));
    acc = new Set([...acc].filter((a) => next.has(a)));
    if (acc.size === 0) break;
  }
  return [...acc];
}

export type DiscoveryState = 'pending' | 'approved' | 'rejected' | 'expired';

export interface DiscoveryRecord {
  readonly resource: BridgeId;
  readonly state: DiscoveryState;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  readonly expiresAt: number;
  readonly cooldownUntil: number;
  readonly seenCount: number;
}

/**
 * Deduplicated, metadata-only discovery registry for newly observed resources (groups/apps/workspaces).
 * Enforces reject cooldown, TTL expiry, and strictly stores zero message bodies.
 */
export class DiscoveryRegistry {
  private readonly records = new Map<BridgeId, DiscoveryRecord>();
  private readonly pendingTtlMs: number;
  private readonly rejectCooldownMs: number;

  constructor(options: { pendingTtlMs?: number; rejectCooldownMs?: number } = {}) {
    this.pendingTtlMs = Math.max(1_000, options.pendingTtlMs ?? 24 * 60 * 60 * 1000);
    this.rejectCooldownMs = Math.max(1_000, options.rejectCooldownMs ?? 7 * 24 * 60 * 60 * 1000);
  }

  public recordDiscovery(resource: BridgeId, nowMs = Date.now()): DiscoveryRecord {
    const prev = this.records.get(resource);
    if (prev) {
      if (prev.state === 'approved') {
        const updated: DiscoveryRecord = { ...prev, lastSeenAt: nowMs, seenCount: prev.seenCount + 1 };
        this.records.set(resource, updated);
        return updated;
      }
      if (prev.state === 'rejected' && nowMs < prev.cooldownUntil) {
        const updated: DiscoveryRecord = { ...prev, lastSeenAt: nowMs, seenCount: prev.seenCount + 1 };
        this.records.set(resource, updated);
        return updated;
      }
      if (prev.state === 'pending' && nowMs < prev.expiresAt) {
        const updated: DiscoveryRecord = { ...prev, lastSeenAt: nowMs, seenCount: prev.seenCount + 1 };
        this.records.set(resource, updated);
        return updated;
      }
    }
    const created: DiscoveryRecord = {
      resource,
      state: 'pending',
      firstSeenAt: prev?.firstSeenAt ?? nowMs,
      lastSeenAt: nowMs,
      expiresAt: nowMs + this.pendingTtlMs,
      cooldownUntil: 0,
      seenCount: (prev?.seenCount ?? 0) + 1,
    };
    this.records.set(resource, created);
    return created;
  }

  public approve(resource: BridgeId, nowMs = Date.now()): DiscoveryRecord | null {
    const prev = this.records.get(resource);
    if (!prev) return null;
    const next: DiscoveryRecord = { ...prev, state: 'approved', lastSeenAt: nowMs, cooldownUntil: 0 };
    this.records.set(resource, next);
    return next;
  }

  public reject(resource: BridgeId, nowMs = Date.now(), permanent = false): DiscoveryRecord | null {
    const prev = this.records.get(resource);
    if (!prev) return null;
    const next: DiscoveryRecord = {
      ...prev,
      state: 'rejected',
      lastSeenAt: nowMs,
      cooldownUntil: permanent ? Number.MAX_SAFE_INTEGER : nowMs + this.rejectCooldownMs,
    };
    this.records.set(resource, next);
    return next;
  }

  public get(resource: BridgeId, nowMs = Date.now()): DiscoveryRecord | null {
    const rec = this.records.get(resource);
    if (!rec) return null;
    if (rec.state === 'pending' && nowMs >= rec.expiresAt) {
      const expired: DiscoveryRecord = { ...rec, state: 'expired' };
      this.records.set(resource, expired);
      return expired;
    }
    return rec;
  }

  public listPending(nowMs = Date.now()): DiscoveryRecord[] {
    const out: DiscoveryRecord[] = [];
    for (const key of this.records.keys()) {
      const rec = this.get(key, nowMs);
      if (rec && rec.state === 'pending') out.push(rec);
    }
    return out;
  }

  /** Pure serializable snapshot (metadata only, zero message bodies) for host persistence. */
  public snapshot(): DiscoveryRecord[] {
    return [...this.records.values()].map((r) => ({ ...r }));
  }

  /** Restore validated metadata-only records; ignores malformed entries cleanly. */
  public restore(items: unknown): number {
    if (!Array.isArray(items)) return 0;
    let loaded = 0;
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const resource = typeof r.resource === 'string' ? r.resource.trim() : '';
      const state = r.state;
      if (!resource) continue;
      if (state !== 'pending' && state !== 'approved' && state !== 'rejected' && state !== 'expired') continue;
      const firstSeenAt = typeof r.firstSeenAt === 'number' && Number.isFinite(r.firstSeenAt) ? r.firstSeenAt : Date.now();
      const lastSeenAt = typeof r.lastSeenAt === 'number' && Number.isFinite(r.lastSeenAt) ? r.lastSeenAt : firstSeenAt;
      const expiresAt = typeof r.expiresAt === 'number' && Number.isFinite(r.expiresAt) ? r.expiresAt : lastSeenAt + this.pendingTtlMs;
      const cooldownUntil = typeof r.cooldownUntil === 'number' && Number.isFinite(r.cooldownUntil) ? r.cooldownUntil : 0;
      const seenCount = typeof r.seenCount === 'number' && Number.isFinite(r.seenCount) && r.seenCount >= 1 ? Math.floor(r.seenCount) : 1;
      this.records.set(resource, { resource, state, firstSeenAt, lastSeenAt, expiresAt, cooldownUntil, seenCount });
      loaded += 1;
    }
    return loaded;
  }
}

export interface GrantRecord {
  readonly grantRef: BridgeId;
  readonly principal: BridgeId;
  readonly resource: BridgeId;
  readonly action: BridgeAction;
  readonly audience: BridgeId;
  readonly intent: BridgeId;
  readonly policyRev: number;
  readonly expiresAt: number;
  remainingUses: number;
  revoked: boolean;
}

/**
 * Host-owned short-lived grant table & kill-switch.
 * Lives outside `.tars-save` so snapshot restores never resurrect revoked grants or kill-switched tasks.
 */
export class GrantTable {
  private policyRev = 1;
  private emergencyStopped = false;
  private readonly grants = new Map<BridgeId, GrantRecord>();

  public get currentPolicyRev(): number {
    return this.policyRev;
  }

  public get isStopped(): boolean {
    return this.emergencyStopped;
  }

  public bumpPolicyRev(): number {
    this.policyRev += 1;
    return this.policyRev;
  }

  public triggerKillSwitch(): void {
    this.emergencyStopped = true;
    this.policyRev += 1;
    for (const g of this.grants.values()) {
      g.revoked = true;
      g.remainingUses = 0;
    }
  }

  public resumeFromKillSwitch(): void {
    this.emergencyStopped = false;
    this.policyRev += 1;
  }

  public issue(params: {
    grantRef: BridgeId;
    principal: BridgeId;
    resource: BridgeId;
    action: BridgeAction;
    audience: BridgeId;
    intent: BridgeId;
    expiresAt: number;
    maxUses?: number;
  }): GrantRecord {
    if (this.emergencyStopped) throw new Error('kill_switch_active');
    if (!ALLOWED_ACTIONS.has(params.action)) throw new Error('unknown_action');
    const maxUses = params.maxUses ?? 1;
    const rec: GrantRecord = {
      grantRef: params.grantRef,
      principal: params.principal,
      resource: params.resource,
      action: params.action,
      audience: params.audience,
      intent: params.intent,
      policyRev: this.policyRev,
      expiresAt: params.expiresAt,
      remainingUses: Math.max(1, Math.floor(maxUses)),
      revoked: false,
    };
    this.grants.set(rec.grantRef, rec);
    return { ...rec };
  }

  public revoke(grantRef: BridgeId): boolean {
    const rec = this.grants.get(grantRef);
    if (!rec) return false;
    rec.revoked = true;
    rec.remainingUses = 0;
    this.policyRev += 1;
    return true;
  }

  /**
   * Default-deny authorization check + optional atomic one-shot consumption.
   * Re-verify at EVERY boundary (read, model input, memory write, outbound send).
   */
  public evaluate(req: PermissionRequest, options: { consume?: boolean; nowMs?: number } = {}): TrustDecision {
    const nowMs = options.nowMs ?? Date.now();
    if (this.emergencyStopped) return { state: 'deny', reason: 'kill_switch_active' };
    if (!req.principal || !req.need?.resource || !req.need?.audience) {
      return { state: 'deny', reason: 'missing_identity_or_target' };
    }
    if (!ALLOWED_ACTIONS.has(req.need.action)) {
      return { state: 'deny', reason: 'unknown_action' };
    }
    if (req.policyRev !== this.policyRev) {
      return { state: 'deny', reason: 'stale_policy_rev' };
    }
    if (nowMs >= req.expiresAt) {
      return { state: 'deny', reason: 'request_expired' };
    }

    for (const g of this.grants.values()) {
      if (g.revoked || g.remainingUses <= 0) continue;
      if (g.policyRev !== this.policyRev) continue;
      if (nowMs >= g.expiresAt) continue;
      if (g.principal !== req.principal) continue;
      if (g.resource !== req.need.resource) continue;
      if (g.action !== req.need.action) continue;
      if (g.audience !== req.need.audience) continue;
      if (g.intent !== req.intent) continue;
      if (options.consume) g.remainingUses -= 1;
      return { state: 'allow', grantRef: g.grantRef, expiresAt: g.expiresAt };
    }

    return { state: 'ask', request: req };
  }
}

export type FastPathRoute =
  | { readonly lane: 'host_direct'; readonly llmCalls: 0; readonly reason: string }
  | { readonly lane: 'domain_single_hop'; readonly llmCalls: 1; readonly reason: string }
  | { readonly lane: 'planner_orchestrate'; readonly llmCalls: 'bounded'; readonly reason: string };

/**
 * Short-path latency router:
 * - Deterministic discovery/deny/status checks take 0 LLM calls.
 * - Single-domain authorized replies take 1 LLM call (no forced small->main->worker 3-hop chain).
 * - Multi-app/long tasks escalate to the SuperAgent planner.
 */
export function routeEventFastPath(input: {
  kind: 'discovered' | 'changed' | 'mentioned' | 'status';
  authorized: boolean;
  requiresCrossApp: boolean;
  budgetRemaining: number;
}): FastPathRoute {
  if (!input.authorized) {
    return { lane: 'host_direct', llmCalls: 0, reason: 'unauthorized_resource' };
  }
  if (input.kind === 'status' || input.kind === 'discovered') {
    return { lane: 'host_direct', llmCalls: 0, reason: 'deterministic_host_state' };
  }
  if (input.budgetRemaining <= 0) {
    return { lane: 'host_direct', llmCalls: 0, reason: 'budget_exhausted' };
  }
  if (input.requiresCrossApp) {
    return { lane: 'planner_orchestrate', llmCalls: 'bounded', reason: 'cross_app_task' };
  }
  return { lane: 'domain_single_hop', llmCalls: 1, reason: 'authorized_single_domain' };
}

export interface HubAdapterSnapshot {
  readonly id: string;
  readonly label: string;
  readonly role: 'runtime' | 'adapter' | 'brain' | 'actuator' | 'observer' | 'console';
  readonly state: 'ok' | 'degraded' | 'down' | 'unknown';
  readonly endpoint?: string;
  readonly pluginId?: string;
  readonly navHash?: string;
}

export interface EntityHubRoutingCounts {
  readonly zeroHop: number;
  readonly singleDomain: number;
  readonly superAgentPlan: number;
  readonly denied: number;
}

export interface EntityHubStatusSnapshot {
  readonly schema: 'tars-entity-hub-v1';
  readonly coreModule: 'server/core/entity-bridge.ts';
  readonly at: string;
  readonly policyRev: number;
  readonly killSwitchActive: boolean;
  readonly pendingDiscoveries: number;
  readonly activeGrants: number;
  readonly activeAdapters: number;
  readonly routingCounts: EntityHubRoutingCounts;
  readonly adapters: readonly HubAdapterSnapshot[];
}

/**
 * Build a read-only Entity-First Hub snapshot from explicit inputs (zero global singletons).
 * Keeps adapters decoupled from hub policy/grant state.
 */
export function buildEntityHubSnapshot(input: {
  at?: string;
  policyRev: number;
  killSwitchActive: boolean;
  pendingDiscoveries: number;
  activeGrants: number;
  routingCounts?: Partial<EntityHubRoutingCounts>;
  adapters: readonly HubAdapterSnapshot[];
}): EntityHubStatusSnapshot {
  const safeCount = (n: unknown): number => {
    const v = Number(n);
    return Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
  };
  const rc = input.routingCounts ?? {};
  const activeAdapters = input.adapters.filter((a) => a.state === 'ok').length;
  return {
    schema: 'tars-entity-hub-v1',
    coreModule: 'server/core/entity-bridge.ts',
    at: input.at ?? new Date().toISOString(),
    policyRev: safeCount(input.policyRev),
    killSwitchActive: input.killSwitchActive === true,
    pendingDiscoveries: safeCount(input.pendingDiscoveries),
    activeGrants: safeCount(input.activeGrants),
    activeAdapters,
    routingCounts: {
      zeroHop: safeCount(rc.zeroHop),
      singleDomain: safeCount(rc.singleDomain),
      superAgentPlan: safeCount(rc.superAgentPlan),
      denied: safeCount(rc.denied),
    },
    adapters: input.adapters.map((a) => ({ ...a })),
  };
}
