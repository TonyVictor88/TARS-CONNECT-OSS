// SPDX-License-Identifier: MIT
// Safe, bounded, Per-Monitor DPI-aware Windows desktop Observe/Act/Verify helper.
// Kept strictly under server/data/local/ so plugins/see/index.ts never imports child_process.

import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PS_EXE =
  process.env.TARS_PWSH || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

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

function resolveScript(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = process.env.TARS_REPO_ROOT
    ? path.resolve(process.env.TARS_REPO_ROOT)
    : path.resolve(selfDir, '..', '..', '..');
  return path.join(repoRoot, 'scripts', 'desktop-act.ps1');
}

// Warm persistent JSON-line daemon (eliminates ~1.5s PowerShell/Add-Type cold start per step)
interface PendingReq {
  resolve: (val: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}
let daemonProc: ChildProcessWithoutNullStreams | null = null;
let daemonReadyPromise: Promise<boolean> | null = null;
let daemonStdoutBuf = '';
let daemonSeq = 0;
const daemonPending = new Map<number, PendingReq>();

function rejectAllPending(reason: string): void {
  for (const [, p] of daemonPending) {
    clearTimeout(p.timer);
    p.resolve({ ok: false, error: reason });
  }
  daemonPending.clear();
}

function ensureDaemon(): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false);
  if (daemonProc && !daemonProc.killed && daemonReadyPromise) return daemonReadyPromise;
  const scriptPath = resolveScript();
  if (!existsSync(scriptPath)) return Promise.resolve(false);

  daemonStdoutBuf = '';
  daemonReadyPromise = new Promise<boolean>((resolveReady) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolveReady(ok);
    };
    const readyTimer = setTimeout(() => finish(false), 6000);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(
        PS_EXE,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath, '-Mode', 'daemon'],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
    } catch {
      clearTimeout(readyTimer);
      finish(false);
      return;
    }
    daemonProc = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      daemonStdoutBuf += chunk;
      let idx: number;
      while ((idx = daemonStdoutBuf.indexOf('\n')) >= 0) {
        const line = daemonStdoutBuf.slice(0, idx).trim();
        daemonStdoutBuf = daemonStdoutBuf.slice(idx + 1);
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
        const pending = daemonPending.get(id);
        if (pending) {
          daemonPending.delete(id);
          clearTimeout(pending.timer);
          pending.resolve(msg);
        }
      }
    });
    child.on('exit', () => {
      clearTimeout(readyTimer);
      if (daemonProc === child) {
        daemonProc = null;
        daemonReadyPromise = null;
      }
      rejectAllPending('daemon_exited');
      finish(false);
    });
    child.on('error', () => {
      clearTimeout(readyTimer);
      if (daemonProc === child) {
        daemonProc = null;
        daemonReadyPromise = null;
      }
      rejectAllPending('daemon_error');
      finish(false);
    });
    if (typeof child.unref === 'function') child.unref();
  });
  return daemonReadyPromise;
}

export function disposeDesktopActDaemon(): void {
  const p = daemonProc;
  daemonProc = null;
  daemonReadyPromise = null;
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
  rejectAllPending('daemon_disposed');
}

type DaemonCallOutcome<T> =
  | { status: 'ok'; value: T }
  | { status: 'not_sent' }
  | { status: 'timeout' };

async function callDaemon<T>(payload: Record<string, unknown>, timeoutMs = 5500): Promise<DaemonCallOutcome<T>> {
  const ok = await ensureDaemon();
  if (!ok || !daemonProc || daemonProc.killed) return { status: 'not_sent' };
  const id = ++daemonSeq;
  return new Promise<DaemonCallOutcome<T>>((resolve) => {
    const timer = setTimeout(() => {
      daemonPending.delete(id);
      // Command was already written to stdin; mark timeout as unknown outcome so callers never double-dispatch (HUD-10).
      resolve({ status: 'timeout' });
    }, timeoutMs);
    daemonPending.set(id, {
      resolve: (v) => resolve({ status: 'ok', value: v as T }),
      timer,
    });
    try {
      daemonProc?.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, 'utf8');
    } catch {
      daemonPending.delete(id);
      clearTimeout(timer);
      resolve({ status: 'not_sent' });
    }
  });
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
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): void {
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
  lastClick?: { x: number; y: number } | null;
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
  const reg = opts?.region;
  const hasReg = Boolean(reg && Number.isFinite(reg.x) && Number.isFinite(reg.y) && Number.isFinite(reg.w) && Number.isFinite(reg.h) && reg.w > 0.05 && reg.h > 0.05);
  const rx = hasReg ? Math.max(0, Math.min(0.95, Number(reg!.x))) : -1;
  const ry = hasReg ? Math.max(0, Math.min(0.95, Number(reg!.y))) : -1;
  const rw = hasReg ? Math.max(0.06, Math.min(1, Number(reg!.w))) : 0;
  const rh = hasReg ? Math.max(0.06, Math.min(1, Number(reg!.h))) : 0;

  const fast = await callDaemon<ScreenCaptureResult>({
    mode: 'observe', maxWidth, quality, scope, maxMarks, windowHint, screenIndex, lastClickX, lastClickY,
    x: rx, y: ry, toX: rw, toY: rh,
  }, 6000);
  if (fast && typeof fast.ok === 'boolean') return fast;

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
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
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
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const nx = Math.max(0, Math.min(1, Number(x) || 0.5));
  const ny = Math.max(0, Math.min(1, Number(y) || 0.5));
  const sr = opts?.screenRect;
  const fast = await callDaemon<DesktopActionResult>({
    mode, x: nx, y: ny,
    focusHwnd: opts?.focusHwnd || 0,
    verifyDiff: Boolean(opts?.verify),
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
  'ctrl+shift+t', 'ctrl+tab', 'ctrl+shift+tab', 'alt+left', 'alt+right', 'alt+tab', 'win+d',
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
  opts?: { x?: number; y?: number; verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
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
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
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
