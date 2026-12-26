# SPDX-License-Identifier: MIT
# Lightweight read-only Windows UI Automation (UIA) foreground window inspector.
# Per-Monitor DPI Awareness v2 enabled so rects match desktop-act.ps1 on scaled multi-monitor setups.
# Strictly never reads or emits password values.
param(
  [int]$MaxNodes = 60
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'

try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class TarsUiaWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static void EnablePerMonitorDpi() {
    try {
      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) { SetProcessDPIAware(); }
    } catch {
      try { SetProcessDPIAware(); } catch { }
    }
  }
}
"@
  [TarsUiaWin]::EnablePerMonitorDpi()
  Add-Type -AssemblyName PresentationFramework, System.Windows.Forms, UIAutomationClient, UIAutomationTypes

  $hwnd = [TarsUiaWin]::GetForegroundWindow()
  if ($hwnd -eq [IntPtr]::Zero) {
    Write-Output (@{ ok = $true; window = $null; items = @() } | ConvertTo-Json -Compress)
    exit 0
  }

  $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  if ($null -eq $root) {
    Write-Output (@{ ok = $true; window = $null; items = @() } | ConvertTo-Json -Compress)
    exit 0
  }

  $wRect = $root.Current.BoundingRectangle
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $vw = [Math]::Max(1.0, [double]$vs.Width)
  $vh = [Math]::Max(1.0, [double]$vs.Height)
  $vx = [double]$vs.Left
  $vy = [double]$vs.Top

  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue($root)

  $items = New-Object System.Collections.ArrayList
  $visited = 0
  $maxVisit = [Math]::Min(600, [Math]::Max(60, $MaxNodes * 8))

  while ($queue.Count -gt 0 -and $items.Count -lt $MaxNodes -and $visited -lt $maxVisit) {
    $el = $queue.Dequeue()
    $visited++
    try {
      $cur = $el.Current
      if (-not $cur.IsOffscreen -and $cur.IsEnabled) {
        $ctype = [string]$cur.ControlType.ProgrammaticName
        $shortType = $ctype -replace '^ControlType\.', ''
        $isPass = [bool]$cur.IsPassword
        $name = if ($isPass) { '[PASSWORD_MASKED]' } else { [string]$cur.Name }
        $r = $cur.BoundingRectangle
        $interesting = $shortType -in @('Button', 'Edit', 'ComboBox', 'CheckBox', 'RadioButton', 'TabItem', 'MenuItem', 'Hyperlink', 'ListItem', 'Slider')
        if ($interesting -and $r.Width -gt 4 -and $r.Height -gt 4 -and ($name.Trim().Length -gt 0 -or $isPass)) {
          [void]$items.Add(@{
            name = $(if ($name.Length -gt 80) { $name.Substring(0, 80) } else { $name })
            type = $shortType
            isPassword = $isPass
            x = [Math]::Round(([double]$r.Left - $vx) / $vw, 4)
            y = [Math]::Round(([double]$r.Top - $vy) / $vh, 4)
            w = [Math]::Round([double]$r.Width / $vw, 4)
            h = [Math]::Round([double]$r.Height / $vh, 4)
          })
        }
      }
      $child = $walker.GetFirstChild($el)
      while ($null -ne $child -and $queue.Count -lt 400) {
        $queue.Enqueue($child)
        $child = $walker.GetNextSibling($child)
      }
    } catch { }
  }

  $winInfo = @{
    title = [string]$root.Current.Name
    className = [string]$root.Current.ClassName
    processId = [int]$root.Current.ProcessId
    hwnd = [int64]$hwnd
    bounds = @{
      x = [Math]::Round(([double]$wRect.Left - $vx) / $vw, 4)
      y = [Math]::Round(([double]$wRect.Top - $vy) / $vh, 4)
      w = [Math]::Round([double]$wRect.Width / $vw, 4)
      h = [Math]::Round([double]$wRect.Height / $vh, 4)
    }
  }
  Write-Output (@{ ok = $true; window = $winInfo; count = $items.Count; items = $items } | ConvertTo-Json -Compress -Depth 5)
} catch {
  Write-Output (@{ ok = $false; error = [string]$_.Exception.Message; items = @() } | ConvertTo-Json -Compress)
}
