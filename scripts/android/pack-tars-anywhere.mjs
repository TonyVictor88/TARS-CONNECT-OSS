#!/usr/bin/env node
/**
 * W36-2 · 安卓真机「同构瘦身」部署包构造器（TARS-ANYWHERE / vivian-connect-v2）
 *
 * 目标：从本仓库精准收集运行 TARS-CONNECT（Node 24 strip-only .ts，零 npm 依赖）
 * 与新版系统通讯桥（qq-bridge）所需的运行资产，产出一个**零密钥**、可整目录
 * 安全推送进手机 `/sdcard/stg/vivian-connect-v2/` 的部署包。
 *
 * 包内布局（固定）：
 *   connect/                       ← TARS-CONNECT 本体（package.json / SPEC.md / server / ui / plugins / assets）
 *   bridge/                        ← 系统通讯桥（package.json / src；node_modules 默认只出清单）
 *   autox/notify-comm-agent.js     ← AutoX / Rhino 通知通讯代理
 *   config/config.android.template.json  ← 手机侧脱敏配置模板（零密钥，token 留空）
 *   scripts/start-android-connect.sh     ← PRoot 一键拉起 / 状态 / 安装自检
 *   scripts/mcp-comm-entry.yml           ← 手机 DSH MCP 接入片段（已移除 mcp-snowluma-safe.js）
 *   manifest.json                  ← 文件清单 + 逐文件 SHA256 + 版本 + 零密钥自检结论
 *
 * 硬约束：
 *   · **绝不**把手机/PC 的真实令牌写进包：任何 32+ 字符的凭据样式串、
 *     明文 secret 字段、PEM 私钥、Bearer 令牌都会让打包器**拒绝产出**（exit 2）。
 *   · **绝不**因为「收集清单没列」的目录（vivian/、dist/、archives/、_tmp/ 等）被打进包。
 *   · 只写 `--out` 指定的目录；默认写到系统临时目录下的沙盒路径，不碰仓库。
 *   · 不联外网、不启服务、不碰 adb —— 本脚本只做只读收集与本地落盘。
 *
 * 用法：
 *   node scripts/android/pack-tars-anywhere.mjs                 # 打到默认沙盒目录
 *   node scripts/android/pack-tars-anywhere.mjs --out <dir>     # 指定输出目录
 *   node scripts/android/pack-tars-anywhere.mjs --dry-run       # 只列计划 + 零密钥自检，不落盘
 *   node scripts/android/pack-tars-anywhere.mjs --force         # 允许覆盖已存在的输出目录
 *   node scripts/android/pack-tars-anywhere.mjs --with-bridge-deps  # 连 qq-bridge/node_modules 一起拷
 *   node scripts/android/pack-tars-anywhere.mjs --json          # 机器可读结果
 *   node scripts/android/pack-tars-anywhere.mjs --source-root <dir>  # 测试用：换一棵源树
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
// W79-A：语音路由默认值单一真源（纯函数模块，无凭据、无端侧 ONNX/ MeloTTS）。
import { buildAndroidVoiceDefaults } from '../../qq-bridge/src/android-voice-router.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根：scripts/android/ → ../.. */
export const REPO_ROOT = path.resolve(HERE, '..', '..');
/** 手机侧部署落点（真机推送留给主控台统一收口，本脚本不会 adb push）。 */
export const DEPLOY_ROOT = '/sdcard/stg/vivian-connect-v2';
/** 包结构版本（与 connect/bridge 的 app 版本分开记，便于主控台判断布局是否要迁移）。 */
export const PACK_VERSION = 'w36-2.0.0';
export const PACK_NAME = 'vivian-connect-v2';
/** 默认输出：系统临时目录下的沙盒路径，避免误写仓库。 */
export const DEFAULT_OUT = path.join(os.tmpdir(), 'tars-anywhere-pack', PACK_NAME);

/** 允许被收集的源子树（相对仓库根）→ 包内相对路径。顺序即清单顺序，输出稳定可 diff。 */
const TREE_RULES = [
  // 仓库根就是 TARS-CONNECT 本体（server/ui/plugins/assets 直接在根下）；包里统一落到 connect/ 下。
  { src: 'server', rel: 'connect/server', serverTests: true },
  { src: 'ui', rel: 'connect/ui' },
  { src: 'plugins', rel: 'connect/plugins' },
  { src: 'assets/fonts', rel: 'connect/assets/fonts' },
  { src: 'assets/icons', rel: 'connect/assets/icons' },
  { src: 'assets/egg', rel: 'connect/assets/egg' },
  { src: 'qq-bridge/src', rel: 'bridge/src' },
];

const FILE_RULES = [
  { src: 'package.json', rel: 'connect/package.json' },
  // 控制台直接复用桥的纯函数。移动端桥放在同级 bridge/，保留控制台的相对导入路径。
  { src: 'qq-bridge/src/action-gate.js', rel: 'connect/qq-bridge/src/action-gate.js', optional: true },
  { src: 'SPEC.md', rel: 'connect/SPEC.md' },
  // 真机启动必需：plugins 路由会读 plugin-rules.json，并动态 import plugin-check-core.mjs。
  // 迷你演练源树没有这两件，测试夹具用 optional 放行；真仓库打包必须带上。
  { src: 'tools/verify/plugin-rules.json', rel: 'connect/tools/verify/plugin-rules.json', optional: true },
  { src: 'tools/verify/plugin-check-core.mjs', rel: 'connect/tools/verify/plugin-check-core.mjs', optional: true },
  { src: 'qq-bridge/package.json', rel: 'bridge/package.json' },
  { src: 'scripts/android/notify-comm-agent.js', rel: 'autox/notify-comm-agent.js' },
  // W54：主力机 AutoX 推屏脚本随 autox/ 落位；Termux 备份与 DSH Go 验收脚本落 scripts/。
  { src: 'scripts/android/see-push.js', rel: 'autox/see-push.js' },
  { src: 'scripts/android/backup-vivian.sh', rel: 'scripts/backup-vivian.sh' },
  { src: 'scripts/android/verify-dshgo.mjs', rel: 'scripts/verify-dshgo.mjs' },
  { src: 'scripts/android/start-android-connect.sh', rel: 'scripts/start-android-connect.sh' },
  { src: 'scripts/android/mcp-comm-entry.yml', rel: 'scripts/mcp-comm-entry.yml' },
  // W79-A：VIVIAN 显式白名单（mini 夹具可缺席；真仓库存在即必须进包，见 auditCoreAssets）。
  { src: 'vivian/persona/instructions.md', rel: 'connect/vivian/persona/instructions.md', optional: true },
  { src: 'vivian/persona/persona-vivian.txt', rel: 'connect/vivian/persona/persona-vivian.txt', optional: true },
  { src: 'vivian/home/profiles/vivian/cordis.patch.yml', rel: 'connect/vivian/home/profiles/vivian/cordis.patch.yml', optional: true },
  { src: 'vivian/plugins/qq-agent-presets/qq-tool-restrict.mjs', rel: 'connect/vivian/plugins/qq-agent-presets/qq-tool-restrict.mjs', optional: true },
  { src: 'qq-bridge/plugins/qq-agent-presets/qq-tool-restrict.mjs', rel: 'bridge/plugins/qq-agent-presets/qq-tool-restrict.mjs', optional: true },
];

const GENERATED = {
  config: 'config/config.android.template.json',
  deps: 'bridge/node_modules.manifest.json',
  manifest: 'manifest.json',
};

/**
 * 新版通讯桥的核心运行文件（W44）：真机要跑双端切换 / 局域网算力 / 存档点 / 手机自由，
 * 这些文件必须随包走。qq-bridge/src 整树已在 TREE_RULES 内，这里额外做「点名审计」：
 * 真仓库缺任何一件 ⇒ coreAssets.ok=false（mini 夹具源树允许缺，审计只报告不阻断）。
 */
export const CORE_BRIDGE_FILES = [
  'qq-bridge/src/handoff.mjs',
  'qq-bridge/src/lan-workers.mjs',
  'qq-bridge/src/checkpoint.mjs',
  'qq-bridge/src/phone-freedom.mjs',
  'qq-bridge/src/comm-bridge.mjs',
  'qq-bridge/src/low-power.mjs',
];
/** phone-evolve 整套（目录）：少一件都会让「已学过程」路由 404。 */
export const CORE_PHONE_EVOLVE_DIR = 'qq-bridge/src/phone-evolve';
/** W45：phone-evolve 种子过程清单，学习闭环初始化要用；文件存在时必须随包，不许被规则漏掉。 */
export const CORE_PHONE_EVOLVE_SEED = 'qq-bridge/src/phone-evolve/seed-procedures.mjs';
/** W46：本地观影（cinema）模块；AT1 落盘后必须随包，缺它 kind:'cinema' 源直接不可用。 */
export const CORE_SEE_CINEMA = 'qq-bridge/src/see-cinema.mjs';
/** W48：VIVIAN 自主日程队列（auto-task）；落盘后必须随包，缺它手机侧收不到日程。 */
export const CORE_AUTO_TASKS = 'qq-bridge/src/phone-evolve/auto-tasks.mjs';
/** W48：夜间闲时过程复盘（idle-review）；落盘后必须随包，缺它回退/重修闭环断链。 */
export const CORE_IDLE_REVIEW = 'qq-bridge/src/phone-evolve/idle-review.mjs';
/** W54：安卓语音回退 / 推屏源 / AutoX 推屏 / Termux 备份 / DSH Go 验收；
     qq-bridge/src 与部分 scripts 不在同一棵树规则里，这里点名完整映射（源路径 → 包内路径）。 */
export const CORE_W54_FILES = [
  { src: 'qq-bridge/src/voice-tts-android.mjs', rel: 'bridge/src/voice-tts-android.mjs' },
  { src: 'qq-bridge/src/see-push.mjs', rel: 'bridge/src/see-push.mjs' },
  { src: 'scripts/android/see-push.js', rel: 'autox/see-push.js' },
  { src: 'scripts/android/backup-vivian.sh', rel: 'scripts/backup-vivian.sh' },
  { src: 'scripts/android/verify-dshgo.mjs', rel: 'scripts/verify-dshgo.mjs' },
];
/** 插件校验资产：真机插件路由会读 rules 并动态 import check-core。 */
export const CORE_VERIFY_FILES = [
  'tools/verify/plugin-rules.json',
  'tools/verify/plugin-check-core.mjs',
];
/**
 * W79-A：最新 VIVIAN 人格 / 软技能 / 安全拦截 / 提示词必需件。
 * vivian/** 不进整树打包，只按这份显式白名单取件（包内落 connect/vivian/ 或 bridge/），
 * 避免把 vivian 的运行态缓存、日志、profile token 一起带进手机。
 */
export const CORE_VIVIAN_FILES = [
  { src: 'vivian/persona/instructions.md', rel: 'connect/vivian/persona/instructions.md' },
  { src: 'vivian/persona/persona-vivian.txt', rel: 'connect/vivian/persona/persona-vivian.txt' },
  { src: 'vivian/home/profiles/vivian/cordis.patch.yml', rel: 'connect/vivian/home/profiles/vivian/cordis.patch.yml' },
  { src: 'vivian/plugins/qq-agent-presets/qq-tool-restrict.mjs', rel: 'connect/vivian/plugins/qq-agent-presets/qq-tool-restrict.mjs' },
  { src: 'qq-bridge/plugins/qq-agent-presets/qq-tool-restrict.mjs', rel: 'bridge/plugins/qq-agent-presets/qq-tool-restrict.mjs' },
  { src: 'qq-bridge/src/vivian-skills.mjs', rel: 'bridge/src/vivian-skills.mjs' },
  { src: 'qq-bridge/src/prompt-rules-v2.js', rel: 'bridge/src/prompt-rules-v2.js' },
  { src: 'qq-bridge/src/bridge.js', rel: 'bridge/src/bridge.js' },
  { src: 'qq-bridge/src/mcp-snowluma-safe.js', rel: 'bridge/src/mcp-snowluma-safe.js' },
  { src: 'qq-bridge/src/android-voice-router.mjs', rel: 'bridge/src/android-voice-router.mjs' },
];

/** 逐文件零密钥扫描的文本扩展名（二进制只算哈希，不做字符扫描）。 */
const TEXT_EXT = new Set(['.json', '.md', '.yml', '.yaml', '.js', '.mjs', '.cjs', '.ts', '.sh', '.html', '.css', '.txt', '.ini', '.toml']);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/** 递归列出目录下所有文件（不含目录），按路径字典序稳定输出。 */
function walkFiles(dirAbs) {
  const out = [];
  const stack = [dirAbs];
  while (stack.length > 0) {
    const cur = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of ents) {
      const abs = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(abs);
      else if (ent.isFile()) out.push(abs);
      // 符号链接一律跳过：包只收真实文件，避免把仓库外的东西带进来。
    }
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/**
 * 需要从包里剔除的路径（相对**包内**路径判断）。
 * 返回 '' = 保留；否则返回剔除原因（用于 --dry-run 说明）。
 */
export function exclusionReason(relPosix) {
  const parts = relPosix.split('/');
  const base = parts[parts.length - 1];
  const lower = base.toLowerCase();
  if (parts.some((p) => p === 'node_modules')) return 'node_modules（默认只出依赖清单）';
  if (parts.some((p) => p === '.git')) return 'git 元数据';
  if (parts.some((p) => p === '.cache')) return '缓存目录';
  if (parts.some((p) => p === '.incoming' || p === '.quarantine')) return '插件隔离/待审目录';
  if (parts.some((p) => p === 'temp' || p === 'logs' || p === 'archives')) return '运行态目录';
  if (lower.includes('.bak') || lower.includes('.broken-') || lower.includes('.keep-')) return '历史备份/坏版本文件';
  if (lower.endsWith('.tmp') || lower.endsWith('.log') || lower === '.ds_store') return '临时/日志文件';
  if (parts[0] === 'connect' && parts[1] === 'server' && /^test-.*\.mjs$/.test(lower)) return '测试脚本';
  return '';
}

/* ------------------------------------------------------------------ */
/* 零密钥自检（脱敏拦截器）                                            */
/* ------------------------------------------------------------------ */

/** 允许出现在配置里的占位值（大小写不敏感）。 */
const PLACEHOLDER_VALUES = new Set([
  '', 'null', 'undefined', 'x', '***', '<required>', '<token>', '<your-token>', '<placeholder>',
  'change-me', 'change_me', 'changeme', 'replace-me', 'replace_me', 'todo', 'tbd', 'none',
  '${tars_console_token}', '${tars_token}', '$token', 'process.env.tars_console_token',
]);

/** 明确指向「本地文件 / 环境变量 / 路径 / 引用表达式」的值不算凭据。 */
function looksLikePathOrRef(value) {
  const v = value.trim();
  if (v === '') return true;
  if (/^[A-Za-z]:[\\/]/.test(v)) return true;               // C:\...
  if (v.startsWith('/') || v.startsWith('./') || v.startsWith('../')) return true;
  if (v.includes('${') || v.includes('$(') || v.includes('<') || v.includes('`')) return true;
  if (/^process\.env\./i.test(v)) return true;
  if (/^(?:https?|ws|wss):\/\//i.test(v)) return true;
  if (/\.(?:json|js|mjs|cjs|ts|sh|yml|yaml|token|txt|log)$/i.test(v)) return true;
  if (v.includes('/') || v.includes('\\')) return true;
  return false;
}

/** 环境变量名样式的值（DEEPSEEK_API_KEY）不是凭据本身。 */
function looksLikeEnvName(value) {
  return /^[A-Z][A-Z0-9_]{3,}$/.test(value.trim());
}

function isPlaceholderValue(value) {
  const v = value.trim();
  if (PLACEHOLDER_VALUES.has(v.toLowerCase())) return true;
  if (/^(?:x{3,}|\*{3,}|\.{3,}|…+|-+)$/.test(v)) return true;
  if (looksLikeEnvName(v)) return true;
  return looksLikePathOrRef(v);
}

/**
 * 键名排除：*max_tokens* / *tokenFile* / *apiKeyEnv* / *tokenUrl* 这类
 * 是**配额、路径、环境变量名**，不是凭据值。
 */
function isSecretLikeKey(key) {
  const k = String(key || '');
  if (!/(?:token|secret|passwd|password|api[_-]?key|apikey|credential)/i.test(k)) return false;
  if (/(?:^|[_.-])(?:max|min|num|total|count|limit|len|length|size|bytes)(?:[_.-]|$)/i.test(k)) return false;
  if (/(?:env|file|path|url|uri|header|prefix|name|type|mode|ref|suffix|dir|port|ms|sec|ttl|scope|field|keyname)$/i.test(k)) return false;
  return true;
}

/** 密钥样式的「键名」捕获组：*token* / *secret* / *password* / *apiKey* / *credential*。 */
const SECRET_KEY_SOURCE = '([A-Za-z0-9_.$-]*(?:token|secret|passwd|password|api[_-]?key|apikey|credential)[A-Za-z0-9_.$-]*)';
const JSON_SECRET_RE = new RegExp('"' + SECRET_KEY_SOURCE + '"\\s*:\\s*"([^"\\n]*)"', 'gi');
const YAML_SECRET_RE = new RegExp('^[ \\t-]*' + SECRET_KEY_SOURCE + '\\s*:\\s*([\'"])([^\'"\\n]{8,})\\1\\s*$', 'gim');
const JS_SECRET_RE = new RegExp("(?<![\\'\"`A-Za-z0-9_$.-])" + SECRET_KEY_SOURCE + "\\s*=\\s*(['\"])([^'\"\\n]{8,})\\1", 'gi');
const PEM_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/;
const BEARER_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/g;
/** 32+ 字符、大小写+数字混合的高熵串（真实凭据的典型形状；纯 hex 摘要不命中）。 */
const HIGH_ENTROPY_RE = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-]))(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{32,}/g;

/**
 * 扫描一段文本，返回发现（绝不回传明文值，只给位置与类型）。
 * 三档：JSON/YAML 的「密钥键 + 引号字面量」、JS 赋值、Bearer/私钥/高熵串。
 * @param {string} text
 * @param {string} relPath 包内相对路径（用于报告）
 * @returns {{relPath:string,line:number,kind:string}[]}
 */
export function scanTextForSecrets(text, relPath) {
  const findings = [];
  const lines = text.split('\n');
  const lineOf = (index) => text.slice(0, index).split('\n').length;
  const push = (index, kind) => findings.push({ relPath, line: lineOf(index), kind });

  if (PEM_RE.test(text)) {
    const at = text.search(PEM_RE);
    if (at >= 0) push(at, 'private_key');
  }
  const patterns = [
    { re: JSON_SECRET_RE, jsAssign: false },
    { re: YAML_SECRET_RE, jsAssign: false },
    { re: JS_SECRET_RE, jsAssign: true },
  ];
  for (const { re, jsAssign } of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      // 三套正则的捕获组布局：1=键名，末组=值。
      const key = m[1];
      if (!isSecretLikeKey(key)) continue;
      // JS 赋值只在「变量名本身以凭据词结尾」时成立（避免 token=xxx 这种字符串拼接）。
      if (jsAssign && !/(?:token|secret|passwd|password|api[_-]?key|apikey|credential)$/i.test(key)) continue;
      const value = m[m.length - 1];
      // 真实凭据不会短于 8 字符；短值是注释里的示意/占位。
      if (value.length < 8) continue;
      if (isPlaceholderValue(value)) continue;
      // 带空白的「值」是句子/表达式，不是凭据字面量。
      if (jsAssign && /\s/.test(value)) continue;
      push(m.index, 'secret_field');
    }
  }
  BEARER_RE.lastIndex = 0;
  let b;
  while ((b = BEARER_RE.exec(text)) !== null) {
    if (isPlaceholderValue(b[1])) continue;
    push(b.index, 'bearer_token');
  }
  HIGH_ENTROPY_RE.lastIndex = 0;
  let h;
  while ((h = HIGH_ENTROPY_RE.exec(text)) !== null) {
    const value = h[0];
    if (isPlaceholderValue(value)) continue;
    if (/^\d+$/.test(value) || /^https?:/i.test(value)) continue;
    // 内嵌 base64 字体/图片（data:...;base64,...）是资源而不是凭据。
    const line = lines[lineOf(h.index) - 1] || '';
    if (/;base64,/.test(line) || /^\s*@font-face/.test(line)) continue;
    push(h.index, 'high_entropy');
  }
  return findings;
}

/* ------------------------------------------------------------------ */
/* 手机侧配置模板                                                      */
/* ------------------------------------------------------------------ */

/**
 * 生成 `config/config.android.template.json`。
 * 只读本机脱敏事实，不读任何真实 config.json / 令牌文件。
 */
export function buildAndroidConfigTemplate() {
  // W79-A：安卓开箱默认不发语音；PC Breeze 优先、MiniMax 兜底、离线降级文字。
  // 同一份对象同时挂顶层 voice 与 socialV2.voice，读哪一路都不会误开。
  const voiceDefaults = buildAndroidVoiceDefaults();
  return {
    _readme: [
      'TARS-ANYWHERE 手机侧配置模板（W36-2 生成，零密钥）。落点：bridge/config.json。',
      '所有 token / apiKey / consoleToken 一律留空：启动脚本在设备上从 /sdcard/PhoneAgent/bridge.token 读取后写入本机配置，绝不进包。',
      'role.mode=manual + role.instanceId=android-f731u-3100：手机是手动单活实例，用设备专属 id（绝不用 localhost-3100），不与 PC 抢租约。',
      'snowluma.enabled=false：SnowLuma/OneBot 是 PC 侧网关；手机只走 androidQq（AutoX）出站。',
      'socialV2.phone.policyMode=full_freedom：全权自由模式，但 phone-freedom 的红线（金融/凭据/破坏性操作）仍硬拦。',
      'voice.enabled=false + voice.tts.enabled=false：安卓默认关闭语音；开启后优先 PC Breeze，PC 离线才 MiniMax，均不可用降级文字。',
    ],
    voice: voiceDefaults.voice,
    androidVoicePolicy: voiceDefaults.androidVoicePolicy,
    dsh: {
      baseUrl: 'http://127.0.0.1:3080',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'max',
      authToken: '',
      authHeader: 'authorization',
      authPrefix: 'Bearer',
      allowRemote: false,
    },
    role: {
      mode: 'manual',
      instanceId: 'android-f731u-3100',
      platform: 'android',
      priority: 20,
      ttlSec: 90,
      graceSec: 45,
      maxInjectChars: 6000,
      token: '',
    },
    snowluma: {
      enabled: false,
      wsUrl: 'ws://127.0.0.1:3001',
      httpUrl: 'http://127.0.0.1:3000',
      accessToken: '',
    },
    androidQq: {
      enabled: true,
      dataDir: '/sdcard/tars-anywhere',
    },
    phoneNotify: {},
    consolePort: 3100,
    consoleBind: '127.0.0.1',
    consoleToken: '',
    monitor: {
      stgDir: '/sdcard/stg',
      public: false,
      redirectPort: 0,
    },
    auth: {
      lanOpen: false,
      allowCgnat: true,
    },
    socialV2: {
      voice: voiceDefaults.voice,
      /* 手机侧只跑「本地轻活」；重算力（LMC 视觉 / TTS / 存档镜像）交给 PC 局域网。
         lanWorkers 直接复用桥侧同名结构：PC 宿主局域网默认地址为 192.168.3.50，真机 install 时由主控台填。 */
      lanWorkers: {
        enabled: false,
        fallback: 'local',
        hosts: ['192.168.3.50'],
        workers: [
          { id: 'lmc-vlm', label: 'LMC 视觉（PC 局域网）', url: 'http://192.168.3.50:8080', enabled: false },
          { id: 'tts', label: 'TTS（PC 局域网）', url: 'http://192.168.3.50:9881', enabled: false },
          { id: 'mirror-backup', label: '存档镜像（PC 局域网）', url: 'http://192.168.3.50:3100', enabled: false },
        ],
      },
      phone: {
        enabled: true,
        policyMode: 'full_freedom',
        appWhitelist: [],
        maxScreensPerRound: 5,
        maxDumpsPerRound: 30,
        quotaIdleResetMs: 600000,
      },
      lowPower: {
        mode: 'subtick',
        model: 'auto',
        localModel: '',
        highIntervalMs: 60000,
        standbyIntervalMs: 600000,
        nightIntervalMs: 1800000,
        heartbeatIntervalMs: 2700000,
        softWakeCooldownMs: 1800000,
      },
    },
    deploy: {
      autoUpdate: false,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 收集计划                                                            */
/* ------------------------------------------------------------------ */

/**
 * 核心资产点名审计（W44）：只读存在性，不阻断打包（mini 夹具源树允许缺）。
 * @returns {{ok:boolean, expected:string[], missing:string[]}}
 */
export function auditCoreAssets(sourceRoot) {
  const root = path.resolve(sourceRoot || REPO_ROOT);
  const expected = CORE_BRIDGE_FILES.concat(CORE_VERIFY_FILES, [CORE_PHONE_EVOLVE_DIR]);
  const missing = [];
  for (const rel of CORE_BRIDGE_FILES) {
    const abs = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) missing.push(rel);
  }
  for (const rel of CORE_VERIFY_FILES) {
    const abs = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) missing.push(rel);
  }
  const evolveAbs = path.join(root, ...CORE_PHONE_EVOLVE_DIR.split('/'));
  if (!fs.existsSync(evolveAbs) || !fs.statSync(evolveAbs).isDirectory()) missing.push(CORE_PHONE_EVOLVE_DIR + '/');
  /* W45：种子过程清单一旦落地就必须在包里（不存在则视为 W45 尚未落盘，不阻断 mini 夹具）。 */
  const seedAbs = path.join(root, ...CORE_PHONE_EVOLVE_SEED.split('/'));
  if (fs.existsSync(seedAbs) && !fs.statSync(seedAbs).isFile()) missing.push(CORE_PHONE_EVOLVE_SEED);
  /* W46：cinema 模块存在即必须随包（不存在表示 AT1 尚未落盘，不阻断）。 */
  const cinemaAbs = path.join(root, ...CORE_SEE_CINEMA.split('/'));
  if (fs.existsSync(cinemaAbs) && !fs.statSync(cinemaAbs).isFile()) missing.push(CORE_SEE_CINEMA);
  /* W48：auto-tasks / idle-review 落盘即必须随包并进入点名清单（不存在不阻断）。 */
  for (const rel of [CORE_AUTO_TASKS, CORE_IDLE_REVIEW]) {
    const abs = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(abs)) continue;
    if (!fs.statSync(abs).isFile()) missing.push(rel);
    else expected.push(rel);
  }
  /* W54：五个安卓端新增件落盘即必须随包；mini 夹具允许缺，不阻断。 */
  for (const item of CORE_W54_FILES) {
    const abs = path.join(root, ...item.src.split('/'));
    if (!fs.existsSync(abs)) continue;
    if (!fs.statSync(abs).isFile()) missing.push(item.src);
    else expected.push(item.src);
  }
  /* W79-A：VIVIAN 全家桶关键件落盘即必须随包；mini 夹具允许缺，不阻断。 */
  for (const item of CORE_VIVIAN_FILES) {
    const abs = path.join(root, ...item.src.split('/'));
    if (!fs.existsSync(abs)) continue;
    if (!fs.statSync(abs).isFile()) missing.push(item.src);
    else expected.push(item.src);
  }
  return { ok: missing.length === 0, expected, missing };
}

/**
 * 生成收集计划（只读磁盘，不写任何文件）。
 * @param {{sourceRoot?:string, withBridgeDeps?:boolean}} opts
 */
export function planPack(opts = {}) {
  const root = path.resolve(opts.sourceRoot || REPO_ROOT);
  const core = auditCoreAssets(root);
  const entries = [];
  const skipped = [];
  const missing = [];

  const addFile = (srcRel, rel, { optional = false } = {}) => {
    const abs = path.join(root, ...srcRel.split('/'));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      if (!optional) missing.push(srcRel);
      return;
    }
    entries.push({ srcAbs: abs, rel, bytes: fs.statSync(abs).size });
  };

  for (const rule of TREE_RULES) {
    const dirAbs = path.join(root, ...rule.src.split('/'));
    if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
      missing.push(rule.src + '/');
      continue;
    }
    for (const abs of walkFiles(dirAbs)) {
      const relToTree = toPosix(path.relative(dirAbs, abs));
      const rel = rule.rel + '/' + relToTree;
      const why = exclusionReason(rel);
      if (why) {
        skipped.push({ rel, why });
        continue;
      }
      entries.push({ srcAbs: abs, rel, bytes: fs.statSync(abs).size });
    }
  }
  for (const rule of FILE_RULES) addFile(rule.src, rule.rel, { optional: rule.optional === true });

  /* W45：phone-evolve 目录内的新增文件（如 seed-procedures.mjs）必须自动进包；
     这里逐文件反查收集结果，任何一件漏收都记进 missing，不依赖人工维护点名清单。 */
  const evolveAbs = path.join(root, ...CORE_PHONE_EVOLVE_DIR.split('/'));
  if (fs.existsSync(evolveAbs) && fs.statSync(evolveAbs).isDirectory()) {
    for (const abs of walkFiles(evolveAbs)) {
      const relToTree = toPosix(path.relative(evolveAbs, abs));
      const packedRel = 'bridge/src/phone-evolve/' + relToTree;
      if (!entries.some((e) => e.rel === packedRel)) missing.push(CORE_PHONE_EVOLVE_DIR + '/' + relToTree);
    }
  }
  /* W46：cinema 单件同样反查收集结果（目录树规则覆盖不到时也能暴露漏收）。 */
  if (fs.existsSync(path.join(root, ...CORE_SEE_CINEMA.split('/'))) && !entries.some((e) => e.rel === 'bridge/src/see-cinema.mjs')) {
    missing.push(CORE_SEE_CINEMA);
  }
  /* W54：五个安卓端新增件按源→包映射反查，任何一件漏收都记 missing。 */
  for (const item of CORE_W54_FILES) {
    if (!fs.existsSync(path.join(root, ...item.src.split('/'))) || fs.statSync(path.join(root, ...item.src.split('/'))).isDirectory()) continue;
    if (!entries.some((e) => e.rel === item.rel)) missing.push(item.src);
  }
  /* W79-A：VIVIAN 白名单逐件反查；文件在源树存在但没进收集结果，即视为漏收。 */
  for (const item of CORE_VIVIAN_FILES) {
    const abs = path.join(root, ...item.src.split('/'));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    if (!entries.some((e) => e.rel === item.rel)) missing.push(item.src);
  }
  /* W79-A：VIVIAN 白名单逐件反查；文件在源树存在但没进收集结果，即视为漏收。 */
  for (const item of CORE_VIVIAN_FILES) {
    const abs = path.join(root, ...item.src.split('/'));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    if (!entries.some((e) => e.rel === item.rel)) missing.push(item.src);
  }

  // qq-bridge 依赖：默认只出清单（node_modules 体积大且含原生/缓存；真机安装由主控台决定）。
  const nmAbs = path.join(root, 'qq-bridge', 'node_modules');
  if (opts.withBridgeDeps) {
    if (fs.existsSync(nmAbs)) {
      for (const abs of walkFiles(nmAbs)) {
        const relToNm = toPosix(path.relative(nmAbs, abs));
        const rel = 'bridge/node_modules/' + relToNm;
        const why = exclusionReason(rel);
        if (why) {
          skipped.push({ rel, why });
          continue;
        }
        entries.push({ srcAbs: abs, rel, bytes: fs.statSync(abs).size });
      }
    } else {
      missing.push('qq-bridge/node_modules/（--with-bridge-deps 需要先安装依赖）');
    }
  } else if (fs.existsSync(nmAbs)) {
    entries.push({ generated: 'deps', rel: GENERATED.deps, bytes: 0 });
  }

  entries.push({ generated: 'config', rel: GENERATED.config, bytes: 0 });

  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { root, entries, skipped, missing, core };
}

/** 依赖清单（只读 package.json 的 name/version，绝不递归读源码）。 */
function buildBridgeDepsManifest(sourceRoot) {
  const nm = path.join(sourceRoot, 'qq-bridge', 'node_modules');
  const deps = [];
  let dirents = [];
  try {
    dirents = fs.readdirSync(nm, { withFileTypes: true });
  } catch {
    dirents = [];
  }
  for (const ent of dirents) {
    if (!ent.isDirectory()) continue;
    if (ent.name.startsWith('@')) {
      // scope：再下一层
      let subs = [];
      try {
        subs = fs.readdirSync(path.join(nm, ent.name), { withFileTypes: true });
      } catch {
        subs = [];
      }
      for (const sub of subs) {
        if (!sub.isDirectory()) continue;
        const pkgFile = path.join(nm, ent.name, sub.name, 'package.json');
        const info = readPkgIdentity(pkgFile);
        if (info) deps.push(info);
      }
    } else if (!ent.name.startsWith('.')) {
      const info = readPkgIdentity(path.join(nm, ent.name, 'package.json'));
      if (info) deps.push(info);
    }
  }
  deps.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    note: 'qq-bridge 运行依赖清单（未打包；真机安装 node_modules 由主控台决定，--with-bridge-deps 可整目录携带）',
    count: deps.length,
    packages: deps,
  };
}

function readPkgIdentity(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const pkg = JSON.parse(raw);
    if (typeof pkg?.name !== 'string' || !pkg.name) return null;
    return { name: pkg.name, version: typeof pkg.version === 'string' ? pkg.version : '' };
  } catch {
    return null;
  }
}

function readJsonMaybe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 零密钥自检（对计划内所有文本文件）                                  */
/* ------------------------------------------------------------------ */

function scanPlan(plan, generatedTexts) {
  const findings = [];
  let scanned = 0;
  for (const entry of plan.entries) {
    if (entry.generated) continue;
    const ext = path.extname(entry.srcAbs).toLowerCase();
    if (!TEXT_EXT.has(ext)) continue;
    let text;
    try {
      text = fs.readFileSync(entry.srcAbs, 'utf8');
    } catch {
      continue;
    }
    scanned += 1;
    findings.push(...scanTextForSecrets(text, entry.rel));
  }
  for (const [rel, text] of Object.entries(generatedTexts)) {
    scanned += 1;
    findings.push(...scanTextForSecrets(text, rel));
  }
  return { scanned, findings };
}

/* ------------------------------------------------------------------ */
/* 落盘                                                                */
/* ------------------------------------------------------------------ */

function sha256File(abs) {
  return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
}

/** 输出目录安全护栏：不许是盘符根/仓库祖先，避免 --force 误删。 */
function assertSafeOutDir(outAbs, sourceRoot) {
  const resolved = path.resolve(outAbs);
  const parsed = path.parse(resolved);
  if (!resolved || resolved === parsed.root) throw new Error(`拒绝写入文件系统根：${resolved}`);
  const src = path.resolve(sourceRoot);
  if (resolved === src || src.startsWith(resolved + path.sep)) {
    throw new Error(`拒绝写入源树本身或其祖先：${resolved}（源树 ${src}）`);
  }
  return resolved;
}

/**
 * 执行打包。
 * @returns {{ok:boolean,outDir:string,manifest?:object,error?:string,findings?:object[]}}
 */
export function packTo(outDir, opts = {}) {
  const plan = planPack(opts);
  if (plan.missing.length > 0) {
    return { ok: false, outDir, error: `源树缺少必需文件：${plan.missing.join('、')}` };
  }
  const template = buildAndroidConfigTemplate();
  const generatedTexts = { [GENERATED.config]: JSON.stringify(template, null, 2) + '\n' };
  const { scanned, findings } = scanPlan(plan, generatedTexts);
  if (findings.length > 0) {
    return { ok: false, outDir, error: '零密钥自检未通过，拒绝产出', findings, scanned };
  }

  let outAbs;
  try {
    outAbs = assertSafeOutDir(outDir || DEFAULT_OUT, plan.root);
  } catch (e) {
    return { ok: false, outDir, error: (e && e.message) || String(e) };
  }
  if (fs.existsSync(outAbs)) {
    const nonEmpty = fs.readdirSync(outAbs).length > 0;
    if (nonEmpty && !opts.force) {
      return { ok: false, outDir: outAbs, error: `输出目录非空：${outAbs}（加 --force 覆盖）` };
    }
    if (nonEmpty) fs.rmSync(outAbs, { recursive: true, force: true });
  }
  fs.mkdirSync(outAbs, { recursive: true });

  const written = [];
  for (const entry of plan.entries) {
    const dest = path.join(outAbs, ...entry.rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (entry.generated === 'config') {
      fs.writeFileSync(dest, generatedTexts[GENERATED.config], 'utf8');
    } else if (entry.generated === 'deps') {
      fs.writeFileSync(dest, JSON.stringify(buildBridgeDepsManifest(plan.root), null, 2) + '\n', 'utf8');
    } else {
      fs.copyFileSync(entry.srcAbs, dest);
    }
    written.push(entry.rel);
  }

  const files = written.map((rel) => {
    const abs = path.join(outAbs, ...rel.split('/'));
    return { path: rel, bytes: fs.statSync(abs).size, sha256: sha256File(abs) };
  });
  const totalBytes = files.reduce((n, f) => n + f.bytes, 0);
  const connectPkg = readJsonMaybe(path.join(plan.root, 'connect', 'package.json')) || {};
  const bridgePkg = readJsonMaybe(path.join(plan.root, 'bridge', 'package.json')) || {};

  const manifest = {
    name: PACK_NAME,
    version: PACK_VERSION,
    builtAt: new Date().toISOString(),
    platform: 'android',
    deployRoot: DEPLOY_ROOT,
    node: '>=24',
    appVersion: typeof connectPkg.version === 'string' ? connectPkg.version : '',
    bridgeVersion: typeof bridgePkg.version === 'string' ? bridgePkg.version : '',
    zeroKeyCheck: { ok: true, scannedFiles: scanned, findings: [] },
    coreAssets: { ok: plan.core.ok, expected: plan.core.expected, missing: plan.core.missing },
    counts: { files: files.length, bytes: totalBytes },
    entrypoints: {
      start: 'scripts/start-android-connect.sh',
      configTemplate: GENERATED.config,
      connect: 'connect/server/index.ts',
      bridge: 'bridge/src/bridge.js',
      autox: 'autox/notify-comm-agent.js',
      mcp: 'scripts/mcp-comm-entry.yml',
    },
    files,
  };
  fs.writeFileSync(path.join(outAbs, GENERATED.manifest), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { ok: true, outDir: outAbs, manifest, scanned, plan };
}

/**
 * 校验一个已产出包：manifest 存在、计数一致、逐文件 SHA256 相等。
 * @returns {{ok:boolean,errors:string[],manifest:object|null}}
 */
export function verifyManifest(outDir) {
  const outAbs = path.resolve(outDir);
  const errors = [];
  const manifest = readJsonMaybe(path.join(outAbs, GENERATED.manifest));
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, errors: ['manifest.json 缺失或不是合法 JSON'], manifest: null };
  }
  if (!Array.isArray(manifest.files)) return { ok: false, errors: ['manifest.files 不是数组'], manifest };
  if (manifest.zeroKeyCheck?.ok !== true) errors.push('manifest.zeroKeyCheck.ok 不为 true');
  let total = 0;
  for (const f of manifest.files) {
    if (!f || typeof f.path !== 'string' || typeof f.sha256 !== 'string') {
      errors.push('manifest.files 里存在非法条目'); continue;
    }
    const abs = path.join(outAbs, ...f.path.split('/'));
    if (!fs.existsSync(abs)) { errors.push(`缺文件：${f.path}`); continue; }
    const got = sha256File(abs);
    if (got !== f.sha256) errors.push(`SHA256 不符：${f.path}`);
    total += fs.statSync(abs).size;
  }
  if (manifest.counts?.files !== manifest.files.length) errors.push('counts.files 与 files.length 不一致');
  if (manifest.counts?.bytes !== total) errors.push('counts.bytes 与实际总字节不一致');
  return { ok: errors.length === 0, errors, manifest };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const out = { out: DEFAULT_OUT, dryRun: false, force: false, withBridgeDeps: false, json: false, sourceRoot: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out' || a === '-o') { out.out = argv[i + 1] || ''; i += 1; }
    else if (a.startsWith('--out=')) out.out = a.slice('--out='.length);
    else if (a === '--source-root') { out.sourceRoot = argv[i + 1] || ''; i += 1; }
    else if (a.startsWith('--source-root=')) out.sourceRoot = a.slice('--source-root='.length);
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--force') out.force = true;
    else if (a === '--with-bridge-deps') out.withBridgeDeps = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--verify') out.verify = true;
  }
  return out;
}

function printHelp() {
  console.log(`用法：node scripts/android/pack-tars-anywhere.mjs [选项]

  --out <dir>            输出目录（默认 ${DEFAULT_OUT}）
  --source-root <dir>    源仓库根（默认 ${REPO_ROOT}；供测试/演练）
  --dry-run              只打印收集计划与零密钥自检，不落盘
  --force                输出目录非空时覆盖
  --with-bridge-deps     把 qq-bridge/node_modules 一起拷进包（默认只出清单）
  --verify               校验已产出包的 manifest + 逐文件 SHA256
  --json                 机器可读输出
  -h, --help             显示本帮助`);
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) { printHelp(); return 0; }

  if (args.verify) {
    const r = verifyManifest(args.out);
    if (args.json) console.log(JSON.stringify(r, null, 2));
    else if (r.ok) console.log(`✅ manifest 校验通过：${args.out}（${r.manifest.files.length} 个文件）`);
    else console.log(`❌ manifest 校验失败：\n${r.errors.map((e) => `  · ${e}`).join('\n')}`);
    return r.ok ? 0 : 1;
  }

  const plan = planPack({ sourceRoot: args.sourceRoot, withBridgeDeps: args.withBridgeDeps });
  const template = buildAndroidConfigTemplate();
  const generatedTexts = { [GENERATED.config]: JSON.stringify(template, null, 2) + '\n' };
  const { scanned, findings } = scanPlan(plan, generatedTexts);

  if (args.dryRun) {
    if (args.json) {
      console.log(JSON.stringify({
        ok: plan.missing.length === 0 && findings.length === 0,
        out: path.resolve(args.out),
        dryRun: true,
        counts: { files: plan.entries.length, bytes: plan.entries.reduce((n, e) => n + e.bytes, 0) },
        missing: plan.missing,
        skipped: plan.skipped,
        files: plan.entries.map((e) => e.rel),
        zeroKeyCheck: { ok: findings.length === 0, scannedFiles: scanned, findings },
        coreAssets: { ok: plan.core.ok, expected: plan.core.expected, missing: plan.core.missing },
      }, null, 2));
    } else {
      console.log(`[dry-run] 源树：${plan.root}`);
      console.log(`[dry-run] 目标：${plan.outDir || args.out}`);
      for (const e of plan.entries) console.log(`  + ${e.rel}`);
      for (const s of plan.skipped) console.log(`  - ${s.rel}（${s.why}）`);
      const bytes = plan.entries.reduce((n, e) => n + e.bytes, 0);
      console.log(`[dry-run] 计划 ${plan.entries.length} 个文件，约 ${fmtBytes(bytes)}；跳过 ${plan.skipped.length} 项`);
      console.log(`[dry-run] 零密钥自检：扫描 ${scanned} 个文本文件，发现 ${findings.length} 处`);
      for (const f of findings) console.log(`  ! ${f.relPath}:${f.line} ${f.kind}`);
      if (plan.missing.length) console.log(`[dry-run] 缺少必需文件：${plan.missing.join('、')}`);
      console.log(`[dry-run] 核心资产审计：${plan.core.ok ? '齐备' : '缺 ' + plan.core.missing.join('、')}（${plan.core.expected.length} 项点名）`);
    }
    return plan.missing.length === 0 && findings.length === 0 ? 0 : 2;
  }

  const result = packTo(args.out, {
    sourceRoot: args.sourceRoot,
    withBridgeDeps: args.withBridgeDeps,
    force: args.force,
  });

  if (args.json) {
    console.log(JSON.stringify(result.ok ? {
      ok: true,
      out: result.outDir,
      counts: result.manifest.counts,
      zeroKeyCheck: result.manifest.zeroKeyCheck,
    } : {
      ok: false,
      out: result.outDir,
      error: result.error,
      findings: result.findings || [],
    }, null, 2));
    return result.ok ? 0 : 2;
  }

  if (!result.ok) {
    console.error(`❌ ${result.error}`);
    for (const f of result.findings || []) console.error(`  ! ${f.relPath}:${f.line} ${f.kind}`);
    return 2;
  }
  console.log(`✅ 已产出 ${result.manifest.name} ${result.manifest.version}`);
  console.log(`   目录：${result.outDir}`);
  console.log(`   文件：${result.manifest.counts.files} 个 / ${fmtBytes(result.manifest.counts.bytes)}`);
  console.log(`   零密钥自检：通过（扫描 ${result.scanned} 个文本文件）`);
  console.log(`   下一步：确认无令牌后整目录推送 → ${DEPLOY_ROOT}（推送由主控台执行）`);
  return 0;
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  process.exitCode = main();
}
