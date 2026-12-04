'use strict';

// The worker's operation gate. It is an allowlist rather than a passthrough so a
// malformed message cannot invoke an arbitrary manager method on a background
// thread, which means every operation the UI may need has to be listed --
// omitting one leaves a caller choosing between a rejected worker and an
// in-process call that blocks the extension host.
//
// A temp home in every case, including the rejection tests: `run` builds the
// manager BEFORE it validates the operation, so a bare `{}` would point the
// manager at the real ~/.claude.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { run } = require('../src/auto-learn-worker');

function options(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-wildcarding-worker-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return {
    home,
    statePath: path.join(home, '.claude', 'wildcarding', 'auto-learn-state.test.json'),
    codexRulesPath: path.join(home, '.codex', 'rules', 'permission-wildcarding.rules'),
  };
}

test('rebuildManagedHits reaches the manager on the worker thread', (t) => {
  // No policy file, so the answer is fixed: readPolicy reports absent, there is
  // no probe matcher, and the rebuild clears rather than counting. Asserting the
  // absolute report rather than "it did not throw" -- a gate that rejected the
  // operation and a manager that returned nothing are not the same outcome.
  const result = run({ operation: 'rebuildManagedHits', options: options(t) });
  assert.equal(result.policy, 'absent');
  assert.equal(result.degraded, false);
  assert.equal(result.rules, 0);
  assert.equal(result.prompts, 0);
});

test('Codex inventory and interrupted-removal recovery reach the worker manager', (t) => {
  const settings = options(t);
  fs.mkdirSync(path.dirname(settings.codexRulesPath), { recursive: true });
  fs.writeFileSync(settings.codexRulesPath, 'prefix_rule(pattern=["git", "status"], decision="allow")\n');
  const inventory = run({ operation: 'codexInventory', options: settings });
  assert.equal(inventory.rules.length, 1);
  assert.deepEqual(inventory.rules[0].pattern, ['git', 'status']);
  assert.equal(run({ operation: 'removeCodexRules', args: [{ resume: true }], options: settings }).changed, false);
});

// The worker's half of the orphaned-lock fix (2026-12-03): the token the runner puts in
// workerData.options must be the owner the manager writes into the policy lock, or the
// host's cleanup after a dead thread can never match it. Observed by intercepting the
// lock's own create-then-write, because the lock exists only while the call runs.
function captureLockWrites(t, lockPath) {
  const writes = [];
  const fds = new Set();
  const { openSync, writeFileSync } = fs;
  fs.openSync = function capturedOpen(file, flags, ...rest) {
    const fd = openSync.call(this, file, flags, ...rest);
    if (flags === 'wx' && path.resolve(String(file)) === path.resolve(lockPath)) fds.add(fd);
    return fd;
  };
  fs.writeFileSync = function capturedWrite(file, data, ...rest) {
    if (typeof file === 'number' && fds.delete(file)) writes.push(String(data));
    return writeFileSync.call(this, file, data, ...rest);
  };
  t.after(() => { fs.openSync = openSync; fs.writeFileSync = writeFileSync; });
  return writes;
}

test('the manager writes the runner-supplied token as the policy lock owner', (t) => {
  const settings = options(t);
  const lockPath = path.join(settings.home, '.claude', 'wildcarding', 'auto-learn-policy.lock');
  const lockOwner = 'ab'.repeat(16);
  const writes = captureLockWrites(t, lockPath);

  run({ operation: 'rebuildManagedHits', options: { ...settings, lockOwner } });
  assert.equal(writes.length, 1, 'precondition: the operation took the policy lock exactly once');
  // MUTATION: drop `owner: options.lockOwner` from the manager's createPolicyLock call.
  assert.equal(JSON.parse(writes[0]).owner, lockOwner,
    'witness:lock-token -- the manager did not stamp the lock with the token it was handed');
  assert.equal(fs.existsSync(lockPath), false, 'and released it on the way out');

  // CONTROL: the CLI and in-process callers pass no token, and keep a fresh one each time.
  run({ operation: 'rebuildManagedHits', options: settings });
  assert.equal(writes.length, 2);
  assert.notEqual(JSON.parse(writes[1]).owner, lockOwner);

  assert.throws(() => run({ operation: 'rebuildManagedHits', options: { ...settings, lockOwner: 'nope' } }),
    /owner must be 32 lowercase hexadecimal/, 'a token that could never match is refused, not written');
});

test('an unlisted manager method is refused before it runs', (t) => {
  // `status` exists on the manager and is deliberately NOT routed through the
  // worker: it is cheap, read-only, and the UI calls it synchronously. The gate
  // has to refuse a real method, not just a typo.
  assert.throws(
    () => run({ operation: 'status', options: options(t) }),
    /Unsupported Auto Learn worker operation: status/,
  );
});

test('Codex restore inventory and interrupted-restore recovery reach the worker manager', (t) => {
  const settings = options(t);
  settings.codexHome = path.join(settings.home, '.codex');
  fs.mkdirSync(path.dirname(settings.codexRulesPath), { recursive: true });
  fs.writeFileSync(settings.codexRulesPath, 'prefix_rule(pattern=["git", "status"], decision="allow")\n');
  run({ operation: 'codexInventory', options: settings });
  fs.unlinkSync(settings.codexRulesPath);
  const inventory = run({ operation: 'codexRestoreInventory', options: settings });
  assert.equal(inventory.files[0].restore.length, 1, 'WITNESS worker restore inventory reaches retained policy');
  assert.equal(run({ operation: 'restoreCodexRules', args: [{ resume: true }], options: settings }).changed, false);
});

test('an operation that does not exist at all is refused', (t) => {
  assert.throws(
    () => run({ operation: 'nope', options: options(t) }),
    /Unsupported Auto Learn worker operation: nope/,
  );
  // A missing operation must be refused too, or `data.operation` being undefined
  // would index the manager with `undefined` and fail as a TypeError instead.
  assert.throws(
    () => run({ options: options(t) }),
    /Unsupported Auto Learn worker operation: undefined/,
  );
});

test('reviewed Codex inventory and explicit recovery reach the worker manager', (t) => {
  const settings = options(t);
  settings.codexHome = path.join(settings.home, '.codex');
  fs.mkdirSync(path.dirname(settings.codexRulesPath), { recursive: true });
  fs.writeFileSync(settings.codexRulesPath, 'prefix_rule(pattern=["git", "status", "--short"], decision="allow")\n');
  const inventory = run({ operation: 'codexApprovalInventory', args: ['stored-widening'], options: settings });
  assert.equal(inventory.plans.length, 1, 'WITNESS worker reaches stored approval proposal');
  assert.deepEqual(inventory.plans[0].target.pattern, ['git', 'status']);
  assert.equal(run({ operation: 'approveCodexRules', args: [{ resume: true }], options: settings }).changed, false);
});

test('Codex MCP worker routes reach distinct evidence and recovery checks without starting a model', (t) => {
  const settings = options(t);
  settings.codexHome = path.join(settings.home, '.codex');
  const view = run({ operation: 'codexMcpInventory', options: settings });
  assert.deepEqual(view, { candidates: [], receipts: [], pending: null });
  for (const operation of ['planCodexMcp', 'approveCodexMcp']) {
    assert.throws(() => run({ operation, args: [{ key: 'not-observed' }], options: settings }), /not a reviewable Codex MCP candidate/);
  }
  assert.throws(() => run({ operation: 'undoCodexMcp', args: [{}], options: settings }), /Select a saved Codex MCP approval/);
  assert.throws(() => run({ operation: 'recoverCodexMcp', args: [{ id: 'missing', acceptedHash: 'no' }], options: settings }), /pending selection changed/);
});
