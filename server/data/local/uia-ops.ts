// SPDX-License-Identifier: MIT
// Read-only Windows UI Automation foreground window element tree probe.
// Kept strictly under server/data/local/ so plugins/see/index.ts never imports child_process.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PS_EXE =
  process.env.TARS_PWSH || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

export interface UiaElementItem {
  readonly name: string;
  readonly type: string;
  readonly isPassword: boolean;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface UiaTreeResult {
  readonly ok: boolean;
  readonly platformSupported: boolean;
  readonly window?: {
    readonly title: string;
    readonly className: string;
    readonly processId: number;
    readonly bounds: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  } | null;
  readonly count: number;
  readonly items: readonly UiaElementItem[];
  readonly error?: string;
}

function resolveUiaScript(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = process.env.TARS_REPO_ROOT
    ? path.resolve(process.env.TARS_REPO_ROOT)
    : path.resolve(selfDir, '..', '..', '..');
  return path.join(repoRoot, 'scripts', 'uia-tree.ps1');
}

export async function getForegroundUiaTree(maxNodes = 40): Promise<UiaTreeResult> {
  if (process.platform !== 'win32') {
    return { ok: false, platformSupported: false, count: 0, items: [], error: 'windows_only' };
  }
  const scriptPath = resolveUiaScript();
  if (!existsSync(scriptPath)) {
    return { ok: false, platformSupported: true, count: 0, items: [], error: 'uia_script_missing' };
  }
  const safeMax = Math.max(5, Math.min(120, Math.round(Number(maxNodes) || 40)));
  return new Promise((resolve) => {
    execFile(
      PS_EXE,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath, '-MaxNodes', String(safeMax)],
      { windowsHide: true, timeout: 6000, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, platformSupported: true, count: 0, items: [], error: String(err.message || err) });
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout || '').trim()) as Partial<UiaTreeResult>;
          const items = Array.isArray(parsed.items) ? parsed.items : [];
          resolve({
            ok: parsed.ok === true,
            platformSupported: true,
            window: parsed.window ?? null,
            count: items.length,
            items,
            ...(parsed.error ? { error: String(parsed.error) } : {}),
          });
        } catch (parseErr) {
          resolve({
            ok: false,
            platformSupported: true,
            count: 0,
            items: [],
            error: `uia_parse_error: ${String((parseErr as Error)?.message || parseErr)}`,
          });
        }
      },
    );
  });
}
