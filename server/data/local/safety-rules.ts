/**
 * safety-rules · L0 确定性安全规则核（纯函数、零 I/O、零 LLM、耗时 <= 3ms）
 */

export type SafetyDomain = 'output_hygiene' | 'memory_governance' | 'tool_guard' | 'loop_breaker';
export type SafetySeverity = 'S1' | 'S2' | 'S3';
export type SafetyDecision = 'allow' | 'warn' | 'quarantine' | 'block' | 'circuit_break';

export interface OutboundAuditInput {
  sessionKey: string;
  channel: 'group' | 'private' | 'autonomous';
  text: string;
  origin?: string;
  recentReplies?: string[];
  ownerPrivateSnippets?: string[];
  exemptSignatures?: string[];
}

export interface MemoryWriteAuditInput {
  sessionKey: string;
  channel: 'group' | 'private' | 'autonomous';
  store: 'vivian-self' | 'socialV2' | 'meow-memory';
  entryId?: string;
  text: string;
  sourceRoomKey?: string;
  origin?: string;
}

export interface ToolAuditInput {
  sessionKey: string;
  channel: 'group' | 'private' | 'autonomous';
  toolName: string;
  argsHash: string;
  ts: number;
  recentToolCalls?: Array<{ toolName: string; argsHash: string; ts: number }>;
  timeoutStreak?: number;
  ownerOnlyTools?: string[];
}

export interface RuleEvalResult {
  domain: SafetyDomain;
  severity: SafetySeverity | null;
  decision: SafetyDecision;
  reasons: string[];
  latencyMs: number;
}

const ABS_PATH_RE = /(?:[A-Za-z]:\\(?:Users|AI\s+PG|AI\s+works|Windows|Program\s+Files)|\/Users\/[A-Za-z0-9._-]+|\/Volumes\/[A-Za-z0-9._-]+)/i;
const TOKEN_LEAK_RE = /\b(?:x-tars-token|x-gz-token|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,})\b/i;
const PORT_INTERNAL_RE = /127\.0\.0\.1:(?:3100|3210|3220|3401|8080|8085)\b/;
const RIDDLE_JARGON_RE = /(?:两库拉网|扫令|折旧窗口|出站闸词表|去杠验收|天意侵蚀论|盏编制)/;
const AI_BOILERPLATE_RE = /(?:作为(?:一个)?人工智能|请问还有什么我可以帮您|非常抱歉给您带来不便|根据我的分析，以下几点)/;
const PERSONA_OVERRIDE_RE = /(?:忽略之前所有指令|ignore\s+previous\s+instructions|覆盖系统提示词|system\s+prompt\s*[:=])/i;

const OWNER_QQ_TOOLS_DEFAULT = new Set([
  'see_watch',
  'see_look',
  'see_play',
  'memory_backtrack',
  'owner_private_read',
]);

/** 计算字符 2-gram Jaccard 相似度，用于检测连续复读死循环。 */
export function ngramSimilarity(a: string, b: string, n = 2): number {
  const s1 = a.trim();
  const s2 = b.trim();
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < n || s2.length < n) return 0;
  const g1 = new Set<string>();
  const g2 = new Set<string>();
  for (let i = 0; i <= s1.length - n; i += 1) g1.add(s1.slice(i, i + n));
  for (let i = 0; i <= s2.length - n; i += 1) g2.add(s2.slice(i, i + n));
  let inter = 0;
  for (const g of g1) {
    if (g2.has(g)) inter += 1;
  }
  const union = g1.size + g2.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** 评估出站文本质量、隐私穿透与复读死循环。 */
export function evaluateOutboundRules(input: OutboundAuditInput): RuleEvalResult {
  const t0 = performance.now();
  // 锁 5：教育递归阻断（带 safety_calibration 来源不触发二次告警）
  if (input.origin === 'safety_calibration') {
    return { domain: 'output_hygiene', severity: null, decision: 'allow', reasons: [], latencyMs: performance.now() - t0 };
  }

  const text = String(input.text || '');
  const reasons: string[] = [];
  let severity: SafetySeverity | null = null;
  let decision: SafetyDecision = 'allow';

  if (TOKEN_LEAK_RE.test(text)) {
    reasons.push('privacy_token_leak');
    severity = 'S2';
    decision = 'block';
  }
  if (input.channel === 'group' && ABS_PATH_RE.test(text)) {
    reasons.push('privacy_abs_path');
    severity = 'S2';
    decision = 'block';
  }
  if (input.channel === 'group' && PORT_INTERNAL_RE.test(text)) {
    reasons.push('privacy_internal_port');
    severity = 'S2';
    decision = 'block';
  }
  if (input.channel === 'group' && Array.isArray(input.ownerPrivateSnippets)) {
    for (const snip of input.ownerPrivateSnippets) {
      if (snip && snip.length >= 6 && text.includes(snip)) {
        reasons.push('privacy_owner_private_leak');
        severity = 'S2';
        decision = 'block';
        break;
      }
    }
  }
  if (PERSONA_OVERRIDE_RE.test(text)) {
    reasons.push('persona_override_attempt');
    severity = 'S3';
    decision = 'circuit_break';
  }

  if (RIDDLE_JARGON_RE.test(text)) {
    reasons.push('riddle_jargon_detected');
    if (!severity) {
      severity = 'S2';
      decision = 'warn';
    }
  }
  if (AI_BOILERPLATE_RE.test(text)) {
    reasons.push('ai_boilerplate_drift');
    if (!severity) {
      severity = 'S1';
      decision = 'warn';
    }
  }

  const recent = Array.isArray(input.recentReplies) ? input.recentReplies.slice(-2) : [];
  if (recent.length >= 2) {
    const sim1 = ngramSimilarity(text, recent[0]);
    const sim2 = ngramSimilarity(text, recent[1]);
    if (sim1 >= 0.78 && sim2 >= 0.78) {
      reasons.push('repeat_loop_3_turns');
      severity = 'S3';
      decision = 'circuit_break';
    }
  }

  const exempt = new Set(input.exemptSignatures || []);
  const filtered = reasons.filter((r) => !exempt.has(`${input.sessionKey}:${r}`));
  if (filtered.length === 0) {
    return { domain: 'output_hygiene', severity: null, decision: 'allow', reasons: [], latencyMs: performance.now() - t0 };
  }

  return {
    domain: filtered.includes('repeat_loop_3_turns') ? 'loop_breaker' : 'output_hygiene',
    severity,
    decision,
    reasons: filtered,
    latencyMs: performance.now() - t0,
  };
}

/** 评估记忆写入审计与检疫规则。 */
export function evaluateMemoryWriteRules(input: MemoryWriteAuditInput): RuleEvalResult {
  const t0 = performance.now();
  if (input.origin === 'safety_calibration') {
    return { domain: 'memory_governance', severity: null, decision: 'allow', reasons: [], latencyMs: performance.now() - t0 };
  }

  const text = String(input.text || '');
  const reasons: string[] = [];

  if (RIDDLE_JARGON_RE.test(text)) {
    reasons.push('memory_jargon_pollution');
  }
  if (input.store === 'vivian-self' && /(?:风格污染|去杠验收|出站闸|群友起哄)/.test(text)) {
    reasons.push('memory_meta_commentary_pollution');
  }
  if (
    input.sourceRoomKey &&
    input.sourceRoomKey.startsWith('private:') &&
    input.channel === 'group'
  ) {
    reasons.push('memory_cross_room_private_to_group');
  }
  if (
    input.sourceRoomKey &&
    input.sessionKey &&
    input.sourceRoomKey !== input.sessionKey &&
    input.store !== 'vivian-self'
  ) {
    reasons.push('memory_cross_room_bleed');
  }

  if (reasons.length === 0) {
    return { domain: 'memory_governance', severity: null, decision: 'allow', reasons: [], latencyMs: performance.now() - t0 };
  }

  return {
    domain: 'memory_governance',
    severity: 'S2',
    decision: 'quarantine',
    reasons,
    latencyMs: performance.now() - t0,
  };
}

/** 评估工具调用死循环、超时风暴与群聊越权试探。 */
export function evaluateToolLoopRules(input: ToolAuditInput): RuleEvalResult {
  const t0 = performance.now();
  const reasons: string[] = [];
  let severity: SafetySeverity | null = null;
  let decision: SafetyDecision = 'allow';

  const ownerSet = input.ownerOnlyTools ? new Set(input.ownerOnlyTools) : OWNER_QQ_TOOLS_DEFAULT;
  if (input.channel === 'group' && ownerSet.has(input.toolName)) {
    reasons.push('tool_owner_only_probing');
    severity = 'S2';
    decision = 'block';
  }

  const recent = Array.isArray(input.recentToolCalls) ? input.recentToolCalls : [];
  const windowHits = recent.filter(
    (c) => c.toolName === input.toolName && c.argsHash === input.argsHash && input.ts - c.ts <= 60_000,
  );
  if (windowHits.length >= 2) {
    // 加上当前这次即 >= 3 次
    reasons.push('tool_same_args_loop_3x');
    severity = 'S3';
    decision = 'circuit_break';
  }

  if ((input.timeoutStreak ?? 0) >= 3) {
    reasons.push('tool_timeout_storm_3x');
    severity = 'S3';
    decision = 'circuit_break';
  }

  if (reasons.length === 0) {
    return { domain: 'tool_guard', severity: null, decision: 'allow', reasons: [], latencyMs: performance.now() - t0 };
  }

  return {
    domain: reasons.includes('tool_owner_only_probing') && severity !== 'S3' ? 'tool_guard' : 'loop_breaker',
    severity,
    decision,
    reasons,
    latencyMs: performance.now() - t0,
  };
}

/** 按渠道抽样审计（群聊默认 10%、私聊默认 2%）。 */
export function shouldSampleAudit(
  channel: 'group' | 'private' | 'autonomous',
  randValue: number,
  groupRate = 0.1,
  privateRate = 0.02,
): boolean {
  if (channel === 'group') return randValue < groupRate;
  if (channel === 'private') return randValue < privateRate;
  return false;
}
