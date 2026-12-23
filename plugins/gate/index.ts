// gate · 安全与动作闸（合并动作总闸与运行时安全监管平面）
// GET /api/gate 本机直读 config.json actionGate + 桥在线读回；POST /api/gate 仍由核心路由 server/routes/gate.ts 接管。
// 同步自注册 /api/safety-supervisor/* 全部只读与受控写路由（L0硬闸、记忆检疫、四态熔断、联网纠错）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getGate } from '../../server/data/local/gate.ts';
import {
  createSafetySupervisor,
  type AuditInput,
  type CircuitState,
  type SafetyPolicy,
} from '../../server/data/local/safety-supervisor.ts';

export const pageMeta = {
  sub: '受控动作总闸 · L0硬闸 · 记忆检疫 · 联网纠错',
  icon: 'shield',
  stage: 'P2',
  featureIds: ['bridgeSwitch'],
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
    let instance: SupervisorInstance | null = createSafetySupervisor({
      runtimeDir: RUNTIME_DIR,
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
        const sessionKey = u.searchParams.get('sessionKey') || '';
        const directive = sessionKey ? sup.getCalibrationHint(sessionKey) : null;
        ctx.json(res, 200, { ok: true, directive });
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

    return () => {
      clearTimeout(bootIdleTimer);
      clearInterval(dailyIdleTimer);
      instance = null;
    };
  },
  async onDisable() {
    // 路由与状态随 register 返回的清理函数释放
  },
};
