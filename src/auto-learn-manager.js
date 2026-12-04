'use strict';

// Stateful orchestration for cross-agent Auto Learn. Transcript text is handed
// to the pure analyzers and is never written here. Durable state contains only
// normalized metadata, counters, hashed observation ids, and file cursors.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  aggregateObservations, isAutoSafeCandidate, COMPLEX_REASONS,
  normalizeCandidateKey, normalizePermissionSpelling, preferredPermissionSpelling,
  preferredPrefixSpelling, candidateKey,
} = require('./auto-learn');
const { isCoveredBy } = require('./permissions');
const { scanHistoryFiles, codexHistoryStoreState } = require('./history-adapters');
const { createPolicyLock } = require('./policy-lock');
const { commandLaunch, npmShimLaunch } = require('./exec-resolve');
const { codexRuleFileSet, codexRulesArguments, enterprisePolicyAssessment, enterprisePrefixRuleHealth } = require('./codex-policy');
const { resolveCodexHome } = require('./codex-paths');
const { readCodexClaims, updateCodexClaims, renderCodexClaims } = require('./codex-claims');
const { createCodexRuleStore } = require('./codex-rule-store');
const { createCodexMcpReview } = require('./codex-mcp-review');
const { assertReady: assertCodexMcpReady } = require('./codex-mcp-config');
const { parseCodexRules } = require('./codex-rule-inventory');
const {
  readPolicy, assessPermission, overridingRule, coversPermission, defaultPolicyPath,
} = require('./managed-policy');
const {
  deriveMitigations, deriveCodexMitigations, derivedStatus, setDerivedGuidance,
  DEFAULT_THRESHOLD, DEFAULT_LIMIT,
} = require('./derived-guidance');
const {
  renderCodexRules, validateCodexRulesText, renderClaudePermissions, mergeClaudeAllow,
  mergeGeneratedCodexRules, candidateClaudePermission,
} = require('./policy-exporters');

const VERSION = 3;
// Revise when Codex observations change meaning, independently of file layout.
// Revision 2 added authoritative MCP outcomes and distinguished namespaced MCP
// exec_command tools from Codex's built-in shell tools. Revision 3 correlates
// terminal write_stdin results with pending built-in executions. Revision 4
// (2026-10-13) re-reads history once with that day's parser corrections, none
// of which raised it: 0.161.0 MCP outcomes (event_msg/item_completed McpToolCall,
// 6eb35c1), call groups scoped by session (a672b3a), code-mode cells joined to
// their wait (d934419) with the runtime's "not found" (53b7212) and a refused
// nested command (3521c46) withheld, a declined MCP call withheld (3f9a224),
// and the fork head seed (9abc330). Without it, a transcript already scanned
// kept the verdicts the older parser gave it. Re-read old cursors once while
// preserving grants and their Undo transactions. Revision 5 (2026-10-20) re-reads
// once for Codex 0.162/0.163 code mode: a cell of several literal commands is
// credited from its printed exec_command results (customExecRunsSucceeded), and a
// guardian rejection, bare or after printed output, is withheld rather than failed.
// On one day's real sessions that took the credited commands from 567 to 1,378.
const CODEX_EVIDENCE_REVISION = 5;
// The oldest on-disk version this code can still make sense of. A state written
// below it is reset rather than read, which is the reset mechanism that did not
// exist: `VERSION` was write-only, so bumping it did nothing at all and the one
// time a reset was wanted (the Codex `session` fix) the change had to be
// designed around its absence.
const MIN_SUPPORTED_VERSION = 1;
// Preserve policy transactions while invalidating only the parser's evidence.
// Version 2 also makes an older extension refuse to discard this provenance.
// Version 3 records shared Codex ownership in the undo transaction. Older
// writers of this same workspace must not silently discard its new target kind.
const STATE_MIGRATIONS = new Map([
  [1, (raw) => ({ ...raw, version: 2, codexEvidenceRevision: 0 })],
  [2, (raw) => ({ ...raw, version: 3 })],
]);
// A state file's declared version, or `VERSION` when it says nothing. Every
// file this tool writes carries a version, so an absent version
// means a hand-written or foreign file rather than an older one, and treating
// it as current keeps that readable instead of wiping it.
function declaredVersion(raw, version = VERSION) {
  const value = object(raw) ? raw.version : undefined;
  return Number.isInteger(value) ? value : version;
}
// Returns the raw state brought up to the ladder's current version, or null
// when it cannot be. Null means reset: a state older than the oldest supported
// version, or one whose chain has a step nobody wrote, is not partially
// readable.
//
// Tests inject a ladder with a migration below its supported floor, making
// the floor guard independently reachable from the missing-step guard.
//
// `VERSION` itself is deliberately not injectable through `createAutoLearnManager`:
// bumping it with an empty `STATE_MIGRATIONS` would reset every user's state
// file, so it stays a module constant and only this pure function takes an
// override.
function migrateStateTo(raw, ladder = {}) {
  const version = Number.isInteger(ladder.version) ? ladder.version : VERSION;
  const minSupported = Number.isInteger(ladder.minSupported)
    ? ladder.minSupported : MIN_SUPPORTED_VERSION;
  const migrations = ladder.migrations instanceof Map ? ladder.migrations : STATE_MIGRATIONS;
  let from = declaredVersion(raw, version);
  if (from > version) return raw;
  if (from < minSupported) return null;
  let current = raw;
  while (from < version) {
    const step = migrations.get(from);
    if (!step) return null;
    current = step(current);
    if (!object(current)) return null;
    from += 1;
  }
  return current;
}
function migrateState(raw) {
  return migrateStateTo(raw);
}
const MODES = new Set(['observe', 'recommend', 'auto-safe']);
const CLAUDE_CLAIMS_VERSION = 1;
const OUTCOMES = new Set(['success', 'failed', 'unknown']);
// The classifier's own table (src/auto-learn.js), not a copy, so a risk class added there is
// not reset to 'unknown' by candidate() below on reload (2026-10-14). Required here rather than
// in the block above so that no line after this one moves.
const { RISK_RANK } = require('./auto-learn');
// One spelling of the control-character class, so the three sites that reject
// them cannot drift apart.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const { RETRYABLE_RENAME_CODES: RETRY_RENAME } = require('./permissions'); // the one shared set (2026-10-14)

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function hash(value) { return crypto.createHash('sha256').update(value ?? Buffer.alloc(0)).digest('hex'); }
function clean(value, length = 256) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, length)
    : '';
}
function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback;
}
function configuredPath(home, value, fallback) {
  const chosen = value === undefined ? fallback : value;
  if (chosen === null || chosen === false || chosen === '') return null;
  let result = String(chosen);
  if (result === '~') result = home;
  else if (/^~[\\/]/.test(result)) result = path.join(home, result.slice(2));
  return path.resolve(result);
}
function configuredRoots(home, value, fallback) {
  const chosen = value === undefined ? fallback : value;
  return (Array.isArray(chosen) ? chosen : [chosen])
    .filter((item) => item !== null && item !== false && item !== undefined && item !== '')
    .map((item) => configuredPath(home, item, null));
}

function normalizedPath(value) {
  const result = path.resolve(String(value || '')).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? result.toLowerCase() : result;
}
function within(root, value) {
  if (!root || !value) return false;
  const base = normalizedPath(root);
  const child = normalizedPath(value);
  const relative = path.relative(base, child);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
function candidateFingerprint(item) {
  return hash(Buffer.from(JSON.stringify({
    key: item.key, prefix: item.prefix, claudePermission: item.claudePermission,
    // A family that gained a second spelling gained a second allow entry, so a
    // review approved before that happened is a review of a different grant.
    permissions: item.permissions,
    risk: item.risk, baseAutoSafe: item.baseAutoSafe, complex: item.complex,
    reasons: item.reasons, sources: item.sources, counts: item.counts,
  }), 'utf8'));
}
// Policy/state writes fail closed if the atomic rename cannot complete.
function atomicWrite(target, value) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = path.join(path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    let offset = 0;
    while (offset < data.length) offset += fs.writeSync(fd, data, offset, data.length - offset);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try { fs.chmodSync(temp, fs.statSync(target).mode); } catch {}
    let last;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { fs.renameSync(temp, target); return; }
      catch (error) {
        last = error;
        if (!RETRY_RENAME.has(error.code)) break;
        if (attempt + 1 < 10) sleep(20 * (attempt + 1)); // no sleep after the last attempt: 0.9 s, not 1.1 s
      }
    }
    throw last;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(temp); } catch {}
  }
}

function snapshot(target) {
  try {
    const content = fs.readFileSync(target);
    return { exists: true, content, hash: hash(content) };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const content = Buffer.alloc(0);
    return { exists: false, content, hash: hash(content) };
  }
}
function unchanged(target, before) {
  const current = snapshot(target);
  return current.exists === before.exists && current.hash === before.hash;
}
function validPrefix(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) return null;
  if (value.some((token) => typeof token !== 'string' || !token || token.length > 256 ||
    CONTROL_CHARACTERS.test(token))) return null;
  return value.slice();
}
function counts(value) {
  const result = {};
  for (const name of OUTCOMES) result[name] = Math.max(0, Number(value?.[name]) || 0);
  result.total = result.success + result.failed + result.unknown;
  return result;
}
function sumSourceCounts(value) {
  const total = counts();
  for (const entry of Object.values(value || {})) for (const outcome of OUTCOMES) total[outcome] += entry?.[outcome] || 0;
  return counts(total);
}
function sourceCounts(value, total, sources = []) {
  const result = {};
  if (object(value)) for (const [source, entry] of Object.entries(value)) {
    if (['claude', 'codex', 'unknown'].includes(source) && object(entry)) result[source] = counts(entry);
  }
  const sum = sumSourceCounts(result);
  if ([...OUTCOMES].every((outcome) => sum[outcome] === total[outcome])) return result;
  return sources.length === 1 ? { [sources[0]]: counts(total) } : null;
}
function refresh(candidate, threshold) {
  takeExporterRule(candidate); candidate.threshold = threshold;
  candidate.counts.total = candidate.counts.success + candidate.counts.failed + candidate.counts.unknown;
  candidate.successfulRuns = candidate.counts.success;
  candidate.failedRuns = candidate.counts.failed;
  candidate.unknownRuns = candidate.counts.unknown;
  candidate.sourceCount = candidate.sources.length;
  candidate.meetsThreshold = candidate.counts.success >= threshold;
  candidate.autoSafe = !candidate.evidencePending && isAutoSafeCandidate(candidate);
  candidate.disposition = candidate.autoSafe ? 'auto-safe' : candidate.meetsThreshold ? 'review' : 'observe';
  return candidate;
}
// Every spelling of this family's permission that was actually observed. A
// family whose permission is null has none: a real conflict must not smuggle a
// rule back in through this list, and the filter is what stops it.
function permissionSpellings(value, base) {
  if (!base) return [];
  const identity = normalizePermissionSpelling(base);
  const all = [base, ...(Array.isArray(value) ? value : [])]
    .map((item) => clean(item, 768))
    .filter((item) => item && normalizePermissionSpelling(item) === identity);
  return [...new Set(all)].sort();
}
function candidate(value, threshold) {
  if (!object(value)) return null;
  const kind = value.kind === 'tool' ? 'tool' : 'shell';
  // A state written before the `.exe` spellings were unified holds the two
  // halves of a family under two keys. Normalizing on the way in migrates them
  // onto one key; `sanitizeState` merges the pair rather than letting the later
  // one win, so no counted run is dropped by the rename. Tool families keep
  // their keys verbatim: `mcp:` and `webfetch:` specifiers are not executables.
  const key = kind === 'shell'
    ? normalizeCandidateKey(clean(value.key, 512)) : clean(value.key, 512);
  const prefix = validPrefix(value.prefix);
  if (!key || !prefix) return null;
  const claudePermission = clean(value.claudePermission, 768) || null;
  const reasons = [...new Set((Array.isArray(value.reasons) ? value.reasons : [])
    .map((item) => clean(item, 80)).filter(Boolean))].sort();
  const sources = [...new Set((Array.isArray(value.sources) ? value.sources : [])
    .map((item) => clean(item, 32)).filter(Boolean))].sort();
  const total = counts(value.counts);
  return refresh({
    key, tool: clean(value.tool, 64), shell: clean(value.shell, 32),
    kind,
    root: clean(value.root, 256) || prefix[0], prefix,
    claudePermission,
    permissions: permissionSpellings(value.permissions, claudePermission),
    risk: RISK_RANK.has(value.risk) ? value.risk : 'unknown',
    baseAutoSafe: value.baseAutoSafe === true,
    // Re-derived, not read back. The flag is OR-merged across observations and
    // so can only ever ratchet on; a state written while a chained link counted
    // as complexity holds it for families whose reasons never justified it, and
    // no amount of later clean evidence would clear it.
    complex: reasons.some((reason) => COMPLEX_REASONS.has(reason)),
    reasons,
    sources, counts: total, sourceCounts: sourceCounts(value.sourceCounts, total, sources),
  }, threshold);
}
function applied(value) {
  const result = { claude: [], codex: [] };
  for (const kind of Object.keys(result)) result[kind] = [...new Set(
    (Array.isArray(value?.[kind]) ? value[kind] : []).map((key) => clean(key, 512)).filter(Boolean),
  )].sort();
  return result;
}
function codexTargets(value) {
  const result = {};
  if (!object(value)) return result;
  for (const [id, record] of Object.entries(value)) {
    if (!/^[a-f0-9]{16}$/.test(id) || !object(record)) continue;
    result[id] = {
      applied: [...new Set((Array.isArray(record.applied) ? record.applied : [])
        .map((key) => clean(key, 512)).filter(Boolean))].sort(),
      reviewed: [...new Set((Array.isArray(record.reviewed) ? record.reviewed : [])
        .map((key) => clean(key, 512)).filter(Boolean))].sort(),
    };
  }
  return result;
}
// The key here is a PERMISSION, not a candidate key -- `applyUnlocked` re-keys
// the map by permission because one family can carry more than one spelling --
// so it has to be cleaned to a permission's length. It used to be cleaned to
// 512, the candidate-key length, while the value beside it kept 768: a
// permission longer than 512 characters was stored under a TRUNCATED key, and
// two permissions sharing a 512-character prefix collapsed onto that one key,
// so the second silently replaced the first and its grant was dropped from the
// claims registry and from what `undo()` restores.
//
// 512 is still right for `applied`, `reviewed` and `codexTargets`, whose keys
// really are candidate keys (`candidate()` cleans those to 512 as well). This
// map is the odd one out, and matching the value's own limit is what makes the
// key a lossless spelling of it.
function managedClaude(value) {
  const result = {};
  if (!object(value)) return result;
  for (const [key, permission] of Object.entries(value)) {
    const safeKey = clean(key, 768);
    const safePermission = clean(permission, 768);
    if (safeKey && safePermission) result[safeKey] = safePermission;
  }
  return result;
}
function emptyClaudeClaims() {
  return { version: CLAUDE_CLAIMS_VERSION, permissions: {} };
}
function parseClaudeClaims(before, target) {
  if (!before.exists) return emptyClaudeClaims();
  let raw;
  try { raw = JSON.parse(before.content.toString('utf8').replace(/^\uFEFF/, '')); }
  catch (error) { throw new Error(`Cannot parse Claude policy claims: ${error.message}`); }
  if (!object(raw) || raw.version !== CLAUDE_CLAIMS_VERSION || !object(raw.permissions)) {
    throw new Error(`Cannot use malformed Claude policy claims registry: ${target}`);
  }
  const result = emptyClaudeClaims();
  for (const [permission, record] of Object.entries(raw.permissions)) {
    if (!permission || permission.length > 768 || CONTROL_CHARACTERS.test(permission) ||
        !object(record) || typeof record.managed !== 'boolean' || !Array.isArray(record.claimants)) {
      throw new Error(`Cannot use malformed Claude policy claims registry: ${target}`);
    }
    const claimants = [...new Set(record.claimants)].sort();
    if (!claimants.length || claimants.some((id) =>
      typeof id !== 'string' || !/^state-sha256:[a-f0-9]{24}$/.test(id))) {
      throw new Error(`Cannot use malformed Claude policy claims registry: ${target}`);
    }
    // `coveredBy` is optional and absent from every registry written before it
    // existed, so a missing one is valid; a present one is held to the same
    // shape as a permission string.
    const covered = record.coveredBy;
    if (covered !== undefined && (typeof covered !== 'string' || !covered ||
      covered.length > 768 || CONTROL_CHARACTERS.test(covered))) {
      throw new Error(`Cannot use malformed Claude policy claims registry: ${target}`);
    }
    result.permissions[permission] = {
      managed: record.managed, claimants,
      ...(covered === undefined ? {} : { coveredBy: covered }),
    };
  }
  return result;
}
function renderClaudeClaims(value) {
  const permissions = {};
  for (const permission of Object.keys(value.permissions).sort()) {
    const record = value.permissions[permission];
    permissions[permission] = {
      managed: record.managed === true,
      ...(typeof record.coveredBy === 'string' && record.coveredBy
        ? { coveredBy: record.coveredBy } : {}),
      claimants: [...new Set(record.claimants)].sort(),
    };
  }
  return JSON.stringify({ version: CLAUDE_CLAIMS_VERSION, permissions }, null, 2) + '\n';
}
// `coveredBy` is how the registry stops claiming a permission the allow list no
// longer holds. After an apply, the wildcarding pass prunes any new entry a
// broader existing rule already covers -- measured 2026-09-03, 12 entries
// written and 8 pruned -- and the registry went on claiming all 12.
//
// Of the two candidate fixes, RECORDING THE COVERING PARENT is the one taken.
// Reconciling claims against the file instead cannot tell "pruned because a
// parent covers it" from "the user deleted it", and dropping the claim in the
// second case silently releases a grant another workspace still holds. Naming
// the parent keeps the claim, puts the reason in the registry file where a
// human can check it, and is the half of the answer that survives the parent
// later being removed.
//
// A covered permission is also not `managed` by this claimant: the entry is not
// in the file, so releasing the claim must not pretend to remove it.
function updateClaudeClaims(claims, claimantId, permissions, current, legacyManaged, coveredBy) {
  const covered = coveredBy instanceof Map ? coveredBy : new Map();
  for (const record of Object.values(claims.permissions)) {
    record.claimants = record.claimants.filter((id) => id !== claimantId);
  }
  for (const permission of permissions) {
    let record = claims.permissions[permission];
    const parent = covered.get(permission) || null;
    if (!record) {
      record = {
        managed: legacyManaged.has(permission) || !current.includes(permission),
        claimants: [],
      };
      claims.permissions[permission] = record;
    }
    if (parent) {
      record.coveredBy = parent;
      record.managed = false;
    } else delete record.coveredBy;
    if (!record.claimants.includes(claimantId)) record.claimants.push(claimantId);
    record.claimants.sort();
  }
  for (const [permission, record] of Object.entries(claims.permissions)) {
    if (record.claimants.length) continue;
    if (record.managed) current = current.filter((rule) => rule !== permission);
    delete claims.permissions[permission];
  }
  return current;
}
function grantSnapshot(state) {
  return {
    applied: applied(state.applied), reviewed: applied(state.reviewed),
    codexTargets: codexTargets(state.codexTargets), managedClaude: managedClaude(state.managedClaude),
  };
}
function restoreGrants(state, grants) {
  state.applied = applied(grants?.applied);
  state.reviewed = applied(grants?.reviewed);
  state.codexTargets = codexTargets(grants?.codexTargets);
  state.managedClaude = managedClaude(grants?.managedClaude);
}
// Which derived mitigations a human has ruled on. `declined` is not the absence
// of `accepted`: without it a rejected mitigation would be re-offered on every
// scan forever, which is how a review list trains its reader to ignore it.
const DERIVED_ID = /^[a-z0-9-]{1,64}$/;
function derivedGuidance(value) {
  const list = (input) => [...new Set((Array.isArray(input) ? input : [])
    .map((item) => clean(item, 64))
    .filter((item) => item && DERIVED_ID.test(item)))].sort();
  const accepted = list(object(value) ? value.accepted : []);
  const declined = list(object(value) ? value.declined : [])
    // One decision per id. Accept wins, because it is the state that has already
    // been written into a file and a contradiction must not silently un-write it.
    .filter((item) => !accepted.includes(item));
  return { accepted, declined };
}
// True when `rebuildManagedHits` already accounted for this call. Compared as
// ISO-8601 strings, which sort lexicographically, so no date parsing is needed.
//
// A call with NO timestamp counts as already accounted for. That direction is
// deliberate: this number is written verbatim into a human's instruction file as
// the justification for a standing rule, so inflating it is the worse failure,
// and a rebuild followed by a scan is the recommended bootstrap rather than an
// edge case. Real transcripts carry timestamps on every record, so the practical
// cost is nil, and no watermark at all means nothing is skipped.
function countedByRebuild(state, observation) {
  const through = state.managedHitsAt;
  if (!through) return false;
  const stamp = typeof observation?.timestamp === 'string' ? observation.timestamp : '';
  return !stamp || stamp <= through;
}
// How many times each managed rule actually cost a prompt. The KEY is a managed
// rule string, which is org policy: no path, argument or prompt text is
// involved, which is what lets this be persisted at all. The decision (ask vs
// deny) is deliberately NOT stored, because the policy is a client-refreshed
// cache and a decision cached here could contradict the live file; it is
// resolved at report time instead.
//
// Capped because this is a new dimension in a long-lived file. A managed policy
// carries a few dozen rules, so the limit is generous and hitting it means a
// bug rather than a workload.
const MANAGED_HITS_LIMIT = 200;
function managedHits(value) {
  if (!object(value)) return {};
  const entries = [];
  for (const [rule, record] of Object.entries(value)) {
    const text = clean(rule, 200);
    if (!text || !object(record)) continue;
    const hits = Math.max(0, Math.floor(Number(record.hits) || 0));
    if (!hits) continue;
    const tools = Array.isArray(record.tools)
      ? [...new Set(record.tools.map((item) => clean(item, 48)).filter(Boolean))].sort().slice(0, 12)
      : [];
    entries.push([text, { hits, tools }]);
  }
  entries.sort((a, b) => b[1].hits - a[1].hits || a[0].localeCompare(b[0]));
  const result = {};
  for (const [rule, record] of entries.slice(0, MANAGED_HITS_LIMIT)) result[rule] = record;
  return result;
}
function cursor(value) {
  if (!object(value)) return null;
  const result = {};
  for (const name of ['size', 'offset', 'mtimeMs', 'ino', 'headLength', 'tailStart', 'tailLength']) {
    if (Number.isFinite(value[name]) && value[name] >= 0) result[name] = value[name];
  }
  for (const name of ['source', 'headHash', 'tailHash']) {
    const text = clean(value[name], name === 'source' ? 32 : 128);
    if (text) result[name] = text;
  }
  return Number.isFinite(result.size) ? result : null;
}

// A family that was evicted by the candidate cap, and how many runs it had when
// it went. This is the whole reason the cap is safe to have: a candidate is the
// only record that a family was ever observed, so eviction keeps the key and
// the run total and drops only the derived fields, which re-derive from one
// fresh observation. Roughly 30 bytes against a candidate's ~390.
//
// The key is a family name (`powershell:git status`), which is the same class
// of data the candidate map already holds; no path, argument or prompt text is
// involved. Capped in turn, cheapest-first, so this cannot become the unbounded
// structure it exists to bound.
const PRUNED_CANDIDATES_LIMIT = 2000;
function prunedCandidates(value) {
  if (!object(value)) return {};
  const entries = [];
  for (const [key, runs] of Object.entries(value)) {
    const name = clean(key, 512);
    const total = Math.max(0, Math.floor(Number(runs) || 0));
    if (name) entries.push([name, total]);
  }
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const result = {};
  for (const [key, runs] of entries.slice(0, PRUNED_CANDIDATES_LIMIT)) result[key] = runs;
  return result;
}
function emptyState(mode, threshold) {
  return {
    version: VERSION, sourceVersion: VERSION,
    codexEvidenceRevision: CODEX_EVIDENCE_REVISION, codexEvidenceRebuildPending: false,
    codexEvidencePendingFiles: [],
    codexEvidenceRebuildStartedAt: null, codexEvidenceUntimedFailureRuns: 0,
    legacyCodexEvidence: {}, preservedEvidenceGrants: {},
    mode, threshold, candidates: {}, observationHashes: {}, cursors: {},
    applied: { claude: [], codex: [] }, reviewed: { claude: [], codex: [] },
    codexTargets: {}, managedClaude: {}, managedHits: {}, managedHitsAt: null,
    derivedGuidance: { accepted: [], declined: [] },
    prunedCandidates: {},
    lastScanAt: null, lastScanStats: null,
    lastApplication: null,
  };
}
function lastApplication(value) {
  if (!object(value) || !Array.isArray(value.targets)) return null;
  const targets = value.targets.map((item) => {
    if (!object(item) || !['claude', 'claude-claims', 'codex', 'codex-claims'].includes(item.kind)) return null;
    const beforeHash = /^[a-f0-9]{64}$/.test(item.beforeHash || '') ? item.beforeHash : null;
    const afterHash = /^[a-f0-9]{64}$/.test(item.afterHash || '') ? item.afterHash : null;
    if (!item.path || !item.backupPath || !beforeHash || !afterHash) return null;
    return {
      kind: item.kind, path: path.resolve(item.path), backupPath: path.resolve(item.backupPath),
      beforeHash, afterHash, existed: item.existed === true,
    };
  }).filter(Boolean);
  return targets.length ? {
    at: clean(value.at, 64) || null, targets,
    grantsBefore: {
      applied: applied(value.grantsBefore?.applied || value.appliedBefore),
      reviewed: applied(value.grantsBefore?.reviewed),
      codexTargets: codexTargets(value.grantsBefore?.codexTargets),
      managedClaude: managedClaude(value.grantsBefore?.managedClaude),
    },
    grantsAfter: {
      applied: applied(value.grantsAfter?.applied || value.appliedAfter),
      reviewed: applied(value.grantsAfter?.reviewed),
      codexTargets: codexTargets(value.grantsAfter?.codexTargets),
      managedClaude: managedClaude(value.grantsAfter?.managedClaude),
    },
  } : null;
}
function sanitizeState(input, mode, threshold) {
  const state = emptyState(mode, threshold);
  if (!object(input)) return state;
  // `version` was written and never read, so the field could not do the one
  // thing a version field is for. Now it decides: a state below the supported
  // floor, or one whose migration chain has a missing step, is reset rather
  // than half-read, and a state from a NEWER copy of the tool is still readable
  // but is remembered as newer so `save()` can refuse to write over it.
  const raw = migrateState(input);
  if (!object(raw)) return state;
  state.sourceVersion = declaredVersion(raw);
  state.codexEvidenceRevision = Number.isInteger(raw.codexEvidenceRevision)
    ? raw.codexEvidenceRevision : CODEX_EVIDENCE_REVISION;
  state.codexEvidenceRebuildPending = raw.codexEvidenceRebuildPending === true;
  state.codexEvidenceRebuildStartedAt = clean(raw.codexEvidenceRebuildStartedAt, 64) || null;
  state.codexEvidenceUntimedFailureRuns = Math.max(0, Number(raw.codexEvidenceUntimedFailureRuns) || 0);
  state.codexEvidencePendingFiles = [...new Set((Array.isArray(raw.codexEvidencePendingFiles)
    ? raw.codexEvidencePendingFiles : []).filter((id) => /^path-sha256:[a-f0-9]{24}$/.test(id)))];
  state.mode = MODES.has(raw.mode) ? raw.mode : mode;
  state.threshold = positive(raw.threshold, threshold);
  if (object(raw.candidates)) for (const value of Object.values(raw.candidates)) {
    const item = candidate(value, state.threshold);
    if (!item) continue;
    // Two keys can normalize onto one family (the `.exe` migration). Merging
    // rather than overwriting is what stops the rename discarding the counts of
    // whichever half happened to be read second.
    const prior = state.candidates[item.key];
    state.candidates[item.key] = prior ? mergeStoredCandidates(prior, item, state.threshold) : item;
  }
  if (object(raw.observationHashes)) for (const [id, value] of Object.entries(raw.observationHashes)) {
    if (!/^[a-f0-9]{64}$/.test(id) || !object(value)) continue;
    const stored = clean(value.key, 512);
    if (!stored) continue;
    // Follow the family if its key was migrated, so the dedupe entry keeps
    // working. Only when the migrated family actually exists: a blind rewrite
    // could point a hash at a family that was never there, and losing a hash
    // costs a re-count of bytes a cursor has already consumed.
    const migrated = normalizeCandidateKey(stored);
    const key = (state.candidates[stored] || !state.candidates[migrated]) ? stored : migrated;
    state.observationHashes[id] = {
      key, outcome: OUTCOMES.has(value.outcome) ? value.outcome : 'unknown',
      source: clean(value.source, 32) || 'unknown',
    };
  }
  if (object(raw.cursors)) for (const [file, value] of Object.entries(raw.cursors)) {
    const safe = cursor(value);
    const id = /^path-sha256:[a-f0-9]{24}$/.test(file)
      ? file : `path-sha256:${hash(Buffer.from(normalizedPath(file), 'utf8')).slice(0, 24)}`;
    if (safe) state.cursors[id] = safe;
  }
  state.applied = applied(raw.applied);
  state.reviewed = applied(raw.reviewed);
  state.codexTargets = codexTargets(raw.codexTargets);
  state.managedClaude = managedClaude(raw.managedClaude);
  state.managedHits = managedHits(raw.managedHits);
  state.managedHitsAt = clean(raw.managedHitsAt, 64) || null;
  state.derivedGuidance = derivedGuidance(raw.derivedGuidance);
  state.prunedCandidates = prunedCandidates(raw.prunedCandidates);
  state.lastScanAt = clean(raw.lastScanAt, 64) || null;
  state.lastScanStats = scanStats(raw.lastScanStats);
  state.lastApplication = lastApplication(raw.lastApplication);
  if (object(raw.legacyCodexEvidence)) for (const [key, value] of Object.entries(raw.legacyCodexEvidence)) {
    const original = candidate(value?.candidate, state.threshold);
    if (!original || original.key !== key) continue;
    state.legacyCodexEvidence[key] = { candidate: original,
      retainedCounts: counts(value.retainedCounts), quarantinedCounts: counts(value.quarantinedCounts) };
  }
  if (object(raw.preservedEvidenceGrants)) for (const [key, value] of Object.entries(raw.preservedEvidenceGrants)) {
    const original = candidate(value, state.threshold);
    if (original?.key === key) state.preservedEvidenceGrants[key] = { ...original,
      failureCountAtRebuild: Math.max(0, Number(value.failureCountAtRebuild) || 0) };
  }
  migrateCodexEvidence(state);
  refreshEvidenceStatus(state);
  return state;
}

function grantKeys(state) {
  return new Set([
    ...state.applied.claude, ...state.applied.codex, ...state.reviewed.claude, ...state.reviewed.codex,
    ...Object.values(state.codexTargets).flatMap((entry) => [...entry.applied, ...entry.reviewed]),
    ...['grantsBefore', 'grantsAfter'].flatMap((name) => {
      const snapshot = state.lastApplication?.[name];
      return [...(snapshot?.applied?.claude || []), ...(snapshot?.applied?.codex || []),
        ...(snapshot?.reviewed?.claude || []), ...(snapshot?.reviewed?.codex || []),
        ...Object.values(snapshot?.codexTargets || {}).flatMap((entry) => [...entry.applied, ...entry.reviewed])];
    }),
  ]);
}

function migrateCodexEvidence(state) {
  if (state.codexEvidenceRevision >= CODEX_EVIDENCE_REVISION) return;
  const granted = grantKeys(state);
  const known = {};
  for (const entry of Object.values(state.observationHashes)) {
    const bySource = known[entry.key] ||= {};
    const total = bySource[entry.source] ||= counts();
    if (OUTCOMES.has(entry.outcome)) total[entry.outcome] += 1;
  }
  let affected = Object.values(state.cursors).some((entry) => entry.source === 'codex');
  for (const item of Object.values(state.candidates)) {
    if (!item.sources.includes('codex') && !known[item.key]?.codex) continue;
    affected = true;
    const original = candidate(item, state.threshold);
    let ledger = item.sourceCounts;
    const recorded = known[item.key] || {};
    if (!ledger) {
      // Hashes are capped. Unattributable legacy runs cannot be called Claude
      // or Codex, so retain their original record without using them as grants.
      ledger = {};
      for (const [source, value] of Object.entries(recorded)) ledger[source] = counts(value);
    }
    const retained = {};
    for (const [source, value] of Object.entries(ledger)) if (source === 'claude') retained[source] = counts(value);
    const retainedCounts = sumSourceCounts(retained);
    const knownCounts = sumSourceCounts({ claude: ledger.claude, codex: ledger.codex });
    const uncertain = counts(Object.fromEntries([...OUTCOMES].map((outcome) =>
      [outcome, Math.max(0, original.counts[outcome] - knownCounts[outcome])])));
    state.legacyCodexEvidence[item.key] ||= { candidate: original, retainedCounts, quarantinedCounts: uncertain };
    // A SECOND REBUILD (revision 4 over a revision-3 state, 2026-10-13) must not
    // count one historical failure twice. A preserved grant's baseline is the
    // failures it already lived with: the retained Claude ones, plus each Codex
    // failure the replay re-reads (scan() adds those one by one). A revision-3
    // record's baseline already holds ITS replay's Codex failures, and the
    // Codex counts are reset here, so leaving it as it was let this replay add
    // the same failures again and absorb a genuinely new one. So:
    //   - absent: created exactly as revision 3 creates it;
    //   - still preserving (no failure beyond its baseline): its baseline
    //     restarts from the retained Claude failures, and its definitions --
    //     what the grant was made from -- are kept;
    //   - no longer preserving (a newer failure, not yet reconciled): dropped,
    //     never refreshed into grandfathering it. The grant then meets the
    //     normal retention rules, as it already would have at the next apply;
    //     the migration itself still revokes nothing.
    const prior = granted.has(item.key) ? state.preservedEvidenceGrants[item.key] : undefined;
    if (granted.has(item.key) && !prior) state.preservedEvidenceGrants[item.key] = {
      ...original, failureCountAtRebuild: retainedCounts.failed,
    };
    else if (prior && original.counts.failed <= prior.failureCountAtRebuild) prior.failureCountAtRebuild = retainedCounts.failed;
    else if (prior) delete state.preservedEvidenceGrants[item.key];
    item.sourceCounts = retained;
    item.counts = retainedCounts;
    item.sources = Object.keys(retained).filter((source) => retained[source].total > 0).sort();
    refresh(item, state.threshold);
  }
  for (const [id, entry] of Object.entries(state.observationHashes)) if (entry.source === 'codex') {
    delete state.observationHashes[id];
    affected = true;
  }
  for (const [id, entry] of Object.entries(state.cursors)) if (entry.source === 'codex') {
    state.codexEvidencePendingFiles.push(id);
    delete state.cursors[id];
  }
  state.codexEvidenceRevision = CODEX_EVIDENCE_REVISION;
  state.codexEvidenceRebuildPending = affected;
  state.codexEvidenceRebuildStartedAt = affected ? new Date().toISOString() : null;
  // Undated replay failures are disclosed per rebuild, and this replay re-reads
  // the ones an earlier rebuild already counted, so the tally starts over.
  if (affected) state.codexEvidenceUntimedFailureRuns = 0;
}

function refreshEvidenceStatus(state) {
  for (const item of Object.values(state.candidates)) {
    item.evidencePending = state.codexEvidenceRebuildPending &&
      (item.sources.includes('codex') || !!state.legacyCodexEvidence[item.key]);
    refresh(item, state.threshold);
  }
}

function codexEvidenceStatus(state) {
  const entries = Object.values(state.legacyCodexEvidence);
  return { revision: state.codexEvidenceRevision, pending: state.codexEvidenceRebuildPending,
    remainingFiles: state.codexEvidencePendingFiles.length,
    untimedFailureRuns: state.codexEvidenceUntimedFailureRuns,
    reasons: [...(state.codexEvidenceRebuildPending ? [state.codexEvidencePendingFiles.length
      ? 'unfinished-transcripts' : 'history-unavailable'] : []),
    ...(state.codexEvidenceUntimedFailureRuns ? ['untimed-failures-preserved'] : [])],
    legacyCandidates: entries.length,
    uncertainCandidates: entries.filter((entry) => entry.quarantinedCounts.total > 0).length,
    quarantinedRuns: entries.reduce((sum, entry) => sum + entry.quarantinedCounts.total, 0) };
}
// The writer used to write five fields and this reader rebuilt three, so
// `prunedObservations` vanished on reload: a value the scan reported and the
// state file held, dropped by the whitelist that was supposed to reject junk.
// Every field the scan reports is listed here, and `blindScan` among them,
// because "the cursor map was preserved because nothing was enumerated" is the
// one thing a consumer tuning retry backoff cannot infer from the error count.
function scanStats(value) {
  if (!object(value)) return null;
  const count = (name) => Math.max(0, Number(value[name]) || 0);
  return {
    files: count('files'), observations: count('observations'), errors: count('errors'),
    // `partial` is a file the per-file per-scan ingest budget DEFERRED: the
    // read stopped at the cap on a record boundary, the cursor records exactly
    // what was consumed, and the next scan continues from there. It is catch-up,
    // never an error, and `deferredBytes` is how much of it is left.
    // `unreadable` is the different thing: a stretch with no record boundary at
    // all that had to be stepped over, so its bytes were skipped, not deferred.
    // It used to be reported per file and counted nowhere. `unmatchedResults`
    // is results whose call the scan could not reach -- normal in small numbers,
    // evidence of a problem when it persists, so counted rather than inferred.
    partial: count('partial'), deferredBytes: count('deferredBytes'), unreadable: count('unreadable'),
    // Compressed Codex transcripts (`.jsonl.zst`) a scan did not read, by why:
    // the runtime has no zstd, or the file is past the decompression ceiling.
    // Both are said and neither is trouble, because both are the same answer on
    // every scan and neither is a fault of the data (history-adapters.js,
    // COMPRESSED_SUFFIX).
    compressedUnsupported: count('compressedUnsupported'), compressedOversize: count('compressedOversize'),
    unmatchedResults: count('unmatchedResults'),
    prunedObservations: count('prunedObservations'),
    // Dedupe entries the cap could not evict because their families are still
    // below the success threshold, so the map is over its limit. Normal at
    // zero, and the one number that says the observation cap is running
    // degraded -- a cap that quietly stops capping is the failure this repo
    // keeps finding, so it reports rather than hides.
    retainedObservations: count('retainedObservations'),
    prunedCursors: count('prunedCursors'),
    prunedCandidates: count('prunedCandidates'),
    prunedGrants: count('prunedGrants'),
    blindScan: value.blindScan === true,
    // NO `codexEvidence` HERE (dropped 2026-10-14). It was a second saved copy of
    // the rebuild status, written by every scan and whitelisted here, and nothing
    // in production read it: the extension's card and notes, the CLI and the
    // measuring script all take `codexEvidence` from `status()` or the scan's
    // return, which compute it live from the state (`codexEvidenceStatus`). One
    // test read the copy. A snapshot is also the weaker answer: it says what the
    // last scan saw, and a migration on load changes the status before any scan
    // runs. An older state file's copy is simply not rebuilt on the next load.
    // Its sibling `codexHistoryNotes` below stays: it is the probe's own output,
    // with no live equivalent, and the extension may surface it.
    // "The Codex rollout directory this scan read may no longer be where Codex
    // writes." Persisted with the rest of the scan stats, because a stale
    // directory is exactly as invisible as a blind scan and the numbers beside
    // it look healthy either way. `codexHistoryInspected` is the honesty half:
    // `partial` means the comparison could not be made, which is not the same
    // answer as `false`.
    codexHistoryStale: value.codexHistoryStale === true,
    // `unavailable` is a FOURTH state and not a spelling of `partial`: the probe
    // needs `node:sqlite`, and a check the runtime cannot host is inapplicable
    // rather than degraded. VS Code 1.141.1 (Node 24.21.0) loads it; hosts
    // within the ^1.80 engine floor may not, so the `unavailable` tier stays
    // (measured 2026-10-13). Omitting it here is what would quietly turn it back
    // into `skipped` on the first reload and lose the distinction again.
    codexHistoryInspected: ['exact', 'unavailable', 'partial', 'skipped'].includes(value.codexHistoryInspected)
      ? value.codexHistoryInspected : 'skipped',
    codexHistoryReasons: Array.isArray(value.codexHistoryReasons)
      ? value.codexHistoryReasons.slice(0, 8).map((entry) => clean(entry, 400)).filter(Boolean) : [],
    codexHistoryNotes: Array.isArray(value.codexHistoryNotes)
      ? value.codexHistoryNotes.slice(0, 8).map((entry) => clean(entry, 400)).filter(Boolean) : [],
    // What the stale verdict is MADE of, so the panel can say "4 Codex threads
    // with no transcript" instead of one fixed sentence that was wrong about
    // why. Null when the check did not run, which is not the same as zeros.
    codexHistoryFindings: object(value.codexHistoryFindings) ? Object.fromEntries(
      ['orphans', 'relocated', 'projectionAhead', 'emptyRollouts'].map((name) =>
        [name, Math.max(0, Math.floor(Number(value.codexHistoryFindings[name]) || 0))]),
    ) : null,
    // The folders a held Codex evidence rebuild is waiting for (2026-10-14, G3), as data, so the
    // scan-health line can call it trouble: the reason above says the same in prose, on hover,
    // but the line read "✓ read N files cleanly" while every family with Codex evidence was
    // blocked. NAMES only, re-derived here so no state file can smuggle a path through:
    // whatever follows the last separator, and a link marker.
    codexRebuildWaitingFor: (Array.isArray(value.codexRebuildWaitingFor) ? value.codexRebuildWaitingFor : [])
      .slice(0, 8).filter(object).map((entry) => ({ name: folderName(entry.name), link: entry.link === true }))
      .filter((entry) => entry.name),
  };
}
// A folder's NAME, never its path: the part after the last separator, cleaned.
function folderName(value) {
  return clean(String(value ?? '').split(/[\\/]/).filter(Boolean).pop() || '', 80);
}
function persistentState(state) {
  const candidates = {};
  for (const key of Object.keys(state.candidates).sort()) {
    const item = state.candidates[key];
    candidates[key] = {
      key, tool: item.tool, kind: item.kind, shell: item.shell, root: item.root,
      prefix: item.prefix.slice(),
      claudePermission: item.claudePermission,
      permissions: item.permissions.slice(),
      risk: item.risk, baseAutoSafe: item.baseAutoSafe,
      complex: item.complex, reasons: item.reasons.slice(), sources: item.sources.slice(),
      counts: { ...item.counts },
      sourceCounts: item.sourceCounts,
    };
  }
  return {
    version: VERSION, mode: state.mode, threshold: state.threshold, candidates,
    codexEvidenceRevision: state.codexEvidenceRevision,
    codexEvidenceRebuildPending: state.codexEvidenceRebuildPending,
    codexEvidencePendingFiles: state.codexEvidencePendingFiles,
    codexEvidenceRebuildStartedAt: state.codexEvidenceRebuildStartedAt,
    codexEvidenceUntimedFailureRuns: state.codexEvidenceUntimedFailureRuns,
    legacyCodexEvidence: state.legacyCodexEvidence, preservedEvidenceGrants: state.preservedEvidenceGrants,
    observationHashes: state.observationHashes, cursors: state.cursors,
    applied: applied(state.applied), reviewed: applied(state.reviewed),
    codexTargets: codexTargets(state.codexTargets), managedClaude: managedClaude(state.managedClaude),
    managedHits: managedHits(state.managedHits), managedHitsAt: state.managedHitsAt,
    derivedGuidance: derivedGuidance(state.derivedGuidance),
    prunedCandidates: prunedCandidates(state.prunedCandidates),
    lastScanAt: state.lastScanAt, lastScanStats: scanStats(state.lastScanStats),
    lastApplication: state.lastApplication,
  };
}
function maxRisk(left, right) {
  const a = RISK_RANK.has(left) ? left : 'unknown';
  const b = RISK_RANK.has(right) ? right : 'unknown';
  return RISK_RANK.get(b) > RISK_RANK.get(a) ? b : a;
}
function mergeCandidate(existing, fresh, threshold) {
  if (existing && existing.counts.total === 0 && existing.sources.length === 0) existing = null;
  if (!existing) {
    const created = candidate(fresh, threshold);
    if (!created) return null;
    created.counts = { success: 0, failed: 0, unknown: 0, total: 0 };
    created.sourceCounts = {};
    return refresh(created, threshold);
  }
  existing.risk = maxRisk(existing.risk, fresh.risk);
  existing.baseAutoSafe = existing.baseAutoSafe && fresh.baseAutoSafe;
  existing.complex = existing.complex || fresh.complex;
  // A family stored before env-led runs were keyed apart (2026-10-13, src/auto-learn.js
  // candidateKey). Since then `environment-not-stripped` is raised only by a run whose key
  // carries its kept assignments, so a family under a PLAIN key that holds the reason is
  // one of those older families: its evidence mixed `LD_PRELOAD=x cat f` with `cat f`, and
  // its null rule came from the first kind. No env-led run reaches this key any more, and
  // the stored counts cannot be split, so the first plain run that brings a rule restores
  // it, and the reason, its only marker, is consumed with it, so a later disagreement nulls
  // the rule as for any family. `environment-prefix` stays, which keeps the family off the
  // automatic path for good (isAutoSafeCandidate): its counts include runs the rule does
  // not cover, so only a review can grant it.
  if (existing.claudePermission === null && typeof fresh.claudePermission === 'string' &&
      existing.reasons.includes('environment-not-stripped') && !fresh.reasons.includes('environment-not-stripped')) {
    existing.claudePermission = fresh.claudePermission;
    existing.reasons = existing.reasons.filter((reason) => reason !== 'environment-not-stripped');
  }
  if (existing.claudePermission !== fresh.claudePermission) {
    // `git` and `git.exe` are two spellings of one grant, not a conflict. Any
    // other disagreement still nulls the permission, as it always has.
    existing.claudePermission =
      preferredPermissionSpelling(existing.claudePermission, fresh.claudePermission);
  }
  existing.permissions = permissionSpellings(
    [...(existing.permissions || []), ...(fresh.permissions || [])], existing.claudePermission,
  );
  const mergedPrefix = preferredPrefixSpelling(existing.prefix, fresh.prefix);
  if (mergedPrefix) existing.prefix = mergedPrefix;
  else {
    existing.complex = true;
    existing.baseAutoSafe = false;
    existing.reasons.push('prefix-conflict');
  }
  existing.reasons = [...new Set([...existing.reasons, ...fresh.reasons])].sort();
  existing.sources = [...new Set([...existing.sources, ...fresh.sources])].sort();
  return refresh(existing, threshold);
}
// Two STORED candidates that now share one key, which only happens when a key
// migration folds them together. Unlike `mergeCandidate` the counts add up:
// both sides are already-counted evidence with their own observation hashes, so
// discarding either would lose runs that nothing can re-derive.
function mergeStoredCandidates(left, right, threshold) {
  const winner = left.counts.total >= right.counts.total ? left : right;
  const other = winner === left ? right : left;
  winner.risk = maxRisk(winner.risk, other.risk);
  winner.baseAutoSafe = winner.baseAutoSafe && other.baseAutoSafe;
  winner.claudePermission =
    preferredPermissionSpelling(winner.claudePermission, other.claudePermission);
  winner.permissions = permissionSpellings(
    [...winner.permissions, ...other.permissions], winner.claudePermission,
  );
  const mergedPrefix = preferredPrefixSpelling(winner.prefix, other.prefix);
  if (mergedPrefix) winner.prefix = mergedPrefix;
  winner.reasons = [...new Set([...winner.reasons, ...other.reasons])].sort();
  winner.sources = [...new Set([...winner.sources, ...other.sources])].sort();
  winner.complex = winner.reasons.some((reason) => COMPLEX_REASONS.has(reason));
  if (winner.sourceCounts && other.sourceCounts) {
    for (const [source, value] of Object.entries(other.sourceCounts)) {
      const total = winner.sourceCounts[source] ||= counts();
      for (const outcome of OUTCOMES) total[outcome] += value[outcome];
      winner.sourceCounts[source] = counts(total);
    }
  } else winner.sourceCounts = null;
  for (const name of OUTCOMES) winner.counts[name] += other.counts[name];
  return refresh(winner, threshold);
}
function observedOutcome(item) {
  if (item.counts?.success === 1) return 'success';
  if (item.counts?.failed === 1) return 'failed';
  return 'unknown';
}
function changeOutcome(item, before, after, source) {
  if (before === 'failed' && after !== 'failed') return false;
  item.sourceCounts ||= { unknown: counts(item.counts) };
  const sourceTotal = item.sourceCounts[source || 'unknown'] ||= counts();
  if (OUTCOMES.has(before)) sourceTotal[before] = Math.max(0, sourceTotal[before] - 1);
  if (OUTCOMES.has(after)) sourceTotal[after] += 1;
  item.sourceCounts[source || 'unknown'] = counts(sourceTotal);
  if (OUTCOMES.has(before)) item.counts[before] = Math.max(0, item.counts[before] - 1);
  if (OUTCOMES.has(after)) item.counts[after] += 1;
  return before !== after;
}
// Observation hashes only exist to stop a re-read of the same bytes counting
// twice. Cursors mean that re-read is rare and recent, so the index is capped
// and trimmed oldest first. Insertion order is preserved through JSON, and an
// entry whose family is gone can never dedupe anything again.
//
// WHAT "OLDEST FIRST" ALONE GOT WRONG. This cap and the cursor cap evict in the
// SAME direction: the oldest transcript's observations went into this map
// first, and that same transcript carries the oldest `mtimeMs`, so the cursor
// `pruneCursors` drops is precisely the one whose dedupe entries have already
// been trimmed from here. `pruneCursors` justified itself with "the re-read is
// deduped by `observationHashes`, so it cannot inflate a count", and for the
// files it evicts that was false. A cursor-less file takes `mode: 'full'`
// (`safeContinuation` returns false with no prior), a full read emits every
// observation in the file wholesale (`src/history-adapters.js:2631#selected`), and each
// one whose hash is gone is counted again -- into `counts.success`, which is
// what `isAutoSafeCandidate` gates an automatic allow-list write on. Measured
// on the live state file 2026-09-22: observationHashes 20,000 of 20,000 with
// `prunedObservations` non-zero every tick, so the trimming half of this was
// already running; only the cursor half was still below its cap.
//
// THE REPAIR IS TO STOP TRIMMING THE HASHES THAT CAN STILL CHANGE A DECISION. A
// family that has not yet reached the success threshold is the only kind a
// re-read can PROMOTE: every other input to `isAutoSafeCandidate` is a static
// property of the command, `counts.failed` only ever grows (`changeOutcome`
// refuses to clear a failure), and a family already at the threshold is already
// in Review or already applied, so counting its runs again cannot move it
// anywhere it is not already. Those entries are held whatever their age.
// Everything else is trimmed oldest first exactly as before, and in a real
// corpus that is the bulk of the map: the protected families are the long tail
// carrying one or two runs each.
//
// WHAT THIS DOES NOT FIX, said here rather than left to be discovered. A family
// already over the threshold can still have its DISPLAYED run total inflated by
// a re-read, and RAISING `threshold` after the fact re-opens the gap for
// families that cleared the old bar and have since had their hashes trimmed.
// Both are reporting errors, not policy writes.
//
// THE PROTECTED SET NEEDED A CEILING OF ITS OWN, and for a while it had none.
// This block used to say the overflow was "the deliberate trade" and pointed at
// `retainedObservations` as the answer. Reporting a breach is not bounding it.
// `counts.failed` only ever grows and `decisive` asks only about
// `counts.success`, so a family that fails -- or answers `unknown` -- for ever
// stays below the threshold for ever and retains ONE HASH PER OBSERVATION with
// nothing able to evict it. Both scheduled and transcript-triggered scans read
// and rewrite the whole file, so the cost includes I/O on each scan. The
// live map was already pinned at 20,000 of 20,000 before
// the protection was added, which is what that measurement was taken from.
//
// SO THERE ARE TWO TIERS NOW, and `limit` is a hard ceiling rather than an
// aspiration:
//
//   tier 1  trim non-decisive entries oldest first, exactly as before.
//   tier 2  only if the protected entries ALONE still exceed the limit: evict
//           whole FAMILIES, largest hash-holder first, ties broken on the key.
//
// LARGEST FIRST, not oldest and not cheapest-evidence-first the way
// `pruneCandidates` orders its own eviction. The two caps are on different
// resources and the difference matters: candidates are one entry per family, so
// every eviction there frees the same amount and the cheapest evidence should go
// first. Here a single pathological family can hold thousands of hashes while a
// thousand ordinary ones hold two each, and evicting the ordinary ones first
// would delete a thousand families' evidence to free what one eviction frees.
// The family consuming the most of a shared budget is the one that pays for it.
//
// WHOLE FAMILY, INCLUDING ITS CANDIDATE, and that is the part that keeps the
// original guarantee intact. Dropping SOME of a below-threshold family's hashes
// is the inflation this protection exists to stop: a cursor-less re-read
// re-counts every observation whose hash is gone, straight into the
// `counts.success` an auto-safe write is gated on. Dropping ALL of them together
// with the candidate does not, because `mergeCandidate` starts a family it has
// never seen from zero -- the same argument `pruneCandidates` already makes, and
// it leaves the same `prunedCandidates` tombstone, so "this family was observed,
// N times" survives the eviction.
//
// A family carrying a human decision is never evictable, so this can never
// orphan a grant key that `pruneGrantKeys` has already reconciled above it.
// `retainedObservations` therefore now reports only that residue, and on any
// ordinary corpus it is zero.
function pruneObservationHashes(state, limit, protectedKeys = new Set()) {
  const entries = Object.entries(state.observationHashes);
  // Read from the state rather than from the candidate: `scan()` has just
  // refreshed every candidate against `state.threshold`, and a stored
  // `candidate.threshold` from a run with a different setting would make two
  // entries of the same family disagree about whether they are protected.
  const threshold = positive(state.threshold, 3);
  const alive = ([, value]) => Boolean(state.candidates[value.key]);
  const decisive = ([, value]) => state.candidates[value.key].counts.success < threshold;

  let prunedFamilies = 0;
  if (limit > 0) {
    const perFamily = new Map();
    for (const entry of entries) {
      if (!alive(entry) || !decisive(entry)) continue;
      perFamily.set(entry[1].key, (perFamily.get(entry[1].key) || 0) + 1);
    }
    let heldCount = 0;
    for (const count of perFamily.values()) heldCount += count;
    if (heldCount > limit) {
      const ranked = [...perFamily]
        .filter(([key]) => !protectedKeys.has(key))
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      for (const [key, count] of ranked) {
        if (heldCount <= limit) break;
        state.prunedCandidates[key] = Math.max(state.prunedCandidates[key] || 0,
          state.candidates[key].counts.total);
        delete state.candidates[key];
        heldCount -= count;
        prunedFamilies += 1;
      }
      if (prunedFamilies) state.prunedCandidates = prunedCandidates(state.prunedCandidates);
    }
  }

  // Recomputed AFTER the family eviction: an entry whose candidate just went is
  // no longer live, and falls out here rather than needing its own pass.
  const live = entries.filter(alive);
  let kept = live;
  let overCap = 0;
  if (limit > 0 && live.length > limit) {
    const held = live.filter(decisive);
    const trimmable = live.filter((entry) => !decisive(entry));
    const room = Math.max(0, limit - held.length);
    const survivors = new Set(trimmable.slice(Math.max(0, trimmable.length - room))
      .map(([id]) => id));
    kept = live.filter((entry) => decisive(entry) || survivors.has(entry[0]));
    overCap = Math.max(0, kept.length - limit);
  }
  if (kept.length === entries.length) return { pruned: 0, overCap, prunedFamilies };
  state.observationHashes = Object.fromEntries(kept);
  return { pruned: entries.length - kept.length, overCap, prunedFamilies };
}
// Cursors used to be pruned only as a side effect of `scan()` replacing the map
// wholesale. The blind-scan guard suspends that replacement, and it fires for a
// legitimately emptied root as well as for an unreadable one, so in that case
// nothing pruned them at all and the file could only grow.
//
// Existence-based pruning is not available there: a cursor is keyed by a
// SHA-256 of its path, so there is no path left to stat, and a blind scan by
// definition enumerated nothing to compare against. What IS available is a cap.
// A cursor is a pure cache: losing one costs a single re-read of that file, and
// a re-read is deduped by `observationHashes`, which is what makes evicting
// without evidence safe here and not safe for candidates.
//
// THAT DEDUPE ARGUMENT USED TO BE FALSE FOR EXACTLY THESE FILES, and it is the
// other half of this cap rather than a detail of the other one. Both caps
// evicted oldest-first, so the cursor dropped here was the one whose hashes
// `pruneObservationHashes` had already dropped, and the full re-read that
// followed re-counted every success in the file. It holds now because that
// function no longer trims a hash whose family is still below the success
// threshold -- the only families a re-count can promote. The narrower claim,
// which is the one to rely on: evicting a cursor can cost I/O and can inflate
// the reported run total of a family that has ALREADY cleared the threshold; it
// can no longer push a family across one. See the note there for the residue.
//
// Eviction is by `mtimeMs`, oldest transcript first, because the oldest
// transcript is the one least likely to be appended to again and therefore the
// cheapest cursor to have to rebuild. Ties break on the key so the result is
// deterministic.
const CURSOR_LIMIT = 5000;
function pruneCursors(state, limit) {
  const entries = Object.entries(state.cursors);
  if (!(limit > 0) || entries.length <= limit) return 0;
  const ranked = entries.slice().sort((a, b) =>
    (b[1].mtimeMs || 0) - (a[1].mtimeMs || 0) || a[0].localeCompare(b[0]));
  state.cursors = Object.fromEntries(ranked.slice(0, limit));
  return entries.length - limit;
}

// `state.candidates` was the one persisted structure with no cap and no
// eviction, on axes that grow without bound: one entry per domain ever fetched,
// one per MCP server-and-action.
//
// Evidence is not thrown away, in two senses. Nothing that carries a DECISION
// or has reached the bar is evictable at all -- applied, reviewed, auto-safe or
// at-threshold -- so the cap can only ever reach families still below the
// success threshold. And what is evicted leaves a tombstone in
// `prunedCandidates` recording the family name and its run total, so "this
// family was observed, N times" survives even though the derived fields do not.
// The tombstone count is reported by `status()`, so it is not a field written
// and read by nobody.
//
// The tombstone is a record, not a seed: a family observed again starts a fresh
// candidate from zero. Re-counting from an old total would double-count,
// because `pruneObservationHashes` drops the hashes of a family that is gone.
const CANDIDATE_LIMIT = 1000;
// Policy backups were the one structure in this directory with no bound at all.
// `backup()` writes a uniquely named `.bak` per changed target per apply, and
// `undo()` reads only the most recent application's set, so every earlier file
// is unreachable by any code path in the repo -- no reader, no pruner, no
// deleter. Measured on the machine this was found on: 44 files, 562 KB, about
// 1.2 a day, in the one directory where `managedHits` (200), `prunedCandidates`
// (2000), `candidates` (1000), `cursors` (5000) and `observationHashes` (20000)
// are all explicitly capped.
//
// THAT LAST ONE STOPPED BEING TRUE and is true again. Between the evidence-cap
// fix and this one, `observationHashes` had a limit that the protected set was
// allowed to exceed without bound -- so this inventory named a cap that did not
// hold, in a comment whose whole job is to say what is bounded here. It is a
// hard ceiling again, in two tiers; see `pruneObservationHashes` above for the
// eviction order the second tier uses. If a cap named in this list ever becomes
// advisory again, this sentence is the one that has to change with it.
//
// 200 files is roughly five months at that rate and a couple of megabytes. A
// FILE count rather than a byte budget, because how big a settings.json is is
// not this module's business, and a count is the thing a reader can check
// against `ls`.
const BACKUP_LIMIT = 200;
// The names `backup()` writes, and nothing else. `setDerivedGuidance` writes
// `<name>.pre-derived` into the SAME directory, so a pruner that swept it by
// age would eventually delete the pre-derived copy of the user's CLAUDE.md.
// Anchored on the kinds `lastApplication` accepts, so a file this module did
// not write cannot match by accident.
const BACKUP_NAME = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-(?:claude|claude-claims|codex|codex-claims)-[0-9a-f]{8}\.bak$/;
function pruneCandidates(state, limit, protectedKeys) {
  const keys = Object.keys(state.candidates);
  if (!(limit > 0) || keys.length <= limit) return 0;
  const evictable = keys.filter((key) => {
    const item = state.candidates[key];
    if (protectedKeys.has(key)) return false;
    return !item.autoSafe && !item.meetsThreshold;
  });
  // Cheapest evidence first: fewest runs, then the key, so two scans of the
  // same state evict the same families.
  evictable.sort((a, b) =>
    state.candidates[a].counts.total - state.candidates[b].counts.total || a.localeCompare(b));
  const excess = Math.min(evictable.length, keys.length - limit);
  for (const key of evictable.slice(0, excess)) {
    const runs = state.candidates[key].counts.total;
    state.prunedCandidates[key] = Math.max(state.prunedCandidates[key] || 0, runs);
    delete state.candidates[key];
  }
  state.prunedCandidates = prunedCandidates(state.prunedCandidates);
  return excess;
}

// The same reconciliation `pruneObservationHashes` does, for the grant lists. A
// key whose candidate `sanitizeState` dropped sat in `applied.claude` and
// `reviewed.claude` forever, and the v1.4.0 crash fix guarded the read rather
// than removing the orphan.
//
// No provenance is discarded by this that an apply does not discard already:
// `applyUnlocked`'s retention filter drops exactly these keys from `nextClaude`
// on every non-observe apply, and an orphan contributes no permission to the
// claims registry either way, because the permission is rendered FROM the
// candidate. This only makes the state agree with that sooner, and makes
// `--learn status` stop listing a grant whose family no longer exists.
function pruneGrantKeys(state) {
  let removed = 0;
  const keep = (list) => {
    const next = list.filter((key) => state.candidates[key]);
    removed += list.length - next.length;
    return next;
  };
  for (const kind of ['claude', 'codex']) {
    state.applied[kind] = keep(state.applied[kind]);
    state.reviewed[kind] = keep(state.reviewed[kind]);
  }
  for (const record of Object.values(state.codexTargets)) {
    record.applied = keep(record.applied);
    record.reviewed = keep(record.reviewed);
  }
  return removed;
}

function observationHash(observation, key) {
  const identity = observation?.id || JSON.stringify([
    observation?.source, observation?.tool, observation?.callId, observation?.command,
  ]);
  return hash(Buffer.from(`${identity}\0${key}`, 'utf8'));
}
function applyArguments(value, additional) {
  if (Array.isArray(value)) return { ...(object(additional) ? additional : {}), keys: value };
  return object(value) ? { ...value } : object(additional) ? { ...additional } : {};
}
// Every message that reports a Codex verdict has to say which files produced it
// and what it could not see. A verdict that names one file when several were
// evaluated points the reader at the wrong file, and a verdict that stays silent
// about managed and system policy claims to have checked more than it did.
function ruleSetDescription(ruleSet, temp, targetPath) {
  const checked = (ruleSet?.effective || []).map((file) => (file === temp ? `${targetPath} (pending)` : file));
  if (!checked.length) return '';
  const failures = (ruleSet?.failures || [])
    .map((failure) => `${failure.path} (${failure.code})`);
  return `\nRule files evaluated together: ${checked.join(', ')}.` +
    (failures.length ? `\nRule directories that could not be listed: ${failures.join(', ')}.` : '') +
    (ruleSet?.blindSpots?.length ? `\n${ruleSet.blindSpots.join(' ')}` : '');
}
function defaultCodexValidator(text, context) {
  fs.mkdirSync(path.dirname(context.path), { recursive: true });
  const temp = path.join(path.dirname(context.path),
    `.permission-wildcarding-validate.${process.pid}.${crypto.randomBytes(6).toString('hex')}.rules`);
  // INSIDE the try, not above it. `writeFileSync` opens the file and then
  // writes, so a failure part way through -- ENOSPC, a quota stop, an
  // interrupted write -- leaves the temp on disk with the throw escaping over
  // the `finally` that exists to remove it. The file is created with `wx`, so
  // the orphan also makes the NEXT validation with the same pid and random
  // suffix fail EEXIST. `atomicWrite` in this file and `writeFileAtomicSync`
  // in permissions.js have the same shape; this was the third copy of it.
  //
  // The `finally` tolerates the file never existing, which is the other half of
  // moving the write in: an `unlinkSync` of a path that was never created is
  // ENOENT and is already swallowed.
  try {
    fs.writeFileSync(temp, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    const command = Array.isArray(context.command) && context.command.length
      ? context.command.map(String) : ['__claude_wildcarding_validation__'];
    // THE EFFECTIVE SET, NOT THE ONE FILE.
    //
    // `-r/--rules` is repeatable ("Paths to execpolicy rule files to evaluate"),
    // and Codex resolves a conflict between visible rule files toward the MORE
    // RESTRICTIVE decision. Checking the candidate alone therefore answers a
    // question nobody asked: whether the file parses and allows the prefix in an
    // empty world. A neighbouring `.rules` file that forbids the same prefix
    // makes the deployed answer `forbidden` while this check still said `allow`.
    //
    // The temp file stands IN PLACE OF the file being replaced, never beside it.
    // Adding it as an extra leaves the old copy visible too, which is a state no
    // write ever produces and which would let a stale duplicate mask a conflict.
    // Built here, never supplied. `context.ruleSet ||` used to lead this line and
    // the only invocation of this validator builds a context without that key, so
    // the left branch could not be taken. An override nobody can reach is not an
    // extension point, it is a second way for the check and the write to disagree
    // about which files are visible. No `workspaceRoot`, deliberately: a project's
    // rules never decide a user-scope write (src/codex-policy.js says why).
    const ruleSet = codexRuleFileSet({
      home: context.home, codexHome: context.codexHome, target: context.path, substitute: temp,
    });
    const rulesArgs = codexRulesArguments(
      ruleSet.effective && ruleSet.effective.length ? ruleSet.effective : [temp],
    );
    // Fails closed on purpose: no reachable codex means no validation, and an
    // unvalidated rules file must never be written.
    const executable = context.codexExecutable || 'codex';
    // The learned tokens and the rule paths are text, not fixed words, so an npm codex.cmd
    // runs as the node script it names and never meets cmd.exe; any other batch file refuses
    // an argument cmd.exe would expand, which fails this check closed (src/exec-resolve.js,
    // BATCH_UNSAFE_ARGUMENT). Through cmd.exe a `%NAME%` token was also checked as its
    // expansion, so the prefix proved was not the prefix written.
    const checkArgs = ['execpolicy', 'check', ...rulesArgs, '--', ...command];
    const launch = npmShimLaunch(executable, checkArgs) || commandLaunch(executable, checkArgs);
    // Name the way out. This surfaces in the dashboard's Auto Learn card, where
    // an error with no remedy reads as the feature being broken; the setting has
    // existed all along and nothing said so. An explicit path is honoured
    // directly, batch shim included.
    //
    // Raised from two places because the two platforms fail differently: on
    // Windows resolution has to succeed before spawn is even attempted, while
    // on POSIX the name is handed to spawn and comes back ENOENT. Same advice
    // either way, so the message is built once.
    const notFound = new Error(
      `codex executable not found: ${executable}. Looked on PATH and in the standard ` +
      'npm locations. Point at it with the permissionWildcarding.autoLearn.codexExecutable ' +
      'setting, or --codex-executable on the CLI, e.g. ' +
      '/usr/local/bin/codex, or C:/Users/<you>/AppData/Roaming/npm/codex.cmd',
    );
    if (process.platform === 'win32' && !launch.resolved) throw notFound;
    const result = spawnSync(launch.file, launch.args,
      { encoding: 'utf8', windowsHide: true, timeout: 30000, ...launch.options });
    if (result.error) throw result.error.code === 'ENOENT' ? notFound : result.error;
    // Name the neighbours. A rejection or a non-allow decision is now an answer
    // about the whole visible set, so reporting only the generated file sends
    // the reader to the wrong file when another one is the harsher voice.
    const checked = ruleSetDescription(ruleSet, temp, context.path);
    if (result.status !== 0) throw new Error(
      `codex execpolicy check rejected generated rules: ${clean(result.stderr || result.stdout || `exit ${result.status}`, 500)}${checked}`,
    );
    let parsed = {};
    try { parsed = JSON.parse(result.stdout); } catch {}
    const decision = parsed.decision || parsed.result?.decision || parsed.effective_decision;
    const expectedDecision = context.expectedDecision || 'allow';
    const severity = { allow: 0, prompt: 1, forbidden: 2 };
    if (context.command && (expectedDecision === 'allow' ? decision !== 'allow' :
        !Object.hasOwn(severity, decision) || severity[decision] < severity[expectedDecision])) throw new Error(
      expectedDecision === 'allow'
        ? `codex execpolicy check did not allow generated prefix: ${command.join(' ')}${checked}`
        : `codex execpolicy check did not preserve ${expectedDecision} for prefix: ${command.join(' ')}${checked}`,
    );
    // TWO FIELDS, not six. `ruleFiles`, `checkedFiles`, `ruleSetFailures` and
    // `blindSpots` were returned here and read by nothing -- not production, not
    // a test. All four describe the rule set this check evaluated, and that
    // information does reach the user: `ruleSetDescription` renders it into the
    // message of every rejection above, which is where a reader needs it. A
    // second copy on the success path is a contract nobody exercises.
    return {
      valid: true,
      decision: context.command ? decision : undefined,
    };
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}
function createAutoLearnManager(options = {}) {
  const aliases = object(options.paths) ? options.paths : {};
  // One spelling each. `homeDir` and `successThreshold` went 2026-10-13: the extension set both spellings
  // to one value, so each leg was shadowed (test/codex-inventory-ui.test.js now fails on a supplied key this
  // factory does not read). `claudeHistoryPath`, `codexHistoryPath`, `validateCodexRules` and `codexBundlePath`
  // went 2026-10-14 with no supplier at all in src, bin, vscode-extension, scripts or test, and
  // test/auto-learn-manager.test.js pins each as ignored and the spelling that remains as read.
  const home = path.resolve(options.home || os.homedir());
  const codexHome = resolveCodexHome({ codexHome: options.codexHome,
    ...(options.home !== undefined ? { home } : {}) });
  const configuredMode = MODES.has(options.mode) ? options.mode : 'recommend';
  const configuredThreshold = positive(options.threshold, 3);
  const workspaceRoot = options.workspaceRoot ? path.resolve(options.workspaceRoot) : null;
  const userDataDir = path.join(home, '.claude', 'wildcarding');
  const workspaceId = workspaceRoot ? hash(Buffer.from(normalizedPath(workspaceRoot), 'utf8')).slice(0, 16) : null;
  const defaultStatePath = path.join(userDataDir,
    workspaceId ? `auto-learn-state.${workspaceId}.json` : 'auto-learn-state.json');
  const requestedStatePath = configuredPath(home, options.statePath ?? aliases.state, defaultStatePath);
  const statePath = within(userDataDir, requestedStatePath) ? requestedStatePath : defaultStatePath;
  const claudeClaimsPath = path.join(userDataDir, 'claude-policy-claims.json');
  const claudeClaimantId = `state-sha256:${hash(Buffer.from(normalizedPath(statePath), 'utf8')).slice(0, 24)}`;

  const requestedLockPath = configuredPath(home, options.lockPath ?? aliases.lock,
    path.join(userDataDir, 'auto-learn-policy.lock'));
  const lockPath = within(userDataDir, requestedLockPath)
    ? requestedLockPath : path.join(userDataDir, 'auto-learn-policy.lock');
  const requestedBackupDir = configuredPath(home, options.backupDir ?? aliases.backups,
    path.join(userDataDir, 'backups'));
  const backupDir = within(userDataDir, requestedBackupDir)
    ? requestedBackupDir : path.join(userDataDir, 'backups');
  const claudeSettingsPath = configuredPath(home,
    options.claudeSettingsPath ?? aliases.claudeSettings, path.join(home, '.claude', 'settings.json'));
  const explicitCodex = Object.prototype.hasOwnProperty.call(options, 'codexRulesPath') ||
    Object.prototype.hasOwnProperty.call(aliases, 'codexRules');
  const codexValue = Object.prototype.hasOwnProperty.call(options, 'codexRulesPath')
    ? options.codexRulesPath : aliases.codexRules;
  const codexRulesPath = configuredPath(home, explicitCodex ? codexValue : undefined,
    path.join(codexHome, 'rules', 'permission-wildcarding.rules'));
  const codexTargetId = codexRulesPath
    ? hash(Buffer.from(normalizedPath(codexRulesPath), 'utf8')).slice(0, 16) : null;
  const codexClaimsPath = codexTargetId ? path.join(userDataDir, `codex-policy-claims.${codexTargetId}.json`) : null;
  // Inventory remains available when automatic Codex writing is disabled.
  const inventoryTarget = codexRulesPath || path.join(codexHome, 'rules', 'permission-wildcarding.rules');
  const inventoryClaims = codexClaimsPath || path.join(userDataDir,
    `codex-policy-claims.${hash(Buffer.from(normalizedPath(inventoryTarget))).slice(0, 16)}.json`);
  const codexRemovalPath = path.join(userDataDir,
    `codex-removals.${hash(Buffer.from(normalizedPath(codexHome))).slice(0, 16)}.json`);
  const codexBackupPath = path.join(home, '.ai-acolyte', 'backups',
    `codex-policy.${hash(Buffer.from(normalizedPath(codexHome))).slice(0, 16)}.json`);
  const claudeRoots = configuredRoots(home,
    options.claudeRoots ?? aliases.claudeHistory,
    [path.join(home, '.claude', 'projects')]);
  // BOTH folders Codex writes transcripts to: archiving a thread MOVES its rollout
  // from `sessions/YYYY/MM/DD/` to a flat `archived_sessions/` (measured 2026-10-13),
  // and a default of `sessions/` alone dropped its calls from the corpus on the spot.
  const codexRoots = configuredRoots(home,
    options.codexRoots ?? aliases.codexHistory,
    [path.join(codexHome, 'sessions'), path.join(codexHome, 'archived_sessions')]);
  const historyScanner = typeof options.historyScanner === 'function' ? options.historyScanner : scanHistoryFiles;
  // Injectable for the fixtures that have to make the two stores disagree, and
  // resolved from the configured roots rather than once from `home`, because a
  // test points the roots somewhere else and a detector that ignored that would
  // be checking the developer's real `~/.codex` while the fixture sat unread.
  const historyStoreProbe = typeof options.codexHistoryStore === 'function'
    ? options.codexHistoryStore : codexHistoryStoreState;
  // Worst LAST. `unavailable` sits between `exact` and `partial` on purpose: it
  // is a property of the interpreter rather than of the corpus, so it must not
  // mask a root that genuinely failed to read, and it must not be rounded up
  // into one either. `skipped` stays the worst, because "no input at all" is
  // less of an answer than "one half of the comparison could not run".
  const RANK = { exact: 0, unavailable: 1, partial: 2, skipped: 3 };
  // Roots and home are closed over, never passed: this was once CALLED with `{ home, codexRoots }`, an
  // object built and discarded on every scan. Its one argument (2026-10-14) is the SCAN RESULT, handed on
  // as `scan` because it holds what nothing else here does: that scan's own listing of these folders, the
  // probe's first walk (codexHistoryStoreState, prewalkedRollouts in history-adapters.js).
  //
  // ONE PROBE PER CODEX HOME, NOT PER ROOT. The roots are grouped by the folder
  // that holds them, and each group is probed once with all of its roots. Per
  // root was right while there was one root per home; with `sessions/` and
  // `archived_sessions/` side by side, a probe of either alone reads the other's
  // threads as orphans, and the corpus is stale by construction.
  function codexHistoryStore(scan) {
    const roots = codexRoots.length ? codexRoots
      : [path.join(codexHome, 'sessions'), path.join(codexHome, 'archived_sessions')];
    const groups = new Map();
    for (const root of roots) {
      const key = normalizedPath(path.dirname(root));
      if (!groups.has(key)) groups.set(key, { codexHome: path.dirname(root), dirs: [] });
      groups.get(key).dirs.push(root);
    }
    let stale = false;
    let inspected = 'exact';
    const reasons = [];
    const notes = [];
    const findings = { orphans: 0, relocated: 0, projectionAhead: 0, emptyRollouts: 0 };
    for (const group of groups.values()) {
      // No `sessionsDir: group.dirs[0]` (dropped 2026-10-14): the probe reads it only when `sessionsDirs`
      // is empty, which `group.dirs` never is, so it was ignored on every call. Direct callers still may.
      const state = historyStoreProbe({ home, codexHome: group.codexHome, sessionsDirs: group.dirs, scan }) || {};
      if (state.stale) stale = true;
      // Worst wins. One root inspected exactly does not redeem another that
      // could not be read: the answer for the corpus is only as good as its
      // weakest member, and rounding that up is the reporting failure this
      // detector exists to prevent.
      if ((RANK[state.inspected] ?? 2) > RANK[inspected]) inspected = state.inspected || 'skipped';
      for (const reason of state.reasons || []) if (!reasons.includes(reason)) reasons.push(reason);
      for (const note of state.notes || []) if (!notes.includes(note)) notes.push(note);
      // Summed. A probe that reports no findings -- one injected before they
      // existed -- contributes zero, and its `stale` and reasons above still
      // carry its verdict, so the panel falls back to the generic phrase.
      const found = object(state.findings) ? state.findings : {};
      for (const name of Object.keys(findings)) findings[name] += Math.max(0, Number(found[name]) || 0);
    }
    return { stale, inspected, reasons, notes, findings };
  }
  const codexValidator = typeof options.codexValidator === 'function' ? options.codexValidator
    : defaultCodexValidator;
  const codexExecutable = options.codexExecutable || 'codex';
  const afterPolicyWrite = typeof options.testHooks?.afterPolicyWrite === 'function'
    ? options.testHooks.afterPolicyWrite : null;
  const lockStaleMs = Number.isFinite(options.lockStaleMs) ? Math.max(0, options.lockStaleMs) : 10 * 60 * 1000;
  const observationHashLimit = Number.isFinite(options.observationHashLimit)
    ? Math.max(0, Math.floor(options.observationHashLimit)) : 20000;
  const cursorLimit = Number.isFinite(options.cursorLimit)
    ? Math.max(0, Math.floor(options.cursorLimit)) : CURSOR_LIMIT;
  const candidateLimit = Number.isFinite(options.candidateLimit)
    ? Math.max(0, Math.floor(options.candidateLimit)) : CANDIDATE_LIMIT;
  const backupLimit = Number.isFinite(options.backupLimit)
    ? Math.max(0, Math.floor(options.backupLimit)) : BACKUP_LIMIT;
  // Cached, because the policy is a client-refreshed cache and re-reading it per
  // candidate would only add I/O to a listing — but keyed on a cheap stat rather
  // than held for the manager's lifetime. Nothing watches the policy file, and
  // the extension keeps one manager across policy changes, so a lifetime cache
  // made `status()` keep reporting the pre-change verdict until some unrelated
  // event happened to rebuild the manager. A stat per call is the smallest thing
  // that fixes that without reparsing.
  //
  // `absent` is a real key rather than a miss: a machine with no
  // managed-settings.json is the normal console-managed case, and a policy that
  // appears later has to invalidate too.
  let policyCache;
  let policyStamp;
  const policyFingerprint = () => {
    try {
      const stat = fs.statSync(options.managedPolicyPath || defaultPolicyPath(home));
      return `${stat.mtimeMs}:${stat.size}`;
    } catch { return 'absent'; }
  };
  const managedPolicy = () => {
    // An injected policy is the caller's own object, not a file. Never stat it
    // and never re-read it, or a test that passes a literal would find its
    // policy replaced by whatever this machine happens to have.
    if (options.managedPolicy !== undefined) return options.managedPolicy;
    // Stamp BEFORE reading. If the file changes mid-read the stored stamp is the
    // pre-change one, so the next call re-reads — one wasted read, rather than
    // caching content under a stamp that says it is current.
    const stamp = policyFingerprint();
    if (policyCache !== undefined && stamp === policyStamp) return policyCache;
    policyStamp = stamp;
    policyCache = readPolicy({ home, policyPath: options.managedPolicyPath });
    return policyCache;
  };
  // Turns a file path into the managed rule that governs it, for the scanner to
  // record. The scanner calls this while the path is still in hand and keeps
  // only the returned rule, so no path reaches an observation or the state file.
  // Paths are normalized to forward slashes because a managed glob is written
  // that way and a Windows path would never match one.
  const probeMatcher = () => {
    const policy = managedPolicy();
    if (!policy || !policy.present) return undefined;
    const deny = Array.isArray(policy.raw?.deny) ? policy.raw.deny : [];
    const ask = Array.isArray(policy.raw?.ask) ? policy.raw.ask : [];
    if (!deny.length && !ask.length) return undefined;
    return (tool, filePath) => {
      const probe = `${tool}(${String(filePath).replace(/\\/g, '/')})`;
      return deny.find((rule) => coversPermission(rule, probe))
        || ask.find((rule) => coversPermission(rule, probe))
        || null;
    };
  };
  const clock = typeof options.now === 'function' ? options.now : () => new Date();
  const now = () => {
    const value = clock();
    return (value instanceof Date ? value : new Date(value)).toISOString();
  };

  function load() {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`Cannot read Auto Learn state: ${error.message}`);
    }
    const state = sanitizeState(raw, configuredMode, configuredThreshold);
    if (codexTargetId) {
      if (!state.codexTargets[codexTargetId]) state.codexTargets[codexTargetId] =
        Object.keys(state.codexTargets).length === 0
          ? { applied: state.applied.codex.slice(), reviewed: state.reviewed.codex.slice() }
          : { applied: [], reviewed: [] };
      state.applied.codex = state.codexTargets[codexTargetId].applied.slice();
      state.reviewed.codex = state.codexTargets[codexTargetId].reviewed.slice();
    } else {
      state.applied.codex = [];
      state.reviewed.codex = [];
    }
    for (const item of Object.values(state.candidates)) refresh(item, state.threshold);
    return state;
  }
  // Refuses to write over a state file a NEWER copy of the tool wrote.
  //
  // `persistentState` serializes a whitelist of known keys, which is right for
  // rejecting junk and wrong for coexisting with a newer build: an older copy
  // round-trips the file and writes it back WITHOUT the fields it has never
  // heard of. That is not hypothetical -- three extension versions were
  // installed at once on a real machine, each with its own watcher and timer
  // against one state file, and `managedHits` was emptied twice within minutes
  // of being populated. The advisory lock does not help, because every writer
  // is individually correct and takes the lock properly.
  //
  // Carrying unknown keys through instead was the other candidate fix and is
  // the weaker one: it preserves a field's BYTES without preserving its
  // meaning, so a field whose shape changed is carried forward wrong, and it
  // reinstates exactly the junk the whitelist exists to reject. Refusing is
  // strict, loud, and would have named the multi-install problem the first time
  // it happened instead of leaving a table that emptied itself.
  //
  // The version read is the one this process loaded. A newer copy that writes
  // between our load and our save is what the lock serializes, and the next
  // load refuses.
  function save(state) {
    if (Number.isInteger(state.sourceVersion) && state.sourceVersion > VERSION) {
      throw new Error(
        `Refusing to write Auto Learn state version ${VERSION} over version ` +
        `${state.sourceVersion}: ${statePath} was written by a newer copy of this tool, ` +
        'and saving would drop the fields this copy does not know about. ' +
        'Upgrade or uninstall the older install.',
      );
    }
    atomicWrite(statePath, JSON.stringify(persistentState(state), null, 2) + '\n');
  }
  // Shared with the extension wildcarding pass so the two writers of
  // settings.json cannot interleave, and so a wildcarding rewrite cannot land
  // between the settings write and the claims write of one application.
  // `lockOwner` is supplied by the extension's worker runner, which removes a lock still
  // carrying it once this thread has exited (vscode-extension/autoLearnWorkerRunner.js,
  // releaseAbandonedLock). Absent, as for the CLI and in-process callers, each acquisition
  // picks its own token as before.
  const { locked } = createPolicyLock({ lockPath, staleMs: lockStaleMs, now, owner: options.lockOwner });
  const mcpOptions = { ...(options.codexMcpConfigOptions || {}), home, codexHome, workspaceRoot, codexExecutable };
  const codexRuleStore = createCodexRuleStore({ codexHome, home, codexExecutable, target: inventoryTarget, workspaceRoot,
    claimsPath: inventoryClaims, storePath: codexRemovalPath, backupPath: codexBackupPath, snapshot, atomicWrite,
    afterWrite: afterPolicyWrite,
    assertExternalReady: () => assertCodexMcpReady(mcpOptions),
    validate: (file, text, checks = []) => {
      const commands = checks.flatMap(({ pattern, decision }) => {
        let expanded = [[]];
        for (const position of pattern) {
          const tokens = Array.isArray(position) ? position : [position];
          if (expanded.length * tokens.length > 256) throw new Error('Codex reviewed rule has too many alternatives.');
          expanded = expanded.flatMap((prefix) => tokens.map((token) => [...prefix, token]));
        }
        return expanded.map((command) => ({ command, expectedDecision: decision }));
      });
      for (const check of commands.length ? commands : [{ command: null }]) {
        const result = codexValidator(text, { path: file, codexExecutable, home, codexHome, ...check });
        if (result?.then || (result !== true && result?.valid !== true)) throw new Error(
          `codex execpolicy check rejected rule change${result?.error ? ': ' + clean(result.error, 500) : ''}`);
        if (check.command && result !== true) {
          const severity = { allow: 0, prompt: 1, forbidden: 2 };
          if (!Object.hasOwn(severity, result.decision) || (check.expectedDecision === 'allow'
            ? result.decision !== 'allow' : severity[result.decision] < severity[check.expectedDecision])) {
            throw new Error(`codex execpolicy check did not preserve the reviewed ${check.expectedDecision} decision.`);
          }
        }
      }
    },
  });
  const codexInventory = () => locked(() => { codexRuleStore.backup(); return codexRuleStore.inventory(); });
  const removeCodexRules = (request) => locked(() => codexRuleStore.remove(request));
  const codexRestoreInventory = () => locked(() => { codexRuleStore.backup(); return codexRuleStore.restoreInventory(); });
  const restoreCodexRules = (request) => locked(() => codexRuleStore.restore(request));
  const codexApprovalInventory = (kind) => locked(() => { codexRuleStore.backup(); return codexRuleStore.approvalInventory(kind); });
  const approveCodexRules = (request) => locked(() => codexRuleStore.approve(request));
  const mcpReview = createCodexMcpReview({ options: mcpOptions, loadState: load,
    fingerprint: candidateFingerprint, assertRulesReady: (request) => codexRuleStore.assertReady(undefined, request) });
  const codexMcpInventory = () => locked(() => mcpReview.inventory());
  const planCodexMcp = (request) => locked(() => mcpReview.plan(request));
  const approveCodexMcp = (request) => locked(() => mcpReview.apply(request));
  const undoCodexMcp = (request) => locked(() => mcpReview.restore(request));
  const recoverCodexMcp = (request) => locked(() => mcpReview.recover(request));
  // Why one permission cannot pay off, or null: a managed rule makes it inert, or the user's own deny or
  // ask covers it (ask since K2: deny, then ask, then allow, docs/claude-code-permissions.md "Precedence").
  // One verdict per listing and per application, read by `clone`, the write's gate and its per-spelling check.
  function refusalFor(policy, user) {
    return (permission) => {
      if (assessPermission(policy, permission) === 'inert') return overridingRule(policy, permission) || {};
      const denied = user.deny.find((rule) => coversPermission(rule, permission));
      if (denied) return { decision: 'deny', rule: denied, source: 'user-deny' };
      const asked = user.ask.find((rule) => coversPermission(rule, permission));
      return asked ? { decision: 'ask', rule: asked, source: 'user-ask' } : null;
    };
  }
  // `policy` is a PARAMETER rather than a `managedPolicy()` call, because this
  // runs once per candidate and `managedPolicy()` stats the policy file to
  // check its cache stamp: 36.2 us each, so a listing did N stats where one
  // would do. The verdict cannot change within a single listing anyway. The
  // same holds for `refusal`, which also carries the user's deny list.
  function clone(item, known, policy, removals, refusal) {
    const codexSuppressed = codexRuleStore.suppressed(item.prefix, removals);
    const to = [
      ...(known.claude.has(item.key) ? ['claude'] : []),
      ...(known.codex.has(item.key) && !codexSuppressed ? ['codex'] : []),
    ];
    // Managed settings outrank user settings and evaluate ask before allow, so
    // a family a managed ask covers cannot be granted here: writing the rule
    // changes nothing and the prompt survives. Withhold the proposal rather
    // than offer work that cannot pay off. Policy is never consulted to WIDEN
    // eligibility, only to withhold it. The verdict is the family RULE's, on
    // purpose: an ask covering only an alternate spelling leaves the family
    // eligible, and the write withholds that spelling alone (applyUnlocked, G2).
    //
    // And the user's OWN deny, by the same refusal() the write uses (J2, 2026-10-14). Until
    // then this judged the managed verdict alone, while applyUnlocked's gate also withholds a
    // rule a user deny covers. So a family the user had denied listed `eligibleTargets:
    // ['claude']` and stayed pending for ever: the dashboard read "1 to review" (or "1 safe to
    // apply") with its warning state, Review offered it, and applying it wrote nothing and
    // reported it withheld (reproduced on 7d08ced). The Codex target is untouched: a Claude
    // deny says nothing about a Codex rule. `policy` stays the managed verdict alone, which is
    // what managedSummary and the blocked-family report mean by it. A user ask likewise (K2).
    const policyVerdict = assessPermission(policy, item.claudePermission);
    const claudeRefused = Boolean(claudeSettingsPath && item.claudePermission && refusal(item.claudePermission));
    const eligibleTargets = [
      ...(claudeSettingsPath && !claudeRefused && claudeEligible(item, true) ? ['claude'] : []),
      ...(codexRulesPath && !codexSuppressed && !removals.pending && codexEligible(item, true) ? ['codex'] : []),
    ];
    return {
      ...item, prefix: item.prefix.slice(), reasons: item.reasons.slice(),
      sources: item.sources.slice(), permissions: item.permissions.slice(),
      counts: { ...item.counts },
      fingerprint: candidateFingerprint(item), eligibleTargets,
      codexSuppressed,
      policy: policyVerdict,
      pendingTargets: eligibleTargets.filter((target) => !to.includes(target)),
      applied: to.length > 0, appliedTo: to,
    };
  }
  function listCandidates(query = {}) {
    return candidatesFrom(load(), query);
  }
  function candidatesFrom(state, query = {}) {    const known = { claude: new Set(state.applied.claude), codex: new Set(state.applied.codex) };
    const policy = managedPolicy();
    const refusal = refusalFor(policy, readUserRules());
    const removals = codexRuleStore.read();
    let result = Object.values(state.candidates).map((item) => clone(item, known, policy, removals, refusal));
    if (query.autoSafe === true) result = result.filter((item) => item.autoSafe);
    if (query.pending === true) result = result.filter((item) => item.pendingTargets.length > 0);
    if (query.disposition) {
      const allowed = new Set(Array.isArray(query.disposition) ? query.disposition : [query.disposition]);
      result = result.filter((item) => allowed.has(item.disposition));
    }
    return result.sort((a, b) => a.key.localeCompare(b.key));
  }
  // Entries already sitting in the user's allow list that a managed rule
  // overrides. Reported, never removed: this policy file is a client-refreshed
  // CACHE, and deleting a live grant because a stale copy calls it dead is the
  // same error with the sign flipped. The module may withhold a proposal, never
  // widen or revoke one.
  function deadAllowEntries(policy) {
    if (!claudeSettingsPath) return [];
    const now = snapshot(claudeSettingsPath);
    if (!now.exists) return [];
    let settings;
    try { settings = JSON.parse(now.content.toString('utf8').replace(/^\uFEFF/, '')); }
    catch { return []; }
    if (!object(settings)) return [];
    const allow = Array.isArray(settings.permissions?.allow) ? settings.permissions.allow : [];
    const seen = new Set();
    const dead = [];
    for (const entry of allow) {
      if (typeof entry !== 'string' || seen.has(entry)) continue;
      seen.add(entry);
      const override = overridingRule(policy, entry);
      if (override) dead.push({ permission: entry, ...override });
    }
    return dead.sort((a, b) => a.permission.localeCompare(b.permission));
  }
  // The verdict was computed for every candidate and read by nothing, so a
  // family a managed ask blocks just vanished from Review while its prompts
  // kept arriving, and a grant already written into settings looked like it had
  // simply failed. Naming the rule that cannot be beaten is the only useful
  // thing left to say about such a family, so say it.
  function managedSummary(all, hits) {
    const policy = managedPolicy();
    const state = policy.unreadable ? 'unreadable' : (policy.present ? 'present' : 'absent');
    // Degraded must never read as clean. With no usable policy there is no
    // verdict to report, so the counts are null rather than a confident zero.
    if (state !== 'present') return {
      policy: state, path: policy.path, degraded: state === 'unreadable',
      error: policy.error || null, verdicts: null, inertFamilies: [], deadAllowEntries: [],
      costliestRules: [],
    };
    const verdicts = { inert: 0, partial: 0, redundant: 0, effective: 0, unknown: 0 };
    const inertFamilies = [];
    for (const item of all) {
      if (!item.claudePermission) continue;
      const verdict = assessPermission(policy, item.claudePermission);
      verdicts[verdict] = (verdicts[verdict] || 0) + 1;
      if (verdict === 'inert') inertFamilies.push({
        key: item.key, permission: item.claudePermission, runs: item.counts?.success ?? 0,
        ...(overridingRule(policy, item.claudePermission) || {}),
      });
    }
    inertFamilies.sort((a, b) => b.runs - a.runs || a.key.localeCompare(b.key));
    // What the prompts actually cost, ranked by managed rule. Two sources,
    // because the two halves of the friction surface are shaped differently: a
    // shell family renders a permission that can be assessed, so its evidence
    // is the family's own run count, while a file tool renders no permission by
    // design and its evidence arrives as a per-rule hit count from the scan.
    // Without this the report could name a blocked family but never say which
    // rule was expensive, which is the only question a policy owner can act on.
    const costs = new Map();
    // `clean` on the way in, for the same reason the hit table applies it on the
    // way in. The two suppliers disagreed: a managed-hits key has been through
    // `clean(rule, 200)` since it was recorded, while the inert-family side
    // arrives as the raw string from `~/.claude/remote-settings.json`, and that
    // string is interpolated into the user's CLAUDE.md by `derived-guidance`.
    // Sanitising at the interpolation (`cleanRule` there) makes the block safe;
    // sanitising here as well is what makes the two suppliers agree, so a rule
    // that reaches this table by both routes cannot land as two entries whose
    // prompt counts each understate the real cost.
    const addCost = (rule, runs, tools) => {
      const text = clean(rule, 200);
      if (!text || !(runs > 0)) return;
      const entry = costs.get(text) || { rule: text, prompts: 0, tools: [] };
      entry.prompts += runs;
      for (const tool of (Array.isArray(tools) ? tools : [tools])) {
        if (tool && !entry.tools.includes(tool)) entry.tools.push(tool);
      }
      costs.set(text, entry);
    };
    for (const family of inertFamilies) {
      addCost(family.rule, family.runs, family.permission?.split('(')[0]);
    }
    for (const [rule, record] of Object.entries(object(hits) ? hits : {})) {
      addCost(rule, record.hits, record.tools);
    }
    // A hit-table key has been through `clean`, which collapses whitespace runs
    // and truncates at 200 characters, so comparing it to the raw policy string
    // could never match for a long or oddly spaced rule and the entry was
    // reported as an `ask`. Deny is the stricter fact and it ends up quoted
    // verbatim in a standing instruction, so put both sides through the same
    // transform before deciding.
    const denySet = new Set((policy.raw?.deny || []).map((item) => clean(item, 200)));
    const costliestRules = [...costs.values()]
      .map((entry) => ({
        ...entry, tools: entry.tools.filter(Boolean).sort(),
        decision: denySet.has(clean(entry.rule, 200)) ? 'deny' : 'ask',
      }))
      .sort((a, b) => b.prompts - a.prompts || a.rule.localeCompare(b.rule));
    return {
      policy: state, path: policy.path, degraded: false, error: null,
      verdicts, inertFamilies, deadAllowEntries: deadAllowEntries(policy),
      costliestRules,
    };
  }
  // Why a single pasted command is still prompting. "Your allow rule matches, so
  // this should not have prompted" is the wrong answer whenever a managed ask
  // covers the command, and it is the answer the caller would otherwise give,
  // because a user allow entry really does match. Reading the policy is the only
  // way to name the actual cause.
  function explainManaged(permission) {
    const policy = managedPolicy();
    return {
      policy: policy.unreadable ? 'unreadable' : (policy.present ? 'present' : 'absent'),
      degraded: Boolean(policy.unreadable),
      verdict: assessPermission(policy, permission),
      override: overridingRule(policy, permission),
    };
  }
  // What the managed report implies the agent should do differently, plus what a
  // human has already ruled on. Read-only: deriving is separate from installing
  // so a mitigation can be shown and refused.
  // Derived uncapped, then capped only where it matters. The cap exists to
  // limit how much advice is OFFERED, not to evict advice a human already
  // accepted: applying it first meant a fourth costlier rule appearing silently
  // uninstalled an accepted mitigation whose own rule was still far above
  // threshold, which nothing in the module documented.
  function derivedFor(state, request = {}) {
    const current = statusFrom(state);
    const codexManaged = { policy: 'absent', degraded: false, entries: [] };
    try {
      const bundle = JSON.parse(fs.readFileSync(path.join(codexHome, 'cloud-config-bundle-cache.json'), 'utf8'));
      if (!Array.isArray(bundle?.signed_payload?.bundle?.requirements_toml?.enterprise_managed)) throw new Error('Unsupported Codex managed bundle');
      const health = enterprisePrefixRuleHealth(bundle);
      codexManaged.policy = health.degraded ? 'unreadable' : 'present';
      codexManaged.degraded = health.degraded;
      if (!health.degraded) for (const item of Object.values(state.candidates)) {
        const observedRuns = item.sourceCounts?.codex?.success || 0;
        if (item.evidencePending || !observedRuns) continue;
        const assessment = enterprisePolicyAssessment(bundle, item.prefix);
        if (assessment.match?.decision !== 'prompt' || assessment.degraded) continue;
        codexManaged.entries.push({ agent: 'codex', key: item.key, prefix: item.prefix.slice(),
          pattern: assessment.match.pattern, decision: 'prompt', observedRuns, evidence: 'codex-runs-current-managed-rule' });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') Object.assign(codexManaged, { policy: 'unreadable', degraded: true });
    }
    const all = [...deriveMitigations(current.managed.costliestRules, {
      threshold: request.threshold, limit: Number.MAX_SAFE_INTEGER,
    }), ...deriveCodexMitigations(codexManaged.entries, { threshold: request.threshold, limit: Number.MAX_SAFE_INTEGER })];
    const limit = Number.isFinite(request.limit) ? Math.max(0, request.limit) : DEFAULT_LIMIT;
    const accepted = state.derivedGuidance.accepted;
    const declined = state.derivedGuidance.declined;
    const decided = new Set([...accepted, ...declined]);
    const pending = all.filter((item) => !decided.has(item.id)).slice(0, limit);
    const pendingIds = new Set(pending.map((item) => item.id));
    return {
      managed: current.managed, codexManaged, all, pending, limit,
      threshold: Number.isFinite(request.threshold) ? request.threshold : DEFAULT_THRESHOLD,
      // What a reader should see: everything ruled on, plus what is on offer.
      visible: all.filter((item) => decided.has(item.id) || pendingIds.has(item.id)),
    };
  }
  function derivedReview(request = {}) {
    const state = load();
    const derived = derivedFor(state, request);
    return {
      threshold: derived.threshold, limit: derived.limit,
      policy: [derived.managed.policy, derived.codexManaged.policy].includes('present') ? 'present' : derived.managed.policy,
      degraded: Boolean(derived.managed.degraded || derived.codexManaged.degraded),
      policies: { claude: derived.managed.policy, codex: derived.codexManaged.policy },
      mitigations: derived.visible,
      pending: derived.pending,
      accepted: state.derivedGuidance.accepted.slice(),
      declined: state.derivedGuidance.declined.slice(),
      targets: derivedStatus({ home, codexHome, agents: ['claude', 'codex'] }),
    };
  }

  // Record one decision and bring the instruction files in line with it. The
  // write is a full reconcile rather than an append, so declining something
  // previously accepted removes it, and a mitigation whose evidence has since
  // fallen below the threshold is removed even if it is still accepted.
  function decideDerived(id, decision, request = {}) {
    return locked(() => {
      // Validated before any truncation. `clean` would cut an over-long id down
      // to a legal length and accept it, recording a decision for an id that
      // cannot exist instead of telling the caller they got it wrong.
      const key = typeof id === 'string' ? id.trim() : '';
      if (!DERIVED_ID.test(key)) throw new Error(`Invalid derived mitigation id: ${id}`);
      if (!['accept', 'decline', 'reset'].includes(decision)) {
        throw new Error(`Invalid decision: ${decision}`);
      }
      const state = load();
      const accepted = new Set(state.derivedGuidance.accepted);
      const declined = new Set(state.derivedGuidance.declined);
      accepted.delete(key);
      declined.delete(key);
      if (decision === 'accept') accepted.add(key);
      if (decision === 'decline') declined.add(key);
      state.derivedGuidance = derivedGuidance({
        accepted: [...accepted], declined: [...declined],
      });
      save(state);
      const derived = derivedFor(state, request);
      const result = {
        id: key, decision,
        accepted: state.derivedGuidance.accepted.slice(),
        declined: state.derivedGuidance.declined.slice(),
      };
      // Without a usable policy there is no derivation, and reconciling against
      // an empty one does not "install nothing", it DELETES every accepted
      // block from the user's own instruction file. The decision is still
      // recorded; only the write is withheld, so a transient policy read
      // failure costs nothing and is repaired by the next decide. Absence is
      // withheld too: `readPolicy` documents that a machine with no managed
      // policy proves nothing, and this module may withhold but never destroy.
      const selectedPolicy = key.startsWith('codex-') ? derived.codexManaged : derived.managed;
      if (selectedPolicy.policy !== 'present') {
        return {
          ...result, targets: [],
          blocked: selectedPolicy.degraded ? 'managed-policy-unreadable' : 'managed-policy-absent',
        };
      }
      return {
        ...result,
        targets: setDerivedGuidance(derived.all, state.derivedGuidance.accepted,
          { home, codexHome, backupDir, agents: [
            ...(derived.managed.policy === 'present' ? ['claude'] : []),
            ...(derived.codexManaged.policy === 'present' ? ['codex'] : []),
          ] }),
      };
    });
  }
  function status() {
    return statusFrom(load());
  }
  function statusFrom(state) {
    const all = Object.values(state.candidates);
    const removals = codexRuleStore.read();
    const visibleApplied = { ...state.applied, codex: state.applied.codex.filter((key) =>
      !codexRuleStore.suppressed(state.candidates[key]?.prefix || state.preservedEvidenceGrants[key]?.prefix, removals)) };
    const appliedKeys = [...new Set([...visibleApplied.claude, ...visibleApplied.codex])].sort();
    return {
      version: VERSION, mode: state.mode, threshold: state.threshold,
      codexEvidence: codexEvidenceStatus(state),
      lastScanAt: state.lastScanAt, lastScan: state.lastScanAt,
      lastScanStats: state.lastScanStats,
      lastApplyAt: state.lastApplication?.at || null,
      lastApplicationAt: state.lastApplication?.at || null,
      lastApplication: state.lastApplication ? { at: state.lastApplication.at } : null,
      canUndo: Boolean(state.lastApplication), candidateCount: all.length,
      // Families the candidate cap has evicted. Reported rather than merely
      // stored, so "this family was observed and then dropped" is answerable.
      prunedCandidateCount: Object.keys(state.prunedCandidates).length,
      counts: {
        total: all.length, safe: all.filter((item) => item.autoSafe).length,
        review: all.filter((item) => item.disposition === 'review').length,
        observe: all.filter((item) => item.disposition === 'observe').length,
      },
      applied: applied(visibleApplied), appliedKeys,
      managed: managedSummary(all, state.managedHits),
      paths: {
        state: statePath, claudeSettings: claudeSettingsPath,
        claudeClaims: claudeClaimsPath, codexRules: codexRulesPath, codexClaims: codexClaimsPath,
      },
    };
  }
  // The dashboard needs both halves on every render; one load answers both.
  function overview(query = {}) {
    const state = load();
    return { status: statusFrom(state), candidates: candidatesFrom(state, query) };
  }
  function setMode(mode, threshold) {
    if (!MODES.has(mode)) throw new Error(`Invalid Auto Learn mode: ${mode}`);
    return locked(() => {
      const state = load();
      const next = threshold === undefined ? state.threshold : positive(threshold, 0);
      if (!next) throw new Error('Auto Learn threshold must be a positive integer');
      const changed = state.mode !== mode || state.threshold !== next;
      state.mode = mode;
      state.threshold = next;
      for (const item of Object.values(state.candidates)) refresh(item, next);
      if (changed || !fs.existsSync(statePath)) save(state);
      return { mode, threshold: next, changed };
    });
  }
  function validateCodex(generated, merged, prefixes) {
    const internal = validateCodexRulesText(generated);
    if (!internal.valid) throw new Error(
      `Generated Codex rules failed internal validation: ${internal.errors.join('; ')}`,
    );
    const commands = prefixes.length ? prefixes : [null];
    for (const command of commands) {
      const result = codexValidator(merged, {
        path: codexRulesPath, codexExecutable, internal, home, codexHome,
        command: command ? command.slice() : null,
      });
      if (result?.then) throw new Error('Codex validator must be synchronous');
      if (result === false || result?.valid === false) throw new Error(
        `codex execpolicy check rejected generated rules${result?.error ? `: ${clean(result.error, 500)}` : ''}`,
      );
      if (command && result !== true && (!object(result) || result.decision !== 'allow')) throw new Error(
        `codex execpolicy check did not allow generated prefix: ${command.join(' ')}`,
      );
    }
  }
  const claudeEligible = (item, reviewed) =>
    !item?.evidencePending && renderClaudePermissions([item], { includeReviewed: reviewed }).length > 0;
  // Rendering a prefix_rule is not the same as being allowed to write one. The
  // merge step refuses text this validator rejects (a bare `curl`, `python` or
  // `git` prefix, a broad PowerShell form), and an application is atomic, so
  // offering such a candidate as eligible meant one unwritable row failed the
  // whole batch and applied nothing. Eligibility asks the writer's question.
  const codexEligible = (item, reviewed) => {
    if (item?.evidencePending) return false;
    const text = renderCodexRules([item], { includeReviewed: reviewed });
    if (!/\bprefix_rule\s*\(/.test(text)) return false;
    return validateCodexRulesText(text).valid === true;
  };
  function backup(kind, target, before, time) {
    const backupPath = path.join(backupDir,
      `${time.replace(/[:.]/g, '-')}-${kind}-${crypto.randomBytes(4).toString('hex')}.bak`);
    atomicWrite(backupPath, before.content);
    return {
      kind, path: target, backupPath, beforeHash: before.hash, afterHash: null,
      existed: before.exists,
    };
  }
  // Keeps the newest `backupLimit` `.bak` files, plus every backup the state
  // still names, whatever its age.
  //
  // The second half is what keeps `undo()` correct. Undo restores from
  // `lastApplication.targets[].backupPath` and refuses outright when one is
  // missing or altered, so a pruner going by age alone would eventually delete
  // the files that make the last apply reversible -- and with a limit of 0 it
  // would do it on the very first apply. Protecting by NAME rather than by
  // position is deliberate: the recorded paths are absolute and always inside
  // this directory, and comparing basenames cannot be defeated by a separator
  // or a case difference on Windows.
  //
  // Names sort chronologically on their own, because `backup()` builds them
  // from an ISO timestamp with `:` and `.` rewritten to `-`, which is fixed
  // width. No stat per file, and no dependence on an mtime that a copy, a
  // restore or a backup tool can rewrite.
  //
  // Failures are counted rather than thrown. By the time this runs the policy
  // has already been written and the state saved; turning a locked or
  // read-only `.bak` into a failed apply would be a strictly worse outcome
  // than leaving the file. The count is returned so a degraded run says so
  // instead of reporting a clean prune.
  function pruneBackups(keepPaths) {
    let names;
    try { names = fs.readdirSync(backupDir); }
    catch { return { removed: 0, kept: 0, failed: 0 }; }
    const keep = new Set((Array.isArray(keepPaths) ? keepPaths : [])
      .map((item) => path.basename(String(item || ''))).filter(Boolean));
    const mine = names.filter((name) => BACKUP_NAME.test(name)).sort();
    const excess = Math.max(0, mine.length - backupLimit);
    let removed = 0;
    let failed = 0;
    for (const name of mine.slice(0, excess)) {
      if (keep.has(name)) continue;
      try { fs.unlinkSync(path.join(backupDir, name)); removed += 1; }
      catch (error) { if (error.code !== 'ENOENT') failed += 1; }
    }
    return { removed, kept: mine.length - removed, failed };
  }
  function rollback(written) {
    const conflicts = [];
    for (const change of written.slice().reverse()) try {
      const current = snapshot(change.path);
      if (!current.exists || current.hash !== change.afterHash) {
        conflicts.push(change.path);
        continue;
      }
      if (change.before.exists) atomicWrite(change.path, change.before.content);
      else fs.unlinkSync(change.path);
    } catch { conflicts.push(change.path); }
    return conflicts;
  }

  // The user's own deny and ask entries (ask since K2), read from the same file the grant is
  // written to. An unreadable or malformed settings.json yields none rather than throwing: the
  // apply below parses it again and reports the parse failure properly, and withholding every
  // grant because a reader could not run would be a worse answer than the one this protects against.
  function readUserRules() {
    const none = { deny: [], ask: [] };
    if (!claudeSettingsPath) return none;
    const now = snapshot(claudeSettingsPath);
    if (!now.exists) return none;
    let settings;
    try { settings = JSON.parse(now.content.toString('utf8').replace(/^\uFEFF/, '')); }
    catch { return none; }
    if (!object(settings)) return none;
    const tier = (rules) => Array.isArray(rules) ? rules.filter((rule) => typeof rule === 'string' && rule.trim()) : [];
    return { deny: tier(settings.permissions?.deny), ask: tier(settings.permissions?.ask) };
  }

  function applyUnlocked(state, request = {}) {
    if (state.mode === 'observe') return {
      changed: false, appliedCount: 0, applied: { claude: [], codex: [] },
      reason: 'Auto Learn observe mode records evidence only.',
    };
    const includeReviewed = request.includeReviewed === true;
    const keys = Array.isArray(request.keys)
      ? [...new Set(request.keys.map((key) => clean(key, 512)).filter(Boolean))] : null;
    if (includeReviewed && !keys?.length) {
      throw new Error('includeReviewed requires an explicit non-empty candidate key selection');
    }
    if (keys) {
      const missing = keys.filter((key) => !state.candidates[key]);
      if (missing.length) throw new Error(`Unknown Auto Learn candidate key(s): ${missing.join(', ')}`);
      if (keys.some((key) => state.candidates[key].evidencePending)) {
        throw new Error('Codex history evidence is being rebuilt; retry after a complete scan');
      }
      if (includeReviewed && keys.some((key) => !state.candidates[key].meetsThreshold)) {
        throw new Error('Reviewed candidates must meet the configured success threshold');
      }
      if (includeReviewed && !object(request.expectedFingerprints)) {
        throw new Error('Reviewed application requires candidate fingerprints');
      }
      if (object(request.expectedFingerprints)) for (const key of keys) {
        const expected = clean(request.expectedFingerprints[key], 64);
        if (!expected || expected !== candidateFingerprint(state.candidates[key])) {
          throw new Error(`Auto Learn candidate changed after review: ${key}`);
        }
      }
    }
    const selected = (keys || Object.keys(state.candidates)).map((key) => state.candidates[key])
      .filter(Boolean).filter((item) => includeReviewed || item.autoSafe);
    const targets = Array.isArray(request.targets) ? new Set(request.targets) : null;
    const useClaude = Boolean(claudeSettingsPath) && request.claude !== false &&
      (!targets || targets.has('claude'));
    const useCodex = Boolean(codexRulesPath) && request.codex !== false &&
      (!targets || targets.has('codex'));
    const removals = useCodex ? codexRuleStore.assertReady() : null;
    if (useCodex) codexRuleStore.backup();
    const suppressedCodex = (item) => useCodex && codexRuleStore.suppressed(item?.prefix, removals);
    const beforeGrants = grantSnapshot(state);
    const oldClaude = state.applied.claude.slice();
    const oldReviewedClaude = new Set(state.reviewed.claude);
    // Preservation applies only to existing membership, never eligibility for
    // another target. Later failed runs return automatic grants to the normal
    // retention rules; the parser rebuild itself does not revoke permissions.
    const preserved = (key) => state.preservedEvidenceGrants[key] && state.candidates[key] &&
      state.candidates[key].counts.failed <= state.preservedEvidenceGrants[key].failureCountAtRebuild;
    // The `?.` on the left proves the candidate can be absent, and the right
    // side then passed the same value in unguarded, so `--learn apply` died
    // with a raw TypeError out of policy-exporters rather than doing anything.
    // Reachable because `sanitizeState` drops a candidate whose `key` or
    // `prefix` fails validation while `applied()` keeps every key verbatim and
    // never cross-references the candidates, so one bad persisted entry whose
    // key sits in both `applied.claude` and `reviewed.claude` is enough. This
    // ran on EVERY non-observe apply, `includeReviewed` or not.
    //
    // A key with no candidate is treated as not-retainable, which is what the
    // Codex sibling below already does by way of `normalizePrefix`'s guard.
    // Pruning the orphaned keys instead would discard claims-registry
    // provenance, so that stays recorded. See docs/engineering-record.md.
    let nextClaude = useClaude
      ? oldClaude.filter((key) => preserved(key) || (state.candidates[key] && (state.candidates[key].autoSafe ||
        (oldReviewedClaude.has(key) && claudeEligible(state.candidates[key], true)))))
      : oldClaude.slice();
    let nextReviewedClaude = useClaude
      ? state.reviewed.claude.filter((key) => nextClaude.includes(key))
      : state.reviewed.claude.slice();
    const record = codexTargetId
      ? (state.codexTargets[codexTargetId] || { applied: [], reviewed: [] })
      : { applied: [], reviewed: [] };
    const oldCodex = record.applied.slice();
    const oldReviewedCodex = new Set(record.reviewed);
    let nextCodex = useCodex
      ? oldCodex.filter((key) => !suppressedCodex(preserved(key) ? state.preservedEvidenceGrants[key] : state.candidates[key]) &&
        (preserved(key) || state.candidates[key]?.autoSafe ||
        (oldReviewedCodex.has(key) && codexEligible(state.candidates[key], true))))
      : oldCodex.slice();
    let nextReviewedCodex = useCodex
      ? record.reviewed.filter((key) => nextCodex.includes(key))
      : record.reviewed.slice();
    const newly = { claude: [], codex: [] };
    // A managed ask or deny outranks anything written here, so a grant for an
    // inert family lands and the prompt survives. `clone` has withheld such a
    // family from the review list for releases, and the docs said it was
    // withheld, but the WRITE path never consulted policy at all: neither
    // auto-safe `scan` nor `--learn apply` goes through `clone`. So the listing
    // said `eligibleTargets: []` and settings.json got the entry anyway.
    //
    // Three deliberate limits:
    //
    //   - `inert` ONLY. `unknown` is what every permission returns on a machine
    //     with no managed policy, so blocking on it would refuse every write
    //     anywhere unmanaged. `partial` means part of the grant does work.
    //   - NEW grants only. The retention filter above is left alone on purpose:
    //     revoking a live grant because a client-refreshed policy copy calls it
    //     inert is the same error as deleting a dead allow entry, which this
    //     project refuses to do on exactly those grounds.
    //   - Reported, never silent. Applying nothing to a family a human accepted
    //     in Review, with no reason given, is how a report starts lying.
    const withheld = [];
    // Read once for the whole application, not twice per item: `managedPolicy()`
    // stats the policy file on every call to validate its cache stamp, and the
    // verdict must not change halfway through one application regardless.
    const policy = useClaude ? managedPolicy() : null;
    // The user's OWN deny list, which this path never consulted. Deny beats
    // allow, so writing an entry a user deny already blocks produces a dead
    // entry and a report that says it was applied. `planPromotions` in
    // `local-settings.js` has checked `userDeny` and withheld all along; this is
    // the same check on the other writer, and the same class of bug the `inert`
    // gate above was added to fix. Read once per application, for the reason
    // given above. The user's ask list with it since K2, because ask beats allow too.
    const userRules = useClaude ? readUserRules() : { deny: [], ask: [] };
    // One verdict for the family's rule here and for each of its spellings at the write below,
    // and the listing's (refusalFor), so none of them can judge by a different rule.
    const refusal = refusalFor(policy, userRules);
    if (useClaude) for (const item of selected) {
      if (!claudeEligible(item, includeReviewed)) continue;
      const refused = refusal(item.claudePermission);
      if (refused) {
        withheld.push({ key: item.key, permission: item.claudePermission, ...refused });
        continue;
      }
      if (!nextClaude.includes(item.key)) newly.claude.push(item.key);
      nextClaude.push(item.key);
      if (includeReviewed) nextReviewedClaude.push(item.key);
    }
    if (useCodex) for (const item of selected) {
      if (suppressedCodex(item)) {
        withheld.push({ key: item.key, source: 'codex-removal', decision: 'removed',
          rule: JSON.stringify(item.prefix), permission: item.claudePermission });
        continue;
      }
      if (!codexEligible(item, includeReviewed)) continue;
      if (!nextCodex.includes(item.key)) newly.codex.push(item.key);
      nextCodex.push(item.key);
      if (includeReviewed) nextReviewedCodex.push(item.key);
    }
    nextClaude = [...new Set(nextClaude)].sort();
    nextReviewedClaude = [...new Set(nextReviewedClaude)].filter((key) => nextClaude.includes(key)).sort();
    nextCodex = [...new Set(nextCodex)].sort();
    nextReviewedCodex = [...new Set(nextReviewedCodex)].filter((key) => nextCodex.includes(key)).sort();

    const changes = [];
    let nextManagedClaude = managedClaude(state.managedClaude);
    if (useClaude) {
      const before = snapshot(claudeSettingsPath);
      let settings = {};
      if (before.exists && before.content.length) try {
        settings = JSON.parse(before.content.toString('utf8').replace(/^\uFEFF/, ''));
      } catch (error) { throw new Error(`Cannot parse Claude settings: ${error.message}`); }
      if (!object(settings)) throw new Error('Claude settings must be a JSON object');
      let current = Array.isArray(settings.permissions?.allow) ? settings.permissions.allow.slice() : [];
      const items = nextClaude.map((key) => oldClaude.includes(key) && preserved(key)
        ? state.preservedEvidenceGrants[key] : state.candidates[key]).filter(Boolean);
      // A list per key, not one permission. A family that observed both `git`
      // and `git.exe` renders two entries, and taking only the first would
      // write one of them and claim neither the other nor the runs behind it.
      //
      // And EVERY one of them is judged (2026-10-14, G2). The gate above reads
      // `item.claudePermission`, the family's rule, while this writes each spelling
      // the exporter renders, so a deny or managed ask covering only
      // `Bash(git.exe status *)` left that entry written dead and the family reported
      // as applied: the class F1 closed for a null rule, older than F1. A spelling
      // refusal() rejects is not added and is reported in withheldByPolicy, so the
      // report is per spelling: an entry whose key is also in `applied` withheld
      // that spelling alone.
      //
      // The family's other spellings still apply. That is the exporter's own shape:
      // renderClaudePermissions emits an alternate only after the family's rule
      // passes its safety gate, and an alternate that fails it is dropped alone. A
      // refused RULE withholds the family (the gate above, for a new grant), so an
      // alternate never applies without its rule; a refused ALTERNATE withholds
      // itself, because a deny that names only `git.exe status` covers nothing the
      // `git status` entry grants, and that entry stops prompts the deny never meant
      // to keep. The same shape holds for a retained family here: with its rule
      // refused, none of its spellings is added, and one an alternate's own verdict
      // does not refuse is reported with the rule's verdict and `withRule` naming it.
      //
      // Only what the write would ADD is withheld. A spelling already in the file
      // stays and stays claimed, refused or not, by the same "new grants only"
      // limit as the gate above: the retention filter never revokes a grant on a
      // policy copy's say-so, and dropping it from the desired set would do exactly
      // that, through updateClaudeClaims, for an entry this claimant manages.
      const fileAllow = new Set(current);
      const reported = new Set(withheld.map((entry) => `${entry.key}\u0000${entry.permission}`));
      const report = (key, permission, verdict) => {
        if (reported.has(`${key}\u0000${permission}`)) return;
        reported.add(`${key}\u0000${permission}`);
        withheld.push({ key, permission, ...verdict });
      };
      const permissionsByKey = new Map();
      for (const item of items) {
        const rendered = renderClaudePermissions([item], { includeReviewed: true });
        const ruleRefused = rendered.length ? refusal(item.claudePermission) : null;
        const kept = rendered.filter((permission) => {
          if (fileAllow.has(permission)) return true;
          const own = refusal(permission);
          if (!own && !ruleRefused) return true;
          report(item.key, permission, own || { ...ruleRefused, withRule: item.claudePermission });
          return false;
        });
        if (kept.length) permissionsByKey.set(item.key, kept);
      }

      const claimsBefore = snapshot(claudeClaimsPath);
      const claims = parseClaudeClaims(claimsBefore, claudeClaimsPath);
      const desiredPermissions = [...new Set([].concat(...permissionsByKey.values()))];
      const legacyManaged = new Set(Object.values(nextManagedClaude));
      // Which desired entries a broader rule ALREADY IN THE FILE covers. These
      // are the ones the wildcarding pass prunes right after an apply, so
      // writing them again is churn and claiming them is a claim on something
      // the file does not hold. Recorded on the claim instead; see
      // `updateClaudeClaims`.
      const coveredBy = new Map();
      for (const permission of desiredPermissions) {
        if (current.includes(permission)) continue;
        const parent = current.find((entry) =>
          typeof entry === 'string' && isCoveredBy(permission, entry));
        if (parent) coveredBy.set(permission, parent);
      }
      current = updateClaudeClaims(
        claims, claudeClaimantId, desiredPermissions, current, legacyManaged, coveredBy,
      );
      // An addition no family still wants is a withheld spelling, so it is dropped.
      // What `current` holds is never touched here: a withheld spelling is never in
      // it (only what the file lacks is withheld, and the claims update only removes).
      const held = new Set(current);
      const wanted = new Set(desiredPermissions);
      const allow = mergeClaudeAllow(current, items, { includeReviewed: true })
        .filter((entry) => !coveredBy.has(entry) && (held.has(entry) || wanted.has(entry)));
      // Keyed by PERMISSION rather than by candidate key, because a key can now
      // carry more than one. Nothing reads these keys -- both consumers take
      // `Object.values` -- so the map stays a set of permissions by another
      // name, and an older state keyed by candidate key still reads correctly.
      nextManagedClaude = {};
      for (const permission of desiredPermissions) {
        if (claims.permissions[permission]?.managed) nextManagedClaude[permission] = permission;
      }

      const updated = {
        ...settings,
        permissions: { ...(object(settings.permissions) ? settings.permissions : {}), allow },
      };
      const content = Buffer.from(JSON.stringify(updated, null, 2) + '\n');
      if (!before.exists || !content.equals(before.content)) {
        changes.push({ kind: 'claude', path: claudeSettingsPath, before, content });
      }
      const claimsContent = Buffer.from(renderClaudeClaims(claims));
      if ((claimsBefore.exists || Object.keys(claims.permissions).length) &&
          (!claimsBefore.exists || !claimsContent.equals(claimsBefore.content))) {
        changes.push({
          kind: 'claude-claims', path: claudeClaimsPath, before: claimsBefore,
          content: claimsContent,
        });
      }
    }
    if (useCodex && (nextCodex.length || fs.existsSync(codexRulesPath) || fs.existsSync(codexClaimsPath))) {
      const before = snapshot(codexRulesPath);
      const claimsBefore = snapshot(codexClaimsPath);
      const items = nextCodex.map((key) => oldCodex.includes(key) && preserved(key)
        ? state.preservedEvidenceGrants[key] : state.candidates[key]).filter(Boolean);
      const nextClaims = updateCodexClaims(
        readCodexClaims(claimsBefore, normalizedPath(codexRulesPath)), normalizedPath(codexRulesPath),
        claudeClaimantId, renderCodexRules(items, { includeReviewed: true }),
        before.exists ? before.content.toString('utf8') : '',
      );
      const generated = nextClaims.generated;
      const merged = mergeGeneratedCodexRules(before.exists ? before.content.toString('utf8') : '', generated);
      const content = Buffer.from(merged);
      const claimsContent = Buffer.from(renderCodexClaims(nextClaims.claims));
      const policyChanged = !before.exists || !content.equals(before.content);
      const claimsChanged = !claimsBefore.exists || !claimsContent.equals(claimsBefore.content);
      // Another workspace can claim identical bytes after a neighboring rule
      // starts blocking them. Ownership still needs the effective policy check.
      if (policyChanged || claimsChanged) {
        validateCodex(generated, merged, items.map((item) => item.prefix));
      }
      if (policyChanged) {
        changes.push({ kind: 'codex', path: codexRulesPath, before, content });
      }
      if (claimsChanged) {
        changes.push({ kind: 'codex-claims', path: codexClaimsPath, before: claimsBefore, content: claimsContent });
      }
    }
    for (const change of changes) if (!unchanged(change.path, change.before)) {
      throw new Error(`Policy changed while Auto Learn was preparing it: ${change.path}`);
    }
    const time = now();
    const backups = changes.map((change) => backup(change.kind, change.path, change.before, time));
    const written = [];
    try {
      for (let index = 0; index < changes.length; index += 1) {
        const change = changes[index];
        if (!unchanged(change.path, change.before)) {
          throw new Error(`Policy changed before Auto Learn could write it: ${change.path}`);
        }
        atomicWrite(change.path, change.content);
        change.afterHash = hash(change.content);
        backups[index].afterHash = change.afterHash;
        written.push(change);
        if (afterPolicyWrite) afterPolicyWrite({
          kind: change.kind, path: change.path, index, afterHash: change.afterHash,
        });
      }
      state.applied.claude = nextClaude;
      state.reviewed.claude = nextReviewedClaude;
      state.managedClaude = nextManagedClaude;
      if (codexTargetId) state.codexTargets[codexTargetId] = {
        applied: nextCodex, reviewed: nextReviewedCodex,
      };
      state.applied.codex = nextCodex;
      state.reviewed.codex = nextReviewedCodex;
      if (changes.length) state.lastApplication = {
        at: time, targets: backups, grantsBefore: beforeGrants,
        grantsAfter: grantSnapshot(state),
      };
      if (useCodex) codexRuleStore.backup();
      save(state);
    } catch (error) {
      const conflicts = rollback(written);
      if (conflicts.length) error.rollbackConflicts = conflicts;
      throw error;
    }
    // After the save, so the protected set is the application this apply just
    // recorded. Pruning earlier would protect the PREVIOUS application's
    // backups, and a rollback would then leave that application un-undoable
    // having deleted its files for a write that never landed.
    const backupsPruned = pruneBackups((state.lastApplication?.targets || [])
      .map((target) => target.backupPath));
    const appliedKeys = [...new Set([...newly.claude, ...newly.codex])].sort();
    const changedTargets = [...new Set(changes.map((item) =>
      item.kind === 'claude-claims' ? 'claude' : item.kind === 'codex-claims' ? 'codex' : item.kind))];
    return {
      changed: changes.length > 0, changedTargets,
      applied: newly, appliedKeys, appliedCount: appliedKeys.length,
      // Reported on every apply, not only when something was removed: a prune
      // that could not delete a file is the case worth seeing, and a field that
      // only appears on the interesting run is a field nobody notices.
      //
      // WHO READS THESE, asked on 2026-09-25 because a result field nothing reads
      // is a field that can be wrong for ever. `backupsUnremovable` is the degraded
      // signal and had no reader at all; it is now surfaced by the extension
      // (vscode-extension/autoLearnUi.js applicationSummary, and the toast built
      // from it), so a locked `.bak` says so instead of passing as a clean prune.
      // `backupsPruned` and `backupsKept` stay as they are: `wildcard-perms --learn
      // apply` prints this object verbatim, they are the backup cap's only observable —
      // test/auto-learn-backup-retention.test.js:104-114#applied.backupsPruned asserts
      // the cap through them and nothing else can see it — and they cost nothing,
      // because `pruneBackups` counts both to do its own job.
      backupsPruned: backupsPruned.removed, backupsKept: backupsPruned.kept,
      backupsUnremovable: backupsPruned.failed,
      skippedCount: Math.max(0, (keys || Object.keys(state.candidates)).length - selected.length),
      // Each entry names the managed rule that beat it, because a verdict alone
      // sends the reader hunting through a few hundred managed entries.
      withheldByPolicy: withheld.sort((a, b) => a.key.localeCompare(b.key)),
      at: changes.length ? time : null,
    };
  }
  function applyPolicy(value, additional) {
    const request = applyArguments(value, additional);
    return locked(() => applyUnlocked(load(), request));
  }
  function applyClaude(value, additional) {
    const request = applyArguments(value, additional);
    request.targets = ['claude'];
    return locked(() => applyUnlocked(load(), request));
  }
  function applyCodex(value, additional) {
    const request = applyArguments(value, additional);
    request.targets = ['codex'];
    return locked(() => applyUnlocked(load(), request));
  }

  // Derives the whole hit table from the whole corpus in one pass.
  //
  // A normal scan only sees what its cursors have not already consumed, so on
  // any machine that has been running a while the table would start empty and
  // the number actually worth acting on would take weeks to reappear. That is
  // the same "no evidence at install time" problem that makes a static block
  // the wrong answer, so the fix is an explicit one-time pass rather than
  // waiting. Cursors are passed empty to force a full read and the returned
  // ones are DISCARDED, so this neither advances nor rewinds a scan; candidates
  // and observation hashes are untouched for the same reason. Dedupe is per
  // pass, by observation id, which makes repeated runs idempotent.
  function rebuildManagedHits() {
    return locked(() => {
      const state = load();
      const matcher = probeMatcher();
      const policy = managedPolicy();
      // An unreadable policy is not a policy with no rules. Clearing the table
      // here said `degraded: true` and then mutated as if clean, which is the
      // rule this file enforces elsewhere inverted: the managed file is a
      // client-rewritten cache, so catching it mid-write once was enough to
      // destroy a full-corpus derivation. Absence IS positive evidence, because
      // `readPolicy` distinguishes ENOENT from a parse failure on purpose, so
      // that case still clears rather than keeping counts for rules that are
      // provably gone.
      if (policy.unreadable) {
        const kept = Object.keys(state.managedHits).length;
        return {
          policy: 'unreadable', degraded: true, blocked: 'managed-policy-unreadable',
          rules: kept, prompts: Object.values(state.managedHits)
            .reduce((total, item) => total + item.hits, 0),
          files: 0,
        };
      }
      if (!matcher) {
        state.managedHits = {};
        state.managedHitsAt = null;
        save(state);
        return {
          policy: policy.present ? 'present' : 'absent',
          degraded: false, rules: 0, prompts: 0, files: 0,
        };
      }
      const result = historyScanner({
        cursors: {}, claudeRoots, codexRoots, probeMatcher: matcher,
      });
      const seen = new Set();
      const hits = {};
      let watermark = '';
      for (const observation of result.observations || []) {
        if (workspaceRoot && !within(workspaceRoot, observation.cwd)) continue;
        const rule = clean(observation.managedRule, 200);
        if (!rule || seen.has(observation.id)) continue;
        seen.add(observation.id);
        const record = hits[rule] || { hits: 0, tools: [] };
        record.hits += 1;
        const tool = clean(observation.tool, 48);
        if (tool && !record.tools.includes(tool)) record.tools.push(tool);
        hits[rule] = record;
        // The newest call this pass accounted for. A scan must not count the
        // same call again: the scan's own dedupe is the observation hash, which
        // a rebuild deliberately does not touch, so on a state with no hashes
        // yet (a fresh install, which is exactly when this command is
        // recommended) a rebuild followed by a scan doubled the entire corpus,
        // and the doubled number is what gets written into a human's
        // instruction file as the justification for a standing rule.
        const stamp = clean(observation.timestamp, 64);
        if (stamp && stamp > watermark) watermark = stamp;
      }
      state.managedHits = managedHits(hits);
      state.managedHitsAt = watermark || now();
      save(state);
      return {
        policy: 'present', degraded: false,
        rules: Object.keys(state.managedHits).length,
        prompts: Object.values(state.managedHits).reduce((total, item) => total + item.hits, 0),
        files: Array.isArray(result.files) ? result.files.length : 0,
        countedThrough: state.managedHitsAt,
      };
    });
  }
  function scan(request = {}) {
    return locked(() => {
      codexRuleStore.backup();
      const state = load();
      const rebuildingCodex = state.codexEvidenceRebuildPending;
      if (request.mode !== undefined) {
        if (!MODES.has(request.mode)) throw new Error(`Invalid Auto Learn mode: ${request.mode}`);
        state.mode = request.mode;
      }
      if (request.threshold !== undefined) {
        const next = positive(request.threshold, 0);
        if (!next) throw new Error('Auto Learn threshold must be a positive integer');
        state.threshold = next;
      }
      const result = historyScanner({
        cursors: state.cursors, claudeRoots, codexRoots,
        overlapBytes: request.overlapBytes, platform: request.platform,
        probeMatcher: probeMatcher(),
      });
      if (!result || !Array.isArray(result.observations) || !object(result.cursors)) {
        throw new Error('History scanner returned an invalid result');
      }
      let newObservations = 0;
      let updatedObservations = 0;
      let acceptedObservations = 0;
      for (const observation of result.observations) {
        if (workspaceRoot && !within(workspaceRoot, observation.cwd)) continue;
        let accepted = false;
        for (const fresh of aggregateObservations([observation], { threshold: 1 })) {
          const id = observationHash(observation, fresh.key);
          const previous = state.observationHashes[id];
          // An env-led run (src/auto-learn.js candidateKey, 2026-10-13) that a state from
          // before the split already counted, under the plain key its family had then. The
          // hash is keyed by family, so without this a re-read of that call (the scan's
          // overlap, or a cursor reset) would count it a second time, in the new family.
          // One call is one count: it stays where it was counted, and a new family is not
          // created from it. Plain runs keep their key, so their hashes never change.
          if (!previous) {
            const unsplit = candidateKey({ ...fresh, environmentLead: [] });
            if (unsplit && unsplit !== fresh.key && state.observationHashes[observationHash(observation, unsplit)]) {
              accepted = true;
              continue;
            }
          }
          const next = observedOutcome(fresh);
          // An unanswered call is not execution evidence. It is neither persisted
          // nor allowed to create a candidate; a later correlated result can add it.
          if (next === 'unknown') continue;
          const item = mergeCandidate(state.candidates[fresh.key], fresh, state.threshold);
          if (!item) continue;
          state.candidates[fresh.key] = item;
          const source = fresh.sources[0] || clean(observation.source, 32) || 'unknown';
          if (rebuildingCodex && source === 'codex' && next === 'failed' && previous?.outcome !== 'failed' &&
              state.preservedEvidenceGrants[fresh.key]) {
            const observedAt = Date.parse(observation.timestamp);
            const rebuildAt = Date.parse(state.codexEvidenceRebuildStartedAt);
            // Replay failures can correct historical evidence without making a
            // new permission decision. A dated call after the rebuild began is
            // new evidence; Claude calls are never part of a Codex replay.
            if (!Number.isFinite(observedAt) || (Number.isFinite(rebuildAt) && observedAt <= rebuildAt)) {
              state.preservedEvidenceGrants[fresh.key].failureCountAtRebuild += 1;
              if (!Number.isFinite(observedAt)) state.codexEvidenceUntimedFailureRuns += 1;
            }
          }
          if (!previous) {
            changeOutcome(item, null, next, source);
            state.observationHashes[id] = { key: fresh.key, outcome: next, source };
            newObservations += 1;
            // Counted once, on first sight, keyed off the same hash that stops
            // a re-scan from double-counting the candidate itself. The
            // watermark is the second guard, for the one case the hash cannot
            // cover: a rebuild counts straight from the corpus without writing
            // hashes, so anything it already accounted for must not be counted
            // again here.
            if (observation.managedRule && !countedByRebuild(state, observation)) {
              const rule = clean(observation.managedRule, 200);
              if (rule) {
                const record = state.managedHits[rule] || { hits: 0, tools: [] };
                record.hits += 1;
                const tool = clean(observation.tool, 48);
                if (tool && !record.tools.includes(tool)) record.tools.push(tool);
                state.managedHits[rule] = record;
              }
            }
          } else if (previous.key === fresh.key && previous.outcome !== next &&
              changeOutcome(item, previous.outcome, next, source)) {
            state.observationHashes[id] = { key: fresh.key, outcome: next, source };
            updatedObservations += 1;
          }
          if (!item.sources.includes(source)) item.sources.push(source);
          item.sources.sort();
          refresh(item, state.threshold);
          accepted = true;
        }
        if (accepted) acceptedObservations += 1;
      }
      for (const item of Object.values(state.candidates)) refresh(item, state.threshold);
      // Candidates first, because evicting one orphans its grant keys and its
      // observation hashes, and both of the passes that reconcile those run
      // after it. A grant key is evidence of a human decision, so a family that
      // holds one is never evictable in the first place.
      const grantedKeys = new Set([
        ...state.applied.claude, ...state.applied.codex,
        ...state.reviewed.claude, ...state.reviewed.codex,
        ...Object.values(state.codexTargets).flatMap((record) =>
          [...record.applied, ...record.reviewed]),
      ]);
      const prunedCandidateCount = pruneCandidates(state, candidateLimit, grantedKeys);
      const prunedGrants = pruneGrantKeys(state);
      // `grantedKeys` again, and it is not decoration: the observation cap can
      // now evict a whole family to get under its ceiling, and a family carrying
      // a human decision must not be one of them. Passing it here is also what
      // stops this pass orphaning a grant key that `pruneGrantKeys` reconciled on
      // the line above.
      const observationPrune = pruneObservationHashes(state, observationHashLimit, grantedKeys);
      const prunedObservations = observationPrune.pruned;
      const retainedObservations = observationPrune.overCap;
      // A family the observation cap evicted is a pruned candidate like any
      // other -- same tombstone, same meaning -- so it is counted in the same
      // number. Reporting it separately would mean a reader had to add two
      // fields to learn how many families left this scan.
      const prunedCandidatesTotal = prunedCandidateCount + observationPrune.prunedFamilies;
      // A scan that enumerated NO FILES AT ALL does not get to speak for the
      // cursor map. `findJsonlFiles` cannot read a root it has no access to --
      // EACCES from antivirus, a disconnected profile share -- and it reports
      // that per directory rather than throwing, so the whole result comes back
      // empty. Replacing the map from that discarded every byte offset the
      // corpus had earned, and the next scan then re-read and re-counted every
      // transcript, while `lastScanStats` said {files:0, observations:0,
      // errors:0}: indistinguishable from "nothing to do".
      //
      // The guard is on the FILE LIST being empty, NOT on the cursor map being
      // empty. A scan that did enumerate files and still returned no cursor
      // dropped it on purpose -- a rewritten file whose read then failed must
      // lose its cursor, because it points at bytes that no longer exist -- and
      // reinstating that would resume from the wrong offset and silently skip
      // real calls. See the per-file catch in `scanHistoryFiles`.
      const scannedFiles = Array.isArray(result.files) ? result.files : [];
      // Root-walk failures are excluded, because a directory we could not
      // enumerate is not a file we looked at. They arrive through the same
      // `files[]` error channel — added so an unreadable root raises the error
      // count instead of looking like an empty corpus — and that made
      // `scannedFiles.length === 0` FALSE in exactly the scenario this guard
      // exists for. The two changes shipped in the same commit and the second
      // defeated the first: an EACCES or disconnected-share root still wiped
      // every cursor, so the next scan re-read and re-counted the whole corpus
      // and inflated the counts.success that gates auto-safe apply.
      const observedFiles = scannedFiles.filter((entry) => entry?.scope !== 'root');
      const blindScan = observedFiles.length === 0 && Object.keys(state.cursors).length > 0;
      if (!blindScan) {
        state.cursors = rebuildingCodex
          ? Object.fromEntries(Object.entries(state.cursors).filter(([, entry]) => entry.source !== 'codex')) : {};
        for (const [file, value] of Object.entries(result.cursors)) {
          const safe = cursor(value);
          const id = /^path-sha256:[a-f0-9]{24}$/.test(file)
            ? file : `path-sha256:${hash(Buffer.from(normalizedPath(file), 'utf8')).slice(0, 24)}`;
          if (safe) state.cursors[id] = safe;
        }
      }
      let rebuildHeldOpen = null; // rebuildHeldOpenReason, below createAutoLearnManager
      let rebuildWaitingFor = []; // missingFolders, the same folders as data (scanStats)
      if (rebuildingCodex) {
        const codexFiles = scannedFiles.filter((entry) => entry.source === 'codex');
        // Not `skipped`: a compressed transcript this runtime cannot read, or one
        // past the ceiling, gets the same answer on every scan, so holding the
        // rebuild open for it would block auto-safe apply for good. Its cursor is
        // carried forward, and a runtime that can read it does.
        const incomplete = codexFiles.filter((entry) =>
          ['error', 'partial', 'unreadable'].includes(entry.mode) || Number(entry.unmatchedResults) > 0);
        const pendingFiles = new Set(state.codexEvidencePendingFiles);
        // A missing directory is not proof that the old history was rebuilt.
        // Failed or skipped bytes must be retried, not blessed on an unchanged
        // next tick after their cursor already advanced past them.
        const enumerated = new Set();
        for (const entry of codexFiles) if (entry.path && entry.scope !== 'root') {
          const id = `path-sha256:${hash(Buffer.from(normalizedPath(entry.path), 'utf8')).slice(0, 24)}`;
          enumerated.add(id);
          if (incomplete.includes(entry)) {
            pendingFiles.add(id);
            if (entry.mode !== 'partial') delete state.cursors[id];
          } else pendingFiles.delete(id);
        }
        // A pending id that a CLEAN walk no longer enumerates is dropped. These
        // ids are path hashes, and archiving MOVES a rollout to a new path, so a
        // transcript archived mid-rebuild left its old id in this set forever:
        // nothing could ever read that path again, `pendingFiles.size > 0` held
        // the rebuild open for good, and auto-safe apply stayed blocked with no
        // remedy. The moved file is enumerated under its new id and read from
        // byte 0, so its evidence IS rebuilt. A deleted one is equivalent to a
        // transcript deleted before the rebuild began: what remains is all
        // freshly rebuilt, which is the property the pending flag protects.
        //
        // ONLY on a clean walk. A Codex root or subtree that could not be listed
        // (`scope: 'root'`) may still hold the file, and "not enumerated" from a
        // walk that could not look is not "gone".
        //
        // NOR CAN A ROOT THAT IS NOT THERE (2026-10-14). The walk skips a missing
        // root silently, so a vanished root read as clean, and its ids were
        // dropped: the v1.6.2 audit had success in root A, `git status` exit 1
        // in root B, B absent for two scans, and auto-safe wrote
        // `PowerShell(git status *)` on scan 2 and revoked it on scan 3 when B
        // came back. So a missing configured Codex root (`missingRoots`, see
        // findJsonlFiles) blocks the drop too, and the pending ids wait for it.
        //
        // WHY NOT "A ROOT THAT EXISTED AND VANISHED" instead. Nothing can tell
        // which root a pending id came from -- it is a path hash -- and the
        // migration runs on the load just before the first rebuilding scan, so
        // existence recorded then is the same observation that scan makes: the
        // audit's root B was already gone. Persisting it would not have caught
        // the reproduced case.
        //
        // THE ONE BENIGN ABSENCE is this Codex home's `archived_sessions/` with
        // nothing at all at its path. Codex creates it on the first archive (on
        // the development box it is dated 2026-09-30 14:58, six hours after
        // `sessions/`), so a box that never archived lacks it for good, and
        // blocking on it would bring back, on every such box, the rebuild held
        // open forever by a deleted transcript. Its absence cannot hide a pending
        // file: never created, nothing was archived into it; deleted, its files
        // went with it, and a deletion is what the drop exists for. A LINK at
        // that path whose target is missing (a junction to an unplugged drive)
        // is the exception: that folder comes back with its files. `sessions/`
        // is not exempt, because Codex writes every live rollout there and makes
        // it again on its next run, so blocking costs a scan or two at most. A
        // root the user configured and then deleted holds the rebuild until it
        // returns, leaves the configuration, or an empty folder takes its place
        // (below): gone and unplugged look alike, and guessing "gone" is how the
        // audit's grant-then-revoke happened.
        const benignAbsence = normalizedPath(path.join(codexHome, 'archived_sessions'));
        const missingCodexRoots = (Array.isArray(result.missingRoots) ? result.missingRoots : []).filter((entry) =>
          entry?.source === 'codex' && (entry.link === true || normalizedPath(entry.path) !== benignAbsence));
        if (!codexFiles.some((entry) => entry.scope === 'root') && !missingCodexRoots.length) {
          for (const id of [...pendingFiles]) if (!enumerated.has(id)) pendingFiles.delete(id);
        }
        // THE WAY OUT OF A FOLDER GONE FOR GOOD (2026-10-14, G3). The user's exits from a held
        // rebuild are to bring the folder back or, if it is gone, to create it again: a folder
        // that is there and listed completely holds everything it holds, so an id it does not
        // list is a deleted transcript, the case the drop above exists for. But a walk that
        // found NO Codex file at all kept the rebuild open as `history-unavailable` whatever
        // it had proved, so on a box whose Codex history was deleted outright, recreating the
        // folder moved the pin from "missing folder" to "history unavailable" and only a new
        // Codex rollout ended it: never, for someone who stopped using Codex (reproduced
        // 2026-10-14 with the real walk). Zero files now ends the rebuild when the scanner
        // PROVES the listing: every configured Codex root is in its `walkedRoots` (present,
        // listed with no failure) or is this home's archived_sessions/, whose absence the drop
        // above already treats as benign (a link there still keeps the pending ids, above). No
        // guess that a folder is gone is made here; that stays the user's call, made by
        // recreating it. A scanner that reports no `walkedRoots` proves nothing and keeps the
        // old answer.
        const walked = new Set((Array.isArray(result.walkedRoots) ? result.walkedRoots : [])
          .filter((entry) => entry?.path).map((entry) => normalizedPath(entry.path)));
        const provenEmpty = codexFiles.length === 0 && Array.isArray(result.walkedRoots) &&
          codexRoots.every((root) => walked.has(normalizedPath(root)) || normalizedPath(root) === benignAbsence);
        state.codexEvidencePendingFiles = [...pendingFiles].sort();
        state.codexEvidenceRebuildPending = (codexFiles.length === 0 && !provenEmpty) || incomplete.length > 0 ||
          pendingFiles.size > 0;
        const owed = [...pendingFiles].filter((id) => !enumerated.has(id)).length;
        rebuildWaitingFor = owed > 0 ? missingFolders(missingCodexRoots) : [];
        rebuildHeldOpen = rebuildHeldOpenReason(rebuildWaitingFor, owed);
      }
      refreshEvidenceStatus(state);
      // Enforce the cap on the way out, so one scan cannot leave the file
      // holding more rules than the normalizer would accept reading it back.
      state.managedHits = managedHits(state.managedHits);
      // Last, because it has to run against the map this scan just decided on,
      // whether that is the replaced one or the preserved one. The preserved
      // case is the one that matters: it is the only path on which nothing else
      // prunes a cursor at all.
      const prunedCursorCount = pruneCursors(state, cursorLimit);
      // Asked on every scan, not once at construction: a migration lands between
      // ticks, and a detector that answered at startup would keep reporting the
      // pre-migration verdict for as long as the process lived. Same reason the
      // managed-policy cache here is keyed on a stat rather than held.
      //
      // Never allowed to fail a scan. The whole point is to add a signal to an
      // otherwise healthy-looking result; taking the result down with it would
      // be a worse outcome than the blindness it reports.
      let codexHistory = { stale: false, inspected: 'skipped', reasons: [], notes: [], findings: null };
      try { codexHistory = codexHistoryStore(result); }
      catch (error) {
        // `findings: null`, not zeros: a check that threw found nothing because
        // it did not look, and a zero would say it looked.
        codexHistory = {
          stale: false, inspected: 'partial', reasons: [],
          notes: [`The Codex history-store check threw (${clean(error?.message || error, 200)}), so staleness is unknown.`],
          findings: null,
        };
      }
      // `partial` is a file the per-scan ingest budget deferred, and NOTHING
      // else (`scanHistoryFiles` sets it where the read stops at the cap and
      // the cursor lands on a newline; the next scan continues from there).
      // These two say how much is left and what was genuinely lost, which a
      // count of deferred files cannot: a 170 MB archived rollout is three
      // scans of catch-up, not an error. `unreadable` was reported per file
      // and counted nowhere.
      const scanned = Array.isArray(result.files) ? result.files : [];
      const deferredBytes = scanned.filter((item) => item.mode === 'partial').reduce((total, item) => {
        const left = Number(item.size) - Number(item.consumedEnd);
        return total + (Number.isFinite(left) && left > 0 ? left : 0);
      }, 0);
      const unreadable = scanned.filter((item) => item.mode === 'unreadable').length;
      const skipped = (reason) => scanned.filter((item) => item.mode === 'skipped' && item.reason === reason).length;
      const compressedUnsupported = skipped('zstd-unavailable');
      const compressedOversize = skipped('too-large');
      state.lastScanAt = now();
      state.lastScanStats = {
        files: Array.isArray(result.files) ? result.files.length : Object.keys(state.cursors).length,
        observations: acceptedObservations,
        errors: Array.isArray(result.files) ? result.files.filter((item) => item.mode === 'error').length : 0,
        partial: Array.isArray(result.files)
          ? result.files.filter((item) => item.mode === 'partial').length : 0,
        deferredBytes,
        unreadable,
        compressedUnsupported,
        compressedOversize,
        unmatchedResults: Array.isArray(result.files)
          ? result.files.reduce((total, item) => total + (Number(item.unmatchedResults) || 0), 0) : 0,
        prunedObservations,
        retainedObservations,
        prunedCursors: prunedCursorCount,
        prunedCandidates: prunedCandidatesTotal,
        prunedGrants,
        // "The cursor map was preserved because nothing was enumerated." The
        // error count already says a root failed; it does not say the scan was
        // therefore unable to look at anything, and a consumer tuning retry
        // backoff had to infer that from two numbers that also describe an
        // ordinary quiet scan. The signal is in the data -- walk failures carry
        // `scope: 'root'` -- so this only surfaces it.
        blindScan,
        // No `codexEvidence` copy: `status()` and the return below compute it live (see `scanStats`).
        codexHistoryStale: codexHistory.stale === true,
        codexHistoryInspected: codexHistory.inspected,
        codexHistoryReasons: rebuildHeldOpen ? [rebuildHeldOpen, ...codexHistory.reasons] : codexHistory.reasons,
        codexHistoryNotes: codexHistory.notes,
        codexHistoryFindings: codexHistory.findings ?? null,
        codexRebuildWaitingFor: rebuildWaitingFor,
      };
      save(state);
      const application = state.mode === 'auto-safe' && !rebuildingCodex && !state.codexEvidenceRebuildPending
        ? applyUnlocked(state, { includeReviewed: false }) : null;
      return {
        scannedAt: state.lastScanAt, files: state.lastScanStats.files,
        observations: acceptedObservations, newObservations, updatedObservations,
        // `errors` was computed here all along and then not returned, so a file
        // that failed every scan for eight days was invisible to the CLI, the
        // dashboard and anything else that only ever sees this object.
        errors: state.lastScanStats.errors,
        partial: state.lastScanStats.partial,
        deferredBytes: state.lastScanStats.deferredBytes,
        unreadable: state.lastScanStats.unreadable,
        compressedUnsupported: state.lastScanStats.compressedUnsupported,
        compressedOversize: state.lastScanStats.compressedOversize,
        unmatchedResults: state.lastScanStats.unmatchedResults,
        prunedObservations, retainedObservations,
        prunedCursors: prunedCursorCount, prunedCandidates: prunedCandidatesTotal, prunedGrants,
        blindScan,
        codexEvidence: codexEvidenceStatus(state),
        codexHistoryStale: state.lastScanStats.codexHistoryStale,
        codexHistoryInspected: state.lastScanStats.codexHistoryInspected,
        codexHistoryReasons: state.lastScanStats.codexHistoryReasons,
        codexHistoryNotes: state.lastScanStats.codexHistoryNotes,
        codexHistoryFindings: state.lastScanStats.codexHistoryFindings,
        codexRebuildWaitingFor: state.lastScanStats.codexRebuildWaitingFor,
        candidates: Object.keys(state.candidates).length, application, apply: application,
      };
    });
  }

  // Undo releases this claimant's grants instead of restoring a file byte for
  // byte. Claude Code, the wildcarding pass and other workspaces all write the
  // same settings.json, so an unrelated edit must not make Undo unavailable,
  // and releasing a claim must never revoke a permission another claimant still
  // holds. Returns null when the current policy cannot be read.
  function releaseClaudeGrants(application) {
    const now = snapshot(claudeSettingsPath);
    if (!now.exists) return null;
    let settings;
    try { settings = JSON.parse(now.content.toString('utf8').replace(/^\uFEFF/, '')); }
    catch { return null; }
    if (!object(settings)) return null;
    const permissions = object(settings.permissions) ? settings.permissions : {};
    const allow = Array.isArray(permissions.allow) ? permissions.allow.slice() : [];
    const claims = parseClaudeClaims(snapshot(claudeClaimsPath), claudeClaimsPath);
    const restored = [...new Set(Object.values(application.grantsBefore?.managedClaude || {}))];
    const legacyManaged = new Set(Object.values(application.grantsAfter?.managedClaude || {}));
    const next = updateClaudeClaims(claims, claudeClaimantId, restored, allow, legacyManaged);
    return {
      claude: Buffer.from(JSON.stringify({
        ...settings, permissions: { ...permissions, allow: next },
      }, null, 2) + '\n'),
      'claude-claims': Buffer.from(renderClaudeClaims(claims)),
      solo: Object.keys(claims.permissions).length === 0,
    };
  }
  function undo() {
    return locked(() => {
      const state = load();
      const application = state.lastApplication;
      if (!application) return {
        changed: false, undone: false, reason: 'No Auto Learn application is available to undo.',
      };
      const restores = [];
      // A workspace can switch Codex targets between apply and Undo. Historical
      // transactions do not record their Codex home, so never guess a different
      // home's removal scope once deliberate removals exist on this user account.
      const foreignCodexTarget = application.targets.some((target) =>
        (target.kind === 'codex' && normalizedPath(target.path) !== normalizedPath(inventoryTarget)) ||
        (target.kind === 'codex-claims' && normalizedPath(target.path) !== normalizedPath(inventoryClaims)));
      if (foreignCodexTarget && fs.existsSync(userDataDir) && fs.readdirSync(userDataDir)
        .some((file) => /^codex-removals\.[a-f0-9]{16}\.json$/.test(file))) throw new Error(
        'Refusing Undo for a different Codex target after explicit removals. Open the Codex home and rule target used by that application.');
      const removals = application.targets.some((target) => target.kind === 'codex' || target.kind === 'codex-claims')
        ? codexRuleStore.assertReady() : null;
      if (!application.targets.some((target) => target.kind === 'codex-claims')) {
        for (const target of application.targets.filter((entry) => entry.kind === 'codex')) {
          const id = hash(Buffer.from(normalizedPath(target.path), 'utf8')).slice(0, 16);
          const claims = readCodexClaims(snapshot(path.join(userDataDir, `codex-policy-claims.${id}.json`)), normalizedPath(target.path));
          if (claims) throw new Error(
            'Refusing to undo this legacy application because shared Codex claims were recorded afterwards.',
          );
        }
      }
      let released;
      for (const target of application.targets) {
        const current = snapshot(target.path);
        const before = snapshot(target.backupPath);
        if (!before.exists || before.hash !== target.beforeHash) throw new Error(
          `Refusing to undo because the Auto Learn backup is missing or changed: ${target.backupPath}`,
        );
        // Codex policy and shared ownership must both match this transaction.
        // Even an identical rule can gain another claimant without changing
        // policy bytes; restoring the earlier snapshot would revoke that grant.
        const untouched = current.exists && current.hash === target.afterHash;
        let content = before.content;
        let remove = untouched && !target.existed;
        if (target.kind === 'codex' || target.kind === 'codex-claims') {
          if (removals?.patterns.length) {
            // Historical snapshots may contain grants explicitly removed later.
            // Refuse before any restore, even if the policy bytes happen to match.
            let texts = [content.toString('utf8')];
            if (target.kind === 'codex-claims' && target.existed) {
              const oldClaims = readCodexClaims(before, normalizedPath(inventoryTarget));
              texts = [oldClaims.baseline, ...Object.values(oldClaims.claimants)];
            } else if (target.kind === 'codex-claims') texts = [];
            for (const text of texts) {
              const parsed = parseCodexRules(text);
              if (!parsed.supported || parsed.rules.some((rule) => rule.decision === 'allow' &&
                  codexRuleStore.suppressed(rule.pattern, removals))) throw new Error(
                'Refusing Undo because its snapshot could restore an explicitly removed Codex prefix.');
            }
          }
          if (!untouched) throw new Error(
            `Refusing to undo because the policy changed after Auto Learn wrote it: ${target.path}`,
          );
        } else {
          if (released === undefined) released = releaseClaudeGrants(application);
          if (!released) throw new Error(
            `Refusing to undo because the policy could not be read: ${target.path}`,
          );
          content = released[target.kind];
          remove = released.solo && !target.existed;
        }
        restores.push({ target, current, before, content, untouched, remove });
      }
      const restored = [];
      try {
        for (const item of restores) {
          if (item.remove) {
            if (item.current.exists) fs.unlinkSync(item.target.path);
          } else atomicWrite(item.target.path, item.content);
          item.restored = snapshot(item.target.path);
          restored.push(item);
        }
        restoreGrants(state, application.grantsBefore);
        if (codexTargetId && state.codexTargets[codexTargetId]) {
          state.applied.codex = state.codexTargets[codexTargetId].applied.slice();
          state.reviewed.codex = state.codexTargets[codexTargetId].reviewed.slice();
        }
        state.lastApplication = null;
        save(state);
      } catch (error) {
        const conflicts = [];
        for (const item of restored.slice().reverse()) try {
          const current = snapshot(item.target.path);
          if (current.exists !== item.restored.exists || current.hash !== item.restored.hash) {
            conflicts.push(item.target.path);
            continue;
          }
          atomicWrite(item.target.path, item.current.content);
        } catch { conflicts.push(item.target.path); }
        if (conflicts.length) error.rollbackConflicts = conflicts;
        throw error;
      }
      // After the save, and only now, because until `lastApplication` was cleared
      // these very files were the protected set. `undo()` did not prune at all, so
      // an undo left the backups of the application it had just reversed sitting
      // over the cap until the NEXT apply happened to sweep them. Nothing depends on
      // them any more: undo is single level, `lastApplication` is null, and the
      // content they hold is what the restore just wrote back.
      //
      // Same shape as the apply path, deliberately: keep the newest `backupLimit`,
      // count what could not be deleted rather than throwing after a restore that
      // already succeeded, and report the count so a degraded sweep says so.
      const backupsPruned = pruneBackups([]);
      return {
        changed: true, undone: true,
        restoredTargets: [...new Set(restores.map((item) =>
          item.target.kind === 'claude-claims' ? 'claude'
            : item.target.kind === 'codex-claims' ? 'codex' : item.target.kind))],
        backupsPruned: backupsPruned.removed, backupsKept: backupsPruned.kept,
        backupsUnremovable: backupsPruned.failed,
      };
    });
  }

  return {
    paths: {
      home, state: statePath, lock: lockPath, backups: backupDir,
      claudeHistory: claudeRoots.slice(), codexHistory: codexRoots.slice(),
      claudeSettings: claudeSettingsPath, claudeClaims: claudeClaimsPath,
      codexRules: codexRulesPath, codexClaims: codexClaimsPath,
      codexRemovals: codexRemovalPath, codexBackup: codexBackupPath,
    },
    scan, status, overview, explainManaged, rebuildManagedHits, codexInventory, removeCodexRules,
    codexRestoreInventory, restoreCodexRules, codexApprovalInventory, approveCodexRules,
    codexMcpInventory, planCodexMcp, approveCodexMcp, undoCodexMcp, recoverCodexMcp,
    derivedReview, decideDerived,
    // NO ALIASES. `list`, `getStatus` and `getCandidates` were all second names
    // for a function already here under its own. The argument for keeping
    // `getCandidates` was that the extension falls back to it when
    // `listCandidates` is absent, and that argument was circular: both names came
    // off THIS object, so `listCandidates` is absent exactly when `getCandidates`
    // is too, and the fallback could not run. Same for `getStatus` beside `status`.
    // Removed 2026-09-25 with the two dead legs in the extension
    // (vscode-extension/extension.js:1622-1633#managerStatus, which this note once cited
    // as :1032 — a line number that had rotted by 113 lines, which is its own argument
    // against leaving a claim like that unchecked). The rule is pinned by
    // test/auto-learn-manager.test.js: no two keys on this object may be the same
    // function.
    listCandidates,
    setMode, apply: applyPolicy, applyClaude, applyCodex, undo,
  };
}

// A family whose stored rule is null takes the rule the exporter would write for it, on every
// refresh, so the field every reader judges is the rule that lands (2026-10-14, F1 of the v1.6.3
// confirmation audit). Defined down here, and called from refresh's first line edited in place, so
// that no line other files cite into this module moves.
//
// Through v1.6.2 the learner wrote no rule for an informational family (`cargo --version`, `df
// -h`; src/auto-learn.js INFO_PREFIX_FLAGS), so state files hold those families with a null, and
// preferredPermissionSpelling(null, x) is null, so no later run could replace it. The exporter
// derives their rule since 3417398, while the managed-inert and user-deny checks in applyUnlocked,
// the listing's clone and the managed summary read `item.claudePermission`. b4643ed restored the
// field from the family's NEXT run (revivesNullRule, in mergeCandidate), which left the window the
// audit found: until a family ran again, those checks judged the null while the write rendered
// the derived rule. MEASURED against 7cbba2b with the two families stored with a null and NO run
// after the load, a user deny of `Bash(cargo --version *)` and a managed ask of `Bash(df -h:*)`:
// the listing reported policy `unknown`, and a reviewed apply wrote both rules into `allow` and
// withheld neither.
//
// Deriving here, rather than judging each rendered permission at every check, keeps one source
// of truth: candidateClaudePermission in src/policy-exporters.js, the function the write itself
// calls, with the reviewed flag the write passes. revivesNullRule is gone with it: it took the
// rule from a different source (the run) under a copy of the same conditions, and after this
// change it was reachable only for a family the exporter itself derives no rule for, where it
// stored a rule the write would never derive. The exporter returns null for a complex family, a tool family, a wrapper root, a
// credential-shaped prefix and a family carrying a withholding reason
// (CLAUDE_WITHHOLDING_REASONS), so those keep their null, and the legacy-key block in
// mergeCandidate still sees it. The stored field is the bare rule, not a verdict on it: the
// exporter's safety gate still decides whether it is written, exactly as for a rule the learner
// wrote. Called before refresh computes `autoSafe`, because isAutoSafeCandidate (src/auto-learn.js)
// requires a rule: a family stored with a null whose other fields make it auto-safe is auto-safe
// on load, as it would have been after its next run.
function takeExporterRule(item) {
  if (item.claudePermission !== null) return;
  const rule = candidateClaudePermission(item, { includeReviewed: true });
  if (typeof rule !== 'string') return;
  item.claudePermission = rule;
  item.permissions = permissionSpellings(item.permissions, rule);
}

// Why the Codex evidence rebuild is still open, when the answer is a configured history root that
// is not there (2026-10-14, F3 of the v1.6.3 confirmation audit). 7ce6217 made a missing root hold
// the rebuild open (scan, `missingCodexRoots`) and said so nowhere: the card read "rebuilding older
// Codex evidence: N transcripts still need a complete read" for as long as the folder stayed
// away, and nothing named it. Only when the root is what holds the rebuild: a pending transcript
// this walk did not enumerate, whose id the drop would otherwise have released. A pending file the
// walk did find is catching up on its own, and the folder's absence is not why it waits.
//
// A REASON, not a note, because it blocks something: while the rebuild is open every family with
// Codex evidence is `evidencePending`, which keeps it off the auto-safe path (refresh) and out of
// a reviewed apply (applyUnlocked refuses it, and the listing offers it no target). Reasons reach
// the scan-health hover and the output channel as trouble; notes reach only the channel. It does
// not set `codexHistoryStale`, which means the history store diverged, and nothing did. Folder
// NAMES only, the probe's own convention (dirNames in src/history-adapters.js): reasons are
// persisted in lastScanStats, and the state file holds no transcript or history-root path
// (test/auto-learn-integration.test.js).
//
// AND IT SAYS WHAT CLEARS IT (2026-10-14, G3). It used to end "until it returns or is no longer a
// configured history root", and the second half is no action a user has: the product's Codex
// roots are fixed, `sessions/` and `archived_sessions/` under the Codex home (the extension passes
// no `codexHistory` on purpose, autoLearnManagerOptions; the CLI passes only `codexHome`). Nothing
// here guesses that a folder is gone, because gone and unplugged look alike (the scan's comment on
// the benign absence). The user says so, by putting an empty folder in its place, which the scan
// then lists completely and so releases (`provenEmpty`, and the drop beside it). The action comes
// before the consequence so that the 400-character cap in scanStats cuts the consequence first.
function rebuildHeldOpenReason(folders, owed) {
  if (!folders.length || owed <= 0) return null;
  const names = folders.map((entry) => `${entry.name}/${entry.link ? ' (a link to a missing target)' : ''}`);
  const one = names.length === 1;
  return `The Codex evidence rebuild is held open: the configured history folder${one ? '' : 's'} ` +
    `${names.join(', ')} ${one ? 'is' : 'are'} missing, and ${owed} transcript(s) still owed a complete read ` +
    `may be there. ${one ? 'Reconnect it if it is offline; if it is gone for good, an empty folder in its'
      : 'Reconnect any that is offline; for one gone for good, an empty folder in its'} place clears this. ` +
    'Until then, families with Codex evidence are not applied, automatically or from Review.';
}
// The missing roots a held rebuild waits for, as folder names: one entry per name and link
// marker, in the walk's order. Shared by the reason above and lastScanStats.codexRebuildWaitingFor,
// so the hover and the scan-health line can never name different folders.
function missingFolders(roots) {
  const seen = new Set();
  const folders = [];
  for (const entry of roots) {
    const folder = { name: folderName(path.resolve(String(entry.path))), link: entry.link === true };
    const key = `${folder.name}\u0000${folder.link}`;
    if (!folder.name || seen.has(key)) continue;
    seen.add(key);
    folders.push(folder);
  }
  return folders;
}

// Exported for independent coverage of the version floor and missing steps.
module.exports = { createAutoLearnManager, migrateStateTo };
