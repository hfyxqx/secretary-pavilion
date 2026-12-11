# Prepare an isolated Obsidian instance for this project (app copy + private profile + vault).
# Fully separated from the system-installed Obsidian, %APPDATA%\obsidian and existing vaults.
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\setup-obsidian.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\setup-obsidian.ps1 -AppSource "D:\obsidian" -Force
# NOTE: keep this file ASCII-only; PowerShell 5.1 reads BOM-less scripts as ANSI.
param(
  [string]$AppSource = 'D:\obsidian',
  [switch]$Force
)
$ErrorActionPreference = 'Stop'

$repo = Split-Path $PSScriptRoot -Parent
$appDest = Join-Path $repo 'tools\obsidian'
$profileRoot = Join-Path $repo 'data\obsidian\User'
$vaultPath = Join-Path $repo 'data\wiki'

# 1) Copy app files (skip uninstaller to avoid touching the source install)
if (-not (Test-Path (Join-Path $AppSource 'Obsidian.exe'))) { throw "Obsidian.exe not found: $AppSource" }
if ($Force -or -not (Test-Path (Join-Path $appDest 'Obsidian.exe'))) {
  New-Item -ItemType Directory -Force -Path $appDest | Out-Null
  robocopy $AppSource $appDest /E /XF 'Uninstall Obsidian.exe' /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Copy failed (robocopy exit $LASTEXITCODE)" }
} else {
  Write-Output "App copy already exists: $appDest (use -Force to refresh/upgrade)"
}

# 2) Private profile skeleton (USERPROFILE/APPDATA/TEMP will be redirected here by the launcher)
$dirs = @(
  (Join-Path $profileRoot 'AppData\Roaming'),
  (Join-Path $profileRoot 'AppData\Local'),
  (Join-Path $profileRoot 'Documents'),
  (Join-Path $profileRoot 'Temp')
)
foreach ($d in $dirs) { New-Item -ItemType Directory -Force -Path $d | Out-Null }

# 3) Seed obsidian.json: register only this project's vault
$obsidianDir = Join-Path $profileRoot 'AppData\Roaming\obsidian'
New-Item -ItemType Directory -Force -Path $obsidianDir | Out-Null
$jsonFile = Join-Path $obsidianDir 'obsidian.json'
if (-not (Test-Path $jsonFile)) {
  $id = -join (1..16 | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) })
  $entry = @{
    path = $vaultPath
    ts   = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    open = $true
  }
  # Write UTF-8 WITHOUT BOM: Obsidian's JSON.parse rejects a leading BOM and treats the profile as empty.
  $json = @{ vaults = @{ $id = $entry } } | ConvertTo-Json -Depth 6
  [IO.File]::WriteAllText($jsonFile, $json, (New-Object System.Text.UTF8Encoding($false)))
  Write-Output "Vault registration written: $jsonFile"
} else {
  Write-Output "obsidian.json already exists, left untouched: $jsonFile"
}

Write-Output "Isolated Obsidian ready"
Write-Output "  app:     $appDest"
Write-Output "  profile: $profileRoot"
Write-Output "  vault:   $vaultPath"
Write-Output "Launch via scripts\open-vault.bat"
