// 陪看（「让她看一眼我屏幕」）。
//
// 一条最小闭环：抓 N 帧主屏 → 把帧交给多模态模型 → 她说一句 → 由 bridge 发到主人私聊。
//
// 与 mcp-snowluma-safe.js 的「看屏」不是一件事：
//   · 那条是**她**在对话里主动看手机/看屏，受工具开关与看屏配额约束；
//   · 这条是**操作者**在控制台点一下按钮，让她看一眼操作者此刻的屏幕。所以端点只认
//     控制台令牌，带 `x-agent-token` 的调用一律拒绝（见 bridge.js 的 /api/see/look）。
//
// 关键约束（都是实测踩出来的，改之前先读）：
//   1. 桌面是多屏拼接（有黑块）⇒ 必须 crop 配置的区域（region/regions/crop），
//      否则抓到的画面里一半是黑块，模型只会说「看不清」。
//   2. 这是**推理模型**：max_tokens 给小了会把额度全烧在 thinking 上，HTTP 200 但正文为空。
//      实测 max_tokens=200 ⇒ 零文字；1200 ⇒ 正常。所以空正文一律判失败，绝不发出去。
//      🔴 唯一例外是连续陪看（watch）：模型**主动**回一个减号 = 有意的沉默（silent），
//      与「空正文」严格区分 —— 见 isSilentText。
//   3. 临时帧文件无论成功失败都要删干净（600 KB/次 × 常点 = 硬盘漏水）。
//      2026-11-03 起**另存一份留档**（state/see-shots），那是给人核验"她到底看了什么"用的；
//      "另存一份"不是"不清理"——临时目录照样删。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readDshCredential } from './web-search.js';
// 乱码判据与采集侧共用一份（见 subtitle-ocr.js 的 looksGarbled）：
// 台账里可能还留着**上一轮**按 GBK 写坏的旧行，提示词这一层必须再兜一次。
import { looksGarbled } from './subtitle-ocr.js';

// ffmpeg 位置：与 bridge 的 voice 一致，允许 config.socialV2.see.ffmpegPath 覆盖。
const DEFAULT_FFMPEG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'ffmpeg', 'ffmpeg.exe');
// ── W46：抓屏后端（WGC / gdigrab / CopyFromScreen）────────────────────────────
// 为什么要换：gdigrab 与 PrintWindow 都是 GDI，抓 Chrome 网页全屏的硬件合成画面
//   只能拿到黑帧（2026-11-23 实测）。Windows Graphics Capture（ffmpeg 8.1+ 的
//   `gfxcapture` 滤镜）走 DWM 合成，同一块屏能出真画面，且能按 hwnd / 进程名抓窗口。
// 解析顺序（resolveFfmpeg）：显式配置 > FFMPEG_PATH > winget 的 ffmpeg 9.x > 仓库自带 5.x。
//   自带那份是 2022-10 的 5.1，只有 ddagrab（实测只枚举 1 个输出、不稳），没有 gfxcapture。
const WINGET_LINKS_FFMPEG = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe');
const WINGET_PACKAGES_DIR = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
// gfxcapture 是 FFmpeg 8.1 引入的；更老的版本即使叫 9.0 也不会有（按 -filters 实测判断，不看版本号）。
const CAPTURE_MODES = Object.freeze(['auto', 'wgc', 'gdi']);
const CAPABILITY_CACHE_MS = 10 * 60 * 1000;   // 探测结果缓存 10 分钟：换 ffmpeg 后重启桥即可重探
const MONITOR_CACHE_MS = 60 * 1000;           // 显示器布局偶尔会变（拔插/改分辨率），1 分钟足够
const capabilityCache = new Map();           // ffmpegExe -> { at, caps }
let monitorCache = { at: 0, monitors: [] };
const DEFAULT_ENDPOINT = 'https://api.deepseek.com/anthropic/v1/messages';
const DEFAULT_MODEL = 'deepseek-flash';
const ANTHROPIC_VERSION = '2023-06-01';
const API_KEY_REF = 'DEEPSEEK_API_KEY';
// 缩到 1280 宽：单帧 ~195 KB，3 帧 ~600 KB；再大对「看出画面在变」没有增益，只是更慢更贵。
const FRAME_WIDTH = 1280;
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff]);
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_STDERR_CHARS = 300;

// ── 帧质量闸（黑帧 / 冻结帧） ───────────────────────────────────────────────
// 2026-11-07 现场：13:34:29 → 13:39:44 连续 21 跳、每跳 4 帧，md5 全部是
//   ec69e36e92a6f0a0b3ca5a0f1e312767（字节级完全相同），她那段时间的原话是
//   「我这边看不到画面了」「等于一帧正片都没看到」。
// 根因：PrintWindow 对 GPU 合成 / DXVA 视频 / 最小化窗口会**成功返回黑帧或上一帧**，
//   而旧代码唯一的校验是 JPEG 文件头 ⇒ 黑帧、旧帧照收。
// 判据（不引依赖）：把帧用 ffmpeg 下采样成 32×18 灰度，算平均亮度和方差 ——
//   近全黑 = 均值 < 8 且方差 < 4；冻结 = 与上一帧 md5 相同。
// 🔴 两个都必须**连续 2 跳**才触发回退：电影黑场、字幕前的暗场、真的静止画面
//   （文档/桌面）只记账不动手，否则会把她正在看的正片换掉。
const FRAME_PROBE_W = 32;
const FRAME_PROBE_H = 18;
// 静止度指纹（2026-11-07）：16×9 灰度缩略 = 144 字节。整帧 md5 挡不住局部扰动
//（终端在滚、任务栏时钟在走），缩略图把每个 160×160 的块平均掉，只剩"画面整体变没变"。
const TINY_W = 16;
const TINY_H = 9;
const BLACK_MEAN_MAX = 8;      // 亮度均值阈值（0~255）
const BLACK_VAR_MAX = 4;       // 方差阈值：画面里几乎没有比黑更亮的东西
const BAD_STREAK_MIN = 2;      // 连续 2 跳相同/全黑才回退
const BATCH_RETRY_MAX = 2;     // 一批里最多重抓 2 次，防止静止窗口每帧都多跑一次 ffmpeg

// ── 屏幕源（2026-11-06 多屏） ───────────────────────────────────────────────
// 为什么要它：桥跑在两处 —— 电脑（抓 Windows 桌面）和安卓盒子（它的「本机」是手机屏）。
// 一台机器只看得到自己跟前那块屏，所以「陪看」要能选「看哪块」：
//   · kind:'local' ⇒ 本机屏（电脑 = 桌面；盒子 = 手机屏，走 App 投屏服务，见 bridge.js）
//   · kind:'peer'  ⇒ 另一台桥的屏（url = 对端桥根地址，token = 对端 consoleToken）
// 🔴 默认只有一个 local，缺省时与改动前完全一致（老配置一个字都不用改）。
// 🔴 token 只在**发起请求时**用，任何出口（HTTP 响应/错误文案/日志）都不许回显 ——
//    见 publicSeeSourceView：它只挑 id/name/kind/urlSafe/alive 出去，token 与原始 url 永不出现。
const SOURCE_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const SOURCE_NAME_MAX = 24;
const PEER_SHOT_PATH = '/api/see/shot?source=local';
const PEER_TIMEOUT_MS = 3000;              // 对端不可达必须快速失败，别把陪看循环卡住
// 探测（只是「它还活着吗」）比取帧更该收手：3 秒封顶，调用方传更大的值也不放宽。
// 一台关机的备用机/平板不该把看屏页拖住，更不该拖住对话。
const PEER_PROBE_TIMEOUT_MS = 3000;
// 局域网对端条数上限：这是 config.json 里的一小段，不是设备发现缓存。
const PEER_MAX_COUNT = 12;
const PEER_MAX_BYTES = 8 * 1024 * 1024;    // 单帧上限：一张 1280 宽 JPEG 约 200 KB，8 MB 已是极宽容
// ── 影院源（W46）───────────────────────────────────────────────────────────
// kind:'cinema' = 「看本机上的一个视频文件」，不是屏幕。字段 { id, name, kind, file, subtitle? }。
// 🔴 只认本机路径：`http(s)://`、`file:` 一律拒；路径里出现 `..` 也拒 ——
//    这行字符串将来要交给播放器/ffmpeg 打开，不能让它变成读任意路径或拉远端的入口。
const CINEMA_MAX_COUNT = 8;
const CINEMA_PATH_MAX = 512;
const DEFAULT_SEE_SOURCES = Object.freeze([Object.freeze({ id: 'local', name: '本机', kind: 'local' })]);

/**
 * 校验影院源的 file / subtitle：只允许本地路径，禁 URL、禁 `..`、禁控制字符。
 * @returns {{ok:true, path:string} | {ok:false, error:string}}
 */
function normalizeCinemaPath(value) {
  const raw = String(value ?? '').replace(/[\r\n\t]/g, '').trim();
  if (!raw) return { ok: false, error: '空路径' };
  if (raw.length > CINEMA_PATH_MAX) return { ok: false, error: `路径太长（>${CINEMA_PATH_MAX}）` };
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-zA-Z]:[\\/]/.test(raw)) {
    return { ok: false, error: '只允许本地文件路径，不接受 http(s)/file 等 URL' };
  }
  // 按分隔符切段判断，避免把合法文件名里的「..」两个字误杀（如「..详细版..mkv」）
  if (raw.split(/[\\/]+/).some((seg) => seg === '..')) {
    return { ok: false, error: '路径里不允许 ..（不能上跳目录）' };
  }
  if (/[\u0000-\u001f]/.test(raw)) return { ok: false, error: '路径里有控制字符' };
  return { ok: true, path: raw };
}

// ── 抓屏区域（把写死的 crop 变成「预设 + 自定义」） ─────────────────────────
// 为什么要有预设：多屏拼接下换一块屏要手算 W:H:X:Y，手写一次错一次。
// 给名字之后，配 region:'<预设名>' 就行。
// 🔴 但不管名字叫什么，**最终进 ffmpeg 的一定是一段过了白名单正则的矩形串**：
//    它会被拼进 -vf 的 crop= 里，松掉正则就等于让配置里的一段文字变成别的滤镜（注入）。
const CROP_RE = /^\d{1,5}:\d{1,5}:\d{1,5}:\d{1,5}$/;
// 'full' 是内置区名（整屏＝全部显示器外接矩形）：它不是写死的矩形，而是哨兵，
// 交给 ffmpeg 之前必须经 computeSeeCaptureRect() 解析成真实矩形（见该处注释）。
export const REGION_NAMES = Object.freeze(['main', 'left', 'right', 'custom', 'full']);
// 内置默认矩形（gdigrab crop 口径 W:H:X:Y，X/Y 是图内坐标；权威口径同
// config.json 的 socialV2.see.regions）。名字只是标识符，这里只记录名字 → 矩形的
// 对应关系，不推断它对应哪块物理屏（多屏布局各机不同，见 describeSeeCrop 的说明）。
const DEFAULT_REGION_CROPS = Object.freeze({
  main: '2560:1440:2560:0',
  left: '2560:1440:0:0',
  bottom: '1920:1080:2560:1440',
});

// ── 按窗口抓取（PrintWindow） ───────────────────────────────────────────────
// 窗口标题会被写进 PowerShell 的环境变量（不是拼进脚本），见 WINDOW_PS_SCRIPT 上方的说明。
const WINDOW_TITLE_MAX = 200;          // 标题只是用来 FindWindow 的，超长一律截断
const WINDOW_PS_TIMEOUT_MS = 15000;    // 编译 C# + 截图，实测 0.5~0.7 s；15 s 是「卡死也要收手」的上限

// ── 留档（她到底看了什么） ───────────────────────────────────────────────
// 目录名就是时间戳（yyyyMMdd-HHmmss），端点只认这个形状 —— 见 SHOT_DIR_RE。
// 这不只是整齐：bridge 的 /api/see/shot 会把 dir 拼进路径，形状即白名单，是防穿越的第一道闸。
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS_DIR_NAME = 'see-shots';
const KEEP_SHOTS_MAX = 30;                 // 老的数量闸（pruneSeeShots 保留兼容）；新链路走 TTL+200
const SHOT_DIR_RE = /^\d{8}-\d{6}$/;
const SHOT_FRAME_RE = /^[1-6]$/;           // frames 上限就是 6，端点跟着收紧
// 临时留档目录的滚动清理：超过 2h 或排序后超出 200 个才删；只认 SHOT_DIR_RE 形状的目录。
const SEE_SHOT_TTL_MS = 2 * 3600 * 1000;
const SEE_SHOT_KEEP = 200;
// 目标枚举里窗口列表的缓存防抖：面板「刷新窗口列表」之前 3s 内复用，避免每次调用都重跑 PowerShell。
const WINDOW_TARGET_CACHE_MS = 3000;
let windowTargetCache = { at: 0, windows: [] };

export const DEFAULT_SEE_CONFIG = Object.freeze({
  enabled: false,
  // 屏幕源：不配 = 只有本机（= 改动前的行为）。见文件里「屏幕源」那段。
  sources: DEFAULT_SEE_SOURCES,
  // 实际要用的矩形。region 会把 crop 覆盖成对应的预设值（见 normalizeSeeConfig）——
  // 所以下游（抓帧、留档 meta、返回给控制台的字段）只需要认 crop 一个字段。
  crop: DEFAULT_REGION_CROPS.main,
  // 区域预设：main 必须存在，否则「region=main 但不配 regions」就不是老行为了。
  // 其余名字留给 config.json 按各机实际布局填（不自动探测：多屏拼接的枚举在本机不可靠）。
  // 缺省区域 = 'full'（整屏，全部显示器外接矩形）；'full' 是内置哨兵区名，
  // 不要求 config.json 的 socialV2.see.regions 里有键（见 resolveRegionCrop / computeSeeCaptureRect）。
  region: 'full',
  regions: DEFAULT_REGION_CROPS,
  // 按窗口抓：enabled 时优先抓这个窗口，抓不到自动退回整屏 crop（绝不因此让一次陪看失败）。
  // autoEgo：不写死标题，运行时去窗口列表里找 ego 浏览器的主窗口，用它当前标题（= 当前 task space 名）来抓。
  // autoForeground：跟当前前台窗口走（主人切到哪个窗口就抓哪个）。与 autoEgo 同时开时，前台优先。
  window: Object.freeze({ enabled: false, title: '', hwnd: 0, usePrintWindow: true, autoEgo: false, autoForeground: false }),
  // 拼图模式（grid:true）下帧数决定每格分辨率：1280 宽 ÷2 列。2026-11-07 15:59 主人反馈
  // 「没理解台词和剧情」——4 帧 2×2 时每格 640×360，底部台词小字全糊（实测她只认得出
  // 「移山计划」这种画面中央大字）。降到 2 帧：横排 1×2，每格 1280×720 全分辨率，台词可读。
  // 2 帧仍够 dupPrev/黑帧/冻帧质量闸用。
  frames: 2,
  maxTokens: 3000,
  // 0 = 不传 thinking 字段（退回默认长思考，约 9s）。实测 1024 ⇒ 4s，质量不变。
  thinkingBudget: 0,
  // 帧间隔（毫秒）。0 = 连拍（三张几乎一样，她只能说"没变化"）。实测 1200~1500 才有意义。
  frameGapMs: 1200,
  // 拼图（照 bili-vision 的 gridSize / video-understanding 带时间戳关键帧的思路）：
  // N 帧拼成一张带时间标签的图一次送模型；token 接近送一张，但能一次比较多个时刻。
  // false = 逐帧送（老行为）。拼图失败自动退回逐帧，不报错。
  grid: true,
  timeoutMs: 30000,
  ffmpegPath: '',
  // 留档默认开：用户的原话是"我不知道她看的是什么画面"，所以默认就要能看见。
  keepShots: true,
  // 空 = <项目根>/state/see-shots（不放进 archives/，别污染存档）。
  shotsDir: '',
  // ── 本地模型通道（2026-11-07）───────────────────────────────────────────
  // 陪看原本**硬编码**直连 api.deepseek.com/anthropic（见 DEFAULT_ENDPOINT）——
  // DSH 怎么切本地都影响不到它，云端一抽风（500/503）陪看整轮就停。
  // 配上 localBaseUrl 后两条「看一眼」通道全部改走 OpenAI 兼容端点（LMC 网关）：
  //   "see": { "localBaseUrl": "http://127.0.0.1:8080", "localModel": "LMC CHAT" }
  // 空 = 维持云端（老行为，盒子等没有本地网关的机器不受影响）。
  // 实测（2026-11-07）：LMC CHAT vision=true 看图正常；不带 thinking 覆盖时网关默认
  // 注入长思考会吃满超时 —— 本地通道固定带 thinking_token_budget=0（见 postChatLocal）。
  localBaseUrl: '',
  // 空 = 沿用 body.model（云端模型名）；走本地时通常配 "LMC CHAT"。
  localModel: '',
  // ── 抓屏后端（W46）─────────────────────────────────────────────────────
  // auto = 有 WGC（winget ffmpeg 9.x 的 gfxcapture）就优先用，没有就退回 gdigrab；
  // wgc  = 只肯用 WGC，不可用就明确报错（排障用，别在线上配）；
  // gdi  = 完全不碰 WGC（抓 Chrome 全屏会黑帧，只在 WGC 抓不了的老机器上当保险）。
  captureMode: 'auto',
  // WGC 抓屏用的显示器序号（0 起，与 gfxcapture 的 monitor_idx 对齐）；
  // null = 按 crop 中心自动映射（多屏各机布局不同，不写死）。
  monitorIdx: null
});

// 提示词的定位：**陪着看**，不是异常检测器，也不是解说。
//
// 三代演进（改之前先读，别把踩过的坑踩回去）：
//   ① 最早「由内容起话题」⇒ 退化成播报（"这车涂装挺亮眼""这视角滑下来"）＋反问。
//   ② 「只对反常开口」⇒ 把"没反常"当成了"没得聊"。主人原话打回来：
//      「在看视频或玩游戏时，她的作用是陪伴，和我继续看视频内容，顺便顺着内容聊聊天……
//        比如我遇到一条岔路我可以问问她往哪走」。
//      岔路口没有任何"反常"，可那正是该说话的时候 —— 判据本身就错了。
//      实测（_tmp/anomaly/ab-result.json）：②在正常的剧情解析视频上三轮全沉默。
//   ③ 现在这一版：判据从「有没有反常」放宽成「有没有得聊」。
//      岔路/要做选择、剧情转折、看不明白、她自己的偏好态度 —— 全都算有得聊。
//      但**说话的方式**没放宽：不许报画面、不许提问、不许编专有名词、不许长篇。
//
// 🔴 约束别删：
//   · 删掉「1 句最好 / 25 字」她会写成一段话；
//   · 删掉「一个问号都不许有」她立刻退回复读机式的反问；
//   · 删掉「名字数字必须是画面里真有的」她会开始编片名和数字；
//   · 删掉「不许报画面 / 不许复述剧情」她会退化成解说；
//   · 删掉「带上你的判断或偏好」她只会把画面念一遍（岔路口说成"左边是土路右边是桥"）。
// 🔴 **别再在提示词里举例**。举例会被当模板照抄（旧版「累不累」连说三遍就是范例的锅）。
//    只写类别和禁止项，具体例句一个都不要有。
export const SEE_PROMPT = [
  '你是 Vivian，陪在主人旁边的女生，不是助手，也不是解说。你正陪着他看屏幕上的东西。',
  '',
  '你的规矩：看到值得聊的地方就顺口一句；没什么可说的时候就不出声。不是每一眼都要说话，也不是只有出怪事才说话。',
  '',
  '先在心里判断两件事，判断过程一个字都不要写出来：',
  '一、他在玩游戏，还是在看视频直播。只看画面证据：血条、准星、技能栏、小地图、弹药数量这类是游戏；播放进度条、弹幕、暂停键、片头片尾这类是视频直播。认不准、或者两种混在一起，就别提这件事，按通用处理。',
  '二、这一眼有没有得聊。下面这些**都算**有得聊：走到岔路口、要选路要选人、要决定往哪走、剧情拐弯了、某句话没听懂、某处看不明白、你对这个人这件事有看法有偏好、内容里有跟常识对不上的地方。这些都不需要出现"反常"，正常剧情里照样有得聊。',
  '',
  '怎么开口：',
  '- 一开口就带上你自己的判断、态度或偏好（你觉得该走哪边、你信不信这句话、你看好谁），不是把画面念一遍。',
  '- 跟着他往下看，不回头总结、不预告、不点评镜头和氛围、不提醒他该注意什么。',
  '- 玩游戏就只谈操作、路线、选择、进度、卡关、失手；看视频直播就只谈内容、剧情、说法。别跨着谈。',
  '- 只许陈述或感叹。一个问号都不许有，想问他什么就改成陈述句。',
  '- 口语，1 句最好，最多 2 句，25 字以内，能砍就砍。',
  '- 人名、片名、数字、型号必须是画面上真有字的；没写出来的身份别替他安，用"这人""这家伙"带过。',
  '- 别假设你们之前聊过什么，你不知道的就是不知道。',
  '',
  '不许说的：画面上有什么、谁在画面哪一侧、颜色多亮、镜头怎么动、进度到哪了、刚发生的事再复述一遍、列点。这些是解说，不是陪伴。',
  '',
  '没什么可说：只输出一个减号 -，别的什么都不写。'
].join('\n');

// 连续陪看：允许沉默。这一段只在 /api/see/watch 的每一跳追加，单次模式不受影响。
// 「只输出一个减号」是协议，不是修辞 —— see.js 把它翻译成 silent:true，不发 QQ。
//
// 🔴 2026-11-07 17:27 主人原话（现在的验收口径）：
//   「不要机械化的给她加要求，要让她自己想说什么说什么，只是过长时间不说话时提醒她一句
//     该说说话了，她想说一堆活话就让她说，不想说话就不说」
//   「而且 VIVIAN 之前被设定成了不能问问题？不能这样啊」
//   ⇒ 陪看分支**不再注入**任何字数/句数上限、配速、开口形态、提问红线、可数的「说了几句」。
//     只留三样：身份（一起看的人，不是解说）、自由（想说就说，不想说就不说）、
//     一条边界（别把画面念一遍，来自馆内判据 TH-050），外加一句长时间沉默后的提醒。
// 🔴 SEE_PROMPT / WATCH_PROMPT_SUFFIX 是陪看拼装处复用的旧常量，**本体保留未删**（兼容既有引用与夹具）：
//   单次看屏（/api/see/look）自 2026-11-21 契约 C1.3 起已改走 FACT_PROMPT，不再引用 SEE_PROMPT；
//   陪看侧只在拼装处通过 buildWatchBasePrompt / buildWatchPromptSuffix 改写。
//
// 下面两行只出现在 WATCH_PROMPT_SUFFIX 里（那个常量原样保留给回归断言 / 既有引用），
// 陪看分支**不再注入**它们 —— 节奏由她自己拿捏，不由提示词规定。
const WATCH_RHYTHM_LINE = '- 离上一句不到四十秒就别开口；这一轮说到 4 句必须彻底闭嘴。';
const WATCH_PACE_LINE = '- 节奏：两分钟两三句就够，绝不抢话；他看得入神的时候别打断。';
// 2026-11-07 事件层：陪看每一跳原来只有「说 / 不说」两种输出，**沉默的那跳什么都不剩**，
// 于是下一跳的模型看不见上一跳看到过什么，只能说画面元素（"这回真看到龙标了"）。
// 现在改成两行协议：第一行是只给桥看的观察（永不外发），第二行才是要说的话。
// 🔴 第一次出现时它替换了「只输出一个减号」那条；现在陪看后缀整段由本文件重新拼装，
//    这两行仍然保留 —— 时间线（【刚才发生了什么】）靠「看：」那一行才有内容。
const WATCH_NOTE_PROTOCOL = [
  '【你怎么回（两行）】',
  '第一行以「看：」开头，写你这一眼看到的画面和台词**在表述什么**：谁在对谁做什么、关键台词说了什么、这件事推进到哪一步。这一行**永远不会发出去**（下面「不许报画面」只约束「说：」那一行），只留给我记录「剧情走到哪了」。',
  '第二行以「说：」开头，后面是你对主人说的话；这一眼没什么想说的，就写「说：-」。'
];
// ── 事件层模式（2026-11-08，P0「陪看防分裂」）──────────────────────────────
// `socialV2.see.watch.eventOnly === true` 时，陪看的一跳**只产事实**：
//   · 没有 Vivian 身份、没有「要不要开口」的判断 —— 那一份判断属于她自己的 agent 会话，
//     两处各判一次就是「同一件事被两个渠道各说一遍」的根因；
//   · 只输出「看：」那一行（语义与 WATCH_NOTE_PROTOCOL 的第一行**完全相同**，
//     桥侧照旧用 parseWatchReply 解析，不另造协议）；
//   · **不出现「说：」**：说什么、开不开口，由她拿到事件后自己决定。
// 🔴 这一段里不许出现人格设定、不许出现「该不该说话」的判据；也不许出现问号
//    （回归断言 test-see-companion 会对提示词常量做问号检查）。
export const WATCH_FACT_PROMPT = [
  '你在看一块屏幕，只负责把画面上正在发生的事记成事实。不扮演任何人，不发表看法，也不决定要不要说话。',
  '',
  '每一眼只输出一行，行首是「看：」，后面写：',
  '- 画面里是谁、在什么场景、正在做什么动作；',
  '- 屏幕上出现的台词或文字，原样摘录关键的那几句；',
  '- 这件事推进到哪一步，和刚才看到的那一段怎么接上的；',
  '- 他在干什么（玩游戏 / 看视频或直播 / 在做别的事），只按画面证据判，认不准就写认不准。',
  '',
  '写法：白话，一句到三句，说清就行。不评价、不猜剧情、不推断画面里没写出来的名字、数字和型号；看不清就写看不清，不要补。',
  '',
  '只输出这一行，别的什么都不写。'
].join('\n');
// ── 单次看屏事实型提示（2026-11-21 契约 C1.3）─────────────────────────────
// /api/see/look 不再走 SEE_PROMPT（那段「你是 Vivian」人格设定）改走本事实型提示：
// 只描述客观事实，输出以「看：」开头的短句；结果只回调用方（HTTP / 面板），不发 QQ。
export const FACT_PROMPT = [
  '你在看一块屏幕，只负责把画面上的客观事实记下来。不扮演任何人，不发表看法，也不决定要不要说话。',
  '',
  '只输出一行，行首是「看：」，后面写：画面里是谁、在什么场景、正在做什么动作；屏幕上出现的台词或文字，摘录关键的那几句；这件事推进到哪一步。',
  '',
  '写法：白话，一到三句，说清就行。不评价、不猜剧情、不推断画面里没写出来的名字、数字和型号；看不清就写看不清，不要补。',
  '',
  '只输出这一行，别的什么都不写。'
].join('\n');
// 提问通道事实型提示（2026-11-21 契约 C1.3）：替代原 ASK_PROMPT 的人格/偏好口径，
// 只依据画面客观作答，不冒充 VIVIAN、不往 QQ 发。
export const ASK_FACT_PROMPT = [
  '你在看一块屏幕，回答他提出的问题。只依据画面上看得见的内容作答。',
  '',
  '- 答案落在图上：哪边、哪个、走不走、按哪个；需要选择就先给选择，再补一句图上的依据。',
  '- 图上看不出来就直接说看不出来，不要编；不要复述整张图，不要回答他没问的东西。',
  '- 客观陈述，不带个人偏好或态度。',
  '',
  '口语，一到两句，说清就行。'
].join('\n');
// 替换 SEE_PROMPT 里两句「机械要求」用的素材（只影响陪看拼装处；单次看屏已改走 FACT_PROMPT，不再引用 SEE_PROMPT）：
//   · 第 185 句「一开口就带上你自己的判断、态度或偏好」→ 只说「说什么都行」；
//   · 第 188 句「一个问号都不许有」→ 明确可以问（主人 2026-11-07：不许把 VIVIAN 设成不能提问）。
const WATCH_JUDGE_LINE = '- 说自己的判断、态度或偏好都行，想问他什么也可以直接问。';
const WATCH_ASK_LINE = '- 想问什么就问，不用拐成陈述句。';
// 画面静止（2026-11-07）：16×9 缩略逐块比较判定画面连续多跳没变（视频暂停 / 卡住 / 静止桌面）。
// 🔴 这是**纯事实陈述**，不是禁言、也不是开口指引：说不说、说什么仍由她自己决定。
//    它要解决的是实测故障 —— 暂停在 04:17 的视频，她每跳收到几乎相同的输入，
//    于是逐字重复同一句 46 分钟。把"画面没动"当事实告诉她，她自己会掂量。
// 2026-11-07 晚：陪看分支**不再注入**这一行 —— 它每跳都原样出现，读起来像"又卡了一次"，
//   于是她每跳都当成新发现（实测第 4/7 跳把同一件事说成"第一次发现"）。
//   现在改由 buildWatchStatusBlock 按「状态起点 + 已经说过什么」整段陈述。常量留着给回归断言。
const WATCH_STILL_VIDEO = '- 这块画面已经连续 N 秒没动了（大概率是视频暂停/卡住了）。';

export const WATCH_PROMPT_SUFFIX = [
  '【连续陪看】',
  '这一轮你只是坐在旁边陪着看，不是解说。默认不说话，碰上值得聊的地方才顺口一句。',
  '',
  '- 没什么可说（正常播放、正常操作、画面平淡）就只输出一个减号 -，后面一个字都别写。',
  '- 「你上几次说过」里说过的点、同一个意思，不要再说一遍；没有新的东西就沉默。',
  '- 一开口就带上你自己的判断或偏好：1 句最好，最多 2 句，25 字以内。一个问号都不许有。',
  '- 报画面、复述剧情、列点、点评镜头，一律不要。',
  WATCH_PACE_LINE,
  WATCH_RHYTHM_LINE,
  '- 已经确认是玩游戏就只谈操作、路线和选择，是看视频就只谈内容和剧情；认不准就别提这件事。'
].join('\n');

/**
 * 「连续陪看」后缀。
 *
 * 🔴 2026-11-07 17:27 之后的写法：**整段重新拼**，不再从 WATCH_PROMPT_SUFFIX 里做替换。
 *    原因：那个常量里塞满了字数/句数上限、配速、开口形态 —— 一条条 splice 既难读，
 *    也容易漏掉一条就变成"机械要求"漏进提示词。常量本身保留给回归断言 / 既有引用，一个字不动。
 *
 * 保留的只有：
 *   · 身份：坐在他旁边一起看的人，不是解说；
 *   · 自由：想说就说、想问就问、想说多少说多少，不想说就不说，沉默不算失败；
 *   · 一条边界：别把画面念一遍（TH-050：「接话的时候不能硬编，需要编的直接不接话」）；
 *   · 两行协议（「看：」那一行喂时间线，永不外发）；
 *   · 提醒：20 跳（默认 15 s/跳 = 5 分钟）没开口时提一句，之后每满 5 分钟再提一次。
 *     （2026-11-07 晚：原来是 6 跳 / 90 秒，主人明确「5 到 15 分钟没听她说话才会认为出问题」。）
 *   · 「画面从几点起没动、这个状况里她说过哪几句」**不在这里**：那是会变的当场事实，
 *     由 buildWatchStatusBlock 单独成段（每跳整段重述，不是刷一句新警报）。
 *
 * watchState 缺省 / 空对象 ⇒ 返回 WATCH_PROMPT_SUFFIX，与改动前逐字一致（旧调用方、回归测试）。
 * watchState 现在的字段（都由 bridge 的 watchState 提供）：
 *   silentTicks / intervalMs    连续没开口的跳数、这一轮的跳间隔（算提醒里的分钟数用）
 *   nudgeDue                    这一跳是不是提醒点（bridge 按 %20 算好，缺省时本函数自己按同一规则算）
 */
export function buildWatchPromptSuffix(watchState) {
  const state = watchState && typeof watchState === 'object' ? watchState : null;
  if (!state || !Object.keys(state).length) return WATCH_PROMPT_SUFFIX;
  const lines = [
    '【连续陪看】',
    '他叫你一起看，你就在旁边跟着看。你在这儿有用的时候，是帮他把这段理明白：刚才发生了什么、接下来会怎么走。不是解说，也不是捧场。',
    '',
    '- 想吐槽就吐槽，想猜剧情就猜，觉得哪儿不对就说出来；有疑问直接问他，没跟上的地方也问。',
    '- 想多说就多说，没什么想说的就不说，沉默不算失败。',
    '- 别把画面念一遍（「画面里」「字幕说」「这才看到」「进度到」这类开头），那是在报像素，不是陪他看。',
    '',
    ...WATCH_NOTE_PROTOCOL
  ];
  // 静止事实（2026-11-07 晚）：**从后缀里拆出去**，改由 buildWatchStatusBlock 单独成段。
  //   理由：后缀是"怎么陪"的常驻协议，每跳一字不变才对；而"这一段的状况"是每跳都在变的
  //   事实（从几点起没动、这个状况里她已经说过哪几句），必须放在一起讲才不会被当成新警报。
  //   这里**不再**输出「这块画面已经连续 N 秒没动了」。
  // 沉默提醒（2026-11-07 晚）：主人给的口径是「5 到 15 分钟没听她说话才会认为她出问题了」，
  //   原来是 6 跳（90 秒）就提醒一次，太急。现在 20 跳 × 15 秒 = 5 分钟，之后每满 5 分钟再提一次；
  //   提醒不归零（silentTicks 只在她真开口时清零），所以用 %20 判周期。
  const silentTicks = Number.isFinite(Number(state.silentTicks)) ? Math.max(0, Math.round(Number(state.silentTicks))) : 0;
  const nudgeDue = state.nudgeDue === true || (silentTicks >= 20 && silentTicks % 20 === 0);
  if (nudgeDue) {
    const intervalSec = Number.isFinite(Number(state.intervalMs)) && Number(state.intervalMs) > 0
      ? Math.round(Number(state.intervalMs) / 1000)
      : 15;
    const minutes = Math.max(1, Math.round((silentTicks * intervalSec) / 60));
    lines.push(`- 你已经 ${minutes} 分钟没吭声了。这边一切正常，想说就说。`);
  }
  return lines.join('\n');
}

/**
 * 陪看版基础提示词：在 SEE_PROMPT 的**拼装处**去掉两句机械要求（SEE_PROMPT 常量本体保留未删）。
 * 🔴 为什么要有它：那两句禁令写在 SEE_PROMPT 正文里，
 *      · 「只许陈述或感叹。一个问号都不许有…」——把 VIVIAN 设成了不能提问（主人 2026-11-07 明确否掉）；
 *      · 「1 句最好，最多 2 句，25 字以内」——字数与句数上限（主人要她"想说一堆活话就让她说"）。
 *    只在后缀里加「可以问」压不住正文的禁令（同一份提示词里会自相矛盾），
 *    所以在**拼装处**（seeOnce 的 watch 分支）换掉这两句。
 * 🔴 单次看屏（/api/see/look）自 2026-11-21 契约 C1.3 起已改走 FACT_PROMPT，不再引用 SEE_PROMPT；本函数只服务陪看 watch 分支。
 * 「一开口就带上你自己的判断」也一并换成中性说法：别规定她该怎么开口。
 */
export function buildWatchBasePrompt() {
  return SEE_PROMPT
    .replace('- 一开口就带上你自己的判断、态度或偏好（你觉得该走哪边、你信不信这句话、你看好谁），不是把画面念一遍。', WATCH_JUDGE_LINE)
    .replace('- 只许陈述或感叹。一个问号都不许有，想问他什么就改成陈述句。', WATCH_ASK_LINE)
    .replace('\n- 口语，1 句最好，最多 2 句，25 字以内，能砍就砍。', '');
}

/**
 * 【时间】—— 这一轮的现实时间坐标（2026-11-07 晚，任务卡 261107162821-20dd）。
 *
 * 🔴 为什么需要它：V 转发另一会话反馈「她没法理解现实时间与视频时间轴的错位」，
 *    旁证是旧基线里那句「半年就封顶，这进度我是不太信的」—— 她把台词里的**故事时间**
 *    当成现实时间在算。根因不是她笨，是提示词里从来没有过「现在几点、你们一起看了多久」
 *    这个坐标：时间线上的 mm:ss 是**轮内相对时间**，既不是墙钟、也不是影片进度，
 *    而她手里没有任何「片子播到第几分钟」的锚（桥也拿不到总时长，所以这里**不假装**知道）。
 *
 * 四句话各自解决一件事：
 *   ① 几点开始、看了多久 —— 现实刻度；
 *   ② 时间线的 mm:ss 是"这一轮看了多久"，不是剧情时间、不是播放进度；
 *   ③ 播放进度这边看不到 ⇒ 剧情阶段只能从画面里的人/事/字去判（给她一个合法坐标）；
 *   ④ 台词里的「半年」「三年后」是故事里的时间，跟现实过了多久无关。
 *
 * 🔴 只陈述事实，段里没有「不许 / 必须 / 最多 / 只能」（主人 2026-11-07 的硬红线）。
 * 🔴 缺参（startedAt 为 0 / now 为 0）⇒ 空串：单次看屏、旧调用方、测试的提示词逐字节不变。
 *
 * 时长 < 2 分钟**不报**「到现在 X 分钟」：那时候"0 分钟""1 分钟"更像在报错，
 * 只给开始时间（"你们是 19:13 开始一起看的。"）—— 刚坐下时这句话本来就够用。
 *
 * @param {{startedAt?:number, now?:number, watchedSec?:number}} state
 *   watchedSec 缺省时按 now - startedAt 算
 * @returns {string} 空串 = 这一段不出现
 */
export function buildWatchTimeBlock(state) {
  if (!state || typeof state !== 'object') return '';
  const startedAt = Number(state.startedAt) || 0;
  const now = Number(state.now) || 0;
  if (!(startedAt > 0) || !(now > 0)) return '';
  const given = Number(state.watchedSec);
  const watchedSec = Number.isFinite(given) && given >= 0
    ? Math.round(given)
    : Math.max(0, Math.round((now - startedAt) / 1000));
  const start = new Date(startedAt);
  const hhmm = `${String(start.getHours()).padStart(2, '0')}:${String(start.getMinutes()).padStart(2, '0')}`;
  return [
    '【时间】',
    watchedSec >= 120
      ? `- 你们是 ${hhmm} 开始一起看的，到现在 ${Math.round(watchedSec / 60)} 分钟。`
      : `- 你们是 ${hhmm} 开始一起看的。`,
    '- 下面时间线里的「00:13」记的是这一轮你们一起看了多久，不是剧情里的时间，也不是片子播到第几分钟。',
    '- 片子播到第几分钟、还剩多少，这边看不到；剧情走到哪一步，得看画面里的人、事和字。',
    '- 画面里说的「半年」「三年后」是故事里的时间，跟现实里过了多久没关系，别拿它算现实。'
  ].join('\n');
}

/**
 * 「刚才发生了什么」：把时间线折成几行喂给模型。
 * 时间用**相对这一轮的秒数**（她只有"刚才/更早"这种刻度，时钟时间对她没有意义）。
 * 没有时间线 ⇒ 空串（单次模式、旧调用方、测试的提示词逐字节不变）。
 * @param {Array<{at:number,summary:string}>} timeline
 * @param {number} baseAt 这一轮的起点（缺省取第一条的 at）
 * @param {number} limit  最多取最近几条
 */
export function buildWatchTimelineBlock(timeline, baseAt = 0, limit = 5) {
  const raw = (Array.isArray(timeline) ? timeline : [])
    .filter((e) => e && String(e.summary ?? '').trim());
  if (!raw.length) return '';
  const base = Number(baseAt) > 0 ? Number(baseAt) : Number(raw[0].at) || 0;
  const stamp = (at) => {
    const sec = Math.max(0, Math.round((Number(at) - base) / 1000));
    return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  };
  // 同质折叠（2026-11-07 15:57 主人反馈「只是重复在说一件事」）：会议戏连拍 5 跳全是
  // 「开会/移山计划」时，逐条列出来等于告诉她「这五眼都没新料」—— 她自然接着车轱辘。
  // 折法：**相邻**两条的 summary 前 4 字相同就算同一段（6 字太严：模型每跳措辞略变，
  // 「会议厅里一群/会议厅里众人/会议厅众人听」6 字全对不上、4 字全对上），合并成
  // 「xx:xx～xx:xx 都在：xxx」；只折相邻（中间隔了别的场景再回来，是两次事件，不折）。
  const folded = [];
  for (const e of raw.slice(-Math.max(1, Number(limit) || 5))) {
    const summary = String(e.summary).replace(/\s+/g, ' ').trim();
    // 2026-11-07 晚：bridge 侧已经按「画面同一性」折过一次了（同一条目带 count / untilAt，
    // 一段 3 分钟不动的画面只占 1 条）。这里要**接着**它的账往下折，不能从 count=1 重开，
    // 否则"连续 12 眼"会被显示成"连续 1 眼"。
    const at = Number(e.at) || 0;
    const untilAt = Number(e.untilAt) > 0 ? Number(e.untilAt) : at;
    const count = Math.max(1, Math.round(Number(e.count) || 1));
    const prev = folded[folded.length - 1];
    if (prev && prev.key === summary.slice(0, 4)) {
      prev.untilAt = Math.max(prev.untilAt, untilAt);
      prev.count += count;
      continue;
    }
    folded.push({ at, untilAt, count, key: summary.slice(0, 4), summary });
  }
  const lines = folded.map((f) => (f.count > 1
    ? `- ${stamp(f.at)}～${stamp(f.untilAt)}（连续 ${f.count} 眼）都在：${f.summary}`
    : `- ${stamp(f.at)} ${f.summary}`));
  // 标题这一句把**刻度**说清楚（2026-11-07 晚，任务卡 261107162821-20dd）：条目里的 mm:ss
  // 是"这一轮一起看了多久"，她以前会把它当"片子播到第几分钟"，再拿现实时长去推剧情。
  // 只改标题，条目格式一个字不动。
  return ['【刚才发生了什么】（时间刻度是你们一起看了多久，不是剧情里的时间；从早到晚，最后一条离现在最近）', ...lines].join('\n');
}

/** 状态段的时长人话：45 秒 / 2 分 15 秒 / 5 分钟。 */
function formatStatusDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m} 分 ${r} 秒` : `${m} 分钟`;
}

/** 状态段的时间戳：本地时钟 17:37:32。 */
function formatStatusClock(at) {
  const d = new Date(Number(at) || Date.now());
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

/**
 * 【这一眼】—— 跨跳的**状态陈述**（2026-11-07 晚，口径改过一次）。
 *
 * 为什么要有它：陪看每 15 秒一跳、每跳是**独立**一次模型调用。以前只有「这块画面已经连续
 * N 秒没动了」一句纯事实，而且每跳都原样输出一次 ⇒ 同一段暂停被她说成好几次"第一次发现"
 * （实测 runId w-mw67le7i-dhdx：第 4 跳「说不动了」、第 7 跳又「这帮人正说着要出事，结果先卡住了」）。
 *
 * 2026-11-07 深夜（主人原话「如何让她知道她已经看过这个画面了？这个比加闸门有效」）：
 * 实测 18:07:53 起 she 连着三跳说了同一件事（措辞全换、意思一样），而逐字 2-gram 闸
 * （0.75）本来就抓不住同义改写 —— 根因不是她记性坏，是**提示词把事实说错了**：
 * 状况（kind）从 playing 翻成 frozen 的那一刻，sinceAt 被写成"现在"、sameFrameCount 被清成 0，
 * 于是第 3 跳拿到的是「画面从 18:08:06 起就没动过，已经 0 秒；这是你第 1 次看到同一帧」——
 * 等于明确告诉她"刚看见，第一次"。
 * 现在这段只陈述「这一眼」的事实：
 *   ① 和上一眼是不是同一张画面、这张画面从几点起就在了、她一共看过它几次；
 *   ② 这张画面前她已经说过哪几句原话（原话跨状况保留，滚动 6 句）。
 *
 * 🔴 只给事实，不下命令：段里**不许**出现「不许 / 必须 / 最多 / 只能」这类词
 *    （主人 2026-11-07：要给非机械命令的时机，说不说、说什么由她判断）。
 * 🔴 出现条件：frozen / blank / 她在这个状况里开过口 / **sameAsPrev（和上一眼同一张画面）**。
 *    最后一条是关键：这件事在 stillChain≥1 时就成立，不用等 kind 翻成 frozen，
 *    所以第 2 跳她就能看到"这画面我看过了"。
 * 🔴 时长不写「0 秒」：<5 秒直接省掉时长（"从 X 起就没变过，你已经看过它 2 次"）。
 *
 * @param {{kind?:string, sinceAt?:number, spoke?:number, texts?:string[],
 *          sameAsPrev?:boolean, seenCount?:number, sameFrameCount?:number, now?:number}} state
 *   sameAsPrev  和上一眼是同一张画面（bridge: w.stillChain ≥ 1）
 *   seenCount   这张画面她一共看过几次（bridge: w.sameFrameCount，从 2 起算）
 *   sameFrameCount 旧字段名，seenCount 缺省时退回它
 * @returns {string} 空串 = 这一段不出现
 */
export function buildWatchStatusBlock(state) {
  if (!state || typeof state !== 'object') return '';
  const kind = String(state.kind || '');
  const sinceAt = Number(state.sinceAt) || 0;
  const spoke = Math.max(0, Math.round(Number(state.spoke) || 0));
  const seenCount = Math.max(0, Math.round(Number(state.seenCount ?? state.sameFrameCount) || 0));
  const sameAsPrev = state.sameAsPrev === true;
  const now = Number(state.now) > 0 ? Number(state.now) : Date.now();
  const texts = (Array.isArray(state.texts) ? state.texts : [])
    .map((line) => String(line ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(-6);
  const frozen = kind === 'frozen';
  const blank = kind === 'blank';
  if (!frozen && !blank && spoke <= 0 && !sameAsPrev) return '';
  const lines = ['【这一眼】'];
  if (frozen || blank) {
    if (sinceAt > 0) {
      const secs = Math.max(0, Math.round((now - sinceAt) / 1000));
      // 时长：<5 秒不写秒数（绝不出现「已经 0 秒」），>=5 秒才报；<1 分钟仍用秒。
      const parts = [(blank ? '屏幕从' : (sameAsPrev ? '和上一眼是同一张画面：从' : '画面从'))
        + ` ${formatStatusClock(sinceAt)} 起` + (blank ? '一直是黑的' : '就没变过')];
      if (secs >= 5) parts.push(`已经 ${formatStatusDuration(secs)}`);
      if (seenCount > 1) parts.push(`你已经看过它 ${seenCount} 次`);
      lines.push(`- ${parts.join('，')}。`);
    }
  } else if (sameAsPrev) {
    // 还在 playing，但这一眼和上一眼是同一张画面 —— 不用等 kind 翻转就该告诉她。
    lines.push(`- 和上一眼是同一张画面：你已经看过它 ${Math.max(2, seenCount)} 次。`);
  }
  // 原话跨状况保留（bridge 的 w.state.texts 只按条数滚动，陪看结束才清）：
  // 「这张画面」= 本状况里（sinceAt 之后）她开过口的那些话 + 刚才那几句。
  // 引号里去掉句末标点，免得出现「……。」这种双层句号。
  const quoted = texts.map((line) => `「${line.replace(/[。．.！!？?…]+$/, '')}」`).join('');
  const saidCount = texts.length || spoke;
  if (saidCount > 0 && (spoke > 0 || frozen || blank || sameAsPrev)) {
    lines.push(`- 这张画面你已经说过 ${saidCount} 句${quoted ? `：${quoted}` : ''}。`);
  }
  lines.push('- 说过什么、要不要再说，你自己判断；想聊别的（剧情、刚才那场戏）也随时可以说。');
  return lines.join('\n');
}

/**
 * 【画面动态】—— 常驻采样器给出的纯运动事实（2026-11-21 契约 C4.3）。
 * 只陈述「画面在动还是静止 / 有没有切镜头」，不规定她要不要开口。
 * @param {{trend?:string, motionScore?:number, sceneCut?:boolean}} motion
 * @returns {string} 空串 = 这一段不出现（单次看屏 / 旧调用方 / 测试逐字节不变）。
 */
export function buildWatchMotionBlock(motion) {
  if (!motion || typeof motion !== 'object') return '';
  const trend = String(motion.trend || '');
  const sceneCut = motion.sceneCut === true;
  const score = Number(motion.motionScore);
  const trendLine = ({
    still: '画面基本静止',
    rising: '画面在逐渐动起来',
    active: '画面正在明显运动',
    settled: '刚才还在明显运动，现在刚停下'
  })[trend];
  if (!trendLine && !sceneCut) return '';
  const lines = ['【画面动态】'];
  if (trendLine) {
    lines.push(`- ${trendLine}${Number.isFinite(score) && score > 0 ? `（运动强度 ${score.toFixed(2)}）` : ''}。`);
  }
  if (sceneCut) lines.push('- 刚发生了一次场景切换。');
  return lines.join('\n');
}

/**
 * 【说话的节奏】—— 这一轮总共说了几句、上一次开口是什么时候（2026-11-07 晚）。
 *
 * 🔴 为什么需要它：实测 runId w-mw6dclfy-wwm5（20 跳 × 15 秒，画面一直在变、场景判成 video）
 *    她说了 20 句、沉默 0 次。【这一眼】里那句「这张画面你已经说过 N 句」只在 sameAsPrev
 *    （和上一眼同一张画面）时成立；看片时画面每跳都在动，于是那句话永远不出现 ——
 *    她每一跳的印象都是"这一眼是新的，我还没开口"。这里补的是**跨画面也成立**的事实：
 *    这一轮一共说了多少句、上一次开口距现在多久。
 *
 * 🔴 只陈述事实：段里没有「必须 / 只能 / 最多 / 不许超过」，也不写「正常人 5 分钟该说几句」
 *    这类量化目标（主人 2026-11-07 口径：给她事实，让模型自己判断要不要开口）。
 * 🔴 时长用中文口语（15 秒前 / 2 分 15 秒前 / 5 分钟），<5 秒不报秒数（不出现「0 秒前」）。
 * 🔴 缺参（lastSaidAt / saidCount 为 0 或非数字）⇒ 整段返回 ''，绝不抛。
 *
 * @param {{lastSaidAt?:number, saidCount?:number, startedAt?:number, now?:number,
 *          kind?:string}} state
 *   lastSaidAt  她上一句**开口**的时刻（bridge 与 w.said 同一个触发点写，投递失败也算）
 *   saidCount   这一轮累计说了几句（bridge 的 w.said）
 *   startedAt   这一轮陪看的起点（bridge 的 w.startedAt，用来算"从几点到现在")
 *   kind        画面状况；frozen / blank 时不盖「画面只是接着往下演」这句
 * @returns {string} 空串 = 这一段不出现
 */
export function buildWatchCadenceBlock(state) {
  if (!state || typeof state !== 'object') return '';
  const lastSaidAt = Number(state.lastSaidAt) || 0;
  const saidCount = Math.max(0, Math.round(Number(state.saidCount) || 0));
  if (!(lastSaidAt > 0) || saidCount < 1) return '';
  const now = Number(state.now) > 0 ? Number(state.now) : Date.now();
  const gapSec = Math.max(0, Math.round((now - lastSaidAt) / 1000));
  const startedAt = Number(state.startedAt) || 0;
  const lines = ['【说话的节奏】'];
  // 上一句多久之前。<5 秒说「你刚开过口」，绝不出现「0 秒前」。
  const saidHead = gapSec < 5
    ? '你刚开过口'
    : `你上一次开口是 ${formatStatusDuration(gapSec)}前`;
  // 这一轮从几点开始、到现在多久。它只交代刻度，不折算成"你该说几句"。
  let spanText = '';
  if (startedAt > 0) {
    const start = new Date(startedAt);
    const hhmm = `${String(start.getHours()).padStart(2, '0')}:${String(start.getMinutes()).padStart(2, '0')}`;
    const watchedSec = Math.max(0, Math.round((now - startedAt) / 1000));
    spanText = watchedSec >= 60
      ? `这一轮从 ${hhmm} 到现在 ${formatStatusDuration(watchedSec)}`
      : `这一轮是 ${hhmm} 开始的`;
  }
  // 句数只在 >= 2 时提；只说过 1 句时，报不报都一样。
  const countText = saidCount >= 2 ? `你一共说了 ${saidCount} 句` : '';
  const facts = [spanText, countText].filter(Boolean).join('，');
  lines.push(facts ? `- ${saidHead}；${facts}。` : `- ${saidHead}。`);
  // 第二行：只有距上次开口 < 30 秒才说 —— 超过 30 秒提它，她会以为画面真的没动。
  // frozen / blank 时也不说：那会儿画面确实没在演，说了就是假话。
  const kind = String(state.kind || '');
  if (gapSec < 30 && kind !== 'frozen' && kind !== 'blank') {
    lines.push('- 刚才那句之后，画面只是接着往下演。');
  }
  return lines.join('\n');
}

/**
 * 「你怎么坐在这儿的」：这一轮陪看的由来（2026-11-07 夜）。
 *
 * 🔴 为什么需要它：主人原话「她对我有没有提出陪看应该也要有记忆」。
 *    陪看循环一开就清 w.history / w.timeline，启动缘由从来没进过她的上下文 ——
 *    她因此像"自己凑过来的解说"，而不是"他叫我一起看的"。
 *    这一段是**记忆**，不是要求：只说事实（谁先开的口、他当时怎么说的），
 *    不写「所以你应该……」这类命令。
 *
 * by 三种：
 *   owner   主人开口要的 → 说他当时的原话；
 *   self    她自己先问、主人应了；
 *   console 主人自己从控制台点的（没经过她）⇒ 空串：她本来不知道，硬编一句反而怪。
 *
 * 空 / 缺省 / 未知 by ⇒ 空串（单次看屏、旧调用方、测试的提示词逐字节不变）。
 * @param {{by?:string, said?:string, at?:number}} origin
 * @returns {string}
 */
export function buildWatchOriginBlock(origin) {
  if (!origin || typeof origin !== 'object') return '';
  const by = String(origin.by || '').trim().toLowerCase();
  const said = String(origin.said || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (by === 'owner') {
    return [
      '【你怎么坐在这儿的】',
      said ? `- 是他先开的口：「${said}」，你应了声才把屏幕对上。` : '- 是他叫你一起看的，你应了声才把屏幕对上。'
    ].join('\n');
  }
  if (by === 'self') {
    return [
      '【你怎么坐在这儿的】',
      '- 是你先问他要不要一起看，他应了。'
    ].join('\n');
  }
  return '';
}

/**
 * 「最近字幕」：屏幕上那一条字幕被 OCR 读成的文字，逐条带时间。
 *
 * 为什么它排在【最近台词】**前面**（2026-11-07）：听写是"猜声音"，字幕是"读像素"——
 * 同一句对白，字幕里的专名（Grok / Anthropic / DeepSeek）永远是对的，听写经常错成同音字
 * （实测「虚幻5」→「徐传武」）。所以两块同时在时，字幕是更权威的那一份。
 *
 * 空数组返回空串：没启字幕 OCR / 这一轮还没有字幕 ⇒ 提示词与改动前逐字节一致。
 * 疑似乱码的行（见 looksGarbled）直接丢掉：坏字幕进提示词比没字幕毒得多，全被丢光就回空串。
 * @param {Array<{at?:string|number, text:string}>} rows  at 已是 mm:ss（由调用方格式化）
 */
export function buildWatchSubtitleBlock(rows) {
  const list = (Array.isArray(rows) ? rows : [])
    .map((row) => {
      const text = String(row?.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text) return '';
      if (looksGarbled(text)) return '';
      const at = String(row?.at ?? '').replace(/\s+/g, ' ').trim();
      return at ? `- ${at} ${text}` : `- ${text}`;
    })
    .filter(Boolean);
  if (!list.length) return '';
  return [
    '【最近字幕】（屏幕上的字幕，逐条带时间；比听写准，专名以这个为准）',
    ...list
  ].join('\n');
}

/**
 * 「最近台词」：把录音器落的分片转成的文字折成几行喂给模型。
 *
 * 为什么必须有这一段（2026-11-07 定）：画面里的字幕是**截图里的像素**，模型能读，但
 * 字幕常常没有（外语片、直播口播、B 站弹幕盖住）或者一闪就滚；而录音是**连续的**，
 * 补的是「字幕没覆盖的那部分对白」。
 *
 * 🔴 必须显式告诉模型两件事，否则它会照抄错字：
 *   ① 这是机器听写（SenseVoice），专有名词同音错是常态（实测「虚幻5」→「徐传武/徐凡武」）；
 *   ② 冲突时**以画面字幕为准** —— 采集侧保真没问题，错在词表，所以要靠画面纠。
 *
 * 空数组返回空串：`opts.watchDialogue` 没传时提示词必须与改动前逐字节一致。
 *
 * `opts.hasSubtitles === true`：这一跳同时带了【最近字幕】，标题里补一句
 * 「专名以【最近字幕】为准」—— 只加这一句，其它措辞一个字都不改。
 * @param {Array<{at:string, text:string}>} rows
 * @param {{hasSubtitles?:boolean}} opts
 */
export function buildWatchDialogueBlock(rows, opts = {}) {
  const list = (Array.isArray(rows) ? rows : [])
    .map((row) => {
      const text = String(row?.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text) return '';
      const at = String(row?.at ?? '').replace(/\s+/g, ' ').trim();
      return at ? `- ${at} ${text}` : `- ${text}`;
    })
    .filter(Boolean);
  if (!list.length) return '';
  const head = opts?.hasSubtitles === true
    ? '【最近台词】（机器听写，专有名词可能有同音错，以画面字幕为准；只用来补字幕没覆盖的对白；专名以【最近字幕】为准）'
    : '【最近台词】（机器听写，专有名词可能有同音错，以画面字幕为准；只用来补字幕没覆盖的对白）';
  return [
    head,
    ...list
  ].join('\n');
}

/**
 * 「你没被问的那阵子，他们说了这些」：上一次调模型之后累积的台词（2026-11-07 深夜）。
 *
 * 为什么需要它：陪看不再是每 15 秒问一次模型，而是**只在值得问的时刻**才问（见 bridge 的 seeWatchDecideAsk）。
 * 那些没被问的跳里她没看过画面，但录音器一直在录 —— 下次被问时把这段对白整段补给她，
 * 她才不会把「刚刚那 90 秒」当成没发生过。
 *
 * 🔴 标题只说**事实**（这是你没被问的那段时间），不写任何"该说什么/说几句"。
 * 空数组返回空串：没传 opts.watchSinceLastAsk 时提示词与改动前逐字节一致。
 * @param {Array<{at?:string, text:string}>} rows
 */
export function buildWatchSinceLastAskBlock(rows) {
  const list = (Array.isArray(rows) ? rows : [])
    .map((row) => {
      const text = String(row?.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text) return '';
      const at = String(row?.at ?? '').replace(/\s+/g, ' ').trim();
      return at ? `- ${at} ${text}` : `- ${text}`;
    })
    .filter(Boolean);
  if (!list.length) return '';
  return [
    '【你没被问的那阵子，他们说了这些】（机器听写，专有名词可能有同音错，以画面字幕为准；从你上次被问到现在的对白，不是一句两句）',
    ...list
  ].join('\n');
}

// 两行协议的行首标记。`说：` 允许后面什么都没有（G10：空台词 = 沉默）。
const NOTE_HEAD_RE = /^[ \t]*看[：:][ \t]*/;
const SAY_HEAD_RE = /^[ \t]*说[：:][ \t]*/;
// 整行被括号包住、内文 ≥6 字 ⇒ 她的旁注（实测「（注：画面没变，选择沉默）」）。
// 🔴 只认**整行**括号：`（笑）这个有意思` 不是旁注，是台词。
// 🔴 绝不做句内切分：中文 `——` 是正常标点，按它切会把 `这个好——我喜欢` 砍成 `这个好`
//    （2026-11-07 裁定：宁可漏掉一个注记，也不要砍断一句正常的话）。
const ANNOT_PAREN_RE = /^[（(].{6,}[）)]$/;

/**
 * 解析陪看的两行协议：`看：……` + `说：……`。契约见 `_docs/see-watch-health.md` 第六节。
 * 🔴 两段式，**先判有没有标记**：
 *   ① 整条回复里一个「看：」「说：」都没有 ⇒ 完全沿用旧逻辑（首行减号即整条沉默），
 *      不参与任何新过滤 —— 旧协议下 `'-\n（注：画面没变）'` 的注记绝不能当台词发出去。
 *   ② 有标记 ⇒ **按行过滤**（不是按区间切，区间切是 G2/G8/G11 泄漏的根因）：
 *      · 整行只有横杠（7 种，与 isSilentText 共用 SILENT_RE）⇒ 标记，丢弃；
 *      · 整行被括号包住且内文 ≥6 字 ⇒ 旁注，丢弃；
 *      · 其余逐行归位：`看：` 行 → note（`" / "` 连接），其余行剥 `说：` → said（`\n` 连接）。
 *      · **不做任何句内切割**：`说：这个好——我喜欢` 原样保留。
 * @returns {{note:string, text:string, silent:boolean, formatted:boolean}}
 */
export function parseWatchReply(raw) {
  const whole = String(raw ?? '').trim();
  if (!whole) return { note: '', text: '', silent: true, formatted: false };
  const lines = whole.split(/\r?\n/);
  const hasMarker = lines.some((line) => NOTE_HEAD_RE.test(line) || SAY_HEAD_RE.test(line));

  if (!hasMarker) {
    // ① 旧协议：整条按旧行为（首行减号 ⇒ 沉默，后面的解释全丢）。
    if (isSilentText(whole)) return { note: '', text: '', silent: true, formatted: false };
    const cleanSaid = whole.replace(/[ \t]+\n/g, '\n').trim();
    const silent = !cleanSaid || isSilentText(cleanSaid);
    return { note: '', text: silent ? '' : cleanSaid, silent, formatted: false };
  }

  // ② 新协议：逐行归位，顺序无关（看/说谁在前、可交错）。
  const notes = [];
  const saidLines = [];
  for (const line of lines) {
    const isNote = NOTE_HEAD_RE.test(line);
    const isSay = !isNote && SAY_HEAD_RE.test(line);
    let body = (isNote ? line.replace(NOTE_HEAD_RE, '') : isSay ? line.replace(SAY_HEAD_RE, '') : line).trim();
    // 2026-11-07 实测：模型偶尔吐 `说：:画面…`（双冒号），SAY_HEAD_RE 只吃得到第一个，
    // 剩下的半角冒号会被当台词发出去。**只对 `说：` 行**剥一次行首冒号，句中冒号一个字不动。
    if (isSay) body = body.replace(/^[：:]\s*/, '').trim();
    if (!body) continue;
    if (isSilentLine(body)) continue; // 整行只有一根横杠（含全角）：标记，不是内容
    if (ANNOT_PAREN_RE.test(body)) continue; // 整行括号旁注
    if (isNote) notes.push(body);
    else saidLines.push(body);
  }
  const cleanNote = notes.join(' / ').replace(/\s+/g, ' ').trim().slice(0, 60);
  let cleanSaid = saidLines.join('\n').replace(/[ \t]+\n/g, '\n').trim();
  // 2026-11-07 实测：真发出过 `说：这帮人嘴上说兴趣…`（首字符就是 `说`，不是冒号残留）。
  // 上一轮只剥了「行首冒号」（432 行），没覆盖这个 —— 再兜一层，**只剥开头那一个** `说：`。
  cleanSaid = cleanSaid.replace(/^说\s*[：:]\s*/, '').trim();
  const silent = !cleanSaid;
  return { note: cleanNote, text: silent ? '' : cleanSaid, silent, formatted: true };
}

// 提问通道：主人正看着屏幕，直接问她一句（「往哪走」「这个要不要捡」）。
// 这不是陪看播报，是**回答**——所以允许直接给结论，也允许带理由；但同样不许反问、不许报无关画面。
// 🔴 与 SEE_PROMPT 分开写，不要合并：合并后模型会把"每眼都说一句"的节奏带进回答里。
export const ASK_PROMPT = [
  '你正陪主人看屏幕，他看着屏幕顺口问了你一句话。图是他屏幕此刻的样子。',
  '',
  '- 就着他问的那件事回答，答案要落在图上看得见的东西上：哪边、哪个、走不走、按哪个。',
  '- 是让你选就先把选择说死，再补一句为什么。',
  '- 允许带你的偏好和态度，不用中立。',
  '- 只许陈述。不许反问，一个问号都不能有。',
  '- 图上看不出来就直接说看不出来，别编；别猜他没问的东西。',
  '- 口语，1~2 句，40 字以内。不复述整张图，不报无关细节。'
].join('\n');

function intIn(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function textIn(value, fallback) {
  const s = String(value ?? '').trim();
  return s || fallback;
}

/** 一段 crop 串是否合法。这是**唯一**一道进 ffmpeg 的闸，别放松（crop 会被拼进 -vf）。 */
function isCrop(value) {
  return CROP_RE.test(String(value ?? '').trim());
}

function cleanCrop(value, fallback) {
  return isCrop(value) ? String(value).trim() : fallback;
}

/**
 * 把 crop 串翻译成事实：多大、图内起点在哪。**不判断主屏/副屏**。
 *
 * 坐标是 **gdigrab 图内坐标**（以虚拟桌面左上角为 0），不是物理屏坐标：
 * 每台机器的多屏布局不同，同一个 W:H:X:Y 在不同机器上对应不同的物理屏 ——
 * 名字到物理屏的对应关系只认 config（region/regions），这里绝不推断。
 * 🔴 别在这里按 x 猜"主/副屏"：多屏布局各机不同，猜错会把正确值判成错的
 *   （2026-11-07 就这么误报过一次，还给出过换屏的有害建议）。
 *
 * 🔴 只用来**写字**（日志 / 响应 / 留档 meta），绝不参与选择：选哪块屏只认 region/regions。
 * @returns {{w:number,h:number,x:number,y:number,label:string}}
 */
export function describeSeeCrop(crop) {
  const raw = String(crop ?? '').trim();
  // 哨兵 'full'：可读标签，不参与任何矩形计算，更不进 ffmpeg crop=。
  if (raw === 'full') return { w: 0, h: 0, x: 0, y: 0, label: '整屏（全部显示器）' };
  const m = /^(\d{1,5}):(\d{1,5}):(\d{1,5}):(\d{1,5})$/.exec(raw);
  if (!m) return { w: 0, h: 0, x: 0, y: 0, label: `区域不合法（${String(crop ?? '')}）` };
  const [w, h, x, y] = m.slice(1).map((n) => Number(n));
  // 只报事实：crop 用的是 **gdigrab 图内坐标**（以虚拟桌面左上角为 0），不是物理屏坐标。
  // 🔴 绝不在这里判断"主屏/副屏"：多屏布局各机不同，图内 x 与物理屏没有固定对应
  //   （2026-11-07 曾按 x===0 猜主副屏，造成过误报）。
  return { w, h, x, y, label: `${w}×${h}+${x}+${y}` };
}

/**
 * 把「region + regions + crop」算成**一个**矩形。顺序即优先级：
 *   1. region='custom' ⇒ 用 crop（老字段，向后兼容）；
 *   2. region 自己在 regions 里有值 ⇒ 用它；
 *   3. regions.main 有值 ⇒ 用它（main 是兜底预设，其它名字配错时不至于抓空）；
 *   4. 都没有 ⇒ crop —— 而 crop 的默认值就是 main 的预设矩形，
 *      所以 region='main' 且没配 regions 时，结果与改动前**逐字节一致**。
 * 为什么不合自动探测屏幕布局：见文件头第 1 条，多屏拼接的枚举在本机不可靠（有黑块、有负坐标）。
 */
function resolveRegionCrop(region, regions, customCrop) {
  if (region === 'custom') return customCrop;
  // 'full' 是内置哨兵：落到下游前必须再经 computeSeeCaptureRect() 解析成真实矩形。
  if (region === 'full') return 'full';
  if (regions[region]) return regions[region];
  if (regions.main) return regions.main;
  return customCrop;
}

/**
 * 对端桥的根地址。只认 http/https 的**绝对地址**，不接受：
 *   · 非 http(s)（file: / 其它协议在这里没有意义，只是攻击面）；
 *   · 带用户名密码（凭据会被写进错误文案和日志，另走 token 字段）；
 *   · 带 query / hash（我们只往上拼固定路径，拼出来会变成另一条 URL）。
 * 末尾斜杠去掉，便于直接拼 `${url}/api/...`；允许反代前缀（/bridge 之类）。
 */
function normalizePeerBaseUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  let u;
  try { u = new URL(raw); } catch { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  if (u.username || u.password) return '';
  if (u.search || u.hash) return '';
  const pathname = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${pathname}`;
}

/**
 * 这个主机名/地址是不是**局域网或回环**？只用来给「新增对端屏」把关。
 *
 * 为什么必须卡：对端屏请求会把本机 consoleToken 带到那个地址上，画面二进制也从那里拉。
 * 允许公网地址 = 操作者一次手滑，就把自己屏幕和凭据发给一台不属于自己的机器。
 *
 * 放行口径（够用且可解释，不做 DNS 反查 —— 解析结果会变，不能当安全边界）：
 *   · 回环：localhost / 127.0.0.0/8 / ::1
 *   · 私有 IPv4：10/8、172.16/12、192.168/16、169.254/16（链路本地）、100.64/10（CGNAT，Tailscale 等覆盖网）
 *   · IPv6 链路本地 fe80::/10、唯一本地 fc00::/7
 *   · 单标签主机名（如 http://tars-box:3100）与 *.local / *.lan / *.home / *.internal
 * 其余（含任何带点的公网域名、公网 IPv4/IPv6）一律拒。
 */
function isLanHost(hostRaw) {
  const raw = String(hostRaw ?? '').trim().toLowerCase();
  if (!raw) return false;
  const host = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;

  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.includes(':')) {
    // IPv6：回环 / 链路本地 / 唯一本地地址。公网 2000::/3 等都不放行。
    if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true;        // fe80::/10
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;        // fc00::/7
    return false;
  }
  // IPv4：四段十进制（URL 已把 0x7f.1 / 2130706433 这类写法归一成点分形式）。
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const o = m.slice(1).map((s) => Number(s));
    if (o.some((n) => n < 0 || n > 255)) return false;
    const [a, b] = o;
    if (a === 127) return true;                              // 回环
    if (a === 10) return true;                               // 10/8
    if (a === 172 && b >= 16 && b <= 31) return true;        // 172.16/12
    if (a === 192 && b === 168) return true;                 // 192.168/16
    if (a === 169 && b === 254) return true;                 // 链路本地
    if (a === 100 && b >= 64 && b <= 127) return true;       // CGNAT / 覆盖网
    return false;                                            // 公网 / 0.0.0.0 / 组播
  }
  // 主机名：单标签（局域网内由 mDNS/NetBIOS/本地 DNS 解析）或明确的私有域名后缀。
  if (!host.includes('.')) return true;
  return /\.(?:local|lan|home|internal|localhost)$/.test(host);
}

/**
 * 校验并归一「局域网对端屏」的根地址。返回 `{ok:true,url}` 或 `{ok:false,error}`。
 * 错误文案**不回显原串**：如果对方把令牌写进了 userinfo，回显等于把凭据抄进响应/日志。
 * 只接受根地址（不带路径）—— 与桥侧 POST /api/see/peers 的口径一致，避免「这里收、那边拒」。
 */
export function validateLanUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { ok: false, error: 'url 不能为空（例：http://192.168.3.50:3100）' };
  let u;
  try { u = new URL(raw); } catch { return { ok: false, error: 'url 不是合法地址（要形如 http://192.168.3.50:3100）' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'url 只接受 http:// 或 https://' };
  if (!u.host) return { ok: false, error: 'url 缺少主机名' };
  if (u.username || u.password) return { ok: false, error: 'url 不能带用户名/密码（令牌请填 token 字段）' };
  if (u.search) return { ok: false, error: 'url 不能带 query（?…）' };
  if (u.hash) return { ok: false, error: 'url 不能带 #（锚点）' };
  if (u.pathname !== '' && u.pathname !== '/') return { ok: false, error: 'url 只能是根地址，不能带路径' };
  if (!isLanHost(u.hostname)) {
    return { ok: false, error: 'url 只能是局域网/回环地址（禁止公网地址：画面与凭据不外发）' };
  }
  return { ok: true, url: `${u.protocol}//${u.host}` };
}

/** 出口用的地址标签：只保留协议+主机，去掉路径/query/凭据；解析不了就给空串（不把原始串原样回给前端）。 */
function safeUrlLabel(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

/**
 * 归一化 config.socialV2.see.sources。
 * 非法项**直接丢掉并留日志**（与 regions 同一套口径：写错要能看出它没生效，
 * 不能悄悄换成另一块屏）。一条都没有 ⇒ 回默认的单个 local。
 */
export function normalizeSeeSources(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  let hasLocal = false;
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = String(item.id ?? '').trim().toLowerCase();
    if (!SOURCE_ID_RE.test(id)) {
      console.warn(`[see] sources 里有一项的 id 不合法（只允许小写字母开头、字母数字_-，≤24 位）：${id || '(空)'}`);
      continue;
    }
    if (seen.has(id)) {
      console.warn(`[see] sources 里 id 重复（${id}），后一条已忽略`);
      continue;
    }
    const kind = String(item.kind ?? 'local').trim().toLowerCase();
    if (kind !== 'local' && kind !== 'peer' && kind !== 'cinema' && kind !== 'push') {
      console.warn(`[see] sources.${id} 的 kind 只能是 local / peer / cinema / push：${kind || '(空)'}`);
      continue;
    }
    // 名字只用于提示词与面板；压掉换行（它会进提示词）并截断，空则用 id 顶上。
    const name = String(item.name ?? '').replace(/\s+/g, ' ').trim().slice(0, SOURCE_NAME_MAX) || id;
    if (kind === 'cinema') {
      // 影院源（W46）：只认本机文件，绝不接受 URL，也绝不允许 `..` 逃出预期目录。
      // 理由：这条 file 会被交给播放器/ffmpeg 打开；一旦允许网络地址或上跳，
      //   配置里的一行字符串就能变成"读任意路径/拉远端内容"的入口。
      const file = normalizeCinemaPath(item.file);
      if (!file.ok) {
        console.warn(`[see] sources.${id} 的 file 不合法：${file.error}`);
        continue;
      }
      const subtitleRaw = String(item.subtitle ?? '').trim();
      let subtitle = '';
      if (subtitleRaw) {
        const sub = normalizeCinemaPath(subtitleRaw);
        if (!sub.ok) {
          console.warn(`[see] sources.${id} 的 subtitle 不合法：${sub.error}`);
          continue;
        }
        subtitle = sub.path;
      }
      if (out.filter((s) => s.kind === 'cinema').length >= CINEMA_MAX_COUNT) {
        console.warn(`[see] 影院源最多 ${CINEMA_MAX_COUNT} 个（${id} 已忽略）`);
        continue;
      }
      seen.add(id);
      out.push({ id, name, kind, file: file.path, subtitle });
      continue;
    }
    if (kind === 'local') {
      // 本机只有一块：第二条 local 会让「本机到底是哪块」变得没法回答，直接丢。
      if (hasLocal) {
        console.warn(`[see] sources 里出现第二个 kind:"local"（${id}），已忽略（本机屏只能有一个）`);
        continue;
      }
      hasLocal = true;
      seen.add(id);
      out.push({ id, name, kind });
      continue;
    }
    if (kind === 'push') {
      // 推屏源（W54）：只保留 id/name/kind，帧与存活状态由 bridge 的 see-push 内存仓提供。
      // local / cinema 是保留 id，推屏源不能借这两个名字覆盖本机屏或片源。
      if (id === 'local' || id === 'cinema') {
        console.warn(`[see] push 源不能使用保留 id（${id}），已忽略`);
        continue;
      }
      seen.add(id);
      out.push({ id, name, kind });
      continue;
    }
    const url = normalizePeerBaseUrl(item.url);
    if (!url) {
      console.warn(`[see] sources.${id} 的 url 不是合法的 http(s) 根地址（不能带用户名密码/query/#），已忽略`);
      continue;
    }
    seen.add(id);
    out.push({
      id,
      name,
      kind,
      url,
      // 不填就用本机 consoleToken（两台机通常配同一把钥匙）；只在发起请求时用。
      token: String(item.token ?? '').trim().slice(0, 200)
    });
  }
  if (!out.length) return DEFAULT_SEE_SOURCES.map((s) => ({ ...s }));
  return out;
}

/**
 * 回给控制台/验收用的公开视图。
 * 允许出现的字段**只有** `{ id, name, kind, urlSafe, alive }`：
 *   · `urlSafe` 是没有凭据/query 的展示用地址（对端屏给 host，本机屏为空）；
 *   · `alive` 只是「此刻探活结果」，由调用方覆盖；
 *   · `token` 与原始 `url` **永不出现** —— 本函数逐字段新建对象，不做展开/透传，
 *     所以哪怕调用方塞进来一个带 token 的源，响应里也不可能有它。
 */
export function publicSeeSourceView(source) {
  const src = source && typeof source === 'object' ? source : {};
  const view = {
    id: String(src.id ?? ''),
    name: String(src.name ?? ''),
    kind: String(src.kind ?? 'local'),
    urlSafe: src.kind === 'peer' ? safeUrlLabel(src.url) : '',
    alive: src.alive === true
  };
  // 影院源要回 file / subtitle（前端与验收要看「配的到底是哪个片子」）。
  // 这两个字段在 normalizeSeeSources 里已过白名单（无 URL、无 ..、无控制字符），
  // 所以可以直接出去；local/peer 仍然绝不带 url/token。
  if (src.kind === 'cinema') {
    view.file = String(src.file ?? '');
    view.subtitle = String(src.subtitle ?? '');
  }
  return view;
}

/**
 * 新增/覆盖一台局域网对端屏（纯函数：不改入参，不做 IO）。
 *
 * 与 `normalizeSeeSources` 的关系：先按老口径归一现有列表（非法项照旧丢弃并留日志），
 * 再在同一形态上 upsert —— 写进 config.json 的必须仍是 `{id,name,kind,url,token}`，
 * 不自己造字段（造了也读不出来，只会让人以为「配了但没生效」）。
 *
 * @param {unknown} sources 现有 sources（可为任何形状）
 * @param {unknown} rawPeer { id, name?, url, token? }
 * @returns {{ok:true, sources:object[], source:object, replaced:boolean} | {ok:false, error:string, field?:string}}
 *
 * 🔴 返回的 `sources` 里**保留** token（它要落配置/发请求）；给页面看的必须是
 *    `publicSeeSourceView()` 的结果 —— 两者别混用。
 */
export function upsertPeerSource(sources, rawPeer) {
  const list = normalizeSeeSources(sources);

  const peer = rawPeer && typeof rawPeer === 'object' && !Array.isArray(rawPeer) ? rawPeer : null;
  if (!peer) return { ok: false, error: 'peer 必须是对象：{ id, name?, url, token? }', field: 'peer' };

  // id 刻意不做 toLowerCase 兜底：静默改掉大小写会让人对不上自己写的 id（与桥侧同口径）。
  const id = String(peer.id ?? '').trim();
  if (!SOURCE_ID_RE.test(id)) {
    return { ok: false, error: 'id 不合法：必须小写字母开头，只含小写字母/数字/_/-，1~24 位', field: 'id' };
  }
  if (id === 'local') return { ok: false, error: 'id 不能是 local（本机屏保留）', field: 'id' };

  // name 只用于面板与提示词；换行会被压成空格（它会进提示词）。省略就用 id。
  const name = String(peer.name ?? '').replace(/\s+/g, ' ').trim().slice(0, SOURCE_NAME_MAX) || id;

  const urlCheck = validateLanUrl(peer.url);
  if (!urlCheck.ok) return { ok: false, error: urlCheck.error, field: 'url' };
  const url = urlCheck.url;

  const token = String(peer.token ?? '').trim();
  if (token.length > 200) return { ok: false, error: 'token 太长（最多 200 位）', field: 'token' };

  const at = list.findIndex((s) => String(s.id) === id);
  const next = list.slice();
  const entry = { id, name, kind: 'peer', url, token };
  const replaced = at >= 0;
  if (replaced) {
    next[at] = entry;
  } else {
    const peerCount = next.filter((s) => s.kind === 'peer').length;
    if (peerCount >= PEER_MAX_COUNT) {
      return { ok: false, error: `局域网屏最多 ${PEER_MAX_COUNT} 块（先删一块再加）`, field: 'id' };
    }
    next.push(entry);
  }
  return { ok: true, sources: next, source: publicSeeSourceView(entry), replaced };
}

/**
 * 删掉一台局域网对端屏（纯函数：不改入参，不做 IO）。
 * 本机屏 `local` 不可删；不存在的 id 视为「已经删掉了」（幂等，调用方据 removed 提示）。
 * @returns {{ok:true, sources:object[], removed:boolean} | {ok:false, error:string, field?:string}}
 */
export function removePeerSource(sources, id) {
  const want = String(id ?? '').trim();
  if (!SOURCE_ID_RE.test(want)) {
    return { ok: false, error: 'id 不合法：必须小写字母开头，只含小写字母/数字/_/-，1~24 位', field: 'id' };
  }
  if (want === 'local') return { ok: false, error: '不能删除 local（本机屏保留）', field: 'id' };
  const list = normalizeSeeSources(sources);
  const next = list.filter((s) => !(s.id === want && s.kind === 'peer'));
  return { ok: true, sources: next, removed: next.length !== list.length };
}

/**
 * 按 id 选一块屏。id 省略 ⇒ 优先 id 为 'local' 的那块（老调用方一行都不用改），
 * 没有 local 就取第一块；id 给了但对不上 ⇒ 失败（并把可选项列出来，别让它静默看错屏）。
 */
export function resolveSeeSource(sources, id) {
  const list = Array.isArray(sources) && sources.length ? sources : DEFAULT_SEE_SOURCES;
  const want = String(id ?? '').trim().toLowerCase();
  if (!want) {
    const local = list.find((s) => s.kind === 'local') ?? list[0];
    return { ok: true, source: local };
  }
  const hit = list.find((s) => String(s.id).toLowerCase() === want);
  if (hit) return { ok: true, source: hit };
  return { ok: false, error: `没有这块屏：${want}（可选：${list.map((s) => s.id).join(' / ')}）` };
}

/**
 * 提示词里的「你现在看的是哪块屏」。
 * 照 buildWatchStateBlock / buildRecentSaidBlock 的样子做（同一类尾注块），
 * 没给名字就返回空串 —— 默认配置下提示词逐字节不变。
 */
export function buildSeeSourceBlock(name) {
  const label = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!label) return '';
  return ['【你在看哪块屏】', `- 你现在看的是：${label}`].join('\n');
}

/** 读一段响应体，带字节上限（对端是外部服务，不能无限往内存里灌）。 */
async function readBodyCapped(res, maxBytes) {
  const body = res.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        return null;   // 超限 = 判定失败，绝不截断后当成一张完整图喂给模型
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total);
}

/**
 * 从对端桥取一帧（代理 /api/see/shot?source=local）。
 * 错误文案里只有**源的名字**，不含 token、不含 url —— 这是给人看的一句话。
 * @returns {Promise<{ok:true, buffer:Buffer, contentType:string} | {ok:false, error:string}>}
 */
export async function fetchPeerShotBuffer(source, { timeoutMs = PEER_TIMEOUT_MS } = {}) {
  const src = source && typeof source === 'object' ? source : {};
  const label = String(src.name || src.id || '对端');
  if (String(src.kind) !== 'peer' || !src.url) return { ok: false, error: `「${label}」不是可代理的对端屏幕源` };
  const ms = Math.max(500, Math.min(Number(timeoutMs) || PEER_TIMEOUT_MS, 10000));
  const token = textIn(src.token, '');
  let res;
  try {
    res = await fetch(`${src.url}${PEER_SHOT_PATH}`, {
      method: 'GET',
      headers: token ? { 'x-console-token': token } : {},
      // redirect:'error' —— 配置里写的地址不该把请求带去别的地方（也免得把令牌带给第三方）
      redirect: 'error',
      signal: AbortSignal.timeout(ms)
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return { ok: false, error: `「${label}」取帧失败：${timedOut ? `${Math.round(ms / 1000)} 秒内没有响应` : (error?.cause?.code || error?.message || error)}` };
  }
  if (!res.ok) {
    // 不读成功响应以外的正文；但要把它放掉，否则连接不释放。
    try { await res.body?.cancel(); } catch {}
    return { ok: false, error: `「${label}」取帧失败：对端 HTTP ${res.status}` };
  }
  const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) {
    try { await res.body?.cancel(); } catch {}
    return { ok: false, error: `「${label}」取帧失败：对端返回的不是图片（content-type=${contentType || '空'}）` };
  }
  const buffer = await readBodyCapped(res, PEER_MAX_BYTES);
  if (buffer === null) return { ok: false, error: `「${label}」取帧失败：单帧超过 ${Math.round(PEER_MAX_BYTES / 1024 / 1024)} MB` };
  if (!buffer.length) return { ok: false, error: `「${label}」取帧失败：对端返回了空图` };
  return { ok: true, buffer, contentType };
}

/**
 * 对端是否活着。**只看 HTTP 状态**，不读图（只把 body 丢掉），3 秒硬超时。
 * 用 /api/see/shot?source=local 当探针：它天然证明「对端不但在线，而且真能出一帧」。
 *
 * 🔴 超时封顶 3 秒（PEER_PROBE_TIMEOUT_MS）：对端关机/拔网线时这里必须**快速**回
 *    `{alive:false}`，绝不能把主看屏循环或对话轮次拖住。调用方传更大的值也不放宽。
 */
export async function probePeerSource(source, { timeoutMs = PEER_TIMEOUT_MS } = {}) {
  const src = source && typeof source === 'object' ? source : {};
  const label = String(src.name || src.id || '对端');
  if (String(src.kind) !== 'peer' || !src.url) return { alive: false, detail: '不是对端屏幕源' };
  const ms = Math.max(500, Math.min(Number(timeoutMs) || PEER_TIMEOUT_MS, PEER_PROBE_TIMEOUT_MS));
  const token = textIn(src.token, '');
  try {
    const res = await fetch(`${src.url}${PEER_SHOT_PATH}`, {
      method: 'GET',
      headers: token ? { 'x-console-token': token } : {},
      redirect: 'error',
      signal: AbortSignal.timeout(ms)
    });
    const status = res.status;
    // 只读 status：正文立刻丢掉，别把一张 200 KB 的图拉进内存再扔。
    try { await res.body?.cancel(); } catch {}
    if (status === 200) return { alive: true, detail: '' };
    if (status === 401 || status === 403) return { alive: false, detail: `对端拒绝令牌（HTTP ${status}）：检查 sources 里的 token` };
    return { alive: false, detail: `对端 HTTP ${status}` };
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      alive: false,
      detail: timedOut ? `${Math.round(ms / 1000)} 秒内没有响应` : `连不上「${label}」：${error?.cause?.code || error?.message || error}`
    };
  }
}

/**
 * 把 config.json 里的 socialV2.see 归一化（缺字段/非法值一律回默认，且默认关闭）。
 * 注意 crop 在这里已经被 region 解析过 —— 下游只认 crop 一个字段。
 */
export function normalizeSeeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  // crop 只允许数字与冒号：它会被拼进 ffmpeg 的 -vf，绝不能让配置里的一段字符串变成别的滤镜。
  const crop = cleanCrop(src.crop, DEFAULT_SEE_CONFIG.crop);
  // regions 是 { 名字: 矩形 }。名字只留标识符形状，值必须过同一套正则。
  // 非法项**直接丢掉**（而不是替换成默认值）：写错要能看出来它没生效，不能悄悄抓另一块屏。
  const regions = {};
  if (src.regions && typeof src.regions === 'object' && !Array.isArray(src.regions)) {
    for (const [name, value] of Object.entries(src.regions)) {
      if (!/^[a-z][a-z0-9_-]{0,15}$/i.test(name)) continue;
      if (!isCrop(value)) {
        // 静默丢掉最坑：配了 left 却还是抓主屏，人会以为是抓取坏了。留一条日志说清是哪一项没过。
        // （crop 的那套正则不允许负号 —— 它是防注入的闸，不为了多屏坐标松它。）
        console.warn(`[see] regions.${name} 不是合法矩形（只允许 正整数:正整数:非负整数:非负整数），已忽略`);
        continue;
      }
      regions[name] = String(value).trim();
    }
  }
  // 拼错的 region（'mann' / 'Main ' 之外的花样）当没配，回落 main —— 抓主屏总比抓失败强。
  const regionRaw = String(src.region ?? '').trim().toLowerCase();
  // 2026-11-05：白名单放宽到「config regions 里实际定义的键」。
  //   原来是硬编码 REGION_NAMES=['main','left','right','custom']，导致 config 里写的 bottom
  //   选了也会被拒、静默回落 main（用户配了却永远不生效 —— 比报错更难查）。
  //   现在只要 regions 里真正有这个名字就认；REGION_NAMES 保留作兜底（custom 没有对应 crop 时靠它）。
  const knownRegions = new Set([...REGION_NAMES, ...Object.keys(regions)]);
  const region = knownRegions.has(regionRaw) ? regionRaw : DEFAULT_SEE_CONFIG.region;
  const resolvedCrop = resolveRegionCrop(region, regions, crop);

  // 窗口抓取：标题来自配置，**只当数据用**（见 WINDOW_PS_SCRIPT 上方的说明）。
  // 标题里的换行会让 FindWindow 永远匹配不上，也会污染日志，先压成空格再截断。
  const rawWindow = src.window && typeof src.window === 'object' && !Array.isArray(src.window) ? src.window : {};
  const windowTitle = String(rawWindow.title ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, WINDOW_TITLE_MAX);
  // 锁窗 hwnd：只接受 0 < n ≤ 2147483647 的整数；其它（负数/小数/非数字/NaN/0）一律回 0，
  // 不合法当没给，不抛错。hwnd 全程只作数值参数，绝不拼进任何脚本文本。
  const hwndRaw = Number(rawWindow.hwnd);
  const windowHwnd = Number.isInteger(hwndRaw) && hwndRaw > 0 && hwndRaw <= 2147483647 ? hwndRaw : 0;
  return {
    enabled: src.enabled === true,
    // 屏幕源：缺省/全非法 ⇒ 只有本机（与改动前一致）。token 在这里保留，出口处由
    // publicSeeSourceView 剥掉 —— 见文件里「屏幕源」那段。
    sources: normalizeSeeSources(src.sources),

    // crop 已经是「实际要抓的矩形」：regions/region 在归一时就折算好了。
    crop: resolvedCrop,
    region,
    regions,
    // 只有**显式 false** 才关 PrintWindow（写错值宁可走能抓遮挡的那条路）。
    window: {
      enabled: rawWindow.enabled === true,
      title: windowTitle,
      hwnd: windowHwnd,
      usePrintWindow: rawWindow.usePrintWindow !== false,
      // 只有**显式 true** 才开：写错值宁可不动，别悄悄改变原有的抓取源。
      autoEgo: rawWindow.autoEgo === true,
      // 同上：只有**显式 true** 才跟前台，写错值不行（跟随前台会改变抓取源，必须是主人的明确意图）。
      autoForeground: rawWindow.autoForeground === true
    },
    frames: intIn(src.frames, DEFAULT_SEE_CONFIG.frames, 1, 6),
    maxTokens: intIn(src.maxTokens, DEFAULT_SEE_CONFIG.maxTokens, 256, 4096),
    thinkingBudget: intIn(src.thinkingBudget, DEFAULT_SEE_CONFIG.thinkingBudget, 0, 8192),
    frameGapMs: intIn(src.frameGapMs, DEFAULT_SEE_CONFIG.frameGapMs, 0, 5000),
    timeoutMs: intIn(src.timeoutMs, DEFAULT_SEE_CONFIG.timeoutMs, 3000, 60000),
    ffmpegPath: textIn(src.ffmpegPath, ''),
    // 只有**显式 false** 才关；写错的字符串不当成关闭（宁可多留档，也不要静默不记）。
    keepShots: src.keepShots !== false,
    // 拼图同样只有**显式 false** 才关（写错字符串宁可当开着，也别静默退化成逐帧）。
    grid: src.grid !== false,
    shotsDir: textIn(src.shotsDir, ''),
    // 本地模型通道（见 DEFAULT_SEE_CONFIG.localBaseUrl 注释）：只有 http(s):// 开头才算配上。
    localBaseUrl: /^https?:\/\//.test(String(src.localBaseUrl ?? '')) ? String(src.localBaseUrl).replace(/\/+$/, '') : '',
    localModel: textIn(src.localModel, ''),
    // 抓屏后端：写错值回 auto（不因为配错后端就让陪看整条停掉）。
    captureMode: normalizeCaptureMode(src.captureMode, DEFAULT_SEE_CONFIG.captureMode),
    // null 是合法值（= 自动按 crop 映射）；写别的非法值同样回 null。
    monitorIdx: src.monitorIdx === null || src.monitorIdx === undefined || src.monitorIdx === ''
      ? null
      : (Number.isInteger(Number(src.monitorIdx)) && Number(src.monitorIdx) >= 0 && Number(src.monitorIdx) <= 15
        ? Number(src.monitorIdx)
        : null)
  };
}

/** 留档根目录：config.shotsDir > 环境变量 SEE_SHOTS_DIR > <项目根>/state/see-shots。 */
export function resolveSeeShotsDir(cfg = {}) {
  const configured = typeof cfg === 'string' ? cfg : textIn(cfg?.shotsDir, '');
  if (configured) return path.resolve(configured);
  // 环境变量只给验收/测试用（跑真抓帧时不往线上的 state/see-shots 里灌测试帧）。
  const fromEnv = textIn(process.env.SEE_SHOTS_DIR, '');
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(PROJECT_ROOT, 'state', SHOTS_DIR_NAME);
}

let wingetFfmpegCache;   // undefined=还没找过；null=没有；string=路径
/**
 * 找 winget 装的 ffmpeg 9.x（Gyan full build，带 `gfxcapture`）。
 * 先看 Links 里的符号链接，再看 Packages 下 Gyan.FFmpeg* 里的 ffmpeg-*\bin\ffmpeg.exe。
 * 找不到只回 null，不抛 —— 没装新版的机器照旧用仓库自带那份。
 */
export function findWingetFfmpeg() {
  if (wingetFfmpegCache !== undefined) return wingetFfmpegCache;
  wingetFfmpegCache = null;
  try {
    if (WINGET_LINKS_FFMPEG && fs.statSync(WINGET_LINKS_FFMPEG).isFile()) {
      wingetFfmpegCache = WINGET_LINKS_FFMPEG;
      return wingetFfmpegCache;
    }
  } catch {}
  try {
    const pkgs = fs.readdirSync(WINGET_PACKAGES_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^Gyan\.FFmpeg/i.test(d.name))
      .map((d) => path.join(WINGET_PACKAGES_DIR, d.name));
    for (const pkg of pkgs) {
      let subs = [];
      try { subs = fs.readdirSync(pkg, { withFileTypes: true }).filter((d) => d.isDirectory() && /^ffmpeg-/i.test(d.name)).map((d) => d.name).sort().reverse(); } catch {}
      for (const sub of subs) {
        const exe = path.join(pkg, sub, 'bin', 'ffmpeg.exe');
        try {
          if (fs.statSync(exe).isFile()) { wingetFfmpegCache = exe; return wingetFfmpegCache; }
        } catch {}
      }
    }
  } catch {}
  return wingetFfmpegCache;
}

/**
 * 解析要用哪一个 ffmpeg。
 * 顺序：显式参数 / FFMPEG_PATH > （未强制旧版时）winget 9.x > 仓库自带 > PATH 上的 ffmpeg。
 * `legacy:true` 或环境变量 SEE_FFMPEG_LEGACY=1 时跳过 winget（排障/回归用）。
 * 导出给 see-motion.js 共用：两处各写一份「找 ffmpeg」迟早会分叉。
 */
export function resolveFfmpeg(ffmpegPath, { legacy = false } = {}) {
  const explicit = textIn(ffmpegPath, '') || textIn(process.env.FFMPEG_PATH, '');
  if (explicit) return explicit;
  const forceLegacy = legacy === true || process.env.SEE_FFMPEG_LEGACY === '1';
  if (!forceLegacy) {
    const winget = findWingetFfmpeg();
    if (winget) return winget;
  }
  try {
    if (fs.statSync(DEFAULT_FFMPEG).isFile()) return DEFAULT_FFMPEG;
  } catch {}
  return 'ffmpeg';
}

function runProcess(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      // stderr 必须抓：ffmpeg 抓屏失败（被占用 / 显示设置变了）只有它能说清原因。
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: `ffmpeg 启动失败：${error?.message ?? error}`, stderr: '' });
      return;
    }
    let stderr = '';
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      settle({ ok: false, error: `ffmpeg 超时（${Math.round(timeoutMs / 1000)}s）`, stderr });
    }, timeoutMs);
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => settle({
      ok: false,
      error: error?.code === 'ENOENT'
        ? `找不到 ffmpeg（${cmd}）：设置 FFMPEG_PATH 或 config.json 的 socialV2.see.ffmpegPath`
        : `ffmpeg 不可用：${error?.message ?? error}`,
      stderr
    }));
    child.on('close', (code) => settle({ ok: code === 0, code, stderr }));
  });
}

// ── W46：抓屏能力探测（WGC 有没有） ─────────────────────────────────────────
/**
 * 收 stdout 的 ffmpeg 跑一次（`-filters` / `-version` 这种要读输出的探测专用）。
 * runProcess 只收 stderr，探测拿不到文本，所以这里单独一个 runner；同样带超时与优雅失败。
 * 可注入 `runner(cmd,args)` 供单测替换，避免测试真的去调 ffmpeg。
 */
function runCaptureProbe(cmd, args, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: `ffmpeg 启动失败：${error?.message ?? error}`, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      settle({ ok: false, error: `ffmpeg 探测超时（${Math.round(timeoutMs / 1000)}s）`, stdout, stderr });
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 262144) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => settle({ ok: false, error: `ffmpeg 不可用：${error?.message ?? error}`, stdout, stderr }));
    child.on('close', (code) => settle({ ok: code === 0, code, stdout, stderr }));
  });
}

/** 给单测/排障用：把某个 ffmpeg 的能力探测结果直接塞进缓存（传 null = 清掉）。 */
export function setCaptureCapabilities(ffmpegExe, caps) {
  const key = textIn(ffmpegExe, '');
  if (!key) return;
  if (caps === null) capabilityCache.delete(key);
  else capabilityCache.set(key, { at: Date.now(), caps: { ...(caps || {}) } });
}

/** 同步读缓存（MotionSampler.start 是同步 API，拿不到异步探测结果就用这份）。 */
export function getCachedCaptureCapabilities(ffmpegExe) {
  const hit = capabilityCache.get(textIn(ffmpegExe, ''));
  if (!hit) return null;
  if (Date.now() - hit.at > CAPABILITY_CACHE_MS) return null;
  return hit.caps;
}

/**
 * 探这个 ffmpeg 到底能干什么：`gfxcapture`（WGC）有没有、`ddagrab` 有没有、版本号。
 * 判据只用 `-filters` / `-version` 的真实输出，不看文件名里的版本号（改个名字就骗过去了）。
 * 结果按 exe 路径缓存 10 分钟；`force:true` 强制重探。
 * @returns {Promise<{ok:true, ffmpeg:string, gfxcapture:boolean, ddagrab:boolean, gdigrab:boolean, version:string, probedAt:number} | {ok:false, ffmpeg:string, error:string}>}
 */
export async function probeCaptureCapabilities(ffmpegExe, { force = false, timeoutMs = 6000, runner = runCaptureProbe } = {}) {
  const exe = resolveFfmpeg(ffmpegExe);
  const key = exe;
  const cached = capabilityCache.get(key);
  if (!force && cached && Date.now() - cached.at <= CAPABILITY_CACHE_MS) return { ok: true, ffmpeg: exe, ...cached.caps };
  const filters = await runner(exe, ['-hide_banner', '-filters'], timeoutMs);
  if (!filters?.ok) {
    const error = String(filters?.error ?? filters?.stderr ?? 'ffmpeg -filters 失败').trim().slice(0, 200);
    return { ok: false, ffmpeg: exe, error };
  }
  const filterText = String(filters.stdout ?? '');
  const version = await runner(exe, ['-hide_banner', '-version'], timeoutMs);
  const versionText = String(version?.stdout ?? '').split('\n')[0] ?? '';
  const caps = {
    // 用带空白的整词匹配，避免 `gfxcapture_buffer` 这类近名字段误判
    gfxcapture: /\bgfxcapture\b/.test(filterText),
    ddagrab: /\bddagrab\b/.test(filterText),
    gdigrab: /\bgdigrab\b/.test(filterText) || true,   // 任何 ffmpeg 都有 gdigrab，兜底用
    version: versionText.replace(/^ffmpeg version\s*/i, '').trim().slice(0, 80),
    probedAt: Date.now()
  };
  capabilityCache.set(key, { at: Date.now(), caps });
  return { ok: true, ffmpeg: exe, ...caps };
}

/**
 * captureMode 归一：只认 auto/wgc/gdi。`wgc` 表示「只肯用 WGC，不可用就报错」，
 * `auto` 表示「能用 WGC 就用，不能用就退回 gdigrab」，`gdi` 表示「不碰 WGC」。
 */
export function normalizeCaptureMode(value, fallback = 'auto') {
  const text = textIn(value, '').toLowerCase();
  // W51：bridge 的对外词汇是 gdigrab，see.js 内部只认 gdi；先归一再判白名单，
  // 否则 'gdigrab' 会被静默回退成 auto，抓取后端与配置对不上。
  const alias = text === 'gdigrab' ? 'gdi' : text;
  return CAPTURE_MODES.includes(alias) ? alias : fallback;
}

/** 同步探 WGC 可用性（给同步 API 用）：spawnSync 跑一次 -filters，结果进同一份缓存。 */
export function probeGfxcaptureSync(ffmpegExe, { timeoutMs = 6000 } = {}) {
  const exe = resolveFfmpeg(ffmpegExe);
  const cached = getCachedCaptureCapabilities(exe);
  if (cached) return cached;
  try {
    const out = execFileSync(exe, ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 });
    const caps = {
      gfxcapture: /\bgfxcapture\b/.test(out),
      ddagrab: /\bddagrab\b/.test(out),
      gdigrab: true,
      version: '',
      probedAt: Date.now()
    };
    capabilityCache.set(exe, { at: Date.now(), caps });
    return caps;
  } catch {
    return null;
  }
}

// ── 帧质量判据（黑帧 / 冻结帧） ─────────────────────────────────────────────
// 为什么要 ffmpeg 探一次：Node 没有内置 JPEG 解码，又**不许装新依赖**。
// 32×18 灰度下采样（area）每个采样点是那块区域的平均亮度，576 个数足够判断
// 「这一屏是不是黑的」，代价只有一次 JPEG 解码（~0.1~0.2 s，不碰 gdigrab）。
// 🔴 探不出来就返回 null，调用方按「没判黑」处理 —— 绝不把「测不了」当成「画面坏了」。
function probeFrameLuma(ffmpeg, file, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpeg, [
        '-hide_banner', '-loglevel', 'error',
        '-i', file,
        '-vf', `scale=${FRAME_PROBE_W}:${FRAME_PROBE_H}:flags=area,format=gray`,
        '-f', 'rawvideo', '-'
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      settle(null);
    }, Math.max(3000, Math.min(Number(timeoutMs) || 5000, 10000)));
    child.stdout?.on('data', (chunk) => {
      // 探针只该吐 576 字节；多余的丢掉，绝不无限涨内存。
      if (size < FRAME_PROBE_W * FRAME_PROBE_H * 4) { chunks.push(chunk); size += chunk.length; }
    });
    child.on('error', () => settle(null));
    child.on('close', (code) => {
      if (code !== 0) return settle(null);
      const buf = Buffer.concat(chunks);
      const n = FRAME_PROBE_W * FRAME_PROBE_H;
      if (buf.length < n) return settle(null);
      let sum = 0;
      let sq = 0;
      for (let i = 0; i < n; i += 1) {
        sum += buf[i];
        sq += buf[i] * buf[i];
      }
      const mean = sum / n;
      settle({ mean, variance: Math.max(0, sq / n - mean * mean) });
    });
  });
}

/**
 * 静止度指纹：把一帧压成 16×9 灰度缩略（144 字节）。
 * 与 probeFrameLuma 同一套做法（一次 JPEG 解码 + area 下采样），只是尺寸更小。
 * 🔴 判不出来一律返回 null：**绝不能**让"算不出指纹"变成"这一跳抓帧失败"。
 */
function probeFrameTiny(ffmpeg, file, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpeg, [
        '-hide_banner', '-loglevel', 'error',
        '-i', file,
        '-vf', `scale=${TINY_W}:${TINY_H}`,
        '-pix_fmt', 'gray',
        '-f', 'rawvideo', '-'
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(null);
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const need = TINY_W * TINY_H;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      settle(null);
    }, Math.max(2000, Math.min(Number(timeoutMs) || 5000, 10000)));
    child.stdout?.on('data', (chunk) => {
      if (size < need * 4) { chunks.push(chunk); size += chunk.length; }
    });
    child.on('error', () => settle(null));
    child.on('close', (code) => {
      if (code !== 0) return settle(null);
      const buf = Buffer.concat(chunks);
      if (buf.length < need) return settle(null);
      settle(Buffer.from(buf.subarray(0, need)));
    });
  });
}

/**
 * 注入帧（内存 buffer）也要能算静止度指纹：临时落一个文件交给 probeFrameTiny，读完立刻删。
 * 只有挂机探测会走这里（`opts.probeOnly`）：正常路径的帧本来就在磁盘上。
 * 🔴 算不出来一律 null，绝不抛 —— 探测失败不能把整轮陪看带崩。
 */
async function probeBufferTiny(ffmpeg, buf, timeoutMs) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  let file = '';
  try {
    file = path.join(os.tmpdir(), `see-tiny-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.jpg`);
    fs.writeFileSync(file, buf);
    return await probeFrameTiny(ffmpeg, file, timeoutMs);
  } catch {
    return null;
  } finally {
    if (file) { try { fs.unlinkSync(file); } catch {} }
  }
}

/** 帧文件 md5（冻结判定用）。读不出来返回空串 —— 空串不参与比较，避免把 IO 故障判成冻结。 */
function frameMd5(file) {
  try {
    return createHash('md5').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

/** 近乎全黑的画面：均值很低且几乎没有亮点（方差极小）。luma 为 null ⇒ 判不了，按「不黑」处理。 */
function isBlackFrame(luma) {
  if (!luma) return false;
  return luma.mean < BLACK_MEAN_MAX && luma.variance < BLACK_VAR_MAX;
}

/**
 * 整批帧质量记账（只记录、不回退）。
 * 整屏已经是最底层的源，没有「换一个源」可退；但「这一眼是黑屏/冻住了」必须留证据，
 * 否则事后翻留档只会以为她没认真看。
 */
async function auditFrames({ ffmpeg, files, timeoutMs }) {
  const blackFrames = [];
  const frozenFrames = [];
  let prevMd5 = '';
  let sameStreak = 0;
  let blackStreak = 0;
  let why = '';
  let index = 0;
  for (const item of Array.isArray(files) ? files : []) {
    index += 1;
    const md5 = frameMd5(item.file);
    if (isBlackFrame(await probeFrameLuma(ffmpeg, item.file, timeoutMs))) {
      blackStreak += 1;
      blackFrames.push(index);
      if (blackStreak >= BAD_STREAK_MIN && !why) why = 'black';
    } else {
      blackStreak = 0;
    }
    if (md5 !== '' && md5 === prevMd5) {
      sameStreak += 1;
      frozenFrames.push(index);
      if (sameStreak >= BAD_STREAK_MIN && !why) why = 'frozen';
    } else {
      sameStreak = 0;
    }
    prevMd5 = md5;
  }
  return { blackFrames, frozenFrames, why };
}

/** 临时工作目录：os.tmpdir()/qq-see-<时间戳>-<随机>，由 cleanupFrames 负责删。 */
function makeWorkDir() {
  const base = path.join(os.tmpdir(), `qq-see-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(base, { recursive: true });
  return base;
}

// ── 按窗口抓：PrintWindow(PW_RENDERFULLCONTENT) ─────────────────────────────
// 为什么不用 ffmpeg 的 `-i title=<标题>`：那条路是**抓屏幕上那块区域**，窗口被别的窗口挡住时
// 抓到的是遮挡物；最小化的窗口还会直接报 "Invalid properties"（实测本机 scrcpy 窗口）。
// 卡里明确要求「被遮挡时也抓得到窗口自己的内容」，只有 PrintWindow 做得到：
// 它让窗口自己把内容画到一个内存 DC 上，走的是窗口的绘制路径，与屏幕上有没有人压着无关。
//
// 实测（2026-11-04，本机 2560×1440 主屏）：
//   · Notepad / Chrome / Edge / 控制台：内容完整，字迹清晰，被 Chrome 完全盖住时抓到的仍是它自己；
//   · 一次调用约 0.5~0.7 s（大头是 Add-Type 现场编译 C#，截图本身约 0.1 s）；
//   · 最小化窗口拿不到（IsIconic ⇒ 直接判失败，交给调用方退回整屏）。
//
// 🔴 安全：窗口标题来自配置，**一个字都不拼进脚本**。
//    脚本是这一段常量；标题 / 输出路径 / 尺寸全部走 PowerShell 的**环境变量**传进去。
//    这比「单引号双写转义」更彻底：环境变量的值对 PowerShell 来说只是数据，永远不会被当成代码解析
//    （拼字符串再转义，只要转义规则想漏一处就是注入）。标题另外还压掉了换行并截断到 200 字。
const WINDOW_PS_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class SeeWin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public class Item {
    public long hwnd; public string title; public int w; public int h;
    public int x; public int y;
    public bool minimized; public bool tool; public bool visible; public uint pid;
  }
  public static List<Item> All() {
    var list = new List<Item>();
    EnumWindows((h, l) => {
      var sb = new StringBuilder(1024);
      GetWindowTextW(h, sb, 1024);
      string t = sb.ToString();
      if (t.Length == 0) return true;
      RECT r; GetWindowRect(h, out r);
      var it = new Item();
      it.hwnd = h.ToInt64();
      it.title = t;
      it.w = r.Right - r.Left;
      it.h = r.Bottom - r.Top;
      it.x = r.Left;
      it.y = r.Top;
      it.minimized = IsIconic(h);
      it.visible = IsWindowVisible(h);
      it.tool = ((GetWindowLongW(h, -20) & 0x80) != 0);
      uint pid; GetWindowThreadProcessId(h, out pid);
      it.pid = pid;
      list.Add(it);
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
'@

$mode = $env:SEE_WIN_MODE
$title = $env:SEE_WIN_TITLE
$outPath = $env:SEE_WIN_OUT
$wantW = 1280
if ($env:SEE_WIN_WIDTH) { $wantW = [int]$env:SEE_WIN_WIDTH }
if ($wantW -lt 320) { $wantW = 320 }

$all = [SeeWin]::All()

if ($mode -eq 'list') {
  $rows = @()
  foreach ($it in $all) {
    if (-not $it.visible) { continue }
    if ($it.tool) { continue }
    if ($it.title.Trim().Length -eq 0) { continue }
    $pname = ''
    try { $pname = (Get-Process -Id $it.pid -ErrorAction Stop).ProcessName } catch {}
    $rows += @{ hwnd = $it.hwnd; title = $it.title; process = $pname; w = $it.w; h = $it.h; x = $it.x; y = $it.y; minimized = $it.minimized }
  }
  if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($rows) -Compress -Depth 4 }
  exit 0
}

if ($mode -eq 'fg') {
  $h = [SeeWin]::GetForegroundWindow()
  if ($h -eq [IntPtr]::Zero) {
    @{ ok = $false; reason = 'no-foreground'; error = '拿不到前台窗口' } | ConvertTo-Json -Compress
    exit 0
  }
  $sb = New-Object System.Text.StringBuilder 1024
  [void][SeeWin]::GetWindowTextW($h, $sb, 1024)
  $fgTitle = $sb.ToString()
  $r = New-Object SeeWin+RECT
  [void][SeeWin]::GetWindowRect($h, [ref]$r)
  $fgW = $r.Right - $r.Left
  $fgH = $r.Bottom - $r.Top
  $fgMin = [SeeWin]::IsIconic($h)
  $fgTool = (([SeeWin]::GetWindowLongW($h, -20)) -band 0x80) -ne 0
  $fgPid = 0
  [void][SeeWin]::GetWindowThreadProcessId($h, [ref]$fgPid)
  $fgProc = ''
  try { $fgProc = (Get-Process -Id $fgPid -ErrorAction Stop).ProcessName } catch {}
  @{ ok = $true; hwnd = $h.ToInt64(); title = $fgTitle; w = $fgW; h = $fgH; minimized = $fgMin; tool = $fgTool; process = $fgProc } | ConvertTo-Json -Compress
  exit 0
}

if ($mode -eq 'monitors') {
  # W46：列显示器（给 gfxcapture 的 monitor_idx 做映射用）。
  # 顺序必须与 gfxcapture / WGC 的枚举顺序一致 —— 2026-11-23 实测 [Screen]::AllScreens 的
  #   0/1/2 正好等于 gfxcapture 的 monitor_idx（0=1920×1080、1=左 2560、2=主 2560）。
  Add-Type -AssemblyName System.Windows.Forms
  $rows = @()
  $i = 0
  foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
    $b = $s.Bounds
    $rows += @{ index = $i; device = $s.DeviceName; x = $b.X; y = $b.Y; w = $b.Width; h = $b.Height; primary = [bool]$s.Primary }
    $i++
  }
  if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($rows) -Compress -Depth 4 }
  exit 0
}

if ($mode -eq 'monitors') {
  # W46：列显示器（给 gfxcapture 的 monitor_idx 做映射用）。
  # 顺序必须与 gfxcapture / WGC 的枚举顺序一致 —— 2026-11-23 实测 [Screen]::AllScreens 的
  #   0/1/2 正好等于 gfxcapture 的 monitor_idx（0=1920×1080、1=左 2560、2=主 2560）。
  Add-Type -AssemblyName System.Windows.Forms
  $rows = @()
  $i = 0
  foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
    $b = $s.Bounds
    $rows += @{ index = $i; device = $s.DeviceName; x = $b.X; y = $b.Y; w = $b.Width; h = $b.Height; primary = [bool]$s.Primary }
    $i++
  }
  if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($rows) -Compress -Depth 4 }
  exit 0
}

# 选窗口：先精确（区分大小写）→ 精确（不分大小写）→ 子串；
# 同名多窗口时优先「可见 + 未最小化 + 面积大」的那个（同名的隐藏影子窗口在 Windows 上很常见）。
$exact = @($all | Where-Object { $_.title -ceq $title })
if ($exact.Count -eq 0) { $exact = @($all | Where-Object { $_.title -eq $title }) }
if ($exact.Count -eq 0) { $exact = @($all | Where-Object { $_.title.IndexOf($title, [StringComparison]::OrdinalIgnoreCase) -ge 0 }) }
$cands = @($exact | Where-Object { -not $_.tool })
if ($cands.Count -eq 0) { $cands = $exact }
$ordered = @($cands | Sort-Object -Property @{ Expression = { if ($_.visible -and -not $_.minimized -and $_.w -gt 0 -and $_.h -gt 0) { 0 } else { 1 } } }, @{ Expression = { $_.w * $_.h }; Descending = $true })
if ($ordered.Count -eq 0) {
  @{ ok = $false; reason = 'not-found'; error = "找不到窗口：$title" } | ConvertTo-Json -Compress
  exit 0
}
$w0 = $ordered[0]
if ($w0.minimized) {
  @{ ok = $false; reason = 'minimized'; title = $w0.title; error = '窗口已最小化，抓不到内容' } | ConvertTo-Json -Compress
  exit 0
}
if ($w0.w -le 0 -or $w0.h -le 0) {
  @{ ok = $false; reason = 'bad-rect'; title = $w0.title; error = '窗口矩形无效' } | ConvertTo-Json -Compress
  exit 0
}

$sw = [System.Diagnostics.Stopwatch]::StartNew()
# 1 = PW_CLIENTONLY 不要；2 = PW_RENDERFULLCONTENT，DirectX/硬件加速窗口靠它才能画出内容
$bmp = New-Object System.Drawing.Bitmap($w0.w, $w0.h, [System.Drawing.Imaging.PixelFormat]::Format32bppRgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [SeeWin]::PrintWindow([IntPtr]$w0.hwnd, $hdc, 2)
$g.ReleaseHdc($hdc)
$g.Dispose()
if (-not $ok) {
  # 老程序只认 flag=0；再试一次，两次都失败才判失败
  $g2 = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc2 = $g2.GetHdc()
  $ok = [SeeWin]::PrintWindow([IntPtr]$w0.hwnd, $hdc2, 0)
  $g2.ReleaseHdc($hdc2)
  $g2.Dispose()
}

# 全黑检测：24×24 网格采样，一个非黑点都没有 ⇒ 这张图没内容（受保护内容/硬件加速窗口常见）。
# 采样而不是全量 GetPixel：全量 300 万点要几秒，采样 600 点只要几十毫秒，判据足够用。
$nonBlack = 0
$stepX = [Math]::Max(1, [int]($w0.w / 24))
$stepY = [Math]::Max(1, [int]($w0.h / 24))
for ($y = 0; $y -lt $w0.h; $y += $stepY) {
  for ($x = 0; $x -lt $w0.w; $x += $stepX) {
    $c = $bmp.GetPixel($x, $y)
    if ($c.R -ne 0 -or $c.G -ne 0 -or $c.B -ne 0) { $nonBlack++ }
  }
}
if ($nonBlack -eq 0) {
  $bmp.Dispose()
  @{ ok = $false; reason = 'blank'; title = $w0.title; error = '窗口内容全黑（可能是硬件加速或受保护内容）' } | ConvertTo-Json -Compress
  exit 0
}

# 缩放：只缩不放，宽 = wantW（与整屏那条路的 scale=1280:-1 同义，控制传输体积）
$scale = [Math]::Min(1.0, $wantW / [double]$w0.w)
$tw = [int][Math]::Round($w0.w * $scale)
$th = [int][Math]::Round($w0.h * $scale)
if ($tw -lt 2) { $tw = 2 }
if ($th -lt 2) { $th = 2 }
$dst = New-Object System.Drawing.Bitmap($tw, $th, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
$dg = [System.Drawing.Graphics]::FromImage($dst)
$dg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$dg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$dg.DrawImage($bmp, 0, 0, $tw, $th)
$dg.Dispose()
$bmp.Dispose()

$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
$ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [int64]85)
$dst.Save($outPath, $codec, $ep)
$dst.Dispose()

@{ ok = $true; file = $outPath; title = $w0.title; hwnd = $w0.hwnd; srcW = $w0.w; srcH = $w0.h; outW = $tw; outH = $th; ms = $sw.ElapsedMilliseconds } | ConvertTo-Json -Compress
`;

/**
 * 列显示器的独立脚本（W46）：只加载 WinForms 的 Screen，不编译 SeeWin 那一坨 C#。
 * 为什么单开一份：那段 `Add-Type -TypeDefinition` 在本机安全软件策略下会被拒
 * （"客户端没有所需的特权"），而列显示器只需要 Screen 的 Bounds，没必要为它冒这个险。
 * 输出顺序 = gfxcapture 的 monitor_idx 顺序（2026-11-24 实测三方一致）。
 */
const MONITOR_PS_SCRIPT = `Add-Type -AssemblyName System.Windows.Forms
$rows = @()
$i = 0
foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
  $b = $s.Bounds
  $rows += @{ index = $i; device = $s.DeviceName; x = $b.X; y = $b.Y; w = $b.Width; h = $b.Height; primary = [bool]$s.Primary }
  $i++
}
if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($rows) -Compress -Depth 4 }
`;

function writeMonitorScript(dir) {
  const file = path.join(dir, 'see-monitor.ps1');
  fs.writeFileSync(file, `\ufeff${MONITOR_PS_SCRIPT}`, 'utf8');
  return file;
}

/**
 * 轻量列窗口（W46，给 WGC 找 hwnd 用）：只用 `Get-Process` 的 MainWindowHandle/MainWindowTitle，
 * 不编译任何 C#。WINDOW_PS_SCRIPT 那份 SeeWin（EnumWindows 封装）在部分安全软件策略下
 * 会被拒（"客户端没有所需的特权"），而找 hwnd 这个动作只值一条 Get-Process。
 * 代价：拿不到「最小化/工具条/精确 rect」，但 WGC 只需要 hwnd，够用。
 */
const HWND_PS_SCRIPT = `$rows = @()
foreach ($p in Get-Process) {
  if ($p.MainWindowHandle -eq 0) { continue }
  if (-not $p.MainWindowTitle) { continue }
  $rows += @{ hwnd = [int64]$p.MainWindowHandle; title = $p.MainWindowTitle; process = $p.ProcessName; w = 0; h = 0; minimized = $false }
}
if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($rows) -Compress -Depth 4 }
`;

function writeHwndScript(dir) {
  const file = path.join(dir, 'see-hwnd.ps1');
  fs.writeFileSync(file, `\ufeff${HWND_PS_SCRIPT}`, 'utf8');
  return file;
}

/**
 * 轻量列窗口（W46，给 WGC 找 hwnd 用）：只用 `Get-Process` 的 MainWindowHandle/MainWindowTitle，
 * 不编译任何 C#。WINDOW_PS_SCRIPT 那份 SeeWin（EnumWindows 封装）在部分安全软件策略下
 * 会被拒（"客户端没有所需的特权"），而找 hwnd 这个动作只值一条 Get-Process。
 * 代价：拿不到「最小化/工具条/精确 rect」，但 WGC 只需要 hwnd，够用。
 */

/**
 * 列显示器的独立脚本（W46）：只加载 WinForms 的 Screen，不编译 SeeWin 那一坨 C#。
 * 为什么单开一份：那段 `Add-Type -TypeDefinition` 在本机安全软件策略下会被拒
 * （"客户端没有所需的特权"），而列显示器只需要 Screen 的 Bounds，没必要为它冒这个险。
 * 输出顺序 = gfxcapture 的 monitor_idx 顺序（2026-11-24 实测三方一致）。
 */

/**
 * 把上面那段常量写成 .ps1。**必须带 BOM**：PowerShell 5.1 用 -File 读脚本时按 ANSI 解码，
 * 不带 BOM 的话脚本里的中文注释和中文错误文案会变成乱码（实测）。
 */
function writeWindowScript(dir) {
  const file = path.join(dir, 'see-window.ps1');
  fs.writeFileSync(file, `\ufeff${WINDOW_PS_SCRIPT}`, 'utf8');
  return file;
}

// 系统固定 PowerShell 路径（Windows PowerShell 5.1）；PATH 上解析不到时的兜底。
const WIN_PS_FALLBACK_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
let _psExeCache = '';

/** 探测单个候选可执行是否可用：固定路径看文件存在，PATH 命令用 execFileSync 探退出码。 */
function probePsExe(exe) {
  if (/^[A-Za-z]:\\/.test(exe)) {
    try { return fs.existsSync(exe); } catch { return false; }
  }
  try {
    execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      encoding: 'utf8', windowsHide: true, stdio: 'ignore', timeout: 2000
    });
    return true;
  } catch { return false; }
}

/**
 * 解析可用的 PowerShell 可执行文件（W65 补）：
 *   SEE_POWERSHELL 环境变量（存在即用）→ PATH 上的 powershell（探退出码）
 *   → 系统固定路径 WindowsPowerShell v1.0（存在才用）→ pwsh。
 * 都找不到返回 ''，调用方保留既有「找不到 powershell」错误语义。结果进程内缓存。
 */
function resolvePowerShellExe() {
  const envPs = String(process.env.SEE_POWERSHELL ?? '').trim();
  if (envPs) return envPs;
  if (_psExeCache) return _psExeCache;
  for (const cand of ['powershell', WIN_PS_FALLBACK_EXE, 'pwsh']) {
    if (probePsExe(cand)) { _psExeCache = cand; return cand; }
  }
  _psExeCache = '';
  return '';
}

/** 跑一次 powershell（固定脚本 + 环境变量参数）。stdout 只收那一行 JSON。 */
function runPowerShell(scriptFile, env, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    const psExe = resolvePowerShellExe();
    if (!psExe) {
      resolve({ ok: false, error: '找不到 powershell（系统没有 Windows PowerShell）' });
      return;
    }
    try {
      child = spawn(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], {
        windowsHide: true,           // 不弹黑框（陪看是后台每 15 秒一次，弹窗会打断主人）
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...env }
      });
    } catch (error) {
      resolve({ ok: false, error: `启动 powershell 失败：${error?.message ?? error}` });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      settle({ ok: false, error: `powershell 超时（${Math.round(timeoutMs / 1000)}s）` });
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 65536) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => settle({
      ok: false,
      error: error?.code === 'ENOENT' ? '找不到 powershell（系统没有 Windows PowerShell）' : `powershell 不可用：${error?.message ?? error}`
    }));
    child.on('close', (code) => {
      if (code !== 0) {
        settle({ ok: false, error: `powershell 退出码 ${code}：${stderr.trim().slice(0, MAX_STDERR_CHARS)}` });
        return;
      }
      settle({ ok: true, stdout, stderr });
    });
  });
}

/** 解析 powershell 吐的那行 JSON；解析不出来就把 stderr 一起带回去（方便查为什么）。 */
function parsePsJson(run) {
  if (!run.ok) return { ok: false, error: run.error };
  const text = String(run.stdout ?? '').trim();
  if (!text) return { ok: false, error: `powershell 没有输出${run.stderr ? `：${String(run.stderr).trim().slice(0, MAX_STDERR_CHARS)}` : ''}` };
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: `powershell 输出不是 JSON：${text.slice(0, MAX_STDERR_CHARS)}` };
  }
}

/**
 * PrintWindow 抓一帧。**能抓到被遮挡窗口自己的内容**（这是选它的唯一理由）。
 * @returns {Promise<{ok:true, outW:number, outH:number, title:string} | {ok:false, error:string, reason?:string}>}
 */
async function captureWindowByPrintWindow({ title, out, scriptFile, timeoutMs }) {
  const run = await runPowerShell(scriptFile, {
    SEE_WIN_MODE: 'shot',
    SEE_WIN_TITLE: String(title ?? ''),
    SEE_WIN_OUT: String(out ?? ''),
    SEE_WIN_WIDTH: String(FRAME_WIDTH)
  }, Math.max(3000, Math.min(timeoutMs || WINDOW_PS_TIMEOUT_MS, WINDOW_PS_TIMEOUT_MS)));
  const json = parsePsJson(run);
  if (json.ok === true) {
    return { ok: true, outW: Number(json.outW) || 0, outH: Number(json.outH) || 0, title: String(json.title ?? title) };
  }
  return { ok: false, error: String(json.error ?? '抓窗口失败'), reason: String(json.reason ?? '') };
}

/**
 * 兜底 A：ffmpeg 的 `-i title=<标题>`（抓屏幕上那块区域）。
 * 🔴 它**做不到**「不被遮挡」——只作为 PrintWindow 拿不到内容时的降级（例如硬件加速窗口没被挡住时）。
 * 标题是 spawn 的 argv 里的一项，不经过 shell，因此没有命令注入面。
 */
async function captureWindowByGdigrab({ ffmpeg, title, out, timeoutMs }) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'gdigrab', '-framerate', '10', '-i', `title=${title}`,
    '-frames:v', '1',
    '-vf', `scale=${FRAME_WIDTH}:-1`,
    '-q:v', '5',
    out
  ];
  const run = await runProcess(ffmpeg, args, Math.min(timeoutMs || WINDOW_PS_TIMEOUT_MS, 20000));
  // 2026-11-22：这一路同样会撞 `error 5` / `does not contain any stream`（UAC 提示、锁屏、
  //   安全桌面前台，或窗口已最小化被 gdigrab 判成无效矩形）。错误照原样报，另附一句排查方向，
  //   免得调用方只看到一句 ffmpeg 原文不知道该往哪查。
  const stderrText = String(run.stderr || '').trim().slice(0, MAX_STDERR_CHARS);
  const accessDenied = /error 5|Access is denied|does not contain any stream/i.test(stderrText);
  if (!run.ok) {
    return {
      ok: false,
      error: `gdigrab 抓窗口失败：${run.error || `退出码 ${run.code}：${stderrText}`}${accessDenied ? '（桌面访问被拒：检查是否锁屏 / UAC 提示占住前台 / 窗口已最小化；整屏可退 PrintWindow 或 CopyFromScreen）' : ''}`
    };
  }
  return { ok: true };
}

/**
 * W46 主路：ffmpeg 的 `gfxcapture`（Windows Graphics Capture）按 hwnd 抓窗口。
 * 与 PrintWindow 的差别：PrintWindow 抓的是窗口自己重绘的内容，GPU 合成 / 网页全屏会回黑；
 *   WGC 抓的是 DWM 真正合成出来的画面，Chrome 全屏也能出图（2026-11-24 实测 hwnd 抓 Chrome 成功）。
 * 抓不到只回失败原因，由 captureWindowBatch 决定退 PrintWindow / gdigrab。
 */
async function captureWindowByGfxcapture({ ffmpeg, hwnd, out, timeoutMs }) {
  const built = buildGfxcaptureArgs({ target: 'window', hwnd, out, width: FRAME_WIDTH });
  if (!built.ok) return { ok: false, error: `gfxcapture 参数不合法：${built.error}` };
  const run = await runProcess(ffmpeg, built.args, Math.min(Number(timeoutMs) || WINDOW_PS_TIMEOUT_MS, 20000));
  if (!run.ok || !frameHasBytes(out)) {
    const stderrText = String(run.stderr || '').trim().slice(0, MAX_STDERR_CHARS);
    return {
      ok: false,
      error: run.ok
        ? 'gfxcapture 抓窗口产出空文件'
        : `gfxcapture 抓窗口失败：${run.error || `退出码 ${run.code}${stderrText ? `：${stderrText}` : ''}`}`
    };
  }
  return { ok: true, backend: 'wgc' };
}

/**
 * 轻量列窗口（W46）：只走 Get-Process，不编译 C#，给 WGC 找 hwnd 用。
 * @returns {Promise<{ok:true, windows:Array<{hwnd:number,title:string,process:string}>} | {ok:false, error:string}>}
 */
export async function listWindowsLite({ timeoutMs = WINDOW_PS_TIMEOUT_MS } = {}) {
  let dir = '';
  try {
    dir = makeWorkDir();
  } catch (error) {
    return { ok: false, error: `建临时目录失败：${error?.message ?? error}` };
  }
  try {
    const scriptFile = writeHwndScript(dir);
    const run = await runPowerShell(scriptFile, {}, Math.max(3000, Math.min(Number(timeoutMs) || WINDOW_PS_TIMEOUT_MS, WINDOW_PS_TIMEOUT_MS)));
    const json = parsePsJson(run);
    if (!run.ok) return { ok: false, error: json.error ?? run.error ?? '列窗口失败' };
    const rows = Array.isArray(json) ? json : [json];
    return {
      ok: true,
      windows: rows.map((row) => ({
        hwnd: Number(row?.hwnd) || 0,
        title: String(row?.title ?? ''),
        process: String(row?.process ?? '')
      })).filter((row) => row.hwnd > 0 && row.title !== '')
    };
  } finally {
    cleanupFrames([], dir);
  }
}

/**
 * 按标题找 hwnd（WGC 要 hwnd，PrintWindow 那条路只要标题）。
 * 匹配口径与 PowerShell 侧一致：精确（区分大小写）→ 精确（不分）→ 子串；多个取面积最大且未最小化的。
 * @returns {Promise<{ok:true, hwnd:number, title:string} | {ok:false, error:string}>}
 */
export async function resolveWindowHwndByTitle(title, { timeoutMs = WINDOW_PS_TIMEOUT_MS } = {}) {
  const want = String(title ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!want) return { ok: false, error: '标题为空' };
  // W46：先走轻量 Get-Process（不依赖 C# 编译），失败再用老的 SeeWin 列表兜底
  let listed = await listWindowsLite({ timeoutMs });
  if (!listed.ok) listed = await listWindows({ timeoutMs });
  if (!listed.ok) return { ok: false, error: `列窗口失败：${listed.error}` };
  const all = listed.windows || [];
  const tiers = [
    all.filter((w) => w.title === want),
    all.filter((w) => w.title.toLowerCase() === want.toLowerCase()),
    all.filter((w) => w.title.toLowerCase().includes(want.toLowerCase()))
  ];
  for (const tier of tiers) {
    const usable = tier.filter((w) => w.hwnd > 0 && w.minimized !== true);
    if (!usable.length) continue;
    const best = usable.reduce((a, b) => ((b.w * b.h) > (a.w * a.h) ? b : a), usable[0]);
    return { ok: true, hwnd: best.hwnd, title: best.title };
  }
  return { ok: false, error: `找不到可用窗口：${want}` };
}

/**
 * 列出「现在有哪些窗口可选」（给面板/她查用，不参与抓屏）。
 * 只回可见、非工具条、有标题的窗口；最小化的也列出来（带上 minimized:true），
 * 因为「为什么抓不到」这个问题的答案往往就是它被最小化了。
 * @returns {Promise<{ok:true, windows:Array<{title:string, process:string, hwnd:number, w:number, h:number, minimized:boolean}>} | {ok:false, error:string}>}
 */
export async function listWindows({ timeoutMs = WINDOW_PS_TIMEOUT_MS } = {}) {
  let dir = '';
  try {
    dir = makeWorkDir();
  } catch (error) {
    return { ok: false, error: `建临时目录失败：${error?.message ?? error}` };
  }
  try {
    const scriptFile = writeWindowScript(dir);
    const run = await runPowerShell(scriptFile, { SEE_WIN_MODE: 'list' }, Math.max(3000, Math.min(Number(timeoutMs) || WINDOW_PS_TIMEOUT_MS, WINDOW_PS_TIMEOUT_MS)));
    const json = parsePsJson(run);
    if (!run.ok) return { ok: false, error: json.error ?? run.error ?? '列窗口失败' };
    const rows = Array.isArray(json) ? json : [];
    return {
      ok: true,
      windows: rows.map((row) => ({
        title: String(row?.title ?? ''),
        process: String(row?.process ?? ''),
        hwnd: Number(row?.hwnd) || 0,
        w: Number(row?.w) || 0,
        h: Number(row?.h) || 0,
        x: Number(row?.x) || 0,
        y: Number(row?.y) || 0,
        minimized: row?.minimized === true
      })).filter((row) => row.title !== '')
    };
  } finally {
    cleanupFrames([], dir);
  }
}

/**
 * 列显示器（虚拟桌面坐标），顺序与 gfxcapture 的 `monitor_idx` 对齐。
 * 走**独立**的 monitor 脚本（只 Add-Type System.Windows.Forms，不编译 C#）：
 *   WINDOW_PS_SCRIPT 里那段 SeeWin 的 Add-Type -TypeDefinition 在部分安全软件环境下会被
 *   拒（"客户端没有所需的特权"），而列显示器不需要那些 Win32 封装。
 * 缓存 1 分钟（拔插/改分辨率后自动刷新）。
 * @returns {Promise<{ok:true, monitors:Array<{index:number, device:string, x:number, y:number, w:number, h:number, primary:boolean}>} | {ok:false, error:string}>}
 */
export async function listMonitors({ timeoutMs = WINDOW_PS_TIMEOUT_MS, force = false } = {}) {
  if (!force && monitorCache.monitors.length && Date.now() - monitorCache.at <= MONITOR_CACHE_MS) {
    return { ok: true, monitors: monitorCache.monitors };
  }
  let dir = '';
  try {
    dir = makeWorkDir();
  } catch (error) {
    return { ok: false, error: `建临时目录失败：${error?.message ?? error}` };
  }
  try {
    const scriptFile = writeMonitorScript(dir);
    const run = await runPowerShell(scriptFile, {}, Math.max(3000, Math.min(Number(timeoutMs) || WINDOW_PS_TIMEOUT_MS, WINDOW_PS_TIMEOUT_MS)));
    const json = parsePsJson(run);
    if (!run.ok) return { ok: false, error: json.error ?? run.error ?? '列显示器失败' };
    const rows = Array.isArray(json) ? json : [json];
    const monitors = rows.map((row, i) => ({
      index: Number(row?.index ?? i) || 0,
      device: String(row?.device ?? ''),
      x: Number(row?.x) || 0,
      y: Number(row?.y) || 0,
      w: Number(row?.w) || 0,
      h: Number(row?.h) || 0,
      primary: row?.primary === true
    })).filter((m) => m.w > 0 && m.h > 0).sort((a, b) => a.index - b.index);
    if (!monitors.length) return { ok: false, error: '没枚举到显示器' };
    monitorCache = { at: Date.now(), monitors };
    return { ok: true, monitors };
  } finally {
    cleanupFrames([], dir);
  }
}

/**
 * 同步版列显示器（MotionSampler.start 是同步 API，只能同步拿）。
 * 用 `powershell -Command` 内联跑，不走脚本文件；失败回 null，调用方自己决定兜底。
 */
export function listMonitorsSync({ timeoutMs = 6000 } = {}) {
  if (monitorCache.monitors.length && Date.now() - monitorCache.at <= MONITOR_CACHE_MS) return monitorCache.monitors;
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$o=@();$i=0;',
    'foreach($s in [System.Windows.Forms.Screen]::AllScreens){$b=$s.Bounds;$o+=[pscustomobject]@{index=$i;device=$s.DeviceName;x=$b.X;y=$b.Y;w=$b.Width;h=$b.Height;primary=[bool]$s.Primary};$i++};',
    'ConvertTo-Json -InputObject @($o) -Compress'
  ].join(' ');
  const psExe = resolvePowerShellExe();
  if (!psExe) return null;
  try {
    const out = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 262144 });
    const parsed = JSON.parse(String(out).trim() || '[]');
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const monitors = rows.map((row, i) => ({
      index: Number(row?.index ?? i) || 0,
      device: String(row?.device ?? ''),
      x: Number(row?.x) || 0,
      y: Number(row?.y) || 0,
      w: Number(row?.w) || 0,
      h: Number(row?.h) || 0,
      primary: row?.primary === true
    })).filter((m) => m.w > 0 && m.h > 0).sort((a, b) => a.index - b.index);
    if (!monitors.length) return null;
    monitorCache = { at: Date.now(), monitors };
    return monitors;
  } catch {
    return null;
  }
}

/**
 * 把 crop（可能是 'full' 哨兵或合法矩形）解析成下游可用的真实矩形。
 * 🔴 'full' 哨兵绝不允许直接进 ffmpeg 的 crop= / CROP_RE：这里按显示器布局算整块
 *    虚拟桌面外接矩形；枚举不到显示器时回 null，由调用方如实失败，绝不静默退整屏。
 * @returns {{w:number,h:number,x:number,y:number}|null}
 */
export function computeSeeCaptureRect(crop, monitors = []) {
  if (String(crop ?? '').trim() === 'full') {
    const list = Array.isArray(monitors) ? monitors.filter((m) => dimW(m) > 0 && dimH(m) > 0) : [];
    if (!list.length) return null;
    const origin = virtualOrigin(list);
    const right = Math.max(...list.map((m) => dimX(m) + dimW(m)));
    const bottom = Math.max(...list.map((m) => dimY(m) + dimH(m)));
    return { w: right - origin.x, h: bottom - origin.y, x: 0, y: 0 };
  }
  return parseSeeCropRect(crop);
}

/** 'full' 哨兵 → 真实虚拟桌面矩形串；合法矩形原样返回；其它非法回 null（交给既有闸口拒绝）。 */
async function resolveCropString(crop) {
  if (isCrop(crop)) return String(crop).trim();
  if (String(crop ?? '').trim() === 'full') {
    const mon = await listMonitors();
    if (!mon.ok) return null;
    const rect = computeSeeCaptureRect('full', mon.monitors);
    if (!rect) return null;
    return `${rect.w}:${rect.h}:${rect.x}:${rect.y}`;
  }
  return null;
}

/** 可选捕获目标类型（OBS 式：单块显示器 / 锁定窗口）。 */
export const SEE_TARGET_KINDS = Object.freeze(['monitor', 'window']);

function windowTargetRect(win) {
  const x = Math.max(0, Number(win?.x) || 0);
  const y = Math.max(0, Number(win?.y) || 0);
  const w = Math.max(0, Number(win?.w ?? win?.width) || 0);
  const h = Math.max(0, Number(win?.h ?? win?.height) || 0);
  return { x, y, w, h };
}

// 显示器/窗口矩形取值统一口径：兼容内部 w/h 与公共字段 width/height 两套名字。
const dimW = (m) => Number(m?.w ?? m?.width) || 0;
const dimH = (m) => Number(m?.h ?? m?.height) || 0;
const dimX = (m) => Number(m?.x) || 0;
const dimY = (m) => Number(m?.y) || 0;

/**
 * 纯函数：把请求里的目标参数归一化成「单块屏 / 单个窗口」的命中结果。
 * 🔴 monitor 路径 crop 恒为那块屏的矩形，绝不把多块屏拼成一张；
 *    window 路径 hwnd 精确 → 标题精确 → 标题包含（忽略大小写），都命中不了就 ok:false，
 *    绝不静默退成整屏。
 * @returns {ok:true, targetKind, monitorIndex, hwnd, windowTitle, name, crop} | {ok:false, error}
 */
export function resolveSeeTarget({ targetKind = 'monitor', monitorIndex = null, windowTitle = '', hwnd = 0 } = {}, { monitors = [], windows = [] } = {}) {
  const kind = targetKind === 'window' ? 'window' : 'monitor';
  if (kind === 'window') {
    const all = Array.isArray(windows) ? windows : [];
    const byHwnd = all.find((w) => Number(w?.hwnd) > 0 && Number(w.hwnd) === Number(hwnd));
    if (byHwnd) {
      return {
        ok: true, targetKind: 'window', monitorIndex: null, hwnd: Number(byHwnd.hwnd),
        windowTitle: String(byHwnd.title ?? ''), name: `窗口「${byHwnd.title}」`, crop: windowTargetRect(byHwnd)
      };
    }
    const want = String(windowTitle ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!want) return { ok: false, error: '没找到这个窗口：未给 hwnd 也未给窗口标题' };
    const exact = all.find((w) => String(w?.title ?? '') === want);
    const ci = all.find((w) => String(w?.title ?? '').toLowerCase() === want.toLowerCase());
    const sub = all.find((w) => String(w?.title ?? '').toLowerCase().includes(want.toLowerCase()));
    const hit = exact || ci || sub;
    if (!hit) return { ok: false, error: `没找到这个窗口：${want}` };
    return {
      ok: true, targetKind: 'window', monitorIndex: null, hwnd: Number(hit.hwnd) || 0,
      windowTitle: String(hit.title ?? ''), name: `窗口「${hit.title}」`, crop: windowTargetRect(hit)
    };
  }
  const list = Array.isArray(monitors) ? monitors.filter((m) => dimW(m) > 0 && dimH(m) > 0) : [];
  if (!list.length) return { ok: false, error: '没枚举到显示器' };
  // 未提供 monitorIndex ⇒ primary → 第一块；显式提供则必须是非负整数且在列表里精确命中，
  // 找不到一律 ok:false，绝不静默回落主屏（与「未知目标不退整屏」同一契约）。
  const provided = monitorIndex !== null && monitorIndex !== undefined && monitorIndex !== '';
  const idx = Number(monitorIndex);
  let mon = null;
  if (provided) {
    if (!Number.isInteger(idx) || idx < 0) {
      return { ok: false, error: `显示器序号无效或不存在：${String(monitorIndex)}` };
    }
    mon = list.find((m) => Number(m.index) === idx) || null;
    if (!mon) return { ok: false, error: `显示器序号无效或不存在：${String(monitorIndex)}` };
  } else {
    mon = list.find((m) => m.primary) || list[0];
  }
  if (!mon) return { ok: false, error: '没匹配到可用显示器' };
  const origin = virtualOrigin(list);
  return {
    ok: true,
    targetKind: 'monitor',
    monitorIndex: Number(mon.index),
    hwnd: 0,
    windowTitle: '',
    name: `显示器 ${Number(mon.index) + 1}（${dimW(mon)}×${dimH(mon)}${mon.primary ? ' · 主' : ''}）`,
    crop: `${dimW(mon)}:${dimH(mon)}:${dimX(mon) - origin.x}:${dimY(mon) - origin.y}`
  };
}

/** lite（Get-Process）行映射成与正式窗口列表同形；Get-Process 拿不到几何，w/h/x/y 置 0。 */
function normalizeLiteWindow(w) {
  return {
    hwnd: Number(w?.hwnd) || 0,
    title: String(w?.title ?? ''),
    process: String(w?.process ?? w?.processName ?? ''),
    w: 0, h: 0, x: 0, y: 0, minimized: false
  };
}

/**
 * 解析窗口列表：正式 listWindows 优先；失败或空数组时回退 lite（Get-Process，不编译 C#）。
 * 两条都失败才回 ok:false，错误里带上两条原因。
 */
async function resolveTargetWindows(primaryImpl, liteImpl) {
  const primary = await primaryImpl();
  const needLite = !primary.ok || (Array.isArray(primary.windows) && primary.windows.length === 0);
  if (!needLite) return { ok: true, windows: primary.windows };
  const primaryErr = !primary.ok ? String(primary.error ?? '列窗口失败') : '正式窗口列表为空';
  const lite = await liteImpl();
  if (lite.ok && Array.isArray(lite.windows) && lite.windows.length > 0) {
    return { ok: true, windows: lite.windows.map(normalizeLiteWindow) };
  }
  const liteErr = !lite.ok ? String(lite.error ?? '轻量列窗口失败') : '轻量窗口列表为空';
  return { ok: false, error: `正式列窗口失败：${primaryErr}；轻量兜底：${liteErr}` };
}

/**
 * OBS 式目标枚举：独立显示器列表 + 可见窗口列表 + 默认目标。
 * 窗口列表带 3s 缓存防抖（refresh=true 强制重跑 PowerShell）。
 * 🔴 只回公开展示字段；窗口标题只当数据用，绝不拼进脚本（沿用环境变量传参链路）。
 * windowsImpl / windowsLiteImpl 仅测试注入用，生产不传，分别落 listWindows / listWindowsLite。
 */
export async function listSeeTargets({ refresh = false, windowsImpl = null, windowsLiteImpl = null } = {}) {
  const mon = await listMonitors({ force: refresh });
  if (!mon.ok) return { ok: false, error: mon.error ?? '列显示器失败' };
  const monitors = mon.monitors.map((m) => ({
    id: `mon-${m.index}`,
    index: m.index,
    name: `显示器 ${m.index + 1}（${m.w}×${m.h}${m.primary ? ' · 主' : ''}）`,
    primary: m.primary,
    x: m.x, y: m.y, width: m.w, height: m.h
  }));
  let windows = [];
  let windowError = '';
  if (!refresh && windowTargetCache.windows.length && Date.now() - windowTargetCache.at <= WINDOW_TARGET_CACHE_MS) {
    windows = windowTargetCache.windows;
  } else {
    const primaryImpl = typeof windowsImpl === 'function' ? windowsImpl : listWindows;
    const liteImpl = typeof windowsLiteImpl === 'function' ? windowsLiteImpl : listWindowsLite;
    const listed = await resolveTargetWindows(primaryImpl, liteImpl);
    if (listed.ok) {
      windows = listed.windows;
      windowTargetCache = { at: Date.now(), windows };
    } else {
      windowError = listed.error;
    }
  }
  if (!windows.length && windowError) {
    return { ok: false, monitors, windows: [], error: windowError };
  }
  const winViews = windows.map((w) => ({
    id: `win-${Number(w.hwnd) || 0}`,
    hwnd: Number(w.hwnd) || 0,
    title: String(w.title ?? ''),
    processName: String(w.process ?? w.processName ?? ''),
    x: Number(w.x) || 0,
    y: Number(w.y) || 0,
    width: Number(w.w ?? w.width) || 0,
    height: Number(w.h ?? w.height) || 0,
    minimized: w.minimized === true
  }));
  const primary = monitors.find((m) => m.primary) || monitors[0] || null;
  return {
    ok: true,
    monitors,
    windows: winViews,
    defaultTarget: { targetKind: 'monitor', monitorIndex: primary ? primary.index : null, region: 'full' }
  };
}

/**
 * yieldToUser 纯决策（B 在两处 403 闸口调用，测试直接断言三态）：
 *  · 未被打断 ⇒ 放行（status 0，不写响应）；
 *  · 陪看进行中 + 被打断 ⇒ 200 结构化 yielded，不抛 `Error: 工具失败`；
 *  · 非陪看 + 被打断 ⇒ 403，error 文案与原 bridge.js 一字不差（W12 测试依赖）。
 */
export function decideYieldUnderSee({ aborted = false, seeActive = false, superagentManaged = false } = {}) {
  if (!aborted) return { status: 0 };
  if (superagentManaged) {
    return {
      allow: true,
      status: 200,
      body: { ok: true, yielded: true, note: 'SuperAgent 模式：由主会话 Worker 自主裁决，不再机械 403 截断' }
    };
  }
  if (seeActive) {
    return {
      status: 200,
      body: { ok: true, yielded: true, note: '陪看进行中：这条发言按陪看节奏照常发出，不当作低优自言自语让位' }
    };
  }
  return {
    status: 403,
    body: { ok: false, error: '[yieldToUser] 低优自言自语已让位于真人新消息，本轮不再发送' }
  };
}

/** 虚拟桌面原点 = 所有显示器左上角的最小 x / 最小 y（crop 的图内坐标就是相对它的）。 */
function virtualOrigin(monitors) {
  const xs = monitors.map((m) => m.x);
  const ys = monitors.map((m) => m.y);
  return { x: Math.min(...xs), y: Math.min(...ys) };
}

/**
 * 把「虚拟桌面图内坐标」的 crop 映射到某个 gfxcapture 显示器。
 * 为什么要映射：gfxcapture 的 crop_* 是**相对那块屏**的左/上/右/下裁边，不是绝对坐标；
 *   config 里 regions 给的是虚拟桌面坐标（CROP_RE 也不接受负数）。
 * 判据：crop 的中心点落在哪块屏，且整块 crop 必须完整落在同一块屏内 ——
 *   跨屏的 crop 只能交回 gdi（gdigrab 能跨屏，gfxcapture 单次只抓一块屏）。
 * @returns {{ok:true, monitorIdx:number, monitor:object, local:{x:number,y:number,w:number,h:number}, full:boolean} | {ok:false, reason:'bad-crop'|'cross-monitor'|'no-monitor', error:string}}
 */
export function mapCropToMonitor(crop, monitors = []) {
  const rect = parseSeeCropRect(crop);
  if (!rect) return { ok: false, reason: 'bad-crop', error: `抓屏矩形不合法（${String(crop).slice(0, 40)}）` };
  const list = Array.isArray(monitors) ? monitors.filter((m) => Number(m?.w) > 0 && Number(m?.h) > 0) : [];
  if (!list.length) return { ok: false, reason: 'no-monitor', error: '没枚举到显示器' };
  const origin = virtualOrigin(list);
  const abs = { x: rect.x + origin.x, y: rect.y + origin.y, w: rect.w, h: rect.h };
  const cx = abs.x + abs.w / 2;
  const cy = abs.y + abs.h / 2;
  const monitor = list.find((m) => cx >= m.x && cx < m.x + m.w && cy >= m.y && cy < m.y + m.h);
  if (!monitor) return { ok: false, reason: 'no-monitor', error: `抓屏矩形中心（${cx},${cy}）不在任何显示器内` };
  const local = { x: abs.x - monitor.x, y: abs.y - monitor.y, w: abs.w, h: abs.h };
  const full = local.x >= 0 && local.y >= 0 && local.x + local.w <= monitor.w && local.y + local.h <= monitor.h;
  if (!full) {
    return {
      ok: false,
      reason: 'cross-monitor',
      monitorIdx: monitor.index,
      error: `抓屏矩形跨出显示器 #${monitor.index}（${monitor.w}×${monitor.h}，局部 ${local.w}×${local.h}@${local.x},${local.y}），gfxcapture 一次只能抓一块屏`
    };
  }
  return { ok: true, monitorIdx: monitor.index, monitor, local, full: true };
}

const WINDOW_EXE_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * 拼 gfxcapture（WGC）的 ffmpeg 参数。
 *
 * 实测语法（ffmpeg 9.0.2-full，2026-11-24 验过 rc=0）：
 *   屏幕：`gfxcapture=monitor_idx=1:max_framerate=1:crop_left=..:crop_top=..:crop_right=..:crop_bottom=..,hwdownload,format=bgra,scale=1280:-1`
 *   窗口：`gfxcapture=hwnd=12345:max_framerate=1,...` 或 `window_exe=chrome.exe`
 * 输出侧：`-frames:v 1 -update 1 -q:v 5 out.jpg`（与 gdigrab 单帧那条口径一致）。
 *
 * 参数来源二选一：
 *   - `monitors` 给了：`crop` 按**虚拟桌面图内坐标**解释，内部走 mapCropToMonitor；
 *   - 没给：`crop` 按**目标屏局部坐标**解释（调用方已自己映射过）。
 * 任何不合法都回 `{ok:false}`，让调用方安静退到 gdi，不要把坏参数递给 ffmpeg。
 *
 * @returns {{ok:true, args:string[], mode:'screen'|'window', filter:string, monitorIdx:number|null} | {ok:false, error:string, reason?:string}}
 */
export function buildGfxcaptureArgs({
  target = 'screen',
  crop = '',
  monitorIdx = null,
  monitors = null,
  hwnd = 0,
  windowExe = '',
  framerate = 1,
  out = '',
  width = 1280,
  quality = 5
} = {}) {
  const outPath = textIn(out, '');
  if (!outPath) return { ok: false, reason: 'bad-out', error: 'gfxcapture 缺少输出路径' };
  const fps = Math.max(1, Math.min(Number(framerate) || 1, 30));
  const scaleW = Math.max(320, Math.min(Number(width) || 1280, 3840));
  const q = Math.max(2, Math.min(Number(quality) || 5, 8));
  const parts = [];
  let chain = '';
  let idx = null;
  if (target === 'window') {
    const hw = Number(hwnd) || 0;
    const exe = textIn(windowExe, '');
    if (hw > 0) {
      parts.push(`gfxcapture=hwnd=${Math.floor(hw)}:max_framerate=${fps}`);
    } else if (exe && WINDOW_EXE_RE.test(exe)) {
      parts.push(`gfxcapture=window_exe=${exe}:max_framerate=${fps}`);
    } else {
      return { ok: false, reason: 'bad-window', error: `gfxcapture 窗口参数不合法（hwnd=${String(hwnd).slice(0, 16)}, exe=${String(windowExe).slice(0, 32)}）` };
    }
    // 窗口抓不强求 crop：窗口外的桌面本来就不在画面里
  } else if (target === 'screen') {
    const rawIdx = monitorIdx === null || monitorIdx === undefined || monitorIdx === '' ? null : Number(monitorIdx);
    if (rawIdx !== null && (!Number.isInteger(rawIdx) || rawIdx < 0 || rawIdx > 15)) {
      return { ok: false, reason: 'bad-monitor', error: `monitor_idx 不合法（${String(monitorIdx).slice(0, 16)}）` };
    }
    idx = rawIdx;
    let rect = null;
    if (textIn(crop, '')) {
      if (Array.isArray(monitors) && monitors.length) {
        const mapped = mapCropToMonitor(crop, monitors);
        if (!mapped.ok) {
          // 跨屏：不再尝试猜一块屏（抓出来会缺半块），直接交回 gdi
          return { ok: false, reason: mapped.reason, error: mapped.error };
        }
        idx = mapped.monitorIdx;
        rect = mapped.local;
      } else {
        rect = parseSeeCropRect(crop);
        if (!rect) return { ok: false, reason: 'bad-crop', error: `抓屏矩形不合法（${String(crop).slice(0, 40)}）` };
      }
    }
    if (idx === null) return { ok: false, reason: 'bad-monitor', error: 'gfxcapture 抓屏必须给 monitor_idx（默认抓不到任何源）' };
    const opt = [`monitor_idx=${idx}`, `max_framerate=${fps}`];
    if (rect) {
      const mon = Array.isArray(monitors) && monitors.length ? monitors.find((m) => Number(m.index) === idx) : null;
      const right = mon && mon.w ? Math.max(0, mon.w - rect.x - rect.w) : 0;
      const bottom = mon && mon.h ? Math.max(0, mon.h - rect.y - rect.h) : 0;
      opt.push(`crop_left=${rect.x}`, `crop_top=${rect.y}`, `crop_right=${right}`, `crop_bottom=${bottom}`);
    }
    parts.push(`gfxcapture=${opt.join(':')}`);
  } else {
    return { ok: false, reason: 'bad-target', error: `gfxcapture target 只能是 screen / window（收到 ${String(target).slice(0, 16)}）` };
  }
  chain = `${parts[0]},hwdownload,format=bgra,scale=${scaleW}:-1`;
  return {
    ok: true,
    mode: target,
    monitorIdx: idx,
    filter: chain,
    args: ['-hide_banner', '-loglevel', 'error', '-y', '-filter_complex', chain, '-frames:v', '1', '-update', '1', '-q:v', String(q), outPath]
  };
}

/**
 * 找出 ego lite 浏览器主窗口的标题（不碰 ego 的 API，只读窗口标题）。
 *
 * 为什么「按标题就能跟随用户正在看的网页」：
 *   ego 主窗口的标题 = 当前 task space 的名字。用户切 space（切到别的网页/任务）时标题会跟着变，
 *   所以每次抓帧前重新解析一次标题，gdigrab 抓到的就是用户此刻正在看的那个 task space。
 *
 * 只认 process 里带 ego 的可见窗口；浏览器会有一堆辅助窗口（开发者工具、下载框、弹窗），
 * 统一取面积最大的那个当主窗口。
 * @returns {Promise<{ok:true, title:string} | {ok:false, error:string}>}
 */
export async function resolveEgoWindowTitle({ timeoutMs } = {}) {
  // W46：先走轻量 Get-Process（不依赖 C# 编译），失败再用老的 SeeWin 列表兜底
  let listed = await listWindowsLite({ timeoutMs });
  if (!listed.ok) listed = await listWindows({ timeoutMs });
  if (!listed.ok) return { ok: false, error: `列窗口失败：${listed.error}` };
  const candidates = (listed.windows || [])
    .filter((w) => /ego/i.test(String(w?.process ?? '')) && w?.minimized !== true)
    .filter((w) => String(w?.title ?? '').trim() !== '');
  if (!candidates.length) return { ok: false, error: '没找到可见的 ego 窗口' };
  let best = candidates[0];
  let bestArea = (Number(best.w) || 0) * (Number(best.h) || 0);
  for (const w of candidates.slice(1)) {
    const area = (Number(w.w) || 0) * (Number(w.h) || 0);
    if (area > bestArea) { best = w; bestArea = area; }
  }
  return { ok: true, title: String(best.title).trim() };
}

/**
 * 取「此刻前台窗口」的标题与几何信息（跟随主人正在用的那个窗口）。
 *
 * 为什么只取**一次**标题就够：同批帧必须来自同一个源（窗口图和整屏图尺寸不同，拼图会失败）。
 * 所以整批只用这一次解析出来的标题抓，中途用户切窗口也不会让一批帧横跨两个窗口。
 *
 * 为什么要按尺寸/进程/工具条过滤：前台可能是桌面（Progman/WorkerW，无标题或抓出来全黑）、
 * 任务栏、输入法候选条、小提示弹窗、或者刚被最小化的窗口 —— 这些抓出来的图对陪看没有意义，
 * 而且小弹窗尺寸差异会让整批帧看起来很怪。宁可判失败退回整屏，也不把一张垃圾图当成"主人正在看的"。
 * 200px 是经验下限：正常窗口（哪怕高度压缩过的播放器）都远大于它，而工具提示/候选条都在它之下。
 * @returns {Promise<{ok:true, title:string, w:number, h:number, process:string} | {ok:false, error:string}>}
 */
export async function resolveForegroundWindow({ timeoutMs } = {}) {
  let dir = '';
  try {
    dir = makeWorkDir();
  } catch (error) {
    return { ok: false, error: `建临时目录失败：${error?.message ?? error}` };
  }
  try {
    const scriptFile = writeWindowScript(dir);
    const run = await runPowerShell(scriptFile, { SEE_WIN_MODE: 'fg' }, Math.max(3000, Math.min(Number(timeoutMs) || WINDOW_PS_TIMEOUT_MS, WINDOW_PS_TIMEOUT_MS)));
    const json = parsePsJson(run);
    if (!run.ok || json.ok !== true) {
      return { ok: false, error: String(json.error ?? run.error ?? '取前台窗口失败') };
    }
    const title = String(json.title ?? '').trim();
    const w = Number(json.w) || 0;
    const h = Number(json.h) || 0;
    const proc = String(json.process ?? '');
    if (!title) return { ok: false, error: '前台窗口没有标题（可能是桌面）' };
    if (json.tool === true) return { ok: false, error: '前台是工具窗口' };
    if (json.minimized === true) return { ok: false, error: '前台窗口已最小化' };
    if (w < 200 || h < 200) return { ok: false, error: '前台窗口太小' };
    if (/^(Progman|WorkerW|Shell_TrayWnd)$/i.test(proc)) return { ok: false, error: '前台是桌面/任务栏' };
    return { ok: true, title, w, h, process: proc };
  } finally {
    cleanupFrames([], dir);
  }
}

/** 删掉临时目录里已经抓出来的 frame*.jpg（切换抓取源时用，别让两批帧混在一起）。 */
function removeFrameFiles(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!/^frame\d+\.jpg$/.test(name)) continue;
    try { fs.unlinkSync(path.join(dir, name)); } catch {}
  }
}

/** 按文件核对帧数（ffmpeg / powershell 退出 0 也可能少给帧，绝不信退出码）。 */
function collectFrames(dir, count) {
  const files = [];
  for (let i = 1; i <= count; i += 1) {
    const file = path.join(dir, `frame${i}.jpg`);
    try {
      const st = fs.statSync(file);
      if (st.size > 0) files.push({ file, size: st.size });
    } catch {}
  }
  if (files.length < count) {
    return { ok: false, error: `只抓到 ${files.length}/${count} 帧` };
  }
  return { ok: true, files };
}

/**
 * 整屏批次：老的抓法，一行没改（除了从 captureFrames 里搬出来）。
 * 逐帧单独抓 + 帧间 sleep 的原因见下面那段注释。
 */
async function captureScreenBatch({ cfg, dir, count, ffmpeg }) {
  // 2026-11-03 改：**逐帧单独抓 + 中间 sleep**，不再用一次 ffmpeg 连续出 N 帧。
  // 原因（实测）：
  //   旧法 `-framerate 10 -frames:v 3` 三帧只跨 0.3 秒 ⇒ 三张几乎一模一样，
  //   她会说「三张看着一模一样，没看出变化」——不是她看不清，是给的图本来就没变化。
  //   而 `-framerate 0.67`（想让它自己慢下来）反而要 4.7 秒，gdigrab 低帧率有等待开销。
  // 新法：每帧一次 ffmpeg（约 1.2s/次含启动）+ 帧间 sleep(gapMs)，两帧总耗时约 2.5 秒，
  //   且两帧 md5 确实不同，她才能说出「刚才还是红乎乎的，现在变成古装帅哥了」。
  // 'full' 哨兵在进 ffmpeg 前先解析成真实矩形（见 computeSeeCaptureRect），绝不把哨兵拼进 crop=。
  const cropForCapture = (await resolveCropString(cfg.crop)) || cfg.crop;
  const vf = `crop=${cropForCapture},scale=${FRAME_WIDTH}:-1`;
  // 2026-11-07：多屏时**必须**在日志里说清抓的是哪块屏、多大、crop 是什么。
  //   事故现场只留下一串 crop=2560:1440:2560:0 的 meta，人得自己算出"这是哪块屏"，太绕。
  //   每批一行（不是每帧），一次陪看 15 秒一行，量可以接受。
  {
    const d = describeSeeCrop(cfg.crop);
    console.log(`[see] 整屏抓取 → 区域「${cfg.region}」crop=${cfg.crop}（${d.w}×${d.h}，图内起点 x=${d.x},y=${d.y}）`);
  }
  const oneArgs = (out) => ([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'gdigrab', '-framerate', '10', '-i', 'desktop',
    '-frames:v', '1',
    '-vf', vf,
    '-q:v', '5'
  ].concat([out]));
  let stderrTail = '';
  // 2026-11-22：gdigrab 会因 error 5（UAC/锁屏/安全桌面前台，或 ffmpeg 桌面访问被拒）整批抓空。
  // 2026-11-24（W46）：每帧改成「WGC → gdigrab → CopyFromScreen」三级（见 grabScreenFrameToFile），
  //   只有整批都用 gdigrab 才可能因 error 5 全灭，现在这条路已被 WGC 和 CopyFromScreen 夹住。
  let fallbackFrames = 0;
  let wgcFrames = 0;
  let ffmpegError = '';
  for (let i = 0; i < count; i += 1) {
    const out = path.join(dir, `frame${i + 1}.jpg`);
    const one = await grabScreenFrameToFile({
      crop: cropForCapture,
      ffmpeg,
      out,
      timeoutMs: cfg.timeoutMs,
      dir,
      captureMode: cfg.captureMode,
      monitorIdx: cfg.monitorIdx
    });
    if (!one.ok) return { ok: false, error: `第 ${i + 1}/${count} 帧：${one.error}`, ffmpegError: one.error };
    if (one.backend === 'wgc') {
      wgcFrames += 1;
    } else if (one.backend === 'copyfromscreen') {
      fallbackFrames += 1;
      ffmpegError = String(one.ffmpegError ?? '') || ffmpegError;
      stderrTail = ffmpegError.slice(0, MAX_STDERR_CHARS);
      console.warn(`[see] 第 ${i + 1}/${count} 帧 GDI 失败（${ffmpegError}）→ CopyFromScreen 兜底成功`);
      if (one.black) console.warn(`[see] 第 ${i + 1}/${count} 帧兜底全黑：可能是锁屏 / 安全桌面 / UAC 提示占住前台，照收但已记账`);
    }
    if (i < count - 1 && cfg.frameGapMs > 0) {
      await new Promise((r) => setTimeout(r, cfg.frameGapMs));
    }
  }
  const collected = collectFrames(dir, count);
  if (!collected.ok) {
    return { ok: false, error: `${collected.error}${stderrTail ? `：${stderrTail}` : ''}` };
  }
  // 整屏的黑屏/冻住必须留痕（她「一帧正片都没看到」时要查得出来）。
  const audit = await auditFrames({ ffmpeg, files: collected.files, timeoutMs: cfg.timeoutMs });
  if (audit.why) {
    // 这条警告是给「她一直盯的是别的屏 / 画面不动」这类投诉留的第一手证据。
    console.warn(`[see] 整屏抓取判为 ${audit.why}（黑帧 #${audit.blackFrames.join(',') || '-'}、与上一帧相同 #${audit.frozenFrames.join(',') || '-'}）crop=${cfg.crop}；照收但已记账`);
  }
  return {
    ...collected,
    // 这一批到底是谁抓的（排障直接看这个字段）：
    //   wgc = 每帧都是 WGC；gdigrab = 每帧都是 gdigrab；copyfromscreen = 每帧都靠 .NET 兜底；
    //   mixed = 上面几种混着出现。
    backend: fallbackFrames >= count ? 'copyfromscreen'
      : (wgcFrames === count ? 'wgc'
        : (wgcFrames > 0 || fallbackFrames > 0 ? 'mixed' : 'gdigrab')),
    fallbackFrames,
    wgcFrames,
    ffmpegError,
    fallbackWhy: audit.why,
    blackFrames: audit.blackFrames,
    frozenFrames: audit.frozenFrames
  };
}

/**
 * 窗口批次：PrintWindow 逐帧抓同一个窗口。
 * 第 1 帧顺便当「探测」：
 *   · PrintWindow 成功 ⇒ 后面都用 PrintWindow（能抓遮挡）；
 *   · PrintWindow 失败（黑屏 / 受保护内容 / powershell 不可用）⇒ 退到 ffmpeg 的 title= 模式再试一次，
 *     它只能抓「没被挡住」的窗口，但比直接放弃强；两样都不行再把整批交回整屏。
 * 失败时**整批作废**（不留半截），由 captureFrames 统一退回整屏 —— 一批帧必须同尺寸、同来源。
 */
async function captureWindowBatch({ cfg, dir, count, ffmpeg }) {
  const title = cfg.window.title;
  let scriptFile = '';
  if (cfg.window.usePrintWindow) {
    try {
      scriptFile = writeWindowScript(dir);
    } catch (error) {
      return { ok: false, error: `写窗口抓取脚本失败：${error?.message ?? error}` };
    }
  }
  // usePrintWindow:false ⇒ 一开始就走 gdigrab（用户明确说了不要 PrintWindow）
  let mode = cfg.window.usePrintWindow ? 'printwindow' : 'gdigrab';
  // 实际命中的窗口标题（同名窗口可能有好几个，PS 那边按「可见 + 未最小化 + 面积大」挑）
  let actualTitle = '';
  // W46：WGC（gfxcapture）是窗口抓的主路 —— Chrome 全屏走 GDI 只有黑帧，WGC 有真画面。
  // 先探能力再按标题换 hwnd；不可用/找不到窗口就安静退 PrintWindow → gdigrab（顺序不变）。
  let wgcHwnd = 0;
  let wgcWhy = '';
  // W65 锁窗：配置直接带了合法 hwnd 时不再按标题反查，先按 hwnd 走 WGC；
  // 抓不到由下面帧循环就地回落既有 PrintWindow / gdigrab 标题路径，不让整次陪看失败。
  const directHwndRaw = Number(cfg.window?.hwnd);
  const directHwnd = Number.isInteger(directHwndRaw) && directHwndRaw > 0 && directHwndRaw <= 2147483647 ? Math.floor(directHwndRaw) : 0;
  const capMode = normalizeCaptureMode(cfg.captureMode);
  if (capMode !== 'gdi') {
    const caps = await probeCaptureCapabilities(ffmpeg);
    if (!caps.ok || !caps.gfxcapture) {
      wgcWhy = caps.ok ? '当前 ffmpeg 没有 gfxcapture（需要 8.1+ 的 full build）' : `探测失败：${caps.error}`;
    } else if (directHwnd > 0) {
      wgcHwnd = directHwnd;
      actualTitle = String(title || '');
      mode = 'wgc';
    } else {
      const found = await resolveWindowHwndByTitle(title, { timeoutMs: cfg.timeoutMs });
      if (!found.ok) wgcWhy = `按标题找 hwnd 失败：${found.error}`;
      else {
        wgcHwnd = found.hwnd;
        actualTitle = String(found.title || title);
        mode = 'wgc';
      }
    }
    if (wgcWhy) {
      if (capMode === 'wgc') return { ok: false, error: `WGC 抓窗口不可用：${wgcWhy}` };
      console.warn(`[see] WGC 抓窗口不可用（${wgcWhy}）→ 退 ${mode}（window=${title}）`);
    }
  }
  const errors = [];
  // 质量闸的账：哪几帧判黑/判冻结、回退有没有救回来。最后并进 fallbackWhy 与留档 meta。
  const flags = { blackFrames: [], frozenFrames: [], fallbacks: [] };
  let retryLeft = BATCH_RETRY_MAX;
  let prevMd5 = '';
  let sameStreak = 0;
  let blackStreak = 0;
  let whyTag = '';
  for (let i = 0; i < count; i += 1) {
    const out = path.join(dir, `frame${i + 1}.jpg`);
    let frame = null;
    if (mode === 'wgc') {
      const shot = await captureWindowByGfxcapture({ ffmpeg, hwnd: wgcHwnd, out, timeoutMs: cfg.timeoutMs });
      if (shot.ok) {
        frame = shot;
      } else if (i === 0) {
        // 第一帧就是探测帧：WGC 失败就地换后端重抓这一帧（不留半截、不空手退整屏）
        errors.push(`WGC：${shot.error}`);
        mode = cfg.window.usePrintWindow ? 'printwindow' : 'gdigrab';
        const retry = mode === 'printwindow'
          ? await captureWindowByPrintWindow({ title, out, scriptFile, timeoutMs: cfg.timeoutMs })
          : await captureWindowByGdigrab({ ffmpeg, title, out, timeoutMs: cfg.timeoutMs });
        if (retry.ok) {
          frame = retry;
          if (mode === 'printwindow' && !actualTitle) actualTitle = String(retry.title || title);
        } else {
          errors.push(retry.error || `${mode} 重试失败`);
        }
      } else {
        errors.push(`WGC 第 ${i + 1} 帧：${shot.error}`);
      }
    } else if (mode === 'printwindow') {
      const shot = await captureWindowByPrintWindow({ title, out, scriptFile, timeoutMs: cfg.timeoutMs });
      if (shot.ok) {
        frame = shot;
        if (!actualTitle) actualTitle = String(shot.title || title);
      } else if (i === 0) {
        errors.push(`PrintWindow：${shot.error}`);
        const fallback = await captureWindowByGdigrab({ ffmpeg, title, out, timeoutMs: cfg.timeoutMs });
        if (fallback.ok) { mode = 'gdigrab'; frame = fallback; }
        else errors.push(fallback.error);
      } else {
        errors.push(`PrintWindow 第 ${i + 1} 帧：${shot.error}`);
      }
    } else {
      const shot = await captureWindowByGdigrab({ ffmpeg, title, out, timeoutMs: cfg.timeoutMs });
      if (shot.ok) frame = shot;
      else errors.push(`第 ${i + 1} 帧：${shot.error}`);
    }
    if (!frame) {
      removeFrameFiles(dir);
      return { ok: false, error: errors.join('；') };
    }

    // ── 质量闸（2026-11-07）────────────────────────────────────────────────
    // 旧代码只验 JPEG 文件头 ⇒ PrintWindow 返回黑帧/上一帧时全部照收。
    // 这里两跳才动手：单张暗场只记账，连续第 2 跳才换 gdigrab 重抓。
    let md5 = frameMd5(out);
    let black = isBlackFrame(await probeFrameLuma(ffmpeg, out, cfg.timeoutMs));
    blackStreak = black ? blackStreak + 1 : 0;
    const sameAsPrev = md5 !== '' && md5 === prevMd5;
    sameStreak = sameAsPrev ? sameStreak + 1 : 0;
    if (black) flags.blackFrames.push(i + 1);
    if (sameAsPrev) flags.frozenFrames.push(i + 1);
    const hitBlack = black && blackStreak >= BAD_STREAK_MIN;
    const hitFrozen = sameAsPrev && sameStreak >= BAD_STREAK_MIN;

    if (hitBlack || hitFrozen) {
      const why = hitBlack ? 'black' : 'frozen';
      whyTag = why;
      // 回退：用 gdigrab 抓**同一个窗口**重取这一帧。只换这一帧，不换整批 ——
      //   两条路都是 scale=1280，尺寸一致，拼图仍然成立。
      //   PrintWindow 能抓被遮挡的窗口，gdigrab 拿的是屏幕上真实呈现的内容，正好互补。
      let recovered = false;
      // WGC 也可能出黑帧（受保护内容 / 窗口在另一块屏且驱动不配合）：与 PrintWindow 同一套补抓。
      if ((mode === 'printwindow' || mode === 'wgc') && retryLeft > 0) {
        retryLeft -= 1;
        const retryOut = path.join(dir, `retry${i + 1}.jpg`);
        const retry = await captureWindowByGdigrab({ ffmpeg, title, out: retryOut, timeoutMs: cfg.timeoutMs });
        if (retry.ok) {
          const retryMd5 = frameMd5(retryOut);
          const retryBlack = isBlackFrame(await probeFrameLuma(ffmpeg, retryOut, cfg.timeoutMs));
          if (retryMd5 !== '' && !retryBlack && retryMd5 !== md5) {
            try { fs.renameSync(retryOut, out); recovered = true; } catch {}
          }
          if (!recovered) { try { fs.unlinkSync(retryOut); } catch {} }
        }
      }
      if (recovered) {
        md5 = frameMd5(out);
        black = isBlackFrame(await probeFrameLuma(ffmpeg, out, cfg.timeoutMs));
        blackStreak = 0;
        sameStreak = 0;
        // 这一帧已经被换成好帧，就不该再记在"坏帧"名单里（否则事后看 meta 会以为交付了黑帧）。
        if (flags.blackFrames[flags.blackFrames.length - 1] === i + 1) flags.blackFrames.pop();
        if (flags.frozenFrames[flags.frozenFrames.length - 1] === i + 1) flags.frozenFrames.pop();
        whyTag = `${why}→gdigrab-ok`;
        flags.fallbacks.push(`${why}→gdigrab-ok#${i + 1}`);
      } else if (hitFrozen) {
        // 重抓还是同一串字节 ⇒ 不是抓坏了，是画面**真的静止**（文档/桌面/暂停的视频）。
        //   照收，只留痕；否则一个静止窗口每两帧就被判死一次。
        whyTag = `${why}-unresolved`;
        flags.fallbacks.push(`${why}-unresolved#${i + 1}`);
        sameStreak = 0;
      } else {
        // 黑帧且 gdigrab 也救不回来（GPU 合成窗口/真的黑屏）：整批作废，交给 captureFrames
        //   退整屏（同一批帧必须同源同尺寸，不能在这里混进一张整屏图）。
        flags.fallbacks.push(`${why}→screen#${i + 1}`);
        removeFrameFiles(dir);
        return {
          ok: false,
          reason: why,
          error: `连续${why === 'black' ? '黑帧' : '冻结帧'}（第 ${i + 1} 帧，gdigrab 重抓仍未改善），改抓整屏`,
          flags
        };
      }
    }
    prevMd5 = md5;
    if (i < count - 1 && cfg.frameGapMs > 0) {
      await new Promise((r) => setTimeout(r, cfg.frameGapMs));
    }
  }
  const collected = collectFrames(dir, count);
  if (!collected.ok) {
    removeFrameFiles(dir);
    return { ok: false, error: collected.error };
  }
  return {
    ok: true,
    files: collected.files,
    title: actualTitle || title,
    source: mode === 'printwindow' ? 'window-printwindow' : (mode === 'wgc' ? 'window-wgc' : 'window-gdigrab'),
    backend: mode,
    // 有值 = 这一批里发生过黑帧/冻结回退；调用方写进日志与留档 meta
    fallbackWhy: whyTag,
    blackFrames: flags.blackFrames,
    frozenFrames: flags.frozenFrames
  };
}

/**
 * 抓 N 帧。默认抓主屏 crop 区域；配了 window.enabled + window.title 时优先抓那个窗口。
 * @returns {Promise<{ok:true, files:string[], bytes:number, ms:number, dir:string, crop:string, source:string, windowTitle:string, fallbackWhy:string, blackFrames:number[], frozenFrames:number[]} | {ok:false, error:string}>}
 */
export async function captureFrames(opts = {}) {
  const cfg = normalizeSeeConfig(opts);
  const ffmpeg = resolveFfmpeg(opts.ffmpegPath ?? cfg.ffmpegPath);
  const count = cfg.frames;
  const started = Date.now();
  let dir = '';
  try {
    dir = makeWorkDir();
  } catch (error) {
    return { ok: false, error: `建临时目录失败：${error?.message ?? error}` };
  }
  // 抓取计划：窗口优先，抓不到就整屏 crop。
  // 🔴 一条铁律：**同一批帧必须来自同一个源**。窗口图和整屏图的尺寸不一样，
  //    混在一起的拼图（hstack）会直接因为尺寸不等失败；留档里也分不清哪张是什么。
  //    所以窗口批次只要有一帧失败，就整批丢掉、整屏重来（多花一秒，换一次确定性）。
  let source = 'screen';
  let windowTitle = '';
  let fallbackWhy = '';
  let blackFrames = [];
  let frozenFrames = [];
  let files = [];
  let backend = '';   // W46：本批真用的抓屏后端（wgc/gdigrab/copyfromscreen/mixed）
  if (cfg.window.enabled) {
    // autoEgo：标题不写死，每次抓帧前现取 ego 主窗口标题（ego 主窗口标题 = 当前 task space 名）。
    // 解析成功才用它替代配置标题；失败只留原因，下面照原逻辑走（没配 title 就退整屏 —— 零回归）。
    let windowCfg = cfg;
    let windowTitleCfg = cfg.window.title;
    let autoEgoWhy = '';
    if (cfg.window.autoEgo) {
      const ego = await resolveEgoWindowTitle({ timeoutMs: cfg.timeoutMs });
      if (ego.ok) {
        windowTitleCfg = ego.title;
        // 2026-11-05 实测：gdigrab 抓 ego 窗口 **全黑**（12KB，只剩一个鼠标光标）；
        //   PrintWindow 抓同一窗口画面完整（40KB，网页内容清晰）。
        //   原因：ego lite 是 Chromium，画面走 GPU 合成，gdigrab 拿不到合成后的内容。
        //   ⇒ autoEgo 生效时**必须**走 PrintWindow。用户显式写 usePrintWindow:false 也一律强制，
        //     否则他只会在毫不知情的情况下拿到一张黑图。别改回去 —— 这不是「偏好」，是硬件事实。
        const forcePw = cfg.window.usePrintWindow !== true;
        if (forcePw) {
          console.warn('[see] autoEgo 抓 ego 窗口必须用 PrintWindow（gdigrab 抓 Chromium 窗口实测全黑），已强制启用');
        }
        // 局部副本：cfg 可能被别处复用，绝不就地改它的 window.title / usePrintWindow
        windowCfg = {
          ...cfg,
          window: { ...cfg.window, title: windowTitleCfg, usePrintWindow: forcePw ? true : cfg.window.usePrintWindow }
        };
      } else {
        autoEgoWhy = `没解析到 ego 窗口（${ego.error}）`;
        console.warn(`[see] autoEgo ${autoEgoWhy}，本次按原来的窗口配置走`);
      }
    }
    // autoForeground：跟随当前前台窗口。写在这里（autoEgo 之后）是刻意的 ——
    //  两者同时开时**前台优先**，因为它代表主人此刻真正在用的那个窗口。
    //  仍然整批用它这一次解析出来的标题（同批同源铁律），不自每帧重新解析。
    let autoFgWhy = '';
    if (cfg.window.autoForeground) {
      const fg = await resolveForegroundWindow({ timeoutMs: cfg.timeoutMs });
      if (fg.ok) {
        windowTitleCfg = fg.title;
        // 与 autoEgo 同一条硬件事实：gdigrab 抓 Chromium 窗口实测全黑（2026-11-05：黑图 12KB vs PrintWindow 40KB），
        // 前台窗口很可能就是 Chromium 系，所以一律强制 PrintWindow。
        const forcePw = cfg.window.usePrintWindow !== true;
        if (forcePw) {
          console.warn('[see] autoForeground 跟随前台窗口必须用 PrintWindow（gdigrab 抓 Chromium 窗口实测全黑），已强制启用');
        }
        windowCfg = {
          ...cfg,
          window: { ...cfg.window, title: windowTitleCfg, usePrintWindow: forcePw ? true : cfg.window.usePrintWindow }
        };
      } else {
        autoFgWhy = `没解析到前台窗口（${fg.error}）`;
        console.warn(`[see] autoForeground ${autoFgWhy}，本次按原来的窗口配置走`);
      }
    }
    if (!windowTitleCfg) {
      fallbackWhy = autoEgoWhy
        ? (autoFgWhy ? `${autoFgWhy}，且 window.title 也是空的` : `${autoEgoWhy}，且 window.title 也是空的`)
        : (autoFgWhy ? `${autoFgWhy}，且 window.title 也是空的` : 'window.enabled=true 但 window.title 是空的');
      console.warn('[see] 窗口抓取没配标题，本次按整屏抓');
    } else {
      const attempt = await captureWindowBatch({ cfg: windowCfg, dir, count, ffmpeg });
      if (attempt.ok) {
        files = attempt.files;
        source = attempt.source;
        backend = attempt.backend || '';
        // 回带**实际命中**的窗口标题：同名窗口可能有好几个（浏览器常见），面板要能看出抓的是哪个
        windowTitle = attempt.title || windowTitleCfg;
        // 黑帧/冻结回退的账（2026-11-07）：有值说明这一批换过 gdigrab，或判过「真的静止」
        if (attempt.fallbackWhy) fallbackWhy = attempt.fallbackWhy;
        blackFrames = attempt.blackFrames ?? [];
        frozenFrames = attempt.frozenFrames ?? [];
      } else {
        const autoWhy = [
          autoEgoWhy ? `autoEgo ${autoEgoWhy}` : '',
          autoFgWhy ? `autoForeground ${autoFgWhy}` : ''
        ].filter(Boolean).join('；');
        // 质量闸判死的批次要带上标记（'black' / 'frozen'），别只留一句中文错误 ——
        // 事后 grep 日志/留档 meta 时要能一眼捞出「哪几眼是黑帧」。
        const tag = attempt.reason ? `${attempt.reason}：` : '';
        fallbackWhy = autoWhy ? `${tag}${attempt.error}（另：${autoWhy}）` : `${tag}${attempt.error}`;
        // 退回必须留痕：不然「她看到的是整屏还是那个窗口」这件事在事后无从判断。
        console.warn(`[see] 抓窗口失败（${attempt.error}），本次退回整屏 crop=${cfg.crop}`);
      }
    }
  }
  if (!files.length) {
    // 窗口批次可能留下半截 frameN.jpg：先清掉，否则整屏批次少抓一帧时会把旧图当成新图喂出去
    removeFrameFiles(dir);
    const attempt = await captureScreenBatch({ cfg, dir, count, ffmpeg });
    if (!attempt.ok) {
      cleanupFrames([], dir);
      return { ok: false, error: attempt.error };
    }
    files = attempt.files;
    backend = attempt.backend || '';
    // 整屏批次自己也会记账：黑屏/冻住时 fallbackWhy 有值（此时没有更底层的源可退，只留证据）。
    // 前面窗口批次已经留过原因（比如 'frozen→screen'）就保留，不要被覆盖掉。
    if (!fallbackWhy && attempt.fallbackWhy) fallbackWhy = attempt.fallbackWhy;
    blackFrames = attempt.blackFrames ?? [];
    frozenFrames = attempt.frozenFrames ?? [];
  }
  const ms = Date.now() - started;
  // JPEG 头校验：gdigrab 在某些驱动上会产出空/坏文件，别把垃圾喂给模型。
  for (const item of files) {
    let head = null;
    try {
      const fd = fs.openSync(item.file, 'r');
      head = Buffer.alloc(3);
      fs.readSync(fd, head, 0, 3, 0);
      fs.closeSync(fd);
    } catch {}
    if (!head || !head.equals(JPEG_HEAD)) {
      cleanupFrames(files.map((f) => f.file), dir);
      return { ok: false, error: `${path.basename(item.file)} 不是有效 JPEG` };
    }
  }
  // 静止度指纹（2026-11-07）：只算**第一帧**，144 字节，随抓帧结果回给 bridge。
  // 判据是"逐块灰度差 ≤ 6 算没变"（bridge 侧 stillRatioOf），所以滚动终端、走字时钟
  // 这类局部扰动会被平均掉，只剩"整体画面是否静止"。
  // 🔴 失败 ⇒ tiny=null，**绝不因此让整批抓帧失败**（try/catch 只兜工具层异常）。
  let tiny = null;
  try {
    tiny = await probeFrameTiny(ffmpeg, files[0].file, cfg.timeoutMs);
    if (!tiny) console.warn('[see] 静止度指纹没算出来（tiny=null），本轮照常出图');
  } catch {}
  // 2026-11-03：**拼图**。做法照 bili-vision 的 `gridSize` 与 dsh-video-understanding 的
  // 「带时间戳的关键帧」两家：不逐帧单独喂，而是把 N 个时刻拼成**一张**图一次送。
  // 好处：token 跟送一张差不多，但模型一次能比较 N 个时刻；每格还带时间偏移，
  // 她才说得出「刚才那一刻」。坏处：每格分辨率减半（1280÷2=640 宽），只够粗看。
  let gridFile = '';
  if (cfg.grid && files.length > 1) {
    const out = path.join(dir, 'grid.jpg');
    const n = Math.min(files.length, 4);
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    for (let i = 0; i < n; i += 1) args.push('-i', files[i].file);
    const secs = cfg.frameGapMs / 1000;
    const label = (i) => `+${(i * secs).toFixed(1)}s`;
    const FONT = `fontfile='C\\:/Windows/Fonts/arialbd.ttf':fontsize=28:fontcolor=yellow:box=1:boxcolor=black@0.6:x=12:y=10`;
    const parts = [];
    for (let i = 0; i < n; i += 1) parts.push(`[${i}]drawtext=${FONT}:text='${label(i)}'[l${i}]`);
    let filter;
    if (n === 2) filter = `${parts.join(';')};[l0][l1]hstack=inputs=2`;
    else filter = `${parts.join(';')};[l0][l1]hstack=inputs=2[top];[l2][l3]hstack=inputs=2[bot];[top][bot]vstack=inputs=2`;
    args.push('-filter_complex', filter, '-q:v', '5', out);
    const gridRun = await runProcess(ffmpeg, args, Math.max(8000, cfg.timeoutMs));
    if (gridRun.ok) {
      try {
        if (fs.statSync(out).size > 0) gridFile = out;
      } catch {}
    }
    if (!gridFile) console.warn('[see] 拼图失败，本次退回逐帧送图');
  }

  return {
    ok: true,
    gridFile,
    // 静止度指纹（16×9 灰度，144 字节）：算不出来就是 null，调用方要么忽略、要么按"判不了"处理。
    tiny,
    files: files.map((f) => f.file),
    bytes: files.reduce((sum, f) => sum + f.size, 0),
    ms,
    dir,
    // 这三个字段是「核验用」的：控制台/日志据此知道这一眼到底看的是哪块屏、哪个窗口。
    // 抓窗口时 crop 不参与（矩形由窗口自己决定），所以调用方要看 source 才知道该信哪个。
    crop: cfg.crop,
    // 2026-11-07：区域名 + crop 的人话解释（"主屏 2560×1440"），只在 source='screen' 时有效。
    region: cfg.region,
    cropLabel: describeSeeCrop(cfg.crop).label,
    source,
    // W46：抓屏后端（验收/排障：到底是 WGC、GDI 还是 .NET 兜底）
    backend,
    windowTitle,
    // 有值 = 本来要抓窗口但没抓成、退回了整屏；原因写在这里，事后能查
    fallbackWhy,
    // 帧质量闸的账（2026-11-07）：判黑的帧号、与上一帧字节相同的帧号。
    // 有值不代表失败 —— 'frozen-unresolved' 就是「画面真的静止」，那是正常画面。
    blackFrames,
    frozenFrames
  };
}

/** 组 Anthropic Messages 的 content 数组：一句提示词 + N 张图（+ 可选的尾注）。 */
export function buildSeeMessage(bufs, prompt = SEE_PROMPT, extraText = '') {
  const images = (Array.isArray(bufs) ? bufs : [])
    .filter((buf) => Buffer.isBuffer(buf) && buf.length > 0)
    .map((buf) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: buf.toString('base64') }
    }));
  if (!images.length) throw new Error('没有任何图像帧');
  const content = [{ type: 'text', text: String(prompt || SEE_PROMPT) }, ...images];
  // 尾注放在图后面：模型读图之后紧接着读「你上几次说过什么」，比塞在开头更贴近生成那一刻。
  const tail = String(extraText ?? '').trim();
  if (tail) content.push({ type: 'text', text: tail });
  return content;
}

/** 从响应里取正文：content 里可能混着 thinking 块，必须按 type 过滤。 */
export function extractSeeText(response) {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

// 连续陪看的「这次不说」协议：正文只有一个减号（横线几种写法都算）。
// 🔴 和「正文为空」是两件事：这里是**有意的沉默**（成功），空串是**异常**（失败）。
//    两者混在一起的后果是：要么把沉默当故障重试，要么把 thinking 吃光 token 的故障当沉默吞掉。
// 🔴 只看**第一行非空内容**：实测模型会回「-」再跟一段解释（"（注：画面没变，选择沉默）"）。
//    那种解释是它的内心话，绝不能当正文发到 QQ —— 首行是减号就整条算沉默，后面的全丢掉。
// 🔴 字符类是**唯一标准**（2026-11-07 watch-awake 实测 7 形态）：模型会吐全角减号 U+FF0D、
//    数学减号 U+2212、水平线 U+2015、小写连字符 U+FE63 —— 只认 ASCII/破折号的话，这些
//    「整行只有一根横杠」会被当台词发到 QQ。解析器（parseWatchReply）复用同一个正则，别再写第二套。
const DASH_CHARS = '[-\\u2014\\u2013\\uFF0D\\u2212\\u2015\\uFE63]';
const SILENT_RE = new RegExp(`^${DASH_CHARS}{1,3}[。．.！!?？\\s]*$`);

/** 一行（已 trim）是不是「只有一个减号」。两行协议的按行过滤也用它 —— 同一份字符类，别另写。 */
function isSilentLine(text) {
  return SILENT_RE.test(String(text ?? '').trim());
}

/** 正文是不是「有意的沉默」。空串**不算**沉默（那是异常，调用方走失败分支）。 */
export function isSilentText(text) {
  const whole = String(text ?? '').trim();
  if (!whole) return false;
  const first = whole.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  return SILENT_RE.test(first);
}

/** 把最近说过的几句拼成尾注；没有就返回空串（不要留一个空标题在提示词里）。
 *  2026-11-07 晚：3 条 → 5 条。配 bridge 侧 history 上限 20，记忆地平线从 5 跳放宽到 20 句之内。 */
export function buildRecentSaidBlock(recentSaid) {
  const list = (Array.isArray(recentSaid) ? recentSaid : [])
    .map((line) => String(line ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(-5);
  if (!list.length) return '';
  return ['【你上几次说过】', ...list.map((line) => `- ${line}`)].join('\n');
}

function resolveApiKey() {
  const fromEnv = String(process.env[API_KEY_REF] ?? '').trim();
  if (fromEnv) return fromEnv;
  return readDshCredential(API_KEY_REF);
}

async function postMessages(body, timeoutMs, apiKey) {
  const res = await fetch(DEFAULT_ENDPOINT, {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'content-type': 'application/json'
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error'
  });
  const text = await res.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new Error('模型响应体过大');
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    // 只回状态码 + 上游错误里的 message，绝不把请求头（含 key）带进错误。
    const detail = String(json?.error?.message ?? '').trim().slice(0, 200);
    throw new Error(`模型端点 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
  }
  if (!json) throw new Error('模型响应不是合法 JSON');
  return json;
}

// ── 本地模型通道（OpenAI 兼容，2026-11-07）──────────────────────────────────
// Anthropic 形状的 body → OpenAI chat/completions → 归一化回 Anthropic 形状。
// 归一化是刻意的：askOne / watch 两处调用点的下游（extractSeeText、usage 统计）
// 全按 Anthropic 形状写，两个通道共用一套下游，转换只发生在这一个函数里。
function anthropicToOpenaiBody(body, cfg) {
  const messages = (body.messages ?? []).map((m) => {
    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content ?? '') }];
    return {
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: blocks.map((b) => {
        if (b?.type === 'image' && b?.source?.type === 'base64') {
          return {
            type: 'image_url',
            image_url: { url: `data:${b.source.media_type || 'image/jpeg'};base64,${b.source.data}` }
          };
        }
        return { type: 'text', text: String(b?.text ?? '') };
      })
    };
  });
  return {
    model: cfg.localModel || body.model,
    messages,
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    // 🔴 必须显式关思考：实测 LMC 网关对不带该字段的请求按 vllm_thinking_token_budget
    //    （16384）注入长思考 —— 25s 超时打满、content 为空。0 = 关（README 同款语义）。
    thinking_token_budget: 0
  };
}

async function postChatLocal(body, timeoutMs, cfg) {
  const res = await fetch(`${cfg.localBaseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(anthropicToOpenaiBody(body, cfg)),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new Error('模型响应体过大');
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const detail = String(json?.error?.message ?? json?.message ?? '').trim().slice(0, 200);
    throw new Error(`本地模型 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
  }
  if (!json) throw new Error('本地模型响应不是合法 JSON');
  const msg = json?.choices?.[0]?.message;
  const content = typeof msg?.content === 'string' ? msg.content : '';
  if (!content.trim()) {
    // 推理模型把额度花在思考上的老形态（HTTP 200 正文空）——按失败上抛，绝不发空串。
    const reasoningLen = typeof msg?.reasoning === 'string' ? msg.reasoning.length : 0;
    throw new Error(`本地模型没说话（正文为空${reasoningLen ? `，thinking ${reasoningLen} 字` : ''}）`);
  }
  return {
    content: [{ type: 'text', text: content }],
    usage: {
      input_tokens: json?.usage?.prompt_tokens ?? null,
      output_tokens: json?.usage?.completion_tokens ?? null
    }
  };
}

// 两通道统一入口：配了 localBaseUrl 走本地（LMC，无需 apiKey），否则维持云端。
// 返回 Anthropic 形状，下游无感。
async function postModelAny(cfg, body, timeoutMs, apiKey) {
  if (cfg.localBaseUrl) return postChatLocal(body, timeoutMs, cfg);
  return postMessages(body, timeoutMs, apiKey);
}

// ── 留档落盘 ───────────────────────────────────────────────────────────────
// 一次陪看 = 一个目录：frame1.jpg / frame2.jpg / meta.json。
// 目录名是抓帧那一刻的时间戳（本地时区），端点只认这个形状，超出的目录名一概不认。
function shotStamp(at = Date.now()) {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function writeShotMeta(dir, meta) {
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
}

function readShotMeta(dir) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null;
  } catch {
    return null;
  }
}

/** 只留最近 keep 次：按目录名倒序（＝时间倒序），多出来的整目录删。非时间戳形状的目录一概不碰。 */
export function pruneSeeShots(base, keep = KEEP_SHOTS_MAX) {
  const root = path.resolve(base);
  const max = Math.max(0, Math.round(Number(keep)) || 0);
  let names = [];
  try {
    names = fs.readdirSync(root).filter((name) => SHOT_DIR_RE.test(name));
  } catch {
    return { kept: 0, removed: [] };
  }
  names.sort().reverse();
  const removed = [];
  for (const name of names.slice(max)) {
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
      removed.push(name);
    } catch {}
  }
  return { kept: Math.min(names.length, max), removed };
}

/** 把 yyyyMMdd-HHmmss 目录名解析成时间戳；形状不符回 0（不参与 TTL 判定）。 */
function shotStampToMs(name) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(String(name ?? ''));
  if (!m) return 0;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return Number.isFinite(d.getTime()) ? d.getTime() : 0;
}

/**
 * 留档临时目录的 TTL + 数量滚动清理（W65）。
 * 规则：目录名（=时间戳）年龄超过 ttlMs 删；剩下的按时间倒序超出 keep 的删。
 * 🔴 只认 SHOT_DIR_RE 形状的目录；album / vivian-shots / archives 等正式图库
 *    根本不在这个 root 下，绝不被扫描；解析不出时间戳的目录一律不碰；单项失败静默。
 * @returns {{removed:string[], kept:number}}
 */
export function pruneSeeShotsByTtl(base, { ttlMs = SEE_SHOT_TTL_MS, keep = SEE_SHOT_KEEP, now = Date.now() } = {}) {
  const root = path.resolve(base);
  const ttl = Math.max(0, Number(ttlMs) || 0);
  const max = Math.max(0, Math.round(Number(keep)) || 0);
  let names = [];
  try {
    names = fs.readdirSync(root).filter((name) => SHOT_DIR_RE.test(name));
  } catch {
    return { removed: [], kept: 0 };
  }
  const removed = [];
  const removeOne = (name) => {
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
      removed.push(name);
    } catch {}
  };
  const fresh = [];
  for (const name of names) {
    const at = shotStampToMs(name);
    if (at > 0 && now - at > ttl) { removeOne(name); continue; }
    fresh.push({ name, at });
  }
  fresh.sort((a, b) => b.at - a.at);
  for (const item of fresh.slice(max)) removeOne(item.name);
  return { removed, kept: Math.max(0, names.length - removed.length) };
}

/**
 * 把这一批临时帧**另存一份**到留档目录，并在调模型前先写一份 meta（ok:false）。
 * 留档是旁路：任何失败都只记一笔返回 null，绝不让一次本可以成功的陪看变成失败。
 *
 * files（文件路径）与 buffers（内存里的 JPEG）二选一：正常抓屏给 files，
 * 注入帧（验收/回归）没有临时文件，就直接给 buffers。两者都给时以 files 为准。
 *
 * @returns {{dir:string,name:string,base:string,bytes:number,frames:number}|null}
 */
export function beginSeeShots({ files, buffers, cfg = {}, at = Date.now(), capture = {} } = {}) {
  const conf = normalizeSeeConfig(cfg);
  if (!conf.keepShots) return null;
  const list = (Array.isArray(files) ? files : []).filter((file) => typeof file === 'string' && file);
  const bufs = list.length ? [] : (Array.isArray(buffers) ? buffers : []).filter((buf) => Buffer.isBuffer(buf) && buf.length > 0);
  const total = list.length || bufs.length;
  if (!total) return null;
  const base = resolveSeeShotsDir(conf);
  let dir = '';
  let name = '';
  try {
    fs.mkdirSync(base, { recursive: true });
    // 同一秒点两次（连点被 seeBusy 挡了，但别的进程/手工调用挡不住）：把秒数往后挪一格，
    // 不往目录名里加后缀 —— 形状一变，端点就认不出来了。
    for (let attempt = 0; attempt < 5 && !dir; attempt += 1) {
      name = shotStamp(at + attempt * 1000);
      const candidate = path.join(base, name);
      try {
        fs.mkdirSync(candidate);
        dir = candidate;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }
    if (!dir) return null;
    let bytes = 0;
    const writeFrame = (index, payload) => {
      const target = path.join(dir, `frame${index + 1}.jpg`);
      if (Buffer.isBuffer(payload)) fs.writeFileSync(target, payload);
      else fs.copyFileSync(payload, target);
      bytes += fs.statSync(target).size;
    };
    if (list.length) list.forEach((file, index) => writeFrame(index, file));
    else bufs.forEach((buf, index) => writeFrame(index, buf));
    writeShotMeta(dir, {
      at: new Date(at).toISOString(),
      frames: total,
      bytes,
      crop: conf.crop,
      // 这一眼抓的是哪块屏（2026-11-07）：区域名 + 人话（"主屏 2560×1440"）。
      // 以后再出现「她盯的是别的屏」，翻 meta 一眼就能看出来，不用手算 crop。
      region: textIn(capture?.region, conf.region),
      cropLabel: describeSeeCrop(conf.crop).label,
      // 这一眼是从哪儿抓的、有没有被质量闸判过（2026-11-07）：
      //   fallbackWhy / blackFrames / frozenFrames 与接口返回的字段同名，控制台和事后排查看同一份账。
      source: textIn(capture?.source, ''),
      windowTitle: textIn(capture?.windowTitle, ''),
      fallbackWhy: textIn(capture?.fallbackWhy, ''),
      blackFrames: Array.isArray(capture?.blackFrames) ? capture.blackFrames : [],
      frozenFrames: Array.isArray(capture?.frozenFrames) ? capture.frozenFrames : [],
      text: '',
      silent: false,
      latencyMs: 0,
      ok: false
    });
    pruneSeeShotsByTtl(base);
    return { dir, name, base, bytes, frames: total };
  } catch {
    // 半截目录比没有更糟（控制台会去读它的 meta）：能清就清。
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    return null;
  }
}

/**
 * 补完那次留档的 meta：她说了什么、多快、成没成、是不是有意的沉默。
 * 失败静默 —— 帧已经在了，meta 缺一句不至于要命。
 */
export function finishSeeShots(handle, { text = '', latencyMs = 0, ok = false, silent = false } = {}) {
  if (!handle?.dir) return;
  try {
    const prev = readShotMeta(handle.dir) ?? {};
    writeShotMeta(handle.dir, {
      ...prev,
      at: prev.at || new Date().toISOString(),
      frames: prev.frames || handle.frames || 0,
      bytes: prev.bytes || handle.bytes || 0,
      crop: prev.crop || '',
      text: String(text ?? ''),
      // 沉默也是成功的一次观察：帧留着，只是没说话。控制台的「最近看过」靠这个字段区分
      // 「她这次不想说」和「这次没看成」。
      silent: silent === true,
      latencyMs: Math.max(0, Math.round(Number(latencyMs) || 0)),
      ok: ok === true,
      finishedAt: new Date().toISOString()
    });
  } catch {}
}

/** 列出最近几次留档（时间倒序）。meta 读不出来的目录直接跳过，不让它污染列表。 */
export function listSeeShots({ dir, limit = 20 } = {}) {
  const root = path.resolve(dir || resolveSeeShotsDir({}));
  const max = Math.min(50, Math.max(1, Math.round(Number(limit)) || 20));
  let names = [];
  try {
    names = fs.readdirSync(root).filter((name) => SHOT_DIR_RE.test(name));
  } catch {
    return [];
  }
  names.sort().reverse();
  const out = [];
  for (const name of names) {
    if (out.length >= max) break;
    const meta = readShotMeta(path.join(root, name));
    if (!meta) continue;
    out.push({
      dir: name,
      at: String(meta.at ?? ''),
      text: String(meta.text ?? ''),
      silent: meta.silent === true,
      frames: Number(meta.frames) || 0,
      bytes: Number(meta.bytes) || 0,
      latencyMs: Number(meta.latencyMs) || 0,
      ok: meta.ok === true,
      crop: String(meta.crop ?? ''),
      // 这一眼抓的是哪儿、有没有被质量闸判过（老留档没有这些字段，回空/空数组）
      source: String(meta.source ?? ''),
      windowTitle: String(meta.windowTitle ?? ''),
      fallbackWhy: String(meta.fallbackWhy ?? ''),
      blackFrames: Array.isArray(meta.blackFrames) ? meta.blackFrames : [],
      frozenFrames: Array.isArray(meta.frozenFrames) ? meta.frozenFrames : []
    });
  }
  return out;
}

/**
 * 读回某一帧。**入参全部当敌意输入**：dir 只认 yyyyMMdd-HHmmss，n 只认 1~6，
 * 拿到路径后再核一次前缀 —— 三层都过了才读文件。
 * @returns {{ok:true, buffer:Buffer, bytes:number} | {ok:false, status:number, error:string}}
 */
export function readSeeShot({ dir, name, n } = {}) {
  const root = path.resolve(dir || resolveSeeShotsDir({}));
  const dirName = String(name ?? '');
  const frameNo = String(n ?? '');
  if (!SHOT_DIR_RE.test(dirName)) {
    return { ok: false, status: 400, error: 'dir 必须是 yyyyMMdd-HHmmss 形式的目录名（例如 20261103-145500）' };
  }
  if (!SHOT_FRAME_RE.test(frameNo)) {
    return { ok: false, status: 400, error: 'n 只能是 1~6 的整数' };
  }
  const resolved = path.resolve(path.join(root, dirName, `frame${frameNo}.jpg`));
  if (!resolved.startsWith(root + path.sep)) {
    return { ok: false, status: 400, error: '路径非法' };
  }
  let buffer;
  try {
    buffer = fs.readFileSync(resolved);
  } catch {
    return { ok: false, status: 404, error: `没有这一帧：${dirName}/frame${frameNo}.jpg（目录或文件不存在）` };
  }
  return { ok: true, buffer, bytes: buffer.length };
}

/**
 * 把一帧 JPEG 变成 **DSH 的** `PromptContentPart` 图片段。
 *
 * 🔴 形状和 Anthropic 的不一样，别混：
 *    DSH  `{ type:'image', mediaType, data, name }`（见 @deepseek-ai/dsh-host-apiproxy
 *          types/api/sessions.d.ts 的 PromptContentPart）—— 这是 `api.sessions.prompt` 的入参；
 *    Anthropic `{ type:'image', source:{ type:'base64', media_type, data } }` —— 那是本文件
 *          直连模型端点时用的（buildSeeMessage）。
 *    两处混用不会报错，只会让模型收到一个它读不懂的块（静默失效），所以单独抽出来。
 */
export function imagePartForModel(buf, name = 'screen.jpg') {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  return {
    type: 'image',
    mediaType: 'image/jpeg',
    data: buf.toString('base64'),
    name: String(name || 'screen.jpg')
  };
}

/**
 * 提问通道：「主人看着屏幕问她一句，她看着眼前这帧答」。
 *
 * 和 seeOnce 的区别：
 *   · **不抓帧**（帧由调用方给：陪看进行中最近一帧）；
 *   · **不留档**（这一帧早就在 see-shots 里了；再存一份只会让 30 个名额被回答挤掉）；
 *   · **允许沉默以外的一切**：这是回答，答不上来就是失败，不能当成"她不想说"。
 *
 * @returns {Promise<{ok:true, text:string, latencyMs:number, usage:any} | {ok:false, why:string}>}
 */
export async function askAboutFrame(opts = {}) {
  const started = Date.now();
  const cfg = normalizeSeeConfig(opts);
  const buf = Buffer.isBuffer(opts.buffer) ? opts.buffer : null;
  if (!buf || !buf.length) return { ok: false, why: '没有可用的画面帧（陪看还没看过一眼）' };
  // 问题长度夹住：它是**提示词**的一部分，别让一段贴进来的长文把 40 字的答案挤没。
  const question = String(opts.question ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!question) return { ok: false, why: '问题是空的' };
  // 本地通道（localBaseUrl 配了）不需要 DS key；只在走云端时要求。
  let apiKey = '';
  if (!cfg.localBaseUrl) {
    try {
      apiKey = resolveApiKey();
    } catch (error) {
      return { ok: false, why: `读不到 ${API_KEY_REF}：${error?.message ?? error}` };
    }
    if (!apiKey) return { ok: false, why: `没有可用的 ${API_KEY_REF}（环境变量与 DSH .credentials.yaml 都没有）` };
  }
  const recentBlock = buildRecentSaidBlock(opts.recentSaid);
  // 多屏：先声明她看的是哪块屏（不配 sources 时为空串，行为不变）。
  const sourceBlock = buildSeeSourceBlock(opts.sourceName);
  const content = [
    { type: 'text', text: ASK_FACT_PROMPT },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: buf.toString('base64') } },
    // 问题放最后：离生成那一刻最近，模型不会答着答着跑去描述图。
    { type: 'text', text: [sourceBlock, recentBlock, `【他问的】${question}`].filter(Boolean).join('\n\n') }
  ];
  const body = {
    model: textIn(opts.model, DEFAULT_MODEL),
    max_tokens: cfg.maxTokens,
    temperature: 0.5,
    // 回答要快：这是"顺口问一句"，不是让她想三秒。实测关掉思考 ~0.8 s。
    thinking: { type: 'disabled' },
    messages: [{ role: 'user', content }]
  };
  try {
    const response = await postModelAny(cfg, body, Math.max(5000, Math.min(cfg.timeoutMs, 25000)), apiKey);
    const text = extractSeeText(response);
    if (!text) {
      return { ok: false, why: `模型没说话（正文为空${response?.usage?.output_tokens ? `，输出 ${response.usage.output_tokens} token` : ''}）` };
    }
    if (isSilentText(text)) return { ok: false, why: '她没答上来（模型只回了一个减号）' };
    return { ok: true, text, latencyMs: Date.now() - started, usage: response?.usage ?? null };
  } catch (error) {
    const name = error?.name === 'TimeoutError' ? '模型调用超时' : '';
    return { ok: false, why: name || `调模型失败：${error?.message ?? error}` };
  }
}

/**
 * 抓帧 + 调模型 + 取文字。临时文件在 finally 里清理（成功失败都清）。
 *
 * opts.watch === true 时走「连续陪看」的提示词（允许沉默），并读 opts.recentSaid
 * （她最近说过的 2~3 句）拼成尾注，避免同一句话反复说；
 * opts.watchState = { silentTicks, intervalMs, nudgeDue, lastSaidAt, saidCount }
 * 只用来生成一句**长时间沉默后的提醒**和一段【说话的节奏】事实段，
 * 不含任何开口频率要求；opts.watchStatus = { kind, sinceAt, spoke, texts, sameAsPrev, seenCount } 是
 * 跨跳的状态陈述（【这一眼】），缺省 ⇒ 不出这一段；opts.watchOrigin = { by, said } 是
 * 这一轮陪看的由来（【你怎么坐在这儿的】），缺省 ⇒ 不出这一段；
 * opts.watchTime = { startedAt, now, watchedSec } 是现实时间坐标（【时间】），缺省 ⇒ 不出这一段。
 * 模型只回一个减号 ⇒ `{ok:true, silent:true, text:''}`（成功但这次不说）。
 *
 * opts.keepLastFrame === true ⇒ 额外回一个 `lastFrame`（最近一帧的 JPEG buffer），
 *   给陪看的问句通道用。**只有显式要求才回**：默认不把 200 KB 的 buffer 挂在返回值上。
 *
 * opts.frameBuffers = [Buffer] ⇒ **跳过抓屏**，直接用这些帧（验收/回归用：
 *   抓屏依赖"此刻屏幕上恰好是什么"，测不了判据；注入帧才能对比新旧提示词）。
 *
 * opts.probeOnly === true ⇒ 抓完帧、算完 16×9 指纹就返回 `{ok:true, probeOnly:true, tiny, lastFrame}`，
 *   **不拼提示词、不调模型、不留档**（陪看挂机判定专用）。
 *
 * @returns {Promise<{ok:true, silent:boolean, text:string, note:string, latencyMs:number, usage:any, frames:number, bytes:number, captureMs:number, lastFrame:Buffer|null}
 *                  | {ok:false, why:string}>}
 *   note 是陪看两行协议里「看：」那一行（这一眼的事实，**永不外发**）；单次模式恒为空串。
 */
export async function seeOnce(opts = {}) {
  const cfg = normalizeSeeConfig(opts);
  const started = Date.now();
  const injected = Array.isArray(opts.frameBuffers)
    ? opts.frameBuffers.filter((buf) => Buffer.isBuffer(buf) && buf.length > 0)
    : [];
  let cap;
  if (injected.length) {
    // 注入帧（验收/回归）没有「从哪儿抓的」这回事，单独标一个 source，别冒充整屏。
    // 2026-11-06：多屏之后注入帧也可能是真的外部来源（对端屏 / 盒子投屏），
    // 所以允许调用方用 frameSource 指名，缺省仍是 'injected'（老调用零影响）。
    cap = {
      ok: true,
      files: [],
      bufs: injected,
      bytes: injected.reduce((sum, buf) => sum + buf.length, 0),
      ms: 0,
      dir: '',
      source: textIn(opts.frameSource, 'injected')
    };
  } else {
    cap = await captureFrames({ ...cfg, ...(opts.ffmpegPath ? { ffmpegPath: opts.ffmpegPath } : {}) });
    if (!cap.ok) return { ok: false, why: `抓帧失败：${cap.error}` };
  }

  const files = cap.files;
  const dir = cap.dir;
  // ── 只探测（2026-11-07 晚，陪看挂机）────────────────────────────────────
  // 画面长时间不动时，陪看不该每 15 秒再烧一次视觉模型 —— 它只需要 16×9 指纹来判断
  // 「动没动」。opts.probeOnly === true ⇒ 抓完帧、算完 tiny 就回：
  //   **不拼提示词、不调模型、不留档**（留档也是白占盘），临时帧照旧删干净。
  // 抓帧整套（多屏 / 跟窗口 / 黑帧回退）仍然复用同一个 captureFrames，不另写一份。
  // lastFrame 只有调用方显式要 keepLastFrame 时才读出来（挂机时要拿它更新"眼前这一帧"的帧龄）。
  if (opts.probeOnly === true) {
    const bufs = Array.isArray(cap.bufs) ? cap.bufs : [];
    const lastFile = files.length ? files[files.length - 1] : '';
    let lastFrame = null;
    if (opts.keepLastFrame === true) {
      if (bufs.length) lastFrame = bufs[bufs.length - 1];
      else if (lastFile) { try { lastFrame = fs.readFileSync(lastFile); } catch {} }
    }
    // tiny：抓屏路径在 captureFrames 里已经算过（用的是第一帧）；注入帧没有 ⇒ 临时落盘算一次。
    const tiny = Buffer.isBuffer(cap.tiny) && cap.tiny.length
      ? cap.tiny
      : await probeBufferTiny(resolveFfmpeg(cfg.ffmpegPath), lastFrame, cfg.timeoutMs);
    cleanupFrames(files, dir);
    return {
      ok: true,
      probeOnly: true,
      tiny: Buffer.isBuffer(tiny) && tiny.length ? tiny : null,
      lastFrame,
      // files 在注入帧路径下是空的 ⇒ 按 bufs 数（跟正常出口同一套数法）。
      frames: files.length || bufs.length,
      bytes: cap.bytes,
      captureMs: cap.ms,
      shotsDir: '',
      source: cap.source ?? 'screen',
      fallbackWhy: cap.fallbackWhy ?? '',
      blackFrames: cap.blackFrames ?? [],
      frozenFrames: cap.frozenFrames ?? []
    };
  }
  // timeoutMs 是**整次**的上限，不是每段各一份：抓帧已经花掉的要从模型预算里扣掉，
  // 否则最坏情况 30 s 抓帧 + 30 s 调模型 = 60 s，控制台那边 45 s 就先超时、还看不见原因。
  const modelTimeoutMs = Math.max(5000, cfg.timeoutMs - cap.ms);
  // 留档发生在**调模型之前**：这样即使模型挂了/超时，控制台也能看到她当时看的到底是什么。
  const shotHandle = beginSeeShots({
    files,
    buffers: cap.bufs,
    cfg,
    at: started,
    // 质量闸的账跟着留档一起落盘：翻历史时能看出「这一眼是黑帧/冻住的旧帧」，
    // 不用再对着几张 md5 相同的 jpg 猜。
    capture: {
      source: cap.source,
      // 区域名要跟着留档走：注入帧/对端帧没有本机区域，回落到配置里的 region 即可。
      region: cap.region ?? cfg.region,
      windowTitle: cap.windowTitle,
      fallbackWhy: cap.fallbackWhy,
      blackFrames: cap.blackFrames,
      frozenFrames: cap.frozenFrames
    }
  });
  // 成功/失败都要补 meta，所以用 outcome 带到 finally 里（catch 里 return 不了两次）。
  const outcome = { ok: false, silent: false, text: '', latencyMs: 0 };
  try {
    // 本地通道（localBaseUrl 配了）不需要 DS key；只在走云端时要求。
    const apiKey = cfg.localBaseUrl ? '' : resolveApiKey();
    if (!apiKey && !cfg.localBaseUrl) {
      return { ok: false, why: `没有可用的 ${API_KEY_REF}（环境变量与 DSH .credentials.yaml 都没有）` };
    }
    // 拼图优先：grid.jpg 是模型真正"看到"的那张（N 时刻 + 时间标签）。留档仍存原始帧。
    const bufs = cap.gridFile
      ? [fs.readFileSync(cap.gridFile)]
      : Array.isArray(cap.bufs)
        ? cap.bufs
        : files.map((file) => fs.readFileSync(file));
    // 连续陪看：提示词多一段「允许沉默」，并把上几次说过的话作为尾注带进去。
    const watch = opts.watch === true;
    // 事件层模式（2026-11-08）：tick **只产事实**，不产「说：」。
    // 开关默认关（bridge 只在 socialV2.see.watch.eventOnly === true 时传这个键）⇒
    // 下面每一个三元的第一支都走回原表达式，提示词与改动前逐字节一致。
    const eventOnly = watch && opts.watchEventOnly === true;
    // 由来段在 base 与 suffix 之间：先说"你怎么坐在这儿"，再说"怎么陪"。
    // 没有 watchOrigin（单次看屏 / 旧调用方）⇒ 空串被 filter 掉 ⇒ 提示词逐字节不变。
    // 2026-11-13：调用方可以点名用哪份提示词（聊天里的视频「只产事实」直接复用
    // WATCH_FACT_PROMPT，不必假扮陪看、也不该套单次看屏那套「说一句」的规矩）。
    // 不传 ⇒ 下面每个分支与改动前逐字节一致（单次看屏、陪看、回归断言全部不受影响）。
    const promptOverride = textIn(opts.prompt, '');
    const prompt = promptOverride || (watch
      ? (eventOnly
        ? WATCH_FACT_PROMPT
        : [buildWatchBasePrompt(), buildWatchOriginBlock(opts.watchOrigin), buildWatchPromptSuffix(opts.watchState)]
          .filter(Boolean).join('\n\n'))
      : FACT_PROMPT);
    const recentBlock = watch ? buildRecentSaidBlock(opts.recentSaid) : '';
    // 【时间】（2026-11-07 晚）：现实时间坐标 —— 几点开始一起看、看了多久、时间线刻度是什么意思。
    // 放在尾注**最前面**：坐标要先讲，后面「刚才发生了什么」里的 mm:ss 才有参照系。
    // 缺 startedAt / now ⇒ 空串 ⇒ 提示词逐字节不变（单次看屏、旧调用方、测试）。
    const timeBlock = watch ? buildWatchTimeBlock(opts.watchTime) : '';
    // 「刚才发生了什么」：把事件层的时间线喂进去 —— 没有它，每跳都是"只看这 4 帧"，
    // 只能说画面元素，说不出"剧情走到哪了"。
    const timelineBlock = watch ? buildWatchTimelineBlock(opts.watchTimeline, opts.watchStartedAt) : '';
    // 「最近字幕」（2026-11-07）：屏幕字幕的 OCR 文本 —— 比听写准，所以排在【最近台词】**前面**。
    // see.js 自己不抓帧、不跑 OCR（那是 subtitle-ocr.js 的事）；这里只负责拼块。
    // 空数组 ⇒ 空串 ⇒ 提示词与改动前逐字节一致（单次看屏、没启字幕、测试）。
    const subtitleBlock = watch ? buildWatchSubtitleBlock(opts.watchSubtitles) : '';
    // 「最近台词」（2026-11-07）：录音转写补字幕没覆盖的对白。数据由调用方传进来 ——
    // see.js 自己**不读文件、不转写**，保持纯函数、可离线测。空数组 ⇒ 空串 ⇒ 提示词逐字节不变。
    // 有字幕块时才在标题里补一句「专名以【最近字幕】为准」（只加这一句）。
    const dialogueBlock = watch ? buildWatchDialogueBlock(opts.watchDialogue, { hasSubtitles: !!subtitleBlock }) : '';
    // 「你没被问的那阵子」（2026-11-07 深夜）：上一跳提问之后累积的台词。
    // 陪看改成"只在值得问时才问"以后，没被问的跳她没看过画面 —— 这段对白就是补这一块的。
    // 没传 / 空数组 ⇒ 空串 ⇒ 提示词与改动前逐字节一致（单次看屏、旧调用方、测试）。
    const sinceBlock = watch ? buildWatchSinceLastAskBlock(opts.watchSinceLastAsk) : '';
    // 「现在的状况」（2026-11-07 晚）：跨跳的状态陈述 —— 从几点起没动、这个状况里她说过哪几句。
    // 数据由 bridge 的 w.state 提供；没有（旧调用方 / 单次看屏）⇒ 空串 ⇒ 提示词逐字节不变。
    const statusBlock = watch ? buildWatchStatusBlock(opts.watchStatus) : '';
    // 【画面动态】（2026-11-21 契约 C4.3）：常驻采样器给出的纯运动事实；没传 ⇒ 空串 ⇒ 提示词逐字节不变。
    const motionBlock = watch ? buildWatchMotionBlock(opts.watchMotion) : '';
    // 【说话的节奏】（2026-11-07 晚）：跨画面也成立的「这一轮说了几句 / 上一句多久之前」。
    // 事实从 bridge 的 watchState 来（lastSaidAt 与 saidCount 同一个触发点：她开口就写），起点借 watchTime.startedAt。
    // 缺 lastSaidAt / saidCount ⇒ 空串 ⇒ 提示词与改动前逐字节一致（单次看屏、旧调用方、测试）。
    const cadenceBlock = watch
      ? buildWatchCadenceBlock({
        lastSaidAt: opts.watchState?.lastSaidAt,
        saidCount: opts.watchState?.saidCount,
        startedAt: opts.watchTime?.startedAt,
        now: Date.now(),
        kind: opts.watchStatus?.kind
      })
      : '';
    // 多屏（2026-11-06）：先告诉她**看的是哪块屏**，再讲这一轮说到哪儿了。
    // 只有调用方给了 sourceName 才有这一段 —— 默认配置（只有本机、没配 sources）下
    // 提示词与改动前逐字节一致。
    const sourceBlock = buildSeeSourceBlock(opts.sourceName);
    // 🔴 2026-11-07 17:27：「这一轮说了几句 / 上一句多久之前」整块删掉 —— 那是最典型的
    //    机械要求（可数状态直接教她按句数闭嘴）。事实块（时间线 / 台词 / 屏幕 / 她说过什么）照旧喂。
    // 事件层模式（2026-11-08）：只喂**事实块**（时间 / 时间线 / 字幕 / 台词 / 未问期间的对白 / 屏幕源）。
    //   【这一眼】【说话的节奏】【你上几次说过】都在讲"她说过什么"，那是判断与开口的上下文，
    //   tick 不再需要 —— 保留它们等于把人格判断从后门放回来。
    const tailBlock = eventOnly
      ? [timeBlock, timelineBlock, subtitleBlock, dialogueBlock, sinceBlock, motionBlock, sourceBlock].filter(Boolean).join('\n\n')
      : [timeBlock, timelineBlock, subtitleBlock, dialogueBlock, sinceBlock, statusBlock, motionBlock, cadenceBlock, sourceBlock, recentBlock].filter(Boolean).join('\n\n');
    const body = {
      model: textIn(opts.model, DEFAULT_MODEL),
      max_tokens: cfg.maxTokens,
      temperature: 0.7,
      // 2026-11-03 实测（3 帧变 2 帧、帧间 1.2s 之后）：
      //   不给 thinking 字段       4185ms  out=560   ← 默认会思考
      //   thinking budget=256      3834ms  out=540
      //   thinking {type:disabled}  783~1276ms  out=23~25  ← **答案一样准**
      //     「左边那个大推荐位变了，从《牧神记》换成了《影之刃零》」
      // ⇒ 这个任务只是「看两眼、找差异、说一句话」，长思考纯粹是浪费。
      //   所以 thinkingBudget=0 解释成【显式关闭】，而不是「不传字段」（不传 = 默认思考）。
      ...(cfg.thinkingBudget === 0
        ? { thinking: { type: 'disabled' } }
        : cfg.thinkingBudget > 0
          ? { thinking: { type: 'enabled', budget_tokens: cfg.thinkingBudget } }
          : {}),
      messages: [{ role: 'user', content: buildSeeMessage(bufs, prompt, tailBlock) }]
    };
    const response = await postModelAny(cfg, body, modelTimeoutMs, apiKey);
    const text = extractSeeText(response);
    if (!text) {
      // 🔴 这条不是「偶发」：推理模型把 max_tokens 全花在 thinking 上时就是这个形态（HTTP 200）。
      // 当成失败上报，绝不能把空串发到 QQ。
      // 🔴 注意与「沉默」的区别：这里**连减号都没有**，是异常；回了减号才是她选择不说。
      const used = response?.usage?.output_tokens;
      return {
        ok: false,
        why: `模型没说话（正文为空${used ? `，输出 ${used} token` : ''}）：max_tokens=${cfg.maxTokens} 可能全被 thinking 吃掉，调大后再试`
      };
    }
    const latencyMs = Date.now() - started;
    // 减号协议不只属于连续陪看：单次模式万一也只回一个减号，同样当成"她选择不说"，
    // 绝不能把「-」原样发到 QQ。
    // 陪看模式下还要拆出「看：」那一行 —— 那是事件层的原料，**永远不进 text**。
    const parsed = watch ? parseWatchReply(text) : null;
    // 事件层模式（2026-11-08）：**强制沉默** —— tick 不产出「说：」。
    // 模型偶尔照老习惯吐了一行「说：…」时，这里必须把它丢掉（parseWatchReply 已经把它归到
    // text，不能让它漏到 QQ）；那一行也不进 note，事件流里只有事实。
    const silent = eventOnly ? true : (parsed ? parsed.silent : isSilentText(text));
    const utterance = eventOnly ? '' : (parsed ? parsed.text : (silent ? '' : text));
    // note（事件事实）：eventOnly 下模型没照协议（没有「看：」行）时，整条回复本身就是它看到的东西，
    // 当成事实收下 —— 否则这一跳只花了钱、什么也没留下。非 eventOnly 一律保持原语义。
    const noteText = eventOnly
      ? (parsed?.note || (parsed?.formatted === true ? '' : String(text).replace(/\s+/g, ' ').trim().slice(0, 200)))
      : (parsed ? parsed.note : '');
    outcome.ok = true;
    outcome.silent = silent;
    outcome.text = utterance;
    outcome.latencyMs = latencyMs;
    return {
      ok: true,
      silent,
      // 沉默时 text 一律回空串：调用方拿到空串 + silent:true 就不会发 QQ，
      // 也不用自己再解析一遍减号。
      text: utterance,
      // 事件层（2026-11-07）：这一眼看到的**事实**（只有陪看模式有）。
      // 沉默跳也有 —— 就是它让下一跳知道"刚才发生了什么"。
      note: noteText,
      latencyMs,
      usage: response?.usage ?? null,
      // files 在「注入帧」路径下是空的（帧在内存里），这时按 bufs 数数 —— 否则面板会显示 0 帧。
      frames: files.length || (Array.isArray(cap.bufs) ? cap.bufs.length : 0),
      bytes: cap.bytes,
      captureMs: cap.ms,
      // 控制台要按这两个字段把缩略图取回来（shotsDir 只是目录名，不是绝对路径）。
      shotsDir: shotHandle?.name ?? '',
      // 回的是**实际用的**矩形（region 已在归一时折算进 crop），抓窗口时还给出窗口标题，
      // 这样控制台/验收能一眼看出「这一眼是整屏还是某个窗口」。
      crop: cap.crop ?? cfg.crop,
      // 抓的是哪块屏：region 是配置里的名字，cropLabel 是"主屏 2560×1440"这种人话。
      region: cap.region ?? cfg.region,
      cropLabel: cap.cropLabel ?? describeSeeCrop(cap.crop ?? cfg.crop).label,
      source: cap.source ?? 'screen',
      windowTitle: cap.windowTitle ?? '',
      fallbackWhy: cap.fallbackWhy ?? '',
      blackFrames: cap.blackFrames ?? [],
      frozenFrames: cap.frozenFrames ?? [],
      // 只有调用方明确要了才给：这是陪看问句通道唯一需要的东西（只留最近一帧）。
      lastFrame: opts.keepLastFrame === true ? bufs[bufs.length - 1] ?? null : null,
      // 静止度指纹（2026-11-07）：来自 captureFrames 的第一帧缩略；注入帧路径没有抓帧 ⇒ null。
      tiny: Buffer.isBuffer(cap.tiny) && cap.tiny.length ? cap.tiny : null
    };
  } catch (error) {
    const name = error?.name === 'TimeoutError' ? `模型调用超时（${Math.round(modelTimeoutMs / 1000)}s）` : '';
    return { ok: false, why: name || `调模型失败：${error?.message ?? error}` };
  } finally {
    finishSeeShots(shotHandle, {
      ok: outcome.ok,
      silent: outcome.silent,
      text: outcome.text,
      latencyMs: outcome.ok ? outcome.latencyMs : Date.now() - started
    });
    // 临时目录照旧删干净 —— 留档是「另存一份」，不是「不清理」。
    cleanupFrames(files, dir);
  }
}

/** 删掉帧文件；顺手删掉（只剩空的）临时目录。传 dir 时连目录一起清。 */
export function cleanupFrames(files, dir = '') {
  for (const file of Array.isArray(files) ? files : []) {
    try { fs.unlinkSync(file); } catch {}
  }
  const target = textIn(dir, '');
  if (!target) return;
  // 只清自己造的目录：qq-see- 前缀 + 位于 tmpdir 下。别的一概不碰。
  const resolved = path.resolve(target);
  if (!path.basename(resolved).startsWith('qq-see-')) return;
  if (path.resolve(path.dirname(resolved)) !== path.resolve(os.tmpdir())) return;
  try { fs.rmSync(resolved, { recursive: true, force: true }); } catch {}
}

// ── WhaleLife 看屏适配（WL-1，2026-11-22） ─────────────────────────────────
// 上游：WhaleLife plugin-vision v0.5.0（https://github.com/iinukami/whalelife-plugin-vision，AGPL-3.0）。
// 这里是 TARS 侧的实现层：whalelife-vision.mjs 只做纯算法 + 编排，抓屏 / 裁剪 / 灰度网格在本文件。
// 复用既有能力：窗口走 PrintWindow（captureWindowByPrintWindow）、整屏走 gdigrab（同 captureScreenBatch 的口径）、
// 缩放与灰度化走 ffmpeg。🔴 不新增依赖（不装 sharp/jimp），所有临时文件都落在 qq-see- 目录里并由 cleanupFrames 清掉。
// 🔴 所有出口（返回/错误文案/日志）都不打印明文 QQ 号、Token、路径密码。

/** 跑一次命令并把 stdout 收回来（runProcess 只收 stderr，裁剪/灰度化要读二进制输出）。 */
function runProcessCapture(cmd, args, timeoutMs, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: `启动失败：${error?.message ?? error}`, stdout: Buffer.alloc(0), stderr: '' });
      return;
    }
    const chunks = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      settle({ ok: false, error: `超时（${Math.round(timeoutMs / 1000)}s）`, stdout: Buffer.concat(chunks), stderr });
    }, Math.max(2000, Number(timeoutMs) || 10000));
    child.stdout?.on('data', (chunk) => {
      if (size < maxBytes) { chunks.push(chunk); size += chunk.length; }
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => settle({ ok: false, error: `不可用：${error?.message ?? error}`, stdout: Buffer.alloc(0), stderr }));
    child.on('close', (code) => settle({
      ok: code === 0,
      code,
      stdout: size ? Buffer.concat(chunks) : Buffer.alloc(0),
      stderr
    }));
  });
}

/**
 * 把归一化聚焦框 / 矩形串翻成 ffmpeg 的 crop 滤镜（**唯一**出口，别在别处手拼）。
 * @param {string | {x:number,y:number,width:number,height:number}} crop 矩形串 "W:H:X:Y" 或 0..1 归一化框
 * @returns {string | null} 非法输入一律 null（绝不把外部字符串直接塞进 -vf）
 */
function buildCropFilter(crop) {
  if (typeof crop === 'string') {
    const rect = crop.trim();
    return CROP_RE.test(rect) ? `crop=${rect}` : null;
  }
  if (!crop || typeof crop !== 'object') return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : NaN);
  const x = num(crop.x);
  const y = num(crop.y);
  const w = num(crop.width ?? crop.w);
  const h = num(crop.height ?? crop.h);
  if (![x, y, w, h].every((n) => Number.isFinite(n))) return null;
  const cx = Math.min(1, Math.max(0, x));
  const cy = Math.min(1, Math.max(0, y));
  const cw = Math.min(1 - cx, Math.max(0.05, w));
  const ch = Math.min(1 - cy, Math.max(0.05, h));
  if (!(cw > 0) || !(ch > 0)) return null;
  const f = (n) => Number(n.toFixed(4));
  return `crop=w=iw*${f(cw)}:h=ih*${f(ch)}:x=iw*${f(cx)}:y=ih*${f(cy)}`;
}

/**
 * 裁剪 + 等比缩到长边 <= maxSide（契约 §2，whalelife-vision 局部特写用）。
 * @param {Buffer} buffer 源 JPEG
 * @param {string | {x,y,width,height}} crop 矩形串或归一化框
 * @param {number} [maxSide=1600]
 * @returns {Promise<Buffer|null>} 失败返回 null（调用方按「没裁剪出来」处理，绝不伪造）
 */
export async function cropImageBuffer(buffer, crop, maxSide = 1600) {
  const src = Buffer.isBuffer(buffer) ? buffer : null;
  if (!src || !src.length) return null;
  const filter = buildCropFilter(crop);
  if (!filter) return null;
  const side = Math.min(4096, Math.max(160, Math.floor(Number(maxSide) || 1600)));
  let dir = '';
  try {
    dir = makeWorkDir();
  } catch {
    return null;
  }
  try {
    const inFile = path.join(dir, 'crop-in.jpg');
    const outFile = path.join(dir, 'crop-out.jpg');
    fs.writeFileSync(inFile, src);
    const ffmpeg = resolveFfmpeg('');
    // force_original_aspect_ratio=decrease：只缩不放，小图不会被拉糊。
    const run = await runProcess(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inFile,
      '-vf', `${filter},scale=${side}:${side}:force_original_aspect_ratio=decrease`,
      '-q:v', '3',
      outFile
    ], 20000);
    if (!run.ok) return null;
    const out = fs.readFileSync(outFile);
    return out.length ? out : null;
  } catch {
    return null;
  } finally {
    cleanupFrames([], dir);
  }
}

/**
 * 一帧 → 16×9 灰度网格（144 个 0..255 的数），给运动聚焦 / 关键帧 / 运动摘要共用。
 * @param {Buffer} buffer JPEG
 * @returns {Promise<number[]|null>} 算不出来返回 null（绝不把「算不出」当「画面没动」）
 */
export async function frameToLumaGrid(buffer) {
  const src = Buffer.isBuffer(buffer) ? buffer : null;
  if (!src || !src.length) return null;
  let dir = '';
  try {
    dir = makeWorkDir();
  } catch {
    return null;
  }
  try {
    const inFile = path.join(dir, 'grid-in.jpg');
    fs.writeFileSync(inFile, src);
    const ffmpeg = resolveFfmpeg('');
    const run = await runProcessCapture(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-i', inFile,
      '-vf', `scale=${TINY_W}:${TINY_H}:flags=area,format=gray`,
      '-f', 'rawvideo', '-'
    ], 8000, TINY_W * TINY_H * 4);
    if (!run.ok) return null;
    const need = TINY_W * TINY_H;
    if (run.stdout.length < need) return null;
    return Array.from(run.stdout.subarray(0, need));
  } catch {
    return null;
  } finally {
    cleanupFrames([], dir);
  }
}

// ── 整屏兜底 B：PowerShell + .NET Graphics.CopyFromScreen ────────────────────
// 为什么要这条兜底（2026-11-22 19:08:55 实机现场）：
//   screen_view(mode=snapshot, target=screen) 报
//   `[gdigrab @ ...] Failed to capture image (error 5)` + `Output file #0 does not contain any stream`
//   —— gdigrab 抓桌面走的是桌面 DC 的 BitBlt；进程跑在隔离桌面（exebox-* / 非 Default）
//      或前台是 UAC 提示 / 锁屏 / 安全桌面时，这条路直接死，而且没有任何重试价值。
//   此时还能拿到「屏幕上真实呈现的内容」的低成本办法只剩 GDI 的 CopyFromScreen
//   （.NET System.Drawing 自带，零新增依赖）。
//
// 🔴 关键：CopyFromScreen 必须在**干净的线程**上、且该线程先 SetThreadDesktop 到
//    OpenInputDesktop 拿到的交互式桌面，否则报「句柄无效」（主会话实机复现）：
//    PowerShell 主 CLR 线程已经在旧桌面上初始化过图形上下文，主线程再调 SetThreadDesktop
//    会报 170 ERROR_BUSY，于是 CopyFromScreen 拿不到交互式桌面句柄。
//    真解：在 C# 里 new 一条干净 Thread，线程内第一件事 OpenInputDesktop + SetThreadDesktop，
//    然后在**同一条线程**里算虚拟桌面、建 Bitmap、CopyFromScreen、缩放、存 JPEG。
//    （主会话同环境实测：隔离桌面下抓到 59,605 B 真图，非黑像素 17,17,20）
//
// 口径必须与 gdigrab 那条路**逐项对齐**，否则下游 collectFrames / auditFrames / 拼图会看出差异：
//   · crop 是 W:H:X:Y，原点 = 虚拟桌面左上角（与 gdigrab 图内坐标同义，见 describeSeeCrop）；
//   · 输出宽固定 FRAME_WIDTH(=1280)、高按原比例（等价 `scale=1280:-1`，宽高取偶数）；
//   · JPEG quality 85（等价 `-q:v 5`）。
//   crop 超出虚拟桌面的部分留黑，**不改变输出尺寸** —— 尺寸一变下游就会当成另一块屏。
//   多屏负起点：虚拟桌面用 SM_XVIRTUALSCREEN/SM_YVIRTUALSCREEN（可为负），
//   crop 的 X/Y 是「图内坐标」，要先加虚拟桌面起点再求交。
//   DPI：先 SetProcessDPIAware()，否则高分屏上 GetSystemMetrics 给的是缩放后的逻辑像素。
// 🔴 安全：crop / 输出路径 / 宽度全部走环境变量，脚本是常量，一个字都不拼进脚本（同 WINDOW_PS_SCRIPT）。
// 🔴 全黑必须记账：锁屏 / 安全桌面 / UAC 提示下 CopyFromScreen 不报错但只能拿到黑图，
//    这种情况照收（与 captureScreenBatch 的黑帧口径一致：照收但留证据），由调用方打警告。
const COPY_SCREEN_PS_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Drawing
# Add-Type 现场编译 C# 时必须显式给 System.Drawing 的引用，否则报
# 「命名空间 System.Drawing 中不存在类型或命名空间名称 Imaging（是否缺少程序集引用?）」。
$drawRef = [System.Drawing.Bitmap].Assembly.Location
Add-Type -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;

public class SeeShot {
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(int flags, bool inherit, int access);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr hDesk);
  [DllImport("user32.dll", SetLastError = true)] static extern bool CloseDesktop(IntPtr hDesk);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

  // DESKTOP_READOBJECTS | CREATEMENU | CREATEWINDOW | WRITEOBJECTS | SWITCHDESKTOP
  const int DESKTOP_ACCESS = 0x0001 | 0x0002 | 0x0004 | 0x0040 | 0x0100;

  public bool Ok;
  public string Reason = "";
  public string Error = "";
  public int SrcW, SrcH, OutW, OutH, CapturedW, CapturedH, NonBlack;
  public bool DeskOpen, DeskSet;
  public int DeskErr, SetErr;
  public long Ms;

  static ImageCodecInfo JpegCodec() {
    ImageCodecInfo[] all = ImageCodecInfo.GetImageEncoders();
    for (int i = 0; i < all.Length; i++) {
      if (all[i].MimeType == "image/jpeg") return all[i];
    }
    return null;
  }

  public static SeeShot Capture(string outPath, int cw, int ch, int cx, int cy, int wantW) {
    SeeShot r = new SeeShot();
    r.SrcW = cw; r.SrcH = ch;
    try { SetProcessDPIAware(); } catch {}
    System.Diagnostics.Stopwatch sw = System.Diagnostics.Stopwatch.StartNew();
    Thread t = new Thread(delegate() {
      IntPtr desk = IntPtr.Zero;
      try {
        desk = OpenInputDesktop(0, false, DESKTOP_ACCESS);
        r.DeskOpen = (desk != IntPtr.Zero);
        r.DeskErr = Marshal.GetLastWin32Error();
        if (desk != IntPtr.Zero) {
          r.DeskSet = SetThreadDesktop(desk);
          r.SetErr = Marshal.GetLastWin32Error();
        }
        // 虚拟桌面（DPI 感知后是物理像素口径，多屏可为负起点）
        int vx = GetSystemMetrics(76);
        int vy = GetSystemMetrics(77);
        int vw = GetSystemMetrics(78);
        int vh = GetSystemMetrics(79);
        int absX = vx + cx;
        int absY = vy + cy;
        int ix1 = Math.Max(absX, vx);
        int iy1 = Math.Max(absY, vy);
        int ix2 = Math.Min(absX + cw, vx + vw);
        int iy2 = Math.Min(absY + ch, vy + vh);
        if ((ix2 - ix1) <= 0 || (iy2 - iy1) <= 0) {
          r.Reason = "out-of-screen";
          r.Error = "crop 矩形完全落在虚拟桌面之外（crop=" + cw + ":" + ch + ":" + cx + ":" + cy +
                    "，虚拟桌面 " + vx + "," + vy + " " + vw + "x" + vh + "）";
          return;
        }
        int dx = ix1 - absX;
        int dy = iy1 - absY;
        int rw = ix2 - ix1;
        int rh = iy2 - iy1;
        r.CapturedW = rw;
        r.CapturedH = rh;
        using (Bitmap bmp = new Bitmap(cw, ch, PixelFormat.Format32bppRgb)) {
          using (Graphics g = Graphics.FromImage(bmp)) {
            g.Clear(Color.Black);
            g.CopyFromScreen(ix1, iy1, dx, dy, new Size(rw, rh), CopyPixelOperation.SourceCopy);
          }
          // 全黑采样（同 WINDOW_PS_SCRIPT 的判据）
          int stepX = Math.Max(1, cw / 24);
          int stepY = Math.Max(1, ch / 24);
          for (int y = 0; y < ch; y += stepY) {
            for (int x = 0; x < cw; x += stepX) {
              Color c = bmp.GetPixel(x, y);
              if (c.R != 0 || c.G != 0 || c.B != 0) r.NonBlack++;
            }
          }
          // 缩放：宽固定 wantW、高按比例（与 ffmpeg 的 scale=wantW:-1 同口径，宽高取偶数）
          double scale = (double)wantW / (double)cw;
          int tw = (int)Math.Round(cw * scale);
          int th = (int)Math.Round(ch * scale);
          if ((tw % 2) != 0) tw++;
          if ((th % 2) != 0) th++;
          if (tw < 2) tw = 2;
          if (th < 2) th = 2;
          using (Bitmap dst = new Bitmap(tw, th, PixelFormat.Format24bppRgb)) {
            using (Graphics dg = Graphics.FromImage(dst)) {
              dg.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
              dg.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
              dg.DrawImage(bmp, 0, 0, tw, th);
            }
            EncoderParameters ep = new EncoderParameters(1);
            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 85L);
            dst.Save(outPath, JpegCodec(), ep);
          }
          r.OutW = tw;
          r.OutH = th;
          r.Ok = true;
        }
      } catch (Exception ex) {
        r.Ok = false;
        r.Reason = "copyscreen-failed";
        r.Error = ex.Message + "（deskOpen=" + r.DeskOpen + " err=" + r.DeskErr +
                  "，setDesktop=" + r.DeskSet + " err=" + r.SetErr + "）";
      } finally {
        if (desk != IntPtr.Zero) { try { CloseDesktop(desk); } catch {} }
        r.Ms = sw.ElapsedMilliseconds;
      }
    });
    t.IsBackground = true;
    t.Start();
    t.Join();
    if (r.Ms == 0) r.Ms = sw.ElapsedMilliseconds;
    return r;
  }
}
'@ -ReferencedAssemblies $drawRef

$outPath = $env:SEE_SCR_OUT
$cropSpec = $env:SEE_SCR_CROP
$wantW = 1280
if ($env:SEE_SCR_WIDTH) { $wantW = [int]$env:SEE_SCR_WIDTH }
if ($wantW -lt 320) { $wantW = 320 }

try {
  $parts = $cropSpec.Split([char]58)
  $cw = [int]$parts[0]
  $chh = [int]$parts[1]
  $cx = [int]$parts[2]
  $cy = [int]$parts[3]
  if ($cw -le 0 -or $chh -le 0) { throw "crop 尺寸非法：$cropSpec" }

  $r = [SeeShot]::Capture($outPath, $cw, $chh, $cx, $cy, $wantW)
  @{ ok = $r.Ok; reason = $r.Reason; error = $r.Error; outW = $r.OutW; outH = $r.OutH; srcW = $r.SrcW; srcH = $r.SrcH; capturedW = $r.CapturedW; capturedH = $r.CapturedH; black = ($r.Ok -and $r.NonBlack -eq 0); nonBlack = $r.NonBlack; deskOpen = $r.DeskOpen; deskSet = $r.DeskSet; deskErr = $r.DeskErr; setErr = $r.SetErr; ms = $r.Ms } | ConvertTo-Json -Compress
} catch {
  @{ ok = $false; reason = 'script-failed'; error = $_.Exception.Message } | ConvertTo-Json -Compress
  exit 0
}
`;

/**
 * 把上面那段常量写成 .ps1。**必须带 BOM**：PowerShell 5.1 用 -File 读脚本时按 ANSI 解码，
 * 不带 BOM 的话脚本里的中文注释和中文错误文案会变成乱码（实测）。
 */
function writeScreenScript(dir) {
  const file = path.join(dir, 'see-screen.ps1');
  fs.writeFileSync(file, `\ufeff${COPY_SCREEN_PS_SCRIPT}`, 'utf8');
  return file;
}

/** 把 `W:H:X:Y` 拆成数字（与 CROP_RE 同一口径，调用方保证已过白名单）。 */
export function parseSeeCropRect(crop) {
  const text = String(crop ?? '').trim();
  if (!CROP_RE.test(text)) return null;
  const [w, h, x, y] = text.split(':').map((n) => Number(n));
  return { w, h, x, y };
}

/** 文件真的有字节（ffmpeg 退出 0 也可能写个 0 字节文件，绝不信退出码）。 */
function frameHasBytes(file) {
  try {
    return fs.statSync(file).size > 0;
  } catch {
    return false;
  }
}

/**
 * 兜底抓屏：PowerShell + .NET CopyFromScreen，口径与 gdigrab 完全相同（crop / 1280 宽 / JPEG 85）。
 * @returns {Promise<{ok:true, buffer:Buffer, outW:number, outH:number, black:boolean} | {ok:false, reason:string, error:string}>}
 */
async function captureScreenByCopyFromScreen({ crop, out, dir, timeoutMs }) {
  const rect = parseSeeCropRect(crop);
  if (!rect) return { ok: false, reason: 'bad-crop', error: `兜底抓屏矩形不合法（${String(crop).slice(0, 40)}）` };
  const scriptFile = writeScreenScript(dir);
  const run = await runPowerShell(scriptFile, {
    SEE_SCR_MODE: 'shot',
    SEE_SCR_CROP: String(crop).trim(),
    SEE_SCR_OUT: String(out ?? ''),
    SEE_SCR_WIDTH: String(FRAME_WIDTH)
  }, Math.max(3000, Math.min(Number(timeoutMs) || WINDOW_PS_TIMEOUT_MS, WINDOW_PS_TIMEOUT_MS)));

  const json = parsePsJson(run);
  if (json.ok !== true) {
    const reason = String(json.reason ?? 'unknown');
    const detail = String(json.error ?? run.error ?? '未知错误');
    const hint = reason === 'out-of-screen'
      ? '检查 config.json 的 socialV2.see.regions：crop 的原点是虚拟桌面左上角，不是物理屏坐标'
      : '多为锁屏 / 安全桌面 / Session 0 / 当前进程无交互式桌面访问权：确认 bridge 跑在已登录的桌面会话里、屏幕未锁、未被 UAC 提示占住';
    return { ok: false, reason, error: `CopyFromScreen 兜底抓屏失败：${detail}（排查：${hint}）` };
  }

  // 退出 0 也要核对产物：非空 + JPEG 头（SOI 0xFFD8），绝不把空图/坏图喂给下游。
  let buffer = null;
  try {
    buffer = fs.readFileSync(out);
  } catch (error) {
    return { ok: false, reason: 'read-failed', error: `兜底抓屏写盘后读不到文件：${error?.message ?? error}` };
  }
  if (!buffer || buffer.length < 4) return { ok: false, reason: 'empty-file', error: '兜底抓屏产出空文件' };
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return { ok: false, reason: 'not-jpeg', error: '兜底抓屏产出的不是合法 JPEG（文件头不对）' };
  // 排障用：证明这次真的是「干净线程 + SetThreadDesktop 到交互式桌面」抓到的，而不是又跑在主线程旧桌面上。
  console.log(`[see] CopyFromScreen 兜底成功 crop=${crop} → ${Number(json.outW) || 0}×${Number(json.outH) || 0}（deskOpen=${json.deskOpen} deskSet=${json.deskSet} deskErr=${json.deskErr} setErr=${json.setErr} ${Number(json.ms) || 0}ms）`);
  return {
    ok: true,
    buffer,
    outW: Number(json.outW) || 0,
    outH: Number(json.outH) || 0,
    black: json.black === true,
    deskOpen: json.deskOpen === true,
    deskSet: json.deskSet === true
  };
}

/**
 * 整屏单帧，三级后端：WGC（gfxcapture）→ gdigrab → CopyFromScreen。
 *
 * 为什么要三级（W46）：
 *   · gdigrab 与 CopyFromScreen 都是 GDI，抓 Chrome 网页全屏的硬件合成画面只有黑帧（实测）；
 *   · gfxcapture 走 DWM 合成，同一块屏能出真画面，但只有 ffmpeg 8.1+ 才有，且抓不了跨屏 crop；
 *   · 所以：能用 WGC 就用，参数不合适（跨屏 / 没 monitor 源）或抓失败就整条退 gdi，
 *     最后再留 CopyFromScreen 兜住 error 5 / 锁屏这类 GDI 也抓不到的情况。
 * 返回的 `backend` 是给验收/排障看的真值：'wgc' / 'gdigrab' / 'copyfromscreen'。
 */
async function grabScreenFrameToFile({ crop, ffmpeg, out, timeoutMs, dir = '', captureMode = 'auto', monitorIdx = null }) {
  const budget = Math.max(3000, Number(timeoutMs) || 20000);
  const mode = normalizeCaptureMode(captureMode);
  // 'full' 哨兵在进任何后端前解析成真实矩形；解析不出来就保留原值，交给既有闸口拒绝。
  const cropRect = (await resolveCropString(crop)) || crop;
  let wgcError = '';
  if (mode !== 'gdi') {
    const caps = await probeCaptureCapabilities(ffmpeg);
    if (!caps.ok || !caps.gfxcapture) {
      wgcError = caps.ok ? '当前 ffmpeg 没有 gfxcapture（需要 8.1+ 的 full build）' : `探测失败：${caps.error}`;
    } else {
      const monitors = await listMonitors();
      if (!monitors.ok) {
        wgcError = `列显示器失败：${monitors.error}`;
      } else {
        const built = buildGfxcaptureArgs({ target: 'screen', crop: cropRect, monitors: monitors.monitors, monitorIdx, out, width: FRAME_WIDTH });
        if (!built.ok) {
          // 跨屏 crop / monitor_idx 缺失：gfxcapture 做不了，安静退 gdi（这是预期路径，不是异常）
          wgcError = built.error;
        } else {
          const run = await runProcess(ffmpeg, built.args, budget);
          if (run.ok && frameHasBytes(out)) {
            try {
              const buffer = fs.readFileSync(out);
              if (buffer.length) return { ok: true, buffer, backend: 'wgc', outW: FRAME_WIDTH, outH: 0 };
            } catch (error) {
              return { ok: false, error: `读帧失败：${error?.message ?? error}` };
            }
          }
          wgcError = run.ok
            ? 'gfxcapture 产出的帧是空文件'
            : (run.error || `gfxcapture 退出码 ${run.code}${String(run.stderr || '').trim() ? `：${String(run.stderr).trim().slice(0, MAX_STDERR_CHARS)}` : ''}`);
        }
      }
    }
    if (wgcError) {
      // wgc 模式是排障开关：明确要求 WGC 时不许悄悄换后端，否则人会以为「验的就是 WGC」。
      if (mode === 'wgc') return { ok: false, reason: 'wgc-unavailable', error: `WGC 抓屏不可用：${wgcError}` };
      console.warn(`[see] WGC 不可用（${wgcError}）→ 退 gdigrab（crop=${crop}）`);
    }
  }

  const run = await runProcess(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'gdigrab', '-framerate', '10', '-i', 'desktop',
    '-frames:v', '1',
    '-vf', `crop=${cropRect},scale=${FRAME_WIDTH}:-1`,
    '-q:v', '5',
    out
  ], budget);
  if (run.ok && frameHasBytes(out)) {
    try {
      const buffer = fs.readFileSync(out);
      if (buffer.length) return { ok: true, buffer, backend: 'gdigrab' };
    } catch (error) {
      return { ok: false, error: `读帧失败：${error?.message ?? error}` };
    }
  }
  // 主路失败：错误原样留档，不掩盖，再试兜底
  const ffErr = run.ok
    ? 'gdigrab 产出的帧是空文件'
    : (run.error || `ffmpeg 退出码 ${run.code}${String(run.stderr || '').trim() ? `：${String(run.stderr).trim().slice(0, MAX_STDERR_CHARS)}` : ''}`);

  let ownDir = false;
  if (!dir) {
    try { dir = makeWorkDir(); ownDir = true; } catch (error) {
      return { ok: false, error: `${ffErr}；兜底抓屏建临时目录失败：${error?.message ?? error}` };
    }
  }
  try {
    const fb = await captureScreenByCopyFromScreen({ crop: cropRect, out, dir, timeoutMs });
    if (!fb.ok) return { ok: false, error: `${ffErr}；${fb.error}`, ffmpegError: ffErr };
    console.warn(`[see] gdigrab 抓屏失败（${ffErr}）→ 已用 CopyFromScreen 兜底成功（crop=${crop}）`);
    if (fb.black) {
      console.warn('[see] 兜底帧全黑：可能是锁屏 / 安全桌面 / UAC 提示占住前台，照收但已记账');
    }
    return { ok: true, buffer: fb.buffer, backend: 'copyfromscreen', outW: fb.outW, outH: fb.outH, ffmpegError: ffErr, black: fb.black };
  } finally {
    if (ownDir) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }
}

/**
 * 按目标抓一帧（契约 §2）：'window' 走 PrintWindow（能抓被遮挡窗口）、'screen' 只抓主显示器、'region' 取配置预设。
 * W65 扩展：targetKind='monitor' 抓指定显示器整块；targetKind='window' 优先 hwnd 走 gfxcapture，其次标题走原 PrintWindow 链。
 *
 * @param {object} opts { target, title, region, seeCfg, targetKind, monitorIndex, windowTitle, hwnd }
 * @returns {Promise<{ok:true, buffer:Buffer, width:number, height:number, targetLabel:string} | {ok:false, error:string}>}
 *   🔴 窗口关了 / 最小化 / 抓不到，一律如实失败（绝不静默退成整屏顶替）。
 */
export async function captureScreenTargetFrame({ target = 'window', title = '', region = '', seeCfg = {}, targetKind = '', monitorIndex = null, windowTitle: wantTitle = '', hwnd = 0 } = {}) {
  const kind = SEE_TARGET_KINDS.includes(targetKind) ? targetKind : '';
  const mode = ['window', 'screen', 'region'].includes(target) ? target : 'window';
  const ffmpeg = resolveFfmpeg(seeCfg?.ffmpegPath ?? '');
  let dir = '';
  try {
    dir = makeWorkDir();
  } catch (error) {
    return { ok: false, error: `建临时目录失败：${error?.message ?? error}` };
  }
  try {
    // ── W65：OBS 式锁定单块显示器 ────────────────────────────────────────────
    if (kind === 'monitor') {
      const mon = await listMonitors();
      if (!mon.ok) return { ok: false, error: `列显示器失败：${mon.error}` };
      const hit = resolveSeeTarget({ targetKind: 'monitor', monitorIndex }, { monitors: mon.monitors, windows: [] });
      if (!hit.ok) return { ok: false, error: hit.error };
      const out = path.join(dir, 'frame1.jpg');
      const run = await grabScreenFrameToFile({ crop: hit.crop, ffmpeg, out, timeoutMs: seeCfg?.timeoutMs, dir, captureMode: seeCfg?.captureMode, monitorIdx: hit.monitorIndex });
      if (!run.ok) return { ok: false, error: `抓显示器失败：${run.error}` };
      const buffer = fs.readFileSync(out);
      if (!buffer.length) return { ok: false, error: '显示器抓到空帧' };
      return {
        ok: true,
        buffer,
        width: Number(run.outW) || 0,
        height: Number(run.outH) || 0,
        backend: run.backend || 'gdigrab',
        targetLabel: hit.name,
        targetKind: 'monitor',
        targetName: hit.name,
        monitorIndex: hit.monitorIndex
      };
    }

    // ── window ──────────────────────────────────────────────────────────────
    if (mode === 'window') {
      let windowTitle = String(wantTitle || title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, WINDOW_TITLE_MAX);
      if (!windowTitle) {
        const fg = await resolveForegroundWindow();
        if (!fg.ok) return { ok: false, error: `没指定窗口标题，且取不到前台窗口：${fg.error}` };
        windowTitle = String(fg.title).trim();
      }
      const scriptFile = writeWindowScript(dir);
      const out = path.join(dir, 'frame1.jpg');
      const capMode = normalizeCaptureMode(seeCfg?.captureMode);
      // W46：先 WGC（能抓 Chrome 全屏），抓不到再 PrintWindow（能抓被遮挡），最后 gdigrab。
      let usedWgc = false;
      let shot = { ok: false, error: '未尝试' };
      if (capMode !== 'gdi') {
        const caps = await probeCaptureCapabilities(ffmpeg);
        if (caps.ok && caps.gfxcapture) {
          const directHwnd = Number(hwnd) > 0 ? Number(hwnd) : 0;
          if (directHwnd) {
            shot = await captureWindowByGfxcapture({ ffmpeg, hwnd: directHwnd, out });
            usedWgc = shot.ok;
          } else {
            const found = await resolveWindowHwndByTitle(windowTitle);
            if (found.ok) {
              shot = await captureWindowByGfxcapture({ ffmpeg, hwnd: found.hwnd, out });
              usedWgc = shot.ok;
            } else {
              shot = { ok: false, error: found.error };
            }
          }
        } else {
          shot = { ok: false, error: caps.ok ? '当前 ffmpeg 没有 gfxcapture' : caps.error };
        }
        if (!shot.ok && capMode === 'wgc') return { ok: false, error: `窗口「${windowTitle}」WGC 抓取失败：${shot.error}` };
      }
      if (!shot.ok) shot = await captureWindowByPrintWindow({ title: windowTitle, out, scriptFile });
      let usedGdigrab = false;
      if (!shot.ok) {
        // 兜底与 batch 一致：PrintWindow 拿不到（GPU 合成/最小化）时用 gdigrab 抓屏幕上那块，
        //   但它抓不到被遮挡的窗口 —— 所以只在明确成功后返回。
        const fallback = await captureWindowByGdigrab({ ffmpeg, title: windowTitle, out });
        if (!fallback.ok) {
          return { ok: false, error: `窗口「${windowTitle}」抓取失败：${shot.error}；${fallback.error}` };
        }
        usedGdigrab = true;
      }
      const buffer = fs.readFileSync(out);
      if (!buffer.length) return { ok: false, error: `窗口「${windowTitle}」抓到空帧` };
      return {
        ok: true,
        buffer,
        width: (usedGdigrab || usedWgc) ? 0 : (Number(shot.outW) || 0),
        height: (usedGdigrab || usedWgc) ? 0 : (Number(shot.outH) || 0),
        backend: usedWgc ? 'wgc' : (usedGdigrab ? 'gdigrab' : 'printwindow'),
        targetLabel: `窗口:${windowTitle}`,
        targetKind: 'window',
        targetName: `窗口「${windowTitle}」`,
        hwnd: Number(hwnd) || 0
      };
    }

    // ── screen / region：都折算成「一个矩形」再抓 ─────────────────────────────
    const cfg = normalizeSeeConfig({ ...(seeCfg || {}), window: { enabled: false } });
    let crop = '';
    let label = '';
    if (mode === 'region') {
      const name = String(region ?? '').trim();
      if (!name) return { ok: false, error: 'target=region 但没给 region 名' };
      const rect = cfg.regions?.[name];
      if (!rect) return { ok: false, error: `区域「${name}」未配置（在 config.json 的 socialV2.see.regions 里加）` };
      crop = rect;
      label = `区域:${name}`;
    } else {
      // 主屏优先：regions.main 是显式主屏口径（默认配置里 main = 主显示器）；没有就退回第一条配置矩形。
      crop = cfg.regions?.main || cfg.crop;
      label = '主屏幕';
    }
    if (!CROP_RE.test(String(crop))) return { ok: false, error: `抓屏矩形不合法（${String(crop).slice(0, 40)}）` };
    const out = path.join(dir, 'frame1.jpg');
    const run = await grabScreenFrameToFile({ crop, ffmpeg, out, timeoutMs: cfg.timeoutMs, dir, captureMode: cfg.captureMode, monitorIdx: cfg.monitorIdx });
    if (!run.ok) return { ok: false, error: `抓屏失败：${run.error}` };
    // backend 是给验收/排障看的：gdigrab（主路）还是 copyfromscreen（error 5 兜底）。
    return {
      ok: true,
      buffer: run.buffer,
      width: Number(run.outW) || 0,
      height: Number(run.outH) || 0,
      backend: run.backend || 'gdigrab',
      targetLabel: label
    };
  } catch (error) {
    return { ok: false, error: `抓屏异常：${error?.message ?? error}` };
  } finally {
    cleanupFrames([], dir);
  }
}


// ── W229-B LIVE-PREVIEW-STREAM-BEGIN ─────────────────────────────────────────
// 持久预览流（WGC/gfxcapture 优先，gdigrab 兜底）→ 连续 JPEG → bridge.js 的
// `GET /api/see/stream`（multipart/x-mixed-replace）。
//
// 设计口径（改之前先读，别回退既有行为）：
//   · 这一段**只新增**：`captureFrames` / `seeOnce` / `buildGfxcaptureArgs`（文件输出型）一字未动，
//     `/api/see/shot` 不带 `?preview=1` 的老路径继续走原来那条，不经过这里。
//   · 每路 session 一个 ffmpeg 子进程，session 按「目标 + 宽度 + 帧率」的 key 复用：
//     同一目标只跑一个进程，多个订阅者共享。上限 3 路，订阅者全退后 1800ms 宽限再收尸。
//   · 收尸必须真收：SIGTERM → 1s → SIGKILL，表里条目立即删；退出时 stopAll 强制 SIGKILL，
//     保证桥退出后没有孤儿 ffmpeg。
//   · 背压：慢客户端只丢帧，绝不把内存堆爆（判据在 bridge 侧，纯函数在文件末尾）。
//   · splitter 是字节级的：`0xFF` 跨 chunk、单 chunk 多帧、超大帧都要能扛（见 test-w229-see-stream）。
export const LIVE_STREAM_MAX_SESSIONS = 3;
export const LIVE_STREAM_IDLE_GRACE_MS = 1800;
export const LIVE_STREAM_FIRST_FRAME_TIMEOUT_MS = 2800;
export const LIVE_STREAM_KILL_GRACE_MS = 1000;
export const LIVE_STREAM_LATEST_MAX_AGE_MS = 1500;
export const LIVE_STREAM_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const LIVE_STREAM_MAX_PENDING_BYTES = 8 * 1024 * 1024;
export const LIVE_STREAM_MAX_BUFFERED_BYTES = 256 * 1024;

const LIVE_JPEG_SOI = Buffer.from([0xff, 0xd8]);
const LIVE_JPEG_EOI = Buffer.from([0xff, 0xd9]);

function liveInt(raw, def, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return Math.min(max, Math.max(min, def));
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** hwnd 可能是十进制也可能是 0x1A2B（DWM 打印的就是十六进制），认两种，不认就地清零。 */
function liveHwnd(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 0;
  const n = /^0x[0-9a-f]+$/i.test(s) ? Number.parseInt(s.slice(2), 16) : Number(s);
  return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : 0;
}

/**
 * 目标归一化 —— 同时产出 session key。
 * key 必须同时包含目标身份与 maxWidth/fps，否则不同目标会互相串结果：
 *   ['local', 'window'|'monitor', 'hwnd:123'|'mon:0', crop, maxWidth, fps].join('|')
 */
export function normalizeLiveStreamTarget(raw = {}) {
  const t = raw && typeof raw === 'object' ? raw : {};
  const wantWindow = String(t.targetKind ?? '').trim().toLowerCase() === 'window';
  const hwnd = liveHwnd(t.hwnd);
  const targetKind = wantWindow && hwnd > 0 ? 'window' : 'monitor';
  const monitorIndex = liveInt(t.monitorIndex, 0, 0, 15);
  const cropText = String(t.crop ?? '').trim();
  const crop = CROP_RE.test(cropText) ? cropText : '';
  const maxWidth = liveInt(t.maxWidth, 960, 320, 1920);
  const fps = liveInt(t.fps, 15, 5, 20);
  const targetId = targetKind === 'window' ? `hwnd:${hwnd}` : `mon:${monitorIndex}`;
  const key = ['local', targetKind, targetId, crop, String(maxWidth), String(fps)].join('|');
  return { targetKind, hwnd: targetKind === 'window' ? hwnd : 0, monitorIndex, crop, maxWidth, fps, key };
}

/**
 * 字节级 JPEG 切分器：SOI(FFD8)…EOI(FFD9)。
 * 返回 { push(chunk), reset(), stats }；onFrame(buffer, seq) 拿到的是**完整帧的拷贝**。
 * 边界契约：0xFF 落在 chunk 末尾、单 chunk 多帧、无 SOI 的垃圾前缀、超大帧（> maxFrameBytes）
 * 都有明确分工：能拼就拼，拼不出来就丢，绝不让 pending 无界增长。
 */
export function createJpegStreamSplitter(onFrame, opts = {}) {
  const maxFrame = liveInt(opts.maxFrameBytes, LIVE_STREAM_MAX_FRAME_BYTES, 4096, 64 * 1024 * 1024);
  const maxPending = liveInt(opts.maxPendingBytes, LIVE_STREAM_MAX_PENDING_BYTES, maxFrame * 2, 256 * 1024 * 1024);
  let pending = Buffer.alloc(0);
  const stats = { frames: 0, bytes: 0, droppedOversize: 0, droppedPending: 0 };

  function keepHalfHeader(buf) {
    return buf.length && buf[buf.length - 1] === 0xff ? buf.subarray(buf.length - 1) : Buffer.alloc(0);
  }

  function drain() {
    for (;;) {
      if (pending.length < 4) return; // 最小 JPEG 也远大于 4 字节，不够就不可能成帧
      const soi = pending.indexOf(LIVE_JPEG_SOI);
      if (soi < 0) { pending = keepHalfHeader(pending); return; }
      if (soi > 0) pending = pending.subarray(soi);
      const eoi = pending.indexOf(LIVE_JPEG_EOI, 2);
      if (eoi < 0) {
        if (pending.length > maxPending) { stats.droppedPending += 1; pending = keepHalfHeader(pending); }
        return;
      }
      const frame = pending.subarray(0, eoi + 2);
      pending = pending.subarray(eoi + 2);
      if (frame.length > maxFrame) { stats.droppedOversize += 1; continue; }
      stats.frames += 1;
      stats.bytes += frame.length;
      try { onFrame(Buffer.from(frame), stats.frames); } catch { /* 订阅者自己的异常不能拖死采集 */ }
    }
  }

  return {
    push(chunk) {
      if (!chunk || !chunk.length) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      pending = pending.length ? Buffer.concat([pending, buf]) : buf;
      drain();
    },
    reset() { pending = Buffer.alloc(0); },
    stats
  };
}

/**
 * 组连续 MJPEG 的 ffmpeg 参数（输出到 stdout，image2pipe）。
 * gfxcapture 是 **-filter_complex 里的视频滤镜源**，不是 `-f gfxcapture -i`：
 * 语法照 see.js 的 buildGfxcaptureArgs（L2756 注释 / L2837 实参）写，别信别的文档小结。
 * 返回 { ok:true, backend, target, args } | { ok:false, backend, reason, error }。
 */
export function buildLiveStreamFfmpegArgs(rawTarget = {}, backend = 'gfxcapture', monitorList = null) {
  const target = normalizeLiveStreamTarget(rawTarget);
  const wantGfx = String(backend ?? '').toLowerCase() !== 'gdigrab';
  // 注意：**不能**加 `-flags low_delay` —— 本机 ffmpeg 9.0.2 的 mjpeg 编码器会直接
  // 报「low delay forcing is only available for mpeg2」并打不开编码器（实测 status=-22）。
  const head = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-fflags', 'nobuffer'];
  const tail = ['-an', '-sn', '-dn', '-c:v', 'mjpeg', '-q:v', '6', '-f', 'image2pipe', 'pipe:1'];
  const scaleExpr = `scale='min(${target.maxWidth},iw)':-2`;

  if (wantGfx) {
    let src = '';
    if (target.targetKind === 'window') {
      // 窗口模式不做 crop（gfxcapture 的 crop 是屏幕坐标，套到窗口上会歪）。
      src = `gfxcapture=hwnd=${target.hwnd}:max_framerate=${target.fps}`;
    } else {
      const list = Array.isArray(monitorList) ? monitorList : [];
      let monitorIdx = target.monitorIndex;
      let cropPart = '';
      if (target.crop) {
        const mapped = mapCropToMonitor(target.crop, list);
        if (!mapped.ok) {
          return { ok: false, backend: 'gfxcapture', reason: mapped.reason, error: mapped.error, target };
        }
        monitorIdx = mapped.monitorIdx;
        const mon = mapped.monitor;
        const local = mapped.local;
        cropPart = `:crop_left=${local.x}:crop_top=${local.y}`
          + `:crop_right=${Math.max(0, Number(mon.w) - local.x - local.w)}`
          + `:crop_bottom=${Math.max(0, Number(mon.h) - local.y - local.h)}`;
      }
      src = `gfxcapture=monitor_idx=${monitorIdx}:max_framerate=${target.fps}${cropPart}`;
    }
    const chain = `${src},hwdownload,format=bgra,${scaleExpr},format=yuvj420p`;
    return { ok: true, backend: 'gfxcapture', target, args: [...head, '-filter_complex', chain, ...tail] };
  }

  const grab = ['-f', 'gdigrab', '-framerate', String(target.fps), '-draw_mouse', '1'];
  if (target.crop) {
    const rect = parseSeeCropRect(target.crop);
    if (rect) {
      // yuvj420p 要偶数边长，奇数列宽直接减 1（少一列像素，不炸进程）。
      const w = Math.max(2, rect.w - (rect.w % 2));
      const h = Math.max(2, rect.h - (rect.h % 2));
      grab.push('-offset_x', String(rect.x), '-offset_y', String(rect.y), '-video_size', `${w}x${h}`);
    }
  }
  return {
    ok: true,
    backend: 'gdigrab',
    target,
    args: [...head, ...grab, '-i', 'desktop', '-vf', `${scaleExpr},format=yuvj420p`, ...tail]
  };
}

// ── session 管理 ──────────────────────────────────────────────────────────────
const _liveStreams = new Map();
let _liveSeq = 0;
let _gfxProbe = { exe: '', ok: false, at: 0 };

/** 探一次 gfxcapture 是否存在（60s 缓存；探不到就当没有，直接 gdigrab，别让首帧等两次超时）。 */
function gfxcaptureAvailable(ffmpegExe) {
  const now = Date.now();
  if (_gfxProbe.exe === ffmpegExe && now - _gfxProbe.at < 60000) return _gfxProbe.ok;
  let ok = false;
  try {
    const caps = probeGfxcaptureSync(ffmpegExe, { timeoutMs: 4000 });
    ok = caps?.gfxcapture === true;
  } catch { ok = false; }
  _gfxProbe = { exe: ffmpegExe, ok, at: now };
  return ok;
}

function destroyLiveStreamSession(session, { force = false, reason = '' } = {}) {
  if (!session || session.destroyed) return false;
  session.destroyed = true;
  session.reason = reason || session.reason || '';
  for (const t of ['idleTimer', 'firstFrameTimer', 'killTimer']) {
    if (session[t]) { clearTimeout(session[t]); session[t] = null; }
  }
  const child = session.child;
  session.child = null;
  if (child) {
    try {
      if (force) {
        child.kill('SIGKILL');
      } else {
        child.kill('SIGTERM');
        session.killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, LIVE_STREAM_KILL_GRACE_MS);
        if (session.killTimer.unref) session.killTimer.unref();
      }
    } catch { /* 进程可能已经没了 */ }
  }
  const subs = [...session.subscribers];
  session.subscribers.clear();
  for (const sub of subs) { try { sub?.onClose?.({ reason: session.reason }); } catch {} }
  if (_liveStreams.get(session.key) === session) _liveStreams.delete(session.key);
  return true;
}

function failLiveStreamSession(session, error) {
  if (!session || session.destroyed) return;
  session.error = String(error ?? 'stream failed');
  const subs = [...session.subscribers];
  session.subscribers.clear();
  for (const sub of subs) { try { sub?.onError?.(new Error(session.error)); } catch {} }
  for (const sub of subs) session.subscribers.add(sub); // 交回 destroy 统一 onClose，避免重复通知语义漂移
  destroyLiveStreamSession(session, { force: true, reason: 'error' });
}

function ingestLiveFrame(session, buffer, seq) {
  if (session.destroyed) return;
  if (session.firstFrameTimer) { clearTimeout(session.firstFrameTimer); session.firstFrameTimer = null; }
  session.frames = Math.max(session.frames || 0, seq);
  session.latest = { buffer, at: Date.now(), seq, mime: 'image/jpeg', backend: session.backend || '' };
  for (const sub of session.subscribers) {
    try { sub.onFrame(session.latest, session); } catch (error) { try { sub.onError?.(error); } catch {} }
  }
}

function retireLiveChild(session, child) {
  if (!child) return;
  if (session.child === child) session.child = null;
  try { child.kill('SIGTERM'); } catch {}
  try { child.stdout?.removeAllListeners?.('data'); } catch {}
  const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, LIVE_STREAM_KILL_GRACE_MS);
  if (t.unref) t.unref();
}

function spawnLiveBackend(session, ffmpegPath, backend, opts) {
  if (session.destroyed) return;
  const built = buildLiveStreamFfmpegArgs(session.target, backend, session.monitors);
  if (!built.ok) {
    if (built.backend === 'gfxcapture') { spawnLiveBackend(session, ffmpegPath, 'gdigrab', opts); return; }
    failLiveStreamSession(session, built.error || '构建 ffmpeg 参数失败');
    return;
  }
  session.backend = built.backend;
  session.stderrTail = '';
  if (built.backend === 'gfxcapture') session.gfxRetried = false;
  session.splitter = createJpegStreamSplitter((buf, seq) => ingestLiveFrame(session, buf, seq));
  let child = null;
  try {
    child = typeof opts.spawn === 'function'
      ? opts.spawn({ ffmpegPath, args: built.args, backend: built.backend, target: session.target })
      : spawn(ffmpegPath, built.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    failLiveStreamSession(session, `ffmpeg 启动失败：${error?.message ?? error}`);
    return;
  }
  if (!child) { failLiveStreamSession(session, 'ffmpeg 启动失败：没有子进程'); return; }
  session.child = child;
  session.spawnedAt = Date.now();
  child.stdout?.on?.('data', (chunk) => { try { session.splitter?.push(chunk); } catch {} });
  // stderr 只留尾巴（≤2KB）：上报错时能说清是哪一步炸的，又不往内存里灌。
  child.stderr?.on?.('data', (chunk) => {
    session.stderrTail = (String(session.stderrTail || '') + String(chunk)).slice(-2000);
  });
  child.on?.('error', (error) => failLiveStreamSession(session, `ffmpeg 异常：${error?.message ?? error}`));
  child.on?.('exit', (code, signal) => {
    if (session.child !== child) return; // 已被替换/退休的旧进程，忽略
    session.child = null;
    if (session.destroyed) return;
    // gfxcapture 一帧没出就早退 ⇒ 只降级一次到 gdigrab（WGC 在部分机器/驱动上就是起不来）。
    if (session.backend === 'gfxcapture' && session.frames === 0 && !session.gfxRetried) {
      session.gfxRetried = true;
      spawnLiveBackend(session, ffmpegPath, 'gdigrab', opts);
      return;
    }
    const tail = String(session.stderrTail || '').trim().slice(-300);
    failLiveStreamSession(session, `ffmpeg 提前退出（code=${code ?? '-'} signal=${signal ?? '-'}）${tail ? `：${tail}` : ''}`);
  });
  session.firstFrameTimer = setTimeout(() => {
    if (session.destroyed || session.child !== child || session.frames > 0) return;
    if (session.backend === 'gfxcapture' && !session.gfxRetried) {
      session.gfxRetried = true;
      retireLiveChild(session, child);
      spawnLiveBackend(session, ffmpegPath, 'gdigrab', opts);
      return;
    }
    failLiveStreamSession(session, 'ffmpeg 首帧超时（gdigrab）');
  }, liveInt(opts.firstFrameTimeoutMs, LIVE_STREAM_FIRST_FRAME_TIMEOUT_MS, 200, 30000));
  if (session.firstFrameTimer.unref) session.firstFrameTimer.unref();
}

async function startLiveStreamSession(session, opts) {
  if (session.started) return session;
  session.started = true;
  let monitors = Array.isArray(opts.monitors) ? opts.monitors : null;
  if (!monitors) {
    try {
      const res = await listMonitors({ timeoutMs: 4000 });
      monitors = res?.ok ? res.monitors : [];
    } catch { monitors = []; }
  }
  if (session.destroyed) return session;
  session.monitors = monitors;
  const ffmpegPath = resolveFfmpeg(opts.ffmpegPath ? String(opts.ffmpegPath) : '');
  let backend = String(opts.forceBackend ?? '').toLowerCase() === 'gdigrab' ? 'gdigrab' : 'gfxcapture';
  if (backend === 'gfxcapture' && !gfxcaptureAvailable(ffmpegPath)) backend = 'gdigrab';
  if (backend === 'gfxcapture' && session.target.crop) {
    const mapped = mapCropToMonitor(session.target.crop, monitors);
    if (!mapped.ok) backend = 'gdigrab'; // 跨屏 / 无显示器 → gdigrab 按虚拟桌面坐标裁
  }
  spawnLiveBackend(session, ffmpegPath, backend, opts);
  return session;
}

/**
 * 订阅一路预览流（同 key 复用同一 ffmpeg 进程）。
 * @param {object} rawTarget 见 normalizeLiveStreamTarget
 * @param {{onFrame:Function,onError?:Function,onClose?:Function}} subscriber
 * @param {{ffmpegPath?:string,monitors?:Array,spawn?:Function,forceBackend?:string}} opts
 * @returns {Promise<{ok:true,target,backend,sessionId,unsubscribe,session}|{ok:false,error,code?}>}
 */
export async function subscribeSeeLiveStream(rawTarget = {}, subscriber = {}, opts = {}) {
  const sub = subscriber && typeof subscriber === 'object' ? subscriber : {};
  if (typeof sub.onFrame !== 'function') return { ok: false, error: 'subscriber.onFrame 必须是函数' };
  const target = normalizeLiveStreamTarget(rawTarget);
  let session = _liveStreams.get(target.key) || null;
  if (session && session.destroyed) session = null;
  if (!session) {
    if (_liveStreams.size >= LIVE_STREAM_MAX_SESSIONS) {
      const idle = [..._liveStreams.values()].find((s) => !s.destroyed && s.subscribers.size === 0);
      if (idle) destroyLiveStreamSession(idle, { force: true, reason: 'evicted' });
    }
    if (_liveStreams.size >= LIVE_STREAM_MAX_SESSIONS) {
      return { ok: false, error: `同时最多 ${LIVE_STREAM_MAX_SESSIONS} 路预览流`, code: 'stream_limit', target };
    }
    session = {
      id: `live-${++_liveSeq}`,
      key: target.key,
      target,
      subscribers: new Set(),
      monitors: null,
      backend: '',
      child: null,
      splitter: null,
      latest: null,
      frames: 0,
      started: false,
      destroyed: false,
      idleTimer: null,
      firstFrameTimer: null,
      killTimer: null,
      stderrTail: '',
      gfxRetried: false,
      error: ''
    };
    _liveStreams.set(target.key, session);
    await startLiveStreamSession(session, opts || {});
    if (session.destroyed && session.subscribers.size === 0 && !session.error) {
      // 启动瞬间就被回收（例如上限驱逐），当失败处理
      return { ok: false, error: '预览流启动后立即被回收', code: 'stream_evicted', target };
    }
  }
  if (session.destroyed) {
    return { ok: false, error: session.error ? `预览流已终止：${session.error}` : '预览流已终止', code: 'stream_dead', target };
  }
  if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = null; }
  session.subscribers.add(sub);
  if (session.latest && Date.now() - session.latest.at <= 3000) {
    const snap = session.latest;
    queueMicrotask(() => {
      if (session.destroyed) return;
      try { sub.onFrame(snap, session); } catch (error) { try { sub.onError?.(error); } catch {} }
    });
  }
  let released = false;
  const unsubscribe = () => {
    if (released) return { ok: false, alreadyReleased: true };
    released = true;
    session.subscribers.delete(sub);
    if (session.subscribers.size === 0 && !session.destroyed) {
      session.idleTimer = setTimeout(() => {
        destroyLiveStreamSession(session, { reason: 'idle' });
      }, liveInt(opts.idleGraceMs, LIVE_STREAM_IDLE_GRACE_MS, 0, 60000));
      if (session.idleTimer.unref) session.idleTimer.unref();
    }
    return { ok: true };
  };
  return { ok: true, target, backend: session.backend || '', sessionId: session.id, unsubscribe, session };
}

/**
 * 取「这一路流刚出的那一帧」（命中才返回，否则 null）。
 * 给 bridge 的 preview 快路径用：命中就零盘 IO、零 spawn 直接回内存里的 JPEG。
 */
export function getLivePreviewLatestFrame(rawTarget = {}, opts = {}) {
  const target = normalizeLiveStreamTarget(rawTarget);
  const maxAge = liveInt(opts.maxAgeMs, LIVE_STREAM_LATEST_MAX_AGE_MS, 0, 60000);
  let session = _liveStreams.get(target.key) || null;
  if (!session || session.destroyed || !session.latest) {
    // 精确 key 没中时按「同目标身份 + 同宽」兜底一次：
    // bridge 的 grabSeePreviewShot 手里只有 cfg.crop，没有 monitorIndex，key 会差一格。
    session = [..._liveStreams.values()].find((s) => {
      if (!s || s.destroyed || !s.latest) return false;
      if (s.target.maxWidth !== target.maxWidth) return false;
      if (s.target.targetKind !== target.targetKind) return false;
      if (target.targetKind === 'window') return s.target.hwnd === target.hwnd && target.hwnd > 0;
      if (target.crop) return s.target.crop === target.crop;
      return s.target.monitorIndex === target.monitorIndex;
    }) || null;
  }
  if (!session || session.destroyed || !session.latest) return null;
  const ageMs = Date.now() - session.latest.at;
  if (maxAge >= 0 && ageMs > maxAge) return null;
  return {
    buf: session.latest.buffer,
    mime: session.latest.mime,
    ageMs,
    backend: session.latest.backend,
    frameSeq: session.latest.seq,
    cache: 'stream-hit',
    target
  };
}

/** 关掉全部预览流。默认 SIGKILL（桥退出时用，保证零孤儿）；幂等。 */
export function stopAllLivePreviewStreams(opts = {}) {
  const force = opts?.force !== false;
  let closed = 0;
  for (const session of [..._liveStreams.values()]) {
    if (destroyLiveStreamSession(session, { force, reason: 'shutdown' })) closed += 1;
  }
  _liveStreams.clear();
  return closed;
}

/**
 * 背压判据（纯函数，便于单测）：慢客户端只丢帧。
 * 丢弃条件：响应已结束/已销毁、上次 write 还在等 drain、或者缓冲区已超上限。
 */
export function shouldDropLiveStreamFrame(res, opts = {}) {
  if (!res) return true;
  if (res.writableEnded === true || res.destroyed === true) return true;
  if (opts.waitingDrain === true) return true;
  const max = liveInt(opts.maxBufferedBytes, LIVE_STREAM_MAX_BUFFERED_BYTES, 0, 64 * 1024 * 1024);
  const len = Number(res.writableLength);
  return Number.isFinite(len) && len > max;
}
// ── W229-B LIVE-PREVIEW-STREAM-END ───────────────────────────────────────────
