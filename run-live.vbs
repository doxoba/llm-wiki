' Starts the live recorder (live-archiver.mjs) without a window. Run at logon by the
' "AI-Agents-Live" scheduled task; a second copy exits at once (pid lock).
Set sh = CreateObject("WScript.Shell")
home = sh.ExpandEnvironmentStrings("%USERPROFILE%")
sh.Run "node --no-warnings """ & home & "\.agents\live-archiver.mjs""", 0, False
