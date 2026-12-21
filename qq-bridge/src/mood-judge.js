/**
 * 情绪语义判定（LLM）—— 2026-11-03 新增。
 *
 * 目的：规则只能看见「形式上发生了什么」（被夸/被@/来了几条），看不见「内容意味着什么」。
 * 本模块把一轮对话交给模型，换回 `{ moodDelta, dims, reason, confidence }`，
 * 交给 mood.js 的数值层去落地（本阶段**只落盘、不落地**，见下）。
 *
 * ⚠️ 默认 = 影子模式（socialV2.mood.judge.shadow 未配置或 true）：
 *   判定照跑、结果只写 state/mood-shadow.json，**一个字都不进 prompt**，
 *   **不调用 bump、不改 moodGlobal**。把 shadow 显式写成 false，才由 bridge 侧
 *   把判定写回全局心情；写回前可用 negativeScale（0.5~3.0，默认 1.0）只放大负向四根。
 *
 * ── 许可证 ────────────────────────────────────────────────────────────────
 * 逻辑参考 dsh-feiyu-mood v0.8.5（**非代码照搬**）
 *   上游 https://github.com/Yuuyuko-uu/dsh-feiyu-mood
 *   版本 0.8.5 / commit 1881cef1ae348a991c634647e8a0561d7452f9fd / 2026-11-01
 *   作者 Yuuyuko-uu ｜ 许可「Yuuyuko-uu 插件许可 1.2」（非 MIT，再分发须保留署名）
 *   复刻范围：判定提示词口径与显著度判据；未采用其多份心情/挂饰/自更新等模块
 *
 *   上游许可是「Yuuyuko-uu 插件许可 1.2」且要求衍生作品不得改用更宽松许可，
 *   而本桥是 MIT ⇒ 这里**不复制其源码**，只搬口径、全部重写实现。改写点：
 *     · 提示词按本桥场景（QQ 群聊 + 全局一份心情）重新组织为七节，非逐条翻译；
 *     · 新增「两档幅度」：主人档正常幅度、群友档压到 −2~+2（上游没有这条）；
 *     · 解析器重写：上游是「第一个 { 到最后一个 }」一刀切，本文件做括号配平 +
 *       截断修补 + 多候选 + 字段别名，坏输入不崩（见 parseJudgeOutput）；
 *     · 上游靠 host 的模型通道，这里自带 HTTPS 直连（凭据三级回退 + SSRF 校验）；
 *     · 上游没有串行队列的落盘出口，本文件用 setJudgeSink 由桥注入。
 * ─────────────────────────────────────────────────────────────────────────
 */
import https from 'node:https';
import { URL } from 'node:url';
import { resolveSafeAddresses } from './safe-fetch.js';
import { readDshCredential } from './web-search.js';

// ── 默认值 ────────────────────────────────────────────────────────────────
// 端点/模型/凭据路径与 web-search.js 保持同一套（那条路已实测通）。
const DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic/v1';
const DEFAULT_MODEL = 'deepseek-v4-flash';
const DEFAULT_API_VERSION = '2023-06-01';
const DEFAULT_KEY_ENV = 'DEEPSEEK_API_KEY';
// 8 秒：判不出比卡住好。判定是异步的，超时只是这一轮没有数据。
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_MAX_TOKENS = 1000;
const DEFAULT_TEMPERATURE = 0.2;
// 显著度阈值：|moodDelta| ≥ 3 才算「这一轮她的心情真的动了」。
// 上游死在 sigMood=3 相对「每轮 ±1」不可达上；这里配合提示词的三档幅度（−1~−3 是日常档）
// 才有意义 —— 阈值和提示词必须一起调，只改一个会让显著率失去参照。
const DEFAULT_SIGNIFICANT_ABS = 3;
const DEFAULT_FRIEND_SIGNIFICANT_ABS = 1;

// ── 入水缩放系数（2026-11-10）─────────────────────────────────────────────
// 200 条真实回放里 100 条 total 顶在 100，情绪长期饱和；语义判定（本文件）是最大的进水源。
// 这里只缩**入水幅度**，机制与 negativeScale（另一个系数）互不影响：
//   · 判定提示词仍然写「−10 ~ 10」，模型照常给满，落盘前统一 ×INFLOW_SCALE；
//   · 明明可以直接把提示词/夹取改成 ±5，但那样模型按指令给 10 会被静默截断，
//     日志与 prompt 对不上；用系数则是「模型给 10、实际落 5」，口径可查、可逆。
export const INFLOW_SCALE = 0.5;   // 2026-11-10 V 定：所有加速再放缓一倍

/** 七根情绪的固定顺序与中文名（与 mood.js 完全一致，不引用是为了本文件可独立单测）。 */
export const JUDGE_DIMS = Object.freeze(['开心', '踏实', '甜蜜', '心疼', '担心', '难过', '吃醋']);
const DIM_ALIAS = Object.freeze({
  happy: '开心', calm: '踏实', sweet: '甜蜜',
  heartache: '心疼', worry: '担心', sad: '难过', jealous: '吃醋'
});
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ── 判定提示词 ────────────────────────────────────────────────────────────
// 口径来自上游 11 条规则的**重写**，不是翻译：结构改成七节（幅度 / 不算事 / 向下掉的三类 /
// 七根怎么分 / reason / confidence / 输出），措辞全部重来。

const JUDGE_PROMPT_BASE = `你在替一个普通女孩记录「这一轮对话在她心里留下了多少波动」。只做这一件事，只输出一个 JSON。

【一、幅度怎么给】
按影响大小分三档：
- 日常档 −1 ~ −3（或 +1 ~ +3）：随口喊累、说困、说烦、卡住了、被谁顶了一句、事情没办成、又要加班。**这一档不需要"够分量"**——普通人的一天里，这种小情绪才是最多的。
- 明显档 −4 ~ −7：真受了委屈、身体明显不舒服、连着几天没睡好、事情砸了、被很重地夸或被很认真地惦记。
- 很重档 −8 ~ −10（或 +8 ~ +10）：创伤、重大变故、极重的失望。一年里不该出现几次。
没有情绪意义就给 0。宁可给 0，也不要为了给数字而给数字。

【二、什么不算事】
「吃了」「睡了」「到家了」「出门了」「在上班」「在吗」这类报平安和日常交代，一律 0 ~ +1（大多数是 0）。
不许因为「对方说了话」就给正数——这种话每天都有一大堆，天天给正数会让她长期偏正、越来越假。
重复寒暄、纯表情、「哈哈哈」「嗯」「哦」——一律 0。

【三、什么时候可以往下掉】
只许三类事：
  1. 心疼——对方在受苦、在硬撑、说了让人心疼的处境；
  2. 担心——对方状态不对、可能出了事、语气不对、突然不说话了；
  3. 她自己这一轮过得不好——话说重了、没接住、事情办砸了。
★ 除此之外一律不许往下掉。尤其：**不许因为「对方凶她、骂她、嫌她、敷衍她」而降**。她被凶了不记仇，也不会因此变丧——这种时候给 0。

【四、七根怎么分】
开心 / 踏实 / 甜蜜 / 心疼 / 担心 / 难过 / 吃醋，每个都是 −10 ~ +10 的**增量**（不是绝对值）。
- 心疼、担心、难过：三根可以往下走（**负值**），也是唯一能撑起负向 moodDelta 的三根；
- 开心、踏实、甜蜜、吃醋：只能往上走，给负数没有意义，直接给 0；
- 吃醋：只在**明确信号**下出现，判据是下面三条里至少有一条能对着原话说出来：
  · 对第三人——夸别人、跟别人聊得更热络、明显在陪别人、对别人比对她更上心；
  · 被冷落 / 被忽略——她的话被跳过、在群里被晾着、对方在回别人却不回她；
  · 被比较——拿她跟别人比、说她不如谁。
  幅度 **+2 ~ +4**（吃醋这根只往上走：写正数，它本身是负性情绪；写负数一律按 0 算），最多 +4，不许成为主轴。
  **反例，一律给 0**：普通撒娇、要抱抱、说「哼」「你是不是不喜欢我了」这类**单纯求关注**；
  对方随口提了一句异性、但没有亲近或比较的意思；只是提到某个异性、说别人帮了个忙；开玩笑式地说「吃醋了」；没有第三人、也没有真被冷落。
- 七根与 moodDelta 的方向必须一致：moodDelta 为负时，负值必须落在 心疼/担心/难过 上。
- 例：说加班到很晚还没吃饭 ⇒ 心疼 −5、担心 −2、moodDelta −4。**不要**再用 开心 +3 去"抵消"——方向不对的格子留着 0。

【五、reason 怎么写】
写「发生了什么 + 我当时怎么应的」，两段，全用过去式，像回放，不像预测。
- 正例：加班到十一点还没吃饭；回了两句就催着去吃点东西
- 反例：她看起来挺累的，我心里有点不好受（用了「她」、没写具体事、也不是过去式）
硬规矩：
  1. 整句都不许出现「她」「他」——指对方写昵称或「你」，指自己写「我」，第一次用了昵称、后面再提到同一个人也要继续用昵称或「你」，不许换成他/她。有第三者在场时这样才分得清谁是谁。
  2. 不许出现「此刻」「现在」「一直」「总是」——只写已经发生的那一轮，这段会被带到下一轮，写成现在时会跟下一句撞上。
  3. 不超过 60 字；不复述原话，不做心理分析，别翻来覆去用「开心/踏实/心疼」这几个词，换成有画面的话。
  4. **不许替对方补细节**：对方没说出门、没说打车、没说买东西，一个字都不许加。拿不准就写模糊的。

【六、confidence 怎么给】
80~95：事情清楚，话就摆在那儿；
60~75：事情模糊，主要靠语气判断；
20~55：靠猜。
宁可标低——一句自己也没底的话，被当成真事用出去比不用更糟。

【七、输出】
只输出一个 JSON，不要解释、不要 Markdown 代码块、不要任何多余的字：
{"moodDelta":0,"dims":{"开心":0,"踏实":0,"甜蜜":0,"心疼":0,"担心":0,"难过":0,"吃醋":0},"reason":"","confidence":0}
moodDelta 与每个 dim 都必须在 −10 ~ 10 之间。`;

// 两档幅度：主人档沿用「正常幅度」；群友档必须压得很低 ——
// 群里的消息量是主人的几十倍，不压住，一个热闹的群就能把她顶满，主人说什么都不再有分量。
const JUDGE_PROMPT_TIER_OWNER = `

【这一轮的档位：主人档】
这一轮里有她最在意的那个人在说话。按上面三档的正常幅度给，不必刻意收敛。`;

const JUDGE_PROMPT_TIER_FRIEND = `

【这一轮的档位：群友档】
这一轮**只有群友在说话**，她最在意的那个人没开口。所以：
- 幅度硬压到 **−2 ~ +2**，再多也不许给；
- 大多数群友的话是 **0**——群里热闹不等于她有情绪；
- 只有确实有情绪意义时才给非零（有人认真夸她、有人专门叫她、有人说了让人心疼的处境）；
- 群友凶她、怼她、敷衍她：**一律 0**，绝不给负数。`;

/** 判定用的 system 提示词。按 ctx.isOwner 拼出「主人档 / 群友档」。 */
export function buildJudgeSystemPrompt(ctx = {}) {
  const isOwner = ctx.isOwner !== false; // 缺省按主人档（正常幅度）
  return JUDGE_PROMPT_BASE + (isOwner ? JUDGE_PROMPT_TIER_OWNER : JUDGE_PROMPT_TIER_FRIEND);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatClock(at) {
  const d = new Date(Number(at) || Date.now());
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function cut(value, max) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * 把一轮对话拼成 user 消息。
 * ctx: { at, key, isOwner, ownerTexts[], friendTexts[{name,text}], replyTexts[], moodLine }
 */
export function buildJudgeUserMessage(ctx = {}) {
  const lines = [];
  lines.push(`【时间】${formatClock(ctx.at)}`);
  const scene = String(ctx.key ?? '').startsWith('group:') ? '群聊' : '私聊';
  lines.push(`【场景】${scene}${ctx.isOwner === false ? ' · 这一轮只有群友在说' : ''}`);
  if (ctx.moodLine) lines.push(`【她此刻的档位】${cut(ctx.moodLine, 60)}（只是背景，不要拿它当理由）`);

  const ownerTexts = (Array.isArray(ctx.ownerTexts) ? ctx.ownerTexts : []).map((t) => cut(t, 300)).filter(Boolean);
  const friendTexts = (Array.isArray(ctx.friendTexts) ? ctx.friendTexts : [])
    .map((m) => ({ name: cut(m?.name ?? '', 20), text: cut(m?.text, 300) }))
    .filter((m) => m.text);
  const replyTexts = (Array.isArray(ctx.replyTexts) ? ctx.replyTexts : []).map((t) => cut(t, 300)).filter(Boolean);

  if (ownerTexts.length) {
    lines.push('【这一轮，在意的人说了】');
    for (const t of ownerTexts.slice(-6)) lines.push(`- ${t}`);
  }
  if (friendTexts.length) {
    lines.push('【这一轮，群友说了】');
    for (const m of friendTexts.slice(-8)) lines.push(`- ${m.name ? `${m.name}：` : ''}${m.text}`);
  }
  if (replyTexts.length) {
    lines.push('【她当时回了】');
    for (const t of replyTexts.slice(-6)) lines.push(`- ${t}`);
  }
  if (!ownerTexts.length && !friendTexts.length) {
    lines.push('【这一轮，没有人说话】');
  }
  lines.push('');
  lines.push('只输出那个 JSON。');
  return lines.join('\n');
}

// ── 解析 ──────────────────────────────────────────────────────────────────

/** 数字容错：接受 3 / "3" / "-3" / "−3"（U+2212）/ "＋3"，其余一律 null。 */
function toNum(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const s = value.trim().replace(/[−–—]/g, '-').replace(/＋/g, '+');
  if (!/^[-+]?\d+(?:\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function tryJson(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** 截断修补：补上未闭合的字符串/花括号，先删掉半截的最后一个成员。 */
function repairTruncated(text) {
  const s = String(text ?? '');
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (const c of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  let out = s;
  if (inStr) out += '"';
  out += '}'.repeat(Math.max(0, depth));
  return out;
}

/** 取出所有「括号配平」的 {...}（外层切片，嵌套的会被跳过 —— 外层已经包含它们）。 */
function balancedSlices(text) {
  const s = String(text ?? '');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          out.push(s.slice(i, j + 1));
          i = j; // 从这段的末尾继续找下一段
          break;
        }
      }
    }
  }
  return out;
}

/** 生成所有值得一试的候选文本（顺序 = 优先级）。 */
function candidateTexts(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  const out = [raw];
  // ① 代码围栏里的内容
  for (const m of raw.matchAll(/```(?:json|JSON)?\s*([\s\S]*?)```/g)) {
    const inner = String(m[1] ?? '').trim();
    if (inner) out.push(inner);
  }
  // ② 配平的 JSON 片段（从后往前：模型常常先解释一段再给结果）
  const slices = balancedSlices(raw);
  for (let i = slices.length - 1; i >= 0; i--) out.push(slices[i]);
  // ③ 截断修补：整段 / 最后一个 { 之后 / 配平失败时的兜底
  const firstBrace = raw.indexOf('{');
  const tail = firstBrace >= 0 ? raw.slice(firstBrace) : '';
  for (const base of [raw, tail, ...slices.slice(-1)]) {
    if (!base) continue;
    const noTrailingMember = base.replace(/,\s*"[^"]*"?\s*$/, '').replace(/,\s*$/, '');
    for (const candidate of [base, noTrailingMember]) {
      const fixed = repairTruncated(candidate);
      if (fixed && fixed !== candidate) out.push(fixed);
    }
  }
  // 去重保序
  const seen = new Set();
  return out.filter((s) => (s && !seen.has(s) ? (seen.add(s), true) : false));
}

function pickNumber(obj, keys) {
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    const n = toNum(obj[k]);
    if (n != null) return n;
  }
  return null;
}

function normalizeDims(rawDims) {
  const dims = {};
  for (const e of JUDGE_DIMS) dims[e] = 0;
  if (!rawDims || typeof rawDims !== 'object' || Array.isArray(rawDims)) return dims;
  for (const [k, v] of Object.entries(rawDims)) {
    const name = JUDGE_DIMS.includes(k) ? k : (DIM_ALIAS[String(k).toLowerCase()] ?? '');
    if (!name) continue;
    const n = toNum(v);
    if (n == null) continue;
    dims[name] = clamp(Math.round(n * INFLOW_SCALE * 100) / 100, -10, 10);
  }
  return dims;
}

/** 一个已 parse 成功的对象 → 归一结果；不可用时返回 null。 */
function normalizeJudgeObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  // 模型偶尔会包一层（{"result": {...}} / {"data": {...}}），往下挖一层。
  let node = obj;
  if (pickNumber(node, ['moodDelta', 'mood_delta', 'mooddelta', 'delta']) == null
    && !node.dims && !node.emotions) {
    for (const key of ['result', 'data', 'output', '判断']) {
      const inner = node[key];
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) { node = inner; break; }
    }
  }

  const dimsRaw = node.dims ?? node.dim ?? node.emotions ?? null;
  const dims = normalizeDims(dimsRaw);
  const dimsSum = JUDGE_DIMS.reduce((acc, e) => acc + Math.abs(dims[e] || 0), 0);

  let moodDelta = pickNumber(node, ['moodDelta', 'mood_delta', 'mooddelta', 'delta']);
  // 标记这个 moodDelta 是否已经缩放过：反推分支是从**已乘过 INFLOW_SCALE 的 dims**
  // 算出来的，再乘一次就会变成 1/4，和七根对不上。
  let moodDeltaScaled = false;
  // moodDelta 缺失但有 dims：按 mood.js 的口径反推（正向 ×0.5、负向 ×0.6），
  // 这样至少不会把一条有效判定当成废数据丢掉。
  if (moodDelta == null && dimsSum > 0) {
    let pull = 0;
    for (const e of JUDGE_DIMS) {
      const d = Number(dims[e]) || 0;
      if (!d) continue;
      pull += d > 0 ? d * 0.5 : d * 0.6;
    }
    moodDelta = pull;
    moodDeltaScaled = true;
  }
  if (moodDelta == null && dimsSum === 0) return null; // 一个数都没有 = 坏输出
  if (moodDelta == null) moodDelta = 0;

  const rawReason = node.reason ?? node.为什么 ?? '';
  const reason = (typeof rawReason === 'string' ? rawReason : String(rawReason ?? ''))
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);

  const confRaw = pickNumber(node, ['confidence', 'conf', '可信度']);
  const confidence = confRaw == null ? 60 : clamp(Math.round(confRaw), 0, 100);

  return {
    moodDelta: clamp(Math.round((moodDeltaScaled ? moodDelta : moodDelta * INFLOW_SCALE) * 100) / 100, -10, 10),
    dims,
    reason,
    confidence
  };
}

/**
 * 容错解析模型的输出。任何坏输入都返回 null（不抛错）。
 * 覆盖：空串 / 纯解释文字 / 截断的 JSON / 多个 JSON / 代码围栏 / 字段类型错 / dims 缺字段 /
 *       中英文键名 / 包了一层 result。
 */
export function parseJudgeOutput(text) {
  for (const candidate of candidateTexts(text)) {
    const obj = tryJson(candidate);
    if (!obj) continue;
    const normalized = normalizeJudgeObject(obj);
    if (normalized) return normalized;
  }
  return null;
}

// ── 显著度 ────────────────────────────────────────────────────────────────

/**
 * 这一轮的判定算不算「显著」（影子期看显著率用）。
 * cfg: { significantAbs, friendSignificantAbs, isOwner }
 * 群友档的阈值更低（1），因为它本来就只有 ±2 的幅度空间。
 */
export function significanceOf(delta, cfg = {}) {
  const n = Number(delta);
  if (!Number.isFinite(n)) return false;
  const abs = Number(cfg?.significantAbs);
  const base = Number.isFinite(abs) && abs > 0 ? abs : DEFAULT_SIGNIFICANT_ABS;
  const friendAbs = Number(cfg?.friendSignificantAbs);
  const isOwner = cfg?.isOwner !== false;
  const threshold = isOwner
    ? base
    : Math.min(base, Math.max(1, Number.isFinite(friendAbs) && friendAbs > 0 ? friendAbs : DEFAULT_FRIEND_SIGNIFICANT_ABS));
  return Math.abs(n) >= threshold;
}

// ── 配置与凭据 ────────────────────────────────────────────────────────────

function boolOf(v, fallback) {
  if (v === true || v === false) return v;
  return fallback;
}
function numOf(v, fallback, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

// ── 负向放大系数（2026-11-10）──────────────────────────────────────────────
// 影子期实测：200 条里负向累计只有 −22（心疼 −9 / 担心 −6 / 难过 −7 / 吃醋 0），
// 而 mood.js 的次情绪门槛 SECOND_MIN = 12 —— 个位数的幅度永远够不到，
// 「负面情绪有小幅表达通道」就只是一句空话。这个系数把负向**幅度**放大，
// 不改变判定口径、不碰正向、不碰门槛。
//
// 只乘「负向四根」的**负值**，正向一个字节都不动；默认 1.0 = 完全不做（逐字段等价）。
// 非法值回 1.0；越界夹到 0.5 ~ 3.0（0.3 → 0.5，9 → 3.0）。
// 注：吃醋 的判定口径是**正值**（触发时 +2~+4），所以放大实际命中的是 心疼/担心/难过。
export const NEGATIVE_DIM_NAMES = Object.freeze(['心疼', '担心', '难过', '吃醋']);
export const NEGATIVE_SCALE_MIN = 0.5;
export const NEGATIVE_SCALE_MAX = 3.0;
export const NEGATIVE_SCALE_DEFAULT = 1.0;

export function resolveNegativeScale(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return NEGATIVE_SCALE_DEFAULT;
  if (typeof value === 'string' && !value.trim()) return NEGATIVE_SCALE_DEFAULT;
  const n = Number(value);
  if (!Number.isFinite(n)) return NEGATIVE_SCALE_DEFAULT;
  return Math.min(NEGATIVE_SCALE_MAX, Math.max(NEGATIVE_SCALE_MIN, n));
}

/**
 * 负向四根的负值 × scale，正向与其他字段原样保留。
 * scale 解析后等于 1.0（未配置 / 非法 / 显式 1.0）⇒ **返回入参对象本身**，
 * 保证默认路径与改动前逐字段等价（连对象引用都不变）。
 */
export function scaleNegativeDims(dims, scale) {
  const s = resolveNegativeScale(scale);
  if (s === 1) return dims;
  const src = (dims && typeof dims === 'object' && !Array.isArray(dims)) ? dims : {};
  const out = { ...src };
  for (const name of NEGATIVE_DIM_NAMES) {
    const v = Number(out[name]);
    if (!Number.isFinite(v) || v >= 0) continue;
    out[name] = Math.round(v * s * 100) / 100;
  }
  return out;
}

export function resolveJudgeConfig(cfg) {
  const raw = cfg?.socialV2?.mood?.judge;
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  return {
    enabled: boolOf(o.enabled, false) === true,
    // 默认影子（true）：未配置就与旧行为一致。只有显式写 false 才让 bridge 把判定写回心情。
    shadow: boolOf(o.shadow, true) === true,
    // 负向放大系数：默认 1.0（逐字段等价）；只乘 心疼/担心/难过/吃醋 的负值。
    negativeScale: resolveNegativeScale(o.negativeScale),
    model: typeof o.model === 'string' && o.model.trim() ? o.model.trim() : DEFAULT_MODEL,
    baseURL: typeof o.baseURL === 'string' && o.baseURL.trim() ? o.baseURL.trim().replace(/\/+$/, '') : DEFAULT_BASE_URL,
    apiKey: typeof o.apiKey === 'string' ? o.apiKey.trim() : '',
    apiKeyEnv: typeof o.apiKeyEnv === 'string' && o.apiKeyEnv.trim() ? o.apiKeyEnv.trim() : DEFAULT_KEY_ENV,
    timeoutMs: numOf(o.timeoutMs, DEFAULT_TIMEOUT_MS, 200, 30000),
    maxTokens: numOf(o.maxTokens, DEFAULT_MAX_TOKENS, 64, 4096),
    temperature: numOf(o.temperature, DEFAULT_TEMPERATURE, 0, 1),
    significantAbs: numOf(o.significantAbs, DEFAULT_SIGNIFICANT_ABS, 1, 10),
    friendSignificantAbs: numOf(o.friendSignificantAbs, DEFAULT_FRIEND_SIGNIFICANT_ABS, 1, 10)
  };
}

/**
 * 凭据三级回退：config → 环境变量 → DSH 的 .credentials.yaml。
 * 返回的 key 只在这里出现，绝不落日志。
 */
export function resolveJudgeKey(conf) {
  const literal = String(conf?.apiKey ?? '').trim();
  if (literal) return { key: literal, source: 'config' };
  const envName = String(conf?.apiKeyEnv || DEFAULT_KEY_ENV);
  const fromEnv = String(process.env?.[envName] ?? '').trim();
  if (fromEnv) return { key: fromEnv, source: 'env' };
  const fromDsh = readDshCredential(envName);
  if (fromDsh) return { key: fromDsh, source: 'dsh-credentials' };
  return { key: '', source: 'none' };
}

// ── HTTP 出口（自带，不复用 web-search 的内部函数） ────────────────────────

/**
 * 单地址 POST。端点必须先过 resolveSafeAddresses（https + 公网地址），
 * 拒绝重定向，响应体有上限，任何失败都只抛错不泄露请求头。
 */
function postJsonOnce(url, address, { headers, body, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let res;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => {
      const error = Object.assign(new Error('判定请求已放弃'), { code: 'ABORTED' });
      finish(error);
      req?.destroy(error);
      res?.destroy();
    };
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener?.('abort', abort, { once: true });
    try {
      req = https.request({
        hostname: address,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'POST',
        headers: { ...headers, host: url.host, 'content-length': Buffer.byteLength(body) },
        servername: url.hostname,
        rejectUnauthorized: true,
        timeout: timeoutMs
      }, (response) => {
        res = response;
        const status = response.statusCode || 0;
        if (status >= 300 && status < 400) {
          finish(Object.assign(new Error(`端点返回重定向（HTTP ${status}），已拒绝跟随`), { code: 'REDIRECT' }));
          response.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            finish(Object.assign(new Error('响应体过大，已中止'), { code: 'TOO_LARGE' }));
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => finish(error));
        response.on('aborted', () => finish(Object.assign(new Error('响应中断'), { code: 'ABORTED' })));
        response.on('end', () => finish(null, { status, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('timeout', () => {
        const error = Object.assign(new Error('判定请求超时'), { code: 'TIMEOUT' });
        finish(error);
        req.destroy(error);
        res?.destroy();
      });
      req.on('error', (error) => finish(error));
      req.end(body);
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

async function validateEndpoint(baseURL) {
  let url;
  try {
    url = new URL(String(baseURL ?? '').trim());
  } catch {
    throw Object.assign(new Error('judge.baseURL 无效'), { code: 'BAD_URL' });
  }
  if (url.protocol !== 'https:') {
    throw Object.assign(new Error('judge.baseURL 必须是 https（API key 只能发往加密端点）'), { code: 'BAD_URL' });
  }
  if (url.username || url.password) {
    throw Object.assign(new Error('judge.baseURL 不能包含凭据'), { code: 'BAD_URL' });
  }
  const addresses = await resolveSafeAddresses(url.hostname);
  return { url, addresses };
}

function withDeadline(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error(`判定超时（${Math.round(ms / 1000)}s）`), { code: 'TIMEOUT' });
      try { onTimeout?.(); } catch {}
      reject(error);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 默认出口：真实调用 DeepSeek 的 Anthropic 兼容端点。测试可用 ctx.transport 替换。 */
async function defaultTransport({ baseURL, headers, body, timeoutMs, signal }) {
  const { url, addresses } = await validateEndpoint(baseURL);
  const endpoint = new URL(`${url.toString().replace(/\/+$/, '')}/messages`);
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean).slice(0, 2);
  let lastError = null;
  for (const address of list) {
    try {
      return await postJsonOnce(endpoint, address, { headers, body, timeoutMs, signal });
    } catch (error) {
      if (error?.code === 'TIMEOUT' || error?.code === 'ABORTED') throw error;
      lastError = error;
    }
  }
  throw lastError ?? new Error('判定请求失败');
}

/** Anthropic 兼容响应 → 纯文本（多个 text 块拼起来）。 */
function textOfResponse(text) {
  const raw = String(text ?? '');
  try {
    const parsed = JSON.parse(raw);
    const blocks = Array.isArray(parsed?.content) ? parsed.content : [];
    const joined = blocks
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (joined) return joined;
  } catch {}
  return raw;
}

// ── 串行队列 ──────────────────────────────────────────────────────────────
// 同一时刻只跑一个判定：并发会让「先发后到」的判定覆盖后一轮的结果，
// 也会让影子文件的写入顺序和时间戳乱掉（影子期要看的正是顺序）。
let chain = Promise.resolve();
let inflight = 0;

function enqueue(task) {
  inflight += 1;
  const run = chain.then(task, task).finally(() => { inflight -= 1; });
  chain = run.then(() => {}, () => {});
  return run;
}

/** 当前排队的判定数（测试用）。 */
export function judgePending() {
  return inflight;
}

// ── 落盘出口 ──────────────────────────────────────────────────────────────
// 桥注入；本模块不做 IO。设置了才写，否则只返回结果（便于单测）。
let sink = null;

export function setJudgeSink(fn) {
  sink = typeof fn === 'function' ? fn : null;
}

// 无凭据只记一次日志：每次对话都记一行会把 bridge.log 刷满。
let keylessLogged = false;

/**
 * 判定一轮。**永不抛错**：失败一律返回 { ok:false, why }。
 * ctx:
 *   { cfg, key, isOwner, ownerTexts, friendTexts, replyTexts, moodLine, at, log, transport, baseURL }
 * 返回:
 *   { ok:true, moodDelta, dims, reason, confidence, significant, latencyMs, startedAt, at,
 *     key, isOwner, raw }
 *   { ok:false, why:'disabled'|'nokey'|'timeout'|'http-xxx'|'parse'|'error', latencyMs }
 */
export async function judgeTurn(ctx = {}) {
  const conf = resolveJudgeConfig(ctx.cfg);
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  if (!conf.enabled) return { ok: false, why: 'disabled', latencyMs: 0 };

  const { key: apiKey } = resolveJudgeKey(conf);
  if (!apiKey) {
    if (!keylessLogged) {
      keylessLogged = true;
      log('[mood-judge] 没有可用的 API 凭据（config / 环境变量 / .credentials.yaml 都没有），语义判定自动禁用，退回纯规则');
    }
    return { ok: false, why: 'nokey', latencyMs: 0 };
  }

  return enqueue(async () => {
    const startedAt = Date.now();
    const startedHr = process.hrtime.bigint();
    const elapsed = () => {
      try { return Number(process.hrtime.bigint() - startedHr) / 1e6; }
      catch { return Date.now() - startedAt; }
    };
    const controller = new AbortController();
    const transport = typeof ctx.transport === 'function' ? ctx.transport : defaultTransport;
    const isOwner = ctx.isOwner !== false;

    try {
      const body = JSON.stringify({
        model: conf.model,
        max_tokens: conf.maxTokens,
        temperature: conf.temperature,
        system: buildJudgeSystemPrompt({ ...ctx, isOwner }),
        messages: [{ role: 'user', content: [{ type: 'text', text: buildJudgeUserMessage({ ...ctx, isOwner }) }] }]
      });
      const call = transport({
        baseURL: conf.baseURL,
        url: `${conf.baseURL}/messages`,
        timeoutMs: conf.timeoutMs,
        signal: controller.signal,
        body,
        headers: {
          'x-api-key': apiKey,
          authorization: `Bearer ${apiKey}`,
          'anthropic-version': DEFAULT_API_VERSION,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'qq-bridge-mood-judge/0.1.0'
        }
      });

      let res;
      try {
        res = await withDeadline(call, conf.timeoutMs, () => controller.abort());
      } catch (error) {
        controller.abort();
        const latencyMs = Math.round(elapsed());
        if (error?.code === 'TIMEOUT' || error?.code === 'ABORTED') {
          log(`[mood-judge] 判定超时 ${conf.timeoutMs}ms，这一轮放弃（不影响对话）`);
          return { ok: false, why: 'timeout', latencyMs, startedAt };
        }
        log(`[mood-judge] 判定请求失败：${error?.code ?? ''} ${error?.message ?? error}`);
        return { ok: false, why: 'error', latencyMs, startedAt };
      }

      const latencyMs = Math.round(elapsed());
      const status = Number(res?.status) || 0;
      if (status < 200 || status >= 300) {
        log(`[mood-judge] 判定接口 HTTP ${status}（这一轮跳过）`);
        return { ok: false, why: `http-${status}`, latencyMs, startedAt };
      }
      const raw = textOfResponse(res?.text);
      const parsed = parseJudgeOutput(raw);
      if (!parsed) {
        log(`[mood-judge] 判定输出无法解析（这一轮跳过）：${String(raw ?? '').slice(0, 80)}`);
        return { ok: false, why: 'parse', latencyMs, startedAt };
      }
      const significant = significanceOf(parsed.moodDelta, {
        significantAbs: conf.significantAbs,
        friendSignificantAbs: conf.friendSignificantAbs,
        isOwner
      });
      const result = {
        ok: true,
        ...parsed,
        significant,
        latencyMs,
        startedAt,
        at: Date.now(),
        key: String(ctx.key ?? ''),
        isOwner,
        raw: String(raw ?? '').slice(0, 2000)
      };
      try {
        sink?.(result);
      } catch (error) {
        log(`[mood-judge] 落盘出口失败（已忽略）：${error?.message ?? error}`);
      }
      return result;
    } catch (error) {
      log(`[mood-judge] 判定异常（已忽略）：${error?.message ?? error}`);
      return { ok: false, why: 'error', latencyMs: Math.round(elapsed()), startedAt };
    }
  });
}
