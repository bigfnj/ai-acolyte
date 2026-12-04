# Changelog

Notable changes in each release, newest first. Builds are attached to each release on the
[Releases page](https://github.com/bigfnj/ai-acolyte/releases). That page keeps the three newest
releases, and every version stays buildable from its git tag. Versions before 1.6.0 are not
listed here; their tags, from `v1.0.0` on, are in the repository.

The feature inventory and its evidence are in
[docs/codex-compatibility.md](docs/codex-compatibility.md). The reasoning behind each fix is in
[docs/engineering-record.md](docs/engineering-record.md).

## 1.10.3 (2026-12-04)

**Stops a failed Auto Learn worker from locking the window out.** A worker that was stopped at
its deadline, or crashed, could leave the shared policy lock behind. Every scan then reported
"Auto Learn is mid-scan" until the window closed, and the wildcarding pass and local drain were
blocked too. The extension now removes that lock once the worker has exited, and writes a line
to the **Acolyte** output channel saying how the worker ended.

## 1.10.2 (2026-12-02)

**Spaces out automatic history scans.** By default, Auto Learn waits for 2 minutes of quiet
after the last transcript change. A separate timer checks for missed changes every 15 minutes.
On upgrade, a saved 20-second quiet period or 5-minute interval moves to its new default once.
Other custom timings carry over, and you can choose the old timings again afterward. Use
**Scan now** to check new history on demand.

## 1.10.1 (2026-12-02)

**Reduces background work while agents are busy.** Session updates refresh just the Agent
sessions card, hidden scans skip building the review list, and editor windows share rule-use
recounts. Turn off Auto Learn to pause scheduled scans. **Scan now** still checks new history
using your selected learning mode.

## 1.10.0 (2026-10-26)

**Explains a stale Codex `MEMORY.md`.** A reference to a rollout summary that Codex has since
renamed reads `renamed-reference` and links the summary's current file, instead of "missing or
unreadable". The Codex memory card shows whether Codex's own memory consolidation is
succeeding, from one status row of Codex's jobs table, read-only. On Windows, when git refuses
a memory folder that an elevated Codex created, the card and the Problems entry quote git's own
`safe.directory` remedy, which the extension never runs.

## 1.9.6 (2026-10-20)

**Reads the newest Codex builds' sessions.** On Codex 0.162 and 0.163, a code-mode cell that
runs several commands is credited when every printed result exited 0, so Auto Learn learns from
approved escalations again. A command the guardian reviewer rejected is no longer counted as a
failure. The Agent sessions card shows a Codex session while it works, with its spawned workers
counted, instead of the reviewer's own threads.

## 1.9.5 (2026-10-20)

**Makes the number of `MEMORY.md` entries a count, never a warning.** The 16-entry ceiling the
editor began warning about in 1.9.1 was never measured, and an index that gives every memory its
own line could not get under it. It is gone from the Problems panel, the status bar colour, the
MEMORY.md guard and `recall.py --lint`; the line, byte and line-length budgets stay.

## 1.9.4 (2026-10-20)

**Fixes what a fourth audit found.** A run with words but no verb is refused rather than treated
as a hook event (`wildcard-perms gates status` used to rewrite settings.json). `--learn` checks
its subcommand before it saves `--mode`. The hidden-character set is Unicode's
Default_Ignorable_Code_Point (17.0), with a test that fails on any unplaced format character.
`recall.py` prints memory text and file names escaped in its search, `--list`, `--lint` and
compile output.

## 1.9.3 (2026-10-20)

**Fixes what a third audit found.** Every CLI verb refuses an option or a word it does not read
before anything runs (`--drain --dryrun` used to run a real drain). Memory gate bodies lose
invisible characters when they compile, and `recall.py --lint` names the gate. Memory text
reaches the terminal with its control characters escaped or shown as `?`. The two hook probes
always settle and say a cleanup they could not finish.

## 1.9.2 (2026-10-20)

**Fixes what a second audit found.** The CLI runs one verb at a time (a second verb used to be
dropped without a word). The hook probe is ended by a window reload and always answers about
2 s after its deadline. The MEMORY.md guard no longer judges a trailing-dot spelling of the index
against an empty file. Open threads offer Refresh only where a compile can run, and thread text
loses invisible format characters as well as control and bidi ones.

## 1.9.1 (2026-10-20)

**Fixes what an audit of 1.9.0 found.** The guard's probe no longer reads an exit 0 without an
unknown-command message as hooks being allowed. **AI Acolyte: Check whether Claude Code runs
user hooks** asks on demand. Open threads compile off the extension host, and a healthy
MEMORY.md's saves no longer start a compile. Turn off open threads works in every state, and the
INDEX line names the index it measured.

## 1.9.0 (2026-10-20)

**Keeps the memory index lean.** An optional MEMORY.md guard hook refuses an edit after which the
index ends past a budget and is worse than before. An Open threads block carries each memory's
open status into every session in place of index lines. Toggle Auto Learn switches Auto Learn
from the dashboard (a workspace may now only turn it off). One Windows process-spawn race is
fixed (the Codex version probe inherited another spawn's pipes, so it read "timed out"), and a
tree kill its caller started now reads as ended.

## 1.8.1 (2026-10-19)

**Groups the dashboard rows** under Activity, Memory & instructions and Permissions, with Agent
sessions first.

## 1.8.0 (2026-10-19)

**Gives the two memory rows the same features.** Claude memory gains Search, Inspect memory
sources, a gates line and the Claude Code version. Codex memory gains the CPU model line, four
figures and an issues line.

## 1.7.2 (2026-10-19)

**Renames the Memory row Claude memory**, to match Codex memory beside it.

## 1.7.1 (2026-10-19)

**Lays each Agent sessions row out on two lines**, so a long folder name is no longer squeezed to
one character wide, and the header line reads "watching Claude & Codex history".

## 1.7.0 (2026-10-16)

**Shows how often each saved rule is used, and which agent sessions are active.** The Saved
permissions card counts each Claude allow rule's use over all your transcripts and offers the
rules with no use found for review. A new Agent sessions row lists the Claude and Codex sessions
active in the last 15 minutes.

## 1.6.8 (2026-10-16)

**Reads the Codex transcripts Codex compresses.** Codex rewrites an idle rollout as
`.jsonl.zst`, and Auto Learn now reads those as it reads plain ones, so they no longer show as
missing threads and a false "scan degraded".

## 1.6.7 (2026-10-15)

**Lets a workspace only tighten Auto Learn.** A repository's settings can lower the mode, raise
the threshold, or turn Codex export or the local drain off, but never loosen them.

## 1.6.6 (2026-10-14)

**Warns when a Claude Code update changes its safe-variable list**, checked once per new Claude
Code binary in the background.

## 1.6.5 (2026-10-14)

**Added per-agent memory gates and retire/restore.** A gate marked `agents: [codex]` reaches only
Codex, one gate can be switched off and back on, gates compile and install atomically, and gates
in other memory stores are reported instead of silently ignored.

## 1.6.4 (2026-10-14)

**Made Review answer every click.** The Auto Learn card counts only what Review can act on, and
Review shows progress, waits for a scan already running and says plainly when nothing needs
review.

## 1.6.3 (2026-10-14)

**Fixed what a post-release audit of 1.6.2 found.** The dashboard never blocks the extension
host, a missing Codex root holds an Auto Learn rebuild open, informational rules are proposed
again, the Codex exporter refuses every prefix that can run an unpinned program, and the hook
registers asynchronously.

## 1.6.2 (2026-10-13)

**Stopped two false dashboard warnings** and follows Codex 0.161.0 and Claude Code 2.1.296's own
matching.

## 1.6.1 (2026-09-29)

**Combines Claude and Codex in one Saved permissions list.**

## 1.6.0 (2026-09-28)

**Adds core Codex feature coverage**, including **Show Codex rules** and **Restore Codex rules**,
described under "Claude Code and Codex support" in [docs/guide.md](docs/guide.md).
