// SPDX-License-Identifier: MIT
// Pure System 1 / System 2 brain routing & escalation policy for Live HUD (`plugins/see`).
// Zero I/O, zero global state, fully unit-testable.

export type HudBrainRouteMode = 'auto' | 'local' | 'local-only' | 'cloud';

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
  readonly longHorizon?: boolean;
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
  if (s === 'auto' || s === 'local' || s === 'local-only' || s === 'cloud') return s;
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

  if (input.routeMode === 'local-only') {
    // Strict local-only mode: NEVER append or fall back to online/cloud candidates.
    return [...localPrimary, ...localTiny];
  }

  const forceCloudForHardTask =
    input.routeMode !== 'local' &&
    (input.longHorizon === true || input.thinkMode === true) &&
    onlineList.length > 0;

  if (forceCloudForHardTask) {
    // Hard/long-horizon/game tasks MUST stay on capable cloud multimodal models when available;
    // never silently fall back to small/3-bit local models.
    return [...onlineList];
  }

  const preferCloud =
    input.routeMode === 'cloud' ||
    (input.routeMode === 'auto' && input.dshEffective === 'cloud');

  if (preferCloud) {
    return [...onlineList, ...localPrimary, ...localTiny];
  }
  return [...localPrimary, ...onlineList, ...localTiny];
}

const GAME_TASK_RE = /(monument\s*valley|unity|unreal|steam|game|游戏|关卡|解谜|通关|过关|玩|压力板|机关|转盘|转杆|握把)/i;

/**
 * Identifies long-horizon or interactive game tasks that should never be routed
 * to small quantized local models when a capable cloud multimodal model is configured.
 */
export function isLongHorizonOrGameTask(
  text: string,
  opts: {
    mode: string;
    hasActiveGoal: boolean;
    windowTitle?: string;
    marksCount?: number | null;
    isCorrection?: boolean;
    isMultiStep?: boolean;
  },
): boolean {
  const s = String(text || '').trim();
  if (opts.hasActiveGoal || opts.isCorrection || opts.isMultiStep) return true;
  if (DEEP_PLAN_RE.test(s)) return true;
  if (GAME_TASK_RE.test(opts.windowTitle || '') || GAME_TASK_RE.test(s)) return true;
  if (opts.mode === 'control' && opts.marksCount === 0) return true;
  return false;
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
    /^(停|停下|停止|住手|别动|别点了|别点|别说了|闭嘴|打断|取消|算了|先停|等等|暂停|stop|cancel|halt)[。！!.,，\s]*$/i.test(s) ||
    /(住手|别动|别点了|别点|别操作|不要动|不要点|不要操作|先别动|先别点|先别急|别急着|停掉|全部停|全停|停下来|先停一下|先停吧|停吧|快停|先暂停|暂停一下|暂停|打断一下|立刻停|马上停|停止操作)/i.test(s)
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

const CASUAL_CHITCHAT_RE = /^(你好|您好|嗨|哈喽|早安|早上好|中午好|下午好|晚上好|晚安|在吗|在不在|在嘛|谢谢|多谢|感谢|辛苦了|哈哈+|呵呵+|嘿嘿+|嗯+|哦+|啊+|额+|好吧|行吧|知道了|没事|没关系|拜拜|再见|吃了吗|吃饭了吗|今天天气.{0,6}|天气.{0,6}|挺好的|不错啊|还行吧|hi|hello|hey|ok|okay|thanks|thx|bye)[呀啊呢啦哈嘛哦吧喔~～!！。.,，?？\s]*$/i;
const ACTIONABLE_TASK_RE = /^(帮我|给我|现在|接下来|换一个|换个|打开|启动|关闭|去玩|开始玩|去搜|搜索|查一下|看一下|看看|分析|总结|写|改|修|点|按|拖|转|滚|输入|切换|截图|运行|执行)/;

export function isCasualChitchatUtterance(text: string): boolean {
  const s = String(text || '').trim();
  if (!s) return true;
  if (ACTIONABLE_TASK_RE.test(s) || GAME_TASK_RE.test(s)) return false;
  return CASUAL_CHITCHAT_RE.test(s);
}

export function isActionableTaskUtterance(text: string): boolean {
  const s = String(text || '').trim();
  if (!s || isCasualChitchatUtterance(s)) return false;
  return ACTIONABLE_TASK_RE.test(s) || GAME_TASK_RE.test(s) || DEEP_PLAN_RE.test(s);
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
  const isCasualChitchat = isCasualChitchatUtterance(s);
  const explicitNewGoal = ACTIONABLE_TASK_RE.test(s);
  const isContinuation = intentKind === 'supplement' || /^(继续|再|然后|接着|偏了|歪了|错了|不对|重试|重来|点那|点这|转|按|按住)/.test(s);

  if (stale) {
    mem.goal = '';
    mem.userHints = [];
    mem.milestones = [];
  }
  if (isCasualChitchat) {
    mem.updatedAt = nowMs;
    return mem;
  }
  if ((!mem.goal && isActionableTaskUtterance(s)) || (explicitNewGoal && !isContinuation)) {
    mem.goal = s.slice(0, 120);
    mem.startedAt = mem.startedAt || nowMs;
  } else if (mem.goal) {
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

export type HudLatencyTier = 'instant_shortcut' | 'fast_react' | 'deep_plan';

export interface HudLatencyTierInput {
  readonly mode: 'companion' | 'control' | 'passive';
  readonly isCorrection: boolean;
  readonly isMultiStep: boolean;
  readonly consecutiveNoChange: number;
  readonly shortcutMatched: boolean;
}

export interface HudLatencyTierDecision {
  readonly tier: HudLatencyTier;
  readonly reasoningEffort: 'off' | 'low' | 'high';
  readonly maxTokens: number;
  readonly reason: string;
}

const DEEP_PLAN_RE = /(解谜|怎么过|过关|通关|帮我玩|你来玩|来玩|接着玩|继续玩|压力板|机关|转盘|转杆|握把|怎么走|想想|思考|分析|为什么|总结|规划|写代码|帮我找|多步|步骤|计划|排查)/;

/**
 * Dual-lane latency classifier inspired by FlashCUA:
 *   - instant_shortcut : deterministic local Win32 command (<20ms, zero LLM)
 *   - fast_react       : simple single-step click/scroll/type/chat (low effort, compact output)
 *   - deep_plan        : puzzle/correction/multi-step/stuck retry (high effort, 10K budget)
 */
export function classifyHudLatencyTier(
  text: string,
  opts: HudLatencyTierInput,
): HudLatencyTierDecision {
  if (opts.shortcutMatched) {
    return {
      tier: 'instant_shortcut',
      reasoningEffort: 'off',
      maxTokens: 0,
      reason: 'local_shortcut',
    };
  }
  const s = String(text || '').trim();
  if (opts.consecutiveNoChange >= 2) {
    return {
      tier: 'deep_plan',
      reasoningEffort: 'high',
      maxTokens: 10240,
      reason: 'stuck_retry_escalation',
    };
  }
  if (opts.isCorrection) {
    return {
      tier: 'deep_plan',
      reasoningEffort: 'high',
      maxTokens: 10240,
      reason: 'user_correction',
    };
  }
  if (opts.isMultiStep || DEEP_PLAN_RE.test(s)) {
    return {
      tier: 'deep_plan',
      reasoningEffort: 'high',
      maxTokens: 10240,
      reason: 'complex_or_multistep',
    };
  }
  return {
    tier: 'fast_react',
    reasoningEffort: 'low',
    maxTokens: opts.mode === 'control' ? 420 : 320,
    reason: 'reactive_turn',
  };
}

const READONLY_QA_RE = /(这是什么|那是什么|干嘛的|干什么的|什么意思|帮我看看|上面写的什么|写了啥|报错是什么|什么报错|解释一下|读一下|念一下|看到什么|画面里有什么)/;
const ACTION_VERB_RE = /(帮我点|点一下|点击|双击|右键|拖到|拖动|按住|按下|输入|打字|往下滚|往上滚|转一下|旋转|打开|关掉|关闭|删除|提交|发送|帮我过|继续走)/;

/**
 * Dual-lane Q* detector (QwenDive v0.2): pure screen Q&A can run concurrently on a
 * lock-free read-only lane while the exclusive A* actuator lane continues operating.
 */
export function isReadOnlyQuestion(text: string): boolean {
  const s = String(text || '').trim();
  if (!s) return false;
  if (ACTION_VERB_RE.test(s)) return false;
  return READONLY_QA_RE.test(s);
}

/**
 * FlashCUA behavior prompting: gives the VLM exact elapsed wall-clock time since the
 * previous action plus currently held keys so it waits for OS/game animations instead
 * of panic-retrying.
 */
export function formatElapsedBehaviorHint(
  elapsedMs: number | null,
  heldKeys: ReadonlyArray<string>,
  lastActionSummary?: string,
): string {
  const parts: string[] = [];
  if (elapsedMs !== null && Number.isFinite(elapsedMs) && elapsedMs >= 0) {
    const ms = Math.round(elapsedMs);
    const summaryPart = lastActionSummary ? `（${lastActionSummary.slice(0, 48)}）` : '';
    parts.push(`距上次动作已过 ${ms}ms${summaryPart}。`);
    if (ms < 900) {
      parts.push('若预期动画/界面切换尚未出现且未满 900ms，优先调用 wait 等待而非重复点击。');
    }
  }
  if (Array.isArray(heldKeys) && heldKeys.length > 0) {
    parts.push(`当前按住未释放的键：${heldKeys.join(', ')}（停止或完成后请调 release_all/key_up 释放）。`);
  }
  return parts.join(' ');
}
