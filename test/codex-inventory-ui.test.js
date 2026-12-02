'use strict';

// Native command handlers with a scripted VS Code surface and worker boundary.
// No claim of native UI acceptance: these checks pin the selection, confirmation
// and stale-file contract. All activation paths see only this test's fake home.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const extensionPath = require.resolve('../vscode-extension/extension');
const rootSrc = path.resolve(__dirname, '..', 'src');
const realSetTimeout = global.setTimeout;
const disposable = () => ({ dispose() {} });

test('review and diagnostic removal explanations distinguish suppressed Codex grants', () => {
  const { codexRemovalExplanation, codexRemovalNote } = require('../vscode-extension/autoLearnUi');
  assert.equal(codexRemovalExplanation({ codexSuppressed: false }), null,
    'WITNESS only a suppressed Codex grant receives a removal explanation');
  assert.equal(codexRemovalNote([{ key: 'unchanged' }]), '');
  assert.match(codexRemovalExplanation({ codexSuppressed: true }), /overlaps a removed prefix/,
    'WITNESS the diagnostic must name removal instead of calling the grant already applied');
  assert.match(codexRemovalNote([{ codexSuppressed: true }, { codexSuppressed: false }]),
    /1 command family excluded from Codex by a prior rule removal/);
});

function purge() {
  for (const file of Object.keys(require.cache)) if (file.startsWith(rootSrc + path.sep) ||
    file.startsWith(path.dirname(extensionPath) + path.sep)) delete require.cache[file];
}

async function harness(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acolyte-codex-inventory-ui-'));
  const codexHome = path.join(home, 'custom-codex');
  const rulesPath = path.join(codexHome, 'rules', 'fixture.rules');
  fs.mkdirSync(path.dirname(rulesPath), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, 'workspace'));
  fs.writeFileSync(rulesPath, '# isolated UI fixture\n');
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
    permissions: { allow: options.allow || ['Bash(git *)'] },
  }) + '\n');
  const rule = { id: 'declaration-1', path: rulesPath, fileHash: 'a'.repeat(64), pattern: ['git', 'status'],
    start: 0, decision: 'allow', owned: true, removable: true };
  const inventory = { files: [{ path: rulesPath, fileHash: rule.fileHash, supported: true }],
    rules: [rule], suppressionCount: 2,
    blindSpots: ['Managed and system rules are not listed.', 'Session approvals and sandbox restrictions are outside this inventory.'],
    ...options.inventory };
  if (options.rule) inventory.rules = [{ ...rule, ...options.rule }];
  const restoreRule = { id: 'saved-declaration-1', pattern: ['git', 'status'], decision: 'allow',
    text: 'prefix_rule(pattern = ["git", "status"], decision = "allow")', managed: false,
    ...options.restoreRule };
  const restoreFile = { path: rulesPath, supported: true, exists: true, beforeHash: 'b'.repeat(64),
    restore: [restoreRule], suppressed: [], conflicts: [], ...options.restoreFile };
  const restoreInventory = { backupPath: path.join(home, 'codex-rule-backup.json'), pendingRestore: false,
    pendingRemoval: false, files: [restoreFile], ...options.restoreInventory };
  const commands = new Map();
  const calls = [];
  const pickers = [];
  const messages = [];
  const pendingWarnings = [];
  const pendingRestores = [];
  const executed = [];
  const executedArgs = [];
  let provider;
  const vscode = {
    ConfigurationTarget: { Global: 1 }, StatusBarAlignment: { Right: 2 },
    ThemeColor: class ThemeColor {}, RelativePattern: class RelativePattern {},
    Uri: { file: (fsPath) => ({ fsPath }) },
    commands: {
      registerCommand(id, callback) { commands.set(id, callback); return disposable(); },
      executeCommand(id, ...args) { executed.push(id); executedArgs.push(args); },
    },
    window: {
      createStatusBarItem() { return { hide() {}, show() {}, dispose() {} }; },
      registerWebviewViewProvider(_id, value) { provider = value; return disposable(); },
      setStatusBarMessage() {},
      showQuickPick(items, config) {
        pickers.push({ items, config });
        return Promise.resolve(options.pick === false ? undefined :
          options.pick ? options.pick(items) : items.find((item) => item.rule));
      },
      showInformationMessage(message, config, ...actions) {
        messages.push({ level: 'info', message, config, actions });
        return Promise.resolve(undefined);
      },
      showWarningMessage(message, config, ...actions) {
        messages.push({ level: 'warning', message, config, actions });
        return options.deferWarning ? new Promise((resolve) => pendingWarnings.push(resolve))
          : Promise.resolve(options.choice);
      },
      showErrorMessage(message) { messages.push({ level: 'error', message }); },
    },
    workspace: {
      isTrusted: true, workspaceFolders: [{ uri: { fsPath: path.join(home, 'workspace') } }],
      createFileSystemWatcher() { return { onDidChange() {}, onDidCreate() {}, onDidDelete() {}, dispose() {} }; },
      getConfiguration() { return { get: (key, fallback) => ({
        'autoLearn.enabled': false, 'autoLearn.codexScope': 'off', 'guidance.enabled': false, 'gates.enabled': false,
      })[key] ?? fallback, inspect: () => ({}), update: async () => {} }; },
      onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
    },
  };
  const originalLoad = Module._load;
  const originalEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'CODEX_HOME'].map((key) => [key, process.env[key]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome });
  Module._load = function load(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    if (request === 'os') return { ...os, homedir: () => home };
    if (parent?.filename === extensionPath && request === './autoLearnWorkerRunner') return {
      createAutoLearnWorkerRunner: ({ optionsProvider, onMutation }) => ({
        async run(operation, ...args) {
          calls.push({ operation, args, options: optionsProvider() });
          if (operation === 'codexInventory') {
            if (options.inventoryError) throw new Error(options.inventoryError);
            return inventory;
          }
          if (operation === 'codexRestoreInventory') return restoreInventory;
          if (operation === 'restoreCodexRules') {
            if (options.restoreError) throw new Error(options.restoreError);
            if (options.deferRestore) return new Promise((resolve) => pendingRestores.push(resolve));
            onMutation();
            return options.restoreResult || { changed: true, restoredCount: 1, paths: [rulesPath] };
          }
          assert.equal(operation, 'removeCodexRules', 'inventory UI must not scan or apply grants');
          if (options.removeError) throw new Error(options.removeError);
          onMutation();
          return options.removeResult || { changed: true, removedCount: 1, paths: [rulesPath], suppressedCount: 1 };
        },
        async deactivate() {},
      }),
    };
    if (parent?.filename === extensionPath && request.startsWith('./src/')) {
      return originalLoad.call(this, path.join(rootSrc, request.slice('./src/'.length)), parent, isMain);
    }
    // Inventory tests script worker calls explicitly. The independent gate watcher
    // has its own controller tests and native editor coverage.
    if (parent?.filename === extensionPath && request === './codexMemoryGatesUi') return {
      createCodexMemoryGatesUi: () => ({ activate() {}, dispose() {}, review() {}, status() { return {}; } }),
    };
    if (parent?.filename === extensionPath && request === './memoryLint') return {
      MemoryLint: class MemoryLint { activate() {} onReconcile() { return disposable(); } },
      memoryReport: () => ({ conf: {}, dir: null, report: null }),
      memoryStoreDir: () => null,
      cfg: () => ({ enabled: false, dir: '', lineBudget: 300, totalBudget: 12000, maxLines: 200 }), discoverDirs: () => [],
    };
    return originalLoad.call(this, request, parent, isMain);
  };
  purge();
  assert.equal(Object.keys(require.cache).filter((file) => file.startsWith(rootSrc + path.sep) ||
    file.startsWith(path.dirname(extensionPath) + path.sep)).length, 0, 'fixture must load fresh project modules');
  const extension = require(extensionPath);
  const subscriptions = [];
  t.after(async () => {
    await extension.deactivate();
    for (const entry of subscriptions) entry.dispose?.();
    Module._load = originalLoad;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    purge();
    assert.ok(path.resolve(home).startsWith(path.resolve(os.tmpdir()) + path.sep), 'cleanup remains inside temp directory');
    fs.rmSync(home, { recursive: true, force: true });
  });
  extension.activate({ subscriptions });
  assert.ok(commands.has('permission-wildcarding.showCodexRules'), 'Codex inventory command must be registered');
  return { home, codexHome, rule, rulesPath, inventory, restoreRule, restoreFile, restoreInventory,
    commands, calls, pickers, messages, pendingWarnings, pendingRestores, executed, executedArgs,
    extension, provider, run: () => commands.get('permission-wildcarding.showCodexRules')(),
    shared: (selection) => commands.get('permission-wildcarding.viewPermissions')(selection),
    restore: () => commands.get('permission-wildcarding.restoreCodexRules')() };
}

test('shared saved permissions picker mixes agents and removes the selected Codex snapshot', async (t) => {
  const app = await harness(t, { allow: ['Bash(git *)', 'WebSearch'], choice: 'Remove' });
  await app.shared();
  assert.equal(app.pickers.length, 1, 'WITNESS the shared command must open the combined list without an agent chooser');
  const picker = app.pickers[0];
  assert.equal(picker.config.title, 'Saved permissions · Claude + Codex');
  assert.equal(picker.config.matchOnDescription, true);
  assert.equal(picker.config.matchOnDetail, true);
  assert.deepEqual(picker.items.filter((item) => item.agent === 'claude').map((item) => [item.label, item.description]),
    [['Bash(git *)', 'Claude · allow'], ['WebSearch', 'Claude · allow']],
    'WITNESS Claude specific approvals belong beside wildcards in the shared list');
  const codex = picker.items.find((item) => item.rule);
  assert.equal(codex.agent, 'codex');
  assert.match(codex.description, /Codex · allow/);
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory', 'removeCodexRules']);
  assert.deepEqual(app.calls[1].args, [{ rules: [{ id: app.rule.id, path: app.rulesPath, fileHash: app.rule.fileHash }] }],
    'WITNESS the mixed picker must retain the Codex declaration identity and displayed file hash');
  assert.equal(app.messages.find((item) => item.level === 'warning').message, 'Remove this Codex allow rule?');
});

test('shared picker reaches Claude specific permission removal and cancellation leaves both agents unchanged', async (t) => {
  const app = await harness(t, { allow: ['Bash(git *)', 'WebSearch'],
    pick: (items) => items.find((item) => item.label === 'WebSearch') });
  const settingsPath = path.join(app.home, '.claude', 'settings.json');
  const before = fs.readFileSync(settingsPath, 'utf8');
  await app.shared();
  const modal = app.messages.find((item) => item.level === 'warning');
  assert.ok(modal, 'WITNESS selecting a specific Claude approval must reach the removal confirmation');
  assert.match(modal.config.detail, /WebSearch/);
  assert.match(modal.config.detail, /Claude Code/);
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory'],
    'WITNESS selecting Claude must not enter Codex removal');
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), before, 'WITNESS cancelling the Claude confirmation must preserve settings');
});

// The dashboard's one-off-approvals line opens this picker with `{ filter: 'dead' }`
// (2026-10-13). Synthetic entries: the shapes a real list held, not real entries.
const ONE_OFFS = ['PowerShell($stamp = Get-Date)', 'PowerShell(1..6 | ForEach-Object { $_ })'];

test('the one-off filter lists only one-off shell approvals and removes one through the usual confirmation', async (t) => {
  const app = await harness(t, { allow: ['Bash(git *)', 'WebSearch', ...ONE_OFFS], choice: 'Remove',
    pick: (items) => items.find((item) => item.label === ONE_OFFS[1]) });
  await app.shared({ filter: 'dead' });
  assert.equal(app.pickers.length, 1);
  const picker = app.pickers[0];
  assert.equal(picker.config.title, 'Saved permissions · one-off shell approvals');
  // MUTATION: ignore the filter (read `selection?.filter` as never 'dead'). The picker
  // then lists Bash(git *), WebSearch and the Codex rule too. Confirmed 2026-10-13.
  assert.deepEqual(picker.items.map((item) => item.label), [...ONE_OFFS].sort(),
    'WITNESS only the one-off entries are offered');
  assert.ok(picker.items.every((item) => item.agent === 'claude' && /one-off/.test(item.description)));
  // MUTATION: run the Codex inventory for this view as well. Confirmed 2026-10-13.
  assert.deepEqual(app.calls.map((call) => call.operation), [],
    'WITNESS the filtered view reads no Codex inventory');
  const modal = app.messages.find((item) => item.level === 'warning');
  assert.equal(modal?.message, 'Remove this Claude permission?',
    'WITNESS removal is the ordinary per-entry confirmation, not a bulk action');
  assert.ok(modal.config.detail.includes(ONE_OFFS[1]));
  const allow = JSON.parse(fs.readFileSync(path.join(app.home, '.claude', 'settings.json'), 'utf8')).permissions.allow;
  assert.deepEqual(allow, ['Bash(git *)', 'WebSearch', ONE_OFFS[0]],
    'WITNESS exactly the confirmed entry is removed and every other approval survives');
});

test('the one-off filter over a list with none says so, and the unfiltered picker is unchanged', async (t) => {
  const app = await harness(t, { allow: ['Bash(git *)', 'WebSearch'], pick: false });
  await app.shared({ filter: 'dead' });
  // MUTATION: drop the empty-filter early return. An empty QuickPick opens instead.
  // Confirmed 2026-10-13.
  assert.equal(app.pickers.length, 0, 'WITNESS no empty picker for an empty filter');
  assert.match(app.messages.at(-1)?.message || '', /no one-off shell approvals are saved now/);
  // Control: the same list without the filter is the full mixed picker, Codex included.
  await app.shared();
  assert.equal(app.pickers.length, 1);
  assert.equal(app.pickers[0].config.title, 'Saved permissions · Claude + Codex');
  assert.deepEqual(app.pickers[0].items.filter((item) => item.agent === 'claude').map((item) => item.label),
    ['Bash(git *)', 'WebSearch']);
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory']);
});

// The over-broad line opens the same picker with `{ filter: 'over-broad' }` (2026-10-13).
// Synthetic wildcard grants keyed on shell grammar, beside a command wildcard, an exempt
// runner and a one-off, none of which belong in this view.
const OVER_BROAD = ['Bash(export *)', 'PowerShell(foreach *)'];

test('the over-broad filter lists only over-broad wildcard grants and removes one through the usual confirmation', async (t) => {
  const app = await harness(t, {
    allow: ['Bash(git *)', 'Bash(source *)', 'WebSearch', ...ONE_OFFS, ...OVER_BROAD], choice: 'Remove',
    pick: (items) => items.find((item) => item.label === OVER_BROAD[0]),
  });
  await app.shared({ filter: 'over-broad' });
  assert.equal(app.pickers.length, 1);
  const picker = app.pickers[0];
  assert.equal(picker.config.title, 'Saved permissions · over-broad wildcard grants');
  // MUTATION: drop the 'over-broad' entry from SAVED_PERMISSION_FILTERS in
  // vscode-extension/extension.js. The selection is then no view, the picker lists every
  // entry plus the Codex rule, and this fails. Confirmed 2026-10-13.
  assert.deepEqual(picker.items.map((item) => item.label), [...OVER_BROAD].sort(),
    'WITNESS only the over-broad grants are offered, not the one-offs or the exempt runner');
  assert.ok(picker.items.every((item) => item.agent === 'claude' && /over-broad/.test(item.description)));
  assert.deepEqual(app.calls.map((call) => call.operation), [],
    'WITNESS the filtered view reads no Codex inventory');
  const modal = app.messages.find((item) => item.level === 'warning');
  // confirmClaudePermissionRemoval words its title for a wildcard; it is the same
  // per-entry dialog the one-off view reaches.
  assert.equal(modal?.message, 'Remove this wildcard?',
    'WITNESS removal is the ordinary per-entry confirmation, not a bulk action');
  assert.ok(modal.config.detail.includes(OVER_BROAD[0]));
  const allow = JSON.parse(fs.readFileSync(path.join(app.home, '.claude', 'settings.json'), 'utf8')).permissions.allow;
  assert.deepEqual(allow, ['Bash(git *)', 'Bash(source *)', 'WebSearch', ...ONE_OFFS, OVER_BROAD[1]],
    'WITNESS exactly the confirmed entry is removed and every other approval survives');
});

test('the over-broad filter over a list with none says so, and an unknown filter is the full picker', async (t) => {
  const app = await harness(t, { allow: ['Bash(git *)', 'Bash(source *)', ...ONE_OFFS], pick: false });
  await app.shared({ filter: 'over-broad' });
  // MUTATION: replace view.empty with the one-off sentence. This fails on the wording.
  // Confirmed 2026-10-13.
  assert.equal(app.pickers.length, 0, 'WITNESS no empty picker for an empty filter');
  assert.match(app.messages.at(-1)?.message || '', /no over-broad wildcard grants are saved now/);
  // An inherited property name is not a view: the own-property lookup ignores it.
  // MUTATION: index SAVED_PERMISSION_FILTERS[selection.filter] without the
  // hasOwnProperty test. `toString` is then a "view" whose `entries` is undefined, the
  // picker throws, and no picker opens. Confirmed 2026-10-13.
  await app.shared({ filter: 'toString' });
  assert.equal(app.pickers.length, 1);
  assert.equal(app.pickers[0].config.title, 'Saved permissions · Claude + Codex');
});

// The rule-use line opens the same picker with `{ filter: 'no-use' }` (2026-10-16): the rules the
// last counting pass found no use for, from its saved result (src/rule-usage.js).
function saveRuleUsage(home, rules) {
  const { ruleKey, allowFingerprint, ruleUsageFingerprint } = require('../src/rule-usage');
  const file = path.join(home, '.claude', 'wildcarding', 'rule-usage.json');
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  const allow = settings.permissions?.allow || [];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, computedAt: new Date().toISOString(), calls: 9, errors: 0, unreadable: 0,
    allowFingerprint: allowFingerprint(allow), policyFingerprint: ruleUsageFingerprint({ allow }),
    rules: Object.fromEntries(Object.entries(rules).map(([rule, uses]) => [ruleKey(rule), { uses, lastUsedAt: null }])) }));
}

test('the no-use filter lists only rules with no use found and removes one through the usual confirmation', async (t) => {
  const app = await harness(t, { allow: ['Bash(git *)', 'Bash(rsync *)', 'Bash(pnpm *)', 'Skill(x)'], choice: 'Remove',
    pick: (items) => items.find((item) => item.label === 'Bash(rsync *)') });
  saveRuleUsage(app.home, { 'Bash(git *)': 12, 'Bash(rsync *)': 0, 'Bash(pnpm *)': 0 });
  await app.shared({ filter: 'no-use' });
  const picker = app.pickers[0];
  assert.equal(picker.config.title, 'Saved permissions · rules with no use found in your Claude transcripts');
  assert.match(picker.config.placeHolder, /keep no transcript are not seen/);
  // Untracked rules (Skill) are never in this list: no call could ever credit them.
  assert.deepEqual(picker.items.map((item) => item.label), ['Bash(pnpm *)', 'Bash(rsync *)'],
    'witness:rule-use-filter -- the no-use view offered a rule that is used, or one no call can credit');
  assert.ok(picker.items.every((item) => /no use found/.test(item.description)));
  assert.deepEqual(app.calls.map((call) => call.operation), [], 'the filtered view reads no Codex inventory');
  // A wildcard rule's confirmation names it a wildcard (confirmClaudePermissionRemoval).
  assert.equal(app.messages.find((item) => item.level === 'warning')?.message, 'Remove this wildcard?',
    'removal is the ordinary per-entry confirmation, not a bulk action');
  const allow = JSON.parse(fs.readFileSync(path.join(app.home, '.claude', 'settings.json'), 'utf8')).permissions.allow;
  assert.deepEqual(allow, ['Bash(git *)', 'Bash(pnpm *)', 'Skill(x)']);
});

test('the unfiltered picker shows each Claude rule\'s use count, and the no-use filter says when there is nothing', async (t) => {
  const app = await harness(t, { allow: ['Bash(git *)', 'Bash(rsync *)', 'Skill(x)'], pick: false });
  await app.shared({ filter: 'no-use' });
  assert.equal(app.pickers.length, 0, 'never counted: no empty picker');
  assert.match(app.messages.at(-1)?.message || '', /every counted rule has a use, or rule use has not been counted yet/);
  saveRuleUsage(app.home, { 'Bash(git *)': 12, 'Bash(rsync *)': 0 });
  await app.shared();
  const claude = app.pickers.at(-1).items.filter((item) => item.agent === 'claude');
  assert.deepEqual(claude.map((item) => [item.label, item.description]), [
    ['Bash(git *)', 'Claude · allow · used 12×'],
    ['Bash(rsync *)', 'Claude · allow · no use found'],
    ['Skill(x)', 'Claude · allow'],
  ]);
});

for (const [name, options, unavailableLabel] of [
  ['an interrupted Codex approval', { inventory: { pendingApproval: true } }, 'Codex change needs attention'],
  ['a failed Codex inventory read', { inventoryError: 'Fixture policy store is unavailable.' }, 'Codex permissions unavailable'],
]) {
  test(`shared picker keeps Claude approvals available during ${name}`, async (t) => {
    const app = await harness(t, { ...options, allow: ['WebSearch'],
      pick: (items) => items.find((item) => item.agent === 'claude') });
    await app.shared();
    assert.equal(app.pickers.length, 1, 'WITNESS Codex failure must not abort the shared picker');
    const issue = app.pickers[0].items.find((item) => item.label === unavailableLabel);
    assert.ok(issue?.unavailable, 'WITNESS the Codex condition must remain visible beside Claude approvals');
    assert.equal(app.messages.find((item) => item.level === 'warning')?.message, 'Remove this Claude permission?',
      'WITNESS a Codex condition must not block inspection of the selected Claude approval');
    assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory']);
  });
}

test('Codex sidebar selector rereads inventory and selects the exact declaration with its fresh snapshot', async (t) => {
  const app = await harness(t, { choice: 'Remove' });
  const fresh = { ...app.rule, id: 'fresh-declaration', fileHash: 'f'.repeat(64), start: 90 };
  app.inventory.files[0].fileHash = fresh.fileHash;
  app.inventory.rules = [{ ...app.rule, fileHash: fresh.fileHash }, fresh];
  await app.shared({ agent: 'codex', path: fresh.path, pattern: fresh.pattern, start: fresh.start,
    id: 'stale-sidebar-id', fileHash: 'stale-sidebar-hash' });
  assert.equal(app.pickers.length, 0, 'WITNESS a current sidebar selector should inspect its row directly');
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory', 'removeCodexRules'],
    'WITNESS a sidebar hint must reread inventory before offering removal');
  assert.deepEqual(app.calls[1].args, [{ rules: [{ id: fresh.id, path: fresh.path, fileHash: fresh.fileHash }] }],
    'WITNESS duplicate patterns must select by declaration position and use the fresh inventory identity');
});

for (const [field, staleValue] of [['path', 'different.rules'], ['pattern', ['git', 'diff']], ['start', 1]]) {
  test(`a stale Codex sidebar ${field} falls back to the shared picker without removing another rule`, async (t) => {
    const app = await harness(t, { pick: false, choice: 'Remove' });
    await app.shared({ agent: 'codex', path: app.rule.path, pattern: app.rule.pattern, start: app.rule.start,
      [field]: staleValue });
    assert.equal(app.pickers.length, 1, 'WITNESS a changed sidebar selector must reopen the current list');
    assert.equal(app.pickers[0].config.title, 'Saved permissions · Claude + Codex');
    assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory'],
      'WITNESS a stale selector must not dispatch removal for a nearby declaration');
    assert.equal(app.messages.length, 0);
  });
}

test('Codex inventory confirmation names the exact rule and source before sending the displayed snapshot', async (t) => {
  const app = await harness(t, { choice: 'Remove' });
  await app.run();
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory', 'removeCodexRules']);
  assert.equal(app.calls[0].options.codexHome, app.codexHome, 'inventory must use custom CODEX_HOME even when learning is off');
  assert.equal(app.calls[0].options.codexRulesPath, null, 'fixture must reach the Codex-off configuration');
  const row = app.pickers[0].items.find((item) => item.rule);
  assert.match(row.description, /Codex · allow · Acolyte/);
  assert.ok(row.detail.includes('custom-codex'), 'source file must be visible in the inventory');
  const modal = app.messages.find((item) => item.level === 'warning');
  assert.equal(modal.message, 'Remove this Codex allow rule?');
  assert.equal(modal.config.modal, true);
  assert.ok(modal.config.detail.includes(JSON.stringify(app.rule.pattern)));
  assert.ok(modal.config.detail.includes(app.rulesPath.replace(app.home, '~')));
  assert.match(modal.config.detail, /Current Auto Learn builds will not re-add overlapping prefixes in any workspace/);
  assert.match(modal.config.detail, /active sessions may cache rules/);
  assert.doesNotMatch(modal.config.detail, /Managed and system rules are not listed/);
  assert.equal(modal.config.detail.split('active sessions may cache rules').length - 1, 1);
  assert.match(app.pickers[0].items.find((item) => item.about).detail, /Managed and system rules are not listed/);
  assert.deepEqual(app.calls[1].args, [{ rules: [{ id: app.rule.id, path: app.rulesPath, fileHash: app.rule.fileHash }] }],
    'WITNESS remove must carry the selected declaration and original inventory hash');
  assert.match(app.messages.at(-1).message, /removed 1 Codex allow rule/);
});

// The other direction of "an option key with zero suppliers": a key SUPPLIED with
// zero readers. autoLearnManagerOptions() set `homeDir` beside `home` and
// `successThreshold` beside `threshold`, same values, so the manager's fallback
// legs for the second spellings were shadowed every time they were supplied and
// could never fire. Both spellings and both legs were removed 2026-10-13.
//
// Re-adding a fallback LEG in the manager is not observable from any caller --
// that is what made it dead -- so the guard sits on the supplier, which is where
// the duplicate came from. `calls[0].options` is the object optionsProvider()
// built, and getAutoLearnManager() hands the same function's output to
// createAutoLearnManager, so this is the literal the manager receives.
//
// The census is textual: a key passes when `options.<key>` appears in
// createAutoLearnManager's body. That over-accepts (an inner function's own
// `options` would satisfy it) and never under-accepts today, which is the right
// way round for a guard that has to survive refactors it knows nothing about.
test('the extension hands the Auto Learn manager only keys it reads, each under one spelling', async (t) => {
  const app = await harness(t, { choice: 'Remove' });
  await app.run();
  const supplied = app.calls[0].options;
  // Named first, so a reintroduction fails by name rather than as a census row.
  for (const alias of ['homeDir', 'successThreshold']) {
    assert.equal(Object.hasOwn(supplied, alias), false,
      `\`${alias}\` is a second spelling of a key the manager already reads; it was removed 2026-10-13`);
  }
  const source = fs.readFileSync(path.join(rootSrc, 'auto-learn-manager.js'), 'utf8');
  const body = source.slice(source.indexOf('function createAutoLearnManager('));
  assert.ok(body.length < source.length, 'precondition: the census found the manager factory');
  const unread = Object.keys(supplied).filter((key) => !new RegExp(`\\boptions\\.${key}\\b`).test(body));
  assert.deepEqual(unread, [],
    'every key the extension supplies must have a reader in createAutoLearnManager');
  // CONTROL: the census is not vacuous. The two canonical spellings are supplied
  // and are found, so an empty `unread` above means something.
  assert.ok(['home', 'threshold'].every((key) => Object.hasOwn(supplied, key)),
    'precondition: the canonical spellings reach the manager');
});

test('cancelling a Codex removal performs no mutation', async (t) => {
  const app = await harness(t, { choice: undefined });
  await app.run();
  assert.equal(app.messages.filter((item) => item.level === 'warning').length, 1, 'fixture must reach the removal confirmation');
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory'],
    'WITNESS Cancel must not dispatch removeCodexRules');
});

for (const decision of ['prompt', 'forbidden']) {
  test(`${decision} decisions remain read-only even if the worker marks them removable`, async (t) => {
    const app = await harness(t, { rule: { decision, removable: true }, choice: 'Remove' });
    await app.run();
    assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory'],
      'WITNESS a non-allow decision must not dispatch removeCodexRules');
    assert.equal(app.messages.some((item) => item.level === 'warning'), false,
      'WITNESS a non-allow decision must never offer removal');
    assert.equal(app.messages.at(-1).message, 'Codex rule (read-only)');
    assert.match(app.messages.at(-1).config.detail, /Only allow rules can be removed here/);
  });
}

test('unsupported Codex files stay visible and offer no removal', async (t) => {
  const app = await harness(t, { pick: (items) => items.find((item) => item.file), choice: 'Remove' });
  app.inventory.files[0].supported = false;
  app.inventory.files[0].reason = 'Computed rule expressions require manual editing.';
  await app.run();
  assert.equal(app.pickers[0].items.find((item) => item.rule).removable, false,
    'WITNESS an unsupported file must not expose a removable declaration');
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory']);
  assert.match(app.messages.at(-1).config.detail, /Computed rule expressions require manual editing/);
});

test('stale inventory rejection is surfaced without a removal success message', async (t) => {
  const app = await harness(t, { choice: 'Remove', removeError: 'Codex rules changed since the inventory was shown.' });
  await app.run();
  assert.equal(app.calls.at(-1).operation, 'removeCodexRules', 'fixture must reach the rejecting worker');
  assert.equal(app.messages.at(-1).level, 'error');
  assert.match(app.messages.at(-1).message, /changed since the inventory was shown/);
  assert.equal(app.messages.some((item) => item.level === 'info' && /removed/.test(item.message)), false);
});

test('a no-op worker response cannot claim that a Codex rule was removed', async (t) => {
  const app = await harness(t, { choice: 'Remove', removeResult: { changed: false, removedCount: 0 } });
  await app.run();
  assert.equal(app.calls.at(-1).operation, 'removeCodexRules');
  assert.match(app.messages.at(-1).message, /no Codex rule was removed/,
    'WITNESS lack of an exception is not evidence of removal');
  assert.equal(app.messages.at(-1).level, 'warning');
});

test('a confirmation answered after deactivation cannot start a Codex removal', async (t) => {
  const app = await harness(t, { deferWarning: true });
  const pending = app.run();
  await new Promise((resolve) => realSetTimeout(resolve, 20));
  assert.equal(app.pendingWarnings.length, 1, 'fixture must reach the deferred confirmation');
  await app.extension.deactivate();
  app.pendingWarnings[0]('Remove');
  await pending;
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory'],
    'WITNESS a late answer must not dispatch a post-teardown removal');
});

test('interrupted removal has an explicit confirmation and dispatches only resume', async (t) => {
  const app = await harness(t, { inventory: { pendingRemoval: true, reason: 'One selected file remains to be updated.' },
    pick: (items) => items.find((item) => item.resume), choice: 'Finish removal' });
  await app.run();
  assert.equal(app.pickers[0].items[0].label, 'Finish interrupted Codex removal');
  assert.equal(app.pickers[0].items.find((item) => item.rule).removable, false);
  const modal = app.messages.find((item) => item.level === 'warning');
  assert.equal(modal.message, 'Finish interrupted Codex removal?');
  assert.ok(modal.config.detail.includes('One selected file remains to be updated.'));
  assert.deepEqual(app.calls[1].args, [{ resume: true }], 'resume must replay the saved removal, not invent a new selection');
});

test('empty inventory exposes suppression and scope information', async (t) => {
  const app = await harness(t, { inventory: { files: [], rules: [], suppressionCount: 1 }, pick: (items) => items.find((item) => item.about) });
  await app.run();
  const detail = app.messages.at(-1).config.detail;
  assert.match(detail, /0 Codex rules in 0 files/);
  assert.match(detail, /overlapping 1 removed prefix across workspaces/);
  assert.match(detail, /Session approvals and sandbox restrictions/);
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexInventory']);
});

test('dashboard permission route opens the shared command and keeps legacy agent commands available', async (t) => {
  const app = await harness(t, { pick: false });
  let receive;
  const view = { visible: true, webview: { options: {}, html: '', postMessage() {},
    onDidReceiveMessage(callback) { receive = callback; return disposable(); } },
  onDidDispose() {}, onDidChangeVisibility() {} };
  app.provider.resolveWebviewView(view);
  assert.match(view.webview.html, /id="permissionsView"/);
  assert.match(view.webview.html, /View \/ remove permissions/);
  const script = view.webview.html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, 'dashboard script must be reachable');
  const listeners = new Map();
  const document = { querySelectorAll: () => [], getElementById: (id) => ({
    addEventListener(event, callback) { listeners.set(`${id}/${event}`, callback); },
  }) };
  const api = { getState() {}, setState() {}, postMessage: (message) => receive(message) };
  new Function('document', 'window', 'acquireVsCodeApi', script)(document, { addEventListener() {} }, () => api);
  assert.ok(listeners.has('permissionsView/click'), 'Shared permissions button must register its click handler');
  listeners.get('permissionsView/click')();
  const selection = { agent: 'codex', path: app.rulesPath, pattern: app.rule.pattern, start: app.rule.start };
  receive({ type: 'viewPermissions', selection });
  // No synthetic `showWildcards` post since 2026-10-14: the webview has had no sender
  // for it since c09daab and its route is gone. The Claude-only picker stays reachable
  // as a palette command, which the last assertion below still drives.
  assert.deepEqual(app.executed, ['permission-wildcarding.viewPermissions', 'permission-wildcarding.viewPermissions'],
    'WITNESS the dashboard must route to the shared list');
  assert.deepEqual(app.executedArgs[1], [selection],
    'WITNESS the sidebar selector must survive the webview-to-command boundary');
  await app.shared();
  assert.equal(app.pickers.at(-1).config.title, 'Saved permissions · Claude + Codex');
  await app.run();
  assert.equal(app.pickers.at(-1).config.title, 'Codex rules', 'Codex inventory remains available');
  await app.commands.get('permission-wildcarding.showWildcards')();
  assert.equal(app.pickers.at(-1).config.title, 'Tracked wildcards (1 of 1 allow entries)', 'Claude inventory remains available');
});

test('Codex restore confirms the exact rule and sends only the displayed file snapshot and saved identity', async (t) => {
  const app = await harness(t, { choice: 'Restore' });
  assert.ok(app.commands.has('permission-wildcarding.restoreCodexRules'), 'restore command must be registered');
  await app.restore();
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexRestoreInventory', 'restoreCodexRules']);
  assert.equal(app.calls[0].options.codexHome, app.codexHome, 'restore must honor custom CODEX_HOME while learning is off');
  assert.equal(app.pickers[0].config.title, 'Restore Codex rules');
  const row = app.pickers[0].items.find((item) => item.rule);
  assert.equal(row.label, JSON.stringify(app.restoreRule.pattern));
  assert.equal(row.description, 'Codex · allow · missing rule');
  assert.equal(row.detail, app.rulesPath);
  const modal = app.messages.find((item) => item.level === 'warning');
  assert.equal(modal.message, 'Restore this Codex rule?');
  assert.equal(modal.config.modal, true);
  assert.ok(modal.config.detail.includes(`Prefix: ${JSON.stringify(app.restoreRule.pattern)}`));
  assert.ok(modal.config.detail.includes('Decision: allow'));
  assert.ok(modal.config.detail.includes(`File: ${app.rulesPath}`));
  assert.match(modal.config.detail, /preserving current rules/);
  assert.match(modal.config.detail, /Restart Codex/);
  assert.deepEqual(app.calls[1].args, [{ path: app.rulesPath, expectedHash: app.restoreFile.beforeHash,
    expectedExists: true, ids: [app.restoreRule.id] }],
  'WITNESS restore must carry the selected saved identity and original existence/hash, never declaration text');
  assert.match(app.messages.at(-1).message, /restored 1 Codex rule/);
});

test('Codex restore preserves an absent-file snapshot instead of treating it as an existing empty file', async (t) => {
  const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const app = await harness(t, { choice: 'Restore', restoreFile: { exists: false, beforeHash: emptyHash } });
  await app.restore();
  assert.deepEqual(app.calls.at(-1).args, [{ path: app.rulesPath, expectedHash: emptyHash,
    expectedExists: false, ids: [app.restoreRule.id] }],
  'WITNESS absent restore target must stay absent in the reviewed snapshot');
});

for (const decision of ['prompt', 'forbidden']) {
  test(`Codex restore presents a missing ${decision} declaration without converting its decision`, async (t) => {
    const app = await harness(t, { choice: 'Restore', restoreRule: { decision } });
    await app.restore();
    assert.equal(app.pickers[0].items[0].description, `Codex · ${decision} · missing rule`);
    assert.ok(app.messages.find((item) => item.level === 'warning').config.detail.includes(`Decision: ${decision}`),
      'WITNESS restrictive saved decision must be visible in the restore confirmation');
    assert.deepEqual(app.calls.at(-1).args[0].ids, [app.restoreRule.id]);
  });
}

test('cancelling the Codex restore picker never opens a confirmation or dispatches a write', async (t) => {
  const app = await harness(t, { pick: false, choice: 'Restore' });
  await app.restore();
  assert.equal(app.pickers.length, 1);
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexRestoreInventory'],
    'WITNESS cancelling the restore picker must not dispatch a write');
  assert.equal(app.messages.length, 0);
});

test('cancelling a Codex restore confirmation performs no mutation', async (t) => {
  const app = await harness(t);
  await app.restore();
  assert.equal(app.messages.filter((item) => item.level === 'warning').length, 1);
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexRestoreInventory'],
    'WITNESS Cancel must not dispatch restoreCodexRules');
});

for (const [kind, description] of [
  ['suppressed', 'Excluded by an intentional removal'], ['conflicts', 'Changed rule needs review'],
]) {
  test(`Codex restore keeps ${kind} declarations visible and read-only`, async (t) => {
    const app = await harness(t, { choice: 'Restore', pick: (items) => items.find((item) => item.description === description),
      restoreFile: { restore: [], [kind]: [{ id: 'excluded-1', pattern: ['git', 'push'], decision: 'allow',
        reason: 'The live declaration has a different decision.' }] } });
    await app.restore();
    assert.equal(app.pickers[0].items[0].label, '["git","push"]');
    assert.equal(app.messages.at(-1).message, description);
    assert.deepEqual(app.calls.map((call) => call.operation), ['codexRestoreInventory'],
      'WITNESS excluded restore row must not dispatch a write');
    assert.equal(app.messages.some((item) => item.level === 'warning'), false,
      'WITNESS excluded restore row must not offer confirmation');
  });
}

test('unsupported restore files cannot dispatch restoration even if the worker includes a saved rule', async (t) => {
  const app = await harness(t, { choice: 'Restore', restoreFile: { supported: false, reason: 'Computed rules need review.' } });
  await app.restore();
  assert.equal(app.pickers[0].items.find((item) => item.description === 'Read-only').detail, 'Computed rules need review.');
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexRestoreInventory'],
    'WITNESS unsupported restore file must not dispatch a write');
  assert.equal(app.messages.some((item) => item.level === 'warning'), false);
});

test('pending removal blocks Codex restore before selection', async (t) => {
  const app = await harness(t, { choice: 'Restore', restoreInventory: { pendingRemoval: true } });
  await app.restore();
  assert.equal(app.pickers.length, 0, 'WITNESS pending removal must block restore selection');
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexRestoreInventory']);
  assert.match(app.messages.at(-1).message, /Finish the interrupted removal/);
});

test('empty Codex restore inventory reports the backup location and performs no mutation', async (t) => {
  const app = await harness(t, { restoreInventory: { files: [] } });
  await app.restore();
  assert.equal(app.pickers.length, 0);
  assert.equal(app.messages.at(-1).message, 'No missing Codex rules to restore.');
  assert.ok(app.messages.at(-1).config.detail.includes(app.restoreInventory.backupPath));
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexRestoreInventory']);
});

test('stale Codex restore rejection is surfaced without a success message', async (t) => {
  const app = await harness(t, { choice: 'Restore', restoreError: 'Codex rules changed since restore inventory was shown.' });
  await app.restore();
  assert.equal(app.calls.at(-1).operation, 'restoreCodexRules');
  assert.equal(app.messages.at(-1).level, 'error');
  assert.match(app.messages.at(-1).message, /changed since restore inventory was shown/,
    'WITNESS stale restore error must remain visible');
  assert.equal(app.messages.some((item) => item.level === 'info' && /restored/.test(item.message)), false);
});

test('interrupted Codex restore confirms and sends only the saved transaction resume request', async (t) => {
  const app = await harness(t, { choice: 'Finish restore', restoreInventory: { pendingRestore: true } });
  await app.restore();
  assert.equal(app.pickers.length, 0);
  const modal = app.messages.find((item) => item.level === 'warning');
  assert.equal(modal.message, 'Finish interrupted Codex restore?');
  assert.equal(modal.config.modal, true);
  assert.match(modal.config.detail, /Changed files are preserved/);
  assert.deepEqual(app.calls.at(-1).args, [{ resume: true }],
    'WITNESS interrupted restore must replay the saved transaction without inventing a new selection');
});

test('cancelling an interrupted Codex restore never resumes the transaction', async (t) => {
  const app = await harness(t, { restoreInventory: { pendingRestore: true } });
  await app.restore();
  assert.equal(app.messages.at(-1).message, 'Finish interrupted Codex restore?');
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexRestoreInventory'],
    'WITNESS Cancel must not resume the interrupted restore');
});

test('a no-op or invalid restore count never claims that Codex rules were restored', async (t) => {
  const app = await harness(t, { choice: 'Restore', restoreResult: { changed: false, restoredCount: 0 } });
  await app.restore();
  assert.equal(app.calls.at(-1).operation, 'restoreCodexRules');
  assert.equal(app.messages.at(-1).level, 'warning');
  assert.match(app.messages.at(-1).message, /no Codex rule was restored/,
    'WITNESS a no-op restore must not claim success');
});

test('a positive changed flag with an invalid restored count does not report success', async (t) => {
  const app = await harness(t, { choice: 'Restore', restoreResult: { changed: true, restoredCount: 1.5 } });
  await app.restore();
  assert.equal(app.messages.at(-1).level, 'warning', 'WITNESS restore count must be a positive integer');
  assert.match(app.messages.at(-1).message, /no Codex rule was restored/);
});

test('a restore confirmation answered after deactivation cannot start a write', async (t) => {
  const app = await harness(t, { deferWarning: true });
  const pending = app.restore();
  await new Promise((resolve) => realSetTimeout(resolve, 20));
  assert.equal(app.pendingWarnings.length, 1);
  await app.extension.deactivate();
  app.pendingWarnings[0]('Restore');
  await pending;
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexRestoreInventory'],
    'WITNESS a late restore confirmation must not dispatch after teardown');
  assert.equal(app.messages.length, 1,
    'WITNESS a late restore confirmation must not emit an error into a successor host');
});

test('a restore completed after deactivation does not emit a stale success notification', async (t) => {
  const app = await harness(t, { choice: 'Restore', deferRestore: true });
  const pending = app.restore();
  await new Promise((resolve) => realSetTimeout(resolve, 20));
  assert.equal(app.pendingRestores.length, 1, 'fixture must reach the pending restore worker');
  const messageCount = app.messages.length;
  await app.extension.deactivate();
  app.pendingRestores[0]({ changed: true, restoredCount: 1 });
  await pending;
  assert.equal(app.messages.length, messageCount,
    'WITNESS restore completion after teardown must not claim success in a successor host');
});

test('dashboard restore button reaches the shared restore command and selected Codex inventory', async (t) => {
  const app = await harness(t, { pick: (items) => items.find((item) => item.agent === 'codex' || item.rule) });
  let receive;
  const view = { visible: true, webview: { options: {}, html: '', postMessage() {},
    onDidReceiveMessage(callback) { receive = callback; return disposable(); } },
  onDidDispose() {}, onDidChangeVisibility() {} };
  app.provider.resolveWebviewView(view);
  assert.match(view.webview.html, /id="permissionsRestore"/);
  assert.match(view.webview.html, /Restore permissions/);
  const script = view.webview.html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const listeners = new Map();
  const document = { querySelectorAll: () => [], getElementById: (id) => ({
    addEventListener(event, callback) { listeners.set(`${id}/${event}`, callback); },
  }) };
  const api = { getState() {}, setState() {}, postMessage: (message) => receive(message) };
  new Function('document', 'window', 'acquireVsCodeApi', script)(document, { addEventListener() {} }, () => api);
  assert.ok(listeners.has('permissionsRestore/click'));
  listeners.get('permissionsRestore/click')();
  assert.deepEqual(app.executed, ['permission-wildcarding.restorePermissions'],
    'WITNESS the dashboard restore click must reach the registered shared restore route');
  await app.commands.get(app.executed[0])();
  assert.deepEqual(app.pickers[0].items.map((item) => item.agent), ['claude', 'codex']);
  assert.equal(app.pickers[1].config.title, 'Restore Codex rules');
  assert.deepEqual(app.calls.map((call) => call.operation), ['codexRestoreInventory'],
    'WITNESS choosing Codex must read Codex restore inventory and cancellation must not restore it');
});
