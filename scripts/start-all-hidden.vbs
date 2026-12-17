Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
repo = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.CurrentDirectory = repo
code = sh.Run("cmd /c node scripts\launch.js 1>>logs\launch.log 2>&1", 0, True)
If code <> 0 Then
  MsgBox "Secretary Pavilion start failed (" & code & "). See logs\launch.log", 16, "Secretary Pavilion"
End If
