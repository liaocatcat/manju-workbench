# Remove the Startup auto-start entry installed by install-autostart.ps1.
$ErrorActionPreference = "Continue"
$startup = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup"
$removed = $false
foreach ($name in @("manju-workbench-autostart.lnk", "manju-workbench-autostart.vbs")) {
    $p = Join-Path $startup $name
    if (Test-Path $p) { Remove-Item -Force $p; Write-Host "removed autostart: $p"; $removed = $true }
}
if (-not $removed) { Write-Host "no autostart entry found" }
