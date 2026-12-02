'use strict';

// One independent extension-host stand-in: acquire the real cross-process recount lease, keep
// its worker alive, and release both only when the parent asks this window to close.
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { countOffThread } = require('../../src/rule-usage');

if (typeof process.send === 'function') {
  const home = process.argv[2];
  const workerFile = path.join(__dirname, 'rule-usage-worker.js');
  class FixtureWorker extends Worker {
    constructor(_file, options) { super(workerFile, options); }
  }
  const count = countOffThread({ home, force: true }, {
    Worker: FixtureWorker,
    workerData: { mode: 'wait' },
  });

  process.send({ started: count.started, reason: count.reason });
  process.once('message', async () => {
    count.terminate();
    try { await count.promise; } catch {}
    process.exit(0);
  });
}
