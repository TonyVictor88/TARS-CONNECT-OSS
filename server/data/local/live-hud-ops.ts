// SPDX-License-Identifier: MIT
// Process lifecycle manager for the Windows transparent always-on-top Live HUD overlay
// (scripts/live-hud-overlay.ps1). Kept strictly under server/data/local/ so plugins/see/index.ts
// never imports child_process (plugin-check boundary).

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function checkProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    return code === 'EPERM' || code === 'EACCES';
  }
}

function queryProcessCmdline(pid: number): Promise<string> {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform !== 'win32') {
    return Promise.resolve('');
  }
  const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { Write-Output $p.CommandLine }`;
  return new Promise((resolve) => {
    execFile(
      PS_EXE,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err) {
          resolve('');
          return;
        }
        resolve(String(stdout || '').trim());
      },
    );
  });
}

function killProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile(
        'taskkill.exe',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 4000 },
        () => resolve(),
      );
    });
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
  return Promise.resolve();
}

const PS_EXE =
  process.env.TARS_PWSH || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i;
const SCRIPT_MARKER = 'live-hud-overlay.ps1';

export const LIVE_HUD_HOTKEYS = [
  { keys: 'Alt+Shift+H', label: '显隐浮窗' },
  { keys: 'Alt+Shift+L', label: '切换穿透锁' },
  { keys: 'Alt+Shift+X', label: '立即打断语音' },
  { keys: 'Alt+Shift+Space', label: '解锁并聚焦输入' },
] as const;

export interface LiveHudOverlayStatus {
  readonly ok: boolean;
  readonly running: boolean;
  readonly pid: number | null;
  readonly platformSupported: boolean;
  readonly scriptExists: boolean;
  readonly hotkeys: readonly { readonly keys: string; readonly label: string }[];
}

export interface LiveHudOverlayOpResult {
  readonly ok: boolean;
  readonly action: 'open' | 'close';
  readonly running: boolean;
  readonly pid: number | null;
  readonly already?: boolean;
  readonly error?: string;
  readonly detail?: string;
}

let opInFlight = false;

function resolvePaths(): { repoRoot: string; scriptPath: string; pidFile: string } {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = process.env.TARS_REPO_ROOT
    ? path.resolve(process.env.TARS_REPO_ROOT)
    : path.resolve(selfDir, '..', '..', '..');
  return {
    repoRoot,
    scriptPath: path.join(repoRoot, 'scripts', SCRIPT_MARKER),
    pidFile: path.join(repoRoot, 'runtime', 'see', 'live-hud-overlay.pid'),
  };
}

function readPidFile(pidFile: string): number | null {
  try {
    if (!existsSync(pidFile)) return null;
    const raw = readFileSync(pidFile, 'utf8').trim();
    const num = Number(raw);
    return Number.isInteger(num) && num > 0 ? num : null;
  } catch {
    return null;
  }
}

function removePidFileQuiet(pidFile: string): void {
  try {
    if (existsSync(pidFile)) rmSync(pidFile, { force: true });
  } catch {
    /* ignore stale cleanup error */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

async function isOwnedOverlayPid(pid: number): Promise<boolean> {
  if (!checkProcessAlive(pid)) return false;
  const cmd = await queryProcessCmdline(pid);
  if (!cmd) return false;
  return cmd.toLowerCase().includes(SCRIPT_MARKER.toLowerCase());
}

export async function getLiveHudOverlayStatus(): Promise<LiveHudOverlayStatus> {
  const platformSupported = process.platform === 'win32';
  const { scriptPath, pidFile } = resolvePaths();
  const scriptExists = existsSync(scriptPath);
  if (!platformSupported) {
    return {
      ok: true,
      running: false,
      pid: null,
      platformSupported: false,
      scriptExists,
      hotkeys: LIVE_HUD_HOTKEYS,
    };
  }
  const pid = readPidFile(pidFile);
  if (pid && (await isOwnedOverlayPid(pid))) {
    return {
      ok: true,
      running: true,
      pid,
      platformSupported: true,
      scriptExists,
      hotkeys: LIVE_HUD_HOTKEYS,
    };
  }
  if (pid) removePidFileQuiet(pidFile);
  return {
    ok: true,
    running: false,
    pid: null,
    platformSupported: true,
    scriptExists,
    hotkeys: LIVE_HUD_HOTKEYS,
  };
}

export async function startLiveHudOverlay(opts: {
  origin: string;
  opacity?: number;
  clickThrough?: boolean;
  voice?: string;
  onExit?: (pid: number) => void;
}): Promise<LiveHudOverlayOpResult> {
  if (process.platform !== 'win32') {
    return { ok: false, action: 'open', running: false, pid: null, error: 'windows_only' };
  }
  const origin = String(opts.origin || '').trim().replace(/\/+$/, '');
  if (!LOOPBACK_ORIGIN_RE.test(origin)) {
    return { ok: false, action: 'open', running: false, pid: null, error: 'loopback_only' };
  }
  if (opInFlight) {
    return { ok: false, action: 'open', running: false, pid: null, error: 'op_in_flight' };
  }

  const { scriptPath, pidFile } = resolvePaths();
  if (!existsSync(scriptPath)) {
    return { ok: false, action: 'open', running: false, pid: null, error: 'overlay_script_missing' };
  }

  opInFlight = true;
  try {
    const cur = await getLiveHudOverlayStatus();
    if (cur.running && cur.pid) {
      return { ok: true, action: 'open', running: true, pid: cur.pid, already: true };
    }

    mkdirSync(path.dirname(pidFile), { recursive: true });
    removePidFileQuiet(pidFile);

    const opacityNum = Number.isFinite(Number(opts.opacity))
      ? Math.max(0.45, Math.min(0.98, Number(opts.opacity)))
      : 0.88;
    const voiceRaw = String(opts.voice || 'daily_bright').trim();
    const safeVoice = /^[a-zA-Z0-9._-]+$/.test(voiceRaw) ? voiceRaw : 'daily_bright';

    const args = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-STA',
      '-WindowStyle',
      'Hidden',
      '-File',
      scriptPath,
      '-Origin',
      origin,
      '-Opacity',
      opacityNum.toFixed(2),
      '-Voice',
      safeVoice,
      '-PidFile',
      pidFile,
    ];
    if (opts.clickThrough) args.push('-ClickThrough');

    // Keep detached:false on Windows so PowerShell STA/WPF keeps its desktop session handle cleanly.
    const child = spawn(PS_EXE, args, {
      detached: false,
      windowsHide: true,
      stdio: 'ignore',
    });
    const childPid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null;
    if (childPid) {
      child.once('exit', () => {
        if (readPidFile(pidFile) === childPid) removePidFileQuiet(pidFile);
        if (typeof opts.onExit === 'function') {
          try { opts.onExit(childPid); } catch { /* isolate exit callback */ }
        }
      });
    }
    child.unref();

    if (!childPid) {
      return { ok: false, action: 'open', running: false, pid: null, error: 'spawn_failed' };
    }

    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      await sleep(200);
      if (!checkProcessAlive(childPid)) {
        return {
          ok: false,
          action: 'open',
          running: false,
          pid: null,
          error: 'overlay_exited_early',
        };
      }
      const written = readPidFile(pidFile);
      if (written === childPid) {
        return { ok: true, action: 'open', running: true, pid: childPid };
      }
    }

    // Still alive even if PID file flush was slightly delayed
    if (checkProcessAlive(childPid)) {
      return { ok: true, action: 'open', running: true, pid: childPid, detail: 'pid_pending' };
    }
    return { ok: false, action: 'open', running: false, pid: null, error: 'overlay_exited_early' };
  } catch (err) {
    return {
      ok: false,
      action: 'open',
      running: false,
      pid: null,
      error: 'spawn_error',
      detail: String((err as Error)?.message || err),
    };
  } finally {
    opInFlight = false;
  }
}

export async function stopLiveHudOverlay(): Promise<LiveHudOverlayOpResult> {
  if (process.platform !== 'win32') {
    return { ok: false, action: 'close', running: false, pid: null, error: 'windows_only' };
  }
  if (opInFlight) {
    return { ok: false, action: 'close', running: false, pid: null, error: 'op_in_flight' };
  }

  const { pidFile } = resolvePaths();
  opInFlight = true;
  try {
    const cur = await getLiveHudOverlayStatus();
    if (!cur.running || !cur.pid) {
      removePidFileQuiet(pidFile);
      return { ok: true, action: 'close', running: false, pid: null, already: true };
    }
    const targetPid = cur.pid;
    await killProcessTree(targetPid);
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && checkProcessAlive(targetPid)) {
      await sleep(150);
    }
    removePidFileQuiet(pidFile);
    const stillAlive = checkProcessAlive(targetPid);
    return {
      ok: !stillAlive,
      action: 'close',
      running: stillAlive,
      pid: stillAlive ? targetPid : null,
      ...(stillAlive ? { error: 'kill_timeout' } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      action: 'close',
      running: false,
      pid: null,
      error: 'stop_error',
      detail: String((err as Error)?.message || err),
    };
  } finally {
    opInFlight = false;
  }
}
