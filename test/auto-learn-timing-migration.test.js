'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { migrateAutoLearnTiming } = require('../vscode-extension/autoLearnTimingMigration');

const DEBOUNCE = 'autoLearn.debounceSeconds';
const INTERVAL = 'autoLearn.intervalMinutes';
const targets = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
const defaultValues = { [DEBOUNCE]: 120, [INTERVAL]: 15 };

function memento() {
  const values = new Map();
  return {
    get: (key, fallback) => values.has(key) ? structuredClone(values.get(key)) : fallback,
    update: async (key, value) => { values.set(key, structuredClone(value)); },
  };
}

function editor({
  user = {}, workspace = {}, folder = {}, globalState = memento(), workspaceState = memento(),
  workspaceFolders = [{ uri: { fsPath: '/project' } }], workspaceFile, beforeUpdate,
} = {}) {
  const writes = [];
  const config = {
    inspect: key => ({
      defaultValue: defaultValues[key], globalValue: user[key], workspaceValue: workspace[key],
      workspaceFolderValue: folder[key],
    }),
    async update(key, value, target) {
      assert.ok(target === targets.Global || target === targets.Workspace, 'both settings have window scope');
      if (beforeUpdate) await beforeUpdate({ key, value, target });
      writes.push({ key, value, target });
      const settings = target === targets.Global ? user : workspace;
      settings[key] = value;
    },
  };
  const vscode = {
    ConfigurationTarget: targets,
    workspace: {
      workspaceFolders, workspaceFile,
      getConfiguration(section) {
        assert.equal(section, 'permissionWildcarding');
        return config;
      },
    },
  };
  return {
    user, workspace, writes,
    run: (isCurrent = () => true) => migrateAutoLearnTiming(vscode, { globalState, workspaceState }, isCurrent),
  };
}

test('legacy values move at their own scope while other timing choices and multi-root folder files survive', async () => {
  const folder = { [DEBOUNCE]: 20, [INTERVAL]: 5 };
  const app = editor({
    user: { [DEBOUNCE]: 20, [INTERVAL]: 45 },
    workspace: { [DEBOUNCE]: 90, [INTERVAL]: 5 },
    folder, workspaceFolders: [{ uri: { fsPath: '/a' } }, { uri: { fsPath: '/b' } }],
    workspaceFile: { fsPath: '/example.code-workspace' },
  });
  await app.run();
  assert.deepEqual(app.user, { [DEBOUNCE]: 120, [INTERVAL]: 45 });
  assert.deepEqual(app.workspace, { [DEBOUNCE]: 90, [INTERVAL]: 15 });
  assert.deepEqual(folder, { [DEBOUNCE]: 20, [INTERVAL]: 5 });
  assert.equal(app.writes.length, 2);
});

test('unset and nonnumeric legacy lookalikes cause no writes and can be explicitly set later', async () => {
  const app = editor({ user: { [INTERVAL]: '5' }, workspace: { [DEBOUNCE]: '20' } });
  await app.run();
  assert.deepEqual(app.writes, []);
  Object.assign(app.user, { [INTERVAL]: 5, [DEBOUNCE]: 20 });
  Object.assign(app.workspace, { [INTERVAL]: 5, [DEBOUNCE]: 20 });
  await app.run();
  assert.deepEqual(app.writes, []);
});

test('every workspace gets its own first migration and the user migration is shared between windows', async () => {
  const user = { [DEBOUNCE]: 20 };
  const globalState = memento();
  const workspaceState = memento();
  const empty = editor({ user, globalState, workspaceState, workspaceFolders: [] });
  await empty.run();
  assert.deepEqual(empty.writes, [{ key: DEBOUNCE, value: 120, target: targets.Global }]);
  user[DEBOUNCE] = 20;

  const first = editor({ user, globalState, workspaceState, workspace: { [DEBOUNCE]: 20 } });
  await first.run();
  assert.deepEqual(first.writes, [{ key: DEBOUNCE, value: 120, target: targets.Workspace }]);
  first.workspace[DEBOUNCE] = 20;
  await first.run();
  assert.equal(first.workspace[DEBOUNCE], 20);

  const saved = editor({
    user, globalState, workspace: { [INTERVAL]: 5 },
    workspaceFile: { fsPath: '/empty.code-workspace' }, workspaceFolders: [],
  });
  await saved.run();
  assert.deepEqual(saved.writes, [{ key: INTERVAL, value: 15, target: targets.Workspace }]);
  assert.equal(user[DEBOUNCE], 20);
});

test('a failed setting write can retry without replaying a successful sibling key', async () => {
  let fail = true;
  const app = editor({
    user: { [DEBOUNCE]: 20, [INTERVAL]: 5 },
    beforeUpdate({ key }) { if (fail && key === DEBOUNCE) throw new Error('settings file is read-only'); },
  });
  await assert.rejects(app.run(), error => {
    assert.match(error.message, /user|global/i);
    assert.ok(error.message.includes(DEBOUNCE));
    return true;
  });
  assert.deepEqual(app.user, { [DEBOUNCE]: 20, [INTERVAL]: 15 });
  fail = false;
  app.user[INTERVAL] = 5;
  await app.run();
  assert.deepEqual(app.user, { [DEBOUNCE]: 120, [INTERVAL]: 5 });
  assert.equal(app.writes.length, 2);
});

test('a retired activation starts no more settings writes after its pending update settles', async () => {
  let active = true;
  const app = editor({
    user: { [DEBOUNCE]: 20, [INTERVAL]: 5 }, workspace: { [DEBOUNCE]: 20, [INTERVAL]: 5 },
    beforeUpdate() { active = false; },
  });
  await app.run(() => false);
  assert.deepEqual(app.writes, []);
  await app.run(() => active);
  assert.equal(app.writes.length, 1);
  await app.run();
  assert.deepEqual(app.user, defaultValues);
  assert.deepEqual(app.workspace, defaultValues);
  assert.equal(app.writes.length, 4);
});
