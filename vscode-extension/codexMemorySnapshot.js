'use strict';

const versions = new WeakMap();
let nextVersion = 0;

function codexMemorySnapshotVersion(value) {
  return value && typeof value === 'object' ? versions.get(value) ?? null : null;
}

// Coalesces consumers of one read-only Codex memory snapshot without allowing a
// new filesystem generation to adopt an older in-flight result. Calls without a
// freshness key may share the newest read. Invalidating the reader immediately
// makes a read that began before a filesystem event ineligible for sharing, but
// lets every consumer after that event share one successor read.
function createCodexMemorySnapshotReader({ read, getProbes = () => null,
  updateProbes = () => {}, isCurrent = () => true }) {
  if (typeof read !== 'function' || typeof getProbes !== 'function'
      || typeof updateProbes !== 'function' || typeof isCurrent !== 'function') {
    throw new TypeError('Codex memory snapshot reader requires function callbacks');
  }
  let active = null;
  let disposed = false;
  let epoch = 0;

  function invalidate() {
    if (!disposed) epoch += 1;
    return epoch;
  }

  function start(key, request) {
    const version = ++nextVersion;
    const startedIn = epoch;
    const workerRequest = { ...request, probes: getProbes(), includeNativeGates: true };
    delete workerRequest.fresh;
    delete workerRequest.generation;
    let raw;
    try {
      raw = Promise.resolve(read(workerRequest));
    } catch (error) {
      raw = Promise.reject(error);
    }
    const entry = { key, version, epoch: startedIn, promise: null };
    entry.promise = raw.then((report) => {
      if (report && typeof report === 'object') {
        versions.set(report, version);
        if (report.nativeGates && typeof report.nativeGates === 'object') versions.set(report.nativeGates, version);
      }
      // An older read may settle after its successor. It can still resolve to
      // its original caller, whose generation check rejects it, but it cannot
      // roll the reusable ownership probes back to pre-event data.
      if (!disposed && active === entry && entry.epoch === epoch && isCurrent() && report?.consolidation?.probes) {
        updateProbes(report.consolidation.probes);
      }
      return report;
    });
    active = entry;
    const clear = () => { if (active === entry) active = null; };
    entry.promise.then(clear, clear);
    return entry.promise;
  }

  function readSnapshot(request = {}) {
    if (disposed) return Promise.reject(new Error('Codex memory snapshot reader is disposed'));
    if (request?.fresh === true) {
      invalidate();
      return start(null, request);
    }
    if (Number.isSafeInteger(request?.generation)) {
      const key = request.generation;
      // A passive consumer may win the race to start the post-event read. It
      // has no lint key, but its epoch proves it did not predate this lint
      // generation's filesystem invalidation, so the lint can safely join it.
      return active?.epoch === epoch && (active.key === key || active.key === null)
        ? active.promise : start(key, request);
    }
    return active?.epoch === epoch ? active.promise : start(null, request);
  }

  return {
    read: readSnapshot,
    invalidate,
    dispose() { disposed = true; active = null; },
  };
}

module.exports = { createCodexMemorySnapshotReader, codexMemorySnapshotVersion };
