// SPDX-License-Identifier: MIT
// Safe, bounded Windows screen capture & desktop click helper.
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

export interface ScreenCaptureResult {
  readonly ok: boolean;
  readonly scope?: 'active' | 'full';
  readonly mime?: string;
  readonly width?: number;
  readonly height?: number;
  readonly rect?: ScreenRect;
  readonly vs?: ScreenRect;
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
  readonly error?: string;
}

function resolveScript(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = process.env.TARS_REPO_ROOT
    ? path.resolve(process.env.TARS_REPO_ROOT)
    : path.resolve(selfDir, '..', '..', '..');
  return path.join(repoRoot, 'scripts', 'desktop-act.ps1');
}

function runScript<T>(args: string[], timeoutMs = 5000): Promise<T> {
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
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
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
  mode: 'click' | 'dclick',
  x: number,
  y: number,
): Promise<DesktopActionResult> {
  const nx = Math.max(0, Math.min(1, Number(x) || 0.5));
  const ny = Math.max(0, Math.min(1, Number(y) || 0.5));
  return runScript<DesktopActionResult>(
    ['-Mode', mode, '-X', nx.toFixed(4), '-Y', ny.toFixed(4)],
    4000,
  );
}

const ALLOWED_KEYS = new Set([
  'space', 'enter', 'esc',
  'left', 'up', 'right', 'down',
  'pageup', 'pagedown',
  'm', 'f', 'k',
]);

export function performDesktopKey(key: string): Promise<DesktopActionResult> {
  const k = String(key || '').trim().toLowerCase();
  if (!ALLOWED_KEYS.has(k)) {
    return Promise.resolve({ ok: false, error: `key_not_allowed:${k}` });
  }
  return runScript<DesktopActionResult>(['-Mode', 'key', '-Key', k], 3000);
}

export function performDesktopScroll(delta: number): Promise<DesktopActionResult> {
  const d = Math.max(-1200, Math.min(1200, Math.round(Number(delta) || -360)));
  return runScript<DesktopActionResult>(['-Mode', 'scroll', '-ScrollDelta', String(d)], 3000);
}
