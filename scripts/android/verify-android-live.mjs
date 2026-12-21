#!/usr/bin/env node
/**
 * verify-android-live.mjs —— 手机端联调「只读体检 + 双端互认预检」
 *
 * 定位（W37-C / 卡 261123194651-ecd1）：
 *   - 双端手动交接前，先确认「手机侧那套服务真的活着」「两台不在同名 / 双活状态」。
 *   - **只做 GET 探活**：绝不 POST、绝不写手机、绝不改任何状态；本脚本不带任何会话令牌。
 *   - 响应一律脱敏：`token` / `consoleToken` / `secret` / `cookie` / `authorization` 等键一律打成 `***`，
 *     不打印、不落盘、不进 JSON 报告。
 *
 * 用法：
 *   node scripts/android/verify-android-live.mjs --host 192.168.3.81
 *   node scripts/android/verify-android-live.mjs --host 127.0.0.1 --json
 *   node scripts/android/verify-android-live.mjs --host 10.0.0.5 --timeout 4000
 *
 * 退出码：0 = 无 error；1 = 有 error（同名 / 双活）；2 = 参数或 host 非法。
 * 依赖：Node 22+ 原生 fetch / AbortSignal.timeout，零三方依赖。
 */

import { pathToFileURL } from 'node:url';

const DEFAULT_PORTS = {
  phoneTars: 3120,   // 手机端 TARS 面板
  phoneBridge: 3100, // 手机端 QQ 桥（health / handoff / freedom / comm）
  pcBridge: 3100,    // 本机 QQ 桥
  pcTars: 3210,      // 本机 TARS 面板
  comm: 3080,        // 通信入口 / comm 服务
};

/** 探活清单：side 决定用哪个 base host / 端口；顺序即输出顺序。 */
const TARGETS = [
  { key: 'phone:tars-health', side: 'phone', portKey: 'phoneTars', path: '/api/health', label: '手机 TARS 面板' },
  { key: 'phone:bridge-health', side: 'phone', portKey: 'phoneBridge', path: '/api/health', label: '手机 QQ 桥' },
  { key: 'phone:handoff', side: 'phone', portKey: 'phoneBridge', path: '/api/handoff/status', label: '手机交接状态' },
  { key: 'phone:freedom', side: 'phone', portKey: 'phoneBridge', path: '/api/phone/freedom/status', label: '手机自由度' },
  { key: 'phone:comm-caps', side: 'phone', portKey: 'phoneBridge', path: '/api/comm/capabilities', label: '手机通信能力' },
  { key: 'pc:tars-health', side: 'pc', portKey: 'pcTars', path: '/api/health', label: '本机 TARS 面板' },
  { key: 'pc:comm-health', side: 'pc', portKey: 'comm', path: '/api/health', label: '本机通信服务' },
  { key: 'pc:handoff', side: 'pc', portKey: 'pcBridge', path: '/api/handoff/status', label: '本机交接状态' },
];

/** 判定 host 是否允许：只放行回环与私网字面量（RFC1918 / link-local / IPv6 回环）。 */
export function isPrivateHost(host) {
  const h = String(host ?? '').trim().toLowerCase();
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!v4) return false; // 主机名 / IPv6 公网 / 非法串一律不放行
  const parts = v4.slice(1).map((n) => Number(n));
  if (parts.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 127) return true;                    // 回环 127.0.0.0/8
  if (a === 10) return true;                     // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true;       // 192.168.0.0/16
  if (a === 169 && b === 254) return true;       // 169.254.0.0/16 link-local
  return false;
}

/** 敏感键：命中即整值替换，绝不透出明文。 */
const SENSITIVE_KEY_RE = /(token|secret|password|passwd|authorization|cookie|credential|api[_-]?key)/i;

/**
 * 递归脱敏：返回**新对象**，不改原引用。
 * 数组逐项处理；敏感键 → '***'；其余原样。深拷贝污染由 JSON 边界兜住（只处理 JSON 值）。
 */
export function redact(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((v) => redact(v, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? '***' : redact(v, seen);
  }
  return out;
}

function baseUrlOf(side, host, pcHost, port) {
  const h = side === 'pc' ? pcHost : host;
  const shown = h.includes(':') && !h.startsWith('[') && !/^\d{1,3}\./.test(h) ? `[${h}]` : h;
  return `http://${shown}:${port}`;
}

/** 单点探活：任何异常都收敛成结果对象，绝不抛。 */
export async function probe(url, { path, timeoutMs = 2500, fetchImpl } = {}) {
  const started = Date.now();
  const f = fetchImpl || fetch;
  const target = url.replace(/\/+$/, '') + path;
  try {
    const res = await f(target, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    return {
      ok: res.ok,
      status: res.status,
      ms: Date.now() - started,
      url: target,
      body: redact(body),
      error: res.ok ? null : `HTTP ${res.status}`,
    };
  } catch (err) {
    const msg = err?.name === 'TimeoutError' || err?.name === 'AbortError'
      ? `timeout after ${timeoutMs}ms`
      : String(err?.cause?.code || err?.code || err?.message || err).slice(0, 120);
    return { ok: false, status: 0, ms: Date.now() - started, url: target, body: null, error: msg };
  }
}

/** 并行探活全部目标；handoff 两条单独回填，供双端比对。 */
export async function collectProbes({ host, pcHost = '127.0.0.1', ports = DEFAULT_PORTS, timeoutMs = 2500, fetchImpl } = {}) {
  const effective = { ...DEFAULT_PORTS, ...(ports || {}) };
  const probes = await Promise.all(TARGETS.map(async (t) => {
    const port = Number(effective[t.portKey]);
    const base = baseUrlOf(t.side, host, pcHost, port);
    const r = await probe(base, { path: t.path, timeoutMs, fetchImpl });
    return { ...t, port, ...r };
  }));
  const byKey = Object.fromEntries(probes.map((p) => [p.key, p]));
  return {
    probes,
    pcStatus: byKey['pc:handoff']?.ok ? byKey['pc:handoff'].body : null,
    phoneStatus: byKey['phone:handoff']?.ok ? byKey['phone:handoff'].body : null,
  };
}

const KNOWN_MODES = new Set(['active', 'passive', 'standby', 'off', 'unknown']);

/** 纯函数评估：输入探活结果 + 两侧 handoff 快照，输出可打印报告（已脱敏）。 */
export function evaluate({ probes = [], pcStatus = null, phoneStatus = null, sameTarget = false } = {}) {
  const checks = [];
  const push = (id, severity, message, advice) => checks.push({ id, severity, message, ...(advice ? { advice } : {}) });
  const byKey = Object.fromEntries(probes.map((p) => [p.key, p]));

  for (const p of probes) {
    if (p.ok) continue;
    push(`ENDPOINT_OFFLINE:${p.key}`, 'warn',
      `${p.label}（${p.url}）不可达：${p.error || 'unknown'}`,
      p.key === 'phone:handoff'
        ? '手机端未就绪/不在同一网段：先确认手机已跑 TARS Anywhere 且与 PC 同一 Wi-Fi，再从手机浏览器打开面板核对端口。'
        : '该能力离线不影响交接判定；需要时在对应端单独排查。');
  }

  // W44：旧手机桥占口识别。`/api/handoff/status` 404 而免令牌 `/api/health` 200，
  // 说明 3100 上跑的是不含 P1 handoff 路由的老 bridge.js（常见于 dsh_app 内置旧桥）。
  // 该条必须是 error：未升级手机桥时直接阻断双端切换。
  const phoneHealthProbe = byKey['phone:bridge-health'];
  const phoneHandoffProbe = byKey['phone:handoff'];
  const healthBody = phoneHealthProbe?.body || {};
  const loopbackUrl = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):/i.test(String(phoneHandoffProbe?.url || ''));
  const oldBridgeSignal = phoneHandoffProbe?.status === 404 && phoneHealthProbe?.status === 200 && (
    Number(phoneHandoffProbe.port) === Number(DEFAULT_PORTS.phoneBridge) ||
    !loopbackUrl ||
    Object.keys(healthBody).length <= 1
  );
  if (oldBridgeSignal) {
    push('OLD_PHONE_BRIDGE_AT_3100', 'error',
      '手机端 /api/handoff/status 返回 404，但 /api/health 正常：:3100 很可能被 dsh_app 内置旧版 bridge.js 占口，新版桥未接管。',
      '先停止旧桥占用，或用 TARS_BRIDGE_PORT=3105 拉起新版双端桥；未升级手机桥前不要执行双端切换。');
  }

  const idOf = (s) => (s && typeof s.selfId === 'string' ? s.selfId.trim() : '');
  const roleOf = (s) => (s && typeof s.role === 'string' ? s.role.trim().toLowerCase() : '');
  const modeOf = (s) => (s && typeof s.mode === 'string' ? s.mode.trim().toLowerCase() : '');
  const pcId = idOf(pcStatus);
  if (sameTarget) {
    // 探的就是本机自己（--host 与 PC 同机同口）：双端比对没有意义，直接明示，别误报同名/双活。
    push('SAME_TARGET', 'warn',
      '探测目标与 PC 是同一台机器同一端口：本次只验证探活链路，跳过双端互认判定。',
      '真机联调时把 --host 换成手机的内网 IP（如 192.168.x.x）。');
  }
  const phoneId = idOf(phoneStatus);

  const freedomProbe = byKey['phone:freedom'];
  const freedomBody = freedomProbe?.ok ? freedomProbe.body : null;
  const brakeReadable = !!freedomBody && (
    freedomBody.emergencyBrake !== undefined || freedomBody.brake !== undefined || freedomBody.aborted !== undefined
  );
  const emergencyBrake = freedomBody
    ? (freedomBody.emergencyBrake ?? freedomBody.brake?.tripped ?? freedomBody.brake?.aborted ?? freedomBody.aborted ?? null)
    : null;
  if (freedomBody) {
    if (typeof freedomBody.policyMode === 'string' && freedomBody.policyMode.trim()) {
      push('FREEDOM_POLICY_MODE', 'ok', `手机自由度策略可读回：${freedomBody.policyMode}`);
    } else {
      push('FREEDOM_POLICY_MODE', 'warn', '手机 /api/phone/freedom/status 未返回 policyMode，无法确认当前策略。',
        '核对手机桥版本与 freedom 路由；升级后重跑本脚本。');
    }
    if (brakeReadable) {
      push('FREEDOM_EMERGENCY_BRAKE', 'ok', `手机急停状态可读回：emergencyBrake=${String(emergencyBrake)}`);
    } else {
      push('FREEDOM_EMERGENCY_BRAKE', 'warn', '手机 /api/phone/freedom/status 未返回急停状态，无法确认刹车是否置位。',
        '核对手机桥版本与 freedom 路由；升级后重跑本脚本。');
    }
  }

  const countOf = (v) => {
    if (Array.isArray(v)) return v.length;
    if (v && typeof v === 'object' && Number.isFinite(Number(v.count))) return Number(v.count);
    return null;
  };
  const summary = {
    lanWorkers: countOf(phoneStatus?.lanWorkers ?? phoneStatus?.workers ?? phoneStatus?.lan?.workers)
      ?? countOf(pcStatus?.lanWorkers ?? pcStatus?.workers ?? pcStatus?.lan?.workers),
    checkpoints: countOf(phoneStatus?.checkpoints ?? phoneStatus?.checkpointCount)
      ?? countOf(pcStatus?.checkpoints ?? pcStatus?.checkpointCount),
    freedom: {
      policyMode: freedomBody?.policyMode ?? null,
      emergencyBrake,
    },
  };

  if (!sameTarget && pcId && phoneId && pcId === phoneId) {
    push('SELF_ID_COLLISION', 'error',
      `双端 selfId 同名（${pcId}）：两台机器会互相认成同一实例，交接/租约会误判。`,
      '改手机端的实例标识（非 localhost-3100），或改 PC 侧 selfId，确保双端不同名。');
  } else if (!sameTarget && pcId && phoneId) {
    push('SELF_ID_OK', 'ok', `双端 selfId 不同：PC=${pcId} / 手机=${phoneId}`);
  }

  const pcRole = roleOf(pcStatus);
  const phoneRole = roleOf(phoneStatus);
  if (!sameTarget && pcRole === 'active' && phoneRole === 'active') {
    push('SPLIT_BRAIN_RISK', 'error',
      '双端同时 role=active：两边都会接消息/发消息，可能出现重复收发与状态分叉。',
      '用 handoff 插件手动收口：先在其中一台点「切成被动/暂停」，确认对端 holder 后再恢复；不要两台同时开自动接管。');
  } else if (!sameTarget && pcRole && phoneRole) {
    push('ROLE_OK', 'ok', `角色单活：PC=${pcRole} / 手机=${phoneRole}`);
  }

  for (const [side, st] of [['PC', pcStatus], ['手机', phoneStatus]]) {
    if (!st) continue;
    const m = modeOf(st);
    if (m && !KNOWN_MODES.has(m)) {
      push(`MODE_UNKNOWN:${side}`, 'warn', `${side} mode 取值未知：${m}`, '核对 handoff 插件版本与配置，确认 mode 枚举。');
    }
  }
  if (pcRole && phoneRole && pcRole !== 'active' && phoneRole !== 'active') {
    push('NO_ACTIVE', 'warn', '双端都不是 active：消息可能无人处理。', '确认至少一端 role=active，或检查自动接管开关。');
  }

  const identity = {
    pc: pcStatus ? { selfId: pcId || null, platform: pcStatus.platform ?? null, role: pcRole || null, mode: modeOf(pcStatus) || null } : null,
    phone: phoneStatus ? { selfId: phoneId || null, platform: phoneStatus.platform ?? null, role: phoneRole || null, mode: modeOf(phoneStatus) || null } : null,
  };

  const errors = checks.filter((c) => c.severity === 'error');
  const warnings = checks.filter((c) => c.severity === 'warn');
  return {
    ok: errors.length === 0,
    errorCount: errors.length,
    warnCount: warnings.length,
    identity,
    summary,
    lanWorkers: summary.lanWorkers,
    checkpoints: summary.checkpoints,
    freedom: summary.freedom,
    checks,
    probes,
    at: new Date().toISOString(),
  };
}

/** 一键：探活 + 评估。host 非私网直接抛 HOST_REJECTED（CLI 侧转成退出码 2）。 */
export async function runVerify({ host, pcHost = '127.0.0.1', ports = DEFAULT_PORTS, timeoutMs = 2500, fetchImpl } = {}) {
  if (!isPrivateHost(host)) {
    const err = new Error(`拒绝探测非内网/回环地址：${host}`);
    err.code = 'HOST_REJECTED';
    throw err;
  }
  const collected = await collectProbes({ host, pcHost, ports, timeoutMs, fetchImpl });
  const eff = { ...DEFAULT_PORTS, ...(ports || {}) };
  const norm = (h) => String(h ?? '').trim().toLowerCase();
  const sameTarget = norm(host) === norm(pcHost) && Number(eff.phoneBridge) === Number(eff.pcBridge);
  return evaluate({ ...collected, sameTarget });
}

/** 人类可读摘要（只使用 report 内已脱敏字段）。 */
export function formatHuman(report) {
  const lines = [];
  lines.push(`双端互认预检：${report.ok ? '通过（无阻断项）' : '未通过（存在阻断项）'}`);
  const id = report.identity || {};
  lines.push(`  PC  ：${id.pc ? `${id.pc.selfId || '?'} · ${id.pc.role || '?'} · ${id.pc.mode || '?'}` : '交接状态不可达（已降级）'}`);
  lines.push(`  手机：${id.phone ? `${id.phone.selfId || '?'} · ${id.phone.role || '?'} · ${id.phone.mode || '?'}` : '交接状态不可达（已降级）'}`);
  if (report.summary) {
    const s = report.summary;
    lines.push(`  汇总：lanWorkers=${s.lanWorkers == null ? '?' : s.lanWorkers} / checkpoints=${s.checkpoints == null ? '?' : s.checkpoints} / policyMode=${s.freedom?.policyMode ?? '?'} / emergencyBrake=${s.freedom?.emergencyBrake == null ? '?' : s.freedom.emergencyBrake}`);
  }
  for (const p of report.probes) {
    lines.push(`  ${p.ok ? 'OK  ' : 'MISS'} ${p.label.padEnd(12, ' ')} ${p.url} ${p.ok ? `(${p.status}, ${p.ms}ms)` : `(${p.error})`}`);
  }
  if (report.checks.length) {
    lines.push('检查项：');
    for (const c of report.checks) {
      const tag = c.severity === 'error' ? 'ERROR' : c.severity === 'warn' ? 'WARN ' : 'OK   ';
      lines.push(`  [${tag}] ${c.id} ${c.message}`);
      if (c.advice) lines.push(`         → ${c.advice}`);
    }
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const out = { host: '', json: false, timeoutMs: 2500 };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--host') out.host = String(argv[++i] ?? '').trim();
    else if (a === '--json') out.json = true;
    else if (a === '--timeout') out.timeoutMs = Math.max(300, Math.min(30000, Number(argv[++i]) || 2500));
    else if (a === '-h' || a === '--help') out.help = true;
  }
  return out;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(
      '用法：node scripts/android/verify-android-live.mjs --host <LAN_IP|127.0.0.1> [--json] [--timeout <ms>]\n' +
      '只读探活：仅 GET；仅允许回环/私网地址；输出已脱敏（token 一律 ***）。\n');
    return 0;
  }
  if (!isPrivateHost(args.host)) {
    process.stderr.write(`拒绝执行：--host 必须是回环或内网 IP（收到：${args.host || '空'}\n`);
    return 2;
  }
  try {
    const report = await runVerify({ host: args.host, timeoutMs: args.timeoutMs });
    process.stdout.write((args.json ? JSON.stringify(report, null, 2) : formatHuman(report)) + '\n');
    return report.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`探活失败：${String(err?.message || err)}\n`);
    return err?.code === 'HOST_REJECTED' ? 2 : 1;
  }
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch { return false; }
})();

if (isMain) {
  main(process.argv).then((code) => process.exit(code)).catch((err) => {
    process.stderr.write(`未处理异常：${String(err?.message || err)}\n`);
    process.exit(1);
  });
}

export { DEFAULT_PORTS, TARGETS, main, parseArgs };
