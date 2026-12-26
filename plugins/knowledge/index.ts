// SPDX-License-Identifier: MIT
// knowledge · 槽位隔离的知识库与本地梗理解闭环（零轮询、零硬编码人设、更新器跳过 user-data/saves/<slotId>/）。
//   GET  /api/knowledge               概览 + 检索 + 待解梗本列表
//   GET  /api/knowledge/check         运行 7 项确定性巡检查错（供 UI 与外部 Agent 共用）
//   POST /api/knowledge/upsert        写入/更新词条（经 write-gate 原子落盘，可选联动解决待解梗本）
//   POST /api/knowledge/unresolved    新增/解决/忽略待解梗本条目（log | resolve | dismiss）
//   POST /api/knowledge/import-legacy 从旧版 qq-bridge/state/{chat-knowledge,slang}.json 安全迁入当前槽位

import { fileURLToPath } from 'node:url';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import { isValidSlotId, loadEntityPack } from '../../server/core/entity-pack.mjs';
import {
  autoRepairSlotKnowledge,
  deleteActiveSlotKnowledgeEntry,
  dismissUnresolvedMeme,
  importLegacyKnowledgeToSlot,
  inspectActiveSlotKnowledge,
  invalidateKnowledgeCache,
  loadSlotKnowledgeSnapshot,
  logUnresolvedMemeForActiveSlot,
  readRecentKnowledgeAudit,
  resolveSlotKnowledgePaths,
  resolveUnresolvedMeme,
  searchActiveSlotKnowledge,
  upsertActiveSlotKnowledge,
} from '../../server/core/knowledge-inspector.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const pageMeta = {
  sub: '槽位知识库 · 本地梗词脚注 / 待解梗本 / 巡检查错',
  icon: 'knowledge',
  stage: 'now',
  featureIds: [],
};

function parseQuery(reqUrl: string | undefined): URLSearchParams {
  try {
    return new URL(String(reqUrl || '/'), 'http://127.0.0.1').searchParams;
  } catch {
    return new URLSearchParams();
  }
}

export function buildKnowledgeSnapshot(repoRoot = REPO_ROOT, opts: {
  slotId?: string;
  query?: string;
  status?: string;
  kind?: string;
  roomKey?: string;
  limit?: number;
} = {}) {
  const active = loadEntityPack(repoRoot);
  const slotId = opts.slotId && isValidSlotId(opts.slotId) ? opts.slotId : active.slotId;
  const snap = loadSlotKnowledgeSnapshot(repoRoot, { slotId, force: true });
  const search = searchActiveSlotKnowledge(repoRoot, {
    slotId,
    query: opts.query || '',
    status: opts.status || '',
    kind: opts.kind || '',
    roomKey: opts.roomKey || '',
    limit: opts.limit || 40,
    includeAllStatuses: true,
    force: true,
  });
  const entries = Array.isArray(snap.store?.entries) ? snap.store.entries : [];
  const unresolvedItems = Array.isArray(snap.unresolved?.items) ? snap.unresolved.items : [];
  const verifiedCount = entries.filter((e) => e && e.status === 'verified').length;
  const candidateCount = entries.filter((e) => e && e.status === 'candidate').length;
  const rejectedCount = entries.filter((e) => e && e.status === 'rejected').length;
  const openUnresolved = unresolvedItems.filter((it) => it && it.status === 'open');
  return {
    ok: true,
    slotId,
    source: snap.source,
    corrupt: Boolean(snap.corrupt),
    knowledgePath: `user-data/saves/${slotId}/knowledge.json`,
    unresolvedPath: `user-data/saves/${slotId}/unresolved-memes.json`,
    counts: {
      total: entries.length,
      verified: verifiedCount,
      candidate: candidateCount,
      rejected: rejectedCount,
      openUnresolved: openUnresolved.length,
      unresolvedTotal: unresolvedItems.length,
    },
    entries: search.hits.map((h) => h.entry),
    unresolved: unresolvedItems.slice(0, 80),
    recentAudit: readRecentKnowledgeAudit(repoRoot, { slotId, limit: 15 }),
    cliHints: [
      `node server/cli.ts kb check --slot ${slotId} --json`,
      `node server/cli.ts kb repair --slot ${slotId} --json`,
      `node server/cli.ts kb search "关键词" --slot ${slotId} --json`,
      `node server/cli.ts kb unresolved --slot ${slotId} --json`,
    ],
  };
}

export default {
  async register(ctx) {
    ctx.addRoute('GET', '/api/knowledge', async (req, res) => {
      try {
        const sp = parseQuery(req.url);
        const slotParam = (sp.get('slotId') || '').trim();
        const limitRaw = Number(sp.get('limit') || 40);
        const snapshot = buildKnowledgeSnapshot(REPO_ROOT, {
          slotId: slotParam && isValidSlotId(slotParam) ? slotParam : undefined,
          query: sp.get('q') || '',
          status: sp.get('status') || '',
          kind: sp.get('kind') || '',
          roomKey: sp.get('roomKey') || '',
          limit: Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : 40,
        });
        ctx.json(res, 200, snapshot);
      } catch (err) {
        ctx.json(res, 500, { ok: false, error: 'knowledge_read_failed', detail: String((err as Error)?.message ?? err) });
      }
    }, { readOnly: true, cacheMs: 0, timeoutMs: 6000 });

    ctx.addRoute('GET', '/api/knowledge/check', async (req, res) => {
      try {
        const sp = parseQuery(req.url);
        const slotParam = (sp.get('slotId') || '').trim();
        const opts = slotParam && isValidSlotId(slotParam) ? { slotId: slotParam, force: true } : { force: true };
        const report = inspectActiveSlotKnowledge(REPO_ROOT, opts);
        ctx.json(res, 200, report);
      } catch (err) {
        ctx.json(res, 500, { ok: false, error: 'knowledge_check_failed', detail: String((err as Error)?.message ?? err) });
      }
    }, { readOnly: true, cacheMs: 0, timeoutMs: 8000 });

    ctx.addRoute('POST', '/api/knowledge/upsert', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'knowledge',
        tokenFamily: 'knowledge',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const requestedSlot = typeof body.slotId === 'string' && body.slotId.trim()
            ? body.slotId.trim()
            : loadEntityPack(REPO_ROOT).slotId;
          if (!isValidSlotId(requestedSlot)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_slot_id' });
            return;
          }
          const entry = (body.entry && typeof body.entry === 'object') ? body.entry : body;
          const resolveUnresolvedId = typeof body.resolveUnresolvedId === 'string'
            ? body.resolveUnresolvedId.trim()
            : '';
          const result = upsertActiveSlotKnowledge(REPO_ROOT, entry, {
            slotId: requestedSlot,
            resolveUnresolvedId,
            verifiedSourceRequired: body.verifiedSourceRequired !== false,
          });
          if (!result.ok) {
            const isCorrupt = String(result.error || '').endsWith('_corrupt');
            ctx.json(res, isCorrupt ? 409 : 400, result);
            return;
          }
          ctx.json(res, 200, { ...result, snapshot: buildKnowledgeSnapshot(REPO_ROOT, { slotId: requestedSlot }) });
        },
      });
    }, { readOnly: false, delegateTokenGate: true, timeoutMs: 8000 });

    ctx.addRoute('POST', '/api/knowledge/unresolved', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'knowledge',
        tokenFamily: 'knowledge',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const requestedSlot = typeof body.slotId === 'string' && body.slotId.trim()
            ? body.slotId.trim()
            : loadEntityPack(REPO_ROOT).slotId;
          if (!isValidSlotId(requestedSlot)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_slot_id' });
            return;
          }
          const action = String(body.action || 'log').trim().toLowerCase();
          const paths = resolveSlotKnowledgePaths(REPO_ROOT, { slotId: requestedSlot });
          let result;
          if (action === 'resolve') {
            result = resolveUnresolvedMeme(paths.unresolvedPath, String(body.id || ''), {
              resolvedEntryId: String(body.resolvedEntryId || ''),
              note: String(body.note || ''),
            });
            invalidateKnowledgeCache(REPO_ROOT, requestedSlot);
          } else if (action === 'dismiss') {
            result = dismissUnresolvedMeme(paths.unresolvedPath, String(body.id || ''), {
              note: String(body.note || ''),
            });
            invalidateKnowledgeCache(REPO_ROOT, requestedSlot);
          } else {
            result = logUnresolvedMemeForActiveSlot(REPO_ROOT, body, { slotId: requestedSlot });
          }
          if (!result.ok) {
            const isCorrupt = String(result.error || '').endsWith('_corrupt');
            ctx.json(res, isCorrupt ? 409 : 400, result);
            return;
          }
          ctx.json(res, 200, { ...result, snapshot: buildKnowledgeSnapshot(REPO_ROOT, { slotId: requestedSlot }) });
        },
      });
    }, { readOnly: false, delegateTokenGate: true, timeoutMs: 8000 });

    ctx.addRoute('POST', '/api/knowledge/import-legacy', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'knowledge',
        tokenFamily: 'knowledge',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const requestedSlot = typeof body.slotId === 'string' && body.slotId.trim()
            ? body.slotId.trim()
            : loadEntityPack(REPO_ROOT).slotId;
          if (!isValidSlotId(requestedSlot)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_slot_id' });
            return;
          }
          const result = importLegacyKnowledgeToSlot(REPO_ROOT, {
            slotId: requestedSlot,
            includeSlang: body.includeSlang !== false,
            overwriteExisting: body.overwriteExisting === true,
          });
          if (!result.ok) {
            const isCorrupt = String(result.error || '').endsWith('_corrupt');
            ctx.json(res, isCorrupt ? 409 : 400, result);
            return;
          }
          ctx.json(res, 200, { ...result, snapshot: buildKnowledgeSnapshot(REPO_ROOT, { slotId: requestedSlot }) });
        },
      });
    }, { readOnly: false, delegateTokenGate: true, timeoutMs: 12000 });

    ctx.addRoute('POST', '/api/knowledge/repair', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'knowledge',
        tokenFamily: 'knowledge',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const requestedSlot = typeof body.slotId === 'string' && body.slotId.trim()
            ? body.slotId.trim()
            : loadEntityPack(REPO_ROOT).slotId;
          if (!isValidSlotId(requestedSlot)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_slot_id' });
            return;
          }
          const repair = autoRepairSlotKnowledge(REPO_ROOT, { slotId: requestedSlot, actor: 'owner' });
          const report = inspectActiveSlotKnowledge(REPO_ROOT, { slotId: requestedSlot, force: true });
          ctx.json(res, 200, {
            ok: repair.ok !== false,
            slotId: requestedSlot,
            repair,
            report,
            snapshot: buildKnowledgeSnapshot(REPO_ROOT, { slotId: requestedSlot }),
          });
        },
      });
    }, { readOnly: false, delegateTokenGate: true, timeoutMs: 12000 });

    ctx.addRoute('POST', '/api/knowledge/delete', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'knowledge',
        tokenFamily: 'knowledge',
        badJsonError: 'bad_request',
        handler: async ({ body }) => {
          const requestedSlot = typeof body.slotId === 'string' && body.slotId.trim()
            ? body.slotId.trim()
            : loadEntityPack(REPO_ROOT).slotId;
          if (!isValidSlotId(requestedSlot)) {
            ctx.json(res, 400, { ok: false, error: 'invalid_slot_id' });
            return;
          }
          const entryId = typeof body.id === 'string' ? body.id.trim() : '';
          const del = deleteActiveSlotKnowledgeEntry(REPO_ROOT, entryId, { slotId: requestedSlot, actor: 'owner' });
          if (!del.ok) {
            const isCorrupt = String(del.error || '').endsWith('_corrupt');
            ctx.json(res, isCorrupt ? 409 : (del.error === 'entry_not_found' ? 404 : 400), del);
            return;
          }
          ctx.json(res, 200, { ...del, snapshot: buildKnowledgeSnapshot(REPO_ROOT, { slotId: requestedSlot }) });
        },
      });
    }, { readOnly: false, delegateTokenGate: true, timeoutMs: 8000 });
  },
};
