/**
 * W35-P2-B · 通用系统通讯桥（comm-bridge.mjs）
 *
 * 目标：把「手机端消息 → VIVIAN 唤醒 → 出站回复」这条链路从 SnowLuma 强绑定里解出来。
 *   入站：NotificationListenerService / 轮询双源都归一化成同一份 InboundCommEvent，并内置幂等去重窗口，
 *         同一渠道同一指纹在 TTL 内只放行一次（双源同一条通知不会重复唤醒）。
 *   出站：createCommDispatcher() 按平台注册后端并「按可用性选」——
 *         PC 端默认 onebot（SnowLuma）；Android 端 remote_input（通知栏快捷直回，免切前台）
 *         → system_outbox（AutoX 无障碍队列 android-qq.js 通用化）→ ui_driver（dsh-app-phone / AutoX / Shizuku 通用界面操作）。
 *         全程不依赖 SnowLuma。
 *   元数据：buildMobileMcpCapabilities() 导出手机 MCP 工具清单（不依赖 SnowLuma），供后续 mcp-entry 合并接线。
 *
 * 本模块零依赖、纯函数 + 闭包状态，不 import 桥内任何模块，可脱离桥单测。
 */

import { createChannelGroupRegistry } from './channel-groups.mjs';

const DEFAULT_CHANNEL_GROUPS = createChannelGroupRegistry();

/** 统一渠道白名单（含 phone：来电/通话记录类通知）。 */
export const COMM_CHANNELS = Object.freeze(['qq', 'wechat', 'sms', 'phone', 'system_notif']);
/** 渠道中文标签（写日志 / 回执用）。 */
export const COMM_CHANNEL_LABELS = Object.freeze({
  qq: 'QQ', wechat: '微信', sms: '短信', phone: '通话', system_notif: '系统通知',
});
/** 幂等去重默认窗口（毫秒）：通知监听与轮询两条路的重叠期足够覆盖。 */
export const COMM_DEDUPE_DEFAULT_TTL_MS = 20000;
/** 去重表上限：超出时淘汰最旧指纹，防止长跑内存膨胀。 */
export const COMM_DEDUPE_MAX_ENTRIES = 512;
/** 入站正文上限（与 android-qq MAX_TEXT 同级，避免长文进入唤醒链路）。 */
export const COMM_TEXT_MAX = 2000;
/** 指纹只取正文前 N 字：正文尾部差异（时间戳后缀等）不该造成重复唤醒。 */
export const COMM_FINGERPRINT_TEXT_MAX = 120;
/** Android 端后端优先级（完全脱离 SnowLuma）。 */
export const COMM_ANDROID_BACKEND_ORDER = Object.freeze(['remote_input', 'system_outbox', 'ui_driver']);
/** PC 端后端优先级（默认 onebot / SnowLuma Adapter）。 */
export const COMM_PC_BACKEND_ORDER = Object.freeze(['onebot']);

/** 常见包名 → 渠道（未列出的包名按系统通知处理）。 */
export const COMM_PACKAGE_CHANNEL = Object.freeze({
  'com.tencent.mobileqq': 'qq',
  'com.tencent.tim': 'qq',
  'com.tencent.mm': 'wechat',
  'com.android.mms': 'sms',
  'com.google.android.apps.messaging': 'sms',
  'com.samsung.android.messaging': 'sms',
  'com.android.dialer': 'phone',
  'com.google.android.dialer': 'phone',
  'com.miui.dialer': 'phone',
});

/** 包名 → 渠道；未知包名给 system_notif（不是 null：未知通知也要进链路）。 */
export function channelOfPackage(packageName) {
  const pkg = typeof packageName === 'string' ? packageName.trim() : '';
  if (!pkg) return 'system_notif';
  return COMM_PACKAGE_CHANNEL[pkg] || 'system_notif';
}

function clip(value, max) {
  const s = typeof value === 'string' ? value.trim() : (value === undefined || value === null ? '' : String(value).trim());
  return s.length > max ? s.slice(0, max) : s;
}

/** 稳定短哈希（FNV-1a 32 位）：给没有 eventId 的入站事件派生确定性 id。 */
export function shortHash(text) {
  let h = 0x811c9dc5;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * 标准入站包归一化：NotificationListenerService、轮询、ADB 抓包都先过这一层。
 * @param {object} raw 原始事件；至少要有 channel 或 packageName，且至少带一项内容线索。
 * @param {{now?:number}} [opts]
 * @returns {{
 *   eventId:string, channel:string, packageName:string, senderId:string, senderName:string,
 *   conversationKey:string, text:string, replyActionKey:string, hasRemoteInput:boolean, receivedAt:number
 * } | null}
 */
export function normalizeInboundCommEvent(raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const nowRaw = Number(opts.now);
  const nowMs = Number.isFinite(nowRaw) && nowRaw > 0 ? nowRaw : Date.now();

  const channelGiven = typeof raw.channel === 'string' ? raw.channel.trim().toLowerCase() : '';
  const channel = COMM_CHANNELS.includes(channelGiven) ? channelGiven : channelOfPackage(raw.packageName);
  if (!COMM_CHANNELS.includes(channel)) return null;

  const packageName = clip(raw.packageName, 200);
  const senderId = clip(raw.senderId, 80);
  const senderName = clip(raw.senderName, 80);
  const text = clip(raw.text, COMM_TEXT_MAX);
  const replyActionKey = clip(raw.replyActionKey, 160);
  const conversationKey = clip(raw.conversationKey, 160);
  const receivedRaw = Number(raw.receivedAt);
  const receivedAt = Number.isFinite(receivedRaw) && receivedRaw > 0 ? receivedRaw : nowMs;
  const hasRemoteInput = raw.hasRemoteInput === true || raw.remoteInput === true;

  // 没有任何内容线索（无正文、无发件人、无会标、无回复动作）视为噪声事件。
  if (!text && !senderId && !senderName && !conversationKey && !replyActionKey) return null;

  const registry = opts.channelGroupRegistry ?? DEFAULT_CHANNEL_GROUPS;
  const resolvedGroup = registry.resolveChannelGroup({
    channel,
    roomType: raw.roomType,
    isOwner: raw.isOwner === true,
  });

  const evt = {
    eventId: clip(raw.eventId, 80),
    channel,
    groupId: resolvedGroup?.groupId || 'external_system',
    channelPriority: Number(resolvedGroup?.priority) || 40,
    packageName,
    senderId,
    senderName,
    conversationKey: conversationKey || (senderId ? `${channel}:${senderId}` : ''),
    text,
    replyActionKey,
    hasRemoteInput,
    receivedAt,
  };
  if (!evt.eventId) evt.eventId = `evt_${shortHash(commEventFingerprint(evt))}_${receivedAt}`;
  return evt;
}

/**
 * 幂等指纹：同渠道 + 同包 + 同会标 + 同发件人 + 正文前 N 字。
 * 刻意**不含** receivedAt —— 双源同一通知时间戳会差几十毫秒，含时间就永远判不出重复。
 */
export function commEventFingerprint(evt) {
  const e = evt && typeof evt === 'object' ? evt : {};
  return [
    String(e.channel ?? ''),
    String(e.packageName ?? ''),
    String(e.conversationKey ?? ''),
    String(e.senderId ?? ''),
    String(e.text ?? '').slice(0, COMM_FINGERPRINT_TEXT_MAX),
  ].join('|');
}

function looksNormalized(value) {
  return !!value
    && typeof value === 'object'
    && typeof value.channel === 'string'
    && typeof value.receivedAt === 'number'
    && typeof value.hasRemoteInput === 'boolean';
}

/**
 * 幂等去重窗口（双源防重入）。
 * @param {{ttlMs?:number, maxEntries?:number, now?:()=>number}} [opts]
 * @returns {{
 *   accept:(rawOrEvent:object, ts?:number) => {ok:boolean, accepted:boolean, duplicate:boolean, fingerprint:string, eventId:string, hits:number, channel:string, reason?:string},
 *   size:()=>number, reset:()=>void, ttlMs:number
 * }}
 */
export function createCommDeduper(opts = {}) {
  const ttlRaw = Number(opts.ttlMs);
  const ttlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.min(ttlRaw, 3600000) : COMM_DEDUPE_DEFAULT_TTL_MS;
  const maxRaw = Number(opts.maxEntries);
  const maxEntries = Number.isInteger(maxRaw) && maxRaw > 0 ? Math.min(maxRaw, 20000) : COMM_DEDUPE_MAX_ENTRIES;
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now();
  /** @type {Map<string,{at:number, hits:number}>} */
  const seen = new Map();

  function prune(at) {
    for (const [key, rec] of seen) {
      if (at - rec.at > ttlMs) seen.delete(key);
    }
  }

  return {
    ttlMs,
    size: () => seen.size,
    reset: () => { seen.clear(); },
    accept(rawOrEvent, ts) {
      const tsRaw = Number(ts);
      const at = Number.isFinite(tsRaw) && tsRaw > 0 ? tsRaw : Number(clock());
      const evt = looksNormalized(rawOrEvent)
        ? rawOrEvent
        : normalizeInboundCommEvent(rawOrEvent, { now: at });
      if (!evt) {
        return { ok: false, accepted: false, duplicate: false, fingerprint: '', eventId: '', hits: 0, channel: '', reason: 'invalid_event' };
      }
      prune(at);
      const fp = commEventFingerprint(evt);
      const hit = seen.get(fp);
      if (hit) {
        hit.hits += 1;
        return { ok: true, accepted: false, duplicate: true, fingerprint: fp, eventId: evt.eventId, hits: hit.hits, channel: evt.channel };
      }
      seen.set(fp, { at, hits: 1 });
      if (seen.size > maxEntries) {
        // 淘汰最旧一条（Map 迭代顺序即插入顺序）。
        const oldest = seen.keys().next();
        if (!oldest.done) seen.delete(oldest.value);
      }
      return { ok: true, accepted: true, duplicate: false, fingerprint: fp, eventId: evt.eventId, hits: 1, channel: evt.channel };
    },
  };
}

/**
 * 出站路由分发器：注册后端（带可用性），按平台优先级挑第一个真正可用的发的出去。
 * 后端对象：{ send:(event)=>Promise<{ok:boolean,...}>|{ok:boolean,...}, available?:(event)=>boolean, enabled?:boolean, channels?:string[] }
 * @param {{platform?:'pc'|'android', log?:(line:string)=>void}} [opts]
 */
export function createCommDispatcher(opts = {}) {
  const platform = opts.platform === 'android' ? 'android' : 'pc';
  const order = platform === 'android' ? COMM_ANDROID_BACKEND_ORDER.slice() : COMM_PC_BACKEND_ORDER.slice();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  /** @type {Map<string,object>} */
  const backends = new Map();

  function isAvailable(name, event) {
    const backend = backends.get(name);
    if (!backend || backend.enabled === false) return false;
    if (typeof backend.available === 'function') {
      try { return backend.available(event) === true; } catch { return false; }
    }
    if (Array.isArray(backend.channels)) return backend.channels.includes(event?.channel);
    return true;
  }

  return {
    platform,
    order: order.slice(),
    register(name, backend) {
      if (!order.includes(name)) return { ok: false, error: 'unknown_backend:' + String(name) };
      if (!backend || typeof backend !== 'object' || typeof backend.send !== 'function') {
        return { ok: false, error: 'backend_requires_send' };
      }
      backends.set(name, { name, ...backend });
      return { ok: true, name };
    },
    registered: () => order.filter((name) => backends.has(name)),
    candidates(event) {
      return order.filter((name) => isAvailable(name, event));
    },
    select(event) {
      const list = this.candidates(event);
      return list.length > 0 ? list[0] : null;
    },
    async dispatch(event) {
      if (!event || typeof event !== 'object' || typeof event.channel !== 'string') {
        return { ok: false, error: 'invalid_event', tried: [] };
      }
      const list = this.candidates(event);
      if (list.length === 0) return { ok: false, error: 'no_backend', channel: event.channel, tried: [] };
      const tried = [];
      for (const name of list) {
        try {
          const result = await backends.get(name).send(event);
          const ok = !(result && result.ok === false);
          tried.push({ name, ok });
          if (ok) {
            log(`[comm-bridge] ${COMM_CHANNEL_LABELS[event.channel] || event.channel} → ${name}`);
            return { ok: true, backend: name, result, tried, usedSnowluma: name === 'onebot' };
          }
        } catch (error) {
          tried.push({ name, ok: false, error: String(error?.message ?? error).slice(0, 120) });
        }
      }
      return { ok: false, error: 'all_backends_failed', channel: event.channel, tried };
    },
  };
}

/**
 * 手机 MCP 工具元数据（不依赖 SnowLuma），供后续 mcp-entry 合并且不改既有工具名。
 * 返回纯数据，不含任何函数，便于直接落 JSON 给 mcp-host。
 */
export function buildMobileMcpCapabilities() {
  const payload = (schema) => ({ type: 'object', additionalProperties: false, ...schema });
  return [
    {
      name: 'mobile_comm_inbound_poll',
      description: '拉取通知监听/轮询双源归一化后的入站通讯事件（内置幂等去重窗口，重复事件返回 duplicate=true）',
      inputSchema: payload({ properties: { since: { type: 'number' }, ttlMs: { type: 'number' }, limit: { type: 'number' } } }),
    },
    {
      name: 'mobile_comm_send',
      description: '按通用出站路由（remote_input → system_outbox → ui_driver）发一条消息，不依赖 SnowLuma',
      inputSchema: payload({
        required: ['channel', 'targetKey', 'text'],
        properties: {
          channel: { type: 'string', enum: COMM_CHANNELS.slice() },
          targetKey: { type: 'string' },
          text: { type: 'string' },
          replyMode: { type: 'string', enum: COMM_ANDROID_BACKEND_ORDER.slice() },
        },
      }),
    },
    {
      name: 'mobile_comm_remote_reply',
      description: '通知栏 RemoteInput 快捷直回（免切前台），失败时调用方应回退 mobile_comm_send',
      inputSchema: payload({
        required: ['replyActionKey', 'text'],
        properties: { replyActionKey: { type: 'string' }, text: { type: 'string' }, channel: { type: 'string', enum: COMM_CHANNELS.slice() } },
      }),
    },
    {
      name: 'mobile_comm_backends',
      description: '查询当前可用出站后端与队列统计（android-qq outbox pending/dead/sent）',
      inputSchema: payload({ properties: { channel: { type: 'string', enum: COMM_CHANNELS.slice() } } }),
    },
  ].map((tool) => ({ ...tool, vendor: 'tars-connect', transport: 'android-nls+axapi', requiresSnowluma: false }));
}
