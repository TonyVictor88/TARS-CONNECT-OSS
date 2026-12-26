// SPDX-License-Identifier: MIT
// Safe, bounded, Per-Monitor DPI-aware Windows desktop Observe/Act/Verify helper.
// Kept strictly under server/data/local/ so plugins/see/index.ts never imports child_process.

import { execFile } from 'node:child_process';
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

export function observeDesktop(opts?: {
  maxWidth?: number;
  quality?: number;
  scope?: 'active' | 'window' | 'screen' | 'full';
  windowHint?: string;
  screenIndex?: number;
  maxMarks?: number;
  lastClick?: { x: number; y: number } | null;
}): Promise<ScreenCaptureResult> {
  const w = Math.max(320, Math.min(1440, Math.round(opts?.maxWidth ?? 1280)));
  const q = Math.max(30, Math.min(88, Math.round(opts?.quality ?? 74)));
  const scope = opts?.scope || 'active';
  const args = [
    '-Mode', 'observe',
    '-MaxWidth', String(w),
    '-Quality', String(q),
    '-Scope', scope,
    '-MaxMarks', String(Math.max(10, Math.min(60, Math.round(opts?.maxMarks ?? 42)))),
  ];
  if (opts?.windowHint && opts.windowHint.trim()) {
    args.push('-WindowHint', opts.windowHint.trim().slice(0, 80));
  }
  if (typeof opts?.screenIndex === 'number' && Number.isInteger(opts.screenIndex) && opts.screenIndex >= 0) {
    args.push('-ScreenIndex', String(opts.screenIndex));
  }
  if (opts?.lastClick && Number.isFinite(opts.lastClick.x) && Number.isFinite(opts.lastClick.y)) {
    args.push(
      '-LastClickX', Math.max(0, Math.min(1, opts.lastClick.x)).toFixed(4),
      '-LastClickY', Math.max(0, Math.min(1, opts.lastClick.y)).toFixed(4),
    );
  }
  return runScript<ScreenCaptureResult>(args, 7500);
}

export function captureScreenJpeg(
  maxWidth = 1024,
  quality = 72,
  scope: 'active' | 'full' = 'active',
): Promise<ScreenCaptureResult> {
  const w = Math.max(320, Math.min(1280, Math.round(maxWidth)));
  const q = Math.max(30, Math.min(85, Math.round(quality)));
  return runScript<ScreenCaptureResult>(
    ['-Mode', 'capture', '-MaxWidth', String(w), '-Quality', String(q), '-Scope', scope],
    5000,
  );
}

export function performDesktopClick(
  mode: 'click' | 'dclick' | 'rclick',
  x: number,
  y: number,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const nx = Math.max(0, Math.min(1, Number(x) || 0.5));
  const ny = Math.max(0, Math.min(1, Number(y) || 0.5));
  const args = ['-Mode', mode, '-X', nx.toFixed(5), '-Y', ny.toFixed(5)];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5500);
}

export function performDesktopInvokePoint(
  x: number,
  y: number,
  opts?: { verify?: boolean; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const nx = Math.max(0, Math.min(1, Number(x) || 0.5));
  const ny = Math.max(0, Math.min(1, Number(y) || 0.5));
  const args = ['-Mode', 'invoke', '-X', nx.toFixed(5), '-Y', ny.toFixed(5)];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5500);
}

const ALLOWED_KEYS = new Set([
  'space', 'enter', 'esc', 'tab', 'backspace', 'delete',
  'left', 'up', 'right', 'down',
  'pageup', 'pagedown', 'home', 'end',
  'm', 'f', 'k', 'j', 'l',
]);

export function performDesktopKey(
  key: string,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const k = String(key || '').trim().toLowerCase();
  if (!ALLOWED_KEYS.has(k)) {
    return Promise.resolve({ ok: false, error: `key_not_allowed:${k}` });
  }
  const args = ['-Mode', 'key', '-Key', k];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5000);
}

const ALLOWED_HOTKEYS = new Set([
  'ctrl+l', 'ctrl+t', 'ctrl+w', 'ctrl+f', 'ctrl+a', 'ctrl+c', 'ctrl+v', 'ctrl+z',
  'ctrl+tab', 'ctrl+shift+tab', 'alt+left', 'alt+right', 'alt+tab', 'win+d',
]);

export function performDesktopHotkey(
  combo: string,
  opts?: { verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const c = String(combo || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!ALLOWED_HOTKEYS.has(c)) {
    return Promise.resolve({ ok: false, error: `hotkey_not_allowed:${c}` });
  }
  const args = ['-Mode', 'hotkey', '-Combo', c];
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5000);
}

export function performDesktopScroll(
  delta: number,
  opts?: { x?: number; y?: number; verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const d = Math.max(-1200, Math.min(1200, Math.round(Number(delta) || -480)));
  const args = ['-Mode', 'scroll', '-ScrollDelta', String(d)];
  if (typeof opts?.x === 'number' && typeof opts?.y === 'number') {
    args.push('-X', Math.max(0, Math.min(1, opts.x)).toFixed(5), '-Y', Math.max(0, Math.min(1, opts.y)).toFixed(5));
  } else {
    args.push('-X', '-1', '-Y', '-1');
  }
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5000);
}

export function performDesktopType(
  text: string,
  opts?: { submit?: boolean; verify?: boolean; focusHwnd?: number | null; screenRect?: ScreenRect | null },
): Promise<DesktopActionResult> {
  const safe = String(text || '').slice(0, 240);
  if (!safe) return Promise.resolve({ ok: false, error: 'text_empty' });
  const args = ['-Mode', 'type', '-Text', safe];
  if (opts?.submit) args.push('-Submit');
  appendVerifyArgs(args, opts);
  return runScript<DesktopActionResult>(args, 5500);
}
