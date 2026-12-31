import { assertCanWriteScope, filterRowsByScope, type CallerContext, type MemoryScope } from './scope-guard.ts';
import { SelfHostedEmbedClient } from './embed-client.ts';
import {
  findSupersededEntryIds,
  resolveEntryFactKey,
  scoreDistinctiveLexical,
  suppressNearDuplicateHits,
  tokenizeDistinctive,
} from './memory-governance.ts';

export interface MemoryRecord {
  id: string;
  scope: MemoryScope;
  content: string;
  tags: string[];
  source: string;
  createdAt: number;
  factKey?: string | null;
  supersededBy?: string | null;
  supersededAt?: number | null;
  supersedes?: string[];
  embedding?: Float32Array | null;
}

export interface MemoryQueryInput {
  query: string;
  caller: CallerContext;
  topK?: number;
  vecWeight?: number;
  minScore?: number;
  includeSuperseded?: boolean;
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
    factKey?: string | null;
    supersedeIds?: string[];
    autoSupersede?: boolean;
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
    const tags = [...(input.tags ?? [])];
    const resolvedFactKey = resolveEntryFactKey({
      factKey: input.factKey,
      tags,
      content: input.content,
    });
    const embedding = input.embedding !== undefined ? input.embedding : await this.embedClient.embedOne(input.content);
    const now = Date.now();
    const supersededIds = findSupersededEntryIds(
      {
        id: input.id,
        scope: input.scope,
        content: input.content,
        tags,
        factKey: resolvedFactKey,
        supersedeIds: input.supersedeIds,
        autoSupersede: input.autoSupersede,
      },
      Array.from(this.records.values()),
    );
    if (supersededIds.length > 0) {
      const supSet = new Set(supersededIds);
      for (const old of this.records.values()) {
        if (old.scope === input.scope && supSet.has(old.id)) {
          old.supersededBy = input.id;
          old.supersededAt = now;
        }
      }
    }
    const rec: MemoryRecord = {
      id: input.id,
      scope: input.scope,
      content: input.content,
      tags,
      source: input.source ?? 'manual',
      createdAt: now,
      ...(resolvedFactKey ? { factKey: resolvedFactKey } : {}),
      ...(supersededIds.length > 0 ? { supersedes: supersededIds } : {}),
      embedding,
    };
    checkCapacity(); // A concurrent embedding may have filled the last slot.
    this.records.set(key, rec);
    return rec;
  }

  public async query(input: MemoryQueryInput): Promise<{ mode: 'onnx_bge' | 'bm25_fallback'; hits: MemoryHit[] }> {
    const allScoped = filterRowsByScope(Array.from(this.records.values()), input.caller);
    const scoped = input.includeSuperseded === true
      ? allScoped
      : allScoped.filter((r) => !r.supersededBy);
    const topK = Math.max(1, Math.min(20, Math.floor(input.topK ?? 5)));
    const rawQuery = String(input.query ?? '').trim();
    const qVec = rawQuery ? await this.embedClient.embedOne(rawQuery) : null;
    if (!rawQuery) {
      const recent = scoped
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, topK)
        .map((row) => ({
          id: row.id,
          scope: row.scope,
          content: row.content,
          score: 1,
          bm25Score: 1,
          vecScore: null,
          createdAt: row.createdAt,
        }));
      return { mode: this.embedClient.getHealth().mode, hits: recent };
    }

    const qTokens = tokenizeDistinctive(rawQuery);
    const w = input.vecWeight ?? Number(process.env.MEOW_VEC_WEIGHT ?? 0.5);
    const minScore = typeof input.minScore === 'number' && Number.isFinite(input.minScore)
      ? Math.max(0, Math.min(1, input.minScore))
      : 0.16;
    const avgLen = scoped.reduce((sum, r) => sum + Array.from(r.content).length, 0) / Math.max(1, scoped.length);

    const scored: MemoryHit[] = [];
    for (const row of scoped) {
      const lex = scoreDistinctiveLexical(qTokens, row.content, row.tags, avgLen);
      const bm25Score = lex.calibrated;
      let vecScore: number | null = null;
      let score = bm25Score;
      if (qVec && row.embedding) {
        const cos = cosineSimilarity(qVec, row.embedding);
        vecScore = Math.max(0, Math.min(1, (cos - COS_LO) / COS_SPAN));
        score = (1 - w) * bm25Score + w * vecScore;
      }
      if (score >= minScore) {
        scored.push({
          id: row.id,
          scope: row.scope,
          content: row.content,
          score,
          bm25Score,
          vecScore,
          createdAt: row.createdAt,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
    return {
      mode: qVec ? 'onnx_bge' : this.embedClient.getHealth().mode,
      hits: suppressNearDuplicateHits(scored, (h) => h.content, topK),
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
