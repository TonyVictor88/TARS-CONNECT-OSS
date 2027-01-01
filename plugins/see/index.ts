// 来源与归属（WhaleLife）：本插件新增的 ?diary=1 上下文日记水位查询、以及陪看状态透传设计，
// 受 WhaleLife（https://github.com/iinukami/whalelife；whalelife-plugin-vision v0.5.0；作者 iinukami
// and contributors；上游 AGPL-3.0-only + LICENSE-ADDITIONAL）启发，为 TARS 插件架构下的重写适配，
// 未直接复制上游源码。逐文件来源、改写差异与许可义务见根目录 THIRD_PARTY_NOTICES.md。
//
// see · 陪看。三条 GET 只读：本机直连桥 3100 取快照列表 / 帧图 / 陪看状态（令牌只在服务端）；
// 桥不可用返回固定离线形状，不回落老面板。shot 为二进制透传；四条 POST 由核心路由
// routes/see-ops.ts 实现（一次性 token + JSON 门，桥离线 503 see_unavailable）。
// W219-B：另加一条插件级写路由 POST /api/see/cache/clear（清 see-shots 留档缓存），
// 走 runtime 自带一次性 token 门（readOnly:false 即强制 x-tars-token），不委托 write-gate。
//
// 架构边界（W122-B）：心智/记忆真源是 /api/memory/*（GET /api/memory/health、POST /api/memory/query）。
// 本插件的陪看对话（/api/direct-chat）与日记水位（/api/socialV2/diary-status）当前仍走 qq-bridge
// 旧路径，仅为兼容保留；接入 memory 需改造数据层 server/data/local/see.ts 并补齐水位/会话语义，
// 超出本插件写入域，不在插件层伪造对应字段。
// 水位说明（W122-B）：/api/memory/health 现已透出 fillPercent / triggerPercent / shouldCompress / entries / maxEntries 容量水位字段；
// 本插件的陪看对话（/api/direct-chat）与上下文日记水位（/api/socialV2/diary-status）仍兼容读取旧桥路径。
// 陪看对话不可用必须显式 available:false，不许用 ok:true + messages:[] 静默假绿。
import {
  seeShots,
  seeWatch,
  seeShotRaw,
  clearSeeShotsCache,
  createSeeCompanionController,
} from '../../server/data/local/see.ts';
import { bridgeApi } from '../../server/data/local/bridge-client.ts';
import { createLumineController, parseTakeoverMode, type DualGpuSnapshot, type LumineRawEvent } from './lumine-controller.ts';
import { normalizePerceptEvent, validateActionIntent, type EmbodimentAction } from '../../server/data/local/embodiment-bus.ts';
import { buildAvatarFrame } from '../../server/core/avatar-protocol.ts';
import { createPassiveTimelineStore } from '../../server/core/passive-timeline.ts';
import { createTinyAsrEngine, TINYASR_ASSET_NAMES } from '../../server/core/tinyasr-engine.ts';
import {
  createLiveHudBus,
  DEFAULT_LIVE_HUD_CONFIG,
  extractCompletedSentences,
  isLikelySelfEcho,
  normalizeLoopbackEndpoint,
  parseHudReplyAndActions,
  pickDynamicModels,
  resolveMonitorIntent,
  sanitizeLiveHudConfig,
  type DynamicModelChoice,
  type LiveHudConfig,
  type LiveHudEvent,
  type LiveHudRecapTrigger,
  type HudTraceEntry,
  type SubtitleItem,
} from '../../server/core/live-hud-bus.ts';
import {
  buildHudBrainPlan,
  classifyHudLatencyTier,
  classifyUserInterruptIntent,
  createHudTaskMemory,
  formatElapsedBehaviorHint,
  formatTaskMemoryForPrompt,
  isCasualChitchatUtterance,
  isLongHorizonOrGameTask,
  isReadOnlyQuestion,
  recordTaskMemoryStep,
  shouldAutoEscalateToSystem2,
  updateTaskMemoryFromUser,
} from '../../server/core/hud-brain-router.ts';
import {
  createHudFrameRegistry,
  normalizeHudCoord,
  parseGroundingReply,
  type HudCoordSpace,
} from '../../server/core/hud-frame-registry.ts';
import { matchLocalShortcut } from '../../server/core/hud-local-shortcuts.ts';
import { createStreamingTypeExtractor, parseCompactActionBatch, parseCompactActionBatchDetailed, parseCompactHudActions } from '../../server/core/hud-stream-type.ts';
import {
  buildDesktopToolDeclaration,
  createGeminiLiveSession,
  type GeminiLiveStatusSnapshot,
} from '../../server/core/gemini-live-session.ts';
import {
  CUA_BACKENDS,
  mergeExternalMarks,
  parseUiTarsPoint,
  type ExternalParsedElement,
} from '../../server/core/cua-backend.ts';
import { loadPersistedTtsEngine } from '../../server/core/tts-providers.ts';
import {
  getLiveHudOverlayStatus,
  startLiveHudOverlay,
  stopLiveHudOverlay,
} from '../../server/data/local/live-hud-ops.ts';
import { getForegroundUiaTree } from '../../server/data/local/uia-ops.ts';
import {
  captureScreenJpeg,
  clearPrefetchedObserve,
  consumePrefetchedObserve,
  getDesktopActTelemetry,
  getDesktopDaemonKind,
  getFramePipelineStats,
  getLatestPipelineFrame,
  listDesktopWindows,
  mapLocalToVirtualScreen,
  markDesktopActionExecuted,
  observeDesktop,
  performDesktopArcDrag,
  performDesktopClick,
  performDesktopClickText,
  performDesktopDrag,
  performDesktopFocusWindow,
  performDesktopHoldKey,
  performDesktopHotkey,
  performDesktopInvokePoint,
  performDesktopKey,
  performDesktopKeyDown,
  performDesktopKeyUp,
  performDesktopMove,
  performDesktopScroll,
  performDesktopType,
  performLocalShortcutAction,
  releaseAllDesktopHeldKeys,
  scheduleObservePrefetch,
  startFramePipeline,
  stopFramePipeline,
  type ScreenInfo,
  type ScreenRect,
} from '../../server/data/local/desktop-act-ops.ts';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import { readPersistedLiteRuntimeConfig } from '../../server/runtime/builtin-brains.ts';
import { findListenerPid } from '../../server/data/local/proc.ts';
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';

export function guardSeeControlAction(
  action: EmbodimentAction,
  body: Record<string, unknown> = {},
  opts: { safetyPaused?: boolean } = {},
) {
  return validateActionIntent(
    {
      adapter: 'desktop-game',
      action,
      goal: action === 'set_goal' ? String(body.goal || body.title || 'companion') : undefined,
      emergencyStop: action === 'stop' || body.emergencyStop === true,
    },
    opts,
  );
}

export function normalizeSeePercept(summary: string, opts: { roomKey?: string; mediaRef?: string } = {}) {
  return normalizePerceptEvent({
    id: `see-${Date.now()}`,
    sourceChannel: 'see-sash',
    modality: 'vision',
    privacyScope: opts.roomKey ? 'room_public' : 'owner_private',
    salience: 0.7,
    summary,
    roomKey: opts.roomKey,
    mediaRef: opts.mediaRef,
  });
}
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// W213-B（卡 261202153938-1204）：GET /api/see/watch 增量透出观察态只读字段。
// 卡面校正（已读盘确认，勿再按旧假设实现）：
// 1) 桥没有字幕 OCR / 音频切片的 HTTP 出口：subtitleOcr / audioSlice 不进桥快照，
//    下列归一化器仅防御性兼容未来字段，当前快照下恒为 null，不伪造 alive/enabled。
// 2) captureBackend 桥原值里推屏是 'push'（不是 'peer'）；归一化映射 push/peer ⇒ 'peer'；
//    gdigrab / copyfromscreen 同属 GDI ⇒ 'gdi'；另留 captureBackendRaw 原值供老 UI 按原文案展示。
// 3) 连续失败计数 w.failures 只在桥内存、不进快照（HTTP 无 streak 字段）；consecutiveFailures
//    优先读 body.consecutiveFailures，缺失时从 reason「连续 N 次失败」解析，再缺省 0。
// 4) 既有键语义 / 位置 / 顺序一字不改；下列纯函数全部具名导出，便于离线 harness import 验证。

type CaptureBackendKind = 'wgc' | 'gdi' | 'cinema' | 'peer' | 'unknown';
type SubtitleOcrRegion = { x: number; y: number; w: number; h: number };
type SubtitleOcr = { alive: boolean; enabled: boolean; lastLine?: string; region?: SubtitleOcrRegion };
type AudioSlice = { alive: boolean; enabled: boolean; detail?: string };

/** 采集后端归一化：wgc/gfxcapture→wgc；GDI 族→gdi；cinema/timeline→cinema；push/peer→peer；其余→unknown。 */
export function normalizeCaptureBackend(raw: unknown): CaptureBackendKind {
  if (typeof raw !== 'string' || raw.trim() === '') return 'unknown';
  const v = raw.trim().toLowerCase();
  if (v === 'wgc' || v === 'gfxcapture') return 'wgc';
  if (v === 'gdigrab' || v === 'copyfromscreen' || v === 'gdi') return 'gdi';
  if (v === 'cinema' || v === 'timeline') return 'cinema';
  if (v === 'push' || v === 'peer') return 'peer';
  return 'unknown';
}

/** OCR region 防御校验：x/y/w/h 均为 0~1 有限数才整体保留，任一不符丢弃整个 region。 */
function validOcrRegion(raw: unknown): SubtitleOcrRegion | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const nums = [r.x, r.y, r.w, r.h].map((k) => (typeof k === 'number' && Number.isFinite(k) ? k : NaN));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 1)) return null;
  return { x: nums[0], y: nums[1], w: nums[2], h: nums[3] };
}

/** 字幕 OCR 状态归一化：仅对象才处理，布尔强转；lastLine 截 200；region 越界丢弃；非对象⇒null。 */
export function normalizeSubtitleOcr(raw: unknown): SubtitleOcr | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const out: SubtitleOcr = { alive: Boolean(m.alive), enabled: Boolean(m.enabled) };
  if (typeof m.lastLine === 'string' && m.lastLine !== '') out.lastLine = m.lastLine.slice(0, 200);
  const region = validOcrRegion(m.region);
  if (region) out.region = region;
  return out;
}

/** 音频切片状态归一化：规则同字幕 OCR，detail 截 120；非对象⇒null。 */
export function normalizeAudioSlice(raw: unknown): AudioSlice | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const out: AudioSlice = { alive: Boolean(m.alive), enabled: Boolean(m.enabled) };
  if (typeof m.detail === 'string' && m.detail !== '') out.detail = m.detail.slice(0, 120);
  return out;
}

/** 连续失败计数：优先 body.consecutiveFailures（有限 ≥0 取整）；否则解析 reason「连续 N 次失败」；否则 0。 */
export function deriveConsecutiveFailures(body: Record<string, unknown>): number {
  const direct = Number(body.consecutiveFailures);
  if (Number.isFinite(direct) && direct >= 0) return Math.floor(direct);
  const reason = typeof body.reason === 'string' ? body.reason : '';
  const m = /连续\s*(\d+)\s*次失败/.exec(reason);
  if (m) return Math.max(0, parseInt(m[1], 10));
  return 0;
}

/** 最近错误摘要：优先 lastError 非空（截 200）；否则命中错误类 reason 返回；否则 lastFallbackWhy；停播原因⇒null。 */
export function deriveLastError(body: Record<string, unknown>): string | null {
  const lastError = typeof body.lastError === 'string' ? body.lastError.trim() : '';
  if (lastError !== '') return lastError.slice(0, 200);
  const reason = typeof body.reason === 'string' ? body.reason : '';
  if (reason !== '' && /失败|错误|异常|超时|熔断|HTTP\s*\d{3}/.test(reason)) return reason.slice(0, 200);
  const fallback = typeof body.lastFallbackWhy === 'string' ? body.lastFallbackWhy.trim() : '';
  if (fallback !== '') return fallback.slice(0, 200);
  return null;
}

/**
 * watch 响应观察态包装：返回 {...body, 六个新键}，不改入参；任何异常回退默认
 * (unknown/'', null, null, null, 0)，绝不抛。captureBackendRaw 保留桥原值供老 UI 文案。
 */
export function withWatchObs(body: Record<string, unknown>): Record<string, unknown> {
  const base = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  try {
    const rawBackend = base.captureBackend === null || base.captureBackend === undefined ? '' : String(base.captureBackend);
    return {
      ...base,
      captureBackend: normalizeCaptureBackend(base.captureBackend),
      captureBackendRaw: rawBackend,
      subtitleOcr: normalizeSubtitleOcr(base.subtitleOcr),
      audioSlice: normalizeAudioSlice(base.audioSlice),
      lastError: deriveLastError(base),
      consecutiveFailures: deriveConsecutiveFailures(base),
    };
  } catch {
    return {
      ...base,
      captureBackend: 'unknown',
      captureBackendRaw: '',
      subtitleOcr: null,
      audioSlice: null,
      lastError: null,
      consecutiveFailures: 0,
    };
  }
}

const DIR_RE = /^\d{8}-\d{6}$/;

/* 陪看对话通道：仅 console:watch 接入 /api/direct-chat；其它值一律忽略，旧调用方零变化。 */
const CHAT_KEY = 'console:watch';
const CHAT_KEYS = new Set([CHAT_KEY]);

/* 旧桥 legacy 路径标记：仅为兼容保留，心智/记忆真源见文件头架构边界注释。 */
const CHAT_SOURCE = 'legacy:bridge:/api/direct-chat';
const DIARY_SOURCE = 'legacy:bridge:/api/socialV2/diary-status';

type BridgeReasonCode = 'bridge_offline' | 'timeout' | 'http_error' | 'non_json' | 'local_source' | 'unknown';
type BridgeReason = { code: BridgeReasonCode; detail: string };

/**
 * 桥失败分类（防御层）：把离线 / 超时 / HTTP 非 2xx / 回包非对象区分到可辨的 code，detail 带原始信息。
 * 仅用于降级标注，不重新抛出；bridge-client 已把「非 JSON」并入 HTTP 分支，故此处不虚构独立网络错误。
 */
function classifyBridgeError(err: unknown): BridgeReason {
  if (err && typeof err === 'object') {
    const e = err as { code?: string; message?: string; statusCode?: number };
    const msg = typeof e.message === 'string' ? e.message : '';
    if (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET' || e.code === 'EHOSTUNREACH' || e.code === 'ENOTFOUND') {
      return { code: 'bridge_offline', detail: `桥离线（${e.code}）${msg}`.trim() };
    }
    if (e.code === 'ETIMEDOUT' || msg.includes('超时')) {
      return { code: 'timeout', detail: msg || '请求超时' };
    }
    if (typeof e.statusCode === 'number' && e.statusCode > 0) {
      return { code: 'http_error', detail: msg || `HTTP ${e.statusCode}` };
    }
    return { code: 'unknown', detail: msg || String(err) };
  }
  return { code: 'unknown', detail: String(err) };
}

type ChatMessage = {
  id: string;
  role: string;
  speaker: string;
  channel: string;
  text: string;
  at: string | number | null;
};

/**
 * 桥侧消息归一化（防御层，KN-239：via:"watch" 标记隔离陪看旁白与对话）。
 * speaker 自带优先，其次按 role 推断；channel 自带优先，其次 via==='watch'，最后按 key 回退 watch。
 */
function normalizeChatMessage(raw: unknown, index: number): ChatMessage {
  const m = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const role = typeof m.role === 'string' ? m.role : 'system';
  let speaker = typeof m.speaker === 'string' ? m.speaker : '';
  if (speaker !== 'owner' && speaker !== 'vivian' && speaker !== 'system-fact') {
    speaker = role === 'user' ? 'owner' : role === 'assistant' ? 'vivian' : 'system-fact';
  }
  let channel = typeof m.channel === 'string' && (m.channel === 'chat' || m.channel === 'watch') ? m.channel : '';
  // KN-239：via==='watch' 是陪看旁白的显式信号；本函数仅服务 key=console:watch，无标记时按 key 回退 watch。
  if (!channel) channel = 'watch';
  const text = typeof m.text === 'string' ? m.text : '';
  const at = typeof m.at === 'string' || typeof m.at === 'number' ? m.at : null;
  const id = typeof m.id === 'string' || typeof m.id === 'number' ? String(m.id) : 'msg-' + String(index + 1);
  return { id, role, speaker, channel, text, at };
}

/**
 * GET /api/direct-chat?key=console:watch（legacy 旧桥路径）。
 * 桥离线/超时/非 JSON/HTTP 非 2xx/回包非对象一律降级为固定形状 chat_unavailable，绝不抛异常、不 500；
 * source/degraded/reason 为追加的兼容标注位，旧键 ok/available/error/key/messages 不变。
 */
async function fetchWatchChat(): Promise<{
  ok: boolean;
  available: boolean;
  error?: string;
  key: string;
  messages: ChatMessage[];
  source: string;
  degraded: boolean;
  reason: BridgeReason | null;
}> {
  try {
    const data = await bridgeApi<Record<string, unknown>>(
      `/api/direct-chat?key=${encodeURIComponent(CHAT_KEY)}`,
      { timeoutMs: 5000 },
    );
    // 桥回包非对象、或 messages 不是数组 ⇒ 判为不可用，不许 ok:true + messages:[] 静默假绿。
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.messages)) {
      return {
        ok: false,
        available: false,
        error: 'chat_unavailable',
        key: CHAT_KEY,
        messages: [],
        source: CHAT_SOURCE,
        degraded: true,
        reason: { code: 'non_json', detail: '桥回包非对象或 messages 非数组' },
      };
    }
    return {
      ok: true,
      available: true,
      key: CHAT_KEY,
      messages: data.messages.map(normalizeChatMessage),
      source: CHAT_SOURCE,
      degraded: false,
      reason: null,
    };
  } catch (err) {
    return {
      ok: false,
      available: false,
      error: 'chat_unavailable',
      key: CHAT_KEY,
      messages: [],
      source: CHAT_SOURCE,
      degraded: true,
      reason: classifyBridgeError(err),
    };
  }
}

type DiaryResult = {
  /** 旧键形状：桥回包对象；降级时为 null。 */
  status: Record<string, unknown> | null;
  source: string;
  degraded: boolean;
  reason: BridgeReason | null;
};

/**
 * GET /api/socialV2/diary-status?key=...（legacy 旧桥路径）。
 * 桥离线/超时/非 JSON/HTTP 非 2xx/回包非对象一律降级：status 回 null，degraded=true，reason 可辨；绝不抛异常、不 500。
 * 包装字段仅作兼容标注，watch 路由把 status 挂回旧键 diaryStatus。
 */
async function fetchDiaryStatus(key: string | null): Promise<DiaryResult> {
  try {
    const qs = key ? `?key=${encodeURIComponent(key)}` : '';
    const data = await bridgeApi<Record<string, unknown>>(`/api/socialV2/diary-status${qs}`, { timeoutMs: 5000 });
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { status: null, source: DIARY_SOURCE, degraded: true, reason: { code: 'non_json', detail: '桥回包非对象' } };
    }
    // 旧桥 legacy 口径标注：memory API 尚无水位字段（server 侧 blocker W122-G1/G2），迁移前不伪造 fillPercent。
    // 只追加 source/deprecated 两个标注位，不改动桥回包的 fillPercent 等真实数据。
    const status: Record<string, unknown> = { ...data, source: 'bridge-legacy', deprecated: true };
    return { status, source: DIARY_SOURCE, degraded: false, reason: null };
  } catch (err) {
    return { status: null, source: DIARY_SOURCE, degraded: true, reason: classifyBridgeError(err) };
  }
}

const activeSseClients = new Set<{ end: () => void }>();
let activeLiveCleanup: (() => void) | null = null;

export const service = {
  label: 'SenseVoice 语音识别',
  root: 'scripts',
  entry: 'sensevoice-server.py',
  ports: [6006],
  locatePorts: [6006],
  cmdlineKeywords: ['sensevoice-server.py'],
  mode: 'ondemand',
  includeInBatch: false,
  tokenAction: 'hud-asr-service',
  customLifecycle: true,
  route: {
    start: '/api/see/hud/asr-service',
    stop: '/api/see/hud/asr-service',
    restart: '/api/see/hud/asr-service',
    bodyShape: 'action',
  },
  actionTimeouts: { start: 22_000, stop: 10_000, restart: 22_000 },
} as const;

export const pageMeta = { sub: '陪看会话 · P4 接入', icon: 'eye', stage: 'P4', featureIds: [] };

export default {
  async register(ctx) {
    ctx.addRoute('GET', '/api/see/shots', async (req, res, query) => {
      try {
        const r = await seeShots(query.get('limit'));
        ctx.json(res, r.status, r.body);
      } catch {
        ctx.json(res, 200, { ok: false, error: 'local_source_unavailable', items: [] });
      }
    }, { readOnly: true, timeoutMs: 8000 });

    ctx.addRoute('GET', '/api/see/shot', async (req, res, query) => {
      const dir = query.get('dir');
      const nRaw = query.get('n');
      const dirOk = dir !== null && DIR_RE.test(dir);
      const nNum = nRaw === null ? NaN : Number(nRaw);
      const nOk = Number.isInteger(nNum) && nNum >= 1 && nNum <= 6;

      // 入参先校验，任一不合法直接 400，根本不发下游请求。
      if (!dirOk || !nOk) {
        ctx.json(res, 400, { ok: false, error: 'bad_params' });
        return;
      }

      let raw;
      try {
        raw = await seeShotRaw(dir as string, nRaw as string);
      } catch {
        raw = { ok: false, status: 0, contentType: '', buffer: Buffer.alloc(0) };
      }
      if (raw.ok && raw.contentType.startsWith('image/')) {
        res.writeHead(200, {
          'Content-Type': raw.contentType,
          'Content-Length': raw.buffer.length,
          'Cache-Control': 'no-store'
        });
        res.end(raw.buffer);
        return;
      }
      ctx.json(res, 404, { ok: false, error: 'shot_unavailable' });
    }, { readOnly: true, timeoutMs: 8000 });

    ctx.addRoute('GET', '/api/see/watch', async (req, res, query) => {
      const wantChat = CHAT_KEYS.has(query.get('chat') || '');
      // [legacy] WhaleLife 移植（WL-3）：?diary=1 走旧桥 /api/socialV2/diary-status 取上下文日记水位；
      // 桥离线/失败则降级 null。真源迁移到 /api/memory/* 属 server 数据层改造，见文件头架构边界注释。
      const wantDiary = query.get('diary') === '1';
      try {
        const r = await seeWatch();
        const body: Record<string, unknown> = { ...r.body };
        if (wantChat) {
          const watchChat = await fetchWatchChat();
          body.chat = watchChat;
          if (watchChat.available && Array.isArray(watchChat.messages)) {
            if (!watchSeeded) {
              for (const wm of watchChat.messages) {
                const wid = String(wm.id || `${wm.at}:${wm.text.slice(0, 24)}`);
                seenWatchIds.add(wid);
              }
              watchSeeded = true;
            } else {
              for (const wm of watchChat.messages) {
                const wid = String(wm.id || `${wm.at}:${wm.text.slice(0, 24)}`);
                if (seenWatchIds.has(wid)) continue;
                seenWatchIds.add(wid);
                if (seenWatchIds.size > 200) seenWatchIds.clear();
                if (wm.role === 'assistant' && wm.text.trim() && hudBus.getConfig().autoMirrorWatch) {
                  hudBus.enqueueAssistantSpeech(wm.text.trim(), { speaker: wm.speaker || 'VIVIAN' });
                }
              }
            }
          }
        }
        if (wantDiary) {
          const diary = await fetchDiaryStatus(query.get('key'));
          body.diaryStatus = diary.status;
          body.diarySource = diary.source;
          body.diaryDegraded = diary.degraded;
          body.diaryReason = diary.reason;
        }
        ctx.json(res, r.status, withWatchObs(body));
      } catch {
        const fallback: Record<string, unknown> = { ok: false, error: 'local_source_unavailable', items: [] };
        if (wantChat) {
          fallback.chat = {
            ok: false,
            available: false,
            error: 'chat_unavailable',
            key: CHAT_KEY,
            messages: [],
            source: CHAT_SOURCE,
            degraded: true,
            reason: { code: 'local_source', detail: '本地陪看源不可用' },
          };
        }
        if (wantDiary) {
          fallback.diaryStatus = null;
          fallback.diarySource = DIARY_SOURCE;
          fallback.diaryDegraded = true;
          fallback.diaryReason = { code: 'local_source', detail: '本地陪看源不可用' };
        }
        ctx.json(res, 200, withWatchObs(fallback));
      }
    }, { readOnly: true, timeoutMs: 8000 });

    // W219-B（卡 261202181513-0590）：清 see-shots 留档缓存（保留目录本身）。
    // 鉴权：不动 opts 就是 runtime POST 四道门——api:register:post 权限 + 一次性 token
    // （x-tars-token，本路由 body 不带 action ⇒ 动作族不限，绑定插件 see 即可）+ JSON/同源 + 单飞。
    // 安全：不接受请求方传入目录，清盘目标只能由 see.ts 侧 resolveShotsDir 决定
    // （config.see.shotsDir > SEE_SHOTS_DIR > <qq-bridge>/state/see-shots，且末段必须 see-shots）。
    // 返回字段与 clearSeeShotsCache 的 ClearSeeCacheResult 逐字对齐，不做改名映射（含 skipped）。
    ctx.addRoute('POST', '/api/see/cache/clear', async (req, res) => {
      try {
        const r = clearSeeShotsCache();
        ctx.json(res, 200, { ok: true, clearedFiles: r.clearedFiles, freedBytes: r.freedBytes, skipped: r.skipped });
      } catch (err) {
        // 目录守卫失败（末段非 see-shots / 根目录是符号链接）或删盘抛错：明确错误码，不 200 假成功。
        const detail = String((err as Error)?.message || err).slice(0, 200);
        ctx.json(res, 500, { ok: false, error: 'cache_clear_failed', detail });
      }
    }, { readOnly: false, timeoutMs: 20000 });

    // W253-B：托管 Python 物理键鼠 Sidecar（懒加载拉起 + X-Sidecar-Token 回环鉴权）
    const sidecarToken = randomBytes(24).toString('hex');
    const sidecarPort = Number(process.env.TARS_SEE_SIDECAR_PORT || 3240);
    const sidecarBase = `http://127.0.0.1:${sidecarPort}`;
    const sidecarScript = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      'sidecar',
      'companion_sidecar.py',
    );
    let sidecarProc: ChildProcess | null = null;
    let sidecarBooting: Promise<boolean> | null = null;

    async function ensureSidecarAlive(): Promise<boolean> {
      try {
        const probe = await fetch(`${sidecarBase}/health`, {
          headers: { 'X-Sidecar-Token': sidecarToken },
          signal: AbortSignal.timeout(800),
        });
        if (probe.ok) return true;
      } catch {
        /* 未启动或需重新拉起 */
      }
      if (sidecarBooting) return sidecarBooting;
      sidecarBooting = (async () => {
        if (!sidecarProc || sidecarProc.killed || sidecarProc.exitCode !== null) {
          sidecarProc = spawn('python', [sidecarScript], {
            env: {
              ...process.env,
              SIDECAR_AUTH_TOKEN: sidecarToken,
              SIDECAR_PORT: String(sidecarPort),
            },
            windowsHide: true,
            stdio: 'ignore',
          });
          sidecarProc.unref?.();
        }
        const deadline = Date.now() + 4500;
        while (Date.now() < deadline) {
          try {
            const r = await fetch(`${sidecarBase}/health`, {
              headers: { 'X-Sidecar-Token': sidecarToken },
              signal: AbortSignal.timeout(600),
            });
            if (r.ok) return true;
          } catch {
            /* 等待端口就绪 */
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        return false;
      })();
      try {
        return await sidecarBooting;
      } finally {
        sidecarBooting = null;
      }
    }

    async function sidecarRequest<T = Record<string, unknown>>(
      reqPath: string,
      method: 'GET' | 'POST',
      body?: Record<string, unknown>,
    ): Promise<T> {
      // An emergency call targets the current sidecar. Booting a new one
      // cannot confirm that the old process released its inputs.
      const up = reqPath === '/emergency-stop' || await ensureSidecarAlive();
      if (!up) {
        throw new Error('companion_sidecar_unavailable');
      }
      const res = await fetch(`${sidecarBase}${reqPath}`, {
        method,
        headers: {
          'X-Sidecar-Token': sidecarToken,
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: AbortSignal.timeout(3500),
      });
      if (!res.ok && (reqPath === '/emergency-stop' || reqPath === '/estop-reset')) throw new Error('sidecar_unconfirmed');
      return (await res.json()) as T;
    }

    let wsConn: { sendJson: (obj: Record<string, unknown>) => void; close: () => void } | null = null;
    let leaseTimer: ReturnType<typeof setInterval> | null = null;
    let loopRunning = false;
    let loopGeneration = 0;
    let loopSeq = 0;
    let vlmConsecutiveFails = 0;
    const alertCooldownMap = new Map<string, number>();

    async function notifyOwnerAlert(alertKind: string, summary: string) {
      const now = Date.now();
      const last = alertCooldownMap.get(alertKind) ?? 0;
      if (now - last < 30 * 60 * 1000) return;
      alertCooldownMap.set(alertKind, now);
      try {
        await bridgeApi('/api/watch/blackboard-event', {
          method: 'POST',
          body: { kind: 'play_alert', alertKind, summary: summary.slice(0, 180), atMs: now },
          timeoutMs: 3000,
        });
      } catch {
        /* 告警通道容错 */
      }
    }

    function stopCompanionLoop() {
      ++loopGeneration;
      loopRunning = false;
      if (leaseTimer) {
        clearInterval(leaseTimer);
        leaseTimer = null;
      }
      if (wsConn) {
        try { wsConn.close(); } catch { /* socket closed */ }
        wsConn = null;
      }
    }

    function connectControlWs(
      onMessage: (msg: Record<string, unknown>) => void,
      onClose: () => void,
    ): Promise<{ sendJson: (obj: Record<string, unknown>) => void; close: () => void }> {
      return new Promise((resolve, reject) => {
        const wsKey = randomBytes(16).toString('base64');
        const req = http.request({
          host: '127.0.0.1',
          port: sidecarPort,
          path: '/ws/control',
          method: 'GET',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': wsKey,
            'Sec-WebSocket-Version': '13',
            'X-Sidecar-Token': sidecarToken,
          },
        });
        req.on('error', reject);
        req.on('upgrade', (_res, socket) => {
          let buf = Buffer.alloc(0);
          socket.on('data', (chunk: Buffer) => {
            buf = Buffer.concat([buf, chunk]);
            while (buf.length >= 2) {
              const opcode = buf[0] & 0x0f;
              const masked = Boolean(buf[1] & 0x80);
              let len = buf[1] & 0x7f;
              let offset = 2;
              if (len === 126) {
                if (buf.length < 4) return;
                len = buf.readUInt16BE(2);
                offset = 4;
              } else if (len === 127) {
                if (buf.length < 10) return;
                len = Number(buf.readBigUInt64BE(2));
                offset = 10;
              }
              const maskBytes = masked ? 4 : 0;
              if (buf.length < offset + maskBytes + len) return;
              let payload = buf.subarray(offset + maskBytes, offset + maskBytes + len);
              if (masked) {
                const mask = buf.subarray(offset, offset + 4);
                payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
              }
              buf = buf.subarray(offset + maskBytes + len);
              if (opcode === 0x8) {
                socket.end();
                return;
              }
              if (opcode === 0x1) {
                try {
                  const parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
                  onMessage(parsed);
                } catch { /* ignore malformed ws frame */ }
              }
            }
          });
          socket.on('close', onClose);
          socket.on('error', onClose);
          resolve({
            sendJson: (obj: Record<string, unknown>) => {
              if (socket.destroyed) return;
              const raw = Buffer.from(JSON.stringify(obj), 'utf8');
              const mask = randomBytes(4);
              const hdr = raw.length < 126
                ? Buffer.from([0x81, 0x80 | raw.length])
                : Buffer.from([0x81, 0x80 | 126, (raw.length >> 8) & 0xff, raw.length & 0xff]);
              const maskedBuf = Buffer.allocUnsafe(raw.length);
              for (let i = 0; i < raw.length; i++) maskedBuf[i] = raw[i] ^ mask[i % 4];
              socket.write(Buffer.concat([hdr, mask, maskedBuf]));
            },
            close: () => {
              try { socket.destroy(); } catch { /* ignore */ }
            },
          });
        });
        req.end();
      });
    }

    const stopSidecarOnExit = () => {
      stopCompanionLoop();
      try {
        if (sidecarProc && !sidecarProc.killed && sidecarProc.exitCode === null) {
          sidecarProc.kill();
        }
      } catch {
        /* 进程已退出 */
      }
    };
    process.once('exit', stopSidecarOnExit);

    // W252-B：自主陪伴（陪玩控制核 + SASH 记忆 + 急停锁存）
    const companion = createSeeCompanionController({
      sidecar: {
        listWindows: async () => {
          const r = await sidecarRequest<{ ok?: boolean; windows?: Array<{ hwnd: number; title: string; exeName: string; width: number; height: number; blocked: boolean; blockReason: string }> }>('/windows', 'GET');
          return Array.isArray(r?.windows) ? r.windows : [];
        },
        arm: async (params) => sidecarRequest<{ ok: boolean; error?: string }>('/session/arm', 'POST', {
          ...(params as unknown as Record<string, unknown>),
          frameDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'state', 'see-shots'),
        }),
        disarm: async (targetState) => {
          stopCompanionLoop();
          return sidecarRequest<{ ok: boolean }>('/session/disarm', 'POST', { targetState: targetState || 'idle' });
        },
        emergencyStop: async () => {
          stopCompanionLoop();
          return sidecarRequest<{ ok: boolean }>('/emergency-stop', 'POST', {});
        },
        resetEmergency: async () => sidecarRequest<{ ok: boolean }>('/estop-reset', 'POST', {}),
        sendActionChunk: async (ep, chunk) => {
          wsConn?.sendJson({
            type: 'action_chunk',
            epoch: ep,
            ttlMs: chunk.ttlMs,
            mouseMode: chunk.mouseMode,
            ...(chunk.moveTo ? { moveTo: chunk.moveTo } : {}),
            mouseMove: chunk.mouseMove,
            keysHold: chunk.keysHold,
            keysTap: chunk.keysTap,
            mouseButtons: chunk.mouseButtons,
            intent: chunk.intent,
          });
        },
      },
      publishBlackboard: async (event) => {
        try {
          await bridgeApi('/api/watch/blackboard-event', {
            method: 'POST',
            body: JSON.stringify(event),
            timeoutMs: 4000,
          });
        } catch {
          /* 黑板未升级或离线时不阻断自主陪伴状态机 */
        }
      },
      onEpisodeDigest: async (digest) => {
        try {
          await bridgeApi('/api/watch/blackboard-event', {
            method: 'POST',
            body: { kind: 'play_digest', ...digest },
            timeoutMs: 4000,
          });
        } catch {
          /* 记忆回流容错 */
        }
      },
    });

    async function discoverPlayBackends() {
      let dshLabel = 'DSH 当前主脑';
      let dshKind: 'local' | 'cloud' = 'local';
      let dshAvailable = false;
      let primaryLocalModel = '';

      try {
        const br = await fetch('http://127.0.0.1:3220/api/vivian/brain-route', { signal: AbortSignal.timeout(900) });
        if (br.ok) {
          const j = (await br.json()) as { effective?: string; lmcModels?: string[] };
          const eff = String(j?.effective || 'cloud');
          dshAvailable = true;
          if (eff === 'local_split' || eff === 'local_lmc') {
            dshKind = 'local';
            primaryLocalModel = Array.isArray(j?.lmcModels)
              ? String(j.lmcModels.find((m) => m && !String(m).startsWith('LMC')) || j.lmcModels[0] || '')
              : '';
            const modeTxt = eff === 'local_split' ? '本地大小脑分离' : '本地全接管';
            dshLabel = primaryLocalModel ? `跟随 DSH (${modeTxt} · ${primaryLocalModel})` : `跟随 DSH (${modeTxt})`;
          } else {
            dshKind = 'cloud';
            dshLabel = '跟随 DSH (云端主脑)';
          }
        }
      } catch {
        /* DSH 3220 离线容错 */
      }

      if (!primaryLocalModel) {
        try {
          const res = await fetch('http://127.0.0.1:8080/v1/models', { signal: AbortSignal.timeout(800) });
          if (res.ok) {
            const j = (await res.json()) as { data?: Array<{ id?: string }> };
            const first = Array.isArray(j?.data)
              ? j.data.map((m) => String(m?.id ?? '').trim()).find((id) => id && !id.startsWith('LMC'))
              : '';
            if (first) primaryLocalModel = first;
          }
        } catch {
          /* LMC 8080 离线容错 */
        }
      }

      return [
        { id: 'follow_dsh', label: dshLabel, kind: dshKind, available: dshAvailable },
        {
          id: 'local_primary',
          label: primaryLocalModel ? `固定本地 :8080 (${primaryLocalModel})` : '固定本地 :8080',
          kind: 'local' as const,
          available: Boolean(primaryLocalModel),
        },
        { id: 'cloud_dsh', label: '固定云端 DSH', kind: 'cloud' as const, available: true },
      ];
    }

    ctx.addRoute('GET', '/api/see/play/status', async (_req, res) => {
      const status = companion.getStatus();
      const availableBackends = await discoverPlayBackends();
      let agentActivity = status.agentActivity;
      if (status.state === 'idle' && !agentActivity?.active) {
        try {
          const aw = await fetch('http://127.0.0.1:3220/api/vivian/awareness-state', { signal: AbortSignal.timeout(350) });
          if (aw.ok) {
            const j = (await aw.json()) as { gear?: string; reason?: string; lastActiveAt?: number };
            const age = Date.now() - Number(j?.lastActiveAt || 0);
            if (j?.gear === 'active' && age >= 0 && age < 20_000) {
              agentActivity = {
                active: true,
                source: 'vivian-dsh',
                intent: String(j?.reason || '主脑自主运行中').slice(0, 120),
                updatedAtMs: Number(j?.lastActiveAt || Date.now()),
              };
            }
          }
        } catch {
          /* DSH 3220 离线容错 */
        }
      }
      ctx.json(res, 200, { ...status, agentActivity, availableBackends });
    }, { readOnly: true, timeoutMs: 4000 });

    ctx.addRoute('POST', '/api/see/play/agent-activity', async (req, res) => {
      const body = ((req as unknown as { body?: Record<string, unknown> }).body) ?? {};
      const out = companion.recordAgentActivity({
        source: typeof body.source === 'string' ? body.source : 'vivian',
        intent: typeof body.intent === 'string' ? body.intent : '',
        detail: typeof body.detail === 'string' ? body.detail : '',
        active: body.active !== false,
      });
      ctx.json(res, 200, out);
    }, { readOnly: false, jsonBody: true, timeoutMs: 4000 });

    ctx.addRoute('GET', '/api/see/play/windows', async (_req, res) => {
      const r = await companion.listWindows();
      ctx.json(res, 200, r);
    }, { readOnly: true, timeoutMs: 4000 });

    ctx.addRoute('GET', '/api/see/play/frame', async (_req, res) => {
      try {
        const up = await ensureSidecarAlive();
        if (!up) {
          ctx.json(res, 503, { ok: false, error: 'sidecar_unavailable' });
          return;
        }
        const fr = await fetch(`${sidecarBase}/frame/latest`, {
          headers: { 'X-Sidecar-Token': sidecarToken },
          signal: AbortSignal.timeout(1500),
        });
        if (!fr.ok) {
          ctx.json(res, 404, { ok: false, error: 'no_frame' });
          return;
        }
        const buf = Buffer.from(await fr.arrayBuffer());
        const ctype = fr.headers.get('content-type') || 'image/jpeg';
        res.statusCode = 200;
        res.setHeader('Content-Type', ctype);
        res.setHeader('Cache-Control', 'no-store');
        res.end(buf);
      } catch (e) {
        ctx.json(res, 502, { ok: false, error: String((e as Error)?.message || e) });
      }
    }, { readOnly: true, timeoutMs: 2500 });

    let cachedPolicy = '';
    try {
      const policyPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'prompts', 'play-policy.md');
      cachedPolicy = readFileSync(policyPath, 'utf8').slice(0, 2400);
    } catch {
      cachedPolicy = '输出严格 JSON ActionChunk（ttlMs, mouseMode, moveTo, mouseMove, keysHold, keysTap, mouseButtons, intent）。';
    }

    async function fetchLatestFrameDataUrl(): Promise<string> {
      try {
        const scRes = await fetch(`${sidecarBase}/frame/latest`, {
          headers: { 'X-Sidecar-Token': sidecarToken },
          signal: AbortSignal.timeout(900),
        });
        if (scRes.ok) {
          const buf = Buffer.from(await scRes.arrayBuffer());
          if (buf.length > 0) return `data:image/jpeg;base64,${buf.toString('base64')}`;
        }
      } catch {
        /* sidecar 无新帧时回退通用陪看帧 */
      }
      try {
        const list = (await bridgeApi('/api/see/shots', { timeoutMs: 1200 })) as { shots?: Array<{ url?: string; file?: string }> };
        const shotUrl = String(list?.shots?.[0]?.url || '').trim();
        if (!shotUrl) return '';
        const raw = await fetch(`http://127.0.0.1:3100${shotUrl.startsWith('/') ? shotUrl : '/' + shotUrl}`, {
          signal: AbortSignal.timeout(1500),
        });
        if (!raw.ok) return '';
        const buf = Buffer.from(await raw.arrayBuffer());
        return `data:image/jpeg;base64,${buf.toString('base64')}`;
      } catch {
        return '';
      }
    }

    async function startCompanionLoop(epoch: number) {
      stopCompanionLoop();
      const generation = loopGeneration;
      const current = () => {
        if (generation !== loopGeneration) return false;
        const status = companion.getStatus();
        return status.epoch === epoch && status.state === 'playing';
      };
      const up = await ensureSidecarAlive();
      if (!up || !current()) return;
      try {
        const conn = await connectControlWs(
          (msg) => {
            if (!current()) return;
            if (msg?.type === 'safety_trip') {
              const kind = String(msg.kind || 'guard');
              const detail = String(msg.detail || 'sidecar_trip');
              companion.handleSidecarTrip(kind, detail);
              if (kind === 'stop_hotkey') void unifiedStop('sidecar_hotkey');
              if (kind === 'stop_hotkey' || kind === 'watchdog_timeout' || kind === 'ws_disconnected') {
                void notifyOwnerAlert('safety_trip', `自主陪伴触发安全急停（${kind}：${detail}），请检查键鼠释放状态。`);
              }
              stopCompanionLoop();
            }
          },
          () => {
            if (!current()) return;
            companion.handleSidecarTrip('ws_disconnected', 'control_ws_closed');
            stopCompanionLoop();
          },
        );
        if (!current()) { conn.close(); return; }
        wsConn = conn;
      } catch {
        return;
      }
      loopRunning = true;
      leaseTimer = setInterval(() => {
        if (!loopRunning || !current()) return;
        wsConn?.sendJson({ type: 'lease_ping', epoch });
      }, 200);
      leaseTimer.unref?.();

      void (async () => {
        while (loopRunning && current()) {
          loopSeq += 1;
          try {
            const st = companion.getStatus();
            const frameUrl = await fetchLatestFrameDataUrl();
            if (!current()) return;
            const sashPrompt = companion.sash.formatForPrompt();
            const userContent: Array<Record<string, unknown>> = [
              {
                type: 'text',
                text: `目标窗口：${st.boundTitle} (HWND:${st.boundHwnd}) · 鼠标模式：${st.mouseMode}\n${sashPrompt}\n请输出下一步 JSON ActionChunk：`,
              },
            ];
            if (frameUrl) {
              userContent.push({ type: 'image_url', image_url: { url: frameUrl } });
            }
            const res = await fetch('http://127.0.0.1:8080/v1/chat/completions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: 'LMC CHAT NO-THINK',
                max_tokens: 220,
                temperature: 0.2,
                messages: [
                  { role: 'system', content: cachedPolicy },
                  { role: 'user', content: userContent },
                ],
              }),
              signal: AbortSignal.timeout(8000),
            });
            if (res.ok && loopRunning && current()) {
              const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
              const rawText = String(data?.choices?.[0]?.message?.content ?? '').trim();
              if (!current()) return;
              if (rawText) {
                vlmConsecutiveFails = 0;
                await companion.ingestDecisionStep({ seq: loopSeq }, rawText);
              } else {
                vlmConsecutiveFails += 1;
              }
            } else if (loopRunning && current()) {
              vlmConsecutiveFails += 1;
            }
          } catch {
            if (!current()) return;
            vlmConsecutiveFails += 1;
            /* 单步视觉推理超时/离线时不阻断 lease_ping 保活 */
          }
          if (vlmConsecutiveFails === 3) {
            void notifyOwnerAlert('vlm_fail_3', '自主陪伴视觉推理连续 3 次异常，已保持安全待命，请稍候检查本地模型。');
          }
          await new Promise((resolve) => setTimeout(resolve, 450));
        }
      })();
    }

    ctx.addRoute('POST', '/api/see/play/start', async (req, res) => {
      const body = ((req as unknown as { body?: Record<string, unknown> }).body) ?? {};
      const guard = guardSeeControlAction('start', body, { safetyPaused: body.safetyPaused === true });
      if (!guard.ok) {
        ctx.json(res, 409, { ok: false, error: guard.error });
        return;
      }
      const r = await companion.startPlay({
        hwnd: Number(body.hwnd || 0),
        title: typeof body.title === 'string' ? body.title : undefined,
        exeName: typeof body.exeName === 'string' ? body.exeName : undefined,
        backend: typeof body.backend === 'string' && body.backend.trim() ? body.backend.trim() : undefined,
        mouseMode: body.mouseMode === 'rel' ? 'rel' : 'abs',
        inputDriver:
          body.inputDriver === 'sendinput' ? 'sendinput'
          : body.inputDriver === 'adb' ? 'adb'
          : body.inputDriver === 'vigem' ? 'vigem'
          : 'dual_bg',
      });
      if (r.ok && r.epoch) {
        void startCompanionLoop(r.epoch);
      }
      ctx.json(res, r.status, r);
    }, { readOnly: false, jsonBody: true, timeoutMs: 8000 });

    // Lumine2 阶段2实时操作小脑融合控制核（与 companion / emergency-stop 原子联动）
    let releaseInput: ReturnType<typeof companion.emergencyStop> | undefined;
    const lumine = createLumineController({
      onEmergencyStop: async (reason) => {
        stopCompanionLoop();
        releaseInput = companion.emergencyStop(reason);
        await releaseInput;
      },
      onPauseSidecar: async () => {
        stopCompanionLoop();
        await companion.stopPlay('watching');
      },
      onPublishVivianSlice: async (slice) => {
        try {
          await bridgeApi('/api/watch/blackboard-event', {
            method: 'POST',
            body: { kind: 'lumine_owner_slice', ...slice },
            timeoutMs: 4000,
          });
        } catch {
          /* 桥离线时不阻断小脑控制核 */
        }
      },
    });

    ctx.addRoute('GET', '/api/see/lumine/status', async (_req, res) => {
      ctx.json(res, 200, lumine.getStatus());
    }, { readOnly: true, timeoutMs: 4000 });

    ctx.addRoute('GET', '/api/see/lumine/slices', async (_req, res, query) => {
      const rawSeq = query?.get?.('sinceSeq');
      const sinceSeq = rawSeq != null && rawSeq !== '' && Number.isFinite(Number(rawSeq)) ? Number(rawSeq) : undefined;
      const slice = lumine.drainVivianContextSlices(sinceSeq);
      ctx.json(res, 200, { ok: true, slice });
    }, { readOnly: true, timeoutMs: 4000 });

    ctx.addRoute('GET', '/api/see/lumine/stream', async (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      });
      const writeEv = (type: string, payload: unknown) => {
        try {
          res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
        } catch {
          /* 连接已关闭 */
        }
      };
      writeEv('status', lumine.getStatus());
      const unsub = lumine.subscribe((ev) => writeEv(ev.type, ev.payload));
      const hb = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* ignore */ }
      }, 15_000);
      req.on('close', () => {
        clearInterval(hb);
        unsub();
      });
    }, { readOnly: true, timeoutMs: 0 });

    ctx.addRoute('POST', '/api/see/lumine/mode', async (req, res) => {
      const body = ((req as unknown as { body?: Record<string, unknown> }).body) ?? {};
      if (!parseTakeoverMode(body.mode)) return ctx.json(res, 400, { ok: false, error: 'invalid_mode' });
      const r = await lumine.setMode(body.mode, {
        reason: typeof body.reason === 'string' ? body.reason : 'ui_mode_switch',
        lockWindow: body.lockWindow as { hwnd?: number; title?: string; exeName?: string } | null | undefined,
      });
      ctx.json(res, r.status, r);
    }, { readOnly: false, jsonBody: true, timeoutMs: 6000 });

    ctx.addRoute('POST', '/api/see/lumine/whitelist', async (req, res) => {
      const body = ((req as unknown as { body?: Record<string, unknown> }).body) ?? {};
      if (!Array.isArray(body.whitelist) && body.lockWindow === undefined) {
        return ctx.json(res, 400, { ok: false, error: 'invalid_whitelist' });
      }
      const snap = lumine.updateWhitelist(body.whitelist, body.lockWindow);
      ctx.json(res, 200, { ok: true, snapshot: snap });
    }, { readOnly: false, jsonBody: true, timeoutMs: 4000 });

    ctx.addRoute('POST', '/api/see/lumine/confirm', async (req, res) => {
      const body = ((req as unknown as { body?: Record<string, unknown> }).body) ?? {};
      const id = String(body.id || '').trim();
      if (!id || typeof body.approved !== 'boolean') return ctx.json(res, 400, { ok: false, error: 'invalid_confirmation' });
      const approved = body.approved === true;
      const r = lumine.confirmPendingAction(id, approved);
      ctx.json(res, r.ok ? 200 : 404, r);
    }, { readOnly: false, jsonBody: true, timeoutMs: 4000 });

    ctx.addRoute('POST', '/api/see/lumine/telemetry', async (req, res) => {
      const body = ((req as unknown as { body?: Record<string, unknown> }).body) ?? {};
      if (!body.telemetry && !body.activeWindow && !body.event) return ctx.json(res, 400, { ok: false, error: 'missing_telemetry' });
      if (body.telemetry) {
        lumine.updateTelemetry(body.telemetry as DualGpuSnapshot, {
          resident8085State: typeof body.resident8085State === 'string'
            ? (body.resident8085State as 'running' | 'paused' | 'resuming' | 'degraded')
            : undefined,
        });
      }
      if (body.activeWindow) {
        await lumine.onActiveWindowChanged(body.activeWindow);
      }
      let eventResult: unknown = null;
      if (body.event && typeof body.event === 'object') {
        eventResult = await lumine.ingestRawEvent(body.event as LumineRawEvent);
      }
      ctx.json(res, 200, { ok: true, eventResult, snapshot: lumine.getStatus() });
    }, { readOnly: false, jsonBody: true, timeoutMs: 6000 });

    let stopping: ReturnType<typeof stopAll> | undefined;
    async function stopAll(reason: string) {
      // Lumine latches synchronously and invokes the companion hook once.
      const stoppingLumine = lumine.emergencyStop(reason);
      const release = releaseInput;
      const closing = bridgeApi<{ ok?: boolean; config?: { actionGate?: Record<string, unknown> } }>(
        '/api/socialV2/config', {
          method: 'POST', body: { actionGate: { enabled: true, allowDesktop: false } }, timeoutMs: 3500,
        }).catch(() => null);
      const [snapshot, result, bridge] = await Promise.all([stoppingLumine, release?.catch(() => null), closing]);
      const gate = bridge?.config?.actionGate;
      const confirmed = {
        companion: result?.ok === true && snapshot.emergencyStopped,
        desktop: bridge?.ok === true && gate?.enabled === true && gate.allowDesktop === false,
      };
      const ok = confirmed.companion && confirmed.desktop;
      return { ok, state: result?.state, snapshot, confirmed, ...(ok ? {} : { error: 'stop_unconfirmed' }) };
    }
    function unifiedStop(reason: string) {
      stopping ??= stopAll(reason).finally(() => { stopping = undefined; });
      return stopping;
    }

    for (const endpoint of ['/api/see/emergency-stop', '/api/see/lumine/emergency-stop']) {
      ctx.addRoute('POST', endpoint, async (req, res) => {
        const body = ((req as unknown as { body?: Record<string, unknown> }).body) ?? {};
        guardSeeControlAction('stop', body, { safetyPaused: true });
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'ui_emergency_stop';
        const r = await unifiedStop(reason);
        ctx.json(res, r.ok ? 200 : 502, r);
      }, { readOnly: false, jsonBody: true, timeoutMs: 5000 });
    }

    ctx.addRoute('POST', '/api/see/play/stop', async (req, res) => {
      const body = ((req as unknown as { body?: Record<string, unknown> }).body) ?? {};
      const targetState = body.targetState === 'watching' ? 'watching' : 'idle';
      stopCompanionLoop();
      await lumine.setMode('watch_only', { reason: 'play_stop' });
      const r = await companion.stopPlay(targetState);
      const recap = await persistCompanionRecap(resolveHudSelfOrigin(req), 'play_stop');
      ctx.json(res, 200, { ...r, recap });
    }, { readOnly: false, jsonBody: true, timeoutMs: 12_000 });

    ctx.addRoute('POST', '/api/see/play/resume', async (req, res) => {
      const body = ((req as unknown as { body?: Record<string, unknown> }).body) ?? {};
      const guard = guardSeeControlAction('start', body, { safetyPaused: body.safetyPaused === true });
      if (!guard.ok) {
        ctx.json(res, 409, { ok: false, error: guard.error });
        return;
      }
      const r = await companion.resumePlay();
      if (r.ok && r.epoch) {
        void startCompanionLoop(r.epoch);
      }
      ctx.json(res, r.status, r);
    }, { readOnly: false, jsonBody: true, timeoutMs: 8000 });

    ctx.addRoute('POST', '/api/see/estop-reset', async (_req, res) => {
      if (stopping) return ctx.json(res, 409, { ok: false, error: 'stop_pending' });
      const r = await companion.resetEmergencyStop();
      if (!r.ok || stopping) return ctx.json(res, 502, { ok: false, error: 'reset_unconfirmed' });
      lumine.resetEmergencyStop();
      ctx.json(res, 200, r);
    }, { readOnly: false, jsonBody: true, timeoutMs: 4000 });

    // 本机通用模型桌面操控（desktop_control）统一挂载进自动陪伴页：只读状态 + 动作闸热开关
    ctx.addRoute('GET', '/api/see/desktop-status', async (_req, res) => {
      try {
        const [desk, cfgData] = await Promise.all([
          bridgeApi<Record<string, unknown>>('/api/desktop/status', { timeoutMs: 8000 }),
          bridgeApi<Record<string, unknown>>('/api/socialV2/config', { timeoutMs: 5000 }).catch(() => null),
        ]);
        const gate = (cfgData && typeof cfgData === 'object' && cfgData.config && typeof cfgData.config === 'object')
          ? ((cfgData.config as Record<string, unknown>).actionGate as Record<string, unknown> | undefined)
          : undefined;
        if (!gate || typeof gate.enabled !== 'boolean') {
          return ctx.json(res, 502, { ok: false, error: 'gate_unavailable' });
        }
        const gateEnabled = gate.enabled;
        const allowDesktop = gate.allowDesktop === true;
        ctx.json(res, 200, {
          ok: true,
          desktop: desk?.desktop ?? null,
          limits: desk?.limits ?? null,
          tracker: desk?.tracker ?? null,
          gateEnabled,
          lockAll: gate.lockAll === true,
          allowDesktop,
          dedicatedModelNote: desk?.dedicatedModelNote ?? null,
        });
      } catch (err) {
        const reason = classifyBridgeError(err);
        ctx.json(res, 200, { ok: false, desktop: null, tracker: null, allowDesktop: false, error: reason.detail });
      }
    }, { readOnly: true, timeoutMs: 10000 });

    ctx.addRoute('POST', '/api/see/desktop-gate', async (req, res) => {
      const body = ((req as unknown as { body?: Record<string, unknown> }).body) ?? {};
      if (typeof body.allowDesktop !== 'boolean') return ctx.json(res, 400, { ok: false, error: 'invalid_allowDesktop' });
      const allowDesktop = body.allowDesktop;
      try {
        if (allowDesktop) {
          if (lumine.getStatus().emergencyStopped) return ctx.json(res, 409, { ok: false, error: 'emergency_stopped_latched' });
          const current = await bridgeApi<{ config?: { actionGate?: { enabled?: boolean; lockAll?: boolean } } }>(
            '/api/socialV2/config', { timeoutMs: 2500 });
          const gate = current?.config?.actionGate;
          if (lumine.getStatus().emergencyStopped || gate?.enabled !== true || gate.lockAll === true) {
            return ctx.json(res, 409, { ok: false, error: 'gate_not_ready' });
          }
        }
        // 仅更新本次动作，避免用之前读到的整份闸位覆盖并发撤权。
        const result = await bridgeApi<{ ok?: boolean; config?: { actionGate?: Record<string, unknown> } }>(
          '/api/socialV2/config', {
            method: 'POST',
            body: { actionGate: allowDesktop ? { allowDesktop } : { enabled: true, allowDesktop } },
            timeoutMs: 4500,
          });
        const live = result?.config?.actionGate;
        if (result?.ok !== true || live?.enabled !== true || live.allowDesktop !== allowDesktop || (allowDesktop && live.lockAll === true)) {
          return ctx.json(res, 502, { ok: false, error: 'gate_readback_mismatch' });
        }
        ctx.json(res, 200, { ok: true, allowDesktop: live.allowDesktop, gateEnabled: live.enabled });
      } catch (err) {
        const reason = classifyBridgeError(err);
        ctx.json(res, 502, { ok: false, error: reason.detail });
      }
    }, { readOnly: false, jsonBody: true, timeoutMs: 8000 });

    /* ------------------------------------------------------------------ */
    /* Live HUD（Skydive 风格实时伴随字幕浮窗 / 双工语音 / 600ms 统一打断） */
    /* 原独立 plugins/live-hud 已并入本插件（自主陪伴 v2.0.0），消除底层冲突。 */
    /* ------------------------------------------------------------------ */
    const hudRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const hudConfigPath = path.join(hudRepoRoot, 'user-data', 'live-hud.json');
    const ttsEngineConfigPath = path.join(hudRepoRoot, 'user-data', 'tts-engine.json');
    const seenWatchIds = new Set<string>();
    let watchSeeded = false;
    const readHudConfig = (): LiveHudConfig => {
      try {
        if (!existsSync(hudConfigPath)) return { ...DEFAULT_LIVE_HUD_CONFIG };
        const raw = JSON.parse(readFileSync(hudConfigPath, 'utf8')) as Record<string, unknown>;
        const patched: Record<string, unknown> = { ...raw };
        if (patched.ttsBackend === 'zipvoice-sherpa' || patched.ttsBackend === 'genie-tts') {
          patched.ttsBackend = 'auto-tars-tts';
        }
        if (typeof patched.ttsEndpoint === 'string' && /:(9886|9887)(\/|$)/.test(patched.ttsEndpoint)) {
          patched.ttsEndpoint = 'http://127.0.0.1:9888';
        }
        const checked = sanitizeLiveHudConfig(patched, DEFAULT_LIVE_HUD_CONFIG);
        return checked.ok ? checked.config : { ...DEFAULT_LIVE_HUD_CONFIG };
      } catch {
        return { ...DEFAULT_LIVE_HUD_CONFIG };
      }
    };
    const resolveEffectiveTts = (cfg: LiveHudConfig): { provider: string; model: string; endpoint: string } => {
      if (cfg.ttsBackend === 'auto-tars-tts') {
        const persisted = loadPersistedTtsEngine(ttsEngineConfigPath);
        if (persisted && persisted.endpoint && persisted.endpoint !== '-') {
          return {
            provider: persisted.provider,
            model: persisted.model,
            endpoint: persisted.endpoint,
          };
        }
      }
      return {
        provider: cfg.ttsBackend,
        model: cfg.ttsBackend,
        endpoint: cfg.ttsEndpoint,
      };
    };
    const saveHudConfig = (cfg: LiveHudConfig): boolean => {
      const payload = JSON.stringify({ schema: 'tars-live-hud-v1', updatedAt: new Date().toISOString(), ...cfg }, null, 2);
      const tmp = `${hudConfigPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
      try {
        mkdirSync(path.dirname(hudConfigPath), { recursive: true });
        writeFileSync(tmp, payload, 'utf8');
        renameSync(tmp, hudConfigPath);
        return true;
      } catch {
        try {
          if (existsSync(tmp)) rmSync(tmp, { force: true });
        } catch {
          /* ignore cleanup */
        }
        return false;
      }
    };
    const probeHudEndpoint = async (baseUrl: string): Promise<{ reachable: boolean; status: number | null; detail: string }> => {
      if (!baseUrl) return { reachable: false, status: null, detail: 'unconfigured' };
      for (const suffix of ['/health', '/']) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 1200);
        try {
          const r = await fetch(`${baseUrl}${suffix}`, { method: 'GET', signal: ctl.signal });
          clearTimeout(timer);
          if (r.ok) return { reachable: true, status: r.status, detail: `ok (${r.status})` };
          if (suffix === '/health' && r.status === 404) continue;
          return { reachable: false, status: r.status, detail: `http_${r.status}` };
        } catch (err) {
          clearTimeout(timer);
          if (suffix === '/health') continue;
          const e = err as { name?: string };
          return { reachable: false, status: null, detail: e?.name === 'AbortError' ? 'timeout' : 'offline' };
        }
      }
      return { reachable: false, status: null, detail: 'offline' };
    };
    const resolveHudSelfOrigin = (req: { headers?: Record<string, unknown> }): string => {
      const host = String(req.headers?.host || '127.0.0.1:3210').trim();
      const safeHost = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(host) ? host : '127.0.0.1:3210';
      return `http://${safeHost}`;
    };
    const hudBus = createLiveHudBus(readHudConfig());
    const hudSessionPath = path.join(hudRepoRoot, 'user-data', 'hud-session.json');
    interface PersistedHudAction {
      kind: string;
      label: string;
      localX: number;
      localY: number;
      vsX: number;
      vsY: number;
      ok: boolean;
      changed?: boolean;
      ts: number;
    }
    let recentActions: PersistedHudAction[] = [];
    let lastObservedScreens: ScreenInfo[] = [];
    let lastWindowHint: { hint: string; screenIdx?: number; ts: number } | null = null;
    const modelCache = new Map<string, { choice: DynamicModelChoice; expiresAt: number }>();
    // Lightweight 3-frame temporal ring buffer + warm observation cache (0ms hit on fresh companion turns)
    const recentFrames: Array<{ b64: string; ts: number; hint: string }> = [];
    let warmObsCache: { obs: Awaited<ReturnType<typeof observeDesktop>>; scope: string; windowHint: string; ts: number } | null = null;
    let frameBusy = false;
    const recordFrame = (b64: string, hint = ''): void => {
      if (!b64) return;
      recentFrames.push({ b64, ts: Date.now(), hint });
      while (recentFrames.length > 3) recentFrames.shift();
    };
    const triggerAsyncPreCapture = (hint = ''): void => {
      if (frameBusy) return;
      const snap = hudBus.getSnapshot();
      if (snap.subscribers === 0) return;
      frameBusy = true;
      void captureScreenJpeg(640, 50, hint ? 'window' : 'active', hint)
        .then((cap) => {
          if (cap && cap.ok && cap.imageBase64) recordFrame(cap.imageBase64, hint);
        })
        .catch(() => { /* ignore transient pre-capture error */ })
        .finally(() => { frameBusy = false; });
    };
    const frameTimer = setInterval(() => {
      if (frameBusy) return;
      const snap = hudBus.getSnapshot();
      if (snap.subscribers === 0 || snap.agentStatus !== 'idle') return;
      if (!snap.config.loopbackListening && !snap.config.micListening && snap.config.mode !== 'control') return;
      const hint = lastWindowHint && Date.now() - lastWindowHint.ts < 5 * 60 * 1000 ? lastWindowHint.hint : '';
      triggerAsyncPreCapture(hint);
    }, 3000);
    if (typeof frameTimer.unref === 'function') frameTimer.unref();
    let personaCache: { slotId: string; name: string; personaText: string; recentMemories: string; memoryCount: number; expiresAt: number } | null = null;

    const loadActivePersona = () => {
      if (personaCache && personaCache.expiresAt > Date.now()) return personaCache;
      const fallback = { slotId: '', name: '伙伴', personaText: '', recentMemories: '', memoryCount: 0, expiresAt: Date.now() + 15_000 };
      try {
        const activeSavePath = path.join(hudRepoRoot, 'runtime', 'active-save.json');
        if (!existsSync(activeSavePath)) { personaCache = fallback; return fallback; }
        const activeRaw = JSON.parse(readFileSync(activeSavePath, 'utf8')) as { slotId?: string };
        const slotId = String(activeRaw?.slotId || '').trim();
        if (!slotId || /[\\/]|\.\./.test(slotId)) { personaCache = fallback; return fallback; }
        const saveDir = path.join(hudRepoRoot, 'user-data', 'saves', slotId);
        let displayName = '伙伴';
        const manifestPath = path.join(saveDir, 'save.manifest.json');
        if (existsSync(manifestPath)) {
          const mf = JSON.parse(readFileSync(manifestPath, 'utf8')) as { agentName?: string; displayName?: string };
          const rawName = String(mf?.displayName || mf?.agentName || '').trim();
          if (rawName) displayName = rawName.charAt(0).toUpperCase() + rawName.slice(1);
        }
        const personaPath = path.join(saveDir, 'L1-self', 'persona.md');
        const personaText = existsSync(personaPath)
          ? readFileSync(personaPath, 'utf8').trim().slice(0, 2200)
          : '';
        let recentMemories = '';
        let memoryCount = 0;
        const memPath = path.join(saveDir, 'L2-episodic', 'entries.json');
        if (existsSync(memPath)) {
          const entries = JSON.parse(readFileSync(memPath, 'utf8')) as Array<{ content?: string; scope?: string }>;
          if (Array.isArray(entries)) {
            memoryCount = entries.length;
            const lines = entries
              .filter((e) => e && typeof e.content === 'string' && e.content.trim().length > 0 && (!e.scope || e.scope === 'owner_private' || e.scope === 'self'))
              .slice(-4)
              .map((e) => `- ${String(e.content).replace(/\s+/g, ' ').trim().slice(0, 110)}`);
            if (lines.length > 0) recentMemories = lines.join('\n');
          }
        }
        personaCache = { slotId, name: displayName, personaText, recentMemories, memoryCount, expiresAt: Date.now() + 30_000 };
        return personaCache;
      } catch {
        personaCache = fallback;
        return fallback;
      }
    };

    const readCurrentSlotId = (): string => {
      try {
        const p = path.join(hudRepoRoot, 'runtime', 'active-save.json');
        if (!existsSync(p)) return '';
        const j = JSON.parse(readFileSync(p, 'utf8')) as { slotId?: string };
        const s = String(j?.slotId || '').trim();
        return s && !/[\\/]|\.\./.test(s) ? s : '';
      } catch {
        return '';
      }
    };
    let activeHudSlotId = readCurrentSlotId();

    const loadHudSession = (): void => {
      try {
        if (!existsSync(hudSessionPath)) return;
        const raw = JSON.parse(readFileSync(hudSessionPath, 'utf8')) as {
          slotId?: string;
          subtitles?: Partial<SubtitleItem>[];
          traces?: Partial<HudTraceEntry>[];
          actions?: PersistedHudAction[];
          lastWindowHint?: { hint: string; ts: number } | null;
          recapAck?: { saveId?: string | null; bridgeId?: string | null; legacyId?: string | null };
        };
        const currentSlot = readCurrentSlotId();
        activeHudSlotId = currentSlot;
        // HUD-03: Only hydrate session state when it belongs to the active save slot.
        if (currentSlot && raw.slotId && raw.slotId !== currentSlot) {
          return;
        }
        if (currentSlot && !raw.slotId) {
          // Legacy un-scoped session file: do not leak into arbitrary slots.
          return;
        }
        if (Array.isArray(raw.subtitles) && raw.subtitles.length > 0) {
          hudBus.hydrateSubtitles(raw.subtitles);
        }
        if (Array.isArray(raw.traces) && raw.traces.length > 0) {
          hudBus.hydrateTraces(raw.traces);
        }
        if (Array.isArray(raw.actions)) {
          recentActions = raw.actions.filter((a) => a && typeof a.kind === 'string').slice(-8);
        }
        if (raw.lastWindowHint && typeof raw.lastWindowHint.hint === 'string') {
          lastWindowHint = raw.lastWindowHint;
        }
        if (raw.recapAck && typeof raw.recapAck === 'object') {
          hudBus.setRecapWatermarks(raw.recapAck);
        }
      } catch {
        /* ignore corrupt session file */
      }
    };
    const syncSlotIsolation = (): string => {
      const currentSlot = readCurrentSlotId();
      if (currentSlot !== activeHudSlotId) {
        activeHudSlotId = currentSlot;
        personaCache = null;
        recentActions = [];
        lastWindowHint = null;
        lastUsedBrain = null;
        activeLiveCleanup?.();
        hudBus.interrupt('slot_switch');
        cleanupHudActiveExecution();
        resetHudTaskMemory();
        hudBus.clearSession('slot_switch');
        loadHudSession();
      }
      return activeHudSlotId;
    };
    let saveHudSessionTimer: ReturnType<typeof setTimeout> | null = null;
    let saveHudSessionInflight = false;
    let saveHudSessionDirty = false;
    const buildHudSessionPayload = (): string => {
      const snap = hudBus.getSnapshot();
      return JSON.stringify({
        schema: 'tars-hud-session-v2',
        slotId: activeHudSlotId || readCurrentSlotId(),
        updatedAt: new Date().toISOString(),
        subtitles: snap.subtitles.slice(-30),
        traces: snap.traces.slice(-30),
        actions: recentActions.slice(-8),
        lastWindowHint,
        recapAck: hudBus.getRecapWatermarks(),
      });
    };
    const flushHudSessionAsync = async (): Promise<void> => {
      if (saveHudSessionInflight) {
        saveHudSessionDirty = true;
        return;
      }
      saveHudSessionInflight = true;
      saveHudSessionDirty = false;
      try {
        const payload = buildHudSessionPayload();
        const tmp = `${hudSessionPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
        await mkdir(path.dirname(hudSessionPath), { recursive: true });
        await writeFile(tmp, payload, 'utf8');
        await rename(tmp, hudSessionPath);
      } catch {
        /* ignore session write failure */
      } finally {
        saveHudSessionInflight = false;
        if (saveHudSessionDirty) {
          saveHudSessionDirty = false;
          void flushHudSessionAsync();
        }
      }
    };
    const flushHudSessionSync = (): void => {
      if (saveHudSessionTimer) {
        clearTimeout(saveHudSessionTimer);
        saveHudSessionTimer = null;
      }
      try {
        const payload = buildHudSessionPayload();
        const tmp = `${hudSessionPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
        mkdirSync(path.dirname(hudSessionPath), { recursive: true });
        writeFileSync(tmp, payload, 'utf8');
        renameSync(tmp, hudSessionPath);
      } catch {
        /* ignore session write failure */
      }
    };
    const saveHudSession = (): void => {
      if (saveHudSessionTimer) return;
      saveHudSessionTimer = setTimeout(() => {
        saveHudSessionTimer = null;
        void flushHudSessionAsync();
      }, 500);
      saveHudSessionTimer.unref?.();
    };
    const discoverFastModels = async (baseUrl: string): Promise<DynamicModelChoice> => {
      const clean = baseUrl.replace(/\/+$/, '');
      const cached = modelCache.get(clean);
      if (cached && cached.expiresAt > Date.now()) return cached.choice;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 1500);
      try {
        const r = await fetch(`${clean}/models`, { method: 'GET', signal: ctl.signal });
        if (r.ok) {
          const j = await r.json().catch(() => ({}));
          const choice = pickDynamicModels(j);
          modelCache.set(clean, { choice, expiresAt: Date.now() + 30_000 });
          return choice;
        }
      } catch {
        /* offline endpoint */
      } finally {
        clearTimeout(timer);
      }
      if (cached && cached.expiresAt > Date.now()) return cached.choice;
      const emptyChoice: DynamicModelChoice = { visionModel: null, fastChatModel: null, thinkChatModel: null };
      modelCache.set(clean, { choice: emptyChoice, expiresAt: Date.now() + 10_000 });
      return emptyChoice;
    };
    const pickScreenIndexByHint = (hint: 'left' | 'right' | 'bottom' | 'primary' | undefined): number | undefined => {
      if (!hint || lastObservedScreens.length === 0) return undefined;
      if (hint === 'primary') return lastObservedScreens.find((s) => s.primary)?.index;
      if (hint === 'left') return [...lastObservedScreens].sort((a, b) => a.left - b.left)[0]?.index;
      if (hint === 'right') return [...lastObservedScreens].sort((a, b) => b.left - a.left)[0]?.index;
      if (hint === 'bottom') return [...lastObservedScreens].sort((a, b) => b.top - a.top)[0]?.index;
      return undefined;
    };
    const recordAction = (entry: PersistedHudAction): void => {
      recentActions.push(entry);
      if (recentActions.length > 8) recentActions = recentActions.slice(-8);
      saveHudSession();
    };
    loadHudSession();

    ctx.addRoute('GET', '/api/see/hud/models', async (_req, res) => {
      const cfg = hudBus.getConfig();
      const primaryBase = (cfg.fastBrainEndpoint || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');
      const [primary, fallback] = await Promise.all([
        discoverFastModels(primaryBase),
        discoverFastModels('http://127.0.0.1:8085/v1'),
      ]);
      ctx.json(res, 200, {
        ok: true,
        primaryEndpoint: primaryBase,
        primary,
        fallbackEndpoint: 'http://127.0.0.1:8085/v1',
        fallback,
      });
    }, { readOnly: true, timeoutMs: 4000 });

    ctx.addRoute('GET', '/api/see/hud/cua-backends', async (_req, res) => {
      const cfg = hudBus.getConfig();
      const probed = await Promise.all(CUA_BACKENDS.map(async (b) => {
        if (b.id === 'builtin-som') {
          return { ...b, endpoint: null, reachable: true, detail: 'ready (warm PMv2 daemon)' };
        }
        const ep = (cfg.cuaBackend === b.id && cfg.cuaEndpoint ? cfg.cuaEndpoint : (b.defaultEndpoint || '')).replace(/\/+$/, '');
        if (!ep) return { ...b, endpoint: null, reachable: false, detail: 'unconfigured' };
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 1200);
        try {
          const r = await fetch(`${ep}${b.healthPath || '/health'}`, { method: 'GET', signal: ctl.signal });
          clearTimeout(timer);
          return { ...b, endpoint: ep, reachable: r.ok, detail: r.ok ? `ok (${r.status})` : `http_${r.status}` };
        } catch {
          clearTimeout(timer);
          return { ...b, endpoint: ep, reachable: false, detail: 'offline' };
        }
      }));
      ctx.json(res, 200, { ok: true, active: cfg.cuaBackend, endpoint: cfg.cuaEndpoint, items: probed });
    }, { readOnly: true, timeoutMs: 5000 });

    let dshRouteCache: { effective: 'cloud' | 'local' | null; ts: number } = { effective: null, ts: 0 };
    async function probeDshEffectiveRoute(): Promise<'cloud' | 'local' | null> {
      if (Date.now() - dshRouteCache.ts < 4000) return dshRouteCache.effective;
      try {
        const r = await fetch('http://127.0.0.1:3220/api/vivian/brain-route', { signal: AbortSignal.timeout(800) });
        if (r.ok) {
          const j = (await r.json().catch(() => ({}))) as { effective?: string };
          const rawEff = String(j.effective || '').toLowerCase();
          const eff = rawEff === 'cloud' || rawEff.startsWith('cloud')
            ? 'cloud'
            : (rawEff === 'local' || rawEff.startsWith('local') ? 'local' : null);
          dshRouteCache = { effective: eff, ts: Date.now() };
          return eff;
        }
      } catch {
        /* DSH offline */
      }
      dshRouteCache = { effective: null, ts: Date.now() };
      return null;
    }

    async function computePlannedActiveBrain(cfgSnap: ReturnType<typeof hudBus.getConfig>) {
      const primaryBase = (cfgSnap.fastBrainEndpoint || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');
      const [dshEffective, primaryModels] = await Promise.all([
        probeDshEffectiveRoute(),
        discoverFastModels(primaryBase),
      ]);
      const primaryModel = primaryModels.visionModel || primaryModels.fastChatModel;
      // When DSH is actively routed to local LMC and :8080 is online, reflect the live local DSH brain
      // directly instead of displaying a stale cloud-default candidate from fast-direct planning.
      if (dshEffective === 'local' && primaryModel && (cfgSnap.brainRouteMode || 'auto') !== 'online-only') {
        return {
          routeMode: cfgSnap.brainRouteMode || 'auto',
          dshEffective,
          lane: 'dsh-harness',
          model: primaryModel,
          label: `DSH 本地 · ${primaryModel}`,
        };
      }
      const onlineCands = cfgSnap.brainRouteMode === 'local-only' ? [] : discoverOnlineMultimodalCandidates();
      const planned = buildHudBrainPlan({
        routeMode: cfgSnap.brainRouteMode || 'auto',
        hudMode: cfgSnap.mode,
        withVision: true,
        thinkMode: cfgSnap.mode === 'control',
        dshEffective,
        primaryBase,
        primaryModel,
        tinyBase: 'http://127.0.0.1:8085/v1',
        tinyModel: null,
        onlineCandidates: onlineCands,
      });
      const topCand = planned[0] || null;
      return {
        routeMode: cfgSnap.brainRouteMode || 'auto',
        dshEffective,
        lane: topCand?.lane || 'bridge',
        model: topCand?.model || (cfgSnap.brainRouteMode === 'local-only' ? '本地不可用' : 'DSH 主脑'),
        label: topCand?.label || (cfgSnap.brainRouteMode === 'local-only' ? '本地模型离线' : 'DSH 主脑'),
      };
    }

    ctx.addRoute('GET', '/api/see/hud/state', async (_req, res) => {
      syncSlotIsolation();
      let snap = hudBus.getSnapshot();
      if (snap.config.mode === 'control' && !isDesktopGateAllowed()) {
        const downgraded = hudBus.setMode('companion');
        if (downgraded.ok) {
          saveHudConfig(downgraded.config);
          snap = hudBus.getSnapshot();
        }
      }
      const effectiveTts = resolveEffectiveTts(snap.config);
      const [asrProbe, ttsProbe, overlay, activeBrain] = await Promise.all([
        snap.config.asrBackend === 'browser-webspeech'
          ? Promise.resolve({ reachable: true, status: 200, detail: 'browser_native' })
          : snap.config.asrBackend === 'tinyasr-wasm'
            ? (() => {
              const st = tinyAsr.getStatus();
              return Promise.resolve({
                reachable: st.available,
                status: st.available ? 200 : 503,
                detail: st.ready ? 'tinyasr_ready' : st.available ? 'tinyasr_available' : 'tinyasr_assets_missing',
              });
            })()
            : probeHudEndpoint(snap.config.asrEndpoint),
        snap.config.ttsBackend === 'browser-speech'
          ? Promise.resolve({ reachable: true, status: 200, detail: 'browser_native' })
          : probeHudEndpoint(effectiveTts.endpoint),
        getLiveHudOverlayStatus(),
        computePlannedActiveBrain(snap.config),
      ]);
      const activePersonaInfo = loadActivePersona();
      ctx.json(res, 200, {
        ok: true,
        ...snap,
        liveStream: getLiveStreamStatus(),
        activeBrain,
        lastUsedBrain,
        activePersona: {
          slotId: activePersonaInfo.slotId || null,
          name: activePersonaInfo.name,
          hasPersona: activePersonaInfo.personaText.length > 0,
          memoryCount: activePersonaInfo.memoryCount,
        },
        effectiveTts,
        overlay,
        probes: { asr: asrProbe, tts: ttsProbe },
      });
    }, { readOnly: true, timeoutMs: 5000 });

    ctx.addRoute('GET', '/api/see/hud/audio-devices', async (_req, res) => {
      const cfg = hudBus.getConfig();
      const preferences = {
        micListening: cfg.micListening === true,
        loopbackListening: cfg.loopbackListening === true,
        autoBargeIn: cfg.autoBargeIn !== false,
        vadThreshold: cfg.vadThreshold,
      };
      const emptyPayload = {
        ok: true,
        available: false,
        asrReachable: false,
        inputs: [],
        outputs: [],
        loopbacks: [],
        // CP-07: When ASR is offline, live capture state is strictly false; saved prefs live separately.
        state: {
          micDevice: cfg.micDevice,
          outputDevice: cfg.outputDevice,
          loopbackDevice: cfg.loopbackDevice,
          micListening: false,
          loopbackListening: false,
          autoBargeIn: cfg.autoBargeIn,
          vadThreshold: cfg.vadThreshold,
        },
        preferences,
        endpoint: cfg.asrEndpoint,
      };
      if (cfg.asrBackend === 'browser-webspeech' || cfg.asrBackend === 'tinyasr-wasm' || !cfg.asrEndpoint) {
        return ctx.json(res, 200, {
          ...emptyPayload,
          reason: cfg.asrBackend === 'tinyasr-wasm' ? 'tinyasr_wasm_mode' : 'browser_webspeech_mode',
          tinyAsr: cfg.asrBackend === 'tinyasr-wasm' ? tinyAsr.getStatus() : undefined,
        });
      }
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 2500);
      try {
        const r = await fetch(`${cfg.asrEndpoint}/devices`, { method: 'GET', signal: ctl.signal });
        clearTimeout(timer);
        if (!r.ok) {
          return ctx.json(res, 200, { ...emptyPayload, reason: `asr_http_${r.status}` });
        }
        const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
        ctx.json(res, 200, {
          ok: true,
          available: j.available === true,
          asrReachable: true,
          inputs: Array.isArray(j.inputs) ? j.inputs : [],
          outputs: Array.isArray(j.outputs) ? j.outputs : [],
          loopbacks: Array.isArray(j.loopbacks) ? j.loopbacks : [],
          defaultInput: j.defaultInput ?? null,
          defaultOutput: j.defaultOutput ?? null,
          defaultLoopback: j.defaultLoopback ?? null,
          state: (j.state && typeof j.state === 'object') ? j.state : emptyPayload.state,
          preferences,
          endpoint: cfg.asrEndpoint,
        });
      } catch {
        clearTimeout(timer);
        ctx.json(res, 200, { ...emptyPayload, reason: 'asr_offline' });
      }
    }, { readOnly: true, timeoutMs: 4000 });

    ctx.addRoute('POST', '/api/see/hud/audio-devices', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-audio-devices', 'audio-devices'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const patch: Record<string, unknown> = {};
          for (const k of ['micDevice', 'outputDevice', 'loopbackDevice', 'micListening', 'loopbackListening', 'autoBargeIn', 'vadThreshold']) {
            if (body && k in body && body[k] !== undefined) patch[k] = body[k];
          }
          const updated = hudBus.updateConfig(patch);
          if (!updated.ok) return ctx.json(res, 400, { ok: false, error: updated.error, field: updated.field });
          const persisted = saveHudConfig(updated.config);

          let sidecarSynced = false;
          let sidecarError: string | null = null;
          let sidecarState: Record<string, unknown> | null = null;
          if (updated.config.asrBackend !== 'browser-webspeech' && updated.config.asrBackend !== 'tinyasr-wasm' && updated.config.asrEndpoint) {
            const ctl = new AbortController();
            const timer = setTimeout(() => ctl.abort(), 4000);
            try {
              const r = await fetch(`${updated.config.asrEndpoint}/control`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(patch),
                signal: ctl.signal,
              });
              clearTimeout(timer);
              if (r.ok) {
                const j = (await r.json().catch(() => ({}))) as { state?: Record<string, unknown> };
                sidecarSynced = true;
                sidecarState = j.state || null;
              } else {
                sidecarError = `asr_http_${r.status}`;
              }
            } catch {
              clearTimeout(timer);
              sidecarError = 'asr_offline';
            }
          }
          ctx.json(res, 200, {
            ok: true,
            persisted,
            config: updated.config,
            sidecarSynced,
            sidecarState,
            ...(sidecarError ? { sidecarError } : {}),
          });
        },
      });
    }, { readOnly: false, timeoutMs: 8000, delegateTokenGate: true });

    let ownedAsrProc: ChildProcess | null = null;

    function resolveSenseVoiceRuntime() {
      const repoRoot = process.cwd();
      const parentDir = path.dirname(repoRoot);
      const scriptPath = path.join(repoRoot, 'scripts', 'sensevoice-server.py');
      // Prefer pythonw.exe (GUI subsystem: zero Windows Terminal popup even with detached:true!).
      // sensevoice-server.py guards sys.stdout/stderr=None and sets use_colors=False so uvicorn never crashes.
      const pyCandidates = [
        process.env.TARS_ASR_PYTHON,
        path.join(repoRoot, '.venv', 'Scripts', 'pythonw.exe'),
        path.join(parentDir, 'voice-lab', 'tools', 'asr-venv', 'Scripts', 'pythonw.exe'),
        path.join(repoRoot, '.venv', 'Scripts', 'python.exe'),
        path.join(parentDir, 'voice-lab', 'tools', 'asr-venv', 'Scripts', 'python.exe'),
      ].filter((p): p is string => Boolean(p && existsSync(p)));
      const pythonBin = pyCandidates[0] || 'pythonw';
      const modelCandidates = [
        process.env.TARS_ASR_MODEL_DIR,
        path.join(parentDir, 'voice-lab', 'models', 'sensevoice-int8', 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17'),
        path.join(repoRoot, 'vivian', 'home', 'speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx'),
        path.join(repoRoot, 'user-data', 'models', 'sensevoice-onnx'),
      ].filter((p): p is string => Boolean(p && existsSync(p)));
      const vadCandidates = [
        process.env.TARS_ASR_VAD_MODEL,
        path.join(parentDir, 'voice-lab', 'models', 'sensevoice-int8', 'silero_vad.onnx'),
        path.join(repoRoot, 'vivian', 'home', 'speech-to-text', 'sensevoice', 'models', 'silero', 'silero_vad.onnx'),
        path.join(repoRoot, 'user-data', 'models', 'silero_vad.onnx'),
      ].filter((p): p is string => Boolean(p && existsSync(p)));
      const hotwordsPath = path.join(repoRoot, 'user-data', 'asr-hotwords.json');
      return {
        scriptPath: existsSync(scriptPath) ? scriptPath : null,
        pythonBin,
        modelDir: modelCandidates[0] || null,
        vadModel: vadCandidates[0] || null,
        hotwordsFile: existsSync(hotwordsPath) ? hotwordsPath : null,
      };
    }

    async function stopAsrSidecar(endpoint: string): Promise<{ stopped: boolean }> {
      let port = 6006;
      try { port = Number(new URL(endpoint).port) || 6006; } catch { /* default 6006 */ }
      if (ownedAsrProc && !ownedAsrProc.killed) {
        try { ownedAsrProc.kill(); } catch { /* already exited */ }
      }
      ownedAsrProc = null;
      const listenerPid = await findListenerPid(port).catch(() => null);
      if (listenerPid && listenerPid > 0 && listenerPid !== process.pid) {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(listenerPid), '/T', '/F'], { windowsHide: true, timeout: 4000 });
        } else {
          try { process.kill(listenerPid, 'SIGTERM'); } catch { /* exited */ }
        }
      }
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const probe = await probeHudEndpoint(endpoint);
        if (!probe.reachable) return { stopped: true };
        await new Promise((r) => setTimeout(r, 250));
      }
      return { stopped: !(await probeHudEndpoint(endpoint)).reachable };
    }

    async function syncSavedAudioToAsr(endpoint: string): Promise<boolean> {
      const cfg = hudBus.getConfig();
      const payload = {
        micDevice: cfg.micDevice,
        outputDevice: cfg.outputDevice,
        loopbackDevice: cfg.loopbackDevice,
        micListening: cfg.micListening,
        loopbackListening: cfg.loopbackListening,
        autoBargeIn: cfg.autoBargeIn,
        vadThreshold: cfg.vadThreshold,
      };
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 4000);
      try {
        const r = await fetch(`${endpoint}/control`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: ctl.signal,
        });
        return r.ok;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    }

    async function startAsrSidecar(endpoint: string): Promise<{ ok: boolean; running: boolean; alreadyRunning?: boolean; pid?: number | null; synced?: boolean; error?: string; detail?: string }> {
      const existing = await probeHudEndpoint(endpoint);
      if (existing.reachable) {
        const synced = await syncSavedAudioToAsr(endpoint);
        return { ok: true, running: true, alreadyRunning: true, pid: ownedAsrProc?.pid ?? null, synced };
      }
      const rt = resolveSenseVoiceRuntime();
      if (!rt.scriptPath) {
        return { ok: false, running: false, error: 'asr_script_missing', detail: '未找到 scripts/sensevoice-server.py' };
      }
      if (!rt.modelDir) {
        return { ok: false, running: false, error: 'asr_model_missing', detail: '未找到 SenseVoice 模型目录，可配置环境变量 TARS_ASR_MODEL_DIR' };
      }
      let host = '127.0.0.1';
      let port = '6006';
      try {
        const u = new URL(endpoint);
        host = u.hostname || '127.0.0.1';
        port = u.port || '6006';
      } catch { /* defaults */ }
      const args = [
        rt.scriptPath,
        '--model-dir', rt.modelDir,
        ...(rt.vadModel ? ['--vad-model', rt.vadModel] : []),
        ...(rt.hotwordsFile ? ['--hotwords-file', rt.hotwordsFile] : []),
        '--tars-origin', 'http://127.0.0.1:3210',
        '--host', host,
        '--port', port,
      ];
      const logDir = path.join(process.cwd(), 'logs');
      const logPath = path.join(logDir, 'sensevoice-asr.log');
      let logFd: number | null = null;
      try {
        mkdirSync(logDir, { recursive: true });
        logFd = openSync(logPath, 'w');
      } catch {
        logFd = null;
      }
      // On Windows, libuv ignores windowsHide when detached:true for console-subsystem python.exe
      // (causing Windows Terminal to pop up). Only detach GUI-subsystem pythonw.exe; keep python.exe
      // attached with windowsHide:true so CREATE_NO_WINDOW takes effect.
      const isGuiPy = process.platform !== 'win32' || /pythonw\.exe$/i.test(rt.pythonBin);
      const child = spawn(rt.pythonBin, args, {
        env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONUTF8: '1' },
        stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
        detached: isGuiPy,
        windowsHide: true,
      });
      if (logFd !== null) {
        try { closeSync(logFd); } catch { /* ignore */ }
      }
      let earlyExitCode: number | null = null;
      let spawnErrMsg = '';
      child.on('error', (err) => {
        spawnErrMsg = err instanceof Error ? err.message : String(err);
      });
      child.on('exit', (code) => {
        earlyExitCode = code ?? -1;
        if (ownedAsrProc === child) ownedAsrProc = null;
      });
      if (isGuiPy) child.unref();
      ownedAsrProc = child;

      const readTailLog = (): string => {
        try {
          if (!existsSync(logPath)) return '';
          return readFileSync(logPath, 'utf8').trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 220);
        } catch {
          return '';
        }
      };

      const deadline = Date.now() + 18_000;
      while (Date.now() < deadline) {
        if (spawnErrMsg) {
          return { ok: false, running: false, error: 'asr_spawn_failed', detail: `启动失败：${spawnErrMsg}` };
        }
        const probe = await probeHudEndpoint(endpoint);
        if (probe.reachable) {
          const synced = await syncSavedAudioToAsr(endpoint);
          return { ok: true, running: true, pid: child.pid ?? null, synced };
        }
        if (earlyExitCode !== null) {
          const tail = readTailLog();
          return {
            ok: false,
            running: false,
            error: 'asr_exited_early',
            detail: `SenseVoice 进程提前退出 (code=${earlyExitCode})${tail ? `：${tail}` : ''}`,
          };
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      const tail = readTailLog();
      return {
        ok: false,
        running: false,
        error: 'asr_start_timeout',
        detail: `SenseVoice 启动超时${tail ? `：${tail}` : '，请检查 logs/sensevoice-asr.log'}`,
      };
    }

    ctx.addRoute('POST', '/api/see/hud/asr-service', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-asr-service', 'asr-service'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const action = String(body?.action || '').trim().toLowerCase();
          const cfg = hudBus.getSnapshot().config;
          if (cfg.asrBackend === 'tinyasr-wasm') {
            if (action === 'stop') {
              return ctx.json(res, 200, { ok: true, action: 'stop', running: false, backend: 'tinyasr-wasm', tinyAsr: tinyAsr.getStatus() });
            }
            if (action === 'start' || action === 'restart') {
              try {
                await tinyAsr.warmup();
                return ctx.json(res, 200, { ok: true, action, running: true, backend: 'tinyasr-wasm', tinyAsr: tinyAsr.getStatus() });
              } catch (err) {
                return ctx.json(res, 500, { ok: false, error: 'tinyasr_warmup_failed', detail: err instanceof Error ? err.message : String(err) });
              }
            }
            return ctx.json(res, 400, { ok: false, error: 'invalid_action' });
          }
          const endpoint = cfg.asrEndpoint || 'http://127.0.0.1:6006';
          if (action === 'stop') {
            const r = await stopAsrSidecar(endpoint);
            return ctx.json(res, 200, { ok: true, action: 'stop', running: !r.stopped, endpoint });
          }
          if (action === 'start') {
            const r = await startAsrSidecar(endpoint);
            return ctx.json(res, r.ok ? 200 : 500, { ...r, action: 'start', endpoint });
          }
          if (action === 'restart') {
            await stopAsrSidecar(endpoint);
            const r = await startAsrSidecar(endpoint);
            return ctx.json(res, r.ok ? 200 : 500, { ...r, action: 'restart', endpoint });
          }
          return ctx.json(res, 400, { ok: false, error: 'invalid_action' });
        },
      });
    }, { readOnly: false, timeoutMs: 22_000, delegateTokenGate: true });

    ctx.addRoute('GET', '/api/see/hud/overlay/status', async (_req, res) => {
      const overlay = await getLiveHudOverlayStatus();
      ctx.json(res, 200, { ok: true, overlay });
    }, { readOnly: true, timeoutMs: 4000 });

    ctx.addRoute('POST', '/api/see/hud/overlay/reset-position', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-overlay-reset-pos', 'reset-position'],
        actionFrom: 'pathTail',
        handler: async () => {
          const posPath = path.join(process.cwd(), 'user-data', 'live-hud-pos.json');
          const ov = await getLiveHudOverlayStatus();
          if (ov.running) {
            mkdirSync(path.dirname(posPath), { recursive: true });
            writeFileSync(posPath, JSON.stringify({ reset: true, seq: Date.now() }), 'utf8');
          } else if (existsSync(posPath)) {
            rmSync(posPath, { force: true });
          }
          ctx.json(res, 200, { ok: true, running: ov.running });
        },
      });
    }, { readOnly: false, timeoutMs: 6000, delegateTokenGate: true });

    const syncDshHudPriority = (active: boolean): void => {
      void fetch('http://127.0.0.1:3220/api/vivian/hud-priority', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active }),
        signal: AbortSignal.timeout(1200),
      }).catch(() => { /* DSH offline or cloud-only mode */ });
    };

    ctx.addRoute('POST', '/api/see/hud/overlay/open', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-overlay-open', 'open'],
        actionFrom: 'pathTail',
        handler: async () => {
          const cfg = hudBus.getConfig();
          const selfOrigin = resolveHudSelfOrigin(req);
          const result = await startLiveHudOverlay({
            origin: selfOrigin,
            opacity: cfg.opacity,
            clickThrough: cfg.clickThrough,
            voice: cfg.ttsVoice,
            onExit: () => {
              hudBus.notifyOverlay({ running: false, pid: null });
              syncDshHudPriority(false);
              void persistCompanionRecap(selfOrigin, 'overlay_close');
            },
          });
          const overlay = await getLiveHudOverlayStatus();
          hudBus.notifyOverlay({ running: overlay.running, pid: overlay.pid });
          syncDshHudPriority(Boolean(overlay.running));
          ctx.json(res, result.ok ? 200 : 500, { ...result, overlay });
        },
      });
    }, { readOnly: false, timeoutMs: 10_000, delegateTokenGate: true });

    const persistCompanionRecap = async (
      selfOrigin: string,
      trigger: LiveHudRecapTrigger,
    ): Promise<{
      written: boolean;
      reason?: string;
      summary?: string;
      count?: number;
      saveWritten?: boolean;
      bridgeWritten?: boolean;
      bridgeSelfMemory?: boolean;
      partial?: boolean;
    }> => {
      const slotId = syncSlotIsolation();
      // HUD-05: Peek per destination so failures keep pending subtitles retryable and restarts never double-submit.
      const saveRecap = hudBus.peekPendingRecap('save', trigger);
      const bridgeRecap = hudBus.peekPendingRecap('bridge', trigger);
      if (!saveRecap && !bridgeRecap) return { written: false, reason: 'no_new_subtitles' };

      let saveWritten = false;
      if (saveRecap) {
        try {
          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), 4000);
          // HUD-04: Use valid owner_private scope required by scope-guard.ts.
          const r = await fetch(`${selfOrigin}/api/saves/remember`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              scope: 'owner_private',
              ...(slotId ? { slotId } : {}),
              content: saveRecap.summary,
              tags: ['companion', 'recap', saveRecap.mode],
              source: 'see-hud',
            }),
            signal: ctl.signal,
          });
          clearTimeout(timer);
          saveWritten = r.ok;
          if (saveWritten) hudBus.ackRecap('save', saveRecap.lastId);
        } catch {
          saveWritten = false;
        }
      }

      let bridgeWritten = false;
      let bridgeSelfMemory = false;
      if (bridgeRecap) {
        try {
          const br = await bridgeApi<{ ok?: boolean; selfMemorySaved?: boolean }>('/api/socialV2/working-memory', {
            method: 'POST',
            timeoutMs: 3000,
            body: {
              room: 'console:watch',
              kind: 'reflect',
              actor: '我',
              summary: bridgeRecap.shortLine,
              longNote: bridgeRecap.summary,
              visibility: 'owner_private',
              ...(slotId ? { slotId } : {}),
            },
          });
          bridgeWritten = br?.ok === true;
          bridgeSelfMemory = br?.selfMemorySaved === true;
          if (bridgeWritten) hudBus.ackRecap('bridge', bridgeRecap.lastId);
        } catch {
          bridgeWritten = false;
        }
      }

      saveHudSession();
      const anyWritten = saveWritten || bridgeWritten;
      const allAttemptedOk = (!saveRecap || saveWritten) && (!bridgeRecap || bridgeWritten);
      const partial = anyWritten && !allAttemptedOk;
      if (saveWritten && bridgeWritten) {
        hudBus.pushSubtitle({
          role: 'system',
          speaker: '系统',
          text: '已沉淀本轮陪伴复盘至私有存档与 QQ 私聊工作记忆。',
        });
      } else if (saveWritten && !bridgeWritten) {
        hudBus.pushSubtitle({
          role: 'system',
          speaker: '系统',
          text: '已沉淀至私有存档；QQ 桥暂不可用，可稍后重试补写。',
        });
      } else if (!saveWritten && bridgeWritten) {
        hudBus.pushSubtitle({
          role: 'system',
          speaker: '系统',
          text: '已写入 QQ 私聊工作记忆；私有存档写入失败，可稍后重试补写。',
        });
      }
      const chosen = saveRecap || bridgeRecap;
      return {
        written: anyWritten,
        ...(anyWritten ? {} : { reason: 'write_failed' }),
        summary: chosen?.summary,
        count: chosen?.count,
        saveWritten,
        bridgeWritten,
        bridgeSelfMemory,
        partial,
      };
    };

    ctx.addRoute('POST', '/api/see/hud/recap', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-recap', 'recap'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const trigRaw = typeof body?.trigger === 'string' ? body.trigger.trim() : 'manual';
          const trigger: LiveHudRecapTrigger =
            trigRaw === 'overlay_close' || trigRaw === 'watch_stop' || trigRaw === 'play_stop'
              ? trigRaw
              : 'manual';
          const recap = await persistCompanionRecap(resolveHudSelfOrigin(req), trigger);
          ctx.json(res, 200, { ok: true, ...recap });
        },
      });
    }, { readOnly: false, timeoutMs: 10_000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/see/hud/overlay/close', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-overlay-close', 'close'],
        actionFrom: 'pathTail',
        handler: async () => {
          const result = await stopLiveHudOverlay();
          syncDshHudPriority(false);
          const recap = await persistCompanionRecap(resolveHudSelfOrigin(req), 'overlay_close');
          const overlay = await getLiveHudOverlayStatus();
          hudBus.notifyOverlay({ running: overlay.running, pid: overlay.pid });
          ctx.json(res, result.ok ? 200 : 500, { ...result, recap, overlay });
        },
      });
    }, { readOnly: false, timeoutMs: 12_000, delegateTokenGate: true });

    const sseClients = activeSseClients;

    function readEnvFileKeys(filePath: string): Record<string, string> {
      const out: Record<string, string> = {};
      try {
        if (!existsSync(filePath)) return out;
        const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
        for (const raw of lines) {
          const line = raw.trim();
          if (!line || line.startsWith('#')) continue;
          const idx = line.indexOf('=');
          if (idx <= 0) continue;
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
          if (k && v) out[k] = v;
        }
      } catch {
        /* optional env file */
      }
      return out;
    }

    function readGlobalBrainSelection(): { provider: string; model: string; reasoningEffort: string; privateReasoningEffort: string; source?: string } | null {
      // 1. Prefer TARS Entity-First Hub SSOT (`runtime/state/hub-brain-config.json`)
      try {
        const hubCfgPath = path.join(process.cwd(), 'runtime', 'state', 'hub-brain-config.json');
        if (existsSync(hubCfgPath)) {
          const parsed = JSON.parse(readFileSync(hubCfgPath, 'utf8').replace(/^\uFEFF/, '')) as {
            source?: unknown;
            selection?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown; privateReasoningEffort?: unknown };
          };
          const sel = parsed?.selection;
          const provider = String(sel?.provider || '').trim();
          const model = String(sel?.model || '').trim();
          const reasoningEffort = String(sel?.reasoningEffort || 'medium').trim().toLowerCase();
          const privateReasoningEffort = String(sel?.privateReasoningEffort || 'high').trim().toLowerCase();
          if (provider || model) {
            return { provider, model, reasoningEffort, privateReasoningEffort, source: String(parsed?.source || 'hub') };
          }
        }
      } catch {
        /* fallback to legacy qq-bridge/config.json */
      }
      // 2. Legacy compatibility fallback
      try {
        const cfgPath = path.join(process.cwd(), 'qq-bridge', 'config.json');
        if (!existsSync(cfgPath)) return null;
        const parsed = JSON.parse(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '')) as {
          dsh?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown; privateReasoningEffort?: unknown };
        };
        const provider = String(parsed?.dsh?.provider || '').trim();
        const model = String(parsed?.dsh?.model || '').trim();
        const reasoningEffort = String(parsed?.dsh?.reasoningEffort || 'medium').trim().toLowerCase();
        const privateReasoningEffort = String(parsed?.dsh?.privateReasoningEffort || 'high').trim().toLowerCase();
        if (!provider && !model) return null;
        return { provider, model, reasoningEffort, privateReasoningEffort, source: 'legacy-bridge' };
      } catch {
        return null;
      }
    }

    function discoverOnlineMultimodalCandidates(_forVision = true): Array<{ base: string; model: string; apiKey: string; label: string; isCloud: boolean }> {
      const list: Array<{ base: string; model: string; apiKey: string; label: string; isCloud: boolean }> = [];
      const seen = new Set<string>();
      const pushCand = (base: string, model: string, apiKey: string, label: string, isCloud: boolean) => {
        const cleanBase = base.trim().replace(/\/+$/, '');
        const cleanModel = model.trim();
        if (!cleanBase || !cleanModel) return;
        const key = `${cleanBase}|${cleanModel}`;
        if (seen.has(key)) return;
        seen.add(key);
        list.push({ base: cleanBase, model: cleanModel, apiKey, label, isCloud });
      };

      const globalBrain = readGlobalBrainSelection();
      const credEnv = readEnvFileKeys(path.join(process.cwd(), 'vivian', 'bin', 'credentials.env'));
      const envOf = (k: string) => (process.env[k] || credEnv[k] || '').trim();
      const deepseekKey = envOf('DEEPSEEK_API_KEY');
      const geminiKey = envOf('GEMINI_API_KEY');
      const maruKey = envOf('MARU_CODE_API_KEY');
      const dsBase = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1';

      // 1. Single unified global multimodal brain (qq-bridge/config.json dsh.provider + dsh.model).
      //    Never silently switch between a vision model and a separate text-only model.
      if (globalBrain && globalBrain.provider && globalBrain.provider !== 'lmc') {
        const gp = globalBrain.provider.toLowerCase();
        const gm = globalBrain.model;
        if (gp.includes('deepseek') && deepseekKey && gm) {
          pushCand(dsBase, gm, deepseekKey, `全局 ${globalBrain.provider}/${gm}`, true);
        } else if ((gp.includes('google') || gp.includes('gemini')) && geminiKey && gm) {
          pushCand('https://generativelanguage.googleapis.com/v1beta/openai', gm, geminiKey, `全局 ${globalBrain.provider}/${gm}`, true);
        } else if (gp.includes('maru') && maruKey && gm) {
          pushCand('https://api.muteki.site/v1', gm, maruKey, `全局 ${globalBrain.provider}/${gm}`, true);
        }
      }

      // 2. TARS persisted OpenAI-compatible online brain (OSS Lite / standalone mode when no DSH global brain is set)
      if (list.length === 0) {
        try {
          const lite = readPersistedLiteRuntimeConfig();
          if (lite.baseUrl && lite.model) {
            pushCand(lite.baseUrl, lite.model, lite.apiKey || '', `online:${lite.model}`, true);
          }
        } catch {
          /* ignore */
        }
      }
      return list;
    }

    let liveSession: ReturnType<typeof createGeminiLiveSession> | null = null;
    let liveFrameTimer: ReturnType<typeof setInterval> | null = null;
    let liveFrameInflight = false;
    let livePendingSpeech = '';
    let liveSpokenAny = false;
    let liveStartSeq = 0;

    function getLiveStreamStatus(): GeminiLiveStatusSnapshot {
      if (liveSession) return liveSession.getStatus();
      return {
        state: 'stopped',
        running: false,
        model: process.env.TARS_HUD_GEMINI_LIVE_MODEL || 'gemini-live-1',
        interactionId: null,
        framesSent: 0,
        turnsSent: 0,
        lastFrameAt: null,
        lastActivityAt: null,
        lastError: null,
      };
    }

    function stopLiveStream(reason = 'manual'): GeminiLiveStatusSnapshot {
      liveStartSeq += 1;
      if (liveFrameTimer) {
        clearInterval(liveFrameTimer);
        liveFrameTimer = null;
      }
      liveFrameInflight = false;
      livePendingSpeech = '';
      liveSpokenAny = false;
      const oldSession = liveSession;
      liveSession = null;
      const st = oldSession ? oldSession.stop(reason) : getLiveStreamStatus();
      hudBus.notifyLiveStream(st as unknown as Record<string, unknown>);
      hudBus.setStatus('idle', '');
      return st;
    }

    activeLiveCleanup = () => {
      flushHudSessionSync();
      stopLiveStream('plugin_reload');
    };

    ctx.addRoute('POST', '/api/see/hud/live-stream', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-live-stream', 'live-stream'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          // R3: Always sync slot isolation BEFORE reading/mutating live stream state.
          syncSlotIsolation();
          const action = String(body?.action || 'status').trim().toLowerCase();
          if (action === 'status') {
            return ctx.json(res, 200, { ok: true, liveStream: getLiveStreamStatus() });
          }
          if (action === 'stop') {
            const st = stopLiveStream('manual');
            return ctx.json(res, 200, { ok: true, action: 'stop', liveStream: st });
          }
          if (action === 'start') {
            // R2: Strict local-only mode forbids starting Gemini Live cloud video stream.
            if (hudBus.getConfig().brainRouteMode === 'local-only') {
              return ctx.json(res, 403, {
                ok: false,
                action: 'start',
                error: 'local_only_blocks_cloud_live',
                detail: '当前为「仅本地」模式，已禁止启动 Gemini Live 云端实时流。',
                liveStream: getLiveStreamStatus(),
              });
            }
            if (liveSession) {
              const curSt = liveSession.getStatus();
              if (curSt.state === 'connecting') {
                return ctx.json(res, 409, { ok: false, action: 'start', error: 'live_stream_connecting', liveStream: curSt });
              }
              if (curSt.state === 'live') {
                return ctx.json(res, 200, { ok: true, action: 'start', alreadyRunning: true, liveStream: curSt });
              }
            }
            const credEnv = readEnvFileKeys(path.join(process.cwd(), 'vivian', 'bin', 'credentials.env'));
            const apiKey = (process.env.GEMINI_API_KEY || credEnv.GEMINI_API_KEY || '').trim();
            if (!apiKey) {
              return ctx.json(res, 400, {
                ok: false,
                error: 'missing_gemini_api_key',
                detail: '未配置 GEMINI_API_KEY（环境变量或 vivian/bin/credentials.env），无法建立 Gemini Live 实时流。',
              });
            }
            const persona = loadActivePersona();
            const mySeq = ++liveStartSeq;
            const liveSlot = activeHudSlotId;
            const sysInst = [
              persona.personaText
                ? `【你的身份与人设】\n${persona.personaText}`
                : `你是陪伴在用户桌面旁的 ${persona.name}。`,
              '你正在通过 1fps 实时视频流持续观看用户的 Windows 桌面。',
              '回复简短口语化（1-2 句，不用 Markdown 或星号），像坐在旁边一起看屏幕的朋友。',
              '当处于鼠标操控模式且用户让你点击/打开/按键/滚动时，调用 desktop_action 工具（打开桌面图标必须用 kind="dclick" 双击）。',
            ].join('\n');

            let sessionRef: ReturnType<typeof createGeminiLiveSession> | null = null;
            const isOwned = () =>
              Boolean(sessionRef) &&
              liveSession === sessionRef &&
              liveStartSeq === mySeq &&
              readCurrentSlotId() === liveSlot;

            const session = createGeminiLiveSession({
              apiKey,
              model: String(body?.model || process.env.TARS_HUD_GEMINI_LIVE_MODEL || 'gemini-live-1').trim(),
              systemInstruction: sysInst,
              language: 'zh-CN',
              thinkingLevel: 'low',
              idleTimeoutMs: 180_000,
              tools: [buildDesktopToolDeclaration()],
              onTranscriptDelta: (delta, source) => {
                if (!isOwned()) return;
                if (source !== 'model' || !delta) return;
                hudBus.setStatus('thinking', '流式回应中…');
                livePendingSpeech += delta;
                const split = extractCompletedSentences(livePendingSpeech, 6);
                livePendingSpeech = split.rest;
                const cfgNow = hudBus.getConfig();
                for (const sent of split.sentences) {
                  if (cfgNow.autoSpeakReplies !== false) {
                    hudBus.enqueueAssistantSpeech(sent, { speaker: persona.name });
                  } else {
                    hudBus.pushSubtitle({ role: 'assistant', speaker: persona.name, text: sent });
                  }
                  liveSpokenAny = true;
                }
              },
              onTurnComplete: (fullText) => {
                if (!isOwned()) return;
                const cfgNow = hudBus.getConfig();
                const tailClean = parseHudReplyAndActions(livePendingSpeech).cleanText;
                const toEmit = liveSpokenAny ? tailClean : parseHudReplyAndActions(fullText).cleanText;
                livePendingSpeech = '';
                liveSpokenAny = false;
                if (toEmit) {
                  if (cfgNow.autoSpeakReplies !== false) {
                    hudBus.enqueueAssistantSpeech(toEmit, { speaker: persona.name });
                  } else {
                    hudBus.pushSubtitle({ role: 'assistant', speaker: persona.name, text: toEmit });
                  }
                }
                saveHudSession();
                hudBus.setStatus('idle', '');
              },
              onInterrupted: () => {
                if (!isOwned()) return;
                livePendingSpeech = '';
                liveSpokenAny = false;
                hudBus.interrupt('live_barge_in');
              },
              onFunctionCall: async (call) => {
                if (!isOwned()) return;
                if (call.name !== 'desktop_action') {
                  session.sendFunctionResult(call.callId, call.name, { ok: false, error: 'unknown_tool' }, true);
                  return;
                }
                const cfgNow = hudBus.getConfig();
                if (cfgNow.mode !== 'control' || !isDesktopGateAllowed()) {
                  session.sendFunctionResult(
                    call.callId,
                    call.name,
                    { ok: false, error: 'control_mode_or_gate_disabled', hint: '当前为伴随只读模式或桌面动作闸未放行，仅可口头指引。' },
                    true,
                  );
                  return;
                }
                const a = call.args || {};
                const kind = String(a.kind || '').toLowerCase();
                const label = String(a.label || kind);
                hudBus.setStatus('acting', label);
                try {
                  let r: { ok?: boolean; error?: string; changed?: boolean } = { ok: false, error: 'unsupported_kind' };
                  if ((kind === 'click' || kind === 'dclick' || kind === 'rclick') && Number.isFinite(Number(a.x)) && Number.isFinite(Number(a.y))) {
                    const x = Math.max(0, Math.min(1, Number(a.x)));
                    const y = Math.max(0, Math.min(1, Number(a.y)));
                    hudBus.setReticle({ kind: kind === 'dclick' ? 'double_click' : 'click', x, y, label });
                    r = await performDesktopClick(x, y, {
                      button: kind === 'rclick' ? 'right' : 'left',
                      doubleClick: kind === 'dclick',
                      verify: true,
                    });
                  } else if (kind === 'key' && typeof a.key === 'string') {
                    r = await performDesktopKey(a.key, { verify: true });
                  } else if (kind === 'hotkey' && typeof a.combo === 'string') {
                    r = await performDesktopHotkey(a.combo, { verify: true });
                  } else if (kind === 'scroll') {
                    r = await performDesktopScroll(Number.isFinite(Number(a.delta)) ? Number(a.delta) : -480, { verify: true });
                  } else if (kind === 'type' && typeof a.text === 'string') {
                    r = await performDesktopType(a.text, { submit: a.submit === true, verify: true });
                  } else if (kind === 'drag' && Number.isFinite(Number(a.x)) && Number.isFinite(Number(a.y)) && Number.isFinite(Number(a.toX)) && Number.isFinite(Number(a.toY))) {
                    r = await performDesktopDrag(Number(a.x), Number(a.y), Number(a.toX), Number(a.toY), { verify: true });
                  } else if (kind === 'arc' && Number.isFinite(Number(a.cx)) && Number.isFinite(Number(a.cy))) {
                    r = await performDesktopArcDrag(
                      Number(a.cx),
                      Number(a.cy),
                      Number.isFinite(Number(a.radius)) ? Number(a.radius) : 0.08,
                      Number.isFinite(Number(a.startDeg)) ? Number(a.startDeg) : 0,
                      Number.isFinite(Number(a.sweepDeg)) ? Number(a.sweepDeg) : 90,
                      { verify: true },
                    );
                  }
                  if (!isOwned()) return;
                  hudBus.pushTrace({ step: 1, kind: 'action', summary: `Live ${kind}「${label}」 · ${r.ok ? '已执行' : (r.error || '失败')}`, ok: Boolean(r.ok) });
                  session.sendFunctionResult(call.callId, call.name, r, !r.ok);
                } catch (err) {
                  if (isOwned()) {
                    session.sendFunctionResult(call.callId, call.name, { ok: false, error: String((err as Error)?.message || err) }, true);
                  }
                } finally {
                  if (isOwned()) hudBus.setStatus('idle', '');
                }
              },
              onError: (errMsg) => {
                if (!isOwned()) return;
                hudBus.pushTrace({ step: 1, kind: 'brain', summary: `Gemini Live 流异常：${errMsg.slice(0, 80)}`, ok: false });
              },
              onStatusChange: (st) => {
                if (!isOwned()) return;
                hudBus.notifyLiveStream(st as unknown as Record<string, unknown>);
              },
            });
            sessionRef = session;
            liveSession = session;
            const started = await session.start();
            // R3: Re-verify ownership after async connect; stale start only cleans up ITSELF.
            if (!isOwned()) {
              session.stop('stale_start');
              const staleError = readCurrentSlotId() !== liveSlot
                ? 'slot_switched_during_start'
                : (hudBus.getConfig().brainRouteMode === 'local-only' ? 'local_only_blocks_cloud_live' : 'live_start_cancelled');
              return ctx.json(res, 409, {
                ok: false,
                action: 'start',
                stale: true,
                error: staleError,
                liveStream: getLiveStreamStatus(),
              });
            }
            if (!started.ok) {
              if (liveSession === session && liveStartSeq === mySeq) {
                liveSession = null;
              }
              return ctx.json(res, 502, { ok: false, action: 'start', error: started.error || 'live_start_failed', liveStream: started.status });
            }

            // Start continuous 1 FPS screen streaming pump bound strictly to (session, mySeq, liveSlot)
            let myTimer: ReturnType<typeof setInterval> | null = null;
            const clearMyTimer = () => {
              if (myTimer) {
                clearInterval(myTimer);
                if (liveFrameTimer === myTimer) liveFrameTimer = null;
                myTimer = null;
              }
            };
            const pumpOneFrame = async () => {
              if (liveSession !== session || liveStartSeq !== mySeq) {
                clearMyTimer();
                session.stop('superseded');
                return;
              }
              if (readCurrentSlotId() !== liveSlot) {
                clearMyTimer();
                stopLiveStream('slot_switch');
                return;
              }
              if (liveFrameInflight || session.getStatus().state !== 'live') return;
              liveFrameInflight = true;
              try {
                const cap = await captureScreenJpeg(640, 52, 'screen').catch(() => null);
                if (cap && cap.ok && cap.imageBase64 && isOwned() && session.getStatus().state === 'live') {
                  session.sendVideoFrame(cap.imageBase64);
                }
              } finally {
                if (liveSession === session && liveStartSeq === mySeq) {
                  liveFrameInflight = false;
                }
              }
            };
            if (!isOwned() || session.getStatus().state !== 'live') {
              clearMyTimer();
              if (liveSession === session && liveStartSeq === mySeq) {
                stopLiveStream('not_live_after_start');
              } else {
                session.stop('stale_start');
              }
              const staleError = readCurrentSlotId() !== liveSlot
                ? 'slot_switched_during_start'
                : (hudBus.getConfig().brainRouteMode === 'local-only' ? 'local_only_blocks_cloud_live' : 'live_start_cancelled');
              return ctx.json(res, 409, { ok: false, action: 'start', stale: true, error: staleError, liveStream: getLiveStreamStatus() });
            }
            void pumpOneFrame();
            myTimer = setInterval(() => { void pumpOneFrame(); }, 1000);
            if (typeof myTimer.unref === 'function') myTimer.unref();
            liveFrameTimer = myTimer;

            return ctx.json(res, 200, { ok: true, action: 'start', liveStream: session.getStatus() });
          }
          return ctx.json(res, 400, { ok: false, error: 'invalid_action' });
        },
      });
    }, { readOnly: false, timeoutMs: 20_000, delegateTokenGate: true });

    // Dedicated stop endpoint so cancelling an in-flight start is never blocked by the per-path inflight lock.
    ctx.addRoute('POST', '/api/see/hud/live-stream/stop', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['stop', 'hud-live-stream-stop', 'hud-live-stream'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          syncSlotIsolation();
          const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'manual';
          const st = stopLiveStream(reason);
          return ctx.json(res, 200, { ok: true, action: 'stop', liveStream: st });
        },
      });
    }, { readOnly: false, timeoutMs: 8000, delegateTokenGate: true });

    ctx.addRoute('GET', '/api/see/hud/stream', async (req, res) => {
      syncSlotIsolation();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      sseClients.add(res);
      const sendEvent = (name: string, payload: unknown) => {
        try { res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`); } catch { /* client closed */ }
      };
      sendEvent('init', hudBus.getSnapshot());
      const unsub = hudBus.subscribe((ev: LiveHudEvent) => sendEvent(ev.type, ev));
      const heartbeat = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* closed */ }
      }, 15_000);
      req.on('close', () => { clearInterval(heartbeat); unsub(); sseClients.delete(res); });
    }, { readOnly: true, timeoutMs: 0 });

    ctx.addRoute('POST', '/api/see/hud/config', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-config', 'config'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const updated = hudBus.updateConfig(body || {});
          if (!updated.ok) return ctx.json(res, 400, { ok: false, error: updated.error, field: updated.field });
          let liveStoppedForLocalOnly = false;
          if (updated.config.brainRouteMode === 'local-only' && liveSession && liveSession.getStatus().running) {
            stopLiveStream('local_only_enforced');
            liveStoppedForLocalOnly = true;
            hudBus.pushTrace({ step: 1, kind: 'loop', summary: '已切至「仅本地」，自动停止 Gemini Live 云端实时流', ok: true });
          }
          const persisted = saveHudConfig(updated.config);
          const activeBrain = await computePlannedActiveBrain(updated.config);
          ctx.json(res, 200, {
            ok: true,
            config: updated.config,
            persisted,
            activeBrain,
            liveStream: getLiveStreamStatus(),
            ...(liveStoppedForLocalOnly ? { liveStoppedForLocalOnly: true } : {}),
          });
        },
      });
    }, { readOnly: false, timeoutMs: 8000, delegateTokenGate: true });

    const isDesktopGateAllowed = (): boolean => {
      try {
        const cfgPath = path.join(hudRepoRoot, 'qq-bridge', 'config.json');
        if (!existsSync(cfgPath)) return true;
        const raw = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
          socialV2?: { actionGate?: { enabled?: boolean; lockAll?: boolean; allowDesktop?: boolean } };
        };
        const gate = raw?.socialV2?.actionGate;
        if (!gate || gate.enabled === false) return true;
        if (gate.lockAll === true) return false;
        return gate.allowDesktop === true;
      } catch {
        return false;
      }
    };

    ctx.addRoute('POST', '/api/see/hud/mode', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-mode', 'mode'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          if (body?.mode === 'control' && !isDesktopGateAllowed()) {
            return ctx.json(res, 403, {
              ok: false,
              error: 'desktop_gate_blocked',
              message: '通用动作闸（allowDesktop）当前已关闭，无法切换到鼠标操控模式。',
            });
          }
          const next = hudBus.setMode(body?.mode);
          if (!next.ok) return ctx.json(res, 400, { ok: false, error: next.error });
          if (next.mode !== 'control') cleanupHudActiveExecution();
          const persisted = saveHudConfig(next.config);
          ctx.json(res, 200, { ok: true, mode: next.mode, config: next.config, persisted });
        },
      });
    }, { readOnly: false, timeoutMs: 6000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/see/hud/interrupt', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-interrupt', 'interrupt'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const reason = typeof body?.reason === 'string' ? body.reason : 'hud_barge_in';
          const result = hudBus.interrupt(reason);
          lastInterruptTs = Date.now();
          cancelDshHudSession();
          cleanupHudActiveExecution();
          let estopTriggered = false;
          if (lumine.getStatus().effectiveActive) {
            estopTriggered = true;
            void lumine.emergencyStop(reason);
          }
          ctx.json(res, 200, { ...result, estopTriggered });
        },
      });
    }, { readOnly: false, timeoutMs: 6000, delegateTokenGate: true });

    // One-click explicit "Stop All" across every autonomous subsystem with independent receipts.
    // Execute local stops FIRST so slow/unreachable external DSH never delays emergency halt.
    ctx.addRoute('POST', '/api/see/hud/stop-all', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['stop-all', 'hud-stop-all', 'hud-interrupt', 'interrupt'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const reason = typeof body?.reason === 'string' ? body.reason : 'user_stop_all';
          const receipts: Record<string, { ok: boolean; detail?: string }> = {};
          try {
            hudBus.interrupt(reason);
            lastInterruptTs = Date.now();
            cleanupHudActiveExecution();
            receipts.turnInterrupted = { ok: true };
          } catch (e) {
            receipts.turnInterrupted = { ok: false, detail: String((e as Error)?.message || e) };
          }
          try {
            const ls = stopLiveStream(reason);
            receipts.liveStreamStopped = { ok: !ls.running, detail: ls.state };
          } catch (e) {
            receipts.liveStreamStopped = { ok: false, detail: String((e as Error)?.message || e) };
          }
          try {
            if (lumine.getStatus().effectiveActive) {
              const er = await lumine.emergencyStop(reason);
              receipts.lumineEstop = { ok: er.ok !== false };
            } else {
              receipts.lumineEstop = { ok: true, detail: 'not_active' };
            }
          } catch (e) {
            receipts.lumineEstop = { ok: false, detail: String((e as Error)?.message || e) };
          }
          try {
            const rk = await releaseAllDesktopHeldKeys();
            receipts.heldKeysReleased = { ok: Boolean(rk.ok), detail: `released=${rk.released ?? 0}` };
          } catch (e) {
            receipts.heldKeysReleased = { ok: false, detail: String((e as Error)?.message || e) };
          }
          try {
            const dshRes = await fetch('http://127.0.0.1:3220/api/vivian/hud-cancel', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: '{}',
              signal: AbortSignal.timeout(3000),
            });
            receipts.dshCancelled = { ok: dshRes.ok, detail: dshRes.ok ? 'ok' : `http_${dshRes.status}` };
          } catch {
            receipts.dshCancelled = { ok: false, detail: 'unreachable' };
          }
          const allOk = Object.values(receipts).every((r) => r.ok);
          hudBus.pushTrace({
            step: 1,
            kind: 'loop',
            summary: allOk ? '一键停止全部：各子系统已确认停止' : '一键停止全部：部分子系统未确认',
            ok: allOk,
          });
          ctx.json(res, 200, { ok: allOk, partial: !allOk, receipts, liveStream: getLiveStreamStatus() });
        },
      });
    }, { readOnly: false, timeoutMs: 12_000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/see/hud/reticle', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['reticle', 'hud-mode'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const r = hudBus.setReticle(body || {});
          if (!r.ok) return ctx.json(res, r.blocked ? 403 : 400, { ok: false, blocked: r.blocked, error: r.reason });
          ctx.json(res, 200, r);
        },
      });
    }, { readOnly: false, timeoutMs: 6000, delegateTokenGate: true });

    ctx.addRoute('GET', '/api/see/uia', async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const maxNodes = Number(url.searchParams.get('max') || 40);
      const data = await getForegroundUiaTree(maxNodes);
      ctx.json(res, data.ok ? 200 : 503, data);
    }, { readOnly: true, timeoutMs: 8000 });

    ctx.addRoute('POST', '/api/see/hud/speaking', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-speaking', 'speaking', 'hud-audio-devices'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const speaking = Boolean(body?.speaking);
          const cfg = hudBus.getConfig();
          let synced = false;
          if (cfg.asrBackend === 'sherpa-onnx-sensevoice' && cfg.asrEndpoint) {
            try {
              const r = await fetch(`${cfg.asrEndpoint}/control`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ speaking, echoDucking: cfg.echoDucking !== false }),
              });
              synced = r.ok;
            } catch {
              synced = false;
            }
          }
          ctx.json(res, 200, { ok: true, speaking, synced });
        },
      });
    }, { readOnly: false, timeoutMs: 4000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/see/hud/say', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-say', 'say'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const text = typeof body?.text === 'string' ? body.text.trim() : '';
          if (!text) return ctx.json(res, 400, { ok: false, error: 'text_empty' });
          if (text.length > 400) return ctx.json(res, 400, { ok: false, error: 'text_too_long' });
          const speaker = typeof body?.speaker === 'string' && body.speaker.trim()
            ? body.speaker.trim().slice(0, 32)
            : 'Assistant';
          const speak = body?.speak !== false;
          const cfg = hudBus.getConfig();
          if (speak && cfg.ttsEnabled !== false) {
            dshHudSpokeThisTurn = true;
            const pushed = hudBus.enqueueAssistantSpeech(text, { speaker });
            saveHudSession();
            return ctx.json(res, 200, {
              ok: true,
              spoke: true,
              subtitle: pushed.subtitle,
              speechChunks: pushed.chunks,
              generation: pushed.generation,
            });
          }
          const subtitle = hudBus.pushSubtitle({ role: 'assistant', speaker, text });
          saveHudSession();
          ctx.json(res, 200, {
            ok: true,
            spoke: false,
            subtitle,
            speechChunks: [],
            generation: hudBus.getSnapshot().generation,
          });
        },
      });
    }, { readOnly: false, timeoutMs: 6000, delegateTokenGate: true });

    let activeTurnInflight = false;
    const pendingSupplements: string[] = [];
    const hudTaskMemory = createHudTaskMemory();
    let lastToolObs: Awaited<ReturnType<typeof observeDesktop>> | null = null;
    const hudFrames = createHudFrameRegistry(16);
    let dshHudSpokeThisTurn = false;
    let hudObserveCountSinceCompact = 0;
    let aotCompactTimer: ReturnType<typeof setTimeout> | null = null;
    let lastUsedBrain: { lane: string; model: string; label: string; withVision: boolean; ts: number } | null = null;
    const resetHudTaskMemory = (): void => {
      Object.assign(hudTaskMemory, createHudTaskMemory());
      lastToolObs = null;
      hudFrames.clear();
      hudObserveCountSinceCompact = 0;
    };
    let lastInterruptTs = 0;
    const cancelDshHudSession = (): void => {
      void fetch('http://127.0.0.1:3220/api/vivian/hud-cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(4000),
      }).catch(() => {});
    };
    const cleanupHudActiveExecution = (): void => {
      stopFramePipeline();
      clearPrefetchedObserve();
      pendingSupplements.length = 0;
      if (aotCompactTimer) {
        clearTimeout(aotCompactTimer);
        aotCompactTimer = null;
      }
      void releaseAllDesktopHeldKeys().catch(() => {});
    };
    let lastHudCompactCallAt = 0;
    const scheduleIdleAotCompact = (urgent = false): void => {
      if (hudObserveCountSinceCompact < 3) return;
      if (aotCompactTimer) clearTimeout(aotCompactTimer);
      const delayMs = urgent || hudObserveCountSinceCompact >= 8 ? 300 : 900;
      aotCompactTimer = setTimeout(() => {
        aotCompactTimer = null;
        if (hudObserveCountSinceCompact < 3) return;
        if (Date.now() - lastHudCompactCallAt < 4000) return;
        lastHudCompactCallAt = Date.now();
        const countSnapshot = hudObserveCountSinceCompact;
        void fetch('http://127.0.0.1:3220/api/vivian/hud-compact', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(12_000),
        })
          .then(async (r) => {
            if (r.ok) {
              const j = (await r.json().catch(() => ({}))) as { skipped?: string; method?: string; offloadedImages?: number };
              if (!j.skipped) {
                hudObserveCountSinceCompact = 0;
                const extra = j.offloadedImages ? `，卸载旧图 ${j.offloadedImages} 张` : '';
                hudBus.pushTrace({ step: 1, kind: 'loop', summary: `DSH 流式压缩完成（${countSnapshot} 帧后${extra}）`, ok: true });
              }
            }
          })
          .catch(() => {});
      }, delayMs);
      aotCompactTimer.unref?.();
    };

    ctx.addRoute('POST', '/api/see/hud/tool-observe', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['tool-observe', 'hud-tool-observe', 'hud-utterance', 'utterance'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const cfg = hudBus.getConfig();
          const scopeRaw = typeof body?.scope === 'string' ? body.scope.trim() : 'active';
          const scope: 'active' | 'window' | 'screen' | 'full' =
            scopeRaw === 'window' || scopeRaw === 'screen' || scopeRaw === 'full' ? scopeRaw : 'active';
          const windowHint = typeof body?.windowHint === 'string' ? body.windowHint.trim() : '';
          hudBus.setStatus('observing', '看屏中…');
          const lastPtr = [...recentActions]
            .reverse()
            .find((a) => (a.kind === 'click' || a.kind === 'dclick' || a.kind === 'rclick' || a.kind === 'mark' || a.kind === 'arc') && Date.now() - a.ts < 5 * 60 * 1000) || null;
          const regRaw = body?.region as { x?: unknown; y?: unknown; w?: unknown; h?: unknown } | undefined;
          const region =
            regRaw && Number.isFinite(Number(regRaw.x)) && Number.isFinite(Number(regRaw.y)) &&
            Number.isFinite(Number(regRaw.w)) && Number.isFinite(Number(regRaw.h))
              ? { x: Number(regRaw.x), y: Number(regRaw.y), w: Number(regRaw.w), h: Number(regRaw.h) }
              : null;
          const prefetchedObs = !region
            ? (consumePrefetchedObserve({ scope, windowHint: windowHint || undefined, maxAgeMs: 1400 })
              ?? (!windowHint ? getLatestPipelineFrame({ scope, maxAgeMs: 650 }) : null))
            : null;
          startFramePipeline({ scope, intervalMs: 260, idleStopMs: 25_000 });
          hudObserveCountSinceCompact += 1;
          const obs = prefetchedObs ?? await observeDesktop({
            maxWidth: region ? 1600 : 1280,
            quality: region ? 88 : 80,
            scope,
            windowHint: windowHint || undefined,
            maxMarks: 42,
            lastClick: lastPtr ? { x: lastPtr.localX, y: lastPtr.localY, vsX: lastPtr.vsX, vsY: lastPtr.vsY } : null,
            region,
          }).catch(() => null);
          if (!obs || !obs.ok) {
            return ctx.json(res, 502, { ok: false, error: obs?.error || 'observe_failed' });
          }
          // Keep lastToolObs anchored to the FULL window/screen rect (never let a region zoom hijack tool-act coordinates)
          const isZoom = Boolean(region || obs.isRegionZoom);
          const fullRect = obs.fullRect || (isZoom ? (lastToolObs?.rect || obs.rect) : obs.rect);
          if (isZoom) {
            lastToolObs = {
              ...obs,
              rect: fullRect,
              fullRect,
              isRegionZoom: false,
              marks: (lastToolObs?.window?.hwnd && obs.window?.hwnd && lastToolObs.window.hwnd === obs.window.hwnd)
                ? (lastToolObs.marks || obs.marks)
                : obs.marks,
              imageBase64: undefined,
            };
          } else {
            lastToolObs = { ...obs, rect: obs.rect, fullRect: obs.rect, imageBase64: undefined };
          }
          const regFrame = (obs.rect && obs.vs && obs.vs.width > 0 && obs.vs.height > 0)
            ? hudFrames.register({
                scope: obs.scope || scope,
                rect: obs.rect,
                fullRect: fullRect || obs.rect,
                vs: obs.vs,
                width: obs.width || obs.rect.width,
                height: obs.height || obs.rect.height,
                hwnd: obs.window?.hwnd ?? null,
                windowTitle: obs.window?.title || '',
                isRegionZoom: isZoom,
              })
            : null;
          if (obs.imageBase64) recordFrame(obs.imageBase64, windowHint);
          if (hudObserveCountSinceCompact >= 8) scheduleIdleAotCompact(true);
          const winShort = String(obs.window?.title || '').slice(0, 32);
          const actTel = getDesktopActTelemetry();
          const behaviorHint = formatElapsedBehaviorHint(actTel.elapsedSinceLastActionMs, actTel.heldKeys, actTel.lastActionSummary);
          hudBus.pushTrace({
            step: 1,
            kind: 'observe',
            summary: `DSH看屏(${obs.scope}${isZoom ? '·局部放大' : ''}${prefetchedObs ? '·预取' : ''}) · ${obs.markCount ?? 0}个编号框 · ${winShort || '无窗口标题'}`,
            ok: true,
          });
          const supp = pendingSupplements.splice(0, pendingSupplements.length);
          ctx.json(res, 200, {
            ok: true,
            frameId: regFrame?.frameId || null,
            mode: cfg.mode,
            desktopGateAllowed: isDesktopGateAllowed(),
            scope: obs.scope,
            width: obs.width,
            height: obs.height,
            rect: obs.rect,
            fullRect,
            isRegionZoom: isZoom,
            region: region || null,
            vs: obs.vs,
            window: obs.window,
            marks: obs.marks,
            mime: obs.mime || 'image/jpeg',
            imageBase64: obs.imageBase64,
            prefetched: Boolean(prefetchedObs),
            elapsedSinceLastActionMs: actTel.elapsedSinceLastActionMs,
            heldKeys: actTel.heldKeys,
            behaviorHint,
            pendingSupplements: supp,
          });
        },
      });
    }, { readOnly: false, timeoutMs: 15_000, delegateTokenGate: true });

    const shouldRestoreCursor = (): boolean => hudBus.getConfig().cursorMode !== 'user';
    const setCursorModeFromAgent = (rawMode: unknown): { ok: boolean; mode?: 'ai' | 'user'; error?: string } => {
      const m = String(rawMode || '').trim().toLowerCase();
      if (m !== 'ai' && m !== 'user') return { ok: false, error: 'invalid_cursor_mode' };
      const r = hudBus.updateConfig({ cursorMode: m });
      if (!r.ok) return { ok: false, error: r.error };
      saveHudConfig(r.config);
      return { ok: true, mode: m };
    };

    ctx.addRoute('POST', '/api/see/hud/tool-act', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['tool-act', 'hud-tool-act', 'hud-mode', 'mode'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const cfg = hudBus.getConfig();
          if (cfg.mode !== 'control') {
            return ctx.json(res, 403, { ok: false, error: 'not_in_control_mode', mode: cfg.mode });
          }
          if (!isDesktopGateAllowed()) {
            return ctx.json(res, 403, { ok: false, error: 'desktop_gate_blocked' });
          }
          const compactStr = typeof body?.compact === 'string' ? body.compact.trim() : '';
          const compactUsed = (!Array.isArray(body?.actions) || body.actions.length === 0) && compactStr.length > 0;
          let rawActs: Array<Record<string, unknown>> = [];
          if (Array.isArray(body?.actions) && body.actions.length > 0) {
            rawActs = body.actions.slice(0, 6);
          } else if (compactStr) {
            const compactParsed = parseCompactActionBatchDetailed(compactStr, 6);
            if (compactParsed.errors.length > 0 || compactParsed.truncatedCount > 0) {
              return ctx.json(res, 400, {
                ok: false,
                error: 'compact_batch_invalid',
                errors: compactParsed.errors,
                truncatedCount: compactParsed.truncatedCount,
                maxActions: 6,
                totalTokens: compactParsed.totalTokens,
                mixedSyntax: compactParsed.mixedSyntax,
              });
            }
            rawActs = compactParsed.actions;
          }
          if (rawActs.length === 0) {
            return ctx.json(res, 400, { ok: false, error: 'actions_empty' });
          }
          if (Date.now() - lastInterruptTs < 3000) {
            return ctx.json(res, 409, { ok: false, error: 'interrupted_by_user', hint: '用户刚刚喊停，请立刻停止鼠标操作并汇报当前状态。' });
          }
          const genAtStart = hudBus.getSnapshot().generation;
          const reqFrameId = typeof body?.frameId === 'string' && body.frameId.trim() ? body.frameId.trim() : '';
          const coordSpaceRaw = typeof body?.coordSpace === 'string' ? body.coordSpace.trim().toLowerCase() : 'norm';
          const coordSpace: HudCoordSpace =
            coordSpaceRaw === 'per1000' || coordSpaceRaw === 'px' ? coordSpaceRaw : 'norm';
          let boundFrame = reqFrameId ? hudFrames.get(reqFrameId) : hudFrames.latest();
          if (reqFrameId && !boundFrame) {
            return ctx.json(res, 409, { ok: false, error: 'frame_expired_observe_again', frameId: reqFrameId, hint: '所引用的截图 frameId 已过期，请重新调用 hud_observe。' });
          }
          let capRect: ScreenRect | null = (boundFrame ? boundFrame.fullRect : lastToolObs?.rect) || null;
          let capVs: ScreenRect | null = (boundFrame ? boundFrame.vs : lastToolObs?.vs) || null;
          let focusHwnd = (boundFrame ? boundFrame.hwnd : lastToolObs?.window?.hwnd) || null;
          let refW = boundFrame?.width || lastToolObs?.width || capRect?.width || 1;
          let refH = boundFrame?.height || lastToolObs?.height || capRect?.height || 1;
          const normX = (v: unknown): number | null => normalizeHudCoord(v, coordSpace, refW);
          const normY = (v: unknown): number | null => normalizeHudCoord(v, coordSpace, refH);
          const firstFocusAct = rawActs.some((a) => String((a as Record<string, unknown>)?.kind || '').trim().toLowerCase() === 'focus_window');
          const needsCoords = rawActs.some((a) => {
            const k = String((a as Record<string, unknown>)?.kind || '').trim().toLowerCase();
            return k === 'click' || k === 'dclick' || k === 'rclick' || k === 'move' || k === 'drag' || k === 'arc' || k === 'mark';
          });
          if (needsCoords && !firstFocusAct && (!capRect || !capVs || capVs.width <= 0 || capVs.height <= 0)) {
            return ctx.json(res, 409, { ok: false, error: 'observe_required_before_act', hint: '请先调用 tool-observe 看屏后再执行鼠标操作，避免多屏坐标失准。' });
          }
          const results: Array<Record<string, unknown>> = [];
          let aborted = false;
          let focusMismatch: Record<string, unknown> | null = null;

          for (let i = 0; i < rawActs.length; i++) {
            if (hudBus.getSnapshot().generation !== genAtStart || hudBus.getConfig().mode !== 'control' || !isDesktopGateAllowed()) {
              aborted = true;
              break;
            }
            const act = rawActs[i] as Record<string, unknown>;
            const kind = String(act?.kind || '').trim().toLowerCase();
            const label = String(act?.label || kind).slice(0, 32);
            const doVerify = i === rawActs.length - 1;
            if (kind === 'wait') {
              const ms = Math.max(80, Math.min(2500, Math.round(Number(act.ms) || 400)));
              hudBus.setStatus('acting', label || `等待 ${ms}ms`);
              await new Promise((r) => setTimeout(r, ms));
              results.push({ kind: 'wait', ms, ok: true });
              continue;
            }
            if (kind === 'release_all') {
              const dr = await releaseAllDesktopHeldKeys();
              results.push({ kind: 'release_all', ok: Boolean(dr.ok), released: dr.released ?? 0, error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH释放全部按键(${dr.released ?? 0})`, ok: Boolean(dr.ok) });
              continue;
            }
            if (kind === 'focus_window' && typeof act.windowHint === 'string') {
              const dr = await performDesktopFocusWindow(act.windowHint);
              if (dr.ok && dr.hwnd && dr.rect && dr.vs && dr.vs.width > 0 && dr.vs.height > 0) {
                focusHwnd = dr.hwnd;
                capRect = dr.rect;
                capVs = dr.vs;
                refW = dr.rect.width;
                refH = dr.rect.height;
                boundFrame = hudFrames.register({
                  scope: 'window',
                  rect: dr.rect,
                  fullRect: dr.rect,
                  vs: dr.vs,
                  width: dr.rect.width,
                  height: dr.rect.height,
                  hwnd: dr.hwnd,
                  windowTitle: dr.title || act.windowHint,
                });
                lastToolObs = {
                  ...(lastToolObs || { ok: true, scope: 'window' }),
                  scope: 'window',
                  rect: dr.rect,
                  fullRect: dr.rect,
                  vs: dr.vs,
                  window: {
                    title: dr.title || act.windowHint,
                    className: lastToolObs?.window?.className || '',
                    processId: lastToolObs?.window?.processId || 0,
                    hwnd: dr.hwnd,
                    rect: dr.rect,
                  },
                  imageBase64: undefined,
                };
              }
              results.push({ kind: 'focus_window', windowHint: act.windowHint, ok: Boolean(dr.ok), hwnd: dr.hwnd, title: dr.title, rect: dr.rect, elapsedMs: dr.elapsedMs, error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH切窗口「${act.windowHint}」`, ok: Boolean(dr.ok) });
              continue;
            }
            if (kind === 'cursor_mode') {
              const cm = setCursorModeFromAgent(act.mode);
              results.push({ kind: 'cursor_mode', mode: cm.mode, ok: cm.ok, error: cm.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: cm.ok ? `切换鼠标模式 → ${cm.mode === 'user' ? '你的鼠标(真实指针)' : '她的鼠标(虚拟准星)'}` : '切换鼠标模式失败', ok: cm.ok });
              continue;
            }
            if (kind === 'click_text' && typeof act.text === 'string') {
              hudBus.setStatus('acting', `OCR点击「${act.text.slice(0, 16)}」`);
              const dr = await performDesktopClickText(act.text, { verify: doVerify, focusHwnd, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
              results.push({ kind: 'click_text', text: act.text, matchedText: dr.matchedText, ok: Boolean(dr.ok), x: dr.x, y: dr.y, changed: dr.changed, diffRatio: dr.diffRatio, error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH OCR点击「${dr.matchedText || act.text}」`, ok: Boolean(dr.ok) });
              if (!doVerify) await new Promise((r) => setTimeout(r, 60));
              continue;
            }
            if (kind === 'key_down' && typeof act.key === 'string') {
              const dr = await performDesktopKeyDown(act.key, { focusHwnd });
              results.push({ kind: 'key_down', key: act.key, ok: Boolean(dr.ok), error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH按下 ${act.key}`, ok: Boolean(dr.ok) });
              continue;
            }
            if (kind === 'key_up' && typeof act.key === 'string') {
              const dr = await performDesktopKeyUp(act.key, { focusHwnd });
              results.push({ kind: 'key_up', key: act.key, ok: Boolean(dr.ok), error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH松开 ${act.key}`, ok: Boolean(dr.ok) });
              continue;
            }
            if (kind === 'key' && typeof act.key === 'string') {
              hudBus.setStatus('acting', `按键 ${act.key}`);
              const dr = await performDesktopKey(act.key, { verify: doVerify, focusHwnd, screenRect: capRect });
              results.push({ kind: 'key', key: act.key, ok: Boolean(dr.ok), changed: dr.changed, diffRatio: dr.diffRatio, error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH按键 ${act.key} (${label})`, ok: Boolean(dr.ok) });
            } else if (kind === 'hold_key' && typeof act.key === 'string') {
              const holdMs = Math.max(50, Math.min(2500, Math.round(Number(act.ms) || 400)));
              hudBus.setStatus('acting', `长按 ${act.key} ${holdMs}ms`);
              const dr = await performDesktopHoldKey(act.key, holdMs, { verify: doVerify, focusHwnd, screenRect: capRect });
              results.push({ kind: 'hold_key', key: act.key, ms: holdMs, ok: Boolean(dr.ok), changed: dr.changed, diffRatio: dr.diffRatio, error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH长按 ${act.key} (${holdMs}ms)`, ok: Boolean(dr.ok) });
            } else if (kind === 'move' && normX(act.x) !== null && normY(act.y) !== null) {
              const nx = normX(act.x)!;
              const ny = normY(act.y)!;
              const m = mapLocalToVirtualScreen(nx, ny, capRect, capVs);
              hudBus.setStatus('acting', label || '悬停');
              hudBus.setReticle({ kind: 'circle', x: m.vsX, y: m.vsY, label: label || '悬停' });
              const dr = await performDesktopMove(m.vsX, m.vsY, { verify: doVerify, focusHwnd, screenRect: capRect });
              results.push({ kind: 'move', x: nx, y: ny, ok: Boolean(dr.ok), changed: dr.changed, error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH悬停 (${nx.toFixed(2)},${ny.toFixed(2)})`, ok: Boolean(dr.ok) });
            } else if (kind === 'hotkey' && typeof act.combo === 'string') {
              hudBus.setStatus('acting', `组合键 ${act.combo}`);
              const dr = await performDesktopHotkey(act.combo, { verify: doVerify, focusHwnd, screenRect: capRect });
              results.push({ kind: 'hotkey', combo: act.combo, ok: Boolean(dr.ok), changed: dr.changed, diffRatio: dr.diffRatio, error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH组合键 ${act.combo}`, ok: Boolean(dr.ok) });
            } else if (kind === 'type' && typeof act.text === 'string') {
              hudBus.setStatus('acting', label || '输入文本');
              const dr = await performDesktopType(act.text, { submit: act.submit === true, verify: doVerify, focusHwnd, screenRect: capRect });
              results.push({ kind: 'type', length: act.text.length, ok: Boolean(dr.ok), changed: dr.changed, error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH输入(${act.text.length}字)`, ok: Boolean(dr.ok) });
            } else if (kind === 'scroll') {
              const delta = Number.isFinite(Number(act.delta)) ? Number(act.delta) : -480;
              const cm = mapLocalToVirtualScreen(0.5, 0.5, capRect, capVs);
              const dr = await performDesktopScroll(delta, { x: cm.vsX, y: cm.vsY, verify: doVerify, focusHwnd, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
              results.push({ kind: 'scroll', delta, ok: Boolean(dr.ok), changed: dr.changed, error: dr.error });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH滚动 ${delta}`, ok: Boolean(dr.ok) });
            } else if (kind === 'arc' && normX(act.cx) !== null && normY(act.cy) !== null) {
              const cx = normX(act.cx)!;
              const cy = normY(act.cy)!;
              const rad = Number.isFinite(Number(act.radius)) ? Number(act.radius) : 0.06;
              const startD = Number.isFinite(Number(act.startDeg)) ? Number(act.startDeg) : 0;
              const sweepD = Number.isFinite(Number(act.sweepDeg)) ? Number(act.sweepDeg) : 90;
              const m = mapLocalToVirtualScreen(cx, cy, capRect, capVs);
              hudBus.setStatus('acting', label || `旋转 ${sweepD}°`);
              hudBus.setReticle({ kind: 'circle', x: m.vsX, y: m.vsY, label: label || `旋转 ${sweepD}°` });
              await new Promise((r) => setTimeout(r, 55));
              const dr = await performDesktopArcDrag(m.vsX, m.vsY, rad, startD, sweepD, { verify: doVerify, focusHwnd, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
              recordAction({ kind: 'arc', label, localX: cx, localY: cy, vsX: m.vsX, vsY: m.vsY, ok: Boolean(dr.ok), changed: dr.changed, ts: Date.now() });
              results.push({ kind: 'arc', cx, cy, radius: rad, startDeg: startD, sweepDeg: sweepD, ok: Boolean(dr.ok), changed: dr.changed, diffRatio: dr.diffRatio, error: dr.error, foregroundTitle: dr.foregroundTitle });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH圆弧 (${cx.toFixed(2)},${cy.toFixed(2)}) r=${rad.toFixed(2)} ${sweepD}°`, ok: Boolean(dr.ok) });
            } else if (kind === 'drag' && normX(act.x) !== null && normY(act.y) !== null && normX(act.toX) !== null && normY(act.toY) !== null) {
              const x1 = normX(act.x)!;
              const y1 = normY(act.y)!;
              const x2 = normX(act.toX)!;
              const y2 = normY(act.toY)!;
              const m1 = mapLocalToVirtualScreen(x1, y1, capRect, capVs);
              const m2 = mapLocalToVirtualScreen(x2, y2, capRect, capVs);
              hudBus.setStatus('acting', label || '拖动');
              hudBus.setReticle({ kind: 'arc_drag', x: m1.vsX, y: m1.vsY, toX: m2.vsX, toY: m2.vsY, label });
              await new Promise((r) => setTimeout(r, 60));
              const dr = await performDesktopDrag(m1.vsX, m1.vsY, m2.vsX, m2.vsY, { verify: doVerify, focusHwnd, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
              recordAction({ kind: 'drag', label, localX: x2, localY: y2, vsX: m2.vsX, vsY: m2.vsY, ok: Boolean(dr.ok), changed: dr.changed, ts: Date.now() });
              results.push({ kind: 'drag', x: x1, y: y1, toX: x2, toY: y2, ok: Boolean(dr.ok), changed: dr.changed, diffRatio: dr.diffRatio, error: dr.error, foregroundTitle: dr.foregroundTitle });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH拖动 (${x1.toFixed(2)},${y1.toFixed(2)})→(${x2.toFixed(2)},${y2.toFixed(2)})`, ok: Boolean(dr.ok) });
            } else if (kind === 'mark' && Number.isFinite(Number(act.id)) && lastToolObs?.marks) {
              const tm = lastToolObs.marks.find((mk) => mk.id === Math.round(Number(act.id)));
              if (tm) {
                hudBus.setStatus('acting', `点击 #${tm.id}`);
                hudBus.setReticle({ kind: 'click', x: tm.vsX, y: tm.vsY, label: `${tm.id}:${tm.name}` });
                await new Promise((r) => setTimeout(r, 60));
                const dr = await performDesktopClick('click', tm.vsX, tm.vsY, { verify: doVerify, focusHwnd, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
                recordAction({ kind: 'mark', label: tm.name, localX: tm.cx, localY: tm.cy, vsX: tm.vsX, vsY: tm.vsY, ok: Boolean(dr.ok), changed: dr.changed, ts: Date.now() });
                results.push({ kind: 'mark', id: tm.id, name: tm.name, ok: Boolean(dr.ok), changed: dr.changed, diffRatio: dr.diffRatio, error: dr.error, foregroundTitle: dr.foregroundTitle });
                hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH编号点击 #${tm.id}「${tm.name}」`, ok: Boolean(dr.ok) });
              } else {
                results.push({ kind: 'mark', id: act.id, ok: false, error: 'mark_not_found' });
              }
            } else if ((kind === 'click' || kind === 'dclick' || kind === 'rclick') && normX(act.x) !== null && normY(act.y) !== null) {
              const nx = normX(act.x)!;
              const ny = normY(act.y)!;
              const m = mapLocalToVirtualScreen(nx, ny, capRect, capVs);
              hudBus.setStatus('acting', label);
              hudBus.setReticle({ kind: kind === 'dclick' ? 'double_click' : 'click', x: m.vsX, y: m.vsY, label });
              await new Promise((r) => setTimeout(r, 65));
              const dr = await performDesktopClick(kind, m.vsX, m.vsY, { verify: doVerify, focusHwnd, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
              recordAction({ kind, label, localX: nx, localY: ny, vsX: m.vsX, vsY: m.vsY, ok: Boolean(dr.ok), changed: dr.changed, ts: Date.now() });
              results.push({ kind, x: nx, y: ny, ok: Boolean(dr.ok), changed: dr.changed, diffRatio: dr.diffRatio, error: dr.error, foregroundTitle: dr.foregroundTitle });
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `DSH ${kind} (${nx.toFixed(2)},${ny.toFixed(2)})「${label}」`, ok: Boolean(dr.ok) });
            } else {
              results.push({ kind, ok: false, error: 'invalid_action_params' });
            }
            const lastRes = results[results.length - 1];
            if (lastRes && lastRes.error === 'focus_window_mismatch') {
              focusMismatch = lastRes;
              aborted = true;
              hudBus.pushTrace({ step: i + 1, kind: 'action', summary: `前景窗口已偏移（${String(lastRes.foregroundTitle || '未知窗口')}），已拦截误点`, ok: false });
              break;
            }
            if (!doVerify) await new Promise((r) => setTimeout(r, 60));
          }
          let inlineFrame: Record<string, unknown> | null = null;
          let pipelineOverlapMs = 0;
          if (!aborted && results.length > 0) {
            const ovStart = Date.now();
            if (body?.returnFrame === true) {
              // 3-stage pipeline overlap: adaptive settle concurrently with action telemetry marking.
              const lastKind = String(results[results.length - 1]?.kind || '').toLowerCase();
              const lastWasWaitOrVerified = lastKind === 'wait' || results[results.length - 1]?.diffRatio !== undefined;
              const settleMs = lastWasWaitOrVerified ? 25 : 75;
              const settlePromise = new Promise<void>((r) => setTimeout(r, settleMs));
              markDesktopActionExecuted(lastKind || 'batch');
              await settlePromise;
              const postObs = await observeDesktop({
                maxWidth: 1280,
                quality: 80,
                scope: (lastToolObs?.scope as 'active' | 'window' | 'screen' | 'full') || 'active',
                windowHint: String(lastToolObs?.window?.title || '') || undefined,
                maxMarks: 24,
              }).catch(() => null);
              pipelineOverlapMs = Math.max(0, Date.now() - ovStart);
              if (postObs && postObs.ok && postObs.imageBase64 && postObs.rect && postObs.vs) {
                const pf = hudFrames.register({
                  scope: postObs.scope || 'active',
                  rect: postObs.rect,
                  fullRect: postObs.fullRect || postObs.rect,
                  vs: postObs.vs,
                  width: postObs.width || postObs.rect.width,
                  height: postObs.height || postObs.rect.height,
                  hwnd: postObs.window?.hwnd ?? null,
                  windowTitle: postObs.window?.title || '',
                });
                lastToolObs = { ...postObs, rect: postObs.rect, fullRect: postObs.fullRect || postObs.rect, imageBase64: undefined };
                hudObserveCountSinceCompact += 1;
                if (hudObserveCountSinceCompact >= 8) scheduleIdleAotCompact(true);
                inlineFrame = {
                  frameId: pf.frameId,
                  width: postObs.width,
                  height: postObs.height,
                  mime: postObs.mime || 'image/jpeg',
                  imageBase64: postObs.imageBase64,
                };
              }
            } else {
              markDesktopActionExecuted(String(results[results.length - 1]?.kind || 'batch'));
              scheduleObservePrefetch({
                scope: (lastToolObs?.scope as 'active' | 'window' | 'screen' | 'full') || 'active',
                windowHint: String(lastToolObs?.window?.title || ''),
                delayMs: 140,
              });
            }
          }
          ctx.json(res, 200, {
            ok: !aborted,
            aborted,
            ...(focusMismatch
              ? {
                  error: 'focus_window_mismatch',
                  foregroundTitle: focusMismatch.foregroundTitle || '',
                  hint: '前景窗口已切走，本次鼠标操作已拦截防误点；请先调用 focus_window 重新对焦目标窗口并 hud_observe 后再操作。',
                }
              : {}),
            frameId: inlineFrame ? inlineFrame.frameId : (boundFrame?.frameId || null),
            coordSpace,
            compactUsed,
            ...(pipelineOverlapMs > 0 ? { pipelineOverlapMs } : {}),
            results,
            ...(inlineFrame ? { postFrame: inlineFrame } : {}),
          });
        },
      });
    }, { readOnly: false, timeoutMs: 25_000, delegateTokenGate: true });

    // Dedicated Visual Grounding endpoint (decouples planning from pointing; supports external
    // UI-TARS/Qwen-VL endpoint via TARS_HUD_GROUNDING_URL or falls back to online multimodal JSON).
    ctx.addRoute('POST', '/api/see/hud/tool-ground', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['tool-ground', 'tool-observe', 'hud-utterance', 'utterance'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const target = typeof body?.target === 'string' ? body.target.trim().slice(0, 160) : '';
          if (!target) return ctx.json(res, 400, { ok: false, error: 'target_required' });
          const regRaw = body?.region as { x?: unknown; y?: unknown; w?: unknown; h?: unknown } | undefined;
          const region =
            regRaw && Number.isFinite(Number(regRaw.x)) && Number.isFinite(Number(regRaw.y)) &&
            Number.isFinite(Number(regRaw.w)) && Number.isFinite(Number(regRaw.h))
              ? { x: Number(regRaw.x), y: Number(regRaw.y), w: Number(regRaw.w), h: Number(regRaw.h) }
              : null;
          const windowHint = typeof body?.windowHint === 'string' ? body.windowHint.trim() : '';
          const obs = await observeDesktop({
            maxWidth: 1600,
            quality: 90,
            scope: windowHint ? 'window' : 'active',
            windowHint: windowHint || undefined,
            maxMarks: 0,
            region,
          }).catch(() => null);
          if (!obs || !obs.ok || !obs.imageBase64 || !obs.rect || !obs.vs) {
            return ctx.json(res, 502, { ok: false, error: obs?.error || 'observe_failed' });
          }
          const fullRect = obs.fullRect || obs.rect;
          const snap = hudFrames.register({
            scope: obs.scope || 'active',
            rect: obs.rect,
            fullRect,
            vs: obs.vs,
            width: obs.width || obs.rect.width,
            height: obs.height || obs.rect.height,
            hwnd: obs.window?.hwnd ?? null,
            windowTitle: obs.window?.title || '',
            isRegionZoom: Boolean(region || obs.isRegionZoom),
          });
          if (!snap.isRegionZoom) {
            lastToolObs = { ...obs, rect: obs.rect, fullRect, imageBase64: undefined };
          }
          const extUrl = (process.env.TARS_HUD_GROUNDING_URL || '').trim().replace(/\/+$/, '');
          const extModel = (process.env.TARS_HUD_GROUNDING_MODEL || 'ui-tars').trim();
          const extKey = (process.env.TARS_HUD_GROUNDING_API_KEY || '').trim();
          const cfgGround = hudBus.getConfig();
          const isLocalOnlyGround = cfgGround.brainRouteMode === 'local-only';
          const cands: Array<{ base: string; model: string; apiKey?: string; label: string }> = [];
          if (extUrl && (!isLocalOnlyGround || normalizeLoopbackEndpoint(extUrl, '').ok)) {
            cands.push({ base: extUrl, model: extModel, apiKey: extKey || undefined, label: `grounder:${extModel}` });
          }
          if (
            cfgGround.cuaEndpoint &&
            (cfgGround.cuaBackend === 'ui-tars-http' || cfgGround.cuaBackend === 'omniparser-http') &&
            (!isLocalOnlyGround || normalizeLoopbackEndpoint(cfgGround.cuaEndpoint, '').ok)
          ) {
            cands.push({ base: cfgGround.cuaEndpoint.replace(/\/+$/, ''), model: cfgGround.cuaBackend, label: `sidecar:${cfgGround.cuaBackend}` });
          }
          if (isLocalOnlyGround) {
            const pBase = (cfgGround.fastBrainEndpoint || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');
            const [pModels, fModels] = await Promise.all([
              discoverFastModels(pBase),
              discoverFastModels('http://127.0.0.1:8085/v1'),
            ]);
            if (pModels.visionModel) {
              cands.push({ base: pBase, model: pModels.visionModel, label: `local:${pModels.visionModel}` });
            }
            if (fModels.visionModel) {
              cands.push({ base: 'http://127.0.0.1:8085/v1', model: fModels.visionModel, label: `local8085:${fModels.visionModel}` });
            }
          } else {
            const online = discoverOnlineMultimodalCandidates(true);
            for (const c of online) cands.push({ base: c.base, model: c.model, apiKey: c.apiKey, label: c.label });
          }

          const tryLocalUiaFallback = () => {
            const marks = Array.isArray(obs.marks) ? obs.marks : [];
            if (marks.length === 0) return null;
            const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '');
            const needle = norm(target);
            if (!needle) return null;
            let best: { mark: typeof marks[number]; score: number } | null = null;
            for (const mk of marks) {
              const nameNorm = norm(String(mk.name || ''));
              if (!nameNorm) continue;
              let score = 0;
              if (nameNorm === needle) score = 1.0;
              else if (nameNorm.includes(needle) || needle.includes(nameNorm)) score = 0.82;
              else {
                const toks = target.toLowerCase().split(/[\s,，/]+/).filter((t) => t.length >= 2);
                if (toks.length > 0) {
                  const hit = toks.filter((t) => nameNorm.includes(t)).length;
                  if (hit > 0) score = 0.55 + (0.2 * hit) / toks.length;
                }
              }
              if (score > 0 && (!best || score > best.score)) best = { mark: mk, score };
            }
            if (!best) return null;
            const mk = best.mark;
            const nx = Math.max(0, Math.min(1, Number(mk.cx)));
            const ny = Math.max(0, Math.min(1, Number(mk.cy)));
            const m = mapLocalToVirtualScreen(nx, ny, fullRect, obs.vs);
            return {
              ok: true,
              frameId: snap.frameId,
              target,
              x: Number(nx.toFixed(4)),
              y: Number(ny.toFixed(4)),
              x1000: Math.round(nx * 1000),
              y1000: Math.round(ny * 1000),
              vsX: m.vsX,
              vsY: m.vsY,
              confidence: Number(best.score.toFixed(2)),
              note: `UIA 本地控件树直接命中「${mk.name}」（零模型/零云端）`,
              backend: 'local-uia-marks',
            };
          };

          if (cands.length === 0) {
            const uiaHit = tryLocalUiaFallback();
            if (uiaHit) {
              hudBus.pushTrace({ step: 1, kind: 'observe', summary: `UIA本地定位「${target.slice(0, 20)}」→ (${uiaHit.x1000},${uiaHit.y1000})`, ok: true });
              return ctx.json(res, 200, uiaHit);
            }
            return ctx.json(res, 503, { ok: false, error: isLocalOnlyGround ? 'local_only_no_grounding_backend' : 'no_grounding_backend' });
          }

          const prompt =
            `Locate the exact center pixel of this UI/game element in the screenshot:\n` +
            `TARGET: "${target}"\n` +
            `Use the FULL-WINDOW coordinate ruler labels drawn on the image (0..1000 integer scale where 0=left/top, 1000=right/bottom). ` +
            `Return ONLY strict JSON: {"x": <0..1000 integer>, "y": <0..1000 integer>, "coordSpace": "per1000", "confidence": <0..1>, "note": "<brief reason>"}`;
          let lastErr = 'grounding_failed';
          for (const cand of cands) {
            try {
              const headers: Record<string, string> = { 'Content-Type': 'application/json' };
              if (cand.apiKey) headers.Authorization = `Bearer ${cand.apiKey}`;
              const r = await fetch(`${cand.base}/chat/completions`, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  model: cand.model,
                  messages: [{
                    role: 'user',
                    content: [
                      { type: 'text', text: prompt },
                      { type: 'image_url', image_url: { url: `data:${obs.mime || 'image/jpeg'};base64,${obs.imageBase64}` } },
                    ],
                  }],
                  temperature: 0.0,
                  max_tokens: 180,
                }),
                signal: AbortSignal.timeout(12_000),
              });
              if (!r.ok) { lastErr = `http_${r.status}`; continue; }
              const j = (await r.json().catch(() => ({}))) as { choices?: Array<{ message?: { content?: string } }> };
              const rawTxt = String(j?.choices?.[0]?.message?.content || '');
              const parsed = parseGroundingReply(rawTxt);
              if (!parsed) { lastErr = 'grounding_unparseable'; continue; }
              const m = mapLocalToVirtualScreen(parsed.x, parsed.y, fullRect, obs.vs);
              hudBus.pushTrace({
                step: 1,
                kind: 'observe',
                summary: `精确定位「${target.slice(0, 20)}」→ (${Math.round(parsed.x * 1000)},${Math.round(parsed.y * 1000)}) [${snap.frameId}]`,
                ok: true,
              });
              return ctx.json(res, 200, {
                ok: true,
                frameId: snap.frameId,
                target,
                x: Number(parsed.x.toFixed(4)),
                y: Number(parsed.y.toFixed(4)),
                x1000: Math.round(parsed.x * 1000),
                y1000: Math.round(parsed.y * 1000),
                vsX: m.vsX,
                vsY: m.vsY,
                confidence: parsed.confidence,
                note: parsed.note,
                backend: cand.label,
              });
            } catch (e) {
              lastErr = String((e as Error)?.message || e);
            }
          }
          const uiaHit = tryLocalUiaFallback();
          if (uiaHit) {
            hudBus.pushTrace({ step: 1, kind: 'observe', summary: `UIA兜底定位「${target.slice(0, 20)}」→ (${uiaHit.x1000},${uiaHit.y1000})`, ok: true });
            return ctx.json(res, 200, uiaHit);
          }
          ctx.json(res, 502, { ok: false, error: lastErr });
        },
      });
    }, { readOnly: false, timeoutMs: 25_000, delegateTokenGate: true });

    const applyCaptionDirectives = (raw: string): string => {
      let out = String(raw || '');
      const hideRe = /\[\[CAPTION_HIDE\]\]/gi;
      if (hideRe.test(out)) {
        out = out.replace(hideRe, '');
        const r = hudBus.updateConfig({ captionVisible: false });
        if (r.ok) saveHudConfig(r.config);
      }
      const styleRe = /\[\[CAPTION_STYLE:(\{[^\]]*\})\]\]/gi;
      let m: RegExpExecArray | null;
      while ((m = styleRe.exec(out)) !== null) {
        try {
          const parsed = JSON.parse(m[1]) as { fontSize?: unknown; visible?: unknown };
          const patch: Record<string, unknown> = {};
          if (parsed.fontSize !== undefined && Number.isFinite(Number(parsed.fontSize))) {
            patch.captionFontSize = Math.round(Math.max(11, Math.min(24, Number(parsed.fontSize))));
          }
          if (typeof parsed.visible === 'boolean') {
            patch.captionVisible = parsed.visible;
          }
          if (Object.keys(patch).length > 0) {
            const r = hudBus.updateConfig(patch);
            if (r.ok) saveHudConfig(r.config);
          }
        } catch {
          /* ignore malformed caption style directive */
        }
      }
      return out.replace(styleRe, '').trim();
    };

    ctx.addRoute('POST', '/api/see/hud/tool-caption-style', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['tool-caption-style', 'hud-tool-caption-style', 'hud-config', 'config'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const patch: Record<string, unknown> = {};
          if (body?.fontSize !== undefined && Number.isFinite(Number(body.fontSize))) {
            patch.captionFontSize = Math.round(Math.max(11, Math.min(24, Number(body.fontSize))));
          }
          if (typeof body?.visible === 'boolean') {
            patch.captionVisible = body.visible;
          }
          if (Object.keys(patch).length === 0) {
            return ctx.json(res, 400, { ok: false, error: 'empty_caption_style_patch' });
          }
          const updated = hudBus.updateConfig(patch);
          if (!updated.ok) return ctx.json(res, 400, { ok: false, error: updated.error });
          const persisted = saveHudConfig(updated.config);
          ctx.json(res, 200, {
            ok: true,
            captionFontSize: updated.config.captionFontSize,
            captionVisible: updated.config.captionVisible,
            persisted,
          });
        },
      });
    }, { readOnly: false, timeoutMs: 6000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/see/hud/tool-caption-pos', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['tool-caption-pos', 'hud-tool-caption-pos', 'hud-config', 'config'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const anchor = String(body?.anchor || 'auto').trim().toLowerCase();
          const valid = new Set(['auto', 'top-left', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right']);
          if (!valid.has(anchor)) return ctx.json(res, 400, { ok: false, error: 'invalid_anchor' });
          const posFilePath = path.join(hudRepoRoot, 'user-data', 'live-hud-pos.json');
          let existingPos: Record<string, unknown> = {};
          try {
            if (existsSync(posFilePath)) existingPos = JSON.parse(readFileSync(posFilePath, 'utf8')) as Record<string, unknown>;
          } catch { /* ignore */ }
          if (anchor === 'auto') delete existingPos.captionAnchor;
          else existingPos.captionAnchor = anchor;
          writeFileSync(posFilePath, JSON.stringify(existingPos), 'utf8');
          ctx.json(res, 200, { ok: true, anchor });
        },
      });
    }, { readOnly: false, timeoutMs: 6000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/see/hud/tool-annotate', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['tool-annotate', 'hud-config', 'reticle'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const kindRaw = String(body?.kind || 'circle').trim().toLowerCase();
          const kind = (kindRaw === 'box' || kindRaw === 'arrow' || kindRaw === 'highlight') ? kindRaw : 'circle';
          const capRect: ScreenRect | null = lastToolObs?.rect || null;
          const capVs: ScreenRect | null = lastToolObs?.vs || null;
          const m = mapLocalToVirtualScreen(Number(body?.x ?? 0.5), Number(body?.y ?? 0.5), capRect, capVs);
          const toM = (Number.isFinite(Number(body?.toX)) && Number.isFinite(Number(body?.toY)))
            ? mapLocalToVirtualScreen(Number(body?.toX), Number(body?.toY), capRect, capVs)
            : null;
          const r = hudBus.setReticle({
            kind,
            x: m.vsX,
            y: m.vsY,
            ...(toM ? { toX: toM.vsX, toY: toM.vsY } : {}),
            ...(Number.isFinite(Number(body?.w)) ? { w: Number(body?.w) } : {}),
            ...(Number.isFinite(Number(body?.h)) ? { h: Number(body?.h) } : {}),
            label: typeof body?.label === 'string' ? body.label.slice(0, 32) : '',
          });
          ctx.json(res, r.ok ? 200 : 400, r);
        },
      });
    }, { readOnly: false, timeoutMs: 6000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/see/hud/tool-windows', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['tool-windows', 'hud-utterance', 'utterance'],
        actionFrom: 'pathTail',
        handler: async () => {
          const data = await listDesktopWindows();
          ctx.json(res, data.ok ? 200 : 502, data);
        },
      });
    }, { readOnly: false, timeoutMs: 6000, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/see/hud/partial', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-partial', 'partial', 'hud-utterance', 'utterance'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const text = typeof body?.text === 'string' ? body.text.trim() : '';
          if (!text) return ctx.json(res, 200, { ok: true, ignored: true });
          const intent = classifyUserInterruptIntent(text);
          if (intent === 'stop') {
            hudBus.interrupt('partial_stop_intent');
            lastInterruptTs = Date.now();
            cancelDshHudSession();
            cleanupHudActiveExecution();
            cleanupHudActiveExecution();
            return ctx.json(res, 200, { ok: true, interrupted: true, intentKind: 'stop' });
          }
          // Speculative frame pre-warm while the user is still speaking (QwenDive v0.2 S* lane)
          scheduleObservePrefetch({
            scope: (lastToolObs?.scope as 'active' | 'window' | 'screen' | 'full') || 'active',
            windowHint: String(lastToolObs?.window?.title || ''),
            delayMs: 0,
          });
          hudBus.setStatus('listening', `听：${text.slice(0, 28)}▍`);
          ctx.json(res, 200, { ok: true, partial: text, intentKind: intent });
        },
      });
    }, { readOnly: false, timeoutMs: 2500, delegateTokenGate: true });

    ctx.addRoute('POST', '/api/see/hud/utterance', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['hud-utterance', 'utterance'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          syncSlotIsolation();
          const text = typeof body?.text === 'string' ? body.text.trim() : '';
          if (!text) return ctx.json(res, 400, { ok: false, error: 'text_empty' });
          const speaker = typeof body?.speaker === 'string' ? body.speaker.trim() : '你';
          const forwardToBrain = body?.forwardToBrain !== false;
          const cfg = hudBus.getConfig();
          // HUD-06: Only apply echo suppression to microphone captures (explicit fromMic === true).
          if (forwardToBrain && cfg.echoDucking !== false && body?.fromMic === true) {
            const nowTs = Date.now();
            const recentAsst = hudBus.getSnapshot().subtitles
              .filter((s) => s.role === 'assistant' && nowTs - Number(s.ts || 0) <= 18_000)
              .slice(-3)
              .map((s) => s.text);
            if (isLikelySelfEcho(text, recentAsst)) {
              return ctx.json(res, 200, {
                ok: true,
                ignoredEcho: true,
                userSubtitle: null,
                assistantReply: null,
                speechChunks: [],
              });
            }
          }
          const userSubtitle = hudBus.pushSubtitle({ role: 'user', speaker, text });
          saveHudSession();
          if (!forwardToBrain) {
            return ctx.json(res, 200, { ok: true, userSubtitle, assistantReply: null, speechChunks: [] });
          }

          // Smart Barge-In: when a turn is already active (or AI is speaking), distinguish
          // explicit STOP commands from supplemental guidance/encouragement.
          // CP-03: Capture prior active goal BEFORE updating task memory so a single greeting never self-promotes.
          const hadPriorGoal = Boolean(hudTaskMemory.goal && !hudTaskMemory.paused);
          const intentKind = classifyUserInterruptIntent(text);
          updateTaskMemoryFromUser(hudTaskMemory, text, intentKind);
          if (intentKind === 'stop') {
            hudBus.interrupt('user_stop_intent');
            lastInterruptTs = Date.now();
            cancelDshHudSession();
            cleanupHudActiveExecution();
            const stopSub = hudBus.pushSubtitle({ role: 'assistant', speaker: loadActivePersona().name, text: '好，先停下。' });
            saveHudSession();
            return ctx.json(res, 200, {
              ok: true,
              interrupted: true,
              intentKind,
              userSubtitle,
              assistantSubtitle: stopSub,
              assistantReply: '好，先停下。',
              speechChunks: [],
            });
          }

          // Tier 0 (<20ms): zero-LLM local deterministic Windows shortcut fast-path (QwenDive local_shortcuts)
          // 28-02: Enforce the same control mode + desktop action gate for ALL state-changing local shortcuts.
          const scMatch = matchLocalShortcut(text);
          if (scMatch.matched && hudBus.getConfig().mode === 'control' && isDesktopGateAllowed()) {
            const tSc = Date.now();
            const dr = await performLocalShortcutAction(scMatch.action);
            const scMs = Date.now() - tSc;
            if (dr.ok) {
              const asstSub = hudBus.pushSubtitle({ role: 'assistant', speaker: loadActivePersona().name, text: scMatch.reply });
              hudBus.pushTrace({ step: 1, kind: 'action', summary: `本地快通「${scMatch.label}」· ${scMs}ms`, ok: true });
              saveHudSession();
              return ctx.json(res, 200, {
                ok: true,
                brainLane: 'local-shortcut',
                shortcutId: scMatch.id,
                latencyMs: scMs,
                userSubtitle,
                assistantSubtitle: asstSub,
                assistantReply: scMatch.reply,
                speechChunks: [],
              });
            }
          }

          // Dual-Lane Full-Duplex (QwenDive v0.2 Q* parallel read-only QA lane):
          // Pure screen questions answer immediately on a lock-free lane while A* keeps working.
          if (activeTurnInflight && isReadOnlyQuestion(text)) {
            const qaFrame = consumePrefetchedObserve({ scope: 'active', maxAgeMs: 2500 }) ?? lastToolObs;
            hudBus.pushTrace({ step: 1, kind: 'loop', summary: `并发问答车道(Q*)：${text.slice(0, 32)}`, ok: true });
            const qaImg = qaFrame?.imageBase64 || '';
            const qaWin = String(qaFrame?.window?.title || '');
            // R2: Strict local-only mode MUST NOT call discoverOnlineMultimodalCandidates in parallel-qa.
            let qaCand: { base: string; model: string; apiKey?: string; label: string; isCloud?: boolean } | undefined;
            if (cfg.brainRouteMode === 'local-only') {
              const localQaBase = 'http://127.0.0.1:8085/v1';
              const localQaModels = await discoverFastModels(localQaBase);
              const picked = qaImg ? localQaModels.visionModel : (localQaModels.fastChatModel || localQaModels.visionModel);
              if (picked) {
                qaCand = { base: localQaBase, model: picked, label: `本地并发 ${picked}`, isCloud: false };
              } else {
                hudBus.pushTrace({ step: 1, kind: 'loop', summary: '仅本地模式：主脑繁忙，已排队等待本机处理（禁止在线并发）', ok: true });
              }
            } else {
              const qaCands = discoverOnlineMultimodalCandidates(true);
              qaCand = qaCands[0];
            }
            if (qaCand) {
              try {
                const qaContent: Array<Record<string, unknown>> = [
                  { type: 'text', text: `${qaWin ? `[当前窗口：${qaWin}] ` : ''}用户在你执行任务中途插问了一个只读问题，请用 1–2 句简短口语直接回答，不要输出任何动作指令：${text}` },
                ];
                if (qaImg) qaContent.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${qaImg}` } });
                const qaHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
                if (qaCand.apiKey) qaHeaders.Authorization = `Bearer ${qaCand.apiKey}`;
                const qaResp = await fetch(`${qaCand.base}/chat/completions`, {
                  method: 'POST',
                  headers: qaHeaders,
                  body: JSON.stringify({
                    model: qaCand.model,
                    messages: [{ role: 'user', content: qaContent }],
                    max_tokens: 180,
                    temperature: 0.4,
                    ...(qaCand.isCloud === false ? {} : { reasoning_effort: 'low' }),
                  }),
                  signal: AbortSignal.timeout(8000),
                });
                const qaJson = (await qaResp.json().catch(() => ({}))) as { choices?: Array<{ message?: { content?: string } }> };
                const qaText = String(qaJson?.choices?.[0]?.message?.content || '').trim();
                if (qaText) {
                  lastUsedBrain = { lane: 'parallel-qa', model: qaCand.model, label: qaCand.label, withVision: Boolean(qaImg), ts: Date.now() };
                  const qaSub = hudBus.pushSubtitle({ role: 'assistant', speaker: `${loadActivePersona().name}·Q*`, text: qaText });
                  saveHudSession();
                  return ctx.json(res, 200, {
                    ok: true,
                    brainLane: 'parallel-qa',
                    usedBrain: lastUsedBrain,
                    userSubtitle,
                    assistantSubtitle: qaSub,
                    assistantReply: qaText,
                    speechChunks: [],
                  });
                }
              } catch {
                /* fall through to mid-flight supplement queue */
              }
            }
          }

          if (activeTurnInflight) {
            pendingSupplements.push(text);
            if (pendingSupplements.length > 6) pendingSupplements.shift();
            hudBus.pushTrace({ step: 1, kind: 'loop', summary: `收到实时补充（不打断）：${text.slice(0, 36)}`, ok: true });
            return ctx.json(res, 200, {
              ok: true,
              queuedSupplement: true,
              intentKind,
              userSubtitle,
              assistantReply: null,
              speechChunks: [],
            });
          }
          const selfOrigin = resolveHudSelfOrigin(req);
          const genBefore = hudBus.getSnapshot().generation;
          const slotBefore = activeHudSlotId;
          if (aotCompactTimer) {
            clearTimeout(aotCompactTimer);
            aotCompactTimer = null;
          }
          let replyText = '';
          let brainError: string | null = null;
          let brainLane: 'local-fast' | 'bridge' = 'bridge';
          const brainStartedAt = Date.now();
          let executedAction: Record<string, unknown> | null = null;
          const executedActionsLog: Array<Record<string, unknown>> = [];
          let hasScreenFrame = false;

          // Never blindfold the model when watch context is enabled: attach warm/live frame on every turn.
          const wantsVisualOrAct = cfg.attachWatchContext !== false;
          const isCorrection = /(偏了|歪了|错了|不对|不行|没点到|没点下去|没点过去|没反应|重试|再试|再点|重来|重新定位|往左|往右|往上|往下|点了没)/.test(text);
          const isMultiStep = /(然后|接着|再帮我|先.*再|打开.*并|搜.*点|搜索|帮我找|步骤|计划)/.test(text);
          const isCasualGreeting = isCasualChitchatUtterance(text) && intentKind !== 'supplement';
          const isLongHorizon = isLongHorizonOrGameTask(text, {
            mode: cfg.mode,
            hasActiveGoal: isCasualGreeting ? false : hadPriorGoal,
            windowTitle: String(lastToolObs?.window?.title || ''),
            marksCount: lastToolObs ? (lastToolObs.marks?.length ?? 0) : null,
            isCorrection,
            isMultiStep,
          });
          // FlashCUA dual-lane latency tiering: simple actions/chat use fast_react (low effort, compact tokens);
          // puzzles, games, long-horizon tasks, corrections, or multi-step plans force deep_plan on capable cloud models.
          const latencyDecision = isLongHorizon
            ? { tier: 'deep_plan' as const, reasoningEffort: 'high' as const, maxTokens: 10240, reason: 'long_horizon_or_game' }
            : classifyHudLatencyTier(text, {
                mode: cfg.mode,
                isCorrection,
                isMultiStep,
                consecutiveNoChange: 0,
                shortcutMatched: false,
              });
          const needsThinking = latencyDecision.tier === 'deep_plan';

          // Route 2 Fast Path: if continuous 1 FPS Gemini Live stream is active (and not an explicit System 2 tool delegation or local-only mode),
          // inject text immediately with mode="immediate" into the already-hot video stream (<1s latency!).
          const autoEscCheck = shouldAutoEscalateToSystem2(text);
          if (
            cfg.brainRouteMode !== 'local-only' &&
            !autoEscCheck.escalate &&
            liveSession &&
            readCurrentSlotId() === activeHudSlotId &&
            liveSession.getStatus().state === 'live'
          ) {
            hudBus.setStatus('thinking', '实时流思考中…');
            livePendingSpeech = '';
            liveSpokenAny = false;
            const liveTaskHint = formatTaskMemoryForPrompt(hudTaskMemory);
            const livePromptText = liveTaskHint ? `${liveTaskHint}\n当前用户说：${text}` : text;
            const sent = liveSession.sendUserText(livePromptText, true);
            if (sent) {
              const lsNow = liveSession.getStatus();
              lastUsedBrain = { lane: 'gemini-live', model: lsNow.model, label: `Live ${lsNow.model}`, withVision: true, ts: Date.now() };
              return ctx.json(res, 200, {
                ok: true,
                brainLane: 'gemini-live',
                usedBrain: lastUsedBrain,
                streamingLive: true,
                hasScreenFrame: true,
                userSubtitle,
                assistantReply: null,
                speechChunks: [],
              });
            }
          }

          const primaryBase = (cfg.fastBrainEndpoint || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');
          const fallbackBase = 'http://127.0.0.1:8085/v1';
          const [primaryModels, fallbackModels, dshEffective] = await Promise.all([
            discoverFastModels(primaryBase),
            discoverFastModels(fallbackBase),
            probeDshEffectiveRoute(),
          ]);

          // Fast-React Direct Streaming Lane (FlashCUA compact syntax + serialized live streaming `type`):
          // Respects the same buildHudBrainPlan candidate order (local/auto/cloud), attachWatchContext,
          // live generation/mode/slot checks on every queued chunk, non-streaming JSON, and safe fallback.
          let escalatedFromFastDirect = false;
          if (
            latencyDecision.tier === 'fast_react' &&
            !autoEscCheck.escalate &&
            process.env.TARS_HUD_DISABLE_FAST_DIRECT !== '1' &&
            process.env.TARS_HUD_FORCE_BUILTIN_LOOP !== '1'
          ) {
            const fastPlan = buildHudBrainPlan({
              routeMode: cfg.brainRouteMode || 'auto',
              hudMode: cfg.mode,
              withVision: wantsVisualOrAct,
              thinkMode: false,
              dshEffective,
              primaryBase,
              primaryModel: wantsVisualOrAct
                ? (primaryModels.visionModel || primaryModels.fastChatModel)
                : (primaryModels.fastChatModel || primaryModels.visionModel),
              tinyBase: fallbackBase,
              tinyModel: fallbackModels.fastChatModel,
              onlineCandidates: discoverOnlineMultimodalCandidates(true),
            });
            if (fastPlan.length > 0) {
              activeTurnInflight = true;
              try {
                hudBus.setStatus('thinking', '快反应直通…');
                if (wantsVisualOrAct) {
                  startFramePipeline({ scope: 'active', intervalMs: 260, idleStopMs: 25_000 });
                } else {
                  stopFramePipeline();
                }
                const fdObs = wantsVisualOrAct
                  ? (consumePrefetchedObserve({ scope: 'active', maxAgeMs: 1400 })
                    ?? getLatestPipelineFrame({ scope: 'active', maxAgeMs: 650 })
                    ?? await observeDesktop({ maxWidth: 1280, quality: 76, scope: 'active', maxMarks: 24 }).catch(() => null))
                  : null;
                const fdTel = getDesktopActTelemetry();
                const fdBehav = formatElapsedBehaviorHint(fdTel.elapsedSinceLastActionMs, fdTel.heldKeys, fdTel.lastActionSummary);
                const fdMarks = fdObs?.marks?.length
                  ? `\nUIA编号: ${fdObs.marks.slice(0, 18).map((m) => `#${m.id}(${m.cx.toFixed(2)},${m.cy.toFixed(2)})${m.name}`).join(' ')}`
                  : '';
                const fdSys =
                  '你是桌面实时快反应助手。用一句极短口语回复（无Markdown）。\n' +
                  (cfg.mode === 'control' && isDesktopGateAllowed()
                    ? '如需操作桌面，在句尾追加一个紧凑指令：<<click!x,y>> <<dclick!x,y>> <<rclick!x,y>> <<click_text!文本>> <<hotkey!combo>> <<key!k>> <<scroll!delta>> <<type!文本>> <<type_enter!文本>> <<wait!ms>>。坐标x,y为0..1。\n' +
                      '若任务需要多步规划、解谜、纠错或调用QQ/记忆/代码工具，只输出 <<escalate>>。'
                    : '当前只读模式，不要输出任何动作指令；若需调用QQ/记忆/代码工具，只输出 <<escalate>>。');
                const fdContent: Array<Record<string, unknown>> = [
                  {
                    type: 'text',
                    text: `${fdObs?.window?.title ? `[窗口:${fdObs.window.title}] ` : ''}${fdBehav ? fdBehav + '\n' : ''}${fdMarks ? fdMarks + '\n' : ''}用户说：${text}`,
                  },
                ];
                if (wantsVisualOrAct && fdObs?.imageBase64) {
                  fdContent.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${fdObs.imageBase64}` } });
                }
                const canActNow = () =>
                  hudBus.getConfig().mode === 'control' &&
                  isDesktopGateAllowed() &&
                  hudBus.getSnapshot().generation === genBefore &&
                  readCurrentSlotId() === slotBefore;

                let fdRaw = '';
                let fdSubmitAfterStream = false;
                let fdUsedCand: typeof fastPlan[number] | null = null;
                let typeChainAborted = false;
                let typeChainError = '';
                let streamedTypedCount = 0;
                const typeExt = createStreamingTypeExtractor();
                let typeChain: Promise<unknown> = Promise.resolve();

                for (const fdCand of fastPlan) {
                  if (hudBus.getSnapshot().generation !== genBefore || readCurrentSlotId() !== slotBefore) break;
                  const fdHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
                  if (fdCand.apiKey) fdHeaders.Authorization = `Bearer ${fdCand.apiKey}`;
                  const fdCtl = new AbortController();
                  const fdTimer = setTimeout(() => fdCtl.abort(), 14_000);
                  let candRaw = '';
                  try {
                    const r = await fetch(`${fdCand.base}/chat/completions`, {
                      method: 'POST',
                      headers: fdHeaders,
                      body: JSON.stringify({
                        model: fdCand.model,
                        messages: [
                          { role: 'system', content: fdSys },
                          { role: 'user', content: fdContent },
                        ],
                        max_tokens: 320,
                        temperature: 0.3,
                        stream: true,
                        ...(fdCand.isCloud ? { reasoning_effort: 'low' } : {}),
                      }),
                      signal: fdCtl.signal,
                    });
                    const ctype = (r.headers.get('content-type') || '').toLowerCase();
                    if (r.ok && r.body && ctype.includes('text/event-stream')) {
                      const decoder = new TextDecoder();
                      const reader = r.body.getReader();
                      let sseBuf = '';
                      while (true) {
                        if (hudBus.getSnapshot().generation !== genBefore || readCurrentSlotId() !== slotBefore) {
                          fdCtl.abort();
                          break;
                        }
                        const { done, value } = await reader.read();
                        if (done) break;
                        sseBuf += decoder.decode(value, { stream: true });
                        const lines = sseBuf.split(/\r?\n/);
                        sseBuf = lines.pop() ?? '';
                        for (const line of lines) {
                          const tr = line.trim();
                          if (!tr.startsWith('data:')) continue;
                          const pl = tr.slice(5).trim();
                          if (!pl || pl === '[DONE]') continue;
                          try {
                            const j = JSON.parse(pl) as { choices?: Array<{ delta?: { content?: string } }> };
                            const d = j?.choices?.[0]?.delta?.content || '';
                            if (!d) continue;
                            candRaw += d;
                            if (canActNow() && !typeChainAborted) {
                              const ts = typeExt.feed(d);
                              for (const ch of ts.typeChunks) {
                                typeChain = typeChain.then(async () => {
                                  if (typeChainAborted || !canActNow()) {
                                    typeChainAborted = true;
                                    return null;
                                  }
                                  const dr = await performDesktopType(ch, { submit: false });
                                  if (!dr || !dr.ok) {
                                    typeChainAborted = true;
                                    typeChainError = String(dr?.error || 'type_failed');
                                    return dr;
                                  }
                                  streamedTypedCount += 1;
                                  return dr;
                                }).catch((err) => {
                                  typeChainAborted = true;
                                  typeChainError = err instanceof Error ? err.message : String(err);
                                  return null;
                                });
                              }
                              if (ts.submit) fdSubmitAfterStream = true;
                            }
                          } catch {
                            /* ignore malformed SSE chunk */
                          }
                        }
                      }
                    } else if (r.ok) {
                      const j = (await r.json().catch(() => ({}))) as { choices?: Array<{ message?: { content?: string } }> };
                      candRaw = String(j?.choices?.[0]?.message?.content || '').trim();
                    }
                  } catch {
                    candRaw = '';
                  } finally {
                    clearTimeout(fdTimer);
                  }
                  await typeChain;
                  if (candRaw) {
                    fdRaw = candRaw;
                    fdUsedCand = fdCand;
                    break;
                  }
                  if (streamedTypedCount > 0 || typeChainAborted || typeChainError) {
                    break;
                  }
                }
                await typeChain;
                if (fdRaw && hudBus.getSnapshot().generation === genBefore && readCurrentSlotId() === slotBefore) {
                  if (fdUsedCand) {
                    lastUsedBrain = { lane: fdUsedCand.lane, model: fdUsedCand.model, label: fdUsedCand.label, withVision: Boolean(wantsVisualOrAct && fdObs?.imageBase64), ts: Date.now() };
                  }
                  const parsed = parseCompactHudActions(fdRaw);
                  if (parsed.actions.some((a) => a.kind === 'escalate')) {
                    escalatedFromFastDirect = true;
                    hudBus.pushTrace({ step: 1, kind: 'loop', summary: '快反应自动升级 → DSH 深度规划', ok: true });
                  } else {
                    const execRes: Array<Record<string, unknown>> = [];
                    if (streamedTypedCount > 0 || typeChainError) {
                      execRes.push({
                        kind: 'type',
                        ok: !typeChainAborted && !typeChainError,
                        streamed: true,
                        chunks: streamedTypedCount,
                        ...(typeChainError ? { error: typeChainError } : {}),
                      });
                    }
                    if (!typeChainAborted && !typeChainError && canActNow()) {
                      const fdRect = fdObs?.rect || null;
                      const fdVs = fdObs?.vs || null;
                      const fdHwnd = fdObs?.window?.hwnd || null;
                      if (fdSubmitAfterStream) {
                        const enterRes = await performDesktopKey('enter', { focusHwnd: fdHwnd });
                        execRes.push({
                          kind: 'type_enter',
                          ok: Boolean(enterRes?.ok),
                          streamed: true,
                          ...(enterRes?.error ? { error: enterRes.error } : {}),
                        });
                        if (!enterRes?.ok) {
                          typeChainAborted = true;
                          typeChainError = String(enterRes?.error || 'enter_failed');
                        }
                      }
                      for (const a of parsed.actions) {
                        if (typeChainAborted || !canActNow()) break;
                        if (a.kind === 'type') {
                          if (!typeExt.hasStreamed()) {
                            const dr = await performDesktopType(a.text, { submit: Boolean(a.submit), focusHwnd: fdHwnd });
                            execRes.push({ kind: 'type', ok: Boolean(dr.ok), length: a.text.length, ...(dr.error ? { error: dr.error } : {}) });
                          }
                        } else if (a.kind === 'click' || a.kind === 'dclick' || a.kind === 'rclick') {
                          const m = mapLocalToVirtualScreen(a.x, a.y, fdRect, fdVs);
                          hudBus.setReticle({ kind: a.kind === 'dclick' ? 'double_click' : 'click', x: m.vsX, y: m.vsY, label: a.kind });
                          const dr = await performDesktopClick(a.kind, m.vsX, m.vsY, { verify: true, screenRect: fdRect, restoreCursor: shouldRestoreCursor() });
                          execRes.push({ kind: a.kind, x: a.x, y: a.y, ok: Boolean(dr.ok), changed: dr.changed });
                        } else if (a.kind === 'move') {
                          const m = mapLocalToVirtualScreen(a.x, a.y, fdRect, fdVs);
                          const dr = await performDesktopMove(m.vsX, m.vsY, { focusHwnd: fdHwnd, screenRect: fdRect });
                          execRes.push({ kind: 'move', x: a.x, y: a.y, ok: Boolean(dr.ok) });
                        } else if (a.kind === 'click_text') {
                          const dr = await performDesktopClickText(a.text, { verify: true, focusHwnd: fdHwnd, screenRect: fdRect, restoreCursor: shouldRestoreCursor() });
                          execRes.push({ kind: 'click_text', text: a.text, ok: Boolean(dr.ok), matchedText: dr.matchedText });
                        } else if (a.kind === 'key') {
                          const dr = await performDesktopKey(a.key, { verify: true, focusHwnd: fdHwnd, screenRect: fdRect });
                          execRes.push({ kind: 'key', key: a.key, ok: Boolean(dr.ok) });
                        } else if (a.kind === 'hotkey') {
                          const dr = await performDesktopHotkey(a.combo, { verify: true, focusHwnd: fdHwnd, screenRect: fdRect });
                          execRes.push({ kind: 'hotkey', combo: a.combo, ok: Boolean(dr.ok) });
                        } else if (a.kind === 'scroll') {
                          const cm = mapLocalToVirtualScreen(0.5, 0.5, fdRect, fdVs);
                          const dr = await performDesktopScroll(a.delta, { x: cm.vsX, y: cm.vsY, focusHwnd: fdHwnd, screenRect: fdRect, restoreCursor: shouldRestoreCursor() });
                          execRes.push({ kind: 'scroll', delta: a.delta, ok: Boolean(dr.ok) });
                        } else if (a.kind === 'drag') {
                          const m1 = mapLocalToVirtualScreen(a.x, a.y, fdRect, fdVs);
                          const m2 = mapLocalToVirtualScreen(a.toX, a.toY, fdRect, fdVs);
                          const dr = await performDesktopDrag(m1.vsX, m1.vsY, m2.vsX, m2.vsY, { verify: true, screenRect: fdRect, restoreCursor: shouldRestoreCursor() });
                          execRes.push({ kind: 'drag', ok: Boolean(dr.ok), changed: dr.changed });
                        } else if (a.kind === 'wait') {
                          await new Promise((resW) => setTimeout(resW, a.ms));
                          execRes.push({ kind: 'wait', ms: a.ms, ok: true });
                        }
                      }
                      if (execRes.length > 0 && wantsVisualOrAct) {
                        markDesktopActionExecuted(`fast:${String(execRes[execRes.length - 1]?.kind || '')}`);
                        scheduleObservePrefetch({ scope: 'active', windowHint: String(fdObs?.window?.title || ''), delayMs: 120 });
                      }
                    }
                    const fdMs = Date.now() - brainStartedAt;
                    const activePersona = loadActivePersona();
                    const cleanFd = applyCaptionDirectives(parsed.cleanText);
                    let fdSub: SubtitleItem | null = null;
                    let fdChunks: unknown[] = [];
                    if (cleanFd) {
                      if (cfg.autoSpeakReplies !== false) {
                        const q = hudBus.enqueueAssistantSpeech(cleanFd, { speaker: activePersona.name });
                        fdSub = q.subtitle;
                        fdChunks = Array.isArray(q.chunks) ? q.chunks : [];
                      } else {
                        fdSub = hudBus.pushSubtitle({ role: 'assistant', speaker: activePersona.name, text: cleanFd });
                      }
                    }
                    hudBus.pushTrace({ step: 1, kind: 'think', summary: `快反应直通(${getDesktopDaemonKind()}) · ${fdMs}ms · ${execRes.length}个动作`, ok: true });
                    saveHudSession();
                    return ctx.json(res, 200, {
                      ok: true,
                      brainLane: 'fast-direct',
                      usedBrain: lastUsedBrain,
                      daemonKind: getDesktopDaemonKind(),
                      pipeline: getFramePipelineStats(),
                      brainMs: fdMs,
                      actions: execRes,
                      userSubtitle,
                      assistantSubtitle: fdSub,
                      assistantReply: cleanFd || null,
                      speechChunks: fdChunks,
                    });
                  }
                } else if (streamedTypedCount > 0 || typeChainAborted || typeChainError) {
                  const fdMs = Date.now() - brainStartedAt;
                  return ctx.json(res, 200, {
                    ok: true,
                    interrupted: hudBus.getSnapshot().generation !== genBefore || readCurrentSlotId() !== slotBefore,
                    brainLane: 'fast-direct',
                    brainMs: fdMs,
                    actions: [{
                      kind: 'type',
                      ok: false,
                      streamed: true,
                      chunks: streamedTypedCount,
                      ...(typeChainError ? { error: typeChainError } : {}),
                    }],
                    userSubtitle,
                    assistantReply: null,
                    speechChunks: [],
                  });
                }
              } finally {
                activeTurnInflight = false;
                hudBus.setStatus('idle', '');
              }
            }
          }
          void escalatedFromFastDirect;

          // DSH-First Mature Harness Passthrough: send DIRECTLY to DSH :3220's dedicated visible session
          // (`hud-companion-live` / "桌面自主陪伴 (HUD)") — zero qq-bridge hop!
          // R2: Under strict local-only mode, ONLY allow DSH passthrough when dshEffective is explicitly 'local'.
          const isDshPassthroughEligible = (c: LiveHudConfig, eff: string | null): boolean =>
            eff !== null && (c.brainRouteMode !== 'local-only' || eff === 'local');
          const allowDshPassthrough = isDshPassthroughEligible(cfg, dshEffective);
          if (dshEffective !== null && !allowDshPassthrough && process.env.TARS_HUD_FORCE_BUILTIN_LOOP !== '1') {
            hudBus.pushTrace({ step: 1, kind: 'loop', summary: '仅本地模式：DSH 当前为云端/未知路由，已改走本地内置通道', ok: true });
          }
          if (allowDshPassthrough && process.env.TARS_HUD_FORCE_BUILTIN_LOOP !== '1') {
            activeTurnInflight = true;
            lastUsedBrain = { lane: 'dsh-harness', model: dshEffective === 'local' ? 'DSH 本地' : 'DSH 主脑', label: `DSH (${dshEffective})`, withVision: true, ts: Date.now() };
            dshHudSpokeThisTurn = false;
            syncDshHudPriority(true);
            hudBus.setStatus('thinking', 'DSH 专属会话思考中…');
            hudBus.pushTrace({ step: 1, kind: 'loop', summary: '直连 DSH 专属会话「桌面自主陪伴 (HUD)」（绕过 QQ 桥）', ok: true });
            const modeDesc = cfg.mode === 'control'
              ? '键鼠操控模式（已授权调用 hud_act 执行 click/click_text/dclick/rclick/move/arc/drag/key/key_down/key_up/release_all/focus_window/hotkey/type/scroll/wait）'
              : '伴随只读模式（仅看屏与语音交流，勿调用 hud_act）';
            const dshTel = getDesktopActTelemetry();
            const dshBehaviorHint = formatElapsedBehaviorHint(dshTel.elapsedSinceLastActionMs, dshTel.heldKeys, dshTel.lastActionSummary);
            const tierLabel = latencyDecision.tier === 'deep_plan' ? '深度规划' : '快反应·低延迟';
            let hudCalHint = '';
            try {
              const calR = await fetch('http://127.0.0.1:3210/api/safety-supervisor/calibration?sessionKey=hud-companion-live', {
                signal: AbortSignal.timeout(150),
              });
              if (calR.ok) {
                const calJ = (await calR.json().catch(() => null)) as { compactHint?: string } | null;
                hudCalHint = typeof calJ?.compactHint === 'string' ? calJ.compactHint.trim().slice(0, 120) : '';
              }
            } catch {
              /* 150ms fail-open */
            }
            const dshPrompt =
              `[桌面自主陪伴 · ${modeDesc} · ${tierLabel}]\n` +
              (dshBehaviorHint ? `${dshBehaviorHint}\n` : '') +
              (hudCalHint ? `${hudCalHint}\n` : '') +
              `用户通过桌面悬浮窗语音对你说：「${text}」\n` +
              `请直接使用你的原生 MCP 工具完成任务：\n` +
              `1) 仅首次看屏、切换窗口、或点击小机关/遇 diff=0 没点动时调 hud_observe（浮窗已自动隐身；小按钮/游戏机关先传 region:{x,y,w,h} 1:1 局部放大再落点），找窗口调 hud_windows；\n` +
              `2) 操作前和阶段推进调 hud_say(text) 实时简短口语播报（1-2句自然口语，无Markdown）；\n` +
              `3) 操控模式调 hud_act（默认会直接附带动作后的最新截图与 frameId，操作后直接根据回图继续下一步，不要再额外调 hud_observe；若返回 focus_window_mismatch 说明焦点切走，立刻调 focus_window + hud_observe 再继续；优先用 compact 简写批次如 "click!512,340; wait!300"；已知文字按钮优先 click_text；单次1-6步连贯动作）；只读模式调 hud_annotate；\n` +
              `4) 如需挪开字幕框调 hud_caption_pos。\n` +
              `（注意：回复不要发到 QQ，口语播报通过 hud_say 或最终简短回复输出。）`;
            const fetchHudSession = async (waitSeq?: number, waitMs?: number): Promise<{ busy?: boolean; latestAssistantText?: string; latestAssistantSeq?: number } | null> => {
              const ctl = new AbortController();
              const isWait = waitSeq !== undefined && waitMs !== undefined;
              const timer = setTimeout(() => ctl.abort(), isWait ? Math.min(18_000, waitMs + 2500) : 3000);
              try {
                const qs = isWait ? `?wait=1&afterSeq=${encodeURIComponent(String(waitSeq))}&timeoutMs=${encodeURIComponent(String(waitMs))}` : '';
                const r = await fetch(`http://127.0.0.1:3220/api/vivian/hud-session${qs}`, { method: 'GET', signal: ctl.signal });
                if (!r.ok) return null;
                return (await r.json().catch(() => null)) as { busy?: boolean; latestAssistantText?: string; latestAssistantSeq?: number } | null;
              } catch {
                return null;
              } finally {
                clearTimeout(timer);
              }
            };
            try {
              const beforeSnap = await fetchHudSession();
              let beforeSeq = Number(beforeSnap?.latestAssistantSeq ?? 0);
              const reqId = `hud-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
              const sendResp = await fetch('http://127.0.0.1:3220/api/vivian/hud-prompt', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ requestId: reqId, text: dshPrompt, mode: 'queue' }),
                signal: AbortSignal.timeout(12_000),
              });
              const sendJson = (await sendResp.json().catch(() => ({}))) as { ok?: boolean; error?: string; beforeSeq?: number };
              if (!sendResp.ok || sendJson.ok === false) {
                brainError = String(sendJson.error || `dsh_hud_http_${sendResp.status}`);
              } else {
                if (Number.isFinite(Number(sendJson.beforeSeq))) {
                  beforeSeq = Number(sendJson.beforeSeq);
                }
                const deadline = Date.now() + 180_000;
                while (Date.now() < deadline) {
                  if (hudBus.getSnapshot().generation !== genBefore) break;
                  const remMs = Math.max(200, Math.min(15_000, deadline - Date.now()));
                  const pollStart = Date.now();
                  const nowSnap = await fetchHudSession(beforeSeq, remMs);
                  if (!nowSnap) {
                    await new Promise((r) => setTimeout(r, 200));
                    continue;
                  }
                  const nowSeq = Number(nowSnap.latestAssistantSeq ?? 0);
                  if (nowSeq > beforeSeq && !nowSnap.busy && typeof nowSnap.latestAssistantText === 'string' && nowSnap.latestAssistantText.trim()) {
                    replyText = nowSnap.latestAssistantText.trim();
                    break;
                  }
                  // Guard against older DSH builds / stubs that return immediately without honoring wait=1.
                  if (Date.now() - pollStart < 120) {
                    await new Promise((r) => setTimeout(r, 180));
                  }
                }
              }
            } catch (err) {
              brainError = String((err as Error)?.message || 'dsh_hud_unreachable');
            } finally {
              activeTurnInflight = false;
              hudBus.setStatus('idle', '');
              scheduleIdleAotCompact();
            }
            const brainMs = Date.now() - brainStartedAt;
            if (hudBus.getSnapshot().generation !== genBefore) {
              return ctx.json(res, 200, { ok: true, interrupted: true, brainLane: 'dsh-harness', brainMs, userSubtitle, assistantReply: null, speechChunks: [] });
            }
            const cleanFinal = parseHudReplyAndActions(replyText).cleanText;
            const activePersona = loadActivePersona();
            let finalSub: SubtitleItem | null = null;
            let finalChunks: unknown[] = [];
            if (cleanFinal && !dshHudSpokeThisTurn) {
              if (cfg.autoSpeakReplies !== false) {
                const q = hudBus.enqueueAssistantSpeech(cleanFinal, { speaker: activePersona.name });
                finalSub = q.subtitle;
                finalChunks = Array.isArray(q.chunks) ? q.chunks : [];
              } else {
                finalSub = hudBus.pushSubtitle({ role: 'assistant', speaker: activePersona.name, text: cleanFinal });
              }
              saveHudSession();
            }
            return ctx.json(res, 200, {
              ok: true,
              brainLane: 'dsh-harness',
              brainMs,
              brainError,
              userSubtitle,
              assistantSubtitle: finalSub,
              assistantReply: cleanFinal || null,
              speechChunks: finalChunks,
            });
          }
          const autoEsc = shouldAutoEscalateToSystem2(text);
          let delegateRequest: { task: string; reason?: string } | null = autoEsc.escalate
            ? { task: text, reason: autoEsc.reason }
            : null;

          const rawMonitorIntent = resolveMonitorIntent(text);
          // Sticky window lock: follow-up commands ("继续放就行了" / "重新定位") inherit the previous target window for 5 min
          const monitorIntent =
            rawMonitorIntent.scope === 'active' &&
            lastWindowHint &&
            Date.now() - lastWindowHint.ts < 5 * 60 * 1000 &&
            (isCorrection || /(继续|放|播|停|再|点|重试|定位)/.test(text))
              ? { scope: 'window' as const, windowHint: lastWindowHint.hint }
              : rawMonitorIntent;
          if (rawMonitorIntent.windowHint) {
            lastWindowHint = { hint: rawMonitorIntent.windowHint, ts: Date.now() };
          }
          const lastPointerAct = [...recentActions]
            .reverse()
            .find((a) => (a.kind === 'click' || a.kind === 'dclick' || a.kind === 'rclick' || a.kind === 'mark' || a.kind === 'nudge') && Date.now() - a.ts < 5 * 60 * 1000) || null;

          const callVisionBrain = async (
            messages: Array<{ role: string; content: unknown }>,
            withVision: boolean,
            thinkMode: boolean,
            onSentence?: (sentence: string) => void,
          ): Promise<{ raw: string; reasoning: string; model: string; ms: number; streamedSpoken: boolean } | null> => {
            const onlineCands = discoverOnlineMultimodalCandidates(withVision);
            const chosenPrimary = withVision
              ? primaryModels.visionModel
              : (thinkMode
                  ? (primaryModels.thinkChatModel || primaryModels.visionModel || cfg.fastBrainModel)
                  : (primaryModels.fastChatModel || primaryModels.visionModel || cfg.fastBrainModel));
            const chosenTiny = withVision
              ? fallbackModels.visionModel
              : (fallbackModels.fastChatModel || fallbackModels.visionModel);
            const cands = buildHudBrainPlan({
              routeMode: cfg.brainRouteMode || 'auto',
              hudMode: cfg.mode,
              withVision,
              thinkMode,
              longHorizon: isLongHorizon,
              dshEffective,
              primaryBase,
              primaryModel: chosenPrimary || null,
              tinyBase: fallbackBase,
              tinyModel: chosenTiny || null,
              onlineCandidates: onlineCands,
            });
            // Single-model direct passthrough: lock onto the single active global brain
            // (1 fast retry on transient blip); never silently switch to another model.
            const primaryCand = cands[0];
            if (!primaryCand) {
              console.log(`[see:brain] no_candidate route=${cfg.brainRouteMode} dsh=${String(dshEffective)} online=${onlineCands.length} primary=${String(chosenPrimary)}`);
              return null;
            }
            const directAttempts = [primaryCand, primaryCand];
            const globalSel = readGlobalBrainSelection();
            const effReasoning = thinkMode
              ? (globalSel?.privateReasoningEffort || 'high')
              : 'low';
            for (let attempt = 0; attempt < directAttempts.length; attempt++) {
              const cand = directAttempts[attempt];
              if (attempt > 0) await new Promise((r) => setTimeout(r, 350));
              if (!cand.model || hudBus.getSnapshot().generation !== genBefore) break;
              const ctl = new AbortController();
              const timer = setTimeout(() => ctl.abort(), cand.isCloud ? (thinkMode ? 60_000 : 28_000) : (cand.enableThinking ? 32_000 : (withVision ? 16_000 : 10_000)));
              const t0 = Date.now();
              const wantStream = typeof onSentence === 'function';
              const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
              if (cand.apiKey) reqHeaders.Authorization = `Bearer ${cand.apiKey}`;
              const reqBody: Record<string, unknown> = {
                model: cand.model,
                messages,
                max_tokens: cand.isCloud && thinkMode ? Math.max(cand.maxTokens, 10240) : cand.maxTokens,
                temperature: thinkMode ? 0.5 : 0.65,
                stream: wantStream,
              };
              if (cand.isCloud) {
                if (effReasoning && effReasoning !== 'none' && effReasoning !== 'off') {
                  reqBody.reasoning_effort = effReasoning;
                }
              } else {
                reqBody.chat_template_kwargs = { enable_thinking: cand.enableThinking };
              }
              try {
                const r = await fetch(`${cand.base}/chat/completions`, {
                  method: 'POST',
                  headers: reqHeaders,
                  body: JSON.stringify(reqBody),
                  signal: ctl.signal,
                });
                if (r.ok && wantStream && r.body && (r.headers.get('content-type') || '').includes('text/event-stream')) {
                  const decoder = new TextDecoder();
                  const reader = r.body.getReader();
                  let sseBuf = '';
                  let fullRaw = '';
                  let fullReason = '';
                  let pendingSpeech = '';
                  let spokenAny = false;
                  while (true) {
                    if (hudBus.getSnapshot().generation !== genBefore) {
                      ctl.abort();
                      break;
                    }
                    const { done, value } = await reader.read();
                    if (done) break;
                    sseBuf += decoder.decode(value, { stream: true });
                    const lines = sseBuf.split(/\r?\n/);
                    sseBuf = lines.pop() ?? '';
                    for (const line of lines) {
                      const trimmed = line.trim();
                      if (!trimmed.startsWith('data:')) continue;
                      const payload = trimmed.slice(5).trim();
                      if (!payload || payload === '[DONE]') continue;
                      try {
                        const chunk = JSON.parse(payload) as {
                          choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>;
                        };
                        const delta = chunk?.choices?.[0]?.delta;
                        if (typeof delta?.reasoning_content === 'string') fullReason += delta.reasoning_content;
                        if (typeof delta?.content === 'string' && delta.content) {
                          fullRaw += delta.content;
                          pendingSpeech += delta.content;
                          const split = extractCompletedSentences(pendingSpeech, 6);
                          pendingSpeech = split.rest;
                          for (const sent of split.sentences) {
                            if (hudBus.getSnapshot().generation === genBefore) {
                              onSentence(sent);
                              spokenAny = true;
                            }
                          }
                        }
                      } catch {
                        /* ignore partial SSE JSON line */
                      }
                    }
                  }
                  const tailClean = parseHudReplyAndActions(pendingSpeech).cleanText;
                  if (spokenAny && tailClean && hudBus.getSnapshot().generation === genBefore) {
                    onSentence(tailClean);
                  }
                  const raw = fullRaw.trim();
                  const reasoning = fullReason.replace(/\s+/g, ' ').trim();
                  if (raw) {
                    const ms = Date.now() - t0;
                    lastUsedBrain = { lane: cand.lane, model: cand.model, label: cand.label, withVision, ts: Date.now() };
                    console.log(`[see:brain] model=${cand.model} vision=${withVision} think=${cand.enableThinking} stream=true spoken=${spokenAny} ms=${ms}`);
                    return { raw, reasoning, model: cand.model, ms, streamedSpoken: spokenAny };
                  }
                } else if (r.ok) {
                  const j = (await r.json().catch(() => ({}))) as {
                    choices?: Array<{ finish_reason?: string; message?: { content?: string; reasoning_content?: string } }>;
                  };
                  const choice0 = j?.choices?.[0];
                  const msgObj = choice0?.message;
                  const raw = String(msgObj?.content || '').trim();
                  const reasoning = String(msgObj?.reasoning_content || '').replace(/\s+/g, ' ').trim();
                  if (raw) {
                    const ms = Date.now() - t0;
                    lastUsedBrain = { lane: cand.lane, model: cand.model, label: cand.label, withVision, ts: Date.now() };
                    console.log(`[see:brain] model=${cand.model} vision=${withVision} think=${cand.enableThinking} reasonLen=${reasoning.length} ms=${ms}`);
                    return { raw, reasoning, model: cand.model, ms, streamedSpoken: false };
                  }
                  console.log(`[see:brain] empty_content model=${cand.model} attempt=${attempt + 1} finish=${String(choice0?.finish_reason || '')} reasonLen=${reasoning.length} ms=${Date.now() - t0}`);
                } else {
                  const errBody = await r.text().catch(() => '');
                  console.log(`[see:brain] fail model=${cand.model} status=${r.status} ms=${Date.now() - t0} body=${errBody.slice(0, 140)}`);
                }
              } catch (err) {
                console.log(`[see:brain] err model=${cand.model} ms=${Date.now() - t0} msg=${err instanceof Error ? err.message : String(err)}`);
                /* fall through to next dynamic candidate */
              } finally {
                clearTimeout(timer);
              }
            }
            return null;
          };

          const recentSubs = hudBus.getSnapshot().subtitles
            .filter((s) => s.id !== userSubtitle?.id && (s.role === 'user' || s.role === 'assistant'))
            .slice(-16);
          const activePersona = loadActivePersona();
          const asstSpeaker = typeof body?.assistantSpeaker === 'string' && body.assistantSpeaker.trim()
            ? body.assistantSpeaker.trim()
            : activePersona.name;

          const buildSystemPrompt = (
            obs: Awaited<ReturnType<typeof observeDesktop>> | null,
            watchContext: string,
            stepNum: number,
          ): string => {
            const marksText = obs && Array.isArray(obs.marks) && obs.marks.length > 0
              ? obs.marks.slice(0, 38).map((m) => `#${m.id} ${m.type}:${m.name}`).join('\n')
              : '';
            const lastAct = recentActions.length > 0 ? recentActions[recentActions.length - 1] : null;
            const recentActionHint = lastAct && Date.now() - lastAct.ts < 5 * 60 * 1000
              ? `上一轮动作：${lastAct.kind}「${lastAct.label}」坐标=(${lastAct.localX.toFixed(2)},${lastAct.localY.toFixed(2)}) ok=${lastAct.ok} changed=${String(lastAct.changed ?? 'unknown')}。若用户说“继续/偏了/不对/重试”，请结合红叉「上次」与当前画面直接纠正执行，不要反问“你想操作什么”。`
              : '若用户说“继续/再点/再来”，请直接延续上方对话任务立即执行，不要反问。';
            const modeLabel = cfg.mode === 'control'
              ? '键鼠操控（可看目标屏、鼠标点击/双击/右键/直线或圆弧拖动/滚动、全键盘按键/组合键/文本输入）'
              : '伴随只读（可看目标屏并画 box/circle/arrow 指引，不可点击；若要求代点请先圈出并简短提醒切到「鼠标操控」）';
            const taskMemoryBlock = formatTaskMemoryForPrompt(hudTaskMemory);
            const parts = [
              activePersona.personaText
                ? `【你的身份与人设（全端唯一真源，必须完全代入本人语气与性格）】\n${activePersona.personaText}\n（当前你在桌面悬浮陪伴模式下，请始终用你自己的口吻、关系感和情绪自然回应，绝不要像冷冰冰的客服或无感情的自动化工具。）`
                : `你是陪伴在用户桌面旁的 ${activePersona.name}。请用自然亲切的口吻回应，不要像冷冰冰的工具。`,
              activePersona.recentMemories
                ? `【近期共同记忆】\n${activePersona.recentMemories}`
                : '',
              `【当前桌面状态（第 ${stepNum} 步）】当前模式：${modeLabel}。`,
              taskMemoryBlock,
              '你可以看到用户的全部多屏桌面（不只是 TARS-CONNECT 控制台），绝不要说“只能在当前界面/控制台操作”。',
              '回复风格：用你自己的口吻说 1–2 句自然口语（简短不啰嗦，尽量不超过 28 字），不要用 Markdown/星号，不要在中英文或数字间加多余空格（写“B站视频”）。',
              obs?.imageBase64
                ? (marksText
                    ? '截图已叠加青色 UIA 编号框 [1..N] 与 0.1–0.9 坐标标尺；若存在红叉「上次」，代表上次点击的位置。'
                    : '截图为当前应用/游戏窗口高清裁剪图，边缘标有 0.1–0.9 坐标标尺；若存在红叉「上次」，代表上次点击的位置。面对游戏或画布画面时，动手前务必先分辨三类元素：① 角色当前站立的可走路面；② 带圆点/把手/滑槽/高光的可交互机关（注意角色站在机关上时机关通常无法移动，需先移开角色）；③ 不可走的背景与空隙。')
                : '',
              cfg.mode === 'control'
                ? '动作标签（放句尾，必须精准）：\n' +
                  '1) 全键盘操控：单键 [[ACTION:{"kind":"key","key":"space","label":"播放/暂停"}]]（支持 a-z / 0-9 / f1-f12 / shift / ctrl / alt / space / enter / esc / tab / backspace / delete / left / right / up / down / pageup / pagedown / home / end），组合键 {"kind":"hotkey","combo":"ctrl+l","label":"地址栏"}（支持 ctrl+l/t/w/f/a/c/v/x/z/y/s/r/tab、alt+left/right/tab 等），输入文字 {"kind":"type","text":"关键词","submit":true,"label":"输入"}。\n' +
                  '2) 若目标在下方编号列表里，必须优先用编号点击（最精准）：[[ACTION:{"kind":"mark","id":12,"label":"目标名"}]]。\n' +
                  '3) 无编号区域（如桌面图标/视频画面/游戏按钮）用标尺比例点击：打开桌面图标或文件必须用双击 [[ACTION:{"kind":"dclick","x":0.42,"y":0.68,"label":"图标名"}]]，普通按钮用 click；若下方无编号列表严禁编造 mark #N。\n' +
                  '4) 直线拖动用 {"kind":"drag","x":0.3,"y":0.5,"toX":0.7,"toY":0.5,"label":"拖动"}；旋转机关/轮盘（如纪念碑谷转轮）必须用圆弧拖动：[[ACTION:{"kind":"arc","cx":0.42,"cy":0.55,"radius":0.08,"startDeg":0,"sweepDeg":90,"label":"顺时针转90度"}]]（sweepDeg 正数顺时针、负数逆时针）。\n' +
                  '5) 微调上次点击用 {"kind":"nudge","dx":0.04,"dy":0,"label":"向右微调"}；滚动 {"kind":"scroll","delta":-480,"label":"向下滚动"}；输入 {"kind":"type","text":"关键词","submit":true,"label":"输入"}；等待动画完成用 {"kind":"wait","ms":450,"label":"等人物走完"}。当前鼠标模式：' + (hudBus.getConfig().cursorMode === 'user' ? '你的鼠标（真实指针，操作后不弹回，最兼容游戏与悬停）' : '她的鼠标（虚拟准星，操作后弹回原位，不抢用户指针）') + '；若发现点击/拖动没生效或需要保留悬停，可用 {"kind":"cursor_mode","mode":"user","label":"切用真实鼠标"}（或 "ai" 切回虚拟鼠标）。\n' +
                  '6) 连续精细操作（Action Chunking）：如果一眼能看出连续几步（例如：先圆弧转90°→等400ms→点平台→点楼梯），**直接在同一条回复里按顺序输出多条 [[ACTION:...]]（最多 6 条）**，系统会毫秒级连贯执行，不必每点一下都停下来重问。\n' +
                  '7) 语音识别若有同音错字（如把屏幕上的“纪念碑谷”听成“纪念碑组”），直接结合画面纠错执行；若用户要求发 QQ 消息、查深度记忆/知识库/余额、改代码或调用主脑工具，先简短口语回应再附 [[DELEGATE:{"task":"具体任务"}]] 转交主脑。\n' +
                  '8) 若执行完本批动作后仍需看新画面继续下一步，在最后一条 JSON 中加 "continue":true；你还可以完全自主控制给用户看的字幕框：挪位置 [[CAPTION_POS:top-left]]（可选 top-left / top-right / bottom-left / bottom-center / bottom-right），调字号或显示 [[CAPTION_STYLE:{"fontSize":17}]]（范围 12–22），觉得不需要继续挂字幕时发送 [[CAPTION_HIDE]]（新回复会自动重新显示）。'
                : '指向/圈选控件时可在句尾附加 [[ACTION:{"kind":"circle","x":0.42,"y":0.68,"label":"目标"}]]（或 box/arrow/highlight）。',
              recentActionHint,
              obs?.window?.title ? `目标窗口：${obs.window.title}` : '',
              marksText ? `可点编号列表：\n${marksText}` : '',
              watchContext || '',
            ].filter(Boolean);
            return parts.join('\n');
          };

          const maxSteps = cfg.mode === 'control' && wantsVisualOrAct ? 6 : 1;
          let stepFeedback: string | null = null;
          let lastObs: Awaited<ReturnType<typeof observeDesktop>> | null = null;
          let loopMessages: Array<{ role: string; content: unknown }> = [];
          let streamedSpeechUsed = false;
          let lastSpokenReply = '';
          let consecutiveNoChange = 0;
          let lastSideEffectSig = '';
          const streamedSpeechChunks: unknown[] = [];
          let streamedSubtitle: SubtitleItem | null = null;
          activeTurnInflight = true;
          try {
          if (autoEsc.escalate) {
            hudBus.pushTrace({ step: 1, kind: 'loop', summary: `命中主脑任务(${autoEsc.reason})，先口语响应并转交 DSH 主脑`, ok: true });
            const bridgeAck = '好，我切主脑帮你处理一下，稍等。';
            if (cfg.autoSpeakReplies !== false) {
              const q = hudBus.enqueueAssistantSpeech(bridgeAck, { speaker: asstSpeaker });
              streamedSpeechUsed = true;
              streamedSubtitle = q.subtitle;
              if (Array.isArray(q.chunks)) streamedSpeechChunks.push(...q.chunks);
            } else {
              hudBus.pushSubtitle({ role: 'assistant', speaker: asstSpeaker, text: bridgeAck });
            }
          }
          let didForceActionRetry = false;
          for (let step = 1; step <= maxSteps && !autoEsc.escalate; step++) {
            if (hudBus.getSnapshot().generation !== genBefore) break;
            let obs: Awaited<ReturnType<typeof observeDesktop>> | null = null;
            let watchContext = '';

            if (cfg.attachWatchContext !== false) {
              if (wantsVisualOrAct) {
                const screenIdx = pickScreenIndexByHint(monitorIntent.screenHint);
                const effScope = screenIdx !== undefined ? 'screen' : monitorIntent.scope;
                const effHint = monitorIntent.windowHint || '';
                const canReuseWarm =
                  step === 1 &&
                  cfg.mode !== 'control' &&
                  !isCorrection &&
                  screenIdx === undefined &&
                  warmObsCache !== null &&
                  Date.now() - warmObsCache.ts <= 2200 &&
                  warmObsCache.scope === effScope &&
                  warmObsCache.windowHint === effHint;
                if (canReuseWarm && warmObsCache) {
                  obs = warmObsCache.obs;
                } else {
                  hudBus.setStatus(step === 1 ? 'observing' : 'retrying', step === 1 ? '看屏中…' : `重看第${step}步…`);
                  const showLastClick = (isCorrection || step > 1) && lastPointerAct
                    ? { x: lastPointerAct.localX, y: lastPointerAct.localY, vsX: lastPointerAct.vsX, vsY: lastPointerAct.vsY }
                    : null;
                  obs = await observeDesktop({
                    maxWidth: 1600,
                    quality: 88,
                    scope: effScope,
                    windowHint: monitorIntent.windowHint,
                    screenIndex: screenIdx,
                    maxMarks: 42,
                    lastClick: showLastClick,
                  }).catch(() => null);
                }
                if (obs && obs.ok) {
                  lastObs = obs;
                  warmObsCache = { obs, scope: effScope, windowHint: effHint, ts: Date.now() };
                  if (obs.imageBase64) {
                    recordFrame(obs.imageBase64, effHint);
                    hudObserveCountSinceCompact += 1;
                    if (hudObserveCountSinceCompact >= 8) scheduleIdleAotCompact(true);
                  }
                  if (Array.isArray(obs.screens) && obs.screens.length > 0) {
                    lastObservedScreens = [...obs.screens];
                  }
                  // Optional external OmniParser V2 mark augmentation (detects non-UIA video player / icon buttons)
                  if (cfg.cuaBackend === 'omniparser-http' && obs.imageBase64) {
                    const opEp = (cfg.cuaEndpoint || 'http://127.0.0.1:8000').replace(/\/+$/, '');
                    const opCtl = new AbortController();
                    const opTimer = setTimeout(() => opCtl.abort(), 4500);
                    try {
                      const opResp = await fetch(`${opEp}/parse/`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ base64_image: obs.imageBase64 }),
                        signal: opCtl.signal,
                      });
                      if (opResp.ok) {
                        const opJson = (await opResp.json().catch(() => ({}))) as { parsed_content_list?: ExternalParsedElement[] };
                        if (Array.isArray(opJson.parsed_content_list) && opJson.parsed_content_list.length > 0) {
                          const merged = mergeExternalMarks(obs.marks || [], opJson.parsed_content_list, obs.rect, obs.vs, 60);
                          obs = { ...obs, marks: merged, markCount: merged.length };
                        }
                      }
                    } catch {
                      /* fallback cleanly to built-in UIA marks */
                    } finally {
                      clearTimeout(opTimer);
                    }
                  }
                  if (obs.imageBase64) hasScreenFrame = true;
                  const winShort = String(obs.window?.title || '').slice(0, 32);
                  console.log(`[see:observe] step=${step} scope=${obs.scope} marks=${obs.markCount ?? 0} win="${winShort}"`);
                  hudBus.pushTrace({
                    step,
                    kind: 'observe',
                    summary: `看屏(${obs.scope}) · ${obs.markCount ?? 0}个编号框 · ${winShort || '无窗口标题'}`,
                    ok: true,
                  });
                }
              } else if (step === 1) {
                try {
                  const w = (await seeWatch()) as { running?: boolean; lastCaption?: string; events?: Array<{ text?: string; summary?: string }> } | null;
                  if (w && w.running) {
                    const evs = Array.isArray(w.events) ? w.events.slice(-2) : [];
                    const lines = evs.map((e) => String(e?.summary || e?.text || '').trim()).filter(Boolean);
                    if (w.lastCaption) lines.push(String(w.lastCaption).trim());
                    if (lines.length > 0) watchContext = `陪看动态：${lines.join(' / ').slice(0, 260)}`;
                  }
                } catch {
                  watchContext = '';
                }
              }
            }

            const sysPrompt = buildSystemPrompt(obs, watchContext, step);
            const liveSuppNow = pendingSupplements.length > 0
              ? `\n【用户刚刚补充的实时提示（务必优先采纳）】：${pendingSupplements.splice(0, pendingSupplements.length).join('；')}`
              : '';
            const userPrompt = (step === 1 ? text : (stepFeedback || '请检查当前画面并继续下一步，已完成则简短说明不再输出 ACTION。')) + liveSuppNow;
            const wantsTemporal = step === 1 && /(刚才|刚刚|前面|镜头|发生了|剧情|怎么了|转场|动作|电影|视频|游戏|这关|变化)/.test(text);
            const priorFrames = wantsTemporal
              ? recentFrames.filter((f) => Date.now() - f.ts >= 1500 && Date.now() - f.ts <= 30_000).slice(-2)
              : [];
            const userContent = obs?.imageBase64
              ? [
                  {
                    type: 'text',
                    text: priorFrames.length > 0
                      ? `${userPrompt}\n（已附带按时间顺序排列的前 ${priorFrames.length} 帧历史画面与最后 1 张当前高清帧）`
                      : userPrompt,
                  },
                  ...priorFrames.map((f) => ({
                    type: 'image_url',
                    image_url: { url: `data:image/jpeg;base64,${f.b64}` },
                  })),
                  { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${obs.imageBase64}` } },
                ]
              : userPrompt;

            if (step === 1) {
              loopMessages = [
                { role: 'system', content: sysPrompt },
                ...recentSubs.map((s) => ({
                  role: s.role === 'assistant' ? 'assistant' : 'user',
                  content: s.text,
                })),
                { role: 'user', content: userContent },
              ];
            } else {
              // Keep history concise: update system prompt with fresh marks/window and append fresh screenshot feedback
              loopMessages[0] = { role: 'system', content: sysPrompt };
              loopMessages.push({ role: 'user', content: userContent });
              if (loopMessages.length > 22) {
                loopMessages = [loopMessages[0], ...loopMessages.slice(-18)];
              }
            }

            hudBus.setStatus('thinking', `思考中(${step})…`);
            const enableStreamTts = step === 1 && cfg.mode !== 'control' && cfg.autoSpeakReplies !== false;
            const brainRes = await callVisionBrain(
              loopMessages,
              Boolean(obs?.imageBase64),
              needsThinking || step > 1,
              enableStreamTts
                ? (sent) => {
                    const q = hudBus.enqueueAssistantSpeech(sent, { speaker: asstSpeaker });
                    streamedSpeechUsed = true;
                    streamedSubtitle = q.subtitle;
                    if (Array.isArray(q.chunks)) streamedSpeechChunks.push(...q.chunks);
                  }
                : undefined,
            );
            if (!brainRes) {
              console.log(`[see:brain] step=${step} returned null (interrupted=${hudBus.getSnapshot().generation !== genBefore})`);
              hudBus.pushTrace({ step, kind: 'brain', summary: '模型无返回（可能超时或被打断）', ok: false });
              break;
            }
            brainLane = 'local-fast';
            const capPosMatch = brainRes.raw.match(/\[\[CAPTION_POS:(top-left|top-right|bottom-left|bottom-center|bottom-right)\]\]/i);
            if (capPosMatch) {
              try {
                const posFilePath = path.join(hudRepoRoot, 'user-data', 'live-hud-pos.json');
                let existingPos: Record<string, unknown> = {};
                if (existsSync(posFilePath)) {
                  existingPos = JSON.parse(readFileSync(posFilePath, 'utf8')) as Record<string, unknown>;
                }
                writeFileSync(posFilePath, JSON.stringify({ ...existingPos, captionAnchor: capPosMatch[1].toLowerCase() }), 'utf8');
              } catch {
                /* best-effort caption anchor */
              }
            }
            const parsed = parseHudReplyAndActions(applyCaptionDirectives(brainRes.raw).replace(/\[\[CAPTION_POS:[^\]]+\]\]/gi, ''));
            const combinedThink = [brainRes.reasoning, parsed.thinking].filter(Boolean).join(' ').slice(0, 400);
            hudBus.pushTrace({
              step,
              kind: 'brain',
              model: brainRes.model,
              ms: brainRes.ms,
              summary: parsed.actions.length > 0
                ? `${brainRes.model} (${brainRes.ms}ms) → ${parsed.actions[0].kind}${parsed.actions[0].id ? ` #${parsed.actions[0].id}` : parsed.actions[0].key ? ` ${parsed.actions[0].key}` : ''}`
                : `${brainRes.model} (${brainRes.ms}ms) → 纯回复`,
              ...(combinedThink ? { think: combinedThink } : {}),
              ok: true,
            });
            if (parsed.cleanText) {
              replyText = parsed.cleanText;
              // Speak & show each step's narration immediately in control mode (including step 2+ self-checks)
              if (cfg.mode === 'control' && !parsed.delegate && parsed.cleanText !== lastSpokenReply) {
                lastSpokenReply = parsed.cleanText;
                if (cfg.autoSpeakReplies !== false) {
                  const q = hudBus.enqueueAssistantSpeech(parsed.cleanText, { speaker: asstSpeaker });
                  streamedSpeechUsed = true;
                  streamedSubtitle = q.subtitle;
                  if (Array.isArray(q.chunks)) streamedSpeechChunks.push(...q.chunks);
                } else {
                  streamedSubtitle = hudBus.pushSubtitle({ role: 'assistant', speaker: asstSpeaker, text: parsed.cleanText });
                  streamedSpeechUsed = true;
                }
              }
            }
            loopMessages.push({ role: 'assistant', content: brainRes.raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim() });
            if (parsed.delegate) {
              delegateRequest = parsed.delegate;
              hudBus.pushTrace({ step, kind: 'loop', summary: `System 1 主动转交主脑：${parsed.delegate.task.slice(0, 40)}`, ok: true });
              if (parsed.cleanText && !streamedSpeechUsed) {
                if (cfg.autoSpeakReplies !== false) {
                  const q = hudBus.enqueueAssistantSpeech(parsed.cleanText, { speaker: asstSpeaker });
                  streamedSpeechUsed = true;
                  streamedSubtitle = q.subtitle;
                  if (Array.isArray(q.chunks)) streamedSpeechChunks.push(...q.chunks);
                } else {
                  hudBus.pushSubtitle({ role: 'assistant', speaker: asstSpeaker, text: parsed.cleanText });
                }
              }
              replyText = '';
              break;
            }

            if (parsed.actions.length === 0) {
              // Guard against VLM imitating prior spoken replies ("好，点..." / "明白，我来。先让小人去踩...") without emitting [[ACTION:...]] on step 1
              const promisedAction = /(好[，,！!]|明白|我|帮你|来|这就|马上|先|再).{0,16}(点|去踩|踩|走|移|挪|去点|按|按住|转|旋|拖|划|推|拉|退|进|播|暂停|滚|输|切|双击|右键|打开|解开)/.test(parsed.cleanText);
              const userWantsAct = isCorrection || /(点一下|点过去|直接点|点播放|播放|暂停|继续|双击|右键|滚|转|操作|试试|打开|往回|退|拖|按|通关|过关|解开|帮我玩|你来玩|来玩|去踩|压力板|机关|转盘|转杆|握把)/.test(text);
              if (step === 1 && cfg.mode === 'control' && wantsVisualOrAct && !didForceActionRetry && step < maxSteps && (promisedAction || userWantsAct)) {
                didForceActionRetry = true;
                console.log(`[see:loop] step=${step}->${step + 1} reason=missing_action_tag`);
                hudBus.pushTrace({
                  step: step + 1,
                  kind: 'loop',
                  summary: '口头答应但漏发 ACTION 标签，自动强制补发',
                  ok: true,
                });
                stepFeedback = '你刚才只说了口语，漏掉了 [[ACTION:{...}]] 执行标签！请立刻根据截图输出真实操作：游戏里让角色走过去直接 click 目标平台/压力板，旋转机关用 arc（填准圆心和握把半径），播放/暂停用 key space，或使用编号 mark #N。不要只说不做。';
                await new Promise((r) => setTimeout(r, 60));
                continue;
              }
              break;
            }
            const batchActions = parsed.actions.slice(0, 6);
            let lastActInBatch = batchActions[batchActions.length - 1];
            let stepChanged: boolean | undefined;
            let stepDiff = 0;
            let stepSummary = '';
            let spokenSummary = '';
            let stepOk = false;
            let stepError = '';
            let requestedContinue = false;
            let requestedReobserve = false;
            let explicitDone = false;

            for (let ai = 0; ai < batchActions.length; ai++) {
            const act = batchActions[ai];
            const isLastInBatch = ai === batchActions.length - 1;
            const doVerify = isLastInBatch;
            if (act.kind === 'done') { requestedContinue = false; explicitDone = true; break; }
            if (act.continue === true) requestedContinue = true;
            // HUD-01: Re-check live generation and control mode BEFORE EVERY micro-action in the batch.
            const liveGen = hudBus.getSnapshot().generation;
            const liveMode = hudBus.getConfig().mode;
            if (liveGen !== genBefore) {
              console.log(`[see:action] step=${step}.${ai + 1} aborted_interrupted gen=${liveGen}!=${genBefore}`);
              break;
            }
            const canControlNow = () =>
              hudBus.getSnapshot().generation === genBefore &&
              hudBus.getConfig().mode === 'control' &&
              isDesktopGateAllowed() &&
              readCurrentSlotId() === slotBefore;
            const isInputAction =
              act.kind === 'key' || act.kind === 'hotkey' || act.kind === 'type' ||
              act.kind === 'scroll' || act.kind === 'drag' || act.kind === 'arc' || act.kind === 'click' ||
              act.kind === 'dclick' || act.kind === 'rclick' || act.kind === 'mark' || act.kind === 'nudge';
            if (isInputAction && !canControlNow()) {
              console.log(`[see:action] step=${step}.${ai + 1} blocked_not_control_or_gate mode=${liveMode} kind=${act.kind}`);
              break;
            }
            if (act.kind === 'wait') {
              const waitMs = Math.max(80, Math.min(2500, Math.round(Number(act.ms) || 400)));
              hudBus.setStatus('acting', act.label || `等待 ${waitMs}ms`);
              await new Promise((r) => setTimeout(r, waitMs));
              stepOk = true;
              continue;
            }
            if (act.kind === 'screenshot' || act.kind === 'observe') {
              requestedReobserve = true;
              break;
            }

            const capRect: ScreenRect | null = obs?.rect || lastObs?.rect || null;
            const capVs: ScreenRect | null = obs?.vs || lastObs?.vs || null;
            const focusHwnd = obs?.window?.hwnd || lastObs?.window?.hwnd || null;
            const label = act.label || act.kind;
            stepChanged = undefined;
            stepDiff = 0;
            stepSummary = '';
            spokenSummary = '';
            stepOk = false;
            stepError = '';

            if (act.kind === 'key' && canControlNow() && act.key) {
              hudBus.setStatus('acting', `按键 ${act.key}`);
              const dr = await performDesktopKey(act.key, { verify: doVerify, focusHwnd, screenRect: capRect });
              stepOk = Boolean(dr.ok);
              stepError = String(dr.error || '');
              stepChanged = dr.changed;
              stepDiff = Number(dr.diffRatio ?? 0);
              stepSummary = `按键 ${act.key} (${label})`;
              const keyPhrase: Record<string, string> = {
                space: '帮你按了空格', enter: '帮你按了回车', esc: '帮你按了退出键',
                left: '往回快退了一点', right: '往后快进了一点', m: '帮你切换了静音',
                f: '帮你切换了全屏', k: '帮你切换了播放状态', pageup: '向上翻了一页', pagedown: '向下翻了一页',
              };
              spokenSummary = keyPhrase[act.key] || '好，帮你按好了';
              executedAction = { kind: 'key', key: act.key, ok: stepOk, changed: dr.changed, diffRatio: stepDiff };
              recordAction({ kind: `key:${act.key}`, label, localX: 0.5, localY: 0.5, vsX: 0.5, vsY: 0.5, ok: stepOk, changed: dr.changed, ts: Date.now() });
              console.log(`[see:action] step=${step} key=${act.key} ok=${stepOk} changed=${dr.changed} diff=${stepDiff}`);
            } else if (act.kind === 'hotkey' && canControlNow() && act.combo) {
              const dr = await performDesktopHotkey(act.combo, { verify: true, focusHwnd, screenRect: capRect });
              stepOk = Boolean(dr.ok);
              stepError = String(dr.error || '');
              stepChanged = dr.changed;
              stepDiff = Number(dr.diffRatio ?? 0);
              stepSummary = `组合键 ${act.combo} (${label})`;
              spokenSummary = '好，帮你操作好了';
              executedAction = { kind: 'hotkey', combo: act.combo, ok: stepOk, changed: dr.changed, diffRatio: stepDiff };
              recordAction({ kind: `hotkey:${act.combo}`, label, localX: 0.5, localY: 0.5, vsX: 0.5, vsY: 0.5, ok: stepOk, changed: dr.changed, ts: Date.now() });
              console.log(`[see:action] step=${step} hotkey=${act.combo} ok=${stepOk} changed=${dr.changed} diff=${stepDiff}`);
            } else if (act.kind === 'type' && canControlNow() && act.text) {
              const dr = await performDesktopType(act.text, { submit: act.submit === true, verify: true, focusHwnd, screenRect: capRect });
              stepOk = Boolean(dr.ok);
              stepError = String(dr.error || '');
              stepChanged = dr.changed;
              stepDiff = Number(dr.diffRatio ?? 0);
              stepSummary = `输入文本(${act.text.length}字${act.submit ? '+回车' : ''})`;
              spokenSummary = act.submit ? '好，帮你输好并发送了' : '好，帮你输好了';
              executedAction = { kind: 'type', length: act.text.length, submit: act.submit === true, ok: stepOk, changed: dr.changed, diffRatio: stepDiff };
              recordAction({ kind: 'type', label, localX: 0.5, localY: 0.5, vsX: 0.5, vsY: 0.5, ok: stepOk, changed: dr.changed, ts: Date.now() });
              console.log(`[see:action] step=${step} type len=${act.text.length} ok=${stepOk} changed=${dr.changed} diff=${stepDiff}`);
            } else if (act.kind === 'cursor_mode') {
              const cm = setCursorModeFromAgent((act as { mode?: unknown }).mode);
              stepOk = cm.ok;
              stepError = String(cm.error || '');
              stepSummary = cm.ok ? `切换鼠标模式 → ${cm.mode === 'user' ? '真实鼠标' : '虚拟鼠标'}` : '切换鼠标模式失败';
              spokenSummary = cm.ok ? (cm.mode === 'user' ? '我直接用你的鼠标试试' : '好，我切回自己的鼠标了') : '';
              executedAction = { kind: 'cursor_mode', mode: cm.mode, ok: cm.ok };
            } else if (act.kind === 'scroll' && canControlNow()) {
              const delta = Number.isFinite(act.delta) ? Number(act.delta) : -480;
              const centerMapped = mapLocalToVirtualScreen(0.5, 0.5, capRect, capVs);
              const dr = await performDesktopScroll(delta, { x: centerMapped.vsX, y: centerMapped.vsY, verify: true, focusHwnd, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
              stepOk = Boolean(dr.ok);
              stepError = String(dr.error || '');
              stepChanged = dr.changed;
              stepDiff = Number(dr.diffRatio ?? 0);
              stepSummary = `滚动 ${delta}`;
              spokenSummary = delta < 0 ? '好，往下滚了一点' : '好，往上滚了一点';
              executedAction = { kind: 'scroll', delta, ok: stepOk, changed: dr.changed, diffRatio: stepDiff };
              recordAction({ kind: 'scroll', label, localX: 0.5, localY: 0.5, vsX: centerMapped.vsX, vsY: centerMapped.vsY, ok: stepOk, changed: dr.changed, ts: Date.now() });
              console.log(`[see:action] step=${step} scroll=${delta} ok=${stepOk} changed=${dr.changed} diff=${stepDiff}`);
            } else if (act.kind === 'arc' && canControlNow() && Number.isFinite(act.cx) && Number.isFinite(act.cy)) {
              const centerM = mapLocalToVirtualScreen(Number(act.cx), Number(act.cy), capRect, capVs);
              const rad = Number.isFinite(act.radius) ? Number(act.radius) : 0.08;
              const startD = Number.isFinite(act.startDeg) ? Number(act.startDeg) : 0;
              const sweepD = Number.isFinite(act.sweepDeg) ? Number(act.sweepDeg) : 90;
              hudBus.setStatus('acting', label || `旋转 ${sweepD}°`);
              hudBus.setReticle({ kind: 'circle', x: centerM.vsX, y: centerM.vsY, label: label || `旋转 ${sweepD}°` });
              await new Promise((r) => setTimeout(r, 60));
              if (!canControlNow()) break;
              const dr = await performDesktopArcDrag(centerM.vsX, centerM.vsY, rad, startD, sweepD, { verify: true, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
              stepOk = Boolean(dr.ok);
              stepError = String(dr.error || '');
              stepChanged = dr.changed;
              stepDiff = Number(dr.diffRatio ?? 0);
              stepSummary = `圆弧旋转 (${Number(act.cx).toFixed(2)},${Number(act.cy).toFixed(2)}) r=${rad.toFixed(2)} ${sweepD}°`;
              spokenSummary = '好，帮你转过去了';
              executedAction = { kind: 'arc', cx: centerM.vsX, cy: centerM.vsY, radius: rad, startDeg: startD, sweepDeg: sweepD, ok: stepOk, changed: dr.changed, diffRatio: stepDiff };
              recordAction({ kind: 'arc', label, localX: Number(act.cx), localY: Number(act.cy), vsX: centerM.vsX, vsY: centerM.vsY, ok: stepOk, changed: dr.changed, ts: Date.now() });
              console.log(`[see:action] step=${step} arc sweep=${sweepD} ok=${stepOk} changed=${dr.changed} diff=${stepDiff}`);
            } else if (act.kind === 'drag' && canControlNow() && Number.isFinite(act.x) && Number.isFinite(act.y) && Number.isFinite(act.toX) && Number.isFinite(act.toY)) {
              const fromM = mapLocalToVirtualScreen(Number(act.x), Number(act.y), capRect, capVs);
              const toM = mapLocalToVirtualScreen(Number(act.toX), Number(act.toY), capRect, capVs);
              hudBus.setStatus('acting', label || '拖动');
              hudBus.setReticle({ kind: 'arc_drag', x: fromM.vsX, y: fromM.vsY, toX: toM.vsX, toY: toM.vsY, label });
              await new Promise((r) => setTimeout(r, 75));
              if (!canControlNow()) break;
              const dr = await performDesktopDrag(fromM.vsX, fromM.vsY, toM.vsX, toM.vsY, { verify: true, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
              stepOk = Boolean(dr.ok);
              stepError = String(dr.error || '');
              stepChanged = dr.changed;
              stepDiff = Number(dr.diffRatio ?? 0);
              stepSummary = `拖动 (${Number(act.x).toFixed(2)},${Number(act.y).toFixed(2)})→(${Number(act.toX).toFixed(2)},${Number(act.toY).toFixed(2)})`;
              spokenSummary = '好，帮你拖过去了';
              executedAction = { kind: 'drag', x: fromM.vsX, y: fromM.vsY, toX: toM.vsX, toY: toM.vsY, ok: stepOk, changed: dr.changed, diffRatio: stepDiff };
              recordAction({ kind: 'drag', label, localX: Number(act.toX), localY: Number(act.toY), vsX: toM.vsX, vsY: toM.vsY, ok: stepOk, changed: dr.changed, ts: Date.now() });
              console.log(`[see:action] step=${step} drag ok=${stepOk} changed=${dr.changed} diff=${stepDiff}`);
            } else if (act.kind === 'mark' && Number.isFinite(act.id) && obs?.marks) {
              const targetMark = obs.marks.find((m) => m.id === Math.round(Number(act.id)));
              if (targetMark) {
                if (canControlNow()) {
                  hudBus.setStatus('acting', `点击 #${targetMark.id}`);
                  hudBus.setReticle({ kind: 'click', x: targetMark.vsX, y: targetMark.vsY, label: `${targetMark.id}:${targetMark.name}` });
                  await new Promise((r) => setTimeout(r, 85));
                  if (!canControlNow()) break;
                  let dr = await performDesktopClick('click', targetMark.vsX, targetMark.vsY, { verify: true, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
                  let method = 'sendinput';
                  if (dr.ok && dr.changed === false && canControlNow()) {
                    const inv = await performDesktopInvokePoint(targetMark.vsX, targetMark.vsY, { verify: true, screenRect: capRect });
                    if (inv.ok) {
                      dr = inv;
                      method = 'uia_invoke_fallback';
                    }
                  }
                  stepOk = Boolean(dr.ok);
                  stepError = String(dr.error || '');
                  stepChanged = dr.changed;
                  stepDiff = Number(dr.diffRatio ?? 0);
                  stepSummary = `编号点击 #${targetMark.id}「${targetMark.name}」(${method})`;
                  spokenSummary = targetMark.name ? `好，帮你点了${targetMark.name}` : '好，帮你点了';
                  executedAction = { kind: 'mark', id: targetMark.id, method, localX: targetMark.cx, localY: targetMark.cy, x: targetMark.vsX, y: targetMark.vsY, ok: stepOk, changed: dr.changed, diffRatio: stepDiff };
                  recordAction({ kind: 'mark', label: targetMark.name, localX: targetMark.cx, localY: targetMark.cy, vsX: targetMark.vsX, vsY: targetMark.vsY, ok: stepOk, changed: dr.changed, ts: Date.now() });
                  console.log(`[see:action] step=${step} mark=#${targetMark.id} method=${method} local=(${targetMark.cx.toFixed(3)},${targetMark.cy.toFixed(3)}) ok=${stepOk} changed=${dr.changed} diff=${stepDiff}`);
                } else {
                  hudBus.setReticle({ kind: 'box', x: targetMark.vsX - (targetMark.w * 0.25), y: targetMark.vsY - (targetMark.h * 0.25), w: 0.06, h: 0.05, label: targetMark.name });
                  executedAction = { kind: 'box_fallback', id: targetMark.id, ok: true };
                  stepOk = true;
                }
              }
            } else if (act.kind === 'nudge' && canControlNow() && lastPointerAct) {
              const nx = Math.max(0.01, Math.min(0.99, lastPointerAct.localX + (Number.isFinite(act.dx) ? Number(act.dx) : 0)));
              const ny = Math.max(0.01, Math.min(0.99, lastPointerAct.localY + (Number.isFinite(act.dy) ? Number(act.dy) : 0)));
              const mapped = mapLocalToVirtualScreen(nx, ny, capRect, capVs);
              hudBus.setReticle({ kind: 'click', x: mapped.vsX, y: mapped.vsY, label });
              const dr = await performDesktopClick('click', mapped.vsX, mapped.vsY, { verify: true, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
              stepOk = Boolean(dr.ok);
              stepError = String(dr.error || '');
              stepChanged = dr.changed;
              stepDiff = Number(dr.diffRatio ?? 0);
              stepSummary = `微调点击 (${nx.toFixed(2)},${ny.toFixed(2)})`;
              spokenSummary = '好，挪过去再点了一下';
              executedAction = { kind: 'nudge', localX: nx, localY: ny, x: mapped.vsX, y: mapped.vsY, ok: stepOk, changed: dr.changed, diffRatio: stepDiff };
              recordAction({ kind: 'nudge', label, localX: nx, localY: ny, vsX: mapped.vsX, vsY: mapped.vsY, ok: stepOk, changed: dr.changed, ts: Date.now() });
              console.log(`[see:action] step=${step} nudge local=(${nx.toFixed(3)},${ny.toFixed(3)}) ok=${stepOk} changed=${dr.changed} diff=${stepDiff}`);
            } else if (Number.isFinite(act.x) && Number.isFinite(act.y)) {
              const nx = Math.max(0, Math.min(1, Number(act.x)));
              const ny = Math.max(0, Math.min(1, Number(act.y)));
              const mapped = mapLocalToVirtualScreen(nx, ny, capRect, capVs);
              if (act.kind === 'click' || act.kind === 'dclick' || act.kind === 'rclick') {
                if (cfg.mode === 'control') {
                  // Optional UI-TARS specialist grounding refinement on raw pixel clicks
                  let targetNx = nx;
                  let targetNy = ny;
                  if (cfg.cuaBackend === 'ui-tars-http' && obs?.imageBase64 && (act.kind === 'click' || act.kind === 'dclick')) {
                    const utEp = (cfg.cuaEndpoint || 'http://127.0.0.1:8010/v1').replace(/\/+$/, '');
                    const utCtl = new AbortController();
                    const utTimer = setTimeout(() => utCtl.abort(), 6000);
                    try {
                      const utResp = await fetch(`${utEp}/chat/completions`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          messages: [{
                            role: 'user',
                            content: [
                              { type: 'text', text: `请输出要点击的目标「${label}」的精确坐标，格式：click(start_box='(x,y)')，范围 0-1000。` },
                              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${obs.imageBase64}` } },
                            ],
                          }],
                          max_tokens: 64,
                          temperature: 0,
                        }),
                        signal: utCtl.signal,
                      });
                      if (utResp.ok) {
                        const utJson = (await utResp.json().catch(() => ({}))) as { choices?: Array<{ message?: { content?: string } }> };
                        const pt = parseUiTarsPoint(String(utJson?.choices?.[0]?.message?.content || ''));
                        if (pt) {
                          targetNx = pt.x;
                          targetNy = pt.y;
                        }
                      }
                    } catch {
                      /* fallback cleanly to 35B coordinates */
                    } finally {
                      clearTimeout(utTimer);
                    }
                  }
                  const finalMapped = mapLocalToVirtualScreen(targetNx, targetNy, capRect, capVs);
                  const rKind = act.kind === 'dclick' ? 'double_click' : 'click';
                  hudBus.setStatus('acting', label);
                  hudBus.setReticle({ kind: rKind, x: finalMapped.vsX, y: finalMapped.vsY, label });
                  await new Promise((r) => setTimeout(r, 85));
                  if (!canControlNow()) break;
                  const dr = await performDesktopClick(act.kind, finalMapped.vsX, finalMapped.vsY, { verify: doVerify, screenRect: capRect, restoreCursor: shouldRestoreCursor() });
                  stepOk = Boolean(dr.ok);
                  stepError = String(dr.error || '');
                  stepChanged = dr.changed;
                  stepDiff = Number(dr.diffRatio ?? 0);
                  stepSummary = `${act.kind} (${targetNx.toFixed(2)},${targetNy.toFixed(2)})「${label}」`;
                  const cleanSpokenLbl = /^[a-z]+$/i.test(label) ? '' : label;
                  spokenSummary = act.kind === 'dclick'
                    ? (cleanSpokenLbl ? `好，双击了${cleanSpokenLbl}` : '好，帮你双击了')
                    : act.kind === 'rclick'
                      ? (cleanSpokenLbl ? `好，右键点了${cleanSpokenLbl}` : '好，右键点开了')
                      : (cleanSpokenLbl ? `好，帮你点了${cleanSpokenLbl}` : '好，帮你点了一下');
                  executedAction = { kind: act.kind, localX: targetNx, localY: targetNy, x: finalMapped.vsX, y: finalMapped.vsY, ok: stepOk, changed: dr.changed, diffRatio: stepDiff };
                  recordAction({ kind: act.kind, label, localX: targetNx, localY: targetNy, vsX: finalMapped.vsX, vsY: finalMapped.vsY, ok: stepOk, changed: dr.changed, ts: Date.now() });
                  console.log(`[see:action] step=${step} ${act.kind} local=(${targetNx.toFixed(3)},${targetNy.toFixed(3)}) vs=(${finalMapped.vsX.toFixed(3)},${finalMapped.vsY.toFixed(3)}) ok=${stepOk} changed=${dr.changed} diff=${stepDiff}`);
                } else {
                  hudBus.setReticle({ kind: 'circle', x: mapped.vsX, y: mapped.vsY, w: 0.08, label });
                  executedAction = { kind: 'circle_fallback', x: mapped.vsX, y: mapped.vsY, ok: true, reason: 'companion_mode' };
                  stepOk = true;
                }
              } else if (act.kind === 'box' || act.kind === 'circle' || act.kind === 'arrow' || act.kind === 'highlight') {
                hudBus.setReticle({ kind: act.kind, x: mapped.vsX, y: mapped.vsY, toX: act.toX, toY: act.toY, w: act.w, h: act.h, label });
                executedAction = { kind: act.kind, x: mapped.vsX, y: mapped.vsY, ok: true };
                stepOk = true;
              }
            }

            if (executedAction) {
              executedActionsLog.push(executedAction);
              recordTaskMemoryStep(hudTaskMemory, {
                summary: stepSummary || String(executedAction.kind || 'action'),
                ok: stepOk,
                changed: stepChanged,
                windowTitle: obs?.window?.title,
              });
              if (!replyText) {
                replyText = spokenSummary || '好，我弄好了';
              }
              hudBus.pushTrace({
                step,
                kind: 'action',
                summary: `${stepSummary || String(executedAction.kind || 'action')} · ${stepChanged === undefined ? '已发送' : stepChanged ? `已生效 (diff ${stepDiff})` : `画面未动 (diff ${stepDiff})`}`,
                ok: stepOk,
                ...(typeof stepChanged === 'boolean' ? { changed: stepChanged } : {}),
                diffRatio: stepDiff,
              });
            }
            if (!isLastInBatch && stepOk) {
              await new Promise((r) => setTimeout(r, 60));
            }
            } // end batchActions loop

            if (requestedReobserve && step < maxSteps) {
              hudBus.pushTrace({ step: step + 1, kind: 'loop', summary: '收到看屏请求，重新抓取目标窗口', ok: true });
              stepFeedback = '已重新抓取最新画面，请直接输出精确 [[ACTION:...]] 标签完成操作。';
              await new Promise((r) => setTimeout(r, 80));
              continue;
            }

            const canContinueNow =
              hudBus.getSnapshot().generation === genBefore &&
              hudBus.getConfig().mode === 'control' &&
              isDesktopGateAllowed() &&
              readCurrentSlotId() === slotBefore;
            const failedOrUnchanged = !stepOk || stepChanged === false;
            if (failedOrUnchanged) consecutiveNoChange += 1;
            else consecutiveNoChange = 0;

            // HUD-02: Stop auto-continuing if the model emitted the exact same side-effect action twice in a row.
            const stepSig = batchActions
              .filter((a) => a.kind !== 'wait' && a.kind !== 'done' && a.kind !== 'screenshot' && a.kind !== 'observe')
              .map((a) => `${a.kind}:${String((a as { text?: string }).text ?? '')}:${String((a as { key?: string }).key ?? '')}:${String((a as { combo?: string }).combo ?? '')}:${Math.round((Number((a as { x?: number }).x) || 0) * 50)},${Math.round((Number((a as { y?: number }).y) || 0) * 50)}`)
              .join('|');
            const isRepeatedSideEffect = Boolean(stepSig && stepSig === lastSideEffectSig && !explicitDone);
            lastSideEffectSig = stepSig;
            if (isRepeatedSideEffect) {
              hudBus.pushTrace({ step, kind: 'loop', summary: '检测到重复动作，停止自动续推', ok: true });
              break;
            }

            // Mandatory Post-Action Visual Self-Check & Autonomous Continuation in control mode:
            // After executing any action batch, ALWAYS re-observe the fresh screen so the VLM can
            // verify whether the goal succeeded, self-correct if unchanged, or continue the next step.
            const shouldSelfCheckOrContinue =
              canContinueNow &&
              executedActionsLog.length > 0 &&
              !explicitDone &&
              step < maxSteps &&
              stepError !== 'daemon_timeout_unknown' &&
              consecutiveNoChange < 3;
            if (!shouldSelfCheckOrContinue) break;

            const loopReason = failedOrUnchanged ? 'self_check_retry' : (requestedContinue || lastActInBatch?.continue === true ? 'continue' : 'post_action_self_check');
            console.log(`[see:loop] step=${step}->${step + 1} reason=${loopReason} changed=${String(stepChanged)} diff=${stepDiff} noChangeStreak=${consecutiveNoChange}`);
            hudBus.pushTrace({
              step: step + 1,
              kind: 'loop',
              summary: failedOrUnchanged
                ? `画面未动/失败，进入第 ${step + 1} 步自检纠偏`
                : `动作已发，进入第 ${step + 1} 步看屏自检与续推`,
              ok: true,
            });
            const extraSupp = pendingSupplements.length > 0
              ? `\n用户刚补充的实时提示：${pendingSupplements.splice(0, pendingSupplements.length).join('；')}`
              : '';
            stepFeedback = (failedOrUnchanged
              ? `第 ${step} 步已执行「${stepSummary}」（像素差分 diff=${stepDiff}，小人物移动或慢速动画时差分可能偏小）。请完全以最新截图的真实画面为准自检：如果画面其实在动/人物正在走，请顺势推进或 wait 等走完；如果确认没点中握把或方向/半径不对，请结合红叉「上次」换一组更准确的坐标/半径/方向纠偏重试（不要重复完全相同的参数）；若已完成则只简短汇报不再输出 ACTION。`
              : `第 ${step} 步已执行「${stepSummary}」（画面已变化 diff=${stepDiff}）。请仔细查看最新截图自检当前总目标是否已彻底完成：如果还没完成（例如机关还没转到位、路还没接上、人物还没走到终点），请直接输出下一批 [[ACTION:...]] 继续推进；如果已经彻底完成，只用一句简短口语汇报结果，不要输出任何 ACTION。`) + extraSupp;
            await new Promise((r) => setTimeout(r, failedOrUnchanged ? 220 : 120));
          }
          } finally {
            activeTurnInflight = false;
            hudBus.setStatus('idle', '');
          }

          if ((!replyText || delegateRequest) && hudBus.getSnapshot().generation === genBefore) {
            const cfgFallback = hudBus.getConfig();
            if (!isDshPassthroughEligible(cfgFallback, dshEffective)) {
              brainError = brainError || 'local_only_models_unavailable';
              hudBus.pushTrace({ step: 1, kind: 'loop', summary: '仅本地模式：本地候选模型均不可用，已禁止回退至云端或未知路由 DSH', ok: false });
            } else {
            hudBus.setStatus('thinking', delegateRequest ? 'DSH 专属会话深度处理中…' : 'DSH 专属会话响应中…');
            const delegateText = delegateRequest
              ? (lastObs?.window?.title ? `[桌面当前窗口：${lastObs.window.title}] ${delegateRequest.task}` : delegateRequest.task)
              : text;
            const fetchHudSessionFallback = async (waitSeq?: number, waitMs?: number): Promise<{ busy?: boolean; latestAssistantText?: string; latestAssistantSeq?: number } | null> => {
              const ctl = new AbortController();
              const isWait = waitSeq !== undefined && waitMs !== undefined;
              const timer = setTimeout(() => ctl.abort(), isWait ? Math.min(18_000, waitMs + 2500) : 3000);
              try {
                const qs = isWait ? `?wait=1&afterSeq=${encodeURIComponent(String(waitSeq))}&timeoutMs=${encodeURIComponent(String(waitMs))}` : '';
                const r = await fetch(`http://127.0.0.1:3220/api/vivian/hud-session${qs}`, { method: 'GET', signal: ctl.signal });
                if (!r.ok) return null;
                return (await r.json().catch(() => null)) as { busy?: boolean; latestAssistantText?: string; latestAssistantSeq?: number } | null;
              } catch {
                return null;
              } finally {
                clearTimeout(timer);
              }
            };
            try {
              const beforeSnap = await fetchHudSessionFallback();
              let beforeSeq = Number(beforeSnap?.latestAssistantSeq ?? 0);
              const reqId = `hud-fb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
              const sendResp = await fetch('http://127.0.0.1:3220/api/vivian/hud-prompt', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ requestId: reqId, text: delegateText, mode: 'queue' }),
                signal: AbortSignal.timeout(12_000),
              });
              const sendJson = (await sendResp.json().catch(() => ({}))) as { ok?: boolean; error?: string; beforeSeq?: number };
              if (!sendResp.ok || sendJson.ok === false) {
                brainError = String(sendJson.error || `dsh_hud_http_${sendResp.status}`);
              } else {
                if (Number.isFinite(Number(sendJson.beforeSeq))) {
                  beforeSeq = Number(sendJson.beforeSeq);
                }
                const deadline = Date.now() + 90_000;
                while (Date.now() < deadline) {
                  if (hudBus.getSnapshot().generation !== genBefore) break;
                  const remMs = Math.max(200, Math.min(15_000, deadline - Date.now()));
                  const pollStart = Date.now();
                  const nowSnap = await fetchHudSessionFallback(beforeSeq, remMs);
                  if (!nowSnap) {
                    await new Promise((r) => setTimeout(r, 200));
                    continue;
                  }
                  const nowSeq = Number(nowSnap.latestAssistantSeq ?? 0);
                  if (nowSeq > beforeSeq && !nowSnap.busy && typeof nowSnap.latestAssistantText === 'string' && nowSnap.latestAssistantText.trim()) {
                    replyText = nowSnap.latestAssistantText.trim();
                    lastUsedBrain = {
                      lane: 'dsh-fallback',
                      model: dshEffective === 'local' ? 'DSH 本地' : 'DSH 主脑',
                      label: `DSH (${dshEffective})`,
                      withVision: false,
                      ts: Date.now(),
                    };
                    break;
                  }
                  if (Date.now() - pollStart < 120) {
                    await new Promise((r) => setTimeout(r, 180));
                  }
                }
              }
            } catch (err) {
              brainError = String((err as Error)?.message || 'dsh_hud_unreachable');
            } finally {
              hudBus.setStatus('idle', '');
            }
            if (replyText && delegateRequest) {
              streamedSpeechUsed = false;
            }
            }
          }
          const brainMs = Date.now() - brainStartedAt;
          if (hudBus.getSnapshot().generation !== genBefore) {
            return ctx.json(res, 200, { ok: true, interrupted: true, brainLane, brainMs, userSubtitle, assistantReply: null, speechChunks: [] });
          }
          if (!replyText) {
            const notice = brainError
              ? `主脑暂未回复（${brainError}），字幕已记录。`
              : '主脑已收到消息，正在后台响应。';
            const sysSub = hudBus.pushSubtitle({ role: 'system', speaker: '系统', text: notice });
            return ctx.json(res, 200, { ok: true, brainLane, brainMs, userSubtitle, systemSubtitle: sysSub, brainError, speechChunks: [] });
          }
          if (cfg.autoSpeakReplies === false) {
            const assistantSubtitle = hudBus.pushSubtitle({
              role: 'assistant',
              speaker: asstSpeaker,
              text: replyText,
            });
            saveHudSession();
            return ctx.json(res, 200, {
              ok: true,
              brainLane,
              brainMs,
              hasScreenFrame,
              executedAction,
              executedActions: executedActionsLog,
              ttsSkipped: true,
              userSubtitle,
              assistantSubtitle,
              assistantReply: replyText,
              generation: hudBus.getSnapshot().generation,
              speechChunks: [],
            });
          }
          if (streamedSpeechUsed) {
            saveHudSession();
            triggerAsyncPreCapture(monitorIntent.windowHint || '');
            return ctx.json(res, 200, {
              ok: true,
              brainLane,
              brainMs,
              hasScreenFrame,
              executedAction,
              executedActions: executedActionsLog,
              streamedTts: true,
              userSubtitle,
              assistantSubtitle: streamedSubtitle,
              assistantReply: replyText,
              generation: hudBus.getSnapshot().generation,
              speechChunks: streamedSpeechChunks,
            });
          }
          const enqueued = hudBus.enqueueAssistantSpeech(replyText, {
            speaker: asstSpeaker,
          });
          saveHudSession();
          triggerAsyncPreCapture(monitorIntent.windowHint || '');
          ctx.json(res, 200, {
            ok: true,
            brainLane,
            brainMs,
            hasScreenFrame,
            executedAction,
            executedActions: executedActionsLog,
            userSubtitle,
            assistantSubtitle: enqueued.subtitle,
            assistantReply: replyText,
            generation: enqueued.generation,
            speechChunks: enqueued.chunks,
          });
        },
      });
    }, { readOnly: false, timeoutMs: 120_000, delegateTokenGate: true, allowConcurrent: true });

    ctx.addRoute('POST', '/api/see/hud/audio', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['audio', 'hud-utterance'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const cfg = hudBus.getConfig();
          if (cfg.asrBackend === 'browser-webspeech') {
            return ctx.json(res, 400, { ok: false, error: 'browser_webspeech_client_side' });
          }
          const audioB64 = typeof body?.audioBase64 === 'string' ? body.audioBase64.trim() : '';
          if (!audioB64) return ctx.json(res, 400, { ok: false, error: 'audio_empty' });
          const buf = Buffer.from(audioB64, 'base64');
          if (buf.length === 0 || buf.length > 8 * 1024 * 1024) {
            return ctx.json(res, 400, { ok: false, error: 'audio_size_invalid' });
          }
          if (cfg.asrBackend === 'tinyasr-wasm') {
            try {
              const out = await tinyAsr.transcribeWav(buf, { lang: 'zh-Hans', beam: 1 });
              return ctx.json(res, 200, out);
            } catch (err) {
              return ctx.json(res, 503, {
                ok: false,
                error: err instanceof Error ? err.message : 'tinyasr_failed',
                backend: 'tinyasr-wasm',
              });
            }
          }
          const targetPath = cfg.asrBackend === 'whisper-cpp' ? '/inference' : '/v1/audio/transcriptions';
          const form = new FormData();
          form.append('file', new Blob([new Uint8Array(buf)], { type: 'audio/wav' }), 'utterance.wav');
          form.set('response_format', 'json');
          try {
            const ctl = new AbortController();
            const timer = setTimeout(() => ctl.abort(), 15_000);
            const r = await fetch(`${cfg.asrEndpoint}${targetPath}`, { method: 'POST', body: form, signal: ctl.signal });
            clearTimeout(timer);
            if (!r.ok) return ctx.json(res, 502, { ok: false, error: `asr_http_${r.status}`, backend: cfg.asrBackend });
            const j = (await r.json().catch(() => ({}))) as { text?: string; transcript?: string };
            ctx.json(res, 200, { ok: true, text: String(j.text || j.transcript || '').trim(), backend: cfg.asrBackend });
          } catch (err) {
            const e = err as { name?: string };
            ctx.json(res, 503, {
              ok: false,
              error: e?.name === 'AbortError' ? 'asr_timeout' : 'asr_unreachable',
              backend: cfg.asrBackend,
              endpoint: cfg.asrEndpoint,
            });
          }
        },
      });
    }, { readOnly: false, timeoutMs: 25_000, delegateTokenGate: true });

    // Standard Avatar Broadcast Protocol (VMC / Live2D / VRM ready) + Passive Desktop Timeline (opt-in local only)
    const seeRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const tinyAsr = createTinyAsrEngine({ repoRoot: seeRepoRoot });
    ctx.addRoute('GET', '/api/asr/tinyasr/status', async (_req, res) => {
      ctx.json(res, 200, tinyAsr.getStatus());
    }, { readOnly: true, timeoutMs: 4000 });
    for (const assetName of TINYASR_ASSET_NAMES) {
      ctx.addRoute('GET', `/api/asr/tinyasr/assets/${assetName}`, async (_req, res) => {
        const lookup = tinyAsr.getAssetPath(assetName);
        if (!lookup.ok || !lookup.filePath) {
          return ctx.json(res, 404, { ok: false, error: lookup.error || 'asset_not_found' });
        }
        try {
          const data = readFileSync(lookup.filePath);
          res.writeHead(200, {
            'Content-Type': lookup.contentType || 'application/octet-stream',
            'Content-Length': data.length,
            'Cache-Control': 'public, max-age=86400',
          });
          res.end(data);
        } catch {
          ctx.json(res, 500, { ok: false, error: 'asset_read_failed' });
        }
      }, { readOnly: true, timeoutMs: 15_000 });
    }
    ctx.addRoute('POST', '/api/asr/tinyasr/transcribe', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['transcribe', 'tinyasr-transcribe', 'hud-utterance'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const audioB64 = typeof body?.audioBase64 === 'string' ? body.audioBase64.trim() : '';
          if (!audioB64) return ctx.json(res, 400, { ok: false, error: 'audio_empty' });
          const buf = Buffer.from(audioB64, 'base64');
          if (buf.length === 0 || buf.length > 8 * 1024 * 1024) {
            return ctx.json(res, 400, { ok: false, error: 'audio_size_invalid' });
          }
          const lang = typeof body?.lang === 'string' ? body.lang : 'zh-Hans';
          const beam = Number.isInteger(body?.beam) ? Number(body.beam) : 1;
          try {
            const out = await tinyAsr.transcribeWav(buf, { lang, beam });
            ctx.json(res, 200, out);
          } catch (err) {
            ctx.json(res, 503, {
              ok: false,
              error: err instanceof Error ? err.message : 'tinyasr_failed',
              backend: 'tinyasr-wasm',
            });
          }
        },
      });
    }, { readOnly: false, timeoutMs: 30_000, delegateTokenGate: true });
    const passiveTimeline = createPassiveTimelineStore({
      filePath: path.join(seeRepoRoot, 'user-data', 'passive-timeline.jsonl'),
      configPath: path.join(seeRepoRoot, 'user-data', 'passive-timeline.config.json'),
    });

    const currentAvatarFrame = () => {
      const snap = hudBus.getSnapshot();
      const lastSub = Array.isArray(snap.subtitles) && snap.subtitles.length > 0
        ? snap.subtitles[snap.subtitles.length - 1]
        : null;
      const st = String(snap.agentStatus ?? '').toLowerCase();
      return buildAvatarFrame({
        mode: snap.config?.mode,
        speaking: snap.pendingSpeechChunks > 0 || st === 'speaking',
        listening: st === 'listening',
        thinking: st === 'thinking' || st === 'working',
        alert: st === 'error' || st === 'stopped',
        speechText: lastSub && lastSub.role === 'assistant' ? lastSub.text : '',
        cursorX: snap.activeReticle?.x,
        cursorY: snap.activeReticle?.y,
      });
    };

    ctx.addRoute('GET', '/api/see/avatar-state', async (_req, res) => {
      ctx.json(res, 200, { ok: true, frame: currentAvatarFrame() });
    }, { readOnly: true, cacheMs: 0, timeoutMs: 3000 });

    ctx.addRoute('GET', '/api/see/avatar-stream', async (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const push = () => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`event: avatar\ndata: ${JSON.stringify(currentAvatarFrame())}\n\n`);
      };
      push();
      const timer = setInterval(push, 250);
      const cleanup = () => {
        clearInterval(timer);
        activeSseClients.delete(clientRef);
      };
      const clientRef = { end: () => { cleanup(); try { res.end(); } catch (err) { void err; } } };
      activeSseClients.add(clientRef);
      req.on('close', cleanup);
      res.on('close', cleanup);
    }, { readOnly: true, timeoutMs: 0 });

    ctx.addRoute('GET', '/api/see/timeline', async (req, res) => {
      const sp = new URL(String(req.url ?? '/'), 'http://127.0.0.1').searchParams;
      const q = sp.get('q') ?? '';
      const source = sp.get('source') ?? '';
      const limit = Number(sp.get('limit') ?? 30);
      const sinceMs = Number(sp.get('sinceMs') ?? 0);
      ctx.json(res, 200, {
        ok: true,
        config: passiveTimeline.getConfig(),
        total: passiveTimeline.count(),
        entries: passiveTimeline.query({
          query: q || undefined,
          source: source || undefined,
          sinceMs: Number.isFinite(sinceMs) && sinceMs > 0 ? sinceMs : undefined,
          limit: Number.isFinite(limit) && limit > 0 ? limit : 30,
        }),
      });
    }, { readOnly: true, cacheMs: 0, timeoutMs: 4000 });

    ctx.addRoute('POST', '/api/see/timeline/config', async (req, res) => {
      await handleWrite(req, res, {
        pluginId: 'see',
        tokenFamily: 'see',
        allowedActions: ['config', 'timeline-config'],
        actionFrom: 'pathTail',
        handler: async ({ body }) => {
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const next = passiveTimeline.setConfig({
            enabled: typeof obj.enabled === 'boolean' ? obj.enabled : undefined,
            minIntervalMs: Number.isFinite(Number(obj.minIntervalMs)) ? Number(obj.minIntervalMs) : undefined,
            maxEntries: Number.isFinite(Number(obj.maxEntries)) ? Number(obj.maxEntries) : undefined,
            retentionDays: Number.isFinite(Number(obj.retentionDays)) ? Number(obj.retentionDays) : undefined,
          });
          ctx.json(res, 200, { ok: true, config: next });
        },
      });
    }, { readOnly: false, timeoutMs: 5000, delegateTokenGate: true });
  },
  onDisable() {
    try { activeLiveCleanup?.(); } catch { /* ignore */ }
    activeLiveCleanup = null;
    for (const r of activeSseClients) {
      try { r.end(); } catch { /* already closed */ }
    }
    activeSseClients.clear();
  },
};
