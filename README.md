# AI Acolyte

Fewer permission prompts for Claude Code and Codex, and standing orders that both agents read in
every session.

*Formerly Permission Wildcarding. The extension ID, every command ID and every setting key are
unchanged, so an existing install upgrades in place.*

## Executive summary

Claude Code and Codex ask before they run a command, and each approval is saved as a rule for the
command you approved. The same tools keep asking in slightly different forms, and the habit that
builds is clicking yes without reading.

AI Acolyte is a VS Code extension and a command-line tool, and it cuts those prompts down in two
ways. It widens each Claude Code approval to its command family: approving `rg` covers
every `rg` call, while tools that can both read and write, such as `git` and `docker`, keep their
subcommand, so approving `git status` does not approve `git push`. Its Auto Learn feature reads
your Claude Code and Codex history, finds the commands you keep running successfully, and
proposes rules for them in each agent's own format before they prompt you again.

It also manages what both agents read at the start of a session. Rules you mark as standing
orders are compiled into `CLAUDE.md` and Codex's `AGENTS.md`, with a list of work still in
progress beside them. A small model on your CPU searches your memory files by meaning.

The guard rails stay where they were. Claude Code's `permissions.deny` list still wins on every
sub-command. In its default mode Auto Learn applies nothing until you review it. Policy writes are
backed up first, and an applied batch can be undone. The work runs in the VS Code extension rather
than in an agent hook, so it keeps working under a managed policy that blocks user hooks. Codex
rule export is experimental.

## Features at a glance

The screenshots were taken on earlier versions, so some labels and numbers differ from the current
dashboard, which groups these cards under Activity, Memory & instructions and Permissions.

### Wildcarding (Claude Code)

![Wildcarding card](img/01-wildcarding.png)

Each approval is widened to its command family as soon as it reaches `~/.claude/settings.json`.
Fixed-purpose tools collapse to their root, so `rg` becomes `Bash(rg *)`. Because Claude Code
checks each sub-command of a compound separately, one root wildcard also clears prompts inside
pipelines and `&&` chains.

### Auto Learn (Claude Code and Codex)

![Auto Learn card](img/02-autolearn.png)

Wildcarding reacts to approvals you have already given; Auto Learn goes looking for the ones you
are about to need. **Observe** records evidence only, **recommend** (the default) prepares
candidates for your review, and **auto-safe** also applies the narrow set of read-only families
that pass its safety checks, once they have enough successful runs (3 by default) and no failures.

![Auto Learn candidate review](img/02.1-autolearncandidates.png)

Each candidate shows the agents it applies to, how many successful runs back it, and why it was
classified that way. A family that a managed policy already blocks is labelled as such instead of
being offered as a fix that cannot work.

### Project-local approvals (Claude Code)

![Project-local card](img/04-projectlocal.png)

Approvals given inside a project stay in that project's `.claude/settings.local.json`, so the next
project asks again. AI Acolyte promotes the portable ones to your user settings and prunes what
user scope now covers. Anything tied to that project's paths stays where it is.

### Shell-style guidance (both agents)

![Shell-style guidance card](img/05-shellguidance.png)

A compound command is saved verbatim and never matches again, so the agent's shell habits decide
how often you are asked. A short managed block in `~/.claude/CLAUDE.md` and Codex's instruction
file asks for one command per tool call. One toggle removes the block and keeps your own text.

### Memory gates and open threads (both agents)

![Memory gates card](img/06-memorygates.png)

Mark a section of a memory file as a gate and it is compiled into `CLAUDE.md` and `AGENTS.md`, so
both agents load it at the start of every session. A gate can be limited to one agent, or retired
and restored from **Manage gates…** without losing it. Memories whose status is open, awaiting,
blocked or deferred are listed in a separate block, so every session knows what is still waiting.

### Recall over your memory

![Memory and recall card](img/07-memoryllm.png)

A local embedding model (bge-small, ONNX) fused with BM25 keyword ranking finds memory files by
meaning, on your CPU, with no API call. The card also lints the index against the size Claude Code
actually loads. An optional `MEMORY.md` guard hook, off until you turn it on, refuses an edit that
leaves the index over budget and worse than before.

### Saved permissions and agent sessions

One searchable list holds Claude allow entries and local Codex allow rules, each labelled with its
agent, and counts how often each Claude rule was actually used, so a rule with no use found can be
reviewed for removal. The **Agent sessions** row lists the Claude and Codex sessions that wrote a
transcript in the last 15 minutes, from any app.

## Install

You need VS Code 1.80 or later. The command-line tool and hook need Node 20 or later. Memory
gates, open threads and recall run `memory/recall.py` with a Python virtual environment that has
`onnxruntime` and `numpy`, looked for at `%LOCALAPPDATA%\DevToolbox\python\.venv` or under the
folder `CODEX_TOOLBOX` names. Without it, those cards say what is missing and the rest of the
extension works as usual.

Download `ai-acolyte-v1103.vsix` from the [latest release](https://github.com/bigfnj/ai-acolyte/releases/latest)
and install it:

```bash
code --install-extension ai-acolyte-v1103.vsix
```

The extension does its work while VS Code is open. To have approvals generalized from any Claude
Code session, VS Code or not, also register the `PostToolUse` hook from a checkout. A managed
policy that blocks user hooks stops the hook, but not the extension.

```bash
git clone https://github.com/bigfnj/ai-acolyte
cd ai-acolyte
./install.sh            # or .\install.ps1 on Windows PowerShell
```

To build from source, or for upgrade notes, see
[Installing in detail](docs/guide.md#installing-in-detail) in the guide.

## Documentation

- [Guide](docs/guide.md): each feature in depth, how it works underneath, and how to build and
  release.
- [Commands and settings](vscode-extension/README.md): every command and setting the extension
  adds.
- [Changelog](CHANGELOG.md): what changed in each release.
- [Codex compatibility](docs/codex-compatibility.md): what was tested against Codex, and the
  boundaries that remain open.
- [Engineering record](docs/engineering-record.md): decisions, measurements, and approaches that
  were tried and refuted.
- [Backlog](BACKLOG.md): open items, each with its evidence.

## License

MIT. See [LICENSE](LICENSE).
