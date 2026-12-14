# llm-wiki: one-time setup on a Windows PC (safe to run again).
#
#   git clone https://github.com/nasaro-pro/llm-wiki "$env:USERPROFILE\llm-wiki"
#   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\llm-wiki\setup-this-pc.ps1"
#
# Needs: git, GitHub CLI logged in (gh auth login), Node 22.5+. Claude Code is needed on at least
# one PC for the LLM wiki updates (wiki-ingest.mjs runs `claude -p`).
#
# What it does:
#   1. puts the hub at ~/.agents, backed by a PRIVATE GitHub repo of your own (default name
#      llm-wiki-data). First PC: the repo is created from this kit with an empty wiki.
#      Later PCs: the existing repo is cloned, so every PC shares the same records.
#      An existing ~/.agents is merged in (nothing overwritten) and kept as a backup.
#   2. links Desktop\AI wiki -> ~/.agents/wiki (skip with -NoDesktopLink)
#   3. adds the Claude Code SessionStart hook that links shared skills into ~/.claude/skills
#   4. installs the local embedding runtime for wiki similarity search (rag/, ~470 MB)
#   5. adds the wiki retrieval hooks and the "ai-wiki" MCP server to every installed agent
#   6. registers the hidden tasks "AI-Agents-Maintenance" (every 10 min + at logon) and
#      "AI-Agents-Live" (live recorder, at logon) and starts both
#
# Options:
#   -DataRepo <name>   private data repo name on your GitHub account (default: llm-wiki-data)
#   -NoDesktopLink     do not create the desktop link
#
# This file is ASCII-only on purpose (PowerShell 5.1 misreads UTF-8 without BOM); Korean names are char codes.
param([string]$DataRepo = 'llm-wiki-data', [switch]$NoDesktopLink)
$ErrorActionPreference = 'Stop'
$home_ = $env:USERPROFILE
$hub = Join-Path $home_ '.agents'
$kit = Split-Path -Parent $MyInvocation.MyCommand.Path
function Step($m) { Write-Host "==> $m" -ForegroundColor Cyan }

# 0. prerequisites
foreach ($c in 'git', 'gh', 'node', 'npm') { if (-not (Get-Command $c -ErrorAction SilentlyContinue)) { throw "$c is not installed" } }
# PowerShell 5.1 turns a native command's stderr into a terminating error once it is redirected into
# a PowerShell stream, so every gh probe below runs through cmd and only its exit code is read.
cmd /c "gh auth status >nul 2>nul"; if ($LASTEXITCODE) { throw 'GitHub CLI is not logged in: run  gh auth login' }
cmd /c "gh auth setup-git >nul 2>nul"
$nodeMajor = [int]((node --version).TrimStart('v').Split('.')[0])
if ($nodeMajor -lt 22) { Write-Warning "Node ${nodeMajor}: OpenCode/Copilot history needs Node 22.5+ (others still work)" }
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { Write-Warning 'Claude Code not found: recording works, but LLM wiki updates run only on PCs with claude' }
$owner = (gh api user -q .login).Trim()
if (-not $owner) { throw 'could not read your GitHub user name (gh api user)' }
$full = "$owner/$DataRepo"

# 1. hub at ~/.agents, backed by the private data repo
if (Test-Path (Join-Path $hub '.git')) {
    Step "$hub is already a git repo: keeping it"
} else {
    $staging = "$hub.new-$(Get-Date -Format yyyyMMdd-HHmmss)"
    cmd /c "gh repo view $full >nul 2>nul"
    if ($LASTEXITCODE -eq 0) {
        Step "cloning your existing private repo $full"
        gh repo clone $full $staging
        if ($LASTEXITCODE) { throw "could not clone $full" }
        $fresh = $false
    } else {
        Step "first PC: new hub from this kit (private repo $full will be created)"
        New-Item -ItemType Directory -Force $staging | Out-Null
        # Kit-only files stay out: README.md becomes the hub home page (wiki-home.mjs writes it).
        robocopy $kit $staging /E /XD .git /XF README.md LICENSE /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "could not copy the kit into $staging" }
        $fresh = $true
    }
    if (Test-Path $hub) {
        # keep anything this PC already had (e.g. agent-installed skills) that the repo does not have
        robocopy $hub $staging /E /XC /XN /XO /XD .git state logs /NFL /NDL /NJH /NJS /NP | Out-Null
        $backup = "$hub.backup-$(Get-Date -Format yyyyMMdd-HHmmss)"
        Move-Item $hub $backup
        Write-Host "    previous ~/.agents kept at $backup"
    }
    Move-Item $staging $hub
    Set-Location $hub
    if ($fresh) { git init -q -b main; if ($LASTEXITCODE) { throw 'git init failed' } }
}
Set-Location $hub
git config core.longpaths true; git config core.autocrlf false; git config core.quotepath false
# Commits made by the sync task need an author; use GitHub's private no-reply address when none is set.
if (-not (git config user.email)) {
    $id = (gh api user -q .id).Trim()
    git config user.name $owner
    git config user.email "$id+$owner@users.noreply.github.com"
}
if (-not (git remote)) {
    git add -A
    git commit -q -m "llm-wiki: initial hub ($env:COMPUTERNAME)"
    gh repo create $full --private --source . --remote origin --push
    if ($LASTEXITCODE) { throw "could not create the private repo $full" }
    Step "created private repo https://github.com/$full"
}
New-Item -ItemType Directory -Force (Join-Path $hub 'state'), (Join-Path $hub 'logs'), (Join-Path $hub 'skills') | Out-Null

# 2. desktop link: Desktop\AI wiki (Korean name)
if (-not $NoDesktopLink) {
    $wikiName = 'AI ' + [string]::new([char[]](0xC704, 0xD0A4))
    $link = Join-Path ([Environment]::GetFolderPath('Desktop')) $wikiName
    if (-not (Test-Path $link)) { New-Item -ItemType Junction -Path $link -Target (Join-Path $hub 'wiki') | Out-Null; Step "linked $link" }
}

# 3. Claude Code hook that links the shared skills (merged into existing settings; nothing else is touched)
Step 'Claude Code SessionStart hook (shared skills)'
$settings = Join-Path $home_ '.claude\settings.json'
New-Item -ItemType Directory -Force (Split-Path $settings) | Out-Null
$js = @'
const fs = require('fs'); const f = process.argv[2];
const s = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
const cmd = 'powershell -NoProfile -ExecutionPolicy Bypass -File "' + process.env.USERPROFILE.replace(/\\/g, '/') + '/.agents/skills-sync.ps1"';
s.hooks ??= {}; s.hooks.SessionStart ??= [];
if (!JSON.stringify(s.hooks.SessionStart).includes('skills-sync.ps1')) {
  s.hooks.SessionStart.push({ hooks: [{ type: 'command', command: cmd, timeout: 30 }] });
  if (fs.existsSync(f)) fs.copyFileSync(f, f + '.bak-llm-wiki');
  fs.writeFileSync(f, JSON.stringify(s, null, 2) + '\n'); console.log('    hook added');
} else console.log('    hook already present');
'@
# Run from a file: PowerShell 5.1 strips the double quotes inside a script passed with node -e.
$jsFile = Join-Path $env:TEMP 'llm-wiki-add-hook.js'
Set-Content -Path $jsFile -Value $js -Encoding ASCII
node $jsFile $settings
if ($LASTEXITCODE) { throw 'could not update Claude Code settings.json (left unchanged)' }
Remove-Item $jsFile
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $hub 'skills-sync.ps1')

# 4. local similarity search for the wiki (transformers.js runtime ~470 MB; the model, ~130 MB,
#    downloads on first use). Skipped when already installed.
if (-not (Test-Path (Join-Path $hub 'rag\node_modules\@huggingface\transformers'))) {
    Step 'local embedding runtime for wiki similarity search'
    npm install --prefix (Join-Path $hub 'rag') --no-audit --no-fund --loglevel=error
}

# 5. wiki retrieval hooks + ai-wiki MCP server for every installed agent and app
Step 'AI wiki hooks and MCP server'
node --no-warnings (Join-Path $hub 'install-rag-hooks.mjs')

# 6. scheduled tasks
Step 'scheduled task AI-Agents-Maintenance'
$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute "$env:windir\System32\wscript.exe" -Argument "//B //Nologo `"$hub\run-maintenance.vbs`""
$t1 = New-ScheduledTaskTrigger -AtLogOn -User $user
$t2 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 10)
$set = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)
$pr = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'AI-Agents-Maintenance' -Description 'llm-wiki: skills sync + conversation archive + LLM wiki ingest + GitHub sync (~\.agents)' -Action $action -Trigger $t1, $t2 -Settings $set -Principal $pr -Force | Out-Null
Start-ScheduledTask -TaskName 'AI-Agents-Maintenance'

Step 'scheduled task AI-Agents-Live'
$liveAction = New-ScheduledTaskAction -Execute "$env:windir\System32\wscript.exe" -Argument "//B //Nologo `"$hub\run-live.vbs`""
$liveSet = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName 'AI-Agents-Live' -Description 'llm-wiki: live recorder for all coding agents (~\.agents\live-archiver.mjs)' -Action $liveAction -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -Settings $liveSet -Principal $pr -Force | Out-Null
Start-ScheduledTask -TaskName 'AI-Agents-Live'
Step "done. Hub: $hub   Logs: $hub\logs   Private repo: https://github.com/$full"
