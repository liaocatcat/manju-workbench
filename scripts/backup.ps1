# Backup Manju Workbench data (projects + DB + registry + settings).
# Uses the SQLite online backup API so WAL contents are included consistently
# even while the service is running.
#   pwsh -File .\scripts\backup.ps1
#   pwsh -File .\scripts\backup.ps1 -Keep 20
param([int]$Keep = 10)
$ErrorActionPreference = "Stop"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

$vpy = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $vpy)) { throw "缺少 .venv；先运行 scripts\install.ps1" }

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupDir = Join-Path $Root "data\backups"
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
$stage = Join-Path $env:TEMP ("manju-backup-" + $stamp)
New-Item -ItemType Directory -Force -Path $stage | Out-Null
try {
    # 1) SQLite: safe online backup (captures WAL without stopping the app)
    $db = Join-Path $Root "data\workbench.db"
    if (Test-Path $db) {
        $dstDb = Join-Path $stage "data\workbench.db"
        New-Item -ItemType Directory -Force -Path (Split-Path $dstDb -Parent) | Out-Null
        & $vpy -c "import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); d=sqlite3.connect(sys.argv[2]); s.backup(d); d.close(); s.close()" $db $dstDb
        if ($LASTEXITCODE -ne 0) { throw "SQLite 备份失败（$db）" }
    }
    # 2) Files
    foreach ($rel in @("projects", "registry", "data\settings.json", ".env.ps1")) {
        $src = Join-Path $Root $rel
        if (Test-Path $src) {
            $dst = Join-Path $stage $rel
            New-Item -ItemType Directory -Force -Path (Split-Path $dst -Parent) | Out-Null
            Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force
        }
    }
    $meta = @{
        created_at = (Get-Date).ToString("o")
        root = $Root
        app_version = "0.1.0"
        db_backup = "sqlite3 online backup API"
        files = @("projects", "registry", "data/settings.json", ".env.ps1")
    } | ConvertTo-Json -Depth 4
    Set-Content -Path (Join-Path $stage "backup-meta.json") -Value $meta -Encoding UTF8

    $zip = Join-Path $backupDir ("manju-backup-$stamp.zip")
    Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $zip -Force
    Write-Host "backup: $zip ($([math]::Round((Get-Item $zip).Length/1MB,2)) MB)"
    Get-ChildItem $backupDir -Filter "manju-backup-*.zip" | Sort-Object LastWriteTime -Descending |
        Select-Object -Skip $Keep | Remove-Item -Force
} finally {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
}
