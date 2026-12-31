// SPDX-License-Identifier: MIT
// .tars-save four-layer save archive & memory bus (pure Node.js built-ins, zero external deps).
// Provides slot isolation, scope-guarded BM25 retrieval, quarantine queue, and SHA-256 S/L snapshots.

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertCanWriteScope, filterRowsByScope, type CallerContext, type MemoryScope } from './scope-guard.ts';
import {
  findSupersededEntryIds,
  resolveEntryFactKey,
  scoreDistinctiveLexical,
  suppressNearDuplicateHits,
  tokenizeDistinctive,
} from './memory-governance.ts';

export type SaveLayer = 'L1-self' | 'L2-episodic' | 'L3-social' | 'L4-blackboard';

export interface SaveManifest {
  schema: 'tars-save-v1';
  slotId: string;
  agentName: string;
  description: string;
  memoryEngine: 'bm25' | 'bm25+onnx';
  createdAt: number;
  updatedAt: number;
  lastRestoredAt?: number;
  checksums: Record<string, string>;
}

export interface EpisodicEntry {
  id: string;
  scope: MemoryScope;
  content: string;
  tags: string[];
  moodTag: string | null;
  source: string;
  createdAt: number;
  locked?: boolean;
  /** Optional normalized fact slot key for automatic superseding when facts change. */
  factKey?: string | null;
  /** ID of the newer entry that superseded this stale fact (excluded from default recall). */
  supersededBy?: string | null;
  /** Timestamp (ms) when this entry was superseded. */
  supersededAt?: number | null;
  /** IDs of older entries that this entry replaced. */
  supersedes?: string[];
  /** Number of times this memory was genuinely cited/recalled into context. */
  citeCount?: number;
  /** Last timestamp (ms) this memory was cited; defaults to createdAt for decay. */
  lastCitedAt?: number;
}

/**
 * Pure dynamic relevance multiplier combining bounded citation reinforcement
 * with gentle cold recency decay. Locked entries never decay below 1.0.
 */
export function computeDynamicMemoryFactor(
  entry: Pick<EpisodicEntry, 'createdAt' | 'locked' | 'citeCount' | 'lastCitedAt'>,
  nowMs = Date.now(),
  opts: { halfLifeDays?: number; decayFloor?: number; maxCitationBoost?: number } = {},
): number {
  const halfLifeDays = Math.max(1, opts.halfLifeDays ?? 90);
  const decayFloor = Math.max(0.1, Math.min(1, opts.decayFloor ?? 0.55));
  const maxCitationBoost = Math.max(0, opts.maxCitationBoost ?? 0.35);
  const cites = Math.max(0, Math.floor(Number(entry.citeCount) || 0));
  const citationBoost = Math.min(maxCitationBoost, Math.log1p(cites) * 0.12);
  const anchor = Number.isFinite(entry.lastCitedAt) ? (entry.lastCitedAt as number) : entry.createdAt;
  const ageDays = Math.max(0, (nowMs - anchor) / 86_400_000);
  const recencyDecay = entry.locked ? 1 : Math.max(decayFloor, Math.exp(-ageDays / halfLifeDays));
  return (1 + citationBoost) * recencyDecay;
}

export interface QuarantineEntry {
  id: string;
  scope: MemoryScope;
  content: string;
  tags: string[];
  source: string;
  reason: string;
  createdAt: number;
  status: 'pending' | 'approved' | 'rejected';
  resolvedAt: number | null;
}

export interface SnapshotMeta {
  snapshotId: string;
  label: string;
  createdAt: number;
  files: Record<string, string>;
  absentOptionalFiles?: string[];
}

export interface SaveSearchHit {
  entry: EpisodicEntry;
  score: number;
}

const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const SNAPSHOT_ID_RE = /^snap-[a-z0-9_-]{4,64}$/;
const SAVE_LAYERS: readonly SaveLayer[] = ['L1-self', 'L2-episodic', 'L3-social', 'L4-blackboard'];
const TRACKED_RELATIVE_FILES: readonly string[] = [
  'L1-self/persona.md',
  'L2-episodic/entries.json',
  'L3-social/notes.json',
  'L4-blackboard/events.json',
];
const OPTIONAL_ENTITY_FILES: readonly string[] = [
  'entity.json',
  'entity-baseline.json',
  'entity-pending.json',
  'entity-audit.jsonl',
  'knowledge.json',
  'unresolved-memes.json',
  'knowledge-audit.jsonl',
];

function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertSlotId(slotId: string): string {
  if (typeof slotId !== 'string' || !SLOT_ID_RE.test(slotId)) {
    throw new Error(`Invalid save slot id: ${String(slotId)}`);
  }
  return slotId;
}

function assertSnapshotId(snapshotId: string): string {
  if (typeof snapshotId !== 'string' || !SNAPSHOT_ID_RE.test(snapshotId)) {
    throw new Error(`Invalid snapshot id: ${String(snapshotId)}`);
  }
  return snapshotId;
}

function assertInside(rootDir: string, targetPath: string): void {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Save path escapes root directory');
  }
}

function writeAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { /* best-effort temp cleanup */ }
    throw err;
  }
}

function readJson<T>(filePath: string, fallback: T): T {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw) as T;
}

function tokenize(text: string): string[] {
  const norm = text.toLowerCase().trim();
  const tokens: string[] = [];
  for (const seg of norm.split(/[\s,.;:!?，。；：！？、()（）[\]{}"'“”‘’]+/)) {
    if (!seg) continue;
    tokens.push(seg);
    if (/[\u4e00-\u9fff]/.test(seg) && seg.length >= 2) {
      for (let i = 0; i < seg.length - 1; i += 1) {
        tokens.push(seg.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function computeBm25Score(queryTokens: string[], content: string, avgDocLen: number): number {
  if (!queryTokens.length || !content) return 0;
  const lower = content.toLowerCase();
  const docLen = Math.max(1, lower.length);
  const k1 = 1.2;
  const b = 0.75;
  const normFactor = k1 * (1 - b + b * (docLen / Math.max(1, avgDocLen)));
  let score = 0;
  const seen = new Set<string>();
  for (const tok of queryTokens) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    let tf = 0;
    let idx = lower.indexOf(tok);
    while (idx !== -1) {
      tf += 1;
      idx = lower.indexOf(tok, idx + tok.length);
    }
    if (tf > 0) {
      score += (tf * (k1 + 1)) / (tf + normFactor);
    }
  }
  return score / seen.size;
}

export class TarsSaveBus {
  public readonly savesRoot: string;

  constructor(savesRoot: string) {
    if (typeof savesRoot !== 'string' || !savesRoot.trim()) {
      throw new Error('TarsSaveBus requires a non-empty savesRoot');
    }
    this.savesRoot = path.resolve(savesRoot);
  }

  private slotDir(slotId: string): string {
    const safe = assertSlotId(slotId);
    const dir = path.join(this.savesRoot, safe);
    assertInside(this.savesRoot, dir);
    return dir;
  }

  public hasSlot(slotId: string): boolean {
    try {
      const dir = this.slotDir(slotId);
      const manifestPath = path.join(dir, 'save.manifest.json');
      return fs.existsSync(manifestPath);
    } catch {
      return false;
    }
  }

  public ensureSlot(input: {
    slotId: string;
    agentName: string;
    description?: string;
    personaText?: string;
    memoryEngine?: 'bm25' | 'bm25+onnx';
  }): SaveManifest {
    if (this.hasSlot(input.slotId)) {
      return this.getManifest(input.slotId);
    }
    const dir = this.slotDir(input.slotId);
    const agentName = String(input.agentName || '').trim() || 'AI 伙伴';
    for (const layer of SAVE_LAYERS) {
      fs.mkdirSync(path.join(dir, layer), { recursive: true });
    }
    fs.mkdirSync(path.join(dir, 'quarantine'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'snapshots'), { recursive: true });

    const now = Date.now();
    const personaPath = path.join(dir, 'L1-self/persona.md');
    if (!fs.existsSync(personaPath)) {
      const persona = String(input.personaText || `# ${agentName}\n\n(Write your own character persona here.)\n`).trim() + '\n';
      writeAtomic(personaPath, persona);
    }
    const entriesPath = path.join(dir, 'L2-episodic/entries.json');
    if (!fs.existsSync(entriesPath)) writeAtomic(entriesPath, '[]\n');
    const notesPath = path.join(dir, 'L3-social/notes.json');
    if (!fs.existsSync(notesPath)) writeAtomic(notesPath, '{}\n');
    const eventsPath = path.join(dir, 'L4-blackboard/events.json');
    if (!fs.existsSync(eventsPath)) writeAtomic(eventsPath, '[]\n');
    const qPath = path.join(dir, 'quarantine/queue.json');
    if (!fs.existsSync(qPath)) writeAtomic(qPath, '[]\n');

    const checksums: Record<string, string> = {};
    for (const rel of TRACKED_RELATIVE_FILES) {
      checksums[rel] = sha256(fs.readFileSync(path.join(dir, rel)));
    }
    const manifest: SaveManifest = {
      schema: 'tars-save-v1',
      slotId: input.slotId,
      agentName,
      description: String(input.description || '').trim(),
      memoryEngine: input.memoryEngine === 'bm25+onnx' ? 'bm25+onnx' : 'bm25',
      createdAt: now,
      updatedAt: now,
      checksums,
    };
    writeAtomic(path.join(dir, 'save.manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
  }

  public createSlot(input: {
    slotId: string;
    agentName: string;
    description?: string;
    personaText?: string;
    memoryEngine?: 'bm25' | 'bm25+onnx';
  }): SaveManifest {
    const dir = this.slotDir(input.slotId);
    const manifestPath = path.join(dir, 'save.manifest.json');
    if (fs.existsSync(manifestPath)) {
      throw new Error(`Save slot already exists: ${input.slotId}`);
    }
    const agentName = String(input.agentName || '').trim();
    if (!agentName) throw new Error('agentName is required');

    for (const layer of SAVE_LAYERS) {
      fs.mkdirSync(path.join(dir, layer), { recursive: true });
    }
    fs.mkdirSync(path.join(dir, 'quarantine'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'snapshots'), { recursive: true });

    const now = Date.now();
    const defaultPersona = input.personaText ?? `<!-- tars-persona-template -->\n# ${agentName}\n\n## 身份\n本地优先的 AI 伙伴。\n`;
    writeAtomic(path.join(dir, 'L1-self', 'persona.md'), defaultPersona);
    writeAtomic(path.join(dir, 'L2-episodic', 'entries.json'), '[]\n');
    writeAtomic(path.join(dir, 'L3-social', 'notes.json'), JSON.stringify({ roomImpressions: {}, slang: {} }, null, 2) + '\n');
    writeAtomic(path.join(dir, 'L4-blackboard', 'events.json'), '[]\n');
    writeAtomic(path.join(dir, 'quarantine', 'queue.json'), '[]\n');

    const manifest: SaveManifest = {
      schema: 'tars-save-v1',
      slotId: input.slotId,
      agentName,
      description: String(input.description ?? ''),
      memoryEngine: input.memoryEngine ?? 'bm25',
      createdAt: now,
      updatedAt: now,
      checksums: this.computeChecksums(dir),
    };
    writeAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
  }

  public listSlots(): SaveManifest[] {
    if (!fs.existsSync(this.savesRoot)) return [];
    const results: SaveManifest[] = [];
    for (const ent of fs.readdirSync(this.savesRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !SLOT_ID_RE.test(ent.name)) continue;
      const manifestPath = path.join(this.savesRoot, ent.name, 'save.manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      const manifest = readJson<SaveManifest | null>(manifestPath, null);
      if (manifest?.schema === 'tars-save-v1') results.push(manifest);
    }
    return results.sort((a, b) => a.slotId.localeCompare(b.slotId));
  }

  public getManifest(slotId: string): SaveManifest {
    const manifestPath = path.join(this.slotDir(slotId), 'save.manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Save slot not found: ${slotId}`);
    }
    return readJson<SaveManifest>(manifestPath, null as unknown as SaveManifest);
  }

  private computeChecksums(dir: string): Record<string, string> {
    const checksums: Record<string, string> = {};
    for (const rel of [...TRACKED_RELATIVE_FILES, ...OPTIONAL_ENTITY_FILES]) {
      const full = path.join(dir, rel);
      if (fs.existsSync(full)) {
        checksums[rel] = sha256(fs.readFileSync(full));
      }
    }
    return checksums;
  }

  private isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'EPERM';
    }
  }

  private withSlotLock<T>(slotId: string, fn: () => T): T {
    const dir = this.slotDir(slotId);
    if (!fs.existsSync(path.join(dir, 'save.manifest.json'))) {
      throw new Error(`Save slot not found: ${slotId}`);
    }
    const lockPath = path.join(dir, '.slot.lock');
    const ownerToken = randomUUID();
    const deadline = Date.now() + 5000;
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    let acquired = false;
    while (!acquired) {
      let fd: number | null = null;
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: ownerToken, at: Date.now() }), 'utf8');
        } catch (writeErr) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
          fd = null;
          try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
          throw writeErr;
        }
        try { fs.closeSync(fd); } catch { /* ignore */ }
        fd = null;
        acquired = true;
      } catch (err) {
        if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') throw err;
        // 严禁仅凭锁文件年龄强拆存活进程持有的锁；仅当持有 PID 已确认退出（ESRCH）时才回收。
        try {
          const raw = fs.readFileSync(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as { pid?: unknown };
          const ownerPid = Number(parsed?.pid);
          if (Number.isInteger(ownerPid) && ownerPid > 0 && !this.isPidAlive(ownerPid)) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          // 读取/解析失败时仅在锁文件已不存在或确实过旧且无法读到有效 PID 时保守等待重试。
        }
        if (Date.now() >= deadline) {
          throw new Error(`Save slot lock timeout: ${slotId}`);
        }
        Atomics.wait(sleepBuf, 0, 0, 20);
      }
    }
    try {
      return fn();
    } finally {
      // 仅释放自己拥有的锁，绝不误删其他写入者的锁文件。
      try {
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { token?: unknown };
        if (cur?.token === ownerToken) fs.unlinkSync(lockPath);
      } catch { /* ignore already-removed */ }
    }
  }

  private refreshManifest(slotId: string, opts?: { restoredAt?: number }): void {
    const dir = this.slotDir(slotId);
    const manifest = this.getManifest(slotId);
    manifest.updatedAt = Date.now();
    if (opts?.restoredAt !== undefined) manifest.lastRestoredAt = opts.restoredAt;
    manifest.checksums = this.computeChecksums(dir);
    writeAtomic(path.join(dir, 'save.manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  }

  private rememberUnlocked(slotId: string, input: {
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
  }): EpisodicEntry {
    assertCanWriteScope(input.scope, input.caller);
    const content = String(input.content ?? '').trim();
    if (!content) throw new Error('Memory content cannot be empty');
    const dir = this.slotDir(slotId);
    const filePath = path.join(dir, 'L2-episodic', 'entries.json');
    const entries = readJson<EpisodicEntry[]>(filePath, []);
    const tags = Array.isArray(input.tags) ? input.tags.map((t) => String(t).trim()).filter(Boolean) : [];
    const now = Date.now();
    const entryId = input.id && input.id.trim() ? input.id.trim() : `mem_${randomUUID()}`;
    const resolvedFactKey = resolveEntryFactKey({
      factKey: input.factKey,
      tags,
      content,
    });
    const supersededIds = findSupersededEntryIds(
      {
        id: entryId,
        scope: input.scope,
        content,
        tags,
        factKey: resolvedFactKey,
        supersedeIds: input.supersedeIds,
        autoSupersede: input.autoSupersede,
      },
      entries,
    );
    if (supersededIds.length > 0) {
      const supSet = new Set(supersededIds);
      for (const old of entries) {
        if (supSet.has(old.id) && !old.locked) {
          old.supersededBy = entryId;
          old.supersededAt = now;
        }
      }
    }
    const entry: EpisodicEntry = {
      id: entryId,
      scope: input.scope,
      content,
      tags,
      moodTag: input.moodTag ?? null,
      source: String(input.source ?? 'manual'),
      createdAt: now,
      locked: Boolean(input.locked),
      ...(resolvedFactKey ? { factKey: resolvedFactKey } : {}),
      ...(supersededIds.length > 0 ? { supersedes: supersededIds } : {}),
    };
    const existingIdx = entries.findIndex((e) => e.id === entry.id && e.scope === entry.scope);
    if (existingIdx >= 0) {
      if (entries[existingIdx]!.locked) {
        throw new Error(`Memory entry is locked: ${entry.id}`);
      }
      entries[existingIdx] = entry;
    } else {
      entries.push(entry);
    }
    writeAtomic(filePath, JSON.stringify(entries, null, 2) + '\n');
    this.refreshManifest(slotId);
    return entry;
  }

  public remember(slotId: string, input: {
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
  }): EpisodicEntry {
    return this.withSlotLock(slotId, () => this.rememberUnlocked(slotId, input));
  }

  public search(slotId: string, input: {
    query: string;
    caller: CallerContext;
    topK?: number;
    nowMs?: number;
    useDynamicWeight?: boolean;
    includeSuperseded?: boolean;
    minScore?: number;
  }): SaveSearchHit[] {
    const dir = this.slotDir(slotId);
    const entries = readJson<EpisodicEntry[]>(path.join(dir, 'L2-episodic', 'entries.json'), []);
    const scoped = filterRowsByScope(entries, input.caller);
    const allowed = input.includeSuperseded === true
      ? scoped
      : scoped.filter((e) => !e.supersededBy);
    const rawQuery = String(input.query ?? '').trim();
    const topK = Math.max(1, Math.min(50, Math.floor(input.topK ?? 8)));
    const useDynamic = input.useDynamicWeight !== false;
    const nowMs = input.nowMs ?? Date.now();
    if (!rawQuery) {
      return allowed
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, topK)
        .map((entry) => ({
          entry,
          score: useDynamic ? computeDynamicMemoryFactor(entry, nowMs) : 1,
        }));
    }
    const qTokens = tokenizeDistinctive(rawQuery);
    if (!qTokens.distinctive.length) {
      return [];
    }
    const minScore = typeof input.minScore === 'number' && Number.isFinite(input.minScore)
      ? Math.max(0, input.minScore)
      : 0.18;
    const avgDocLen = allowed.reduce((sum, e) => sum + Array.from(e.content).length, 0) / Math.max(1, allowed.length);
    const scored = allowed
      .map((entry) => {
        const lex = scoreDistinctiveLexical(qTokens, entry.content, entry.tags, avgDocLen);
        if (lex.matchedCount === 0 || lex.calibrated < minScore) {
          return { entry, score: 0 };
        }
        const factor = useDynamic ? computeDynamicMemoryFactor(entry, nowMs) : 1;
        return { entry, score: lex.calibrated * factor };
      })
      .filter((h) => h.score >= minScore)
      .sort((a, b) => b.score - a.score || b.entry.createdAt - a.entry.createdAt);
    return suppressNearDuplicateHits(scored, (h) => h.entry.content, topK);
  }

  /**
   * Explicitly increment citation metadata for recalled entries under slot lock.
   * Keeps pure search() side-effect-free while allowing callers to reinforce useful memories.
   */
  public recordCitation(slotId: string, entryIds: string[], nowMs = Date.now()): number {
    const wanted = new Set(entryIds.map((id) => String(id).trim()).filter(Boolean));
    if (!wanted.size) return 0;
    return this.withSlotLock(slotId, () => {
      const dir = this.slotDir(slotId);
      const l2Path = path.join(dir, 'L2-episodic', 'entries.json');
      const entries = readJson<EpisodicEntry[]>(l2Path, []);
      let updated = 0;
      for (const entry of entries) {
        if (!wanted.has(entry.id)) continue;
        entry.citeCount = Math.max(0, Math.floor(Number(entry.citeCount) || 0)) + 1;
        entry.lastCitedAt = nowMs;
        updated += 1;
      }
      if (updated > 0) {
        writeAtomic(l2Path, JSON.stringify(entries, null, 2) + '\n');
        this.refreshManifest(slotId);
      }
      return updated;
    });
  }

  public quarantineWrite(slotId: string, input: {
    scope: string;
    content: string;
    tags?: string[];
    source?: string;
    reason: string;
  }): QuarantineEntry {
    return this.withSlotLock(slotId, () => {
      const dir = this.slotDir(slotId);
      const qPath = path.join(dir, 'quarantine', 'queue.json');
      const queue = readJson<QuarantineEntry[]>(qPath, []);
      const item: QuarantineEntry = {
        id: `q_${randomUUID()}`,
        scope: input.scope as MemoryScope,
        content: String(input.content ?? '').trim(),
        tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
        source: String(input.source ?? 'unknown'),
        reason: String(input.reason ?? 'quarantined'),
        createdAt: Date.now(),
        status: 'pending',
        resolvedAt: null,
      };
      queue.push(item);
      writeAtomic(qPath, JSON.stringify(queue, null, 2) + '\n');
      return item;
    });
  }

  public listQuarantine(slotId: string, status?: 'pending' | 'approved' | 'rejected'): QuarantineEntry[] {
    const qPath = path.join(this.slotDir(slotId), 'quarantine', 'queue.json');
    const queue = readJson<QuarantineEntry[]>(qPath, []);
    return status ? queue.filter((q) => q.status === status) : queue;
  }

  public resolveQuarantine(slotId: string, id: string, decision: 'approve' | 'reject', caller: CallerContext): QuarantineEntry {
    if (caller.roomType !== 'owner_console' && !(caller.roomType === 'owner_private' && caller.isOwner)) {
      throw new Error('Forbidden: only owner can resolve quarantine items');
    }
    return this.withSlotLock(slotId, () => {
      const dir = this.slotDir(slotId);
      const qPath = path.join(dir, 'quarantine', 'queue.json');
      const queue = readJson<QuarantineEntry[]>(qPath, []);
      const item = queue.find((q) => q.id === id);
      if (!item) throw new Error(`Quarantine item not found: ${id}`);
      if (item.status !== 'pending') throw new Error(`Quarantine item already resolved: ${id}`);
      item.status = decision === 'approve' ? 'approved' : 'rejected';
      item.resolvedAt = Date.now();
      if (decision === 'approve') {
        this.createSnapshotUnlocked(slotId, `pre-quarantine-approve-${item.id}`);
        // 幂等 ID：即使 queue.json 落盘失败后重试，也不会在同一槽位插入两条重复记忆。
        this.rememberUnlocked(slotId, {
          id: `quar_${item.id}`,
          scope: item.scope,
          content: item.content,
          tags: item.tags,
          source: `quarantine:${item.source}`,
          caller,
        });
      }
      writeAtomic(qPath, JSON.stringify(queue, null, 2) + '\n');
      return item;
    });
  }

  private createSnapshotUnlocked(slotId: string, label = 'manual'): SnapshotMeta {
    const dir = this.slotDir(slotId);
    if (!fs.existsSync(path.join(dir, 'save.manifest.json'))) {
      throw new Error(`Save slot not found: ${slotId}`);
    }
    for (const rel of TRACKED_RELATIVE_FILES) {
      if (!fs.existsSync(path.join(dir, rel))) {
        throw new Error(`Snapshot source incomplete: missing ${rel}`);
      }
    }
    const snapshotId = `snap-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const snapDir = path.join(dir, 'snapshots', snapshotId);
    assertInside(path.join(dir, 'snapshots'), snapDir);
    const files: Record<string, string> = {};
    for (const rel of TRACKED_RELATIVE_FILES) {
      const src = path.join(dir, rel);
      const bytes = fs.readFileSync(src);
      const dst = path.join(snapDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, bytes, { mode: 0o600 });
      files[rel] = sha256(bytes);
    }
    const absentOptionalFiles: string[] = [];
    for (const rel of OPTIONAL_ENTITY_FILES) {
      const src = path.join(dir, rel);
      if (!fs.existsSync(src)) {
        absentOptionalFiles.push(rel);
        continue;
      }
      const bytes = fs.readFileSync(src);
      const dst = path.join(snapDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, bytes, { mode: 0o600 });
      files[rel] = sha256(bytes);
    }
    const meta: SnapshotMeta = {
      snapshotId,
      label: String(label || 'manual').slice(0, 120),
      createdAt: Date.now(),
      files,
      absentOptionalFiles,
    };
    writeAtomic(path.join(snapDir, 'snapshot.json'), JSON.stringify(meta, null, 2) + '\n');
    return meta;
  }

  public createSnapshot(slotId: string, label = 'manual'): SnapshotMeta {
    return this.withSlotLock(slotId, () => this.createSnapshotUnlocked(slotId, label));
  }

  public listSnapshots(slotId: string): SnapshotMeta[] {
    const snapsRoot = path.join(this.slotDir(slotId), 'snapshots');
    if (!fs.existsSync(snapsRoot)) return [];
    const list: SnapshotMeta[] = [];
    for (const ent of fs.readdirSync(snapsRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !SNAPSHOT_ID_RE.test(ent.name)) continue;
      const metaPath = path.join(snapsRoot, ent.name, 'snapshot.json');
      if (!fs.existsSync(metaPath)) continue;
      const meta = readJson<SnapshotMeta | null>(metaPath, null);
      if (meta) list.push(meta);
    }
    return list.sort((a, b) => b.createdAt - a.createdAt);
  }

  public restoreSnapshot(slotId: string, snapshotId: string): {
    restoredFiles: string[];
    removedFiles: string[];
    safetySnapshotId: string;
    legacySnapshotMissingAbsentList?: boolean;
  } {
    const safeSnap = assertSnapshotId(snapshotId);
    return this.withSlotLock(slotId, () => {
      const dir = this.slotDir(slotId);
      const snapDir = path.join(dir, 'snapshots', safeSnap);
      assertInside(path.join(dir, 'snapshots'), snapDir);
      const metaPath = path.join(snapDir, 'snapshot.json');
      if (!fs.existsSync(metaPath)) throw new Error(`Snapshot not found: ${safeSnap}`);
      const meta = readJson<SnapshotMeta>(metaPath, null as unknown as SnapshotMeta);

      // 校验必须包含完整追踪层文件，拒绝缺层（例如缺失 L2）的残缺快照。
      for (const requiredRel of TRACKED_RELATIVE_FILES) {
        if (!(requiredRel in (meta.files || {}))) {
          throw new Error(`Snapshot incomplete: missing ${requiredRel}`);
        }
      }

      // Fail-closed integrity verification before mutating live slot files.
      const verifiedBytes = new Map<string, Buffer>();
      for (const [rel, expectedHash] of Object.entries(meta.files)) {
        if (!TRACKED_RELATIVE_FILES.includes(rel) && !OPTIONAL_ENTITY_FILES.includes(rel)) {
          throw new Error(`Unexpected file in snapshot: ${rel}`);
        }
        const src = path.join(snapDir, rel);
        assertInside(snapDir, src);
        const bytes = fs.readFileSync(src);
        if (sha256(bytes) !== expectedHash) {
          throw new Error(`Snapshot checksum mismatch: ${rel}`);
        }
        verifiedBytes.set(rel, bytes);
      }

      const safety = this.createSnapshotUnlocked(slotId, `pre-restore-${safeSnap}`);
      const manifestPath = path.join(dir, 'save.manifest.json');
      const previousManifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath) : null;
      const previousLive = new Map<string, Buffer | null>();
      for (const rel of verifiedBytes.keys()) {
        const dst = path.join(dir, rel);
        assertInside(dir, dst);
        previousLive.set(rel, fs.existsSync(dst) ? fs.readFileSync(dst) : null);
      }

      const hasAbsentList = Array.isArray(meta.absentOptionalFiles);
      const toRemove = hasAbsentList
        ? meta.absentOptionalFiles!.filter((rel) => OPTIONAL_ENTITY_FILES.includes(rel) && !(rel in verifiedBytes))
        : [];
      const removedFiles: string[] = [];
      const previousRemoved = new Map<string, Buffer>();

      const written: string[] = [];
      let manifestTouched = false;
      try {
        for (const [rel, bytes] of verifiedBytes.entries()) {
          const dst = path.join(dir, rel);
          assertInside(dir, dst);
          writeAtomic(dst, bytes.toString('utf8'));
          written.push(rel);
        }
        for (const rel of toRemove) {
          const dst = path.join(dir, rel);
          assertInside(dir, dst);
          if (fs.existsSync(dst)) {
            previousRemoved.set(rel, fs.readFileSync(dst));
            fs.rmSync(dst, { force: true });
            removedFiles.push(rel);
          }
        }
        manifestTouched = true;
        this.refreshManifest(slotId, { restoredAt: Date.now() });
      } catch (err) {
        // 中途失败（含 save.manifest.json 替换失败）时立即补偿回滚已替换/已删除的层与清单。
        for (const rel of written.reverse()) {
          try {
            const dst = path.join(dir, rel);
            const prev = previousLive.get(rel);
            if (prev === null || prev === undefined) {
              if (fs.existsSync(dst)) fs.unlinkSync(dst);
            } else {
              writeAtomic(dst, prev.toString('utf8'));
            }
          } catch { /* best-effort rollback */ }
        }
        for (const [rel, prevBytes] of previousRemoved.entries()) {
          try {
            const dst = path.join(dir, rel);
            writeAtomic(dst, prevBytes.toString('utf8'));
          } catch { /* best-effort rollback */ }
        }
        if (manifestTouched && previousManifest) {
          try { writeAtomic(manifestPath, previousManifest.toString('utf8')); } catch { /* best-effort rollback */ }
        }
        throw err;
      }

      return {
        restoredFiles: [...verifiedBytes.keys()],
        removedFiles,
        safetySnapshotId: safety.snapshotId,
        ...(!hasAbsentList ? { legacySnapshotMissingAbsentList: true } : {}),
      };
    });
  }
}
