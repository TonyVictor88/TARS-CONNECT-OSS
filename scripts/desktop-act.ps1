# SPDX-License-Identifier: MIT
# Safe, bounded Windows desktop helper for TARS-CONNECT Live HUD.
# Supports:
#   -Mode capture : captures active/full monitor scaled to JPEG as base64 JSON
#   -Mode click   : left click at normalized (0..1) virtual screen coordinates (restores real cursor)
#   -Mode dclick  : left double-click at normalized (0..1) coordinates (restores real cursor)
#   -Mode key     : safe allow-listed hotkey/media key press (space/enter/esc/left/right/up/down/pageup/pagedown/m/f/k)
#   -Mode scroll  : vertical mouse wheel scroll (-360 down / +360 up)
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('capture', 'click', 'dclick', 'key', 'scroll')]
  [string]$Mode,
  [double]$X = 0.5,
  [double]$Y = 0.5,
  [int]$MaxWidth = 1024,
  [int]$Quality = 72,
  [ValidateSet('active', 'full')]
  [string]$Scope = 'active',
  [string]$Key = '',
  [int]$ScrollDelta = -360
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

try {
  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class TarsActWin {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_WHEEL = 0x0800;
  public const uint KEYEVENTF_KEYUP = 0x0002;
}
"@

  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  if ($Mode -eq 'capture') {
    $capBounds = $vs
    if ($Scope -eq 'active') {
      try {
        $fg = [TarsActWin]::GetForegroundWindow()
        if ($fg -ne [IntPtr]::Zero) {
          $capBounds = [System.Windows.Forms.Screen]::FromHandle($fg).Bounds
        } else {
          $capBounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        }
      } catch {
        $capBounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      }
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
    $g2.Dispose()
    $bmp.Dispose()

    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long][Math]::Max(30, [Math]::Min(90, $Quality)))
    $ms = New-Object System.IO.MemoryStream
    $scaled.Save($ms, $codec, $encParams)
    $scaled.Dispose()
    $b64 = [Convert]::ToBase64String($ms.ToArray())
    $ms.Dispose()
    Write-Output (@{
      ok = $true
      scope = $Scope
      width = $targetW
      height = $targetH
      mime = 'image/jpeg'
      rect = @{ left = $capBounds.Left; top = $capBounds.Top; width = $capBounds.Width; height = $capBounds.Height }
      vs = @{ left = $vs.Left; top = $vs.Top; width = $vs.Width; height = $vs.Height }
      imageBase64 = $b64
    } | ConvertTo-Json -Compress)
    exit 0
  }

  if ($Mode -eq 'key') {
    $vkMap = @{
      space = 0x20; enter = 0x0D; esc = 0x1B
      left = 0x25; up = 0x26; right = 0x27; down = 0x28
      pageup = 0x21; pagedown = 0x22
      m = 0x4D; f = 0x46; k = 0x4B
    }
    $kn = $Key.Trim().ToLower()
    if (-not $vkMap.ContainsKey($kn)) {
      Write-Output (@{ ok = $false; error = "key_not_allowed: $kn" } | ConvertTo-Json -Compress)
      exit 1
    }
    $vk = [byte]$vkMap[$kn]
    [TarsActWin]::keybd_event($vk, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 25
    [TarsActWin]::keybd_event($vk, 0, [TarsActWin]::KEYEVENTF_KEYUP, [UIntPtr]::Zero)
    Write-Output (@{ ok = $true; mode = 'key'; key = $kn } | ConvertTo-Json -Compress)
    exit 0
  }

  if ($Mode -eq 'scroll') {
    $d = [Math]::Max(-1200, [Math]::Min(1200, $ScrollDelta))
    [TarsActWin]::mouse_event([TarsActWin]::MOUSEEVENTF_WHEEL, 0, 0, $d, [UIntPtr]::Zero)
    Write-Output (@{ ok = $true; mode = 'scroll'; delta = $d } | ConvertTo-Json -Compress)
    exit 0
  }

  $nx = [Math]::Max(0.0, [Math]::Min(1.0, $X))
  $ny = [Math]::Max(0.0, [Math]::Min(1.0, $Y))
  $px = [int][Math]::Round($vs.Left + $nx * $vs.Width)
  $py = [int][Math]::Round($vs.Top + $ny * $vs.Height)

  $orig = New-Object TarsActWin+POINT
  $hasOrig = [TarsActWin]::GetCursorPos([ref]$orig)

  # Click at target with enough settle time for Chrome/Electron hit-testing,
  # then immediately restore the user's own mouse position so it isn't stolen.
  [void][TarsActWin]::SetCursorPos($px, $py)
  Start-Sleep -Milliseconds 25
  [TarsActWin]::mouse_event([TarsActWin]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 30
  [TarsActWin]::mouse_event([TarsActWin]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
  if ($Mode -eq 'dclick') {
    Start-Sleep -Milliseconds 50
    [TarsActWin]::mouse_event([TarsActWin]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 30
    [TarsActWin]::mouse_event([TarsActWin]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
  }
  if ($hasOrig) {
    Start-Sleep -Milliseconds 55
    [void][TarsActWin]::SetCursorPos($orig.X, $orig.Y)
  }
  Write-Output (@{ ok = $true; mode = $Mode; x = $nx; y = $ny; px = $px; py = $py } | ConvertTo-Json -Compress)
} catch {
  Write-Output (@{ ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress)
  exit 1
}
