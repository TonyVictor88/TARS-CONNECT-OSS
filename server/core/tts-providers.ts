// SPDX-License-Identifier: MIT
// Pure multi-backend TTS provider catalog & config sanitizer (zero global singletons, zero qq-bridge imports).
// Keeps only verified/usable backends: Qwen3-TTS (faster-qwen3-tts, 1.7B/0.6B hot-switch),
// Breeze TTS 2 + LoRA, GPT-SoVITS v2Pro (multi-weight hot-switch), generic OpenAI-compatible
// /v1/audio/speech, and offline placeholder.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { normalizeLoopbackEndpoint } from './live-hud-bus.ts';

export type TtsEngineId =
  | 'qwen3-tts'
  | 'breeze'
  | 'gpt-sovits'
  | 'openai-compat'
  | 'system-native'
  | 'none';

export interface TtsModelOption {
  readonly id: string;
  readonly label: string;
}

export interface TtsEngineSpec {
  readonly id: TtsEngineId;
  readonly name: string;
  readonly defaultEndpoint: string;
  readonly defaultModel: string;
  readonly models: readonly TtsModelOption[];
  readonly vramHint: string;
  readonly latencyHint: string;
  readonly supportsRefClone: boolean;
  readonly supportsInstruction: boolean;
  readonly supportsModelSwitch: boolean;
  readonly repo: string | null;
  readonly license: string;
  readonly summary: string;
}

export const TTS_ENGINE_CATALOG: readonly TtsEngineSpec[] = [
  {
    id: 'qwen3-tts',
    name: 'Qwen3-TTS 1.7B/0.6B (faster-qwen3-tts)',
    defaultEndpoint: 'http://127.0.0.1:9888',
    defaultModel: 'qwen3-tts-1.7b-base',
    models: [
      { id: 'qwen3-tts-1.7b-base', label: 'qwen3-tts-1.7b-base（高质量 · ~4.5 GB）' },
      { id: 'qwen3-tts-0.6b-base', label: 'qwen3-tts-0.6b-base（轻量低显存 · ~2.1 GB）' },
    ],
    vramHint: '~4.5 GB（1.7B）/ ~2.1 GB（0.6B）GPU',
    latencyHint: 'CUDA Graphs + SDPA，1.7B 实测 1.3–2.3s/句（RTF ~0.6）',
    supportsRefClone: true,
    supportsInstruction: true,
    supportsModelSwitch: true,
    repo: 'https://github.com/andimarafioti/faster-qwen3-tts',
    license: 'Apache-2.0',
    summary: '首选高自然度实时方案：支持 3 秒零样本克隆、多音字与中英混读准确咬字，可在页面内直接热切 1.7B / 0.6B 模型。',
  },
  {
    id: 'breeze',
    name: 'Breeze TTS 2 + LoRA',
    defaultEndpoint: 'http://127.0.0.1:9881',
    defaultModel: 'breeze-r4-500',
    models: [
      { id: 'breeze-r4-500', label: 'breeze-r4-500（LoRA 高表现力配音）' },
    ],
    vramHint: '~7.6 GB GPU（eager）',
    latencyHint: '单句 8–15s，支持内联事件 [笑]/[叹气]',
    supportsRefClone: true,
    supportsInstruction: true,
    supportsModelSwitch: false,
    repo: 'https://github.com/breezeblue-ai/breeze-tts',
    license: 'Apache-2.0',
    summary: '高精配音与自然语言语气导演；显存占用高，建议按需拉起。',
  },
  {
    id: 'gpt-sovits',
    name: 'GPT-SoVITS v2Pro',
    defaultEndpoint: 'http://127.0.0.1:9880',
    defaultModel: 'default',
    models: [
      { id: 'default', label: 'default（启动服务端后自动扫描本地权重）' },
    ],
    vramHint: '~2.0 GB GPU（fp16）',
    latencyHint: '单句 1.5–2.7s（RTF 0.6–1.1）',
    supportsRefClone: true,
    supportsInstruction: false,
    supportsModelSwitch: true,
    repo: 'https://github.com/RVC-Boss/GPT-SoVITS',
    license: 'MIT',
    summary: '复用本地已训练 GPT-SoVITS 微调权重，可配合 scripts/gpt-sovits-server.py 在页面内自动扫描并热切权重。',
  },
  {
    id: 'openai-compat',
    name: '通用 OpenAI 兼容 TTS',
    defaultEndpoint: 'http://127.0.0.1:9889',
    defaultModel: 'tts-1',
    models: [
      { id: 'tts-1', label: 'tts-1（默认兼容）' },
      { id: 'kokoro', label: 'kokoro' },
      { id: 'piper', label: 'piper' },
    ],
    vramHint: '视本地后端而定',
    latencyHint: '标准 /v1/audio/speech JSON 接口',
    supportsRefClone: false,
    supportsInstruction: false,
    supportsModelSwitch: false,
    repo: null,
    license: 'Custom',
    summary: '对接任意本地 OpenAI /v1/audio/speech 兼容服务端（Kokoro / Piper / Edge 桥等）。',
  },
  {
    id: 'system-native',
    name: '系统零依赖原生语音（Win SAPI / macOS say / sherpa-onnx）',
    defaultEndpoint: 'local://system-native',
    defaultModel: 'native',
    models: [{ id: 'native', label: 'native（0 GB GPU · 零 Python 即开即用）' }],
    vramHint: '0 GB（纯 CPU）',
    latencyHint: '无需启动常驻服务，直接调用系统语音或单文件 sherpa-onnx',
    supportsRefClone: false,
    supportsInstruction: false,
    supportsModelSwitch: false,
    repo: 'https://github.com/k2-fsa/sherpa-onnx',
    license: 'Apache-2.0',
    summary: '零 Python 兜底方案：新装机无需配置 CUDA/Conda，直接合成 16-bit WAV；若 tools/voice/ 放置 sherpa-onnx 单文件二进制则自动优先使用。',
  },
  {
    id: 'none',
    name: '离线占位（禁用合成）',
    defaultEndpoint: '-',
    defaultModel: 'none',
    models: [{ id: 'none', label: 'none（不启用推理）' }],
    vramHint: '0 GB',
    latencyHint: '不启动推理',
    supportsRefClone: false,
    supportsInstruction: false,
    supportsModelSwitch: false,
    repo: null,
    license: 'MIT',
    summary: '仅保留面板浏览，不发任何语音推理请求。',
  },
];

const VALID_ENGINE_IDS = new Set<TtsEngineId>(TTS_ENGINE_CATALOG.map((e) => e.id));

export function getEngineSpec(id: string): TtsEngineSpec | undefined {
  return TTS_ENGINE_CATALOG.find((e) => e.id === id);
}

export interface PersistedTtsEngineConfig {
  readonly provider: TtsEngineId;
  readonly endpoint: string;
  readonly numSteps: number;
  readonly model: string;
}

export function defaultEngineConfig(provider: TtsEngineId = 'qwen3-tts'): PersistedTtsEngineConfig {
  const spec = getEngineSpec(provider) || getEngineSpec('qwen3-tts')!;
  return {
    provider: spec.id,
    endpoint: spec.defaultEndpoint,
    numSteps: 8,
    model: spec.defaultModel,
  };
}

export function sanitizeTtsEngineConfig(
  raw: Record<string, unknown> | null | undefined,
  base: PersistedTtsEngineConfig,
): { ok: true; config: PersistedTtsEngineConfig } | { ok: false; error: string; field: string } {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  let provider = base.provider;
  let providerChanged = false;
  if ('provider' in input && input.provider !== undefined) {
    const p = String(input.provider).trim().toLowerCase() as TtsEngineId;
    if (!VALID_ENGINE_IDS.has(p)) {
      return { ok: false, error: 'invalid_provider', field: 'provider' };
    }
    providerChanged = p !== base.provider;
    provider = p;
  }

  const spec = getEngineSpec(provider)!;
  let endpoint = providerChanged ? spec.defaultEndpoint : base.endpoint;
  if ('endpoint' in input && input.endpoint !== undefined && provider !== 'none' && provider !== 'system-native') {
    const rawEp = String(input.endpoint).trim();
    if (rawEp !== '') {
      const checked = normalizeLoopbackEndpoint(rawEp, spec.defaultEndpoint);
      if (!checked.ok) {
        return { ok: false, error: checked.error || 'bad_endpoint', field: 'endpoint' };
      }
      endpoint = checked.value;
    }
  }
  if (provider === 'none') endpoint = '-';

  let numSteps = base.numSteps;
  if ('numSteps' in input && input.numSteps !== undefined) {
    const n = Number(input.numSteps);
    if (!Number.isFinite(n)) return { ok: false, error: 'invalid_num_steps', field: 'numSteps' };
    numSteps = Math.max(2, Math.min(32, Math.round(n)));
  } else if (providerChanged) {
    numSteps = 8;
  }

  let model = providerChanged ? spec.defaultModel : base.model;
  if ('model' in input && input.model !== undefined) {
    const m = String(input.model).trim().slice(0, 80);
    if (m && !/^[a-zA-Z0-9._-]+$/.test(m)) {
      return { ok: false, error: 'invalid_model', field: 'model' };
    }
    model = m || spec.defaultModel;
  } else if (!model) {
    model = spec.defaultModel;
  }

  return {
    ok: true,
    config: { provider, endpoint, numSteps, model },
  };
}

export function loadPersistedTtsEngine(filePath: string): PersistedTtsEngineConfig | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const pRaw = String(raw?.provider || 'qwen3-tts').trim().toLowerCase() as TtsEngineId;
    const base = defaultEngineConfig(VALID_ENGINE_IDS.has(pRaw) ? pRaw : 'qwen3-tts');
    const checked = sanitizeTtsEngineConfig(raw, base);
    return checked.ok ? checked.config : null;
  } catch {
    return null;
  }
}

export function savePersistedTtsEngineAtomic(filePath: string, cfg: PersistedTtsEngineConfig): boolean {
  const payload = JSON.stringify(
    { schema: 'tars-tts-engine-v1', updatedAt: new Date().toISOString(), ...cfg },
    null,
    2,
  );
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup */
    }
    return false;
  }
}
