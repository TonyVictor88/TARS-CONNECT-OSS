/**
 * 语音转写（ASR）：sherpa-onnx + SenseVoice int8，进程内跑，不吃 Python 运行时。
 *
 * 为什么是这套（2026-11-07 实测，别改回去比选）：
 *   · 原生 `.node` 插件，不用装 Python / torch / CUDA；
 *   · 中文 + 方言 + 中英混最准，SenseVoice 自带标点与逆文本归一化（"三点" → "3点"）；
 *   · CPU 上 RTF ≈ 0.04（44.7s 音频 1.65s），比 whisper-small CPU 快 4 倍。
 *
 * 用法：
 *   const r = await transcribe('/tmp/a.wav');       // 16k 单声道 PCM
 *   if (r.ok) console.log(r.text);
 *   else console.log(r.reason);                     // 'no-asr' | 'no-model' | 'bad-audio' | 'error'
 *
 * 契约（调用方依赖）：
 *   · **永不抛异常**，失败一律 `{ ok:false, reason, error }`；
 *   · 模型/插件缺失 → `reason:'no-asr'`，让上层把「听不到」和「听错」区分开；
 *   · 识别器是**进程内单例**（`Map` 按 模型目录+线程数 缓存）：228MB 模型重建一次要 1.4s，
 *     每条视频都重建等于白烧；构造失败也缓存，避免每条消息都白试一次。
 *
 * 模型与插件的查找顺序（谁先命中用谁）：
 *   ① 调用方显式传参（opts.moduleRoot / opts.modelDir，来自 config）
 *   ② 环境变量 SHERPA_ONNX_ROOT / ASR_MODEL_DIR（盒子上的部署脚本用得上）
 *   ③ 已知安装位：PC `E:\APPS\sherpa-onnx`、盒子 `/root/qqagent/tools/asr`
 * 这条路走不通就降级，不猜、不下载、不联网。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const PC_ROOT = 'E:\\APPS\\sherpa-onnx';
const BOX_ROOT = '/root/qqagent/tools/asr';
const MODEL_SUBDIR = path.join('models', 'sense-voice-int8');
const SAMPLE_RATE = 16000;
const CHUNK_SECONDS = 30;      // 长音频切片：30s 一段，内存与延迟都在可控范围
const MAX_SECONDS_CAP = 600;   // 单次最多转 10 分钟（再长就不是「看视频」是「听书」了）
// 真静音（全 0 或接近全 0）直接判 silent：SenseVoice 对纯静音偶尔会吐标点/碎片，
// 不挡一道的话「无声视频」会变成一句莫名其妙的台词。
const SILENCE_PEAK = 0.0005;

const state = {
  module: null,       // { ok, module, root, error }
  recognizers: new Map()
};

function fail(reason, error) {
  return { ok: false, reason, error: error ? String(error.message || error) : undefined };
}

function moduleRoots(explicit) {
  const list = [explicit, process.env.SHERPA_ONNX_ROOT, PC_ROOT, BOX_ROOT];
  return [...new Set(list.filter(Boolean).map((s) => String(s)))];
}

/**
 * 加载 sherpa-onnx-node。用 createRequire 从候选根目录解析 —— 桥接自己的
 * node_modules 里没有这个包（也不想把 13MB 原生包放进部署包），只能按安装位找。
 */
function loadModule(opts = {}) {
  if (state.module) return state.module;   // 成功/失败都缓存；换安装位用 resetAsr()
  let lastErr = '';
  for (const root of moduleRoots(opts.moduleRoot)) {
    try {
      const req = createRequire(path.join(root, 'index.js'));
      const mod = req('sherpa-onnx-node');
      if (mod && typeof mod.OfflineRecognizer === 'function' && typeof mod.readWave === 'function') {
        state.module = { ok: true, module: mod, root };
        return state.module;
      }
      lastErr = `${root} 里的 sherpa-onnx-node 不完整`;
    } catch (error) {
      lastErr = error?.message || String(error);
    }
  }
  state.module = { ok: false, error: lastErr || '没找到 sherpa-onnx-node' };
  return state.module;
}

function modelDirs(opts = {}) {
  const roots = moduleRoots(opts.moduleRoot);
  const list = [
    opts.modelDir,
    process.env.ASR_MODEL_DIR,
    ...roots.map((r) => path.join(r, MODEL_SUBDIR))
  ];
  return [...new Set(list.filter(Boolean).map((s) => String(s)))];
}

function pickModelDir(opts = {}) {
  for (const dir of modelDirs(opts)) {
    const int8 = path.join(dir, 'model.int8.onnx');
    const fp32 = path.join(dir, 'model.onnx');
    const tokens = path.join(dir, 'tokens.txt');
    if (!fs.existsSync(tokens)) continue;
    const model = fs.existsSync(int8) ? int8 : (fs.existsSync(fp32) ? fp32 : null);
    if (!model) continue;
    return { ok: true, dir, model, tokens };
  }
  return { ok: false, error: '没找到 SenseVoice 模型（model.int8.onnx + tokens.txt）' };
}

function getRecognizer(mod, modelDir, threads) {
  const key = `${modelDir}|${threads}`;
  if (state.recognizers.has(key)) return state.recognizers.get(key);
  const p = (() => {
    const picked = pickModelDir({ modelDir });
    if (!picked.ok) throw new Error(picked.error);
    return new mod.OfflineRecognizer({
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        senseVoice: {
          model: picked.model,
          language: 'zh',
          useInverseTextNormalization: 1
        },
        tokens: picked.tokens,
        numThreads: threads,
        provider: 'cpu',
        debug: 0
      }
    });
  })();
  // 构造失败也入缓存（同一个 reject 的 promise）：不会每条视频都重试 1.4s 的加载。
  state.recognizers.set(key, p);
  return p;
}

function peakOf(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  return peak;
}

/**
 * 转写一个 16k 单声道 PCM wav。
 *
 * @param {string} wavPath
 * @param {object} opts
 *   moduleRoot  sherpa-onnx 安装目录（含 node_modules/sherpa-onnx-node）
 *   modelDir    SenseVoice 模型目录（含 model.int8.onnx + tokens.txt）
 *   threads     CPU 线程数，默认 4
 *   maxSeconds  最多转多少秒，默认 600
 *   chunkSeconds 切片长度，默认 30
 * @returns {Promise<{ok:true, text:string, chars:number, segments:Array<{start:number,end:number,text:string}>,
 *                    audioSeconds:number, chunks:number, tookMs:number, loadMs:number, modelDir:string}
 *                  | {ok:false, reason:'no-asr'|'no-model'|'bad-audio'|'error', error?:string}>}
 */
export async function transcribe(wavPath, opts = {}) {
  const started = Date.now();
  const file = String(wavPath || '');
  if (!file || !fs.existsSync(file)) return fail('bad-audio', '音频文件不存在');

  const modRes = loadModule(opts);
  if (!modRes.ok) return fail('no-asr', modRes.error);
  const picked = pickModelDir(opts);
  if (!picked.ok) return fail('no-model', picked.error);

  const threads = Math.max(1, Math.min(16, Math.floor(Number(opts.threads) || 4)));
  const maxSeconds = Math.max(1, Math.min(MAX_SECONDS_CAP, Math.floor(Number(opts.maxSeconds) || MAX_SECONDS_CAP)));
  const chunkSeconds = Math.max(5, Math.min(60, Math.floor(Number(opts.chunkSeconds) || CHUNK_SECONDS)));

  let recognizer;
  const loadStart = Date.now();
  try {
    recognizer = await getRecognizer(modRes.module, picked.dir, threads);
  } catch (error) {
    return fail('no-model', error);
  }
  const loadMs = Date.now() - loadStart;

  let wave;
  try {
    wave = modRes.module.readWave(file);
  } catch (error) {
    return fail('bad-audio', error);
  }
  const sampleRate = Number(wave?.sampleRate) || 0;
  const samples = wave?.samples;
  if (sampleRate !== SAMPLE_RATE || !samples || !samples.length) {
    return fail('bad-audio', `不是 16k 单声道 PCM（拿到 ${sampleRate || '?'}Hz）`);
  }

  const limit = Math.min(samples.length, maxSeconds * SAMPLE_RATE);
  const scope = samples.subarray(0, limit);
  const audioSeconds = +(scope.length / SAMPLE_RATE).toFixed(2);

  if (peakOf(scope) < SILENCE_PEAK) {
    // 全静音：照常返回 ok，但文本为空、segments 为空 —— 上层据此写 transcript: null。
    return {
      ok: true, text: '', chars: 0, segments: [], silent: true,
      audioSeconds, chunks: 0, tookMs: Date.now() - started, loadMs, modelDir: picked.dir
    };
  }

  const chunkSamples = chunkSeconds * SAMPLE_RATE;
  const segments = [];
  const texts = [];
  for (let off = 0; off < scope.length; off += chunkSamples) {
    const piece = scope.slice(off, Math.min(off + chunkSamples, scope.length));
    if (piece.length < SAMPLE_RATE * 0.2) break;   // 尾巴太短（<0.2s）不值得解
    let text = '';
    try {
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: piece });
      recognizer.decode(stream);
      text = String(recognizer.getResult(stream).text || '').trim();
    } catch (error) {
      return fail('error', error);
    }
    const start = +(off / SAMPLE_RATE).toFixed(2);
    const end = +((off + piece.length) / SAMPLE_RATE).toFixed(2);
    if (!text) continue;
    segments.push({ start, end, text });
    texts.push(text);
  }

  const text = texts.join('').trim();
  return {
    ok: true,
    text,
    chars: text.length,
    segments,
    silent: false,
    audioSeconds,
    chunks: segments.length,
    tookMs: Date.now() - started,
    loadMs,
    modelDir: picked.dir
  };
}

/** 给自检/日志用：当前插件与模型是否就位（不加载模型，纯路径判断）。 */
export function asrStatus(opts = {}) {
  const modRes = loadModule(opts);
  const picked = pickModelDir(opts);
  return {
    module: modRes.ok ? modRes.root : null,
    moduleError: modRes.ok ? null : modRes.error,
    modelDir: picked.ok ? picked.dir : null,
    modelError: picked.ok ? null : picked.error
  };
}

/** 测试/热装用：清掉缓存，下一次调用重新查找插件与模型。 */
export function resetAsr() {
  state.module = null;
  state.recognizers.clear();
}
