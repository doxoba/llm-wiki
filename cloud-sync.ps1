# Cloud sync for ~/.agents (shared skills, scripts and the AI wiki) through a private Git repo.
#   pull : before the archive/ingest run, bring in other PCs' changes
#   push : after it, commit this PC's changes and upload them
# Does nothing until ~/.agents is a git repo with a remote (set up by setup-this-pc.ps1).
# Never force-pushes; on a conflict it leaves the remote alone, logs it, and retries next run.
param([Parameter(Mandatory)][ValidateSet('pull', 'push')][string]$Mode)

$repo = Join-Path $env:USERPROFILE '.agents'
$logFile = Join-Path $repo 'logs\cloud-sync.log'
function Write-Log($m) {
    New-Item -ItemType Directory -Force (Split-Path $logFile) | Out-Null
    $old = @(); if (Test-Path $logFile) { $old = @(Get-Content $logFile -Encoding UTF8 | Select-Object -Last 300) }
    Set-Content $logFile -Encoding UTF8 -Value ($old + "$((Get-Date).ToString('s')) [$Mode] $m")
}
if (-not (Test-Path (Join-Path $repo '.git'))) { exit 0 }
Set-Location $repo
if (-not (git remote)) { exit 0 }
$env:GIT_TERMINAL_PROMPT = '0'

# A rebase left over from a crash would block every later run.
if ((Test-Path '.git\rebase-merge') -or (Test-Path '.git\rebase-apply')) { git rebase --abort 2>$null | Out-Null }

function Invoke-Pull {
    $out = git pull --rebase --autostash -q 2>&1
    if ($LASTEXITCODE -ne 0) {
        git rebase --abort 2>$null | Out-Null
        Write-Log "pull failed, kept local state: $($out -join ' ' | Select-Object -First 1)"
        return $false
    }
    return $true
}

if ($Mode -eq 'pull') {
    if (Invoke-Pull) { Write-Log 'pulled' }
    exit 0
}

git add -A 2>&1 | Out-Null
if (git status --porcelain) {
    git commit -q -m "sync: $env:COMPUTERNAME $(Get-Date -Format 'yyyy-MM-dd HH:mm')" 2>&1 | Out-Null
}
if (-not (git log '@{u}..' --oneline 2>$null)) { exit 0 }   # nothing to upload
$out = git push -q 2>&1
if ($LASTEXITCODE -ne 0) {
    # Another PC pushed first: replay ours on top of theirs, then try once more.
    if (Invoke-Pull) { $out = git push -q 2>&1 }
}
if ($LASTEXITCODE -eq 0) { Write-Log 'pushed' } else { Write-Log "push failed, will retry next run: $($out -join ' ')" }
