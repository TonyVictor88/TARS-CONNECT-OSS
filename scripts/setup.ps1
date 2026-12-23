# TARS-CONNECT-OSS 一键初始化与环境体检脚本（Windows PowerShell）
# 承诺：绝不覆盖已有的 qq-bridge/config.json、user-data/ 或个人记忆！
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
Write-Host "=== TARS-CONNECT-OSS v$version Setup ===" -ForegroundColor Cyan
Write-Host "Root: $root"

# 1. 严格检查 Node.js >= 24（优先复用启动器传入的 NODE_BIN 或便携包 runtime\node\node.exe）
$nodeBin = $null
if ($env:NODE_BIN) {
  if (Test-Path -LiteralPath $env:NODE_BIN -PathType Leaf) {
    $nodeBin = $env:NODE_BIN
  } else {
    $cmdEnv = Get-Command $env:NODE_BIN -ErrorAction SilentlyContinue
    if ($cmdEnv) { $nodeBin = $cmdEnv.Source }
  }
}
if (-not $nodeBin) {
  $portableNode = Join-Path $root "runtime\node\node.exe"
  if (Test-Path -LiteralPath $portableNode -PathType Leaf) {
    $nodeBin = $portableNode
  }
}
if (-not $nodeBin) {
  $sysNode = Get-Command node -ErrorAction SilentlyContinue
  if ($sysNode) { $nodeBin = $sysNode.Source }
}
if (-not $nodeBin) {
  Write-Error "未检测到 Node.js，请先安装 Node.js >= 24 或使用便携包：https://nodejs.org/"
  exit 1
}
$nodeVerRaw = & $nodeBin -v 2>$null
if ($LASTEXITCODE -ne 0 -or -not $nodeVerRaw) {
  Write-Error "无法执行 Node.js（$nodeBin），请确认可执行文件完整。"
  exit 1
}
$nodeMajor = [int](($nodeVerRaw -replace '^v','').Split('.')[0])
if ($nodeMajor -lt 24) {
  Write-Error "当前 Node.js 为 $nodeVerRaw，本项目需要 Node.js >= 24（直跑 TypeScript）。请升级：https://nodejs.org/"
  exit 1
}
Write-Host "[OK] Node.js $nodeVerRaw ($nodeBin)" -ForegroundColor Green

# 2. 创建用户数据隔离目录（更新器永不覆盖）
foreach ($dir in @("user-data", "user-data\persona", "user-data\memory", "qq-bridge\state", "logs", ".rollback")) {
  $p = Join-Path $root $dir
  if (-not (Test-Path -LiteralPath $p -PathType Container)) {
    [void][System.IO.Directory]::CreateDirectory($p)
    Write-Host "[OK] Created $dir"
  }
}

# 写入初始化未完成标记：仅当 doctor --init --offline 通过后再清除，防止首次失败后二次启动跳过体检。
$pendingMarker = Join-Path $root "logs\.setup-pending"
[System.IO.File]::WriteAllText($pendingMarker, (Get-Date -Format 'o'), [System.Text.UTF8Encoding]::new($false))

# 3. 安全初始化 config.json（仅存在桥模板且目标不存在时复制；核心包跳过）
$cfgPath = Join-Path $root "qq-bridge\config.json"
$examplePath = Join-Path $root "qq-bridge\config.example.json"
if (-not (Test-Path -LiteralPath $examplePath -PathType Leaf)) {
  Write-Host "[OK] Core flavor detected (no qq-bridge/config.example.json); skipping bridge config." -ForegroundColor Green
} elseif (-not (Test-Path -LiteralPath $cfgPath -PathType Leaf)) {
  [System.IO.File]::Copy($examplePath, $cfgPath, $false)
  Write-Host "[OK] Initialized qq-bridge\config.json from template (safe defaults: desktop/phone/voice OFF)." -ForegroundColor Yellow
} else {
  Write-Host "[OK] Existing qq-bridge\config.json preserved." -ForegroundColor Green
}

# 4. 安全初始化通用人设模板（仅不存在时复制）
$personaPath = Join-Path $root "user-data\persona\instructions.md"
$personaExample = Join-Path $root "user-data\persona\instructions.example.md"
if (-not (Test-Path -LiteralPath $personaPath -PathType Leaf)) {
  if (-not (Test-Path -LiteralPath $personaExample -PathType Leaf)) { throw "Missing persona template" }
  [System.IO.File]::Copy($personaExample, $personaPath, $false)
  Write-Host "[OK] Initialized user-data\persona\instructions.md from template." -ForegroundColor Yellow
} else {
  Write-Host "[OK] Existing persona preserved." -ForegroundColor Green
}

# 5. 可选依赖探测（不强求、不阻断）
foreach ($tool in @("ffmpeg", "python", "git")) {
  $found = Get-Command $tool -ErrorAction SilentlyContinue
  if ($found) {
    Write-Host "[OK] Optional tool: $tool -> $($found.Source)" -ForegroundColor Green
  } else {
    Write-Host "[WARN] Optional tool missing: $tool (不影响控制台基础启动)" -ForegroundColor DarkYellow
  }
}

# 6. 运行 doctor 体检
Write-Host ""
Write-Host "Running doctor self-check..." -ForegroundColor Cyan
& $nodeBin (Join-Path $root "scripts\doctor.mjs") --init --offline
if ($LASTEXITCODE -ne 0) {
  Write-Host "Initialization files preserved. Preflight failed. See AGENT-SETUP.md." -ForegroundColor Red
  exit 1
}
if (Test-Path -LiteralPath $pendingMarker -PathType Leaf) {
  Remove-Item -LiteralPath $pendingMarker -Force -ErrorAction SilentlyContinue
}
Write-Host ""
Write-Host "Initialization complete. Finish the persona and run doctor again before launch." -ForegroundColor Cyan
Write-Host "  - Double-click start.bat to launch the console (http://127.0.0.1:3210)"
Write-Host "  - Or paste AGENT-SETUP.md into your own AI Agent to finish configuring automatically."
