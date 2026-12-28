// SPDX-License-Identifier: MIT
// Pure immutable frame registry & multi-space coordinate normalization for Live HUD.
// Guarantees every hud_act maps back to the exact OS coordinate space of the screenshot it referenced,
// supporting both normalized [0..1] floats, [0..1000] integer grids (Qwen-VL/UI-TARS/Skydive style),
// and explicit image-space pixel coordinates [0..width, 0..height].

export interface FrameRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export type HudCoordSpace = 'norm' | 'per1000' | 'px';

export interface HudFrameSnapshot {
  readonly frameId: string;
  readonly scope: string;
  readonly rect: FrameRect;
  readonly fullRect: FrameRect;
  readonly vs: FrameRect;
  readonly width: number;
  readonly height: number;
  readonly hwnd: number | null;
  readonly windowTitle: string;
  readonly isRegionZoom: boolean;
  readonly ts: number;
}

export interface HudFrameInput {
  readonly scope: string;
  readonly rect: FrameRect;
  readonly fullRect?: FrameRect | null;
  readonly vs: FrameRect;
  readonly width: number;
  readonly height: number;
  readonly hwnd?: number | null;
  readonly windowTitle?: string;
  readonly isRegionZoom?: boolean;
  readonly ts?: number;
}

export interface HudFrameRegistry {
  register(input: HudFrameInput): HudFrameSnapshot;
  get(frameId: string): HudFrameSnapshot | null;
  latest(): HudFrameSnapshot | null;
  clear(): void;
  size(): number;
}

function freezeRect(r: FrameRect): FrameRect {
  return Object.freeze({
    left: Number(r.left) || 0,
    top: Number(r.top) || 0,
    width: Math.max(0, Number(r.width) || 0),
    height: Math.max(0, Number(r.height) || 0),
  });
}

export function createHudFrameRegistry(maxFrames = 16): HudFrameRegistry {
  const cap = Math.max(2, Math.min(64, Math.round(maxFrames)));
  const frames = new Map<string, HudFrameSnapshot>();
  let seq = 0;

  return {
    register(input: HudFrameInput): HudFrameSnapshot {
      seq += 1;
      const frameId = `f-${seq}`;
      const rect = freezeRect(input.rect);
      const fullRect = input.fullRect && input.fullRect.width > 0 && input.fullRect.height > 0
        ? freezeRect(input.fullRect)
        : rect;
      const snap: HudFrameSnapshot = Object.freeze({
        frameId,
        scope: String(input.scope || 'active'),
        rect,
        fullRect,
        vs: freezeRect(input.vs),
        width: Math.max(1, Math.round(Number(input.width) || rect.width || 1)),
        height: Math.max(1, Math.round(Number(input.height) || rect.height || 1)),
        hwnd: typeof input.hwnd === 'number' && Number.isFinite(input.hwnd) && input.hwnd > 0
          ? Math.round(input.hwnd)
          : null,
        windowTitle: String(input.windowTitle || '').slice(0, 120),
        isRegionZoom: Boolean(input.isRegionZoom),
        ts: Number(input.ts) || Date.now(),
      });
      frames.set(frameId, snap);
      while (frames.size > cap) {
        const oldestKey = frames.keys().next().value;
        if (oldestKey !== undefined) frames.delete(oldestKey);
        else break;
      }
      return snap;
    },

    get(frameId: string): HudFrameSnapshot | null {
      if (!frameId || typeof frameId !== 'string') return null;
      return frames.get(frameId.trim()) ?? null;
    },

    latest(): HudFrameSnapshot | null {
      let last: HudFrameSnapshot | null = null;
      for (const f of frames.values()) {
        if (!f.isRegionZoom) last = f;
      }
      if (last) return last;
      for (const f of frames.values()) last = f;
      return last;
    },

    clear(): void {
      frames.clear();
    },

    size(): number {
      return frames.size;
    },
  };
}

/**
 * Normalizes a single X or Y coordinate into [0..1] relative to the full reference frame.
 * - 'per1000': treats input as [0..1000] integer grid (e.g. 500 -> 0.500)
 * - 'px': treats input as image pixels relative to extentPx
 * - 'norm' (default): treats [0..1] as normalized; auto-converts values in (1, 1000] as per1000
 *   so callers switching between 0.50 and 500 both land accurately without off-screen clamping.
 */
export function normalizeHudCoord(
  raw: unknown,
  coordSpace: HudCoordSpace = 'norm',
  extentPx?: number,
): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  let val: number;
  if (coordSpace === 'per1000') {
    val = n / 1000;
  } else if (coordSpace === 'px' && extentPx && extentPx > 0) {
    val = n / extentPx;
  } else if (n > 1.0 && n <= 1000.0) {
    val = n / 1000;
  } else {
    val = n;
  }
  return Math.max(0, Math.min(1, val));
}

/**
 * Parses a focused Grounding model JSON reply (`{"x":500,"y":565,"confidence":0.9}`) into [0..1] coordinates.
 * Handles fenced markdown blocks and auto-detects [0..1] vs [0..1000] grids.
 */
export function parseGroundingReply(rawText: string): { x: number; y: number; confidence: number; note: string } | null {
  const s = String(rawText || '').trim();
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  const braceMatch = candidate.match(/\{[\s\S]*\}/);
  if (!braceMatch) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(braceMatch[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
  const space: HudCoordSpace =
    parsed.coordSpace === 'norm' || parsed.coordSpace === 'per1000' || parsed.coordSpace === 'px'
      ? parsed.coordSpace
      : 'norm';
  const x = normalizeHudCoord(parsed.x, space);
  const y = normalizeHudCoord(parsed.y, space);
  if (x === null || y === null) return null;
  const confRaw = Number(parsed.confidence);
  const confidence = Number.isFinite(confRaw) ? Math.max(0, Math.min(1, confRaw)) : 0.7;
  const note = typeof parsed.note === 'string' ? parsed.note.trim().slice(0, 80) : '';
  return { x, y, confidence, note };
}
