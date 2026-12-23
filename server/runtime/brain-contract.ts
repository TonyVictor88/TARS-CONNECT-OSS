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

export interface ContextDeltaInput {
  userText: string;
  memorySnippets?: string[];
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
  if (input.memorySnippets?.length) {
    const clean = input.memorySnippets.map((s) => s.trim()).filter(Boolean);
    if (clean.length) {
      sections.push(`memory:\n${clean.map((s) => `- ${s}`).join('\n')}`);
    }
  }
  if (input.calibrationNote?.trim()) {
    sections.push(`calibration: ${input.calibrationNote.trim()}`);
  }

  if (!sections.length || maxChars === 0) {
    return { userContent: baseUser, hasDelta: false, deltaChars: 0, truncated: false };
  }

  const rawBody = sections.join('\n');
  let body = rawBody;
  let truncated = false;
  const openTag = '\n\n[context_delta]\n';
  const closeTag = '\n[/context_delta]';
  const overhead = openTag.length + closeTag.length;

  if (body.length + overhead > maxChars) {
    const allowed = Math.max(0, maxChars - overhead - 1);
    body = allowed > 0 ? `${body.slice(0, allowed)}…` : '';
    truncated = true;
  }

  if (!body) {
    return { userContent: baseUser, hasDelta: false, deltaChars: 0, truncated: true };
  }

  const block = `${openTag}${body}${closeTag}`;
  return {
    userContent: `${baseUser}${block}`,
    hasDelta: true,
    deltaChars: block.length,
    truncated,
  };
}
