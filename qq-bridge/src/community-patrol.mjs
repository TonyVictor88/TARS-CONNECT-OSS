/**
 * W159-A：社区巡检（B站 / 小黑盒）判定与提示词，**纯模块、无副作用**。
 *
 * 边界（写死，别在这里加东西）：
 *   · 只做「要不要巡检」的判定与提示词拼装、状态文件的原子读写；
 *   · 不读凭据正文（只 stat 大小）、不发网络请求、不调模型、不写别的文件；
 *   · 只读工具白名单固定为本文件的 12 个常量（写工具一个都不许出现）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── 只读巡检工具面（严禁出现写工具或不存在的方法名）────────────────────────
/** B站公域只读（4 个）：搜索 / 详情 / 评论 / 转写。 */
export const BILIBILI_PATROL_TOOLS = Object.freeze([
  'mcp__bilibili__search_bilibili_videos',
  'mcp__bilibili__get_video_info',
  'mcp__bilibili__get_video_comments',
  'mcp__bilibili__get_video_transcript',
]);

/** 小黑盒公域只读（4 个）：帖子流 / 搜索 / 上下文 / 单帖。 */
export const XIAOHEIHE_PATROL_TOOLS = Object.freeze([
  'mcp__xiaoheihe__list_feeds',
  'mcp__xiaoheihe__search_posts',
  'mcp__xiaoheihe__get_post_context',
  'mcp__xiaoheihe__get_post',
]);

const PLATFORM_TOOLS = Object.freeze({
  bilibili: BILIBILI_PATROL_TOOLS,
  xiaoheihe: XIAOHEIHE_PATROL_TOOLS,
});
const PLATFORM_ORDER = Object.freeze(['bilibili', 'xiaoheihe']);
const PLATFORM_LABEL = Object.freeze({ bilibili: 'B站', xiaoheihe: '小黑盒' });

const DEFAULT_QUIET_HOURS = Object.freeze([0, 8]);
const DEFAULT_DAILY_QUOTA = 3;
const DEFAULT_COOLDOWN_MINUTES = 180;
const DEFAULT_CIRCUIT_BREAK_MINUTES = 360;
/** 仅用于展示/诊断的缺省跳过计数键（真值以状态文件里的计数为准）。 */
export const DEFAULT_SKIP_COUNTERS = Object.freeze({
  disabled: 0,
  quiet_hours: 0,
  deepseek_peak: 0,
  quota_exceeded: 0,
  cooldown: 0,
  no_credentials: 0,
  circuit_open: 0,
});
/** DeepSeek 计价高峰（北京时间，工作日）：09:00–12:00、14:00–18:00。 */
export const DEEPSEEK_PEAK_WINDOWS = Object.freeze([[9, 12], [14, 18]]);
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
/** 状态文件只允许这 6 个字段落盘（凭据路径、帖子正文一律不记）。 */
export const PATROL_STATE_FIELDS = Object.freeze([
  'date',
  'dailyCount',
  'lastPatrolAt',
  'lastPlatforms',
  'platformCooldownUntil',
  'skipCounters',
]);

function toInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalizePlatforms(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item ?? '').trim()).filter((item) => PLATFORM_ORDER.includes(item)))];
}

/** 本地自然日键 `YYYY-MM-DD`（判定日配额归零用；不用 UTC，避免跨时区错日）。 */
export function patrolDateKey(now = Date.now()) {
  const d = new Date(Number(now));
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 小时是否落在静默窗口内；`start === end` 视为空窗口；`start > end` 支持跨午夜。 */
export function isWithinQuietHours(hour, quietHours = DEFAULT_QUIET_HOURS) {
  const h = Number(hour);
  if (!Number.isInteger(h) || h < 0 || h > 23) return false;
  if (!Array.isArray(quietHours) || quietHours.length !== 2) return false;
  const start = toInt(quietHours[0], -1, -1, 24);
  const end = toInt(quietHours[1], -1, -1, 24);
  if (start < 0 || end < 0 || start === end) return false;
  if (start < end) return h >= start && h < end;
  return h >= start || h < end;
}

/**
 * 是否落在 DeepSeek 计价高峰（北京时间的周一至周五 09:00–12:00 / 14:00–18:00）。
 * 用固定 +08:00 偏移换算，不依赖宿主机时区与夏令时。
 */
export function isDeepSeekPeakHour(now = Date.now()) {
  const ms = Number(now);
  if (!Number.isFinite(ms)) return false;
  const beijing = new Date(ms + BEIJING_OFFSET_MS);
  if (Number.isNaN(beijing.getTime())) return false;
  const day = beijing.getUTCDay(); // 0 = 周日, 1..5 = 周一..周五
  if (day < 1 || day > 5) return false;
  const hour = beijing.getUTCHours();
  return DEEPSEEK_PEAK_WINDOWS.some(([start, end]) => hour >= start && hour < end);
}

/** 高峰避让开关：config 显式 false 或 FF_W159_AVOID_PEAK='0' 时关闭，其余默认开启。 */
export function isDeepSeekPeakAvoidanceEnabled(config = {}, env = process.env) {
  if (String(env?.FF_W159_AVOID_PEAK ?? '').trim() === '0') return false;
  return configSection(config).avoidDeepSeekPeak !== false;
}

function configSection(config) {
  const section = config?.socialV2?.communityPatrol;
  return section && typeof section === 'object' ? section : {};
}

/**
 * 只看本地凭据文件是否**就绪**（存在且大于 2 字节），绝不读正文、绝不抛错。
 * 返回值固定带 `ready` 数组，顺序 bilibili → xiaoheihe。
 */
export function detectReadyPlatforms(env = process.env) {
  const files = {
    bilibili: String(env?.BILIBILI_MCP_CONFIG || '').trim() || path.join(os.homedir(), '.bilibili-mcp', 'config.json'),
    xiaoheihe: String(env?.XHH_CREDENTIALS || '').trim() || path.join(os.homedir(), '.xiaoheihe-mcp', 'credentials.json'),
  };
  const result = { bilibili: false, xiaoheihe: false, ready: [] };
  for (const platform of PLATFORM_ORDER) {
    let ready = false;
    try {
      ready = fs.existsSync(files[platform]) && fs.statSync(files[platform]).size > 2;
    } catch {
      ready = false;
    }
    result[platform] = ready;
    if (ready) result.ready.push(platform);
  }
  return result;
}

/**
 * 综合判定这一轮该不该巡检。顺序固定：总开关 → 静默时段 → 日配额 → 冷却 → 凭据/熔断。
 * 任何不满足都返回 `{ eligible: false, reason, availablePlatforms: [] }`。
 */
export function evaluatePatrolEligibility({ now = Date.now(), config = {}, env = process.env, state = null } = {}) {
  const at = Number(now) || Date.now();
  const section = configSection(config);
  const fail = (reason) => ({ eligible: false, reason, availablePlatforms: [] });

  // 1) 总开关：默认关闭；FF=0 强制关闭，优先级最高。
  const flag = String(env?.FF_W159_COMMUNITY_PATROL ?? '').trim();
  if (flag === '0') return fail('disabled');
  const enabledByEnv = flag === '1';
  const enabledByConfig = section.enabled === true;
  if (!enabledByEnv && !enabledByConfig) return fail('disabled');

  // 2) 静默时段（本地小时）。
  const quietHours = Array.isArray(section.quietHours) ? section.quietHours : DEFAULT_QUIET_HOURS;
  const hour = new Date(at).getHours();
  if (isWithinQuietHours(hour, quietHours)) return fail('quiet_hours');

  // 3) DeepSeek 计价高峰避让（北京时间工作日 09–12 / 14–18；默认开启）。
  const avoidPeak = section.avoidDeepSeekPeak !== false
    && String(env?.FF_W159_AVOID_PEAK ?? '').trim() !== '0';
  if (avoidPeak && isDeepSeekPeakHour(at)) return fail('deepseek_peak');

  // 4) 日配额：按本地自然日归零。
  const dailyQuota = toInt(section.dailyQuota, DEFAULT_DAILY_QUOTA, 0, 100);
  const today = patrolDateKey(at);
  const sameDay = Boolean(state && state.date === today);
  const usedToday = sameDay ? toInt(state.dailyCount, 0, 0, 1000) : 0;
  if (usedToday >= dailyQuota) return fail('quota_exceeded');

  // 5) 冷却：距上次巡检不足 cooldown 直接跳过。
  const cooldownMinutes = toInt(section.cooldownMinutes, DEFAULT_COOLDOWN_MINUTES, 0, 24 * 60);
  const lastPatrolAt = Number(state?.lastPatrolAt);
  if (Number.isFinite(lastPatrolAt) && lastPatrolAt > 0 && cooldownMinutes > 0
    && at - lastPatrolAt < cooldownMinutes * 60_000) {
    return fail('cooldown');
  }

  // 6) 凭据预检 + 单平台熔断。
  const detected = detectReadyPlatforms(env);
  const credentialPlatforms = detected.ready;
  if (credentialPlatforms.length === 0) return fail('no_credentials');
  const cooldownUntil = state?.platformCooldownUntil && typeof state.platformCooldownUntil === 'object'
    ? state.platformCooldownUntil
    : {};
  const availablePlatforms = credentialPlatforms.filter((platform) => !(Number(cooldownUntil[platform]) > at));
  if (availablePlatforms.length === 0) return fail('circuit_open');

  return { eligible: true, reason: 'ok', availablePlatforms };
}

function readyForHint(readyPlatforms) {
  return normalizePlatforms(readyPlatforms);
}

/**
 * 夜间可选浏览提示（温和、非强制）。没开开关或没有可用平台时返回空串。
 */
export function buildNightBrowseHint(readyPlatforms = [], env = process.env) {
  if (String(env?.FF_W159_NIGHT_BROWSE ?? '').trim() === '0') return '';
  const platforms = readyForHint(readyPlatforms);
  if (platforms.length === 0) return '';
  const lines = [
    '【夜间可选浏览】现在是夜里。如果你想，可以顺手逛 1–2 次只读（完全可选，不逛也完全没问题）：',
  ];
  for (const platform of platforms) {
    lines.push(`· ${PLATFORM_LABEL[platform]}：${PLATFORM_TOOLS[platform].join('、')}`);
  }
  lines.push('遇到未登录、限流或验证码就直接跳过，不重试、不报错；看到新梗先用 qq_slang_query 查已确认词条，再考虑 qq_slang_submit 提交候选。');
  return lines.join('\n');
}

/**
 * 巡检系统提示（极简、非强制）。没有可用平台时返回空串——不注入无意义的空巡检。
 * `opts.maxToolCalls` 默认 2，限制在 0–4。
 */
export function buildPatrolPrompt(readyPlatforms = [], opts = {}) {
  const platforms = readyForHint(readyPlatforms);
  if (platforms.length === 0) return '';
  const maxToolCalls = toInt(opts?.maxToolCalls, 2, 0, 4);
  const lines = [
    '【社区巡检（完全可选）】',
    `· 这一轮巡检是可选的：不逛、不说话都可以。最多调用 ${maxToolCalls} 次只读工具，用完就收。`,
    '· 只能用下面这些只读工具，别发明名字：',
  ];
  for (const platform of platforms) {
    lines.push(`  - ${PLATFORM_LABEL[platform]}：${PLATFORM_TOOLS[platform].join('、')}`);
  }
  lines.push('· 只读：不发评论、不点赞、不发帖、不改任何账号状态；遇到未登录、限流或验证码直接跳过，不重试、不报错。');
  lines.push('· 逛到有意思的可以说一句；没有特别想说的，直接调用 qq_finish_turn(decision="no_action") 静默收尾，不要为了说话而说话。');
  return lines.join('\n');
}

// ── 状态持久化与熔断辅助 ───────────────────────────────────────────────────
/** 安全默认状态（新一天由 `date` 不匹配自动归零，不必在这里算日期）。 */
export function defaultPatrolState() {
  return {
    date: '',
    dailyCount: 0,
    lastPatrolAt: 0,
    lastPlatforms: [],
    platformCooldownUntil: {},
    skipCounters: {},
  };
}

/** 只保留白名单字段并逐项验型：任何凭据路径、帖子正文都进不了落盘结构。 */
export function sanitizePatrolState(value) {
  const base = defaultPatrolState();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return base;
  const date = String(value.date ?? '').trim();
  const platformCooldownUntil = {};
  if (value.platformCooldownUntil && typeof value.platformCooldownUntil === 'object' && !Array.isArray(value.platformCooldownUntil)) {
    for (const platform of PLATFORM_ORDER) {
      const until = Number(value.platformCooldownUntil[platform]);
      if (Number.isFinite(until) && until > 0) platformCooldownUntil[platform] = until;
    }
  }
  const skipCounters = {};
  if (value.skipCounters && typeof value.skipCounters === 'object' && !Array.isArray(value.skipCounters)) {
    for (const [reason, count] of Object.entries(value.skipCounters)) {
      const key = String(reason ?? '').trim();
      const n = Number(count);
      if (!key || key.length > 40 || !Number.isFinite(n) || n <= 0) continue;
      skipCounters[key] = Math.trunc(n);
    }
  }
  return {
    date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '',
    dailyCount: toInt(value.dailyCount, 0, 0, 1000),
    lastPatrolAt: Number.isFinite(Number(value.lastPatrolAt)) && Number(value.lastPatrolAt) > 0 ? Number(value.lastPatrolAt) : 0,
    lastPlatforms: normalizePlatforms(value.lastPlatforms),
    platformCooldownUntil,
    skipCounters,
  };
}

/** 读状态；文件不存在 / 坏 JSON / 结构不对，一律回安全默认，绝不抛错。 */
export function loadPatrolState(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return sanitizePatrolState(JSON.parse(raw));
  } catch {
    return defaultPatrolState();
  }
}

/** 原子落盘：同目录 tmp + rename；只写白名单字段。返回真正写入的（已脱敏）状态。 */
export function savePatrolStateAtomic(filePath, state) {
  const safe = sanitizePatrolState(state);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(safe, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
  return safe;
}

/** 单平台进入熔断（默认 6 小时）；返回新的状态对象，不改入参。 */
export function recordPlatformError(state, platform, now = Date.now(), circuitBreakMinutes = DEFAULT_CIRCUIT_BREAK_MINUTES) {
  const safe = sanitizePatrolState(state);
  const key = String(platform ?? '').trim();
  if (!PLATFORM_ORDER.includes(key)) return safe;
  const at = Number(now) || Date.now();
  const minutes = toInt(circuitBreakMinutes, DEFAULT_CIRCUIT_BREAK_MINUTES, 1, 7 * 24 * 60);
  return {
    ...safe,
    platformCooldownUntil: { ...safe.platformCooldownUntil, [key]: at + minutes * 60_000 },
  };
}

/** 记一次跳过（只记原因计数，不记内容）；返回新的状态对象。 */
export function recordSkip(state, reason) {
  const safe = sanitizePatrolState(state);
  const key = String(reason ?? '').trim().slice(0, 40);
  if (!key) return safe;
  return {
    ...safe,
    skipCounters: { ...safe.skipCounters, [key]: toInt(safe.skipCounters[key], 0, 0, 100000) + 1 },
  };
}
