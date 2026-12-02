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
  allowFingerprint, ruleKey, countOffThread, freshRuleUsage, summarizeRuleUsage, usesOf,
  ruleUsagePath,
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
  const fingerprint = allowFingerprint(allow);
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
