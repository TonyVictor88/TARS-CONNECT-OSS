// SPDX-License-Identifier: MIT
// TARS-owned layered memory engine built directly on TarsSaveBus (.tars-save).
// Zero Cordis / DSH dependencies. Supports instant pure-BM25 mode and optional
// hybrid cosine reranking (empirically calibrated window for bge-small-zh-v1.5 512d)
// with graceful automatic fallback to BM25 on any embedder error.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { CallerContext } from './scope-guard.ts';
import { TarsSaveBus, type EpisodicEntry, type SaveSearchHit } from './tars-save.ts';
import { suppressNearDuplicateHits } from './memory-governance.ts';

export type EmbedFn = (text: string) => Promise<Float32Array | null>;

export interface TarsMemoryEngineOptions {
  /** Optional embedding callback (e.g. CPU ONNX bge-small-zh-v1.5). Null/absent = pure BM25. */
  embedOne?: EmbedFn;
  /** Hybrid blend weight in [0, 1] for mapped cosine score (default 0.5). */
  vecWeight?: number;
  /** Max missing vectors computed inline per query to bound tail latency (default 20). */
  inlineEmbedMax?: number;
  /** Hard minimum final score in [0, 1] required to return a hit (default 0.16). */
  minScore?: number;
}

export interface HybridMemoryHit {
  entry: EpisodicEntry;
  score: number;
  bm25Norm: number;
  vecCos: number | null;
}

export interface HybridSearchResult {
  mode: 'bm25' | 'bm25+onnx';
  hits: HybridMemoryHit[];
}

// Empirically calibrated linear mapping for bge-small-zh-v1.5 cosine range (~0.30..0.65).
const COS_LO = 0.30;
const COS_SPAN = 0.35;
const DEFAULT_VEC_WEIGHT = 0.5;
const DEFAULT_INLINE_EMBED_MAX = 20;

function mapCosine(cos: number): number {
  if (!Number.isFinite(cos)) return 0;
  return Math.max(0, Math.min(1, (cos - COS_LO) / COS_SPAN));
}

function cosine(a: Float32Array, b: Float32Array): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function clampWeight(w?: number): number {
  const raw = typeof w === 'number' && Number.isFinite(w) ? w : DEFAULT_VEC_WEIGHT;
  return Math.max(0, Math.min(1, raw));
}

export class TarsMemoryEngine {
  public readonly bus: TarsSaveBus;
  private readonly embedOne?: EmbedFn;
  private readonly vecWeight: number;
  private readonly inlineEmbedMax: number;
  private readonly minScore: number;

  constructor(bus: TarsSaveBus, options: TarsMemoryEngineOptions = {}) {
    this.bus = bus;
    this.embedOne = options.embedOne;
    this.vecWeight = clampWeight(options.vecWeight);
    this.inlineEmbedMax = Math.max(0, Math.floor(options.inlineEmbedMax ?? DEFAULT_INLINE_EMBED_MAX));
    this.minScore = typeof options.minScore === 'number' && Number.isFinite(options.minScore)
      ? Math.max(0, Math.min(1, options.minScore))
      : 0.16;
  }

  private vectorCachePath(slotId: string): string {
    return path.join(this.bus.savesRoot, slotId, 'L2-episodic', 'vectors.json');
  }

  private entryTextHash(entry: EpisodicEntry): string {
    const payload = `${entry.content}\n${entry.tags.join(' ')}`.trim();
    return createHash('sha256').update(payload).digest('hex');
  }

  private loadVectorCache(slotId: string): Record<string, { hash: string; vec: number[] }> {
    const file = this.vectorCachePath(slotId);
    if (!fs.existsSync(file)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, { hash: string; vec: number[] }> = {};
      for (const [id, val] of Object.entries(parsed)) {
        if (val && typeof val === 'object' && !Array.isArray(val)
          && typeof (val as { hash?: unknown }).hash === 'string'
          && Array.isArray((val as { vec?: unknown }).vec)) {
          out[id] = { hash: (val as { hash: string }).hash, vec: (val as { vec: number[] }).vec };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private saveVectorCache(slotId: string, cache: Record<string, { hash: string; vec: number[] }>): void {
    const file = this.vectorCachePath(slotId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(cache), 'utf8');
    fs.renameSync(tmp, file);
  }

  private toPureHits(bm25Hits: SaveSearchHit[]): HybridMemoryHit[] {
    // Use calibrated absolute score (capped to [0, 1]) instead of dividing by maxScore,
    // so weak residual hits never get artificially inflated to 1.0.
    return bm25Hits.map((h) => {
      const clamped = Math.max(0, Math.min(1, h.score));
      return {
        entry: h.entry,
        score: clamped,
        bm25Norm: clamped,
        vecCos: null,
      };
    });
  }

  public async remember(slotId: string, input: {
    id?: string;
    scope: string;
    content: string;
    tags?: string[];
    moodTag?: string | null;
    source?: string;
    locked?: boolean;
    factKey?: string | null;
    supersedeIds?: string[];
    autoSupersede?: boolean;
    caller: CallerContext;
  }): Promise<EpisodicEntry> {
    const entry = this.bus.remember(slotId, input);
    if (this.embedOne) {
      try {
        const vec = await this.embedOne(`${entry.content}\n${entry.tags.join(' ')}`.trim());
        if (vec && vec.length > 0) {
          const cache = this.loadVectorCache(slotId);
          cache[entry.id] = { hash: this.entryTextHash(entry), vec: Array.from(vec) };
          this.saveVectorCache(slotId, cache);
        }
      } catch { /* vector indexing failure never blocks durable BM25 write */ }
    }
    return entry;
  }

  public async search(slotId: string, input: {
    query: string;
    caller: CallerContext;
    topK?: number;
    recordCitations?: boolean;
    includeSuperseded?: boolean;
    minScore?: number;
  }): Promise<HybridSearchResult> {
    const topK = Math.max(1, Math.min(50, Math.floor(input.topK ?? 8)));
    const candidateLimit = Math.min(50, Math.max(topK * 3, 15));
    const effectiveMin = typeof input.minScore === 'number' && Number.isFinite(input.minScore)
      ? Math.max(0, Math.min(1, input.minScore))
      : this.minScore;
    const bm25Hits = this.bus.search(slotId, {
      query: input.query,
      caller: input.caller,
      topK: candidateLimit,
      includeSuperseded: input.includeSuperseded,
      minScore: effectiveMin,
    });

    if (!bm25Hits.length || !this.embedOne || !String(input.query ?? '').trim()) {
      const topHits = suppressNearDuplicateHits(
        this.toPureHits(bm25Hits).filter((h) => !String(input.query ?? '').trim() || h.score >= effectiveMin),
        (h) => h.entry.content,
        topK,
      );
      if (input.recordCitations && topHits.length > 0) {
        this.bus.recordCitation(slotId, topHits.map((h) => h.entry.id));
      }
      return { mode: 'bm25', hits: topHits };
    }

    let qVec: Float32Array | null = null;
    try {
      qVec = await this.embedOne(input.query);
    } catch {
      qVec = null;
    }
    if (!qVec || qVec.length === 0) {
      const topHits = suppressNearDuplicateHits(
        this.toPureHits(bm25Hits).filter((h) => h.score >= effectiveMin),
        (h) => h.entry.content,
        topK,
      );
      if (input.recordCitations && topHits.length > 0) {
        this.bus.recordCitation(slotId, topHits.map((h) => h.entry.id));
      }
      return { mode: 'bm25', hits: topHits };
    }

    const cache = this.loadVectorCache(slotId);
    let cacheDirty = false;
    let inlineBudget = this.inlineEmbedMax;
    const mixed: HybridMemoryHit[] = [];

    for (const h of bm25Hits) {
      const bm25Norm = Math.max(0, Math.min(1, h.score));
      const docHash = this.entryTextHash(h.entry);
      const cached = cache[h.entry.id];
      let dVec: Float32Array | null = cached && cached.hash === docHash && Array.isArray(cached.vec) && cached.vec.length === qVec.length
        ? Float32Array.from(cached.vec)
        : null;

      if (!dVec && inlineBudget > 0) {
        inlineBudget -= 1;
        try {
          dVec = await this.embedOne(`${h.entry.content}\n${h.entry.tags.join(' ')}`.trim());
          if (dVec && dVec.length === qVec.length) {
            cache[h.entry.id] = { hash: docHash, vec: Array.from(dVec) };
            cacheDirty = true;
          }
        } catch {
          dVec = null;
        }
      }

      const rawCos = dVec ? cosine(qVec, dVec) : null;
      const mapped = rawCos !== null ? mapCosine(rawCos) : 0;
      const finalScore = (1 - this.vecWeight) * bm25Norm + this.vecWeight * mapped;
      if (finalScore >= effectiveMin || bm25Norm >= Math.max(0.28, effectiveMin)) {
        mixed.push({ entry: h.entry, score: finalScore, bm25Norm, vecCos: rawCos });
      }
    }

    if (cacheDirty) {
      try {
        this.saveVectorCache(slotId, cache);
      } catch { /* cache persistence failure must not fail search */ }
    }

    mixed.sort((a, b) => b.score - a.score || b.entry.createdAt - a.entry.createdAt);
    const finalHits = suppressNearDuplicateHits(mixed, (h) => h.entry.content, topK);
    if (input.recordCitations && finalHits.length > 0) {
      this.bus.recordCitation(slotId, finalHits.map((h) => h.entry.id));
    }
    return { mode: 'bm25+onnx', hits: finalHits };
  }

  /** Compact deterministic summary of recent episodic memories (zero LLM cost). */
  public summarizeRecent(slotId: string, caller: CallerContext, limit = 8): string[] {
    const hits = this.bus.search(slotId, { query: '', caller, topK: limit });
    return hits.map((h) => {
      const tag = h.entry.tags.length ? `[${h.entry.tags.slice(0, 2).join(',')}] ` : '';
      const mood = h.entry.moodTag ? `(${h.entry.moodTag}) ` : '';
      return `${tag}${mood}${h.entry.content}`.slice(0, 160);
    });
  }
}
