import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skill = dirname(dirname(fileURLToPath(import.meta.url)));
const root = mkdtempSync(join(tmpdir(), 'record-ledger-'));

// Every call goes through a link to the skill folder, the way an installed skill is reached.
const link = join(root, 're0-work');
symlinkSync(skill, link, process.platform === 'win32' ? 'junction' : 'dir');
test.after(() => rmSync(root, { recursive: true, force: true }));

let files = 0;
const file = (name, text) => {
  const path = join(root, `${++files}-${name}`);
  writeFileSync(path, text);
  return path;
};
// A listing command stands in for the tracker: it prints what it is given, or fails the way an unreachable tracker does.
const listing = (out, status = 0) => `"${process.execPath}" "${file('listing.mjs', `process.stdout.write(${JSON.stringify(out)}); process.exitCode = ${status};`)}"`;
const run = (...args) => spawnSync(process.execPath, [join(link, 'scripts', 'record-ledger.mjs'), ...args], { encoding: 'utf8' });

const head = '| Item | What it recorded | Verdict | Evidence |\n| --- | --- | --- | --- |\n';
const row = (item, verdict = 'kept', evidence = 'test/play.test.js, red with the fix reverted') => `| ${item} | a crash on resume | ${verdict} | ${evidence} |`;
const whole = [row('issue #1'), row('issue #2', 'missing', 'plan row: resume test, owner: client'), row('pr #3', 'designed out', 'the new loader has no cache'), row('pr #3.1', 'dropped', 'the reviewer asked for a flag nobody uses')];
const ledger = (rows) => file('LEDGER.md', `# Record ledger\n\n${head}${rows.join('\n')}\n`);
const stores = ['--store', `issue=${listing('1\n2\n')}`, '--store', `pr=${listing('[3]')}`];

test('a ledger with one row per listed item and a verdict from the set passes and counts each verdict', () => {
  const result = run(ledger(whole), ...stores);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^PASS record-ledger: issue 2 and pr 1 items, one row each; kept 1, designed out 1, other owner 0, dropped 1, missing 1/);
});

test('a listed item with no row fails', () => {
  const result = run(ledger(whole.slice(1)), ...stores);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /FAIL record-ledger: issue #1 has no row/);
});

test('a repeated row fails', () => {
  const result = run(ledger([...whole, row('pr #3', 'missing', 'owner: client')]), ...stores);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /FAIL record-ledger: pr #3 has 2 rows/);
});

test('a row for an item the listing does not hold fails, a finding row included', () => {
  const result = run(ledger([...whole, row('issue #9'), row('pr #8.1', 'dropped', 'out of scope')]), ...stores);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /issue #9 has a row, but the issue listing does not hold it/);
  assert.match(result.stderr, /pr #8\.1 has a row, but the pr listing does not hold #8/);
});

test('a repeated finding row fails', () => {
  const result = run(ledger([...whole, row('pr #3.1', 'missing', 'owner: client')]), ...stores);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /pr #3\.1 has 2 rows/);
});

test('a verdict outside the closed set fails', () => {
  const result = run(ledger([...whole.slice(1), row('issue #1', 'probably fine')]), ...stores);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /line \d+: verdict "probably fine" is outside kept, designed out, other owner, dropped, missing/);
});

test('a row with no evidence fails', () => {
  const result = run(ledger([...whole.slice(1), row('issue #1', 'kept', ' ')]), ...stores);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /line \d+: issue #1 names no evidence/);
});

test('a row with the wrong number of cells fails', () => {
  const result = run(ledger([...whole.slice(1), '| issue #1 | kept | test/play.test.js |']), ...stores);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /line \d+: the row has 3 cells; a ledger row takes 4/);
});

test('a linked item cell and an escaped pipe inside a cell still parse', () => {
  const result = run(ledger([row('[issue #1](https://tracker.example/1)', 'kept', 'test a \\| b, red with the fix reverted'), ...whole.slice(1)]), ...stores);
  assert.equal(result.status, 0, result.stderr);
});

test('a listing that cannot answer ends in SKIP and 75, never a pass', () => {
  const result = run(ledger(whole), '--store', `issue=${listing('', 1)}`, '--store', `pr=${listing('[3]')}`);
  assert.equal(result.status, 75);
  assert.match(result.stderr, /SKIP record-ledger: the issue listing could not answer/);
  assert.doesNotMatch(result.stdout, /PASS/);
});

test('a listing that prints something other than numbers is one that could not answer', () => {
  const result = run(ledger(whole), '--store', `issue=${listing('HTTP 401: sign in first\n')}`, '--store', `pr=${listing('[3]')}`);
  assert.equal(result.status, 75);
  assert.match(result.stderr, /SKIP record-ledger: the issue listing could not answer/);
});

test('a failure in one store outranks a listing another could not answer', () => {
  const result = run(ledger(whole.slice(1)), '--store', `issue=${listing('1\n2\n')}`, '--store', `pr=${listing('', 1)}`);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /issue #1 has no row/);
  assert.match(result.stderr, /SKIP record-ledger: the pr listing could not answer/);
});

test('a listing given as JSON objects with a number field is read', () => {
  const result = run(ledger(whole), '--store', `issue=${listing('[{"number":1},{"number":2}]')}`, '--store', `pr=${listing('[{"number":3}]')}`);
  assert.equal(result.status, 0, result.stderr);
});

test('rows of a store declared hand-numbered are verdict-checked and named as unchecked on the pass line', () => {
  const result = run(ledger([...whole, row('retro #1', 'other owner', 'the release checklist')]), ...stores, '--hand', 'retro');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /retro: 1 row numbered by hand, not checked against a listing/);
});

test('rows of a store given neither a listing nor a hand-numbered declaration fail, so a forgotten listing never passes', () => {
  const result = run(ledger([...whole, row('ci #7', 'dropped', 'a flaky runner, since replaced')]), ...stores);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /FAIL record-ledger: ci: 1 row names a store given no --store listing and no --hand declaration/);
});

test('a ledger of hand-numbered stores alone is checked for verdict and evidence', () => {
  assert.equal(run(ledger([row('retro #1', 'other owner', 'the release checklist')]), '--hand', 'retro').status, 0);
  const bad = run(ledger([row('retro #1', 'probably fine')]), '--hand', 'retro');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /verdict "probably fine" is outside/);
});

test('a listing that prints nothing could not answer, unless --empty declares that store empty', () => {
  const quiet = run(ledger(whole.filter((line) => !line.includes('| issue #'))), '--store', `issue=${listing('')}`, '--store', `pr=${listing('[3]')}`);
  assert.equal(quiet.status, 75);
  assert.match(quiet.stderr, /SKIP record-ledger: the issue listing could not answer \(printed no item; pass --empty issue when the store holds none\)/);
  const declared = run(ledger(whole.filter((line) => !line.includes('| issue #'))), '--store', `issue=${listing('')}`, '--store', `pr=${listing('[3]')}`, '--empty', 'issue');
  assert.equal(declared.status, 0, declared.stderr);
  assert.match(declared.stdout, /issue 0 and pr 1 items/);
});

test('a missing row whose evidence starts luck: is counted apart on the pass line', () => {
  const lucky = row('issue #2', 'missing', 'luck: the loader fix arrived in a copied file with no test; owner: client');
  const result = run(ledger([whole[0], lucky, ...whole.slice(2)]), ...stores);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /missing 1 \(luck 1\)/);
});

test('a luck: row under any verdict but missing fails, and so does one that names nothing after the mark', () => {
  const kept = run(ledger([row('issue #1', 'kept', 'luck: copied with no test'), ...whole.slice(1)]), ...stores);
  assert.equal(kept.status, 2);
  assert.match(kept.stderr, /line \d+: issue #1 holds by luck, so its verdict stays missing until a test guards it/);
  const bare = run(ledger([whole[0], row('issue #2', 'missing', 'luck:'), ...whole.slice(2)]), ...stores);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /line \d+: issue #2 names no evidence/);
});

test('a luck mark written in backticks, as the skill prints it, is still a luck mark', () => {
  const kept = run(ledger([row('issue #1', 'kept', '`luck:` copied with no test'), ...whole.slice(1)]), ...stores);
  assert.equal(kept.status, 2);
  assert.match(kept.stderr, /issue #1 holds by luck/);
  const counted = run(ledger([whole[0], row('issue #2', 'missing', '`luck:` copied with no test; owner: client'), ...whole.slice(2)]), ...stores);
  assert.equal(counted.status, 0, counted.stderr);
  assert.match(counted.stdout, /missing 1 \(luck 1\)/);
});

test('a store given both a listing and a hand-numbered declaration, or declared empty with no listing, is a usage error', () => {
  assert.equal(run(ledger(whole), ...stores, '--hand', 'issue').status, 1);
  assert.equal(run(ledger(whole), ...stores, '--empty', 'retro').status, 1);
});

test('a verdict written in backticks, as the skill prints it, still reads as that verdict', () => {
  const result = run(ledger([row('issue #1', '`kept`'), ...whole.slice(1)]), ...stores);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /kept 1,/);
});

test('a table row that names an item in a shape the ledger does not take fails instead of being skipped', () => {
  const result = run(ledger([...whole, row('pull request #12', 'dropped', 'out of scope'), row('pr#4', 'dropped', 'out of scope')]), ...stores);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /line \d+: "pull request #12" is not an item; write it as <store> #<n> or <store> #<n>\.<k>/);
  assert.match(result.stderr, /line \d+: "pr#4" is not an item/);
});

test('the listing runs in the folder the check was started from', () => {
  const here = mkdtempSync(join(root, 'checkout-'));
  writeFileSync(join(here, 'numbers.txt'), '1\n2\n');
  const reader = file('reader.mjs', "import { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync('numbers.txt', 'utf8'));\n");
  const result = spawnSync(process.execPath, [join(link, 'scripts', 'record-ledger.mjs'), ledger(whole), '--store', `issue="${process.execPath}" "${reader}"`, '--store', `pr=${listing('[3]')}`], { cwd: here, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('usage errors exit 1, as in the restart handoff: no store or hand declaration, a malformed store, an unreadable ledger', () => {
  assert.equal(run(ledger(whole)).status, 1);
  assert.equal(run(ledger(whole), '--store', 'issue').status, 1);
  assert.equal(run(join(root, 'absent.md'), ...stores).status, 1);
});
