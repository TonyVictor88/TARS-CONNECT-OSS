import { createHash } from 'node:crypto';

export const CAPSULE_BUDGETS = Object.freeze({
  staticPrefixMaxTokens: 550,
  dynamicTailMaxTokens: 950,
  totalMaxTokens: 1500,
  preJudgeMaxTokens: 160,
  sparkReflectionMaxTokens: 320,
  minSparkConfidence: 0.65,
});

export const CONVERSATION_STATES = Object.freeze([
  'ongoing',
  'user_stepped_away',
  'ended_naturally',
  'resting',
]);

export const SPARK_VERDICTS = Object.freeze([
  'stay_quiet',
  'wake_chat',
  'wake_explore_or_plan',
  'update_state',
]);

export const SPARK_ACTION_KINDS = Object.freeze([
  'none',
  'chat',
  'explore',
  'plan',
]);

const CLOSED_THINK_RE = /<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?\s*>/gi;
const OPEN_THINK_RE = /<think(?:ing)?\b[^>]*>[\s\S]*$/gi;
const JSON_FENCE_RE = /```[ \t]*(?:json|js|javascript)?[ \t]*\r?\n?([\s\S]*?)```/gi;

/** 保守且确定性的 token 估算（中文约 1.35 tok/字，ASCII 约 0.35 tok/字符）。 */
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.35 + other * 0.35);
}

function normalizeStableText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
}

function truncateToTokenBudget(text, maxTokens) {
  const s = normalizeStableText(text);
  if (!s || maxTokens <= 0) return '';
  if (estimateTokens(s) <= maxTokens) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(s.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, Math.max(0, lo)).trimEnd();
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

const FIXED_VIVIAN_SUBCONSCIOUS_HEADER = [
  '我是角色本人的潜意识与直觉，不是旁观的第三人称监控器。',
  '边界与铁律：',
  '1. 我只读取共享记事、短期状态与最近对话，用来形成第一人称直觉与轻微念头。',
  '2. 我绝不篡改长期记忆或日记，绝不越权直接发送 QQ 消息，绝不亲自抓网页或刷 B 站。',
  '3. 真正开口聊天、刷 B 站、联网查资料或整理计划，一律交由主脑接手完成。',
  '4. 所有输出必须是严格合法的单个 JSON 对象，不加 Markdown 围栏与额外解释。',
].join('\n');

/**
 * 构建 KV Cache 友好的静态 system 前缀（字节高度稳定，上限 550 tok）。
 */
export function buildStaticPersonaPrefix({ personaCoreDigest = '', pinnedSelfMemory = '', entityName = '' } = {}) {
  const cleanName = String(entityName ?? '').trim().slice(0, 32);
  const header = cleanName
    ? FIXED_VIVIAN_SUBCONSCIOUS_HEADER.replace('角色本人', cleanName)
    : FIXED_VIVIAN_SUBCONSCIOUS_HEADER;
  const sections = [header];
  const core = normalizeStableText(personaCoreDigest);
  const pinned = normalizeStableText(pinnedSelfMemory);

  const headerTokens = estimateTokens(header);
  let remaining = Math.max(0, CAPSULE_BUDGETS.staticPrefixMaxTokens - headerTokens - 12);

  if (core && remaining > 24) {
    const coreBudget = pinned ? Math.floor(remaining * 0.55) : remaining;
    const clippedCore = truncateToTokenBudget(core, coreBudget);
    if (clippedCore) {
      const block = `[核心人格摘要]\n${clippedCore}`;
      sections.push(block);
      remaining = Math.max(0, remaining - estimateTokens(block) - 2);
    }
  }

  if (pinned && remaining > 24) {
    const clippedPinned = truncateToTokenBudget(pinned, remaining);
    if (clippedPinned) {
      sections.push(`[置顶自我记忆]\n${clippedPinned}`);
    }
  }

  const prefix = truncateToTokenBudget(sections.join('\n\n'), CAPSULE_BUDGETS.staticPrefixMaxTokens);
  return {
    systemPrefix: prefix,
    prefixTokens: estimateTokens(prefix),
    prefixHash: sha256Hex(prefix),
  };
}

function formatRecentTurns(recentTurns, limit = 8, entityName = '') {
  if (!Array.isArray(recentTurns) || recentTurns.length === 0) return '(无近期对话)';
  const selfLabel = String(entityName ?? '').trim() ? `我(${String(entityName).trim()})` : '我自己';
  return recentTurns
    .slice(-limit)
    .map((t) => {
      if (!t || typeof t !== 'object') return '';
      const role = t.role === 'human' || t.role === 'user' ? '主人' : selfLabel;
      const text = normalizeStableText(t.text ?? t.content ?? '').replace(/\n+/g, ' ').slice(0, 140);
      return text ? `- ${role}：${text}` : '';
    })
    .filter(Boolean)
    .join('\n') || '(无近期对话)';
}

function formatMemoryCards(memoryCards, limit = 5) {
  if (!Array.isArray(memoryCards) || memoryCards.length === 0) return '';
  const lines = memoryCards
    .slice(0, limit)
    .map((c) => {
      if (typeof c === 'string') return `- ${normalizeStableText(c).slice(0, 100)}`;
      if (!c || typeof c !== 'object') return '';
      const title = normalizeStableText(c.title ?? c.topic ?? c.key ?? '').slice(0, 40);
      const summary = normalizeStableText(c.summary ?? c.content ?? c.text ?? '').slice(0, 100);
      if (title && summary) return `- ${title}：${summary}`;
      return summary ? `- ${summary}` : (title ? `- ${title}` : '');
    })
    .filter(Boolean);
  return lines.join('\n');
}

function formatInnerState(innerState) {
  if (!innerState || typeof innerState !== 'object') return '';
  const parts = [];
  if (innerState.mood) parts.push(`情绪=${normalizeStableText(innerState.mood).slice(0, 32)}`);
  if (Number.isFinite(Number(innerState.energy))) parts.push(`精力=${Number(innerState.energy)}`);
  if (Number.isFinite(Number(innerState.socialBattery))) parts.push(`社交电量=${Number(innerState.socialBattery)}`);
  if (innerState.focus) parts.push(`关注点=${normalizeStableText(innerState.focus).slice(0, 48)}`);
  if (innerState.note) parts.push(`自述=${normalizeStableText(innerState.note).slice(0, 80)}`);
  return parts.join('，');
}

function formatSparkFeedback(lastSparkFeedback) {
  if (!lastSparkFeedback || typeof lastSparkFeedback !== 'object') return '';
  const decision = normalizeStableText(lastSparkFeedback.decision || '');
  const themeKey = normalizeStableText(lastSparkFeedback.themeKey || '');
  const reason = normalizeStableText(lastSparkFeedback.reason || '').slice(0, 60);
  if (!decision && !themeKey) return '';
  return `上次念头回执：decision=${decision || 'unknown'}${themeKey ? `，theme=${themeKey}` : ''}${reason ? `（${reason}）` : ''}`;
}

/**
 * 构建动态 user 尾段（上限 950 tok）。
 */
export function buildDynamicContinuityTail({
  memoryCards = [],
  innerState = null,
  recentTurns = [],
  lastSparkFeedback = null,
  awarenessGear = 'ambient',
  sleepPhase = 'awake',
  dayPhase = '白天',
  now = Date.now(),
} = {}) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const iso = new Date(ts).toISOString();
  const blocks = [
    `[此刻情境]\n时间=${iso}｜昼夜=${normalizeStableText(dayPhase) || '白天'}｜清醒态=${normalizeStableText(sleepPhase) || 'awake'}｜档位=${normalizeStableText(awarenessGear) || 'ambient'}`,
  ];

  const innerText = formatInnerState(innerState);
  if (innerText) blocks.push(`[内在状态]\n${innerText}`);

  const feedbackText = formatSparkFeedback(lastSparkFeedback);
  if (feedbackText) blocks.push(`[主脑回执]\n${feedbackText}`);

  const cardsText = formatMemoryCards(memoryCards);
  if (cardsText) blocks.push(`[共享记忆卡（只读）]\n${cardsText}`);

  blocks.push(`[近期对话]\n${formatRecentTurns(recentTurns)}`);

  const tail = truncateToTokenBudget(blocks.join('\n\n'), CAPSULE_BUDGETS.dynamicTailMaxTokens);
  return {
    userTail: tail,
    tailTokens: estimateTokens(tail),
  };
}

/**
 * 组装完整连续性胶囊（systemPrefix <= 550 tok，userTail <= 950 tok，总计 <= 1500 tok）。
 */
export function buildContinuityCapsule(input = {}) {
  const { systemPrefix, prefixTokens, prefixHash } = buildStaticPersonaPrefix({
    personaCoreDigest: input.personaCoreDigest,
    pinnedSelfMemory: input.pinnedSelfMemory,
  });

  const maxTailForTotal = Math.max(
    64,
    Math.min(CAPSULE_BUDGETS.dynamicTailMaxTokens, CAPSULE_BUDGETS.totalMaxTokens - prefixTokens),
  );
  const rawTail = buildDynamicContinuityTail({
    memoryCards: input.memoryCards,
    innerState: input.innerState,
    recentTurns: input.recentTurns,
    lastSparkFeedback: input.lastSparkFeedback,
    awarenessGear: input.awarenessGear,
    sleepPhase: input.sleepPhase,
    dayPhase: input.dayPhase,
    now: input.now,
  });
  const userTail = truncateToTokenBudget(rawTail.userTail, maxTailForTotal);
  const tailTokens = estimateTokens(userTail);

  return {
    systemPrefix,
    userTail,
    prefixTokens,
    tailTokens,
    estimatedTokens: prefixTokens + tailTokens,
    prefixHash,
  };
}

/**
 * Stage 3 L1 语义门控提示词（配合 enable_thinking: false, max_tokens: 160）。
 */
export function buildPreJudgePrompt(capsule, recentTurns = []) {
  const sys = String(capsule?.systemPrefix || buildStaticPersonaPrefix().systemPrefix);
  const tail = String(capsule?.userTail || '');
  const extraTurns = Array.isArray(recentTurns) && recentTurns.length > 0
    ? `\n\n[补充最近几句]\n${formatRecentTurns(recentTurns, 6)}`
    : '';

  const user = [
    tail + extraTurns,
    '',
    '[Stage 3 · 轻量语义门控]',
    '请仅根据对话语意与情境，快速判断此刻对话处于什么状态，以及是否值得进入深度微思考。',
    '要求：',
    '1. graceMinutes 请结合对方语意自行合理估算（例如短暂走开、去吃饭、去睡觉等），不要硬套固定分钟数；正在热聊填 0。',
    '2. 若对方明确表达离开/忙碌/休息或话题自然收尾，worthThinking 必须为 false。',
    '3. 仅输出严格 JSON：',
    '{"conversationState":"ongoing|user_stepped_away|ended_naturally|resting","graceMinutes":0,"worthThinking":false,"reason":"不超过30字"}',
  ].join('\n');

  return {
    messages: [
      { role: 'system', content: sys },
      { role: 'user', content: user },
    ],
    maxTokens: CAPSULE_BUDGETS.preJudgeMaxTokens,
    enableThinking: false,
  };
}

/**
 * Stage 4 第一人称深度微思考提示词。
 */
export function buildSparkReflectionPrompt(capsule, context = {}) {
  const sys = String(capsule?.systemPrefix || buildStaticPersonaPrefix().systemPrefix);
  const tail = String(capsule?.userTail || '');
  const triggerReason = normalizeStableText(context?.triggerReason || context?.triggerKind || 'ambient_check');
  const preJudgeReason = normalizeStableText(context?.preJudge?.reason || '');
  const focusHint = normalizeStableText(context?.focusHint || '');

  const extraLines = [`触发线索：${triggerReason}`];
  if (preJudgeReason) extraLines.push(`L1 门控判断：${preJudgeReason}`);
  if (focusHint) extraLines.push(`观察焦点：${focusHint}`);

  const user = [
    tail,
    '',
    `[Stage 4 · 第一人称微思考]\n${extraLines.join('\n')}`,
    '请以 VIVIAN 自己的第一人称潜意识视角，决定此刻是安静待着、轻声续聊、去 B 站/联网/计划里探索一个线索，还是仅更新内在状态。',
    '铁律：不要替主脑写具体 QQ 台词；没有把握时宁可 stay_quiet 且给低置信度；严禁亲自抓网页或写长期记忆。',
    '仅输出严格 JSON：',
    '{"verdict":"stay_quiet|wake_chat|wake_explore_or_plan|update_state","confidence":0.0,"conversationState":"ongoing|user_stepped_away|ended_naturally|resting","graceMinutes":0,"moodShift":"","sparkSummary":"","themeKey":"","continuityRef":"","suggestedAction":{"kind":"none|chat|explore|plan","topic":"","why":""}}',
  ].join('\n');

  return {
    messages: [
      { role: 'system', content: sys },
      { role: 'user', content: user },
    ],
    maxTokens: CAPSULE_BUDGETS.sparkReflectionMaxTokens,
  };
}

function extractFirstJsonObject(raw) {
  const text = String(raw ?? '')
    .replace(/\uFEFF/g, '')
    .replace(CLOSED_THINK_RE, '')
    .replace(OPEN_THINK_RE, '')
    .trim();
  if (!text) return null;

  const candidates = [text, text.replace(JSON_FENCE_RE, '$1')];
  for (const m of text.matchAll(JSON_FENCE_RE)) {
    if (m[1]) candidates.push(m[1]);
  }

  for (const cand of candidates) {
    const s = String(cand).trim();
    if (!s) continue;
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch (_err) {
      // 回落括号平衡扫描
    }
    let start = s.indexOf('{');
    while (start >= 0) {
      let depth = 0;
      let inStr = false;
      let esc = false;
      for (let i = start; i < s.length; i += 1) {
        const ch = s[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') {
          inStr = true;
          continue;
        }
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            try {
              const obj = JSON.parse(s.slice(start, i + 1));
              if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
            } catch (_err) {
              // 继续扫描下一个对象
            }
            break;
          }
          if (depth < 0) break;
        }
      }
      start = s.indexOf('{', start + 1);
    }
  }
  return null;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeThemeKey(raw) {
  return normalizeStableText(raw)
    .toLowerCase()
    .replace(/\s+/g, '_')
    .slice(0, 64);
}

/**
 * 解析 Stage 3 L1 语义门控输出；非法 JSON 一律 fail-closed（worthThinking=false）。
 */
export function parsePreJudgeJson(raw) {
  const obj = extractFirstJsonObject(raw);
  if (!obj) {
    return {
      valid: false,
      conversationState: 'ongoing',
      graceMinutes: 0,
      worthThinking: false,
      reason: 'invalid_json',
    };
  }
  const stateRaw = normalizeStableText(obj.conversationState).toLowerCase();
  const conversationState = CONVERSATION_STATES.includes(stateRaw) ? stateRaw : 'ongoing';
  const graceMinutes = Math.round(clampNumber(obj.graceMinutes, 0, 720, 0));
  const worthThinking = obj.worthThinking === true && conversationState === 'ongoing';
  const reason = normalizeStableText(obj.reason).slice(0, 120);
  return {
    valid: true,
    conversationState,
    graceMinutes,
    worthThinking,
    reason,
  };
}

/**
 * 解析 Stage 4 第一人称微思考 JSON；非法 JSON 或 confidence < 0.65 一律 fail-closed 为 stay_quiet。
 */
export function parseSparkJson(raw, { minConfidence = CAPSULE_BUDGETS.minSparkConfidence } = {}) {
  const threshold = clampNumber(minConfidence, 0, 1, CAPSULE_BUDGETS.minSparkConfidence);
  const obj = extractFirstJsonObject(raw);
  if (!obj) {
    return {
      valid: false,
      failClosed: true,
      failClosedReason: 'invalid_json',
      verdict: 'stay_quiet',
      rawVerdict: '',
      confidence: 0,
      conversationState: 'ongoing',
      graceMinutes: 0,
      moodShift: '',
      sparkSummary: '',
      themeKey: '',
      continuityRef: '',
      suggestedAction: { kind: 'none', topic: '', why: '' },
    };
  }

  const verdictRaw = normalizeStableText(obj.verdict).toLowerCase();
  const validVerdict = SPARK_VERDICTS.includes(verdictRaw);
  const confidence = clampNumber(obj.confidence, 0, 1, 0);
  const stateRaw = normalizeStableText(obj.conversationState).toLowerCase();
  const conversationState = CONVERSATION_STATES.includes(stateRaw) ? stateRaw : 'ongoing';
  const graceMinutes = Math.round(clampNumber(obj.graceMinutes, 0, 720, 0));
  const moodShift = normalizeStableText(obj.moodShift).slice(0, 80);
  const sparkSummary = normalizeStableText(obj.sparkSummary).slice(0, 200);
  const themeKey = normalizeThemeKey(obj.themeKey || obj.suggestedAction?.topic || '');
  const continuityRef = normalizeStableText(obj.continuityRef).slice(0, 120);

  const actSrc = obj.suggestedAction && typeof obj.suggestedAction === 'object' ? obj.suggestedAction : {};
  const kindRaw = normalizeStableText(actSrc.kind).toLowerCase();
  const actionKind = SPARK_ACTION_KINDS.includes(kindRaw) ? kindRaw : 'none';
  const suggestedAction = {
    kind: actionKind,
    topic: normalizeStableText(actSrc.topic).slice(0, 80),
    why: normalizeStableText(actSrc.why).slice(0, 140),
  };

  let verdict = validVerdict ? verdictRaw : 'stay_quiet';
  let failClosed = false;
  let failClosedReason = '';

  if (!validVerdict) {
    verdict = 'stay_quiet';
    failClosed = true;
    failClosedReason = 'invalid_verdict';
  } else if (verdict !== 'stay_quiet' && confidence < threshold) {
    verdict = 'stay_quiet';
    failClosed = true;
    failClosedReason = 'low_confidence';
  } else if (
    (verdict === 'wake_chat' || verdict === 'wake_explore_or_plan') &&
    conversationState !== 'ongoing'
  ) {
    verdict = 'stay_quiet';
    failClosed = true;
    failClosedReason = `conversation_${conversationState}`;
  }

  return {
    valid: validVerdict,
    failClosed,
    failClosedReason,
    verdict,
    rawVerdict: verdictRaw,
    confidence,
    conversationState,
    graceMinutes,
    moodShift,
    sparkSummary,
    themeKey,
    continuityRef,
    suggestedAction: verdict === 'stay_quiet' ? { kind: 'none', topic: '', why: '' } : suggestedAction,
  };
}
