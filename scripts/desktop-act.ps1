# SPDX-License-Identifier: MIT
# Safe, bounded Windows desktop helper for TARS-CONNECT Live HUD.
# Supports:
#   -Mode capture : captures virtual/primary screen scaled to JPEG (<=960px wide) as base64 JSON
#   -Mode click   : left click at normalized (0..1) virtual screen coordinates (caller gates control mode)
#   -Mode dclick  : left double-click at normalized (0..1) coordinates
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('capture', 'click', 'dclick')]
  [string]$Mode,
  [double]$X = 0.5,
  [double]$Y = 0.5,
  [int]$MaxWidth = 960,
  [int]$Quality = 62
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
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
}
"@

  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  if ($Mode -eq 'capture') {
    $bmp = New-Object System.Drawing.Bitmap($vs.Width, $vs.Height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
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
    Write-Output (@{ ok = $true; width = $targetW; height = $targetH; mime = 'image/jpeg'; imageBase64 = $b64 } | ConvertTo-Json -Compress)
    exit 0
  }

  $nx = [Math]::Max(0.0, [Math]::Min(1.0, $X))
  $ny = [Math]::Max(0.0, [Math]::Min(1.0, $Y))
  $px = [int][Math]::Round($vs.Left + $nx * $vs.Width)
  $py = [int][Math]::Round($vs.Top + $ny * $vs.Height)

  $cur = New-Object TarsActWin+POINT
  if ([TarsActWin]::GetCursorPos([ref]$cur)) {
    $steps = 8
    for ($i = 1; $i -le $steps; $i++) {
      $t = $i / [double]$steps
      $ease = 1.0 - [Math]::Pow(1.0 - $t, 2)
      $gx = [int][Math]::Round($cur.X + ($px - $cur.X) * $ease)
      $gy = [int][Math]::Round($cur.Y + ($py - $cur.Y) * $ease)
      [void][TarsActWin]::SetCursorPos($gx, $gy)
      Start-Sleep -Milliseconds 16
    }
  } else {
    [void][TarsActWin]::SetCursorPos($px, $py)
  }
  Start-Sleep -Milliseconds 35
  [TarsActWin]::mouse_event([TarsActWin]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 25
  [TarsActWin]::mouse_event([TarsActWin]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
  if ($Mode -eq 'dclick') {
    Start-Sleep -Milliseconds 60
    [TarsActWin]::mouse_event([TarsActWin]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 25
    [TarsActWin]::mouse_event([TarsActWin]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
  }
  Write-Output (@{ ok = $true; mode = $Mode; x = $nx; y = $ny; px = $px; py = $py } | ConvertTo-Json -Compress)
} catch {
  Write-Output (@{ ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress)
  exit 1
}
