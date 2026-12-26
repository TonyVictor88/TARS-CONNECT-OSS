# SPDX-License-Identifier: MIT
# Lightweight read-only Windows UI Automation (UIA) foreground window inspector.
# Outputs JSON array of visible interactive controls (name, controlType, normalized rect, isPassword).
# Strictly never reads or emits password values.
param(
  [int]$MaxNodes = 60
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'

try {
  Add-Type -AssemblyName PresentationFramework
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class TarsUiaWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@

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
  $vw = [Math]::Max(1.0, [double][System.Windows.SystemParameters]::VirtualScreenWidth)
  $vh = [Math]::Max(1.0, [double][System.Windows.SystemParameters]::VirtualScreenHeight)
  $vx = [double][System.Windows.SystemParameters]::VirtualScreenLeft
  $vy = [double][System.Windows.SystemParameters]::VirtualScreenTop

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
