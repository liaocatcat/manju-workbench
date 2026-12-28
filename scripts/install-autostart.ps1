# Install a Startup shortcut so the workbench backend is ensured at login.
#   pwsh -File .\scripts\install-autostart.ps1
# Removes: pwsh -File .\scripts\uninstall-autostart.ps1
$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
$startup = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup"
if (-not (Test-Path $startup)) { throw "Startup folder not found: $startup" }
$lnk = Join-Path $startup "manju-workbench-autostart.lnk"
$ensure = Join-Path $Root "scripts\ensure.ps1"

$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut($lnk)
$sc.TargetPath = (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe")
$sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$ensure`""
$sc.WorkingDirectory = $Root
$sc.WindowStyle = 7
$sc.Description = "Ensure Manju Workbench backend on 127.0.0.1:8780"
$sc.Save()

# clean up legacy ASCII VBS if present
$oldVbs = Join-Path $startup "manju-workbench-autostart.vbs"
if (Test-Path $oldVbs) { Remove-Item -Force $oldVbs }

Write-Host "installed autostart: $lnk"
Write-Host "it runs scripts\ensure.ps1 at login (starts backend only if 8780 is down)"
Write-Host "remove with: pwsh -File .\scripts\uninstall-autostart.ps1"
