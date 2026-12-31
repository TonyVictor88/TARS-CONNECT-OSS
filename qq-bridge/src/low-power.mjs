/**
 * W17 · QQ 桥低功耗常驻底座（low-power.mjs）
 *
 * 三层结构：
 *   第 1 层  Sub-Tick + Gate 0：0 Token 物理感知门控。没有新消息 / 画面变化就直接拦截，
 *           绝不盲发模型请求；subtick 模式下只做这一层（默认安全档）。
 *   第 2 层  VRR 动态刷新率 + LMC 小脑：按活跃度在 high / standby / night 三档间隔间切换，
 *           只有 Gate 0 放行（信号变化或心跳节律到期）时才调本机回环模型端点
 *           （默认 http://127.0.0.1:8080/v1 的 LMC；W35 起也可指向本机任意回环独立推理端口，
 *           如 http://127.0.0.1:8084/v1 的独立 llama-server；模型默认 'auto'：开啥用啥、多模型优先 LMC CHAT），
 *           输出严格三行观察笔记 { saw, feeling, note }。全部端点离线只降级，绝不切外部云模型。
 *           W31：加入时间感知 / 昼夜节律 / 心跳承接——指纹不变但心跳间隔到期时，以
 *           triggerKind='heartbeat' 走同一条物理链路；subtick 与离线机械回退仍是 0 模型调用，
 *           只记纯客观时间笔记（可按需低优轻唤），绝不替主脑编造情绪与回复内容。
 *   第 3 层  克制上报：默认只记笔记；仅当笔记明确建议开口、非夜间、过冷却、会话不忙时，
 *           才通过注入的 softWake 走桥既有的 pendingThought / yieldToUser / no_action 护栏。
 *
 * 本模块不 import 桥内任何东西：所有副作用（日志、信号采集、落盘、软唤醒、fetch）都由
 * deps 注入，因此可以脱离桥单独跑单测。
 */

import { createAwarenessScheduler } from './awareness-scheduler.mjs';
import {
  buildPreJudgePrompt,
  parsePreJudgeJson,
  buildSparkReflectionPrompt,
  parseSparkJson,
} from './cerebellum-capsule.mjs';

/** 内置常见模型名（仅用于 auto 的优先选择与文档提示；**不再是硬白名单**）。 */
export const LOW_POWER_MODEL_ALLOW = new Set(['LMC CHAT', 'LMC-A', 'LMC-B']);
/** 'auto' = 开啥用啥：每跳探测本机 /v1/models，优先 LMC CHAT，否则用第一个已加载模型。 */
export const LOW_POWER_AUTO_MODEL = 'auto';
/** 合法模型名字符串：挡控制字符 / 换行 / 注入（任务书口径 ^[A-Za-z0-9._:/ -]{1,120}$）。 */
const MODEL_NAME_RE = /^[A-Za-z0-9._:/ -]{1,120}$/;
export function isLegalModelName(value) {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (s === LOW_POWER_AUTO_MODEL) return true;
  return s !== '' && MODEL_NAME_RE.test(s);
}
/** 默认模型地址（本机 LMC 网关）；W35 起它只是「默认」，不再是唯一允许值。 */
export const LOW_POWER_BASE_URL = 'http://127.0.0.1:8080/v1';

/**
 * W35 · 本机回环白名单：允许指向 127.0.0.1 / localhost / ::1 上任意独立推理端口
 * （如 8084 的 llama-server、Qwen3.5-9B / Gemma-4-E4B / Qwen3-1.7B），
 * 但**继续硬拒绝**任何非回环主机、带凭据、带 query/fragment 的地址 —— 绝不外发云端。
 */
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1']);
/** standaloneEndpoints 上限（配置里写再多也只收前 8 条，防止无限探测）。 */
export const STANDALONE_MAX = 8;

/**
 * 是否是合法本机回环 baseURL：http(s) + 回环主机 + 端口 + 路径必须正好 /v1。
 * 只看结构，不做 DNS 解析（配置期不触网）。
 */
export function isLoopbackBaseUrl(value) {
  return canonicalBaseUrl(value) !== null;
}

/**
 * 规范化为 `http://host:port/v1`；非法返回 null。
 * 判定口径（全部满足才通过）：
 *   1) 协议 http:/https:；2) 无用户名/密码；3) 无 query/fragment；
 *   4) 主机属于 LOOPBACK_HOSTS；5) 端口 1~65535；6) 路径去尾斜杠后正好 '/v1'。
 */
export function canonicalBaseUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > 200) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!LOOPBACK_HOSTS.includes(host)) return null;
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname !== '/v1') return null;
  const hostPart = host === '::1' ? '[::1]' : host;
  return `${url.protocol}//${hostPart}:${port}/v1`;
}

/**
 * 归一化 standaloneEndpoints（本机独立小模型端点清单）。
 * 非法项直接丢弃（不抛错）：id 1~40 字符且无控制字符；baseURL 必须回环；model 合法名或 auto；
 * needMiB 为 0~1TB 的非负整数；同 id 去重；最多 STANDALONE_MAX 条。
 */
export function normalizeStandaloneEndpoints(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const ep of raw) {
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) continue;
    const id = typeof ep.id === 'string' ? ep.id.trim() : '';
    if (!id || id.length > 40 || !/^[A-Za-z0-9._ -]{1,40}$/.test(id)) continue;
    const baseURL = canonicalBaseUrl(ep.baseURL);
    if (!baseURL) continue;
    if (out.some((item) => item.id === id)) continue;
    const model = typeof ep.model === 'string' && isLegalModelName(ep.model.trim())
      ? ep.model.trim()
      : LOW_POWER_AUTO_MODEL;
    const needMiB = intIn(ep.needMiB, 0, 1048576, 0);
    out.push({ id, model, baseURL, needMiB });
    if (out.length >= STANDALONE_MAX) break;
  }
  return out;
}
/** 三档模式。 */
export const LOW_POWER_MODES = new Set(['off', 'subtick', 'vrr']);
/** 笔记上限。 */
export const LOW_POWER_NOTE_MAX = 30;
/** W231-B1：recentSparks 环上限。 */
export const LOW_POWER_SPARK_MAX = 10;
/** W65：Qwen3.5-9B 的思考块会吃掉输出预算，单次请求至少留这个余量（仅在命中该模型时生效）。 */
export const LOW_POWER_QWEN_MAX_TOKENS = 640;


export const LOW_POWER_DEFAULTS = Object.freeze({
  mode: 'subtick',
  /** W231-B1：'auto' 允许探测 LMC + standalone；'standalone' 仅探测独立小模型端点。 */
  profile: 'auto',
  highIntervalMs: 60000,
  /** W230-D：待机巡检间隔 10min → 3min（审计 R3：10 分钟内该看见的停顿全被跳过）。 */
  standbyIntervalMs: 180000,
  nightIntervalMs: 1800000,
  /** W31：物理心跳间隔（默认 45 分钟）。指纹不变时按此节奏承接一次时间感知检查。 */
  heartbeatIntervalMs: 2700000,
  /** W230-D：软唤醒冷却 30min → 10min（冻结期太长，跨过一整段对话才轮到下一次）。 */
  softWakeCooldownMs: 600000,
  nightStartHour: 23,
  nightEndHour: 8,
  model: LOW_POWER_AUTO_MODEL,
  baseURL: LOW_POWER_BASE_URL,
  /** W35：本机独立小模型端点清单（默认空，保持 8080 LMC 单端点行为）。 */
  standaloneEndpoints: [],
  timeoutMs: 12000,
  maxTokens: 220,
});

const ALLOWED_PATCH_KEYS = new Set([
  'mode', 'profile', 'highIntervalMs', 'standbyIntervalMs', 'nightIntervalMs', 'heartbeatIntervalMs',
  'softWakeCooldownMs', 'nightStartHour', 'nightEndHour', 'model', 'baseURL', 'standaloneEndpoints', 'triggerNow',
]);

/** 心跳间隔的合法区间：1 分钟 ~ 4 小时（太快会白烧本地算力，太慢会丢失时间感）。 */
export const HEARTBEAT_INTERVAL_MIN = 60000;
export const HEARTBEAT_INTERVAL_MAX = 14400000;
/** 跨昼夜边沿也算一次时间节律里程碑，但至少要安静这么久，避免刚聊完就被时段切换打扰。 */
const PHASE_EDGE_MIN_IDLE_MS = 10 * 60 * 1000;

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function intIn(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 归一化配置：未知/非法值一律回默认；model 与 baseURL 永远锁在本机白名单。 */
export function normalizeLowPowerConfig(raw) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const mode = LOW_POWER_MODES.has(src.mode) ? src.mode : LOW_POWER_DEFAULTS.mode;
  const modelRaw = String(src.model ?? '').trim();
  const model = isLegalModelName(modelRaw) ? modelRaw : LOW_POWER_DEFAULTS.model;
  return {
    mode,
    profile: src.profile === 'standalone' ? 'standalone' : 'auto',
    highIntervalMs: intIn(src.highIntervalMs, 1000, 86400000, LOW_POWER_DEFAULTS.highIntervalMs),
    standbyIntervalMs: intIn(src.standbyIntervalMs, 1000, 86400000, LOW_POWER_DEFAULTS.standbyIntervalMs),
    nightIntervalMs: intIn(src.nightIntervalMs, 1000, 86400000, LOW_POWER_DEFAULTS.nightIntervalMs),
    heartbeatIntervalMs: intIn(src.heartbeatIntervalMs, HEARTBEAT_INTERVAL_MIN, HEARTBEAT_INTERVAL_MAX, LOW_POWER_DEFAULTS.heartbeatIntervalMs),
    softWakeCooldownMs: intIn(src.softWakeCooldownMs, 0, 86400000, LOW_POWER_DEFAULTS.softWakeCooldownMs),
    nightStartHour: intIn(src.nightStartHour, 0, 23, LOW_POWER_DEFAULTS.nightStartHour),
    nightEndHour: intIn(src.nightEndHour, 0, 23, LOW_POWER_DEFAULTS.nightEndHour),
    model,
    baseURL: canonicalBaseUrl(src.baseURL) || LOW_POWER_BASE_URL,
    standaloneEndpoints: normalizeStandaloneEndpoints(src.standaloneEndpoints),
    timeoutMs: intIn(src.timeoutMs, 1000, 60000, LOW_POWER_DEFAULTS.timeoutMs),
    maxTokens: intIn(src.maxTokens, 32, 1024, LOW_POWER_DEFAULTS.maxTokens),
  };
}

/** 夜间判定：支持跨零点（23~8）。startHour === endHour 视为不设夜间。 */
export function isNightHour(nowMs, cfg = LOW_POWER_DEFAULTS) {
  const hour = new Date(Number(nowMs) || Date.now()).getHours();
  const start = Number(cfg.nightStartHour);
  const end = Number(cfg.nightEndHour);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false;
  return start > end ? (hour >= start || hour < end) : (hour >= start && hour < end);
}

/** 昼夜时段（W31）：清晨 6-11 / 白天 11-18 / 傍晚 18-23 / 深夜 23-6。 */
export const DAY_PHASES = Object.freeze(['清晨', '白天', '傍晚', '深夜']);
export function dayPhaseOf(nowMs) {
  const ms = Number(nowMs);
  const hour = new Date(Number.isFinite(ms) ? ms : Date.now()).getHours();
  if (hour >= 6 && hour < 11) return '清晨';
  if (hour >= 11 && hour < 18) return '白天';
  if (hour >= 18 && hour < 23) return '傍晚';
  return '深夜';
}

/**
 * 纯客观时间节律快照（W31）。只读信号里的时间字段，不碰消息正文：
 *   - lastIncomingAt 缺省平滑回落到 lastMessageAt（兼容 W17 既有 mock 信号）；
 *   - lastAiReplyAt 缺省为 0（未知）；
 *   - proactiveAllowed 缺省 true（旧调用方零破坏）；
 *   - ownerPresence.lastAt 存在时附带 ownerIdleMs（只读观测，不改既有 idleMs）。
 * idleMs 无任何时间锚点时为 null（「未知」），不用 now 假装「刚刚聊过」。
 */
export function rhythmOf(signals, nowMs, prevDayPhase = '') {
  const rawNow = Number(nowMs);
  const t = Number.isFinite(rawNow) ? rawNow : Date.now();
  const src = signals && typeof signals === 'object' ? signals : {};
  const lastMessageAt = Number(src.lastMessageAt) || 0;
  const incomingRaw = Number(src.lastIncomingAt);
  const lastIncomingAt = Number.isFinite(incomingRaw) && incomingRaw > 0 ? incomingRaw : lastMessageAt;
  const aiRaw = Number(src.lastAiReplyAt);
  const lastAiReplyAt = Number.isFinite(aiRaw) && aiRaw > 0 ? aiRaw : 0;
  const lastActivityAt = Math.max(lastIncomingAt, lastAiReplyAt);
  const ownerRaw = Number(src.ownerPresence?.lastAt);
  const ownerPresenceAt = Number.isFinite(ownerRaw) && ownerRaw > 0 ? ownerRaw : 0;
  const ownerIdleMs = ownerPresenceAt > 0 ? Math.max(0, t - ownerPresenceAt) : null;
  const dayPhase = dayPhaseOf(t);
  const prev = typeof prevDayPhase === 'string' ? prevDayPhase : '';
  return {
    nowMs: t,
    dayPhase,
    prevDayPhase: prev,
    phaseChanged: prev !== '' && prev !== dayPhase,
    lastMessageAt,
    lastIncomingAt,
    lastAiReplyAt,
    lastActivityAt,
    idleMs: lastActivityAt > 0 ? Math.max(0, t - lastActivityAt) : null,
    sinceIncomingMs: lastIncomingAt > 0 ? Math.max(0, t - lastIncomingAt) : null,
    sinceAiReplyMs: lastAiReplyAt > 0 ? Math.max(0, t - lastAiReplyAt) : null,
    ownerIdleMs,
    proactiveAllowed: typeof src.proactiveAllowed === 'boolean' ? src.proactiveAllowed : true,
  };
}

/** 会话 key → 观察域标记。私聊一律 owner_private，群聊带群号，其它返回空串（不记录）。 */
export function scopeOfKey(key) {
  const s = String(key ?? '');
  if (s.startsWith('group:')) return 'group:' + s.slice('group:'.length);
  if (s.startsWith('private:')) return 'owner_private';
  return '';
}

/** W239：溯源把手单行硬上限（字符数）。 */
export const SPARK_SOURCE_HANDLE_MAX_CHARS = 90;
const SPARK_SOURCE_SPEAKERS_MAX = 4;

function cleanSourceScalar(raw, maxLen = 24) {
  if (raw === null || raw === undefined) return '';
  return String(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function pickTurnSpeaker(turn) {
  if (!turn || typeof turn !== 'object') return '';
  const candidates = [
    turn.senderName,
    turn.sender,
    turn.nickname,
    turn.author,
    turn.name,
    turn.isOwner === true ? '主人' : '',
    turn.senderId,
    turn.userId,
    turn.from,
  ];
  for (const raw of candidates) {
    const clean = cleanSourceScalar(raw, 24);
    if (clean) return clean;
  }
  return '';
}

function normalizeTurnTimestamp(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw < 1e11 && raw >= 1e9 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d{10,13}$/.test(trimmed)) {
      const n = Number(trimmed);
      return n < 1e11 ? n * 1000 : n;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function normalizeTurnSeq(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function formatSparkClockHm(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * W239：零 LLM Token 纯函数——从 recentTurns 提取溯源元数据。
 * 兼容 senderName/sender/nickname/senderId、at/ts/time/timestamp、seq/messageSeq；
 * recentTurns 为空或无有效条目时返回 null。
 */
export function buildSparkSourceRef(recentTurns, focusKey = '') {
  if (!Array.isArray(recentTurns) || recentTurns.length === 0) return null;
  const speakers = [];
  const seenSpeakers = new Set();
  let firstAt = null;
  let lastAt = null;
  let seqFrom = null;
  let seqTo = null;
  let count = 0;

  for (const turn of recentTurns) {
    if (!turn || typeof turn !== 'object' || Array.isArray(turn)) continue;
    count += 1;

    const speaker = pickTurnSpeaker(turn);
    if (speaker && !seenSpeakers.has(speaker) && speakers.length < SPARK_SOURCE_SPEAKERS_MAX) {
      seenSpeakers.add(speaker);
      speakers.push(speaker);
    }

    const ts = normalizeTurnTimestamp(turn.at ?? turn.ts ?? turn.time ?? turn.timestamp ?? turn.createdAt);
    if (ts !== null) {
      if (firstAt === null || ts < firstAt) firstAt = ts;
      if (lastAt === null || ts > lastAt) lastAt = ts;
    }

    const seq = normalizeTurnSeq(turn.seq ?? turn.messageSeq ?? turn.msgSeq);
    if (seq !== null) {
      if (seqFrom === null || seq < seqFrom) seqFrom = seq;
      if (seqTo === null || seq > seqTo) seqTo = seq;
    }
  }

  if (count === 0) return null;
  return {
    roomKey: cleanSourceScalar(focusKey, 80),
    speakers,
    firstAt,
    lastAt,
    seqFrom,
    seqTo,
    count,
  };
}

/**
 * W239：将 sourceRef 格式化为单行紧凑溯源把手（≤90 字）；缺失时间或 seq 自动优雅省略。
 * 示例：[溯源把手：private:100000000 · 主人 @ 15:28–15:30 · seq 412..415（共4条）]
 */
export function formatSparkSourceHandle(sourceRef, opts = {}) {
  if (!sourceRef || typeof sourceRef !== 'object' || Array.isArray(sourceRef)) return '';
  const maxChars = intIn(opts.maxChars, 24, 160, SPARK_SOURCE_HANDLE_MAX_CHARS);
  const roomKey = cleanSourceScalar(sourceRef.roomKey, 80);
  const speakers = Array.isArray(sourceRef.speakers)
    ? sourceRef.speakers.map((s) => cleanSourceScalar(s, 24)).filter(Boolean).slice(0, SPARK_SOURCE_SPEAKERS_MAX)
    : [];
  const firstAt = normalizeTurnTimestamp(sourceRef.firstAt);
  const lastAt = normalizeTurnTimestamp(sourceRef.lastAt);
  const seqFrom = normalizeTurnSeq(sourceRef.seqFrom);
  const seqTo = normalizeTurnSeq(sourceRef.seqTo);
  const rawCount = Number(sourceRef.count);
  const count = Number.isSafeInteger(rawCount) && rawCount > 0 ? rawCount : 0;

  let timeText = '';
  const hm1 = firstAt !== null ? formatSparkClockHm(firstAt) : '';
  const hm2 = lastAt !== null ? formatSparkClockHm(lastAt) : '';
  if (hm1 && hm2) timeText = hm1 === hm2 ? hm1 : `${hm1}–${hm2}`;
  else timeText = hm1 || hm2;

  const speakerText = speakers.join('/');
  let speakerTime = '';
  if (speakerText && timeText) speakerTime = `${speakerText} @ ${timeText}`;
  else if (speakerText) speakerTime = speakerText;
  else if (timeText) speakerTime = `@ ${timeText}`;

  let seqText = '';
  if (seqFrom !== null && seqTo !== null) {
    seqText = seqFrom === seqTo ? `seq ${seqFrom}` : `seq ${seqFrom}..${seqTo}`;
  } else if (seqFrom !== null || seqTo !== null) {
    seqText = `seq ${seqFrom ?? seqTo}`;
  }

  const segments = [roomKey, speakerTime, seqText].filter(Boolean);
  if (segments.length === 0 && count === 0) return '';

  const prefix = '[溯源把手：';
  const countSuffix = count > 0 ? `（共${count}条）` : '';
  const body = segments.join(' · ');
  const full = `${prefix}${body}${countSuffix}]`;
  if (Array.from(full).length <= maxChars) return full;

  const reserve = Array.from(`${prefix}…${countSuffix}]`).length;
  const bodyBudget = Math.max(4, maxChars - reserve);
  const clipped = Array.from(body).slice(0, bodyBudget).join('').replace(/[\s·@]+$/, '');
  return `${prefix}${clipped}…${countSuffix}]`;
}

/** Gate 0 指纹：未读总数 / 水位合计 / 最近消息时间 / 画面与字幕变化位。 */
export function signalFingerprint(signals) {
  if (!signals || typeof signals !== 'object') return 'none';
  const unreadTotal = Number(signals.unreadTotal) || 0;
  const lastSeqTotal = Number(signals.lastSeqTotal) || 0;
  const lastMessageAt = Number(signals.lastMessageAt) || 0;
  const motion = signals.motionSignificant === true ? 1 : 0;
  const subtitle = signals.subtitleChanged === true ? 1 : 0;
  return `${unreadTotal}|${lastSeqTotal}|${lastMessageAt}|${motion}|${subtitle}`;
}

/**
 * W65：Qwen3.5-9B 等模型经常把三行结构改成 JSON，还会夹带思考块 / Markdown 围栏 / 前后说明。
 * 这里先把 JSON 完整提取出来，再统一归一成 { saw, feeling, note }；提取失败才回落到
 * 旧的三行解析。纯函数、不抛错，供单测直接钉住。
 */

/** JSON 围栏：```json ... ``` / ``` ... ```，捕获内部正文。 */
const LOW_POWER_JSON_FENCE_RE = /```[ \t]*(?:json|js|javascript)?[ \t]*\r?\n?([\s\S]*?)```/gi;

/** 已闭合思考块：<think>...</think> / <thinking>...</thinking>。 */
const LOW_POWER_CLOSED_THINK_RE = /<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?\s*>/gi;

/** 未闭合思考块（流式截断）：从最后一个 <think> 到结尾全部丢弃，避免把思考内容当答案。 */
const LOW_POWER_OPEN_THINK_RE = /<think(?:ing)?\b[^>]*>[\s\S]*$/gi;

function normalizeFieldKey(key) {
  return String(key ?? '').toLowerCase().replace(/[\s_-]/g, '');
}

const LOW_POWER_FIELD_ALIASES = Object.freeze({
  saw: ['saw', 'observe', 'observed', 'observation', 'fact', 'context', 'situation', 'state', 'signal',
    '看见', '观察', '观察到', '客观事实', '事实', '现象', '状态'].map(normalizeFieldKey),
  feeling: ['feeling', 'rhythm', 'pace', 'label', 'tag', 'tone', 'vibe',
    '感受', '节奏', '体感', '标签', '氛围'].map(normalizeFieldKey),
  note: ['note', 'suggestion', 'advice', 'next', 'nextaction', 'recommendation', 'actionnote', 'decision',
    '建议', '备注', '动作建议', '下一步'].map(normalizeFieldKey),
  action: ['action', 'act', 'do', '动作'].map(normalizeFieldKey),
  /** W230-D：四分支语义决策新增字段（缺省时 pickAliasedField 返回空串）。 */
  branch: ['branch', 'mode', '分支', '决策'].map(normalizeFieldKey),
  topic: ['topic', 'subject', 'thread', 'theme', '话题', '线索', '主题'].map(normalizeFieldKey),
  wake: ['wake', 'shouldwake', 'needwake', 'shouldwakeup', 'wakeup'].map(normalizeFieldKey),
});
const LOW_POWER_ACTION_DETAIL_KEYS = ['reason', 'detail', 'message', 'text', 'why', '理由', '说明', '内容']
  .map(normalizeFieldKey);
const LOW_POWER_WRAPPER_KEYS = ['result', 'data', 'output', 'response', 'payload'].map(normalizeFieldKey);

/** JSON 值 → 单行可读文本；数组/对象只做事实拼接，不从缺失字段编造内容。 */
function scalarToText(value, max = 200, depth = 0) {
  if (value === null || value === undefined || depth > 2) return '';
  if (typeof value === 'string') {
    return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value).slice(0, max);
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => scalarToText(item, 60, depth + 1))
      .filter(Boolean);
    return parts.join('；').slice(0, max);
  }
  if (typeof value === 'object') {
    const parts = [];
    for (const [key, item] of Object.entries(value).slice(0, 8)) {
      const text = scalarToText(item, 60, depth + 1);
      if (text) parts.push(`${String(key).slice(0, 24)}:${text}`);
    }
    return parts.join('；').slice(0, max);
  }
  return '';
}

function pickAliasedField(obj, aliases, max = 200) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  for (const [key, value] of Object.entries(obj)) {
    if (!aliases.includes(normalizeFieldKey(key))) continue;
    const text = scalarToText(value, max);
    if (text) return text;
  }
  return '';
}

function unwrapLowPowerObject(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 2) return obj;
  const hasTriple = LOW_POWER_FIELD_ALIASES.saw.some((k) => Object.keys(obj).some((x) => normalizeFieldKey(x) === k))
    || LOW_POWER_FIELD_ALIASES.note.some((k) => Object.keys(obj).some((x) => normalizeFieldKey(x) === k))
    || LOW_POWER_FIELD_ALIASES.action.some((k) => Object.keys(obj).some((x) => normalizeFieldKey(x) === k));
  if (hasTriple) return obj;
  for (const [key, value] of Object.entries(obj)) {
    if (!LOW_POWER_WRAPPER_KEYS.includes(normalizeFieldKey(key))) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const inner = unwrapLowPowerObject(value, depth + 1);
      if (inner) return inner;
    }
  }
  return obj;
}

function parseJsonObject(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  try {
    const value = JSON.parse(s);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    if (Array.isArray(value)) {
      const first = value.find((item) => item && typeof item === 'object' && !Array.isArray(item));
      return first || null;
    }
  } catch { /* 不是完整 JSON，交给括号平衡提取 */ }
  return null;
}

/** 从任意文本中用字符串感知的括号平衡法取首个完整 JSON 对象。 */
function firstBalancedJsonObject(text) {
  const s = String(text ?? '');
  let start = s.indexOf('{');
  while (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = s.slice(start, i + 1);
          const parsed = parseJsonObject(candidate);
          if (parsed) return parsed;
          break;
        }
        if (depth < 0) break;
      }
    }
    start = s.indexOf('{', start + 1);
  }
  return null;
}

function stripJsonFences(text) {
  return String(text ?? '').replace(LOW_POWER_JSON_FENCE_RE, '$1');
}

/**
 * 稳健提取低功耗 JSON：
 *   1. 去掉已闭合思考块；2. 去掉未闭合尾部思考块；
 *   3. 优先整段 JSON.parse，再剥离围栏解析，最后按括号平衡取首个完整对象。
 * 思考块 / 围栏 / 前后说明都不应导致有效 JSON 被判格式无效；真非法则返回 null。
 */
export function extractLowPowerJson(rawContent) {
  const raw = typeof rawContent === 'string' ? rawContent : '';
  if (!raw.trim()) return null;
  const cleaned = raw
    .replace(/\uFEFF/g, '')
    .replace(/[\u200b-\u200d\u2060]/g, '')
    .replace(LOW_POWER_CLOSED_THINK_RE, '')
    .replace(LOW_POWER_OPEN_THINK_RE, '');
  if (!cleaned.trim()) return null;

  const candidates = [];
  candidates.push(cleaned);
  candidates.push(stripJsonFences(cleaned));
  for (const match of cleaned.matchAll(LOW_POWER_JSON_FENCE_RE)) {
    if (match[1]) candidates.push(match[1]);
  }

  const seen = new Set();
  for (const candidate of candidates) {
    const trimmed = String(candidate ?? '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    const whole = parseJsonObject(trimmed);
    if (whole) return whole;
    const balanced = firstBalancedJsonObject(trimmed);
    if (balanced) return balanced;
  }
  return null;
}

/** action 值 → 三行 note；只做语义等值映射，绝不补写模型没给的细节。 */
function actionToNote(obj) {
  const action = pickAliasedField(obj, LOW_POWER_FIELD_ALIASES.action, 80);
  const detail = pickAliasedField(obj, LOW_POWER_ACTION_DETAIL_KEYS, 120);
  if (!action) return '';
  const key = action.toLowerCase().replace(/[\s-]+/g, '_');
  if (/^(quiet|silent|silence|none|no_action|noop|no_op|idle|wait|ignore|hold|stay_quiet|do_nothing|保持安静|安静)$/.test(key)) {
    return '保持安静';
  }
  if (/^(look|glance|observe|watch|peek|check|看一眼|观察)$/.test(key)) {
    return '可以抬头看一眼';
  }
  if (/^(speak|say|reply|remind|notify|wake|alert|interrupt|开口|提醒|提醒一下)$/.test(key)) {
    return detail ? `建议提醒：${detail}` : '建议提醒';
  }
  // 中文动作本身通常已经是可读建议；英文未知 action 有说明才转成提醒，避免把枚举值写进 note。
  if (/[\u4e00-\u9fff]/.test(action)) return action;
  return detail ? `建议提醒：${detail}` : '';
}

/** JSON 对象 → 三行结构；缺少 saw 或 note 返回 null（不臆造）。 */
function tripleFromLowPowerJson(rawObj) {
  const obj = unwrapLowPowerObject(rawObj);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const saw = pickAliasedField(obj, LOW_POWER_FIELD_ALIASES.saw, 200);
  const feeling = pickAliasedField(obj, LOW_POWER_FIELD_ALIASES.feeling, 200);
  let note = pickAliasedField(obj, LOW_POWER_FIELD_ALIASES.note, 200);
  if (!note) note = actionToNote(obj);
  if (!note) {
    const wakeRaw = pickAliasedField(obj, LOW_POWER_FIELD_ALIASES.wake, 20);
    if (wakeRaw === 'true' || wakeRaw === '1') note = '可以抬头看一眼';
    else if (wakeRaw === 'false' || wakeRaw === '0') note = '保持安静';
  }
  if (!saw || !note) return null;
  return { saw: saw.slice(0, 200), feeling: feeling.slice(0, 200), note: note.slice(0, 200) };
}

/** 三行结构化笔记解析：必须同时给出 saw 与 note（feeling 可空），否则视为格式不符。 */
export function parseTripleNote(text) {
  const jsonTriple = tripleFromLowPowerJson(extractLowPowerJson(text));
  if (jsonTriple) return jsonTriple;

  const out = { saw: '', feeling: '', note: '' };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:[-*]\s*)?(saw|feeling|note)\s*[:：]\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (!out[key]) out[key] = m[2].trim().slice(0, 200);
  }
  if (!out.saw || !out.note) return null;
  return out;
}

/**
 * W65 请求侧：Qwen3.5-9B 默认开思考链，220 token 很容易被 <think> 吃光。
 * 只对命中的模型抬高上限，其他模型（含 W17 的 LMC CHAT）保持原配置，不改变旧口径。
 */
export function maxTokensForLowPowerModel(model, configuredMaxTokens = LOW_POWER_DEFAULTS.maxTokens) {
  const base = intIn(configuredMaxTokens, 32, 1024, LOW_POWER_DEFAULTS.maxTokens);
  const name = String(model ?? '');
  if (/qwen3(?:\.5)?[-_ ]?9b/i.test(name) || /qwen3\.5/i.test(name)) {
    return Math.max(base, LOW_POWER_QWEN_MAX_TOKENS);
  }
  return base;
}

/**
 * 构造低功耗 chat/completions 请求体（纯函数）：
 *   - 默认带三层关闭思考的兼容参数：chat_template_kwargs.enable_thinking（llama-server 认）、
 *     顶层 enable_thinking、reasoning.enabled（部分 OpenAI 兼容层认）；
 *   - compat=true 时只保留所有端点都接受的基础字段，供 400/422 时重试，避免不认新字段的端点直接失败。
 */
export function buildLowPowerRequestBody({ model, messages, maxTokens = LOW_POWER_DEFAULTS.maxTokens, compat = false } = {}) {
  const body = {
    model,
    messages,
    max_tokens: maxTokensForLowPowerModel(model, maxTokens),
    temperature: 0.2,
    stream: false,
  };
  if (!compat) {
    body.reasoning = { enabled: false };
    body.enable_thinking = false;
    body.chat_template_kwargs = { enable_thinking: false };
  }
  return body;
}

/** 端点是否在用「不认识思考控制字段」的方式拒绝请求（只对 400/422 做兼容重试）。 */
function isThinkingControlRejection(res) {
  const status = Number(res?.status);
  return res?.ok === false && (status === 400 || status === 422);
}

/** OpenAI message content may be string or content-part array. */
function messageContentText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      if (part && typeof part.content === 'string') return part.content;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
  }
  return '';
}
/** 诊断片段：压成一行、限 120 字，避免把整段聊天或超长思考刷进日志/状态。 */
function previewForDiagnostics(text, max = 120) {
  return String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** VRR 三档选档：夜间只在有未读增量时抬到 high，否则落 night；白天有增量/近期活动 → high。 */
export function pickTier({ activity, cfg, nowMs }) {
  const unreadTotal = Number(activity?.unreadTotal) || 0;
  const unreadDelta = Number(activity?.unreadDelta) || 0;
  const lastMessageAt = Number(activity?.lastMessageAt) || 0;
  if (isNightHour(nowMs, cfg)) {
    return unreadDelta > 0
      ? { tier: 'high', intervalMs: cfg.highIntervalMs }
      : { tier: 'night', intervalMs: cfg.nightIntervalMs };
  }
  const recent = lastMessageAt > 0 && (nowMs - lastMessageAt) <= Math.max(cfg.highIntervalMs * 2, 120000);
  if (unreadDelta > 0 || (unreadTotal > 0 && recent)) {
    return { tier: 'high', intervalMs: cfg.highIntervalMs };
  }
  return { tier: 'standby', intervalMs: cfg.standbyIntervalMs };
}

export const COMPRESS_SOFT_TOKENS = 180000;
export const COMPRESS_HARD_TOKENS = 240000;
export const COMPRESS_IDLE_MIN_MS = 120000;
export const COMPRESS_COOLDOWN_MS = 45 * 60 * 1000;

export function evaluateRoomCompressCandidate(rooms, opts = {}) {
  if (!Array.isArray(rooms) || rooms.length === 0) return null;
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const minTokens = opts.allowSoft === true ? COMPRESS_SOFT_TOKENS : COMPRESS_HARD_TOKENS;
  const minIdleMs = Number.isFinite(Number(opts.minIdleMs)) ? Number(opts.minIdleMs) : COMPRESS_IDLE_MIN_MS;
  const cooldownMs = Number.isFinite(Number(opts.cooldownMs)) ? Number(opts.cooldownMs) : COMPRESS_COOLDOWN_MS;
  const lastSentByRoom = opts.lastSentByRoom instanceof Map ? opts.lastSentByRoom : new Map();

  let best = null;
  for (const r of rooms) {
    if (!r || typeof r.roomKey !== 'string' || !r.roomKey) continue;
    const tokens = Number(r.contextTokens) || 0;
    if (tokens < minTokens) continue;
    const idleMs = Number.isFinite(Number(r.idleMs)) ? Number(r.idleMs) : Number(opts.defaultIdleMs || 0);
    if (idleMs < minIdleMs) continue;
    const lastSentAt = Number(lastSentByRoom.get(r.roomKey) || 0);
    if (lastSentAt > 0 && nowMs - lastSentAt < cooldownMs) continue;
    if (!best || tokens > best.contextTokens) {
      best = {
        roomKey: r.roomKey,
        contextTokens: tokens,
        idleMs,
        reason: tokens >= COMPRESS_HARD_TOKENS ? 'hard_threshold' : 'cerebellum_soft',
      };
    }
  }
  return best;
}

const CEREBELLUM_SYSTEM = [
  '你是 VIVIAN 的低功耗「时间与节奏」小脑，只在后台读客观信号做极短的节奏判断：不发言、不调用工具。',
  '禁止编造人物心理、情绪、动机或关系判断；禁止替主脑拟任何回复内容或对话台词；只能陈述客观时间与节奏事实。',
  '严格只输出三行，不要解释、标题或空行：',
  'saw: 一句客观时间与节奏事实（≤40 字，只写时段、沉默时长、未读与画面变化）',
  'feeling: 一句客观节奏标签（≤16 字，如「长沉默」「刚热络」「平稳低频」「深夜静默」，不写心情臆测）',
  'note: 一句建议动作（≤40 字；此刻不该打扰写「保持安静」；可以看一眼写「可以抬头看一眼：…」；确有客观必要才写「建议提醒：…」）',
  // W230-D：在上面三行之外**追加**一个语义分支 JSON；旧三行仍是合法回退格式。
  buildCerebellumDecisionPrompt(),
  '若实在无法给出 JSON，才退回上面三行格式（旧格式仍被接受）。',
].join('\n');

/** 毫秒 → 人话时长（喂给小脑的都是客观数字，不写「感觉过了很久」）。 */
function describeDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '未知';
  if (n < 60000) return '不到 1 分钟';
  const min = Math.round(n / 60000);
  if (min < 60) return `约 ${min} 分钟`;
  const hour = Math.floor(min / 60);
  const rest = min % 60;
  return rest > 0 ? `约 ${hour} 小时 ${rest} 分钟` : `约 ${hour} 小时`;
}

function buildCerebellumUser(ctx) {
  const lines = [];
  const nowMs = Number.isFinite(Number(ctx.nowMs)) ? Number(ctx.nowMs) : Date.now();
  const proactiveText = ctx.proactiveAllowed === false ? '否' : '是';
  const isGroupScope = String(ctx.scopeLabel || '').startsWith('群聊')
    || String(ctx.focus?.key || '').startsWith('group:');
  const isOwnerChat = !isGroupScope && (
    ctx.isOwnerChat === true
    || ctx.focus?.isOwnerChat === true
    || ctx.focus?.isOwnerChannel === true
  );
  const ownerAt = Number(ctx.ownerPresence?.lastAt);
  lines.push(`观察域：${ctx.scopeLabel}`);
  lines.push(`本会话允许主动：${proactiveText}`);
  // 主人 presence 只在主人私聊视野给：群友/非主人私聊不该知道主人在别处有多活跃。
  // W96-2A-FIX2：必须显式 isOwnerChat === true，未知会话默认 fail-closed。
  if (isOwnerChat && Number.isFinite(ownerAt) && ownerAt > 0) {
    const ownerScope = String(ctx.ownerPresence?.lastScope || '');
    const ownerScopeLabel = ownerScope === 'group'
      ? '群聊'
      : ownerScope === 'console'
        ? '面板'
        : ownerScope === 'private'
          ? '私聊'
          : '会话';
    lines.push(`主人最近活跃：${ownerScopeLabel}（${describeDuration(Math.max(0, nowMs - ownerAt))}前）`);
  }
  lines.push(`当前时段：${ctx.dayPhase || dayPhaseOf(ctx.nowMs)}`);
  lines.push(`触发方式：${ctx.triggerKind === 'heartbeat'
    ? '心跳节律（指纹未变，仅时间节律到期）'
    : '动态变化（本跳有新信号）'}`);
  lines.push(`档位：${ctx.tier}（刷新间隔 ${Math.round(ctx.intervalMs / 1000)}s）`);
  lines.push(`未读总量：${ctx.unreadTotal}（本跳增量 ${ctx.unreadDelta}）`);
  lines.push(`距上次对方发言：${ctx.sinceIncomingMs === null || ctx.sinceIncomingMs === undefined
    ? '未知'
    : describeDuration(ctx.sinceIncomingMs)}`);
  lines.push(`距上次自己回复：${ctx.sinceAiReplyMs === null || ctx.sinceAiReplyMs === undefined
    ? '未知'
    : describeDuration(ctx.sinceAiReplyMs)}`);
  if (ctx.motionSignificant) lines.push('画面：有明显变化');
  if (ctx.subtitleChanged) lines.push('字幕：有变化');
  lines.push('只依据以上客观时间与节奏信号判断；不要猜测任何人的心情、关系或意图，也不要写回复内容。');
  return lines.join('\n');
}

export function createLowPowerCore(deps = {}) {
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : ((...args) => fetch(...args));
  const logger = typeof deps.log === 'function' ? deps.log : () => {};
  const now = () => Number(typeof deps.now === 'function' ? deps.now() : Date.now());
  const setTimeoutImpl = typeof deps.setTimeout === 'function' ? deps.setTimeout : ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutImpl = typeof deps.clearTimeout === 'function' ? deps.clearTimeout : ((t) => clearTimeout(t));
  const isPassiveOnly = () => {
    if (typeof deps.isPassiveOnly === 'function') {
      try { return deps.isPassiveOnly() === true; } catch { return false; }
    }
    return deps.passiveOnly === true || deps.config?.passiveOnly === true;
  };
  const scheduler = deps.scheduler || createAwarenessScheduler({
    config: deps.schedulerConfig,
    getQuietWindow: deps.getQuietWindow,
    nowFn: now,
    isPassiveOnly,
  });

  /** W233-A：主脑盯梢任务上限。 */
  const DIRECTIVES_MAX = 16;
  let config = normalizeLowPowerConfig(deps.config);
  let notes = [];
  let recentSparks = [];
  let companionPlayingYield = false;
  let directives = [];
  let directiveSeq = 0;
  let lastFocusKey = 'default';
  let stats = { ticks: 0, gateSkipped: 0, llmCalls: 0, softWakes: 0, errors: 0, observed: 0, heartbeats: 0, compressNudges: 0 };
  const lastCompressNudgeByRoom = new Map();
  let lmcOnline = null;
  /** 本机 LMC /v1/models 实测列表（开啥用啥的数据源）。 */
  let detectedModels = [];
  /** 本跳实际会用的模型名（auto 解析 / 显式回落的结果；离线为 null）。 */
  let activeModel = null;
  /** 全部端点不可达或没有已加载模型 ⇒ true：回归 0 Token 机械模式（vrr 也不发模型请求）。 */
  let mechanicalFallback = true;
  /** W35：本跳选中的后端来源与地址（lmc / standalone / none）。 */
  let selectedSource = 'none';
  let activeBaseURL = null;
  let lastProbeAt = 0;
  let lastTickAt = 0;
  let lastLlmAt = 0;
  let lastError = '';
  /** W65：最近一次格式失败的小脑原始输出片段（一行、≤120 字，仅排障用）。 */
  let lastLlmPreview = '';
  let tier = config.mode === 'vrr' ? 'standby' : (config.mode === 'off' ? 'off' : 'subtick');
  let refreshIntervalMs = config.mode === 'vrr' ? config.highIntervalMs : config.standbyIntervalMs;
  let lastFingerprint = '';
  let prevUnreadTotal = 0;
  /** 上一次心跳检查时间；首跳以当前 t 初始化，保证同时间戳连跳仍走 Gate 0。 */
  let lastHeartbeatAt = 0;
  let heartbeatInitialized = false;
  /** 上一次观测到的昼夜时段；首跳只记录不判边沿。 */
  let lastDayPhase = '';
  let lastSoftWakeAt = 0;
  let timer = null;
  let running = false;
  let ticking = false;

  // 启动时恢复上一次的观察笔记（写盘由 deps.persist 负责；租约守卫在桥侧）。
  try {
    const saved = typeof deps.loadPersisted === 'function' ? deps.loadPersisted() : null;
    if (saved && Array.isArray(saved.notes)) {
      notes = saved.notes
        .filter((n) => n && typeof n === 'object' && typeof n.scope === 'string' && n.scope)
        .slice(0, LOW_POWER_NOTE_MAX)
        .map((n) => ({
          at: Number(n.at) || 0,
          scope: String(n.scope),
          saw: String(n.saw ?? '').slice(0, 200),
          feeling: String(n.feeling ?? '').slice(0, 200),
          note: String(n.note ?? '').slice(0, 200),
          tier: String(n.tier ?? ''),
          kind: String(n.kind ?? ''),
        }));
    }
    if (saved && typeof saved.lastSoftWakeAt === 'number') lastSoftWakeAt = saved.lastSoftWakeAt;
    // W233-A：盯梢任务优先走 deps.loadDirectives() 侧车，其次读已恢复状态里的 directives。
    const rawDirs = typeof deps.loadDirectives === 'function'
      ? deps.loadDirectives()
      : (saved && Array.isArray(saved.directives) ? saved.directives : []);
    if (Array.isArray(rawDirs)) {
      directives = rawDirs
        .filter((d) => d && typeof d === 'object' && typeof d.id === 'string' && typeof d.instruction === 'string')
        .slice(0, DIRECTIVES_MAX)
        .map((d) => ({
          id: String(d.id).slice(0, 64),
          roomKey: String(d.roomKey ?? '').slice(0, 80),
          instruction: String(d.instruction).trim().slice(0, 240),
          once: d.once === true,
          priority: d.priority === 'high' ? 'high' : 'normal',
          createdAt: Number(d.createdAt) || 0,
          expiresAt: Number(d.expiresAt) || 0,
          status: d.status === 'completed' || d.status === 'cancelled' ? d.status : 'active',
          lastMatchedAt: Number(d.lastMatchedAt) || 0,
          lastHitSummary: String(d.lastHitSummary ?? '').slice(0, 120),
        }));
    }
  } catch {
    /* 旧文件损坏不影响启动 */
  }

  /** 过期 active 任务收口为 cancelled；超长截断到 DIRECTIVES_MAX。 */
  function pruneDirectives(nowMs = now()) {
    const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
    for (const d of directives) {
      if (d.status === 'active' && d.expiresAt > 0 && d.expiresAt <= t) {
        d.status = 'cancelled';
      }
    }
    if (directives.length > DIRECTIVES_MAX) {
      directives = directives.slice(0, DIRECTIVES_MAX);
    }
  }

  /** 侧车落盘盯梢任务（存在才调，异常只记日志不抛）。 */
  function saveDirectivesSidecar() {
    if (typeof deps.saveDirectives !== 'function') return;
    try {
      deps.saveDirectives(directives.map((d) => ({ ...d })));
    } catch (err) {
      logger('[low-power] saveDirectives 失败：' + String(err?.message ?? err).slice(0, 100));
    }
  }

  function persist(touch) {
    saveDirectivesSidecar();
    if (typeof deps.persist !== 'function') return;
    const payload = {
      version: 1,
      updatedAt: now(),
      mode: config.mode,
      tier,
      lastSoftWakeAt,
      stats: { ...stats },
      notes: notes.slice(0, LOW_POWER_NOTE_MAX),
      directives: directives.slice(0, DIRECTIVES_MAX).map((d) => ({ ...d })),
      touch: touch || '',
    };
    try {
      const ok = deps.persist(payload);
      if (ok === false) logger('[low-power] 待机中，跳过写 state/low-power.json');
    } catch (error) {
      logger('[low-power] 落盘失败：' + (error?.message ?? error));
    }
  }

  /** 主脑下发一条盯梢任务；TTL 5~1440 分钟，默认 180；超上限优先淘汰非 active。 */
  function assignDirective(input = {}, nowMs = now()) {
    const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
    pruneDirectives(t);
    const instruction = String(input?.instruction ?? '').trim().slice(0, 240);
    if (!instruction) return { ok: false, error: 'missing_instruction' };
    const roomKey = String(input?.roomKey ?? '').trim().slice(0, 80);
    const ttlMinutes = Math.min(1440, Math.max(5, Math.round(Number(input?.ttlMinutes) || 180)));
    const directive = {
      id: `dir_${t}_${++directiveSeq}`,
      roomKey,
      instruction,
      once: input?.once === true,
      priority: input?.priority === 'high' ? 'high' : 'normal',
      createdAt: t,
      expiresAt: t + ttlMinutes * 60 * 1000,
      status: 'active',
      lastMatchedAt: 0,
      lastHitSummary: '',
    };
    directives.unshift(directive);
    if (directives.length > DIRECTIVES_MAX) {
      let dropIdx = -1;
      for (let i = directives.length - 1; i >= 0; i -= 1) {
        if (directives[i].status !== 'active') { dropIdx = i; break; }
      }
      if (dropIdx >= 0) directives.splice(dropIdx, 1);
      else directives.length = DIRECTIVES_MAX;
    }
    persist('directive_assign');
    return { ok: true, directive: { ...directive } };
  }

  /** 按 id 取消一条盯梢任务。 */
  function cancelDirective(id, nowMs = now()) {
    const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
    pruneDirectives(t);
    const targetId = String(id ?? '').trim();
    const found = directives.find((d) => d.id === targetId);
    if (!found) return { ok: false, error: 'directive_not_found' };
    found.status = 'cancelled';
    persist('directive_cancel');
    return { ok: true, directive: { ...found } };
  }

  /** 列出全部盯梢任务（副本，先过期收口）。 */
  function listDirectives(nowMs = now()) {
    pruneDirectives(nowMs);
    return directives.map((d) => ({ ...d }));
  }

  /** 取某会话当前活跃的盯梢任务（空 roomKey / '*' 视为全局）。 */
  function activeDirectivesFor(roomKey, nowMs = now()) {
    pruneDirectives(nowMs);
    const k = String(roomKey || '');
    return directives.filter(
      (d) => d.status === 'active' && (!d.roomKey || d.roomKey === '*' || d.roomKey === k),
    );
  }

  /** 把盯梢任务段拼到 messages 最后一个 user 正文末尾；无活跃任务则原样返回。 */
  function appendDirectiveBlockToMessages(messages, activeDirs) {
    if (!Array.isArray(messages) || !Array.isArray(activeDirs) || activeDirs.length === 0) return messages;
    const lines = [
      '[主脑盯梢任务]',
      ...activeDirs.map(
        (d) => `- [${d.id}] (${d.priority === 'high' ? '高优' : '常规'}${d.once ? '/一次' : ''}) ${d.instruction}`,
      ),
      '若本轮观察命中任一盯梢任务，必须在 JSON 中给出高相关度，并在 themeKey 或 directiveId 中填入对应任务 id。',
    ];
    const block = lines.join('\n');
    const cloned = messages.map((m) => ({ ...m }));
    for (let i = cloned.length - 1; i >= 0; i -= 1) {
      if (cloned[i]?.role === 'user' && typeof cloned[i].content === 'string') {
        cloned[i].content = `${cloned[i].content}\n\n${block}`;
        return cloned;
      }
    }
    cloned.push({ role: 'user', content: block });
    return cloned;
  }

  /** 主脑调控入口：查态 / 切档 / 脉冲 / 暂停恢复 / 主题抑制聚焦 / 下发取消盯梢任务。 */
  function commandAwareness(cmd = {}, nowMs = now()) {
    const t = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
    const action = String(cmd?.action ?? '').trim();
    const targetRoomKey = String(cmd?.targetRoomKey ?? cmd?.roomKey ?? '').trim();
    if (action === 'status') {
      return { ok: true, action, status: getStatus() };
    }
    if (action === 'set_gear') {
      const gear = String(cmd?.gear ?? '').trim();
      if (!['sleep', 'ambient', 'active', 'auto'].includes(gear)) {
        return { ok: false, error: 'invalid_gear' };
      }
      const policy = gear === 'auto' ? 'auto' : 'manual';
      if (gear === 'active') {
        scheduler.boostPulse({ durationMs: (Number(cmd?.durationMinutes) || 15) * 60 * 1000, reason: 'gear_active', now: t });
      }
      if (typeof deps.onSetGear === 'function') {
        try {
          deps.onSetGear({ gear, policy, source: 'master_command', reason: String(cmd?.reason || '') });
        } catch (err) {
          logger('[low-power] onSetGear 回调异常：' + String(err?.message ?? err).slice(0, 120));
        }
      }
      return { ok: true, action, gear, policy, controlOverride: scheduler.getControlOverride(t) };
    }
    if (action === 'boost_pulse') {
      const durationMs = (Number(cmd?.durationMinutes) || 15) * 60 * 1000;
      return { ok: true, action, ...scheduler.boostPulse({ durationMs, reason: String(cmd?.reason || 'master_boost'), now: t }) };
    }
    if (action === 'pause') {
      const durationMs = (Number(cmd?.durationMinutes) || 30) * 60 * 1000;
      return { ok: true, action, ...scheduler.pausePatrol({ durationMs, reason: String(cmd?.reason || 'master_paused'), now: t }) };
    }
    if (action === 'resume') {
      return { ok: true, action, ...scheduler.resumePatrol({ now: t }) };
    }
    if (action === 'mute_theme') {
      const durationMs = cmd?.durationMinutes ? Number(cmd.durationMinutes) * 60 * 1000 : undefined;
      return {
        action,
        ...scheduler.muteTheme(cmd?.themeKey, { durationMs, key: targetRoomKey, now: t }),
      };
    }
    if (action === 'focus_theme') {
      return {
        action,
        ...scheduler.focusTheme(cmd?.themeKey, { key: targetRoomKey, now: t }),
      };
    }
    if (action === 'assign_task') {
      return {
        action,
        ...assignDirective(
          {
            roomKey: targetRoomKey,
            instruction: cmd?.instruction,
            ttlMinutes: cmd?.durationMinutes ?? cmd?.ttlMinutes,
            once: cmd?.once === true,
            priority: cmd?.priority === 'high' ? 'high' : 'normal',
          },
          t,
        ),
      };
    }
    if (action === 'cancel_task') {
      return { action, ...cancelDirective(cmd?.taskId ?? cmd?.id, t) };
    }
    return { ok: false, error: 'invalid_awareness_action' };
  }

  function getConfig() {
    return { ...config };
  }

  let brainRouteOverlay = null;
  let takeoverGeneration = 0;
  let consecutiveDegradedTicks = 0;

  function getStatus() {
    const t = now();
    const currentDirs = listDirectives(t);
    const controlOverride = scheduler.getControlOverride(t);
    const pipelineSnap = scheduler.getPipelineSnapshot(lastFocusKey, t);
    return {
      ok: true,
      enabled: config.mode !== 'off',
      passiveOnly: isPassiveOnly(),
      mode: config.mode,
      tier,
      refreshIntervalMs,
      model: config.model,
      baseURL: config.baseURL,
      lmcOnline,
      detectedModels: detectedModels.slice(),
      activeModel,
      selectedSource,
      activeBaseURL,
      mechanicalFallback,
      lastProbeAt,
      lastTickAt,
      lastLlmAt,
      lastHeartbeatAt,
      dayPhase: lastDayPhase || dayPhaseOf(lastTickAt || t),
      lastError: lastError,
      lastLlmPreview,
      stats: { ...stats },
      notes: notes.slice(0, LOW_POWER_NOTE_MAX).map((n) => ({ ...n })),
      recentSparks: recentSparks.slice(0, LOW_POWER_SPARK_MAX).map((s) => ({ ...s })),
      directives: currentDirs,
      controlOverride,
      brainRouteTakeover: brainRouteOverlay ? {
        active: true, tier: brainRouteOverlay.tier, effective: brainRouteOverlay.mode, consecutiveDegradedTicks,
      } : { active: false, tier: null },
      heartbeat: {
        ...scheduler.getHeartbeatStatus(t),
        passiveOnly: isPassiveOnly(),
      },
      pipeline: {
        ...pipelineSnap,
        passiveOnly: isPassiveOnly(),
        schedule: {
          ...(pipelineSnap?.schedule && typeof pipelineSnap.schedule === 'object' ? pipelineSnap.schedule : {}),
          ...(isPassiveOnly() ? { nextTickAt: null, nextReason: '桥仅采集，由 DSH 主调度' } : {}),
        },
        directives: currentDirs,
        controlOverride,
      },
      config: { ...config },
    };
  }

  function scheduleNext() {
    if (timer) {
      clearTimeoutImpl(timer);
      timer = null;
    }
    if (!running || config.mode === 'off' || isPassiveOnly()) return;
    const delay = Math.max(1000, Number(refreshIntervalMs) || config.standbyIntervalMs);
    timer = setTimeoutImpl(() => {
      timer = null;
      void tick().catch((error) => {
        stats.errors += 1;
        lastError = 'tick: ' + String(error?.message ?? error).slice(0, 120);
        scheduleNext();
      });
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function start() {
    if (running || config.mode === 'off') return;
    if (isPassiveOnly()) {
      logger('[low-power] passiveOnly 模式已启用，冻结桥侧主动巡检与软唤醒计时（让渡至 DSH :3220）');
      return;
    }
    running = true;
    // 首次不抢启动资源：等一个完整间隔，之后按 VRR 自我续期。
    scheduleNext();
    logger(`[low-power] 已启动（mode=${config.mode}，首个巡检 ${Math.round(refreshIntervalMs / 1000)}s 后）`);
  }

  function stop() {
    running = false;
    if (timer) {
      clearTimeoutImpl(timer);
      timer = null;
    }
  }

  function chooseFocus(signals, opts = {}) {
    const keys = Array.isArray(signals?.keys) ? signals.keys : [];
    // 占位/哨兵（如 group:1 的 lastMessageAt=0）不许成为观察焦点。
    const valid = keys.filter((k) => {
      if (!k || typeof k.key !== 'string' || !k.key) return false;
      const last = Number(k.lastMessageAt);
      return Number.isFinite(last) && last > 0;
    });
    // 先只在“允许主动”的会话里选；一个都没有时按既有安全回退（默认仍可观察，
    // 但 heartbeatDue 会被 proactiveAllowed 再拦一次；显式 allowDisallowed=false 则直接不选）。
    const allowed = valid.filter((k) => k.proactiveAllowed !== false);
    const allowFallback = opts.allowDisallowed !== false;
    const pool = allowed.length > 0 ? allowed : (allowFallback ? valid : []);
    if (pool.length === 0) return null;
    const ownerKey = String(signals?.ownerPresence?.lastKey || '');
    if (ownerKey) {
      const ownerHit = pool.find((k) => String(k.key) === ownerKey);
      if (ownerHit) return ownerHit;
    }
    const withUnread = pool.filter((k) => (Number(k.unread) || 0) > 0);
    if (withUnread.length > 0) {
      withUnread.sort((a, b) => (Number(b.unread) || 0) - (Number(a.unread) || 0));
      return withUnread[0];
    }
    return pool[0];
  }

  /** 主动打扰许可：会话级优先，其次信号级，缺省 true（兼容 W17 老信号）。 */
  function focusProactiveAllowed(focus, signals) {
    if (focus && typeof focus.proactiveAllowed === 'boolean') return focus.proactiveAllowed;
    if (signals && typeof signals.proactiveAllowed === 'boolean') return signals.proactiveAllowed;
    return true;
  }

  function maybeSoftWake(noteText, focus, nowMs, meta = {}) {
    if (isPassiveOnly()) return false;
    if (!focus || !focus.key) return false;
    if (typeof deps.softWake !== 'function') return false;
    if (isNightHour(nowMs, config)) return false;                       // 夜间勿扰
    if (nowMs - lastSoftWakeAt < config.softWakeCooldownMs) return false; // 冷却
    const isHeartbeat = meta.kind === 'heartbeat';
    // 所有软唤醒路径（心跳与 change）都必须尊重会话/信号级 proactiveAllowed；
    // 否则 groupsEnabled=false 的群聊会被“有新消息”的 change 路径绕过门禁。
    if (focus.proactiveAllowed === false || meta.proactiveAllowed === false) return false;
    // W231-B1：严格零自然语言关键词正则。只认结构化语义分支（wake / curiosity_nudge）
    // 或显式机械放行（explicitWake，例如 0-Token 心跳笔记）；
    // silent / user_stepped_away ⇒ 只记笔记与状态，绝不软唤醒。
    const branch = String(meta.branch || '');
    if (branch === 'silent' || branch === 'user_stepped_away') return false;
    const structuredAllow =
      branch === 'wake' ||
      branch === 'curiosity_nudge' ||
      meta.explicitWake === true;
    // 旧三行格式（无 branch）的兼容路径：只认「标题：细节」这一结构形态（全角冒号分段），
    // 不做任何词表/关键词匹配——是否打扰的语义判断一律交给 :8085 的语义输出。
    const legacyHeadline = branch === '' && typeof noteText === 'string' && noteText.includes('：');
    if (!structuredAllow && !legacyHeadline) return false;
    const phase = meta.dayPhase || dayPhaseOf(nowMs);
    // 软唤醒正文前附客观时间前缀：主脑看到的是「为什么现在抬头」，不是小脑的臆测。
    const wakeText = `【时间与节奏感知｜${phase}】${noteText}`;
    const wakeMeta = { ...meta, dayPhase: phase };
    if (isHeartbeat) wakeMeta.kind = 'heartbeat';
    else delete wakeMeta.kind; // 动态变化不冒充心跳，交给桥侧默认（signal）
    let ok = false;
    try {
      ok = deps.softWake(focus.key, wakeText, wakeMeta) === true;
    } catch (error) {
      logger('[low-power] 软唤醒失败：' + (error?.message ?? error));
      ok = false;
    }
    if (ok) {
      lastSoftWakeAt = nowMs;
      stats.softWakes += 1;
    }
    return ok;
  }

  /**
 * 探活候选顺序（W35）：当前选定后端优先，其次 standaloneEndpoints（与主地址相同的跳过）。
 * 默认 standaloneEndpoints 为空 ⇒ 候选只有 8080 LMC，行为与 W17/W31 完全一致。
 */
function endpointCandidates() {
  const candidates = [];
  const primaryIsLmc = config.baseURL === LOW_POWER_BASE_URL;
  // W231-B1：standalone 档只探独立小模型端点，绝不探测 8080 LMC（也不误报 lmc_offline_backoff）。
  if (config.profile === 'standalone') {
    if (!primaryIsLmc && config.baseURL) {
      candidates.push({
        id: 'primary',
        source: 'standalone',
        baseURL: config.baseURL,
        model: config.model,
      });
    }
    for (const ep of config.standaloneEndpoints) {
      if (ep.baseURL === LOW_POWER_BASE_URL) continue;
      if (candidates.some((c) => c.baseURL === ep.baseURL)) continue;
      candidates.push({ id: ep.id, source: 'standalone', baseURL: ep.baseURL, model: ep.model });
    }
    return candidates;
  }
  candidates.push({
    id: primaryIsLmc ? 'lmc' : 'primary',
    source: primaryIsLmc ? 'lmc' : 'standalone',
    baseURL: config.baseURL,
    model: config.model,
  });
  for (const ep of config.standaloneEndpoints) {
    if (ep.baseURL === config.baseURL) continue;
    candidates.push({ id: ep.id, source: 'standalone', baseURL: ep.baseURL, model: ep.model });
  }
  return candidates;
}

/** 单个端点探活：GET {baseURL}/models，短超时 1.5s，失败不抛（返回带 error 的空结果）。 */
async function probeOneEndpoint(candidate) {
  const timeoutMs = Math.min(1500, Math.max(500, Number(config.timeoutMs) || 1500));
  const controller = new AbortController();
  const timerId = setTimeoutImpl(() => { try { controller.abort(); } catch { /* abort 失败不影响收尾 */ } }, timeoutMs);
  try {
    const res = await fetchImpl(`${candidate.baseURL}/models`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res || res.ok === false) throw new Error('models_http_' + (res?.status ?? 'no_response'));
    const data = await res.json();
    const list = Array.isArray(data?.data) ? data.data : [];
    const ids = [];
    for (const item of list) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (id && ids.length < 20 && !ids.includes(id)) ids.push(id);
    }
    return { candidate, ids, error: '' };
  } catch (error) {
    return { candidate, ids: [], error: String(error?.message ?? error).slice(0, 120) };
  } finally {
    clearTimeoutImpl(timerId);
  }
}

/**
 * 探测本机回环模型端点（默认只打 8080 LMC；W35 起按候选顺序补探独立端口）。
 * 结果写回 detectedModels / activeModel / activeBaseURL / selectedSource / lmcOnline / mechanicalFallback。
 * 全部不可用 ⇒ selectedSource='none'、mechanicalFallback=true（0 Token 机械模式，绝不切云）。
 */
async function probeModels() {
  lastProbeAt = now();
  const candidates = endpointCandidates();
  let lastProbeError = '';
  for (const candidate of candidates) {
    const hit = await probeOneEndpoint(candidate);
    if (hit.ids.length > 0) {
      detectedModels = hit.ids;
      lmcOnline = true;
      mechanicalFallback = false;
      activeBaseURL = candidate.baseURL;
      selectedSource = candidate.source;
      activeModel = chooseProbeModel(detectedModels, candidate.model);
      // W68：冷启动失败写下的 probe: 错误在本次命中后必须清掉，否则面板永久挂着假故障。
      if (String(lastError).startsWith('probe:')) lastError = '';
      if (candidate.source === 'standalone') {
        logger(`[low-power] 使用本机独立端点「${candidate.id}」（${candidate.baseURL}）`);
      }
      return {
        online: true,
        activeModel,
        detectedModels: detectedModels.slice(),
        mechanicalFallback: false,
        selectedSource,
        baseURL: candidate.baseURL,
      };
    }
    lastProbeError = hit.error || ('no_model@' + candidate.id);
  }
  detectedModels = [];
  lmcOnline = false;
  activeModel = null;
  activeBaseURL = null;
  selectedSource = 'none';
  mechanicalFallback = true;
  const offlineTag = config.profile === 'standalone'
    ? 'standalone_unavailable'
    : (lastProbeError || 'all_endpoints_unavailable');
  lastError = 'probe: ' + String(
    config.profile === 'standalone' && lastProbeError
      ? `${offlineTag}: ${lastProbeError}`
      : offlineTag,
  ).slice(0, 120);
  logger('[low-power] 本机回环模型端点均不可用，回归机械模式（不切云模型）：' + lastError);
  return {
    online: false,
    activeModel: null,
    detectedModels: [],
    mechanicalFallback: true,
    selectedSource: 'none',
    baseURL: null,
  };
}

/** auto = 优先 LMC CHAT，否则第一个已加载模型；显式名不在列表则记日志并回落第一个（开啥用啥）。 */
function chooseProbeModel(models, endpointModel) {
  const requested = String(endpointModel ?? config.model ?? LOW_POWER_AUTO_MODEL);
  if (requested === LOW_POWER_AUTO_MODEL) {
    return models.includes('LMC CHAT') ? 'LMC CHAT' : models[0];
  }
  if (models.includes(requested)) return requested;
  logger(`[low-power] 指定模型「${requested}」未在 /v1/models 列表中，回落「${models[0]}」`);
  return models[0];
}

/**
 * W231-B1：本机小模型单次对话调用（Stage 3 / Stage 4 共用）。
 * 只打本机回环端点，绝不外发云端；thinking 控制被拒时按 compat 重试一次。
 */
async function postLocalChat({ model, messages, maxTokens, enableThinking = false }) {
  let body = buildLowPowerRequestBody({ model, messages, maxTokens, compat: enableThinking === true });
  const controller = new AbortController();
  const timeoutTimer = setTimeoutImpl(() => {
    try { controller.abort(); } catch { /* abort 失败不影响收尾 */ }
  }, config.timeoutMs);
  try {
    const chatUrl = `${activeBaseURL || config.baseURL}/chat/completions`;
    const send = async (payload) => fetchImpl(chatUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    let res = await send(body);
    if (isThinkingControlRejection(res)) {
      body = buildLowPowerRequestBody({ model, messages, maxTokens, compat: true });
      res = await send(body);
    }
    if (!res || res.ok === false) throw new Error('http_' + (res?.status ?? 'no_response'));
    const data = await res.json();
    const message = data?.choices?.[0]?.message ?? {};
    return {
      contentText: messageContentText(message.content),
      reasoningText: messageContentText(message.reasoning_content ?? message.reasoning),
      rawData: data,
    };
  } finally {
    clearTimeoutImpl(timeoutTimer);
  }
}

/**
 * W231-B1：Stage 2 L0 硬闸 → Stage 3 L1 语义门控 → Stage 4 第一人称微思考（CerebellumSpark）。
 * 只在 deps.getContinuityCapsule 存在时启用；任一环节失败由 runLlm 统一降级等待。
 */
async function runCapsulePipeline(ctx) {
  const focusKey = String(ctx.focus?.key || 'default');
  lastFocusKey = focusKey;
  const focusUnread = (ctx.focus && Number.isFinite(Number(ctx.focus.unread)))
    ? Number(ctx.focus.unread)
    : ctx.unreadTotal;
  const l0 = scheduler.evaluateL0HardGate(
    {
      roomKey: focusKey,
      isBusy: ctx.isBusy === true,
      hasFreshUnread: typeof ctx.focus?.hasFreshUnread === 'boolean' ? ctx.focus.hasFreshUnread : ctx.hasFreshUnread,
      unreadCount: focusUnread,
      hasPendingScheduledWake: ctx.hasPendingScheduledWake === true,
      manualSleepLocked: ctx.manualSleepLocked === true,
      cloudBudgetTripped: ctx.cloudBudgetTripped === true,
    },
    { key: focusKey },
    ctx.nowMs,
  );
  if (!l0.allowLocalReflect) {
    return { llm: false, skippedByL0: true, l0 };
  }

  const capsule = await deps.getContinuityCapsule(ctx);
  const requestModel = ctx.model || activeModel || config.model;
  // W239：recentTurns 三级兜底（ctx → capsule → focus），供 sourceRef 溯源使用，不额外消耗 LLM。
  const recentTurns = Array.isArray(ctx.recentTurns) && ctx.recentTurns.length > 0
    ? ctx.recentTurns
    : (Array.isArray(capsule?.recentTurns) && capsule.recentTurns.length > 0
      ? capsule.recentTurns
      : (Array.isArray(ctx.focus?.recentTurns) ? ctx.focus.recentTurns : []));

  const activeDirs = activeDirectivesFor(focusKey, ctx.nowMs);

  // Stage 3: L1 轻量语义门控（enable_thinking: false, max_tokens: 160）
  stats.llmCalls += 1;
  lastLlmAt = ctx.nowMs;
  const prePrompt = buildPreJudgePrompt(capsule, recentTurns);
  const preMessages = appendDirectiveBlockToMessages(prePrompt.messages, activeDirs);
  const preRes = await postLocalChat({
    model: requestModel,
    messages: preMessages,
    maxTokens: prePrompt.maxTokens,
    enableThinking: false,
  });
  const preJudge = parsePreJudgeJson(preRes.contentText || preRes.reasoningText);
  const l1 = scheduler.applyL1SemanticGate(focusKey, preJudge, ctx.nowMs);
  lmcOnline = true;
  mechanicalFallback = false;

  if (!l1.allowDeepThink) {
    return { llm: true, lmcOnline: true, stage: 'l1_stopped', l0, l1, preJudge, softWake: false };
  }

  // Stage 4: 第一人称深度微思考 -> CerebellumSpark
  stats.llmCalls += 1;
  lastLlmAt = ctx.nowMs;
  const sparkPrompt = buildSparkReflectionPrompt(capsule, {
    triggerKind: ctx.triggerKind,
    preJudge,
    focusHint: ctx.scopeLabel,
  });
  const sparkMessages = appendDirectiveBlockToMessages(sparkPrompt.messages, activeDirs);
  const sparkRes = await postLocalChat({
    model: requestModel,
    messages: sparkMessages,
    maxTokens: sparkPrompt.maxTokens,
    enableThinking: false,
  });
  const rawSparkText = sparkRes.contentText || sparkRes.reasoningText;
  const rawSparkJson = extractLowPowerJson(rawSparkText);
  const spark = parseSparkJson(rawSparkText);
  scheduler.recordStage4Result(focusKey, spark, ctx.nowMs);

  const rawDirId = typeof rawSparkJson?.directiveId === 'string' ? rawSparkJson.directiveId.trim() : '';
  const matchedDirective = activeDirs.find(
    (d) => (rawDirId && d.id === rawDirId)
      || (spark.themeKey && d.id.toLowerCase() === String(spark.themeKey).trim().toLowerCase()),
  ) || null;
  if (matchedDirective) {
    matchedDirective.lastMatchedAt = ctx.nowMs;
    matchedDirective.lastHitSummary = String(spark.sparkSummary || spark.continuityRef || '').slice(0, 120);
  }

  // W239：零 LLM Token 的溯源把手——只从既有 recentTurns 抽元数据。
  const sourceRef = buildSparkSourceRef(recentTurns, focusKey);
  const sparkEntry = {
    at: ctx.nowMs,
    roomKey: focusKey,
    prefixHash: capsule.prefixHash,
    ...spark,
    ...(sourceRef ? { sourceRef } : {}),
    ...(matchedDirective ? { source: 'directive_hit', directiveId: matchedDirective.id } : {}),
  };
  recentSparks.unshift(sparkEntry);
  if (recentSparks.length > LOW_POWER_SPARK_MAX) recentSparks.length = LOW_POWER_SPARK_MAX;

  const scope = scopeOfKey(focusKey);
  if (scope) {
    const compatNote = {
      at: ctx.nowMs,
      scope,
      saw: spark.continuityRef || spark.sparkSummary || '潜意识微思考完成',
      feeling: spark.moodShift || spark.verdict,
      note: spark.sparkSummary || spark.suggestedAction?.why || spark.verdict,
      branch: spark.verdict === 'wake_explore_or_plan'
        ? 'curiosity_nudge'
        : (spark.verdict === 'wake_chat' ? 'wake' : 'silent'),
      topic: spark.suggestedAction?.topic || spark.themeKey || '',
      tier: ctx.tier,
      kind: 'spark',
    };
    notes.unshift(compatNote);
    if (notes.length > LOW_POWER_NOTE_MAX) notes.length = LOW_POWER_NOTE_MAX;
  }

  if (typeof deps.onSpark === 'function') {
    try {
      await deps.onSpark(sparkEntry, ctx.focus, { ...(sourceRef ? { sourceRef } : {}) });
    } catch (err) {
      logger('[low-power] onSpark 回调异常：' + String(err?.message ?? err).slice(0, 120));
    }
  }

  let woke = false;
  const wantsCloudWake = spark.verdict === 'wake_chat' || spark.verdict === 'wake_explore_or_plan';
  if (wantsCloudWake && l0.allowCloudWake && !scheduler.isThemeSuppressed(focusKey, spark.themeKey, ctx.nowMs)) {
    const wakeBranch = spark.verdict === 'wake_explore_or_plan' ? 'curiosity_nudge' : 'wake';
    woke = maybeSoftWake(spark.sparkSummary || spark.suggestedAction?.why || spark.verdict, ctx.focus, ctx.nowMs, {
      idleMs: ctx.idleMs,
      dayPhase: ctx.dayPhase,
      proactiveAllowed: ctx.proactiveAllowed,
      branch: wakeBranch,
      topic: spark.suggestedAction?.topic || spark.themeKey,
      spark: sparkEntry,
      ...(sourceRef ? { sourceRef } : {}),
    });
    if (woke) {
      scheduler.recordCloudWake(focusKey, ctx.nowMs);
      if (matchedDirective && matchedDirective.once === true) {
        matchedDirective.status = 'completed';
      }
    }
  }

  persist('spark');
  return { llm: true, lmcOnline: true, stage: 'stage4_spark', l0, l1, spark: sparkEntry, softWake: woke };
}

async function runLlm(ctx) {
    if (typeof deps.getContinuityCapsule === 'function') {
      try {
        return await runCapsulePipeline(ctx);
      } catch (error) {
        lmcOnline = false;
        mechanicalFallback = true;
        stats.errors += 1;
        lastError = String(error?.message ?? error).slice(0, 160);
        logger('[low-power] 小脑胶囊管线失败，降级等待（不切云模型）：' + lastError);
        return { llm: true, lmcOnline: false, degraded: true, error: lastError };
      }
    }
    stats.llmCalls += 1;
    lastLlmAt = ctx.nowMs;
    const requestModel = ctx.model || activeModel || config.model;
    const messages = [
      { role: 'system', content: CEREBELLUM_SYSTEM },
      { role: 'user', content: buildCerebellumUser(ctx) },
    ];
    let body = buildLowPowerRequestBody({ model: requestModel, messages, maxTokens: config.maxTokens });
    const controller = new AbortController();
    const timeoutTimer = setTimeoutImpl(() => {
      try { controller.abort(); } catch { /* abort 失败不影响收尾 */ }
    }, config.timeoutMs);

    try {
      const chatUrl = `${activeBaseURL || config.baseURL}/chat/completions`;
      const send = async (payload) => fetchImpl(chatUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      let res = await send(body);
      if (isThinkingControlRejection(res)) {
        logger('[low-power] endpoint rejected thinking controls (http_' + (res?.status ?? 'no_response') + '), retrying without them');
        body = buildLowPowerRequestBody({ model: requestModel, messages, maxTokens: config.maxTokens, compat: true });
        res = await send(body);
      }
      if (!res || res.ok === false) throw new Error('http_' + (res?.status ?? 'no_response'));
      const data = await res.json();
      const message = data?.choices?.[0]?.message ?? {};
      const contentText = messageContentText(message.content);
      const reasoningText = messageContentText(message.reasoning_content ?? message.reasoning);
      const combinedText = [contentText, reasoningText].filter(Boolean).join('\n');
      // W230-D：先按四分支语义解析（新格式）；旧三行文本原样兼容，行为不变。
      const decision = parseCerebellumDecision(contentText);
      const reasoned = decision.legacy ? parseCerebellumDecision(reasoningText) : null;
      const triple = parseTripleNote(contentText)
        || parseTripleNote(reasoningText)
        || (decision && (decision.saw || decision.feeling || decision.note) ? decision : null);
      // 只有显式给出 branch 的 JSON 才算语义分支；legacy 三行绝不冒充 wake。
      const branch = !decision.legacy
        ? decision.branch
        : (reasoned && !reasoned.legacy ? reasoned.branch : '');
      const topic = String((!decision.legacy ? decision.topic : '') || (reasoned && !reasoned.legacy ? reasoned.topic : '') || '').slice(0, 120);
      lmcOnline = true;
      mechanicalFallback = false;
      if (!triple) {
        stats.errors += 1;
        lastError = 'llm_format_invalid';
        lastLlmPreview = previewForDiagnostics(combinedText || JSON.stringify(data ?? {}));
        logger('[low-power] cerebellum output is not triple/json; dropped (preview=' + JSON.stringify(lastLlmPreview) + ')');
        return { llm: true, lmcOnline: true, error: 'format' };
      }
      lastLlmPreview = '';
      lastError = '';
      const scope = scopeOfKey(ctx.focus?.key ?? '');
      if (!scope) {
        // 拿不到观察域就绝不落笔记：宁可少记，也不能把私聊内容挂到群里。
        return { llm: true, lmcOnline: true, skippedScope: true };
      }
      const note = {
        at: now(),
        scope,
        saw: triple.saw,
        feeling: triple.feeling,
        note: triple.note,
        branch: branch || 'legacy',
        topic,
        tier: ctx.tier,
        kind: ctx.triggerKind === 'heartbeat' ? 'heartbeat' : 'change',
      };
      notes.unshift(note);
      if (notes.length > LOW_POWER_NOTE_MAX) notes.length = LOW_POWER_NOTE_MAX;
      // kind 只对心跳显式标注：动态变化的软唤醒保持桥侧默认（signal），不误伤既有口径。
      const wakeMeta = {
        idleMs: ctx.idleMs,
        dayPhase: ctx.dayPhase,
        proactiveAllowed: ctx.proactiveAllowed,
        branch,
        topic,
        saw: triple.saw,
        feeling: triple.feeling,
        note: triple.note,
      };
      if (note.kind === 'heartbeat') wakeMeta.kind = 'heartbeat';
      const woke = maybeSoftWake(triple.note, ctx.focus, ctx.nowMs, wakeMeta);
      persist('note');
      return { llm: true, lmcOnline: true, note, branch: branch || 'legacy', topic, softWake: woke };
    } catch (error) {
      // 8080 离线 / 超时 / 报错：只降级等待，绝不改切外部云模型。
      lmcOnline = false;
      mechanicalFallback = true;
      stats.errors += 1;
      lastError = String(error?.message ?? error).slice(0, 160);
      logger('[low-power] LMC 不可用，降级等待（不切云模型）：' + lastError);
      return { llm: true, lmcOnline: false, degraded: true, error: lastError };
    } finally {
      clearTimeoutImpl(timeoutTimer);
    }
  }

  /**
   * 0 模型心跳笔记（W31）：只记客观时间事实，不猜情绪、不替主脑拟回复。
   * 观察域拿不到时宁可不记（与 LLM 路径同一隔离铁律）。
   */
  function recordRhythmHeartbeatNote(rhythm, focus, nowMs) {
    const scope = scopeOfKey(focus?.key ?? '');
    if (!scope) return null;
    const idleMinutes = rhythm.idleMs === null ? null : Math.max(0, Math.round(rhythm.idleMs / 60000));
    const saw = idleMinutes === null
      ? `没有可用的时间锚点（当前${rhythm.dayPhase}）`
      : `距上次互动已安静 ${idleMinutes} 分钟（进入${rhythm.dayPhase}）`;
    const note = {
      at: nowMs,
      scope,
      saw: saw.slice(0, 200),
      feeling: '时间节律',
      note: '可以抬头看一眼：长沉默时间节律到期',
      tier,
      kind: 'heartbeat',
    };
    notes.unshift(note);
    if (notes.length > LOW_POWER_NOTE_MAX) notes.length = LOW_POWER_NOTE_MAX;
    const woke = maybeSoftWake(note.note, focus, nowMs, {
      kind: 'heartbeat',
      explicitWake: true,
      idleMs: rhythm.idleMs,
      dayPhase: rhythm.dayPhase,
      proactiveAllowed: rhythm.proactiveAllowed,
    });
    persist('note');
    return { note, softWake: woke };
  }

  async function tick(options = {}) {
    const force = options.force === true;
    if (config.mode === 'off') {
      return { ok: true, skipped: true, reason: 'off', tier: 'off' };
    }
    if (isPassiveOnly() && options.allowInPassiveOnly !== true) {
      return { ok: true, skipped: true, reason: 'bridge_passive_only', tier: 'passive', passiveOnly: true };
    }
    if (ticking) {
      return { ok: true, skipped: true, reason: 'busy' };
    }
    ticking = true;
    try {
      const t = now();
      stats.ticks += 1;
      lastTickAt = t;
      let signals = {};
      try {
        signals = (typeof deps.readSignals === 'function' ? deps.readSignals() : null) || {};
      } catch (error) {
        stats.errors += 1;
        lastError = 'signals: ' + String(error?.message ?? error).slice(0, 120);
        signals = {};
      }
      const unreadTotal = Number(signals.unreadTotal) || 0;
      const lastMessageAt = Number(signals.lastMessageAt) || 0;
      const activity = { unreadTotal, unreadDelta: unreadTotal - prevUnreadTotal, lastMessageAt };
      const picked = pickTier({ activity, cfg: config, nowMs: t });
      tier = picked.tier;
      refreshIntervalMs = picked.intervalMs;

      // 时间感知（W31）：真实流逝时间 + 昼夜时段边沿，全部来自信号里的时间戳。
      const rhythm = rhythmOf(signals, t, lastDayPhase);
      if (!heartbeatInitialized) {
        // 首跳只立基准：同一时间戳连跳两拍仍是 elapsed=0，照旧走 Gate 0（W17 旧契约不破）。
        lastHeartbeatAt = t;
        heartbeatInitialized = true;
      }
      lastDayPhase = rhythm.dayPhase;

      const fp = signalFingerprint(signals);
      const changed = force || fp !== lastFingerprint;
      const focus = chooseFocus(signals);
      const proactiveAllowed = focusProactiveAllowed(focus, signals);
      const phaseEdgeDue = rhythm.phaseChanged
        && rhythm.idleMs !== null
        && rhythm.idleMs >= PHASE_EDGE_MIN_IDLE_MS;
      const heartbeatDue = !changed
        && !!focus && typeof focus.key === 'string' && focus.key !== ''
        && !isNightHour(t, config)
        && proactiveAllowed !== false
        && ((t - lastHeartbeatAt) >= config.heartbeatIntervalMs || phaseEdgeDue);

      if (!changed && !heartbeatDue) {
        stats.gateSkipped += 1;
        scheduleNext();
        return { ok: true, skipped: true, reason: 'gate0', tier, refreshIntervalMs };
      }
      const triggerKind = changed ? 'change' : 'heartbeat';
      if (triggerKind === 'heartbeat') {
        // 心跳承接：不丢这一拍，但也不伪造「有新消息」——只刷新心跳基准。
        stats.heartbeats += 1;
        lastHeartbeatAt = t;
      }
      lastFingerprint = fp;
      prevUnreadTotal = unreadTotal;
      stats.observed += 1;

      // Gate 0 放行后才探测本机模型（开啥用啥）；8080 离线 / 无已加载模型 ⇒ 回归 0 Token 机械模式。
      const probe = await probeModels();
      if (config.mode !== 'vrr' || mechanicalFallback === true) {
        // subtick / 离线机械回退：心跳也只写纯客观时间笔记，0 次本地模型调用。
        const beat = triggerKind === 'heartbeat'
          ? recordRhythmHeartbeatNote(rhythm, focus, t)
          : null;
        scheduleNext();
        return {
          ok: true,
          skipped: false,
          triggerKind,
          mode: config.mode,
          tier,
          refreshIntervalMs,
          llm: false,
          mechanicalMode: true,
          mechanicalFallback: mechanicalFallback === true,
          lmcOnline: lmcOnline === true,
          activeModel,
          detectedModels: detectedModels.slice(),
          probeOnline: probe.online === true,
          note: beat ? beat.note : null,
          softWake: beat ? beat.softWake : false,
        };
      }

      const scopeLabel = focus ? (String(focus.key).startsWith('group:') ? '群聊' : '私聊') : '本机';
      const generation = takeoverGeneration;
      const llm = await runLlm({
        nowMs: t,
        tier,
        intervalMs: refreshIntervalMs,
        unreadTotal,
        unreadDelta: activity.unreadDelta,
        lastMessageAt,
        sinceIncomingMs: rhythm.sinceIncomingMs,
        sinceAiReplyMs: rhythm.sinceAiReplyMs,
        idleMs: rhythm.idleMs,
        dayPhase: rhythm.dayPhase,
        triggerKind,
        proactiveAllowed,
        isOwnerChat: focus?.isOwnerChat === true || focus?.isOwnerChannel === true,
        ownerPresence: signals.ownerPresence,
        motionSignificant: signals.motionSignificant === true,
        subtitleChanged: signals.subtitleChanged === true,
        focus,
        // W239：把小脑已有的 recentTurns 透传给 Stage 3/4，零额外请求。
        recentTurns: Array.isArray(focus?.recentTurns)
          ? focus.recentTurns
          : (Array.isArray(signals.recentTurns) ? signals.recentTurns : undefined),
        scopeLabel,
        model: activeModel,
      });
      // 只反映完整推理轮次的降级，不能让这项诊断触发 recordLmcOutcome 的路由副作用。
      if (brainRouteOverlay && generation === takeoverGeneration && llm.llm) {
        if (llm.degraded) consecutiveDegradedTicks++;
        else if (llm.lmcOnline && !llm.error) consecutiveDegradedTicks = 0;
      }
      await maybeCheckRoomCompress(t, rhythm.idleMs);
      persist('tick');
      scheduleNext();
      return { ok: true, skipped: false, triggerKind, mode: 'vrr', tier, refreshIntervalMs, ...llm };
    } finally {
      ticking = false;
    }
  }

  async function maybeCheckRoomCompress(nowMs = now(), defaultIdleMs = 0) {
    if (typeof deps.getRoomsContext !== 'function' || typeof deps.triggerRoomCompress !== 'function') {
      return null;
    }
    try {
      const rooms = await deps.getRoomsContext(nowMs);
      const candidate = evaluateRoomCompressCandidate(rooms, {
        nowMs,
        defaultIdleMs,
        lastSentByRoom: lastCompressNudgeByRoom,
        allowSoft: !mechanicalFallback,
      });
      if (!candidate) return null;
      const sent = await deps.triggerRoomCompress(candidate.roomKey, candidate.contextTokens, candidate.reason);
      if (sent === true) {
        lastCompressNudgeByRoom.set(candidate.roomKey, nowMs);
        stats.compressNudges += 1;
        logger(`[low-power:compress] room=${candidate.roomKey} tokens=${candidate.contextTokens} reason=${candidate.reason}`);
        return candidate;
      }
    } catch (err) {
      logger('[low-power:compress] check failed: ' + String(err?.message ?? err).slice(0, 120));
    }
    return null;
  }

  function updateConfig(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, error: 'invalid_patch' };
    }
    const applied = {};
    const rejected = [];
    if (hasOwn(patch, 'mode')) {
      const mode = String(patch.mode ?? '');
      if (!LOW_POWER_MODES.has(mode)) return { ok: false, error: 'invalid_mode' };
      config = { ...config, mode };
      applied.mode = mode;
    }
    if (hasOwn(patch, 'profile')) {
      const profile = patch.profile === 'standalone' ? 'standalone' : 'auto';
      config = { ...config, profile };
      applied.profile = profile;
    }
    for (const [key, min, max] of [
      ['highIntervalMs', 1000, 86400000],
      ['standbyIntervalMs', 1000, 86400000],
      ['nightIntervalMs', 1000, 86400000],
      ['heartbeatIntervalMs', HEARTBEAT_INTERVAL_MIN, HEARTBEAT_INTERVAL_MAX],
      ['softWakeCooldownMs', 0, 86400000],
      ['nightStartHour', 0, 23],
      ['nightEndHour', 0, 23],
    ]) {
      if (!hasOwn(patch, key)) continue;
      const n = Number(patch[key]);
      if (!Number.isFinite(n)) { rejected.push(key); continue; }
      config = { ...config, [key]: Math.min(max, Math.max(min, Math.round(n))) };
      applied[key] = config[key];
    }
    if (hasOwn(patch, 'model')) {
      const model = String(patch.model ?? '').trim();
      if (!isLegalModelName(model)) rejected.push('model');
      else { config = { ...config, model }; applied.model = model; }
    }
    if (hasOwn(patch, 'baseURL')) {
      const base = canonicalBaseUrl(patch.baseURL);
      if (!base) rejected.push('baseURL');
      else { config = { ...config, baseURL: base }; applied.baseURL = base; }
    }
    if (hasOwn(patch, 'standaloneEndpoints')) {
      const eps = normalizeStandaloneEndpoints(patch.standaloneEndpoints);
      config = { ...config, standaloneEndpoints: eps };
      applied.standaloneEndpoints = eps;
    }
    for (const key of Object.keys(patch)) {
      if (!ALLOWED_PATCH_KEYS.has(key)) rejected.push(key);
    }
    // 任何路径都再收敛一次：即使有人手改 config，也不会把 model/baseURL 放出去。
    config = normalizeLowPowerConfig(config);
    tier = config.mode === 'off' ? 'off' : (tier === 'off' ? 'standby' : tier);
    if (config.mode === 'off') {
      stop();
    } else if (running) {
      reschedule();
    }
    persist('config');
    return {
      ok: true,
      applied,
      rejected,
      triggerNow: patch.triggerNow === true,
      config: { ...config },
    };
  }

  function reschedule() {
    if (!running) return;
    if (config.mode === 'off') { stop(); return; }
    scheduleNext();
  }

  function setBrainRouteTakeover(opts = {}) {
    takeoverGeneration++;
    consecutiveDegradedTicks = 0;
    const effective = opts?.effective === 'local_lmc'
      ? 'local_lmc'
      : opts?.effective === 'local_split'
        ? 'local_split'
        : 'cloud';
    const normalizedTier = (typeof opts?.tier === 'string' && opts.tier.trim()) ? opts.tier.trim().toLowerCase() : '256k';
    if (effective === 'local_lmc' || effective === 'local_split') {
      const isSplit = effective === 'local_split';
      const smallPort = Number.isFinite(Number(opts?.standalonePort)) && Number(opts.standalonePort) > 0
        ? Math.floor(Number(opts.standalonePort))
        : 8085;
      const smallModel = (typeof opts?.standaloneModel === 'string' && opts.standaloneModel.trim())
        ? opts.standaloneModel.trim()
        : 'auto';
      if (!brainRouteOverlay) {
        brainRouteOverlay = {
          mode: effective,
          tier: normalizedTier,
          standalonePort: isSplit ? smallPort : null,
          savedConfig: {
            mode: config.mode,
            profile: config.profile,
            baseURL: config.baseURL,
            model: config.model,
            highIntervalMs: config.highIntervalMs,
            standbyIntervalMs: config.standbyIntervalMs,
            softWakeCooldownMs: config.softWakeCooldownMs,
          },
          failCount: 0,
          onLmcUnavailable: typeof opts?.onLmcUnavailable === 'function' ? opts.onLmcUnavailable : null,
        };
      } else {
        brainRouteOverlay.mode = effective;
        brainRouteOverlay.tier = normalizedTier;
        brainRouteOverlay.standalonePort = isSplit ? smallPort : null;
        brainRouteOverlay.failCount = 0;
        if (typeof opts?.onLmcUnavailable === 'function') {
          brainRouteOverlay.onLmcUnavailable = opts.onLmcUnavailable;
        }
      }
      config.mode = 'vrr';
      if (isSplit) {
        // 本地大小脑分离：小脑独立跑在 GPU1 (:8085 等)，不抢占 :8080 主脑槽，恢复正常 VRR 节拍。
        config.profile = 'standalone';
        config.baseURL = `http://127.0.0.1:${smallPort}/v1`;
        config.model = smallModel;
        const saved = brainRouteOverlay.savedConfig;
        if (saved && Number.isFinite(Number(saved.highIntervalMs))) config.highIntervalMs = Number(saved.highIntervalMs);
        if (saved && Number.isFinite(Number(saved.standbyIntervalMs))) config.standbyIntervalMs = Number(saved.standbyIntervalMs);
        if (saved && Number.isFinite(Number(saved.softWakeCooldownMs))) config.softWakeCooldownMs = Number(saved.softWakeCooldownMs);
      } else {
        config.profile = 'auto';
        config.baseURL = 'http://127.0.0.1:8080/v1';
        config.model = 'LMC CHAT';
        // W249：本地托管大小脑合一模式下主脑与态势感知共用 :8080，统一拉长收集与软唤醒间隔，防止唤醒排队。
        config.highIntervalMs = Math.max(Number(config.highIntervalMs) || 0, 180000);
        config.standbyIntervalMs = Math.max(
          Number(config.standbyIntervalMs) || 0,
          (Number.parseInt(brainRouteOverlay.tier, 10) || 256) > 256 ? 420000 : 300000,
        );
        config.softWakeCooldownMs = Math.max(Number(config.softWakeCooldownMs) || 0, 900000);
      }
      refreshIntervalMs = config.highIntervalMs;
      reschedule();
      if (!isPassiveOnly()) void probeModels().catch(() => {});
      return { active: true, mode: effective, tier: brainRouteOverlay.tier, standalonePort: brainRouteOverlay.standalonePort };
    }
    const splitCerebellum = opts?.splitCerebellum !== false;
    const snap = brainRouteOverlay?.savedConfig || opts?.savedLowPower || null;
    brainRouteOverlay = null;
    if (snap && typeof snap === 'object') {
      if (typeof snap.mode === 'string') config.mode = snap.mode;
      if (typeof snap.profile === 'string') config.profile = snap.profile;
      if (typeof snap.baseURL === 'string' && canonicalBaseUrl(snap.baseURL)) config.baseURL = snap.baseURL;
      if (typeof snap.model === 'string') config.model = snap.model;
      if (Number.isFinite(Number(snap.highIntervalMs))) config.highIntervalMs = Number(snap.highIntervalMs);
      if (Number.isFinite(Number(snap.standbyIntervalMs))) config.standbyIntervalMs = Number(snap.standbyIntervalMs);
      if (Number.isFinite(Number(snap.softWakeCooldownMs))) config.softWakeCooldownMs = Number(snap.softWakeCooldownMs);
      refreshIntervalMs = config.mode === 'vrr' ? config.highIntervalMs : config.standbyIntervalMs;
    }
    if (!splitCerebellum) {
      config.profile = 'cloud';
      if (String(config.baseURL || '').includes(':8085')) {
        config.mode = 'off';
      }
    }
    reschedule();
    return { active: false, tier: null, splitCerebellum };
  }

  function recordLmcOutcome(ok, reason = 'lmc_error') {
    if (!brainRouteOverlay) return { fallbackTriggered: false };
    if (ok) {
      brainRouteOverlay.failCount = 0;
      return { fallbackTriggered: false };
    }
    brainRouteOverlay.failCount += 1;
    if (brainRouteOverlay.failCount >= 2) {
      const cb = brainRouteOverlay.onLmcUnavailable;
      setBrainRouteTakeover({ effective: 'cloud' });
      if (cb) {
        try { Promise.resolve(cb(reason)).catch(() => logger('[low-power] 路由协调回调失败')); }
        catch { logger('[low-power] 路由协调回调失败'); }
      }
      return { fallbackTriggered: true };
    }
    return { fallbackTriggered: false, failCount: brainRouteOverlay.failCount };
  }

  return {
    getStatus,
    getConfig,
    updateConfig,
    setBrainRouteTakeover,
    recordLmcOutcome,
    maybeCheckRoomCompress,
    tick,
    triggerNow: () => tick({ force: true }),
    start,
    stop,
    reschedule,
    noteActivity: (kind, ts, roomKey) => scheduler.noteActivity(kind, ts, roomKey),
    recordSparkFeedback: (key, feedback, ts) => scheduler.recordSparkFeedback(key, feedback, ts),
    getHeartbeatStatus: (ts, opts) => scheduler.getHeartbeatStatus(ts, opts),
    getPipelineSnapshot: (key, ts, signal, roomState) => {
      const t = Number.isFinite(Number(ts)) ? Number(ts) : now();
      return {
        ...scheduler.getPipelineSnapshot(key || lastFocusKey, t, signal, roomState),
        directives: listDirectives(t),
        controlOverride: scheduler.getControlOverride(t),
      };
    },
    assignDirective,
    cancelDirective,
    listDirectives,
    commandAwareness,
    setCompanionPlayingYield: (active) => { companionPlayingYield = active === true; },
    isCompanionPlayingYield: () => companionPlayingYield,
    // 测试与排查用：只读快照
    __debug: () => ({ config: { ...config }, notes: notes.slice(), recentSparks: recentSparks.slice(), stats: { ...stats }, running, lastFingerprint, lastHeartbeatAt, lastDayPhase, detectedModels: detectedModels.slice(), activeModel, mechanicalFallback, selectedSource, activeBaseURL, lastProbeAt }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// W230-D：小脑四分支语义决策 + selfWake 启动/睡眠纯判定
//
// 三条铁律：
//   1. 语义只来自小模型的结构化输出（branch 字段）——本文件不对对话正文做关键词匹配；
//   2. 小脑不亲自上网：这里只产出 branch / topic / saw / feeling / note，
//      真正逛 B 站、查资料一律交给被唤醒后的主脑；
//   3. 旧三行 {saw, feeling, note} 必须继续可用（legacy），不改变既有行为。
// ─────────────────────────────────────────────────────────────────────────────

/** 小脑允许输出的四个语义分支（silent / 走开 / 可以开口 / 好奇心点火）。 */
export const CEREBELLUM_BRANCHES = Object.freeze(['silent', 'user_stepped_away', 'wake', 'curiosity_nudge']);

/** selfWake 重启重排：错过 ≤30 分钟补发一次，超过即作废。 */
export const SELF_WAKE_MAX_STALE_MS = 30 * 60 * 1000;
/** 补发前的启动缓冲（避免和启动期其它初始化抢同一拍）。 */
export const SELF_WAKE_BOOT_DELAY_MS = 10 * 1000;

/**
 * 小脑四分支提示词（拼在既有 CEREBELLUM_SYSTEM 之后使用）。
 * 只要求结构化判断，不要求它产出回复正文，也不给它任何联网/抓取能力。
 */
export function buildCerebellumDecisionPrompt(context = {}) {
  const ctx = context && typeof context === 'object' ? context : {};
  const parts = [];
  const extra = String(ctx.systemSuffix || '').trim();
  if (extra) parts.push(extra);
  parts.push(
    '另外，请在三行笔记之后追加一个 JSON 对象，给出这次的语义分支判断（不要代码围栏、不要额外解释）：',
    '',
    '{"branch":"silent|user_stepped_away|wake|curiosity_nudge","topic":"最近在聊/在关注的一件事（≤40字，可空）","saw":"你注意到的客观事实（≤120字）","feeling":"当下直觉（≤120字）","note":"给主脑的一句提醒（≤120字）"}',
    'branch 只能取上面四个值之一，不得自创；拿不准就选 silent。',
    '',
    '分支含义：',
    '- silent：此刻没有值得开口的事，保持安静（主脑不会被唤醒）。',
    '- user_stepped_away：对方明确道别/离开/在忙，不要去打扰（主脑不会被唤醒）。',
    '- wake：可以开口。仅当确实有话可说、且现在开口自然时选它。',
    '- curiosity_nudge：氛围轻松、没有待处理的即时消息，但你注意到一个值得追一下的线索。',
    '',
    '铁律：',
    '1. 你只做判断，不写回复正文，也不要假装已经查过任何资料。',
    '2. 不要输出任何工具调用，不要联网，不要抓取网页——真正的查看由被唤醒的主脑完成。',
    '3. topic 只填对方话语里出现过的线索；没有就留空，不要编造。',
  );
  return parts.join('\n');
}

function normalizeCerebellumBranch(raw) {
  const v = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!v) return '';
  return CEREBELLUM_BRANCHES.includes(v) ? v : '';
}

/**
 * 解析小脑输出：优先四分支 JSON，其次旧三行/旧 JSON。
 * 返回 { branch, topic, saw, feeling, note, legacy, rawBranch }：
 *   - legacy=true 表示模型没给可识别的 branch，调用方必须走旧行为；
 *   - 任何字段缺失都留空字符串，绝不臆造。
 */
export function parseCerebellumDecision(rawContent) {
  const out = { branch: '', topic: '', saw: '', feeling: '', note: '', legacy: true, rawBranch: '' };
  const text = typeof rawContent === 'string' ? rawContent : '';
  if (!text.trim()) return out;
  const obj = extractLowPowerJson(text);
  const flat = obj ? unwrapLowPowerObject(obj) : null;
  if (flat && typeof flat === 'object' && !Array.isArray(flat)) {
    const rawBranch = pickAliasedField(flat, LOW_POWER_FIELD_ALIASES.branch, 40);
    out.rawBranch = rawBranch;
    const branch = normalizeCerebellumBranch(rawBranch);
    if (branch) {
      out.branch = branch;
      out.legacy = false;
    }
    out.topic = pickAliasedField(flat, LOW_POWER_FIELD_ALIASES.topic, 120);
    out.saw = pickAliasedField(flat, LOW_POWER_FIELD_ALIASES.saw, 200);
    out.feeling = pickAliasedField(flat, LOW_POWER_FIELD_ALIASES.feeling, 200);
    out.note = pickAliasedField(flat, LOW_POWER_FIELD_ALIASES.note, 200);
  }
  if (!out.saw && !out.feeling && !out.note) {
    // 旧三行文本（无 JSON）回落：只当笔记用，legacy 保持 true。
    const triple = parseTripleNote(text);
    if (triple) {
      out.saw = triple.saw;
      out.feeling = triple.feeling;
      out.note = triple.note;
    }
  }
  return out;
}

/**
 * 启动期 selfWake 重排判定（纯函数，桥侧只负责写回状态与排钟）。
 * 返回：
 *   { action:'reschedule', delayMs }  —— 未到期，按原 at 重排；
 *   { action:'late_fire',  delayMs }  —— 已过期但 ≤maxStaleMs，改为 now+delay 补发一次；
 *   { action:'expired_cleared' }      —— 过期太久，清空；
 *   { action:'skip' }                 —— 没有合法 at，跳过。
 */
export function decideSelfWakeBootAction({ at, now, maxStaleMs, bootDelayMs } = {}) {
  const atMs = Number(at);
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const maxStale = Number.isFinite(Number(maxStaleMs)) ? Number(maxStaleMs) : SELF_WAKE_MAX_STALE_MS;
  const bootDelay = Number.isFinite(Number(bootDelayMs)) ? Number(bootDelayMs) : SELF_WAKE_BOOT_DELAY_MS;
  if (!Number.isFinite(atMs) || atMs <= 0) return { action: 'skip' };
  if (atMs > nowMs) return { action: 'reschedule', delayMs: atMs - nowMs };
  const staleMs = nowMs - atMs;
  if (staleMs <= maxStale) return { action: 'late_fire', delayMs: bootDelay };
  return { action: 'expired_cleared', staleMs };
}

/**
 * selfWake 到点时的睡眠闸门（纯函数）。
 * 只有两种情况可以拦住她自己排的闹钟：
 *   1. 明确写了 sleepUntil 且还没到点（不是「潜水」这种自我状态）；
 *   2. 处于夜间静默段且 allowDuringSleep !== true。
 * 返回 { defer:boolean, reason, until? }。
 */
export function decideSelfWakeSleepGate({ allowDuringSleep, sleepUntil, now, quiet } = {}) {
  if (allowDuringSleep === true) return { defer: false, reason: 'allow_during_sleep' };
  const untilMs = Date.parse(String(sleepUntil ?? ''));
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (Number.isFinite(untilMs) && untilMs > nowMs) {
    return { defer: true, reason: 'explicit_sleep_until', until: untilMs };
  }
  if (quiet === true) return { defer: true, reason: 'night_quiet_window' };
  return { defer: false, reason: 'ok' };
}
