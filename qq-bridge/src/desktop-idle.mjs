// Windows 用户键鼠空闲时间探测（零外部依赖 · 显式依赖注入 · fail-closed）
// 探测失败时一律返回 { ok: false, idleSec: 0 }（视作用户正在使用电脑，绝不抢鼠）。

import { execFile } from 'node:child_process';

const PS_IDLE_SCRIPT = [
  'Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class TarsIdle {',
  '  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
  '  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
  '  public static uint GetIdleMs() {',
  '    var lii = new LASTINPUTINFO(); lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));',
  '    if (!GetLastInputInfo(ref lii)) return 0;',
  '    return unchecked((uint)Environment.TickCount - lii.dwTime);',
  '  }',
  '}',
  '"@',
  'Write-Output ([TarsIdle]::GetIdleMs())',
].join('\n');

/**
 * 读取当前系统键鼠空闲秒数（非 Windows 或失败一律 fail-closed 回 idleSec=0）。
 * @param {{ platform?: string, runPowerShell?: () => Promise<string> }} deps
 * @returns {Promise<{ ok: boolean, idleSec: number, idleMs: number, error?: string }>}
 */
export async function probeUserIdleSec(deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    return { ok: false, idleSec: 0, idleMs: 0, error: 'unsupported_platform' };
  }
  const runPs = deps.runPowerShell ?? (() => new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_IDLE_SCRIPT],
      { timeout: 3000, windowsHide: true },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout ?? '').trim());
      }
    );
  }));
  try {
    const raw = await runPs();
    const ms = Number(String(raw ?? '').trim());
    if (!Number.isFinite(ms) || ms < 0) {
      return { ok: false, idleSec: 0, idleMs: 0, error: 'invalid_idle_output' };
    }
    return { ok: true, idleMs: Math.round(ms), idleSec: Math.round((ms / 1000) * 10) / 10 };
  } catch (err) {
    return { ok: false, idleSec: 0, idleMs: 0, error: String(err?.message ?? err).slice(0, 80) };
  }
}

/**
 * 读取当前生效的态势感知热度档位（只读 user-data/activity-policy.json，零新配置真源）。
 */
export function readActivityHeatLevelSync(policyFilePath, fsMod) {
  try {
    if (!fsMod || !policyFilePath || !fsMod.existsSync(policyFilePath)) {
      return { heatLevel: 'normal', paused: false, source: 'default' };
    }
    const raw = JSON.parse(fsMod.readFileSync(policyFilePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return { heatLevel: 'normal', paused: false, source: 'default' };
    const now = Date.now();
    const paused = raw.pauseUntil != null && Number(raw.pauseUntil) > now;
    const boost = raw.localBoost;
    const boostActive = boost && typeof boost === 'object' && Number(boost.expiresAt) > now && typeof boost.level === 'string';
    const heatLevel = boostActive ? boost.level : (typeof raw.localDefault === 'string' ? raw.localDefault : 'normal');
    return { heatLevel, paused, source: 'activity-policy' };
  } catch {
    return { heatLevel: 'quiet', paused: true, source: 'corrupt_fail_closed' };
  }
}
