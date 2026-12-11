@echo off
rem Isolated Obsidian launcher: redirect USERPROFILE/APPDATA/LOCALAPPDATA/TEMP into the
rem project profile so the system %APPDATA%\obsidian and existing vaults are never touched.
rem Run scripts\setup-obsidian.ps1 first.
setlocal
for %%i in ("%~dp0..") do set "REPO=%%~fi"
set "USERPROFILE=%REPO%\data\obsidian\User"
set "APPDATA=%USERPROFILE%\AppData\Roaming"
set "LOCALAPPDATA=%USERPROFILE%\AppData\Local"
set "TEMP=%USERPROFILE%\Temp"
set "TMP=%TEMP%"
if not exist "%REPO%\tools\obsidian\Obsidian.exe" (
  echo [open-vault] tools\obsidian\Obsidian.exe not found. Run scripts\setup-obsidian.ps1 first.
  pause
  exit /b 1
)
start "" "%REPO%\tools\obsidian\Obsidian.exe" "%REPO%\data\wiki"
endlocal
