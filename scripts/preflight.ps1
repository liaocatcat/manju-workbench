# Preflight checks for Manju Workbench (no writes, no GPU jobs).
#   pwsh -File .\scripts\preflight.ps1
#   pwsh -File .\scripts\preflight.ps1 -SkipNetwork
param([switch]$SkipNetwork)
$ErrorActionPreference = "Continue"
$Root = Split-Path $PSScriptRoot -Parent
Set-Location $Root

$results = New-Object System.Collections.Generic.List[object]
function Add-Check([string]$Name, [string]$Status, [string]$Detail) {
    $results.Add([pscustomobject]@{ Name = $Name; Status = $Status; Detail = $Detail })
}

$vpy = Join-Path $Root ".venv\Scripts\python.exe"
if (Test-Path $vpy) {
    Add-Check "venv" "OK" $vpy
    $ver = & $vpy -c "import sys; print('.'.join(map(str, sys.version_info[:3])))" 2>$null
    if ($LASTEXITCODE -eq 0) { Add-Check "python" "OK" $ver } else { Add-Check "python" "FAIL" "无法执行" }
    $mods = & $vpy -c "import importlib.util as u; mods=['fastapi','uvicorn','httpx','pydantic','PIL','pytest']; print(' '.join(m for m in mods if u.find_spec(m) is None))" 2>$null
    if ([string]::IsNullOrWhiteSpace($mods)) { Add-Check "python-deps" "OK" "fastapi/uvicorn/httpx/pydantic/PIL/pytest" }
    else { Add-Check "python-deps" "FAIL" "缺少: $mods" }
} else {
    Add-Check "venv" "FAIL" "缺少 .venv；运行 scripts\install.ps1"
}

$regOut = & $vpy (Join-Path $Root "scripts\validate_registry.py") --json 2>$null
if ($LASTEXITCODE -eq 0) {
    try {
        $reg = $regOut | ConvertFrom-Json
        Add-Check "registry" "OK" ("models={0} styles={1} recipes={2} templates={3} rules={4}" -f $reg.counts.models, $reg.counts.styles, $reg.counts.recipes, $reg.counts.templates, $reg.counts.rules)
    } catch { Add-Check "registry" "WARN" "已通过但输出不可解析" }
} else {
    Add-Check "registry" "FAIL" "validate_registry.py 失败；先运行 scripts\validate_registry.py"
}

$db = Join-Path $Root "data\workbench.db"
if (Test-Path $db) { Add-Check "database" "OK" ("{0:N2} MB" -f ((Get-Item $db).Length / 1MB)) }
else { Add-Check "database" "WARN" "尚未初始化（首次启动会建库）" }

$webDist = Join-Path $Root "web\dist\index.html"
if (Test-Path $webDist) { Add-Check "web-dist" "OK" (Join-Path $Root "web\dist") }
else { Add-Check "web-dist" "WARN" "web/dist 未构建（cd web; npm run build）" }

Add-Check "auth" "OK" "本地免鉴权（127.0.0.1 单用户，无需 token）"

try {
    $u = Get-PSDrive -Name ($Root.Substring(0,1)) -ErrorAction Stop
    $freeGb = [math]::Round($u.Free / 1GB, 1)
    if ($freeGb -ge 50) { Add-Check "disk" "OK" ("{0} GB free on {1}:" -f $freeGb, $u.Name) }
    else { Add-Check "disk" "WARN" ("{0} GB free on {1}: (<50GB)" -f $freeGb, $u.Name) }
} catch { Add-Check "disk" "WARN" "无法读取磁盘信息" }

$ff = Get-Command ffmpeg -ErrorAction SilentlyContinue
if ($ff) { Add-Check "ffmpeg" "OK" $ff.Source } else { Add-Check "ffmpeg" "WARN" "PATH 中未找到 ffmpeg（成片阶段需要）" }

$running = $false
try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:8780/api/health" -TimeoutSec 2 -ErrorAction Stop
    if ($h.ok) { $running = $true }
} catch { }
if ($running) { Add-Check "port-8780" "OK" "已有实例在运行（http://127.0.0.1:8780）" }
else {
    $busy = Get-NetTCPConnection -LocalPort 8780 -State Listen -ErrorAction SilentlyContinue
    if ($busy) { Add-Check "port-8780" "WARN" "端口被其他进程占用" } else { Add-Check "port-8780" "OK" "空闲" }
}

if (-not $SkipNetwork) {
    $comfyUrl = if ($env:COMFY_URL) { $env:COMFY_URL.TrimEnd("/") } else { "http://127.0.0.1:8188" }
    try {
        $r = Invoke-RestMethod -Uri "$comfyUrl/system_stats" -TimeoutSec 3 -ErrorAction Stop
        $ver = $r.system.comfyui_version
        $dev = ($r.devices | ForEach-Object { $_.name }) -join ", "
        Add-Check "comfyui" "OK" ("{0} {1} [{2}]" -f $comfyUrl, $ver, $dev)
    } catch { Add-Check "comfyui" "WARN" ("{0} 不可达（出图/视频前需启动 ComfyUI）" -f $comfyUrl) }

    $telaUrl = if ($env:TELA_SERVE_URL) { $env:TELA_SERVE_URL.TrimEnd("/") } else { "http://127.0.0.1:8765" }
    try {
        $r = Invoke-RestMethod -Uri "$telaUrl/health" -TimeoutSec 2 -ErrorAction Stop
        Add-Check "tela" "OK" $telaUrl
    } catch { Add-Check "tela" "WARN" "未运行（后置可选；tela 档暂不可用）" }
}

$results | Format-Table -AutoSize
$fail = @($results | Where-Object { $_.Status -eq "FAIL" }).Count
if ($fail -gt 0) { Write-Host "preflight: $fail FAIL" -ForegroundColor Red; exit 1 }
Write-Host "preflight: OK" -ForegroundColor Green
exit 0
