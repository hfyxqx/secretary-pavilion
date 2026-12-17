# 生成桌面快捷方式：秘书阁（启动全部服务）与 秘书阁知识库（独立 Obsidian vault）
# 中文名用字符码构造，避免 PowerShell 5.1 以 ANSI 读取无 BOM 脚本时乱码。
function Chars([int[]]$codes) {
  $s = ''
  foreach ($c in $codes) { $s = $s + [char]$c }
  return $s
}

$repo = Split-Path $PSScriptRoot -Parent
$desktop = [Environment]::GetFolderPath('Desktop')
$ws = New-Object -ComObject WScript.Shell

$name = (Chars @(0x79D8, 0x4E66, 0x9601)) + '.lnk'                      # 秘书阁
$vaultName = (Chars @(0x79D8, 0x4E66, 0x9601, 0x77E5, 0x8BC6, 0x5E93)) + '.lnk'  # 秘书阁知识库

$sc = $ws.CreateShortcut((Join-Path $desktop $name))
# 经 wscript 启动隐藏 VBS：没有 cmd 控制台窗口，启动进度显示在 Electron 自己窗口里。
$sc.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$sc.Arguments = '"' + (Join-Path $repo 'scripts\start-all-hidden.vbs') + '"'
$sc.WorkingDirectory = $repo
$sc.IconLocation = (Join-Path $repo 'desktop\node_modules\electron\dist\electron.exe') + ',0'
$sc.Description = 'Start Secretary Pavilion + admin app'
$sc.Save()

$vaultScript = Join-Path $repo 'scripts\open-vault.bat'
if (Test-Path $vaultScript) {
  $vs = $ws.CreateShortcut((Join-Path $desktop $vaultName))
  $vs.TargetPath = $vaultScript
  $vs.WorkingDirectory = $repo
  $vs.Description = 'Open Secretary Pavilion knowledge base (isolated Obsidian)'
  $vs.Save()
}

# 清理历史快捷方式：代理·小墨 / Intelligent Proxy
$oldNames = @(
  (Chars @(0x4EE3, 0x7406, 0x00B7, 0x5C0F, 0x58A8)) + '.lnk',
  'Intelligent Proxy.lnk'
)
foreach ($old in $oldNames) {
  $p = Join-Path $desktop $old
  if (Test-Path $p) { Remove-Item $p -Force }
}

Write-Output (Test-Path (Join-Path $desktop $name))
Write-Output (Test-Path (Join-Path $desktop $vaultName))
