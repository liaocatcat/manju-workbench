@echo off
setlocal
set "ROOT=%~dp0"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%ROOT%scripts\stop.ps1" -Port 8780
echo.
ping -n 3 127.0.0.1 >nul
