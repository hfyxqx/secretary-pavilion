function Chars([int[]]$codes) {
  $s = ''
  foreach ($c in $codes) { $s = $s + [char]$c }
  return $s
}

$name = 'Intelligent Proxy.lnk'
$oldName = (Chars @(0x4EE3, 0x7406, 0x00B7, 0x5C0F, 0x58A8)) + '.lnk'
$desktop = [Environment]::GetFolderPath('Desktop')
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut((Join-Path $desktop $name))
$sc.TargetPath = 'G:\intelligent-proxy\start-all.bat'
$sc.WorkingDirectory = 'G:\intelligent-proxy'
$sc.IconLocation = 'G:\intelligent-proxy\desktop\node_modules\electron\dist\electron.exe,0'
$sc.Description = 'Start Intelligent Proxy + mock tools + admin app'
$sc.Save()

$oldPath = Join-Path $desktop $oldName
if (Test-Path $oldPath) { Remove-Item $oldPath -Force }

Write-Output (Test-Path (Join-Path $desktop $name))
