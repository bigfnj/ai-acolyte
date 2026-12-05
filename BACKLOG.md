# Backlog

Open items, with the evidence that justifies each one.

Every closed item needs a checkable disposition: FIXED, CLOSED-VERIFIED,
DECLINED-MEASURED or ACCEPTED-RECORDED. Keep the disposition here or link its evidence
in `docs/engineering-record.md` before removing the open entry. Git history alone is
not a completion record. Read that engineering record before proposing work, including
refuted claims, retracted figures, measurement hazards and standing decisions.

Anything measured says so and names the date. Anything unverified says that too.

**Released 2026-12-04 as [1.10.3](https://github.com/bigfnj/ai-acolyte/releases/tag/v1.10.3).**
The annotated tag points to `02fe768`, the merge of [PR #2](https://github.com/bigfnj/ai-acolyte/pull/2).

CI on the PR:

- The first run, 47293232805, failed one job, Windows Node 24. The new real-thread test's 400 ms
  deadline lost a race with thread start-up, and its precondition failed. `f1996d3` gives it 3 s,
  and mutation M1 still fires on it.
- All eight jobs then passed on the PR (47293873176) and on main after the merge (47294363920).

The [Release VSIX workflow](https://github.com/bigfnj/ai-acolyte/actions/runs/47294791292) ran on
the release event:

- Its tests: 2,204 tests, 2,110 pass, 0 fail, 94 skips.
- The release-pruning step deleted the v1.10.0 release and kept its tag.
- The published `ai-acolyte-v1103.vsix` has SHA-256
  `a0ca8d2a5ae6dc1e903c01ab044b78606020160f902718a4b2968d6076b3b898`.
- All 69 entries match the local Windows build after normalizing text line endings. As a control,
  the same comparison against the installed 1.10.2 reports 11 differing files.

The published VSIX, unpacked and driven directly:

- `drive-installed.js` 17/17.
- `drive-vscode.js` dashboard group 6/6, which includes the default and review checks.
- The features group 7/7.

Before tagging, on the same box:

- The suite: 2,198 pass, 0 fail, 6 skips. Masked: 2,168 pass, 0 fail, 36 skips.
- Smoke 18/18 from the release worktree. `recall-py.sh` ALL PASS. `recall.py --lint` exit 0.
  Line references 307/307.
- The local VSIX: 17/17, and the real-editor groups 4/4, 5/5, 6/6 and 7/7.

An earlier full run under heavy load (another process took about 3.4 cores) failed four tests:

- a line-reference slip from the renderer edit, then fixed;
- two `EPERM` temp-folder cleanups, which passed on rerun;
- `probe-user-hooks.test.js` "a process the tree kill cannot reach does not keep the probe from
  finishing". This one failed identically on unmodified `origin/main` under the same load, and
  passed at `--test-concurrency=4`.

Not yet done:

- Installing on the development box, and `scripts/verify-release.ps1` after the reload, both the
  owner's.
- Moving the live-hook worktree to `v1.10.3` on the machine whose `settings.json` registers it.

**FIXED in 1.10.3: a dead Auto Learn worker no longer locks the window
out.** Reported 2026-12-03 on 1.10.2. The Auto Learn row read `error` ("Auto Learn is mid-scan")
for about 20 hours. A worker that ended without running its `finally` had left the shared policy
lock naming the still-live extension host's pid, so scans, the wildcarding pass and local drain
were refused until the window closed. The runner now gives each worker a lock token and, once
the thread has exited, removes a lock that still carries it. Each release is logged with how the
worker ended. Twelve mutations, all FIRED. Evidence and residuals are in the engineering
record, "A dead Auto Learn worker held the policy lock for the life of the window".

**FIXED in 1.10.3: the real-editor dashboard group failed at
"saved-permissions-mixed" on VS Code 1.149.0.** Found 2026-12-03.
`drive-vscode.js --review-runtime yes --dashboard-ui yes` gave 5 pass, 1 fail, with "dashboard
UI acknowledgement did not arrive within 60 seconds". The released 1.10.2 failed identically, so
the extension was not the cause. The renderer's `fillInput` selected the quick input's text with
a bare Ctrl+A key event, which no longer selected on 1.149.0. The second filter was typed onto
the first, `Bash(acolyte-saved-15:*)Codex`, as the failure screenshot showed. `fillInput` now
also clears what the box held with Delete and Backspace. The same group then passed 6 of 6
against the staged fix build, and its Codex-filter screenshot shows `Codex` alone.

**Auto Learn defaults in [1.10.2](https://github.com/bigfnj/ai-acolyte/releases/tag/v1.10.2).**
The transcript watcher waits for 120 seconds of quiet. The separate periodic check runs every
15 minutes. On first activation, the extension updates each explicitly saved former default at
the user and workspace levels. It records each setting separately so later edits survive reload.
The toggle tests cover on-demand scans while background scanning is off.

**Released 2026-12-02 as [1.10.1](https://github.com/bigfnj/ai-acolyte/releases/tag/v1.10.1).**
The tag points to `1d66931`, the merge of [PR #1](https://github.com/bigfnj/ai-acolyte/pull/1).
All eight CI jobs passed on the [release branch](https://github.com/bigfnj/ai-acolyte/actions/runs/46942860061)
and on [main](https://github.com/bigfnj/ai-acolyte/actions/runs/46943389596). The local suite
passed 2,179 tests with two platform skips. With SQLite masked, it passed 2,149 with 32 skips.
The post-merge audit passed 293 checks. The extension load audit below records the runtime changes.

The [Release VSIX workflow](https://github.com/bigfnj/ai-acolyte/actions/runs/46944116071)
ran on the tag by manual dispatch. Its artifact was attached to the release and downloaded again.
All 68 entries matched the tested Windows build after normalizing text line endings. The published
`ai-acolyte-v1101.vsix` has SHA-256 `57ab014368ec9fc6f140695fb531ccc03ec4ae01cd951e6d93eaad5a33f5d3e9`.
Installing that download in an isolated VS Code profile passed all 17 packaged-handler checks
and all six real-editor dashboard and review checks.
Manual dispatch skips release pruning, so the previous three releases were still listed at verification.

**Released 2026-10-26 as 1.10.0.** The tag `v1.10.0` is at `13e5de4`, the `--no-ff` merge of
`release/1.10.0` (`fix/renamed-reference` and `feat/codex-consolidation`, built in parallel). It came
from the owner's Problems panel: `missing-reference` warnings on Codex's MEMORY.md that were true but
unexplained. A cited rollout summary Codex renamed now reads `renamed-reference` and links its
current file; the Codex memory card and Inspect show Codex's consolidation job, read from one row of
its jobs table, with a `consolidation-failed` warning on MEMORY.md and, on Windows, git's own
`safe.directory` remedy. The record has both under "Renamed rollout summaries" and "Codex memory
consolidation: why MEMORY.md stopped changing". CI is green on all 8 jobs on the integration (run
40392965000), the release commit (40393288252) and the merge (40394565108). The published
`ai-acolyte-v1100.vsix` (release.yml run 40394614979) matches the local build in all 67 entries
apart from line endings; the keep-three rule pruned v1.9.4. The full suite ran on CI only, as for
1.9.6; locally the touched and dependent files, 553 tests: 552 pass, 0 fail, 1 skipped (masked view
526 pass, 0 fail, 27 skipped, the `node:sqlite` tier), plus 12 mutations, all FIRED (each branch's
four required and two more). Smoke 19 of 19 on main (18 of 18 from the release worktree, which skips
the state-file check by design); 307 of 307 line references. `drive-installed.js` 17 of 17 staged
and installed; `drive-vscode.js` 4 of 4, 6 of 6 and 6 of 6, and the features group 7 of 7 after
`176223d`, including the new renamed-reference check in a real editor. On the live store, the 6
stale citations read `renamed-reference` with targets that exist, and the card line read the v1 and
v2 jobs as failing at the git step. The cause was fixed on the box itself (git `safe.directory` for
the two memory folders; Codex runs elevated, the git it starts does not), and a one-off repointed
the 6 citations, after which the store reads 0 diagnostics. Found while releasing: the real-editor
features group had expected the pre-1.8.0 button text since `f5af822` and stopped at its fourth
check (fixed in `176223d`). Not yet seen: a Codex consolidation succeeding after the fix, which needs
Codex to start a session. The live worktree is on `v1.10.0` and the hook exits 0.

**Released 2026-10-20 as 1.9.6.** The tag `v1.9.6` is at `cec5058`, the `--no-ff` merge of
`release/1.9.6`. It reads the sessions of Codex 0.162/0.163 (the owner's report: an active session's
approvals were not reflected): the Agent sessions card takes a Codex session's activity from its last
record and does not list guardian review threads; a code-mode cell of several literal commands is
credited from its printed results; a guardian rejection is withheld; evidence revision 5. The record
has it under "Codex 0.162/0.163 sessions". CI is green on all 8 jobs on the release branch (run
39516934569) and on the merge (39517500636). The published `ai-acolyte-v196.vsix` (release.yml run
39517808321) matches the local build in all 66 entries apart from line endings; the keep-three rule
pruned v1.9.3. The full suite ran on CI's six Node legs and not locally (the owner asked that this box
be spared heavy runs); locally the touched tests, 140 of 140 and 145 of 145, plus every new test's
mutations (12, all FIRED). Smoke 19 of 19 with settings.json unchanged (464 allow, 13 deny); installers
37 of 37 under Windows PowerShell 5.1; 307 of 307 line references. `drive-installed.js` 17 of 17
staged and installed; `drive-vscode.js` 4 of 4, 6 of 6 and 6 of 6. The live worktree is on `v1.9.6`
and the hook exits 0.

**Released 2026-10-20 as 1.9.5.** The tag `v1.9.5` is at `cd81845`, the `--no-ff` merge of
`release/1.9.5` (built on the other box's `6d91a92`). The MEMORY.md entry count is a count, never a
budget: guard revision 5, no editor diagnostic or colour, no `LINT_ENTRY_WARN` (the owner's call; the
record has it under "The MEMORY.md entry count"). CI is green on all 8 jobs on the release commit
`d786745` (run 39485740247), on `b36cec9` (39486981392) and on the merge (39487511913). The published
`ai-acolyte-v195.vsix` (release.yml run 39487984863) matches the local build in all 66 entries apart
from line endings; the keep-three rule pruned the v1.9.2 release. Suite on the release branch: 2074
tests, 2068 pass, 0 fail, 6 skipped (masked view 2050 pass, 0 fail, 24 skipped); the first full run
had one failure, a Codex version read that came back null under load, gone on the rerun and absent
when the likely file ran alone twice. Smoke 18 of 18 with settings.json unchanged (457 allow, 13
deny); every bash harness ALL PASS; installers 37 of 37 under Windows PowerShell 5.1; 307 of 307 line
references. `drive-installed.js` 17 of 17 staged and installed; `drive-vscode.js` 4 of 4, 6 of 6 and
6 of 6, the MCP group after `b36cec9` made the drive's root under the temp directory's real path (it
failed on this box's 8.3 `TEMP`). The live worktree is on `v1.9.5` and the hook exits 0.

**Cleared 2026-10-20 for 1.9.4.** A fourth full audit, of what 1.9.2 and 1.9.3 changed, with a
stricter bar (a reproduction or a trace), filed 22 rows, none above LOW, and verified the eight
seeds this file held (rows K1, K2, K5, X1, H2, H4, H5 and H6): 19 FIXED and 3 CLOSED-VERIFIED. The
leftovers its fix packages noticed are each given a disposition in the same record section, so
none is queued here. Every row and the evidence are in `docs/engineering-record.md` under "The 1.9.4
audit clearance: the fourth pass (2026-10-20)".

**Released 2026-10-20 as 1.9.4.** The tag `v1.9.4` is at `572fb36`, the `--no-ff` merge of
`release/1.9.4`. CI is green on all 8 jobs on `f93a547` (run 39478664947) and on the merge
(39479318907); two earlier runs on the branch hung on node 20 / Windows until a test cleanup was
made synchronous (the record has the bisection). The published `ai-acolyte-v194.vsix` (release.yml
run 39479329502) matches the local build in all 66 entries apart from line endings. Against the
installed 1.9.4: `drive-installed.js` 17 of 17 and `drive-vscode.js` 4 of 4, 6 of 6 and 6 of 6.
Suite on the integration: 2073 tests, 2067 pass, 0 fail, 6 skipped (masked view 0 fail).

**Cleared 2026-10-20 for 1.9.3.** A third full audit, of what 1.9.2 changed, filed 23 rows, none
above LOW, and verified the six seeds this file held: 21 FIXED (15 by mutation-tested commits, 5 corrections to
published text, and H1 a cleanup whose revert is an equivalent mutant), one DECLINED-MEASURED and one
ACCEPTED-RECORDED (corrected 2026-10-20 by the fourth pass, from "20 FIXED ... two ACCEPTED-RECORDED"). The six seeds are rows T2, T4, C3, P6, P4 and P2.
Every row and the evidence are in `docs/engineering-record.md` under "The 1.9.3 audit clearance:
the third pass (2026-10-20)".

**Released 2026-10-20 as 1.9.3.** The tag `v1.9.3` is at `72f600a`, the `--no-ff` merge of
`release/1.9.3`. CI is green on all 8 jobs on the integration (run 39445718161), the release commit
(39446196365) and the merge (39446741923). The published `ai-acolyte-v193.vsix` (release.yml run
39446782793) matches the local build in all 66 entries apart from line endings. Against the
installed 1.9.3: `drive-installed.js` 17 of 17 and `drive-vscode.js` 4 of 4, 6 of 6 and 6 of 6.
Suite on the integration: 2063 tests, 2057 pass, 0 fail, 6 skipped (masked view 0 fail).

**Cleared 2026-10-20 for 1.9.2.** A second full audit, of what 1.9.1 changed, filed 22 rows
(one MED, none HIGH), 21 distinct (S7 repeats R2; WP-B found L2b while fixing L2). 20 of the
distinct findings are FIXED with mutation-tested commits and one is ACCEPTED-RECORDED;
every row and the evidence are in `docs/engineering-record.md` under "The 1.9.2 audit clearance:
the second pass (2026-10-20)". The MED finding was a false sentence in the 1.9.1 notes and README
(that 1.9.0's probe passed `--strict-mcp-config`); both release bodies and the README are corrected.

**Released 2026-10-20 as 1.9.2.** The tag `v1.9.2` is at `c362e77`, the `--no-ff` merge of
`release/1.9.2`. CI is green on all 8 jobs on the integration (run 39433523576), the release commit
(39433997268) and the merge (39434463316). The published `ai-acolyte-v192.vsix` (release.yml run
39434481542) matches the local build in all 66 entries apart from line endings. Against the
installed 1.9.2: `drive-installed.js` 17 of 17 (guard copy at revision 4) and `drive-vscode.js` 4 of
4, 6 of 6 and 6 of 6 in the same three groups. Suite on the integration: 2048 tests, 2042 pass, 0
fail, 6 skipped (masked view 0 fail); smoke 18 of 18. `scripts/verify-release.ps1` waits for the
owner's next VS Code reload.

**Cleared 2026-10-20 for 1.9.1.** The six entries open at 1.9.0 and the 65 findings of the full
audit run after it were each taken to a disposition: FIXED with a mutation-tested commit,
DECLINED-MEASURED with its number, CLOSED-VERIFIED, or ACCEPTED-RECORDED. All 70 rows, the
integrator's own six and the evidence are in `docs/engineering-record.md` under "The 1.9.1 audit
clearance (2026-10-20)", where B1 to B6 are the six entries this file held.

**Released 2026-10-20 as 1.9.1.** The tag `v1.9.1` is at `8aab0ed`, the `--no-ff` merge of
`release/1.9.1`. CI is green on all 8 jobs on the merge (run 39416832500) and on the release
branch (39416456795); the first branch run (39413648790) failed on Node 20 and 22 alone, 16 tests
cancelled by a test's wait on an unref'd timer, fixed in `dd8543c`. The published
`ai-acolyte-v191.vsix` (release.yml run 39416884826) matches the local build in all 66 entries
apart from line endings. Against the installed 1.9.1: `drive-installed.js` 17 of 17 (its
open-threads check now drives Refresh, off, on and off) and `drive-vscode.js` 4 of 4, 6 of 6 and
6 of 6 in the same three groups as 1.9.0. Suite at `b458ed1`: 2028 tests, 2022 pass, 0 fail, 6
skipped (masked view 0 fail); smoke 18 of 18. `scripts/verify-release.ps1` was not run, because
it follows a VS Code reload; it is the owner's step. The v1.9.0 release notes were corrected the
same day (the probe's 5 s timer, one spawn race, the status block, the guard's rule).

**Cleared 2026-10-20 for 1.9.0.** All five entries open on 2026-10-19 were re-verified against the
tree and closed: the spawn-timing family FIXED, the worker-runner cancellation DECLINED-MEASURED,
the `agents:` entry and its rampage-drain note CLOSED-VERIFIED, the workspace-tighten entry
CLOSED-VERIFIED with its two ACCEPTED-RECORDED residuals moved into the record, and the VS Code
acceptance entry CLOSED-VERIFIED. Each disposition and its evidence is in `docs/engineering-record.md`
under "The 1.9.0 backlog clearance (2026-10-20)".

**Released 2026-10-20 as 1.9.0.** The tag `v1.9.0` is at `8324b6d`, the `--no-ff` merge of
`release/1.9.0`. CI is green on all 8 jobs on the merge (run 39402040201) and on the release branch
(runs 39400001253 and 39401520799), and the Python job's new `test/threads-compile.sh` step ran on
GitHub ("24 indexes, 12 past a budget", ALL PASS). The published `ai-acolyte-v190.vsix` (release.yml
run 39402110398) matches the local build in all 66 entries apart from line endings. Against the
installed 1.9.0: `drive-installed.js` 17 of 17 (two new checks: the MEMORY.md guard end to end
through the packaged copy, and open threads through the packaged recall.py), and `drive-vscode.js`
4 of 4 by default, 6 of 6 with `--review-runtime yes --dashboard-ui yes` (now reading the Claude
memory card's guard and open-threads lines from the real webview), and 6 of 6 with `--mcp-only yes
--review-runtime yes`. Suite at the merge: 1966 tests, 1960 pass, 0 fail, 6 skipped (masked view 0
fail); smoke 18 of 18. The live worktree is on the other development box, so moving it is a step
for that machine (the record's clearance section says why). 1.9.0 adds the MEMORY.md guard, the
Open threads block and Toggle Auto Learn, makes `autoLearn.enabled` tighten-only, and fixes one
Windows spawn race (a tree kill its caller started now also reads as ended, a contract rather than
a visible fault; corrected 2026-10-20 from "two races"); the record has a section for each.

**Cleared 2026-10-13 for 1.6.2.** Every entry open on that morning was re-verified against
the tree and given a disposition; they are recorded in `docs/engineering-record.md` under
"The 1.6.2 backlog clearance (2026-10-13)" and removed from here. Two had rotted in the way
this file warns about: five of the "seven surviving mutants" had been killed three days before
the tracker was restored claiming otherwise, and an option key listed as having no supplier had
three. What is below is only what is still in flight, plus what that work found.

**Released 2026-10-19 as 1.8.1.** The tag `v1.8.1` is at `82268a2`. CI is green on all 8 jobs. The published
asset matches the local build in all 62 entries, the drives passed 15 of 15 and 6 of 6, and the live worktree
has moved to the tag. The dashboard rows sit in the user's order, in three labelled groups:
Activity (Agent sessions, Auto Learn), Memory & instructions (Claude memory, Codex memory, Memory gates,
Shell-style guidance) and Permissions (Project-local, Permission tools, Saved permissions).

**Released 2026-10-19 as 1.8.0.** The tag `v1.8.0` is at `09219e5`. CI is green on all 8 jobs, reached
through a stretch of GitHub API 502s and queued runners. The published asset matches the local build in all 62
entries, the drives passed 15 of 15 and 6 of 6, and the live worktree has moved to the tag. The Claude memory and Codex memory rows have the same layout and actions,
as the user asked. Claude memory gains Search (`recall.py --json`), Inspect memory sources, a gates line
and the Claude Code version. Codex memory gains the CPU model line, four figures (its summary's tokens
and lines, files, embedded passages) and an issues line. The record has it under "The two memory cards".

**Released 2026-10-19 as 1.7.2.** The dashboard's Memory row is now Claude memory, to match the Codex
memory row beside it. It was named before Codex support existed, and its row key is unchanged.
Evidence recorded 2026-10-20: Tests and Release VSIX green for `3e8ba86`, and the published asset
matches a local build of the tag in all 61 entries apart from line endings.

**Released 2026-10-19 as 1.7.1.** Each Agent sessions row is laid out on two lines: the badge
and folder name, then the details beneath. As one flex row, the details squeezed the folder name
to one character wide in a narrow sidebar (the user's screenshot). The header line now reads "watching
Claude & Codex history", with the settings path on its hover. Evidence recorded 2026-10-20: Tests and
Release VSIX green for `4fe6a32`; the release itself was pruned by the keep-three rule, so its asset
can no longer be compared.

**Released 2026-10-16 as 1.7.0.** The tag `v1.7.0` is at `0c7ad66`. CI is green on all 8 jobs. The
published asset matches the local build in all 61 entries, apart from line endings. The installed
drive passed 15 of 15 and the real-editor drive 6 of 6. The live worktree has moved to the tag.
The Saved permissions card counts how often each Claude rule
is used and offers the rules with no use found for review. A new Agent sessions row lists the
sessions active in the last 15 minutes. Both came from AgentFlow. The record has them under
"Rule use and agent sessions, from AgentFlow", including the AgentFlow features that were declined.

**Released 2026-10-16 as 1.6.8.** The tag `v1.6.8` is at `bb5c6d8`. CI is green on all 8 jobs.
The published asset matches the local build entry by entry, apart from line endings. The
real-editor drive passed 6 of 6 on VS Code 1.142.0, and the live worktree has moved to the tag.
Auto Learn now reads the `.jsonl.zst` files Codex compresses idle rollouts into, which ends the
second "scan degraded" false alarm. The record has it under "Codex compresses idle rollouts to
`.jsonl.zst`".

**Released 2026-10-15 as 1.6.6 and 1.6.7.**
- 1.6.6 (`36696ec`): the Claude Code strip model is checked on each update.
- 1.6.7 (`f1407bf`): workspace settings may only tighten Auto Learn and the drain.

The live hook now runs a release worktree, moved to each new tag (first done for v1.6.7). The
record has the details under "Decided 2026-10-15: the live hook".

**Released 2026-10-15 as 1.6.5** (tag `v1.6.5` at `6f6ed60`, CI green on all 8 jobs including the new
Python gate-edit job, the asset verified entry by entry). It ports rampage's memory-gates work: G1–G7
hardening, per-agent gates and retire/restore. It also reports gates found in other stores. **1.6.4** (`35c3358`) fixed the silent Review button.
**Released 2026-10-14 as 1.6.3** (tag `v1.6.3` at `1fb294a`, CI green on all 7 jobs, the published
asset verified entry by entry against the local build). Every finding from the 1.6.3 confirmation
audits, their follow-up waves and the final pre-tag audit is fixed or recorded in
`docs/engineering-record.md`. What follows is only what is still open.

The pattern worth naming, still true: **an entry rots in a way its own prose cannot show.**
Re-verify before acting on anything here, including this paragraph.

---

## Extension load audit (2026-12-02)

| Disposition | Change and verification |
| --- | --- |
| FIXED | The release verifier's header now discloses that a semantic recall probe can refresh a stale search index. Its executable body matches the release tag. |
| FIXED | Hidden background scans skip both candidate projections. Scan now reads one fresh overview. Each eligible candidate gets one coverage decision. The projection and coverage tests in `test/auto-learn-toggle.test.js` and `test/auto-learn-ui.test.js` fail against the preceding code. |
| FIXED | Transcript appends use the configured debounce delay without rereading settings. Turning Auto Learn off cancels a pending scan and stops appends from scheduling another. `test/extension-activation.test.js` exercises the watcher and configuration listener. |
| FIXED | Session updates redraw the Agent sessions card. Scan start updates the busy controls. Other dashboard refreshes can reuse the Claude memory report until a corpus or configuration change, with a five-minute fallback. `test/dashboard-view.test.js` checks visibility, stale data and failures. |
| FIXED | Native Codex memory diagnostics and passive gate maintenance can share a corpus read. Gate writes verify current sources under lock. The native gate and memory snapshot tests cover concurrent changes, source edits during review and teardown. |
| FIXED | A dedicated cross-window lock coordinates rule-use counts. A contender skips the duplicate pass, and the winner checks freshness and the current allow list before publishing. `test/rule-usage-coordination.test.js` exercises independent hosts, crashes, termination and stale answers. |
| FIXED | An unavailable history root, a vanished transcript or a partial recount cannot publish false zero-use totals. `test/rule-usage-inventory.test.js` distinguishes inaccessible history from a readable empty folder. |
| FIXED | Extension teardown cancels its six-second deadline after child cleanup finishes. The activation regression tracks live timer handles through folder changes, panel disposal and teardown. |
| FIXED | The line-reference tests give their Git children the exact path of each disposable repository. The ownership check now works when Windows assigns a different owner to the fixture. All 18 reference tests passed in that environment. |
| FIXED | Reloading while a scan was yielding, a second command was waiting for it, or a Review picker was open could dispatch a worker in the new activation or replay old errors. Four regression cases in `test/extension-lifecycle-async.test.js` fail on the previous implementation. They now pass, along with the existing late-command feedback test. |
| FIXED | A visible idle dashboard now refreshes memory on reconciliation, reports session discovery errors and recovery, and keeps its session timer when an older view finishes closing. The dashboard tests exercise each transition. |
| FIXED | Native memory lint and gate maintenance now share a slow activation read and compatible periodic work. Filesystem events invalidate earlier reads before either consumer can reuse them. Only a fresh inspection can clear reported gate lock contention. The snapshot, lint and gate tests cover both completion orders. |
| FIXED | A rule-use lease can recover after PID reuse or a failed unlink. Only the active count renews it. A displaced count cannot publish. A failed count records a shared 24-hour retry interval keyed to the effective policy. Count now bypasses that interval. Real workers and independent-window fixtures exercise recovery, successful retry and publication with the lease held. |
| FIXED | Rule-use counts now identify the allow list and all user and managed blockers. Windows observe a completed recount or shared failure. A stale or incomplete result cannot authorize the no-use removal, including after confirmation. The dashboard, picker and coordination tests cover policy changes before the worker starts, while it runs and while the dialog is open. |
| CLOSED-VERIFIED | A session tick updates the last-write age from its timestamp without reloading the other cards. The manual native-memory inspection can share a read-only snapshot with lint. The native gate writer rereads sources under lock. |
| FIXED | The spawn census now follows rule-use cancellation through its shared worker-stop function. Its previous assertion required an inline call at the old location. Both the census and the real worker teardown tests cover the new path. |
| FIXED | During extension reload, a closing dashboard could clear the replacement window's session timer. Dashboard callbacks now check their activation and view, and disposal verifies the interval handle. A two-activation regression exercises late messages, rendering and disposal. |
| FIXED | Removing a rule from the no-use picker rechecks eligibility inside the settings writer, under the policy lock. A policy edit at the writer's reread or a confirmation answered after reload preserves both settings and backup. A positive control verifies that a still-eligible, confirmed removal updates both. |
| ACCEPTED-RECORDED | Cooperating settings writers share the policy lock. For external editors, the writer compares the settings bytes immediately before replacement. An external write in the gap between that comparison and the operating system's replacement remains possible. |
| ACCEPTED-RECORDED | A known-policy history failure, including a missing history root, backs off for up to a day. Count now can retry as soon as the files appear. A worker crash before it identifies its policy leaves the shared cache alone and can retry at a later scheduled check. A reused live PID can hold the recount lease for at most an hour after renewal stops. These limits preserve recovery while keeping background scans bounded. |
| ACCEPTED-RECORDED | If another editor has already removed the selected rule, the picker uses the same message as other stale selections. It leaves settings and backup alone. A retired dashboard registration ignores a late resolve. The successor registration owns rendering and commands. |

On 2026-12-02 a local synthetic workload used 240 candidate families and 180 allow rules.
Median review filtering fell from 13.89 ms to 7.28 ms across nine alternating pairs after
warm-up. Each run returned the same 180 covered and 60 uncovered families. This measures
the filtering operation. Whole-window responsiveness needs a representative editor workload.

Runtime commit `756cf12` passed 2,179 local tests with two POSIX-only skips on Windows.
The post-push audit passed 434 checks. The extracted VSIX passed 13 real-editor checks and
17 packaged-handler checks. CLI and hook smoke passed 19 of 19. All eight jobs passed in
GitHub Actions run [46935475359](https://github.com/bigfnj/ai-acolyte/actions/runs/46935475359).
The final independent AgentBroker review ran 201 focused tests on an archive of that commit
and accepted the dashboard ownership and guarded-removal changes.

## Open

**A catch-up scan on the development box ran 219 s against the 300 s worker deadline
(2026-12-03, measured once, not investigated).** It was the first scan after the
orphaned-lock outage: 10:40:39 pm to 10:44:18 pm by the lock file and the state file's write
time, on the installed 1.10.2. It reported 6,427 files and 21,607 observations, with
562,130,123 bytes still deferred across 9 partial transcripts. The previous good scan, at
2:14 am, read 242 observations. `autoLearnWorkerRunner.js` sizes its deadline against "a real
scan on this box measures 117-142 ms", which no longer holds for this corpus after a backlog.
A scan that crosses the deadline is reaped and its work lost. Before the orphaned-lock fix it
also locked the window out, which makes a timeout the likely, but unconfirmed, cause of the
2:25 am orphan. Where the 219 s goes is not measured: transcript reads under the 64 MB ingest
cap, the Codex history-store check, or state serialisation.

**`test/dashboard-project-trust.test.js` "the Codex version probe a push started pushes once
when it lands, and then stops" can fail under load (2026-12-04, seen once by name).** After
opening the gate, the test waits for any new push, not the probe's own, so an unrelated
dashboard push that lands first leaves the next assertion reading a blank `codexMemory.cli`
(`null !== '0.161.0'`, after 6.8 s). It failed inside a `scripts/verify-release.ps1` run that
started minutes after a window reload, with the extension scanning; the file then passed alone
3 of 3. An earlier full run in that session failed unnamed and may have been the same test.
Likely fix: wait for a post whose `codexMemory.cli` is set, then assert the push count.

**A rule-use count ended without publishing and said why only on the dashboard (2026-12-04,
once, not investigated).** On the installed 1.10.3 the count started at 5:16:57 pm held
`rule-usage.lock` for 13.5 minutes and released it at 5:30:31 pm, but `rule-usage.json` kept
its 1:59 pm write and no incomplete marker appeared. `settings.json` had not changed since
1:40 pm, which rules out `stale`, and the saved result was older, which rules out
`superseded`. That leaves a worker that exited without answering or a lost lease; the host's
working set rose from 753 MB to 1,341 MB during the count. The outcome is kept only in
`ruleUsageError` in `vscode-extension/extension.js`, shown on the Saved permissions card and
never written to the Acolyte channel. The comment on `countOffThread` says a pass takes about
10 s.

---

## Deliberately not here

Three classes of thing were moved out of this file rather than closed, because they are not
queue items:

**Declines with a number** live in `docs/engineering-record.md` under "Optimizations
measured and DECLINED" and "The 2026-09-25 measurement pass". Do not re-derive them.

**Owner decisions** live in the record under "Deferred by the maintainer": the CLI drain
trust gap, the two stat-keyed caches, the text-only privacy gate, the transcript-corpus
backup, the 2026-10-13 decision that the CLI ships inside the extension only, and the
screenshots, which stay until a re-capture.

**Standing limits** are stated where they bite rather than tracked here: Codex managed
requirements are read only from the local bundle cache; Codex account identity is
deliberately never read because that would mean opening `~/.codex/auth.json`; and the
Claude Code allow-path model (the 39 known-safe environment variables and the wrapper
stripper in `src/permission-match.js`) was read from Claude Code 2.1.296, because the public
docs list neither. Since 2026-10-15 the variable list is checked automatically on each Claude
Code update: the extension re-reads it once per new binary and warns when it differs
(`src/claude-strip-model.js`). A list change still needs a release, and the wrapper stripper
and value class are still re-read by hand. The MEMORY.md guard cannot be exercised live on the
development box, whose managed policy restricts user hooks (`--memory-guard probe` reads
"restricted"): it is verified by tests that spawn the hook with Claude Code's payloads, and by the
packaged-copy drive. Two things wait for a box where user hooks run: an end-to-end check that the
exit-2 reason reaches the model, and the `if` filter (`Edit(//**/MEMORY.md)`), whose matching for
`Write` could not be observed, so the hook filters in-process and pays a node start per Write or Edit.
