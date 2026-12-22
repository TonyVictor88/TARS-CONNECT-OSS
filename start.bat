@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title TARS-CONNECT-OSS Console

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] 未检测到 Node.js，请先安装 Node.js ^>= 24：https://nodejs.org/
  pause
  exit /b 1
)

for /f "tokens=1 delims=." %%a in ('node -p "process.versions.node"') do set NODE_MAJOR=%%a
if %NODE_MAJOR% LSS 24 (
  echo [ERROR] 当前 Node.js 主版本为 %NODE_MAJOR%，TARS-CONNECT-OSS 需要 Node.js ^>= 24：https://nodejs.org/
  pause
  exit /b 1
)

if not exist "qq-bridge\config.json" (
  echo [INFO] 首次启动：正在运行初始化脚本...
  powershell -ExecutionPolicy Bypass -File ".\scripts\setup.ps1"
  if errorlevel 1 exit /b 1
)

node scripts/doctor.mjs --offline
if errorlevel 1 exit /b 1

echo [INFO] 正在启动 TARS-CONNECT-OSS 控制台（http://127.0.0.1:3210）...
start "" "http://127.0.0.1:3210"
node server/index.ts --port 3210
if errorlevel 1 (
  echo [ERROR] 控制台异常退出，请运行 node scripts/doctor.mjs 排查。
  pause
  exit /b 1
)
