// SPDX-License-Identifier: MIT
'use strict';

/**
 * Shared browser WebAssembly client for TelegramMessenger/TinyASR.
 * Loaded by both the main console (ui/index.html) and satellite PWA (ui/satellite.html).
 * Strictly follows W214/W38 hygiene: zero innerHTML, zero bare colors, zero empty catches.
 */
(() => {
  const ASSET_BASE = '/api/asr/tinyasr/assets/';
  const TARGET_SR = 16000;

  let cached = null;
  let loadPromise = null;

  function isSupported() {
    return typeof WebAssembly === 'object'
      && typeof WebAssembly.validate === 'function'
      && typeof DecompressionStream === 'function';
  }

  async function gunzipBuffer(buf) {
    const ds = new DecompressionStream('gzip');
    const stream = new Response(buf).body.pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function fetchArrayBuffer(name) {
    const res = await fetch(ASSET_BASE + name, { cache: 'force-cache' });
    if (!res.ok) {
      throw new Error('tinyasr_asset_http_' + res.status + ':' + name);
    }
    return res.arrayBuffer();
  }

  function resampleTo16k(input, srcRate) {
    if (!input || input.length === 0) return new Float32Array(0);
    if (srcRate === TARGET_SR) return input;
    const outLen = Math.max(1, Math.round((input.length * TARGET_SR) / srcRate));
    const out = new Float32Array(outLen);
    const scale = (input.length - 1) / Math.max(1, outLen - 1);
    for (let i = 0; i < outLen; i += 1) {
      const pos = i * scale;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = input[idx] || 0;
      const b = input[Math.min(idx + 1, input.length - 1)] || a;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  function encodeWav16k(samples) {
    const numSamples = samples.length;
    const buffer = new ArrayBuffer(44 + numSamples * 2);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i += 1) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + numSamples * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, TARGET_SR, true);
    view.setUint32(28, TARGET_SR * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, numSamples * 2, true);
    for (let i = 0; i < numSamples; i += 1) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return buffer;
  }

  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  async function load(onProgress) {
    if (cached) return cached;
    if (loadPromise) return loadPromise;

    const notify = (msg) => {
      if (typeof onProgress === 'function') onProgress(msg);
    };

    loadPromise = (async () => {
      if (!isSupported()) {
        throw new Error('tinyasr_wasm_unsupported');
      }
      const t0 = performance.now();
      notify('正在加载 TinyASR WASM 与中文模型…');

      let wasmName = 'tinyasr.wasm';
      let wasmBuf = null;
      for (const candidate of ['tinyasr-relaxed.wasm', 'tinyasr.wasm']) {
        try {
          const buf = await fetchArrayBuffer(candidate);
          if (WebAssembly.validate(buf)) {
            wasmName = candidate;
            wasmBuf = buf;
            break;
          }
        } catch (err) {
          void err;
        }
      }
      if (!wasmBuf) {
        throw new Error('tinyasr_wasm_fetch_failed');
      }

      const [zhGz, vadGz, paraGz] = await Promise.all([
        fetchArrayBuffer('zh.tzf.gz'),
        fetchArrayBuffer('silero_vad.onnx.gz'),
        fetchArrayBuffer('tinypar.tpar.gz'),
      ]);
      notify('正在解压初始化 TinyASR…');

      const [zhBytes, vadBytes, paraBytes] = await Promise.all([
        gunzipBuffer(zhGz),
        gunzipBuffer(vadGz),
        gunzipBuffer(paraGz),
      ]);

      const mod = new WebAssembly.Module(wasmBuf);
      const ex = new WebAssembly.Instance(mod, {
        env: { now: () => performance.now() / 1000 },
      }).exports;

      const mem = () => new Uint8Array(ex.memory.buffer);
      const readCStr = (ptr) => {
        if (!ptr) return '';
        const m = mem();
        let end = ptr;
        while (m[end]) end += 1;
        return new TextDecoder().decode(m.slice(ptr, end));
      };
      const putBytes = (bytes) => {
        const ptr = ex.tinyasr_alloc(bytes.length);
        mem().set(bytes, ptr);
        return [ptr, bytes.length];
      };
      const putCStr = (s) => putBytes(new TextEncoder().encode(s + '\0'));
      const freePair = (pair) => ex.tinyasr_dealloc(pair[0], pair[1]);

      const zhPair = putBytes(zhBytes);
      const vadPair = putBytes(vadBytes);
      const errPtr = ex.tinyasr_alloc(256);
      mem()[errPtr] = 0;
      const modelPtr = ex.tinyasr_load(zhPair[0], zhPair[1], vadPair[0], vadPair[1], errPtr, 256);
      freePair(zhPair);
      freePair(vadPair);
      const loadErr = readCStr(errPtr);
      ex.tinyasr_dealloc(errPtr, 256);
      if (!modelPtr) {
        throw new Error(loadErr || 'tinyasr_load_failed');
      }

      const paraPair = putBytes(paraBytes);
      const perr = ex.tinyasr_alloc(256);
      ex.tinyasr_set_para(modelPtr, paraPair[0], paraPair[1], perr, 256);
      freePair(paraPair);
      ex.tinyasr_dealloc(perr, 256);

      cached = {
        ex,
        modelPtr,
        wasmName,
        loadMs: Math.round(performance.now() - t0),
        mem,
        readCStr,
        putCStr,
        freePair,
      };
      notify('TinyASR 就绪 (' + cached.loadMs + 'ms)');
      return cached;
    })();

    try {
      return await loadPromise;
    } catch (err) {
      loadPromise = null;
      throw err;
    }
  }

  async function transcribePcm16k(samples, opts) {
    const engine = await load();
    const ex = engine.ex;
    const lang = (opts && opts.lang) ? String(opts.lang) : 'zh-Hans';
    const beam = (opts && Number.isInteger(opts.beam) && opts.beam >= 1) ? opts.beam : 1;

    const t0 = performance.now();
    const langPair = engine.putCStr(lang);
    const errPtr = ex.tinyasr_alloc(512);
    engine.mem()[errPtr] = 0;
    const fPtr = ex.tinyasr_file_new(engine.modelPtr, langPair[0], beam, errPtr, 512);
    const createErr = engine.readCStr(errPtr);
    engine.freePair(langPair);
    ex.tinyasr_dealloc(errPtr, 512);
    if (!fPtr) {
      throw new Error(createErr || 'tinyasr_file_new_failed');
    }

    const chunks = [];
    const drain = () => {
      for (let r = ex.tinyasr_file_next(fPtr); r; r = ex.tinyasr_file_next(fPtr)) {
        const parsed = JSON.parse(engine.readCStr(r));
        chunks.push(parsed.map((w) => w.t || w.text || w.w || '').join(''));
      }
    };

    try {
      const step = 80000;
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
    const durationSec = samples.length / TARGET_SR;
    return {
      ok: true,
      text: chunks.join(' ').trim(),
      elapsedMs,
      durationSec: Number(durationSec.toFixed(3)),
      rtf: durationSec > 0 ? Number(((elapsedMs / 1000) / durationSec).toFixed(4)) : 0,
      engine: 'tinyasr-wasm',
      wasmVariant: engine.wasmName,
    };
  }

  async function startRecorder() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error('mic_unavailable');
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('audiocontext_unavailable');
    }
    const audioCtx = new AudioCtx();
    const src = audioCtx.createMediaStreamSource(stream);
    const processor = audioCtx.createScriptProcessor(4096, 1, 1);
    const frames = [];
    let totalSamples = 0;

    processor.onaudioprocess = (ev) => {
      const ch = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      frames.push(copy);
      totalSamples += copy.length;
    };
    src.connect(processor);
    processor.connect(audioCtx.destination);

    const stopRaw = async () => {
      processor.disconnect();
      src.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      const srcRate = audioCtx.sampleRate || 48000;
      try {
        await audioCtx.close();
      } catch (err) {
        void err;
      }
      const merged = new Float32Array(totalSamples);
      let off = 0;
      for (const f of frames) {
        merged.set(f, off);
        off += f.length;
      }
      return resampleTo16k(merged, srcRate);
    };

    return {
      stopRaw,
      async stopAndTranscribe(opts) {
        const pcm16k = await stopRaw();
        if (pcm16k.length < 1600) {
          return { ok: true, text: '', elapsedMs: 0, durationSec: pcm16k.length / TARGET_SR, engine: 'tinyasr-wasm', pcm16k };
        }
        const res = await transcribePcm16k(pcm16k, opts);
        return { ...res, pcm16k };
      },
      async stopAsWavBase64() {
        const pcm16k = await stopRaw();
        const wav = encodeWav16k(pcm16k);
        return { wavBase64: arrayBufferToBase64(wav), durationSec: pcm16k.length / TARGET_SR };
      },
    };
  }

  window.TarsTinyAsr = Object.freeze({
    isSupported,
    load,
    transcribePcm16k,
    startRecorder,
    encodeWav16k,
    arrayBufferToBase64,
  });
})();
