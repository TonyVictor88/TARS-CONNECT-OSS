'use strict';

/**
 * W54-B · 主力机推屏（kind:"push"）源管理器 —— 独立模块
 *
 * 口径（报告 C 块 / 任务书 §2）：
 *   · 推送令牌与 consoleToken 完全分离，常量时间比较；只能写帧，不能读聊天/发消息；
 *   · 每源只保留最新 1 帧 + 元数据（内存 Buffer，不落盘）；
 *   · secureWindow:true（FLAG_SECURE / CAPTCHA）不覆盖上一张好帧，只标记 secure_window；
 *   · 停推超过 ttlMs（默认 6s）→ listSources(now).alive=false，上层回退 local；
 *   · getLatestFrame 过期返回 410 stale_frame，让陪看明确回退而不是显示旧画面。
 */

import crypto from 'node:crypto';

export const SEE_PUSH_DEFAULTS = Object.freeze({
  ttlMs: 6000,
  maxBytes: 2_000_000,
  maxSources: 8,
  maxSourceIdLength: 24,
});

const SOURCE_RE = /^[a-z][a-z0-9._-]{0,23}$/;
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

/** 常量时间字符串比较：先补齐等长再 timingSafeEqual，长度差异也不提前返回。 */
function safeEqual(expected, actual) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(actual || ''), 'utf8');
  const len = Math.max(a.length, b.length, 1);
  const pa = Buffer.alloc(len);
  const pb = Buffer.alloc(len);
  a.copy(pa);
  b.copy(pb);
  const eq = crypto.timingSafeEqual(pa, pb);
  return eq && a.length === b.length;
}

function toBuffer(body) {
  if (!body) return null;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  return null;
}

function isJpeg(buf) {
  return Boolean(buf && buf.length >= 3 && buf[0] === JPEG_MAGIC[0] && buf[1] === JPEG_MAGIC[1] && buf[2] === JPEG_MAGIC[2]);
}

function headerOf(headers, name) {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  if (typeof headers.get === 'function') return headers.get(lower) || headers.get(name) || undefined;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return undefined;
}

/**
 * @param {object} options
 * @param {number} [options.ttlMs=6000]
 * @param {number} [options.maxBytes=2000000]
 * @param {string|string[]} [options.token] 合法推送令牌（可轮换多枚）
 * @param {() => number} [options.now]
 */
export function createSeePushStore(options = {}) {
  const cfg = { ...SEE_PUSH_DEFAULTS, ...options };
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const tokens = (Array.isArray(options.token) ? options.token : [options.token])
    .filter((t) => typeof t === 'string' && t.length >= 8);
  /** @type {Map<string, {sourceId:string,label:string,frame:Buffer|null,at:number,seq:number,bytes:number,w:number,h:number,secureWindow:boolean}>} */
  const sources = new Map();

  function authorize(token) {
    if (tokens.length === 0) return false;
    let ok = false;
    for (const expected of tokens) {
      // 每个都跑一遍，避免按命中位置泄露时序
      if (safeEqual(expected, token)) ok = true;
    }
    return ok;
  }

  function stamp(input) {
    return typeof input === 'number' && Number.isFinite(input) ? input : nowFn();
  }

  function acceptFrame(frame = {}) {
    if (!authorize(frame.token)) return { ok: false, status: 401, error: 'bad_token' };

    const sourceId = frame.sourceId == null ? '' : String(frame.sourceId).toLowerCase();
    if (!SOURCE_RE.test(sourceId)) return { ok: false, status: 400, error: 'bad_source_id', sourceId };

    let entry = sources.get(sourceId);
    if (!entry) {
      if (sources.size >= cfg.maxSources) return { ok: false, status: 429, error: 'too_many_sources' };
      entry = {
        sourceId, label: String(frame.label || sourceId).slice(0, 48),
        frame: null, at: 0, seq: 0, bytes: 0, w: 0, h: 0, secureWindow: false,
      };
      sources.set(sourceId, entry);
    }
    if (frame.label) entry.label = String(frame.label).slice(0, 48);
    const at = stamp(frame.now);

    if (frame.secureWindow === true) {
      // 安全窗口：不接收、不覆盖帧；只推进心跳时间，让上层知道“推流还活着，但画面不可取”
      entry.at = at;
      entry.secureWindow = true;
      return {
        ok: true, secureWindow: true, sourceId, at, seq: entry.seq,
        bytes: 0, keptPrevious: Boolean(entry.frame),
      };
    }

    const buf = toBuffer(frame.jpegBuffer);
    if (!buf || !isJpeg(buf)) return { ok: false, status: 415, error: 'not_jpeg' };
    if (buf.length > cfg.maxBytes) {
      return { ok: false, status: 413, error: 'frame_too_large', bytes: buf.length };
    }

    entry.frame = buf;
    entry.at = at;
    entry.bytes = buf.length;
    entry.seq += 1;
    entry.secureWindow = false;
    entry.w = Number(frame.width) > 0 ? Number(frame.width) : entry.w;
    entry.h = Number(frame.height) > 0 ? Number(frame.height) : entry.h;
    return { ok: true, sourceId, at, seq: entry.seq, bytes: buf.length, secureWindow: false };
  }

  /** HTTP 入口（bridge 挂 POST /api/see/frame 时只做一次转调）。 */
  function acceptFromHttp(req = {}) {
    const headers = req.headers || {};
    const token = headerOf(headers, 'x-see-push-token') || headerOf(headers, 'x-see-token');
    if (!authorize(token)) return { ok: false, status: 401, error: 'bad_token' };

    const contentType = String(headerOf(headers, 'content-type') || '').split(';')[0].trim().toLowerCase();
    const secure = headerOf(headers, 'x-see-secure') === '1' || headerOf(headers, 'x-see-secure') === 'true';
    const body = toBuffer(req.body);
    if (!secure) {
      if (contentType !== 'image/jpeg') return { ok: false, status: 415, error: 'not_jpeg' };
      if (!body) return { ok: false, status: 400, error: 'empty_body' };
    }
    if (body && body.length > cfg.maxBytes) return { ok: false, status: 413, error: 'frame_too_large' };

    return acceptFrame({
      token,
      sourceId: headerOf(headers, 'x-see-source'),
      label: headerOf(headers, 'x-see-label'),
      jpegBuffer: secure ? null : body,
      width: Number(headerOf(headers, 'x-see-width')) || 0,
      height: Number(headerOf(headers, 'x-see-height')) || 0,
      secureWindow: secure,
      now: req.now,
    });
  }

  function listSources(at = nowFn()) {
    const t = stamp(at);
    return [...sources.values()]
      .map((entry) => ({
        sourceId: entry.sourceId,
        id: entry.sourceId,
        name: entry.label,
        label: entry.label,
        kind: 'push',
        alive: entry.at > 0 && t - entry.at <= cfg.ttlMs,
        ageMs: entry.at > 0 ? Math.max(0, t - entry.at) : null,
        lastAt: entry.at || null,
        bytes: entry.bytes,
        seq: entry.seq,
        width: entry.w,
        height: entry.h,
        secureWindow: entry.secureWindow,
        urlSafe: '',
      }))
      .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  }

  function getLatestFrame(sourceId, at = nowFn()) {
    const id = String(sourceId || '').toLowerCase();
    const entry = sources.get(id);
    if (!entry) return { ok: false, status: 404, error: 'unknown_source', sourceId: id };
    const t = stamp(at);
    if (entry.secureWindow && !entry.frame) {
      return { ok: false, status: 409, error: 'secure_window', sourceId: id, at: entry.at, seq: entry.seq };
    }
    if (!entry.frame) return { ok: false, status: 404, error: 'no_frame', sourceId: id };
    if (t - entry.at > cfg.ttlMs) {
      return { ok: false, status: 410, error: 'stale_frame', sourceId: id, ageMs: t - entry.at };
    }
    return {
      ok: true,
      sourceId: id,
      jpegBuffer: entry.frame,
      bytes: entry.bytes,
      at: entry.at,
      seq: entry.seq,
      width: entry.w,
      height: entry.h,
      secureWindow: entry.secureWindow,
      ageMs: Math.max(0, t - entry.at),
    };
  }

  function dropSource(sourceId) {
    return sources.delete(String(sourceId || '').toLowerCase());
  }

  function stats() {
    return {
      sources: sources.size,
      ttlMs: cfg.ttlMs,
      maxBytes: cfg.maxBytes,
      maxSources: cfg.maxSources,
      tokens: tokens.length,
    };
  }

  return { authorize, acceptFrame, acceptFromHttp, listSources, getLatestFrame, dropSource, stats };
}
