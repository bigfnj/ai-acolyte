<#
  verify-release.ps1 -- post-reload acceptance suite for the memory-gates release.

  Run this AFTER reloading VS Code (and ideally after starting a fresh Claude Code
  session, which is what fires the SessionStart hook). It checks everything that can be
  checked from outside the editor, then prints a short list of things only eyes can confirm.

  Running this suite can write to the following locations:

    * the CLI section runs `--gates refresh`, which recompiles ~/.claude/gates.generated.md
      and reinstalls the managed block in CLAUDE.md and .codex/AGENTS.md,
    * the freshness section re-stamps the LastWriteTime of one gated memory file, by design,
      to prove the extension's watcher reacts,
    * if semantic recall probes run, recall.py can refresh a stale recall_index.json
      in the memory stores it searches,
    * the installer suite writes inside its own sandbox home.

  Run this suite when the owner is ready to exercise the live instruction files and
  the reloaded extension's watchers.

      powershell -ExecutionPolicy Bypass -File scripts\verify-release.ps1

  Paste the whole output back. Exit code is 0 only when every automated check passed.
#>

$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot

$script:passed = 0
$script:failed = 0
$script:warned = 0

function Check {
    param([string]$Name, [bool]$Ok, [string]$Detail)
    if ($Ok) {
        $script:passed++
        Write-Host "  PASS  $Name"
    } else {
        $script:failed++
        Write-Host "  FAIL  $Name"
    }
    if ($Detail) { Write-Host "          $Detail" }
}

function Note {
    param([string]$Name, [string]$Detail)
    $script:warned++
    Write-Host "  INFO  $Name"
    if ($Detail) { Write-Host "          $Detail" }
}

function Section { param([string]$Title) Write-Host ""; Write-Host "== $Title" }

# SHA-256 of a text file with CRLF folded to LF, so a CRLF checkout and an LF build of the same
# file agree. Bytes, not Get-Content: 5.1 would decode a BOM-less file as ANSI.
function Get-TextHash {
    param([string]$Path)
    $text = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($Path)) -replace "`r`n", "`n"
    $sha = [Security.Cryptography.SHA256]::Create()
    return -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text)) | ForEach-Object { $_.ToString('x2') })
}

$SHELL_BEGIN = '<!-- BEGIN permission-wildcarding: shell style (managed) -->'
$GATES_BEGIN = '<!-- BEGIN permission-wildcarding: memory gates (managed) -->'
$GATES_END   = '<!-- END permission-wildcarding: memory gates -->'

$claudeMd = Join-Path $env:USERPROFILE '.claude\CLAUDE.md'
$agentsMd = Join-Path $env:USERPROFILE '.codex\AGENTS.md'
$genFile  = Join-Path $env:USERPROFILE '.claude\gates.generated.md'
$settings = Join-Path $env:USERPROFILE '.claude\settings.json'
$cli      = Join-Path $repo 'bin\wildcard-perms'
$recall   = Join-Path $repo 'memory\recall.py'
$modelDir = Join-Path $env:USERPROFILE '.claude\wildcarding\models'

# Read this BEFORE any check runs. The CLI section below calls `--gates refresh`, which
# recompiles and so resets this timestamp -- the script would otherwise destroy the only
# evidence that the SessionStart hook fired, and every run after the first would look fresh.
$script:compiledAt = $null
if (Test-Path $genFile) { $script:compiledAt = (Get-Item $genFile).LastWriteTime }

# -- machine-specific configuration -------------------------------------------
# Everything machine-specific is discovered or configured, and NOTHING here is
# required: an unset value SKIPS its checks rather than failing them, so a fresh
# clone gets a useful board instead of a wall of red.
#
#   PW_MEMORY_DIR     memory corpus to lint (default: auto-discovered)
#   PW_GATE_MEMORY    filename of a scope:global gated memory, for the watcher probe
#   PW_PROBE_REPOS    'name=path;name=path' - repos expected to carry repo-scoped gates
#   PW_RECALL_PROBES  'query=>expected;query=>expected' - semantic-recall probes

# Discovered the way the product does: every ~/.claude/projects/*/memory holding a
# MEMORY.md, MOST .md FILES first, ties to the most recently touched. Same rule as
# recall.py _discover_memory_dir and memoryLint.js pickPrimaryDir -- three copies, one
# definition. This one said "the way the product does" while sorting by mtime alone, which
# is not what recall.py does; on a box with a second store it picked the corpus the product
# does not compile from, so the corpus-watcher probe at the bottom of this script edited a
# gated memory nothing would ever recompile and then waited for a change that could not come.
function Find-MemoryDir {
    # A configured value that does not exist SKIPS rather than fails, which is this
    # script's contract for every machine-specific setting. Returning it unchecked
    # turned a typo into a red board instead of an honest skip.
    if ($env:PW_MEMORY_DIR) {
        if (Test-Path $env:PW_MEMORY_DIR) { return $env:PW_MEMORY_DIR }
        return $null
    }
    $root = Join-Path $env:USERPROFILE '.claude\projects'
    if (-not (Test-Path $root)) { return $null }
    $candidates = Get-ChildItem $root -Directory -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'memory' } |
        Where-Object { Test-Path (Join-Path $_ 'MEMORY.md') }
    if (-not $candidates) { return $null }
    # @(...) around the sort, not just around the pipeline. PowerShell unwraps a
    # single-element pipeline result to the bare object, so with exactly ONE memory
    # directory -- the normal case -- `(...)[0]` indexed into the STRING and returned
    # its first character, i.e. "C". That silently made $gateFile "C\<name>.md", so
    # the corpus-watcher check reported "skipped -- gated memory not found" forever
    # even with PW_GATE_MEMORY correctly set. It skipped rather than failed, which is
    # why it went unnoticed.
    return @($candidates | Sort-Object `
        @{ Expression = { (Get-ChildItem $_ -Filter *.md -File -ErrorAction SilentlyContinue).Count }; Descending = $true }, `
        @{ Expression = { (Get-Item (Join-Path $_ 'MEMORY.md')).LastWriteTime }; Descending = $true })[0]
}

function Get-ConfiguredPairs([string]$Value, [string]$Separator) {
    if ([string]::IsNullOrWhiteSpace($Value)) { return @() }
    return $Value.Split(';') | Where-Object { $_ -match [regex]::Escape($Separator) } | ForEach-Object {
        $parts = $_ -split [regex]::Escape($Separator), 2
        @{ k = $parts[0].Trim(); v = $parts[1].Trim() }
    }
}

$ProbeRepos   = Get-ConfiguredPairs $env:PW_PROBE_REPOS '='
$RecallProbes = Get-ConfiguredPairs $env:PW_RECALL_PROBES '=>'

Write-Host "permission-wildcarding release verification"
Write-Host "repo: $repo"
Write-Host "time: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"

# ---------------------------------------------------------------- test suite
Section 'Test suite'
$testFiles = @(Get-ChildItem (Join-Path $repo 'test\*.test.js') | ForEach-Object { $_.FullName })
if ($testFiles.Count -eq 0) {
    Check 'test files found' $false 'no test\*.test.js -- wrong repo path?'
} else {
    # The suite's report goes to a TAP file, not to Out-Null. Discarding it left a red board
    # that said "exit 1" and nothing else: on 2026-12-04 one run failed two minutes after a
    # window reload, its rerun passed, and the failing test could never be named. A failure
    # now prints each `not ok` line and keeps the log; a pass deletes it.
    $suiteLog = Join-Path ([IO.Path]::GetTempPath()) ('acolyte-verify-suite-{0}.tap' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
    & node --test --test-reporter=tap "--test-reporter-destination=$suiteLog" @testFiles
    $suiteCode = $LASTEXITCODE
    $ok = ($suiteCode -eq 0)
    Check 'node --test (all files)' $ok "$($testFiles.Count) files, exit $suiteCode"
    if ($ok) {
        Remove-Item -LiteralPath $suiteLog -ErrorAction SilentlyContinue
    } else {
        $notOk = @()
        if (Test-Path -LiteralPath $suiteLog) {
            $notOk = @(Get-Content -LiteralPath $suiteLog -Encoding UTF8 |
                Where-Object { ($_ -match '^\s*not ok \d+ - ') -and ($_ -notmatch '# TODO') } |
                ForEach-Object { ($_ -replace '^\s*not ok \d+ - ', '').Trim() })
            Write-Host "          log kept: $suiteLog"
        } else {
            Write-Host "          no TAP log was written to $suiteLog"
        }
        if ($notOk.Count -eq 0) { Write-Host '          the log names no failing test; read it for the cause' }
        foreach ($name in @($notOk | Select-Object -First 15)) { Write-Host "          not ok: $name" }
        if ($notOk.Count -gt 15) { Write-Host "          ... and $($notOk.Count - 15) more" }
    }
}

# ----------------------------------------------------------- installer safety
Section 'Installer safety'
# npm test drives install.sh and uninstall.sh for real, but can only guard the
# .ps1 pair STATICALLY -- and the defect those guards exist for is invisible
# under pwsh, which is what CI runs. This is the behavioural half: it spawns each
# installer as a child under powershell.exe (Windows PowerShell 5.1) against a
# sandbox home. Folded into one Check on the exit code, same shape as the suite
# above; the script prints its own per-case board.
$installerSuite = Join-Path $PSScriptRoot 'verify-installers.ps1'
if (-not (Test-Path $installerSuite)) {
    Check 'installer suite found' $false "missing: $installerSuite"
} elseif (-not (Get-Command 'powershell.exe' -ErrorAction SilentlyContinue)) {
    Note 'installer safety' 'skipped -- powershell.exe (Windows PowerShell 5.1) not on this platform'
} else {
    $instOut = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installerSuite 2>&1) | Out-String
    $instOk = ($LASTEXITCODE -eq 0)
    $tally = [regex]::Match($instOut, '(\d+) pass, (\d+) fail')
    $detail = if ($tally.Success) { "$($tally.Groups[1].Value) pass, $($tally.Groups[2].Value) fail" }
              else { "exit $LASTEXITCODE" }
    Check 'install.ps1 / uninstall.ps1 behave under Windows PowerShell 5.1' $instOk $detail
    if (-not $instOk) { $instOut.TrimEnd() -split "`n" | ForEach-Object { Write-Host "          $_" } }
}

# ------------------------------------------------------- managed block state
Section 'Managed blocks in the instruction files'
foreach ($pair in @(@{ n = 'claude'; p = $claudeMd }, @{ n = 'codex'; p = $agentsMd })) {
    $path = $pair.p
    if (-not (Test-Path $path)) {
        Check "$($pair.n): instruction file exists" $false $path
        continue
    }
    $text = Get-Content $path -Raw
    $nShell = ([regex]::Matches($text, [regex]::Escape($SHELL_BEGIN))).Count
    $nGates = ([regex]::Matches($text, [regex]::Escape($GATES_BEGIN))).Count
    Check "$($pair.n): exactly one shell-style block" ($nShell -eq 1) "found $nShell"
    Check "$($pair.n): exactly one memory-gates block" ($nGates -eq 1) "found $nGates"

    # The two blocks must not have merged or nested: each has to close before the other opens,
    # or an "off" on one would take a bite out of the other. In EITHER order (2026-10-20): this
    # asked that the shell block close before the gates block opened, and on the box where the
    # gates block was installed first it failed every run on two disjoint blocks.
    $iShell = $text.IndexOf($SHELL_BEGIN)
    $iGates = $text.IndexOf($GATES_BEGIN)
    if ($iShell -ge 0 -and $iGates -ge 0) {
        $shellEnd = $text.IndexOf('<!-- END permission-wildcarding: shell style -->', $iShell)
        $gatesEnd = $text.IndexOf($GATES_END, $iGates)
        # `-ge 0` first, and it is the whole point. IndexOf returns -1 when the
        # marker is ABSENT, and -1 is less than any index, so the bare
        # comparison printed PASS for exactly the state this check exists to
        # catch: a missing END, which is what "the two blocks merged"
        # looks like on disk.
        $disjoint = ($shellEnd -ge 0 -and $gatesEnd -ge 0) -and (($shellEnd -lt $iGates) -or ($gatesEnd -lt $iShell))
        Check "$($pair.n): blocks are disjoint, not nested" $disjoint `
            "shell $iShell-$shellEnd, gates $iGates-$gatesEnd"
    }
}

# ------------------------------------------------- installed vs compiled body
Section 'Compiled gates match what is installed'
if (-not (Test-Path $genFile)) {
    Check 'gates.generated.md exists' $false $genFile
} else {
    # `Get-Content -Raw` on a 0-byte file returns $null, not '', and .Trim() on it
    # throws -- so the harness CRASHED on exactly the state it exists to report:
    # a machine with no gates, where `--gates refresh` writes 0 bytes by design.
    # Coerce before trimming, and let the non-empty check below do the judging.
    # -Encoding UTF8 is load-bearing, not decoration. Windows PowerShell 5.1
    # picks the ANSI codepage for a file with no BOM, and recall.py writes this
    # one WITHOUT a BOM while the installer writes CLAUDE.md WITH one. So the
    # two sides of the comparison below were decoded differently: the gates text
    # holds 4 non-ASCII characters, each three bytes, and the mojibake read them
    # as 7258 characters against the correctly-decoded 7250. The check could
    # therefore never pass while a single non-ASCII character was present, which
    # is always. It reported a byte drift that did not exist; the contents were
    # identical the whole time.
    $raw = Get-Content $genFile -Raw -Encoding UTF8
    if ($null -eq $raw) { $raw = '' }
    # A per-agent compile (a gate names its agents: recall.py _compile_gates_text) holds one
    # section per agent, sized in UTF-8 bytes on its first line, and CLAUDE.md installs only
    # Claude's (src/agent-gates.js compiledForAgents). So Claude's section is what is compared
    # below. A compile with no per-agent line is every agent's text, compared whole as before.
    $perAgent = [regex]::Match($raw, '^<!-- generated by recall\.py --gates-compile; per agent: claude (\d+), codex (\d+) -->\n')
    $wholeLength = $raw.Trim().Length
    if ($perAgent.Success) {
        $sections = [Text.Encoding]::UTF8.GetBytes($raw.Substring($perAgent.Length))
        $claudeBytes = [int]$perAgent.Groups[1].Value
        $raw = if ($claudeBytes -le $sections.Length) { [Text.Encoding]::UTF8.GetString($sections, 0, $claudeBytes) } else { '' }
        Note 'per-agent compile' "claude $claudeBytes bytes, codex $($perAgent.Groups[2].Value) bytes; CLAUDE.md is compared with Claude's section"
    }
    $gen = $raw.Trim()
    # Read the count out of the generated header rather than inferring it from
    # prose. The old regex was '(?m)^- \*\*', which assumed every gate opens with a
    # bold lead-in -- true of the pre-2026-09-09 corpus and of nothing else. It
    # reported "0 gate(s)" for a healthy 5-gate file, i.e. the one number in this
    # section that could contradict the PASS beside it. recall.py writes the count
    # itself (_compile_gates_text: "## Standing gates (N memories, managed)"), so
    # take it from there and fall back to counting top-level bullets.
    $headerCount = [regex]::Match($gen, '##\s+Standing gates\s+\((\d+)\s+memor')
    $gateCount = if ($headerCount.Success) { [int]$headerCount.Groups[1].Value }
                 else { ([regex]::Matches($gen, '(?m)^-\s')).Count }
    Check 'compiled file is non-empty' ($wholeLength -gt 0) "$($gen.Length) bytes, $gateCount gate(s)"

    $sha = [regex]::Match($gen, 'sha ([0-9a-f]{16})')
    if ($sha.Success) { Note 'compiled sha' $sha.Groups[1].Value }

    if (Test-Path $claudeMd) {
        $text = Get-Content $claudeMd -Raw -Encoding UTF8
        $m = [regex]::Match($text, '(?s)' + [regex]::Escape($GATES_BEGIN) + '(.*?)' + [regex]::Escape($GATES_END))
        if ($perAgent.Success -and $gen.Length -eq 0) {
            # Every gate names Codex, so Claude's block is removed rather than installed empty.
            Check 'CLAUDE.md holds no gates block (this compile gives Claude none)' (-not $m.Success) ''
        } elseif ($m.Success) {
            $installed = $m.Groups[1].Value.Trim()
            Check 'installed block is byte-identical to the compiled file' ($installed -eq $gen) `
                "installed $($installed.Length) bytes vs compiled $($gen.Length) bytes"
        } else {
            Check 'gates block found in CLAUDE.md' $false 'markers missing'
        }
    }

    if ($script:compiledAt) {
        Note 'compiled at' ("{0:HH:mm:ss}" -f $script:compiledAt)
    }
}

# ------------------------------------------------------------ open threads (1.9.0)
# recall.py --threads-compile writes "<header with sha>\n<body>", the sha being the first 16 hex
# digits of SHA-256 over the body's UTF-8 bytes (recall.py, the threads render). The block is
# installed by src/agent-open-threads.js into both instruction files, never more than once.
Section 'Open threads'
$THREADS_BEGIN = '<!-- BEGIN permission-wildcarding: open threads (managed) -->'
$threadsFile = Join-Path $env:USERPROFILE '.claude\open-threads.generated.md'
if (-not (Test-Path $threadsFile)) {
    Note 'open-threads.generated.md' 'not compiled here: no memory declares status:, the index is healthy, or the feature is off'
} else {
    $traw = Get-Content $threadsFile -Raw -Encoding UTF8
    if ($null -eq $traw) { $traw = '' }
    $hdr = [regex]::Match($traw, '^<!-- generated by recall\.py --threads-compile; sha ([0-9a-f]{16}) -->\n')
    Check 'the compiled open threads start with their header' $hdr.Success $threadsFile
    if ($hdr.Success) {
        $body = $traw.Substring($hdr.Length)
        $sha = [Security.Cryptography.SHA256]::Create()
        $hex = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($body)) | ForEach-Object { $_.ToString('x2') })
        Check 'the header sha matches the body below it' ($hex.Substring(0, 16) -eq $hdr.Groups[1].Value) `
            "header $($hdr.Groups[1].Value), body $($hex.Substring(0, 16))"
        $heading = [regex]::Match($body, '##\s+Open threads\s+\((\d+),\s+managed\)')
        Check 'the compiled open threads carry their heading' $heading.Success ''
        $threadCount = 0
        if ($heading.Success) { $threadCount = [int]$heading.Groups[1].Value }
        $indexLine = $body -match '\*\*INDEX\*\*'
        Note 'open threads compiled' "$threadCount thread(s); INDEX line: $indexLine"
        foreach ($pair in @(@{ n = 'claude'; p = $claudeMd }, @{ n = 'codex'; p = $agentsMd })) {
            if (-not (Test-Path $pair.p)) { continue }
            $text = Get-Content $pair.p -Raw -Encoding UTF8
            $nThreads = ([regex]::Matches($text, [regex]::Escape($THREADS_BEGIN))).Count
            Check "$($pair.n): at most one open-threads block" ($nThreads -le 1) "found $nThreads"
            if (($threadCount -gt 0 -or $indexLine) -and $nThreads -eq 0) {
                Note "$($pair.n): open threads compiled but not installed" 'expected only while permissionWildcarding.openThreads.enabled is false'
            }
        }
    }
}

# ------------------------------------------------------------------ CLI state
Section 'CLI status'
if (-not (Test-Path $cli)) {
    Check 'CLI present' $false $cli
} else {
    $g = & node $cli --gates status
    $gOn = ([regex]::Matches(($g -join "`n"), 'ON')).Count
    Check '--gates status reports ON for both agents' ($gOn -ge 2) (($g -join ' | '))
    Check '--gates status reports no staleness' (-not (($g -join ' ') -match 'corpus changed|nothing compiled')) ''

    $s = & node $cli --guidance status
    $sOn = ([regex]::Matches(($s -join "`n"), 'ON')).Count
    Check '--guidance status reports ON for both agents' ($sOn -ge 2) (($s -join ' | '))
    Check '--guidance is the current wording' (-not (($s -join ' ') -match 'older wording')) ''

    # Refresh must be silent when nothing changed: a SessionStart hook's stdout can be
    # folded into session context, so noise here costs tokens every single session.
    #
    # 2>&1 is load-bearing, and its absence is what this check used to hide. The one failure
    # worth catching here -- recall.py's compile step failing, so refresh installs whatever
    # was last compiled and every session gets a stale block -- is announced on STDERR by
    # bin/wildcard-perms ("--gates refresh: compile failed, installing whatever was last
    # compiled"). Capturing stdout alone, that text went to the console, $rText stayed empty,
    # and the board printed PASS loudest in exactly the state the check exists to report.
    # Same idiom as the installer suite above; $ErrorActionPreference is 'Continue', so the
    # merged stream arrives as data rather than a throw. Read $LASTEXITCODE before anything
    # else runs, and assert on it too: a refresh that exits non-zero but prints nothing to
    # stdout is still a broken refresh.
    $r = (& node $cli --gates refresh 2>&1) | Out-String
    $rCode = $LASTEXITCODE
    if ($null -eq $r) { $r = '' }
    $rText = $r.Trim()
    Check '--gates refresh is silent and exits 0 when nothing changed' `
        (($rText.Length -eq 0) -and ($rCode -eq 0)) "exit $rCode, printed: '$rText'"
}

# --------------------------------------------------------------- memory index
Section 'Memory index'
$py = $env:TOOLBOX_PYTHON
if (-not $py) { $py = Join-Path $env:LOCALAPPDATA 'DevToolbox\python\.venv\Scripts\python.exe' }
if (-not (Test-Path $py)) {
    Check 'toolbox python present' $false $py
} elseif (-not (Test-Path $recall)) {
    Check 'recall.py present' $false $recall
} else {
    # Judge the RUN before judging the text, and capture STDERR while doing it. Five checks
    # used to hang off one `& $py $recall --lint` with nothing asserting it had produced
    # anything at all. Four of them are NEGATIVE -- `-not ($lint -match 'over budget')` and
    # friends -- so all four PASS against empty output: a lint that died on a traceback
    # printed exactly the board of a lint that found nothing, and printed it in green. Same
    # idiom as the `--gates refresh` capture above: merge STDERR so a failure arrives as data
    # rather than going to the console, and read $LASTEXITCODE before anything else runs.
    $lintOut = (& $py $recall --lint 2>&1) | Out-String
    $lintCode = $LASTEXITCODE
    if ($null -eq $lintOut) { $lintOut = '' }
    $lint = $lintOut.Trim()
    Check 'recall.py --lint ran and produced output' `
        (($lintCode -eq 0) -and ($lint.Length -gt 0)) "exit $lintCode, $($lint.Length) chars"

    # The positive check the three negatives rest on, and it replaces one that could not hold.
    #
    # `clean:` prints only when the corpus has NO finding of ANY kind (memory/recall.py:1322-1325#over_budget):
    # not over budget, no over-long index line, no broken link, no
    # unresolved [[link]], no unscoped feedback, no gate edited without a recompile, no gate left
    # in another memory store (reported, never compiled, and worded so the 'not compiled' check
    # below does not fire on it: the user's own arrangement is not a release defect). A corpus
    # carrying one long index line is perfectly releasable and still never prints it, so on
    # this box the one positive check failed on every single run -- which is how a check gets
    # read as noise and then ignored. These two lines are printed UNCONDITIONALLY by _lint
    # (memory/recall.py:1011#MEMORY.md, memory/recall.py:1051#resident) before any finding is evaluated,
    # so they are what a healthy run looks like, and empty or truncated output cannot satisfy them.
    Check 'lint reported its index census' `
        (($lint -match 'MEMORY\.md: \d+ bytes') -and ($lint -match '\d+ resident index entries')) ''
    Check 'index is within its byte budget' (-not ($lint -match 'over budget')) ''
    Check 'every standing order is compiled' (-not ($lint -match 'not compiled')) ''
    # Source drift: a gate edited but never recompiled. `--gates status` cannot see this, so
    # lint is the only guard, and a release must not ship with the resident block behind source.
    Check 'compiled gates are not stale vs source' (-not ($lint -match 'STALE')) `
        'run recall.py --gates-compile if this fails'
    $bytes = [regex]::Match($lint, 'MEMORY\.md: (\d+) bytes')
    $ents = [regex]::Match($lint, '(\d+) resident index entries')
    if ($bytes.Success -and $ents.Success) {
        Note 'index size' "$($bytes.Groups[1].Value) bytes, $($ents.Groups[1].Value) resident entries"
    }

    # The `clean:` verdict is REPORTED, not asserted, because it answers a stricter question
    # than a release cares about. Every finding recall.py flags with a leading `!` is listed
    # beside it, so a board that passes the five checks above still says what lint saw.
    $flagged = @([regex]::Matches($lint, '(?m)^\s*!\s*(.+?)\s*$') |
        ForEach-Object { $_.Groups[1].Value })
    $verdict = if ($lint -match 'clean:') { 'clean -- no finding of any kind' }
               elseif ($flagged.Count -gt 0) { "not clean: " + ($flagged -join '; ') }
               else { 'not clean, and no `!` finding -- see the lint output for the reason' }
    Note 'lint verdict' $verdict

    # Retrieval has to still work, because the index diet moved ~40 memories behind it.
    # Proper nouns, which is what the trigger table now tells the agent to use.
    if (-not $RecallProbes) {
        Note 'recall probes' 'skipped -- set PW_RECALL_PROBES to "query=>expected;..." to check retrieval'
    } else {
        # recall.py takes its model from RECALL_MODEL_DIR, else from memory\models beside itself
        # (memory/recall.py:281#RECALL_MODEL_DIR). The .onnx is gitignored, so a worktree or a
        # fresh clone holds only the vocab there, and on 2026-12-04 every probe failed on
        # "bge-small.onnx not found" while retrieval itself was fine. The extension looks in the
        # stable home before any checkout (vscode-extension/extension.js:728#recallModelCandidates),
        # so the probes do too, unless RECALL_MODEL_DIR is already set. The board says which.
        $savedModelDir = $env:RECALL_MODEL_DIR
        $stableReady = (Test-Path (Join-Path $modelDir 'bge-small.onnx')) -and (Test-Path (Join-Path $modelDir 'bge-small.vocab.txt'))
        if ($savedModelDir) {
            Note 'recall probe model' "RECALL_MODEL_DIR, as set: $savedModelDir"
        } elseif ($stableReady) {
            $env:RECALL_MODEL_DIR = $modelDir
            Note 'recall probe model' "the stable home: $modelDir"
        } else {
            Note 'recall probe model' 'memory\models in this checkout; the stable home has no complete model'
        }
        foreach ($probe in $RecallProbes) {
            $hit = (& $py $recall $probe.k -k 3) -join "`n"
            Check "recall finds $($probe.v)" ($hit -match [regex]::Escape($probe.v)) "query: '$($probe.k)'"
        }
        $env:RECALL_MODEL_DIR = $savedModelDir
    }
}

# ------------------------------------------------------------------- env bits
Section 'Environment'
Check 'recall model at the stable home' `
    ((Test-Path (Join-Path $modelDir 'bge-small.onnx')) -and (Test-Path (Join-Path $modelDir 'bge-small.vocab.txt'))) `
    $modelDir

if (Test-Path $settings) {
    $ok = $true
    try { $cfg = Get-Content $settings -Raw | ConvertFrom-Json } catch { $ok = $false }
    Check 'settings.json parses' $ok ''
    if ($ok) {
        $events = @()
        if ($cfg.hooks) { $events = @($cfg.hooks.PSObject.Properties.Name) }
        # A Check only where the approval hook is registered (2026-10-20). A box that took the
        # memory features alone, where install.ps1 never ran, has no PostToolUse entry by design,
        # and this failed there on every run. Its absence is reported, not asserted.
        if ($events -contains 'PostToolUse') {
            Check 'PostToolUse hook still registered' $true ("events: " + ($events -join ', '))
        } else {
            Note 'PostToolUse hook' ("not registered (events: " + ($events -join ', ') + "). Expected where install.ps1 never ran, as on a box with the memory features only; run install.ps1 if this box should generalize approvals")
        }
        # NOT a Check. This was a FAIL asserting something the project deliberately
        # does not install and has measured does not fire here: a user SessionStart
        # entry is dropped on a box whose managed policy defines only PostToolUse
        # (measured -- a real session start and a /clear both left the compiled file
        # untouched while a PostToolUse canary fired 4/4). The extension's memory-dir
        # watcher is the real freshness mechanism and no policy can switch it off, so
        # a missing SessionStart entry is a fact to report, not a failure.
        $script:sessionStartRegistered = ($events -contains 'SessionStart')
    }
}

if (-not $ProbeRepos) {
    Note 'repo-scoped gates' 'skipped -- set PW_PROBE_REPOS to "name=path;name=path" to check them'
}
foreach ($repoPair in ($ProbeRepos | ForEach-Object { @{ n = $_.k; p = $_.v } })) {
    $local = Join-Path $repoPair.p 'CLAUDE.local.md'
    if (Test-Path $local) {
        $has = (Get-Content $local -Raw) -match [regex]::Escape($GATES_BEGIN)
        Check "$($repoPair.n): repo-scoped gates present" $has $local
        # Gitignored is the point: a personal standing order must not reach shared history.
        #
        # `git status --short` was the wrong question and could not fail on the
        # answer that matters. It prints nothing for an ignored file, and it
        # ALSO prints nothing for a file that is tracked, committed and
        # unmodified -- which is precisely the state this check exists to
        # forbid. Empty output, PASS, personal standing orders in shared
        # history. `check-ignore -q` asks the question directly: exit 0 means
        # git is ignoring the path.
        & git -C $repoPair.p check-ignore -q -- CLAUDE.local.md 2>$null
        $ignored = ($LASTEXITCODE -eq 0)
        $listed = & git -C $repoPair.p ls-files -- CLAUDE.local.md
        Check "$($repoPair.n): CLAUDE.local.md is ignored by git" `
            ($ignored -and [string]::IsNullOrWhiteSpace(($listed -join ''))) `
            "ignored=$ignored tracked=$(-not [string]::IsNullOrWhiteSpace(($listed -join '')))"
    } else {
        Check "$($repoPair.n): CLAUDE.local.md exists" $false $local
    }
}

# --------------------------------------------------------- freshness mechanism
Section 'Freshness (extension corpus watcher)'
# Do not expect the SessionStart hook to fire under a policy that sets allowManagedHooksOnly.
# Measured 2026-10-19 on Claude Code 2.1.293 and 2.1.301: with hooks restricted, NO user,
# project or --settings hook ran on the three events tried (PreToolUse, PostToolUse,
# UserPromptSubmit; SessionStart itself was not tried), so the per-event reading no longer
# holds. scripts/probe-user-hooks.js --run-claude repeats it (real Claude Code turns).
# What actually keeps gates fresh is the extension watching the memory dir. This is a real
# end-to-end test of that path, so it needs VS Code running with the extension active.
$memDir = Find-MemoryDir
$gateFile = if ($memDir -and $env:PW_GATE_MEMORY) { Join-Path $memDir $env:PW_GATE_MEMORY } else { $null }
if (-not ($gateFile -and (Test-Path $gateFile) -and (Test-Path $genFile))) {
    Note 'corpus watcher' 'skipped -- gated memory or compiled file not found'
} else {
    $before = (Get-Item $genFile).LastWriteTime
    # mtime only, no content change. Costs one file re-embed on the next recall, nothing else.
    (Get-Item $gateFile).LastWriteTime = Get-Date
    Write-Host "        touched a gated memory, waiting 10s for the debounced recompile..."
    Start-Sleep -Seconds 10
    $after = (Get-Item $genFile).LastWriteTime
    Check 'a memory edit triggers a recompile' ($after -gt $before) `
        ("compiled {0:HH:mm:ss} -> {1:HH:mm:ss}. FAIL here means VS Code is not running, the extension is not active, or gates are off." -f $before, $after)
}

# Report what is actually in settings.json rather than asserting a state. The old
# static wording claimed "registered but INERT" while the check beside it was
# failing for not being registered at all -- the two contradicted each other, and
# the wording won because it was the one a reader believed.
$hookNote = if ($script:sessionStartRegistered) {
    'registered, but INERT on this box (managed policy defines only PostToolUse, so user hooks on other events are dropped). Left in place because it works where policy allows it.'
} else {
    'NOT registered, which costs nothing here: it is measured not to fire under this box''s managed policy, and the extension''s memory-dir watcher is what actually keeps gates fresh. Register it only on a box whose policy defines SessionStart.'
}
Note 'SessionStart hook' $hookNote

# ------------------------------------------------- is the new code even loaded?
Section 'Installed extension'
# The dashboard changes, including the Memory gates card and the guidance button,
# live in the VSIX. Reloading VS Code re-runs whatever is INSTALLED, so a
# reload without a repackage shows none of it -- and looks like the feature is broken.
$installedDirs = @(Get-ChildItem (Join-Path $env:USERPROFILE '.vscode\extensions') -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like '*permission-wildcarding*' })
if ($installedDirs.Count -eq 0) {
    Note 'installed extension' 'none found under ~/.vscode/extensions -- CLI-only setup'
} else {
    $inst = $installedDirs | Sort-Object Name | Select-Object -Last 1
    $instJs = Join-Path $inst.FullName 'extension.js'
    $srcJs = Join-Path $repo 'vscode-extension\extension.js'
    if ((Test-Path $instJs) -and (Test-Path $srcJs)) {
        # Line endings folded first (2026-10-20). A released VSIX is built on CI from an LF
        # checkout and a Windows working tree is CRLF, so the raw hashes never matched an
        # installed release on any box, though the two files were the same code.
        $a = Get-TextHash $instJs
        $b = Get-TextHash $srcJs
        Check 'installed extension.js matches the repo source' ($a -eq $b) `
            "installed: $($inst.Name)  -- if this FAILS, package and install the VSIX before judging the eyes-only checks"
        $instGates = Join-Path $inst.FullName 'src\agent-gates.js'
        Check 'installed VSIX carries src\agent-gates.js' (Test-Path $instGates) `
            'package.mjs syncs repo-root src\ into the extension; a stale VSIX will not have it'
    } else {
        Note 'installed extension' "found $($inst.Name) but could not compare extension.js"
    }
}

# ------------------------------------------------------------------- summary
Write-Host ""
Write-Host "==============================================="
Write-Host " PASS $script:passed   FAIL $script:failed   INFO $script:warned"
Write-Host "==============================================="
Write-Host ""
if ($script:failed -gt 0) {
    Write-Host "If the only failure is 'installed extension.js matches the repo source',"
    Write-Host "the code is fine and just is not packaged yet:"
    Write-Host "    node scripts\package.mjs"
    Write-Host "    code --install-extension ai-acolyte-v<version-without-dots>.vsix"
    Write-Host "then reload VS Code and re-run this script."
    Write-Host ""
}

Write-Host "Eyes-only checks (open the Activity Bar dashboard):"
Write-Host "  1. A 'Memory gates' card exists and reads ON with a gate count matching"
Write-Host "     the 'compiled file is non-empty' line above. The corpus was re-gated"
Write-Host "     2026-09-10 with 5 scope:global memories, so ON is now the expected"
Write-Host "     state; OFF would mean the compile or the install regressed."
Write-Host "     (History, so this is not re-derived: it read 'ON - 6 gates' before the"
Write-Host "     2026-09-09 loss. None of those six names survived -- PW_GATE_MEMORY and"
Write-Host "     PW_RECALL_PROBES were unset in the shell AND in HKCU:\Environment, and"
Write-Host "     no permissionWildcarding key named a gate in VS Code's settings.json."
Write-Host "     The five current gates are re-authored, not recovered.)"
Write-Host "  2. Its button is quiet/bordered, NOT a big red bar, labelled 'Remove gates...'"
Write-Host "  3. 'Shell-style guidance' button is also quiet now, labelled 'Remove guidance...'"
Write-Host "     (it used to be a red 'Remove from 2 instruction files')"
Write-Host "  4. Clicking either opens a modal confirm; CANCEL must change nothing"
Write-Host "  5. The memory card's CPU LLM row reads 'ready (bge-small, 384-dim)',"
Write-Host "     not 'model not found'"
Write-Host "  6. No errors in Help > Toggle Developer Tools > Console mentioning"
Write-Host "     permission-wildcarding"
Write-Host ""

if ($script:failed -gt 0) { exit 1 }
exit 0
