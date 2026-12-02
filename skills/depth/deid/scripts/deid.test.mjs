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

// Git never looks above the temp folder, so a fixture outside git stays outside git wherever the temp folder sits.
const env = { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() };

function cli(...args) {
  const run = spawnSync(process.execPath, [join(link, 'scripts', 'deid.mjs'), ...args], { encoding: 'utf8', env });
  return { status: run.status, out: run.stdout + run.stderr, json: () => JSON.parse(run.stdout) };
}

function git(cwd, ...args) {
  const run = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=.no-hooks', '-c', 'init.defaultBranch=main', '-c', 'core.editor=true', '-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', ...args], { cwd, encoding: 'utf8', env });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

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
  assert.match(text.out, /reword only the listed commits' messages.*\/re0-git.*interactive rebase/);
  assert.match(text.out, /force push/);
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

test('usage errors exit 2: no needles, an unknown needle in the decisions, a needle too short to mean one value, history outside git', () => {
  const root = tree({ 'a.txt': 'x\n' });
  const needles = records('n.json', [{ label: 'person.name', value: 'Jane Roe' }]);
  assert.equal(cli('scan', root, '--no-git').status, 2);
  assert.equal(cli('bogus', root, '--needles', needles).status, 2);
  assert.equal(cli('apply', root, '--needles', needles, '--decisions', records('d.json', [{ needle: 'nobody', replace: 'x' }]), '--no-git').status, 2);
  assert.equal(cli('scan', root, '--needles', records('s.json', [{ label: 'short', value: 'Jo' }]), '--no-git').status, 2);
  assert.equal(cli('history', root, '--needles', needles).status, 2);
});
