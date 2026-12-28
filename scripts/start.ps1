# Start Manju Workbench.
# Normal use: double-click 启动漫剧工坊.cmd or 漫剧工坊开关.cmd.
# Debug foreground: powershell -File .\scripts\start.ps1
# Background mode delegates to the silent scheduled task via ensure.ps1.
param(
    [switch]$Background,
    [int]$Port = 0
)
$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

$vpy = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $vpy)) { throw "缺少 .venv；先运行 scripts\install.ps1" }

$envFile = Join-Path $Root ".env.ps1"
if (Test-Path $envFile) { . $envFile }
$hostAddr = if ($env:MANJU_HOST) { $env:MANJU_HOST } else { "127.0.0.1" }
$port = if ($Port -gt 0) { $Port } elseif ($env:MANJU_PORT) { [int]$env:MANJU_PORT } else { 8780 }
$env:MANJU_HOST = $hostAddr
$env:MANJU_PORT = "$port"
$health = "http://${hostAddr}:${port}/api/health"

if ($Background) {
    & (Join-Path $PSScriptRoot "ensure.ps1") -Port $port
    exit $LASTEXITCODE
}

try {
    $r = Invoke-RestMethod -Uri $health -TimeoutSec 2 -ErrorAction Stop
    if ($r.ok) { Write-Host "已有一个实例在运行：$health"; exit 0 }
} catch { }

Write-Host "foreground: $health  (Ctrl+C 停止)"
& $vpy -m app.main
