// 本地 GPT-SoVITS 语音合成：把一句话当场念成一条语音。
//
// 为什么放在这里而不是新增一个 MCP 工具：工具总数是硬约束。qq_send_voice 多收一个
// 可选 text 参数就够了 —— 传 text 现场合成，传 voice 发语音库里现成的音频，两者互斥。
//
// 两条不可让步的边界：
//   · 产物只落在**语音库目录之内**（<voice.dir>/_tts/）。发送链路的 resolveVoicePathForV2
//     只认库内文件，把 wav 放到库外等于绕开那条安全边界。
//   · 落盘先写 .part 再 rename。半截文件一旦被「1 小时内的缓存」命中，就会发出一条残缺语音。
//
// 2026-11-10 改「统一参考（uniref）」方案：
//   旧口径是「每档情绪一套参考音频 + 一套 prompt_text」。线上实测 firm 档被合成成了
//   另一个人（声纹余弦只有 0.70~0.73，其余三条互相 0.92~0.95）—— 换参考音频就是换人。
//   新口径：**各情绪档共用同一条参考音频 + 同一句 prompt_text + 同一个 seed**，
//   情绪只靠**语速（speed_factor）与句末停顿**拉开。这样同一个人在各档里都还是他自己。
//   代价是合成方式必须改：整段一次性 cut0 会把长文本合成得快一倍（实测 117 字只出 14.2s，
//   应 27.9s），所以改成**自己分句 → 逐句合成 → 拼接**（分句点见 PUNCT_TIER / SPLIT_MODE）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
// ffmpeg 的「定位」与「调用纪律」各复用一处实现，别在这里另写一份 spawn：
//   · resolveFfmpeg：config 的 ffmpegPath → 环境变量 FFMPEG_PATH → PATH 里的 ffmpeg；
//   · runFfmpeg：stdio:'ignore'（受限沙箱里 pipe 会 EPERM）+ 硬超时 + 不吃返回值。
import { resolveFfmpeg } from './voice-core.js';
import { runFfmpeg } from './media-normalize.js';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
/** qq-bridge 根目录（src/ 的上一级）：tts.refAudio 的相对路径按它解析。 */
export const BRIDGE_ROOT = path.resolve(SRC_DIR, '..');

const TTS_DEFAULTS = {
  enabled: false,
  url: 'http://127.0.0.1:9880',
  refAudio: 'voices/castorice-c1.wav',
  promptText: '',
  promptLang: 'zh',
  textLang: 'zh',
  speedFactor: 1.0,
  temperature: 1.0,
  // v5turbo 默认只采 4 步（GPT_SoVITS/TTS_infer_pack/TTS.py:1161），音质与节奏都不稳，
  // 桥以前从没传过。16 步是实测的平衡点。
  sampleSteps: 16,
  stableSeed: true,
  seed: -1,
  timeoutMs: 60000,
  maxChars: 200,
  // 停顿（秒）：句末标点后 / 句中标点后。缺省用 warm 档的值。
  pausePeriodSec: 0.45,
  pauseCommaSec: 0.18
};

/** 缓存窗口：1 小时内、体积正常的同名文件直接复用（不重新合成）。 */
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MIN_BYTES = 1024;

// ─────────────────────── 统一参考（uniref）方案的固定常量 ───────────────────────
//
// 为什么写死在这里而不是全塞进 config：这四个数是「拼接算法」的一部分，不是情绪档位的可调项。
// 情绪档位能调的只有 speed_factor 与两档停顿（那两个在 config 里，见 refAudioByEmotion）。
const SEED_STRATEGY_VERSION = 'uniref-v1'; // 播种口径版本号：进缓存键。改算法必须 +1，否则吃到旧缓存。
/**
 * 后处理（拼接/淡出/噪声门）口径版本号：**只进缓存键，不进种子**。
 *
 * 为什么和播种版本分开：后处理改动不影响模型的产物，改它不该重抽节奏 —— 一旦混进种子，
 * 同一段文本的前后两次对比就会因为「种子变了」而不可比（eval/para 已经踩过这个坑：
 * 对照文本少两个字符 → 内容哈希变 → 种子变 → 节奏重抽，结论全错）。
 * 但缓存必须失效：旧文件是按老后处理写盘的，留着等于新参数不生效。
 */
const DSP_VERSION = 'shortseg-v1';
const OUT_SAMPLE_RATE = 48000;            // 输出采样率（GPT-SoVITS 的原生输出就是 48k）
const TARGET_RMS_DB = -20;                // 每个小句的响度归一目标（RMS dB）
const XFADE_SEC = 0.015;                  // 下句**句头**淡入时长（15ms，字头压久了会糊，别动）
const EDGE_FADE_SEC = 0.012;              // 整段首尾的淡入淡出（12ms，别动）

/**
 * 语速后处理（atempo）的固定常量 —— 2026-11-11「慢而干净」方案。
 *
 * 背景（实测，别改回模型内置 speed_factor < 1）：同样的 warm 档，
 *   · 模型 speed_factor=0.90：0–150Hz 低频占比 1.56% → 1.87%，600–1k 8.90% → 7.82%，
 *     听感「喉音重、像画面噪点」—— 模型自己拉长音素，会把低频糊起来；
 *   · 模型固定 1.0 + 每句 atempo 0.93：0–150Hz 1.51%、600–1k 8.85%，语速 5.64 字/秒。
 * 所以模型永远按 1.0 生成，语速只由这里的 atempo 压出来（tempoFactor 在 config 的
 * refAudioByEmotion[档].tempoFactor，缺省 1.0 = 不处理）。
 *
 * 关键约束：atempo **必须打在「每句」上，不能打在 joinParts 之后的整段上** ——
 * 整段里有 gap 静音，stretch 会把停顿也一起拉长，语速就压不准了；逐句处理天然
 * 只动语音、不动 gap（gap 是 joinParts 现插的）。
 */
const TEMPO_TIMEOUT_MS = 15000;           // 单句 ffmpeg 硬超时：正常 0.16s，15s 只用来兜死锁
const TEMPO_MIN = 0.5;                    // atempo 单次允许范围（ffmpeg 文档：0.5~100）
const TEMPO_MAX = 2.0;                    // 生产只用到 0.89~0.93，上界收紧防手滑
/** 认为「等于 1.0」的容差：配置里写 1.0001 不该白起一次 ffmpeg。 */
const TEMPO_EPS = 1e-3;

/**
 * 上句**句尾**淡出时长（2026-11-11 修「部分句子最后的截断音」）。
 *
 * 原来的句尾淡出借用 XFADE_SEC（15ms）。实测（22-分级-speed090.wav，2ms 窗）：
 *   25.010 -20.6dB → 25.020 -22.8 → 25.028 -25.3 → 25.030 直接 -240（绝对零）
 * 但复查发现真正的问题不在「15ms 太陡」—— 那 15ms 里**一个非零样本都没有**：
 * 模型自己把句子收在一个 0.1226 幅值上，紧接着就是 120ms 的数字静音，
 * 15ms 淡出窗口整个落在纯零上，等于没做（同批 20 句里 7 句是这样）。
 * ⇒ 淡化窗口必须锚在「该句最后一个非零样本」上，而不是数组末尾（见 fadeTail）。
 * 35ms 是听感折中：0.12 的台阶摊到 35ms 才听成收尾，而不是「一刀切断」。
 * 可用 TTS_FADE_OUT_MS 覆盖（夹在 5~100ms，防止手滑把整句糊掉）。
 */
const FADE_OUT_SEC = Math.min(0.1, Math.max(0.005, pickNum(process.env.TTS_FADE_OUT_MS, 35) / 1000));

/**
 * 短片段保护（2026-11-11，用户耳朵定的）。
 *
 * 背景：模型直出的一句「走了——」只有 0.68 秒、峰值 0.372、RMS −23.7dB。过一遍
 * normalizeRms 到 −20dB 会把峰值硬推到 0.571，「两个字」被硬拉响，听感突兀；
 * 再叠一层 atempo 0.93，相位声码的窗口几乎覆盖整段 0.68 秒，2~3 个字的短语直接被糊掉。
 * 用户对四种处理（原样 / 只归一 / 只变速 / 归一+变速）的判断是 **原样最好** ——
 * 也就是说：对长句是「拉平」的两步，对短语是**伤害**。
 *
 * 规则：片段（trim 之后的实际语音）短于 SHORT_SEG_SEC 时
 *   · 跳过 normalizeRms（保留模型原始电平）
 *   · 跳过 applyTempo（不变速）
 *   · **仍然过 gateNoise**（修底噪，与响度无关）
 * 唯一例外是「录得太轻」：RMS 比目标低超过 SHORT_SEG_MAX_BOOST_DB 时只补到
 * 「目标 − SHORT_SEG_MAX_BOOST_DB」，最多提 6dB，避免整段里这句听不见。
 * 「走了」的 −23.7dB 只比目标低 3.7dB，**不会**触发这层兜底 ⇒ 完全原样。
 * 可用 TTS_SHORT_SEG_SEC 覆盖（夹在 0.1~30 秒，防止手滑把整段都算成短片段）。
 */
const SHORT_SEG_SEC = Math.min(30, Math.max(0.1, pickNum(process.env.TTS_SHORT_SEG_SEC, 1.0)));
/** 短片段兜底增益的上限（dB）：低于「目标 − 6dB」才补，且只补到「目标 − 6dB」。 */
const SHORT_SEG_MAX_BOOST_DB = 6;

/**
 * 极短小句固定种子（2026-11-11，用户耳朵定的）。
 *
 * 问题：整段文本共用一个内容哈希种子时，「走了——」这种 4 字小句会随所在散文落到
 * 不同 take 上 —— 同长度、同参数的两条（seed 73355358 与 11，都是 0.680s）波形
 * 完全不同，一条是陈述调、一条是疑问调。也就是说长短一样，语气是抽出来的。
 *
 * 处置：只对**极短小句**把该句种子固定成用户已验证的那条 take，其余句子完全保持
 * 整段哈希机制（长句的上下文内一致性还是要靠同一个种子）。
 * 判据用**字符数**（code point），不用合成后时长 —— 合成前拿不到时长。
 * 「走了——」= 4 字 ⇒ 触发；「把门关上了。」= 6 字 ⇒ 不触发。
 */
const SHORT_SEG_SEED = 73355358;
/** 小于这个字符数才算极短（按 code point 计，与切分口径一致）。 */
const SHORT_SEG_SEED_MAX_CHARS = 5;

/**
 * 静态噪声门（2026-11-11 修「−78dB 嘶声」）。
 *
 * 实测：22-分级-speed090.wav 在 2.01~2.50s（**句子内部**、长句中间的自然换气处）
 * 有一段 490ms 的 −78dB 低电平：−74.5 / −83.6 / −77.9 / −78.2dB。
 * trimSilence 只剪首尾，管不到句子中间，所以要在每句 trim+归一之后单独过一道门。
 *
 * 规则（宁可少压、不可错压）：
 *   · 逐帧 20ms 帧 / 10ms hop 算 RMS，只有「该帧 < NOISE_GATE_DB」**并且**
 *     「前后 50ms 内没有任何一帧超过 −55dB」的帧才压 —— 后者是防呆：
 *     字与字之间的轻声过渡可能就到 −65dB，只按能量一刀切会削出空洞、改变声纹。
 *   · 压不是硬切：每段被压区域内部做 ≥12ms 的线性斜坡（1→0→1），自己不许制造新台阶。
 *   · 有语音的帧一律不动。
 * 门限可用 TTS_NOISE_GATE_DB 覆盖。
 */
const NOISE_GATE_DB = Math.min(-30, Math.max(-120, pickNum(process.env.TTS_NOISE_GATE_DB, -68)));
/**
 * 「这里有语音」的统一判据（−55dBFS）。
 * 噪声门的保护窗、句尾淡出的「最后有声样本」定位**共用这一个数** —— 不写两套，
 * 否则两处判据会打架：门认为这是静音、淡出认为这是语音，接缝处又会长出一级台阶。
 */
const VOICE_THRESHOLD_DB = -55;
/** 保护门限：前后 50ms 内出现过 VOICE_THRESHOLD_DB 以上的电平，说明这一帧挨着语音，一律不动。 */
const GATE_PROTECT_DB = VOICE_THRESHOLD_DB;
/** 保护窗 = ±50ms（10ms hop ⇒ 5 帧）。 */
const GATE_HOLD_FRAMES = 5;
/** 压噪区内部的增益斜坡（≥10ms，取 12ms）。 */
const GATE_RAMP_SEC = 0.012;

/** 破折号 / 省略号停顿 = 句末停顿 × 这个倍数（留白/余韵比句号更长）。 */
const DASH_PAUSE_RATIO = 1.2;

/**
 * 标点 → 停顿强度（2026-11-11 改「三档」，修「该停的时候停不住」）。
 *
 *   强 strong：。？！          句末，一口气说完 ⇒ pause.period
 *   破折 dash：—— …… ...      留白 / 余韵 ⇒ pause.dash（= period × 1.2，见 DASH_PAUSE_RATIO）
 *   中 mid   ：；：— …         分句/转折，喘一口长气 ⇒ pause.middle
 *   弱 weak  ：，、            句内小顿 ⇒ pause.comma
 *
 * 为什么必须分档：旧口径只有「句末/句中」两档，破折号 `——`、省略号 `……`、冒号 `：`、
 * 分号 `；` 在默认 comma 档里要么不切（：……——）、要么被当成逗号（；），一长段散文里的
 * 顿挫点全部消失，模型只能一口气念过去 —— 用户原话「该有停顿节奏时反而停不住」。
 *
 * 2026-11-11 二次调整（用户原话「破折号省略号应该是最强那一档」）：`——` / `……` / `...`
 * 从 mid 提到**单独一档 dash**，与句末同级但倍数更大 —— 朗读里破折号/省略号是「沉默的
 * 修辞」，本来就该比句号停得久。单个 `—`（连接号）和单个 `…`（单个省略点）留在 mid：
 * 那是正常标点，不该被当成一次大停顿。`；` `：` 也继续留 mid。
 *
 * 多字符标点必须**整体识别**（`——` 是两个 U+2014、`……` 是两个 U+2026、`...` 是三个点）。
 * 逐字符扫会在中间切一刀，一句变两句、一个转折吃两个停顿，节奏立刻碎掉。
 * 注意 sanitizeSpeakableText 会**保留** `——` / `……` / `...` 不被压成单字符（见那边的注释），
 * 否则这张表里的多字符键永远命中不到，dash 档就是死代码。
 *
 * 标点保留在句尾（进模型的那一句要带着标点，否则模型听不出这是句末）。
 *
 * ── 切分粒度开关 ──
 * TTS_SPLIT_MODE 三值：
 *   · tiers（默认，新）：强 + 破折 + 中 三道切分点 + **长句二次切分**（见 splitLongSegments）
 *   · comma（旧默认，保留回退）：强 + 弱（`，` `；` 都算逗号档，不认 `：……——`）→ 切得最碎
 *   · period：只认强标点 → 切得最粗，长句会失控（见下）
 *
 * 为什么默认换成 tiers：单次请求固定开销约 1.1 秒（见 eval/para/probe-cost.mjs 的拟合
 * ms ≈ 1096 + 49.9 × 字数），总耗时几乎线性取决于句数，所以不能「一句一停」地乱切；
 * 但也不能像 period 那样只按句号切 —— 一段 60+ 字的整句塞进一次 cut0，模型不但不停，
 * 还会**念快一倍**（文件头 2026-11-10 实测：117 字只出 14.2s）。tiers 是两者的折中：
 * 转折点（中档）一定切，长句（>25 字）在逗号处补切，短句里的逗号留给模型自己换气。
 */
const SPLIT_MODE = (() => {
  const raw = String(process.env.TTS_SPLIT_MODE ?? '').trim().toLowerCase();
  if (raw === 'comma') return 'comma';
  if (raw === 'period') return 'period';
  return 'tiers';
})();

/** 标点强度表。键是「单个标点单元」（多字符标点算一个单元，见 MULTI_PUNCT）。 */
const PUNCT_TIER = new Map([
  ['。', 'strong'], ['？', 'strong'], ['！', 'strong'],
  ['——', 'dash'], ['……', 'dash'], ['...', 'dash'],
  ['；', 'mid'], ['：', 'mid'], ['—', 'mid'], ['…', 'mid'],
  ['，', 'weak'], ['、', 'weak']
]);

/** 多字符标点单元（长的放前面，扫描时优先匹配）。 */
const MULTI_PUNCT = ['……', '——', '...'];

/** 强度 → 送进拼接器的停顿档名（与 pause 表的键一一对应）。 */
const TIER_TO_PAUSE = { strong: 'period', dash: 'dash', mid: 'middle', weak: 'comma' };

/**
 * 每种模式「在哪些标点上断开」。
 *   · comma（旧口径，逐字兼容）：。？！，； 五种，`；` 归逗号档（当年就是这么归的）
 *   · period：只认 。？！
 *   · tiers：按强度 —— 强（句末）+ 中（；：——……），弱（，、）留给长句二次切分
 */
const SPLIT_UNITS = {
  comma: new Set(['。', '？', '！', '，', '；']),
  period: new Set(['。', '？', '！'])
};

/** 这个标点单元是不是切分点。tiers 走强度（弱档留给长句二次切分），另外两档走白名单。 */
function isSplitUnit(unit, tier) {
  if (SPLIT_MODE === 'tiers') return tier !== 'weak';
  return SPLIT_UNITS[SPLIT_MODE].has(unit);
}

/** 旧 comma 档把 `；` 归到 comma；tiers/period 按强度表走（dash 档 → pause.dash）。 */
function pauseNameOf(tier, unit) {
  if (SPLIT_MODE === 'comma' && unit === '；') return 'comma';
  return TIER_TO_PAUSE[tier];
}

/**
 * 长句上限（字数）。一次 cut0 请求塞超过这个数，模型就开始「念快」而不是「念停」。
 * 实测那段散文里 60 字的整句最快，25 字是「一句一口气」的经验上界。
 */
const MAX_SEG_CHARS = Math.max(8, Math.trunc(pickNum(process.env.TTS_MAX_SEG_CHARS, 25)) || 25);

/** 二次切分的最小片长：再短就切碎了（3~4 字一片会让整段的语气断成一节一节）。 */
const MIN_SEG_CHARS = 8;

/**
 * 情绪档位（11 档，与现行 TARS 适配器 voice-tts-tars.js 对齐）：
 * calm 平静 / firm 坚定 / warm 温柔 / low 低落 / ask 疑问 / state 委屈 / angry 生气 /
 * chide 质问 / happy 开心（[笑]前缀）/ surprise 惊喜 / sigh 叹气（[叹气]前缀）。
 * 「严肃」quality=fail，不暴露。GPT-SoVITS 的 /tts **没有情绪参数** —— 情绪完全由
 * 「参考音频 + prompt_text」决定，所以情绪 = 换一套参考音频；只认这 11 个键，其余一律当没配。
 * 不传 emotion 时由 detectEmotion 自动判定，自动只落平静/温柔/坚定/低落四档；
 * 要其余情绪必须显式传 emotion。
 */
export const EMOTIONS = ['calm', 'firm', 'warm', 'low', 'ask', 'state', 'angry', 'chide', 'happy', 'surprise', 'sigh'];
const EMOTION_SET = new Set(EMOTIONS);

function pickStr(v, fallback) {
  const s = String(v ?? '').trim();
  return s || fallback;
}

function pickNum(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 参考音频路径：相对路径按 rootDir 解析成绝对路径（GPT-SoVITS 只认绝对路径）。 */
function resolveRefAudio(refRaw, rootDir) {
  return path.isAbsolute(refRaw) ? path.normalize(refRaw) : path.resolve(rootDir, refRaw);
}

/**
 * 从整份 config 里读 TTS 配置（全字段兜底，缺项不抛）。
 *
 * refAudio 配的是相对 qq-bridge 根目录的路径，这里就解析成绝对路径 ——
 * 下游（GPT-SoVITS 的 ref_audio_path）只认绝对路径。
 *
 * refAudioByEmotion 是「按情绪的多套参考音频」，形如
 * `{ calm: { refAudio: 'voices/emotion/calm.wav', promptText: '…' } }`。
 * 这里做一次严格清洗：未知键 / 非对象 / refAudio 为空 一律静默丢弃 ——
 * 配置写错顶多少一套情绪，不该让整条语音链路崩掉。
 * promptText 不继承顶层 tts.promptText：它是对着另一条参考音频写的，串用会读错。
 *
 * 统一参考方案下各情绪档的 refAudio / promptText 指向同一条音频同一句 prompt，
 * 每档真正不同的只有 speedFactor 与 pause（两档停顿秒数）。
 */
export function resolveTtsConfig(cfg, { rootDir = BRIDGE_ROOT } = {}) {
  const t = cfg?.socialV2?.voice?.tts ?? {};
  const refRaw = pickStr(t.refAudio, TTS_DEFAULTS.refAudio);
  const speed = pickNum(t.speedFactor, TTS_DEFAULTS.speedFactor);
  const timeout = pickNum(t.timeoutMs, TTS_DEFAULTS.timeoutMs);
  // 顶层停顿：只给「没有情绪档位」的那条兜底路径用。
  const topPause = {
    period: Math.max(0, pickNum(t.pausePeriodSec, TTS_DEFAULTS.pausePeriodSec)),
    comma: Math.max(0, pickNum(t.pauseCommaSec, TTS_DEFAULTS.pauseCommaSec))
  };
  if (Number.isFinite(Number(t.pauseMiddleSec))) topPause.middle = Math.max(0, Number(t.pauseMiddleSec));
  // 破折号/省略号档：没配就由 synthesizeToFile 按 period × DASH_PAUSE_RATIO 补。
  if (Number.isFinite(Number(t.pauseDashSec))) topPause.dash = Math.max(0, Number(t.pauseDashSec));
  const refAudioByEmotion = {};
  const byEmotionRaw = t.refAudioByEmotion;
  if (byEmotionRaw && typeof byEmotionRaw === 'object' && !Array.isArray(byEmotionRaw)) {
    for (const key of EMOTIONS) {
      const item = byEmotionRaw[key];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const ref = pickStr(item.refAudio, '');
      if (!ref) continue;
      // 每套参考音频的语速差得远（实测 calm 慢 1.69 倍、firm 快到 0.88 倍），
      // 所以语速跟着情绪走：合法正数才收，否则留 null 由顶层 speedFactor 兜底。
      const emoSpeed = pickNum(item.speedFactor, null);
      // 语速后处理：给 ffmpeg atempo 的倍数（<1 变慢）。只有合法正数才收，缺省 null
      // （= 不处理，见 applyTempo）。它与 speedFactor 是两个阶段：
      // speedFactor 交给模型（<1 会让音质变脏），tempoFactor 交给 atempo（只动时长）。
      const emoTempo = pickNum(item.tempoFactor, null);
      // 停顿表也跟情绪走：句末/句中两档，缺项各自回落到顶层值。
      const emoPause = (item.pause && typeof item.pause === 'object' && !Array.isArray(item.pause)) ? item.pause : {};
      refAudioByEmotion[key] = {
        refAudio: resolveRefAudio(ref, rootDir),
        promptText: typeof item.promptText === 'string' ? item.promptText : '',
        speedFactor: emoSpeed !== null && emoSpeed > 0 ? emoSpeed : null,
        // null = 不启动 atempo（等价 1.0）。1.0 也存成 null，让下游的「是否处理」判据只有一条。
        tempoFactor: emoTempo !== null && emoTempo > 0 ? emoTempo : null,
        pause: {
          period: Math.max(0, pickNum(emoPause.period, topPause.period)),
          comma: Math.max(0, pickNum(emoPause.comma, topPause.comma)),
          // 中档可单独配；没配则留 undefined，由 synthesizeToFile 按 (period+comma)/2 补。
          ...(Number.isFinite(Number(emoPause.middle))
            ? { middle: Math.max(0, Number(emoPause.middle)) }
            : {}),
          // 破折号档同理：没配就按该档 period × 1.2 补。
          ...(Number.isFinite(Number(emoPause.dash))
            ? { dash: Math.max(0, Number(emoPause.dash)) }
            : {})
        }
      };
    }
  }
  return {
    enabled: t.enabled === true,
    url: pickStr(t.url, TTS_DEFAULTS.url).replace(/\/+$/, ''),
    refAudio: resolveRefAudio(refRaw, rootDir),
    refAudioByEmotion,
    promptText: typeof t.promptText === 'string' ? t.promptText : TTS_DEFAULTS.promptText,
    promptLang: pickStr(t.promptLang, TTS_DEFAULTS.promptLang),
    textLang: pickStr(t.textLang, TTS_DEFAULTS.textLang),
    speedFactor: speed > 0 ? speed : TTS_DEFAULTS.speedFactor,
    temperature: pickNum(t.temperature, TTS_DEFAULTS.temperature),
    sampleSteps: Math.max(1, Math.trunc(pickNum(t.sampleSteps, TTS_DEFAULTS.sampleSteps))),
    // 只有显式 false 才关：配置里漏写这个字段时应当保持「稳定播种」。
    stableSeed: t.stableSeed !== false,
    // -1 是 GPT-SoVITS 自己的「随机播种」哨兵值，显式给了别的值才当作固定种子。
    seed: Math.trunc(pickNum(t.seed, TTS_DEFAULTS.seed)),
    timeoutMs: timeout > 0 ? timeout : TTS_DEFAULTS.timeoutMs,
    maxChars: Math.max(1, Math.floor(pickNum(t.maxChars, TTS_DEFAULTS.maxChars))),
    // atempo 用的 ffmpeg 来自 config 的 socialV2.voice.ffmpegPath（**不是** tts 子节点）：
    // 它本来就是「语音库整体」的配置，桥里其它语音处理（inspectAudio / 音量）也读同一个键。
    // 这里只把它带进 tts 对象，免得 synthesizeToFile 再回头翻整份 cfg。
    ffmpegPath: typeof cfg?.socialV2?.voice?.ffmpegPath === 'string'
      ? cfg.socialV2.voice.ffmpegPath.trim()
      : '',
    pause: topPause
  };
}

/**
 * 把「给模型看的富文本」洗成「能念的人话」（纯函数，可单测）。
 *
 * 顺序是关键：先摘链接文字，再删裸 URL。反过来 `[点这里](https://x)` 会先被 URL 规则
 * 咬掉右半边，留下一段 `[点这里](` 被念出来。
 */
export function sanitizeSpeakableText(input) {
  let s = String(input ?? '');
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
  // <face:委屈> / <sticker:xx> / <at:123> 这类尖括号标记。
  // 只吃「拉丁字母开头」的标签，`<3` 和 `<某个中文>` 不会被误伤。
  s = s.replace(/<\/?[A-Za-z][A-Za-z0-9_-]*(?::[^>\n]*)?\s*\/?>/g, '');
  // emoji（含 ZWJ 连接符、变体选择符、肤色修饰符）
  s = s.replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u200D\uFE0F]/gu, '');
  // 连续标点压成一个：真的吗？？？ → 真的吗？
  // ⚠️ `—` / `…` / `.` **不在**这条规则里（2026-11-11）：它们是破折号 / 省略号的载体，
  //    压成单字符会把「多字符停顿符」降级成「单字符连接号」（PUNCT_TIER 里两者不同档），
  //    一段散文里唯一的留白就没了。更糟的是旧规则把「？——」整串当作连续标点吃掉，
  //    破折号直接消失（实测那段散文里 3 处破折号/省略号有 1 处被吞）。
  //    它们的重复改用下面三条单独规整成标准写法。
  s = s.replace(/[，。、；：！？~～·,;:!?]{2,}/gu, (m) => m[0]);
  // 破折号 / 省略号归一到标准写法（单个 `—` `…` 是连接号/单个省略点，保持单字符）
  s = s.replace(/—{2,}/gu, '——');
  s = s.replace(/…{2,}/gu, '……');
  s = s.replace(/\.{2,}/gu, '...');
  // 标记被删掉后留下的多个空格
  s = s.replace(/[ \t]{2,}/g, ' ');
  return s.trim();
}

/**
 * 按文字猜情绪档位（纯函数：无 IO / 无网络 / 无随机，可单测）。
 *
 * 注意：自动识别只在平静/温柔/坚定/低落四档（warm/firm/low/calm）里选；
 * ask/state/angry/chide/happy/surprise/sigh 这几档必须由调用方显式传 emotion。
 *
 * 优先级 warm → firm → low → 兜底 calm，顺序本身就是规则：
 *   1) warm 先判：「谢谢你，早点睡」同时带「谢谢」和短句感叹的可能，安慰语气永远优先，
 *      否则关心话会被当成命令念得生硬。
 *   2) firm 次判：命中命令词，或「短句 + ？/！收尾」。光有问号感叹号不算强硬 ——
 *      「真的吗？」是好奇，所以这条还要求句尾没有「吗/呢/吧/嘛/么…」这类疑问语气词。
 *   3) low 再判：泄气/放弃类词，语气再软也不能硬。
 *   4) 其余 calm。宁可 calm（= 默认参考音频）也不要乱切情绪。
 */
const WARM_WORDS = ['抱歉', '对不起', '辛苦', '谢谢', '早点睡', '早点休息', '别熬夜', '注意身体', '我在', '抱抱', '晚安', '乖', '别累着', '心疼'];
const FIRM_WORDS = ['必须', '立刻', '马上', '不许', '别废话', '听我说', '说清楚', '凭什么', '为什么不', '你根本', '少来', '你是不是', '你到底', '你干嘛', '怎么又', '又来了'];
const LOW_WORDS = ['算了', '没意思', '随便吧', '无所谓', '唉', '罢了', '累了', '不想说', '失望', '我没事', '好累', '太累', '很累', '累死', '累啊', '没劲', '烦死', '撑不住'];
// 「吗/呢/吧/嘛/么/呀/啊」收尾 = 问句/软请求，不是命令。
const SOFT_TAIL_RE = /[吗呢吧嘛么呀啊]$/u;

export function detectEmotion(text) {
  const s = String(text ?? '').trim();
  if (!s) return 'calm';
  if (WARM_WORDS.some((w) => s.includes(w))) return 'warm';
  // 关切守卫：「你怎么了」「你是不是不舒服」是**关心**，不是强硬。
  // 只认两种明确的关切句式，别泛化 —— 泛化会把真正的质问（「你是不是又弄乱了」）也放走。
  // 判 warm 而非 calm：关心话配温和参考更贴；词表 WARM_WORDS 本身不动。
  const CONCERN_RE = /(你)?怎么了[？?]?$|是不是(不舒服|生病|累|困|饿|冷|热|难受|不开心)|没事吧/u;
  if (CONCERN_RE.test(s)) return 'warm';
  if (FIRM_WORDS.some((w) => s.includes(w))) return 'firm';
  // 短句（≤12 字）+ 问叹收尾，才是强硬的短促口气。
  const body = s.replace(/[？?！!。.…~\s]+$/u, '');
  if (/[？?！!]$/u.test(s) && [...body].length <= 12 && !SOFT_TAIL_RE.test(body)) return 'firm';
  // 否定守卫：「没劲」的「没」是词内成分（正确表达），但「不累啊」「一点都没累着」是**否定**，
  // 念成低落就反了 —— 命中词前面紧邻「不/没/别」就跳过这次命中，继续找下一次。
  // 只跳过「紧邻」的那次命中，别把整句判死：`没劲` 自身以「没」开头，要能照常命中。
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

/**
 * 把字符串按「标点单元」拆成 token，每个 token 自带它**句尾标点**的强度。
 *
 * 多字符标点整体识别（`——` / `……` / `...`），且只在该模式认定的切分点上断开 ——
 * 不是切分点的标点原样留在当前 token 里，于是 token 拼接天然等于原文
 * （顺序与字面都不动）。
 *
 * @param {string} text
 * @param {(unit: string, tier: string) => boolean} shouldSplit
 * @param {{ tailTier?: boolean }} opts
 *   tailTier=true 时，最后那个「没有切分点收尾」的 token 按它**真实句尾标点**的强度算。
 *   长句二次切分必须开这个：整句以「。」收尾，但 `。` 不在二次切分的断点上，
 *   不开的话最后一片会被当成弱档，句号停顿 0.45s 会被降成逗号 0.18s。
 *   首轮切分不开（保持旧口径：结尾没有切分点就是短停顿）。
 * @returns {Array<{ text: string, tier: 'strong'|'mid'|'weak', unit?: string }>}
 */
function tokenizeByPunct(text, shouldSplit, { tailTier = false } = {}) {
  const chars = [...String(text ?? '')];
  const tokens = [];
  let buf = '';
  let lastTier = 'weak';
  const units = MULTI_PUNCT.map((u) => [...u]);
  for (let i = 0; i < chars.length;) {
    // 先试多字符标点（长的优先），吃掉整个单元再判强度。
    let unit = null;
    for (const u of units) {
      if (u.every((c, k) => chars[i + k] === c)) {
        unit = u;
        break;
      }
    }
    if (!unit) unit = [chars[i]];
    const head = unit.join('');
    buf += head;
    i += unit.length;
    const t = PUNCT_TIER.get(head);
    if (t) lastTier = t;
    if (t && shouldSplit(head, t)) {
      tokens.push({ text: buf, tier: t, unit: head });
      buf = '';
    }
  }
  // 没有切分点收尾的尾巴：默认按最弱的停顿算（与旧行为一致）；
  // 长句二次切分时改按它真实的句尾标点算，免得句号停顿被降级。
  if (buf) tokens.push({ text: buf, tier: tailTier ? lastTier : 'weak' });
  return tokens;
}

/**
 * 长句二次切分（tiers 模式专用）：把超长小句在逗号/顿号处补切开，**保序、不丢字**。
 *
 * 为什么需要：首轮只按强+中切，一段 60 字的整句会原样进一次 cut0 请求，模型就念快
 * （文件头 2026-11-10 实测）。用户那段散文里正好有这种整句。
 *
 * 规则：
 *   · 逐 token 贪心合并，尽量吃满 MAX_SEG_CHARS；合并后仍超限的单 token（整段没标点）
 *     按字数硬切（硬切出来的片给弱档停顿，等于一口气里换个气）。
 *   · 尾片不足 MIN_SEG_CHARS 时，从上一片**末尾搬一片**过来（只搬、不跨原小句），
 *     避免「13 字 + 3 字」这种一条长尾把人听断。搬运只改变归属，不改字面。
 *   · 片段拼回去必须逐字等于原句 —— 单测里断言（eval/para/test-split.mjs）。
 *
 * ⚠️ MIN 只在**这一段自己的二次切分内部**生效：首轮切出来的短句（「把门关上了。」6 字）
 * 是语义完整的句子，必须原样保留 —— 把两句强行拼回去会白丢一个句号停顿。
 *
 * @param {Array<{text: string, pause: string}>} segs
 * @param {number} max
 * @returns {Array<{text: string, pause: string}>}
 */
function splitLongSegments(segs, max = MAX_SEG_CHARS) {
  const out = [];
  const len = (s) => [...s].length;
  const sum = (list) => list.reduce((a, p) => a + len(p.text), 0);
  const speakable = (s) => /[\p{L}\p{N}]/u.test(s);
  // 二次切分只在「中/弱」两档断：强（。？！）与破折号（—— …… ...）在首轮已经断过，
  // 这里的 dash 不是漏了，是**故意**不断 —— 断在这里会把一次留白拆成两次。
  const innerSplit = (unit, tier) => tier === 'mid' || tier === 'weak';

  for (const seg of segs) {
    if (len(seg.text) <= max) {
      out.push(seg);
      continue;
    }
    // 断点按「中/弱」两档重切；末片的强度按它**真实句尾标点**算（这句以「。」收尾时
    // 「。」不在二次切分断点上，不开 tailTier 会把句号停顿降成逗号停顿）。
    const tokens = tokenizeByPunct(seg.text, innerSplit, { tailTier: true });
    // 单 token 仍然超限（整段无标点）：按字数硬切成 max 一片。
    const pieces = [];
    for (const tok of tokens) {
      if (len(tok.text) <= max) {
        pieces.push(tok);
        continue;
      }
      const cs = [...tok.text];
      for (let i = 0; i < cs.length; i += max) {
        const chunk = cs.slice(i, i + max).join('');
        // 硬切的片没有标点收尾，给弱档；最后一片继承原 token 的强度。
        const isLast = i + max >= cs.length;
        pieces.push({ text: chunk, tier: isLast ? tok.tier : 'weak' });
      }
    }
    // 贪心分组：每组尽量吃满 max，但绝不超。
    const groups = [];
    let cur = [];
    for (const p of pieces) {
      if (cur.length && sum(cur) + len(p.text) > max) {
        groups.push(cur);
        cur = [p];
      } else {
        cur.push(p);
      }
    }
    if (cur.length) groups.push(cur);
    // 尾片过短：从上一组末尾搬一片过来（上一组必须还剩 ≥1 片）。
    while (groups.length >= 2) {
      const last = groups[groups.length - 1];
      const prev = groups[groups.length - 2];
      if (sum(last) >= MIN_SEG_CHARS || prev.length <= 1) break;
      last.unshift(prev.pop());
    }
    for (const g of groups) {
      if (!g.length) continue;
      out.push({
        text: g.map((p) => p.text).join(''),
        // 停顿看这一组的**最后一片**（它带着本组的句尾标点）。
        pause: TIER_TO_PAUSE[g[g.length - 1].tier] ?? 'comma'
      });
    }
  }
  // 防御：合并/硬切之后可能留下「只有标点」的片（如「。」单独成片），并回上一片。
  const merged = [];
  for (const s of out) {
    if (!s.text) continue;
    if (merged.length && !speakable(s.text)) {
      merged[merged.length - 1].text += s.text;
      continue;
    }
    merged.push(s);
  }
  return merged;
}

/**
 * 切句（纯函数，可单测）：在句读处切开，**标点留在句尾**。
 *
 * 为什么必须自己切：GPT-SoVITS 的 text_split_method='cut0' 是「整段一次性合成」，
 * 对长文本会成比例地念快（实测 117 字只出 14.2s，应 27.9s）。自己切好再逐句合成、
 * 逐句拼接，节奏才由我们自己说了算（停顿表 + 语速）。
 *
 * 标点必须跟着句子进模型：模型靠句末标点判断该在哪里换气；把标点剥掉，
 * 合成出来会像一口气把整段念完。
 *
 * 只有标点、没有可念内容的小片段（「。。。」里的第二个句号、段首的「——」）并进相邻段：
 * 单独把「。」送进模型只会得到一段没意义的噪声。
 *
 * 切完还会对超长小句做二次切分（仅 tiers 模式），保证没有一句超过 MAX_SEG_CHARS。
 *
 * @returns {Array<{ text: string, pause: 'period'|'middle'|'comma' }>} pause = 这个标点该停多久
 */
export function splitSentences(text) {
  const out = [];
  let buf = '';
  let pendingLead = ''; // 段首只有标点：等下一句一起送，不单独成句
  const speakable = (s) => /[\p{L}\p{N}]/u.test(s);
  const flush = (tier, unit) => {
    const piece = buf.trim();
    buf = '';
    if (!piece) return;
    if (!speakable(piece)) {
      // 只有标点：并进上一段；段首的则挂给下一段。
      // 2026-11-11：并进去的时候，如果这个标点单元是破折号/省略号（如「黄昏呢？——黄昏…」里
      // 紧跟问号的那个 `——`），要把它上一段的停顿改成 dash 档 —— 否则这处留白会被前一句的
      // 句号档吞掉（0.45s），用户要的「最强那一档」就落空了。这正是当年「末片句号被降级
      // 成逗号」那个坑的同款，别再犯。
      if (out.length) {
        out[out.length - 1].text += piece;
        if (tier === 'dash') out[out.length - 1].pause = 'dash';
      } else {
        pendingLead += piece;
      }
      return;
    }
    out.push({ text: pendingLead + piece, pause: tier ? pauseNameOf(tier, unit ?? piece.slice(-1)) : 'comma' });
    pendingLead = '';
  };

  for (const tok of tokenizeByPunct(text, isSplitUnit)) {
    buf += tok.text;
    flush(tok.tier, tok.unit);
  }
  // 结尾没有标点的尾巴（用户手抖少打一个句号）也算一句，停顿按句中档（短）。
  flush(null);
  // 整段都没有可念的字：把攒下的标点原样交回去，交给上游判空。
  if (!out.length && pendingLead) out.push({ text: pendingLead, pause: 'comma' });

  // comma / period 是回退口径，切分点里没有破折号，保持原样返回。
  if (SPLIT_MODE !== 'tiers') return out;
  return moveDashPauseAfter(splitLongSegments(out));
}

/**
 * 把破折号/省略号的停顿从「它自己那一刀」挪到「它后面那一刀」。
 *
 * 为什么要单独挪（2026-11-11，用户要「破折号省略号是最强那一档」）：
 * joinParts 的停顿归属是「第 k 句**之前**那一刀，取**第 k 句自己**句尾标点的档位」
 * （旧口径，为了复现已验收的 10 号样本，一字不能改）。这条口径下，一个以 `——` 收尾的
 * 句子会把 dash 档花在自己**前面**那一刀上 —— 听感上就是「破折号前面忽然多停半秒，
 * 破折号后面还是 0.45」：等于没修，还多出一个错位的长停顿（实测在「月光的夜，」这个
 * 逗号后面凭空长出一段 0.54s）。
 * 所以这里做一次纯后处理（只动 dash 档，period/middle/comma 一个不碰）：
 *   · 若第 i 段以 —— / …… / ... 收尾 ⇒ 第 i+1 段那一刀升成 dash；
 *   · 并把第 i 段自己那一刀还原成「上一段的档位」（它本来就没资格拿 dash）。
 * 单个 `—` / `…` 不在规则里（那是连接号/单省略点，仍走 mid 档）。
 *
 * 若最后一段以破折号收尾，没有「后面那一刀」可给 —— 整段结尾本来就不需要额外停顿，忽略。
 *
 * @param {Array<{text: string, pause: string}>} segs
 * @returns {Array<{text: string, pause: string}>} 原地改并返回
 */
function moveDashPauseAfter(segs) {
  const DASH_TAIL_RE = /(——|……|\.\.\.)$/u;
  const owned = new Set(); // 已经因为上一段的破折号升成 dash 的下标，别被下一轮覆盖
  for (let i = 0; i < segs.length; i++) {
    if (!DASH_TAIL_RE.test(segs[i].text)) continue;
    if (!owned.has(i) && i > 0) segs[i].pause = segs[i - 1].pause;
    if (i + 1 < segs.length) {
      segs[i + 1].pause = 'dash';
      owned.add(i + 1);
    }
  }
  return segs;
}

/**
 * 读 wav 的播放时长（秒）。手写 RIFF 解析，不引入依赖、不调用 ffprobe。
 *
 * 只认标准 PCM/WAVE 布局：'fmt ' chunk 取 sampleRate / channels / bitsPerSample，
 * 'data' chunk 取 size，秒数 = dataSize / (sampleRate * channels * bitsPerSample/8)。
 * 任何一步解析不出来（不是 RIFF、缺 chunk、字段为 0）一律返回 null —— **绝不抛**：
 * 时长只是用来识别「塌缩」，解析失败不能反过来把一次正常的合成打挂。
 */
function wavDurationSec(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
    if (buf.subarray(0, 4).toString('latin1') !== 'RIFF') return null;
    if (buf.subarray(8, 12).toString('latin1') !== 'WAVE') return null;
    let sampleRate = 0;
    let channels = 0;
    let bits = 0;
    let dataSize = -1;
    let off = 12;
    // chunk 依次排布：4 字节 id + 4 字节小端 size + 数据（按偶数字节对齐）。
    while (off + 8 <= buf.length) {
      const id = buf.subarray(off, off + 4).toString('latin1');
      const size = buf.readUInt32LE(off + 4);
      const bodyOff = off + 8;
      if (id === 'fmt ' && bodyOff + 16 <= buf.length) {
        channels = buf.readUInt16LE(bodyOff + 2);
        sampleRate = buf.readUInt32LE(bodyOff + 4);
        bits = buf.readUInt16LE(bodyOff + 14);
      } else if (id === 'data') {
        // 声明 size 可能大于实际缓冲（截断的流），以真实可读字节为准。
        dataSize = Math.min(size, buf.length - bodyOff);
      }
      const next = bodyOff + size + (size % 2);
      if (next <= off) return null; // size 异常会导致原地打转，直接放弃。
      off = next;
      if (dataSize > 0 && sampleRate > 0 && channels > 0 && bits > 0) break;
    }
    if (dataSize <= 0 || sampleRate <= 0 || channels <= 0 || bits <= 0) return null;
    const byteRate = sampleRate * channels * (bits / 8);
    if (!(byteRate > 0)) return null;
    return dataSize / byteRate;
  } catch {
    return null;
  }
}

/**
 * 只读文件头算时长（64KB 足够容纳任何标准 wav 的 fmt/data chunk 头），用于缓存命中时的复核。
 *
 * 和 wavDurationSec 的关键区别：这里**只读了头**，缓冲长度天然比 data 段短，所以 dataSize
 * 必须用真实文件大小封顶，不能用 `buf.length - bodyOff` —— 否则每条正常音频都会被算成约 1 秒，
 * 缓存会被误判成「偏短」而全部失效。
 *
 * 读不出来返回 null —— 无法判定时长时不惩罚旧缓存，宁可放过也不误删正常结果。
 */
function wavFileDuration(file) {
  try {
    const fileSize = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    let head;
    try {
      const cap = Math.min(65536, fileSize);
      head = Buffer.alloc(cap);
      const n = fs.readSync(fd, head, 0, cap, 0);
      head = head.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
    if (head.length < 44) return null;
    if (head.subarray(0, 4).toString('latin1') !== 'RIFF') return null;
    if (head.subarray(8, 12).toString('latin1') !== 'WAVE') return null;
    let sampleRate = 0;
    let channels = 0;
    let bits = 0;
    let dataSize = -1;
    let off = 12;
    while (off + 8 <= head.length) {
      const id = head.subarray(off, off + 4).toString('latin1');
      const size = head.readUInt32LE(off + 4);
      const bodyOff = off + 8;
      if (id === 'fmt ' && bodyOff + 16 <= head.length) {
        channels = head.readUInt16LE(bodyOff + 2);
        sampleRate = head.readUInt32LE(bodyOff + 4);
        bits = head.readUInt16LE(bodyOff + 14);
      } else if (id === 'data') {
        dataSize = Math.min(size, fileSize - bodyOff);
        break;
      }
      const next = bodyOff + size + (size % 2);
      if (next <= off) return null;
      off = next;
    }
    if (dataSize <= 0 || sampleRate <= 0 || channels <= 0 || bits <= 0) return null;
    return dataSize / (sampleRate * channels * (bits / 8));
  } catch {
    return null;
  }
}

// ───────────────────────────── wav 读写（拼接用） ─────────────────────────────

/**
 * 解析 PCM16 wav → 单声道 Float32 采样 + 采样率。
 *
 * 只支持 16bit PCM（GPT-SoVITS 的 wav 输出就是它）。多声道取各声道均值。
 * 解析不出来**抛异常**：这一层的数据来自刚拿到的合成结果，坏了就是坏了，
 * 该让上层记失败并降级，而不是拿到一堆噪声当音频。
 */
function decodeWavMono(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) throw new Error('wav 太短');
  if (buf.subarray(0, 4).toString('latin1') !== 'RIFF' || buf.subarray(8, 12).toString('latin1') !== 'WAVE') {
    throw new Error('不是 RIFF/WAVE');
  }
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataOff = -1;
  let dataLen = 0;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.subarray(off, off + 4).toString('latin1');
    const size = buf.readUInt32LE(off + 4);
    const bodyOff = off + 8;
    if (id === 'fmt ' && bodyOff + 16 <= buf.length) {
      channels = buf.readUInt16LE(bodyOff + 2);
      sampleRate = buf.readUInt32LE(bodyOff + 4);
      bits = buf.readUInt16LE(bodyOff + 14);
    } else if (id === 'data') {
      dataOff = bodyOff;
      dataLen = Math.min(size, buf.length - bodyOff);
      break;
    }
    const next = bodyOff + size + (size % 2);
    if (next <= off) throw new Error('wav chunk 长度异常');
    off = next;
  }
  if (dataOff < 0 || !channels || !sampleRate || !bits) throw new Error('wav 缺 fmt/data');
  if (bits !== 16) throw new Error(`只支持 16bit PCM，收到 ${bits}bit`);
  const frames = Math.floor(dataLen / (2 * channels));
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += buf.readInt16LE(dataOff + (i * channels + c) * 2) / 32768;
    }
    out[i] = sum / channels;
  }
  return { samples: out, sampleRate };
}

/** 单声道 Float32 → 16bit PCM wav（标准 44 字节头）。 */
function encodeWavMono16(samples, sampleRate) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);              // PCM
  buf.writeUInt16LE(1, 22);              // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32);              // block align
  buf.writeUInt16LE(16, 34);             // bits
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i])) * 32767;
    buf.writeInt16LE(Math.round(v), 44 + i * 2);
  }
  return buf;
}

/** 线性插值重采样（只在模型采样率不是 48k 时才会用到）。 */
function resampleLinear(samples, from, to) {
  if (from === to || !samples.length) return samples;
  const ratio = to / from;
  const n = Math.max(1, Math.round(samples.length * ratio));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const src = i / ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const t = src - i0;
    out[i] = samples[i0] * (1 - t) + samples[i1] * t;
  }
  return out;
}

/** 20ms 帧 / 10ms hop 的 dB 序列（剪静音与量停顿占比共用同一把尺子）。 */
function frameDb(samples, sr) {
  const fl = Math.floor(sr * 0.02);
  const hop = Math.floor(sr * 0.01);
  const n = Math.floor((samples.length - fl) / hop);
  const db = new Float64Array(Math.max(0, n));
  for (let i = 0; i < n; i++) {
    let s = 0;
    const base = i * hop;
    for (let j = 0; j < fl; j++) s += samples[base + j] * samples[base + j];
    db[i] = 20 * Math.log10(Math.sqrt(s / fl + 1e-12));
  }
  return db;
}

/**
 * 剪掉小句首尾的静音（保留一点点余量，免得切掉字头字尾）。
 * 判据：帧能量高于「本句峰值 - 32dB」算有声。
 */
function trimSilence(samples, sr) {
  const fl = Math.floor(sr * 0.02);
  const hop = Math.floor(sr * 0.01);
  const db = frameDb(samples, sr);
  if (db.length < 4) return samples;
  let mx = -Infinity;
  for (let i = 0; i < db.length; i++) if (db[i] > mx) mx = db[i];
  const thr = mx - 32;
  let first = -1;
  let last = -1;
  let cnt = 0;
  for (let i = 0; i < db.length; i++) {
    if (db[i] > thr) {
      if (first < 0) first = i;
      last = i;
      cnt++;
    }
  }
  if (cnt < 4) return samples;
  const headKeep = Math.floor(sr * 0.08);
  const tailKeep = Math.floor(sr * 0.10);
  const s = Math.max(0, first * hop - headKeep);
  const e = Math.min(samples.length, (last + 1) * hop + fl + tailKeep);
  return samples.slice(s, e);
}

/** 响度归一到指定 RMS dB（逐句做：每句都归一，句与句之间才不会有音量落差）。 */
function normalizeRms(samples, targetDb) {
  if (!samples.length) return samples;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  const rms = Math.sqrt(sum / samples.length + 1e-12);
  const cur = 20 * Math.log10(rms + 1e-12);
  const gain = Math.pow(10, (targetDb - cur) / 20);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = samples[i] * gain;
  return out;
}

/** 整段（该句）RMS，单位 dBFS。短片段兜底增益用，不做帧切。 */
function rmsDbOf(samples) {
  if (!samples || !samples.length) return -Infinity;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return 20 * Math.log10(Math.sqrt(sum / samples.length + 1e-12) + 1e-12);
}

/** 按 dB 施加线性增益（不改长度，不做归一，只乘一个常数）。 */
function applyGain(samples, gainDb) {
  const g = Math.pow(10, gainDb / 20);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = samples[i] * g;
  return out;
}

/**
 * 逐句变速：把一句已经归一过响度的语音按 factor 拉伸/压缩时长（factor<1 = 变慢）。
 *
 * 为什么走 ffmpeg 的 atempo 而不是模型内置 speed_factor：见文件顶部 TEMPO_* 常量处的实测
 * （模型拉长音素会把 0–150Hz 抬到 1.87%、600–1k 掉到 7.82%，听感「喉音重」）。
 *
 * 调用纪律：
 *   · factor 不是有效正数、或与 1.0 的差 < TEMPO_EPS ⇒ **原样返回，连 ffmpeg 都不起**
 *     （firm 档就是这条路，零开销）；
 *   · 输入/输出都走**临时文件**（受限沙箱里 spawn+pipe 会 EPERM，见 runFfmpeg 注释），
 *     写完/读完一律 try/finally 删掉 —— 这是常驻服务，临时文件漏一次就会随着调用次数堆积；
 *   · 文件名带 pid + 12 位随机 hex：多请求并发时绝不撞车；
 *   · **任何失败都不抛**：ffmpeg 不存在 / 超时 / 非 0 / 输出为空或长度离谱 ⇒
 *     返回原 samples + 一条 warn。宁可这一句语速没变，也不能让整条语音发不出去。
 *
 * @param {Float32Array} samples     单声道样本（OUT_SAMPLE_RATE）
 * @param {number} factor            atempo 倍数（<1 变慢）
 * @param {object} opts
 *   ffmpegPath  可选，config 的 socialV2.voice.ffmpegPath；空则由 resolveFfmpeg 回落环境变量/PATH
 *   log         日志函数（只在失败时用，成功不打日志：20 句会刷屏）
 * @returns {{samples: Float32Array, applied: boolean, failed: boolean, error?: string}}
 */
async function applyTempo(samples, factor, { ffmpegPath = '', log = () => {} } = {}) {
  const original = { samples, applied: false, failed: false };
  if (!samples || !samples.length) return original;
  const f = Number(factor);
  if (!Number.isFinite(f) || f <= 0 || Math.abs(f - 1) < TEMPO_EPS) return original;

  const clamped = Math.min(TEMPO_MAX, Math.max(TEMPO_MIN, f));
  if (clamped !== f) {
    log(`[tts] ⚠️ tempoFactor=${f} 超出 atempo 允许区间 [${TEMPO_MIN}, ${TEMPO_MAX}]，按 ${clamped} 执行`);
  }

  const tmpDir = path.join(os.tmpdir(), 'qqb-tts-tempo');
  const stamp = `tts-tempo-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const inPath = path.join(tmpDir, `${stamp}-in.wav`);
  const outPath = path.join(tmpDir, `${stamp}-out.wav`);

  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(inPath, encodeWavMono16(samples, OUT_SAMPLE_RATE));
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', inPath,
      '-filter:a', `atempo=${clamped}`,
      '-ar', String(OUT_SAMPLE_RATE),
      '-ac', '1',
      '-c:a', 'pcm_s16le',
      outPath
    ];
    const run = await runFfmpeg(resolveFfmpeg({ ffmpegPath }), args, { timeoutMs: TEMPO_TIMEOUT_MS });
    if (!run.ok) {
      log(`[tts] ⚠️ atempo ${clamped} 失败（${run.error ?? '未知原因'}），该句保持原速`);
      return { ...original, failed: true, error: run.error };
    }
    const outBuf = fs.readFileSync(outPath);
    if (!outBuf || outBuf.length <= 44) {
      log(`[tts] ⚠️ atempo ${clamped} 输出为空（${outBuf?.length ?? 0} 字节），该句保持原速`);
      return { ...original, failed: true, error: '输出为空' };
    }
    let decoded;
    try {
      decoded = decodeWavMono(outBuf);
    } catch (error) {
      log(`[tts] ⚠️ atempo ${clamped} 输出解析失败（${error?.message ?? error}），该句保持原速`);
      return { ...original, failed: true, error: '输出解析失败' };
    }
    const got = decoded.samples;
    if (!got.length) {
      log(`[tts] ⚠️ atempo ${clamped} 输出 0 个样本，该句保持原速`);
      return { ...original, failed: true, error: '输出 0 样本' };
    }
    // 长度自检（宽区间，只抓「ffmpeg 给了半截/给了两倍」这类明显不对的产物）：
    // atempo 的理论输出长度 = 输入 / factor，实测偏差 < 1%。
    const expect = samples.length / clamped;
    if (got.length < expect * 0.5 || got.length > expect * 2) {
      log(`[tts] ⚠️ atempo ${clamped} 输出长度异常（${got.length} 样本，期望约 ${Math.round(expect)}），该句保持原速`);
      return { ...original, failed: true, error: '输出长度异常' };
    }
    // 采样率兜底：显式 -ar 48k 之后不应该发生，但真发生了就重采样，别把变速变成变调后的错速。
    const finalSamples = decoded.sampleRate === OUT_SAMPLE_RATE
      ? got
      : resampleLinear(got, decoded.sampleRate, OUT_SAMPLE_RATE);
    return { samples: finalSamples, applied: true, failed: false };
  } catch (error) {
    log(`[tts] ⚠️ atempo ${clamped} 异常（${error?.message ?? error}），该句保持原速`);
    return { ...original, failed: true, error: error?.message ?? String(error) };
  } finally {
    try { fs.unlinkSync(inPath); } catch {}
    try { fs.unlinkSync(outPath); } catch {}
  }
}

/**
 * 把 buf[0, len) 这一段的**尾巴**淡出到 0。
 *
 * 🔴 右端点必须锚在「该句最后一个有声样本」上，不能锚数组末尾（2026-11-11 实测，别改回去）：
 *   trimSilence 的 tailKeep=100ms 会把模型句末那段**绝对零**一起留下，所以数组末尾那 15ms
 *   一直是零 —— 旧实现把淡出打在零上，等于什么都没做（我在 20 个拼接点逐个打日志，
 *   `尾窗原 max` 20/20 都是 0.00000）。真正的「语音→绝对零」台阶在这段零**之前**：
 *   22-分级-speed090.wav 的 5.820s 末样本还有 0.0501（−26.0dB）、12.470s 有 0.0489（−26.2dB），
 *   下一个样本直接是 0 —— 这才是用户听到的「截断音」。
 *
 * 判据（与噪声门共用同一个 −55dB 阈值，见 VOICE_THRESHOLD_DB）：
 *   1) 从尾巴往前找「最后一个幅值超过 −55dBFS 的样本」= 最后有声样本；
 *   2) 从它往前取 n 个样本（35ms）线性淡出到 0，**淡出结束的那个样本恰好是 0**；
 *   3) 它之后到数组末尾（那 100ms 尾静音）直接置 0 —— 保证后面接 gap 静音时没有任何残留。
 *
 * ⚠️ 为什么不用「最后一个 −55dB 帧的结束位置」当右端点：帧窗口 20ms 会伸进后面的数字静音，
 *    帧末尾比真实台阶晚最多 20ms ⇒ 淡出有一截打在零上，最后一个有声样本只被衰减到约 0.57，
 *    实测会留下 0.028 的台阶（就是这次要修的东西）。所以帧只用来判「哪里有声音」，
 *    真正的右端点要在样本域上落到最后一个超阈值的样本。
 *
 * 极短句保护：淡出长度取 min(n, 最后有声样本位置)，不会越界到句首之前。
 * 全句都低于阈值（模型给了纯静音）时直接返回，不做无意义的事。
 *
 * @param {Float32Array} buf 会被**原地**改写
 * @param {number} len  只处理 [0, len)
 * @param {number} n    斜坡长度（样本数）
 */
function fadeTail(buf, len, n) {
  const amp = Math.pow(10, VOICE_THRESHOLD_DB / 20); // −55dBFS ≈ 0.00178
  let last = -1;
  for (let i = len - 1; i >= 0; i--) {
    const v = buf[i] < 0 ? -buf[i] : buf[i];
    if (v > amp) { last = i; break; }
  }
  if (last < 0) return;
  const end = last + 1;
  const fade = Math.min(n, end);
  const start = end - fade;
  for (let i = 0; i < fade; i++) {
    buf[start + i] *= fade > 1 ? 1 - i / (fade - 1) : 0;
  }
  // 最后有声样本之后一律置 0：那一段本来就是 trimSilence 留下的尾静音，
  // 但模型偶尔会在里面留 −60~−70dB 的残响，留着会让拼接点又出现一级小台阶。
  for (let i = end; i < len; i++) buf[i] = 0;
}

/**
 * 静态噪声门：把「句子内部」的 −7x dB 底噪压到绝对零，语音一个样本都不碰。
 *
 * 为什么需要（2026-11-11 实测）：22-分级-speed090.wav 在 2.01~2.50s 有 490ms 的
 * −74~−84dB 低电平（句子中间的自然换气处）。trimSilence 只剪首尾，管不到句内，
 * 这层嘶声在安静的环境里戴耳机能听见。
 *
 * 判据（保守到「宁可少压」）：
 *   1) 帧 RMS < NOISE_GATE_DB（缺省 −68dBFS）—— 高于这个电平的帧一律不动；
 *   2) **且**前后 GATE_HOLD_FRAMES（±50ms）内没有任何一帧超过 GATE_PROTECT_DB（−55dB）
 *      —— 挨着语音的轻声过渡（可能是 −65dB）属于字与字之间的气口，压掉会削出空洞。
 *   3) 压的方式：在被压区域内部做 GATE_RAMP_SEC（12ms）的线性斜坡 1→0→1，
 *      **不许自己制造新台阶**（硬切会把「嘶声」换成「咔哒」）。
 *
 * 只处理帧能量，不改任何有语音的样本 ⇒ 声纹不变。
 * 整段一个帧都没命中时直接返回原数组（不复制）。
 */
function gateNoise(samples, sr) {
  const n = samples.length;
  if (n < sr * 0.1) return samples; // 太短（<100ms）不做：没有「句子内部」可言
  const db = frameDb(samples, sr);
  const frames = db.length;
  if (frames < 6) return samples;
  const fl = Math.floor(sr * 0.02);
  const hop = Math.floor(sr * 0.01);
  // 先标出「可以压」的帧。
  const gate = new Uint8Array(frames);
  let hit = 0;
  for (let i = 0; i < frames; i++) {
    if (db[i] >= NOISE_GATE_DB) continue;              // 有能量：不动
    const lo = Math.max(0, i - GATE_HOLD_FRAMES);
    const hi = Math.min(frames, i + GATE_HOLD_FRAMES + 1);
    let nearVoice = false;
    for (let j = lo; j < hi; j++) {
      if (db[j] > GATE_PROTECT_DB) { nearVoice = true; break; }
    }
    if (!nearVoice) { gate[i] = 1; hit++; }
  }
  if (!hit) return samples;
  // 帧 → 样本掩码：取每帧的**后半段**（这半段一定同时被相邻帧覆盖，判据更严）。
  const mask = new Uint8Array(n);
  for (let i = 0; i < frames; i++) {
    if (!gate[i]) continue;
    const from = i * hop + (fl - hop);
    const to = Math.min(n, i * hop + fl);
    for (let j = from; j < to; j++) mask[j] = 1;
  }
  // 掩码 → 增益：被压区域内部做 12ms 斜坡，两端都回到 1。
  const gain = new Float32Array(n).fill(1);
  const ramp = Math.max(1, Math.floor(sr * GATE_RAMP_SEC));
  for (let i = 0; i < n;) {
    if (!mask[i]) { i += 1; continue; }
    let j = i;
    while (j < n && mask[j]) j += 1;
    const len = j - i;
    const r = Math.min(ramp, Math.floor(len / 2));
    if (r <= 0) { i = j; continue; } // 太短（<24ms）连斜坡都放不下：不压，别造台阶
    for (let k = 0; k < len; k++) {
      let g;
      if (k < r) g = 1 - (k + 1) / (r + 1);
      else if (k >= len - r) g = (k - (len - r) + 1) / (r + 1);
      else g = 0;
      gain[i + k] = g;
    }
    i = j;
  }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = gain[i] === 1 ? samples[i] : samples[i] * gain[i];
  return out;
}

/**
 * 拼接：句间淡出/淡入 + 按标点插停顿。
 *
 * 停顿归谁（**沿用 eval/uniref/join.mjs 的口径，一字不改**）：插入到第 k 句**之前**的那段停顿，
 * 长度取第 k 句**自己句尾标点**对应的档位 —— 句末标点（。？！）用 period 档，
 * 破折号/省略号（—— ……）用 dash 档，句中标点（，；）用 comma 档。
 * 这不是「语义上更自然」的那一种归法，但已验收的 10-统一参考-*.wav 就是这么拼出来的，
 * 生产桥必须复现同一份已验收产物，所以这里保留原口径，而不是改成按上一句归类。
 *
 * 🔴 2026-11-10 修「句末最后一个字的细微截断声」—— 这一段别改回去：
 *   旧实现是「15ms 重叠交叉淡化」：
 *     上句去掉尾 15ms → [上句尾15ms × 下句头15ms 的 50/50 线性混合] → gap 静音 → 下句去掉头 15ms
 *   实测（eval/joinfix/verify_join.*，同一批单句跑两遍拼接，逐样本比对）后果有三：
 *     1) **下句的起音被提前 15ms 塞到了 gap 之前**，也就是塞进上一句的尾巴里，
 *        然后被 gap 的静音**一刀切成 0**（一个样本内从 a[15ms] 掉到 0）；
 *     2) 上句尾 15ms 的系数按 (1-t) 从 1 降到 0，也就是同一处又被下句起音顶掉；
 *     3) 混合段末尾与 gap 之间、gap 与下句之间各有一个**硬台阶**。
 *     → 实测这就是「最后一个字被掐一下 / 极其细微的电平截断声」：
 *       旧版拼接点台阶实测 0.001~0.045（14 个点里最大 0.0448，warm 那批最大 0.0029），
 *       新版同一批音频的 14 个拼接点台阶**逐个实测为 0.000000**；两版差异只出现在
 *       每个拼接点 ±15ms 内，其余样本逐样本完全一致（差 = 0）。
 *   现在改成**不重叠**：上句尾淡出到 0 → 完整 gap 静音 → 下句头 15ms 从 0 淡入。
 *   代价：每个拼接点比旧实现长（旧实现把重叠的 15ms 吃掉了），整段多 (句数-1)×淡出时长。
 *
 * 🟡 2026-11-11 第二次修「部分句子最后的截断音」（用户复听反馈）：
 *   淡出时长 15ms → FADE_OUT_SEC（35ms），且右端点从「数组末尾」改成「最后一个非零样本」
 *   （见 fadeTail 的注释：那 15ms 本来就是纯零，改时长没用，改锚点才有用）。
 *   下句句头淡入仍然 15ms 不变；整段首尾 EDGE_FADE_SEC 12ms 不变；
 *   最后一句的尾巴也要淡（旧实现里它只有 12ms 的首尾淡化，而那 12ms 同样落在零上）。
 *
 * @param {Array<{samples: Float32Array, pauseSec: number}>} parts 每句的音频 + 它**自己**句尾标点对应的停顿时长
 */
function joinParts(parts, sr) {
  if (!parts.length) return new Float32Array(0);
  const nf = Math.max(1, Math.floor(sr * XFADE_SEC));        // 句头淡入 15ms
  const nfo = Math.max(1, Math.floor(sr * FADE_OUT_SEC));    // 句尾淡出 35ms
  let y = parts[0].samples;
  for (let k = 1; k < parts.length; k++) {
    const a = parts[k].samples;
    // 停顿长度必须落在 [0, +∞) 的整数上：NaN/undefined/负数一律当 0（否则 Float32Array 长度会变成 NaN）。
    const gapRaw = Math.floor(sr * parts[k].pauseSec);
    const gap = Number.isFinite(gapRaw) && gapRaw > 0 ? gapRaw : 0;
    // 长度算术：y 全长 + gap 静音 + a 全长。不重叠，所以下句一个样本都不会落进上一句的尾巴里。
    const out = new Float32Array(y.length + gap + a.length);
    out.set(y, 0);
    // 上句尾淡出到 0：右端点锚在这句最后一个非零样本（见 fadeTail）。
    // 淡化结束后接 gap 的静音，不会有台阶。
    fadeTail(out, y.length, nfo);
    // gap 段保持 0 —— 停顿就是静音。
    out.set(a, y.length + gap);
    // 下句头 nf 从 0 淡入：落在 trimSilence 留的头部静音里（留了 80ms），字头不会被压。
    const fadeIn = Math.min(nf, a.length);
    for (let i = 0; i < fadeIn; i++) {
      out[y.length + gap + i] *= fadeIn > 1 ? i / (fadeIn - 1) : 0;
    }
    y = out;
  }
  // 最后一句的尾巴：它没有「下一句拼接点」，必须单独淡一次，否则整段结尾就是一个硬切。
  fadeTail(y, y.length, nfo);
  // 整段首尾淡入淡出：掐掉拼接产生的爆音（咔哒声）。
  const f = Math.min(Math.floor(sr * EDGE_FADE_SEC), Math.floor(y.length / 2));
  for (let k = 0; k < f; k++) y[k] *= f > 1 ? k / (f - 1) : 0;
  for (let k = 0; k < f; k++) y[y.length - f + k] *= f > 1 ? 1 - k / (f - 1) : 0;
  return y;
}

/**
 * 合成一句话到 wav 文件。返回 { path, bytes, ms, cached, emotion, refAudio, durationSec, retries }。
 * cached=true 表示命中 1 小时内的缓存（ms=0，没有发起请求）。
 *
 * @param {object} opts
 *   text    要念的原文（会先过 sanitizeSpeakableText）
 *   tts     resolveTtsConfig() 的结果
 *   rootDir 解析 tts.refAudio 相对路径的根（默认 qq-bridge 根目录）
 *   outDir  输出目录（必须是语音库目录之内）
 *   emotion 可选情绪（EMOTIONS 11 档之一）；没配那一套参考音频时回落默认音色，emotion 记 '-'
 *   log     可选日志函数
 */
export async function synthesizeToFile({ text, tts, rootDir = BRIDGE_ROOT, outDir, emotion, log = () => {} } = {}) {
  if (!outDir) throw new Error('缺少输出目录 outDir');

  const config = tts ?? {};
  const maxChars = Math.max(1, Math.floor(pickNum(config.maxChars, TTS_DEFAULTS.maxChars)));
  const speedRaw = pickNum(config.speedFactor, TTS_DEFAULTS.speedFactor);
  const temperature = pickNum(config.temperature, TTS_DEFAULTS.temperature);
  const sampleSteps = Math.max(1, Math.trunc(pickNum(config.sampleSteps, TTS_DEFAULTS.sampleSteps)));

  // 情绪 → 参考音频 + prompt_text。任何一步不对（非法值、没配、配空）都静默回落默认音色：
  // 情绪是锦上添花，不能因为它把整次合成打挂。
  const requested = typeof emotion === 'string' ? emotion.trim() : '';
  const byEmotion = config.refAudioByEmotion && typeof config.refAudioByEmotion === 'object'
    ? config.refAudioByEmotion
    : {};
  const preset = EMOTION_SET.has(requested) && byEmotion[requested] && pickStr(byEmotion[requested].refAudio, '')
    ? byEmotion[requested]
    : null;
  // '-' 表示这次没用情绪参考音频（回落默认）。命中的情绪参与播种和缓存键。
  const usedEmotion = preset ? requested : '-';
  // 合法情绪档但未在 refAudioByEmotion 配参考：原本静默回落顶层默认参考，这里补一条可观测日志；
  // 只记观测，不换音色、不改回落目标。非法情绪不在此提示（本就走默认）。
  if (!preset && EMOTION_SET.has(requested)) {
    const fallbackRef = config.refAudio || TTS_DEFAULTS.refAudio;
    log(`[tts] 情绪档 ${requested} 未配置参考音频，回落默认参考 ${path.basename(fallbackRef)}`);
  }
  // 语速优先跟情绪走：统一参考方案下，各情绪档的语速是**唯一**的情绪变量之一，
  // 只用顶层一个值校不平。该情绪没配 speedFactor 才回落到顶层值。
  // 语义照 GPT-SoVITS：>1 加速、<1 减速。
  const emoSpeed = preset ? pickNum(preset.speedFactor, null) : null;
  const speedFactor = emoSpeed !== null && emoSpeed > 0
    ? emoSpeed
    : (speedRaw > 0 ? speedRaw : TTS_DEFAULTS.speedFactor);
  // 语速后处理（atempo）：只跟情绪档走，缺省 1.0（= 不处理）。
  // 与 speedFactor 是两个阶段：模型按 speedFactor 生成（calm/warm/low 现在是 1.0），
  // 再把每句按 tempoFactor 拉伸时长（0.93 / 0.89）。为什么要拆开见 TEMPO_* 常量注释。
  const emoTempo = preset ? pickNum(preset.tempoFactor, null) : null;
  const tempoFactor = emoTempo !== null && emoTempo > 0 ? emoTempo : 1.0;
  // ffmpeg 路径：resolveTtsConfig 从 socialV2.voice.ffmpegPath 带进来；
  // 这里是「调用方直接塞了个裸 tts 对象」的兜底（测试脚本/老调用点），再回落环境变量与 PATH。
  const ffmpegPath = pickStr(config.ffmpegPath, '');
  const refAudio = resolveRefAudio(
    pickStr(preset ? preset.refAudio : config.refAudio, TTS_DEFAULTS.refAudio),
    rootDir
  );
  // prompt_text 必须与参考音频逐字一致：用了情绪预设就整份换掉，不做字段级合并。
  const promptText = preset
    ? (typeof preset.promptText === 'string' ? preset.promptText : '')
    : (config.promptText ?? TTS_DEFAULTS.promptText);
  const promptLang = pickStr(config.promptLang, TTS_DEFAULTS.promptLang);
  // 停顿表：四档（句末 / 破折号 / 中档转折 / 句中），跟情绪走（config 里每档各写一份）。
  // middle 是 2026-11-11 新增的中档（；： 之后）：没配就取 period 与 comma 的中间值。
  // dash 同日新增（—— …… ... 之后）：没配就取该档 period × DASH_PAUSE_RATIO。
  const topPause = config.pause && typeof config.pause === 'object' ? config.pause : {};
  const midOf = (p, c) => (Math.max(0, pickNum(p, TTS_DEFAULTS.pausePeriodSec))
    + Math.max(0, pickNum(c, TTS_DEFAULTS.pauseCommaSec))) / 2;
  const basePause = {
    period: Math.max(0, pickNum(topPause.period, TTS_DEFAULTS.pausePeriodSec)),
    comma: Math.max(0, pickNum(topPause.comma, TTS_DEFAULTS.pauseCommaSec))
  };
  basePause.middle = Math.max(0, pickNum(topPause.middle, midOf(basePause.period, basePause.comma)));
  basePause.dash = Math.max(0, pickNum(topPause.dash, basePause.period * DASH_PAUSE_RATIO));
  const presetPause = preset && preset.pause && typeof preset.pause === 'object' ? preset.pause : {};
  const presetPeriod = pickNum(presetPause.period, basePause.period);
  const pause = {
    period: Math.max(0, presetPeriod),
    comma: Math.max(0, pickNum(presetPause.comma, basePause.comma)),
    middle: Math.max(0, pickNum(presetPause.middle, midOf(
      presetPeriod,
      pickNum(presetPause.comma, basePause.comma)
    ))),
    // 破折号档跟着**该档自己的** period 走（warm 0.45 → 0.54），没配才回落到顶层。
    dash: Math.max(0, pickNum(presetPause.dash, pickNum(topPause.dash, presetPeriod * DASH_PAUSE_RATIO)))
  };

  const sanitized = sanitizeSpeakableText(text);
  if (!sanitized) throw new Error('没有能念的字（清掉链接/emoji/标记之后是空的）');

  // 超长不报错：截断 + 省略号。模型写出长句很常见，让整次语音直接失败没有意义。
  const chars = [...sanitized];
  const spoken = chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : sanitized;

  // 种子：GPT-SoVITS 默认 seed=-1（每次随机播种），同一句 + 同一条参考两次合成节奏会摇
  // （实测同一句 3.76 秒 vs 5.76 秒），听感忽好忽坏。所以默认按内容哈希定种 ——
  // 文本/参考音频/温度任一变化都会换种子，完全相同的一组输入永远得到同一条音频。
  //
  // 🔴 这里刻意**不把情绪与语速算进种子**：统一参考方案下各情绪档共用同一条参考音频、
  // 同一句 prompt，若种子再按情绪分叉，同一个人会念出不同口音/音色 —— 正是要消灭的「换人」。
  // 情绪只许通过 speed_factor 与停顿影响节奏，不许影响音色。
  // 这行注释别删：删了就会退回到「随机播种」，缓存键相同但音频不同，等于每次都在抽卡。
  const explicitSeed = Math.trunc(pickNum(config.seed, TTS_DEFAULTS.seed));
  let seed = -1;
  if (explicitSeed !== -1) {
    seed = explicitSeed;
  } else if (config.stableSeed !== false) {
    const seedHex = crypto.createHash('sha1')
      .update(`${spoken}|${refAudio}|${temperature}|${SEED_STRATEGY_VERSION}`)
      .digest('hex')
      .slice(0, 8);
    // +1 把 [0, 2^31-2] 抬成 [1, 2^31-1]：正整数（不传 0）且不越 int32 上界。
    seed = (parseInt(seedHex, 16) % (2 ** 31 - 1)) + 1;
  }

  // 缓存键覆盖「要念的字 + 情绪 + 参考音色 + 语速 + 停顿表 + 切分粒度 + 采样步数 +
  // 参考文本(及其语言) + 温度 + 播种口径版本」：
  // 换参考音频、情绪、语速、停顿、温度、采样步数或参考文本都必须重新合成
  // —— 它们出来的音频不一样，不能共用缓存。
  // 切分粒度（SPLIT_MODE）也必须进键：comma / period / tiers 的断句点不同，同一条文本出来的
  // 音频长度不一样，共用缓存会把 period 的产物当成 comma 的产物发出去。
  // 长句上限（MAX_SEG_CHARS）同理：改一次上限就换一套断句点，必须重新合成。
  // sample_steps 同理：它直接决定声码器步数，降步数后吃到旧的高步数产物 = 白改了参数。
  // prompt_text / prompt_lang 是「参考音频那句话」，写错了模型会按错的文本对齐音色，
  // 换了它却命中旧缓存，等于改了参考却不生效。
  const pauseKey = `${pause.period}/${pause.dash}/${pause.middle}/${pause.comma}`;
  // tempoFactor 也必须进键：它改的是「同一份模型产物被拉伸多少」，改了它却不换缓存 = 白改。
  const digest = crypto.createHash('sha1')
    .update(`${spoken}\u0000${usedEmotion}\u0000${refAudio}\u0000${speedFactor}\u0000${tempoFactor}\u0000${pauseKey}\u0000${SPLIT_MODE}\u0000${MAX_SEG_CHARS}\u0000${sampleSteps}\u0000${promptText}\u0000${promptLang}\u0000${temperature}\u0000${seed}\u0000${SEED_STRATEGY_VERSION}\u0000${DSP_VERSION}`)
    .digest('hex');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `tts-${digest.slice(0, 16)}.wav`);

  // 期望时长下限：中文正常语速约 0.15~0.30 秒/字，10 字 ≈ 2.6 秒。0.09 秒/字是极宽松下限，
  // 只用来抓「10 个字却只有 0.48 秒」这类明显塌缩，宁可不抓也别误伤短句（再兜一个 0.7 秒地板）。
  // 算在缓存检查之前：缓存里同样可能是塌缩产物，命中时必须按同一套下限复核。
  const spokenChars = [...spoken].length;
  const minSec = Math.max(0.7, spokenChars * 0.09);

  try {
    const st = fs.statSync(outPath);
    if (st.isFile() && st.size > CACHE_MIN_BYTES && Date.now() - st.mtimeMs < CACHE_TTL_MS) {
      // 重试用尽仍偏短时会把短产物写盘（宁可发一条短的也不让整条失败），所以缓存里可能存着
      // 0.34 秒的塌缩结果。这里复核一次时长：偏短就当没缓存、重新走合成，否则坏的会被复用 1 小时。
      const cachedDur = wavFileDuration(outPath);
      if (cachedDur === null || cachedDur >= minSec) {
        log(`[tts] 命中缓存 ${path.basename(outPath)}（${st.size} 字节，emotion=${usedEmotion}）`);
        return { path: outPath, bytes: st.size, ms: 0, cached: true, emotion: usedEmotion, refAudio, durationSec: cachedDur, retries: 0 };
      }
      log(`[tts] 缓存时长偏短（${cachedDur.toFixed(2)}s < 期望 ${minSec.toFixed(2)}s），忽略缓存重新合成`);
    }
  } catch {}

  const started = Date.now();

  const baseBody = {
    text_lang: pickStr(config.textLang, TTS_DEFAULTS.textLang),
    ref_audio_path: refAudio,
    prompt_text: promptText,
    prompt_lang: promptLang,
    // cut0（不切分）是「这一小句原样交给模型」：句子已经由我们自己切好了，
    // 再让模型切一次会切出语速异常的产物（见文件头注释）。
    text_split_method: 'cut0',
    // 显式写死 1：默认值也是 1，但不想被模型侧的默认值变化牵连（批量并行会影响时长/顺序）。
    batch_size: 1,
    media_type: 'wav',
    streaming_mode: false,
    // v5turbo 不传就是 4 步，音质飘、节奏也不稳；显式传，别依赖服务端默认值。
    sample_steps: sampleSteps,
    speed_factor: speedFactor,
    temperature,
    // ⚠️ top_k 必须显式传 5：服务端默认是 15，实测专名/生词准确度从 0.44 掉到 0.93 的差别就在这。
    //    top_k=15 采样范围太宽，模型会拿音素相近的字凑数（「姬辰星将竭尽所能」→「基成星,倡竭所能」）。
    top_k: 5
  };

  // 单次请求：把种子塞进 body，负责网络与「返回的是不是 wav」的校验，返回 Buffer。
  const requestWav = async (bodyText, seedValue) => {
    const body = { ...baseBody, text: bodyText, seed: seedValue };
    let res;
    let buf;
    try {
      res = await fetch(`${pickStr(config.url, TTS_DEFAULTS.url).replace(/\/+$/, '')}/tts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(pickNum(config.timeoutMs, TTS_DEFAULTS.timeoutMs) > 0
          ? pickNum(config.timeoutMs, TTS_DEFAULTS.timeoutMs)
          : TTS_DEFAULTS.timeoutMs)
      });
      buf = Buffer.from(await res.arrayBuffer());
    } catch (error) {
      throw new Error(`连不上语音合成服务或超时：${error?.message ?? error}`);
    }
    if (res.status !== 200) {
      const detail = buf.toString('utf8').replace(/\s+/g, ' ').slice(0, 200);
      throw new Error(`语音合成服务返回 HTTP ${res.status}：${detail}`);
    }
    // 200 也不代表是音频：服务端报错时可能仍回 200 的 JSON/HTML。
    if (buf.length <= CACHE_MIN_BYTES || buf.subarray(0, 4).toString('latin1') !== 'RIFF') {
      throw new Error(`返回的不是 wav（${buf.length} 字节，开头「${buf.subarray(0, 4).toString('latin1')}」）`);
    }
    return buf;
  };

  /** 写盘：先 .part 再 rename。半截文件一旦被缓存命中就会发出一条残缺语音。 */
  const writeOut = (buf) => {
    const partPath = `${outPath}.part`;
    try {
      fs.writeFileSync(partPath, buf);
      fs.renameSync(partPath, outPath);
    } catch (error) {
      try { fs.unlinkSync(partPath); } catch {}
      throw new Error(`wav 写盘失败：${error?.message ?? error}`);
    }
  };

  // ── 降级路径：整段一次性 cut0 合成 ─────────────────────────────────────────
  // 整段一次性合成的长文本会念得快一倍（117 字只出 14.2s），只在「小句合成大面积失败」
  // 时用它兜底 —— 宁可节奏不对，也别让整条语音链崩掉。
  const synthesizeWholeText = async () => {
    let buf = null;
    let chosenDur = null;
    let best = null; // { buf, dur }：目前最长的一条
    let retries = 0;
    for (let attempt = 0; attempt <= 2; attempt++) {
      // attempt 0 用原种子；重试务必扰动 —— 不扰动就永远是同一个坏结果。
      const useSeed = attempt === 0
        ? seed
        : ((seed + attempt * 7919) % (2 ** 31 - 1)) + 1;
      const candidate = await requestWav(spoken, useSeed);
      const dur = wavDurationSec(candidate);
      if (!best || (dur !== null && (best.dur === null || dur > best.dur))) {
        best = { buf: candidate, dur };
      }
      if (dur === null || dur >= minSec) {
        buf = candidate;
        chosenDur = dur;
        break;
      }
      if (attempt < 2) {
        retries += 1;
        log(`[tts] 整段合成时长异常（${dur.toFixed(2)}s < 期望 ${minSec.toFixed(2)}s），用扰动种子重试第 ${retries} 次`);
      }
    }
    if (!buf) {
      buf = best.buf;
      chosenDur = best.dur;
    }
    // ── 兜底路径也要按该情绪档的 tempoFactor 压一次语速 ────────────────────
    // 不接这一段的话，一旦走兜底，calm/warm/low 会突然回到模型 1.0 的原速
    //（比正常路径快约 7%），日志里只体现「走了兜底」，听感会明显跳一下。
    //
    // ⚠️ 固有代价（承认它，别试图消除）：整段兜底是一块音频、颗粒度上做不到
    //「只动语音不动停顿」，所以 atempo 会把**句间停顿一起拉长/压缩**
    //（0.93 ⇒ 停顿也变长 7.5%）。兜底本来就是应急路径、罕见发生，这个代价可以接受；
    // **不要**在这里切 gap 再变速 —— 那样的精度不值得，还容易引入新 bug。
    //
    // 复用主路径的 applyTempo（同一套 15s 超时 / 失败降级 / 临时文件 try-finally 清理）：
    // 失败就是原速输出 + 一条 warn，绝不阻断语音发送。
    // tempoFactor=1.0（firm 档）时直接跳过：连解码/重编码都不做，产物与改动前逐字节一致。
    let outBuf = buf;
    let tempoText = '1（跳过）';
    let tempoAppliedFb = 0;
    let tempoFailedFb = 0;
    if (Math.abs(tempoFactor - 1) >= TEMPO_EPS) {
      let decoded = null;
      try {
        decoded = decodeWavMono(buf);
      } catch (error) {
        log(`[tts] ⚠️ 整段兜底 atempo 前置解码失败（${error?.message ?? error}），保持原速`);
      }
      if (decoded) {
        let samples = decoded.samples;
        if (decoded.sampleRate !== OUT_SAMPLE_RATE) {
          samples = resampleLinear(samples, decoded.sampleRate, OUT_SAMPLE_RATE);
        }
        // 注意这里**没有** trimSilence / normalizeRms / gateNoise：兜底路径历来不跑那三步，
        // 本次只补 atempo，不顺手改别的（响度/门限的既有差异留待单独评估）。
        const tempoResult = await applyTempo(samples, tempoFactor, { ffmpegPath, log });
        if (tempoResult.applied) {
          outBuf = encodeWavMono16(tempoResult.samples, OUT_SAMPLE_RATE);
          tempoAppliedFb = 1;
          tempoText = `${tempoFactor}（整段兜底生效）`;
        } else {
          tempoFailedFb = 1;
          tempoText = `${tempoFactor}（整段兜底降级原速）`;
        }
      } else {
        tempoFailedFb = 1;
        tempoText = `${tempoFactor}（整段兜底降级原速）`;
      }
    }
    writeOut(outBuf);
    // 时长按**实际写盘的那一份**算：atempo 生效后时长变了，沿用原文的 chosenDur 会报错。
    const finalDur = outBuf === buf ? chosenDur : (wavDurationSec(outBuf) ?? chosenDur);
    return { buf: outBuf, dur: finalDur, retries, tempoText, tempoApplied: tempoAppliedFb, tempoFailed: tempoFailedFb };
  };

  // ── 主路径：分句 → 逐句合成 → 拼接 ───────────────────────────────────────────
  const sentences = splitSentences(spoken);
  const parts = [];
  let failed = 0;
  let retries = 0;
  let collapsedAny = false;
  // atempo 统计（只用于收尾日志：成功不打逐句日志，20 句会刷屏）。
  let tempoApplied = 0;
  let tempoFailed = 0;
  // 触发「短片段跳过归一+变速」的句数（只进收尾日志）。
  let shortSkipped = 0;
  // 触发「极短句固定 seed」的句数（只进收尾日志）。
  let shortSeeded = 0;

  for (let i = 0; i < sentences.length; i++) {
    const seg = sentences[i];
    const segChars = [...seg.text].length;
    // 极短小句固定种子（见 SHORT_SEG_SEED 注释）。重试也以它做扰动基准，
    // 否则重试会把这一句又摇回随机 take。
    const seedForSeg = segChars < SHORT_SEG_SEED_MAX_CHARS ? SHORT_SEG_SEED : seed;
    if (seedForSeg !== seed) shortSeeded += 1;
    // 小句的塌缩下限：比整段宽松（一句本来就短），但仍要抓「10 个字只有 0.4 秒」。
    const segMin = Math.max(0.35, segChars * 0.09);
    let segBuf = null;
    let segDur = null;
    let best = null; // { buf, dur }：目前最长的一条
    let segErr = null;
    for (let attempt = 0; attempt <= 2; attempt++) {
      // attempt 0 用整段共享的种子（极短句已固定成 SHORT_SEG_SEED）；重试务必扰动 ——
      // 不扰动就永远是同一个坏结果，但扰动基准必须是这一句实际用的种子。
      const useSeed = attempt === 0
        ? seedForSeg
        : ((seedForSeg + attempt * 7919) % (2 ** 31 - 1)) + 1;
      let candidate;
      try {
        candidate = await requestWav(seg.text, useSeed);
      } catch (error) {
        segErr = error;
        if (attempt < 2) {
          retries += 1;
          log(`[tts] 第 ${i + 1}/${sentences.length} 小句合成失败（${error?.message ?? error}），重试第 ${retries} 次`);
        }
        continue;
      }
      const dur = wavDurationSec(candidate);
      // 记最长的一条（解析不出时长当 null，排在有数值的之后）。
      if (!best || (dur !== null && (best.dur === null || dur > best.dur))) {
        best = { buf: candidate, dur };
      }
      // 时长解析不出就无从判定塌缩，只能当成功；够长也算成功。
      if (dur === null || dur >= segMin) {
        segBuf = candidate;
        segDur = dur;
        break;
      }
      if (attempt < 2) {
        retries += 1;
        log(`[tts] 第 ${i + 1}/${sentences.length} 小句时长异常（${dur.toFixed(2)}s < 期望 ${segMin.toFixed(2)}s），用扰动种子重试第 ${retries} 次`);
      }
    }
    if (!segBuf) {
      // 重试用尽：只要拿到过一条 wav 就用它（哪怕偏短），否则这句算失败。
      if (best) {
        segBuf = best.buf;
        segDur = best.dur;
        collapsedAny = true;
      } else {
        failed += 1;
        log(`[tts] 第 ${i + 1}/${sentences.length} 小句彻底失败：${segErr?.message ?? segErr ?? '未知错误'}`);
        continue;
      }
    }
    let decoded;
    try {
      decoded = decodeWavMono(segBuf);
    } catch (error) {
      failed += 1;
      log(`[tts] 第 ${i + 1}/${sentences.length} 小句音频解析失败：${error?.message ?? error}`);
      continue;
    }
    let samples = decoded.samples;
    if (decoded.sampleRate !== OUT_SAMPLE_RATE) {
      samples = resampleLinear(samples, decoded.sampleRate, OUT_SAMPLE_RATE);
    }
    // 顺序不能改：先 trim（剪首尾）→ 再归一（响度）→ 最后过噪声门。
    // 噪声门放在归一之后，是因为它比的是**绝对 dBFS**（−68dB）；先压后归一，
    // 归一那一下会把压下去的电平又抬回来，等于白压。
    samples = trimSilence(samples, OUT_SAMPLE_RATE);
    // 短片段保护：先量「trim 之后的实际语音长度」，短于 SHORT_SEG_SEC 就跳过
    // normalizeRms 与 applyTempo，保持模型直出（原因见 SHORT_SEG_SEC 常量注释）。
    const segSec = samples.length / OUT_SAMPLE_RATE;
    const shortSeg = segSec < SHORT_SEG_SEC;
    if (shortSeg) {
      // 只兜「录得太轻」：低于目标 6dB 以上才补，且最多补到「目标 − 6dB」。
      // 「走了」的 −23.7dB 只比 −20dB 低 3.7dB，不触发 ⇒ 完全原样。
      const rmsDb = rmsDbOf(samples);
      if (rmsDb < TARGET_RMS_DB - SHORT_SEG_MAX_BOOST_DB) {
        samples = applyGain(samples, (TARGET_RMS_DB - SHORT_SEG_MAX_BOOST_DB) - rmsDb);
      }
      shortSkipped += 1;
    } else {
      samples = normalizeRms(samples, TARGET_RMS_DB);
    }
    samples = gateNoise(samples, OUT_SAMPLE_RATE);
    // 变速放在**每句**上、且在 joinParts 之前：此时数组里只有这一句的语音（首尾静音已被
    // trimSilence 剪过），atempo 只会拉长/压缩这段语音，不会碰到句间 gap（gap 是 joinParts
    // 现插的）。反过来先拼再变速会把停顿一起拉长，语速就压不准了。
    // tempoFactor=1.0（firm 档）时 applyTempo 直接返回原数组，不起 ffmpeg。
    // 短片段同样跳过：0.68s 上的相位声码窗口几乎覆盖整段，只会糊。
    if (!shortSeg && Math.abs(tempoFactor - 1) >= TEMPO_EPS) {

      const tempoResult = await applyTempo(samples, tempoFactor, { ffmpegPath, log });
      samples = tempoResult.samples;
      if (tempoResult.applied) tempoApplied += 1;
      else if (tempoResult.failed) tempoFailed += 1;
    }
    parts.push({ samples, pauseSec: pause[seg.pause] ?? pause.comma });
  }

  // 超过一半小句失败 ⇒ 拼接出来必然是残缺的，改走「整段一次性 cut0」兜底。
  if (failed > 0 && failed * 2 > sentences.length) {
    log(`[tts] ⚠️ ${failed}/${sentences.length} 小句合成失败（超过一半），放弃拼接，退回整段一次性合成`);
    const fb = await synthesizeWholeText();
    const ms = Date.now() - started;
    const durText = fb.dur === null ? '?' : fb.dur.toFixed(2);
    log(`[tts] 整段兜底合成 ${spokenChars} 字 → ${path.basename(outPath)}（${fb.buf.length} 字节，${ms}ms，emotion=${usedEmotion}，dur=${durText}s，tempo=${fb.tempoText}）`);
    return { path: outPath, bytes: fb.buf.length, ms, cached: false, emotion: usedEmotion, refAudio, durationSec: fb.dur, retries, tempoFactor, tempoApplied: fb.tempoApplied, tempoFailed: fb.tempoFailed };
  }

  if (failed > 0) {
    // 没到一半：拼出来会缺几句，缺就缺吧（总比整条失败强），但必须留日志让人看得见。
    log(`[tts] ⚠️ ${failed}/${sentences.length} 小句合成失败，已跳过这几句（成语音频不完整）`);
  }
  if (!parts.length) {
    // 一句都没成功：连兜底都试一次。
    log(`[tts] ⚠️ 所有小句都合成失败，退回整段一次性合成`);
    const fb = await synthesizeWholeText();
    const ms = Date.now() - started;
    const durText = fb.dur === null ? '?' : fb.dur.toFixed(2);
    log(`[tts] 整段兜底合成 ${spokenChars} 字 → ${path.basename(outPath)}（${fb.buf.length} 字节，${ms}ms，emotion=${usedEmotion}，dur=${durText}s，tempo=${fb.tempoText}）`);
    return { path: outPath, bytes: fb.buf.length, ms, cached: false, emotion: usedEmotion, refAudio, durationSec: fb.dur, retries, tempoFactor, tempoApplied: fb.tempoApplied, tempoFailed: fb.tempoFailed };
  }

  const merged = joinParts(parts, OUT_SAMPLE_RATE);
  const wavBuf = encodeWavMono16(merged, OUT_SAMPLE_RATE);
  writeOut(wavBuf);

  const durSec = merged.length / OUT_SAMPLE_RATE;
  const ms = Date.now() - started;
  if (collapsedAny) log('[tts] 警告：有小句时长偏短（重试用尽后采用了最长的一条）');
  const tempoText = Math.abs(tempoFactor - 1) >= TEMPO_EPS
    ? `${tempoFactor}（${tempoApplied} 句生效${tempoFailed > 0 ? `，${tempoFailed} 句降级原速` : ''}）`
    : '1（跳过）';
  log(`[tts] 合成 ${spokenChars} 字（${sentences.length} 小句，${parts.length} 句成功，mode=${SPLIT_MODE}，pause=${pause.period}/${pause.dash}/${pause.middle}/${pause.comma}，fadeOut=${Math.round(FADE_OUT_SEC * 1000)}ms，gate=${NOISE_GATE_DB}dB，tempo=${tempoText}，极短句固定seed=${shortSeeded}句，短片段跳过后处理=${shortSkipped}句）→ ${path.basename(outPath)}（${wavBuf.length} 字节，${ms}ms，emotion=${usedEmotion}，dur=${durSec.toFixed(2)}s，retries=${retries}）`);
  return { path: outPath, bytes: wavBuf.length, ms, cached: false, emotion: usedEmotion, refAudio, durationSec: durSec, retries, tempoFactor, tempoApplied, tempoFailed };
}
