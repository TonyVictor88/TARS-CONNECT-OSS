# SPDX-License-Identifier: MIT
# Offline Windows multi-monitor & mixed-DPI verification script for scripts/live-hud-overlay.ps1.
$ErrorActionPreference = 'Stop'

$scriptPath = Join-Path $PSScriptRoot 'live-hud-overlay.ps1'
if (-not (Test-Path -LiteralPath $scriptPath)) {
  throw "Missing overlay script: $scriptPath"
}

$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$errors)
if ($errors -and $errors.Count -gt 0) {
  $errors | ForEach-Object { Write-Error $_.Message }
  exit 2
}

$fn = $ast.Find({
  param($n)
  $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Resolve-HudCaptionPlacement'
}, $true)
if (-not $fn) {
  throw 'Resolve-HudCaptionPlacement function not found'
}
Invoke-Expression $fn.Extent.Text

function Assert-InsideWa($res, $wa, $cw, $ch, $label) {
  if ($res.Left -lt $wa.Left -or $res.Top -lt $wa.Top -or ($res.Left + $cw) -gt $wa.Right -or ($res.Top + $ch) -gt $wa.Bottom) {
    throw "FAIL [$label]: rect=($($res.Left),$($res.Top),$($cw)x$($ch)) outside wa=($($wa.Left),$($wa.Top),$($wa.Right),$($wa.Bottom))"
  }
}

$cases = @(
  @{
    name = 'staggered-100pct-orb'
    mode = 'orb'; anchor = ''; vc = $true
    orbL = 914; orbT = 14; aiX = 2200; aiY = 500; hasM = $false; mX = 0; mY = 0
    cw = 460; ch = 88; wantScr = 'mon1'
    mons = @(
      @{ name = 'mon1'; Left = 0; Top = 0; Right = 1920; Bottom = 1040; Width = 1920; Height = 1040 },
      @{ name = 'mon2'; Left = 1920; Top = 360; Right = 3200; Bottom = 1040; Width = 1280; Height = 680 }
    )
  },
  @{
    name = 'staggered-100pct-vc'
    mode = 'virtual-cursor'; anchor = ''; vc = $true
    orbL = 914; orbT = 14; aiX = 2200; aiY = 500; hasM = $false; mX = 0; mY = 0
    cw = 460; ch = 88; wantScr = 'mon2'
    mons = @(
      @{ name = 'mon1'; Left = 0; Top = 0; Right = 1920; Bottom = 1040; Width = 1920; Height = 1040 },
      @{ name = 'mon2'; Left = 1920; Top = 360; Right = 3200; Bottom = 1040; Width = 1280; Height = 680 }
    )
  },
  @{
    name = 'mixed-dpi-150pct-100pct'
    mode = 'virtual-cursor'; anchor = ''; vc = $true
    orbL = 600; orbT = 14; aiX = 1600; aiY = 420; hasM = $false; mX = 0; mY = 0
    cw = 460; ch = 88; wantScr = 'mon2'
    mons = @(
      @{ name = 'mon1'; Left = 0; Top = 0; Right = 1280; Bottom = 693; Width = 1280; Height = 693 },
      @{ name = 'mon2'; Left = 1280; Top = 240; Right = 2560; Bottom = 920; Width = 1280; Height = 680 }
    )
  },
  @{
    name = 'mixed-dpi-125pct-100pct-bottom'
    mode = 'bottom'; anchor = ''; vc = $true
    orbL = 500; orbT = 14; aiX = 1800; aiY = 600; hasM = $true; mX = 1800; mY = 600
    cw = 460; ch = 88; wantScr = 'mon2'
    mons = @(
      @{ name = 'mon1'; Left = 0; Top = 0; Right = 1536; Bottom = 832; Width = 1536; Height = 832 },
      @{ name = 'mon2'; Left = 1536; Top = 120; Right = 2816; Bottom = 800; Width = 1280; Height = 680 }
    )
  },
  @{
    name = 'negative-x-left-monitor'
    mode = 'mouse'; anchor = ''; vc = $false
    orbL = 900; orbT = 14; aiX = 0; aiY = 0; hasM = $true; mX = -1000; mY = 120
    cw = 460; ch = 88; wantScr = 'left'
    mons = @(
      @{ name = 'left'; Left = -1920; Top = 0; Right = 0; Bottom = 1040; Width = 1920; Height = 1040 },
      @{ name = 'main'; Left = 0; Top = 0; Right = 1920; Bottom = 1040; Width = 1920; Height = 1040 }
    )
  },
  @{
    name = 'top-and-left-taskbar'
    mode = 'orb'; anchor = 'top-left'; vc = $false
    orbL = 900; orbT = 56; aiX = 0; aiY = 0; hasM = $false; mX = 0; mY = 0
    cw = 460; ch = 88; wantScr = 'main'
    mons = @(
      @{ name = 'main'; Left = 64; Top = 40; Right = 1920; Bottom = 1080; Width = 1856; Height = 1040 }
    )
  },
  @{
    name = 'narrow-480-large-font-clamped'
    mode = 'orb'; anchor = ''; vc = $false
    orbL = 194; orbT = 14; aiX = 0; aiY = 0; hasM = $false; mX = 0; mY = 0
    cw = 540; ch = 120; wantScr = 'narrow'
    mons = @(
      @{ name = 'narrow'; Left = 0; Top = 0; Right = 480; Bottom = 800; Width = 480; Height = 800 }
    )
  }
)

$passed = 0
foreach ($c in $cases) {
  $mons = $c.mons
  $pick = {
    param($x, $y)
    foreach ($m in $mons) {
      if ($x -ge $m.Left -and $x -lt $m.Right -and $y -ge $m.Top -and $y -lt $m.Bottom) {
        return @{ Name = $m.name; Wa = [pscustomobject]$m }
      }
    }
    return @{ Name = $mons[0].name; Wa = [pscustomobject]$mons[0] }
  }
  $res = Resolve-HudCaptionPlacement `
    -FollowMode $c.mode -AiAnchor $c.anchor -VcActive $c.vc `
    -OrbLeft $c.orbL -OrbTop $c.orbT -OrbWidth 92 -OrbHeight 92 `
    -AiX $c.aiX -AiY $c.aiY -HasMouse $c.hasM -MouseX $c.mX -MouseY $c.mY `
    -CapWidth $c.cw -CapHeight $c.ch -SmoothL 764 -SmoothT 112 -LastScreenName 'mon1' `
    -PickWorkingArea $pick
  if ($res.ScreenName -ne $c.wantScr) {
    throw "FAIL [$($c.name)]: expected screen $($c.wantScr), got $($res.ScreenName)"
  }
  $targetWa = $mons | Where-Object { $_.name -eq $c.wantScr } | Select-Object -First 1
  $effW = if ($res.ContainsKey('Width')) { [double]$res.Width } else { [double]$c.cw }
  if ($c.name -eq 'narrow-480-large-font-clamped' -and $effW -gt 464.0) {
    throw "FAIL [$($c.name)]: expected clamped Width <= 464, got $effW"
  }
  Assert-InsideWa $res $targetWa $effW $c.ch $c.name
  $passed++
}

$raw = Get-Content -LiteralPath $scriptPath -Raw -Encoding UTF8
foreach ($needle in @('Get-WpfDpiScale', 'userHidden', "PSObject.Properties.Name -contains 'captionAnchor'")) {
  if ($raw -notmatch [regex]::Escape($needle)) {
    throw "FAIL: missing guard '$needle' in live-hud-overlay.ps1"
  }
}

Write-Output "VERIFY_HUD_OVERLAY_OK: $passed/$($cases.Count) monitor/DPI cases passed + PS5.1 parse OK"
