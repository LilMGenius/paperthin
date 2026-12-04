import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skill = dirname(dirname(fileURLToPath(import.meta.url)));
const temps = [];
const hasSh = spawnSync('sh', ['-c', 'true']).status === 0;
const OLD_DATE = '2026-01-02T03:04:05+0000';
const ARCHIVE = 'archive/20260102-030405';

const git = (cwd, ...args) => {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: OLD_DATE, GIT_AUTHOR_DATE: OLD_DATE } });
  assert.equal(run.status, 0, 'git ' + args.join(' ') + ': ' + run.stderr);
  return run.stdout.trim();
};

// A checkout on main whose tip was committed at a fixed time, a bare remote holding that tip, and a prepared tree.
// With stores, the checkout also ignores and holds a notes folder, a dependency folder and a local file.
function fixture({ stores = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'restart-handoff-'));
  temps.push(root);
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  const prepared = join(root, 'prepared');
  mkdirSync(repo);
  mkdirSync(prepared);
  git(root, 'init', '--bare', '-b', 'main', remote);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Tester');
  git(repo, 'config', 'user.email', 'tester@example.com');
  git(repo, 'config', 'core.hooksPath', 'no-hooks');
  writeFileSync(join(repo, 'old.txt'), 'old line\n');
  if (stores) writeFileSync(join(repo, '.gitignore'), 'notes/\nnode_modules/\n*.local.md\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'old work');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', 'origin', 'main');
  if (stores) {
    mkdirSync(join(repo, 'notes', 'cycle'), { recursive: true });
    writeFileSync(join(repo, 'notes', 'cycle', 'ROUNDS.md'), 'round 1 failed\n');
    mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    writeFileSync(join(repo, 'TODO.local.md'), '- open item\n');
    writeFileSync(join(prepared, '.gitignore'), 'notes/\nnode_modules/\n*.local.md\n');
  }
  writeFileSync(join(prepared, 'fresh.txt'), 'restarted\n');
  return { root, remote, repo, prepared, oldTip: git(repo, 'rev-parse', 'HEAD') };
}

// Every call goes through a link to the skill folder, the way an installed skill is reached.
const linkRoot = mkdtempSync(join(tmpdir(), 'restart-handoff-link-'));
temps.push(linkRoot);
const link = join(linkRoot, 're0-work');
symlinkSync(skill, link, process.platform === 'win32' ? 'junction' : 'dir');

function cli(...args) {
  const run = spawnSync(process.execPath, [join(link, 'scripts', 'restart-handoff.mjs'), ...args], { encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

test.after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

test('--snapshot-only prints a handoff whose archive branch sits at the old tip and whose restart holds the prepared tree', { skip: !hasSh && 'sh is not available' }, () => {
  const f = fixture();
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', join(f.root, 'snap'));
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /PASS: archive branch name unused locally and remotely: archive\/20260102-030405/);
  assert.match(run.stdout, /# STOP: human action 1 of 3; .* push\./);
  assert.match(run.stdout, /# STOP: human action 2 of 3; .* commit\./);
  assert.match(run.stdout, /# STOP: human action 3 of 3; .* push\./);

  // The script only prints; running its output is the human step it stops at.
  const script = join(f.root, 'handoff.sh');
  writeFileSync(script, run.stdout);
  const ran = spawnSync('sh', [script], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr + ran.stdout);

  assert.equal(git(f.remote, 'rev-parse', 'refs/heads/' + ARCHIVE), f.oldTip);
  assert.equal(git(f.repo, 'rev-parse', ARCHIVE), f.oldTip);
  assert.equal(git(f.remote, 'rev-list', '--count', 'main'), '1');
  assert.equal(git(f.remote, 'ls-tree', '-r', '--name-only', 'main'), 'fresh.txt');
  assert.equal(git(f.remote, 'show', 'main:fresh.txt'), 'restarted');
  assert.equal(git(f.remote, 'show', ARCHIVE + ':old.txt'), 'old line');
  assert.equal(spawnSync('git', ['-C', f.remote, 'merge-base', '--is-ancestor', f.oldTip, 'main']).status, 1, 'restart main shares no history with the old tip');
});

test('with no --archive-name the archive branch is archive/<stamp> in the check, the inventory and the block', () => {
  const f = fixture();
  const snap = join(f.root, 'snap');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', snap);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /PASS: archive branch name unused locally and remotely: archive\/20260102-030405/);
  assert.match(readFileSync(join(snap, 'RESTART-INVENTORY.md'), 'utf8'), /archived as archive\/20260102-030405;/);
  assert.match(run.stdout, /^git branch 'archive\/20260102-030405' /m);
  assert.match(run.stdout, /^git push 'origin' 'refs\/heads\/archive\/20260102-030405:refs\/heads\/archive\/20260102-030405'$/m);
});

test('--archive-name puts the name where archive stands, in the check, the inventory and every line of the block', { skip: !hasSh && 'sh is not available' }, () => {
  const f = fixture();
  const snap = join(f.root, 'snap');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', snap, '--archive-name', 'widget-sites');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /PASS: archive branch name unused locally and remotely: widget-sites\/20260102-030405/);
  assert.match(readFileSync(join(snap, 'RESTART-INVENTORY.md'), 'utf8'), /archived as widget-sites\/20260102-030405;/);
  assert.doesNotMatch(run.stdout, /archive\//);
  const script = join(f.root, 'handoff.sh');
  writeFileSync(script, run.stdout);
  const ran = spawnSync('sh', [script], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr + ran.stdout);
  assert.equal(git(f.remote, 'rev-parse', 'refs/heads/widget-sites/20260102-030405'), f.oldTip);
  assert.equal(git(f.remote, 'branch', '--list', ARCHIVE), '');
});

test('a named archive whose branch, or a branch holding its name, already exists fails the unused-name check with exit 2', () => {
  for (const taken of ['widget-sites/20260102-030405', 'widget-sites']) {
    const f = fixture();
    git(f.repo, 'branch', taken);
    const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', join(f.root, 'snap'), '--archive-name', 'widget-sites');
    assert.equal(run.status, 2, `${taken}: ${run.stderr}`);
    assert.match(run.stderr, /FAIL: archive branch name unused locally and remotely: widget-sites\/20260102-030405/);
    assert.equal(run.stdout, '');
  }
});

test('an archive name with a slash is a usage error and exits 1', () => {
  const f = fixture();
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--archive-name', 'sites/widget');
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /--archive-name takes one segment/);
  assert.equal(run.stdout, '');
});

test('a stage keeps the dots of its version name, while a doubled or trailing dot and a .lock ending are usage errors', () => {
  const f = fixture();
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', join(f.root, 'snap'), '--archive-name', 'pre-v0.1.0');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /PASS: archive branch name unused locally and remotely: pre-v0\.1\.0\/20260102-030405/);
  for (const refused of ['v0..1', 'v0.1.', 'stage.lock']) {
    const bad = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--archive-name', refused);
    assert.equal(bad.status, 1, `${refused}: ${bad.stderr}`);
    assert.match(bad.stderr, new RegExp('--archive-name takes one segment .*: ' + refused.replace(/\./g, '\\.')));
    assert.equal(bad.stdout, '');
  }
});

test('an uppercase archive name, or one that is main or the restart branch, is a usage error and exits 1', () => {
  const f = fixture();
  for (const [args, refusal] of [
    [['--archive-name', 'Widget-Sites'], /--archive-name takes one segment .*: Widget-Sites/],
    [['--archive-name=-widget'], /--archive-name takes one segment .*: -widget/],
    [['--archive-name', 'main'], /--archive-name cannot be main or the restart branch.*: main/],
    [['--archive-name', 'restart-v0'], /--archive-name cannot be main or the restart branch.*: restart-v0/],
    [['--archive-name', 'fresh-start', '--restart-branch', 'fresh-start'], /--archive-name cannot be main or the restart branch.*: fresh-start/],
  ]) {
    const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', ...args);
    assert.equal(run.status, 1, `${args.join(' ')}: ${run.stderr}`);
    assert.match(run.stderr, refusal);
    assert.equal(run.stdout, '');
  }
});

test('a dirty checkout is refused with exit 2 and prints no handoff', () => {
  const f = fixture();
  writeFileSync(join(f.repo, 'old.txt'), 'edited\n');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only');
  assert.equal(run.status, 2);
  assert.match(run.stderr, /FAIL: working tree has no pending changes/);
  assert.equal(run.stdout, '');
  assert.equal(git(f.remote, 'rev-parse', 'main'), f.oldTip);
});

test('a remote main that moved past the recorded tip is refused with exit 2', () => {
  const f = fixture();
  const other = join(f.root, 'other');
  git(f.root, 'clone', f.remote, other);
  git(other, 'config', 'user.name', 'Other');
  git(other, 'config', 'user.email', 'other@example.com');
  git(other, 'config', 'core.hooksPath', 'no-hooks');
  writeFileSync(join(other, 'more.txt'), 'more\n');
  git(other, 'add', '.');
  git(other, 'commit', '-m', 'ahead');
  git(other, 'push', 'origin', 'main');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only');
  assert.equal(run.status, 2);
  assert.match(run.stderr, /FAIL: remote main tip matches recorded old tip/);
  assert.equal(run.stdout, '');
});

test('a prepared tree that holds a .git is refused with exit 2', () => {
  const f = fixture();
  mkdirSync(join(f.prepared, '.git'));
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only');
  assert.equal(run.status, 2);
  assert.match(run.stderr, /FAIL: prepared directory contains no \.git/);
});

test('an ignored store given no disposition is refused with exit 2 and nothing is snapshotted', () => {
  const f = fixture({ stores: true });
  const snap = join(f.root, 'snap');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', snap,
    '--ledger', 'TODO.local.md', '--leave', 'node_modules=installed dependencies');
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /FAIL: every ignored store is carried or left; unread: notes\/ \(1 file\)/);
  assert.equal(run.stdout, '');
  assert.equal(existsSync(snap), false);
});

// Whether the temporary directory's filesystem matches names regardless of case, as Windows and macOS do by default.
const probe = mkdtempSync(join(tmpdir(), 'restart-handoff-case-'));
temps.push(probe);
const caseInsensitive = existsSync(probe.toUpperCase()) && existsSync(probe.toLowerCase());

test('a ledger under docs/ named in another case is still refused on a case-insensitive checkout', { skip: !caseInsensitive && 'the filesystem tells names apart by case' }, () => {
  const f = fixture({ stores: true });
  mkdirSync(join(f.repo, 'docs'));
  writeFileSync(join(f.repo, 'docs', 'memo.local.md'), 'memo\n');
  for (const name of ['Docs/memo.local.md', 'DOCS/*.local.md']) {
    const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', join(f.root, 'snap'),
      '--ledger', name, '--ledger', 'TODO.local.md', '--leave', 'notes=probe', '--leave', 'docs=probe', '--leave', 'node_modules=installed dependencies');
    assert.equal(run.status, 2, `${name}: ${run.stderr}`);
    assert.match(run.stderr, /FAIL: Ledger cannot be carried under docs\/: docs\/memo\.local\.md/);
    assert.equal(run.stdout, '');
  }
});

test('a ledger under a tracked docs folder spelled Docs/ on disk is refused with exit 2', () => {
  const f = fixture({ stores: true });
  mkdirSync(join(f.repo, 'Docs'));
  writeFileSync(join(f.repo, 'Docs', 'guide.md'), 'guide\n');
  git(f.repo, 'add', 'Docs/guide.md');
  git(f.repo, 'commit', '-m', 'docs');
  git(f.repo, 'push', 'origin', 'main');
  writeFileSync(join(f.repo, 'Docs', 'memo.local.md'), 'memo\n');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', join(f.root, 'snap'),
    '--ledger', 'Docs/memo.local.md', '--ledger', 'TODO.local.md', '--leave', 'notes=probe', '--leave', 'node_modules=installed dependencies');
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /FAIL: Ledger cannot be carried under docs\/: Docs\/memo\.local\.md/);
  assert.equal(run.stdout, '');
});

test('a ledger named in another case on a case-insensitive checkout is counted as carried in the inventory', { skip: !caseInsensitive && 'the filesystem tells names apart by case' }, () => {
  const f = fixture({ stores: true });
  const snap = join(f.root, 'snap');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', snap,
    '--ledger', 'Notes/cycle/ROUNDS.md', '--leave', 'notes=probe', '--ledger', 'TODO.local.md', '--leave', 'node_modules=installed dependencies');
  assert.equal(run.status, 0, run.stderr);
  const inventory = readFileSync(join(snap, 'RESTART-INVENTORY.md'), 'utf8');
  assert.match(inventory, /\| notes\/ \| carry \| 1 \|  \|/);
  assert.match(inventory, /\| notes\/cycle\/ROUNDS\.md \| 15 \|/);
});

test('a leave without its reason is a usage error and exits 1', () => {
  const f = fixture({ stores: true });
  assert.equal(cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--leave', 'node_modules').status, 1);
  assert.equal(cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--leave', 'node_modules=').status, 1);
});

test('every ignored store lands in the inventory with its disposition, and carried files with their sha256', () => {
  const f = fixture({ stores: true });
  const snap = join(f.root, 'snap');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', snap,
    '--ledger', 'notes', '--ledger', '*.local.md', '--leave', 'node_modules/=installed dependencies, rebuilt by install');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /PASS: every ignored store is carried or left: 3 store\(s\), 2 file\(s\) carried, 1 left/);
  assert.equal(readFileSync(join(snap, 'notes', 'cycle', 'ROUNDS.md'), 'utf8'), 'round 1 failed\n');
  const inventory = readFileSync(join(snap, 'RESTART-INVENTORY.md'), 'utf8');
  assert.match(inventory, new RegExp(`Old main: ${f.oldTip}`));
  assert.match(inventory, /\| notes\/ \| carry \| 1 \|  \|/);
  assert.match(inventory, /\| node_modules\/ \| leave \| 1 \| installed dependencies, rebuilt by install \|/);
  assert.match(inventory, /\| TODO\.local\.md \| carry \| 1 \|  \|/);
  const sha = createHash('sha256').update('round 1 failed\n').digest('hex');
  assert.match(inventory, new RegExp(`\\| notes/cycle/ROUNDS\\.md \\| 15 \\| ${sha} \\|`));
  assert.doesNotMatch(inventory, /index\.js/);
});

test('a split store carries the files a ledger names and leaves the rest with its reason', () => {
  const f = fixture({ stores: true });
  writeFileSync(join(f.repo, 'notes', 'cycle', 'trace.bin'), 'bulk\n');
  const snap = join(f.root, 'snap');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', snap,
    '--ledger', 'notes/cycle/ROUNDS.md', '--leave', 'notes=raw traces, rerun to regenerate', '--ledger', 'TODO.local.md', '--leave', 'node_modules=installed dependencies');
  assert.equal(run.status, 0, run.stderr);
  const inventory = readFileSync(join(snap, 'RESTART-INVENTORY.md'), 'utf8');
  assert.match(inventory, /\| notes\/ \| carry 1, leave 1 \| 2 \| raw traces, rerun to regenerate \|/);
  assert.equal(existsSync(join(snap, 'notes', 'cycle', 'trace.bin')), false);
});

test('the archive commit holds the carried ledgers and the inventory, and main holds only the prepared tree', { skip: !hasSh && 'sh is not available' }, () => {
  const f = fixture({ stores: true });
  const snap = join(f.root, 'snap');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot', snap,
    '--ledger', 'notes', '--ledger', 'TODO.local.md', '--leave', 'node_modules=installed dependencies');
  assert.equal(run.status, 0, run.stderr);
  const script = join(f.root, 'handoff.sh');
  writeFileSync(script, run.stdout);
  const ran = spawnSync('sh', [script], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr + ran.stdout);
  const archived = git(f.remote, 'ls-tree', '-r', '--name-only', ARCHIVE).split('\n');
  assert.deepEqual(archived.sort(), ['.gitignore', 'RESTART-INVENTORY.md', 'TODO.local.md', 'notes/cycle/ROUNDS.md', 'old.txt']);
  assert.equal(git(f.remote, 'ls-tree', '-r', '--name-only', 'main'), '.gitignore\nfresh.txt');
  assert.equal(readFileSync(join(f.repo, 'notes', 'cycle', 'ROUNDS.md'), 'utf8'), 'round 1 failed\n');
});

test('a prepared tree without the ignore rules stops the handoff before a left store is committed', { skip: !hasSh && 'sh is not available' }, () => {
  const f = fixture({ stores: true });
  rmSync(join(f.prepared, '.gitignore'));
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot', join(f.root, 'snap'),
    '--ledger', 'notes', '--ledger', 'TODO.local.md', '--leave', 'node_modules=installed dependencies');
  assert.equal(run.status, 0, run.stderr);
  const script = join(f.root, 'handoff.sh');
  writeFileSync(script, run.stdout);
  const ran = spawnSync('sh', [script], { encoding: 'utf8' });
  assert.notEqual(ran.status, 0);
  assert.equal(git(f.remote, 'rev-parse', 'main'), f.oldTip);
  assert.equal(readFileSync(join(f.repo, 'notes', 'cycle', 'ROUNDS.md'), 'utf8'), 'round 1 failed\n', 'carried ledgers are back in the checkout when the guard stops the block');
  assert.equal(readFileSync(join(f.repo, 'TODO.local.md'), 'utf8'), '- open item\n');
});

test('a carried file edited after the snapshot stops the block before anything is committed, and keeps the edit', { skip: !hasSh && 'sh is not available' }, () => {
  const f = fixture({ stores: true });
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot', join(f.root, 'snap'),
    '--ledger', 'notes', '--ledger', 'TODO.local.md', '--leave', 'node_modules=installed dependencies');
  assert.equal(run.status, 0, run.stderr);
  writeFileSync(join(f.repo, 'notes', 'cycle', 'ROUNDS.md'), 'round 1 failed\nround 2 planned\n');
  const script = join(f.root, 'handoff.sh');
  writeFileSync(script, run.stdout);
  const ran = spawnSync('sh', [script], { encoding: 'utf8' });
  assert.notEqual(ran.status, 0);
  assert.match(ran.stderr, /changed since the snapshot: notes\/cycle\/ROUNDS\.md/);
  assert.equal(readFileSync(join(f.repo, 'notes', 'cycle', 'ROUNDS.md'), 'utf8'), 'round 1 failed\nround 2 planned\n');
  assert.equal(git(f.repo, 'branch', '--show-current'), 'main');
  assert.equal(git(f.remote, 'branch', '--list', ARCHIVE), '');
});

test('a prepared branch takes main and the carried ledgers come back to the checkout', { skip: !hasSh && 'sh is not available' }, () => {
  const f = fixture({ stores: true });
  git(f.repo, 'switch', '--orphan', 'v0');
  writeFileSync(join(f.repo, '.gitignore'), 'notes/\nnode_modules/\n*.local.md\n');
  writeFileSync(join(f.repo, 'fresh.txt'), 'restarted\n');
  git(f.repo, 'add', '.gitignore', 'fresh.txt');
  git(f.repo, 'commit', '-m', 'v0');
  const preparedTip = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'switch', 'main');
  const run = cli('--repo', f.repo, '--prepared-branch', 'v0', '--snapshot', join(f.root, 'snap'),
    '--ledger', 'notes', '--ledger', 'TODO.local.md', '--leave', 'node_modules=installed dependencies');
  assert.equal(run.status, 0, run.stderr);
  const script = join(f.root, 'handoff.sh');
  writeFileSync(script, run.stdout);
  const ran = spawnSync('sh', [script], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr + ran.stdout);
  assert.equal(git(f.remote, 'rev-parse', 'main'), preparedTip);
  assert.equal(readFileSync(join(f.repo, 'notes', 'cycle', 'ROUNDS.md'), 'utf8'), 'round 1 failed\n');
  assert.equal(readFileSync(join(f.repo, 'TODO.local.md'), 'utf8'), '- open item\n');
});

test('a checkout with no local main is refused with exit 2 naming the missing branch', () => {
  const f = fixture();
  git(f.repo, 'branch', '-m', 'main', 'trunk');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only');
  assert.equal(run.status, 2);
  assert.match(run.stderr, /FAIL: .*no local branch main/);
  assert.equal(run.stdout, '');
});

test('a snapshot directory that already holds files is refused with exit 2 and left as it was', () => {
  const f = fixture({ stores: true });
  const snap = join(f.root, 'snap');
  mkdirSync(snap);
  writeFileSync(join(snap, 'stale.md'), 'earlier run\n');
  const run = cli('--repo', f.repo, '--prepared', f.prepared, '--snapshot-only', '--snapshot', snap,
    '--ledger', 'notes', '--ledger', 'TODO.local.md', '--leave', 'node_modules=installed dependencies');
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /FAIL: Snapshot path is already in use/);
  assert.equal(run.stdout, '');
  assert.equal(readFileSync(join(snap, 'stale.md'), 'utf8'), 'earlier run\n');
  assert.equal(existsSync(join(snap, 'RESTART-INVENTORY.md')), false);
});

test('missing --repo or both prepared forms is a usage error and exits 1', () => {
  const f = fixture();
  assert.equal(cli('--prepared', f.prepared).status, 1);
  assert.equal(cli('--repo', f.repo).status, 1);
  assert.equal(cli('--repo', f.repo, '--prepared', f.prepared, '--prepared-branch', 'x').status, 1);
  const help = cli('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage:/);
});
