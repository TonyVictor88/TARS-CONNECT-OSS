// SPDX-License-Identifier: MIT
// Pure logic core for plugins/live-hud (zero global singletons, zero qq-bridge imports).
// Wires duplex-voice sentence splitting + interruptible speech queue with:
//   - real-time SSE subtitle stream
//   - 600ms barge-in / emergency stop (generation bump)
//   - click-through reticle actions (hard-blocked in companion mode)
//   - pluggable local loopback ASR / lightweight TTS ecosystem references

import {
  createInterruptibleSpeechQueue,
  evaluateEarlyTurnDecision,
  type EarlyTurnDecision,
  type SpeechChunk,
} from './duplex-voice.ts';
import {
  CUA_BACKENDS,
  VALID_CUA_BACKENDS,
  type CuaBackendId,
} from './cua-backend.ts';

export type LiveHudMode = 'companion' | 'control' | 'passive';
export type LiveHudAsrBackend =
  | 'browser-webspeech'
  | 'sherpa-onnx-sensevoice'
  | 'tinyasr-wasm'
  | 'whisper-cpp'
  | 'custom-http';
export type LiveHudTtsBackend =
  | 'auto-tars-tts'
  | 'qwen3-tts'
  | 'breeze'
  | 'gpt-sovits'
  | 'browser-speech';

export type LiveHudFollowMode = 'orb' | 'bottom' | 'virtual-cursor' | 'mouse';
export type LiveHudCursorMode = 'ai' | 'user';

export interface LiveHudConfig {
  readonly mode: LiveHudMode;
  readonly asrBackend: LiveHudAsrBackend;
  readonly asrEndpoint: string;
  readonly ttsBackend: LiveHudTtsBackend;
  readonly ttsEndpoint: string;
  readonly ttsVoice: string;
  readonly companionLockNoInput: boolean;
  readonly clickThrough: boolean;
  readonly autoMirrorWatch: boolean;
  readonly overlayAudioEnabled: boolean;
  readonly autoBargeIn: boolean;
  readonly vadThreshold: number;
  readonly micDevice: string;
  readonly outputDevice: string;
  readonly loopbackDevice: string;
  readonly micListening: boolean;
  readonly loopbackListening: boolean;
  readonly fastBrainEndpoint: string;
  readonly fastBrainModel: string;
  readonly brainRouteMode: 'auto' | 'local' | 'local-only' | 'cloud';
  readonly cuaBackend: CuaBackendId;
  readonly cuaEndpoint: string;
  readonly attachWatchContext: boolean;
  readonly echoDucking: boolean;
  readonly bargeInMs: number;
  readonly opacity: number;
  readonly showSpeakerLabel: boolean;
  readonly autoSpeakReplies: boolean;
  readonly virtualCursorEnabled: boolean;
  readonly cursorMode: LiveHudCursorMode;
  readonly followMode: LiveHudFollowMode;
  readonly captionFontSize: number;
  readonly captionVisible: boolean;
}

export interface SubtitleItem {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system';
  readonly speaker: string;
  readonly text: string;
  readonly generation: number;
  readonly ts: number;
  readonly meta?: Record<string, unknown>;
}

export type ReticleKind =
  | 'click'
  | 'double_click'
  | 'arc_drag'
  | 'type'
  | 'scroll'
  | 'circle'
  | 'box'
  | 'arrow'
  | 'highlight';

export const DRAW_ONLY_ANNOTATION_KINDS: ReadonlySet<ReticleKind> = new Set([
  'circle',
  'box',
  'arrow',
  'highlight',
]);

export interface ReticleAction {
  readonly id: string;
  readonly kind: ReticleKind;
  readonly x: number;
  readonly y: number;
  readonly toX?: number;
  readonly toY?: number;
  readonly cx?: number;
  readonly cy?: number;
  readonly radius?: number;
  readonly startDeg?: number;
  readonly sweepDeg?: number;
  readonly ms?: number;
  readonly w?: number;
  readonly h?: number;
  readonly ttlMs?: number;
  readonly label: string;
  readonly ts: number;
}

/**
 * Pure helper detecting physical user pointer takeover during autonomous control.
 * Returns true if the real cursor moved beyond thresholdPx from the AI's last expected spot.
 */
export function detectHumanPointerOverride(
  cur: { readonly x: number; readonly y: number },
  expected: { readonly x: number; readonly y: number } | null,
  thresholdPx = 42,
): boolean {
  if (!expected) return false;
  if (!Number.isFinite(cur.x) || !Number.isFinite(cur.y)) return false;
  if (!Number.isFinite(expected.x) || !Number.isFinite(expected.y)) return false;
  const dx = cur.x - expected.x;
  const dy = cur.y - expected.y;
  return dx * dx + dy * dy >= Math.max(12, thresholdPx) ** 2;
}

function normalizeEchoText(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

/**
 * Pure safety-net detector filtering speaker-to-mic self-echoes.
 * Checks substring containment and character bigram overlap against recent assistant replies.
 */
export function isLikelySelfEcho(userText: string, recentAssistantTexts: readonly string[]): boolean {
  const u = normalizeEchoText(userText);
  if (u.length < 3) return false;
  for (const raw of recentAssistantTexts) {
    const a = normalizeEchoText(raw);
    if (a.length < 3) continue;
    if (a.includes(u)) return true;
    const uBi = new Set<string>();
    for (let i = 0; i < u.length - 1; i++) uBi.add(u.slice(i, i + 2));
    if (uBi.size === 0) continue;
    let hits = 0;
    for (const bg of uBi) {
      if (a.includes(bg)) hits += 1;
    }
    if (hits / uBi.size >= 0.45) return true;
  }
  return false;
}

export interface UpstreamProjectRef {
  readonly id: string;
  readonly category: 'asr' | 'tts' | 'overlay';
  readonly name: string;
  readonly repo: string;
  readonly license: string;
  readonly vramHint: string;
  readonly latencyHint: string;
  readonly role: string;
  readonly defaultEndpoint: string | null;
  readonly applyKind: 'asr' | 'tts' | null;
  readonly applyBackend: string | null;
}

export const UPSTREAM_ECOSYSTEM: readonly UpstreamProjectRef[] = [
  {
    id: 'sherpa-onnx',
    category: 'asr',
    name: 'k2-fsa / sherpa-onnx',
    repo: 'https://github.com/k2-fsa/sherpa-onnx',
    license: 'Apache-2.0',
    vramHint: '0 GB GPU（纯 CPU ONNX）',
    latencyHint: '~70ms 端侧识别 / 极速离线',
    role: '统一 CPU 语音运行时：本地 ONNX Runtime 承载 SenseVoice / VAD 离线语音识别',
    defaultEndpoint: 'http://127.0.0.1:6006',
    applyKind: 'asr',
    applyBackend: 'sherpa-onnx-sensevoice',
  },
  {
    id: 'sensevoice',
    category: 'asr',
    name: 'FunAudioLLM / SenseVoice',
    repo: 'https://github.com/FunAudioLLM/SenseVoice',
    license: 'MIT',
    vramHint: '0 GB GPU（经 sherpa-onnx CPU）',
    latencyHint: '~70ms / 句，自带笑声/BGM/情绪事件',
    role: '看电影陪看首选 ASR：支持中英粤日韩并区分环境音乐与人声情绪',
    defaultEndpoint: 'http://127.0.0.1:6006',
    applyKind: 'asr',
    applyBackend: 'sherpa-onnx-sensevoice',
  },
  {
    id: 'whisper-cpp',
    category: 'asr',
    name: 'ggml-org / whisper.cpp',
    repo: 'https://github.com/ggml-org/whisper.cpp',
    license: 'MIT',
    vramHint: '0 GB GPU（纯 C++ 单二进制）',
    latencyHint: '本地 /inference HTTP 零 Python',
    role: '零 Python 依赖的 C++ 语音识别服务端，适合极简部署',
    defaultEndpoint: 'http://127.0.0.1:8178',
    applyKind: 'asr',
    applyBackend: 'whisper-cpp',
  },
  {
    id: 'qwen3-tts',
    category: 'tts',
    name: 'Qwen3-TTS 1.7B/0.6B + faster-qwen3-tts',
    repo: 'https://github.com/andimarafioti/faster-qwen3-tts',
    license: 'Apache-2.0',
    vramHint: '~4.5 GB (1.7B) / ~2.1 GB (0.6B)',
    latencyHint: 'CUDA Graphs + SDPA 1.3–2.3s/句',
    role: '首选高自然度实时方案：3 秒零样本克隆、多音字与中英混读准确咬字',
    defaultEndpoint: 'http://127.0.0.1:9888',
    applyKind: 'tts',
    applyBackend: 'qwen3-tts',
  },
  {
    id: 'gpt-sovits',
    category: 'tts',
    name: 'RVC-Boss / GPT-SoVITS v2Pro',
    repo: 'https://github.com/RVC-Boss/GPT-SoVITS',
    license: 'MIT',
    vramHint: '~2.0 GB GPU',
    latencyHint: '1.5–2.7s/句',
    role: '复用本地微调权重，支持页面内自动扫描并热切权重',
    defaultEndpoint: 'http://127.0.0.1:9880',
    applyKind: 'tts',
    applyBackend: 'gpt-sovits',
  },
  {
    id: 'freefall',
    category: 'overlay',
    name: 'walidboulanouar / freefall',
    repo: 'https://github.com/walidboulanouar/freefall',
    license: 'MIT',
    vramHint: '0 GB GPU',
    latencyHint: '透明可折叠 HUD + 穿透标注层',
    role: 'Skydive 风格透明可折叠控制栏与点击穿透标注浮层参考实现',
    defaultEndpoint: null,
    applyKind: null,
    applyBackend: null,
  },
  {
    id: 'icode-dive',
    category: 'overlay',
    name: 'icodehq / icode-dive',
    repo: 'https://github.com/icodehq/icode-dive',
    license: 'MIT',
    vramHint: '0 GB GPU',
    latencyHint: '逐屏穿透操作涟漪与准星轨迹',
    role: '多屏点击穿透操作涟漪、拖拽路径与输入 HUD 参考架构',
    defaultEndpoint: null,
    applyKind: null,
    applyBackend: null,
  },
  {
    id: 'airi',
    category: 'overlay',
    name: 'moeru-ai / airi',
    repo: 'https://github.com/moeru-ai/airi',
    license: 'MIT',
    vramHint: '视模型而定',
    latencyHint: '自托管桌面虚拟伴侣与实时语音框架',
    role: '桌面虚拟角色陪伴、实时语音对话与游戏陪玩开源生态参考',
    defaultEndpoint: null,
    applyKind: null,
    applyBackend: null,
  },
  {
    id: 'open-llm-vtuber',
    category: 'overlay',
    name: 'Open-LLM-VTuber / Open-LLM-VTuber',
    repo: 'https://github.com/Open-LLM-VTuber/Open-LLM-VTuber',
    license: 'MIT',
    vramHint: '视模型而定',
    latencyHint: '桌面透明悬浮宠物模式与全双工语音对话',
    role: '透明桌面悬浮伴侣模式与可打断全双工语音交互参考',
    defaultEndpoint: null,
    applyKind: null,
    applyBackend: null,
  },
  {
    id: 'dsh-orb',
    category: 'overlay',
    name: 'mini-yifan / deepseek-harness-orb',
    repo: 'https://github.com/mini-yifan/deepseek-harness-orb',
    license: 'MIT',
    vramHint: '0 GB GPU',
    latencyHint: '边缘吸附浮球 + 前后台双轨',
    role: 'DSH 悬浮交互形态参考：不挡视野的常驻状态浮标与瞬时唤醒',
    defaultEndpoint: null,
    applyKind: null,
    applyBackend: null,
  },
  {
    id: 'open-skydive',
    category: 'overlay',
    name: 'cyanseek / OpenSkydive-Windows',
    repo: 'https://github.com/cyanseek/OpenSkydive-Windows',
    license: 'MIT',
    vramHint: '0 GB GPU',
    latencyHint: '透明字幕浮窗 + 视觉准星操控',
    role: 'Windows 伴随浮窗与多框架桌面操控参考架构',
    defaultEndpoint: null,
    applyKind: null,
    applyBackend: null,
  },
  {
    id: 'groundear',
    category: 'overlay',
    name: 'TunahanBasri / GroundEar',
    repo: 'https://github.com/TunahanBasri/GroundEar',
    license: 'MIT',
    vramHint: '0 GB GPU',
    latencyHint: 'WASAPI 零注入系统音频回环',
    role: '看电影/游戏声音零注入系统回环采集与低遮挡字幕参考',
    defaultEndpoint: null,
    applyKind: null,
    applyBackend: null,
  },
];

const VALID_FOLLOW = new Set<LiveHudFollowMode>(['orb', 'bottom', 'virtual-cursor', 'mouse']);
const VALID_CURSOR_MODES = new Set<LiveHudCursorMode>(['ai', 'user']);
const VALID_MODES = new Set<LiveHudMode>(['companion', 'control', 'passive']);
const VALID_ASR = new Set<LiveHudAsrBackend>([
  'browser-webspeech',
  'sherpa-onnx-sensevoice',
  'tinyasr-wasm',
  'whisper-cpp',
  'custom-http',
]);
const VALID_TTS = new Set<LiveHudTtsBackend>([
  'auto-tars-tts',
  'qwen3-tts',
  'breeze',
  'gpt-sovits',
  'browser-speech',
]);
const VALID_RETICLE = new Set<ReticleKind>([
  'click',
  'double_click',
  'arc_drag',
  'type',
  'scroll',
  'circle',
  'box',
  'arrow',
  'highlight',
]);

export const DEFAULT_LIVE_HUD_CONFIG: LiveHudConfig = {
  mode: 'companion',
  asrBackend: 'sherpa-onnx-sensevoice',
  asrEndpoint: 'http://127.0.0.1:6006',
  ttsBackend: 'auto-tars-tts',
  ttsEndpoint: 'http://127.0.0.1:9888',
  ttsVoice: 'auto',
  companionLockNoInput: true,
  clickThrough: false,
  autoMirrorWatch: true,
  overlayAudioEnabled: true,
  autoBargeIn: true,
  vadThreshold: 0.5,
  micDevice: 'default',
  outputDevice: 'default',
  loopbackDevice: 'default',
  micListening: false,
  loopbackListening: false,
  fastBrainEndpoint: 'http://127.0.0.1:8080/v1',
  fastBrainModel: 'LMC CHAT LITE',
  brainRouteMode: 'auto',
  cuaBackend: 'builtin-som',
  cuaEndpoint: '',
  attachWatchContext: true,
  echoDucking: true,
  bargeInMs: 600,
  opacity: 0.88,
  showSpeakerLabel: true,
  autoSpeakReplies: true,
  virtualCursorEnabled: true,
  cursorMode: 'ai',
  followMode: 'orb',
  captionFontSize: 15,
  captionVisible: true,
};

/** Enforce local loopback-only HTTP(S) endpoints to prevent SSRF or credential leakage. */
export function normalizeLoopbackEndpoint(raw: unknown, fallback: string): { ok: boolean; value: string; error?: string } {
  if (raw == null || String(raw).trim() === '') {
    return { ok: true, value: fallback };
  }
  const s = String(raw).trim();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, value: fallback, error: 'invalid_url' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, value: fallback, error: 'protocol_not_http' };
  }
  if (u.username !== '' || u.password !== '') {
    return { ok: false, value: fallback, error: 'userinfo_not_allowed' };
  }
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    return { ok: false, value: fallback, error: 'loopback_only' };
  }
  const cleanPath = u.pathname.replace(/\/+$/, '');
  return { ok: true, value: `${u.origin}${cleanPath}` };
}

export function sanitizeLiveHudConfig(
  raw: Record<string, unknown> | null | undefined,
  base: LiveHudConfig = DEFAULT_LIVE_HUD_CONFIG,
): { ok: true; config: LiveHudConfig } | { ok: false; error: string; field: string } {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  let mode = base.mode;
  if ('mode' in input && input.mode !== undefined) {
    const m = String(input.mode).trim() as LiveHudMode;
    if (!VALID_MODES.has(m)) return { ok: false, error: 'invalid_mode', field: 'mode' };
    mode = m;
  }

  let asrBackend = base.asrBackend;
  if ('asrBackend' in input && input.asrBackend !== undefined) {
    const a = String(input.asrBackend).trim() as LiveHudAsrBackend;
    if (!VALID_ASR.has(a)) return { ok: false, error: 'invalid_asr_backend', field: 'asrBackend' };
    asrBackend = a;
  }

  let asrEndpoint = base.asrEndpoint;
  if ('asrEndpoint' in input && input.asrEndpoint !== undefined) {
    const checked = normalizeLoopbackEndpoint(input.asrEndpoint, base.asrEndpoint);
    if (!checked.ok) return { ok: false, error: checked.error || 'bad_asr_endpoint', field: 'asrEndpoint' };
    asrEndpoint = checked.value;
  }

  let ttsBackend = base.ttsBackend;
  if ('ttsBackend' in input && input.ttsBackend !== undefined) {
    const t = String(input.ttsBackend).trim() as LiveHudTtsBackend;
    if (!VALID_TTS.has(t)) return { ok: false, error: 'invalid_tts_backend', field: 'ttsBackend' };
    ttsBackend = t;
  }

  let ttsEndpoint = base.ttsEndpoint;
  if ('ttsEndpoint' in input && input.ttsEndpoint !== undefined) {
    const checked = normalizeLoopbackEndpoint(input.ttsEndpoint, base.ttsEndpoint);
    if (!checked.ok) return { ok: false, error: checked.error || 'bad_tts_endpoint', field: 'ttsEndpoint' };
    ttsEndpoint = checked.value;
  }

  let ttsVoice = base.ttsVoice;
  if ('ttsVoice' in input && input.ttsVoice !== undefined) {
    const v = String(input.ttsVoice).trim().slice(0, 64);
    if (v && !/^[a-zA-Z0-9._-]+$/.test(v)) {
      return { ok: false, error: 'invalid_tts_voice', field: 'ttsVoice' };
    }
    ttsVoice = v || base.ttsVoice;
  }

  const companionLockNoInput =
    typeof input.companionLockNoInput === 'boolean' ? input.companionLockNoInput : base.companionLockNoInput;
  const clickThrough =
    typeof input.clickThrough === 'boolean' ? input.clickThrough : base.clickThrough;
  const autoMirrorWatch =
    typeof input.autoMirrorWatch === 'boolean' ? input.autoMirrorWatch : base.autoMirrorWatch;
  const overlayAudioEnabled =
    typeof input.overlayAudioEnabled === 'boolean' ? input.overlayAudioEnabled : base.overlayAudioEnabled;
  const autoBargeIn =
    typeof input.autoBargeIn === 'boolean' ? input.autoBargeIn : base.autoBargeIn;
  const micListening =
    typeof input.micListening === 'boolean' ? input.micListening : base.micListening;
  const loopbackListening =
    typeof input.loopbackListening === 'boolean' ? input.loopbackListening : base.loopbackListening;
  const showSpeakerLabel =
    typeof input.showSpeakerLabel === 'boolean' ? input.showSpeakerLabel : base.showSpeakerLabel;
  const autoSpeakReplies =
    typeof input.autoSpeakReplies === 'boolean' ? input.autoSpeakReplies : base.autoSpeakReplies;
  const virtualCursorEnabled =
    typeof input.virtualCursorEnabled === 'boolean' ? input.virtualCursorEnabled : base.virtualCursorEnabled;

  let cursorMode: LiveHudCursorMode = base.cursorMode || 'ai';
  if ('cursorMode' in input && input.cursorMode !== undefined) {
    const cm = String(input.cursorMode).trim() as LiveHudCursorMode;
    if (!VALID_CURSOR_MODES.has(cm)) return { ok: false, error: 'invalid_cursor_mode', field: 'cursorMode' };
    cursorMode = cm;
  }

  let followMode = base.followMode;
  if ('followMode' in input && input.followMode !== undefined) {
    const fm = String(input.followMode).trim() as LiveHudFollowMode;
    if (!VALID_FOLLOW.has(fm)) return { ok: false, error: 'invalid_follow_mode', field: 'followMode' };
    followMode = fm;
  }

  let captionFontSize = Number.isFinite(Number(base.captionFontSize)) ? Number(base.captionFontSize) : 15;
  if ('captionFontSize' in input && input.captionFontSize !== undefined) {
    const fs = Number(input.captionFontSize);
    if (!Number.isFinite(fs)) return { ok: false, error: 'invalid_caption_font_size', field: 'captionFontSize' };
    captionFontSize = Math.round(Math.max(11, Math.min(24, fs)));
  }

  const captionVisible =
    typeof input.captionVisible === 'boolean' ? input.captionVisible : (base.captionVisible !== false);

  let vadThreshold = base.vadThreshold;
  if ('vadThreshold' in input && input.vadThreshold !== undefined) {
    const n = Number(input.vadThreshold);
    if (!Number.isFinite(n)) return { ok: false, error: 'invalid_vad_threshold', field: 'vadThreshold' };
    vadThreshold = Math.round(Math.max(0.2, Math.min(0.9, n)) * 100) / 100;
  }

  const cleanDevId = (rawVal: unknown, fallback: string): string => {
    const s = String(rawVal ?? '').trim().slice(0, 80);
    if (!s) return fallback;
    return /^[a-zA-Z0-9._:-]+$/.test(s) ? s : fallback;
  };
  const micDevice = 'micDevice' in input ? cleanDevId(input.micDevice, base.micDevice) : base.micDevice;
  const outputDevice = 'outputDevice' in input ? cleanDevId(input.outputDevice, base.outputDevice) : base.outputDevice;
  const loopbackDevice = 'loopbackDevice' in input ? cleanDevId(input.loopbackDevice, base.loopbackDevice) : base.loopbackDevice;

  let fastBrainEndpoint = base.fastBrainEndpoint;
  if ('fastBrainEndpoint' in input && input.fastBrainEndpoint !== undefined) {
    const rawFast = String(input.fastBrainEndpoint || '').trim();
    if (!rawFast) {
      fastBrainEndpoint = '';
    } else {
      const ep = normalizeLoopbackEndpoint(rawFast, base.fastBrainEndpoint || 'http://127.0.0.1:8080/v1');
      if (!ep.ok) return { ok: false, error: ep.error, field: 'fastBrainEndpoint' };
      fastBrainEndpoint = ep.value;
    }
  }
  const fastBrainModel =
    'fastBrainModel' in input && input.fastBrainModel !== undefined
      ? String(input.fastBrainModel || '').trim().slice(0, 80)
      : base.fastBrainModel;
  let brainRouteMode: 'auto' | 'local' | 'local-only' | 'cloud' = base.brainRouteMode || 'auto';
  if ('brainRouteMode' in input && input.brainRouteMode !== undefined) {
    const bm = String(input.brainRouteMode || '').trim().toLowerCase();
    if (bm === 'auto' || bm === 'local' || bm === 'local-only' || bm === 'cloud') brainRouteMode = bm;
  }
  let cuaBackend: CuaBackendId = base.cuaBackend;
  if ('cuaBackend' in input && input.cuaBackend !== undefined) {
    const cb = String(input.cuaBackend).trim() as CuaBackendId;
    if (!VALID_CUA_BACKENDS.has(cb)) return { ok: false, error: 'invalid_cua_backend', field: 'cuaBackend' };
    cuaBackend = cb;
  }
  let cuaEndpoint = base.cuaEndpoint;
  if ('cuaEndpoint' in input && input.cuaEndpoint !== undefined) {
    const rawCua = String(input.cuaEndpoint || '').trim();
    if (!rawCua) {
      cuaEndpoint = '';
    } else {
      const checked = normalizeLoopbackEndpoint(rawCua, base.cuaEndpoint || 'http://127.0.0.1:8000');
      if (!checked.ok) return { ok: false, error: checked.error || 'bad_cua_endpoint', field: 'cuaEndpoint' };
      cuaEndpoint = checked.value;
    }
  }
  const attachWatchContext =
    'attachWatchContext' in input && input.attachWatchContext !== undefined
      ? Boolean(input.attachWatchContext)
      : base.attachWatchContext;
  const echoDucking =
    'echoDucking' in input && input.echoDucking !== undefined
      ? Boolean(input.echoDucking)
      : base.echoDucking;

  let bargeInMs = base.bargeInMs;
  if ('bargeInMs' in input && input.bargeInMs !== undefined) {
    const n = Number(input.bargeInMs);
    if (!Number.isFinite(n)) return { ok: false, error: 'invalid_barge_in_ms', field: 'bargeInMs' };
    bargeInMs = Math.max(200, Math.min(2000, Math.round(n)));
  }

  let opacity = base.opacity;
  if ('opacity' in input && input.opacity !== undefined) {
    const n = Number(input.opacity);
    if (!Number.isFinite(n)) return { ok: false, error: 'invalid_opacity', field: 'opacity' };
    opacity = Math.round(Math.max(0.45, Math.min(0.98, n)) * 100) / 100;
  }

  return {
    ok: true,
    config: {
      mode,
      asrBackend,
      asrEndpoint,
      ttsBackend,
      ttsEndpoint,
      ttsVoice,
      companionLockNoInput,
      clickThrough,
      autoMirrorWatch,
      overlayAudioEnabled,
      autoBargeIn,
      vadThreshold,
      micDevice,
      outputDevice,
      loopbackDevice,
      micListening,
      loopbackListening,
      fastBrainEndpoint,
      fastBrainModel,
      brainRouteMode,
      cuaBackend,
      cuaEndpoint,
      attachWatchContext,
      echoDucking,
      bargeInMs,
      opacity,
      showSpeakerLabel,
      autoSpeakReplies,
      virtualCursorEnabled,
      cursorMode,
      followMode,
      captionFontSize,
      captionVisible,
    },
  };
}

export type HudTraceKind = 'observe' | 'brain' | 'action' | 'loop';
export type HudAgentStatus = 'idle' | 'observing' | 'thinking' | 'acting' | 'retrying';

export interface HudTraceEntry {
  readonly id: string;
  readonly step: number;
  readonly kind: HudTraceKind;
  readonly summary: string;
  readonly think?: string;
  readonly model?: string;
  readonly ok?: boolean;
  readonly changed?: boolean;
  readonly diffRatio?: number;
  readonly ms?: number;
  readonly ts: number;
}

export type LiveHudEvent =
  | { readonly type: 'subtitle'; readonly item: SubtitleItem }
  | { readonly type: 'trace'; readonly item: HudTraceEntry }
  | { readonly type: 'status'; readonly status: HudAgentStatus; readonly label: string; readonly ts: number }
  | { readonly type: 'speech'; readonly generation: number; readonly chunks: readonly SpeechChunk[] }
  | { readonly type: 'interrupt'; readonly generation: number; readonly reason: string; readonly cancelledCount: number; readonly ts: number }
  | { readonly type: 'mode'; readonly mode: LiveHudMode; readonly ts: number }
  | { readonly type: 'reticle'; readonly reticle: ReticleAction | null; readonly ts: number }
  | { readonly type: 'config'; readonly config: LiveHudConfig; readonly ts: number }
  | { readonly type: 'overlay'; readonly overlay: { readonly running: boolean; readonly pid: number | null }; readonly ts: number }
  | { readonly type: 'live_stream'; readonly liveStream: Record<string, unknown>; readonly ts: number };

export type LiveHudRecapTrigger = 'overlay_close' | 'watch_stop' | 'play_stop' | 'manual';

export interface CompanionRecap {
  readonly summary: string;
  readonly shortLine: string;
  readonly count: number;
  readonly userCount: number;
  readonly assistantCount: number;
  readonly lastId: string;
  readonly mode: LiveHudMode;
  readonly trigger: LiveHudRecapTrigger;
  readonly ts: number;
}

const MODE_LABEL_ZH: Record<LiveHudMode, string> = {
  companion: '伴随只读',
  control: '鼠标操控',
  passive: '静默旁观',
};

export interface DynamicModelChoice {
  readonly visionModel: string | null;
  readonly fastChatModel: string | null;
  readonly thinkChatModel: string | null;
}

/**
 * Pure dynamic model selector from an OpenAI-compatible `/v1/models` response.
 * Zero hardcoded model IDs: selects resident vision-capable models and thinking aliases dynamically.
 */
export function pickDynamicModels(payload: unknown): DynamicModelChoice {
  const data = Array.isArray((payload as { data?: unknown })?.data)
    ? ((payload as { data: Array<Record<string, unknown>> }).data)
    : [];
  const items = data.filter((m) => m && typeof m.id === 'string' && String(m.id).trim().length > 0);
  if (items.length === 0) {
    return { visionModel: null, fastChatModel: null, thinkChatModel: null };
  }
  const resident = items.filter((m) => m.resident !== false);
  const pool = resident.length > 0 ? resident : items;

  const isVisionCapable = (m: Record<string, unknown>): boolean => {
    if (m.vision === true) return true;
    const arch = m.architecture as { input_modalities?: unknown } | undefined;
    if (Array.isArray(arch?.input_modalities) && arch.input_modalities.includes('image')) return true;
    const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
    if (caps.includes('multimodal') || caps.includes('vision')) return true;
    return false;
  };
  const visionHit = pool.find(isVisionCapable) || items.find(isVisionCapable) || null;
  const visionModel = visionHit ? String(visionHit.id) : null;

  const byBudgetAsc = pool
    .filter((m) => typeof m.thinking_budget === 'number')
    .sort((a, b) => Number(a.thinking_budget) - Number(b.thinking_budget));
  const noThink = byBudgetAsc.find((m) => Number(m.thinking_budget) === 0);
  const lightThink =
    byBudgetAsc.find((m) => Number(m.thinking_budget) >= 400 && Number(m.thinking_budget) <= 1024) ||
    byBudgetAsc.find((m) => Number(m.thinking_budget) > 0 && Number(m.thinking_budget) <= 2048);
  const idMatch = (re: RegExp) => pool.find((m) => re.test(String(m.id))) || null;

  const fastChat =
    noThink ||
    idMatch(/no[-_ ]?think/i) ||
    idMatch(/swift|lite|fast/i) ||
    visionHit ||
    pool[0];
  const thinkChat =
    lightThink ||
    idMatch(/chat\s*fast|think/i) ||
    visionHit ||
    fastChat;

  return {
    visionModel,
    fastChatModel: fastChat ? String(fastChat.id) : null,
    thinkChatModel: thinkChat ? String(thinkChat.id) : null,
  };
}

export interface MonitorIntent {
  readonly scope: 'active' | 'window' | 'screen';
  readonly windowHint?: string;
  readonly screenHint?: 'left' | 'right' | 'bottom' | 'primary';
}

/**
 * Pure intent resolver picking which monitor/window to observe so cross-monitor commands
 * (e.g. "左屏" or "把B站视频继续播放") capture the right screen even when another window has focus.
 */
export function resolveMonitorIntent(rawText: string): MonitorIntent {
  const t = String(rawText || '').toLowerCase();
  let screenHint: MonitorIntent['screenHint'];
  if (/(左屏|左边.*屏|左侧.*屏|left\s*screen|left\s*monitor)/.test(t)) screenHint = 'left';
  else if (/(右屏|右边.*屏|右侧.*屏|right\s*screen|right\s*monitor)/.test(t)) screenHint = 'right';
  else if (/(下屏|下面.*屏|底部.*屏|底下.*屏|bottom\s*screen)/.test(t)) screenHint = 'bottom';
  else if (/(主屏|中间.*屏|primary\s*screen|main\s*screen)/.test(t)) screenHint = 'primary';

  if (/(桌面|桌面图标|桌面上)/.test(t)) return { scope: 'screen', screenHint: screenHint || 'primary' };
  const hints: Array<{ re: RegExp; hint: string }> = [
    { re: /(b站|哔哩哔哩|bilibili|视频|番剧|播放|暂停|弹幕)/i, hint: 'bilibili|哔哩哔哩|chrome|edge|firefox|potplayer|vlc' },
    { re: /(youtube|油管)/i, hint: 'youtube|chrome|edge|firefox' },
    { re: /(浏览器|网页|chrome|标签页)/i, hint: 'chrome|edge|firefox' },
    { re: /(edge浏览器|edge)/i, hint: 'edge' },
    { re: /(网易云|qq音乐|音乐|歌曲|切歌)/i, hint: '网易云|qq音乐|music|spotify|bilibili' },
    { re: /(微信|wechat)/i, hint: '微信|wechat' },
    { re: /(qq|企鹅)/i, hint: 'qq' },
    { re: /(vscode|代码|编辑器|cursor|ide)/i, hint: 'visual studio code|vscode|cursor|antigravity' },
    { re: /(记事本|notepad|文档|word|excel|ppt)/i, hint: 'notepad|记事本|word|excel|powerpoint|wps' },
    { re: /(steam|游戏|纪念碑谷)/i, hint: 'steam|game|纪念碑谷' },
  ];
  for (const h of hints) {
    if (h.re.test(t)) {
      return { scope: 'window', windowHint: h.hint, screenHint };
    }
  }
  if (screenHint) return { scope: 'screen', screenHint };
  return { scope: 'active' };
}

export interface ParsedHudAction {
  readonly kind: string;
  readonly id?: number;
  readonly x?: number;
  readonly y?: number;
  readonly dx?: number;
  readonly dy?: number;
  readonly toX?: number;
  readonly toY?: number;
  readonly cx?: number;
  readonly cy?: number;
  readonly radius?: number;
  readonly startDeg?: number;
  readonly sweepDeg?: number;
  readonly ms?: number;
  readonly w?: number;
  readonly h?: number;
  readonly key?: string;
  readonly combo?: string;
  readonly delta?: number;
  readonly text?: string;
  readonly submit?: boolean;
  readonly label?: string;
  readonly continue?: boolean;
}

export interface ParsedHudDelegate {
  readonly task: string;
  readonly reason?: string;
}

/**
 * Pure parser stripping `<think>...</think>`, extracting `[[ACTION:{...}]]` and
 * `[[DELEGATE:{...}]]` tags, and removing unnatural CJK<->ASCII Pangu spaces so TTS speaks fluently.
 */
export function parseHudReplyAndActions(rawText: string): {
  cleanText: string;
  thinking: string;
  actions: ParsedHudAction[];
  delegate: ParsedHudDelegate | null;
} {
  const thinkChunks: string[] = [];
  let working = String(rawText ?? '')
    .replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner: string) => {
      const cleaned = String(inner || '').replace(/\s+/g, ' ').trim();
      if (cleaned) thinkChunks.push(cleaned);
      return '';
    })
    .trim();
  const thinking = thinkChunks.join(' ').slice(0, 400);
  const actions: ParsedHudAction[] = [];
  let delegate: ParsedHudDelegate | null = null;
  const delRe = /\[\[?\s*DELEGATE\s*\]?\s*:\s*(\{[\s\S]*?\})\s*\]\]?/gi;
  working = working.replace(delRe, (_full, jsonStr: string) => {
    try {
      const obj = JSON.parse(jsonStr) as Record<string, unknown>;
      const task = typeof obj?.task === 'string' ? obj.task.trim() : '';
      if (task && !delegate) {
        delegate = {
          task: task.slice(0, 300),
          ...(typeof obj.reason === 'string' && obj.reason.trim() ? { reason: obj.reason.trim().slice(0, 80) } : {}),
        };
      }
    } catch {
      /* ignore malformed delegate tag */
    }
    return '';
  });
  // Tolerate minor bracket typos emitted by VLMs (e.g. `[[ACTION]:{...}]]` or `[ACTION:{...}]`)
  const re = /\[\[?\s*ACTION\s*\]?\s*:\s*(\{[\s\S]*?\})\s*\]\]?/gi;
  working = working.replace(re, (_full, jsonStr: string) => {
    try {
      const obj = JSON.parse(jsonStr) as Record<string, unknown>;
      if (obj && typeof obj.kind === 'string' && obj.kind.trim()) {
        actions.push({
          kind: obj.kind.trim().toLowerCase(),
          ...(obj.id !== undefined ? { id: Number(obj.id) } : {}),
          ...(obj.x !== undefined ? { x: Number(obj.x) } : {}),
          ...(obj.y !== undefined ? { y: Number(obj.y) } : {}),
          ...(obj.dx !== undefined ? { dx: Number(obj.dx) } : {}),
          ...(obj.dy !== undefined ? { dy: Number(obj.dy) } : {}),
          ...(obj.toX !== undefined ? { toX: Number(obj.toX) } : {}),
          ...(obj.toY !== undefined ? { toY: Number(obj.toY) } : {}),
          ...(obj.cx !== undefined ? { cx: Number(obj.cx) } : {}),
          ...(obj.cy !== undefined ? { cy: Number(obj.cy) } : {}),
          ...(obj.radius !== undefined ? { radius: Number(obj.radius) } : {}),
          ...(obj.startDeg !== undefined ? { startDeg: Number(obj.startDeg) } : {}),
          ...(obj.sweepDeg !== undefined ? { sweepDeg: Number(obj.sweepDeg) } : {}),
          ...(obj.ms !== undefined ? { ms: Number(obj.ms) } : {}),
          ...(obj.w !== undefined ? { w: Number(obj.w) } : {}),
          ...(obj.h !== undefined ? { h: Number(obj.h) } : {}),
          ...(typeof obj.key === 'string' ? { key: obj.key.trim().toLowerCase() } : {}),
          ...(typeof obj.combo === 'string' ? { combo: obj.combo.trim().toLowerCase() } : {}),
          ...(obj.delta !== undefined ? { delta: Number(obj.delta) } : {}),
          ...(typeof obj.text === 'string' ? { text: obj.text } : {}),
          ...(obj.submit === true ? { submit: true } : {}),
          ...(typeof obj.label === 'string' ? { label: obj.label.trim().slice(0, 60) } : {}),
          ...(obj.continue === true ? { continue: true } : {}),
        });
      }
    } catch {
      /* ignore malformed action tag */
    }
    return '';
  });
  const cleanText = working
    .replace(/\[\[?\s*(?:ACTION|DELEGATE)\s*\]?\s*:[^\]]*\]\]?/gi, '')
    .replace(/([\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])\s+([A-Za-z0-9])/g, '$1$2')
    .replace(/([A-Za-z0-9])\s+([\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])/g, '$1$2')
    .replace(/([\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])\s+([\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af])/g, '$1$2')
    .replace(/\s+([，。！？；：、,.!?;:])/g, '$1')
    .replace(/([，。！？；：、])\s+/g, '$1')
    .trim();
  return { cleanText, thinking, actions, delegate };
}

/**
 * Sentence-pipelined streaming splitter for low-latency TTS:
 * extracts completed spoken sentences while buffering incomplete tail text,
 * cleanly ignoring `<think>...</think>`, `[[ACTION:...]]`, and `[[DELEGATE:...]]` tags.
 */
export function extractCompletedSentences(
  buffer: string,
  minSentenceChars = 6,
): { sentences: string[]; rest: string } {
  const s = String(buffer || '');
  const openThink = s.lastIndexOf('<think>');
  const closeThink = s.lastIndexOf('</think>');
  if (openThink > closeThink) {
    return { sentences: [], rest: s };
  }
  const stripped = s
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/\[\[?\s*(?:ACTION|DELEGATE)\s*\]?\s*:[\s\S]*?\]\]?/gi, '');
  if (/\[\[?\s*(?:ACTION|DELEGATE)/i.test(stripped)) {
    return { sentences: [], rest: stripped };
  }
  const sentences: string[] = [];
  let rest = stripped;
  const re = /([。！？!?…\n]+)/;
  while (true) {
    const m = re.exec(rest);
    if (!m || m.index === undefined) break;
    const endIdx = m.index + m[0].length;
    const candidate = rest.slice(0, endIdx).replace(/\s+/g, ' ').trim();
    if (candidate.length >= minSentenceChars) {
      sentences.push(candidate);
      rest = rest.slice(endIdx);
    } else {
      const nextM = re.exec(rest.slice(endIdx));
      if (!nextM || nextM.index === undefined) break;
      const mergedEnd = endIdx + nextM.index + nextM[0].length;
      const merged = rest.slice(0, mergedEnd).replace(/\s+/g, ' ').trim();
      sentences.push(merged);
      rest = rest.slice(mergedEnd);
    }
  }
  return { sentences, rest };
}

function clipQuote(raw: string, maxChars: number): string {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(4, maxChars - 1))}…`;
}

function formatShortStamp(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Pure deterministic companion-session recap compressor (zero LLM cost, works offline).
 * Summarizes real user/assistant subtitles after `afterId` into:
 *   - `summary` (<= 220 chars): persistent save/self-memory note
 *   - `shortLine` (<= 115 chars): immediate QQ-private working-memory line (owner_private)
 */
export function buildCompanionRecap(input: {
  subtitles: readonly SubtitleItem[];
  mode: LiveHudMode;
  trigger: LiveHudRecapTrigger;
  afterId?: string | null;
  now?: number;
}): CompanionRecap | null {
  const list = Array.isArray(input.subtitles) ? input.subtitles : [];
  let startIdx = 0;
  if (input.afterId) {
    const idx = list.findIndex((item) => item.id === input.afterId);
    if (idx >= 0) startIdx = idx + 1;
  }
  const fresh = list
    .slice(startIdx)
    .filter((item) => (item.role === 'user' || item.role === 'assistant') && String(item.text || '').trim().length > 0);
  if (fresh.length === 0) return null;

  const userLines = fresh.filter((item) => item.role === 'user');
  const assistantLines = fresh.filter((item) => item.role === 'assistant');
  const ts = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now();
  const modeLabel = MODE_LABEL_ZH[input.mode] || input.mode;
  const stamp = formatShortStamp(ts);

  const pickSnippets = (items: readonly SubtitleItem[], maxItems: number, maxLen: number): string => {
    const picked = items.slice(-maxItems).map((it) => `「${clipQuote(it.text, maxLen)}」`);
    return picked.join('');
  };

  const parts: string[] = [];
  if (userLines.length > 0) parts.push(`你聊到${pickSnippets(userLines, 2, 26)}`);
  if (assistantLines.length > 0) parts.push(`伙伴回应${pickSnippets(assistantLines, 2, 32)}`);
  const summaryRaw = `[陪伴复盘·${stamp}·${modeLabel}] 共${fresh.length}条互动：${parts.join('；')}。`;
  const summary = clipQuote(summaryRaw, 220);

  const shortParts: string[] = [];
  if (userLines.length > 0) shortParts.push(`你提了「${clipQuote(userLines[userLines.length - 1].text, 24)}」`);
  if (assistantLines.length > 0) shortParts.push(`我回了「${clipQuote(assistantLines[assistantLines.length - 1].text, 28)}」`);
  const shortLine = clipQuote(`陪伴复盘(${modeLabel})：${shortParts.join('；')}`, 115);

  return {
    summary,
    shortLine,
    count: fresh.length,
    userCount: userLines.length,
    assistantCount: assistantLines.length,
    lastId: fresh[fresh.length - 1].id,
    mode: input.mode,
    trigger: input.trigger,
    ts,
  };
}

export function createLiveHudBus(
  initialConfig: Partial<LiveHudConfig> = {},
  now: () => number = () => Date.now(),
  maxSubtitles = 60,
) {
  const initSanitized = sanitizeLiveHudConfig(initialConfig as Record<string, unknown>, DEFAULT_LIVE_HUD_CONFIG);
  let config: LiveHudConfig = initSanitized.ok ? initSanitized.config : { ...DEFAULT_LIVE_HUD_CONFIG };
  const speechQueue = createInterruptibleSpeechQueue(now);
  const subtitles: SubtitleItem[] = [];
  const traces: HudTraceEntry[] = [];
  const maxTraces = 40;
  const listeners = new Set<(ev: LiveHudEvent) => void>();
  let activeReticle: ReticleAction | null = null;
  let lastRecapSubtitleId: string | null = null;
  let lastRecapSaveId: string | null = null;
  let lastRecapBridgeId: string | null = null;
  let agentStatus: HudAgentStatus = 'idle';
  let agentStatusLabel = '';
  let seq = 0;
  let traceSeq = 0;

  function emit(ev: LiveHudEvent): void {
    for (const fn of listeners) {
      try {
        fn(ev);
      } catch {
        /* isolate faulty SSE listener */
      }
    }
  }

  function pushSubtitle(input: {
    role: 'user' | 'assistant' | 'system';
    speaker?: string;
    text: string;
    meta?: Record<string, unknown>;
  }): SubtitleItem | null {
    const text = String(input.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    const defaultSpeaker =
      input.role === 'user' ? '你' : input.role === 'assistant' ? '伙伴' : '系统';
    const item: SubtitleItem = {
      id: `sub-${++seq}`,
      role: input.role,
      speaker: String(input.speaker ?? '').trim() || defaultSpeaker,
      text: text.slice(0, 600),
      generation: speechQueue.getGeneration(),
      ts: now(),
      ...(input.meta ? { meta: input.meta } : {}),
    };
    subtitles.push(item);
    while (subtitles.length > maxSubtitles) subtitles.shift();
    if (config.captionVisible === false) {
      config = { ...config, captionVisible: true };
      emit({ type: 'config', config });
    }
    emit({ type: 'subtitle', item });
    return item;
  }

  function updateConfig(patch: Record<string, unknown>) {
    const res = sanitizeLiveHudConfig(patch, config);
    if (!res.ok) return res;
    config = res.config;
    if (config.mode === 'companion' && config.companionLockNoInput && activeReticle) {
      activeReticle = null;
      emit({ type: 'reticle', reticle: null, ts: now() });
    }
    emit({ type: 'config', config, ts: now() });
    return { ok: true as const, config };
  }

  function setMode(modeRaw: unknown) {
    const m = String(modeRaw ?? '').trim() as LiveHudMode;
    if (!VALID_MODES.has(m)) {
      return { ok: false as const, error: 'invalid_mode' };
    }
    const prevMode = config.mode;
    config = { ...config, mode: m };
    // Leaving control mode invalidates any in-flight action generation immediately (HUD-01).
    if (prevMode === 'control' && m !== 'control') {
      interrupt('mode_exit_control');
    } else if (m !== 'control' && activeReticle) {
      activeReticle = null;
      emit({ type: 'reticle', reticle: null, ts: now() });
    }
    emit({ type: 'mode', mode: m, ts: now() });
    return { ok: true as const, mode: m, config };
  }

  function setReticle(raw: {
    kind?: unknown;
    x?: unknown;
    y?: unknown;
    toX?: unknown;
    toY?: unknown;
    label?: unknown;
  }) {
    const kind = String(raw.kind ?? 'click').trim() as ReticleKind;
    if (!VALID_RETICLE.has(kind)) {
      return { ok: false as const, blocked: false as const, reason: 'invalid_reticle_kind' };
    }
    const isDrawOnly = DRAW_ONLY_ANNOTATION_KINDS.has(kind);
    // Allow safe draw-only visual annotations in companion mode while hard-blocking interactive input actions.
    if (!isDrawOnly) {
      if (config.mode === 'companion' && config.companionLockNoInput) {
        return { ok: false as const, blocked: true as const, reason: 'companion_input_locked' };
      }
      if (config.mode !== 'control') {
        return { ok: false as const, blocked: true as const, reason: 'control_mode_required' };
      }
    }
    const clamp01 = (v: unknown) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return 0.5;
      return Math.round(Math.max(0, Math.min(1, n)) * 1000) / 1000;
    };
    const w = raw.w !== undefined ? Math.round(Math.max(0.02, Math.min(1, Number(raw.w))) * 1000) / 1000 : undefined;
    const h = raw.h !== undefined ? Math.round(Math.max(0.02, Math.min(1, Number(raw.h))) * 1000) / 1000 : undefined;
    const ttlMs = raw.ttlMs !== undefined ? Math.max(1000, Math.min(12000, Math.round(Number(raw.ttlMs)))) : undefined;
    const action: ReticleAction = {
      id: `ret-${++seq}`,
      kind,
      x: clamp01(raw.x),
      y: clamp01(raw.y),
      ...(kind === 'arc_drag' || kind === 'arrow' ? { toX: clamp01(raw.toX), toY: clamp01(raw.toY) } : {}),
      ...(Number.isFinite(w) ? { w } : {}),
      ...(Number.isFinite(h) ? { h } : {}),
      ...(Number.isFinite(ttlMs) ? { ttlMs } : {}),
      label: String(raw.label ?? kind).trim().slice(0, 60) || kind,
      ts: now(),
    };
    activeReticle = action;
    emit({ type: 'reticle', reticle: action, ts: now() });
    return { ok: true as const, reticle: action };
  }

  function enqueueAssistantSpeech(
    text: string,
    opts?: { speaker?: string; firstChunkMaxChars?: number; chunkMaxChars?: number },
  ): { subtitle: SubtitleItem | null; chunks: SpeechChunk[]; generation: number } {
    const subtitle = pushSubtitle({ role: 'assistant', speaker: opts?.speaker, text });
    const chunks = speechQueue.enqueueText(text, {
      firstChunkMaxChars: opts?.firstChunkMaxChars ?? 22,
      chunkMaxChars: opts?.chunkMaxChars ?? 56,
    });
    // Bound pending speech queue so headless/slow consumers never grow unbounded (HUD-07).
    const MAX_PENDING_SPEECH = 40;
    while (speechQueue.size() > MAX_PENDING_SPEECH) {
      speechQueue.next();
    }
    const generation = speechQueue.getGeneration();
    if (chunks.length > 0) {
      emit({ type: 'speech', generation, chunks });
    }
    return { subtitle, chunks, generation };
  }

  function evaluatePartialSpeech(partialText: string, silenceMs: number): EarlyTurnDecision {
    return evaluateEarlyTurnDecision({
      partialText,
      silenceMs,
      hasVisualTarget: activeReticle !== null,
      hasActiveAction: speechQueue.size() > 0 || activeReticle !== null,
    });
  }

  function interrupt(reason = 'user_barge_in') {
    const { generation, cancelled } = speechQueue.interrupt();
    const hadReticle = activeReticle !== null;
    activeReticle = null;
    agentStatus = 'idle';
    agentStatusLabel = '';
    const ts = now();
    if (hadReticle) emit({ type: 'reticle', reticle: null, ts });
    emit({ type: 'status', status: 'idle', label: '', ts });
    emit({
      type: 'interrupt',
      generation,
      reason: String(reason || 'user_barge_in').slice(0, 64),
      cancelledCount: cancelled.length,
      ts,
    });
    return { ok: true as const, generation, cancelledCount: cancelled.length, ts };
  }

  function subscribe(fn: (ev: LiveHudEvent) => void): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  function consumePendingRecap(trigger: LiveHudRecapTrigger = 'manual'): CompanionRecap | null {
    const recap = buildCompanionRecap({
      subtitles,
      mode: config.mode,
      trigger,
      afterId: lastRecapSubtitleId,
      now: now(),
    });
    if (recap) {
      lastRecapSubtitleId = recap.lastId;
    }
    return recap;
  }

  function peekPendingRecap(dest: 'save' | 'bridge', trigger: LiveHudRecapTrigger = 'manual'): CompanionRecap | null {
    const afterId = dest === 'save' ? lastRecapSaveId : lastRecapBridgeId;
    return buildCompanionRecap({
      subtitles,
      mode: config.mode,
      trigger,
      afterId,
      now: now(),
    });
  }

  function ackRecap(dest: 'save' | 'bridge', lastId: string): void {
    if (!lastId) return;
    if (dest === 'save') lastRecapSaveId = lastId;
    else lastRecapBridgeId = lastId;
    if (lastRecapSaveId && lastRecapBridgeId && lastRecapSaveId === lastRecapBridgeId) {
      lastRecapSubtitleId = lastRecapSaveId;
    }
  }

  function setRecapWatermarks(marks: { saveId?: string | null; bridgeId?: string | null; legacyId?: string | null }): void {
    if (marks.saveId !== undefined) lastRecapSaveId = marks.saveId || null;
    if (marks.bridgeId !== undefined) lastRecapBridgeId = marks.bridgeId || null;
    if (marks.legacyId !== undefined) lastRecapSubtitleId = marks.legacyId || null;
  }

  function getRecapWatermarks() {
    return {
      saveId: lastRecapSaveId,
      bridgeId: lastRecapBridgeId,
      legacyId: lastRecapSubtitleId,
    };
  }

  function clearSession(reason = 'slot_switch'): void {
    interrupt(reason);
    subtitles.length = 0;
    traces.length = 0;
    lastRecapSubtitleId = null;
    lastRecapSaveId = null;
    lastRecapBridgeId = null;
    emit({ type: 'subtitle', item: { id: `sub-${++seq}`, role: 'system', speaker: '系统', text: '已切换存档，浮窗会话已隔离。', generation: speechQueue.getGeneration(), ts: now() } });
  }

  function getSnapshot() {
    return {
      config,
      generation: speechQueue.getGeneration(),
      pendingSpeechChunks: speechQueue.size(),
      activeReticle,
      subtitles: subtitles.slice(-maxSubtitles),
      traces: traces.slice(-maxTraces),
      agentStatus,
      agentStatusLabel,
      subscribers: listeners.size,
      lastRecapSubtitleId,
      cuaBackends: CUA_BACKENDS,
      ecosystem: UPSTREAM_ECOSYSTEM,
    };
  }

  function pushTrace(input: Omit<HudTraceEntry, 'id' | 'ts'> & { ts?: number }): HudTraceEntry {
    const item: HudTraceEntry = {
      id: `tr-${++traceSeq}`,
      step: Math.max(1, Math.round(Number(input.step) || 1)),
      kind: input.kind,
      summary: String(input.summary || '').trim().slice(0, 220),
      ...(input.think ? { think: String(input.think).trim().slice(0, 400) } : {}),
      ...(input.model ? { model: String(input.model).trim().slice(0, 80) } : {}),
      ...(typeof input.ok === 'boolean' ? { ok: input.ok } : {}),
      ...(typeof input.changed === 'boolean' ? { changed: input.changed } : {}),
      ...(Number.isFinite(input.diffRatio) ? { diffRatio: Number(input.diffRatio) } : {}),
      ...(Number.isFinite(input.ms) ? { ms: Math.round(Number(input.ms)) } : {}),
      ts: Number.isFinite(input.ts) ? Number(input.ts) : now(),
    };
    traces.push(item);
    while (traces.length > maxTraces) traces.shift();
    emit({ type: 'trace', item });
    return item;
  }

  function hydrateTraces(items: readonly Partial<HudTraceEntry>[]): number {
    if (!Array.isArray(items) || items.length === 0) return 0;
    traces.length = 0;
    let maxId = traceSeq;
    for (const raw of items.slice(-maxTraces)) {
      if (!raw || !raw.kind || !raw.summary) continue;
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `tr-${++maxId}`;
      const m = /^tr-(\d+)$/.exec(id);
      if (m) maxId = Math.max(maxId, Number(m[1]));
      traces.push({
        id,
        step: Math.max(1, Math.round(Number(raw.step) || 1)),
        kind: raw.kind as HudTraceKind,
        summary: String(raw.summary).trim().slice(0, 220),
        ...(raw.think ? { think: String(raw.think).trim().slice(0, 400) } : {}),
        ...(raw.model ? { model: String(raw.model).trim().slice(0, 80) } : {}),
        ...(typeof raw.ok === 'boolean' ? { ok: raw.ok } : {}),
        ...(typeof raw.changed === 'boolean' ? { changed: raw.changed } : {}),
        ...(Number.isFinite(Number(raw.diffRatio)) ? { diffRatio: Number(raw.diffRatio) } : {}),
        ...(Number.isFinite(Number(raw.ms)) ? { ms: Math.round(Number(raw.ms)) } : {}),
        ts: Number.isFinite(Number(raw.ts)) ? Number(raw.ts) : now(),
      });
    }
    traceSeq = Math.max(traceSeq, maxId);
    return traces.length;
  }

  function notifyOverlay(overlay: { running: boolean; pid: number | null }): void {
    emit({
      type: 'overlay',
      overlay: { running: Boolean(overlay.running), pid: overlay.pid ?? null },
      ts: now(),
    });
  }

  function notifyLiveStream(liveStream: Record<string, unknown>): void {
    emit({
      type: 'live_stream',
      liveStream: liveStream && typeof liveStream === 'object' ? { ...liveStream } : { state: 'stopped', running: false },
      ts: now(),
    });
  }

  function hydrateSubtitles(items: readonly Partial<SubtitleItem>[]): number {
    if (!Array.isArray(items) || items.length === 0) return 0;
    subtitles.length = 0;
    let maxSeq = seq;
    for (const raw of items.slice(-maxSubtitles)) {
      if (!raw || (raw.role !== 'user' && raw.role !== 'assistant' && raw.role !== 'system')) continue;
      const text = String(raw.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `sub-${++maxSeq}`;
      const m = /^sub-(\d+)$/.exec(id);
      if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
      subtitles.push({
        id,
        role: raw.role,
        speaker: String(raw.speaker ?? '').trim() || (raw.role === 'user' ? '你' : raw.role === 'assistant' ? '伙伴' : '系统'),
        text: text.slice(0, 600),
        generation: Number.isFinite(Number(raw.generation)) ? Number(raw.generation) : 0,
        ts: Number.isFinite(Number(raw.ts)) ? Number(raw.ts) : now(),
        ...(raw.meta && typeof raw.meta === 'object' ? { meta: raw.meta } : {}),
      });
    }
    seq = Math.max(seq, maxSeq);
    return subtitles.length;
  }

  function setStatus(status: HudAgentStatus, label = ''): void {
    agentStatus = status;
    agentStatusLabel = String(label || '').trim().slice(0, 48);
    emit({ type: 'status', status: agentStatus, label: agentStatusLabel, ts: now() });
  }

  return {
    getConfig: () => config,
    getSnapshot,
    updateConfig,
    setMode,
    setReticle,
    setStatus,
    pushSubtitle,
    hydrateSubtitles,
    pushTrace,
    hydrateTraces,
    enqueueAssistantSpeech,
    evaluatePartialSpeech,
    interrupt,
    notifyOverlay,
    notifyLiveStream,
    subscribe,
    consumePendingRecap,
    peekPendingRecap,
    ackRecap,
    setRecapWatermarks,
    getRecapWatermarks,
    clearSession,
    nextSpeechChunk: () => speechQueue.next(),
  };
}
