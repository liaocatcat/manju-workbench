# Ensure the Manju Workbench backend is running and reachable.
#   powershell -File .\scripts\ensure.ps1
#   powershell -File .\scripts\ensure.ps1 -Restart
# Starts the backend via the Windows scheduled task "ManjuWorkbench"
# (pythonw.exe + scripts\run_server.py), so there is no console window and
# the server is not part of the caller's terminal/job tree.
param(
    [int]$Port = 8780,
    [switch]$Restart,
    [int]$WaitSeconds = 30
)
$ErrorActionPreference = "Continue"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root
$TaskName = "ManjuWorkbench"
$PythonW = Join-Path $Root ".venv\Scripts\pythonw.exe"
$Launcher = Join-Path $Root "scripts\run_server.py"
$WindowsPowerShell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"

function Test-Health {
    try {
        $r = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 3 -ErrorAction Stop
        return [bool]$r.ok
    } catch { return $false }
}

function Register-ManjuTask {
    $action = New-ScheduledTaskAction -Execute $PythonW -Argument "scripts\run_server.py" -WorkingDirectory $Root
    $trigger = New-ScheduledTaskTrigger -AtLogOn
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -Hidden
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description "Manju Workbench backend (127.0.0.1:8780, silent pythonw)" -Force | Out-Null
}

if (-not (Test-Path -LiteralPath $PythonW)) {
    Write-Host "缺少 .venv\Scripts\pythonw.exe；先运行 scripts\install.ps1" -ForegroundColor Red
    exit 1
}
if (-not (Test-Path -LiteralPath $Launcher)) {
    Write-Host "缺少 scripts\run_server.py" -ForegroundColor Red
    exit 1
}

if ($Restart) {
    & $WindowsPowerShell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "stop.ps1") -Port $Port | Out-Host
    Start-Sleep -Milliseconds 800
}
if (Test-Health) {
    Write-Host "already running: http://127.0.0.1:$Port" -ForegroundColor Green
    exit 0
}

# Re-register when the task is missing or still points at an old console launcher.
$needRegister = $true
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
    $action = @($task.Actions)[0]
    if ($action -and $action.Execute -eq $PythonW -and $action.Arguments -eq "scripts\run_server.py") {
        $needRegister = $false
    }
}
if ($needRegister) {
    Register-ManjuTask
} else {
    Enable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
}

Start-ScheduledTask -TaskName $TaskName
for ($i = 0; $i -lt ($WaitSeconds * 2); $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Health) {
        $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($conn) {
            Set-Content -Path (Join-Path $Root "data\manju.pid") -Value $conn.OwningProcess -Encoding UTF8
            Write-Host "started: http://127.0.0.1:$Port (pid=$($conn.OwningProcess), silent task)" -ForegroundColor Green
        } else {
            Write-Host "started: http://127.0.0.1:$Port" -ForegroundColor Green
        }
        exit 0
    }
}

Write-Host "backend did not become healthy within ${WaitSeconds}s; see logs\app.err.log" -ForegroundColor Red
Get-Content (Join-Path $Root "logs\app.err.log") -Tail 20 -ErrorAction SilentlyContinue
exit 1
