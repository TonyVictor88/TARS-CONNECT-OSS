// SPDX-License-Identifier: MIT
// Pure FlashCUA-style compact action parser & streaming character-by-character `<<type!...>>` extractor.
// Zero I/O, zero global state, fully unit-testable.

export type CompactHudAction =
  | { readonly kind: 'click' | 'dclick' | 'rclick' | 'move'; readonly x: number; readonly y: number }
  | { readonly kind: 'drag'; readonly x: number; readonly y: number; readonly toX: number; readonly toY: number }
  | { readonly kind: 'key'; readonly key: string }
  | { readonly kind: 'hotkey'; readonly combo: string }
  | { readonly kind: 'scroll'; readonly delta: number }
  | { readonly kind: 'click_text'; readonly text: string }
  | { readonly kind: 'type'; readonly text: string; readonly submit?: boolean }
  | { readonly kind: 'wait'; readonly ms: number }
  | { readonly kind: 'escalate'; readonly reason?: string };

const TAG_RE = /<<([a-z_]+)(?:!([^>]*?))?>>/gi;

function clamp01(raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0, Math.min(1, n));
}

export function parseCompactHudActions(raw: string): { cleanText: string; actions: CompactHudAction[] } {
  const src = String(raw || '');
  const actions: CompactHudAction[] = [];

  const cleanText = src
    .replace(TAG_RE, (_m, kindRaw: string, argsRaw: string | undefined) => {
      const kind = String(kindRaw || '').toLowerCase();
      const args = String(argsRaw ?? '').trim();
      if (kind === 'click' || kind === 'dclick' || kind === 'rclick' || kind === 'move') {
        const parts = args.split(',').map((p) => p.trim());
        if (parts.length >= 2) {
          actions.push({ kind, x: clamp01(parts[0]), y: clamp01(parts[1]) });
        }
      } else if (kind === 'drag') {
        const parts = args.split(',').map((p) => p.trim());
        if (parts.length >= 4) {
          actions.push({
            kind: 'drag',
            x: clamp01(parts[0]),
            y: clamp01(parts[1]),
            toX: clamp01(parts[2]),
            toY: clamp01(parts[3]),
          });
        }
      } else if (kind === 'key' && args) {
        actions.push({ kind: 'key', key: args.toLowerCase() });
      } else if (kind === 'hotkey' && args) {
        actions.push({ kind: 'hotkey', combo: args.toLowerCase().replace(/\s+/g, '') });
      } else if (kind === 'scroll') {
        const d = Number(args);
        if (Number.isFinite(d)) {
          actions.push({ kind: 'scroll', delta: Math.max(-1200, Math.min(1200, Math.round(d))) });
        }
      } else if (kind === 'click_text' && args) {
        actions.push({ kind: 'click_text', text: args });
      } else if ((kind === 'type' || kind === 'type_enter') && args) {
        actions.push({ kind: 'type', text: args, ...(kind === 'type_enter' ? { submit: true } : {}) });
      } else if (kind === 'wait') {
        const ms = Number(args);
        if (Number.isFinite(ms)) {
          actions.push({ kind: 'wait', ms: Math.max(50, Math.min(2500, Math.round(ms))) });
        }
      } else if (kind === 'escalate') {
        actions.push({ kind: 'escalate', ...(args ? { reason: args } : {}) });
      }
      return '';
    })
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { cleanText, actions };
}

export interface StreamingTypeStep {
  readonly typeChunks: string[];
  readonly submit: boolean;
  readonly done: boolean;
}

/**
 * Incremental token extractor for `<<type!...>>` and `<<type_enter!...>>`.
 * Emits newly arrived characters immediately as SSE tokens arrive while holding back
 * a trailing `>` so closing `>>` delimiters never get typed.
 */
export function createStreamingTypeExtractor(): {
  feed(delta: string): StreamingTypeStep;
  hasStreamed(): boolean;
} {
  let buf = '';
  let state: 'idle' | 'inside' | 'done' = 'idle';
  let isSubmit = false;
  let streamedAny = false;

  const OPEN_TYPE = '<<type!';
  const OPEN_TYPE_ENTER = '<<type_enter!';

  return {
    hasStreamed(): boolean {
      return streamedAny;
    },
    feed(delta: string): StreamingTypeStep {
      if (state === 'done' || !delta) {
        return { typeChunks: [], submit: false, done: state === 'done' };
      }
      buf += delta;
      const chunks: string[] = [];

      if (state === 'idle') {
        const iEnter = buf.indexOf(OPEN_TYPE_ENTER);
        const iType = buf.indexOf(OPEN_TYPE);
        let startIdx = -1;
        let markerLen = 0;
        if (iEnter >= 0 && (iType < 0 || iEnter < iType)) {
          startIdx = iEnter;
          markerLen = OPEN_TYPE_ENTER.length;
          isSubmit = true;
        } else if (iType >= 0) {
          startIdx = iType;
          markerLen = OPEN_TYPE.length;
          isSubmit = false;
        }
        if (startIdx >= 0) {
          buf = buf.slice(startIdx + markerLen);
          state = 'inside';
        } else {
          // Keep only enough tail to catch a split opener
          if (buf.length > 24) buf = buf.slice(-24);
          return { typeChunks: [], submit: false, done: false };
        }
      }

      if (state === 'inside') {
        const closeIdx = buf.indexOf('>>');
        if (closeIdx >= 0) {
          const finalPart = buf.slice(0, closeIdx);
          if (finalPart) {
            chunks.push(finalPart);
            streamedAny = true;
          }
          buf = '';
          state = 'done';
          return { typeChunks: chunks, submit: isSubmit, done: true };
        }
        // Hold back trailing single '>' in case the next token starts with '>'
        const safeLen = buf.endsWith('>') ? buf.length - 1 : buf.length;
        if (safeLen > 0) {
          const emit = buf.slice(0, safeLen);
          buf = buf.slice(safeLen);
          chunks.push(emit);
          streamedAny = true;
        }
      }

      return { typeChunks: chunks, submit: false, done: false };
    },
  };
}

export interface CompactBatchParseResult {
  actions: Array<Record<string, unknown>>;
  errors: Array<{ index: number; raw: string; reason: string }>;
  truncatedCount: number;
  totalTokens: number;
  mixedSyntax: boolean;
}

/**
 * Detailed compact action batch parser that validates every token and reports
 * invalid items, mixed syntax, and truncation instead of silently dropping steps.
 */
export function parseCompactActionBatchDetailed(compact: string, maxActions = 6): CompactBatchParseResult {
  const src = String(compact || '').trim();
  if (!src) {
    return { actions: [], errors: [], truncatedCount: 0, totalTokens: 0, mixedSyntax: false };
  }
  const cap = Math.max(1, Math.min(12, Math.round(Number(maxActions) || 6)));
  const actions: Array<Record<string, unknown>> = [];
  const errors: Array<{ index: number; raw: string; reason: string }> = [];
  let mixedSyntax = false;

  const rawTokens: Array<{ kind: string; args: string; raw: string }> = [];
  const wrapped = [...src.matchAll(/<<([^>]*)>>/g)];
  if (wrapped.length > 0) {
    const remainder = src.replace(/<<[^>]*>>/g, '').replace(/[\s;]+/g, '');
    if (remainder.length > 0) {
      mixedSyntax = true;
      errors.push({ index: -1, raw: src.replace(/<<[^>]*>>/g, '').trim().slice(0, 60), reason: 'mixed_compact_syntax' });
    }
    for (const m of wrapped) {
      const inner = String(m[1] ?? '').trim();
      const bang = inner.indexOf('!');
      if (bang >= 0) {
        rawTokens.push({
          kind: inner.slice(0, bang).trim().toLowerCase(),
          args: inner.slice(bang + 1).trim(),
          raw: inner,
        });
      } else {
        rawTokens.push({ kind: inner.toLowerCase(), args: '', raw: inner });
      }
    }
  } else {
    for (const part of src.split(/[;\n]+/)) {
      const seg = part.trim();
      if (!seg) continue;
      const bang = seg.indexOf('!');
      if (bang >= 0) {
        rawTokens.push({
          kind: seg.slice(0, bang).trim().toLowerCase(),
          args: seg.slice(bang + 1).trim(),
          raw: seg,
        });
      } else {
        rawTokens.push({ kind: seg.toLowerCase(), args: '', raw: seg });
      }
    }
  }

  const totalTokens = rawTokens.length;
  const truncatedCount = Math.max(0, totalTokens - cap);
  const limit = Math.min(totalTokens, cap);

  for (let i = 0; i < limit; i++) {
    const { kind, args, raw } = rawTokens[i];
    if (!kind) {
      errors.push({ index: i, raw, reason: 'empty_action' });
      continue;
    }
    if (kind === 'click' || kind === 'dclick' || kind === 'rclick' || kind === 'move') {
      const parts = args.split(',');
      const p = parts.map((x) => Number(x.trim()));
      if (parts.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
        actions.push({ kind, x: p[0], y: p[1], ...(parts.length >= 3 ? { label: parts.slice(2).join(',').trim() } : {}) });
      } else {
        errors.push({ index: i, raw, reason: 'invalid_coords' });
      }
    } else if (kind === 'drag') {
      const parts = args.split(',');
      const p = parts.map((x) => Number(x.trim()));
      if (parts.length >= 4 && p.slice(0, 4).every((n) => Number.isFinite(n))) {
        actions.push({ kind: 'drag', x: p[0], y: p[1], toX: p[2], toY: p[3] });
      } else {
        errors.push({ index: i, raw, reason: 'invalid_drag_coords' });
      }
    } else if (kind === 'arc') {
      const parts = args.split(',');
      const p = parts.map((x) => Number(x.trim()));
      if (parts.length >= 5 && p.slice(0, 5).every((n) => Number.isFinite(n))) {
        const rad = p[2] > 1 ? p[2] / 1000 : p[2];
        actions.push({ kind: 'arc', cx: p[0], cy: p[1], radius: rad, startDeg: p[3], sweepDeg: p[4] });
      } else {
        errors.push({ index: i, raw, reason: 'invalid_arc_args' });
      }
    } else if (kind === 'click_text') {
      if (args) actions.push({ kind: 'click_text', text: args });
      else errors.push({ index: i, raw, reason: 'missing_text' });
    } else if (kind === 'key') {
      if (args) actions.push({ kind: 'key', key: args.toLowerCase() });
      else errors.push({ index: i, raw, reason: 'missing_key' });
    } else if (kind === 'hotkey') {
      if (args) actions.push({ kind: 'hotkey', combo: args.toLowerCase().replace(/\s+/g, '') });
      else errors.push({ index: i, raw, reason: 'missing_hotkey' });
    } else if (kind === 'type' || kind === 'type_enter') {
      if (args) actions.push({ kind: 'type', text: args, ...(kind === 'type_enter' ? { submit: true } : {}) });
      else errors.push({ index: i, raw, reason: 'missing_text' });
    } else if (kind === 'scroll') {
      if (!args) {
        errors.push({ index: i, raw, reason: 'invalid_scroll_delta' });
      } else {
        const d = Number(args);
        if (Number.isFinite(d)) actions.push({ kind: 'scroll', delta: Math.max(-1200, Math.min(1200, Math.round(d))) });
        else errors.push({ index: i, raw, reason: 'invalid_scroll_delta' });
      }
    } else if (kind === 'wait') {
      if (!args) {
        errors.push({ index: i, raw, reason: 'invalid_wait_ms' });
      } else {
        const ms = Number(args);
        if (Number.isFinite(ms)) actions.push({ kind: 'wait', ms: Math.max(50, Math.min(2500, Math.round(ms))) });
        else errors.push({ index: i, raw, reason: 'invalid_wait_ms' });
      }
    } else if (kind === 'release_all') {
      actions.push({ kind: 'release_all' });
    } else {
      errors.push({ index: i, raw, reason: 'unknown_action' });
    }
  }
  return { actions, errors, truncatedCount, totalTokens, mixedSyntax };
}

/**
 * Parses compact action batch syntax for `hud_act` to cut JSON tool_call token overhead.
 * Supports either wrapped tags (`<<click!512,340>> <<arc!420,550,80,0,90>> <<wait!200>>`)
 * or bare semicolon-separated commands (`click!512,340; wait!200; key!space`).
 * Raw coordinate numbers are preserved so tool-act's normalizeHudCoord handles [0..1] and [0..1000].
 */
export function parseCompactActionBatch(compact: string, maxActions = 6): Array<Record<string, unknown>> {
  return parseCompactActionBatchDetailed(compact, maxActions).actions;
}
