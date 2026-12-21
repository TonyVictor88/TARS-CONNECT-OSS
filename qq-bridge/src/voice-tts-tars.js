// TARS 新 TTS 插件适配层（2026-11-16）。
//
// 两条实现路径，由 provider 开关选择：
//   · 'tars'  （缺省）：调本机 TARS 插件 http://127.0.0.1:3210 的 /api/tts/synth，
//              引擎是 Breeze r4-500（127.0.0.1:9881），产物 24kHz mono s16le 真 WAV。
//   · 'legacy'：旧 GPT-SoVITS 9880 实现（voice-tts.js，已归档兜底），仅回滚时切回。
//
// 下游契约保持与旧 synthesizeToFile 形近：返回 { path, bytes, ms, cached, emotion,
// refAudio, durationSec, retries, ... }；本模块不绕过发送侧任何闸门（解析/限流/审计/
// inspectAudio/回读 全部仍在 bridge.js 的 send-voice 链路里）。
//
// 🔴 引擎硬约束（Breeze r4-500，无 instruction 的模板无 negative prompt）：cfg_scale 只能 1.0；
//    带 instruction 的情绪（如 温柔/坚定/低落/委屈 等）由插件按 emotion_map.json 的 cfg_scale=4 驱动。
//    因此仅在显式配置 tts.cfgScale 时才传 cfgScale，不再硬写 1.0 压死所有情绪。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

/** 按情绪微调的轻度 DSP 语速系数（0.93–0.98），避免 Breeze 内部变速失真。 */
const EMOTION_ATEMPO = Object.freeze({
  low: 0.95,
  sigh: 0.95,
  state: 0.96,
  warm: 1.0,
  calm: 1.0,
  ask: 1.0,
  firm: 1.0,
  chide: 1.0,
  angry: 1.0,
  happy: 1.0,
  surprise: 1.0,
});
const DEFAULT_ATEMPO = 1.0;
const DSP_TIMEOUT_MS = 15000;

// ─────────────────────────── provider 开关 ───────────────────────────
// 配置键：socialV2.voice.tts.provider，取值 'tars' | 'legacy'；缺省 PROVIDER_DEFAULT。
// 代码顶部同名常量，便于一眼定位；改这里只改缺省，线上仍以 config.json 为准。
const PROVIDER_DEFAULT = 'tars';

const PLUGIN_ID = 'tts';
const TARS_ACTION = 'tts';
const DEFAULT_TARS_BASE = 'http://127.0.0.1:3210';
const DEFAULT_VOICE = 'cx427_main';
/** 插件侧 MAX_TEXT_CHARS（plugins/tts/index.ts:32），桥侧截断不能超过它。 */
const PLUGIN_MAX_TEXT_CHARS = 500;
const DEFAULT_TIMEOUT_MS = 360000;
/** 引擎硬约束：cfg_scale 固定 1.0（见文件头注释）。 */
const ENGINE_CFG_SCALE = 1.0;

/**
 * 模型侧情绪 key → 插件情绪表中文真名（真源 <AI_WORKSPACE>
 * 插件 byName 同时认中文名与别名；这里统一传中文真名，让 instruction 与
 * [笑]/[叹气] 前缀真正生效。「严肃」quality=fail，不对外暴露。
 */
const EMOTION_NAME = Object.freeze({
  calm: '平静',
  firm: '坚定',
  warm: '温柔',
  low: '低落',
  ask: '疑问',
  state: '委屈',
  angry: '生气',
  chide: '质问',
  happy: '开心',
  surprise: '惊喜',
  sigh: '叹气'
});

/** 与旧模块同名同序，bridge.js 的 EMOTIONS.includes 判定沿用；扩到插件真源的 11 档。 */
export const EMOTIONS = ['calm', 'firm', 'warm', 'low', 'ask', 'state', 'angry', 'chide', 'happy', 'surprise', 'sigh'];

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));

function pickNum(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clampSpeed(n) {
  if (!Number.isFinite(n)) return 1;
  if (n < 0.5) return 0.5;
  if (n > 2.0) return 2.0;
  return n;
}

const MAX_INSTRUCTION_CHARS = 40;

/** 单行清洗自定义语气提示词（<=40 字），空值返回空串。 */
export function sanitizeTtsInstruction(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/<\|[^|]{0,40}\|>|<<SYS>>|\[SYSTEM\]|【系统】/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const chars = [...cleaned];
  return chars.length <= MAX_INSTRUCTION_CHARS
    ? cleaned
    : chars.slice(0, MAX_INSTRUCTION_CHARS).join('').trim();
}

// ─────────────────────────── 文本清洗（纯函数，移植自旧 voice-tts.js） ───────────────────────────

// 舞台动作 / 表情特征词：括号或星号包裹的短动作独白（如 （轻笑）、*眨眼*）命中才剥离；
// 不含这些词的普通括号说明一律原样保留。大小写不敏感。
const STAGE_ACTION_KEYWORD_RE = /笑|叹气|叹了口气|耸肩|捂脸|点头|摇头|咳嗽|哭|怒|尴尬|眨眼|扶额|摊手|沉默|轻笑|哈欠|歪头|挑眉|脸红|sigh|laugh|smile|shrug|shake|nod|cry|blink/i;
// 显式表内颜文字；不收 555（中文语料里可能是数字，会误伤）。大小写不敏感。
const KAOMOJI_RE = />_<|T_T|QAQ|QwQ|owo|\^_\^|\^-\^|-_-|=_=|orz|OTZ/gi;

/**
 * 把「给模型看的富文本」洗成「能念的人话」。规则与旧实现一致，见旧模块注释。
 * opts.stripStageDirections 缺省 true；显式 false 时保留括号 / 星号包裹的舞台动作。
 */
export function sanitizeSpeakableText(input, opts = {}) {
  let s = String(input ?? '');
  const stripStageDirections = opts.stripStageDirections !== false;
  // 链接只留文字：[点这里](https://…) → 点这里
  s = s.replace(/\[([^\]\n]*)\]\([^()\n]*\)/g, '$1');
  // 裸 URL：念出来只会是一串字母
  s = s.replace(/https?:\/\/\S+/gi, '');
  // 行首标题 / 引用标记
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, '');
  s = s.replace(/^[ \t]{0,3}>[ \t]?/gm, '');
  // 行内代码与粗体
  s = s.replace(/`+/g, '');
  s = s.replace(/\*{2,}/g, '');
  // <face:委屈> / <sticker:xx> / <at:123> 这类尖括号标记（只吃拉丁字母开头的标签）。
  s = s.replace(/<\/?[A-Za-z][A-Za-z0-9_-]*(?::[^>\n]*)?\s*\/?>/g, '');
  // emoji（含 ZWJ 连接符、变体选择符、肤色修饰符）
  s = s.replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u200D\uFE0F]/gu, '');
  // 舞台动作剥离：中英文括号 / 星号包裹，且内容 ≤10 字并命中动作表情特征词；
  // 长括号说明或不含特征词的括号内容原样保留。stripStageDirections === false 时整段跳过。
  if (stripStageDirections) {
    s = s.replace(/[（(]([^（）()\n]{1,10})[）)]|\*([^*\n]{1,10})\*/g, (m, paren, star) => {
      const inner = paren !== undefined ? paren : star;
      if (inner !== undefined && [...inner].length <= 10 && STAGE_ACTION_KEYWORD_RE.test(inner)) {
        return '';
      }
      return m;
    });
  }
  // 颜文字剥离（显式表，大小写不敏感；不含 555）
  s = s.replace(KAOMOJI_RE, '');
  // 连续标点压成一个（— … . 不在此规则内，保留为停顿载体）。
  s = s.replace(/[，。、；：！？~～·,;:!?]{2,}/gu, (m) => m[0]);
  s = s.replace(/—{2,}/gu, '——');
  s = s.replace(/…{2,}/gu, '……');
  s = s.replace(/\.{2,}/gu, '...');
  s = s.replace(/[ \t]{2,}/g, ' ');
  return s.trim();
}

// ─────────────────────────── 情绪识别（纯函数，移植自旧 voice-tts.js） ───────────────────────────

const WARM_WORDS = ['抱歉', '对不起', '辛苦', '谢谢', '早点睡', '早点休息', '别熬夜', '注意身体', '我在', '抱抱', '晚安', '乖', '别累着', '心疼'];
const FIRM_WORDS = ['必须', '立刻', '马上', '不许', '别废话', '听我说', '说清楚', '凭什么', '为什么不', '你根本', '少来', '你是不是', '你到底', '你干嘛', '怎么又', '又来了'];
const LOW_WORDS = ['算了', '没意思', '随便吧', '无所谓', '唉', '罢了', '累了', '不想说', '失望', '我没事', '好累', '太累', '很累', '累死', '累啊', '没劲', '烦死', '撑不住'];
const SOFT_TAIL_RE = /[吗呢吧嘛么呀啊]$/u;

/** 按文字猜情绪档位（纯函数：无 IO / 无网络 / 无随机，可单测）。规则口径同旧模块。 */
export function detectEmotion(text) {
  const s = String(text ?? '').trim();
  if (!s) return 'calm';
  if (WARM_WORDS.some((w) => s.includes(w))) return 'warm';
  const CONCERN_RE = /(你)?怎么了[？?]?$|是不是(不舒服|生病|累|困|饿|冷|热|难受|不开心)|没事吧|(你|打字)累了|累了就|省得你/u;
  if (CONCERN_RE.test(s)) return 'warm';
  if (FIRM_WORDS.some((w) => s.includes(w))) return 'firm';
  const body = s.replace(/[？?！!。.…~\s]+$/u, '');
  if (/[？?！!]$/u.test(s) && [...body].length <= 12 && !SOFT_TAIL_RE.test(body)) return 'firm';
  const lowHit = LOW_WORDS.find((w) => {
    let from = 0;
    for (;;) {
      const at = s.indexOf(w, from);
      if (at < 0) return false;
      const prev = at > 0 ? s[at - 1] : '';
      const isNegated = (prev === '不' || prev === '没' || prev === '别') && !w.startsWith(prev);
      if (!isNegated) return true;
      from = at + 1;
    }
  });
  if (lowHit) return 'low';
  return 'calm';
}

// ─────────────────────────── 配置解析 ───────────────────────────

/**
 * 解析 socialV2.voice.tts 配置。返回字段同时供 tars 适配器与 bridge 闸门使用。
 * enabled 仍按旧口径：显式 true 才算开（bridge.js:19826 的 tts.enabled !== true 判定沿用）。
 */
export function resolveTtsConfig(cfg, { rootDir } = {}) {
  const t = cfg?.socialV2?.voice?.tts ?? {};
  const provider = String(t.provider || PROVIDER_DEFAULT).trim().toLowerCase();
  return {
    enabled: t.enabled === true,
    provider: provider === 'legacy' ? 'legacy' : 'tars',
    tarsBase: String(t.tarsUrl || DEFAULT_TARS_BASE).replace(/\/+$/, ''),
    defaultVoice: String(t.defaultVoice || DEFAULT_VOICE),
    speedFactor: clampSpeed(pickNum(t.speedFactor, 1)),
    timeoutMs: pickNum(t.timeoutMs, DEFAULT_TIMEOUT_MS),
    maxChars: Math.max(1, Math.floor(pickNum(t.maxChars, PLUGIN_MAX_TEXT_CHARS))),
    // 失败降级成文字外发：默认 false（只在 TARS 面板报告，不向 QQ 补发提示）；
    // 仅显式配置 true 时才走旧的文字降级路径。正常配置项，不是调试后门。
    degradeToText: t.degradeToText === true,
    ffmpegPath: String(t.ffmpegPath || cfg?.socialV2?.voice?.ffmpegPath || cfg?.ffmpegPath || '').trim(),
    // 旧 legacy 分支用得到的兜底字段（保持与旧 resolveTtsConfig 形近）。
    rootDir: rootDir || SRC_DIR
  };
}

function resolveEmotionAtempo(usedEmotion) {
  const tempo = EMOTION_ATEMPO[usedEmotion];
  return Number.isFinite(tempo) ? tempo : DEFAULT_ATEMPO;
}

function resolveFfmpegBin(config) {
  const candidates = [
    String(config?.ffmpegPath || '').trim(),
    path.resolve(config?.rootDir || SRC_DIR, '../../tools/ffmpeg/ffmpeg.exe'),
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return '';
}

/** 轻度 DSP 后处理（仅在 atempo != 1.0 时微调语速，不做 loudnorm 动态压缩以免发闷/切尾音）。 */
async function applyFfmpegDsp({ ffmpegBin, inPath, outPath, atempo, log }) {
  if (!ffmpegBin || Math.abs(atempo - 1.0) < 0.005) return false;
  const filter = `atempo=${atempo.toFixed(2)}`;
  try {
    await execFileAsync(
      ffmpegBin,
      [
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-i', inPath,
        '-af', filter,
        '-ar', '24000',
        '-ac', '1',
        '-c:a', 'pcm_s16le',
        outPath,
      ],
      { timeout: DSP_TIMEOUT_MS, windowsHide: true },
    );
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
      fs.rmSync(outPath, { force: true });
      log('[tts-tars] ffmpeg DSP 输出为空，降级使用原始 WAV');
      return false;
    }
    return true;
  } catch (err) {
    fs.rmSync(outPath, { force: true });
    log(`[tts-tars] ffmpeg DSP 失败（已优雅降级）：${err?.message ?? err}`);
    return false;
  }
}

// ─────────────────────────── TARS 适配器 ───────────────────────────

async function tarsFetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, text, json };
}

/** 取一次性写门 token。每次合成前现取：TTL 600s 且单次有效，不复用旧 token。 */
async function issueToken(base, timeoutMs, log) {
  const res = await tarsFetchJson(`${base}/api/tokens`, {
    method: 'POST',
    headers: { Origin: base },
    body: { pluginId: PLUGIN_ID, action: TARS_ACTION },
    timeoutMs
  });
  if (res.status >= 400 || !res.json?.ok || !res.json.token) {
    throw new Error(`写门取 token 失败 HTTP ${res.status}：${res.json?.error || res.text.slice(0, 120)}`);
  }
  log(`[tts-tars] 写门 token 已签发（family=${res.json.family || PLUGIN_ID}）`);
  return String(res.json.token);
}

/**
 * TARS 插件合成：取 token → /api/tts/synth → 把产物 wav 复制进语音库 _tts/。
 * 返回与旧 synthesizeToFile 形近的结果对象。
 */
async function tarsSynthesizeInner({ text, tts, outDir, emotion, instruction, log }) {
  if (!outDir) throw new Error('缺少输出目录 outDir');
  const config = tts ?? {};
  const base = String(config.tarsBase || DEFAULT_TARS_BASE).replace(/\/+$/, '');
  const timeoutMs = Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const maxChars = Math.min(
    PLUGIN_MAX_TEXT_CHARS,
    Math.max(1, Math.floor(pickNum(config.maxChars, PLUGIN_MAX_TEXT_CHARS)))
  );

  const sanitized = sanitizeSpeakableText(text);
  if (!sanitized) throw new Error('没有能念的字（清掉链接/emoji/标记之后是空的）');
  const chars = [...sanitized];
  const spoken = chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : sanitized;

  const requested = typeof emotion === 'string' ? emotion.trim().toLowerCase() : '';
  const emotionName = EMOTION_NAME[requested] || '';
  const usedEmotion = EMOTIONS.includes(requested) ? requested : '-';
  const fallbackVoice = config.defaultVoice || DEFAULT_VOICE;
  // Breeze 引擎固定 speed=1.0，语速微调统一交由后置 ffmpeg DSP atempo 完成。
  const speed = 1.0;
  const atempo = resolveEmotionAtempo(usedEmotion);
  const ffmpegBin = resolveFfmpegBin(config);

  const started = Date.now();
  // token 单飞：同一时刻只挂一支 outstanding，复用会被并发者消费掉。
  // 每次合成现取；遇 403 token_invalid 或 409 inflight 重取一支再重试一次，
  // 不算代码 bug，不二次重试。
  let token = await issueToken(base, timeoutMs, log);
  // voice 与 emotion 二选一（插件契约）：合法情绪传中文真名，插件内部取参考音、
  // instruction 与 [笑]/[叹气] 前缀；情绪非法 / 缺省时才回落默认音色。
  const cleanInstruction = sanitizeTtsInstruction(instruction);
  const explicitCfgScale = Number.isFinite(Number(config.cfgScale)) && Number(config.cfgScale) > 0
    ? Number(config.cfgScale)
    : undefined;
  const synthBody = emotionName
    ? {
        text: spoken,
        emotion: emotionName,
        speed,
        ...(cleanInstruction ? { instruction: cleanInstruction } : {}),
        ...(explicitCfgScale !== undefined ? { cfgScale: explicitCfgScale } : {}),
      }
    : {
        text: spoken,
        voice: fallbackVoice,
        speed,
        ...(cleanInstruction ? { instruction: cleanInstruction } : {}),
        ...(explicitCfgScale !== undefined ? { cfgScale: explicitCfgScale } : {}),
      };
  let synthRes;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    synthRes = await tarsFetchJson(`${base}/api/tts/synth`, {
      method: 'POST',
      headers: { Origin: base, 'x-tars-token': token },
      body: synthBody,
      timeoutMs
    });
    const code = String(synthRes.json?.reason || synthRes.json?.error || '');
    // token_invalid=403（缺失/过期/已消费/绑定不符）；inflight=409（同类写入进行中）。
    const retryable = (synthRes.status === 403 && code === 'token_invalid')
      || (synthRes.status === 409 && code === 'inflight');
    if (!retryable || attempt === 1) break;
    log(`[tts-tars] 合成被 403 挡下（${synthRes.json?.reason || synthRes.status}），重取 token 后重试一次`);
    token = await issueToken(base, timeoutMs, log);
  }

  if (synthRes.status >= 400 || !synthRes.json?.ok) {
    const detail = synthRes.json ? `${synthRes.json.error || ''} ${synthRes.json.detail || synthRes.json.reason || ''}`.trim() : synthRes.text.slice(0, 160);
    throw new Error(`TARS TTS 合成失败 HTTP ${synthRes.status}：${detail}`);
  }
  const meta = synthRes.json;
  const sourceFile = String(meta.file || '');
  if (!sourceFile || !fs.existsSync(sourceFile)) {
    throw new Error(`TARS TTS 产物不存在：${sourceFile || '(空 file 字段)'}`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  // 缓存 key 必须含情绪：不同情绪（不同 instruction / 前缀 / 参考音）不能命中同一段音频。
  const cfgTag = explicitCfgScale ?? 'auto';
  const dspTag = ffmpegBin ? `dsp-${atempo.toFixed(2)}-lufs16` : 'raw';
  const digest = crypto.createHash('sha1')
    .update(`${spoken}${emotionName || fallbackVoice}${usedEmotion}${cleanInstruction}${speed}${cfgTag}${dspTag}`)
    .digest('hex')
    .slice(0, 16);
  const outPath = path.join(outDir, `tts-${digest}.wav`);
  const rawPartPath = `${outPath}.raw.part`;
  const dspPartPath = `${outPath}.dsp.part`;

  // 落盘先写 .part 再 rename，避免半截文件被下游读到（旧实现同口径）。
  fs.copyFileSync(sourceFile, rawPartPath);
  const st = fs.statSync(rawPartPath);
  if (st.size === 0) {
    fs.rmSync(rawPartPath, { force: true });
    throw new Error('TARS TTS 产物为空（0 字节）');
  }

  let dspApplied = false;
  if (ffmpegBin) {
    dspApplied = await applyFfmpegDsp({
      ffmpegBin,
      inPath: rawPartPath,
      outPath: dspPartPath,
      atempo,
      log,
    });
  } else {
    log('[tts-tars] 未检测到 ffmpeg，跳过 DSP 后处理并降级使用原始 WAV');
  }

  if (dspApplied) {
    fs.rmSync(rawPartPath, { force: true });
    fs.renameSync(dspPartPath, outPath);
  } else {
    fs.renameSync(rawPartPath, outPath);
  }

  const bytes = fs.statSync(outPath).size;
  const rawDuration = Number.isFinite(Number(meta.durationSec)) ? Number(meta.durationSec) : null;
  const durationSec = rawDuration !== null && dspApplied
    ? Number((rawDuration / atempo).toFixed(3))
    : rawDuration;
  log(`[tts-tars] 合成完成 emotion=${usedEmotion}(${emotionName || '-'}) voice=${fallbackVoice} dsp=${dspApplied ? `atempo=${atempo.toFixed(2)},-16LUFS` : 'off'} ${bytes}B ${durationSec ?? '?'}s → ${path.basename(outPath)}`);

  return {
    path: outPath,
    bytes,
    ms: Date.now() - started,
    cached: false,
    emotion: usedEmotion,
    refAudio: emotionName || fallbackVoice,
    durationSec,
    dspApplied,
    atempo: dspApplied ? atempo : 1.0,
    retries: 0,
    engine: 'tars',
    voice: fallbackVoice
  };
}

/**
 * 外层包装：TARS 合成任何环节失败都先留一条明确日志，再把错误抛回 bridge 闸门链。
 * 桥进程本身不吞错、不崩；失败由调用方（模型）决定是否降级成文字回复。
 */
async function tarsSynthesize(params) {
  const log = params.log || (() => {});
  try {
    return await tarsSynthesizeInner(params);
  } catch (error) {
    log(`[tts-tars] 合成失败：${error?.message ?? error}`);
    throw error;
  }
}

// ─────────────────────────── legacy 回滚分支 ───────────────────────────

/**
 * 切回旧 GPT-SoVITS 9880 实现。旧模块归档在 _archive/retired-tts-20261116/，
 * src/voice-tts.js 是其在原位的兜底副本（前一轮实测：静态 import 一旦缺模块，桥起不来）。
 * 若原位副本也缺失，给出可读的回滚提示，不静默吞错。
 */
async function legacySynthesize(params) {
  let mod;
  try {
    mod = await import('./voice-tts.js');
  } catch (error) {
    throw new Error(`legacy TTS 模块不可用（${error?.message ?? error}）；回滚请从 _archive/retired-tts-20261116/voice-tts.js 还原到 src/`);
  }
  if (typeof mod.synthesizeToFile !== 'function') {
    throw new Error('legacy TTS 模块缺少 synthesizeToFile 导出');
  }
  return mod.synthesizeToFile(params);
}

/**
 * 统一入口：bridge.js 只认这一个签名。provider 由 tts.provider 决定，缺省 tars。
 */
export async function synthesizeToFile({ text, tts, rootDir = SRC_DIR, outDir, emotion, instruction, log = () => {} } = {}) {
  const provider = (tts?.provider || PROVIDER_DEFAULT).toLowerCase();
  if (provider === 'legacy') {
    return legacySynthesize({ text, tts, rootDir, outDir, emotion, log });
  }
  return tarsSynthesize({ text, tts, outDir, emotion, instruction, log });
}
