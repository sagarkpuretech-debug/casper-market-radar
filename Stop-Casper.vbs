Option Explicit
Dim wmi, procs, p, stopped

Set wmi = GetObject("winmgmts:\\.\root\cimv2")
Set procs = wmi.ExecQuery("SELECT * FROM Win32_Process WHERE Name = 'node.exe'")
stopped = 0

For Each p In procs
  If Not IsNull(p.CommandLine) Then
    If InStr(1, p.CommandLine, "src\server.js", vbTextCompare) > 0 Or InStr(1, p.CommandLine, "src/server.js", vbTextCompare) > 0 Then
      p.Terminate
      stopped = stopped + 1
    End If
  End If
Next

If stopped > 0 Then
  MsgBox "Casper server stopped (" & stopped & " process).", vbInformation, "Casper Market Radar"
Else
  MsgBox "Casper server was not running.", vbInformation, "Casper Market Radar"
End If
