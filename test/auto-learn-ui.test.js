'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  applicationSummary, backupPruneSuffix, candidateEligibleTargets, candidatePendingTargets,
  claudeDecisionExplanation,
  claudePermissionDecision, codexCheckVariants, codexExecpolicyArgs, codexRestartSuffix,
  isCandidateComplete, managedBlockedDetail, managedBlockedNote, managedPromptExplanation,
  policyTargetLabel, reviewableCandidates,
} = require('../vscode-extension/autoLearnUi');

// Regression: the Review badge counted every candidate with a 'review'
// disposition, but the picker hides the ones an existing allow rule already
// covers. "Review (30)" opening a list of 1 is the button lying about its own
// scope — both must read from reviewableCandidates.
test('the review count matches what the picker will actually show', () => {
  const settings = { permissions: { allow: ['Bash(rg *)', 'Bash(git *)'], deny: [] } };
  const candidates = [
    // Already covered by Bash(rg *) — hidden from the picker, so not counted.
    { key: 'rg\0--files', claudePermission: 'Bash(rg --files *)', disposition: 'review', meetsThreshold: true },
    // Already covered by Bash(git *).
    { key: 'git\0status', claudePermission: 'Bash(git status *)', disposition: 'review', meetsThreshold: true },
    // Genuinely new — the only thing the picker offers.
    { key: 'tokei\0.',    claudePermission: 'Bash(tokei *)',      disposition: 'review', meetsThreshold: true },
    // Below threshold and still observing — not ready either way.
    { key: 'fd\0-e',      claudePermission: 'Bash(fd *)',         disposition: 'observe', meetsThreshold: false },
  ];

  let coverageChecks = 0;
  const result = reviewableCandidates(candidates, {}, ['claude'], {
    get permissions() { coverageChecks++; return settings.permissions; },
  });
  assert.equal(coverageChecks, 3, 'each ready Claude candidate gets one coverage decision');
  assert.equal(result.candidates.length, 1, 'only the uncovered candidate is offered');
  assert.equal(result.candidates[0].claudePermission, 'Bash(tokei *)');
  assert.equal(result.covered.length, 2, 'covered candidates are reported, not silently dropped');
  assert.equal(result.ready.length, 3, 'the observing candidate is not ready');
});

test('with no settings to compare against, nothing is treated as covered', () => {
  const candidates = [
    { key: 'rg\0--files', claudePermission: 'Bash(rg --files *)', disposition: 'review', meetsThreshold: true },
  ];
  assert.equal(reviewableCandidates(candidates, {}, ['claude'], null).candidates.length, 1);
  assert.equal(reviewableCandidates([], {}, ['claude'], null).candidates.length, 0);
});

test('candidate completion honors manager eligible and pending targets', () => {
  const candidate = {
    key: 'git\0status', eligibleTargets: ['claude'], pendingTargets: [],
  };
  assert.equal(isCandidateComplete(candidate, {}, ['claude', 'codex']), true);
  assert.deepEqual(candidatePendingTargets({
    ...candidate, pendingTargets: ['claude'],
  }, {}, ['claude', 'codex']), ['claude']);
});

// candidateEligibleTargets, pinned directly, because nothing could reach the branch
// that matters through candidatePendingTargets. MEASURED on 2026-09-25: replacing its
// body with `return uniqueTargets(enabledTargets)` -- i.e. dropping the intersection
// with the candidate's own eligibility -- left all 696 tests green. It was on
// test/dead-exports.test.js's PENDING_REMOVAL list at the time, and that survival is
// what took it off: a name whose mutation nothing notices is a coverage gap, not dead
// weight. Eleven of the thirteen names on that list died under the same treatment and
// were deleted; this one and readBypassState earned a test instead.
//
// Why the existing tests above cannot see it: every one of them hands over a candidate
// that already carries `pendingTargets`, and that array short-circuits the fallback
// path. The intersection only decides an outcome when pendingTargets is absent, or
// when it names a target the candidate is not eligible for — both of which are
// exactly what a candidate from an older state file or a half-updated worker looks
// like, which is why the helper is defensive in the first place.
//
// THE RULE: enablement never WIDENS eligibility. A Claude-only family must not become
// pending for Codex just because the Codex target is switched on.
test('enabling a target never makes a candidate eligible for it', () => {
  // Eligible for Claude alone, both targets enabled, nothing applied yet.
  const claudeOnly = { key: 'tokei\0.', eligibleTargets: ['claude'] };
  assert.deepEqual(candidateEligibleTargets(claudeOnly, ['claude', 'codex']), ['claude'],
    'witness:eligible-intersection -- the candidate was widened to a target it is not eligible for');
  assert.deepEqual(candidatePendingTargets(claudeOnly, {}, ['claude', 'codex']), ['claude'],
    'a Claude-only family was left pending for Codex, so it can never read as complete');

  // The other direction: a pendingTargets array that names a target the candidate is
  // NOT eligible for. A stale state file can carry this; it must not survive.
  const stale = { key: 'tokei\0.', eligibleTargets: ['claude'], pendingTargets: ['claude', 'codex'] };
  assert.deepEqual(candidatePendingTargets(stale, {}, ['claude', 'codex']), ['claude']);

  // And the narrowing direction still holds: a candidate eligible for both, with only
  // Claude enabled, is pending for Claude alone.
  const both = { key: 'tokei\0.', eligibleTargets: ['claude', 'codex'] };
  assert.deepEqual(candidateEligibleTargets(both, ['claude']), ['claude']);
  // An empty eligibility list is a real manager output
  // (auto-learn-manager.test.js:888#kept.eligibleTargets) and means "nowhere", not "anywhere".
  assert.deepEqual(candidateEligibleTargets({ key: 'x', eligibleTargets: [] }, ['claude', 'codex']), []);
});

test('candidate completion falls back to per-target applied state', () => {
  const candidate = { key: 'rg\0--files' };
  const status = { applied: { claude: ['rg\0--files'], codex: [] } };
  assert.deepEqual(candidatePendingTargets(candidate, status, ['claude', 'codex']), ['codex']);
});

test('application summary includes scan auto-application and later apply', () => {
  assert.deepEqual(applicationSummary(
    { application: { appliedKeys: ['git\0status'], changedTargets: ['claude'] } },
    { appliedKeys: ['rg\0--files'], changedTargets: ['codex'] },
  ), {
    appliedCount: 2,
    appliedKeys: ['git\0status', 'rg\0--files'],
    changedTargets: ['claude', 'codex'],
    backupsUnremovable: 0,
  });
});

// A backup the pruner could not delete is the one outcome of backup pruning worth
// saying out loud, and it is the reason the manager counts the failures instead of
// throwing after a policy write that already succeeded. It was returned on every apply
// and on nothing else: no reader in the extension, none in the CLI beyond the raw JSON
// dump, none anywhere. Summed HERE because one user action can produce two prunes — a
// scan that auto-applies and then an explicit apply behind it fold into one toast, and
// reporting whichever came last would under-count.
//
// THE MUTATION: return the summary without `backupsUnremovable`, or take it from the
// last result instead of summing. Both fail the 5 below.
test('a backup the pruner could not delete is counted across every result folded in', () => {
  const summary = applicationSummary(
    { application: { appliedKeys: ['git\0status'], changedTargets: ['claude'], backupsUnremovable: 2 } },
    { appliedKeys: ['rg\0--files'], changedTargets: ['codex'], backupsUnremovable: 3 },
  );
  assert.equal(summary.backupsUnremovable, 5,
    'witness:backup-prune-failures -- two prunes, one toast, and the count has to be both');

  // Junk and absence both read as zero rather than as NaN in a user-facing string.
  assert.equal(applicationSummary({ changed: true }).backupsUnremovable, 0);
  assert.equal(applicationSummary({ changed: true, backupsUnremovable: 'lots' }).backupsUnremovable, 0);
  assert.equal(applicationSummary({ changed: true, backupsUnremovable: -4 }).backupsUnremovable, 0);
});

// And what the reader is actually told when it happens.
//
// The suffix is silent on the overwhelmingly common zero, because a housekeeping line
// printed on every apply is a line nobody reads by the third one. That makes the
// non-zero case the whole test: a control that can run degraded has to SAY so, and the
// only thing standing between "counted rather than thrown" and "swallowed" is this
// string reaching a toast.
//
// THE MUTATION: return '' unconditionally from backupPruneSuffix, or drop the
// `+ backupPruneSuffix(...)` from autoLearnApplicationMessage. The first fails here;
// the second fails the source check below it.
test('a prune that could not delete a backup says so, and only then', () => {
  assert.equal(backupPruneSuffix({ backupsUnremovable: 0 }), '',
    'a clean prune is the normal case and must not add a word');
  assert.equal(backupPruneSuffix({}), '');
  assert.equal(backupPruneSuffix(null), '');
  assert.equal(backupPruneSuffix({ backupsUnremovable: 'lots' }), '',
    'junk reads as nothing to report, never as NaN in a user-facing sentence');
  // The one input the old `|| 0` did NOT flatten, and therefore the only input
  // the separate `!Number.isFinite(failed)` guard ever decided. That guard has
  // moved into the normalisation, where it decides on every call rather than on
  // one value a count of failed unlinks cannot produce; this pins that the move
  // kept the answer.
  //
  // THE MUTATION: normalise with `Number(...) || 0` again and drop the
  // finiteness test. This then reads "Infinity old policy backups".
  assert.equal(backupPruneSuffix({ backupsUnremovable: Infinity }), '',
    'witness:backup-prune-suffix -- a non-finite count reached the sentence');
  assert.equal(backupPruneSuffix({ backupsUnremovable: -3 }), '',
    'a negative count is junk too, and says nothing');

  const one = backupPruneSuffix({ backupsUnremovable: 1 });
  assert.match(one, /1 old policy backup could not be removed/,
    `witness:backup-prune-suffix -- the degraded prune said "${one}"`);
  assert.match(one, /locked or read-only/, 'and it says what to look for');
  assert.match(one, /next apply retries them/, 'and that it is not permanent');
  assert.match(backupPruneSuffix({ backupsUnremovable: 4 }), /4 old policy backups could/,
    'the plural is not hard-coded singular');

  // It has to reach a sentence, not just exist. autoLearnApplicationMessage is the
  // shared builder behind the apply toast and every one of its four return paths.
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'vscode-extension', 'extension.js'), 'utf8');
  const builder = source.slice(
    source.indexOf('function autoLearnApplicationMessage('),
    source.indexOf('async function runAutoLearnScan('));
  assert.ok(builder.includes('function autoLearnApplicationMessage('),
    'witness:backup-prune-suffix -- the builder was not located, so the count below is 0 '
    + 'for the wrong reason');
  // EVERY return, individually. Counting mentions is not enough and was measured not to
  // be: dropping `+ housekeeping` from one of the three paths leaves the total unchanged,
  // because the `const housekeeping = ...` declaration is itself one of the mentions.
  const returns = builder.split(/\breturn\b/).slice(1)
    // Cut at a semicolon that ENDS A LINE, not the first one: the first return path
    // carries a template literal whose own prose contains "; no policy file changed",
    // and cutting there truncated the expression before the suffix, failing against
    // correct code.
    .map((tail) => { const at = tail.search(/;[^\S\r\n]*[\r\n]/); return at < 0 ? tail : tail.slice(0, at); });
  assert.ok(returns.length >= 3,
    `only ${returns.length} return paths found in the message builder; it was not parsed`);
  const bare = returns.filter((expression) => !/housekeeping|backupPruneSuffix/.test(expression));
  assert.deepEqual(bare, [],
    `${bare.length} of ${returns.length} return paths in autoLearnApplicationMessage drop the `
    + 'housekeeping suffix, so a user on that path is told the apply was clean when a backup '
    + `could not be removed: ${bare.map((e) => e.trim().slice(0, 60)).join(' | ')}`);
});
test('Claude permission analysis reports deny then ask then allow precedence', () => {
  const settings = { permissions: {
    allow: ['Bash(git *)'], ask: ['Bash(git push *)'], deny: ['Bash(git push --force *)'],
  } };
  assert.equal(claudePermissionDecision(settings, 'Bash(git push --force origin)').decision, 'deny');
  assert.equal(claudePermissionDecision(settings, 'Bash(git push origin)').decision, 'ask');
  assert.equal(claudePermissionDecision(settings, 'Bash(git status)').decision, 'allow');
  assert.equal(claudePermissionDecision(settings, 'Bash(rg TODO)').decision, 'default');
  assert.match(
    claudeDecisionExplanation(claudePermissionDecision(settings, 'Bash(git push origin)')),
    /ASK.*Ask wins over allow.*prompt is expected/,
  );
});

test('the Claude permission verdict carries only what its callers read', () => {
  // A `precedence` array rode along until 2026-10-13 that no caller read:
  // extension.js destructures `decision`, claudeDecisionExplanation reads
  // `decision` and `matches`, and the review-list filter reads `decision`. The
  // order it restated is the ternary that computes `decision`, so a second copy
  // could only ever drift from the one that decides.
  const verdict = claudePermissionDecision({ permissions: { allow: ['Bash(git *)'] } }, 'Bash(git status)');
  assert.deepEqual(Object.keys(verdict).sort(), ['decision', 'matches']);
  assert.deepEqual(verdict.matches, { deny: [], ask: [], allow: ['Bash(git *)'] });
});

// The review list drops candidates an existing allow rule already covers. That
// suppression reuses the same precedence check, so pin the shapes it depends on:
// a candidate permission is a *wildcard* string, and coverage means an existing
// rule matches it, not that the two are equal.
test('an existing root wildcard reports a narrower candidate as already covered', () => {
  const settings = { permissions: { allow: ['Bash(rg *)', 'Bash(git *)', 'Bash(tokei *)'] } };
  const covered = (permission) =>
    claudePermissionDecision(settings, permission).decision === 'allow';

  assert.equal(covered('Bash(rg --files *)'), true, 'covered by Bash(rg *)');
  assert.equal(covered('Bash(git status *)'), true, 'covered by Bash(git *)');
  assert.equal(covered('Bash(tokei *)'), true, 'covered exactly');
  assert.equal(covered('Bash(whoami *)'), false, 'nothing grants this yet');

  // Coverage must not swallow a family a deny or ask rule governs — those still
  // need to reach review so the user learns why the prompt persists.
  const guarded = { permissions: {
    allow: ['Bash(git *)'], ask: ['Bash(git push *)'], deny: ['Bash(git push --force *)'],
  } };
  assert.equal(claudePermissionDecision(guarded, 'Bash(git push *)').decision, 'ask');
  assert.equal(claudePermissionDecision(guarded, 'Bash(git push --force *)').decision, 'deny');
});

// The confirmation gate used to key off `autoSafe`, which asks whether a machine
// may apply something unattended — the wrong question for a human who has just
// ticked rows in a picker. After auto-safe narrowed to suffix-closed roots,
// nothing in the review list is ever auto-safe, so the prompt fired on every
// selection and could not be avoided.
test('confirmation is driven by risk and override, never by auto-safe eligibility', () => {
  const { selectionsNeedingConfirmation } = require('../vscode-extension/autoLearnUi');
  const readOnly = { key: 'a', risk: 'read-only', autoSafe: false, claudePermission: 'Bash(rg *)' };
  const network = { key: 'b', risk: 'network', autoSafe: false, claudePermission: 'Bash(curl *)' };

  // A plain read-only grant is exactly what the review list is for: no prompt,
  // even though it is not auto-safe.
  assert.deepEqual(selectionsNeedingConfirmation([readOnly]), []);
  // Risk is what earns the prompt.
  assert.deepEqual(
    selectionsNeedingConfirmation([readOnly, network]).map((e) => e.candidate.key), ['b']);
  // An auto-safe candidate is not special-cased either way — only its risk counts.
  assert.deepEqual(
    selectionsNeedingConfirmation([{ ...readOnly, autoSafe: true }]), []);

  // A policy override earns the prompt on its own, so a grant the current deny
  // or ask rules would defeat is never applied silently.
  const overridden = selectionsNeedingConfirmation(
    [readOnly], (candidate) => (candidate.key === 'a' ? 'deny' : null));
  assert.deepEqual(overridden, [{ candidate: readOnly, override: 'deny' }]);

  assert.deepEqual(selectionsNeedingConfirmation([]), []);
  assert.deepEqual(selectionsNeedingConfirmation(undefined), []);
});

test('Codex Why checks normalized argv and the Windows PowerShell host wrapper', () => {
  assert.deepEqual(codexCheckVariants(
    'PowerShell', 'Get-ChildItem -Force', { argv: ['Get-ChildItem', '-Force'] },
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ), [
    { label: 'normalized command argv', argv: ['Get-ChildItem', '-Force'] },
    {
      label: 'Windows PowerShell host argv',
      argv: [
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        '-Command', 'Get-ChildItem -Force',
      ],
    },
  ]);
  assert.deepEqual(codexExecpolicyArgs(
    ['user.rules', 'workspace.rules'], ['rg', '--files'],
  ), [
    'execpolicy', 'check', '--pretty',
    '--rules', 'user.rules', '--rules', 'workspace.rules',
    '--', 'rg', '--files',
  ]);
});

test('policy summaries name only changed targets and restart Codex only when needed', () => {
  assert.equal(policyTargetLabel(['claude']), 'Claude');
  assert.equal(policyTargetLabel(['codex']), 'Codex');
  assert.equal(policyTargetLabel(['codex', 'claude', 'codex']), 'Claude and Codex');
  assert.equal(codexRestartSuffix(['claude']), '');
  assert.match(codexRestartSuffix(['codex']), /Restart Codex/);
});

// Regression: coverage was judged from the Claude allow list for every target
// at once, so a family already allowed for Claude was hidden even while it
// still owed Codex a rule. The picker is the only route to a Codex grant, so
// hiding it there meant the grant could never be made at all.
test('coverage is judged per target, so a pending Codex grant is never hidden', () => {
  const settings = { permissions: { allow: ['Bash(git *)'], deny: [] } };
  const both = ['claude', 'codex'];
  const candidate = (pending) => ({
    key: `git status:${pending.join('+')}`, claudePermission: 'Bash(git status *)',
    disposition: 'review', meetsThreshold: true,
    eligibleTargets: both, pendingTargets: pending,
  });

  // Only Claude left to grant, and the allow list already covers it: still
  // redundant, still hidden.
  const claudeOnly = reviewableCandidates([candidate(['claude'])], {}, both, settings);
  assert.equal(claudeOnly.covered.length, 1);
  assert.equal(claudeOnly.candidates.length, 0);

  // Codex is still owed a rule, so the Claude entry does not settle it.
  for (const pending of [['codex'], ['claude', 'codex']]) {
    const result = reviewableCandidates([candidate(pending)], {}, both, settings);
    assert.equal(result.covered.length, 0, `${pending} should not count as covered`);
    assert.equal(result.candidates.length, 1, `${pending} should stay in the picker`);
  }

  // A candidate with no Claude rule to compare against is never covered.
  const noRule = reviewableCandidates([{
    key: 'ctest', claudePermission: null, disposition: 'review', meetsThreshold: true,
    eligibleTargets: ['codex'], pendingTargets: ['codex'],
  }], {}, both, settings);
  assert.equal(noRule.covered.length, 0);
  assert.equal(noRule.candidates.length, 1);
});

// A managed ask outranks any grant written from here, so those families are
// withheld from the picker. Withholding them silently was the defect: the
// prompts keep arriving and Review shows nothing that explains them.
const BLOCKED = {
  policy: 'present',
  path: 'C:\\Users\\x\\.claude\\remote-settings.json',
  degraded: false,
  error: null,
  verdicts: { inert: 2, partial: 0, redundant: 3, effective: 40, unknown: 1 },
  inertFamilies: [
    { key: 'bash:curl', permission: 'Bash(curl *)', runs: 55, decision: 'ask', rule: 'Bash(curl:*)' },
    { key: 'bash:git push', permission: 'Bash(git push *)', runs: 16, decision: 'ask', rule: 'Bash(git push:*)' },
  ],
  deadAllowEntries: [
    { permission: 'Bash(curl *)', decision: 'ask', rule: 'Bash(curl:*)' },
  ],
};

test('Review names the families a managed rule blocks, and the rule that blocks them', () => {
  const note = managedBlockedNote(BLOCKED);
  assert.match(note, /2 blocked by managed policy/);

  const detail = managedBlockedDetail(BLOCKED).join('\n');
  // The rule string is the point: a bare verdict leaves the reader hunting
  // through a few hundred managed entries for the one that beat them.
  assert.match(detail, /Bash\(curl \*\) — 55 successful runs — managed ask: Bash\(curl:\*\)/);
  assert.match(detail, /Bash\(git push \*\) — 16 successful runs — managed ask: Bash\(git push:\*\)/);

  // A family with exactly one run is common on this list, and "1 successful
  // runs" is the kind of thing that makes a report look unmaintained.
  const single = managedBlockedDetail({
    policy: 'present', degraded: false,
    inertFamilies: [
      { key: 'bash:git merge', permission: 'Bash(git merge *)', runs: 1, decision: 'ask', rule: 'Bash(git merge:*)' },
    ],
    deadAllowEntries: [],
  }).join('\n');
  assert.match(single, /Bash\(git merge \*\) — 1 successful run — managed ask/);
  assert.doesNotMatch(single, /1 successful runs/);

  // The dead grant is reported and the text says why it was left alone, so
  // nobody reads the report as a deletion that failed.
  assert.match(detail, /Allow entries already in your settings/);
  assert.match(detail, /cache/);
  assert.match(detail, /deleting a live grant/);
});

test('the blocked note names a command that can actually show the list', () => {
  // A quick-pick title cannot be clicked, so a bare count is a dead end. The
  // title has to name the command, and that command has to exist: this string
  // is checked against package.json by the contribution test below.
  // Derived from the manifest, never restated here. The previous version of this
  // test asserted a SUBSTRING of the note and, separately, a hard-coded literal
  // in package.json. Those two move independently: the rename added a prefix to
  // the title and to the literal together, the substring still matched, and the
  // note kept naming a command that no longer existed under that name. A test
  // that pins both sides of a relation cannot see the relation break.
  const note = managedBlockedNote(BLOCKED);
  const quoted = note.match(/run "([^"]+)"/);
  assert.ok(quoted, `the note quotes no command name at all: ${note}`);

  const pkg = require('../vscode-extension/package.json');
  const titles = pkg.contributes.commands.map((entry) => entry.title);
  assert.ok(titles.includes(quoted[1]),
    `the note tells the reader to run "${quoted[1]}", which is not a contributed `
    + 'palette title. Nearest: '
    + (titles.find((title) => title.endsWith(quoted[1])) || '(none)'));
});

test('"why did this prompt" names the managed rule instead of gesturing at org policy', () => {
  // The reason this matters: the user's allow entry genuinely matches, so the
  // precedence answer alone reads as "this should not have prompted".
  const asked = managedPromptExplanation({
    policy: 'present', degraded: false, verdict: 'inert',
    override: { decision: 'ask', rule: 'Bash(curl:*)' },
  });
  assert.match(asked, /Bash\(curl:\*\)/);
  assert.match(asked, /ASKS on this command/);
  assert.match(asked, /don't ask again/, 'the useless remedy has to be ruled out by name');

  const denied = managedPromptExplanation({
    policy: 'present', degraded: false, verdict: 'inert',
    override: { decision: 'deny', rule: 'Bash(rm -rf /:*)' },
  });
  assert.match(denied, /DENIES this command/);
  assert.match(denied, /No rule you can write will permit it/);

  // Nothing to say means no paragraph, so an ordinary prompt is not padded with
  // a managed-policy theory that does not apply.
  assert.equal(managedPromptExplanation({
    policy: 'present', degraded: false, verdict: 'effective', override: null,
  }), null);
  assert.equal(managedPromptExplanation({ policy: 'absent', degraded: false, override: null }), null);
  assert.equal(managedPromptExplanation(null), null);

  // Redundant is worth saying: the grant was never needed.
  assert.match(managedPromptExplanation({
    policy: 'present', degraded: false, verdict: 'redundant', override: null,
  }), /already covers this command/);

  // Degraded cannot pass as "no managed rule applies".
  assert.match(managedPromptExplanation({ policy: 'unreadable', degraded: true, override: null }),
    /could not be parsed/);
});

test('nothing blocked says nothing, and an unreadable policy refuses to say all-clear', () => {
  const clean = { policy: 'present', degraded: false, inertFamilies: [], deadAllowEntries: [] };
  assert.equal(managedBlockedNote(clean), '', 'no note when there is nothing to report');
  assert.equal(managedBlockedNote({}), '');
  assert.equal(managedBlockedNote(null), '');

  // Degraded and clean must never look alike: "could not check" is not "found
  // nothing". The note has to fire even though inertFamilies is empty.
  const broken = {
    policy: 'unreadable', degraded: true, error: 'Unexpected token n',
    verdicts: null, inertFamilies: [], deadAllowEntries: [],
  };
  const note = managedBlockedNote(broken);
  assert.match(note, /unreadable/);
  assert.doesNotMatch(note, /0 blocked/);
  const detail = managedBlockedDetail(broken).join('\n');
  assert.match(detail, /nothing below was checked/);
  assert.match(detail, /Unexpected token n/, 'the parse error is carried, not swallowed');
  assert.doesNotMatch(detail, /Blocked command families/,
    'a heading over an empty list would read as a clean bill');
});

// The derived-guidance card. An empty derivation is the GOOD outcome (no
// managed rule has cost enough to earn a standing instruction), and reading it
// as "nothing here" would tell the user the feature is broken.
const {
  derivedGuidanceItems, derivedGuidanceSummary,
} = require('../vscode-extension/autoLearnUi');

test('the derived card distinguishes nothing-to-do from could-not-check', () => {
  assert.equal(derivedGuidanceSummary({ policy: 'present', threshold: 50, pending: [], accepted: [] }),
    'no managed rule has cost 50 prompts, so there is nothing worth a standing instruction');
  assert.equal(derivedGuidanceSummary({ policy: 'unreadable', degraded: true }),
    'managed policy unreadable, so nothing could be derived');
  assert.equal(derivedGuidanceSummary({ policy: 'absent' }),
    'no managed policy, so there is nothing to mitigate');
  assert.equal(derivedGuidanceSummary({}), 'no managed policy, so there is nothing to mitigate');
  assert.equal(derivedGuidanceSummary(undefined), 'no managed policy, so there is nothing to mitigate');

  // Degraded outranks a present policy: the check did not run, so any count
  // would be a guess.
  assert.equal(derivedGuidanceSummary({ policy: 'present', degraded: true, pending: [{ id: 'x' }] }),
    'managed policy unreadable, so nothing could be derived');
});

test('the derived card counts what is waiting and what is already installed', () => {
  const review = {
    policy: 'present', threshold: 50,
    mitigations: [
      { id: 'batch-file-edits', title: 'Editing a gated path', prompts: 254, rule: 'Edit(**/*.ps1)', body: 'B1' },
      { id: 'batch-network-fetches', title: 'Fetching', prompts: 56, rule: 'Bash(curl:*)', body: 'B2' },
      { id: 'script-multi-step-work', title: 'Running', prompts: 51, rule: 'Bash(cmake:*)', body: 'B3' },
    ],
    pending: [{ id: 'script-multi-step-work' }],
    accepted: ['batch-file-edits'],
    declined: ['batch-network-fetches'],
  };
  assert.equal(derivedGuidanceSummary(review), '1 to review, 1 installed');

  const items = derivedGuidanceItems(review);
  assert.deepEqual(items.map((item) => item.state),
    ['installed', 'declined', 'not yet decided']);
  // The measured count is the fact the decision turns on, so it belongs in the
  // description, which is not the first thing a narrow picker truncates.
  assert.equal(items[0].description, '254 prompts — installed');
  assert.equal(items[2].description, '51 prompts — not yet decided');
  assert.equal(items[0].label, 'Editing a gated path');
  assert.equal(items[0].detail, 'B1');
  assert.equal(items[0].rule, 'Edit(**/*.ps1)');
});

test('the derived card survives junk instead of rendering a broken row', () => {
  assert.deepEqual(derivedGuidanceItems(undefined), []);
  assert.deepEqual(derivedGuidanceItems({ mitigations: 'nope' }), []);
  assert.deepEqual(derivedGuidanceItems({ mitigations: [null, {}, { id: 7 }] }), []);
  const bare = derivedGuidanceItems({ mitigations: [{ id: 'x' }] });
  assert.equal(bare.length, 1);
  assert.equal(bare[0].label, 'x', 'an id is a usable label when a title is missing');
  assert.equal(bare[0].detail, '');
});
