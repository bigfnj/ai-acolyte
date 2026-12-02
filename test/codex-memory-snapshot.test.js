'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createCodexMemorySnapshotReader,
  codexMemorySnapshotVersion,
} = require('../vscode-extension/codexMemorySnapshot');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function report(name) {
  return { name, nativeGates: { name: `${name}-gates` }, consolidation: { probes: { name } } };
}

test('a newer lint generation owns the shared snapshot while the old read remains unresolved', async () => {
  const first = deferred(), second = deferred(), calls = [], published = [];
  const reader = createCodexMemorySnapshotReader({
    read: (request) => { calls.push(request); return calls.length === 1 ? first.promise : second.promise; },
    updateProbes: (probes) => published.push(probes.name),
  });
  const oldRead = reader.read({ codexHome: 'C:\\selected', generation: 4 });
  const newRead = reader.read({ codexHome: 'C:\\selected', generation: 5 });
  const sharedConsumer = reader.read();
  assert.equal(calls.length, 2, 'a different lint generation cannot adopt the unresolved predecessor');
  assert.equal(sharedConsumer, newRead, 'unkeyed consumers join the newest read');
  assert.deepEqual(calls, [
    { codexHome: 'C:\\selected', probes: null, includeNativeGates: true },
    { codexHome: 'C:\\selected', probes: null, includeNativeGates: true },
  ]);
  const current = report('current');
  second.resolve(current);
  assert.equal(await newRead, current);
  assert.deepEqual(published, ['current']);
  const stale = report('stale');
  first.resolve(stale);
  assert.equal(await oldRead, stale, 'the original caller may still apply its own generation check');
  assert.deepEqual(published, ['current'], 'a late predecessor cannot replace the newest probe cache');
  assert.ok(codexMemorySnapshotVersion(current.nativeGates) > codexMemorySnapshotVersion(stale.nativeGates));
});

test('a target-fresh request starts a successor instead of joining an older shared read', async () => {
  const first = deferred(), second = deferred(), calls = [];
  const reader = createCodexMemorySnapshotReader({
    read: (request) => { calls.push(request); return calls.length === 1 ? first.promise : second.promise; },
  });
  const beforeTargetEdit = reader.read();
  const afterTargetEdit = reader.read({ fresh: true });
  assert.notEqual(afterTargetEdit, beforeTargetEdit);
  assert.equal(calls.length, 2);
  assert.equal('fresh' in calls[1], false, 'coordinator metadata does not cross the worker boundary');
  second.resolve(report('after-edit'));
  first.resolve(report('before-edit'));
  await Promise.all([beforeTargetEdit, afterTargetEdit]);
});

test('one invalidation excludes its predecessor while later consumers share the successor', async () => {
  const first = deferred(), second = deferred(), calls = [];
  const reader = createCodexMemorySnapshotReader({
    read: (request) => { calls.push(request); return calls.length === 1 ? first.promise : second.promise; },
  });
  const predecessor = reader.read();
  reader.invalidate();
  const successor = reader.read();
  const shared = reader.read();
  assert.notEqual(successor, predecessor);
  assert.equal(shared, successor, 'post-invalidation consumers share one successor');
  assert.equal(calls.length, 2);
  second.resolve(report('successor'));
  first.resolve(report('predecessor'));
  await Promise.all([predecessor, successor, shared]);
});

test('a keyed lint consumer joins a passive read started after the same invalidation', async () => {
  const pending = deferred();
  let calls = 0;
  const reader = createCodexMemorySnapshotReader({ read: () => { calls += 1; return pending.promise; } });
  reader.invalidate();
  const passive = reader.read();
  const lint = reader.read({ generation: 7 });
  assert.equal(lint, passive);
  assert.equal(calls, 1);
  pending.resolve(report('shared'));
  await lint;
});

test('an invalidated predecessor cannot publish probes before its successor starts', async () => {
  const first = deferred(), second = deferred(), published = [];
  let calls = 0;
  const reader = createCodexMemorySnapshotReader({
    read: () => ++calls === 1 ? first.promise : second.promise,
    updateProbes: probes => published.push(probes.name),
  });
  const predecessor = reader.read();
  reader.invalidate();
  first.resolve(report('predecessor'));
  await predecessor;
  assert.deepEqual(published, [], 'invalidation revokes probe publication even before a successor exists');
  const successor = reader.read();
  second.resolve(report('successor'));
  await successor;
  assert.deepEqual(published, ['successor']);
});

test('a predecessor activation cannot publish probes after a successor activates', async () => {
  const predecessor = deferred(), successor = deferred();
  let activation = 'predecessor', probes = { name: 'seed' };
  const oldReader = createCodexMemorySnapshotReader({
    read: () => predecessor.promise,
    getProbes: () => probes,
    updateProbes: (next) => { probes = next; },
    isCurrent: () => activation === 'predecessor',
  });
  const oldRead = oldReader.read();
  activation = 'successor';
  oldReader.dispose();
  const newReader = createCodexMemorySnapshotReader({
    read: () => successor.promise,
    getProbes: () => probes,
    updateProbes: (next) => { probes = next; },
    isCurrent: () => activation === 'successor',
  });
  const newRead = newReader.read();
  successor.resolve(report('successor'));
  await newRead;
  assert.deepEqual(probes, { name: 'successor' });
  predecessor.resolve(report('predecessor'));
  await oldRead;
  assert.deepEqual(probes, { name: 'successor' }, 'late predecessor completion cannot replace current probes');
  await assert.rejects(oldReader.read(), /disposed/);
});
