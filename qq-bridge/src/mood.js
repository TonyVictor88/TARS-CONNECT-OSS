/**
 * 情绪模型（2026-10-26 V 定：替换原来的 valence/energy/patience 三连续值）。
 *
 * 设计取自「七根情绪 + 五档总心情」，但我们按自己的场景做了取舍：
 *   七种情绪  开心 踏实 甜蜜 心疼 担心 难过 吃醋   各自 0~100，
 *             **单根半衰期 90 分钟（负向四根 45 分钟，见 NEGATIVE_HALF_LIFE_MINUTES）**
 *   总心情    0~100，**半衰期 2 小时**，向基线 50 回归 —— 一次起伏能挂小半天，但不背到第二天
 *              （2026-11-10 二轮从 6 小时降下来：6 小时会让上一轮的 100 分垫一整天，
 *                200 条回放里 147 条落在「欢喜」；见 TOTAL_HALF_LIFE_HOURS 处的推导）
 *   硬规矩    **只有 心疼 / 担心 / 难过 能拉低总心情**。
 *             被怼、被嫌、被冷落 —— 一律不许因此掉心情；被夸别人的话刺激，吃醋最多 +8。
 *             这条防的是「她因为被怼而阴阳你」，比行为层的『傲的分寸』更根本。
 *
 * 纯函数，不做 IO —— 落盘与限频由 bridge 负责。
 */

export const EMOTIONS = Object.freeze(['开心', '踏实', '甜蜜', '心疼', '担心', '难过', '吃醋']);
export const BACKGROUND_EMOTIONS = Object.freeze(['开心', '踏实']);
export const FOREGROUND_EMOTIONS = Object.freeze(['甜蜜', '心疼', '担心', '吃醋', '难过']);
export const BG_BASELINE = Object.freeze({ 开心: 25, 踏实: 30 });
export const BG_SOFT_CAP = 65;
export const BG_SOFT_GAMMA = 1.5;
export const FOREGROUND_THRESHOLDS = Object.freeze({
  吃醋: 10,
  心疼: 12,
  担心: 12,
  难过: 12,
  甜蜜: 18,
});
// 唯一允许「拉低总心情」的情绪：都是「为对方或为自己难过」，不是「被冒犯」
export const NEGATIVE_ALLOWED = Object.freeze(['心疼', '担心', '难过']);
// 总心情的「基线」：没有互动时会朝它回落的稳态值。
//
// 2026-11-03 V 曾定 50 → 55：那时进水是 0.25/分、半衰期 6 小时，一天的中位数在 87，
// 55 只是被淹没在饱和里的"地板"，抬到 55 并不会让谁真的变沉。
// 2026-11-10 二轮改回 50：进水降到 0.16、半衰期降到 2 小时之后，同样 200 条回放的稳态
// 中位数是 66（区间 50~84）。基线留在 55 会把「平常」整体抬到 65~70 —— 等于把「不错」
// 当成日常，五档又退化成两档。50 是「平常」这一档的中线，留出了向上 30 分、
// 向下 0 分的行程，才有起伏可言。
// ⚠️ 改这里会同时影响：新建心情的初始值(:43)、衰减目标(:82)、缺失值的兜底(:126)。
export const TOTAL_BASE = 50;
// 2026-11-10 二轮：6 → 2 小时。判据不是手感，是回放的「进水/出水」平衡：
//   这份快照 21.7 小时里塞了 200 轮判定（间隔中位数 0.7 分钟），正向总量 Σ|v| = 382 分；
//   × PULL 0.16 ⇒ 一天往 total 里灌 +61 分。半衰期 h 下的稳态抬升 ≈ 61 × h / 21.7 / ln2：
//     h=6 ⇒ +24 分（叠在 50 上就是 74，再叠当天的峰值必然贴顶）
//     h=2 ⇒ +8 分（叠在 50 上 ⇒ 58 的"底"，单个高峰再抬到 80~84）
//   （上一版 PULL 0.25、h=6：一天灌 +95 分、稳态抬升 +38 ⇒ 均值 87.8、45 条顶 100。）
// 6 小时还意味着旧的 100 分要一天才散完 —— 回放起点就是 100，于是"改完之后"看着仍然很热。
// 2 小时让旧账 8 小时清零，峰值 4 小时回到基线：白天能有两三个来回。
// 代价是"隔一夜还留着余温"没有了；这是刻意的取舍 —— 余温留到第二天，就等于永远贴着上限。
export const TOTAL_HALF_LIFE_HOURS = 2;
export const EMOTION_HALF_LIFE_MINUTES = 90;
export const EMOTION_MAX = 100;
export const JEALOUSY_CAP = 8;

// ── 情绪物理参数：上升 1/3、下降 2 倍（2026-11-10 V 定）───────────────────
// 原话：「难过的上升速度是三分之一，下降速度是两倍（对比正向）」。
//
// 两条一起改，方向一致（都让负面"轻"）：
//   ① 拉 total 的权重   负向 = 正向的 1/3 ⇒ 同样幅度的事件，开心比难过重三倍
//   ② 半衰期            负向 = 正向的 1/2 ⇒ 45 分钟 vs 90 分钟，散得快两倍
// 于是负面只能"轻轻挂一会儿"，不会越聊越丧；但它们仍然真实存在，够得着
// 次情绪的门槛（SECOND_MIN=12）时照样进 prompt —— 见底部 NEGATIVE_HINTS。
//
// ⚠️ 2026-11-10 晚 V 定「所有加速再放缓一倍」：正向拉动 0.5 → 0.25（进水量减半），
// 负向是表达式 POSITIVE_PULL / 3，自动跟着变 ⇒ 0.0833，比值仍是 3 : 1。
// 只动「进」，不碰「出」：三个半衰期与 TOTAL_BASE 全部原样（见上）。
//
// ⚠️ 2026-11-10 二轮（V 授权「你调整一版合适的数值」）：0.25 → 0.16，同时把"出"也调了
// （TOTAL_HALF_LIFE_HOURS 6 → 2、TOTAL_BASE 55 → 50）。为什么不是继续只砍进水：
//   只砍进水时，中位数对 PULL 近乎线性 —— 要把中位从 87.8 压到 72 以下，PULL 得压到 0.06
//   左右，那时最强的一轮（Σ|v|=8）只推 +0.48 分，一天的正向总量 +23 分，等于"怎么聊都不动"。
//   而回放显示真正的堵点是 6 小时半衰期把旧账垫住了，所以这一轮把两侧一起调。
// 0.16 的落点：最强的一轮 +1.28 分（< 单条跳变上限 2.5），一天 +61 分，配合 2 小时
// 半衰期 ⇒ 稳态中位 66、峰值 84、低谷 50，200 条回放覆盖「平常/不错/欢喜」三档。
export const POSITIVE_PULL = 0.16;
export const NEGATIVE_PULL = POSITIVE_PULL / 3; // ≈ 0.0533
export const NEGATIVE_HALF_LIFE_MINUTES = EMOTION_HALF_LIFE_MINUTES / 2; // 45

// 负向四根：心疼 / 担心 / 难过 / 吃醋 —— 衰减走 NEGATIVE_HALF_LIFE_MINUTES。
// ⚠️ 与 NEGATIVE_ALLOWED 不是一回事：那三根是「能拉低总心情」的，吃醋不在其中
// （吃醋只往上走、另有 JEALOUSY_CAP=8）。这里问的是「哪几根属于负性情绪」，
// 吃醋是负性情绪，所以它按负向物理散。
const NEGATIVE_EMOTIONS = Object.freeze(['心疼', '担心', '难过', '吃醋']);

// ── 分段衰减曲线（2026-11-04 V 定）──────────────────────────────────────────
// 原话：「情绪这块建议 30 分钟内回落速度不变，30 分钟后 3 倍，60 分钟后 2 倍，
//        直到 75，然后一路正常回到设定值」。
//
// 以 **total** 为准，elapsedMin = 距「上次情绪被推高（bump）」的分钟数：
//   ① total <= slowThreshold(75)  ⇒ 1×   ← 最高优先级：一旦回到 75 以下就正常回落，
//                                          不管已经过了多久
//   ② elapsedMin <= 30            ⇒ 1×
//   ③ elapsedMin <= 60            ⇒ 3×（fastMult，加速把余温甩掉）
//   ④ 其余                        ⇒ 2×（midMult）
//
// 倍率乘在「有效经过时间」上：加速 = 让这段时间"看起来更长"。总分与七根分项**必须**
// 用同一个 effectiveMinutes，否则总分和分项会脱节、加起来对不上。
//
// 数字不写死在 decay 里：脚本/console 想调就传第三个参数（见 decay 的 curve 形参），
// 缺省用这份常量，与 TOTAL_HALF_LIFE_HOURS 等既有常量的风格一致。
export const MOOD_DECAY_CURVE = Object.freeze({
  fastAfterMin: 30,
  fastMult: 3,
  midAfterMin: 60,
  midMult: 2,
  slowThreshold: 75
});

/** 补齐/校验曲线参数：任何一项非法（NaN、null、负数）都回落到 MOOD_DECAY_CURVE。 */
function resolveDecayCurve(curve) {
  const src = curve && typeof curve === 'object' ? curve : {};
  const pick = (key, lo) => {
    const n = Number(src[key]);
    return Number.isFinite(n) && n >= lo ? n : MOOD_DECAY_CURVE[key];
  };
  return {
    fastAfterMin: pick('fastAfterMin', 0),
    fastMult: pick('fastMult', 1),
    midAfterMin: pick('midAfterMin', 0),
    midMult: pick('midMult', 1),
    slowThreshold: pick('slowThreshold', 0)
  };
}

/**
 * 分段衰减倍率。total 用的是**衰减前**的值 —— 否则会出现「这次算完才降到 75 以下，
 * 下次才停」的滞后。
 */
export function decayMultiplier(totalBefore, elapsedMin, curve = MOOD_DECAY_CURVE) {
  const c = resolveDecayCurve(curve);
  if (!(Number(totalBefore) > c.slowThreshold)) return 1; // 降到 75 及以下 ⇒ 一路正常
  const elapsed = Number(elapsedMin);
  if (!(elapsed > c.fastAfterMin)) return 1;
  if (elapsed <= c.midAfterMin) return c.fastMult;
  return c.midMult;
}

// 边际递减（2026-11-03）：人对同一种刺激会钝化 —— 第一条最有效，连发越多越淡。
// 曲线：weight(n) = 1 / (1 + STEP * (n - 1))，n 是连续第几条（从 1 开始）
//   n=1  → 1.00   （完全生效）
//   n=10 → 0.198  （约五分之一）
// 下限 0.15：人不会完全麻木，长期聊天仍有一点正向。
export const CALLOUT_DECAY_STEP = 0.45;
export const CALLOUT_MIN_WEIGHT = 0.15;

export function calloutWeight(streak) {
  const n = Math.max(1, Math.floor(Number(streak) || 1));
  return Math.max(CALLOUT_MIN_WEIGHT, 1 / (1 + CALLOUT_DECAY_STEP * (n - 1)));
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function createMood(now = Date.now()) {
  const emotions = {};
  for (const e of EMOTIONS) emotions[e] = 0;
  emotions['踏实'] = 30; // 默认有一点底子，不然一开局就是空壳
  return { emotions, total: TOTAL_BASE, updatedAt: now, lastSetAt: 0, watch: null };
}

export function isNewShape(m) {
  return !!m && typeof m === 'object' && m.emotions && typeof m.emotions === 'object' && typeof m.total === 'number';
}

/** 老结构 {valence,energy,patience}（0~1）→ 新结构。只为不丢历史状态，不追求精确。 */
export function migrate(old, now = Date.now()) {
  const m = createMood(now);
  if (!old || typeof old !== 'object') return m;
  const v = Number(old.valence);
  const e = Number(old.energy);
  if (Number.isFinite(v)) {
    m.total = clamp(Math.round(v * 100), 0, EMOTION_MAX);
    // 心情好 → 开心/踏实，心情差 → 难过一点
    if (v >= 0.5) {
      m.emotions['开心'] = clamp(Math.round((v - 0.5) * 160), 0, EMOTION_MAX);
      m.emotions['踏实'] = clamp(30 + Math.round((v - 0.5) * 100), 0, EMOTION_MAX);
    } else {
      m.emotions['难过'] = clamp(Math.round((0.5 - v) * 120), 0, EMOTION_MAX);
    }
  }
  if (Number.isFinite(e) && e >= 0.7) m.emotions['开心'] = clamp(m.emotions['开心'] + 10, 0, EMOTION_MAX);
  if (old.lastSetAt) m.lastSetAt = Number(old.lastSetAt) || 0;
  return m;
}

// ── 时段基调（2026-11-13 V 定：情绪跟着**系统钟**走，不是在线时间）──────────────
// 原话：「情绪要跟着系统时间走，不是在线时间；它是客观的值；再给个开关。」
//
// 为什么需要它：原来的「时间」只来自 updatedAt，而 bump 会把 updatedAt 直接推到现在
// （时间洞，见 bump 开头）。于是离线一整夜等于没发生，真正在影响心情的只剩「在线多久」。
// 除了补上那段真实时间，再给一层只读系统钟的客观底色：
//
//   hour   phase  totalBias  decayMult  hint
//   0–5    深夜   −6         1.25       困，懒得动
//   6–8    清晨    0         1.00       刚醒
//   9–18   白天   +2         0.95       （无）
//   19–23  晚上   +4         0.90       （无）
//
// 边界一律 >= / < 显式写，不靠数组索引 —— 以后加档不用重算下标。
// 只读 new Date(now).getHours()（本地时区），不碰任何"在线时长"。
//
// ⚠️ 默认关闭：没被显式打开时，line() / decay() 的输出必须与改动前逐字节一致。
// 开关是模块级状态（不属于纯函数的入参），由 bridge 在启动或热更时设置。
let timeOfDayEnabled = false;

/** 打开/关闭时段调制。只认严格 true —— 传 '1'/'true'/1 一律当关，避免配置解析歧义。 */
export function setTimeOfDayEnabled(on) { timeOfDayEnabled = on === true; }
export function isTimeOfDayEnabled() { return timeOfDayEnabled; }

/**
 * 时段基调：只看系统时钟，与「在线多久」无关。
 * 返回 { phase, totalBias, decayMult, hint }，字段恒定，不会缺。
 */
export function timeOfDayBias(now = Date.now()) {
  const hour = new Date(now).getHours();
  if (hour >= 0 && hour < 6) return { phase: '深夜', totalBias: -6, decayMult: 1.25, hint: '困，懒得动' };
  if (hour >= 6 && hour < 9) return { phase: '清晨', totalBias: 0, decayMult: 1.0, hint: '刚醒' };
  if (hour >= 9 && hour < 19) return { phase: '白天', totalBias: 2, decayMult: 0.95, hint: '' };
  return { phase: '晚上', totalBias: 4, decayMult: 0.9, hint: '' };
}

/**
 * 时间衰减。单根情绪落向 0（正向 90 分钟半衰期、负向 45 分钟）；总心情 2 小时半衰期落向 50。
 * 回落速度按 MOOD_DECAY_CURVE 分段（见文件上方注释），倍率乘在「有效经过时间」上。
 * 返回是否真的动了（bridge 据此决定要不要落盘）。
 *   minutes   真实经过的分钟数（不是 effective）
 *   decayMult 本次用的分段倍率，方便日志排查（时段倍率另算，见下方 todMult）
 */
export function decay(m, now = Date.now(), curve = MOOD_DECAY_CURVE) {
  if (!isNewShape(m)) return { mood: m, changed: false, minutes: 0, decayMult: 1 };
  const last = Number(m.updatedAt) || now;
  const minutes = (now - last) / 60000;
  if (!(minutes >= 1)) return { mood: m, changed: false, minutes: 0, decayMult: 1 };

  // 距「上次情绪被推高」多久 —— 不能用 minutes：updatedAt 每次 decay 都刷新，
  // 拿不到"情绪是什么时候被推高的"。
  //
  // 只在「确实记录过 bump 时刻」时才允许加速；否则一律 1×。
  // 为什么不用 createdAt/updatedAt 回退：升级不该借机削老数据一刀 —— 没有 lastBumpAt
  // 只说明"不知道它什么时候被推高的"，不代表"它已经在高位挂很久"。这种一次性副作用
  // 最难排查（用户只会觉得"升级后她突然变冷淡了"）。
  const hasBumpAt = Number.isFinite(Number(m.lastBumpAt)) && Number(m.lastBumpAt) > 0;
  const elapsedMin = hasBumpAt ? Math.max(0, (now - Number(m.lastBumpAt)) / 60000) : 0; // 时钟回拨 ⇒ 0
  const totalBefore = Number(m.total) || 0;
  // elapsedMin=0 天然让 decayMultiplier 返回 1，显式短路是为了以后改阈值时不被踩坑。
  const decayMult = hasBumpAt ? decayMultiplier(totalBefore, elapsedMin, curve) : 1;

  // 时段调制：偏移**只加在使用点**，TOTAL_BASE 常量本身不动（它同时管初始值/兜底）。
  // 关掉时 tod 为 null，baseTotal === TOTAL_BASE、todMult === 1 —— 与改动前逐字节一致。
  const tod = timeOfDayEnabled ? timeOfDayBias(now) : null;
  const baseTotal = tod ? TOTAL_BASE + tod.totalBias : TOTAL_BASE;
  const todMult = tod ? tod.decayMult : 1;
  const effectiveMinutes = minutes * decayMult * todMult;

  const fTotal = Math.pow(0.5, effectiveMinutes / 60 / TOTAL_HALF_LIFE_HOURS);
  m.total = clamp(baseTotal + (totalBefore - baseTotal) * fTotal, 0, EMOTION_MAX);

  // 半衰期按情绪分档：负向四根散得更快（45 分钟），正向三根仍是 90 分钟。
  // effectiveMinutes 仍是同一个 —— 分段倍率的语义（"让这段时间看起来更长"）没变，
  // 变的只是每根自己挂多久，所以 total 与七根的口径不会脱节。
  const fPositive = Math.pow(0.5, effectiveMinutes / EMOTION_HALF_LIFE_MINUTES);
  const fNegative = Math.pow(0.5, effectiveMinutes / NEGATIVE_HALF_LIFE_MINUTES);
  for (const e of EMOTIONS) {
    const v = Number(m.emotions[e]) || 0;
    const f = NEGATIVE_EMOTIONS.includes(e) ? fNegative : fPositive;
    const base = Object.prototype.hasOwnProperty.call(BG_BASELINE, e) ? BG_BASELINE[e] : 0;
    m.emotions[e] = clamp(base + (v - base) * f, 0, EMOTION_MAX);
  }
  m.updatedAt = now; // 真实时间，不能写 effective —— 否则下次会重复加速
  return { mood: m, changed: true, minutes, decayMult };
}

/**
 * 施加情绪事件。events: [{ emotion, delta, reason }]
 * 返回 { applied, rejected } —— rejected 里带 why，便于日志排查「为什么她心情没降」。
 */
export function bump(m, events, now = Date.now()) {
  if (!isNewShape(m)) return { mood: m, applied: [], rejected: [] };
  // 先把「上一笔之后到此刻」的真实时间衰减掉，再施加新事件。
  // 否则下面 applied.length 时会把 updatedAt 直接推到现在，中间那段（可能是一整夜）
  // 永远不算 —— 那正是"按在线时间"的真身。decay 原地改 m；不足 1 分钟或结构不对时
  // 它自己返回 changed:false，这里不需要分支。
  decay(m, now);
  const applied = [];
  const rejected = [];
  // 「刚被戳到」的时刻：负向四根里最后一根被施加的时间，供 line() 的时效通道用。
  // 只看时间、不看排名与大小 —— 见 NEG_RECENCY_MINUTES 处的推导。
  let lastNegAt = 0;
  let lastNegName = '';

  const list = Array.isArray(events) ? events : [events];
  for (const ev of list) {
    const emotion = String(ev?.emotion ?? '').trim();
    let delta = Number(ev?.delta);
    if (!EMOTIONS.includes(emotion)) { rejected.push({ ...ev, why: `未知情绪「${emotion}」` }); continue; }
    if (!Number.isFinite(delta) || delta === 0) { rejected.push({ ...ev, why: '变化量为 0 或非法' }); continue; }

    // ★ 硬规矩：负向只许「心疼 / 担心 / 难过」。被怼、被冷落不许掉心情。
    if (delta < 0 && !NEGATIVE_ALLOWED.includes(emotion)) {
      rejected.push({
        ...ev,
        why: `「${emotion}」不能往下走：只有 心疼/担心/难过 能拉低心情（被怼不算理由）`
      });
      continue;
    }
    // 吃醋最多加一点，别让它变成主轴
    if (emotion === '吃醋' && delta > JEALOUSY_CAP) {
      delta = JEALOUSY_CAP;
    }

    const curVal = Number(m.emotions[emotion]) || 0;
    // 背景基调维（开心/踏实）在非高光/非自调事件下启用边际递减软上限，防止闲聊把分推到 96 钉死。
    if (delta > 0 && !ev?.highlight && BACKGROUND_EMOTIONS.includes(emotion)) {
      const ratio = Math.max(0, 1 - curVal / BG_SOFT_CAP);
      delta = delta * Math.pow(ratio, BG_SOFT_GAMMA);
      if (delta < 0.05) {
        rejected.push({ ...ev, why: `「${emotion}」已近日常软上限 ${BG_SOFT_CAP}，边际增量忽略` });
        continue;
      }
    }

    m.emotions[emotion] = clamp(curVal + delta, 0, EMOTION_MAX);

    // 情绪同时拉动总心情：正向 ×POSITIVE_PULL(0.16)，负向 ×NEGATIVE_PULL(≈0.0533)。
    // 负向权重只有正向的 1/3，而且散得也快两倍（半衰期 45 vs 90 分钟）——
    // 所以一次难过只轻轻压一下、一会儿就过去，不会越聊越丧。
    const pull = delta > 0 ? delta * POSITIVE_PULL : delta * NEGATIVE_PULL;
    m.total = clamp((Number(m.total) || TOTAL_BASE) + pull, 0, EMOTION_MAX);
    applied.push({ emotion, delta, reason: String(ev?.reason ?? '') });
    if (NEGATIVE_EMOTIONS.includes(emotion)) {
      lastNegAt = now;
      lastNegName = emotion;
    }
  }
  // 只在真的施加了事件时才记「情绪被推高」的时刻；全被 rejected 不算。
  if (applied.length) {
    m.updatedAt = now;
    m.lastBumpAt = now;
    if (lastNegAt) {
      m.lastNegAt = lastNegAt;
      m.lastNegName = lastNegName;
    }
  }
  return { mood: m, applied, rejected };
}

// ════════════════════════════════════════════════════════════════════════════
// 全局心情（2026-11-03 V 定 A 方案：所有会话共用一份心情）
//
// 为什么要改：原来每个会话各存一份 mood，实测私聊 100 / 群A 78 / 群B 77 —— 同一个人
// 在不同窗口里有三种心情，她在群里还在欢喜、一进私聊就变低落。情绪是"她此刻的状态"，
// 不是"这个窗口的状态"，所以只留一份。
//
// 旧的 per-conversation mood **原样留在 state 文件里当档案**，不再读写（落盘/加载在
// bridge 侧负责）。本模块仍然不做 IO。
// ════════════════════════════════════════════════════════════════════════════

/** 全局心情的唯一键：任何会话 key 都映射到它。 */
export const MOOD_GLOBAL_KEY = '__global__';

/**
 * 全局心情的初始总心情。
 * 刻意**不继承**旧的 100：那是旧「只涨不跌」逻辑攒出来的脏数据（旧实现里私聊里对方
 * 每一条消息都算「被叫到」，10 条就从 50 爬到 100 并钉死在顶上）。70 是五档里的
 * 「不错」，一个「刚睡醒、心情偏松」的起点；2 小时半衰期当天就会把她带回 50 的平常。
 */
export const MOOD_INITIAL_TOTAL = 70;

// ── 群友档（2026-11-03）──────────────────────────────────────────────────
// 主人互动沿用既有幅度；群友互动要有反应，但**必须**远低于主人 —— 否则一个热闹的群
// 就能把她顶到满格，主人说什么都不再有分量。
//
// 【硬约束】一天里群友贡献的 total 变化 ≤ FRIEND_MAX_TOTAL_PER_DAY（+6）。
//   单靠边际递减守不住：calloutWeight 有 0.15 的下限，尾部永远线性增长。
//   实测（ambient 档，**改前** 0.3 total/条；权重累计见 calloutWeight）：
//      13 条 ⇒ 权重和 4.739 ⇒ +1.42
//     100 条 ⇒ 权重和 17.789 ⇒ +5.34（还在递减区，没撞上限）
//     200 条 ⇒ 权重和 32.789 ⇒ +9.84（理论值）⇒ 被日上限截到 +6.00
//   2026-11-10 晚砍半后（ambient 记账 0.15/条、真正 total 只 +0.024/条）：
//      200 条 ⇒ 记账 4.92、实际 +1.58 —— 日上限这一档撞不到了，只剩边际递减在刹车。
//      （二轮 PULL 再由 0.25 降到 0.16，所以是 0.15 × 0.16 = 0.024。）
//   结论：群友档这一层在 200 轮语义判定（一天 +61 分）面前只占 2~3%，调它没有意义，
//   二轮保持 0.15/0.5/0.75 不动。
//   所以两道刹车一起上：① calloutWeight 边际递减 ② 日上限记账。
export const FRIEND_MAX_TOTAL_PER_DAY = 6;
/** 群友档的连续计数静默多久重新起算（与主人档的「被叫到」同一个值）。 */
export const FRIEND_STREAK_RESET_MS = 30 * 60 * 1000;
/** 日界按东八区算（按 UTC 会在早上 8 点重置，很怪）。 */
const DAY_OFFSET_MS = 8 * 3600 * 1000;

export function dayIndexOf(now = Date.now()) {
  return Math.floor((Number(now) + DAY_OFFSET_MS) / 86400000);
}

/**
 * 群友档的三档幅度。**tier.total 是记账/硬约束的单位**，
 * 落到七根的 delta 要 ×2 —— 这样 delta 就是「情绪增量」口径（= 2 × tier.total）；
 * bump 再按 delta × POSITIVE_PULL 拉 total，所以 total 实际增量 = tier.total × PULL。
 *
 * 2026-11-10 晚 V 定：三档全部砍半（括号内是改前的情绪增量）。
 *   ambient  群里任意一条消息      tier.total 0.15（踏实 +0.3，原 +0.6）
 *   callout  群友 @ 到她 / 叫她名  tier.total 0.50（踏实 +1.0，原 +2.0）
 *   praised  群友夸她（词表命中）  tier.total 0.75（开心 +1.5，原 +3.0）
 * ⇒ 真正落到 mood.total 的是 0.026 / 0.088 / 0.132（tier.total × 当前 PULL 0.16；
 *   2026-11-10 二轮把 PULL 从 0.25 再降到 0.16，所以这一层比 11-10 白天又轻了 36%）。
 *
 * callout 与 ambient **互斥**（被 @ 的那条走 callout，不再叠 ambient）；
 * 夸奖优先于两者（一句「你好厉害」已经含了"被注意到"的意思，不重复计）。
 * 即一条消息**只落一档**：praised > callout > ambient。
 */
export const FRIEND_TIER = Object.freeze({
  ambient: Object.freeze({ emotion: '踏实', total: 0.15 }),
  callout: Object.freeze({ emotion: '踏实', total: 0.5 }),
  praised: Object.freeze({ emotion: '开心', total: 0.75 })
});

/** 全局心情槽：一份心情 + 群友档的两个刹车记账。 */
export function createGlobalMood(now = Date.now()) {
  const mood = createMood(now);
  mood.total = MOOD_INITIAL_TOTAL;
  return {
    key: MOOD_GLOBAL_KEY,
    mood,
    friendStreak: 0,
    friendAt: 0,
    friendDay: dayIndexOf(now),
    friendDayTotal: 0
  };
}

export function isGlobalMoodShape(slot) {
  return !!slot && typeof slot === 'object' && isNewShape(slot.mood);
}

/**
 * 一条群友互动 → 事件列表（喂给 bump）。纯计算，只改传入 slot 上的记账字段。
 * 返回 { applied, events, totalDelta, weight, capped }。
 */
export function applyFriendInteraction(slot, { callout = false, praised = false, now = Date.now() } = {}) {
  const empty = { applied: false, events: [], totalDelta: 0, weight: 0, capped: false };
  if (!isGlobalMoodShape(slot)) return empty;
  const t = Number(now) || Date.now();

  // 日界滚动：跨天只清记账，不动心情本身（心情的回落交给 decay）。
  const day = dayIndexOf(t);
  if (Number(slot.friendDay) !== day) {
    slot.friendDay = day;
    slot.friendDayTotal = 0;
  }
  // ① 边际递减：静默够久就重新起算（与主人档同一套语义）。
  const gap = t - (Number(slot.friendAt) || 0);
  const prev = gap > FRIEND_STREAK_RESET_MS ? 0 : Math.max(0, Number(slot.friendStreak) || 0);
  const weight = calloutWeight(prev + 1);

  // 一条消息只落一档：praised > callout > ambient
  const tier = praised ? FRIEND_TIER.praised : (callout ? FRIEND_TIER.callout : FRIEND_TIER.ambient);

  const raw = tier.total * weight;
  // ② 日上限：当天累计到 FRIEND_MAX_TOTAL_PER_DAY 就停手。
  const used = Math.max(0, Number(slot.friendDayTotal) || 0);
  const remain = Math.max(0, FRIEND_MAX_TOTAL_PER_DAY - used);
  const allowed = Math.min(raw, remain);
  if (!(allowed > 0)) return { ...empty, weight, capped: true };

  const scale = allowed / raw;
  const events = [{
    emotion: tier.emotion,
    delta: 2 * tier.total * weight * scale, // ×2：delta 走「情绪增量」口径，bump 再 × PULL 拉 total
    reason: tier === FRIEND_TIER.praised ? '群友夸' : (tier === FRIEND_TIER.callout ? '群友叫到' : '群友说话')
  }];
  slot.friendStreak = prev + 1;
  slot.friendAt = t;
  slot.friendDayTotal = used + allowed;
  return { applied: true, events, totalDelta: allowed, weight, capped: allowed < raw - 1e-9 };
}

export const TIERS = Object.freeze([
  { max: 19, name: '很低', hint: '话更短，能两三个字就不多说，不想主动开口' },
  { max: 39, name: '低落', hint: '不太想说话，回得短，少接梗' },
  { max: 59, name: '平常', hint: '正常状态，该说说该回回' },
  { max: 79, name: '不错', hint: '愿意多说一句，会接梗' },
  { max: 100, name: '欢喜', hint: '话多一点，愿意主动找人聊' }
]);

// ── 次情绪 / 负向措辞（2026-11-10 V 定：负面情绪要有表达通道）─────────────────
// V 原话：「剩余没开放的情绪应该小幅放开，因为有负面情绪也是更像人的一个方向」。
// 口径：**只加表达通道，不加强度** —— dominantEmotion 的 19 不动、EMOTIONS 不动、
// TIERS 的 name/hint 不动、衰减不动。改的只是「进不进 prompt」，不是「有多重」。
// （订正：上面「衰减不动」只对 2026-11-10 白天的次情绪那次改动成立；当晚负向四根的
//   半衰期已单独改为 45 分钟，见 NEGATIVE_HALF_LIFE_MINUTES。门槛 12 / 0.6 / 0.85 没动。）
//
// 为什么 SECOND_MIN = 12：
//   主情绪的门槛是 19（dominantEmotion 的既有阈值），12 差不多是它的六成。低到 12
//   还能算「确实有感觉」；再往下就是 90 分钟半衰期尾巴上的噪声（放一小时，任何值都会
//   掉到 12 以下），这种量级的词带进 prompt 只会变成无意义的语气抖动。
//
// 为什么 SECOND_RATIO = 0.6：
//   次情绪得「够得上」主情绪。开心 60、担心 12 这种悬殊组合，写成「掺点担心」是把
//   背景噪声抬成了并列情绪，会失真；压到主情绪的六成以下一律当背景忽略。
//
// 为什么 SECOND_STRONG_RATIO = 0.85：
//   两根几乎打平时（比如 60 / 55）还说「掺点」就明显说轻了，改口「还有点」。
//   但**只带一根**次情绪 —— 这是「小幅放开」，不是让七根一起挤进 prompt。
const SECOND_MIN = 12;
const SECOND_RATIO = 0.6;
const SECOND_STRONG_RATIO = 0.85;

// ── 负向的「时效通道」（2026-11-10 晚 V 定：负面偶尔出现、更像人）──────────────
// 为什么不能只靠上面的次情绪：200 条真实快照里正负比 **48 : 1**（正向 Σ382 分、
// 负向 Σ8 分），单根负向峰值 4.2。次情绪三条门槛（≥12 且 ≥0.6×主情绪 且排第二）
// 在真实数据上一条都过不去 —— 穷举整个搜索空间也是 0 条。
// 而 V 要的不是「难过跟开心并列」，是「偶尔一句」：1~5% 的判定回合带一点。
//
// 所以换口径：**不看排名、不比大小，只看时间** ——
//   「刚被戳到的那一会儿，语气里带一点」。
// 被施加负向四根的 20 分钟内，prompt 末尾追加一句对应的轻措辞（NEGATIVE_HINTS）；
// 过了窗口就自然消失，不需要额外的衰减/清理逻辑。
//
// 为什么是 20 分钟：负向半衰期 45 分钟，20 分钟约是它的一半 —— 那点情绪还剩
// 0.5^(20/45) ≈ 73%，确实是「此刻还挂着」；再长就变成替一个已经快散掉的情绪配音。
// 回放口径见 _tmp/verify-negrecency.mjs（要求落在 200 条的 1%~5%）。
// ⚠️ 只影响「进不进 prompt」，不影响任何数值；与次情绪通道共存，见 line()。
export const NEG_RECENCY_MINUTES = 10;

// 四根负面情绪各配一句「轻措辞」。注意这些是**许可**不是**指令**：
// 一律用「可以…」，意思是「这种时候这样说话是被允许的」，不是「你现在必须难过」。
// 只覆盖 心疼/担心/难过/吃醋 —— 踏实/甜蜜 没有对应措辞，不给它们硬加。
const NEGATIVE_HINTS = Object.freeze({
  心疼: '可以带一点心疼的软，别说得太重',
  担心: '可以问一句，别追问',
  难过: '可以闷一点、话短一点，但别摊开说',
  吃醋: '可以有点别扭、嘴硬，别点破'
});

export function tierOf(total) {
  const v = clamp(Number(total) || 0, 0, 100);
  return TIERS.find((t) => v <= t.max) || TIERS[TIERS.length - 1];
}

/** 主情绪：前景脉冲维优先（达到各自阈值则按 score/threshold 最高者胜出），否则回落背景基调维（>19）。 */
export function dominantEmotion(m) {
  if (!isNewShape(m)) return '';
  let fgBest = '';
  let fgBestRatio = 0;
  for (const e of FOREGROUND_EMOTIONS) {
    const v = Number(m.emotions[e]) || 0;
    const th = FOREGROUND_THRESHOLDS[e] || 15;
    if (v >= th) {
      const ratio = v / th;
      if (ratio > fgBestRatio) { fgBest = e; fgBestRatio = ratio; }
    }
  }
  if (fgBest) return fgBest;

  let best = '';
  let bestV = 19;
  for (const e of BACKGROUND_EMOTIONS) {
    const v = Number(m.emotions[e]) || 0;
    if (v > bestV) { best = e; bestV = v; }
  }
  return best;
}

/**
 * 次情绪：除主情绪之外**第二高**、且过得了 SECOND_MIN 与 SECOND_RATIO 的那一根。
 * 只返回一根，主情绪为空时也返回空（没有主就谈不上次，直接退回纯 tier 文案）。
 * 私有函数：不进导出面，`line()` 之外没人需要它。
 */
function secondEmotion(mood, top) {
  const none = { name: '', strong: false };
  if (!top) return none;
  const topV = Number(mood.emotions[top]) || 0;
  let best = '';
  let bestV = 0;
  for (const e of EMOTIONS) {
    if (e === top) continue;
    const v = Number(mood.emotions[e]) || 0;
    if (v > bestV) { best = e; bestV = v; }
  }
  if (!best || bestV < SECOND_MIN || bestV < topV * SECOND_RATIO) return none;
  return { name: best, strong: bestV >= topV * SECOND_STRONG_RATIO };
}

/**
 * 注入给模型的措辞（**不含任何数字**，她只管照着语气说话）。
 * 例：【情绪】不错（心里有点甜）⇒ 愿意多说一句，会接梗
 *     【情绪】不错（开心，掺点吃醋）⇒ 愿意多说一句，会接梗。可以有点别扭、嘴硬，别点破
 *
 * 2026-11-10：主情绪后面允许带**一根**次情绪（掺点/还有点），并且只在这两根里
 * 有负面情绪时，把对应的「轻措辞」接在 tier.hint 后面。主次都负面时取**主情绪**那句，
 * 不叠加 —— 两句话摞在一起会变成「表演难过」，反而更假。
 *
 * 同日再加一条**时效**通道：刚被负向四根戳到的 NEG_RECENCY_MINUTES 内，也追加那句
 * 轻措辞。两条通道命中时**只追加一句**，且优先时效那句（它更"当下"）——
 * 同一种情绪的两句是逐字相同的，输出里绝不会出现两遍。
 */
export function line(m) {
  const mood = isNewShape(m) ? m : createMood();
  const tier = tierOf(mood.total);
  const top = dominantEmotion(mood);
  const second = secondEmotion(mood, top);

  let head = tier.name;
  if (top && second.name) head = `${tier.name}（${top}，${second.strong ? '还有点' : '掺点'}${second.name}）`;
  else if (top) head = `${tier.name}（${top}）`;

  // 时效通道：不看排名、不比大小，只看「多久之前被戳到」。
  // 参数个数必须保持 1（有断言钉 line.length === 1），所以这里自己取 Date.now()。
  const negAt = Number(mood.lastNegAt);
  const negName = String(mood.lastNegName || '');
  const recent = negAt > 0 && Date.now() - negAt <= NEG_RECENCY_MINUTES * 60000
    ? (NEGATIVE_HINTS[negName] || '')
    : '';

  // 时段提示：与「在线多久」无关，只读系统钟。参数个数必须保持 1（line.length === 1
  // 有断言钉死），所以开关和时间都在函数内部取。关掉时 todHint 为空，输出逐字节不变。
  const tod = timeOfDayEnabled ? timeOfDayBias(Date.now()) : null;
  const todHint = tod ? tod.hint : '';

  // 负向措辞：时效那句优先；否则主情绪优先，主情绪不负面时才看次情绪。
  // 主次都不负面、也没在时效窗口里 ⇒ 不追加。
  const extra = recent
    || (top && NEGATIVE_HINTS[top])
    || (second.name && NEGATIVE_HINTS[second.name])
    || '';
  return `【情绪】${head} ⇒ ${tier.hint}${extra ? `。${extra}` : ''}${todHint ? `。${todHint}` : ''}`;
}

/** 给日志/排查用的一句话（带数值，只有人能看）。 */
export function debugLine(m) {
  if (!isNewShape(m)) return '(空)';
  const parts = EMOTIONS.filter((e) => (Number(m.emotions[e]) || 0) >= 1)
    .map((e) => `${e}=${Math.round(m.emotions[e])}`);
  return `总=${Math.round(m.total)} ${parts.join(' ') || '(七根都空)'}`;
}

/** 离散档位快照 + 行为调制系数（供 DSH KV-safe 差分注入与调度冷却使用；支持 scope 双域脱敏投影）。 */
export function moodStateSnapshot(m, now = Date.now(), opts = {}) {
  const mood = isNewShape(m) ? m : createMood(now);
  const scope = String(opts?.scope || 'master');
  const isPublicRoom = scope === 'room' || scope === 'qq_group';
  const tier = tierOf(mood.total);
  const rawTop = dominantEmotion(mood);
  const rawSecond = secondEmotion(mood, rawTop);
  const negAt = Number(mood.lastNegAt);
  const negName = String(mood.lastNegName || '');
  const rawNegActive = negAt > 0 && now - negAt <= NEG_RECENCY_MINUTES * 60000 ? negName : '';

  // 同体分权双域投影：公域群聊硬屏蔽 甜蜜/吃醋/careTrigger 与主人私聊归因，防止跨房情绪泄密。
  const PRIVATE_ONLY = new Set(['甜蜜', '吃醋']);
  const top = isPublicRoom && PRIVATE_ONLY.has(rawTop)
    ? (Number(mood.emotions.开心) >= Number(mood.emotions.踏实) ? '开心' : '踏实')
    : rawTop;
  const secondName = isPublicRoom && PRIVATE_ONLY.has(rawSecond.name) ? '' : rawSecond.name;
  const negActive = isPublicRoom && PRIVATE_ONLY.has(rawNegActive) ? '' : rawNegActive;
  const activeKey = negActive || (NEGATIVE_EMOTIONS.includes(top) ? top : (NEGATIVE_EMOTIONS.includes(secondName) ? secondName : ''));

  let cooldownMult = 1.0;
  if (activeKey === '心疼' || activeKey === '担心') cooldownMult = 1.3;
  else if (activeKey === '吃醋' || activeKey === '难过') cooldownMult = 1.2;
  else if (top === '甜蜜' || (top === '开心' && mood.total >= 75)) cooldownMult = 0.75;
  else if (top === '踏实' && !secondName) cooldownMult = 1.4;

  const lineText = isPublicRoom
    ? `【情绪】${tier.name}${top ? `（${top}）` : ''} ⇒ ${tier.hint}`
    : line(mood);
  const bucketKey = `${scope}|${tier.name}|${top || '-'}|${secondName || '-'}|${negActive || '-'}`;
  return {
    tierName: tier.name,
    dominant: top,
    second: secondName,
    negActive,
    bucketKey,
    lineText,
    cooldownMult,
    careTrigger: !isPublicRoom && (activeKey === '心疼' || activeKey === '担心'),
  };
}
