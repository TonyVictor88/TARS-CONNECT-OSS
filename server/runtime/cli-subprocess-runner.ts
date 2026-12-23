// SPDX-License-Identifier: MIT
// Sandboxed headless CLI subprocess runner for Tier 2 external CLI brain adapters (BYOB).
// Runs in an isolated empty temp cwd with timeout kill and NDJSON line parsing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';

export interface CliRunRequest {
  command: string;
  args: string[];
  stdinText?: string;
  timeoutMs?: number;
  envAllowlist?: string[];
  spawnImpl?: (cmd: string, args: string[], opts: Record<string, unknown>) => ChildProcess;
}

export interface CliRunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

const DEFAULT_ENV_ALLOWLIST = [
  'PATH', 'Path', 'PATHEXT', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL',
  'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
];

function buildSanitizedEnv(allowlist: string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const allowed = new Set(allowlist);
  for (const [k, v] of Object.entries(process.env)) {
    if (allowed.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

export function parseNdjsonLines(raw: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed as Record<string, unknown>);
      }
    } catch { /* ignore non-JSON diagnostic lines */ }
  }
  return events;
}

export async function runSandboxedCli(req: CliRunRequest): Promise<CliRunResult> {
  const command = String(req.command ?? '').trim();
  if (!command) {
    return { ok: false, exitCode: null, stdout: '', stderr: '', timedOut: false, error: 'command_required' };
  }
  const timeoutMs = Math.max(100, Math.floor(req.timeoutMs ?? 60_000));
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-cli-sandbox-'));
  const spawnFn = req.spawnImpl ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts));

  return new Promise<CliRunResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: CliRunResult) => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      fs.promises.rm(sandboxDir, { recursive: true, force: true }).catch(() => {});
      resolve(result);
    };

    let child: ChildProcess;
    try {
      child = spawnFn(command, req.args, {
        cwd: sandboxDir,
        env: buildSanitizedEnv(req.envAllowlist ?? DEFAULT_ENV_ALLOWLIST),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore already-exited child */ }
      finish({ ok: false, exitCode: null, stdout: stdout.trim(), stderr: stderr.trim(), timedOut: true, error: 'cli_timeout' });
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (err) => {
      finish({ ok: false, exitCode: null, stdout: stdout.trim(), stderr: stderr.trim(), timedOut, error: err.message });
    });
    child.on('close', (code) => {
      finish({
        ok: !timedOut && code === 0,
        exitCode: code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        timedOut,
        ...(code === 0 ? {} : { error: `exit_${String(code)}` }),
      });
    });

    if (req.stdinText !== undefined && child.stdin) {
      child.stdin.write(req.stdinText);
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }
  });
}
