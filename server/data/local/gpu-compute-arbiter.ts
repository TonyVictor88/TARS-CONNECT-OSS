/**
 * Lumine2 Stage 2 GPU Compute Arbiter (Zero-Dependency, Node 24 Strip-Only TS)
 *
 * Implements:
 * 1. WDDM-compatible dual RTX 3080 20GB (sm_86, no native FP8) VRAM health checks
 * 2. Fail-Closed VRAM headroom gating & 3-tier GPU0/GPU1 compute switching
 * 3. GPU 1 (:8085 gemma-4 pause/resume) lease state machine with TTL, heartbeat,
 *    idempotent release, emergency abort, and degraded-state recovery.
 */

export type QuantProfileId = 'q4_k_m' | 'w4a16_awq' | 'int8' | 'bf16' | 'fp8';

export type ComputeTier =
  | 'TIER_A_COEXIST'
  | 'TIER_B_GPU1_DEDICATED'
  | 'TIER_C_FAIL_CLOSED';

export type ArbiterState =
  | 'IDLE'
  | 'PAUSING_RESIDENT'
  | 'LEASED'
  | 'RESUMING_RESIDENT'
  | 'DEGRADED';

export type RejectReasonCode =
  | 'INVALID_TELEMETRY_FAIL_CLOSED'
  | 'UNSUPPORTED_FP8_ON_SM86'
  | 'GPU0_PROTECTED_FAIL_CLOSED'
  | 'UNKNOWN_QUANT_PROFILE'
  | 'INSUFFICIENT_VRAM_FAIL_CLOSED'
  | 'WDDM_PRESSURE_HIGH'
  | 'ARBITER_BUSY'
  | 'ARBITER_DEGRADED_RESTORE_REQUIRED'
  | 'RESIDENT_PAUSE_FAILED';

export interface QuantProfileSpec {
  id: QuantProfileId;
  vramRequiredMiB: number;
  system1LatencyMs: readonly [number, number];
  system2LatencyMs: readonly [number, number];
  requiresFp8: boolean;
  supportsSm86: boolean;
}

export interface GpuTelemetrySample {
  index: number;
  name: string;
  computeCapability: string;
  totalMiB: number;
  freeMiB: number;
  usedMiB: number;
  wddmSharedUsedMiB?: number;
  residentServicePort?: number;
  residentReclaimableMiB?: number;
  sampledAtMs: number;
}

export interface DualGpuSnapshot {
  gpu0: GpuTelemetrySample;
  gpu1: GpuTelemetrySample;
}

export interface WddmVramHealthReport {
  healthy: boolean;
  gpu0Protected: boolean;
  gpu1TotalMiB: number;
  gpu1RawFreeMiB: number;
  wddmReserveMiB: number;
  effectiveFreeCoexistMiB: number;
  reclaimable8085MiB: number;
  effectiveFreeDedicatedMiB: number;
  wddmPagingRisk: boolean;
  warnings: string[];
}

export interface LaunchEvaluationRequest {
  telemetry: DualGpuSnapshot | null | undefined;
  quantProfile: QuantProfileId;
  gameHeadroomMiB: number;
  targetGpuIndex?: number;
  wddmReserveMiB?: number;
  maxTelemetryAgeMs?: number;
  nowMs?: number;
}

export interface LaunchDecision {
  allowed: boolean;
  tier: ComputeTier;
  requiresPause8085: boolean;
  targetGpuIndex: number;
  requiredTotalMiB: number;
  availableHeadroomMiB: number;
  deficitMiB: number;
  reasonCode: RejectReasonCode | 'OK';
  reason: string;
  health: WddmVramHealthReport | null;
  latencyBudget: {
    system1Ms: readonly [number, number];
    system2Ms: readonly [number, number];
  } | null;
}

export interface Resident8085Controller {
  pauseResident: (context: { leaseId: string; reason: string }) => Promise<void> | void;
  resumeResident: (context: { leaseId: string; reason: string }) => Promise<void> | void;
}

export interface ActiveLease {
  leaseId: string;
  sessionId: string;
  tier: 'TIER_A_COEXIST' | 'TIER_B_GPU1_DEDICATED';
  quantProfile: QuantProfileId;
  gpuIndex: 1;
  resident8085Paused: boolean;
  acquiredAtMs: number;
  lastHeartbeatAtMs: number;
  expiresAtMs: number;
}

export interface ArbiterConfig {
  wddmReserveMiB?: number;
  leaseTtlMs?: number;
  heartbeatTimeoutMs?: number;
  maxTelemetryAgeMs?: number;
  maxWddmSharedUsedMiB?: number;
  residentController?: Resident8085Controller;
  now?: () => number;
}

export interface AcquireLeaseRequest {
  sessionId: string;
  telemetry: DualGpuSnapshot | null | undefined;
  quantProfile: QuantProfileId;
  gameHeadroomMiB: number;
  targetGpuIndex?: number;
  leaseId?: string;
  nowMs?: number;
}

export interface AcquireLeaseResult {
  ok: boolean;
  state: ArbiterState;
  lease: ActiveLease | null;
  decision: LaunchDecision | null;
  reasonCode: RejectReasonCode | 'OK';
  error?: string;
}

export interface ReleaseLeaseResult {
  ok: boolean;
  idempotent: boolean;
  state: ArbiterState;
  resident8085Restored: boolean;
  error?: string;
}

export interface ArbiterSnapshot {
  state: ArbiterState;
  activeLease: ActiveLease | null;
  resident8085Paused: boolean;
  pendingResidentRestore: boolean;
  lastError: string | null;
}

export const DEFAULT_WDDM_RESERVE_MIB = 1536;
export const DEFAULT_LEASE_TTL_MS = 300_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_TELEMETRY_AGE_MS = 15_000;
export const DEFAULT_MAX_WDDM_SHARED_USED_MIB = 1024;
export const DEFAULT_RECLAIMABLE_8085_MIB = 6400;

export const LUMINE2_QUANT_PROFILES: Record<QuantProfileId, QuantProfileSpec> = {
  q4_k_m: {
    id: 'q4_k_m',
    vramRequiredMiB: 7800,
    system1LatencyMs: [230, 390],
    system2LatencyMs: [635, 1210],
    requiresFp8: false,
    supportsSm86: true,
  },
  w4a16_awq: {
    id: 'w4a16_awq',
    vramRequiredMiB: 8400,
    system1LatencyMs: [230, 390],
    system2LatencyMs: [635, 1210],
    requiresFp8: false,
    supportsSm86: true,
  },
  int8: {
    id: 'int8',
    vramRequiredMiB: 12400,
    system1LatencyMs: [270, 440],
    system2LatencyMs: [720, 1380],
    requiresFp8: false,
    supportsSm86: true,
  },
  bf16: {
    id: 'bf16',
    vramRequiredMiB: 20700,
    system1LatencyMs: [340, 560],
    system2LatencyMs: [920, 1680],
    requiresFp8: false,
    supportsSm86: true,
  },
  fp8: {
    id: 'fp8',
    vramRequiredMiB: 10800,
    system1LatencyMs: [220, 360],
    system2LatencyMs: [600, 1100],
    requiresFp8: true,
    supportsSm86: false,
  },
};

export function createBaselineDual3080Snapshot(nowMs: number): DualGpuSnapshot {
  return {
    gpu0: {
      index: 0,
      name: 'NVIDIA GeForce RTX 3080 20GB',
      computeCapability: '8.6',
      totalMiB: 20480,
      freeMiB: 1485,
      usedMiB: 18995,
      wddmSharedUsedMiB: 0,
      residentServicePort: 8080,
      residentReclaimableMiB: 0,
      sampledAtMs: nowMs,
    },
    gpu1: {
      index: 1,
      name: 'NVIDIA GeForce RTX 3080 20GB',
      computeCapability: '8.6',
      totalMiB: 20480,
      freeMiB: 11073,
      usedMiB: 9407,
      wddmSharedUsedMiB: 0,
      residentServicePort: 8085,
      residentReclaimableMiB: DEFAULT_RECLAIMABLE_8085_MIB,
      sampledAtMs: nowMs,
    },
  };
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isSm86Gpu(computeCapability: string): boolean {
  const normalized = computeCapability.trim().toLowerCase();
  return normalized === '8.6' || normalized === 'sm_86' || normalized === '86';
}

export function parseNvidiaSmiCsv(csvText: string, sampledAtMs: number): GpuTelemetrySample[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const samples: GpuTelemetrySample[] = [];

  for (const line of lines) {
    const parts = line.split(',').map((cell) => cell.trim());
    if (parts.length < 6) {
      continue;
    }
    const index = Number(parts[0]);
    const name = parts[1];
    const computeCapability = parts[2];
    const totalMiB = Number(parts[3]);
    const usedMiB = Number(parts[4]);
    const freeMiB = Number(parts[5]);
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      !isFiniteNonNegative(totalMiB) ||
      !isFiniteNonNegative(usedMiB) ||
      !isFiniteNonNegative(freeMiB) ||
      totalMiB === 0
    ) {
      continue;
    }
    samples.push({
      index,
      name,
      computeCapability,
      totalMiB,
      usedMiB,
      freeMiB,
      wddmSharedUsedMiB: 0,
      sampledAtMs,
    });
  }

  return samples;
}

export function evaluateWddmVramHealth(
  telemetry: DualGpuSnapshot | null | undefined,
  options?: {
    wddmReserveMiB?: number;
    maxTelemetryAgeMs?: number;
    maxWddmSharedUsedMiB?: number;
    nowMs?: number;
  },
): { valid: boolean; reason?: string; report: WddmVramHealthReport | null } {
  if (!telemetry || !telemetry.gpu0 || !telemetry.gpu1) {
    return { valid: false, reason: 'Missing GPU 0 or GPU 1 telemetry sample', report: null };
  }

  const { gpu0, gpu1 } = telemetry;
  const wddmReserveMiB = options?.wddmReserveMiB ?? DEFAULT_WDDM_RESERVE_MIB;
  const maxTelemetryAgeMs = options?.maxTelemetryAgeMs ?? DEFAULT_MAX_TELEMETRY_AGE_MS;
  const maxWddmSharedUsedMiB = options?.maxWddmSharedUsedMiB ?? DEFAULT_MAX_WDDM_SHARED_USED_MIB;
  const nowMs = options?.nowMs ?? gpu1.sampledAtMs;

  if (
    !isFiniteNonNegative(gpu0.totalMiB) ||
    !isFiniteNonNegative(gpu0.freeMiB) ||
    !isFiniteNonNegative(gpu1.totalMiB) ||
    !isFiniteNonNegative(gpu1.freeMiB) ||
    gpu1.totalMiB <= 0 ||
    gpu1.freeMiB > gpu1.totalMiB
  ) {
    return { valid: false, reason: 'Corrupt or out-of-range GPU VRAM telemetry', report: null };
  }

  const ageMs = nowMs - gpu1.sampledAtMs;
  if (!Number.isFinite(ageMs) || ageMs > maxTelemetryAgeMs || ageMs < -5_000) {
    return {
      valid: false,
      reason: `Stale or invalid GPU 1 telemetry timestamp (age=${ageMs}ms)`,
      report: null,
    };
  }

  const warnings: string[] = [];
  const wddmSharedUsedMiB = gpu1.wddmSharedUsedMiB ?? 0;
  const wddmPagingRisk = wddmSharedUsedMiB > maxWddmSharedUsedMiB;
  if (wddmPagingRisk) {
    warnings.push(
      `GPU 1 WDDM shared memory usage (${wddmSharedUsedMiB} MiB) exceeds safe threshold (${maxWddmSharedUsedMiB} MiB)`,
    );
  }

  const reclaimableRaw =
    gpu1.residentReclaimableMiB !== undefined && isFiniteNonNegative(gpu1.residentReclaimableMiB)
      ? gpu1.residentReclaimableMiB
      : 0;
  const maxReclaimable = Math.max(0, gpu1.totalMiB - gpu1.freeMiB);
  const reclaimable8085MiB = Math.min(reclaimableRaw, maxReclaimable);

  const effectiveFreeCoexistMiB = Math.max(0, gpu1.freeMiB - wddmReserveMiB);
  const effectiveFreeDedicatedMiB = Math.max(0, gpu1.freeMiB + reclaimable8085MiB - wddmReserveMiB);

  const report: WddmVramHealthReport = {
    healthy: !wddmPagingRisk,
    gpu0Protected: true,
    gpu1TotalMiB: gpu1.totalMiB,
    gpu1RawFreeMiB: gpu1.freeMiB,
    wddmReserveMiB,
    effectiveFreeCoexistMiB,
    reclaimable8085MiB,
    effectiveFreeDedicatedMiB,
    wddmPagingRisk,
    warnings,
  };

  return { valid: true, report };
}

export function evaluateLaunchDecision(request: LaunchEvaluationRequest): LaunchDecision {
  const targetGpuIndex = request.targetGpuIndex ?? 1;
  if (targetGpuIndex === 0) {
    return {
      allowed: false,
      tier: 'TIER_C_FAIL_CLOSED',
      requiresPause8085: false,
      targetGpuIndex: 0,
      requiredTotalMiB: 0,
      availableHeadroomMiB: 0,
      deficitMiB: 0,
      reasonCode: 'GPU0_PROTECTED_FAIL_CLOSED',
      reason: 'GPU 0 hosts Vivian main brain (:8080/:8115) and is strictly protected from Lumine2 allocation',
      health: null,
      latencyBudget: null,
    };
  }

  const profile = LUMINE2_QUANT_PROFILES[request.quantProfile];
  if (!profile) {
    return {
      allowed: false,
      tier: 'TIER_C_FAIL_CLOSED',
      requiresPause8085: false,
      targetGpuIndex,
      requiredTotalMiB: 0,
      availableHeadroomMiB: 0,
      deficitMiB: 0,
      reasonCode: 'UNKNOWN_QUANT_PROFILE',
      reason: `Unsupported quantization profile: ${String(request.quantProfile)}`,
      health: null,
      latencyBudget: null,
    };
  }

  if (!isFiniteNonNegative(request.gameHeadroomMiB)) {
    return {
      allowed: false,
      tier: 'TIER_C_FAIL_CLOSED',
      requiresPause8085: false,
      targetGpuIndex,
      requiredTotalMiB: profile.vramRequiredMiB,
      availableHeadroomMiB: 0,
      deficitMiB: profile.vramRequiredMiB,
      reasonCode: 'INVALID_TELEMETRY_FAIL_CLOSED',
      reason: 'gameHeadroomMiB must be a finite non-negative number',
      health: null,
      latencyBudget: null,
    };
  }

  const healthCheck = evaluateWddmVramHealth(request.telemetry, {
    wddmReserveMiB: request.wddmReserveMiB,
    maxTelemetryAgeMs: request.maxTelemetryAgeMs,
    nowMs: request.nowMs,
  });

  if (!healthCheck.valid || !healthCheck.report || !request.telemetry) {
    return {
      allowed: false,
      tier: 'TIER_C_FAIL_CLOSED',
      requiresPause8085: false,
      targetGpuIndex,
      requiredTotalMiB: profile.vramRequiredMiB + request.gameHeadroomMiB,
      availableHeadroomMiB: 0,
      deficitMiB: profile.vramRequiredMiB + request.gameHeadroomMiB,
      reasonCode: 'INVALID_TELEMETRY_FAIL_CLOSED',
      reason: healthCheck.reason ?? 'Invalid GPU telemetry',
      health: null,
      latencyBudget: null,
    };
  }

  const health = healthCheck.report;
  const requiredTotalMiB = profile.vramRequiredMiB + request.gameHeadroomMiB;

  if (profile.requiresFp8 && isSm86Gpu(request.telemetry.gpu1.computeCapability)) {
    return {
      allowed: false,
      tier: 'TIER_C_FAIL_CLOSED',
      requiresPause8085: false,
      targetGpuIndex,
      requiredTotalMiB,
      availableHeadroomMiB: health.effectiveFreeDedicatedMiB,
      deficitMiB: 0,
      reasonCode: 'UNSUPPORTED_FP8_ON_SM86',
      reason: 'RTX 3080 (Ampere sm_86) lacks native FP8 Tensor Cores; use q4_k_m or w4a16_awq instead',
      health,
      latencyBudget: null,
    };
  }

  if (health.wddmPagingRisk) {
    return {
      allowed: false,
      tier: 'TIER_C_FAIL_CLOSED',
      requiresPause8085: false,
      targetGpuIndex,
      requiredTotalMiB,
      availableHeadroomMiB: health.effectiveFreeCoexistMiB,
      deficitMiB: Math.max(0, requiredTotalMiB - health.effectiveFreeCoexistMiB),
      reasonCode: 'WDDM_PRESSURE_HIGH',
      reason: health.warnings.join('; '),
      health,
      latencyBudget: null,
    };
  }

  const latencyBudget = {
    system1Ms: profile.system1LatencyMs,
    system2Ms: profile.system2LatencyMs,
  };

  if (health.effectiveFreeCoexistMiB >= requiredTotalMiB) {
    return {
      allowed: true,
      tier: 'TIER_A_COEXIST',
      requiresPause8085: false,
      targetGpuIndex: 1,
      requiredTotalMiB,
      availableHeadroomMiB: health.effectiveFreeCoexistMiB,
      deficitMiB: 0,
      reasonCode: 'OK',
      reason: 'Tier A coexist: GPU 1 free VRAM covers Lumine2 + game headroom + WDDM reserve while keeping :8085 online',
      health,
      latencyBudget,
    };
  }

  if (health.effectiveFreeDedicatedMiB >= requiredTotalMiB && health.reclaimable8085MiB > 0) {
    return {
      allowed: true,
      tier: 'TIER_B_GPU1_DEDICATED',
      requiresPause8085: true,
      targetGpuIndex: 1,
      requiredTotalMiB,
      availableHeadroomMiB: health.effectiveFreeDedicatedMiB,
      deficitMiB: 0,
      reasonCode: 'OK',
      reason: 'Tier B dedicated GPU 1: pausing :8085 gemma-4 reclaims sufficient VRAM for Lumine2 + game headroom',
      health,
      latencyBudget,
    };
  }

  return {
    allowed: false,
    tier: 'TIER_C_FAIL_CLOSED',
    requiresPause8085: false,
    targetGpuIndex: 1,
    requiredTotalMiB,
    availableHeadroomMiB: health.effectiveFreeDedicatedMiB,
    deficitMiB: Math.max(0, requiredTotalMiB - health.effectiveFreeDedicatedMiB),
    reasonCode: 'INSUFFICIENT_VRAM_FAIL_CLOSED',
    reason: `Fail-Closed: required ${requiredTotalMiB} MiB exceeds max GPU 1 effective headroom ${health.effectiveFreeDedicatedMiB} MiB (after WDDM reserve ${health.wddmReserveMiB} MiB)`,
    health,
    latencyBudget: null,
  };
}

export class GpuComputeArbiter {
  private state: ArbiterState;
  private activeLease: ActiveLease | null;
  private resident8085Paused: boolean;
  private pendingResidentRestore: boolean;
  private lastError: string | null;
  private leaseSeq: number;
  private readonly wddmReserveMiB: number;
  private readonly leaseTtlMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly maxTelemetryAgeMs: number;
  private readonly residentController: Resident8085Controller;
  private readonly nowFn: () => number;

  constructor(config?: ArbiterConfig) {
    this.state = 'IDLE';
    this.activeLease = null;
    this.resident8085Paused = false;
    this.pendingResidentRestore = false;
    this.lastError = null;
    this.leaseSeq = 0;
    this.wddmReserveMiB = config?.wddmReserveMiB ?? DEFAULT_WDDM_RESERVE_MIB;
    this.leaseTtlMs = config?.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.heartbeatTimeoutMs = config?.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.maxTelemetryAgeMs = config?.maxTelemetryAgeMs ?? DEFAULT_MAX_TELEMETRY_AGE_MS;
    this.residentController = config?.residentController ?? {
      pauseResident: () => undefined,
      resumeResident: () => undefined,
    };
    this.nowFn = config?.now ?? (() => Date.now());
  }

  getSnapshot(): ArbiterSnapshot {
    return {
      state: this.state,
      activeLease: this.activeLease ? { ...this.activeLease } : null,
      resident8085Paused: this.resident8085Paused,
      pendingResidentRestore: this.pendingResidentRestore,
      lastError: this.lastError,
    };
  }

  async acquireLease(request: AcquireLeaseRequest): Promise<AcquireLeaseResult> {
    const nowMs = request.nowMs ?? this.nowFn();

    if (this.state === 'DEGRADED') {
      return {
        ok: false,
        state: this.state,
        lease: null,
        decision: null,
        reasonCode: 'ARBITER_DEGRADED_RESTORE_REQUIRED',
        error: 'Arbiter is in DEGRADED state; call recoverDegraded() to restore :8085 before acquiring a new lease',
      };
    }

    if (this.state !== 'IDLE' || this.activeLease !== null) {
      return {
        ok: false,
        state: this.state,
        lease: this.activeLease ? { ...this.activeLease } : null,
        decision: null,
        reasonCode: 'ARBITER_BUSY',
        error: `GPU 1 arbiter is busy in state ${this.state}`,
      };
    }

    const decision = evaluateLaunchDecision({
      telemetry: request.telemetry,
      quantProfile: request.quantProfile,
      gameHeadroomMiB: request.gameHeadroomMiB,
      targetGpuIndex: request.targetGpuIndex,
      wddmReserveMiB: this.wddmReserveMiB,
      maxTelemetryAgeMs: this.maxTelemetryAgeMs,
      nowMs,
    });

    if (!decision.allowed || decision.tier === 'TIER_C_FAIL_CLOSED') {
      return {
        ok: false,
        state: this.state,
        lease: null,
        decision,
        reasonCode: decision.reasonCode === 'OK' ? 'INSUFFICIENT_VRAM_FAIL_CLOSED' : decision.reasonCode,
        error: decision.reason,
      };
    }

    const leaseId = request.leaseId ?? `gpu1-lease-${++this.leaseSeq}`;

    if (decision.requiresPause8085) {
      this.state = 'PAUSING_RESIDENT';
      try {
        await this.residentController.pauseResident({
          leaseId,
          reason: `Tier B dedicated GPU 1 lease for session ${request.sessionId}`,
        });
        this.resident8085Paused = true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.state = 'IDLE';
        this.resident8085Paused = false;
        this.lastError = message;
        return {
          ok: false,
          state: this.state,
          lease: null,
          decision,
          reasonCode: 'RESIDENT_PAUSE_FAILED',
          error: `Failed to pause :8085 resident: ${message}`,
        };
      }
    }

    const lease: ActiveLease = {
      leaseId,
      sessionId: request.sessionId,
      tier: decision.tier,
      quantProfile: request.quantProfile,
      gpuIndex: 1,
      resident8085Paused: decision.requiresPause8085,
      acquiredAtMs: nowMs,
      lastHeartbeatAtMs: nowMs,
      expiresAtMs: nowMs + this.leaseTtlMs,
    };

    this.activeLease = lease;
    this.state = 'LEASED';
    this.lastError = null;

    return {
      ok: true,
      state: this.state,
      lease: { ...lease },
      decision,
      reasonCode: 'OK',
    };
  }

  heartbeat(leaseId: string, nowMs?: number): { ok: boolean; lease: ActiveLease | null; error?: string } {
    if (this.state !== 'LEASED' || !this.activeLease) {
      return { ok: false, lease: null, error: 'No active GPU 1 lease' };
    }
    if (this.activeLease.leaseId !== leaseId) {
      return { ok: false, lease: null, error: `Lease ID mismatch: expected ${this.activeLease.leaseId}` };
    }
    const ts = nowMs ?? this.nowFn();
    this.activeLease.lastHeartbeatAtMs = ts;
    this.activeLease.expiresAtMs = ts + this.leaseTtlMs;
    return { ok: true, lease: { ...this.activeLease } };
  }

  async releaseLease(leaseId: string, reason = 'normal_release'): Promise<ReleaseLeaseResult> {
    if (!this.activeLease) {
      return {
        ok: this.state === 'IDLE',
        idempotent: true,
        state: this.state,
        resident8085Restored: !this.resident8085Paused,
      };
    }

    if (this.activeLease.leaseId !== leaseId) {
      return {
        ok: false,
        idempotent: false,
        state: this.state,
        resident8085Restored: false,
        error: `Cannot release lease ${leaseId}: active lease is ${this.activeLease.leaseId}`,
      };
    }

    return this.teardownActiveLease(reason);
  }

  async reclaimExpiredLease(nowMs?: number): Promise<{ reclaimed: boolean; reason?: string; result?: ReleaseLeaseResult }> {
    if (this.state !== 'LEASED' || !this.activeLease) {
      return { reclaimed: false };
    }

    const ts = nowMs ?? this.nowFn();
    const heartbeatExpired = ts - this.activeLease.lastHeartbeatAtMs > this.heartbeatTimeoutMs;
    const ttlExpired = ts >= this.activeLease.expiresAtMs;

    if (!heartbeatExpired && !ttlExpired) {
      return { reclaimed: false };
    }

    const reason = ttlExpired ? 'lease_ttl_expired' : 'heartbeat_timeout';
    const result = await this.teardownActiveLease(reason);
    return { reclaimed: true, reason, result };
  }

  async forceAbort(reason = 'emergency_abort'): Promise<ReleaseLeaseResult> {
    if (!this.activeLease && !this.resident8085Paused) {
      return {
        ok: true,
        idempotent: true,
        state: this.state,
        resident8085Restored: true,
      };
    }
    return this.teardownActiveLease(reason);
  }

  async recoverDegraded(reason = 'manual_recovery'): Promise<ReleaseLeaseResult> {
    if (this.state !== 'DEGRADED' && !this.pendingResidentRestore) {
      return {
        ok: true,
        idempotent: true,
        state: this.state,
        resident8085Restored: !this.resident8085Paused,
      };
    }

    this.state = 'RESUMING_RESIDENT';
    try {
      await this.residentController.resumeResident({
        leaseId: 'recovery',
        reason,
      });
      this.resident8085Paused = false;
      this.pendingResidentRestore = false;
      this.lastError = null;
      this.state = 'IDLE';
      return {
        ok: true,
        idempotent: false,
        state: this.state,
        resident8085Restored: true,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.state = 'DEGRADED';
      this.pendingResidentRestore = true;
      this.lastError = message;
      return {
        ok: false,
        idempotent: false,
        state: this.state,
        resident8085Restored: false,
        error: `Failed to recover :8085 resident: ${message}`,
      };
    }
  }

  private async teardownActiveLease(reason: string): Promise<ReleaseLeaseResult> {
    const leaseId = this.activeLease?.leaseId ?? 'unknown';
    const needsResume = this.resident8085Paused || Boolean(this.activeLease?.resident8085Paused);
    this.activeLease = null;

    if (!needsResume) {
      this.state = 'IDLE';
      return {
        ok: true,
        idempotent: false,
        state: this.state,
        resident8085Restored: true,
      };
    }

    this.state = 'RESUMING_RESIDENT';
    try {
      await this.residentController.resumeResident({ leaseId, reason });
      this.resident8085Paused = false;
      this.pendingResidentRestore = false;
      this.lastError = null;
      this.state = 'IDLE';
      return {
        ok: true,
        idempotent: false,
        state: this.state,
        resident8085Restored: true,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.state = 'DEGRADED';
      this.pendingResidentRestore = true;
      this.lastError = message;
      return {
        ok: false,
        idempotent: false,
        state: this.state,
        resident8085Restored: false,
        error: `Failed to resume :8085 resident: ${message}`,
      };
    }
  }
}
