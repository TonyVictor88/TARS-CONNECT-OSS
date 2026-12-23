@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"
title TARS-CONNECT-OSS

set "NO_PAUSE=0"
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"

set "NODE_BIN="
if exist "runtime\node\node.exe" (
  set "NODE_BIN=%CD%\runtime\node\node.exe"
) else (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE_BIN=node"
)

if not defined NODE_BIN (
  echo [ERROR] 未检测到 Node.js（需要 ^>= 24）。请安装 Node.js 或使用内置 Node 24 的便携包：https://nodejs.org/
  if "%NO_PAUSE%"=="0" pause
  exit /b 1
)

set "NODE_MAJOR="
for /f "tokens=1 delims=." %%a in ('"%NODE_BIN%" -p process.versions.node 2^>nul') do set "NODE_MAJOR=%%a"
set "NODE_MAJOR=%NODE_MAJOR:v=%"
if not defined NODE_MAJOR (
  echo [ERROR] 无法读取 Node.js 版本（NODE_BIN=%NODE_BIN%）。请确认可执行文件完整且需要 Node.js ^>= 24。
  if "%NO_PAUSE%"=="0" pause
  exit /b 1
)
if %NODE_MAJOR% LSS 24 (
  echo [ERROR] 当前 Node.js 主版本为 %NODE_MAJOR%，需要 Node.js ^>= 24：https://nodejs.org/
  if "%NO_PAUSE%"=="0" pause
  exit /b 1
)

rem 仅在首次运行（无用户人设）或上次初始化体检未通过（存在 logs\.setup-pending）时跑 setup.ps1；core 与 full 通用。
set "NEED_SETUP=0"
if not exist "user-data\persona\instructions.md" set "NEED_SETUP=1"
if exist "logs\.setup-pending" set "NEED_SETUP=1"
if "%NEED_SETUP%"=="1" (
  echo [INFO] 正在准备本地数据目录与运行前体检...
  powershell -NoProfile -ExecutionPolicy Bypass -File ".\scripts\setup.ps1"
  if errorlevel 1 (
    echo [ERROR] 初始化或体检未通过，请查看上方提示或查阅 AGENT-SETUP.md。
    if "%NO_PAUSE%"=="0" pause
    exit /b 1
  )
)

rem 先确认是否已有服务在监听 3210；有则直接打开界面。
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:3210/' -TimeoutSec 2 -UseBasicParsing; exit 0 } catch { exit 1 }" >nul 2>nul
if not errorlevel 1 goto :open_ui

rem 后台启动控制台服务，等待 3210 就绪后再开窗口（避免弹出空白页）。
if "%NO_PAUSE%"=="1" (
  start "" /b "%NODE_BIN%" server/index.ts --port 3210
) else (
  echo [INFO] 正在启动 TARS-CONNECT-OSS（http://127.0.0.1:3210）...
  start "" /b "%NODE_BIN%" server/index.ts --port 3210
)

set /a WAIT_TRY=0
:wait_loop
set /a WAIT_TRY+=1
powershell -NoProfile -Command "try { $null = Invoke-WebRequest -Uri 'http://127.0.0.1:3210/' -TimeoutSec 1 -UseBasicParsing; exit 0 } catch { exit 1 }" >nul 2>nul
if not errorlevel 1 goto :open_ui
if %WAIT_TRY% GEQ 20 (
  echo [WARN] 服务启动较慢，仍在后台初始化；即将尝试打开界面...
  goto :open_ui
)
timeout /t 1 /nobreak >nul
goto :wait_loop

:open_ui
set "APP_URL=http://127.0.0.1:3210"
set "BROWSER="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not defined BROWSER if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"

if defined BROWSER (
  start "" "%BROWSER%" "--app=%APP_URL%"
) else (
  start "" "%APP_URL%"
)

if "%NO_PAUSE%"=="0" (
  echo [OK] 界面已打开：%APP_URL%（关闭本窗口会停止后台服务）
  pause >nul
)
exit /b 0
