import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { VectorMemoryStore } from '../memory/vector-store.ts';
import type { CallerContext } from '../memory/scope-guard.ts';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const MAX_BODY_BYTES = 256 * 1024;

async function readJsonBody(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    // Leave the socket writable for a 413 response, then drain without buffering.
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
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* invalid or incomplete JSON */ }
  sendJson(res, 400, { ok: false, error: 'invalid_json_object' });
  return null;
}

const LOOPBACK_PUBLIC_CALLER: CallerContext = { channel: 'console', roomType: 'public' };

export function createMemoryApiHandler(store = new VectorMemoryStore()) {
  return async function handleMemoryApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (req.method === 'GET' && pathname === '/api/memory/health') {
      sendJson(res, 200, { ok: true, ...store.health() });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/memory/query') {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const query = String(body.query ?? '');
      // Do not trust caller identity from request body; legacy /api/memory/* operates in public loopback scope.
      const caller = LOOPBACK_PUBLIC_CALLER;
      const topK = typeof body.topK === 'number' ? body.topK : 5;
      const minScore = typeof body.minScore === 'number' ? body.minScore : undefined;
      const includeSuperseded = body.includeSuperseded === true;
      const resData = await store.query({
        query,
        caller,
        topK,
        ...(minScore !== undefined ? { minScore } : {}),
        ...(includeSuperseded ? { includeSuperseded } : {}),
      });
      sendJson(res, 200, { ok: true, ...resData });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/memory/upsert') {
      const body = await readJsonBody(req, res);
      if (!body) return true;
      const caller = LOOPBACK_PUBLIC_CALLER;
      try {
        const rec = await store.upsert({
          id: String(body.id ?? `mem-${Date.now()}-${randomUUID()}`),
          scope: String(body.scope ?? 'public'),
          content: String(body.content ?? ''),
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          source: String(body.source ?? 'api'),
          factKey: typeof body.factKey === 'string' ? body.factKey : undefined,
          supersedeIds: Array.isArray(body.supersedeIds) ? body.supersedeIds.map(String) : undefined,
          autoSupersede: typeof body.autoSupersede === 'boolean' ? body.autoSupersede : undefined,
          caller,
        });
        sendJson(res, 200, {
          ok: true,
          id: rec.id,
          scope: rec.scope,
          ...(rec.factKey ? { factKey: rec.factKey } : {}),
          ...(rec.supersedes ? { supersedes: rec.supersedes } : {}),
        });
      } catch (err) {
        if ((err as { code?: string })?.code === 'MEMORY_FULL') {
          sendJson(res, 507, { ok: false, error: 'MEMORY_FULL' });
        } else {
          sendJson(res, 403, { ok: false, error: String((err as Error)?.message ?? err) });
        }
      }
      return true;
    }
    return false;
  };
}
