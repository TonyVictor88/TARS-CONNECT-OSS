// SPDX-License-Identifier: MIT
// Quasi-duplex voice pipeline pure core (zero global singletons, zero external deps):
//   - Fast first-chunk sentence splitter for streaming TTS (drops perceived latency vs whole-paragraph synth).
//   - Early-turn decision gate inspired by OpenDive (act now vs keep listening vs revise).
//   - Generation-token interruptible speech queue (mid-sentence user barge-in cancels stale audio cleanly).

/**
 * Split streaming reply text into TTS-ready chunks with a shorter first chunk target
 * so the first spoken phrase starts quickly.
 */
/**
 * Remove unnatural spaces inserted around CJK characters and punctuation
 * (e.g. "看 B 站视频" -> "看B站视频") so TTS reads fluently without choppy pauses.
 */
export function normalizeSpokenSpacing(rawText: string): string {
  return String(rawText ?? '')
    .replace(/\s+/g, ' ')
    .replace(/([\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])\s+([A-Za-z0-9])/g, '$1$2')
    .replace(/([A-Za-z0-9])\s+([\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])/g, '$1$2')
    .replace(/([\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])\s+([\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])/g, '$1$2')
    .replace(/\s+([，。！？；：、,.!?;:])/g, '$1')
    .replace(/([，。！？；：、])\s+/g, '$1')
    .trim();
}

export function splitTtsSentences(rawText, { firstChunkMaxChars = 24, chunkMaxChars = 64 } = {}) {
  const text = normalizeSpokenSpacing(String(rawText ?? ''));
  if (!text) return [];
  const firstCap = Math.max(8, Math.floor(firstChunkMaxChars));
  const restCap = Math.max(firstCap, Math.floor(chunkMaxChars));

  const rawParts = text.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [text];
  const chunks: string[] = [];
  let buf = '';
  for (const rawPart of rawParts) {
    const part = rawPart.trim();
    if (!part) continue;
    const cap = chunks.length === 0 ? firstCap : restCap;
    if (!buf) {
      buf = part;
    } else if (buf.length + part.length <= cap) {
      buf += part;
    } else {
      chunks.push(buf);
      buf = part;
    }
    while (buf.length > (chunks.length === 0 ? firstCap : restCap) * 1.6) {
      const limit = chunks.length === 0 ? firstCap : restCap;
      const commaIdx = Math.max(buf.lastIndexOf('，', limit), buf.lastIndexOf(',', limit), buf.lastIndexOf('、', limit));
      const cut = commaIdx >= Math.floor(limit * 0.4) ? commaIdx + 1 : limit;
      chunks.push(buf.slice(0, cut).trim());
      buf = buf.slice(cut).trim();
    }
  }
  if (buf) chunks.push(buf);
  return chunks.filter(Boolean);
}

export type EarlyTurnDecision =
  | { readonly decision: 'wait_more'; readonly reason: string; readonly backchannelHint?: boolean }
  | { readonly decision: 'act_now'; readonly reason: string; readonly backchannelHint?: boolean }
  | { readonly decision: 'abort_and_revise'; readonly reason: string; readonly backchannelHint?: boolean };

const REVISION_RE = /(?:不对|不是|改成|换成|算了|停一下|等等|先别|cancel|wait|actually|no[, ])/i;
const COMPLETE_PUNCT_RE = /[。！？!?]$/;
const ACTION_START_RE = /^(?:打开|点击|关闭|计算|算一下|帮我|切换|输入|写|查|搜索|open|click|close|calc)/i;
const THINKING_PAUSE_RE = /(?:[…]+|\.{3,}|(?:嗯+|呃+|就是说|我想想|让我想想|然后呢|因为|如果|虽然|但是|不过|所以|比如|首先|第一|\bum+\b|\buh+\b|let\s+me\s+think|because|if|so|well))$/i;

/**
 * Deterministic semantic pre-gate for streaming ASR partial text (zero LLM cost).
 * Lets clear commands start early, mid-sentence corrections abort prior actions immediately,
 * and extends silence hold up to 1350ms when the user is clearly pausing mid-thought.
 */
export function evaluateEarlyTurnDecision(input: {
  partialText: string;
  silenceMs: number;
  hasVisualTarget?: boolean;
  hasActiveAction?: boolean;
}): EarlyTurnDecision {
  const text = String(input.partialText ?? '').trim();
  const silence = Math.max(0, Number(input.silenceMs) || 0);
  if (!text) return { decision: 'wait_more', reason: 'empty_transcript' };
  if (input.hasActiveAction && REVISION_RE.test(text)) {
    return { decision: 'abort_and_revise', reason: 'user_correction_detected' };
  }
  if (COMPLETE_PUNCT_RE.test(text)) {
    return { decision: 'act_now', reason: 'utterance_boundary_reached' };
  }
  // Semantic turn-hold: avoid interrupting thinking pauses / open clauses until 1350ms
  const isThinkingPause = THINKING_PAUSE_RE.test(text);
  if (isThinkingPause && silence < 1350) {
    return {
      decision: 'wait_more',
      reason: 'semantic_thinking_pause',
      ...(silence >= 650 ? { backchannelHint: true } : {}),
    };
  }
  if (silence >= 700) {
    return { decision: 'act_now', reason: 'utterance_boundary_reached' };
  }
  if (ACTION_START_RE.test(text) && text.length >= 5 && silence >= 280 && input.hasVisualTarget) {
    return { decision: 'act_now', reason: 'early_action_prefix_with_target' };
  }
  if (
    text.length >= 4 &&
    silence >= 460 &&
    !/(?:[的了和与跟或把被让给在向往从到这那，、,;；]|那个|这个|一下|帮我)$/.test(text)
  ) {
    return { decision: 'act_now', reason: 'clause_boundary_silence' };
  }
  return { decision: 'wait_more', reason: 'partial_utterance_incomplete' };
}

export interface SpeechChunk {
  readonly id: string;
  readonly generation: number;
  readonly text: string;
  readonly createdAt: number;
}

/**
 * Generation-scoped interruptible speech queue.
 * Calling `interrupt()` bumps the generation, cancels every pending chunk,
 * and returns the dropped texts so callers can rewrite them naturally.
 */
export function createInterruptibleSpeechQueue(now = () => Date.now()) {
  let generation = 0;
  let seq = 0;
  let queue: SpeechChunk[] = [];

  function enqueueText(text: string, opts?: { firstChunkMaxChars?: number; chunkMaxChars?: number }): SpeechChunk[] {
    const parts = splitTtsSentences(text, opts);
    const created: SpeechChunk[] = parts.map((p) => {
      const item: SpeechChunk = { id: `tts-${++seq}`, generation, text: p, createdAt: now() };
      queue.push(item);
      return item;
    });
    return created;
  }

  function next(): SpeechChunk | null {
    while (queue.length > 0) {
      const item = queue.shift()!;
      if (item.generation === generation) return item;
    }
    return null;
  }

  function interrupt(): { generation: number; cancelled: SpeechChunk[] } {
    generation += 1;
    const cancelled = queue;
    queue = [];
    return { generation, cancelled };
  }

  return {
    enqueueText,
    next,
    interrupt,
    getGeneration: () => generation,
    size: () => queue.length,
  };
}
