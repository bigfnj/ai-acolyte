'use strict';

const vscode = require('vscode');
const fs     = require('fs');
const path   = require('path');
const os     = require('os');
const crypto = require('crypto');
const https  = require('https');
const { execFile } = require('child_process');
const { createAutoLearnWorkerRunner } = require('./autoLearnWorkerRunner');
const { migrateAutoLearnTiming } = require('./autoLearnTimingMigration');
// Share core logic with the hook variant — permissions.js is copied into
// src/ by scripts/package.mjs so both modes stay in sync from a single source.
const {
  processAllowList, writeFileAtomicSync,
} = require('./src/permissions');
const { createAutoLearnManager } = require('./src/auto-learn-manager');
const { resolveCodexHome } = require('./src/codex-paths');
const {
  createPolicyLock, releaseLockOwnedBy, POLICY_LOCK_CODE, POLICY_LOCK_PATH, POLICY_LOCK_BUSY_MESSAGE,
} = require('./src/policy-lock');
const {
  readEnterpriseBundle, allowedApprovalPolicies, enterprisePolicyAssessment,
  codexRuleFileSet, refreshProjectTrust, abandonProjectTrustRefreshes,
} = require('./src/codex-policy');
const {
  CODEX_CONFIG, LEGACY_CLAUDE_STATE_FILE, LEGACY_CODEX_STATE_FILE,
  legacyClaudeMaxStatus, removeLegacyClaudeMax,
  legacyCodexMaxStatus, removeLegacyCodexMax, removeLegacyApproveScript,
  removeLegacyStateFile, legacyGeneratedAllowFromState, withoutLegacyGeneratedBackup,
} = require('./src/legacy-max-cleanup');
const { purgeLegacyBackupCopies } = require('./src/legacy-backup-cleanup');
const {
  managedSettingsPaths, policySignalPaths, policyLimitsPath, policyRestrictions, assessPolicy,
} = require('./src/policy-guard');
const { extractInvocations, candidateKey } = require('./src/auto-learn');
const { resolvedLaunch, npmShimLaunch, BATCH_ARGUMENT_REFUSED_CODE, endProcessTree, endTreeAfter } = require('./src/exec-resolve');
// execFile's signature, run on a worker thread under the shared spawn gate, so CreateProcess never
// holds the extension host thread. The open-threads compile uses it (spawnThreadsCompile).
const { execFileOffThread } = require('./src/spawn-thread');
const { dashboardCodexVersion, abandonCodexVersionProbes } = require('./src/codex-version');
const { recallIndexCount, recallIndexStatus } = require('./src/recall-index');
const { codexFeatureStatus, createCodexFeaturesUi } = require('./codexFeaturesUi');
const { createClaudeMemoryUi } = require('./claudeMemoryUi');
const { codexRecallIndexCount } = require('./src/codex-recall');
const { describeConsolidation } = require('./src/codex-consolidation');
const { CodexMemoryLint } = require('./codexMemoryLint');
const { createCodexMemoryGatesUi } = require('./codexMemoryGatesUi');
const { createCodexMemorySnapshotReader } = require('./codexMemorySnapshot');
const { createPermissionActions } = require('./permissionActions');
const { readCodexPermissionSummary, deadShellApprovals, overBroadShellGrants } = require('./src/permission-summary');
const {
  summarizeRuleUsage, countOffThread: countRuleUsageOffThread, ruleUsagePath, freshRuleUsage,
  currentRuleUsageFingerprint, matchingRuleUsageIncomplete, activeRuleUsageIncomplete,
  ruleUsageIncompletePath, usesOf,
} = require('./src/rule-usage');
const { discoverSessions, sessionsSignature } = require('./src/agent-sessions');
const { drainLocalSettings, localSettingsPath, LOCAL_RELATIVE } = require('./src/local-settings');
const { guidanceStatusAll, setGuidanceAll } = require('./src/agent-guidance');
const { gatesStatusAll, setGatesAll, compiledPath } = require('./src/agent-gates');
const {
  memoryGuardStatus, setMemoryGuard, refreshMemoryGuardCopy, resolveNodeExecutable, memoryGuardProbe, PROBE_LONGEST_MS,
} = require('./src/memory-guard-install');
const { BUDGETS: GUARD_BUDGETS } = require('./src/memory-index-guard');
const {
  openThreadsStatusAll, setOpenThreadsAll, compiledPath: threadsCompiledPath, readCompiled: readCompiledThreads,
} = require('./src/agent-open-threads');
const {
  MODELLED_VERSION: STRIP_MODEL_MODELLED, checkOffThread: checkStripModelOffThread, defaultBinary: findClaudeCodeBinary,
} = require('./src/claude-strip-model');
const {
  applicationSummary, backupPruneSuffix, candidatePendingTargets, claudeDecisionExplanation,
  claudePermissionDecision, codexCheckVariants, codexExecpolicyArgs, codexRestartSuffix,
  codexInventoryItems, codexInventoryDetail, codexRemovalExplanation, codexRemovalNote,
  coveredFamilyItems, derivedGuidanceItems, derivedGuidanceSummary,
  isCandidateComplete, managedBlockedDetail, managedBlockedNote, managedPromptExplanation,
  policyTargetLabel, reviewableCandidates, selectionsNeedingConfirmation,
  uniqueTargets,
} = require('./autoLearnUi');

// Ambient memory-index hygiene lint (self-contained; pure Node, no Python/model/hook).
// memoryReport() also backs the dashboard Memory card (stats only, still pure Node).
// cfg is aliased: `cfg` is already a local name in six places in this file, and a
// module-scope binding shadowed by six locals meaning something else is a footgun.
// memoryStoreDir is memoryReport()'s store without the report: what every recall.py spawn pins and
// the open threads' watcher compares with. No fallback for it here: one used to serve only test
// stubs written before memoryLint.js exported it, and every stub now exports its own
// (test/memory-lint-stubs.test.js).
const {
  MemoryLint, memoryReport, discoverDirs, otherStoreGates, indexHealth, fastLint, cfg: memoryConf, memoryStoreDir,
} = require('./memoryLint');

const SETTINGS      = path.join(os.homedir(), '.claude', 'settings.json');
const BACKUP_DIR    = path.join(os.homedir(), '.claude', 'backups');
const LATEST_BACKUP = path.join(BACKUP_DIR, 'allow-list.latest.json');
// The primary backup above lives INSIDE the directory it exists to survive the
// reset of, which is fine for the failure it was written for (an org policy
// rewriting settings.json in place) and useless for the one observed
// 2026-09-09, when every directory under ~/.claude was recreated — `backups/`
// went with it, and the allow list came back only because this extension was
// still running and held it in memory. So mirror off-tree, outside ~/.claude.
// Default is homedir-derived to stay portable (and hermetic under a mocked
// home); point the setting at another volume to survive more than a reset.
const MIRROR_BACKUP_DEFAULT = path.join(os.homedir(), '.permission-wildcarding', 'allow-list.latest.json');
const PROJECTS_DIR  = path.join(os.homedir(), '.claude', 'projects');
const CODEX_HOME_DIR = resolveCodexHome();
const CODEX_SESSIONS_DIR = path.join(CODEX_HOME_DIR, 'sessions');
// Codex WORKSPACE scope is withdrawn; see the note in autoLearnConfig() and
// docs/codex-compatibility.md. Held as a constant because the dashboard card,
// the scope warning and the settings description must all say the same thing.
const WORKSPACE_SCOPE_WITHDRAWN_NOTE =
  'Codex workspace scope is withdrawn: its trust model could not be stated, because VS Code ' +
  'workspace trust, this setting and Codex\'s own project trust are three different decisions ' +
  'and only the last one governs whether Codex loads a workspace rule file. Codex rule export ' +
  'is OFF while this setting says "workspace". Set it to "user" or "off". To remove rules an ' +
  'older release wrote into a repository, delete the lines from "# BEGIN permission-wildcarding generated ' +
  'rules" to "# END permission-wildcarding generated rules" in its .codex/rules/permission-wildcarding.rules, ' +
  'and the file if nothing else is left in it.';
// Auto Learn, this wildcarding pass, the legacy cleanup, and the CLI bypass
// toggle are all writers of one settings.json. They take the same lock
// (POLICY_LOCK_PATH, defined once in src/policy-lock.js) so none can land
// between another's writes.

let debounceTimer = null;
// One channel for the extension's lifetime, disposed with it. Three sites used
// to create one PER INVOCATION and never dispose it, and one of those is a
// palette command with no call limit, so the Output dropdown filled with
// duplicate "Acolyte" entries and each retained its backing
// document. memoryLint.js already had the right pattern: create in activate,
// register as a subscription.
let outputChannel = null;
let recallSyncTimer = null;  // the deferred staleness check, so deactivate can cancel it
let policyLock = null;      // shared with Auto Learn; created on first write
let lockedRetries = 0;      // consecutive deferrals while Auto Learn holds it
let dashboard = null;        // WildcardingViewProvider instance
let lastRun = null;          // timestamp of the last write we made
let memBounce = null;        // debounce for MEMORY.md-driven dashboard refreshes
let gatesBounce = null;      // debounce for corpus-driven gate recompiles
let threadsBounce = null;    // debounce for the open-threads recompile (corpus, activation, setting)
// What armed that recompile: { anyStore } once anything but a corpus event did, else the stores
// the burst's events came from (scheduleThreadsCompile). Reset when the timer fires or is dropped.
let threadsBurst = null;
// Whether this activation has logged that no compile can run here (noteThreadsBlocked).
let threadsBlockedSaid = false;
let recallRebuildAt = 0;    // timestamp of the last auto-rebuild (cooldown gate)
let autoLearnBounce = null;  // debounce for Claude/Codex transcript writes
let autoLearnTimer = null;   // periodic reconciliation timer
let autoLearnDebounceMs = null; // null while background scans are disabled
let autoLearnBusy = false;
// The scan holding that latch, as a promise of its outcome ({ result } or { error }; it
// never rejects). Set and cleared beside the latch. Review and Apply safe WAIT on it: a
// button that bails because some other scan got there first did nothing visible at all
// (2026-10-14). Background and manual scans still refuse on the latch, as before.
let autoLearnScanInFlight = null;
let autoLearnLastError = null;
let autoLearnFailureCount = 0;
let autoLearnNextRetryAt = 0;
let autoLearnManager = null;
let autoLearnManagerKey = '';
let autoLearnCardCache = null;  // { key, data }; key includes the state file stamp
let autoLearnWorkerRunner = null;
let policyBounce = null;        // debounce for policy-signal / settings-change guard runs
let localDrainBounce = null;    // debounce for settings.local.json writes
let localDrainRetries = 0;      // consecutive deferrals while settings.json was unreadable
let dashboardBounce = null;     // debounce for dashboard pushes (see refresh())
// The Claude memory report used only to draw the dashboard. Write-time decisions keep
// calling memoryReport()/memoryStoreDir() directly; this cache must never decide what
// gets compiled, installed or written.
let dashboardMemoryReportCache = null; // { at, value }; invalidated by corpus/config events
let dashboardMemoryReportDirty = true;

// ── deactivation ──────────────────────────────────────────────────────────────
// Set by deactivate(), cleared by activate(). Clearing a timer stops a spawn
// STARTING; it says nothing about work already in flight, and deactivate had no
// way to ask. Every async continuation below that would touch the dashboard,
// spawn a child or write a file checks this one flag instead of each growing its
// own cancellation story.
//
// The worst case was the gate compile: its callback chains into ensureGates() →
// setGatesAll(), so a compile that started before a reload rewrote the user's
// CLAUDE.md / AGENTS.md from a torn-down extension host.
// The memory linter instance. Module-scoped so onDidChangeConfiguration can
// reach it; see the memory branch of the listener.
let memoryLint = null;
let codexMemoryLint = null;
let codexMemoryReport = null;
// The git ownership check's answers, as the worker last returned them, handed back on
// the next read so the check runs once per failed consolidation (src/codex-consolidation.js).
let codexConsolidationProbes = null;
// The lint, the native-gate passive reconcile and Inspect all ask for the same
// read-only native-memory snapshot. The activation-local reader coalesces only
// compatible generations; gate writes always use their own fresh worker.
let codexMemorySnapshotReader = null;
let codexMemoryGatesUi = null;
let codexFeatureUi = null;
let claudeMemoryUi = null;
let deactivated = false;
// Bumped by every activate(). deactivate() captures it before awaiting the Auto
// Learn drain so a continuation that resumes after a same-realm re-activate can
// tell it is no longer the current generation. See the tail of deactivate().
let activationGeneration = 0;
function isCurrentActivation(generation) {
  return !deactivated && generation === activationGeneration;
}

// The children themselves. execFile returns a ChildProcess and not one of the
// four call sites retained it, so deactivate could only ever hope they were
// finished — including the 180s recall rebuilds.
const liveChildren = new Set();

function trackChild(child) {
  if (!child || typeof child.on !== 'function') return child;
  liveChildren.add(child);
  const forget = () => liveChildren.delete(child);
  // Both. A spawn that fails emits 'error' and then 'close' (measured; exec-resolve's endTreeAfter).
  child.on('close', forget);
  child.on('error', forget);
  return child;
}

// The whole TREE under each child, not the child alone (2026-10-14). On Windows
// child.kill() ends one PID, and the children here are routinely not the program
// that matters: an npm `codex.cmd` runs as cmd.exe -> node, and the Codex trust
// worker is node -> (cmd.exe ->) codex. Measured: deactivate's child.kill() on a
// trust worker whose stand-in codex never answered left that codex running,
// orphaned, after the extension was gone. endProcessTree (src/exec-resolve.js)
// runs taskkill /T /F, then child.kill(); on POSIX it signals the group of a child
// that leads one (the trust worker, spawned detached for this). Returns a promise
// for the reaping, which deactivate awaits, bounded, after dropping its retainers.
function killLiveChildren() {
  const reaped = [...liveChildren].filter((child) => !finishingChildren.has(child)).map((child) => endProcessTree(child));
  liveChildren.clear();
  return Promise.all(reaped);
}

// ── settings.json helpers ─────────────────────────────────────────────────────
function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
  } catch {
    return null; // missing or mid-write
  }
}

// The state constants, the "why is there no value" read, and the rebasing writer
// all moved to src/settings-write.js so the CLI — whose hook is the highest-
// frequency writer of this file — uses the same one instead of a naive spread.
// Re-exported as locals; SETTINGS_ABSENT, read nowhere in this file, dropped 2026-10-14.
const {
  createSettingsWriter,
  SETTINGS_PRESENT, SETTINGS_UNREADABLE, SETTINGS_UNREADABLE_CODE,
} = require('./src/settings-write');

// backupPolicy is INJECTED rather than imported by the writer: it reaches
// vscode.workspace.getConfiguration for the off-tree mirror path, and src/ has to
// stay loadable from a bare Node process. Declared lazily because backupPolicy is
// defined below this point.
const settingsWriter = createSettingsWriter({
  settingsPath: SETTINGS,
  onWrite: (allow, deny) => backupPolicy(allow, deny),
});

const readSettingsState = () => settingsWriter.readSettingsState();
const writeAllow = (settings, allow, denyAdditions) =>
  settingsWriter.writeAllow(settings, allow, denyAdditions);

// ── policy backup / restore ─────────────────────────────────────────────────────
// A managed-settings refresh (e.g. an org policy with allowManagedHooksOnly) can
// reset settings.json and wipe accumulated wildcards. This keeps a copy of the
// allow list *and* the deny list in ~/.claude/backups so a reset is recoverable.
//
// Both halves matter. deny is the safety boundary bypass mode and auto-safe
// defer to, so restoring allow alone would hand back every permission with
// the killswitch still off, which is strictly worse than not restoring at all.
//
// It's a high-water mark: the backup only grows. A reset that *shrinks* the live
// lists never clobbers a fuller backup, so restore always has the complete set.
// For deny that direction is also the fail-closed one: a rule deliberately
// deleted can reappear on an explicit restore, which is noisy but never unsafe.
//
// On-disk shape is { allow, deny }. A bare array is the pre-1.12 allow-only
// backup and is still read, so an existing file upgrades in place on first write.
//
// Read late rather than at module load: a settings change must not need a window reload to
// take effect, and a config read at require time runs before the mocked workspace exists in
// tests. USER settings only (machine-scoped, F7, 2026-10-14): a workspace must not choose where
// the allow and deny lists are copied. Unset or blank is the default; `~` is expanded.
function mirrorBackupPath() {
  let configured;
  try {
    configured = vscode.workspace.getConfiguration('permissionWildcarding')
      .inspect('backupMirrorPath')?.globalValue ?? ''; // as codexExecutableSetting reads its key
  } catch { configured = ''; }
  if (typeof configured !== 'string' || !configured.trim()) return MIRROR_BACKUP_DEFAULT;
  const raw = configured.trim();
  if (!raw.startsWith('~')) return raw;
  const rest = raw.slice(1).replace(/^[\\/]+/, '');
  // `~`, `~/` and `~\` name the home DIRECTORY, and path.join(home, '') is that
  // directory. This setting names a FILE, so the mirror write then failed EISDIR
  // into writeBackupCopies' best-effort catch and the off-tree copy silently
  // stopped existing — the one copy that survives losing all of ~/.claude, which
  // is not hypothetical here (2026-09-09). Every other `~`-prefixed value was
  // already handled; this was the one that resolved to a directory.
  if (!rest) {
    warnOnce(`ai-acolyte: backupMirrorPath "${raw}" is the home directory, not a `
      + `file — using the default ${MIRROR_BACKUP_DEFAULT}`);
    return MIRROR_BACKUP_DEFAULT;
  }
  return path.join(os.homedir(), rest);
}

// console.error is the house channel for "this ran degraded", but this one is on
// the path of every policy write, so saying it on every write would be noise the
// user learns to scroll past. Once per distinct message, per activation.
const warnedOnce = new Set();

function warnOnce(message) {
  if (warnedOnce.has(message)) return;
  warnedOnce.add(message);
  console.error(message);
}

function readOneBackup(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
  if (Array.isArray(raw)) return { allow: raw, deny: [] };
  if (!raw || typeof raw !== 'object') return null;
  return {
    allow: Array.isArray(raw.allow) ? raw.allow : [],
    deny: Array.isArray(raw.deny) ? raw.deny : [],
  };
}

// Primary first, mirror only as a FALLBACK — deliberately not a union. Unioning
// the two copies would resurrect a deliberate prune whenever one of them lagged,
// which is the single failure `forgetFromBackup` exists to prevent. The mirror
// therefore only speaks when the primary is gone or unparseable, which is
// exactly the recovery case it was added for.
function readBackupRaw() {
  return readOneBackup(LATEST_BACKUP) ?? readOneBackup(mirrorBackupPath());
}

// While a migration snapshot remains, never offer its exactly-known generated
// MAX entries to the policy guard or manual restore. The physical copies are
// retained until a confirmed cleanup verifies both writes, so a failed purge
// cannot destroy the only ownership record and a stale backup cannot resurrect
// the retired grants in the meantime.
function readBackup() {
  return withoutLegacyGeneratedBackup(readBackupRaw());
}

// Atomic per file via temp + rename. The mirror is best-effort and written
// second: it must never cost the primary write, which is the copy every other
// code path reads first.
function writeBackupCopies(payload) {
  // writeFileAtomicSync, not a hand-rolled `target + '.tmp'`. That shared name
  // is exactly the collision src/permissions.js:30-31#Unique exists to prevent —
  // "Unique per-writer temp name so the hook and the VS Code extension (or two
  // extension hosts) never collide on one shared *.wc.tmp" — and this file has
  // seen four extension copies running at once. Two hosts racing on one .tmp can
  // rename a half-written file into place, and because both copies used the same
  // scheme one race corrupted the primary AND the mirror together: readBackup()
  // then fails to parse both, `previous` collapses to empty, and the high-water
  // mark silently resets to whatever the live list happens to be at that
  // instant. If that instant is mid-policy-wipe, the only recovery data for the
  // 2026-09-09 class of event is destroyed by the thing meant to preserve it.
  const write = (target) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeFileAtomicSync(target, payload);
  };
  // Attempted independently rather than in sequence. The mirror's whole purpose
  // is surviving the loss of the primary's directory, so a primary failure is
  // the case where the mirror matters most — it must not be skipped by it.
  let primaryError;
  try { write(LATEST_BACKUP); } catch (error) { primaryError = error; }
  try { write(mirrorBackupPath()); } catch { /* off-tree copy is best-effort */ }
  // Rethrown for the caller's own best-effort catch, so behaviour on a failed
  // primary write is unchanged from before the mirror existed.
  if (primaryError) throw primaryError;
}

function backupPolicy(allow, deny) {
  try {
    const nextAllow = Array.isArray(allow) ? allow : [];
    const nextDeny = Array.isArray(deny) ? deny : [];
    if (!nextAllow.length && !nextDeny.length) return;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const previous = readBackupRaw() ?? { allow: [], deny: [] };
    // Union rather than comparing only lengths: a same-sized settings refresh
    // can replace one wildcard with another and must not silently drop either.
    const merged = {
      allow: [...new Set([...previous.allow, ...nextAllow])],
      deny: [...new Set([...previous.deny, ...nextDeny])],
    };
    if (JSON.stringify(previous) === JSON.stringify(merged)) return;
    writeBackupCopies(JSON.stringify(merged, null, 2) + '\n');
  } catch { /* best-effort — never block the main write */ }
}

function backupCount() {
  const backup = readBackup();
  return backup ? backup.allow.length + backup.deny.length : 0;
}

// The one way an entry leaves the high-water mark: the user said to remove it.
// Without this the backup would resurrect every deliberate prune, and the policy
// guard would read the user's own edit as damage.
//
// TWO LISTS, NAMED SEPARATELY, and the signature is the fix rather than a tidy-up.
// This took `(permissions, kind = 'both')`, both call sites passed one argument,
// and the caller that used `kind` went with MAX — so the parameter was dead and
// 'both' was the only behaviour anyone got. Not cosmetic: the managed-policy
// continuation handed it `[...missing.allow, ...missing.deny]` as one flat list
// and 'both' then stripped every string in it from BOTH lists, so a permission
// that was missing from the live ALLOW list and also sat in the backup's DENY
// list was silently forgotten from deny as well. Losing a killswitch entry from
// the only copy of it is the unrecoverable direction.
//
// A `kind` flag would have fixed that and left the same shape of mistake one
// typo away. Taking the two lists by name cannot be got wrong, and it is one
// write rather than two.
function forgetFromBackup({ allow = [], deny = [] } = {}) {
  const dropAllow = new Set(Array.isArray(allow) ? allow : [allow]);
  const dropDeny = new Set(Array.isArray(deny) ? deny : [deny]);
  const backup = readBackupRaw();
  if (!backup) return;
  const next = {
    allow: backup.allow.filter((entry) => !dropAllow.has(entry)),
    deny: backup.deny.filter((entry) => !dropDeny.has(entry)),
  };
  if (next.allow.length === backup.allow.length && next.deny.length === backup.deny.length) return;
  try {
    // Both copies, or the next restore reads the mirror and hands the pruned
    // entry straight back.
    writeBackupCopies(JSON.stringify(next, null, 2) + '\n');
  } catch { /* best-effort — never block the removal itself */ }
}

// ── policy guard ────────────────────────────────────────────────────────────────
// The point of the backup is the day managed policy lands. Two different things
// happen to prior approvals then, and only one is recoverable:
//
//   missing  — the refresh reset settings.json. The backup has them; re-assert.
//   shadowed — managed deny/ask outranks a user allow entry. Nothing user-side
//              beats that, so it is reported and never re-written. Fighting it
//              is exactly how this becomes a write loop against the policy.
//
// Only `missing` triggers a write, and only when there is something to restore,
// so a policy change that took nothing away produces no write at all.
function readManagedSettings() {
  for (const candidate of managedSettingsPaths()) {
    try { return { path: candidate, settings: JSON.parse(fs.readFileSync(candidate, 'utf8')) }; }
    catch { /* absent or mid-write — try the next location */ }
  }
  return null;
}

function readPolicyLimits() {
  try { return JSON.parse(fs.readFileSync(policyLimitsPath(), 'utf8')); }
  catch { return null; }
}

// Triggered by a policy signal *and* by any settings.json change, because the
// signal that matters is "approvals stopped being there", not "a policy file
// changed". On a console-managed org there may be no managed-settings.json at
// all — restrictions are configured server-side and only ever surface locally as
// ~/.claude/policy-limits.json, or as effects with no local artefact whatsoever.
// Watching for the admin-dropped file alone is how a guard watches nothing.
function onManagedPolicyChanged() {
  const backup = readBackup();
  if (!backup) return;
  const liveState = readSettingsState();
  // Say nothing when the file could not be read. The next settings write or policy
  // event brings us straight back here, and by then it parses; guessing in the
  // meantime means guessing "all of it went missing", against a file that is
  // usually intact and mid-write.
  if (liveState.state === SETTINGS_UNREADABLE) return;
  const managed = readManagedSettings();
  const live = liveState.settings;
  const assessment = assessPolicy({
    live, backup, managed: managed?.settings, limits: readPolicyLimits(),
  });
  if (!assessment.restorable && !assessment.shadowed.length) return;

  // Only a bulk loss is repaired without asking. Removing one entry is an
  // instruction (the ✕ prune already forgets it from the backup); losing most of
  // the list is damage.
  if (!assessment.bulkLoss && assessment.restorable) {
    // Small loss: an instruction, not damage — so ask rather than auto-restore.
    // "Forget them" drops the entries from the high-water backup, which is the
    // fix for a stale backup nagging forever about entries the user pruned by
    // editing settings.json directly (the ✕ button forgets; a hand edit can't).
    const stale = [...assessment.missing.allow, ...assessment.missing.deny];
    vscode.window.showWarningMessage(
      `ai-acolyte: ${assessment.restorable} saved ${assessment.restorable === 1 ? 'entry is' : 'entries are'} missing from settings.json.`,
      'Re-assert them', 'Forget them'
    ).then((choice) => {
      // An awaited dialog resumes wherever the host happens to be, and teardown
      // is one of the places it happens to be: the notification outlives
      // deactivate(), both arms below write, and the flag is the only thing that
      // can tell them the host they belong to has gone. `restoreFromBackup`
      // merges the whole backup into settings.json and `forgetFromBackup`
      // rewrites the only copy of the high-water mark.
      if (deactivated) return;
      if (choice === 'Re-assert them') restoreFromBackup();
      else if (choice === 'Forget them') {
        // The two lists stay apart all the way down. `stale` is still the flat
        // union, but only because the count in the message below is a total.
        forgetFromBackup({ allow: assessment.missing.allow, deny: assessment.missing.deny });
        vscode.window.setStatusBarMessage(
          `$(check) ai-acolyte: forgot ${stale.length} stale ${stale.length === 1 ? 'entry' : 'entries'} from the backup`, 4000);
        dashboard?.refresh();
      }
    });
    return;
  }

  const notes = [];
  let restored = null;
  if (assessment.bulkLoss) {
    // One notification per event: the restore reports back instead of raising its
    // own toast, so the count below is what the write actually changed on disk. A
    // restore that turns out to be a no-op says nothing at all, which is the
    // second line of defence against announcing a loss that never happened.
    restored = restoreFromBackup({ announce: false });
    if (restored) {
      const count = restored.addedAllow + restored.addedDeny;
      notes.push(`re-asserted ${count} ${count === 1 ? 'entry' : 'entries'} that went missing`);
    }
  }
  if (assessment.shadowed.length) {
    // These cannot be recovered, only explained — say so rather than implying
    // the restore covered them.
    notes.push(
      `${assessment.shadowed.length} now overridden by managed rules (cannot be restored — managed policy outranks your allow list)`
    );
  }
  if (!notes.length) return;

  vscode.window.showWarningMessage(
    `ai-acolyte: policy change detected — ${notes.join('; ')}.`,
    'Show detail'
  ).then((choice) => {
    if (choice !== 'Show detail') return;
    const channel = sharedChannel({ fresh: true });
    if (!channel) return;   // the host went while this notification was up
    // Name the source honestly. On a console-managed org there is often no
    // managed-settings.json at all, and saying "managed policy: undefined" would
    // be worse than saying where the signal actually came from.
    channel.appendLine(`Managed settings file: ${managed ? managed.path : 'none on disk'}`);
    channel.appendLine(`Server-delivered restrictions (${policyLimitsPath()}):`);
    channel.appendLine(assessment.restrictions.length
      ? assessment.restrictions.map((name) => `  ${name}: not allowed`).join('\n')
      : '  none recorded');
    channel.appendLine('');
    channel.appendLine(`Re-asserted: ${restored ? restored.addedAllow + restored.addedDeny : 0} entries`);
    if (assessment.shadowed.length) {
      channel.appendLine('');
      channel.appendLine('Overridden by managed policy (not recoverable):');
      for (const entry of assessment.shadowed) {
        channel.appendLine(`  ${entry.permission} — managed ${entry.decision}: ${entry.rule}`);
      }
    }
    channel.show(true);
  });
}

// Watcher events arrive in bursts, and this pass draws a much larger conclusion
// from them than the wildcarding pass does, so it gets the same treatment: settle
// first, then look once. Measured on this machine, a single Claude Code start
// re-saved policy-limits.json four times in 40 seconds while settings.json was
// being rewritten in place, and each of those fired the guard immediately.
const POLICY_CHECK_DEBOUNCE_MS = 1500;

// The `deactivated` check belongs in the SCHEDULER, not only in the callback.
// deactivate() sets the flag and clears these timers, and then AWAITS the Auto
// Learn drain — which by deliberate decision has no deadline. Every file watcher
// is still live across that await, and a settings.json or policy-limits.json
// event arriving in it called straight through to here and re-armed a timer that
// had just been cleared. 400-1500 ms later runWildcarding() took the policy lock
// and wrote ~/.claude/settings.json, drainLocal() wrote that AND the project's
// settings.local.json, and onManagedPolicyChanged() could reach
// restoreFromBackup() — all from a torn-down extension host. drainLocal's own
// retry path re-schedules up to 20 times, which can stretch that window to a
// minute.
//
// Refusing to arm is strictly better than checking inside the callback: it also
// stops the timer existing, so nothing is left for a later teardown to clear.
function schedulePolicyCheck(delay = POLICY_CHECK_DEBOUNCE_MS) {
  if (deactivated) return;
  clearTimeout(policyBounce);
  policyBounce = setTimeout(() => {
    try { onManagedPolicyChanged(); } catch { /* a watcher must never surface a stack */ }
  }, delay);
}

// Merge the backup into the current allow and deny lists, then generalize/prune
// the allow half. Used to recover after a policy wipe — a superset merge, so it
// never removes anything.
//
// Returns what the write changed, or null when nothing was written. `announce:
// false` hands the reporting to the caller so one event cannot raise two toasts.
function restoreFromBackup(options = {}) {
  const announce = options.announce !== false;
  const backup = readBackup();
  if (!backup) {
    // Name both, or a user whose ~/.claude was reset is told the only copy is
    // missing while the off-tree one sits there unmentioned.
    vscode.window.showWarningMessage('ai-acolyte: no backup found at '
      + `${LATEST_BACKUP} or ${mirrorBackupPath()}`);
    return null;
  }
  if (!backup.allow.length && !backup.deny.length) {
    vscode.window.showWarningMessage('ai-acolyte: backup is empty — nothing to restore');
    return null;
  }

  const liveState = readSettingsState();
  // Restoring "over" a file we cannot parse would compare the backup against an
  // allow list we never read, so every entry looks missing and the merge has no
  // live half to preserve. An absent file is different: there is nothing to lose.
  if (liveState.state === SETTINGS_UNREADABLE) {
    vscode.window.showWarningMessage(
      `ai-acolyte: ${SETTINGS} could not be parsed — not restoring over it. ` +
      'Fix the file (or close whatever is writing it) and run Restore again.'
    );
    return null;
  }
  const settings = liveState.settings ?? {};
  const current  = Array.isArray(settings.permissions?.allow) ? settings.permissions.allow : [];
  const currentDeny = Array.isArray(settings.permissions?.deny) ? settings.permissions.deny : [];
  // Cleanup removes only entries proved to belong to the retired feature from
  // the backup itself. A blanket-looking grant is otherwise user policy and
  // must survive restore.
  const merged   = processAllowList([...new Set([...current, ...backup.allow])]);
  const missingDeny = backup.deny.filter((rule) => !currentDeny.includes(rule));

  if (JSON.stringify(current) === JSON.stringify(merged) && !missingDeny.length) {
    if (announce) {
      vscode.window.setStatusBarMessage('$(history) ai-acolyte: policy already matches backup', 4000);
    }
    dashboard?.refresh();
    return null;
  }

  let written = null;
  try {
    // One atomic write carries both halves, so there is no window in which the
    // allow list is restored while its boundary is still missing.
    written = writeAllow(settings, merged, missingDeny);
    lastRun = Date.now();
    if (announce) {
      // Plain text: notification bodies do not expand codicons, so a `$(history)`
      // here reaches the user verbatim. The status-bar calls keep theirs, where
      // the substitution does happen.
      vscode.window.showInformationMessage(
        `ai-acolyte: restored from backup — +${written.addedAllow} allow ` +
        `(${written.allow.length} ${written.allow.length === 1 ? 'entry' : 'entries'} now active)` +
        (written.addedDeny
          ? `, +${written.addedDeny} deny ${written.addedDeny === 1 ? 'rule' : 'rules'}`
          : '')
      );
    }
  } catch (err) {
    vscode.window.showErrorMessage(`ai-acolyte: restore failed — ${err.message}`);
  }
  dashboard?.refresh();
  return written;
}

// ── memory card: recall (CPU LLM) status + vector-cache rebuild ─────────────────
// The dashboard Memory card surfaces what the lint doesn't: the state of recall.py's
// CPU embedder (bge-small ONNX) and the vector cache. Detection is a passive
// filesystem probe — no python is spawned until you click "Rebuild recall index".

// The toolbox venv python that carries onnxruntime + numpy (recall.py re-execs into it).
function toolboxPython() {
  const base = process.env.CODEX_TOOLBOX
    || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'DevToolbox');
  return path.join(base, 'python', '.venv', 'Scripts', 'python.exe');
}

// Absolute path to recall.py, resolved in order:
//   1. the configured override (memory.recallScript), from USER settings only: machine-scoped (F7)
//   2. the copy bundled into the VSIX by scripts/package.mjs — the normal case for an
//      installed extension, and why a fresh install no longer needs a checkout at all
//   3. the dev layout — vscode-extension/ sits next to memory/ (running from the repo, e.g. F5)
// and nowhere else. Never an open workspace folder, so no repository can supply the script
// the extension runs: why is at the end of the function. A checkout anywhere else is named
// through the setting, which only the user tier can set.
//
// Empty string when none resolve — the rebuild button then guides the user to set it, while
// the passive status probe keeps working regardless.
function recallScriptPath() {
  const c = vscode.workspace.getConfiguration('permissionWildcarding').inspect?.('memory.recallScript')?.globalValue;
  if (typeof c === 'string' && c.trim() && fs.existsSync(c.trim())) return c.trim();

  const hit = (p) => (p && fs.existsSync(p) ? p : '');

  const bundled = hit(path.join(__dirname, 'memory', 'recall.py'));
  if (bundled) return bundled;

  const dev = hit(path.join(__dirname, '..', 'memory', 'recall.py'));
  if (dev) return dev;

  // Nothing after these two (2026-10-14, G1). Three legs used to follow, probing each open
  // workspace folder as the repo root, a projects/ dir and a .claude/ root, and then a fourth,
  // ~/.claude/projects/permission-wildcarding: the project's pre-rename name. They ran only
  // with the bundled copy missing, and then a repository's own memory/recall.py was the script
  // the extension ran, the hole F7 closed for the setting left open one layer down. The
  // caller's own "not found" path covers the rest: it offers the setting, at the user tier.
  // test/recall-script-path.test.js holds it shut, and holds the VSIX to shipping the copy.

  return '';
}

// Stable home for the 32MB model, deliberately outside both the extension dir and any
// checkout: the extension dir is replaced on every upgrade (which would mean a
// re-download per version), and a checkout can be deleted or sit in a synced OneDrive
// folder. The ~/.claude/wildcarding state dir remains stable across upgrades.
const RECALL_MODEL_HOME = path.join(os.homedir(), '.claude', 'wildcarding', 'models');
const RECALL_MODEL_FILE = 'bge-small.onnx';
const RECALL_VOCAB_FILE = 'bge-small.vocab.txt';

// Every dir that could already hold the model, most stable first. These are read
// probes: an existing copy anywhere here is used as-is and never re-downloaded.
function recallModelCandidates() {
  const script = recallScriptPath();
  return [
    process.env.RECALL_MODEL_DIR,
    RECALL_MODEL_HOME,
    script ? path.join(path.dirname(script), 'models') : '',
    path.join(__dirname, 'memory', 'models'),
    path.join(__dirname, '..', 'memory', 'models'),
    // No absolute path here, ever: this list used to end with the author's own working root.
  ].filter(Boolean);
}

// Where a *usable* bge-small lives — mirrors recall.py's own search order, and requires
// the vocab beside the model, because recall.py's Bge loads the vocab from whichever dir
// it resolved the model in. A model-only dir would resolve here and then fail at embed
// time, so it is skipped in favour of a complete one.
function recallModelDir() {
  for (const dir of recallModelCandidates()) {
    if (fs.existsSync(path.join(dir, RECALL_MODEL_FILE)) &&
        fs.existsSync(path.join(dir, RECALL_VOCAB_FILE))) return dir;
  }
  return '';
}

function codexRecallOptions() {
  const modelDir = recallModelDir();
  const recallScript = recallScriptPath();
  return { pythonExecutable: toolboxPython(),
    ...(modelDir ? { modelPath: path.join(modelDir, RECALL_MODEL_FILE) } : {}),
    ...(recallScript ? { recallScript } : {}) };
}

// A vocab to seed the model home from. Small and git-tracked, so the bundled copy is
// always available even on a machine that has never held the model.
function recallVocabSource() {
  for (const dir of recallModelCandidates()) {
    const candidate = path.join(dir, RECALL_VOCAB_FILE);
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

// Passive probe: is the CPU embedder ready to run? Green needs both the model asset
// and the venv that carries onnxruntime. Never runs python.
function recallStatus() {
  const py = toolboxPython();
  const modelDir = recallModelDir();
  const venv = fs.existsSync(py);
  const model = !!modelDir;
  const state = venv && model ? 'ready' : (!model ? 'model-missing' : 'venv-missing');
  return { py, modelDir, venv, model, state };
}

// Fetch the CPU recall model on demand into RECALL_MODEL_HOME: the same bge-small-en-v1.5 int8 ONNX asset (~32MB) that
// memory/recall.py loads. Gitignored and kept out of the VSIX (only the vocab is committed and bundled) because 32MB per release would be re-downloaded on every upgrade.
const RECALL_MODEL_URL = 'https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/main/onnx/model_quantized.onnx';
const RECALL_MODEL_MIN_BYTES = 5 * 1024 * 1024; // sanity floor — a bad URL/auth wall serves a small HTML page, not the binary

// Source is Xenova/bge-small-en-v1.5 on Hugging Face (a public repo, no token), whose /resolve/ URLs always 302 to a CDN
// host, so this follows redirects itself (Node's https doesn't). It returns the HANDLE, not the req, because every hop
// builds a fresh req: a Cancel aimed at the one the caller was handed destroyed a socket that had already finished
// redirecting while the 32MB body ran to completion, and between a 3xx and the next hop there is no live req at all.
function httpsGetFollow(url, onResponse, redirectsLeft = 5, handle = { req: null, cancelled: false, destroy(err) { handle.cancelled = true; handle.req?.destroy(err); } }) {
  const req = handle.req = https.get(url, { headers: { 'User-Agent': 'permission-wildcarding' } }, (res) => {
    const loc = res.headers.location;
    if (loc && res.statusCode >= 300 && res.statusCode < 400) {
      res.resume(); // drain so the socket can be reused
      if (redirectsLeft <= 0) { onResponse(null, new Error('too many redirects')); return; }
      if (!handle.cancelled) httpsGetFollow(new URL(loc, url).toString(), onResponse, redirectsLeft - 1, handle);
      return;
    }
    onResponse(res, null);
  });
  req.on('error', (err) => onResponse(null, err));
  req.setTimeout(30000, () => req.destroy(new Error('timed out')));
  return handle;
}

// Every in-flight model download, the way `liveChildren` holds every in-flight
// execFile child. It needs its own set because it is not one: `liveChildren`
// holds ChildProcess handles, and a 32MB https transfer is a request handle, a
// response stream and a write stream, all three of them closure-local. That made
// it the single in-flight job deactivate() could not cancel — the reload killed
// four python children and then let a 32MB download run to completion and
// renameSync into ~/.claude from a torn-down host.
const liveTransfers = new Set();

function abortLiveTransfers() {
  for (const transfer of [...liveTransfers]) {
    try { transfer.destroy(new Error('extension deactivated')); } catch { /* already gone */ }
  }
  liveTransfers.clear();
}

// The rename codes a momentary holder produces, and how long the publish step
// waits one out. On Windows a rename is refused while anything holds a handle
// in its way, and Defender and the indexer open a file milliseconds after it is
// written; a 32MB file closed a moment ago is exactly what they open. Measured
// 2026-10-13 on the development box (Node 24.19.0): a holder with the .tmp open
// and not sharing delete makes this rename fail EBUSY, and the same rename
// lands once it lets go (held 400 ms: 16 refusals at 20 ms spacing, then it
// landed); an open handle on an existing destination makes it fail EPERM
// (597b4f7). Every other writer here already retried its rename
// (writeFileAtomicSync, atomicWrite, strictWrite). This one failed the whole
// download on the first refusal and threw the 32MB away with it.
// Ten attempts, 20, 40, ... 180 ms apart: 0.9 s at most, the budget those use.
const { RETRYABLE_RENAME_CODES: MODEL_RENAME_HELD } = require('./src/permissions'); // the one shared set, ETXTBSY included (2026-10-14)
const MODEL_RENAME_ATTEMPTS = 10;

// Since 7e43af2 a download writes `<dest>.<pid>.<12hex>.tmp`. deactivate() unlinks an
// in-flight one, but a host KILLED outright (a crash, a kill -9, the machine losing power)
// cannot, so its partial stays under a name no later download reuses, forever; and a build
// before 7e43af2 wrote a fixed `bge-small.onnx.tmp` that nothing cleans either. At the start
// of each download, sweep those: any `<dest>.*.tmp` (the per-writer scheme and the legacy
// fixed name both begin `bge-small.onnx.` and end `.tmp`) whose mtime is older than
// MODEL_TMP_STALE_MS, except the name THIS download is about to write. A NEWER temp is left
// alone — RECALL_MODEL_HOME is one directory for every window, so a fresh one may be another
// window's live transfer, the very file a blind sweep would destroy (the reason 7e43af2 added
// none). A day is generous past any real transfer: each https hop times out at 30 s and a
// ~32MB body finishes in minutes even on a slow link, so a tmp a day old is abandoned, never
// in flight. Best-effort: a directory that cannot be listed, or a file another process removes
// first, is not a reason to fail the download. Measured 2026-10-13.
const MODEL_TMP_STALE_MS = 24 * 60 * 60 * 1000;
function sweepStaleModelTemps(modelDir, ownTmp, now = Date.now()) {
  const prefix = `${RECALL_MODEL_FILE}.`;
  let entries;
  try { entries = fs.readdirSync(modelDir); } catch { return; }
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const full = path.join(modelDir, name);
    if (full === ownTmp) continue;                 // our own in-flight download, never ours to sweep
    try {
      if (now - fs.statSync(full).mtimeMs > MODEL_TMP_STALE_MS) fs.unlinkSync(full);
    } catch { /* vanished under us, or unreadable: leave it */ }
  }
}

// Downloads to a temp file beside `<dest>` and renames on success so a cancelled/failed
// run never leaves a half-written bge-small.onnx that would falsely read as "model present".
function downloadRecallModel() {
  const modelDir = RECALL_MODEL_HOME;
  const dest = path.join(modelDir, RECALL_MODEL_FILE);
  // Unique per download, `<dest>.<pid>.<random>.tmp`, the scheme every other writer here
  // uses (src/permissions.js writeFileAtomicSync, the manager's atomicWrite). Until
  // 2026-10-13 it was the fixed `<dest>.tmp`, and RECALL_MODEL_HOME is one directory for
  // every VS Code window (and for two downloads in one window, which rebuildRecall does
  // not prevent): two downloads at once opened one file for writing twice, and the first
  // to fail unlinked the other's partial file, so its publish renamed nothing or a file
  // both had written into. Cleanup is unchanged: `fail` unlinks this download's own name,
  // and nothing else. A download killed with its host (not deactivated, which unlinks) leaves
  // its partial under a name no later download reuses; a day later the next download reaps it
  // (sweepStaleModelTemps above), so the per-writer name no longer trades the fixed name's
  // self-overwrite for an unbounded pile of abandoned partials.
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  // Which activation owns this download (2026-10-14). `deactivated` alone is not
  // enough after a FAST same-realm re-activate: activate() clears it, so a retry
  // timer armed by the old host (MODEL_RENAME_HELD) that fires afterwards sees a
  // live host. Measured with the lifecycle harness: the rename was still stopped,
  // but only by the transfer's `cancelled` flag that deactivate's abort sets, and
  // the failure toast ("download failed — cancelled") landed in the successor's
  // window. publish and fail now both ask whether this activation is still the
  // current one, so neither depends on the transfer having been registered when
  // the host went. Read here, before any await, like every other generation check.
  const generation = activationGeneration;
  const vocabSource = recallVocabSource();
  const vocabTarget = path.join(modelDir, RECALL_VOCAB_FILE);

  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'ai-acolyte: downloading recall model (bge-small, ~32MB)…', cancellable: true },
    (progress, token) => new Promise((resolve) => {
      // The same guard every execFile callback carries, and the only one of the
      // extension's long jobs that did not have it. Refusing to START is
      // strictly better than cancelling later: nothing opens a socket, nothing
      // writes a .tmp, and there is nothing for teardown to clean up.
      if (deactivated) { resolve(false); return; }
      fs.mkdirSync(modelDir, { recursive: true });
      // Reap partials abandoned by an earlier killed host (sweepStaleModelTemps above); never
      // this download's own name, and never one young enough to be a live transfer.
      sweepStaleModelTemps(modelDir, tmp);

      // Seed the vocab first: the model cannot load without it, and failing before a
      // 32MB transfer is friendlier than failing after one.
      if (!fs.existsSync(vocabTarget)) {
        if (!vocabSource) {
          vscode.window.showErrorMessage(
            `ai-acolyte: ${RECALL_VOCAB_FILE} not found — cannot set up the recall model.`);
          resolve(false); return;
        }
        try { fs.copyFileSync(vocabSource, vocabTarget); }
        catch (err) {
          vscode.window.showErrorMessage(
            `ai-acolyte: could not copy ${RECALL_VOCAB_FILE} — ${err.message}`);
          resolve(false); return;
        }
      }

      const out = fs.createWriteStream(tmp);
      let received = 0, total = 0, reported = 0, transfer = null;   // the redirect-following handle, not one request
      // ONE settlement, whichever of the nine call sites gets here first: the
      // eight `fail` calls and publish's success. Five `fail` calls are in the
      // transfer, across four independent channels (the follower's callback,
      // for its error and a non-200; the response stream; the short-file check
      // in the write stream's close callback; the write stream's error), and
      // three are in the publish step, which runs in that close callback or a
      // retry timer (teardown, a Cancel between attempts, and a rename error that
      // is not retried or has run out of attempts). One destroyed socket fires several of
      // them. Unguarded that showed the user two error toasts for one failure,
      // unlinked the .tmp twice, and called resolve() on an already-settled
      // promise, which is silent and hides the double-report. Recounted
      // 2026-10-13: this said six and five. It left out the rename step's own
      // two exits from the day it was written (05d5bc4 had seven `fail` calls
      // and the success), and b4271f3 added the Cancel check between attempts.
      let settled = false;

      const claim = () => {
        if (settled) return false;
        settled = true;
        if (transfer) liveTransfers.delete(transfer);
        return true;
      };

      const fail = (err) => {
        if (!claim()) return;
        // Silent when the host is going down: a toast raised from a torn-down
        // extension either lands on the successor's window or on nothing, and
        // "the download you did not cancel failed" is not a thing to tell
        // somebody who just reloaded. The cleanup still runs. A predecessor's
        // download is silent in the successor's window for the same reason.
        if (!deactivated && generation === activationGeneration) {
          vscode.window.showErrorMessage(`ai-acolyte: recall model download failed — ${err.message || err}`);
        }
        // Unlink INSIDE close()'s callback and resolve only after it: close() is async, so
        // unlinking beside it raced the open handle, which on Windows is a swallowed EPERM.
        out.close(() => { try { fs.unlinkSync(tmp); } catch { /* already gone */ } resolve(false); });
      };

      // The publish step: the one rename that makes the model real, retried
      // while a holder refuses it (MODEL_RENAME_HELD has why and the numbers).
      // On TIMERS, not Atomics.wait: this runs on the extension-host thread, and
      // a synchronous wait there freezes every extension in the window, which is
      // why writeFileAtomicSync's own comment counts its wait as a cost. Still
      // never an in-place write: the destination is absent or a whole file, and
      // when the attempts run out it fails exactly as a single refusal did, the
      // .tmp unlinked by `fail`. No re-read of the destination between attempts,
      // which strictWrite needs because its target is someone's AGENTS.md: this
      // one is the extension's own copy of a public asset in its own model
      // home, and this rename is its only writer.
      //
      // What a wait must not outlast is the download itself. So every attempt
      // first re-checks what can have ended it meanwhile: another channel
      // already settled it (its cleanup is unlinking the .tmp, and a rename now
      // would publish a file whose failure was already reported), the host was
      // torn down, or, on a retry, the user pressed Cancel. A Cancel does not
      // reach `fail` by itself at this point: the request has finished, and
      // destroying a finished request emits nothing, so the handle's sticky
      // `cancelled` flag is read instead.
      const publish = (attempt) => {
        if (settled) return;
        // A reload that landed during the transfer must not be finished off
        // by its own completion. This is the last moment before the file
        // becomes real, and renaming it here would publish a model into
        // ~/.claude on behalf of a host that no longer exists, including one a
        // fast re-activate has already replaced (`generation` above).
        if (deactivated || generation !== activationGeneration) { fail(new Error('extension deactivated')); return; }
        if (attempt > 1 && transfer?.cancelled) { fail(new Error('cancelled')); return; }
        // try/catch, because this runs inside out.close()'s callback or a timer
        // — long after the Promise executor returned. A throw here is not a
        // rejection, it is an UNCAUGHT exception, and the promise it was
        // supposed to settle stays pending, so the progress notification
        // spins for the life of the window. EXDEV (tmp and dest on
        // different volumes, which RECALL_MODEL_DIR can arrange) and EPERM
        // from an antivirus scanner both reach it.
        try { fs.renameSync(tmp, dest); }
        catch (renameError) {
          if (MODEL_RENAME_HELD.has(renameError.code) && attempt < MODEL_RENAME_ATTEMPTS) {
            setTimeout(publish, 20 * attempt, attempt + 1);
            return;
          }
          fail(renameError); return;
        }
        if (!claim()) return;
        resolve(true);
      };

      token.onCancellationRequested(() => transfer?.destroy(new Error('cancelled')));

      transfer = httpsGetFollow(RECALL_MODEL_URL, (res, err) => {
        if (err) { fail(err); return; }
        if (res.statusCode !== 200) { res.resume(); fail(new Error(`HTTP ${res.statusCode}`)); return; }
        total = Number(res.headers['content-length'] || 0);
        res.on('data', (chunk) => {
          received += chunk.length;
          if (total) {
            const pct = Math.floor((received / total) * 100);
            if (pct > reported) { progress.report({ increment: pct - reported }); reported = pct; }
          }
        });
        res.on('error', fail);
        res.pipe(out);
        out.on('finish', () => {
          out.close(() => {
            if (received < RECALL_MODEL_MIN_BYTES) { fail(new Error(`only received ${received} bytes — expected a ~32MB file`)); return; }
            publish(1);
          });
        });
        out.on('error', fail);
      });
      // AFTER the call, and only if nothing has settled yet: httpsGetFollow can
      // report a synchronous failure through its callback before it returns, and
      // registering a handle that is already dead would leave teardown
      // destroying it a second time.
      if (!settled) liveTransfers.add(transfer);
    })
  );
}

// The one action the card owns: force a full re-embed of the memory dir. Spawns the
// venv python directly (so recall.py doesn't need to re-exec) with the model + corpus
// pinned via env, so the cache and the card's stats always agree on the same dir.
async function rebuildRecall() {
  const dir = memoryStoreDir();
  if (!dir) {
    vscode.window.showInformationMessage('ai-acolyte: no MEMORY.md found to index.');
    return;
  }
  const script = recallScriptPath();
  if (!script) {
    vscode.window.showWarningMessage(
      'ai-acolyte: recall.py not found. Set its path so the card can rebuild the index.',
      'Set recall.py path…'
    ).then((c) => { if (c === 'Set recall.py path…') setRecallPath(); });
    return;
  }
  let st = recallStatus();
  if (!st.venv) {
    vscode.window.showWarningMessage(`ai-acolyte: DevToolbox venv python not found at ${st.py} — cannot rebuild the recall index.`);
    return;
  }
  if (!st.model) {
    const choice = await vscode.window.showWarningMessage(
      'ai-acolyte: the CPU recall model (bge-small-en-v1.5, ~32MB) isn\'t installed yet. Download it from Hugging Face now?',
      'Download', 'Cancel'
    );
    if (choice !== 'Download') return;
    const ok = await downloadRecallModel();
    if (!ok) return;
    st = recallStatus();
    if (!st.model) {
      vscode.window.showErrorMessage(
        `ai-acolyte: model download reported success but ${RECALL_MODEL_FILE} still was not detected — check ${RECALL_MODEL_HOME}.`);
      return;
    }
  }

  vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'ai-acolyte: rebuilding recall index…' },
    () => new Promise((resolve) => {
      const env = { ...process.env, RECALL_MODEL_DIR: st.modelDir, RECALL_MEMORY_DIR: dir, RECALL_REEXEC: '1' };
      endTreeAfter(trackChild(execFile(st.py, [script, '--rebuild'], { env }, (err, _stdout, stderr) => {
        // A 180s rebuild easily outlives a reload, and deactivate kills it — so
        // the error this reports would be the teardown's own SIGTERM.
        if (deactivated) { resolve(); return; }
        if (err) {
          vscode.window.showErrorMessage(`ai-acolyte: recall rebuild failed — ${(stderr || err.message || '').trim().slice(0, 300)}`);
        } else {
          const n = recallIndexCount(dir);
          vscode.window.showInformationMessage(`ai-acolyte: recall index rebuilt${n != null ? ` — ${n} memories embedded` : ''}.`);
        }
        dashboard?.refresh();
        resolve();
      })), 180000);
    })
  );
}

// The Claude memory card's Search (claudeMemoryUi.js), run the way rebuildRecall runs recall.py:
// the toolbox Python, the store the card shows, the CPU model when it is installed. With no model
// it searches by keywords (--lexical-only) rather than not at all, and says so, as the Codex card's
// search does. Never rejects: a missing piece is `{ unavailable }`, which the UI words. Tracked and
// tree-killed after two minutes like every child here, so a teardown cannot leave it running.
function runClaudeMemorySearch(query) {
  return new Promise((resolve) => {
    const dir = memoryStoreDir();
    if (!dir) { resolve({ unavailable: 'no Claude memory store (a folder with MEMORY.md) was found.' }); return; }
    const script = recallScriptPath();
    if (!script) { resolve({ unavailable: 'recall.py was not found. Set its path with memory.recallScript.' }); return; }
    const st = recallStatus();
    if (!st.venv) { resolve({ unavailable: `the DevToolbox Python was not found at ${st.py}.` }); return; }
    const lexical = !st.model;
    const env = { ...process.env, RECALL_MEMORY_DIR: dir, RECALL_REEXEC: '1', ...(st.modelDir ? { RECALL_MODEL_DIR: st.modelDir } : {}) };
    const args = [script, '--json', '-k', '10', ...(lexical ? ['--lexical-only'] : []), query];
    endTreeAfter(trackChild(execFile(st.py, args, { env, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (deactivated) { resolve({ unavailable: 'AI Acolyte is shutting down.' }); return; }
      if (err) { resolve({ unavailable: `the search failed: ${(stderr || err.message || '').trim().slice(0, 300)}` }); return; }
      try {
        resolve({ ...JSON.parse(stdout), ...(lexical ? { reason: 'The CPU model is not installed; Rebuild recall index offers to download it.' } : {}) });
      } catch { resolve({ unavailable: 'recall.py answered with something that is not JSON.' }); }
    })), 120000);
  });
}

// The Claude memory card's Inspect: every store found (memoryStoreDirs), the one the card shows,
// what is wrong in it (the same counts the card draws), and its gates. Paths with the home as ~.
function claudeMemorySources() {
  const home = (value) => String(value || '').replace(os.homedir(), '~');
  const conf = memoryConf();
  const { dir, report } = memoryReport();
  const stores = memoryStoreDirs().map((store) => {
    let files = 0; let lines = null; let tokens = null;
    try { files = fs.readdirSync(store).filter((name) => name.toLowerCase().endsWith('.md')).length; } catch { /* unreadable: 0 */ }
    try {
      const text = fs.readFileSync(path.join(store, 'MEMORY.md'), 'utf8');
      lines = text.replace(/\r?\n$/, '').split(/\r?\n/).length;
      tokens = Math.round(Buffer.byteLength(text, 'utf8') / 4);
    } catch { /* no index: unknown */ }
    return { dir: home(store), files, lines, tokens, primary: !!dir && path.resolve(store) === path.resolve(dir) };
  });
  const issues = [];
  if (report) {
    if (report.linesOver) issues.push(`MEMORY.md is ${report.lineCount} lines, past the ${conf.maxLines}-line cap Claude Code loads`);
    if (report.bytes > conf.totalBudget) issues.push(`MEMORY.md is over its ${Math.round(conf.totalBudget / 4)}-token budget`);
    // memoryLint's items: `over` is an index line past the per-line budget ({ line, len }), `broken`
    // a link whose target is missing ({ line, target }). Lines are 0-based there, 1-based here.
    for (const item of report.over || []) {
      issues.push(`MEMORY.md line ${Number(item?.line) + 1} is ${item?.len} characters, over the per-line budget`);
    }
    for (const item of report.broken || []) {
      issues.push(`MEMORY.md line ${Number(item?.line) + 1} links to ${item?.target}, which does not exist`);
    }
  }
  const gates = gatesCardData();
  return { primary: home(dir), stores, issues,
    gates: gates?.compiled ? `${gates.count} compiled, ${gates.on ? (gates.current ? 'installed and current' : 'installed, refresh pending') : 'not installed'}` : null };
}

// Silent background sync: no progress modal, no prompts, no downloads. Fires only when
// the script + venv + model are already present, the cache is genuinely behind the
// corpus, and the cooldown (15 min) has expired.
//
// Runs recall.py WITHOUT --rebuild, i.e. its incremental build_or_update: entries for
// deleted files are dropped, only changed files are re-embedded, and the ONNX session is
// not even constructed when there is nothing to do. --rebuild is force=True and belongs
// to the button, where the user asked for a full re-embed; on this path it re-embedded
// the entire corpus every tick — and because staleness was a count comparison against a
// file set that included MEMORY.md (which recall.py never embeds), every tick was 'stale'.
const RECALL_AUTO_COOLDOWN_MS = 15 * 60 * 1000;
function autoSyncRecallIfStale() {
  try {
    // Checked before the spawn, not only in the callback: a child started after
    // teardown is one killLiveChildren() has already been past.
    if (deactivated) return;
    if (Date.now() - recallRebuildAt < RECALL_AUTO_COOLDOWN_MS) return;
    const dir = memoryStoreDir();
    if (!dir) return;
    const script = recallScriptPath();
    const st = recallStatus();
    // Only sync when everything is already in place — no downloads, no prompts.
    if (!script || !st.venv || !st.model) return;
    if (!recallIndexStatus(dir).stale) return; // cache already matches the corpus
    recallRebuildAt = Date.now();
    const env = { ...process.env, RECALL_MODEL_DIR: st.modelDir, RECALL_MEMORY_DIR: dir, RECALL_REEXEC: '1' };
    endTreeAfter(trackChild(execFile(st.py, [script, '--list'], { env }, (err, _stdout, stderr) => {
      if (deactivated) return;
      if (!err) {
        const n = recallIndexCount(dir);
        vscode.window.setStatusBarMessage(
          `$(book) Recall index synced${n != null ? ` — ${n} memories embedded` : ''}`, 5000
        );
      } else {
        console.error('ai-acolyte: auto recall sync failed —', (stderr || err.message || '').trim().slice(0, 300));
      }
      dashboard?.refresh();
    })), 180000);
  } catch (err) {
    // Best-effort, but never silent. Three reachable throwers sit inside this try --
    // memoryReport(), recallStatus() and cfg() -- and recording nothing meant the recall
    // index could stop syncing for the life of the window with no trace anywhere.
    // It also recurs: the startup timer (extension.js:3634#recallSyncTimer) is one-shot, but
    // memBounce re-enters here on every MEMORY.md write, so a deterministic throw fires again
    // on every trigger and a broken run logged identically to a working one.
    console.error('ai-acolyte: auto recall sync could not run —', err);
  }
}

async function setRecallPath() {
  const val = await vscode.window.showInputBox({
    title: 'ai-acolyte: path to recall.py',
    prompt: "Absolute path to an ai-acolyte checkout's memory/recall.py (saved to user settings)",
    value: recallScriptPath(),
    ignoreFocusOut: true,
  });
  if (val && val.trim()) {
    await vscode.workspace.getConfiguration('permissionWildcarding')
      .update('memory.recallScript', val.trim(), vscode.ConfigurationTarget.Global);
    dashboard?.refresh();
  }
}

// The Memory card's data payload (pure Node). null when there's no MEMORY.md at all.
//
// `report` is optional and defaults to a fresh call, so the ~35 non-dashboard
// callers are unaffected. _push() passes one in because gatesCardData needs a
// single integer out of the same object, and computing it twice cost roughly
// 3-5 ms and 25-35 fs syscalls per refresh.
//
// A RANGE on purpose, not the constant "2.93 ms and 25 syscalls" this comment
// used to carry. The cost is a function of how many files the memory corpus
// holds, so it drifts upward as the corpus grows: the 2.93 ms / 25-syscall
// reading (12 readFileSync + 11 existsSync + 2 readdirSync per call) was
// re-measured the same day at min 5.00 ms / p50 5.23 ms and 35 syscalls
// (17 readFileSync + 16 existsSync + 2 readdirSync). Neither number is wrong;
// both are snapshots of a moving corpus, and quoting either as a constant is
// what made the first one read as a fact. Re-measure before citing a figure.
function memoryCardData(precomputed = null) {
  let out = null;
  try {
    const { conf, dir, report } = precomputed || memoryReport();
    // `conf.enabled` is honoured here, not just discovered — but NOT for the reason
    // this comment carried until 2026-09-25. It said memoryLint.activate() "returns
    // early when memory.enabled is false and so never registers
    // `permission-wildcarding.lintMemory`", so the card's link posted a command that
    // did not exist and VS Code answered "command not found". That justification
    // outlived its truth: memoryLint.js:768-776#activate registers the command UNCONDITIONALLY,
    // above the enabled check, showReport() answers for the disabled case itself
    // (memoryLint.js:1090-1094#conf.enabled), and test/memory-lint-watchers.test.js:490#lintMemory
    // pins it there. The stated failure mode has not been reachable since.
    //
    // The gate is still correct, for the reason that outlasted it. With the lint off
    // memoryLint clears its diagnostics and disposes its watchers
    // (memoryLint.js:1001#disposeWatchers) and refresh() never runs again, so nothing maintains what
    // this card draws. Rendering it would show a token count, an issue list and an
    // index status frozen at whatever the last enabled tick left behind — live-looking
    // data from an inert linter, which is worse than no card. Same key, two
    // components, and they have to agree about whether the feature is on.
    if (conf.enabled !== false && dir && report) {
      const st = recallStatus();
      // embedded/indexable both exclude MEMORY.md, so a complete cache reads N of N
      // rather than looking one short forever.
      const recall = recallIndexStatus(dir);
      out = {
        dir: dir.replace(os.homedir(), '~'),
        tokens: report.tokens,
        budgetTokens: Math.round(conf.totalBudget / 4),
        overBudget: report.bytes > conf.totalBudget,
        // The cap that actually binds, and the only one the loader enforces by itself.
        lines: report.lineCount,
        maxLines: conf.maxLines,
        linesOver: report.linesOver,
        // The MEMORY.md guard's 140-line target and broken-comment count (2026-10-19).
        linesTarget: report.linesTarget,
        linesOverTarget: report.linesOverTarget,
        comments: report.comments ? report.comments.length : 0,
        files: report.fileCount,
        indexable: recall.indexable,
        embedded: recall.embedded,
        stale: recall.stale,
        over: report.over.length,
        broken: report.broken.length,
        unresolved: report.unresolved.length,
        llm: st.state,
        // `modelDir` and `canRebuild` were here until 2026-10-14 and the webview read
        // neither. `canRebuild` was the costly one: recallScriptPath() probes the
        // configured path and the candidate recall.py locations with fs checks, on
        // every push. Rebuild decides for itself when clicked (rebuildRecall).
      };
    }
  } catch { /* memory card is optional — never break the dashboard */ }
  return out;
}

// `autoLearn.codexExecutable`, from the USER tier only (2026-10-14).
//
// This value is a program the extension RUNS, with no prompt: `--version` on a
// dashboard push (src/codex-version.js), `app-server` for the project-trust ask,
// `execpolicy check` for Auto Learn and "Why did this prompt?". Window-scoped, as
// it was, a repository's .vscode/settings.json could point it at a binary inside
// the repository, and opening the folder ran it. VS Code's own gate does not cover
// that: the manifest declares no `untrustedWorkspaces` capability, and the Workspace
// Trust guide says an extension that declares nothing "will be treated as not
// supporting Workspace Trust", so this extension is disabled in Restricted Mode and
// never runs in an untrusted folder at all (checked against
// code.visualstudio.com/api/extension-guides/workspace-trust, 2026-10-14). But
// trusting a folder is routinely done to read it, and trust is a statement about
// the editor, not about every binary path the folder names.
//
// So the key is `"scope": "machine"` in the manifest, which the contribution-points
// reference defines as settable "only in user settings or only in remote
// settings", and it is read here from inspect().globalValue, so a workspace or
// folder value is ignored even if one reaches inspect(): the same rule
// autoLearnWorkerTimeoutMs applies to the worker deadline, for the same reason.
// The CLI keeps its explicit --codex-executable flag.
function codexExecutableSetting(cfg) {
  const value = typeof cfg.inspect === 'function' ? cfg.inspect('autoLearn.codexExecutable')?.globalValue : undefined;
  return typeof value === 'string' && value ? value : 'codex';
}

// The same rule for a machine-scoped switch: the user tier's value, or `fallback` when the user
// never set one (or set one of the wrong type). Never the merged get(), which a workspace wins.
function userSetting(key, fallback) {
  const config = vscode.workspace.getConfiguration('permissionWildcarding');
  const value = typeof config.inspect === 'function' ? config.inspect(key)?.globalValue : undefined;
  return typeof value === typeof fallback ? value : fallback;
}

// ── settings a workspace may only tighten (2026-10-15) ──────────────────────────
// Four window-scoped keys decide whether, and how readily, the extension writes the user's
// global files unattended. In `auto-safe` every scan applies grants to ~/.claude/settings.json
// and ~/.codex/rules with no modal; `successThreshold` is how much evidence that takes;
// `codexScope: user` lets an apply write the Codex rules; `localDrain.enabled` promotes a
// workspace's .claude/settings.local.json into user scope. A repository's .vscode/settings.json
// could set all four, so it could opt the user into unattended writes the user had not chosen.
//
// `autoLearn.enabled` joined them on 2026-10-19 with the Toggle Auto Learn command: off stops the
// background scans, so it decides whether an auto-safe apply can happen unattended at all.
//
// The maintainer's decision: a workspace may make each one STRICTER, never looser. A lower mode,
// a higher threshold, Codex export off, Auto Learn off and the drain off all take effect per
// workspace or folder.
// A value that would loosen the user's own setting is ignored, with one output line, and the
// user tier stands (the manifest default when the user set nothing). They stay window-scoped,
// not machine-scoped, because a stricter per-project choice is worth keeping. The census that
// found them is "The settings census behind S2" in docs/engineering-record.md.
//
// `normalize` maps a raw value to a valid one, or undefined: an invalid value at any tier counts
// as unset. `strictness` orders the valid values, higher is stricter.
const AUTO_LEARN_MODES = ['observe', 'recommend', 'auto-safe'];
const CODEX_SCOPES = ['user', 'workspace', 'off'];
const TIGHTEN_ONLY = {
  'autoLearn.mode': {
    fallback: 'recommend', rule: 'a workspace may only lower the mode',
    normalize: (value) => (AUTO_LEARN_MODES.includes(value) ? value : undefined),
    strictness: (value) => AUTO_LEARN_MODES.length - 1 - AUTO_LEARN_MODES.indexOf(value),
  },
  // Floored at 1, as the manager floors it; a numeric string still counts, as Math.floor took one.
  'autoLearn.successThreshold': {
    fallback: 3, rule: 'a workspace may only raise the threshold',
    normalize: (value) => ((typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''))
      && Number.isFinite(Number(value)) ? Math.max(1, Math.floor(Number(value))) : undefined),
    strictness: (value) => value,
  },
  // `workspace` is the withdrawn scope. It is still accepted and writes no rules anywhere
  // (autoLearnConfig, below), so it ranks with `off`; between the two, the user's own stands.
  'autoLearn.codexScope': {
    fallback: 'user', rule: 'a workspace may only turn Codex rule export off',
    normalize: (value) => (CODEX_SCOPES.includes(value) ? value : undefined),
    strictness: (value) => (value === 'user' ? 0 : 1),
  },
  'localDrain.enabled': {
    fallback: true, rule: 'a workspace may only turn the automatic drain off',
    normalize: (value) => (typeof value === 'boolean' ? value : undefined),
    strictness: (value) => (value ? 0 : 1),
  },
  // The fifth key (2026-10-19). Off stops the extension's background scans, and with them every
  // unattended auto-safe apply, so a repository must not be able to switch them back on for a
  // user who turned Auto Learn off. A workspace may still turn it off.
  'autoLearn.enabled': {
    fallback: true, rule: 'a workspace may only turn Auto Learn off',
    normalize: (value) => (typeof value === 'boolean' ? value : undefined),
    strictness: (value) => (value ? 0 : 1),
  },
};

// The effective value of a tighten-only key: the strictest of the user tier, every workspace
// and folder value that is no looser than it, and VS Code's merged get(). get() can only
// tighten the answer. In VS Code it is one of those tiers already, and a value that reaches it
// any other way (a configuration without inspect()) is held to the user tier like the rest.
// `user` is returned too, because the mode toggle decides by it which tier to write.
function tightenOnlySetting(config, key) {
  const spec = TIGHTEN_ONLY[key];
  const tiers = (typeof config.inspect === 'function' && config.inspect(key)) || {};
  const userValue = spec.normalize(tiers.globalValue);
  const user = userValue ?? spec.fallback;
  const stricter = (a, b) => (b !== undefined && spec.strictness(b) > spec.strictness(a) ? b : a);
  let value = stricter(user, spec.normalize(config.get(key, spec.fallback)));
  for (const [tier, raw] of [['workspace', tiers.workspaceValue], ['folder', tiers.workspaceFolderValue]]) {
    const candidate = spec.normalize(raw);
    if (candidate === undefined) continue;
    if (spec.strictness(candidate) < spec.strictness(user)) {
      noteLooserSettingIgnored(`${tier} setting ${key}=${candidate} ignored: ${spec.rule} `
        + `(user setting: ${user}${userValue === undefined ? ', the default' : ''}).`);
    } else value = stricter(value, candidate);
  }
  return { value, user };
}

// One output line per ignored value per activation, never a notification: the value is legal,
// it just cannot loosen the user's own. autoLearnConfig() runs on every scan and every panel
// refresh, so without the Set this would print the same line each time. activate() clears it,
// as it clears warnedOnce.
const looserSettingsNoted = new Set();
function noteLooserSettingIgnored(line) {
  if (looserSettingsNoted.has(line)) return;
  looserSettingsNoted.add(line);
  try { sharedChannel()?.appendLine(`[${new Date().toISOString()}] Settings: ${line}`); }
  catch { /* a log line must never stop a setting being read */ }
}

// ── activation ────────────────────────────────────────────────────────────────
// Cross-agent Auto Learn keeps transcript text in memory only. Persistent state
// contains normalized prefixes, counters, reason labels, hashes, and cursors.
//
// enabled, mode, successThreshold and codexScope are tighten-only (above): a workspace
// or folder value may make each stricter than the user's setting, never looser.
function autoLearnConfig() {
  const cfg = vscode.workspace.getConfiguration('permissionWildcarding');
  const mode = tightenOnlySetting(cfg, 'autoLearn.mode').value;
  const codexScope = tightenOnlySetting(cfg, 'autoLearn.codexScope').value;
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  let codexRulesPath = path.join(CODEX_HOME_DIR, 'rules', 'permission-wildcarding.rules');
  let scopeWarning = '';
  if (codexScope === 'off') codexRulesPath = null;
  else if (codexScope === 'workspace') {
    // WITHDRAWN. Not silently upgraded to user scope either: a setting that
    // asked for a rules file inside the repository must not start writing one
    // into the home directory instead. Codex export is simply off until the
    // setting is changed, and the card says why.
    //
    // Three different trust notions were in play and none of them was the one
    // that decides: `vscode.workspace.isTrusted` says the EDITOR may run code
    // from this folder, the CLI flag asked nothing at all, and Codex's own
    // project trust is what actually governs whether a workspace rule file is
    // loaded. The value stays accepted so an existing settings.json reaches this
    // explanation rather than a schema error.
    codexRulesPath = null;
    scopeWarning = WORKSPACE_SCOPE_WITHDRAWN_NOTE;
  }
  return {
    enabled: tightenOnlySetting(cfg, 'autoLearn.enabled').value,
    mode,
    threshold: tightenOnlySetting(cfg, 'autoLearn.successThreshold').value,
    intervalMinutes: Math.max(1, Number(cfg.get('autoLearn.intervalMinutes')) || 15),
    debounceSeconds: Math.max(1, Number(cfg.get('autoLearn.debounceSeconds')) || 120),
    codexScope,
    codexRulesPath,
    codexExecutable: codexExecutableSetting(cfg),
    scopeWarning,
    // Evidence/state is still partitioned and cwd-filtered by the open
    // workspace. That is independent of scope: it decides which observations
    // count, not where a rule is written, and user-scope export has always used
    // it. The trusted-workspace rule ROOT is gone with the capability it served,
    // and test/codex-workspace-scope.test.js fails the build if either of its
    // two symbols comes back into the packaged extension.
    workspaceRoot,
  };
}

function autoLearnManagerOptions(cfg = autoLearnConfig()) {
  return {
    // One spelling per key: the `homeDir` / `successThreshold` duplicates were
    // removed 2026-10-13 (they shadowed the manager's fallback legs). Guarded by
    // test/codex-inventory-ui.test.js, which rejects a key the manager never reads.
    home: os.homedir(), codexHome: CODEX_HOME_DIR, mode: cfg.mode,
    threshold: cfg.threshold,
    codexRulesPath: cfg.codexRulesPath, codexExecutable: cfg.codexExecutable,
    workspaceRoot: cfg.workspaceRoot,
    // Named, not left to the manager's default, because the worker runner releases a
    // lock a dead worker left at POLICY_LOCK_PATH (getAutoLearnWorkerRunner). Two
    // derivations of one path could drift apart, and the cleanup would then look at a
    // file the worker never wrote.
    lockPath: POLICY_LOCK_PATH,
    // No `codexHistory` here, on purpose. It pinned the Codex root to
    // `sessions/` alone and overrode the manager's default, which also reads
    // `archived_sessions/`: archiving a thread MOVES its rollout there (measured
    // 2026-10-13), so the pin dropped every archived thread's calls from the
    // corpus. Both folders hang off CODEX_HOME_DIR, which the manager already
    // gets as `codexHome` above and which is in the cache key below.
    paths: {
      claudeHistory: PROJECTS_DIR,
      claudeSettings: SETTINGS,
      codexRules: cfg.codexRulesPath,
    },
  };
}

function getAutoLearnManager() {
  const cfg = autoLearnConfig();
  const key = JSON.stringify({
    home: os.homedir(), codexHome: CODEX_HOME_DIR, mode: cfg.mode, threshold: cfg.threshold,
    codexRulesPath: cfg.codexRulesPath, codexExecutable: cfg.codexExecutable,
    workspaceRoot: cfg.workspaceRoot,
  });
  if (autoLearnManager && key === autoLearnManagerKey) return autoLearnManager;
  autoLearnManager = createAutoLearnManager(autoLearnManagerOptions(cfg));
  autoLearnManagerKey = key;
  return autoLearnManager;
}

function invalidateAutoLearnManager() {
  autoLearnManager = null;
  autoLearnManagerKey = '';
  autoLearnCardCache = null;
}

// The worker is spawned by PATH, so the Module._load redirect a test installs
// cannot reach it: `./src/` exists only in a packaged extension, where
// scripts/package.mjs copies repo-root src/ next to this file, and is generated
// and gitignored in the repository. Same split requireShared() handles in
// autoLearnUi.js. Without the fallback a scan dies with MODULE_NOT_FOUND on any
// fresh checkout, which is CI (npm test runs before packaging) and anyone
// debugging the extension from source.
function autoLearnWorkerPath() {
  const packaged = path.join(__dirname, 'src', 'auto-learn-worker.js');
  if (fs.existsSync(packaged)) return packaged;
  const repository = path.join(__dirname, '..', 'src', 'auto-learn-worker.js');
  return fs.existsSync(repository) ? repository : packaged;
}

// The worker deadline from `autoLearn.workerTimeoutSeconds`, in ms, or undefined.
// Before 2026-10-13 only PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS could set it.
//
// UNDEFINED UNLESS THE USER SET IT, which is why this reads inspect() and not
// get(): get() returns the manifest default (300) whether or not anyone chose
// it, and a number here outranks the env var in the runner, so an untouched
// setting would silently cancel an env override that already works.
//
// globalValue ONLY. The key is machine-scoped so that a cloned repository's
// .vscode/settings.json cannot set it to 0 and leave a wedged worker holding
// teardown open; VS Code ignores a machine setting at workspace scope, and
// reading only the user tier here keeps that true even if an inspect() result
// carried one. Anything that is not a finite number >= 0 counts as unset: an
// invalid value keeps the deadline rather than switching it off.
function autoLearnWorkerTimeoutMs() {
  const config = vscode.workspace.getConfiguration('permissionWildcarding');
  if (typeof config.inspect !== 'function') return undefined;
  const seconds = config.inspect('autoLearn.workerTimeoutSeconds')?.globalValue;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.round(seconds * 1000);
}

function getAutoLearnWorkerRunner() {
  if (!autoLearnWorkerRunner) {
    autoLearnWorkerRunner = createAutoLearnWorkerRunner({
      workerPath: autoLearnWorkerPath(),
      optionsProvider: () => autoLearnManagerOptions(),
      // The function itself, re-read by the runner on every operation: the
      // runner outlives every configuration change, so a number would be frozen.
      timeoutMs: autoLearnWorkerTimeoutMs,
      onMutation: () => invalidateAutoLearnManager(),
      // A worker that dies holding the policy lock leaves it naming this host's pid,
      // which no other writer will reclaim while the window is open. The runner hands
      // each worker a token and calls this once the thread has exited.
      releaseLock: (owner) => releaseLockOwnedBy(POLICY_LOCK_PATH, owner),
      onAbandonedLock: logAbandonedPolicyLock,
    });
  }
  return autoLearnWorkerRunner;
}

// One line per release, in the Acolyte channel, because the panel only ever shows the
// NEXT symptom ("mid-scan") and the extension host log never receives console output.
// How the worker ended is the one fact the 2026-12-03 diagnosis could not recover.
function logAbandonedPolicyLock(info) {
  try {
    const operation = `'${info?.operation}'`;
    let how;
    if (info?.timedOut) {
      how = `it missed its ${Math.round((info.timeoutMs || 0) / 1000)} s deadline and was ended`;
    } else if (info?.error) {
      how = `it failed: ${info.error}${info.errorCode ? ` (${info.errorCode})` : ''}`;
    } else {
      how = `it exited with code ${info?.exitCode} ${info?.answered ? 'after answering' : 'without answering'}`;
    }
    const line = info?.released
      ? `Auto Learn: released the policy lock a ${operation} worker left behind; ${how}.`
      : `Auto Learn: a ${operation} worker left the policy lock behind and it could not be released `
        + `(${info?.releaseError}); ${how}. Scans, the wildcarding pass and local drain stay blocked `
        + `until ${POLICY_LOCK_PATH} is removed.`;
    const channel = sharedChannel();
    if (channel) channel.appendLine(`[${new Date().toISOString()}] ${line}`);
    else console.warn(`ai-acolyte: ${line}`);
  } catch (error) {
    console.error('ai-acolyte: could not log a released policy lock -', error);
  }
}

function runAutoLearnWorker(operation, ...args) {
  // The `deactivated` check has to live HERE, not in the runner. deactivate()
  // nulls `autoLearnWorkerRunner` so a same-realm re-activate can get a working
  // one — which means a late call arriving after teardown finds an empty slot,
  // and getAutoLearnWorkerRunner() cheerfully builds a FRESH runner with
  // `deactivating: false`. Its own guard cannot see the teardown that already
  // happened. So the caller that used to be refused forever ("Auto Learn is
  // deactivating") would instead start a real Worker post-teardown and let it
  // write settings.json, the claims registry and the Codex rules file.
  //
  // Rejecting rather than resolving: every caller treats this as an operation
  // that either produced a result or failed, and a silent success would be read
  // as "the scan found nothing".
  if (deactivated) {
    return Promise.reject(new Error('Auto Learn is deactivating'));
  }
  return getAutoLearnWorkerRunner().run(operation, ...args);
}

// Both of these used to carry a second leg: status -> getStatus, listCandidates ->
// getCandidates. Neither could ever run. The alternative name was an ALIAS on the
// same object src/auto-learn-manager.js returns, so it was present exactly when the
// first name was and absent exactly when it was not, and the `typeof` test above it
// decided nothing. Removed 2026-09-25, together with the aliases themselves; the
// manager now refuses to carry two names for one function and a test says so.
//
// The `?.` and the {} are NOT the same thing and stay: getAutoLearnManager() is nulled
// for the whole of deactivate() (extension.js:7539#autoLearnManager), so a refresh
// racing a teardown really can arrive here with nothing.
function managerStatus(manager) {
  return typeof manager?.status === 'function' ? manager.status() : {};
}

// The shape normalisation below is a different question and is load-bearing: a
// worker result arrives as `{ candidates: [...] }` while a direct call returns the
// array itself.
function managerCandidates(manager, options) {
  const value = typeof manager?.listCandidates === 'function'
    ? manager.listCandidates(options) : [];
  return Array.isArray(value) ? value : (Array.isArray(value?.candidates) ? value.candidates : []);
}

function countAutoLearnCandidates(candidates, status = {}, requiredTargets = ['claude'], mode = 'recommend', settings = null, reviewed = null) {
  const pending = candidates.filter((candidate) =>
    !isCandidateComplete(candidate, status, requiredTargets));
  if (mode === 'observe') {
    return { total: candidates.length, safe: 0, review: 0, covered: 0, observe: pending.length, applied: candidates.length - pending.length };
  }
  const reviewable = reviewed ?? reviewableCandidates(candidates, status, requiredTargets, settings);
  return {
    total: candidates.length,
    // The auto-safe part of what Review SHOWS, not of every pending family
    // (2026-10-14). Counted from `pending` it included families an existing allow
    // rule already covers, which Review hides, so the card read "2 safe to apply"
    // over a Review that opened nothing. Applying one of those changes no prompt
    // (settings.json is left byte-identical; only the claims registry records the
    // covering rule), so it belongs in `covered`, where it is already counted.
    safe: reviewable.candidates.filter((candidate) =>
      candidate.autoSafe || candidate.disposition === 'auto-safe').length,
    review: reviewable.candidates.length,
    covered: reviewable.covered.length,
    observe: pending.filter((candidate) => candidate.disposition === 'observe').length,
    applied: candidates.length - pending.length,
  };
}

function autoLearnStateStamp(manager) {
  try {
    const stat = fs.statSync(manager?.paths?.state);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch { return 'absent'; }
}

// A manual action takes a fresh overview of status and candidates in one state
// read. A subsequent dashboard render can share it while the stamp still matches.
function autoLearnEvidence(fresh = false) {
  const manager = getAutoLearnManager();
  const key = `${autoLearnManagerKey}|${autoLearnStateStamp(manager)}`;
  if (!fresh && autoLearnCardCache?.key === key) return autoLearnCardCache.data;
  const view = manager.overview();
  const data = {
    status: view?.status || {},
    candidates: Array.isArray(view?.candidates) ? view.candidates : [],
  };
  autoLearnCardCache = { key, data };
  return data;
}

// What the last scan could not read, taken from the manager's persisted
// `lastScanStats` rather than from a scan() return value — so it survives a
// window reload and is answerable on any refresh, not only in the seconds after
// a scan.
//
// `autoLearnLastError` is a DIFFERENT thing: it is the message of an exception
// that escaped, i.e. a scan that never returned. These are the failures of a scan
// that DID return, reporting that part of the corpus was unreadable, and they
// were visible nowhere in the UI while `bin/wildcard-perms --learn scan` printed
// every one of them. That is the exact shape of the defect that sat unnoticed for
// eight days (src/auto-learn-manager.js:2901-2903#errors: "`errors` was computed here
// all along and then not returned, so a file that failed every scan for eight
// days was invisible"). Surfacing it in the CLI and not in the panel most users
// live in only moves where it hides.
function autoLearnScanHealth(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const count = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  return {
    files: count(stats.files),
    observations: count(stats.observations),
    errors: count(stats.errors),
    partial: count(stats.partial),
    unmatchedResults: count(stats.unmatchedResults),
    // One number, because the four prune counters are one housekeeping fact from
    // the card's point of view and four stats tiles it does not have room for.
    pruned: count(stats.prunedObservations) + count(stats.prunedCursors)
      + count(stats.prunedCandidates) + count(stats.prunedGrants),
    // NOT part of that sum, and the reason it is its own field: the other four say
    // housekeeping ran. This one says housekeeping could not finish. The observation
    // cap evicts whole below-threshold families once they alone exceed it, but never
    // one carrying a human decision (src/auto-learn-manager.js:1020-1060#CEILING), so
    // that residue can still hold the map past its limit (until 2026-09-25 the whole
    // protected set could). This is the only number that says it happened, and
    // it had no reader at all: computed, persisted in lastScanStats, printed by the
    // CLI, and never once shown in the panel.
    retainedObservations: count(stats.retainedObservations),
    // "The cursor map was preserved because nothing was enumerated." Distinct
    // from `errors`, which says a root failed but not that the scan was therefore
    // unable to look at anything — and indistinguishable, on the numbers alone,
    // from an ordinary quiet scan.
    blindScan: stats.blindScan === true,
    // "The Codex rollout directory this scan read may no longer be where Codex
    // writes." A migrated backend leaves `~/.codex/sessions` frozen, and a scan
    // of a frozen directory reports exactly the numbers a quiet week reports.
    // `codexHistoryInspected: 'partial'` is the other half: the comparison could
    // not be made, which is not an answer of `false`. `'unavailable'` is a
    // different statement again — the probe needs `node:sqlite` and the host
    // cannot load it. VS Code 1.141.1 (Node 24.21.0) loads it; hosts within the
    // ^1.80 engine floor may not, so the `unavailable` tier stays (measured
    // 2026-10-13). It is passed through UNCHANGED rather than folded into
    // 'partial', because scanTrouble treats only the latter as trouble.
    codexHistoryStale: stats.codexHistoryStale === true,
    codexHistoryInspected: stats.codexHistoryInspected || 'skipped',
    // What `stale` is made of, so the card can say WHICH divergence it saw. The
    // fixed sentence it replaced ("history store has moved") was wrong about the
    // one case anyone actually hit: four archived threads, nothing moved.
    codexHistoryFindings: stats.codexHistoryFindings && typeof stats.codexHistoryFindings === 'object'
      ? stats.codexHistoryFindings : null,
    // Three: it is a hover title, not a report. The output channel gets every one.
    codexHistoryReasons: (Array.isArray(stats.codexHistoryReasons) ? stats.codexHistoryReasons : []).slice(0, 3),
    // The folders a held Codex rebuild waits for, which the line calls trouble (G3). Names only.
    codexRebuildWaitingFor: (Array.isArray(stats.codexRebuildWaitingFor) ? stats.codexRebuildWaitingFor : []).filter((f) =>
      f && typeof f.name === 'string' && f.name && !/[\\/]/.test(f.name)).map((f) => ({ name: f.name, link: f.link === true })),
    // Budget deferral is catch-up, drawn beside what is left; a skipped stretch is lost bytes, and trouble.
    deferredBytes: count(stats.deferredBytes), unreadable: count(stats.unreadable),
    // Compressed Codex transcripts not read, by why. Said beside the verdict, never trouble.
    compressedUnsupported: count(stats.compressedUnsupported), compressedOversize: count(stats.compressedOversize),
  };
}

function autoLearnCardData() {
  const cfg = autoLearnConfig();
  let status = {};
  let candidates = [];
  try {
    ({ status, candidates } = autoLearnEvidence());
  } catch (error) {
    autoLearnLastError = error.message;
  }
  return {
    enabled: cfg.enabled, mode: cfg.mode, threshold: cfg.threshold,
    codexScope: cfg.codexScope, scopeWarning: cfg.scopeWarning,
    busy: autoLearnBusy, error: autoLearnLastError,
    // No `lastScanAt` / `lastApplyAt` since 2026-10-14 (finding 9). Each carried a
    // second leg (`|| status.lastScan`, `|| status.lastApplicationAt`) that could
    // never decide anything, because the manager's status sets both spellings
    // from the same value; and the webview read neither field at all, so the
    // census in test/dashboard-view.test.js now holds this card to the same rule
    // as the payload: every field posted has a reader. `canUndo` lost the same
    // kind of leg: status.canUndo IS Boolean(state.lastApplication).
    counts: countAutoLearnCandidates(
      candidates, status, cfg.codexRulesPath ? ['claude', 'codex'] : ['claude'], cfg.mode, readSettings(),
    ),
    scan: autoLearnScanHealth(status.lastScanStats),
    codexEvidence: status.codexEvidence || null,
    canUndo: status.canUndo === true,
  };
}

function autoLearnApplicationMessage(summary, verb = 'applied') {
  const count = summary?.appliedCount || 0;
  const targets = uniqueTargets(summary?.changedTargets);
  const housekeeping = backupPruneSuffix(summary);
  if (!targets.length) {
    return (count
      ? `Auto Learn recorded ${count} already-covered command ${count === 1 ? 'family' : 'families'}; no policy file changed.`
      : 'Auto Learn did not change a policy file.') + housekeeping;
  }
  const scope = policyTargetLabel(targets);
  if (!count) {
    return `Auto Learn reconciled ${scope} policy.` + codexRestartSuffix(targets) + housekeeping;
  }
  return `Auto Learn ${verb} ${count} command ${count === 1 ? 'family' : 'families'} in ${scope}.` +
    codexRestartSuffix(targets) + housekeeping;
}

// `userInitiated` is the prerequisite scan Review and Apply safe run for a person who
// just clicked, and it differs from a background scan in three ways only: the failure
// backoff does not apply to it (that exists so a bad history record is not re-read on
// every watcher event, and a click is not one), a failure is SHOWN rather than logged,
// and the application report is left to the caller, which folds it into its own.
// Those callers reach it through scanBeforeUserAction(), which waits on a scan that
// is already running instead of arriving here to be refused by the latch.
async function runAutoLearnScan(manual = false, userInitiated = false) {
  if (deactivated) {
    if (manual || userInitiated) vscode.window.showErrorMessage('Auto Learn scan failed: Auto Learn is deactivating');
    return null;
  }
  // Which activation owns this scan. Read BEFORE the first await, for the same
  // reason deactivate() reads it before its drain: everything after the await is
  // racing a possible re-activate. See the `finally` at the bottom of this function.
  const generation = activationGeneration;
  const cfg = autoLearnConfig();
  if (!cfg.enabled && !manual) return null;
  if (!manual && !userInitiated && Date.now() < autoLearnNextRetryAt) return null;
  if (autoLearnBusy) {
    if (manual) vscode.window.setStatusBarMessage('$(sync~spin) Auto Learn scan already running', 3000);
    return null;
  }
  autoLearnBusy = true;
  autoLearnLastError = null;
  // Published with the latch, synchronously, so a Review clicked during the yield
  // below already finds it. Settled in the `finally`, after the latch is released.
  let outcome = null;
  let settle;
  const inFlight = new Promise((resolve) => { settle = resolve; });
  autoLearnScanInFlight = inFlight;
  // Only the busy affordance changed. A full refresh here re-read every passive
  // dashboard source before a potentially long worker scan; completion below still
  // performs a full refresh because candidates, policy and history state may change.
  dashboard?.refreshAutoLearnBusy();
  if (manual) vscode.window.setStatusBarMessage('$(sync~spin) Auto Learn: scanning Claude + Codex history…', 4000);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!isCurrentActivation(generation)) return null;
    const result = await runAutoLearnWorker('scan', { mode: cfg.mode, threshold: cfg.threshold });
    if (!isCurrentActivation(generation)) return null;
    autoLearnFailureCount = 0;
    autoLearnNextRetryAt = 0;
    logScanTrouble(result);
    const summary = applicationSummary(result);
    const applied = summary.appliedCount;
    if (manual) {
      const { candidates, status } = autoLearnEvidence(true);
      const counts = countAutoLearnCandidates(candidates, status,
        cfg.codexRulesPath ? ['claude', 'codex'] : ['claude'], cfg.mode, readSettings());
      let message = `Auto Learn: ${counts.safe} safe, ${counts.review} review, ${counts.observe} still observing`;
      if (applied && summary.changedTargets.length) {
        message += `; auto-applied ${applied} in ${policyTargetLabel(summary.changedTargets)}`;
      } else if (applied) {
        message += `; recorded ${applied} already-covered ${applied === 1 ? 'family' : 'families'}`;
      } else if (summary.changedTargets.length) {
        message += `; reconciled ${policyTargetLabel(summary.changedTargets)} policy`;
      }
      vscode.window.showInformationMessage(
        message + '.' + codexRestartSuffix(summary.changedTargets) + backupPruneSuffix(summary)
      );
    } else if ((applied || summary.changedTargets.length) && !userInitiated) {
      vscode.window.showInformationMessage(autoLearnApplicationMessage(summary, 'safely applied'));
    }
    outcome = { result };
    return result;
  } catch (error) {
    if (!isCurrentActivation(generation)) return null;
    outcome = { error };
    autoLearnLastError = error.message;
    if (!manual && !userInitiated) {
      autoLearnFailureCount += 1;
      // Retry transient failures, without hammering a deterministic bad history
      // record on every watcher event. A successful scan resets this backoff.
      const delayMinutes = Math.min(60, 2 ** Math.min(autoLearnFailureCount - 1, 6));
      autoLearnNextRetryAt = Date.now() + delayMinutes * 60 * 1000;
    }
    if (manual || userInitiated) vscode.window.showErrorMessage(`Auto Learn scan failed: ${error.message}`);
    else console.error('ai-acolyte: Auto Learn scan failed —', error);
    return null;
  } finally {
    // Only if this scan still owns the latch. deactivate() guards its own clear the
    // same way (extension.js:7603#autoLearnBusy) and that guard was UNFALSIFIABLE until
    // this one existed — deleting it left the suite green, because this line cleared the
    // latch for it on every path. Both halves are needed and the pair is one rule.
    //
    // The hole: two scans really can overlap, because activate() releases the latch
    // unconditionally so that a wedged predecessor cannot strand it (extension.js:3332#autoLearnBusy).
    // One boolean cannot track two, so whichever settles FIRST used to clear it, and a
    // predecessor settling after a re-activate opened "already running" for a scan
    // that was still running. A second worker was then dispatched against it.
    if (generation === activationGeneration) autoLearnBusy = false;
    // The slot by IDENTITY rather than by generation: same rule, and it also keeps a
    // predecessor from emptying a slot the successor's own scan now holds. activate()
    // empties it with the latch, so nothing waits on a scan a teardown abandoned.
    if (autoLearnScanInFlight === inFlight) autoLearnScanInFlight = null;
    settle(outcome);
    if (isCurrentActivation(generation)) dashboard?.refresh();
  }
}

// The prerequisite scan behind Review and Apply safe, for a person who just clicked
// and, until 2026-10-14, often saw nothing happen at all. Every one of
// runAutoLearnScan's three silent nulls was reachable from those buttons: another
// scan holding the latch, the background failure backoff, and a worker that threw,
// which reached console.error and nothing else. And for the seconds a scan takes
// there was no sign that anything had started.
//
// So: a status-bar message from the first instant until the scan settles; a scan
// already in flight is WAITED ON, never duplicated (one worker, and its latch and
// generation rules untouched); the backoff and the failure toast are runAutoLearnScan's
// `userInitiated` leg. Returns { result, joined } or null after saying why. A joined
// scan's application was reported by its owner, so `joined` tells the caller not to
// report it a second time.
async function scanBeforeUserAction(purpose) {
  const generation = activationGeneration;
  const progress = vscode.window.setStatusBarMessage(`$(sync~spin) Auto Learn: scanning history before ${purpose}…`);
  try {
    if (autoLearnScanInFlight) {
      const outcome = await autoLearnScanInFlight;
      if (!outcome || !isCurrentActivation(generation)) return null;
      const { result, error } = outcome;
      if (error) {
        vscode.window.showErrorMessage(`Auto Learn scan failed: ${error.message}`);
        return null;
      }
      return { result, joined: true };
    }
    const result = await runAutoLearnScan(false, true);
    return result === null ? null : { result, joined: false };
  } finally {
    progress.dispose();
  }
}

async function applyAutoLearnSafe() {
  const generation = activationGeneration;
  const cfg = autoLearnConfig();
  if (!cfg.enabled) {
    vscode.window.showWarningMessage(`Auto Learn is off. ${AUTO_LEARN_TURN_ON} before applying policy.`);
    return;
  }
  if (cfg.mode === 'observe') {
    vscode.window.showWarningMessage('Auto Learn is in observe mode. Switch to recommend or auto-safe before applying policy.');
    return;
  }
  const scan = await scanBeforeUserAction('applying');
  if (!scan || !isCurrentActivation(generation)) return;
  // A joined scan's application was already reported by the scan that made it.
  const scanResult = scan.joined ? null : scan.result;
  const scanSummary = applicationSummary(scanResult);
  try {
    const result = await runAutoLearnWorker('apply', { includeReviewed: false });
    if (!isCurrentActivation(generation)) return;
    const summary = applicationSummary(scanResult, result);
    const count = summary.appliedCount;
    if (!count && !summary.changedTargets.length) {
      vscode.window.showInformationMessage('Auto Learn: no unapplied safe candidates meet the threshold.');
    }
    else vscode.window.showInformationMessage(autoLearnApplicationMessage(summary, 'applied'));
  } catch (error) {
    if (!isCurrentActivation(generation)) return;
    autoLearnLastError = error.message;
    if (scanSummary.appliedCount || scanSummary.changedTargets.length) {
      vscode.window.showInformationMessage(
        autoLearnApplicationMessage(scanSummary, 'safely applied during the prerequisite scan')
      );
    }
    vscode.window.showErrorMessage(`Auto Learn apply failed after scanning: ${error.message}`);
  }
  dashboard?.refresh();
}

// What Review hid as covered, and which rule covers each. READ-ONLY on purpose: no
// checkboxes and nothing applied, because granting a covered family changes no
// prompt. It exists so that "23 already covered" can be checked, not taken on trust.
async function showCoveredAutoLearnFamilies(covered, settings) {
  if (deactivated) return;   // the host went while the modal was up
  await vscode.window.showQuickPick(coveredFamilyItems(covered, settings), {
    title: `Auto Learn: ${covered.length} already covered by allow rules (read-only)`,
    placeHolder: 'Nothing here is granted or changed. Each row names the allow rule that covers it.',
    matchOnDescription: true,
  });
}

async function reviewAutoLearnCandidates() {
  const generation = activationGeneration;
  const cfg = autoLearnConfig();
  if (!cfg.enabled) {
    vscode.window.showWarningMessage(`Auto Learn is off. ${AUTO_LEARN_TURN_ON} before reviewing candidates.`);
    return;
  }
  if (cfg.mode === 'observe') {
    vscode.window.showWarningMessage('Auto Learn is in observe mode. Switch to recommend to review candidates.');
    return;
  }
  const scan = await scanBeforeUserAction('review');
  if (!scan || !isCurrentActivation(generation)) return;
  // A joined scan's application was already reported by the scan that made it.
  const scanResult = scan.joined ? null : scan.result;
  const scanSummary = applicationSummary(scanResult);
  const scanApplication = scanSummary.appliedCount || scanSummary.changedTargets.length
    ? autoLearnApplicationMessage(scanSummary, 'safely applied during the review scan') : null;
  const notifyScanApplication = () => {
    if (scanApplication) vscode.window.showInformationMessage(scanApplication);
  };
  const { status, candidates: allCandidates } = autoLearnEvidence(true);
  const requiredTargets = cfg.codexRulesPath ? ['claude', 'codex'] : ['claude'];
  const settingsNow = readSettings();
  const removalNote = codexRemovalNote(allCandidates);
  const reviewed = reviewableCandidates(
    allCandidates, status, requiredTargets, settingsNow,
  );
  const { covered, candidates } = reviewed;
  const coveredNote = covered.length
    ? ` (${covered.length} already covered by existing allow rules — hidden)`
    : '';
  // A family a managed ask covers is withheld from this list, because no rule
  // written from here can stop its prompt. Withholding it silently was the
  // whole problem: the prompts kept arriving with nothing in Review to explain
  // them, and a grant already in settings.json looked like it had just failed.
  // The wording lives in autoLearnUi.js, where it is under test.
  const managed = status.managed || {};
  const blockedCount = (managed.inertFamilies || []).length;
  const blockedNote = managedBlockedNote(managed);
  const showBlockedDetail = () => {
    const channel = sharedChannel({ fresh: true });
    if (!channel) return;   // the host went while this notification was up
    for (const line of managedBlockedDetail(managed)) channel.appendLine(line);
    channel.show(true);
  };
  if (!candidates.length) {
    // MODAL since 2026-10-14. This was a toast, at the one moment a toast fails: the
    // user has just clicked Review and is waiting for a list. A corner notification is
    // easy to miss and is not shown at all under Do Not Disturb, so the button read as
    // dead. It is now the single report for this outcome, the review scan's own
    // application included, rather than that application replacing it.
    const counts = countAutoLearnCandidates(allCandidates, status, requiredTargets, cfg.mode, settingsNow, reviewed);
    const families = (count, singular, plural) =>
      `${count} command ${count === 1 ? `family ${singular}` : `families ${plural}`}`;
    const them = covered.length === 1 ? 'it' : 'them';
    const detail = [
      scanApplication,
      covered.length ? `${families(covered.length, 'is', 'are')} already covered by an allow rule in your ` +
        `settings. Granting ${them} would change no prompt, so Review hides ${them}.` : null,
      counts.observe ? `${families(counts.observe, 'is', 'are')} still being observed: each is offered ` +
        `here once it reaches ${cfg.threshold} successful runs.` : null,
    ].filter(Boolean);
    if (!detail.length) {
      detail.push(counts.total ? 'Every learned command family is already granted or withheld.'
        : 'Auto Learn has not learned a command family from Claude or Codex history yet.');
    }
    const choice = await vscode.window.showInformationMessage(
      `Auto Learn: no candidates are ready for review${coveredNote}${blockedNote}${removalNote}.`,
      { modal: true, detail: detail.join('\n\n') },
      ...(covered.length ? ['Show covered'] : []),
      ...(blockedCount || managed.degraded ? ['Show blocked'] : []),
    );
    if (!isCurrentActivation(generation)) return;
    if (choice === 'Show covered') await showCoveredAutoLearnFamilies(covered, settingsNow);
    else if (choice === 'Show blocked') showBlockedDetail();
    return;
  }
  // A deny or ask rule beats a user allow entry, and managed policy can supply
  // either. Say so up front rather than letting a granted family keep prompting.
  const overrideOf = (candidate) => {
    if (!candidate.claudePermission) return null;
    const { decision } = claudePermissionDecision(settingsNow, candidate.claudePermission);
    return decision === 'deny' || decision === 'ask' ? decision : null;
  };
  const picks = await vscode.window.showQuickPick(candidates.map((candidate) => ({
    label: `${candidate.claudePermission || candidate.prefix?.join(' ') || candidate.key} [pending: ${policyTargetLabel(candidatePendingTargets(candidate, status, requiredTargets))}]`,
    description: `${candidate.counts?.success ?? candidate.successfulRuns ?? 0} successes · ${candidate.risk}`,
    detail: [overrideOf(candidate) ? `policy ${overrideOf(candidate)} overrides this grant` : null,
      codexRemovalExplanation(candidate),
      candidate.autoSafe ? 'safe' : 'manual review',
      (candidate.sources || []).join(' + '), (candidate.reasons || []).join(', ')]
      .filter(Boolean).join(' · '),
    candidate,
  })), {
    canPickMany: true,
    ignoreFocusOut: true,
    title: `Auto Learn candidates${coveredNote}${blockedNote}${removalNote}`,
    placeHolder: 'Select command families to add to Claude permissions and validated Codex rules',
  });
  if (!isCurrentActivation(generation)) return;
  if (!picks?.length) { notifyScanApplication(); return; }
  // Confirm on risk and policy override, not on auto-safe eligibility — see
  // selectionsNeedingConfirmation in autoLearnUi.js for why.
  const notable = selectionsNeedingConfirmation(
    picks.map((pick) => pick.candidate), overrideOf,
  );
  if (notable.length) {
    const named = notable.slice(0, 6).map((entry) => {
      const label = entry.candidate.claudePermission ||
        entry.candidate.prefix?.join(' ') || entry.candidate.key;
      return entry.override
        ? `  ${label} — ${entry.candidate.risk}, but policy ${entry.override} overrides this grant`
        : `  ${label} — ${entry.candidate.risk}`;
    });
    const more = notable.length - named.length;
    const answer = await vscode.window.showWarningMessage(
      `Grant ${picks.length} command ${picks.length === 1 ? 'family' : 'families'}?`,
      {
        modal: true,
        detail: [
          `${notable.length} of them ${notable.length === 1 ? 'is' : 'are'} not plain read-only:`,
          '',
          ...named,
          ...(more > 0 ? [`  …and ${more} more`] : []),
          '',
          'permissions.deny and managed policy still win.',
        ].join('\n'),
      },
      'Grant'
    );
    if (!isCurrentActivation(generation)) return;
    if (answer !== 'Grant') { notifyScanApplication(); return; }
  }
  try {
    const expectedFingerprints = Object.fromEntries(
      picks.map((pick) => [pick.candidate.key, pick.candidate.fingerprint]),
    );
    const result = await runAutoLearnWorker('apply', {
      keys: picks.map((pick) => pick.candidate.key),
      includeReviewed: true,
      expectedFingerprints,
    });
    if (!isCurrentActivation(generation)) return;
    const summary = applicationSummary(scanResult, result);
    vscode.window.showInformationMessage(summary.appliedCount || summary.changedTargets.length
      ? autoLearnApplicationMessage(summary, 'applied after review')
      : 'Auto Learn: the selected candidates were already covered or structurally ineligible.');
  } catch (error) {
    if (!isCurrentActivation(generation)) return;
    autoLearnLastError = error.message;
    notifyScanApplication();
    vscode.window.showErrorMessage(`Auto Learn reviewed selection was not applied: ${error.message}`);
  }
  dashboard?.refresh();
}

async function undoAutoLearn() {
  const generation = activationGeneration;
  try {
    const result = await runAutoLearnWorker('undo');
    if (!isCurrentActivation(generation)) return;
    if (result?.changed === false || result?.undone === false) {
      vscode.window.showInformationMessage(result?.reason || 'Auto Learn: nothing to undo.');
    } else {
      const targets = uniqueTargets(result?.restoredTargets);
      vscode.window.showInformationMessage(
        `Auto Learn restored ${policyTargetLabel(targets)} from before its last application.` +
        codexRestartSuffix(targets) + backupPruneSuffix(result)
      );
    }
  } catch (error) {
    if (!isCurrentActivation(generation)) return;
    autoLearnLastError = error.message;
    vscode.window.showErrorMessage(`Auto Learn undo stopped: ${error.message}`);
  }
  dashboard?.refresh();
}

// The tier the toggle writes (2026-10-15). A workspace may only LOWER the mode (TIGHTEN_ONLY), so a
// step above the user's own setting is written to user settings: raising is always the user's
// setting, never a repository's. Any other step writes where the mode already lives, the folder
// or workspace tier when one holds a value and user settings otherwise, so a stricter
// per-project choice still sticks.
async function cycleAutoLearnMode() {
  const cfg = autoLearnConfig();
  const next = AUTO_LEARN_MODES[(AUTO_LEARN_MODES.indexOf(cfg.mode) + 1) % AUTO_LEARN_MODES.length];
  const config = vscode.workspace.getConfiguration('permissionWildcarding');
  const spec = TIGHTEN_ONLY['autoLearn.mode'];
  const raising = spec.strictness(next) < spec.strictness(tightenOnlySetting(config, 'autoLearn.mode').user);
  const inspected = (typeof config.inspect === 'function' && config.inspect('autoLearn.mode')) || {};
  const { Global, Workspace, WorkspaceFolder } = vscode.ConfigurationTarget;
  let target = Global;
  if (!raising && inspected.workspaceFolderValue !== undefined) target = WorkspaceFolder;
  else if (!raising && inspected.workspaceValue !== undefined) target = Workspace;
  const where = target === Global ? 'your user settings'
    : target === Workspace ? "this workspace's settings" : "this folder's settings";
  if (next === 'auto-safe') {
    const answer = await vscode.window.showWarningMessage(
      `Turn on Auto Learn auto-safe mode in ${where}${target === Global ? ', for every workspace that does not lower it' : ''}? Only deterministic read-only families with ${cfg.threshold}+ successful runs are eligible; every other risk class stays review-only.`,
      { modal: true }, 'Enable auto-safe'
    );
    if (answer !== 'Enable auto-safe') return;
  }
  await config.update('autoLearn.mode', next, target);
  // A raise has to show in THIS window too. A folder or workspace value below `next` (it can
  // only equal the old user setting, or the raise would not be one) still caps the mode here,
  // so the toggle would report a mode it did not get. That value is removed.
  const removed = [];
  if (raising) {
    for (const [tier, raw, label] of [[WorkspaceFolder, inspected.workspaceFolderValue, 'folder'],
      [Workspace, inspected.workspaceValue, 'workspace']]) {
      const value = spec.normalize(raw);
      if (value === undefined || spec.strictness(value) <= spec.strictness(next)) continue;
      await config.update('autoLearn.mode', undefined, tier);
      removed.push(label);
    }
  }
  invalidateAutoLearnManager();
  vscode.window.showInformationMessage(`Auto Learn mode: ${next}, saved in ${where}.`
    + (raising ? ' A workspace may only lower the mode, so raising it is a user setting.' : '')
    + (removed.length ? ` The ${removed.join(' and ')} setting that capped it here was removed.` : ''));
  scheduleAutoLearn(50);
  dashboard?.refresh();
}

// What a message says to turn Auto Learn on. It quotes the manifest's title, and
// test/auto-learn-toggle.test.js fails if the two drift apart.
const AUTO_LEARN_TURN_ON = 'Turn it on with "AI Acolyte: Toggle Auto Learn" or the Auto Learn card';

// The file a workspace or folder setting lives in, named in full by a modal that edits it. A
// single-folder window keeps both tiers in the folder's .vscode/settings.json, which a repository
// may commit; a multi-root window keeps its workspace tier in the .code-workspace file.
function workspaceSettingsFile(tier) {
  const workspaceFile = vscode.workspace.workspaceFile;
  if (tier === 'workspace' && workspaceFile) {
    return workspaceFile.scheme && workspaceFile.scheme !== 'file'
      ? "this untitled workspace's settings" : workspaceFile.fsPath;
  }
  const folders = vscode.workspace.workspaceFolders || [];
  return folders.length === 1 ? path.join(folders[0].uri.fsPath, '.vscode', 'settings.json')
    : "the folder's .vscode/settings.json";
}

// The Auto Learn switch (2026-10-19): the Toggle Auto Learn command and the card's Turn on /
// Turn off button. Until then autoLearn.enabled could only be changed in Settings, and the card
// said "disabled" with nothing to click. It flips the EFFECTIVE value, which is tighten-only
// (TIGHTEN_ONLY): a workspace or folder may turn Auto Learn off, never on.
// - Off writes false to user settings, so it holds in every window.
// - On writes true to user settings. A workspace or folder `false` would still keep it off in this
//   window, so, as in cycleAutoLearnMode's raise, it is removed. Not silently: that file may be a
//   .vscode/settings.json the repository commits, so a modal names it first, and a dismissal
//   writes nothing at all.
// The setting reaches the extension's own scans only. Codex's after-turn Stop hook
// (src/codex-stop-hook.js) and the CLI's --learn read no VS Code setting, and the toast says so.
async function toggleAutoLearn() {
  if (deactivated) return;
  const config = vscode.workspace.getConfiguration('permissionWildcarding');
  const spec = TIGHTEN_ONLY['autoLearn.enabled'];
  const next = !tightenOnlySetting(config, 'autoLearn.enabled').value;
  const inspected = (typeof config.inspect === 'function' && config.inspect('autoLearn.enabled')) || {};
  const { Global, Workspace, WorkspaceFolder } = vscode.ConfigurationTarget;
  // Turning on: every folder or workspace `false` that would still hold it off here.
  const caps = !next ? [] : [[WorkspaceFolder, inspected.workspaceFolderValue, 'folder'],
    [Workspace, inspected.workspaceValue, 'workspace']]
    .filter(([, raw]) => spec.normalize(raw) === false)
    .map(([target, , tier]) => ({ target, file: workspaceSettingsFile(tier) }));
  const files = [...new Set(caps.map((cap) => cap.file))].join(' and ');
  if (caps.length) {
    const answer = await vscode.window.showWarningMessage('Turn on Auto Learn in this window?', {
      modal: true,
      detail: `${files} turns Auto Learn off here, and a workspace setting may only turn it off. `
        + 'Turning it on saves true in your user settings and removes permissionWildcarding.autoLearn.enabled '
        + `from ${files}. If the repository commits that file, the removal is a change to it.`,
    }, 'Remove and turn on');
    if (answer !== 'Remove and turn on' || deactivated) return;
  }
  try {
    // User settings first, so a failed write has changed nothing.
    await config.update('autoLearn.enabled', next, Global);
    for (const cap of caps) await config.update('autoLearn.enabled', undefined, cap.target);
  } catch (error) {
    vscode.window.showErrorMessage(`AI Acolyte: Auto Learn was not switched: ${error.message}`);
    return;
  }
  if (deactivated) return;
  // In VS Code the configuration listener does this as well. Done here too, as cycleAutoLearnMode
  // does, so the switch does not wait on an event: off disarms the periodic scan, on re-arms it
  // and scans soon.
  resetAutoLearnTimer();
  if (next) scheduleAutoLearn(50);
  const separate = " Codex's after-turn Stop hook and the CLI's --learn are separate: neither reads this setting.";
  vscode.window.showInformationMessage(next
    ? "Auto Learn is on, saved in your user settings. The extension's background scans of Claude Code and Codex history start again."
      + (caps.length ? ` The setting in ${files} that turned it off here was removed.` : '') + separate
    : "Auto Learn is off, saved in your user settings. The extension's background scans stop; Scan now still scans when you ask."
      + separate + ' To remove the hook, run "AI Acolyte: Configure Codex after-turn learning".');
  dashboard?.refresh();
}

function execFileCaptured(executable, args) {
  // The arguments carry text the user pasted. An npm codex.cmd runs as the node script it
  // names, so that text never meets cmd.exe (2026-10-14, the BatBadBut class); any other batch
  // file refuses an argument cmd.exe would expand (src/exec-resolve.js, BATCH_UNSAFE_ARGUMENT).
  // Never run bare: a name nothing matches rejects as spawn's own ENOENT, not as the copy libuv
  // finds in the host's cwd first.
  return new Promise((resolve, reject) => {
    const launch = npmShimLaunch(executable, args) || resolvedLaunch(executable, args);
    endTreeAfter(trackChild(execFile(launch.file, launch.args, {
      windowsHide: true, maxBuffer: 1024 * 1024, ...launch.options,
    }, (error, stdout, stderr) => {
      if (error) {
        error.detail = String(stderr || stdout || error.message).trim();
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    })), 30000);
  });
}

// The one spelling of "which rule set this window describes", for the dashboard
// count, its trust refresh and "Why did this prompt?". One function, because the
// trust cache is keyed on these fields: a push and a refresh that spelled them
// differently would settle one entry and keep reading the other.
function codexRuleSetOptions(cfg) {
  return { home: os.homedir(), codexHome: CODEX_HOME_DIR, target: cfg.codexRulesPath || null,
    workspaceRoot: cfg.workspaceRoot, codexExecutable: cfg.codexExecutable };
}

// One definition of "the set Codex evaluates", shared with the pre-write validator
// (src/codex-policy.js), so "Why did this prompt?" cannot name a cause the write never
// checked. The workspace root adds the trusted project folders, which that check omits.
//
// ASYNC since 2026-10-14. It was a synchronous codexRuleFileSet, which on a trust
// cache miss spawnSync'd `codex app-server` on the extension host with a 40 s
// ceiling (src/codex-policy.js, "THE ASK NEVER RUNS ON THE EXTENSION HOST THREAD").
// The trust verdict is now settled off-thread and awaited, and the set is read
// from the cache. If the refresh could not settle it (torn down mid-ask), the set
// says the project folders are still being checked rather than guessing them.
async function codexRuleFileSetFor(cfg) {
  const options = codexRuleSetOptions(cfg);
  await refreshProjectTrust({ ...options, track: trackChild, offThread: true });
  return codexRuleFileSet({ ...options, projectTrust: 'cached' });
}

// The dashboard's half: one refresh at a time, and a push when it lands, so a
// cold panel shows the project rules a second later without waiting for some
// unrelated event. Bounded by construction: a refresh that lands makes the next
// read fresh, so the push it causes finds nothing pending and starts nothing.
// The generation check keeps a predecessor's late answer from pushing to, or
// clearing the latch of, a same-realm successor.
let projectTrustRefreshing = false;
// A late continuation's push, for this activation only.
const settledFor = (generation) => () => {
  if (!deactivated && generation === activationGeneration) dashboard?.refresh();
};
function refreshProjectTrustForDashboard(cfg) {
  if (projectTrustRefreshing || deactivated) return;
  projectTrustRefreshing = true;
  const generation = activationGeneration;
  refreshProjectTrust({ ...codexRuleSetOptions(cfg), track: trackChild, offThread: true }).then((landed) => {
    if (generation !== activationGeneration) return;
    projectTrustRefreshing = false;
    if (landed) dashboard?.refresh();
  });
}

// RULE USE (src/rule-usage.js), for the Saved permissions card: how often each allow rule
// covered a call, over all Claude history, against the rules as they are now. One pass on its own
// thread (~10 s on 1.9 GB, measured 2026-10-16), at most one at a time, and only when it is due:
// no result yet, a result over a day old, or one counted against a list that has changed since,
// and never more often than every ten minutes (which also spaces out retries after a failure).
// The push draws from the saved result; the pass's landing pushes again.
//
// A TIMER STARTS IT, NOT THE PUSH. The first look is two minutes after activation and then every
// fifteen; each look counts only if a count is due. The push only READS the saved result. A push
// that started passes put a thread behind every dashboard test and a late second push under
// whatever that test asserted next. The palette command and the card's click count at once.
const RULE_USAGE_FILE = ruleUsagePath(os.homedir());
const RULE_USAGE_INCOMPLETE_FILE = ruleUsageIncompletePath(os.homedir());
const RULE_USAGE_MAX_AGE_MS = 24 * 3600 * 1000;
const RULE_USAGE_MIN_GAP_MS = 10 * 60 * 1000;
const RULE_USAGE_FIRST_MS = 2 * 60 * 1000;
const RULE_USAGE_EVERY_MS = 15 * 60 * 1000;
let ruleUsageTimer = null;       // the next look, so deactivate can cancel it
let ruleUsageThread = null;      // { promise, terminate } of the pass in flight, so deactivate can end it
let ruleUsageStartedAt = 0;
let ruleUsageError = null;
let ruleUsageMemo = null;        // { mtimeMs, size, saved }: the file is re-parsed only when it changes
let ruleUsageIncompleteMemo = null;
let ruleUsageFingerprintMemo = null;

function readRuleUsage() {
  let stat;
  try { stat = fs.statSync(RULE_USAGE_FILE); } catch { return null; }
  if (ruleUsageMemo && ruleUsageMemo.mtimeMs === stat.mtimeMs && ruleUsageMemo.size === stat.size) return ruleUsageMemo.saved;
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(RULE_USAGE_FILE, 'utf8')); } catch { saved = null; }
  ruleUsageMemo = { mtimeMs: stat.mtimeMs, size: stat.size, saved };
  return saved;
}

function readRuleUsageIncomplete() {
  let stat;
  try { stat = fs.statSync(RULE_USAGE_INCOMPLETE_FILE); }
  catch { ruleUsageIncompleteMemo = null; return null; }
  if (ruleUsageIncompleteMemo && ruleUsageIncompleteMemo.mtimeMs === stat.mtimeMs &&
      ruleUsageIncompleteMemo.size === stat.size) return ruleUsageIncompleteMemo.saved;
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(RULE_USAGE_INCOMPLETE_FILE, 'utf8')); } catch { saved = null; }
  ruleUsageIncompleteMemo = { mtimeMs: stat.mtimeMs, size: stat.size, saved };
  return saved;
}

function invalidateRuleUsageFingerprint() {
  ruleUsageFingerprintMemo = null;
}

function readRuleUsageFingerprint({ fresh = false } = {}) {
  if (fresh) invalidateRuleUsageFingerprint();
  if (!ruleUsageFingerprintMemo) {
    ruleUsageFingerprintMemo = currentRuleUsageFingerprint({ home: os.homedir(), settingsPath: SETTINGS });
  }
  return ruleUsageFingerprintMemo;
}

function ruleUsageState(allow, options = {}) {
  const fresh = options.fresh === true;
  if (fresh) {
    ruleUsageMemo = null;
    ruleUsageIncompleteMemo = null;
  }
  const saved = readRuleUsage();
  let policyFingerprint = null;
  try {
    policyFingerprint = Object.prototype.hasOwnProperty.call(options, 'settings')
      ? currentRuleUsageFingerprint({ home: os.homedir(), settingsPath: SETTINGS, settings: options.settings })
      : readRuleUsageFingerprint({ fresh });
  } catch { /* incomplete live policy */ }
  const summary = summarizeRuleUsage(allow, saved, { policyFingerprint });
  const current = typeof policyFingerprint === 'string' && freshRuleUsage(saved, policyFingerprint, {
    maxAgeMs: RULE_USAGE_MAX_AGE_MS,
  });
  const incomplete = typeof policyFingerprint === 'string' &&
    matchingRuleUsageIncomplete(readRuleUsageIncomplete(), policyFingerprint);
  return {
    saved,
    summary,
    current,
    incomplete,
    actionable: current && !incomplete && !ruleUsageError,
  };
}

function ruleUsageNoUseEligible(permission, settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false;
  const permissions = settings.permissions;
  if (permissions !== undefined && (!permissions || typeof permissions !== 'object' || Array.isArray(permissions))) return false;
  if (!['allow', 'ask', 'deny'].every((key) => permissions?.[key] === undefined ||
      (Array.isArray(permissions[key]) && permissions[key].every((entry) => typeof entry === 'string')))) return false;
  const allow = Array.isArray(permissions?.allow) ? permissions.allow : [];
  const usage = ruleUsageState(allow, { fresh: true, settings });
  return usage.actionable && usage.summary.noUseRules.includes(permission);
}

function ruleUsageDue(saved, now) {
  const fingerprint = readRuleUsageFingerprint({ fresh: true });
  const incomplete = readRuleUsageIncomplete();
  if (matchingRuleUsageIncomplete(incomplete, fingerprint)) {
    return !activeRuleUsageIncomplete(incomplete, fingerprint, { now });
  }
  return !freshRuleUsage(saved, fingerprint, {
    now, maxAgeMs: RULE_USAGE_MAX_AGE_MS,
  });
}

function ruleUsagePolicyChanged({ refresh = true } = {}) {
  invalidateRuleUsageFingerprint();
  if (refresh && !deactivated) dashboard?.refresh();
}

function completeRuleUsageLanded() {
  try {
    const live = readSettingsState();
    const allow = live.state === SETTINGS_PRESENT ? live.settings?.permissions?.allow : null;
    if (!Array.isArray(allow) || !allow.every((entry) => typeof entry === 'string')) return false;
    const usage = ruleUsageState(allow, { fresh: true });
    return usage.current && !usage.incomplete;
  } catch { return false; }
}

// Publication can come from another VS Code window. Observe the shared result instead of
// starting a second pass: the dedicated lease already chose one winner, and a file event that
// launched another count would turn every publication into a rescan loop.
function ruleUsageResultChanged() {
  if (deactivated) return;
  ruleUsageMemo = null;
  ruleUsageIncompleteMemo = null;
  invalidateRuleUsageFingerprint();
  if (completeRuleUsageLanded()) ruleUsageError = null;
  dashboard?.refresh();
}

// The timer's look: the live list, read whole, or no look at all. Counting against a list that
// could not be read would report every rule as uncounted.
function scheduleRuleUsage(delay = RULE_USAGE_FIRST_MS) {
  clearTimeout(ruleUsageTimer);
  const generation = activationGeneration;
  ruleUsageTimer = setTimeout(() => {
    ruleUsageTimer = null;
    if (deactivated || generation !== activationGeneration) return;
    try {
      const live = readSettingsState();
      const allow = live.state === SETTINGS_PRESENT ? live.settings?.permissions?.allow : null;
      if (Array.isArray(allow) && allow.every((entry) => typeof entry === 'string')) countRuleUsage();
    } catch (error) {
      console.error('ai-acolyte: the rule-use look failed —', error);
    }
    scheduleRuleUsage(RULE_USAGE_EVERY_MS);
  }, delay);
  if (typeof ruleUsageTimer?.unref === 'function') ruleUsageTimer.unref();
}

// Starts a pass when one is due (or `force`), and reports whether it did.
function countRuleUsage({ force = false, report = false } = {}) {
  if (ruleUsageThread || deactivated) return { started: false, reason: 'local-busy' };
  const now = Date.now();
  if (!force && now - ruleUsageStartedAt < RULE_USAGE_MIN_GAP_MS) return { started: false, reason: 'gap' };
  if (!force) {
    try {
      if (!ruleUsageDue(readRuleUsage(), now)) return { started: false, reason: 'fresh' };
    } catch (error) {
      ruleUsageError = String(error?.message || error).slice(0, 200);
      return { started: false, reason: 'error', error };
    }
  }
  const generation = activationGeneration;
  const thread = countRuleUsageOffThread({
    home: os.homedir(), settingsPath: SETTINGS, projectsDir: PROJECTS_DIR,
    resultPath: RULE_USAGE_FILE, force, maxAgeMs: RULE_USAGE_MAX_AGE_MS,
  });
  if (!thread.started) return thread;
  ruleUsageStartedAt = now;
  ruleUsageThread = thread;
  thread.promise.then(() => {
    if (deactivated || generation !== activationGeneration) return;
    ruleUsageMemo = null;
    ruleUsageIncompleteMemo = null;
    if (thread.outcome === 'published' || thread.outcome === 'superseded') {
      ruleUsageError = null;
      if (report) vscode.window.showInformationMessage(thread.outcome === 'published'
        ? 'AI Acolyte: saved Claude rule use count updated.'
        : 'AI Acolyte: a newer saved Claude rule use count is already available.');
    } else if (thread.outcome === 'lease-lost') {
      if (completeRuleUsageLanded()) {
        ruleUsageError = null;
        if (report) vscode.window.showInformationMessage(
          'AI Acolyte: another window finished the saved Claude rule use count.');
      } else {
        ruleUsageError = 'another window took over this recount; waiting for its result';
        if (report) vscode.window.showInformationMessage(
          'AI Acolyte: another window took over the saved Claude rule use recount. This card updates when it finishes.');
      }
    } else if (thread.outcome === 'stale') {
      if (completeRuleUsageLanded()) {
        ruleUsageError = null;
        if (report) vscode.window.showInformationMessage(
          'AI Acolyte: permissions changed during the recount; the current saved rule use count is already available.');
      } else {
        ruleUsageError = 'Claude permission policy changed while the recount was running; the result was discarded.';
        if (report) vscode.window.showWarningMessage(`AI Acolyte: ${ruleUsageError} Count now again.`);
      }
    }
  }).catch((error) => {
    if (generation !== activationGeneration) return;
    ruleUsageError = String(error?.message || error).slice(0, 200);
    if (report && !deactivated) vscode.window.showErrorMessage(`AI Acolyte: saved Claude rule use recount failed: ${ruleUsageError}`);
  }).finally(() => {
    if (ruleUsageThread === thread) ruleUsageThread = null;
    if (!deactivated && generation === activationGeneration) dashboard?.refresh();
  });
  return thread;
}

// AGENT SESSIONS (src/agent-sessions.js), for the Agent sessions card: the Claude and Codex
// sessions that wrote a transcript in the last fifteen minutes. A look is async file stats plus a
// short read of each active transcript (88 ms on the development box, 2026-10-16). One look at a
// time; a push starts one when the last is over 30 s old, and a minute's tick does while the view
// is open. A look pushes again when the list changed, and on a tick whenever any session is listed,
// so the "last active" ages are redrawn about once a minute and an empty card is never redrawn.
// The ages are drawn by the extension's push, not by a timer in the webview: the tests run that
// script in-process, where an interval would keep the test runner alive for good.
const AGENT_SESSIONS_STALE_MS = 30 * 1000;
const AGENT_SESSIONS_TICK_MS = 60 * 1000;
let agentSessions = { at: 0, signature: sessionsSignature([]), sessions: [], error: null };
let agentSessionsLooking = false;
let agentSessionsTimer = null;
const agentSessionsCache = new Map();

function agentSessionsCardData() {
  return {
    sessions: agentSessions.sessions,
    lookedAt: agentSessions.at || null,
    error: agentSessions.error,
  };
}

function lookForAgentSessions({ tick = false } = {}) {
  if (agentSessionsLooking || deactivated) return;
  agentSessionsLooking = true;
  const generation = activationGeneration;
  discoverSessions({ claudeRoot: PROJECTS_DIR, codexRoot: CODEX_SESSIONS_DIR, cache: agentSessionsCache })
    .then((sessions) => {
      if (deactivated || generation !== activationGeneration) return;
      const signature = sessionsSignature(sessions);
      // Error state is part of what the card shows even though it is not part of
      // the session signature. A successful empty look must therefore publish
      // when it clears an earlier error, not wait for an unrelated full render.
      const changed = signature !== agentSessions.signature || agentSessions.error !== null;
      agentSessions = { at: Date.now(), signature, sessions, error: null };
      // Session discovery changes only this card. In particular, the minute tick exists
      // to redraw "N min ago" while a session is active; rebuilding every other card for
      // that clock tick re-read the whole Claude memory corpus for no new information.
      if (changed || (tick && sessions.length)) dashboard?.refreshSessions();
    })
    .catch((error) => {
      if (deactivated || generation !== activationGeneration) return;
      agentSessions = { ...agentSessions, at: Date.now(), error: String(error?.message || error).slice(0, 200) };
      dashboard?.refreshSessions();
    })
    // Unconditionally: a same-realm successor must not inherit a latch its predecessor's look holds
    // (it would never look again), and a second look overlapping a late one only reads.
    .finally(() => { agentSessionsLooking = false; });
}

// `codexRuleFiles(cfg)` used to sit here, returning `.files` off the set above.
// Its one caller was rewritten to take the whole set -- it needs `effective` and
// `blindSpots` as well -- and the helper was left behind with no callers at all.
// Removed rather than kept as a convenience: a narrowing accessor onto a
// diagnostic that is about to answer a question about the WHOLE visible rule set
// is the wrong shape to offer the next caller.

function learnedCandidateExplanation(invocation, learned, target, threshold) {
  const label = invocation.prefix?.join(' ') || candidateKey(invocation);
  if (!learned) return `${label}: no correlated history evidence has been learned yet.`;
  const success = learned.counts?.success ?? learned.successfulRuns ?? 0;
  const failed = learned.counts?.failed ?? learned.failedRuns ?? 0;
  if (target === 'codex' && learned.codexSuppressed) {
    return `${label}: ${success} successful, ${failed} failed; ${codexRemovalExplanation(learned)}`;
  }
  const pending = candidatePendingTargets(learned, {}, [target]);
  const state = learned.autoSafe ? 'auto-safe'
    : learned.disposition === 'review' ? 'review required' : `observing until ${threshold} successes`;
  return `${label}: ${success} successful, ${failed} failed; ${state}` +
    (pending.length ? `; pending for ${pending.join(' + ')}` : '; already applied or ineligible for this target') + '.';
}

function execpolicyOutputSummary(output) {
  const text = String(output || '').trim();
  try {
    const parsed = JSON.parse(text);
    const decision = parsed.decision || 'no decision (prompt/default policy)';
    const matches = Array.isArray(parsed.matchedRules) ? parsed.matchedRules.length : 0;
    return `decision: ${decision}; matched rules: ${matches}\n${JSON.stringify(parsed, null, 2)}`;
  } catch {
    return text || 'No output returned.';
  }
}

function windowsPowerShellExecutable() {
  const root = process.env.SystemRoot || process.env.WINDIR;
  if (!root) return null;
  const executable = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(executable) ? executable : null;
}

// Reachable whatever Review is showing. The detail used to hang off the
// "no candidates" toast, which is the one situation where nobody is being
// prompted: a busy list is exactly when you want to know which prompts cannot be
// fixed, and that was the case with no route to the answer.
function showAutoLearnBlocked() {
  let managed;
  try { managed = managerStatus(getAutoLearnManager()).managed; }
  catch (error) {
    vscode.window.showErrorMessage(`Auto Learn could not read its state: ${error.message}`);
    return;
  }
  const blocked = (managed && managed.inertFamilies) || [];
  if (!managed || (managed.policy === 'absent' && !blocked.length)) {
    vscode.window.showInformationMessage(
      'Auto Learn: no managed policy is present, so nothing is blocked by one.');
    return;
  }
  if (!managed.degraded && !blocked.length && !(managed.deadAllowEntries || []).length) {
    vscode.window.showInformationMessage(
      'Auto Learn: no command family is blocked by your managed policy.');
    return;
  }
  const channel = sharedChannel({ fresh: true });
  if (!channel) return;   // the host went while this command was awaiting
  for (const line of managedBlockedDetail(managed)) channel.appendLine(line);
  channel.show(true);
}

// The one lever left for a managed rule no grant can beat. Deliberately a
// per-item decision rather than a single "apply all" button: this writes a
// standing instruction into the user's own CLAUDE.md, and a bulk write leaves
// every line in that file indistinguishable from every other, which is the
// state a hand-maintained gates block is already in.
async function showDerivedGuidance() {
  let review;
  try { review = getAutoLearnManager().derivedReview(); }
  catch (error) {
    vscode.window.showErrorMessage(`Derived guidance could not be computed: ${error.message}`);
    return;
  }
  const items = derivedGuidanceItems(review);
  if (!items.length) {
    // Not an error, and usually the good outcome. Say which it is.
    vscode.window.showInformationMessage(`Derived guidance: ${derivedGuidanceSummary(review)}`);
    return;
  }
  const pick = await vscode.window.showQuickPick(items, {
    title: `Derived guidance — ${derivedGuidanceSummary(review)}`,
    placeHolder: 'Review advice based on managed policy and observed activity',
    matchOnDetail: true,
  });
  if (!pick || deactivated) return;

  // Quick-pick detail is truncated. Show the complete standing instruction at
  // the decision point so accepting it means reviewing the text being written.
  const action = await vscode.window.showInformationMessage(pick.label, {
    modal: true, detail: `${pick.detail}\n\nCurrently ${pick.state}. Accept installs this instruction; Decline removes it and stops offering it; Reset removes it and makes it undecided.`,
  }, 'Accept', 'Decline', 'Reset');
  if (!['Accept', 'Decline', 'Reset'].includes(action)) return;
  const decision = { value: action.toLowerCase() };
  // THE SHARPEST OF THE SIX, because the usual retainer check does not help here.
  // deactivate() nulls `autoLearnManager`, and getAutoLearnManager() BUILDS A NEW
  // ONE when the slot is empty — so a continuation arriving after teardown does
  // not find a dead manager and give up, it constructs a live one against a dead
  // host and writes the user's CLAUDE.md through it. Two awaited QuickPicks
  // upstream make that a wide window. Same class as the defect recorded on
  // ensureGuidance, where flipping guidance.enabled after teardown rewrote
  // CLAUDE.md from 1802 bytes to 24.
  if (deactivated) return;

  try {
    const result = getAutoLearnManager().decideDerived(pick.id, decision.value);
    const wrote = (result.targets || []).filter((target) => target.changed);
    const failed = (result.targets || []).filter((target) => target.error);
    if (failed.length) {
      vscode.window.showWarningMessage(
        `Derived guidance ${decision.value}: ${failed.map((t) => t.error).join('; ')}`);
      return;
    }
    vscode.window.showInformationMessage(wrote.length
      ? `Derived guidance ${decision.value}: updated ${wrote.map((t) => t.agent).join(', ')}. ` +
        'Loaded from the next session on.'
      : `Derived guidance ${decision.value}: recorded, no instruction file needed changing.`);
  } catch (error) {
    vscode.window.showErrorMessage(`Derived guidance ${decision.value} failed: ${error.message}`);
  }
}

async function explainAutoLearnPrompt() {
  const agentPick = await vscode.window.showQuickPick([
    { label: 'Claude Code', value: 'claude', description: 'Evaluate deny, ask, and allow precedence' },
    { label: 'Codex', value: 'codex', description: 'Run codex execpolicy check against visible rules' },
  ], { title: 'Which agent showed the approval prompt?' });
  if (!agentPick) return;

  const shell = await vscode.window.showQuickPick(['PowerShell', 'Bash'], {
    title: 'Which shell syntax should Auto Learn parse?',
  });
  if (!shell) return;
  const command = await vscode.window.showInputBox({
    title: `Why did ${agentPick.label} prompt?`,
    prompt: 'Paste the shell command. It is analyzed in memory and is not saved.',
    ignoreFocusOut: true,
  });
  if (!command) return;

  const invocations = extractInvocations(shell, command, { source: 'manual' });
  if (!invocations.length) {
    vscode.window.showInformationMessage('Auto Learn could not derive a stable command family from that shell expression.');
    return;
  }

  const cfg = autoLearnConfig();
  let candidates = new Map();
  try {
    candidates = new Map(managerCandidates(getAutoLearnManager())
      .map((candidate) => [candidate.key, candidate]));
  } catch { /* Policy analysis still works if learner state is temporarily unavailable. */ }

  if (agentPick.value === 'claude') {
    const settings = readSettings() || {};
    const details = invocations.map((invocation) => {
      const exact = `${shell}(${invocation.command || command})`;
      const learned = candidates.get(candidateKey(invocation));
      const assessment = claudePermissionDecision(settings, exact);
      let explanation = claudeDecisionExplanation(assessment);
      // Name the managed rule rather than gesturing at "org policy". A managed
      // ask is the single most likely reason a command whose allow entry matches
      // is still prompting, and it is knowable from the cached policy, so
      // pointing at the server-side capability list below was naming the wrong
      // cause: those restrictions have nothing to do with a command prompt.
      let managedNote = null;
      try { managedNote = managedPromptExplanation(getAutoLearnManager().explainManaged(exact)); }
      catch { /* Policy analysis is best-effort; the precedence answer still stands. */ }
      if (managedNote) explanation += `\n${managedNote}`;
      else if (assessment.decision === 'allow') {
        explanation += ' If Claude still prompted, org policy is the remaining explanation — see below.';
      }
      return `${exact}\n${explanation}\nLearner: ${learnedCandidateExplanation(
        invocation, learned, 'claude', cfg.threshold,
      )}`;
    });
    // Name the org policy explicitly. Saying "check managed policy" is useless
    // advice on a console-managed org, where there is no managed-settings.json to
    // check: restrictions are configured server-side and only their cached
    // effects are visible locally. An unqualified "ALLOW" here is exactly the
    // wrong answer to give someone whose org is prompting them.
    const restrictions = policyRestrictions(readPolicyLimits());
    const orgNote = restrictions.length
      ? `\n\nYour organization applies server-side restrictions (${policyLimitsPath()}):\n` +
        restrictions.map((name) => `  ${name}: not allowed`).join('\n') +
        '\nThese are configured in the org console, not in any local settings file, so the ' +
        'verdict above reflects your user settings only.'
      : '\n\nNo server-delivered org restrictions were found locally, but a console-managed org ' +
        'can still apply policy that leaves no local trace.';
    vscode.window.showInformationMessage('Claude permission analysis', {
      modal: true,
      detail: `Precedence: managed/org policy > deny > ask > allow > session default.\n\n${details.join('\n\n')}${orgNote}`,
    });
    return;
  }

  // The enterprise bundle outranks every user rule, so check it first. Reporting
  // "no local rule allows this" for a command the org forces a prompt on names
  // the wrong cause, and the fix it implies (write a rule) cannot work.
  const bundle = readEnterpriseBundle();
  const assessments = invocations
    .map((invocation) => ({ invocation, assessment: enterprisePolicyAssessment(bundle, invocation.argv) }));
  const enterprise = assessments.filter((entry) => entry.assessment.match);
  // A block the parser could not read is named on every managed verdict, match
  // or no match. "No managed rule governs this" is a claim about the whole
  // policy, and a parser that skipped a rule is not entitled to make it.
  const managedDegraded = assessments
    .flatMap((entry) => entry.assessment.health.unsupported)
    .map((entry) => `  requirements.toml line ${entry.line}: ${entry.reason}`);
  const degradedNote = managedDegraded.length
    ? '\n\nDEGRADED: this tool could not parse every managed prefix rule, so the verdict above ' +
      'is incomplete and a rule it skipped may be the real cause:\n' +
      [...new Set(managedDegraded)].join('\n')
    : '';
  if (enterprise.length) {
    const allowed = allowedApprovalPolicies(bundle);
    vscode.window.showInformationMessage('Codex enterprise policy', {
      modal: true,
      detail: [
        'Your organization\'s Codex policy governs this command directly, and it outranks any ' +
        'rule Auto Learn can write:',
        '',
        // The MOST RESTRICTIVE match, which is the one Codex applies. Reporting
        // the first rule in file order answered `gh repo delete` with the broad
        // `gh` prompt rule while the narrow forbidden rule below it was the real
        // decision.
        ...enterprise.map((entry) =>
          `  ${entry.assessment.match.root} — decision "${entry.assessment.match.decision}"\n` +
          `    ${entry.assessment.match.justification}` +
          (entry.assessment.matches.length > 1
            ? `\n    (${entry.assessment.matches.length} managed rules match; the most restrictive is shown)`
            : '')),
        '',
        allowed
          ? `Approval policy is also capped: the org allows only [${allowed.join(', ')}].`
          : 'No approval-policy cap was found.',
        '',
        'A user rule cannot override this. The prompt is the policy working as configured.',
        ...(assessments[0]?.assessment.blindSpots || []),
      ].join('\n') + degradedNote,
    });
    return;
  }

  const ruleSet = await codexRuleFileSetFor(cfg);
  // The await can outlive the host: deactivate kills the trust worker, and a
  // modal raised after that lands on the successor's window or on nothing.
  if (deactivated) return;
  const rules = ruleSet.files;
  const unreadable = ruleSet.failures.length
    ? `\n\nDEGRADED: ${ruleSet.failures.map((f) => `${f.path} (${f.code})`).join(', ')} could not be ` +
      'listed, so a rule file may have been missed.'
    : '';
  if (!rules.length) {
    vscode.window.showInformationMessage('Codex execpolicy analysis', {
      modal: true,
      detail: 'No enterprise rule governs this command, and no user-scope or trusted-project ' +
        '.rules files are currently visible, so Codex has no local prefix rule to allow it. ' +
        ruleSet.blindSpots.join(' ') + unreadable + degradedNote,
    });
    return;
  }

  const variants = [];
  for (let index = 0; index < invocations.length; index += 1) {
    variants.push(...codexCheckVariants(
      shell,
      index === 0 ? command : invocations[index].command,
      invocations[index],
      index === 0 ? windowsPowerShellExecutable() : null,
    ));
  }
  const uniqueVariants = [...new Map(variants.map((item) => [JSON.stringify(item.argv), item])).values()];
  try {
    const checks = [];
    for (const variant of uniqueVariants) {
      const result = await execFileCaptured(
        cfg.codexExecutable, codexExecpolicyArgs(rules, variant.argv),
      );
      checks.push(`${variant.label}: ${JSON.stringify(variant.argv)}\n${execpolicyOutputSummary(result.stdout)}`);
    }
    const learned = invocations.map((invocation) => learnedCandidateExplanation(
      invocation, candidates.get(candidateKey(invocation)), 'codex', cfg.threshold,
    ));
    vscode.window.showInformationMessage('Codex execpolicy analysis', {
      modal: true,
      // Every rule file, passed to one `codex execpolicy check` as repeated
      // `--rules`. Checking them one at a time, or checking only ours, answers a
      // question Codex never asks: it evaluates the whole visible set and
      // resolves a conflict toward the MORE RESTRICTIVE decision, so an `allow`
      // proved in isolation can be a `forbidden` in situ.
      detail: `Rules checked together (${rules.length}):\n${rules.map((file) => `- ${file.replace(os.homedir(), '~')}`).join('\n')}` +
        `\n\n${checks.join('\n\n')}\n\nLearner:\n${learned.join('\n')}` +
        `\n\n${ruleSet.blindSpots.join(' ')}` + unreadable + degradedNote,
    });
  } catch (error) {
    // The rejection may be our own teardown: deactivate kills the child, which
    // surfaces here as a failed check the user never caused.
    if (deactivated) return;
    vscode.window.showErrorMessage(
      `Codex execpolicy check failed without changing rules: ${error.detail || error.message}` +
      (error.code === BATCH_ARGUMENT_REFUSED_CODE
        ? ' A codex.exe, or the codex.cmd npm installs, receives any argument: point ' +
          'permissionWildcarding.autoLearn.codexExecutable at one.'
        : '')
    );
  }
}

// A bare call is a watcher-driven reactive scan: coalesce a burst of transcript
// writes and scan once activity settles, using the configurable debounce (the
// thing that felt too frequent at its old 1.2s). Explicit-delay callers are
// deliberate quick refreshes after a specific action and pass their own value.
// Guarded like schedule/scheduleLocalDrain/schedulePolicyCheck. These two were
// missed by that pass, and the Auto Learn transcript watcher is the highest-
// frequency trigger in the extension — Claude Code appends to those files
// constantly, including during a reload. Measured after deactivate() resolved:
// one watcher event took active Timeouts 0 -> 1, and one
// onDidChangeConfiguration for permissionWildcarding.autoLearn took it to 2, one
// of which is a fresh 5-minute setInterval that nothing will ever clear. Each
// tick then bumps autoLearnFailureCount and autoLearnNextRetryAt, driving the
// backoff to its 60-minute ceiling — so a same-realm re-activate inherits a
// silently dead Auto Learn.
function scheduleAutoLearn(delay) {
  if (deactivated || autoLearnDebounceMs == null) return;
  clearTimeout(autoLearnBounce);
  autoLearnBounce = setTimeout(() => runAutoLearnScan(false), delay ?? autoLearnDebounceMs);
}

function resetAutoLearnTimer() {
  // Before the clear as well as the arm: a torn-down host must not leave a
  // periodic scan behind, and must not clear a SUCCESSOR's either.
  if (deactivated) return;
  clearInterval(autoLearnTimer);
  const cfg = autoLearnConfig();
  autoLearnDebounceMs = cfg.enabled ? cfg.debounceSeconds * 1000 : null;
  if (!cfg.enabled) {
    clearTimeout(autoLearnBounce);
    autoLearnBounce = null;
    autoLearnTimer = null;
    return;
  }
  autoLearnTimer = setInterval(() => runAutoLearnScan(false), cfg.intervalMinutes * 60 * 1000);
}

function registerAutoLearnWatchers(context) {
  for (const [base, pattern] of [
    [path.join(os.homedir(), '.claude'), 'projects/**/*.jsonl'],
    [CODEX_HOME_DIR, 'sessions/**/*.jsonl'],
    // Flat, no date folders: archiving moves a rollout here (2026-10-13), and
    // the scan reads it, so a move is a change worth a scan.
    [CODEX_HOME_DIR, 'archived_sessions/*.jsonl'],
    // Codex compresses idle rollouts in place to .jsonl.zst (2026-10-16), and
    // archives compressed ones too: either move only touches the .zst.
    [CODEX_HOME_DIR, 'sessions/**/*.jsonl.zst'],
    [CODEX_HOME_DIR, 'archived_sessions/*.jsonl.zst'],
  ]) {
    try {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(base), pattern)
      );
      watcher.onDidChange(() => scheduleAutoLearn());
      watcher.onDidCreate(() => scheduleAutoLearn());
      watcher.onDidDelete(() => scheduleAutoLearn());
      context.subscriptions.push(watcher);
    } catch (error) {
      console.error('ai-acolyte: Auto Learn watcher failed —', error);
    }
  }
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration('permissionWildcarding.autoLearn')) return;
    invalidateAutoLearnManager();
    resetAutoLearnTimer();
    scheduleAutoLearn(100);
    dashboard?.refresh();
  }));
  resetAutoLearnTimer();
}

// Watch each workspace folder's .claude/settings.local.json — the file Claude
// Code actually writes an "always approve" into. This is the loop that was
// missing: the approval lands locally, its portable form is promoted to user
// scope, and no other project ever prompts for that command again.
function registerLocalWatchers(context) {
  const watchers = [];
  const attach = () => {
    while (watchers.length) { try { watchers.pop().dispose(); } catch { /* already gone */ } }
    for (const folder of vscode.workspace.workspaceFolders || []) {
      try {
        const watcher = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(folder, LOCAL_RELATIVE.split(path.sep).join('/'))
        );
        watcher.onDidChange(() => scheduleLocalDrain());
        watcher.onDidCreate(() => scheduleLocalDrain());
        watchers.push(watcher);
      } catch (error) {
        console.error('ai-acolyte: local-settings watcher failed —', error);
      }
    }
  };
  // ONE subscription that drains the live list, rather than one per watcher.
  // Each watcher used to be pushed into both `watchers` and
  // `context.subscriptions`, and `attach()` drains only the former. Since
  // `attach()` re-runs on every workspace-folder change and
  // `context.subscriptions` is append-only until deactivate, every folder
  // change left another set of already-disposed watchers pinned there for the
  // life of the window. memoryLint.js keeps its watchers in a Map it prunes
  // itself and never hands them to `context.subscriptions`, for this reason.
  context.subscriptions.push({
    dispose: () => {
      while (watchers.length) { try { watchers.pop().dispose(); } catch { /* already gone */ } }
    },
  });
  attach();
  // A folder added mid-session brings its own local approvals with it. Both
  // subscriptions are feature-tested rather than assumed: an unexpected host
  // missing one must cost the drain its liveness, never activation.
  if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
      attach();
      scheduleLocalDrain(1200);
    }));
  }
  if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('permissionWildcarding.localDrain')) scheduleLocalDrain(200);
      if (event.affectsConfiguration('permissionWildcarding.guidance')) ensureGuidance(true);
      // gates and memory.* had no listener at all, so flipping either in the
      // Settings UI did nothing until a window reload — and memoryLint reads
      // memory.enabled once at activation, so its four keys were picked up only
      // by the 5-minute reconcile or a save event.
      if (event.affectsConfiguration('permissionWildcarding.gates')) ensureGates(true);
      // Off removes the block at once; on installs what was compiled and recompiles, because
      // nothing compiles while it is off (threadsCorpusBump), so the last compile may be stale.
      // Off also drops a recompile already armed, which would otherwise compile after the switch.
      if (event.affectsConfiguration('permissionWildcarding.openThreads')) {
        ensureOpenThreads(true);
        if (openThreadsEnabled()) scheduleThreadsCompile();
        else cancelThreadsCompile();
      }
      if (event.affectsConfiguration('permissionWildcarding.memory')) {
        // BOTH, and in this order. Refreshing only the dashboard was worse than
        // refreshing nothing: memoryCardData() re-reads the configuration and
        // the corpus on every call, so the card went live while the linter
        // stayed exactly as activate() left it — no gauge and no diagnostics on
        // a false -> true flip, and a stale gauge on true -> false. The card
        // then asserted a feature was on when it was off.
        invalidateDashboardMemoryReport();
        memoryLint?.reconfigure();
        codexMemoryLint?.reconfigure();
        dashboard?.refresh();
      }
    }));
  }
  // No second drain disposer here. There used to be one, byte-identical to the
  // one registered above and closing over the same `watchers` array, so whichever
  // ran first emptied the list and the other was a no-op over an empty array
  // forever — two entries in context.subscriptions that could only ever do one
  // thing between them. Removing the DUPLICATE is not the same as removing the
  // drain: the one above is registered before attach() and is the one under test.
}

// The panel has room for a phrase and a three-reason hover title. The full
// reasons -- which say which folders were compared and why the verdict is what
// it is -- had nowhere to go, so a user looking at "scan degraded" could not find
// out what to do about it. One line per reason, to the shared channel.
//
// Only when the set CHANGES. A scan runs every few minutes and on every
// transcript write, and a persisting condition would otherwise append the same
// lines for as long as the window is open. The manager writes reasons with
// directory names only, so nothing here is a path it did not already persist.
//
// Never allowed to throw into the scan: the channel API is absent from some test
// hosts, and a logging failure must not turn a scan that returned into one the
// card reports as failed.
//
// THE SET IS OF KINDS, NOT OF LINES (2026-10-14). The signature was the joined
// text, counts included, so "3 files could not be read" and then "4 files could
// not be read" were two sets, and a corpus whose unreadable count moved by one
// file per scan appended a line per scan: the very flood the dedupe is for. Each
// line now carries a kind (its text with every number replaced), and only a
// change in kinds logs again. The counts in the channel are the first sighting's;
// the card shows the current ones.
//
// AND THE HISTORY NOTES ARE LOGGED TOO, as notes. `codexHistoryNotes` (migrations
// recorded, archived threads with no transcript, a degraded or unavailable
// cross-check) were computed by every scan and reached only the CLI's JSON; the
// panel's hover shows reasons alone. They are information, not trouble, so they
// carry their own label and are never what makes the card say "degraded".
let lastScanTroubleLog = '';
function logScanTrouble(result) {
  try {
    if (!result || typeof result !== 'object') return;
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const lines = [];
    const add = (label, text) => lines.push({ label, text, kind: `${label}\0${String(text).replace(/\d+/g, '#')}` });
    const trouble = (text) => add('Auto Learn scan', text);
    if (result.blindScan) trouble('nothing was enumerated, so the cursor map was preserved');
    for (const reason of Array.isArray(result.codexHistoryReasons) ? result.codexHistoryReasons : []) {
      trouble(`Codex history: ${reason}`);
    }
    if (result.codexHistoryInspected === 'partial') trouble('the Codex history-store check ran degraded');
    if (result.errors) trouble(`${plural(result.errors, 'file', 'files')} could not be read`);
    if (result.unreadable) {
      trouble(`${plural(result.unreadable, 'file', 'files')} had an unreadable stretch that was skipped`);
    }
    if (result.retainedObservations) {
      trouble(`${plural(result.retainedObservations, 'observation hash', 'observation hashes')} held over the cap`);
    }
    if (result.unmatchedResults) {
      trouble(`${plural(result.unmatchedResults, 'result', 'results')} could not be matched to a call`);
    }
    for (const note of Array.isArray(result.codexHistoryNotes) ? result.codexHistoryNotes : []) {
      add('Auto Learn scan note', `Codex history: ${note}`);
    }
    const signature = lines.map((line) => line.kind).join('\n');
    if (signature === lastScanTroubleLog) return;
    lastScanTroubleLog = signature;
    if (!lines.length) return;
    const channel = sharedChannel();
    if (!channel) return;
    const stamp = new Date().toISOString();
    for (const line of lines) channel.appendLine(`[${stamp}] ${line.label}: ${line.text}`);
  } catch (error) {
    console.error('ai-acolyte: could not log Auto Learn scan trouble —', error);
  }
}

// Created on first use and disposed with the extension. Lazy rather than built
// in activate, because the mocked-vscode activation test does not stub every
// window API and a channel nobody opened costs nothing.
// Null after teardown, never a fresh channel. deactivate() disposes this one and
// nulls the slot, so a "Show detail" action clicked from a notification that
// outlived the host used to create a SECOND channel that nothing would ever
// dispose — the same empty-slot-means-build-a-new-one shape as
// getAutoLearnManager and getAutoLearnWorkerRunner, and the reason both of those
// carry a `deactivated` check at the caller.
//
// Returning null rather than a no-op stub: all three call sites write several
// lines and then `show()`, and a stub would let them believe they had rendered a
// report nobody can read. Each one checks, which is three lines against one
// silently discarded document.
function sharedChannel({ fresh = false } = {}) {
  if (deactivated) return null;
  if (!outputChannel) outputChannel = vscode.window.createOutputChannel('Acolyte');
  // Every consumer writes a SELF-CONTAINED report and none of them had a way to
  // start a clean one. Collapsing N channels into one fixed the disposal leak
  // and traded it for an unbounded document: these are palette and notification
  // actions with no call limit, so "Show blocked" ten times printed ten reports
  // with no separator, oldest first, and the reader had to scroll to find the
  // one they just asked for. The old test asserted the channel COUNT and
  // nothing about its content, which is why this survived the fix.
  if (fresh) outputChannel.clear();
  return outputChannel;
}

// ── Claude Code's strip model, re-read once per binary (2026-10-15) ─────────────
// CLAUDE_SAFE_ENV_VARS (src/permission-match.js) is the list of `NAME=value` prefixes Claude
// Code strips before it matches an allow rule, read out of 2.1.296's binary because the docs do
// not name them. When Claude Code changes that list the generalizer writes rules that keep
// prompting, and nothing said so. src/claude-strip-model.js reads the list back out of the
// installed binary; this runs it about 30 s after activation, once per binary.
//
// The normal start costs one stat: the key is the binary's path, size and mtime, and an
// unchanged key does nothing. A new key runs the scan on a worker thread (the whole binary is
// read: 492 ms for 257 MB on 2026-10-15), and stores the key with the result, a failed one
// included, so a binary the scan cannot parse is not re-read on every start. A missing binary
// is silent; an unparseable one is one output line; the same list is at most one; a different
// list, or a lookup that now converts case, is one warning per binary. It never edits the list
// or any setting: a list change still needs a release.
const STRIP_MODEL_DELAY_MS = 30000;
const STRIP_MODEL_STATE = 'claudeStripModel.lastCheck';
let stripModelTimer = null;   // the deferred check, so deactivate can cancel it
let stripModelThread = null;  // { promise, terminate } of the scan in flight, so deactivate can end it

function scheduleStripModelCheck(context) {
  clearTimeout(stripModelTimer);
  const generation = activationGeneration;
  stripModelTimer = setTimeout(() => {
    stripModelTimer = null;
    return checkClaudeStripModel(context, generation);
  }, STRIP_MODEL_DELAY_MS);
  if (typeof stripModelTimer?.unref === 'function') stripModelTimer.unref();
}

// Runs from a timer, so it never rejects.
async function checkClaudeStripModel(context, generation) {
  try {
    if (!isCurrentActivation(generation) || !userSetting('claudeStripModelCheck', true)) return;
    const state = context?.globalState;
    if (typeof state?.get !== 'function' || typeof state?.update !== 'function') return;
    const located = findClaudeCodeBinary(os.homedir());
    if (!located) return;
    let stat;
    try { stat = fs.statSync(located.path); } catch { return; }
    const key = `${located.path}|${stat.size}|${stat.mtimeMs}`;
    if (state.get(STRIP_MODEL_STATE)?.key === key) return;
    const thread = checkStripModelOffThread(located.path);
    stripModelThread = thread;
    let result;
    try {
      result = await thread.promise;
    } catch (error) {
      // The thread was lost (deactivate ended it, or it could not start). That says nothing
      // about the binary, so nothing is stored and the next start tries again.
      if (isCurrentActivation(generation)) console.error('ai-acolyte: the Claude Code strip-model check stopped —', error);
      return;
    } finally {
      if (stripModelThread === thread) stripModelThread = null;
    }
    if (!isCurrentActivation(generation)) return;
    const summary = {
      key, version: located.version.join('.'), status: result.status, count: result.count ?? null,
      added: result.added || [], dropped: result.dropped || [], lookupCase: result.lookupCase ?? null,
      checkedAt: new Date().toISOString(),
    };
    await Promise.resolve(state.update(STRIP_MODEL_STATE, summary)).catch(() => {});
    if (!isCurrentActivation(generation)) return;
    reportStripModel(summary, result);
  } catch (error) {
    console.error('ai-acolyte: the Claude Code strip-model check failed —', error);
  }
}

function reportStripModel(summary, result) {
  const channel = sharedChannel();
  const head = `Claude Code ${summary.version}`;
  if (summary.status !== 'same' && summary.status !== 'drift') {
    const why = summary.status === 'unreadable' ? `its binary could not be read (${result.error})`
      : `its safe-variable list could not be located in the binary (${result.candidates} candidate lists; the bundle changed shape)`;
    channel?.appendLine(`${head}: strip model not checked, ${why}. This binary will not be re-scanned.`);
    return;
  }
  const changed = summary.added.length + summary.dropped.length > 0;
  const folded = summary.lookupCase === 'folded';
  if (!changed && !folded) {
    const lookup = summary.lookupCase === 'exact' ? 'case-exact' : 'lookup case not read';
    channel?.appendLine(`${head}: strip model unchanged (${summary.count} names, ${lookup})`);
    return;
  }
  const names = [...summary.added.map((name) => `+${name}`), ...summary.dropped.map((name) => `−${name}`)].join(', ');
  const what = [changed ? `changed its safe-variable list (${names})` : '',
    folded ? 'now converts case before its safe-variable lookup' : ''].filter(Boolean).join(' and ');
  if (channel) {
    channel.appendLine(`${head} (${result.binary}): the strip model differs from the ${STRIP_MODEL_MODELLED} one AI Acolyte's generalizer models.`);
    if (summary.added.length) channel.appendLine(`  Claude Code now strips, AI Acolyte does not: ${summary.added.join(' ')}`);
    if (summary.dropped.length) channel.appendLine(`  AI Acolyte strips, Claude Code no longer does: ${summary.dropped.join(' ')}`);
    if (folded) channel.appendLine('  The membership lookup now converts case; AI Acolyte models it case-exact.');
    channel.appendLine('  Some approvals may keep prompting. Nothing was changed: the list changes only with an AI Acolyte release.');
  }
  const message = `${head} ${what}; AI Acolyte's generalizer models ${STRIP_MODEL_MODELLED}, so some approvals may keep prompting. Update AI Acolyte.`;
  Promise.resolve(vscode.window.showWarningMessage(message, 'Show details')).then((choice) => {
    if (choice === 'Show details') sharedChannel()?.show(true);
  }, () => {});
}

function activate(context) {
  // The module can outlive a deactivate (an extension disable/enable, or an
  // upgrade, re-activates in the same realm), so the teardown flag has to be
  // released here or the second activation is muted for its whole lifetime.
  deactivated = false;
  activationGeneration += 1;
  ruleUsageStartedAt = 0;
  ruleUsageError = null;
  ruleUsageMemo = null;
  ruleUsageIncompleteMemo = null;
  invalidateRuleUsageFingerprint();
  codexMemorySnapshotReader?.dispose();
  const snapshotActivation = activationGeneration;
  const nativeSnapshots = createCodexMemorySnapshotReader({
    read: (request) => runAutoLearnWorker('codexMemory', request),
    getProbes: () => codexConsolidationProbes,
    updateProbes: (probes) => { codexConsolidationProbes = probes; },
    isCurrent: () => !deactivated && activationGeneration === snapshotActivation
      && codexMemorySnapshotReader === nativeSnapshots,
  });
  codexMemorySnapshotReader = nativeSnapshots;
  resetDashboardMemoryReportCache();
  // A re-activate logs to a fresh channel, so current trouble is not "seen" yet.
  lastScanTroubleLog = '';
  threadsBlockedSaid = false;
  // A predecessor's trust refresh was abandoned by its deactivate and will never
  // release this latch (its continuation checks the generation), so release it.
  projectTrustRefreshing = false;
  // The busy latch, released unconditionally here. deactivate() only clears it
  // when it is still the current generation — correctly, because a successor's
  // in-flight scan must not have its latch cleared by a predecessor's
  // continuation. But that leaves the mirror-image hole: if the predecessor's
  // scan never settled, its `finally` never ran, so the latch it set is still
  // true and its continuation is now forbidden from clearing it. Every later
  // scan then short-circuits as "already running" and returns null, for the life
  // of the window, and only a manual click ever surfaces the message.
  //
  // Reachable whenever a worker wedges and a re-activate follows — and an
  // extension upgrade IS a re-activate. Clearing it here is unconditionally safe
  // because activate() runs synchronously up to scheduleAutoLearn's 750 ms
  // timer, so at this instant no successor scan can exist to own the latch.
  autoLearnBusy = false;
  // And the scan that held it: a Review in this activation must not wait on a
  // predecessor's scan that may never settle.
  autoLearnScanInFlight = null;
  // And the runner slot, for the same reason and with a worse symptom. It is
  // nulled at the END of deactivate(), after the awaited drain, deliberately —
  // nothing may shorten that drain. But when the drain never completes, the
  // slot keeps the predecessor's runner, whose `deactivating` flag is sticky and
  // whose public API has no reset. getAutoLearnWorkerRunner() only builds one
  // when the slot is empty, so the successor inherits the dead instance and
  // every Auto Learn operation fails with "Auto Learn is deactivating".
  //
  // Measured: with a wedged worker and a re-activate, the busy-latch fix above
  // is not enough on its own — the successor's scan gets that error instead, so
  // this is a second stranded slot, not the same one.
  //
  // Dropping the reference here does not disturb the pending drain: deactivate()
  // already read the old runner and is awaiting a promise that holds it, so it
  // still terminates its own worker. The successor simply builds its own.
  autoLearnWorkerRunner = null;
  // warnOnce promises "once per activation", and the Set outlives deactivate, so
  // until 2026-10-13 a re-activate stayed silent about a warning already given.
  warnedOnce.clear();
  // The same promise for the line a loosening workspace setting gets (tightenOnlySetting).
  looserSettingsNoted.clear();
  // Watch settings.json for any change (Claude Code approval, manual edit, etc.).
  // RelativePattern (not a plain string) — plain strings only watch files inside
  // opened workspace folders, but ~/.claude/settings.json usually isn't one.
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(path.dirname(SETTINGS)), path.basename(SETTINGS))
  );
  // Loss is checked on every settings change, not only on a policy-file event:
  // server-delivered org policy can remove approvals with no local file to watch.
  const onSettingsChanged = () => { ruleUsagePolicyChanged({ refresh: false }); schedule(); schedulePolicyCheck(); };
  watcher.onDidChange(onSettingsChanged);
  watcher.onDidCreate(onSettingsChanged);
  watcher.onDidDelete(onSettingsChanged);
  context.subscriptions.push(watcher);

  // A count may be published by another extension host. This watcher only adopts and redraws
  // that answer; it never schedules work, so one winner cannot trigger a cross-window recount
  // loop. Deletion also redraws so a removed/corrupt cache cannot leave actionable zeroes.
  try {
    for (const file of [RULE_USAGE_FILE, RULE_USAGE_INCOMPLETE_FILE]) {
      const usageWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(path.dirname(file)), path.basename(file))
      );
      usageWatcher.onDidChange(ruleUsageResultChanged);
      usageWatcher.onDidCreate(ruleUsageResultChanged);
      usageWatcher.onDidDelete(ruleUsageResultChanged);
      context.subscriptions.push(usageWatcher);
    }
  } catch { /* the timer and panel reveal remain bounded fallbacks */ }

  // Watch for managed policy arriving or changing. This is the case the backup
  // exists for, so it is checked once at startup and on every subsequent change
  // rather than only when the user happens to click Restore.
  for (const managedPath of policySignalPaths()) {
    try {
      const managedWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(path.dirname(managedPath)), path.basename(managedPath))
      );
      const onManagedChanged = () => { ruleUsagePolicyChanged(); schedulePolicyCheck(); };
      managedWatcher.onDidChange(onManagedChanged);
      managedWatcher.onDidCreate(onManagedChanged);
      managedWatcher.onDidDelete(onManagedChanged);
      context.subscriptions.push(managedWatcher);
    } catch { /* an unwatchable system path must never block activation */ }
  }
  // Catch a policy that landed while VS Code was closed. Not debounced: this one
  // is a single shot rather than a burst, and if settings.json happens to be
  // mid-write right now the read guard makes it a no-op instead of a false alarm.
  try { onManagedPolicyChanged(); } catch { /* never block activation */ }

  // The compiled gates file. Whoever recompiles (the CLI, or the SessionStart hook) only
  // writes this file; watching it is what turns a corpus edit into an installed block
  // without waiting for the next activation. ensureGates is a no-op when already current.
  try {
    const gatesFile = compiledPath();
    const gatesWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(path.dirname(gatesFile)), path.basename(gatesFile))
    );
    gatesWatcher.onDidChange(() => ensureGates());
    gatesWatcher.onDidCreate(() => ensureGates());
    gatesWatcher.onDidDelete(() => dashboard?.refresh());
    context.subscriptions.push(gatesWatcher);
  } catch { /* never block activation */ }

  // The compiled open threads, the same way: whoever compiles (the corpus watcher below, the CLI's
  // `--open-threads refresh`) only writes this file, and this installs it. ensureOpenThreads is a
  // no-op when the install is already settled.
  try {
    const threadsFile = threadsCompiledPath();
    const threadsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(path.dirname(threadsFile)), path.basename(threadsFile))
    );
    threadsWatcher.onDidChange(() => ensureOpenThreads());
    threadsWatcher.onDidCreate(() => ensureOpenThreads());
    threadsWatcher.onDidDelete(() => dashboard?.refresh());
    context.subscriptions.push(threadsWatcher);
  } catch { /* never block activation */ }

  // Sidebar dashboard (Activity Bar → webview).
  dashboard = new WildcardingViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(WildcardingViewProvider.viewId, dashboard)
  );
  const codexRulesWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(CODEX_HOME_DIR), 'rules/*.rules')
  );
  const refreshPermissionCounts = () => { if (!deactivated) dashboard?.refresh(); };
  codexRulesWatcher.onDidChange(refreshPermissionCounts);
  codexRulesWatcher.onDidCreate(refreshPermissionCounts);
  codexRulesWatcher.onDidDelete(refreshPermissionCounts);
  context.subscriptions.push(codexRulesWatcher);

  // Claude-only compatibility command; the dashboard action coordinates both agents.
  context.subscriptions.push(
    vscode.commands.registerCommand('permission-wildcarding.runNow', () => runWildcarding(true))
  );

  // Restore prunes from the backup after a wipe — palette / title-bar / dashboard.
  context.subscriptions.push(
    vscode.commands.registerCommand('permission-wildcarding.restoreBackup', () => restoreFromBackup())
  );

  // The full wildcard list with a filter box, for when the capped sidebar list
  // is not the right shape — reachable from the palette and from the sidebar's
  // "and N more" affordance.
  context.subscriptions.push(
    vscode.commands.registerCommand('permission-wildcarding.showWildcards', () => showWildcardPicker()),
    vscode.commands.registerCommand('permission-wildcarding.showCodexRules', () => showCodexRulePicker()),
    vscode.commands.registerCommand('permission-wildcarding.restoreCodexRules', () => showCodexRestorePicker())
  );

  // Keep the legacy command id as an alias; Auto Learn is the only history scanner.
  context.subscriptions.push(
    vscode.commands.registerCommand('permission-wildcarding.scanHistory', () => runAutoLearnScan(true)),
    vscode.commands.registerCommand('permission-wildcarding.autoLearnScan', () => runAutoLearnScan(true)),
    vscode.commands.registerCommand('permission-wildcarding.autoLearnReview', () => reviewAutoLearnCandidates()),
    vscode.commands.registerCommand('permission-wildcarding.autoLearnApplySafe', () => applyAutoLearnSafe()),
    vscode.commands.registerCommand('permission-wildcarding.autoLearnUndo', () => undoAutoLearn()),
    vscode.commands.registerCommand('permission-wildcarding.autoLearnCycleMode', () => cycleAutoLearnMode()),
    vscode.commands.registerCommand('permission-wildcarding.autoLearnWhy', () => explainAutoLearnPrompt()),
    vscode.commands.registerCommand('permission-wildcarding.toggleAutoLearn', () => toggleAutoLearn()),
    vscode.commands.registerCommand('permission-wildcarding.autoLearnShowBlocked', () => showAutoLearnBlocked()),
    vscode.commands.registerCommand('permission-wildcarding.derivedGuidance', () => showDerivedGuidance())
  );

  // Rebuild the recall (CPU bge-small) vector cache from the Memory card.
  const codexFeatures = createCodexFeaturesUi(vscode, {
    profileOptions: { home: os.homedir(), codexHome: CODEX_HOME_DIR },
    readMemory: (query) => query ? runAutoLearnWorker('codexMemorySearch', { query, recallOptions: codexRecallOptions() })
      : readCodexMemoryReport(),
    rebuildMemory: () => runAutoLearnWorker('rebuildCodexMemory', { recallOptions: codexRecallOptions() }),
    runRules: (operation, request) => runAutoLearnWorker(operation, request),
    refresh: () => dashboard?.refresh(),
  });
  codexFeatureUi = codexFeatures;
  // The Claude memory card's counterparts of the Codex card's Search and Inspect (2026-10-19).
  claudeMemoryUi = createClaudeMemoryUi(vscode, { search: runClaudeMemorySearch, sources: claudeMemorySources });
  const claudeMemory = claudeMemoryUi;
  context.subscriptions.push(
    vscode.commands.registerCommand('permission-wildcarding.searchClaudeMemory', () => claudeMemory.searchMemory()),
    vscode.commands.registerCommand('permission-wildcarding.inspectClaudeMemory', () => claudeMemory.inspectMemory()),
  );
  const permissionActions = createPermissionActions({
    runClaude: () => runWildcarding(true),
    reviewCodex: () => codexFeatures.reviewRules('stored-widening'),
    isActive: () => !deactivated,
  });
  context.subscriptions.push(permissionActions,
    vscode.commands.registerCommand('permission-wildcarding.optimizePermissions', async () => {
      try { await permissionActions.optimize(); }
      catch (error) {
        if (!deactivated) vscode.window.showErrorMessage(`AI Acolyte: permission optimization failed: ${error.message}`);
      }
    }),
    vscode.commands.registerCommand('permission-wildcarding.viewPermissions', (selection) => showSavedPermissionPicker(selection)),
    // A pass now, whether or not one is due (countRuleUsage). The card says "counting" and
    // redraws when it lands; a second press while one runs is a no-op that says so.
    vscode.commands.registerCommand('permission-wildcarding.countRuleUse', () => {
      const count = countRuleUsage({ force: true, report: true });
      dashboard?.refresh();
      if (count.started) {
        vscode.window.showInformationMessage(
          'AI Acolyte: counting how often each saved Claude rule is used. The Saved permissions card updates when it finishes.');
      } else if (count.reason === 'busy') {
        vscode.window.showInformationMessage(
          'AI Acolyte: rule use is already being counted in another window. This card updates when that count finishes.');
      } else if (count.reason === 'error') {
        vscode.window.showErrorMessage(`AI Acolyte: saved Claude rule use recount could not start: ${count.error?.message || count.error}`);
      } else {
        vscode.window.showInformationMessage('AI Acolyte: rule use is already being counted.');
      }
    }),
    vscode.commands.registerCommand('permission-wildcarding.restorePermissions', () =>
      choosePermissionAgent('Restore permissions', restoreFromBackup, showCodexRestorePicker)),
    vscode.commands.registerCommand('permission-wildcarding.importPermissions', () =>
      choosePermissionAgent('Import project permissions', () => drainLocal(true), () => codexFeatures.reviewRules('project-import')))
  );
  codexMemoryGatesUi = createCodexMemoryGatesUi(vscode, {
    codexHome: CODEX_HOME_DIR,
    run: (operation, request) => runAutoLearnWorker(operation, request),
    readSnapshot: (request) => readCodexMemoryReport(request),
    invalidateSnapshot: () => nativeSnapshots.invalidate(),
    refresh: () => { if (!deactivated) dashboard?.refresh(); },
  });
  context.subscriptions.push(codexMemoryGatesUi,
    vscode.commands.registerCommand('permission-wildcarding.codexMemoryGates', () => codexMemoryGatesUi?.review()));
  codexMemoryGatesUi.activate();
  context.subscriptions.push(codexFeatures,
    vscode.commands.registerCommand('permission-wildcarding.codexHook', () => codexFeatures.configureHook()),
    vscode.commands.registerCommand('permission-wildcarding.searchCodexMemory', () => codexFeatures.searchMemory()),
    vscode.commands.registerCommand('permission-wildcarding.rebuildCodexMemory', () => codexFeatures.rebuildMemoryIndex()),
    vscode.commands.registerCommand('permission-wildcarding.inspectCodexMemory', () => codexFeatures.inspectMemory()),
    vscode.commands.registerCommand('permission-wildcarding.reviewCodexApprovals', () => codexFeatures.reviewRules('stored-widening')),
    vscode.commands.registerCommand('permission-wildcarding.reviewCodexMcp', () => codexFeatures.reviewMcp()),
    vscode.commands.registerCommand('permission-wildcarding.importCodexRules', () => codexFeatures.reviewRules('project-import'))
  );
  // One native-memory report for the lint, passive native-gate status and
  // Inspect. The reader preserves the selected profile request, separates lint
  // generations and gives target changes a non-shareable successor read.
  function readCodexMemoryReport(request) {
    return nativeSnapshots.read(request);
  }
  try {
    const nativeLint = new CodexMemoryLint(vscode, {
      codexHome: CODEX_HOME_DIR,
      readMemory: (request) => readCodexMemoryReport(request),
      invalidateSnapshot: () => nativeSnapshots.invalidate(),
      enabled: () => memoryConf().enabled !== false,
      onRefresh: (report) => {
        if (deactivated || codexMemoryLint !== nativeLint) return;
        codexMemoryReport = report;
        if (report?.nativeGates) void codexMemoryGatesUi?.reconcile?.(report.nativeGates);
        else void codexMemoryGatesUi?.reconcile?.();
        dashboard?.refresh();
      },
    });
    codexMemoryLint = nativeLint;
    context.subscriptions.push(nativeLint);
    nativeLint.activate();
  } catch (error) {
    codexMemoryReport = { error: `Native Codex memory diagnostics could not start: ${error.message}` };
    console.error('AI Acolyte:', codexMemoryReport.error);
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('permission-wildcarding.rebuildRecall', () => rebuildRecall())
  );

  // Compatibility-only command ids from releases that exposed MAX. They are
  // deliberately absent from package.json and can only remove legacy state.
  context.subscriptions.push(
    vscode.commands.registerCommand('permission-wildcarding.toggleMax', () => offerLegacyCleanup({ explicit: true })),
    vscode.commands.registerCommand('permission-wildcarding.toggleCodexMax', () => offerLegacyCleanup({ explicit: true }))
  );

  // Project-local approvals → user scope, and the shell-style block that stops
  // the un-generalizable approvals being created in the first place.
  context.subscriptions.push(
    vscode.commands.registerCommand('permission-wildcarding.drainLocal', () => drainLocal(true)),
    vscode.commands.registerCommand('permission-wildcarding.toggleGuidance', () => toggleGuidance()),
    vscode.commands.registerCommand('permission-wildcarding.toggleGates', () => toggleGates()),
    vscode.commands.registerCommand('permission-wildcarding.toggleMemoryGuard', () => toggleMemoryGuard()),
    vscode.commands.registerCommand('permission-wildcarding.probeUserHooks', () => probeUserHooks()),
    // Retire or restore one memory gate at a time, from the card's Manage gates… or the palette.
    vscode.commands.registerCommand('permission-wildcarding.manageGates', () => manageGates()),
    // The open-threads block on or off (openThreads.enabled, user tier), from the Claude memory card;
    // the card's Refresh button passes `{ refresh: true }`.
    vscode.commands.registerCommand('permission-wildcarding.toggleOpenThreads', (request) => toggleOpenThreads(request))
  );
  try {
    registerLocalWatchers(context);
  } catch (err) {
    console.error('ai-acolyte: local-settings watchers failed —', err);
  }

  // Process once on activation to catch anything missed while VS Code was closed.
  runWildcarding();
  // Same for approvals that landed in a project's settings.local.json, and for
  // the guidance block — an upgrade refreshes stale wording, and neither writes
  // anything when the state is already right.
  drainLocal();
  offerLegacyCleanup({ explicit: false });
  ensureGuidance();
  // Gates too. Install-only: this never spawns python, so a corpus edit reaches the block
  // through the compiled file that the CLI or the SessionStart hook last wrote.
  ensureGates();
  // The MEMORY.md guard's stable copy, after an upgrade: replaced only when our hook is
  // registered and this build's GUARD_REVISION is higher. settings.json is never written here.
  try { refreshMemoryGuardCopy({ home: os.homedir() }); } catch (err) { console.error('ai-acolyte: MEMORY.md guard copy refresh failed —', err); }
  // Open threads: install what was last compiled now, then recompile a few seconds in when a
  // compile could say something new (activationThreadsCompile), because an agent may have edited
  // MEMORY.md or closed a thread while this window was closed.
  ensureOpenThreads();
  activationThreadsCompile();
  // A retire or restore a reload or a crash cut short, reported once (pending-gates.<pid>.json).
  try { reportInterruptedGateChanges(); } catch (err) { console.error('ai-acolyte: pending gate change check failed —', err); }
  startAutoLearn(context);
  // Sync the recall index on startup when the model is present and the cache is behind
  // the corpus. Deferred 10 s so the extension host settles first.
  recallSyncTimer = setTimeout(autoSyncRecallIfStale, 10000);
  // Whether Claude Code changed the env-var list the generalizer models: 30 s in, once per binary.
  try { scheduleStripModelCheck(context); } catch (err) { console.error('ai-acolyte: strip-model check not scheduled —', err); }
  try { scheduleRuleUsage(); } catch (err) { console.error('ai-acolyte: rule-use count not scheduled —', err); }

  // Memory-index hygiene lint: status-bar bloat gauge + editor squiggles on over-budget
  // hook lines / broken index links. Isolated so a failure here never breaks wildcarding.
  try {
    // Module-scoped, not block-local: the configuration listener needs a handle
    // on it. Without one it could only refresh the dashboard card, which is how
    // the card ended up reporting live memory data for a linter that was off.
    memoryLint = new MemoryLint();
    memoryLint.activate(context);
    // The two watcher sets below reconcile on the LINTER's cadence rather than a third
    // timer of their own: it already re-discovers these same directories every 5 minutes,
    // on every MEMORY.md save or open, and 300 ms after every external write. Only the
    // 5-minute backstop is unconditional — the save/open/write half lives on the linter's
    // enabled path — which is why memoryLint.activate() arms that timer ABOVE its
    // `memory.enabled` check. It used to arm it inside initialize(), below that check, so
    // with the lint switched off these two sets got the one initial build below and were
    // never reconciled again for the life of the window. Registering
    // the subscriber before the initial build is harmless -- the build below is
    // unconditional -- and keeping it inside this try means a linter that failed to
    // activate cannot take the initial build down with it.
    context.subscriptions.push(memoryLint.onReconcile(() => {
      // This unconditional five-minute reconcile is also the bounded backstop for a
      // filesystem event a watcher missed. Marking the report dirty is not enough:
      // a visible, otherwise quiet dashboard might never take another full render,
      // so the backstop itself also schedules the repaint that proves the corpus.
      invalidateDashboardMemoryReport();
      try { reconcileMemoryWatchers(); }
      finally { dashboard?.refresh(); }
    }));
  } catch (err) {
    console.error('ai-acolyte: memory lint failed to activate —', err);
  }

  // The initial build of both memory-store watcher sets. Every later rebuild comes through
  // the reconcile subscriber above.
  //
  // A RE-ACTIVATE BUILDS ITS OWN (2026-10-20). The two maps are module-level, and VS Code drains a
  // predecessor's subscriptions only after its deactivate settles, which a pending Auto Learn
  // drain can hold past a same-realm activate. The successor's reconcile then found the
  // predecessor's live watchers and built none, and the predecessor's disposer emptied both maps
  // afterwards: no *.md watcher, so no gate or threads recompile, until a reconcile 5 minutes
  // later. So whatever is in the maps is disposed here before the build, and a predecessor's
  // disposer is a no-op once a successor has activated.
  try {
    disposeMemoryWatchers();
    reconcileMemoryWatchers();
    // ONE disposer for both sets, not one subscription per watcher. The sets churn as
    // stores come and go, and pushing each watcher would grow context.subscriptions for the
    // life of the window with entries that reconcileMemoryWatchers has already disposed --
    // the same leak shape the folder-change watchers were fixed for.
    const generation = activationGeneration;
    context.subscriptions.push({ dispose: () => { if (generation === activationGeneration) disposeMemoryWatchers(); } });
  } catch (err) {
    console.error('ai-acolyte: memory-store watchers failed —', err);
  }
}

// ── the two memory-store watcher sets this file owns ──────────────────────────
// Keyed by store directory so they can be RECONCILED rather than built once at activation.
// memoryLint.js documents this hazard in its own header and solves it for its own set with
// syncWatchers() plus a periodic re-discovery; these two never got that fix, and they are
// the ones wired to the gate compiler. Claude Code derives the project slug from the
// working directory, so a session launched from a different root mints a new store: it went
// unwatched until a window reload, and a store that went away left a dead watcher until
// deactivate().
const memoryCardWatchers = new Map();    // dir -> MEMORY.md watcher, keeps the Memory card live
const gatesCorpusWatchers = new Map();   // dir -> *.md watcher, hands each event to the gate AND the threads recompile (memoryCorpusChanged)

// Every store on disk, read from the LIVE configuration on each call -- which is half of
// what makes a reconcile a reconcile, since memory.* can change at runtime.
//
// memoryConf(), not a hand-built literal, so the memory.* keys are enumerated in exactly one
// place. But `dir: ''` is restored ON PURPOSE, and it is not the staleness the first version
// of this comment blamed: discoverDirs reads ONLY conf.dir, so the missing `maxLines` in the
// old literal could not produce any behaviour at all.
//
// The real reason to override it: memory.dir answers "which store do I LINT", and these
// watchers ask "which stores exist". Passing the pin through conflated them, and
// discoverDirs returns [] for a configured dir with no MEMORY.md (a typo, or a store not
// written to yet). Both loops then ran zero times, built zero watchers, and logged nothing --
// silently disabling automatic gate recompilation, since the *.md watcher is one of only two
// callers of compileGates.
function memoryStoreDirs() {
  const watchConf = { ...memoryConf(), dir: '' };
  return discoverDirs(watchConf);
}

// Keep the dashboard's Memory card live as MEMORY.md changes (an agent editing it outside
// the editor still fires this). Best-effort — the card also refreshes on panel visibility
// and after a rebuild, so a watcher failure is non-fatal.
function memoryCardBump() {
  invalidateDashboardMemoryReport();
  clearTimeout(memBounce);
  memBounce = setTimeout(() => { dashboard?.refresh(); autoSyncRecallIfStale(); }, 350);
}

// Recompile the gates when the corpus that produced them changes.
//
// A SessionStart hook would be the obvious home for this and it does not work under a
// managed policy. This said enforcement of `allowManagedHooksOnly` is PER EVENT, from a
// PostToolUse canary that fired 4 of 4 on a box whose policy defined PostToolUse alone. On
// 2026-10-19 (Claude Code 2.1.293 and 2.1.301) no user hook ran under it on the three events
// tried, so read it as "no user hooks" (README, "watch the cause, do not hook the event").
//
// A memory file changing is the better trigger regardless. It is the actual cause, it
// fires once per edit instead of once per session, and the extension is not a hook, so no
// policy can switch it off. Gated on the block already being installed, so this never
// spawns python for anyone who has not opted in.
function gatesCorpusBump(uri) {
  // The index carries hooks, never gate blocks, and it changes far more often.
  if (uri && path.basename(uri.fsPath) === 'MEMORY.md') return;
  // A memory a retire or restore of this host just rewrote: that apply compiles and installs
  // itself, so recompiling here would compile the same memories a second time (isOwnGateEdit).
  if (uri && isOwnGateEdit(uri.fsPath)) return;
  if (!gatesEnabled()) return;
  try {
    if (!gatesStatusAll().some((state) => state.on)) return;
  } catch { return; }
  clearTimeout(gatesBounce);
  // Long debounce on purpose: editing a memory tends to save several times, and each
  // compile is a python spawn.
  gatesBounce = setTimeout(() => {
    compileGates({ quiet: true }).then((ok) => { if (ok) ensureGates(); });
  }, 2000);
}

// Every *.md event of every store, handed to both consumers. Each decides for itself, so the
// open threads inherit none of the gates' skips: they compile while gates are off, they do not
// skip a gate edit this host made (its `status:` may have changed too), and they DO react to
// MEMORY.md, whose health is their INDEX line. One throwing never starves the other.
function memoryCorpusChanged(uri) {
  invalidateDashboardMemoryReport();
  try { gatesCorpusBump(uri); } catch (err) { console.error('ai-acolyte: gate recompile not scheduled —', err); }
  try { threadsCorpusBump(uri); } catch (err) { console.error('ai-acolyte: open threads recompile not scheduled —', err); }
}

// Recompile the open threads when a change can move them. Never while openThreads.enabled is
// off (switched off stays off; turning it on compiles), and only when one of these holds:
//   * the file is MEMORY.md, whose budgets the INDEX line reports, and the INDEX line may move
//     (indexEventMayChange);
//   * the compiled file currently lists a thread, so any edit, a deletion included, may be the
//     one that closes it, and a closed thread has to leave the block;
//   * the file mentions `status:` or a status marker, so it may be opening one.
// A change in a store that does not compile is skipped: the compile reads one store. Which store
// compiles is asked once per burst, when its timer fires (threadsBurstCompiles), not per event:
// every save fires this, and the answer cannot move faster than the debounce.
function threadsCorpusBump(uri) {
  if (deactivated || !openThreadsEnabled()) return;
  const file = uri?.fsPath;
  if (file && !threadsMayChange(file)) return;
  scheduleThreadsCompile(THREADS_BOUNCE_MS, file ? path.dirname(file) : null);
}

function threadsMayChange(file) {
  if (path.basename(file) === 'MEMORY.md') return indexEventMayChange(path.dirname(file));
  if (compiledListsThreads()) return true;
  try {
    const text = fs.readFileSync(file, 'utf8');
    return /status\s*:/.test(text) || text.includes('<!-- status -->') || text.includes('<!-- /status -->');
  } catch { return false; }
}

// MEMORY.md moves only the INDEX line: recall.py leaves the index out of the threads (EXCLUDE), so
// a healthy index's every save used to spawn a compile that could change nothing (2026-10-20). Its
// event compiles when the compile is not whole, when it carries an INDEX line (which may now go,
// or say a different number), or when the index is past a budget by memoryLint.js indexHealth over
// fastLint, which test/threads-compile.sh holds to recall.py's _index_health. A reader that throws
// (a harness stub without fastLint among them) compiles.
function indexEventMayChange(dir) {
  try {
    const compiled = readCompiledThreads(os.homedir());
    if (compiled.state !== 'whole' || compiled.index !== null) return true;
    return indexHealth(fastLint(dir, memoryConf())).length > 0;
  } catch { return true; }
}

// Whether open-threads.generated.md lists a thread, by src/agent-open-threads.js's own reading
// (header, sha and heading), not a third parse of it (2026-10-20). A compile that reading refuses
// (torn, or edited by hand) also answers yes: any edit in the store may as well recompile it,
// since nothing installs it as it is. A missing file is none: the next status-mentioning edit or
// MEMORY.md change compiles one.
function compiledListsThreads() {
  try {
    const compiled = readCompiledThreads(os.homedir());
    return compiled.state === 'refused' || (compiled.state === 'whole' && compiled.count > 0);
  } catch { return false; }
}

// Add watchers for dirs that appeared, drop the ones whose dir went away. memoryLint.js's
// syncWatchers, applied to a second and third set.
function syncWatcherSet(watchers, dirs, glob, handler) {
  for (const [dir, watcher] of watchers) {
    if (dirs.has(dir)) continue;
    try { watcher.dispose(); } catch { /* already gone with the extension host */ }
    watchers.delete(dir);
  }
  for (const dir of dirs) {
    if (watchers.has(dir)) continue;
    const w = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(dir), glob)
    );
    w.onDidChange(handler); w.onDidCreate(handler); w.onDidDelete(handler);
    watchers.set(dir, w);
  }
}

function reconcileMemoryWatchers() {
  // Every path in here can land after teardown: the linter's own debounce and 5-minute
  // interval both survive deactivate() until VS Code drains the subscriptions, and a
  // rebuild then creates watchers into maps nothing will drain again.
  if (deactivated) return;
  // ONE discovery for both sets. Two would double the readdir/existsSync cost of every
  // reconcile and could hand the two sets different answers if a store appeared between them.
  const dirs = new Set(memoryStoreDirs());
  syncWatcherSet(memoryCardWatchers, dirs, 'MEMORY.md', memoryCardBump);
  syncWatcherSet(gatesCorpusWatchers, dirs, '*.md', memoryCorpusChanged);
}

function disposeMemoryWatchers() {
  for (const watchers of [memoryCardWatchers, gatesCorpusWatchers]) {
    for (const [, watcher] of watchers) {
      try { watcher.dispose(); } catch { /* nothing left to release */ }
    }
    watchers.clear();
  }
}

function startAutoLearn(context) {
  const generation = activationGeneration;
  registerAutoLearnWatchers(context);
  scheduleAutoLearn(750);
  migrateAutoLearnTiming(vscode, context, () => isCurrentActivation(generation))
    .catch((error) => console.warn('AI Acolyte could not migrate all Auto Learn timers:', error.message));
}

function readCodexConfigState() {
  try { return { readable: true, exists: true, text: fs.readFileSync(CODEX_CONFIG, 'utf8') }; }
  catch (error) {
    if (error?.code === 'ENOENT') return { readable: true, exists: false, text: '' };
    return { readable: false, exists: true, text: null, error };
  }
}

function readCodexConfigText() {
  const state = readCodexConfigState();
  return state.readable ? state.text : null;
}

async function offerLegacyCleanup({ explicit = false } = {}) {
  if (deactivated) return;
  const settingsState = readSettingsState();
  const codexState = readCodexConfigState();
  if (settingsState.state === SETTINGS_UNREADABLE || !codexState.readable) {
    if (explicit) {
      const unreadable = [
        settingsState.state === SETTINGS_UNREADABLE ? 'Claude settings.json' : null,
        !codexState.readable ? 'Codex config.toml' : null,
      ].filter(Boolean).join(' and ');
      vscode.window.showWarningMessage(
        `ai-acolyte: ${unreadable} could not be read safely; legacy cleanup left every artifact unchanged.`
      );
    }
    return;
  }
  const claude = legacyClaudeMaxStatus(settingsState.settings ?? {});
  const codex = legacyCodexMaxStatus(codexState.text);

  // Blanket-looking grants and approval_policy="never" are valid user choices
  // on their own. An exact old hook is current ownership evidence; either
  // snapshot can be stale after MAX was turned off. The review names the exact
  // proposed delta before a second, modal confirmation.
  const shouldOffer = explicit
    ? claude.present || codex.present || claude.snapshotExists || codex.snapshotExists
    : claude.candidate;
  if (!shouldOffer) {
    if (explicit) {
      vscode.window.showInformationMessage(
        'ai-acolyte: no owned legacy MAX configuration was found. The feature cannot be enabled.'
      );
    }
    return;
  }

  const review = 'Review legacy cleanup';
  const choice = await vscode.window.showWarningMessage(
    'permission-wildcarding found configuration shaped like the retired MAX feature. ' +
    'Old snapshot files can outlive the feature, so no permission is changed automatically.',
    review,
    'Keep unchanged'
  );
  if (choice !== review || deactivated) return;

  const found = [];
  if (claude.present) {
    found.push(`Claude: generated grants proposed for removal: ` +
      `${claude.generatedAllow.length ? claude.generatedAllow.join(', ') : 'none'}; ` +
      `owned approve hook ${claude.hook ? 'found' : 'not found'}, ` +
      `valid restore snapshot ${claude.snapshotValid ? 'found' : 'not found'}.`);
  } else if (claude.snapshotExists) {
    found.push('Claude: no active legacy layer found; the saved snapshot will be used only to purge retired grants from verified backup copies.');
  }
  if (codex.present) {
    found.push(`Codex: approval_policy="never" found; valid restore snapshot ` +
      `${codex.snapshotValid ? 'found' : 'not found'}; proposed restore ` +
      `${codex.snapshotValid ? codex.savedApproval ?? 'unset' : 'unavailable'}.`);
  } else if (codex.snapshotExists) {
    found.push('Codex: no active legacy value found; the stale snapshot can be removed without changing config.toml.');
  }
  const remove = 'Remove legacy configuration';
  const confirmed = await vscode.window.showWarningMessage(
    'Remove legacy MAX configuration?', {
      modal: true,
      detail: found.join('\n') +
        '\n\nSnapshots can outlive MAX-off. Review the values above: an identical grant or "never" ' +
        'chosen later by you is indistinguishable from the retired feature. Cleanup preserves ' +
        'all other permissions and hooks and refuses invalid restore data. Restart the affected agent after cleanup.',
    }, remove
  );
  if (confirmed !== remove || deactivated) return;
  await cleanupLegacyMaxConfiguration();
}

async function cleanupLegacyMaxConfiguration() {
  if (deactivated) return;
  const notes = [];
  const warnings = [];

  try {
    let claudeResult = null;
    let backupResult = null;
    const retiredBackupEntries = legacyGeneratedAllowFromState();
    getPolicyLock().locked(() => {
      ({ result: claudeResult } = settingsWriter.writeTransform((latest) =>
        removeLegacyClaudeMax(latest, { confirmAmbiguous: true })));
      // The settings writer maintains a high-water backup as part of its write,
      // so purge only after that transform and under the same cross-process
      // lock. Each physical copy is edited and verified independently.
      backupResult = purgeLegacyBackupCopies(
        [LATEST_BACKUP, mirrorBackupPath()],
        retiredBackupEntries,
      );
    });
    const verifiedState = readSettingsState();
    const verifiedClaude = verifiedState.state === SETTINGS_UNREADABLE
      ? null : legacyClaudeMaxStatus(verifiedState.settings ?? {});
    if (!verifiedClaude || verifiedClaude.present) {
      warnings.push('Claude cleanup could not verify that all legacy configuration was removed; artifacts were retained');
    } else if (claudeResult?.changed) {
      notes.push('Claude settings restored');
    }
    if (!backupResult?.ok) {
      const failed = (backupResult?.failures ?? []).map((entry) => entry.file).join(', ');
      warnings.push(`legacy backup cleanup could not verify every copy${failed ? ` (${failed})` : ''}; the migration snapshot was retained`);
    } else if (backupResult.changed) {
      notes.push('legacy backup copies cleaned');
    }
    if (verifiedClaude && !verifiedClaude.present
      && claudeResult?.canRemoveArtifacts && backupResult?.ok) {
      const script = removeLegacyApproveScript();
      removeLegacyStateFile(LEGACY_CLAUDE_STATE_FILE);
      if (script.reason === 'ownership-ambiguous') warnings.push('approve-all.js was not removed because its contents are not owned by this extension');
    }
    warnings.push(...(claudeResult?.warnings ?? []));
  } catch (error) {
    warnings.push(`Claude cleanup failed: ${error.message}`);
  }

  try {
    const before = readCodexConfigText();
    if (before !== null) {
      const codexResult = removeLegacyCodexMax(before, { confirmAmbiguous: true });
      if (codexResult.changed) {
        const current = readCodexConfigText();
        if (current !== before) throw new Error('config.toml changed during cleanup; nothing was written');
        writeFileAtomicSync(CODEX_CONFIG, codexResult.text);
        const verified = fs.readFileSync(CODEX_CONFIG, 'utf8');
        if (verified !== codexResult.text || legacyCodexMaxStatus(verified).present) {
          throw new Error('config.toml verification failed');
        }
        removeLegacyStateFile(LEGACY_CODEX_STATE_FILE);
        notes.push(`Codex approval policy restored to ${codexResult.restoredTo ?? 'its default'}`);
      }
      warnings.push(...codexResult.warnings);
    }
  } catch (error) {
    warnings.push(`Codex cleanup failed: ${error.message}`);
  }

  dashboard?.refresh();
  if (notes.length) {
    vscode.window.showInformationMessage(
      `ai-acolyte: legacy cleanup complete. ${notes.join('; ')}. Restart the affected agent.`
    );
  }
  if (warnings.length) {
    vscode.window.showWarningMessage(
      `ai-acolyte: legacy cleanup left items unchanged. ${[...new Set(warnings)].join('; ')}.`
    );
  }
  if (!notes.length && !warnings.length) {
    vscode.window.showInformationMessage('ai-acolyte: no legacy configuration needed a change.');
  }
}


function getPolicyLock() {
  if (!policyLock) policyLock = createPolicyLock({ lockPath: POLICY_LOCK_PATH });
  return policyLock;
}

function schedule(delay = 400) {
  // See schedulePolicyCheck: a watcher event during deactivate's awaited drain
  // re-armed this and wrote settings.json after teardown.
  if (deactivated) return;
  clearTimeout(debounceTimer);
  // 400ms debounce — Claude Code may write settings.json in several rapid bursts.
  debounceTimer = setTimeout(() => runWildcarding(), delay);
}

// `wildcardingHint(after)` used to sit here, handing the push an { allow,
// optimized } pair so it could skip a second processAllowList over the list this
// pass had just computed. The push only needed that pass for `pendingWildcard`,
// the "Wildcard Now" badge, and that field lost its last reader in the webview at
// ee46cf5. Removed 2026-10-14 with the field, the push's own pass, the provider's
// `hint` slot and `sameList`: the push now runs no wildcarding pass at all, so
// there is nothing left for a hint to save (test/dashboard-view.test.js, "one
// push per burst, and the push never runs the wildcarding pass").

// Generalize + prune the allow list. `manual` = invoked via the button/command
// (surface a status message even when nothing changed).
function runWildcarding(manual = false) {
  // Already optimal: the ~95% case. Factored out because it is now reachable from
  // two places — the unlocked probe below, and the post-lock path when somebody
  // else generalized the list while we were waiting.
  //
  // backupPolicy runs HERE, on the unchanged path, and that is load-bearing. It is
  // the only thing that rebuilds a DELETED backup, which is not hypothetical: on
  // 2026-09-09 every directory under ~/.claude was recreated and this path is what
  // restored the mirror. It self-short-circuits when the union is unchanged, so it
  // costs a backup read, not a write. deny rides along because this is the path
  // that runs on every settings change, so it is where a deny rule added by hand
  // first reaches the backup.
  const reportAlreadyOptimal = (list, deny) => {
    backupPolicy(list, deny);
    if (manual) vscode.window.setStatusBarMessage('$(shield) ai-acolyte: Claude permissions already optimal', 4000);
    dashboard?.refresh();
  };

  // ── the unlocked probe ──────────────────────────────────────────────────────
  //
  // The read and the pass used to happen INSIDE the lock, so every settings.json
  // change paid a full lock cycle just to discover there was nothing to do. Same
  // mistake, and the same fix, as bin/wildcard-perms:539-548#NEGATIVE — this read is a
  // NEGATIVE TEST ONLY, which is what makes it safe unlocked. If the list is
  // already a fixed point we write nothing, so a stale read costs nothing. The
  // moment it differs, everything authoritative is redone inside the lock.
  //
  // The lock cycle is 3.4-3.7 ms of file operations (46% of it a single
  // fsyncSync), but milliseconds are the smaller half of the argument. The real
  // win is CONTENTION. Auto Learn scans on a timer and after a quiet period on
  // the highest-frequency watcher in this extension. Each
  // scan() holds this same lock across the ENTIRE transcript corpus read. The
  // 20-deep `lockedRetries` budget with a 1500 ms backoff below — up to ~30
  // seconds of deferral — is evidence that this race was observed, not predicted.
  // On the unchanged path the pass can now no longer lose it at all.
  //
  // And the lock never protected this read from the file's highest-frequency
  // writer anyway: Claude Code does not take it.
  const settings = readSettings();
  if (!settings) {
    // Reset here too. Before the probe moved out of the lock, this path ran
    // AFTER the lock cycle and so reached the reset below; now it returns first.
    // I claimed in the commit that the budget "is now also reset on the early
    // return" — true for the already-optimal return, not for this one, which is
    // an absent or mid-write settings.json.
    lockedRetries = 0;
    dashboard?.refresh();
    return;
  }
  const before = settings?.permissions?.allow ?? [];
  const after = processAllowList(before);

  if (JSON.stringify(before) === JSON.stringify(after)) {
    // Reset here too. The budget used to be cleared only after a completed lock
    // cycle, and an early return that never reaches the lock would otherwise
    // strand it — leaving a window of contention permanently spent.
    lockedRetries = 0;
    reportAlreadyOptimal(after, settings?.permissions?.deny);
    return;
  }

  // ── a write is due, so now take the lock ────────────────────────────────────
  //
  // The probe's snapshot is DISCARDED and everything recomputed from a read taken
  // inside the lock. This is not defensive tidiness, it is required:
  // `writeAllow` replays a delta computed against the CALLER's snapshot, and its
  // own note (src/settings-write.js:173-179#NOTE) names this caller — "WRONG for one
  // whose whole output is a function of the list it read … Such a caller must
  // re-read and recompute first, so `settings` IS `latest` and this degenerates
  // to identity."
  //
  // Until now this function satisfied that precondition only BY ACCIDENT, because
  // its read happened to sit inside the lock. Handing writeAllow the probe's
  // snapshot instead would let another writer add or restore an entry between
  // the probe and this write, then replay a stale removal over that newer state.
  //
  // So the changed path now runs the pass twice. That is the correct trade: it is
  // the ~5% case, it already pays for an atomic write, and 3.2 ms of recompute
  // buys back the only guarantee that makes the delta replay sound.
  let locked;
  let lockedBefore;
  let lockedAfter;
  // What the write REPORTS, as opposed to what this function intended. See the
  // report block below: `writeAllow` rebases onto its own fresh read, so its
  // counts are the only honest ones and there is one more read between the
  // locked snapshot and the bytes on disk than `lockedBefore` can see.
  let written = null;
  try {
    getPolicyLock().locked(() => {
      locked = readSettings();
      if (!locked) return;
      lockedBefore = locked?.permissions?.allow ?? [];
      lockedAfter = processAllowList(lockedBefore);
      if (JSON.stringify(lockedBefore) === JSON.stringify(lockedAfter)) return;
      written = writeAllow(locked, lockedAfter);
      lastRun = Date.now();
    });
  } catch (err) {
    if (err?.code === POLICY_LOCK_CODE) {
      // Auto Learn is mid-scan or mid-apply. Its write fires the watcher again,
      // so a bounded retry keeps the list converging without spinning.
      if (lockedRetries < 20) { lockedRetries += 1; schedule(1500); }
      dashboard?.refresh();
      return;
    }
    vscode.window.showErrorMessage(`ai-acolyte: write failed — ${err.message}`);
    dashboard?.refresh();
    return;
  }
  lockedRetries = 0;
  if (!locked) { dashboard?.refresh(); return; }

  // Reported from the LOCKED read, not the probe, because that is what the write
  // actually rebased onto. Reachable when another writer generalized the list
  // between the probe and the lock — and it also still guards the watcher loop
  // (our own write re-fires the watcher; the second pass short-circuits at the
  // probe above).
  if (JSON.stringify(lockedBefore) === JSON.stringify(lockedAfter)) {
    reportAlreadyOptimal(lockedAfter, locked?.permissions?.deny);
    return;
  }

  {
    // THE COUNTS COME FROM THE WRITE. `addedAllow` and `removedAllow` are
    // measured inside writeAllow against the read it actually rebased onto, and
    // the note beside them says in as many words that a caller computing a
    // removal count from its own pre-write snapshot is doing the thing the
    // measurement exists to replace. `removedAllow` was added to retire exactly
    // this call site and the call site was never switched over.
    //
    // `lockedBefore` is one read too early to be honest even inside the lock:
    // Claude Code does not take our policy lock, so it can land a settings write
    // between our locked read and writeAllow's own re-read, and every number
    // below was then describing a list that no longer existed. The already-
    // optimal short-circuit above still compares the locked pair, because that
    // question is "did OUR pass have anything to do", not "what landed".
    //
    // The NAMES are still derived from the locked pair, and deliberately: the
    // write returns counts, not lists, and the detail pane is a description of
    // what this pass generalized rather than a claim about the file. The numbers
    // are the part a reader acts on and the part that was wrong.
    const addedList = lockedAfter.filter(p => !lockedBefore.includes(p));
    const added = written ? written.addedAllow : 0;
    const removed = written ? written.removedAllow : 0;
    const total = written ? written.allow.length : lockedAfter.length;
    if (added || removed) {
      vscode.window.showInformationMessage(
        `ai-acolyte: wildcarded ${added} permission${added !== 1 ? 's' : ''}, pruned ${removed} — ${total} total`,
        { detail: addedList.map(p => `→ ${p}`).join('\n') }
      );
      vscode.window.setStatusBarMessage(
        `$(shield) ai-acolyte: +${added} -${removed} → ${total} entries`,
        5000
      );
    }
  }

  dashboard?.refresh();
}

// ── project-local approvals ─────────────────────────────────────────────────────
// Claude Code persists an "always approve" into the *project's*
// .claude/settings.local.json, so that is where approvals actually pile up — and
// nothing here used to read it. Promote the portable ones to user scope, where
// one entry covers every project, then drop the local entries user scope now
// covers. src/local-settings.js owns the rules; this owns the VS Code wiring.

// Tighten-only (TIGHTEN_ONLY): a workspace may turn the automatic drain off, never back on for a
// user who turned it off.
function localDrainEnabled() {
  return tightenOnlySetting(vscode.workspace.getConfiguration('permissionWildcarding'), 'localDrain.enabled').value;
}

// The folders whose .claude/settings.local.json this window looks at: one file per
// open workspace folder, at its root and never beneath it, because
// localSettingsPath is a single non-recursive join. ONE copy, read by both the
// drain and the dashboard card. Until 2026-10-13 localCardData carried its own
// duplicate of this filter, and the duplicate had already drifted: it lacked the
// trust gate below, so an untrusted window showed dry-run numbers for a file the
// drain refused to touch.
//
// Recursive discovery of nested settings.local.json files was considered and
// declined, 2026-10-13. A nested clone's approvals were granted for that clone, and
// promoting them into user scope from a parent window is the same trust problem the
// gate below exists for. A Claude session running in a subfolder is covered anyway:
// the CLI hook drains each session's own cwd on every tool call
// (bin/wildcard-perms:577-586#hookCwd, `hookCwd(input)`).
//
// A folder on another file system (a virtual workspace, or a non-file scheme mixed
// into a multi-root workspace) has an fsPath that names no file on this disk, so
// reading it would report, and draining it would rewrite, whatever local file sits
// at the same path. The same `uri.scheme` test codexMemoryLint.js:53#uri.scheme applies. A
// folder with no scheme at all is kept, as there.
function localRoots() {
  return (vscode.workspace.workspaceFolders || [])
    .filter((folder) => !folder.uri.scheme || folder.uri.scheme === 'file')
    .map((folder) => folder.uri.fsPath)
    .filter((root) => fs.existsSync(localSettingsPath(root)));
}

// Writing into a workspace's .claude/ changes that project's files, so an
// untrusted window reads but never writes — the same line the Codex
// workspace-scope rule writer draws.
function drainableRoots() {
  if (!vscode.workspace.isTrusted) return [];
  return localRoots();
}

function drainOneWorkspace(root, dryRun = false) {
  return drainLocalSettings({
    workspaceRoot: root,
    readUserSettings: readSettings,
    // The extension's own merge: rebase onto the newest settings.json and refresh
    // the high-water backup, so a promoted entry is protected by the policy guard
    // exactly like an approval the wildcarding pass generalized.
    applyUserAllow: (entries) => {
      const settings = readSettings() ?? {};
      const existing = Array.isArray(settings?.permissions?.allow) ? settings.permissions.allow : [];
      writeAllow(settings, processAllowList([...new Set([...existing, ...entries])]));
    },
    dryRun,
  });
}

// Drain every open workspace folder. `manual` surfaces a message even when there
// was nothing to do, so the button always answers.
function drainLocal(manual = false) {
  if (!manual && !localDrainEnabled()) return;
  const roots = drainableRoots();
  if (!roots.length) {
    if (manual) {
      vscode.window.setStatusBarMessage(
        vscode.workspace.isTrusted
          ? '$(shield) ai-acolyte: no .claude/settings.local.json in this workspace'
          : '$(shield) ai-acolyte: workspace is not trusted — local drain skipped',
        5000);
    }
    return;
  }

  const reports = [];
  try {
    getPolicyLock().locked(() => {
      for (const root of roots) reports.push(drainOneWorkspace(root));
    });
  } catch (err) {
    if (err?.code === POLICY_LOCK_CODE) {
      // Auto Learn holds the lock; its write fires the settings watcher and we
      // come back through here. Only a manual click deserves a message.
      if (manual) vscode.window.setStatusBarMessage(`$(shield) ai-acolyte: ${POLICY_LOCK_BUSY_MESSAGE}`, 5000);
      return;
    }
    if (err?.code === SETTINGS_UNREADABLE_CODE) {
      // settings.json is mid-write. Promoting a project-local entry can wait; the
      // entries stay in settings.local.json until a later pass picks them up, so a
      // retry is enough and a startup toast about a transient is not. Bounded,
      // because a file that stays unparseable is a different problem and retrying
      // it every three seconds forever would not be the fix for it.
      if (localDrainRetries < 20) { localDrainRetries += 1; scheduleLocalDrain(3000); }
      if (manual) {
        vscode.window.setStatusBarMessage(
          '$(shield) ai-acolyte: settings.json is mid-write — retrying the drain shortly', 5000);
      }
      return;
    }
    vscode.window.showErrorMessage(`ai-acolyte: local drain failed — ${err.message}`);
    return;
  }
  localDrainRetries = 0;

  if (reports.some((report) => report.blocked === 'legacy-blanket')) {
    if (manual) {
      vscode.window.showWarningMessage(
        'ai-acolyte: legacy Bash(*) and PowerShell(*) grants cover every ' +
        'project-local entry, so draining could empty that file. Remove the legacy ' +
        'configuration first.');
    }
    dashboard?.refresh();
    return;
  }

  const promoted = reports.flatMap((report) => report.promoted);
  const pruned = reports.reduce((sum, report) => sum + report.pruned.length, 0);
  if (promoted.length || pruned) {
    lastRun = Date.now();
    vscode.window.showInformationMessage(
      `ai-acolyte: promoted ${promoted.length} project-local approval${promoted.length !== 1 ? 's' : ''} ` +
      `to user scope, pruned ${pruned} now-redundant local ${pruned === 1 ? 'entry' : 'entries'}`,
      { detail: promoted.map((p) => `→ ${p}`).join('\n') }
    );
  } else if (manual) {
    const kept = reports.reduce((sum, report) => sum + report.kept, 0);
    vscode.window.setStatusBarMessage(
      `$(shield) ai-acolyte: nothing to promote — ${kept} local ` +
      `${kept === 1 ? 'entry is' : 'entries are'} project-specific`, 5000);
  }
  dashboard?.refresh();
}

function scheduleLocalDrain(delay = 900) {
  // See schedulePolicyCheck. This one also self-reschedules on contention, up
  // to 20 times, so an unguarded arm could keep writing for about a minute.
  if (deactivated) return;
  clearTimeout(localDrainBounce);
  localDrainBounce = setTimeout(() => drainLocal(), delay);
}

// Dashboard numbers come from a dry run over each folder, so the card shows what
// a click would actually do rather than a raw entry count.
//
// The folders are localRoots(), the list drainableRoots() gates, so the card cannot
// name a file the drain would skip. An untrusted window still lists its files,
// because naming what is being left alone is a read, but it runs no dry run:
// promote, prune and kept are null and the card shows dashes. Before 2026-10-13 it
// computed all three anyway, so an untrusted window read "Project-local approvals:
// N to drain" over a Drain button that could never act on them.
//
// `files` is every file inspected, home-relative, one per root. With two or more
// folders the payload used to carry only the bare LOCAL_RELATIVE constant, so the
// subtitle read "2 folders · .claude\settings.local.json" and named no file at all.
function localCardData() {
  const roots = localRoots();
  if (!roots.length) return null;
  const trusted = vscode.workspace.isTrusted;
  let promote = null; let prune = null; let kept = null; let blocked = false;
  if (trusted) {
    promote = 0; prune = 0; kept = 0;
    for (const root of roots) {
      const report = drainOneWorkspace(root, true);
      if (report.blocked) { blocked = true; kept += report.kept; continue; }
      promote += report.promote.length;
      prune += report.prune.length;
      kept += report.kept;
    }
  }
  // No `folders` (the card counts `files`) and no `lastRun` since 2026-10-14: the
  // webview read neither, and `lastRun` was the only reader of a module-level
  // `localDrainAt` stamp that every changing drain kept writing.
  return {
    files: roots.map((root) => localSettingsPath(root).replace(os.homedir(), '~')),
    promote, prune, kept, blocked,
    trusted,
    enabled: localDrainEnabled(),
  };
}

// ── agent guidance ──────────────────────────────────────────────────────────────
// The one class of friction no generalizer can fix after the fact: a compound
// command is stored verbatim when approved, so it never matches a second command.
// The fix is upstream, in the agent's instructions — and the agent cannot install
// it itself, because editing its own permission surface is what a classifier
// stops. So the extension writes it, into ~/.claude/CLAUDE.md.

// USER settings only (machine-scoped, S2 of the final pre-tag audit): this decides whether the
// user's global CLAUDE.md and AGENTS.md carry the block, so a workspace can neither add nor strip it.
function guidanceEnabled() {
  return userSetting('guidance.enabled', true);
}

// Keep CLAUDE.md in step with the setting on activation, and refresh a block
// written by an older version. Silent when already correct: this runs on every
// activation and must not rewrite the user's instruction file for nothing.
function ensureGuidance(announce = false) {
  // The same gate ensureGates has, and for the same reason: this writes the
  // user's CLAUDE.md and ~/.codex/AGENTS.md, and it is reached from the
  // configuration listener, which stays live until VS Code disposes the
  // subscriptions — i.e. after deactivate() resolves. Measured: flipping
  // guidance.enabled after teardown rewrote CLAUDE.md from 1802 bytes to 24.
  // Its twin was guarded in the lifecycle pass and this one was missed.
  if (deactivated) return;
  try {
    const want = guidanceEnabled();
    const states = guidanceStatusAll().filter((state) => state.readable);
    if (!states.length) return;
    // Nothing to do when every installed agent already matches the setting — and
    // when it is on, already has the current wording.
    if (states.every((state) => state.on === want &&
        (want ? state.current : !state.shadowedPaths?.length))) return;
    // Unattended, so no in-place fallback (src/agent-guidance.js setGuidance): a file held
    // through every rename attempt is left whole and the next activation retries.
    const changed = setGuidanceAll(want, { inPlaceFallback: false }).filter((result) => result.changed);
    if (!changed.length) return;
    if (announce || want) {
      vscode.window.setStatusBarMessage(
        `$(shield) ai-acolyte: shell-style guidance ${want ? 'added to' : 'removed from'} ` +
        changed.map((result) => result.agent).join(' + '),
        6000);
    }
    dashboard?.refresh();
  } catch (err) {
    console.error('ai-acolyte: guidance write failed —', err);
  }
}

async function toggleGuidance() {
  const config = vscode.workspace.getConfiguration('permissionWildcarding');
  const states = guidanceStatusAll();
  // Off only when it is on everywhere it can be AND already the shipped wording. A
  // half-installed or stale state (a new agent appeared, a file was hand-edited, or a
  // release changed the text) should complete or refresh, not undo — which also means the
  // dashboard finally has a refresh path instead of only remove.
  const next = !(states.length && states.every((state) => state.on && state.current));

  // Removal is the only direction that costs something: every compound command starts
  // prompting again. The control lives on a dashboard people open just to read status, so
  // a modal makes a stray click harmless. Adding needs no confirmation, being the
  // recoverable direction.
  if (!next) {
    const files = states.map((state) => state.path.replace(os.homedir(), '~')).join(', ');
    const choice = await vscode.window.showWarningMessage(
      'Remove shell-style guidance?',
      {
        modal: true,
        detail: `Deletes the managed block from ${files}. Future sessions will no longer receive `
          + 'this shell-style guidance. Your own text is left untouched and a backup is written '
          + 'first, and you can re-add it any time.',
      },
      'Remove');
    if (choice !== 'Remove') return;
  }

  // Persist the intent as well as the file, or the next activation would undo it.
  try {
    await config.update('guidance.enabled', next, vscode.ConfigurationTarget.Global);
  } catch (err) {
    vscode.window.showErrorMessage(`ai-acolyte: ${err.message}`);
    return;
  }

  // ensureGuidance got this guard and its twin did not. Both call setGuidanceAll,
  // both write ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md, and this one does it
  // after a modal and a config update — two awaits, either of which can span a
  // teardown. The measurement in ensureGuidance's note applies verbatim: flipping
  // guidance off after teardown rewrote CLAUDE.md from 1802 bytes to 24.
  //
  // AFTER the config update, deliberately. The setting is the user's stated
  // intent and recording it is not a write into their instruction files; the next
  // activation's ensureGuidance is what makes the file agree with it.
  if (deactivated) return;

  const results = setGuidanceAll(next);
  const failed = results.filter((result) => result.error);
  if (failed.length) {
    vscode.window.showErrorMessage(
      `ai-acolyte: ${failed.map((result) => `${result.agent}: ${result.error}`).join('; ')}`);
  } else {
    vscode.window.showInformationMessage(
      `ai-acolyte: shell-style guidance ${next ? 'ON' : 'OFF'} — ` +
      results.map((result) => result.path.replace(os.homedir(), '~')).join(', ') +
      (next ? ' (applies from each agent’s next session)' : ''));
  }
  dashboard?.refresh();
}

function guidanceCardData() {
  try {
    const states = guidanceStatusAll();
    if (!states.length) return null;
    return {
      on: states.every((state) => state.on),
      partial: states.some((state) => state.on) && !states.every((state) => state.on),
      current: states.every((state) => !state.on || state.current),
      readable: states.some((state) => state.readable),
      agents: states.filter((state) => state.on).map((state) => state.agent),
      targets: states.map((state) => state.agent),
      errors: states.filter((state) => state.error).map((state) => state.agent + ': ' + state.error),
      path: states.map((state) => state.path.replace(os.homedir(), '~')).join(', '),
    };
  } catch {
    return null;
  }
}

// ── memory gates ────────────────────────────────────────────────────────────────
// The guidance block above carries wording that ships in this repo. This one carries the
// user's own standing orders: `recall.py --gates-compile` lifts the `<!-- gate -->` section
// out of every memory marked `scope: global` and writes them to ~/.claude/gates.generated.md,
// which this block installs verbatim.
//
// Why a resident block rather than leaving them in the memory index: the index is a list of
// one-line hooks, so the enforceable half of a rule sits in a file that only loads if a
// recall happens to surface it. That works for reference material and fails for standing
// orders, because you cannot recall a rule you are already breaking — nothing triggers the
// lookup. Policy has to be resident; facts do not.
//
// Installing is a file read, so it runs on activation. COMPILING spawns python, so it stays
// an explicit action the card offers when there is nothing compiled yet.

// USER settings only (machine-scoped, S2 of the final pre-tag audit). It decides whether the user's
// global CLAUDE.md and AGENTS.md carry the block, and it gates the unattended recompile: read with
// get(), a workspace could install a compiled block the user had turned off, or strip one the user
// relies on. The corpus it compiles is memory.dir, user-scoped for the same reason (memoryLint.js cfg).
function gatesEnabled() {
  return userSetting('gates.enabled', true);
}

// How many gates the compiled file holds. Counts the bullets the compiler emits rather than
// parsing it, so a hand-mangled file reads as 0 instead of throwing.
// The running extension's version, for the dashboard's status line — so "which
// build am I looking at" is answerable without opening the Extensions view. This
// is the question that costs real time when a fix is in the repo but the VSIX was
// never reinstalled, which has happened repeatedly.
//
// Memoized rather than read per push: a version cannot change while the process
// runs, and the whole point of the change above it is to stop doing avoidable fs
// work on that path. `./package.json` resolves in BOTH layouts — beside
// extension.js in the repo, and beside it again inside the packaged VSIX — and the
// catch means a missing or unreadable manifest degrades to no badge rather than
// to a broken dashboard.
let extensionVersionMemo;
function extensionVersion() {
  if (extensionVersionMemo === undefined) {
    try { extensionVersionMemo = require('./package.json').version || ''; }
    catch { extensionVersionMemo = ''; }
  }
  return extensionVersionMemo;
}

// The card's gate count is read out of the header recall.py already writes, not out of the
// prose. It was `text.match(/^- \*\*/gm)`, which assumes every gate opens with a bold
// lead-in. That was true of the pre-2026-09-09 corpus and of nothing since, so with five
// gates installed the card read "0 active" — a number that flatly contradicted the ON state
// beside it. Same defect, same day, in scripts/verify-release.ps1, fixed there first.
//
// Since 2026-10-14 the count is per agent, because a gate can name the agents it is for:
// src/agent-gates.js gateCount reads each agent's header, and every gatesStatusAll row
// carries it as `gates`. So the card makes no read of the compiled file of its own any more.

// Compiling needs python but NOT the embedding model: --gates-compile only reads frontmatter
// and lifts marker-fenced text, so the model precondition that gates a recall rebuild does
// not apply. Resolves false when it could not run, having already told the user why.
// `quiet` is for the corpus watcher below: a background recompile that fails must not throw
// a modal at someone who was only editing a note, so it reports to the console instead.
function compileGates({ quiet = false } = {}) {
  const warn = (msg, action) => {
    if (quiet) { console.error('ai-acolyte: ' + msg); return; }
    if (action) {
      vscode.window.showWarningMessage('ai-acolyte: ' + msg, action)
        .then((c) => { if (c === action) setRecallPath(); });
    } else {
      vscode.window.showWarningMessage('ai-acolyte: ' + msg);
    }
  };
  // Nothing here may start after teardown: the callback chains into a write of
  // the user's instruction files.
  if (deactivated) return Promise.resolve(false);
  const script = recallScriptPath();
  if (!script) {
    warn('recall.py not found, so gates cannot be compiled.', 'Set recall.py path…');
    return Promise.resolve(false);
  }
  const st = recallStatus();
  if (!st.venv) {
    warn(`DevToolbox venv python not found at ${st.py} — cannot compile gates.`);
    return Promise.resolve(false);
  }
  // The store every gate step pins (gateCompileEnv): memory.dir when it is set, else the largest.
  const env = gateCompileEnv();
  return new Promise((resolve) => {
    endTreeAfter(trackChild(execFile(st.py, [script, '--gates-compile'], { env }, (err, _out, stderr) => {
      // Resolve false rather than true, so no caller chains into a policy write
      // on the strength of a compile the teardown just cancelled.
      if (deactivated) { resolve(false); return; }
      if (err) {
        const detail = (stderr || err.message || '').trim().slice(0, 300);
        if (quiet) console.error('ai-acolyte: gate compile failed —', detail);
        else vscode.window.showErrorMessage(`ai-acolyte: gate compile failed — ${detail}`);
        resolve(false);
        return;
      }
      resolve(true);
    })), 60000);
  });
}

// Keep the instruction files in step with the setting on activation, and refresh a block
// whose corpus has changed. Silent when already correct, because this runs on every
// activation and must not rewrite the user's instruction file for nothing.
function ensureGates(announce = false) {
  try {
    // The last gate before setGatesAll(). Reached from the compiled-file watcher
    // and from the compile callback, both of which can land after deactivate —
    // and this writes the user's CLAUDE.md / AGENTS.md.
    if (deactivated) return;
    const want = gatesEnabled();
    const states = gatesStatusAll().filter((state) => state.readable);
    if (!states.length) return;
    // Never install without a compile. setGatesAll refuses anyway, and reporting success
    // here would leave the card claiming ON while enforcing nothing.
    if (want && !states.some((state) => state.compiled)) return;
    // Per agent: once a gate names its agents, an agent the compile gives none wants no block
    // at all, and is settled when none is left in any of its files (src/agent-gates.js).
    const wants = (state) => want && state.applicable !== false;
    if (states.every((state) => state.on === wants(state) &&
        (wants(state) ? state.current : !state.shadowedPaths?.length))) return;
    // Unattended (activation, the compiled-file watcher, the corpus recompile), so no in-place
    // fallback: a held CLAUDE.md or AGENTS.md is left whole rather than truncated and refilled
    // while a session may be loading it, and the next activation or recompile retries.
    const results = setGatesAll(want, { inPlaceFallback: false });
    // Every target that failed, in the output channel (ported from rampage 7139659, which
    // logs to the console). This path is unattended, so a refused or held write used to
    // vanish: the results were filtered to `changed` and the errors dropped, and the card
    // then read "corpus changed" with nothing anywhere saying why the refresh never landed.
    const failed = results.filter((result) => result.error);
    if (failed.length) {
      const channel = sharedChannel();
      const stamp = new Date().toISOString();
      for (const result of failed) {
        channel?.appendLine(`[${stamp}] memory gates: ${result.agent} `
          + `(${String(result.path || '').replace(os.homedir(), '~')}): ${result.error}`);
      }
    }
    const changed = results.filter((result) => result.changed);
    if (!changed.length) return;
    if (announce || want) {
      // By each row's own outcome: with gates on, a gate that moved to the other agent
      // removes the block it left, and that is not an "added to".
      const added = changed.filter((result) => want && result.on !== false).map((result) => result.agent);
      const removed = changed.filter((result) => !(want && result.on !== false)).map((result) => result.agent);
      vscode.window.setStatusBarMessage(
        `$(law) ai-acolyte: memory gates ` + [
          added.length ? 'added to ' + added.join(' + ') : '',
          removed.length ? 'removed from ' + removed.join(' + ') : '',
        ].filter(Boolean).join(', '),
        6000);
    }
    dashboard?.refresh();
  } catch (err) {
    console.error('ai-acolyte: gates write failed —', err);
  }
}

async function toggleGates() {
  const config = vscode.workspace.getConfiguration('permissionWildcarding');
  let states = gatesStatusAll();
  // Same rule as guidance: a stale or half-installed state should refresh or complete
  // rather than undo, so `off` only happens from a fully installed, current block. An agent
  // the compile gives no gates (a gate names its agents) is fully installed with no block.
  const installed = (state) => (state.compiled && !state.applicable ? !state.on : state.on && state.current);
  const next = !(states.length && states.some((state) => state.on) && states.every(installed));

  if (next && !states.some((state) => state.compiled)) {
    const choice = await vscode.window.showWarningMessage(
      'No gates compiled yet.',
      {
        modal: true,
        detail: 'Memory gates are built from your own memory files: each one marked '
          + '`scope: global` with a <!-- gate --> block holding its resident lines. Compile '
          + 'them first and the managed block gets installed from the result.',
      },
      'Compile now');
    if (choice !== 'Compile now') return;
    if (!await compileGates()) return;
    states = gatesStatusAll();
    if (!states.some((state) => state.compiled)) {
      vscode.window.showWarningMessage(
        'ai-acolyte: nothing to install — no memory carries a <!-- gate --> block '
        + 'with `scope: global`.');
      dashboard?.refresh();
      return;
    }
  }

  if (!next) {
    const files = states.filter((state) => state.on).map((state) => state.path.replace(os.homedir(), '~')).join(', ');
    const choice = await vscode.window.showWarningMessage(
      'Remove memory gates?',
      {
        modal: true,
        detail: `Deletes the managed block from ${files}. Your standing orders stop being `
          + 'loaded every session, so they apply only when a recall happens to surface them. '
          + 'The memory files themselves are untouched and a backup is written first. '
          + 'This switches gates.enabled off, and while it is off nothing is installed, by a retire or '
          + 'restore either. To drop one gate and keep the rest, use Manage gates.',
      },
      'Remove');
    if (choice !== 'Remove') return;
  }

  try {
    await config.update('gates.enabled', next, vscode.ConfigurationTarget.Global);
  } catch (err) {
    vscode.window.showErrorMessage(`ai-acolyte: ${err.message}`);
    return;
  }

  // The same guard toggleGuidance takes, for the same reason and against the same
  // two files. This path has up to four awaits in front of it — a compile prompt,
  // the compile itself, a modal, the config update — so its window is the widest
  // of the three.
  if (deactivated) return;

  const results = setGatesAll(next);
  const failed = results.filter((result) => result.error);
  if (failed.length) {
    vscode.window.showErrorMessage(
      `ai-acolyte: ${failed.map((result) => `${result.agent}: ${result.error}`).join('; ')}`);
  } else {
    vscode.window.showInformationMessage(
      `ai-acolyte: memory gates ${next ? 'ON' : 'OFF'} — ` +
      results.map((result) => result.path.replace(os.homedir(), '~')).join(', ') +
      (next ? ' (applies from each agent’s next session)' : ''));
  }
  dashboard?.refresh();
}

// The MEMORY.md guard (src/memory-index-guard.js), on or off. Its hook's presence in
// ~/.claude/settings.json is the whole state: there is no setting key, and it is off until the
// user turns it on. Turning it on asks first, because it adds a PreToolUse hook to the user's
// global settings. The hook needs a real node: this host's process.execPath is Electron, so node
// comes from PATH the way the CLI finds it, and its absence is refused before anything is written.
// An install that differs from what this version writes reads as needing repair, and the toggle
// repairs it rather than removing it, the rule toggleGates follows for a stale block.
async function toggleMemoryGuard() {
  const home = os.homedir();
  let status;
  try { status = memoryGuardStatus({ home, surface: 'extension' }); }
  catch (err) { vscode.window.showErrorMessage(`ai-acolyte: ${err.message}`); return; }
  if (status.status === 'unreadable' || status.status === 'unsupported') {
    vscode.window.showErrorMessage(`ai-acolyte: the MEMORY.md guard cannot be changed: ${status.reason}. Nothing was changed.`);
    return;
  }
  // CLAUDE_CONFIG_DIR moves the settings.json Claude Code reads, so every path said here is the
  // status's own, never a literal ~/.claude.
  const tilde = (file) => String(file).replace(home, '~');
  if (status.status === 'foreign' && !status.on) {
    vscode.window.showWarningMessage(`ai-acolyte: ${status.reason}. Remove that hook from ${tilde(status.settingsPath)} `
      + 'to use this one. Nothing was changed.');
    return;
  }
  // A hook of ours whose node is gone is repaired, never turned off: the card's button says
  // "Repair" for it, and `on` re-points it at the node found now (audit 2026-10-20). Not beside a
  // foreign guard (audit of 1.9.1): planMemoryGuard refuses every add while one is there, so a
  // repair could only fail, and off, which removes ours, is the click that works.
  const repair = status.on && status.nodeExists === false && status.status !== 'foreign';
  const next = repair || !(status.status === 'configured' || status.status === 'foreign');
  let nodeExecutable;
  if (next) {
    nodeExecutable = resolveNodeExecutable();
    if (!nodeExecutable) {
      vscode.window.showErrorMessage('ai-acolyte: the MEMORY.md guard runs as a Claude Code hook under Node.js, and '
        + 'no node was found on PATH. Install Node.js or put it on PATH, then try again. Nothing was changed.');
      return;
    }
    if (status.status === 'missing') {
      const choice = await vscode.window.showWarningMessage(
        'Turn on the MEMORY.md guard?',
        {
          modal: true,
          detail: `Adds a PreToolUse hook to ${tilde(status.settingsPath)}. Before each Write or Edit, Claude Code runs `
            + `${nodeExecutable} on a copy of the guard in ${tilde(path.dirname(status.scriptPath))}, and the guard refuses an edit after `
            + 'which a memory index (MEMORY.md) ends past a budget and is worse on it than before: '
            + `${GUARD_BUDGETS.lines} lines, ${GUARD_BUDGETS.bytes} bytes, ${GUARD_BUDGETS.lineChars} characters on `
            + `one line, ${GUARD_BUDGETS.commentDefects} broken HTML comments. `
            + 'Deleting whole lines passes unless it breaks an HTML comment or a code fence, and anything it cannot '
            + `read is let through. settings.json is backed up first. ${status.policy.line}`,
        },
        'Turn on');
      if (choice !== 'Turn on') return;
    }
  }
  // The modal is an await, and the window may have closed behind it.
  if (deactivated) return;
  try {
    const result = setMemoryGuard(next, { home, nodeExecutable, surface: 'extension' });
    vscode.window.showInformationMessage(next
      ? `ai-acolyte: MEMORY.md guard ON, for Claude Code sessions started from now on. ${result.policy.line}`
      : 'ai-acolyte: MEMORY.md guard OFF. Sessions already running keep it until they end.');
  } catch (err) {
    vscode.window.showErrorMessage(`ai-acolyte: ${err.message}`);
  }
  dashboard?.refresh();
}

// "Check whether Claude Code runs user hooks" (2026-10-20): the probe the policy line points to
// when no local file shows a restriction. A VSIX ships no bin/, so the CLI's
// `--memory-guard probe` was a verb the extension's own card named and could not run. It asks
// first, because where hooks are allowed the probe is one short real Claude Code turn, and runs
// async under a progress notification, never on the host thread.
let probingUserHooks = false;
async function probeUserHooks() {
  if (probingUserHooks) {
    vscode.window.showInformationMessage('ai-acolyte: a check of whether Claude Code runs user hooks is already running.');
    return;
  }
  const choice = await vscode.window.showWarningMessage(
    'Ask Claude Code whether it runs user hooks?',
    {
      modal: true,
      detail: 'Runs claude -p "/goal ..." once, with no built-in tools and no saved session, in an empty '
        + 'directory of its own, and reads Claude Code\'s own answer. Where hooks are restricted it refuses at once; '
        + `where they are allowed this is one short real Claude Code turn. Ends after ${PROBE_LONGEST_MS / 1000} s at most.`,
    },
    'Check');
  if (choice !== 'Check' || deactivated) return;
  probingUserHooks = true;
  let probe;
  try {
    probe = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'ai-acolyte: asking Claude Code whether it runs user hooks…' },
      () => memoryGuardProbe({ home: os.homedir(), track: trackChild }));
  } catch (err) {
    probe = { result: 'unknown', detail: err.message };
  } finally {
    probingUserHooks = false;
  }
  if (deactivated) return;
  const message = `ai-acolyte: user hooks: ${probe.result}. ${probe.detail}`;
  if (probe.result === 'not restricted') vscode.window.showInformationMessage(message);
  else vscode.window.showWarningMessage(message);
  // No dashboard refresh (audit of 1.9.1): the card reads files only (memoryGuardStatus), and the
  // probe changes none of them and keeps no answer, so a refresh would push the same card again.
}

// ── open threads (2026-10-19) ──────────────────────────────────────────────────────
// `recall.py --threads-compile` lists every memory whose `status:` is open, awaiting, blocked or
// deferred, from the store compileGates pins, in ~/.claude/open-threads.generated.md, with an
// INDEX line when MEMORY.md is past a budget; src/agent-open-threads.js installs it as its own
// managed block in CLAUDE.md and AGENTS.md. The index stays a list of hooks, and the status that
// bloated it has a home that every session still reads. A separate block from the gates, with a
// separate switch, so neither can take the other with it.
//
// Unlike the gates, the compile runs unattended from the start, because the INDEX line has to
// reach a box whose managed policy keeps the MEMORY.md guard hook from running: on a corpus
// change that can move the block (threadsCorpusBump), on activation when there is anything to
// say (activationThreadsCompile), and when the setting is turned on. Never while it is off.

// USER settings only (machine-scoped), read as gatesEnabled reads its key: it decides what the
// user's global instruction files say, so a workspace may neither install the block nor strip it.
// Switched off stays off: ensure removes the block, and nothing compiles or installs it.
function openThreadsEnabled() {
  return userSetting('openThreads.enabled', true);
}

const THREADS_BOUNCE_MS = 2500;       // after a corpus edit or the setting; not the gates' 2000
const THREADS_ACTIVATION_MS = 4000;   // after activation, once the host has settled

// ONE COMPILE AT A TIME (2026-10-20). A compile asked for while one runs waits for it and then runs
// once, however many asked in between: the later ask may follow an edit the running compile did not
// read, and two compiles at once could finish in either order, the older writing last. The one
// queued compile is quiet only if every ask it stands for was, so a person's click still hears why
// it failed. Resolves as spawnThreadsCompile does.
let threadsCompiling = null;   // the compile running now
let threadsQueued = null;      // { promise, quiet }: the one that runs after it
function compileThreads({ quiet = false } = {}) {
  if (!threadsCompiling) {
    threadsCompiling = spawnThreadsCompile({ quiet }).finally(() => { threadsCompiling = null; });
    return threadsCompiling;
  }
  if (threadsQueued) {
    threadsQueued.quiet = threadsQueued.quiet && quiet;
    return threadsQueued.promise;
  }
  const queued = { quiet, promise: null };
  queued.promise = threadsCompiling.then(() => {
    threadsQueued = null;
    return compileThreads({ quiet: queued.quiet });
  });
  threadsQueued = queued;
  return queued.promise;
}

// What a compile runs (recall.py and the DevToolbox venv python), and `blocked`, why it cannot run
// on this machine, or null. Stats only, never a spawn. A VSIX user without the toolbox has open
// threads on by default and can never compile, so every MEMORY.md save used to arm a compile that
// logged the same missing venv once per burst, forever, and the card offered a Refresh that could
// only fail (2026-10-20). Now, while blocked, nothing is armed (scheduleThreadsCompile), the card
// offers no Refresh and its line says why (threadsCardData), and the log says it once.
function threadsCompileTools() {
  const script = recallScriptPath();
  const py = toolboxPython();
  const blocked = !script ? 'recall.py was not found'
    : !fs.existsSync(py) ? `the DevToolbox venv python was not found at ${py}` : null;
  return { script, py, blocked };
}

// The unattended paths' one log line for a compile that cannot run, at most once per activation.
function noteThreadsBlocked(blocked) {
  if (threadsBlockedSaid) return;
  threadsBlockedSaid = true;
  const msg = `${blocked}, so open threads cannot be compiled; nothing compiles until it is there (said once per activation).`;
  console.error('ai-acolyte: ' + msg);
  sharedChannel()?.appendLine(`[${new Date().toISOString()}] open threads: ${msg}`);
}

// compileGates for `--threads-compile`: the same Python, the same pinned store, the same tracked
// and tree-killed child with a 60 s deadline. Resolves false when it could not run, having said
// why: a modal for a person's action, the console and the output channel for an unattended one.
//
// OFF THE HOST THREAD (2026-10-20). Unlike the gate compile this one runs unattended and often,
// so it is started by src/spawn-thread.js execFileOffThread: CreateProcess holds a worker thread
// rather than the extension host (74-465 ms per spawn, p50, on the development box; the figures
// are in src/spawn-thread.js's header, and python was not among them), under the gate
// every spawn thread shares. trackChild and endTreeAfter take the ThreadChild it returns, and
// deactivate ends its tree through the thread (src/exec-resolve.js END_TREE). compileGates and
// the other host-thread spawns are unchanged: their harnesses record the host's execFile.
function spawnThreadsCompile({ quiet = false } = {}) {
  const say = (msg) => {
    if (!quiet) { vscode.window.showWarningMessage('ai-acolyte: ' + msg); return; }
    console.error('ai-acolyte: ' + msg);
    sharedChannel()?.appendLine(`[${new Date().toISOString()}] open threads: ${msg}`);
  };
  // The switch is asked here, at the spawn, not only where a compile is armed: a compile queued
  // behind a running one (compileThreads) outlives cancelThreadsCompile, and switched off stays
  // off (2026-10-20). Silent, because off is what the person chose.
  if (deactivated || !openThreadsEnabled()) return Promise.resolve(false);
  const { script, py, blocked } = threadsCompileTools();
  if (blocked) {
    if (quiet) noteThreadsBlocked(blocked);
    else say(`${blocked}, so open threads cannot be compiled.`);
    return Promise.resolve(false);
  }
  const env = gateCompileEnv();
  return new Promise((resolve) => {
    endTreeAfter(trackChild(execFileOffThread(py, [script, '--threads-compile'], { env, windowsHide: true }, (err, _out, stderr) => {
      if (deactivated) { resolve(false); return; }
      if (err) {
        const detail = (stderr || err.message || '').trim().slice(0, 300);
        if (quiet) say(`compile failed — ${detail}`);
        else vscode.window.showErrorMessage(`ai-acolyte: open threads compile failed — ${detail}`);
        resolve(false);
        return;
      }
      resolve(true);
    })), 60000);
  });
}

// One debounced compile and install, shared by the corpus watcher, activation and the setting.
// The switch is asked again when the timer fires, not only when it was armed: turned off in
// between, nothing compiles (2026-10-20). `dir` is the store a corpus event came from; null (the
// setting) compiles whatever store it is; THREADS_IF_WORTH is activation's deferred check. One
// timer serves them all, so what each asked for is kept together (threadsBurst) and judged once.
const THREADS_IF_WORTH = Symbol('activation: compile if a compile could say something');
function scheduleThreadsCompile(delay = THREADS_BOUNCE_MS, dir = null) {
  if (deactivated) return;
  // No compile can run here: nothing is armed. Activation's own check says nothing, so a machine
  // that never uses the feature is not told about a venv it does not need.
  const { blocked } = threadsCompileTools();
  if (blocked) {
    if (dir !== THREADS_IF_WORTH) noteThreadsBlocked(blocked);
    return;
  }
  if (!threadsBurst) threadsBurst = { anyStore: false, ifWorth: false, dirs: new Set() };
  if (dir === null) threadsBurst.anyStore = true;
  else if (dir === THREADS_IF_WORTH) threadsBurst.ifWorth = true;
  else threadsBurst.dirs.add(gateEditKey(dir));
  clearTimeout(threadsBounce);
  threadsBounce = setTimeout(() => {
    threadsBounce = null;
    const burst = threadsBurst;
    threadsBurst = null;
    if (deactivated || !openThreadsEnabled()) return;
    if (!threadsBurstCompiles(burst)) return;
    compileThreads({ quiet: true }).then((ok) => { if (ok) ensureOpenThreads(); });
  }, delay);
}

// Whether a burst compiles: anything but a corpus event asked, or an event came from the store
// that compiles (memoryStoreDir(), memoryReport()'s choice without reading the store, asked once
// per burst; unknown compiles, since the compile pins its own), or activation's check says a
// compile could say something.
function threadsBurstCompiles(burst) {
  if (!burst || burst.anyStore) return true;
  if (burst.dirs.size) {
    let store = null;
    try { store = memoryStoreDir(); } catch { /* unknown: compile */ }
    if (!store || burst.dirs.has(gateEditKey(store))) return true;
  }
  return burst.ifWorth && threadsWorthCompiling();
}

// The armed recompile, dropped: the switch went off, a person's compile is about to cover it, or
// the host is going down.
function cancelThreadsCompile() {
  clearTimeout(threadsBounce);
  threadsBounce = null;
  threadsBurst = null;
}

// After activation, a compile only when one could say something: a memory declares `status:`,
// the compiled file exists (a thread may have closed while the window was shut), or MEMORY.md is
// past a budget. A machine that never uses the feature never spawns Python for it. The question
// is asked in the deferred timer, not here: it reads the whole store (memoryReport), and
// activation itself reads none of it. A corpus event in those seconds joins the same burst, so an
// event from another store cannot cancel the check.
function activationThreadsCompile() {
  if (deactivated || !openThreadsEnabled()) return;
  scheduleThreadsCompile(THREADS_ACTIVATION_MS, THREADS_IF_WORTH);
}

function threadsWorthCompiling() {
  try {
    try { if (fs.statSync(threadsCompiledPath()).size > 0) return true; } catch { /* none yet */ }
    const { report } = memoryReport();
    if (!report) return false;
    return report.threadDeclared > 0 || (typeof indexHealth === 'function' && indexHealth(report).length > 0);
  } catch (err) {
    console.error('ai-acolyte: open threads compile not scheduled —', err);
    return false;
  }
}

// Keep the instruction files in step with the setting and the compiled file. Silent and
// write-free when already settled. Unattended (activation, the compiled-file watcher, the
// recompile), so no in-place fallback, and every failed target goes to the output channel.
function ensureOpenThreads(announce = false) {
  try {
    if (deactivated) return;
    const want = !!openThreadsEnabled();
    const states = openThreadsStatusAll().filter((state) => state.readable);
    if (!states.length) return;
    // Nothing compiled yet is nothing to do, and never a reason to touch a file.
    if (want && states[0].compile === 'missing') return;
    const wants = (state) => want && state.wanted;
    if (states.every((state) => (want ? state.compile === 'whole' : true) && state.on === wants(state)
        && (wants(state) ? state.current : !state.shadowedPaths?.length))) return;
    const results = setOpenThreadsAll(want, { inPlaceFallback: false, refreshHint: THREADS_REFRESH_HINT });
    const failed = results.filter((result) => result.error);
    if (failed.length) {
      const channel = sharedChannel();
      const stamp = new Date().toISOString();
      for (const result of failed) {
        channel?.appendLine(`[${stamp}] open threads: ${result.agent} `
          + `(${String(result.path || '').replace(os.homedir(), '~')}): ${result.error}`);
      }
    }
    const changed = results.filter((result) => result.changed);
    if (!changed.length) return;
    if (announce || want) {
      const added = changed.filter((result) => result.on).map((result) => result.agent);
      const removed = changed.filter((result) => !result.on).map((result) => result.agent);
      vscode.window.setStatusBarMessage('$(pin) ai-acolyte: open threads ' + [
        added.length ? 'added to ' + added.join(' + ') : '',
        removed.length ? 'removed from ' + removed.join(' + ') : '',
      ].filter(Boolean).join(', '), 6000);
    }
    dashboard?.refresh();
  } catch (err) {
    console.error('ai-acolyte: open threads write failed —', err);
  }
}

// One agent's install is what the setting and the compile ask for: the compile is whole, and the
// block is in, and current, exactly when that compile wants one. threadsNeedRefresh is the one
// predicate the toggle's modal and the card's Refresh button read, so the button offers what the
// command would do. It judges the targets ensureOpenThreads acts on: an unreadable one (a file
// that is not UTF-8, an inactive Codex file that cannot be inspected) is skipped by every install,
// so it can never settle, and counting it kept Refresh up after every click (2026-10-20); the
// card's line names it instead. And with no compile possible (`blocked`, threadsCompileTools)
// Refresh could only fail, and install the last compile, which ensure already does unattended.
// threadsSettled is asked of readable states only: threadsNeedRefresh filters them first.
function threadsSettled(state) {
  return state.compile === 'whole'
    && (state.wanted ? state.on && state.current : !state.on && !state.shadowedPaths?.length);
}
function threadsNeedRefresh(states, blocked = threadsCompileTools().blocked) {
  if (blocked) return false;
  const readable = states.filter((state) => state.readable);
  return readable.length > 0 && !readable.every(threadsSettled);
}

// What the extension says where src/agent-open-threads.js would name the CLI's refresh, which a
// VSIX install does not have.
const THREADS_REFRESH_HINT = 'click Refresh open threads on the Claude memory card, or run '
  + 'AI Acolyte: Toggle open threads and choose Refresh';

// `permission-wildcarding.toggleOpenThreads`: the user-tier setting, as toggleGates writes
// gates.enabled. While it is on, a click turns it off, after a confirmation, whatever state the
// install is in: an off switch that can install instead is not one (2026-10-20). When the install
// is not current the same modal also offers Refresh, which compiles and installs and leaves the
// setting on. While it is off, a click turns it on, compiles and installs. `{ refresh: true }`
// is the card's Refresh button, the same refresh without the modal.
async function toggleOpenThreads(request = null) {
  const enabled = !!openThreadsEnabled();
  if (request?.refresh === true) {
    if (enabled) await refreshOpenThreads();
    else vscode.window.showInformationMessage('ai-acolyte: open threads are off; Turn on open threads compiles and installs them.');
    return;
  }
  if (enabled) {
    const states = openThreadsStatusAll();
    const stale = threadsNeedRefresh(states);   // false while no compile can run: no Refresh then
    const files = states.filter((state) => state.on).map((state) => state.path.replace(os.homedir(), '~')).join(', ');
    const choice = await vscode.window.showWarningMessage('Turn off open threads?', {
      modal: true,
      detail: (files ? `Removes the managed block from ${files}. ` : '')
        + 'The memories keep their status; nothing is compiled or installed while this is off, and '
        + 'MEMORY.md\'s health is no longer reported to new sessions. Sets openThreads.enabled to false.'
        + (stale ? ' The install is not current: Refresh compiles and installs it instead, and leaves this on.' : ''),
    }, 'Turn off', ...(stale ? ['Refresh'] : []));
    if (choice === 'Refresh') { await refreshOpenThreads(); return; }
    if (choice !== 'Turn off') return;
  }
  const next = !enabled;
  try {
    await vscode.workspace.getConfiguration('permissionWildcarding')
      .update('openThreads.enabled', next, vscode.ConfigurationTarget.Global);
  } catch (err) {
    vscode.window.showErrorMessage(`ai-acolyte: ${err.message}`);
    return;
  }
  if (deactivated) return;
  if (next) { await refreshOpenThreads(); return; }
  // An armed recompile was dropped by the setting's own listener (cancelThreadsCompile), and the
  // timer asks the switch again if it fires regardless.
  reportThreadsInstall(setOpenThreadsAll(false), false);
}

// Compile, then install what is compiled, for a person's click: the toggle turning it on, and
// Refresh. The setting's own listener may just have armed a recompile; this one covers it, so it
// is dropped rather than run a second time two seconds later.
// A compile that failed still installs what was compiled before, as the CLI's refresh does, and
// every message then says so: "ON" over an old compile reads as a fresh one (2026-10-20).
// With no compile possible, this skips the compile and the one message says why, where the failed
// spawn's warning and the install's used to be two (2026-10-20).
async function refreshOpenThreads() {
  cancelThreadsCompile();
  const { blocked } = threadsCompileTools();
  const compiled = blocked ? false : await compileThreads();
  // Turned off while this waited for its compile: the off path has removed the block, and an
  // install now would put it back with the switch off (2026-10-20).
  if (deactivated || !openThreadsEnabled()) return;
  reportThreadsInstall(setOpenThreadsAll(true, { refreshHint: THREADS_REFRESH_HINT }), true, compiled, blocked);
}

// `blocked` is why no compile could run (threadsCompileTools); the messages then say that, not
// that a compile failed.
function reportThreadsInstall(results, next, compiled = true, blocked = null) {
  const refused = results.length === 1 && results[0].refusal ? results[0] : null;
  const failed = results.filter((result) => result.error);
  const stale = next && !compiled;
  const failure = blocked ? `the compile cannot run (${blocked})` : 'the compile failed';
  if (refused && !refused.error) {
    vscode.window.showWarningMessage('ai-acolyte: open threads are on, and nothing is installed: '
      + `${stale ? failure + ', and ' : ''}${refused.reason}.`);
  } else if (failed.length) {
    vscode.window.showErrorMessage(`ai-acolyte: ${stale ? `open threads: ${failure}; ` : ''}`
      + failed.map((result) => `${result.agent}: ${result.error}`).join('; '));
  } else if (!results.length) {
    vscode.window.showWarningMessage('ai-acolyte: open threads: no agent instruction file to write.');
  } else if (next && !results.some((result) => result.on)) {
    vscode.window.showInformationMessage(stale
      ? `ai-acolyte: open threads ON — ${failure}, and the last compile lists nothing open, so no block is installed.`
      : 'ai-acolyte: open threads ON — nothing is open and MEMORY.md is within its budgets, so no block is installed until something is.');
  } else {
    vscode.window.showInformationMessage(`ai-acolyte: open threads ${next ? 'ON' : 'OFF'} — `
      + (stale ? `${failure}, so the last compile is installed: ` : '')
      + results.map((result) => result.path.replace(os.homedir(), '~')).join(', ')
      + (next ? ' (applies from each agent’s next session)' : ''));
  }
  dashboard?.refresh();
}

// The Claude memory card's guard line: the state, and whether Claude Code will run it here.
function memoryGuardCardData() {
  try {
    const status = memoryGuardStatus({ home: os.homedir(), surface: 'extension' });
    return { label: status.label, on: status.on, policy: status.policy.line, nodeMissing: status.nodeExists === false };
  } catch (err) {
    return { label: 'unreadable', on: false, policy: err.message, nodeMissing: false };
  }
}

// The Claude memory card's open-threads line. One status read; `declared` and `listed` come from
// the push's memory report (memoryLint.js threadOf, recall.py's reading), so the card can say how
// many would be listed before anything is compiled.
function threadsCardData(precomputed = null) {
  try {
    const enabled = !!openThreadsEnabled();
    const states = openThreadsStatusAll();
    let report = null;
    try { report = (precomputed || memoryReport()).report; } catch { /* the line still draws */ }
    const declared = report?.threadDeclared ?? null;
    const listed = report?.threadListed ?? null;
    if (!states.length) return { enabled, none: true, declared, listed };
    const first = states[0];
    const home = (text) => String(text).replace(os.homedir(), '~');
    const { blocked } = threadsCompileTools();
    // Every install skips an unreadable target, so "current" is about the others, and the line
    // names the skipped one with its reason (2026-10-20).
    const readable = states.filter((state) => state.readable);
    return {
      enabled,
      none: false,
      compile: first.compile,
      count: first.threads,
      index: states.find((state) => state.index)?.index || null,
      installed: states.filter((state) => state.on).map((state) => state.agent),
      current: readable.every((state) => (state.wanted ? state.on && state.current : !state.on)),
      // Whether the card offers Refresh: the toggle's own predicate.
      refresh: threadsNeedRefresh(states, blocked),
      unreadable: states.filter((state) => !state.readable).map((state) => home(state.error || `cannot read ${state.path}`)),
      // Why no compile can run here, said on the line once instead of in a log line per burst.
      unavailable: blocked ? home(blocked) : null,
      reason: first.reason,
      declared,
      listed,
    };
  } catch {
    return null;
  }
}

// `precomputed` is the same optional memoryReport() result memoryCardData takes —
// this card needs exactly one integer out of it, `report.gateSources`, which the
// memory card's call already computed. Defaults to a fresh call so the other
// callers are unaffected.
function gatesCardData(precomputed = null) {
  try {
    const states = gatesStatusAll();
    if (!states.length) return null;
    // Once a gate names its agents, an agent the compile gives none is not a missing install:
    // ON and PARTIAL are about the agents that have gates to install.
    const perAgent = states.some((state) => state.perAgent);
    const wanted = perAgent ? states.filter((state) => state.applicable) : states;
    return {
      on: wanted.length > 0 && wanted.every((state) => state.on),
      partial: wanted.some((state) => state.on) && !wanted.every((state) => state.on),
      current: states.every((state) => !state.on || state.current),
      readable: states.some((state) => state.readable),
      compiled: states.some((state) => state.compiled),
      count: Math.max(0, ...states.map((state) => state.gates || 0)),
      // Each agent's count, for a compile that gives the agents different gates. Null when
      // every agent gets the same, so the card keeps saying "13 gates".
      counts: perAgent ? states.map((state) => ({ agent: state.agent, count: state.gates || 0 })) : null,
      // Gate memories the compile leaves out because their `agents:` cannot be read
      // (memoryLint.js gateOf), by file name, from the same memory report as gateSources.
      excluded: (() => {
        try { return ((precomputed || memoryReport()).report?.gateExcluded || []).map((entry) => ({ ...entry })); }
        catch { return []; }
      })(),
      // Retired gate memories (scope: retired, from the gates panel or `--gates retire`), with the
      // agents a restore returns each to: memoryLint.js gateEntryOf, the reading the count above
      // uses, over the same report. Its store is the one the panel lists and edits, because every
      // gate step pins it (gatesRunner), so the card and the panel describe the same memories.
      retired: (() => {
        try {
          return ((precomputed || memoryReport()).report?.gateRetired || [])
            .map((entry) => ({ file: entry.file, agents: [...entry.agents] }));
        } catch { return []; }
      })(),
      // Whether compiling could produce anything at all, so the card can decline
      // to offer an action that cannot succeed. Undefined when the memory report
      // is unavailable, which renderGates treats as "unknown, so still offer it"
      // rather than as zero.
      //
      // The try/catch is load-bearing and stays even with a value passed in: the
      // distinction between `undefined` ("unknown, still offer") and `0`
      // ("decline") is the card's whole contract, and a precomputed
      // `{ report: null }` yields undefined through `?.` naturally. What must NOT
      // happen is a throw escaping to the outer catch below, which returns null
      // and loses the entire card rather than one field.
      gateSources: (() => {
        try { return (precomputed || memoryReport()).report?.gateSources; } catch { return undefined; }
      })(),
      // Gate memories in the OTHER stores, which never compile (memoryLint.js otherStoreGates,
      // the maintainer's decision of 2026-10-14). `dir` is the store compileGates pins as
      // RECALL_MEMORY_DIR, so this follows memory.dir when it is set and the largest store
      // when it is not, and cannot change which store compiles. Null when there is no
      // compile store to compare against, or the census fails: one line lost, not the card.
      otherStores: (() => {
        try {
          const memory = precomputed || memoryReport();
          if (!memory?.dir || !memory.report) return null;
          return otherStoreGates(memory.dir, memory.report.gateBodies || []);
        } catch { return null; }
      })(),
      agents: states.filter((state) => state.on).map((state) => state.agent),
      targets: (wanted.length ? wanted : states).map((state) => state.agent),
      errors: states.filter((state) => state.error).map((state) => state.agent + ': ' + state.error),
      path: states.map((state) => state.path.replace(os.homedir(), '~')).join(', '),
    };
  } catch {
    return null;
  }
}

// One removal path, shared by the dashboard's ✕ and the QuickPick below, so the
// two can never diverge on the ordering that makes a prune stick.
function removeAllowEntry(perm) {
  if (!perm) return false;
  const settings = readSettings();
  if (!settings) return false;
  const allow = (settings.permissions?.allow ?? []).filter((p) => p !== perm);
  try {
    // Settings FIRST, backup second. The prune does have to leave the high-water
    // mark — otherwise the entry returns on the next restore and the policy guard
    // reports it as missing forever — but doing that first meant betting the
    // backup on a write that routinely fails: writeAllow throws
    // SETTINGS_UNREADABLE_CODE whenever it lands inside one of the in-place
    // rewrites Claude Code performs on every approval, /model and /effort. The
    // entry then stayed live in settings.json while its only copy was gone from
    // the backup, so a later wipe could not bring it back — the one unrecoverable
    // outcome, traded for a recoverable one (a stale backup entry the guard
    // offers to re-assert or forget).
    writeAllow(settings, allow);
    // ALLOW only. This function removes an allow entry and nothing else, so a
    // deny rule that happens to spell the same permission must survive it.
    forgetFromBackup({ allow: [perm] });
    lastRun = Date.now();
    vscode.window.setStatusBarMessage(`$(shield) ai-acolyte: removed ${perm}`, 4000);
    return true;
  } catch (err) {
    vscode.window.showErrorMessage(`ai-acolyte: remove failed — ${err.message}`);
    return false;
  }
}

// The no-use picker is different from an ordinary explicitly selected removal:
// the permission is offered by a count of the whole effective policy. Re-run that
// decision against writeTransform's own fresh settings read, while the cooperative
// policy-writer lock is held. Its byte compare then retries if a non-locking writer
// changes settings during the transform. The high-water backup is pruned only after
// the settings replacement actually commits.
function removeNoUseAllowEntry(perm, generation) {
  if (!perm) return { removed: false, stale: true };
  try {
    let write;
    getPolicyLock().locked(() => {
      write = settingsWriter.writeTransform((latest) => {
        if (!isCurrentActivation(generation) ||
            !ruleUsageNoUseEligible(perm, latest)) {
          return { changed: false, settings: latest, stale: true };
        }
        const permissions = latest.permissions;
        const allow = permissions.allow.filter((entry) => entry !== perm);
        if (allow.length === permissions.allow.length) {
          return { changed: false, settings: latest, stale: true };
        }
        const settings = { ...latest, permissions: { ...permissions, allow } };
        return { changed: true, settings, allow,
          deny: Array.isArray(permissions.deny) ? permissions.deny : [] };
      });
      if (!write.wrote) return;
      backupPolicy(write.result.allow, write.result.deny);
      forgetFromBackup({ allow: [perm] });
    });
    if (!write?.wrote) return { removed: false, stale: write?.result?.stale === true };
    lastRun = Date.now();
    vscode.window.setStatusBarMessage(`$(shield) ai-acolyte: removed ${perm}`, 4000);
    return { removed: true, stale: false };
  } catch (err) {
    vscode.window.showErrorMessage(`ai-acolyte: remove failed — ${err.message}`);
    return { removed: false, stale: false };
  }
}

// The whole wildcard list, with a filter box. The sidebar shows the first dozen
// and defers here, because the list is longest exactly when the tool is working:
// 404 of 423 entries on the machine this was built for, the longest 137
// characters, wrapping to three lines in a 320px column. A QuickPick is the
// right shape — full window width, fuzzy filter, keyboard-first — and it is
// already this extension's idiom for Review, derived guidance and the agent
// pickers.
async function showWildcardPicker() {
  const settings = readSettings();
  if (!settings) {
    vscode.window.showWarningMessage(
      'ai-acolyte: settings.json is missing or unreadable.');
    return;
  }
  const allow = Array.isArray(settings.permissions?.allow) ? settings.permissions.allow : [];
  // The dashboard's own classification, so the sidebar count and the picker
  // count can never disagree.
  const wildcards = allow.filter((p) => p.includes('*')).sort();
  if (!wildcards.length) {
    vscode.window.showInformationMessage(
      'ai-acolyte: no wildcard entries yet — approve some commands first.');
    return;
  }
  const pick = await vscode.window.showQuickPick(
    wildcards.map((permission) => ({
      label: permission,
      // The tool name, so typing "powershell" narrows to that half of the list.
      description: (/^([A-Za-z]+)\(/.exec(permission) || [, 'other'])[1],
    })),
    {
      title: `Tracked wildcards (${wildcards.length} of ${allow.length} allow entries)`,
      placeHolder: 'Filter by command or tool — pick one to remove it',
      matchOnDescription: true,
    });
  if (!pick) return;
  await confirmClaudePermissionRemoval(pick.label);
}

async function confirmClaudePermissionRemoval(permission, { revalidateNoUse = false } = {}) {
  const generation = activationGeneration;
  // Confirmed, unlike the sidebar's hover-revealed ✕, because Enter on a
  // filtered list is easy to mis-hit and this is NOT recoverable: the prune
  // deliberately drops the entry from the high-water-mark backup too, so
  // "Restore prunes from backup" will not bring it back.
  const choice = await vscode.window.showWarningMessage(
    permission.includes('*') ? 'Remove this wildcard?' : 'Remove this Claude permission?',
    {
      modal: true,
      detail: `${permission}\n\nIt is dropped from settings.json and from the backup, so a `
        + 'later restore will not reinstate it. Claude Code will prompt again for commands '
        + 'this covered.',
    },
    'Remove');
  if (choice !== 'Remove') return;
  // Two awaited dialogs in front of a write to settings.json AND to the
  // high-water backup, and the comment above says in as many words that the pair
  // is not recoverable. A prune that lands after teardown is the same write with
  // nobody left to report it.
  if (!isCurrentActivation(generation)) return;
  if (revalidateNoUse) {
    const result = removeNoUseAllowEntry(permission, generation);
    if (result.stale) {
      vscode.window.showWarningMessage(
        'AI Acolyte: the rule-use count changed, is out of date, or the last recount was incomplete. Nothing was removed; Count now before reviewing it again.');
    }
    if (result.removed || result.stale) dashboard?.refresh();
    return;
  }
  if (removeAllowEntry(permission)) dashboard?.refresh();
}

async function showCodexRestorePicker() {
  try {
    const inventory = await runAutoLearnWorker('codexRestoreInventory');
    if (deactivated) return;
    if (inventory.pendingApproval) {
      await vscode.window.showInformationMessage('Finish the interrupted reviewed change in Review Codex approvals first.');
      return;
    }
    if (inventory.pendingRemoval) {
      await vscode.window.showInformationMessage('Finish the interrupted removal in Show Codex rules before restoring rules.');
      return;
    }
    let request;
    if (inventory.pendingRestore) {
      const choice = await vscode.window.showWarningMessage('Finish interrupted Codex restore?',
        { modal: true, detail: 'Finish the restore you already confirmed. Changed files are preserved and will need review. Restart Codex after restoring rules.' }, 'Finish restore');
      if (choice !== 'Finish restore' || deactivated) return;
      request = { resume: true };
    } else {
      const rows = inventory.files.flatMap((file) => [
        ...(file.restore || []).map((rule) => ({ label: JSON.stringify(rule.pattern),
          description: `Codex · ${rule.decision} · missing rule`, detail: file.path, file, rule })),
        ...(!file.supported ? [{ label: file.path, description: 'Read-only', detail: file.reason }] : []),
        ...(file.suppressed || []).map((rule) => ({ label: JSON.stringify(rule.pattern), description: 'Excluded by an intentional removal', detail: file.path })),
        ...(file.conflicts || []).map((rule) => ({ label: JSON.stringify(rule.pattern), description: 'Changed rule needs review', detail: rule.reason })),
      ]);
      if (!rows.length) {
        await vscode.window.showInformationMessage('No missing Codex rules to restore.', { modal: true,
          detail: `Saved rules: ${inventory.backupPath}\nRules are saved during Auto Learn scans, grants, and inventory views.` });
        return;
      }
      const pick = await vscode.window.showQuickPick(rows, { title: 'Restore Codex rules',
        placeHolder: 'Choose a missing rule to restore; excluded or changed rules are read-only', matchOnDescription: true, matchOnDetail: true });
      if (!pick || deactivated) return;
      if (!pick.rule || !pick.file?.supported) {
        await vscode.window.showInformationMessage(pick.description, { modal: true, detail: pick.detail });
        return;
      }
      const choice = await vscode.window.showWarningMessage('Restore this Codex rule?', { modal: true,
        detail: `Prefix: ${JSON.stringify(pick.rule.pattern)}\nDecision: ${pick.rule.decision}\nFile: ${pick.file.path}\n\nThis adds the missing declaration while preserving current rules. Restart Codex to load it.` }, 'Restore');
      if (choice !== 'Restore' || deactivated) return;
      request = { path: pick.file.path, expectedHash: pick.file.beforeHash, expectedExists: pick.file.exists, ids: [pick.rule.id] };
    }
    const result = await runAutoLearnWorker('restoreCodexRules', request);
    if (deactivated) return;
    if (!result.changed || !Number.isInteger(result.restoredCount) || result.restoredCount < 1) {
      vscode.window.showWarningMessage('ai-acolyte: no Codex rule was restored. Open Restore Codex rules again to refresh it.');
      return;
    }
    vscode.window.showInformationMessage(`ai-acolyte: restored ${result.restoredCount} Codex rule${result.restoredCount === 1 ? '' : 's'}. Restart Codex to load the changed rules.`);
    dashboard?.refresh();
  } catch (error) {
    vscode.window.showErrorMessage(`ai-acolyte: Codex restore failed: ${error.message}`);
  }
}

// The Saved permissions card's two read-only diagnostic lines each open the shared
// picker filtered to their own entries: `{ filter: 'dead' }` (one-off shell approvals)
// and `{ filter: 'over-broad' }` (wildcards keyed on shell grammar, added 2026-10-13).
// One table, so the two views cannot drift in how they read the list, skip Codex or
// confirm a removal; only the entry set and the wording differ.
const SAVED_PERMISSION_FILTERS = Object.freeze({
  dead: Object.freeze({
    entries: (allow) => deadShellApprovals(allow).entries,
    description: 'Claude · allow · one-off script',
    title: 'Saved permissions · one-off shell approvals',
    placeHolder: 'Exact approvals that cover at most their own text; choose one to inspect or remove',
    empty: 'AI Acolyte: no one-off shell approvals are saved now.',
  }),
  'over-broad': Object.freeze({
    entries: (allow) => overBroadShellGrants(allow).entries,
    description: 'Claude · allow · over-broad grant',
    title: 'Saved permissions · over-broad wildcard grants',
    placeHolder: 'Wildcards keyed on shell grammar, which match more than the command they came from; choose one to inspect or remove',
    empty: 'AI Acolyte: no over-broad wildcard grants are saved now.',
  }),
  // Rules the last rule-use pass found no use for (src/rule-usage.js, 2026-10-16). "No use FOUND",
  // never "unused": a session that keeps no transcript (claude -p --no-session-persistence, the
  // SDK) and history Claude has cleaned up are both invisible to the pass.
  'no-use': Object.freeze({
    entries: (allow) => {
      const usage = ruleUsageState(allow);
      return usage.actionable ? usage.summary.noUseRules : [];
    },
    description: 'Claude · allow · no use found',
    title: 'Saved permissions · rules with no use found in your Claude transcripts',
    placeHolder: 'No transcript call used these; sessions that keep no transcript are not seen. Choose one to inspect or remove',
    empty: 'AI Acolyte: every counted rule has a use, or rule use has not been counted yet.',
  }),
});

// " · used 42×" for a Claude rule the last rule-use pass counted, "" for one it did not.
function ruleUseSuffix(permission, saved) {
  const uses = usesOf(permission, saved);
  if (uses === null) return '';
  return uses ? ` · used ${uses}×` : ' · no use found';
}

async function showSavedPermissionPicker(selection) {
  try {
    const settings = readSettingsState();
    const allow = Array.isArray(settings.settings?.permissions?.allow)
      ? settings.settings.permissions.allow.filter((entry) => typeof entry === 'string') : [];
    // The set is recomputed from THIS read, not carried from the push that drew the line:
    // the list can change while the panel is open, and a row offered for removal must be
    // one that is on disk now. Both diagnostics are memoized on the list, so an unchanged
    // list costs nothing here. Codex is skipped for a filtered view: both diagnostics are
    // about Claude's saved shell entries and have nothing to say about prefix rules.
    // Removal is the ordinary per-entry confirmation below; nothing is removed in bulk.
    // An own-property lookup, so a `filter` of `toString` or `__proto__` is no view.
    const view = Object.prototype.hasOwnProperty.call(SAVED_PERMISSION_FILTERS, selection?.filter)
      ? SAVED_PERMISSION_FILTERS[selection.filter] : null;
    const only = view ? new Set(view.entries(allow)) : null;
    // The use count rides on the unfiltered list's rows. The no-use view says it in its own
    // description, and the other two views are about the rule's shape, not its use.
    const usageState = view ? null : ruleUsageState(allow);
    const usage = usageState?.actionable ? usageState.saved : null;
    const items = allow.filter((permission) => !only || only.has(permission)).sort().map((permission) => ({
      label: permission, description: view ? view.description : `Claude · allow${ruleUseSuffix(permission, usage)}`, agent: 'claude',
    }));
    const permissions = settings.settings?.permissions;
    const claudeComplete = settings.state !== SETTINGS_UNREADABLE
      && (permissions === undefined || (permissions !== null && typeof permissions === 'object' && !Array.isArray(permissions)))
      && ['allow', 'ask', 'deny'].every((key) => permissions?.[key] === undefined
        || (Array.isArray(permissions[key]) && permissions[key].every((entry) => typeof entry === 'string')));
    if (!claudeComplete) items.push({
      label: 'Claude permissions unavailable', description: 'Claude · read-only',
      detail: 'Claude settings.json could not be fully read as permission lists. Known entries are shown; check the file and reload this list.', unavailable: true,
    });
    let inventory;
    if (!view) try {
      inventory = await runAutoLearnWorker('codexInventory');
      if (inventory.pendingApproval) items.push({
        label: 'Codex change needs attention', description: 'Codex · read-only',
        detail: 'Finish the interrupted reviewed change in Review Codex approvals first.', unavailable: true,
      });
      else items.push(...codexInventoryItems(inventory, (file) => file.replace(os.homedir(), '~'))
        .map((item) => ({ ...item, agent: 'codex' })));
    } catch (error) {
      items.push({ label: 'Codex permissions unavailable', description: 'Codex · read-only',
        detail: String(error.message || error), unavailable: true });
    }
    if (deactivated) return;
    // The list was cleared (or edited) after the dashboard drew its line. An empty
    // QuickPick reads as "the filter failed", so say what is true instead.
    if (view && !items.length) {
      vscode.window.showInformationMessage(view.empty);
      return;
    }
    // A sidebar row is a read-only hint. Re-read the inventory before reviewing
    // it so ownership, pending changes and the removal hash are current.
    let pick = selection?.agent === 'codex' && items.find((item) => item.rule
      && item.rule.path === selection.path && item.rule.start === selection.start
      && JSON.stringify(item.rule.pattern) === JSON.stringify(selection.pattern));
    if (!pick) pick = await vscode.window.showQuickPick(items, view ? {
      title: view.title, placeHolder: view.placeHolder,
      matchOnDescription: true, matchOnDetail: true,
    } : {
      title: 'Saved permissions · Claude + Codex',
      placeHolder: 'Filter by command, agent or file; choose an entry to inspect or remove',
      matchOnDescription: true, matchOnDetail: true,
    });
    if (!pick || deactivated) return;
    if (pick.unavailable) {
      await vscode.window.showInformationMessage(pick.label, { modal: true, detail: pick.detail });
    } else if (pick.agent === 'claude') {
      await confirmClaudePermissionRemoval(pick.label, { revalidateNoUse: selection?.filter === 'no-use' });
    } else {
      await inspectCodexPermission(pick, inventory);
    }
  } catch (error) {
    if (!deactivated) vscode.window.showErrorMessage(`AI Acolyte: saved permissions could not be updated: ${error.message}`);
  }
}

async function showCodexRulePicker() {
  try {
    const inventory = await runAutoLearnWorker('codexInventory');
    if (deactivated) return;
    if (inventory.pendingApproval) {
      await vscode.window.showInformationMessage('Finish the interrupted reviewed change in Review Codex approvals first.');
      return;
    }
    const displayPath = (file) => file.replace(os.homedir(), '~');
    const pick = await vscode.window.showQuickPick(codexInventoryItems(inventory, displayPath), {
      title: 'Codex rules',
      placeHolder: 'Filter by prefix or file; choose a rule to inspect or remove',
      matchOnDescription: true, matchOnDetail: true,
    });
    if (!pick || deactivated) return;
    await inspectCodexPermission(pick, inventory);
  } catch (error) {
    if (!deactivated) vscode.window.showErrorMessage(`ai-acolyte: Codex rules could not be updated: ${error.message}`);
  }
}

async function inspectCodexPermission(pick, inventory) {
    const detail = codexInventoryDetail(pick, inventory, (file) => file.replace(os.homedir(), '~'));
    if (!pick.removable && !pick.resume) {
      await vscode.window.showInformationMessage(pick.about ? 'About this Codex inventory' : 'Codex rule (read-only)',
        { modal: true, detail });
      return;
    }
    const action = pick.resume ? 'Finish removal' : 'Remove';
    const choice = await vscode.window.showWarningMessage(pick.resume ? 'Finish interrupted Codex removal?' : 'Remove this Codex allow rule?',
      { modal: true, detail }, action);
    if (choice !== action || deactivated) return;
    // The file hash and declaration id belong to the displayed inventory. The
    // worker rejects either changing while the picker or confirmation was open.
    const request = pick.resume ? { resume: true } : { rules: [{
      id: pick.rule.id, path: pick.rule.path, fileHash: pick.rule.fileHash,
    }] };
    const result = await runAutoLearnWorker('removeCodexRules', request);
    if (deactivated) return;
    if (!result.changed || !Number.isFinite(result.removedCount) || result.removedCount < 1) {
      vscode.window.showWarningMessage('ai-acolyte: no Codex rule was removed. Open the inventory again to refresh it.');
      return;
    }
    vscode.window.showInformationMessage(
      `ai-acolyte: removed ${result.removedCount} Codex allow rule${result.removedCount === 1 ? '' : 's'}. ` +
      'Current Auto Learn builds will not re-add overlapping prefixes. Restart Codex; active sessions may cache rules.');
    dashboard?.refresh();
}

// ── dashboard (Activity Bar webview) ────────────────────────────────────────────

async function choosePermissionAgent(title, claude, codex) {
  const pick = await vscode.window.showQuickPick([
    { label: 'Claude Code', description: 'Claude settings and saved permissions', agent: 'claude' },
    { label: 'Codex', description: 'Native command-prefix rules', agent: 'codex' },
  ], { title, placeHolder: 'Choose the permissions to manage' });
  if (deactivated || !pick) return;
  if (pick.agent === 'claude') return claude();
  if (pick.agent === 'codex') return codex();
}

// Short enough to read as instant, long enough to collapse a watcher pair. The
// other bounces in this file are 200ms–2s because they debounce *work*; this one
// debounces a render, so it is sized to the burst and nothing more.
const DASHBOARD_BOUNCE_MS = 60;
// A missed filesystem event must not make the passive card stale for the life of
// the window. MemoryLint's five-minute reconcile invalidates this explicitly; the
// age check is a second bounded fallback for hosts that delay that callback.
const DASHBOARD_MEMORY_REPORT_MAX_AGE_MS = 5 * 60 * 1000;

function invalidateDashboardMemoryReport() {
  dashboardMemoryReportDirty = true;
}

function resetDashboardMemoryReportCache() {
  dashboardMemoryReportCache = null;
  dashboardMemoryReportDirty = true;
}

function passiveDashboardMemoryReport() {
  const now = Date.now();
  const age = dashboardMemoryReportCache ? now - dashboardMemoryReportCache.at : Infinity;
  if (!dashboardMemoryReportDirty && dashboardMemoryReportCache && age >= 0 &&
      age < DASHBOARD_MEMORY_REPORT_MAX_AGE_MS) {
    return dashboardMemoryReportCache.value;
  }
  // A failed read is not cached. The caller keeps the card unavailable for this
  // render, and the next render retries, so a transient write/read race recovers.
  const value = memoryReport();
  dashboardMemoryReportCache = { at: now, value };
  dashboardMemoryReportDirty = false;
  return value;
}

class WildcardingViewProvider {
  static viewId = 'permissionWildcarding.dashboard';

  constructor(context) {
    this.context = context;
    this.view = null;
    this.generation = activationGeneration;
  }

  resolveWebviewView(view) {
    // A provider registered by a predecessor activation can remain callable
    // until VS Code drains that activation's subscriptions. It must not replace
    // the successor's view timer or install live routes into a retired webview.
    if (!isCurrentActivation(this.generation)) return;
    this.view = view;
    let sessionsTimer = null;
    view.webview.options = { enableScripts: true };
    view.webview.html = this._html(view.webview);

    view.webview.onDidReceiveMessage((msg) => {
      if (!isCurrentActivation(this.generation) || this.view !== view) return;
      switch (msg?.type) {
        case 'optimizePermissions': vscode.commands.executeCommand('permission-wildcarding.optimizePermissions'); break;
        case 'viewPermissions': vscode.commands.executeCommand('permission-wildcarding.viewPermissions', msg.selection); break;
        case 'restorePermissions': vscode.commands.executeCommand('permission-wildcarding.restorePermissions'); break;
        case 'importPermissions': vscode.commands.executeCommand('permission-wildcarding.importPermissions'); break;
        case 'autoLearnScan': vscode.commands.executeCommand('permission-wildcarding.autoLearnScan'); break;
        case 'autoLearnReview': vscode.commands.executeCommand('permission-wildcarding.autoLearnReview'); break;
        case 'autoLearnUndo': vscode.commands.executeCommand('permission-wildcarding.autoLearnUndo'); break;
        case 'autoLearnWhy': vscode.commands.executeCommand('permission-wildcarding.autoLearnWhy'); break;
        case 'toggleAutoLearn': vscode.commands.executeCommand('permission-wildcarding.toggleAutoLearn'); break;
        case 'rebuildRecall': vscode.commands.executeCommand('permission-wildcarding.rebuildRecall'); break;
        case 'lintMemory':   vscode.commands.executeCommand('permission-wildcarding.lintMemory'); break;
        case 'drainLocal':   vscode.commands.executeCommand('permission-wildcarding.drainLocal'); break;
        case 'toggleGuidance': vscode.commands.executeCommand('permission-wildcarding.toggleGuidance'); break;
        case 'toggleGates': vscode.commands.executeCommand('permission-wildcarding.toggleGates'); break;
        case 'toggleMemoryGuard': vscode.commands.executeCommand('permission-wildcarding.toggleMemoryGuard'); break;
        case 'manageGates': vscode.commands.executeCommand('permission-wildcarding.manageGates'); break;
        case 'toggleOpenThreads': vscode.commands.executeCommand('permission-wildcarding.toggleOpenThreads'); break;
        case 'refreshOpenThreads': vscode.commands.executeCommand('permission-wildcarding.toggleOpenThreads', { refresh: true }); break;
        // No 'showWildcards' arm since 2026-10-14: the webview lost its only sender at
        // c09daab (the shared Saved permissions picker replaced that button), and the
        // two synthetic test rows posting it directly were all that kept it alive. The
        // palette command is untouched. test/dashboard-view.test.js now checks the
        // reverse direction too: every arm here needs a postMessage of its type in the
        // webview script, so a sender removed without its route fails.
        case 'codexHook': vscode.commands.executeCommand('permission-wildcarding.codexHook'); break;
        case 'reviewCodexMcp': vscode.commands.executeCommand('permission-wildcarding.reviewCodexMcp'); break;
        case 'searchCodexMemory': vscode.commands.executeCommand('permission-wildcarding.searchCodexMemory'); break;
        case 'rebuildCodexMemory': vscode.commands.executeCommand('permission-wildcarding.rebuildCodexMemory'); break;
        case 'codexMemoryGates': vscode.commands.executeCommand('permission-wildcarding.codexMemoryGates'); break;
        case 'inspectCodexMemory': vscode.commands.executeCommand('permission-wildcarding.inspectCodexMemory'); break;
        case 'searchClaudeMemory': vscode.commands.executeCommand('permission-wildcarding.searchClaudeMemory'); break;
        case 'inspectClaudeMemory': vscode.commands.executeCommand('permission-wildcarding.inspectClaudeMemory'); break;
        case 'countRuleUse': vscode.commands.executeCommand('permission-wildcarding.countRuleUse'); break;
        case 'refresh':      this.refresh(); break;
        case 'remove':       this._remove(msg.value); break;
      }
    });

    // The view is disposed every time it is hidden — package.json declares it
    // without retainContextWhenHidden — and re-resolved on show. Without this,
    // `this.view` kept pointing at the disposed one, and `refresh()` guards only
    // on `!this.view`: every dashboard?.refresh() call site (there are dozens,
    // several of them file-watcher callbacks) would run the entire synchronous
    // work-up first — processAllowList, a MEMORY.md read per discovered store, a
    // dry-run drain per workspace folder — and only then throw on postMessage.
    // From a watcher callback that surfaces as an unhandled extension-host
    // error, and the wasted work repeated on every background event for as long
    // as the sidebar stayed collapsed.
    //
    // Identity-checked before nulling: a hide/show race can resolve the next
    // view before the previous one's disposal is delivered, and clearing
    // unconditionally would drop the live view instead of the dead one.
    view.onDidDispose(() => {
      // A quick hide/show can resolve the replacement before this late disposal
      // arrives. Only the current view owns the global minute timer; the old
      // callback must not clear the replacement's timer.
      if (this.view === view) {
        this.view = null;
        // The timer slot is shared across provider instances. A predecessor's
        // late disposal must not clear the handle installed by its successor.
        if (isCurrentActivation(this.generation) && agentSessionsTimer === sessionsTimer) {
          clearInterval(sessionsTimer);
          agentSessionsTimer = null;
        }
      }
    });

    view.onDidChangeVisibility(() => {
      if (isCurrentActivation(this.generation) && this.view === view && view.visible) this.refresh();
    });
    // The Agent sessions card's minute tick (lookForAgentSessions), for this view only. A look
    // pushes only on a change, and nothing is pushed to a hidden view (_push).
    clearInterval(agentSessionsTimer);
    sessionsTimer = setInterval(() => {
      if (isCurrentActivation(this.generation) && this.view === view && view.visible !== false) {
        lookForAgentSessions({ tick: true });
      }
    },
      AGENT_SESSIONS_TICK_MS);
    agentSessionsTimer = sessionsTimer;
    if (typeof agentSessionsTimer?.unref === 'function') agentSessionsTimer.unref();
    this.refresh();
  }

  // Ask for a push. Debounced like every other handler in this file (memBounce,
  // gatesBounce, policyBounce, localDrainBounce, autoLearnBounce): this was the
  // one that ran straight through, and it has ~35 call sites — several of them
  // watcher pairs (onDidChange + onDidCreate, or a delete beside a create) that
  // fire together, each paying for a full work-up (the push ran a quadratic
  // processAllowList until 2026-10-14; see the note where wildcardingHint was).
  refresh() {
    // Before the timer, not inside it: nothing to push means nothing to schedule,
    // and this is the guard that keeps a collapsed sidebar (the view is disposed
    // on hide) from doing the whole work-up on every background event.
    if (!isCurrentActivation(this.generation) || !this.view) return;
    clearTimeout(dashboardBounce);
    dashboardBounce = setTimeout(() => this._push(), DASHBOARD_BOUNCE_MS);
  }

  // Update only the card whose state changed. This is intentionally not debounced
  // with refresh(): an active-session minute tick is already rate-limited, and a
  // full push would synchronously rebuild every unrelated dashboard card.
  refreshSessions() {
    if (!isCurrentActivation(this.generation) || !this.view || this.view.visible === false) return;
    try {
      Promise.resolve(this.view.webview.postMessage(
        { type: 'sessions', agentSessions: agentSessionsCardData(), lastRun }
      )).catch(() => {});
    } catch { /* a disposed webview must not break session discovery */ }
  }

  // Scan start changes only the in-progress affordance. Completion takes the full
  // refresh path because the worker may have changed candidates and policy files.
  refreshAutoLearnBusy(busy = autoLearnBusy) {
    if (!isCurrentActivation(this.generation) || !this.view || this.view.visible === false) return;
    try {
      Promise.resolve(this.view.webview.postMessage(
        { type: 'autoLearnBusy', busy: busy === true }
      )).catch(() => {});
    } catch { /* scan start must reach its worker even if the view was just disposed */ }
  }

  // Push current state to the webview.
  _push() {
    // The one place a torn-down extension could still reach the dashboard: every
    // refresh() call site funnels through here.
    //
    // `visible` as well as `!this.view`, and the two cover different states. The
    // view is DISPOSED when hidden — the manifest declares it without
    // retainContextWhenHidden — and onDidDispose nulls `this.view`, so the
    // `!this.view` half already covers a closed sidebar. What it does not cover is
    // the view being collapsed within a showing container, where it stays alive
    // and merely turns invisible, and the window between a hide and its disposal
    // event being delivered. In both, the full synchronous work-up ran and posted
    // to a webview whose content had already been torn down.
    //
    // No dirty flag is needed: resolveWebviewView already installs
    // `onDidChangeVisibility(() => { if (view.visible) this.refresh(); })`, so
    // becoming visible re-pushes with fresh state.
    //
    // Scope note, because an audit oversold this one: it is NOT worth ~22 ms x 50
    // sites, because the dominant collapsed-sidebar case was already handled. It
    // is worth the one line as robustness.
    // `!== false`, not `!`. A view object with no `visible` member at all — an
    // older host, or a test double written before this guard existed — reads as
    // `undefined`, which is falsy, so `!this.view.visible` treats it as
    // permanently hidden and the dashboard silently never renders. That also
    // defeats fakeView()'s stated contract that a new dependency on the real
    // WebviewView API surfaces as a TypeError rather than a silent pass:
    // reading a missing property is not a TypeError. Only an explicit `false`
    // means hidden.
    if (!isCurrentActivation(this.generation) || !this.view || this.view.visible === false) return;
    // ONE read of settings.json per push, not two. This used to be `readSettings()` — a
    // readFileSync plus a JSON.parse — with `readSettingsState()` taking the same file
    // again for the three-state pill, eleven lines below the note explaining that
    // memoryReport() was hoisted out of this very function to stop it being computed
    // twice. readSettingsState() returns the parsed object beside the state, so reading
    // both off one call REMOVES a read rather than adding one; the same idiom is already
    // used by onManagedPolicyChanged and restoreFromBackup. Not an optimisation to defend
    // with a number — it is a deleted duplicate — and it also closes the window where
    // the two reads disagreed because Claude Code rewrote the file between them.
    //
    // The try/catch is the one that used to wrap the settingsState read alone, and it
    // still yields 'unreadable' on a throw. `settings` then stays null, which is what
    // readSettings() returned on any failure, so the work-up below is unchanged.
    // Mapping every non-present state to null matches it too: absent hands back `{}`
    // and a JSON array or scalar hands back null, and all three uses below
    // The remaining settings read (`settings?.permissions?.allow`) is
    // optional-chained and Array-guarded, so `{}`, `null` and a non-object all
    // read the same.
    let settingsState;
    let settings = null;
    try {
      const liveState = readSettingsState();
      settingsState = liveState.state;
      if (liveState.state === SETTINGS_PRESENT) settings = liveState.settings;
    } catch { settingsState = SETTINGS_UNREADABLE; }
    const allow = Array.isArray(settings?.permissions?.allow) ? settings.permissions.allow.filter((entry) => typeof entry === 'string') : [];
    const permissions = settings?.permissions;
    const validPermissionsContainer = permissions === undefined || (permissions !== null && typeof permissions === 'object' && !Array.isArray(permissions));
    const claudePermissionsComplete = settingsState !== SETTINGS_UNREADABLE && validPermissionsContainer && ['allow', 'ask', 'deny'].every((key) => {
      const entries = settings?.permissions?.[key];
      return entries === undefined || (Array.isArray(entries) && entries.every((entry) => typeof entry === 'string'));
    });
    // Counts trusted project rules too, from the CACHED trust verdict only: this
    // read never spawns (2026-10-14). Measured on v1.6.2, where it asked Codex
    // synchronously: a cold push blocked the host 1,106 ms, one after a config.toml
    // touch 980 ms, and one against a codex that never answers 31,331 ms. A miss now
    // posts the user-scope count marked `pending`, starts one off-thread refresh,
    // and the refresh's own push brings the project rules in.
    const codexSummaryConfig = autoLearnConfig();
    const codexPermissions = readCodexPermissionSummary({ ...codexRuleSetOptions(codexSummaryConfig),
      projectTrust: 'cached' });
    if (codexPermissions.pending) refreshProjectTrustForDashboard(codexSummaryConfig);
    // Saved shell approvals that are one-off scripts (src/permission-summary.js says what
    // counts and why). Off the SAME `allow` this push already read, per the note above:
    // a second readSettings() here would bring back the duplicate read it removed.
    // Memoized on the list, so a push over an unchanged list does no classification.
    // Read-only, and a diagnostic: if it ever throws, the card loses one line, not the
    // whole dashboard.
    let deadApprovals = { count: 0, total: 0, byReason: {} };
    try {
      const dead = deadShellApprovals(allow);
      deadApprovals = { count: dead.count, total: dead.total, byReason: dead.byReason };
    } catch { /* keep the empty shape: the line simply does not render */ }
    // Its sibling (2026-10-13): saved WILDCARD grants keyed on shell grammar rather than
    // a command, which match more than intended. Same single read, same memo, same
    // failure rule; each diagnostic fails alone.
    let overBroadGrants = { count: 0, total: 0, byReason: {} };
    try {
      const broad = overBroadShellGrants(allow);
      overBroadGrants = { count: broad.count, total: broad.total, byReason: broad.byReason };
    } catch { /* keep the empty shape: the line simply does not render */ }
    // How often each rule is used (countRuleUsage). The summary is pure, off the saved result and
    // this same `allow`; the list of rules with no use found stays out of the payload, and the
    // picker recomputes it from disk, as it does for the two diagnostics above. This only reads:
    // scheduleRuleUsage starts the passes.
    let ruleUsage = { counted: false };
    let sharedIncomplete = false;
    try {
      const usage = ruleUsageState(allow);
      sharedIncomplete = usage.incomplete;
      const { noUseRules, ...summary } = usage.summary;
      ruleUsage = { ...summary, fresh: usage.current, actionable: usage.actionable,
        incomplete: usage.incomplete, stale: summary.counted && (!usage.current || usage.incomplete) };
    } catch { /* keep the empty shape: the line says it has not counted */ }
    ruleUsage = { ...ruleUsage, counting: !!ruleUsageThread,
      error: ruleUsageError || (sharedIncomplete ? 'the last recount was incomplete; the previous count is kept for context' : null) };
    // The Agent sessions card: the last look's list, and a new look when that one is stale. The
    // look is async and pushes again only if the list changed (lookForAgentSessions).
    if (Date.now() - agentSessions.at > AGENT_SESSIONS_STALE_MS) lookForAgentSessions();
    const sessionsCard = agentSessionsCardData();
    // A count, not the list. The payload used to carry `wildcards`, every wildcard
    // entry sorted, on every push, and the webview never read it: the only reader
    // is the Claude total's hover title, which wants this number. `pendingWildcard`
    // (a processAllowList pass, quadratic, ~57 ms on a 423-entry list) went the same
    // way on 2026-10-14; its badge left the webview at ee46cf5.
    const wildcardCount = allow.filter((p) => p.includes('*')).length;
    // The live wildcarding pass watches Claude's settings.json; Auto Learn also
    // reads Codex history (regardless of codexScope, which only gates rule writes).
    // Name Codex in the status card whenever both are true, so the flagship line
    // isn't Claude-only for a cross-agent tool.
    const autoLearn = autoLearnCardData();
    const codexWatching = !!autoLearn.enabled && fs.existsSync(CODEX_SESSIONS_DIR);
    // One memory report for the whole push, hoisted for the same reason autoLearn
    // above it is: two cards need it and it is not cheap. memoryCardData consumes
    // conf plus six report fields; gatesCardData needs the single integer
    // report.gateSources, which this call has already computed. Saves roughly
    // 3-5 ms and 25-35 fs syscalls per refresh — a range because the cost scales
    // with the memory corpus; see the note on memoryCardData.
    //
    // On a throw, fall back to the SHAPE both builders already read as "no card"
    // rather than to null. Passing null would make each builder take its
    // fresh-call default and throw again — three calls on the error path instead
    // of the two we started with. This shape is also exactly what every test stub
    // for memoryReport returns, so the failure path is the path already covered.
    let memory;
    // settingsState is read at the top of this function, off the same
    // readSettingsState() call that supplies `settings`. See the note there.
    try { memory = passiveDashboardMemoryReport(); }
    catch { memory = { conf: {}, dir: null, report: null }; }
    this.view.webview.postMessage({
      type: 'data',
      // Three states, not existsSync. A corrupt or mid-write settings.json EXISTS, so the
      // pill read a green "Active" while every writer was throwing SETTINGS_UNREADABLE.
      // readSettingsState was built for exactly this distinction. The boolean `active`
      // that sat beside it was dropped 2026-10-14: the webview reads settingsState (and
      // claudePermissionsComplete) and nothing read `active`, so its one test asserted a
      // field no pixel depended on. That test now asserts the rendered status instead.
      settingsState,
      settingsPath: SETTINGS.replace(os.homedir(), '~'),
      version: extensionVersion(),
      codexWatching,
      total: allow.length,
      claudePermissionsComplete,
      codexPermissions,
      savedPermissions: [
        ...allow.map((permission) => ({ agent: 'claude', label: permission, value: permission })),
        ...codexPermissions.allowRules.map((rule) => ({ agent: 'codex', label: JSON.stringify(rule.pattern), ...rule })),
      ],
      deadApprovals,
      overBroadGrants,
      ruleUsage,
      agentSessions: sessionsCard,
      wildcardCount,
      specificCount: allow.length - wildcardCount,
      backupCount: backupCount(),
      lastRun,
      autoLearn,
      memory: memoryCardData(memory),
      memoryGuard: memoryGuardCardData(),
      // The Claude memory card's version line, the counterpart of the Codex card's CLI line
      // (2026-10-19). defaultBinary is a directory look, 0.8 ms on the development box.
      claudeCodeVersion: (() => {
        try { const found = findClaudeCodeBinary(os.homedir()); return found?.version ? found.version.join('.') : null; }
        catch { return null; }
      })(),
      codexMemory: {
        ...codexFeatureStatus({ home: os.homedir(), codexHome: CODEX_HOME_DIR }),
        // The CPU model Codex search ranks with: the same Python and model as Claude's
        // (codexRecallOptions), so the same status. And how many passages its index holds.
        llm: recallStatus().state,
        embedded: codexRecallIndexCount({ home: os.homedir(), codexHome: CODEX_HOME_DIR }),
        lintEnabled: memoryConf().enabled !== false,
        issues: codexMemoryReport?.diagnostics?.length || 0,
        error: codexMemoryReport?.error || codexMemoryReport?.watchError || null,
        // Codex's consolidation job, from the same worker report (src/codex-consolidation.js):
        // one line, a warning only while the job is failing. Pure, so free on every push.
        consolidation: codexMemoryReport?.consolidation ? describeConsolidation(codexMemoryReport.consolidation) : null,
        gates: codexMemoryGatesUi?.status(),
        // Which codex-cli the configured executable is, against the tested
        // window. INFORMATION ONLY (src/codex-version.js): cached per binary,
        // probed in the background, never a reason for a warning badge. No
        // Codex home, no probe: a Claude-only machine gets no Codex line and
        // spawns nothing.
        // `onSettled` (2026-10-14): the probe this push started asks for one push
        // when it has an answer, so a quiet window does not show a blank line until
        // something unrelated refreshes it. Generation-checked, like every late
        // continuation here, so a predecessor's probe cannot push to a successor.
        cli: fs.existsSync(CODEX_HOME_DIR) ? dashboardCodexVersion({ executable: codexSummaryConfig.codexExecutable,
          track: trackChild, offThread: true, onSettled: settledFor(activationGeneration) }) : null,
      },
      local: localCardData(),
      guidance: guidanceCardData(),
      gates: gatesCardData(memory),
      // The Claude memory card's open-threads line (2026-10-19), from the same memory report.
      threads: threadsCardData(memory),
    });
  }

  // Remove a single permission entry (the per-row prune button).
  _remove(perm) {
    removeAllowEntry(perm);
    this.refresh();
  }

  _html(webview) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const csp = [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground);
         padding: 10px 12px; font-size: 13px; }
  .card { background: var(--vscode-editorWidget-background, rgba(127,127,127,0.08));
          border: 1px solid var(--vscode-widget-border, transparent);
          border-radius: 6px; padding: 10px 12px; margin-bottom: 10px; }
  .status { display: flex; align-items: center; gap: 8px; font-weight: 600; }
  /* Quiet and pushed to the right, so it answers "which build am I looking at"
     without competing with the state it sits beside. */
  .ver { margin-left: auto; font-weight: 400; font-size: 11px;
         color: var(--vscode-descriptionForeground); }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--vscode-charts-green, #3fb950);
         box-shadow: 0 0 6px var(--vscode-charts-green, #3fb950); flex: 0 0 auto; }
  .dot.idle { background: var(--vscode-charts-yellow, #d29922); box-shadow: 0 0 6px var(--vscode-charts-yellow, #d29922); }
  .dot.on { background: var(--vscode-charts-red, #f85149); box-shadow: 0 0 6px var(--vscode-charts-red, #f85149); }
  .dot.blocked { background: var(--vscode-charts-red, #f85149); box-shadow: 0 0 6px var(--vscode-charts-red, #f85149); }
  button.managed-action { width: 100%; padding: 7px; border-radius: 5px; cursor: pointer; margin-top: 8px;
          font-size: 12px; font-weight: 600;
          border: 1px solid var(--vscode-button-border, var(--vscode-widget-border, transparent));
          background: var(--vscode-button-secondaryBackground, transparent);
          color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); }
  button.managed-action.on { background: var(--vscode-charts-red, #f85149); color: #fff; border-color: transparent; }
  /* Guidance ON is the resting state. Quiet the remove action so it does not
     read as the card's primary call to action. */
  button.managed-action.managed, button.managed-action.managed.on {
    background: transparent; color: var(--vscode-descriptionForeground);
    border-color: var(--vscode-panel-border); font-weight: 400;
  }
  button.managed-action.managed:hover:not(:disabled) {
    color: var(--vscode-foreground); border-color: var(--vscode-focusBorder);
  }
  button.managed-action:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground)); }
  button.managed-action.on:hover { filter: brightness(1.1); }
  button.managed-action:disabled { opacity: 0.5; cursor: not-allowed; }
  button.managed-action:disabled:hover { background: var(--vscode-button-secondaryBackground, transparent); filter: none; }
  .muted { color: var(--vscode-descriptionForeground); font-size: 11px; }
  .sub { margin-top: 4px; }
  .stats { display: flex; gap: 10px; }
  .stat { flex: 1; text-align: center; }
  .stat .n { font-size: 22px; font-weight: 700; line-height: 1.1; }
  .stat .l { font-size: 10px; text-transform: uppercase; letter-spacing: .04em;
             color: var(--vscode-descriptionForeground); }
  button.run { width: 100%; padding: 7px; border: none; border-radius: 5px; cursor: pointer;
          font-size: 13px; font-weight: 600; margin-bottom: 6px;
          background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button.run:hover { background: var(--vscode-button-hoverBackground); }
  button.restore { width: 100%; padding: 6px; border-radius: 5px; cursor: pointer;
          font-size: 12px; margin-bottom: 12px;
          border: 1px solid var(--vscode-button-border, var(--vscode-widget-border, transparent));
          background: var(--vscode-button-secondaryBackground, transparent);
          color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); }
  button.restore:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground)); }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 6px; padding: 4px 6px; border-radius: 4px; }
  li:hover { background: var(--vscode-list-hoverBackground); }
  li code { font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
            flex: 1 1 auto; min-width: 0; word-break: break-all; }
  li .agent { flex: 0 0 auto; font-size: 10px; color: var(--vscode-descriptionForeground);
              border: 1px solid var(--vscode-widget-border, #555); border-radius: 3px; padding: 1px 4px; }
  li .inspect { flex: 0 0 auto; border: none; background: transparent; cursor: pointer;
                color: var(--vscode-textLink-foreground); padding: 2px 5px; }
  li .x { flex: 0 0 auto; cursor: pointer; border: none; background: transparent;
          color: var(--vscode-descriptionForeground); font-size: 14px; line-height: 1;
          padding: 2px 5px; border-radius: 4px; visibility: hidden; }
  li:hover .x { visibility: visible; }
  li .x:hover { background: var(--vscode-toolbar-hoverBackground); color: var(--vscode-errorForeground); }
  .empty { color: var(--vscode-descriptionForeground); font-style: italic; padding: 6px; }
  li.more { color: var(--vscode-textLink-foreground); cursor: pointer; font-size: 11px;
            padding: 6px; }
  li.more:hover { text-decoration: underline; }
  /* Agent sessions: two lines, the badge and folder name, then what the transcript says, muted,
     under the name. One flex row let the details refuse to shrink and squeezed the name to a
     character wide in a narrow sidebar (reported 2026-10-19). */
  li.session { display: grid; grid-template-columns: auto minmax(0, 1fr); column-gap: 6px; row-gap: 2px; }
  li.session .when { grid-column: 2; font-size: 11px; color: var(--vscode-descriptionForeground); }
  #memDir { word-break: break-all; }
  .memissues { margin: 8px 2px 6px; font-size: 11px; }
  .memlink { color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: none; }
  .memlink:hover { text-decoration: underline; }
  /* The one-off approvals line: muted like a note, not tinted like a warning, because
     a false positive would invite deleting an approval that still works. A button so
     it is reachable by keyboard; [hidden] restated because display:block beats the
     attribute. */
  button.deadnote { display: block; width: 100%; margin: 2px 2px 8px; padding: 0; border: none;
                    background: transparent; text-align: left; cursor: pointer; font: inherit;
                    font-size: 11px; color: var(--vscode-descriptionForeground); }
  button.deadnote:hover { color: var(--vscode-textLink-foreground); text-decoration: underline; }
  button.deadnote:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
  button.deadnote[hidden] { display: none; }
  .buttonrow { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 8px; }
  .buttonrow button { margin: 0; }

  /* ── layout: one hero, everything else a stateful row ──────────────────────
     Exactly one card keeps card chrome, and every secondary feature becomes a
     single collapsed row whose
     CURRENT STATE is on the right-hand side — the point being that you never
     expand a row just to find out where it stands. */
  .hero { background: var(--vscode-editorWidget-background, rgba(127,127,127,0.08));
          border: 1px solid var(--vscode-widget-border, transparent);
          border-radius: 6px; padding: 12px; margin-bottom: 4px; }
  .heronum { text-align: center; font-size: 30px; font-weight: 700; line-height: 1.05;
             margin: 10px 0 2px; }
  .heronum small { font-size: 13px; font-weight: 400; color: var(--vscode-descriptionForeground); }
  .herosub { text-align: center; font-size: 11px; color: var(--vscode-descriptionForeground);
             margin-bottom: 12px; }
  .hero button.run { margin-bottom: 0; }

  /* Group labels between the rows (1.8.1, the user's layout): what the rows under each are about,
     muted so they organise the panel without competing with the rows' own names. */
  .rowgroup { margin: 14px 2px 4px; font-size: 10px; font-weight: 600; letter-spacing: 0.06em;
              text-transform: uppercase; color: var(--vscode-descriptionForeground); }
  .row { border-top: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.25)); }
  .row:last-of-type { border-bottom: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.25)); }
  .rowhead { display: flex; align-items: center; gap: 8px; padding: 8px 2px;
             cursor: pointer; user-select: none; }
  button.rowhead { width: 100%; border: none; background: transparent;
                   color: inherit; font: inherit; text-align: left; }
  button.rowhead:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .rowhead:hover .rowname { color: var(--vscode-textLink-foreground); }
  /* An identity glyph, not a status colour. The state itself is the text on the
     right, so a collapsed row never communicates by hue alone — which the eleven
     glowing dots this replaces did, on a red/green axis. */
  .glyph { flex: 0 0 auto; width: 1.1em; text-align: center; font-size: 11px;
           color: var(--vscode-descriptionForeground); }
  .chev { flex: 0 0 auto; width: .8em; font-size: 9px; color: var(--vscode-descriptionForeground); }
  .rowname { font-weight: 600; flex: 1 1 auto; }
  .rowstate { flex: 0 0 auto; font-size: 11px; color: var(--vscode-descriptionForeground);
              text-align: right; }
  .rowstate.warn { color: var(--vscode-charts-yellow, #d29922); }
  .rowstate.hot  { color: var(--vscode-charts-red, #f85149); font-weight: 600; }
  .rowbody { padding: 0 2px 10px 2.1em; }
  .rowbody[hidden] { display: none; }
  #bodyPermissionTools:not([hidden]) { display: grid; gap: 6px; }
  #bodyPermissionTools button.restore { margin: 0; }
  /* The card markup inside a row keeps its ids and its JS untouched, and simply
     stops drawing itself as a card. */
  .row .card { background: none; border: none; border-radius: 0; padding: 0; margin: 0 0 8px; }
  .row .card:last-child { margin-bottom: 0; }
  /* The glow was 6px on every one of eleven dots. Kept as a plain 8px pip. */
  .dot { box-shadow: none; width: 8px; height: 8px; }
  .row .status { font-weight: 400; font-size: 12px; }
  #autoLearnCard > .status { display: none; }
</style>
</head>
<body>
  <div class="hero">
    <div class="status"><span id="dot" class="dot"></span><span id="statusText">Permissions</span><span id="version" class="ver"></span></div>
    <div class="muted sub" id="watching">watching settings.json</div>

    <div class="heronum"><span id="total">–</span> <small>saved allow rules</small></div>
    <div class="herosub">
      <span id="claudeTotal">–</span> Claude · <span id="codexTotal">–</span> Codex
    </div>
    <div class="muted" id="permissionCoverage"></div>

    <button class="run" id="runNow" title="Optimize Claude permissions, then review wider Codex command prefixes">⟳  Optimize permissions</button>
    <div class="muted sub">Claude wildcards + reviewed Codex prefixes</div>
    <div class="muted sub" id="lastRun"></div>
    <div class="muted" id="backup"></div>
  </div>

  <div class="rowgroup">Activity</div>

  <section class="row">
    <div class="rowhead" data-row="sessions">
      <span class="chev">▸</span><span class="glyph">◷</span>
      <span class="rowname">Agent sessions</span><span class="rowstate" id="stSessions"></span>
    </div>
    <div class="rowbody" id="bodySessions" hidden>
      <div class="muted sub" id="sessionsSub"></div>
      <ul id="sessionsList"></ul>
    </div>
  </section>

  <section class="row">
    <div class="rowhead" data-row="autoLearn">
      <span class="chev">▸</span><span class="glyph">✳</span>
      <span class="rowname">Auto Learn</span><span class="rowstate" id="stAutoLearn"></span>
    </div>
    <div class="rowbody" id="bodyAutoLearn" hidden>
      <div class="card" id="autoLearnCard">
        <div class="status"><span id="aldot" class="dot idle"></span><span id="altext">Auto Learn</span></div>
        <div class="muted sub" id="alsub">loading cross-agent history state…</div>
        <div class="stats" style="margin-top:8px">
          <div class="stat"><div class="n" id="alsafe">–</div><div class="l">safe</div></div>
          <div class="stat"><div class="n" id="alreview">–</div><div class="l">review</div></div>
          <div class="stat"><div class="n" id="alobserve">–</div><div class="l">observing</div></div>
        </div>
        <div class="memissues" id="alScanHealth"></div>
        <div class="buttonrow">
          <button class="restore" id="alScan">Scan now</button>
          <button class="restore" id="alReview">Review</button>
          <button class="restore" id="alUndo">Undo</button>
          <button class="restore" id="alWhy">Why prompt?</button>
          <button class="restore" id="alToggle">Turn off</button>
        </div>
      </div>
    </div>
  </section>

  <div class="rowgroup">Memory &amp; instructions</div>

  <section class="row" id="memCard" style="display:none">
    <div class="rowhead" data-row="memory">
      <span class="chev">▸</span><span class="glyph">◈</span>
      <span class="rowname">Claude memory</span><span class="rowstate" id="stMemory"></span>
    </div>
    <div class="rowbody" id="bodyMemory" hidden>
      <div class="card">
        <div class="status"><span id="llmDot" class="dot idle"></span><span id="llmText">CPU LLM</span></div>
        <div class="muted sub" id="memDir"></div>
        <div class="stats" style="margin-top:8px">
          <div class="stat"><div class="n" id="memTok">–</div><div class="l">tok/session</div></div>
          <div class="stat"><div class="n" id="memFiles">–</div><div class="l">files</div></div>
          <div class="stat"><div class="n" id="memEmb">–</div><div class="l">embedded</div></div>
          <div class="stat"><div class="n" id="memLines">–</div><div class="l" id="memLinesLabel">lines</div></div>
        </div>
        <div class="memissues" id="memIssues"></div>
        <button class="restore" id="searchClaudeMemory">Search Claude memory…</button>
        <button class="restore" id="rebuild" title="Force a full CPU re-embed of the memory dir (recall.py --rebuild)">⟳  Rebuild Claude recall index</button>
        <button class="restore" id="inspectClaudeMemory">Inspect memory sources…</button>
        <div class="muted sub" id="claudeMemoryGatesStatus"></div>
        <button class="managed-action" id="claudeMemoryGates">Review memory gates…</button>
        <div class="muted sub" id="memoryGuardStatus"></div>
        <button class="managed-action" id="memoryGuardBtn" title="A PreToolUse hook that refuses an edit after which MEMORY.md ends past a budget and is worse than before">Turn on MEMORY.md guard</button>
        <div class="muted sub" id="claudeMemoryThreadsStatus"></div>
        <div class="sub" id="claudeMemoryThreadsIndex" hidden></div>
        <button class="managed-action" id="claudeMemoryThreads" title="The open-threads block: every memory whose status: is still open, in CLAUDE.md and AGENTS.md">Turn on open threads</button>
        <button class="managed-action" id="claudeMemoryThreadsRefresh" hidden title="Compile the open threads and install them, leaving the setting on">Refresh open threads</button>
        <div class="muted sub" id="claudeCodeVersion"></div>
      </div>
    </div>
  </section>

  <section class="row" id="codexMemoryCard">
    <div class="rowhead" data-row="codexMemory">
      <span class="chev">▸</span><span class="glyph">◈</span>
      <span class="rowname">Codex memory</span><span class="rowstate" id="stCodexMemory"></span>
    </div>
    <div class="rowbody" id="bodyCodexMemory" hidden>
      <div class="card">
        <div class="status"><span id="codexLlmDot" class="dot idle"></span><span id="codexLlmText">CPU LLM</span></div>
        <div class="muted sub" id="codexMemoryDir"></div>
        <div class="stats" style="margin-top:8px">
          <div class="stat"><div class="n" id="codexMemTok">–</div><div class="l">tok/session</div></div>
          <div class="stat"><div class="n" id="codexMemFiles">–</div><div class="l">files</div></div>
          <div class="stat"><div class="n" id="codexMemEmb">–</div><div class="l">embedded</div></div>
          <div class="stat"><div class="n" id="codexMemLines">–</div><div class="l">summary lines</div></div>
        </div>
        <div class="memissues" id="codexMemIssues"></div>
        <div class="muted sub" id="codexConsolidation"></div>
        <div class="muted sub" id="codexMemoryStatus"></div>
        <button class="restore" id="searchCodexMemory">Search Codex memory…</button>
        <button class="restore" id="rebuildCodexMemory">Rebuild Codex recall index…</button>
        <button class="restore" id="inspectCodexMemory">Inspect memory sources…</button>
        <div class="muted sub" id="codexMemoryGatesStatus"></div>
        <button class="managed-action" id="codexMemoryGates">Review native memory gates…</button>
        <div class="muted sub" id="codexCliVersion"></div>
      </div>
    </div>
  </section>

  <section class="row" id="gatesCard" style="display:none">
    <div class="rowhead" data-row="gates">
      <span class="chev">▸</span><span class="glyph">▣</span>
      <span class="rowname">Memory gates</span><span class="rowstate" id="stGates"></span>
    </div>
    <div class="rowbody" id="bodyGates" hidden>
      <div class="card">
        <div class="status"><span id="mgdot" class="dot idle"></span><span id="mgtext">Memory gates</span></div>
        <div class="muted sub" id="mgsub"></div>
        <div class="muted sub" id="mgother" hidden></div>
        <div class="muted sub" id="mgexcluded" hidden></div>
        <button class="managed-action" id="gatesBtn">Compile and add</button>
        <button class="managed-action" id="manageGatesBtn" title="Retire or restore one gate at a time, in the store that compiles">Manage gates…</button>
      </div>
    </div>
  </section>

  <section class="row" id="guidanceCard" style="display:none">
    <div class="rowhead" data-row="guidance">
      <span class="chev">▸</span><span class="glyph">▣</span>
      <span class="rowname">Shell-style guidance</span><span class="rowstate" id="stGuidance"></span>
    </div>
    <div class="rowbody" id="bodyGuidance" hidden>
      <div class="card">
        <div class="status"><span id="gddot" class="dot idle"></span><span id="gdtext">Shell-style guidance</span></div>
        <div class="muted sub" id="gdsub"></div>
        <button class="managed-action" id="guidanceBtn">Add to ~/.claude/CLAUDE.md</button>
      </div>
    </div>
  </section>

  <div class="rowgroup">Permissions</div>

  <section class="row" id="localCard" style="display:none">
    <div class="rowhead" data-row="local">
      <span class="chev">▸</span><span class="glyph">▤</span>
      <span class="rowname">Project-local</span><span class="rowstate" id="stLocal"></span>
    </div>
    <div class="rowbody" id="bodyLocal" hidden>
    <div class="card">
    <div class="status"><span id="locdot" class="dot idle"></span><span id="loctext">Project-local approvals</span></div>
    <div class="muted sub" id="locsub"></div>
    <div class="stats" style="margin-top:8px">
      <div class="stat"><div class="n" id="locpromote">–</div><div class="l">promote</div></div>
      <div class="stat"><div class="n" id="locprune">–</div><div class="l">redundant</div></div>
      <div class="stat"><div class="n" id="lockept">–</div><div class="l">project-only</div></div>
    </div>
    <button class="restore" id="drainLocal" title="Promote portable local approvals to user scope, then drop the ones user scope covers">⤴  Drain into user scope</button>
    </div>
    </div>
  </section>

  <section class="row">
    <button type="button" class="rowhead" id="permissionToolsToggle" data-row="permissionTools"
            aria-controls="bodyPermissionTools" aria-expanded="false">
      <span class="chev" aria-hidden="true">▸</span><span class="glyph" aria-hidden="true">⚙</span>
      <span class="rowname">Permission tools</span>
    </button>
    <div class="rowbody" id="bodyPermissionTools" hidden>
      <button class="restore" id="permissionsView">View / remove permissions…</button>
      <button class="restore" id="permissionsRestore">Restore permissions…</button>
      <button class="restore" id="permissionsImport">Import project permissions…</button>
      <button class="restore" id="codexHook">Configure Codex after-turn learning…</button>
      <button class="restore" id="reviewCodexMcp">Review Codex MCP approvals…</button>
    </div>
  </section>

  <section class="row">
    <div class="rowhead" data-row="list" title="Click to collapse / expand">
      <span class="chev">▸</span><span class="glyph">✱</span>
      <span class="rowname">Saved permissions</span><span class="rowstate" id="wcount"></span>
    </div>
    <div class="rowbody" id="bodyList" hidden>
      <button type="button" class="deadnote" id="deadApprovals" hidden></button>
      <button type="button" class="deadnote" id="overBroadGrants" hidden></button>
      <button type="button" class="deadnote" id="ruleUsage" hidden></button>
      <ul id="list"></ul>
    </div>
  </section>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);

  // Which disclosure rows are open, persisted across reloads. Everything starts
  // CLOSED deliberately: the collapsed summary on the right of each row already
  // answers "where does this stand?", so opening a row is for acting on it, not
  // for reading it. That is the whole reason the summaries exist.
  // Enough to see the shape of the list without it becoming the panel.
  const LIST_CAP = 12;

  const st = vscode.getState() || {};
  const openRows = new Set(Array.isArray(st.open) ? st.open : []);
  const bodyFor = (key) => $('body' + key.charAt(0).toUpperCase() + key.slice(1));

  function applyRows() {
    for (const head of document.querySelectorAll('.rowhead')) {
      const key = head.dataset.row;
      if (!key) continue;
      const isOpen = openRows.has(key);
      const body = bodyFor(key);
      if (body) body.hidden = !isOpen;
      if (head.hasAttribute('aria-expanded')) head.setAttribute('aria-expanded', String(isOpen));
      const chev = head.querySelector('.chev');
      if (chev) chev.textContent = isOpen ? '▾' : '▸';
    }
  }

  for (const head of document.querySelectorAll('.rowhead')) {
    head.addEventListener('click', () => {
      const key = head.dataset.row;
      if (!key) return;
      if (openRows.has(key)) openRows.delete(key); else openRows.add(key);
      vscode.setState({ open: [...openRows] });
      applyRows();
    });
  }

  // The collapsed state of every row. Each is a short phrase, never a bare
  // colour: eleven glowing red/green dots used to be the only signal, which is
  // unreadable for the ~8% of men with a red-green deficiency and ambiguous for
  // everyone else ('is yellow bad?'). The hot/warn tones tint a phrase that is
  // already legible on its own.
  function setState(id, text, tone) {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = 'rowstate' + (tone ? ' ' + tone : '');
  }

  // Each agent's gate count, as 'Claude 13 · Codex 14', when a gate names its agents and so
  // the agents get different gates; '' when every agent gets the same, which reads as a number.
  function gateCountsText(g) {
    if (!g || !g.counts || !g.counts.length) return '';
    return g.counts.map((entry) => entry.agent.charAt(0).toUpperCase() + entry.agent.slice(1)
      + ' ' + entry.count).join(' · ');
  }

  function renderRowStates(d) {
    const a = d.autoLearn || {};
    const counts = a.counts || {};
    // Off is a choice, not trouble, so no tint; the phrase names the card's button that undoes it.
    if (a.busy) setState('stAutoLearn', 'scanning…');
    else if (!a.enabled) setState('stAutoLearn', 'disabled · Turn on');
    else if (a.error) setState('stAutoLearn', 'error', 'hot');
    else {
      // BOTH, not one or the other. Trouble used to sit ABOVE the counts in this
      // chain, on the argument that "3 to review" over a scan that could not read
      // the corpus asserts a number it cannot support. The argument is right and
      // the remedy was wrong: suppressing the count does not make the reader
      // better informed, it makes the one actionable thing on the row disappear
      // — and while a trouble condition was permanent, it disappeared
      // permanently, with no way for the user to get it back.
      //
      // The caveat is what the reader needed, so the caveat is APPENDED. The
      // count keeps its place and 'scan degraded' qualifies it, which is the
      // honest form of the same warning and the form the card body already used.
      //
      // No backtick anywhere in this comment, for the reason stated in
      // scanTrouble below: this whole block lives inside the webview template
      // literal and one backtick would end the string.
      //
      // No "N safe to apply" rank (2026-10-14). It fired for auto-safe families an
      // allow rule already covers, which Review hides and no button on this card can
      // act on, so the row promised work the Review button then could not show. The
      // safe count is now the auto-safe part of what Review shows, never above the
      // review count, so "N to review" already says it.
      const degraded = scanTrouble(a.scan).length ? 'scan degraded' : '';
      const headline = counts.review ? counts.review + ' to review'
        : degraded ? '' : String(a.mode || 'recommend');
      const text = [headline, degraded].filter(Boolean).join(' · ');
      setState('stAutoLearn', text, (degraded || counts.review) ? 'warn' : null);
    }

    const g = d.guidance || {};
    setState('stGuidance', g.partial ? 'partially installed'
      : !g.on ? 'not installed' : (g.current ? 'on' : 'older wording'),
      g.partial || (g.on && !g.current) ? 'warn' : null);

    const gt = d.gates || {};
    const gtCount = gateCountsText(gt) || gt.count;
    setState('stGates', !gt.compiled ? 'nothing compiled'
      : gt.partial ? gtCount + ' partially installed'
        : !gt.on ? gtCount + ' waiting'
          : (gt.current ? gtCount + ' active' : 'stale — refresh'),
      !gt.compiled ? null : (!gt.on || !gt.current ? 'warn' : null));

    const m = d.memory || {};
    // NOT + m.unresolved. An unresolved [[link]] is report-only by design: memoryLint.js's
    // fullReport says so, and the memory convention treats a [[name]] with no file yet as a
    // forward-link worth writing rather than an error. Counting it here made the badge read
    // "3 to fix" while the card body said "index clean, all links resolve" in the same view,
    // over a Rebuild button that cannot clear it because there is nothing to clear. Every
    // other consumer -- status bar, output channel, card body -- counts over + broken.
    const issues = (m.over || 0) + (m.broken || 0) + (m.comments || 0);
    // linesOver and overBudget are whole-file conditions with no line to point at, so they
    // do not inflate the "to fix" count. They must still colour the row: a truncated index
    // is worse than anything the count can hold, and reading green through it is the
    // failure this card already had once.
    const capped = !!(m.linesOver || m.overBudget || m.linesOverTarget);
    setState('stMemory',
      (m.tokens != null ? fmtK(m.tokens) + ' tok' : 'no index')
        + (m.linesOver ? ' · ' + m.lines + '/' + (m.maxLines || 200) + ' lines'
          : m.linesOverTarget ? ' · ' + m.lines + ' lines' : '')
        + (issues ? ' · ' + issues + ' to fix' : ''),
      (issues || capped) ? 'warn' : null);

    // promote/prune are counts, not arrays, and 'pending' is defined the same way
    // renderLocal defines it, so the row and the card can never disagree.
    const l = d.local || {};
    const pending = (l.promote || 0) + (l.prune || 0);
    if (l.blocked) setState('stLocal', 'retired MAX state active', 'warn');
    else if (!l.trusted) setState('stLocal', 'workspace not trusted');
    else if (pending) setState('stLocal', pending + ' to drain', 'warn');
    else setState('stLocal', 'drained');

    const complete = d.claudePermissionsComplete !== false && d.settingsState !== 'unreadable'
      && codexCounted(d.codexPermissions);
    const known = (d.savedPermissions || []).length;
    // No tone for the one-off count: it is a note, not a warning (see oneOffApprovals).
    const oneOff = oneOffApprovals(d);
    setState('wcount', (complete ? known + ' total' : (known ? known + '+' : '?') + ' known')
      + (oneOff ? ' · ' + oneOff + ' one-off' : ''));
  }

  // The Codex count is whole only when every file was read AND the trusted-project folders
  // have been settled. While Codex is still being asked which project folders it trusts
  // (codexPermissions.pending, 2026-10-14), the user-scope count is a lower bound ('N+'), and
  // the Saved permissions list says so rather than "No saved permissions yet" (F4). The status
  // pill keeps reading .complete alone: a check in progress is not a read that failed.
  function codexCounted(codex) {
    return !!codex && codex.complete === true && codex.pending !== true;
  }

  // Shared by the Saved permissions badge above and the line in its body below, the way
  // scanTrouble is shared by the Auto Learn badge and card, so the two can never
  // disagree. Only a positive whole count renders; zero, absent and malformed all mean
  // there is nothing to say. Deliberately muted everywhere: the count is a heuristic
  // over stored text, and a tinted warning would push a user to delete approvals, some
  // of which may still be doing exactly what they want.
  function oneOffApprovals(d) {
    const dead = d && d.deadApprovals;
    const count = dead ? Number(dead.count) : 0;
    return Number.isInteger(count) && count > 0 ? count : 0;
  }

  // Read-only. The click opens the ordinary saved-permissions picker filtered to these
  // entries, where each removal is still confirmed one at a time; there is no bulk
  // removal, on purpose.
  let oneOffShown = 0;
  function renderDeadApprovals(d) {
    const el = $('deadApprovals');
    oneOffShown = oneOffApprovals(d);
    el.hidden = !oneOffShown;
    el.textContent = oneOffShown
      ? oneOffShown + ' saved shell approval' + (oneOffShown === 1 ? ' is a one-off script' : 's are one-off scripts')
        + ' that will prompt again on any variation — review'
      : '';
    const by = (d && d.deadApprovals && d.deadApprovals.byReason) || {};
    el.title = oneOffShown
      ? 'Exact Bash or PowerShell approvals that start with something other than a command, or chain'
        + ' several. Claude Code stores them verbatim, so each covers at most its own text and the next'
        + ' variation prompts again. Nothing is removed automatically. '
        + Object.keys(by).sort().map((key) => key + ': ' + by[key]).join(' · ')
      : '';
  }

  // How often each saved Claude rule is used (src/rule-usage.js, 2026-10-16). Muted like the two
  // lines beside it, for the same reason: no use FOUND is a prompt to look, not a verdict, and the
  // hover says what the count cannot see. The click opens the picker filtered to those rules, with
  // per-entry removal as everywhere else; with nothing to review it asks for a recount instead.
  // No backtick in these comments on purpose: this script lives inside the webview template.
  let ruleNoUseShown = 0;
  function shortDate(iso) {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
  }
  function renderRuleUsage(d) {
    const el = $('ruleUsage');
    const u = (d && d.ruleUsage) || {};
    const used = Number(u.used) || 0;
    const noUse = Number(u.noUse) || 0;
    ruleNoUseShown = u.counted && u.actionable ? noUse : 0;
    let text = '';
    if (u.counted) {
      text = 'Rule use' + (u.since ? ' since ' + shortDate(u.since) : '') + ': ' + used + ' used'
        + (noUse ? ' · ' + noUse + ' with no use found' + (u.actionable ? ' — review' : '') : '')
        + (u.counting ? ' · counting again…' : u.error ? ' · recount failed — retry'
          : u.stale ? ' · count out of date — recount' : '');
    } else if (u.counting) {
      text = 'Counting how often each saved rule is used…';
    } else if (u.error) {
      text = 'Rule use could not be counted: ' + u.error + ' — retry';
    }
    el.hidden = !text;
    el.textContent = text;
    const parts = [];
    if (u.counted) {
      parts.push('Counted over ' + (Number(u.calls) || 0) + ' Claude calls in your transcripts'
        + (u.computedAt ? ', ' + agoText(u.computedAt) : '') + '. Recounted daily and after the list changes.');
      parts.push('A rule with no use found may still be used by sessions that keep no transcript'
        + ' (claude -p with --no-session-persistence, the SDK), or in history Claude has already cleaned up.'
        + ' Codex calls are not counted: Codex follows its own rules files.');
      if (u.untracked) parts.push(u.untracked + ' not tracked (Skill rules, file rules with a path).');
      if (u.notCounted) parts.push(u.notCounted + ' added since the count, not counted yet.');
      if (u.notLately) parts.push(u.notLately + ' used, but not in the last 30 days.');
      if (u.top && u.top.length) parts.push('Most used: ' + u.top.map((t) => t.rule + ' ' + t.uses + '×').join(', ') + '.');
      if (u.error) parts.push('The last recount failed: ' + u.error);
    }
    el.title = parts.join(' ');
  }

  // Agent sessions (src/agent-sessions.js, 2026-10-16): the sessions that wrote a transcript in
  // the last fifteen minutes. When, never why: a transcript cannot say whether a panel is working
  // or waiting on a prompt, so the card shows only what it does say. Folder names only; textContent
  // everywhere. No backtick in these comments: this script lives inside the webview template.
  function renderSessions(card) {
    const c = card || {};
    const sessions = Array.isArray(c.sessions) ? c.sessions : [];
    const list = $('sessionsList');
    list.innerHTML = '';
    for (const s of sessions) {
      const li = document.createElement('li');
      li.className = 'session';
      const agent = document.createElement('span');
      agent.className = 'agent';
      agent.textContent = s.agent === 'codex' ? 'Codex' : 'Claude';
      const name = document.createElement('code');
      name.textContent = s.project || '(unknown folder)';
      const when = document.createElement('span');
      when.className = 'when';
      const subs = Number(s.subagents) || 0;
      when.textContent = [s.app, s.mode, agoText(s.lastActiveAt),
        subs ? subs + ' subagent' + (subs === 1 ? '' : 's') + ' working' : ''].filter(Boolean).join(' · ');
      li.title = (s.agent === 'codex' ? 'Codex' : 'Claude') + ' session ' + s.id;
      li.appendChild(agent); li.appendChild(name); li.appendChild(when);
      list.appendChild(li);
    }
    if (!sessions.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = c.lookedAt ? 'No Claude or Codex session has written a transcript in the last 15 minutes.'
        : 'Looking for agent sessions…';
      list.appendChild(li);
    }
    $('sessionsSub').textContent = c.error ? 'Sessions could not be read: ' + c.error
      : 'Sessions that wrote a transcript in the last 15 minutes. A transcript says when a session last worked, not whether it is waiting on you.';
    const claude = sessions.filter((s) => s.agent !== 'codex').length;
    const codex = sessions.length - claude;
    setState('stSessions', !c.lookedAt ? '' : !sessions.length ? 'none active'
      : sessions.length + ' active' + (claude && codex ? ' · ' + claude + ' Claude, ' + codex + ' Codex' : ''));
  }

  // The sibling line (2026-10-13): saved WILDCARD grants whose head is shell grammar
  // (a keyword, an expansion, the PowerShell call operator) rather than a command, so
  // they match more than the approval they came from. Same rules as the line above:
  // only a positive whole count renders, muted, and the click opens the shared picker
  // filtered to these entries with per-entry removal. It does not add to the badge; the
  // one-off count there is the established signal and a second suffix would crowd it.
  let overBroadShown = 0;
  function overBroadGrantCount(d) {
    const broad = d && d.overBroadGrants;
    const count = broad ? Number(broad.count) : 0;
    return Number.isInteger(count) && count > 0 ? count : 0;
  }
  function renderOverBroadGrants(d) {
    const el = $('overBroadGrants');
    overBroadShown = overBroadGrantCount(d);
    el.hidden = !overBroadShown;
    el.textContent = overBroadShown
      ? overBroadShown + ' saved wildcard grant' + (overBroadShown === 1
        ? ' names shell grammar rather than a command and matches'
        : 's name shell grammar rather than a command and match') + ' more than intended — review'
      : '';
    const by = (d && d.overBroadGrants && d.overBroadGrants.byReason) || {};
    el.title = overBroadShown
      ? 'Wildcard Bash or PowerShell grants keyed on a shell keyword, an expansion or an operator'
        + ' instead of a program, such as Bash(for *) or Bash(export *). Each matches every line that'
        + ' starts that way, whatever it runs. Nothing is removed automatically. '
        + Object.keys(by).sort().map((key) => key + ': ' + by[key]).join(' · ')
      : '';
  }

  // "just now", "4 min ago", "3 h ago", "2 days ago", for an epoch-ms or ISO time; '' for none.
  function agoText(at) {
    const t = typeof at === 'number' ? at : Date.parse(at);
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 45) return 'just now';
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    const days = Math.round(s / 86400);
    return days + ' day' + (days === 1 ? '' : 's') + ' ago';
  }

  function timeAgo(ts) {
    if (!ts) return '';
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 5)   return 'last wildcarded: just now';
    if (s < 60)  return 'last wildcarded: ' + s + 's ago';
    if (s < 3600) return 'last wildcarded: ' + Math.round(s/60) + 'm ago';
    return 'last wildcarded: ' + Math.round(s/3600) + 'h ago';
  }

  function renderAutoLearn(a) {
    a = a || {};
    const counts = a.counts || {};
    const active = !!a.enabled;
    $('aldot').className = 'dot' + (active && !a.error ? '' : ' idle');
    const alMode = String(a.mode || 'recommend').toLowerCase();
    // 'recommend' is the default and the usual state — show it unlabeled; only name
    // the mode when it's the less-common observe / auto-safe.
    $('altext').textContent = 'Auto Learn' + (alMode === 'recommend' ? '' : ': ' + alMode.toUpperCase());
    const notes = [active ? 'Claude + Codex history' : 'disabled', 'threshold ' + (a.threshold || 3), 'Codex ' + (a.codexScope || 'user')];
    if (counts.covered) notes.push(counts.covered + ' already covered');
    if (a.busy) notes.unshift('scanning…');
    if (a.scopeWarning) notes.push(a.scopeWarning);
    if (a.codexEvidence?.pending) {
      notes.push('rebuilding older Codex evidence' + (a.codexEvidence.remainingFiles
        ? ': ' + a.codexEvidence.remainingFiles + ' transcripts still need a complete read'
        : a.codexEvidence.reasons?.includes('history-unavailable') ? ': history is unavailable' : ''));
    }
    if (a.codexEvidence?.uncertainCandidates) {
      notes.push(a.codexEvidence.quarantinedRuns + ' older runs excluded from new approvals because their source cannot be verified');
    }
    if (a.codexEvidence?.untimedFailureRuns) {
      notes.push(a.codexEvidence.untimedFailureRuns + ' failed Codex runs could not be dated during rebuild; existing approvals retained');
    }
    if (a.error) notes.push('error: ' + a.error);
    $('alsub').textContent = notes.join(' · ');
    $('alsafe').textContent = counts.safe || 0;
    $('alreview').textContent = counts.review || 0;
    $('alobserve').textContent = counts.observe || 0;
    $('alUndo').disabled = !a.canUndo || !!a.busy;
    $('alScan').title = alMode === 'auto-safe'
      ? 'Scan history now and apply eligible rules in auto-safe mode.'
      : alMode === 'observe' ? 'Scan history now and record observations.' : 'Scan history now and prepare candidates for review.';
    for (const id of ['alScan', 'alWhy']) $(id).disabled = !!a.busy;
    $('alReview').disabled = !active || !!a.busy || a.mode === 'observe';
    $('alReview').textContent = (counts.review > 0) ? 'Review (' + counts.review + ')' : 'Review';
    // The switch (2026-10-19). Never disabled: turning off during a scan is fine, the scan finishes.
    $('alToggle').textContent = active ? 'Turn off' : 'Turn on';

    // What the last scan could not read. Never collapsed into a.error, which is
    // the message of an exception that ESCAPED — a scan that returned while
    // failing to read half the corpus sets that to null and used to leave the
    // card reading perfectly healthy.
    const health = $('alScanHealth');
    const s = a.scan;
    if (!s) { health.textContent = ''; health.className = 'memissues'; health.title = ''; return; }
    const trouble = scanTrouble(s);
    // The persisted Codex reasons, on hover. The line itself has room for a
    // phrase; the reason says which folders were compared and why. Empty when
    // there are none, so a cleared condition does not leave a stale tooltip.
    health.title = (s.codexHistoryReasons || []).join(' · ');
    if (trouble.length) {
      health.className = 'memissues';
      health.style.color = 'var(--vscode-charts-yellow, #d29922)';
      health.textContent = '⚠ last scan: ' + trouble.join(' · ') + catchUp(s) + notRead(s);
    } else {
      health.className = 'memissues muted';
      health.style.color = '';
      health.textContent = '✓ last scan read ' + s.files + ' file' + (s.files === 1 ? '' : 's')
        + ' cleanly' + (s.pruned ? ' · ' + s.pruned + ' pruned' : '') + catchUp(s) + notRead(s);
    }
  }

  // Scan start is a scoped update. It can safely make controls stricter without
  // re-reading candidate state; scan completion always brings a full render that
  // restores the exact enabled states from fresh data.
  function renderAutoLearnBusy(busy) {
    if (!busy) return;
    setState('stAutoLearn', 'scanning…');
    const sub = $('alsub');
    if (!sub.textContent.startsWith('scanning…')) {
      sub.textContent = 'scanning…' + (sub.textContent ? ' · ' + sub.textContent : '');
    }
    for (const id of ['alUndo', 'alScan', 'alWhy', 'alReview']) $(id).disabled = true;
  }

  // Compressed Codex transcripts the scan did not read, and why. Beside the
  // verdict, never trouble: the runtime or the size decides it, and the answer is
  // the same on every scan. Codex compresses a rollout only once it has gone idle
  // (eight days or more, measured 2026-10-16), so a scan that was running then
  // read it while it was still plain.
  function notRead(s) {
    const phrase = (n, why) => ' · ' + n + ' compressed transcript' + (n === 1 ? '' : 's') + ' not read (' + why + ')';
    return (s.compressedUnsupported ? phrase(s.compressedUnsupported, 'this runtime has no zstd') : '')
      + (s.compressedOversize ? phrase(s.compressedOversize, 'over 256 MB decompressed') : '');
  }

  // A file the per-scan ingest budget deferred is CATCH-UP: the cursor stopped
  // on a record boundary and the next scan continues from it. It used to be a
  // trouble entry, "N partly read", which put "scan degraded" on the row for
  // every scan it took a big transcript to catch up -- three, for the 170 MB
  // archived rollout measured 2026-10-13 -- over a scan that lost nothing. So
  // it is said beside the verdict, in both branches, and never as the verdict.
  function catchUp(s) {
    if (!s.partial) return '';
    let left = '';
    if (s.deferredBytes) {
      const mb = s.deferredBytes / 1048576;
      left = ' (' + (mb < 0.1 ? '<0.1' : mb < 10 ? mb.toFixed(1) : String(Math.round(mb))) + ' MB left)';
    }
    return ' · catching up on ' + s.partial + ' large transcript' + (s.partial === 1 ? '' : 's') + left;
  }

  // What the stale verdict is made of, from the counts the probe persisted.
  // The fixed sentence it replaced, "Codex history store has moved", was wrong
  // about the one case anyone hit: four archived threads, nothing moved. The
  // fallback is for a state file written before the counts existed, and it is
  // the phrase the old sentence ended with, so a stale verdict is never silent.
  function codexStalePhrase(s) {
    const f = s.codexHistoryFindings || {};
    const count = (n, one, many) => n + ' ' + (n === 1 ? one : many);
    const parts = [];
    if (f.orphans) parts.push(count(f.orphans, 'Codex thread', 'Codex threads') + ' with no transcript');
    if (f.relocated) {
      parts.push(count(f.relocated, 'Codex transcript', 'Codex transcripts') + ' outside the scanned folders');
    }
    if (f.projectionAhead) {
      parts.push('Codex store ahead of ' + count(f.projectionAhead, 'transcript', 'transcripts'));
    }
    if (f.emptyRollouts) parts.push('Codex rollout folders empty beside a populated store');
    return parts.length ? parts.join(' · ') : 'Codex rollout directory is stale';
  }

  // Shared by the card body and the collapsed row badge, so the two can never
  // disagree the way the memory card's badge and body once did.
  function scanTrouble(s) {
    if (!s) return [];
    const trouble = [];
    // First: it subsumes the rest. "Nothing was enumerated" is not the same
    // statement as "a root errored", and on the numbers alone it is
    // indistinguishable from an ordinary quiet scan.
    if (s.blindScan) trouble.push('nothing enumerated — cursor map preserved');
    // A Codex rebuild a missing folder holds open blocks every family with Codex evidence, so
    // it is trouble (G3), where it used to sit under a check mark. Names only; the hover says how.
    const waiting = s.codexRebuildWaitingFor || [];
    if (waiting.length) {
      trouble.push('Codex rebuild waiting for a missing history folder' + (waiting.length === 1 ? '' : 's') + ' ('
        + waiting.map((f) => f.name + (f.link ? ', a link to a missing target' : '')).join('; ') + ')'
        + ' — reconnect or recreate ' + (waiting.length === 1 ? 'it' : 'them'));
    }
    // Next: a scan of a directory Codex has stopped writing to looks healthy on every other number.
    if (s.codexHistoryStale) trouble.push(codexStalePhrase(s));
    // 'partial' ONLY, and 'unavailable' deliberately absent: the probe cannot run on this runtime
    // at all (readThreadStoreIds needs node:sqlite; VS Code 1.141.1 loads it, hosts within the
    // ^1.80 engine floor may not, measured 2026-10-13), and an inapplicable check reported as
    // degraded cost the row badge its actionable count. codexHistoryStale needs no sqlite and
    // still fires above.
    // No backtick in these comments on purpose: this function lives inside the webview template.
    else if (s.codexHistoryInspected === 'partial') trouble.push('Codex history-store check ran degraded');
    if (s.errors) trouble.push(s.errors + ' unreadable file' + (s.errors === 1 ? '' : 's'));
    // Bytes that had no record boundary at all and were STEPPED OVER, so they
    // are lost to the evidence rather than deferred. Unlike partial, this is.
    if (s.unreadable) {
      trouble.push(s.unreadable + ' file' + (s.unreadable === 1 ? '' : 's') + ' with an unreadable stretch skipped');
    }
    // "The evidence cap is over its limit and cannot get back under it." Distinct
    // from the pruned count, which is what came OUT: this is what would not go. No
    // backtick in this comment on purpose - it lives inside the webview template
    // literal, and one would end the string.
    if (s.retainedObservations) {
      trouble.push(s.retainedObservations + ' observation hash'
        + (s.retainedObservations === 1 ? '' : 'es') + ' held over the cap');
    }
    // No partial entry: a budget deferral is catch-up and is drawn beside the
    // verdict by catchUp above, never as trouble.
    if (s.unmatchedResults) {
      trouble.push(s.unmatchedResults + ' unmatched result' + (s.unmatchedResults === 1 ? '' : 's'));
    }
    return trouble;
  }

  function fmtK(n) {
    return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
  }

  function renderMemory(m, d) {
    const card = $('memCard');
    if (!m) { card.style.display = 'none'; return; }
    card.style.display = '';

    llmLine('llmDot', 'llmText', m.llm);
    $('memDir').textContent = m.dir;

    $('memTok').textContent = fmtK(m.tokens);
    $('memTok').title = 'budget ' + fmtK(m.budgetTokens) + ' tok/session';
    if (m.overBudget) $('memTok').style.color = 'var(--vscode-charts-red, #f85149)';
    else $('memTok').style.color = '';
    $('memFiles').textContent = m.files;
    $('memFiles').title = m.indexable == null
      ? 'markdown files in the memory dir'
      : m.indexable + ' indexable + MEMORY.md (the index itself is never embedded)';
    $('memEmb').textContent = m.embedded == null ? '–' : m.embedded;
    $('memEmb').title = m.embedded == null
      ? 'recall cache not built yet — click Rebuild'
      : m.embedded + ' of ' + (m.indexable == null ? '?' : m.indexable) + ' indexable memories embedded'
        + (m.stale ? ' — cache is behind the files' : '');
    $('memEmb').style.color = m.stale ? 'var(--vscode-charts-yellow, #d29922)' : '';

    // Shown even when it is fine, because this is the axis that grows: roughly a line per
    // project, against a cap the loader enforces silently. Bytes barely move by comparison,
    // so a card that only watched bytes could read green until the tail stopped loading.
    const maxLines = m.maxLines || 200;
    $('memLines').textContent = m.lines == null ? '–' : m.lines;
    $('memLinesLabel').textContent = 'of ' + maxLines + ' lines';
    $('memLines').title = m.lines == null
      ? 'line count unavailable'
      : m.lines + ' of ' + maxLines + ' lines used. Claude Code loads the first ' + maxLines
        + ' and drops the rest without saying so.';
    $('memLines').style.color = m.linesOver
      ? 'var(--vscode-charts-red, #f85149)'
      : (m.linesOverTarget || (m.lines != null && m.lines >= maxLines * 0.9)
        ? 'var(--vscode-charts-yellow, #d29922)' : '');

    const issues = [];
    if (m.linesOver) issues.push(m.lines + '/' + maxLines + ' lines, past the cap');
    else if (m.linesOverTarget) issues.push(m.lines + ' lines, past the ' + m.linesTarget + '-line target');
    if (m.over)   issues.push(m.over + ' over budget');
    if (m.broken) issues.push(m.broken + ' broken link' + (m.broken !== 1 ? 's' : ''));
    if (m.comments) issues.push(m.comments + ' broken comment' + (m.comments !== 1 ? 's' : ''));
    const el = $('memIssues');
    el.innerHTML = '';
    if (issues.length) {
      el.className = 'memissues';
      const a = document.createElement('a');
      a.className = 'memlink';
      a.textContent = '⚠ ' + issues.join(' · ') + ' — open report';
      a.addEventListener('click', (e) => { e.preventDefault(); vscode.postMessage({ type: 'lintMemory' }); });
      el.appendChild(a);
    } else if (m.unresolved) {
      // Not a warning and not "to fix": a [[link]] with no file yet is a forward-link. Say so
      // plainly rather than claiming "all links resolve", which was false whenever this was
      // non-zero, and make it openable so the names are one click away.
      el.className = 'memissues muted';
      const a = document.createElement('a');
      a.className = 'memlink';
      a.textContent = '✓ index clean · ' + m.unresolved + ' forward-link'
        + (m.unresolved !== 1 ? 's' : '') + ' not written yet — open report';
      a.addEventListener('click', (e) => { e.preventDefault(); vscode.postMessage({ type: 'lintMemory' }); });
      el.appendChild(a);
    } else {
      el.className = 'memissues muted';
      el.textContent = '✓ index clean, all links resolve';
    }

    // The gates and version lines, the counterparts of the Codex card's (2026-10-19). The gates
    // are the compiled memory gates the Memory gates row installs; Review opens their panel.
    const g = (d && d.gates) || {};
    const count = g.count == null ? '?' : g.count;
    $('claudeMemoryGatesStatus').textContent = !g.compiled ? 'Memory gates: none compiled from this memory yet.'
      : g.partial ? 'Memory gates: ' + count + ', partially installed.'
        : g.on ? 'Memory gates: ' + count + ' installed; ' + (g.current ? 'current.' : 'update pending.')
          : 'Memory gates: ' + count + ' compiled, not installed.';
    // The MEMORY.md guard line (2026-10-19): the hook's state, then whether Claude Code will run it
    // here, said every time, because where policy restricts hooks the guard is installed and inert.
    const mg = (d && d.memoryGuard) || { label: 'unreadable', on: false, policy: '', nodeMissing: false };
    // Beside a foreign guard the toggle cannot repair (it refuses an add), so no Repair is offered.
    const mgRepair = mg.nodeMissing && mg.label !== 'foreign';
    $('memoryGuardStatus').textContent = 'MEMORY.md guard: ' + mg.label
      + (mgRepair ? ', and the node it runs is gone (Repair re-points it)' : '') + '. ' + mg.policy;
    $('memoryGuardBtn').textContent = !mg.on ? 'Turn on MEMORY.md guard'
      : (mg.label === 'on (needs repair)' || mgRepair ? 'Repair MEMORY.md guard' : 'Turn off MEMORY.md guard');
    renderThreads((d && d.threads) || null);
    $('claudeCodeVersion').textContent = d && d.claudeCodeVersion ? 'Claude Code ' + d.claudeCodeVersion + '.' : '';
  }

  // The open-threads line, its INDEX warning and its toggle (2026-10-19): what the block holds and
  // where it is installed, and, while MEMORY.md is past a budget, the same sentence every new
  // session reads. Text only: a thread's words never reach the card, only counts and the INDEX
  // line, which recall.py writes from numbers.
  function renderThreads(t) {
    const agent = (name) => (name === 'claude' ? 'Claude' : name === 'codex' ? 'Codex' : name);
    const n = (count) => count + ' thread' + (count === 1 ? '' : 's');
    let line;
    if (!t) line = 'Open threads: unavailable.';
    else if (!t.enabled) {
      line = 'Open threads: off.' + (t.declared ? ' ' + t.listed + ' of ' + t.declared + ' status memories would be listed.' : '');
    } else if (t.none) line = 'Open threads: no agent instruction file found.';
    else if (t.compile === 'refused') line = 'Open threads: the compiled file was refused (' + t.reason + ').';
    else if (t.compile === 'missing') {
      line = t.declared ? 'Open threads: ' + t.listed + ' open, not compiled yet.' : 'Open threads: none compiled yet.';
    } else if (t.installed.length) {
      line = 'Open threads: ' + t.count + ' installed (' + t.installed.map(agent).join(', ') + ')'
        + (t.current ? '.' : '; update pending.');
    } else {
      line = t.count || t.index ? 'Open threads: ' + n(t.count) + ' compiled, not installed.' : 'Open threads: none open.';
    }
    // What every install skips, and why nothing can compile here: said on the line, since the
    // card offers no Refresh for either.
    if (t && t.enabled && !t.none) {
      if (t.unreadable && t.unreadable.length) line += ' Skipped: ' + t.unreadable.join('; ') + '.';
      if (t.unavailable) line += ' They cannot be compiled here: ' + t.unavailable + '.';
    }
    $('claudeMemoryThreadsStatus').textContent = line;
    const index = $('claudeMemoryThreadsIndex');
    index.hidden = !(t && t.enabled && t.index);
    index.textContent = t && t.index ? '⚠ INDEX: ' + t.index : '';
    index.style.color = 'var(--vscode-charts-yellow, #d29922)';
    // While on, the toggle turns it off whatever the install's state; Refresh is offered beside it
    // exactly when threadsNeedRefresh says the install is not current, the command's own test.
    $('claudeMemoryThreads').textContent = t && t.enabled ? 'Turn off open threads' : 'Turn on open threads';
    $('claudeMemoryThreadsRefresh').hidden = !(t && t.enabled && t.refresh);
  }

  // One wording for both memory cards' CPU LLM line: the Claude and Codex searches run the same
  // model through the same Python (codexRecallOptions), so the same state reads the same.
  function llmLine(dotId, textId, state) {
    const ready = state === 'ready';
    $(dotId).className = 'dot' + (ready ? '' : ' idle');
    $(textId).textContent = ready ? 'CPU LLM: ready (bge-small, 384-dim)'
      : (state === 'model-missing' ? 'CPU LLM: model not found' : 'CPU LLM: venv not found');
    $(textId).style.fontWeight = '600';
  }

  function renderCodexMemory(m) {
    m = m || {};
    // The same skeleton as the Claude memory card (2026-10-19): model, folder, four stats, issues.
    llmLine('codexLlmDot', 'codexLlmText', m.llm);
    $('codexMemTok').textContent = m.summaryTokens == null ? '–' : fmtK(m.summaryTokens);
    $('codexMemTok').title = 'The size of memory_summary.md, which a Codex session loads when memory use is on'
      + ' (measured; bytes / 4). Whether it is on is not inferred.';
    $('codexMemFiles').textContent = m.files == null ? '–' : m.files;
    $('codexMemFiles').title = 'Native memory files: the summary, the task registry, rollout summaries and memory skills';
    $('codexMemEmb').textContent = m.embedded == null ? '–' : m.embedded;
    $('codexMemEmb').title = m.embedded == null ? 'Codex recall index not built yet: a search or Rebuild builds it'
      : m.embedded + ' passages embedded in the Codex recall index';
    $('codexMemLines').textContent = m.summaryLines == null ? '–' : m.summaryLines;
    $('codexMemLines').title = 'Lines in memory_summary.md';
    const issuesLine = $('codexMemIssues');
    issuesLine.innerHTML = '';
    if (m.issues) {
      issuesLine.className = 'memissues';
      const a = document.createElement('a');
      a.className = 'memlink';
      a.textContent = '⚠ ' + m.issues + ' issue' + (m.issues === 1 ? '' : 's') + ' — open report';
      a.addEventListener('click', (e) => { e.preventDefault(); vscode.postMessage({ type: 'inspectCodexMemory' }); });
      issuesLine.appendChild(a);
    } else {
      issuesLine.className = 'memissues muted';
      issuesLine.textContent = m.state === 'absent' ? '' : '✓ no issues in the native memory files';
    }
    // Codex's consolidation job (src/codex-consolidation.js, 2026-10-26): its own line, in
    // the foreground with a ⚠ while the job is failing, muted otherwise. It never reaches
    // the row state below; a failing job reaches the issue count as its Problems entry.
    var consolidation = m.consolidation || null;
    var consolidationLine = $('codexConsolidation');
    consolidationLine.textContent = consolidation ? (consolidation.tone === 'warn' ? '⚠ ' : '') + consolidation.line : '';
    consolidationLine.className = consolidation && consolidation.tone === 'warn' ? 'sub' : 'muted sub';
    consolidationLine.title = consolidation ? consolidation.title || '' : '';
    // Every count on this card read plural: a real store showed "1 issues" (2026-10-13).
    const files = m.files || 0;
    setState('stCodexMemory', m.state === 'absent' ? 'no files yet'
      : files + ' file' + (files === 1 ? '' : 's') + (m.state === 'unreadable' ? ' · partly unreadable' : '')
        + (m.issues ? ' · ' + m.issues + ' issue' + (m.issues === 1 ? '' : 's') : '') + (m.error ? ' · diagnostics unavailable' : ''),
      m.state === 'unreadable' || m.issues || m.error ? 'warn' : null);
    $('codexMemoryDir').textContent = m.root || '';
    $('codexMemoryStatus').textContent = m.error || (m.lintEnabled === false ? 'Native diagnostics are disabled. ' : '')
      + 'Codex feature enablement is not inferred. Search reads the current files.';
    var g = m.gates || {};
    $('codexMemoryGatesStatus').textContent = g.error || g.watchError || (g.on
      ? 'Native memory gates: ' + (g.count == null ? '?' : g.count) + ' section' + (g.count === 1 ? '' : 's') + '; ' + (g.current ? 'current' : 'update pending') + '.'
      : 'Native memory gates are off. Only explicitly marked global sections can be installed.');
    // The configured codex-cli against the tested window. Information only,
    // whatever the version says: the line keeps its muted class and the row
    // state above never reads it (src/codex-version.js, 2026-10-13).
    var cli = m.cli || null;
    var cliLine = $('codexCliVersion');
    cliLine.textContent = cli && cli.note ? cli.note : '';
    cliLine.title = cli && cli.tested ? 'Tested Codex versions: ' + cli.tested.join(', ') : '';
  }

  function renderLocal(l) {
    const card = $('localCard');
    if (!l) { card.style.display = 'none'; return; }
    card.style.display = '';
    // Null counts mean no dry run ran, which is an untrusted window. A 0 there would
    // claim the file was checked and found clean, so each renders as the dash the
    // markup starts with, and the headline says the approvals were not counted.
    const counted = l.promote != null;
    const pending = (l.promote || 0) + (l.prune || 0);
    const count = (n) => (n == null ? '–' : n);
    $('locdot').className = 'dot' + (pending && l.trusted && !l.blocked ? '' : ' idle');
    $('loctext').textContent = l.blocked
      ? 'Project-local approvals - retired MAX state active'
      : (!counted ? 'Project-local approvals: not counted'
        : (pending ? 'Project-local approvals: ' + pending + ' to drain' : 'Project-local approvals: drained'));
    $('loctext').style.fontWeight = '600';
    // One folder names its file outright. Two or more name the count, and every
    // path goes in the tooltip, on one line. The tooltip also says what the card
    // cannot list: the CLI hook drains the folder each Claude session runs in,
    // which is how a subfolder file can be drained while this card shows nothing.
    const files = l.files || [];
    const where = files.length > 1 ? files.length + ' folders' : (files[0] || '');
    $('locsub').textContent = l.blocked
      ? 'A retired auto-approve hook, or grants it generated, is still in user scope. Remove the legacy configuration before draining.'
      : (!l.trusted ? 'workspace not trusted — read-only · ' + where
        : where + (l.enabled ? '' : ' · auto-drain off'));
    $('locsub').title = files.join(' · ')
      + ' · with the CLI hook installed, the folder each Claude session runs in is drained too';
    $('locpromote').textContent = count(l.promote);
    $('locprune').textContent = count(l.prune);
    $('lockept').textContent = count(l.kept);
    $('locpromote').title = 'portable command families that would move to user scope';
    $('locprune').title = 'local entries user scope already grants';
    $('lockept').title = 'entries only this project can justify (script blobs, absolute paths, MCP tools)';
    $('drainLocal').disabled = !l.trusted || !!l.blocked || pending === 0;
    // Uncounted is not "nothing": the label stays the markup default, disabled.
    $('drainLocal').textContent = !counted ? '⤴  Drain into user scope'
      : (pending ? '⤴  Drain ' + pending + ' into user scope' : '⤴  Nothing to drain');
  }

  function renderGuidance(g) {
    const card = $('guidanceCard');
    if (!g) { card.style.display = 'none'; return; }
    card.style.display = '';
    $('gddot').className = 'dot' + (g.on && g.current ? '' : ' idle');
    const state = g.on ? (g.current ? 'ON' : 'ON (older wording)') : (g.partial ? 'PARTIAL' : 'OFF');
    $('gdtext').textContent = 'Shell-style guidance: ' + state
      + (g.agents.length ? ' — ' + g.agents.join(' + ') : '');
    $('gdtext').style.fontWeight = '600';
    $('gdsub').textContent = g.on || g.partial
      ? 'simple commands make approvals easier to reuse · ' + g.path
      : 'teach ' + g.targets.join(' + ') + ' to write reusable command invocations';
    if (g.errors?.length) $('gdsub').textContent += ' · ' + g.errors.join(' · ');
    const btn = $('guidanceBtn');
    btn.disabled = !g.readable;
    btn.classList.toggle('on', !!g.on);
    // Installed-and-current is the resting state, so the button goes quiet and the ellipsis
    // announces the confirm dialog. Stale wording gets the honest label instead, now that
    // toggling a stale block refreshes it rather than tearing it out.
    btn.classList.toggle('managed', !!g.on && !!g.current);
    btn.textContent = g.on
      ? (g.current ? 'Remove guidance…' : 'Refresh wording')
      : 'Add to ' + g.targets.join(' + ') + ' instructions';
  }

  function renderGates(g) {
    const card = $('gatesCard');
    if (!g) { card.style.display = 'none'; return; }
    card.style.display = '';
    $('mgdot').className = 'dot' + (g.on && g.current ? '' : ' idle');
    const state = !g.compiled ? 'nothing compiled'
      : g.on ? (g.current ? 'ON' : 'ON (corpus changed)')
        : (g.partial ? 'PARTIAL' : 'OFF');
    const perAgent = gateCountsText(g);
    $('mgtext').textContent = 'Memory gates: ' + state
      + (g.on && g.count ? ' — ' + (perAgent || (g.count + ' gate' + (g.count === 1 ? '' : 's'))) : '');
    $('mgtext').style.fontWeight = '600';
    // A retired gate is the owner's decision, not a fault, so it is a count in the line and never
    // a tone, and the line's title names each one with the agents a restore returns it to.
    const retired = Array.isArray(g.retired) ? g.retired : [];
    $('mgsub').textContent = (!g.compiled
      ? (retired.length ? 'no active gate' : 'no memory carries a scope:global gate block yet')
      : g.on || g.partial
        ? 'your standing orders, resident every session · ' + g.path
        : perAgent ? 'compiled gates waiting to be installed: ' + perAgent
          : g.count + ' compiled gate' + (g.count === 1 ? '' : 's') + ' waiting to be installed')
      + (retired.length ? ' · ' + retired.length + ' retired' : '');
    $('mgsub').title = retired.length
      ? 'Retired (scope: retired), kept in the store and left out of the compile: '
        + retired.map((entry) => entry.file + (entry.agents.length === 1 ? ' (' + entry.agents[0] + ' only)' : '')).join(', ')
        + '. Manage gates restores one.'
      : '';
    // Gate memories the compile leaves out, because their agents: line cannot be read.
    const excluded = g.excluded || [];
    const excludedLine = $('mgexcluded');
    excludedLine.textContent = excluded.length
      ? excluded.length + (excluded.length === 1 ? ' gate memory is' : ' gate memories are')
        + ' left out for every agent, because agents: cannot be read: '
        + excluded.map((entry) => entry.file).join(', ')
      : '';
    excludedLine.title = excluded.map((entry) => entry.file + ': ' + entry.problem).join('\\n');
    excludedLine.hidden = !excluded.length;
    if (g.errors?.length) $('mgsub').textContent += ' · ' + g.errors.join(' · ');
    // Gate memories in the other stores, which never compile. Folder names only.
    const other = g.otherStores;
    const otherLine = $('mgother');
    const unread = (other && other.unreadable) || [];
    if (other && (other.count || unread.length)) {
      const parts = [];
      if (other.count) {
        parts.push(other.count + (other.count === 1
          ? ' gate in another memory store is not installed: '
          : ' gates in other memory stores are not installed: ')
          + other.stores.map((store) => store.name + ' (' + store.count + ')').join(', '));
      }
      if (unread.length) {
        parts.push(unread.length + ' other memory store' + (unread.length === 1 ? '' : 's')
          + ' could not be read: ' + unread.join(', '));
      }
      otherLine.textContent = parts.join(' · ');
      otherLine.title = 'Only one memory store compiles: memory.dir when it is set, else the store '
        + 'with the most memory files. Move a gate memory into that store to install it.';
      otherLine.hidden = false;
    } else {
      otherLine.textContent = '';
      otherLine.title = '';
      otherLine.hidden = true;
    }
    const btn = $('gatesBtn');
    // Nothing compiled AND no memory the compiler could take: offering "Compile
    // gates" here spent a modal, a compile and a warning toast to end up saying
    // "nothing to install". Say it on the button instead. gateSources is only
    // trusted when it is a number — undefined means the memory report was
    // unavailable, and an unknown count must still offer the action.
    const noSources = g.gateSources === 0;
    btn.disabled = !g.readable || (!g.compiled && noSources);
    btn.classList.toggle('on', !!g.on);
    // Same treatment as guidance: installed-and-current is the resting state, so the button
    // stops shouting and the ellipsis warns that a confirm follows.
    btn.classList.toggle('managed', !!g.on && !!g.current);
    btn.textContent = !g.compiled ? (noSources ? 'No gates to compile' : 'Compile gates')
      : g.on ? (g.current ? 'Remove gates…' : 'Refresh from memory')
        : 'Add to ' + g.targets.join(' + ') + ' instructions';
  }

  function renderLastRun(timestamp) {
    $('lastRun').textContent = timestamp ? 'Claude ' + timeAgo(timestamp) : '';
  }

  function render(d) {
    const countsComplete = d.claudePermissionsComplete !== false && d.settingsState !== 'unreadable'
      && d.codexPermissions?.complete === true;
    $('dot').className = 'dot' + (countsComplete ? '' : ' idle');
    $('statusText').textContent = countsComplete ? 'Permissions' : 'Permissions · count incomplete';
    // Empty string when the manifest could not be read, which renders as nothing
    // rather than as 'v' or 'undefined'.
    $('version').textContent = d.version ? 'v' + d.version : '';
    // The agents, not the file (the user's wording, 2026-10-19). The settings file the wildcarding
    // pass watches is on the hover, so the path is one point away rather than gone.
    $('watching').textContent = 'watching ' + (d.codexWatching ? 'Claude & Codex history' : 'Claude history');
    $('watching').title = 'Watching ' + d.settingsPath + ' and the Claude' + (d.codexWatching ? ' and Codex' : '') + ' transcripts';
    renderAutoLearn(d.autoLearn);
    renderSessions(d.agentSessions);
    renderLocal(d.local);
    renderGuidance(d.guidance);
    renderGates(d.gates);
    renderMemory(d.memory, d);
    renderCodexMemory(d.codexMemory);
    renderLastRun(d.lastRun);
    $('backup').textContent = d.backupCount
      ? 'Claude backup: ' + d.backupCount + ' entries saved'
      : 'Claude backup: none yet';
    const codex = d.codexPermissions || { allow: 0, complete: false, issues: [] };
    const claudeComplete = d.claudePermissionsComplete !== false && d.settingsState !== 'unreadable';
    const countText = (count, complete) => complete ? String(count) : count ? count + '+' : '?';
    $('claudeTotal').textContent = countText(d.total, claudeComplete);
    $('codexTotal').textContent = countText(codex.allow, codexCounted(codex));
    $('total').textContent = countText(d.total + codex.allow, claudeComplete && codexCounted(codex));
    $('total').title = 'Saved Claude allow entries plus local Codex shell allow declarations; not a count of commands or effective access.';
    $('claudeTotal').title = d.wildcardCount + ' wildcards; ' + d.specificCount + ' specific entries';
    $('codexTotal').title = (codex.prompt || 0) + ' prompt and ' + (codex.forbidden || 0)
      + ' forbidden declarations are excluded. MCP, project, managed and session approvals are outside this count.';
    $('permissionCoverage').textContent = [
      !claudeComplete ? 'Claude count incomplete.' : '',
      !codex.complete ? 'Codex count incomplete.' : '',
      codex.pending ? 'Checking which project rule folders Codex trusts…' : '',
    ].filter(Boolean).join(' ');
    $('permissionCoverage').title = (codex.issues || []).map((issue) => issue.reason).join(' · ');
    const list = $('list');
    list.innerHTML = '';
    const saved = d.savedPermissions || [];
    if (!saved.length && countsComplete && codexCounted(codex)) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'No saved permissions yet: approve some commands, or click Optimize permissions.';
      list.appendChild(li);
    } else {
      // Alternate agents so either remains visible when the other has hundreds
      // of entries. Keep short Claude command families first in the preview.
      const simple = (entry) => /^[A-Za-z]+\\([A-Za-z][\\w.-]*[ :]\\*\\)$/.test(entry.label);
      const claude = saved.filter((entry) => entry.agent === 'claude').sort((a, b) =>
        Number(simple(b)) - Number(simple(a)) || a.label.localeCompare(b.label));
      const codexRows = saved.filter((entry) => entry.agent === 'codex').sort((a, b) => a.label.localeCompare(b.label));
      const preview = [];
      for (let i = 0; preview.length < LIST_CAP && i < Math.max(claude.length, codexRows.length); i++) {
        if (claude[i]) preview.push(claude[i]);
        if (codexRows[i] && preview.length < LIST_CAP) preview.push(codexRows[i]);
      }
      for (const entry of preview) {
        const li = document.createElement('li');
        const code = document.createElement('code');
        code.textContent = entry.label;
        const agent = document.createElement('span');
        agent.className = 'agent'; agent.textContent = entry.agent === 'codex' ? 'Codex' : 'Claude';
        const x = document.createElement('button');
        if (entry.agent === 'codex') {
          li.title = entry.path;
          x.className = 'inspect'; x.textContent = '…'; x.title = 'Inspect or remove this Codex rule';
          x.addEventListener('click', () => vscode.postMessage({ type: 'viewPermissions',
            selection: { agent: 'codex', path: entry.path, pattern: entry.pattern, start: entry.start } }));
        } else {
          x.className = 'x'; x.textContent = '✕'; x.title = 'Remove this Claude permission';
          x.addEventListener('click', () => vscode.postMessage({ type: 'remove', value: entry.value }));
        }
        li.appendChild(code); li.appendChild(agent); li.appendChild(x);
        list.appendChild(li);
      }
      const hidden = saved.length - preview.length;
      if (hidden > 0) {
        const li = document.createElement('li');
        li.className = 'more';
        li.title = 'Open the full list with a filter box';
        li.textContent = 'and ' + hidden + ' more - search all ' + saved.length + ' →';
        li.addEventListener('click', () => vscode.postMessage({ type: 'viewPermissions' }));
        list.appendChild(li);
      }
    }
    if (!countsComplete || !codexCounted(codex)) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = countsComplete ? 'Codex project rules not listed yet: checking which project rule folders Codex trusts.' : 'Saved permissions incomplete. Open View / remove permissions for details.';
      list.appendChild(li);
    }
    renderDeadApprovals(d);
    renderOverBroadGrants(d);
    renderRuleUsage(d);
    applyRows();
    renderRowStates(d);
  }

  $('runNow').addEventListener('click', () => vscode.postMessage({ type: 'optimizePermissions' }));
  $('alScan').addEventListener('click', () => vscode.postMessage({ type: 'autoLearnScan' }));
  $('alReview').addEventListener('click', () => vscode.postMessage({ type: 'autoLearnReview' }));
  $('alUndo').addEventListener('click', () => vscode.postMessage({ type: 'autoLearnUndo' }));
  $('alWhy').addEventListener('click', () => vscode.postMessage({ type: 'autoLearnWhy' }));
  $('alToggle').addEventListener('click', () => vscode.postMessage({ type: 'toggleAutoLearn' }));
  $('permissionsView').addEventListener('click', () => vscode.postMessage({ type: 'viewPermissions' }));
  $('deadApprovals').addEventListener('click', () => {
    if (oneOffShown) vscode.postMessage({ type: 'viewPermissions', selection: { filter: 'dead' } });
  });
  $('overBroadGrants').addEventListener('click', () => {
    if (overBroadShown) vscode.postMessage({ type: 'viewPermissions', selection: { filter: 'over-broad' } });
  });
  $('ruleUsage').addEventListener('click', () => {
    if (ruleNoUseShown) vscode.postMessage({ type: 'viewPermissions', selection: { filter: 'no-use' } });
    else vscode.postMessage({ type: 'countRuleUse' });
  });
  $('permissionsRestore').addEventListener('click', () => vscode.postMessage({ type: 'restorePermissions' }));
  $('permissionsImport').addEventListener('click', () => vscode.postMessage({ type: 'importPermissions' }));
  $('codexHook').addEventListener('click', () => vscode.postMessage({ type: 'codexHook' }));
  $('reviewCodexMcp').addEventListener('click', () => vscode.postMessage({ type: 'reviewCodexMcp' }));
  $('searchCodexMemory').addEventListener('click', () => vscode.postMessage({ type: 'searchCodexMemory' }));
  $('rebuildCodexMemory').addEventListener('click', () => vscode.postMessage({ type: 'rebuildCodexMemory' }));
  $('codexMemoryGates').addEventListener('click', () => vscode.postMessage({ type: 'codexMemoryGates' }));
  $('inspectCodexMemory').addEventListener('click', () => vscode.postMessage({ type: 'inspectCodexMemory' }));
  $('rebuild').addEventListener('click', () => vscode.postMessage({ type: 'rebuildRecall' }));
  $('searchClaudeMemory').addEventListener('click', () => vscode.postMessage({ type: 'searchClaudeMemory' }));
  $('inspectClaudeMemory').addEventListener('click', () => vscode.postMessage({ type: 'inspectClaudeMemory' }));
  $('claudeMemoryGates').addEventListener('click', () => vscode.postMessage({ type: 'manageGates' }));
  $('memoryGuardBtn').addEventListener('click', () => vscode.postMessage({ type: 'toggleMemoryGuard' }));
  $('claudeMemoryThreads').addEventListener('click', () => vscode.postMessage({ type: 'toggleOpenThreads' }));
  $('claudeMemoryThreadsRefresh').addEventListener('click', () => vscode.postMessage({ type: 'refreshOpenThreads' }));
  $('drainLocal').addEventListener('click', () => vscode.postMessage({ type: 'drainLocal' }));
  $('guidanceBtn').addEventListener('click', () => vscode.postMessage({ type: 'toggleGuidance' }));
  $('gatesBtn').addEventListener('click', () => vscode.postMessage({ type: 'toggleGates' }));
  $('manageGatesBtn').addEventListener('click', () => vscode.postMessage({ type: 'manageGates' }));
  window.addEventListener('message', (e) => {
    if (e.data?.type === 'data') render(e.data);
    else if (e.data?.type === 'sessions') {
      renderSessions(e.data.agentSessions);
      renderLastRun(e.data.lastRun);
    }
    else if (e.data?.type === 'autoLearnBusy') renderAutoLearnBusy(e.data.busy);
  });
  applyRows();
  vscode.postMessage({ type: 'refresh' });
</script>
</body>
</html>`;
  }
}

async function deactivate() {
  const generation = activationGeneration;
  // First, before anything is awaited: everything below this line is racing the
  // continuations it is trying to stop.
  deactivated = true;
  codexFeatureUi?.dispose();
  codexFeatureUi = null;
  claudeMemoryUi?.dispose();
  claudeMemoryUi = null;
  codexMemoryLint?.dispose();
  codexMemoryGatesUi?.dispose();
  codexMemoryGatesUi = null;
  codexMemoryLint = null;
  codexMemoryReport = null;
  codexMemorySnapshotReader?.dispose();
  codexMemorySnapshotReader = null;
  codexConsolidationProbes = null;
  clearTimeout(debounceTimer);
  clearTimeout(policyBounce);
  clearTimeout(localDrainBounce);
  clearTimeout(memBounce);
  clearTimeout(autoLearnBounce);
  clearInterval(autoLearnTimer);
  // These two were missed. `gatesBounce` spawns Python from its callback, and
  // the recall timeout's handle was never captured at all, so both could fire
  // against a torn-down extension after a reload or an upgrade.
  clearTimeout(gatesBounce);
  // The open-threads recompile, armed by the corpus watcher, activation or the setting: its
  // callback spawns Python and then writes the instruction files.
  cancelThreadsCompile();
  clearTimeout(recallSyncTimer);
  clearTimeout(dashboardBounce);
  // The strip-model check: its timer, and a scan already running on its thread.
  clearTimeout(stripModelTimer);
  stripModelTimer = null;
  stripModelThread?.terminate();
  stripModelThread = null;
  // The rule-use pass, the same way: it writes nothing on its thread, so ending it loses only the
  // count, and the next activation counts again when it is due.
  clearTimeout(ruleUsageTimer);
  ruleUsageTimer = null;
  clearInterval(agentSessionsTimer);
  agentSessionsTimer = null;
  ruleUsageThread?.terminate();
  ruleUsageThread = null;
  // A cleared timer only stops a spawn that had not started. These four had, and
  // nothing retained them, so a reload left up to a 180s python child running
  // against a torn-down host — and the gate compile's callback wrote policy.
  // Started here, before anything is awaited; awaited (bounded) below, after the
  // retainers are dropped, so a slow taskkill never holds a slot a successor needs.
  const reaped = killLiveChildren();
  // The trust worker among those children was just killed, and its refresh will
  // settle with "the worker failed". Abandoned, so that answer is never cached as
  // the verdict a same-realm re-activate reads (src/codex-policy.js).
  abandonProjectTrustRefreshes();
  // The same for a Codex version probe the kill just ended: abandoned, so it is not
  // cached as a 60 s "timed out" that a same-realm re-activate would show first.
  abandonCodexVersionProbes();
  // The fifth in-flight job, and the one this pair of calls used to miss: the
  // 32MB recall-model download is not a ChildProcess, so `liveChildren` never
  // held it and nothing here could stop it. It ran to completion and renamed a
  // model into ~/.claude on behalf of a host that had already gone.
  abortLiveTransfers();
  if (outputChannel) { try { outputChannel.dispose(); } catch { /* already gone */ } }
  outputChannel = null;
  // The retainers, dropped BEFORE the await, not after.
  //
  // These hold real memory across a same-realm re-activate (an extension
  // disable/enable, or an upgrade), unlike the timer handles above — which are
  // already cleared, and holding a dead handle costs nothing:
  //
  //   dashboard    the webview provider, and through it the whole ExtensionContext
  //   memoryLint   the same, via this.context, which reconfigure() needs
  //   autoLearnManager / autoLearnCardCache   parsed history state, the largest
  //                thing this extension ever builds
  //
  // They were originally nulled at the END of this function, after the drain, and
  // that was a real defect. The drain below has no deadline by deliberate
  // decision, so if the host's deactivate timeout expires and a same-realm
  // activate() runs during it, this continuation resumes and nulls slots the
  // SUCCESSOR has already populated. Measured: 0 pushes reached the successor's
  // live webview through `dashboard?.refresh()` while calling refresh() on the
  // instance directly still produced one — the panel rendered and its buttons
  // worked, and all ~35 refresh call sites were a permanent no-op for the life of
  // the window. `memoryLint = null` did the same to reconfigure(), which is
  // verbatim the defect reconfigure() was added to fix.
  //
  // None of them needs the drain to finish, so nothing is lost by dropping them
  // here.
  dashboard = null;
  memoryLint = null;
  autoLearnManager = null;
  autoLearnManagerKey = null;
  autoLearnCardCache = null;
  resetDashboardMemoryReportCache();
  // The gates panel too. A change still in flight finds `deactivated` set at its next step and
  // stops there, so a torn-down host never compiles or writes an instruction file.
  closeGatesPanel();

  // The drain is STARTED here, synchronously, exactly where it always was: a
  // same-realm activate() can run during the first await below, and it decides
  // whether to drop a stranded runner by whether this one is already deactivating.
  // Awaiting anything before this call let the successor keep the runner the old
  // teardown then drained (test/extension-lifecycle-async.test.js, "a re-activate
  // during the drain keeps its own dashboard and memory lint").
  const drained = autoLearnWorkerRunner ? autoLearnWorkerRunner.deactivate() : null;
  // The tree kills started above. Bounded: taskkill has its own 5 s ceiling, and a
  // teardown must not wait longer than that on a process that refuses to die.
  // Keep the deadline handle and clear it when reaping wins. The old one-line
  // Promise.race orphaned a live six-second timer on every ordinary teardown;
  // unref kept the process from waiting for it, but the callback and closure still
  // survived after this activation had been disposed.
  let reapDeadline = null;
  try {
    await Promise.race([reaped, new Promise((resolve) => {
      reapDeadline = setTimeout(resolve, 6000);
      if (typeof reapDeadline?.unref === 'function') reapDeadline.unref();
    })]);
  } finally {
    clearTimeout(reapDeadline);
  }
  if (drained) await drained;
  // This one DOES have to come after the drain, so nothing shortens it.
  // `deactivating` inside the runner is sticky and its public API has no reset,
  // while getAutoLearnWorkerRunner() only builds one when the slot is empty — so
  // a retained instance made every Auto Learn op after a same-realm re-activate
  // reject "Auto Learn is deactivating", permanently. Nulling it is correct
  // whether or not a successor exists -- EXCEPT that it now can. activate()
  // drops a stranded runner itself, precisely so a wedged drain cannot leave the
  // successor with a dead one, so by the time this continuation resumes the slot
  // may hold the SUCCESSOR's live runner. Nulling that without deactivating it
  // leaks a worker thread per occurrence. Same generation test as the busy latch
  // below: only clear the slot if it is still ours.
  if (generation === activationGeneration) autoLearnWorkerRunner = null;
  // The busy latch is different: a successor's in-flight scan can legitimately
  // hold it, so only clear it if no re-activate happened while we awaited.
  // `activate()` bumps the generation, which is the cheapest way to tell.
  if (generation === activationGeneration) autoLearnBusy = false;
}

// ── one gate at a time: the gates panel ───────────────────────────────────────
// Ported from rampage e5c0ee7 (2026-10-09), adapted 2026-10-14. The dashboard's other gates
// action installs or removes every block at once. This panel retires a single gate instead: its
// memory's frontmatter `scope: global` becomes `scope: retired`, nothing else in the file changes
// (`agents:` included), the memory stays in the store where recall still finds it, and the
// compile, which takes `scope: global` only, leaves it out of CLAUDE.md and AGENTS.md (or only
// out of the one its `agents:` line names). Restoring is the reverse. recall.py makes every edit,
// after a byte snapshot of the memory folder, which is not version controlled (`--gates-retire`,
// `--gates-restore`); src/gates-manage.js plans the request and words the outcome, and
// bin/wildcard-perms `--gates retire|restore` runs the same module, so both refuse and report
// alike.
//
// Only the compile store is ever listed or changed: the one store compileGates pins
// (gateCompileEnv), memory.dir when it is set, else the store with the most memory files. Gate
// memories in the other stores, which the card only reports, are never touched here.
//
// Gates switched off stay off (GATES_FOLLOW_THE_SETTING, as rampage records it): in the extension
// gates are on exactly when gates.enabled is, read from user settings only. A retire or restore
// edits and compiles either way, installs only while the setting is on, and never changes it.
//
// Memory text is untrusted in the panel. The HTML carries none of it: the gate list reaches the
// page by postMessage, already made safe to show (forDisplay), and the page renders every field
// through textContent.

const {
  parseGatesList, planGateChanges, gateSteps, describePlan, parseEditOutput, changedButFailed, markHidden,
} = require('./src/gates-manage');
const { GATES_BEGIN, GATES_END } = require('./src/agent-gates');

let gatesPanel = null;          // the one panel; a second open reveals it
let gatesPanelListing = null;   // the list the panel was last shown, which openMemory answers to
let gatesApplying = null;       // the change in flight, so a second click cannot start another

const gatesWord = (count) => `${count} gate${count === 1 ? '' : 's'}`;
const AGENT_FILE = { claude: 'CLAUDE.md', codex: 'AGENTS.md' };

// The panel's one way to finish a change a compile or an install failed after the edit. The
// panel's Compile and install compiles what the memories hold and installs it while gates are on,
// which covers every case the CLI names a separate command for (src/gates-manage.js
// changedButFailed): a gate left active, none left, and gates switched off.
const FINISH_ADVICE = 'Click Compile and install in the gates panel to finish: it compiles what the memories '
  + 'now hold, and installs it while memory gates are on.';

// The environment every gate step runs recall.py in, compileGates' included: RECALL_MEMORY_DIR
// pinned to memoryReport()'s store (memory.dir from user settings only, else the store with the
// most memory files), so the list, the edit and the compile all act on the store that compiles.
function gateCompileEnv() {
  const dir = memoryStoreDir();
  return { ...process.env, RECALL_REEXEC: '1', ...(dir ? { RECALL_MEMORY_DIR: dir } : {}) };
}

// ── the corpus watcher and this host's own edits ──────────────────────────────
// A retire or restore compiles and installs itself, and its edit is a memory file changing, which
// the *.md watcher answers with gatesCorpusBump's compile two seconds later: the same memories
// compiled a second time. So each file the edit rewrites is recorded here, by path: null while
// recall.py is writing it, then the (mtimeMs, size) it left. An event for one of those while it
// still has that stamp is this host's own write and is skipped. Any later edit, by anyone, moves
// the stamp, drops the entry, and is compiled as before.
const ownGateEdits = new Map();
const gateEditKey = (file) => {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
const statStamp = (file) => {
  try { const stat = fs.statSync(file); return `${stat.mtimeMs}:${stat.size}`; } catch { return null; }
};

function isOwnGateEdit(file) {
  const key = gateEditKey(file);
  if (!ownGateEdits.has(key)) return false;
  const expected = ownGateEdits.get(key);
  if (expected === null) return true;
  if (statStamp(file) === expected) return true;
  ownGateEdits.delete(key);
  return false;
}

function markGateEdits(store, names) {
  for (const name of names) ownGateEdits.set(gateEditKey(path.join(store, name)), null);
}

function settleGateEdits(store, names) {
  for (const name of names) {
    const file = path.join(store, name);
    const stamp = statStamp(file);
    if (stamp) ownGateEdits.set(gateEditKey(file), stamp);
    else ownGateEdits.delete(gateEditKey(file));
  }
}

// ── the panel ─────────────────────────────────────────────────────────────────

// `permission-wildcarding.manageGates`: open the panel, or bring the open one forward. The page
// asks for its list when it loads, and again each time VS Code rebuilds a hidden page on show (the
// panel keeps no context while hidden), so revealing needs no list of its own.
function manageGates() {
  if (deactivated) return;
  if (gatesPanel) { gatesPanel.reveal(); return; }
  const panel = vscode.window.createWebviewPanel('permission-wildcarding.gates', 'AI Acolyte: memory gates',
    vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
  gatesPanel = panel;
  panel.webview.html = gatesPanelHtml();
  panel.webview.onDidReceiveMessage((msg) => onGatesPanelMessage(panel, msg));
  panel.onDidDispose(() => {
    if (gatesPanel !== panel) return;
    gatesPanel = null;
    gatesPanelListing = null;
  });
}

function closeGatesPanel() {
  const panel = gatesPanel;
  gatesPanel = null;
  gatesPanelListing = null;
  gatesApplying = null;
  if (panel) { try { panel.dispose(); } catch { /* already gone with the host */ } }
}

// The only four things the panel can ask for, and each one answers to what the extension listed,
// never to what the page says: a name the last list did not hold opens nothing, and an apply is
// checked again against a list taken after the click. Anything else is ignored, and so is a
// message from a panel that is no longer THE panel (one closed, or a host gone down).
function onGatesPanelMessage(panel, msg) {
  if (gatesPanel !== panel || !msg || typeof msg !== 'object') return;
  if (msg.type === 'ready') {
    // A page that loads while a change runs (a panel opened again, or a hidden page rebuilt on
    // show) is told so, and the run posts its outcome to whichever panel is live when it ends.
    postGateList(panel).then(() => {
      if (gatesApplying && gatesPanel === panel) panel.webview.postMessage({ type: 'busy', busy: true });
    });
  } else if (msg.type === 'openMemory') openListedMemory(msg.file);
  else if (msg.type === 'apply') runGatePanelJob(panel, msg, 'apply');
  else if (msg.type === 'finish') runGatePanelJob(panel, msg, 'finish');
}

// The python and recall.py every panel step runs, found as compileGates finds them: the toolbox
// Python only, never one on PATH, and the recall.py the user tier names or the extension ships.
// `env` is the compile store's (gateCompileEnv). What is missing is a sentence for the panel,
// because the panel is where the user is looking.
function gatesRunner() {
  const script = recallScriptPath();
  if (!script) {
    return { unavailable: 'recall.py was not found, so the gates cannot be listed. Set '
      + 'permissionWildcarding.memory.recallScript in user settings to a memory/recall.py.' };
  }
  const py = toolboxPython();
  if (!fs.existsSync(py)) {
    return { unavailable: `The toolbox Python is needed to list the gates, and there is none at ${py}. `
      + 'Install the DevToolbox venv there, or set CODEX_TOOLBOX to the toolbox root.' };
  }
  return { py, script, env: gateCompileEnv() };
}

// The one tracked child deactivate does not kill: a gate edit in flight (runRecallStep's
// `finish`). killLiveChildren skips what is in here, and ends everything else as before.
const finishingChildren = new WeakSet();

// One recall.py run, output captured. The list carries every gate's whole text, so the buffer is
// 64 MB rather than execFile's 1 MB default, past which a large store's list would end in a
// maxBuffer error. Tracked and bounded like every other child here: the deadline ends the whole
// tree (endTreeAfter), as compileGates' does.
//
// `finish` is for the edit alone. Every other child is killed when the host goes down, and the
// edit is not: recall.py rewrites the memories one file at a time, and a kill part way is final
// (rampage's review measured it on a 400-gate store: killed 30 ms after its snapshot line, 18
// files were left retired, nothing was put back). Left alone it finishes or puts its own work
// back, which takes milliseconds, and the pending-change record tells the next activation that
// the compile and the install never followed. Its 60 s deadline still applies.
function runRecallStep(runner, args, { finish = false } = {}) {
  return new Promise((resolve) => {
    if (deactivated) { resolve({ err: new Error('extension deactivated'), stdout: '', stderr: '' }); return; }
    let child;
    try {
      child = endTreeAfter(trackChild(execFile(runner.py, [runner.script, ...args], { env: runner.env, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
      })), 60000);
    } catch (err) {
      resolve({ err, stdout: '', stderr: '' });
      return;
    }
    if (finish) finishingChildren.add(child);
  });
}

// What a failed run said. A refusal names every bad file on its own line, so this keeps more
// than compileGates' 300 characters.
const stepFailure = (run) => (run.stderr || (run.err && run.err.message) || '').trim().slice(0, 600);

// `{ runner, store, gates, warning }`, or `{ unavailable }` / `{ error }` naming why not. Every
// later step of the same change runs against the store this list came from, named outright, so
// a store that changes under an open panel can only be refused, never edited unseen.
async function readGateList() {
  const runner = gatesRunner();
  if (runner.unavailable) return { unavailable: runner.unavailable };
  const run = await runRecallStep(runner, ['--gates-list']);
  if (run.err) return { error: `recall.py --gates-list failed: ${stepFailure(run)}` };
  try {
    const parsed = parseGatesList(run.stdout);
    if (parsed.store) runner.env = { ...runner.env, RECALL_MEMORY_DIR: parsed.store };
    // A successful list's stderr is a warning about the store, passed on as the CLI passes it on.
    return { runner, ...parsed, warning: run.stderr.trim().slice(0, 600) };
  } catch (error) {
    return { error: error.message };
  }
}

// Whether gates are switched on, as a retire or restore must read it (src/gates-manage.js): in the
// extension, gates.enabled from user settings and nothing else. Read at the moment it decides
// something, never earlier: the apply reads it again after the modal and again before the install,
// because the card can switch gates off while either waits.
function gatesSwitch() {
  const gatesOn = !!gatesEnabled();
  return { gatesOn, why: gatesOn ? '' : 'Memory gates are switched off (permissionWildcarding.gates.enabled)' };
}

// The agents with an instruction file at all, so the confirmation names no file that is not there.
function gateTargets() {
  try { return gatesStatusAll().map((state) => state.agent); } catch { return undefined; }
}

// How many gates each agent loads now: the count in the header of the gates block its instruction
// file holds, which is what the agent reads, whatever the memories or the compiled file say. A file
// with no block loads 0; one that cannot be read is left out, so the confirmation shows no number
// rather than guess one.
function loadedGateCounts() {
  const counts = {};
  try {
    for (const state of gatesStatusAll()) {
      if (!state.readable) continue;
      if (!state.on) { counts[state.agent] = 0; continue; }
      const text = fs.readFileSync(state.path, 'utf8');
      const start = text.indexOf(GATES_BEGIN);
      const end = start === -1 ? -1 : text.indexOf(GATES_END, start);
      const body = end === -1 ? '' : text.slice(start + GATES_BEGIN.length, end);
      const header = body.match(/##\s+Standing gates\s+\((\d+)\s+memor/);
      counts[state.agent] = header ? Number(header[1]) : (body.match(/^-\s/gm) || []).length;
    }
  } catch { /* a count that cannot be read is left out */ }
  return counts;
}

// Memory text is untrusted, and a file name or a title that carries a direction override or an
// invisible character can show as another one: `feedback_` + U+202E + `elur_ytefas` + U+202C +
// `.md` reads as `feedback_safety_rule.md`. Every such character becomes `?` wherever this file
// SHOWS memory text (the page, the modal, a toast); the real name still goes into every message
// and every recall.py argument. The set is src/gates-manage.js markHidden's, the one the terminal
// gets (2026-10-20): it walks code points, so the tag block and the supplementary variation
// selectors are one character each. Rampage's regex built its ranges with String.fromCharCode and
// no `u` flag, which turns U+E0000 into U+0000 and would have marked all of ASCII.
const forDisplay = (text) => markHidden(String(text ?? ''));
// A whole message keeps its line breaks and tabs, and a Windows Python writes them to stderr as
// CRLF, so those become plain line breaks first rather than a `?` at the end of every line.
const forDisplayText = (text) => markHidden(String(text ?? '').replace(/\r\n?/g, '\n'), { keepLines: true });

// List, and show the result in `panel`. Only the fields the page renders are sent, each made safe
// to show here, plus the real file name the page posts back.
async function postGateList(panel) {
  const listing = await readGateList();
  if (gatesPanel !== panel) return listing;   // closed meanwhile, by the user or by deactivate()
  gatesPanelListing = listing.gates ? listing : null;
  const { gatesOn, why } = gatesSwitch();
  panel.webview.postMessage({
    type: 'gates',
    store: forDisplay(listing.store || ''),
    rawStore: String(listing.store || ''),
    // Why none of the listed gates load now, or '' when gates are on.
    off: gatesOn ? '' : why,
    unavailable: forDisplayText(listing.unavailable || ''),
    error: forDisplayText(listing.error || ''),
    warning: forDisplayText(listing.warning || ''),
    gates: listing.gates ? listing.gates.map((gate) => ({
      file: String(gate.file),
      label: forDisplay(gate.file),
      state: String(gate.state),
      agents: gate.agents.map(String),
      only: gate.agents.length === 1 ? `${gate.agents[0]} only` : '',
      problem: gate.problem === null ? '' : forDisplay(gate.problem),
      title: forDisplay(String(gate.title || '').trim()),
      text: forDisplayText(gate.text || ''),
      // The text as written holds hidden characters, each shown as `?` (2026-10-20): recall.py
      // removes them when it compiles, and --lint names the memory.
      hiddenText: forDisplayText(gate.text || '') !== String(gate.text || '').replace(/\r\n?/g, '\n'),
      description: forDisplay(gate.description || ''),
    })) : null,
  });
  return listing;
}

// The filename link. Only a name the last list held, and only a bare name: a path from the page
// (or from a recall.py the user tier names, whose list is no more trusted than the page) would
// otherwise open any file the editor can read.
function openListedMemory(file) {
  const listing = gatesPanelListing;
  const listed = !!listing && typeof file === 'string' && path.basename(file) === file
    && listing.gates.some((gate) => gate.file === file);
  if (!listed) {
    console.error(`ai-acolyte: the gates panel asked to open ${JSON.stringify(forDisplay(String(file).slice(0, 120)))}, `
      + 'which is not a listed gate memory, so nothing was opened');
    return;
  }
  const uri = vscode.Uri.file(path.join(listing.store, file));
  Promise.resolve(vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.Beside, preview: true }))
    .catch((error) => vscode.window.showErrorMessage(`ai-acolyte: could not open ${forDisplay(file)}: ${error.message || error}`));
}

// ── the change in flight, on disk ─────────────────────────────────────────────
// A reload, a closed window or a crash can land between the edit and the install. The memories
// are then changed and the instruction files are not, and nothing a later activation does on its
// own mends that: activation installs, it never compiles, so it sees the old compile as current.
// So the apply writes down what it is about to do before the edit, and removes the record once the
// user has been told the outcome. One file per extension host (`pending-gates.<pid>.json`), in
// ~/.claude/wildcarding beside the snapshots, because two windows can each run a change. The next
// activation reports any record whose host is gone (or is this one, re-activated in the same
// process), names the snapshot, and says how to finish.
const PENDING_STALE_MS = 10 * 60 * 1000;   // no change runs this long: three 60 s steps and a modal

function pendingGatesDir() {
  return path.join(os.homedir(), '.claude', 'wildcarding');
}

function pendingGatesFile(pid = process.pid) {
  return path.join(pendingGatesDir(), `pending-gates.${pid}.json`);
}

// Where recall.py snapshots the memory folder (recall.py _snapshot_root).
function gateSnapshotRoot() {
  return process.env.AI_ACOLYTE_GATE_SNAPSHOT_DIR || path.join(os.homedir(), '.claude', 'wildcarding', 'gate-snapshots');
}

// recall.py names each snapshot directory for the UTC second it was taken: YYYYmmddTHHMMSSZ.
const utcStamp = (date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

function writePendingGateChange(record) {
  fs.mkdirSync(pendingGatesDir(), { recursive: true });
  writeFileAtomicSync(pendingGatesFile(), `${JSON.stringify(record, null, 2)}\n`);
}

function clearPendingGateChange() {
  try { fs.unlinkSync(pendingGatesFile()); } catch { /* already gone */ }
}

// The first snapshot recall.py took at or after `at`, or null.
function gateSnapshotSince(at) {
  try {
    const since = utcStamp(new Date(at));
    const names = fs.readdirSync(gateSnapshotRoot()).filter((name) => /^\d{8}T\d{6}Z/.test(name)).sort();
    const found = names.find((name) => name.slice(0, 16) >= since);
    return found ? path.join(gateSnapshotRoot(), found) : null;
  } catch {
    return null;
  }
}

// On activation: every record a gone host left behind, reported once and removed.
function reportInterruptedGateChanges() {
  let names;
  try { names = fs.readdirSync(pendingGatesDir()); } catch { return; }
  for (const name of names) {
    const match = /^pending-gates\.(\d+)\.json$/.exec(name);
    if (!match) continue;
    const file = path.join(pendingGatesDir(), name);
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { record = {}; }
    if (!record || typeof record !== 'object') record = {};
    const pid = Number(match[1]);
    // process.kill(pid, 0) only asks whether the process exists (Node does not send a signal 0,
    // on Windows either). ESRCH is gone; any other answer (EPERM) is a process that runs.
    let running = pid !== process.pid;
    if (running) {
      try { process.kill(pid, 0); } catch (error) { running = error.code !== 'ESRCH'; }
    }
    const age = Date.now() - Date.parse(record.at || 0);
    // Another window's change, still running. Its own host removes the record when it ends.
    if (running && age < PENDING_STALE_MS) continue;
    try { fs.unlinkSync(file); } catch { /* another window got to it first */ }
    const asked = [
      ...(Array.isArray(record.retire) ? record.retire.map((item) => `retire ${forDisplay(item)}`) : []),
      ...(Array.isArray(record.restore) ? record.restore.map((item) => `restore ${forDisplay(item)}`) : []),
    ].join(', ') || 'a retire or restore';
    // A record with no start time cannot name its snapshot: the oldest one would be a guess.
    const known = typeof record.at === 'string' && !Number.isNaN(Date.parse(record.at));
    const snapshot = known ? gateSnapshotSince(record.at) : null;
    vscode.window.showWarningMessage(forDisplayText(`ai-acolyte: a memory gate change (${asked}) started at `
      + `${known ? record.at : 'an unknown time'} was interrupted by a window reload or shutdown before it finished, `
      + 'so the memories may have been changed while CLAUDE.md and AGENTS.md were not. '
      + (snapshot ? `recall.py snapshotted the memory folder first, to ${snapshot}. `
        : !known ? `recall.py snapshots the memory folder before it changes anything, under ${gateSnapshotRoot()}. `
          : `No snapshot taken after it began is in ${gateSnapshotRoot()}, and recall.py takes one before it changes `
            + 'anything, so it most likely stopped before the edit. ')
      + 'Run "AI Acolyte: Manage memory gates…" to see what the memories hold now, and click Compile and install to finish.'));
  }
}

// ── apply and finish ──────────────────────────────────────────────────────────

// The page's Apply and Compile and install buttons. One at a time; the outcome is a toast and a
// line in the panel, and the panel and the dashboard are listed afresh whatever happened.
// Everything after the start is posted to whichever panel is live then, not to the one that
// asked: a panel closed and opened again during the run is a new panel, and the old one hears
// nothing.
async function runGatePanelJob(panel, msg, kind) {
  const post = (payload) => { if (gatesPanel) gatesPanel.webview.postMessage(payload); };
  // Shape first: an apply is two lists of names and the store the page was shown, as the page
  // builds them; a finish is the store alone. Anything else is not a request.
  const names = (value) => (Array.isArray(value) && value.length <= 1000
    && value.every((name) => typeof name === 'string' && name.length > 0 && name.length <= 255) ? value : null);
  const retire = kind === 'apply' ? names(msg.retire) : [];
  const restore = kind === 'apply' ? names(msg.restore) : [];
  if (!retire || !restore || typeof msg.store !== 'string') {
    const text = 'the gates panel sent a request AI Acolyte cannot read. Refused: nothing was changed.';
    vscode.window.showErrorMessage(`ai-acolyte: ${text}`);
    post({ type: 'result', ok: false, text });
    post({ type: 'busy', busy: false });
    return;
  }
  if (gatesApplying) {
    // The page that asked set itself busy on the click, and stays busy: a change IS running, and
    // when it ends it posts its outcome, the fresh list and busy:false to whichever panel is live.
    const text = 'a gate change is already running, so this one was not started. '
      + 'This panel is listed again when that one ends.';
    vscode.window.showWarningMessage(`ai-acolyte: ${text}`);
    post({ type: 'result', ok: false, tone: '', text });
    return;
  }
  const token = { panel, generation: activationGeneration };
  gatesApplying = token;
  post({ type: 'busy', busy: true });
  let outcome;
  try {
    outcome = kind === 'apply' ? await runGateChange(retire, restore, msg.store, token)
      : await runGateFinish(msg.store, token);
  } catch (error) {
    // Nothing in either is expected to throw past its own stages, so where this one stopped is
    // not known: say what the contract says after an edit, which is never wrong.
    outcome = { ok: false, text: `the gate change stopped unexpectedly (${error.message || error}), so the `
      + `memories may have been changed. ${FINISH_ADVICE}` };
  } finally {
    if (gatesApplying === token) gatesApplying = null;
  }
  // A host going down says nothing, and leaves any record of a change in flight for the next
  // activation to report.
  if (deactivated || token.generation !== activationGeneration) return;
  // Told now, in the toast below, so the next activation has nothing to report.
  if (kind === 'apply') clearPendingGateChange();
  const text = forDisplayText(outcome.text);
  if (text && !outcome.quiet) {
    if (outcome.ok) vscode.window.showInformationMessage(`ai-acolyte: ${text}`);
    else vscode.window.showErrorMessage(`ai-acolyte: ${text}`);
  }
  dashboard?.refresh();
  // The fresh list first, so the outcome lands on the list it describes.
  if (gatesPanel) await postGateList(gatesPanel);
  if (text) post({ type: 'result', ok: outcome.ok, tone: outcome.tone, text });
  post({ type: 'busy', busy: false });
}

// The modal's title: "Retire 1 gate?", "Retire 1 gate and restore 2 gates?".
function planTitle(plan) {
  const parts = [];
  if (plan.retire.length) parts.push(`retire ${gatesWord(plan.retire.length)}`);
  if (plan.restore.length) parts.push(`restore ${gatesWord(plan.restore.length)}`);
  const text = parts.join(' and ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}?`;
}

// What each agent's instruction file loads after an install, from the status read after it:
// "CLAUDE.md loads 12 gates from the next session; AGENTS.md loads 14 gates ...".
function loadsAfterInstall(results) {
  let states;
  try { states = new Map(gatesStatusAll().map((state) => [state.agent, state])); } catch { states = new Map(); }
  return results.map((result) => {
    const file = AGENT_FILE[result.agent] || result.agent;
    const state = states.get(result.agent);
    if (state && state.on) return `${file} loads ${gatesWord(state.gates)} from the next session`;
    return `${file} loads no gate from the next session${result.changed ? ', and its gates block was removed' : ''}`;
  }).join('; ');
}

// The install every other gates path takes: setGatesAll, one read of the compile just written
// (G2), each agent its own section and an agent the compile gives none its block removed. On or
// off from what the compile produced, not only from the plan: a restore run from a terminal while
// the modal was open leaves gates to install where the plan expected none. A person clicked this
// and sees the result, so the in-place fallback stays, as the toggle keeps it.
function installCompiledGates(install) {
  const wantOn = install === 'on' || gatesStatusAll().some((state) => state.compiled);
  const results = setGatesAll(wantOn);
  const errors = results.length
    ? results.filter((result) => result.error).map((result) => `${result.agent}: ${result.error}`)
    : ['no agent instruction file to write'];
  return { results, errors };
}

// What the install does to an instruction file that describePlan does not say, for the modal:
// with gates on and gates left to load, a file with no gates block gets one.
function installNote(plan) {
  let states;
  try { states = gatesStatusAll().filter((state) => state.readable); } catch { return ''; }
  if (plan.activeAfter === 0 || !states.length || states.some((state) => state.on)) return '';
  return '\n\nNo instruction file holds a gates block yet, and the install adds one, because '
    + 'permissionWildcarding.gates.enabled is on.';
}

// List, plan, confirm, edit, compile, install, in that order, stopping at the first failure.
// Resolves `{ ok, text }`; `quiet` when there is nothing to tell (a host going down).
//
// The failure contract (src/gates-manage.js): up to the edit, a failure is a refusal and nothing
// changed. Once recall.py has rewritten a memory, the memories say something the instruction
// files do not, so every failure from there on says the memories WERE changed, names the
// snapshot, and names how to finish (changedButFailed, with FINISH_ADVICE).
//
// The memory edits fire the corpus watcher; ownGateEdits makes gatesCorpusBump skip them, so the
// compile below is the only one this change causes. The compile writes gates.generated.md, whose
// own watcher runs ensureGates, which finds the install below already current and writes nothing,
// and with the setting off removes a block a CLI `--gates on` left, as activation would.
async function runGateChange(retire, restore, store, token) {
  const torn = () => deactivated || token.generation !== activationGeneration;
  const quiet = { ok: false, text: '', quiet: true };
  const refused = (why) => ({ ok: false, text: `${String(why).trim().replace(/\.$/, '')}. Refused: nothing was changed.` });
  const listing = await readGateList();
  if (torn()) return quiet;
  if (!listing.gates) return refused(listing.unavailable || listing.error);
  // The page names files from the list it was shown, of the store it was shown. The compile store
  // is memory.dir, else the store holding the most memory files, so a store that grows past the
  // main one moves the target under an open panel, and a name the two stores share would then be
  // changed in the store the user never saw.
  if (listing.store !== store) {
    return refused(`the store that compiles changed since the panel listed it: it showed `
      + `${forDisplay(store) || '(no store)'}, and recall.py now reads ${forDisplay(listing.store) || '(no store)'}`);
  }
  // Every name must be in THIS list, spelled as recall.py spelled it: planGateChanges would add a
  // missing `.md` and so accept a name the page was never shown.
  const listed = new Set(listing.gates.map((gate) => gate.file));
  const unlisted = [...retire, ...restore].filter((name) => !listed.has(name));
  if (unlisted.length) {
    return refused(`${unlisted.map(forDisplay).join(', ')} ${unlisted.length === 1 ? 'is' : 'are'} not in the gate list recall.py printed`);
  }
  const plan = planGateChanges(listing.gates, { retire, restore });
  if (plan.error) return refused(plan.problems.map(forDisplay).join('; '));
  // The state the modal describes, and nothing more: no step is decided by it (rampage's R5).
  const shown = gatesSwitch();
  const { steps: [edit, compile] } = gateSteps(plan, { gatesOn: shown.gatesOn });

  // Shown names go through forDisplay; the plan itself keeps the real ones for recall.py.
  const shownPlan = { ...plan, retire: plan.retire.map(forDisplay), restore: plan.restore.map(forDisplay),
    retiredLeftOut: plan.retiredLeftOut.map(forDisplay),
    restoredLeftOut: plan.restoredLeftOut.map((entry) => ({ file: forDisplay(entry.file), problem: forDisplay(entry.problem) })) };
  const detail = describePlan(shownPlan, { gatesOn: shown.gatesOn, loadedNow: shown.gatesOn ? loadedGateCounts() : undefined,
    targets: gateTargets() })
    + (shown.gatesOn ? installNote(plan) : `\n\n${shown.why}.`)
    + `\n\nMemory store: ${listing.store}\nOnly this store compiles (memory.dir when it is set, else the store with `
    + 'the most memory files); gate memories in other stores are never changed here.';
  const choice = await vscode.window.showWarningMessage(planTitle(plan), { modal: true, detail: forDisplayText(detail) }, 'Apply');
  if (choice !== 'Apply') return { ok: true, text: 'Cancelled: nothing was changed.', tone: '', quiet: true };
  if (torn()) return quiet;

  // On or off as it is now that the user has answered, immediately before the steps run: what the
  // record says and what the edit's failure advises. The install reads it once more for itself.
  const { gatesOn } = gatesSwitch();

  // Written down before the edit, so a host that goes down from here on leaves a record the next
  // activation reports. Not written, not started: without it an interrupted change says nothing.
  const started = new Date();
  try {
    writePendingGateChange({ at: started.toISOString(), pid: process.pid, store: listing.store,
      retire: plan.retire, restore: plan.restore, gatesOn });
  } catch (error) {
    return refused(`AI Acolyte could not record the change before making it (${error.message || error})`);
  }

  const touched = [...plan.retire, ...plan.restore];
  markGateEdits(listing.store, touched);
  let edited;
  try { edited = await runRecallStep(listing.runner, edit, { finish: true }); }
  finally { settleGateEdits(listing.store, touched); }
  if (torn()) return quiet;
  // Read whatever the exit status: the lines are the record of what recall.py WROTE.
  const done = parseEditOutput(edited.stdout);
  const shownDone = { ...done, retired: done.retired.map(forDisplay), restored: done.restored.map(forDisplay) };
  if (edited.err) {
    // Killed (the 60 s deadline, or from outside): recall.py names the files it wrote only once
    // it has written them all, and a kill puts nothing back. What it changed is not known.
    if (edited.err.killed || edited.err.signal) {
      const snapshot = done.snapshot || gateSnapshotSince(started);
      return { ok: false, text: `recall.py was stopped part way through the edit (${edited.err.killed ? 'it ran past 60 s' : `signal ${edited.err.signal}`}), `
        + 'so the memories may have been changed. '
        + (snapshot ? `The memory folder was snapshotted first, to ${snapshot}. ` : `No snapshot from it is in ${gateSnapshotRoot()}. `)
        + FINISH_ADVICE };
    }
    // As bin/wildcard-perms reads them. A `retired`/`restored` line names a file left changed. A
    // snapshot line alone means recall.py stopped past the snapshot and put back what it had
    // rewritten, and its own message says whether that worked, so no "nothing was changed" is
    // added to it. Neither means it refused before the snapshot, which precedes every write.
    if (done.retired.length || done.restored.length) {
      return { ok: false, text: changedButFailed({ stage: 'edit', detail: stepFailure(edited), ...shownDone, plan, gatesOn, advice: FINISH_ADVICE }) };
    }
    if (done.snapshot) {
      return { ok: false, text: `recall.py stopped the edit after the snapshot ${done.snapshot} (${stepFailure(edited)})` };
    }
    return refused(`recall.py refused the edit (${stepFailure(edited)})`);
  }
  const failed = (stage, detail, on) => ({ ok: false,
    text: changedButFailed({ stage, detail, ...shownDone, plan, gatesOn: on, advice: FINISH_ADVICE }) });
  // A successful edit can still have something to say: a snapshot it could not prune, kept.
  const warned = edited.stderr.trim() ? ` recall.py also said: ${edited.stderr.trim().slice(0, 600)}` : '';

  const compiled = await runRecallStep(listing.runner, compile);
  if (torn()) return quiet;
  if (compiled.err) return failed('compile', stepFailure(compiled), gatesSwitch().gatesOn);

  // What recall.py says it wrote, not what was asked for.
  const changed = [...shownDone.retired.map((file) => `retired ${file}`), ...shownDone.restored.map((file) => `restored ${file}`)];
  const snapshot = `Snapshot of the memory folder: ${done.snapshot || '(recall.py named none)'}`;
  // The install is the step on or off decides, so it reads the setting now, after the edit and the
  // compile: gates switched off while they ran stay off.
  const now = gatesSwitch();
  const { install } = gateSteps(plan, { gatesOn: now.gatesOn });
  if (install === 'none') {
    return { ok: true, tone: 'ok', text: `${changed.join(', ')}. ${now.why}, so nothing was installed: the change `
      + `takes effect when gates are turned on. ${snapshot}.${warned}` };
  }
  let installed;
  try { installed = installCompiledGates(install); }
  catch (error) { return failed('install', error.message || String(error), now.gatesOn); }
  if (installed.errors.length) return failed('install', installed.errors.join('; '), now.gatesOn);
  return { ok: true, tone: 'ok', text: `${changed.join(', ')}. ${loadsAfterInstall(installed.results)}. ${snapshot}.${warned}` };
}

// Compile and install: compile what the memories of the compile store hold now and install it
// while gates are on, with no memory edited. It is how a change whose compile or install failed is
// finished (FINISH_ADVICE), and a refresh for anyone who edited a gate by hand with no block
// installed, which the corpus watcher does not compile for.
async function runGateFinish(store, token) {
  const torn = () => deactivated || token.generation !== activationGeneration;
  const quiet = { ok: false, text: '', quiet: true };
  const listing = await readGateList();
  if (torn()) return quiet;
  if (!listing.gates) return { ok: false, text: `${String(listing.unavailable || listing.error).trim().replace(/\.$/, '')}. Nothing was compiled.` };
  if (listing.store !== store) {
    return { ok: false, text: `the store that compiles changed since the panel listed it: it showed ${forDisplay(store) || '(no store)'}, `
      + `and recall.py now reads ${forDisplay(listing.store) || '(no store)'}. Nothing was compiled.` };
  }
  const active = listing.gates.filter((gate) => gate.state === 'active').length;
  // With no gate active the empty result is what the memories hold, so it may empty the file.
  const compiled = await runRecallStep(listing.runner, ['--gates-compile', ...(active === 0 ? ['--gates-allow-empty'] : [])]);
  if (torn()) return quiet;
  if (compiled.err) return { ok: false, text: `the compile failed: ${stepFailure(compiled).replace(/\.$/, '')}. Nothing was installed.` };
  const now = gatesSwitch();
  if (!now.gatesOn) return { ok: true, tone: 'ok', text: `Compiled ${gatesWord(active)}. ${now.why}, so nothing was installed.` };
  let installed;
  try { installed = installCompiledGates(active > 0 ? 'on' : 'off'); }
  catch (error) { return { ok: false, text: `compiled ${gatesWord(active)}, but the install failed: ${error.message || error}` }; }
  if (installed.errors.length) return { ok: false, text: `compiled ${gatesWord(active)}, but the install failed: ${installed.errors.join('; ')}` };
  return { ok: true, tone: 'ok', text: `Compiled ${gatesWord(active)}. ${loadsAfterInstall(installed.results)}.` };
}

// ── the page ──────────────────────────────────────────────────────────────────

function gatesPanelHtml() {
  const nonce = crypto.randomBytes(16).toString('hex');
  // The dashboard's policy: nothing loads but the one script carrying this render's nonce.
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${nonce}'`,
  ].join('; ');

  // One template literal, as the dashboard is. The inline script below therefore holds no
  // backtick, no dollar-brace and no backslash: everything it shows arrives by postMessage,
  // already made safe to show, so it needs no pattern of its own.
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>AI Acolyte: memory gates</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground);
         background: var(--vscode-editor-background); font-size: 13px; padding: 14px 20px 0; max-width: 960px; }
  h1 { font-size: 16px; font-weight: 600; margin: 0 0 6px; }
  .muted { color: var(--vscode-descriptionForeground); font-size: 12px; }
  .intro { max-width: 72ch; margin-bottom: 10px; }
  #store { word-break: break-all; }
  #counts { margin-top: 4px; font-weight: 600; }
  .notice { margin: 10px 0 0; padding: 6px 10px; white-space: pre-wrap; overflow-wrap: anywhere;
            border-left: 3px solid var(--vscode-textBlockQuote-border, var(--vscode-panel-border, #888));
            background: var(--vscode-textBlockQuote-background, transparent); }
  .notice:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .notice.error { border-left-color: var(--vscode-errorForeground, #f85149); }
  .notice.ok { border-left-color: var(--vscode-charts-green, #3fb950); }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 10px 0; margin-top: 8px;
             border-bottom: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.25)); }
  /* After the list in the tab order, so Tab from the last gate reaches Apply, and sticky, so it
     stays in reach at the bottom of a long list. */
  .actions { position: sticky; bottom: 0; z-index: 1; display: flex; flex-wrap: wrap; gap: 8px; align-items: center;
             padding: 10px 0 14px; background: var(--vscode-editor-background);
             border-top: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.25)); }
  #filter { flex: 1 1 220px; min-width: 0; padding: 4px 8px; font: inherit; border-radius: 2px;
            color: var(--vscode-input-foreground); background: var(--vscode-input-background);
            border: 1px solid var(--vscode-input-border, var(--vscode-panel-border, transparent)); }
  #filter:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  button.act { padding: 5px 14px; border-radius: 2px; cursor: pointer; font: inherit;
               border: 1px solid var(--vscode-button-border, transparent);
               color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button.act:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  button.act.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button.act.secondary:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button.act:disabled { opacity: 0.5; cursor: not-allowed; }
  .gate { display: flex; gap: 10px; align-items: flex-start; padding: 10px 4px 10px 8px;
          border-bottom: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.25)); }
  /* A pending change is marked by an edge AND a word ("will retire"), never by hue alone. */
  .gate.changed { box-shadow: inset 3px 0 0 var(--vscode-charts-yellow, #d29922); }
  .gate input { margin: 2px 0 0; flex: 0 0 auto; }
  /* Memory text is anybody's: an unbroken 2,000-character description or a 160-character title
     breaks where it must instead of widening the page past the window. */
  .gate .body { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
  .head { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; }
  button.file { padding: 0; border: none; background: none; cursor: pointer; text-align: left; word-break: break-all;
                font-family: var(--vscode-editor-font-family); font-size: 12px; color: var(--vscode-textLink-foreground); }
  button.file:hover { text-decoration: underline; }
  .tag { font-size: 10px; text-transform: uppercase; letter-spacing: .04em; padding: 0 5px; border-radius: 3px;
         border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.4)); color: var(--vscode-descriptionForeground); }
  .tag.pending { border-color: var(--vscode-charts-yellow, #d29922); color: var(--vscode-foreground); }
  details { margin-top: 4px; }
  summary { cursor: pointer; }
  pre.text { margin: 6px 0 0; padding: 8px 10px; white-space: pre-wrap; word-break: break-word; border-radius: 3px;
             font-family: var(--vscode-editor-font-family); font-size: 12px;
             background: var(--vscode-textCodeBlock-background, rgba(127,127,127,0.1)); }
  .desc { margin-top: 4px; }
  /* The hidden attribute has to win over a display the class sets, or a hidden toolbar shows. */
  [hidden] { display: none !important; }
</style>
</head>
<body>
  <h1>AI Acolyte: memory gates</h1>
  <div class="muted intro">Uncheck a gate and apply to retire it: its memory's <code>scope: global</code>
    becomes <code>scope: retired</code>, nothing else in the file changes, it stops loading in CLAUDE.md and
    AGENTS.md from the next session (only in the one its <code>agents:</code> line names, for a gate that names
    one), and recall still finds it. Check it again to restore it, to the same agents. The memory folder is
    snapshotted before every change. Only the store below compiles: memory.dir when it is set, else the store
    with the most memory files. Gate memories in other stores are counted on the dashboard and never changed here.</div>
  <div class="muted" id="store"></div>
  <div id="counts"></div>
  <div class="notice" id="switchedOff" hidden></div>
  <div class="notice" id="notice" role="status" aria-live="polite" tabindex="-1">Loading the gate list…</div>
  <div class="toolbar" id="toolbar" hidden>
    <input id="filter" type="search" placeholder="Filter by file name or text" aria-label="Filter gates">
  </div>
  <div id="list"></div>
  <div class="muted" id="nomatch" hidden>No gate matches the filter.</div>
  <div class="actions" id="actions" hidden>
    <button class="act" id="apply" disabled>Apply changes</button>
    <button class="act secondary" id="revert" disabled>Revert</button>
    <button class="act secondary" id="finish" title="Compile what the memories hold now, and install it while memory gates are on">Compile and install</button>
  </div>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);

  // Every field a memory supplies (the file name, the title, the gate text, the description, a
  // problem) arrives already made safe to show by the extension, and reaches the page only through
  // textContent. Nothing on this page assigns innerHTML, so a gate that holds markup shows as the
  // characters it is. The real file name travels beside its label, for the messages posted back.
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function setNotice(text, tone) {
    const node = $('notice');
    node.textContent = String(text || '');
    node.className = 'notice' + (tone ? ' ' + tone : '');
    node.hidden = !text;
  }

  // The list as recall.py printed it (file to checked, which is scope: global), and the changes
  // made on top of it (file to the state wanted). Only a real change is kept in wanted, so its
  // size is what the Apply button counts. Both survive VS Code rebuilding the page on show.
  const saved = vscode.getState() || {};
  let loaded = new Map();
  const wanted = new Map((Array.isArray(saved.wanted) ? saved.wanted : [])
    .filter((pair) => Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'boolean'));
  let rows = [];
  let busy = false;
  let serial = 0;
  // The store the list came from. A request names it, and the extension refuses one whose store is
  // no longer the one that compiles.
  let listedStore = '';
  $('filter').value = typeof saved.filter === 'string' ? saved.filter : '';

  // Keyboard focus, remembered by what it was on rather than by element: a relist rebuilds every
  // row, and a control disabled while a change runs drops the focus to the page body. It is put
  // back after each rebuild and when the change ends, unless the user has moved it meanwhile.
  let focusKey = '';
  for (const id of ['filter', 'apply', 'revert', 'finish', 'notice']) $(id).dataset.focus = id;
  document.addEventListener('focusin', (event) => {
    const key = event.target && event.target.dataset ? event.target.dataset.focus : '';
    if (key) focusKey = key;
  });
  const usable = (node) => !!node && !node.disabled && !node.hidden && node.isConnected !== false;
  function restoreFocus() {
    if (busy || !focusKey) return;
    const active = document.activeElement;
    if (active && active !== document.body && usable(active)) return;
    let target = null;
    for (const row of rows) {
      if (row.node.hidden) continue;
      if (focusKey === 'box:' + row.file) target = row.box;
      if (focusKey === 'file:' + row.file) target = row.name;
    }
    if (!target && focusKey.indexOf(':') === -1) target = $(focusKey);
    // Apply is disabled once its change has gone through: the outcome is the next thing to read.
    if (!usable(target)) target = $('notice').textContent && !$('notice').hidden ? $('notice') : $('filter');
    if (usable(target)) target.focus();
  }

  function changes() {
    const retire = [];
    const restore = [];
    for (const [file, checked] of wanted) (checked ? restore : retire).push(file);
    return { retire: retire.sort(), restore: restore.sort() };
  }

  function update() {
    const { retire, restore } = changes();
    const count = retire.length + restore.length;
    const apply = $('apply');
    apply.disabled = busy || !count;
    apply.textContent = busy ? 'Applying…'
      : count ? 'Retire ' + retire.length + ', restore ' + restore.length : 'Apply changes';
    $('revert').disabled = busy || !count;
    $('finish').disabled = busy;
    for (const row of rows) row.box.disabled = busy;
    vscode.setState({ wanted: [...wanted], filter: $('filter').value });
  }

  function mark(row) {
    const change = wanted.has(row.file) ? (wanted.get(row.file) ? 'will restore' : 'will retire') : '';
    row.pending.textContent = change;
    row.pending.hidden = !change;
    row.node.className = change ? 'gate changed' : 'gate';
  }

  function gateRow(gate) {
    const file = String(gate.file);
    const label = String(gate.label || '');
    const id = 'gate-' + (serial++);
    const node = el('div', 'gate');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = wanted.has(file) ? wanted.get(file) : gate.state !== 'retired';
    box.dataset.focus = 'box:' + file;
    box.setAttribute('aria-label', 'Load ' + label + ' in every session');
    // The rule and the pending change, read out with the box, not only the file name.
    box.setAttribute('aria-describedby', id + '-title ' + id + '-pending');
    const body = el('div', 'body');
    const head = el('div', 'head');
    const name = el('button', 'file', label);
    name.type = 'button';
    name.title = 'Open ' + label;
    name.dataset.focus = 'file:' + file;
    name.addEventListener('click', () => vscode.postMessage({ type: 'openMemory', file }));
    head.appendChild(name);
    if (gate.state === 'retired') head.appendChild(el('span', 'tag', 'retired'));
    if (gate.only) head.appendChild(el('span', 'tag', String(gate.only)));
    if (gate.problem) {
      head.appendChild(el('span', 'tag', gate.state === 'excluded'
        ? 'left out for every agent: ' + gate.problem : 'agents: unreadable: ' + gate.problem));
    }
    if (label !== file) head.appendChild(el('span', 'tag', 'hidden characters in the name'));
    if (gate.hiddenText) head.appendChild(el('span', 'tag', 'hidden characters in the text, shown as ?'));
    const pending = el('span', 'tag pending');
    pending.id = id + '-pending';
    head.appendChild(pending);
    const details = el('details');
    const summary = el('summary');
    const title = el('b', '', String(gate.title || '') || '(no title line)');
    title.id = id + '-title';
    summary.appendChild(title);
    details.appendChild(summary);
    details.appendChild(el('pre', 'text', String(gate.text || '')));
    body.appendChild(head);
    body.appendChild(details);
    if (gate.description) body.appendChild(el('div', 'muted desc', String(gate.description)));
    node.appendChild(box);
    node.appendChild(body);
    const row = { file, node, box, name, pending,
      haystack: [label, gate.title, gate.text, gate.description, gate.only].map((part) => String(part || '').toLowerCase()).join(' ') };
    box.addEventListener('change', () => {
      if (box.checked === loaded.get(file)) wanted.delete(file); else wanted.set(file, box.checked);
      mark(row);
      update();
    });
    mark(row);
    return row;
  }

  function applyFilter() {
    const query = String($('filter').value || '').trim().toLowerCase();
    let shownRows = 0;
    for (const row of rows) {
      row.node.hidden = !!query && !row.haystack.includes(query);
      if (!row.node.hidden) shownRows += 1;
    }
    $('nomatch').hidden = !rows.length || shownRows > 0;
  }

  function render(msg) {
    listedStore = typeof msg.rawStore === 'string' ? msg.rawStore : '';
    $('store').textContent = msg.store ? 'Memory store (the one that compiles): ' + msg.store : '';
    $('list').textContent = '';
    rows = [];
    loaded = new Map();
    $('switchedOff').hidden = true;
    if (!Array.isArray(msg.gates)) {
      // No python, no recall.py, or a list that could not be read: a sentence and no checkboxes,
      // because a checkbox would claim a state nobody has read.
      $('toolbar').hidden = true;
      $('actions').hidden = true;
      $('counts').textContent = '';
      $('nomatch').hidden = true;
      setNotice(String(msg.unavailable || msg.error || 'The gate list could not be read.'), 'error');
      restoreFocus();
      return;
    }
    for (const gate of msg.gates) loaded.set(String(gate.file), gate.state !== 'retired');
    // A change made before the page was rebuilt, or before an apply listed again, is kept while it
    // still changes something. One the apply carried out is the listed state now, and drops.
    for (const [file, checked] of [...wanted]) {
      if (!loaded.has(file) || loaded.get(file) === checked) wanted.delete(file);
    }
    for (const gate of msg.gates) {
      const row = gateRow(gate);
      rows.push(row);
      $('list').appendChild(row.node);
    }
    let active = 0;
    let retired = 0;
    let leftOut = 0;
    let claude = 0;
    let codex = 0;
    for (const gate of msg.gates) {
      if (gate.state === 'retired') retired += 1;
      else if (gate.state === 'excluded') leftOut += 1;
      else {
        active += 1;
        if (gate.agents.indexOf('claude') !== -1) claude += 1;
        if (gate.agents.indexOf('codex') !== -1) codex += 1;
      }
    }
    $('counts').textContent = active + ' active, ' + retired + ' retired' + (leftOut ? ', ' + leftOut + ' left out' : '')
      + ' · CLAUDE.md loads ' + claude + ', AGENTS.md loads ' + codex;
    // Why none of these load now, when gates are off. A change is still made and compiled, and
    // never switches them on.
    const off = typeof msg.off === 'string' ? msg.off : '';
    $('switchedOff').textContent = off ? off + ', so none of these load now. A change here is still made and '
      + 'compiled, and takes effect when gates are turned on.' : '';
    $('switchedOff').hidden = !off;
    $('toolbar').hidden = false;
    $('actions').hidden = false;
    setNotice(msg.gates.length ? String(msg.warning || '')
      : 'No memory in this store holds a gate block with scope global or retired.', '');
    applyFilter();
    update();
    restoreFocus();
  }

  $('filter').addEventListener('input', () => { applyFilter(); update(); });
  $('apply').addEventListener('click', () => {
    const { retire, restore } = changes();
    if (busy || !(retire.length + restore.length)) return;
    busy = true;
    update();
    setNotice('', '');
    vscode.postMessage({ type: 'apply', store: listedStore, retire, restore });
  });
  $('revert').addEventListener('click', () => {
    wanted.clear();
    for (const row of rows) { row.box.checked = loaded.get(row.file); mark(row); }
    setNotice('', '');
    update();
  });
  $('finish').addEventListener('click', () => {
    if (busy) return;
    busy = true;
    update();
    setNotice('', '');
    vscode.postMessage({ type: 'finish', store: listedStore });
  });
  window.addEventListener('message', (event) => {
    const msg = event.data || {};
    if (msg.type === 'gates') render(msg);
    else if (msg.type === 'busy') { busy = msg.busy === true; update(); restoreFocus(); }
    else if (msg.type === 'result') setNotice(String(msg.text || ''), typeof msg.tone === 'string' ? msg.tone : (msg.ok ? 'ok' : 'error'));
  });
  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}

module.exports = { activate, deactivate };
