'use strict';

// The 2026-12-03 failure on real threads. An Auto Learn worker took the shared policy
// lock, was ended without running its `finally`, and left a lock naming the extension
// host's pid. src/policy-lock.js never reclaims a lock whose pid answers, so every scan,
// the wildcarding pass and local drain were refused for about 20 hours, until the window
// closed. test/auto-learn-worker-runner.test.js covers the runner's logic with fake
// workers; this file shows the two facts fakes cannot: a real worker thread writes the
// HOST's pid into the lock, and terminate() and process.exit() skip `finally`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAutoLearnWorkerRunner } = require('../vscode-extension/autoLearnWorkerRunner');
const { createPolicyLock, releaseLockOwnedBy, POLICY_LOCK_CODE } = require('../src/policy-lock');

const FIXTURE = path.join(__dirname, 'fixtures', 'policy-lock-holder-worker.js');
const TEST_TIMEOUT = { timeout: 30000 };

function tempLock(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acolyte-orphaned-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'auto-learn-policy.lock');
}

async function until(predicate, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

function readLock(lockPath) {
  try { return JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { return null; }
}

// What every other writer sees. Busy is the failure this file exists for.
function canTakeLock(lockPath) {
  try {
    createPolicyLock({ lockPath }).locked(() => {});
    return 'free';
  } catch (error) {
    return error.code === POLICY_LOCK_CODE ? 'busy' : `error: ${error.message}`;
  }
}

function runnerFor(lockPath, ending, extra = {}) {
  const reports = [];
  const runner = createAutoLearnWorkerRunner({
    workerPath: FIXTURE,
    optionsProvider: () => ({ lockPath, ending }),
    // Production wiring, against a temporary path: vscode-extension/extension.js passes
    // `(owner) => releaseLockOwnedBy(POLICY_LOCK_PATH, owner)`.
    releaseLock: (owner) => releaseLockOwnedBy(lockPath, owner),
    onAbandonedLock: (info) => reports.push(info),
    ...extra,
  });
  return { runner, reports };
}

test('a worker reaped past its deadline does not leave the policy lock behind', TEST_TIMEOUT, async (t) => {
  const lockPath = tempLock(t);
  // The deadline runs from the moment the Worker is constructed, so it has to outlast the
  // thread's own start-up. 400 ms did on a desktop and did not on CI's Windows Node 24 leg
  // (2026-12-04): the thread was reaped before it reached the lock, and the precondition
  // below failed. 3 s leaves start-up out of the race.
  const { runner, reports } = runnerFor(lockPath, 'spin', { timeoutMs: 3000, reapGraceMs: 300 });
  t.after(() => runner.deactivate());

  const job = runner.run('scan');
  // PRECONDITION, the mechanism itself: the thread holds the lock under THIS process's
  // pid, so no other writer can tell it from a live scan.
  assert.ok(await until(() => readLock(lockPath) !== null, 2500), 'precondition: the worker took the lock');
  assert.equal(readLock(lockPath).pid, process.pid, 'a worker thread writes its host\'s pid');
  assert.equal(canTakeLock(lockPath), 'busy', 'precondition: while it runs, everyone else is refused');

  await assert.rejects(job, /did not answer within 3000ms/);
  assert.equal(canTakeLock(lockPath), 'busy', 'at the deadline the thread may still be writing, so it keeps the lock');

  // MUTATION: drop the releaseAbandonedLock call from the runner's 'exit' handler. The
  // reaped thread's lock stays, naming a pid that answers, and this stays 'busy' for good.
  assert.ok(await until(() => !fs.existsSync(lockPath), 15000),
    'witness:lock-release -- the reaped thread is gone and its lock is still there, naming '
    + `pid ${readLock(lockPath)?.pid}: every later scan reads "mid-scan" until the window closes`);
  assert.equal(canTakeLock(lockPath), 'free');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].released, true);
  assert.equal(reports[0].timedOut, true);
});

test('a worker that exits inside the lock does not leave it behind', TEST_TIMEOUT, async (t) => {
  const lockPath = tempLock(t);
  const { runner, reports } = runnerFor(lockPath, 'exit', { timeoutMs: 15000 });
  t.after(() => runner.deactivate());

  await assert.rejects(runner.run('scan'), /exited with code 7 without a result message/);
  // MUTATION: as above. process.exit() ends the thread without unwinding its `finally`.
  assert.equal(fs.existsSync(lockPath), false,
    'witness:lock-release -- the thread exited holding the lock and the lock is still there');
  assert.equal(canTakeLock(lockPath), 'free');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].exitCode, 7);
  assert.equal(reports[0].answered, false);
});

test('CONTROL: without a releaseLock, the same exit leaves the lock behind', TEST_TIMEOUT, async (t) => {
  // The failure as it shipped in 1.10.2, reproduced. Without it, the two tests above could
  // pass because the fixture never really orphaned anything.
  const lockPath = tempLock(t);
  const runner = createAutoLearnWorkerRunner({
    workerPath: FIXTURE,
    // No runner token, so the fixture's lock takes a random owner, as the manager's did.
    optionsProvider: () => ({ lockPath, ending: 'exit' }),
    timeoutMs: 15000,
  });
  t.after(() => runner.deactivate());

  await assert.rejects(runner.run('scan'), /exited with code 7/);
  assert.equal(readLock(lockPath)?.pid, process.pid, 'the orphan names this live process');
  assert.equal(canTakeLock(lockPath), 'busy', 'and nothing will reclaim it while this process lives');
});

test('a worker that leaves through its own finally is not reported', TEST_TIMEOUT, async (t) => {
  const lockPath = tempLock(t);
  const reports = [];
  // Hold for 50 ms only, then release normally and answer.
  const quick = createAutoLearnWorkerRunner({
    workerPath: FIXTURE,
    optionsProvider: () => ({ lockPath, ending: 'spin', holdMs: 50 }),
    releaseLock: (owner) => releaseLockOwnedBy(lockPath, owner),
    onAbandonedLock: (info) => reports.push(info),
    timeoutMs: 15000,
  });
  t.after(() => quick.deactivate());
  assert.equal(await quick.run('scan'), 'released by its own finally');
  assert.ok(await until(() => quick.stats().workers === 0), 'precondition: the thread has exited');
  assert.deepEqual(reports, [], 'a lock released by its holder is not an abandoned one');
  assert.equal(canTakeLock(lockPath), 'free');
});
