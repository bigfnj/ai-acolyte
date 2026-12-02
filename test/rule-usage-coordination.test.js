'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { fork } = require('node:child_process');
const { Worker } = require('node:worker_threads');

const {
  allowFingerprint, ruleUsageFingerprint, currentRuleUsageFingerprint, ruleKey, countOffThread, freshRuleUsage,
  summarizeRuleUsage, usesOf,
  ruleUsagePath, ruleUsageIncompletePath,
} = require('../src/rule-usage');

const WORKER = path.join(__dirname, 'fixtures', 'rule-usage-worker.js');
const WINDOW = path.join(__dirname, 'fixtures', 'rule-usage-window.js');
const ruleUsageLockPath = (home) => path.join(home, '.claude', 'wildcarding', 'rule-usage.lock');

class FixtureWorker extends Worker {
  constructor(_file, options) { super(WORKER, options); }
}

function tempHome(t, allow = ['Bash(git *)']) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acolyte-rule-window-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow } }));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function resultFor(allow, overrides = {}) {
  const rules = Object.fromEntries(allow.map((rule) => [ruleKey(rule), { uses: 1, lastUsedAt: null }]));
  return {
    version: 1,
    computedAt: '2026-12-01T12:00:00.000Z',
    since: '2026-10-01T00:00:00.000Z',
    files: 1,
    calls: 1,
    errors: 0,
    unreadable: 0,
    allowFingerprint: allowFingerprint(allow),
    policyFingerprint: ruleUsageFingerprint({ allow }),
    rules,
    managedPolicy: 'absent',
    ...overrides,
  };
}

function save(home, result) {
  const file = ruleUsagePath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(result)}\n`);
  return file;
}

async function waitForDeadPid(pid) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') return;
      if (error.code !== 'EPERM') throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`process ${pid} still answers after exit`);
}

function fixtureCount(home, result, options = {}) {
  return countOffThread({ home, force: true, ...options }, {
    Worker: FixtureWorker,
    workerData: { mode: 'result', result, delayMs: options.delayMs },
  });
}

test('post-acquire freshness suppresses duplicate automatic work, while Count now bypasses freshness', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const cached = resultFor(allow);
  save(home, cached);

  const automatic = countOffThread({ home, force: false, nowMs: Date.parse('2026-12-01T12:01:00Z') });
  assert.equal(automatic.started, false);
  assert.equal(automatic.reason, 'fresh');

  const manual = fixtureCount(home, { ...cached, computedAt: '2026-12-01T12:02:00.000Z' });
  assert.equal(manual.started, true, 'Count now ignores freshness after it owns the recount lease');
  await manual.promise;
  assert.equal(manual.outcome, 'published');
});

test('future, malformed, and incomplete caches are never fresh or authoritative', () => {
  const allow = ['Bash(git *)'];
  const fingerprint = ruleUsageFingerprint({ allow });
  const now = Date.parse('2026-12-01T12:00:00Z');
  const valid = resultFor(allow, { computedAt: '2026-12-01T11:59:00.000Z' });
  assert.equal(freshRuleUsage(valid, fingerprint, { now }), true);

  const future = { ...valid, computedAt: '2026-12-01T12:00:00.001Z' };
  assert.equal(freshRuleUsage(future, fingerprint, { now }), false);
  assert.equal(summarizeRuleUsage(allow, future, { now }).counted, false);
  assert.equal(usesOf(allow[0], future, { now }), null);

  const malformed = { ...valid, rules: { [ruleKey(allow[0])]: { uses: -1, lastUsedAt: null } } };
  assert.equal(freshRuleUsage(malformed, fingerprint, { now }), false);
  assert.equal(summarizeRuleUsage(allow, malformed, { now }).counted, false);

  const incomplete = { ...valid, errors: 1 };
  assert.equal(freshRuleUsage(incomplete, fingerprint, { now }), false);
  assert.equal(summarizeRuleUsage(allow, incomplete, { now }).counted, false);
  assert.equal(usesOf(allow[0], incomplete, { now }), null);
  const unknownCompleteness = { ...valid };
  delete unknownCompleteness.unreadable;
  assert.equal(freshRuleUsage(unknownCompleteness, fingerprint, { now }), false);
  assert.equal(summarizeRuleUsage(allow, unknownCompleteness, { now }).counted, false);
  assert.equal(usesOf(allow[0], unknownCompleteness, { now }), null);
});

test('policy identity keeps user and managed blocker buckets distinct', () => {
  const allow = ['Read'];
  const rule = 'Read(//server/**)';
  assert.notEqual(
    ruleUsageFingerprint({ allow, ask: [rule] }),
    ruleUsageFingerprint({ allow, managedAsk: [rule] }),
    'moving identical file-rule text into managed policy can change the recorded managed verdict');
  assert.notEqual(
    ruleUsageFingerprint({ allow, deny: [rule] }),
    ruleUsageFingerprint({ allow, ask: [rule] }),
    'each live policy bucket stays explicit in the saved input identity');
});

test('a guarded writer fingerprints its exact settings snapshot plus live managed blockers', (t) => {
  const diskAllow = ['Bash(disk *)'];
  const home = tempHome(t, diskAllow);
  const policyPath = path.join(home, '.claude', 'remote-settings.json');
  const snapshot = { permissions: {
    allow: ['Bash(snapshot *)'], deny: ['Bash(denied *)'], ask: ['Bash(asked *)'],
  } };
  const managedDeny = ['Bash(managed-denied *)'];
  const managedAsk = ['Bash(managed-asked *)'];
  fs.writeFileSync(policyPath, JSON.stringify({ permissions: { deny: managedDeny, ask: managedAsk } }));

  const actual = currentRuleUsageFingerprint({
    home, settingsPath: path.join(home, '.claude', 'settings.json'), policyPath, settings: snapshot,
  });
  assert.equal(actual, ruleUsageFingerprint({
    allow: snapshot.permissions.allow,
    deny: snapshot.permissions.deny,
    ask: snapshot.permissions.ask,
    managedDeny,
    managedAsk,
  }));
  assert.notEqual(actual, ruleUsageFingerprint({ allow: diskAllow, managedDeny, managedAsk }),
    'the guarded decision reread settings instead of fingerprinting the transform snapshot');
});

test('per-row use lookups validate only the requested record', () => {
  const allow = ['Bash(git *)'];
  const saved = resultFor(allow, { computedAt: new Date(Date.now() - 1000).toISOString() });
  saved.rules = new Proxy(saved.rules, {
    ownKeys() { throw new Error('a per-row lookup enumerated the whole cache'); },
  });
  assert.equal(usesOf(allow[0], saved), 1);
});

test('one independent window excludes automatic and manual recounts, then releases on teardown', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const child = fork(WINDOW, [home], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  let exited = false;
  child.once('exit', () => { exited = true; });
  t.after(() => { if (!exited) child.kill(); });

  const [ready] = await once(child, 'message');
  assert.deepEqual(ready, { started: true });
  assert.ok(fs.existsSync(ruleUsageLockPath(home)), 'the other process owns the dedicated recount lease');

  const automatic = countOffThread({ home, force: false });
  const manual = countOffThread({ home, force: true });
  assert.deepEqual([automatic.started, automatic.reason], [false, 'busy']);
  assert.deepEqual([manual.started, manual.reason], [false, 'busy'],
    'Count now bypasses freshness, not cross-window exclusion');

  child.send('close');
  await once(child, 'exit');
  assert.equal(fs.existsSync(ruleUsageLockPath(home)), false, 'worker termination in the other host released its lease');

  const after = fixtureCount(home, resultFor(allow));
  assert.equal(after.started, true);
  await after.promise;
  assert.equal(after.outcome, 'published');
});

test('a count recovers a day-old lease naming a live or unprobeable pid', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const lock = ruleUsageLockPath(home);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (const probe of ['live', 'unprobeable']) {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, owner: 'abandoned' }));
    const yesterday = new Date(Date.now() - 86400000);
    fs.utimesSync(lock, yesterday, yesterday);
    if (probe === 'unprobeable') {
      t.mock.method(process, 'kill', () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    }
    const job = fixtureCount(home, resultFor(allow));
    assert.ok(job.started, probe);
    await job.promise;
    assert.equal(job.outcome, 'published');
  }
});

test('a count keeps its lease alive and a displaced worker cannot publish under its successor', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const lock = ruleUsageLockPath(home);
  const workers = [];
  class WaitingWorker extends EventEmitter {
    constructor() { super(); workers.push(this); }
    terminate() { return Promise.resolve(0); }
  }
  const callbacks = new Map();
  const schedule = global.setInterval;
  const cancel = global.clearInterval;
  t.mock.method(global, 'setInterval', (fn, delay) => {
    const handle = schedule(fn, delay);
    callbacks.set(handle, fn);
    return handle;
  });
  t.mock.method(global, 'clearInterval', (handle) => { callbacks.delete(handle); cancel(handle); });
  const start = () => countOffThread({ home, force: true }, { Worker: WaitingWorker });
  const first = start();
  t.after(() => first.terminate());
  first.promise.catch(() => {});
  assert.equal(callbacks.size, 1);
  const old = new Date(Date.now() - 86400000);
  fs.utimesSync(lock, old, old);
  [...callbacks.values()][0]();
  assert.ok(fs.statSync(lock).mtimeMs > old.getTime() + 60000, 'a live worker renewed its own lease');
  assert.equal(start().reason, 'busy');
  fs.utimesSync(lock, old, old);
  const second = start();
  t.after(() => second.terminate());
  second.promise.catch(() => {});
  assert.ok(second.started);
  workers[0].emit('message', { result: resultFor(allow) });
  await first.promise;
  assert.equal(first.outcome, 'lease-lost');
  assert.equal(callbacks.size, 1);
  assert.equal(fs.existsSync(ruleUsagePath(home)), false);
  assert.ok(fs.existsSync(lock), 'retired host cannot release the replacement lease');
  workers[1].emit('message', { result: resultFor(allow) });
  await second.promise;
  assert.equal(second.outcome, 'published');
  assert.equal(callbacks.size, 0);
});

test('the rule usage cache read and atomic publication both occur while the lease is held', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const file = ruleUsagePath(home), lock = ruleUsageLockPath(home);
  const heldDuringReads = [], heldDuringWrites = [];
  const read = fs.readFileSync, rename = fs.renameSync;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === file) heldDuringReads.push(fs.existsSync(lock));
    return read(target, ...args);
  });
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (dest === file) heldDuringWrites.push(fs.existsSync(lock));
    return rename(src, dest);
  });
  const job = fixtureCount(home, resultFor(allow), { force: false });
  await job.promise;
  assert.ok(heldDuringReads.length > 0 && heldDuringReads.every(Boolean));
  assert.deepEqual(heldDuringWrites, [true]);
  assert.equal(fs.existsSync(lock), false);
});

test('a lease left by a crashed independent host is reclaimed by the next window', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const child = fork(WINDOW, [home], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  let exited = false;
  child.once('exit', () => { exited = true; });
  t.after(() => { if (!exited) child.kill(); });
  const [ready] = await once(child, 'message');
  assert.equal(ready.started, true);
  const childPid = child.pid;
  const closed = once(child, 'close');
  child.kill();
  await closed;
  await waitForDeadPid(childPid);
  assert.ok(fs.existsSync(ruleUsageLockPath(home)), 'the crashed host could not run its release path');

  const recovered = fixtureCount(home, resultFor(allow));
  assert.equal(recovered.started, true, 'the dead pid was reclaimed instead of stranding recounts');
  await recovered.promise;
  assert.equal(recovered.outcome, 'published');
});

test('allow-list changes and newer complete results cannot be overwritten by a late worker', async (t) => {
  const oldAllow = ['Bash(git *)'];
  const newAllow = ['Bash(git *)', 'Bash(npm *)'];
  const home = tempHome(t, oldAllow);
  const existing = resultFor(oldAllow, { computedAt: '2026-12-01T11:00:00.000Z' });
  const file = save(home, existing);
  const before = fs.readFileSync(file, 'utf8');

  const stale = fixtureCount(home, resultFor(oldAllow, { computedAt: '2026-12-01T12:00:00.000Z' }), { delayMs: 50 });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: newAllow } }));
  await stale.promise;
  assert.equal(stale.outcome, 'stale');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'an answer for the previous allow fingerprint was discarded');

  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: oldAllow } }));
  const newer = resultFor(oldAllow, { computedAt: '2026-12-01T13:00:00.000Z' });
  save(home, newer);
  const newerText = fs.readFileSync(file, 'utf8');
  const late = fixtureCount(home, resultFor(oldAllow, { computedAt: '2026-12-01T12:30:00.000Z' }));
  await late.promise;
  assert.equal(late.outcome, 'superseded');
  assert.equal(fs.readFileSync(file, 'utf8'), newerText);
});

test('a blocker change makes a cache stale and discards a late answer for the unchanged allow list', async (t) => {
  const allow = ['Bash(git *)'];
  const ask = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const settings = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow, ask } }));
  const blocked = resultFor(allow, { policyFingerprint: ruleUsageFingerprint({ allow, ask }) });
  save(home, blocked);

  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow, ask: [] } }));
  const replacement = resultFor(allow, {
    computedAt: new Date(Date.now() - 1000).toISOString(),
    policyFingerprint: ruleUsageFingerprint({ allow }),
  });
  const automatic = fixtureCount(home, replacement, { force: false });
  assert.equal(automatic.started, true,
    'removing a blocker must invalidate a fresh cache even though the allow list is unchanged');
  await automatic.promise;
  assert.equal(automatic.outcome, 'published');

  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow, ask } }));
  const late = fixtureCount(home, blocked, { delayMs: 50 });
  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow, ask: [] } }));
  await late.promise;
  assert.equal(late.outcome, 'stale',
    'an answer computed under a removed blocker must not publish zero use for the live policy');
  assert.equal(JSON.parse(fs.readFileSync(ruleUsagePath(home), 'utf8')).policyFingerprint,
    replacement.policyFingerprint, 'the last complete answer for the live policy was preserved');
});

test('an incomplete answer preserves the complete cache, and a future cache is repairable', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const complete = resultFor(allow, { computedAt: '2026-12-01T10:00:00.000Z' });
  const file = save(home, complete);
  const before = fs.readFileSync(file, 'utf8');
  const incomplete = fixtureCount(home, resultFor(allow, {
    computedAt: '2026-12-01T11:00:00.000Z', errors: 1,
  }));
  await assert.rejects(incomplete.promise, (error) => error.code === 'RULE_USAGE_INCOMPLETE');
  assert.equal(incomplete.outcome, 'incomplete');
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  const future = resultFor(allow, { computedAt: '2099-01-01T00:00:00.000Z' });
  save(home, future);
  const replacement = resultFor(allow, { computedAt: new Date(Date.now() - 1000).toISOString() });
  const repaired = fixtureCount(home, replacement);
  await repaired.promise;
  assert.equal(repaired.outcome, 'published', 'a future timestamp is invalid, not a permanent superseding result');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).computedAt, replacement.computedAt);
});

test('worker crash and termination both release the host-owned lease', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const crash = countOffThread({ home, force: true }, {
    Worker: FixtureWorker,
    workerData: { mode: 'crash' },
  });
  await assert.rejects(crash.promise, /fixture rule-usage worker crashed/);
  assert.equal(fs.existsSync(ruleUsageLockPath(home)), false);

  const waiting = countOffThread({ home, force: true }, {
    Worker: FixtureWorker,
    workerData: { mode: 'wait' },
  });
  waiting.terminate();
  await assert.rejects(waiting.promise, /terminat/i);
  assert.equal(waiting.outcome, 'terminated');
  assert.equal(fs.existsSync(ruleUsageLockPath(home)), false);

  const recovered = fixtureCount(home, resultFor(allow));
  await recovered.promise;
  assert.equal(recovered.outcome, 'published');
});

test('an incomplete pass backs off all windows for a day, while Count now can repair it immediately', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const now = Date.now();
  const options = { nowMs: now, policyPath: path.join(home, 'managed.json') };
  const valid = resultFor(allow, { computedAt: new Date(now - 1000).toISOString() });
  const file = save(home, valid);
  const failed = fixtureCount(home, { ...valid, unreadable: 1 }, options);
  await assert.rejects(failed.promise, { code: 'RULE_USAGE_INCOMPLETE' });
  const blocked = countOffThread({ home, ...options, nowMs: now + 23 * 3600000 });
  assert.deepEqual([blocked.started, blocked.reason], [false, 'incomplete-backoff']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), valid);
  const retry = fixtureCount(home, valid, options);
  await retry.promise;
  assert.equal(retry.outcome, 'published');
  assert.equal(countOffThread({ home, ...options }).reason, 'fresh');
});

test('an incomplete result marks the policy the worker read, not the host preflight policy', async (t) => {
  const before = ['Bash(git *)'];
  const workerAllow = ['Bash(npm *)'];
  const home = tempHome(t, before);
  const settings = path.join(home, '.claude', 'settings.json');
  const workerResult = resultFor(workerAllow, {
    computedAt: new Date(Date.now() - 1000).toISOString(), errors: 1,
  });
  const failed = fixtureCount(home, workerResult, { delayMs: 50 });
  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow: workerAllow } }));
  await assert.rejects(failed.promise, { code: 'RULE_USAGE_INCOMPLETE' });
  const marker = JSON.parse(fs.readFileSync(ruleUsageIncompletePath(home), 'utf8'));
  assert.equal(marker.policyFingerprint, workerResult.policyFingerprint);
  assert.notEqual(marker.policyFingerprint, ruleUsageFingerprint({ allow: before }));
});

test('a known worker failure for an old policy preserves the live policy marker and reports stale', async (t) => {
  const before = ['Bash(git *)'];
  const live = ['Bash(npm *)'];
  const home = tempHome(t, before);
  const settings = path.join(home, '.claude', 'settings.json');
  const failed = countOffThread({ home, force: true }, {
    Worker: FixtureWorker,
    workerData: { mode: 'error', delayMs: 50, error: 'failed after reading old policy',
      policyFingerprint: ruleUsageFingerprint({ allow: before }) },
  });
  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow: live } }));
  const markerPath = ruleUsageIncompletePath(home);
  const liveMarker = { version: 1, policyFingerprint: ruleUsageFingerprint({ allow: live }),
    failedAt: new Date().toISOString(), reason: 'incomplete' };
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, `${JSON.stringify(liveMarker)}\n`);
  await failed.promise;
  assert.equal(failed.outcome, 'stale');
  assert.deepEqual(JSON.parse(fs.readFileSync(markerPath, 'utf8')), liveMarker,
    'an old-policy failure cannot replace the live policy shared marker');
});

test('worker exceptions use worker-provided identity, while unknown crashes poison no policy', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const identified = countOffThread({ home, force: true }, {
    Worker: FixtureWorker,
    workerData: { mode: 'error', error: 'failed after reading policy',
      policyFingerprint: ruleUsageFingerprint({ allow }) },
  });
  await assert.rejects(identified.promise, /failed after reading policy/);
  assert.equal(JSON.parse(fs.readFileSync(ruleUsageIncompletePath(home), 'utf8')).policyFingerprint,
    ruleUsageFingerprint({ allow }));
  fs.unlinkSync(ruleUsageIncompletePath(home));

  const unknown = countOffThread({ home, force: true }, {
    Worker: FixtureWorker,
    workerData: { mode: 'crash' },
  });
  await assert.rejects(unknown.promise, /fixture rule-usage worker crashed/);
  assert.equal(fs.existsSync(ruleUsageIncompletePath(home)), false,
    'a crash before the worker reports its policy cannot suppress an unrelated cache');
});

test('the production worker reports policy identity for an error after reading its inputs', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const failed = countOffThread({ home, force: true });
  await assert.rejects(failed.promise, /Transcript inventory is incomplete/);
  assert.equal(JSON.parse(fs.readFileSync(ruleUsageIncompletePath(home), 'utf8')).policyFingerprint,
    ruleUsageFingerprint({ allow }));
});

test('a successful publication clears a marker for the worker policy after a preflight policy change', async (t) => {
  const before = ['Bash(git *)'];
  const workerAllow = ['Bash(npm *)'];
  const home = tempHome(t, before);
  const settings = path.join(home, '.claude', 'settings.json');
  const workerResult = resultFor(workerAllow, { computedAt: new Date(Date.now() - 1000).toISOString() });
  const count = fixtureCount(home, workerResult, { delayMs: 50 });
  fs.writeFileSync(settings, JSON.stringify({ permissions: { allow: workerAllow } }));
  const markerPath = ruleUsageIncompletePath(home);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, `${JSON.stringify({ version: 1,
    policyFingerprint: workerResult.policyFingerprint,
    failedAt: new Date(Date.now() - 2000).toISOString(), reason: 'incomplete' })}\n`);
  await count.promise;
  assert.equal(count.outcome, 'published');
  assert.equal(fs.existsSync(markerPath), false);
});

test('an expired failed count retries even with an older fresh success, and policy edits bypass the old failure', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const now = Date.now();
  const options = { nowMs: now, policyPath: path.join(home, 'managed.json') };
  const valid = resultFor(allow, { computedAt: new Date(now - 1000).toISOString() });
  save(home, valid);
  const fail = () => fixtureCount(home, { ...valid, errors: 1 }, options);
  await assert.rejects(fail().promise, { code: 'RULE_USAGE_INCOMPLETE' });
  const expired = fixtureCount(home, valid, {
    ...options, force: false, nowMs: now + 24 * 3600000, maxAgeMs: 7 * 86400000,
  });
  assert.ok(expired.started);
  await expired.promise;
  await assert.rejects(fail().promise, { code: 'RULE_USAGE_INCOMPLETE' });
  const ask = ['Bash(git *)'];
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow, ask } }));
  const newPolicy = fixtureCount(home, { ...valid, policyFingerprint: ruleUsageFingerprint({ allow, ask }) },
    { ...options, force: false });
  assert.ok(newPolicy.started);
  await newPolicy.promise;
  assert.equal(newPolicy.outcome, 'published');
});

test('a queued worker answer after terminate cannot publish without the lease', async (t) => {
  const allow = ['Bash(git *)'];
  const home = tempHome(t, allow);
  const candidate = resultFor(allow, { computedAt: new Date(Date.now() - 1000).toISOString() });

  class QueuedAnswerWorker extends EventEmitter {
    terminate() {
      queueMicrotask(() => this.emit('message', { result: candidate }));
      return Promise.resolve(0);
    }
  }

  const count = countOffThread({ home, force: true }, { Worker: QueuedAnswerWorker });
  count.terminate();
  await assert.rejects(count.promise, /terminat/i);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fs.existsSync(ruleUsagePath(home)), false,
    'the queued answer was ignored after terminate released ownership');
  assert.equal(fs.existsSync(ruleUsageLockPath(home)), false);
});
