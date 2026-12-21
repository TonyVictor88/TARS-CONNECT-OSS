// TARS-CONNECT-OSS 全链路体检 CLI（供用户与用户自己的 AI Agent 调用）
// 用法：node scripts/doctor.mjs [--json]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import net from 'node:net';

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
    required: false,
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

function checkPortOpen(port, host = '127.0.0.1', timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on('connect', () => finish(true));
    socket.on('error', () => finish(false));
  });
}

async function probeHttp(url, timeoutMs = 1200) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

export async function runDoctor({ root = ROOT } = {}) {
  const checks = [];
  checks.push(checkNodeVersion());

  // 配置与人设
  const cfgPath = path.join(root, 'qq-bridge', 'config.json');
  const exPath = path.join(root, 'qq-bridge', 'config.example.json');
  let cfg = null;
  if (fs.existsSync(cfgPath)) {
    try {
      cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      checks.push({ id: 'config_json', required: true, status: 'ok', detail: 'qq-bridge/config.json 解析正常', fix: '' });
    } catch (e) {
      checks.push({ id: 'config_json', required: true, status: 'fail', detail: `config.json JSON 语法错误：${e.message}`, fix: '对照 qq-bridge/config.example.json 修复 JSON 格式' });
    }
  } else {
    checks.push({
      id: 'config_json',
      required: false,
      status: 'warn',
      detail: `未找到 qq-bridge/config.json（模板 ${fs.existsSync(exPath) ? '已就绪' : '缺失'}）`,
      fix: '运行 powershell -ExecutionPolicy Bypass -File .\\scripts\\setup.ps1 自动初始化',
    });
  }

  const personaPath = path.join(root, 'user-data', 'persona', 'instructions.md');
  if (fs.existsSync(personaPath)) {
    const personaText = fs.readFileSync(personaPath, 'utf8');
    checks.push(validatePersonaText(personaText));
  } else {
    checks.push({
      id: 'persona',
      required: false,
      status: 'warn',
      detail: '尚未初始化自定义人设文件',
      fix: '复制 user-data/persona/instructions.example.md 为 instructions.md，或按 docs/persona-conversion-guide.md 转换角色卡',
    });
  }

  // 安全默认值提醒
  if (cfg?.socialV2?.actionGate) {
    const g = cfg.socialV2.actionGate;
    const risky = [];
    if (g.allowDesktop === true) risky.push('allowDesktop');
    if (g.allowPhone === true) risky.push('allowPhone');
    checks.push({
      id: 'safety_defaults',
      required: false,
      status: risky.length ? 'warn' : 'ok',
      detail: risky.length ? `已显式开启高权限动作闸：${risky.join(', ')}` : '高权限动作闸默认关闭（安全）',
      fix: risky.length ? '确认是你本人授权开启；若非预期请在 config.json 中设回 false' : '',
    });
  }

  // 可选本地/云端 LLM 探活
  const [p8080, p11434] = await Promise.all([
    probeHttp('http://127.0.0.1:8080/v1/models'),
    probeHttp('http://127.0.0.1:11434/api/tags'),
  ]);
  const llmFound = p8080.ok ? '127.0.0.1:8080 (OpenAI 兼容)' : (p11434.ok ? '127.0.0.1:11434 (Ollama)' : '');
  checks.push({
    id: 'llm_probe',
    required: false,
    status: llmFound ? 'ok' : 'warn',
    detail: llmFound ? `检测到在线本地推理服务：${llmFound}` : '未检测到本地 :8080 / :11434 模型服务（若用云端 API 可忽略）',
    fix: llmFound ? '' : '在 qq-bridge/config.json 中填写 llm.baseUrl / llm.model 或启动本地推理服务',
  });

  // 可选工具链
  for (const [tool, purpose] of [
    ['ffmpeg', '视频抽帧/动图压缩/截屏预览'],
    ['python', 'CPU RapidOCR 图内文字预读'],
    ['git', '命令行更新/开发者模式'],
  ]) {
    const ok = cmdExists(tool);
    checks.push({
      id: `tool_${tool}`,
      required: false,
      status: ok ? 'ok' : 'warn',
      detail: ok ? `${tool} 已安装` : `未检测到 ${tool}（可选：用于${purpose}）`,
      fix: ok ? '' : `按需安装 ${tool} 后重启即可生效`,
    });
  }

  // 端口探测（仅供参考）
  const [port3100, port3210, port3220] = await Promise.all([
    checkPortOpen(3100),
    checkPortOpen(3210),
    checkPortOpen(3220),
  ]);
  checks.push({
    id: 'ports',
    required: false,
    status: 'ok',
    detail: `端口状态：bridge:3100=${port3100 ? 'LISTEN' : 'free'} / console:3210=${port3210 ? 'LISTEN' : 'free'} / dsh:3220=${port3220 ? 'LISTEN' : 'free'}`,
    fix: '',
  });

  const failed = checks.filter((c) => c.status === 'fail');
  const warned = checks.filter((c) => c.status === 'warn');
  return {
    ok: failed.length === 0,
    summary: { total: checks.length, ok: checks.length - failed.length - warned.length, warn: warned.length, fail: failed.length },
    checks,
  };
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const report = await runDoctor();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const c of report.checks) {
      const icon = c.status === 'ok' ? '[OK]' : c.status === 'warn' ? '[WARN]' : '[FAIL]';
      console.log(`${icon} ${c.id}: ${c.detail}${c.fix ? ` -> ${c.fix}` : ''}`);
    }
    console.log(`Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail`);
  }
  process.exit(report.ok ? 0 : 1);
}
