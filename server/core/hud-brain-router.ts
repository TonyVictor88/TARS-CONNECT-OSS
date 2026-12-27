// SPDX-License-Identifier: MIT
// Pure System 1 / System 2 brain routing & escalation policy for Live HUD (`plugins/see`).
// Zero I/O, zero global state, fully unit-testable.

export type HudBrainRouteMode = 'auto' | 'local' | 'cloud';

export interface HudBrainCandidate {
  readonly lane: 'local-primary' | 'online-multimodal' | 'local-tiny';
  readonly base: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly isCloud: boolean;
  readonly enableThinking: boolean;
  readonly maxTokens: number;
  readonly label: string;
}

export interface HudBrainPlanInput {
  readonly routeMode: HudBrainRouteMode;
  readonly hudMode: 'companion' | 'control' | 'passive';
  readonly withVision: boolean;
  readonly thinkMode: boolean;
  readonly dshEffective?: 'cloud' | 'local' | null;
  readonly primaryBase: string;
  readonly primaryModel: string | null;
  readonly tinyBase: string;
  readonly tinyModel: string | null;
  readonly onlineCandidates: ReadonlyArray<{
    readonly base: string;
    readonly model: string;
    readonly apiKey?: string;
    readonly label: string;
  }>;
}

export function normalizeHudBrainRouteMode(raw: unknown, fallback: HudBrainRouteMode = 'auto'): HudBrainRouteMode {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'auto' || s === 'local' || s === 'cloud') return s;
  return fallback;
}

/**
 * Build ordered brain candidates for System 1 real-time HUD turns:
 *   - 'auto': follows DSH active route (cloud -> online multimodal first; local/offline -> :8080 first)
 *   - 'local': :8080 VLM first, then online multimodal
 *   - 'cloud': online multimodal first, then :8080 VLM
 *   - Hard guard: tiny 4B (:8085) is NEVER allowed in 'control' mode or thinkMode turns.
 */
export function buildHudBrainPlan(input: HudBrainPlanInput): HudBrainCandidate[] {
  const localPrimary: HudBrainCandidate[] = [];
  if (input.primaryModel && input.primaryBase) {
    localPrimary.push({
      lane: 'local-primary',
      base: input.primaryBase,
      model: input.primaryModel,
      isCloud: false,
      enableThinking: input.thinkMode,
      maxTokens: input.thinkMode ? 1024 : (input.withVision ? 260 : 220),
      label: `本地 ${input.primaryModel}`,
    });
  }

  const onlineList: HudBrainCandidate[] = [];
  for (const oc of input.onlineCandidates || []) {
    if (!oc.base || !oc.model) continue;
    onlineList.push({
      lane: 'online-multimodal',
      base: oc.base,
      model: oc.model,
      ...(oc.apiKey ? { apiKey: oc.apiKey } : {}),
      isCloud: true,
      enableThinking: false,
      maxTokens: input.thinkMode ? 1024 : (input.withVision ? 360 : 300),
      label: oc.label || `云端 ${oc.model}`,
    });
  }

  const allowTiny = input.hudMode !== 'control' && !input.thinkMode;
  const localTiny: HudBrainCandidate[] = [];
  if (allowTiny && input.tinyModel && input.tinyBase) {
    localTiny.push({
      lane: 'local-tiny',
      base: input.tinyBase,
      model: input.tinyModel,
      isCloud: false,
      enableThinking: false,
      maxTokens: 220,
      label: `小脑 ${input.tinyModel}`,
    });
  }

  const preferCloud =
    input.routeMode === 'cloud' ||
    (input.routeMode === 'auto' && input.dshEffective === 'cloud');

  if (preferCloud) {
    return [...onlineList, ...localPrimary, ...localTiny];
  }
  return [...localPrimary, ...onlineList, ...localTiny];
}

/**
 * Deterministic System 1 -> System 2 (DSH full harness) escalation detector:
 * catches requests that require DSH MCP tools, QQ messaging, deep memory/knowledge lookup,
 * or code/file/system engineering so System 1 can speak an instant bridge line and delegate.
 */
export function shouldAutoEscalateToSystem2(text: string): { escalate: boolean; reason: string } {
  const s = String(text || '').trim();
  if (!s) return { escalate: false, reason: '' };
  if (/(发\s*qq|qq\s*群|群里|私聊|回一下.*消息|看看.*群消息|帮我发给)/i.test(s)) {
    return { escalate: true, reason: 'qq_messaging' };
  }
  if (/(查一下.*记忆|翻一下.*记忆|之前.*说过|上次.*聊|知识库|图书馆|查余额|deepseek\s*余额)/i.test(s)) {
    return { escalate: true, reason: 'deep_memory_or_tools' };
  }
  if (/(改代码|写个脚本|修一下.*bug|跑一下测试|部署|提交\s*git|拉取仓库)/i.test(s)) {
    return { escalate: true, reason: 'engineering_workflow' };
  }
  return { escalate: false, reason: '' };
}
