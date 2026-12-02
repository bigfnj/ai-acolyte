'use strict';

// RULE USAGE: how often each allow rule in ~/.claude/settings.json covered a call, counted over
// the Claude history this machine still holds. The Saved permissions card shows the totals and
// offers the rules with no use found for review. Built 2026-10-16, after AgentFlow's "approved
// without asking" audit (desktop-ai-companion, modules/AgentFlow/BlockedDetector.cs), whose rule
// matcher and command splitter are ports of this repository's own.
//
// A FULL PASS OVER ALL HISTORY, AGAINST THE CURRENT RULES, NOT A COUNTER IN THE SCAN. Auto Learn's
// state is partitioned by the open workspace and filters observations to its folder
// (autoLearnConfig, workspaceRoot), while the allow list is global. A counter kept there would
// see one project's calls, and a rule used every day in another project would read as unused:
// the one wrong answer this feature must not give, because its answer is "consider deleting
// this". A pass also judges the rules as they are NOW, so a rule the wildcarding pass folded
// yesterday is credited with the calls it would have covered, and needs no first-seen date.
// MEASURED 2026-10-16 on the development box: 893 transcripts, 1,880,002,028 bytes, 82,257 calls
// back to 2026-08-07, read in 7.8 s. Naive matching of 239,100 command segments against ~254
// rules each took 29.9 s, hence the index below.
//
// WHAT COUNTS. A finished Claude call (a result arrived, success or failure). It credits every
// allow rule that covers one of its probes, at most once per call. A probe that a deny or ask rule
// covers, the user's own or the managed policy's, credits nothing, because the prompt or refusal
// decided that call and not the allow rule (Claude evaluates deny, then ask, then allow). A
// compound command's segments are judged one at a time, and a rule that covers ANY segment is
// credited, even when another segment prompted: "used" means the rule matched something, which
// is the conservative direction for a list whose zeroes are offered for deletion.
//
// WHAT IS NOT SEEN, said on the card. Sessions that keep no transcript (`claude -p
// --no-session-persistence`, an ephemeral SDK run) and history Claude has already cleaned up.
// Codex calls are not counted at all: Codex obeys its own rules files, not this list.
//
// NOTHING BUT COUNTS IS STORED. Results are keyed by a hash of the normalized rule, so the cache
// file holds no rule text, command or path, and a rule is matched back to its count by hashing
// the live list.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { coversPermission, readPolicy } = require('./managed-policy');
const { normalizeRule, claudeAllowCandidates } = require('./permission-match');
const { splitCommandSegments } = require('./auto-learn');
const { createPolicyLock, POLICY_LOCK_CODE } = require('./policy-lock');
const { writeFileAtomicSync } = require('./permissions');

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// The file tools AI Acolyte observes (src/tool-learn.js FILE_TOOLS). Their observations carry no
// path by design (no path ever leaves the parser), so only a bare tool rule (`Edit`) can be
// credited; a rule with a path specifier is NOT TRACKED, never "unused".
const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Read']);
const RULE_SHAPE = /^([A-Za-z_][\w-]*)\(([\s\S]*)\)$/;
const MCP_TOOL = /^mcp__[A-Za-z0-9_.-]+/;

function ruleKey(rule) {
  const digest = crypto.createHash('sha256').update(normalizeRule(String(rule)), 'utf8').digest('hex');
  return `rule-sha256:${digest.slice(0, 24)}`;
}

// The allow list's identity, so the card can tell a count of this list from a count of an older
// one. Order-free: a reordered list is the same list.
function allowFingerprint(allow) {
  const keys = [...new Set((Array.isArray(allow) ? allow : []).map(ruleKey))].sort();
  return crypto.createHash('sha256').update(keys.join('\n'), 'utf8').digest('hex').slice(0, 24);
}

// The identity of every rule that can change a usage count. The allow list alone is not enough:
// removing an ask or deny can turn a formerly blocked call into use of an unchanged allow rule.
// Keep each policy bucket distinct. In particular, file observations carry a managedRule verdict
// that has no user-policy counterpart, so moving identical text between managed and user scope can
// change credit even when the union of blockers is unchanged. Like allowFingerprint, this stores
// only hashes of normalized rules and is order- and duplicate-insensitive.
function ruleUsageFingerprint(options = {}) {
  const keys = (rules) => [...new Set((Array.isArray(rules) ? rules : [])
    .filter((rule) => typeof rule === 'string').map(ruleKey))].sort();
  const identity = {
    allow: keys(options.allow),
    deny: keys(options.deny),
    ask: keys(options.ask),
    managedDeny: keys(options.managedDeny),
    managedAsk: keys(options.managedAsk),
  };
  return crypto.createHash('sha256').update(JSON.stringify(identity), 'utf8').digest('hex').slice(0, 24);
}

function ruleTool(rule) {
  const text = String(rule).trim();
  if (text.startsWith('mcp__')) return 'mcp';
  const shaped = RULE_SHAPE.exec(text);
  if (shaped) return shaped[1];
  return /^[A-Za-z_][\w-]*$/.test(text) ? text : null;
}

// Can a call ever credit this rule? Only for tools AI Acolyte observes, and only in a shape the
// observation can be matched against. Everything else is NOT TRACKED, and the card never calls
// an untracked rule unused.
function trackedRule(rule) {
  const tool = ruleTool(rule);
  if (!tool) return false;
  if (SHELL_TOOLS.has(tool) || tool === 'mcp' || tool === 'WebSearch') return true;
  if (tool === 'WebFetch') {
    const shaped = RULE_SHAPE.exec(String(rule).trim());
    return !shaped || /^domain:/.test(shaped[2]);
  }
  if (FILE_TOOLS.has(tool)) return !RULE_SHAPE.test(String(rule).trim());
  return false;
}

function hostOf(origin) {
  try { return new URL(String(origin)).hostname.toLowerCase() || null; } catch { return null; }
}

// The permission strings Claude Code would test one call against, or [] when the call cannot be
// judged. Shell commands are split the way this repository splits them everywhere
// (splitCommandSegments, which AgentFlow diff-tests against its port).
function probesFor(observation) {
  const tool = String(observation?.tool || '');
  const command = typeof observation?.command === 'string' ? observation.command : '';
  if (SHELL_TOOLS.has(tool)) {
    if (!command.trim()) return [];
    return splitCommandSegments(command, tool === 'Bash' ? 'bash' : 'powershell')
      .map((segment) => String(segment).trim()).filter(Boolean)
      .map((segment) => `${tool}(${segment})`);
  }
  if (MCP_TOOL.test(tool)) return [tool];
  if (tool === 'WebSearch') return ['WebSearch'];
  if (tool === 'WebFetch') {
    const host = hostOf(command);
    return host ? [`WebFetch(domain:${host})`] : [];
  }
  if (FILE_TOOLS.has(tool)) return [tool];
  return [];
}

// The first word of a shell rule's or probe's argument, lowercased: the bucket key. Lowercasing
// only ever widens a bucket, and coversPermission decides every answer, so the index can add work
// but never change one.
function firstWord(argument) {
  return (/^\s*(\S+)/.exec(String(argument)) || [, ''])[1].toLowerCase();
}

// Rules grouped so a probe is tested against the few that could match it, never all of them.
//
// A MISSED MATCH IS THE ONE ERROR THAT MATTERS: it reads as "no use found" and offers a rule
// that is in use for deletion. So the index only ever narrows by facts that coversPermission also
// requires (the tool, and for a shell rule with a literal first word, that word), and a probe is
// looked up under the first word of EVERY text Claude Code tries a rule against: the probe
// itself, its stripped form (claudeAllowCandidates: safe variable assignments and wrappers such
// as `timeout 5` removed), and each of those after a leading `xargs`. A rule whose first word is
// a glob, empty, or that is a bare tool name, goes in the per-tool fallback and is tested every
// time. test/rule-usage.test.js holds the index to a full scan on every probe of its corpus.
function createRuleIndex(rules) {
  const shell = new Map();
  const fallback = new Map();
  const mcp = [];
  const byTool = new Map();
  const push = (map, key, rule) => { if (map.has(key)) map.get(key).push(rule); else map.set(key, [rule]); };
  for (const rule of rules) {
    const tool = ruleTool(rule);
    if (!tool) continue;
    if (tool === 'mcp') { mcp.push(rule); continue; }
    if (SHELL_TOOLS.has(tool)) {
      const shaped = RULE_SHAPE.exec(normalizeRule(String(rule).trim()));
      const word = shaped ? firstWord(shaped[2]) : '';
      if (!shaped || !word || /[*?]/.test(word)) push(fallback, tool, rule);
      else push(shell, `${tool}\u0000${word}`, rule);
      continue;
    }
    push(byTool, tool, rule);
  }
  const lookupWords = (probe) => {
    const words = new Set();
    for (const candidate of claudeAllowCandidates(probe)) {
      const shaped = RULE_SHAPE.exec(candidate);
      if (!shaped) continue;
      words.add(firstWord(shaped[2]));
      const xargs = /^\s*xargs\s+([\s\S]*)$/.exec(shaped[2]);
      if (xargs) words.add(firstWord(xargs[1]));
    }
    return words;
  };
  function candidates(probe) {
    const tool = ruleTool(probe);
    if (!tool) return [];
    if (tool === 'mcp') return mcp;
    if (SHELL_TOOLS.has(tool)) {
      const out = [...(fallback.get(tool) || [])];
      for (const word of lookupWords(probe)) out.push(...(shell.get(`${tool}\u0000${word}`) || []));
      return out;
    }
    return byTool.get(tool) || [];
  }
  return {
    // Every rule that covers the probe, each once.
    covering(probe) {
      const found = [];
      for (const rule of new Set(candidates(probe))) if (coversPermission(rule, probe)) found.push(rule);
      return found;
    },
    covers(probe) {
      for (const rule of candidates(probe)) if (coversPermission(rule, probe)) return true;
      return false;
    },
  };
}

// The allow rules one finished call credits. `blocking` is an index of every deny and ask rule
// in force (the user's and the managed policy's). A file-tool call carries no path to test them
// against, so for it the managed verdict the parser recorded (`managedRule`, set only when a
// managed deny or ask matched the path) is the block.
function creditsFor(observation, allowIndex, blockingIndex) {
  const credited = new Set();
  if (FILE_TOOLS.has(String(observation?.tool || '')) && observation.managedRule) return credited;
  for (const probe of probesFor(observation)) {
    if (blockingIndex.covers(probe)) continue;
    for (const rule of allowIndex.covering(probe)) credited.add(rule);
  }
  return credited;
}

function finished(observation) {
  return observation?.status === 'success' || observation?.status === 'failed';
}

// One full pass. `scanner` is scanHistoryFiles; `files` the transcripts to read. Each file is read
// on its own, with the scanner's ordinary per-scan ingest cap, and read again from the returned
// cursor until it is consumed, so a huge transcript costs a bounded buffer at a time and is still
// read to its end (the managed-hits rebuild reads one capped pass and stops). A call can come
// back in more than one slice (an append re-reads an overlap), so calls are deduped per file by
// observation id, and a call is counted once it has finished.
function analyzeRuleUsage(options) {
  const allow = (Array.isArray(options.allow) ? options.allow : []).filter((rule) => typeof rule === 'string');
  const tracked = [...new Set(allow.filter(trackedRule))];
  const allowIndex = createRuleIndex(tracked);
  const blockingIndex = createRuleIndex([
    ...(options.deny || []), ...(options.ask || []),
    ...(options.managedDeny || []), ...(options.managedAsk || []),
  ].filter((rule) => typeof rule === 'string'));
  const scanner = options.scanner;
  const counts = new Map(tracked.map((rule) => [rule, { uses: 0, lastUsedAt: null }]));
  let since = null;
  let calls = 0;
  let errors = 0;
  let unreadable = 0;
  const maxPasses = Number.isFinite(options.maxPasses) ? options.maxPasses : 10000;
  for (const file of options.files || []) {
    const seen = new Set();
    let cursors = {};
    let fileFinished = false;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      const result = scanner({
        roots: [{ path: file, source: 'claude' }], cursors,
        ...(Number.isFinite(options.ingestBytes) ? { ingestBytes: options.ingestBytes } : {}),
      });
      cursors = result.cursors || {};
      for (const observation of result.observations || []) {
        if (observation.source !== 'claude' || !finished(observation) || seen.has(observation.id)) continue;
        seen.add(observation.id);
        calls += 1;
        const at = typeof observation.timestamp === 'string' ? observation.timestamp : null;
        if (at && (!since || at < since)) since = at;
        for (const rule of creditsFor(observation, allowIndex, blockingIndex)) {
          const record = counts.get(rule);
          record.uses += 1;
          if (at && (!record.lastUsedAt || at > record.lastUsedAt)) record.lastUsedAt = at;
        }
      }
      const entry = (result.files || []).find((item) => item.scope !== 'root');
      if (!entry || entry.mode === 'error') { errors += 1; fileFinished = true; break; }
      if (entry.mode === 'unreadable') unreadable += 1;
      if (entry.mode !== 'partial') { fileFinished = true; break; }
    }
    // A scanner that remains partial through the defensive pass ceiling did not cover the
    // whole file. Mark it incomplete instead of publishing its missing calls as zero use.
    if (!fileFinished) errors += 1;
  }
  const rules = {};
  for (const [rule, record] of counts) rules[ruleKey(rule)] = record;
  return {
    version: 1,
    computedAt: options.now || new Date().toISOString(),
    since, files: (options.files || []).length, calls, errors, unreadable,
    allowFingerprint: allowFingerprint(allow),
    policyFingerprint: ruleUsageFingerprint(options),
    rules,
  };
}

// The pass the worker runs (src/auto-learn-worker.js, operation `ruleUsage`): the live settings
// and managed policy, every Claude transcript, one result. A settings.json that cannot be read
// throws, because counting against no rules would report every rule as uncounted. An unreadable
// managed policy does not: its deny and ask rules are left out, which can only credit MORE calls
// (never offer a used rule for deletion), and the result says it ran without them.
function readRuleUsageInputs(options = {}) {
  const home = options.home || os.homedir();
  const settingsPath = options.settingsPath || path.join(home, '.claude', 'settings.json');
  // A guarded settings transform already owns one exact parsed snapshot. Let it
  // fingerprint those bytes directly rather than rereading a path that may have
  // moved between the transform input and its compare-before-replace check.
  const settings = Object.prototype.hasOwnProperty.call(options, 'settings')
    ? options.settings
    : JSON.parse(fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, ''));
  const permissions = settings && typeof settings.permissions === 'object' && settings.permissions ? settings.permissions : {};
  const strings = (list) => (Array.isArray(list) ? list.filter((rule) => typeof rule === 'string') : []);
  const policy = readPolicy({ home, policyPath: options.policyPath });
  return {
    allow: strings(permissions.allow), deny: strings(permissions.deny), ask: strings(permissions.ask),
    managedDeny: policy.raw.deny, managedAsk: policy.raw.ask,
    managedPolicy: policy.unreadable ? 'unreadable' : policy.present ? 'present' : 'absent',
  };
}

function currentRuleUsageFingerprint(options = {}) {
  return ruleUsageFingerprint(readRuleUsageInputs(options));
}

function countRuleUsageFromInputs(options, inputs) {
  const home = options.home || os.homedir();
  const projectsDir = options.projectsDir || path.join(home, '.claude', 'projects');
  const { scanHistoryFiles, listTranscriptFiles } = require('./history-adapters');
  const files = listTranscriptFiles({ claudeRoots: [projectsDir], requireComplete: true }).map((entry) => entry.path);
  return {
    ...analyzeRuleUsage({
      ...inputs,
      files, scanner: options.scanner || scanHistoryFiles, now: options.now,
      ...(Number.isFinite(options.ingestBytes) ? { ingestBytes: options.ingestBytes } : {}),
    }),
    managedPolicy: inputs.managedPolicy,
  };
}

function countRuleUsage(options = {}) {
  return countRuleUsageFromInputs(options, readRuleUsageInputs(options));
}

// Days with no use before the card calls it out. A rule with no use found at all is listed
// whatever its age; this is the threshold for "not used lately", shown in the hover only.
const STALE_DAYS = 30;

// What the card says, from a saved result and the live allow list. Pure, so the push can call it.
//   used       tracked rules with at least one use
//   noUse      tracked rules the result counted and found no use for
//   untracked  rules no call can credit (src above: trackedRule)
//   notCounted tracked rules added since the result was computed
function summarizeRuleUsage(allow, saved, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const list = [...new Set((Array.isArray(allow) ? allow : []).filter((rule) => typeof rule === 'string'))];
  const empty = { counted: false, used: 0, noUse: 0, untracked: 0, notCounted: 0, total: list.length };
  if (!authoritativeRuleUsage(saved, now)) return empty;
  let used = 0; let noUse = 0; let untracked = 0; let notCounted = 0; let notLately = 0;
  const top = [];
  const noUseRules = [];
  const cutoff = now - STALE_DAYS * 86400000;
  for (const rule of list) {
    if (!trackedRule(rule)) { untracked += 1; continue; }
    const record = saved.rules[ruleKey(rule)];
    if (!record || !Number.isFinite(record.uses)) { notCounted += 1; continue; }
    if (record.uses > 0) {
      used += 1;
      top.push({ rule, uses: record.uses });
      const last = Date.parse(record.lastUsedAt);
      if (Number.isFinite(last) && last < cutoff) notLately += 1;
    } else {
      noUse += 1;
      noUseRules.push(rule);
    }
  }
  top.sort((a, b) => b.uses - a.uses || a.rule.localeCompare(b.rule));
  return {
    counted: true, used, noUse, untracked, notCounted, notLately, total: list.length,
    computedAt: typeof saved.computedAt === 'string' ? saved.computedAt : null,
    since: typeof saved.since === 'string' ? saved.since : null,
    calls: Number.isFinite(saved.calls) ? saved.calls : 0,
    errors: Number.isFinite(saved.errors) ? saved.errors : 0,
    current: Object.prototype.hasOwnProperty.call(options, 'policyFingerprint')
      ? saved.policyFingerprint === options.policyFingerprint
      : saved.allowFingerprint === allowFingerprint(list),
    top: top.slice(0, 5),
    noUseRules: noUseRules.sort(),
  };
}

// The usage count of each rule in `allow`, for the picker's descriptions, or null for a rule the
// saved result does not cover.
function usesOf(rule, saved, { now = Date.now() } = {}) {
  // Called once per picker row. Validate the shared header plus this record, not every record on
  // every row (which would turn a large allow list into a quadratic render).
  if (!authoritativeRuleUsageHeader(saved, now)) return null;
  const record = saved?.rules?.[ruleKey(rule)];
  return validRuleUsageRecord(record) ? record.uses : null;
}

// The cache file, beside Auto Learn's state files (~/.claude/wildcarding/).
function ruleUsagePath(home) {
  return path.join(home, '.claude', 'wildcarding', 'rule-usage.json');
}

function ruleUsageLockPath(home) {
  return path.join(home, '.claude', 'wildcarding', 'rule-usage.lock');
}

function ruleUsageIncompletePath(home) {
  return path.join(home, '.claude', 'wildcarding', 'rule-usage-incomplete.json');
}

const DEFAULT_RULE_USAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RULE_USAGE_LEASE_MS = 60 * 60 * 1000;

function readSavedRuleUsage(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function matchingRuleUsageIncomplete(marker, fingerprint) {
  return !!marker && marker.version === 1 && marker.policyFingerprint === fingerprint &&
    typeof marker.failedAt === 'string' && Number.isFinite(Date.parse(marker.failedAt));
}

function activeRuleUsageIncomplete(marker, fingerprint, options = {}) {
  if (!matchingRuleUsageIncomplete(marker, fingerprint)) return false;
  const at = Date.parse(marker.failedAt);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const backoffMs = Number.isFinite(options.backoffMs)
    ? Math.max(0, options.backoffMs) : DEFAULT_RULE_USAGE_MAX_AGE_MS;
  return at <= now && now - at < backoffMs;
}

function clearRuleUsageIncomplete(file, fingerprint) {
  const marker = readSavedRuleUsage(file);
  if (marker?.policyFingerprint !== fingerprint) return;
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function writeRuleUsageIncomplete(file, fingerprint, reason, options = {}) {
  const marker = {
    version: 1,
    policyFingerprint: fingerprint,
    failedAt: new Date(Number.isFinite(options.now) ? options.now : Date.now()).toISOString(),
    reason: reason === 'incomplete' ? 'incomplete' : 'error',
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, `${JSON.stringify(marker)}\n`, { inPlaceFallback: false });
}

function validPolicyFingerprint(value) {
  return typeof value === 'string' && /^[0-9a-f]{24}$/.test(value);
}

// An incomplete history pass cannot safely say a rule has no use. Both completeness counters are
// required: missing or malformed metadata is unknown, not an implicit clean pass.
function completeRuleUsageHeader(result) {
  if (!result || typeof result !== 'object' || result.version !== 1 ||
      !result.rules || typeof result.rules !== 'object' || Array.isArray(result.rules)) return false;
  for (const field of ['errors', 'unreadable']) {
    if (!Number.isInteger(result[field]) || result[field] !== 0) return false;
  }
  return true;
}

function validRuleUsageRecord(record) {
  return !!record && typeof record === 'object' && Number.isInteger(record.uses) && record.uses >= 0 &&
    (record.lastUsedAt === null || record.lastUsedAt === undefined ||
      (typeof record.lastUsedAt === 'string' && Number.isFinite(Date.parse(record.lastUsedAt))));
}

function completeRuleUsage(result) {
  if (!completeRuleUsageHeader(result)) return false;
  for (const record of Object.values(result.rules)) {
    if (!validRuleUsageRecord(record)) return false;
  }
  return true;
}

function authoritativeRuleUsage(result, now = Date.now()) {
  if (!completeRuleUsage(result)) return false;
  const at = Date.parse(result.computedAt);
  return Number.isFinite(at) && at <= now;
}

function authoritativeRuleUsageHeader(result, now = Date.now()) {
  if (!completeRuleUsageHeader(result)) return false;
  const at = Date.parse(result.computedAt);
  return Number.isFinite(at) && at <= now;
}

function freshRuleUsage(saved, fingerprint, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (!authoritativeRuleUsage(saved, now) || saved.policyFingerprint !== fingerprint) return false;
  const at = Date.parse(saved.computedAt);
  const maxAgeMs = Number.isFinite(options.maxAgeMs)
    ? Math.max(0, options.maxAgeMs) : DEFAULT_RULE_USAGE_MAX_AGE_MS;
  return now - at <= maxAgeMs;
}

function incompleteRuleUsageError(result) {
  const errors = Number.isFinite(result?.errors) ? result.errors : '?';
  const unreadable = Number.isFinite(result?.unreadable) ? result.unreadable : '?';
  const error = new Error(`the rule-usage pass was incomplete (${errors} errors, ${unreadable} unreadable)`);
  error.code = 'RULE_USAGE_INCOMPLETE';
  return error;
}

// Called on the host thread while its dedicated recount lease is still held. Re-read the live
// live policy after the worker answers: a pass over yesterday's rules must never replace a current
// cache. A newer complete cache also wins over a late answer. Publication uses the shared atomic
// writer with its in-place fallback disabled, so readers see the old complete JSON or the new
// complete JSON, never a truncated midpoint.
function publishRuleUsage(result, options) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (!authoritativeRuleUsage(result, now)) throw incompleteRuleUsageError(result);
  const inputs = readRuleUsageInputs(options);
  const fingerprint = ruleUsageFingerprint(inputs);
  if (result.allowFingerprint !== allowFingerprint(inputs.allow) ||
      result.policyFingerprint !== fingerprint) return 'stale';
  const saved = readSavedRuleUsage(options.resultPath);
  if (authoritativeRuleUsage(saved, now) && saved.policyFingerprint === fingerprint) {
    const savedAt = Date.parse(saved.computedAt);
    const resultAt = Date.parse(result.computedAt);
    if (savedAt > resultAt) return 'superseded';
  }
  fs.mkdirSync(path.dirname(options.resultPath), { recursive: true });
  writeFileAtomicSync(options.resultPath, `${JSON.stringify(result)}\n`, { inPlaceFallback: false });
  return 'published';
}

function stoppedCount(reason) {
  return { started: false, reason, promise: Promise.resolve(null), terminate: () => {} };
}

function failedCount(error) {
  return { started: true, reason: 'error', promise: Promise.reject(error), terminate: () => {} };
}

// The pass on its own thread, as `{ started, promise, terminate }`, the way
// src/claude-strip-model.js runs its check. NOT on Auto Learn's worker queue, for two measured
// reasons: the pass takes ~10 s and would hold every scan, apply and undo behind it, and that
// runner drains each job to its end at teardown because a manager job may be between two policy
// writes.
//
// Windows run independent extension hosts, so the process-local `ruleUsageThread` guard in the
// extension is not enough. A dedicated cross-process lease surrounds the worker and publication.
// It is deliberately NOT the policy-writer lock: settings writes remain available during the
// long read-only pass, and the new fingerprint check above discards a result if one changed the
// allow or blocking policy. The HOST owns the lease, so terminating a worker while the host
// survives releases it immediately instead of leaving a lock naming the still-live host pid.
const TASK = 'aiAcolyteRuleUsage';
function countOffThread(options = {}, dependencies = {}) {
  const { Worker } = require('node:worker_threads');
  const home = options.home || os.homedir();
  const settingsPath = options.settingsPath || path.join(home, '.claude', 'settings.json');
  const resultPath = options.resultPath || ruleUsagePath(home);
  const incompletePath = options.incompletePath || ruleUsageIncompletePath(home);
  const lock = createPolicyLock({
    lockPath: ruleUsageLockPath(home), staleMs: RULE_USAGE_LEASE_MS, reclaimLiveWhenStale: true,
  });
  let lease;
  try { lease = lock.acquire(); }
  catch (error) {
    if (error?.code === POLICY_LOCK_CODE) return stoppedCount('busy');
    return failedCount(error);
  }

  // A different window may have finished between the timer's cheap first check and this lease.
  // Re-read both inputs only after exclusion, then skip the duplicate pass while still making a
  // forced palette/card count bypass freshness (but never exclusion).
  let fingerprint;
  try {
    fingerprint = currentRuleUsageFingerprint({
      home, settingsPath, policyPath: options.policyPath,
    });
    const marker = readSavedRuleUsage(incompletePath);
    if (marker?.policyFingerprint && marker.policyFingerprint !== fingerprint) {
      clearRuleUsageIncomplete(incompletePath, marker.policyFingerprint);
    }
    if (!options.force && activeRuleUsageIncomplete(marker, fingerprint, {
      now: options.nowMs, backoffMs: options.incompleteBackoffMs,
    })) {
      lease.release();
      return stoppedCount('incomplete-backoff');
    }
    const saved = readSavedRuleUsage(resultPath);
    if (!options.force && marker?.policyFingerprint !== fingerprint && freshRuleUsage(saved, fingerprint, {
      now: options.nowMs,
      maxAgeMs: options.maxAgeMs,
    })) {
      lease.release();
      return stoppedCount('fresh');
    }
  } catch (error) {
    lease.release();
    return failedCount(error);
  }

  const workerOptions = { ...options, home, settingsPath };
  for (const key of ['force', 'resultPath', 'incompletePath', 'incompleteBackoffMs', 'maxAgeMs', 'nowMs']) delete workerOptions[key];
  let terminate = () => {};
  let outcome = 'running';
  const promise = new Promise((resolve, reject) => {
    let worker;
    let settled = false;
    let renewal;
    function stopWorker() {
      try { worker?.terminate()?.catch(() => {}); } catch { /* already gone */ }
    }
    const settle = (fn, value, nextOutcome) => {
      if (settled) return;
      settled = true;
      outcome = nextOutcome;
      if (renewal) clearInterval(renewal);
      lease.release();
      fn(value);
    };
    const rejectNow = (error, nextOutcome, failedFingerprint = null) => {
      if (settled) return;
      // A shared marker belongs to the policy the worker actually read. The
      // host's pre-spawn fingerprint may be stale by the time that read begins;
      // an unknown-identity crash must not suppress an unrelated live cache.
      if (nextOutcome !== 'terminated' && validPolicyFingerprint(failedFingerprint)) {
        try {
          if (!lease.renew()) { settle(resolve, null, 'lease-lost'); return; }
          const liveFingerprint = currentRuleUsageFingerprint({
            home, settingsPath, policyPath: options.policyPath,
          });
          if (liveFingerprint !== failedFingerprint) {
            settle(resolve, null, 'stale');
            return;
          }
          writeRuleUsageIncomplete(incompletePath, failedFingerprint, nextOutcome, { now: options.nowMs });
        } catch (markerError) {
          error = new Error(`${error.message}. Recording the failed count also failed: ${markerError.message}`, { cause: error });
        }
      }
      settle(reject, error, nextOutcome);
    };
    try {
      if (dependencies.Worker) {
        worker = new dependencies.Worker(__filename,
          { workerData: dependencies.workerData || { [TASK]: workerOptions } });
      } else {
        worker = new Worker(__filename, { workerData: { [TASK]: workerOptions } });
      }
    } catch (error) {
      rejectNow(error, 'worker-error');
      return;
    }
    // Only a running pass renews. An abandoned lock can expire even if Windows
    // reuses its pid, while a genuinely slow host can keep counting past an hour.
    renewal = setInterval(() => {
      try {
        if (lease.renew()) return;
      } catch { return; } // A transient sharing error can clear before publication.
      settle(resolve, null, 'lease-lost');
      stopWorker();
    }, RULE_USAGE_LEASE_MS / 4);
    renewal.unref();
    worker.once('message', (message) => {
      // terminate(), error, and exit release the lease. A message already queued behind one of
      // them must not publish after ownership is gone, even though settle() itself is idempotent.
      if (settled) return;
      if (!message || !Object.prototype.hasOwnProperty.call(message, 'result')) {
        rejectNow(new Error(String(message?.error || 'no answer')), 'worker-error', message?.policyFingerprint);
        return;
      }
      const resultFingerprint = validPolicyFingerprint(message.result?.policyFingerprint)
        ? message.result.policyFingerprint : null;
      try {
        if (!lease.renew()) {
          settle(resolve, null, 'lease-lost');
          return;
        }
        const publication = publishRuleUsage(message.result, {
          home, settingsPath, resultPath, policyPath: options.policyPath,
        });
        if (publication !== 'stale') {
          clearRuleUsageIncomplete(incompletePath, resultFingerprint);
          if (resultFingerprint !== fingerprint) clearRuleUsageIncomplete(incompletePath, fingerprint);
        }
        settle(resolve, message.result, publication);
      } catch (error) {
        rejectNow(error, error?.code === 'RULE_USAGE_INCOMPLETE' ? 'incomplete' : 'publication-error', resultFingerprint);
      }
    });
    worker.once('error', (error) => rejectNow(error, 'worker-error'));
    worker.once('exit', (code) => rejectNow(
      new Error(`the rule-usage thread exited ${code} without an answer`), 'worker-error'));
    terminate = () => {
      rejectNow(new Error('the rule-usage thread was terminated'), 'terminated');
      stopWorker();
    };
  });
  return {
    started: true,
    promise,
    terminate,
    get outcome() { return outcome; },
  };
}

// The thread's half.
const { isMainThread, workerData } = require('node:worker_threads');
if (!isMainThread && workerData && workerData[TASK]) {
  const { parentPort } = require('node:worker_threads');
  let message;
  let policyFingerprint = null;
  try {
    const inputs = readRuleUsageInputs(workerData[TASK]);
    policyFingerprint = ruleUsageFingerprint(inputs);
    message = { result: countRuleUsageFromInputs(workerData[TASK], inputs) };
  } catch (error) {
    message = { error: String((error && error.message) || error), policyFingerprint };
  }
  parentPort.postMessage(message);
}

module.exports = {
  ruleKey, allowFingerprint, ruleUsageFingerprint, currentRuleUsageFingerprint,
  trackedRule, probesFor, createRuleIndex, creditsFor,
  analyzeRuleUsage, countRuleUsage, countOffThread, summarizeRuleUsage, usesOf,
  freshRuleUsage, matchingRuleUsageIncomplete, activeRuleUsageIncomplete,
  ruleUsagePath, ruleUsageIncompletePath,
};
