import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  executeVerifyPlan,
  mapFilesToVerifyPlan,
  parseGitStatusPorcelain,
  type VerifyRunner,
  type VerifyScope,
} from './cli-verify-map.ts';
import { runTarsRestartCommand, type RestartOptions } from './cli-ops.ts';

export type CliExitCode = 0 | 1 | 2 | 3 | 4;

export interface CliEnvelope<T = unknown> {
  ok: boolean;
  cmd: string;
  exitCode: CliExitCode;
  durationMs: number;
  root: string;
  summary: string;
  data: T;
  errors: string[];
  nextHints: string[];
}

export interface PortConfig {
  bridge: number;
  console: number;
  vivian: number;
  llm8084: number;
  llm8085: number;
  llm8080: number;
  biliProxy: number;
}

export interface CliDeps {
  rootDir?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  platform?: NodeJS.Platform;
  ports?: Partial<PortConfig>;
  probeTimeoutMs?: number;
  spawnSyncImpl?: typeof spawnSync;
  /** console（3210）探测主机，缺省 127.0.0.1；仅作用于 console 相关探测。 */
  host?: string;
}

const DEFAULT_PORTS: PortConfig = {
  bridge: 3100,
  console: 3210,
  vivian: 3220,
  llm8084: 8084,
  llm8085: 8085,
  llm8080: 8080,
  biliProxy: 18787,
};

const PRESET_SRC_REL = 'qq-bridge/plugins/qq-agent-presets/qq-tool-restrict.mjs';
const PRESET_DST_REL = 'vivian/plugins/qq-agent-presets/qq-tool-restrict.mjs';
const SENSITIVE_KEY_RE = /(?:token|secret|password|cookie|authorization|apikey|api_key)/i;

const COMMAND_USAGE = [
  'tarsctl status [--json]',
  'tarsctl doctor [--json]',
  'tarsctl sync presets [--check] [--json]',
  'tarsctl verify [--changed | --scope <ui|low-power|bridge|vivian|all>] [--json]',
  'tarsctl probe <low-power|awareness|slots|metrics|bili> [--port <n>] [--json]',
  'tarsctl restart <bridge|tars|vivian|all> [--json]',
  'tarsctl verify --full [--changed|--scope ...] [--json]',
  'tarsctl ui <subcmd> [--json]    # 依赖 cli-ui.ts（W234-E），仅分支内动态 import',
  'tarsctl patch <subcmd> [--json] # 依赖 cli-patch.ts（W234-E），仅分支内动态 import',
  'tarsctl kb <check|repair|audit|search <query>|unresolved> [--slot <id>] [--json]',
  'tarsctl save <slots|search <query>|remember <content>|snapshot [label]|snapshots> [--slot <id>] [--fact-key <k>] [--include-superseded] [--locked] [--limit <n>] [--json]',
  'tarsctl mood [--json]',
  'tarsctl events [--limit <n>] [--query <q>] [--passive] [--json]',
  'tarsctl handoff [--json]',
  '--base-url <url> 覆盖 console 默认地址 127.0.0.1:3210（也可用环境变量 TARS_BASE_URL）',
];

export function resolveDefaultRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..');
}

export function sha256File(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch (err) {
    void err;
    return null;
  }
}

export function redactSensitiveFields(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(item => redactSensitiveFields(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) continue;
      out[k] = redactSensitiveFields(v, depth + 1);
    }
    return out;
  }
  return value;
}

function makeEnvelope<T>(
  cmd: string,
  startedAt: number,
  nowFn: () => number,
  root: string,
  exitCode: CliExitCode,
  summary: string,
  data: T,
  errors: string[] = [],
  nextHints: string[] = [],
): CliEnvelope<T> {
  return {
    ok: exitCode === 0,
    cmd,
    exitCode,
    durationMs: Math.max(0, nowFn() - startedAt),
    root,
    summary,
    data,
    errors,
    nextHints,
  };
}

interface HttpProbeResult {
  name: string;
  port: number;
  url: string;
  reachable: boolean;
  online: boolean;
  status: number | null;
  timedOut: boolean;
  latencyMs: number;
  error: string | null;
}

async function probeHttpEndpoint(
  name: string,
  port: number,
  urlPath: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  nowFn: () => number,
  extraHeaders?: Record<string, string>,
  host?: string,
): Promise<HttpProbeResult> {
  const probeHost = host ?? '127.0.0.1';
  const url = `http://${probeHost}:${port}${urlPath}`;
  const t0 = nowFn();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...(extraHeaders ?? {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    let online = res.ok;
    if (res.ok && urlPath === '/api/health') {
      const health = await res.json().catch(() => null) as { ok?: boolean; service?: string } | null;
      online = health?.ok === true && (name !== 'tars-connect' || !health.service || health.service === 'tars-connect-rewrite');
    } else {
      await res.body?.cancel();
    }
    return {
      name,
      port,
      url,
      reachable: true,
      online,
      status: res.status,
      timedOut: false,
      latencyMs: Math.max(0, nowFn() - t0),
      error: online ? null : res.ok ? 'invalid_health' : `HTTP ${res.status}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const timedOut =
      (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
      /timeout|aborted/i.test(msg);
    return {
      name,
      port,
      url,
      reachable: false,
      online: false,
      status: null,
      timedOut,
      latencyMs: Math.max(0, nowFn() - t0),
      error: msg.slice(0, 140),
    };
  }
}

export async function cmdStatus(deps: CliDeps = {}): Promise<CliEnvelope<Record<string, unknown>>> {
  const nowFn = deps.now ?? Date.now;
  const startedAt = nowFn();
  const root = deps.rootDir ?? resolveDefaultRoot();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.probeTimeoutMs ?? 1200;
  const ports: PortConfig = { ...DEFAULT_PORTS, ...(deps.ports ?? {}) };
  const consoleHost = deps.host ?? '127.0.0.1';

  const probes = await Promise.all([
    probeHttpEndpoint('qq-bridge', ports.bridge, '/api/health', fetchImpl, timeoutMs, nowFn),
    probeHttpEndpoint('tars-connect', ports.console, '/api/health', fetchImpl, timeoutMs, nowFn, undefined, consoleHost),
    probeHttpEndpoint('vivian-dsh', ports.vivian, '/api/vivian/awareness-state', fetchImpl, timeoutMs, nowFn, {
      host: `127.0.0.1:${ports.vivian}`,
    }),
    probeHttpEndpoint('llm-8084', ports.llm8084, '/v1/models', fetchImpl, timeoutMs, nowFn),
    probeHttpEndpoint('llm-8085', ports.llm8085, '/v1/models', fetchImpl, timeoutMs, nowFn),
    probeHttpEndpoint('llm-8080', ports.llm8080, '/v1/models', fetchImpl, timeoutMs, nowFn),
    probeHttpEndpoint('bili-proxy', ports.biliProxy, '/health', fetchImpl, timeoutMs, nowFn),
  ]);

  let lowPowerSummary: Record<string, unknown> | null = null;
  try {
    const lpRes = await fetchImpl(`http://${consoleHost}:${ports.console}/api/low-power`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (lpRes.ok) {
      const lp = (await lpRes.json()) as Record<string, unknown>;
      const rt = (lp.runtime && typeof lp.runtime === 'object' ? lp.runtime : {}) as Record<string, unknown>;
      const aw = (lp.awareness && typeof lp.awareness === 'object' ? lp.awareness : {}) as Record<string, unknown>;
      lowPowerSummary = {
        profile: rt.profile ?? (lp.config as Record<string, unknown> | undefined)?.profile ?? null,
        activeEndpointBaseURL: rt.baseURL ?? lp.activeBaseURL ?? null,
        degradedFlags: Array.isArray(aw.degradedFlags) ? aw.degradedFlags : [],
        vramMiB: rt.vramMiB ?? null,
        rssMiB: rt.rssMiB ?? null,
      };
    }
  } catch (err) {
    void err;
    lowPowerSummary = null;
  }

  const onlineCount = probes.filter(p => p.online).length;
  const anyTimeout = probes.some(p => p.timedOut);
  const exitCode: CliExitCode = onlineCount > 0 ? 0 : anyTimeout ? 3 : 1;
  const errors = probes.filter(p => !p.online).map(p => `${p.name}(:${p.port}): ${p.error ?? 'offline'}`);

  return makeEnvelope(
    'status',
    startedAt,
    nowFn,
    root,
    exitCode,
    `在线 ${onlineCount}/${probes.length} 个服务端口`,
    {
      services: probes,
      lowPower: lowPowerSummary,
    },
    errors,
    onlineCount < probes.length ? ['tarsctl doctor --json'] : [],
  );
}

export async function cmdSyncPresets(
  opts: { check?: boolean } = {},
  deps: CliDeps = {},
): Promise<CliEnvelope<Record<string, unknown>>> {
  const nowFn = deps.now ?? Date.now;
  const startedAt = nowFn();
  const root = deps.rootDir ?? resolveDefaultRoot();
  const checkOnly = opts.check === true;
  const srcPath = path.join(root, PRESET_SRC_REL);
  const dstPath = path.join(root, PRESET_DST_REL);

  const srcSha = sha256File(srcPath);
  if (!srcSha) {
    return makeEnvelope(
      'sync presets',
      startedAt,
      nowFn,
      root,
      1,
      `源文件缺失：${PRESET_SRC_REL}`,
      { source: PRESET_SRC_REL, target: PRESET_DST_REL, sourceSha256: null, targetSha256: null, inSync: false },
      [`missing_source: ${PRESET_SRC_REL}`],
      [],
    );
  }

  const dstShaBefore = sha256File(dstPath);
  const inSyncBefore = dstShaBefore === srcSha;

  if (checkOnly) {
    const exitCode: CliExitCode = inSyncBefore ? 0 : 2;
    return makeEnvelope(
      'sync presets --check',
      startedAt,
      nowFn,
      root,
      exitCode,
      inSyncBefore ? 'presets SHA256 一致' : 'presets SHA256 漂移',
      {
        source: PRESET_SRC_REL,
        target: PRESET_DST_REL,
        sourceSha256: srcSha,
        targetSha256: dstShaBefore,
        inSync: inSyncBefore,
        checkOnly: true,
      },
      inSyncBefore ? [] : ['preset_sha256_drift'],
      inSyncBefore ? [] : ['tarsctl sync presets'],
    );
  }

  try {
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    const tmpPath = `${dstPath}.tmp.${process.pid}.${nowFn()}`;
    fs.copyFileSync(srcPath, tmpPath);
    fs.renameSync(tmpPath, dstPath);
    const dstShaAfter = sha256File(dstPath);
    const verified = dstShaAfter === srcSha;
    return makeEnvelope(
      'sync presets',
      startedAt,
      nowFn,
      root,
      verified ? 0 : 1,
      verified ? 'presets 原子同步并校验 SHA256 通过' : '同步后 SHA256 回读校验失败',
      {
        source: PRESET_SRC_REL,
        target: PRESET_DST_REL,
        sourceSha256: srcSha,
        targetSha256: dstShaAfter,
        inSync: verified,
        changed: !inSyncBefore,
      },
      verified ? [] : ['post_sync_sha256_mismatch'],
      [],
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return makeEnvelope(
      'sync presets',
      startedAt,
      nowFn,
      root,
      1,
      `同步失败：${detail}`,
      { source: PRESET_SRC_REL, target: PRESET_DST_REL, sourceSha256: srcSha, targetSha256: dstShaBefore, inSync: false },
      [detail],
      [],
    );
  }
}

export async function cmdDoctor(deps: CliDeps = {}): Promise<CliEnvelope<Record<string, unknown>>> {
  const nowFn = deps.now ?? Date.now;
  const startedAt = nowFn();
  const root = deps.rootDir ?? resolveDefaultRoot();

  const [statusEnv, presetEnv] = await Promise.all([
    cmdStatus(deps),
    cmdSyncPresets({ check: true }, deps),
  ]);

  const configChecks = [
    'qq-bridge/config.json',
    'launcher-config.json',
    'vivian/home/profiles/vivian/cordis.patch.yml',
    'plugins/low-power/manifest.json',
  ].map(rel => ({ path: rel, exists: fs.existsSync(path.join(root, rel)) }));

  const missingConfigs = configChecks.filter(c => !c.exists).map(c => c.path);
  const degradedFlags = Array.isArray(
    (statusEnv.data.lowPower as Record<string, unknown> | null)?.degradedFlags,
  )
    ? ((statusEnv.data.lowPower as Record<string, unknown>).degradedFlags as string[])
    : [];

  const errors: string[] = [];
  const nextHints: string[] = [];
  if (!presetEnv.ok) {
    errors.push('preset_sha256_drift');
    nextHints.push('tarsctl sync presets');
  }
  if (missingConfigs.length > 0) {
    errors.push(`missing_configs: ${missingConfigs.join(', ')}`);
  }
  if (degradedFlags.length > 0) {
    errors.push(`degraded_flags: ${degradedFlags.join(', ')}`);
    nextHints.push('tarsctl probe low-power --json');
  }

  let exitCode: CliExitCode = 0;
  if (!presetEnv.ok) exitCode = 2;
  else if (missingConfigs.length > 0 || statusEnv.exitCode !== 0) exitCode = 1;

  return makeEnvelope(
    'doctor',
    startedAt,
    nowFn,
    root,
    exitCode,
    exitCode === 0 ? '五维只读体检全部通过' : `发现 ${errors.length} 项需关注问题`,
    {
      ports: statusEnv.data.services,
      configs: configChecks,
      presets: presetEnv.data,
      lowPower: statusEnv.data.lowPower,
      runtime: { nodeVersion: process.version, platform: deps.platform ?? process.platform },
    },
    errors,
    nextHints,
  );
}

function expandSimpleGlob(cwd: string, pattern: string): string[] {
  const normalized = pattern.replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  const dirRel = slashIdx >= 0 ? normalized.slice(0, slashIdx) : '.';
  const filePat = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const dirAbs = path.join(cwd, dirRel);
  if (!fs.existsSync(dirAbs)) return [];
  const re = new RegExp(
    '^' + filePat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
  );
  try {
    return fs
      .readdirSync(dirAbs)
      .filter(name => re.test(name))
      .sort()
      .map(name => (dirRel === '.' ? name : `${dirRel}/${name}`));
  } catch (err) {
    void err;
    return [];
  }
}

export async function cmdVerify(
  opts: { changed?: boolean; scope?: VerifyScope; dryRun?: boolean } = {},
  deps: CliDeps = {},
): Promise<CliEnvelope<Record<string, unknown>>> {
  const nowFn = deps.now ?? Date.now;
  const startedAt = nowFn();
  const root = deps.rootDir ?? resolveDefaultRoot();
  const runSpawn = deps.spawnSyncImpl ?? spawnSync;
  const platform = deps.platform ?? process.platform;

  let files: string[] = [];
  if (opts.changed || !opts.scope) {
    const git = runSpawn('git', ['status', '--short'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (git.status === 0 && typeof git.stdout === 'string') {
      files = parseGitStatusPorcelain(git.stdout);
    }
  }

  const plan = mapFilesToVerifyPlan(files, { scope: opts.scope, platform });
  if (plan.steps.length === 0) {
    return makeEnvelope(
      'verify',
      startedAt,
      nowFn,
      root,
      0,
      '未匹配到需要执行的验证步骤',
      { ...plan, results: [] },
      [],
      ['tarsctl verify --scope all --json'],
    );
  }

  const results: Array<{ id: string; label: string; ok: boolean; exitCode: number; skipped?: boolean; error?: string }> = [];
  const errors: string[] = [];

  for (const step of plan.steps) {
    const stepCwd = path.resolve(root, step.cwdRel);
    const expandedArgs = [...step.args];

    if (step.globArgs && step.globArgs.length > 0) {
      const matched: string[] = [];
      for (const pat of step.globArgs) {
        matched.push(...expandSimpleGlob(stepCwd, pat));
      }
      if (matched.length === 0) {
        results.push({ id: step.id, label: step.label, ok: true, exitCode: 0, skipped: true });
        continue;
      }
      expandedArgs.push(...matched);
    } else if (step.command === 'node' && step.args[0] === '--test') {
      const existingTests = step.args.slice(1).filter(rel => fs.existsSync(path.join(stepCwd, rel)));
      if (existingTests.length === 0) {
        results.push({ id: step.id, label: step.label, ok: true, exitCode: 0, skipped: true });
        continue;
      }
      expandedArgs.splice(1, expandedArgs.length - 1, ...existingTests);
    }

    if (opts.dryRun) {
      results.push({ id: step.id, label: step.label, ok: true, exitCode: 0, skipped: true });
      continue;
    }

    const useShell = platform === 'win32' && step.command === 'pnpm';
    const child = runSpawn(step.command, expandedArgs, {
      cwd: stepCwd,
      encoding: 'utf8',
      windowsHide: true,
      shell: useShell,
    });
    const code = typeof child.status === 'number' ? child.status : 1;
    const ok = code === 0;
    results.push({
      id: step.id,
      label: step.label,
      ok,
      exitCode: code,
      ...(ok ? {} : { error: String(child.stderr || child.stdout || 'failed').trim().slice(0, 300) }),
    });
    if (!ok) errors.push(`${step.label} exited with ${code}`);
  }

  const exitCode: CliExitCode = errors.length === 0 ? 0 : 1;
  return makeEnvelope(
    'verify',
    startedAt,
    nowFn,
    root,
    exitCode,
    errors.length === 0 ? `验证通过（${results.length} 步）` : `验证失败（${errors.length}/${results.length} 步失败）`,
    {
      scopes: plan.scopes,
      changedFiles: plan.changedFiles,
      skippedOnWin32: plan.skippedOnWin32,
      results,
    },
    errors,
    [],
  );
}

export type ProbeTarget = 'low-power' | 'awareness' | 'slots' | 'metrics' | 'bili';

export async function cmdProbe(
  target: string,
  opts: { port?: number } = {},
  deps: CliDeps = {},
): Promise<CliEnvelope<Record<string, unknown>>> {
  const nowFn = deps.now ?? Date.now;
  const startedAt = nowFn();
  const root = deps.rootDir ?? resolveDefaultRoot();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.probeTimeoutMs ?? 1500;
  const ports: PortConfig = { ...DEFAULT_PORTS, ...(deps.ports ?? {}) };
  const consoleHost = deps.host ?? '127.0.0.1';

  const validTargets: ProbeTarget[] = ['low-power', 'awareness', 'slots', 'metrics', 'bili'];
  if (!validTargets.includes(target as ProbeTarget)) {
    return makeEnvelope(
      `probe ${target || ''}`.trim(),
      startedAt,
      nowFn,
      root,
      2,
      `未知探针目标：${target || '(空)'}`,
      { allowedTargets: validTargets },
      ['invalid_probe_target'],
      ['tarsctl probe low-power --json'],
    );
  }

  const llmPort = typeof opts.port === 'number' && Number.isInteger(opts.port) && opts.port > 0 ? opts.port : ports.llm8085;
  let url = '';
  let headers: Record<string, string> = {};
  let expectText = false;

  if (target === 'low-power') {
    url = `http://${consoleHost}:${ports.console}/api/low-power`;
  } else if (target === 'awareness') {
    url = `http://127.0.0.1:${ports.vivian}/api/vivian/awareness-state`;
    headers = { host: `127.0.0.1:${ports.vivian}` };
  } else if (target === 'slots') {
    url = `http://127.0.0.1:${llmPort}/slots`;
  } else if (target === 'metrics') {
    url = `http://127.0.0.1:${llmPort}/metrics`;
    expectText = true;
  } else {
    url = `http://127.0.0.1:${ports.biliProxy}/health`;
  }

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawText = await res.text();
    if (!res.ok) {
      return makeEnvelope(
        `probe ${target}`,
        startedAt,
        nowFn,
        root,
        1,
        `探针 ${target} 返回 HTTP ${res.status}`,
        { target, url, status: res.status },
        [`http_${res.status}`],
        [],
      );
    }
    if (expectText) {
      const metricLines = rawText.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#'));
      return makeEnvelope(
        `probe ${target}`,
        startedAt,
        nowFn,
        root,
        0,
        `探针 ${target} 成功（${metricLines.length} 条指标）`,
        { target, url, status: res.status, metricLineCount: metricLines.length, sample: metricLines.slice(0, 12) },
      );
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(rawText);
    } catch (parseErr) {
      void parseErr;
      parsed = { rawPreview: rawText.slice(0, 200) };
    }
    return makeEnvelope(
      `probe ${target}`,
      startedAt,
      nowFn,
      root,
      0,
      `探针 ${target} 成功`,
      { target, url, status: res.status, payload: redactSensitiveFields(parsed) },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const timedOut =
      (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
      /timeout|aborted/i.test(msg);
    const exitCode: CliExitCode = timedOut ? 3 : 1;
    return makeEnvelope(
      `probe ${target}`,
      startedAt,
      nowFn,
      root,
      exitCode,
      timedOut ? `探针 ${target} 超时` : `探针 ${target} 失败：${msg}`,
      { target, url, timedOut },
      [msg.slice(0, 180)],
      [],
    );
  }
}

export interface TarsCliContext {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  platform?: string | NodeJS.Platform;
  verifyRunner?: VerifyRunner;
  rootDir?: string;
  wave1Handler?: (cmd: string, args: readonly string[]) => Promise<Record<string, unknown>>;
}

/**
 * W234-F：tarsctl 纯分发（不打印、不退出），供 runCli 与单测共用。
 * Wave 1 status/doctor/sync/probe 允许用 wave1Handler 注入；verify 不带 --full 仍只出计划。
 */
export async function dispatchTarsCli(
  argv: readonly string[],
  ctx: TarsCliContext = {},
): Promise<Record<string, unknown>> {
  const [rawCmd = 'status', ...rest] = argv;
  const cmd = String(rawCmd || 'status').trim().toLowerCase();
  const baseUrl = (ctx.baseUrl || 'http://127.0.0.1:3210').replace(/\/+$/, '');

  if (cmd === 'restart') {
    const opts: RestartOptions = { baseUrl, fetchImpl: ctx.fetchImpl };
    return (await runTarsRestartCommand(rest[0], opts)) as unknown as Record<string, unknown>;
  }

  if (cmd === 'verify') {
    const full = rest.includes('--full');
    const files = rest.filter(a => !a.startsWith('--'));
    const plan = mapFilesToVerifyPlan(files, {
      platform: (ctx.platform ?? process.platform) as NodeJS.Platform,
    });
    if (!full) {
      return { ok: true, rc: 0, command: 'verify:plan', plan };
    }
    const execRes = await executeVerifyPlan(plan, {
      platform: ctx.platform,
      runner: ctx.verifyRunner,
      baseDir: ctx.rootDir,
    });
    return { ...execRes, command: 'verify:full', plan };
  }

  // cli-ui.ts / cli-patch.ts 由 W234-E 落盘：只在命中分支内动态 import，缺文件不影响其余命令。
  if (cmd === 'ui' || cmd === 'patch') {
    const rel = cmd === 'ui' ? './cli-ui.ts' : './cli-patch.ts';
    let mod: Record<string, unknown>;
    try {
      mod = (await import(rel)) as unknown as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, rc: 4, command: cmd, error: `command_not_installed:${cmd}:${msg}` };
    }
    const fn = cmd === 'ui' ? mod.runTarsUiCommand : mod.runTarsPatchCommand;
    if (typeof fn !== 'function') {
      return { ok: false, rc: 4, command: cmd, error: `command_not_installed:${cmd}` };
    }
    return (await (fn as (...a: unknown[]) => Promise<Record<string, unknown>>)(rest[0], rest.slice(1), ctx));
  }

  if (cmd === 'kb') {
    const sub = String(rest[0] || 'check').trim().toLowerCase();
    const kbMod = await import('./core/knowledge-inspector.mjs');
    const rootDir = ctx.rootDir ?? resolveDefaultRoot();
    const slotIdx = rest.indexOf('--slot');
    const slotId = slotIdx >= 0 && slotIdx + 1 < rest.length ? String(rest[slotIdx + 1]).trim() : '';
    const kbOpts = slotId ? { slotId, force: true } : { force: true };
    if (sub === 'check') {
      const report = kbMod.inspectActiveSlotKnowledge(rootDir, kbOpts);
      return { ok: report.ok, rc: report.ok ? 0 : 1, command: 'kb:check', report };
    }
    if (sub === 'repair') {
      const repair = kbMod.autoRepairSlotKnowledge(rootDir, { ...kbOpts, actor: 'cli-repair' });
      const report = kbMod.inspectActiveSlotKnowledge(rootDir, kbOpts);
      return { ok: report.ok && repair.ok !== false, rc: (report.ok && repair.ok !== false) ? 0 : 1, command: 'kb:repair', repair, report };
    }
    if (sub === 'audit') {
      const items = kbMod.readRecentKnowledgeAudit(rootDir, { ...kbOpts, limit: 30 });
      return { ok: true, rc: 0, command: 'kb:audit', total: items.length, items };
    }
    if (sub === 'search') {
      const qParts: string[] = [];
      for (let i = 1; i < rest.length; i += 1) {
        if (rest[i] === '--slot') { i += 1; continue; }
        if (rest[i].startsWith('--')) continue;
        qParts.push(rest[i]);
      }
      const q = qParts.join(' ').trim();
      const result = kbMod.searchActiveSlotKnowledge(rootDir, { ...kbOpts, query: q, limit: 20 });
      return { ok: true, rc: 0, command: 'kb:search', ...result };
    }
    if (sub === 'unresolved') {
      const snap = kbMod.loadSlotKnowledgeSnapshot(rootDir, kbOpts);
      const openItems = (snap.unresolved?.items || []).filter((it: { status?: string }) => it && it.status === 'open');
      return { ok: true, rc: 0, command: 'kb:unresolved', slotId: snap.slotId, total: openItems.length, items: openItems };
    }
    return { ok: false, rc: 2, command: `kb:${sub}`, error: `unknown_kb_subcommand:${sub}` };
  }

  if (cmd === 'save') {
    const sub = String(rest[0] || 'slots').trim().toLowerCase();
    const rootDir = ctx.rootDir ?? resolveDefaultRoot();
    const savesDir = path.join(rootDir, 'user-data', 'saves');
    const activeFile = path.join(rootDir, 'runtime', 'active-save.json');
    const readActive = (): string => {
      try {
        if (fs.existsSync(activeFile)) {
          const parsed = JSON.parse(fs.readFileSync(activeFile, 'utf8')) as { slotId?: string };
          if (parsed && typeof parsed.slotId === 'string' && parsed.slotId.trim()) return parsed.slotId.trim();
        }
      } catch (err) {
        void err;
      }
      return 'default';
    };
    const slotIdx = rest.indexOf('--slot');
    const slotId = slotIdx >= 0 && slotIdx + 1 < rest.length ? String(rest[slotIdx + 1]).trim() : readActive();
    const fkIdx = rest.indexOf('--fact-key');
    const factKey = fkIdx >= 0 && fkIdx + 1 < rest.length ? String(rest[fkIdx + 1]).trim() : undefined;
    const limIdx = rest.indexOf('--limit');
    const limitVal = limIdx >= 0 && limIdx + 1 < rest.length ? Math.max(1, Number(rest[limIdx + 1]) || 8) : 8;
    const includeSuperseded = rest.includes('--include-superseded');
    const locked = rest.includes('--locked');
    const collectTextArgs = (): string => {
      const parts: string[] = [];
      for (let i = 1; i < rest.length; i += 1) {
        if (rest[i] === '--slot' || rest[i] === '--fact-key' || rest[i] === '--limit' || rest[i] === '--label') {
          i += 1;
          continue;
        }
        if (rest[i].startsWith('--')) continue;
        parts.push(rest[i]);
      }
      return parts.join(' ').trim();
    };
    const { TarsSaveBus } = await import('./memory/tars-save.ts');
    const { TarsMemoryEngine } = await import('./memory/tars-memory-engine.ts');
    fs.mkdirSync(savesDir, { recursive: true });
    const bus = new TarsSaveBus(savesDir);
    const engine = new TarsMemoryEngine(bus);
    const existing = bus.listSlots();
    if (existing.length === 0) {
      bus.createSlot({ slotId: 'default', agentName: 'TARS' });
    }
    const ensureSlotExists = (target: string): void => {
      if (!bus.listSlots().some((s) => s.slotId === target)) {
        bus.createSlot({ slotId: target, agentName: target });
      }
    };
    const ownerCaller = { channel: 'console', roomType: 'owner_console', isOwner: true };

    if (sub === 'slots') {
      return { ok: true, rc: 0, command: 'save:slots', activeSlotId: readActive(), slots: bus.listSlots() };
    }
    if (sub === 'search') {
      ensureSlotExists(slotId);
      const query = collectTextArgs();
      const result = await engine.search(slotId, {
        query,
        topK: limitVal,
        includeSuperseded,
        caller: ownerCaller,
      });
      return { ok: true, rc: 0, command: 'save:search', slotId, ...result };
    }
    if (sub === 'remember') {
      ensureSlotExists(slotId);
      const content = collectTextArgs();
      if (!content) return { ok: false, rc: 2, command: 'save:remember', error: 'empty_content' };
      const entry = await engine.remember(slotId, {
        scope: 'public',
        content,
        factKey,
        locked,
        source: 'tarsctl',
        caller: ownerCaller,
      });
      return { ok: true, rc: 0, command: 'save:remember', slotId, entry };
    }
    if (sub === 'snapshots') {
      ensureSlotExists(slotId);
      return { ok: true, rc: 0, command: 'save:snapshots', slotId, snapshots: bus.listSnapshots(slotId) };
    }
    if (sub === 'snapshot') {
      ensureSlotExists(slotId);
      const lblIdx = rest.indexOf('--label');
      const label = (lblIdx >= 0 && lblIdx + 1 < rest.length ? String(rest[lblIdx + 1]).trim() : '') || collectTextArgs() || 'cli-snapshot';
      const snapshot = bus.createSnapshot(slotId, label);
      return { ok: true, rc: 0, command: 'save:snapshot', slotId, snapshot };
    }
    return { ok: false, rc: 2, command: `save:${sub}`, error: `unknown_save_subcommand:${sub}` };
  }

  if (cmd === 'mood') {
    const f = ctx.fetchImpl ?? fetch;
    try {
      const res = await f(`${baseUrl}/api/mood`, { signal: AbortSignal.timeout(5000) });
      const data = await res.json();
      return { ok: res.ok, rc: res.ok ? 0 : 1, command: 'mood', data };
    } catch (err) {
      return { ok: false, rc: 1, command: 'mood', error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (cmd === 'events') {
    const f = ctx.fetchImpl ?? fetch;
    const passive = rest.includes('--passive');
    const limIdx = rest.indexOf('--limit');
    const limitVal = limIdx >= 0 && limIdx + 1 < rest.length ? Math.max(1, Number(rest[limIdx + 1]) || 30) : 30;
    const qIdx = rest.indexOf('--query');
    const q = qIdx >= 0 && qIdx + 1 < rest.length ? String(rest[qIdx + 1]).trim().toLowerCase() : '';
    const ep = passive ? '/api/see/timeline' : '/api/timeline';
    try {
      const res = await f(`${baseUrl}${ep}`, { signal: AbortSignal.timeout(5000) });
      const data = (await res.json()) as { items?: unknown[] };
      let items = Array.isArray(data?.items) ? data.items : [];
      if (q) {
        items = items.filter((it) => JSON.stringify(it).toLowerCase().includes(q));
      }
      items = items.slice(0, limitVal);
      return { ok: res.ok, rc: res.ok ? 0 : 1, command: 'events', source: ep, total: items.length, items };
    } catch (err) {
      return { ok: false, rc: 1, command: 'events', source: ep, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (cmd === 'handoff') {
    const f = ctx.fetchImpl ?? fetch;
    const safeGet = async (ep: string): Promise<{ ok: boolean; data: unknown }> => {
      try {
        const res = await f(`${baseUrl}${ep}`, { signal: AbortSignal.timeout(5000) });
        return { ok: res.ok, data: await res.json() };
      } catch (err) {
        return { ok: false, data: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    };
    const [handoff, guardian] = await Promise.all([safeGet('/api/handoff'), safeGet('/api/watchdog/health')]);
    const ok = handoff.ok || guardian.ok;
    return { ok, rc: ok ? 0 : 1, command: 'handoff', handoff: handoff.data, guardian: guardian.data };
  }

  if (cmd === 'status' || cmd === 'doctor' || cmd === 'sync' || cmd === 'probe') {
    if (typeof ctx.wave1Handler === 'function') {
      return ctx.wave1Handler(cmd, rest);
    }
    const deps: CliDeps = { rootDir: ctx.rootDir, fetchImpl: ctx.fetchImpl, platform: ctx.platform as NodeJS.Platform | undefined };
    const env = cmd === 'status'
      ? await cmdStatus(deps)
      : cmd === 'doctor'
        ? await cmdDoctor(deps)
        : cmd === 'sync'
          ? await cmdSyncPresets({ check: rest.includes('--check') }, deps)
          : await cmdProbe(String(rest[0] || ''), {}, deps);
    return { ok: env.ok, rc: env.exitCode, command: env.cmd, envelope: env };
  }

  return { ok: false, rc: 2, error: `unknown_tarsctl_command:${cmd}` };
}

export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<CliEnvelope<unknown>> {
  const nowFn = deps.now ?? Date.now;
  const startedAt = nowFn();
  const root = deps.rootDir ?? resolveDefaultRoot();

  const positional: string[] = [];
  let check = false;
  let changed = false;
  let dryRun = false;
  let full = false;
  let scope: VerifyScope | undefined;
  let port: number | undefined;
  let wantHelp = false;
  let baseUrlRaw: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') continue;
    if (arg === '--check') { check = true; continue; }
    if (arg === '--changed') { changed = true; continue; }
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--full') { full = true; continue; }
    if (arg === '--help' || arg === '-h') { wantHelp = true; continue; }
    if (arg === '--scope' && i + 1 < argv.length) {
      scope = argv[++i] as VerifyScope;
      continue;
    }
    if (arg === '--port' && i + 1 < argv.length) {
      port = Number(argv[++i]);
      continue;
    }
    if (arg === '--slot' && i + 1 < argv.length) {
      positional.push('--slot', argv[++i]);
      continue;
    }
    if ((arg === '--fact-key' || arg === '--limit' || arg === '--query' || arg === '--label') && i + 1 < argv.length) {
      positional.push(arg, argv[++i]);
      continue;
    }
    if (arg === '--include-superseded' || arg === '--locked' || arg === '--passive') {
      positional.push(arg);
      continue;
    }
    if (arg === '--base-url' && i + 1 < argv.length) {
      baseUrlRaw = argv[++i];
      continue;
    }
    positional.push(arg);
  }

  // 环境变量在函数体内读取，避免 import { runCli } 的测试被宿主环境变量污染。
  // 优先级：显式 --base-url > TARS_BASE_URL > deps.host / deps.ports.console（测试注入点）> 默认。
  const envBaseUrl = process.env.TARS_BASE_URL;
  const rawBaseUrl = baseUrlRaw ?? envBaseUrl;

  let mergedDeps: CliDeps = deps;
  if (rawBaseUrl) {
    let parsed: URL | null = null;
    let parseFailed = false;
    try {
      parsed = new URL(rawBaseUrl);
    } catch {
      parseFailed = true;
    }
    const protocolOk = parsed !== null && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
    const hostOk = parsed !== null && parsed.hostname.length > 0;
    if (parseFailed || !protocolOk || !hostOk) {
      return makeEnvelope(
        'cli',
        startedAt,
        nowFn,
        root,
        2,
        `非法 --base-url：${rawBaseUrl}`,
        { commands: COMMAND_USAGE },
        [`invalid_base_url: ${rawBaseUrl}`],
        [],
      );
    }
    const baseUrl = parsed;
    const consolePort = Number(baseUrl.port || (baseUrl.protocol === 'https:' ? 443 : 80));
    mergedDeps = {
      ...deps,
      host: baseUrl.hostname,
      ports: { ...(deps.ports ?? {}), console: consolePort },
    };
  }

  const cmd = positional[0] ?? '';

  if (wantHelp || cmd === 'help') {
    return makeEnvelope(
      'help',
      startedAt,
      nowFn,
      root,
      0,
      '用法：tarsctl <status|doctor|sync presets|verify|probe|restart|ui|patch|kb|save|mood|events|handoff> [--json]',
      { commands: COMMAND_USAGE },
      [],
      ['tarsctl status --json', 'tarsctl doctor --json'],
    );
  }

  // W234-F：Wave 2 命令统一走 dispatchTarsCli，再包成 Wave 1 信封（不改既有命令行为）。
  if (cmd === 'restart' || cmd === 'ui' || cmd === 'patch' || cmd === 'kb' || cmd === 'save' || cmd === 'mood' || cmd === 'events' || cmd === 'handoff' || (cmd === 'verify' && full)) {
    const consoleBase = `http://${mergedDeps.host ?? '127.0.0.1'}:${mergedDeps.ports?.console ?? 3210}`;
    const raw = await dispatchTarsCli([cmd, ...positional.slice(1)], {
      baseUrl: consoleBase,
      fetchImpl: mergedDeps.fetchImpl,
      platform: mergedDeps.platform,
      rootDir: mergedDeps.rootDir,
    });
    const rcRaw = typeof raw.rc === 'number' ? raw.rc : (raw.ok ? 0 : 1);
    const exitCode: CliExitCode = rcRaw === 0 || rcRaw === 1 || rcRaw === 2 || rcRaw === 3 || rcRaw === 4 ? rcRaw : 1;
    return makeEnvelope(
      `tarsctl ${cmd}`,
      startedAt,
      nowFn,
      root,
      exitCode,
      exitCode === 0 ? `命令 ${cmd} 成功` : `命令 ${cmd} 失败（rc=${exitCode}）`,
      raw,
      exitCode === 0 ? [] : [String(raw.error || `${cmd}_failed`)],
      [],
    );
  }

  if (cmd === 'status') return cmdStatus(mergedDeps);
  if (cmd === 'doctor') return cmdDoctor(mergedDeps);
  if (cmd === 'sync' && positional[1] === 'presets') return cmdSyncPresets({ check }, mergedDeps);
  if (cmd === 'verify') {
    const validScopes: VerifyScope[] = ['ui', 'low-power', 'bridge', 'vivian', 'all'];
    if (scope && !validScopes.includes(scope)) {
      return makeEnvelope(
        'verify',
        startedAt,
        nowFn,
        root,
        2,
        `非法 scope：${scope}`,
        { allowedScopes: validScopes },
        ['invalid_scope'],
        ['tarsctl verify --changed --json'],
      );
    }
    return cmdVerify({ changed, scope, dryRun }, mergedDeps);
  }
  if (cmd === 'probe') return cmdProbe(positional[1] ?? '', { port }, mergedDeps);

  return makeEnvelope(
    cmd || 'help',
    startedAt,
    nowFn,
    root,
    2,
    '用法：tarsctl <status|doctor|sync presets|verify|probe|restart|ui|patch|kb> [--json]',
    {
      commands: COMMAND_USAGE,
    },
    cmd ? [`unknown_command: ${cmd}`] : ['missing_command'],
    ['tarsctl status --json', 'tarsctl doctor --json'],
  );
}

const isMain =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = process.argv.slice(2);
  const jsonMode = args.includes('--json');
  runCli(args)
    .then(envelope => {
      if (jsonMode) {
        process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
      } else {
        const prefix = envelope.ok ? '[OK]' : `[ERR:${envelope.exitCode}]`;
        process.stdout.write(`${prefix} ${envelope.cmd} (${envelope.durationMs}ms) — ${envelope.summary}\n`);
        for (const err of envelope.errors) {
          process.stderr.write(`  - ${err}\n`);
        }
        for (const hint of envelope.nextHints) {
          process.stderr.write(`  next: ${hint}\n`);
        }
      }
      process.exitCode = envelope.exitCode;
    })
    .catch(err => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[tarsctl] fatal: ${msg}\n`);
      process.exitCode = 1;
    });
}
