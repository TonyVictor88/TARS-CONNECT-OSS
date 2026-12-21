/**
 * P3 · 具身感知与执行总线契约（对齐 docs/dsh-embodied-loop-refactor/contracts.json）。
 * 纯逻辑零全局单例，供 plugins/see、plugins/anywhere 及未来物理机器人适配器共用。
 */

export type EmbodimentAdapterKind = 'desktop-game' | 'android-remote' | 'physical-robot';
export type EmbodimentAction = 'start' | 'set_goal' | 'pause' | 'stop' | 'status' | 'trace';
export type PerceptModality = 'text' | 'vision' | 'audio' | 'spatial';
export type PerceptPrivacyScope = 'owner_private' | 'room_public' | 'system_internal';

export interface PerceptEvent {
  id: string;
  ts: number;
  sourceChannel: string;
  modality: PerceptModality;
  privacyScope: PerceptPrivacyScope;
  salience: number;
  summary: string;
  mediaRef?: string;
  roomKey?: string;
}

export interface ActionIntent {
  adapter: EmbodimentAdapterKind;
  action: EmbodimentAction;
  goal?: string;
  emergencyStop?: boolean;
  requestedAt: number;
}

const VALID_ADAPTERS: ReadonlySet<EmbodimentAdapterKind> = new Set([
  'desktop-game',
  'android-remote',
  'physical-robot',
]);

const VALID_ACTIONS: ReadonlySet<EmbodimentAction> = new Set([
  'start',
  'set_goal',
  'pause',
  'stop',
  'status',
  'trace',
]);

const VALID_MODALITIES: ReadonlySet<PerceptModality> = new Set(['text', 'vision', 'audio', 'spatial']);
const VALID_SCOPES: ReadonlySet<PerceptPrivacyScope> = new Set([
  'owner_private',
  'room_public',
  'system_internal',
]);

export const EMERGENCY_STOP_LATENCY_BUDGET_MS = 150;

/** 归一化并校验多模态感知事件（room_public 域自动剥离本地盘符路径）。 */
export function normalizePerceptEvent(raw: Partial<PerceptEvent>): { ok: true; event: PerceptEvent } | { ok: false; error: string } {
  const id = String(raw.id || '').trim();
  const sourceChannel = String(raw.sourceChannel || '').trim();
  const modality = raw.modality as PerceptModality;
  const privacyScope = raw.privacyScope as PerceptPrivacyScope;
  if (!id) return { ok: false, error: 'missing_id' };
  if (!sourceChannel) return { ok: false, error: 'missing_sourceChannel' };
  if (!VALID_MODALITIES.has(modality)) return { ok: false, error: 'invalid_modality' };
  if (!VALID_SCOPES.has(privacyScope)) return { ok: false, error: 'invalid_privacyScope' };

  const ts = Number.isFinite(raw.ts) && Number(raw.ts) > 0 ? Number(raw.ts) : Date.now();
  const salience = Math.max(0, Math.min(1, Number.isFinite(raw.salience) ? Number(raw.salience) : 0.5));
  let summary = String(raw.summary || '').trim().slice(0, 500);
  if (!summary) return { ok: false, error: 'empty_summary' };

  if (privacyScope === 'room_public') {
    summary = summary.replace(/[A-Za-z]:\\[^\s]+/g, '[path]').replace(/\/(?:Users|Volumes|home)\/[^\s]+/g, '[path]');
  }

  const event: PerceptEvent = {
    id,
    ts,
    sourceChannel,
    modality,
    privacyScope,
    salience,
    summary,
    ...(raw.mediaRef ? { mediaRef: String(raw.mediaRef).trim() } : {}),
    ...(raw.roomKey ? { roomKey: String(raw.roomKey).trim() } : {}),
  };
  return { ok: true, event };
}

/** 校验 System-2 下发至 System-1 的具身动作意图，急停始终无条件放行。 */
export function validateActionIntent(
  raw: Partial<ActionIntent>,
  opts: { safetyPaused?: boolean } = {},
): { ok: true; intent: ActionIntent } | { ok: false; error: string } {
  const adapter = raw.adapter as EmbodimentAdapterKind;
  const action = raw.action as EmbodimentAction;
  if (!VALID_ADAPTERS.has(adapter)) return { ok: false, error: 'invalid_adapter' };
  if (!VALID_ACTIONS.has(action)) return { ok: false, error: 'invalid_action' };

  const emergencyStop = Boolean(raw.emergencyStop) || action === 'stop';
  if (opts.safetyPaused && !emergencyStop && action !== 'status' && action !== 'trace') {
    return { ok: false, error: 'blocked_by_safety_pause' };
  }
  if (action === 'set_goal' && !String(raw.goal || '').trim()) {
    return { ok: false, error: 'missing_goal' };
  }

  return {
    ok: true,
    intent: {
      adapter,
      action,
      ...(raw.goal ? { goal: String(raw.goal).trim().slice(0, 400) } : {}),
      emergencyStop,
      requestedAt: Number.isFinite(raw.requestedAt) ? Number(raw.requestedAt) : Date.now(),
    },
  };
}
