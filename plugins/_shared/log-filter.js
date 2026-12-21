/**
 * log-filter · 日志噪音过滤单实现（_shared 共享层）
 *
 * console / timeline 两页共用同一份判定规则与设置键，禁止各抄一份正则或关键词。
 * 本模块只做纯函数判定：不碰取数、不碰 DOM、不发起请求。
 *
 * 背景：SnowLuma 会刷大量
 *   `HH:mm:ss [snowluma] DEBUG [MsgPush.UnknownElement] wire element ignored unknownTag=...`
 * 噪音行。注意渲染层 classifyLevel 按正文关键词把这类行判成 INFO（level 字段不可信），
 * 因此判定必须看归一化后的原始行级别令牌 + 组件 + 正文关键词，不能只认 level 字段。
 *
 * 安全口径：WARN / ERR / ERROR / CRITICAL 及任何非 DEBUG 行一律不折叠；
 * 非噪音的 DEBUG 行（如 `DEBUG [Bridge.Action] ...`、`DEBUG [OneBot] ...`）也保留可见。
 */

'use strict';

/** 设置键：与后端 SETTINGS_SCHEMA 白名单对齐；缺键 / 读失败默认开（折叠噪音）。 */
export const DEBUG_NOISE_SETTING_KEY = 'console.filterDebugNoise';

/** 归一化行形状：`HH:mm:ss [snowluma] LEVEL [组件] 正文`。 */
const LEVEL_TOKEN_RE = /\s+(DEBUG|TRACE|WARN|ERR|ERROR|CRITICAL|OK|INFO)\s+\[/;

/** 噪音组件名（唯一真源，两页共用）。 */
const NOISE_COMPONENT = 'MsgPush.UnknownElement';
/** 噪音正文片段（唯一真源）。 */
const NOISE_BODY_RE = /wire element ignored/;

/** 提取行内级别令牌；识别不到返回空串。 */
export function levelOfLine(line) {
  const text = String(line == null ? '' : line);
  const m = text.match(LEVEL_TOKEN_RE);
  return m ? m[1] : '';
}

/**
 * 是否为应折叠的 DEBUG 噪音行。
 * 同时满足：① 行级别令牌为 DEBUG；② 组件为 MsgPush.UnknownElement；③ 正文含 wire element ignored。
 * 任一不满足 → 保留可见（含 WARN/ERR/CRITICAL/其它 DEBUG/无级别行）。
 */
export function isDebugNoise(line) {
  const text = String(line == null ? '' : line);
  if (levelOfLine(text) !== 'DEBUG') return false;
  return text.includes(NOISE_COMPONENT) && NOISE_BODY_RE.test(text);
}

/** 把行数组拆成 { kept, noise }：kept = 保留可见，noise = 被折叠。 */
export function partitionNoise(lines) {
  const kept = [];
  const noise = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    (isDebugNoise(line) ? noise : kept).push(line);
  }
  return { kept, noise };
}

/**
 * 折叠占位条目（两页同一文案）。点击在 折叠 / 展开 之间切换；
 * _noiseToggle 标记供点击委托识别。返回 TUI 条目形状 { time, level, src, msg }。
 */
export function noisePlaceholderEntry(count, expanded) {
  const verb = expanded ? '已展开' : '已折叠';
  const msg = '—— ' + verb + ' ' + count + ' 行 DEBUG 噪音 · ' + (expanded ? '点击折叠' : '点击展开') + ' ——';
  return { time: '', level: 'INFO', src: 'filter', msg, _noiseToggle: true };
}

/**
 * 读过滤开关布尔值。接受 /api/settings 响应整体或其 settings 段；
 * 缺键 / 类型非法 / 读失败一律回落默认 true（默认折叠噪音）。
 */
export function readFilterEnabled(settingsPayload) {
  const s = settingsPayload && typeof settingsPayload === 'object' ? settingsPayload.settings : settingsPayload;
  const raw = s && typeof s === 'object' ? s[DEBUG_NOISE_SETTING_KEY] : undefined;
  if (raw == null) return true;
  return raw === true || raw === 'true' || raw === 1 || raw === '1';
}
