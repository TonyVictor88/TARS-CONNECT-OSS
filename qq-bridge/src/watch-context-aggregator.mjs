// qq-bridge/src/watch-context-aggregator.mjs
// W249-A：陪看上下文统一聚合器（SSOT）+ 防提示词注入清洗 + 五道主动推送闸 + ownerQq 硬隔离。

const INJECTION_MARKERS_RE = /【\s*(?:系统|SYSTEM|指令|ADMIN|忽略[^】]*)\s*】|<\s*\/?\s*(?:system|instruction|admin|prompt)\s*>|<<\s*\/?\s*SYS\s*>>/gi;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g;

/**
 * 清洗屏幕观测文本（标题/OCR 字幕/ASR 台词/时间线）：
 * - 去除控制字符并折叠换行为单空格；
 * - 剥离伪系统指令边界标记，防止屏幕内容逃逸成提示词注入；
 * - 截断至 maxChars。
 */
export function sanitizeWatchText(raw, maxChars = 140) {
  const cleaned = String(raw ?? '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(INJECTION_MARKERS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const limit = Math.max(1, Number(maxChars) || 140);
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
}

/**
 * 时间窗去重合并字幕 / 台词片段：
 * - 过滤超出 windowMs 的旧条目（at<=0 时保留最近条目）；
 * - 去除连续重复或子串包含的冗余条目，控制总条数与总字数预算。
 */
export function dedupeWatchSnippets(
  rows,
  { now = Date.now(), windowMs = 45_000, maxItems = 8, maxTotalChars = 420 } = {},
) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const list = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const text = sanitizeWatchText(row.text ?? row.summary ?? '', 140);
    if (!text) continue;
    const atNum = Number(row.at);
    const at = Number.isFinite(atNum) && atNum > 0 ? atNum : now;
    if (windowMs > 0 && atNum > 0 && now - at > windowMs) continue;
    list.push({ at, text });
  }
  list.sort((a, b) => a.at - b.at);

  const deduped = [];
  for (const item of list) {
    const prev = deduped[deduped.length - 1];
    if (prev) {
      if (prev.text === item.text || prev.text.includes(item.text)) continue;
      if (item.text.includes(prev.text)) {
        deduped[deduped.length - 1] = item;
        continue;
      }
    }
    deduped.push(item);
  }

  const sliced = deduped.slice(-Math.max(1, Number(maxItems) || 8));
  const out = [];
  let totalChars = 0;
  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    const item = sliced[i];
    if (totalChars + item.text.length > maxTotalChars && out.length > 0) break;
    out.unshift(item);
    totalChars += item.text.length;
  }
  return out;
}

function normalizeFrameRef(frame, latestAt) {
  if (!frame || typeof frame !== 'object' || typeof frame.path !== 'string' || !frame.path.trim()) return null;
  const capturedAt = Number.isFinite(Number(frame.capturedAt)) ? Number(frame.capturedAt) : latestAt;
  const deltaSec = Number(((capturedAt - latestAt) / 1000).toFixed(1));
  return {
    path: frame.path.trim(),
    capturedAt,
    deltaSec: deltaSec === 0 ? 0 : deltaSec,
    width: Math.max(0, Math.round(Number(frame.width) || 0)),
    height: Math.max(0, Math.round(Number(frame.height) || 0)),
  };
}

/**
 * 自适应时序帧挑选（静止 1 帧，动态最多 3 帧跨 4-5 秒，采样器缺失回退 2 帧）。
 */
export function selectAdaptiveFrames({
  motionLevel = 'active',
  motionFrames = [],
  prevFrame = null,
  latestFrame = null,
  now = Date.now(),
} = {}) {
  const validMotion = Array.isArray(motionFrames)
    ? motionFrames
      .filter((f) => f && typeof f.path === 'string' && f.path.trim())
      .map((f) => ({
        path: f.path.trim(),
        capturedAt: Number.isFinite(Number(f.capturedAt)) ? Number(f.capturedAt) : now,
        width: Number(f.width) || 0,
        height: Number(f.height) || 0,
      }))
      .sort((a, b) => a.capturedAt - b.capturedAt)
    : [];

  let picked = [];
  if (motionLevel === 'static') {
    const last = validMotion[validMotion.length - 1] || latestFrame || prevFrame;
    if (last) picked = [last];
  } else if (validMotion.length >= 3) {
    const midIdx = Math.floor((validMotion.length - 1) / 2);
    picked = [validMotion[0], validMotion[midIdx], validMotion[validMotion.length - 1]];
  } else if (validMotion.length > 0) {
    picked = validMotion;
  } else {
    if (prevFrame && prevFrame.path) picked.push(prevFrame);
    if (latestFrame && latestFrame.path && (!prevFrame || prevFrame.path !== latestFrame.path)) {
      picked.push(latestFrame);
    }
    picked = picked.slice(-2);
  }

  const latestAt = picked.length > 0
    ? Math.max(...picked.map((f) => (Number.isFinite(Number(f.capturedAt)) ? Number(f.capturedAt) : now)))
    : now;
  return picked.map((f) => normalizeFrameRef(f, latestAt)).filter(Boolean);
}

/**
 * 汇总产出唯一标准 WatchContextSnapshot（SSOT）。
 */
export function buildWatchContextSnapshot({
  active = false,
  now = Date.now(),
  sourceTitle = '',
  motionLevel = 'low',
  timeline = [],
  subtitles = [],
  transcripts = [],
  frames = [],
  lastPerceptionAt = 0,
  staleAfterMs = 30_000,
} = {}) {
  const safeLevel = ['static', 'low', 'active', 'scene_cut'].includes(motionLevel) ? motionLevel : 'low';
  const lastAt = Number.isFinite(Number(lastPerceptionAt)) && Number(lastPerceptionAt) > 0
    ? Number(lastPerceptionAt)
    : (frames.length > 0 ? Math.max(...frames.map((f) => Number(f.capturedAt) || 0)) : now);
  const stale = Boolean(active && lastAt > 0 && now - lastAt > staleAfterMs);
  return {
    schema: 'watch-context-v1',
    active: active === true,
    capturedAt: now,
    sourceTitle: sanitizeWatchText(sourceTitle, 80),
    motionLevel: safeLevel,
    timeline: dedupeWatchSnippets(timeline, { now, windowMs: 0, maxItems: 6, maxTotalChars: 480 }),
    subtitles: dedupeWatchSnippets(subtitles, { now, windowMs: 45_000, maxItems: 8, maxTotalChars: 420 }),
    transcripts: dedupeWatchSnippets(transcripts, { now, windowMs: 45_000, maxItems: 6, maxTotalChars: 420 }),
    frames: Array.isArray(frames) ? frames.slice(0, 3) : [],
    stale,
  };
}

/**
 * 生产侧硬锁：仅当 roomKey 严格等于 `private:${ownerQq}` 且陪看激活时才生成上下文挂载，
 * 任何群聊或非主人私聊 100% 返回 null（Fail-Closed）。
 */
export function buildOwnerWatchAttachment({
  roomKey,
  ownerQq,
  snapshot,
  lastInjectAt = 0,
  minMediaGapMs = 4_000,
  messageHasImages = false,
  now = Date.now(),
} = {}) {
  const owner = String(ownerQq ?? '').trim();
  const key = String(roomKey ?? '').trim();
  if (!owner || !/^\d+$/.test(owner)) return null;
  if (key !== `private:${owner}`) return null;
  if (!snapshot || snapshot.active !== true) return null;

  const suppressDuplicateStaticFrames = messageHasImages === true
    || (lastInjectAt > 0 && now - lastInjectAt < minMediaGapMs && snapshot.motionLevel === 'static');

  return {
    watchPushKind: 'per_turn',
    watchContext: {
      ...snapshot,
      frames: suppressDuplicateStaticFrames ? [] : (Array.isArray(snapshot.frames) ? snapshot.frames.slice(0, 3) : []),
    },
  };
}

const ALLOWED_PUSH_EVENTS = new Set(['scene_change', 'highlight', 'explicit_alert']);

/**
 * 辅轨受控主动轻推的五道防刷屏/防打断硬闸。
 */
export function shouldPushOwnerProactiveWatch({
  ownerQq,
  roomKey,
  pushEnabled = false,
  eventKind = '',
  now = Date.now(),
  lastOwnerMsgAt = 0,
  masterInflight = false,
  lastPushAt = 0,
  recentPushTimestamps = [],
  consecutiveUnanswered = 0,
  quietHours = false,
  lowPowerGear = 'active',
} = {}) {
  const owner = String(ownerQq ?? '').trim();
  if (!owner || String(roomKey ?? '').trim() !== `private:${owner}`) {
    return { allow: false, reason: 'not_owner_private' };
  }
  if (pushEnabled !== true) {
    return { allow: false, reason: 'push_disabled' };
  }
  if (!ALLOWED_PUSH_EVENTS.has(String(eventKind ?? ''))) {
    return { allow: false, reason: 'event_kind_filtered' };
  }
  if (quietHours === true || lowPowerGear === 'sleep') {
    return { allow: false, reason: 'quiet_or_sleep' };
  }
  if (masterInflight === true) {
    return { allow: false, reason: 'master_inflight' };
  }
  if (lastOwnerMsgAt > 0 && now - lastOwnerMsgAt < 25_000) {
    return { allow: false, reason: 'owner_recent_guard' };
  }
  if (consecutiveUnanswered >= 2) {
    return { allow: false, reason: 'anti_monologue_paused' };
  }
  if (lastPushAt > 0 && now - lastPushAt < 90_000) {
    return { allow: false, reason: 'cooldown_90s' };
  }
  const recentWindowCount = (Array.isArray(recentPushTimestamps) ? recentPushTimestamps : [])
    .filter((t) => Number.isFinite(Number(t)) && now - Number(t) <= 10 * 60_000)
    .length;
  if (recentWindowCount >= 3) {
    return { allow: false, reason: 'window_cap_3' };
  }
  return { allow: true, reason: 'ok' };
}
