// SPDX-License-Identifier: MIT
// entity · 可挂载实体包管理（零轮询、零硬编码人设、更新器永远跳过 user-data/saves/<slotId>/）。
//   GET  /api/entity              当前挂载实体 + 所有槽位 + 漂移状态 + 只读资产计数
//   GET  /api/entity/health-check 按需运行只读人设一致性/防投毒体检（复用 self-memory 与 slang 审计）
//   POST /api/entity/config       保存当前槽位 entity.json 并刷新基线（经 write-gate 门链原子落盘）
//   POST /api/entity/switch       切换 active-save.json 挂载槽位（经 write-gate 门链原子落盘）
//   POST /api/entity/pending      审批/驳回高漂移本体自改提案（approve|reject）
//   POST /api/entity/rollback     回滚到主人基线或上次修改（baseline|previous）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import {
  getEntityDriftStatus,
  isValidSlotId,
  listEntitySlots,
  loadEntityPack,
  resolvePendingEntityProposal,
  rollbackEntityConfig,
  saveEntityConfigAtomic,
  setActiveSlotAtomic,
} from '../../server/core/entity-pack.mjs';
import { describeCognitiveArchitecture } from '../../server/core/cognitive-layers.mjs';
import { inspectActiveSlotKnowledge } from '../../server/core/knowledge-inspector.mjs';
import { TarsSaveBus } from '../../server/memory/tars-save.ts';

type OptionalAuditFn = ((opts: Record<string, unknown>) => Record<string, unknown>) | null;
type OptionalSlangAuditFn = ((entries: unknown[], opts: Record<string, unknown>) => Record<string, unknown>) | null;

let auditAndCleanSelfMemory: OptionalAuditFn = null;
let auditAndCleanSlangEntries: OptionalSlangAuditFn = null;
try {
  const sm = await import('../../qq-bridge/src/self-memory-store.mjs');
  if (typeof sm.auditAndCleanSelfMemory === 'function') auditAndCleanSelfMemory = sm.auditAndCleanSelfMemory;
} catch {
  // core flavor ships without qq-bridge/
}
try {
  const sl = await import('../../qq-bridge/src/slang-learner.js');
  if (typeof sl.auditAndCleanSlangEntries === 'function') auditAndCleanSlangEntries = sl.auditAndCleanSlangEntries;
} catch {
  // core flavor ships without qq-bridge/
}

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const pageMeta = {
  sub: '可挂载实体包 · 人物卡 / 记忆 / 漂移闸与体检',
  icon: 'entity',
  stage: 'now',
  featureIds: [],
};

function readSlangEntriesSafe(filePath: string): unknown[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.entries)) return data.entries;
    if (Array.isArray(data?.items)) return data.items;
    if (Array.isArray(data?.terms)) return data.terms;
    return [];
  } catch {
    return [];
  }
}

export function buildEntitySnapshot(repoRoot = REPO_ROOT) {
  const active = loadEntityPack(repoRoot);
  const slots = listEntitySlots(repoRoot);
  const drift = getEntityDriftStatus(repoRoot, { slotId: active.slotId });
  const cognitiveLayers = describeCognitiveArchitecture(repoRoot, { slotId: active.slotId });
  return {
    ok: true,
    active,
    slots,
    drift,
    cognitiveLayers,
    updateBoundary: '升级仅替换代码目录（server/、ui/、plugins/、qq-bridge/src/），user-data/saves/<slotId>/ 永不覆盖。',
  };
}

export function runEntityHealthCheck(repoRoot = REPO_ROOT) {
  const active = loadEntityPack(repoRoot);
  const drift = getEntityDriftStatus(repoRoot, { slotId: active.slotId });
  const slotDir = path.join(repoRoot, 'user-data', 'saves', active.slotId);
  const selfMemSlot = path.join(slotDir, 'self-memory.json');
  const selfMemPath = fs.existsSync(selfMemSlot)
    ? selfMemSlot
    : path.join(repoRoot, 'qq-bridge', 'state', 'vivian-self-memory.json');
  const slangSlot = path.join(slotDir, 'slang.json');
  const slangPath = fs.existsSync(slangSlot)
    ? slangSlot
    : path.join(repoRoot, 'qq-bridge', 'state', 'slang.json');

  let selfMemSuspicious: Array<{ id: string; reasons: string[]; text: string }> = [];
  let selfMemTotal = 0;
  try {
    if (auditAndCleanSelfMemory && fs.existsSync(selfMemPath)) {
      const res = auditAndCleanSelfMemory({ storePath: selfMemPath, apply: false });
      selfMemTotal = Number((res?.stats as Record<string, unknown> | undefined)?.totalBefore ?? (res?.stats as Record<string, unknown> | undefined)?.totalAfter ?? (res?.stats as Record<string, unknown> | undefined)?.total ?? 0);
      selfMemSuspicious = (Array.isArray(res?.suspicious) ? res.suspicious : []).slice(0, 20).map((s: Record<string, unknown>) => ({
        id: String(s?.id || ''),
        reasons: Array.isArray(s?.reasons) ? s.reasons.map(String) : [],
        text: String(s?.text || '').slice(0, 120),
      }));
    }
  } catch {
    selfMemSuspicious = [];
  }

  let slangSuspicious: Array<{ term: string; reasons: string[]; text: string }> = [];
  let slangTotal = 0;
  let slangNotesCount = 0;
  try {
    const entries = readSlangEntriesSafe(slangPath);
    slangTotal = entries.length;
    if (auditAndCleanSlangEntries && entries.length > 0) {
      const res = auditAndCleanSlangEntries(entries, { apply: false });
      const all = Array.isArray(res?.suspicious) ? res.suspicious : [];
      const severe = all.filter((s: Record<string, unknown>) => Array.isArray(s?.reasons) && s.reasons.some((r) => !String(r).startsWith('high_risk_flagged')));
      slangNotesCount = all.length - severe.length;
      slangSuspicious = severe.slice(0, 20).map((s: Record<string, unknown>) => ({
        term: String(s?.content || s?.term || ''),
        reasons: Array.isArray(s?.reasons) ? s.reasons.map(String) : [],
        text: String(s?.meaning || s?.text || '').slice(0, 120),
      }));
    }
  } catch {
    slangSuspicious = [];
  }

  let knowledgeInfo: {
    exists: boolean;
    total: number;
    errorCount: number;
    warnCount: number;
    findings: Array<{ rule: string; severity: string; term: string; detail: string }>;
  } = { exists: false, total: 0, errorCount: 0, warnCount: 0, findings: [] };
  try {
    const kbReport = inspectActiveSlotKnowledge(repoRoot, { slotId: active.slotId, force: true });
    knowledgeInfo = {
      exists: Boolean(kbReport?.knowledgeExists),
      total: Number(kbReport?.summary?.totalEntries || 0),
      errorCount: Number(kbReport?.errorCount || 0),
      warnCount: Number(kbReport?.warnCount || 0),
      findings: (Array.isArray(kbReport?.findings) ? kbReport.findings : []).slice(0, 20).map((f) => ({
        rule: String(f?.rule || ''),
        severity: String(f?.severity || 'warn'),
        term: String(f?.term || ''),
        detail: String(f?.detail || '').slice(0, 120),
      })),
    };
  } catch {
    knowledgeInfo = { exists: false, total: 0, errorCount: 0, warnCount: 0, findings: [] };
  }

  return {
    ok: true,
    checkedAt: Date.now(),
    slotId: active.slotId,
    readOnly: true,
    drift: {
      baselineAt: drift.baselineAt,
      currentScore: drift.currentScore,
      level: drift.level,
      reasons: drift.reasons,
      editsSinceBaseline: drift.editsSinceBaseline,
      pendingCount: drift.pendingCount,
    },
    selfMemory: {
      exists: fs.existsSync(selfMemPath),
      total: selfMemTotal,
      suspiciousCount: selfMemSuspicious.length,
      suspicious: selfMemSuspicious,
    },
    slang: {
      exists: fs.existsSync(slangPath),
      total: slangTotal,
      noteCount: slangNotesCount,
      suspiciousCount: slangSuspicious.length,
      suspicious: slangSuspicious,
    },
    knowledge: knowledgeInfo,
    totalFlags: selfMemSuspicious.length + slangSuspicious.length + knowledgeInfo.errorCount,
  };
}

export default {
  async register(ctx) {
    ctx.addRoute('GET', '/api/entity', async (_req, res) => {
      try {
        ctx.json(res, 200, buildEntitySnapshot(REPO_ROOT));
      } catch (err) {
        ctx.json(res, 500, { ok: false, error: 'entity_read_failed', detail: String((err as Error)?.message ?? err) });
      }
    }, { readOnly: true, cacheMs: 0, timeoutMs: 5000 });

    ctx.addRoute('GET', '/api/entity/health-check', async (_req, res) => {
      try {
        ctx.json(res, 200, runEntityHealthCheck(REPO_ROOT));
      } catch (err) {
        ctx.json(res, 500, { ok: false, error: 'entity_health_check_failed', detail: String((err as Error)?.message ?? err) });
      }
    }, { readOnly: true, cacheMs: 0, timeoutMs: 8000 });

    ctx.addRoute('POST', '/api/entity/config', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'entity',
        tokenFamily: 'entity',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const requestedSlot = typeof body.slotId === 'string' && body.slotId.trim()
            ? body.slotId.trim()
            : loadEntityPack(REPO_ROOT).slotId;
          if (!isValidSlotId(requestedSlot)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_slot_id' });
            return;
          }
          const saved = saveEntityConfigAtomic(REPO_ROOT, requestedSlot, body.config ?? body);
          const bus = new TarsSaveBus(path.join(REPO_ROOT, 'user-data', 'saves'));
          bus.ensureSlot({
            slotId: requestedSlot,
            agentName: saved.displayName || 'AI 伙伴',
            personaText: saved.personaSummary || '',
          });
          ctx.json(res, 200, { ok: true, slotId: requestedSlot, config: saved, snapshot: buildEntitySnapshot(REPO_ROOT) });
        },
      });
    }, { readOnly: false, delegateTokenGate: true, timeoutMs: 8000 });

    ctx.addRoute('POST', '/api/entity/switch', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'entity',
        tokenFamily: 'entity',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const slotId = typeof body.slotId === 'string' ? body.slotId.trim() : '';
          if (!isValidSlotId(slotId)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_slot_id' });
            return;
          }
          const bus = new TarsSaveBus(path.join(REPO_ROOT, 'user-data', 'saves'));
          if (!bus.hasSlot(slotId)) {
            ctx.json(res, 404, {
              ok: false,
              error: 'slot_not_found',
              detail: '目标槽位尚未初始化，请先在存档页创建槽位',
            });
            return;
          }
          setActiveSlotAtomic(REPO_ROOT, slotId);
          ctx.json(res, 200, { ok: true, activeSlotId: slotId, snapshot: buildEntitySnapshot(REPO_ROOT) });
        },
      });
    }, { readOnly: false, delegateTokenGate: true, timeoutMs: 5000 });

    ctx.addRoute('POST', '/api/entity/pending', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'entity',
        tokenFamily: 'entity',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const slotId = typeof body.slotId === 'string' && body.slotId.trim()
            ? body.slotId.trim()
            : loadEntityPack(REPO_ROOT).slotId;
          const proposalId = typeof body.proposalId === 'string' ? body.proposalId.trim() : '';
          const decision = body.decision === 'approve' ? 'approve' : (body.decision === 'reject' ? 'reject' : '');
          if (!isValidSlotId(slotId)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_slot_id' });
            return;
          }
          if (!proposalId || !decision) {
            ctx.json(res, 400, { ok: false, error: 'invalid_proposal_or_decision' });
            return;
          }
          const result = resolvePendingEntityProposal(REPO_ROOT, slotId, proposalId, decision);
          if (!result.ok) {
            ctx.json(res, 404, result);
            return;
          }
          ctx.json(res, 200, { ...result, snapshot: buildEntitySnapshot(REPO_ROOT) });
        },
      });
    }, { readOnly: false, delegateTokenGate: true, timeoutMs: 8000 });

    ctx.addRoute('POST', '/api/entity/rollback', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'entity',
        tokenFamily: 'entity',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const slotId = typeof body.slotId === 'string' && body.slotId.trim()
            ? body.slotId.trim()
            : loadEntityPack(REPO_ROOT).slotId;
          const target = body.target === 'previous' ? 'previous' : 'baseline';
          if (!isValidSlotId(slotId)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_slot_id' });
            return;
          }
          const result = rollbackEntityConfig(REPO_ROOT, slotId, target);
          if (!result.ok) {
            ctx.json(res, 409, result);
            return;
          }
          ctx.json(res, 200, { ...result, snapshot: buildEntitySnapshot(REPO_ROOT) });
        },
      });
    }, { readOnly: false, delegateTokenGate: true, timeoutMs: 8000 });

    ctx.addRoute('POST', '/api/entity/snapshot', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'entity',
        tokenFamily: 'entity',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const slotId = typeof body.slotId === 'string' && body.slotId.trim()
            ? body.slotId.trim()
            : loadEntityPack(REPO_ROOT).slotId;
          if (!isValidSlotId(slotId)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_slot_id' });
            return;
          }
          const label = typeof body.label === 'string' && body.label.trim()
            ? body.label.trim().slice(0, 80)
            : 'entity-manual';
          const bus = new TarsSaveBus(path.join(REPO_ROOT, 'user-data', 'saves'));
          const entityFile = path.join(REPO_ROOT, 'user-data', 'saves', slotId, 'entity.json');
          if (!bus.hasSlot(slotId)) {
            if (slotId === 'default' || fs.existsSync(entityFile)) {
              const pack = loadEntityPack(REPO_ROOT, { slotId });
              bus.ensureSlot({
                slotId,
                agentName: pack.config?.displayName || 'AI 伙伴',
                personaText: pack.config?.personaSummary || '',
              });
            } else {
              ctx.json(res, 404, { ok: false, error: 'slot_not_found', detail: '目标槽位尚未初始化' });
              return;
            }
          }
          const snapshot = bus.createSnapshot(slotId, label);
          ctx.json(res, 200, { ok: true, slotId, snapshot, snapshotData: buildEntitySnapshot(REPO_ROOT) });
        },
      });
    }, { readOnly: false, delegateTokenGate: true, timeoutMs: 10000 });
  },
};
