#Requires -Version 5.1
<#
.SYNOPSIS
  安装 Codex Fingerprint Guard 到当前用户的 Codex。

.DESCRIPTION
  把当前仓库目录注册为本地 Codex marketplace，安装插件，然后提示重启 Codex
  和信任 hooks。不会修改 Codex 的 model_provider 或 auth.json。

.PARAMETER SkipNpm
  不自动运行 npm ci（例如你已手动安装依赖，或当前离线）。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
#>
[CmdletBinding()]
param(
  [switch]$SkipNpm
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$manifest = Join-Path $root '.codex-plugin\plugin.json'
if (-not (Test-Path -LiteralPath $manifest)) {
  throw "找不到插件清单：$manifest。请在仓库根目录的 scripts 目录下运行本脚本。"
}

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) { throw '需要 Node.js 22 或更高版本（当前找不到 node）。' }
$nodeMajor = (& node -p "process.versions.node.split('.')[0]").Trim()
if ([int]$nodeMajor -lt 22) { throw "需要 Node.js 22 或更高版本，当前是 $(& node --version)。" }

if (-not $SkipNpm -and -not (Test-Path -LiteralPath (Join-Path $root 'node_modules\lmfpd-sdk\package.json'))) {
  Write-Host '安装依赖（npm ci）...'
  Push-Location $root
  try {
    & npm ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci 失败（exit $LASTEXITCODE）。请检查网络后重试。" }
  } finally {
    Pop-Location
  }
}

$codex = $null
$binRoot = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin'
if (Test-Path -LiteralPath $binRoot) {
  $codex = Get-ChildItem $binRoot -Recurse -Filter codex.exe -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $codex) {
  $cmd = Get-Command codex -ErrorAction SilentlyContinue
  if ($cmd) { $codex = $cmd.Source }
}
if (-not $codex) {
  throw '找不到 Codex CLI。请先启动一次 Codex 桌面版，或把独立安装的 codex 加入 PATH。'
}

Write-Host "Codex: $codex"
Write-Host '1/2 添加本地 marketplace...'
& $codex plugin marketplace add $root --json
if ($LASTEXITCODE -ne 0) { throw "plugin marketplace add 失败（exit $LASTEXITCODE）" }

Write-Host '2/2 安装 codex-fingerprint-guard...'
& $codex plugin add codex-fingerprint-guard@codex-fingerprint-guard --json
if ($LASTEXITCODE -ne 0) { throw "plugin add 失败（exit $LASTEXITCODE）" }

Write-Host ''
Write-Host '安装完成。接下来：'
Write-Host '  1. 完全退出并重新打开 Codex（只关窗口不算，后台 app-server 会继续用旧状态）；'
Write-Host '  2. 在 Codex 的 hooks 审核提示或 设置 → Hooks 里信任 Codex Fingerprint Guard；'
Write-Host '  3. 新开一个聊天，再发消息（旧聊天可能仍用旧配置/旧提供方）。'
Write-Host ''
Write-Host '卸载：codex plugin remove codex-fingerprint-guard@codex-fingerprint-guard'
Write-Host '      codex plugin marketplace remove codex-fingerprint-guard'
