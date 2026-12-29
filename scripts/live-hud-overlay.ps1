# SPDX-License-Identifier: MIT
# TARS-CONNECT Skydive-style 3-Window Dynamic Windows Desktop Overlay:
#   Window A ($orbWin)     : Fixed-size always-draggable Status Orb / Pill (never resizes on subtitles!)
#   Window B ($retWin)     : Full 3-monitor click-through AI Virtual Cursor + Shimmer Halo + Reticle + Ripple
#   Window C ($captionWin) : Detached 100% click-through Subtitle Bubble following Orb / Virtual Cursor / Mouse / Bottom
#   Window D ($inputWin)   : Lightweight quick-input popover anchored beside the Orb (shown only while typing)
#
# Zero external dependencies: built-in WPF + Win32 layered windows + SSE client + pipelined TTS.
# Hotkeys:
#   Alt+Shift+H     Toggle Orb visibility
#   Alt+Shift+L     Toggle click-through lock on Orb (WS_EX_TRANSPARENT) & sync config
#   Alt+Shift+X     Instant barge-in interrupt
#   Alt+Shift+Space Show Orb, unlock click-through, focus quick input popover
#   Esc x2          Human emergency stop during active agent turn / speech

param(
  [string]$Origin = 'http://127.0.0.1:3210',
  [double]$Opacity = 0.90,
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

if ($PidFile) {
  $pidDir = Split-Path -Parent $PidFile
  if ($pidDir -and -not (Test-Path $pidDir)) {
    New-Item -ItemType Directory -Path $pidDir -Force | Out-Null
  }
  Set-Content -Path $PidFile -Value "$PID" -Encoding ASCII -NoNewline
}

$port = 3210
if ($Origin -match ':(\d{1,5})$') { $port = [int]$matches[1] }

$createdNew = $false
$mutexName = "Local\TarsLiveHudOverlay_$port"
$mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
if (-not $createdNew) { exit 0 }

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Net.Http, System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class TarsHudWin32 {
    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_TRANSPARENT = 0x00000020;
    public const int WS_EX_TOOLWINDOW = 0x00000080;
    public const int WS_EX_NOACTIVATE = 0x08000000;
    public const int WS_EX_LAYERED = 0x00080000;
    public const int WM_HOTKEY = 0x0312;
    public const uint MOD_ALT = 0x0001;
    public const uint MOD_SHIFT = 0x0004;

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    public static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);

    public const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_SHOWWINDOW = 0x0040;

    public static void ExcludeFromCapture(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return;
        SetWindowDisplayAffinity(hWnd, WDA_EXCLUDEFROMCAPTURE);
    }

    public static void PinTopMost(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return;
        SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }

    public static void SpanVirtualScreen(IntPtr hWnd, int x, int y, int w, int h) {
        if (hWnd == IntPtr.Zero) return;
        SetWindowPos(hWnd, HWND_TOPMOST, x, y, w, h, SWP_NOACTIVATE);
    }

    public static void SetClickThrough(IntPtr hWnd, bool enabled) {
        if (hWnd == IntPtr.Zero) return;
        int ex = GetWindowLong(hWnd, GWL_EXSTYLE);
        ex |= WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
        if (enabled) ex |= WS_EX_TRANSPARENT;
        else ex &= ~WS_EX_TRANSPARENT;
        SetWindowLong(hWnd, GWL_EXSTYLE, ex);
    }
}
"@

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
  CursorMode = 'ai'
  FollowMode = 'orb'
  CaptionFontSize = 15
  CaptionVisible = $true
  Generation = 0
  SseConnected = $false
  Closing = $false
  InputOpen = $false
  Subtitles = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
  PendingReticle = $null
  ReticleHideAt = [DateTime]::MinValue
  CursorSeq = 0
  AgentStatus = 'idle'
  AgentStatusLabel = ''
  LastSubUtc = [DateTime]::UtcNow.AddSeconds(-30)
  StatusFlash = ''
  StatusFlashUntil = [DateTime]::MinValue
  SpeechQueue = [System.Collections.Queue]::Synchronized((New-Object System.Collections.Queue))
  ActivePlayer = $null
  Dirty = $true
  ConfigDirty = $true
  ReticleDirty = $false
})

# ==================== Window A: Compact 92x92 Minimal Geometric Diamond ====================
$orbXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="TARS ORB"
        Width="92"
        Height="92"
        WindowStyle="None"
        WindowStartupLocation="Manual"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize">
  <Grid x:Name="OrbDragBar" Background="Transparent" Cursor="SizeAll">
    <Grid x:Name="DiamondHitZone" Width="76" Height="76" HorizontalAlignment="Center" VerticalAlignment="Center" Background="Transparent">
      <Border x:Name="DiamondFrame"
              Width="52" Height="52"
              CornerRadius="5"
              HorizontalAlignment="Center"
              VerticalAlignment="Center"
              Background="#FA04060A"
              BorderBrush="#CC58c4dc"
              BorderThickness="1.8"
              RenderTransformOrigin="0.5,0.5">
        <Border.RenderTransform>
          <RotateTransform Angle="45"/>
        </Border.RenderTransform>
        <Border.Effect>
          <DropShadowEffect x:Name="DiamondGlow" BlurRadius="14" ShadowDepth="0" Color="#58c4dc" Opacity="0.38"/>
        </Border.Effect>
        <Border x:Name="DiamondInner"
                Width="38" Height="38"
                CornerRadius="3"
                BorderBrush="#6658c4dc"
                BorderThickness="0.9"
                Background="Transparent"/>
      </Border>
      <!-- Single simple geometric core shape (NO literal eye) -->
      <Canvas x:Name="GeoCanvas" Width="28" Height="28" HorizontalAlignment="Center" VerticalAlignment="Center" IsHitTestVisible="False" RenderTransformOrigin="0.5,0.5">
        <Canvas.RenderTransform>
          <TransformGroup>
            <RotateTransform x:Name="GeoRotate" Angle="0"/>
            <TranslateTransform x:Name="GeoTranslate" X="0" Y="0"/>
          </TransformGroup>
        </Canvas.RenderTransform>
        <Path x:Name="GeoCore"
              Data="M 14,6 L 22,14 L 14,22 L 6,14 Z"
              Stroke="#58c4dc"
              StrokeThickness="1.8"
              Fill="#58c4dc"
              RenderTransformOrigin="0.5,0.5">
          <Path.RenderTransform>
            <ScaleTransform x:Name="GeoScale" ScaleX="1" ScaleY="1"/>
          </Path.RenderTransform>
        </Path>
      </Canvas>
      <Rectangle x:Name="LedDot" Width="4" Height="4" Fill="#3fb950" HorizontalAlignment="Center" VerticalAlignment="Bottom" Margin="0,0,0,4" IsHitTestVisible="False" Visibility="Collapsed"/>
    </Grid>
  </Grid>
</Window>
"@

# ==================== Window A2: Dynamic Edge-Aware Hover Control Pill ====================
$menuXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="TARS ORB MENU"
        SizeToContent="WidthAndHeight"
        WindowStyle="None"
        WindowStartupLocation="Manual"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize"
        Visibility="Collapsed">
  <Border x:Name="OrbCard"
          Height="32"
          CornerRadius="4"
          BorderBrush="#6658c4dc"
          BorderThickness="1"
          Background="#EE04060A"
          Padding="7,3,7,3"
          Margin="4">
    <Border.Effect>
      <DropShadowEffect x:Name="OrbGlow" BlurRadius="10" ShadowDepth="0" Color="#000000" Opacity="0.55"/>
    </Border.Effect>
    <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
      <Border x:Name="ModePill" Padding="5,1,5,1" CornerRadius="2" BorderBrush="#5558c4dc" BorderThickness="1" Background="#1A58c4dc" Margin="0,0,5,0">
        <TextBlock x:Name="ModeText" Text="只读" FontFamily="Microsoft YaHei UI" FontSize="10" FontWeight="SemiBold" Foreground="#c8eef8"/>
      </Border>
      <TextBlock x:Name="OrbStatus" Text="" MaxWidth="80" FontFamily="Microsoft YaHei UI" FontSize="9.5" Foreground="#e3b341" Margin="0,0,5,0" VerticalAlignment="Center" TextTrimming="CharacterEllipsis"/>
      <Button x:Name="BtnStop" Content="停" ToolTip="打断 (Alt+Shift+X / Esc×2)" Visibility="Collapsed" FontFamily="Microsoft YaHei UI" FontSize="9.5" Padding="5,1,5,1" Margin="0,0,3,0" Background="#28f85149" Foreground="#ff9a95" BorderBrush="#77f85149" BorderThickness="1" Cursor="Hand"/>
      <Button x:Name="BtnInput" Content="说" ToolTip="输入对话 (Alt+Shift+Space)" FontFamily="Microsoft YaHei UI" FontSize="9.5" Padding="5,1,5,1" Margin="0,0,2,0" Background="#1A58c4dc" Foreground="#c8f2fc" BorderBrush="#5558c4dc" BorderThickness="1" Cursor="Hand"/>
      <Button x:Name="BtnLock" Content="锁" ToolTip="切换穿透锁 (Alt+Shift+L)" FontFamily="Microsoft YaHei UI" FontSize="9.5" Padding="5,1,5,1" Margin="0,0,2,0" Background="#18ffffff" Foreground="#d4e8f4" BorderBrush="#40ffffff" BorderThickness="1" Cursor="Hand"/>
      <Button x:Name="BtnClose" Content="×" ToolTip="关闭浮窗" FontFamily="Consolas" FontSize="11.5" Padding="4,0,4,1" Background="Transparent" Foreground="#a8c2d2" BorderBrush="Transparent" BorderThickness="0" Cursor="Hand"/>
    </StackPanel>
  </Border>
</Window>
"@

# ==================== Window C: High-Contrast Pure-Black Click-Through Subtitle Bubble ====================
$captionXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="TARS CAPTION"
        Width="460"
        Height="72"
        MinWidth="420"
        MaxWidth="560"
        MinHeight="46"
        MaxHeight="360"
        SizeToContent="Manual"
        WindowStyle="None"
        WindowStartupLocation="Manual"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize"
        IsHitTestVisible="False">
  <Border x:Name="CapBorder"
          Width="452"
          CornerRadius="4"
          BorderBrush="#9958c4dc"
          BorderThickness="1.2"
          Background="#F704060A"
          Padding="12,9,12,9"
          Margin="4"
          VerticalAlignment="Top"
          IsHitTestVisible="False">
    <Border.Effect>
      <DropShadowEffect BlurRadius="12" ShadowDepth="0" Color="#000000" Opacity="0.72"/>
    </Border.Effect>
    <StackPanel IsHitTestVisible="False">
      <StackPanel x:Name="SubBox" IsHitTestVisible="False"/>
      <TextBlock x:Name="CapStatus" Visibility="Collapsed" FontFamily="Microsoft YaHei UI" FontSize="11.5" Foreground="#e3b341" Margin="0,5,0,0" TextWrapping="Wrap" IsHitTestVisible="False"/>
    </StackPanel>
  </Border>
</Window>
"@

# ==================== Window D: Quick-Input Popover (anchored beside Orb) ====================
$inputXaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="TARS INPUT"
        Width="380"
        Height="52"
        WindowStyle="None"
        WindowStartupLocation="Manual"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize"
        Visibility="Collapsed">
  <Border CornerRadius="3"
          BorderBrush="#6658c4dc"
          BorderThickness="1"
          Background="#F20B1118"
          Padding="6,5,6,5"
          Margin="2">
    <Grid>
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
               Padding="6,3,6,3"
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
  </Border>
</Window>
"@

# ==================== Window B: Full 3-Monitor Click-Through AI Virtual Cursor & Reticle ====================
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

$orbWin = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$orbXaml)))
$menuWin = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$menuXaml)))
$orbCard = $menuWin.FindName('OrbCard')
$orbGlow = $menuWin.FindName('OrbGlow')
$orbDragBar = $orbWin.FindName('OrbDragBar')
$diamondHitZone = $orbWin.FindName('DiamondHitZone')
$diamondFrame = $orbWin.FindName('DiamondFrame')
$diamondInner = $orbWin.FindName('DiamondInner')
$diamondGlow = $orbWin.FindName('DiamondGlow')
$geoCore = $orbWin.FindName('GeoCore')
$geoRotate = $orbWin.FindName('GeoRotate')
$geoTranslate = $orbWin.FindName('GeoTranslate')
$geoScale = $orbWin.FindName('GeoScale')
$script:geoLookX = 0.0
$script:geoLookY = 0.0
$ledDot = $orbWin.FindName('LedDot')

# Pure single-shape geometric cores (default: clean diamond + diamond; zero decorative lines)
$geoMap = @{
  offline   = [System.Windows.Media.Geometry]::Parse('M 8,14 L 20,14')
  passive   = [System.Windows.Media.Geometry]::Parse('M 14,9 A 5,5 0 1 1 13.99,9 Z')
  companion = [System.Windows.Media.Geometry]::Parse('M 14,6 L 22,14 L 14,22 L 6,14 Z')
  control   = [System.Windows.Media.Geometry]::Parse('M 14,4 L 24,14 L 14,24 L 4,14 Z')
  observing = [System.Windows.Media.Geometry]::Parse('M 14,4.5 L 23.5,14 L 14,23.5 L 4.5,14 Z')
  thinking  = [System.Windows.Media.Geometry]::Parse('M 14,5 L 22,9.5 L 22,18.5 L 14,23 L 6,18.5 L 6,9.5 Z')
  acting    = [System.Windows.Media.Geometry]::Parse('M 14,4.5 L 23.5,14 L 14,23.5 L 4.5,14 Z')
  retrying  = [System.Windows.Media.Geometry]::Parse('M 14,5.5 L 23,20.5 L 5,20.5 Z')
  speaking  = [System.Windows.Media.Geometry]::Parse('M 14,5 L 23,14 L 14,23 L 5,14 Z')
}
$script:lastGeoKey = ''
$script:lastGlowHex = ''
$script:cachedGlowBrush = $null
$script:cachedGlowColor = $null
$script:hoverUntilUtc = [DateTime]::MinValue
$script:menuHwndRef = [IntPtr]::Zero
$orbWin.Add_MouseEnter({ $script:hoverUntilUtc = [DateTime]::UtcNow.AddMilliseconds(450) })
$orbWin.Add_MouseMove({ $script:hoverUntilUtc = [DateTime]::UtcNow.AddMilliseconds(450) })
$menuWin.Add_MouseEnter({ $script:hoverUntilUtc = [DateTime]::UtcNow.AddMilliseconds(450) })
$menuWin.Add_MouseMove({ $script:hoverUntilUtc = [DateTime]::UtcNow.AddMilliseconds(450) })
$modeText = $menuWin.FindName('ModeText')
$orbStatus = $menuWin.FindName('OrbStatus')
$btnStop = $menuWin.FindName('BtnStop')
$btnInput = $menuWin.FindName('BtnInput')
$btnLock = $menuWin.FindName('BtnLock')
$btnClose = $menuWin.FindName('BtnClose')

function Position-MenuPopover {
  try {
    $menuWin.UpdateLayout()
    $mw = if ($menuWin.ActualWidth -gt 40) { $menuWin.ActualWidth } else { 220.0 }
    $mh = if ($menuWin.ActualHeight -gt 20) { $menuWin.ActualHeight } else { 40.0 }
    $emX = $orbWin.Left + ($orbWin.Width / 2.0)
    $emY = $orbWin.Top + ($orbWin.Height / 2.0)
    $ptWin = New-Object System.Drawing.Point([int][Math]::Round($emX), [int][Math]::Round($emY))
    $scr = [System.Windows.Forms.Screen]::FromPoint($ptWin)
    if ($scr) {
      $waL = [double]$scr.WorkingArea.Left; $waT = [double]$scr.WorkingArea.Top
      $waR = [double]$scr.WorkingArea.Right; $waB = [double]$scr.WorkingArea.Bottom
    } else {
      $waL = [System.Windows.SystemParameters]::VirtualScreenLeft
      $waT = [System.Windows.SystemParameters]::VirtualScreenTop
      $waR = $waL + [System.Windows.SystemParameters]::VirtualScreenWidth
      $waB = $waT + [System.Windows.SystemParameters]::VirtualScreenHeight
    }
    $gap = 6.0
    if (($orbWin.Left + $orbWin.Width + $gap + $mw) -le ($waR - 4.0)) {
      $ml = $orbWin.Left + $orbWin.Width + $gap
      $mt = $emY - ($mh / 2.0)
    } elseif (($orbWin.Left - $gap - $mw) -ge ($waL + 4.0)) {
      $ml = $orbWin.Left - $gap - $mw
      $mt = $emY - ($mh / 2.0)
    } elseif (($orbWin.Top + $orbWin.Height + $gap + $mh) -le ($waB - 4.0)) {
      $ml = $emX - ($mw / 2.0)
      $mt = $orbWin.Top + $orbWin.Height + $gap
    } else {
      $ml = $emX - ($mw / 2.0)
      $mt = $orbWin.Top - $gap - $mh
    }
    $menuWin.Left = [Math]::Max($waL + 4.0, [Math]::Min($waR - $mw - 4.0, $ml))
    $menuWin.Top = [Math]::Max($waT + 4.0, [Math]::Min($waB - $mh - 4.0, $mt))
  } catch { }
}

$captionWin = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$captionXaml)))
$capBorder = $captionWin.FindName('CapBorder')
$subBox = $captionWin.FindName('SubBox')
$capStatus = $captionWin.FindName('CapStatus')

function Get-CaptionWidth([double]$MaxWorkWidth = 0) {
  $fs = [Math]::Max(11.0, [Math]::Min(24.0, [double]$state.CaptionFontSize))
  $baseW = if ($fs -ge 20.0) { 540.0 } elseif ($fs -ge 17.0) { 500.0 } else { 460.0 }
  if ($MaxWorkWidth -gt 0.0) {
    return [Math]::Max(200.0, [Math]::Min($baseW, $MaxWorkWidth - 16.0))
  }
  return $baseW
}

function Resize-CaptionBubble {
  if (-not $capBorder) { return }
  $waPick = Get-ScreenWorkingAreaForPoint ($orbWin.Left + ($orbWin.Width / 2.0)) ($orbWin.Top + ($orbWin.Height / 2.0))
  $cw = Get-CaptionWidth ([double]$waPick.Wa.Width)
  $capBorder.Width = $cw - 8.0
  $capBorder.Measure((New-Object System.Windows.Size(($cw - 8.0), 350)))
  $dh = [double]$capBorder.DesiredSize.Height
  $wantH = [Math]::Min(360.0, [Math]::Max(46.0, [Math]::Ceiling($dh) + 8.0))
  $captionWin.Width = $cw
  if ([Math]::Abs($captionWin.Height - $wantH) -gt 1.0) { $captionWin.Height = $wantH }
}

$inputWin = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$inputXaml)))
$inputBox = $inputWin.FindName('InputBox')
$btnSend = $inputWin.FindName('BtnSend')

$retWin = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$reticleXaml)))
$retCanvas = $retWin.FindName('ReticleCanvas')
$cursorCanvas = $retWin.FindName('CursorCanvas')
$retWin.Left = [System.Windows.SystemParameters]::VirtualScreenLeft
$retWin.Top = [System.Windows.SystemParameters]::VirtualScreenTop
$retWin.Width = [System.Windows.SystemParameters]::VirtualScreenWidth
$retWin.Height = [System.Windows.SystemParameters]::VirtualScreenHeight

# Persistent AI virtual cursor elements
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
$cursorGlow = New-Object System.Windows.Media.Effects.DropShadowEffect
$cursorGlow.BlurRadius = 8
$cursorGlow.ShadowDepth = 0
$cursorGlow.Color = [System.Windows.Media.ColorConverter]::ConvertFromString('#58c4dc')
$cursorGlow.Opacity = 0.45
$cursorArrow.Effect = $cursorGlow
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

# Initial placement: restore saved Orb position (clamped to current VirtualScreen) or default bottom-right
$work = [System.Windows.SystemParameters]::WorkArea
# Center the diamond emblem (center offset x=46 inside 310px window) at the top-center of the active screen
$defaultOrbLeft = $work.Left + ($work.Width / 2.0) - 46.0
$defaultOrbTop = $work.Top + 14.0
$posRepoRoot = Split-Path -Parent $PSScriptRoot
$posFile = Join-Path $posRepoRoot 'user-data\live-hud-pos.json'
$script:posResetSeq = 0L
$script:lastPosCheckUtc = [DateTime]::MinValue
$script:aiCaptionAnchor = ''
$script:dodgeSlot = 0
$script:userDraggedOrb = $false
$script:lastFollowScreen = ''

function Center-OrbOnPoint([double]$screenX, [double]$screenY) {
  try {
    $ptWin = New-Object System.Drawing.Point([int][Math]::Round($screenX), [int][Math]::Round($screenY))
    $scr = [System.Windows.Forms.Screen]::FromPoint($ptWin)
    if ($null -eq $scr) { return }
    if ($script:lastFollowScreen -eq $scr.DeviceName) { return }
    $script:lastFollowScreen = $scr.DeviceName
    $wa = $scr.WorkingArea
    $clamped = Clamp-OrbPosition ($wa.Left + ($wa.Width / 2.0) - 46.0) ($wa.Top + 14.0)
    $orbWin.Left = $clamped.left
    $orbWin.Top = $clamped.top
    if ($state.InputOpen) { Position-InputPopover }
  } catch { }
}

function Clamp-OrbPosition([double]$x, [double]$y) {
  $vsL = [System.Windows.SystemParameters]::VirtualScreenLeft
  $vsT = [System.Windows.SystemParameters]::VirtualScreenTop
  $vsW = [System.Windows.SystemParameters]::VirtualScreenWidth
  $vsH = [System.Windows.SystemParameters]::VirtualScreenHeight
  $minX = $vsL
  $maxX = $vsL + $vsW - [Math]::Max(80.0, $orbWin.Width)
  $minY = $vsT
  $maxY = $vsT + $vsH - [Math]::Max(40.0, $orbWin.Height)
  $cx = [Math]::Max($minX, [Math]::Min($maxX, $x))
  $cy = [Math]::Max($minY, [Math]::Min($maxY, $y))
  return @{ left = $cx; top = $cy }
}

function Save-OrbPosition {
  try {
    $dir = Split-Path -Parent $posFile
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $payload = @{
      left = [Math]::Round($orbWin.Left)
      top = [Math]::Round($orbWin.Top)
      savedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($posFile, $payload, [System.Text.UTF8Encoding]::new($false))
  } catch { }
}

$orbWin.Left = $defaultOrbLeft
$orbWin.Top = $defaultOrbTop
if (Test-Path $posFile) {
  try {
    $savedPos = Get-Content -Path $posFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($savedPos.reset -eq $true) {
      if ($savedPos.seq) { $script:posResetSeq = [long]$savedPos.seq }
      Remove-Item -Path $posFile -Force -ErrorAction SilentlyContinue
    } elseif ($null -ne $savedPos.left -and $null -ne $savedPos.top) {
      $clamped = Clamp-OrbPosition ([double]$savedPos.left) ([double]$savedPos.top)
      $orbWin.Left = $clamped.left
      $orbWin.Top = $clamped.top
      $script:userDraggedOrb = $true
    }
  } catch { }
}
$defaultCapLeft = $work.Left + ($work.Width - 360.0) / 2.0
$defaultCapTop = $work.Bottom - 150.0
$captionWin.Left = $defaultCapLeft
$captionWin.Top = $defaultCapTop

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
$orbHwndRef = [IntPtr]::Zero
$capHwndRef = [IntPtr]::Zero
$lastTopMostPinUtc = [DateTime]::MinValue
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

$modeShortLabels = @{
  companion = '只读'
  control = '操控'
  passive = '旁观'
}

$sendHudActionScript = {
  param($shared, $method, $path, $payloadObj, $pluginId, $family, $action)
  try {
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(120)
    if ($method -eq 'POST' -and $pluginId -and $action) {
      $tokBody = (@{ pluginId = $pluginId; family = $family; action = $action } | ConvertTo-Json -Compress)
      $tokContent = New-Object System.Net.Http.StringContent($tokBody, [System.Text.Encoding]::UTF8, 'application/json')
      $tokResp = $client.PostAsync("$($shared.Origin)/api/tokens", $tokContent).GetAwaiter().GetResult()
      $tokJson = $tokResp.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
      if ($tokJson.token) { $client.DefaultRequestHeaders.Add('X-Tars-Token', [string]$tokJson.token) }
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
    if ($p) { $p.Stop(); $state.ActivePlayer = $null }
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

function Set-Flash([string]$msg) {
  $state.StatusFlash = $msg
  $state.StatusFlashUntil = [DateTime]::UtcNow.AddSeconds(2.6)
  $state.ConfigDirty = $true
}

$script:userHidden = $false

function Get-WpfDpiScale {
  try {
    $ps = [System.Windows.PresentationSource]::FromVisual($orbWin)
    if ($null -ne $ps -and $null -ne $ps.CompositionTarget) {
      $m = $ps.CompositionTarget.TransformToDevice
      $sx = if ($m.M11 -gt 0.25) { [double]$m.M11 } else { 1.0 }
      $sy = if ($m.M22 -gt 0.25) { [double]$m.M22 } else { 1.0 }
      return @{ X = $sx; Y = $sy }
    }
  } catch { }
  return @{ X = 1.0; Y = 1.0 }
}

function Get-ScreenWorkingAreaForPoint([double]$dipX, [double]$dipY) {
  $dpi = Get-WpfDpiScale
  try {
    $px = [int][Math]::Round($dipX * $dpi.X)
    $py = [int][Math]::Round($dipY * $dpi.Y)
    $scr = [System.Windows.Forms.Screen]::FromPoint((New-Object System.Drawing.Point($px, $py)))
    if ($scr) {
      $w = $scr.WorkingArea
      return @{
        Name = [string]$scr.DeviceName
        Wa = [pscustomobject]@{
          Left   = [double]$w.Left / $dpi.X
          Top    = [double]$w.Top / $dpi.Y
          Right  = [double]$w.Right / $dpi.X
          Bottom = [double]$w.Bottom / $dpi.Y
          Width  = [double]$w.Width / $dpi.X
          Height = [double]$w.Height / $dpi.Y
        }
      }
    }
  } catch { }
  return @{ Name = 'default'; Wa = $work }
}

function Resolve-HudCaptionPlacement {
  param(
    [string]$FollowMode,
    [string]$AiAnchor,
    [bool]$VcActive,
    [double]$OrbLeft,
    [double]$OrbTop,
    [double]$OrbWidth,
    [double]$OrbHeight,
    [double]$AiX,
    [double]$AiY,
    [bool]$HasMouse,
    [double]$MouseX,
    [double]$MouseY,
    [double]$CapWidth,
    [double]$CapHeight,
    $SmoothL,
    $SmoothT,
    [string]$LastScreenName,
    [scriptblock]$PickWorkingArea
  )
  $orbCx = $OrbLeft + ($OrbWidth / 2.0)
  $orbCy = $OrbTop + ($OrbHeight / 2.0)

  # R5: Select the target monitor STRICTLY from the object being followed.
  $hasAnchor = ($AiAnchor -in @('top-left', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right'))
  $refX = $orbCx; $refY = $orbCy
  if ($hasAnchor) {
    if ($VcActive) { $refX = $AiX; $refY = $AiY }
  } elseif ($FollowMode -eq 'orb') {
    $refX = $orbCx; $refY = $orbCy
  } elseif ($FollowMode -eq 'virtual-cursor' -and $VcActive) {
    $refX = $AiX; $refY = $AiY
  } elseif (($FollowMode -eq 'mouse' -or $FollowMode -eq 'virtual-cursor') -and $HasMouse) {
    $refX = $MouseX; $refY = $MouseY
  } elseif ($VcActive) {
    $refX = $AiX; $refY = $AiY
  }

  $picked = & $PickWorkingArea $refX $refY
  $wa = $picked.Wa
  $scrName = [string]$picked.Name
  $waL = [double]$wa.Left; $waT = [double]$wa.Top; $waR = [double]$wa.Right; $waB = [double]$wa.Bottom
  $waW = [double]$wa.Width; $waH = [double]$wa.Height
  $effCapW = if ($waW -gt 32.0) { [Math]::Min($CapWidth, [Math]::Max(200.0, $waW - 16.0)) } else { $CapWidth }

  $curL = if ($null -ne $SmoothL -and $LastScreenName -eq $scrName) { [double]$SmoothL } else { $null }
  $curT = if ($null -ne $SmoothT -and $LastScreenName -eq $scrName) { [double]$SmoothT } else { $null }

  if ($hasAnchor) {
    switch ($AiAnchor) {
      'top-left'      { $wantL = $waL + 24.0; $wantT = $waT + 24.0 }
      'top-right'     { $wantL = $waR - $effCapW - 24.0; $wantT = $waT + 24.0 }
      'bottom-left'   { $wantL = $waL + 24.0; $wantT = $waB - $CapHeight - 26.0 }
      'bottom-right'  { $wantL = $waR - $effCapW - 24.0; $wantT = $waB - $CapHeight - 26.0 }
      default         { $wantL = $waL + ($waW - $effCapW) / 2.0; $wantT = $waB - $CapHeight - 26.0 }
    }
  } elseif ($FollowMode -eq 'bottom') {
    $seedL = if ($null -ne $curL) { $curL } else { $waL + ($waW - $effCapW) / 2.0 }
    $seedT = if ($null -ne $curT) { $curT } else { $waB - $CapHeight - 28.0 }
    $wantL = [Math]::Max($waL + 16.0, [Math]::Min($waR - $effCapW - 16.0, $seedL))
    $wantT = [Math]::Max($waT + 16.0, [Math]::Min($waB - $CapHeight - 16.0, $seedT))
    $pad = 36.0
    $hitsCur = ($HasMouse -and $MouseX -ge ($wantL - $pad) -and $MouseX -le ($wantL + $effCapW + $pad) -and $MouseY -ge ($wantT - $pad) -and $MouseY -le ($wantT + $CapHeight + $pad))
    $hitsAi  = ($VcActive -and $AiX -ge ($wantL - $pad) -and $AiX -le ($wantL + $effCapW + $pad) -and $AiY -ge ($wantT - $pad) -and $AiY -le ($wantT + $CapHeight + $pad))
    $hitsOrb = ($orbCx -ge ($wantL - 28.0) -and $orbCx -le ($wantL + $effCapW + 28.0) -and $orbCy -ge ($wantT - 28.0) -and $orbCy -le ($wantT + $CapHeight + 28.0))
    if ($hitsCur -or $hitsAi -or $hitsOrb) {
      $spanX = [Math]::Max(1.0, ($waW - $effCapW - 32.0))
      $spanY = [Math]::Max(1.0, ($waH - $CapHeight - 32.0))
      $bestScore = -1.0e9
      $bestL = $wantL; $bestT = $wantT
      for ($gx = 0; $gx -le 4; $gx++) {
        for ($gy = 0; $gy -le 3; $gy++) {
          $cl = $waL + 16.0 + ($spanX * $gx / 4.0)
          $ct = $waT + 16.0 + ($spanY * $gy / 3.0)
          $ccx = $cl + ($effCapW / 2.0); $ccy = $ct + ($CapHeight / 2.0)
          $dCur = if ($HasMouse) { [Math]::Sqrt([Math]::Pow($MouseX - $ccx, 2) + [Math]::Pow($MouseY - $ccy, 2)) } else { 800.0 }
          $dAi  = if ($VcActive) { [Math]::Sqrt([Math]::Pow($AiX - $ccx, 2) + [Math]::Pow($AiY - $ccy, 2)) } else { 800.0 }
          $dOrb = [Math]::Sqrt([Math]::Pow($orbCx - $ccx, 2) + [Math]::Pow($orbCy - $ccy, 2))
          $dMove = [Math]::Sqrt([Math]::Pow($cl - $wantL, 2) + [Math]::Pow($ct - $wantT, 2))
          $edgeBias = if ($gy -eq 3 -or $gy -eq 0 -or $gx -eq 0 -or $gx -eq 4) { 120.0 } else { 0.0 }
          $score = [Math]::Min([Math]::Min($dCur, $dAi), $dOrb) * 1.4 + $edgeBias - ($dMove * 0.28)
          if ($score -gt $bestScore) { $bestScore = $score; $bestL = $cl; $bestT = $ct }
        }
      }
      $wantL = $bestL; $wantT = $bestT
    }
  } elseif ($FollowMode -eq 'virtual-cursor' -and $VcActive) {
    $wantL = $AiX + 26.0; $wantT = $AiY + 24.0
    if (($wantL + $effCapW) -gt ($waR - 8.0)) { $wantL = $AiX - $effCapW - 20.0 }
    if (($wantT + $CapHeight) -gt ($waB - 8.0)) { $wantT = $AiY - $CapHeight - 18.0 }
  } elseif (($FollowMode -eq 'mouse' -or $FollowMode -eq 'virtual-cursor') -and $HasMouse) {
    $wantL = $MouseX + 24.0; $wantT = $MouseY + 26.0
    if (($wantL + $effCapW) -gt ($waR - 8.0)) { $wantL = $MouseX - $effCapW - 20.0 }
    if (($wantT + $CapHeight) -gt ($waB - 8.0)) { $wantT = $MouseY - $CapHeight - 18.0 }
  } else {
    # 'orb': center cleanly below/above the compact 92x92 diamond, strictly inside the orb's monitor
    $wantL = $OrbLeft + ($OrbWidth - $effCapW) / 2.0
    $wantT = $OrbTop + $OrbHeight + 6.0
    if (($wantT + $CapHeight) -gt ($waB - 8.0)) { $wantT = $OrbTop - $CapHeight - 6.0 }
  }

  $maxL = [Math]::Max($waL + 8.0, $waR - $effCapW - 8.0)
  $maxT = [Math]::Max($waT + 8.0, $waB - $CapHeight - 8.0)
  $wantL = [Math]::Max($waL + 8.0, [Math]::Min($maxL, $wantL))
  $wantT = [Math]::Max($waT + 8.0, [Math]::Min($maxT, $wantT))

  $useSmooth = ($FollowMode -eq 'virtual-cursor' -or $FollowMode -eq 'mouse' -or $FollowMode -eq 'bottom' -or $hasAnchor)
  if ($useSmooth -and $null -ne $curL -and [Math]::Abs($wantL - $curL) -le 650 -and [Math]::Abs($wantT - $curT) -le 450) {
    $outL = $curL + ($wantL - $curL) * 0.24
    $outT = $curT + ($wantT - $curT) * 0.24
  } else {
    $outL = $wantL
    $outT = $wantT
  }
  # R5: Clamp again AFTER smoothing so captions never drift outside the active monitor's working area.
  $outL = [Math]::Max($waL + 8.0, [Math]::Min($maxL, $outL))
  $outT = [Math]::Max($waT + 8.0, [Math]::Min($maxT, $outT))
  return @{ Left = [Math]::Round($outL, 1); Top = [Math]::Round($outT, 1); Width = [Math]::Round($effCapW, 1); SmoothL = $outL; SmoothT = $outT; ScreenName = $scrName }
}

function Position-InputPopover {
  $orbPick = Get-ScreenWorkingAreaForPoint ($orbWin.Left + ($orbWin.Width / 2.0)) ($orbWin.Top + ($orbWin.Height / 2.0))
  $wa = $orbPick.Wa
  $iw = [double]$inputWin.Width
  $ih = [double]$inputWin.Height
  $wantL = $orbWin.Left + ($orbWin.Width - $iw) / 2.0
  $wantT = $orbWin.Top - $ih - 6
  if ($wantT -lt ($wa.Top + 8)) { $wantT = $orbWin.Top + $orbWin.Height + 6 }
  # R6: Prevent input popover from overlapping visible caption bubble.
  if ($captionWin.Visibility -eq [System.Windows.Visibility]::Visible) {
    $cL = [double]$captionWin.Left; $cT = [double]$captionWin.Top
    $cW = if ($captionWin.ActualWidth -gt 20) { [double]$captionWin.ActualWidth } else { [double]$captionWin.Width }
    $cH = if ($captionWin.ActualHeight -gt 20) { [double]$captionWin.ActualHeight } else { 88.0 }
    $overlaps = ($wantL -lt ($cL + $cW) -and ($wantL + $iw) -gt $cL -and $wantT -lt ($cT + $cH) -and ($wantT + $ih) -gt $cT)
    if ($overlaps) {
      $belowT = $cT + $cH + 6.0
      $aboveT = $cT - $ih - 6.0
      if (($belowT + $ih) -le ($wa.Bottom - 8.0)) { $wantT = $belowT }
      elseif ($aboveT -ge ($wa.Top + 8.0)) { $wantT = $aboveT }
    }
  }
  $maxL = [Math]::Max($wa.Left + 8.0, $wa.Right - $iw - 8.0)
  $maxT = [Math]::Max($wa.Top + 8.0, $wa.Bottom - $ih - 8.0)
  $inputWin.Left = [Math]::Max($wa.Left + 8.0, [Math]::Min($maxL, $wantL))
  $inputWin.Top = [Math]::Max($wa.Top + 8.0, [Math]::Min($maxT, $wantT))
}

function Set-InputOpen([bool]$open) {
  $state.InputOpen = $open
  if ($open) {
    if ($state.ClickThrough) { Toggle-ClickThrough $true }
    Position-InputPopover
    $inputWin.Visibility = [System.Windows.Visibility]::Visible
    $inputWin.Activate() | Out-Null
    $inputBox.Focus() | Out-Null
  } else {
    $inputWin.Visibility = [System.Windows.Visibility]::Collapsed
  }
}

function Toggle-ClickThrough([bool]$syncServer) {
  $next = -not [bool]$state.ClickThrough
  $state.ClickThrough = $next
  if ($script:orbHwndRef -ne [IntPtr]::Zero) {
    [TarsHudWin32]::SetClickThrough($script:orbHwndRef, $next)
  }
  if ($next) { Set-InputOpen $false }
  $state.ConfigDirty = $true
  Set-Flash ($(if ($next) { '穿透' } else { '可拖' }))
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
  $state.ReticleHideAt = [DateTime]::MinValue
  $script:vcActiveUntil = [DateTime]::MinValue
  $state.ReticleDirty = $true
  Set-Flash $flashMsg
  Invoke-BgAction 'POST' '/api/see/hud/interrupt' @{ reason = $reason } 'see' 'see' 'hud-interrupt'
}

function Submit-Utterance {
  $txt = $inputBox.Text.Trim()
  if (-not $txt) { return }
  $inputBox.Text = ''
  Set-InputOpen $false
  $state.LastSubUtc = [DateTime]::UtcNow
  Set-Flash '已发送'
  Invoke-BgAction 'POST' '/api/see/hud/utterance' @{ text = $txt; forwardToBrain = $true } 'see' 'see' 'hud-utterance'
}

# Wire Orb drag & button events (Orb NEVER resizes, always draggable!)
$orbDragBar.Add_MouseLeftButtonDown({
  if (-not $state.ClickThrough) {
    $prevL = $orbWin.Left; $prevT = $orbWin.Top
    try { $orbWin.DragMove() } catch { }
    if ([Math]::Abs($orbWin.Left - $prevL) -gt 2.0 -or [Math]::Abs($orbWin.Top - $prevT) -gt 2.0) {
      $script:userDraggedOrb = $true
      Save-OrbPosition
    }
    if ($state.InputOpen) { Position-InputPopover }
  }
})
$btnStop.Add_Click({ Trigger-Interrupt 'overlay_stop_btn' '已打断' })
$btnInput.Add_Click({ Set-InputOpen (-not [bool]$state.InputOpen) })
$btnLock.Add_Click({ Toggle-ClickThrough $true })
$btnClose.Add_Click({
  Save-OrbPosition
  $state.Closing = $true
  Stop-LocalAudio
  if ($PidFile -and (Test-Path $PidFile)) {
    try { Remove-Item -Path $PidFile -Force } catch { }
  }
  $orbWin.Close()
})
$btnSend.Add_Click({ Submit-Utterance })
$inputBox.Add_KeyDown({
  param($sender, $e)
  if ($e.Key -eq [System.Windows.Input.Key]::Return) {
    Submit-Utterance
    $e.Handled = $true
  } elseif ($e.Key -eq [System.Windows.Input.Key]::Escape) {
    Set-InputOpen $false
    $e.Handled = $true
  }
})

# ==================== Background SSE Listener Runspace ====================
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
        if ($line.StartsWith('event:')) { $evName = $line.Substring(6).Trim(); continue }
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
                  if ($payload.config.cursorMode) { $shared.CursorMode = [string]$payload.config.cursorMode }
                  if ($payload.config.followMode) { $shared.FollowMode = [string]$payload.config.followMode }
                  if ($null -ne $payload.config.captionFontSize) { $shared.CaptionFontSize = [Math]::Max(11, [Math]::Min(24, [int]$payload.config.captionFontSize)) }
                  if ($null -ne $payload.config.captionVisible) { $shared.CaptionVisible = [bool]$payload.config.captionVisible }
                }
                if ($null -ne $payload.generation) { $shared.Generation = [int]$payload.generation }
                $shared.Subtitles.Clear()
                if ($payload.subtitles) {
                  foreach ($it in $payload.subtitles) {
                    [void]$shared.Subtitles.Add(@{ role = [string]$it.role; speaker = [string]$it.speaker; text = [string]$it.text })
                  }
                }
                $shared.Dirty = $true
                $shared.ConfigDirty = $true
              }
              'subtitle' {
                if ($payload.item) {
                  [void]$shared.Subtitles.Add(@{ role = [string]$payload.item.role; speaker = [string]$payload.item.speaker; text = [string]$payload.item.text })
                  while ($shared.Subtitles.Count -gt 40) { $shared.Subtitles.RemoveAt(0) }
                  $shared.LastSubUtc = [DateTime]::UtcNow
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
                  if ($payload.config.cursorMode) { $shared.CursorMode = [string]$payload.config.cursorMode }
                  if ($payload.config.followMode) { $shared.FollowMode = [string]$payload.config.followMode }
                  if ($null -ne $payload.config.captionFontSize) { $shared.CaptionFontSize = [Math]::Max(11, [Math]::Min(24, [int]$payload.config.captionFontSize)) }
                  if ($null -ne $payload.config.captionVisible) { $shared.CaptionVisible = [bool]$payload.config.captionVisible }
                  $shared.Dirty = $true
                  $shared.ConfigDirty = $true
                }
              }
              'status' {
                $shared.AgentStatus = if ($payload.status) { [string]$payload.status } else { 'idle' }
                $shared.AgentStatusLabel = if ($payload.label) { [string]$payload.label } else { '' }
                if ($shared.AgentStatus -ne 'idle') { $shared.LastSubUtc = [DateTime]::UtcNow }
                $shared.ConfigDirty = $true
              }
              'reticle' {
                $shared.PendingReticle = $payload.reticle
                $shared.ReticleHideAt = [DateTime]::UtcNow.AddMilliseconds(2200)
                $shared.CursorSeq = [int]$shared.CursorSeq + 1
                $shared.LastSubUtc = [DateTime]::UtcNow
                $shared.ReticleDirty = $true
              }
              'interrupt' {
                if ($null -ne $payload.generation) { $shared.Generation = [int]$payload.generation }
                else { $shared.Generation = [int]$shared.Generation + 1 }
                $shared.AgentStatus = 'idle'
                $shared.AgentStatusLabel = ''
                $shared.SpeechQueue.Clear()
                $p = $shared.ActivePlayer
                if ($p) { try { $p.Stop() } catch { }; $shared.ActivePlayer = $null }
                $shared.PendingReticle = $null
                $shared.ReticleHideAt = [DateTime]::MinValue
                $shared.ReticleDirty = $true
                $shared.StatusFlash = '已打断'
                $shared.StatusFlashUntil = [DateTime]::UtcNow.AddSeconds(2)
                $shared.ConfigDirty = $true
              }
              'speech' {
                if ($shared.AutoSpeakReplies -and $shared.OverlayAudioEnabled -and $payload.chunks) {
                  $gen = [int]$payload.generation
                  foreach ($ch in $payload.chunks) {
                    $shared.SpeechQueue.Enqueue(@{ generation = $gen; text = [string]$ch.text })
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

# ==================== Background Pipelined TTS Worker Runspace ====================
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
    return $client.GetByteArrayAsync("$origin/api/tts/audio?id=$([Uri]::EscapeDataString([string]$resJson.id))").GetAwaiter().GetResult()
  }

  while (-not $shared.Closing) {
    if ($shared.SpeechQueue.Count -eq 0) { Start-Sleep -Milliseconds 60; continue }
    $item = $shared.SpeechQueue.Dequeue()
    if (-not $item) { continue }
    $gen = [int]$item.generation
    $txt = [string]$item.text
    if (-not $txt -or $gen -ne [int]$shared.Generation) { continue }
    if (-not $shared.AutoSpeakReplies -or -not $shared.OverlayAudioEnabled) { continue }
    try {
      $wavBytes = Fetch-TtsWav $txt ([string]$shared.TtsVoice) ([string]$shared.Origin)
      if (-not $wavBytes -or $gen -ne [int]$shared.Generation -or $shared.Closing) { continue }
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

# ==================== Win32 Styles & Global Hotkeys ====================
$orbWin.Add_SourceInitialized({
  $script:orbHwndRef = (New-Object System.Windows.Interop.WindowInteropHelper($orbWin)).Handle
  [TarsHudWin32]::SetClickThrough($script:orbHwndRef, [bool]$state.ClickThrough)
  [TarsHudWin32]::ExcludeFromCapture($script:orbHwndRef)
  $src = [System.Windows.Interop.HwndSource]::FromHwnd($script:orbHwndRef)
  $src.AddHook({
    param($hwnd, $msg, $wParam, $lParam, [ref]$handled)
    if ($msg -eq [TarsHudWin32]::WM_HOTKEY) {
      switch ($wParam.ToInt32()) {
        9001 {
          $script:userHidden = -not [bool]$script:userHidden
          if ($script:userHidden) {
            $orbWin.Visibility = [System.Windows.Visibility]::Collapsed
            $captionWin.Visibility = [System.Windows.Visibility]::Collapsed
            $menuWin.Visibility = [System.Windows.Visibility]::Collapsed
            $retWin.Visibility = [System.Windows.Visibility]::Collapsed
            Set-InputOpen $false
          } else {
            $orbWin.Visibility = [System.Windows.Visibility]::Visible
          }
          $handled.Value = $true
        }
        9002 { Toggle-ClickThrough $true; $handled.Value = $true }
        9003 { Trigger-Interrupt 'overlay_hotkey' '已打断'; $handled.Value = $true }
        9004 {
          $script:userHidden = $false
          $orbWin.Visibility = [System.Windows.Visibility]::Visible
          $captionWin.Visibility = [System.Windows.Visibility]::Visible
          Set-InputOpen $true
          $handled.Value = $true
        }
      }
    }
    return [IntPtr]::Zero
  })
  [void][TarsHudWin32]::RegisterHotKey($script:orbHwndRef, 9001, ([TarsHudWin32]::MOD_ALT -bor [TarsHudWin32]::MOD_SHIFT), 0x48)
  [void][TarsHudWin32]::RegisterHotKey($script:orbHwndRef, 9002, ([TarsHudWin32]::MOD_ALT -bor [TarsHudWin32]::MOD_SHIFT), 0x4C)
  [void][TarsHudWin32]::RegisterHotKey($script:orbHwndRef, 9003, ([TarsHudWin32]::MOD_ALT -bor [TarsHudWin32]::MOD_SHIFT), 0x58)
  [void][TarsHudWin32]::RegisterHotKey($script:orbHwndRef, 9004, ([TarsHudWin32]::MOD_ALT -bor [TarsHudWin32]::MOD_SHIFT), 0x20)
})

# Caption window is ALWAYS 100% click-through (never blocks dragging or apps underneath!)
$captionWin.Add_SourceInitialized({
  $script:capHwndRef = (New-Object System.Windows.Interop.WindowInteropHelper($captionWin)).Handle
  [TarsHudWin32]::SetClickThrough($script:capHwndRef, $true)
  [TarsHudWin32]::ExcludeFromCapture($script:capHwndRef)
  [TarsHudWin32]::PinTopMost($script:capHwndRef)
})

$menuWin.Add_SourceInitialized({
  $script:menuHwndRef = (New-Object System.Windows.Interop.WindowInteropHelper($menuWin)).Handle
  [TarsHudWin32]::ExcludeFromCapture($script:menuHwndRef)
  [TarsHudWin32]::PinTopMost($script:menuHwndRef)
})

$inputWin.Add_SourceInitialized({
  $ih = (New-Object System.Windows.Interop.WindowInteropHelper($inputWin)).Handle
  [TarsHudWin32]::ExcludeFromCapture($ih)
})

$retWin.Add_SourceInitialized({
  $script:retHwndRef = (New-Object System.Windows.Interop.WindowInteropHelper($retWin)).Handle
  [TarsHudWin32]::SetClickThrough($script:retHwndRef, $true)
  [TarsHudWin32]::ExcludeFromCapture($script:retHwndRef)
  $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
  [TarsHudWin32]::SpanVirtualScreen($script:retHwndRef, $vs.Left, $vs.Top, $vs.Width, $vs.Height)
})

# ==================== 33ms Animation, Tracking & Safety Loop ====================
$uiTimer = New-Object System.Windows.Threading.DispatcherTimer
$uiTimer.Interval = [TimeSpan]::FromMilliseconds(50)
$lastAppliedClickThrough = $null
$capCurOpacity = 0.0

$uiTimer.Add_Tick({
  if ($state.Closing) { $uiTimer.Stop(); return }
  $nowUtc = [DateTime]::UtcNow

  if (($nowUtc - $script:lastPosCheckUtc).TotalMilliseconds -ge 500) {
    $script:lastPosCheckUtc = $nowUtc
    if (Test-Path $posFile) {
      try {
        $pf = Get-Content -Path $posFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($pf.reset -eq $true -and [long]$pf.seq -gt $script:posResetSeq) {
          $script:posResetSeq = [long]$pf.seq
          $orbWin.Left = $defaultOrbLeft
          $orbWin.Top = $defaultOrbTop
          $script:userDraggedOrb = $false
          $script:lastFollowScreen = ''
          $script:aiCaptionAnchor = ''
          if ($state.InputOpen) { Position-InputPopover }
          Remove-Item -Path $posFile -Force -ErrorAction SilentlyContinue
          Set-Flash '位置已重置'
        } elseif ($null -ne $pf) {
          $hasKey = ($pf.PSObject.Properties.Name -contains 'captionAnchor')
          $nextAnchor = if ($hasKey -and $pf.captionAnchor) { [string]$pf.captionAnchor } else { '' }
          if ($nextAnchor -ne $script:aiCaptionAnchor) {
            $script:aiCaptionAnchor = $nextAnchor
          }
        }
      } catch { }
    }
  }

  # Human Takeover Safety: Double-Esc + Aggressive Mouse Shake
  $agentBusy = [string]$state.AgentStatus -ne 'idle'
  $isSpeakingNow = ($null -ne $state.ActivePlayer)
  $escDown = ([TarsHudWin32]::GetAsyncKeyState(0x1B) -band 0x8000) -ne 0
  if ($escDown -and -not $script:escWasDown) {
    if (-not $state.InputOpen -and ($agentBusy -or $isSpeakingNow)) {
      if (($nowUtc - $script:lastEscTapUtc).TotalMilliseconds -le 420 -and ($nowUtc - $script:lastOverrideUtc).TotalMilliseconds -gt 900) {
        $script:lastOverrideUtc = $nowUtc
        $script:lastEscTapUtc = [DateTime]::MinValue
        Trigger-Interrupt 'human_double_esc' 'Esc×2 停'
      } else {
        $script:lastEscTapUtc = $nowUtc
      }
    }
  }
  $script:escWasDown = $escDown

  # Aggressive mouse-shake takeover ONLY when AI is borrowing the user's cursor (cursorMode='user').
  # When cursorMode='ai', moving the user's mouse never interrupts her; use Double-Esc to interrupt.
  if ($state.Mode -eq 'control' -and [string]$state.CursorMode -eq 'user' -and ([string]$state.AgentStatus -in @('observing', 'thinking', 'retrying')) -and ($nowUtc - $script:lastOverrideUtc).TotalMilliseconds -gt 1200) {
    $mp = New-Object TarsHudWin32+POINT
    if ([TarsHudWin32]::GetCursorPos([ref]$mp)) {
      if ($null -ne $script:lastMousePt -and ($nowUtc - $script:lastMouseSampleUtc).TotalMilliseconds -le 260) {
        $mdx = $mp.X - $script:lastMousePt.X
        $mdy = $mp.Y - $script:lastMousePt.Y
        if (($mdx * $mdx + $mdy * $mdy) -ge (180 * 180)) {
          $script:lastOverrideUtc = $nowUtc
          Trigger-Interrupt 'human_mouse_override' '已接管'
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

  # Sync Orb chrome
  if ($state.ConfigDirty -or ($lastAppliedClickThrough -ne [bool]$state.ClickThrough)) {
    $state.ConfigDirty = $false
    $ct = [bool]$state.ClickThrough
    if ($script:orbHwndRef -ne [IntPtr]::Zero -and $lastAppliedClickThrough -ne $ct) {
      [TarsHudWin32]::SetClickThrough($script:orbHwndRef, $ct)
      $lastAppliedClickThrough = $ct
    }
    $orbWin.Opacity = [Math]::Max(0.45, [Math]::Min(0.98, [double]$state.Opacity))
    $ledDot.Fill = if ($agentBusy) { $brushWarn } elseif ($state.SseConnected) { $brushOk } else { $brushBad }
    $modeText.Text = if ($modeShortLabels.ContainsKey($state.Mode)) { $modeShortLabels[$state.Mode] } else { [string]$state.Mode }
    $modeText.Foreground = if ($state.Mode -eq 'control') { $brushWarn } else { $brushCyan }
    $btnLock.Content = if ($ct) { '解' } else { '锁' }
    $btnLock.Foreground = if ($ct) { $brushWarn } else { $brushDim }
  }
  # Coordinated outer rotated diamond color + inner eye shape, expression & pupil choreography
  $visualState = if (-not $state.SseConnected) {
    'offline'
  } elseif ($agentBusy) {
    switch ([string]$state.AgentStatus) {
      'observing' { 'observing' }
      'thinking'  { 'thinking' }
      'acting'    { 'acting' }
      'retrying'  { 'retrying' }
      default     { 'thinking' }
    }
  } elseif ($isSpeakingNow) {
    'speaking'
  } elseif ($state.Mode -eq 'control') {
    'control'
  } elseif ($state.Mode -eq 'passive') {
    'passive'
  } else {
    'companion'
  }

  $glowColorHex = switch ($visualState) {
    'offline'   { '#f85149' }
    'passive'   { '#6c8596' }
    'observing' { '#58c4dc' }
    'thinking'  { '#3fb950' }
    'acting'    { '#e3b341' }
    'retrying'  { '#f85149' }
    'speaking'  { '#7de2f8' }
    'control'   { '#e3b341' }
    default     { '#58c4dc' }
  }
  if ($script:lastGlowHex -ne $glowColorHex -or $null -eq $script:cachedGlowBrush) {
    $script:lastGlowHex = $glowColorHex
    $script:cachedGlowBrush = (New-Object System.Windows.Media.BrushConverter).ConvertFromString($glowColorHex)
    $script:cachedGlowColor = [System.Windows.Media.ColorConverter]::ConvertFromString($glowColorHex)
  }
  $glowBrush = $script:cachedGlowBrush
  $glowColor = $script:cachedGlowColor

  # Coordinated outer rotated diamond color + single minimal geometric core shape & motion
  $orbGlow.Color = $glowColor
  $orbCard.BorderBrush = $glowBrush
  if ($diamondFrame) { $diamondFrame.BorderBrush = $glowBrush }
  if ($diamondInner) {
    $diamondInner.BorderBrush = $glowBrush
    $diamondInner.Opacity = switch ($visualState) {
      'offline' { 0.25 }
      'passive' { 0.35 }
      default   { 0.65 }
    }
  }
  if ($diamondGlow) { $diamondGlow.Color = $glowColor }
  if ($geoCore) {
    if ($script:lastGeoKey -ne $visualState -and $geoMap.ContainsKey($visualState)) {
      $script:lastGeoKey = $visualState
      $geoCore.Data = $geoMap[$visualState]
    }
    $geoCore.Stroke = $glowBrush
    $geoCore.Fill = $glowBrush
    $geoCore.Opacity = switch ($visualState) {
      'offline'   { 0.65 }
      'passive'   { 0.35 }
      'observing' { 0.55 }
      'thinking'  { 0.55 }
      'acting'    { 0.95 }
      'retrying'  { 0.90 }
      default     { 0.72 }
    }
    if ($visualState -in @('observing', 'passive', 'offline', 'control')) {
      $geoCore.Fill = [System.Windows.Media.Brushes]::Transparent
    }
  }

  # Hover-only floating pill (auto-flips left/right/below/above so it NEVER clips off-screen!)
  $isHovering = ($orbWin.Visibility -eq [System.Windows.Visibility]::Visible) -and ($orbWin.IsMouseOver -or $menuWin.IsMouseOver -or ($nowUtc -lt $script:hoverUntilUtc) -or [bool]$state.InputOpen)
  if ($isHovering) {
    Position-MenuPopover
    if ($menuWin.Visibility -ne [System.Windows.Visibility]::Visible) {
      $menuWin.Visibility = [System.Windows.Visibility]::Visible
      Position-MenuPopover
      if ($script:menuHwndRef -ne [IntPtr]::Zero) { [TarsHudWin32]::PinTopMost($script:menuHwndRef) }
    }
    $menuWin.Opacity = 1.0
  } else {
    $menuWin.Opacity = 0.0
    if ($menuWin.Visibility -ne [System.Windows.Visibility]::Collapsed) {
      $menuWin.Visibility = [System.Windows.Visibility]::Collapsed
    }
  }

  # Pure geometric breathing & rotation choreography per state
  $periodDiv = switch ($visualState) {
    'acting'   { 950000.0 }
    'retrying' { 700000.0 }
    'speaking' { 1500000.0 }
    default    { 2200000.0 }
  }
  $wave = 0.5 + 0.5 * [Math]::Sin($nowUtc.Ticks / $periodDiv)
  if ($geoScale) {
    $sVal = switch ($visualState) {
      'speaking'  { 0.85 + ($wave * 0.28) }
      'acting'    { 0.88 + ($wave * 0.20) }
      'retrying'  { 0.90 + ($wave * 0.22) }
      'observing' { 0.92 + ($wave * 0.14) }
      'thinking'  { 0.90 + ($wave * 0.16) }
      'companion' { 0.94 + ($wave * 0.10) }
      'control'   { 0.95 + ($wave * 0.08) }
      default     { 1.0 }
    }
    $geoScale.ScaleX = $sVal
    $geoScale.ScaleY = $sVal
  }
  if ($geoRotate) {
    $deg = switch ($visualState) {
      'thinking'  { (($nowUtc.Ticks / 350000.0) % 360.0) }
      'observing' { [Math]::Sin($nowUtc.Ticks / 2400000.0) * 45.0 }
      default     { 0.0 }
    }
    $geoRotate.Angle = $deg
  }
  # Subtle directional gaze: inner geometric core glides toward AI virtual cursor (clamped to +-4.5px)
  if ($geoTranslate) {
    $wantGX = 0.0; $wantGY = 0.0
    if ($vcActive) {
      $emX = $orbWin.Left + 46.0
      $emY = $orbWin.Top + ($orbWin.Height / 2.0)
      $dx = ($retWin.Left + $vcCurX) - $emX
      $dy = ($retWin.Top + $vcCurY) - $emY
      $dist = [Math]::Sqrt($dx * $dx + $dy * $dy)
      if ($dist -gt 4.0) {
        $mag = [Math]::Min(4.5, $dist / 90.0)
        $wantGX = ($dx / $dist) * $mag
        $wantGY = ($dy / $dist) * $mag
      }
    }
    $script:geoLookX = $script:geoLookX + ($wantGX - $script:geoLookX) * 0.25
    $script:geoLookY = $script:geoLookY + ($wantGY - $script:geoLookY) * 0.25
    $geoTranslate.X = [Math]::Round($script:geoLookX, 2)
    $geoTranslate.Y = [Math]::Round($script:geoLookY, 2)
  }

  if ($agentBusy -or $isSpeakingNow) {
    if ($diamondGlow) {
      $diamondGlow.BlurRadius = 11.0 + ($wave * 15.0)
      $diamondGlow.Opacity = 0.35 + ($wave * 0.62)
    }
    $ledDot.Fill = $glowBrush
    $ledDot.Opacity = 0.45 + ($wave * 0.55)
  } else {
    if ($diamondGlow) {
      $diamondGlow.BlurRadius = switch ($visualState) {
        'offline' { 6.0 }
        'passive' { 6.0 }
        'control' { 14.0 }
        default   { 11.0 }
      }
      $diamondGlow.Opacity = switch ($visualState) {
        'offline' { 0.18 }
        'passive' { 0.18 }
        'control' { 0.50 }
        default   { 0.34 }
      }
    }
    $ledDot.Fill = $glowBrush
    $ledDot.Opacity = if ($visualState -eq 'offline') { 0.7 } else { 1.0 }
  }
  $btnStop.Visibility = if ($agentBusy -or $isSpeakingNow) { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }

  if ($state.StatusFlash -and $nowUtc -lt $state.StatusFlashUntil) {
    $orbStatus.Text = [string]$state.StatusFlash
  } elseif ($agentBusy) {
    $orbStatus.Text = if ($state.AgentStatusLabel) { [string]$state.AgentStatusLabel } else {
      switch ([string]$state.AgentStatus) {
        'observing' { '看屏…' }
        'thinking' { '思考…' }
        'acting' { '执行…' }
        'retrying' { '纠偏…' }
        default { '' }
      }
    }
  } elseif ($orbStatus.Text) {
    $orbStatus.Text = ''
    $state.StatusFlash = ''
  }

  # Render Detached Subtitle Bubble (last 4 lines so user ASR + Vivian reply stay visible together)
  if ($state.Dirty) {
    $state.Dirty = $false
    $subBox.Children.Clear()
    $count = $state.Subtitles.Count
    if ($count -gt 0) {
      $start = [Math]::Max(0, $count - 4)
      for ($i = $start; $i -lt $count; $i++) {
        $it = $state.Subtitles[$i]
        $baseFs = [Math]::Max(11.0, [Math]::Min(24.0, [double]$state.CaptionFontSize))
        $tb = New-Object System.Windows.Controls.TextBlock
        $tb.TextWrapping = [System.Windows.TextWrapping]::Wrap
        $tb.FontFamily = New-Object System.Windows.Media.FontFamily('Microsoft YaHei UI')
        $tb.FontSize = if ($i -eq ($count - 1)) { $baseFs } else { [Math]::Max(11.0, $baseFs - 2.0) }
        $tb.Opacity = if ($i -eq ($count - 1)) { 1.0 } else { 0.80 }
        $tb.Margin = New-Object System.Windows.Thickness(0, 1.5, 0, 1.5)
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
      Resize-CaptionBubble
      $captionWin.UpdateLayout()
      if ($script:capHwndRef -ne [IntPtr]::Zero) { [TarsHudWin32]::PinTopMost($script:capHwndRef) }
    }
  }

  # Simple reliable show/hide of the detached click-through caption bubble (shows subtitles + live thinking/acting status)
  $statusLineTxt = if ($state.StatusFlash -and $nowUtc -lt $state.StatusFlashUntil) {
    "● $($state.StatusFlash)"
  } elseif ($agentBusy) {
    $lblNow = if ($state.AgentStatusLabel) { [string]$state.AgentStatusLabel } else {
      switch ([string]$state.AgentStatus) {
        'observing' { '看屏中…' }
        'thinking' { '思考中…' }
        'acting' { '执行动作中…' }
        'retrying' { '纠偏重试中…' }
        default { '处理中…' }
      }
    }
    "● $lblNow"
  } elseif ($isSpeakingNow) {
    '● 播报中…'
  } else { '' }
  if ($capStatus) {
    if ($statusLineTxt) {
      $capStatus.Text = $statusLineTxt
      $capStatus.Foreground = $glowBrush
      $capStatus.Visibility = [System.Windows.Visibility]::Visible
    } else {
      $capStatus.Visibility = [System.Windows.Visibility]::Collapsed
    }
  }
  # Agent-controlled caption lifetime: stays visible until Vivian hides it via [[CAPTION_HIDE]]
  # or captionVisible=false (or user hides HUD with Alt+Shift+H). Always shown while busy/speaking.
  # R6: Explicit user hide (Alt+Shift+H) gates visibility of ALL overlay windows until shown again.
  $showCap = (-not [bool]$script:userHidden) -and ($agentBusy -or $isSpeakingNow -or ($state.StatusFlash -and $nowUtc -lt $state.StatusFlashUntil) -or ([bool]$state.CaptionVisible -and $state.Subtitles.Count -gt 0))
  $script:capCurOpacity = if ($showCap) { 1.0 } else { 0.0 }
  $captionWin.Opacity = $script:capCurOpacity
  $wantCapVis = if ($showCap) { [System.Windows.Visibility]::Visible } else { [System.Windows.Visibility]::Collapsed }
  if ($showCap) { Resize-CaptionBubble }
  if ($captionWin.Visibility -ne $wantCapVis) {
    $captionWin.Visibility = $wantCapVis
    if ($showCap) {
      Resize-CaptionBubble
      $captionWin.UpdateLayout()
      if ($script:capHwndRef -ne [IntPtr]::Zero) { [TarsHudWin32]::PinTopMost($script:capHwndRef) }
    }
    if ($state.InputOpen) { Position-InputPopover }
  }

  # Re-assert HWND_TOPMOST every 400ms so Orb, Captions, and Virtual Cursor stay strictly above borderless fullscreen games
  if ((-not [bool]$script:userHidden) -and ($nowUtc - $script:lastTopMostPinUtc).TotalMilliseconds -ge 400) {
    $script:lastTopMostPinUtc = $nowUtc
    if ($script:orbHwndRef -ne [IntPtr]::Zero) { [TarsHudWin32]::PinTopMost($script:orbHwndRef) }
    if ($menuWin.Visibility -eq [System.Windows.Visibility]::Visible -and $script:menuHwndRef -ne [IntPtr]::Zero) { [TarsHudWin32]::PinTopMost($script:menuHwndRef) }
    if ($showCap -and $script:capHwndRef -ne [IntPtr]::Zero) { [TarsHudWin32]::PinTopMost($script:capHwndRef) }
    if ($retWin.Visibility -eq [System.Windows.Visibility]::Visible -and $script:retHwndRef -ne [IntPtr]::Zero) { [TarsHudWin32]::PinTopMost($script:retHwndRef) }
  }

  # Render Reticle / Annotations on full 3-monitor overlay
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
        $rect.Width = $rw; $rect.Height = $rh; $rect.Stroke = $accentBrush; $rect.StrokeThickness = 2
        if ($ret.kind -eq 'highlight') { $rect.Fill = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#266CBBD8') }
        [System.Windows.Controls.Canvas]::SetLeft($rect, $rx)
        [System.Windows.Controls.Canvas]::SetTop($rect, $ry)
        [void]$retCanvas.Children.Add($rect)
      } elseif ($ret.kind -eq 'circle') {
        $ring = New-Object System.Windows.Shapes.Ellipse
        $ring.Width = $rw; $ring.Height = $rw; $ring.Stroke = $accentBrush; $ring.StrokeThickness = 2.5
        [System.Windows.Controls.Canvas]::SetLeft($ring, $rx - ($rw / 2.0))
        [System.Windows.Controls.Canvas]::SetTop($ring, $ry - ($rw / 2.0))
        [void]$retCanvas.Children.Add($ring)
      } elseif ($ret.kind -eq 'arrow' -and $null -ne $ret.toX -and $null -ne $ret.toY) {
        $tx = [double]$ret.toX * $retWin.Width; $ty = [double]$ret.toY * $retWin.Height
        $line = New-Object System.Windows.Shapes.Line
        $line.X1 = $rx; $line.Y1 = $ry; $line.X2 = $tx; $line.Y2 = $ty; $line.Stroke = $accentBrush; $line.StrokeThickness = 2.5
        [void]$retCanvas.Children.Add($line)
      } else {
        $ring = New-Object System.Windows.Shapes.Ellipse
        $ring.Width = 34; $ring.Height = 34; $ring.Stroke = $brushCyan; $ring.StrokeThickness = 2
        [System.Windows.Controls.Canvas]::SetLeft($ring, $rx - 17)
        [System.Windows.Controls.Canvas]::SetTop($ring, $ry - 17)
        [void]$retCanvas.Children.Add($ring)
        if ($ret.kind -eq 'arc_drag' -and $null -ne $ret.toX -and $null -ne $ret.toY) {
          $line = New-Object System.Windows.Shapes.Line
          $line.X1 = $rx; $line.Y1 = $ry
          $line.X2 = [double]$ret.toX * $retWin.Width; $line.Y2 = [double]$ret.toY * $retWin.Height
          $line.Stroke = $brushCyan; $line.StrokeThickness = 2
          $dashDrag = New-Object System.Windows.Media.DoubleCollection
          [void]$dashDrag.Add(4.0); [void]$dashDrag.Add(3.0)
          $line.StrokeDashArray = $dashDrag
          [void]$retCanvas.Children.Add($line)
        }
      }
      if ($ret.label) {
        $tag = New-Object System.Windows.Controls.Border
        $tag.Background = (New-Object System.Windows.Media.BrushConverter).ConvertFromString('#CC0B1118')
        $tag.BorderBrush = $brushCyan; $tag.BorderThickness = New-Object System.Windows.Thickness(1); $tag.CornerRadius = New-Object System.Windows.CornerRadius(3)
        $tag.Padding = New-Object System.Windows.Thickness(6, 2, 6, 2)
        $lbl = New-Object System.Windows.Controls.TextBlock
        $lbl.Text = [string]$ret.label; $lbl.FontFamily = New-Object System.Windows.Media.FontFamily('Consolas'); $lbl.FontSize = 11; $lbl.Foreground = $brushCyan
        $tag.Child = $lbl
        [System.Windows.Controls.Canvas]::SetLeft($tag, $rx + 20)
        [System.Windows.Controls.Canvas]::SetTop($tag, $ry - 12)
        [void]$retCanvas.Children.Add($tag)
      }
      $retWin.Visibility = [System.Windows.Visibility]::Visible
      if ($state.VirtualCursorEnabled -and $vcLastSeq -ne [int]$state.CursorSeq) {
        $script:vcLastSeq = [int]$state.CursorSeq
        $script:vcTargetX = $rx; $script:vcTargetY = $ry
        if (-not $script:userDraggedOrb) {
          Center-OrbOnPoint ($retWin.Left + $rx) ($retWin.Top + $ry)
        }
        $script:vcIsControl = -not $isDrawOnly
        $script:vcActiveUntil = $nowUtc.AddSeconds(2.6)
        $script:vcOpacity = 1.0
        if ($ret.kind -in @('click', 'double_click', 'arc_drag', 'circle', 'box', 'highlight')) { $script:vcRippleStart = $nowUtc }
        $cursorLabel.Text = if ($ret.label) { [string]$ret.label } else { '' }
      }
    } else {
      $retCanvas.Children.Clear()
    }
  } elseif ($retCanvas.Children.Count -gt 0 -and $nowUtc -gt $state.ReticleHideAt) {
    $retCanvas.Children.Clear()
    $state.PendingReticle = $null
  }

  # Dynamic AI virtual cursor: appears on action/reticle, stays active while acting, smoothly fades out after ~2.6s idle
  if ([string]$state.AgentStatus -eq 'acting' -and $script:vcActiveUntil -gt [DateTime]::MinValue) {
    $script:vcActiveUntil = $nowUtc.AddSeconds(1.8)
  }
  $vcRemSec = if ($state.ReticleHideAt -eq [DateTime]::MinValue) { -1.0 } else { ($script:vcActiveUntil - $nowUtc).TotalSeconds }
  $vcActive = [bool]$state.VirtualCursorEnabled -and ($vcRemSec -gt 0.0)
  if ($vcActive) {
    $script:vcCurX = $vcTargetX; $script:vcCurY = $vcTargetY
    $vcAlpha = if ($vcRemSec -lt 0.8) { [Math]::Max(0.0, [Math]::Min(1.0, $vcRemSec / 0.8)) } else { 1.0 }
    $script:vcOpacity = $vcAlpha
    $cursorArrow.Stroke = $glowBrush; $cursorBadge.BorderBrush = $glowBrush; $cursorLabel.Foreground = $glowBrush
    $cursorGlow.Color = $glowColor
    if ($agentBusy -or $isSpeakingNow) {
      $cursorGlow.BlurRadius = 7.0 + ($wave * 9.0)
      $cursorGlow.Opacity = (0.35 + ($wave * 0.60)) * $vcAlpha
    } else {
      $cursorGlow.BlurRadius = 7.0
      $cursorGlow.Opacity = 0.40 * $vcAlpha
    }
    $cursorArrow.Opacity = $vcAlpha
    [System.Windows.Controls.Canvas]::SetLeft($cursorArrow, $vcCurX)
    [System.Windows.Controls.Canvas]::SetTop($cursorArrow, $vcCurY)
    $showBadge = ($cursorLabel.Text -ne '')
    $cursorBadge.Opacity = if ($showBadge) { $vcAlpha } else { 0.0 }
    if ($showBadge) {
      [System.Windows.Controls.Canvas]::SetLeft($cursorBadge, $vcCurX + 16)
      [System.Windows.Controls.Canvas]::SetTop($cursorBadge, $vcCurY + 14)
    }
    $shimmerRing.Opacity = 0.0
    $cursorRipple.Opacity = 0.0
    if ($retWin.Visibility -ne [System.Windows.Visibility]::Visible) {
      $retWin.Visibility = [System.Windows.Visibility]::Visible
      if ($script:retHwndRef -ne [IntPtr]::Zero) {
        $vsNow = [System.Windows.Forms.SystemInformation]::VirtualScreen
        [TarsHudWin32]::SpanVirtualScreen($script:retHwndRef, $vsNow.Left, $vsNow.Top, $vsNow.Width, $vsNow.Height)
      }
    }
  } else {
    $script:vcOpacity = 0.0
    $cursorArrow.Opacity = 0.0
    $cursorBadge.Opacity = 0.0
    $shimmerRing.Opacity = 0.0
    $cursorRipple.Opacity = 0.0
    if ($retCanvas.Children.Count -eq 0 -and $retWin.Visibility -eq [System.Windows.Visibility]::Visible) {
      $retWin.Visibility = [System.Windows.Visibility]::Collapsed
    }
  }

  if ([bool]$script:userHidden) {
    if ($menuWin.Visibility -eq [System.Windows.Visibility]::Visible) { $menuWin.Visibility = [System.Windows.Visibility]::Collapsed }
    if ($retWin.Visibility -eq [System.Windows.Visibility]::Visible) { $retWin.Visibility = [System.Windows.Visibility]::Collapsed }
  }

  # Dynamic Subtitle Bubble Tracking (unified monitor selection & strict WorkingArea clamping)
  if ($capCurOpacity -gt 0.01) {
    $cw = Get-CaptionWidth
    if ([Math]::Abs($captionWin.Width - $cw) -gt 2.0) { $captionWin.Width = $cw }
    $ch = if ($captionWin.ActualHeight -gt 24 -and $captionWin.ActualHeight -le 360) { $captionWin.ActualHeight } else { 88.0 }
    $pt = New-Object TarsHudWin32+POINT
    $hasPt = [TarsHudWin32]::GetCursorPos([ref]$pt)
    $dpiNow = Get-WpfDpiScale
    $mouseDipX = [double]$pt.X / $dpiNow.X
    $mouseDipY = [double]$pt.Y / $dpiNow.Y
    $ax = if ($vcActive) { $retWin.Left + $vcCurX } else { -99999.0 }
    $ay = if ($vcActive) { $retWin.Top + $vcCurY } else { -99999.0 }
    $placed = Resolve-HudCaptionPlacement `
      -FollowMode ([string]$state.FollowMode) `
      -AiAnchor ([string]$script:aiCaptionAnchor) `
      -VcActive ([bool]$vcActive) `
      -OrbLeft ([double]$orbWin.Left) -OrbTop ([double]$orbWin.Top) -OrbWidth ([double]$orbWin.Width) -OrbHeight ([double]$orbWin.Height) `
      -AiX $ax -AiY $ay `
      -HasMouse ([bool]$hasPt) -MouseX $mouseDipX -MouseY $mouseDipY `
      -CapWidth ([double]$cw) -CapHeight ([double]$ch) `
      -SmoothL $script:capSmoothL -SmoothT $script:capSmoothT `
      -LastScreenName ([string]$script:capLastScreen) `
      -PickWorkingArea { param($x, $y) Get-ScreenWorkingAreaForPoint $x $y }
    $script:capSmoothL = $placed.SmoothL
    $script:capSmoothT = $placed.SmoothT
    $script:capLastScreen = $placed.ScreenName
    $captionWin.Left = $placed.Left
    $captionWin.Top = $placed.Top
    if ($state.InputOpen) { Position-InputPopover }
  }
})

$orbWin.Add_Closed({
  $state.Closing = $true
  $uiTimer.Stop()
  Stop-LocalAudio
  if ($script:orbHwndRef -ne [IntPtr]::Zero) {
    foreach ($hk in @(9001, 9002, 9003, 9004)) {
      try { [void][TarsHudWin32]::UnregisterHotKey($script:orbHwndRef, $hk) } catch { }
    }
  }
  try { $menuWin.Close() } catch { }
  try { $captionWin.Close() } catch { }
  try { $inputWin.Close() } catch { }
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
$menuWin.Show()
$menuWin.Visibility = [System.Windows.Visibility]::Collapsed
$inputWin.Show()
$inputWin.Visibility = [System.Windows.Visibility]::Collapsed
$captionWin.Show()
$captionWin.Visibility = [System.Windows.Visibility]::Collapsed
$uiTimer.Start()
[void]$orbWin.ShowDialog()
