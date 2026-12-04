'use strict';

// Stands in for src/auto-learn-worker.js at the one point the orphaned-lock tests care
// about: it takes the shared policy lock the way the manager does, stamped with the owner
// the runner put in workerData.options, and then never leaves it through its `finally`.
// `ending: 'spin'` keeps the thread busy inside the lock until terminate() stops it, as a
// scan past its deadline is stopped by the reap. `ending: 'exit'` calls process.exit()
// inside the lock, which ends the thread without unwinding, as an out-of-memory abort does.
const { parentPort, workerData } = require('node:worker_threads');

if (!parentPort) {
  // `node --test` discovers JavaScript below test/ as files too. Stay inert outside a worker.
} else {
  const { createPolicyLock } = require('../../src/policy-lock');
  const { lockPath, lockOwner, ending, holdMs } = workerData.options;
  createPolicyLock({ lockPath, owner: lockOwner }).locked(() => {
    if (ending === 'exit') process.exit(7);
    // Bounded, so a runner that never terminates this thread cannot leave it spinning past
    // the test process: it then leaves through `finally` after holdMs, too late to pass.
    const until = Date.now() + (holdMs || 20000);
    while (Date.now() < until) { /* only terminate() ends this early */ }
  });
  parentPort.postMessage({ ok: true, result: 'released by its own finally' });
}
