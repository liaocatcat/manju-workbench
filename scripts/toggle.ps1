# One-click toggle for the Manju Workbench background service.
#   powershell -File .\scripts\toggle.ps1 [-NoBrowser]
# If 8780 is healthy -> stop it; otherwise -> start it and open the browser.
param(
    [int]$Port = 8780,
    [switch]$NoBrowser
)
$ErrorActionPreference = "Continue"
$Root = Split-Path $PSScriptRoot -Parent
$PowerShell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"

function Test-Health {
    try {
        $r = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 3 -ErrorAction Stop
        return [bool]$r.ok
    } catch { return $false }
}

if (Test-Health) {
    & $PowerShell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "stop.ps1") -Port $Port
    Start-Sleep -Milliseconds 800
    if (Test-Health) {
        Write-Host "停止失败：http://127.0.0.1:$Port 仍在监听，请查看 logs\app.err.log" -ForegroundColor Red
        exit 1
    }
    Write-Host "已停止漫剧工坊（http://127.0.0.1:$Port）" -ForegroundColor Yellow
    exit 0
}

& $PowerShell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "ensure.ps1") -Port $Port
if ($LASTEXITCODE -ne 0 -or -not (Test-Health)) {
    Write-Host "启动失败：请查看 logs\app.err.log" -ForegroundColor Red
    exit 1
}
Write-Host "已启动漫剧工坊（http://127.0.0.1:$Port）" -ForegroundColor Green
if (-not $NoBrowser) {
    Start-Process "http://127.0.0.1:$Port"
}
exit 0
