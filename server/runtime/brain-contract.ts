// SPDX-License-Identifier: MIT
// Unified IBrainRuntime contract (Capability Tiers 1-3) and KV-Cache-safe ContextDeltaAssembler.
// Invariant: static systemPrompt is NEVER mutated; all dynamic state appends to the user tail.

export type BrainTier = 1 | 2 | 3;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface BrainCapabilities {
  tier: BrainTier;
  streaming: boolean;
  mcpTools: boolean;
  multimodalImage: boolean;
  kvPrefixSlotControl: boolean;
}

export interface BrainTurnRequest {
  systemPrompt: string;
  history: ChatMessage[];
  userText: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface BrainTurnResponse {
  ok: boolean;
  text: string;
  model: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
  };
  error?: string;
}

export interface IBrainRuntime {
  readonly id: string;
  readonly label: string;
  readonly capabilities: BrainCapabilities;
  health(): Promise<{ ok: boolean; detail: string }>;
  generate(req: BrainTurnRequest): Promise<BrainTurnResponse>;
}

export interface BrainProviderMeta {
  id: string;
  label: string;
  description?: string;
  tier: BrainTier;
  capabilities: BrainCapabilities;
  pluginId: string | null;
}

export interface BrainProviderFactory {
  id: string;
  label: string;
  description?: string;
  tier: BrainTier;
  capabilities: BrainCapabilities;
  pluginId?: string | null;
  create(config?: Record<string, unknown>): IBrainRuntime;
}

export interface BrainSelection {
  brainId?: string;
  model?: string;
  config?: Record<string, unknown>;
}

export interface IBrainRegistry {
  register(factory: BrainProviderFactory): () => void;
  unregister(id: string): boolean;
  unregisterByPlugin(pluginId: string): number;
  list(): BrainProviderMeta[];
  get(id: string): BrainProviderMeta | null;
  resolve(selection?: BrainSelection): IBrainRuntime;
  health(id: string, config?: Record<string, unknown>): Promise<{ ok: boolean; id: string; detail: string }>;
  dispatch(req: BrainTurnRequest, selection?: BrainSelection): Promise<BrainTurnResponse>;
}

export interface ContextDeltaMemoryItem {
  id: string;
  content: string;
}

export interface ContextDeltaInput {
  userText: string;
  memorySnippets?: string[];
  /** Optional ID-tracked memory items; enables exact includedMemoryIds reporting. */
  memoryItems?: ContextDeltaMemoryItem[];
  worldDelta?: string;
  moodSummary?: string;
  calibrationNote?: string;
  maxDeltaChars?: number;
}

export interface AssembledUserPayload {
  /** Final user message content with bounded delta appended at the tail. */
  userContent: string;
  /** True if any dynamic delta was appended after userText. */
  hasDelta: boolean;
  /** Number of characters occupied by the appended delta block. */
  deltaChars: number;
  /** True if delta content was truncated to fit maxDeltaChars. */
  truncated: boolean;
  /** IDs of memoryItems that were included in full in the assembled payload. */
  includedMemoryIds: string[];
  /** IDs of memoryItems that were partially kept due to maxDeltaChars truncation. */
  truncatedMemoryIds: string[];
}

const DEFAULT_MAX_DELTA_CHARS = 2400;

/**
 * Pure KV-Prefix-Cache-safe assembler.
 * Keeps systemPrompt static and puts all dynamic memory/mood/world updates inside a bounded
 * tail block appended to the latest user turn.
 */
export function assembleUserWithDelta(input: ContextDeltaInput): AssembledUserPayload {
  const baseUser = String(input.userText ?? '');
  const maxChars = Math.max(0, Math.floor(input.maxDeltaChars ?? DEFAULT_MAX_DELTA_CHARS));
  const sections: string[] = [];

  if (input.moodSummary?.trim()) {
    sections.push(`mood: ${input.moodSummary.trim()}`);
  }
  if (input.worldDelta?.trim()) {
    sections.push(`world: ${input.worldDelta.trim()}`);
  }
  const trackedMemories: Array<{ id: string | null; line: string }> = [];
  if (input.memoryItems?.length) {
    for (const item of input.memoryItems) {
      const content = String(item?.content ?? '').trim();
      if (!content) continue;
      trackedMemories.push({ id: item.id ? String(item.id) : null, line: `- ${content}` });
    }
  } else if (input.memorySnippets?.length) {
    for (const s of input.memorySnippets) {
      const content = String(s ?? '').trim();
      if (!content) continue;
      trackedMemories.push({ id: null, line: `- ${content}` });
    }
  }
  const memoryHeader = 'memory:\n';
  let memoryStartInRaw = -1;
  const memoryLineSpans: Array<{ id: string | null; start: number; end: number }> = [];
  if (trackedMemories.length) {
    const prefixBeforeMemory = sections.length ? `${sections.join('\n')}\n` : '';
    memoryStartInRaw = prefixBeforeMemory.length + memoryHeader.length;
    let cursor = memoryStartInRaw;
    const lines: string[] = [];
    for (let i = 0; i < trackedMemories.length; i += 1) {
      const entry = trackedMemories[i];
      const start = cursor;
      const end = start + entry.line.length;
      memoryLineSpans.push({ id: entry.id, start, end });
      lines.push(entry.line);
      cursor = end + (i < trackedMemories.length - 1 ? 1 : 0);
    }
    sections.push(`${memoryHeader}${lines.join('\n')}`);
  }
  if (input.calibrationNote?.trim()) {
    sections.push(`calibration: ${input.calibrationNote.trim()}`);
  }

  if (!sections.length || maxChars === 0) {
    return {
      userContent: baseUser,
      hasDelta: false,
      deltaChars: 0,
      truncated: false,
      includedMemoryIds: [],
      truncatedMemoryIds: [],
    };
  }

  const rawBody = sections.join('\n');
  let body = rawBody;
  let truncated = false;
  let keptLen = rawBody.length;
  const openTag = '\n\n[context_delta]\n';
  const closeTag = '\n[/context_delta]';
  const overhead = openTag.length + closeTag.length;

  if (body.length + overhead > maxChars) {
    const allowed = Math.max(0, maxChars - overhead - 1);
    body = allowed > 0 ? `${body.slice(0, allowed)}…` : '';
    keptLen = allowed;
    truncated = true;
  }

  if (!body) {
    return {
      userContent: baseUser,
      hasDelta: false,
      deltaChars: 0,
      truncated: true,
      includedMemoryIds: [],
      truncatedMemoryIds: [],
    };
  }

  const includedMemoryIds: string[] = [];
  const truncatedMemoryIds: string[] = [];
  for (const span of memoryLineSpans) {
    if (!span.id) continue;
    if (keptLen >= span.end) includedMemoryIds.push(span.id);
    else if (keptLen > span.start) truncatedMemoryIds.push(span.id);
  }

  const block = `${openTag}${body}${closeTag}`;
  return {
    userContent: `${baseUser}${block}`,
    hasDelta: true,
    deltaChars: block.length,
    truncated,
    includedMemoryIds,
    truncatedMemoryIds,
  };
}
