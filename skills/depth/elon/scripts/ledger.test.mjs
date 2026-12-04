import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skill = dirname(dirname(fileURLToPath(import.meta.url)));
const temps = [];
const root = mkdtempSync(join(tmpdir(), 'elon-ledger-'));
temps.push(root);

// Every call goes through a link to the skill folder, the way an installed skill is reached.
const linkRoot = mkdtempSync(join(tmpdir(), 'elon-ledger-link-'));
temps.push(linkRoot);
const link = join(linkRoot, 'elon');
symlinkSync(skill, link, process.platform === 'win32' ? 'junction' : 'dir');

test.after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

let n = 0;
function ledger(...events) {
  const name = 'ledger-' + n++ + '.jsonl';
  writeFileSync(join(root, name), events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
  return name;
}
function cli(...args) {
  const run = spawnSync(process.execPath, [join(link, 'scripts', 'ledger.mjs'), ...args], { cwd: root, encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, json: () => JSON.parse(run.stdout) };
}
const removed = (item, date) => ({ date, item, event: 'remove' });
const back = (item, date) => ({ date, item, event: 'add-back' });

test('ten removals with one add-back reach the 10% line and raise no flag', () => {
  const events = [];
  for (let i = 0; i < 10; i++) events.push(removed('item' + i, '2026-11-0' + (i % 9 + 1)));
  events.push(back('item3', '2026-12-02'));
  const run = cli(ledger(...events), '--json');
  assert.equal(run.status, 0, run.stderr);
  const all = run.json().total;
  assert.deepEqual([all.removed, all.addedBack, all.rate, all.low], [10, 1, 0.1, false]);
});

test('an add-back counts in the period of the removal it undoes', () => {
  const run = cli(ledger(removed('a', '2026-10-05'), removed('b', '2026-11-05'), back('a', '2026-11-20')), '--json');
  assert.equal(run.status, 0, run.stderr);
  const byPeriod = Object.fromEntries(run.json().periods.map((p) => [p.period, p]));
  assert.equal(byPeriod['2026-10'].addedBack, 1);
  assert.equal(byPeriod['2026-11'].addedBack, 0);
});

test('a rate below 10% is flagged as possibly too conservative', () => {
  const run = cli(ledger(removed('a', '2020-11-01'), removed('b', '2020-11-02')));
  assert.equal(run.status, 0);
  assert.match(run.stdout, /below 10%/);
  assert.equal(cli(ledger(removed('a', '2020-11-01')), '--json').json().total.low, true);
});

test('a month whose removals are younger than the window is not flagged yet', () => {
  const today = new Date().toISOString().slice(0, 10);
  const run = cli(ledger(removed('a', '2020-11-01'), removed('b', today)), '--json');
  assert.equal(run.status, 0, run.stderr);
  const byPeriod = Object.fromEntries(run.json().periods.map((p) => [p.period, p]));
  assert.deepEqual([byPeriod['2020-11'].low, byPeriod['2020-11'].settled], [true, true]);
  assert.deepEqual([byPeriod[today.slice(0, 7)].low, byPeriod[today.slice(0, 7)].settled], [false, false]);
  const young = cli(ledger(removed('b', today)));
  assert.doesNotMatch(young.stdout, /below 10%/);
  assert.match(young.stdout, /too soon to judge/);
  assert.equal(cli(ledger(removed('b', today)), '--json').json().total.low, false);
});

test('the flag on settled months never sits beside a total rate above the line', () => {
  const today = new Date().toISOString().slice(0, 10);
  const events = [removed('a', '2020-11-01'), removed('b', today), removed('c', today), back('b', today), back('c', today)];
  const run = cli(ledger(...events), '--json');
  assert.deepEqual([run.json().settled.rate, run.json().settled.low, run.json().total.rate, run.json().total.low], [0, true, 0.667, false]);
  const text = cli(ledger(...events)).stdout;
  assert.match(text, /^settled: 1 removed, 0 added back, 0% \(below 10%/m);
  assert.match(text, /^total: 3 removed, 2 added back, 66\.7%$/m);
});

test('an empty ledger reports no rate and no flag', () => {
  writeFileSync(join(root, 'empty.jsonl'), '');
  const run = cli('empty.jsonl', '--json');
  assert.equal(run.status, 0);
  assert.deepEqual(run.json().total, { removed: 0, addedBack: 0, rate: null, low: false });
});

test('a rung line records an approved automation and counts in no rate', () => {
  const tried = (item, date, rung) => ({ date, item, event: 'rung', rung });
  const run = cli(ledger(removed('a', '2026-11-05'), tried('release notes', '2026-11-06', 'sentence'), tried('release notes', '2026-11-20', 'check')), '--json');
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual([run.json().total.removed, run.json().total.addedBack], [1, 0]);
  const bad = cli(ledger(tried('release notes', '2026-11-06', 'reminder')));
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /existing, sentence, table, check, script, skill or plugin/);
});

test('an add-back of an item never removed before it, a bad line or a bad date exits 2', () => {
  assert.equal(cli(ledger(back('a', '2026-11-01'))).status, 2);
  assert.equal(cli(ledger(removed('a', '2026-11-05'), back('a', '2026-11-01'))).status, 2);
  assert.equal(cli(ledger('{not json')).status, 2);
  assert.equal(cli(ledger({ date: '11/05', item: 'a', event: 'remove' })).status, 2);
  assert.equal(cli(ledger({ date: '2026-02-31', item: 'a', event: 'remove' })).status, 2);
  assert.equal(cli(ledger({ date: '2026-11-05', item: 'a', event: 'drop' })).status, 2);
  assert.equal(cli('absent.jsonl').status, 2);
  assert.equal(cli().status, 2);
});

