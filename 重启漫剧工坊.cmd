@echo off
setlocal
set "ROOT=%~dp0"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%ROOT%scripts\ensure.ps1" -Restart
if errorlevel 1 (
  echo.
  echo [ERROR] Backend failed to restart. See logs\app.err.log
  pause
  exit /b 1
)
start "" "http://127.0.0.1:8780"
