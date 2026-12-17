# Prepare an isolated Obsidian instance for this project (app copy + private profile + vault).
# Fully separated from the system-installed Obsidian, %APPDATA%\obsidian and existing vaults.
# The project always runs its own copy under tools\obsidian. If that copy is already
# present it is reused; otherwise the script auto-detects an installed Obsidian, or
# copies from an explicit -AppSource directory.
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\setup-obsidian.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\setup-obsidian.ps1 -AppSource "<path-to-Obsidian>" -Force
# NOTE: keep this file ASCII-only; PowerShell 5.1 reads BOM-less scripts as ANSI.
param(
  [string]$AppSource = '',
  [switch]$Force
)
$ErrorActionPreference = 'Stop'

$repo = Split-Path $PSScriptRoot -Parent
$appDest = Join-Path $repo 'tools\obsidian'
$profileRoot = Join-Path $repo 'data\obsidian\User'
$vaultPath = Join-Path $repo 'data\wiki'

function Test-ObsidianDir {
  param([string]$Dir)
  if ([string]::IsNullOrWhiteSpace($Dir)) { return $false }
  return (Test-Path -LiteralPath (Join-Path $Dir 'Obsidian.exe') -PathType Leaf)
}

function Find-ObsidianSource {
  $candidates = New-Object System.Collections.Generic.List[string]

  # 1) App Paths registry entries
  foreach ($rp in @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\Obsidian.exe',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths\Obsidian.exe'
  )) {
    try {
      if (Test-Path -LiteralPath $rp) {
        $exe = [string](Get-Item -LiteralPath $rp).GetValue('')
        $exe = [Environment]::ExpandEnvironmentVariables($exe).Trim('"')
        if ($exe -and (Test-Path -LiteralPath $exe -PathType Leaf)) {
          $candidates.Add((Split-Path -Parent $exe))
        }
      }
    } catch { }
  }

  # 2) Uninstall registry entries
  foreach ($root in @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )) {
    $items = Get-ItemProperty -Path $root -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Obsidian*' }
    foreach ($it in $items) {
      if ($it.InstallLocation) { $candidates.Add([string]$it.InstallLocation) }
      if ($it.DisplayIcon) {
        $icon = [Environment]::ExpandEnvironmentVariables([string]$it.DisplayIcon).Trim('"')
        $icon = ($icon -split ',')[0].Trim('"')
        if ($icon -match '\.exe$') { $candidates.Add((Split-Path -Parent $icon)) }
      }
    }
  }

  # 3) Common install locations
  if ($env:LOCALAPPDATA) {
    $candidates.Add((Join-Path $env:LOCALAPPDATA 'Obsidian'))
    $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\Obsidian'))
  }
  if ($env:ProgramFiles) { $candidates.Add((Join-Path $env:ProgramFiles 'Obsidian')) }
  if (${env:ProgramFiles(x86)}) { $candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'Obsidian')) }

  foreach ($c in $candidates) {
    if (Test-ObsidianDir $c) { return $c }
  }
  return ''
}

# 1) Ensure the project's own app copy (skip uninstaller to avoid touching the source install).
#    Reuse tools\obsidian whenever it already exists; never require a fixed drive/path.
$destExe = Join-Path $appDest 'Obsidian.exe'
if ($Force -or -not (Test-Path -LiteralPath $destExe -PathType Leaf)) {
  $source = ''
  if ($AppSource) {
    if (-not (Test-Path -LiteralPath $AppSource -PathType Container)) { throw "AppSource directory not found: $AppSource" }
    $source = (Resolve-Path -LiteralPath $AppSource).Path
    if (-not (Test-ObsidianDir $source)) { throw "Obsidian.exe not found in AppSource: $source" }
  } else {
    $source = Find-ObsidianSource
    if (-not $source) {
      throw "Obsidian.exe not found. Put a portable Obsidian copy (with Obsidian.exe) at $appDest, install Obsidian, or pass -AppSource <dir>."
    }
  }
  $sameDir = $false
  try { $sameDir = ((Resolve-Path -LiteralPath $source).Path.TrimEnd('\') -ieq $appDest.TrimEnd('\')) } catch { }
  if (-not $sameDir) {
    New-Item -ItemType Directory -Force -Path $appDest | Out-Null
    robocopy $source $appDest /E /XF 'Uninstall Obsidian.exe' /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copy failed (robocopy exit $LASTEXITCODE)" }
    if (-not (Test-ObsidianDir $appDest)) { throw "Obsidian.exe missing after copy: $appDest" }
    Write-Output "Copied Obsidian app: $source -> $appDest"
  } else {
    Write-Output "Using project Obsidian copy: $appDest"
  }
} else {
  Write-Output "Using project Obsidian copy: $appDest (pass -Force to refresh/upgrade)"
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
