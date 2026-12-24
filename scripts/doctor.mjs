// TARS-CONNECT-OSS 全链路体检 CLI（供用户与用户自己的 AI Agent 调用）
// 用法：node scripts/doctor.mjs [--json] [--handoff] [--source|--init|--live] [--offline] [--bridge|--qq|--android]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

export function checkNodeVersion(versionStr = process.versions.node, minMajor = 24) {
  const major = parseInt(String(versionStr || '0').replace(/^v/, '').split('.')[0], 10) || 0;
  return {
    id: 'node_version',
    required: true,
    status: major >= minMajor ? 'ok' : 'fail',
    detail: `Node.js v${versionStr}（要求 >= ${minMajor}）`,
    fix: major >= minMajor ? '' : '请升级至 Node.js >= 24：https://nodejs.org/',
  };
}

/** 校验人设文件内容完整性与排版卫生（防止占位符残留、过长爆上下文或破折号/等号污染本地模型）。 */
export function validatePersonaText(text, { minChars = 80, maxChars = 16000 } = {}) {
  const raw = String(text ?? '').trim();
  const len = raw.length;
  const issues = [];
  const warnings = [];

  if (len === 0) {
    issues.push('人设文件为空');
  } else if (len < minChars) {
    warnings.push(`内容偏短（${len} 字，建议 >= ${minChars} 字）`);
  } else if (len > maxChars) {
    issues.push(`内容过长（${len} 字 > 上限 ${maxChars} 字，易挤爆上下文）`);
  }

  const placeholders = raw.match(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/g) || [];
  if (placeholders.length > 0) {
    const uniq = [...new Set(placeholders)].slice(0, 5);
    issues.push(`存在未替换占位符：${uniq.join(', ')}`);
  }

  const emDashCount = (raw.match(/——/g) || []).length;
  const eqCount = (raw.match(/＝/g) || []).length;
  if (emDashCount > 0) warnings.push(`含 ${emDashCount} 处破折号「——」（易诱导本地模型复读）`);
  if (eqCount > 0) warnings.push(`含 ${eqCount} 处全角等号「＝」（易诱导本地模型复读）`);

  const status = issues.length ? 'fail' : (warnings.length ? 'warn' : 'ok');
  const detailParts = [`${len} 字`];
  if (issues.length) detailParts.push(...issues);
  if (warnings.length) detailParts.push(...warnings);

  return {
    id: 'persona',
    required: status === 'fail',
    status,
    chars: len,
    detail: `user-data/persona/instructions.md：${detailParts.join('；')}`,
    fix: status === 'ok'
      ? ''
      : '参照 docs/persona-conversion-guide.md 替换占位符、清洗「——/＝」并控制合理长度',
  };
}

function cmdExists(name) {
  try {
    execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const consoleFiles = [
  'server/index.ts', 'server/config.ts', 'server/instance.ts', 'scripts/stop-console.mjs', 'server/plugins/loader.ts', 'server/plugins/runtime.ts',
  'server/core/action-gate-constants.ts', 'plugins/contract/manifest.json', 'ui/index.html',
  'user-data/persona/instructions.example.md',
];
const bridgeFiles = [
  'qq-bridge/package.json', 'qq-bridge/src/bridge.js', 'qq-bridge/src/whalelife-adapter.mjs',
  'qq-bridge/src/action-gate.js', 'qq-bridge/config.example.json',
  'qq-bridge/scripts/patch-snowluma-sdk.mjs',
  'qq-bridge/src/core/document-store.mjs',
];

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function objectFile(file) {
  const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('invalid object');
  return value;
}

function enabledPluginsReady(items) {
  if (!Array.isArray(items)) return false;
  const enabled = items.filter(p => p?.enabled === true);
  return enabled.length > 0 && enabled.every(p => p.status === 'ok');
}

async function readLocal(fetchImpl, port, route) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const r = await fetchImpl('http://127.0.0.1:' + port + route, {
      redirect: 'error', signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) { await r.body?.cancel(); return null; }
    return await r.json();
  } catch { return null; }
}

// 只报告键的来源及是否缺失，绝不打印账号、凭据、URL 或人设原文。
function fieldNotes(cfg) {
  const notes = [];
  if (cfg.bot?.ownerQQ && String(cfg.ownerQQ ?? '') !== String(cfg.bot.ownerQQ)) notes.push('bot.ownerQQ 与顶层 ownerQQ 不一致');
  if (!/^\d+$/.test(String(cfg.ownerQQ ?? '').trim())) notes.push('未提供有效的顶层 ownerQQ');
  if (cfg.dsh?.url && cfg.dsh.url !== cfg.dsh.baseUrl) notes.push('dsh.url 不会替代 dsh.baseUrl');
  if (!cfg.dsh?.baseUrl) notes.push('dsh.baseUrl 使用桥默认端口 3080');
  if (cfg.onebot && (!cfg.snowluma || ['wsUrl', 'accessToken'].some(k => cfg.onebot[k] && cfg.onebot[k] !== cfg.snowluma[k]))) {
    notes.push('onebot 不会替代 snowluma');
  }
  if (['privateReasoningEffort', 'groupReasoningEffort'].some(k => cfg.socialV2?.[k] && cfg.socialV2[k] !== cfg.dsh?.[k])) {
    notes.push('推理强度读取 dsh 下对应字段');
  }
  const lists = [cfg.allow?.private ?? cfg.allow?.privates, cfg.allow?.groups ?? cfg.allow?.group];
  if (cfg.allowAllWhenEmpty === true) notes.push('allowAllWhenEmpty 已开启，请确认空名单的授权范围');
  else if (!lists.some(a => Array.isArray(a) && a.some(v => /^\d+$/.test(String(v).trim())))) notes.push('allow 为空，普通模式不接收 QQ 消息');
  return notes;
}

export async function runDoctor({
  root = ROOT, source = false, offline = false, live = false, bridge = false, android = false,
  qq = false, init = false, port = 3210, fetchImpl = fetch,
} = {}) {
  const checks = [checkNodeVersion()];
  const file = rel => path.join(root, rel);
  const add = (id, required, ok, detail, fix = '', extra = {}) => {
    checks.push({ id, required, status: ok ? 'ok' : required ? 'fail' : 'warn', detail, fix: ok ? '' : fix, ...extra });
  };
  const need = (id, required, names) => {
    const missing = names.filter(n => !isFile(file(n)));
    add(id, required, !missing.length, missing.length ? '缺少 ' + missing.join('、') : '文件存在，尚未验证运行',
      '请向维护者索取匹配版本及来源说明，勿创建空实现或跳过安装钩子', { missing });
    return !missing.length;
  };
  const wantBridge = bridge || qq || android;
  let pkg;
  try { pkg = objectFile(file('package.json')); } catch { /* check below */ }
  add('package', true, !!pkg?.version, pkg?.version ? '读取到本地版本' : 'package.json 缺失或无效');
  const consolePresent = need('console_files', true, consoleFiles);
  const legacyRules = 'tools/verify/plugin-rules.json';
  const builtinRules = 'server/plugins/plugin-rules.json';
  const activeRules = isFile(file(legacyRules)) ? legacyRules : (isFile(file(builtinRules)) ? builtinRules : null);
  const rulesOk = Boolean(activeRules);
  add('plugin_rules', true, rulesOk,
    rulesOk ? '文件存在（' + activeRules + '），尚未验证运行' : '缺少 ' + builtinRules + ' 与 ' + legacyRules,
    '请向维护者索取匹配版本及来源说明，勿创建空实现或跳过安装钩子',
    { missing: rulesOk ? [] : [builtinRules, legacyRules] });
  if (rulesOk && consolePresent) {
    let valid = false;
    let detail = '无法验证规则，请从目标项目运行其自带 doctor';
    if (path.resolve(root) === ROOT) {
      try {
        const table = objectFile(file(activeRules));
        if (!table.coreActionPaths?.length || !table.coreSegments?.length) throw new Error('规则为空');
        const { loadPlugins, findDuplicatePluginCapabilities } = await import('../server/plugins/loader.ts');
        const { summary, runtimeError, items } = loadPlugins();
        valid = enabledPluginsReady(items) && !summary.broken && !runtimeError;
        detail = '清单数 ' + summary.total + '，启用 ' + summary.enabled + '，损坏 ' + summary.broken
          + '，启用项异常 ' + items.filter(p => p.enabled && p.status !== 'ok').length;
        const dups = findDuplicatePluginCapabilities(items);
        add('plugin_duplicates', false, dups.length === 0,
          dups.length === 0
            ? '未发现重名、重路由或同域重复插件'
            : '发现重复插件能力：' + dups.map(d => `${d.kind}:${d.key}(${d.plugins.join(',')})`).join('；'),
          '新增插件前请先查重，合并重叠入口后再上线');
      } catch { detail = '插件规则或加载器无法装载'; }
    }
    add('plugin_scan', true, valid, detail, '检查版本匹配的规则、清单与运行状态。扫描不会执行 register');
  }
  need('plugin_verifier', false, ['tools/verify/plugin-check-core.mjs']);
  need('bridge_files', wantBridge, bridgeFiles);
  need('android_files', android, ['SPEC.md', legacyRules, 'scripts/android/pack-tars-anywhere.mjs', 'scripts/android/start-android-connect.sh']);
  let bridgePkg;
  try { bridgePkg = objectFile(file('qq-bridge/package.json')); } catch { /* check below */ }
  const scripts = Object.values(bridgePkg?.scripts ?? {}).flatMap(cmd =>
    [...String(cmd).matchAll(/\bnode\s+(scripts\/[^\s"']+\.(?:m?js|ts))\b/g)].map(m => 'qq-bridge/' + m[1]));
  need('bridge_scripts', false, [...new Set(scripts)]);
  if (wantBridge && !source) {
    const resolve = createRequire(path.resolve(root, 'qq-bridge/package.json')).resolve;
    const names = Object.keys(bridgePkg?.dependencies ?? {});
    // 部分包只发布子路径，检查源码实际导入的入口。
    const imports = {
      '@modelcontextprotocol/sdk': ['server/mcp.js', 'server/stdio.js'],
      '@deepseek-ai/dsh-host-apiproxy': ['client'],
    };
    const missing = names.filter(name => {
      try {
        if (imports[name]) for (const sub of imports[name]) resolve(name + '/' + sub);
        else resolve(name);
        return false;
      } catch { return true; }
    });
    add('bridge_dependencies', true, names.length > 0 && !missing.length,
      missing.length ? '未解析依赖 ' + missing.join('、') : '检查桥包的直接依赖',
      '先确认安装钩子及适配源码已交付，再单独处理桥依赖');
  }

  let cfg = {};
  if (!source) {
    const hasBridgeFlavor = bridge || qq
      || isFile(file('qq-bridge/src/bridge.js'))
      || isFile(file('qq-bridge/config.example.json'))
      || isFile(file('qq-bridge/config.json'));
    if (!hasBridgeFlavor) {
      add('config_json', false, true, '核心包不含 QQ 桥，跳过桥配置检查');
      add('safety_defaults', false, true, '核心包不含 QQ 桥动作闸配置');
      add('bridge_fields', false, true, '核心包跳过桥字段检查');
      add('chat_path', false, false, '核心包不内置 QQ 桥，Lite 对话请确认已启用 chat 插件并配置模型', '启用 chat 插件后单独验证聊天回执');
    } else {
      try {
        cfg = objectFile(file('qq-bridge/config.json'));
        add('config_json', true, true, '配置已解析');
      } catch {
        add('config_json', true, false, 'qq-bridge/config.json 缺失或格式错误', '首次使用请初始化。已有文件应备份后修复');
      }
      const gate = cfg.socialV2?.actionGate;
      const high = ['allowDesktop', 'allowPhone', 'allowVoice', 'allowExternalFile'];
      const valid = gate?.enabled === true && ['lockAll', 'allowSend', 'allowFileWrite', 'allowMemoryWrite', ...high]
        .every(k => typeof gate[k] === 'boolean');
      const on = high.filter(k => gate?.[k] === true);
      add('safety_defaults', !valid, valid && !on.length,
        !valid ? '动作闸旁路、缺字段或类型错误' : on.length ? '显式授权 ' + on.join('、') : '总闸已启用，四类高权限关闭',
        '与用户逐项核对授权，勿自动放开权限');
      const fields = fieldNotes(cfg);
      add('bridge_fields', qq || (bridge && !!cfg.dsh?.url && cfg.dsh.url !== cfg.dsh.baseUrl),
        fields.length === 0, fields.join('。') || '未发现已知字段冲突', '按 AGENT-SETUP.md 核对运行字段和允许范围');
      add('chat_path', false, false, '普通控制台聊天依赖桥和就绪的 DSH，llm 配置不能证明聊天可用', '单独验证聊天回执');
    }
    const persona = file('user-data/persona/instructions.md');
    try {
      const raw = fs.readFileSync(persona, 'utf8');
      const check = validatePersonaText(raw);
      if (init && check.status === 'fail' && raw === fs.readFileSync(file('user-data/persona/instructions.example.md'), 'utf8')) {
        check.status = 'warn';
        check.required = false;
        check.detail = '待填写人设模板，初始化结束后请再次运行体检';
      }
      checks.push(check);
    } catch { add('persona', true, false, '人设文件缺失或不可读', '按人设指南初始化'); }
    add('persona_runtime', false, false, isFile(file('vivian/persona/instructions.md'))
      ? '存在 Vivian 人设，尚未验证生效版本' : '编辑模板不代表运行人设已装载', '请核对宿主实际读取的人设来源');
  }

  const sub = cfg.socialV2?.see?.watch?.subtitle;
  const candidates = sub?.scriptPath && typeof sub.scriptPath === 'string'
    ? [path.resolve(sub.scriptPath.trim())]
    : [file('tools/subtitle-ocr/ocr.py'), file('qq-bridge/tools/subtitle-ocr/ocr.py')];
  const workerPresent = candidates.some(isFile);
  const enabled = source ? null : sub?.enabled !== false;
  add('subtitle_ocr', false, enabled === false || workerPresent,
    enabled === false ? '已明确关闭字幕 OCR，未尝试执行' : workerPresent ? '存在字幕脚本，未测试识别效果' : '未找到字幕脚本 tools/subtitle-ocr/ocr.py',
    '按需提供可信工作程序，核对 socialV2.see.watch.subtitle.scriptPath 和 Python 模型',
    { enabled, workerPresent, inferenceVerified: false });
  add('image_ocr', false, false, '未验证独立 QQ 图片预读，不能由字幕工作程序推断', '请向维护者核对入口和样本');
  for (const name of ['ffmpeg', 'python', 'git']) {
    const found = cmdExists(name);
    add('tool_' + name, false, found, name + (found ? ' 命令存在' : ' 命令未找到'), '按需安装可选工具');
  }

  let runtime = 'unverified';
  if (source && init) {
    add('options', true, false, '--source 与 --init 请分别运行');
  } else if (live && (offline || source || init)) {
    add('options', true, false, '--live 不能与离线、发行或初始化检查混用');
  } else if (live) {
    const health = await readLocal(fetchImpl, port, '/api/health');
    let marker;
    try { marker = objectFile(file('runtime/state/console-' + port + '.json')); } catch { /* 旧实例或未记录 */ }
    const identified = health?.ok === true && health.service === 'tars-connect-rewrite'
      && health.port === port && Number.isInteger(health.pid) && health.pid > 0
      && marker?.port === port && marker.pid === health.pid && typeof marker.instanceId === 'string'
      && !!marker.instanceId && marker.instanceId === health.instanceId
      && typeof health.version === 'string' && health.version === pkg?.version && health.git?.needsRestart !== true;
    add('console_live', true, identified, identified ? '当前安装、实例与版本匹配' : '当前安装未响应、实例不匹配或进程需重启',
      '核对目录、runtime/state 实例记录、版本、端口和启动日志');
    const plugins = identified ? await readLocal(fetchImpl, port, '/api/plugins') : null;
    const active = plugins?.ok === true && !plugins.runtimeError && enabledPluginsReady(plugins.items)
      && Number.isInteger(health?.mountedPlugins) && health.mountedPlugins > 0;
    add('plugins_live', true, active, active ? '启用项状态正常且存在已挂载路由' : '启用项异常或未证实插件挂载成功',
      '检查插件依赖、冲突、注册错误与运行版本');
    runtime = identified && active ? 'console_responding' : 'blocked';
    if (wantBridge) {
      const bridgePort = Number(cfg.consolePort ?? 3100);
      const response = bridgePort !== port && await readLocal(fetchImpl, bridgePort, '/api/health');
      const responding = response?.ok === true && response.service !== 'tars-connect-rewrite';
      add('bridge_live', true, responding,
        responding ? '桥健康协议响应，身份及 DSH 未验证' : '桥健康协议未响应', '核对 consolePort 与桥进程');
    }
  }
  if (!offline && !source && !init) {
    const [local, ollama] = await Promise.all([
      readLocal(fetchImpl, 8080, '/v1/models'), readLocal(fetchImpl, 11434, '/api/tags'),
    ]);
    const found = Array.isArray(local?.data) || Array.isArray(ollama?.models);
    add('llm_probe', false, found, found ? '本地模型列表协议响应，未测试推理' : '未检测到本地模型列表', '仅探测默认回环端口，可选');
  }
  const fail = checks.filter(c => c.status === 'fail').length;
  const warn = checks.filter(c => c.status === 'warn').length;
  return {
    schema: 'tars-doctor-v1', version: pkg?.version ?? null, ok: fail === 0, runtime, chatVerified: false,
    summary: { total: checks.length, ok: checks.length - warn - fail, warn, fail }, checks,
  };
}

// 交接只包含本次检查的范围与证据。禁止复制检查详情、路径、插件名、外部响应及用户输入。
export function buildHandoff(report, options = {}) {
  const allowed = new Set([
    'node_version', 'package', 'console_files', 'plugin_rules', 'plugin_scan', 'plugin_duplicates',
    'plugin_verifier', 'bridge_files', 'android_files', 'bridge_scripts', 'bridge_dependencies',
    'config_json', 'safety_defaults', 'bridge_fields', 'chat_path', 'persona', 'persona_runtime',
    'subtitle_ocr', 'image_ocr', 'tool_ffmpeg', 'tool_python', 'tool_git', 'options', 'console_live',
    'plugins_live', 'bridge_live', 'llm_probe', 'arguments',
  ]);
  const checks = Object.fromEntries((Array.isArray(report?.checks) ? report.checks : [])
    .filter(c => allowed.has(c.id) && ['ok', 'warn', 'fail'].includes(c.status))
    .map(c => [c.id, c.status]));
  const simpleVersion = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:alpha|beta|rc)\.?\d{0,4})?$/;
  return {
    schema: 'tars-handoff-v1', checkedAt: new Date().toISOString(),
    version: typeof report?.version === 'string' && simpleVersion.test(report.version) ? report.version : null,
    scope: ['source', 'offline', 'init', 'bridge', 'qq', 'android', 'live'].filter(k => options[k]),
    ok: Boolean(report?.ok), runtime: report?.runtime ?? 'unverified', chatVerified: false, checks,
  };
}

function handoff(report, options) {
  return buildHandoff(report, options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const opts = Object.fromEntries(['source', 'offline', 'init', 'bridge', 'qq', 'android', 'live'].map(k => [k, args.includes('--' + k)]));
  if (args.includes('--port')) opts.port = Number(args[args.indexOf('--port') + 1]);
  const compact = args.includes('--handoff');
  if (compact && !opts.live) opts.offline = true;
  const validArgs = args.filter(v => v === '--port').length <= 1 && args.every((v, i) => args[i - 1] === '--port' ? /^\d+$/.test(v) :
    v === '--json' || v === '--handoff' || v === '--port' || (v.startsWith('--') && Object.hasOwn(opts, v.slice(2))));
  const invalid = !validArgs || ('port' in opts && (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535));
  const report = await runDoctor(invalid ? { ...opts, live: false, offline: true } : opts);
  if (invalid) {
    report.ok = false;
    report.checks.push({ id: 'arguments', required: true, status: 'fail', detail: '未知参数或错误端口', fix: '请核对 AGENT-SETUP.md' });
    report.summary.total++;
    report.summary.fail++;
  }
  if (compact) {
    console.log(JSON.stringify(handoff(report, opts), null, 2));
  } else if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const c of report.checks) {
      const icon = c.status === 'ok' ? '[OK]' : c.status === 'warn' ? '[WARN]' : '[FAIL]';
      console.log(`${icon} ${c.id}: ${c.detail}${c.fix ? ` -> ${c.fix}` : ''}`);
    }
    console.log(`Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail`);
  }
  process.exitCode = report.ok ? 0 : 1;
}
