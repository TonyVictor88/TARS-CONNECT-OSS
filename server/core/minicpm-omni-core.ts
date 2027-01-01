// SPDX-License-Identifier: MIT
// Pure logic core for the standalone MiniCPM-o 5.5 full-duplex companion plugin.
// Zero hidden singletons, zero I/O, zero personal paths — 100% offline unit-testable.

export type OmniQuantPreset = 'q3_single_gpu' | 'q4km_single_gpu' | 'custom';
export type OmniFlashAttnMode = 'on' | 'off' | 'auto';
export type OmniKvCacheType = 'f16' | 'q8_0' | 'q4_0';

export interface OmniPerfConfig {
  quantPreset: OmniQuantPreset;
  ctxSize: number;
  batchSize: number;
  ubatchSize: number;
  flashAttn: OmniFlashAttnMode;
  cacheTypeK: OmniKvCacheType;
  cacheTypeV: OmniKvCacheType;
  gpuLayers: number;
  threads: number;
  moePredictor: boolean;
  moeKPrefill: number | null;
  moeKDecode: number | null;
  les2Profile: string;
  visionFps: number;
  maxSliceNums: number;
  useTts: boolean;
  fcDuplex: boolean;
}

export interface OmniPluginConfig {
  serverBin: string;
  modelDir: string;
  modelPath: string;
  voiceRefDir: string;
  voiceRefPath: string;
  host: string;
  port: number;
  gpuIndex: number;
  minFreeVramMiB: number;
  autoWriteMemory: boolean;
  injectRecentMemories: number;
  perf: OmniPerfConfig;
}

export interface GpuVramInfo {
  index: number;
  name: string;
  usedMiB: number;
  freeMiB: number;
  totalMiB: number;
}

export interface VramGuardDecision {
  ok: boolean;
  gpu: GpuVramInfo | null;
  requiredMiB: number;
  reason?: string;
}

export interface CompanionTurn {
  role: 'user' | 'assistant' | 'hub';
  text: string;
  ts: number;
}

export interface OmniRuntimeMetrics {
  backend: string;
  kvCacheLength: number;
  prefillMs: number;
  generateMs: number;
  wallClockMs: number;
  costLlmMs: number;
  costTtsMs: number;
  costToken2WavMs: number;
  nTokens: number;
  nTtsTokens: number;
  visionSlices: number;
  visionTokens: number;
  pSpeak: number | null;
  lsDecision: string;
  updatedAt: number;
}

export const QUANT_PRESET_FILENAMES: Record<Exclude<OmniQuantPreset, 'custom'>, string> = {
  q3_single_gpu: 'MiniCPM-o-5_5-mix_q3gud_im.gguf',
  q4km_single_gpu: 'MiniCPM-o-5_5-Q4_K_M.gguf',
};

export const DEFAULT_OMNI_PERF: OmniPerfConfig = {
  quantPreset: 'q3_single_gpu',
  ctxSize: 4096,
  batchSize: 4096,
  ubatchSize: 2048,
  flashAttn: 'on',
  cacheTypeK: 'f16',
  cacheTypeV: 'f16',
  gpuLayers: 99,
  threads: 8,
  moePredictor: false,
  moeKPrefill: null,
  moeKDecode: null,
  les2Profile: 'auto',
  visionFps: 1,
  maxSliceNums: 1,
  useTts: true,
  fcDuplex: true,
};

export const DEFAULT_OMNI_CONFIG: OmniPluginConfig = {
  serverBin: '',
  modelDir: '',
  modelPath: '',
  voiceRefDir: '',
  voiceRefPath: '',
  host: '127.0.0.1',
  port: 19095,
  gpuIndex: 1,
  minFreeVramMiB: 16500,
  autoWriteMemory: true,
  injectRecentMemories: 8,
  perf: { ...DEFAULT_OMNI_PERF },
};

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampOptionalInt(raw: unknown, min: number, max: number): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Number(n.toFixed(2))));
}

function pickStr(raw: unknown, fallback: string, maxLen = 512): string {
  if (typeof raw !== 'string') return fallback;
  const s = raw.trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

export function normalizeOmniPerf(raw: unknown, base: OmniPerfConfig = DEFAULT_OMNI_PERF): OmniPerfConfig {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const qp = src.quantPreset;
  const quantPreset: OmniQuantPreset =
    qp === 'q3_single_gpu' || qp === 'q4km_single_gpu' || qp === 'custom' ? qp : base.quantPreset;
  const fa = src.flashAttn;
  const flashAttn: OmniFlashAttnMode = fa === 'on' || fa === 'off' || fa === 'auto' ? fa : base.flashAttn;
  const ctk = src.cacheTypeK;
  const cacheTypeK: OmniKvCacheType = ctk === 'f16' || ctk === 'q8_0' || ctk === 'q4_0' ? ctk : base.cacheTypeK;
  const ctv = src.cacheTypeV;
  const cacheTypeV: OmniKvCacheType = ctv === 'f16' || ctv === 'q8_0' || ctv === 'q4_0' ? ctv : base.cacheTypeV;

  return {
    quantPreset,
    ctxSize: clampInt(src.ctxSize, base.ctxSize, 1024, 65536),
    batchSize: clampInt(src.batchSize, base.batchSize, 256, 8192),
    ubatchSize: clampInt(src.ubatchSize, base.ubatchSize, 128, 4096),
    flashAttn,
    cacheTypeK,
    cacheTypeV,
    gpuLayers: clampInt(src.gpuLayers, base.gpuLayers, 0, 999),
    threads: clampInt(src.threads, base.threads, 1, 64),
    moePredictor: typeof src.moePredictor === 'boolean' ? src.moePredictor : base.moePredictor,
    moeKPrefill: src.moeKPrefill !== undefined ? clampOptionalInt(src.moeKPrefill, 1, 16) : base.moeKPrefill,
    moeKDecode: src.moeKDecode !== undefined ? clampOptionalInt(src.moeKDecode, 1, 16) : base.moeKDecode,
    les2Profile: pickStr(src.les2Profile, base.les2Profile, 64) || 'auto',
    visionFps: clampFloat(src.visionFps, base.visionFps, 0.2, 5),
    maxSliceNums: clampInt(src.maxSliceNums, base.maxSliceNums, 1, 4),
    useTts: typeof src.useTts === 'boolean' ? src.useTts : base.useTts,
    fcDuplex: typeof src.fcDuplex === 'boolean' ? src.fcDuplex : base.fcDuplex,
  };
}

export function normalizeOmniConfig(raw: unknown, base: OmniPluginConfig = DEFAULT_OMNI_CONFIG): OmniPluginConfig {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const hostRaw = pickStr(src.host, base.host, 64);
  const host = hostRaw === '127.0.0.1' || hostRaw === 'localhost' ? hostRaw : '127.0.0.1';
  return {
    serverBin: pickStr(src.serverBin, base.serverBin),
    modelDir: pickStr(src.modelDir, base.modelDir),
    modelPath: pickStr(src.modelPath, base.modelPath),
    voiceRefDir: pickStr(src.voiceRefDir, base.voiceRefDir),
    voiceRefPath: pickStr(src.voiceRefPath, base.voiceRefPath),
    host,
    port: clampInt(src.port, base.port, 1024, 65535),
    gpuIndex: clampInt(src.gpuIndex, base.gpuIndex, 0, 7),
    minFreeVramMiB: clampInt(src.minFreeVramMiB, base.minFreeVramMiB, 1024, 96000),
    autoWriteMemory: typeof src.autoWriteMemory === 'boolean' ? src.autoWriteMemory : base.autoWriteMemory,
    injectRecentMemories: clampInt(src.injectRecentMemories, base.injectRecentMemories, 0, 24),
    perf: normalizeOmniPerf(src.perf, base.perf),
  };
}

export function resolveEffectiveModelPath(cfg: OmniPluginConfig, sep = '/'): string {
  if (cfg.perf.quantPreset !== 'custom' && cfg.modelDir) {
    const cleanDir = cfg.modelDir.replace(/[\\/]+$/, '');
    return `${cleanDir}${sep}${QUANT_PRESET_FILENAMES[cfg.perf.quantPreset]}`;
  }
  return cfg.modelPath;
}

/**
 * Build deterministic CLI arguments for llama-omni-server.exe reflecting all performance knobs.
 */
export function buildOmniServerArgs(cfg: OmniPluginConfig, effectiveModelPath: string): string[] {
  const p = cfg.perf;
  const args: string[] = [
    '-m', effectiveModelPath,
    '--host', cfg.host,
    '--port', String(cfg.port),
    '-c', String(p.ctxSize),
    '-b', String(p.batchSize),
    '-ub', String(p.ubatchSize),
    '-ngl', String(p.gpuLayers),
    '-t', String(p.threads),
    '-fa', p.flashAttn,
    '-ctk', p.cacheTypeK,
    '-ctv', p.cacheTypeV,
  ];
  if (p.moePredictor) {
    args.push('--moe-predictor');
  }
  if (p.moeKPrefill !== null) {
    args.push('--moe-k-prefill', String(p.moeKPrefill));
  }
  if (p.moeKDecode !== null) {
    args.push('--moe-k-decode', String(p.moeKDecode));
  }
  if (p.les2Profile && p.les2Profile !== 'auto') {
    args.push('--les2-profile', p.les2Profile);
  }
  return args;
}

export const OMNI_HUB_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'ask_tars_hub',
      description: 'Forward complex reasoning, web research, coding, or system actions to the TARS Information Hub and active Brain, then receive a concise spoken summary.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Clear description of the user request or question.' },
          screenContext: { type: 'string', description: 'Brief note of what is currently visible on screen if relevant.' },
        },
        required: ['task'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'recall_entity_memory',
      description: 'Search the active entity memory archive in TARS for past events, preferences, or facts.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords or topic to search in memory.' },
          topK: { type: 'integer', description: 'Max memory entries to return (1-8).' },
        },
        required: ['query'],
      },
    },
  },
] as const;

export function buildCompanionSystemPrompt(opts: {
  basePersonaPrompt: string;
  slotId: string;
  recentMemories: string[];
}): string {
  const parts: string[] = [];
  const base = String(opts.basePersonaPrompt || '').trim();
  if (base) {
    parts.push(base);
  }
  parts.push(
    '【实时全双工陪伴模式】你正在通过实时语音与屏幕画面陪伴主人。说话自然口语化、简短有回应感，像坐在旁边聊天，不要长篇大论。遇到需要联网深查、写代码、修改系统或复杂分析的请求时，先口头答应一声，再调用 ask_tars_hub 交给 TARS 信息中枢处理。',
  );
  const mems = Array.isArray(opts.recentMemories)
    ? opts.recentMemories.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  if (mems.length > 0) {
    parts.push(`【近期共享记忆（槽位 ${opts.slotId || 'default'}）】\n${mems.map((m, i) => `${i + 1}. ${m}`).join('\n')}`);
  }
  return parts.join('\n\n');
}

/**
 * Build the exact WebSocket /backend `session.init` message conforming to llama.cpp-omni protocol.cpp.
 * Note: fc_duplex=true strictly rejects legacy system_prompt/ref_audio_base64 keys and requires
 * `system` + `tts_prompt_audio` + `generate_audio`.
 */
export function buildOmniSessionInitPayload(opts: {
  perf: OmniPerfConfig;
  systemPrompt: string;
  voiceRefBase64?: string;
}): Record<string, unknown> {
  const { perf, systemPrompt, voiceRefBase64 } = opts;
  const cleanVoice = String(voiceRefBase64 || '').trim();

  if (perf.fcDuplex) {
    const payload: Record<string, unknown> = {
      mode: 'full_duplex',
      fc_duplex: true,
      generate_audio: perf.useTts,
      max_slice_nums: perf.maxSliceNums,
      system: {
        prompt: systemPrompt,
        tools: OMNI_HUB_TOOLS,
      },
    };
    if (cleanVoice) {
      payload.tts_prompt_audio = {
        source: 'base64',
        format: 'wav',
        data: cleanVoice,
      };
    }
    return { type: 'session.init', payload };
  }

  const payload: Record<string, unknown> = {
    mode: 'full_duplex',
    use_tts: perf.useTts,
    system_prompt: systemPrompt,
    max_slice_nums: perf.maxSliceNums,
  };
  if (cleanVoice) {
    payload.ref_audio_base64 = cleanVoice;
    payload.tts_ref_audio_base64 = cleanVoice;
  }
  return { type: 'session.init', payload };
}

export function buildOmniInputAppendPayload(opts: {
  inputId: string;
  audioBase64?: string;
  videoFramesBase64?: string[];
  sampleRate?: number;
  maxSliceNums?: number;
  forceListen?: boolean;
}): Record<string, unknown> {
  const input: Record<string, unknown> = {
    input_id: opts.inputId,
    sample_rate: opts.sampleRate ?? 16000,
  };
  if (opts.audioBase64) {
    input.audio_base64 = opts.audioBase64;
  }
  if (Array.isArray(opts.videoFramesBase64) && opts.videoFramesBase64.length > 0) {
    input.video_frames = opts.videoFramesBase64;
  }
  if (typeof opts.maxSliceNums === 'number' && opts.maxSliceNums > 0) {
    input.max_slice_nums = opts.maxSliceNums;
  }
  if (opts.forceListen) {
    input.force_listen = true;
  }
  return { type: 'input.append', input };
}

export function parseNvidiaSmiCsv(stdout: string): GpuVramInfo[] {
  const out: GpuVramInfo[] = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(',').map((c) => c.trim());
    if (cols.length < 5) continue;
    const index = Number(cols[0]);
    const name = cols[1] || `GPU ${cols[0]}`;
    const usedMiB = Number(cols[2]);
    const freeMiB = Number(cols[3]);
    const totalMiB = Number(cols[4]);
    if (!Number.isFinite(index) || !Number.isFinite(freeMiB) || !Number.isFinite(totalMiB)) continue;
    out.push({ index, name, usedMiB: Number.isFinite(usedMiB) ? usedMiB : 0, freeMiB, totalMiB });
  }
  return out;
}

export function evaluateGpuVramGuard(
  gpus: GpuVramInfo[],
  gpuIndex: number,
  requiredMiB: number,
): VramGuardDecision {
  const gpu = gpus.find((g) => g.index === gpuIndex) || null;
  if (!gpu) {
    return { ok: false, gpu: null, requiredMiB, reason: `未检测到 GPU ${gpuIndex}` };
  }
  if (gpu.freeMiB < requiredMiB) {
    return {
      ok: false,
      gpu,
      requiredMiB,
      reason: `GPU ${gpuIndex}（${gpu.name}）剩余显存 ${gpu.freeMiB} MiB 不足（需要 ≥ ${requiredMiB} MiB），请先释放该卡上的其他模型`,
    };
  }
  return { ok: true, gpu, requiredMiB };
}

export function parseProtocolMetrics(raw: unknown, nowMs = Date.now()): OmniRuntimeMetrics | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const num = (k: string): number => (typeof m[k] === 'number' && Number.isFinite(m[k] as number) ? (m[k] as number) : 0);
  return {
    backend: typeof m.backend === 'string' ? m.backend : 'llama-omni',
    kvCacheLength: num('kv_cache_length'),
    prefillMs: num('prefill_ms'),
    generateMs: num('generate_ms'),
    wallClockMs: num('wall_clock_ms'),
    costLlmMs: num('cost_llm_ms'),
    costTtsMs: num('cost_tts_ms'),
    costToken2WavMs: num('cost_token2wav_ms'),
    nTokens: num('n_tokens'),
    nTtsTokens: num('n_tts_tokens'),
    visionSlices: num('vision_slices'),
    visionTokens: num('vision_tokens'),
    pSpeak: typeof m.p_speak === 'number' && Number.isFinite(m.p_speak) ? m.p_speak : null,
    lsDecision: typeof m.ls_decision === 'string' ? m.ls_decision : '',
    updatedAt: nowMs,
  };
}

export function summarizeCompanionTranscript(turns: CompanionTurn[], maxChars = 600): string {
  const clean = turns
    .map((t) => ({ role: t.role, text: String(t.text || '').replace(/\s+/g, ' ').trim() }))
    .filter((t) => t.text.length > 0);
  if (clean.length === 0) return '';
  const lines = clean.slice(-16).map((t) => {
    const tag = t.role === 'user' ? '主人' : t.role === 'hub' ? '中枢' : '陪伴';
    return `${tag}: ${t.text.slice(0, 90)}`;
  });
  const body = `【全模态桌面陪伴小结（${clean.length}条对话）】${lines.join(' | ')}`;
  return body.length > maxChars ? `${body.slice(0, maxChars - 1)}…` : body;
}
