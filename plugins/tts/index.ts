// tts · Breeze TTS 2 + LoRA(r4-500) 文本 → wav；带试听页。
//
// 分层：路由（handler）只做校验、编排、落盘，引擎细节全在 provider 层。
//   provider = breeze：OpenAI 兼容 /v1/audio/speech（默认 127.0.0.1:9881），返回裸 PCM 24kHz s16le，
//                       忙时 409；本插件负责补 WAV 头。参数口径来自 voice-lab/service/workbench.py。
//   provider = none  ：离线占位，health 恒 ready:false、synth 恒 503，不抛不崩。
// 红线：引擎地址只从环境变量读（请求体传 URL 一律忽略）；文件名全部由插件生成，
//       任何请求字段都不参与路径拼接（audio 路由只接受严格正则的 id）。
// 启停：进程动刀统一收敛在 server/data/local/tts-ops.ts，本插件只做路由编排，
//       绝不出现 child_process / spawn（plugin-check 硬红线）。

import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { SETTINGS_FILE } from '../../server/config.ts';
import { bridgeApi } from '../../server/data/local/bridge-client.ts';
import { handleWrite } from '../../server/plugins/write-gate.ts';
import {
  getTtsServiceStatus,
  restartTtsService,
  startTtsService,
  stopTtsService,
} from '../../server/data/local/tts-ops.ts';
import {
  TTS_ENGINE_CATALOG,
  defaultEngineConfig,
  getEngineSpec,
  loadPersistedTtsEngine,
  sanitizeTtsEngineConfig,
  savePersistedTtsEngineAtomic,
  type PersistedTtsEngineConfig,
  type TtsEngineId,
} from '../../server/core/tts-providers.ts';
import { getZeroPythonVoiceHealth, synthesizeZeroPythonTts } from '../../server/core/zero-python-voice.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENGINE_CFG_FILE = path.join(REPO_ROOT, 'user-data', 'tts-engine.json');

function resolveDeclaredTtsService() {
  const cfg = loadPersistedTtsEngine(ENGINE_CFG_FILE);
  if (!cfg || cfg.provider === 'breeze') {
    return {
      label: 'Breeze TTS 2',
      sub: 'Breeze TTS 2 · LoRA r4-500',
      ports: [9881] as readonly number[],
      locatePorts: [9881] as readonly number[],
      cmdlineKeywords: ['breeze_infer.api'] as readonly string[],
    };
  }
  if (cfg.provider === 'none') {
    return {
      label: 'TTS（已禁用）',
      sub: '离线占位 · 未启用推理',
      ports: [] as readonly number[],
      locatePorts: [] as readonly number[],
      cmdlineKeywords: [] as readonly string[],
    };
  }
  if (cfg.provider === 'system-native') {
    return {
      label: '系统原生零依赖 TTS',
      sub: 'Win SAPI / macOS say / sherpa-onnx · 0 GB',
      ports: [] as readonly number[],
      locatePorts: [] as readonly number[],
      cmdlineKeywords: [] as readonly string[],
    };
  }
  let activePort = 9881;
  try {
    const parsed = new URL(cfg.endpoint);
    const num = Number(parsed.port);
    if (Number.isInteger(num) && num > 0 && num <= 65535) activePort = num;
  } catch {
    activePort = 9881;
  }
  const spec = getEngineSpec(cfg.provider);
  const kw =
    cfg.provider === 'qwen3-tts'
      ? ['qwen3-tts-server.py']
      : cfg.provider === 'gpt-sovits'
        ? ['gpt-sovits-server.py']
        : [cfg.provider];
  return {
    label: spec ? spec.name : cfg.provider,
    sub: `${spec ? spec.name : cfg.provider} · :${activePort}`,
    ports: [activePort] as readonly number[],
    locatePorts: [activePort] as readonly number[],
    cmdlineKeywords: kw as readonly string[],
  };
}

const DECLARED_TTS_SERVICE = resolveDeclaredTtsService();

export const pageMeta = {
  sub: DECLARED_TTS_SERVICE.sub,
  icon: 'layers',
  stage: 'now',
  featureIds: [],
};

/**
 * 本插件的受控服务声明（总控页由 /api/system/services 动态汇总，不再在 system-ops.ts 写死 tts 行）。
 * 根据 user-data/tts-engine.json 动态反映当前启用引擎与端口，避免切换引擎后侧边栏仍误报旧端口 :9881。
 */
export const service = {
  label: DECLARED_TTS_SERVICE.label,
  root: 'tts',
  entry: 'tts-ops.ts',
  ports: DECLARED_TTS_SERVICE.ports,
  locatePorts: DECLARED_TTS_SERVICE.locatePorts,
  cmdlineKeywords: DECLARED_TTS_SERVICE.cmdlineKeywords,
  mode: 'ondemand',
  includeInBatch: false,
  tokenAction: 'service',
  customLifecycle: true,
  route: { start: '/api/tts/start', stop: '/api/tts/stop', restart: '/api/tts/restart', bodyShape: 'empty' },
  actionTimeouts: { start: 210_000, stop: 35_000, restart: 210_000 },
} as const;

/* ------------------------------------------------------------------ */
/* 常量与配置（全部只读自环境变量；不接受请求体注入）                     */
/* ------------------------------------------------------------------ */

const DEFAULT_ENDPOINT = 'http://127.0.0.1:9881';
const ENGINE_ID = 'breeze';
/** 指纹口径后缀：与 workbench.py 的 MODEL_ID 对齐，换模型必须改这里。 */
const MODEL_TAG = 'breeze-r4-500';
const DEFAULT_VOICE = 'cx427_main';
const MAX_TEXT_CHARS = 500;
const MIN_SPEED = 0.5;
const MAX_SPEED = 2.0;
const HEALTH_TIMEOUT_MS = 2500;
const SYNTH_TIMEOUT_MS = 360_000;
/** 官方引擎是全局单请求锁，忙时返回 409；退避重试次数与间隔。
   单句推理 8~15s，忙时可能是一整轮请求在排队 ⇒ 窗口必须覆盖一次完整推理，不能只等两三秒
   （2026-11-16 实测：3×0.9s 窗口在并发下必然 engine_busy 失败）。 */
const BUSY_RETRY = 40;
const BUSY_SLEEP_MS = 1500;
const MAX_BODY_BYTES = 32 * 1024;
/** 输出文件 id：tts-<yyyymmdd-hhmmss>-<rand4>，audio 路由只认这个形状。 */
const FILE_ID_RE = /^tts-\d{8}-\d{6}-[0-9a-f]{4}$/;

/** 参考音档案与情绪映射的默认位置：支持 env 覆盖，缺省基于 repo root 的同级 voice-lab 解析（无盘符硬编码）。 */
const VOICE_LAB_ROOT = (process.env.TARS_VOICE_LAB_DIR ?? '').trim() || path.resolve(REPO_ROOT, '..', 'voice-lab');
const DEFAULT_REFS_PATH =
  (process.env.TARS_TTS_REFS_PATH ?? '').trim() ||
  (process.env.TARS_TTS_REFS ?? '').trim() ||
  path.join(VOICE_LAB_ROOT, 'service', 'refs.json');
const DEFAULT_EMOTIONS_PATH =
  (process.env.TARS_TTS_EMOTIONS_PATH ?? '').trim() ||
  (process.env.TARS_TTS_EMOTIONS ?? '').trim() ||
  path.join(VOICE_LAB_ROOT, 'service', 'emotion_map.json');

type RefEntry = {
  path?: string;
  text?: string;
  tags?: string[];
  dur?: number;
};

type EmotionEntry = {
  ref_id?: string;
  aliases?: string[];
  instruction?: string | null;
  cfg_scale?: number;
  prefix?: string;
  ref_pool?: string[];
};

type SynthInput = {
  text: string;
  refPath: string;
  refText: string;
  instruction: string | null;
  cfgScale: number;
  seed: number;
  speed?: number;
  voiceId?: string;
};

type SynthOutput = { wav: Buffer; durationSec: number; sampleRate: number };

type HealthResult = { ready: boolean; detail: string };

type Provider = {
  id: string;
  endpoint: string;
  health(): Promise<HealthResult>;
  synth(input: SynthInput): Promise<SynthOutput>;
};

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function optStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

function optNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function charLen(s: string): number {
  return Array.from(s).length;
}

const MAX_INSTRUCTION_CHARS = 40;

/** 单行清洗并硬截断自定义语气提示词（防控制符/伪指令注入与超长干扰）。 */
export function sanitizeTtsInstruction(raw: unknown): { text: string; truncated: boolean } {
  if (typeof raw !== 'string') return { text: '', truncated: false };
  let s = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/<\|[^|]{0,40}\|>|<<SYS>>|\[SYSTEM\]|【系统】/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return { text: '', truncated: false };
  const chars = Array.from(s);
  if (chars.length <= MAX_INSTRUCTION_CHARS) return { text: s, truncated: false };
  return { text: chars.slice(0, MAX_INSTRUCTION_CHARS).join('').trim(), truncated: true };
}

function pad2(n: number): string {
  return n < 10 ? '0' + String(n) : String(n);
}

/** tts-<yyyymmdd-hhmmss>-<4 hex>：唯一、无用户输入、无路径语义。 */
function makeFileId(now: Date): string {
  const stamp =
    String(now.getFullYear()) +
    pad2(now.getMonth() + 1) +
    pad2(now.getDate()) +
    '-' +
    pad2(now.getHours()) +
    pad2(now.getMinutes()) +
    pad2(now.getSeconds());
  return 'tts-' + stamp + '-' + randomBytes(2).toString('hex');
}

/** 裸 PCM（16bit 单声道小端）补 44 字节 RIFF 头。 */
function wrapPcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const channels = 1;
  const bits = 16;
  const byteRate = (sampleRate * channels * bits) / 8;
  const blockAlign = (channels * bits) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function wavDurationSec(wav: Buffer): number {
  if (wav.length < 44) return 0;
  const byteRate = wav.readUInt32LE(28);
  const dataLen = wav.readUInt32LE(40);
  if (byteRate <= 0) return 0;
  return Math.round((dataLen / byteRate) * 100) / 100;
}

/** 带超时的 JSON POST（只用于同机回环引擎探活/合成）。 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* provider：breeze                                                    */
/* ------------------------------------------------------------------ */

function makeBreezeProvider(endpoint: string): Provider {
  return {
    id: ENGINE_ID,
    endpoint,

    async health(): Promise<HealthResult> {
      try {
        const r = await fetchWithTimeout(
          endpoint + '/health',
          { method: 'GET' },
          HEALTH_TIMEOUT_MS,
        );
        if (r.status === 503) {
          return { ready: false, detail: 'loading' };
        }
        if (!r.ok) {
          return { ready: false, detail: 'http_' + String(r.status) };
        }
        const j = (await r.json()) as { status?: string; sample_rate?: number };
        if (j && j.status === 'ok') {
          const rate = typeof j.sample_rate === 'number' ? j.sample_rate : 0;
          return { ready: true, detail: rate > 0 ? 'ok · ' + String(rate) + ' Hz' : 'ok' };
        }
        return { ready: false, detail: typeof j?.status === 'string' ? j.status : 'unknown' };
      } catch (err) {
        const e = err as { name?: string; message?: string };
        const reason = e?.name === 'AbortError' ? 'timeout' : (e?.message || 'unreachable');
        return { ready: false, detail: 'unreachable: ' + reason };
      }
    },

    async synth(input: SynthInput): Promise<SynthOutput> {
      const refBuf = readFileSync(input.refPath);

      let lastDetail = '';
      for (let attempt = 1; attempt <= BUSY_RETRY; attempt += 1) {
        // 引擎只吃 multipart 表单（api.py: text/instruction/cfg_scale/ref_audio/ref_text/seed），
        // 不接 JSON；voice / response_format / speed 在引擎 schema 里不存在，一律不转发。
        const form = new FormData();
        form.set('text', input.text);
        form.set('cfg_scale', String(input.cfgScale));
        form.set('seed', String(input.seed));
        form.set('ref_text', input.refText || '');
        if (input.instruction) form.set('instruction', input.instruction);
        // 参考音必带（音色来源）；接口要求 ref_audio / ref_text 成对出现。
        form.append(
          'ref_audio',
          new Blob([new Uint8Array(refBuf)], { type: 'audio/wav' }),
          path.basename(input.refPath),
        );

        let resp: Response;
        try {
          resp = await fetchWithTimeout(
            endpoint + '/v1/audio/speech',
            { method: 'POST', body: form },
            SYNTH_TIMEOUT_MS,
          );
        } catch (err) {
          const e = err as { name?: string; message?: string };
          lastDetail = e?.name === 'AbortError' ? 'engine_timeout' : (e?.message || 'unreachable');
          if (e?.name === 'AbortError') break; // 超时不重试，直接报
          await sleep(BUSY_SLEEP_MS);
          continue;
        }

        if (resp.status === 409) {
          lastDetail = 'engine_busy';
          await sleep(BUSY_SLEEP_MS);
          continue;
        }
        if (!resp.ok) {
          const rawText = (await resp.text().catch(() => '')).slice(0, 300).replace(/\s+/g, ' ');
          // 422（表单字段缺失/类型不符）与其它 4xx 归 engine_rejected；5xx 归 engine_error；
          // detail 保留引擎返回原文，不再吞成不带详情的 engine_http_500。
          const code = resp.status >= 500 ? 'engine_error' : 'engine_rejected';
          throw new EngineError(code, `engine_http_${String(resp.status)}${rawText ? ': ' + rawText : ''}`);
        }

        const raw = Buffer.from(await resp.arrayBuffer());
        if (raw.length === 0) throw new EngineError('engine_empty', 'empty audio');

        let sampleRate = 24000;
        const headerRate = Number(optStr(resp.headers.get('x-sample-rate')) || '');
        if (Number.isFinite(headerRate) && headerRate > 0) sampleRate = headerRate;

        if (raw.subarray(0, 4).toString('ascii') === 'RIFF') {
          return { wav: raw, durationSec: wavDurationSec(raw), sampleRate };
        }
        const pcm = raw.length % 2 === 1 ? Buffer.concat([raw, Buffer.alloc(1)]) : raw;
        const wav = wrapPcmToWav(pcm, sampleRate);
        return { wav, durationSec: wavDurationSec(wav), sampleRate };
      }
      throw new EngineError('engine_busy', lastDetail || 'retry_exhausted');
    },
  };
}

/** 将后端返回的 WAV 或裸 PCM 统一解包为 SynthOutput。 */
function decodeAudioPayload(raw: Buffer, headerRate: string | null, fallbackRate = 24000): SynthOutput {
  if (raw.length === 0) throw new EngineError('engine_empty', 'empty audio');
  let sampleRate = fallbackRate;
  const parsedRate = Number(headerRate || '');
  if (Number.isFinite(parsedRate) && parsedRate > 0) sampleRate = parsedRate;
  if (raw.subarray(0, 4).toString('ascii') === 'RIFF') {
    const wavRate = raw.length >= 28 ? raw.readUInt32LE(24) : sampleRate;
    return { wav: raw, durationSec: wavDurationSec(raw), sampleRate: wavRate > 0 ? wavRate : sampleRate };
  }
  const pcm = raw.length % 2 === 1 ? Buffer.concat([raw, Buffer.alloc(1)]) : raw;
  const wav = wrapPcmToWav(pcm, sampleRate);
  return { wav, durationSec: wavDurationSec(wav), sampleRate };
}

/** 轻量通用探活（/health，404 时回退 fallbackPath）。 */
async function probeLightweightHealth(endpoint: string, fallbackPath?: string): Promise<HealthResult> {
  const paths = fallbackPath ? ['/health', fallbackPath] : ['/health'];
  for (const suffix of paths) {
    try {
      const r = await fetchWithTimeout(endpoint + suffix, { method: 'GET' }, HEALTH_TIMEOUT_MS);
      if (r.status === 503) return { ready: false, detail: 'loading' };
      if (r.status === 404 && suffix === '/health' && fallbackPath) continue;
      if (!r.ok) return { ready: false, detail: 'http_' + String(r.status) };
      const ct = String(r.headers.get('content-type') || '');
      if (ct.includes('json')) {
        const j = (await r.json().catch(() => ({}))) as { status?: string; sample_rate?: number; provider?: string };
        const rate = typeof j.sample_rate === 'number' && j.sample_rate > 0 ? ` · ${j.sample_rate} Hz` : '';
        const prov = typeof j.provider === 'string' && j.provider ? ` · ${j.provider}` : '';
        if (!j.status || j.status === 'ok' || j.status === 'ready') {
          return { ready: true, detail: `ok${prov}${rate}` };
        }
        return { ready: false, detail: String(j.status) };
      }
      return { ready: true, detail: 'ok' };
    } catch (err) {
      if (suffix === '/health' && fallbackPath) continue;
      const e = err as { name?: string; message?: string };
      const reason = e?.name === 'AbortError' ? 'timeout' : (e?.message || 'unreachable');
      return { ready: false, detail: 'unreachable: ' + reason };
    }
  }
  return { ready: false, detail: 'unreachable' };
}

/** 探活并拉取引擎支持热切的模型列表（支持 /models 的服务端如 faster-qwen3-tts）。 */
type DiscoveredModel = { id: string; label: string; sizeMb?: number; active?: boolean };

async function fetchRemoteModels(endpoint: string): Promise<{ active: string | null; models: DiscoveredModel[] }> {
  if (!endpoint || endpoint === '-') return { active: null, models: [] };
  try {
    const r = await fetchWithTimeout(endpoint + '/models', { method: 'GET' }, HEALTH_TIMEOUT_MS);
    if (!r.ok) return { active: null, models: [] };
    const j = (await r.json().catch(() => ({}))) as { active?: string; models?: unknown[] };
    const list = Array.isArray(j.models)
      ? j.models
          .map((item): DiscoveredModel | null => {
            if (!item || typeof item !== 'object') return null;
            const rec = item as Record<string, unknown>;
            const id = typeof rec.id === 'string' ? rec.id.trim() : '';
            if (!id) return null;
            const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : id;
            const sizeMb = typeof rec.sizeMb === 'number' && Number.isFinite(rec.sizeMb) ? rec.sizeMb : undefined;
            const active = rec.active === true;
            return { id, label, sizeMb, active };
          })
          .filter((x): x is DiscoveredModel => x !== null)
      : [];
    return { active: typeof j.active === 'string' ? j.active : null, models: list };
  } catch {
    return { active: null, models: [] };
  }
}

async function switchRemoteModel(
  endpoint: string,
  model: string,
): Promise<{ ok: boolean; switched: boolean; active?: string; loadMs?: number; error?: string }> {
  try {
    const r = await fetchWithTimeout(
      endpoint + '/v1/models/switch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
      },
      90_000,
    );
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) {
      return { ok: false, switched: false, error: String(j.detail || j.error || `http_${r.status}`) };
    }
    return {
      ok: true,
      switched: j.switched === true,
      active: typeof j.active === 'string' ? j.active : model,
      loadMs: typeof j.loadMs === 'number' ? j.loadMs : undefined,
    };
  } catch (err) {
    const e = err as { name?: string; message?: string };
    return { ok: false, switched: false, error: e?.name === 'AbortError' ? 'switch_timeout' : String(e?.message || err) };
  }
}

/** Qwen3-TTS 1.7B/0.6B (faster-qwen3-tts) provider：multipart /v1/audio/speech。 */
function makeQwen3TtsProvider(endpoint: string): Provider {
  return {
    id: 'qwen3-tts',
    endpoint,
    health: () => probeLightweightHealth(endpoint),
    async synth(input: SynthInput): Promise<SynthOutput> {
      const refBuf = readFileSync(input.refPath);
      const form = new FormData();
      form.set('text', input.text);
      form.set('ref_text', input.refText || '');
      form.set('speed', String(input.speed ?? 1.0));
      if (input.instruction) form.set('instruction', input.instruction);
      form.append(
        'ref_audio',
        new Blob([new Uint8Array(refBuf)], { type: 'audio/wav' }),
        path.basename(input.refPath),
      );
      let resp: Response;
      try {
        resp = await fetchWithTimeout(endpoint + '/v1/audio/speech', { method: 'POST', body: form }, 90_000);
      } catch (err) {
        const e = err as { name?: string; message?: string };
        throw new EngineError(e?.name === 'AbortError' ? 'engine_timeout' : 'engine_error', String(e?.message || err));
      }
      if (!resp.ok) {
        const rawText = (await resp.text().catch(() => '')).slice(0, 300).replace(/\s+/g, ' ');
        throw new EngineError(resp.status >= 500 ? 'engine_error' : 'engine_rejected', `engine_http_${resp.status}${rawText ? ': ' + rawText : ''}`);
      }
      return decodeAudioPayload(Buffer.from(await resp.arrayBuffer()), optStr(resp.headers.get('x-sample-rate')));
    },
  };
}

/** 通用 OpenAI 兼容 /v1/audio/speech JSON provider。 */
function makeOpenAiCompatProvider(endpoint: string, model: string): Provider {
  return {
    id: 'openai-compat',
    endpoint,
    health: () => probeLightweightHealth(endpoint, '/v1/models'),
    async synth(input: SynthInput): Promise<SynthOutput> {
      let resp: Response;
      try {
        resp = await fetchWithTimeout(
          endpoint + '/v1/audio/speech',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: model || 'tts-1',
              input: input.text,
              voice: input.voiceId || DEFAULT_VOICE,
              speed: input.speed ?? 1.0,
              response_format: 'wav',
            }),
          },
          90_000,
        );
      } catch (err) {
        const e = err as { name?: string; message?: string };
        throw new EngineError(e?.name === 'AbortError' ? 'engine_timeout' : 'engine_error', String(e?.message || err));
      }
      if (!resp.ok) {
        const rawText = (await resp.text().catch(() => '')).slice(0, 300).replace(/\s+/g, ' ');
        throw new EngineError(resp.status >= 500 ? 'engine_error' : 'engine_rejected', `engine_http_${resp.status}${rawText ? ': ' + rawText : ''}`);
      }
      return decodeAudioPayload(Buffer.from(await resp.arrayBuffer()), optStr(resp.headers.get('x-sample-rate')));
    },
  };
}

/** GPT-SoVITS v2Pro provider：multipart /v1/audio/speech（配合 scripts/gpt-sovits-server.py，支持权重热切）。 */
function makeGptSovitsProvider(endpoint: string): Provider {
  return {
    id: 'gpt-sovits',
    endpoint,
    health: () => probeLightweightHealth(endpoint, '/'),
    async synth(input: SynthInput): Promise<SynthOutput> {
      const refBuf = readFileSync(input.refPath);
      const form = new FormData();
      form.set('text', input.text);
      form.set('ref_text', input.refText || '');
      form.set('speed', String(input.speed ?? 1.0));
      form.append(
        'ref_audio',
        new Blob([new Uint8Array(refBuf)], { type: 'audio/wav' }),
        path.basename(input.refPath),
      );
      let resp: Response;
      try {
        resp = await fetchWithTimeout(endpoint + '/v1/audio/speech', { method: 'POST', body: form }, 90_000);
      } catch (err) {
        const e = err as { name?: string; message?: string };
        throw new EngineError(e?.name === 'AbortError' ? 'engine_timeout' : 'engine_error', String(e?.message || err));
      }
      if (!resp.ok) {
        const rawText = (await resp.text().catch(() => '')).slice(0, 300).replace(/\s+/g, ' ');
        throw new EngineError(resp.status >= 500 ? 'engine_error' : 'engine_rejected', `engine_http_${resp.status}${rawText ? ': ' + rawText : ''}`);
      }
      return decodeAudioPayload(Buffer.from(await resp.arrayBuffer()), optStr(resp.headers.get('x-sample-rate')), 32000);
    },
  };
}

function buildProviderFromConfig(cfg: PersistedTtsEngineConfig): Provider {
  switch (cfg.provider) {
    case 'none':
      return makeNoneProvider();
    case 'qwen3-tts':
      return makeQwen3TtsProvider(cfg.endpoint);
    case 'gpt-sovits':
      return makeGptSovitsProvider(cfg.endpoint);
    case 'openai-compat':
      return makeOpenAiCompatProvider(cfg.endpoint, cfg.model);
    case 'breeze':
    default:
      return makeBreezeProvider(cfg.endpoint);
  }
}

/** 引擎占位：只留接口位，不实现任何引擎细节（换引擎时在这里接）。 */
function makePlaceholderProvider(id: string, endpoint: string): Provider {
  return {
    id,
    endpoint,
    async health(): Promise<HealthResult> {
      return { ready: false, detail: 'provider_placeholder' };
    },
    async synth(): Promise<SynthOutput> {
      throw new EngineError('engine_unavailable', 'provider_placeholder');
    },
  };
}

function makeNoneProvider(): Provider {
  return {
    id: 'none',
    endpoint: '-',
    async health(): Promise<HealthResult> {
      return { ready: false, detail: 'provider_none' };
    },
    async synth(): Promise<SynthOutput> {
      throw new EngineError('engine_unavailable', 'provider_none');
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 读请求体并解析成对象；超过 maxBytes 或非对象一律抛（调用方回 400 bad_json）。 */
async function readJsonObject(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve());
    req.on('error', (err) => reject(err));
  });
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw === '') return {};
  const parsed = JSON.parse(raw) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('body_not_object');
  }
  return parsed as Record<string, unknown>;
}

class EngineError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(code + (message ? ': ' + message : ''));
    this.name = 'EngineError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* 音色与情绪（参考音档案是只读真源，每次请求现读，热更新）              */
/* ------------------------------------------------------------------ */

function loadJsonFile(p: string): Record<string, unknown> | null {
  try {
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function loadRefs(refsPath: string): Record<string, RefEntry> {
  const raw = loadJsonFile(refsPath);
  if (!raw) return {};
  const out: Record<string, RefEntry> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      out[key] = val as RefEntry;
    }
  }
  return out;
}

type EmotionTable = {
  defaultRef: string;
  byName: Map<string, EmotionEntry>;
  /** ref_id → 第一个用到它的中文情绪名（给 voices 的 label 用）。 */
  labelOfRef: Map<string, string>;
};

export function inferEmotionFromText(rawText: string): string {
  const s = String(rawText || '').trim();
  if (!s) return '平静';
  if (/(可恶|气死|闭嘴|住手|滚开|烦死了|混蛋|受不了了)/.test(s)) return '生气';
  if (/(…|\.{3,}|叹气|好累|困了|晚安|睡吧|算了|难过|委屈|提不起劲|好丧)/.test(s)) return '低落';
  if (/(陪你|陪着你|别熬|早点睡|早点休息|辛苦|抱抱|放心|没关系|多亏|谢谢你|真好|温柔|安心|照顾好)/.test(s)) return '温柔';
  if (/(哈哈|嘿嘿|嘻嘻|太棒|好耶|绝了|牛逼|离谱|厉害|赢定了|开心|好消息|[！!])/.test(s)) return '开心';
  if (/[？?]$|(?:吗|呢|嘛|么)[？?！!。]*$/.test(s)) return '疑问';
  return '平静';
}

function resolveAutoVoice(
  rawText: string,
  refs: Record<string, RefEntry>,
  emotions: EmotionTable,
  explicitEmotion: string | null,
): { voiceId: string; resolvedEmotion: string; emo: EmotionEntry | null; source: 'auto' | 'emotion_map' | 'default' } {
  const targetEmo = explicitEmotion || inferEmotionFromText(rawText);
  const emo = emotions.byName.get(targetEmo.toLowerCase()) || null;
  if (emo && typeof emo.ref_id === 'string' && refs[emo.ref_id]) {
    return {
      voiceId: emo.ref_id,
      resolvedEmotion: targetEmo,
      emo,
      source: explicitEmotion ? 'emotion_map' : 'auto',
    };
  }
  const fallback = refs[emotions.defaultRef] ? emotions.defaultRef : Object.keys(refs)[0];
  return { voiceId: fallback, resolvedEmotion: targetEmo, emo, source: 'default' };
}

function loadEmotions(p: string): EmotionTable {
  const table: EmotionTable = { defaultRef: DEFAULT_VOICE, byName: new Map(), labelOfRef: new Map() };
  const raw = loadJsonFile(p);
  if (!raw) return table;
  const def = optStr(raw._default);
  if (def) table.defaultRef = def;
  const emotions = raw.emotions;
  if (!emotions || typeof emotions !== 'object') return table;
  for (const [name, val] of Object.entries(emotions as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue;
    const entry = val as EmotionEntry;
    table.byName.set(name.toLowerCase(), entry);
    const aliases = Array.isArray(entry.aliases) ? entry.aliases : [];
    for (const a of aliases) {
      if (typeof a === 'string' && a.trim() !== '') table.byName.set(a.trim().toLowerCase(), entry);
    }
    if (typeof entry.ref_id === 'string' && !table.labelOfRef.has(entry.ref_id)) {
      table.labelOfRef.set(entry.ref_id, name);
    }
  }
  return table;
}

/* ------------------------------------------------------------------ */
/* 语音控制：桥侧 voice 快照 / 地址校验 / settings 局部合并              */
/* ------------------------------------------------------------------ */

type VoiceBridgeSnapshot = {
  reachable: boolean;
  voiceEnabled: boolean | null;
  ttsEnabled: boolean | null;
  provider: string | null;
  pcBaseUrl: string;
  degradeToText: boolean | null;
  error: string | null;
};

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asBool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

/** 私网 IPv4 判定：10/8 · 172.16-31/12 · 192.168/16 · 127/8。 */
function isPrivateIpv4(value: string): boolean {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(value || '').trim());
  if (!m) return false;
  const o = m.slice(1, 5).map((s) => Number(s));
  if (o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = o;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 127;
}

/** 本机首个非回环私网 IPv4；取不到返回 null。 */
function firstPrivateLanIpv4(): string | null {
  const interfaces = networkInterfaces();
  for (const list of Object.values(interfaces)) {
    for (const addr of list ?? []) {
      if (!addr || addr.internal) continue;
      const family = typeof addr.family === 'string' ? addr.family : String(addr.family);
      if (family !== 'IPv4' && family !== '4') continue;
      if (isPrivateIpv4(addr.address)) return addr.address;
    }
  }
  return null;
}

/** 读取桥 `/api/socialV2/config` 的 `config.voice`；离线/形状不符一律抛给调用方降级。 */
async function readBridgeVoice(timeoutMs: number): Promise<Record<string, unknown>> {
  const res = await bridgeApi<Record<string, unknown>>('/api/socialV2/config', {
    method: 'GET',
    timeoutMs,
  });
  const config = isPlainRecord(res.config) ? res.config : {};
  return isPlainRecord(config.voice) ? config.voice : {};
}

function bridgeViewFromVoice(voice: Record<string, unknown>): VoiceBridgeSnapshot {
  const tts = isPlainRecord(voice.tts) ? voice.tts : {};
  return {
    reachable: true,
    voiceEnabled: asBool(voice.enabled),
    ttsEnabled: asBool(tts.enabled),
    provider: typeof tts.provider === 'string' && tts.provider.trim() !== '' ? tts.provider.trim() : null,
    pcBaseUrl: typeof tts.pcBaseUrl === 'string' ? tts.pcBaseUrl : '',
    degradeToText: asBool(tts.degradeToText) ?? asBool(voice.degradeToText),
    error: null,
  };
}

function unreachableBridge(): VoiceBridgeSnapshot {
  return {
    reachable: false,
    voiceEnabled: null,
    ttsEnabled: null,
    provider: null,
    pcBaseUrl: '',
    degradeToText: null,
    error: 'bridge_unreachable',
  };
}

/**
 * pcBaseUrl 只接受 http(s)、无私钥/用户名、私网 IPv4 或 localhost / *.local。
 * 去掉末尾 `/`；带 query / hash / 公网域名 / IPv6 / userinfo 一律拒绝。
 */
function normalizePcBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username !== '' || u.password !== '') return null;
  if (u.search !== '' || u.hash !== '') return null;
  if (u.port !== '' && (!Number.isInteger(Number(u.port)) || Number(u.port) <= 0 || Number(u.port) > 65535)) {
    return null;
  }
  const host = (u.hostname.toLowerCase().replace(/\.$/, '') || '');
  if (host === '' || host.includes(':')) return null;
  const allowedHost = host === 'localhost' || host.endsWith('.local') || isPrivateIpv4(host);
  if (!allowedHost) return null;
  return (u.origin + u.pathname.replace(/\/+$/, '')).replace(/\/+$/, '');
}

/** 读现有 settings.json；只用于 lanOpen 局部写，损坏时不覆写。 */
function readSettingsDocument(): Record<string, unknown> | null {
  if (!existsSync(SETTINGS_FILE)) return { updatedAt: null, settings: {} };
  try {
    let raw = readFileSync(SETTINGS_FILE, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.settings)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 仅更新 `settings['tts.lanOpen']`，保留其它设置项；临时文件 + rename 原子替换。 */
function persistTtsLanOpen(value: boolean): boolean {
  const doc = readSettingsDocument();
  if (!doc) return false;
  const settings = doc.settings as Record<string, unknown>;
  const next = {
    ...doc,
    updatedAt: new Date().toISOString(),
    settings: { ...settings, 'tts.lanOpen': value },
  };
  const out = JSON.stringify(next, null, 2);
  JSON.parse(out);

  const tmp = `${SETTINGS_FILE}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let wroteTmp = false;
  try {
    mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    writeFileSync(tmp, out, 'utf8');
    wroteTmp = true;
    JSON.parse(readFileSync(tmp, 'utf8'));
    renameSync(tmp, SETTINGS_FILE);
    wroteTmp = false;
    return true;
  } catch {
    return false;
  } finally {
    if (wroteTmp) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* 尽力清理 */
      }
    }
  }
}

async function buildVoiceControlSnapshot(endpoint: string): Promise<{
  platform: 'pc' | 'android';
  engine: Record<string, unknown>;
  bridge: VoiceBridgeSnapshot;
}> {
  const status = await getTtsServiceStatus(endpoint);
  const port = status.port ?? 9881;
  const lanIp = firstPrivateLanIpv4();
  let bridge: VoiceBridgeSnapshot;
  try {
    bridge = bridgeViewFromVoice(await readBridgeVoice(2500));
  } catch {
    bridge = unreachableBridge();
  }
  return {
    platform: process.env.TARS_PLATFORM === 'android' ? 'android' : 'pc',
    engine: {
      running: status.running,
      ready: status.ready,
      port: status.port,
      lanOpen: status.lanOpen,
      configuredHost: status.configuredHost,
      boundHost: status.boundHost,
      needsRestart: status.needsRestart,
      lanUrl: lanIp ? `http://${lanIp}:${port}` : null,
      ownership: status.ownership,
      detail: status.detail,
    },
    bridge,
  };
}

/* ------------------------------------------------------------------ */
/* 注册                                                               */
/* ------------------------------------------------------------------ */

export default {
  register(ctx: {
    id: string;
    pluginDir: string;
    addRoute: (
      method: 'GET' | 'POST',
      p: string,
      h: (req: IncomingMessage, res: ServerResponse, query: URLSearchParams) => Promise<void> | void,
      opts: Record<string, unknown>,
    ) => void;
    json: (res: ServerResponse, status: number, body: unknown) => void;
    send: (res: ServerResponse, opts: Record<string, unknown>) => void;
    log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  }) {
    const repoRoot = path.resolve(ctx.pluginDir, '..', '..');
    const outDir = path.join(repoRoot, 'runtime', 'tts', 'out');
    const engineConfigPath = path.join(repoRoot, 'user-data', 'tts-engine.json');
    const refsPath = process.env.TARS_TTS_REFS || DEFAULT_REFS_PATH;
    const emotionsPath = process.env.TARS_TTS_EMOTIONS || DEFAULT_EMOTIONS_PATH;
    const envEndpoint = (process.env.TARS_TTS_ENDPOINT || '').replace(/\/+$/, '');
    const envProviderRaw = (process.env.TARS_TTS_PROVIDER || '').trim().toLowerCase();

    const envDefaultProvider: TtsEngineId =
      envProviderRaw && getEngineSpec(envProviderRaw)
        ? (envProviderRaw as TtsEngineId)
        : 'breeze';
    const baseEngineCfg = defaultEngineConfig(envDefaultProvider);
    const persistedEngineCfg = loadPersistedTtsEngine(engineConfigPath);
    let activeEngineCfg: PersistedTtsEngineConfig = persistedEngineCfg || {
      ...baseEngineCfg,
      endpoint: envEndpoint || baseEngineCfg.endpoint,
    };
    let provider: Provider = buildProviderFromConfig(activeEngineCfg);

    try {
      mkdirSync(outDir, { recursive: true });
    } catch (err) {
      ctx.log('warn', 'outDir 创建失败: ' + String((err as Error)?.message || err));
    }

    /* audio 只认本站签发过的 id（内存索引；启动时用输出目录存量回填，重启不丢）。 */
    const issuedIds = new Set<string>();
    try {
      for (const name of readdirSync(outDir)) {
        const base = name.endsWith('.wav') ? name.slice(0, -4) : '';
        if (FILE_ID_RE.test(base)) issuedIds.add(base);
      }
    } catch {
      /* 目录读不到就空索引，不影响主路径 */
    }
    const outRoot = path.resolve(outDir);

    /* --- engines（多后端轻量化引擎目录与热切换） ------------------- */

    ctx.addRoute(
      'GET',
      '/api/tts/engines',
      async (_req: IncomingMessage, res: ServerResponse) => {
        const supportsRemoteModels =
          activeEngineCfg.provider === 'qwen3-tts' || activeEngineCfg.provider === 'gpt-sovits';
        const [h, remote] = await Promise.all([
          provider.health(),
          supportsRemoteModels
            ? fetchRemoteModels(activeEngineCfg.endpoint)
            : Promise.resolve({ active: null, models: [] as DiscoveredModel[] }),
        ]);
        ctx.json(res, 200, {
          ok: true,
          active: activeEngineCfg,
          activeModel: remote.active || activeEngineCfg.model,
          discoveredModels: remote.models,
          health: h,
          catalog: TTS_ENGINE_CATALOG,
          configPath: 'user-data/tts-engine.json',
        });
      },
      { readOnly: true, timeoutMs: 8000 },
    );

    ctx.addRoute(
      'POST',
      '/api/tts/engine',
      async (req: IncomingMessage, res: ServerResponse) => {
        await handleWrite(req, res, {
          pluginId: 'tts',
          tokenFamily: 'tts',
          allowedActions: ['engine'],
          actionFrom: 'pathTail',
          handler: async ({ body }) => {
            const sanitized = sanitizeTtsEngineConfig(body || {}, activeEngineCfg);
            if (!sanitized.ok) {
              ctx.json(res, 400, { ok: false, error: sanitized.error, field: sanitized.field });
              return;
            }
            activeEngineCfg = sanitized.config;
            provider = buildProviderFromConfig(activeEngineCfg);
            const persisted = savePersistedTtsEngineAtomic(engineConfigPath, activeEngineCfg);

            let switched = false;
            let switchMs = 0;
            let switchError: string | null = null;
            let remoteModels: DiscoveredModel[] = [];
            let activeModel: string = activeEngineCfg.model;

            if (activeEngineCfg.provider === 'qwen3-tts' || activeEngineCfg.provider === 'gpt-sovits') {
              const probe = await fetchRemoteModels(activeEngineCfg.endpoint);
              remoteModels = probe.models;
              if (probe.active) activeModel = probe.active;
              if (
                probe.models.some((m) => m.id === activeEngineCfg.model) &&
                probe.active !== activeEngineCfg.model
              ) {
                const sw = await switchRemoteModel(activeEngineCfg.endpoint, activeEngineCfg.model);
                if (sw.ok) {
                  switched = sw.switched;
                  switchMs = sw.loadMs || 0;
                  activeModel = sw.active || activeEngineCfg.model;
                  const refreshed = await fetchRemoteModels(activeEngineCfg.endpoint);
                  remoteModels = refreshed.models;
                } else {
                  switchError = sw.error || 'switch_failed';
                }
              }
            }

            const health = await provider.health();
            ctx.json(res, 200, {
              ok: true,
              active: activeEngineCfg,
              activeModel,
              discoveredModels: remoteModels,
              persisted,
              switched,
              switchMs,
              switchError,
              health,
            });
          },
        });
      },
      { readOnly: false, timeoutMs: 95_000, delegateTokenGate: true },
    );

    /* --- health ---------------------------------------------------- */

    ctx.addRoute(
      'GET',
      '/api/tts/health',
      async (_req: IncomingMessage, res: ServerResponse) => {
        const h = await provider.health();
        ctx.json(res, 200, {
          ok: h.ready,
          engine: provider.id,
          endpoint: provider.endpoint,
          ready: h.ready,
          detail: h.detail,
          model: provider.id === 'breeze' ? MODEL_TAG : activeEngineCfg.model,
        });
      },
      { readOnly: true, timeoutMs: 6000 },
    );

    /* --- status（引擎进程归属 + 探活；provider=none 时离线占位） ----- */

    ctx.addRoute(
      'GET',
      '/api/tts/status',
      async (_req: IncomingMessage, res: ServerResponse) => {
        if (provider.id === 'none') {
          ctx.json(res, 200, {
            ok: true,
            running: false,
            ready: false,
            port: null,
            pid: null,
            owned: false,
            ownership: 'idle',
            endpoint: provider.endpoint,
            detail: 'provider_none',
          });
          return;
        }
        if (provider.id !== 'breeze') {
          const h = await provider.health();
          const portMatch = /:(\d{1,5})(?:\/|$)/.exec(provider.endpoint);
          ctx.json(res, 200, {
            ok: true,
            running: h.ready,
            ready: h.ready,
            port: portMatch ? Number(portMatch[1]) : null,
            pid: null,
            owned: h.ready,
            ownership: h.ready ? 'owned' : 'idle',
            endpoint: provider.endpoint,
            detail: h.detail,
            engine: provider.id,
          });
          return;
        }
        const status = await getTtsServiceStatus(provider.endpoint);
        ctx.json(res, 200, status);
      },
      { readOnly: true, timeoutMs: 8000 },
    );

    /* --- voice-control（引擎绑定/桥侧语音总开关统一控制） ----------- */

    ctx.addRoute(
      'GET',
      '/api/tts/voice-control',
      async (_req: IncomingMessage, res: ServerResponse) => {
        const snapshot = await buildVoiceControlSnapshot(provider.endpoint);
        ctx.json(res, 200, { ok: true, ...snapshot });
      },
      { readOnly: true, timeoutMs: 8000 },
    );

    ctx.addRoute(
      'POST',
      '/api/tts/voice-control',
      async (req: IncomingMessage, res: ServerResponse) => {
        await handleWrite(req, res, {
          pluginId: 'tts',
          tokenFamily: 'tts',
          allowedActions: ['voice-control'],
          actionFrom: 'pathTail',
          handler: async ({ body }) => {
            const allowedFields = [
              'lanOpen',
              'applyRestart',
              'voiceEnabled',
              'ttsEnabled',
              'pcBaseUrl',
            ] as const;
            for (const key of Object.keys(body)) {
              if (!(allowedFields as readonly string[]).includes(key)) {
                ctx.json(res, 400, { ok: false, error: 'invalid_field', field: key });
                return;
              }
            }
            for (const key of ['lanOpen', 'applyRestart', 'voiceEnabled', 'ttsEnabled'] as const) {
              if (key in body && typeof body[key] !== 'boolean') {
                ctx.json(res, 400, { ok: false, error: 'invalid_type', field: key });
                return;
              }
            }
            if ('pcBaseUrl' in body && typeof body.pcBaseUrl !== 'string') {
              ctx.json(res, 400, { ok: false, error: 'invalid_type', field: 'pcBaseUrl' });
              return;
            }

            let pcBaseUrl: string | undefined;
            if (typeof body.pcBaseUrl === 'string') {
              const normalized = normalizePcBaseUrl(body.pcBaseUrl);
              if (normalized === null) {
                ctx.json(res, 400, { ok: false, error: 'bad_pc_base_url' });
                return;
              }
              pcBaseUrl = normalized;
            }

            let lanOpenSaved = false;
            if (typeof body.lanOpen === 'boolean') {
              if (!persistTtsLanOpen(body.lanOpen)) {
                ctx.json(res, 500, { ok: false, error: 'settings_persist_failed' });
                return;
              }
              lanOpenSaved = true;
            }

            let restart: Record<string, unknown> | null = null;
            if (body.applyRestart === true) {
              try {
                const status = await getTtsServiceStatus(provider.endpoint);
                if (status.running && status.ownership === 'owned') {
                  const result = await restartTtsService(provider.endpoint);
                  restart = result as unknown as Record<string, unknown>;
                } else {
                  restart = {
                    ok: true,
                    skipped: true,
                    reason: status.running ? 'ownership_not_owned' : 'engine_not_running',
                  };
                }
              } catch (err) {
                restart = {
                  ok: false,
                  error: 'restart_failed',
                  detail: String((err as Error)?.message || err).slice(0, 200),
                };
              }
            }

            const bridgeChange =
              typeof body.voiceEnabled === 'boolean' ||
              typeof body.ttsEnabled === 'boolean' ||
              pcBaseUrl !== undefined;
            if (bridgeChange) {
              let current: Record<string, unknown>;
              try {
                current = await readBridgeVoice(3000);
              } catch {
                ctx.json(res, 502, {
                  ok: false,
                  error: 'bridge_unreachable',
                  ...(lanOpenSaved ? { lanOpenSaved: true } : {}),
                  ...(restart ? { restart } : {}),
                });
                return;
              }

              const nextVoice: Record<string, unknown> = { ...current };
              const currentTts = isPlainRecord(current.tts) ? current.tts : {};
              nextVoice.tts = { ...currentTts };
              if (typeof body.voiceEnabled === 'boolean') nextVoice.enabled = body.voiceEnabled;
              if (typeof body.ttsEnabled === 'boolean') {
                (nextVoice.tts as Record<string, unknown>).enabled = body.ttsEnabled;
              }
              if (pcBaseUrl !== undefined) {
                (nextVoice.tts as Record<string, unknown>).pcBaseUrl = pcBaseUrl;
              }

              try {
                await bridgeApi('/api/socialV2/config', {
                  method: 'POST',
                  timeoutMs: 4000,
                  body: { voice: nextVoice },
                });
              } catch {
                ctx.json(res, 502, {
                  ok: false,
                  error: 'bridge_write_failed',
                  ...(lanOpenSaved ? { lanOpenSaved: true } : {}),
                  ...(restart ? { restart } : {}),
                });
                return;
              }
            }

            const snapshot = await buildVoiceControlSnapshot(provider.endpoint);
            ctx.json(res, 200, {
              ok: true,
              lanOpenSaved,
              ...snapshot,
              restart,
            });
          },
        });
      },
      { readOnly: false, timeoutMs: 360_000, delegateTokenGate: true },
    );

    /* --- voices ---------------------------------------------------- */

    ctx.addRoute(
      'GET',
      '/api/tts/voices',
      async (_req: IncomingMessage, res: ServerResponse) => {
        const refs = loadRefs(refsPath);
        const emotions = loadEmotions(emotionsPath);
        const items: Array<Record<string, unknown>> = [];
        for (const [id, entry] of Object.entries(refs)) {
          const refPath = optStr(entry.path);
          let bytes: number | null = null;
          if (refPath && existsSync(refPath)) {
            try {
              bytes = statSync(refPath).size;
            } catch {
              bytes = null;
            }
          }
          const cnLabel = emotions.labelOfRef.get(id);
          const tagLabel = Array.isArray(entry.tags) ? optStr(entry.tags[0]) : null;
          items.push({
            id,
            label: cnLabel || tagLabel || id,
            lang: 'zh',
            refAudioBytes: bytes,
          });
        }
        ctx.json(res, 200, { ok: true, items, default: emotions.defaultRef });
      },
      { readOnly: true, timeoutMs: 6000 },
    );

    /* --- emotions（只读；真源只有 emotion_map.json，这里不维护第二份清单） */

    ctx.addRoute(
      'GET',
      '/api/tts/emotions',
      async (_req: IncomingMessage, res: ServerResponse) => {
        const raw = loadJsonFile(emotionsPath);
        const table = loadEmotions(emotionsPath);
        if (!raw || !raw.emotions || typeof raw.emotions !== 'object' || Array.isArray(raw.emotions)) {
          // 与 health 同口径：读不到/解析失败回 200 + ok:false，不抛 500；
          // 不可用给可行动 hint（docs/omni-tts-ideas.md §4：能力缺失是合法答案，不是异常）。
          ctx.json(res, 200, {
            ok: false,
            error: 'emotions_unavailable',
            hint: '检查 TARS_TTS_EMOTIONS 指向的 emotion_map.json 是否存在且为合法 JSON',
          });
          return;
        }
        const source = raw.emotions as Record<string, unknown>;
        const items: Array<Record<string, unknown>> = [];
        // 顺序取 JSON 键序：Object.entries 保留插入序，不排序、不重排。
        for (const [name, val] of Object.entries(source)) {
          if (!val || typeof val !== 'object') continue;
          const entry = val as EmotionEntry;
          const aliases = Array.isArray(entry.aliases)
            ? entry.aliases.filter((a): a is string => typeof a === 'string' && a.trim() !== '')
            : [];
          items.push({
            name,
            refId: typeof entry.ref_id === 'string' ? entry.ref_id : null,
            aliases,
            instruction: typeof entry.instruction === 'string' && entry.instruction.trim() !== '' ? entry.instruction : null,
            cfgScale:
              typeof entry.cfg_scale === 'number' && Number.isFinite(entry.cfg_scale) ? entry.cfg_scale : null,
          });
        }
        ctx.json(res, 200, { ok: true, default: table.defaultRef, items });
      },
      { readOnly: true, timeoutMs: 6000 },
    );

    /* --- audio（试听；只认严格 id，不参与路径拼接） ------------------ */

    ctx.addRoute(
      'GET',
      '/api/tts/audio',
      async (_req: IncomingMessage, res: ServerResponse, query: URLSearchParams) => {
        const id = (query.get('id') || '').trim();
        // 两道门：① 严格正则 ② 必须是本站签发过的 id（启动时用存量回填，重启不掉）
        if (!FILE_ID_RE.test(id) || !issuedIds.has(id)) {
          ctx.json(res, 404, { ok: false, error: 'not_found' });
          return;
        }
        const file = path.resolve(outDir, id + '.wav');
        // 前缀校验：解析后的绝对路径必须仍在输出目录内，逃出去一律 404
        if (file !== path.join(outRoot, id + '.wav') || !file.startsWith(outRoot + path.sep)) {
          ctx.json(res, 404, { ok: false, error: 'not_found' });
          return;
        }
        let buf: Buffer;
        try {
          buf = readFileSync(file);
        } catch {
          ctx.json(res, 404, { ok: false, error: 'not_found' });
          return;
        }
        ctx.send(res, {
          status: 200,
          contentType: 'audio/wav',
          body: buf,
          headers: { 'Cache-Control': 'no-store' },
        });
      },
      { readOnly: true, timeoutMs: 8000 },
    );

    /* --- synth ----------------------------------------------------- */

    ctx.addRoute(
      'POST',
      '/api/tts/synth',
      async (req: IncomingMessage, res: ServerResponse) => {
        const started = Date.now();

        /* 读 JSON 体（限 32KB） */
        let body: Record<string, unknown>;
        try {
          body = await readJsonObject(req, MAX_BODY_BYTES);
        } catch {
          ctx.json(res, 400, { ok: false, error: 'bad_json' });
          return;
        }

        /* text */
        const rawText = typeof body.text === 'string' ? body.text.trim() : '';
        if (rawText === '') {
          ctx.json(res, 400, { ok: false, error: 'text_empty' });
          return;
        }
        if (charLen(rawText) > MAX_TEXT_CHARS) {
          ctx.json(res, 400, { ok: false, error: 'text_too_long', max: MAX_TEXT_CHARS });
          return;
        }

        /* zero-python system-native direct synthesis (works without refs.json / Python / CUDA) */
        const activeEngineCfg = loadPersistedTtsEngine(ENGINE_CFG_FILE);
        if (activeEngineCfg?.provider === 'system-native' || body.provider === 'system-native') {
          const zRes = await synthesizeZeroPythonTts(rawText, {
            voice: typeof body.voice === 'string' ? body.voice : undefined,
          });
          if (!zRes.ok || !zRes.wavBuffer) {
            ctx.json(res, 503, {
              ok: false,
              error: zRes.error || 'system_native_tts_failed',
              engine: zRes.engine,
              voiceHealth: getZeroPythonVoiceHealth(),
            });
            return;
          }
          ctx.send(res, 200, zRes.wavBuffer, 'audio/wav');
          return;
        }

        /* format */
        const format = optStr(body.format);
        if (format && format.toLowerCase() !== 'wav') {
          ctx.json(res, 400, { ok: false, error: 'unsupported_format', allowed: ['wav'] });
          return;
        }

        /* refs / emotions */
        const refs = loadRefs(refsPath);
        const emotions = loadEmotions(emotionsPath);
        if (Object.keys(refs).length === 0) {
          ctx.json(res, 503, {
            ok: false,
            error: 'refs_unavailable',
            detail: refsPath,
            hint: '检查 TARS_TTS_REFS 指向的 refs.json：需存在、为合法 JSON 且至少含一个音色条目',
          });
          return;
        }

        /* voice：支持 voice='auto'（零延迟本地规则 + emotion_map 动态切换日常参考音） */
        const voiceReq = optStr(body.voice);
        const emoKey = optStr(body.emotion);
        const isAutoVoice = voiceReq === 'auto' || (!voiceReq && !emoKey);
        if (voiceReq && voiceReq !== 'auto' && !refs[voiceReq]) {
          ctx.json(res, 400, { ok: false, error: 'voice_unknown', voice: voiceReq });
          return;
        }
        let voiceId: string;
        let emo: EmotionEntry | null;
        let resolvedEmotion: string | null = emoKey || null;
        let voiceSource: 'manual' | 'auto' | 'emotion_map' | 'default' = 'manual';
        if (isAutoVoice) {
          const picked = resolveAutoVoice(rawText, refs, emotions, emoKey || null);
          voiceId = picked.voiceId;
          emo = picked.emo;
          resolvedEmotion = picked.resolvedEmotion;
          voiceSource = picked.source;
        } else if (voiceReq) {
          voiceId = voiceReq;
          emo = emoKey ? emotions.byName.get(emoKey.toLowerCase()) || null : null;
          voiceSource = 'manual';
        } else {
          emo = emoKey ? emotions.byName.get(emoKey.toLowerCase()) || null : null;
          voiceId =
            (emo && typeof emo.ref_id === 'string' && refs[emo.ref_id] ? emo.ref_id : '') ||
            (refs[emotions.defaultRef] ? emotions.defaultRef : Object.keys(refs)[0]);
          voiceSource = emo && emo.ref_id === voiceId ? 'emotion_map' : 'default';
        }

        const refEntry = refs[voiceId];
        const refPath = optStr(refEntry?.path);
        const refText = optStr(refEntry?.text);
        if (!refPath || !refText || !existsSync(refPath)) {
          ctx.json(res, 503, {
            ok: false,
            error: 'ref_audio_unavailable',
            voice: voiceId,
            detail: refPath || 'no_path',
            hint: '检查 TARS_TTS_REFS 中该音色的 path/text：文件需存在可读，且 ref_text 不可为空',
          });
          return;
        }

        /* speed：Breeze 无 speed 参数 ⇒ 折成语速提示；越界钳到边界并回 clamped */
        const speedRaw = optNum(body.speed);
        let speed = speedRaw === null ? 1 : speedRaw;
        let clamped = false;
        if (speed < MIN_SPEED) {
          speed = MIN_SPEED;
          clamped = true;
        }
        if (speed > MAX_SPEED) {
          speed = MAX_SPEED;
          clamped = true;
        }

        /* instruction / prefix / cfg */
        // 允许调用方传受限短语气提示词（单行 <=40 字），传入时覆盖 emotion_map 默认指令；
        // 未传或清洗后为空时回落 emotion_map，仍受参考音与 cfg 安全上限约束。
        const customInst = sanitizeTtsInstruction(body.instruction);
        const parts: string[] = [];
        let instructionSource: 'custom' | 'emotion_map' | 'default' = 'default';
        if (customInst.text) {
          parts.push(customInst.text);
          instructionSource = 'custom';
        } else if (emo && optStr(emo.instruction)) {
          parts.push(optStr(emo.instruction) as string);
          instructionSource = 'emotion_map';
        }
        if (speed < 0.95) parts.push('语速放慢一些。');
        else if (speed > 1.05) parts.push('语速加快一些。');
        const instruction = parts.length > 0 ? parts.join(' ') : null;

        const prefix = emo && typeof emo.prefix === 'string' ? emo.prefix : '';
        const finalText = prefix ? prefix + rawText : rawText;

        // 引擎模板能力（与 breeze_infer/templates.py select_template_name 对齐）：
        // 只有 tts_instruction / ref_edit_tata 定义 negative segments；
        // tts_plain / ref_clone_tata 收到 cfg_scale != 1.0 会直接 ValueError。
        // 无 instruction ⇒ 落到不支持负向提示词的模板 ⇒ cfg 必须回落引擎默认 1.0，
        // 不盲传情绪标定强度；降级结果必须透出给前端可见，不许静默降级。
        const DEFAULT_CFG_SCALE = 1.0;
        const cfgRaw = optNum(body.cfgScale);
        const cfgFromEmo = emo && typeof emo.cfg_scale === 'number' ? emo.cfg_scale : null;
        const requestedCfg = cfgRaw ?? cfgFromEmo ?? DEFAULT_CFG_SCALE;
        let cfgScale: number;
        let cfgDegraded = false;
        const supportsNegative = instruction !== null;
        if (!supportsNegative) {
          cfgDegraded = requestedCfg !== DEFAULT_CFG_SCALE;
          cfgScale = DEFAULT_CFG_SCALE;
        } else {
          cfgScale = requestedCfg;
          const maxCfg = instructionSource === 'custom' ? 2.5 : 20;
          if (!Number.isFinite(cfgScale) || cfgScale < 1.0) cfgScale = DEFAULT_CFG_SCALE;
          if (cfgScale > maxCfg) cfgScale = maxCfg;
        }

        const seedRaw = optNum(body.seed);
        const seed = seedRaw === null ? 42 : Math.max(0, Math.min(2 ** 31 - 1, Math.floor(seedRaw)));

        /* 引擎探活：离线直接 503（稳定口径，不 500） */
        const health = await provider.health();
        if (!health.ready) {
          ctx.json(res, 503, {
            ok: false,
            error: 'engine_unavailable',
            reason: 'engine_unavailable',
            engine: provider.id,
            endpoint: provider.endpoint,
            detail: health.detail,
            hint: '在 ' + provider.endpoint + ' 启动 Breeze TTS2 推理服务（/health 需返回 status=ok），或设置 TARS_TTS_ENDPOINT 指向已就绪的引擎',
          });
          return;
        }

        /* 合成 */
        let out: SynthOutput;
        try {
          out = await provider.synth({
            text: finalText,
            refPath,
            refText,
            instruction,
            cfgScale,
            seed,
            speed,
            voiceId,
          });
        } catch (err) {
          if (err instanceof EngineError) {
            const busy = err.code === 'engine_busy' || err.code === 'engine_timeout';
            if (busy) {
              // 引擎是全局单请求锁：把 409 翻译成可重试语义，不透传、也不吞成 500
              ctx.json(res, 503, {
                ok: false,
                reason: 'engine_busy',
                error: 'engine_busy',
                retryAfterMs: BUSY_SLEEP_MS,
                detail: err.message,
                engine: provider.id,
              });
              return;
            }
            ctx.json(res, 502, {
              ok: false,
              error: err.code,
              detail: err.message,
              engine: provider.id,
            });
            return;
          }
          ctx.log('error', 'synth 异常: ' + String((err as Error)?.stack || err));
          ctx.json(res, 502, { ok: false, error: 'engine_error' });
          return;
        }

        /* 落盘 */
        const id = makeFileId(new Date());
        const file = path.join(outDir, id + '.wav');
        try {
          writeFileSync(file, out.wav);
          issuedIds.add(id);
        } catch (err) {
          ctx.log('error', '落盘失败: ' + String((err as Error)?.message || err));
          ctx.json(res, 500, { ok: false, error: 'write_failed' });
          return;
        }

        /* 节奏量化（docs/omni-tts-ideas.md §1）：字数 / WAV 实测时长，保留两位小数。
           时长来自 wavDurationSec 实测而非模型估算；时长为 0 时给 null（不伪造比率）。 */
        const charsPerSecond = out.durationSec > 0
          ? Math.round((charLen(rawText) / out.durationSec) * 100) / 100
          : null;

        ctx.json(res, 200, {
          ok: true,
          id,
          file,
          bytes: out.wav.length,
          ms: Date.now() - started,
          engine: provider.id,
          voice: voiceId,
          voiceSource,
          resolvedEmotion,
          emotion: emoKey || null,
          durationSec: out.durationSec,
          charsPerSecond,
          sampleRate: out.sampleRate,
          speed,
          clamped,
          cfgScale,
          cfgDegraded,
        });
      },
      { readOnly: false, timeoutMs: 360_000 },
    );

    /* --- start / stop / restart（写门链 + 唯一进程动刀点 tts-ops） --- */

    const serviceHandler = async (req: IncomingMessage, res: ServerResponse) => {
      await handleWrite(req, res, {
        pluginId: 'tts',
        tokenFamily: 'service',
        allowedActions: ['start', 'stop', 'restart'],
        actionFrom: 'pathTail',
        handler: async ({ action }) => {
          if (provider.id === 'none') {
            ctx.json(res, 503, { ok: false, error: 'provider_none' });
            return;
          }

          const result =
            action === 'start'
              ? await startTtsService(provider.endpoint)
              : action === 'stop'
                ? await stopTtsService(provider.endpoint)
                : await restartTtsService(provider.endpoint);

          if (!result.ok) {
            const status =
              result.error === 'entry_missing'
                ? 503
                : result.error === 'port_busy_foreign' ||
                    result.error === 'foreign_owner' ||
                    result.error === 'op_in_flight'
                  ? 409
                  : 502;
            ctx.json(res, status, { ok: false, ...result });
            return;
          }
          ctx.json(res, 200, { ok: true, ...result });
        },
      });
    };

    ctx.addRoute('POST', '/api/tts/start', serviceHandler, {
      readOnly: false,
      timeoutMs: 200_000,
      delegateTokenGate: true,
    });
    ctx.addRoute('POST', '/api/tts/stop', serviceHandler, {
      readOnly: false,
      timeoutMs: 30_000,
      delegateTokenGate: true,
    });
    ctx.addRoute('POST', '/api/tts/restart', serviceHandler, {
      readOnly: false,
      timeoutMs: 200_000,
      delegateTokenGate: true,
    });
  },
};
