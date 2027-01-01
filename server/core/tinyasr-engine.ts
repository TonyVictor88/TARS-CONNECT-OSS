// SPDX-License-Identifier: MIT
// Pure Node.js WebAssembly runtime for TelegramMessenger/TinyASR (zero GPU VRAM, ~36 MiB Chinese model).
// Exposes explicit dependency-injected factory (no global singletons) and strict asset allowlist.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';

export const TINYASR_ASSET_FILES = Object.freeze({
  'tinyasr-relaxed.wasm': 'application/wasm',
  'tinyasr.wasm': 'application/wasm',
  'zh.tzf.gz': 'application/gzip',
  'silero_vad.onnx.gz': 'application/gzip',
  'tinypar.tpar.gz': 'application/gzip',
} as Record<string, string>);

export const TINYASR_ASSET_NAMES = Object.freeze(Object.keys(TINYASR_ASSET_FILES));

export interface TinyAsrStatus {
  ok: boolean;
  available: boolean;
  ready: boolean;
  assetDir: string | null;
  missingFiles: string[];
  wasmVariant: string | null;
  modelBytes: number;
  loadMs: number | null;
  lastError: string | null;
}

export interface TinyAsrTranscribeResult {
  ok: boolean;
  text: string;
  lang: string;
  durationSec: number;
  elapsedMs: number;
  rtf: number;
  wasmVariant: string;
  backend: 'tinyasr-wasm';
}

export interface TinyAsrAssetLookup {
  ok: boolean;
  filePath?: string;
  contentType?: string;
  error?: string;
}

interface TinyAsrExports {
  memory: WebAssembly.Memory;
  tinyasr_alloc(size: number): number;
  tinyasr_dealloc(ptr: number, size: number): void;
  tinyasr_load(modelPtr: number, modelLen: number, vadPtr: number, vadLen: number, errPtr: number, errLen: number): number;
  tinyasr_set_para(model: number, paraPtr: number, paraLen: number, errPtr: number, errLen: number): number;
  tinyasr_file_new(model: number, langPtr: number, beam: number, errPtr: number, errLen: number): number;
  tinyasr_file_push(file: number, pcmPtr: number, len: number): void;
  tinyasr_file_finish(file: number): void;
  tinyasr_file_next(file: number): number;
  tinyasr_file_free(file: number): void;
}

export function parseWavToFloat3216k(buf: Buffer): { samples: Float32Array; sampleRate: number; channels: number; durationSec: number } {
  if (!Buffer.isBuffer(buf) || buf.length < 44) {
    throw new Error('wav_too_small');
  }
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('wav_invalid_header');
  }
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataOff = 0;
  let dataLen = 0;

  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    const payload = off + 8;
    if (id === 'fmt ' && payload + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(payload);
      channels = buf.readUInt16LE(payload + 2);
      sampleRate = buf.readUInt32LE(payload + 4);
      bitsPerSample = buf.readUInt16LE(payload + 14);
    } else if (id === 'data') {
      dataOff = payload;
      dataLen = Math.min(sz, buf.length - payload);
      break;
    }
    off = payload + sz + (sz % 2);
  }

  if (!dataOff || dataLen <= 0 || channels <= 0 || sampleRate <= 0) {
    throw new Error('wav_missing_data');
  }

  let mono: Float32Array;
  if (audioFormat === 3 && bitsPerSample === 32) {
    const frameCount = Math.floor(dataLen / (4 * channels));
    mono = new Float32Array(frameCount);
    for (let i = 0; i < frameCount; i += 1) {
      let sum = 0;
      for (let c = 0; c < channels; c += 1) {
        sum += buf.readFloatLE(dataOff + (i * channels + c) * 4);
      }
      mono[i] = sum / channels;
    }
  } else if (audioFormat === 1 && bitsPerSample === 16) {
    const frameCount = Math.floor(dataLen / (2 * channels));
    mono = new Float32Array(frameCount);
    for (let i = 0; i < frameCount; i += 1) {
      let sum = 0;
      for (let c = 0; c < channels; c += 1) {
        sum += buf.readInt16LE(dataOff + (i * channels + c) * 2) / 32768.0;
      }
      mono[i] = sum / channels;
    }
  } else {
    throw new Error(`wav_unsupported_format_${audioFormat}_${bitsPerSample}`);
  }

  let samples = mono;
  if (sampleRate !== 16000 && mono.length > 1) {
    const outLen = Math.max(1, Math.round((mono.length * 16000) / sampleRate));
    samples = new Float32Array(outLen);
    const scale = (mono.length - 1) / Math.max(1, outLen - 1);
    for (let i = 0; i < outLen; i += 1) {
      const pos = i * scale;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = mono[idx] ?? 0;
      const b = mono[Math.min(idx + 1, mono.length - 1)] ?? a;
      samples[i] = a + (b - a) * frac;
    }
  }

  return {
    samples,
    sampleRate,
    channels,
    durationSec: samples.length / 16000,
  };
}

export interface TinyAsrEngineOptions {
  repoRoot?: string;
  searchDirs?: string[];
  env?: NodeJS.ProcessEnv;
}

export function createTinyAsrEngine(opts: TinyAsrEngineOptions = {}) {
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : process.cwd();
  const env = opts.env ?? process.env;
  const searchDirs = opts.searchDirs ?? [
    env.TARS_TINYASR_DIR || '',
    path.join(repoRoot, 'user-data', 'models', 'tinyasr'),
    path.join(path.dirname(repoRoot), 'llm-lab', 'tinyasr-eval'),
  ].filter((d) => d.trim() !== '');

  let ex: TinyAsrExports | null = null;
  let modelPtr = 0;
  let wasmVariant: string | null = null;
  let loadMs: number | null = null;
  let lastError: string | null = null;
  let initPromise: Promise<void> | null = null;

  function resolveAssetDir(): { dir: string | null; missingFiles: string[]; modelBytes: number } {
    let bestDir: string | null = null;
    let bestMissing: string[] = [...TINYASR_ASSET_NAMES];

    for (const candidate of searchDirs) {
      if (!fs.existsSync(candidate)) continue;
      const missing = TINYASR_ASSET_NAMES.filter((name) => !fs.existsSync(path.join(candidate, name)));
      if (missing.length === 0) {
        let modelBytes = 0;
        try {
          modelBytes = fs.statSync(path.join(candidate, 'zh.tzf.gz')).size;
        } catch {
          modelBytes = 0;
        }
        return { dir: candidate, missingFiles: [], modelBytes };
      }
      if (missing.length < bestMissing.length) {
        bestDir = candidate;
        bestMissing = missing;
      }
    }
    return { dir: bestDir, missingFiles: bestMissing, modelBytes: 0 };
  }

  function getStatus(): TinyAsrStatus {
    const found = resolveAssetDir();
    const available = found.dir !== null && found.missingFiles.length === 0;
    return {
      ok: true,
      available,
      ready: Boolean(ex && modelPtr),
      assetDir: found.dir,
      missingFiles: found.missingFiles,
      wasmVariant,
      modelBytes: found.modelBytes,
      loadMs,
      lastError,
    };
  }

  function getAssetPath(fileName: string): TinyAsrAssetLookup {
    const clean = String(fileName || '').trim();
    if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..')) {
      return { ok: false, error: 'invalid_asset_name' };
    }
    if (!Object.prototype.hasOwnProperty.call(TINYASR_ASSET_FILES, clean)) {
      return { ok: false, error: 'asset_not_allowed' };
    }
    const found = resolveAssetDir();
    if (!found.dir) {
      return { ok: false, error: 'tinyasr_assets_missing' };
    }
    const full = path.join(found.dir, clean);
    if (!fs.existsSync(full)) {
      return { ok: false, error: 'asset_not_found' };
    }
    return { ok: true, filePath: full, contentType: TINYASR_ASSET_FILES[clean] };
  }

  function mem(): Uint8Array {
    if (!ex) throw new Error('tinyasr_not_initialized');
    return new Uint8Array(ex.memory.buffer);
  }

  function readCStr(ptr: number): string {
    if (!ptr) return '';
    const m = mem();
    let end = ptr;
    while (m[end]) end += 1;
    return new TextDecoder().decode(m.slice(ptr, end));
  }

  function putBytes(bytes: Uint8Array): [number, number] {
    if (!ex) throw new Error('tinyasr_not_initialized');
    const ptr = ex.tinyasr_alloc(bytes.length);
    mem().set(bytes, ptr);
    return [ptr, bytes.length];
  }

  function putCStr(text: string): [number, number] {
    return putBytes(new TextEncoder().encode(`${text}\0`));
  }

  function freePair(pair: [number, number]): void {
    if (!ex) return;
    ex.tinyasr_dealloc(pair[0], pair[1]);
  }

  async function ensureLoaded(): Promise<void> {
    if (ex && modelPtr) return;
    if (initPromise) return initPromise;

    initPromise = (async () => {
      const found = resolveAssetDir();
      if (!found.dir || found.missingFiles.length > 0) {
        lastError = `missing_assets:${found.missingFiles.join(',')}`;
        throw new Error(lastError);
      }
      const t0 = performance.now();
      let chosen: { name: string; exports: TinyAsrExports } | null = null;
      for (const name of ['tinyasr-relaxed.wasm', 'tinyasr.wasm']) {
        const wasmBuf = fs.readFileSync(path.join(found.dir, name));
        if (WebAssembly.validate(wasmBuf)) {
          const mod = new WebAssembly.Module(wasmBuf);
          const inst = new WebAssembly.Instance(mod, {
            env: { now: () => performance.now() / 1000 },
          });
          chosen = { name, exports: inst.exports as unknown as TinyAsrExports };
          break;
        }
      }
      if (!chosen) {
        lastError = 'wasm_unsupported';
        throw new Error(lastError);
      }
      ex = chosen.exports;
      wasmVariant = chosen.name;

      const zh = zlib.gunzipSync(fs.readFileSync(path.join(found.dir, 'zh.tzf.gz')));
      const vad = zlib.gunzipSync(fs.readFileSync(path.join(found.dir, 'silero_vad.onnx.gz')));
      const para = zlib.gunzipSync(fs.readFileSync(path.join(found.dir, 'tinypar.tpar.gz')));

      const zhPair = putBytes(zh);
      const vadPair = putBytes(vad);
      const errPtr = ex.tinyasr_alloc(256);
      mem()[errPtr] = 0;
      const loadedModel = ex.tinyasr_load(zhPair[0], zhPair[1], vadPair[0], vadPair[1], errPtr, 256);
      freePair(zhPair);
      freePair(vadPair);
      const loadErr = readCStr(errPtr);
      ex.tinyasr_dealloc(errPtr, 256);
      if (!loadedModel) {
        ex = null;
        lastError = loadErr || 'tinyasr_load_failed';
        throw new Error(lastError);
      }

      const paraPair = putBytes(para);
      const perr = ex.tinyasr_alloc(256);
      ex.tinyasr_set_para(loadedModel, paraPair[0], paraPair[1], perr, 256);
      freePair(paraPair);
      ex.tinyasr_dealloc(perr, 256);

      modelPtr = loadedModel;
      loadMs = Math.round(performance.now() - t0);
      lastError = null;
    })();

    try {
      await initPromise;
    } catch (err) {
      initPromise = null;
      throw err;
    }
  }

  async function transcribePcm16k(samples: Float32Array, options: { lang?: string; beam?: number } = {}): Promise<TinyAsrTranscribeResult> {
    await ensureLoaded();
    if (!ex || !modelPtr) throw new Error('tinyasr_not_ready');
    const lang = (options.lang || 'zh-Hans').trim() || 'zh-Hans';
    const beam = Number.isInteger(options.beam) && (options.beam as number) >= 1 ? (options.beam as number) : 1;

    const t0 = performance.now();
    const langPair = putCStr(lang);
    const errPtr = ex.tinyasr_alloc(512);
    mem()[errPtr] = 0;
    const fPtr = ex.tinyasr_file_new(modelPtr, langPair[0], beam, errPtr, 512);
    const createErr = readCStr(errPtr);
    freePair(langPair);
    ex.tinyasr_dealloc(errPtr, 512);
    if (!fPtr) {
      throw new Error(createErr || 'tinyasr_file_new_failed');
    }

    const chunks: string[] = [];
    const drain = () => {
      if (!ex) return;
      for (let r = ex.tinyasr_file_next(fPtr); r; r = ex.tinyasr_file_next(fPtr)) {
        const parsed = JSON.parse(readCStr(r)) as Array<{ t?: string; text?: string; w?: string }>;
        chunks.push(parsed.map((w) => w.t ?? w.text ?? w.w ?? '').join(''));
      }
    };

    try {
      const step = 80_000;
      for (let off = 0; off < samples.length; off += step) {
        const slice = samples.subarray(off, Math.min(off + step, samples.length));
        const pcmPtr = ex.tinyasr_alloc(slice.length * 4);
        new Float32Array(ex.memory.buffer, pcmPtr, slice.length).set(slice);
        try {
          ex.tinyasr_file_push(fPtr, pcmPtr, slice.length);
        } finally {
          ex.tinyasr_dealloc(pcmPtr, slice.length * 4);
        }
        drain();
      }
      ex.tinyasr_file_finish(fPtr);
      drain();
    } finally {
      ex.tinyasr_file_free(fPtr);
    }

    const elapsedMs = Math.round(performance.now() - t0);
    const durationSec = samples.length / 16000;
    return {
      ok: true,
      text: chunks.join(' ').trim(),
      lang,
      durationSec: Number(durationSec.toFixed(3)),
      elapsedMs,
      rtf: durationSec > 0 ? Number(((elapsedMs / 1000) / durationSec).toFixed(4)) : 0,
      wasmVariant: wasmVariant || 'tinyasr.wasm',
      backend: 'tinyasr-wasm',
    };
  }

  async function transcribeWav(buf: Buffer, options: { lang?: string; beam?: number } = {}): Promise<TinyAsrTranscribeResult> {
    const { samples } = parseWavToFloat3216k(buf);
    return transcribePcm16k(samples, options);
  }

  return {
    getStatus,
    getAssetPath,
    warmup: ensureLoaded,
    transcribePcm16k,
    transcribeWav,
  };
}
