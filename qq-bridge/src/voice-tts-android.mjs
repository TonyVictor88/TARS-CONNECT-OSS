'use strict';

/**
 * W54-B · 安卓盒子轻量 TTS 四级自动回退（独立模块，不被 bridge.js 直接引用）
 *
 * 设计口径（报告 B 块 / 任务书 §1）：
 *   L1 PC 局域网 Breeze —— health 2.5s + synth 8s，任何一步失败立刻降级；
 *   L2 独立轻量云端 fallback —— 默认关闭（allowCloudFallback:false），开启时必须显式注入
 *      provider，8s 硬超时；本模块不内置 edge-tts，也不把它带进 TARS 核心依赖；
 *   L3 端侧 sherpa-onnx —— 模型目录必须同时存在 model*.onnx + tokens.txt 且注入了
 *      synthesize 句柄才启用；缺模型/缺句柄都只记一跳，不报错卡死；
 *   L4 Android 系统 TextToSpeech —— 通过 AutoX 回调/命令通道注入 speak 句柄；
 *   全失败返回 { ok:false, error:'tts_all_failed', attempts:[...] }，绝不伪造音频。
 *
 * 每一跳都记录 engine / latencyMs / fallbackFrom；成功结果的 fallbackFrom 指向上游
 * 已失败的那一级（L1 直接成功则为 null）。
 */

import fs from 'node:fs';
import path from 'node:path';

export const ANDROID_TTS_DEFAULTS = Object.freeze({
  healthPath: '/health',
  synthPath: '/v1/audio/speech',
  healthTimeoutMs: 2500,
  synthTimeoutMs: 8000,
  cloudTimeoutMs: 8000,
  minTextLength: 1,
  maxTextLength: 4000,
});

const ENGINE = Object.freeze({
  pc: 'pc-breeze',
  cloud: 'cloud-fallback',
  sherpa: 'sherpa-onnx',
  android: 'android-tts',
});

function clampText(text, max) {
  const raw = text == null ? '' : String(text);
  const trimmed = raw.trim();
  if (trimmed.length < 1) return { ok: false, reason: 'empty_text' };
  return { ok: true, text: trimmed.length > max ? trimmed.slice(0, max) : trimmed };
}

/** 带硬超时的 Promise 包装；超时 reject 一个带 code 的 Error，便于上层结构化记录。 */
function withTimeout(run, ms, code) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${code}_timeout`);
      error.code = `${code}_timeout`;
      reject(error);
    }, Math.max(1, ms));
  });
  return Promise.race([Promise.resolve().then(run), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** fetch 响应归一：只认 2xx 且 JSON 可读；不吃 HTML/空体。 */
async function readJson(response) {
  if (!response || response.ok === false || (response.status && response.status >= 400)) {
    throw new Error(`http_${response && response.status ? response.status : 'failed'}`);
  }
  if (typeof response.json !== 'function') throw new Error('json_missing');
  const body = await response.json();
  if (body && body.ok === false) throw new Error(body.error || 'provider_not_ok');
  return body || {};
}

/** 音频载荷归一：base64 / Buffer / URL 三种形态，其它一律视为无效。 */
function pickAudio(body) {
  if (!body || typeof body !== 'object') return null;
  const b64 = body.audio || body.audioBase64 || body.audio_base64 || body.data;
  if (typeof b64 === 'string' && b64.length > 0) {
    return { audio: b64, audioKind: 'base64' };
  }
  if (body.buffer && typeof body.buffer.length === 'number') {
    return { audio: body.buffer, audioKind: 'buffer' };
  }
  const url = body.audioUrl || body.url;
  if (typeof url === 'string' && url.length > 0) {
    return { audio: url, audioKind: 'url' };
  }
  return null;
}

function errorText(error) {
  if (!error) return 'unknown';
  if (typeof error === 'string') return error;
  return error.code || error.message || 'unknown';
}

/**
 * 造一个四级路由器。所有外部能力（fetch / 云端 provider / sherpa 句柄 / 系统 TTS 句柄）
 * 都通过 opts 注入，单测不需要真网络、真模型、真设备。
 */
export function createAndroidTtsRouter(opts = {}) {
  const cfg = { ...ANDROID_TTS_DEFAULTS, ...(opts.timeouts || {}) };
  const fetchImpl = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const pc = opts.pc || null;
  const allowCloudFallback = opts.allowCloudFallback === true;
  const cloudProvider = typeof opts.cloudProvider === 'function' ? opts.cloudProvider : null;
  const sherpa = opts.sherpa || null;
  const android = opts.android || null;

  /** sherpa 可用性：目录存在 + 至少一个 model*.onnx + tokens.txt + 注入句柄。 */
  function sherpaReady() {
    if (!sherpa || typeof sherpa.synthesize !== 'function') {
      return { ok: false, error: 'sherpa_not_wired' };
    }
    const dir = sherpa.dir ? String(sherpa.dir) : '';
    if (!dir) return { ok: false, error: 'sherpa_dir_missing' };
    try {
      if (!fs.statSync(dir).isDirectory()) return { ok: false, error: 'sherpa_dir_missing' };
      if (!fs.existsSync(path.join(dir, 'tokens.txt'))) return { ok: false, error: 'model_missing' };
      const names = fs.readdirSync(dir);
      const models = names.filter((name) => /^model.*\.onnx$/i.test(name));
      if (models.length === 0) return { ok: false, error: 'model_missing' };
      return { ok: true, dir, model: path.join(dir, models[0]) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  }

  async function tryPc(text) {
    if (!pc || !pc.baseUrl) return { ok: false, skipped: true, error: 'pc_not_configured' };
    if (typeof fetchImpl !== 'function') return { ok: false, skipped: true, error: 'fetch_missing' };
    const base = String(pc.baseUrl).replace(/\/+$/, '');
    const headers = { 'content-type': 'application/json' };
    if (pc.token) headers.authorization = `Bearer ${pc.token}`;

    await withTimeout(
      async () => readJson(await fetchImpl(`${base}${pc.healthPath || cfg.healthPath}`, { method: 'GET', headers })),
      pc.healthTimeoutMs || cfg.healthTimeoutMs,
      'health',
    );

    const body = await withTimeout(async () => readJson(await fetchImpl(`${base}${pc.synthPath || cfg.synthPath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text, format: pc.format || 'wav' }),
    })), pc.synthTimeoutMs || cfg.synthTimeoutMs, 'synth');

    const picked = pickAudio(body);
    if (!picked) throw new Error('audio_payload_missing');
    return { ok: true, ...picked, engine: ENGINE.pc };
  }

  async function tryCloud(text) {
    if (!allowCloudFallback) return { ok: false, skipped: true, error: 'cloud_disabled' };
    if (!cloudProvider) return { ok: false, skipped: true, error: 'cloud_provider_missing' };
    const out = await withTimeout(
      () => cloudProvider({ text, timeoutMs: cfg.cloudTimeoutMs }),
      cfg.cloudTimeoutMs,
      'cloud',
    );
    if (out === false || out == null) throw new Error('cloud_empty_audio');
    if (typeof out === 'string') return { ok: true, audio: out, audioKind: 'base64', engine: ENGINE.cloud };
    if (typeof out.length === 'number') return { ok: true, audio: out, audioKind: 'buffer', engine: ENGINE.cloud };
    const picked = pickAudio(out);
    if (!picked) throw new Error('cloud_empty_audio');
    return { ok: true, ...picked, engine: ENGINE.cloud };
  }

  async function trySherpa(text) {
    const ready = sherpaReady();
    if (!ready.ok) return { ok: false, skipped: true, error: ready.error };
    const out = await sherpa.synthesize({ text, model: ready.model, dir: ready.dir });
    if (typeof out === 'string' && out.length > 0) {
      return { ok: true, audio: out, audioKind: 'base64', engine: ENGINE.sherpa };
    }
    if (out && typeof out.audio === 'string' && out.audio.length > 0) {
      return { ok: true, audio: out.audio, audioKind: out.audioKind || 'base64', engine: ENGINE.sherpa };
    }
    throw new Error('sherpa_empty_audio');
  }

  async function tryAndroid(text) {
    if (!android || typeof android.speak !== 'function') {
      return { ok: false, skipped: true, error: 'android_channel_missing' };
    }
    const out = await android.speak({ text });
    if (out === false || (out && out.ok === false)) throw new Error((out && out.error) || 'android_tts_rejected');
    return {
      ok: true,
      audio: out && out.audio ? out.audio : null,
      audioKind: out && out.audio ? (out.audioKind || 'device') : 'device',
      engine: ENGINE.android,
    };
  }

  const ladder = [
    { engine: ENGINE.pc, run: tryPc },
    { engine: ENGINE.cloud, run: tryCloud },
    { engine: ENGINE.sherpa, run: trySherpa },
    { engine: ENGINE.android, run: tryAndroid },
  ];

  async function synthesize(text) {
    const checked = clampText(text, cfg.maxTextLength);
    if (!checked.ok) {
      return { ok: false, error: checked.reason, attempts: [], latencyMs: 0 };
    }
    const started = now();
    const attempts = [];
    let fallbackFrom = null;

    for (const level of ladder) {
      const t0 = now();
      try {
        const out = await level.run(checked.text);
        if (!out.ok) {
          attempts.push({
            engine: level.engine,
            ok: false,
            skipped: out.skipped === true,
            error: out.error || 'skipped',
            latencyMs: Math.max(0, now() - t0),
            fallbackFrom,
          });
          fallbackFrom = level.engine;
          continue;
        }
        attempts.push({
          engine: level.engine,
          ok: true,
          latencyMs: Math.max(0, now() - t0),
          fallbackFrom,
        });
        return {
          ok: true,
          engine: level.engine,
          audio: out.audio,
          audioKind: out.audioKind,
          latencyMs: Math.max(0, now() - started),
          fallbackFrom,
          attempts,
        };
      } catch (error) {
        attempts.push({
          engine: level.engine,
          ok: false,
          skipped: false,
          error: errorText(error),
          latencyMs: Math.max(0, now() - t0),
          fallbackFrom,
        });
        fallbackFrom = level.engine;
      }
    }

    return {
      ok: false,
      error: 'tts_all_failed',
      latencyMs: Math.max(0, now() - started),
      attempts,
    };
  }

  return {
    synthesize,
    describe: () => ({
      pc: Boolean(pc && pc.baseUrl),
      cloud: allowCloudFallback && Boolean(cloudProvider),
      sherpa: sherpaReady(),
      android: Boolean(android && typeof android.speak === 'function'),
    }),
  };
}

/** 一次性便捷入口：等价于 createAndroidTtsRouter(opts).synthesize(text)。 */
export async function synthesizeAndroidTts(text, opts = {}) {
  return createAndroidTtsRouter(opts).synthesize(text);
}
