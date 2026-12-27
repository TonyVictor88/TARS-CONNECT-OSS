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
      maxTokens: input.thinkMode ? 4096 : (input.withVision ? 512 : 384),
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
      maxTokens: input.thinkMode ? 4096 : (input.withVision ? 1536 : 1024),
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

export type UserInterruptIntent = 'stop' | 'supplement' | 'command';

/**
 * Pure intent classifier distinguishing explicit user stop/interrupt commands
 * from supplemental guidance or encouragement spoken while the agent is acting/speaking.
 */
export function classifyUserInterruptIntent(text: string): UserInterruptIntent {
  const s = String(text || '').trim();
  if (!s) return 'supplement';
  if (
    /^(停|停下|停止|住手|别动|别点了|别点|别说了|闭嘴|打断|取消|算了|先停|等等|stop|cancel|halt)[。！!.,，\s]*$/i.test(s) ||
    /(住手|别动|别点了|停下来|先停一下|打断一下|立刻停|马上停|停止操作)/i.test(s)
  ) {
    return 'stop';
  }
  if (
    /(对对|是的|没错|太棒了|不错|继续|再往|往左|往右|往上|往下|转\s*\d+\s*度|顺时针|逆时针|左上|右上|左下|右下|第[一二三四五1-5]排|第[一二三四五1-5]个|多转|少转|慢点|差不多|好了|可以了|就是那个|对啊|嗯嗯)/i.test(s)
  ) {
    return 'supplement';
  }
  return 'command';
}

export interface HudTaskStep {
  readonly ts: number;
  readonly summary: string;
  readonly ok: boolean;
  readonly changed?: boolean;
}

export interface HudTaskMemory {
  goal: string;
  windowTitle: string;
  startedAt: number;
  updatedAt: number;
  paused: boolean;
  userHints: string[];
  milestones: HudTaskStep[];
}

export function createHudTaskMemory(): HudTaskMemory {
  return {
    goal: '',
    windowTitle: '',
    startedAt: 0,
    updatedAt: 0,
    paused: false,
    userHints: [],
    milestones: [],
  };
}

/**
 * Maintains long-horizon task state across many turns so the agent never loses track
 * of the overarching mission, target app, user hints, or recent executed steps.
 */
export function updateTaskMemoryFromUser(
  mem: HudTaskMemory,
  text: string,
  intentKind: UserInterruptIntent,
  windowTitle?: string,
  nowMs = Date.now(),
): HudTaskMemory {
  const s = String(text || '').trim();
  if (!s) return mem;
  if (windowTitle && windowTitle.trim()) {
    mem.windowTitle = windowTitle.trim().slice(0, 64);
  }
  if (intentKind === 'stop') {
    mem.paused = true;
    mem.updatedAt = nowMs;
    return mem;
  }
  mem.paused = false;
  const stale = mem.updatedAt > 0 && nowMs - mem.updatedAt > 15 * 60 * 1000;
  const explicitNewGoal = /^(帮我|给我|现在|接下来|换一个|换个|打开|启动|去玩|开始玩|去搜|搜索|查一下)/.test(s);
  const isContinuation = intentKind === 'supplement' || /^(继续|再|然后|接着|偏了|歪了|错了|不对|重试|重来|点那|点这|转|按|按住)/.test(s);

  if (!mem.goal || stale || (explicitNewGoal && !isContinuation)) {
    if (stale) {
      mem.userHints = [];
      mem.milestones = [];
    }
    mem.goal = s.slice(0, 120);
    mem.startedAt = mem.startedAt || nowMs;
  } else {
    const cleanHint = s.slice(0, 80);
    if (mem.userHints[mem.userHints.length - 1] !== cleanHint) {
      mem.userHints.push(cleanHint);
      if (mem.userHints.length > 8) mem.userHints.shift();
    }
  }
  mem.updatedAt = nowMs;
  return mem;
}

export function recordTaskMemoryStep(
  mem: HudTaskMemory,
  step: { summary: string; ok: boolean; changed?: boolean; windowTitle?: string; ts?: number },
): HudTaskMemory {
  const summary = String(step.summary || '').trim().slice(0, 96);
  if (!summary) return mem;
  const ts = Number(step.ts) || Date.now();
  if (step.windowTitle && step.windowTitle.trim()) {
    mem.windowTitle = step.windowTitle.trim().slice(0, 64);
  }
  mem.milestones.push({
    ts,
    summary,
    ok: Boolean(step.ok),
    ...(typeof step.changed === 'boolean' ? { changed: step.changed } : {}),
  });
  if (mem.milestones.length > 18) mem.milestones.shift();
  mem.updatedAt = ts;
  return mem;
}

export function formatTaskMemoryForPrompt(mem: HudTaskMemory, nowMs = Date.now()): string {
  if (!mem.goal && mem.milestones.length === 0 && mem.userHints.length === 0) return '';
  if (mem.updatedAt > 0 && nowMs - mem.updatedAt > 20 * 60 * 1000) return '';
  const lines: string[] = ['【长程任务记忆（严禁遗忘当前目标与已做步骤）】'];
  if (mem.goal) {
    lines.push(`- 当前总目标：${mem.goal}${mem.paused ? '（用户曾要求暂停，等指令继续）' : ''}`);
  }
  if (mem.windowTitle) {
    lines.push(`- 当前操作应用/窗口：${mem.windowTitle}`);
  }
  if (mem.userHints.length > 0) {
    lines.push(`- 用户中途补充与约束：${mem.userHints.map((h, i) => `${i + 1})${h}`).join('；')}`);
  }
  if (mem.milestones.length > 0) {
    const recent = mem.milestones.slice(-12);
    const trail = recent.map((m, idx) => {
      const st = !m.ok ? '失败' : m.changed === true ? '画面已变' : m.changed === false ? '画面未动' : '已发';
      return `${idx + 1}.${m.summary}[${st}]`;
    }).join(' → ');
    lines.push(`- 最近操作轨迹（共 ${mem.milestones.length} 步，展示近 ${recent.length} 步）：${trail}`);
    lines.push('- 推进原则：严格延续当前总目标，不要重复已经「画面未动/失败」的相同坐标或相同操作，按当前新画面推进下一阶段。');
  }
  return lines.join('\n');
}
