# SPDX-License-Identifier: MIT
# TARS-CONNECT Skydive-style Windows Transparent Always-On-Top Live HUD Overlay.
# Zero external dependencies: uses built-in WPF + Win32 layered window + SSE client + pipelined TTS.
#
# Hotkeys:
#   Alt+Shift+H     Toggle HUD visibility
#   Alt+Shift+L     Toggle click-through lock (WS_EX_TRANSPARENT) & sync config
#   Alt+Shift+X     Instant barge-in interrupt (stops audio + POST /api/see/hud/interrupt)
#   Alt+Shift+Space Show HUD, unlock click-through, focus quick input box

param(
  [string]$Origin = 'http://127.0.0.1:3210',
  [double]$Opacity = 0.88,
  [switch]$ClickThrough,
  [string]$Voice = 'daily_bright',
  [string]$PidFile = ''
)

$ErrorActionPreference = 'Stop'
$Origin = $Origin.Trim().TrimEnd('/')
if ($Origin -notmatch '^https?://(127\.0\.0\.1|localhost)(:\d{1,5})?$') {
  [Console]::Error.WriteLine("Rejected non-loopback origin: $Origin")
  exit 2
}

# Write PID file before WPF/Add-Type so lifecycle probe detects startup immediately
if ($PidFile) {
  $pidDir = Split-Path -Parent $PidFile
  if ($pidDir -and -not (Test-Path $pidDir)) {
    New-Item -ItemType Directory -Path $pidDir -Force | Out-Null
  }
  Set-Content -Path $PidFile -Value "$PID" -Encoding ASCII -NoNewline
}

$port = 3210
if ($Origin -match ':(\d{1,5})$') { $port = [int]$matches[1] }

# Single-instance mutex per TARS port
$createdNew = $false
$mutexName = "Local\TarsLiveHudOverlay_$port"
$mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Net.Http, System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class TarsHudWin32 {
    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_TRANSPARENT = 0x00000020;
    public const int WS_EX_TOOLWINDOW = 0x00000080;
    public const int WS_EX_LAYERED = 0x00080000;
    public const int WM_HOTKEY = 0x0312;
    public const uint MOD_ALT = 0x0001;
    public const uint MOD_SHIFT = 0x0004;

    [DllImport("user32.dll", SetLastError = true)]
    public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    public static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_SHOWWINDOW = 0x0040;
    public const uint SWP_NOZORDER = 0x0004;

    public static void SpanVirtualScreen(IntPtr hWnd, int x, int y, int w, int h) {
        if (hWnd == IntPtr.Zero) return;
        SetWindowPos(hWnd, HWND_TOPMOST, x, y, w, h, SWP_NOACTIVATE);
    }

    public static void SetClickThrough(IntPtr hWnd, bool enabled) {
        if (hWnd == IntPtr.Zero) return;
        int ex = GetWindowLong(hWnd, GWL_EXSTYLE);
        ex |= WS_EX_LAYERED | WS_EX_TOOLWINDOW;
        if (enabled) ex |= WS_EX_TRANSPARENT;
        else ex &= ~WS_EX_TRANSPARENT;
        SetWindowLong(hWnd, GWL_EXSTYLE, ex);
    }
}
"@

# Thread-safe shared state
$state = [hashtable]::Synchronized(@{
  Origin = $Origin
  Mode = 'companion'
  ClickThrough = [bool]$ClickThrough
  Opacity = [Math]::Max(0.45, [Math]::Min(0.98, $Opacity))
  TtsVoice = $(if ($Voice -and $Voice -match '^[a-zA-Z0-9._-]+$') { $Voice } else { 'daily_bright' })
  AutoSpeakReplies = $true
  OverlayAudioEnabled = $true
  ShowSpeakerLabel = $true
  VirtualCursorEnabled = $true
  FollowMode = 'bottom'
  Generation = 0
  SseConnected = $false
  Closing = $false
  InputOpen = $false
  Subtitles = New-Object System.Collections.ArrayList
  PendingReticle = $null
  ReticleHideAt = [DateTime]::MinValue
  CursorSeq = 0
  AgentStatus = 'idle'
  AgentStatusLabel = ''
  LastActivityUtc = [DateTime]::UtcNow
  Collapsed = $false
  CollapseDirty = $false
  StatusFlash = ''
  StatusFlashUntil = [DateTime]::MinValue
  SpeechQueue = [System.Collections.Queue]::Synchronized((New-Object System.Collections.Queue))
  ActivePlayer = $null
  Dirty = $true
  ConfigDirty = $true
  ReticleDirty = $false
  LastSseEvent = ''
})

# Main HUD XAML
$hudXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="TARS LIVE HUD"
        Width="560"
        SizeToContent="Height"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize">
  <Border x:Name="RootCard"
          CornerRadius="6"
          BorderBrush="#4658c4dc"
          BorderThickness="1"
          Background="#E00B1118"
          Padding="10,8,10,7"
          Margin="8">
    <Border.Effect>
      <DropShadowEffect BlurRadius="14" ShadowDepth="0" Color="#000000" Opacity="0.65"/>
    </Border.Effect>
    <StackPanel>
      <Grid x:Name="HeaderBar" Background="Transparent" Margin="0,0,0,6">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <StackPanel Orientation="Horizontal" VerticalAlignment="Center" Grid.Column="0">
          <Ellipse x:Name="LedDot" Width="7" Height="7" Fill="#3fb950" Margin="0,0,6,0" VerticalAlignment="Center"/>
          <TextBlock x:Name="TitleText" Text="TARS LIVE HUD" FontFamily="Consolas" FontSize="11" FontWeight="SemiBold" Foreground="#58c4dc" VerticalAlignment="Center"/>
          <Border x:Name="ModePill" Margin="8,0,0,0" Padding="5,1,5,1" CornerRadius="3" BorderBrush="#4058c4dc" BorderThickness="1" Background="#1A58c4dc">
            <TextBlock x:Name="ModeText" Text="伴随只读" FontFamily="Microsoft YaHei UI" FontSize="10" Foreground="#b8dce8"/>
          </Border>
          <Border x:Name="LockPill" Margin="5,0,0,0" Padding="5,1,5,1" CornerRadius="3" BorderBrush="#35ffffff" BorderThickness="1" Background="#14ffffff">
            <TextBlock x:Name="LockText" Text="可交互" FontFamily="Microsoft YaHei UI" FontSize="10" Foreground="#9bb2c2"/>
          </Border>
        </StackPanel>
        <TextBlock x:Name="StatusText" Grid.Column="1" Text="" FontFamily="Consolas" FontSize="10" Foreground="#e3b341" Margin="8,0,8,0" VerticalAlignment="Center" TextTrimming="CharacterEllipsis"/>
        <StackPanel Orientation="Horizontal" Grid.Column="2" VerticalAlignment="Center">
          <Button x:Name="BtnExpand" Content="展开" Visibility="Collapsed" FontFamily="Microsoft YaHei UI" FontSize="10" Padding="6,2,6,2" Margin="0,0,4,0" Background="#1858c4dc" Foreground="#b9ecfa" BorderBrush="#4458c4dc" BorderThickness="1" Cursor="Hand"/>
          <Button x:Name="BtnLock" Content="穿透" FontFamily="Microsoft YaHei UI" FontSize="10" Padding="6,2,6,2" Margin="0,0,4,0" Background="#18ffffff" Foreground="#cfe4f0" BorderBrush="#35ffffff" BorderThickness="1" Cursor="Hand"/>
          <Button x:Name="BtnInterrupt" Content="打断" FontFamily="Microsoft YaHei UI" FontSize="10" Padding="6,2,6,2" Margin="0,0,4,0" Background="#22f85149" Foreground="#ff9a95" BorderBrush="#55f85149" BorderThickness="1" Cursor="Hand"/>
          <Button x:Name="BtnInput" Content="输入" FontFamily="Microsoft YaHei UI" FontSize="10" Padding="6,2,6,2" Margin="0,0,4,0" Background="#1858c4dc" Foreground="#b9ecfa" BorderBrush="#4458c4dc" BorderThickness="1" Cursor="Hand"/>
          <Button x:Name="BtnClose" Content="×" FontFamily="Consolas" FontSize="11" Padding="6,1,6,2" Background="Transparent" Foreground="#9bb2c2" BorderBrush="Transparent" BorderThickness="0" Cursor="Hand"/>
        </StackPanel>
      </Grid>

      <Border x:Name="SubSection" BorderBrush="#1FFFFFFF" BorderThickness="0,1,0,0" Padding="0,5,0,2">
        <StackPanel x:Name="SubBox" MinHeight="44"/>
      </Border>

      <Grid x:Name="InputRow" Visibility="Collapsed" Margin="0,6,0,2">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <TextBox x:Name="InputBox"
                 Grid.Column="0"
                 FontFamily="Microsoft YaHei UI"
                 FontSize="12"
                 Foreground="#e6f1f8"
                 Background="#CC060A0F"
                 BorderBrush="#4458c4dc"
                 BorderThickness="1"
                 Padding="6,4,6,4"
                 CaretBrush="#58c4dc"/>
        <Button x:Name="BtnSend"
                Grid.Column="1"
                Content="发送"
                Margin="6,0,0,0"
                Padding="10,3,10,3"
                FontFamily="Microsoft YaHei UI"
                FontSize="11"
                Foreground="#0b1118"
                Background="#58c4dc"
                BorderThickness="0"
                Cursor="Hand"/>
      </Grid>

      <TextBlock x:Name="HotkeyHint"
                 Text="Alt+Shift+H 显隐 · Alt+Shift+L 穿透 · Alt+Shift+X 打断 · Alt+Shift+Space 输入"
                 FontFamily="Consolas"
                 FontSize="9.5"
                 Foreground="#6d8696"
                 Margin="0,4,0,0"/>
    </StackPanel>
  </Border>
</Window>
"@

# Full-screen click-through reticle overlay XAML (Window B)
$reticleXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="TARS LIVE RETICLE"
        WindowStyle="None"
        WindowStartupLocation="Manual"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize"
        IsHitTestVisible="False"
        Visibility="Collapsed">
  <Grid Background="Transparent" IsHitTestVisible="False">
    <Canvas x:Name="ReticleCanvas" Background="Transparent" IsHitTestVisible="False"/>
    <Canvas x:Name="CursorCanvas" Background="Transparent" IsHitTestVisible="False"/>
  </Grid>
</Window>
"@

$hudReader = New-Object System.Xml.XmlNodeReader ([xml]$hudXaml)
$hudWin = [Windows.Markup.XamlReader]::Load($hudReader)
$rootCard = $hudWin.FindName('RootCard')
$headerBar = $hudWin.FindName('HeaderBar')
$titleText = $hudWin.FindName('TitleText')
$lockPill = $hudWin.FindName('LockPill')
$ledDot = $hudWin.FindName('LedDot')
$modeText = $hudWin.FindName('ModeText')
$lockText = $hudWin.FindName('LockText')
$statusText = $hudWin.FindName('StatusText')
$btnExpand = $hudWin.FindName('BtnExpand')
$btnLock = $hudWin.FindName('BtnLock')
$btnInterrupt = $hudWin.FindName('BtnInterrupt')
$btnInput = $hudWin.FindName('BtnInput')
$btnClose = $hudWin.FindName('BtnClose')
$subSection = $hudWin.FindName('SubSection')
$subBox = $hudWin.FindName('SubBox')
$hotkeyHint = $hudWin.FindName('HotkeyHint')
$inputRow = $hudWin.FindName('InputRow')
$inputBox = $hudWin.FindName('InputBox')
$btnSend = $hudWin.FindName('BtnSend')

$retReader = New-Object System.Xml.XmlNodeReader ([xml]$reticleXaml)
$retWin = [Windows.Markup.XamlReader]::Load($retReader)
$retCanvas = $retWin.FindName('ReticleCanvas')
$cursorCanvas = $retWin.FindName('CursorCanvas')
$retWin.Left = [System.Windows.SystemParameters]::VirtualScreenLeft
$retWin.Top = [System.Windows.SystemParameters]::VirtualScreenTop
$retWin.Width = [System.Windows.SystemParameters]::VirtualScreenWidth
$retWin.Height = [System.Windows.SystemParameters]::VirtualScreenHeight

# Persistent AI virtual cursor elements (smooth easing + click ripple + pill label)
$brushCursorFill = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#E80B1118')
$brushCursorBadgeBg = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#D80B1118')
$cursorRipple = New-Object System.Windows.Shapes.Ellipse
$cursorRipple.Width = 10
$cursorRipple.Height = 10
$cursorRipple.StrokeThickness = 2
$cursorRipple.Opacity = 0
$cursorRipple.IsHitTestVisible = $false
[void]$cursorCanvas.Children.Add($cursorRipple)

$shimmerRing = New-Object System.Windows.Shapes.Ellipse
$shimmerRing.Width = 36
$shimmerRing.Height = 36
$shimmerRing.StrokeThickness = 2
$dashShimmer = New-Object System.Windows.Media.DoubleCollection
[void]$dashShimmer.Add(3.0)
[void]$dashShimmer.Add(3.0)
$shimmerRing.StrokeDashArray = $dashShimmer
$shimmerRing.Opacity = 0
$shimmerRing.IsHitTestVisible = $false
[void]$cursorCanvas.Children.Add($shimmerRing)

$cursorArrow = New-Object System.Windows.Shapes.Polygon
$cursorPts = New-Object System.Windows.Media.PointCollection
@(
  @(0, 0), @(0, 20), @(5, 15), @(9, 24), @(12, 22), @(8, 14), @(15, 14)
) | ForEach-Object { [void]$cursorPts.Add((New-Object System.Windows.Point($_[0], $_[1]))) }
$cursorArrow.Points = $cursorPts
$cursorArrow.Fill = $brushCursorFill
$cursorArrow.StrokeThickness = 1.8
$cursorArrow.StrokeLineJoin = [System.Windows.Media.PenLineJoin]::Round
$cursorArrow.Opacity = 0
$cursorArrow.IsHitTestVisible = $false
[void]$cursorCanvas.Children.Add($cursorArrow)

$cursorBadge = New-Object System.Windows.Controls.Border
$cursorBadge.Background = $brushCursorBadgeBg
$cursorBadge.BorderThickness = New-Object System.Windows.Thickness(1)
$cursorBadge.CornerRadius = New-Object System.Windows.CornerRadius(3)
$cursorBadge.Padding = New-Object System.Windows.Thickness(6, 1.5, 6, 1.5)
$cursorBadge.Opacity = 0
$cursorBadge.IsHitTestVisible = $false
$cursorLabel = New-Object System.Windows.Controls.TextBlock
$cursorLabel.FontFamily = New-Object System.Windows.Media.FontFamily('Microsoft YaHei UI')
$cursorLabel.FontSize = 10.5
$cursorLabel.Text = ''
$cursorBadge.Child = $cursorLabel
[void]$cursorCanvas.Children.Add($cursorBadge)

# Place bottom-center above taskbar
$work = [System.Windows.SystemParameters]::WorkArea
$defaultHudLeft = $work.Left + ($work.Width - $hudWin.Width) / 2.0
$defaultHudTop = $work.Bottom - 160
$hudWin.Left = $defaultHudLeft
$hudWin.Top = $defaultHudTop

# Virtual cursor runtime state (UI thread only, spans full multi-monitor VirtualScreen)
$vsWinForms = [System.Windows.Forms.SystemInformation]::VirtualScreen
$vcCurX = $work.Left - $retWin.Left + ($work.Width / 2.0)
$vcCurY = $work.Top - $retWin.Top + ($work.Height - 180.0)
$vcTargetX = $vcCurX
$vcTargetY = $vcCurY
$vcOpacity = 0.0
$vcActiveUntil = [DateTime]::MinValue
$vcRippleStart = [DateTime]::MinValue
$vcLastSeq = 0
$vcIsControl = $false
$retHwndRef = [IntPtr]::Zero
$escWasDown = $false
$lastEscTapUtc = [DateTime]::MinValue
$lastMousePt = $null
$lastMouseSampleUtc = [DateTime]::MinValue
$lastOverrideUtc = [DateTime]::MinValue

$brushCyan = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#58c4dc')
$brushOk = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#3fb950')
$brushWarn = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#e3b341')
$brushBad = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#f85149')
$brushText = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#e6f1f8')
$brushDim = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#8fa8b8')

$modeLabels = @{
  companion = '伴随只读'
  control = '鼠标操控'
  passive = '静默旁观'
}

# Helper for background HTTP calls (with write token acquisition)
$sendHudActionScript = {
  param($shared, $method, $path, $payloadObj, $pluginId, $family, $action)
  try {
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(120)
    $headers = @{}
    if ($method -eq 'POST' -and $pluginId -and $action) {
      $tokBody = (@{ pluginId = $pluginId; family = $family; action = $action } | ConvertTo-Json -Compress)
      $tokContent = New-Object System.Net.Http.StringContent($tokBody, [System.Text.Encoding]::UTF8, 'application/json')
      $tokResp = $client.PostAsync("$($shared.Origin)/api/tokens", $tokContent).GetAwaiter().GetResult()
      $tokJson = $tokResp.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
      if ($tokJson.token) {
        $client.DefaultRequestHeaders.Add('X-Tars-Token', [string]$tokJson.token)
      }
    }
    if ($method -eq 'POST') {
      $bodyStr = if ($payloadObj) { ($payloadObj | ConvertTo-Json -Compress -Depth 6) } else { '{}' }
      $content = New-Object System.Net.Http.StringContent($bodyStr, [System.Text.Encoding]::UTF8, 'application/json')
      $resp = $client.PostAsync("$($shared.Origin)$path", $content).GetAwaiter().GetResult()
    } else {
      $resp = $client.GetAsync("$($shared.Origin)$path").GetAwaiter().GetResult()
    }
    $text = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    $client.Dispose()
    return @{ ok = $resp.IsSuccessStatusCode; status = [int]$resp.StatusCode; body = $text }
  } catch {
    return @{ ok = $false; status = 0; body = $_.Exception.Message }
  }
}

function Stop-LocalAudio {
  try {
    $p = $state.ActivePlayer
    if ($p) {
      $p.Stop()
      $state.ActivePlayer = $null
    }
  } catch { }
}

function Invoke-BgAction($method, $path, $payloadObj, $pluginId, $family, $action) {
  $rs = [runspacefactory]::CreateRunspace()
  $rs.Open()
  $ps = [powershell]::Create()
  $ps.Runspace = $rs
  [void]$ps.AddScript($sendHudActionScript).AddArgument($state).AddArgument($method).AddArgument($path).AddArgument($payloadObj).AddArgument($pluginId).AddArgument($family).AddArgument($action)
  [void]$ps.BeginInvoke()
}

function Set-HudCollapsed([bool]$collapse) {
  $cur = [bool]$state.Collapsed
  if ($cur -eq $collapse -and -not $state.CollapseDirty) { return }
  $state.Collapsed = $collapse
  $state.CollapseDirty = $false
  $prevCenterX = $hudWin.Left + ($hudWin.Width / 2.0)
  $prevBottomY = $hudWin.Top + $(if ($hudWin.ActualHeight -gt 0) { $hudWin.ActualHeight } else { 120.0 })
  if ($collapse) {
    $subSection.Visibility = [System.Windows.Visibility]::Collapsed
    $inputRow.Visibility = [System.Windows.Visibility]::Collapsed
    $state.InputOpen = $false
    $hotkeyHint.Visibility = [System.Windows.Visibility]::Collapsed
    $lockPill.Visibility = [System.Windows.Visibility]::Collapsed
    $btnLock.Visibility = [System.Windows.Visibility]::Collapsed
    $btnInterrupt.Visibility = [System.Windows.Visibility]::Collapsed
    $btnInput.Visibility = [System.Windows.Visibility]::Collapsed
    $btnExpand.Visibility = [System.Windows.Visibility]::Visible
    $titleText.Text = 'TARS'
    $headerBar.Margin = New-Object System.Windows.Thickness(0, 0, 0, 0)
    $rootCard.Padding = New-Object System.Windows.Thickness(8, 5, 8, 5)
    $hudWin.Width = 248
  } else {
    $subSection.Visibility = [System.Windows.Visibility]::Visible
    $hotkeyHint.Visibility = [System.Windows.Visibility]::Visible
    $lockPill.Visibility = [System.Windows.Visibility]::Visible
    $btnLock.Visibility = [System.Windows.Visibility]::Visible
    $btnInterrupt.Visibility = [System.Windows.Visibility]::Visible
    $btnInput.Visibility = [System.Windows.Visibility]::Visible
    $btnExpand.Visibility = [System.Windows.Visibility]::Collapsed
    $titleText.Text = 'TARS LIVE HUD'
    $headerBar.Margin = New-Object System.Windows.Thickness(0, 0, 0, 6)
    $rootCard.Padding = New-Object System.Windows.Thickness(10, 8, 10, 7)
    $hudWin.Width = 560
  }
  $hudWin.UpdateLayout()
  $newH = if ($hudWin.ActualHeight -gt 0) { $hudWin.ActualHeight } else { 44.0 }
  $hudWin.Left = $prevCenterX - ($hudWin.Width / 2.0)
  $hudWin.Top = $prevBottomY - $newH
}

function Set-Flash([string]$msg) {
  $state.StatusFlash = $msg
  $state.StatusFlashUntil = [DateTime]::UtcNow.AddSeconds(2.6)
  $state.ConfigDirty = $true
}

function Toggle-ClickThrough([bool]$syncServer) {
  $next = -not [bool]$state.ClickThrough
  $state.ClickThrough = $next
  $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($hudWin)).Handle
  [TarsHudWin32]::SetClickThrough($hwnd, $next)
  if ($next) {
    $state.InputOpen = $false
    $inputRow.Visibility = [System.Windows.Visibility]::Collapsed
  }
  $state.ConfigDirty = $true
  Set-Flash ($(if ($next) { '已锁定穿透' } else { '已解锁交互' }))
  if ($syncServer) {
    Invoke-BgAction 'POST' '/api/see/hud/config' @{ clickThrough = $next } 'see' 'see' 'hud-config'
  }
}

function Trigger-Interrupt([string]$reason = 'overlay_hotkey', [string]$flashMsg = '已打断') {
  $state.Generation = [int]$state.Generation + 1
  $state.AgentStatus = 'idle'
  $state.AgentStatusLabel = ''
  $state.SpeechQueue.Clear()
  Stop-LocalAudio
  $state.PendingReticle = $null
  $state.ReticleDirty = $true
  Set-Flash $flashMsg
  Invoke-BgAction 'POST' '/api/see/hud/interrupt' @{ reason = $reason } 'see' 'see' 'hud-interrupt'
}

function Submit-Utterance {
  $txt = $inputBox.Text.Trim()
  if (-not $txt) { return }
  $inputBox.Text = ''
  Set-Flash '已发送…'
  Invoke-BgAction 'POST' '/api/see/hud/utterance' @{ text = $txt; forwardToBrain = $true } 'see' 'see' 'hud-utterance'
}

# Wire UI events
$headerBar.Add_MouseLeftButtonDown({
  if (-not $state.ClickThrough) {
    try { $hudWin.DragMove() } catch { }
  }
})
$btnExpand.Add_Click({
  $state.LastActivityUtc = [DateTime]::UtcNow
  Set-HudCollapsed $false
})
$btnLock.Add_Click({ Toggle-ClickThrough $true })
$btnInterrupt.Add_Click({ Trigger-Interrupt })
$btnInput.Add_Click({
  $state.LastActivityUtc = [DateTime]::UtcNow
  if ($state.Collapsed) { Set-HudCollapsed $false }
  $state.InputOpen = -not $state.InputOpen
  $inputRow.Visibility = if ($state.InputOpen) { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
  if ($state.InputOpen) {
    $hudWin.Activate() | Out-Null
    $inputBox.Focus() | Out-Null
  }
})
$btnClose.Add_Click({
  $state.Closing = $true
  Stop-LocalAudio
  if ($PidFile -and (Test-Path $PidFile)) {
    try { Remove-Item -Path $PidFile -Force } catch { }
  }
  $hudWin.Close()
})
$btnSend.Add_Click({ Submit-Utterance })
$inputBox.Add_KeyDown({
  param($sender, $e)
  if ($e.Key -eq [System.Windows.Input.Key]::Return) {
    Submit-Utterance
    $e.Handled = $true
  } elseif ($e.Key -eq [System.Windows.Input.Key]::Escape) {
    $state.InputOpen = $false
    $inputRow.Visibility = [System.Windows.Visibility]::Collapsed
    $e.Handled = $true
  }
})

# Background SSE listener runspace
$sseRunspace = [runspacefactory]::CreateRunspace()
$sseRunspace.Open()
$ssePs = [powershell]::Create()
$ssePs.Runspace = $sseRunspace
[void]$ssePs.AddScript({
  param($shared)
  Add-Type -AssemblyName System.Net.Http
  $handler = New-Object System.Net.Http.HttpClientHandler
  $client = New-Object System.Net.Http.HttpClient($handler)
  $client.Timeout = [System.Threading.Timeout]::InfiniteTimeSpan

  while (-not $shared.Closing) {
    $stream = $null
    $reader = $null
    try {
      $resp = $client.GetAsync("$($shared.Origin)/api/see/hud/stream", [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
      $resp.EnsureSuccessStatusCode() | Out-Null
      $stream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
      $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
      $shared.SseConnected = $true
      $shared.ConfigDirty = $true

      $evName = 'message'
      $dataBuf = New-Object System.Text.StringBuilder

      while (-not $shared.Closing) {
        $line = $reader.ReadLine()
        if ($null -eq $line) { break }
        if ($line.StartsWith(':')) { continue }
        if ($line.StartsWith('event:')) {
          $evName = $line.Substring(6).Trim()
          continue
        }
        if ($line.StartsWith('data:')) {
          if ($dataBuf.Length -gt 0) { [void]$dataBuf.Append("`n") }
          [void]$dataBuf.Append($line.Substring(5).TrimStart())
          continue
        }
        if ($line -eq '' -and $dataBuf.Length -gt 0) {
          $rawData = $dataBuf.ToString()
          [void]$dataBuf.Clear()
          try {
            $payload = $rawData | ConvertFrom-Json
            switch ($evName) {
              'init' {
                if ($payload.config) {
                  $shared.Mode = [string]$payload.config.mode
                  $shared.ClickThrough = [bool]$payload.config.clickThrough
                  $shared.Opacity = [double]$payload.config.opacity
                  if ($payload.config.ttsVoice) { $shared.TtsVoice = [string]$payload.config.ttsVoice }
                  $shared.AutoSpeakReplies = [bool]$payload.config.autoSpeakReplies
                  $shared.OverlayAudioEnabled = [bool]$payload.config.overlayAudioEnabled
                  $shared.ShowSpeakerLabel = [bool]$payload.config.showSpeakerLabel
                  if ($null -ne $payload.config.virtualCursorEnabled) { $shared.VirtualCursorEnabled = [bool]$payload.config.virtualCursorEnabled }
                  if ($payload.config.followMode) { $shared.FollowMode = [string]$payload.config.followMode }
                }
                if ($null -ne $payload.generation) { $shared.Generation = [int]$payload.generation }
                $shared.Subtitles.Clear()
                if ($payload.subtitles) {
                  foreach ($it in $payload.subtitles) {
                    [void]$shared.Subtitles.Add(@{
                      role = [string]$it.role
                      speaker = [string]$it.speaker
                      text = [string]$it.text
                    })
                  }
                }
                $shared.Dirty = $true
                $shared.ConfigDirty = $true
              }
              'subtitle' {
                if ($payload.item) {
                  [void]$shared.Subtitles.Add(@{
                    role = [string]$payload.item.role
                    speaker = [string]$payload.item.speaker
                    text = [string]$payload.item.text
                  })
                  while ($shared.Subtitles.Count -gt 40) { $shared.Subtitles.RemoveAt(0) }
                  $shared.LastActivityUtc = [DateTime]::UtcNow
                  $shared.Collapsed = $false
                  $shared.CollapseDirty = $true
                  $shared.Dirty = $true
                }
              }
              'mode' {
                if ($payload.mode) {
                  $shared.Mode = [string]$payload.mode
                  if ($shared.Mode -ne 'control') {
                    $shared.PendingReticle = $null
                    $shared.ReticleDirty = $true
                  }
                  $shared.ConfigDirty = $true
                }
              }
              'config' {
                if ($payload.config) {
                  $shared.Mode = [string]$payload.config.mode
                  $shared.ClickThrough = [bool]$payload.config.clickThrough
                  $shared.Opacity = [double]$payload.config.opacity
                  if ($payload.config.ttsVoice) { $shared.TtsVoice = [string]$payload.config.ttsVoice }
                  $shared.AutoSpeakReplies = [bool]$payload.config.autoSpeakReplies
                  $shared.OverlayAudioEnabled = [bool]$payload.config.overlayAudioEnabled
                  $shared.ShowSpeakerLabel = [bool]$payload.config.showSpeakerLabel
                  if ($null -ne $payload.config.virtualCursorEnabled) { $shared.VirtualCursorEnabled = [bool]$payload.config.virtualCursorEnabled }
                  if ($payload.config.followMode) { $shared.FollowMode = [string]$payload.config.followMode }
                  $shared.ConfigDirty = $true
                }
              }
              'status' {
                $shared.AgentStatus = if ($payload.status) { [string]$payload.status } else { 'idle' }
                $shared.AgentStatusLabel = if ($payload.label) { [string]$payload.label } else { '' }
                if ($shared.AgentStatus -ne 'idle') {
                  $shared.LastActivityUtc = [DateTime]::UtcNow
                  $shared.Collapsed = $false
                  $shared.CollapseDirty = $true
                }
                $shared.ConfigDirty = $true
              }
              'reticle' {
                $shared.PendingReticle = $payload.reticle
                $shared.ReticleHideAt = [DateTime]::UtcNow.AddMilliseconds(2200)
                $shared.CursorSeq = [int]$shared.CursorSeq + 1
                $shared.LastActivityUtc = [DateTime]::UtcNow
                $shared.ReticleDirty = $true
              }
              'interrupt' {
                if ($null -ne $payload.generation) { $shared.Generation = [int]$payload.generation }
                else { $shared.Generation = [int]$shared.Generation + 1 }
                $shared.SpeechQueue.Clear()
                $p = $shared.ActivePlayer
                if ($p) { try { $p.Stop() } catch { }; $shared.ActivePlayer = $null }
                $shared.PendingReticle = $null
                $shared.ReticleDirty = $true
                $shared.StatusFlash = '已打断'
                $shared.StatusFlashUntil = [DateTime]::UtcNow.AddSeconds(2)
                $shared.ConfigDirty = $true
              }
              'speech' {
                if ($shared.AutoSpeakReplies -and $shared.OverlayAudioEnabled -and $payload.chunks) {
                  $gen = [int]$payload.generation
                  foreach ($ch in $payload.chunks) {
                    $shared.SpeechQueue.Enqueue(@{
                      generation = $gen
                      text = [string]$ch.text
                    })
                  }
                }
              }
            }
          } catch { }
          $evName = 'message'
        }
      }
    } catch {
      $shared.SseConnected = $false
      $shared.ConfigDirty = $true
    } finally {
      if ($reader) { try { $reader.Dispose() } catch { } }
      if ($stream) { try { $stream.Dispose() } catch { } }
    }
    if (-not $shared.Closing) { Start-Sleep -Seconds 2 }
  }
  $client.Dispose()
}).AddArgument($state)
$null = $ssePs.BeginInvoke()

# Background pipelined TTS worker runspace
$ttsRunspace = [runspacefactory]::CreateRunspace()
$ttsRunspace.Open()
$ttsPs = [powershell]::Create()
$ttsPs.Runspace = $ttsRunspace
[void]$ttsPs.AddScript({
  param($shared)
  Add-Type -AssemblyName System.Net.Http
  $client = New-Object System.Net.Http.HttpClient
  $client.Timeout = [TimeSpan]::FromSeconds(45)

  function Fetch-TtsWav([string]$text, [string]$voice, [string]$origin) {
    $tokBody = '{"pluginId":"tts","family":"tts","action":"synth"}'
    $tokContent = New-Object System.Net.Http.StringContent($tokBody, [System.Text.Encoding]::UTF8, 'application/json')
    $tokResp = $client.PostAsync("$origin/api/tokens", $tokContent).GetAwaiter().GetResult()
    $tokJson = $tokResp.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
    $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, "$origin/api/tts/synth")
    if ($tokJson.token) { $req.Headers.Add('X-Tars-Token', [string]$tokJson.token) }
    $bodyJson = (@{ text = $text; voice = $voice } | ConvertTo-Json -Compress)
    $req.Content = New-Object System.Net.Http.StringContent($bodyJson, [System.Text.Encoding]::UTF8, 'application/json')
    $resp = $client.SendAsync($req).GetAwaiter().GetResult()
    $resJson = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
    if (-not $resp.IsSuccessStatusCode -or -not $resJson.id) { return $null }
    $audioBytes = $client.GetByteArrayAsync("$origin/api/tts/audio?id=$([Uri]::EscapeDataString([string]$resJson.id))").GetAwaiter().GetResult()
    return $audioBytes
  }

  while (-not $shared.Closing) {
    if ($shared.SpeechQueue.Count -eq 0) {
      Start-Sleep -Milliseconds 60
      continue
    }
    $item = $shared.SpeechQueue.Dequeue()
    if (-not $item) { continue }
    $gen = [int]$item.generation
    $txt = [string]$item.text
    if (-not $txt -or $gen -ne [int]$shared.Generation) { continue }
    if (-not $shared.AutoSpeakReplies -or -not $shared.OverlayAudioEnabled) { continue }
    try {
      $wavBytes = Fetch-TtsWav $txt ([string]$shared.TtsVoice) ([string]$shared.Origin)
      if (-not $wavBytes -or $gen -ne [int]$shared.Generation -or $shared.Closing) { continue }
      # Soft echo ducking: notify SenseVoice :6006 while speaking over external speakers
      try {
        $spOn = New-Object System.Net.Http.StringContent('{"speaking":true}', [System.Text.Encoding]::UTF8, 'application/json')
        $null = $client.PostAsync('http://127.0.0.1:6006/control', $spOn).GetAwaiter().GetResult()
      } catch { }
      $ms = New-Object System.IO.MemoryStream(,$wavBytes)
      $player = New-Object System.Media.SoundPlayer($ms)
      $shared.ActivePlayer = $player
      $player.PlaySync()
      $player.Dispose()
      $ms.Dispose()
      $shared.ActivePlayer = $null
    } catch {
      $shared.ActivePlayer = $null
    } finally {
      if ($shared.SpeechQueue.Count -eq 0 -or $gen -ne [int]$shared.Generation) {
        try {
          $spOff = New-Object System.Net.Http.StringContent('{"speaking":false}', [System.Text.Encoding]::UTF8, 'application/json')
          $null = $client.PostAsync('http://127.0.0.1:6006/control', $spOff).GetAwaiter().GetResult()
        } catch { }
      }
    }
  }
  $client.Dispose()
}).AddArgument($state)
$null = $ttsPs.BeginInvoke()

# Register Win32 global hotkeys & apply initial window styles on SourceInitialized
$hwndRef = [IntPtr]::Zero
$hudWin.Add_SourceInitialized({
  $script:hwndRef = (New-Object System.Windows.Interop.WindowInteropHelper($hudWin)).Handle
  [TarsHudWin32]::SetClickThrough($script:hwndRef, [bool]$state.ClickThrough)
  $src = [System.Windows.Interop.HwndSource]::FromHwnd($script:hwndRef)
  $src.AddHook({
    param($hwnd, $msg, $wParam, $lParam, [ref]$handled)
    if ($msg -eq [TarsHudWin32]::WM_HOTKEY) {
      $id = $wParam.ToInt32()
      switch ($id) {
        9001 {
          # Toggle visibility
          if ($hudWin.Visibility -eq [System.Windows.Visibility]::Visible) {
            $hudWin.Visibility = [System.Windows.Visibility]::Collapsed
          } else {
            $hudWin.Visibility = [System.Windows.Visibility]::Visible
          }
          $handled.Value = $true
        }
        9002 {
          Toggle-ClickThrough $true
          $handled.Value = $true
        }
        9003 {
          Trigger-Interrupt
          $handled.Value = $true
        }
        9004 {
          $hudWin.Visibility = [System.Windows.Visibility]::Visible
          if ($state.ClickThrough) { Toggle-ClickThrough $true }
          $state.LastActivityUtc = [DateTime]::UtcNow
          Set-HudCollapsed $false
          $state.InputOpen = $true
          $inputRow.Visibility = [System.Windows.Visibility]::Visible
          $hudWin.Activate() | Out-Null
          $inputBox.Focus() | Out-Null
          $handled.Value = $true
        }
      }
    }
    return [IntPtr]::Zero
  })
  # Alt+Shift+H / L / X / Space
  [void][TarsHudWin32]::RegisterHotKey($script:hwndRef, 9001, ([TarsHudWin32]::MOD_ALT -bor [TarsHudWin32]::MOD_SHIFT), 0x48)
  [void][TarsHudWin32]::RegisterHotKey($script:hwndRef, 9002, ([TarsHudWin32]::MOD_ALT -bor [TarsHudWin32]::MOD_SHIFT), 0x4C)
  [void][TarsHudWin32]::RegisterHotKey($script:hwndRef, 9003, ([TarsHudWin32]::MOD_ALT -bor [TarsHudWin32]::MOD_SHIFT), 0x58)
  [void][TarsHudWin32]::RegisterHotKey($script:hwndRef, 9004, ([TarsHudWin32]::MOD_ALT -bor [TarsHudWin32]::MOD_SHIFT), 0x20)
})

$retWin.Add_SourceInitialized({
  $script:retHwndRef = (New-Object System.Windows.Interop.WindowInteropHelper($retWin)).Handle
  [TarsHudWin32]::SetClickThrough($script:retHwndRef, $true)
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  [TarsHudWin32]::SpanVirtualScreen($script:retHwndRef, $vs.Left, $vs.Top, $vs.Width, $vs.Height)
})

# Periodic UI refresh timer (runs on STA thread, lightweight 33ms for smooth cursor & follow damping)
$uiTimer = New-Object System.Windows.Threading.DispatcherTimer
$uiTimer.Interval = [TimeSpan]::FromMilliseconds(33)
$lastAppliedClickThrough = $null
$uiTimer.Add_Tick({
  if ($state.Closing) {
    $uiTimer.Stop()
    return
  }
  $nowUtc = [DateTime]::UtcNow

  # Auto-collapse to compact pill after 12s idle; auto-expand on any conversation/activity
  if ($state.CollapseDirty) {
    Set-HudCollapsed ([bool]$state.Collapsed)
  }
  $idleSec = ($nowUtc - $state.LastActivityUtc).TotalSeconds
  if ($agentBusy -or $isSpeakingNow -or $state.InputOpen) {
    $state.LastActivityUtc = $nowUtc
    if ($state.Collapsed) { Set-HudCollapsed $false }
  } elseif (-not $state.Collapsed -and -not $hudWin.IsMouseOver -and $idleSec -ge 12.0) {
    Set-HudCollapsed $true
  }

  # Sync click-through & config chrome
  if ($state.ConfigDirty -or ($lastAppliedClickThrough -ne [bool]$state.ClickThrough)) {
    $state.ConfigDirty = $false
    $ct = [bool]$state.ClickThrough
    if ($script:hwndRef -ne [IntPtr]::Zero -and $lastAppliedClickThrough -ne $ct) {
      [TarsHudWin32]::SetClickThrough($script:hwndRef, $ct)
      $lastAppliedClickThrough = $ct
    }
    $hudWin.Opacity = [Math]::Max(0.45, [Math]::Min(0.98, [double]$state.Opacity))
    $ledDot.Fill = if ($state.SseConnected) { $brushOk } else { $brushWarn }
    $modeText.Text = if ($modeLabels.ContainsKey($state.Mode)) { $modeLabels[$state.Mode] } else { [string]$state.Mode }
    $modeText.Foreground = if ($state.Mode -eq 'control') { $brushWarn } else { $brushCyan }
    $lockText.Text = if ($ct) { '穿透中' } else { '可交互' }
    $lockText.Foreground = if ($ct) { $brushWarn } else { $brushDim }
    $btnLock.Content = if ($ct) { '解锁' } else { '穿透' }
  }

  # Layer 4 Safety Takeover: Double-Esc + Aggressive Physical Mouse Shake during active turn
  $agentBusy = [string]$state.AgentStatus -ne 'idle'
  $isSpeakingNow = ($null -ne $state.ActivePlayer)
  $escDown = ([TarsHudWin32]::GetAsyncKeyState(0x1B) -band 0x8000) -ne 0
  if ($escDown -and -not $script:escWasDown) {
    if (-not $state.InputOpen -and ($agentBusy -or $isSpeakingNow)) {
      if (($nowUtc - $script:lastEscTapUtc).TotalMilliseconds -le 420 -and ($nowUtc - $script:lastOverrideUtc).TotalMilliseconds -gt 900) {
        $script:lastOverrideUtc = $nowUtc
        $script:lastEscTapUtc = [DateTime]::MinValue
        Trigger-Interrupt 'human_double_esc' 'Esc×2 已交还控制权'
      } else {
        $script:lastEscTapUtc = $nowUtc
      }
    }
  }
  $script:escWasDown = $escDown

  if ($state.Mode -eq 'control' -and ([string]$state.AgentStatus -in @('observing', 'thinking', 'retrying')) -and ($nowUtc - $script:lastOverrideUtc).TotalMilliseconds -gt 1200) {
    $mp = New-Object TarsHudWin32+POINT
    if ([TarsHudWin32]::GetCursorPos([ref]$mp)) {
      if ($null -ne $script:lastMousePt -and ($nowUtc - $script:lastMouseSampleUtc).TotalMilliseconds -le 260) {
        $mdx = $mp.X - $script:lastMousePt.X
        $mdy = $mp.Y - $script:lastMousePt.Y
        if (($mdx * $mdx + $mdy * $mdy) -ge (180 * 180)) {
          $script:lastOverrideUtc = $nowUtc
          Trigger-Interrupt 'human_mouse_override' '已检测到手动接管'
        }
      }
      if (($nowUtc - $script:lastMouseSampleUtc).TotalMilliseconds -ge 120 -or $null -eq $script:lastMousePt) {
        $script:lastMousePt = @{ X = $mp.X; Y = $mp.Y }
        $script:lastMouseSampleUtc = $nowUtc
      }
    }
  } else {
    $script:lastMousePt = $null
  }

  if ($state.StatusFlash -and $nowUtc -lt $state.StatusFlashUntil) {
    $statusText.Text = [string]$state.StatusFlash
  } elseif ($agentBusy) {
    $phaseLabel = if ($state.AgentStatusLabel) { [string]$state.AgentStatusLabel } else {
      switch ([string]$state.AgentStatus) {
        'observing' { '看屏中…' }
        'thinking' { '思考中…' }
        'acting' { '执行中…' }
        'retrying' { '纠偏重试…' }
        default { '' }
      }
    }
    $statusText.Text = $phaseLabel
  } elseif ($statusText.Text) {
    $statusText.Text = ''
    $state.StatusFlash = ''
  }

  # Subtitle rendering
  if ($state.Dirty) {
    $state.Dirty = $false
    $subBox.Children.Clear()
    $count = $state.Subtitles.Count
    if ($count -eq 0) {
      $empty = New-Object System.Windows.Controls.TextBlock
      $empty.Text = '已连接实时伴随字幕流 · 等待对话或陪看旁白…'
      $empty.FontFamily = New-Object System.Windows.Media.FontFamily('Microsoft YaHei UI')
      $empty.FontSize = 12
      $empty.Foreground = $brushDim
      [void]$subBox.Children.Add($empty)
    } else {
      $start = [Math]::Max(0, $count - 5)
      for ($i = $start; $i -lt $count; $i++) {
        $it = $state.Subtitles[$i]
        $tb = New-Object System.Windows.Controls.TextBlock
        $tb.TextWrapping = [System.Windows.TextWrapping]::Wrap
        $tb.FontFamily = New-Object System.Windows.Media.FontFamily('Microsoft YaHei UI')
        $tb.FontSize = if ($i -eq ($count - 1)) { 13.5 } else { 11.5 }
        $tb.Opacity = if ($i -eq ($count - 1)) { 1.0 } else { 0.72 }
        $tb.Margin = New-Object System.Windows.Thickness(0, 1, 0, 2)
        if ($state.ShowSpeakerLabel) {
          $rWho = New-Object System.Windows.Documents.Run("[$($it.speaker)] ")
          $rWho.FontFamily = New-Object System.Windows.Media.FontFamily('Consolas')
          $rWho.Foreground = if ($it.role -eq 'assistant') { $brushCyan } elseif ($it.role -eq 'user') { $brushOk } else { $brushWarn }
          [void]$tb.Inlines.Add($rWho)
        }
        $rTxt = New-Object System.Windows.Documents.Run([string]$it.text)
        $rTxt.Foreground = $brushText
        [void]$tb.Inlines.Add($rTxt)
        [void]$subBox.Children.Add($tb)
      }
    }
  }

  # Reticle & safe draw-only annotation overlay rendering
  if ($state.ReticleDirty) {
    $state.ReticleDirty = $false
    $retCanvas.Children.Clear()
    $ret = $state.PendingReticle
    $isDrawOnly = ($null -ne $ret -and $ret.kind -in @('circle', 'box', 'arrow', 'highlight'))
    if ($null -ne $ret -and ($isDrawOnly -or $state.Mode -eq 'control')) {
      $rx = [double]$ret.x * $retWin.Width
      $ry = [double]$ret.y * $retWin.Height
      $rw = if ($null -ne $ret.w) { [Math]::Max(24.0, [double]$ret.w * $retWin.Width) } else { 96.0 }
      $rh = if ($null -ne $ret.h) { [Math]::Max(24.0, [double]$ret.h * $retWin.Height) } else { 56.0 }
      $accentBrush = if ($isDrawOnly) { $brushCyan } else { $brushWarn }

      if ($ret.kind -eq 'box' -or $ret.kind -eq 'highlight') {
        $rect = New-Object System.Windows.Shapes.Rectangle
        $rect.Width = $rw
        $rect.Height = $rh
        $rect.Stroke = $accentBrush
        $rect.StrokeThickness = 2
        if ($ret.kind -eq 'highlight') {
          $rect.Fill = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#266CBBD8')
        }
        [System.Windows.Controls.Canvas]::SetLeft($rect, $rx)
        [System.Windows.Controls.Canvas]::SetTop($rect, $ry)
        [void]$retCanvas.Children.Add($rect)
      } elseif ($ret.kind -eq 'circle') {
        $ring = New-Object System.Windows.Shapes.Ellipse
        $ring.Width = $rw
        $ring.Height = $rw
        $ring.Stroke = $accentBrush
        $ring.StrokeThickness = 2.5
        [System.Windows.Controls.Canvas]::SetLeft($ring, $rx - ($rw / 2.0))
        [System.Windows.Controls.Canvas]::SetTop($ring, $ry - ($rw / 2.0))
        [void]$retCanvas.Children.Add($ring)
      } elseif ($ret.kind -eq 'arrow' -and $null -ne $ret.toX -and $null -ne $ret.toY) {
        $tx = [double]$ret.toX * $retWin.Width
        $ty = [double]$ret.toY * $retWin.Height
        $line = New-Object System.Windows.Shapes.Line
        $line.X1 = $rx; $line.Y1 = $ry
        $line.X2 = $tx; $line.Y2 = $ty
        $line.Stroke = $accentBrush
        $line.StrokeThickness = 2.5
        [void]$retCanvas.Children.Add($line)
        $headDot = New-Object System.Windows.Shapes.Ellipse
        $headDot.Width = 10; $headDot.Height = 10
        $headDot.Fill = $brushWarn
        [System.Windows.Controls.Canvas]::SetLeft($headDot, $tx - 5)
        [System.Windows.Controls.Canvas]::SetTop($headDot, $ty - 5)
        [void]$retCanvas.Children.Add($headDot)
      } else {
        $ring = New-Object System.Windows.Shapes.Ellipse
        $ring.Width = 34
        $ring.Height = 34
        $ring.Stroke = $brushCyan
        $ring.StrokeThickness = 2
        [System.Windows.Controls.Canvas]::SetLeft($ring, $rx - 17)
        [System.Windows.Controls.Canvas]::SetTop($ring, $ry - 17)
        [void]$retCanvas.Children.Add($ring)

        $dot = New-Object System.Windows.Shapes.Ellipse
        $dot.Width = 6
        $dot.Height = 6
        $dot.Fill = $brushWarn
        [System.Windows.Controls.Canvas]::SetLeft($dot, $rx - 3)
        [System.Windows.Controls.Canvas]::SetTop($dot, $ry - 3)
        [void]$retCanvas.Children.Add($dot)

        if ($ret.kind -eq 'arc_drag' -and $null -ne $ret.toX -and $null -ne $ret.toY) {
          $line = New-Object System.Windows.Shapes.Line
          $line.X1 = $rx; $line.Y1 = $ry
          $line.X2 = [double]$ret.toX * $retWin.Width
          $line.Y2 = [double]$ret.toY * $retWin.Height
          $line.Stroke = $brushCyan
          $line.StrokeThickness = 2
          $dashDrag = New-Object System.Windows.Media.DoubleCollection
          [void]$dashDrag.Add(4.0)
          [void]$dashDrag.Add(3.0)
          $line.StrokeDashArray = $dashDrag
          [void]$retCanvas.Children.Add($line)
        }
      }

      if ($ret.label) {
        $tag = New-Object System.Windows.Controls.Border
        $tag.Background = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#CC0B1118')
        $tag.BorderBrush = $brushCyan
        $tag.BorderThickness = New-Object System.Windows.Thickness(1)
        $tag.CornerRadius = New-Object System.Windows.CornerRadius(3)
        $tag.Padding = New-Object System.Windows.Thickness(6, 2, 6, 2)
        $lbl = New-Object System.Windows.Controls.TextBlock
        $lbl.Text = [string]$ret.label
        $lbl.FontFamily = New-Object System.Windows.Media.FontFamily('Consolas')
        $lbl.FontSize = 11
        $lbl.Foreground = $brushCyan
        $tag.Child = $lbl
        [System.Windows.Controls.Canvas]::SetLeft($tag, $rx + 20)
        [System.Windows.Controls.Canvas]::SetTop($tag, $ry - 12)
        [void]$retCanvas.Children.Add($tag)
      }
      $retWin.Visibility = [System.Windows.Visibility]::Visible
      # Trigger smooth AI virtual cursor movement to reticle target
      if ($state.VirtualCursorEnabled -and $vcLastSeq -ne [int]$state.CursorSeq) {
        $script:vcLastSeq = [int]$state.CursorSeq
        $script:vcTargetX = $rx
        $script:vcTargetY = $ry
        $script:vcIsControl = -not $isDrawOnly
        $script:vcActiveUntil = $nowUtc.AddSeconds(6.5)
        $script:vcOpacity = 1.0
        if ($ret.kind -in @('click', 'double_click', 'arc_drag', 'circle', 'box', 'highlight')) {
          $script:vcRippleStart = $nowUtc
        }
        $kLabel = switch ([string]$ret.kind) {
          'click' { '点击' }
          'double_click' { '双击' }
          'arc_drag' { '拖拽' }
          'circle' { '圈选' }
          'box' { '框选' }
          'arrow' { '指向' }
          'highlight' { '高亮' }
          default { '定位' }
        }
        $cursorLabel.Text = if ($ret.label) { [string]$ret.label } else { $kLabel }
      }
    } else {
      $retCanvas.Children.Clear()
    }
  } elseif ($retCanvas.Children.Count -gt 0 -and $nowUtc -gt $state.ReticleHideAt) {
    $retCanvas.Children.Clear()
    $state.PendingReticle = $null
  }

  # Animate persistent AI virtual cursor, thinking shimmer & click ripple on CursorCanvas
  # In 'control' (鼠标操控) mode, keep her virtual cursor ALWAYS visible across all monitors
  $vcAlwaysOn = ($state.Mode -eq 'control') -and [bool]$state.VirtualCursorEnabled
  if ($vcAlwaysOn) {
    $script:vcIsControl = $true
    if ($cursorLabel.Text -eq '') { $cursorLabel.Text = 'AI 鼠标' }
  }
  $vcActive = [bool]$state.VirtualCursorEnabled -and ($vcAlwaysOn -or $agentBusy -or ($nowUtc -lt $vcActiveUntil))
  if ($vcActive -or $vcOpacity -gt 0.02) {
    $dx = $vcTargetX - $vcCurX
    $dy = $vcTargetY - $vcCurY
    if ([Math]::Abs($dx) -gt 0.4 -or [Math]::Abs($dy) -gt 0.4) {
      $script:vcCurX += $dx * 0.24
      $script:vcCurY += $dy * 0.24
    } else {
      $script:vcCurX = $vcTargetX
      $script:vcCurY = $vcTargetY
    }
    if ($vcActive) {
      $script:vcOpacity = [Math]::Min(1.0, $vcOpacity + 0.18)
    } else {
      $script:vcOpacity = [Math]::Max(0.0, $vcOpacity - 0.08)
    }
    $cBrush = if ([string]$state.AgentStatus -eq 'retrying') { $brushBad } elseif ($vcIsControl -or [string]$state.AgentStatus -eq 'acting') { $brushWarn } else { $brushCyan }
    $cursorArrow.Stroke = $cBrush
    $cursorBadge.BorderBrush = $cBrush
    $cursorLabel.Foreground = $cBrush
    $cursorArrow.Opacity = $vcOpacity
    [System.Windows.Controls.Canvas]::SetLeft($cursorArrow, $vcCurX)
    [System.Windows.Controls.Canvas]::SetTop($cursorArrow, $vcCurY)
    $showBadge = ($cursorLabel.Text -ne '' -or $agentBusy) -and ($vcOpacity -gt 0.1)
    if ($agentBusy) {
      $cursorLabel.Text = if ($state.AgentStatusLabel) { [string]$state.AgentStatusLabel } else {
        switch ([string]$state.AgentStatus) {
          'observing' { '看屏中…' }
          'thinking' { '思考中…' }
          'acting' { '执行中…' }
          'retrying' { '纠偏中…' }
          default { 'AI 鼠标' }
        }
      }
    }
    $cursorBadge.Opacity = if ($showBadge) { $vcOpacity } else { 0.0 }
    if ($showBadge) {
      [System.Windows.Controls.Canvas]::SetLeft($cursorBadge, $vcCurX + 16)
      [System.Windows.Controls.Canvas]::SetTop($cursorBadge, $vcCurY + 14)
    }
    # Thinking/Observing/Acting Shimmer Ring (Skydive-style living halo)
    if ($agentBusy) {
      $pulse = 0.5 + 0.5 * [Math]::Sin($nowUtc.Ticks / 1200000.0)
      $ssz = 26.0 + ($pulse * 18.0)
      $shimmerRing.Width = $ssz
      $shimmerRing.Height = $ssz
      $shimmerRing.Stroke = $cBrush
      $shimmerRing.Opacity = (0.35 + $pulse * 0.55) * $vcOpacity
      [System.Windows.Controls.Canvas]::SetLeft($shimmerRing, $vcCurX - ($ssz / 2.0) + 4)
      [System.Windows.Controls.Canvas]::SetTop($shimmerRing, $vcCurY - ($ssz / 2.0) + 4)
    } else {
      $shimmerRing.Opacity = 0.0
    }
    $ripAge = ($nowUtc - $vcRippleStart).TotalMilliseconds
    if ($ripAge -ge 0 -and $ripAge -lt 650) {
      $t = $ripAge / 650.0
      $sz = 12.0 + ($t * 54.0)
      $cursorRipple.Width = $sz
      $cursorRipple.Height = $sz
      $cursorRipple.Stroke = $cBrush
      $cursorRipple.Opacity = (1.0 - $t) * $vcOpacity * 0.9
      [System.Windows.Controls.Canvas]::SetLeft($cursorRipple, $vcTargetX - ($sz / 2.0))
      [System.Windows.Controls.Canvas]::SetTop($cursorRipple, $vcTargetY - ($sz / 2.0))
    } else {
      $cursorRipple.Opacity = 0.0
    }
    if ($retWin.Visibility -ne [System.Windows.Visibility]::Visible) {
      $retWin.Visibility = [System.Windows.Visibility]::Visible
      if ($script:retHwndRef -ne [IntPtr]::Zero) {
        $vsNow = [System.Windows.Forms.SystemInformation]::VirtualScreen
        [TarsHudWin32]::SpanVirtualScreen($script:retHwndRef, $vsNow.Left, $vsNow.Top, $vsNow.Width, $vsNow.Height)
      }
    }
  } elseif ($retCanvas.Children.Count -eq 0 -and $retWin.Visibility -eq [System.Windows.Visibility]::Visible) {
    $retWin.Visibility = [System.Windows.Visibility]::Collapsed
  }

  # Following caption box damping (mouse / virtual-cursor) with screen edge clamping
  $fm = [string]$state.FollowMode
  if ($fm -eq 'mouse' -or $fm -eq 'virtual-cursor') {
    $anchorX = $null
    $anchorY = $null
    if ($fm -eq 'mouse') {
      $pt = New-Object TarsHudWin32+POINT
      if ([TarsHudWin32]::GetCursorPos([ref]$pt)) {
        $ax = [double]$pt.X
        $ay = [double]$pt.Y
        try {
          $src = [System.Windows.PresentationSource]::FromVisual($hudWin)
          if ($src -and $src.CompositionTarget) {
            $m = $src.CompositionTarget.TransformFromDevice
            $dp = $m.Transform((New-Object System.Windows.Point($ax, $ay)))
            $ax = $dp.X
            $ay = $dp.Y
          }
        } catch { }
        $anchorX = $ax
        $anchorY = $ay
      }
    } elseif ($vcActive) {
      $anchorX = $retWin.Left + $vcCurX
      $anchorY = $retWin.Top + $vcCurY
    }

    $hw = if ($hudWin.ActualWidth -gt 0) { $hudWin.ActualWidth } else { 560.0 }
    $hh = if ($hudWin.ActualHeight -gt 0) { $hudWin.ActualHeight } else { 120.0 }
    if ($null -ne $anchorX -and $null -ne $anchorY) {
      $vsL = [System.Windows.SystemParameters]::VirtualScreenLeft
      $vsT = [System.Windows.SystemParameters]::VirtualScreenTop
      $vsR = $vsL + [System.Windows.SystemParameters]::VirtualScreenWidth
      $vsB = $vsT + [System.Windows.SystemParameters]::VirtualScreenHeight
      $wantL = $anchorX + 24.0
      $wantT = $anchorY + 26.0
      if (($wantL + $hw) -gt ($vsR - 8.0)) { $wantL = $anchorX - $hw - 20.0 }
      if (($wantT + $hh) -gt ($vsB - 48.0)) { $wantT = $anchorY - $hh - 18.0 }
      $wantL = [Math]::Max($vsL + 8.0, [Math]::Min($vsR - $hw - 8.0, $wantL))
      $wantT = [Math]::Max($vsT + 8.0, [Math]::Min($vsB - $hh - 8.0, $wantT))
    } else {
      $wantL = $defaultHudLeft
      $wantT = $defaultHudTop
    }
    $ldx = $wantL - $hudWin.Left
    $ldy = $wantT - $hudWin.Top
    if ([Math]::Abs($ldx) -gt 4.0 -or [Math]::Abs($ldy) -gt 4.0) {
      $hudWin.Left += $ldx * 0.22
      $hudWin.Top += $ldy * 0.22
    }
  }
})

$hudWin.Add_Closed({
  $state.Closing = $true
  $uiTimer.Stop()
  Stop-LocalAudio
  if ($script:hwndRef -ne [IntPtr]::Zero) {
    foreach ($hk in @(9001, 9002, 9003, 9004)) {
      try { [void][TarsHudWin32]::UnregisterHotKey($script:hwndRef, $hk) } catch { }
    }
  }
  try { $retWin.Close() } catch { }
  try { $ssePs.Dispose(); $sseRunspace.Dispose() } catch { }
  try { $ttsPs.Dispose(); $ttsRunspace.Dispose() } catch { }
  if ($PidFile -and (Test-Path $PidFile)) {
    try { Remove-Item -Path $PidFile -Force } catch { }
  }
  try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch { }
})

$retWin.Show()
$retWin.Visibility = [System.Windows.Visibility]::Collapsed
$uiTimer.Start()
[void]$hudWin.ShowDialog()
