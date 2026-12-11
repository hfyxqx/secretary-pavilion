# Final rename helper: G:\intelligent-proxy -> G:\secretary-pavilion (and related items).
# Run this from OUTSIDE the agent session AFTER closing it (the session cwd is the repo).
# Notes:
#   - Keep this file ASCII-only; PowerShell 5.1 reads BOM-less scripts as ANSI.
#   - GitHub side: rename the repo yourself (web or `gh repo rename secretary-pavilion`),
#     or pass -RemoteUrl with the final clone URL.
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\rename-repo.ps1            # dry run
#   powershell -ExecutionPolicy Bypass -File scripts\rename-repo.ps1 -Apply     # do it
param(
  [switch]$Apply,
  [string]$NewName = 'secretary-pavilion',
  [string]$RemoteUrl = 'https://github.com/hfyxqx/secretary-pavilion.git'
)
$ErrorActionPreference = 'Stop'

$repo = Split-Path $PSScriptRoot -Parent
$parent = Split-Path $repo -Parent
$oldName = Split-Path $repo -Leaf
$target = Join-Path $parent $NewName

Write-Output "repo:   $repo"
Write-Output "target: $target"
Write-Output "mode:   $(if ($Apply) { 'APPLY' } else { 'DRY-RUN (pass -Apply to execute)' })"

if (-not $Apply) {
  Write-Output "Steps that would run:"
  Write-Output "  1. stop services (node scripts\launch.js --stop)"
  Write-Output "  2. require clean git status"
  Write-Output "  3. rename folder $oldName -> $NewName"
  Write-Output "  4. git remote set-url origin $RemoteUrl"
  Write-Output "  5. migrate Electron userData profiles"
  Write-Output "  6. rebuild desktop out + tsnet; remove old tsnet exe"
  Write-Output "  7. fix data\obsidian profile paths; refresh shortcuts"
  exit 0
}

if (Test-Path $target) { throw "Target already exists: $target" }
if ((git -C $repo status --porcelain)) { throw "Git working tree is not clean. Commit or stash first." }

# 1) stop services
$launch = Join-Path $repo 'scripts\launch.js'
if (Test-Path $launch) { node $launch --stop | Out-Null }

# 2) rename folder
Rename-Item -Path $repo -NewName $NewName
$repo = $target
Write-Output "renamed -> $repo"

# 3) remote
if ($RemoteUrl) {
  git -C $repo remote set-url origin $RemoteUrl
  Write-Output "remote -> $RemoteUrl"
}

# 4) Electron userData migration (localStorage lives here)
$appData = [Environment]::GetFolderPath('ApplicationData')
$profiles = @(
  @{ from = 'intelligent-proxy-desktop'; to = 'secretary-pavilion-desktop' },
  @{ from = 'xiaomo-admin'; to = 'secretary-pavilion-desktop' }
)
foreach ($p in $profiles) {
  $from = Join-Path $appData $p.from
  $to = Join-Path $appData $p.to
  if ((Test-Path $from) -and -not (Test-Path $to)) {
    Copy-Item -Path $from -Destination $to -Recurse -Force
    Write-Output "userData copied: $from -> $to"
  }
}

# 5) rebuild desktop and tsnet; remove old binary
Push-Location $repo
try {
  npm --prefix desktop run build | Out-Null
  node scripts/build-tsnet.js | Out-Null
} finally { Pop-Location }
$oldExe = Join-Path $repo 'tools\intelligent-proxy-tsnet.exe'
if (Test-Path $oldExe) { Remove-Item $oldExe -Force }

# 6) fix isolated Obsidian profile path in data\obsidian
$obsidianJson = Join-Path $repo 'data\obsidian\User\AppData\Roaming\obsidian\obsidian.json'
if (Test-Path $obsidianJson) {
  $oldPath = $repo.Replace($NewName, $oldName)
  $text = Get-Content -Raw -Path $obsidianJson
  $text = $text.Replace($oldPath, $repo)
  Set-Content -Path $obsidianJson -Value $text -Encoding UTF8
  Write-Output "obsidian profile path refreshed"
}

# 7) shortcuts (new launcher created; old lnk removed inside the script)
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repo 'scripts\create-shortcut.ps1') | Out-Null

Write-Output ""
Write-Output "Done. Next:"
Write-Output "  - rename the GitHub repo (gh repo rename $NewName) if not done"
Write-Output "  - start with the desktop shortcut or start-all.bat in $repo"
Write-Output "  - reopen this folder in your IDE and agent session (new path)"
