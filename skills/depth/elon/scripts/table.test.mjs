import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skill = dirname(dirname(fileURLToPath(import.meta.url)));
const temps = [];
const root = mkdtempSync(join(tmpdir(), 'elon-table-'));
temps.push(root);

// Every call goes through a link to the skill folder, the way an installed skill is reached.
const linkRoot = mkdtempSync(join(tmpdir(), 'elon-table-link-'));
temps.push(linkRoot);
const link = join(linkRoot, 'elon');
symlinkSync(skill, link, process.platform === 'win32' ? 'junction' : 'dir');

test.after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const header = '| Item | Serves | Source | Holds | Bought | Orphans | Re-add | Verdict | Reason |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n';
let n = 0;
function table(...rows) {
  const name = 'table-' + n++ + '.md';
  writeFileSync(join(root, name), 'Goal: ship the release.\n\n' + header + rows.join('\n') + '\n');
  return name;
}
function cli(...args) {
  const run = spawnSync(process.execPath, [join(link, 'scripts', 'table.mjs'), ...args], { cwd: root, encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, json: () => JSON.parse(run.stdout) };
}

const keep = '| export step | the release | the owner, by name | yes | users get files | the import step | high | keep | still needed |';
const mandated = '| licence notice | the release | the licence, enforced by its licensor | yes | legal use | none | n/a | mandated | the licence requires it |';
const remove = '| legacy flag | the release | a past maintainer, gone | no | nothing now | none | low, one line | remove | no caller reads it |';
const defer = '| second format | the release | the owner, by name | yes | reach | the docs page | medium | defer | resume on 2026-12-01 if a user asked for it; stop when the old format is retired |';
const ask = '| retry loop | the release | no one found | unknown |  |  |  | ask | who asked for three retries? |';

test('a filled table with every verdict passes', () => {
  const run = cli(table(keep, mandated, remove, defer, ask), '--json');
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.json().rows, 5);
});

test('a removal whose source does not hold is fine, one whose source is unknown fails', () => {
  const run = cli(table('| retry loop | the release | no one found | unknown | speed | none | low | remove | looks unused |'), '--json');
  assert.equal(run.status, 1);
  assert.match(run.json().problems[0].message, /unknown source/);
});

test('a removal without what it orphans or what re-adding costs fails', () => {
  const run = cli(table('| legacy flag | the release | a past maintainer, gone | no | nothing now |  |  | remove | no caller reads it |'), '--json');
  assert.equal(run.status, 1);
  const messages = run.json().problems.map((p) => p.message).join('\n');
  assert.match(messages, /Orphans/);
  assert.match(messages, /Re-add/);
});

test('a deferral without a date fails', () => {
  const run = cli(table('| second format | the release | the owner, by name | yes | reach | the docs page | medium | defer | later |'), '--json');
  assert.equal(run.status, 1);
  assert.match(run.json().problems[0].message, /date/);
});

test('a deferral writes a dated resume condition and a stop condition, with dates that exist', () => {
  const row = (reason) => '| second format | the release | the owner, by name | yes | reach | the docs page | medium | defer | ' + reason + ' |';
  const messages = (reason) => {
    const run = cli(table(row(reason)), '--json');
    assert.equal(run.status, 1, reason);
    return run.json().problems.map((p) => p.message).join('\n');
  };
  assert.match(messages('resume on 2026-99-99; stop when the old format is retired'), /does not exist: 2026-99-99/);
  assert.match(messages('resume on 2026-02-31; stop on 2026-06-01'), /does not exist: 2026-02-31/);
  assert.match(messages('resume on 2026-12-01 if a user asked for it'), /stop condition/);
  assert.match(messages('resume when a user asks, else stop on 2026-12-01'), /resume condition with a date/);
  assert.equal(cli(table(row('stop when the old format is retired; resume on 2026-12-01 if a user asked'))).status, 0);
  assert.equal(cli(table(row('resume on 2026-12-01 if a user asked; it stops when the old format is retired'))).status, 0);
});

test('a deferral on an unknown source and a mandate whose force is unknown are owner questions', () => {
  const deferred = cli(table('| second format | the release | no one found | unknown | reach | the docs page | medium | defer | resume on 2026-12-01; stop when retired |'), '--json');
  assert.equal(deferred.status, 1);
  assert.match(deferred.json().problems[0].message, /make the verdict ask/);
  const mandate = cli(table('| licence notice | the release | the licence, enforced by its licensor | unknown | legal use | none | n/a | mandated | the licence may have lapsed |'), '--json');
  assert.equal(mandate.status, 1);
  assert.match(mandate.json().problems[0].message, /make the verdict ask/);
  assert.equal(cli(table('| second format | the release | the owner, by name | yes | reach | the docs page | medium | defer | resumes on 2026-12-01; stops when retired |')).status, 0);
});

test('a mandated row whose constraint is no longer in force fails', () => {
  const run = cli(table('| licence notice | the release | the licence, enforced by its licensor | no | legal use | none | n/a | mandated | the licence lapsed |'), '--json');
  assert.equal(run.status, 1);
  assert.match(run.json().problems[0].message, /no longer in force/);
});

test('an empty Source is pointed at a person or a confirmed absence', () => {
  const run = cli(table('| legacy flag | the release |  | no | nothing now | none | low | remove | no caller reads it |'), '--json');
  assert.equal(run.status, 1);
  assert.match(run.json().problems[0].message, /none found and where it was searched/);
});

test('a verdict outside the set and a row with no goal fail', () => {
  const run = cli(table('| export step |  | the owner, by name | yes | users get files | none | high | maybe | unsure |'), '--json');
  assert.equal(run.status, 1);
  const messages = run.json().problems.map((p) => p.message).join('\n');
  assert.match(messages, /verdict/);
  assert.match(messages, /Serves/);
});

test('an owner question needs its question, whatever the source holds', () => {
  const run = cli(table('| retry loop | the release | the owner, by name | yes |  |  |  | ask |  |'), '--json');
  assert.equal(run.status, 1);
  assert.match(run.json().problems[0].message, /Reason/);
  assert.equal(cli(table('| audit log | the release | the owner, by name | yes | a record | none | high | ask | is a retention law behind it? |')).status, 0);
});

test('a row a mandate conflict stopped needs only its item and the reason it stopped', () => {
  assert.equal(cli(table('| export step |  |  | unknown |  |  |  | stopped | not reached: the run stopped at the licence conflict |')).status, 0);
  const run = cli(table('| export step |  |  | unknown |  |  |  | stopped |  |'), '--json');
  assert.equal(run.status, 1);
  assert.match(run.json().problems[0].message, /Reason/);
});

test('one row may carry several of simplify, accelerate and automate, never one of them with a removal', () => {
  assert.equal(cli(table('| export step | the release | the owner, by name | yes | users get files | none | high | simplify + automate | script; existing: none found; sentence, table: skipped, the steps run hourly; check: skipped, nothing to catch; simplify: one pass |')).status, 0);
  const run = cli(table('| export step | the release | the owner, by name | yes | users get files | none | high | remove + automate | gone |'), '--json');
  assert.equal(run.status, 1);
  assert.match(run.json().problems[0].message, /stands alone/);
});

test('keep joined to an improvement fails and names the verdict to write instead', () => {
  const run = cli(table('| export step | the release | the owner, by name | yes | users get files | none | high | keep + simplify | one pass |'), '--json');
  assert.equal(run.status, 1);
  assert.match(run.json().problems[0].message, /write simplify alone/);
});

const automate = (reason) => '| release notes | the release | the owner, by name | yes | users read changes | none | high | automate | ' + reason + ' |';

test('an automation names the rung of the form ladder it takes', () => {
  assert.equal(cli(table(automate('table; existing: none found; sentence: missed in two releases'))).status, 0);
  const run = cli(table('| release notes | the release | the owner, by name | yes | users read changes | none | high | simplify + automate | one pass, done by machine |'), '--json');
  assert.equal(run.status, 1);
  assert.match(run.json().problems[0].message, /existing, sentence, table, check, script, skill or plugin/);
});

test('an automation opens its Reason with its rung, not with a rung word anywhere in it', () => {
  const reasons = [
    'cost high, value high; we will check with the owner later',
    'replaces the existing manual step',
    'the team set a deadline and the flag went up',
  ];
  for (const reason of reasons) {
    const run = cli(table(automate(reason)), '--json');
    assert.equal(run.status, 1, reason + '\n' + run.stdout);
    assert.match(run.json().problems[0].message, /opens its Reason with its rung/, reason);
  }
  assert.equal(cli(table(automate('cost high, value high; existing: the build tool already takes the flag'))).status, 0);
});

test('an automation above existing names every rung below it', () => {
  const run = cli(table(automate('plugin; existing: none found')), '--json');
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.json().problems[0].message, /below it.*sentence, table, check, script, skill/);
  assert.equal(cli(table(automate("script; existing: none found in the build tool's flags; sentence, table: skipped, one miss loses payment data; check: skipped, a miss caught is already paid"))).status, 0);
  assert.equal(cli(table(automate('sentence; existing: the shell tool covers it unchanged but was wrapped and missed'))).status, 0);
});

test('every rung of the ladder counts as named, from what the work already has to a plugin', () => {
  const reasons = [
    'existing: the shell tool passes the string as it is once nothing wraps it',
    'existing: a setting the host already has turns it on',
    'existing: the formatter already takes a --fix flag that covers it',
    'sentence; existing: the shell tool was there and the miss happened anyway',
    'checklist; existing: none found; sentence: missed in two releases',
    'check; existing: none found; sentence: missed in two releases; table: skipped, the rule allows no exception',
    'hook; existing: none found; sentence, table: skipped, one miss loses data',
    'script; existing: none found; sentence, table: skipped, one miss loses data; check: caught a miss only after it cost',
    'skill; existing: none found; sentence, table: cannot be written as one line or one checklist; check: nothing to catch; script: met cases only judgment settles',
    'plugin; existing: none found; sentence, table: skipped; check, script: tried, missed; skill: the skill alone could not install the hook',
  ];
  for (const reason of reasons) {
    const run = cli(table(automate(reason)), '--json');
    assert.equal(run.status, 0, reason + '\n' + run.stdout);
  }
});

test('an escaped pipe stays inside its cell', () => {
  const run = cli(table('| a \\| b step | the release | the owner, by name | yes | both | none | high | keep | needed |'), '--json');
  assert.equal(run.status, 0, run.stdout);
});

test('a file with no item table, a missing file or a bad flag exits 2', () => {
  writeFileSync(join(root, 'prose.md'), 'no table here\n');
  assert.equal(cli('prose.md').status, 2);
  assert.equal(cli('absent.md').status, 2);
  assert.equal(cli('--bogus').status, 2);
  assert.equal(cli().status, 2);
});

