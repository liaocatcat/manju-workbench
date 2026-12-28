# Manju Workbench installer (idempotent)
# Usage:
#   pwsh -File .\scripts\install.ps1
#   pwsh -File .\scripts\install.ps1 -SkipWeb -SkipDsh
param(
    [switch]$SkipWeb,
    [switch]$SkipDsh,
    [switch]$SkipDeps
)
$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

Write-Host "== Manju Workbench install ==" -ForegroundColor Cyan
Write-Host "root: $Root"

# 1) Python 3.10+ (MANJU_PYTHON -> python/python3/py on PATH)
$candidates = @()
if ($env:MANJU_PYTHON) { $candidates += $env:MANJU_PYTHON }
foreach ($name in @("python", "python3", "py")) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) { $candidates += $cmd.Source }
}
$candidates = @($candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique)
if (-not $candidates) {
    throw "找不到 Python（需要 3.10+）。请安装 Python 3.10+ 并加入 PATH，或设置 MANJU_PYTHON 指向 python.exe"
}
$py = $candidates[0]
Write-Host "python: $py"

$venv = Join-Path $Root ".venv"
$vpy = Join-Path $venv "Scripts\python.exe"
if (-not (Test-Path $vpy)) {
    Write-Host "creating venv..."
    & $py -m venv $venv
    if ($LASTEXITCODE -ne 0) { throw "venv 创建失败" }
}
if (-not $SkipDeps) {
    Write-Host "installing python deps..."
    & $vpy -m pip install --disable-pip-version-check -q -r (Join-Path $Root "requirements.txt")
    if ($LASTEXITCODE -ne 0) { throw "pip install 失败" }
}

# 2) dirs + DB (local single-user mode: no token/auth required)
Write-Host "initializing dirs/db..."
& $vpy -c "from app.config import get_settings; s=get_settings(); s.ensure_dirs(); print('home:', s.home); print('auth: local single-user, no token required')"
if ($LASTEXITCODE -ne 0) { throw "初始化失败" }

# 3) web build
if (-not $SkipWeb -and (Test-Path (Join-Path $Root "web\package.json"))) {
    Write-Host "building web..."
    Push-Location (Join-Path $Root "web")
    try {
        if (-not (Test-Path "node_modules")) { npm install --no-fund --no-audit }
        npm run build
        if ($LASTEXITCODE -ne 0) { throw "web build 失败" }
    } finally { Pop-Location }
} else {
    Write-Host "[skip] web build（缺少 web/package.json；或 -SkipWeb）"
}

# 4) DSH plugin (optional; separate install script lives in dsh-plugin)
$dshInstall = Join-Path $Root "dsh-plugin\install.ps1"
if (-not $SkipDsh -and (Test-Path $dshInstall)) {
    Write-Host "installing DSH plugin..."
    & pwsh -NoProfile -File $dshInstall
    if ($LASTEXITCODE -ne 0) { Write-Warning "DSH 插件安装未完成（不影响工坊独立运行）" }
} else {
    Write-Host "[skip] DSH plugin（可选；或 -SkipDsh）"
}

Write-Host ""
Write-Host "== done ==" -ForegroundColor Green
Write-Host "start:   pwsh -File .\scripts\start.ps1"
Write-Host "health:  Invoke-RestMethod http://127.0.0.1:8780/api/health"
Write-Host "auth:    local single-user (no token)"
