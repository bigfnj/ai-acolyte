'use strict';

const path = require('path');
const { codexMemorySnapshotVersion } = require('./codexMemorySnapshot');

const SUPERSEDED = Symbol('superseded native gate snapshot');
const NATIVE_GATE_BUSY_CODE = 'NATIVE_CODEX_GATE_BUSY';

// The installed instruction marker is the opt-in. The worker rechecks it under
// the instruction locks, including on an automatic refresh queued before Remove.
function createCodexMemoryGatesUi(vscode, { run, readSnapshot = null, invalidateSnapshot = null,
  codexHome, refresh = () => {}, debounceMs = 300, reconcileMs = 300000 }) {
  if (invalidateSnapshot !== null && typeof invalidateSnapshot !== 'function') {
    throw new TypeError('invalidateSnapshot must be a function');
  }
  let disposed = false, reviewing = false, active = false, reconcileNeeded = false, timer, interval;
  let tail = Promise.resolve(), status = null, error = null, watchError = null;
  let timerNeedsFreshTarget = false, reconcileFlight = null, requested = 0, completed = 0;
  let pendingSnapshot, pendingFresh = false;
  let targetRevision = 0, targetFreshRequired = false, minimumSnapshotVersion = null;
  let legacyFreshRequired = false;
  const watchers = [];
  const queue = (task) => {
    const pending = tail.then(() => disposed ? undefined : task());
    tail = pending.catch(() => {});
    return pending;
  };
  const publish = () => { if (!disposed) refresh(); };
  const warn = (message) => { if (!disposed) vscode.window.showWarningMessage(`AI Acolyte: ${message}`); };
  const installed = (report) => report?.target?.on || report?.target?.shadowedPaths?.length > 0;

  function invalidatePassiveSnapshot() {
    if (typeof invalidateSnapshot === 'function') invalidateSnapshot();
    else legacyFreshRequired = true;
  }

  function accept(report) {
    const root = path.join(codexHome, 'memories');
    if (!report || typeof report !== 'object' || report.agent !== 'codex'
      || path.resolve(report.codexHome || '') !== path.resolve(codexHome)
      || path.resolve(report.root || '') !== path.resolve(root)
      || !report.target || typeof report.target.path !== 'string') {
      throw new Error('Native Codex gates received an invalid shared memory snapshot.');
    }
    const next = { ...report, target: {
      ...report.target,
      shadowedPaths: Array.isArray(report.target.shadowedPaths) ? report.target.shadowedPaths : [],
    } };
    if (!disposed) status = next;
    return next;
  }

  async function inspectRaw() {
    return run('codexNativeGates');
  }

  async function inspect() {
    return accept(await inspectRaw());
  }

  async function freshPassive() {
    const revision = targetRevision;
    if (timer && timerNeedsFreshTarget) {
      clearTimeout(timer); timer = null; timerNeedsFreshTarget = false;
    }
    if (typeof readSnapshot !== 'function') {
      const report = await inspectRaw();
      if (revision !== targetRevision) return SUPERSEDED;
      targetFreshRequired = false;
      return accept(report);
    }
    // The production reader is invalidated at event time. An ordinary read can
    // therefore join a lint read that began after the event, but never a read
    // that predates it. Standalone callers retain the legacy fresh request.
    const request = legacyFreshRequired ? { fresh: true } : {};
    legacyFreshRequired = false;
    const report = await readSnapshot(request);
    if (revision !== targetRevision) return SUPERSEDED;
    if (report?.nativeGates?.error) throw new Error(report.nativeGates.error);
    const gates = report?.nativeGates;
    const version = codexMemorySnapshotVersion(gates) ?? codexMemorySnapshotVersion(report);
    const accepted = accept(gates);
    targetFreshRequired = false;
    if (version !== null) minimumSnapshotVersion = Math.max(minimumSnapshotVersion ?? version, version);
    return accepted;
  }

  async function passive(snapshot) {
    if (snapshot === undefined || targetFreshRequired) return freshPassive();
    if (snapshot?.error) throw new Error(snapshot.error);
    const version = codexMemorySnapshotVersion(snapshot);
    if (version !== null && minimumSnapshotVersion !== null && version < minimumSnapshotVersion) return SUPERSEDED;
    return accept(snapshot);
  }

  async function reconcileOnce(snapshot) {
    if (reviewing) { reconcileNeeded = true; return; }
    try {
      const before = await passive(snapshot);
      if (disposed) return;
      if (before === SUPERSEDED) return;
      // No installed marker means there is nothing to maintain. The passive
      // status above is already the answer for the card, so do not read the
      // whole native-memory corpus a second time merely to return "skipped".
      if (installed(before)) {
        const result = await run('refreshCodexNativeGates');
        if (disposed) return;
        if (result?.status) accept(result.status);
        else await inspect();
      }
      if (!disposed) error = null;
    } catch (failure) {
      if (disposed) return;
      error = failure.message;
      try {
        const after = await inspect();
        // Another window may have completed the same no-op refresh without
        // changing AGENTS.md, so no watcher event would clear this error. Only
        // clear contention after inspection proves maintenance is unnecessary.
        if (failure?.code === NATIVE_GATE_BUSY_CODE && (!installed(after) || after.target.current)) error = null;
      } catch { /* keep the useful refresh failure */ }
    }
    publish();
  }

  // One active reconcile plus at most one trailing reconcile. Watcher, lint and
  // periodic requests can arrive independently; every request made while work
  // is in flight is represented by the single latest trailing pass. A request
  // without a supplied snapshot wins over a supplied one because an AGENTS.md
  // or home transition must take a fresh target reading.
  function enqueueReconcile(snapshot, supplied) {
    if (disposed) return Promise.resolve();
    if (timer && (!supplied || !timerNeedsFreshTarget)) {
      clearTimeout(timer); timer = null; timerNeedsFreshTarget = false;
    }
    requested += 1;
    if (supplied) {
      if (!pendingFresh) pendingSnapshot = snapshot;
    } else {
      pendingFresh = true;
      pendingSnapshot = undefined;
    }
    if (!reconcileFlight) {
      const flight = (async () => {
        try {
          while (!disposed && completed < requested) {
            const through = requested;
            const next = pendingFresh ? undefined : pendingSnapshot;
            pendingFresh = false; pendingSnapshot = undefined;
            await queue(() => reconcileOnce(next));
            completed = through;
          }
        } finally {
          if (reconcileFlight === flight) reconcileFlight = null;
        }
      })();
      reconcileFlight = flight;
    }
    return reconcileFlight;
  }

  function reconcile(snapshot) {
    const supplied = arguments.length > 0;
    if (disposed) return Promise.resolve();
    if (!supplied) invalidatePassiveSnapshot();
    return enqueueReconcile(snapshot, supplied);
  }

  function schedule(needsFreshTarget = false, invalidate = true) {
    if (disposed) return;
    if (invalidate) invalidatePassiveSnapshot();
    if (needsFreshTarget) {
      targetRevision += 1;
      targetFreshRequired = true;
    }
    clearTimeout(timer);
    timerNeedsFreshTarget = timerNeedsFreshTarget || needsFreshTarget;
    timer = setTimeout(() => {
      timer = null; timerNeedsFreshTarget = false;
      void enqueueReconcile(undefined, false);
    }, debounceMs);
    timer.unref?.();
  }

  function watch() {
    if (disposed) return;
    for (const watcher of watchers.splice(0)) watcher?.dispose();
    watchError = null;
    try {
      const native = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(codexHome, 'memories{,/**}'));
      const changed = (uri) => {
        if (uri?.scheme && uri.scheme !== 'file') return;
        if (typeof uri?.fsPath !== 'string') return;
        const relative = path.relative(path.join(codexHome, 'memories'), uri.fsPath).replace(/\\/g, '/');
        const name = process.platform === 'win32' ? relative.toLowerCase() : relative;
        if (name === '' || name === 'memory_summary.md' || name === (process.platform === 'win32' ? 'memory.md' : 'MEMORY.md')
          || name === 'rollout_summaries' || /^rollout_summaries\/[^/]+\.md$/.test(name)
          || name === 'skills' || (process.platform === 'win32' ? /^skills\/[^/]+(?:\/skill\.md)?$/ : /^skills\/[^/]+(?:\/SKILL\.md)?$/).test(name)) schedule();
      };
      watchers.push(native, native.onDidCreate(changed), native.onDidChange(changed), native.onDidDelete(changed));
      const instructions = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(codexHome, 'AGENTS{,.override}.md'));
      const instructionsChanged = () => schedule(true);
      watchers.push(instructions, instructions.onDidCreate(instructionsChanged), instructions.onDidChange(instructionsChanged), instructions.onDidDelete(instructionsChanged));
      const parent = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path.dirname(codexHome), '*'));
      const homeChanged = (uri) => {
        if (typeof uri?.fsPath === 'string' && (!uri.scheme || uri.scheme === 'file') && path.relative(codexHome, uri.fsPath) === '') {
          watch(); schedule(true);
        }
      };
      watchers.push(parent, parent.onDidCreate(homeChanged), parent.onDidDelete(homeChanged));
    } catch (failure) {
      for (const watcher of watchers.splice(0)) watcher?.dispose();
      watchError = `Native Codex gate watching is unavailable: ${failure.message}. Periodic refresh remains active.`;
    }
  }

  async function review() {
    if (disposed || reviewing) return;
    reviewing = true;
    try {
      const report = await queue(inspect);
      if (disposed) return;
      if (!report.readable) { warn(report.target?.error || 'The Codex instruction target cannot be read.'); return; }
      const on = installed(report);
      if (!on && !report.canEnable) {
        warn(report.complete
          ? 'No explicit global gate sections were found. Native memory must declare scope: global in leading frontmatter and use paired <!-- gate --> / <!-- /gate --> markers outside code fences.'
          : `Native Codex gates cannot be installed: the source compilation is ${report.compilationState}.`);
        return;
      }
      const installAction = on ? 'Refresh gates' : 'Install gates';
      const choices = report.canEnable ? [installAction] : [];
      if (on) choices.push('Remove gates');
      const choice = await vscode.window.showInformationMessage(on ? 'Review native Codex memory gates' : 'Install native Codex memory gates?',
        { modal: true, detail: `${report.target.path}\n\n`
          + (report.complete ? (report.body || 'No explicit global sections remain in the current readable memory files.')
            : `Current sources are ${report.compilationState}. The installed instructions have been retained; they can still be removed.`)
          + '\n\nOnly explicitly marked global sections are compiled. While this extension is running, edits to those annotations automatically update this installed block. Remove stops automatic updates. Native source files and other instruction blocks are preserved. Start a new Codex session to load instruction changes.' }, ...choices);
      if (disposed || !choices.includes(choice)) return;
      const enabled = choice !== 'Remove gates';
      const result = await queue(async () => {
        if (disposed) return;
        return run('setCodexNativeGates', { enabled, fingerprint: enabled ? report.fingerprint : report.removalFingerprint });
      });
      if (disposed) return;
      await queue(inspect);
      if (disposed) return;
      if (result.on !== enabled || status.target?.error || Boolean(installed(status)) !== enabled
        || (enabled && (!status.target.current || status.bodyHash !== report.bodyHash))) {
        warn('The native Codex gate change could not be confirmed. Inspect the instruction target before trying again.');
        return;
      }
      error = null;
      vscode.window.showInformationMessage(enabled
        ? `AI Acolyte: installed ${result.count} native Codex gate sections. Start a new Codex session to load them.`
        : 'AI Acolyte: native Codex memory gates removed and automatic updates stopped. Start a new Codex session to load the change.');
    } catch (failure) { error = failure.message; warn(error); }
    finally {
      reviewing = false;
      if (reconcileNeeded) { reconcileNeeded = false; schedule(true); }
      publish();
    }
  }

  return {
    review, reconcile,
    status: () => ({ on: Boolean(installed(status)), count: status?.count ?? null,
      current: status?.target?.current === true, path: status?.target?.path || path.join(codexHome, 'AGENTS.md'),
      compilationState: status?.compilationState || 'pending', error: error || status?.target?.error || null, watchError }),
    activate() {
      if (disposed || active) return;
      active = true; watch();
      // The lint backstop runs on the same cadence and starts the shared corpus
      // read. Delay this fallback by one debounce window just like activation,
      // so either interval order coalesces instead of guaranteeing two scans.
      interval = setInterval(() => { watch(); schedule(false, false); }, reconcileMs);
      interval.unref?.();
      // Give the linter's activation read one debounce window to supply the
      // shared snapshot. Standalone use and a failed/disabled linter still run
      // independently when this timer fires.
      if (typeof readSnapshot === 'function') schedule(false, false);
      else void reconcile();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer); clearInterval(interval);
      for (const watcher of watchers.splice(0)) watcher?.dispose();
    },
  };
}

module.exports = { createCodexMemoryGatesUi };
