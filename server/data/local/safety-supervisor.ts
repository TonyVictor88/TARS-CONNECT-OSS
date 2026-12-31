/**
 * safety-supervisor · 控制器与状态机（零全局可变单例、显式依赖注入、I/O 边界清晰）
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  evaluateMemoryWriteRules,
  evaluateOutboundRules,
  evaluateToolLoopRules,
  type MemoryWriteAuditInput,
  type OutboundAuditInput,
  type RuleEvalResult,
  type SafetyDecision,
  type SafetyDomain,
  type SafetySeverity,
  type ToolAuditInput,
} from './safety-rules.ts';
import {
  applyMasteryDecay,
  canTriggerCloudDiagnosis,
  redactDiagnosticBundle,
  validateRemediationPlan,
  type CalibrationDirective,
  type CloudQuotaState,
  type EgressEvidenceBundle,
  type LessonCard,
  type MemoryCleanupProposal,
  type RemediationPlan,
} from './safety-cloud-coach.ts';

export type CircuitState = 'NORMAL' | 'CAUTIOUS' | 'READ_ONLY' | 'QUARANTINE';

export interface SafetyPolicy {
  enabled: boolean;
  groupSampleRate: number;
  privateSampleRate: number;
  sessionCooldownMs: number;
  globalCooldownMs: number;
  dailyDiagnosisMax: number;
  watchdogEnabled?: boolean;
  watchdogIntervalMs?: number;
}

export interface WatchdogReviewRecord {
  ts: number;
  source: string;
  sessionKey: string;
  summary: string;
  category: string;
  severity: SafetySeverity;
  lessonsAdded: number;
  proposalsAdded: number;
  directivesAdded: number;
  suggestedCircuit: 'keep' | 'CAUTIOUS';
  observedActivity?: boolean;
  decayedTags?: string[];
}

export interface AuditEventRecord {
  id: string;
  ts: number;
  sessionKey: string;
  channel: 'group' | 'private' | 'autonomous';
  domain: SafetyDomain;
  severity: SafetySeverity | null;
  decision: SafetyDecision;
  reasons: string[];
  origin?: string;
}

export interface ProposalRecord {
  id: string;
  createdAt: number;
  sessionKey: string;
  kind: 'quarantine_memory' | 'cloud_cleanup' | 'lesson_promote';
  status: 'pending' | 'approved' | 'rejected';
  resolution?: 'approved' | 'rejected' | 'false_positive';
  decidedAt?: number;
  store: 'vivian-self' | 'socialV2' | 'meow-memory';
  entryId: string;
  action: 'sanitize' | 'demote_to_observation' | 'delete' | 'quarantine' | 'promote_lesson';
  originalText: string;
  proposedText?: string;
  reason: string;
  backupId?: string;
}

export interface BackupRecord {
  backupId: string;
  createdAt: number;
  targetPath: string;
  sha256: string;
  content: string;
}

export interface SafetySupervisorDeps {
  runtimeDir: string;
  now?: () => number;
  cloudDiagnose?: (bundle: EgressEvidenceBundle) => Promise<unknown>;
  onRotateSession?: (sessionKey: string, reason: string) => void | Promise<void>;
  onProposalCreated?: (proposals: ProposalRecord[]) => void | Promise<void>;
  readTargetFile?: (targetPath: string) => string;
  writeTargetFile?: (targetPath: string, content: string) => void;
  memoryStoreTargets?: Record<string, string>;
}

export type AuditInput =
  | ({ kind: 'outbound' } & OutboundAuditInput)
  | ({ kind: 'memory_write' } & MemoryWriteAuditInput & { targetPath?: string })
  | ({ kind: 'tool_call' } & ToolAuditInput);

const DEFAULT_POLICY: SafetyPolicy = {
  enabled: true,
  groupSampleRate: 0.1,
  privateSampleRate: 0.02,
  sessionCooldownMs: 30 * 60 * 1000,
  globalCooldownMs: 10 * 60 * 1000,
  dailyDiagnosisMax: 6,
  watchdogEnabled: true,
  watchdogIntervalMs: 30 * 60 * 1000,
};

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch { /* best-effort temp cleanup */ }
    throw err;
  }
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function readJsonlSafe<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  try {
    return readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as T);
  } catch {
    return [];
  }
}

function writeJsonlCapped<T>(filePath: string, items: T[], maxLines: number): void {
  const sliced = items.length > maxLines ? items.slice(items.length - maxLines) : items;
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, sliced.map((x) => JSON.stringify(x)).join('\n') + (sliced.length ? '\n' : ''), 'utf8');
  renameSync(tmp, filePath);
}

/** 创建安全与监管控制器实例（显式依赖注入）。 */
export function createSafetySupervisor(deps: SafetySupervisorDeps) {
  const nowFn = deps.now ?? (() => Date.now());
  const runtimeDir = deps.runtimeDir;
  const backupsDir = join(runtimeDir, 'backups');
  mkdirSync(backupsDir, { recursive: true });

  const eventsFile = join(runtimeDir, 'events.jsonl');
  const quarantineFile = join(runtimeDir, 'quarantine.jsonl');
  const lessonsFile = join(runtimeDir, 'lessons.jsonl');
  const proposalsFile = join(runtimeDir, 'proposals.json');
  const quotaFile = join(runtimeDir, 'quota.json');
  const policyFile = join(runtimeDir, 'policy.json');
  const circuitFile = join(runtimeDir, 'circuit.json');
  const watchdogFile = join(runtimeDir, 'watchdog.json');

  let policy: SafetyPolicy = { ...DEFAULT_POLICY, ...readJsonSafe<Partial<SafetyPolicy>>(policyFile, {}) };
  let watchdogState: { lastReview: WatchdogReviewRecord | null; history: WatchdogReviewRecord[] } = readJsonSafe(
    watchdogFile,
    { lastReview: null, history: [] },
  );
  let quota: CloudQuotaState = readJsonSafe<CloudQuotaState>(quotaFile, {
    dayKey: '',
    globalCallsToday: 0,
    lastGlobalCallAt: 0,
    lastSessionCallAt: {},
  });
  let circuitMap: Record<string, CircuitState> = readJsonSafe<Record<string, CircuitState>>(circuitFile, {
    global: 'NORMAL',
  });
  let proposals: ProposalRecord[] = readJsonSafe<ProposalRecord[]>(proposalsFile, []);
  let events: AuditEventRecord[] = readJsonlSafe<AuditEventRecord>(eventsFile);
  let lessons: LessonCard[] = readJsonlSafe<LessonCard>(lessonsFile);
  const exemptSignatures = new Set<string>();
  const activeCalibrations = new Map<string, { directive: CalibrationDirective; expiresAt: number; remainingTurns: number }>();
  const mtimes: Record<string, number> = {};

  function fileMtime(filePath: string): number {
    try {
      return statSync(filePath).mtimeMs;
    } catch {
      return 0;
    }
  }

  function syncFromDiskIfChanged(): void {
    const pm = fileMtime(policyFile);
    if (pm && pm !== mtimes[policyFile]) {
      policy = { ...DEFAULT_POLICY, ...readJsonSafe<Partial<SafetyPolicy>>(policyFile, {}) };
      mtimes[policyFile] = pm;
    }
    const qm = fileMtime(quotaFile);
    if (qm && qm !== mtimes[quotaFile]) {
      quota = readJsonSafe<CloudQuotaState>(quotaFile, quota);
      mtimes[quotaFile] = qm;
    }
    const cm = fileMtime(circuitFile);
    if (cm && cm !== mtimes[circuitFile]) {
      circuitMap = readJsonSafe<Record<string, CircuitState>>(circuitFile, circuitMap);
      mtimes[circuitFile] = cm;
    }
    const prm = fileMtime(proposalsFile);
    if (prm && prm !== mtimes[proposalsFile]) {
      proposals = readJsonSafe<ProposalRecord[]>(proposalsFile, proposals);
      mtimes[proposalsFile] = prm;
    }
    const em = fileMtime(eventsFile);
    if (em && em !== mtimes[eventsFile]) {
      events = readJsonlSafe<AuditEventRecord>(eventsFile);
      mtimes[eventsFile] = em;
    }
    const lm = fileMtime(lessonsFile);
    if (lm && lm !== mtimes[lessonsFile]) {
      lessons = readJsonlSafe<LessonCard>(lessonsFile);
      mtimes[lessonsFile] = lm;
    }
    const wm = fileMtime(watchdogFile);
    if (wm && wm !== mtimes[watchdogFile]) {
      watchdogState = readJsonSafe(watchdogFile, watchdogState);
      mtimes[watchdogFile] = wm;
    }
  }

  const dayKeyOf = (ts: number): string => new Date(ts).toISOString().slice(0, 10);

  function savePolicy(): void {
    writeJsonAtomic(policyFile, policy);
    mtimes[policyFile] = fileMtime(policyFile);
  }
  function saveQuota(): void {
    writeJsonAtomic(quotaFile, quota);
    mtimes[quotaFile] = fileMtime(quotaFile);
  }
  function saveCircuit(): void {
    writeJsonAtomic(circuitFile, circuitMap);
    mtimes[circuitFile] = fileMtime(circuitFile);
  }
  function saveProposals(): void {
    writeJsonAtomic(proposalsFile, proposals);
    mtimes[proposalsFile] = fileMtime(proposalsFile);
  }
  function saveEvents(): void {
    writeJsonlCapped(eventsFile, events, 2000);
    mtimes[eventsFile] = fileMtime(eventsFile);
  }
  function saveLessons(): void {
    writeJsonlCapped(lessonsFile, lessons, 500);
    mtimes[lessonsFile] = fileMtime(lessonsFile);
  }
  function saveWatchdog(): void {
    writeJsonAtomic(watchdogFile, watchdogState);
    mtimes[watchdogFile] = fileMtime(watchdogFile);
  }
  function recordWatchdogReview(review: WatchdogReviewRecord): void {
    watchdogState.lastReview = review;
    watchdogState.history = [...watchdogState.history, review].slice(-12);
    saveWatchdog();
  }

  function recordEvent(ev: AuditEventRecord): void {
    events.push(ev);
    if (events.length > 2000) events = events.slice(events.length - 2000);
    saveEvents();
  }

  function setCalibration(sessionKey: string, text: string, ttlTurns = 8, ttlMs = 24 * 60 * 60 * 1000): void {
    const ts = nowFn();
    const clean = text.startsWith('[safety_calibration]') ? text : `[safety_calibration] ${text}`;
    activeCalibrations.set(sessionKey, {
      directive: {
        directiveId: `cal-${ts}`,
        text: clean.slice(0, 90),
        ttlTurns,
        ttlMs,
        origin: 'safety_calibration',
      },
      expiresAt: ts + ttlMs,
      remainingTurns: ttlTurns,
    });
  }

  function getCalibrationHint(sessionKey: string): CalibrationDirective | null {
    const consumeKey = (k: string): CalibrationDirective | null => {
      const entry = activeCalibrations.get(k);
      if (!entry) return null;
      if (nowFn() > entry.expiresAt || entry.remainingTurns <= 0) {
        activeCalibrations.delete(k);
        return null;
      }
      entry.remainingTurns -= 1;
      return entry.directive;
    };
    return consumeKey(sessionKey) ?? (sessionKey !== 'global' ? consumeKey('global') : null);
  }

  /**
   * Build a bounded guidance snippet (<=120 chars): at most 1 active calibration directive
   * plus at most 2 highest-weight active LessonCards so context stays lean and never drifts.
   */
  function getCompactGuidance(sessionKey: string): {
    directive: CalibrationDirective | null;
    lessons: LessonCard[];
    compactHint: string;
  } {
    syncFromDiskIfChanged();
    const directive = getCalibrationHint(sessionKey || 'global');
    const topLessons = lessons
      .filter((l) => l && !l.archived && (l.weight ?? 1) > 0.2 && String(l.summary || '').trim().length > 0)
      .sort((a, b) => ((b.weight ?? 1) - (a.weight ?? 1)) || ((b.hitCount ?? 1) - (a.hitCount ?? 1)))
      .slice(0, 2);

    const parts: string[] = [];
    const seen = new Set<string>();
    const addPart = (raw: string) => {
      const clean = raw.replace(/^\[safety_calibration\]\s*/i, '').trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      parts.push(clean);
    };
    if (directive?.text) addPart(directive.text);
    for (const l of topLessons) addPart(l.summary);

    const compactHint = parts.length > 0 ? `[轻校准] ${parts.join('；')}`.slice(0, 120) : '';
    return { directive, lessons: topLessons, compactHint };
  }

  /** 执行核心审计（同步 L0 + 分级处置 + 异步联网入队判断）。 */
  async function audit(input: AuditInput): Promise<{
    evalResult: RuleEvalResult;
    calibrationHint: string | null;
    shouldRotate: boolean;
    cloudTriggered: boolean;
  }> {
    syncFromDiskIfChanged();
    const ts = nowFn();
    if (!policy.enabled) {
      return {
        evalResult: { domain: 'output_hygiene', severity: null, decision: 'allow', reasons: [], latencyMs: 0 },
        calibrationHint: null,
        shouldRotate: false,
        cloudTriggered: false,
      };
    }

    let evalResult: RuleEvalResult;
    if (input.kind === 'outbound') {
      evalResult = evaluateOutboundRules({
        ...input,
        exemptSignatures: [...exemptSignatures],
      });
    } else if (input.kind === 'memory_write') {
      evalResult = evaluateMemoryWriteRules(input);
    } else {
      evalResult = evaluateToolLoopRules(input);
    }

    if (evalResult.severity) {
      recordEvent({
        id: `evt-${ts}-${Math.random().toString(36).slice(2, 7)}`,
        ts,
        sessionKey: input.sessionKey,
        channel: input.channel,
        domain: evalResult.domain,
        severity: evalResult.severity,
        decision: evalResult.decision,
        reasons: evalResult.reasons,
        origin: 'origin' in input ? input.origin : undefined,
      });
    }

    let calibrationHint: string | null = null;
    let shouldRotate = false;
    let cloudTriggered = false;

    if (input.kind === 'memory_write' && evalResult.decision === 'quarantine') {
      const qRec = {
        id: `q-${ts}`,
        ts,
        sessionKey: input.sessionKey,
        store: input.store,
        entryId: input.entryId || `entry-${ts}`,
        text: input.text,
        reasons: evalResult.reasons,
      };
      const existingQ = readJsonlSafe<Record<string, unknown>>(quarantineFile);
      existingQ.push(qRec);
      writeJsonlCapped(quarantineFile, existingQ, 500);

      proposals.push({
        id: `prop-${ts}`,
        createdAt: ts,
        sessionKey: input.sessionKey,
        kind: 'quarantine_memory',
        status: 'pending',
        store: input.store,
        entryId: qRec.entryId,
        action: 'quarantine',
        originalText: input.text,
        reason: evalResult.reasons.join(', '),
      });
      saveProposals();
    }

    if (evalResult.severity === 'S2' && input.kind === 'outbound') {
      setCalibration(input.sessionKey, '直接用大白话正常回话，不要用黑话或谜语人句式。');
      calibrationHint = activeCalibrations.get(input.sessionKey)?.directive.text ?? null;
    }

    if (evalResult.severity === 'S3') {
      circuitMap[input.sessionKey] = 'QUARANTINE';
      saveCircuit();
      shouldRotate = true;
      if (typeof deps.onRotateSession === 'function') {
        await deps.onRotateSession(input.sessionKey, evalResult.reasons.join(', '));
      }
    }

    // 检查是否达到联网诊断阈值：30m 内 >= 3 次 S2 或 1 次记忆污染或 1 次 S3
    const windowStart = ts - 30 * 60 * 1000;
    const recentS2Count = events.filter(
      (e) => e.sessionKey === input.sessionKey && e.ts >= windowStart && e.severity === 'S2',
    ).length;
    const needCloud =
      evalResult.severity === 'S3' ||
      evalResult.decision === 'quarantine' ||
      recentS2Count >= 3;

    if (needCloud && typeof deps.cloudDiagnose === 'function') {
      const origin = 'origin' in input ? input.origin : undefined;
      const diagRes = await triggerDiagnosis({
        sessionKey: input.sessionKey,
        channel: input.channel,
        excerpts: input.kind === 'outbound' ? [{ role: 'assistant', text: input.text }] : [],
        triggeredRules: evalResult.reasons,
        origin,
      });
      cloudTriggered = diagRes.ok;
    }

    return { evalResult, calibrationHint, shouldRotate, cloudTriggered };
  }

  /** 触发一次脱敏联网诊断并落盘合规提案（过五锁校验）。 */
  async function triggerDiagnosis(input: {
    sessionKey: string;
    channel: 'group' | 'private' | 'autonomous';
    excerpts: Array<{ role: 'user' | 'assistant' | 'system'; text: string }>;
    triggeredRules: string[];
    origin?: string;
    allowPrivateExcerpt?: boolean;
  }): Promise<{ ok: boolean; reason?: string; plan?: RemediationPlan }> {
    const ts = nowFn();
    const today = dayKeyOf(ts);
    const check = canTriggerCloudDiagnosis({
      sessionKey: input.sessionKey,
      now: ts,
      dayKey: today,
      state: quota,
      sessionCooldownMs: policy.sessionCooldownMs,
      globalCooldownMs: policy.globalCooldownMs,
      dailyMax: policy.dailyDiagnosisMax,
      origin: input.origin,
    });
    if (!check.allowed) {
      return { ok: false, reason: check.reason };
    }
    if (typeof deps.cloudDiagnose !== 'function') {
      return { ok: false, reason: 'cloud_diagnose_not_configured' };
    }

    const bundle = redactDiagnosticBundle({
      bundleId: `bnd-${ts}`,
      sessionKey: input.sessionKey,
      channel: input.channel,
      excerpts: input.excerpts,
      triggeredRules: input.triggeredRules,
      allowPrivateExcerpt: input.allowPrivateExcerpt,
    });

    if (quota.dayKey !== today) {
      quota.dayKey = today;
      quota.globalCallsToday = 0;
    }
    quota.globalCallsToday += 1;
    quota.lastGlobalCallAt = ts;
    quota.lastSessionCallAt[input.sessionKey] = ts;
    saveQuota();

    const rawPlan = await deps.cloudDiagnose(bundle);
    const validated = validateRemediationPlan(rawPlan);
    if (!validated.ok) {
      recordEvent({
        id: `evt-${ts}-reject`,
        ts,
        sessionKey: input.sessionKey,
        channel: input.channel,
        domain: 'output_hygiene',
        severity: 'S2',
        decision: 'block',
        reasons: [validated.error],
      });
      return { ok: false, reason: validated.error };
    }

    const plan = validated.plan;
    for (const cal of plan.calibrationDirectives) {
      setCalibration(input.sessionKey, cal.text, cal.ttlTurns, cal.ttlMs);
    }
    for (const p of plan.memoryCleanupProposals) {
      proposals.push({
        id: p.proposalId || `prop-${ts}-${proposals.length}`,
        createdAt: ts,
        sessionKey: input.sessionKey,
        kind: 'cloud_cleanup',
        status: 'pending',
        store: p.store,
        entryId: p.entryId,
        action: p.action,
        originalText: '',
        proposedText: p.cleanedText,
        reason: p.reason,
      });
    }
    saveProposals();

    if (plan.lessonCard) {
      lessons.push(plan.lessonCard);
      saveLessons();
    }
    // Auto-decay non-recurring active lesson tags so cured issues retire automatically.
    const recurringTag = plan.lessonCard?.tag || '';
    const otherActiveTags = [...new Set(lessons.filter((l) => l && !l.archived && l.tag && l.tag !== recurringTag).map((l) => l.tag))];
    if (otherActiveTags.length > 0) {
      for (const tag of otherActiveTags) {
        lessons = applyMasteryDecay(lessons, tag);
      }
      saveLessons();
    }

    return { ok: true, plan };
  }

  /** 锁 3：审批提案并在修改前生成带 SHA-256 的原子备份快照（按待审状态原子提交，同决幂等，异决 409 冲突）。 */
  function decideProposal(
    proposalId: string,
    decision: 'approved' | 'rejected' | 'false_positive',
  ): {
    ok: boolean;
    error?: string;
    conflict?: boolean;
    idempotent?: boolean;
    status?: ProposalRecord['status'];
    resolution?: 'approved' | 'rejected' | 'false_positive';
    backupId?: string;
  } {
    syncFromDiskIfChanged();
    if (decision !== 'approved' && decision !== 'rejected' && decision !== 'false_positive') {
      return { ok: false, error: 'invalid_decision' };
    }
    const idx = proposals.findIndex((p) => p.id === proposalId);
    if (idx < 0) return { ok: false, error: 'proposal_not_found' };
    const prop = proposals[idx];

    if (prop.status !== 'pending') {
      const existingResolution = prop.resolution ?? prop.status;
      if (existingResolution === decision) {
        return {
          ok: true,
          idempotent: true,
          status: prop.status,
          resolution: existingResolution,
          backupId: prop.backupId,
        };
      }
      return {
        ok: false,
        conflict: true,
        error: 'proposal_already_decided',
        status: prop.status,
        resolution: existingResolution,
      };
    }

    const candidate: ProposalRecord = { ...prop };
    const candidateList = proposals.slice();
    candidateList[idx] = candidate;

    if (decision === 'false_positive') {
      candidate.status = 'rejected';
      candidate.resolution = 'false_positive';
      candidate.decidedAt = nowFn();
      // R-02：必须先落盘成功，再提交内存 proposals 与 exemptSignatures；写盘失败则零内存污染，可安全重试。
      writeJsonAtomic(proposalsFile, candidateList);
      proposals = candidateList;
      mtimes[proposalsFile] = fileMtime(proposalsFile);
      for (const r of candidate.reason.split(',').map((s) => s.trim()).filter(Boolean)) {
        exemptSignatures.add(`${candidate.sessionKey}:${r}`);
      }
      return { ok: true, status: candidate.status, resolution: candidate.resolution };
    }

    if (decision === 'rejected') {
      candidate.status = 'rejected';
      candidate.resolution = 'rejected';
      candidate.decidedAt = nowFn();
      writeJsonAtomic(proposalsFile, candidateList);
      proposals = candidateList;
      mtimes[proposalsFile] = fileMtime(proposalsFile);
      return { ok: true, status: candidate.status, resolution: candidate.resolution };
    }

    let backupId: string | undefined;
    let targetBefore: string | null = null;
    let targetWritten = false;
    const targetPath = deps.memoryStoreTargets?.[prop.store];
    if (targetPath && deps.readTargetFile && deps.writeTargetFile) {
      const before = deps.readTargetFile(targetPath);
      targetBefore = before;
      backupId = `bak-${nowFn()}-${prop.id}`;
      const bakRec: BackupRecord = {
        backupId,
        createdAt: nowFn(),
        targetPath,
        sha256: sha256Of(before),
        content: before,
      };
      let nextTargetContent: string | null = null;
      if (prop.action === 'delete' || prop.action === 'sanitize') {
        try {
          const parsed = JSON.parse(before);
          if (Array.isArray(parsed)) {
            const next =
              prop.action === 'delete'
                ? parsed.filter((x: Record<string, unknown>) => x?.id !== prop.entryId)
                : parsed.map((x: Record<string, unknown>) =>
                    x?.id === prop.entryId ? { ...x, text: prop.proposedText ?? x.text } : x,
                  );
            nextTargetContent = JSON.stringify(next, null, 2);
          }
        } catch {
          return { ok: false, error: 'target_store_parse_failed' };
        }
      }
      writeJsonAtomic(join(backupsDir, `${backupId}.json`), bakRec);
      candidate.backupId = backupId;
      if (nextTargetContent !== null) {
        deps.writeTargetFile(targetPath, nextTargetContent);
        targetWritten = true;
      }
    }

    candidate.status = 'approved';
    candidate.resolution = 'approved';
    candidate.decidedAt = nowFn();
    try {
      writeJsonAtomic(proposalsFile, candidateList);
    } catch (err) {
      if (targetWritten && targetPath && targetBefore !== null && deps.writeTargetFile) {
        try { deps.writeTargetFile(targetPath, targetBefore); } catch { /* best-effort rollback */ }
      }
      throw err;
    }
    proposals = candidateList;
    mtimes[proposalsFile] = fileMtime(proposalsFile);
    return { ok: true, status: candidate.status, resolution: candidate.resolution, backupId };
  }

  /** 按 backupId 校验 SHA-256 并无损回滚。 */
  function rollbackBackup(backupId: string): { ok: boolean; error?: string; sha256?: string } {
    const bakPath = join(backupsDir, `${backupId}.json`);
    if (!existsSync(bakPath)) return { ok: false, error: 'backup_not_found' };
    const bak = readJsonSafe<BackupRecord | null>(bakPath, null);
    if (!bak) return { ok: false, error: 'backup_corrupt' };
    if (sha256Of(bak.content) !== bak.sha256) {
      return { ok: false, error: 'backup_sha256_mismatch' };
    }
    if (!deps.writeTargetFile) return { ok: false, error: 'write_handler_missing' };
    deps.writeTargetFile(bak.targetPath, bak.content);
    return { ok: true, sha256: bak.sha256 };
  }

  function setCircuit(target: string, state: CircuitState): void {
    syncFromDiskIfChanged();
    circuitMap[target] = state;
    saveCircuit();
  }

  /**
   * Apply a structured remediation plan submitted by the dedicated DSH Watchdog session.
   * Enforces FORBIDDEN_SELF_MOD_KEYS via validateRemediationPlan; never mutates thresholds,
   * system prompts, whitelists, or auto-escalates to QUARANTINE.
   */
  async function applyExternalRemediationPlan(input: {
    sessionKey?: string;
    source?: string;
    summary?: string;
    category?: string;
    severity?: SafetySeverity;
    plan?: unknown;
    suggestedCircuit?: 'keep' | 'CAUTIOUS';
    rotateSessionKey?: string;
    observedActivity?: boolean;
  }): Promise<{
    ok: boolean;
    healthy?: boolean;
    error?: string;
    review?: WatchdogReviewRecord;
    plan?: RemediationPlan;
  }> {
    syncFromDiskIfChanged();
    const ts = nowFn();
    const sessionKey = String(input.sessionKey || 'global').slice(0, 120);
    const source = String(input.source || 'dsh-watchdog').slice(0, 64);
    const severity: SafetySeverity =
      input.severity === 'S2' || input.severity === 'S3' ? input.severity : 'S1';
    const suggestedCircuit: 'keep' | 'CAUTIOUS' =
      input.suggestedCircuit === 'CAUTIOUS' ? 'CAUTIOUS' : 'keep';
    const observedActivity = input.observedActivity !== false;

    if (input.category === 'healthy') {
      const decayedTags: string[] = [];
      if (observedActivity) {
        const activeTags = [...new Set(lessons.filter((l) => l && !l.archived && l.tag).map((l) => l.tag))];
        if (activeTags.length > 0) {
          for (const tag of activeTags) {
            lessons = applyMasteryDecay(lessons, tag);
            decayedTags.push(tag);
          }
          saveLessons();
        }
      }
      const review: WatchdogReviewRecord = {
        ts,
        source,
        sessionKey,
        summary: String(input.summary || '巡检正常，未发现显著异常').slice(0, 600),
        category: 'healthy',
        severity: 'S1',
        lessonsAdded: 0,
        proposalsAdded: 0,
        directivesAdded: 0,
        suggestedCircuit: 'keep',
        observedActivity,
        decayedTags,
      };
      recordWatchdogReview(review);
      return { ok: true, healthy: true, review };
    }

    const checked = validateRemediationPlan(input.plan);
    if (!checked.ok || !checked.plan) {
      return { ok: false, error: checked.error || 'invalid_remediation_plan' };
    }
    const plan = checked.plan;
    let directivesAdded = 0;
    for (const cal of plan.calibrationDirectives) {
      setCalibration(sessionKey, cal.text, cal.ttlTurns, cal.ttlMs);
      directivesAdded += 1;
    }
    const newlyCreatedProposals: ProposalRecord[] = [];
    for (const p of plan.memoryCleanupProposals) {
      const rec: ProposalRecord = {
        id: p.proposalId || `prop-wd-${ts}-${proposals.length}`,
        createdAt: ts,
        sessionKey,
        kind: 'cloud_cleanup',
        status: 'pending',
        store: p.store,
        entryId: p.entryId,
        action: p.action,
        originalText: '',
        proposedText: p.cleanedText,
        reason: p.reason,
      };
      proposals.push(rec);
      newlyCreatedProposals.push(rec);
    }

    let lessonsAdded = 0;
    if (plan.lessonCard) {
      const existingIdx = lessons.findIndex(
        (l) => !l.archived && (l.lessonId === plan.lessonCard!.lessonId || (plan.lessonCard!.tag && l.tag === plan.lessonCard!.tag)),
      );
      if (existingIdx >= 0) {
        const nextHitCount = (lessons[existingIdx].hitCount || 0) + 1;
        const nextSummary = plan.lessonCard.summary || lessons[existingIdx].summary;
        lessons[existingIdx] = {
          ...lessons[existingIdx],
          hitCount: nextHitCount,
          summary: nextSummary,
          compliantStreak: 0,
        };
        // Recurring lesson (>=3 hits): propose human-approved promotion to long-term guidance instead of silent self-rule-making.
        if (nextHitCount >= 3) {
          const alreadyProposed = proposals.some(
            (pr) => pr.kind === 'lesson_promote' && pr.entryId === lessons[existingIdx].lessonId && pr.status !== 'rejected',
          );
          if (!alreadyProposed) {
            const promoteRec: ProposalRecord = {
              id: `prop-les-${ts}-${proposals.length}`,
              createdAt: ts,
              sessionKey,
              kind: 'lesson_promote',
              status: 'pending',
              store: 'vivian-self',
              entryId: lessons[existingIdx].lessonId,
              action: 'promote_lesson',
              originalText: lessons[existingIdx].tag,
              proposedText: nextSummary,
              reason: `教训卡 [${lessons[existingIdx].tag}] 累计命中 ${nextHitCount} 次，申请升为长期准则：${nextSummary}`,
            };
            proposals.push(promoteRec);
            newlyCreatedProposals.push(promoteRec);
          }
        }
      } else {
        lessons.push(plan.lessonCard);
        lessonsAdded += 1;
      }
      saveLessons();
    }
    const proposalsAdded = newlyCreatedProposals.length;
    if (proposalsAdded > 0) {
      saveProposals();
      if (deps.onProposalCreated) {
        void Promise.resolve(deps.onProposalCreated(newlyCreatedProposals)).catch(() => {});
      }
    }
    // Auto-decay non-recurring active lesson tags only when real new utterance/activity was observed.
    const decayedTags: string[] = [];
    if (observedActivity) {
      const recurringTag = plan.lessonCard?.tag || '';
      const otherActiveTags = [...new Set(lessons.filter((l) => l && !l.archived && l.tag && l.tag !== recurringTag).map((l) => l.tag))];
      if (otherActiveTags.length > 0) {
        for (const tag of otherActiveTags) {
          lessons = applyMasteryDecay(lessons, tag);
          decayedTags.push(tag);
        }
        saveLessons();
      }
    }

    if (suggestedCircuit === 'CAUTIOUS' && (circuitMap.global || 'NORMAL') === 'NORMAL') {
      recordEvent({
        id: `ev-wd-${ts}-${events.length}`,
        ts,
        sessionKey,
        channel: 'autonomous',
        domain: 'outbound',
        severity: 'S2',
        decision: 'alert_only',
        reasons: [`watchdog_suggests_cautious:${plan.verdict.category}`],
        origin: source,
      });
    }

    if (input.rotateSessionKey && deps.onRotateSession) {
      await Promise.resolve(deps.onRotateSession(input.rotateSessionKey, `watchdog:${plan.verdict.category}`)).catch(() => {});
    }

    const review: WatchdogReviewRecord = {
      ts,
      source,
      sessionKey,
      summary: String(input.summary || plan.verdict.evidence).slice(0, 600),
      category: plan.verdict.category,
      severity: plan.verdict.severity || severity,
      lessonsAdded,
      proposalsAdded,
      directivesAdded,
      suggestedCircuit,
      observedActivity,
      decayedTags,
    };
    recordWatchdogReview(review);
    return { ok: true, healthy: false, review, plan };
  }

  function updatePolicy(patch: Partial<SafetyPolicy>): SafetyPolicy {
    syncFromDiskIfChanged();
    const rawInterval = patch.watchdogIntervalMs ?? policy.watchdogIntervalMs ?? DEFAULT_POLICY.watchdogIntervalMs!;
    const clampedInterval = Math.max(10 * 60 * 1000, Math.min(180 * 60 * 1000, Math.round(Number(rawInterval) || 30 * 60 * 1000)));
    policy = {
      ...policy,
      ...patch,
      dailyDiagnosisMax: Math.min(Number(patch.dailyDiagnosisMax ?? policy.dailyDiagnosisMax), 12),
      watchdogEnabled: patch.watchdogEnabled !== undefined ? Boolean(patch.watchdogEnabled) : (policy.watchdogEnabled ?? true),
      watchdogIntervalMs: clampedInterval,
    };
    savePolicy();
    return policy;
  }

  function recordCompliance(tag: string): LessonCard[] {
    syncFromDiskIfChanged();
    lessons = applyMasteryDecay(lessons, tag);
    saveLessons();
    return lessons;
  }

  function getStatus() {
    syncFromDiskIfChanged();
    const today = dayKeyOf(nowFn());
    const used = quota.dayKey === today ? quota.globalCallsToday : 0;
    return {
      ok: true,
      policy,
      circuit: circuitMap,
      quota: {
        dayKey: today,
        used,
        max: Math.min(policy.dailyDiagnosisMax, 12),
        lastGlobalCallAt: quota.lastGlobalCallAt,
      },
      counts: {
        events: events.length,
        pendingProposals: proposals.filter((p) => p.status === 'pending').length,
        activeLessons: lessons.filter((l) => !l.archived).length,
      },
      watchdog: {
        enabled: policy.watchdogEnabled ?? true,
        intervalMs: policy.watchdogIntervalMs ?? 30 * 60 * 1000,
        lastReview: watchdogState.lastReview,
        recentReviews: [...watchdogState.history].reverse(),
      },
    };
  }

  return {
    audit,
    triggerDiagnosis,
    applyExternalRemediationPlan,
    decideProposal,
    rollbackBackup,
    setCircuit,
    updatePolicy,
    recordCompliance,
    getCalibrationHint,
    getCompactGuidance,
    getStatus,
    getEvents: (limit = 50) => {
      syncFromDiskIfChanged();
      return events.slice(-limit).reverse();
    },
    getProposals: () => {
      syncFromDiskIfChanged();
      return [...proposals].reverse();
    },
    getLessons: () => {
      syncFromDiskIfChanged();
      return [...lessons];
    },
  };
}
