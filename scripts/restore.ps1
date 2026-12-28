# Restore Manju Workbench data from a backup zip created by backup.ps1.
#   pwsh -File .\scripts\restore.ps1 -Zip .\data\backups\manju-backup-YYYYMMDD-HHMMSS.zip
#   pwsh -File .\scripts\restore.ps1 -List
# Stops nothing by itself: the service must be stopped (or use -Force to stop it).
param(
    [string]$Zip = "",
    [switch]$List,
    [switch]$Force
)
$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

if ($List) {
    $dir = Join-Path $Root "data\backups"
    if (-not (Test-Path $dir)) { Write-Host "no backups yet: $dir"; exit 0 }
    Get-ChildItem $dir -Filter "manju-backup-*.zip" | Sort-Object LastWriteTime -Descending |
        ForEach-Object { "{0}  {1:N2} MB  {2}" -f $_.Name, ($_.Length / 1MB), $_.LastWriteTime }
    exit 0
}
if (-not $Zip) { throw "用法：restore.ps1 -Zip <backup.zip> 或 -List" }
if (-not (Test-Path $Zip)) { throw "备份不存在：$Zip" }
$Zip = (Resolve-Path $Zip).Path

$vpy = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $vpy)) { throw "缺少 .venv；先运行 scripts\install.ps1" }

# Refuse to overwrite a live DB unless the service is stopped or -Force given.
$running = $false
try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:8780/api/health" -TimeoutSec 2 -ErrorAction Stop
    if ($h.ok) { $running = $true }
} catch { }
if ($running) {
    if (-not $Force) {
        throw "服务正在运行（http://127.0.0.1:8780）。先运行 scripts\stop.ps1，或加 -Force 自动停止。"
    }
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot "stop.ps1") | Out-Host
}

$stage = Join-Path $env:TEMP ("manju-restore-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
New-Item -ItemType Directory -Force -Path $stage | Out-Null
try {
    Expand-Archive -LiteralPath $Zip -DestinationPath $stage -Force
    $metaPath = Join-Path $stage "backup-meta.json"
    if (Test-Path $metaPath) {
        $meta = Get-Content $metaPath -Raw | ConvertFrom-Json
        Write-Host ("backup created_at: {0}  root: {1}" -f $meta.created_at, $meta.root)
    }
    # safety copy of current DB/projects before overwriting
    $safety = Join-Path $Root ("data\pre-restore-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
    New-Item -ItemType Directory -Force -Path $safety | Out-Null
    foreach ($rel in @("projects", "data\workbench.db")) {
        $cur = Join-Path $Root $rel
        if (Test-Path $cur) {
            $dst = Join-Path $safety $rel
            New-Item -ItemType Directory -Force -Path (Split-Path $dst -Parent) | Out-Null
            Copy-Item -LiteralPath $cur -Destination $dst -Recurse -Force
        }
    }
    Write-Host "safety copy: $safety"

    # 1) DB via SQLite backup API (safe even if old WAL files exist)
    $srcDb = Join-Path $stage "data\workbench.db"
    $dstDb = Join-Path $Root "data\workbench.db"
    if (Test-Path $srcDb) {
        New-Item -ItemType Directory -Force -Path (Split-Path $dstDb -Parent) | Out-Null
        & $vpy -c "import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); d=sqlite3.connect(sys.argv[2]); s.backup(d); d.close(); s.close()" $srcDb $dstDb
        if ($LASTEXITCODE -ne 0) { throw "SQLite 恢复失败" }
    }
    # 2) projects + registry
    foreach ($rel in @("projects", "registry")) {
        $src = Join-Path $stage $rel
        if (Test-Path $src) {
            $dst = Join-Path $Root $rel
            if (Test-Path $dst) { Remove-Item -LiteralPath $dst -Recurse -Force }
            Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force
        }
    }
    Write-Host "restore OK from $Zip" -ForegroundColor Green
} finally {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
}
