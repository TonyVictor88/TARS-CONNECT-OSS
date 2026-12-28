# SPDX-License-Identifier: MIT
# Safe, bounded, Per-Monitor DPI-aware (v2) Windows desktop Observe/Act/Verify helper for TARS-CONNECT Live HUD.
#
# Modes:
#   observe : atomic single-shot monitor capture + UIA Set-of-Mark [1..N] overlay + ruler grid + last-click marker + fingerprint
#   daemon  : persistent stdin/stdout JSON-line server (keeps C#/UIA/DPI warm, ~5-15x faster)
#   capture : plain monitor capture (active/full/screen)
#   click   : SendInput left click at normalized (0..1) virtual screen coords (hover settle + restores real cursor)
#   dclick  : SendInput left double-click (hover settle + restores real cursor)
#   rclick  : SendInput right click (hover settle + restores real cursor)
#   drag    : SendInput smooth left-button drag from (X,Y) to (ToX,ToY) (restores real cursor)
#   invoke  : UIA AutomationElement.FromPoint InvokePattern/TogglePattern fallback at normalized (0..1) VS coords
#   key     : allow-listed key press (with optional FocusHwnd)
#   hotkey  : allow-listed safe hotkey combo (with optional FocusHwnd)
#   scroll  : mouse wheel scroll at optional target coords (restores real cursor)
#   type    : Unicode text input via SendInput KEYEVENTF_UNICODE (never touches clipboard)
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('daemon', 'observe', 'capture', 'windows', 'move', 'hold_key', 'key_down', 'key_up', 'release_all', 'focus_window', 'click_text', 'open_app', 'open_uri', 'click', 'dclick', 'rclick', 'drag', 'arc', 'invoke', 'key', 'hotkey', 'scroll', 'type')]
  [string]$Mode,
  [double]$X = 0.5,
  [double]$Y = 0.5,
  [double]$ToX = 0.5,
  [double]$ToY = 0.5,
  [int]$MaxWidth = 1280,
  [int]$Quality = 74,
  [int]$MaxMarks = 42,
  [ValidateSet('active', 'window', 'screen', 'full')]
  [string]$Scope = 'active',
  [string]$WindowHint = '',
  [int]$ScreenIndex = -1,
  [double]$LastClickX = -1,
  [double]$LastClickY = -1,
  [string]$Key = '',
  [string]$Combo = '',
  [string]$Text = '',
  [switch]$Submit,
  [int]$ScrollDelta = -480,
  [int64]$FocusHwnd = 0,
  [switch]$VerifyDiff,
  [switch]$NoRestoreCursor,
  [int]$RectLeft = 0,
  [int]$RectTop = 0,
  [int]$RectWidth = 0,
  [int]$RectHeight = 0
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

try {
  Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class TarsActWin {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public int mouseData;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }

  public const uint INPUT_MOUSE = 0;
  public const uint INPUT_KEYBOARD = 1;
  public const uint MOUSEEVENTF_MOVE = 0x0001;
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  public const uint MOUSEEVENTF_WHEEL = 0x0800;
  public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public const uint KEYEVENTF_UNICODE = 0x0004;
  public const int SW_RESTORE = 9;

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);

  public static bool GetVisibleWindowRect(IntPtr hwnd, out RECT rect) {
    if (DwmGetWindowAttribute(hwnd, 9, out rect, Marshal.SizeOf(typeof(RECT))) == 0 && (rect.Right - rect.Left) > 0 && (rect.Bottom - rect.Top) > 0) {
      return true;
    }
    return GetWindowRect(hwnd, out rect);
  }
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  public static void EnablePerMonitorDpi() {
    try {
      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) { SetProcessDPIAware(); }
    } catch {
      try { SetProcessDPIAware(); } catch { }
    }
  }

  public static bool BringToFront(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return false;
    try {
      if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
      IntPtr fg = GetForegroundWindow();
      if (fg == hwnd) return true;
      uint pid1 = 0, pid2 = 0;
      uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out pid1) : 0;
      uint tgtThread = GetWindowThreadProcessId(hwnd, out pid2);
      uint curThread = GetCurrentThreadId();
      bool attachedFg = false, attachedTgt = false;
      try {
        if (fgThread != 0 && fgThread != curThread) attachedFg = AttachThreadInput(curThread, fgThread, true);
        if (tgtThread != 0 && tgtThread != curThread) attachedTgt = AttachThreadInput(curThread, tgtThread, true);
        SetForegroundWindow(hwnd);
      } finally {
        if (attachedFg) AttachThreadInput(curThread, fgThread, false);
        if (attachedTgt) AttachThreadInput(curThread, tgtThread, false);
      }
      return GetForegroundWindow() == hwnd;
    } catch {
      return false;
    }
  }

  public static bool IsTarsOwnWindow(string title) {
    if (string.IsNullOrWhiteSpace(title)) return true;
    return title.StartsWith("TARS LIVE")
      || title.StartsWith("TARS ORB")
      || title.StartsWith("TARS CAPTION")
      || title.StartsWith("TARS INPUT")
      || title.StartsWith("TARS-CONNECT")
      || title.Contains("com.epicgames.eglv2-siw");
  }

  public static IntPtr FindWindowByHint(string pattern) {
    if (string.IsNullOrWhiteSpace(pattern)) return IntPtr.Zero;
    string[] tokens = pattern.ToLowerInvariant().Split(new char[] { '|', ',', ' ' }, StringSplitOptions.RemoveEmptyEntries);
    IntPtr best = IntPtr.Zero;
    int bestScore = 0;
    IntPtr fg = GetForegroundWindow();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return true;
      var sb = new StringBuilder(256);
      GetWindowText(hWnd, sb, 256);
      string title = sb.ToString();
      if (IsTarsOwnWindow(title)) return true;
      string tl = title.ToLowerInvariant();
      int score = 0;
      foreach (string tk in tokens) {
        if (tk.Length >= 1 && tl.Contains(tk)) score += 10;
      }
      if (score > 0 && hWnd == fg) score += 3;
      if (score > bestScore) {
        bestScore = score;
        best = hWnd;
      }
      return true;
    }, IntPtr.Zero);
    return best;
  }

  public static void SendMouseAbs(int px, int py, int vsLeft, int vsTop, int vsWidth, int vsHeight, uint extraFlags, int wheelDelta) {
    // Use SetCursorPos for pixel-exact Per-Monitor DPI placement (avoids MOUSEEVENTF_VIRTUALDESK mixed-DPI drift),
    // then fire SendInput at that exact cursor position.
    SetCursorPos(px, py);
    var inp = new INPUT();
    inp.type = INPUT_MOUSE;
    inp.u.mi.dx = 0;
    inp.u.mi.dy = 0;
    inp.u.mi.mouseData = wheelDelta;
    inp.u.mi.dwFlags = extraFlags;
    SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void SendVk(ushort vk, bool keyUp) {
    var inp = new INPUT();
    inp.type = INPUT_KEYBOARD;
    inp.u.ki.wVk = vk;
    inp.u.ki.dwFlags = keyUp ? KEYEVENTF_KEYUP : 0;
    SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void SendUnicodeString(string text) {
    if (string.IsNullOrEmpty(text)) return;
    var list = new List<INPUT>(text.Length * 2);
    foreach (char ch in text) {
      var d = new INPUT();
      d.type = INPUT_KEYBOARD;
      d.u.ki.wScan = ch;
      d.u.ki.dwFlags = KEYEVENTF_UNICODE;
      list.Add(d);
      var u = new INPUT();
      u.type = INPUT_KEYBOARD;
      u.u.ki.wScan = ch;
      u.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
      list.Add(u);
    }
    SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }
}
"@

  # Enable Per-Monitor v2 DPI awareness BEFORE touching Screen / Graphics / UIA
  [TarsActWin]::EnablePerMonitorDpi()
  Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes

  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $allScreens = [System.Windows.Forms.Screen]::AllScreens
  $screensInfo = @()
  for ($si = 0; $si -lt $allScreens.Length; $si++) {
    $sc = $allScreens[$si]
    $screensInfo += @{
      index = $si
      device = [string]$sc.DeviceName
      primary = [bool]$sc.Primary
      left = [int]$sc.Bounds.Left
      top = [int]$sc.Bounds.Top
      width = [int]$sc.Bounds.Width
      height = [int]$sc.Bounds.Height
    }
  }

  $script:HeldKeys = New-Object 'System.Collections.Generic.HashSet[int]'
  function Release-AllHeldKeys {
    if ($null -eq $script:HeldKeys) { return 0 }
    $count = $script:HeldKeys.Count
    foreach ($vk in @($script:HeldKeys)) {
      try { [TarsActWin]::SendVk([uint16]$vk, $true) } catch {}
    }
    $script:HeldKeys.Clear()
    return $count
  }

  function Await-WinRtOp($winRtOp, [Type]$resultType) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $asTaskMethod = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
    $generic = $asTaskMethod.MakeGenericMethod($resultType)
    $netTask = $generic.Invoke($null, @($winRtOp))
    $netTask.Wait(4000) | Out-Null
    return $netTask.Result
  }

  function Invoke-WinRtOcrFindText([System.Drawing.Bitmap]$bmp, [string]$target) {
    $q = $target.Trim().ToLowerInvariant()
    if (-not $q) { return @{ ok = $false; error = 'ocr_text_empty' } }
    try {
      [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
      [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
      [void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
      [void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType=WindowsRuntime]
      [void][Windows.Storage.Streams.DataWriter, Windows.Foundation, ContentType=WindowsRuntime]
      [void][Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]
    } catch {
      return @{ ok = $false; error = 'winrt_ocr_unavailable' }
    }
    try {
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
      if ($null -eq $engine) {
        $lang = New-Object Windows.Globalization.Language('zh-Hans-CN')
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
      }
      if ($null -eq $engine) {
        $lang = New-Object Windows.Globalization.Language('en-US')
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
      }
      if ($null -eq $engine) { return @{ ok = $false; error = 'winrt_ocr_no_language' } }

      $ms = New-Object System.IO.MemoryStream
      try {
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $bytes = $ms.ToArray()
      } finally {
        $ms.Dispose()
      }
      $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
      $dw = New-Object Windows.Storage.Streams.DataWriter($ras)
      $dw.WriteBytes($bytes)
      [void](Await-WinRtOp ($dw.StoreAsync()) ([uint32]))
      [void]($dw.FlushAsync())
      $ras.Seek(0)
      $decoder = Await-WinRtOp ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $softBmp = Await-WinRtOp ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $ocrRes = Await-WinRtOp ($engine.RecognizeAsync($softBmp)) ([Windows.Media.Ocr.OcrResult])
      $dw.DetachStream() | Out-Null
      $dw.Dispose()
      $ras.Dispose()

      $best = $null
      $bestScore = 0
      foreach ($line in $ocrRes.Lines) {
        $lt = ([string]$line.Text).Trim()
        if (-not $lt) { continue }
        $ll = $lt.ToLowerInvariant()
        # Try single-word exact/substring match first for tightest center
        foreach ($w in $line.Words) {
          $wt = ([string]$w.Text).Trim().ToLowerInvariant()
          if ($wt -eq $q -or ($wt.Length -ge 2 -and $wt.Contains($q))) {
            $sc = if ($wt -eq $q) { 100 } else { 80 }
            if ($sc -gt $bestScore) {
              $bestScore = $sc
              $r = $w.BoundingRect
              $best = @{ text = [string]$w.Text; x = ($r.X + $r.Width / 2.0); y = ($r.Y + $r.Height / 2.0) }
            }
          }
        }
        # Full-line or stripped-space span match (handles Chinese spaced OCR words)
        $llNoSp = $ll -replace '\s+', ''
        $qNoSp = $q -replace '\s+', ''
        if ($llNoSp.Contains($qNoSp) -and $bestScore -lt 70) {
          $minX = [double]::MaxValue; $minY = [double]::MaxValue; $maxX = 0.0; $maxY = 0.0
          foreach ($w in $line.Words) {
            $r = $w.BoundingRect
            if ($r.X -lt $minX) { $minX = $r.X }
            if ($r.Y -lt $minY) { $minY = $r.Y }
            if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
            if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
          }
          if ($maxX -gt $minX -and $maxY -gt $minY) {
            $bestScore = if ($llNoSp -eq $qNoSp) { 75 } else { 60 }
            $best = @{ text = $lt; x = ($minX + $maxX) / 2.0; y = ($minY + $maxY) / 2.0 }
          }
        }
      }
      if ($null -eq $best) { return @{ ok = $false; error = 'ocr_text_not_found' } }
      return @{ ok = $true; matchedText = $best.text; x = $best.x; y = $best.y }
    } catch {
      return @{ ok = $false; error = "winrt_ocr_failed: $($_.Exception.Message)" }
    }
  }

  function Sample-Grayscale([int]$left, [int]$top, [int]$width, [int]$height, [int]$gw, [int]$gh) {
    $bmp = New-Object System.Drawing.Bitmap([Math]::Max(1, $width), [Math]::Max(1, $height))
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($left, $top, 0, 0, $bmp.Size)
    $g.Dispose()
    $small = New-Object System.Drawing.Bitmap($gw, $gh)
    $g2 = [System.Drawing.Graphics]::FromImage($small)
    $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Low
    $g2.DrawImage($bmp, 0, 0, $gw, $gh)
    $g2.Dispose()
    $bmp.Dispose()
    $buf = New-Object byte[] ($gw * $gh)
    $k = 0
    for ($yy = 0; $yy -lt $gh; $yy++) {
      for ($xx = 0; $xx -lt $gw; $xx++) {
        $c = $small.GetPixel($xx, $yy)
        $buf[$k] = [byte]([Math]::Min(255, [int](0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B)))
        $k++
      }
    }
    $small.Dispose()
    return ,$buf
  }

  function Compute-Diff([byte[]]$a, [byte[]]$b, [int]$thr = 10) {
    $n = [Math]::Min($a.Length, $b.Length)
    if ($n -le 0) { return 0.0 }
    $changed = 0
    for ($i = 0; $i -lt $n; $i++) {
      if ([Math]::Abs([int]$a[$i] - [int]$b[$i]) -gt $thr) { $changed++ }
    }
    return [Math]::Round($changed / [double]$n, 4)
  }

  function Resolve-TargetMonitor {
    $targetHwnd = [IntPtr]::Zero
    if ($WindowHint -and $WindowHint.Trim().Length -gt 0) {
      $hintHwnd = [TarsActWin]::FindWindowByHint($WindowHint)
      if ($hintHwnd -ne [IntPtr]::Zero) {
        $targetHwnd = $hintHwnd
      }
    }
    if ($targetHwnd -eq [IntPtr]::Zero) {
      $fg = [TarsActWin]::GetForegroundWindow()
      if ($fg -ne [IntPtr]::Zero) {
        $sb = New-Object System.Text.StringBuilder 256
        [void][TarsActWin]::GetWindowText($fg, $sb, 256)
        $t = $sb.ToString()
        if (-not [TarsActWin]::IsTarsOwnWindow($t)) {
          $targetHwnd = $fg
        }
      }
    }

    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    if ($Scope -eq 'full') {
      $bounds = $vs
    } elseif ($Scope -eq 'screen' -and $ScreenIndex -ge 0 -and $ScreenIndex -lt $allScreens.Length) {
      $bounds = $allScreens[$ScreenIndex].Bounds
    } elseif ($targetHwnd -ne [IntPtr]::Zero) {
      $monBounds = [System.Windows.Forms.Screen]::FromHandle($targetHwnd).Bounds
      $bounds = $monBounds
      # For active/window scope, crop tightly to the foreground app/game window so VLM sees 3-4x sharper elements
      if ($Scope -in @('active', 'window')) {
        $csb = New-Object System.Text.StringBuilder 128
        [void][TarsActWin]::GetClassName($targetHwnd, $csb, 128)
        $cls = $csb.ToString()
        if ($cls -notin @('Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd')) {
          $wr = New-Object TarsActWin+RECT
          if ([TarsActWin]::GetVisibleWindowRect($targetHwnd, [ref]$wr)) {
            $cl = [Math]::Max($monBounds.Left, $wr.Left)
            $ct = [Math]::Max($monBounds.Top, $wr.Top)
            $cr = [Math]::Min($monBounds.Left + $monBounds.Width, $wr.Right)
            $cb = [Math]::Min($monBounds.Top + $monBounds.Height, $wr.Bottom)
            $cw = $cr - $cl
            $ch = $cb - $ct
            if ($cw -ge 360 -and $ch -ge 260) {
              $bounds = New-Object System.Drawing.Rectangle($cl, $ct, $cw, $ch)
            }
          }
        }
      }
    }
    return @{ hwnd = $targetHwnd; bounds = $bounds }
  }

  function Get-CaptureBoundsForDiff {
    if ($RectWidth -gt 40 -and $RectHeight -gt 40) {
      return New-Object System.Drawing.Rectangle($RectLeft, $RectTop, $RectWidth, $RectHeight)
    }
    if ($FocusHwnd -gt 0) {
      try {
        return [System.Windows.Forms.Screen]::FromHandle([IntPtr]$FocusHwnd).Bounds
      } catch { }
    }
    $pt = New-Object TarsActWin+POINT
    if ([TarsActWin]::GetCursorPos([ref]$pt)) {
      return [System.Windows.Forms.Screen]::FromPoint((New-Object System.Drawing.Point($pt.X, $pt.Y))).Bounds
    }
    return [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  }

  function Invoke-DesktopActRequest(
    [string]$Mode,
    [double]$X,
    [double]$Y,
    [double]$ToX,
    [double]$ToY,
    [int]$MaxWidth,
    [int]$Quality,
    [int]$MaxMarks,
    [string]$Scope,
    [string]$WindowHint,
    [int]$ScreenIndex,
    [double]$LastClickX,
    [double]$LastClickY,
    [string]$Key,
    [string]$Combo,
    [string]$Text,
    [bool]$Submit,
    [int]$ScrollDelta,
    [int64]$FocusHwnd,
    [bool]$VerifyDiff,
    [int]$RectLeft,
    [int]$RectTop,
    [int]$RectWidth,
    [int]$RectHeight
  ) {
  # ==================== WINDOWS LIST ====================
  if ($Mode -eq 'windows') {
    $wins = New-Object System.Collections.ArrayList
    $fgNow = [TarsActWin]::GetForegroundWindow()
    [void][TarsActWin]::EnumWindows({
      param($hWnd, $lParam)
      if (-not [TarsActWin]::IsWindowVisible($hWnd) -or [TarsActWin]::IsIconic($hWnd)) { return $true }
      $sb = New-Object System.Text.StringBuilder 256
      [void][TarsActWin]::GetWindowText($hWnd, $sb, 256)
      $ttl = $sb.ToString().Trim()
      if (-not $ttl -or [TarsActWin]::IsTarsOwnWindow($ttl)) { return $true }
      $wr = New-Object TarsActWin+RECT
      if ([TarsActWin]::GetVisibleWindowRect($hWnd, [ref]$wr)) {
        $ww = $wr.Right - $wr.Left; $wh = $wr.Bottom - $wr.Top
        if ($ww -ge 200 -and $wh -ge 120) {
          [void]$wins.Add(@{
            hwnd = [int64]$hWnd
            title = $(if ($ttl.Length -gt 80) { $ttl.Substring(0, 80) } else { $ttl })
            foreground = ($hWnd -eq $fgNow)
            rect = @{ left = [int]$wr.Left; top = [int]$wr.Top; width = [int]$ww; height = [int]$wh }
          })
        }
      }
      return ($wins.Count -lt 24)
    }, [IntPtr]::Zero)
    return @{ ok = $true; mode = 'windows'; windows = $wins }
  }

  # ==================== OBSERVE / CAPTURE ====================
  if ($Mode -eq 'observe' -or $Mode -eq 'capture') {
    $resolved = Resolve-TargetMonitor
    $capBounds = $resolved.bounds
    $targetHwnd = $resolved.hwnd
    # Optional 1:1 native zoom crop (X=cropX, Y=cropY, ToX=cropW, ToY=cropH in [0..1])
    if ($Mode -eq 'observe' -and $X -ge 0.0 -and $Y -ge 0.0 -and $ToX -gt 0.05 -and $ToY -gt 0.05 -and $ToX -le 1.0 -and $ToY -le 1.0) {
      $zl = $capBounds.Left + [int][Math]::Round($X * $capBounds.Width)
      $zt = $capBounds.Top + [int][Math]::Round($Y * $capBounds.Height)
      $zw = [Math]::Max(80, [Math]::Min($capBounds.Left + $capBounds.Width - $zl, [int][Math]::Round($ToX * $capBounds.Width)))
      $zh = [Math]::Max(60, [Math]::Min($capBounds.Top + $capBounds.Height - $zt, [int][Math]::Round($ToY * $capBounds.Height)))
      $capBounds = New-Object System.Drawing.Rectangle($zl, $zt, $zw, $zh)
    }

    $bmp = New-Object System.Drawing.Bitmap($capBounds.Width, $capBounds.Height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($capBounds.Left, $capBounds.Top, 0, 0, $bmp.Size)
    $g.Dispose()

    $targetW = [Math]::Min($bmp.Width, [Math]::Max(320, $MaxWidth))
    $targetH = [Math]::Max(180, [int][Math]::Round($bmp.Height * ($targetW / [double]$bmp.Width)))
    $scaled = New-Object System.Drawing.Bitmap($targetW, $targetH)
    $g2 = [System.Drawing.Graphics]::FromImage($scaled)
    $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear
    $g2.DrawImage($bmp, 0, 0, $targetW, $targetH)
    $bmp.Dispose()

    # Optional Set-of-Mark UIA overlay + subtle coordinate ruler + last-click crosshair
    $marks = New-Object System.Collections.ArrayList
    $winInfo = $null
    if ($Mode -eq 'observe') {
      # Build lightweight grayscale fingerprint from clean frame (before overlays)
      $fpBmp = New-Object System.Drawing.Bitmap(64, 36)
      $gFp = [System.Drawing.Graphics]::FromImage($fpBmp)
      $gFp.DrawImage($scaled, 0, 0, 64, 36)
      $gFp.Dispose()
      $fpBytes = New-Object byte[] (64 * 36)
      $fpK = 0
      for ($fy = 0; $fy -lt 36; $fy++) {
        for ($fx = 0; $fx -lt 64; $fx++) {
          $fc = $fpBmp.GetPixel($fx, $fy)
          $fpBytes[$fpK] = [byte]([Math]::Min(255, [int](0.299 * $fc.R + 0.587 * $fc.G + 0.114 * $fc.B)))
          $fpK++
        }
      }
      $fpBmp.Dispose()
      $fpB64 = [Convert]::ToBase64String($fpBytes)

      # Extract UIA controls from the target window (strictly read-only)
      if ($targetHwnd -ne [IntPtr]::Zero) {
        try {
          $root = [System.Windows.Automation.AutomationElement]::FromHandle($targetHwnd)
          if ($null -ne $root) {
            $wr = $root.Current.BoundingRectangle
            $winInfo = @{
              title = [string]$root.Current.Name
              className = [string]$root.Current.ClassName
              processId = [int]$root.Current.ProcessId
              hwnd = [int64]$targetHwnd
              rect = @{
                left = [int][Math]::Round($wr.Left)
                top = [int][Math]::Round($wr.Top)
                width = [int][Math]::Round($wr.Width)
                height = [int][Math]::Round($wr.Height)
              }
            }
            $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
            $q = New-Object System.Collections.Queue
            $q.Enqueue($root)
            $visited = 0
            $maxVisit = 520
            $seenKeys = New-Object 'System.Collections.Generic.HashSet[string]'
            $interesting = @('Button', 'Edit', 'ComboBox', 'CheckBox', 'RadioButton', 'TabItem', 'MenuItem', 'Hyperlink', 'ListItem', 'Slider')

            while ($q.Count -gt 0 -and $marks.Count -lt $MaxMarks -and $visited -lt $maxVisit) {
              $el = $q.Dequeue()
              $visited++
              try {
                $cur = $el.Current
                if (-not $cur.IsOffscreen -and $cur.IsEnabled) {
                  $st = ([string]$cur.ControlType.ProgrammaticName) -replace '^ControlType\.', ''
                  $isPass = [bool]$cur.IsPassword
                  $nm = if ($isPass) { '[PASSWORD_MASKED]' } else { ([string]$cur.Name).Trim() }
                  $r = $cur.BoundingRectangle
                  if ($st -in $interesting -and $r.Width -ge 10 -and $r.Height -ge 10 -and ($nm.Length -gt 0 -or $isPass)) {
                    $cxAbs = [double]$r.Left + ([double]$r.Width / 2.0)
                    $cyAbs = [double]$r.Top + ([double]$r.Height / 2.0)
                    if ($cxAbs -ge $capBounds.Left -and $cxAbs -le ($capBounds.Left + $capBounds.Width) -and
                        $cyAbs -ge $capBounds.Top -and $cyAbs -le ($capBounds.Top + $capBounds.Height)) {
                      # Dedup elements sitting at nearly identical pixel centers
                      $dk = "$([int][Math]::Round($cxAbs / 12.0)),$([int][Math]::Round($cyAbs / 12.0))"
                      if ($seenKeys.Add($dk)) {
                        $id = $marks.Count + 1
                        $lx = ([double]$r.Left - $capBounds.Left) / [double]$capBounds.Width
                        $ly = ([double]$r.Top - $capBounds.Top) / [double]$capBounds.Height
                        $lw = [double]$r.Width / [double]$capBounds.Width
                        $lh = [double]$r.Height / [double]$capBounds.Height
                        $lcx = ($cxAbs - $capBounds.Left) / [double]$capBounds.Width
                        $lcy = ($cyAbs - $capBounds.Top) / [double]$capBounds.Height
                        $vsx = ($cxAbs - $vs.Left) / [double]$vs.Width
                        $vsy = ($cyAbs - $vs.Top) / [double]$vs.Height
                        [void]$marks.Add(@{
                          id = $id
                          name = $(if ($nm.Length -gt 48) { $nm.Substring(0, 48) } else { $nm })
                          type = $st
                          isPassword = $isPass
                          x = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $lx)), 4)
                          y = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $ly)), 4)
                          w = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $lw)), 4)
                          h = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $lh)), 4)
                          cx = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $lcx)), 4)
                          cy = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $lcy)), 4)
                          vsX = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $vsx)), 5)
                          vsY = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $vsy)), 5)
                          px = [int][Math]::Round($cxAbs)
                          py = [int][Math]::Round($cyAbs)
                        })
                      }
                    }
                  }
                }
                $child = $walker.GetFirstChild($el)
                while ($null -ne $child -and $q.Count -lt 360) {
                  $q.Enqueue($child)
                  $child = $walker.GetNextSibling($child)
                }
              } catch { }
            }
          }
        } catch { }
      }

      # Draw crisp edge ruler ticks + ultra-faint 0.1 interior lines (never obscures thin game geometry)
      $gridPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(22, 88, 196, 220), 1)
      $gridPen.DashStyle = [System.Drawing.Drawing2D.DashStyle]::Dot
      $rulerBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(205, 12, 20, 28))
      $rulerFg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(230, 140, 228, 248))
      $rulerFont = New-Object System.Drawing.Font('Consolas', 8, [System.Drawing.FontStyle]::Bold)
      foreach ($frac in @(0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9)) {
        $gx = [int][Math]::Round($frac * $targetW)
        $gy = [int][Math]::Round($frac * $targetH)
        $g2.DrawLine($gridPen, $gx, 0, $gx, $targetH)
        $g2.DrawLine($gridPen, 0, $gy, $targetW, $gy)
        $lbl = $frac.ToString('0.0')
        $g2.FillRectangle($rulerBrush, $gx - 10, 2, 22, 12)
        $g2.DrawString($lbl, $rulerFont, $rulerFg, $gx - 9, 2)
        $g2.FillRectangle($rulerBrush, 2, $gy - 6, 22, 12)
        $g2.DrawString($lbl, $rulerFont, $rulerFg, 3, $gy - 6)
      }
      $gridPen.Dispose()
      $rulerBrush.Dispose()
      $rulerFg.Dispose()
      $rulerFont.Dispose()

      # Draw Set-of-Mark numbered bounding boxes
      $boxPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(165, 88, 196, 220), 1.5)
      $pillBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(220, 10, 22, 32))
      $pillFg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 138, 232, 255))
      $pillFont = New-Object System.Drawing.Font('Consolas', 8.5, [System.Drawing.FontStyle]::Bold)
      foreach ($m in $marks) {
        $bx = [float]($m.x * $targetW)
        $by = [float]($m.y * $targetH)
        $bw = [float][Math]::Max(8, $m.w * $targetW)
        $bh = [float][Math]::Max(8, $m.h * $targetH)
        $g2.DrawRectangle($boxPen, $bx, $by, $bw, $bh)
        $tag = "$($m.id)"
        $tw = if ($tag.Length -ge 2) { 18 } else { 13 }
        $pxPos = [float][Math]::Max(0, [Math]::Min($targetW - $tw - 1, $bx))
        $pyPos = [float][Math]::Max(0, $by - 12)
        $g2.FillRectangle($pillBg, $pxPos, $pyPos, $tw, 12)
        $g2.DrawString($tag, $pillFont, $pillFg, $pxPos + 1, $pyPos - 1)
      }
      $boxPen.Dispose()
      $pillBg.Dispose()
      $pillFg.Dispose()
      $pillFont.Dispose()

      # Draw previous click marker (red crosshair) so VLM can visually correct misclicks
      if ($LastClickX -ge 0.0 -and $LastClickX -le 1.0 -and $LastClickY -ge 0.0 -and $LastClickY -le 1.0) {
        $mx = [int][Math]::Round($LastClickX * $targetW)
        $my = [int][Math]::Round($LastClickY * $targetH)
        $lcPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(235, 255, 86, 72), 2.5)
        $g2.DrawEllipse($lcPen, $mx - 12, $my - 12, 24, 24)
        $g2.DrawLine($lcPen, $mx - 16, $my, $mx + 16, $my)
        $g2.DrawLine($lcPen, $mx, $my - 16, $mx, $my + 16)
        $lcBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(230, 120, 24, 20))
        $lcFg = [System.Drawing.Brushes]::White
        $lcFont = New-Object System.Drawing.Font('Microsoft YaHei UI', 8, [System.Drawing.FontStyle]::Bold)
        $tx = [Math]::Min($targetW - 38, $mx + 14)
        $ty = [Math]::Max(2, $my - 10)
        $g2.FillRectangle($lcBg, $tx, $ty, 34, 15)
        $g2.DrawString('上次', $lcFont, $lcFg, $tx + 3, $ty + 1)
        $lcPen.Dispose()
        $lcBg.Dispose()
        $lcFont.Dispose()
      }
    }

    $g2.Dispose()
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long][Math]::Max(30, [Math]::Min(92, $Quality)))
    $ms = New-Object System.IO.MemoryStream
    $scaled.Save($ms, $codec, $encParams)
    $scaled.Dispose()
    $b64 = [Convert]::ToBase64String($ms.ToArray())
    $ms.Dispose()

    $outObj = @{
      ok = $true
      mode = $Mode
      scope = $Scope
      width = $targetW
      height = $targetH
      mime = 'image/jpeg'
      rect = @{ left = [int]$capBounds.Left; top = [int]$capBounds.Top; width = [int]$capBounds.Width; height = [int]$capBounds.Height }
      vs = @{ left = [int]$vs.Left; top = [int]$vs.Top; width = [int]$vs.Width; height = [int]$vs.Height }
      screens = $screensInfo
      window = $winInfo
      markCount = $marks.Count
      marks = $marks
      imageBase64 = $b64
    }
    if ($Mode -eq 'observe') { $outObj.fingerprint = $fpB64 }
    return $outObj
  }

  # Optional foreground focus before keyboard/scroll/type actions
  $focusedOk = $true
  if ($FocusHwnd -gt 0 -and ($Mode -in @('key', 'hotkey', 'scroll', 'type'))) {
    $focusedOk = [TarsActWin]::BringToFront([IntPtr]$FocusHwnd)
    Start-Sleep -Milliseconds 35
  }

  # Capture lightweight pre-action fingerprint if diff verification requested
  $diffRect = $null
  $preFull = $null
  $preLocal = $null
  $nx = [Math]::Max(0.0, [Math]::Min(1.0, $X))
  $ny = [Math]::Max(0.0, [Math]::Min(1.0, $Y))
  $px = [int][Math]::Round($vs.Left + $nx * ($vs.Width - 1))
  $py = [int][Math]::Round($vs.Top + $ny * ($vs.Height - 1))

  if ($VerifyDiff) {
    $diffRect = Get-CaptureBoundsForDiff
    $preFull = Sample-Grayscale $diffRect.Left $diffRect.Top $diffRect.Width $diffRect.Height 64 36
    if ($Mode -in @('click', 'dclick', 'rclick', 'invoke', 'arc', 'drag')) {
      $ll = [Math]::Max($vs.Left, $px - 80)
      $lt = [Math]::Max($vs.Top, $py - 80)
      $preLocal = Sample-Grayscale $ll $lt 160 160 32 32
    }
  }

  # ==================== KEY / HOLD_KEY / KEY_DOWN / KEY_UP / RELEASE_ALL ====================
  if ($Mode -eq 'release_all') {
    $released = Release-AllHeldKeys
    return @{ ok = $true; mode = 'release_all'; released = $released }
  }
  if ($Mode -eq 'focus_window') {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $targetHwnd = [IntPtr]::Zero
    if ($FocusHwnd -gt 0) {
      $targetHwnd = [IntPtr]$FocusHwnd
    } elseif (-not [string]::IsNullOrWhiteSpace($WindowHint)) {
      $targetHwnd = [TarsActWin]::FindWindowByHint($WindowHint)
    }
    if ($targetHwnd -eq [IntPtr]::Zero) {
      return @{ ok = $false; mode = 'focus_window'; error = 'window_not_found' }
    }
    $okFocus = [TarsActWin]::BringToFront($targetHwnd)
    $sb = New-Object System.Text.StringBuilder 256
    [void][TarsActWin]::GetWindowText($targetHwnd, $sb, 256)
    $sw.Stop()
    return @{ ok = $true; mode = 'focus_window'; hwnd = [int64]$targetHwnd; title = $sb.ToString(); focused = [bool]$okFocus; elapsedMs = [int]$sw.ElapsedMilliseconds }
  }
  if ($Mode -eq 'open_app') {
    $allowedApps = @('calc.exe', 'notepad.exe', 'explorer.exe')
    $app = $Text.Trim().ToLowerInvariant()
    if ($allowedApps -notcontains $app) {
      return @{ ok = $false; mode = 'open_app'; error = "shortcut_not_allowed: $app" }
    }
    Start-Process -FilePath $app | Out-Null
    return @{ ok = $true; mode = 'open_app'; app = $app }
  }
  if ($Mode -eq 'open_uri') {
    $allowedUris = @('ms-settings:', 'ms-settings:sound', 'ms-settings:display', 'ms-settings:network')
    $uri = $Text.Trim().ToLowerInvariant()
    if ($allowedUris -notcontains $uri) {
      return @{ ok = $false; mode = 'open_uri'; error = "shortcut_not_allowed: $uri" }
    }
    Start-Process -FilePath $uri | Out-Null
    return @{ ok = $true; mode = 'open_uri'; uri = $uri }
  }
  if ($Mode -eq 'click_text') {
    $capRect = Get-CaptureBoundsForDiff
    if ($null -eq $capRect -or $capRect.Width -le 0 -or $capRect.Height -le 0) {
      return @{ ok = $false; mode = 'click_text'; error = 'invalid_capture_bounds' }
    }
    $bmp = New-Object System.Drawing.Bitmap([int]$capRect.Width, [int]$capRect.Height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.CopyFromScreen([int]$capRect.Left, [int]$capRect.Top, 0, 0, $bmp.Size)
    } finally {
      $g.Dispose()
    }
    try {
      $found = Invoke-WinRtOcrFindText $bmp $Text
    } finally {
      $bmp.Dispose()
    }
    if (-not $found.ok) {
      return @{ ok = $false; mode = 'click_text'; error = [string]$found.error }
    }
    $cpx = [int][Math]::Round($capRect.Left + [double]$found.x)
    $cpy = [int][Math]::Round($capRect.Top + [double]$found.y)
    $cnx = [Math]::Max(0.0, [Math]::Min(1.0, ($cpx - $vs.Left) / [double][Math]::Max(1, $vs.Width - 1)))
    $cny = [Math]::Max(0.0, [Math]::Min(1.0, ($cpy - $vs.Top) / [double][Math]::Max(1, $vs.Height - 1)))
    $orig = New-Object TarsActWin+POINT
    $hasOrig = [TarsActWin]::GetCursorPos([ref]$orig)
    [TarsActWin]::SendMouseAbs($cpx, $cpy, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_MOVE, 0)
    Start-Sleep -Milliseconds 30
    [TarsActWin]::SendMouseAbs($cpx, $cpy, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_LEFTDOWN, 0)
    Start-Sleep -Milliseconds 40
    [TarsActWin]::SendMouseAbs($cpx, $cpy, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_LEFTUP, 0)
    if ($hasOrig -and -not $NoRestoreCursor) {
      Start-Sleep -Milliseconds 45
      [void][TarsActWin]::SetCursorPos($orig.X, $orig.Y)
    }
    $res = @{ ok = $true; mode = 'click_text'; matchedText = [string]$found.matchedText; px = $cpx; py = $cpy; x = $cnx; y = $cny }
    if ($VerifyDiff -and $null -ne $diffRect -and $null -ne $preFull) {
      Start-Sleep -Milliseconds 260
      $postFull = Sample-Grayscale $diffRect.Left $diffRect.Top $diffRect.Width $diffRect.Height 64 36
      $diffRatio = Compute-Diff $preFull $postFull 6
      $res.diffRatio = $diffRatio
      $res.changed = ($diffRatio -ge 0.0018)
    }
    return $res
  }
  if ($Mode -eq 'key' -or $Mode -eq 'hold_key' -or $Mode -eq 'key_down' -or $Mode -eq 'key_up') {
    $vkMap = @{
      space = 0x20; enter = 0x0D; esc = 0x1B; tab = 0x09; backspace = 0x08; delete = 0x2E
      left = 0x25; up = 0x26; right = 0x27; down = 0x28
      pageup = 0x21; pagedown = 0x22; home = 0x24; end = 0x23
      shift = 0x10; ctrl = 0x11; alt = 0x12
      volume_up = 0xAF; volume_down = 0xAE; volume_mute = 0xAD
      '0' = 0x30; '1' = 0x31; '2' = 0x32; '3' = 0x33; '4' = 0x34
      '5' = 0x35; '6' = 0x36; '7' = 0x37; '8' = 0x38; '9' = 0x39
      a = 0x41; b = 0x42; c = 0x43; d = 0x44; e = 0x45; f = 0x46; g = 0x47
      h = 0x48; i = 0x49; j = 0x4A; k = 0x4B; l = 0x4C; m = 0x4D; n = 0x4E
      o = 0x4F; p = 0x50; q = 0x51; r = 0x52; s = 0x53; t = 0x54; u = 0x55
      v = 0x56; w = 0x57; x = 0x58; y = 0x59; z = 0x5A
      f1 = 0x70; f2 = 0x71; f3 = 0x72; f4 = 0x73; f5 = 0x74; f6 = 0x75
      f7 = 0x76; f8 = 0x77; f9 = 0x78; f10 = 0x79; f11 = 0x7A; f12 = 0x7B
    }
    $kn = $Key.Trim().ToLower()
    if (-not $vkMap.ContainsKey($kn)) {
      return @{ ok = $false; error = "key_not_allowed: $kn" }
    }
    $vk = [uint16]$vkMap[$kn]
    if ($Mode -eq 'key_down') {
      [TarsActWin]::SendVk($vk, $false)
      [void]$script:HeldKeys.Add([int]$vk)
      $res = @{ ok = $true; mode = 'key_down'; key = $kn; heldCount = $script:HeldKeys.Count; focused = $focusedOk }
    } elseif ($Mode -eq 'key_up') {
      [TarsActWin]::SendVk($vk, $true)
      [void]$script:HeldKeys.Remove([int]$vk)
      $res = @{ ok = $true; mode = 'key_up'; key = $kn; heldCount = $script:HeldKeys.Count; focused = $focusedOk }
    } else {
      $holdMs = if ($Mode -eq 'hold_key') { [Math]::Max(50, [Math]::Min(2500, $ScrollDelta)) } else { 35 }
      [TarsActWin]::SendVk($vk, $false)
      Start-Sleep -Milliseconds $holdMs
      [TarsActWin]::SendVk($vk, $true)
      $res = @{ ok = $true; mode = $Mode; key = $kn; holdMs = $holdMs; focused = $focusedOk }
    }
  }
  # ==================== MOVE (pure hover without clicking) ====================
  elseif ($Mode -eq 'move') {
    [TarsActWin]::SendMouseAbs($px, $py, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_MOVE, 0)
    $res = @{ ok = $true; mode = 'move'; x = $nx; y = $ny; px = $px; py = $py }
  }
  # ==================== HOTKEY ====================
  elseif ($Mode -eq 'hotkey') {
    $safeCombos = @{
      'ctrl+l' = @(0x11, 0x4C)
      'ctrl+t' = @(0x11, 0x54)
      'ctrl+w' = @(0x11, 0x57)
      'ctrl+f' = @(0x11, 0x46)
      'ctrl+a' = @(0x11, 0x41)
      'ctrl+c' = @(0x11, 0x43)
      'ctrl+v' = @(0x11, 0x56)
      'ctrl+x' = @(0x11, 0x58)
      'ctrl+z' = @(0x11, 0x5A)
      'ctrl+y' = @(0x11, 0x59)
      'ctrl+s' = @(0x11, 0x53)
      'ctrl+r' = @(0x11, 0x52)
      'ctrl+shift+t' = @(0x11, 0x10, 0x54)
      'ctrl+tab' = @(0x11, 0x09)
      'ctrl+shift+tab' = @(0x11, 0x10, 0x09)
      'alt+left' = @(0x12, 0x25)
      'alt+right' = @(0x12, 0x27)
      'alt+tab' = @(0x12, 0x09)
      'win+d' = @(0x5B, 0x44)
      'win+m' = @(0x5B, 0x4D)
    }
    $cn = $Combo.Trim().ToLower().Replace(' ', '')
    if (-not $safeCombos.ContainsKey($cn)) {
      return @{ ok = $false; error = "hotkey_not_allowed: $cn" }
    }
    $vks = $safeCombos[$cn]
    foreach ($v in $vks) { [TarsActWin]::SendVk([uint16]$v, $false); Start-Sleep -Milliseconds 12 }
    Start-Sleep -Milliseconds 30
    for ($ri = $vks.Length - 1; $ri -ge 0; $ri--) { [TarsActWin]::SendVk([uint16]$vks[$ri], $true); Start-Sleep -Milliseconds 10 }
    $res = @{ ok = $true; mode = 'hotkey'; combo = $cn; focused = $focusedOk }
  }
  # ==================== TYPE (Unicode SendInput, zero clipboard touch) ====================
  elseif ($Mode -eq 'type') {
    $safeText = if ($Text.Length -gt 240) { $Text.Substring(0, 240) } else { $Text }
    [TarsActWin]::SendUnicodeString($safeText)
    if ($Submit) {
      Start-Sleep -Milliseconds 40
      [TarsActWin]::SendVk(0x0D, $false)
      Start-Sleep -Milliseconds 25
      [TarsActWin]::SendVk(0x0D, $true)
    }
    $res = @{ ok = $true; mode = 'type'; length = $safeText.Length; submit = [bool]$Submit; focused = $focusedOk }
  }
  # ==================== SCROLL ====================
  elseif ($Mode -eq 'scroll') {
    $d = [Math]::Max(-1200, [Math]::Min(1200, $ScrollDelta))
    $orig = New-Object TarsActWin+POINT
    $hasOrig = [TarsActWin]::GetCursorPos([ref]$orig)
    if ($X -ge 0.0 -and $Y -ge 0.0) {
      [TarsActWin]::SendMouseAbs($px, $py, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_MOVE, 0)
      Start-Sleep -Milliseconds 20
    }
    [TarsActWin]::SendMouseAbs($px, $py, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_WHEEL, $d)
    if ($hasOrig -and -not $NoRestoreCursor) {
      Start-Sleep -Milliseconds 35
      [void][TarsActWin]::SetCursorPos($orig.X, $orig.Y)
    }
    $res = @{ ok = $true; mode = 'scroll'; delta = $d; px = $px; py = $py }
  }
  # ==================== UIA INVOKE FALLBACK ====================
  elseif ($Mode -eq 'invoke') {
    $invoked = $false
    $invName = ''
    try {
      $el = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($px, $py)))
      if ($null -ne $el) {
        $invName = [string]$el.Current.Name
        $pat = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
          $pat.Invoke()
          $invoked = $true
        } elseif ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pat)) {
          $pat.Toggle()
          $invoked = $true
        }
      }
    } catch { }
    $res = @{ ok = $invoked; mode = 'invoke'; name = $invName; px = $px; py = $py }
  }
  # ==================== ARC DRAG (true circular drag for crank wheels / dials) ====================
  elseif ($Mode -eq 'arc') {
    # Encoded in X=cx, Y=cy, ToX=radius (fraction of min(vs.W, vs.H) or screen height), ToY=startDeg, ScrollDelta=sweepDeg
    $cx = [Math]::Max(0.0, [Math]::Min(1.0, $X))
    $cy = [Math]::Max(0.0, [Math]::Min(1.0, $Y))
    $radNorm = [Math]::Max(0.015, [Math]::Min(0.45, $ToX))
    $startDeg = $ToY
    $sweepDeg = if ($ScrollDelta -ne 0) { [double]$ScrollDelta } else { 90.0 }
    $cpx = $vs.Left + $cx * ($vs.Width - 1)
    $cpy = $vs.Top + $cy * ($vs.Height - 1)
    $refDim = if ($RectHeight -gt 100) { [double]$RectHeight } else { [double]$vs.Height }
    $rPx = $radNorm * $refDim

    $orig = New-Object TarsActWin+POINT
    $hasOrig = [TarsActWin]::GetCursorPos([ref]$orig)

    $sRad = $startDeg * [Math]::PI / 180.0
    $sx = [int][Math]::Round($cpx + $rPx * [Math]::Cos($sRad))
    $sy = [int][Math]::Round($cpy + $rPx * [Math]::Sin($sRad))
    [TarsActWin]::SendMouseAbs($sx, $sy, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_MOVE, 0)
    Start-Sleep -Milliseconds 40
    [TarsActWin]::SendMouseAbs($sx, $sy, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_LEFTDOWN, 0)
    Start-Sleep -Milliseconds 55

    $steps = [Math]::Max(14, [Math]::Min(40, [int][Math]::Ceiling([Math]::Abs($sweepDeg) / 4.5)))
    $ex = $sx; $ey = $sy
    for ($si = 1; $si -le $steps; $si++) {
      $frac = $si / [double]$steps
      $ease = $frac * $frac * (3.0 - 2.0 * $frac)
      $angRad = ($startDeg + $sweepDeg * $ease) * [Math]::PI / 180.0
      $ex = [int][Math]::Round($cpx + $rPx * [Math]::Cos($angRad))
      $ey = [int][Math]::Round($cpy + $rPx * [Math]::Sin($angRad))
      [TarsActWin]::SendMouseAbs($ex, $ey, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_MOVE, 0)
      Start-Sleep -Milliseconds 18
    }
    Start-Sleep -Milliseconds 45
    [TarsActWin]::SendMouseAbs($ex, $ey, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_LEFTUP, 0)
    if ($hasOrig -and -not $NoRestoreCursor) {
      Start-Sleep -Milliseconds 60
      [void][TarsActWin]::SetCursorPos($orig.X, $orig.Y)
    }
    $res = @{ ok = $true; mode = 'arc'; cx = $cx; cy = $cy; radius = $radNorm; startDeg = $startDeg; sweepDeg = $sweepDeg; sx = $sx; sy = $sy; ex = $ex; ey = $ey }
  }
  # ==================== DRAG (smooth eased left-button drag, restores real cursor) ====================
  elseif ($Mode -eq 'drag') {
    $tx = [Math]::Max(0.0, [Math]::Min(1.0, $ToX))
    $ty = [Math]::Max(0.0, [Math]::Min(1.0, $ToY))
    $tpx = [int][Math]::Round($vs.Left + $tx * ($vs.Width - 1))
    $tpy = [int][Math]::Round($vs.Top + $ty * ($vs.Height - 1))
    $orig = New-Object TarsActWin+POINT
    $hasOrig = [TarsActWin]::GetCursorPos([ref]$orig)

    [TarsActWin]::SendMouseAbs($px, $py, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_MOVE, 0)
    Start-Sleep -Milliseconds 40
    [TarsActWin]::SendMouseAbs($px, $py, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_LEFTDOWN, 0)
    Start-Sleep -Milliseconds 55
    $steps = 18
    for ($si = 1; $si -le $steps; $si++) {
      $frac = $si / [double]$steps
      $ease = $frac * $frac * (3.0 - 2.0 * $frac) # smoothstep
      $gx = [int][Math]::Round($px + ($tpx - $px) * $ease)
      $gy = [int][Math]::Round($py + ($tpy - $py) * $ease)
      [TarsActWin]::SendMouseAbs($gx, $gy, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_MOVE, 0)
      Start-Sleep -Milliseconds 16
    }
    Start-Sleep -Milliseconds 45
    [TarsActWin]::SendMouseAbs($tpx, $tpy, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_LEFTUP, 0)
    if ($hasOrig -and -not $NoRestoreCursor) {
      Start-Sleep -Milliseconds 55
      [void][TarsActWin]::SetCursorPos($orig.X, $orig.Y)
    }
    $res = @{ ok = $true; mode = 'drag'; x = $nx; y = $ny; toX = $tx; toY = $ty; px = $px; py = $py; tpx = $tpx; tpy = $tpy }
  }
  # ==================== CLICK / DCLICK / RCLICK ====================
  else {
    $orig = New-Object TarsActWin+POINT
    $hasOrig = [TarsActWin]::GetCursorPos([ref]$orig)
    $downFlag = if ($Mode -eq 'rclick') { [TarsActWin]::MOUSEEVENTF_RIGHTDOWN } else { [TarsActWin]::MOUSEEVENTF_LEFTDOWN }
    $upFlag = if ($Mode -eq 'rclick') { [TarsActWin]::MOUSEEVENTF_RIGHTUP } else { [TarsActWin]::MOUSEEVENTF_LEFTUP }

    # Hover move first (reveals auto-hidden video controls in Bilibili/YouTube/players)
    [TarsActWin]::SendMouseAbs($px, $py, $vs.Left, $vs.Top, $vs.Width, $vs.Height, [TarsActWin]::MOUSEEVENTF_MOVE, 0)
    Start-Sleep -Milliseconds 45
    [TarsActWin]::SendMouseAbs($px, $py, $vs.Left, $vs.Top, $vs.Width, $vs.Height, $downFlag, 0)
    Start-Sleep -Milliseconds 48
    [TarsActWin]::SendMouseAbs($px, $py, $vs.Left, $vs.Top, $vs.Width, $vs.Height, $upFlag, 0)
    if ($Mode -eq 'dclick') {
      Start-Sleep -Milliseconds 55
      [TarsActWin]::SendMouseAbs($px, $py, $vs.Left, $vs.Top, $vs.Width, $vs.Height, $downFlag, 0)
      Start-Sleep -Milliseconds 48
      [TarsActWin]::SendMouseAbs($px, $py, $vs.Left, $vs.Top, $vs.Width, $vs.Height, $upFlag, 0)
    }
    if ($hasOrig -and -not $NoRestoreCursor) {
      Start-Sleep -Milliseconds 70
      [void][TarsActWin]::SetCursorPos($orig.X, $orig.Y)
    }
    $res = @{ ok = $true; mode = $Mode; x = $nx; y = $ny; px = $px; py = $py }
  }

  # ==================== POST-ACTION DIFF VERIFICATION ====================
  if ($VerifyDiff -and $null -ne $diffRect -and $null -ne $preFull) {
    Start-Sleep -Milliseconds 360
    $postFull = Sample-Grayscale $diffRect.Left $diffRect.Top $diffRect.Width $diffRect.Height 64 36
    $diffRatio = Compute-Diff $preFull $postFull 6
    $localDiff = 0.0
    if ($null -ne $preLocal) {
      $ll = [Math]::Max($vs.Left, $px - 80)
      $lt = [Math]::Max($vs.Top, $py - 80)
      $postLocal = Sample-Grayscale $ll $lt 160 160 32 32
      $localDiff = Compute-Diff $preLocal $postLocal 6
    }
    $res.diffRatio = $diffRatio
    $res.localDiffRatio = $localDiff
    $res.changed = ($diffRatio -ge 0.0018 -or $localDiff -ge 0.012)
  }

  return $res
  } # end Invoke-DesktopActRequest

  if ($Mode -eq 'daemon') {
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    [Console]::Out.WriteLine((@{ ready = $true; pid = $PID } | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
    while ($true) {
      $line = [Console]::In.ReadLine()
      if ($null -eq $line) { break }
      $trimmed = $line.Trim()
      if (-not $trimmed) { continue }
      $reqId = $null
      try {
        $req = $trimmed | ConvertFrom-Json
        $reqId = $req.id
        $rm = [string]$req.mode
        if ($rm -eq 'exit') { Release-AllHeldKeys | Out-Null; break }
        if ($rm -eq 'ping') {
          [Console]::Out.WriteLine((@{ id = $reqId; ok = $true; pong = $true; pid = $PID } | ConvertTo-Json -Compress))
          [Console]::Out.Flush()
          continue
        }
        $rx = if ($null -ne $req.x) { [double]$req.x } else { 0.5 }
        $ry = if ($null -ne $req.y) { [double]$req.y } else { 0.5 }
        $rtx = if ($null -ne $req.toX) { [double]$req.toX } else { 0.5 }
        $rty = if ($null -ne $req.toY) { [double]$req.toY } else { 0.5 }
        $rmw = if ($null -ne $req.maxWidth) { [int]$req.maxWidth } else { 1280 }
        $rq = if ($null -ne $req.quality) { [int]$req.quality } else { 74 }
        $rmm = if ($null -ne $req.maxMarks) { [int]$req.maxMarks } else { 42 }
        $rsc = if ($req.scope) { [string]$req.scope } else { 'active' }
        $rwh = if ($req.windowHint) { [string]$req.windowHint } else { '' }
        $rsi = if ($null -ne $req.screenIndex) { [int]$req.screenIndex } else { -1 }
        $rlcx = if ($null -ne $req.lastClickX) { [double]$req.lastClickX } else { -1.0 }
        $rlcy = if ($null -ne $req.lastClickY) { [double]$req.lastClickY } else { -1.0 }
        $rk = if ($req.key) { [string]$req.key } else { '' }
        $rcb = if ($req.combo) { [string]$req.combo } else { '' }
        $rt = if ($req.text) { [string]$req.text } else { '' }
        $rsub = [bool]$req.submit
        $rsd = if ($null -ne $req.scrollDelta) { [int]$req.scrollDelta } else { -480 }
        $rfh = if ($null -ne $req.focusHwnd) { [int64]$req.focusHwnd } else { 0 }
        $rvd = [bool]$req.verifyDiff
        $rrl = if ($null -ne $req.rectLeft) { [int]$req.rectLeft } else { 0 }
        $rrt = if ($null -ne $req.rectTop) { [int]$req.rectTop } else { 0 }
        $rrw = if ($null -ne $req.rectWidth) { [int]$req.rectWidth } else { 0 }
        $rrh = if ($null -ne $req.rectHeight) { [int]$req.rectHeight } else { 0 }
        $resp = Invoke-DesktopActRequest $rm $rx $ry $rtx $rty $rmw $rq $rmm $rsc $rwh $rsi $rlcx $rlcy $rk $rcb $rt $rsub $rsd $rfh $rvd $rrl $rrt $rrw $rrh
        $resp.id = $reqId
        [Console]::Out.WriteLine(($resp | ConvertTo-Json -Compress -Depth 6))
        [Console]::Out.Flush()
      } catch {
        [Console]::Out.WriteLine((@{ id = $reqId; ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress))
        [Console]::Out.Flush()
      }
    }
    Release-AllHeldKeys | Out-Null
    exit 0
  }

  $single = Invoke-DesktopActRequest $Mode $X $Y $ToX $ToY $MaxWidth $Quality $MaxMarks $Scope $WindowHint $ScreenIndex $LastClickX $LastClickY $Key $Combo $Text ([bool]$Submit) $ScrollDelta $FocusHwnd ([bool]$VerifyDiff) $RectLeft $RectTop $RectWidth $RectHeight
  Write-Output ($single | ConvertTo-Json -Compress -Depth 6)
  if ($single.ok -eq $false) { exit 1 }
} catch {
  Write-Output (@{ ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress)
  exit 1
}
