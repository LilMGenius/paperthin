import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 're0-git-'));
// The CLI reads git config like any user would, so the machine's global config (a signing key, commit.gpgsign) is shut
// out. A repository signs with a throwaway SSH key it trusts for me@example.com, so %G? reads G for a commit the
// rebuild signed; one made with { signed: false } has no user.signingkey, and signing must come out unavailable.
const globalConfig = join(scratch, 'gitconfig');
writeFileSync(globalConfig, '');
const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' };
const key = join(scratch, 'signing-key');
execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'me', '-f', key]);
const allowedSigners = join(scratch, 'allowed-signers');
writeFileSync(allowedSigners, 'me@example.com ' + readFileSync(key + '.pub', 'utf8'));
// Every call goes through a junction to this folder, the way an installed skill links its source.
symlinkSync(here, join(scratch, 'scripts'), process.platform === 'win32' ? 'junction' : 'dir');
const cli = join(scratch, 'scripts', 'rebuild.mjs');
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));

function run(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json: result.status === 0 || args[0] === 'verify' ? safeJson(result.stdout) : null };
}
const safeJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// A linear repository whose commits carry distinct authors, committers and odd raw dates, so a restamp shows. The committer
// of every commit but one is the repository user, which makes the signing rule observable; the user signs their own.
function repository(name, { signed = true } = {}) {
  const dir = mkdtempSync(join(scratch, name + '-'));
  const git = (args, extra = {}, input) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', input, env: { ...env, ...extra } }).trim();
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'me@example.com']);
  git(['config', 'user.name', 'Me']);
  git(['config', 'core.autocrlf', 'false']);
  if (signed) {
    git(['config', 'gpg.format', 'ssh']);
    git(['config', 'user.signingkey', key]);
    git(['config', 'gpg.ssh.allowedSignersFile', allowedSigners]);
  }
  const commit = (file, text, message, { author = ['Ann', 'ann@example.com'], committer = ['Me', 'me@example.com'], ad, cd, unsigned = false }) => {
    for (const [name, content] of Object.entries(typeof file === 'string' ? { [file]: text } : file)) writeFileSync(join(dir, name), content);
    git(['add', '-A']);
    const sign = signed && !unsigned && committer[1] === 'me@example.com' ? '-S' : '--no-gpg-sign';
    git(['commit', '-q', sign, '-m', message], { GIT_AUTHOR_NAME: author[0], GIT_AUTHOR_EMAIL: author[1], GIT_AUTHOR_DATE: '@' + ad, GIT_COMMITTER_NAME: committer[0], GIT_COMMITTER_EMAIL: committer[1], GIT_COMMITTER_DATE: '@' + cd });
    return git(['rev-parse', 'HEAD']);
  };
  return { dir, git, commit };
}
// A short id as a record cites it, at least seven digits and long enough to hold a letter: one of digits alone is listed
// as ambiguous, never rewritten, and a signed commit's id differs on every run.
const cite = (sha) => sha.slice(0, Math.max(7, sha.search(/[a-f]/) + 1));
const lines = (git, range) => git(['log', '--reverse', '--date=raw', '--format=%an %ae %ad %cn %ce %cd', range]).split('\n');
const diffOf = (git, sha) => git(['diff', sha + '^', sha]);

function threeCommits(name, options) {
  const repo = repository(name, options);
  const base = repo.commit('base.txt', 'base\n', 'chore: base', { ad: '1000 +0000', cd: '1000 +0000' });
  const a = repo.commit('a.txt', 'a\n', 'feat(a): add a', { ad: '2000 +0900', cd: '2600 -0130' });
  const b = repo.commit('b.txt', 'b\n', 'feat(b): add b', { author: ['Bob', 'bob@example.com'], committer: ['Bob', 'bob@example.com'], ad: '3000 +0100', cd: '3100 +0100' });
  const c = repo.commit('c.txt', 'c\n', 'fix(c): add c', { ad: '4000 +0530', cd: '4200 +0530' });
  return { ...repo, base, a, b, c };
}

test('messages rewrites one message and keeps every tree and all six identity and date fields', () => {
  const { dir, git, base, a, b, c } = threeCommits('messages');
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, a + '.txt'), 'feat(a): add the a file\n\n- a reader finds a.txt\n');
  const before = lines(git, base + '..HEAD');
  const out = run(['messages', '--repo', dir, '--base', base, '--messages', messages]);
  assert.equal(out.status, 0, out.stderr);
  const { map, new: tip, old, signing } = out.json;
  assert.equal(old, c);
  assert.equal(git(['rev-parse', 'HEAD']), c, 'no ref moved');
  assert.deepEqual(Object.keys(map), [a, b, c]);
  assert.equal(git(['diff', c, tip]), '');
  for (const sha of [a, b, c]) assert.equal(git(['rev-parse', map[sha] + '^{tree}']), git(['rev-parse', sha + '^{tree}']));
  assert.deepEqual(lines(git, base + '..' + tip), before);
  assert.equal(git(['log', '-1', '--format=%B', map[a]]), 'feat(a): add the a file\n\n- a reader finds a.txt');
  assert.equal(git(['log', '-1', '--format=%B', map[b]]), 'feat(b): add b');
  assert.equal(git(['log', '-1', '--format=%G?', map[b]]), 'N', 'Bob committed b, so it is never signed as ours');
  assert.equal(git(['log', '-1', '--format=%G?', map[a]]), 'G', 'the user committed a, so the rebuild signs it');
  assert.equal(signing, 'signed');
  const checked = run(['verify', '--repo', dir, '--old', c, '--new', tip]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(checked.json.checks.signing, 'pass');
});

test('verify fails when signing is unavailable, so the gate never passes unsigned commits of the user', () => {
  const { dir, git, base, a, c } = threeCommits('unsigned', { signed: false });
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, a + '.txt'), 'feat(a): add the a file\n');
  const out = run(['messages', '--repo', dir, '--base', base, '--messages', messages]);
  assert.equal(out.status, 0, out.stderr);
  const { map, new: tip, signing } = out.json;
  assert.match(signing, /^unavailable/);
  assert.equal(git(['log', '-1', '--format=%G?', map[a]]), 'N');
  const checked = run(['verify', '--repo', dir, '--old', c, '--new', tip]);
  assert.equal(checked.status, 1, 'unsigned is a failure, never a pass');
  assert.equal(checked.json.checks.signing, 'unavailable');
  assert.deepEqual(checked.json.unsigned, [map[a], map[c]]);
  assert.match(checked.json.failures.join('\n'), /^signing: user\.signingkey is unset/m);
});

test('a merge in range is refused with exit 2 before anything is written', () => {
  const { dir, git, base } = threeCommits('merge');
  const tip = git(['rev-parse', 'HEAD']);
  git(['checkout', '-q', '-b', 'side', base]);
  writeFileSync(join(dir, 'side.txt'), 'side\n');
  git(['add', 'side.txt']);
  git(['commit', '-q', '-m', 'feat(side): side']);
  git(['checkout', '-q', 'main']);
  git(['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
  const objects = git(['count-objects']);
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  const out = run(['messages', '--repo', dir, '--base', base, '--messages', messages]);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /not linear/);
  assert.equal(git(['count-objects']), objects);
  assert.notEqual(git(['rev-parse', 'HEAD']), tip);
  assert.equal(run(['place', '--repo', dir, '--base', base, '--late', 'HEAD', '--date', '3500 +0900']).status, 2);
});

test('place puts a late commit at its date and every later commit keeps its own diff and fields', () => {
  const { dir, git, commit, base, a, b, c } = threeCommits('place');
  const late = commit('late.txt', 'late\n', 'feat(late): add late', { ad: '9000 +0900', cd: '9000 +0900' });
  const before = lines(git, base + '..' + c);
  const out = run(['place', '--repo', dir, '--base', base, '--late', late, '--date', '2800 +0900']);
  assert.equal(out.status, 0, out.stderr);
  const { map, new: tip, placed } = out.json;
  assert.equal(git(['rev-parse', 'HEAD']), late, 'no ref moved');
  assert.deepEqual(placed, [map[late]]);
  assert.equal(map[a], a, 'a commit before the placed one keeps its id');
  assert.deepEqual(git(['rev-list', '--reverse', base + '..' + tip]).split('\n'), [a, map[late], map[b], map[c]]);
  assert.equal(git(['log', '-1', '--date=raw', '--format=%ad|%cd', map[late]]), '2800 +0900|2800 +0900');
  for (const sha of [late, b, c]) assert.equal(diffOf(git, map[sha]), diffOf(git, sha));
  assert.deepEqual(lines(git, base + '..' + tip).filter((_, i) => i !== 1), before);
  assert.equal(git(['diff', late, tip]), '');
  const checked = run(['verify', '--repo', dir, '--old', late, '--new', tip, '--placed', map[late]]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(checked.json.checks.placed, 'pass');
  assert.equal(run(['place', '--repo', dir, '--base', base, '--late', late, '--date', 'tomorrow']).status, 2);
});

test('verify exits 1 and names the line when a rebuild restamped a date', () => {
  const { dir, git, base, a, b, c } = threeCommits('restamp');
  // A rebase-style rebuild: same trees and messages, but b's committer date moved to now.
  let parent = base;
  for (const sha of [a, b, c]) {
    const [an, ae, ad, cn, ce, cd, message] = git(['log', '-1', '--date=raw', '--format=%an%x00%ae%x00%ad%x00%cn%x00%ce%x00%cd%x00%B', sha]).split('\0');
    const stamp = sha === b ? '99999 +0000' : cd;
    parent = git(['commit-tree', sha + '^{tree}', '-p', parent, '-m', message], { GIT_AUTHOR_NAME: an, GIT_AUTHOR_EMAIL: ae, GIT_AUTHOR_DATE: '@' + ad, GIT_COMMITTER_NAME: cn, GIT_COMMITTER_EMAIL: ce, GIT_COMMITTER_DATE: '@' + stamp });
  }
  const out = run(['verify', '--repo', dir, '--old', c, '--new', parent]);
  assert.equal(out.status, 1);
  assert.equal(out.json.checks.identity, 'fail');
  assert.equal(out.json.checks.tree, 'pass');
  assert.match(out.json.failures.join('\n'), new RegExp('identity: .* of ' + b + ' changed from .*3100 \\+0100.*99999 \\+0000'));
});

test('drop takes a duplicate out and later commits keep their own diffs and fields', () => {
  const { dir, git, base, a, b, c } = threeCommits('drop');
  const before = lines(git, base + '..' + c).filter((_, i) => i !== 1);
  const out = run(['drop', '--repo', dir, '--base', base, '--drop', b]);
  assert.equal(out.status, 0, out.stderr);
  const { map, new: tip, dropped } = out.json;
  assert.deepEqual(dropped, [b]);
  assert.equal(git(['rev-parse', 'HEAD']), c, 'no ref moved');
  assert.equal(map[a], a, 'a commit before the dropped one keeps its id');
  assert.deepEqual(git(['rev-list', '--reverse', base + '..' + tip]).split('\n'), [a, map[c]]);
  assert.equal(diffOf(git, map[c]), diffOf(git, c));
  assert.deepEqual(lines(git, base + '..' + tip), before);
  assert.equal(git(['ls-tree', '--name-only', tip]).split('\n').includes('b.txt'), false);
  const checked = run(['verify', '--repo', dir, '--old', c, '--new', tip, '--dropped', b]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const unnamed = run(['verify', '--repo', dir, '--old', c, '--new', tip]);
  assert.equal(unnamed.status, 1, 'a drop verify does not name is a failure');
  assert.equal(run(['drop', '--repo', dir, '--base', a, '--drop', a]).status, 2, 'a commit outside the range is refused');
});

test('verify --tags fails while a tag holds an old id, passes once each moved tag keeps its kind, message and tagger', () => {
  const { dir, git, base, b, c } = threeCommits('tags');
  const raw = (args, input) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env, input });
  git(['tag', 'light', c]);
  git(['tag', '-a', 'v-jo', c, '-m', 'release by jo\n\n  indented line\n'], { GIT_COMMITTER_NAME: 'Jo', GIT_COMMITTER_EMAIL: 'jo@example.com', GIT_COMMITTER_DATE: '@7000 +0530' });
  git(['tag', '-s', 'v-me', c, '-m', 'release by me'], { GIT_COMMITTER_DATE: '@8000 +0900' });
  git(['tag', 'dup', b]);
  const old = Object.fromEntries(['light', 'v-jo', 'v-me'].map((name) => [name, git(['rev-parse', 'refs/tags/' + name])]));
  const { map, new: tip } = run(['drop', '--repo', dir, '--base', base, '--drop', b]).json;
  const verifyTags = () => run(['verify', '--repo', dir, '--old', c, '--new', tip, '--dropped', b, '--tags', ...Object.entries(old).flatMap(([name, id]) => ['--tag', name + ':' + id])]);
  const stale = verifyTags();
  assert.equal(stale.status, 1, 'a tag left on an old id fails');
  for (const name of Object.keys(old)) assert.match(stale.json.failures.join('\n'), new RegExp('^tags: ' + name + ' still points at ' + c, 'm'));
  // The moves the skill names: a lightweight tag by update-ref, another tagger's annotated tag by mktag, the user's by git tag -s.
  git(['update-ref', 'refs/tags/light', map[c], c]);
  const remake = (text) => raw(['mktag'], text.replace(/^object [0-9a-f]+$/m, 'object ' + map[c])).trim();
  const joText = raw(['cat-file', 'tag', old['v-jo']]);
  git(['update-ref', 'refs/tags/v-jo', remake(joText), old['v-jo']]);
  const meText = raw(['cat-file', 'tag', old['v-me']]);
  const message = join(scratch, 'v-me.txt');
  writeFileSync(message, meText.slice(meText.indexOf('\n\n') + 2, meText.indexOf('-----BEGIN')));
  const [name, email, date] = git(['for-each-ref', '--format=%(taggername)|%(taggeremail:trim)|@%(taggerdate:raw)', 'refs/tags/v-me']).split('|');
  git(['tag', '-f', '-s', 'v-me', map[c], '-F', message, '--cleanup=verbatim'], { GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date });
  const moved = verifyTags();
  assert.equal(moved.status, 0, moved.stdout + moved.stderr);
  assert.equal(moved.json.checks.tags, 'pass');
  assert.deepEqual(moved.json.left, [{ tag: 'dup', commit: b }], 'a dropped commit\'s tag stays for the human and is named');
  assert.equal(run(['verify', '--repo', dir, '--old', c, '--new', tip, '--dropped', b]).json.checks.tags, 'not needed', 'tags are checked only once they moved');
  git(['update-ref', 'refs/tags/v-jo', remake(joText.replace('release by jo', 'release by someone')), git(['rev-parse', 'refs/tags/v-jo'])]);
  git(['tag', '-f', '--no-sign', 'v-me', map[c], '-F', message, '--cleanup=verbatim'], { GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date });
  const edited = verifyTags();
  assert.equal(edited.status, 1);
  assert.match(edited.json.failures.join('\n'), /^tags: v-jo .*message/m);
  assert.match(edited.json.failures.join('\n'), /^tags: v-me .*no good signature/m, 'the user\'s own tag remade unsigned fails');
  assert.equal(run(['verify', '--repo', dir, '--old', c, '--new', tip, '--tag', 'v-jo']).status, 2, 'a --tag without its old id is refused');
});

test('fold moves a fixup into the commit it fixes, which keeps its place and fields', () => {
  const { dir, git, commit, base, a, b, c } = threeCommits('fold');
  const fix = commit('a.txt', 'a fixed\n', 'fix(a): fix a', { ad: '5000 +0900', cd: '5000 +0900' });
  const before = lines(git, base + '..' + c);
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, a + '.txt'), 'feat(a): add a\n\n- a.txt holds the fixed line\n');
  const out = run(['fold', '--repo', dir, '--base', base, '--into', a, '--fold', fix, '--messages', messages]);
  assert.equal(out.status, 0, out.stderr);
  const { map, new: tip, into, folded, authors } = out.json;
  assert.equal(git(['rev-parse', 'HEAD']), fix, 'no ref moved');
  assert.deepEqual(folded, [fix]);
  assert.equal(into, map[a]);
  assert.deepEqual(authors, [], 'the fixup has the kept commit\'s author');
  assert.equal(fix in map, false, 'a folded commit has no new id');
  assert.deepEqual(git(['rev-list', '--reverse', base + '..' + tip]).split('\n'), [map[a], map[b], map[c]]);
  assert.equal(git(['show', map[a] + ':a.txt']), 'a fixed', 'the kept commit carries the folded diff');
  for (const sha of [b, c]) assert.equal(diffOf(git, map[sha]), diffOf(git, sha));
  assert.deepEqual(lines(git, base + '..' + tip), before, 'the kept commit keeps all six fields and every other its own');
  assert.equal(git(['log', '-1', '--format=%B', map[a]]), 'feat(a): add a\n\n- a.txt holds the fixed line');
  assert.equal(git(['diff', fix, tip]), '');
  const checked = run(['verify', '--repo', dir, '--old', fix, '--new', tip, '--folded', fix]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(run(['verify', '--repo', dir, '--old', fix, '--new', tip]).status, 1, 'a fold verify does not name is a failure');
  assert.equal(run(['fold', '--repo', dir, '--base', base, '--into', a, '--fold', a]).status, 2, 'a commit cannot fold into itself');
  assert.equal(run(['fold', '--repo', dir, '--base', a, '--into', c, '--fold', a]).status, 2, 'a fold outside the range is refused');
  writeFileSync(join(messages, fix + '.txt'), 'fix(a): fix a\n');
  assert.equal(run(['fold', '--repo', dir, '--base', base, '--into', a, '--fold', fix, '--messages', messages]).status, 2, 'a message for a folded commit is refused');
});

test('fold lists another author, refuses another committer\'s diff and stops on a conflict', () => {
  const { dir, git, commit, base, a, b, c } = threeCommits('fold-people');
  const out = run(['fold', '--repo', dir, '--base', base, '--into', c, '--fold', b]);
  assert.equal(out.status, 0, out.stderr);
  const { map, new: tip, authors } = out.json;
  assert.deepEqual(authors, ['Bob <bob@example.com>'], 'the folded author is listed for the message to credit');
  assert.deepEqual(git(['rev-list', '--reverse', base + '..' + tip]).split('\n'), [a, map[c]]);
  assert.deepEqual(git(['diff', '--name-only', map[c] + '^', map[c]]).split('\n'), ['b.txt', 'c.txt']);
  assert.equal(git(['diff', c, tip]), '');
  assert.equal(run(['verify', '--repo', dir, '--old', c, '--new', tip, '--folded', b]).status, 0);
  const foreign = run(['fold', '--repo', dir, '--base', base, '--into', b, '--fold', c]);
  assert.equal(foreign.status, 2, 'Bob committed b, so it never takes a diff he did not commit');
  assert.match(foreign.stderr, /bob@example\.com/);
  const late = commit('b.txt', 'b changed\n', 'fix(b): change b', { ad: '6000 +0900', cd: '6000 +0900' });
  const conflict = run(['fold', '--repo', dir, '--base', base, '--into', a, '--fold', late]);
  assert.equal(conflict.status, 1, 'a fixup of a later file does not apply at a');
  assert.match(conflict.stderr, new RegExp('replaying ' + late + ' into ' + a + ' conflicts'));
});

test('fold names each kept message that still mentions a folded commit, and a redo rewords it to cite the kept one', () => {
  const { dir, git, commit, base, a, b, c } = threeCommits('fold-mentions');
  const fix = commit('a.txt', 'a fixed\n', 'fix(a): fix a', { ad: '5000 +0900', cd: '5000 +0900' });
  const d = commit('d.txt', 'd\n', 'fix(d): add d\n\n- follows ' + cite(fix) + '\n- after "fix(a): fix a"\n', { ad: '6000 +0900', cd: '6000 +0900' });
  const out = run(['fold', '--repo', dir, '--base', base, '--into', a, '--fold', fix]);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(out.json.mentions, [
    { commit: d, new: out.json.map[d], names: fix, text: cite(fix) },
    { commit: d, new: out.json.map[d], names: fix, text: 'fix(a): fix a' },
  ], 'a folded commit leaves, so a kept message naming it by id or subject is a mention');
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, d + '.txt'), 'fix(d): add d\n\n- follows ' + cite(a) + '\n');
  const again = run(['fold', '--repo', dir, '--base', base, '--into', a, '--fold', fix, '--messages', messages]);
  assert.equal(again.status, 0, again.stderr);
  const { map, new: tip, mentions } = again.json;
  assert.deepEqual(mentions, []);
  assert.deepEqual(git(['rev-list', '--reverse', base + '..' + tip]).split('\n'), [map[a], map[b], map[c], map[d]]);
  assert.equal(git(['log', '-1', '--format=%B', map[d]]), 'fix(d): add d\n\n- follows ' + map[a].slice(0, cite(a).length), 'the redo cites the commit the fix now lives in');
  assert.equal(run(['verify', '--repo', dir, '--old', d, '--new', tip, '--folded', fix]).status, 0);
});

test('a rebuild signs the user\'s unsigned commit and a message citing a rebuilt commit cites its new id', () => {
  const { dir, git, commit, base, a, b, c } = threeCommits('resign');
  const d = commit('d.txt', 'd\n', 'fix(d): add d\n\n- follows ' + a.slice(0, 9) + ' and ' + cite(c) + ', not deadbee\n', { ad: '5000 +0900', cd: '5000 +0900', unsigned: true });
  assert.equal(run(['verify', '--repo', dir, '--old', c, '--new', d]).json.checks.signing, 'fail', 'an unsigned commit of the user fails as it stands');
  const before = lines(git, base + '..HEAD');
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, c + '.txt'), 'fix(c): add the c file\n');
  const out = run(['messages', '--repo', dir, '--base', a, '--messages', messages]);
  assert.equal(out.status, 0, out.stderr);
  const { map, new: tip, cited, signing } = out.json;
  assert.equal(map[b], b, 'a signed commit before the first change keeps its id');
  assert.notEqual(map[d], d);
  assert.equal(git(['log', '-1', '--format=%G?', map[d]]), 'G', 'the user\'s unsigned commit comes out signed');
  assert.equal(signing, 'signed');
  const length = cite(c).length;
  assert.equal(git(['log', '-1', '--format=%B', map[d]]), 'fix(d): add d\n\n- follows ' + a.slice(0, 9) + ' and ' + map[c].slice(0, length) + ', not deadbee');
  assert.deepEqual(cited, [{ commit: d, new: map[d], old: cite(c), cites: map[c].slice(0, length) }]);
  assert.deepEqual(lines(git, base + '..' + tip), before);
  assert.equal(git(['diff', d, tip]), '');
  const checked = run(['verify', '--repo', dir, '--old', d, '--new', tip]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
});

test('drop names each kept message that still mentions a dropped commit and rewrites it in the same rebuild', () => {
  const { dir, git, commit, base, a, b, c } = threeCommits('mentions');
  const d = commit('d.txt', 'd\n', 'fix(d): add d\n\n- builds on ' + b.slice(0, 7) + '\n', { ad: '5000 +0900', cd: '5000 +0900' });
  const e = commit('e.txt', 'e\n', 'fix(e): add e\n\n- reverts "feat(b): add b"\n', { ad: '6000 +0900', cd: '6000 +0900' });
  const f = commit('f.txt', 'f\n', 'fix(f): add f\n\nfollows:\n- feat(b): add b\n', { ad: '6100 +0900', cd: '6100 +0900' });
  const g = commit('g.txt', 'g\n', 'fix(g): add g\n\n- unlike feat(b): add bar\n', { ad: '6200 +0900', cd: '6200 +0900' });
  const out = run(['drop', '--repo', dir, '--base', base, '--drop', b]);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(out.json.mentions, [
    { commit: d, new: out.json.map[d], names: b, text: b.slice(0, 7) },
    { commit: e, new: out.json.map[e], names: b, text: 'feat(b): add b' },
    { commit: f, new: out.json.map[f], names: b, text: 'feat(b): add b' },
  ], 'a subject counts when quoted or on a line of its own, never inside a longer phrase');
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, d + '.txt'), 'fix(d): add d\n');
  writeFileSync(join(messages, e + '.txt'), 'fix(e): add e\n');
  writeFileSync(join(messages, f + '.txt'), 'fix(f): add f\n');
  const again = run(['drop', '--repo', dir, '--base', base, '--drop', b, '--messages', messages]);
  assert.equal(again.status, 0, again.stderr);
  const { map, new: tip, mentions } = again.json;
  assert.deepEqual(mentions, []);
  assert.deepEqual(git(['rev-list', '--reverse', base + '..' + tip]).split('\n'), [a, map[c], map[d], map[e], map[f], map[g]]);
  assert.equal(git(['log', '-1', '--format=%B', map[d]]), 'fix(d): add d');
  assert.equal(git(['log', '-1', '--format=%B', map[e]]), 'fix(e): add e');
  assert.equal(run(['verify', '--repo', dir, '--old', g, '--new', tip, '--dropped', b]).status, 0);
  const twin = commit('b2.txt', 'b\n', 'feat(b): add b', { ad: '7000 +0900', cd: '7000 +0900' });
  const docs = commit('w.txt', 'w\n', 'docs', { ad: '7100 +0900', cd: '7100 +0900' });
  commit('v.txt', 'v\n', 'docs(v): add docs index', { ad: '7200 +0900', cd: '7200 +0900' });
  assert.deepEqual(run(['drop', '--repo', dir, '--base', g, '--drop', docs]).json.mentions, [], 'a one-word subject is not a mention');
  assert.deepEqual(run(['drop', '--repo', dir, '--base', base, '--drop', twin]).json.mentions, [], 'a duplicate\'s subject, which its kept twin shares, is not a mention');
  writeFileSync(join(messages, b + '.txt'), 'feat(b): add b\n');
  assert.equal(run(['drop', '--repo', dir, '--base', base, '--drop', b, '--messages', messages]).status, 2, 'a message for the dropped commit is refused');
});

test('split moves the named paths into a commit of their own before the rest, both keeping its six fields', () => {
  const { dir, git, commit, base, a, b, c } = threeCommits('split');
  const both = commit({ 'x.txt': 'x\n', 'y.txt': 'y\n', 'a.txt': 'a changed\n' }, null, 'feat(xy): add x and y', { ad: '5000 +0900', cd: '5100 +0900' });
  const after = commit('z.txt', 'z\n', 'fix(z): add z', { ad: '6000 +0900', cd: '6000 +0900' });
  const before = lines(git, base + '..HEAD');
  const first = join(scratch, 'split-first.txt');
  writeFileSync(first, 'feat(x): add x\n');
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, both + '.txt'), 'feat(y): add y\n');
  const split = (...extra) => run(['split', '--repo', dir, '--base', base, '--at', both, ...extra]);
  const out = split('--path', 'x.txt', '--path', 'a.txt', '--message', first, '--messages', messages);
  assert.equal(out.status, 0, out.stderr);
  const { map, new: tip, first: made } = out.json;
  assert.equal(git(['rev-parse', 'HEAD']), after, 'no ref moved');
  assert.deepEqual(git(['rev-list', '--reverse', base + '..' + tip]).split('\n'), [a, b, c, made, map[both], map[after]]);
  assert.deepEqual(git(['diff', '--name-only', made + '^', made]).split('\n'), ['a.txt', 'x.txt']);
  assert.deepEqual(git(['diff', '--name-only', map[both] + '^', map[both]]).split('\n'), ['y.txt']);
  assert.equal(diffOf(git, map[after]), diffOf(git, after));
  assert.equal(git(['log', '-1', '--format=%B', made]), 'feat(x): add x');
  assert.equal(git(['log', '-1', '--format=%B', map[both]]), 'feat(y): add y');
  assert.deepEqual(lines(git, base + '..' + tip), [...before.slice(0, 4), before[3], ...before.slice(4)], 'both halves carry the split commit\'s six fields');
  assert.equal(git(['diff', after, tip]), '');
  const checked = run(['verify', '--repo', dir, '--old', after, '--new', tip, '--split', made]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(run(['verify', '--repo', dir, '--old', after, '--new', tip]).status, 1, 'a split verify does not name is a failure');
  assert.equal(split('--path', 'b.txt', '--message', first).status, 2, 'a path the commit does not change is refused');
  assert.equal(split('--path', 'x.txt', '--path', 'typo.txt', '--message', first).status, 2, 'so is one beside a path it does change');
  assert.equal(split('--path', 'x.txt', '--path', 'y.txt', '--path', 'a.txt', '--message', first).status, 2, 'a split that leaves the rest empty is refused');
  assert.equal(split('--path', 'x.txt').status, 2, 'the new commit needs its message');
  assert.equal(run(['split', '--repo', dir, '--base', c, '--at', a, '--path', 'a.txt', '--message', first]).status, 2, 'a commit outside the range is refused');
});

// A remote the rewrite was pushed to, which then took one more commit from someone else.
function pushedRepository(name) {
  const repo = threeCommits(name);
  const { dir, git, base, a, c } = repo;
  const remote = mkdtempSync(join(scratch, name + '-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote], { env });
  git(['remote', 'add', 'origin', remote]);
  git(['tag', 'light', repo.b]);
  git(['push', '-q', 'origin', 'main', 'light']);
  const r = git(['commit-tree', c + '^{tree}', '-p', c, '-m', 'fix(r): pushed by bob'], { GIT_AUTHOR_NAME: 'Bob', GIT_AUTHOR_EMAIL: 'bob@example.com', GIT_AUTHOR_DATE: '@7000 +0100', GIT_COMMITTER_NAME: 'Bob', GIT_COMMITTER_EMAIL: 'bob@example.com', GIT_COMMITTER_DATE: '@7000 +0100' });
  git(['push', '-q', 'origin', r + ':refs/heads/main']);
  git(['fetch', '-q', 'origin']);
  return { ...repo, remote, r, base, a };
}

test('refs plans every ref move a map implies, carries the commits on top, and moves nothing itself', () => {
  const { dir, git, commit, base, a, b, c, r, remote } = pushedRepository('refs');
  git(['checkout', '-q', '-b', 'side']);
  const s = commit('s.txt', 's\n', 'feat(s): add s', { ad: '8000 +0900', cd: '8000 +0900' });
  git(['checkout', '-q', '-b', 'merged', a]);
  const m = commit('m.txt', 'm\n', 'feat(m): add m', { ad: '8100 +0900', cd: '8100 +0900' });
  git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main']);
  const merge = git(['rev-parse', 'HEAD']);
  git(['checkout', '-q', 'main']);
  git(['tag', '-a', 'v-jo', c, '-m', 'release by jo'], { GIT_COMMITTER_NAME: 'Jo', GIT_COMMITTER_EMAIL: 'jo@example.com', GIT_COMMITTER_DATE: '@7000 +0530' });
  git(['tag', '-s', 'v-me', c, '-m', 'release by me'], { GIT_COMMITTER_DATE: '@8000 +0900' });
  git(['update-ref', 'refs/backup/old', a]);
  git(['update-ref', 'refs/keep/me', a]);
  git(['notes', 'add', '-m', 'reviewed', b]);
  const ledger = join(scratch, 'refs-ledger.md');
  writeFileSync(ledger, '- landed ' + cite(c) + '\n- unrelated cafe1234\n');
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, a + '.txt'), 'feat(a): add the a file\n');
  const rebuilt = run(['messages', '--repo', dir, '--base', base, '--messages', messages]);
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  const mapFile = join(scratch, 'refs-map.json');
  writeFileSync(mapFile, rebuilt.stdout);
  const { map } = rebuilt.json;
  const refsBefore = git(['for-each-ref', '--format=%(refname) %(objectname)']);
  const old = Object.fromEntries(['v-jo', 'v-me'].map((name) => [name, git(['rev-parse', 'refs/tags/' + name])]));

  const out = run(['refs', '--repo', dir, '--map', mapFile, '--remote', 'origin', '--keep', 'refs/keep/me', '--cites', ledger]);
  assert.equal(out.status, 0, out.stderr);
  const plan = out.json;
  assert.equal(git(['for-each-ref', '--format=%(refname) %(objectname)']), refsBefore, 'no ref moved');
  const carriedOf = (ref) => plan.carried.find((entry) => entry.ref === ref);
  const sideCarry = carriedOf('refs/heads/side');
  const remoteCarry = carriedOf('origin refs/heads/main');
  assert.equal(sideCarry.onto, map[c]);
  assert.equal(remoteCarry.onto, map[c], 'the commit the remote took since the read lands on the new tip');
  const newSide = sideCarry.map[s];
  const newMain = remoteCarry.map[r];
  assert.equal(git(['rev-parse', newMain + '^']), map[c]);
  assert.equal(diffOf(git, newSide), diffOf(git, s));
  assert.equal(git(['log', '-1', '--date=raw', '--format=%an %ae %ad %cn %ce %cd', newMain]), 'Bob bob@example.com 7000 +0100 Bob bob@example.com 7000 +0100');
  assert.deepEqual(plan.checkout, { ref: 'refs/heads/main', old: c, new: newMain });
  const stdin = plan.stdin.split('\n').filter(Boolean);
  assert.ok(stdin.includes('update refs/heads/side ' + newSide + ' ' + s));
  assert.ok(stdin.includes('update refs/tags/light ' + map[b] + ' ' + b));
  assert.ok(stdin.includes('update refs/backup/old ' + map[a] + ' ' + a));
  const joLine = stdin.find((line) => line.startsWith('update refs/tags/v-jo '));
  assert.ok(joLine && joLine.endsWith(' ' + old['v-jo']));
  assert.equal(git(['rev-parse', joLine.split(' ')[2] + '^{commit}']), map[c], 'another tagger\'s tag is remade on the new id');
  assert.equal(stdin.length, 4, 'the checked-out branch, the user\'s tag and the kept ref stay out of the transaction');
  assert.deepEqual(plan.sign.map((entry) => [entry.tag, entry.old, entry.commit]), [['v-me', old['v-me'], map[c]]]);
  assert.deepEqual(plan.notes, [['notes', '--ref', 'refs/notes/commits', 'copy', b, map[b]], ['notes', '--ref', 'refs/notes/commits', 'remove', b]], 'a note moves, so none stays on the old id');
  const signFolder = dirname(plan.sign[0].args[plan.sign[0].args.indexOf('-F') + 1]);
  assert.deepEqual(plan.cleanup, [signFolder], 'the folder holding the sign messages is named for deletion');
  assert.ok(existsSync(signFolder));
  assert.deepEqual(plan.push, [
    ['push', 'origin', '--force-with-lease=refs/heads/main:' + r, 'refs/heads/main:refs/heads/main'],
    ['push', 'origin', '--force-with-lease=refs/tags/light:' + b, 'refs/tags/light:refs/tags/light'],
  ]);
  assert.deepEqual(plan.left.map((entry) => [entry.ref, entry.commit]), [['refs/heads/merged', merge]]);
  assert.match(plan.left[0].reason, /merge/);
  assert.deepEqual(plan.kept, ['refs/keep/me']);
  assert.deepEqual(plan.cites, [{ file: ledger, line: 1, old: cite(c), new: map[c].slice(0, cite(c).length) }]);

  // Run the plan the way the skill does, then verify every ref.
  git(['update-index', '-q', '--refresh']);
  git(['read-tree', '-m', '-u', plan.checkout.old, plan.checkout.new]);
  execFileSync('git', ['update-ref', '--stdin'], { cwd: dir, env, input: plan.stdin + 'update ' + plan.checkout.ref + ' ' + plan.checkout.new + ' ' + plan.checkout.old + '\n' });
  for (const entry of plan.sign) git(entry.args, entry.env);
  for (const args of plan.notes) git(args);
  for (const folder of plan.cleanup) rmSync(folder, { recursive: true, force: true });
  assert.equal(git(['notes', 'show', map[b]]), 'reviewed');
  assert.equal(git(['notes', 'list']).includes(b), false, 'the old id holds no note');
  const verifyRefs = (...extra) => run(['verify', '--repo', dir, '--old', r, '--new', newMain, '--refs', '--keep', 'refs/keep/me', ...extra, '--tag', 'light:' + b, ...Object.entries(old).flatMap(([name, id]) => ['--tag', name + ':' + id])]);
  const strict = verifyRefs();
  assert.equal(strict.status, 1, 'a ref left on the old line fails until the human keeps it');
  assert.match(strict.json.failures.join('\n'), /^refs: refs\/heads\/merged still holds /m);
  const checked = verifyRefs('--keep', 'refs/heads/merged');
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(checked.json.checks.refs, 'pass');
  for (const args of plan.push) git(args);
  const atRemote = (ref) => execFileSync('git', ['rev-parse', ref], { cwd: remote, env, encoding: 'utf8' }).trim();
  assert.equal(atRemote('refs/heads/main'), newMain);
  assert.equal(atRemote('refs/tags/light'), map[b]);
});

test('refs takes another skill\'s map, leaves what rests on a dropped commit and refuses a map it cannot read', () => {
  const { dir, git, commit, base, a, b, c } = threeCommits('refs-drop');
  git(['tag', 'dup', b]);
  git(['checkout', '-q', '-b', 'onb', b]);
  const onb = commit('o.txt', 'o\n', 'feat(o): add o', { ad: '8000 +0900', cd: '8000 +0900' });
  git(['checkout', '-q', 'main']);
  const { map } = run(['drop', '--repo', dir, '--base', base, '--drop', b]).json;
  const ledger = join(scratch, 'refs-drop-ledger.md');
  writeFileSync(ledger, 'dropped ' + b + '\n');
  const mapFile = join(scratch, 'refs-drop-map.json');
  writeFileSync(mapFile, JSON.stringify({ map: { [c]: map[c], [b]: null } }));
  const out = run(['refs', '--repo', dir, '--map', mapFile, '--cites', ledger]);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(out.json.left.map((entry) => entry.ref).sort(), ['refs/heads/onb', 'refs/tags/dup']);
  assert.deepEqual(out.json.checkout, { ref: 'refs/heads/main', old: c, new: map[c] });
  assert.deepEqual(out.json.cites, [{ file: ledger, line: 1, old: b, new: null }]);
  assert.equal(git(['rev-parse', 'refs/heads/onb']), onb);
  writeFileSync(mapFile, 'not json');
  assert.equal(run(['refs', '--repo', dir, '--map', mapFile]).status, 2);
  writeFileSync(mapFile, JSON.stringify({ map: { ['f'.repeat(40)]: c } }));
  assert.equal(run(['refs', '--repo', dir, '--map', mapFile]).status, 2, 'a map naming no commit here is refused');
});

test('refs pushes a remote that is only behind, and verify --refs fails on a tag left on a carried commit', () => {
  const { dir, git, commit, base, a, c } = threeCommits('refs-behind');
  const remote = mkdtempSync(join(scratch, 'refs-behind-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote], { env });
  git(['remote', 'add', 'origin', remote]);
  const pushed = git(['rev-parse', 'HEAD~1']);
  git(['push', '-q', 'origin', pushed + ':refs/heads/main']);
  git(['checkout', '-q', '-b', 'side']);
  const s = commit('s.txt', 's\n', 'feat(s): add s', { ad: '8000 +0900', cd: '8000 +0900' });
  git(['tag', 't', s]);
  git(['checkout', '-q', 'main']);
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, a + '.txt'), 'feat(a): add the a file\n');
  const rebuilt = run(['messages', '--repo', dir, '--base', base, '--messages', messages]);
  const mapFile = join(scratch, 'refs-behind-map.json');
  writeFileSync(mapFile, rebuilt.stdout);
  const plan = run(['refs', '--repo', dir, '--map', mapFile, '--remote', 'origin']).json;
  assert.deepEqual(plan.push, [['push', 'origin', '--force-with-lease=refs/heads/main:' + pushed, 'refs/heads/main:refs/heads/main']], 'a remote behind the local branch is pushed, not left');
  assert.deepEqual(plan.left, []);
  git(['update-index', '-q', '--refresh']);
  git(['read-tree', '-m', '-u', plan.checkout.old, plan.checkout.new]);
  git(['update-ref', plan.checkout.ref, plan.checkout.new, plan.checkout.old]);
  const all = plan.stdin.split('\n').filter(Boolean);
  const tagLine = all.find((line) => line.startsWith('update refs/tags/t '));
  const others = all.filter((line) => line !== tagLine);
  assert.ok(tagLine, 'the plan moves the tag on the carried commit');
  execFileSync('git', ['update-ref', '--stdin'], { cwd: dir, env, input: others.join('\n') + '\n' });
  const verifyRefs = () => run(['verify', '--repo', dir, '--old', c, '--new', plan.checkout.new, '--refs']);
  const stale = verifyRefs();
  assert.equal(stale.status, 1, 'a tag on a carried commit still holds the old line');
  assert.match(stale.json.failures.join('\n'), /^refs: refs\/tags\/t still holds /m);
  execFileSync('git', ['update-ref', '--stdin'], { cwd: dir, env, input: tagLine + '\n' });
  const checked = verifyRefs();
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
});

// The checkout move as step 11 runs it: index and files first, then every ref in one transaction with the branch.
function moveRefs(git, dir, plan) {
  git(['update-index', '-q', '--refresh']);
  git(['read-tree', '-m', '-u', plan.checkout.old, plan.checkout.new]);
  execFileSync('git', ['update-ref', '--stdin'], { cwd: dir, env, input: plan.stdin + 'update ' + plan.checkout.ref + ' ' + plan.checkout.new + ' ' + plan.checkout.old + '\n' });
}
const saveMap = (name, out) => {
  const file = join(scratch, name + '.json');
  writeFileSync(file, out.stdout);
  return file;
};

test('a second mode builds on the first one\'s tip with --tip, and refs follows both maps in order', () => {
  const { dir, git, base, a, b, c } = threeCommits('chain');
  git(['tag', 'ta', a]);
  git(['tag', 'tc', c]);
  const first = run(['drop', '--repo', dir, '--base', base, '--drop', b]);
  assert.equal(first.status, 0, first.stderr);
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, a + '.txt'), 'feat(a): add the a file\n');
  const second = run(['messages', '--repo', dir, '--base', base, '--tip', first.json.new, '--messages', messages]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.json.old, first.json.new);
  assert.equal(git(['rev-parse', 'HEAD']), c, 'no ref moved between the runs');
  const { map, new: tip } = second.json;
  const plan = run(['refs', '--repo', dir, '--map', saveMap('chain-1', first), '--map', saveMap('chain-2', second)]);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(plan.json.checkout, { ref: 'refs/heads/main', old: c, new: tip });
  assert.deepEqual(plan.json.stdin.split('\n').filter(Boolean).sort(), ['update refs/tags/ta ' + map[a] + ' ' + a, 'update refs/tags/tc ' + tip + ' ' + c]);
  moveRefs(git, dir, plan.json);
  const checked = run(['verify', '--repo', dir, '--old', c, '--new', tip, '--dropped', b, '--refs', '--tag', 'ta:' + a, '--tag', 'tc:' + c]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(run(['messages', '--repo', dir, '--base', a, '--tip', base, '--messages', messages]).status, 2, 'a --tip that --base does not reach is refused');
});

test('a detached HEAD is refused without --tip, and refs names one left on the old line', () => {
  const { dir, git, base, a, c } = threeCommits('detached');
  git(['checkout', '-q', '--detach']);
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, a + '.txt'), 'feat(a): add the a file\n');
  const out = run(['messages', '--repo', dir, '--base', base, '--messages', messages]);
  assert.equal(out.status, 2);
  assert.match(out.stderr, /HEAD is detached/);
  const named = run(['messages', '--repo', dir, '--base', base, '--tip', 'main', '--messages', messages]);
  assert.equal(named.status, 0, named.stderr);
  const plan = run(['refs', '--repo', dir, '--map', saveMap('detached-map', named)]).json;
  assert.equal(plan.checkout, null);
  assert.deepEqual(plan.stdin, 'update refs/heads/main ' + named.json.new + ' ' + c + '\n');
  assert.deepEqual(plan.left.map((entry) => [entry.ref, entry.commit]), [['HEAD', c]]);
});

test('verify --refs fails while a note stays on an old id that has a new one', () => {
  const { dir, git, base, a, c } = threeCommits('notes');
  git(['notes', 'add', '-m', 'reviewed', a]);
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, a + '.txt'), 'feat(a): add the a file\n');
  const rebuilt = run(['messages', '--repo', dir, '--base', base, '--messages', messages]);
  const mapFile = saveMap('notes-map', rebuilt);
  const kept = run(['refs', '--repo', dir, '--map', mapFile, '--keep', 'refs/notes/commits']).json;
  assert.deepEqual([kept.notes, kept.kept], [[], ['refs/notes/commits']], 'a kept notes ref is planned like any kept ref');
  const plan = run(['refs', '--repo', dir, '--map', mapFile]).json;
  moveRefs(git, dir, plan);
  const [copy, remove] = plan.notes;
  git(copy);
  const verifyRefs = () => run(['verify', '--repo', dir, '--old', c, '--new', rebuilt.json.new, '--refs']);
  const stale = verifyRefs();
  assert.equal(stale.status, 1, 'a note copied but not removed still sits on the old id');
  assert.match(stale.json.failures.join('\n'), new RegExp('^notes: refs/notes/commits still holds a note on ' + a, 'm'));
  git(remove);
  const checked = verifyRefs();
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
});

test('a citation is an id its commit\'s own id starts with, and a digit-only one is listed, never rewritten', () => {
  const { dir, git, commit, base, a, c } = threeCommits('cites');
  // A commit whose id opens with seven digits, which a number in prose can equal.
  let digits = '';
  for (let stamp = 4300; !/^\d{7}/.test(digits) && stamp < 9000; stamp += 1) digits = git(['commit-tree', c + '^{tree}', '-p', c, '-m', 'fix(n): note n'], { GIT_AUTHOR_DATE: '@' + stamp + ' +0000', GIT_COMMITTER_DATE: '@' + stamp + ' +0000' });
  assert.match(digits, /^\d{7}/);
  git(['update-ref', 'refs/heads/main', digits]);
  git(['branch', 'cafe1234', a]);
  const d = commit('d.txt', 'd\n', 'fix(d): add d\n\n- after ' + digits.slice(0, 7) + ' and cafe1234\n', { ad: '9000 +0900', cd: '9000 +0900' });
  const messages = mkdtempSync(join(scratch, 'msgs-'));
  writeFileSync(join(messages, a + '.txt'), 'feat(a): add the a file\n');
  const out = run(['messages', '--repo', dir, '--base', base, '--messages', messages]);
  assert.equal(out.status, 0, out.stderr);
  const { map, cited, ambiguous } = out.json;
  assert.notEqual(map[digits], digits);
  assert.equal(git(['log', '-1', '--format=%B', map[d]]), 'fix(d): add d\n\n- after ' + digits.slice(0, 7) + ' and cafe1234', 'neither the number nor the ref name is rewritten');
  assert.deepEqual(cited, []);
  assert.deepEqual(ambiguous, [{ commit: d, new: map[d], old: digits.slice(0, 7), cites: map[digits].slice(0, 7) }]);
  const ledger = join(scratch, 'cites-ledger.md');
  writeFileSync(ledger, '- after ' + digits.slice(0, 7) + ', cafe1234 and ' + cite(c) + '\n');
  const plan = run(['refs', '--repo', dir, '--map', saveMap('cites-map', out), '--cites', ledger]);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(plan.json.cites, [{ file: ledger, line: 1, old: cite(c), new: map[c].slice(0, cite(c).length) }]);
  assert.deepEqual(plan.json.ambiguous, [{ file: ledger, line: 1, old: digits.slice(0, 7), new: map[digits].slice(0, 7) }]);
});

test('usage errors exit 2 and help exits 0 through the junction', () => {
  assert.equal(run(['--help']).status, 0);
  assert.equal(run(['frobnicate']).status, 2);
  assert.equal(run(['verify', '--repo', scratch]).status, 2);
  assert.equal(run(['messages', '--repo', join(scratch, 'missing'), '--base', 'HEAD', '--messages', scratch]).status, 2);
});
