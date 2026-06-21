' Launches the APGG server with no visible console window, from this script's
' own folder (so it's portable — no hardcoded path).
' Used by the "APGGServer" scheduled task to start the server at logon.
' To stop it: end "node.exe" in Task Manager, or disable the APGGServer task.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
sh.Run """C:\Program Files\nodejs\node.exe"" server.js", 0, False
