# TARS-CONNECT-OSS 一键初始化脚本（Windows PowerShell）
# 不会覆盖已有的 qq-bridge/config.json 或 user-data/
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Write-Host "=== TARS-CONNECT-OSS Setup ===" -ForegroundColor Cyan
Write-Host "Root: $root"

# 1. 检查 Node.js
$nodeVer = node -v 2>$null
if (-not $nodeVer) {
  Write-Error "未检测到 Node.js，请先安装 Node.js >= 20：https://nodejs.org/"
  exit 1
}
Write-Host "Node.js: $nodeVer" -ForegroundColor Green

# 2. 创建用户数据隔离目录（更新器永不覆盖）
foreach ($dir in @("user-data", "user-data\persona", "user-data\memory", "qq-bridge\state", "logs")) {
  $p = Join-Path $root $dir
  if (-not (Test-Path $p)) {
    New-Item -ItemType Directory -Path $p -Force | Out-Null
    Write-Host "Created: $dir"
  }
}

# 3. 初始化配置（仅当不存在时复制模板）
$cfgPath = Join-Path $root "qq-bridge\config.json"
$examplePath = Join-Path $root "qq-bridge\config.example.json"
if (-not (Test-Path $cfgPath)) {
  Copy-Item $examplePath $cfgPath
  Write-Host "Initialized qq-bridge\config.json from template. Please fill in bot.qq / bot.ownerQQ / llm.baseUrl." -ForegroundColor Yellow
} else {
  Write-Host "Existing qq-bridge\config.json preserved." -ForegroundColor Green
}

Write-Host "Setup complete!" -ForegroundColor Cyan
Write-Host "Next steps:"
Write-Host "  1. Edit qq-bridge\config.json with your Bot QQ, Owner QQ, and OpenAI-compatible LLM endpoint."
Write-Host "  2. (Optional) Configure DeepSeek Harness / OneBot endpoint."
Write-Host "  3. Check updates: node scripts/updater.mjs check --repo <owner/repo> --current 0.1.0"
