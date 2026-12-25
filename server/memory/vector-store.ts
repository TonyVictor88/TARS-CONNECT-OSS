import { assertCanWriteScope, filterRowsByScope, type CallerContext, type MemoryScope } from './scope-guard.ts';
import { SelfHostedEmbedClient } from './embed-client.ts';

export interface MemoryRecord {
  id: string;
  scope: MemoryScope;
  content: string;
  tags: string[];
  source: string;
  createdAt: number;
  embedding?: Float32Array | null;
}

export interface MemoryQueryInput {
  query: string;
  caller: CallerContext;
  topK?: number;
  vecWeight?: number;
}

export interface MemoryHit {
  id: string;
  scope: MemoryScope;
  content: string;
  score: number;
  bm25Score: number;
  vecScore: number | null;
  createdAt: number;
}

const COS_LO = 0.30;
const COS_SPAN = 0.35;

function tokenize(text: string): string[] {
  const norm = text.toLowerCase().trim();
  const tokens: string[] = [];
  for (const seg of norm.split(/[\s,.;:!?，。；：！？]+/)) {
    if (!seg) continue;
    tokens.push(seg);
    if (/[\u4e00-\u9fff]/.test(seg) && seg.length >= 2) {
      for (let i = 0; i < seg.length - 1; i += 1) tokens.push(seg.slice(i, i + 2));
    }
  }
  return tokens;
}

function bm25LikeScore(queryTokens: string[], content: string): number {
  if (!queryTokens.length || !content) return 0;
  const lower = content.toLowerCase();
  let hits = 0;
  for (const tok of queryTokens) {
    if (lower.includes(tok)) hits += 1;
  }
  return hits / queryTokens.length;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export class VectorMemoryStore {
  private readonly records = new Map<string, MemoryRecord>();
  private readonly embedClient: Pick<SelfHostedEmbedClient, 'embedOne' | 'getHealth'>;

  private readonly maxRecords: number;

  constructor(embedClient?: Pick<SelfHostedEmbedClient, 'embedOne' | 'getHealth'>, options: { maxRecords?: number } = {}) {
    const max = options.maxRecords ?? Number(process.env.TARS_VECTOR_MEMORY_MAX_RECORDS);
    this.maxRecords = Number.isSafeInteger(max) && max > 0 ? max : Infinity;
    this.embedClient = embedClient ?? new SelfHostedEmbedClient();
  }

  public async upsert(input: {
    id: string;
    scope: string;
    content: string;
    tags?: string[];
    source?: string;
    caller: CallerContext;
    embedding?: Float32Array | null;
  }): Promise<MemoryRecord> {
    assertCanWriteScope(input.scope, input.caller);
    const key = JSON.stringify([input.scope, input.id]);
    const checkCapacity = () => {
      if (this.records.size >= this.maxRecords && !this.records.has(key)) {
        throw Object.assign(new Error('Vector memory capacity reached'), { code: 'MEMORY_FULL' });
      }
    };
    checkCapacity();
    const embedding = input.embedding !== undefined ? input.embedding : await this.embedClient.embedOne(input.content);
    const rec: MemoryRecord = {
      id: input.id,
      scope: input.scope,
      content: input.content,
      tags: [...(input.tags ?? [])],
      source: input.source ?? 'manual',
      createdAt: Date.now(),
      embedding,
    };
    checkCapacity(); // A concurrent embedding may have filled the last slot.
    this.records.set(key, rec);
    return rec;
  }

  public async query(input: MemoryQueryInput): Promise<{ mode: 'onnx_bge' | 'bm25_fallback'; hits: MemoryHit[] }> {
    const scoped = filterRowsByScope(Array.from(this.records.values()), input.caller);
    const topK = Math.max(1, Math.min(20, Math.floor(input.topK ?? 5)));
    const qTokens = tokenize(input.query);
    const qVec = await this.embedClient.embedOne(input.query);
    const w = input.vecWeight ?? Number(process.env.MEOW_VEC_WEIGHT ?? 0.5);

    const scored: MemoryHit[] = scoped.map((row) => {
      const bm25Score = bm25LikeScore(qTokens, row.content);
      let vecScore: number | null = null;
      let score = bm25Score;
      if (qVec && row.embedding) {
        const cos = cosineSimilarity(qVec, row.embedding);
        vecScore = Math.max(0, Math.min(1, (cos - COS_LO) / COS_SPAN));
        score = (1 - w) * bm25Score + w * vecScore;
      }
      return {
        id: row.id,
        scope: row.scope,
        content: row.content,
        score,
        bm25Score,
        vecScore,
        createdAt: row.createdAt,
      };
    });

    scored.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
    return {
      mode: qVec ? 'onnx_bge' : this.embedClient.getHealth().mode,
      hits: scored.slice(0, topK),
    };
  }

  public count(): number {
    return this.records.size;
  }

  public health() {
    const entries = this.records.size;
    const bounded = Number.isFinite(this.maxRecords) && this.maxRecords > 0;
    const maxEntries = bounded ? this.maxRecords : null;
    const triggerPercent = 80;
    const fillPercent = bounded ? Math.min(100, Math.round((entries / this.maxRecords) * 1000) / 10) : 0;
    const shouldCompress = bounded ? fillPercent >= triggerPercent : false;
    return {
      ...this.embedClient.getHealth(),
      count: entries,
      entries,
      persistent: false,
      maxRecords: maxEntries,
      maxEntries,
      fillPercent,
      triggerPercent,
      shouldCompress,
    };
  }
}
