'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createAutoLearnWorkerRunner } = require('../vscode-extension/autoLearnWorkerRunner');

class FakeWorker extends EventEmitter {
  constructor(start) {
    super();
    this.start = start;
    queueMicrotask(() => start(this));
  }

  terminate() {
    this.emit('exit', 1);
    return Promise.resolve(1);
  }
}

// A thread that emits none of the three events execute() used to settle on. The
// real one is a worker blocked inside a synchronous fs call — statSync against a
// dead network mount — which posts no message, throws no error and does not
// exit. `terminated` records whether anything ever reaped it.
class SilentWorker extends EventEmitter {
  constructor() {
    super();
    this.terminated = false;
  }

  terminate() {
    this.terminated = true;
    this.emit('exit', 1);
    return Promise.resolve(1);
  }
}

// node:test has no default per-test timeout, so a regression that restores the
// unbounded wait would HANG the runner rather than fail it — no name, no
// assertion, nothing to read. Same reasoning as extension-lifecycle-async.js.
const TEST_TIMEOUT = { timeout: 15000 };

// Every assertion below is about a promise SETTLING, so awaiting it directly
// would turn a regression into the file-level timeout — a cancelled test with no
// message. This bounds the wait itself and hands back a string to assert on, so
// removing the deadline fails by name at the line that cares.
async function outcomeWithin(promise, ms = 2000) {
  return Promise.race([
    promise.then((value) => `resolved: ${JSON.stringify(value)}`, (error) => String(error?.message || error)),
    new Promise((resolve) => setTimeout(() => resolve(`still pending after ${ms}ms`), ms)),
  ]);
}

test('zero exit without a worker message is rejected', async () => {
  const runner = createAutoLearnWorkerRunner({
    workerPath: 'worker.js',
    workerFactory: () => new FakeWorker((worker) => worker.emit('exit', 0)),
  });
  await assert.rejects(runner.run('scan'), /code 0 without a result message/);
  await runner.deactivate();
});

test('worker mutations are serialized and invalidate after each result', async () => {
  let active = 0;
  let maximum = 0;
  const mutations = [];
  const runner = createAutoLearnWorkerRunner({
    workerPath: 'worker.js',
    optionsProvider: () => ({ mode: 'recommend' }),
    onMutation: (operation) => mutations.push(operation),
    workerFactory: (_filename, workerOptions) => new FakeWorker((worker) => {
      active += 1;
      maximum = Math.max(maximum, active);
      setImmediate(() => {
        active -= 1;
        worker.emit('message', { ok: true, result: workerOptions.workerData.operation });
        worker.emit('exit', 0);
      });
    }),
  });

  const results = await Promise.all([
    runner.run('scan'), runner.run('apply'), runner.run('undo'),
  ]);
  assert.deepEqual(results, ['scan', 'apply', 'undo']);
  assert.equal(maximum, 1);
  assert.deepEqual(mutations, ['scan', 'apply', 'undo']);
  await runner.deactivate();
});

test('deactivation drains active work before terminating a post-result lingering worker', async () => {
  let release;
  let terminated = false;
  const runner = createAutoLearnWorkerRunner({
    workerPath: 'worker.js',
    workerFactory: () => new FakeWorker((worker) => {
      release = () => worker.emit('message', { ok: true, result: 'finished' });
      worker.terminate = () => {
        terminated = true;
        worker.emit('exit', 0);
        return Promise.resolve(0);
      };
    }),
  });

  const job = runner.run('apply');
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = runner.deactivate();
  assert.equal(runner.stats().deactivating, true);
  await assert.rejects(runner.run('scan'), /deactivating/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(terminated, false, 'active policy work must not be interrupted');
  release();
  assert.equal(await job, 'finished');
  await stopping;
  assert.equal(terminated, true);
  assert.deepEqual(runner.stats(), { deactivating: true, jobs: 0, workers: 0 });
});

test('deactivation prevents an already queued operation from spawning another worker', async () => {
  let workersCreated = 0;
  let release;
  const runner = createAutoLearnWorkerRunner({
    workerPath: 'worker.js',
    workerFactory: () => {
      workersCreated += 1;
      return new FakeWorker((worker) => {
        release = () => worker.emit('message', { ok: true, result: 'finished' });
        worker.terminate = () => {
          worker.emit('exit', 0);
          return Promise.resolve(0);
        };
      });
    },
  });

  const active = runner.run('scan');
  const queued = runner.run('apply');
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = runner.deactivate();
  release();
  assert.equal(await active, 'finished');
  await assert.rejects(queued, /deactivating/);
  await stopping;
  assert.equal(workersCreated, 1);
});

// ── the deadline ───────────────────────────────────────────────────────────────
//
// execute() settled on 'message', 'error' and 'exit' and had no deadline, so a
// thread that emits none of them wedged its job promise permanently. These three
// pin the three consequences that followed, and each one fails with the deadline
// removed — the whole `if (timeoutMs > 0)` block in
// vscode-extension/autoLearnWorkerRunner.js — rather than merely hanging.

test('a worker that never answers is failed on the deadline, not waited on forever',
  TEST_TIMEOUT, async () => {
    const worker = new SilentWorker();
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: 60,
      workerFactory: () => worker,
    });

    const outcome = await outcomeWithin(runner.run('scan'));
    assert.match(outcome, /did not answer within 60ms/,
      `a wedged worker never settled its job, so the caller waited for the life of the `
      + `window — got "${outcome}"`);
    // Still live and still tracked: the deadline is deliberately not a kill. A
    // worker may be between two policy writes, and deactivate()'s drain-then-
    // terminate order exists so JS rollback survives.
    assert.equal(worker.terminated, false,
      'the deadline terminated a worker that may be mid-apply, losing its rollback');
    assert.equal(runner.stats().workers, 1, 'the timed-out worker must stay reapable');
    await runner.deactivate();
  });

test('a wedged job releases the queue instead of blocking every later operation',
  TEST_TIMEOUT, async () => {
    // run() chains on `queue`, so an unsettled job is not one broken scan: it is
    // every subsequent scan, apply and undo, for the life of the window.
    const built = [];
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: 60,
      workerFactory: (_filename, workerOptions) => {
        const operation = workerOptions.workerData.operation;
        if (operation === 'scan') {
          const wedged = new SilentWorker();
          built.push(wedged);
          return wedged;
        }
        const worker = new FakeWorker((w) => {
          w.emit('message', { ok: true, result: operation });
          w.emit('exit', 0);
        });
        built.push(worker);
        return worker;
      },
    });

    const wedged = runner.run('scan');
    const behind = runner.run('apply');
    assert.match(await outcomeWithin(wedged), /did not answer/);
    const queued = await outcomeWithin(behind);
    assert.equal(queued, 'resolved: "apply"',
      `the operation queued behind a wedged worker never ran — got "${queued}"`);
    assert.equal(built.length, 2, 'precondition: both operations reached the factory');
    await runner.deactivate();
  });

test('deactivate() completes and reaps a worker that wedged mid-job', TEST_TIMEOUT, async () => {
  // The leak. The drain is Promise.allSettled over the job promises, so an
  // unsettled job left deactivate() pending forever: context.subscriptions never
  // drained and the terminate pass after the drain never ran — one live thread
  // per reload. The deadline turns the job into a settled failure, which is all
  // the drain needs; the ORDER is untouched.
  const worker = new SilentWorker();
  const runner = createAutoLearnWorkerRunner({
    workerPath: 'worker.js',
    timeoutMs: 60,
    workerFactory: () => worker,
  });

  const wedged = runner.run('scan');
  // Not awaited to completion first: with no deadline this never settles, and
  // the point of the test is what teardown does about that.
  await outcomeWithin(wedged, 300);

  const drained = await outcomeWithin(runner.deactivate(), 3000);
  assert.equal(drained, 'resolved: undefined',
    `deactivate() never resolved: the drain waits on a job that cannot settle — got "${drained}"`);
  assert.equal(worker.terminated, true,
    'the wedged thread outlived the extension host — one more live worker per reload');
  assert.deepEqual(runner.stats(), { deactivating: true, jobs: 0, workers: 0 });
});

test('the deadline is overridable, including off', TEST_TIMEOUT, async () => {
  // 0 disables it, which is what attaching a debugger to the worker needs, and
  // is also the proof that the 300000 ms default is a value and not a constant
  // baked into the settle path.
  const worker = new SilentWorker();
  const runner = createAutoLearnWorkerRunner({
    workerPath: 'worker.js',
    timeoutMs: 0,
    workerFactory: () => worker,
  });

  const job = runner.run('scan');
  let settled = false;
  job.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(settled, false, 'timeoutMs: 0 must mean no deadline');

  worker.emit('message', { ok: true, result: 'late' });
  worker.emit('exit', 0);
  assert.equal(await job, 'late');
  await runner.deactivate();
});

test('the environment can override the deadline when no option is passed',
  TEST_TIMEOUT, async () => {
    const previous = process.env.PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS;
    process.env.PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS = '60';
    try {
      const runner = createAutoLearnWorkerRunner({
        workerPath: 'worker.js',
        workerFactory: () => new SilentWorker(),
      });
      const outcome = await outcomeWithin(runner.run('scan'));
      assert.match(outcome, /did not answer within 60ms/,
        'the env override is the lever for anyone who has not set '
        + `autoLearn.workerTimeoutSeconds, and for the CLI-side callers — got "${outcome}"`);
      await runner.deactivate();
    } finally {
      if (previous === undefined) delete process.env.PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS;
      else process.env.PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS = previous;
    }
  });

// ── a deadline supplied as a function ──────────────────────────────────────────
//
// The extension builds ONE runner per activation and its configuration listener
// never rebuilds it, so a number handed over at construction would ignore every
// later edit to `autoLearn.workerTimeoutSeconds` until a window reload. It hands
// over a function instead, which answers undefined when the key is unset so the
// env var below keeps working (2026-10-13). These four pin the runner's half of
// that contract; test/extension-lifecycle-async.test.js pins the extension's.
async function withWorkerTimeoutEnv(value, body) {
  const previous = process.env.PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS;
  if (value === undefined) delete process.env.PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS;
  else process.env.PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS = value;
  try { return await body(); } finally {
    if (previous === undefined) delete process.env.PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS;
    else process.env.PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS = previous;
  }
}

test('a function-valued deadline is re-read on every operation', TEST_TIMEOUT, () =>
  withWorkerTimeoutEnv(undefined, async () => {
    let current = 60;
    let reads = 0;
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: () => { reads += 1; return current; },
      workerFactory: () => new SilentWorker(),
    });
    assert.match(await outcomeWithin(runner.run('scan')), /did not answer within 60ms/);
    // A Settings edit between two operations, same runner.
    current = 30;
    const second = await outcomeWithin(runner.run('apply'));
    assert.match(second, /did not answer within 30ms/,
      `a deadline captured at construction ignores every later edit until a reload — got "${second}"`);
    assert.equal(reads, 2, 'read once per operation, at its start');
    await runner.deactivate();
  }));

test('a function that answers undefined falls through to the environment', TEST_TIMEOUT, () =>
  withWorkerTimeoutEnv('45', async () => {
    // What the extension's provider returns while the setting is unset. A
    // provider that answered the manifest default instead would outrank this.
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: () => undefined,
      workerFactory: () => new SilentWorker(),
    });
    const outcome = await outcomeWithin(runner.run('scan'));
    assert.match(outcome, /did not answer within 45ms/,
      `an unset setting must leave the env override in force — got "${outcome}"`);
    await runner.deactivate();
  }));

test('a function that answers 0 disables the deadline, even over the environment', TEST_TIMEOUT, () =>
  withWorkerTimeoutEnv('40', async () => {
    const worker = new SilentWorker();
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: () => 0,
      workerFactory: () => worker,
    });
    const job = runner.run('scan');
    let settled = false;
    job.then(() => { settled = true; }, () => { settled = true; });
    // Five times the env deadline: had 0 been read as "unset", this has fired.
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(settled, false, 'an explicit 0 is a value, not a miss: it must outrank the env var');
    worker.emit('message', { ok: true, result: 'late' });
    worker.emit('exit', 0);
    assert.equal(await job, 'late');
    await runner.deactivate();
  }));

test('a provider that throws keeps the deadline instead of failing the operation', TEST_TIMEOUT, () =>
  withWorkerTimeoutEnv('50', async () => {
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: () => { throw new Error('settings unreadable'); },
      workerFactory: () => new SilentWorker(),
    });
    const outcome = await outcomeWithin(runner.run('scan'));
    assert.match(outcome, /did not answer within 50ms/,
      'a broken settings read must neither fail the scan nor switch the backstop off — '
      + `got "${outcome}"`);
    await runner.deactivate();
  }));

// ── the reap ───────────────────────────────────────────────────────────────────
//
// "Reaped at teardown" is unbounded between reloads. The only `workers.delete`
// lived inside the 'exit' handler, and the case the deadline was written for — a
// thread blocked in a synchronous fs call — emits no 'exit', so a timed-out
// worker was never removed and never terminated. With a 300 s deadline against a
// 5-minute reconcile that is roughly one orphaned V8 isolate and OS thread every
// five minutes, for the life of the window.
//
// THE KILLING MUTATION, for whoever touches this next: delete the `reap =
// setTimeout(...)` block inside the deadline handler. The first test below then
// fails with the worker still live and still tracked long after its grace, and
// the last one fails with deactivate() hanging.
async function until(predicate, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}

test('a timed-out worker is reaped on its own clock, not left for teardown',
  TEST_TIMEOUT, async () => {
    const worker = new SilentWorker();
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: 40,
      reapGraceMs: 60,
      workerFactory: () => worker,
    });

    assert.match(await outcomeWithin(runner.run('scan')), /did not answer within 40ms/);
    // The no-kill window is still honoured: at the instant the job fails, the
    // thread may be between two policy writes and its rollback has to survive.
    assert.equal(worker.terminated, false,
      'witness:worker-reap -- the deadline killed a worker that may be mid-apply');
    assert.equal(runner.stats().workers, 1);

    const reaped = await until(() => worker.terminated && runner.stats().workers === 0);
    assert.ok(reaped,
      'witness:worker-reap -- the grace expired and nothing reaped the wedged thread. '
      + `terminated=${worker.terminated} workers=${runner.stats().workers}. This is one live `
      + 'OS thread per occurrence until the window reloads.');

    await runner.deactivate();
  });

test('a worker that answers inside the grace is not terminated', TEST_TIMEOUT, async () => {
  // The control, and it is what stops the reap being a blanket kill: a thread
  // that comes back late still gets to finish and exit on its own.
  const worker = new SilentWorker();
  const runner = createAutoLearnWorkerRunner({
    workerPath: 'worker.js',
    timeoutMs: 40,
    reapGraceMs: 400,
    workerFactory: () => worker,
  });

  assert.match(await outcomeWithin(runner.run('scan')), /did not answer within 40ms/);
  worker.emit('message', { ok: true, result: 'late' });
  worker.emit('exit', 0);
  assert.equal(runner.stats().workers, 0, 'the exit handler is what removes it');

  // Past the grace. Nothing may call terminate() on a thread that has exited.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(worker.terminated, false,
    'witness:worker-reap -- the reap timer fired against a worker that had already exited');
  await runner.deactivate();
});

// A thread inside a synchronous libuv call cannot be interrupted until that
// syscall returns, so `terminate()` — which resolves on THREAD EXIT — can hang.
// The reap pass awaited it with no deadline of its own, which reproduced, during
// the host's teardown, exactly the hang the drain deadline was added to remove.
class UnkillableWorker extends EventEmitter {
  constructor() {
    super();
    this.terminateCalls = 0;
  }

  terminate() {
    this.terminateCalls += 1;
    // Never settles. Exactly what a thread wedged in a blocking syscall gives
    // you: the request is queued and the answer never comes.
    return new Promise(() => {});
  }
}

test('teardown does not wait forever for a thread that cannot be interrupted',
  TEST_TIMEOUT, async () => {
    const worker = new UnkillableWorker();
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: 40,
      // Long enough that the reap has NOT fired: the terminate under test is the
      // one deactivate() issues, not the reap's.
      reapGraceMs: 60000,
      terminateDeadlineMs: 120,
      workerFactory: () => worker,
    });

    assert.match(await outcomeWithin(runner.run('scan')), /did not answer within 40ms/);
    assert.equal(runner.stats().workers, 1, 'precondition: teardown has something to reap');

    const drained = await outcomeWithin(runner.deactivate(), 3000);
    assert.equal(drained, 'resolved: undefined',
      'witness:worker-reap -- deactivate() never resolved: the reap pass awaits a terminate() '
      + `that cannot be honoured — got "${drained}"`);
    assert.equal(worker.terminateCalls, 1,
      'witness:worker-reap -- giving up on the answer is not the same as not asking');
    assert.deepEqual(runner.stats(), { deactivating: true, jobs: 0, workers: 0 });
  });

// ── A worker that dies holding the policy lock (2026-12-03) ──────────────────────
//
// The manager takes the shared policy lock inside the worker, a worker thread reports
// the host's pid, and src/policy-lock.js never reclaims a lock whose pid answers. A
// thread that ends without running its `finally` therefore left Auto Learn, the
// wildcarding pass and local drain refused until the window closed: about 20 hours on
// the development box. These tests hold the runner to its half of the fix: hand each
// worker a token, and after the thread has exited release a lock that still names it.
// test/auto-learn-orphaned-lock.test.js runs the same path on real threads.

test('each worker is handed its own policy-lock token, and only when something releases it',
  TEST_TIMEOUT, async () => {
    const seen = [];
    const answering = (_filename, workerOptions) => new FakeWorker((worker) => {
      seen.push(workerOptions.workerData.options);
      worker.emit('message', { ok: true, result: null });
      worker.emit('exit', 0);
    });
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      optionsProvider: () => ({ mode: 'recommend' }),
      workerFactory: answering,
      releaseLock: () => false,
    });
    await runner.run('scan');
    await runner.run('apply');
    await runner.deactivate();
    assert.match(String(seen[0].lockOwner), /^[0-9a-f]{32}$/,
      'witness:lock-token -- the worker was not handed a token src/policy-lock.js accepts');
    assert.notEqual(seen[0].lockOwner, seen[1].lockOwner, 'one token per worker, never shared');
    assert.equal(seen[0].mode, 'recommend', 'the provider\'s own options still arrive beside it');

    const plain = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      optionsProvider: () => ({ mode: 'recommend' }),
      workerFactory: answering,
    });
    await plain.run('scan');
    await plain.deactivate();
    assert.equal(Object.hasOwn(seen[2], 'lockOwner'), false,
      'without a releaseLock nothing could ever match the token, so none is handed out');
  });

test('a worker that exits without answering has its lock released before its job fails',
  TEST_TIMEOUT, async () => {
    const events = [];
    let handed;
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: 60000,
      workerFactory: (_filename, workerOptions) => {
        handed = workerOptions.workerData.options.lockOwner;
        // A thread that stopped without posting anything: process.exit() inside it,
        // or a terminate() from teardown.
        return new FakeWorker((worker) => worker.emit('exit', 1));
      },
      releaseLock: (owner) => { events.push({ step: 'release', owner }); return true; },
      onAbandonedLock: (info) => events.push({ step: 'report', info }),
    });
    await assert.rejects(
      runner.run('scan').catch((error) => { events.push({ step: 'rejected' }); throw error; }),
      /code 1 without a result message/);
    await runner.deactivate();

    // MUTATION: drop the releaseAbandonedLock call from the 'exit' handler. Nothing is
    // released and the lock outlives the thread.
    assert.deepEqual(events.map((event) => event.step), ['release', 'report', 'rejected'],
      'witness:lock-release -- the lock must be gone by the time the failure reaches the caller, '
      + 'or the next queued operation meets it');
    assert.equal(events[0].owner, handed, 'the token released is the one that worker was handed');
    assert.deepEqual(events[1].info, {
      operation: 'scan', exitCode: 1, answered: false, timedOut: false, timeoutMs: 60000,
      error: null, errorCode: null, released: true, releaseError: null,
    });
  });

// 'error' settles the job at once, so here the failure can reach the caller a tick before
// 'exit' releases the lock, and an operation queued behind it may be refused once. That
// is transient: the release follows on 'exit', where the thread is provably gone.
test('an out-of-memory abort has its lock released once the thread exits, and the report names it',
  TEST_TIMEOUT, async () => {
    const reports = [];
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: 60000,
      workerFactory: () => new FakeWorker((worker) => {
        const error = new Error('Worker terminated due to reaching memory limit: JS heap out of memory');
        error.code = 'ERR_WORKER_OUT_OF_MEMORY';
        worker.emit('error', error);
        setImmediate(() => worker.emit('exit', 1));
      }),
      releaseLock: () => true,
      onAbandonedLock: (info) => reports.push(info),
    });
    assert.match(await outcomeWithin(runner.run('scan')), /memory limit/);
    assert.ok(await until(() => reports.length === 1),
      'witness:lock-release -- the aborted thread exited and its lock was not released');
    await runner.deactivate();
    assert.deepEqual(reports[0], {
      operation: 'scan', exitCode: 1, answered: false, timedOut: false, timeoutMs: 60000,
      error: 'Worker terminated due to reaching memory limit: JS heap out of memory',
      errorCode: 'ERR_WORKER_OUT_OF_MEMORY', released: true, releaseError: null,
    });
  });

test('a timed-out worker keeps its lock until the reaped thread has exited',
  TEST_TIMEOUT, async () => {
    const worker = new SilentWorker();
    const released = [];
    const reports = [];
    const runner = createAutoLearnWorkerRunner({
      workerPath: 'worker.js',
      timeoutMs: 40,
      reapGraceMs: 60,
      workerFactory: () => worker,
      releaseLock: (owner) => { released.push(owner); return true; },
      onAbandonedLock: (info) => reports.push(info),
    });

    assert.match(await outcomeWithin(runner.run('scan')), /did not answer within 40ms/);
    // MUTATION: release from the deadline callback. A thread past its deadline may be
    // between two policy writes, and another writer would then interleave with it.
    assert.deepEqual(released, [],
      'witness:lock-release -- the lock was released while its thread could still be writing');

    assert.ok(await until(() => worker.terminated && released.length === 1),
      'witness:lock-release -- the reaped thread exited and its lock was not released. '
      + `terminated=${worker.terminated} released=${released.length}`);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].timedOut, true, 'the report says the deadline ended it');
    assert.equal(reports[0].timeoutMs, 40);
    assert.equal(reports[0].released, true);
    await runner.deactivate();
  });

test('a clean exit releases nothing and reports nothing', TEST_TIMEOUT, async () => {
  const asked = [];
  const reports = [];
  const runner = createAutoLearnWorkerRunner({
    workerPath: 'worker.js',
    workerFactory: () => new FakeWorker((worker) => {
      worker.emit('message', { ok: true, result: 'done' });
      worker.emit('exit', 0);
    }),
    // What releaseLockOwnedBy answers when the worker's own finally already ran.
    releaseLock: (owner) => { asked.push(owner); return false; },
    onAbandonedLock: (info) => reports.push(info),
  });
  assert.equal(await runner.run('scan'), 'done');
  await runner.deactivate();
  assert.equal(asked.length, 1, 'the check runs on every exit, because a thread cannot say it died holding the lock');
  assert.deepEqual(reports, [], 'and a lock that was not there is not news');
});

test('a release that fails is reported, and the job still settles', TEST_TIMEOUT, async () => {
  const reports = [];
  const runner = createAutoLearnWorkerRunner({
    workerPath: 'worker.js',
    workerFactory: () => new FakeWorker((worker) => worker.emit('exit', 1)),
    releaseLock: () => {
      const error = new Error('EPERM: operation not permitted, unlink');
      error.code = 'EPERM';
      throw error;
    },
    onAbandonedLock: (info) => reports.push(info),
  });
  assert.match(await outcomeWithin(runner.run('scan')), /code 1 without a result message/);
  await runner.deactivate();
  assert.equal(reports.length, 1, 'a lock still standing must be said, not swallowed');
  assert.equal(reports[0].released, false);
  assert.match(reports[0].releaseError, /EPERM/);
});
