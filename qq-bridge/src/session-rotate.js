// 会话轮转：在 DSH 上下文撞 262k 上限**之前**主动换一个新会话的纯逻辑。
//
// 为什么需要它（实测）：桥用 `api.sessions.prompt({mode:'queue'})` 往同一条 DSH 会话里追加
// user 消息，而每轮 prompt 的内容会永久留在 transcript 里 ⇒ 越聊越长。实测 40 分钟涨到
// 229,377 输入 token，直接 400 撞爆 262,144 上限，DSH 自己的压缩花了 4 分 23 秒 ——
// 那 4 分钟里她既不看消息也不能回。
//
// 边界（写在这里是为了让下一个人别把它接成第二套状态机）：
//   · 本模块只管**判断与文本**：要不要轮转、轮转基数是多大、交接摘要长什么样。
//   · 真正换会话、写长期记忆、记 activity 在 bridge.js 的 `maybeRotateSessionV2()` 里，
//     因为那几步要碰 state.sessions / retireSession / appendMemoryV2 这些主链路对象。
//   · 计数一律只记在会话级字段（rotate*）上：轮转/退役时清零，**绝不碰**
//     unread / lastReadThroughSeq / recentMessages —— 那三个跨会话必须活着。
import { normalizeUsage } from './model-prices.js';

/**
 * 文档推荐的轮转阈值（60k 输入 token）。
 *
 * **不是代码默认值**：配置里不写 `sessionRotateTokens` 就等于 0（关闭）——
 * 这样升级到含本功能的版本时，行为与升级前完全一致，由操作者显式打开。
 * 想用推荐值时在 config.json 写 `"sessionRotateTokens": 60000`。
 */
export const DEFAULT_ROTATE_TOKENS = 60000;

/** 去重轴上限：同 turn/step 的重放/重试事件不能重复累加。 */
const SEEN_AXIS_MAX = 400;

/** 交接摘要里带多少条最近消息。 */
const HANDOFF_RECENT_MAX = 6;

/**
 * 读出轮转配置。
 * @returns {{tokens:number, rounds:number, enabled:boolean}}
 *   tokens/rounds 为 0 表示该条判据关闭；两者都 0 时 enabled=false（整个轮转关闭）。
 */
export function rotationLimits(cfg) {
  const soc = cfg?.socialV2 ?? {};
  const tokens = Math.max(0, Math.floor(Number(soc.sessionRotateTokens) || 0));
  const rounds = Math.max(0, Math.floor(Number(soc.sessionRotateOnRounds) || 0));
  return { tokens, rounds, enabled: tokens > 0 || rounds > 0 };
}

/**
 * 当前会话的**上下文长度**（不是累计用量）。
 *
 * 口径：最近一次请求的 prompt 大小。`input = cacheMiss + cacheHit + cacheWrite` 就是那一次的
 * prompt 长度——cache 命中的部分仍在同一个前缀上、仍然占着窗口，所以三个桶都要算进来。
 *
 * 为什么**不能**用累计和（2026-10-25 的血案）：每轮 prompt 都带着完整 transcript，
 * 于是同一段前缀会被反复计入，累计值随轮数线性膨胀（实测 150 万，而真实上下文只有几万）。
 * 拿它当判据 ⇒ 一旦超过 6.4 万就换会话，等于每几轮清空一次记忆。
 *
 * 一条 usage 都还没拿到时退回「最近一次 prompt 的字符数」，按中文 1 token ≈ 2 字符折算。
 * 折算故意偏保守（偏大）：宁可早一轮轮转，也不要再一次撞 400。
 */
export function estimateSessionTokens(st) {
  const last = Math.max(0, Math.round(Number(st?.rotateLastContextTokens) || 0));
  if (last > 0) return { tokens: last, source: 'usage' };
  const chars = Math.max(0, Number(st?.rotateLastPromptChars) || 0);
  if (chars > 0) return { tokens: Math.round(chars * 0.5), source: 'chars' };
  return { tokens: 0, source: 'none' };
}

function axisOf(event) {
  const turn = Number(event?.data?.turn);
  const step = Number(event?.data?.step);
  if (!Number.isFinite(turn) || !Number.isFinite(step)) return '';
  return `${turn}/${step}`;
}

/**
 * 把一条会话事件折进「本会话上下文长度」。**只统计，不做决定。**
 *
 * 统计口径（2026-10-25 改）：**覆盖式**记最近一次请求的 prompt 大小，不再累加。
 *   · assistant/message（带 usage）：`input = cacheMiss+cacheHit+cacheWrite` 就是这一轮的
 *     prompt 长度，直接覆盖 `rotateLastContextTokens`。累加是错的——每轮 prompt 都重复携带
 *     完整 transcript，同一段前缀会被算 N 遍，累计值会比真实上下文大一个数量级。
 *   · output 不计（它只影响花费，不撑上下文）。
 *   · turn/end：回合数 +1（供 sessionRotateOnRounds 判据）。
 *
 * @returns {boolean} 是否有改动（false 时调用方不必落盘）
 */
export function noteEventForRotation(st, event) {
  if (!st || !event || typeof event !== 'object') return false;
  if (event.type === 'turn/end') {
    st.rotateTurns = Math.max(0, Math.floor(Number(st.rotateTurns) || 0)) + 1;
    return true;
  }
  if (event.type !== 'assistant/message') return false;
  const usage = event.data?.usage;
  if (!usage || typeof usage !== 'object') return false;
  const axis = axisOf(event);
  if (axis) {
    const seen = Array.isArray(st.rotateSeenAxes) ? st.rotateSeenAxes : [];
    if (seen.includes(axis)) return false;
    seen.push(axis);
    st.rotateSeenAxes = seen.length > SEEN_AXIS_MAX ? seen.slice(-SEEN_AXIS_MAX) : seen;
  }
  const buckets = normalizeUsage(usage);
  const input = buckets.cacheMiss + buckets.cacheHit + buckets.cacheWrite;
  if (input <= 0) return false;
  // 覆盖，不累加：这一轮问了多少 prompt，上下文就是多大。
  st.rotateLastContextTokens = Math.round(input);
  return true;
}

/**
 * 唤醒前判定：这个会话该换掉了吗？
 *
 * @returns {{rotate:boolean, reason:string, tokens:number, source:string, rounds:number,
 *            limitTokens:number, limitRounds:number}}
 */
export function shouldRotateSession(st, cfg) {
  const limits = rotationLimits(cfg);
  const { tokens, source } = estimateSessionTokens(st);
  const rounds = Math.max(0, Math.floor(Number(st?.rotateTurns) || 0));
  const base = {
    tokens, source, rounds,
    limitTokens: limits.tokens, limitRounds: limits.rounds,
    rotate: false, reason: 'disabled'
  };
  if (!limits.enabled) return base;
  if (limits.tokens > 0 && tokens >= limits.tokens) {
    return { ...base, rotate: true, reason: `上下文 ${tokens} token 超阈值 ${limits.tokens}` };
  }
  if (limits.rounds > 0 && rounds >= limits.rounds) {
    return { ...base, rotate: true, reason: `本会话已 ${rounds} 轮，达到阈值 ${limits.rounds}` };
  }
  return base;
}

/**
 * 清零会话级计数。**轮转/退役必须调它**，否则新会话一开张就带着旧会话的基数，
 * 触发条件会在每一轮都成立（无限轮转）。
 */
export function resetRotationCounters(st) {
  if (!st) return;
  st.rotateLastContextTokens = 0;
  st.rotateLastPromptChars = 0;
  st.rotateTurns = 0;
  st.rotateSeenAxes = [];
  // 旧字段一并清掉：它们承载的是「累计用量」，语义已废弃，留着只会误导下一个人。
  st.rotateInputTokens = 0;
  st.rotatePromptChars = 0;
}

function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 交接记忆的前缀标记。**它是标识，不是内容**——字段里再出现就说明是套娃带进来的。 */
export const HANDOFF_MARK = '【会话轮转交接】';

/**
 * 清掉字段里夹带的旧交接。
 *
 * 为什么整段丢弃而不是「删掉标记再留着」：交接是**状态快照**，上一次轮转写的记忆
 * （`【会话轮转交接】最近在聊：…；未接：…`）会被当成 activeTopic 再读回来，
 * 一旦拼进新交接的「未接」字段，每次轮转就套一层壳、越滚越长（2026-10-25 实测：
 * 记忆里一条交接套着上一条交接），最终把 persona 挤出记忆区。
 * 快照里的旧快照没有任何信息价值 ⇒ 见到标记即整段丢，交给调用方用降级文案补位。
 */
export function scrubHandoffField(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (s.includes(HANDOFF_MARK)) return '';
  return s;
}

/** 一道保险：交接串里标记只允许出现一次，多出来的（含其后的内容）一律砍掉。 */
function keepSingleHandoffMark(text) {
  const s = String(text ?? '');
  const first = s.indexOf(HANDOFF_MARK);
  if (first < 0) return s;
  const second = s.indexOf(HANDOFF_MARK, first + HANDOFF_MARK.length);
  return second < 0 ? s : s.slice(0, second).trim();
}

/**
 * 从已有状态里**确定性地**拼一份交接摘要（不额外开一回合让模型总结）。
 *
 * 为什么不用模型总结：轮转发生在唤醒投递之前，此时插一个 LLM 回合会挤在同一条会话队列里
 * （要么排在她正要处理的新消息前面，要么把 newMessages 拖到几十分钟后），而且那一步本身就
 * 可能因为上下文已满而 400 —— 恰恰是最需要轮转的时候。这里只做结构化提取：
 * 最近消息 + 参与者 + 未接话题/待追问 + 情绪，正是交接要的四件事。
 *
 * @param {object} st    socialV2 会话状态
 * @param {object} meta  { moodText, tokens, reason, at }
 * @returns {{text:string, memory:string, fields:{topic:string, who:string, pending:string, mood:string}}}
 */
export function buildHandoff(st, meta = {}) {
  const recent = (Array.isArray(st?.recentMessages) ? st.recentMessages : []).filter((m) => m && !m.isSelf);
  const tail = recent.slice(-HANDOFF_RECENT_MAX);
  // 所有字段一律过 scrubHandoffField：交接记忆会被当成 activeTopic 读回来，不清洗就套娃。
  const topic = scrubHandoffField(tail.length
    ? clip(tail.map((m) => `${clip(m.sender || '某人', 12)}：${clip(m.tail || m.plain || m.text || '', 40)}`).join(' / '), 240)
    : '（最近没有别人说话）') || '无';
  const who = scrubHandoffField(clip([...new Set(tail.map((m) => String(m.sender || '').trim()).filter(Boolean))].join('、'), 80) || '（无）') || '无';
  const unread = Array.isArray(st?.unread) ? st.unread.length : 0;
  // 旧交接本身不是「议题」：先按标记滤掉，别让它挤进 pending。
  const topics = (Array.isArray(st?.activeTopics) ? st.activeTopics : [])
    .filter((t) => t && t.text && !String(t.text).includes(HANDOFF_MARK))
    .slice(-4)
    .map((t) => scrubHandoffField(`${clip(t.text, 40)}${t.pendingQuestion ? `（待追问：${clip(t.pendingQuestion, 30)}）` : ''}`))
    .filter(Boolean);
  const thoughts = (Array.isArray(st?.pendingThoughts) ? st.pendingThoughts : [])
    .filter((t) => t && t.text && !String(t.text).includes(HANDOFF_MARK))
    .slice(-3)
    .map((t) => scrubHandoffField(clip(t.text, 40)))
    .filter(Boolean);
  const pendingBits = [];
  if (unread > 0) pendingBits.push(`未读 ${unread} 条待处理`);
  if (topics.length) pendingBits.push(`挂着的议题：${topics.join('；')}`);
  if (thoughts.length) pendingBits.push(`你想说还没说的：${thoughts.join('；')}`);
  const pending = scrubHandoffField(clip(pendingBits.join('；') || '（没有明确的未接话题）', 260)) || '无';
  const mood = scrubHandoffField(clip(meta.moodText || '（未记录）', 120)) || '（未记录）';
  const tokens = Math.max(0, Math.round(Number(meta.tokens) || 0));
  const reason = clip(meta.reason || '', 80);

  const text = [
    `【会话交接（自动轮转，不是群友说的）】上一段上下文的容量用到 ${tokens} token，已经换了一条新会话——你的记忆、未读、唤醒设置都还在，丢的只是旧的对话原文。`,
    `- 最近在聊：${topic}`,
    `- 和谁：${who}`,
    `- 未接的话题：${pending}`,
    `- 当时情绪：${mood}`,
    `继续就行，不必向群友解释「我刚才换了个会话」，也不要复述这段。`
  ].join('\n');

  // 最后一道保险：标记只留一个 —— 万一哪个字段从别处漏进标记，也不允许再套娃。
  // 先砍掉多余标记之后的内容，再 clip（顺序不能反：先 clip 可能正好把第二个标记切成半截）。
  const memory = clip(keepSingleHandoffMark(`【会话轮转交接】最近在聊：${topic}；和谁：${who}；未接：${pending}；情绪：${mood}`), 480);
  return { text, memory, fields: { topic, who, pending, mood, tokens, reason } };
}

/** 交接摘要放进唤醒 prompt 的形态（没有交接时返回空串，保持 prompt 不变）。 */
export function formatHandoffPromptBlock(handoff) {
  const text = typeof handoff === 'string' ? handoff : handoff?.text;
  return text ? `${text}\n\n` : '';
}

/** 共享 sessionId 的聚合交接最多带几条最近消息；比单入口略宽，但不随入口数膨胀。 */
const HANDOFF_AGG_RECENT_MAX = 8;
const HANDOFF_AGG_TOPICS_MAX = 6;
const HANDOFF_AGG_THOUGHTS_MAX = 4;

/**
 * 把「单个 st / st[] / {key, st}[]」统一成成员列表。
 * 共享 sessionId 下每个入口各有一份 st，但上下文预算和回合数是同一条会话的。
 */
function normalizeMemberStates(entriesOrStates) {
  const list = Array.isArray(entriesOrStates)
    ? entriesOrStates
    : (entriesOrStates && typeof entriesOrStates === 'object' ? [entriesOrStates] : []);
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    if (item.st && typeof item.st === 'object') {
      out.push({ key: String(item.key ?? '').trim(), st: item.st, index: i });
    } else {
      out.push({ key: String(item.key ?? '').trim(), st: item, index: i });
    }
  }
  return out;
}

/** 上下文按 sessionId 共享：有真实 usage 就取成员最大值，绝不把同一份上下文按入口重复相加。 */
export function estimateAggregatedSessionTokens(states) {
  const members = normalizeMemberStates(states);
  let maxUsage = 0;
  let charsTokens = 0;
  let hasChars = false;
  for (const member of members) {
    const last = Math.max(0, Math.round(Number(member.st?.rotateLastContextTokens) || 0));
    if (last > 0) {
      if (last > maxUsage) maxUsage = last;
      continue;
    }
    const est = estimateSessionTokens(member.st);
    if (est.tokens > 0) {
      charsTokens += est.tokens;
      hasChars = true;
    }
  }
  if (maxUsage > 0) return { tokens: maxUsage, source: 'usage' };
  if (hasChars) return { tokens: charsTokens, source: 'chars' };
  return { tokens: 0, source: 'none' };
}

/** 共享会话轮转判定：token 取最大上下文，回合数取各入口之和。 */
export function shouldRotateAggregatedSession(states, cfg) {
  const members = normalizeMemberStates(states);
  const limits = rotationLimits(cfg);
  const { tokens, source } = estimateAggregatedSessionTokens(members);
  const rounds = members.reduce(
    (sum, member) => sum + Math.max(0, Math.floor(Number(member.st?.rotateTurns) || 0)),
    0
  );
  const base = {
    tokens, source, rounds,
    limitTokens: limits.tokens, limitRounds: limits.rounds,
    rotate: false, reason: 'disabled'
  };
  if (!limits.enabled) return base;
  if (limits.tokens > 0 && tokens >= limits.tokens) {
    return { ...base, rotate: true, reason: `共享上下文 ${tokens} token 超阈值 ${limits.tokens}` };
  }
  if (limits.rounds > 0 && rounds >= limits.rounds) {
    return { ...base, rotate: true, reason: `共享会话累计 ${rounds} 轮，达到阈值 ${limits.rounds}` };
  }
  return base;
}

/** 轮转后必须把所有入口的旧计数一起清零，否则另一入口会立刻再触发一次轮转。 */
export function resetAggregatedRotationCounters(states) {
  for (const member of normalizeMemberStates(states)) resetRotationCounters(member.st);
}

function handoffEntryLabel(key, index) {
  if (key === 'console:owner') return '控制台';
  if (key === 'console:watch') return '陪看';
  if (key.startsWith('private:')) return 'QQ私聊';
  if (key.startsWith('group:')) return 'QQ群聊';
  return index > 0 ? `入口${index + 1}` : '';
}

function handoffTimeOf(item) {
  const n = Number(item?.time ?? item?.at ?? item?.ts ?? item?.createdAt ?? item?.lastMentionAt);
  return Number.isFinite(n) ? n : 0;
}

function handoffMessageKey(m) {
  if (m?.messageId) return `id:${String(m.messageId)}`;
  const seq = m?.seq == null ? '' : String(m.seq);
  const sender = String(m?.sender ?? '');
  const text = String(m?.tail ?? m?.plain ?? m?.text ?? '');
  return seq ? `seq:${seq}|${sender}|${text}` : `txt:${sender}|${text}`;
}

/**
 * 多入口交接：把共享 sessionId 的近期消息、未读、议题与挂起想法按时间归并。
 * 主入口保持原样；其余入口只在条目上加 [控制台]/[陪看]/[QQ私聊] 这类轻量前缀。
 */
export function buildAggregatedHandoff(entriesOrStates, meta = {}) {
  const members = normalizeMemberStates(entriesOrStates);
  if (!members.length) return buildHandoff({}, meta);
  const primaryKey = members[0].key;
  const recentByKey = new Map();
  const topics = [];
  const thoughts = [];
  let unreadTotal = 0;

  for (const member of members) {
    const st = member.st;
    const label = (member.index > 0 && member.key !== primaryKey)
      ? handoffEntryLabel(member.key, member.index)
      : '';
    const prefix = label ? `[${label}] ` : '';
    const recent = (Array.isArray(st?.recentMessages) ? st.recentMessages : []).filter((m) => m && !m.isSelf);
    for (const m of recent) {
      const key = handoffMessageKey(m);
      const sender = clip(m.sender || '某人', 12);
      const body = clip(`${prefix}${sender}：${clip(m.tail || m.plain || m.text || '', 40)}`, 90);
      const prev = recentByKey.get(key);
      if (!prev || (prev.label && !label)) {
        recentByKey.set(key, { time: handoffTimeOf(m), seq: Number(m.seq) || 0, body, sender, label });
      }
    }
    unreadTotal += (Array.isArray(st?.unread) ? st.unread.length : 0);
    const stTopics = (Array.isArray(st?.activeTopics) ? st.activeTopics : [])
      .filter((t) => t && t.text && !String(t.text).includes(HANDOFF_MARK));
    for (const t of stTopics) {
      const text = scrubHandoffField(clip(t.text, 40));
      if (!text) continue;
      const line = scrubHandoffField(clip(`${prefix}${text}${t.pendingQuestion ? `（待追问：${clip(t.pendingQuestion, 30)}）` : ''}`, 80));
      if (line) topics.push({ time: handoffTimeOf(t), line, text });
    }
    const stThoughts = (Array.isArray(st?.pendingThoughts) ? st.pendingThoughts : [])
      .filter((t) => t && t.text && !String(t.text).includes(HANDOFF_MARK));
    for (const t of stThoughts) {
      const text = scrubHandoffField(clip(t.text, 40));
      if (!text) continue;
      const line = scrubHandoffField(clip(`${prefix}${text}`, 80));
      if (line) thoughts.push({ time: handoffTimeOf(t), line, text });
    }
  }

  const dedupeByText = (items) => {
    const seen = new Set();
    return items.filter((item) => {
      const k = item.text || item.line;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  const recentTail = [...recentByKey.values()]
    .sort((a, b) => (a.time - b.time) || (a.seq - b.seq))
    .slice(-HANDOFF_AGG_RECENT_MAX);
  const topicTail = dedupeByText(topics.sort((a, b) => a.time - b.time)).slice(-HANDOFF_AGG_TOPICS_MAX);
  const thoughtTail = dedupeByText(thoughts.sort((a, b) => a.time - b.time)).slice(-HANDOFF_AGG_THOUGHTS_MAX);

  const topic = scrubHandoffField(clip(recentTail.length
    ? recentTail.map((m) => m.body).join(' / ')
    : '（最近没有别人说话）', 320)) || '无';
  const who = scrubHandoffField(clip(
    [...new Set(recentTail.map((m) => String(m.sender || '').trim()).filter(Boolean))].join('、'), 120
  ) || '（无）') || '无';
  const pendingBits = [];
  if (unreadTotal > 0) pendingBits.push(`未读 ${unreadTotal} 条待处理`);
  if (topicTail.length) pendingBits.push(`挂着的议题：${topicTail.map((t) => t.line).join('；')}`);
  if (thoughtTail.length) pendingBits.push(`你想说还没说的：${thoughtTail.map((t) => t.line).join('；')}`);
  const pending = scrubHandoffField(clip(pendingBits.join('；') || '（没有明确的未接话题）', 360)) || '无';
  const mood = scrubHandoffField(clip(meta.moodText || '（未记录）', 120)) || '（未记录）';
  const fallbackTokens = estimateAggregatedSessionTokens(members).tokens;
  const tokens = Math.max(0, Math.round(Number(meta.tokens) || fallbackTokens));
  const reason = clip(meta.reason || '', 80);

  const text = [
    `【会话交接（自动轮转，不是群友说的）】上一段上下文的容量用到 ${tokens} token，已经换了一条新会话——你的记忆、未读、唤醒设置都还在，丢的只是旧的对话原文。`,
    `- 最近在聊：${topic}`,
    `- 和谁：${who}`,
    `- 未接的话题：${pending}`,
    `- 当时情绪：${mood}`,
    `继续就行，不必向群友解释「我刚才换了个会话」，也不要复述这段。`
  ].join('\n');

  const memory = clip(keepSingleHandoffMark(`【会话轮转交接】最近在聊：${topic}；和谁：${who}；未接：${pending}；情绪：${mood}`), 480);
  return { text, memory, fields: { topic, who, pending, mood, tokens, reason } };
}
