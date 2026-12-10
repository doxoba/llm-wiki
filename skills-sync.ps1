# Shared skills hub: ~/.agents/skills
#
# Codex, Gemini/Antigravity, OpenCode and Copilot CLI read ~/.agents/skills natively.
# Claude Code reads only ~/.claude/skills, so this script bridges the two:
#   1) Copies general-purpose Claude-synced skills (names in $ShareFromClaude) into the hub
#      so the other agents get them too (refreshed on every run).
#   2) Creates a junction in ~/.claude/skills for every other hub skill, so a
#      skill dropped into ~/.agents/skills shows up in Claude Code as well.
# Runs from a Claude Code SessionStart hook; safe to run by hand any time.

$ErrorActionPreference = 'Stop'
$Hub        = Join-Path $env:USERPROFILE '.agents\skills'
$ClaudeDir  = Join-Path $env:USERPROFILE '.claude\skills'
$SyncedDir  = Join-Path $ClaudeDir 'synced'
$SkipFile   = Join-Path $env:USERPROFILE '.agents\claude-skip.txt'   # hub skills NOT to link into Claude
$Marker     = '.from-claude'                                         # marks copies made by step 1

# Claude-synced skills to share with the other agents (e.g. 'docx', 'pdf', 'pptx', 'xlsx'). Empty by default.
$ShareFromClaude = @()

New-Item -ItemType Directory -Force $Hub | Out-Null
$skip = @()
if (Test-Path $SkipFile) {
    $skip = Get-Content $SkipFile | ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') }
}

# --- 1) Claude-synced -> hub (copy; newest synced bucket wins) -------------------
if (Test-Path $SyncedDir) {
    $buckets = Get-ChildItem $SyncedDir -Directory | Where-Object { $_.Name -notlike '.*' } |
        Sort-Object { $lc = Join-Path $_.FullName '.last-complete-round'; if (Test-Path $lc) { (Get-Item $lc).LastWriteTime } else { [datetime]::MinValue } } -Descending
    foreach ($name in $ShareFromClaude) {
        $src = $buckets | ForEach-Object { Join-Path $_.FullName $name } | Where-Object { Test-Path (Join-Path $_ 'SKILL.md') } | Select-Object -First 1
        if (-not $src) { continue }
        $dst = Join-Path $Hub $name
        if ((Test-Path $dst) -and -not (Test-Path (Join-Path $dst $Marker))) { continue }  # user's own skill of that name: leave it
        # Marker first: if the copy is interrupted, the folder is still recognised as ours next run.
        New-Item -ItemType Directory -Force $dst | Out-Null
        Set-Content (Join-Path $dst $Marker) 'Copied from Claude synced skills by skills-sync.ps1. Edits here are overwritten.'
        robocopy $src $dst /MIR /XF $Marker /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
        if ($LASTEXITCODE -ge 8) { Write-Warning "copy failed: $name ($LASTEXITCODE)"; continue }
    }
}

# --- 2) hub -> Claude Code (junctions) ------------------------------------------
$hubFull = (Resolve-Path $Hub).Path.TrimEnd('\')
foreach ($d in Get-ChildItem $Hub -Directory) {
    if (-not (Test-Path (Join-Path $d.FullName 'SKILL.md'))) { continue }
    if ($skip -contains $d.Name) { continue }
    if (Test-Path (Join-Path $d.FullName $Marker)) { continue }          # Claude already has it via sync
    $link = Join-Path $ClaudeDir $d.Name
    if (Test-Path $link) { continue }                                     # never overwrite an existing Claude skill
    # Another session may create the same link at the same moment; that is fine.
    try { New-Item -ItemType Junction -Path $link -Target $d.FullName -ErrorAction Stop | Out-Null } catch { }
}

# Remove our junctions whose hub skill was deleted or is now skipped.
foreach ($j in Get-ChildItem $ClaudeDir -Force | Where-Object { $_.LinkType -eq 'Junction' }) {
    $target = "$($j.Target)".TrimEnd('\')
    if (-not $target.StartsWith($hubFull + '\', [StringComparison]::OrdinalIgnoreCase)) { continue }
    $name = Split-Path $target -Leaf
    if (-not (Test-Path (Join-Path $target 'SKILL.md')) -or ($skip -contains $name) -or (Test-Path (Join-Path $target $Marker))) {
        [IO.Directory]::Delete($j.FullName, $false)                       # removes the link only, never the target
    }
}
