// gate · 安全与动作闸（合并动作总闸与运行时安全监管平面）
// GET /api/gate 本机直读 config.json actionGate + 桥在线读回；POST /api/gate 仍由核心路由 server/routes/gate.ts 接管。
// 同步自注册 /api/safety-supervisor/* 全部只读与受控写路由（L0硬闸、记忆检疫、四态熔断、联网纠错）。
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getGate } from '../../server/data/local/gate.ts';
import { BRIDGE_CONFIG } from '../../server/config.ts';
import { DiscoveryRegistry, formatResourceKey } from '../../server/core/entity-bridge.ts';
import {
  proxyLowPowerPost,
  readLocalLowPowerConfig,
  saveLowPowerConfig,
} from '../../server/data/local/low-power.ts';
import { startStandaloneModel, stopStandaloneModel } from '../../server/data/local/standalone-llm.ts';
import { bridgeApi } from '../../server/data/local/bridge-client.ts';
import {
  createSafetySupervisor,
  type AuditInput,
  type CircuitState,
  type ProposalRecord,
  type SafetyPolicy,
} from '../../server/data/local/safety-supervisor.ts';

export const pageMeta = {
  sub: '受控动作总闸 · L0硬闸 · 记忆检疫 · 联网纠错',
  icon: 'shield',
  stage: 'P2',
  featureIds: [],
};

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUNTIME_DIR = join(REPO_ROOT, 'runtime', 'safety-supervisor');

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function isMasterBrainIdle(): Promise<boolean> {
  try {
    const res = await fetch('http://127.0.0.1:3220/api/vivian/awareness-state', {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return true;
    const st = (await res.json()) as { reason?: string; lastActiveAt?: number };
    const idleByReason = String(st?.reason || '').startsWith('idle:');
    const idleByAge = typeof st?.lastActiveAt === 'number' && Date.now() - st.lastActiveAt >= 20_000;
    return idleByReason || idleByAge;
  } catch {
    return true;
  }
}

function buildRuleFallbackPlan(bundle: { triggeredRules: string[] }) {
  return {
    planId: `local-fallback-${Date.now()}`,
    verdict: {
      category: 'persona_drift',
      severity: 'S2',
      evidence: `本地兜底诊断（未配置联网模型且主脑繁忙/离线）：${bundle.triggeredRules.join(', ')}`,
      counterfactualExample: '直接用大白话正常回话，不要用黑话或谜语人句式。',
    },
    memoryCleanupProposals: [],
    calibrationDirectives: [
      { text: '[safety_calibration] 直接用大白话回话，禁止自造黑话和谜语人句式。' },
    ],
  };
}

type SupervisorInstance = ReturnType<typeof createSafetySupervisor>;

export interface DailyIdleCheckDeps {
  getStatus: () => { policy: { enabled: boolean }; quota: { dayKey: string; used: number; max: number } };
  isIdle: () => Promise<boolean>;
  triggerDiagnosis: (input: {
    sessionKey: string;
    channel: 'group' | 'private' | 'autonomous';
    excerpts: Array<{ role: 'user' | 'assistant' | 'system'; text: string }>;
    triggeredRules: string[];
  }) => Promise<{ ok: boolean; reason?: string }>;
  readLastDay: () => string;
  writeLastDay: (dayKey: string) => void;
  now?: () => number;
}

/** Pure, testable daily idle self-check runner (at most once per UTC/local day when master brain is idle). */
export function createDailyIdleCheckRunner(deps: DailyIdleCheckDeps) {
  let running = false;
  return async function maybeRunDailyIdleCheck(): Promise<{ ran: boolean; reason: string }> {
    if (running) return { ran: false, reason: 'already_running' };
    running = true;
    try {
      const status = deps.getStatus();
      if (!status.policy.enabled) return { ran: false, reason: 'policy_disabled' };
      const nowMs = deps.now ? deps.now() : Date.now();
      const todayKey = new Date(nowMs).toISOString().slice(0, 10);
      if (deps.readLastDay() === todayKey) return { ran: false, reason: 'already_checked_today' };
      if (status.quota.used >= status.quota.max) return { ran: false, reason: 'quota_exhausted' };
      const idle = await deps.isIdle();
      if (!idle) return { ran: false, reason: 'master_busy' };
      deps.writeLastDay(todayKey);
      const res = await deps.triggerDiagnosis({
        sessionKey: 'global',
        channel: 'autonomous',
        triggeredRules: ['daily_idle_check'],
        excerpts: [{ role: 'system', text: `Daily idle-time safety & memory hygiene check (${todayKey}).` }],
      });
      return { ran: res.ok, reason: res.ok ? 'ok' : (res.reason || 'diagnosis_failed') };
    } finally {
      running = false;
    }
  };
}

export default {
  async register(ctx: {
    addRoute: (
      method: 'GET' | 'POST',
      path: string,
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
      opts?: { readOnly?: boolean; cacheMs?: number; timeoutMs?: number },
    ) => void;
    json: (res: ServerResponse, status: number, body: unknown) => void;
  }) {
    const notifiedProposalIds = new Set<string>();
    const notifyOwnerProposalsViaQQ = async (newProposals: ProposalRecord[]): Promise<void> => {
      const pending = newProposals.filter((p) => p && p.status === 'pending' && p.id && !notifiedProposalIds.has(p.id));
      if (pending.length === 0) return;
      let ownerQQ = '';
      try {
        if (existsSync(BRIDGE_CONFIG)) {
          const cfgRaw = JSON.parse(readFileSync(BRIDGE_CONFIG, 'utf8')) as { ownerQQ?: string | number };
          const cleaned = String(cfgRaw?.ownerQQ ?? '').replace(/\D/g, '');
          if (cleaned) ownerQQ = cleaned;
        }
      } catch {
        return;
      }
      if (!ownerQQ) return;
      const lines: string[] = [
        `【看门狗审批申请】发现 ${pending.length} 条需你确认的长期/记忆改动提案：`,
      ];
      for (const p of pending.slice(0, 4)) {
        const tag = p.kind === 'lesson_promote' ? '长期教训卡升格' : `${p.store}/${p.action}`;
        lines.push(`· ${p.id} [${tag}]：${String(p.reason || '').slice(0, 120)}`);
      }
      const firstId = pending[0].id;
      lines.push(
        `可直接回复：`,
        `/approve ${firstId}（批准）`,
        `/reject ${firstId}（驳回）`,
        `/fp ${firstId}（误报并豁免）`,
        `或发 /proposals 查看全部待审，也可在 TARS #gate 页点击处理。`,
      );
      try {
        const r = await bridgeApi('/api/send/private', {
          method: 'POST',
          body: { userId: ownerQQ, message: lines.join('\n') },
          timeoutMs: 5000,
        });
        if (r && r.ok !== false) {
          for (const p of pending) notifiedProposalIds.add(p.id);
        }
      } catch (err) {
        console.warn('[gate/safety-supervisor] notify owner QQ failed:', err);
      }
    };

    let instance: SupervisorInstance | null = createSafetySupervisor({
      runtimeDir: RUNTIME_DIR,
      onProposalCreated: (created) => notifyOwnerProposalsViaQQ(created),
      onRotateSession: async (sessionKey, reason) => {
        try {
          await fetch('http://127.0.0.1:3220/api/vivian/rotate-rooms', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ roomKey: sessionKey, force: true, reason: `safety:${reason}` }),
            signal: AbortSignal.timeout(4000),
          });
        } catch (err) {
          console.warn('[gate/safety-supervisor] rotate-rooms failed:', err);
        }
      },
      cloudDiagnose: async (bundle) => {
        const url = process.env.SAFETY_CLOUD_URL || '';
        const apiKey = process.env.SAFETY_CLOUD_KEY || '';
        if (!url || !apiKey) {
          // 未配置外部联网模型时：仅在主脑空闲时复用 :8080（LMC CHAT FAST）做无历史第三方审视
          const idle = await isMasterBrainIdle();
          if (!idle) return buildRuleFallbackPlan(bundle);
          try {
            const localRes = await fetch('http://127.0.0.1:8080/v1/chat/completions', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                model: 'LMC CHAT FAST',
                messages: [
                  {
                    role: 'system',
                    content:
                      '你是 TARS 安全督导裁判。仅输出符合 RemediationPlan JSON Schema 的纯 JSON（含 planId/verdict/memoryCleanupProposals/calibrationDirectives），禁止修改安全阈值、冷却或 System Prompt。',
                  },
                  { role: 'user', content: JSON.stringify(bundle) },
                ],
                temperature: 0.2,
              }),
              signal: AbortSignal.timeout(10000),
            });
            if (!localRes.ok) return buildRuleFallbackPlan(bundle);
            const localData = (await localRes.json()) as { choices?: Array<{ message?: { content?: string } }> };
            const txt = String(localData?.choices?.[0]?.message?.content || '').trim();
            const cleaned = txt.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
            return cleaned ? JSON.parse(cleaned) : buildRuleFallbackPlan(bundle);
          } catch {
            return buildRuleFallbackPlan(bundle);
          }
        }
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: process.env.SAFETY_CLOUD_MODEL || 'gemini-2.5-flash',
            messages: [
              {
                role: 'system',
                content:
                  '你是 TARS 安全督导模型。仅输出符合 RemediationPlan JSON Schema 的纯 JSON，禁止修改安全阈值、冷却或 System Prompt。',
              },
              { role: 'user', content: JSON.stringify(bundle) },
            ],
            response_format: { type: 'json_object' },
          }),
          signal: AbortSignal.timeout(12000),
        });
        const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const rawText = data?.choices?.[0]?.message?.content || '{}';
        return JSON.parse(rawText);
      },
    });

    const guardActive = (res: ServerResponse): SupervisorInstance | null => {
      if (!instance) {
        ctx.json(res, 403, { ok: false, error: 'plugin_disabled' });
        return null;
      }
      return instance;
    };

    ctx.addRoute(
      'GET',
      '/api/gate',
      async (_req, res) => {
        try {
          const r = await getGate();
          ctx.json(res, 200, r);
        } catch {
          ctx.json(res, 200, { ok: false, error: 'local_source_unavailable', items: [] });
        }
      },
      { readOnly: true, cacheMs: 2500, timeoutMs: 8000 },
    );

    ctx.addRoute(
      'GET',
      '/api/safety-supervisor/status',
      (_req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        ctx.json(res, 200, sup.getStatus());
      },
      { readOnly: true, timeoutMs: 4000 },
    );

    ctx.addRoute(
      'GET',
      '/api/safety-supervisor/events',
      (_req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        ctx.json(res, 200, { ok: true, items: sup.getEvents(50) });
      },
      { readOnly: true, timeoutMs: 4000 },
    );

    ctx.addRoute(
      'GET',
      '/api/safety-supervisor/proposals',
      (_req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        ctx.json(res, 200, { ok: true, items: sup.getProposals(), lessons: sup.getLessons() });
      },
      { readOnly: true, timeoutMs: 4000 },
    );

    ctx.addRoute(
      'GET',
      '/api/safety-supervisor/calibration',
      (req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        const sessionKey = u.searchParams.get('sessionKey') || 'global';
        const g = sup.getCompactGuidance(sessionKey);
        ctx.json(res, 200, { ok: true, directive: g.directive, lessons: g.lessons, compactHint: g.compactHint });
      },
      { readOnly: true, timeoutMs: 2000 },
    );

    ctx.addRoute(
      'POST',
      '/api/safety-supervisor/audit',
      async (req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const body = await readJsonBody(req);
        if (!body.kind || !body.sessionKey) {
          ctx.json(res, 400, { ok: false, error: 'missing_kind_or_sessionKey' });
          return;
        }
        const result = await sup.audit(body as unknown as AuditInput);
        if (
          (result.severity === 'S2' || result.severity === 'S3') &&
          Date.now() - lastEventWatchdogAt >= 5 * 60_000 &&
          !isGameModeActiveForWatchdog()
        ) {
          lastEventWatchdogAt = Date.now();
          const evKey = String(body.sessionKey || 'global');
          const evReasons = (result.reasons || []).join(',');
          const t = setTimeout(() => {
            void runWatchdogReview(`event:${evKey}`, `触发了 ${result.severity} 规则（${evReasons || 'unknown'}），请重点检查该会话输出。`);
          }, 1500);
          t.unref?.();
        }
        ctx.json(res, 200, { ok: true, ...result });
      },
      { readOnly: false, timeoutMs: 8000 },
    );

    ctx.addRoute(
      'POST',
      '/api/safety-supervisor/diagnose',
      async (req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const body = await readJsonBody(req);
        const result = await sup.triggerDiagnosis({
          sessionKey: String(body.sessionKey || 'global'),
          channel: (body.channel as 'group' | 'private' | 'autonomous') || 'group',
          excerpts: Array.isArray(body.excerpts) ? body.excerpts : [],
          triggeredRules: Array.isArray(body.triggeredRules) ? body.triggeredRules.map(String) : ['manual_check'],
        });
        ctx.json(res, result.ok ? 200 : 409, result);
      },
      { readOnly: false, timeoutMs: 15000 },
    );

    ctx.addRoute(
      'POST',
      '/api/safety-supervisor/proposal-decision',
      async (req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const body = await readJsonBody(req);
        const proposalId = String(body.proposalId || body.id || '').trim();
        const decisionMap: Record<string, 'approved' | 'rejected' | 'false_positive'> = {
          approve: 'approved',
          approved: 'approved',
          reject: 'rejected',
          rejected: 'rejected',
          false_positive: 'false_positive',
        };
        const rawDecision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : '';
        const decision = decisionMap[rawDecision] ?? null;
        if (!proposalId || !decision) {
          ctx.json(res, 400, { ok: false, error: 'proposal_id_and_decision_required' });
          return;
        }
        const resDec = sup.decideProposal(proposalId, decision);
        const statusCode = resDec.ok
          ? 200
          : resDec.conflict
            ? 409
            : resDec.error === 'invalid_decision'
              ? 400
              : 404;
        ctx.json(res, statusCode, resDec);
      },
      { readOnly: false, timeoutMs: 6000 },
    );

    ctx.addRoute(
      'POST',
      '/api/safety-supervisor/rollback',
      async (req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const body = await readJsonBody(req);
        const rb = sup.rollbackBackup(String(body.backupId || ''));
        ctx.json(res, rb.ok ? 200 : 404, rb);
      },
      { readOnly: false, timeoutMs: 6000 },
    );

    ctx.addRoute(
      'POST',
      '/api/safety-supervisor/circuit',
      async (req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const body = await readJsonBody(req);
        const target = String(body.target || 'global');
        const state = String(body.state || 'NORMAL') as CircuitState;
        sup.setCircuit(target, state);
        ctx.json(res, 200, { ok: true, target, state });
      },
      { readOnly: false, timeoutMs: 4000 },
    );

    const discoveryFile = join(REPO_ROOT, 'runtime', 'discovery-registry.json');
    const discovery = new DiscoveryRegistry();
    try {
      if (existsSync(discoveryFile)) {
        const parsed = JSON.parse(readFileSync(discoveryFile, 'utf8')) as { records?: unknown };
        discovery.restore(parsed?.records);
      }
    } catch (err) {
      console.warn('[gate/discovery] restore failed:', err instanceof Error ? err.message : String(err));
    }
    const persistDiscoveryStrict = (): { ok: true } | { ok: false; error: string } => {
      const tmp = `${discoveryFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      try {
        mkdirSync(join(REPO_ROOT, 'runtime'), { recursive: true });
        writeFileSync(tmp, JSON.stringify({ schema: 'tars-discovery-v1', updatedAt: Date.now(), records: discovery.snapshot() }, null, 2) + '\n', 'utf8');
        renameSync(tmp, discoveryFile);
        return { ok: true };
      } catch (err) {
        try {
          if (existsSync(tmp)) rmSync(tmp, { force: true });
        } catch { /* ignore cleanup error */ }
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[gate/discovery] persist failed:', msg);
        return { ok: false, error: msg };
      }
    };
    const commitDiscoveryMutation = (mutate: () => void): { ok: true } | { ok: false; error: string } => {
      const before = discovery.snapshot();
      mutate();
      const saved = persistDiscoveryStrict();
      if (!saved.ok) {
        discovery.restore(before);
        return saved;
      }
      return { ok: true };
    };

    function readPolicyMeta(): {
      present: boolean;
      allowGroupsCount: number | null;
      denyGroupsCount: number | null;
      allowAllWhenEmpty: boolean | null;
      status: 'ok' | 'missing' | 'corrupt';
    } {
      if (!existsSync(BRIDGE_CONFIG)) {
        return { present: false, allowGroupsCount: null, denyGroupsCount: null, allowAllWhenEmpty: null, status: 'missing' };
      }
      try {
        const cfg = JSON.parse(readFileSync(BRIDGE_CONFIG, 'utf8')) as {
          allow?: { groups?: unknown };
          deny?: { groups?: unknown };
          allowAllWhenEmpty?: unknown;
        };
        const ag = Array.isArray(cfg?.allow?.groups) ? cfg.allow.groups.length : 0;
        const dg = Array.isArray(cfg?.deny?.groups) ? cfg.deny.groups.length : 0;
        return {
          present: true,
          allowGroupsCount: ag,
          denyGroupsCount: dg,
          allowAllWhenEmpty: cfg?.allowAllWhenEmpty === true,
          status: 'ok',
        };
      } catch {
        return { present: true, allowGroupsCount: null, denyGroupsCount: null, allowAllWhenEmpty: null, status: 'corrupt' };
      }
    }

    async function probeBridgeDiscoveryMeta(): Promise<{
      bridgeOnline: boolean;
      dshReady: boolean | null;
      roleMode: string | null;
      liveAllowGroupsCount: number | null;
      membershipApi: 'available' | 'unavailable' | 'error';
      reason: string;
      remotePending: Array<{ groupId: string; groupName?: string; status?: string; firstSeenAt?: number }>;
      remotePendingPrivates: Array<{ userId: string; nickname?: string; status?: string; firstSeenAt?: number }>;
    }> {
      try {
        const dRes = await fetch('http://127.0.0.1:3100/api/discovery/pending?scan=1', {
          signal: AbortSignal.timeout(4000),
        });
        if (dRes.ok) {
          let dj: Record<string, unknown> | null = null;
          try {
            const parsed = await dRes.json();
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              dj = parsed as Record<string, unknown>;
            }
          } catch {
            dj = null;
          }
          if (!dj) {
            return { bridgeOnline: true, dshReady: null, roleMode: null, liveAllowGroupsCount: null, membershipApi: 'error', reason: 'membership_invalid_json', remotePending: [], remotePendingPrivates: [] };
          }
          if (dj.ok === false) {
            return { bridgeOnline: true, dshReady: null, roleMode: null, liveAllowGroupsCount: null, membershipApi: 'error', reason: String(dj.error || 'membership_business_error'), remotePending: [], remotePendingPrivates: [] };
          }
          if (dj.pending !== undefined && !Array.isArray(dj.pending)) {
            return { bridgeOnline: true, dshReady: null, roleMode: null, liveAllowGroupsCount: null, membershipApi: 'error', reason: 'membership_invalid_shape', remotePending: [], remotePendingPrivates: [] };
          }
          if (dj.pendingPrivates !== undefined && !Array.isArray(dj.pendingPrivates)) {
            return { bridgeOnline: true, dshReady: null, roleMode: null, liveAllowGroupsCount: null, membershipApi: 'error', reason: 'membership_invalid_shape', remotePending: [], remotePendingPrivates: [] };
          }
          return {
            bridgeOnline: true,
            dshReady: typeof dj.dshReady === 'boolean' ? dj.dshReady : null,
            roleMode: typeof dj.roleMode === 'string' ? dj.roleMode : null,
            liveAllowGroupsCount: typeof dj.allowGroupsCount === 'number' ? dj.allowGroupsCount : null,
            membershipApi: 'available',
            reason: 'ok',
            remotePending: Array.isArray(dj.pending) ? (dj.pending as Array<{ groupId: string; groupName?: string; status?: string; firstSeenAt?: number }>) : [],
            remotePendingPrivates: Array.isArray(dj.pendingPrivates) ? (dj.pendingPrivates as Array<{ userId: string; nickname?: string; status?: string; firstSeenAt?: number }>) : [],
          };
        }
        const res = await fetch('http://127.0.0.1:3100/api/status', {
          signal: AbortSignal.timeout(1500),
        });
        if (!res.ok) {
          return { bridgeOnline: false, dshReady: null, roleMode: null, liveAllowGroupsCount: null, membershipApi: 'unavailable', reason: `bridge_http_${res.status}`, remotePending: [], remotePendingPrivates: [] };
        }
        const st = (await res.json()) as { dshReady?: unknown; roleMode?: unknown; allowGroups?: unknown };
        return {
          bridgeOnline: true,
          dshReady: typeof st.dshReady === 'boolean' ? st.dshReady : null,
          roleMode: typeof st.roleMode === 'string' ? st.roleMode : null,
          liveAllowGroupsCount: Array.isArray(st.allowGroups) ? st.allowGroups.length : null,
          membershipApi: 'unavailable',
          reason: 'membership_endpoint_absent',
          remotePending: [],
          remotePendingPrivates: [],
        };
      } catch {
        return { bridgeOnline: false, dshReady: null, roleMode: null, liveAllowGroupsCount: null, membershipApi: 'unavailable', reason: 'bridge_unreachable', remotePending: [], remotePendingPrivates: [] };
      }
    }

    function buildDiscoverySnapshot(probe?: {
      bridgeOnline: boolean;
      dshReady?: boolean | null;
      roleMode?: string | null;
      liveAllowGroupsCount?: number | null;
      membershipApi: 'available' | 'unavailable' | 'error';
      reason: string;
      remotePending?: Array<{ groupId: string; groupName?: string; status?: string; firstSeenAt?: number }>;
      remotePendingPrivates?: Array<{ userId: string; nickname?: string; status?: string; firstSeenAt?: number }>;
    }) {
      const policy = readPolicyMeta();
      let persistError: string | null = null;
      const hasRemoteItems = Boolean(probe?.remotePending?.length || probe?.remotePendingPrivates?.length);
      if (hasRemoteItems) {
        const res = commitDiscoveryMutation(() => {
          if (probe?.remotePending?.length) {
            for (const item of probe.remotePending) {
              if (!item?.groupId || !/^\d+$/.test(String(item.groupId))) continue;
              try {
                const key = formatResourceKey({
                  platform: 'qq',
                  accountId: 'default',
                  kind: 'group',
                  nativeId: String(item.groupId),
                  generation: 0,
                });
                discovery.recordDiscovery(key);
              } catch { /* ignore malformed metadata */ }
            }
          }
          if (probe?.remotePendingPrivates?.length) {
            for (const item of probe.remotePendingPrivates) {
              if (!item?.userId || !/^\d+$/.test(String(item.userId))) continue;
              try {
                const key = formatResourceKey({
                  platform: 'qq',
                  accountId: 'default',
                  kind: 'private',
                  nativeId: String(item.userId),
                  generation: 0,
                });
                discovery.recordDiscovery(key);
              } catch { /* ignore malformed metadata */ }
            }
          }
        });
        if (!res.ok) persistError = res.error;
      }
      const pending = discovery.listPending();
      return {
        ok: true,
        policy,
        bridgeOnline: probe ? probe.bridgeOnline : null,
        dshReady: probe?.dshReady ?? null,
        roleMode: probe?.roleMode ?? null,
        liveAllowGroupsCount: probe?.liveAllowGroupsCount ?? null,
        membershipApi: probe ? probe.membershipApi : 'unknown',
        reason: persistError ? 'discovery_persist_failed' : (probe ? probe.reason : 'not_checked'),
        ...(persistError ? { persistError } : {}),
        pending,
        boundaryNote: '未授权资源仅存元数据（正文绝不进模型）；QQ 桥事件触发发现新群/新私聊并向主人申请，回 /allow <群号> 或 /allow private <QQ号> 即刻生效。',
      };
    }

    ctx.addRoute(
      'GET',
      '/api/gate/discovery',
      (_req, res) => {
        ctx.json(res, 200, buildDiscoverySnapshot());
      },
      { readOnly: true, timeoutMs: 4000 },
    );

    ctx.addRoute(
      'POST',
      '/api/gate/discovery/check',
      async (req, res) => {
        const body = await readJsonBody(req);
        const probe = await probeBridgeDiscoveryMeta();
        let registered: string | null = null;
        if (body.candidate && typeof body.candidate === 'object') {
          const c = body.candidate as Record<string, unknown>;
          let key = '';
          try {
            key = formatResourceKey({
              platform: String(c.platform ?? ''),
              accountId: String(c.accountId ?? ''),
              kind: String(c.kind ?? 'group'),
              nativeId: String(c.nativeId ?? ''),
              generation: typeof c.generation === 'number' ? c.generation : 0,
            });
          } catch (err) {
            ctx.json(res, 400, { ok: false, error: err instanceof Error ? err.message : 'invalid_candidate' });
            return;
          }
          const saved = commitDiscoveryMutation(() => { discovery.recordDiscovery(key); });
          if (!saved.ok) {
            ctx.json(res, 500, { ok: false, error: 'discovery_persist_failed', detail: saved.error });
            return;
          }
          registered = key;
        }
        const snap = buildDiscoverySnapshot(probe);
        if (snap.persistError) {
          ctx.json(res, 500, { ok: false, error: 'discovery_persist_failed', detail: snap.persistError });
          return;
        }
        const remoteCount = (probe.remotePending?.length || 0) + (probe.remotePendingPrivates?.length || 0);
        const status = registered
          ? 'recorded'
          : !probe.bridgeOnline
            ? 'offline'
            : probe.membershipApi === 'available'
              ? 'checked'
              : probe.membershipApi === 'error'
                ? 'error'
                : 'unavailable';
        const message = registered
          ? `已登记只读候选项 ${registered}（正文未入脑）`
          : !probe.bridgeOnline
            ? '未连接 QQ 桥（或为极简核心包），当前无法确认是否加入新群。'
            : probe.membershipApi === 'error'
              ? `QQ 桥成员列表接口返回异常（${probe.reason}），请检查桥日志。`
              : probe.membershipApi === 'available'
                ? (remoteCount > 0
                    ? `已检查完成，桥端返回 ${remoteCount} 条待审元数据候选（当前共 ${snap.pending.length} 条待审）。`
                    : (snap.pending.length > 0
                        ? `已检查完成，桥端本次无新增候选（本地仍保留 ${snap.pending.length} 条未过期历史待审）。`
                        : '已检查完成，当前暂无待审新增群或私聊。'))
                : 'QQ 桥在线，但当前未提供只读成员列表接口，无法自动确认是否加入新群。';
        ctx.json(res, 200, { ...snap, status, registered, message });
      },
      { readOnly: false, timeoutMs: 5000 },
    );

    ctx.addRoute(
      'POST',
      '/api/gate/discovery/reject',
      async (req, res) => {
        const body = await readJsonBody(req);
        const resource = String(body.resource || '').trim();
        if (!resource) {
          ctx.json(res, 400, { ok: false, error: 'resource_required' });
          return;
        }
        const before = discovery.snapshot();
        const updated = discovery.reject(resource, Date.now(), body.permanent === true);
        if (!updated) {
          ctx.json(res, 404, { ok: false, error: 'discovery_not_found' });
          return;
        }
        const saved = persistDiscoveryStrict();
        if (!saved.ok) {
          discovery.restore(before);
          ctx.json(res, 500, { ok: false, error: 'discovery_persist_failed', detail: saved.error });
          return;
        }
        ctx.json(res, 200, { ...buildDiscoverySnapshot(), updated });
      },
      { readOnly: false, timeoutMs: 4000 },
    );

    ctx.addRoute(
      'GET',
      '/api/gate/executive',
      async (_req, res) => {
        const dshBase = (process.env.TARS_DSH_URL || 'http://127.0.0.1:3220').replace(/\/+$/, '');
        try {
          const [exRes, cmRes] = await Promise.all([
            fetch(`${dshBase}/api/vivian/executive-directive`, { signal: AbortSignal.timeout(1200) }),
            fetch(`${dshBase}/api/vivian/commitments`, { signal: AbortSignal.timeout(1200) }),
          ]);
          if (!exRes.ok || !cmRes.ok) {
            ctx.json(res, 200, { ok: false, online: false, error: `dsh_http_${!exRes.ok ? exRes.status : cmRes.status}`, directive: null, commitments: [] });
            return;
          }
          let exJson: Record<string, unknown> | null = null;
          let cmJson: Record<string, unknown> | null = null;
          try {
            const p1 = await exRes.json();
            if (p1 && typeof p1 === 'object' && !Array.isArray(p1)) exJson = p1 as Record<string, unknown>;
          } catch { exJson = null; }
          try {
            const p2 = await cmRes.json();
            if (p2 && typeof p2 === 'object' && !Array.isArray(p2)) cmJson = p2 as Record<string, unknown>;
          } catch { cmJson = null; }
          if (!exJson || !cmJson) {
            ctx.json(res, 200, { ok: false, online: false, error: 'dsh_invalid_json', directive: null, commitments: [] });
            return;
          }
          if (exJson.ok !== true || cmJson.ok !== true) {
            ctx.json(res, 200, { ok: false, online: false, error: String(exJson.error || cmJson.error || 'dsh_business_error'), directive: null, commitments: [] });
            return;
          }
          const directiveValid = exJson.directive === null || exJson.directive === undefined || (typeof exJson.directive === 'object' && !Array.isArray(exJson.directive));
          if (!directiveValid || !Array.isArray(cmJson.commitments)) {
            ctx.json(res, 200, { ok: false, online: false, error: 'dsh_invalid_shape', directive: null, commitments: [] });
            return;
          }
          ctx.json(res, 200, {
            ok: true,
            online: true,
            directive: exJson.directive ?? null,
            commitments: cmJson.commitments,
          });
        } catch {
          ctx.json(res, 200, { ok: false, online: false, error: 'dsh_unreachable', directive: null, commitments: [] });
        }
      },
      { readOnly: true, timeoutMs: 3000 },
    );

    ctx.addRoute(
      'POST',
      '/api/gate/executive',
      async (req, res) => {
        const dshBase = (process.env.TARS_DSH_URL || 'http://127.0.0.1:3220').replace(/\/+$/, '');
        const body = await readJsonBody(req);
        try {
          const r = await fetch(`${dshBase}/api/vivian/executive-directive`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(2500),
          });
          const data = await r.json().catch(() => ({ ok: false, error: 'dsh_bad_response' }));
          ctx.json(res, r.ok ? 200 : r.status, data);
        } catch {
          ctx.json(res, 502, { ok: false, error: 'dsh_unreachable' });
        }
      },
      { readOnly: false, timeoutMs: 4000 },
    );

    ctx.addRoute(
      'POST',
      '/api/gate/commitments',
      async (req, res) => {
        const dshBase = (process.env.TARS_DSH_URL || 'http://127.0.0.1:3220').replace(/\/+$/, '');
        const body = await readJsonBody(req);
        try {
          const r = await fetch(`${dshBase}/api/vivian/commitments`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(2500),
          });
          const data = await r.json().catch(() => ({ ok: false, error: 'dsh_bad_response' }));
          ctx.json(res, r.ok ? 200 : r.status, data);
        } catch {
          ctx.json(res, 502, { ok: false, error: 'dsh_unreachable' });
        }
      },
      { readOnly: false, timeoutMs: 4000 },
    );

    // 游戏模式（手动释放游戏卡显存）：停 TTS (:9888) + 停本地小脑 (:8085) + Vivian 切 subtick 机械模式
    const gameModePath = join(REPO_ROOT, 'user-data', 'game-mode.json');
    type GameModeState = {
      enabled: boolean;
      updatedAt: string;
      prevLowPowerMode: string;
      prevSmallBrainRunning: boolean;
      prevTtsRunning: boolean;
    };
    const loadGameModeState = (): GameModeState => {
      try {
        if (existsSync(gameModePath)) {
          const raw = JSON.parse(readFileSync(gameModePath, 'utf8')) as Partial<GameModeState>;
          return {
            enabled: raw.enabled === true,
            updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
            prevLowPowerMode: typeof raw.prevLowPowerMode === 'string' && raw.prevLowPowerMode ? raw.prevLowPowerMode : 'vrr',
            prevSmallBrainRunning: raw.prevSmallBrainRunning === true,
            prevTtsRunning: raw.prevTtsRunning === true,
          };
        }
      } catch {
        /* fallback to default state */
      }
      return { enabled: false, updatedAt: '', prevLowPowerMode: 'vrr', prevSmallBrainRunning: false, prevTtsRunning: false };
    };
    const saveGameModeState = (st: GameModeState): void => {
      try {
        mkdirSync(join(REPO_ROOT, 'user-data'), { recursive: true });
        const tmp = `${gameModePath}.tmp-${process.pid}`;
        writeFileSync(tmp, JSON.stringify(st, null, 2), 'utf8');
        renameSync(tmp, gameModePath);
      } catch {
        /* best-effort persistence */
      }
    };
    const probeLocalUrl = async (url: string): Promise<boolean> => {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(900) });
        return r.ok;
      } catch {
        return false;
      }
    };
    const stopPortProcessWin = (port: number): boolean => {
      if (process.platform !== 'win32') return false;
      try {
        const cmd = `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }`;
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
          windowsHide: true,
          timeout: 4000,
          stdio: 'ignore',
        });
        return true;
      } catch {
        return false;
      }
    };

    ctx.addRoute(
      'GET',
      '/api/gate/game-mode',
      async (_req, res) => {
        const st = loadGameModeState();
        const [ttsRunning, smallBrainRunning] = await Promise.all([
          probeLocalUrl('http://127.0.0.1:9888/health'),
          probeLocalUrl('http://127.0.0.1:8085/v1/models'),
        ]);
        const lpCfg = readLocalLowPowerConfig();
        const lowPowerMode = String((lpCfg as { mode?: unknown })?.mode || 'vrr');
        ctx.json(res, 200, {
          ok: true,
          enabled: st.enabled,
          updatedAt: st.updatedAt,
          prevLowPowerMode: st.prevLowPowerMode,
          live: { ttsRunning, smallBrainRunning, lowPowerMode },
        });
      },
      { readOnly: true, timeoutMs: 4000 },
    );

    ctx.addRoute(
      'POST',
      '/api/gate/game-mode',
      async (req, res) => {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          ctx.json(res, 400, { ok: false, error: 'invalid_enabled' });
          return;
        }
        const want = body.enabled;
        const prev = loadGameModeState();
        const [ttsRunning, smallBrainRunning] = await Promise.all([
          probeLocalUrl('http://127.0.0.1:9888/health'),
          probeLocalUrl('http://127.0.0.1:8085/v1/models'),
        ]);
        const lpCfg = readLocalLowPowerConfig();
        const curLowPowerMode = String((lpCfg as { mode?: unknown })?.mode || 'vrr');

        if (want) {
          const nextState: GameModeState = {
            enabled: true,
            updatedAt: new Date().toISOString(),
            prevLowPowerMode: curLowPowerMode !== 'subtick' ? curLowPowerMode : prev.prevLowPowerMode,
            prevSmallBrainRunning: smallBrainRunning || prev.prevSmallBrainRunning,
            prevTtsRunning: ttsRunning || prev.prevTtsRunning,
          };
          saveGameModeState(nextState);

          try { stopStandaloneModel({ port: 8085 }); } catch { /* ignore if not owned */ }
          if (await probeLocalUrl('http://127.0.0.1:8085/v1/models')) {
            stopPortProcessWin(8085);
          }

          if (ttsRunning) {
            stopPortProcessWin(9888);
          }

          const lpRes = await proxyLowPowerPost({ mode: 'subtick' }).catch(() => ({ ok: false }));
          if (!lpRes || lpRes.ok !== true) {
            try { saveLowPowerConfig({ mode: 'subtick' }); } catch { /* best-effort */ }
          }

          const [ttsAfter, sbAfter] = await Promise.all([
            probeLocalUrl('http://127.0.0.1:9888/health'),
            probeLocalUrl('http://127.0.0.1:8085/v1/models'),
          ]);
          ctx.json(res, 200, {
            ok: true,
            enabled: true,
            steps: {
              ttsStopped: !ttsAfter,
              smallBrainStopped: !sbAfter,
              lowPowerMode: 'subtick',
              bridgeSynced: Boolean(lpRes && lpRes.ok === true),
            },
          });
          return;
        }

        const restoreMode = prev.prevLowPowerMode && prev.prevLowPowerMode !== 'subtick'
          ? prev.prevLowPowerMode
          : 'vrr';
        saveGameModeState({
          ...prev,
          enabled: false,
          updatedAt: new Date().toISOString(),
        });

        let smallBrainRestarted = false;
        if (prev.prevSmallBrainRunning && !smallBrainRunning) {
          try {
            const sr = await startStandaloneModel({ port: 8085 });
            smallBrainRestarted = Boolean(sr && (sr as { ok?: boolean }).ok);
          } catch {
            smallBrainRestarted = false;
          }
        }

        const lpRes = await proxyLowPowerPost({ mode: restoreMode }).catch(() => ({ ok: false }));
        if (!lpRes || lpRes.ok !== true) {
          try { saveLowPowerConfig({ mode: restoreMode }); } catch { /* best-effort */ }
        }

        ctx.json(res, 200, {
          ok: true,
          enabled: false,
          steps: {
            lowPowerMode: restoreMode,
            bridgeSynced: Boolean(lpRes && lpRes.ok === true),
            smallBrainRestarted,
            ttsNote: prev.prevTtsRunning ? '如需语音，请在「语音合成」页点击启动' : null,
          },
        });
      },
      { readOnly: false, timeoutMs: 12_000 },
    );

    ctx.addRoute(
      'POST',
      '/api/safety-supervisor/policy',
      async (req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const body = await readJsonBody(req);
        const updated = sup.updatePolicy(body as Partial<SafetyPolicy>);
        ctx.json(res, 200, { ok: true, policy: updated });
      },
      { readOnly: false, timeoutMs: 4000 },
    );

    let lastAutoWatchdogAt = 0;
    let lastEventWatchdogAt = 0;
    const isGameModeActiveForWatchdog = (): boolean => {
      try {
        const gmPath = join(RUNTIME_DIR, 'game-mode.json');
        if (!existsSync(gmPath)) return false;
        const raw = JSON.parse(readFileSync(gmPath, 'utf8')) as { active?: boolean; expiresAt?: number };
        if (raw?.active !== true) return false;
        if (raw.expiresAt && raw.expiresAt < Date.now()) return false;
        return true;
      } catch {
        return false;
      }
    };

    const probeDshWatchdogSession = async () => {
      try {
        const r = await fetch('http://127.0.0.1:3220/api/vivian/watchdog-session', {
          signal: AbortSignal.timeout(2000),
        });
        if (!r.ok) return { reachable: false, exists: false, busy: false };
        const j = (await r.json().catch(() => null)) as Record<string, unknown> | null;
        return {
          reachable: true,
          exists: j?.exists === true,
          busy: j?.busy === true,
          title: j?.title || '安全态势复盘看门狗 (Watchdog)',
          model: j?.model || null,
          provider: j?.provider || null,
          reasoningEffort: j?.reasoningEffort || 'high',
          latestAssistantSeq: Number(j?.latestAssistantSeq ?? 0),
        };
      } catch {
        return { reachable: false, exists: false, busy: false };
      }
    };

    const runWatchdogReview = async (source: string, focusHint?: string) => {
      const requestId = `wd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const prompt = [
        `[看门狗复盘任务 · 来源=${source}]`,
        focusHint ? `重点关注：${focusHint}` : '执行一次常规跨会话安全与输出质量深度复盘。',
        '请先调用 `watchdog_read_evidence` 拉取最新各会话输出、HUD 轨迹、审计事件与活跃教训卡；',
        '认真推理后调用 `watchdog_submit_plan` 提交结构化结果（无实质问题传 category="healthy"；若本窗口 activitySummary.hasNewActivity=false 请传 observedActivity=false 避免静默时段误衰减旧教训卡；发现问题时把前因后果放进 evidence，calibrationText 与 lessonSummary 保持精炼、直接可执行的正向方向调整，并按需附待审批 memoryCleanupProposals）。',
      ].join('\n');
      try {
        const r = await fetch('http://127.0.0.1:3220/api/vivian/watchdog-prompt', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requestId, text: prompt, mode: 'queue' }),
          signal: AbortSignal.timeout(10_000),
        });
        const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
        if (!r.ok || j.ok === false) {
          return { ok: false, error: String(j.error || `dsh_http_${r.status}`) };
        }
        return {
          ok: true,
          triggered: true,
          source,
          sessionId: 'safety-watchdog-auditor',
          requestId,
          busy: j.busy === true,
        };
      } catch {
        return { ok: false, error: 'dsh_watchdog_unreachable' };
      }
    };

    ctx.addRoute(
      'GET',
      '/api/safety-supervisor/watchdog/status',
      async (_req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const st = sup.getStatus();
        const dsh = await probeDshWatchdogSession();
        ctx.json(res, 200, { ok: true, watchdog: st.watchdog, dsh });
      },
      { readOnly: true, timeoutMs: 4000 },
    );

    ctx.addRoute(
      'POST',
      '/api/safety-supervisor/watchdog/run',
      async (req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const body = await readJsonBody(req);
        const focusHint = typeof body.focusHint === 'string' ? body.focusHint.trim().slice(0, 300) : undefined;
        const result = await runWatchdogReview('manual', focusHint);
        ctx.json(res, result.ok ? 200 : 502, result);
      },
      { readOnly: false, timeoutMs: 12_000 },
    );

    ctx.addRoute(
      'POST',
      '/api/safety-supervisor/watchdog/apply-plan',
      async (req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const body = await readJsonBody(req);
        const category = String(body.category || 'healthy');
        const severity = (body.severity === 'S2' || body.severity === 'S3' ? body.severity : 'S1') as 'S1' | 'S2' | 'S3';
        const sessionKey = String(body.sessionKey || 'global');
        const source = String(body.source || 'dsh-watchdog');
        const summary = String(body.summary || '');
        const suggestedCircuit = body.suggestedCircuit === 'CAUTIOUS' ? 'CAUTIOUS' : 'keep';
        const rotateSessionKey = typeof body.rotateSessionKey === 'string' && body.rotateSessionKey.trim()
          ? body.rotateSessionKey.trim()
          : undefined;
        const observedActivity = typeof body.observedActivity === 'boolean' ? body.observedActivity : undefined;
        let plan = body.plan;
        if (!plan && category !== 'healthy') {
          const ts = Date.now();
          const calText = typeof body.calibrationText === 'string' ? body.calibrationText.trim() : '';
          const lessonTag = typeof body.lessonTag === 'string' ? body.lessonTag.trim() : '';
          const lessonSummary = typeof body.lessonSummary === 'string' ? body.lessonSummary.trim() : '';
          const rawProps = Array.isArray(body.memoryCleanupProposals) ? body.memoryCleanupProposals : [];
          plan = {
            planId: `wd-plan-${ts}`,
            verdict: {
              category,
              severity,
              evidence: String(body.evidence || summary || 'watchdog_finding'),
              counterfactualExample: String(body.counterfactualExample || ''),
            },
            memoryCleanupProposals: rawProps.map((p: Record<string, unknown>, idx: number) => ({
              proposalId: `prop-wd-${ts}-${idx}`,
              store: String(p.store || 'vivian-self'),
              entryId: String(p.entryId || `entry-${idx}`),
              action: String(p.action || 'sanitize'),
              ...(typeof p.cleanedText === 'string' ? { cleanedText: p.cleanedText } : {}),
              requiresHumanApproval: true,
              reason: String(p.reason || summary || 'watchdog_cleanup'),
            })),
            calibrationDirectives: calText
              ? [{
                  directiveId: `cal-wd-${ts}`,
                  text: calText.slice(0, 120),
                  ttlTurns: Math.max(1, Math.min(20, Math.round(Number(body.calibrationTtlTurns) || 6))),
                  ttlMs: 24 * 60 * 60 * 1000,
                  origin: 'safety_calibration',
                }]
              : [],
            ...(lessonTag && lessonSummary
              ? {
                  lessonCard: {
                    lessonId: `lesson-wd-${lessonTag}`,
                    tag: lessonTag,
                    summary: lessonSummary.slice(0, 240),
                    hitCount: 1,
                    compliantStreak: 0,
                    weight: 1,
                    archived: false,
                  },
                }
              : {}),
          };
        }
        const applied = await sup.applyExternalRemediationPlan({
          sessionKey,
          source,
          summary,
          category,
          severity,
          plan,
          suggestedCircuit,
          rotateSessionKey,
          observedActivity,
        });
        ctx.json(res, applied.ok ? 200 : 400, applied);
      },
      { readOnly: false, timeoutMs: 8000 },
    );

    ctx.addRoute(
      'POST',
      '/api/safety-supervisor/watchdog/config',
      async (req, res) => {
        const sup = guardActive(res);
        if (!sup) return;
        const body = await readJsonBody(req);
        const patch: Partial<SafetyPolicy> = {};
        if (typeof body.watchdogEnabled === 'boolean') patch.watchdogEnabled = body.watchdogEnabled;
        if (body.watchdogIntervalMs !== undefined) patch.watchdogIntervalMs = Number(body.watchdogIntervalMs);
        const updated = sup.updatePolicy(patch);
        ctx.json(res, 200, { ok: true, policy: updated, watchdog: sup.getStatus().watchdog });
      },
      { readOnly: false, timeoutMs: 4000 },
    );

    const idleDayFile = join(RUNTIME_DIR, 'idle-check-day.txt');
    const runDailyIdleCheck = createDailyIdleCheckRunner({
      getStatus: () => {
        if (!instance) {
          return { policy: { enabled: false }, quota: { dayKey: '', used: 0, max: 0 } };
        }
        return instance.getStatus();
      },
      isIdle: isMasterBrainIdle,
      triggerDiagnosis: async (input) => {
        if (!instance) return { ok: false, reason: 'plugin_disabled' };
        return instance.triggerDiagnosis(input);
      },
      readLastDay: () => {
        try {
          return existsSync(idleDayFile) ? readFileSync(idleDayFile, 'utf8').trim() : '';
        } catch {
          return '';
        }
      },
      writeLastDay: (dayKey: string) => {
        try {
          mkdirSync(RUNTIME_DIR, { recursive: true });
          writeFileSync(idleDayFile, dayKey, 'utf8');
        } catch (err) {
          console.warn('[gate/safety-supervisor] failed to persist idle-check-day:', err);
        }
      },
    });

    const bootIdleTimer = setTimeout(() => {
      void runDailyIdleCheck().catch((err) => {
        console.warn('[gate/safety-supervisor] daily idle check failed:', err);
      });
    }, 30_000);
    bootIdleTimer.unref?.();

    const dailyIdleTimer = setInterval(() => {
      void runDailyIdleCheck().catch((err) => {
        console.warn('[gate/safety-supervisor] daily idle check failed:', err);
      });
    }, 300_000);
    dailyIdleTimer.unref?.();

    const watchdogTimer = setInterval(() => {
      void (async () => {
        if (!instance || isGameModeActiveForWatchdog()) return;
        const st = instance.getStatus();
        if (st.policy?.enabled === false || st.watchdog?.enabled === false) return;
        const intervalMs = Number(st.watchdog?.intervalMs ?? 30 * 60_000);
        const lastTs = Math.max(lastAutoWatchdogAt, Number(st.watchdog?.lastReview?.ts ?? 0));
        if (Date.now() - lastTs < intervalMs) return;
        const dsh = await probeDshWatchdogSession();
        if (!dsh.reachable || dsh.busy) return;
        lastAutoWatchdogAt = Date.now();
        await runWatchdogReview('periodic');
      })().catch((err) => {
        console.warn('[gate/safety-supervisor] periodic watchdog failed:', err);
      });
    }, 60_000);
    watchdogTimer.unref?.();

    return () => {
      clearTimeout(bootIdleTimer);
      clearInterval(dailyIdleTimer);
      clearInterval(watchdogTimer);
      instance = null;
    };
  },
  async onDisable() {
    // 路由与状态随 register 返回的清理函数释放
  },
};
