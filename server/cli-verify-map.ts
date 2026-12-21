export type VerifyScope = 'ui' | 'low-power' | 'bridge' | 'vivian' | 'all';

export interface VerifyCommandStep {
  id: string;
  /** W234-F：'misc' 用于未命中已知 scope 的通用验收步骤（server/ 与 .sh 脚本）。 */
  scope: Exclude<VerifyScope, 'all'> | 'misc';
  label: string;
  cwdRel: string;
  command: string;
  args: string[];
  globArgs?: string[];
}

export interface VerifyPlan {
  scopes: Array<Exclude<VerifyScope, 'all'>>;
  changedFiles: string[];
  steps: VerifyCommandStep[];
  skippedOnWin32: string[];
}

export interface MapVerifyPlanOptions {
  scope?: VerifyScope;
  platform?: NodeJS.Platform;
}

export const WIN32_SAFE_VIVIAN_PREFIXES = [
  'w133',
  'w137',
  'w139',
  'w144',
  'w161',
  'w162',
  'w168',
  'w169',
  'w230',
  'w231',
] as const;

export const WIN32_SKIPPED_VIVIAN_SUITES = [
  'service-script',
  'environment',
] as const;

export const LOW_POWER_TESTS = [
  'server/test-w231-lowpower-panel.mjs',
  'server/test-w232-panel-wiring.mjs',
  'server/test-w233-directives-panel.mjs',
  'server/test-low-power-plugin.mjs',
  'server/test-w214-plugins-hygiene.mjs',
] as const;

export const UI_TESTS = [
  'server/test-w214-plugins-hygiene.mjs',
  'server/test-w38-color-audit.mjs',
] as const;

export const BRIDGE_TEST_GLOBS = [
  'test/test-w233-*.mjs',
  'test/test-w231-*.mjs',
] as const;

/** 解析 `git status --short` 输出为规范化相对路径列表（正斜杠）。 */
export function parseGitStatusPorcelain(stdout: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    let body = rawLine.slice(3).trim();
    if (body.includes(' -> ')) {
      body = body.split(' -> ').pop()?.trim() ?? body;
    }
    if (body.startsWith('"') && body.endsWith('"')) {
      body = body.slice(1, -1);
    }
    const normalized = body.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function normalizeRelPath(filePath: string): string {
  return String(filePath ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function isJsSyntaxCheckable(relPath: string): boolean {
  return /\.(?:m?js|cjs)$/i.test(relPath);
}

/**
 * 纯函数：把变更文件清单或显式 scope 映射为定向验证计划。
 * Windows 下对 vivian 自动收敛至安全 Vitest 前缀并记录 skippedOnWin32。
 */
export function mapFilesToVerifyPlan(
  files: readonly string[],
  opts?: MapVerifyPlanOptions,
): VerifyPlan {
  const platform = opts?.platform ?? process.platform;
  const changedFiles = [...new Set(files.map(normalizeRelPath).filter(Boolean))];
  const scopeSet = new Set<Exclude<VerifyScope, 'all'>>();

  if (opts?.scope) {
    if (opts.scope === 'all') {
      scopeSet.add('low-power');
      scopeSet.add('ui');
      scopeSet.add('bridge');
      scopeSet.add('vivian');
    } else {
      scopeSet.add(opts.scope);
    }
  } else {
    for (const file of changedFiles) {
      if (
        file.startsWith('plugins/low-power/') ||
        file === 'server/data/local/low-power.ts' ||
        file === 'server/data/local/standalone-llm.ts'
      ) {
        scopeSet.add('low-power');
      } else if (file.startsWith('ui/') || file.startsWith('plugins/')) {
        scopeSet.add('ui');
      } else if (file.startsWith('qq-bridge/')) {
        scopeSet.add('bridge');
      } else if (file.startsWith('vivian/plugins/dsh-superagent-vivian/')) {
        scopeSet.add('vivian');
      }
    }
  }

  const steps: VerifyCommandStep[] = [];
  const stepIds = new Set<string>();
  const addStep = (step: VerifyCommandStep): void => {
    if (stepIds.has(step.id)) return;
    stepIds.add(step.id);
    steps.push(step);
  };

  if (scopeSet.has('low-power')) {
    const lpJsFiles = changedFiles.filter(
      f => f.startsWith('plugins/low-power/') && isJsSyntaxCheckable(f),
    );
    for (const f of lpJsFiles) {
      addStep({
        id: `check:${f}`,
        scope: 'low-power',
        label: `node --check ${f}`,
        cwdRel: '.',
        command: 'node',
        args: ['--check', f],
      });
    }
    addStep({
      id: 'test:low-power',
      scope: 'low-power',
      label: 'low-power panel & plugin tests',
      cwdRel: '.',
      command: 'node',
      args: ['--test', ...LOW_POWER_TESTS],
    });
  }

  if (scopeSet.has('ui')) {
    const uiJsFiles = changedFiles.filter(
      f => (f.startsWith('ui/') || (f.startsWith('plugins/') && !f.startsWith('plugins/low-power/'))) && isJsSyntaxCheckable(f),
    );
    for (const f of uiJsFiles) {
      addStep({
        id: `check:${f}`,
        scope: 'ui',
        label: `node --check ${f}`,
        cwdRel: '.',
        command: 'node',
        args: ['--check', f],
      });
    }
    addStep({
      id: 'test:ui',
      scope: 'ui',
      label: 'UI hygiene & color audit tests',
      cwdRel: '.',
      command: 'node',
      args: ['--test', ...UI_TESTS],
    });
  }

  if (scopeSet.has('bridge')) {
    const bridgeJsFiles = changedFiles.filter(
      f => f.startsWith('qq-bridge/') && isJsSyntaxCheckable(f),
    );
    for (const f of bridgeJsFiles) {
      const relInBridge = f.slice('qq-bridge/'.length);
      addStep({
        id: `check:${f}`,
        scope: 'bridge',
        label: `node --check ${f}`,
        cwdRel: 'qq-bridge',
        command: 'node',
        args: ['--check', relInBridge],
      });
    }
    addStep({
      id: 'test:bridge',
      scope: 'bridge',
      label: 'qq-bridge W231/W233 tests',
      cwdRel: 'qq-bridge',
      command: 'node',
      args: ['--test'],
      globArgs: [...BRIDGE_TEST_GLOBS],
    });
  }

  const skippedOnWin32: string[] = [];
  if (scopeSet.has('vivian')) {
    const vivianCwd = 'vivian/plugins/dsh-superagent-vivian';
    addStep({
      id: 'vivian:typecheck',
      scope: 'vivian',
      label: 'vivian pnpm typecheck',
      cwdRel: vivianCwd,
      command: 'pnpm',
      args: ['typecheck'],
    });
    addStep({
      id: 'vivian:build',
      scope: 'vivian',
      label: 'vivian pnpm build',
      cwdRel: vivianCwd,
      command: 'pnpm',
      args: ['build'],
    });
    if (platform === 'win32') {
      skippedOnWin32.push(...WIN32_SKIPPED_VIVIAN_SUITES);
      addStep({
        id: 'vivian:vitest-win32',
        scope: 'vivian',
        label: 'vivian safe-prefix vitest (win32)',
        cwdRel: vivianCwd,
        command: 'pnpm',
        args: ['vitest', 'run'],
        globArgs: WIN32_SAFE_VIVIAN_PREFIXES.map(prefix => `tests/${prefix}*.spec.ts`),
      });
    } else {
      addStep({
        id: 'vivian:vitest-all',
        scope: 'vivian',
        label: 'vivian vitest run',
        cwdRel: vivianCwd,
        command: 'pnpm',
        args: ['vitest', 'run'],
      });
    }
  }

  // W234-F：未命中任何已知 scope（例如只改了 server/ 或 .sh 脚本）时，给出通用定向验收步骤，
  // 保证 tarsctl verify --full 仍有可执行计划，而不是空跑。
  if (scopeSet.size === 0) {
    for (const f of changedFiles) {
      if (f.startsWith('server/')) {
        addStep({
          id: 'tars-server-tests',
          scope: 'misc',
          label: 'tars server tarsctl tests',
          cwdRel: '.',
          command: 'node',
          args: ['--test', 'server/test-tarsctl-ops-and-verify.mjs'],
        });
      }
      if (/\.sh$/i.test(f)) {
        addStep({
          id: `sh:${f}`,
          scope: 'misc',
          label: `bash ${f}`,
          cwdRel: '.',
          command: 'bash',
          args: [f],
        });
      }
    }
  }

  return {
    scopes: [...scopeSet],
    changedFiles,
    steps,
    skippedOnWin32,
  };
}

export interface VerifyStepRunResult {
  id: string;
  command: string;
  status: 'passed' | 'failed' | 'skipped';
  reason?: string;
  elapsedMs: number;
  outputTail?: string;
}

export interface VerifyExecutionResult {
  ok: boolean;
  rc: number;
  platform: string;
  passed: number;
  failed: number;
  skipped: number;
  results: VerifyStepRunResult[];
}

export type VerifyRunner = (
  command: string,
  args: readonly string[],
  cwd?: string,
) => Promise<{ code: number; stdout: string; stderr: string }>;

function isShellScriptStep(step: VerifyCommandStep): boolean {
  if (step.command === 'bash' || step.command === 'sh') return true;
  if (/\.sh$/i.test(step.command)) return true;
  return step.args.some(a => String(a).toLowerCase().endsWith('.sh'));
}

async function defaultVerifyRunner(
  command: string,
  args: readonly string[],
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  try {
    const out = await run(command, [...args], { cwd, timeout: 300_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return { code: 0, stdout: String(out.stdout || ''), stderr: String(out.stderr || '') };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout || ''),
      stderr: String(e.stderr || e.message || ''),
    };
  }
}

/**
 * W234-F：真实串跑验收计划。win32 下 .sh 用例不执行，直接标记 skipped/win32_shell_script_filtered。
 */
export async function executeVerifyPlan(
  plan: VerifyPlan,
  opts: { platform?: string; runner?: VerifyRunner; baseDir?: string } = {},
): Promise<VerifyExecutionResult> {
  const platform = opts.platform || process.platform;
  const runner = opts.runner || defaultVerifyRunner;
  const baseDir = opts.baseDir || process.cwd();
  const results: VerifyStepRunResult[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const step of plan.steps) {
    const display = `${step.command} ${step.args.join(' ')}`.trim();
    if (platform === 'win32' && isShellScriptStep(step)) {
      skipped += 1;
      results.push({
        id: step.id,
        command: display,
        status: 'skipped',
        reason: 'win32_shell_script_filtered',
        elapsedMs: 0,
      });
      continue;
    }

    const cwd = step.cwdRel && step.cwdRel !== '.'
      ? (await import('node:path')).resolve(baseDir, step.cwdRel)
      : baseDir;
    const started = Date.now();
    let run: { code: number; stdout: string; stderr: string };
    try {
      run = await runner(step.command, step.args, cwd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      run = { code: 1, stdout: '', stderr: msg };
    }
    const elapsedMs = Date.now() - started;
    if (run.code === 0) {
      passed += 1;
      results.push({ id: step.id, command: display, status: 'passed', elapsedMs, outputTail: run.stdout.slice(-300) });
    } else {
      failed += 1;
      results.push({
        id: step.id,
        command: display,
        status: 'failed',
        reason: `exit_${run.code}`,
        elapsedMs,
        outputTail: (run.stderr || run.stdout).slice(-300),
      });
    }
  }

  return {
    ok: failed === 0,
    rc: failed === 0 ? 0 : 1,
    platform,
    passed,
    failed,
    skipped,
    results,
  };
}
