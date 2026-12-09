function Chars([int[]]$codes) {
  $s = ''
  foreach ($c in $codes) { $s = $s + [char]$c }
  return $s
}

$name = (Chars @(0x4EE3, 0x7406, 0x00B7, 0x5C0F, 0x58A8)) + '.lnk'
$oldName = (Chars @(0x4EE3, 0x7406, 0x5C0F, 0x58A8)) + '.lnk'
$desktop = [Environment]::GetFolderPath('Desktop')
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut((Join-Path $desktop $name))
$sc.TargetPath = 'G:\agent xiaomo\start-all.bat'
$sc.WorkingDirectory = 'G:\agent xiaomo'
$sc.IconLocation = 'G:\agent xiaomo\desktop\node_modules\electron\dist\electron.exe,0'
$sc.Description = 'Start xiaomo proxy + mock tools + admin app'
$sc.Save()

$oldPath = Join-Path $desktop $oldName
if (Test-Path $oldPath) { Remove-Item $oldPath -Force }

Write-Output (Test-Path (Join-Path $desktop $name))
