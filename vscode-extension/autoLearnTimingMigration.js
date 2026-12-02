'use strict';

// These pairs describe the 1.10.2 upgrade, even if later releases change the defaults.
const timingChanges = [
  { key: 'autoLearn.debounceSeconds', previous: 20, replacement: 120 },
  { key: 'autoLearn.intervalMinutes', previous: 5, replacement: 15 },
];

async function migrateAutoLearnTiming(vscode, context, isCurrent) {
  const scopes = [{ target: 'Global', field: 'globalValue', state: context.globalState }];
  // These settings apply to the whole window. In a single-folder window VS Code
  // exposes .vscode/settings.json as Workspace. A multi-root window uses its workspace file.
  if (vscode.workspace.workspaceFile || vscode.workspace.workspaceFolders?.length) {
    scopes.push({ target: 'Workspace', field: 'workspaceValue', state: context.workspaceState });
  }

  const failures = [];
  for (const { target, field, state } of scopes) {
    if (!state?.get || !state.update) continue;
    for (const { key, previous, replacement } of timingChanges) {
      if (!isCurrent()) return;
      const receipt = `timingMigration.1.10.2.${key}`;
      try {
        if (state.get(receipt)) continue;
        // get() would also return inherited values. Only change an explicit choice at this scope.
        const config = vscode.workspace.getConfiguration('permissionWildcarding');
        const values = config.inspect(key);
        if (!values) continue;
        if (values[field] === previous) {
          await config.update(key, replacement, vscode.ConfigurationTarget[target]);
        }
        if (!isCurrent()) return;
        // Record unchanged and missing values too, so a later choice of 20 or 5 survives reload.
        await state.update(receipt, true);
      } catch (error) {
        failures.push(`${target} ${key}: ${error.message}`);
      }
    }
  }
  if (failures.length) throw new Error(failures.join(', '));
}

module.exports = { migrateAutoLearnTiming };
