'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { countRuleUsage, analyzeRuleUsage, summarizeRuleUsage } = require('../src/rule-usage');
const { scanHistoryFiles } = require('../src/history-adapters');

const allow = ['Bash(git status *)'];

test('an unavailable history root cannot mark rules unused, while a readable empty root can', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acolyte-usage-inventory-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const claude = path.join(home, '.claude');
  fs.mkdirSync(claude);
  fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ permissions: { allow } }));
  assert.throws(() => countRuleUsage({ home }), /missing history root/);
  const projects = path.join(claude, 'projects');
  fs.mkdirSync(projects);
  assert.deepEqual(summarizeRuleUsage(allow, countRuleUsage({ home })).noUseRules, allow);

  const read = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', function (dir, options) {
    if (dir === projects) throw Object.assign(new Error('Cannot list history'), { code: 'EACCES' });
    return read(dir, options);
  });
  assert.throws(() => countRuleUsage({ home }), /Cannot list history/);
});

test('a transcript that disappeared after enumeration makes the recount incomplete', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acolyte-usage-vanished-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = analyzeRuleUsage({ allow, files: [path.join(dir, 'gone.jsonl')], scanner: scanHistoryFiles });
  assert.equal(result.errors, 1);
  assert.equal(summarizeRuleUsage(allow, result).counted, false);
});
