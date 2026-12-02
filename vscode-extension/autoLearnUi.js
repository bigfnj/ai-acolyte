'use strict';

// The shared modules live in two places depending on layout: `./src/` inside a packaged
// extension, where scripts/package.mjs copies repo-root src/ next to this file, and `../src/`
// in the repository, where that copy is generated and gitignored. This file is required
// DIRECTLY by several tests, so it has to resolve without help or a fresh checkout cannot run
// the suite at all — CI runs npm test before packaging, which is exactly that condition.
// extension.js keeps the flat `./src/` requires on purpose and is not an oversight: it reads
// `require('vscode')` at module scope, so it can only ever be loaded through a stub, and all
// seven test files that load it already redirect `./src/` in the same Module._load hook.
function requireShared(name) {
  try { return require(`./src/${name}`); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return require(`../src/${name}`);
  }
}

const { ruleMatches } = requireShared('permission-match');

const TARGETS = new Set(['claude', 'codex']);

function uniqueTargets(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((target) => TARGETS.has(target)))];
}

function candidateAppliedTargets(candidate, status = {}) {
  const direct = uniqueTargets(candidate?.appliedTo || candidate?.appliedTargets);
  const key = candidate?.key;
  if (!key) return direct;
  const fromStatus = ['claude', 'codex'].filter((target) =>
    Array.isArray(status?.applied?.[target]) && status.applied[target].includes(key));
  return uniqueTargets([...direct, ...fromStatus]);
}

function candidateEligibleTargets(candidate, enabledTargets = ['claude']) {
  const enabled = uniqueTargets(enabledTargets);
  if (Array.isArray(candidate?.eligibleTargets)) {
    const eligible = new Set(uniqueTargets(candidate.eligibleTargets));
    return enabled.filter((target) => eligible.has(target));
  }
  return enabled;
}

function candidatePendingTargets(candidate, status = {}, enabledTargets = ['claude']) {
  const eligible = candidateEligibleTargets(candidate, enabledTargets);
  if (Array.isArray(candidate?.pendingTargets)) {
    const pending = new Set(uniqueTargets(candidate.pendingTargets));
    return eligible.filter((target) => pending.has(target));
  }
  const applied = new Set(candidateAppliedTargets(candidate, status));
  return eligible.filter((target) => !applied.has(target));
}

function isCandidateComplete(candidate, status = {}, enabledTargets = ['claude']) {
  return candidatePendingTargets(candidate, status, enabledTargets).length === 0;
}

function unwrapApplication(result) {
  if (!result || typeof result !== 'object') return null;
  return result.application || result.apply || result;
}

function applicationSummary(...results) {
  const appliedKeys = new Set();
  const changedTargets = new Set();
  let fallbackCount = 0;
  // Summed across every result folded in here, because a scan that auto-applies and
  // then applies again produces two prunes and one toast. A `.bak` that could not be
  // deleted is the one outcome of backup pruning worth a word — the manager counts
  // it rather than throwing, because by then the policy is already written and a
  // locked file is not worth failing an apply over (src/auto-learn-manager.js:2085#Failures).
  // It had no reader until 2026-09-25, so "counted rather than thrown" meant
  // "swallowed".
  let backupsUnremovable = 0;
  for (const outer of results) {
    const result = unwrapApplication(outer);
    if (!result || typeof result !== 'object') continue;
    if (Array.isArray(result.appliedKeys)) {
      for (const key of result.appliedKeys) appliedKeys.add(key);
    } else if (Array.isArray(result.applied)) {
      for (const key of result.applied) appliedKeys.add(key);
    } else if (result.applied && typeof result.applied === 'object') {
      for (const key of [...(result.applied.claude || []), ...(result.applied.codex || [])]) {
        appliedKeys.add(key);
      }
    } else {
      const count = [result.appliedCount, result.count, result.changedCount]
        .find((value) => Number.isFinite(value));
      fallbackCount += count ?? (result.changed ? 1 : 0);
    }
    for (const target of uniqueTargets(result.changedTargets)) changedTargets.add(target);
    if (Number.isFinite(result.backupsUnremovable)) {
      backupsUnremovable += Math.max(0, result.backupsUnremovable);
    }
  }
  return {
    appliedCount: appliedKeys.size || fallbackCount,
    appliedKeys: [...appliedKeys],
    changedTargets: [...changedTargets],
    backupsUnremovable,
  };
}

function policyTargetLabel(value) {
  const targets = uniqueTargets(value);
  if (targets.includes('claude') && targets.includes('codex')) return 'Claude and Codex';
  if (targets.includes('claude')) return 'Claude';
  if (targets.includes('codex')) return 'Codex';
  return 'policy';
}

// "The policy was written and the housekeeping behind it was not."
//
// A `.bak` the pruner could not delete is counted rather than thrown, deliberately:
// by the time pruneBackups runs the policy file is already written, and failing an
// apply over a locked backup would be the worse outcome
// (src/auto-learn-manager.js:2081-2085#Failures, which says the count exists
// "so a degraded run says so instead of reporting a clean prune"). Counting it and then
// telling nobody is a third, separate thing, and it is what the code did until 2026-09-25:
// returned on every apply, read by nothing outside the tests.
//
// Appended to the toast already being shown rather than raised as its own. It is never
// the headline, and a second notification for a housekeeping fact trains the reader to
// dismiss both. Lives here, beside codexRestartSuffix, because the wording is the part
// worth testing and extension.js is not unit-reachable.
function backupPruneSuffix(summary) {
  // The finiteness test USED to sit in the guard below, after a `|| 0` that had
  // already turned NaN and undefined into zero — so `!Number.isFinite(failed)`
  // was left deciding one input, Infinity, which a count of failed unlinks
  // cannot produce. A condition that cannot fire is not a second line of
  // defence; it reads as one and is not.
  //
  // Moved into the normalisation, where it decides something on every call, and
  // the guard is now the single question this function actually asks.
  const raw = Number(summary?.backupsUnremovable);
  const failed = Number.isFinite(raw) ? Math.trunc(raw) : 0;
  if (failed <= 0) return '';
  return ' — ' + failed + ' old policy backup' + (failed === 1 ? '' : 's')
    + ' could not be removed (locked or read-only); the next apply retries them.';
}

function codexRestartSuffix(value) {
  return uniqueTargets(value).includes('codex')
    ? ' Restart Codex to load the changed rules.' : '';
}

function codexInventorySummary(inventory = {}) {
  const files = Array.isArray(inventory.files) ? inventory.files : [];
  const rules = Array.isArray(inventory.rules) ? inventory.rules : [];
  const suppressed = Math.max(0, Number(inventory.suppressionCount) || 0);
  return [
    `${rules.length} Codex rule${rules.length === 1 ? '' : 's'} in ${files.length} file${files.length === 1 ? '' : 's'}.`,
    `Current Auto Learn builds exclude grants overlapping ${suppressed} removed prefix${suppressed === 1 ? '' : 'es'} across workspaces.`,
    ...(inventory.pendingRemoval ? ['A Codex removal was interrupted. Finish it before changing other rules.'] : []),
    ...(inventory.pendingRestore ? ['A Codex restore was interrupted. Finish it in Restore Codex rules before changing other rules.'] : []),
    ...(Array.isArray(inventory.blindSpots) ? inventory.blindSpots.filter((note) => typeof note === 'string') : []),
  ].join('\n\n');
}

// The picker includes rules that cannot be removed, rather than making an
// unsupported file look empty. Selection of one of those rows only opens its
// explanation. A decision other than allow never gains a Remove action, even
// if a malformed worker response says it is removable.
function codexInventoryItems(inventory = {}, displayPath = (file) => file) {
  const files = Array.isArray(inventory.files) ? inventory.files : [];
  const rules = Array.isArray(inventory.rules) ? inventory.rules : [];
  const items = rules.map((rule) => {
    const file = files.find((entry) => entry.path === rule.path);
    const removable = !inventory.pendingRemoval && rule.decision === 'allow' && rule.removable === true && file?.supported === true;
    const reason = inventory.pendingRemoval ? 'Finish the interrupted removal before changing rules.' : removable ? null : rule.reason || file?.reason ||
      (rule.decision !== 'allow' ? 'Only allow rules can be removed here.' : 'This rule is read-only.');
    return {
      label: JSON.stringify(rule.pattern),
      description: `Codex · ${rule.decision} · ${rule.owned ? 'Acolyte' : 'existing rule'}${removable ? '' : ' · read-only'}`,
      detail: `${displayPath(rule.path)}${reason ? ' · ' + reason : ''}`,
      rule, removable, reason,
    };
  });
  for (const file of files.filter((entry) => !entry.supported)) items.push({
    label: displayPath(file.path), description: 'Codex · read-only file',
    detail: file.reason || 'This file cannot be safely edited here.', file, removable: false,
  });
  if (inventory.pendingRemoval) items.unshift({
    label: 'Finish interrupted Codex removal', description: 'Codex · removal needs attention',
    detail: inventory.reason || 'Finish the removal you already confirmed before changing other rules.',
    resume: true, removable: false,
  });
  items.push({ label: 'About this Codex inventory', description: 'Scope and removed prefixes',
    detail: codexInventorySummary(inventory), about: true, removable: false });
  return items;
}

function codexInventoryDetail(item, inventory, displayPath = (file) => file) {
  if (item.resume) return [item.detail,
    'This finishes the previously confirmed removal. If the affected files have changed, review them before trying again.',
    'Restart Codex after removal; active sessions may cache rules.', codexInventorySummary(inventory)].join('\n\n');
  if (item.about) return codexInventorySummary(inventory);
  if (item.file) return [displayPath(item.file.path), item.detail, codexInventorySummary(inventory)].join('\n\n');
  const rule = item.rule;
  return [
    `Codex prefix: ${JSON.stringify(rule.pattern)}`,
    `Decision: ${rule.decision}`,
    `File: ${displayPath(rule.path)}`,
    `Source: ${rule.owned ? 'Acolyte' : 'existing file rule'}`,
    item.removable
      ? 'Current Auto Learn builds will not re-add overlapping prefixes in any workspace. Other matching rules can still allow the command. Restart Codex after removal; active sessions may cache rules.'
      : item.reason,
    !item.removable && codexInventorySummary(inventory),
  ].filter(Boolean).join('\n\n');
}

function codexRemovalExplanation(candidate) {
  return candidate?.codexSuppressed === true
    ? 'Codex grant withheld because this command family overlaps a removed prefix. Current Auto Learn builds will not re-add it.'
    : null;
}

function codexRemovalNote(candidates) {
  const count = (Array.isArray(candidates) ? candidates : []).filter((candidate) => candidate.codexSuppressed === true).length;
  return count ? ` (${count} command ${count === 1 ? 'family' : 'families'} excluded from Codex by a prior rule removal)` : '';
}

// Delegates to the shared matcher so the dashboard reads policy the same way
// the wildcarding pass does. See docs/claude-code-permissions.md: the `:*` and
// ` *` spellings are one rule, and a lone trailing ` *` also matches the bare
// command.
function permissionMatches(permission, rule) {
  return ruleMatches(rule, permission);
}

function claudePermissionDecision(settings, permissions) {
  const probes = [...new Set((Array.isArray(permissions) ? permissions : [permissions])
    .filter((value) => typeof value === 'string' && value))];
  const configured = settings?.permissions || {};
  const matches = {};
  for (const tier of ['deny', 'ask', 'allow']) {
    const rules = Array.isArray(configured[tier]) ? configured[tier] : [];
    matches[tier] = rules.filter((rule) => probes.some((probe) => permissionMatches(probe, rule)));
  }
  const decision = matches.deny.length ? 'deny'
    : matches.ask.length ? 'ask'
      : matches.allow.length ? 'allow' : 'default';
  return { decision, matches };
}

// Which of the selected candidates warrant a confirmation step.
//
// Deliberately keyed off risk and policy override, not off `autoSafe`. Auto-safe
// answers "may a machine apply this unattended"; a human ticking rows in a picker
// has already answered that. Once auto-safe narrowed to suffix-closed roots,
// nothing reaching this list is ever auto-safe, so an autoSafe-keyed prompt fired
// on every selection — an unavoidable confirmation is a click-through, not a gate.
//
// A plain read-only grant with no override is what the review list is *for*, so it
// passes silently. Everything else is named, so the prompt says what it is warning
// about instead of describing the selection in the abstract.
function selectionsNeedingConfirmation(candidates, overrideFor = () => null) {
  return (Array.isArray(candidates) ? candidates : [])
    .filter(Boolean)
    .map((candidate) => ({ candidate, override: overrideFor(candidate) || null }))
    .filter((entry) => entry.override || entry.candidate.risk !== 'read-only');
}

function claudeDecisionExplanation(assessment) {
  const matches = assessment?.matches || { deny: [], ask: [], allow: [] };
  const list = (tier) => matches[tier]?.length ? matches[tier].join(', ') : 'none';
  const evidence = `Matches — deny: ${list('deny')}; ask: ${list('ask')}; allow: ${list('allow')}.`;
  switch (assessment?.decision) {
    case 'deny':
      return `Claude decision: DENY. Deny wins over ask and allow. ${evidence}`;
    case 'ask':
      return `Claude decision: ASK. Ask wins over allow when no deny matches, so a prompt is expected. ${evidence}`;
    case 'allow':
      return `Claude decision: ALLOW. No deny or ask rule matched. ${evidence}`;
    default:
      return `Claude decision: DEFAULT. No deny, ask, or allow rule matched; session/default policy decides. ${evidence}`;
  }
}

function codexCheckVariants(shell, command, invocation, powershellExecutable) {
  const variants = [];
  const argv = Array.isArray(invocation?.argv) ? invocation.argv.map(String) : [];
  if (argv.length) variants.push({ label: 'normalized command argv', argv });
  if (shell === 'PowerShell' && powershellExecutable && command) {
    variants.push({
      label: 'Windows PowerShell host argv',
      argv: [String(powershellExecutable), '-Command', String(command)],
    });
  }
  return variants;
}

function codexExecpolicyArgs(ruleFiles, argv) {
  const rules = Array.isArray(ruleFiles) ? ruleFiles.map(String) : [];
  const command = Array.isArray(argv) ? argv.map(String) : [];
  return [
    'execpolicy', 'check', '--pretty',
    ...rules.flatMap((file) => ['--rules', file]),
    '--', ...command,
  ];
}

// The single definition of "what Review will actually show you". The card tile,
// the button badge, the scan summary and the picker all read from here: a count
// that includes candidates the picker then hides is a promise the button cannot
// keep, and sends you to an empty list.
function reviewableCandidates(candidates, status = {}, requiredTargets = ['claude'], settings = null) {
  const ready = (Array.isArray(candidates) ? candidates : [])
    .filter((candidate) => (candidate.meetsThreshold || candidate.disposition !== 'observe') &&
      !isCandidateComplete(candidate, status, requiredTargets));
  // A candidate an existing allow rule already covers is noise: granting
  // `Bash(rg --files *)` under an existing `Bash(rg *)` changes no prompt, and
  // the wildcarding pass prunes the entry on its next run while the claims
  // registry keeps claiming it.
  //
  // Only user settings are visible here, so this hides redundancy, never risk:
  // the worst case is a family staying in the list that did not need to.
  const claudeCovered = (candidate) => Boolean(candidate.claudePermission) &&
    claudePermissionDecision(settings, candidate.claudePermission).decision === 'allow';
  // Coverage is per target, and the Claude allow list only answers for Claude.
  // A family already allowed there can still owe Codex a rule, and hiding it on
  // the strength of the Claude entry alone meant the Codex grant could never be
  // made: the picker was the only route to it. Nothing here can read Codex
  // policy, so a pending Codex target is never assumed to be covered.
  const isCovered = (candidate) => {
    const pending = candidatePendingTargets(candidate, status, requiredTargets);
    return pending.length > 0 &&
      pending.every((target) => target === 'claude' && claudeCovered(candidate));
  };
  const covered = [];
  const uncovered = [];
  for (const candidate of ready) {
    if (isCovered(candidate)) covered.push(candidate);
    else uncovered.push(candidate);
  }
  return { ready, covered, candidates: uncovered };
}

// Rows for Review's read-only "Show covered" list: `covered` from the function above,
// each with the allow rule(s) that cover it. Every family in that list was judged
// 'allow' by claudePermissionDecision on these same settings, so `matches.allow` is
// never empty here and is the answer to "covered by what?". The rule goes in the
// description, which is matched when filtering and truncated after the label.
function coveredFamilyItems(covered, settings) {
  return (Array.isArray(covered) ? covered : []).map((candidate) => {
    const rules = claudePermissionDecision(settings, candidate.claudePermission).matches.allow;
    const runs = candidate.counts?.success ?? candidate.successfulRuns ?? 0;
    return {
      label: candidate.claudePermission,
      description: `covered by ${rules.join(', ')}`,
      detail: [`${runs} successful ${runs === 1 ? 'run' : 'runs'}`, candidate.risk,
        candidate.autoSafe ? 'safe' : null].filter(Boolean).join(' · '),
    };
  });
}

// What Review has to say about the families it cannot offer at all. A managed
// ask outranks any grant written from here, so such a family is withheld from
// the picker; withholding it *silently* was the defect. The prompts keep
// arriving, Review shows nothing, and an allow entry the user already wrote
// looks like it simply failed.
function managedBlockedNote(managed) {
  const summary = managed || {};
  // Degraded must announce itself. Unreadable means the check did not run,
  // which is not the same answer as nothing being blocked.
  if (summary.degraded) return ' (managed policy unreadable — the blocked-family check did not run)';
  const blocked = Array.isArray(summary.inertFamilies) ? summary.inertFamilies : [];
  if (!blocked.length) return '';
  // A count with no route to the list is a dead end, and a quick-pick title
  // cannot be clicked, so name the command that shows it.
  // The quoted name must be the palette title VERBATIM, prefix included. The
  // 2026-09-25 rename put "AI Acolyte: " on all 17 contributed titles and left
  // this string behind, so the note named a command no title matched. The
  // palette fuzzy-matches, so it still found it -- which is why nothing noticed.
  return ` (${blocked.length} blocked by managed policy — run "AI Acolyte: Auto Learn - Show` +
    ' families blocked by managed policy")';
}

// The detail behind that note. Names the managed rule, because a verdict alone
// leaves the reader hunting through a few hundred entries for the one that beat
// them.
function managedBlockedDetail(managed) {
  const summary = managed || {};
  const lines = [`Managed policy: ${summary.path || 'none on disk'}`, ''];
  if (summary.degraded) {
    lines.push(`Could not parse this file, so nothing below was checked: ${summary.error || 'unknown error'}`);
    return lines;
  }
  const blocked = Array.isArray(summary.inertFamilies) ? summary.inertFamilies : [];
  lines.push('Blocked command families (a managed rule outranks any grant written here):');
  if (!blocked.length) lines.push('  none');
  for (const family of blocked) {
    const runs = `${family.runs} successful ${family.runs === 1 ? 'run' : 'runs'}`;
    lines.push(`  ${family.permission} — ${runs} — managed ${family.decision}: ${family.rule}`);
  }
  const dead = Array.isArray(summary.deadAllowEntries) ? summary.deadAllowEntries : [];
  if (dead.length) {
    lines.push('');
    lines.push('Allow entries already in your settings that the same rules outrank.');
    lines.push('Left in place deliberately: this policy file is a client-refreshed cache,');
    lines.push('and deleting a live grant because a stale copy calls it dead is the worse');
    lines.push('failure. Remove them yourself if you want the list shorter.');
    for (const entry of dead) {
      lines.push(`  ${entry.permission} — managed ${entry.decision}: ${entry.rule}`);
    }
  }
  return lines;
}

// The derived-guidance card. Two states worth distinguishing and one worth
// refusing to invent: pending items are a decision waiting on a human, accepted
// items are lines already living in that human's instruction file, and an empty
// derivation is NOT "nothing is wrong" — it usually means no managed rule has
// cost enough prompts yet, which is the good outcome and should read that way.
function derivedGuidanceSummary(review) {
  const value = review || {};
  const pending = Array.isArray(value.pending) ? value.pending : [];
  const accepted = Array.isArray(value.accepted) ? value.accepted : [];
  if (value.degraded && (!value.policies || (!pending.length && !accepted.length))) return 'managed policy unreadable, so nothing could be derived';
  if (value.policy !== 'present') return 'no managed policy, so there is nothing to mitigate';
  if (!pending.length && !accepted.length) {
    const threshold = Number.isFinite(value.threshold) ? value.threshold : 50;
    return value.policies?.codex === 'present'
      ? `no known mitigation has reached ${threshold} observed runs or Claude prompts`
      : `no managed rule has cost ${threshold} prompts, so there is nothing worth a standing instruction`;
  }
  const parts = [];
  if (pending.length) parts.push(`${pending.length} to review`);
  if (accepted.length) parts.push(`${accepted.length} installed`);
  if (value.degraded) parts.push('some managed policy could not be read');
  return parts.join(', ');
}

// Quick-pick rows. The measured count goes in the description rather than the
// detail, because it is the single fact the decision turns on and a detail line
// is truncated first.
function derivedGuidanceItems(review) {
  const value = review || {};
  const accepted = new Set(Array.isArray(value.accepted) ? value.accepted : []);
  const declined = new Set(Array.isArray(value.declined) ? value.declined : []);
  return (Array.isArray(value.mitigations) ? value.mitigations : [])
    .filter((item) => item && typeof item.id === 'string')
    .map((item) => {
      const state = accepted.has(item.id) ? 'installed'
        : declined.has(item.id) ? 'declined' : 'not yet decided';
      return {
        id: item.id,
        label: item.title || item.id,
        description: item.agent === 'codex' ? `Codex · ${item.observedRuns} observed runs · ${state}` : `${item.prompts} prompts — ${state}`,
        detail: item.body || '',
        rule: item.agent === 'codex' ? 'Codex' : item.rule,
        state,
      };
    });
}

// The managed half of "why did this prompt?". A user allow entry really does
// match, so the precedence answer alone reads as "this should not have
// prompted", which is worse than saying nothing: it sends the reader looking for
// a bug in their own settings. Name the managed rule instead. Returns null when
// the policy has nothing to say, so the caller adds no paragraph.
function managedPromptExplanation(explanation) {
  const managed = explanation || {};
  if (managed.degraded) return 'Your managed policy file could not be parsed, so it could not be ' +
    'checked. A managed rule may still be the cause.';
  if (managed.policy !== 'present') return null;
  if (!managed.override) {
    return managed.verdict === 'redundant'
      ? 'A managed allow rule already covers this command, so the local grant was never needed.'
      : null;
  }
  const { decision, rule } = managed.override;
  return `Your managed policy ${decision === 'deny' ? 'DENIES' : 'ASKS on'} this command: ${rule}\n` +
    'Managed settings outrank user settings and evaluate deny, then ask, then allow, so this ' +
    'wins no matter what your allow list says.' +
    (decision === 'deny'
      ? ' No rule you can write will permit it.'
      : ' No rule you can write will stop the prompt, and "don\'t ask again" cannot either.');
}

module.exports = {
  applicationSummary,
  backupPruneSuffix,
  managedBlockedNote,
  managedBlockedDetail,
  managedPromptExplanation,
  reviewableCandidates,
  coveredFamilyItems,
  candidateEligibleTargets,
  candidatePendingTargets,
  claudeDecisionExplanation,
  claudePermissionDecision,
  codexCheckVariants,
  codexExecpolicyArgs,
  codexRestartSuffix,
  codexInventoryItems,
  codexInventoryDetail,
  codexRemovalExplanation,
  codexRemovalNote,
  derivedGuidanceItems,
  derivedGuidanceSummary,
  isCandidateComplete,
  permissionMatches,
  policyTargetLabel,
  selectionsNeedingConfirmation,
  uniqueTargets,
};
