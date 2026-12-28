# Stop Manju Workbench background instance.
param([int]$Port = 0)
$ErrorActionPreference = "Continue"
$Root = Split-Path $PSScriptRoot -Parent
$pidFile = Join-Path $Root "data\manju.pid"

# Stop the silent scheduled task first (pythonw), then any listener/pid file.
try { Stop-ScheduledTask -TaskName "ManjuWorkbench" -ErrorAction SilentlyContinue } catch { }

$hostAddr = if ($env:MANJU_HOST) { $env:MANJU_HOST } else { "127.0.0.1" }
$port = if ($Port -gt 0) { $Port } elseif ($env:MANJU_PORT) { [int]$env:MANJU_PORT } else { 8780 }

function Stop-Listener([int]$p) {
    $stopped = $false
    try {
        $conns = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction Stop
        foreach ($conn in $conns) {
            $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
            if ($proc) {
                Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
                Write-Host "stopped listener pid=$($proc.Id) on port $p"
                $stopped = $true
            }
        }
    } catch { }
    return $stopped
}

$stopped = $false
if (Test-Path $pidFile) {
    $procId = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($procId -and ($procId -match '^\d+$')) {
        $p = Get-Process -Id ([int]$procId) -ErrorAction SilentlyContinue
        if ($p) {
            Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
            Write-Host "stopped launcher pid=$($p.Id)"
            $stopped = $true
        }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}
# The venv python launcher may spawn a child that actually owns the port; always
# check the listener as well.
if (Stop-Listener $port) { $stopped = $true }
if (-not $stopped) { Write-Host "no running instance found" }
