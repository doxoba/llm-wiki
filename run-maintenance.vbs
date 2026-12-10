' AI agent maintenance, run by the "AI-Agents-Maintenance" scheduled task without a window:
'   0) pull other PCs' changes from the private GitHub repo
'   1) shared skills sync   2) conversation/work-log archive (raw layer)   3) LLM wiki ingest (every 2h, if due)
'   4) home pages for GitHub   5) push this PC's changes   6) make sure the live recorder is running
Set sh = CreateObject("WScript.Shell")
home = sh.ExpandEnvironmentStrings("%USERPROFILE%")
ps = "powershell -NoProfile -ExecutionPolicy Bypass -File """ & home & "\.agents\"
nd = "node --no-warnings """ & home & "\.agents\"
sh.Run ps & "cloud-sync.ps1"" pull", 0, True
sh.Run ps & "skills-sync.ps1""", 0, True
sh.Run nd & "install-rag-hooks.mjs""", 0, True
sh.Run nd & "conversation-archive.mjs""", 0, True
sh.Run nd & "wiki-ingest.mjs""", 0, True
sh.Run nd & "wiki-home.mjs""", 0, True
sh.Run ps & "cloud-sync.ps1"" push", 0, True
sh.Run nd & "live-archiver.mjs""", 0, False
