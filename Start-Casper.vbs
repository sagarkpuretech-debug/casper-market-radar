Option Explicit
Dim shell, fso, rootDir, nodeExe, serverJs, url, i

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

rootDir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "C:\Users\SagarKadam\AppData\Local\Programs\node-v20.18.0-win-x64\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"
serverJs = fso.BuildPath(rootDir, "src\server.js")
url = "http://127.0.0.1:4317/"

Function IsServerUp()
  On Error Resume Next
  Dim http
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 500, 500, 500, 500
  http.Open "GET", url & "api/health", False
  http.Send
  IsServerUp = (Err.Number = 0 And http.Status = 200)
  On Error GoTo 0
End Function

If Not IsServerUp() Then
  shell.CurrentDirectory = rootDir
  shell.Run """" & nodeExe & """ """ & serverJs & """", 0, False
  For i = 1 To 16
    WScript.Sleep 400
    If IsServerUp() Then Exit For
  Next
End If

shell.Run url, 1, False
