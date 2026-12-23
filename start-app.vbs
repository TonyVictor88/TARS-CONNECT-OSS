' Silent launcher for TARS-CONNECT-OSS (no black CMD window).
' Starts the local console server via start.bat --no-pause and opens a standalone app window.
Option Explicit
Dim fso, shell, dir, bat
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
bat = fso.BuildPath(dir, "start.bat")
shell.CurrentDirectory = dir
shell.Run """" & bat & """ --no-pause", 0, False
