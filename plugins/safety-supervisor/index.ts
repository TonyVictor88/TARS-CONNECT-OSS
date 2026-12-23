// SPDX-License-Identifier: MIT
// safety-supervisor UI plugin backend — wraps existing server/data/local/safety-supervisor.ts.

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createSafetySupervisor } from '../../server/data/local/safety-supervisor.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUNTIME_DIR = join(REPO_ROOT, 'runtime', 'safety-supervisor');

export const pageMeta = {
  title: '安全中心',
  sub: '认知检疫 · 熔断状态 · 审计与快照回滚',
  icon: 'shield',
  stage: 'now',
  featureIds: [],
};

type Ctx = {
  id: string;
  pluginDir: string;
  addRoute: (
    method: 'GET' | 'POST',
    path: string,
    handler: (req: IncomingMessage, res: ServerResponse, query: URLSearchParams) => void | Promise<void>,
    opts?: { readOnly?: boolean; timeoutMs?: number },
  ) => void;
  json: (res: ServerResponse, status: number, body: unknown) => void;
};

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 256 * 1024) throw new Error('body_too_large');
    chunks.push(buf);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_json');
  }
  return parsed as Record<string, unknown>;
}

export default {
  register(ctx: Ctx) {
    const supervisor = createSafetySupervisor({ runtimeDir: RUNTIME_DIR });

    ctx.addRoute('GET', '/api/safety/status', (_req, res) => {
      ctx.json(res, 200, supervisor.getStatus());
    }, { readOnly: true });

    ctx.addRoute('GET', '/api/safety/events', (_req, res, query) => {
      const raw = Number(query.get('limit') || 50);
      const limit = Number.isFinite(raw) ? Math.max(1, Math.min(200, Math.floor(raw))) : 50;
      ctx.json(res, 200, { ok: true, items: supervisor.getEvents(limit) });
    }, { readOnly: true });

    ctx.addRoute('GET', '/api/safety/proposals', (_req, res) => {
      ctx.json(res, 200, { ok: true, items: supervisor.getProposals() });
    }, { readOnly: true });

    ctx.addRoute('POST', '/api/safety/policy', async (req, res) => {
      try {
        const body = await readJson(req);
        const patch: Record<string, unknown> = {};
        if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
        if (typeof body.dailyDiagnosisMax === 'number' && Number.isFinite(body.dailyDiagnosisMax)) {
          patch.dailyDiagnosisMax = Math.max(0, Math.min(12, Math.floor(body.dailyDiagnosisMax)));
        }
        const policy = supervisor.updatePolicy(patch);
        ctx.json(res, 200, { ok: true, policy });
      } catch (err) {
        ctx.json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }, { readOnly: false });

    ctx.addRoute('POST', '/api/safety/proposal/decide', async (req, res) => {
      try {
        const body = await readJson(req);
        const id = typeof body.id === 'string' ? body.id.trim() : '';
        const decisionMap: Record<string, 'approved' | 'rejected' | 'false_positive'> = {
          approve: 'approved',
          approved: 'approved',
          reject: 'rejected',
          rejected: 'rejected',
          false_positive: 'false_positive',
        };
        const rawDecision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : '';
        const decision = decisionMap[rawDecision] ?? null;
        if (!id || !decision) {
          ctx.json(res, 400, { ok: false, error: 'id_and_decision_required' });
          return;
        }
        const out = supervisor.decideProposal(id, decision);
        ctx.json(res, out.ok ? 200 : 400, out);
      } catch (err) {
        ctx.json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }, { readOnly: false });

    ctx.addRoute('POST', '/api/safety/rollback', async (req, res) => {
      try {
        const body = await readJson(req);
        const backupId = typeof body.backupId === 'string' ? body.backupId.trim() : '';
        if (!backupId) {
          ctx.json(res, 400, { ok: false, error: 'backup_id_required' });
          return;
        }
        const out = supervisor.rollbackBackup(backupId);
        ctx.json(res, out.ok ? 200 : 400, out);
      } catch (err) {
        ctx.json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }, { readOnly: false });
  },
};
