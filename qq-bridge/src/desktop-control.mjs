// 本机桌面键鼠操控模块（供现有本地模型 LMC CHAT / Vivian 直接操控电脑，与 Lumine 2 专用模型解耦）
//
// 设计原则：
//   - 零外部 npm 依赖，纯逻辑与 I/O 边界分离，支持完整离线单测（显式依赖注入）。
//   - 复用 frame-diff-guard.mjs：每次动作/截图自动做前后帧 SHA-256 去重与滑窗摘要（默认 12 帧 / 上限 36 帧）。
//   - 支持单步与 batch（最多 8 步合并进一次 PowerShell 调用，减少冷启动开销）。
//   - 默认安全边界：坐标裁剪到屏幕范围、拦截危险系统热键（ctrl+alt+del / win+l / ctrl+shift+esc）。
import { spawn } from 'node:child_process';
import { createActionFrameTracker } from './frame-diff-guard.mjs';

export const DESKTOP_ACTIONS = Object.freeze([
  'status',
  'screenshot',
  'ui_tree',
  'move',
  'click',
  'drag',
  'scroll',
  'type',
  'key',
  'focus_window',
  'wait',
  'batch',
]);

export const MAX_BATCH_STEPS = 8;
export const MAX_TYPE_CHARS = 1000;
export const MAX_WAIT_MS = 5000;
export const MIN_WAIT_MS = 50;
export const DEFAULT_MIN_ACTION_GAP_MS = 80;

/** 常见按键 → Windows Virtual-Key Code 映射（零依赖，统一小写）。 */
export const VK_MAP = Object.freeze({
  // 控制键
  enter: 0x0d, return: 0x0d,
  escape: 0x1b, esc: 0x1b,
  tab: 0x09,
  space: 0x20, ' ': 0x20,
  backspace: 0x08, bs: 0x08,
  delete: 0x2e, del: 0x2e,
  insert: 0x2d, ins: 0x2d,
  home: 0x24, end: 0x23,
  pageup: 0x21, pgup: 0x21,
  pagedown: 0x22, pgdn: 0x22,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28,
  // 修饰键
  ctrl: 0x11, control: 0x11,
  alt: 0x12, menu: 0x12,
  shift: 0x10,
  win: 0x5b, super: 0x5b, meta: 0x5b, lwin: 0x5b,
  // 功能键 F1-F12
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73,
  f5: 0x74, f6: 0x75, f7: 0x76, f8: 0x77,
  f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
  // 数字 0-9
  '0': 0x30, '1': 0x31, '2': 0x32, '3': 0x33, '4': 0x34,
  '5': 0x35, '6': 0x36, '7': 0x37, '8': 0x38, '9': 0x39,
  // 字母 a-z
  a: 0x41, b: 0x42, c: 0x43, d: 0x44, e: 0x45, f: 0x46, g: 0x47,
  h: 0x48, i: 0x49, j: 0x4a, k: 0x4b, l: 0x4c, m: 0x4d, n: 0x4e,
  o: 0x4f, p: 0x50, q: 0x51, r: 0x52, s: 0x53, t: 0x54, u: 0x55,
  v: 0x56, w: 0x57, x: 0x58, y: 0x59, z: 0x5a,
});

const MODIFIER_CANON = Object.freeze({
  control: 'ctrl', ctrl: 'ctrl',
  alt: 'alt', menu: 'alt',
  shift: 'shift',
  win: 'win', super: 'win', meta: 'win', lwin: 'win',
});

/** 默认硬拦的危险组合键（已归一化排序）。 */
const BLOCKED_COMBOS = new Set([
  'alt+ctrl+del',
  'ctrl+esc+shift',
  'l+win',
  'ctrl+l+win',
]);

export function normalizeDesktopConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const gap = Number(src.minActionGapMs);
  const maxFrames = Number(src.maxTrackerFrames);
  return {
    enabled: src.enabled !== false,
    allowDangerousHotkeys: src.allowDangerousHotkeys === true,
    allowGroupCaller: src.allowGroupCaller === true,
    minActionGapMs: Number.isFinite(gap) && gap >= 0 ? Math.min(2000, Math.round(gap)) : DEFAULT_MIN_ACTION_GAP_MS,
    maxTrackerFrames: Number.isInteger(maxFrames) && maxFrames >= 1 && maxFrames <= 36 ? maxFrames : 12,
  };
}

export function clampCoords(x, y, screenW = 2560, screenH = 1440) {
  const w = Math.max(1, Math.round(Number(screenW) || 2560));
  const h = Math.max(1, Math.round(Number(screenH) || 1440));
  const nx = Math.round(Number(x));
  const ny = Math.round(Number(y));
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
    return { ok: false, error: '坐标 x/y 必须是有效数字' };
  }
  return {
    ok: true,
    x: Math.max(0, Math.min(w - 1, nx)),
    y: Math.max(0, Math.min(h - 1, ny)),
    clamped: nx < 0 || nx >= w || ny < 0 || ny >= h,
  };
}

/**
 * 解析并校验按键/组合键（如 "enter"、"ctrl+s"、"alt+tab"、"w"）。
 * @returns {{ ok: true, keys: string[], vks: number[], canonical: string } | { ok: false, error: string }}
 */
export function validateKeyCombo(input, { allowDangerousHotkeys = false } = {}) {
  const raw = String(input ?? '').trim().toLowerCase();
  if (!raw) return { ok: false, error: 'key 不能为空' };
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length || parts.length > 4) {
    return { ok: false, error: 'key 格式无效（最多 4 键组合，如 ctrl+shift+t）' };
  }
  const vks = [];
  const norm = [];
  for (const part of parts) {
    const vk = VK_MAP[part];
    if (vk === undefined) {
      return { ok: false, error: `不支持的按键名：${part}` };
    }
    const canon = MODIFIER_CANON[part] || (part === 'return' ? 'enter' : part === 'escape' ? 'esc' : part === 'delete' ? 'del' : part);
    vks.push(vk);
    norm.push(canon);
  }
  const canonical = [...new Set(norm)].sort().join('+');
  if (!allowDangerousHotkeys && BLOCKED_COMBOS.has(canonical)) {
    return { ok: false, error: `安全拦截：禁止执行高危系统热键 ${raw}` };
  }
  return { ok: true, keys: norm, vks, canonical };
}

/**
 * 校验单条动作参数（纯函数）。
 */
export function validateDesktopAction(input = {}, cfg = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '请求体必须是对象' };
  }
  const action = String(input.action ?? '').trim().toLowerCase();
  if (!DESKTOP_ACTIONS.includes(action)) {
    return { ok: false, error: `未知 action：${action || '(空)'}；允许：${DESKTOP_ACTIONS.join(' / ')}` };
  }
  const config = normalizeDesktopConfig(cfg);

  if (action === 'move' || action === 'click') {
    if (!Number.isFinite(Number(input.x)) || !Number.isFinite(Number(input.y))) {
      return { ok: false, error: `${action} 需要数值坐标 x 和 y` };
    }
    const button = input.button === undefined ? 'left' : String(input.button).toLowerCase();
    if (!['left', 'right', 'middle'].includes(button)) {
      return { ok: false, error: 'button 只能是 left / right / middle' };
    }
    const inputMode = input.inputMode === 'background' ? 'background' : 'foreground';
    const targetTitle = typeof input.targetTitle === 'string' ? input.targetTitle.trim().slice(0, 120) : '';
    const hwnd = Number.isInteger(Number(input.hwnd)) && Number(input.hwnd) > 0 ? Number(input.hwnd) : 0;
    return {
      ok: true,
      spec: {
        action,
        x: Math.round(Number(input.x)),
        y: Math.round(Number(input.y)),
        button,
        double: input.double === true,
        inputMode,
        ...(targetTitle ? { targetTitle } : {}),
        ...(hwnd ? { hwnd } : {}),
        verify: action === 'click' ? input.verify !== false : input.verify === true,
      },
    };
  }

  if (action === 'drag') {
    const nums = ['x', 'y', 'toX', 'toY'].map((k) => Number(input[k]));
    if (nums.some((n) => !Number.isFinite(n))) {
      return { ok: false, error: 'drag 需要数值坐标 x, y, toX, toY' };
    }
    return {
      ok: true,
      spec: {
        action,
        x: Math.round(nums[0]),
        y: Math.round(nums[1]),
        toX: Math.round(nums[2]),
        toY: Math.round(nums[3]),
        verify: input.verify !== false,
      },
    };
  }

  if (action === 'scroll') {
    const delta = Number(input.delta ?? input.amount ?? 0);
    if (!Number.isFinite(delta) || delta === 0) {
      return { ok: false, error: 'scroll 需要非零 delta（正=上滚，负=下滚）' };
    }
    const clamped = Math.max(-20, Math.min(20, Math.round(delta)));
    const hasCoords = Number.isFinite(Number(input.x)) && Number.isFinite(Number(input.y));
    return {
      ok: true,
      spec: {
        action,
        delta: clamped,
        ...(hasCoords ? { x: Math.round(Number(input.x)), y: Math.round(Number(input.y)) } : {}),
        verify: input.verify === true,
      },
    };
  }

  if (action === 'type') {
    const text = String(input.text ?? '');
    if (!text) return { ok: false, error: 'type 需要非空 text' };
    if (text.length > MAX_TYPE_CHARS) {
      return { ok: false, error: `type 文本过长（${text.length} > ${MAX_TYPE_CHARS}）` };
    }
    return { ok: true, spec: { action, text, pressEnter: input.pressEnter === true, verify: input.verify === true } };
  }

  if (action === 'key') {
    const parsed = validateKeyCombo(input.key, { allowDangerousHotkeys: config.allowDangerousHotkeys });
    if (!parsed.ok) return parsed;
    const inputMode = input.inputMode === 'background' ? 'background' : 'foreground';
    const targetTitle = typeof input.targetTitle === 'string' ? input.targetTitle.trim().slice(0, 120) : '';
    const hwnd = Number.isInteger(Number(input.hwnd)) && Number(input.hwnd) > 0 ? Number(input.hwnd) : 0;
    return {
      ok: true,
      spec: {
        action,
        key: parsed.canonical,
        vks: parsed.vks,
        inputMode,
        ...(targetTitle ? { targetTitle } : {}),
        ...(hwnd ? { hwnd } : {}),
        verify: input.verify === true,
      },
    };
  }

  if (action === 'ui_tree') {
    const title = typeof input.title === 'string' ? input.title.trim().slice(0, 120) : '';
    const maxItems = Number.isInteger(Number(input.maxItems))
      ? Math.max(1, Math.min(120, Number(input.maxItems)))
      : 60;
    return { ok: true, spec: { action, title, maxItems } };
  }

  if (action === 'focus_window') {
    const title = String(input.title ?? '').trim().slice(0, 120);
    if (!title) return { ok: false, error: 'focus_window 需要非空 title' };
    return { ok: true, spec: { action, title, verify: input.verify !== false } };
  }

  if (action === 'wait') {
    const ms = Number(input.ms ?? 300);
    if (!Number.isFinite(ms)) return { ok: false, error: 'wait 需要数值 ms' };
    return { ok: true, spec: { action, ms: Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, Math.round(ms))) } };
  }

  if (action === 'batch') {
    const steps = Array.isArray(input.steps) ? input.steps : null;
    if (!steps || steps.length === 0) return { ok: false, error: 'batch 需要非空 steps 数组' };
    if (steps.length > MAX_BATCH_STEPS) {
      return { ok: false, error: `batch 最多允许 ${MAX_BATCH_STEPS} 步（当前 ${steps.length}）` };
    }
    const compiled = [];
    for (let i = 0; i < steps.length; i += 1) {
      const sub = steps[i];
      if (!sub || sub.action === 'batch' || sub.action === 'status' || sub.action === 'screenshot' || sub.action === 'ui_tree') {
        return { ok: false, error: `batch 第 ${i + 1} 步不允许嵌套 ${sub?.action || '(空)'}` };
      }
      const res = validateDesktopAction({ ...sub, verify: false }, config);
      if (!res.ok) return { ok: false, error: `batch 第 ${i + 1} 步无效：${res.error}` };
      compiled.push(res.spec);
    }
    return { ok: true, spec: { action, steps: compiled, verify: input.verify !== false } };
  }

  return { ok: true, spec: { action, target: input.target, title: input.title, region: input.region } };
}

/** 构造单次 PowerShell Win32 脚本（所有输入走 base64 JSON，杜绝命令注入）。 */
export function buildWin32Script(stepsPayload, guardSteps = false) {
  // A single child still handles the batch. Ask the parent before starting each
  // native step, including the first one after a potentially slow cold start.
  const guard = guardSteps ? `
  [Console]::Out.WriteLine('TARS_STEP')
  [Console]::Out.Flush()
  if ([Console]::In.ReadLine() -ne 'go') { $cancelled = $true; break }` : '';
  const b64 = Buffer.from(JSON.stringify(stepsPayload), 'utf8').toString('base64');
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class TarsDesktopNative {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
$json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))
$steps = $json | ConvertFrom-Json
$sw = [TarsDesktopNative]::GetSystemMetrics(0)
$sh = [TarsDesktopNative]::GetSystemMetrics(1)
if ($sw -le 0) { $sw = 2560 }
if ($sh -le 0) { $sh = 1440 }
$results = @()

function Clamp-Coord([int]$v, [int]$maxv) {
  if ($v -lt 0) { return 0 }
  if ($v -ge $maxv) { return $maxv - 1 }
  return $v
}

$cancelled = $false
foreach ($s in $steps) {${guard}
  switch ($s.action) {
    'status' {
      $pt = New-Object TarsDesktopNative+POINT
      [void][TarsDesktopNative]::GetCursorPos([ref]$pt)
      $hwnd = [TarsDesktopNative]::GetForegroundWindow()
      $sb = New-Object System.Text.StringBuilder 512
      [void][TarsDesktopNative]::GetWindowText($hwnd, $sb, 512)
      $results += @{ action='status'; screenWidth=$sw; screenHeight=$sh; cursorX=$pt.X; cursorY=$pt.Y; activeWindow=$sb.ToString() }
    }
    'move' {
      $x = Clamp-Coord ([int]$s.x) $sw
      $y = Clamp-Coord ([int]$s.y) $sh
      [void][TarsDesktopNative]::SetCursorPos($x, $y)
      $results += @{ action='move'; x=$x; y=$y }
    }
    'click' {
      $x = Clamp-Coord ([int]$s.x) $sw
      $y = Clamp-Coord ([int]$s.y) $sh
      [void][TarsDesktopNative]::SetCursorPos($x, $y)
      Start-Sleep -Milliseconds 30
      $down = 0x0002; $up = 0x0004
      if ($s.button -eq 'right') { $down = 0x0008; $up = 0x0010 }
      elseif ($s.button -eq 'middle') { $down = 0x0020; $up = 0x0040 }
      $times = if ($s.double -eq $true) { 2 } else { 1 }
      for ($i=0; $i -lt $times; $i++) {
        [TarsDesktopNative]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 25
        [TarsDesktopNative]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
        if ($i -lt $times - 1) { Start-Sleep -Milliseconds 60 }
      }
      $results += @{ action='click'; x=$x; y=$y; button=$s.button; double=($s.double -eq $true) }
    }
    'drag' {
      $x1 = Clamp-Coord ([int]$s.x) $sw
      $y1 = Clamp-Coord ([int]$s.y) $sh
      $x2 = Clamp-Coord ([int]$s.toX) $sw
      $y2 = Clamp-Coord ([int]$s.toY) $sh
      [void][TarsDesktopNative]::SetCursorPos($x1, $y1)
      Start-Sleep -Milliseconds 30
      [TarsDesktopNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      for ($i=1; $i -le 10; $i++) {
        $ix = [int]($x1 + ($x2 - $x1) * $i / 10)
        $iy = [int]($y1 + ($y2 - $y1) * $i / 10)
        [void][TarsDesktopNative]::SetCursorPos($ix, $iy)
        Start-Sleep -Milliseconds 18
      }
      [TarsDesktopNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      $results += @{ action='drag'; from=@($x1,$y1); to=@($x2,$y2) }
    }
    'scroll' {
      if ($null -ne $s.x -and $null -ne $s.y) {
        $x = Clamp-Coord ([int]$s.x) $sw
        $y = Clamp-Coord ([int]$s.y) $sh
        [void][TarsDesktopNative]::SetCursorPos($x, $y)
      }
      $wheelData = [int]$s.delta * 120
      [TarsDesktopNative]::mouse_event(0x0800, 0, 0, $wheelData, [UIntPtr]::Zero)
      $results += @{ action='scroll'; delta=[int]$s.delta }
    }
    'key' {
      foreach ($vk in $s.vks) {
        [TarsDesktopNative]::keybd_event([byte]$vk, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 15
      }
      $rev = @($s.vks); [array]::Reverse($rev)
      foreach ($vk in $rev) {
        [TarsDesktopNative]::keybd_event([byte]$vk, 0, 0x0002, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 15
      }
      $results += @{ action='key'; key=$s.key }
    }
    'type' {
      Set-Clipboard -Value ([string]$s.text)
      Start-Sleep -Milliseconds 25
      [TarsDesktopNative]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
      [TarsDesktopNative]::keybd_event(0x56, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 25
      [TarsDesktopNative]::keybd_event(0x56, 0, 0x0002, [UIntPtr]::Zero)
      [TarsDesktopNative]::keybd_event(0x11, 0, 0x0002, [UIntPtr]::Zero)
      if ($s.pressEnter -eq $true) {
        Start-Sleep -Milliseconds 40
        [TarsDesktopNative]::keybd_event(0x0D, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 20
        [TarsDesktopNative]::keybd_event(0x0D, 0, 0x0002, [UIntPtr]::Zero)
      }
      $results += @{ action='type'; chars=([string]$s.text).Length; pressEnter=($s.pressEnter -eq $true) }
    }
    'focus_window' {
      $needle = ([string]$s.title).ToLowerInvariant()
      $found = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle.ToLowerInvariant().Contains($needle) } | Select-Object -First 1
      if ($null -eq $found) {
        $results += @{ action='focus_window'; ok=$false; error="未找到标题包含 $($s.title) 的窗口" }
      } else {
        [void][TarsDesktopNative]::ShowWindow($found.MainWindowHandle, 9)
        [void][TarsDesktopNative]::SetForegroundWindow($found.MainWindowHandle)
        $results += @{ action='focus_window'; ok=$true; title=$found.MainWindowTitle; pid=$found.Id }
      }
    }
    'wait' {
      Start-Sleep -Milliseconds ([int]$s.ms)
      $results += @{ action='wait'; ms=[int]$s.ms }
    }
    'ui_tree' {
      Add-Type -AssemblyName UIAutomationClient
      Add-Type -AssemblyName UIAutomationTypes
      $targetHwnd = [TarsDesktopNative]::GetForegroundWindow()
      if ($null -ne $s.title -and ([string]$s.title).Trim().Length -gt 0) {
        $needle = ([string]$s.title).ToLowerInvariant()
        $found = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle.ToLowerInvariant().Contains($needle) } | Select-Object -First 1
        if ($null -ne $found) { $targetHwnd = $found.MainWindowHandle }
      }
      $rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($targetHwnd)
      $maxN = if ($s.maxItems -gt 0) { [int]$s.maxItems } else { 60 }
      $cond = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)
      $nodes = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
      $items = @()
      foreach ($el in $nodes) {
        if ($items.Count -ge $maxN) { break }
        $nm = $el.Current.Name
        $aid = $el.Current.AutomationId
        $ct = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
        $r = $el.Current.BoundingRectangle
        if ($r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) { continue }
        if ([string]::IsNullOrWhiteSpace($nm) -and [string]::IsNullOrWhiteSpace($aid)) { continue }
        $items += @{
          name = [string]$nm
          controlType = [string]$ct
          automationId = [string]$aid
          x = [int]($r.Left + $r.Width / 2)
          y = [int]($r.Top + $r.Height / 2)
          w = [int]$r.Width
          h = [int]$r.Height
        }
      }
      $results += @{ action='ui_tree'; window=$rootEl.Current.Name; count=$items.Count; items=$items }
    }
  }
}
$outJson = @{ ok=(-not $cancelled); cancelled=$cancelled; screenWidth=$sw; screenHeight=$sh; results=$results } | ConvertTo-Json -Depth 5 -Compress
[Console]::Out.Write([System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($outJson)))
`.trim();
}

/** 默认 Win32 执行器（调用 powershell.exe，零第三方依赖）。 */
export function defaultExecWin32(stepsPayload, { timeoutMs = 15000, beforeStep } = {}) {
  return new Promise((resolve) => {
    const script = buildWin32Script(stepsPayload, typeof beforeStep === 'function');
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
    ], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      resolve({ ok: false, error: `desktop_control 执行超时（${timeoutMs}ms）` });
    }, timeoutMs);
    child.stdin.on('error', err => {
      // A closed pipe cannot authorize any further steps. Keep the exit handler
      // to collect any already completed results.
      stderr += String(err.message || err);
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      while (!settled && beforeStep && /^TARS_STEP\r?\n/.test(stdout)) {
        stdout = stdout.replace(/^TARS_STEP\r?\n/, '');
        let allowed = false;
        try { allowed = beforeStep() === true; } catch { /* deny on gate failure */ }
        child.stdin.write(allowed ? 'go\n' : 'stop\n');
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: `无法启动 powershell.exe：${err?.message ?? err}` });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = stdout.trim();
      if (code !== 0) {
        resolve({ ok: false, error: stderr.trim().slice(0, 400) || `powershell exit=${code}` });
        return;
      }
      try {
        const decoded = Buffer.from(raw, 'base64').toString('utf8');
        const parsed = JSON.parse(decoded);
        resolve(parsed);
      } catch {
        try {
          resolve(JSON.parse(raw));
        } catch {
          resolve({ ok: false, error: `输出解析失败：${raw.slice(0, 200)}` });
        }
      }
    });
  });
}

/**
 * 创建独立的桌面操控控制器（无全局单例，显式依赖注入）。
 */
export function createDesktopController({
  config = {},
  execWin32 = defaultExecWin32,
  backgroundExec = null,
  grabFrame = null,
  prefetchBuffer = null,
  clock = () => performance.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  canExecute = () => true,
  maxPending = 8,
} = {}) {
  const cfg = normalizeDesktopConfig(config);
  const tracker = createActionFrameTracker({ maxFrames: cfg.maxTrackerFrames });
  let stepSeq = 0;
  let lastActionAt = null;
  const pending = [];
  let running = false;
  let generation = 0;
  function cancelPending() {
    generation++;
    for (const job of pending.splice(0)) {
      job.resolve({ ok: false, cancelled: true, error: '已取消排队的桌面操作' });
    }
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (pending.length) {
        const job = pending.shift();
        try {
          job.resolve(await runWrite(job.spec, job.generation));
        } catch (error) {
          job.resolve({ ok: false, action: job.spec.action, error: String(error?.message ?? error) });
        }
      }
    } finally {
      running = false;
    }
  }

  async function captureDiff(step, actionLabel, targetArgs = {}) {
    const screenKey = targetArgs.title ? `window:${targetArgs.title}` : String(targetArgs.target || 'screen');
    const fetchShot = async () => {
      if (prefetchBuffer && typeof prefetchBuffer.consumeOrCapture === 'function') {
        return prefetchBuffer.consumeOrCapture(screenKey, targetArgs);
      }
      if (typeof grabFrame === 'function') return grabFrame(targetArgs);
      return null;
    };
    if (!prefetchBuffer && typeof grabFrame !== 'function') return { frame: null, diff: null };
    try {
      const shot = await fetchShot();
      if (!shot?.ok || !Buffer.isBuffer(shot.buffer) || shot.buffer.length === 0) {
        return { frame: null, diff: { changed: false, reason: 'capture_failed', error: shot?.error || 'no_buffer' } };
      }
      const diff = tracker.push({ step, action: actionLabel, buf: shot.buffer, note: actionLabel });
      return {
        frame: {
          base64: shot.buffer.toString('base64'),
          mime: shot.mime || 'image/jpeg',
          width: shot.width || null,
          height: shot.height || null,
          targetLabel: shot.targetLabel || '',
          ...(shot.prefetched ? { prefetched: true } : {}),
        },
        diff,
      };
    } catch (error) {
      return { frame: null, diff: { changed: false, reason: 'capture_error', error: String(error?.message ?? error) } };
    }
  }

  async function execute(input = {}) {
    if (!cfg.enabled) {
      return { ok: false, error: '本机桌面操控已在配置中关闭（socialV2.desktop.enabled=false）' };
    }
    const validated = validateDesktopAction(input, cfg);
    if (!validated.ok) return validated;
    const { spec } = validated;

    if (spec.action === 'status') {
      const native = await execWin32([{ action: 'status' }]);
      const snap = tracker.snapshot();
      return {
        ok: true,
        action: 'status',
        desktop: native?.ok ? (native.results?.[0] || native) : { error: native?.error || 'unavailable' },
        limits: {
          maxBatchSteps: MAX_BATCH_STEPS,
          maxTypeChars: MAX_TYPE_CHARS,
          minActionGapMs: cfg.minActionGapMs,
          allowDangerousHotkeys: cfg.allowDangerousHotkeys,
        },
        tracker: {
          activeCount: snap.activeCount,
          evictedCount: snap.evictedCount,
          dedupedCount: snap.dedupedCount,
          summaryText: snap.summaryText,
        },
        dedicatedModelNote: '当前为本机通用模型操控（约 0.3~0.5 次/秒，batch 可合并最多 8 步）；Lumine 2 专用模型权重保留于 <LUMINE2_ROOT>\\weights\\Lumine2 未启用。',
      };
    }

    if (spec.action === 'ui_tree') {
      const native = await execWin32([spec]);
      if (!native || native.ok === false) {
        return { ok: false, action: 'ui_tree', error: native?.error || 'ui_tree_failed' };
      }
      const r0 = native.results?.[0] || native;
      return {
        ok: true,
        action: 'ui_tree',
        window: r0.window || '',
        count: r0.count ?? (Array.isArray(r0.items) ? r0.items.length : 0),
        items: Array.isArray(r0.items) ? r0.items : [],
      };
    }

    if (spec.action === 'screenshot') {
      const step = ++stepSeq;
      const { frame, diff } = await captureDiff(step, 'screenshot', {
        target: spec.target || 'screen',
        title: spec.title || '',
        region: spec.region || '',
      });
      if (!frame) return { ok: false, error: diff?.error || '桌面截图失败（grabFrame 不可用）' };
      const snap = tracker.snapshot();
      return {
        ok: true,
        action: 'screenshot',
        step,
        frame,
        frameDiff: diff,
        tracker: { activeCount: snap.activeCount, evictedCount: snap.evictedCount, dedupedCount: snap.dedupedCount, summaryText: snap.summaryText },
      };
    }

    if (pending.length >= maxPending) {
      return { ok: false, busy: true, error: '桌面操作队列已满' };
    }
    return new Promise(resolve => {
      pending.push({ spec, resolve, generation });
      void drain();
    });
  }

  async function runWrite(spec, expected) {
    const beforeStep = () => expected === generation && canExecute() === true;
    while (lastActionAt !== null) {
      const wait = cfg.minActionGapMs - (clock() - lastActionAt);
      if (wait <= 0) break;
      await sleep(wait);
    }
    if (!beforeStep()) return { ok: false, cancelled: true, error: '桌面操作授权已撤销' };
    lastActionAt = clock();
    const step = ++stepSeq;

    const payload = spec.action === 'batch' ? spec.steps : [spec];
    const useBackground = spec.inputMode === 'background';
    let native;
    if (useBackground) {
      // Fail closed: never silently fall back to foreground cursor hijacking!
      if (!backgroundExec || typeof backgroundExec !== 'function') {
        return { ok: false, action: spec.action, step, error: 'background_input_driver_unavailable' };
      }
      if (!spec.targetTitle && !spec.hwnd) {
        return { ok: false, action: spec.action, step, error: 'background_input_requires_window' };
      }
      native = await backgroundExec(payload, { targetTitle: spec.targetTitle || '', hwnd: spec.hwnd || 0, beforeStep });
    } else {
      native = await execWin32(payload, { beforeStep });
    }
    if (native?.cancelled) {
      return { ok: false, cancelled: true, action: spec.action, step, results: native.results ?? [], error: '桌面操作已中止' };
    }
    if (!native || native.ok === false) {
      return { ok: false, action: spec.action, step, error: native?.error || 'Win32 执行失败' };
    }

    const out = {
      ok: true,
      action: spec.action,
      step,
      screenWidth: native.screenWidth,
      screenHeight: native.screenHeight,
      results: native.results || [],
    };
    if (spec.verify && beforeStep()) {
      const { frame, diff } = await captureDiff(step, spec.action, { target: 'screen' });
      out.frameDiff = diff;
      if (frame && diff?.changed !== false) out.frame = frame;
      const snap = tracker.snapshot();
      out.tracker = { activeCount: snap.activeCount, evictedCount: snap.evictedCount, dedupedCount: snap.dedupedCount, summaryText: snap.summaryText };
      if (prefetchBuffer && typeof prefetchBuffer.trigger === 'function') {
        prefetchBuffer.trigger('screen', { target: 'screen' });
      }
    }
    return out;
  }

  return { execute, cancelPending, getTrackerSnapshot: () => tracker.snapshot() };
}
