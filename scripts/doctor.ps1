# Doctor: use the live /api/doctor when the service is running, else run
# preflight + registry validation locally.
#   pwsh -File .\scripts\doctor.ps1
#   pwsh -File .\scripts\doctor.ps1 -Local
param([switch]$Local)
$ErrorActionPreference = "Continue"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

function Show-Local {
    & pwsh -NoProfile -File (Join-Path $PSScriptRoot "preflight.ps1")
}

if (-not $Local) {
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:8780/api/health" -TimeoutSec 2 -ErrorAction Stop
        if ($h.ok) {
            # local single-user mode: no token/auth required
            $doc = Invoke-RestMethod -Uri "http://127.0.0.1:8780/api/doctor" -TimeoutSec 8
            $doc.data.checks | ForEach-Object {
                $detail = $_.detail
                if ($detail -isnot [string]) { $detail = ($detail | ConvertTo-Json -Compress -Depth 3) }
                [pscustomobject]@{ Name = $_.name; Ok = $_.ok; Detail = $detail }
            } | Format-Table -AutoSize -Wrap
            if ($doc.data.ok) { Write-Host "doctor: OK" -ForegroundColor Green; exit 0 }
            else { Write-Host "doctor: WARN/FAIL (见上表；comfyui 离线不阻塞计划阶段)" -ForegroundColor Yellow; exit 0 }
        }
    } catch { }
}
Show-Local
