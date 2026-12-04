'use strict';

const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');

// How long one worker operation may run before the runner stops waiting for it.
//
// `execute()` settled on 'message', 'error' or 'exit' and on nothing else, so a
// thread blocked inside a synchronous fs call — a statSync against a dead
// network mount is the observed shape — emitted none of the three and its job
// promise stayed pending forever. Three things followed, and none of them was
// visible from outside:
//
//   - `run()` chains on `queue`, so every later scan, apply and undo waited
//     behind the wedged one. Auto Learn was dead for the life of the window.
//   - `deactivate()`'s drain is Promise.allSettled over those same jobs, so it
//     never resolved, `context.subscriptions` never drained, and the terminate
//     pass that follows the drain never ran: one live thread per reload.
//   - nothing said so. A wedged scan and a quiet one look identical.
//
// The number is chosen against the slowest operation that is still WORKING, not
// against the typical one. The manager's own execFile timeouts are 180000 ms, so
// any deadline at or below that would kill a legitimate operation before its own
// timeout could fire and report properly. 300000 ms clears that by a minute. A
// real scan on this box measures 117-142 ms, so this is ~2000x the observed
// cost — it is a backstop for a thread that will never answer, not a budget.
const DEFAULT_WORKER_TIMEOUT_MS = 300000;

// How long a worker that has already MISSED its deadline is given to exit on its
// own before the runner stops waiting and terminates it.
//
// The deadline deliberately does not kill: a thread that may be between two
// policy writes has to reach its own result so the manager's JS rollback stays
// available, and `deactivate()` drains before it terminates for the same reason.
// What that argument did NOT license was leaving the worker for teardown. The
// only `workers.delete` was inside the 'exit' handler, and a thread blocked in a
// synchronous fs call — the exact case the deadline was written for — emits no
// 'exit'. With a 300 s deadline against a 5-minute reconcile, a wedged mount
// produced roughly one orphaned V8 isolate and OS thread every five minutes for
// the life of the window. "Reaped at teardown" is unbounded between reloads.
//
// 30 s after a deadline that is already 300 s: if the thread has not come back
// in five and a half minutes it is not coming back, and the rollback window the
// no-kill rule protects has long closed.
const DEFAULT_REAP_GRACE_MS = 30000;

// And how long the terminate() itself is waited on, in the reap above and in
// deactivate()'s pass. `terminate()` resolves ON THREAD EXIT, and a thread
// inside a synchronous libuv call cannot be interrupted until that syscall
// returns — so awaiting it unbounded reproduces, in the reap, exactly the hang
// the deadline was added to remove. Issuing the terminate is the part this
// module controls; waiting for it to be honoured is not.
const DEFAULT_TERMINATE_DEADLINE_MS = 5000;

// Overridable, first answer wins: `timeoutMs` on the runner, else
// PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS in the environment, else the default.
// 0 or a negative value disables the deadline, which is what attaching a
// debugger to the worker needs.
//
// `timeoutMs` may be a FUNCTION, called at the start of every operation. That is
// how the extension's `autoLearn.workerTimeoutSeconds` setting reaches a runner
// built once per activation: the configuration listener invalidates the manager,
// never the runner, so a number captured at construction would ignore every
// later edit until a window reload (2026-10-13). The function returns undefined
// when the user has not set the key, which is what keeps the env var working.
// Re-reading per operation re-reads the env var too; nothing depended on it
// being frozen at construction.
function resolveWorkerTimeout(value) {
  for (const candidate of [value, process.env.PERMISSION_WILDCARDING_WORKER_TIMEOUT_MS]) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const parsed = Number(candidate);
    if (Number.isFinite(parsed)) return parsed;
  }
  return DEFAULT_WORKER_TIMEOUT_MS;
}

function createAutoLearnWorkerRunner(options = {}) {
  const workerPath = options.workerPath;
  const optionsProvider = typeof options.optionsProvider === 'function'
    ? options.optionsProvider : () => ({});
  const workerFactory = typeof options.workerFactory === 'function'
    ? options.workerFactory : (filename, workerOptions) => new Worker(filename, workerOptions);
  const onMutation = typeof options.onMutation === 'function' ? options.onMutation : () => {};
  // The shared policy lock is taken INSIDE the worker (src/auto-learn-manager.js,
  // `locked`), and a worker thread reports the host's pid. So a thread that ends
  // without running its `finally` (the reap below, deactivate()'s terminate, an
  // out-of-memory abort) leaves a lock naming a pid that is still alive, which
  // src/policy-lock.js honours for as long as this window lives. Measured 2026-12-03:
  // one such lock refused every scan for about 20 hours, along with the wildcarding
  // pass and local drain, which share it.
  //
  // `releaseLock(owner)` removes the lock only if it still names `owner`, the token
  // this runner handed that worker, and answers true when it removed one
  // (src/policy-lock.js releaseLockOwnedBy). It runs once the thread has EXITED, never
  // at the deadline: a thread past its deadline may still be between two policy
  // writes, and the no-kill rule below exists for exactly that. `onAbandonedLock` hears
  // about every release, and every failed one, so the cause reaches a log.
  const releaseLock = typeof options.releaseLock === 'function' ? options.releaseLock : null;
  const onAbandonedLock = typeof options.onAbandonedLock === 'function' ? options.onAbandonedLock : () => {};
  // A provider that THROWS falls through to the env var and the default rather
  // than failing the operation or disabling the deadline: this number is a
  // backstop, and a broken settings read is not a reason to lose it.
  const currentTimeout = () => {
    let value = options.timeoutMs;
    if (typeof value === 'function') {
      try { value = value(); } catch { value = undefined; }
    }
    return resolveWorkerTimeout(value);
  };
  const positive = (value, fallback) =>
    (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback);
  const reapGraceMs = positive(options.reapGraceMs, DEFAULT_REAP_GRACE_MS);
  const terminateDeadlineMs = positive(options.terminateDeadlineMs, DEFAULT_TERMINATE_DEADLINE_MS);
  let queue = Promise.resolve();
  let deactivating = false;
  let deactivation = null;
  const jobs = new Set();
  const workers = new Set();

  // Ask the thread to die and stop waiting on the answer. Never rejects: every
  // caller here is cleaning up, and a terminate that fails must not take the
  // cleanup with it.
  function terminateBounded(worker) {
    if (!worker || typeof worker.terminate !== 'function') return Promise.resolve('no-terminate');
    let settle = () => {};
    const done = new Promise((resolve) => { settle = resolve; });
    const timer = setTimeout(() => settle('deadline'), terminateDeadlineMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      Promise.resolve(worker.terminate()).then(
        () => { clearTimeout(timer); settle('exited'); },
        () => { clearTimeout(timer); settle('failed'); },
      );
    } catch {
      clearTimeout(timer);
      settle('threw');
    }
    return done;
  }

  // After a worker has exited: remove the policy lock if it still carries that worker's
  // token. Nothing here may throw into the 'exit' handler, which still has a job to settle.
  function releaseAbandonedLock(lockOwner, details) {
    let released = false;
    let releaseError = null;
    try { released = releaseLock(lockOwner) === true; }
    catch (error) { releaseError = error; }
    if (!released && !releaseError) return;
    try {
      onAbandonedLock({ ...details, released, releaseError: releaseError ? String(releaseError.message || releaseError) : null });
    } catch { /* a logging failure must not cost the job its settlement */ }
  }

  function execute(operation, args) {
    if (deactivating) return Promise.reject(new Error('Auto Learn is deactivating'));
    // Per operation, not per runner: see resolveWorkerTimeout above.
    const timeoutMs = currentTimeout();
    // One token per worker, 32 hex characters as src/policy-lock.js requires. Only
    // handed out when something will release it.
    const lockOwner = releaseLock ? crypto.randomBytes(16).toString('hex') : null;
    return new Promise((resolve, reject) => {
      let worker;
      try {
        const workerOptions = optionsProvider();
        worker = workerFactory(workerPath, {
          workerData: {
            options: lockOwner ? { ...workerOptions, lockOwner } : workerOptions,
            operation,
            args,
          },
        });
      } catch (error) {
        reject(error);
        return;
      }
      workers.add(worker);
      let settled = false;
      let deadline = null;
      let reap = null;
      // What the exit report says about how the thread ended.
      let answered = false;
      let timedOut = false;
      let failure = null;
      const settle = (error, value) => {
        if (settled) return;
        settled = true;
        if (deadline) { clearTimeout(deadline); deadline = null; }
        if (error) reject(error);
        else resolve(value);
      };
      if (timeoutMs > 0) {
        deadline = setTimeout(() => {
          timedOut = true;
          // The worker is deliberately NOT terminated at this instant, and the
          // order in deactivate() below is why: a thread that may be between two
          // policy writes must reach its own result so the manager's JS rollback
          // stays available. Settling the JOB as a failure is what releases the
          // queue and lets the drain complete.
          settle(new Error(
            `Auto Learn worker for '${operation}' did not answer within ${timeoutMs}ms`));
          // BUT IT IS REAPED, on a clock of its own. Leaving it for teardown was
          // the leak: the only `workers.delete` is in the 'exit' handler below,
          // and a thread wedged in a synchronous fs call never emits 'exit', so
          // nothing removed it and nothing terminated it until the window
          // reloaded. See DEFAULT_REAP_GRACE_MS above for why 30 s, and why
          // waiting for the terminate to be honoured is not this module's job.
          reap = setTimeout(() => {
            reap = null;
            // It came back on its own inside the grace. The 'exit' handler has
            // already removed it, and terminating a thread that has exited would
            // be a second, pointless call.
            if (!workers.has(worker)) return;
            workers.delete(worker);
            terminateBounded(worker);
          }, reapGraceMs);
          if (typeof reap.unref === 'function') reap.unref();
        }, timeoutMs);
        // A pending deadline must not be the reason a host, or `node --test`,
        // stays alive after everything else has finished.
        if (typeof deadline.unref === 'function') deadline.unref();
      }
      worker.once('message', (message) => {
        answered = true;
        if (!message?.ok) {
          const error = new Error(message?.error?.message || 'Auto Learn worker failed');
          if (message?.error?.code) error.code = message.error.code;
          if (message?.error?.stack) error.stack = message.error.stack;
          settle(error);
          return;
        }
        try {
          onMutation(operation, message.result);
          settle(null, message.result);
        } catch (error) {
          settle(error);
        }
      });
      worker.once('error', (error) => { failure = error; settle(error); });
      worker.once('exit', (code) => {
        workers.delete(worker);
        // A thread that exited needs no reaping, and a timer still holding a
        // reference to a dead worker is the retention this pass exists to stop.
        if (reap) { clearTimeout(reap); reap = null; }
        // BEFORE the settle below, so a job that failed by exiting without an answer
        // reaches its caller, and the queue reaches the next operation, with the lock
        // already gone. A job settled earlier ('error', the deadline) is released here
        // too, once its thread is gone. On a clean exit the worker released its own lock
        // and this finds nothing.
        if (lockOwner) {
          releaseAbandonedLock(lockOwner, {
            operation, exitCode: code, answered, timedOut, timeoutMs,
            error: failure ? String(failure.message || failure) : null,
            errorCode: failure?.code || null,
          });
        }
        if (settled) return;
        settle(new Error(`Auto Learn worker exited with code ${code} without a result message`));
      });
    });
  }

  function run(operation, ...args) {
    if (deactivating) return Promise.reject(new Error('Auto Learn is deactivating'));
    const job = queue.then(() => execute(operation, args));
    queue = job.catch(() => undefined);
    jobs.add(job);
    job.then(() => jobs.delete(job), () => jobs.delete(job));
    return job;
  }

  function deactivate() {
    if (deactivation) return deactivation;
    deactivating = true;
    deactivation = (async () => {
      // A manager operation may be between policy writes. Drain authorized work
      // to its result so JS rollback remains available; queued work sees the
      // deactivating guard and never starts. Only completed workers that failed
      // to exit are safe to terminate after all job promises have settled.
      await Promise.allSettled([...jobs]);
      const lingering = [...workers];
      workers.clear();
      // `terminateBounded`, not a bare `terminate()`. This pass had no deadline
      // of its own and `terminate()` resolves on THREAD EXIT, so a thread stuck
      // in a synchronous libuv call left the reap hanging in exactly the way the
      // drain used to hang — and this one runs during the host's teardown, where
      // a hang is an extension that never finishes unloading.
      await Promise.allSettled(lingering.map((worker) => terminateBounded(worker)));
    })();
    return deactivation;
  }

  function stats() {
    return { deactivating, jobs: jobs.size, workers: workers.size };
  }

  return { run, deactivate, stats };
}

module.exports = { createAutoLearnWorkerRunner };
