'use strict';

// Deterministic worker outcomes for the cross-window rule-usage coordination tests. This uses
// the same `{ result }` message contract as src/rule-usage.js without reading real transcripts.
const { parentPort, workerData } = require('node:worker_threads');

if (!parentPort) {
  // `node --test` discovers JavaScript below test/ as files too. Stay inert outside a worker.
} else if (workerData?.mode === 'crash') {
  throw new Error('fixture rule-usage worker crashed');
} else if (workerData?.mode === 'wait') {
  // Kept alive until the owning host calls terminate(). No timer or filesystem polling.
  parentPort.once('message', () => {});
} else {
  const send = () => parentPort.postMessage(workerData?.mode === 'error'
    ? { error: workerData?.error || 'fixture rule-usage worker failed', policyFingerprint: workerData?.policyFingerprint }
    : { result: workerData?.result });
  if (Number.isFinite(workerData?.delayMs) && workerData.delayMs > 0) setTimeout(send, workerData.delayMs);
  else send();
}
