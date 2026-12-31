// SPDX-License-Identifier: MIT
// Safe, bounded, Per-Monitor DPI-aware Windows desktop Observe/Act/Verify helper.
// Kept strictly under server/data/local/ so plugins/see/index.ts never imports child_process.

import { execFile, execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LocalShortcutAction } from '../../core/hud-local-shortcuts.ts';

const PS_EXE =
  process.env.TARS_PWSH || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const CSC_EXE = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const WPF_LIB = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF';

export interface ScreenRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface ScreenInfo extends ScreenRect {
  readonly index: number;
  readonly device: string;
  readonly primary: boolean;
}

export interface ObservedMark {
  readonly id: number;
  readonly name: string;
  readonly type: string;
  readonly isPassword: boolean;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly cx: number;
  readonly cy: number;
  readonly vsX: number;
  readonly vsY: number;
  readonly px: number;
  readonly py: number;
}

export interface ObservedWindow {
  readonly title: string;
  readonly className: string;
  readonly processId: number;
  readonly hwnd: number;
  readonly rect: ScreenRect;
}

export interface ScreenCaptureResult {
  readonly ok: boolean;
  readonly mode?: string;
  readonly scope?: 'active' | 'window' | 'screen' | 'full';
  readonly mime?: string;
  readonly width?: number;
  readonly height?: number;
  readonly rect?: ScreenRect;
  readonly fullRect?: ScreenRect;
  readonly isRegionZoom?: boolean;
  readonly vs?: ScreenRect;
  readonly screens?: readonly ScreenInfo[];
  readonly window?: ObservedWindow | null;
  readonly markCount?: number;
  readonly marks?: readonly ObservedMark[];
  readonly fingerprint?: string;
  readonly imageBase64?: string;
  readonly error?: string;
}

export interface DesktopActionResult {
  readonly ok: boolean;
  readonly mode?: string;
  readonly x?: number;
  readonly y?: number;
  readonly px?: number;
  readonly py?: number;
  readonly key?: string;
  readonly combo?: string;
  readonly delta?: number;
  readonly length?: number;
  readonly name?: string;
  readonly focused?: boolean;
  readonly expectedHwnd?: number;
  readonly foregroundHwnd?: number;
  readonly foregroundTitle?: string;
  readonly diffRatio?: number;
  readonly localDiffRatio?: number;
  readonly changed?: boolean;
  readonly error?: string;
}

/** Pure coordinate mapper: normalized monitor-local (0..1) -> normalized VirtualScreen (0..1). */
export function mapLocalToVirtualScreen(
  nx: number,
  ny: number,
  rect: ScreenRect | null | undefined,
  vs: ScreenRect | null | undefined,
): { vsX: number; vsY: number } {
  const cx = Math.max(0, Math.min(1, Number(nx) || 0));
  const cy = Math.max(0, Math.min(1, Number(ny) || 0));
  if (!rect || !vs || vs.width <= 0 || vs.height <= 0) {
    return { vsX: cx, vsY: cy };
  }
  const vx = (rect.left + cx * rect.width - vs.left) / vs.width;
  const vy = (rect.top + cy * rect.height - vs.top) / vs.height;
  return {
    vsX: Math.max(0, Math.min(1, vx)),
    vsY: Math.max(0, Math.min(1, vy)),
  };
}

function resolveRepoRoot(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  return process.env.TARS_REPO_ROOT
    ? path.resolve(process.env.TARS_REPO_ROOT)
    : path.resolve(selfDir, '..', '..', '..');
}

function resolveScript(): string {
  return path.join(resolveRepoRoot(), 'scripts', 'desktop-act.ps1');
}

function resolveDaemonBinDir(repoRoot: string): string {
  // Store the compiled native daemon under %LOCALAPPDATA%\TARS-CONNECT\bin when available
  // rather than repo/runtime/bin: on Windows, repo trees with Low/Medium Mandatory Labels (NW)
  // force child EXEs down in integrity level, causing UIPI to silently block SetCursorPos/SendInput.
  const base = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'TARS-CONNECT', 'bin')
    : path.join(repoRoot, 'runtime', 'bin');
  return base;
}

function ensureNativeDaemonBinary(): string | null {
  if (process.platform !== 'win32' || process.env.TARS_DISABLE_NATIVE_DAEMON === '1') return null;
  const repoRoot = resolveRepoRoot();
  const csPath = path.join(repoRoot, 'scripts', 'desktop-act-native.cs');
  if (!existsSync(csPath)) return null;
  const binDir = resolveDaemonBinDir(repoRoot);
  const exePath = path.join(binDir, 'tars-desktop-daemon.exe');
  try {
    let needBuild = !existsSync(exePath);
    if (!needBuild) {
      needBuild = statSync(csPath).mtimeMs > statSync(exePath).mtimeMs;
    }
    if (needBuild) {
      if (!existsSync(CSC_EXE)) return null;
      mkdirSync(binDir, { recursive: true });
      execFileSync(CSC_EXE, [
        '/nologo', '/optimize+', '/target:exe',
        `/out:${exePath}`,
        `/lib:${WPF_LIB}`,
        '/r:System.Drawing.dll',
        '/r:System.Windows.Forms.dll',
        '/r:System.Web.Extensions.dll',
        '/r:UIAutomationClient.dll',
        '/r:UIAutomationTypes.dll',
        '/r:WindowsBase.dll',
        csPath,
      ], { windowsHide: true, timeout: 15_000, stdio: 'ignore' });
    }
    return existsSync(exePath) ? exePath : null;
  } catch {
    return null;
  }
}

// Warm persistent JSON-line daemon (prefers native compiled C# binary, falls back to PowerShell)
interface PendingReq {
  resolve: (val: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface DaemonChannel {
  getKind(): 'native' | 'powershell' | 'none';
  isBusy(): boolean;
  call<T>(payload: Record<string, unknown>, timeoutMs?: number): Promise<DaemonCallOutcome<T>>;
  dispose(): void;
}

function createDaemonChannel(_label: 'input' | 'capture'): DaemonChannel {
  let proc: ChildProcessWithoutNullStreams | null = null;
  let kind: 'native' | 'powershell' | 'none' = 'none';
  let readyPromise: Promise<boolean> | null = null;
  let stdoutBuf = '';
  let seq = 0;
  const pending = new Map<number, PendingReq>();

  const rejectAll = (reason: string): void => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: reason });
    }
    pending.clear();
  };

  const ensure = (): Promise<boolean> => {
    if (process.platform !== 'win32') return Promise.resolve(false);
    if (proc && !proc.killed && readyPromise) return readyPromise;
    const nativeExe = ensureNativeDaemonBinary();
    const scriptPath = resolveScript();
    if (!nativeExe && !existsSync(scriptPath)) return Promise.resolve(false);

    stdoutBuf = '';
    readyPromise = new Promise<boolean>((resolveReady) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolveReady(ok);
      };
      const readyTimer = setTimeout(() => finish(false), 6000);
      let child: ChildProcessWithoutNullStreams;
      try {
        if (nativeExe) {
          kind = 'native';
          child = spawn(nativeExe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        } else {
          kind = 'powershell';
          child = spawn(
            PS_EXE,
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath, '-Mode', 'daemon'],
            { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
          );
        }
      } catch {
        clearTimeout(readyTimer);
        kind = 'none';
        finish(false);
        return;
      }
      proc = child;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        let idx: number;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (msg.ready === true) {
            clearTimeout(readyTimer);
            finish(true);
            continue;
          }
          const id = Number(msg.id);
          const req = pending.get(id);
          if (req) {
            pending.delete(id);
            clearTimeout(req.timer);
            req.resolve(msg);
          }
        }
      });
      child.on('exit', () => {
        clearTimeout(readyTimer);
        if (proc === child) {
          proc = null;
          readyPromise = null;
        }
        rejectAll('daemon_exited');
        finish(false);
      });
      child.on('error', () => {
        clearTimeout(readyTimer);
        if (proc === child) {
          proc = null;
          readyPromise = null;
        }
        rejectAll('daemon_error');
        finish(false);
      });
      if (typeof child.unref === 'function') child.unref();
    });
    return readyPromise;
  };

  return {
    getKind(): 'native' | 'powershell' | 'none' {
      return proc && !proc.killed ? kind : 'none';
    },
    isBusy(): boolean {
      return pending.size > 0;
    },
    async call<T>(payload: Record<string, unknown>, timeoutMs = 5500): Promise<DaemonCallOutcome<T>> {
      const ok = await ensure();
      if (!ok || !proc || proc.killed) return { status: 'not_sent' };
      const id = ++seq;
      return new Promise<DaemonCallOutcome<T>>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          // Command was already written to stdin; mark timeout as unknown outcome so callers never double-dispatch (HUD-10).
          resolve({ status: 'timeout' });
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => resolve({ status: 'ok', value: v as T }),
          timer,
        });
        try {
          proc?.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, 'utf8');
        } catch {
          pending.delete(id);
          clearTimeout(timer);
          resolve({ status: 'not_sent' });
        }
      });
    },
    dispose(): void {
      const p = proc;
      proc = null;
      readyPromise = null;
      if (p) {
        try {
          p.stdin.write('{"mode":"exit"}\n');
        } catch {
          /* ignore write on dead stdin */
        }
        try {
          p.kill();
        } catch {
          /* ignore */
        }
      }
      rejectAll('daemon_disposed');
    },
  };
}

// Separate input vs capture daemons so background frame encoding never head-of-line blocks mouse/key actions.
const inputDaemon = createDaemonChannel('input');
const captureDaemon = createDaemonChannel('capture');

// Window-keyed UIA marks cache so fast maxMarks=0 pipeline frames still carry recent clickable marks.
const cachedMarksByHwnd = new Map<number, { marks: ScreenCaptureResult['marks']; markCount: number; updatedAt: number }>();
const MARKS_CACHE_TTL_MS = 5000;

export function getDesktopDaemonKind(): 'native' | 'powershell' | 'none' {
  const ik = inputDaemon.getKind();
  return ik !== 'none' ? ik : captureDaemon.getKind();
}

export function disposeDesktopActDaemon(): void {
  inputDaemon.dispose();
  captureDaemon.dispose();
}

type DaemonCallOutcome<T> =
  | { status: 'ok'; value: T }
  | { status: 'not_sent' }
  | { status: 'timeout' };

async function callDaemon<T>(payload: Record<string, unknown>, timeoutMs = 5500): Promise<DaemonCallOutcome<T>> {
  const mode = String(payload.mode || '');
  if (mode === 'observe' || mode === 'capture') {
    return captureDaemon.call<T>(payload, timeoutMs);
  }
  return inputDaemon.call<T>(payload, timeoutMs);
}

function runScript<T>(args: string[], timeoutMs = 6000): Promise<T> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, error: 'windows_only' } as T);
  }
  const scriptPath = resolveScript();
  if (!existsSync(scriptPath)) {
    return Promise.resolve({ ok: false, error: 'desktop_act_script_missing' } as T);
  }
  return new Promise((resolve) => {
    execFile(
      PS_EXE,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath, ...args],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 6 * 1024 * 1024 },
      (err, stdout) => {
        if (err && !String(stdout || '').trim()) {
          resolve({ ok: false, error: String(err.message || err) } as T);
          return;
        }
        try {
          resolve(JSON.parse(String(stdout || '').trim()) as T);
        } catch (parseErr) {
          resolve({ ok: false, error: `parse_error: ${String((parseErr as Error)?.message || parseErr)}` } as T);
        }
      },
    );
  });
}

function appendVerifyArgs(
  args: string[],
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null; restoreCursor?: boolean },
): void {
  if (opts?.restoreCursor === false) {
    args.push('-NoRestoreCursor');
  }
  if (opts?.focusHwnd && Number.isInteger(opts.focusHwnd) && opts.focusHwnd > 0) {
    args.push('-FocusHwnd', String(opts.focusHwnd));
  }
  if (opts?.verify) {
    args.push('-VerifyDiff');
    if (opts.screenRect && opts.screenRect.width > 40 && opts.screenRect.height > 40) {
      args.push(
        '-RectLeft', String(Math.round(opts.screenRect.left)),
        '-RectTop', String(Math.round(opts.screenRect.top)),
        '-RectWidth', String(Math.round(opts.screenRect.width)),
        '-RectHeight', String(Math.round(opts.screenRect.height)),
      );
    }
  }
}

export async function observeDesktop(opts?: {
  maxWidth?: number;
  quality?: number;
  scope?: 'active' | 'window' | 'screen' | 'full';
  windowHint?: string;
  screenIndex?: number;
  maxMarks?: number;
  lastClick?: { x: number; y: number; vsX?: number; vsY?: number } | null;
  region?: { x: number; y: number; w: number; h: number } | null;
}): Promise<ScreenCaptureResult> {
  const maxWidth = Math.max(320, Math.min(1600, Math.round(opts?.maxWidth ?? 1280)));
  const quality = Math.max(30, Math.min(92, Math.round(opts?.quality ?? 74)));
  const scope = opts?.scope || 'active';
  const maxMarks = Math.max(10, Math.min(60, Math.round(opts?.maxMarks ?? 42)));
  const windowHint = opts?.windowHint ? opts.windowHint.trim().slice(0, 80) : '';
  const screenIndex = typeof opts?.screenIndex === 'number' && Number.isInteger(opts.screenIndex) && opts.screenIndex >= 0 ? opts.screenIndex : -1;
  const hasLc = Boolean(opts?.lastClick && Number.isFinite(opts.lastClick.x) && Number.isFinite(opts.lastClick.y));
  const lastClickX = hasLc ? Math.max(0, Math.min(1, Number(opts?.lastClick?.x))) : -1;
  const lastClickY = hasLc ? Math.max(0, Math.min(1, Number(opts?.lastClick?.y))) : -1;
  const hasLcVs = Boolean(
    opts?.lastClick &&
    Number.isFinite(opts.lastClick.vsX) &&
    Number.isFinite(opts.lastClick.vsY) &&
    Number(opts.lastClick.vsX) >= 0 &&
    Number(opts.lastClick.vsY) >= 0,
  );
  const lastClickVsX = hasLcVs ? Math.max(0, Math.min(1, Number(opts?.lastClick?.vsX))) : -1;
  const lastClickVsY = hasLcVs ? Math.max(0, Math.min(1, Number(opts?.lastClick?.vsY))) : -1;
  const reg = opts?.region;
  const hasReg = Boolean(reg && Number.isFinite(reg.x) && Number.isFinite(reg.y) && Number.isFinite(reg.w) && Number.isFinite(reg.h) && reg.w > 0.05 && reg.h > 0.05);
  const rx = hasReg ? Math.max(0, Math.min(0.95, Number(reg!.x))) : -1;
  const ry = hasReg ? Math.max(0, Math.min(0.95, Number(reg!.y))) : -1;
  const rw = hasReg ? Math.max(0.06, Math.min(1, Number(reg!.w))) : 0;
  const rh = hasReg ? Math.max(0.06, Math.min(1, Number(reg!.h))) : 0;

  const fast = await callDaemon<ScreenCaptureResult>({
    mode: 'observe', maxWidth, quality, scope, maxMarks, windowHint, screenIndex, lastClickX, lastClickY, lastClickVsX, lastClickVsY,
    x: rx, y: ry, toX: rw, toY: rh,
  }, 6000);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') {
    const res = fast.value;
    const hwnd = res.window?.hwnd;
    if (res.ok && hwnd && Array.isArray(res.marks) && res.marks.length > 0) {
      if (cachedMarksByHwnd.size >= 16) {
        const oldestKey = cachedMarksByHwnd.keys().next().value;
        if (oldestKey !== undefined) cachedMarksByHwnd.delete(oldestKey);
      }
      cachedMarksByHwnd.set(hwnd, {
        marks: res.marks,
        markCount: res.markCount ?? res.marks.length,
        updatedAt: Date.now(),
      });
    } else if (maxMarks === 0 && res.ok && hwnd && (!res.marks || res.marks.length === 0)) {
      const cached = cachedMarksByHwnd.get(hwnd);
      if (cached && Date.now() - cached.updatedAt <= MARKS_CACHE_TTL_MS) {
        return { ...res, marks: cached.marks, markCount: cached.markCount };
      }
    }
    return res;
  }
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };

  const args = [
    '-Mode', 'observe',
    '-MaxWidth', String(maxWidth),
    '-Quality', String(quality),
    '-Scope', scope,
    '-MaxMarks', String(maxMarks),
  ];
  if (windowHint) args.push('-WindowHint', windowHint);
  if (screenIndex >= 0) args.push('-ScreenIndex', String(screenIndex));
  if (hasLc) args.push('-LastClickX', lastClickX.toFixed(4), '-LastClickY', lastClickY.toFixed(4));
  return runScript<ScreenCaptureResult>(args, 7500);
}

export async function captureScreenJpeg(
  maxWidth = 640,
  quality = 56,
  scope: 'active' | 'window' | 'screen' | 'full' = 'active',
  windowHint = '',
): Promise<ScreenCaptureResult> {
  const w = Math.max(320, Math.min(1280, Math.round(maxWidth)));
  const q = Math.max(30, Math.min(85, Math.round(quality)));
  const fast = await callDaemon<ScreenCaptureResult>({
    mode: 'capture', maxWidth: w, quality: q, scope, windowHint,
  }, 4000);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;

  const args = ['-Mode', 'capture', '-MaxWidth', String(w), '-Quality', String(q), '-Scope', scope];
  if (windowHint) args.push('-WindowHint', windowHint);
  return runScript<ScreenCaptureResult>(args, 5000);
}

export async function performDesktopDrag(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null; restoreCursor?: boolean },
): Promise<DesktopActionResult> {
  const x = Math.max(0, Math.min(1, Number(fromX) || 0.5));
  const y = Math.max(0, Math.min(1, Number(fromY) || 0.5));
  const tx = Math.max(0, Math.min(1, Number(toX) || 0.5));
  const ty = Math.max(0, Math.min(1, Number(toY) || 0.5));
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'drag', x, y, toX: tx, toY: ty,
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
    restoreCursor: opts?.restoreCursor !== false,
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, 6000);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };

  const args = ['-Mode', 'drag', '-X', x.toFixed(5), '-Y', y.toFixed(5), '-ToX', tx.toFixed(5), '-ToY', ty.toFixed(5)];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 6500);
}

export async function performDesktopClick(
  mode: 'click' | 'dclick' | 'rclick',
  x: number,
  y: number,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null; restoreCursor?: boolean },
): Promise<DesktopActionResult> {
  const nx = Math.max(0, Math.min(1, Number(x) || 0.5));
  const ny = Math.max(0, Math.min(1, Number(y) || 0.5));
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode, x: nx, y: ny,
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
    restoreCursor: opts?.restoreCursor !== false,
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, 5000);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };

  const args = ['-Mode', mode, '-X', nx.toFixed(5), '-Y', ny.toFixed(5)];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5500);
}

export async function performDesktopInvokePoint(
  x: number,
  y: number,
  opts?: { verify?: boolean; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const nx = Math.max(0, Math.min(1, Number(x) || 0.5));
  const ny = Math.max(0, Math.min(1, Number(y) || 0.5));
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'invoke', x: nx, y: ny,
    verifyDiff: Boolean(opts?.verify),
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, 5000);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };

  const args = ['-Mode', 'invoke', '-X', nx.toFixed(5), '-Y', ny.toFixed(5)];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5500);
}

const ALLOWED_KEYS = new Set([
  'space', 'enter', 'esc', 'tab', 'backspace', 'delete',
  'left', 'up', 'right', 'down',
  'pageup', 'pagedown', 'home', 'end',
  'shift', 'ctrl', 'alt',
  'volume_up', 'volume_down', 'volume_mute',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm',
  'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
]);

export async function performDesktopKey(
  key: string,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const k = String(key || '').trim().toLowerCase();
  if (!ALLOWED_KEYS.has(k)) {
    return { ok: false, error: `key_not_allowed:${k}` };
  }
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'key', key: k,
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, 4500);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };

  const args = ['-Mode', 'key', '-Key', k];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5000);
}

const ALLOWED_HOTKEYS = new Set([
  'ctrl+l', 'ctrl+t', 'ctrl+w', 'ctrl+f', 'ctrl+a', 'ctrl+c', 'ctrl+v', 'ctrl+x', 'ctrl+z', 'ctrl+y', 'ctrl+s', 'ctrl+r',
  'ctrl+shift+t', 'ctrl+tab', 'ctrl+shift+tab', 'alt+left', 'alt+right', 'alt+tab', 'win+d', 'win+m',
]);

export async function performDesktopHotkey(
  combo: string,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const c = String(combo || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!ALLOWED_HOTKEYS.has(c)) {
    return { ok: false, error: `hotkey_not_allowed:${c}` };
  }
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'hotkey', combo: c,
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, 4500);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };

  const args = ['-Mode', 'hotkey', '-Combo', c];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5000);
}

export async function performDesktopScroll(
  delta: number,
  opts?: { x?: number; y?: number; verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null; restoreCursor?: boolean },
): Promise<DesktopActionResult> {
  const d = Math.max(-1200, Math.min(1200, Math.round(Number(delta) || -480)));
  const hasPt = typeof opts?.x === 'number' && typeof opts?.y === 'number';
  const sx = hasPt ? Math.max(0, Math.min(1, Number(opts?.x))) : -1;
  const sy = hasPt ? Math.max(0, Math.min(1, Number(opts?.y))) : -1;
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'scroll', scrollDelta: d, x: sx, y: sy,
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
    restoreCursor: opts?.restoreCursor !== false,
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, 4500);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };

  const args = ['-Mode', 'scroll', '-ScrollDelta', String(d), '-X', hasPt ? sx.toFixed(5) : '-1', '-Y', hasPt ? sy.toFixed(5) : '-1'];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5000);
}

export async function performDesktopType(
  text: string,
  opts?: { submit?: boolean; verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const safe = String(text || '').slice(0, 240);
  if (!safe) return { ok: false, error: 'text_empty' };
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'type', text: safe, submit: Boolean(opts?.submit),
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, 5000);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };

  const args = ['-Mode', 'type', '-Text', safe];
  if (opts?.submit) args.push('-Submit');
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5500);
}

/**
 * True circular/curved arc drag around center (cx, cy) with radius (fraction of screen height)
 * sweeping from startDeg by sweepDeg degrees (positive = clockwise on screen, negative = counter-clockwise).
 */
export async function performDesktopArcDrag(
  cx: number,
  cy: number,
  radius: number,
  startDeg: number,
  sweepDeg: number,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null; restoreCursor?: boolean },
): Promise<DesktopActionResult> {
  const ncx = Math.max(0, Math.min(1, Number(cx) || 0.5));
  const ncy = Math.max(0, Math.min(1, Number(cy) || 0.5));
  const nrad = Math.max(0.015, Math.min(0.45, Number(radius) || 0.08));
  const nStart = Number.isFinite(Number(startDeg)) ? Number(startDeg) : 0;
  const nSweep = Number.isFinite(Number(sweepDeg)) && Number(sweepDeg) !== 0 ? Math.max(-360, Math.min(360, Number(sweepDeg))) : 90;
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'arc',
    x: ncx,
    y: ncy,
    toX: nrad,
    toY: nStart,
    scrollDelta: Math.round(nSweep),
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
    restoreCursor: opts?.restoreCursor !== false,
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, 7500);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };

  const args = [
    '-Mode', 'arc',
    '-X', ncx.toFixed(5),
    '-Y', ncy.toFixed(5),
    '-ToX', nrad.toFixed(5),
    '-ToY', nStart.toFixed(2),
    '-ScrollDelta', String(Math.round(nSweep)),
  ];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 8000);
}

export async function performDesktopMove(
  vsX: number,
  vsY: number,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const nx = Math.max(0, Math.min(1, Number(vsX) || 0));
  const ny = Math.max(0, Math.min(1, Number(vsY) || 0));
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'move', x: nx, y: ny,
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, 4500);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };
  return runScript<DesktopActionResult>(['-Mode', 'move', '-X', nx.toFixed(5), '-Y', ny.toFixed(5)], 5000);
}

export async function performDesktopHoldKey(
  key: string,
  holdMs: number,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const k = String(key || '').trim().toLowerCase();
  if (!ALLOWED_KEYS.has(k)) {
    return { ok: false, error: `key_not_allowed:${k}` };
  }
  const ms = Math.max(50, Math.min(2500, Math.round(Number(holdMs) || 400)));
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'hold_key', key: k, scrollDelta: ms,
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, ms + 4500);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };
  return runScript<DesktopActionResult>(['-Mode', 'hold_key', '-Key', k, '-ScrollDelta', String(ms)], ms + 5000);
}

export async function listDesktopWindows(): Promise<{ ok: boolean; windows?: Array<{ hwnd: number; title: string; foreground: boolean; rect: ScreenRect }>; error?: string }> {
  const fast = await callDaemon<{ ok: boolean; windows?: Array<{ hwnd: number; title: string; foreground: boolean; rect: ScreenRect }>; error?: string }>({ mode: 'windows' }, 4500);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  return runScript<{ ok: boolean; windows?: Array<{ hwnd: number; title: string; foreground: boolean; rect: ScreenRect }>; error?: string }>(['-Mode', 'windows'], 5000);
}

// ==================== Warm Telemetry, Held Keys & Pipelined Prefetch ====================

let lastActionAtMs = 0;
let actionSeq = 0;
let lastActionSummary = '';
const heldKeys = new Set<string>();
const heldKeyTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function markDesktopActionExecuted(summary: string): void {
  lastActionAtMs = Date.now();
  actionSeq += 1;
  lastActionSummary = String(summary || '').trim().slice(0, 64);
}

export function getDesktopActTelemetry(): {
  lastActionAtMs: number;
  elapsedSinceLastActionMs: number | null;
  lastActionSummary: string;
  heldKeys: string[];
} {
  return {
    lastActionAtMs,
    elapsedSinceLastActionMs: lastActionAtMs > 0 ? Math.max(0, Date.now() - lastActionAtMs) : null,
    lastActionSummary,
    heldKeys: [...heldKeys],
  };
}

export async function performDesktopClickText(
  text: string,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null; restoreCursor?: boolean },
): Promise<DesktopActionResult & { matchedText?: string }> {
  const q = String(text || '').trim().slice(0, 80);
  if (!q) return { ok: false, error: 'ocr_text_empty' };
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult & { matchedText?: string }>({
    mode: 'click_text',
    text: q,
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
    restoreCursor: opts?.restoreCursor !== false,
    rectLeft: sr ? Math.round(sr.left) : 0,
    rectTop: sr ? Math.round(sr.top) : 0,
    rectWidth: sr ? Math.round(sr.width) : 0,
    rectHeight: sr ? Math.round(sr.height) : 0,
  }, 6500);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') {
    if (fast.value.error !== 'delegate_winrt_ps') {
      if (fast.value.ok) markDesktopActionExecuted(`click_text:${q}`);
      return fast.value;
    }
  }
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };
  const psArgs = ['-Mode', 'click_text', '-Text', q];
  if (opts?.restoreCursor === false) psArgs.push('-NoRestoreCursor');
  const r = await runScript<DesktopActionResult & { matchedText?: string }>(psArgs, 7000);
  if (r.ok) markDesktopActionExecuted(`click_text:${q}`);
  return r;
}

export async function performDesktopKeyDown(
  key: string,
  opts?: { focusHwnd?: number | null },
): Promise<DesktopActionResult> {
  const k = String(key || '').trim().toLowerCase();
  if (!ALLOWED_KEYS.has(k)) return { ok: false, error: `key_not_allowed:${k}` };
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'key_down',
    key: k,
    focusHwnd: opts?.focusHwnd || 0,
  }, 3500);
  if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };
  const res = fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean'
    ? fast.value
    : await runScript<DesktopActionResult>(['-Mode', 'key_down', '-Key', k], 4000);
  if (res.ok) {
    heldKeys.add(k);
    markDesktopActionExecuted(`key_down:${k}`);
    const prev = heldKeyTimers.get(k);
    if (prev) clearTimeout(prev);
    // Safety auto-release after 8s so a crashed turn can never leave a key stuck
    const t = setTimeout(() => {
      void performDesktopKeyUp(k).catch(() => {});
    }, 8000);
    t.unref?.();
    heldKeyTimers.set(k, t);
  }
  return res;
}

export async function performDesktopKeyUp(
  key: string,
  opts?: { focusHwnd?: number | null },
): Promise<DesktopActionResult> {
  const k = String(key || '').trim().toLowerCase();
  if (!ALLOWED_KEYS.has(k)) return { ok: false, error: `key_not_allowed:${k}` };
  const t = heldKeyTimers.get(k);
  if (t) {
    clearTimeout(t);
    heldKeyTimers.delete(k);
  }
  heldKeys.delete(k);
  const fast = await callDaemon<DesktopActionResult>({
    mode: 'key_up',
    key: k,
    focusHwnd: opts?.focusHwnd || 0,
  }, 3500);
  const res = fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean'
    ? fast.value
    : await runScript<DesktopActionResult>(['-Mode', 'key_up', '-Key', k], 4000);
  if (res.ok) markDesktopActionExecuted(`key_up:${k}`);
  return res;
}

export async function releaseAllDesktopHeldKeys(): Promise<{ ok: boolean; released?: number; error?: string }> {
  for (const [, t] of heldKeyTimers) clearTimeout(t);
  heldKeyTimers.clear();
  heldKeys.clear();
  const fast = await callDaemon<{ ok: boolean; released?: number; error?: string }>({ mode: 'release_all' }, 3000);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  return runScript<{ ok: boolean; released?: number; error?: string }>(['-Mode', 'release_all'], 3500);
}

export async function performDesktopFocusWindow(
  hintOrHwnd: string | number,
): Promise<{ ok: boolean; hwnd?: number; title?: string; focused?: boolean; rect?: ScreenRect; vs?: ScreenRect; elapsedMs?: number; error?: string }> {
  const payload = typeof hintOrHwnd === 'number' && Number.isFinite(hintOrHwnd) && hintOrHwnd > 0
    ? { mode: 'focus_window', focusHwnd: Math.round(hintOrHwnd) }
    : { mode: 'focus_window', windowHint: String(hintOrHwnd || '').trim().slice(0, 80) };
  const fast = await callDaemon<{ ok: boolean; hwnd?: number; title?: string; focused?: boolean; rect?: ScreenRect; vs?: ScreenRect; elapsedMs?: number; error?: string }>(payload, 3500);
  if (fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean') return fast.value;
  const args = ['-Mode', 'focus_window'];
  if ('focusHwnd' in payload && payload.focusHwnd) args.push('-FocusHwnd', String(payload.focusHwnd));
  if ('windowHint' in payload && payload.windowHint) args.push('-WindowHint', payload.windowHint);
  return runScript<{ ok: boolean; hwnd?: number; title?: string; focused?: boolean; rect?: ScreenRect; vs?: ScreenRect; elapsedMs?: number; error?: string }>(args, 4000);
}

export async function performLocalShortcutAction(
  action: LocalShortcutAction,
): Promise<DesktopActionResult> {
  if (action.kind === 'hotkey') {
    const r = await performDesktopHotkey(action.combo);
    if (r.ok) markDesktopActionExecuted(`shortcut:${action.combo}`);
    return r;
  }
  if (action.kind === 'key') {
    const r = await performDesktopKey(action.key);
    if (r.ok) markDesktopActionExecuted(`shortcut:${action.key}`);
    return r;
  }
  if (action.kind === 'scroll') {
    const r = await performDesktopScroll(action.delta, 0.5, 0.5);
    if (r.ok) markDesktopActionExecuted(`shortcut:scroll:${action.delta}`);
    return r;
  }
  if (action.kind === 'open_app') {
    const fast = await callDaemon<DesktopActionResult>({ mode: 'open_app', text: action.app }, 3000);
    if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };
    const res = fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean'
      ? fast.value
      : await runScript<DesktopActionResult>(['-Mode', 'open_app', '-Text', action.app], 3500);
    if (res.ok) markDesktopActionExecuted(`shortcut:open:${action.app}`);
    return res;
  }
  if (action.kind === 'open_uri') {
    const fast = await callDaemon<DesktopActionResult>({ mode: 'open_uri', text: action.uri }, 3000);
    if (fast.status === 'timeout') return { ok: false, error: 'daemon_timeout_unknown' };
    const res = fast.status === 'ok' && fast.value && typeof fast.value.ok === 'boolean'
      ? fast.value
      : await runScript<DesktopActionResult>(['-Mode', 'open_uri', '-Text', action.uri], 3500);
    if (res.ok) markDesktopActionExecuted(`shortcut:uri:${action.uri}`);
    return res;
  }
  return { ok: false, error: 'unsupported_shortcut_action' };
}

// Pipelined Prefetch Cache (FlashCUA: overlap next frame capture with LLM thinking/decode)
interface PrefetchEntry {
  scope: 'active' | 'window' | 'screen' | 'full';
  windowHint: string;
  capturedAt: number;
  actionSeq: number;
  result: ScreenCaptureResult;
}

let prefetchedObserve: PrefetchEntry | null = null;
let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
let prefetchInflight = false;
let prefetchGen = 0;

export function clearPrefetchedObserve(): void {
  prefetchGen += 1;
  if (prefetchTimer) {
    clearTimeout(prefetchTimer);
    prefetchTimer = null;
  }
  prefetchedObserve = null;
}

export function scheduleObservePrefetch(opts?: {
  scope?: 'active' | 'window' | 'screen' | 'full';
  windowHint?: string;
  delayMs?: number;
}): void {
  const scope = opts?.scope || 'active';
  const windowHint = String(opts?.windowHint || '').trim();
  const delayMs = Math.max(0, Math.min(800, Math.round(opts?.delayMs ?? 120)));
  if (prefetchTimer) {
    clearTimeout(prefetchTimer);
    prefetchTimer = null;
  }
  const snapGen = prefetchGen;
  prefetchTimer = setTimeout(() => {
    prefetchTimer = null;
    if (prefetchInflight || snapGen !== prefetchGen) return;
    prefetchInflight = true;
    const snapActionSeq = actionSeq;
    const snapStartedAt = Date.now();
    void observeDesktop({
      maxWidth: 1280,
      quality: 80,
      scope,
      windowHint: windowHint || undefined,
      maxMarks: 42,
    })
      .then((res) => {
        if (res && res.ok && snapGen === prefetchGen && snapActionSeq === actionSeq) {
          prefetchedObserve = {
            scope,
            windowHint,
            capturedAt: snapStartedAt,
            actionSeq: snapActionSeq,
            result: res,
          };
        }
      })
      .catch(() => {})
      .finally(() => {
        prefetchInflight = false;
      });
  }, delayMs);
  prefetchTimer.unref?.();
}

export function consumePrefetchedObserve(opts?: {
  scope?: 'active' | 'window' | 'screen' | 'full';
  windowHint?: string;
  maxAgeMs?: number;
}): ScreenCaptureResult | null {
  const entry = prefetchedObserve;
  if (!entry) return null;
  const maxAgeMs = Math.max(200, Math.min(3000, Math.round(opts?.maxAgeMs ?? 1400)));
  const age = Date.now() - entry.capturedAt;
  if (age > maxAgeMs) {
    prefetchedObserve = null;
    return null;
  }
  if (entry.actionSeq !== actionSeq || (lastActionAtMs > 0 && entry.capturedAt <= lastActionAtMs)) {
    prefetchedObserve = null;
    return null;
  }
  const wantScope = opts?.scope || 'active';
  const wantHint = String(opts?.windowHint || '').trim();
  if (entry.scope !== wantScope) return null;
  if (wantHint && entry.windowHint && entry.windowHint !== wantHint) return null;
  prefetchedObserve = null;
  return entry.result;
}

// Continuous background frame pipeline (client-side stage overlap: keeps a fresh ~25ms vision frame hot in RAM)
let pipelineTimer: ReturnType<typeof setInterval> | null = null;
let pipelineBusy = false;
let pipelineScope: 'active' | 'window' | 'screen' | 'full' = 'active';
let pipelineGen = 0;
let pipelineLatest: { capturedAt: number; scope: string; actionSeq: number; gen: number; result: ScreenCaptureResult } | null = null;
let pipelineFrames = 0;
let pipelineHits = 0;
let pipelineLastCaptureMs = 0;
let pipelineLastActivityAt = 0;

export function startFramePipeline(opts?: {
  scope?: 'active' | 'window' | 'screen' | 'full';
  intervalMs?: number;
  idleStopMs?: number;
}): void {
  const nextScope = opts?.scope || 'active';
  if (pipelineScope !== nextScope) {
    pipelineScope = nextScope;
    pipelineGen += 1;
    pipelineLatest = null;
  }
  pipelineLastActivityAt = Date.now();
  const intervalMs = Math.max(180, Math.min(1000, Math.round(opts?.intervalMs ?? 260)));
  const idleStopMs = Math.max(5_000, Math.min(120_000, Math.round(opts?.idleStopMs ?? 25_000)));
  if (pipelineTimer) return;
  pipelineTimer = setInterval(() => {
    if (Date.now() - pipelineLastActivityAt > idleStopMs) {
      stopFramePipeline();
      return;
    }
    if (pipelineBusy || captureDaemon.isBusy() || prefetchInflight) return;
    pipelineBusy = true;
    const snapGen = pipelineGen;
    const snapScope = pipelineScope;
    const snapActionSeq = actionSeq;
    const t0 = Date.now();
    void observeDesktop({
      maxWidth: 1280,
      quality: 74,
      scope: snapScope,
      maxMarks: 0,
    })
      .then((res) => {
        if (
          res &&
          res.ok &&
          pipelineTimer !== null &&
          snapGen === pipelineGen &&
          snapScope === pipelineScope &&
          snapActionSeq === actionSeq
        ) {
          pipelineFrames += 1;
          pipelineLastCaptureMs = Date.now() - t0;
          pipelineLatest = {
            capturedAt: t0,
            scope: snapScope,
            actionSeq: snapActionSeq,
            gen: snapGen,
            result: res,
          };
        }
      })
      .catch(() => {})
      .finally(() => {
        pipelineBusy = false;
      });
  }, intervalMs);
  pipelineTimer.unref?.();
}

export function stopFramePipeline(): void {
  if (pipelineTimer) {
    clearInterval(pipelineTimer);
    pipelineTimer = null;
  }
  pipelineGen += 1;
  pipelineLatest = null;
}

export function getLatestPipelineFrame(opts?: {
  scope?: 'active' | 'window' | 'screen' | 'full';
  maxAgeMs?: number;
}): ScreenCaptureResult | null {
  const entry = pipelineLatest;
  if (!entry) return null;
  if (entry.gen !== pipelineGen || entry.actionSeq !== actionSeq) return null;
  const maxAgeMs = Math.max(150, Math.min(2000, Math.round(opts?.maxAgeMs ?? 750)));
  if (Date.now() - entry.capturedAt > maxAgeMs) return null;
  if (lastActionAtMs > 0 && entry.capturedAt <= lastActionAtMs) return null;
  if (opts?.scope && entry.scope !== opts.scope) return null;
  pipelineHits += 1;
  return entry.result;
}

export function getFramePipelineStats(): {
  running: boolean;
  framesCaptured: number;
  cacheHits: number;
  lastCaptureMs: number;
} {
  return {
    running: pipelineTimer !== null,
    framesCaptured: pipelineFrames,
    cacheHits: pipelineHits,
    lastCaptureMs: pipelineLastCaptureMs,
  };
}
