@echo off
setlocal
set "ROOT=%~dp0"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%ROOT%scripts\toggle.ps1" %*
if errorlevel 1 (
  echo.
  echo [ERROR] Start/stop failed. See logs\app.err.log
  pause
  exit /b 1
)
ping -n 2 127.0.0.1 >nul
