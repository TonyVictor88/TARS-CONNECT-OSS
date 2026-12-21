@echo off
chcp 65001 >nul
echo [INFO] 正在停止 TARS-CONNECT-OSS 控制台进程（端口 3210）...
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 3210 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"
echo [INFO] 已完成。
