/**
 * W252-B · SASH 锯齿双时间尺度记忆与 ActionChunk JSON 校验（纯逻辑核，零全局状态）
 */

export const SASH_MAX_EPISODES = 15;
export const SASH_FOLD_TRIGGER_FRAMES = 6;
export const SASH_RETAIN_RECENT_FRAMES = 2;
export const SASH_EPISODE_MAX_CHARS = 80;
export const ACTION_TTL_MIN_MS = 100;
export const ACTION_TTL_MAX_MS = 600;
export const ACTION_MAX_MOUSE_DELTA_PX = 400;

export interface SashFrameEntry {
  seq: number;
  capturedAtMs: number;
  framePath?: string;
  intent?: string;
}

export interface SashEpisodeEntry {
  seq: number;
  summary: string;
  atMs: number;
  frameSpan: [number, number];
}

export interface ActionChunk {
  ttlMs: number;
  mouseMode: 'abs' | 'rel';
  moveTo: { nx: number; ny: number } | null;
  mouseMove: { dx: number; dy: number };
  keysHold: string[];
  keysTap: string[];
  mouseButtons: Array<'LMB' | 'RMB' | 'MMB'>;
  intent: string;
  malformed?: boolean;
}

function clampNum(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  return Math.round(clampNum(v, fallback, min, max));
}

export function validateActionChunkJson(rawInput: string | Record<string, unknown>): ActionChunk {
  let obj: Record<string, unknown> | null = null;
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed);
    const jsonText = fence ? fence[1].trim() : trimmed;
    try {
      const parsed = JSON.parse(jsonText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = null;
    }
  } else if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    obj = rawInput;
  }

  if (!obj) {
    return {
      ttlMs: 300,
      mouseMode: 'rel',
      moveTo: null,
      mouseMove: { dx: 0, dy: 0 },
      keysHold: [],
      keysTap: [],
      mouseButtons: [],
      intent: 'fallback_idle',
      malformed: true,
    };
  }

  const mode = String(obj.mouseMode || 'rel').toLowerCase() === 'abs' ? 'abs' : 'rel';
  const rawMove = obj.mouseMove && typeof obj.mouseMove === 'object' ? (obj.mouseMove as Record<string, unknown>) : {};
  const rawAbs = (obj.moveTo || obj.clickAt) as Record<string, unknown> | undefined;
  const moveTo =
    rawAbs && typeof rawAbs === 'object' && rawAbs.nx !== undefined && rawAbs.ny !== undefined
      ? {
          nx: Number(clampNum(rawAbs.nx, 0.5, 0, 1).toFixed(4)),
          ny: Number(clampNum(rawAbs.ny, 0.5, 0, 1).toFixed(4)),
        }
      : null;

  const keysHold = Array.isArray(obj.keysHold)
    ? obj.keysHold.map((k) => String(k ?? '').trim()).filter(Boolean).slice(0, 8)
    : [];
  const keysTap = Array.isArray(obj.keysTap)
    ? obj.keysTap.map((k) => String(k ?? '').trim()).filter(Boolean).slice(0, 8)
    : [];
  const mouseButtons = Array.isArray(obj.mouseButtons)
    ? obj.mouseButtons
        .map((b) => String(b ?? '').trim().toUpperCase())
        .filter((b): b is 'LMB' | 'RMB' | 'MMB' => b === 'LMB' || b === 'RMB' || b === 'MMB')
        .slice(0, 3)
    : [];

  return {
    ttlMs: clampInt(obj.ttlMs, 400, ACTION_TTL_MIN_MS, ACTION_TTL_MAX_MS),
    mouseMode: mode,
    moveTo,
    mouseMove: {
      dx: clampInt(rawMove.dx, 0, -ACTION_MAX_MOUSE_DELTA_PX, ACTION_MAX_MOUSE_DELTA_PX),
      dy: clampInt(rawMove.dy, 0, -ACTION_MAX_MOUSE_DELTA_PX, ACTION_MAX_MOUSE_DELTA_PX),
    },
    keysHold,
    keysTap,
    mouseButtons,
    intent: String(obj.intent || '').trim().slice(0, 120),
  };
}

export function createSashMemory(opts: {
  maxEpisodes?: number;
  foldTriggerFrames?: number;
  retainRecentFrames?: number;
} = {}) {
  const maxEpisodes = Math.max(1, opts.maxEpisodes ?? SASH_MAX_EPISODES);
  const foldTrigger = Math.max(3, opts.foldTriggerFrames ?? SASH_FOLD_TRIGGER_FRAMES);
  const retainFrames = Math.max(1, Math.min(foldTrigger - 1, opts.retainRecentFrames ?? SASH_RETAIN_RECENT_FRAMES));

  let episodeSeq = 0;
  const episodes: SashEpisodeEntry[] = [];
  let recentFrames: SashFrameEntry[] = [];

  function pushFrame(frame: SashFrameEntry): { needsFold: boolean; foldCandidates: SashFrameEntry[] } {
    recentFrames.push({ ...frame });
    if (recentFrames.length >= foldTrigger) {
      const splitCount = recentFrames.length - retainFrames;
      return {
        needsFold: true,
        foldCandidates: recentFrames.slice(0, splitCount),
      };
    }
    return { needsFold: false, foldCandidates: [] };
  }

  function commitFold(summaryRaw: string, atMs: number = Date.now()): SashEpisodeEntry | null {
    if (recentFrames.length < foldTrigger) return null;
    const splitCount = recentFrames.length - retainFrames;
    const folded = recentFrames.slice(0, splitCount);
    recentFrames = recentFrames.slice(splitCount);

    const summary = String(summaryRaw || '完成一段画面观察与操作')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, SASH_EPISODE_MAX_CHARS);
    episodeSeq += 1;
    const entry: SashEpisodeEntry = {
      seq: episodeSeq,
      summary,
      atMs,
      frameSpan: [folded[0]?.seq ?? 0, folded[folded.length - 1]?.seq ?? 0],
    };
    episodes.push(entry);
    while (episodes.length > maxEpisodes) {
      episodes.shift();
    }
    return entry;
  }

  function buildPromptMessages(staticSystemPrompt: string, userGoal: string) {
    const episodeLines = episodes.length
      ? episodes.map((e) => `- #${e.seq}(帧${e.frameSpan[0]}~${e.frameSpan[1]}): ${e.summary}`).join('\n')
      : '（暂无历史情节）';
    const frameHints = recentFrames
      .map((f) => `帧#${f.seq}${f.intent ? ` [${f.intent}]` : ''}`)
      .join(' -> ');

    return [
      { role: 'system' as const, content: staticSystemPrompt },
      {
        role: 'user' as const,
        content: `[SASH 情节摘要]\n${episodeLines}\n\n[近期动作轨]\n${frameHints || '（首帧）'}\n\n[当前目标]\n${userGoal}`,
      },
    ];
  }

  function snapshot() {
    return {
      recentCount: recentFrames.length,
      foldTrigger,
      retainFrames,
      episodeCount: episodes.length,
      maxEpisodes,
      episodes: episodes.map((e) => ({ ...e })),
      recentFrames: recentFrames.map((f) => ({ ...f })),
    };
  }

  function reset() {
    episodes.length = 0;
    recentFrames = [];
    episodeSeq = 0;
  }

  return {
    pushFrame,
    commitFold,
    buildPromptMessages,
    snapshot,
    reset,
  };
}
