// SPDX-License-Identifier: MIT
// Pure multi-backend TTS provider catalog & config sanitizer (zero global singletons, zero qq-bridge imports).
// Allows hot-switching plugins/tts between Breeze TTS 2, ZipVoice-Distill (sherpa-onnx 0GB CPU),
// Genie-TTS (GPT-SoVITS ONNX 0GB CPU), Qwen3-TTS-0.6B (~3GB streaming), and generic OpenAI-compatible TTS,
// while reusing the existing refs.json + emotion_map.json reference audio archive.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { normalizeLoopbackEndpoint } from './live-hud-bus.ts';

export type TtsEngineId =
  | 'breeze'
  | 'zipvoice'
  | 'genie-tts'
  | 'qwen3-tts'
  | 'openai-compat'
  | 'none';

export interface TtsEngineSpec {
  readonly id: TtsEngineId;
  readonly name: string;
  readonly defaultEndpoint: string;
  readonly vramHint: string;
  readonly latencyHint: string;
  readonly supportsRefClone: boolean;
  readonly supportsInstruction: boolean;
  readonly repo: string | null;
  readonly license: string;
  readonly summary: string;
}

export const TTS_ENGINE_CATALOG: readonly TtsEngineSpec[] = [
  {
    id: 'zipvoice',
    name: 'ZipVoice-Distill (sherpa-onnx)',
    defaultEndpoint: 'http://127.0.0.1:9886',
    vramHint: '0 GB GPU（纯 CPU ONNX）或 <1 GB GPU',
    latencyHint: '123M 4 步蒸馏，较 F5-TTS 快 23–32×',
    supportsRefClone: true,
    supportsInstruction: false,
    repo: 'https://github.com/k2-fsa/ZipVoice',
    license: 'Apache-2.0',
    summary: '零训练保音色首选：直接复用 refs.json 参考音与 emotion_map.json 分情绪池，纯 CPU 常驻不抢大模型显存。',
  },
  {
    id: 'genie-tts',
    name: 'Genie-TTS (GPT-SoVITS ONNX)',
    defaultEndpoint: 'http://127.0.0.1:9887',
    vramHint: '0 GB GPU（纯 CPU ONNX）',
    latencyHint: '首包 ~0.3–0.6s，内置 FastAPI',
    supportsRefClone: true,
    supportsInstruction: false,
    repo: 'https://github.com/High-Logic/Genie-TTS',
    license: 'MIT',
    summary: '固定角色音色上限：把 GPT-SoVITS v2Pro 微调权重导出为纯 CPU ONNX 常驻服务。',
  },
  {
    id: 'qwen3-tts',
    name: 'Qwen3-TTS-0.6B (faster-qwen3-tts)',
    defaultEndpoint: 'http://127.0.0.1:9888',
    vramHint: '~2.7–4 GB GPU',
    latencyHint: 'CUDA Graphs 真流式 TTFA <200ms',
    supportsRefClone: true,
    supportsInstruction: true,
    repo: 'https://github.com/andimarafioti/faster-qwen3-tts',
    license: 'Apache-2.0',
    summary: '富裕显存下的真流式高自然度方案，支持 3 秒零样本克隆与语气提示词。',
  },
  {
    id: 'breeze',
    name: 'Breeze TTS 2 + LoRA',
    defaultEndpoint: 'http://127.0.0.1:9881',
    vramHint: '~7.6 GB GPU（eager）',
    latencyHint: '单句 8–15s，支持内联事件 [笑]/[叹气]',
    supportsRefClone: true,
    supportsInstruction: true,
    repo: 'https://github.com/breezeblue-ai/breeze-tts',
    license: 'Apache-2.0',
    summary: '高精配音与自然语言语气导演；显存占用高，建议按需拉起。',
  },
  {
    id: 'openai-compat',
    name: '通用 OpenAI 兼容 TTS',
    defaultEndpoint: 'http://127.0.0.1:9889',
    vramHint: '视本地后端而定',
    latencyHint: '标准 /v1/audio/speech JSON 接口',
    supportsRefClone: false,
    supportsInstruction: false,
    repo: null,
    license: 'Custom',
    summary: '对接任意本地 OpenAI /v1/audio/speech 兼容服务端（Kokoro / Piper / Edge 桥等）。',
  },
  {
    id: 'none',
    name: '离线占位（禁用合成）',
    defaultEndpoint: '-',
    vramHint: '0 GB',
    latencyHint: '不启动推理',
    supportsRefClone: false,
    supportsInstruction: false,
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

export function defaultEngineConfig(provider: TtsEngineId = 'breeze'): PersistedTtsEngineConfig {
  const spec = getEngineSpec(provider) || getEngineSpec('breeze')!;
  return {
    provider: spec.id,
    endpoint: spec.defaultEndpoint,
    numSteps: spec.id === 'zipvoice' ? 4 : 8,
    model: spec.id === 'openai-compat' ? 'tts-1' : spec.id,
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
  if ('endpoint' in input && input.endpoint !== undefined && provider !== 'none') {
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
    numSteps = provider === 'zipvoice' ? 4 : 8;
  }

  let model = base.model;
  if ('model' in input && input.model !== undefined) {
    const m = String(input.model).trim().slice(0, 64);
    model = m || spec.id;
  } else if (providerChanged) {
    model = provider === 'openai-compat' ? 'tts-1' : provider;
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
    const pRaw = String(raw?.provider || 'breeze').trim().toLowerCase() as TtsEngineId;
    const base = defaultEngineConfig(VALID_ENGINE_IDS.has(pRaw) ? pRaw : 'breeze');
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
