// SPDX-License-Identifier: MIT
// Pure Avatar State Broadcast Protocol (VMC / Live2D / VRM / VTube Studio ready).
// Maps TARS HUD state (speaking/listening/thinking/cursor/mood) into normalized avatar parameters
// without embedding any heavy 2D/3D renderer inside TARS core.

export type AvatarExpression = 'neutral' | 'listening' | 'thinking' | 'happy' | 'focused' | 'alert';
export type AvatarMotion = 'idle' | 'nod' | 'speak' | 'work';

export interface HudSnapshotForAvatar {
  readonly mode?: string;
  readonly speaking?: boolean;
  readonly listening?: boolean;
  readonly thinking?: boolean;
  readonly alert?: boolean;
  readonly speechText?: string;
  readonly cursorX?: number; // normalized [0..1]
  readonly cursorY?: number; // normalized [0..1]
  readonly mood?: string;
  readonly ts?: number;
}

export interface AvatarStateFrame {
  readonly schema: 'tars-avatar-v1';
  readonly ts: number;
  readonly expression: AvatarExpression;
  readonly motion: AvatarMotion;
  readonly mouthOpen: number; // [0..1]
  readonly eyeLookX: number; // [-1..1]
  readonly eyeLookY: number; // [-1..1]
  readonly blinkHint: number; // [0..1]
  readonly caption: string;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function resolveExpression(hud: HudSnapshotForAvatar): AvatarExpression {
  if (hud.alert) return 'alert';
  if (hud.thinking) return 'thinking';
  if (hud.listening) return 'listening';
  if (hud.mode === 'control') return 'focused';
  const mood = String(hud.mood ?? '').toLowerCase();
  if (mood.includes('happy') || mood.includes('开心') || mood.includes('joy')) return 'happy';
  if (mood.includes('alert') || mood.includes('warn') || mood.includes('err')) return 'alert';
  return 'neutral';
}

function resolveMotion(hud: HudSnapshotForAvatar): AvatarMotion {
  if (hud.speaking) return 'speak';
  if (hud.listening) return 'nod';
  if (hud.mode === 'control' || hud.thinking) return 'work';
  return 'idle';
}

/**
 * Deterministic vowel/syllable mouth envelope in [0..1] for lip-sync consumers.
 */
export function computeMouthEnvelope(speaking: boolean, speechText: string, ts: number): number {
  if (!speaking) return 0;
  const text = String(speechText ?? '').trim();
  if (!text) return 0;
  // ~7 Hz syllable cadence modulated by character code rhythm
  const phase = (ts % 10_000) / 1000;
  const charIdx = Math.floor(phase * 6) % text.length;
  const ch = text[charIdx] ?? '';
  if (/[\s,，。.!！?？;；、]/.test(ch)) return 0.08;
  const wave = 0.5 + 0.45 * Math.sin(phase * Math.PI * 6.5);
  const openBonus = /[aAoOeE啊哦喔呀哈]/u.test(ch) ? 0.15 : 0;
  return Number(clamp(wave + openBonus, 0.12, 1).toFixed(3));
}

export function buildAvatarFrame(hud: HudSnapshotForAvatar): AvatarStateFrame {
  const ts = Number.isFinite(Number(hud.ts)) ? Number(hud.ts) : Date.now();
  const speaking = hud.speaking === true;
  const caption = String(hud.speechText ?? '').trim().slice(0, 240);
  const cx = typeof hud.cursorX === 'number' && Number.isFinite(hud.cursorX) ? hud.cursorX : 0.5;
  const cy = typeof hud.cursorY === 'number' && Number.isFinite(hud.cursorY) ? hud.cursorY : 0.5;
  const eyeLookX = Number(clamp((cx - 0.5) * 2, -1, 1).toFixed(3));
  const eyeLookY = Number(clamp((cy - 0.5) * 2, -1, 1).toFixed(3));
  // Subtle natural blink window every ~4.2s
  const blinkPhase = (ts % 4200);
  const blinkHint = blinkPhase < 140 ? Number(Math.sin((blinkPhase / 140) * Math.PI).toFixed(3)) : 0;

  return {
    schema: 'tars-avatar-v1',
    ts,
    expression: resolveExpression(hud),
    motion: resolveMotion(hud),
    mouthOpen: computeMouthEnvelope(speaking, caption, ts),
    eyeLookX,
    eyeLookY,
    blinkHint,
    caption,
  };
}
