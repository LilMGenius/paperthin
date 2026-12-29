import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { audit, detectKind, auditHost, readHost, projectHost, fixHost, InputError } from './audit.mjs';
import * as lib from './audit.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const skillDoc = readFileSync(join(here, '..', 'SKILL.md'), 'utf8');
// The numbered Workflow steps of SKILL.md, each with its indented continuation.
const steps = skillDoc.split('## Workflow')[1].split('## Rules')[0].split(/\n(?=\d+\. )/).filter((s) => /^\d+\. /.test(s));
const cliAt = (cwd, ...args) => spawnSync(process.execPath, [join(here, 'audit.mjs'), ...args], { encoding: 'utf8', cwd });

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'audit-'));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

const ids = (side) => side.hits.map((hit) => hit.id + ':' + hit.line);

test('detects the kind from files, never from prose', () => {
  assert.equal(detectKind(repo({ 'skills/a/one/SKILL.md': 'x', 'skills/a/two/SKILL.md': 'x', 'README.md': 'a cli tool' })), 'skills');
  assert.equal(detectKind(repo({ 'package.json': JSON.stringify({ bin: { tool: 'cli.js' } }) })), 'cli');
  assert.equal(detectKind(repo({ 'package.json': JSON.stringify({ main: 'index.js' }) })), 'library');
  assert.equal(detectKind(repo({ 'package.json': '{}', 'index.html': '<html></html>' })), 'app');
});

test('a check command in an app README fails, in a skills README it is a note until --strict', () => {
  const files = { 'README.md': 'Run it.\n\nThen npm run check before committing.\n', 'AGENTS.md': '# Agents\n' };
  const app = audit(repo(files), { kind: 'app' });
  assert.deepEqual(ids(app.readme), ['R1:3', 'R8:3']);
  assert.equal(app.ok, false);
  const skills = audit(repo(files), { kind: 'skills' });
  assert.equal(skills.ok, true);
  assert.equal(skills.notes, 2);
  assert.equal(audit(repo(files), { kind: 'skills', strict: true }).ok, false);
});

test('a missing AGENTS.md is a failure, a missing README.md is only reported', () => {
  const result = audit(repo({ 'README.md': 'A tool for people.\n' }), { kind: 'library' });
  assert.equal(result.agents.missing, true);
  assert.equal(result.fails, 1);
  const noReadme = audit(repo({ 'AGENTS.md': '# Agents\n' }), { kind: 'library' });
  assert.equal(noReadme.readme.missing, true);
  assert.equal(noReadme.ok, true);
});

test('a local-only path is one the repository ignores, so a tracked dot folder is not flagged', () => {
  const root = repo({
    '.gitignore': '/.state/\n*.local*\n!.keep\n',
    'README.md': 'See .agents/contract.md for the contract.\nProgress lives in .state/run.json.\nDraft in notes.local.md.\n',
    'AGENTS.md': '# Agents\n',
  });
  const result = audit(root, { kind: 'app' });
  assert.deepEqual(result.localDirs, ['.state']);
  assert.deepEqual(ids(result.readme), ['R5:2', 'R5:3']);
  assert.deepEqual(ids(audit(root, { kind: 'app', loopDirs: ['.agents'] }).readme), ['R5:1', 'R5:2', 'R5:3']);
});

test('a fence whose first command is a check is reported once at the fence', () => {
  const root = repo({ 'README.md': 'Setup:\n\n\x60\x60\x60bash\npnpm test\nmore\n\x60\x60\x60\n', 'AGENTS.md': '# Agents\n' });
  assert.deepEqual(ids(audit(root, { kind: 'cli' }).readme), ['R9:3']);
});

test('AGENTS.md carrying an image, a badge or a pitch fails in every kind', () => {
  const root = repo({ 'README.md': 'A tool.\n', 'AGENTS.md': '![shot](docs/a.png)\n[![ci](https://img.shields.io/x)](y)\nThe best way to work.\n' });
  for (const kind of ['app', 'cli', 'library', 'skills']) assert.deepEqual(ids(audit(root, { kind }).agents), ['A1:1', 'A2:2', 'A3:3']);
});

test('an agent guide past the bytes a host loads fails at the first line cut, and past 200 lines warns', () => {
  const guide = (count, line = 'x'.repeat(199)) => Array.from({ length: count }, () => line).join('\n') + '\n';
  const check = (body, kind = 'skills') => audit(repo({ 'README.md': 'A tool.\n', 'AGENTS.md': body }), { kind });
  assert.deepEqual(ids(check(guide(163)).agents), []);
  const cut = check(guide(164));
  assert.deepEqual(ids(cut.agents), ['A5:164']);
  assert.equal(cut.ok, false);
  assert.match(cut.agents.hits[0].text, /^32800 bytes, 32 past; a host stops reading at "x+"$/);
  assert.deepEqual(ids(check(guide(164, 'x'.repeat(198)).replace(/\n/g, '\r\n')).agents), ['A5:164'], 'a CRLF guide is cut on the same line');
  assert.deepEqual(ids(check(guide(1, '가'.repeat(11000))).agents), ['A5:1'], 'the cap counts UTF-8 bytes, not characters');
  const long = check(guide(201, '- a rule'));
  assert.deepEqual(ids(long.agents), ['A6:201']);
  assert.equal(long.ok, true);
  assert.equal(audit(long.root, { kind: 'skills', strict: true }).ok, false);
});

test('manifests answer to the repository name, its own addresses, and the skill folders they ship', () => {
  const root = repo({
    'AGENTS.md': '# Agents\n',
    'package.json': JSON.stringify({ name: 'tool-checks' }),
    '.claude-plugin/plugin.json': JSON.stringify({ name: 'Tool', skills: ['./alpha', './gone'] }),
    'alpha/SKILL.md': 'x', 'alpha/agents/openai.yaml': 'default_prompt: "Use $alpha."\n',
    'beta/SKILL.md': 'x',
  });
  const named = (dir) => dir.split(/[\\/]/).at(-1);
  const result = audit(root, { kind: 'skills' });
  assert.equal(result.manifests.repository, named(root));
  assert.deepEqual(result.manifests.hits.map((h) => h.id + ' ' + h.file), [
    'M1 .claude-plugin/plugin.json', 'M3 .claude-plugin/plugin.json', 'M3 .claude-plugin/plugin.json', 'M1 package.json', 'M4 beta/agents/openai.yaml',
  ].sort((a, b) => a.split(' ')[1].localeCompare(b.split(' ')[1]) || a.localeCompare(b)));
  assert.equal(result.ok, false);
  const clean = repo({
    'AGENTS.md': '# Agents\n',
    'alpha/SKILL.md': 'x', 'alpha/agents/openai.yaml': 'default_prompt: "Use $alpha."\n',
  });
  const name = named(clean);
  writeFileSync(join(clean, 'package.json'), JSON.stringify({ name: '@owner/' + name.toUpperCase() }));
  mkdirSync(join(clean, '.claude-plugin'));
  writeFileSync(join(clean, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, skills: ['./alpha'] }));
  assert.deepEqual(audit(clean, { kind: 'skills' }).manifests.hits, []);
});

test('a declared plugin namespace leaves package and repository names checked separately', () => {
  const root = repo({
    'AGENTS.md': '# Agents\n',
    '.readme-gate.json': JSON.stringify({ pluginNamespace: 'work-kit' }),
    '.claude-plugin/plugin.json': JSON.stringify({ name: 'work-kit' }),
    '.codex-plugin/plugin.json': JSON.stringify({ name: 'workkit' }),
  });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: lib.repositoryName(root).name }));
  const findings = audit(root, { kind: 'skills' }).manifests.hits;
  assert.deepEqual(findings.map(({ id, file }) => [id, file]), [['M1', '.codex-plugin/plugin.json']]);
  writeFileSync(join(root, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'work-kit' }));
  assert.deepEqual(audit(root, { kind: 'skills' }).manifests.hits, []);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'wrong-package' }));
  assert.deepEqual(audit(root, { kind: 'skills' }).manifests.hits.map(({ id, file }) => [id, file]), [['M1', 'package.json']]);
});

test('an address naming another repository of the origin owner fails', () => {
  const root = repo({ 'AGENTS.md': '# Agents\n', 'package.json': JSON.stringify({ name: 'kit', repository: 'https://github.com/Me/old-kit', homepage: 'https://github.com/Other/x' }) });
  spawnSync('git', ['init', '-q', root]);
  spawnSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/Me/kit.git']);
  assert.deepEqual(audit(root, { kind: 'library' }).manifests.hits.map((h) => h.id + ' ' + h.text), ['M2 github.com/Me/old-kit']);
});

test('llms.txt reaches each file of the repository that exists at its absolute raw address', () => {
  const root = repo({
    'AGENTS.md': '# Agents\n', 'README.md': 'A kit.\n', 'docs/guide.md': 'Guide.\n', 'llms-full.txt': '# kit\n',
    'llms.txt': [
      '# kit', '', '> A kit.', '',
      '- [README.md](https://raw.githubusercontent.com/Me/kit/main/README.md): what it is',
      '- [guide](docs/guide.md): setup',
      '- [gone](https://raw.githubusercontent.com/Me/kit/main/docs/gone.md): removed',
      '- [page](https://github.com/Me/kit/blob/main/docs/guide.md): a page',
      '- [other](https://raw.githubusercontent.com/Other/thing/main/missing.md): another repository',
      '- [spec](https://llmstxt.org/): the format',
      '',
    ].join('\n'),
  });
  spawnSync('git', ['init', '-q', root]);
  spawnSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/Me/kit.git']);
  const result = audit(root, { kind: 'library' });
  assert.deepEqual(ids(result.llms), ['L2:6', 'L1:7', 'L2:8']);
  assert.equal(result.ok, false);
  writeFileSync(join(root, 'llms.txt'), '# kit\n\n- [README.md](https://raw.githubusercontent.com/Me/kit/main/README.md): what it is\n- [guide](https://raw.githubusercontent.com/me/KIT/main/docs/guide.md): setup\n');
  const clean = audit(root, { kind: 'library' });
  assert.deepEqual(clean.llms.hits, []);
  assert.equal(clean.ok, true);
  writeFileSync(join(root, 'llms.txt'), [
    '- [ref with a slash](https://raw.githubusercontent.com/Me/kit/release/next/docs/guide.md): setup',
    '- [titled](https://raw.githubusercontent.com/Me/kit/main/README.md "the readme"): what it is',
    '- [angled](<https://raw.githubusercontent.com/Me/kit/main/docs/gone.md>): removed',
    '- [titled and gone](https://raw.githubusercontent.com/Me/kit/main/gone.md "gone"): removed',
    '',
  ].join('\n'));
  assert.deepEqual(ids(audit(root, { kind: 'library' }).llms), ['L1:3', 'L1:4']);
});

test('a full copy beside llms.txt fails a skills repository, and any other kind is asked for one', () => {
  const base = { 'AGENTS.md': '# Agents\n', 'README.md': 'A kit.\n', 'llms.txt': '# kit\n' };
  const full = { ...base, 'llms-full.txt': '# every file\n' };
  const llms = (files, kind) => audit(repo(files), { kind }).llms.hits.map((h) => h.id + ' ' + h.file + ' ' + h.sev);
  assert.deepEqual(llms(full, 'skills'), ['L3 llms-full.txt fail']);
  assert.equal(audit(repo(full), { kind: 'skills' }).ok, false);
  assert.deepEqual(llms(base, 'skills'), [], 'a skills repository ships llms.txt alone');
  for (const kind of ['app', 'cli', 'library']) {
    assert.deepEqual(llms(full, kind), [], kind + ' ships the full copy beside llms.txt');
    assert.deepEqual(llms(base, kind), ['L4 llms.txt warn'], kind + ' without the full copy is warned that step 11 writes one');
    assert.equal(audit(repo(base), { kind }).ok, true, 'a missing full copy warns and never fails without --strict');
    assert.equal(audit(repo(base), { kind, strict: true }).ok, false);
  }
  const none = audit(repo({ 'AGENTS.md': '# Agents\n', 'README.md': 'A kit.\n' }), { kind: 'library' });
  assert.deepEqual(none.llms.hits, [], 'a repository without llms.txt is not asked for one');
});

test('a rewrite that drops a fact the old files held reports it since the given commit', () => {
  const root = repo({
    'README.md': 'A tool.\n\nRead the [guide](docs/guide.md) and https://example.com/spec.\n\n\x60\x60\x60\nnpx tool init\n\x60\x60\x60\n',
    'AGENTS.md': '# Agents\n\nRun \x60npm run check\x60.\n',
    'docs/guide.md': 'Guide.\n',
  });
  const git = (...args) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  assert.equal(git('commit', '-qm', 'old').status, 0);
  writeFileSync(join(root, 'README.md'), 'A tool.\n\n\x60\x60\x60\nnpx tool init\n\x60\x60\x60\n');
  writeFileSync(join(root, 'AGENTS.md'), '# Agents\n\nRun \x60npm run check\x60. The [guide](docs/guide.md) explains setup.\n');
  const dropped = audit(root, { kind: 'library', since: 'HEAD' });
  assert.deepEqual(dropped.dropped.hits.map((h) => h.id + ' ' + h.file + ':' + h.line + ' ' + h.text), ['D1 README.md:3 https://example.com/spec']);
  assert.equal(dropped.ok, true, 'a dropped fact is a lead to place, never a failure by itself');
  assert.equal(audit(root, { kind: 'library', since: 'HEAD', strict: true }).ok, false);
  writeFileSync(join(root, 'docs/guide.md'), 'Guide. The spec is https://example.com/spec.\n');
  assert.deepEqual(audit(root, { kind: 'library', since: 'HEAD' }).dropped.hits, [], 'a fact moved into a linked doc is kept');
  assert.throws(() => audit(root, { kind: 'library', since: 'no-such-ref' }), InputError);
  writeFileSync(join(root, 'CLAUDE.md'), 'Run \x60node scripts/gate.mjs\x60.\n');
  git('add', '-A');
  assert.equal(git('commit', '-qm', 'guide').status, 0);
  writeFileSync(join(root, 'CLAUDE.md'), 'Run the gate.\n');
  assert.deepEqual(audit(root, { kind: 'library', since: 'HEAD' }).dropped.hits.map((h) => h.file + ' ' + h.text), ['CLAUDE.md node scripts/gate.mjs'], 'a guide kept only as CLAUDE.md is checked too');
});

test('a prose rule a redraft dropped is a lead since the given commit, a reworded or moved one is not', () => {
  const rule = 'Move a guide too large for its host by whole sections into the file that owns them, never by compressing its wording.';
  const root = repo({ 'README.md': 'A tool.\n', 'AGENTS.md': '# Agents\n\nRun the checks before each commit.\n\n' + rule + '\n', 'docs/size.md': '# Size\n' });
  const git = (...args) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  assert.equal(git('commit', '-qm', 'old').status, 0);
  const hits = () => audit(root, { kind: 'library', since: 'HEAD' }).dropped.hits.map((h) => h.id + ' ' + h.file + ':' + h.line);
  writeFileSync(join(root, 'AGENTS.md'), '# Agents\n\nRun the checks before each commit.\n');
  assert.deepEqual(hits(), ['D2 AGENTS.md:5'], 'a sentence no current guide holds is a lead, though it carries no link or code');
  assert.equal(audit(root, { kind: 'library', since: 'HEAD' }).ok, true, 'a dropped sentence is a lead to place, never a failure by itself');
  writeFileSync(join(root, 'AGENTS.md'), '# Agents\n\nRun the checks before each commit. A guide that grows too large for its host moves whole sections into the files that own them instead of compressing.\n');
  assert.deepEqual(hits(), [], 'a reworded sentence keeping its words is kept');
  writeFileSync(join(root, 'AGENTS.md'), '# Agents\n\nRun the checks before each commit. See [size](docs/size.md).\n');
  writeFileSync(join(root, 'docs/size.md'), '# Size\n\n' + rule + '\n');
  assert.deepEqual(hits(), [], 'a sentence moved into a linked doc is kept');
});

test('a fact dropped from the guide a link-file AGENTS.md names is reported since the given commit', () => {
  const root = repo({ 'README.md': 'A tool.\n', 'AGENTS.md': 'docs/GUIDE.md', 'docs/GUIDE.md': '# Guide\n\nRun \x60npm run gate-xyz\x60 before a commit.\n' });
  const git = (...args) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  assert.equal(git('commit', '-qm', 'old').status, 0);
  writeFileSync(join(root, 'docs/GUIDE.md'), '# Guide\n\nRun the gate before a commit.\n');
  const hits = (since) => audit(root, { kind: 'library', since }).dropped.hits.map((h) => h.file + ' ' + h.text);
  assert.deepEqual(hits('HEAD'), ['docs/GUIDE.md npm run gate-xyz']);
  // The link moves to a new guide: the old guide is read from the old commit, the new one from the working tree.
  writeFileSync(join(root, 'AGENTS.md'), 'docs/AGENTS-GUIDE.md');
  writeFileSync(join(root, 'docs/AGENTS-GUIDE.md'), '# Guide\n\nRun \x60npm run gate-xyz\x60 first.\n');
  assert.deepEqual(hits('HEAD'), [], 'a fact the new guide holds is kept');
  writeFileSync(join(root, 'docs/AGENTS-GUIDE.md'), '# Guide\n');
  assert.deepEqual(hits('HEAD'), ['docs/GUIDE.md npm run gate-xyz']);
});

test('a heading the guide moved out is a lead wherever another file still names it, until that name reaches its new home', () => {
  const root = repo({
    'README.md': 'A kit.\n',
    'AGENTS.md': '# Kit\n\n## Deploying\n\nWalk the checklist.\n\n## Commit form\n\nOne idea per commit.\n',
    'CONTRIBUTING.md': 'Walk the [deploying checklist](./AGENTS.md#deploying) before a pull request.\n',
    'skills/rel/SKILL.md': '# rel\n\nThe procedure is the release sections of its root `AGENTS.md` (Deploying, in kit).\n',
    'scripts/gate.cjs': '// AGENTS.md\'s Commit form section owns the rules.\n',
    'docs/speed.md': 'Deploying is fast here.\n',
  });
  const git = (...args) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  assert.equal(git('commit', '-qm', 'old').status, 0);
  const names = () => audit(root, { kind: 'library', since: 'HEAD' }).dropped.hits.filter((h) => h.id === 'D3').map((h) => h.file + ':' + h.line);
  writeFileSync(join(root, 'AGENTS.md'), '# Kit\n\nBefore a commit walk the [deploying checklist](./.agents/deploying.md).\n\n## Commit form\n\nOne idea per commit.\n');
  mkdirSync(join(root, '.agents'));
  writeFileSync(join(root, '.agents/deploying.md'), '# Deploying\n\nWalk the checklist.\n');
  assert.deepEqual(names(), ['CONTRIBUTING.md:1', 'skills/rel/SKILL.md:3'], 'a file naming the moved heading by its anchor or beside the guide\'s name is a lead; the kept heading and a bare word are not');
  assert.ok(audit(root, { kind: 'library', since: 'HEAD' }).dropped.hits.every((h) => h.sev === 'note' && !h.failing), 'a name lead is a note to clear, never a failure by itself');
  writeFileSync(join(root, 'CONTRIBUTING.md'), 'Walk the [deploying checklist](./.agents/deploying.md) before a pull request.\n');
  writeFileSync(join(root, 'skills/rel/SKILL.md'), '# rel\n\nThe procedure is the release sections of its root `AGENTS.md` (Deploying, in kit, kept in the `.agents/deploying.md` it links).\n');
  assert.deepEqual(names(), [], 'a name that reaches the section\'s new home is repointed');
  writeFileSync(join(root, 'AGENTS.md'), '# Kit\n\n## Prose\n\nWalk the checklist.\n\n## Commit form\n\nOne idea per commit.\n');
  rmSync(join(root, '.agents'), { recursive: true });
  assert.deepEqual(names(), ['skills/rel/SKILL.md:3'], 'a renamed heading leaves the old name reaching nothing');
});

test('a Hangul heading title is named only as a whole word, never inside a longer Hangul word', () => {
  const root = repo({
    'README.md': '# 키트\n\n## 스킬\n\n목록.\n\n## 쓰는 법\n\n설치.\n\n## Usage\n\nRun it.\n',
    'docs/a.md': 'README.md를 보면 스킬북과 쓰는 법을 함께 본다.\n',
    'docs/b.md': '[스킬 목록](../README.md#스킬)\n',
    'docs/c.md': 'README.md의 "스킬" 절을 본다.\n',
    'docs/d.md': 'README.md의 Usage를 본다.\n',
  });
  const git = (...args) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  assert.equal(git('commit', '-qm', 'old').status, 0);
  writeFileSync(join(root, 'README.md'), '# 키트\n\n## Skills\n\n목록.\n\n## How to use\n\n설치.\n');
  const names = audit(root, { kind: 'library', since: 'HEAD' }).dropped.hits.filter((h) => h.id === 'D3').map((h) => h.file + ':' + h.line);
  assert.deepEqual(names, ['docs/b.md:1', 'docs/c.md:1', 'docs/d.md:1'], 'the common words 스킬 and 쓰는 법 inside longer Korean words name no heading; an anchor, a quoted title and a Latin title before a particle do');
});

test('an import line and a link outside the repository are named for what they are and fail as no guide', () => {
  const guide = '# Guide\n![shot](a.png)\n';
  const imported = audit(repo({ 'README.md': 'A tool.\n', 'AGENTS.md': '@CLAUDE.md\n', 'CLAUDE.md': guide }), { kind: 'library' });
  assert.equal(imported.agentsMissing, true, 'a host that reads AGENTS.md as written gets one line and no guide');
  assert.equal(imported.agents.file, 'CLAUDE.md', 'the imported guide is still audited');
  assert.deepEqual(ids(imported.agents), ['A1:2']);
  assert.match(lib.format(imported), /^AGENTS\.md: an import line @CLAUDE\.md, which a host reading AGENTS\.md as written takes as its whole guide$/m);
  assert.doesNotMatch(lib.format(imported), /a link to @CLAUDE\.md/);
  const parent = mkdtempSync(join(tmpdir(), 'audit-outside-'));
  writeFileSync(join(parent, 'outside.md'), guide);
  const inner = join(parent, 'repo');
  mkdirSync(inner);
  writeFileSync(join(inner, 'AGENTS.md'), '../outside.md');
  const outside = audit(inner, { kind: 'library' });
  assert.equal(outside.agentsMissing, true);
  assert.deepEqual(outside.agents.hits, [], 'a file outside the repository is never read');
  assert.match(lib.format(outside), /^AGENTS\.md: a link to \.\.\/outside\.md, outside the repository, so a clone has no guide$/m);
  assert.doesNotMatch(lib.format(outside), /^\.\.\/outside\.md: missing/m, 'a path outside the repository is not reported as one of its files');
  writeFileSync(join(inner, 'AGENTS.md'), '/etc/guide.md');
  assert.match(lib.format(audit(inner, { kind: 'library' })), /^AGENTS\.md: a link to \/etc\/guide\.md, outside the repository/m, 'an absolute path is outside too');
});

test('the CLI runs through a linked skill folder and keeps its exit codes', () => {
  const linkRoot = mkdtempSync(join(tmpdir(), 'audit-link-'));
  const link = join(linkRoot, 'scripts');
  symlinkSync(here, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const red = repo({ 'README.md': 'Run npm test first.\n', 'AGENTS.md': '# Agents\n' });
    const cli = (...args) => spawnSync(process.execPath, [join(link, 'audit.mjs'), ...args], { encoding: 'utf8' });
    const fail = cli(red, '--kind', 'app');
    assert.equal(fail.status, 1);
    assert.match(fail.stdout, /AUDIENCE RED 1/);
    const json = cli(red, '--kind', 'skills', '--json');
    assert.equal(json.status, 0);
    assert.equal(JSON.parse(json.stdout).notes, 1);
    assert.equal(cli(red, '--kind', 'web').status, 2);
    assert.equal(cli(join(red, 'absent')).status, 2);
    assert.equal(cli(red, '--since', 'HEAD').status, 2, 'a commit the repository does not have is a broken run');
    assert.match(cli('--rules').stdout, /^R1 /m);
    assert.match(cli('--rules').stdout, /^L3  llms-full\.txt app=off cli=off library=off skills=fail /m);
    assert.match(cli('--rules').stdout, /^L4  llms\.txt  app=warn cli=warn library=warn skills=off /m);
  } finally {
    rmSync(linkRoot, { recursive: true, force: true });
  }
});

const fixture = (name) => readFileSync(join(here, 'fixtures', `samplekit-${name}.txt`), 'utf8');

test('existing README grouping and status columns surface before the redesign and disappear afterward', () => {
  const findings = (name) => audit(repo({ 'README.md': fixture(name), 'AGENTS.md': '# Agents\n' }), { kind: 'app' }).readme.hits.map((hit) => hit.id);
  assert.ok(findings('before').includes('R10'));
  assert.ok(findings('before').includes('R11'));
  assert.ok(!findings('after').includes('R10'));
  assert.ok(!findings('after').includes('R11'));
});

test('a skills README that never names a shipped skill fails once per skill it leaves out', () => {
  const skills = Object.fromEntries(['doc-convert', 'doc-diff', 'doc-batch', 'doc-watch'].flatMap((name) => [
    ['skills/' + name + '/SKILL.md', 'x'], ['skills/' + name + '/agents/openai.yaml', 'default_prompt: "Use $' + name + '."\n'],
  ]));
  const missed = (name, kind = 'skills') => audit(repo({ ...skills, 'README.md': fixture(name), 'AGENTS.md': '# Agents\n' }), { kind }).readme.hits.filter((hit) => hit.id === 'R13');
  const before = missed('before');
  assert.deepEqual(before.map((hit) => hit.sev + ' ' + hit.text), ['fail skills/doc-watch'], 'usage cut to a sample leaves a shipped skill unnamed');
  assert.deepEqual(missed('after'), [], 'every shipped skill has its line');
  assert.deepEqual(missed('before', 'app'), [], 'only a skills repository is held to its skill folders');
  assert.match(cliAt(tmpdir(), '--rules').stdout, /^R13 +README\.md +app=off cli=off library=off skills=fail /m);
});

test('a skills README that lists more skills under one heading than a reader scans warns at that heading', () => {
  const names = Array.from({ length: 14 }, (_, i) => 'tool-' + String.fromCharCode(97 + i));
  const skills = Object.fromEntries(names.map((name) => ['skills/' + name + '/SKILL.md', 'x']));
  const row = (name) => '| [' + name + '](skills/' + name + '/SKILL.md) | does one job |';
  const flat = ['# Kit', '', '## Skills', '', '| Skill | What it does |', '| --- | --- |', ...names.map(row), ''].join('\n');
  const split = ['# Kit', '', '## Skills', '', '### Writing', '', '| Skill | What it does |', '| --- | --- |', ...names.slice(0, 7).map(row), '',
    '### Code', '', '| Skill | What it does |', '| --- | --- |', ...names.slice(7).map(row), ''].join('\n');
  const crowded = (readme, kind = 'skills') => audit(repo({ ...skills, 'README.md': readme, 'AGENTS.md': '# Agents\n' }), { kind }).readme.hits.filter((hit) => hit.id === 'R14');
  assert.deepEqual(crowded(flat).map((hit) => hit.sev + ' ' + hit.line), ['warn 3'], 'fourteen skills under one heading');
  assert.deepEqual(crowded(split), [], 'the same skills split by domain');
  assert.deepEqual(crowded(flat, 'cli'), [], 'only skill folders are counted, so other kinds are not checked');
  assert.match(cliAt(tmpdir(), '--rules').stdout, /^R14 +README\.md +app=off cli=off library=off skills=warn /m);
});

test('a measured comparison the repository records and README never carries is a note in every kind', () => {
  const reference = 'The reader is ours: it built the tree in 149 ms, about 200 times faster than the outside tool, which took 30 s.\n';
  const files = { 'skills/reader/SKILL.md': 'x', 'skills/reader/references/why.md': reference, 'AGENTS.md': '# Agents\n' };
  const buried = (readme, kind = 'skills') => audit(repo({ ...files, 'README.md': readme }), { kind }).readme.hits.filter((hit) => hit.id === 'R15');
  const hits = buried('# Kit\n\nReads sessions.\n');
  assert.deepEqual(hits.map((hit) => hit.sev + ' ' + hit.text.split(':')[0]), ['note skills/reader/references/why.md']);
  assert.deepEqual(buried('# Kit\n\nReads sessions.\n', 'app').map((hit) => hit.sev), ['note']);
  assert.deepEqual(buried('# Kit\n\n| Request | Outside tool | Kit |\n| --- | --- | --- |\n| Build the tree | 30 s | 149 ms |\n'), [], 'README carries the figure');
  assert.match(cliAt(tmpdir(), '--rules').stdout, /^R15 +README\.md +app=note cli=note library=note skills=note /m);
});

// A handbook whose documents sit at the root and in three folders, each linked from the notes of three other folders.
const OWNED = ['glossary.md', 'product/catalog.md', 'product/pricing.md', 'product/roadmap.md', 'product/targets.md', 'people/hiring.md', 'people/partners.md',
  'people/roles.md', 'data/forks.md', 'data/gaps.json', 'data/plan.yaml', 'data/prices.csv', 'data/sources.json'];
const linkTo = (up) => (path) => '[' + path + '](' + up + path + ')';
function handbook(readme, owned = OWNED, extra = {}) {
  const notes = 'It rests on ' + owned.map(linkTo('../../')).join(', ') + '.\n';
  return repo({ ...Object.fromEntries(owned.map((path) => [path, 'x\n'])), ...Object.fromEntries(['design', 'sales', 'support'].map((team) => ['notes/' + team + '/week.md', notes])),
    'README.md': readme, 'AGENTS.md': '# Agents\n', ...extra });
}
const indexRows = (paths) => ['| Looking for | Document |', '| --- | --- |', ...paths.map((path) => '| What ' + path + ' owns | ' + linkTo('./')(path) + ' |'), ''];
const unindexed = (root, kind = 'library') => audit(root, { kind }).readme.hits.filter((hit) => hit.id === 'R18');

test('documents that many folders rest on, spread over the repository, fail a README with no section that lists them', () => {
  const bare = handbook('# Handbook\n\nHow the team works.\n');
  for (const kind of ['app', 'cli', 'library', 'skills']) assert.deepEqual(unindexed(bare, kind).map((hit) => hit.sev + ' ' + hit.line), ['fail 1'], kind);
  assert.match(unindexed(bare)[0].text, /^no section lists any of the 13, which lie in 4 top-level folders counting the root; .*glossary\.md/);
  assert.equal(cliAt(tmpdir(), bare, '--kind', 'library').status, 1);
  assert.match(cliAt(tmpdir(), '--rules').stdout, /^R18 +README\.md +app=fail cli=fail library=fail skills=fail /m);

  const prose = '# Handbook\n\n## About\n\nThe team keeps ' + OWNED.map(linkTo('./')).join(', ') + '.\n';
  assert.equal(unindexed(handbook(prose)).length, 1, 'a link inside a paragraph is not found by scanning');
  const strewn = ['# Handbook', '', '## Product', '', ...indexRows(OWNED.slice(0, 5)), '## People', '', ...indexRows(OWNED.slice(5, 8)), '## Data', '', ...indexRows(OWNED.slice(8))].join('\n');
  const partial = unindexed(handbook(strewn));
  assert.deepEqual(partial.map((hit) => hit.line), [3], 'three sections each holding a part are no index, and the fullest one is named');
  assert.match(partial[0].text, /^"Product" lists 5 of the 13,/);
});

test('one README section that lists the documents clears the finding, in a table, a list, under subheadings, by reference links or by full address', () => {
  const table = handbook(['# Handbook', '', 'How the team works.', '', '## Index', '', ...indexRows(OWNED)].join('\n'));
  assert.deepEqual(unindexed(table), []);
  assert.equal(cliAt(tmpdir(), table, '--kind', 'library').status, 0);
  assert.deepEqual(unindexed(handbook('# Handbook\n\n## Index\n\n' + OWNED.map((path) => '- ' + linkTo('./')(path) + ': what it owns').join('\n') + '\n')), []);
  const references = '# Handbook\n\n## Index\n\n' + OWNED.map((path, i) => '- [' + path + ']' + (i % 2 ? '[doc ' + i + ']' : '')).join('\n') + '\n\n' + OWNED.map((path, i) => '[' + (i % 2 ? 'Doc ' + i : path) + ']: ./' + path).join('\n') + '\n';
  assert.deepEqual(unindexed(handbook(references)), []);
  assert.deepEqual(unindexed(handbook(['# Handbook', '', '## Index', '', '### Work', '', ...indexRows(OWNED.slice(0, 7)), '### Records', '', ...indexRows(OWNED.slice(7)), '## License', '', 'MIT', ''].join('\n'))), []);
  const hosted = handbook(['# Handbook', '', '## Index', '', ...indexRows(OWNED).map((row) => row.replace('](./', '](https://github.com/acme/handbook/blob/main/'))].join('\n'));
  for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/acme/handbook.git']]) spawnSync('git', ['-C', hosted, ...args]);
  assert.deepEqual(unindexed(hosted), []);
});

test('an index that stands ahead of a section a new reader needs first fails, and one with only closing sections behind it passes', () => {
  const page = (...sections) => ['# Handbook', '', 'How the team works.', '', ...sections.flatMap((name) => ['## ' + name, '', ...(name === 'Index' ? indexRows(OWNED) : ['Text.', ''])])].join('\n');
  const early = (readme) => audit(handbook(readme), { kind: 'library' }).readme.hits.filter((hit) => hit.id === 'R19');
  const first = early(page('Index', 'Where we are going', 'How to use it', 'License'));
  assert.deepEqual(first.map((hit) => hit.sev + ' ' + hit.line), ['fail 5']);
  assert.match(first[0].text, /^"Index" stands ahead of "Where we are going", "How to use it"$/);
  assert.deepEqual(early(page('Where we are going', 'How to use it', 'Index', 'Status', 'Contributing', 'License')), []);
  assert.deepEqual(early(page('Where we are going', 'How to use it', 'Index')), []);
});

test('a repository whose documents a reader finds from its folders is asked for no index', () => {
  const bare = '# Kit\n\nDoes one job.\n';
  assert.deepEqual(unindexed(repo({ 'README.md': bare, 'AGENTS.md': '# Agents\n', 'package.json': '{"main":"index.js"}', 'docs/api.md': 'See [the guide](./guide.md).\n', 'docs/guide.md': 'x\n' })), [], 'a small library');
  const inDocs = ['changes.md', ...OWNED.slice(1).map((path) => 'docs/' + path)];
  assert.deepEqual(unindexed(handbook(bare, inDocs)), [], 'documents at the root and under docs/ alone');
  assert.deepEqual(unindexed(handbook(bare, OWNED.slice(0, 12))), [], 'a dozen documents');
  const kept = ['records/2031-04-02.md', 'records/plan-20310402.md', 'product/README.md', 'people/AGENTS.md', 'data/SKILL.md', 'data/CONTRIBUTING.md', 'data/notes.local.md', 'fixtures/page.md', '.state/run.md'];
  assert.deepEqual(unindexed(handbook(bare, [...OWNED.slice(0, 12), ...kept])), [], 'dated records, folder guides, community files, scratch and fixtures are no owner documents');
  const twoTeams = handbook(bare, OWNED, { 'notes/support/week.md': 'x\n' });
  assert.deepEqual(unindexed(twoTeams), [], 'documents only two other folders link');
});

test('a README in two languages fails each sentence or cell in the other language and each sentence that switches, in every kind', () => {
  const files = { 'README.md': fixture('ko-mixed'), 'AGENTS.md': '# Agents\n' };
  const mixed = (kind) => audit(repo(files), { kind }).readme.hits.filter((hit) => hit.id === 'R16' || hit.id === 'R17');
  for (const kind of ['app', 'cli', 'library', 'skills']) {
    const hits = mixed(kind);
    assert.deepEqual(hits.map((hit) => hit.id + ':' + hit.line), ['R17:15', 'R16:20', 'R17:21', 'R17:26', 'R16:28'], kind + ': a heading and sentences with English words, an English cell and an English status line');
    assert.ok(hits.every((hit) => hit.sev === 'fail'), kind);
    assert.equal(audit(repo(files), { kind }).ok, false, kind);
  }
  assert.match(mixed('skills')[3].text, /^text, spreadsheet, slides \(Latin\) in: /, 'the words of the second language are named');
  assert.match(cliAt(tmpdir(), '--rules').stdout, /^R16 +README\.md +app=fail cli=fail library=fail skills=fail /m);
  assert.match(cliAt(tmpdir(), '--rules').stdout, /^R17 +README\.md +app=fail cli=fail library=fail skills=fail /m);
});

test('a README in one language passes with its names, code, links, quoted words, labels and language switcher', () => {
  const switched = (readme) => audit(repo({ 'README.md': readme, 'AGENTS.md': '# Agents\n' }), { kind: 'skills' }).readme.hits.filter((hit) => hit.id === 'R16' || hit.id === 'R17').map((hit) => hit.id + ':' + hit.line);
  assert.deepEqual(switched(fixture('ko')), [], 'a Korean README naming Claude Code, quoting "converted" and showing the English Enable auto-update label');
  assert.deepEqual(switched(fixture('after')), [], 'an English README');
  const english = (name) => '# Kit\n\n<sub>Read in: English · [한국어](./assets/i18n/README.ko.md) · [日本語](./assets/i18n/README.ja.md)</sub>\n\nKit answers a request such as ' + name + ' in the words its reader uses.\n';
  assert.deepEqual(switched(english('"외래어 강제 번역"')), [], 'an English README quoting a Korean name');
  assert.deepEqual(switched(english('외래어 강제 번역')), ['R17:5'], 'the same name unquoted switches language');
});

test('each translation is read alone in its own language, and the root README is never measured against one', () => {
  const root = repo({ 'README.md': fixture('after'), 'assets/i18n/README.ko.md': fixture('ko'), 'AGENTS.md': '# Agents\n' });
  assert.deepEqual(audit(root, { kind: 'skills' }).readme.hits.filter((hit) => hit.id === 'R16' || hit.id === 'R17'), []);
  for (const [name, language] of [['after', 'Latin'], ['ko', 'Hangul'], ['ko-mixed', 'Hangul']]) assert.equal(lib.mixedLanguage(fixture(name)).language, language, name);
  assert.deepEqual(lib.mixedLanguage(fixture('ko')).hits, [], 'the translation alone is one language');
});

test('a Proof picture, the run doc it links and the repeat line that doc holds pass R6 and R2 in every kind', () => {
  const readme = [
    '# Level kit', '', '### Levels you can play the moment they are made', '',
    'Level kit writes a playable level from one sentence.', '',
    '![A level made from one sentence](captures/level.png)', '',
    'The ask, the level and its time and cost are in [the run](evidence/run-1/README.md).', '',
    '## Install', '', '\x60\x60\x60sh', 'npx level-kit', '\x60\x60\x60', '',
    '## Difference', '',
    'Repeat both runs with \x60node bench/scripts/compare.mjs\x60.', '',
  ].join('\n');
  const files = { 'README.md': readme, 'AGENTS.md': '# Agents\n', 'captures/level.png': 'png', 'evidence/run-1/README.md': '# Run 1\n\nRepeat: \x60node bench/scripts/compare.mjs\x60\n' };
  for (const kind of ['app', 'cli', 'skills']) assert.deepEqual(ids(audit(repo(files), { kind }).readme), [], kind);
  // A path named rather than embedded or linked, a link to a transcript, and a script no linked doc holds still fail an app.
  const residue = readme + 'Logs: evidence/run-1/session.jsonl and [the transcript](evidence/run-1/session.jsonl).\nThen \x60node scripts/gate.mjs\x60.\n';
  assert.deepEqual(ids(audit(repo({ ...files, 'README.md': residue }), { kind: 'app' }).readme), ['R6:20', 'R2:21']);
  assert.deepEqual(ids(audit(repo({ ...files, 'README.md': '[![poster](captures/poster.gif)](captures/theme.mp4)\n' }), { kind: 'app' }).readme), [], 'a poster linked to its kept original is shown, not named');
  assert.deepEqual(ids(audit(repo({ ...files, 'evidence/run-1/README.md': '# Run 1\n' }), { kind: 'app' }).readme), ['R2:19'], 'a repeat line no linked doc holds is still a script invoked by path');
});

test('Proof, Usage and the capture step share one trigger, output a reader sees or hears', () => {
  const parts = skillDoc.split('## Workflow')[1].split('## Rules')[0];
  for (const lead of ['**Proof.**', '**Usage.**']) assert.match(parts.split(lead)[1].split('\n')[0], /sees or hears/, lead);
  assert.match(steps[6].split('\n')[0], /sees or hears/, 'step 7 lead');
  assert.doesNotMatch(parts, /a reader can see|its user looks at/);
  assert.match(skillDoc.split('## Verification')[1], /hears/, 'Verification checks a heard output too');
});

test('step 6 keeps README, the manifest descriptions and the About in one language, and Verification holds README to it', () => {
  const lead = steps[5].split('\n')[0];
  for (const words of [/in that one language/, /never switching language within a sentence/, /the browser's translation/, /the manifests' descriptions and the hosted About/]) assert.match(lead, words);
  assert.match(skillDoc.split('## Verification')[1], /wholly in the one language its reader reads/);
});

test('the worked example shows a Difference from a committed run it links, with where the alternative wins', () => {
  const after = fixture('after');
  const difference = after.split(/^## Difference$/m)[1]?.split(/^## /m)[0] ?? '';
  assert.match(difference, /\]\(\.\/bench\/[^)]+\.md\)/, 'the run doc is linked');
  assert.match(difference, /Not measured:/);
  assert.ok(after.indexOf('## Install') < after.indexOf('## Difference'), 'Install stays the first section');
  assert.deepEqual(audit(repo({ 'README.md': after, 'AGENTS.md': '# Agents\n', 'bench/convert-20/README.md': '# Run\n' }), { kind: 'skills' }).readme.hits, []);
});


const png = (w, h, size = 24) => { const b = Buffer.alloc(size); Buffer.from('89504e470d0a1a0a', 'hex').copy(b); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const jpeg = (w, h) => Buffer.from([0xff,0xd8,0xff,0xc0,0,11,8,h>>8,h&255,w>>8,w&255,1,1,0x11,0,0xff,0xd9]);
const gif = (w, h) => { const b = Buffer.alloc(10); b.write('GIF89a'); b.writeUInt16LE(w,6); b.writeUInt16LE(h,8); return b; };
const goodHost = () => ({ description: 'A useful tool.', readme: 'A useful tool.\n', topics: ['tool'], homepage: 'https://example.com', customPreview: true, previewUrl: 'https://example.com/image', image: png(1280,640), community: Object.fromEntries(['readme','code_of_conduct','contributing','license','security','issue_template','pull_request_template'].map(k => [k, true])) });
test('host findings identify each planted violation', () => {
  assert.deepEqual(auditHost(goodHost()).findings, []);
  const changes = { H1: s => s.description = 'Different.', H2: s => s.topics = ['Bad Topic'], H3: s => s.topics = Array(21).fill('ok'), H4: s => s.homepage = '', H6: s => s.community.security = null, H7: s => s.readme = 'A useful tool.\n' + 'x'.repeat(500*1024), H8: s => s.image = png(639,320) };
  for (const [id, change] of Object.entries(changes)) { const s = goodHost(); change(s); assert.ok(auditHost(s).findings.some(f => f.id === id), id); }
});
test('an empty description or no topics on a repository with a README fails the host audit without strict', () => {
  for (const description of ['', null, '  ']) {
    const s = goodHost(); s.description = description;
    const result = auditHost(s);
    assert.ok(result.findings.some(f => f.id === 'H9' && f.sev === 'fail'), JSON.stringify(description));
    assert.ok(!result.findings.some(f => f.id === 'H1'), 'an absent description is a failure, not a comparison');
    assert.equal(result.ok, false);
  }
  const s = goodHost(); s.topics = [];
  assert.ok(auditHost(s).findings.some(f => f.id === 'H10' && f.sev === 'fail'));
  assert.equal(auditHost(s).ok, false);
  const review = goodHost(); review.description = 'Different.';
  assert.equal(auditHost(review).ok, true, 'a description that disagrees is a review finding, red only under strict');
  assert.equal(auditHost(review, { strict: true }).ok, false);
});
test('the hosted surface is the projection of the manifests: description, topics and homepage', () => {
  const manifests = { 'package.json': { description: 'A useful tool.', keywords: ['Agent Skills', 'codex', 'tool'], homepage: 'https://example.com' }, '.claude-plugin/plugin.json': { description: 'A useful tool.', keywords: ['codex', 'agent-skills', 'tool'] } };
  const s = goodHost(); s.manifests = manifests; s.kind = 'skills'; s.topics = ['agent-skills', 'codex', 'tool'];
  assert.deepEqual(projectHost(manifests, 'skills'), { description: 'A useful tool.', topics: ['agent-skills', 'codex', 'tool'], homepage: 'https://example.com' });
  assert.deepEqual(auditHost(s).findings, []);
  const missing = goodHost(); missing.manifests = manifests; missing.kind = 'skills'; missing.topics = ['codex'];
  const r1 = auditHost(missing);
  assert.ok(r1.findings.some(f => f.id === 'H12' && f.sev === 'fail' && /agent-skills/.test(f.text) && /tool/.test(f.text)), 'missing topics fail');
  assert.equal(r1.ok, false);
  const extra = goodHost(); extra.manifests = manifests; extra.kind = 'skills'; extra.topics = ['agent-skills', 'codex', 'tool', 'stray'];
  assert.ok(auditHost(extra).findings.some(f => f.id === 'H12' && /stray/.test(f.text)), 'an extra topic fails');
  const desc = goodHost(); desc.manifests = manifests; desc.kind = 'skills'; desc.topics = ['agent-skills', 'codex', 'tool']; desc.description = 'Something else.';
  assert.ok(auditHost(desc).findings.some(f => f.id === 'H11' && f.sev === 'fail'), 'a description off the manifest fails');
  const home = goodHost(); home.manifests = manifests; home.kind = 'skills'; home.topics = ['agent-skills', 'codex', 'tool']; home.homepage = 'https://other.example';
  assert.ok(auditHost(home).findings.some(f => f.id === 'H13' && f.sev === 'fail'), 'a homepage off the manifest fails');
});
test('--fix leaves the topics alone when the manifests carry no keywords', () => {
  const calls = [];
  const run = (cmd, args) => { calls.push(args); return { status: 0, stdout: '' }; };
  const s = goodHost(); s.kind = 'skills'; s.topics = ['game', 'threejs'];
  s.manifests = { 'package.json': { description: 'A new description.' } };
  fixHost('owner/repo', s, run);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].includes('--remove-topic'), 'a hand-set topic must survive a manifest with no keywords: ' + calls[0].join(' '));
  assert.ok(calls[0].includes('--description'));
});

test('--fix writes nothing while the manifests disagree', () => {
  const calls = [];
  const run = (cmd, args) => { calls.push(args); return { status: 0, stdout: '' }; };
  const s = goodHost(); s.kind = 'library'; s.description = 'Old.';
  s.manifests = { 'package.json': { description: 'A useful tool.', keywords: ['tool'] }, '.claude-plugin/plugin.json': { description: 'Another tool.' } };
  assert.deepEqual(fixHost('owner/repo', s, run), []);
  assert.equal(calls.length, 0, 'the source must agree with itself before it is projected');
});

test('manifests that disagree fail before anything is projected', () => {
  const s = goodHost(); s.kind = 'library';
  s.manifests = { 'package.json': { description: 'A useful tool.', keywords: ['tool', 'codex'] }, '.codex-plugin/plugin.json': { description: 'A different tool.', keywords: ['tool'] } };
  const r = auditHost(s);
  assert.ok(r.findings.some(f => f.id === 'H14' && /description/.test(f.text)), 'descriptions disagree');
  assert.ok(r.findings.some(f => f.id === 'H15' && /codex/.test(f.text)), 'a keyword one manifest lacks');
  assert.equal(r.ok, false);
  const ok = goodHost(); ok.kind = 'library';
  ok.manifests = { 'package.json': { description: 'A useful tool.', longDescription: 'A longer paragraph.', keywords: ['tool'] }, '.claude-plugin/plugin.json': { description: 'A longer paragraph.', keywords: ['tool'] } };
  ok.topics = ['tool'];
  assert.ok(!auditHost(ok).findings.some(f => f.id === 'H14'), 'a manifest carrying the long description is a copy, not a disagreement');
});
test('a manifest that takes keywords and carries none fails beside one that carries some', () => {
  const s = goodHost(); s.kind = 'skills'; s.topics = ['agent-skills', 'docs'];
  s.manifests = { 'package.json': { description: 'A useful tool.', keywords: ['docs'] }, '.claude-plugin/plugin.json': { description: 'A useful tool.' } };
  const r = auditHost(s);
  assert.deepEqual(r.findings.filter((f) => f.id === 'H15').map((f) => f.text), ['Manifests disagree on keywords: .claude-plugin/plugin.json carries none, missing docs']);
  assert.equal(r.ok, false);
  const calls = [];
  assert.deepEqual(fixHost('owner/repo', s, (cmd, args) => { calls.push(args); return { status: 0, stdout: '' }; }), [], 'nothing is projected while one manifest lacks the set');
  // A marketplace takes keywords on each plugin it lists, never at its top level or under metadata.
  const market = goodHost(); market.kind = 'library'; market.topics = ['tool'];
  market.manifests = { 'package.json': { description: 'A useful tool.', keywords: ['tool'] }, '.claude-plugin/marketplace.json': { name: 'kit', metadata: { description: 'A useful tool.' }, plugins: [{ name: 'kit', description: 'A useful tool.' }] } };
  assert.deepEqual(auditHost(market).findings.filter((f) => f.id === 'H15').map((f) => f.text), ['Manifests disagree on keywords: .claude-plugin/marketplace.json plugins[0] carries none, missing tool']);
  market.manifests['.claude-plugin/marketplace.json'].plugins[0].keywords = ['tool'];
  assert.deepEqual(auditHost(market).findings, []);
  const none = goodHost(); none.kind = 'library';
  none.manifests = { 'package.json': { description: 'A useful tool.' }, '.claude-plugin/plugin.json': { description: 'A useful tool.' } };
  assert.ok(!auditHost(none).findings.some((f) => f.id === 'H15'), 'with no keywords anywhere the manifests still agree');
});

test('every labelchk verdict feeds one keyword set, written into every manifest that takes keywords and projected as the topics', () => {
  const align = steps.find((s) => /^\d+\. \*\*Align the manifests/.test(s));
  assert.match(align, /every verdict feeds one keyword set/);
  assert.match(align, /a word one list attaches and another detaches put to the owner as one choice/);
  assert.match(align, /written into every manifest that takes keywords/);
  assert.match(align, /a keyword the owner wants on one registry only cannot be written there alone/i);
  const host = steps.find((s) => /^\d+\. \*\*Project the hosted surface/.test(s));
  assert.match(host, /step 11's keyword set/);
  assert.match(host, /while they carry no keywords, the topics stay as they are/);
});

test('a description or keywords a marketplace file keeps under metadata or plugins is compared with the other manifests', () => {
  const root = repo({
    'package.json': JSON.stringify({ description: 'A useful tool.', keywords: ['tool'] }),
    '.claude-plugin/marketplace.json': JSON.stringify({ name: 'kit', metadata: { description: 'An old tool.' }, plugins: [{ name: 'kit', source: './', description: 'A useful tool.', keywords: ['tool', 'stale'] }] }),
  });
  const s = goodHost(); s.topics = ['tool']; Object.assign(s, lib.readLocalManifests(root)); s.kind = 'library';
  const r = auditHost(s);
  assert.ok(r.findings.some((f) => f.id === 'H14' && /marketplace\.json metadata/.test(f.text)), 'a nested description that disagrees: ' + JSON.stringify(r.findings));
  assert.ok(r.findings.some((f) => f.id === 'H15' && /package\.json lacks stale/.test(f.text)), 'a nested keyword another manifest lacks');
  assert.equal(r.ok, false);
  writeFileSync(join(root, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'kit', metadata: { description: 'A useful tool.' }, plugins: [{ name: 'kit', source: './', description: 'A useful tool.', keywords: ['tool'] }] }));
  const agree = goodHost(); agree.topics = ['tool']; Object.assign(agree, lib.readLocalManifests(root)); agree.kind = 'library';
  assert.deepEqual(auditHost(agree).findings, []);
  assert.equal(projectHost({ '.claude-plugin/marketplace.json': { metadata: { description: 'Only here.' }, plugins: [{ keywords: ['kit'] }] } }, 'library').description, 'Only here.', 'a marketplace alone still projects its description');
});

test('.agents/plugins/marketplace.json is read for the About like the other manifests', () => {
  const root = repo({
    'package.json': JSON.stringify({ description: 'A useful tool.', keywords: ['tool'] }),
    '.agents/plugins/marketplace.json': JSON.stringify({ name: 'kit', plugins: [{ name: 'kit', description: 'Another tool.', keywords: ['tool', 'extra'] }] }),
  });
  const s = goodHost(); s.topics = ['tool']; Object.assign(s, lib.readLocalManifests(root)); s.kind = 'library';
  assert.ok(s.manifests['.agents/plugins/marketplace.json'], 'read from the root');
  const r = auditHost(s);
  assert.ok(r.findings.some((f) => f.id === 'H14' && /\.agents\/plugins\/marketplace\.json/.test(f.text)), 'its description is compared');
  assert.ok(r.findings.some((f) => f.id === 'H15' && /extra/.test(f.text)), 'its keywords are compared');
  const served = { 'repos/owner/repo/contents/.agents/plugins/marketplace.json': { content: Buffer.from(JSON.stringify({ name: 'kit' })).toString('base64') } };
  const run = (cmd, args) => (served[args[1]] ? { status: 0, stdout: JSON.stringify(served[args[1]]) } : { status: 1, stderr: 'not found' });
  assert.ok(lib.readManifests('owner/repo', run).manifests['.agents/plugins/marketplace.json'], 'read from the host too');
});

test('keywords become GitHub topics: lowercase, hyphenated, at most 50 characters and 20 topics', () => {
  const m = { 'package.json': { description: 'x', keywords: ['Single Source of Truth', 'Node.js', 'a'.repeat(60), 'node.js'] } };
  assert.deepEqual(projectHost(m, 'library').topics, ['single-source-of-truth', 'node-js']);
  const many = { 'package.json': { description: 'x', keywords: Array.from({ length: 25 }, (_, i) => 'k' + i) } };
  const s = goodHost(); s.kind = 'library'; s.manifests = many; s.topics = projectHost(many, 'library').topics;
  assert.ok(auditHost(s).findings.some(f => f.id === 'H16' && f.sev === 'fail'), 'more than 20 keywords fails at the manifest');
});

test('a description of several sentences is read against as many opening sentences', () => {
  const s = goodHost(); s.description = 'A useful tool. It reads files. Built by one person.'; s.readme = '# Tool\n\nA useful tool. It reads files. Built by one person. More detail follows.\n';
  assert.ok(!auditHost(s).findings.some(f => f.id === 'H1'));
  s.readme = '# Tool\n\nA useful tool. It writes files. Built by one person.\n';
  assert.ok(auditHost(s).findings.some(f => f.id === 'H1'));
});
test('the opening is read as it renders: emphasis and line breaks do not count as a different description', () => {
  const s = goodHost(); s.description = 'A useful tool (RSI). Built by one person.'; s.readme = '# Tool\n\nA useful tool (**RSI**).<br>Built by *one* person.\n';
  assert.ok(!auditHost(s).findings.some(f => f.id === 'H1'));
  s.readme = '# Tool\n\nA useful tool (**RSI**).<br>Built by two people.\n';
  assert.ok(auditHost(s).findings.some(f => f.id === 'H1'));
});
test('a hosted description in another language than README fails the host audit', () => {
  const english = goodHost(); english.readme = fixture('ko');
  const result = auditHost(english);
  assert.deepEqual(result.findings.filter((f) => f.id === 'H17').map((f) => f.sev + ' ' + f.text), ['fail Description has Latin words in a Hangul README: A useful tool.']);
  assert.equal(result.ok, false);
  const korean = goodHost(); korean.readme = fixture('ko'); korean.description = 'SampleKit은 받은 문서를 바꾼다.';
  assert.ok(!auditHost(korean).findings.some((f) => f.id === 'H17'), 'a description in README\'s language');
  assert.ok(!auditHost(goodHost()).findings.some((f) => f.id === 'H17'));
  assert.match(cliAt(tmpdir(), '--rules').stdout, /^H17  --host    app=fail cli=fail library=fail skills=fail /m);
});
test('a trade-off is offered as an option and never fails, even under strict', () => {
  const s = goodHost(); s.customPreview = false;
  const result = auditHost(s, { strict: true });
  assert.deepEqual(result.findings, []);
  assert.ok(result.options.some(o => o.id === 'H5'));
  assert.equal(result.ok, true);
});
test('preview dimensions and byte limits apply to PNG JPEG and GIF', () => {
  for (const image of [png(1280,640),jpeg(1280,640),gif(1280,640)]) { const s=goodHost(); s.image=image; assert.ok(!auditHost(s).findings.some(f=>f.id==='H8')); }
  for (const image of [png(639,320),jpeg(640,319),gif(1,1),png(1280,640,1000000),Buffer.from('bad')]) { const s=goodHost(); s.image=image; assert.ok(auditHost(s).findings.some(f=>f.id==='H8')); }
});
test('host reader uses four injected calls and rejects failures', () => {
  const calls=[]; const responses=[{description:'A useful tool.',topics:['tool'],homepage:'https://example.com'},{content:Buffer.from('A useful tool.').toString('base64'),encoding:'base64'}, {files:goodHost().community}, {data:{repository:{usesCustomOpenGraphImage:true,openGraphImageUrl:'https://example.com/image'}}}];
  const run=(cmd,args)=> { calls.push([cmd,args]); return {status:0,stdout:JSON.stringify(responses[calls.length-1])}; };
  const surface=readHost('owner/repo',run,()=>png(1280,640)); assert.equal(calls.length,4); assert.equal(calls[3][1][1],'graphql'); assert.equal(surface.description,'A useful tool.');
  assert.throws(()=>readHost('owner/repo',()=>({status:1,stderr:'failed'})),InputError);
});


test('mobile apps need a phone image in the README', () => {
  const files = { 'AGENTS.md': '# Agents\n', 'public/manifest.webmanifest': '{}', 'README.md': '![Desktop](desktop.png)\n' };
  const missing = audit(repo(files), { kind: 'app' });
  assert.equal(missing.ok, false);
  assert.ok(missing.readme.hits.some(hit => hit.id === 'R12'));
  const present = audit(repo({ ...files, 'README.md': '![Desktop](desktop.png)\n![Phone screenshot](phone.png)\n' }), { kind: 'app' });
  assert.equal(present.ok, true);
});


test('viewport, width sweep and store configuration each signal mobile support', () => {
  for (const [path, content] of [
    ['index.html', '<meta name="viewport" content="width=device-width">'],
    ['scripts/sweep.mjs', 'const viewportWidth = 320;'],
    ['capacitor.config.ts', 'export default {};'],
  ]) {
    const files = { 'AGENTS.md': '# Agents\n', 'README.md': '![Desktop](desktop.png)\n', [path]: content };
    const result = audit(repo(files), { kind: 'app' });
    assert.equal(result.ok, false, path);
    assert.ok(result.readme.hits.some(hit => hit.id === 'R12'), path);
    assert.equal(audit(repo({ ...files, 'README.md': '![Phone](phone.png)\n' }), { kind: 'app' }).ok, true, path);
  }
});

test('a saved web page under a test or fixtures folder is not the app, so it asks for no phone image', () => {
  for (const path of ['test/cases/privacy-page.html', 'fixtures/page.html', 'src/__tests__/page.html', 'spec/support/page.html', 'src/__fixtures__/page.html']) {
    const files = { 'AGENTS.md': '# Agents\n', 'README.md': '![Desktop](desktop.png)\n', [path]: '<meta name="viewport" content="width=device-width">' };
    assert.ok(!audit(repo(files), { kind: 'app' }).readme.hits.some(hit => hit.id === 'R12'), path);
  }
});

test('run from the skill folder with no root, the audit refuses rather than auditing the skill itself', () => {
  const skill = join(here, '..');
  for (const [cwd, ...args] of [[skill], [here], [skill, '.'], [here, '..'], [skill, '--host', 'owner/repo', '.']]) {
    const run = cliAt(cwd, ...args);
    assert.equal(run.status, 2, [cwd, ...args].join(' '));
    assert.match(run.stderr, /repository root/);
  }
  assert.equal(cliAt(skill, '--rules').status, 0, 'printing the rules needs no root');
  const elsewhere = repo({ 'README.md': 'A tool.\n', 'AGENTS.md': '# Agents\n' });
  assert.equal(cliAt(elsewhere, '--kind', 'library').status, 0, 'from any other folder the working directory is still the default root');
  const gated = repo({ 'README.md': 'A tool.\n', 'AGENTS.md': '# Agents\n', 'scripts/audit.mjs': readFileSync(join(here, 'audit.mjs'), 'utf8') });
  const gate = spawnSync(process.execPath, [join(gated, 'scripts', 'audit.mjs'), '--kind', 'library'], { encoding: 'utf8', cwd: gated });
  assert.equal(gate.status, 0, 'a gate copy in a repository\'s scripts folder audits the root it runs from: ' + gate.stderr);
});

test('--host with a root projects the About from the manifests on disk, not the default branch', () => {
  const root = repo({ 'package.json': JSON.stringify({ description: 'A new tool.', keywords: ['tool'] }) });
  const served = { 'repos/owner/repo': { description: 'Old.', topics: ['tool'], homepage: null }, 'repos/owner/repo/readme': { content: Buffer.from('A new tool.\n').toString('base64'), encoding: 'base64' }, 'repos/owner/repo/community/profile': { files: goodHost().community }, graphql: { data: { repository: { usesCustomOpenGraphImage: false, openGraphImageUrl: 'https://example.com/card' } } }, 'repos/owner/repo/contents/package.json': { content: Buffer.from(JSON.stringify({ description: 'Old.', keywords: ['tool'] })).toString('base64') } };
  const calls = [];
  const run = (cmd, args) => { calls.push(args.join(' ')); const body = served[args[1]]; return body ? { status: 0, stdout: JSON.stringify(body) } : { status: 1, stderr: 'not found' }; };
  const local = lib.readSurface('owner/repo', { root, kind: 'library' }, run);
  assert.ok(!calls.some((c) => c.includes('/contents/')), 'no manifest is read from the host: ' + calls.join('; '));
  assert.equal(local.kind, 'library');
  assert.ok(auditHost(local).findings.some((f) => f.id === 'H11'), 'the host still serves the old description');
  const edits = [];
  fixHost('owner/repo', local, (cmd, args) => { edits.push(args); return { status: 0, stdout: '' }; });
  assert.deepEqual(edits.map((a) => a.slice(3)), [['--description', 'A new tool.']]);
  assert.equal(lib.readSurface('owner/repo', {}, run).manifests['package.json'].description, 'Old.', 'with no root the default branch is read');
  const absent = cliAt(tmpdir(), '--host', 'owner/repo', join(root, 'absent'));
  assert.equal(absent.status, 2);
  assert.match(absent.stderr, /not a directory/, 'a root is accepted beside --host and checked before any host call');
});

test('--rules prints every rule id the local and the host audit report, each id once', () => {
  const rows = cliAt(tmpdir(), '--rules').stdout.trim().split(/\r?\n/).map((line) => line.split(/\s+/)[0]);
  assert.equal(new Set(rows).size, rows.length, 'one id names one rule: ' + rows.join(' '));
  for (let i = 1; i <= 16; i++) assert.ok(rows.includes('H' + i), 'H' + i);
  const s = goodHost(); s.kind = 'library';
  s.manifests = { 'package.json': { description: 'A useful tool.', keywords: Array.from({ length: 21 }, (_, i) => 'k' + i) }, '.codex-plugin/plugin.json': { description: 'Another.', keywords: ['k0'] } };
  for (const f of auditHost(s).findings) assert.ok(rows.includes(f.id), f.id + ' is printed by --rules');
});

test('a manifest description that is not README\'s promise warns in the local audit', () => {
  const m5 = (files) => audit(repo({ 'AGENTS.md': '# Agents\n', ...files }), { kind: 'library' }).manifests.hits.filter((h) => h.id === 'M5');
  const drift = audit(repo({ 'README.md': '# x\n\nA different promise entirely.\n', 'AGENTS.md': '# Agents\n', 'package.json': JSON.stringify({ name: 'x', description: 'Convert documents.' }) }), { kind: 'library' });
  assert.deepEqual(drift.manifests.hits.filter((h) => h.id === 'M5').map((h) => h.sev + ' ' + h.file + ' ' + h.text), ['warn package.json package.json: Convert documents. (README: A different promise entirely.)']);
  assert.equal(audit(drift.root, { kind: 'library', strict: true }).manifests.hits.some((h) => h.id === 'M5' && h.failing), true, 'strict raises it to fail');
  assert.match(lib.format(drift), /^ {2}warn M5 package\.json /m);
  assert.deepEqual(m5({ 'README.md': '# x\n\n**Convert** documents. It keeps the source.\n', 'package.json': JSON.stringify({ description: 'Convert documents.', longDescription: 'Anything longer.' }) }), [], 'compared with as many opening sentences, as rendered');
  assert.deepEqual(m5({ 'README.md': '# x\n\nConvert documents.\n', '.claude-plugin/marketplace.json': JSON.stringify({ metadata: { description: 'Convert documents.' }, plugins: [{ description: 'Old words.' }] }) }).map((h) => h.text), ['.claude-plugin/marketplace.json plugins[0]: Old words. (README: Convert documents.)']);
  assert.deepEqual(m5({ 'package.json': JSON.stringify({ description: 'Convert documents.' }) }), [], 'with no README there is no promise to compare');
  assert.match(cliAt(tmpdir(), '--rules').stdout, /^M5  manifests app=warn cli=warn library=warn skills=warn /m);
  const verify = skillDoc.split('## Verification')[1];
  assert.match(verify, /every description the manifests carry is step 6's promise\b/i);
  const align = steps.find((s) => /^\d+\. \*\*Align the manifests/.test(s));
  assert.match(align, /the owner's ruled text word for word where there is one, and never the shortfall sentence after it/, 'a ruled opening is projected as it stands and a shortfall stays in README');
});

test('a manifest description in another language than README fails, the long form included', () => {
  const m7 = (files) => lib.auditManifests(repo({ 'AGENTS.md': '# Agents\n', ...files })).hits.filter((h) => h.id === 'M7').map((h) => h.sev + ' ' + h.file + ' ' + h.text);
  const korean = fixture('ko');
  assert.deepEqual(m7({ 'README.md': korean, 'package.json': JSON.stringify({ description: 'SampleKit은 받은 문서를 바꾼다.', longDescription: 'SampleKit converts the documents you receive.' }) }),
    ['fail package.json package.json longDescription has Latin words in a Hangul README: SampleKit converts the documents you receive.']);
  assert.deepEqual(m7({ 'README.md': fixture('after'), '.claude-plugin/marketplace.json': JSON.stringify({ metadata: { description: 'Converts documents.' }, plugins: [{ description: 'SampleKit은 문서를 바꾼다.' }] }) }),
    ['fail .claude-plugin/marketplace.json .claude-plugin/marketplace.json plugins[0] has Hangul words in a Latin README: SampleKit은 문서를 바꾼다.']);
  assert.deepEqual(m7({ 'README.md': korean, 'package.json': JSON.stringify({ description: 'SampleKit은 받은 문서를 Claude Code에서 연다.' }) }), [], 'a description in README\'s language naming products');
  assert.deepEqual(m7({ 'package.json': JSON.stringify({ description: 'Converts documents.' }) }), [], 'with no README there is no language to compare');
  assert.match(cliAt(tmpdir(), '--rules').stdout, /^M7  manifests app=fail cli=fail library=fail skills=fail /m);
});

test('a marketplace file\'s plugins[].skills lists answer to the skill folders', () => {
  const m3 = (market) => lib.auditManifests(repo({ 'skills/a/one/SKILL.md': 'x', 'skills/a/one/agents/openai.yaml': '$one', 'skills/a/two/SKILL.md': 'x', 'skills/a/two/agents/openai.yaml': '$two', '.claude-plugin/marketplace.json': JSON.stringify(market) })).hits.filter((h) => h.id === 'M3').map((h) => h.text);
  assert.deepEqual(m3({ name: 'probe', plugins: [{ name: 'probe', skills: ['./skills/a/one', './skills/a/ghost'] }] }), ['plugins[0]: skills/a/ghost is listed but is not a skill folder', 'skills/a/two is not listed']);
  assert.deepEqual(m3({ name: 'probe', plugins: [{ name: 'one', source: './', skills: ['./skills/a/one'] }, { name: 'two', source: './skills/a', skills: ['./two/'] }] }), [], 'the plugins together list every folder, each path read from its source');
  assert.deepEqual(m3({ name: 'probe', plugins: [{ name: 'remote', source: { source: 'github', repo: 'o/x' }, skills: ['./elsewhere'] }] }), [], 'a plugin from another repository is not read against this one');
});

test('the root plugin manifest is audited without requiring an explicit skill list', () => {
  const manifest = { name: 'Other', description: 'A useful tool.', keywords: ['tool'] };
  const root = repo({ 'AGENTS.md': '# Agents\n', 'skills/alpha/SKILL.md': 'x', 'skills/alpha/agents/openai.yaml': '$alpha', 'plugin.json': JSON.stringify(manifest) });
  assert.deepEqual(audit(root, { kind: 'skills' }).manifests.hits.map(h => h.id + ' ' + h.file), ['M1 plugin.json']);
  const local = lib.readLocalManifests(root);
  const remote = lib.readManifests('owner/repo', (_, args) => args[1] === 'repos/owner/repo/contents/plugin.json'
    ? { status: 0, stdout: JSON.stringify({ content: Buffer.from(JSON.stringify(manifest)).toString('base64') }) }
    : { status: 1, stderr: 'not found' });
  for (const { manifests } of [local, remote]) {
    assert.deepEqual(projectHost(manifests, 'skills'), { description: 'A useful tool.', topics: ['agent-skills', 'tool'], homepage: '' });
  }
});

test('the Cursor plugin manifest answers to the same name and skill folders', () => {
  const root = repo({ 'AGENTS.md': '# Agents\n', 'alpha/SKILL.md': 'x', 'alpha/agents/openai.yaml': 'default_prompt: "Use $alpha."\n', '.cursor-plugin/plugin.json': JSON.stringify({ name: 'Other', skills: ['./alpha', './gone'] }) });
  assert.deepEqual(audit(root, { kind: 'skills' }).manifests.hits.map((h) => h.id + ' ' + h.file), ['M1 .cursor-plugin/plugin.json', 'M3 .cursor-plugin/plugin.json']);
});

test('a topic list in a skill\'s agents/openai.yaml fails, since no host reads one there and the About never shows it', () => {
  const yaml = (extra) => 'interface:\n  display_name: "alpha"\n  default_prompt: "Use $alpha."\n' + extra + 'policy:\n  allow_implicit_invocation: true\n';
  const m6 = (extra) => lib.auditManifests(repo({ 'skills/alpha/SKILL.md': 'x', 'skills/alpha/agents/openai.yaml': yaml(extra) })).hits.filter((h) => h.id === 'M6').map((h) => h.sev + ' ' + h.file + ' ' + h.text);
  assert.deepEqual(m6(''), [], 'the schema fields alone carry no topics');
  assert.deepEqual(m6('  tags: [cli, agents]\n'), ['fail skills/alpha/agents/openai.yaml tags']);
  assert.deepEqual(m6('keywords:\n  - cli\ntopics: []\n'), ['fail skills/alpha/agents/openai.yaml keywords, topics']);
  assert.deepEqual(m6('  short_description: "Tags: none, topics: none"\n'), [], 'a word inside a value is not a field');
});

test('a repository with only CLAUDE.md has it audited as the agent guide and still fails for the missing AGENTS.md', () => {
  const result = audit(repo({ 'README.md': 'A tool.\n', 'CLAUDE.md': '# Guide\n![shot](a.png)\n' }), { kind: 'library' });
  assert.equal(result.agents.file, 'CLAUDE.md');
  assert.deepEqual(ids(result.agents), ['A1:2']);
  assert.equal(result.fails, 2);
  assert.match(lib.format(result), /^AGENTS\.md: missing.*CLAUDE\.md/m);
});

test('an AGENTS.md checked out as a link file is read through to the guide it names', () => {
  // Where links are off, git writes a symlink as a plain file holding only its target's path, with no newline.
  const guide = '# Guide\n![shot](a.png)\nThe best way to work.\n';
  for (const link of ['CLAUDE.md', 'CLAUDE.md\n']) {
    const result = audit(repo({ 'README.md': 'A tool.\n', 'AGENTS.md': link, 'CLAUDE.md': guide }), { kind: 'library' });
    assert.equal(result.agents.file, 'CLAUDE.md', JSON.stringify(link));
    assert.deepEqual(ids(result.agents), ['A1:2', 'A3:3']);
    assert.equal(result.fails, 2, 'the guide behind the link fails; AGENTS.md itself is present');
    assert.match(lib.format(result), /^AGENTS\.md: a link to CLAUDE\.md, read as the agent guide$/m);
  }
  const sentence = audit(repo({ 'README.md': 'A tool.\n', 'AGENTS.md': 'Read CLAUDE.md first.\n', 'CLAUDE.md': guide }), { kind: 'library' });
  assert.equal(sentence.agents.file, 'AGENTS.md', 'a guide that names a file in a sentence is the guide itself');
  const dangling = audit(repo({ 'README.md': 'A tool.\n', 'AGENTS.md': 'CLAUDE.md' }), { kind: 'library' });
  assert.equal(dangling.agentsMissing, true, 'a link to no file is no guide');
  assert.equal(dangling.ok, false);
  assert.match(lib.format(dangling), /^AGENTS\.md: a link to CLAUDE\.md, which does not exist$/m);
});

test('a review run runs the hosted audit without --fix, decided at the review stop alone', () => {
  const stop = steps.findIndex((s) => /Stop here on a review request/.test(s));
  assert.match(steps[stop], /step 13's hosted audit without `--fix`/);
  for (const step of steps.slice(stop + 1)) assert.doesNotMatch(step, /\breview (run|request)\b/i, step.slice(0, 60));
});

test('with no manifest --fix writes nothing, and the audit names the write a rewrite makes instead', () => {
  const calls = [];
  const run = (cmd, args) => { calls.push(args); return { status: 0, stdout: '' }; };
  const s = goodHost(); s.kind = 'library'; s.description = ''; s.topics = []; s.manifests = {};
  assert.deepEqual(fixHost('owner/repo', s, run), []);
  assert.equal(calls.length, 0);
  const result = auditHost(s, { name: 'owner/repo' });
  assert.equal(result.ok, false);
  assert.match(result.findings.find((f) => f.id === 'H9').text, /--fix writes none.*gh repo edit owner\/repo --description/);
  assert.match(result.findings.find((f) => f.id === 'H10').text, /--fix writes none/);
});

test('H10 points at the labelchk lists the owner approved and offers no topic of its own', () => {
  const bare = goodHost(); bare.kind = 'skills'; bare.topics = []; bare.manifests = {};
  const keywordless = goodHost(); keywordless.kind = 'skills'; keywordless.topics = []; keywordless.manifests = { 'package.json': { description: 'A useful tool.' } };
  for (const s of [bare, keywordless]) {
    const text = auditHost(s, { name: 'owner/repo' }).findings.find((f) => f.id === 'H10').text;
    assert.doesNotMatch(text, /--add-topic/, text);
    assert.match(text, /labelchk's lists the owner approved \(re0-readme step 11\)/, text);
  }
  assert.match(auditHost(bare, { name: 'owner/repo' }).findings.find((f) => f.id === 'H10').text, /gh repo edit owner\/repo/, 'with no manifest it names where an approved topic is written');
});

test('the hosted step passes the kind step 2 settled and states what --host needs, and step 1 what it refuses', () => {
  const host = steps.find((s) => /^\d+\. \*\*Project the hosted surface/.test(s));
  assert.match(host, /step 1's second form/);
  assert.match(host, /the kind step 2 settled/);
  assert.match(host, /GitHub CLI \(`gh`\)/);
  const refused = cliAt(tmpdir(), '--host', 'owner/repo', '--since', 'HEAD');
  assert.equal(refused.status, 2);
  assert.match(steps[0], /second form, which takes only the flags its line shows/);
  const absent = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  assert.throws(() => readHost('owner/repo', () => ({ status: null, error: absent })), /GitHub CLI/);
});

test('the step that aligns the manifests calls labelchk for the topics and each registry, and its lists wait for approval', () => {
  const align = steps.find((s) => /^\d+\. \*\*Align the manifests/.test(s));
  assert.ok(align, 'a step aligns the manifests');
  assert.match(align, /call the Skill tool with "labelchk" when it is installed, once for the repository's topics and once for each registry a manifest publishes to/i);
  assert.match(align, /each attach the owner approves from any list added and each approved detach removed/);
  assert.match(skillDoc.split('## Rules')[1].split('## Verification')[0], /approval[^\n]*labelchk lists to attach or detach/);
});

test('every step SKILL.md cites is a numbered Workflow step, numbered in order', () => {
  assert.deepEqual(steps.map((s) => Number(s.match(/^(\d+)\./)[1])), steps.map((_, i) => i + 1));
  const cited = [...skillDoc.matchAll(/\bsteps? (\d+(?:(?:, | and | or | to )\d+)*)/g)].flatMap((m) => m[1].match(/\d+/g).map(Number));
  assert.ok(cited.length);
  for (const n of cited) assert.ok(n >= 1 && n <= steps.length, 'step ' + n + ' does not exist');
});

test('SKILL.md step 1 shows every flag the script takes and names every severity its rules use', () => {
  const commands = steps[0].split(/\x60{3}/)[1].match(/node scripts\/audit\.mjs[^\n]*/g);
  const flags = (text) => [...new Set(text.match(/--[a-z][a-z-]*/g))].sort();
  const help = cliAt(tmpdir(), '--help').stdout;
  assert.deepEqual(flags(commands.join(' ')), flags(help));
  // The hosted audit has its own line, which shows none of the flags --host refuses.
  const refused = flags(cliAt(tmpdir(), '--host', 'owner/repo', '--since', 'HEAD').stderr);
  assert.ok(refused.length);
  for (const usage of [commands, help.split(/\r?\n/).filter(Boolean), readFileSync(join(here, 'audit.mjs'), 'utf8').split('\n').filter((l) => l.startsWith('// ') && /audit\.mjs/.test(l))]) {
    const hosted = usage.filter((line) => line.includes('--host'));
    assert.equal(hosted.length, 1, usage.join('\n'));
    for (const flag of refused) assert.ok(!hosted[0].includes(flag), flag + ' beside --host in: ' + hosted[0]);
  }
  const rows = cliAt(tmpdir(), '--rules').stdout.split(/\r?\n/).filter(Boolean);
  for (const sev of new Set(rows.flatMap((line) => [...line.matchAll(/=(\w+)/g)].map((m) => m[1])).filter((s) => s !== 'off' && s !== 'option'))) assert.match(steps[0], new RegExp('\\b' + sev + '\\b'), sev);
});

test('a skill called before the review stop is held to a report on a review run', () => {
  const stop = steps.findIndex((s) => /Stop here on a review request/.test(s));
  assert.ok(stop > 0);
  const calling = steps.slice(0, stop).filter((s) => /call the Skill tool with/.test(s));
  assert.ok(calling.length);
  for (const step of calling) assert.match(step, /review[^.]*\b(report|propos)/i, step.slice(0, 60));
});


test('a grouping column whose values run in unbroken blocks is no status column', () => {
  const table = '# Kit\n\nKit makes games.\n\n| # | Group | Module | What it does |\n| --- | --- | --- | --- |\n| 00 | Ontology | Inven | Every module teaches it. |\n| 01 | Ontology | Cloud | Gives each person a machine. |\n| 02 | Engine | Flow | Runs the build. |\n| 03 | Engine | Core | Holds the rules. |\n| 04 | Platform | Make | Makes the game. |\n| 05 | Platform | Play | Plays the game. |\n';
  const hits = audit(repo({ 'README.md': table, 'AGENTS.md': '# Agents\n' }), { kind: 'app' }).readme.hits.map((hit) => hit.id);
  assert.ok(!hits.includes('R11'), 'a grouping column read as a status column');
  const sortedStatus = table.replace('| Group |', '| Status |');
  assert.ok(audit(repo({ 'README.md': sortedStatus, 'AGENTS.md': '# Agents\n' }), { kind: 'app' }).readme.hits.some((hit) => hit.id === 'R11'),
    'sorting a declared status column keeps the status note');
  const status = table.replace('| 03 | Engine | Core |', '| 03 | Ontology | Core |');
  assert.ok(audit(repo({ 'README.md': status, 'AGENTS.md': '# Agents\n' }), { kind: 'app' }).readme.hits.some((hit) => hit.id === 'R11'), 'a value that returns after another is still a status column');
});
