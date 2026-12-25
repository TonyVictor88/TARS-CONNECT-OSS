// SPDX-License-Identifier: MIT
// Thin Node adapter over the existing `plugins/see/sidecar/dual_input.py` background driver.
// Dispatches background click/move/key via Win32 Touch Injection / PostMessageW without hijacking user cursor.
// Zero global singletons, zero npm deps, base64-encoded JSON input to prevent command injection.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DUAL_INPUT_DIR = path.resolve(HERE, '../../plugins/see/sidecar');

/**
 * Translate a desktop-control action spec into a `DualBgDriver.apply_chunk` payload.
 * Returns null if the action cannot be executed safely in background mode.
 */
export function buildDualInputChunk(spec, rect = null) {
  if (!spec || typeof spec !== 'object') return null;
  if (spec.action === 'move' && Number.isFinite(Number(spec.x)) && Number.isFinite(Number(spec.y))) {
    return {
      mouseMode: 'abs',
      absPos: { x: Math.round(Number(spec.x)), y: Math.round(Number(spec.y)) },
      mouseButtons: [],
    };
  }
  if (spec.action === 'click' && Number.isFinite(Number(spec.x)) && Number.isFinite(Number(spec.y))) {
    const btn = String(spec.button || 'left').toLowerCase();
    if (btn === 'middle') return null; // DualBgDriver supports left/right PostMessage buttons
    return {
      mouseMode: 'abs',
      absPos: { x: Math.round(Number(spec.x)), y: Math.round(Number(spec.y)) },
      mouseButtons: spec.double === true ? [btn, btn] : [btn],
    };
  }
  if (spec.action === 'key' && typeof spec.key === 'string' && spec.key.trim()) {
    const parts = spec.key.toUpperCase().split('+').filter(Boolean);
    if (parts.length === 1) {
      return { keysTap: parts, keysHold: [] };
    }
    // Hold modifiers + tap final key
    return {
      keysHold: parts.slice(0, -1),
      keysTap: [parts[parts.length - 1]],
    };
  }
  if (spec.action === 'wait') {
    return { waitMs: Math.max(50, Math.min(5000, Math.round(Number(spec.ms) || 100))), _rect: rect };
  }
  return null;
}

/**
 * Create a background input executor reusing `plugins/see/sidecar/dual_input.py`.
 * Fails closed when target window title / hwnd is missing or Python sidecar is unavailable.
 */
export function createBackgroundInputExecutor({
  pythonExe = process.env.TARS_BG_PYTHON || 'python',
  sidecarDir = DEFAULT_DUAL_INPUT_DIR,
  spawnImpl = spawn,
  timeoutMs = 10_000,
} = {}) {
  const dualInputPath = path.join(sidecarDir, 'dual_input.py');

  async function execute(stepsPayload, { targetTitle = '', hwnd = 0, beforeStep } = {}) {
    if (!fs.existsSync(dualInputPath)) {
      return { ok: false, error: 'dual_input_sidecar_missing' };
    }
    const cleanTitle = String(targetTitle || '').trim();
    const numericHwnd = Number.isInteger(Number(hwnd)) && Number(hwnd) > 0 ? Number(hwnd) : 0;
    if (!cleanTitle && numericHwnd === 0) {
      return { ok: false, error: 'background_input_requires_window' };
    }
    const chunks = [];
    for (const step of Array.isArray(stepsPayload) ? stepsPayload : []) {
      const ch = buildDualInputChunk(step);
      if (!ch) {
        return { ok: false, error: `background_action_unsupported:${step?.action || 'unknown'}` };
      }
      chunks.push({ action: step.action, chunk: ch });
    }
    if (typeof beforeStep === 'function' && beforeStep() !== true) {
      return { ok: false, cancelled: true, error: 'cancelled_before_background_input' };
    }

    const reqObj = { sidecarDir, targetTitle: cleanTitle, hwnd: numericHwnd, chunks };
    const reqB64 = Buffer.from(JSON.stringify(reqObj), 'utf8').toString('base64');
    const pyCode = [
      'import base64, ctypes, json, sys, time',
      'from ctypes import wintypes',
      `req = json.loads(base64.b64decode("${reqB64}").decode("utf-8"))`,
      'sys.path.insert(0, req["sidecarDir"])',
      'from dual_input import DualBgDriver',
      'u32 = ctypes.windll.user32',
      'hwnd = int(req.get("hwnd") or 0)',
      'title_needle = str(req.get("targetTitle") or "").strip().lower()',
      'if not hwnd and title_needle:',
      '    found = []',
      '    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)',
      '    def enum_cb(h, _lp):',
      '        if not u32.IsWindowVisible(h): return True',
      '        ln = u32.GetWindowTextLengthW(h)',
      '        if ln <= 0: return True',
      '        buf = ctypes.create_unicode_buffer(ln + 1)',
      '        u32.GetWindowTextW(h, buf, ln + 1)',
      '        if title_needle in buf.value.lower():',
      '            found.append(int(h))',
      '            return False',
      '        return True',
      '    u32.EnumWindows(enum_cb, 0)',
      '    hwnd = found[0] if found else 0',
      'if not hwnd:',
      '    print(json.dumps({"ok": False, "error": "target_window_not_found"}))',
      '    raise SystemExit(0)',
      'rect = wintypes.RECT()',
      'u32.GetWindowRect(hwnd, ctypes.byref(rect))',
      'w = max(1, rect.right - rect.left)',
      'h = max(1, rect.bottom - rect.top)',
      'drv = DualBgDriver(user32=u32)',
      'held = set()',
      'results = []',
      'for item in req["chunks"]:',
      '    ch = item["chunk"]',
      '    if "waitMs" in ch:',
      '        time.sleep(float(ch["waitMs"]) / 1000.0)',
      '        results.append({"action": "wait", "ms": int(ch["waitMs"])})',
      '    else:',
      '        held = drv.apply_chunk(hwnd, (rect.left, rect.top, w, h), ch, held)',
      '        results.append({"action": item["action"], "mode": "background", "hwnd": hwnd})',
      'if held:',
      '    drv.apply_chunk(hwnd, (rect.left, rect.top, w, h), {"keysHold": []}, held)',
      'print(json.dumps({"ok": True, "mode": "background", "hwnd": hwnd, "screenWidth": w, "screenHeight": h, "results": results}))',
    ].join('\n');

    return new Promise((resolve) => {
      const child = spawnImpl(pythonExe, ['-I', '-B', '-c', pyCode], { windowsHide: true });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch { /* ignore */ }
        resolve({ ok: false, error: `background_input_timeout:${timeoutMs}ms` });
      }, timeoutMs);
      child.stdout?.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: `background_python_spawn_failed:${err?.message ?? err}` });
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          resolve({ ok: false, error: stderr.trim().slice(0, 300) || `python_exit_${code}` });
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch {
          resolve({ ok: false, error: 'background_input_bad_output' });
        }
      });
    });
  }

  return { execute };
}
