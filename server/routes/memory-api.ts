import type { IncomingMessage, ServerResponse } from 'node:http';
import { VectorMemoryStore } from '../memory/vector-store.ts';
import type { CallerContext } from '../memory/scope-guard.ts';

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function createMemoryApiHandler(store = new VectorMemoryStore()) {
  return async function handleMemoryApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (req.method === 'GET' && pathname === '/api/memory/health') {
      sendJson(res, 200, { ok: true, ...store.health() });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/memory/query') {
      const body = await readJsonBody(req);
      const query = String(body.query ?? '');
      const caller = (body.caller ?? { channel: 'unknown', roomType: 'public' }) as CallerContext;
      const topK = typeof body.topK === 'number' ? body.topK : 5;
      const resData = await store.query({ query, caller, topK });
      sendJson(res, 200, { ok: true, ...resData });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/memory/upsert') {
      const body = await readJsonBody(req);
      const caller = (body.caller ?? { channel: 'unknown', roomType: 'public' }) as CallerContext;
      try {
        const rec = await store.upsert({
          id: String(body.id ?? `mem-${Date.now()}`),
          scope: String(body.scope ?? 'public'),
          content: String(body.content ?? ''),
          tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
          source: String(body.source ?? 'api'),
          caller,
        });
        sendJson(res, 200, { ok: true, id: rec.id, scope: rec.scope });
      } catch (err) {
        sendJson(res, 403, { ok: false, error: String((err as Error)?.message ?? err) });
      }
      return true;
    }
    return false;
  };
}
