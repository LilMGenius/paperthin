import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skill = dirname(dirname(fileURLToPath(import.meta.url)));
const temps = [];
const temp = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

function tree(files) {
  const root = temp('deid-');
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

// Needle and decision files sit outside the tree under test, the way a person's records stay off the shared artifact.
function records(name, value) {
  const file = join(temp('deid-rec-'), name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

// Every call goes through a link to the skill folder, the way an installed skill is reached.
const linkRoot = temp('deid-link-');
const link = join(linkRoot, 'deid');
symlinkSync(skill, link, process.platform === 'win32' ? 'junction' : 'dir');

// Git never looks above the temp folder, so a fixture outside git stays outside git wherever the temp folder sits, and the
// machine's own config (an email, a signing key, line-ending conversion) is shut out, so only a fixture's config counts.
const globalConfig = join(temp('deid-config-'), 'gitconfig');
writeFileSync(globalConfig, '');
const env = { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir(), GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' };

function cli(...args) {
  const run = spawnSync(process.execPath, [join(link, 'scripts', 'deid.mjs'), ...args], { encoding: 'utf8', env });
  return { status: run.status, out: run.stdout + run.stderr, json: () => JSON.parse(run.stdout) };
}

function gitAs(cwd, extra, ...args) {
  const run = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=.no-hooks', '-c', 'init.defaultBranch=main', '-c', 'core.editor=true', '-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', ...args], { cwd, encoding: 'utf8', env: { ...env, ...extra } });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}
const git = (cwd, ...args) => gitAs(cwd, {}, ...args);

test.after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const NEEDLES = [
  { label: 'person.name', value: 'Jane Roe' },
  { label: 'person.first', value: 'Jane' },
  { label: 'person.email', value: 'jane.roe@corp-mail.net', ci: true },
  { label: 'client.id', value: 'C-\\d{6}', regex: true },
];

test('a planted needle is found with its label, and its value never reaches the output', () => {
  const root = tree({ 'src/a.js': "const owner = 'Jane Roe';\n", 'docs/b.md': 'Mail JANE.ROE@corp-mail.net about C-123456.\n', 'clean.txt': 'nothing here\n' });
  const needles = records('needles.json', NEEDLES);
  const run = cli('scan', root, '--needles', needles, '--no-git');
  assert.equal(run.status, 3);
  assert.match(run.out, /src\/a\.js:1:\d+  person\.name/);
  assert.match(run.out, /docs\/b\.md:1:\d+  person\.email/);
  assert.match(run.out, /docs\/b\.md:1:\d+  client\.id/);
  assert.doesNotMatch(run.out, /Jane|JANE|corp-mail|123456/);
  const { hits } = cli('scan', root, '--needles', needles, '--no-git', '--json').json();
  assert.deepEqual(hits.map((h) => h.file + ':' + h.label).sort(), ['docs/b.md:client.id', 'docs/b.md:person.email', 'src/a.js:person.first', 'src/a.js:person.name']);
});

test('a tree without a needle exits 0', () => {
  const root = tree({ 'a.txt': 'the operator\n' });
  assert.equal(cli('scan', root, '--needles', records('n.json', NEEDLES), '--no-git').status, 0);
});

test('apply replaces from the decision file, longest needle first, writes only changed files, and a rerun changes nothing', () => {
  const root = tree({ 'src/a.js': "const owner = 'Jane Roe';\r\nconst first = 'Jane';\r\n", 'docs/b.md': 'Mail jane.roe@corp-mail.net about C-123456.\n', 'untouched.txt': 'the operator\n' });
  const old = new Date('2020-01-01T00:00:00Z');
  utimesSync(join(root, 'untouched.txt'), old, old);
  const needles = records('needles.json', NEEDLES);
  const decisions = records('decisions.json', [
    { needle: 'person.name', replace: 'Alex Example' },
    { needle: 'person.first', replace: 'Alex' },
    { needle: 'person.email', replace: 'operator@example.com' },
    { needle: 'client.id', replace: 'C-XXXXXX' },
  ]);
  const run = cli('apply', root, '--needles', needles, '--decisions', decisions, '--no-git');
  assert.equal(run.status, 0, run.out);
  assert.equal(readFileSync(join(root, 'src/a.js'), 'utf8'), "const owner = 'Alex Example';\r\nconst first = 'Alex';\r\n");
  assert.equal(readFileSync(join(root, 'docs/b.md'), 'utf8'), 'Mail operator@example.com about C-XXXXXX.\n');
  assert.equal(statSync(join(root, 'untouched.txt')).mtimeMs, old.getTime());
  const before = statSync(join(root, 'src/a.js')).mtimeMs;
  const again = cli('apply', root, '--needles', needles, '--decisions', decisions, '--no-git', '--json');
  assert.equal(again.status, 0);
  assert.deepEqual(again.json().changed, []);
  assert.equal(statSync(join(root, 'src/a.js')).mtimeMs, before);
  assert.equal(cli('scan', root, '--needles', needles, '--decisions', decisions, '--no-git').status, 0);
});

test('a keep decision scoped to a path leaves that copy, and scan with the decisions passes', () => {
  const root = tree({ 'README.md': 'Built by Jane Roe.\n', 'src/a.js': "// Jane Roe's quote\n" });
  const needles = records('needles.json', [{ label: 'person.name', value: 'Jane Roe' }]);
  const decisions = records('decisions.json', [
    { needle: 'person.name', keep: 'the public author credit', paths: ['README.md'] },
    { needle: 'person.name', replace: 'the operator' },
  ]);
  assert.equal(cli('scan', root, '--needles', needles, '--decisions', decisions, '--no-git').status, 3);
  assert.equal(cli('apply', root, '--needles', needles, '--decisions', decisions, '--no-git').status, 0);
  assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), 'Built by Jane Roe.\n');
  assert.equal(readFileSync(join(root, 'src/a.js'), 'utf8'), "// the operator's quote\n");
  assert.equal(cli('scan', root, '--needles', needles, '--decisions', decisions, '--no-git').status, 0);
});

test('a UTF-8 byte-order mark survives a rewrite', () => {
  const root = tree({ 'a.csv': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('name\nJane Roe\n')]) });
  const needles = records('n.json', [{ label: 'person.name', value: 'Jane Roe' }]);
  assert.equal(cli('apply', root, '--needles', needles, '--decisions', records('d.json', [{ needle: 'person.name', replace: 'the operator' }]), '--no-git').status, 0);
  assert.deepEqual(readFileSync(join(root, 'a.csv')), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('name\nthe operator\n')]));
});

test('a hit with no decision is left in place and apply exits 3', () => {
  const root = tree({ 'a.txt': 'Jane Roe and C-123456\n' });
  const needles = records('needles.json', NEEDLES);
  const decisions = records('decisions.json', [{ needle: 'client.id', replace: 'C-XXXXXX' }]);
  const run = cli('apply', root, '--needles', needles, '--decisions', decisions, '--no-git');
  assert.equal(run.status, 3);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'Jane Roe and C-XXXXXX\n');
});

test('a replacement that still carries a needle is a broken decision file: exit 2 and nothing is written', () => {
  const root = tree({ 'a.txt': 'Jane Roe\n' });
  const needles = records('needles.json', NEEDLES);
  const decisions = records('decisions.json', [{ needle: 'person.name', replace: 'Jane R.' }]);
  const run = cli('apply', root, '--needles', needles, '--decisions', decisions, '--no-git');
  assert.equal(run.status, 2);
  assert.match(run.out, /person\.name.*person\.first/);
  assert.doesNotMatch(run.out, /Jane/);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'Jane Roe\n');
});

test('a file that is not UTF-8 text is reported and never rewritten', () => {
  const root = tree({ 'a.bin': Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from('Jane Roe'), Buffer.from([0])]) });
  const needles = records('needles.json', [{ label: 'person.name', value: 'Jane Roe' }]);
  const decisions = records('decisions.json', [{ needle: 'person.name', replace: 'the operator' }]);
  const scan = cli('scan', root, '--needles', needles, '--no-git', '--json');
  assert.equal(scan.status, 3);
  assert.equal(scan.json().hits[0].binary, true);
  const run = cli('apply', root, '--needles', needles, '--decisions', decisions, '--no-git');
  assert.equal(run.status, 3);
  assert.match(readFileSync(join(root, 'a.bin'), 'latin1'), /Jane Roe/);
});

test('a needle in a file or folder name is reported masked, and apply renames it from the decision file', () => {
  const root = tree({ 'clients/jane-roe/brief.md': 'nothing here\n', 'clients/jane-roe/notes.md': 'Jane Roe called\n', 'other.md': 'the client\n' });
  const needles = records('needles.json', [{ label: 'person.slug', value: 'jane-roe' }, { label: 'person.name', value: 'Jane Roe' }]);
  const run = cli('scan', root, '--needles', needles, '--no-git');
  assert.equal(run.status, 3);
  assert.match(run.out, /clients\/<person\.slug>\/brief\.md \(path\)  person\.slug/);
  assert.match(run.out, /clients\/<person\.slug>\/notes\.md:1:1  person\.name/);
  assert.doesNotMatch(run.out, /jane|Jane/);
  const decisions = records('decisions.json', [{ needle: 'person.slug', replace: 'client-a' }, { needle: 'person.name', replace: 'The client' }]);
  const applied = cli('apply', root, '--needles', needles, '--decisions', decisions, '--no-git');
  assert.equal(applied.status, 0, applied.out);
  assert.match(applied.out, /renamed clients\/<person\.slug>\/brief\.md to clients\/client-a\/brief\.md/);
  assert.doesNotMatch(applied.out, /jane|Jane/);
  assert.equal(readFileSync(join(root, 'clients/client-a/brief.md'), 'utf8'), 'nothing here\n');
  assert.equal(readFileSync(join(root, 'clients/client-a/notes.md'), 'utf8'), 'The client called\n');
  assert.ok(!existsSync(join(root, 'clients/jane-roe')), 'the emptied folder is removed');
  assert.equal(cli('scan', root, '--needles', needles, '--decisions', decisions, '--no-git').status, 0);
});

test('a rename onto a path that already exists is a broken decision file: exit 2 and nothing moves', () => {
  const root = tree({ 'jane-roe.md': 'a\n', 'client.md': 'b\n' });
  const needles = records('needles.json', [{ label: 'person.slug', value: 'jane-roe' }]);
  const run = cli('apply', root, '--needles', needles, '--decisions', records('d.json', [{ needle: 'person.slug', replace: 'client' }]), '--no-git');
  assert.equal(run.status, 2);
  assert.doesNotMatch(run.out, /jane/);
  assert.equal(readFileSync(join(root, 'jane-roe.md'), 'utf8'), 'a\n');
  assert.equal(readFileSync(join(root, 'client.md'), 'utf8'), 'b\n');
  const nested = tree({ 'jane-roe/a.md': 'a\n' });
  const emptied = cli('apply', nested, '--needles', needles, '--decisions', records('e.json', [{ needle: 'person.slug', replace: '' }]), '--no-git');
  assert.equal(emptied.status, 2, 'a replacement that empties a folder name is refused');
  assert.equal(readFileSync(join(nested, 'jane-roe/a.md'), 'utf8'), 'a\n');
});

test('a UTF-16 file with a byte-order mark is searched as text, and every file that is not UTF-8 text is listed even without a hit', () => {
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Contact Jane Roe\r\n', 'utf16le')]);
  const root = tree({
    'notes.txt': utf16,
    'roster.csv': Buffer.from([0xb1, 0xe8, 0xb9, 0xce, 0xbc, 0xf6, 0x0a]),
    'clean.md': 'the operator\n',
  });
  const needles = records('needles.json', [{ label: 'person.name', value: 'Jane Roe' }]);
  const run = cli('scan', root, '--needles', needles, '--no-git', '--json');
  assert.equal(run.status, 3);
  const result = run.json();
  assert.deepEqual(result.hits.map((h) => h.file + ':' + h.binary), ['notes.txt:true']);
  assert.deepEqual(result.notText.map((f) => f.file + ':' + f.read).sort(), ['notes.txt:utf-16le', 'roster.csv:bytes']);
  const text = cli('scan', root, '--needles', needles, '--no-git');
  assert.match(text.out, /roster\.csv \(not UTF-8 text/);
  const decisions = records('decisions.json', [{ needle: 'person.name', replace: 'the operator' }]);
  assert.equal(cli('apply', root, '--needles', needles, '--decisions', decisions, '--no-git').status, 3);
  assert.deepEqual(readFileSync(join(root, 'notes.txt')), utf16);
});

test('a Unicode property escape is refused, and lookarounds on a script\'s letters bound a short name where \\b cannot', () => {
  const root = tree({ 'a.md': '담당: 민수 님에게\n', 'b.md': '민수진 님\n' });
  assert.equal(cli('scan', root, '--needles', records('p.json', [{ label: 'owner.given-ko', value: '(?<!\\p{L})민수(?!\\p{L})', regex: true }]), '--no-git').status, 2);
  const run = cli('scan', root, '--needles', records('n.json', [{ label: 'owner.given-ko', value: '(?<![가-힣])민수(?![가-힣])', regex: true }]), '--no-git', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(run.json().hits.map((h) => h.file), ['a.md']);
});

test('the needle and decision files are never scanned when they sit inside the tree', () => {
  const root = tree({ 'a.txt': 'the operator\n' });
  writeFileSync(join(root, 'needles.local.json'), JSON.stringify([{ label: 'person.name', value: 'Jane Roe' }]));
  assert.equal(cli('scan', root, '--needles', join(root, 'needles.local.json'), '--no-git').status, 0);
});

test('inside a git work tree, an ignored file is not part of the shared artifact', () => {
  const root = tree({ '.gitignore': '*.local*\n', 'notes.local.md': 'Jane Roe\n', 'shared.md': 'Jane Roe\n' });
  git(root, 'init', '-q');
  const run = cli('scan', root, '--needles', records('n.json', [{ label: 'person.name', value: 'Jane Roe' }]), '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(run.json().hits.map((h) => h.file), ['shared.md']);
});

test('history reports the commit that introduced each needle and the messages that carry one, and moves nothing', () => {
  const root = tree({ 'a.txt': 'start\n' });
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: start');
  writeFileSync(join(root, 'a.txt'), 'owner Jane Roe\n');
  git(root, 'commit', '-q', '-am', 'feat: add owner');
  const planted = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(root, 'a.txt'), 'owner the operator\n');
  git(root, 'commit', '-q', '-am', 'fix: drop the name Jane Roe gave');
  const message = git(root, 'rev-parse', 'HEAD');
  const needles = records('n.json', [{ label: 'person.name', value: 'Jane Roe' }]);
  const run = cli('history', root, '--needles', needles, '--json');
  assert.equal(run.status, 3, run.out);
  const [entry] = run.json().needles;
  assert.equal(entry.label, 'person.name');
  assert.deepEqual(entry.content.map((c) => c.commit + ':' + c.path), [planted + ':a.txt']);
  assert.deepEqual(entry.messages, [message]);
  assert.equal(git(root, 'rev-parse', 'HEAD'), message);
  assert.equal(git(root, 'status', '--porcelain'), '');
  const text = cli('history', root, '--needles', needles);
  assert.doesNotMatch(text.out, /Jane/);
  assert.match(text.out, /repository's owner.*approval.*deid\.mjs rewrite.*moves no ref.*\/re0-git/);
  assert.match(text.out, /clones, forks and the host/);
});

// A history that reads clean at the tip and in every added line still hands each of these to whoever clones it.
const OWNER = [
  { label: 'person.name', value: 'Jane Roe' },
  { label: 'person.slug', value: 'jane-roe' },
  { label: 'person.email', value: 'jane.roe@corp-mail.net', ci: true },
  { label: 'person.legacy', value: 'José Ruíz' },
];
const AS_OWNER = ['-c', 'user.name=Jane Roe', '-c', 'user.email=jane.roe@corp-mail.net'];

function planted() {
  const root = tree({ 'a.txt': 'start\n' });
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: start');
  const at = {};
  const commit = (name, message, ...args) => {
    git(root, ...args, 'commit', '-q', '-m', message);
    at[name] = git(root, 'rev-parse', 'HEAD');
  };
  mkdirSync(join(root, 'clients', 'jane-roe'), { recursive: true });
  writeFileSync(join(root, 'clients', 'jane-roe', 'notes.md'), 'the client\n');
  git(root, 'add', '.');
  commit('path', 'feat: add client notes');
  writeFileSync(join(root, 'legacy.txt'), Buffer.from('Jos\xe9 Ru\xedz\n', 'latin1'));
  writeFileSync(join(root, 'old notes.txt'), 'mail jane.roe@corp-mail.net\n');
  git(root, 'add', '.');
  commit('content', 'feat: add legacy export');
  writeFileSync(join(root, 'a.txt'), 'start\nmore\n');
  git(root, 'add', '.');
  commit('identity', 'chore: more', ...AS_OWNER);
  git(root, 'tag', '-a', 'v1', '-m', 'delivered to Jane Roe');
  git(root, 'branch', 'client/jane-roe');
  git(root, 'rm', '-q', '-r', 'clients', 'legacy.txt', 'old notes.txt');
  git(root, 'mv', 'a.txt', 'b.txt');
  commit('clean', 'chore: drop client files');
  return { root, at };
}

test('history reads what every clone receives: past paths, contents that are not UTF-8 text, identities and refs', () => {
  const { root, at } = planted();
  const needles = records('n.json', OWNER);
  assert.equal(cli('scan', root, '--needles', needles).status, 0);
  const run = cli('history', root, '--needles', needles, '--json');
  assert.equal(run.status, 3, run.out);
  const found = Object.fromEntries(run.json().needles.map((e) => [e.label, e]));
  assert.deepEqual(found['person.slug'].paths, [{ commit: at.path, path: 'clients/<person.slug>/notes.md' }]);
  assert.deepEqual(found['person.slug'].refs, ['refs/heads/client/<person.slug>']);
  assert.deepEqual(found['person.legacy'].content, [{ commit: at.content, path: 'legacy.txt' }]);
  assert.deepEqual(found['person.email'].content, [{ commit: at.content, path: 'old notes.txt' }]);
  assert.deepEqual(found['person.email'].identities, [at.identity]);
  assert.deepEqual(found['person.name'].identities, [at.identity]);
  assert.deepEqual(found['person.name'].refs, ['refs/tags/v1']);
  assert.ok(!Object.values(found).some((e) => [...e.content, ...e.paths].some((c) => c.commit === at.clean)), 'a commit that only renames or removes enters nothing');
  const text = cli('history', root, '--needles', needles);
  assert.doesNotMatch(text.out, /Jane|jane|José|Jos�|corp-mail/);
  assert.match(text.out, /path [0-9a-f]{12} clients\/<person\.slug>\/notes\.md\n/);
  assert.match(text.out, /content [0-9a-f]{12} old notes\.txt\n/);
});

test('history names the commit a needle entered by, never a merge or an edit that only carried it', () => {
  const root = tree({ 'a.txt': 'start\n', 'b.txt': 'other\n' });
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: start');
  git(root, 'checkout', '-q', '-b', 'side');
  writeFileSync(join(root, 'a.txt'), 'owner Jane Roe\n');
  git(root, 'commit', '-q', '-am', 'feat: owner');
  const entered = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(root, 'a.txt'), 'the owner Jane Roe, again\n');
  git(root, 'commit', '-q', '-am', 'fix: reword the owner line');
  git(root, 'checkout', '-q', 'main');
  writeFileSync(join(root, 'b.txt'), 'other\nmore\n');
  git(root, 'commit', '-q', '-am', 'chore: more');
  git(root, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  writeFileSync(join(root, 'c.txt'), 'merged by Jane Roe\n');
  git(root, 'add', 'c.txt');
  git(root, 'commit', '-q', '-m', 'chore: merge side');
  const evil = git(root, 'rev-parse', 'HEAD');
  git(root, 'mv', 'c.txt', 'd.txt');
  git(root, 'commit', '-q', '-m', 'chore: rename');
  const renamed = git(root, 'rev-parse', 'HEAD');
  const run = cli('history', root, '--needles', records('n.json', [{ label: 'person.name', value: 'Jane Roe' }]), '--json');
  assert.equal(run.status, 3, run.out);
  assert.deepEqual(run.json().needles[0].content.map((c) => c.commit + ':' + c.path).sort(), [entered + ':a.txt', evil + ':c.txt', renamed + ':d.txt'].sort());
});

test('a keep without paths also covers messages, identities and refs, and a scoped keep only its own paths', () => {
  const { root, at } = planted();
  const needles = records('n.json', OWNER);
  const decisions = records('d.json', [
    { needle: 'person.slug', keep: 'the published client folder', paths: ['clients/**'] },
    { needle: 'person.name', keep: 'the public author credit' },
    { needle: 'person.email', keep: 'the public commit address' },
    { needle: 'person.legacy', replace: 'the operator' },
  ]);
  const found = Object.fromEntries(cli('history', root, '--needles', needles, '--decisions', decisions, '--json').json().needles.map((e) => [e.label, e]));
  assert.deepEqual(Object.keys(found).sort(), ['person.legacy', 'person.slug']);
  assert.deepEqual(found['person.slug'].paths, []);
  assert.deepEqual(found['person.slug'].refs, ['refs/heads/client/<person.slug>']);
  assert.deepEqual(found['person.legacy'].content, [{ commit: at.content, path: 'legacy.txt' }]);
});

test('history over a clean repository exits 0', () => {
  const root = tree({ 'a.txt': 'the operator\n' });
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: start');
  assert.equal(cli('history', root, '--needles', records('n.json', [{ label: 'person.name', value: 'Jane Roe' }])).status, 0);
});

// A branchy history with a merge, a side branch and both kinds of tag, where a client's data entered one commit and was
// carried by its descendants. Every commit has its own author and raw dates, one an author name git would trim, so a
// rewrite that restamps or tidies an identity shows.
const CLIENT = [
  { label: 'person.name', value: 'Jane Roe' },
  { label: 'person.slug', value: 'jane-roe' },
  { label: 'person.email', value: 'jane.roe@corp-mail.net', ci: true },
];
const CLIENT_DECISIONS = [
  { needle: 'person.slug', replace: 'client-a' },
  { needle: 'person.name', replace: 'the client' },
  { needle: 'person.email', replace: 'client@example.com' },
];

function leaked() {
  const root = tree({ 'a.txt': 'start\n' });
  git(root, 'init', '-q');
  const at = {};
  let n = 0;
  const commit = (name, message, author = ['Ann Lee Jr.', 'ann@example.com']) => {
    n++;
    gitAs(root, { GIT_AUTHOR_NAME: author[0], GIT_AUTHOR_EMAIL: author[1], GIT_AUTHOR_DATE: '@' + (1000 * n) + ' +0930', GIT_COMMITTER_DATE: '@' + (1000 * n + 7) + ' -0130' }, 'commit', '-q', '-a', '-m', message);
    at[name] = git(root, 'rev-parse', 'HEAD');
  };
  git(root, 'add', '.');
  commit('start', 'chore: start');
  mkdirSync(join(root, 'clients', 'jane-roe'), { recursive: true });
  writeFileSync(join(root, 'clients', 'jane-roe', 'notes.md'), 'Jane Roe called\n');
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'b.md'), 'Mail JANE.ROE@corp-mail.net\n');
  git(root, 'add', '.');
  commit('entered', 'feat: notes for Jane Roe');
  git(root, 'tag', 'light');
  git(root, 'checkout', '-q', '-b', 'side');
  writeFileSync(join(root, 'docs', 'b.md'), 'Mail JANE.ROE@corp-mail.net\nmore\n');
  commit('side', 'docs: more', ['Bob', 'bob@example.com']);
  git(root, 'checkout', '-q', 'main');
  writeFileSync(join(root, 'a.txt'), 'start\nmain\n');
  git(root, 'add', '.');
  commit('main', 'chore: main');
  git(root, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  commit('merge', 'chore: merge side');
  git(root, 'tag', '-a', 'v1', '-m', 'release');
  git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/main');
  return { root, at };
}

const identities = (root, rev) => git(root, 'log', '--date=raw', '--format=%an|%ae|%ad|%cn|%ce|%cd|%P', rev).split('\n').map((line) => line.split('|').slice(0, 6).join('|'));

test('rewrite applies the decision file to every past file, path and message, keeps every identity and date, and moves no ref', () => {
  const { root, at } = leaked();
  const needles = records('n.json', CLIENT);
  const decisions = records('d.json', CLIENT_DECISIONS);
  const refsBefore = git(root, 'for-each-ref', '--format=%(refname) %(objectname)');
  const run = cli('rewrite', root, '--needles', needles, '--decisions', decisions, '--json');
  assert.equal(run.status, 0, run.out);
  assert.doesNotMatch(run.out, /Jane|JANE|jane|corp-mail/);
  const result = run.json();
  const { map } = result;
  assert.equal(git(root, 'for-each-ref', '--format=%(refname) %(objectname)'), refsBefore, 'no ref moved');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(map[at.start], at.start, 'a commit the needles never reached keeps its id');
  for (const name of ['entered', 'side', 'main', 'merge']) assert.notEqual(map[at[name]], at[name], name + ' carries the needle or descends from it, so it gets a new id');
  assert.deepEqual(identities(root, map[at.merge]), identities(root, at.merge), 'authors, committers and raw dates are kept byte for byte');
  assert.deepEqual(git(root, 'rev-list', '--parents', '-1', map[at.merge]).split(' ').slice(1), [map[at.main], map[at.side]], 'the merge keeps its two parents, rewritten');
  assert.deepEqual(git(root, 'ls-tree', '-r', '--name-only', map[at.merge]).split('\n'), ['a.txt', 'clients/client-a/notes.md', 'docs/b.md']);
  assert.equal(git(root, 'show', map[at.merge] + ':clients/client-a/notes.md'), 'the client called');
  assert.equal(git(root, 'show', map[at.side] + ':docs/b.md'), 'Mail client@example.com\nmore');
  assert.equal(git(root, 'log', '-1', '--format=%B', map[at.entered]), 'feat: notes for the client');
  assert.equal(git(root, 'cat-file', '-t', map[at.merge]), 'commit');
  assert.deepEqual(result.refs.map((r) => r.ref + ' ' + r.kind + ' ' + (r.new === map[r.old])).sort(), ['refs/heads/main ref true', 'refs/heads/side ref true', 'refs/tags/light ref true', 'refs/tags/v1 annotated tag true']);
  assert.equal(result.check.needles.length, 0);
  assert.equal(cli('history', root, '--needles', needles, '--rev', map[at.merge]).status, 0, 'the rewritten line carries no needle');
  const again = cli('rewrite', root, '--needles', needles, '--decisions', decisions, '--json').json();
  assert.deepEqual(again.map, map, 'a rerun writes the same commits');
  const text = cli('rewrite', root, '--needles', needles, '--decisions', decisions);
  assert.match(text.out, /rewrote 4 of 5 commit\(s\)/);
  assert.match(text.out, /refs\/heads\/main [0-9a-f]{12} -> [0-9a-f]{12}/);
  assert.match(text.out, /no ref was moved/);
});

test('rewrite gives each ref the id it holds for its lease and marks remote-tracking refs, so the hand move of step 10 goes through for branches and annotated tags', () => {
  const { root } = leaked();
  const origin = join(temp('deid-origin-'), 'origin.git');
  git(tmpdir(), 'init', '-q', '--bare', origin);
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', 'main', 'side', 'refs/tags/v1', 'refs/tags/light');
  const run = cli('rewrite', root, '--needles', records('n.json', CLIENT), '--decisions', records('d.json', CLIENT_DECISIONS), '--json');
  assert.equal(run.status, 0, run.out);
  const { refs } = run.json();
  assert.deepEqual(refs.map((r) => r.ref + ' ' + r.kind).sort(), ['refs/heads/main ref', 'refs/heads/side ref', 'refs/remotes/origin/main remote-tracking', 'refs/remotes/origin/side remote-tracking', 'refs/tags/light ref', 'refs/tags/v1 annotated tag']);
  for (const r of refs) assert.equal(r.lease, git(root, 'rev-parse', r.ref), r.ref + ' leases on the id it holds');
  const tag = refs.find((r) => r.kind === 'annotated tag');
  assert.notEqual(tag.lease, tag.old, 'an annotated tag holds its tag object, not the commit');
  const oldTag = git(root, 'cat-file', 'tag', tag.lease) + '\n';
  for (const r of refs.filter((r) => r.kind === 'ref')) git(root, 'update-ref', r.ref, r.new, r.lease);
  git(root, 'reset', '-q');
  git(root, 'diff', '--cached', '--quiet');
  const made = spawnSync('git', ['mktag'], { cwd: root, input: oldTag.replace(/^object \S+/, 'object ' + tag.new), encoding: 'utf8', env });
  assert.equal(made.status, 0, made.stderr);
  git(root, 'update-ref', tag.ref, made.stdout.trim(), tag.lease);
  assert.equal(git(root, 'cat-file', 'tag', tag.ref) + '\n', oldTag.replace(/^object \S+/, 'object ' + tag.new), 'the remade tag keeps its tagger, date and message');
  const tracked = (branch) => refs.find((r) => r.ref === 'refs/remotes/origin/' + branch).old;
  git(root, 'push', '-q', ...['main', 'side'].map((b) => '--force-with-lease=refs/heads/' + b + ':' + tracked(b)), 'origin', 'main', 'side');
  const leases = refs.filter((r) => r.ref.startsWith('refs/tags/')).map((r) => '--force-with-lease=' + r.ref + ':' + r.lease);
  git(root, 'push', '-q', ...leases, 'origin', 'refs/tags/v1', 'refs/tags/light');
  for (const r of refs.filter((r) => r.kind !== 'remote-tracking')) assert.equal(git(origin, 'rev-parse', r.ref), git(root, 'rev-parse', r.ref), r.ref + ' reached the remote');
  for (const r of refs.filter((r) => r.kind === 'remote-tracking')) assert.equal(git(root, 'rev-parse', r.ref), r.new, r.ref + ' moved with its push');
});

// A needle entered in a local commit the remote never had: the remote's branch kept its id, so step 10's hand move has to find
// a lease and a real ref name the map does not spell out.
function aheadOfRemote() {
  const root = tree({ 'a.txt': 'start\n' });
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: start');
  const origin = join(temp('deid-origin-'), 'origin.git');
  git(tmpdir(), 'init', '-q', '--bare', origin);
  git(root, 'remote', 'add', 'origin', origin);
  git(root, 'push', '-q', 'origin', 'main');
  writeFileSync(join(root, 'a.txt'), 'start\nJane Roe called\n');
  git(root, 'commit', '-q', '-am', 'feat: notes');
  return { root, origin, entered: git(root, 'rev-parse', 'HEAD') };
}

test('a ref named after a kept value arrives masked with carries empty, so step 10 reads the real name of every ref that shows a label', () => {
  const { root, entered } = aheadOfRemote();
  git(root, 'branch', 'by/janeroe-dev');
  const needles = records('n.json', [...CLIENT, { label: 'person.handle', value: 'janeroe-dev' }]);
  const decisions = records('d.json', [{ needle: 'person.handle', keep: 'public profile the owner chose' }, ...CLIENT_DECISIONS]);
  const run = cli('rewrite', root, '--needles', needles, '--decisions', decisions, '--json');
  assert.equal(run.status, 0, run.out);
  assert.doesNotMatch(run.out, /janeroe/);
  const entry = run.json().refs.find((r) => r.ref.includes('<person.handle>'));
  assert.deepEqual([entry.ref, entry.kind, entry.carries], ['refs/heads/by/<person.handle>', 'ref', []], 'a kept value is masked in the name but carries nothing open');
  const real = git(root, 'for-each-ref', '--points-at', entry.lease, '--format=%(refname)', 'refs/heads').split('\n').filter((name) => name !== 'refs/heads/main');
  assert.deepEqual(real, ['refs/heads/by/janeroe-dev']);
  git(root, 'update-ref', real[0], entry.new, entry.lease);
  assert.equal(git(root, 'rev-parse', 'by/janeroe-dev'), entry.new);
  assert.notEqual(entry.old, entry.new);
  assert.equal(entry.old, entered);
});

test('a branch whose remote-tracking ref kept its id has no remote-tracking entry, and its push leases on that ref\'s current value', () => {
  const { root, origin } = aheadOfRemote();
  const pushed = git(root, 'rev-parse', 'refs/remotes/origin/main');
  const run = cli('rewrite', root, '--needles', records('n.json', CLIENT), '--decisions', records('d.json', CLIENT_DECISIONS), '--json');
  assert.equal(run.status, 0, run.out);
  const { refs } = run.json();
  assert.deepEqual(refs.map((r) => r.ref + ' ' + r.kind), ['refs/heads/main ref'], 'the remote\'s commit kept its id, so its remote-tracking ref is not listed');
  const [main] = refs;
  git(root, 'update-ref', main.ref, main.new, main.lease);
  git(root, 'reset', '-q');
  git(root, 'push', '-q', '--force-with-lease=refs/heads/main:' + pushed, 'origin', 'main');
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), main.new);
  assert.equal(git(root, 'rev-parse', 'refs/remotes/origin/main'), main.new, 'the push moved the remote-tracking ref');
});

test('a branch behind its remote lists both entries, and step 10\'s containment check stops its push before the force drops the remote\'s commit', () => {
  const { root, origin } = aheadOfRemote();
  git(root, 'push', '-q', 'origin', 'main');
  writeFileSync(join(root, 'b.txt'), 'teammate\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'feat: teammate work');
  git(root, 'push', '-q', 'origin', 'main');
  git(root, 'reset', '-q', '--hard', 'HEAD~1');
  const run = cli('rewrite', root, '--needles', records('n.json', CLIENT), '--decisions', records('d.json', CLIENT_DECISIONS), '--json');
  assert.equal(run.status, 0, run.out);
  const entry = (name) => run.json().refs.find((r) => r.ref === name);
  const [local, tracking] = [entry('refs/heads/main'), entry('refs/remotes/origin/main')];
  assert.ok(local && tracking, 'both the branch and its remote-tracking ref sit on rewritten commits');
  git(root, 'update-ref', local.ref, local.new, local.lease);
  const contains = spawnSync('git', ['merge-base', '--is-ancestor', tracking.new, 'main'], { cwd: root, env });
  assert.equal(contains.status, 1, 'the branch lacks the remote\'s commit, so it is not pushed');
  git(root, 'merge', '-q', '--ff-only', tracking.new);
  assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', tracking.new, 'main'], { cwd: root, env }).status, 0);
  git(root, 'push', '-q', '--force-with-lease=refs/heads/main:' + tracking.old, 'origin', 'main');
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), tracking.new, 'the remote keeps the teammate\'s commit, rewritten');
});

test('a tag of a tag leases on its outer tag, and step 10\'s recipe remakes it pointing straight at the new commit', () => {
  const { root, entered } = aheadOfRemote();
  git(root, 'tag', '-a', 'inner', '-m', 'inner tag');
  git(root, 'tag', '-a', 'outer', 'inner', '-m', 'outer tag');
  const run = cli('rewrite', root, '--needles', records('n.json', CLIENT), '--decisions', records('d.json', CLIENT_DECISIONS), '--json');
  assert.equal(run.status, 0, run.out);
  const outer = run.json().refs.find((r) => r.ref === 'refs/tags/outer');
  assert.deepEqual([outer.kind, outer.old, outer.lease], ['annotated tag', entered, git(root, 'rev-parse', 'refs/tags/outer')]);
  const input = (git(root, 'cat-file', 'tag', outer.lease) + '\n').replace(/^object \S+/, 'object ' + outer.new).replace(/^type \S+$/m, 'type commit');
  const made = spawnSync('git', ['mktag'], { cwd: root, input, encoding: 'utf8', env });
  assert.equal(made.status, 0, made.stderr);
  git(root, 'update-ref', outer.ref, made.stdout.trim(), outer.lease);
  assert.equal(git(root, 'cat-file', 'tag', 'outer') + '\n', input, 'the outer tag keeps its tagger, date and message');
  assert.equal(git(root, 'rev-parse', 'outer^{}'), outer.new);
  assert.match(git(root, 'cat-file', 'tag', 'outer'), /^type commit$/m, 'the inner tag is left out');
});

test('the script header names every exit code the CLI returns, the identity residue 4 included', () => {
  const source = readFileSync(join(skill, 'scripts', 'deid.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const exits = source.match(/\/\/ Exit codes:([\s\S]*?)\n(?!\/\/)/)[1].replace(/\n\/\/ ?/g, ' ');
  for (const code of ['0', '2', '3', '4']) assert.match(exits, new RegExp('(?:^|;)\\s*' + code + ' '), 'exit ' + code + ' is named');
  assert.match(exits, /(?:^|;)\s*4 [^;]*identit[^;]*\(history, rewrite\)/, 'exit 4 says what it means and which commands return it');
});

test('rewrite leaves what no decision or encoding lets it change, names refs whose name or tag message still spells a needle, and exits 3', () => {
  const { root, at } = planted();
  const needles = records('n.json', OWNER);
  const decisions = records('d.json', [
    { needle: 'person.slug', replace: 'client-a' },
    { needle: 'person.name', replace: 'the client' },
    { needle: 'person.email', replace: 'client@example.com' },
    { needle: 'person.legacy', replace: 'the operator' },
  ]);
  const run = cli('rewrite', root, '--needles', needles, '--decisions', decisions, '--json');
  assert.equal(run.status, 3, run.out);
  const result = run.json();
  const left = Object.fromEntries(result.check.needles.map((e) => [e.label, e]));
  assert.deepEqual(left['person.email'].identities, [result.map[at.identity]], 'an identity is kept as it was');
  assert.deepEqual(left['person.legacy'].content.map((c) => c.path), ['legacy.txt'], 'a file that is not UTF-8 text is never rewritten');
  assert.equal(git(root, 'show', result.map[at.content] + ':old notes.txt'), 'mail client@example.com');
  const carried = Object.fromEntries(result.refs.map((r) => [r.ref, r.carries]));
  assert.deepEqual(carried['refs/heads/client/<person.slug>'], ['person.slug']);
  assert.deepEqual(carried['refs/tags/v1'], ['person.name']);
  assert.doesNotMatch(cli('rewrite', root, '--needles', needles, '--decisions', decisions).out, /Jane|jane|José|corp-mail/);
});

test('an identity the rewrite keeps is residue apart from open hits: exit 4 once nothing else is left, and history advises rewrite only for what it can change', () => {
  const root = tree({ 'a.txt': 'start\n' });
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: start');
  writeFileSync(join(root, 'a.txt'), 'owner Jane Roe\n');
  git(root, ...AS_OWNER, 'commit', '-q', '-am', 'feat: add owner');
  const owned = git(root, 'rev-parse', 'HEAD');
  git(root, ...AS_OWNER, 'tag', '-a', 'v1', '-m', 'release');
  const needles = records('n.json', CLIENT);
  const decisions = records('d.json', CLIENT_DECISIONS);
  assert.equal(cli('history', root, '--needles', needles, '--decisions', decisions).status, 3, 'the past file is open until the rewrite');
  const run = cli('rewrite', root, '--needles', needles, '--decisions', decisions, '--json');
  assert.equal(run.status, 4, run.out);
  const { map, check, refs } = run.json();
  assert.deepEqual(check.open, []);
  assert.deepEqual(check.residue, ['person.name', 'person.email']);
  assert.deepEqual(check.needles.map((e) => e.identities), [[map[owned]], [map[owned]]], 'the report names the residue per commit');
  const tag = refs.find((r) => r.ref === 'refs/tags/v1');
  assert.deepEqual([tag.carries, tag.tagger], [[], ['person.name', 'person.email']], 'a tagger is identity residue, not a name or message to reword');
  git(root, 'update-ref', 'refs/heads/main', map[owned], owned);
  const remade = spawnSync('git', ['mktag'], { cwd: root, input: (git(root, 'cat-file', 'tag', tag.lease) + '\n').replace(/^object \S+/, 'object ' + tag.new), encoding: 'utf8', env });
  git(root, 'update-ref', 'refs/tags/v1', remade.stdout.trim(), tag.lease);
  const after = cli('history', root, '--needles', needles, '--decisions', decisions);
  assert.equal(after.status, 4, after.out);
  assert.match(after.out, /identity [0-9a-f]{12}/);
  assert.match(after.out, /tagger refs\/tags\/v1/);
  assert.match(after.out, /keeps authorship/);
  assert.doesNotMatch(after.out, /deid\.mjs rewrite/, 'rewrite cannot change an identity, so it is not advised');
  assert.doesNotMatch(after.out, /Jane|jane|corp-mail/);
  git(root, 'branch', 'for/jane-roe');
  const named = cli('history', root, '--needles', needles, '--decisions', decisions);
  assert.equal(named.status, 3, 'a ref name stays open until the repository\'s owner renames it');
  assert.match(named.out, /rename/);
  assert.doesNotMatch(named.out, /deid\.mjs rewrite/);
});

test('rewrite over a range reads every object its commits reach, keeps --not with the revisions after it, and refuses a shallow clone', () => {
  const root = tree({ 'sub/a.txt': 'Jane Roe\n' });
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: start');
  const first = git(root, 'rev-parse', 'HEAD');
  for (const name of ['b', 'c']) {
    writeFileSync(join(root, name + '.txt'), name + '\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'chore: ' + name);
  }
  const needles = records('n.json', [{ label: 'person.name', value: 'Jane Roe' }]);
  const decisions = records('d.json', [{ needle: 'person.name', replace: 'the client' }]);
  const ranged = cli('rewrite', root, '--needles', needles, '--decisions', decisions, '--rev', first + '..main', '--json');
  assert.equal(ranged.status, 3, 'the commit before the range still carries the needle, and the check says so');
  const { map, commits, check } = ranged.json();
  assert.equal(commits, 2);
  assert.deepEqual(check.needles[0].content.map((c) => c.commit), [first]);
  const tip = map[git(root, 'rev-parse', 'main')];
  assert.equal(git(root, 'show', tip + ':sub/a.txt'), 'the client', 'a file the range\'s commits only carry is rewritten too');
  assert.equal(git(root, 'rev-parse', tip + '~2'), first, 'the oldest rewritten commit keeps the parent outside the range');
  assert.equal(cli('rewrite', root, '--needles', needles, '--decisions', decisions, '--rev', 'main', '--rev=--not', '--rev', first, '--json').json().commits, 2);
  const shallow = join(temp('deid-shallow-'), 'clone');
  git(tmpdir(), 'clone', '-q', '--depth', '1', 'file://' + root.replace(/\\/g, '/'), shallow);
  const refused = cli('rewrite', shallow, '--needles', needles, '--decisions', decisions);
  assert.equal(refused.status, 2);
  assert.match(refused.out, /shallow/);
});

test('rewrite writes back a name that is not UTF-8 and a commit with no blank line before its message byte for byte', () => {
  const root = tree({});
  git(root, 'init', '-q');
  const folder = Buffer.from([0xe9, 0x74, 0xe9]);
  const body = Buffer.from('Jane Roe\n');
  const message = 'chore: start';
  const input = Buffer.concat([
    Buffer.from('commit refs/heads/main\ncommitter Tester <tester@example.com> 1000 +0000\ndata ' + message.length + '\n' + message + '\nM 100644 inline '),
    folder, Buffer.from('/jane-roe.txt\ndata ' + body.length + '\n'), body, Buffer.from('\n'),
  ]);
  const imported = spawnSync('git', ['fast-import', '--quiet'], { cwd: root, input, env });
  assert.equal(imported.status, 0, String(imported.stderr));
  const start = git(root, 'rev-parse', 'main');
  const bare = 'tree ' + git(root, 'rev-parse', 'main^{tree}') + '\nparent ' + start + '\nauthor A <a@example.com> 2000 +0000\ncommitter A <a@example.com> 2000 +0000\n';
  const made = spawnSync('git', ['hash-object', '-w', '--literally', '-t', 'commit', '--stdin'], { cwd: root, input: bare, encoding: 'utf8', env });
  const tip = made.stdout.trim();
  git(root, 'update-ref', 'refs/heads/main', tip);
  const needles = records('n.json', [{ label: 'person.name', value: 'Jane Roe' }, { label: 'person.slug', value: 'jane-roe' }]);
  const decisions = records('d.json', [{ needle: 'person.name', replace: 'the client' }, { needle: 'person.slug', replace: 'client-a' }]);
  const run = cli('rewrite', root, '--needles', needles, '--decisions', decisions, '--json');
  assert.equal(run.status, 3, 'a path under a name that is not UTF-8 is never moved, so its needle stays open');
  const { map } = run.json();
  const names = spawnSync('git', ['ls-tree', '-r', '-z', '--name-only', map[tip]], { cwd: root, env }).stdout;
  assert.deepEqual(names, Buffer.concat([folder, Buffer.from('/jane-roe.txt\0')]), 'the folder name keeps its bytes');
  const raw = spawnSync('git', ['cat-file', 'commit', map[tip]], { cwd: root, encoding: 'utf8', env }).stdout;
  assert.ok(raw.endsWith('committer A <a@example.com> 2000 +0000\n'), 'no blank line or message is added');
});

test('rewrite refuses a path move onto a path a past tree already holds, and needs a decision file', () => {
  const root = tree({ 'jane-roe.md': 'a\n', 'client.md': 'b\n' });
  git(root, 'init', '-q');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: start');
  const needles = records('n.json', [{ label: 'person.slug', value: 'jane-roe' }]);
  const run = cli('rewrite', root, '--needles', needles, '--decisions', records('d.json', [{ needle: 'person.slug', replace: 'client' }]));
  assert.equal(run.status, 2);
  assert.match(run.out, /<person\.slug>\.md onto client\.md/);
  assert.doesNotMatch(run.out, /jane/);
  assert.equal(cli('rewrite', root, '--needles', needles).status, 2);
});

test('rewrite signs again only the rewritten commits the repository user committed, and refuses before writing when it cannot sign', () => {
  const scratch = temp('deid-sign-');
  const key = join(scratch, 'signing-key');
  spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'me', '-f', key]);
  writeFileSync(join(scratch, 'allowed'), 'me@example.com ' + readFileSync(key + '.pub', 'utf8'));
  const root = tree({ 'a.txt': 'start\n' });
  git(root, 'init', '-q');
  for (const [k, v] of [['user.email', 'me@example.com'], ['user.name', 'Me'], ['gpg.format', 'ssh'], ['user.signingkey', key], ['gpg.ssh.allowedSignersFile', join(scratch, 'allowed')]]) git(root, 'config', k, v);
  const me = { GIT_COMMITTER_NAME: 'Me', GIT_COMMITTER_EMAIL: 'me@example.com', GIT_AUTHOR_NAME: 'Me', GIT_AUTHOR_EMAIL: 'me@example.com' };
  const bob = { GIT_COMMITTER_NAME: 'Bob', GIT_COMMITTER_EMAIL: 'bob@example.com', GIT_AUTHOR_NAME: 'Bob', GIT_AUTHOR_EMAIL: 'bob@example.com' };
  git(root, 'add', '.');
  gitAs(root, me, 'commit', '-q', '-S', '-m', 'chore: start');
  const start = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(root, 'a.txt'), 'Jane Roe\n');
  gitAs(root, me, 'commit', '-q', '-S', '-am', 'feat: mine');
  const mine = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(root, 'b.txt'), 'b\n');
  git(root, 'add', '.');
  gitAs(root, bob, 'commit', '-q', '-S', '-m', 'feat: theirs');
  const theirs = git(root, 'rev-parse', 'HEAD');
  const needles = records('n.json', [{ label: 'person.name', value: 'Jane Roe' }]);
  const decisions = records('d.json', [{ needle: 'person.name', replace: 'the operator' }]);
  const run = cli('rewrite', root, '--needles', needles, '--decisions', decisions, '--json');
  assert.equal(run.status, 0, run.out);
  const { map, signing, unsigned } = run.json();
  assert.equal(signing, 'signed');
  assert.equal(unsigned, 1, 'the one signed commit someone else committed is counted as coming back unsigned');
  assert.match(cli('rewrite', root, '--needles', needles, '--decisions', decisions).out, /1 signed commit\(s\) .* come back unsigned/);
  assert.equal(map[start], start);
  assert.equal(git(root, 'log', '-1', '--format=%G?', map[mine]), 'G', 'the user committed it, so it is signed again');
  assert.equal(git(root, 'log', '-1', '--format=%G?', map[theirs]), 'N', 'Bob committed it, so no signature claims it as ours');
  assert.deepEqual(identities(root, map[theirs]), identities(root, theirs));
  git(root, 'config', '--unset', 'user.signingkey');
  const objects = git(root, 'count-objects', '-v');
  writeFileSync(join(scratch, 'd2.json'), JSON.stringify([{ needle: 'person.name', replace: 'someone' }]));
  const refused = cli('rewrite', root, '--needles', needles, '--decisions', join(scratch, 'd2.json'));
  assert.equal(refused.status, 2);
  assert.match(refused.out, /user\.signingkey/);
  assert.equal(git(root, 'count-objects', '-v'), objects, 'nothing was written');
});

test('rewrite signs again only a commit that carried a signature, so a user who never signs needs no key', () => {
  const root = tree({ 'a.txt': 'start\n' });
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'me@example.com');
  git(root, 'config', 'user.name', 'Me');
  const me = { GIT_COMMITTER_NAME: 'Me', GIT_COMMITTER_EMAIL: 'me@example.com', GIT_AUTHOR_NAME: 'Me', GIT_AUTHOR_EMAIL: 'me@example.com' };
  git(root, 'add', '.');
  gitAs(root, me, 'commit', '-q', '-m', 'chore: start');
  writeFileSync(join(root, 'a.txt'), 'Jane Roe\n');
  gitAs(root, me, 'commit', '-q', '-am', 'feat: mine');
  const mine = git(root, 'rev-parse', 'HEAD');
  const run = cli('rewrite', root, '--needles', records('n.json', [{ label: 'person.name', value: 'Jane Roe' }]), '--decisions', records('d.json', [{ needle: 'person.name', replace: 'the operator' }]), '--json');
  assert.equal(run.status, 0, run.out);
  const { map, signing, unsigned } = run.json();
  assert.deepEqual([signing, unsigned], ['not needed', 0]);
  assert.notEqual(map[mine], mine);
  assert.equal(git(root, 'log', '-1', '--format=%G?', map[mine]), 'N', 'an unsigned commit stays unsigned');
  assert.deepEqual(identities(root, map[mine]), identities(root, mine));
});

test('stale lists every ref, worktree, reflog and citation still on an old id, --write fixes the citations, and it exits 0 once nothing holds one', () => {
  const { root, at } = leaked();
  const needles = records('n.json', CLIENT);
  const decisions = records('d.json', CLIENT_DECISIONS);
  const rewritten = cli('rewrite', root, '--needles', needles, '--decisions', decisions, '--json');
  const mapFile = join(temp('deid-map-'), 'map.json');
  writeFileSync(mapFile, JSON.stringify(rewritten.json()));
  const { map } = rewritten.json();
  git(root, 'read-tree', '-m', '-u', at.merge, map[at.merge]);
  git(root, 'update-ref', 'refs/heads/main', map[at.merge], at.merge);
  const worktree = join(temp('deid-wt-'), 'wt');
  git(root, 'worktree', 'add', '-q', '--detach', worktree, at.side);
  writeFileSync(join(root, 'notes.md'), 'see ' + at.entered.slice(0, 9) + ' and\n' + at.entered + '\n');
  git(root, 'branch', 'node_modules/x', at.side);
  const run = cli('stale', root, '--needles', needles, '--map', mapFile, '--json');
  assert.equal(run.status, 3, run.out);
  const found = run.json();
  assert.deepEqual(found.refs.map((r) => r.ref).sort(), ['refs/heads/node_modules/x', 'refs/heads/side', 'refs/tags/light', 'refs/tags/v1']);
  assert.equal(found.worktrees.length, 1);
  assert.ok(found.reflogs.some((r) => r.log === 'refs/heads/main'), 'the branch reflog still names the old tip');
  assert.ok(found.reflogs.some((r) => r.log === 'refs/heads/node_modules/x'), 'a reflog under any folder name is read');
  git(root, 'branch', '-D', 'node_modules/x');
  assert.deepEqual(found.cites.map((c) => c.file + ':' + c.line + ':' + c.old.length), ['notes.md:1:9', 'notes.md:2:40']);
  assert.equal(cli('stale', root, '--needles', needles, '--map', mapFile, '--write').status, 3, 'the refs, worktree and reflogs still hold old ids');
  assert.equal(readFileSync(join(root, 'notes.md'), 'utf8'), 'see ' + map[at.entered].slice(0, 9) + ' and\n' + map[at.entered] + '\n');
  git(root, 'update-ref', 'refs/heads/side', map[at.side], at.side);
  git(root, 'update-ref', 'refs/tags/light', map[at.entered], at.entered);
  git(root, 'tag', '-f', '-a', 'v1', '-m', 'release', map[at.merge]);
  git(root, 'worktree', 'remove', '--force', worktree);
  git(root, 'reflog', 'expire', '--expire=now', '--all');
  const clean = cli('stale', root, '--needles', needles, '--map', mapFile);
  assert.equal(clean.status, 0, clean.out);
  assert.match(clean.out, /git gc/);
  assert.equal(cli('history', root, '--needles', needles, '--decisions', decisions).status, 0, 'every ref is clean once they all moved');
});

test('usage errors exit 2: no needles, an unknown needle in the decisions, a needle too short to mean one value, history outside git', () => {
  const root = tree({ 'a.txt': 'x\n' });
  const needles = records('n.json', [{ label: 'person.name', value: 'Jane Roe' }]);
  assert.equal(cli('scan', root, '--no-git').status, 2);
  assert.equal(cli('bogus', root, '--needles', needles).status, 2);
  assert.equal(cli('apply', root, '--needles', needles, '--decisions', records('d.json', [{ needle: 'nobody', replace: 'x' }]), '--no-git').status, 2);
  assert.equal(cli('scan', root, '--needles', records('s.json', [{ label: 'short', value: 'Jo' }]), '--no-git').status, 2);
  assert.equal(cli('history', root, '--needles', needles).status, 2);
});
