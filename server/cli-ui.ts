// TARS-CONNECT/server/cli-ui.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';
import { runTarsPatchCommand } from './cli-patch.ts';
import type { PatchEnvelope } from './cli-patch.ts';

export interface TarsUiContext {
  repoRoot?: string;
  fetchImpl?: typeof fetch;
  wsFactory?: (url: string) => WebSocket;
  execFileImpl?: typeof execFile;
}

const FRONTEND_DIR_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)ui\//i,
  /(?:^|\/)plugins\/[^/]+\/ui\.js$/i,
];

const TARS_UI_GATE_TESTS: ReadonlyArray<{ id: string; rel: string }> = [
  { id: 'w214-plugins-hygiene', rel: 'server/test-w214-plugins-hygiene.mjs' },
  { id: 'w38-color-audit', rel: 'server/test-w38-color-audit.mjs' },
  { id: 'low-power-plugin', rel: 'server/test-low-power-plugin.mjs' },
  { id: 'w231-lowpower-panel', rel: 'server/test-w231-lowpower-panel.mjs' },
  { id: 'w232-panel-wiring', rel: 'server/test-w232-panel-wiring.mjs' },
];

const FORBIDDEN_EVAL = new Set(['eval', 'tarsctl.ui.eval', 'exec-js', 'inject']);

function normSlash(p: string): string {
  return String(p ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function getArg(args: readonly string[], flag: string, fallback = ''): string {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : fallback;
}

function isAllowedOutDir(outDir: string, repoRoot: string): boolean {
  const abs = normSlash(path.resolve(outDir)).toLowerCase();
  const tmp = normSlash(path.resolve(os.tmpdir())).toLowerCase();
  const repo = normSlash(path.resolve(repoRoot)).toLowerCase();
  if (abs === tmp || abs.startsWith(`${tmp}/`)) return true;
  return abs.startsWith(`${repo}/_agent-tmp`);
}

function runTestScript(absPath: string, cwd: string, execFileImpl: typeof execFile): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const opts: ExecFileOptions = { cwd, shell: false, windowsHide: true, timeout: 30000 };
    execFileImpl(process.execPath, ['--test', absPath], opts, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        output: String(err ? (stderr || err.message) : stdout).trim().slice(-300),
      });
    });
  });
}

async function inspectViaCdp(
  targetUrl: string,
  outDir: string,
  cdpPort: number,
  fetchImpl: typeof fetch,
  wsFactory?: (url: string) => WebSocket,
): Promise<{
  ok: boolean;
  exitCode: number;
  httpStatus: number | null;
  consoleErrors: string[];
  pageErrors: string[];
  screenshotPath: string;
  error?: string;
}> {
  let httpStatus: number | null = null;
  try {
    const res = await fetchImpl(targetUrl, { method: 'GET' });
    httpStatus = Number(res?.status ?? 0) || null;
  } catch (err) {
    return {
      ok: false,
      exitCode: 3,
      httpStatus: null,
      consoleErrors: [],
      pageErrors: [],
      screenshotPath: '',
      error: String(err instanceof Error ? err.message : err),
    };
  }

  const listRes = await fetchImpl(`http://127.0.0.1:${cdpPort}/json/list`, { method: 'GET' });
  if (!listRes || !listRes.ok) {
    return {
      ok: false,
      exitCode: 3,
      httpStatus,
      consoleErrors: [],
      pageErrors: [],
      screenshotPath: '',
      error: `cdp_list_http_${listRes?.status ?? 'err'}`,
    };
  }
  const tabs = (await listRes.json()) as Array<{ url?: string; webSocketDebuggerUrl?: string }>;
  const tab = (Array.isArray(tabs) ? tabs : []).find((t) => String(t.url || '').startsWith(targetUrl))
    || (Array.isArray(tabs) ? tabs : []).find((t) => Boolean(t.webSocketDebuggerUrl));
  const wsUrl = String(tab?.webSocketDebuggerUrl || '');
  if (!wsUrl) {
    return {
      ok: false,
      exitCode: 3,
      httpStatus,
      consoleErrors: [],
      pageErrors: [],
      screenshotPath: '',
      error: 'cdp_target_not_found',
    };
  }

  const ws = wsFactory ? wsFactory(wsUrl) : new WebSocket(wsUrl);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  return new Promise((resolve) => {
    let seq = 1;
    const pending = new Map<number, (result: Record<string, unknown>) => void>();

    const sendCmd = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
      new Promise((res) => {
        const id = seq++;
        pending.set(id, res);
        ws.send(JSON.stringify({ id, method, params }));
      });

    ws.addEventListener('message', (ev: MessageEvent) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };
      try {
        msg = JSON.parse(String(ev.data ?? ''));
      } catch (_err) {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const fn = pending.get(msg.id);
        pending.delete(msg.id);
        if (fn) fn(msg.result || {});
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        consoleErrors.push('console.error');
      } else if (msg.method === 'Runtime.exceptionThrown') {
        pageErrors.push('pageerror');
      }
    });

    ws.addEventListener('open', async () => {
      try {
        await sendCmd('Page.enable');
        await sendCmd('Runtime.enable');
        const shot = await sendCmd('Page.captureScreenshot', { format: 'png' });
        fs.mkdirSync(path.resolve(outDir), { recursive: true });
        const screenshotPath = path.join(path.resolve(outDir), `tars-ui-${Date.now()}.png`);
        fs.writeFileSync(screenshotPath, Buffer.from(String(shot.data || ''), 'base64'));
        ws.close();
        const hasErr = consoleErrors.length > 0 || pageErrors.length > 0;
        resolve({
          ok: !hasErr,
          exitCode: hasErr ? 1 : 0,
          httpStatus,
          consoleErrors,
          pageErrors,
          screenshotPath,
        });
      } catch (err) {
        ws.close();
        resolve({
          ok: false,
          exitCode: 3,
          httpStatus,
          consoleErrors,
          pageErrors,
          screenshotPath: '',
          error: String(err instanceof Error ? err.message : err),
        });
      }
    });
  });
}

export async function runTarsUiCommand(
  subcmd = 'help',
  args: readonly string[] = [],
  ctx: TarsUiContext = {},
): Promise<PatchEnvelope> {
  const startedAt = Date.now();
  const sub = String(subcmd || 'help').trim().toLowerCase();
  const repoRoot = path.resolve(ctx.repoRoot || process.cwd());
  const fetchImpl = ctx.fetchImpl || fetch;
  const execFileImpl = ctx.execFileImpl || execFile;

  const makeRes = (
    ok: boolean,
    exitCode: number,
    summary: string,
    data: Record<string, unknown> | null,
    errors: string[] = [],
  ): PatchEnvelope => ({
    schema: 'tarsctl-v1',
    ok,
    cmd: `tarsctl ui ${sub}`,
    exitCode,
    summary,
    data,
    errors,
    durationMs: Math.max(0, Date.now() - startedAt),
  });

  if (FORBIDDEN_EVAL.has(sub)) {
    return makeRes(false, 2, '安全红线：禁止任意 JS 注入', null, ['eval_permanently_denied']);
  }

  if (sub === 'help' || sub === '--help') {
    return makeRes(true, 0, 'tarsctl ui <inspect|patch|verify>', null);
  }

  if (sub === 'inspect') {
    const targetUrl = getArg(args, '--url', 'http://127.0.0.1:3210/');
    const outDir = getArg(args, '--out-dir', os.tmpdir());
    const cdpPort = Number(getArg(args, '--cdp-port', '9222')) || 9222;
    if (!isAllowedOutDir(outDir, repoRoot)) {
      return makeRes(false, 2, 'outDir 越界，仅允许 _agent-tmp/ 或系统临时目录', { outDir }, ['out_dir_not_allowed']);
    }
    const r = await inspectViaCdp(targetUrl, outDir, cdpPort, fetchImpl, ctx.wsFactory);
    return makeRes(
      r.ok,
      r.exitCode,
      r.ok ? 'TARS UI 巡检通过' : `TARS UI 巡检异常 (${r.error || 'console/page errors'})`,
      r as unknown as Record<string, unknown>,
      r.ok ? [] : [r.error || 'ui_errors_detected'],
    );
  }

  if (sub === 'patch') {
    const specFile = getArg(args, '--file', '');
    if (specFile && fs.existsSync(specFile)) {
      try {
        const spec = JSON.parse(fs.readFileSync(specFile, 'utf8').replace(/^\uFEFF/, '')) as { edits?: Array<{ file?: string }> };
        for (const edit of spec.edits || []) {
          const target = normSlash(String(edit.file || ''));
          if (!FRONTEND_DIR_PATTERNS.some((re) => re.test(target))) {
            return makeRes(false, 2, `tarsctl ui patch 仅允许修改前端目录: ${target}`, { file: target }, ['outside_frontend_dirs']);
          }
        }
      } catch (err) {
        return makeRes(false, 2, '补丁文件解析失败', null, [String(err instanceof Error ? err.message : err)]);
      }
    }
    return runTarsPatchCommand('apply', args, { repoRoot, execFileImpl });
  }

  if (sub === 'verify') {
    const checks: Array<{ id: string; file: string; ok: boolean; output: string }> = [];
    for (const gate of TARS_UI_GATE_TESTS) {
      const abs = path.resolve(repoRoot, gate.rel);
      if (!fs.existsSync(abs)) continue;
      const r = await runTestScript(abs, repoRoot, execFileImpl);
      checks.push({ id: gate.id, file: gate.rel, ok: r.ok, output: r.output });
    }
    const failed = checks.filter((c) => !c.ok).length;
    return makeRes(
      failed === 0,
      failed === 0 ? 0 : 2,
      `TARS 前端门禁：${checks.length - failed}/${checks.length} 通过`,
      { total: checks.length, passed: checks.length - failed, failed, checks },
      checks.filter((c) => !c.ok).map((c) => `${c.id}: failed`),
    );
  }

  return makeRes(false, 4, `未知 ui 子命令: ${sub}`, null, ['unknown_subcommand']);
}
