@echo off
setlocal
set "ROOT_DIR=%~dp0.."
set "NODE_BIN=node"
if exist "%ROOT_DIR%\launcher\node.exe" (
  set "NODE_BIN=%ROOT_DIR%\launcher\node.exe"
)
"%NODE_BIN%" "%ROOT_DIR%\server\cli.ts" %*
set "RC=%ERRORLEVEL%"
endlocal & exit /b %RC%
