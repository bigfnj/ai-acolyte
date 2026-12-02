'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeDir } = require('./helpers/remove-dir');
const Module = require('node:module');

function disposable() { return { dispose() {} }; }

// Purge extension.js AND every src/ module it pulls in.
//
// `delete require.cache[extensionPath]` alone is not isolation. Every function in
// src/ that defaults a home — `setGuidanceAll(on, { home = os.homedir() })` is the
// one that exposed this — resolves that default against ITS OWN `os` binding, and
// that binding is whatever the Module._load stub returned the first time the module
// was required. Purging only extension.js leaves all 20-odd src/ modules in the
// cache holding the FIRST test's stub, so the second test's activation writes into
// the first test's home.
//
// Measured: an `fs` trace of this file showed test 1's home deleted at 61 ms and
// then re-created at 72 ms by test 2's activate() -> ensureGuidance ->
// setGuidanceAll, leaving one directory in %TEMP% per run. The leak was the
// symptom; the isolation failure is the defect, because it means anything test 2
// asserts about the home was being asserted against a deleted directory.
//
// Same implementation as test/extension-lifecycle-async.test.js's purge().
function purgeProjectModules(extensionPath, rootSrc) {
  const extensionDir = path.dirname(extensionPath) + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(rootSrc + path.sep) || key.startsWith(extensionDir)) {
      delete require.cache[key];
    }
  }
}

// And a SEPARATE assertion, at the load site, that the purge really ran before it. The
// purge is a statement: delete it and nothing goes red, because the next harness simply
// re-uses the previous one's stub and keeps passing on inputs that no longer reach the
// code under test. Two statements, so the condition is falsifiable on its own.
function assertFreshProjectCache(extensionPath, rootSrc) {
  const extensionDir = path.dirname(extensionPath) + path.sep;
  const stale = Object.keys(require.cache)
    .filter((key) => key.startsWith(rootSrc + path.sep) || key.startsWith(extensionDir))
    .map((key) => path.basename(key))
    .sort();
  assert.deepEqual(stale, [],
    'project modules are still cached from before this harness installed its mocks, so they '
    + `will resolve an earlier home: ${stale.join(', ')}`);
}

test('off settings remove shadowed Codex guidance and gates on activation and configuration events', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acolyte-shadowed-instructions-'));
  const home = path.join(root, 'home');
  const codexHome = path.join(root, 'custom-codex');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(home, '.claude', 'gates.generated.md'), '## Standing gates (1 memories, managed)\n- Fixture gate\n');
  const regular = path.join(codexHome, 'AGENTS.md');
  const override = path.join(codexHome, 'AGENTS.override.md');
  const userText = '# Base user instructions\nKeep this text.\n';
  const overrideText = '# Active override instructions\nKeep this too.\n';
  const { applyGuidance } = require('../src/agent-guidance');
  const { makeGatesBlock } = require('../src/agent-gates');
  const hidden = makeGatesBlock(home).apply(applyGuidance(userText, true).text, true).text;
  fs.writeFileSync(regular, hidden);
  fs.writeFileSync(override, overrideText);
  const configurationHandlers = [];
  const off = new Set(['guidance.enabled', 'gates.enabled', 'autoLearn.enabled']);
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    RelativePattern: class RelativePattern { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    StatusBarAlignment: { Right: 2 }, ThemeColor: class ThemeColor {},
    Uri: { file: (fsPath) => ({ fsPath }) },
    commands: { registerCommand: disposable, executeCommand() {} },
    window: {
      createStatusBarItem: () => ({ hide() {}, show() {}, dispose() {} }),
      registerWebviewViewProvider: disposable, setStatusBarMessage() {},
      showErrorMessage() {}, showInformationMessage() {}, showWarningMessage() {},
    },
    workspace: {
      isTrusted: true, workspaceFolders: [{ uri: { fsPath: path.join(root, 'workspace') } }],
      createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }),
      // `off` is the USER's setting, so inspect() reports it there too: the two instruction-file
      // switches are machine-scoped and read from globalValue alone (S2 of the final pre-tag audit).
      getConfiguration: () => ({ get: (key, fallback) => off.has(key) ? false : fallback,
        inspect: (key) => (off.has(key) ? { globalValue: false } : {}), update: async () => {} }),
      onDidChangeConfiguration(handler) { configurationHandlers.push(handler); return disposable(); },
      onDidChangeWorkspaceFolders: disposable,
    },
  };
  const extensionPath = require.resolve('../vscode-extension/extension');
  const rootSrc = path.resolve(__dirname, '..', 'src');
  const originalLoad = Module._load;
  const originalHomeEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'CODEX_HOME'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome });
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    if (request === 'os') return { ...os, homedir: () => home };
    if (parent?.filename === extensionPath && request.startsWith('./src/')) {
      return originalLoad.call(this, path.join(rootSrc, request.slice('./src/'.length)), parent, isMain);
    }
    if (request === './memoryLint' && parent?.filename === extensionPath) return {
      MemoryLint: class MemoryLint { activate() {} onReconcile() { return disposable(); } },
      memoryReport: () => ({ conf: {}, dir: null, report: null }), discoverDirs: () => [],
      memoryStoreDir: () => null,
      cfg: () => ({ enabled: true, dir: '', lineBudget: 300, totalBudget: 12000, maxLines: 200 }),
    };
    return originalLoad.call(this, request, parent, isMain);
  };
  let extension;
  try {
    purgeProjectModules(extensionPath, rootSrc);
    assertFreshProjectCache(extensionPath, rootSrc);
    extension = require(extensionPath);
    extension.activate({ subscriptions: [] });
    assert.equal(fs.readFileSync(regular, 'utf8'), userText,
      'WITNESS activation must remove both hidden managed blocks even when the active override is off');
    assert.equal(fs.readFileSync(override, 'utf8'), overrideText);
    fs.writeFileSync(regular, hidden);
    for (const handler of configurationHandlers) handler({ affectsConfiguration: (name) =>
      name === 'permissionWildcarding.guidance' || name === 'permissionWildcarding.gates' });
    assert.equal(fs.readFileSync(regular, 'utf8'), userText,
      'configuration events must also remove both hidden managed blocks while off');
    assert.equal(fs.readFileSync(override, 'utf8'), overrideText);
    assert.equal(fs.existsSync(path.join(home, '.codex')), false, 'custom profile reconciliation leaves the default profile absent');
  } finally {
    try { await extension?.deactivate?.(); } catch { /* always release deferred work */ }
    Module._load = originalLoad;
    for (const [key, value] of Object.entries(originalHomeEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    purgeProjectModules(extensionPath, rootSrc);
    await removeDir(root);
  }
});

// The unattended instruction-file writers: activation runs ensureGuidance and ensureGates,
// and nobody is there to retry a dropped write except the next activation or recompile.
// So they pass `inPlaceFallback: false` (src/agent-guidance.js setGuidance): a CLAUDE.md
// held through every rename attempt is left byte-identical and reported, never truncated
// and refilled while a session may be loading it. ensureGates logs each failed target to
// the extension's output channel, because on this path nobody is shown the error.
test('activation never writes a held CLAUDE.md in place, and logs each gates target that failed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acolyte-held-instructions-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'gates.generated.md'), '## Standing gates (1 memories, managed)\n- Fixture gate\n');
  const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
  fs.writeFileSync(claudeMd, '# Mine\n');
  const channelLines = [];
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    RelativePattern: class RelativePattern { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    StatusBarAlignment: { Right: 2 }, ThemeColor: class ThemeColor {},
    Uri: { file: (fsPath) => ({ fsPath }) },
    commands: { registerCommand: disposable, executeCommand() {} },
    window: {
      createStatusBarItem: () => ({ hide() {}, show() {}, dispose() {} }),
      createOutputChannel: () => ({ appendLine: (line) => channelLines.push(line), append() {}, clear() {}, show() {}, dispose() {} }),
      registerWebviewViewProvider: disposable, setStatusBarMessage() {},
      showErrorMessage() {}, showInformationMessage() {}, showWarningMessage() {},
    },
    workspace: {
      isTrusted: true, workspaceFolders: [{ uri: { fsPath: path.join(root, 'workspace') } }],
      createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }),
      // Guidance and gates at their defaults (on); Auto Learn off, so no scan runs.
      getConfiguration: () => ({ get: (key, fallback) => key === 'autoLearn.enabled' ? false : fallback,
        inspect: () => ({}), update: async () => {} }),
      onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
    },
  };
  // Every rename onto CLAUDE.md fails, as it does while another process holds it open.
  const realRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.resolve(String(to)) === path.resolve(claudeMd)) {
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
    }
    return realRename(from, to);
  });
  t.mock.method(process, 'emitWarning', () => {});
  const extensionPath = require.resolve('../vscode-extension/extension');
  const rootSrc = path.resolve(__dirname, '..', 'src');
  const originalLoad = Module._load;
  const originalHomeEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'CODEX_HOME'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(root, 'no-codex') });
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    if (request === 'os') return { ...os, homedir: () => home };
    if (parent?.filename === extensionPath && request.startsWith('./src/')) {
      return originalLoad.call(this, path.join(rootSrc, request.slice('./src/'.length)), parent, isMain);
    }
    if (request === './memoryLint' && parent?.filename === extensionPath) return {
      MemoryLint: class MemoryLint { activate() {} onReconcile() { return disposable(); } },
      memoryReport: () => ({ conf: {}, dir: null, report: null }), discoverDirs: () => [],
      memoryStoreDir: () => null,
      cfg: () => ({ enabled: true, dir: '', lineBudget: 300, totalBudget: 12000, maxLines: 200 }),
    };
    return originalLoad.call(this, request, parent, isMain);
  };
  let extension;
  try {
    purgeProjectModules(extensionPath, rootSrc);
    assertFreshProjectCache(extensionPath, rootSrc);
    extension = require(extensionPath);
    extension.activate({ subscriptions: [] });
    assert.equal(fs.readFileSync(claudeMd, 'utf8'), '# Mine\n',
      'WITNESS the held CLAUDE.md keeps every byte: neither the guidance nor the gates write fell back to in place');
    assert.deepEqual(fs.readdirSync(path.dirname(claudeMd)).filter((name) => name.endsWith('.tmp')), [],
      'and no temp file was left beside it');

    // MUTATION: drop `{ inPlaceFallback: false }` from ensureGates' setGatesAll call (or
    // from ensureGuidance's setGuidanceAll call) in vscode-extension/extension.js and the
    // WITNESS fails: CLAUDE.md is rewritten in place with the block.

    const logged = channelLines.filter((line) => /memory gates: claude /.test(line));
    assert.equal(logged.length, 1, `one line for the one gates target that failed: ${JSON.stringify(channelLines)}`);
    assert.match(logged[0], /^\[\d{4}-\d\d-\d\dT[^\]]+\] memory gates: claude \(~[\\/]\.claude[\\/]CLAUDE\.md\): .*stayed held through \d+ rename attempts/);

    // MUTATION: delete the `if (failed.length)` logging block in ensureGates and the count
    // above is 0: the error is dropped exactly as it was before.
  } finally {
    try { await extension?.deactivate?.(); } catch { /* always release deferred work */ }
    Module._load = originalLoad;
    for (const [key, value] of Object.entries(originalHomeEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    purgeProjectModules(extensionPath, rootSrc);
    await removeDir(root);
  }
});

// `agents:` (2026-10-14). A compile that gives Claude no gates (each one names Codex) is fully
// installed when AGENTS.md holds Codex's block and CLAUDE.md holds none. Activation must read
// that as settled and write nothing, and the gates toggle must read it as installed, so it
// offers removal instead of an install that can never complete.
test('a per-agent install with no Claude gates is settled on activation, and the toggle offers removal', async (t) => {
  const crypto = require('node:crypto');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acolyte-per-agent-gates-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const body = '- Codex only.';
  const sha = crypto.createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 16);
  const section = `<!-- generated by recall.py --gates-compile; sha ${sha} -->\n## Standing gates (1 memories, managed)\n\n${body}\n`;
  fs.writeFileSync(path.join(home, '.claude', 'gates.generated.md'),
    `<!-- generated by recall.py --gates-compile; per agent: claude 0, codex ${Buffer.byteLength(section)} -->\n${section}`);
  const claudeMd = path.join(home, '.claude', 'CLAUDE.md');
  const agentsMd = path.join(home, '.codex', 'AGENTS.md');
  const { makeGatesBlock } = require('../src/agent-gates');
  fs.writeFileSync(claudeMd, '# Mine\n');
  fs.writeFileSync(agentsMd, makeGatesBlock(home, section.trim()).apply('# Mine\n', true).text);
  const handlers = new Map();
  const warnings = [];
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    RelativePattern: class RelativePattern { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    StatusBarAlignment: { Right: 2 }, ThemeColor: class ThemeColor {},
    Uri: { file: (fsPath) => ({ fsPath }) },
    commands: { registerCommand: (id, fn) => { handlers.set(id, fn); return disposable(); }, executeCommand() {} },
    window: {
      createStatusBarItem: () => ({ hide() {}, show() {}, dispose() {} }),
      registerWebviewViewProvider: disposable, setStatusBarMessage() {},
      showErrorMessage() {}, showInformationMessage() {},
      // Cancel every modal: the question is which one the toggle asks.
      showWarningMessage: async (message) => { warnings.push(message); return undefined; },
    },
    workspace: {
      isTrusted: true, workspaceFolders: [{ uri: { fsPath: path.join(root, 'workspace') } }],
      createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }),
      // Gates at their default (on); guidance and Auto Learn off, so only the gates write.
      getConfiguration: () => ({ get: (key, fallback) => (key === 'autoLearn.enabled' || key === 'guidance.enabled' ? false : fallback),
        inspect: (key) => (key === 'guidance.enabled' ? { globalValue: false } : {}), update: async () => {} }),
      onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
    },
  };
  t.mock.method(process, 'emitWarning', () => {});
  const extensionPath = require.resolve('../vscode-extension/extension');
  const rootSrc = path.resolve(__dirname, '..', 'src');
  const originalLoad = Module._load;
  const originalHomeEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'CODEX_HOME'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex') });
  // Every setGatesAll the extension makes, counted, through the real module.
  const writes = [];
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    if (request === 'os') return { ...os, homedir: () => home };
    if (parent?.filename === extensionPath && request === './src/agent-gates') {
      const real = originalLoad.call(this, path.join(rootSrc, 'agent-gates'), parent, isMain);
      return { ...real, setGatesAll: (on, options) => { writes.push(on); return real.setGatesAll(on, options); } };
    }
    if (parent?.filename === extensionPath && request.startsWith('./src/')) {
      return originalLoad.call(this, path.join(rootSrc, request.slice('./src/'.length)), parent, isMain);
    }
    if (request === './memoryLint' && parent?.filename === extensionPath) return {
      MemoryLint: class MemoryLint { activate() {} onReconcile() { return disposable(); } },
      memoryReport: () => ({ conf: {}, dir: null, report: null }), discoverDirs: () => [],
      memoryStoreDir: () => null,
      cfg: () => ({ enabled: true, dir: '', lineBudget: 300, totalBudget: 12000, maxLines: 200 }),
    };
    return originalLoad.call(this, request, parent, isMain);
  };
  let extension;
  const before = { claude: fs.readFileSync(claudeMd, 'utf8'), codex: fs.readFileSync(agentsMd, 'utf8') };
  try {
    purgeProjectModules(extensionPath, rootSrc);
    assertFreshProjectCache(extensionPath, rootSrc);
    extension = require(extensionPath);
    extension.activate({ subscriptions: [] });
    assert.deepEqual(writes, [], 'a settled per-agent install is not rewritten on activation');
    assert.equal(fs.readFileSync(claudeMd, 'utf8'), before.claude);
    assert.equal(fs.readFileSync(agentsMd, 'utf8'), before.codex);

    await handlers.get('permission-wildcarding.toggleGates')();
    assert.deepEqual(warnings, ['Remove memory gates?'], 'the toggle reads the install as complete and offers off');
    assert.deepEqual(writes, [], 'and the cancelled modal wrote nothing');

    // MUTATION: in ensureGates, `wants = () => want` and activation calls setGatesAll; in
    // toggleGates, `installed = (state) => state.on && state.current` and the toggle skips the
    // removal modal for an install it can never complete, because Claude has no gates.
  } finally {
    try { await extension?.deactivate?.(); } catch { /* always release deferred work */ }
    Module._load = originalLoad;
    for (const [key, value] of Object.entries(originalHomeEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    purgeProjectModules(extensionPath, rootSrc);
    await removeDir(root);
  }
});

test('extension activates with mocked VS Code and deactivates without live policy access', async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-wildcarding-extension-'));
  const commands = new Map();
  const watchers = [];
  const warnings = [];
  const settings = { 'autoLearn.enabled': true };
  let configReads = 0;
  let configurationHandler;
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    RelativePattern: class RelativePattern {
      constructor(base, pattern) { this.base = base; this.pattern = pattern; }
    },
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
    Uri: { file: (fsPath) => ({ fsPath }) },
    commands: {
      registerCommand(id, handler) { commands.set(id, handler); return disposable(); },
      executeCommand() {},
    },
    window: {
      createStatusBarItem() {
        return { hide() {}, show() {}, dispose() {} };
      },
      registerWebviewViewProvider() { return disposable(); },
      setStatusBarMessage() {},
      showErrorMessage() {},
      showInformationMessage() {},
      showWarningMessage(message) { warnings.push(message); },
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: path.join(tempHome, 'workspace') } }],
      createFileSystemWatcher(pattern) {
        const watcher = {
          pattern, onDidChange(handler) { this.change = handler; }, onDidCreate() {}, onDidDelete() {}, dispose() {},
        };
        watchers.push(watcher);
        return watcher;
      },
      getConfiguration() {
        configReads++;
        return {
          get: (key, fallback) => settings[key] ?? fallback,
          inspect: () => ({}), update: async () => {},
        };
      },
      onDidChangeConfiguration(handler) {
        configurationHandler = handler;
        return disposable();
      },
      onDidChangeWorkspaceFolders() { return disposable(); },
    },
  };

  const extensionPath = require.resolve('../vscode-extension/extension');
  const rootSrc = path.resolve(__dirname, '..', 'src');
  const originalLoad = Module._load;
  const originalHomeEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'CODEX_HOME'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, { HOME: tempHome, USERPROFILE: tempHome, CODEX_HOME: path.join(tempHome, '.codex') });
  // Timer bookkeeping, because the autoLearn configuration listener has no
  // return value and no vscode-facing effect this mock can see — its whole job
  // is timers. Intervals as well as timeouts: resetAutoLearnTimer's periodic
  // scan is the one that shows the setting was RE-READ. `unref` so an interval
  // armed by an activation that never reaches deactivate (an assertion failing
  // first) cannot hold the test runner open.
  const timers = { timeouts: 0, intervals: 0, intervalsCleared: 0 };
  const realSetTimeout = global.setTimeout;
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  global.setTimeout = (...args) => {
    timers.timeouts += 1;
    timers.lastTimeoutMs = args[1];
    return realSetTimeout(...args);
  };
  global.setInterval = (...args) => {
    timers.intervals += 1;
    timers.lastIntervalMs = args[1];
    const handle = realSetInterval(...args);
    if (typeof handle?.unref === 'function') handle.unref();
    return handle;
  };
  global.clearInterval = (...args) => { timers.intervalsCleared += 1; return realClearInterval(...args); };
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    if (request === 'os') return { ...os, homedir: () => tempHome };
    if (parent?.filename === extensionPath && request.startsWith('./src/')) {
      return originalLoad.call(this, path.join(rootSrc, request.slice('./src/'.length)), parent, isMain);
    }
    if (request === './memoryLint' && parent?.filename === extensionPath) {
      return {
        MemoryLint: class MemoryLint { activate() {} onReconcile() { return { dispose() {} }; } },
        memoryReport: () => ({ conf: {}, dir: null, report: null }),
        memoryStoreDir: () => null,
        cfg: () => ({ enabled: true, dir: '', lineBudget: 300, totalBudget: 12000, maxLines: 200 }),
        discoverDirs: () => [],
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  let extension;
  try {
    purgeProjectModules(extensionPath, rootSrc);
    assertFreshProjectCache(extensionPath, rootSrc);
    extension = require(extensionPath);
    const context = { subscriptions: [] };
    extension.activate(context);
    assert.equal(commands.has('permission-wildcarding.scanHistory'), true);
    assert.equal(commands.has('permission-wildcarding.autoLearnScan'), true);
    assert.equal(commands.has('permission-wildcarding.autoLearnWhy'), true);
    assert.equal(commands.has('permission-wildcarding.autoLearnReview'), true);
    assert.equal(commands.has('permission-wildcarding.autoLearnApplySafe'), true);
    assert.ok(watchers.length >= 3);
    // The autoLearn configuration listener, asserted on what it DOES.
    //
    // A no-op listener once left changed settings inactive until reload. The mock
    // keeps only the last registered listener, so recording the timers also catches
    // a registration-order change that leaves the localDrain handler here. Neither
    // mutation throws when the configuration event is delivered.
    const armed = { ...timers };
    configurationHandler({
      affectsConfiguration: (name) => name === 'permissionWildcarding.autoLearn',
    });
    // scheduleAutoLearn(100). `dashboard?.refresh()` contributes nothing here:
    // no webview view is ever resolved in this mock, so refresh() returns on
    // `!this.view` before it debounces.
    assert.ok(timers.timeouts - armed.timeouts >= 1,
      'an autoLearn configuration change arms a debounced rescan');
    assert.equal(timers.intervalsCleared - armed.intervalsCleared, 1,
      'and clears the periodic scan interval before re-arming it');
    assert.equal(timers.intervals - armed.intervals, 1,
      'and re-arms it, because autoLearn.enabled is still true');
    const historyWatcher = watchers.find((watcher) => watcher.pattern.pattern === 'sessions/**/*.jsonl');
    const readsBeforeAppend = configReads;
    const timersBeforeAppend = timers.timeouts;
    historyWatcher.change();
    assert.equal(configReads, readsBeforeAppend, 'a transcript append uses the configured debounce without rereading settings');
    assert.equal(timers.timeouts, timersBeforeAppend + 1);
    assertScanTiming(timers, settings, configurationHandler, historyWatcher);

    // Then that it RE-READS the setting rather than reusing what activate() saw.
    // Switching Auto Learn off has to stop the periodic scan; a handler that
    // ignored the event would leave a 5-minute timer scanning history for a
    // feature the user just turned off.
    settings['autoLearn.enabled'] = false;
    const disabled = { ...timers };
    configurationHandler({
      affectsConfiguration: (name) => name === 'permissionWildcarding.autoLearn',
    });
    assert.equal(timers.intervalsCleared - disabled.intervalsCleared, 1,
      'disabling autoLearn clears the periodic scan interval');
    assert.equal(timers.intervals - disabled.intervals, 0,
      'and does not re-arm one');
    historyWatcher.change();
    assert.equal(timers.timeouts, disabled.timeouts, 'disabling Auto Learn and subsequent appends schedule no scan');

    await commands.get('permission-wildcarding.autoLearnReview')();
    await commands.get('permission-wildcarding.autoLearnApplySafe')();
    assert.deepEqual(warnings.slice(-2), [
      'Auto Learn is off. Turn it on with "AI Acolyte: Toggle Auto Learn" or the Auto Learn card before reviewing candidates.',
      'Auto Learn is off. Turn it on with "AI Acolyte: Toggle Auto Learn" or the Auto Learn card before applying policy.',
    ]);
    await extension.deactivate();
  } finally {
    // Unconditional, and a second call is a no-op — the same guard the leak test
    // below carries, for the same reason. An assertion above now CAN fail, and
    // when it does `activate`'s deferred recall check is still armed: ten
    // seconds later it spawns python against a torn-down extension and
    // re-creates the home directory this block just deleted. That is one leaked
    // %TEMP% directory and a ten-second test per failure.
    try { await extension?.deactivate?.(); } catch { /* already down */ }
    global.setTimeout = realSetTimeout;
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
    Module._load = originalLoad;
    for (const [key, value] of Object.entries(originalHomeEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    purgeProjectModules(extensionPath, rootSrc);
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

// Three lifecycle leaks the audit found, none of which any test could see.
// Kept as its own mock rather than sharing the one above: a lifecycle test
// needs to count creations and disposals, and duplicating a mock is far cheaper
// than breaking the activation test that already works.
test('activation does not leak channels, watchers or timers', async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-wildcarding-leak-'));
  const commands = new Map();
  const channels = [];
  const watchers = [];
  const timers = { timeouts: new Map(), intervals: new Map() };
  let folderHandler;
  let dashboardProvider;

  // A policy that cannot be parsed reports `degraded`, which is the cheapest
  // fixture that gets past the early returns in showAutoLearnBlocked and
  // actually reaches the output channel.
  fs.mkdirSync(path.join(tempHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(tempHome, '.claude', 'remote-settings.json'), '{ not json');

  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    RelativePattern: class RelativePattern {
      constructor(base, pattern) { this.base = base; this.pattern = pattern; }
    },
    StatusBarAlignment: { Right: 2, Left: 1 },
    ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
    Uri: { file: (fsPath) => ({ fsPath }) },
    commands: {
      registerCommand(id, handler) { commands.set(id, handler); return disposable(); },
      executeCommand() {},
    },
    window: {
      createStatusBarItem() { return { hide() {}, show() {}, dispose() {} }; },
      createOutputChannel(name) {
        const channel = { name, disposed: false, appendLine() {}, clear() {}, show() {}, dispose() { this.disposed = true; } };
        channels.push(channel);
        return channel;
      },
      registerWebviewViewProvider(_viewId, provider) { dashboardProvider = provider; return disposable(); },
      setStatusBarMessage() {}, showErrorMessage() {},
      showInformationMessage() {}, showWarningMessage() {},
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: path.join(tempHome, 'workspace') } }],
      createFileSystemWatcher(pattern) {
        const watcher = {
          pattern, disposed: false,
          onDidChange() {}, onDidCreate() {}, onDidDelete() {},
          dispose() { this.disposed = true; },
        };
        watchers.push(watcher);
        return watcher;
      },
      getConfiguration() {
        return { get: (key, fallback) => fallback, inspect: () => ({}), update: async () => {} };
      },
      onDidChangeConfiguration() { return disposable(); },
      onDidChangeWorkspaceFolders(handler) { folderHandler = handler; return disposable(); },
    },
  };

  const extensionPath = require.resolve('../vscode-extension/extension');
  const rootSrc = path.resolve(__dirname, '..', 'src');
  const originalLoad = Module._load;
  const originalHomeEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'CODEX_HOME'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, { HOME: tempHome, USERPROFILE: tempHome, CODEX_HOME: path.join(tempHome, '.codex') });
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  global.setTimeout = (callback, ms, ...args) => {
    let handle;
    const record = { kind: 'timeout', ms, active: true, cleared: false, fired: false };
    handle = realSetTimeout((...firedArgs) => {
      record.active = false;
      record.fired = true;
      return callback(...firedArgs);
    }, ms, ...args);
    timers.timeouts.set(handle, record);
    return handle;
  };
  global.setInterval = (callback, ms, ...args) => {
    const record = { kind: 'interval', ms, active: true, cleared: false, fires: 0 };
    const handle = realSetInterval((...firedArgs) => {
      record.fires += 1;
      return callback(...firedArgs);
    }, ms, ...args);
    timers.intervals.set(handle, record);
    return handle;
  };
  const markCleared = (handle) => {
    const record = timers.timeouts.get(handle) || timers.intervals.get(handle);
    if (record) { record.active = false; record.cleared = true; }
  };
  global.clearTimeout = (handle) => { markCleared(handle); return realClearTimeout(handle); };
  global.clearInterval = (handle) => { markCleared(handle); return realClearInterval(handle); };
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    if (request === 'os') return { ...os, homedir: () => tempHome };
    if (parent?.filename === extensionPath && request.startsWith('./src/')) {
      return originalLoad.call(this, path.join(rootSrc, request.slice('./src/'.length)), parent, isMain);
    }
    if (request === './memoryLint' && parent?.filename === extensionPath) {
      return {
        MemoryLint: class MemoryLint { activate() {} onReconcile() { return { dispose() {} }; } },
        memoryReport: () => ({ conf: {}, dir: null, report: null }),
        memoryStoreDir: () => null,
        cfg: () => ({ enabled: true, dir: '', lineBudget: 300, totalBudget: 12000, maxLines: 200 }),
        discoverDirs: () => [],
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  let extension;
  try {
    purgeProjectModules(extensionPath, rootSrc);
    assertFreshProjectCache(extensionPath, rootSrc);
    extension = require(extensionPath);
    const context = { subscriptions: [] };
    extension.activate(context);

    // Resolve a real dashboard-shaped view so both lifecycle-only handles are
    // present: its debounced first push and the active-sessions minute interval.
    // Counting clear calls never exercised either path.
    assert.ok(dashboardProvider, 'the dashboard provider was registered');
    dashboardProvider.resolveWebviewView({
      visible: true,
      webview: {
        options: null, html: null,
        onDidReceiveMessage() { return disposable(); },
        postMessage() { return Promise.resolve(true); },
      },
      onDidDispose() { return disposable(); },
      onDidChangeVisibility() { return disposable(); },
    });

    // One channel for the extension, not one per invocation. Three sites used
    // to create one every time and never dispose it, including a palette
    // command with no call limit.
    await commands.get('permission-wildcarding.autoLearnShowBlocked')();
    await commands.get('permission-wildcarding.autoLearnShowBlocked')();
    await commands.get('permission-wildcarding.autoLearnShowBlocked')();
    assert.equal(channels.length, 1, 'the output channel is created once, not per call');

    // A folder change re-attaches the local watchers. Each one used to be
    // pushed into context.subscriptions as well as the local list, and only
    // the local list was drained, so the array grew for the life of the window.
    assert.equal(typeof folderHandler, 'function', 'the folder handler is registered');
    const subscriptionsAfterActivate = context.subscriptions.length;
    const watchersAfterActivate = watchers.length;
    for (let round = 0; round < 5; round += 1) folderHandler();
    assert.equal(context.subscriptions.length, subscriptionsAfterActivate,
      'context.subscriptions does not grow with every folder change');
    assert.ok(watchers.length > watchersAfterActivate, 'new watchers really were created');
    assert.equal(watchers.filter((w) => !w.disposed).length, watchersAfterActivate,
      'every superseded watcher was disposed rather than pinned');

    // Re-arm the dashboard debounce immediately before teardown, so this test
    // proves the live handle is cancelled rather than merely observing that an
    // earlier 60 ms callback happened to finish.
    dashboardProvider.refresh();
    const activeBefore = [
      ...[...timers.timeouts.values()].filter((timer) => timer.active),
      ...[...timers.intervals.values()].filter((timer) => timer.active),
    ];
    assert.ok(activeBefore.some((timer) => timer.kind === 'timeout' && timer.ms === 60),
      'precondition: the dashboard debounce is armed');
    assert.ok(activeBefore.some((timer) => timer.kind === 'interval' && timer.ms === 60 * 1000),
      'precondition: the active-sessions minute interval is armed');
    assert.ok(activeBefore.some((timer) => timer.kind === 'interval' && timer.ms >= 5 * 60 * 1000),
      'precondition: a background reconciliation interval is armed');
    await extension.deactivate();
    assert.ok(channels.every((channel) => channel.disposed), 'the channel is disposed');

    // VS Code disposes `context.subscriptions` itself after deactivate; the
    // extension never touches that array. Simulating it is the only way to
    // check that the ONE subscription registered for the local watchers really
    // drains the live list.
    for (const item of context.subscriptions) {
      if (typeof item?.dispose === 'function') item.dispose();
    }
    assert.equal(watchers.filter((w) => !w.disposed).length, 0,
      'the single drain subscription disposes whatever is currently attached');
    // Assert ownership, not a magic number of clearTimeout(null) calls. The old
    // count stayed green when a real interval leaked and went red when a timer
    // moved behind a disposable. It also missed timers created DURING teardown.
    const leaked = [
      ...[...timers.timeouts.values()].filter((timer) => timer.active),
      ...[...timers.intervals.values()].filter((timer) => timer.active),
    ].map((timer) => `${timer.kind}:${timer.ms}`);
    assert.deepEqual(leaked, [], `teardown left armed timer handles: ${leaked.join(', ')}`);
    assert.ok(activeBefore.every((timer) => timer.cleared || timer.fired),
      'a timer armed before teardown was neither cancelled nor allowed to finish');
  } finally {
    // Unconditional, and it has to be. When an assertion above fails,
    // deactivate never runs, and the deferred recall check then fires ten
    // seconds later and SPAWNS PYTHON against a torn-down extension, which
    // hangs the test runner instead of reporting a failure. That is the leak
    // this test exists to catch, so the test must not depend on the leak being
    // absent in order to report on it.
    try { await extension?.deactivate?.(); } catch { /* already down */ }
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
    Module._load = originalLoad;
    for (const [key, value] of Object.entries(originalHomeEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    purgeProjectModules(extensionPath, rootSrc);
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

function assertScanTiming(timers, settings, configurationHandler, historyWatcher) {
  const properties = require('../vscode-extension/package.json').contributes.configuration.properties;
  assert.equal(properties['permissionWildcarding.autoLearn.intervalMinutes'].default, 15);
  assert.equal(properties['permissionWildcarding.autoLearn.debounceSeconds'].default, 120);
  assert.equal(timers.lastIntervalMs, 15 * 60 * 1000, 'default periodic scan runs every 15 minutes');
  assert.equal(timers.lastTimeoutMs, 120 * 1000, 'default transcript scan waits for two quiet minutes');

  // Explicit settings still select the previous cadence after a configuration change.
  settings['autoLearn.intervalMinutes'] = 5;
  settings['autoLearn.debounceSeconds'] = 20;
  configurationHandler({ affectsConfiguration: (name) => name === 'permissionWildcarding.autoLearn' });
  assert.equal(timers.lastIntervalMs, 5 * 60 * 1000);
  const intervalsBeforeAppend = timers.intervals;
  const clearedBeforeAppend = timers.intervalsCleared;
  historyWatcher.change();
  assert.equal(timers.lastTimeoutMs, 20 * 1000);
  assert.equal(timers.intervals, intervalsBeforeAppend, 'a transcript append leaves the periodic schedule in place');
  assert.equal(timers.intervalsCleared, clearedBeforeAppend);
}
