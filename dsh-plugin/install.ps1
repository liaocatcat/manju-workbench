#Requires -Version 5.1
<#
.SYNOPSIS
  dsh-manju-workbench（漫剧工坊 DSH 插件）安装辅助：预检 / 备份 profile / 查看状态 / 应急回滚。

.DESCRIPTION
  推荐安装方式（DSH 0.3.0-rc.1+，官方推荐，本脚本不替代）：
    1) 在 DSH 会话里调用 plugin_manager：
         action   = install_bundle
         target   = <本 dsh-plugin 目录的绝对路径>
    2) 或 DSH 设置 → 插件 → Add plugin，选择本目录。
  安装后由 plugin_manager 负责写 profile 依赖/选择 bundle/热加载；本地目录会被 pnpm link。

  本脚本 **不会** 直接安装插件，也 **不会** 常规修改 profile 的 package.json / cordis.patch.yml。
  它只做：
    Check    （默认）预检插件文件、语法、8780 健康，并打印安装/卸载步骤；
    Backup   安装前备份 profile 的 package.json / cordis.patch.yml / pnpm-lock.yaml / pnpm-workspace.yaml；
    Status   查看 profile 里 dsh-manju-workbench 的依赖、bundles 选择、node_modules 链接与已有备份；
    Rollback 应急回滚（仅当 plugin_manager remove_bundle 失败时）：用备份恢复 profile 清单，之后重启 DSH。

.PARAMETER Mode
  Check | Backup | Status | Rollback，默认 Check。

.PARAMETER ProfileDir
  DSH profile 目录。默认取 $env:DSH_PROFILE_DIR；没有则用 %USERPROFILE%\.dsh\profiles\desktop。
  如果你的 DSH profile 在别处，请显式传 -ProfileDir "<profile 目录>"。

.PARAMETER BackupPath
  Rollback 用：Backup 模式生成的备份目录路径（.bak-dsh-manju-<时间戳>）。

.PARAMETER WorkbenchUrl
  工坊地址，默认 http://127.0.0.1:8780。

.EXAMPLE
  pwsh -File install.ps1 -Mode Check
  pwsh -File install.ps1 -Mode Backup
  pwsh -File install.ps1 -Mode Status
  pwsh -File install.ps1 -Mode Rollback -BackupPath "<profile 目录>\.bak-dsh-manju-<时间戳>"
#>
param(
  [ValidateSet('Check', 'Backup', 'Status', 'Rollback')]
  [string]$Mode = 'Check',
  [string]$ProfileDir = $(if ($env:DSH_PROFILE_DIR) { $env:DSH_PROFILE_DIR } else { Join-Path $env:USERPROFILE '.dsh\profiles\desktop' }),
  [string]$BackupPath = '',
  [string]$WorkbenchUrl = 'http://127.0.0.1:8780'
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$PluginDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PkgName = 'dsh-manju-workbench'
$RowId = 'manju-workbench'
$BackupPrefix = '.bak-dsh-manju-'

function Write-Step([string]$Text) { Write-Host "==> $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host "  [ok] $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host "  [warn] $Text" -ForegroundColor Yellow }
function Write-Err([string]$Text) { Write-Host "  [fail] $Text" -ForegroundColor Red }

function Get-ProfileManifest {
  $file = Join-Path $ProfileDir 'package.json'
  if (-not (Test-Path -LiteralPath $file)) { return $null }
  try { return (Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

function Show-NextSteps {
  Write-Host ''
  Write-Host '推荐安装（任选其一，均不改 profile 源文件）：' -ForegroundColor White
  Write-Host "  A) DSH 会话：plugin_manager action=install_bundle target=`"$PluginDir`""
  Write-Host '  B) DSH 设置 → 插件 → Add plugin → 选择本目录'
  Write-Host '  （纯 JS、零依赖、无 install 脚本；无需 approvedBuilds；安装后立即热加载，无需重启）'
  Write-Host ''
  Write-Host '验证：' -ForegroundColor White
  Write-Host '  - plugin_manager action=list_plugins → 行 manju-workbench / row fiberPhase=active'
  Write-Host '  - cordis_inspect Tool.listTools → 出现 60 个 mw_* 工具；新会话可加载 manju-workbench 技能'
  Write-Host '  - 新会话直接说「看一下漫剧工坊状态」，应调用 mw_status'
  Write-Host ''
  Write-Host '卸载 / 回滚：' -ForegroundColor White
  Write-Host "  正常卸载：plugin_manager action=remove_bundle target=$PkgName"
  Write-Host '    （移除 link 依赖 + 取消 bundle 选择；mw_* 工具与技能随之消失；工坊 8780 独立不受影响）'
  Write-Host "  应急回滚（remove_bundle 失败时）：pwsh -File `"$PSCommandPath`" -Mode Rollback -BackupPath <备份目录>"
  Write-Host '    然后用备份恢复 package.json / cordis.patch.yml / pnpm-lock.yaml，再重启 DSH 核对。'
}

function Invoke-Check {
  Write-Step "预检插件目录：$PluginDir"
  $required = @(
    'package.json',
    'cordis.patch.yml',
    'lib\index.js',
    'skills\manju-workbench\SKILL.md',
    'locale\zh.json',
    'locale\en.json',
    'icon.svg',
    'README.md',
    'test\mock-ctx.test.mjs'
  )
  $missing = @()
  foreach ($rel in $required) {
    if (Test-Path -LiteralPath (Join-Path $PluginDir $rel)) { Write-Ok "存在 $rel" } else { Write-Err "缺少 $rel"; $missing += $rel }
  }

  $pkgFile = Join-Path $PluginDir 'package.json'
  if (Test-Path -LiteralPath $pkgFile) {
    try {
      $pkg = Get-Content -LiteralPath $pkgFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($pkg.name -eq $PkgName) { Write-Ok "package.json name=$($pkg.name) version=$($pkg.version)" } else { Write-Err "package.json name 应为 $PkgName，实际：$($pkg.name)" }
      if ($pkg.engines -and $pkg.engines.dsh) { Write-Ok "engines.dsh=$($pkg.engines.dsh)" } else { Write-Warn 'engines.dsh 未声明（安装时不校验 DSH 版本）' }
      if ($pkg.dsh -and $pkg.dsh.bundle -and $pkg.dsh.bundle.patch) { Write-Ok "dsh.bundle.patch=$($pkg.dsh.bundle.patch)" } else { Write-Err '缺少 dsh.bundle.patch' }
      if ($pkg.license) { Write-Ok "license=$($pkg.license)" } else { Write-Warn 'package.json 未声明 license（仓库根 LICENSE 为 MITNC-1.0）' }
    } catch {
      Write-Err "package.json 解析失败：$($_.Exception.Message)"
    }
  }

  $patchFile = Join-Path $PluginDir 'cordis.patch.yml'
  if (Test-Path -LiteralPath $patchFile) {
    $patch = Get-Content -LiteralPath $patchFile -Raw -Encoding UTF8
    if ($patch -match 'id:\s*manju-workbench' -and $patch -match 'name:\s*dsh-manju-workbench') { Write-Ok 'cordis.patch.yml 已声明 manju-workbench 行' } else { Write-Err 'cordis.patch.yml 缺少 manju-workbench 行' }
    if ($patch -match 'workbenchUrl') { Write-Ok 'cordis.patch.yml 含 workbenchUrl' } else { Write-Warn 'cordis.patch.yml 未写 workbenchUrl（将用代码默认 8780）' }
    if ($patch -match 'tokenFile|X-Manju-Token') { Write-Warn 'cordis.patch.yml 出现 token 相关配置（当前工坊免鉴权，应删除）' } else { Write-Ok 'cordis.patch.yml 无 token 配置（免鉴权）' }
  }

  $node = Get-Command node -ErrorAction SilentlyContinue
  if ($node) {
    & node --check (Join-Path $PluginDir 'lib\index.js') 2>$null
    if ($LASTEXITCODE -eq 0) { Write-Ok 'node --check lib/index.js 通过' } else { Write-Err 'lib/index.js 语法检查失败' }
    & node --check (Join-Path $PluginDir 'test\mock-ctx.test.mjs') 2>$null
    if ($LASTEXITCODE -eq 0) { Write-Ok 'node --check test/mock-ctx.test.mjs 通过' } else { Write-Err 'test 语法检查失败' }
  } else {
    Write-Warn 'PATH 中无 node，跳过语法检查（DSH 运行时自带 Node，不影响插件加载）'
  }

  Write-Step "探测工坊 $WorkbenchUrl"
  try {
    $health = Invoke-WebRequest -Uri ($WorkbenchUrl.TrimEnd('/') + '/api/health') -UseBasicParsing -TimeoutSec 5
    if ($health.StatusCode -eq 200) { Write-Ok "工坊在线（HTTP 200）：$($health.Content)" } else { Write-Warn "工坊返回 HTTP $($health.StatusCode)" }
  } catch {
    Write-Warn "工坊不可达（$($_.Exception.Message)）；插件仍可安装，但 mw_* 调用会返回 E_WORKBENCH_UNREACHABLE，直到 8780 启动"
  }

  Write-Step "检查 profile：$ProfileDir"
  if (-not (Test-Path -LiteralPath $ProfileDir)) {
    Write-Warn "profile 目录不存在：$ProfileDir（可显式 -ProfileDir 指定）"
  } else {
    $manifest = Get-ProfileManifest
    if ($manifest) {
      $dep = $null
      if ($manifest.dependencies) { $dep = $manifest.dependencies.$PkgName }
      if ($dep) { Write-Ok "已安装依赖：$PkgName = $dep" } else { Write-Warn "profile 尚未安装 $PkgName（待 install_bundle）" }
      $bundles = @()
      if ($manifest.dsh -and $manifest.dsh.profile -and $manifest.dsh.profile.bundles) { $bundles = @($manifest.dsh.profile.bundles) }
      if ($bundles -contains $PkgName) { Write-Ok "bundle 已选中：$PkgName" } else { Write-Warn "bundle 未选中：$PkgName（安装时会自动选中）" }
      $link = Join-Path $ProfileDir "node_modules\$PkgName"
      if (Test-Path -LiteralPath $link) { Write-Ok "node_modules 链接存在：$link" } else { Write-Warn "node_modules 链接不存在：$link" }
    } else {
      Write-Warn 'profile package.json 不存在或无法解析'
    }
    $backups = @(Get-ChildItem -LiteralPath $ProfileDir -Directory -Filter ($BackupPrefix + '*') -ErrorAction SilentlyContinue | Sort-Object Name)
    if ($backups.Count -gt 0) {
      Write-Ok "已有备份目录 $($backups.Count) 个（最新：$($backups[-1].Name)）"
    } else {
      Write-Warn "尚无 $BackupPrefix* 备份；安装前建议先运行：pwsh -File install.ps1 -Mode Backup -ProfileDir ..."
    }
  }

  if ($missing.Count -gt 0) {
    Write-Err "预检未通过：缺少 $($missing -join ', ')"
    exit 1
  }
  Write-Host ''
  Write-Ok '预检通过'
  Show-NextSteps
  exit 0
}

function Invoke-Backup {
  if (-not (Test-Path -LiteralPath $ProfileDir)) {
    Write-Err "profile 目录不存在：$ProfileDir"
    exit 1
  }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $dest = Join-Path $ProfileDir ($BackupPrefix + $stamp)
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  $copied = @()
  foreach ($name in @('package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml')) {
    $src = Join-Path $ProfileDir $name
    if (Test-Path -LiteralPath $src) {
      Copy-Item -LiteralPath $src -Destination (Join-Path $dest $name) -Force
      $copied += $name
    }
  }
  if ($copied.Count -eq 0) {
    Write-Err 'profile 中未找到可备份的清单文件'
    exit 1
  }
  $manifest = [ordered]@{
    created_at = (Get-Date).ToString('o')
    profile_dir = $ProfileDir
    plugin = $PkgName
    copied = $copied
    note = 'install_bundle 前的官方清单备份；应急回滚使用 install.ps1 -Mode Rollback -BackupPath <本目录>'
  }
  $manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $dest 'backup-manifest.json') -Encoding UTF8
  Write-Ok "已备份：$($copied -join ', ')"
  Write-Host "  备份目录：$dest"
  Write-Host "  回滚命令：pwsh -File `"$PSCommandPath`" -Mode Rollback -BackupPath `"$dest`""
  exit 0
}

function Invoke-Status {
  Write-Step "查看 profile：$ProfileDir"
  if (-not (Test-Path -LiteralPath $ProfileDir)) {
    Write-Err "profile 目录不存在：$ProfileDir"
    exit 1
  }
  $manifest = Get-ProfileManifest
  if (-not $manifest) {
    Write-Err 'profile package.json 不存在或无法解析'
    exit 1
  }
  $dep = $null
  if ($manifest.dependencies) { $dep = $manifest.dependencies.$PkgName }
  if ($dep) { Write-Ok "依赖：$PkgName = $dep" } else { Write-Warn "未安装依赖：$PkgName" }
  $bundles = @()
  if ($manifest.dsh -and $manifest.dsh.profile -and $manifest.dsh.profile.bundles) { $bundles = @($manifest.dsh.profile.bundles) }
  if ($bundles -contains $PkgName) { Write-Ok "bundle 已选中：$PkgName" } else { Write-Warn "bundle 未选中：$PkgName" }
  $link = Join-Path $ProfileDir "node_modules\$PkgName"
  if (Test-Path -LiteralPath $link) {
    $item = Get-Item -LiteralPath $link
    $target = ''
    try { $target = $item.Target } catch { }
    Write-Ok "node_modules 链接：$link -> $target"
  } else {
    Write-Warn "node_modules 链接不存在：$link"
  }
  $backups = @(Get-ChildItem -LiteralPath $ProfileDir -Directory -Filter ($BackupPrefix + '*') -ErrorAction SilentlyContinue | Sort-Object Name)
  if ($backups.Count -gt 0) {
    Write-Ok "备份目录（$($backups.Count)）："
    foreach ($b in $backups) { Write-Host "  - $($b.FullName)" }
  } else {
    Write-Warn "无 $BackupPrefix* 备份"
  }
  Write-Host ''
  Write-Host '运行中状态请以 plugin_manager list_plugins / list_bundles 为准（row fiberPhase=active 为已生效）。'
  exit 0
}

function Invoke-Rollback {
  if (-not $BackupPath) {
    $latest = Get-ChildItem -LiteralPath $ProfileDir -Directory -Filter ($BackupPrefix + '*') -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
    if ($latest) { $BackupPath = $latest.FullName }
  }
  if (-not $BackupPath -or -not (Test-Path -LiteralPath $BackupPath)) {
    Write-Err "找不到备份目录（-BackupPath）：$BackupPath"
    exit 1
  }
  $srcPkg = Join-Path $BackupPath 'package.json'
  $srcPatch = Join-Path $BackupPath 'cordis.patch.yml'
  if (-not (Test-Path -LiteralPath $srcPkg)) { Write-Err "备份缺少 package.json：$BackupPath"; exit 1 }
  Write-Warn '应急回滚：将用备份覆盖 profile 清单（仅建议在 plugin_manager remove_bundle 失败时使用）。'
  Write-Host "  备份：$BackupPath"
  Write-Host "  profile：$ProfileDir"
  Copy-Item -LiteralPath $srcPkg -Destination (Join-Path $ProfileDir 'package.json') -Force
  Write-Ok '已恢复 package.json'
  if (Test-Path -LiteralPath $srcPatch) {
    Copy-Item -LiteralPath $srcPatch -Destination (Join-Path $ProfileDir 'cordis.patch.yml') -Force
    Write-Ok '已恢复 cordis.patch.yml'
  }
  $srcLock = Join-Path $BackupPath 'pnpm-lock.yaml'
  if (Test-Path -LiteralPath $srcLock) {
    Copy-Item -LiteralPath $srcLock -Destination (Join-Path $ProfileDir 'pnpm-lock.yaml') -Force
    Write-Ok '已恢复 pnpm-lock.yaml'
  }
  $link = Join-Path $ProfileDir "node_modules\$PkgName"
  if (Test-Path -LiteralPath $link) {
    Write-Warn "node_modules 链接仍存在：$link"
    Write-Host '  确认已不在 bundles 后，可手动删除该链接：Remove-Item -LiteralPath "' + $link + '" -Force'
  }
  Write-Host ''
  Write-Host '请完全退出并重启 DSH，然后：plugin_manager list_plugins / list_bundles 确认无 manju-workbench 行与依赖；' -ForegroundColor Yellow
  Write-Host '工坊 8780 独立运行，不受影响。' -ForegroundColor Yellow
  exit 0
}

Write-Host "dsh-manju-workbench install helper | mode=$Mode | profile=$ProfileDir" -ForegroundColor DarkGray
switch ($Mode) {
  'Check' { Invoke-Check }
  'Backup' { Invoke-Backup }
  'Status' { Invoke-Status }
  'Rollback' { Invoke-Rollback }
}
