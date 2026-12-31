// SPDX-License-Identifier: MIT
// Controlled loopback HTTP API for .tars-save slots, memory search, quarantine, and S/L snapshots.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CallerContext } from '../memory/scope-guard.ts';
import { TarsSaveBus } from '../memory/tars-save.ts';
import { TarsMemoryEngine } from '../memory/tars-memory-engine.ts';
import { createIdleCompactionRunner, type CompactionSessionSnapshot } from '../memory/idle-compaction.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const MAX_BODY_BYTES = 256 * 1024;
const ACTIVE_SLOT_FILE = path.join(REPO_ROOT, 'runtime', 'active-save.json');
const DEFAULT_SAVES_ROOT = path.join(REPO_ROOT, 'user-data', 'saves');
const OWNER_CONSOLE_CALLER: CallerContext = { channel: 'console', roomType: 'owner_console', isOwner: true };

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-cache',
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        req.resume();
        sendJson(res, 413, { ok: false, error: 'body_too_large' });
        return null;
      }
      chunks.push(buf);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* invalid JSON */ }
  sendJson(res, 400, { ok: false, error: 'invalid_json_object' });
  return null;
}

function readActiveSlotId(filePath: string): string {
  try {
    if (!fs.existsSync(filePath)) return 'default';
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return typeof data?.slotId === 'string' && data.slotId.trim() ? data.slotId.trim() : 'default';
  } catch {
    return 'default';
  }
}

function writeActiveSlotId(filePath: string, slotId: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ slotId, updatedAt: Date.now() }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

export function createSavesApiHandler(options?: {
  savesRoot?: string;
  activeSlotFile?: string;
  engine?: TarsMemoryEngine;
}) {
  const bus = options?.engine?.bus ?? new TarsSaveBus(options?.savesRoot ?? DEFAULT_SAVES_ROOT);
  const engine = options?.engine ?? new TarsMemoryEngine(bus);
  const activeFile = options?.activeSlotFile ?? ACTIVE_SLOT_FILE;
  const snapshotSeqBySession = new Map<string, number>();

  return async function handleSavesApi(req: IncomingMessage, res: ServerResponse, pathname: string, query?: URLSearchParams): Promise<boolean> {
    if (!pathname.startsWith('/api/saves/')) return false;
    try {
      if (req.method === 'GET' && pathname === '/api/saves/slots') {
        sendJson(res, 200, {
          ok: true,
          activeSlotId: readActiveSlotId(activeFile),
          slots: bus.listSlots(),
        });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/saves/slots') {
        const body = await readJsonBody(req, res);
        if (!body) return true;
        const manifest = bus.createSlot({
          slotId: String(body.slotId ?? ''),
          agentName: String(body.agentName ?? ''),
          description: typeof body.description === 'string' ? body.description : undefined,
          personaText: typeof body.personaText === 'string' ? body.personaText : undefined,
          memoryEngine: body.memoryEngine === 'bm25+onnx' ? 'bm25+onnx' : 'bm25',
        });
        sendJson(res, 200, { ok: true, manifest });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/saves/active') {
        const body = await readJsonBody(req, res);
        if (!body) return true;
        const slotId = String(body.slotId ?? '').trim();
        bus.getManifest(slotId);
        writeActiveSlotId(activeFile, slotId);
        sendJson(res, 200, { ok: true, activeSlotId: slotId });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/saves/remember') {
        const body = await readJsonBody(req, res);
        if (!body) return true;
        const slotId = String(body.slotId ?? readActiveSlotId(activeFile));
        const entry = await engine.remember(slotId, {
          id: typeof body.id === 'string' ? body.id : undefined,
          scope: String(body.scope ?? 'public'),
          content: String(body.content ?? ''),
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          moodTag: typeof body.moodTag === 'string' ? body.moodTag : null,
          source: typeof body.source === 'string' ? body.source : 'console',
          locked: Boolean(body.locked),
          factKey: typeof body.factKey === 'string' ? body.factKey : undefined,
          supersedeIds: Array.isArray(body.supersedeIds) ? body.supersedeIds.map(String) : undefined,
          autoSupersede: typeof body.autoSupersede === 'boolean' ? body.autoSupersede : undefined,
          caller: OWNER_CONSOLE_CALLER,
        });
        sendJson(res, 200, { ok: true, entry });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/saves/search') {
        const body = await readJsonBody(req, res);
        if (!body) return true;
        const slotId = String(body.slotId ?? readActiveSlotId(activeFile));
        const result = await engine.search(slotId, {
          query: String(body.query ?? ''),
          topK: typeof body.topK === 'number' ? body.topK : 8,
          recordCitations: body.recordCitations === true,
          includeSuperseded: body.includeSuperseded === true,
          minScore: typeof body.minScore === 'number' ? body.minScore : undefined,
          caller: OWNER_CONSOLE_CALLER,
        });
        sendJson(res, 200, { ok: true, slotId, ...result });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/saves/cite') {
        const body = await readJsonBody(req, res);
        if (!body) return true;
        const slotId = String(body.slotId ?? readActiveSlotId(activeFile));
        const entryIds = Array.isArray(body.entryIds) ? body.entryIds.map(String) : [];
        const updated = bus.recordCitation(slotId, entryIds);
        sendJson(res, 200, { ok: true, slotId, updated });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/saves/idle-compact') {
        const body = await readJsonBody(req, res);
        if (!body) return true;
        const slotId = String(body.slotId ?? readActiveSlotId(activeFile));
        const rawSessions = Array.isArray(body.sessions) ? body.sessions : [];
        const sessions: CompactionSessionSnapshot[] = rawSessions
          .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
          .map((s) => ({
            sessionId: String(s.sessionId ?? '').trim(),
            lastActivityAt: Number(s.lastActivityAt) || 0,
            contextTokens: Number(s.contextTokens) || 0,
            contextWindow: Number(s.contextWindow) || 0,
            currentSeq: Number(s.currentSeq) || 0,
            lastCompactedSeq: typeof s.lastCompactedSeq === 'number' ? s.lastCompactedSeq : null,
            active: s.active === true,
          }))
          .filter((s) => s.sessionId.length > 0);
        // Track (slotId, sessionId, currentSeq) so replaying the same idle request never spams duplicate snapshots.
        const runner = createIdleCompactionRunner({
          listSessions: () => sessions,
          consolidate: async (session) => {
            const snapKey = `${slotId}::${session.sessionId}`;
            const prevSeq = snapshotSeqBySession.get(snapKey);
            if (typeof prevSeq === 'number' && session.currentSeq <= prevSeq) {
              return { ok: true, savedMemories: 0 };
            }
            // Phase 1: verify active save slot manifest & snapshot before permitting compaction.
            bus.createSnapshot(slotId, 'pre-idle-compact');
            snapshotSeqBySession.set(snapKey, session.currentSeq);
            return { ok: true, savedMemories: 0 };
          },
          compact: async (session) => ({
            ok: true,
            applied: false,
            estimatedAfterTokens: Math.floor(session.contextTokens * 0.4),
            note: 'runtime_compactor_unbound',
          }),
        });
        const outcomes = await runner.runOnce();
        sendJson(res, 200, { ok: true, slotId, compacted: false, outcomes });
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/saves/snapshots') {
        const slotId = query?.get('slotId') || readActiveSlotId(activeFile);
        sendJson(res, 200, { ok: true, slotId, snapshots: bus.listSnapshots(slotId) });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/saves/snapshots') {
        const body = await readJsonBody(req, res);
        if (!body) return true;
        const slotId = String(body.slotId ?? readActiveSlotId(activeFile));
        const snapshot = bus.createSnapshot(slotId, typeof body.label === 'string' ? body.label : 'manual');
        sendJson(res, 200, { ok: true, slotId, snapshot });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/saves/restore') {
        const body = await readJsonBody(req, res);
        if (!body) return true;
        const slotId = String(body.slotId ?? readActiveSlotId(activeFile));
        const result = bus.restoreSnapshot(slotId, String(body.snapshotId ?? ''));
        sendJson(res, 200, { ok: true, slotId, ...result });
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/saves/quarantine') {
        const slotId = query?.get('slotId') || readActiveSlotId(activeFile);
        const statusParam = query?.get('status');
        const status = statusParam === 'pending' || statusParam === 'approved' || statusParam === 'rejected'
          ? statusParam
          : undefined;
        sendJson(res, 200, { ok: true, slotId, items: bus.listQuarantine(slotId, status) });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/saves/quarantine/resolve') {
        const body = await readJsonBody(req, res);
        if (!body) return true;
        const slotId = String(body.slotId ?? readActiveSlotId(activeFile));
        const decision = body.decision === 'approve' ? 'approve' : body.decision === 'reject' ? 'reject' : null;
        if (!decision) {
          sendJson(res, 400, { ok: false, error: 'invalid_decision' });
          return true;
        }
        const item = bus.resolveQuarantine(slotId, String(body.id ?? ''), decision, OWNER_CONSOLE_CALLER);
        sendJson(res, 200, { ok: true, slotId, item });
        return true;
      }

      sendJson(res, 404, { ok: false, error: 'saves_route_not_found' });
      return true;
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  };
}
