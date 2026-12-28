@echo off
rem Silent launcher (no console window from the server itself).
rem Used by the scheduled task or manually; pythonw + run_server.py handles env/logs.
cd /d "%~dp0.."
start "" ".venv\Scripts\pythonw.exe" "scripts\run_server.py"
