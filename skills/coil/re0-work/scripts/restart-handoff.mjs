import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const usage = 'Usage: node restart-handoff.mjs --repo <path> (--prepared <directory> | --prepared-branch <ref>) [--remote origin] [--ledger <glob, file or folder>] [--leave <path>=<reason>] [--snapshot-only] [--snapshot <directory>] [--restart-branch restart-v0] [--archive-name <name>] [--archive-message <message>] [--restart-message <message>]\nEvery store the checkout ignores is carried by --ledger or left by --leave, and RESTART-INVENTORY.md in the snapshot records each one.\nExit codes: 0 handoff printed (or --help), 2 precondition failed, 1 usage. Preconditions go to stderr; executable handoff goes to stdout.';
const defaultArchiveMessage = 'chore(archive): keep the ledgers of the replaced line';
const defaultRestartMessage = 'feat(v0.1.0): restart from proven contracts';
const inventoryName = 'RESTART-INVENTORY.md';
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const portable = value => value.split(sep).join('/');
const cell = value => String(value).replace(/[\r\n]+/g, ' ').replaceAll('|', '\\|');
const under = (path, store) => path === store || path.startsWith(`${store}/`);
const inside = (parent, child) => {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
};
let options;
try {
  options = parseArgs({ options: {
    repo: { type: 'string' }, prepared: { type: 'string' }, 'prepared-branch': { type: 'string' },
    remote: { type: 'string', default: 'origin' },
    ledger: { type: 'string', multiple: true, default: [] },
    leave: { type: 'string', multiple: true, default: [] },
    'snapshot-only': { type: 'boolean', default: false }, snapshot: { type: 'string' },
    'restart-branch': { type: 'string' }, 'archive-name': { type: 'string' },
    'archive-message': { type: 'string' }, 'restart-message': { type: 'string' },
    help: { type: 'boolean' },
  } }).values;
  if (options.help) {
    console.log(usage);
    process.exit(0);
  }
  if (!options.repo || !options.prepared === !options['prepared-branch'] || Object.values(options).some(value => value === '')) {
    throw new Error('--repo and exactly one of --prepared or --prepared-branch are required; option values must not be empty.');
  }
  if (options['prepared-branch'] && (options['restart-branch'] || options['restart-message'])) {
    throw new Error('--restart-branch and --restart-message apply only to --prepared; a prepared branch already holds its commits.');
  }
  if (options['snapshot-only'] && options['archive-message']) {
    throw new Error('--archive-message does not apply with --snapshot-only, which makes no archive commit.');
  }
  const name = options['archive-name'];
  if (name !== undefined && (!/^[a-z0-9](?:[a-z0-9-]|\.(?!\.))*$/.test(name) || name.endsWith('.') || name.endsWith('.lock'))) {
    throw new Error(`--archive-name takes one segment of lowercase letters, digits, hyphens and single dots, starting with a letter or digit and ending in neither a dot nor .lock: ${name}`);
  }
  if (name !== undefined && ['main', options['prepared-branch'] ?? options['restart-branch'] ?? 'restart-v0'].includes(name)) {
    throw new Error(`--archive-name cannot be main or the restart branch, since the archive branch would sit under that branch's name: ${name}`);
  }
  options.leave = options.leave.map(entry => {
    const at = entry.indexOf('=');
    const path = portable(entry.slice(0, at)).replace(/^\.\//, '').replace(/\/+$/, '');
    const reason = entry.slice(at + 1).trim();
    if (at < 0 || !path || !reason) throw new Error(`--leave takes <path>=<reason>, naming why the store stays behind: ${entry}`);
    return { path, reason };
  });
} catch (error) {
  console.error(`${error.message}\n${usage}`);
  process.exit(1);
}

try {
  const repo = realpathSync(resolve(options.repo));
  const run = (...args) => spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  const git = (...args) => {
    const result = run(...args);
    if (result.error || result.status !== 0) {
      throw new Error(`git ${args[0]} failed: ${result.error?.message ?? result.stderr.trim()}`);
    }
    return result.stdout.trim();
  };
  let failed = false;
  const check = (condition, message) => {
    console.error(`${condition ? 'PASS' : 'FAIL'}: ${message}`);
    if (!condition) failed = true;
  };
  if (realpathSync(git('rev-parse', '--show-toplevel')) !== repo) {
    throw new Error('--repo must name the checkout root');
  }
  const remote = options.remote;
  if (remote.startsWith('-')) throw new Error('Invalid remote name');
  const url = git('remote', 'get-url', remote);
  check(url === git('remote', 'get-url', '--push', remote), 'remote fetch and push destinations agree');
  if (run('rev-parse', '--verify', '--quiet', 'refs/heads/main').status !== 0) {
    throw new Error('The checkout has no local branch main, the line the handoff replaces');
  }
  const oldTip = git('rev-parse', '--verify', 'refs/heads/main');
  const timestamp = git('log', '-1', '--date=format:%Y%m%d-%H%M%S', '--format=%cd', oldTip);
  const archiveName = options['archive-name'] ?? 'archive';
  const archive = `${archiveName}/${timestamp}`;
  const snapshotOnly = options['snapshot-only'];
  const branchMode = Boolean(options['prepared-branch']);
  const restart = options['restart-branch'] ?? 'restart-v0';
  const refs = git('ls-remote', '--heads', remote);
  const remoteRefs = new Map(refs.split('\n').filter(Boolean).map(line => {
    const [tip, ref] = line.split(/\s+/);
    return [ref, tip];
  }));
  check(git('status', '--porcelain') === '', 'working tree has no pending changes (git status --porcelain empty)');
  // A branch named as the archive's first segment would hold its place too, so git could not create the archive beside it.
  const unused = ref => run('rev-parse', '--verify', '--quiet', ref).status !== 0 && !remoteRefs.has(ref);
  check(unused(`refs/heads/${archive}`) && unused(`refs/heads/${archiveName}`), `archive branch name unused locally and remotely: ${archive}`);
  check(remoteRefs.get('refs/heads/main') === oldTip, `remote main tip matches recorded old tip ${oldTip}; remote main=${remoteRefs.get('refs/heads/main') ?? 'missing'}${remoteRefs.get('refs/heads/main') === oldTip ? '' : ' (mismatch)'}`);

  const hook = resolve(repo, git('rev-parse', '--git-path', 'hooks/commit-msg'));
  const hasHook = existsSync(hook) && statSync(hook).isFile();
  const checkMessage = (label, message) => {
    if (!hasHook) return;
    const scratch = mkdtempSync(join(tmpdir(), 're0-work-message-'));
    try {
      const file = join(scratch, 'COMMIT_EDITMSG');
      writeFileSync(file, `${message}\n`);
      const result = run('hook', 'run', 'commit-msg', '--', file);
      const said = `${result.stdout ?? ''} ${result.stderr ?? ''}`.replace(/\s+/g, ' ').trim();
      check(result.status === 0, `${label} passes the repository's commit-msg hook${result.status === 0 ? '' : `: ${said || result.error?.message || `exit ${result.status}`}`}`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  };
  if (!hasHook) console.error(`INFO: no commit-msg hook resolves at ${portable(hook)}; commit messages meet no repository check`);
  const archiveMessage = options['archive-message'] ?? defaultArchiveMessage;
  const restartMessage = options['restart-message'] ?? defaultRestartMessage;
  if (!snapshotOnly) checkMessage('archive message', archiveMessage);

  let prepared;
  let preparedTip;
  if (branchMode) {
    const ref = options['prepared-branch'];
    if (ref.startsWith('-')) throw new Error('Invalid prepared branch');
    preparedTip = git('rev-parse', '--verify', `${ref}^{commit}`);
    check(preparedTip !== oldTip, `prepared branch ${ref} differs from main (${preparedTip})`);
    check(run('merge-base', oldTip, preparedTip).status === 1, `prepared branch ${ref} is an orphan line sharing no history with main`);
    for (const commit of git('rev-list', preparedTip).split('\n').filter(Boolean)) {
      checkMessage(`prepared commit ${commit.slice(0, 12)} message`, git('log', '-1', '--format=%B', commit));
    }
  } else {
    git('check-ref-format', `refs/heads/${restart}`);
    check(git('for-each-ref', '--format=%(refname)', `refs/heads/${restart}`) === '' && !remoteRefs.has(`refs/heads/${restart}`), `restart branch name unused locally and remotely: ${restart}`);
    checkMessage('restart message', restartMessage);
    prepared = resolve(options.prepared);
    check(existsSync(prepared) && statSync(prepared).isDirectory(), `prepared directory exists: ${portable(prepared)}`);
    if (existsSync(prepared) && statSync(prepared).isDirectory()) {
      check(globSync('**/.git', { cwd: prepared }).length === 0, 'prepared directory contains no .git');
      check(!inside(repo, realpathSync(prepared)) && !inside(realpathSync(prepared), repo), 'prepared tree is separate from the checkout');
    }
  }
  if (failed) process.exit(2);

  // Every store the checkout ignores: a wholly ignored folder is one store, and a nested repository one entry inside it.
  const ignoredList = (...flags) => git('ls-files', '-z', '--others', '--ignored', '--exclude-standard', ...flags).split('\0').filter(Boolean);
  const stores = ignoredList('--directory', '--no-empty-directory');
  const ignored = ignoredList();
  const bare = name => name.replace(/\/$/, '');
  const ledgers = new Set();
  for (const pattern of options.ledger) {
    const literal = resolve(repo, pattern);
    const matches = existsSync(literal) ? [literal] : globSync(portable(pattern), { cwd: repo }).map(path => resolve(repo, path));
    const names = matches.flatMap(path => {
      const name = portable(relative(repo, path));
      return lstatSync(path).isDirectory() ? ignored.filter(file => !file.endsWith('/') && under(file, name)) : [name];
    });
    if (names.length === 0) throw new Error(`Ledger path matched no files: ${pattern}`);
    for (const typed of names) {
      // The checkout's own spelling, so a name typed in another case on a case-insensitive checkout meets the same checks.
      const name = ignored.find(file => file === typed) ?? ignored.find(file => file.toLowerCase() === typed.toLowerCase()) ?? typed;
      const path = resolve(repo, name);
      if (!inside(repo, path) || !inside(repo, realpathSync(path)) || !lstatSync(path).isFile()) {
        throw new Error(`Ledger must be a regular file inside the checkout: ${name}`);
      }
      // A docs folder spelled in any case holds the docs the live line tracks.
      if (name.toLowerCase().startsWith('docs/')) throw new Error(`Ledger cannot be carried under docs/: ${name}`);
      if (name === inventoryName) throw new Error(`Ledger cannot take the inventory's name: ${name}`);
      git('check-ignore', '--quiet', '--', name);
      ledgers.add(name);
    }
  }
  for (const { path } of options.leave) {
    if (!ignored.some(name => under(bare(name), path))) throw new Error(`Leave path names no ignored file: ${path}`);
  }
  const files = [...ledgers].sort();
  const rows = stores.map(store => {
    const held = ignored.filter(name => under(bare(name), bare(store)));
    const leaves = options.leave.filter(({ path }) => held.some(name => !ledgers.has(name) && under(bare(name), path)));
    const carried = held.filter(name => ledgers.has(name)).length;
    const left = held.filter(name => !ledgers.has(name) && leaves.some(({ path }) => under(bare(name), path))).length;
    const disposition = left === 0 ? 'carry' : carried === 0 ? 'leave' : `carry ${carried}, leave ${left}`;
    return { store, files: held.length, carried, left, unread: held.length - carried - left, disposition, reason: [...new Set(leaves.map(leave => leave.reason))].join('; ') };
  });
  const unread = rows.filter(row => row.unread > 0);
  const leftCount = rows.reduce((sum, row) => sum + row.left, 0);
  check(unread.length === 0, unread.length === 0
    ? `every ignored store is carried or left: ${rows.length} store(s), ${files.length} file(s) carried, ${leftCount} left`
    : `every ignored store is carried or left; unread: ${unread.map(row => `${row.store} (${row.unread} file${row.unread === 1 ? '' : 's'})`).join(', ')}; carry each with --ledger or leave it with --leave <path>=<reason>`);
  const guarded = [...stores.map(bare), inventoryName];
  if (branchMode) {
    const tracked = git('ls-tree', '-r', '--name-only', preparedTip, '--', ...guarded);
    check(tracked === '', `prepared branch tracks no ignored store or inventory${tracked ? `: ${tracked.split('\n').join(', ')}` : ''}`);
  } else if (!snapshotOnly) {
    check(run('cat-file', '-e', `${oldTip}:${inventoryName}`).status !== 0 && !existsSync(resolve(repo, inventoryName)), `${inventoryName} is free in the old tip and the checkout for the archive commit`);
  }
  if (failed) process.exit(2);
  const snapshot = resolve(options.snapshot ?? resolve(dirname(repo), `${basename(repo)}-restart-snapshot`));
  let ancestor = snapshot;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  const actualSnapshot = resolve(realpathSync(ancestor), relative(ancestor, snapshot));
  if (inside(repo, actualSnapshot) || inside(actualSnapshot, repo) || (prepared && (inside(prepared, actualSnapshot) || inside(actualSnapshot, prepared)))) {
    throw new Error('Snapshot directory must be separate from the checkout and prepared tree');
  }
  // A rerun never empties an earlier snapshot, whose leftover files the new inventory would not list;
  // an empty snapshot also means no copy below lands on a file that is already there.
  if (existsSync(snapshot) && (!statSync(snapshot).isDirectory() || readdirSync(snapshot).length > 0)) {
    throw new Error(`Snapshot path is already in use (a file, or a directory holding files): ${portable(snapshot)}; name a new one with --snapshot`);
  }
  const inventory = resolve(snapshot, inventoryName);
  const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  const manifest = files.map(file => {
    const destination = resolve(snapshot, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(resolve(repo, file), destination);
    const digest = sha256(destination);
    if (digest !== sha256(resolve(repo, file))) throw new Error(`Snapshot copy differs from its source: ${file}`);
    return `| ${cell(file)} | ${statSync(destination).size} | ${digest} |`;
  });
  mkdirSync(snapshot, { recursive: true });
  writeFileSync(inventory, [
    '# Restart inventory', '',
    `Old main: ${oldTip}, archived as ${archive}; the carried files live ${snapshotOnly ? 'only in this snapshot' : 'in this snapshot and in the archive branch\'s ledger commit'}.`,
    'Every store the checkout ignored when the restart was prepared, and what the restart did with it.', '',
    '| Store | Disposition | Files | Reason |', '| --- | --- | --- | --- |',
    ...rows.map(row => `| ${cell(row.store)} | ${row.disposition} | ${row.files} | ${cell(row.reason)} |`), '',
    '## Carried files', '',
    '| File | Bytes | sha256 |', '| --- | --- | --- |',
    ...manifest, '',
  ].join('\n'));
  console.error(`PASS: snapshotted ${files.length} ignored ledger file(s) and ${inventoryName} to ${portable(snapshot)}${snapshotOnly ? '; the snapshot is their only address' : ''}`);

  let readback = `${snapshot}-readback`;
  for (let suffix = 1; existsSync(readback); suffix++) readback = `${snapshot}-readback-${suffix}`;
  const cloneSource = existsSync(resolve(repo, url)) ? portable(realpathSync(resolve(repo, url))) : url;
  const pathQuote = path => quote(portable(path));
  const inRepo = file => pathQuote(resolve(repo, file));
  const restore = () => files.flatMap(file => [`mkdir -p ${pathQuote(dirname(resolve(repo, file)))}`, `cp ${pathQuote(resolve(snapshot, file))} ${inRepo(file)}`]);
  const lines = ['set -eu', `cd ${pathQuote(repo)}`];
  const human = action => lines.push({ action });
  // The block copies the snapshot over each carried file, so it first stops on one edited since the snapshot.
  if (!snapshotOnly) {
    lines.push(...files.map(file => `cmp -s ${pathQuote(resolve(snapshot, file))} ${inRepo(file)} || { echo ${quote(`changed since the snapshot: ${file}; rerun the script for a new snapshot`)} >&2; exit 1; }`));
  }
  if (snapshotOnly) {
    lines.push(`git branch ${quote(archive)} ${quote(oldTip)}`);
  } else {
    lines.push(`git switch -c ${quote(archive)} ${quote(oldTip)}`, ...restore(),
      `cp ${pathQuote(inventory)} ${inRepo(inventoryName)}`,
      `git add -f -- ${[...files, inventoryName].map(inRepo).join(' ')}`,
      'git diff --cached --stat');
    human('commit');
    lines.push(`git commit -m ${quote(archiveMessage)}`);
  }
  human('push');
  lines.push(`git push ${quote(remote)} ${quote(`refs/heads/${archive}:refs/heads/${archive}`)}`);
  if (branchMode) {
    // Leaving the archive commit removes the ledgers it tracks from the checkout; copy them back at once.
    lines.push('git switch --detach --quiet',
      `git update-ref -m ${quote(`restart: main to ${options['prepared-branch']}`)} refs/heads/main ${preparedTip} ${oldTip}`,
      'git switch main', ...(snapshotOnly ? [] : restore()));
  } else {
    // The ledgers come back before the guard, so a stop leaves them in the checkout and the guard sees them too.
    lines.push(`git switch --orphan ${quote(restart)}`, `cp -R ${pathQuote(`${prepared}/.`)} .`, ...(snapshotOnly ? [] : restore()), 'git add --all',
      `test -z "$(git ls-files -- ${guarded.map(inRepo).join(' ')})"`);
    human('commit');
    lines.push(`git commit -m ${quote(restartMessage)}`, 'git branch -M main');
  }
  human('push');
  lines.push(`git push --force-with-lease=refs/heads/main:${oldTip} ${quote(remote)} main`,
    `git clone --branch main -- ${quote(cloneSource)} ${pathQuote(readback)}`, `cd ${pathQuote(readback)}`, `git checkout ${quote(archive)}`);
  if (snapshotOnly) {
    lines.push(`test "$(git rev-parse HEAD)" = ${oldTip}`, ...[...files, inventoryName].map(file => `test -f ${pathQuote(resolve(snapshot, file))}`));
  } else {
    lines.push(...[...files, inventoryName].map(file => `cat ${pathQuote(resolve(readback, file))}`));
  }
  lines.push(...(branchMode
    ? ['git rev-parse main', `test "$(git rev-parse main)" = ${preparedTip}`]
    : ['git rev-list --count main', 'test "$(git rev-list --count main)" = 1']));
  const total = lines.filter(line => typeof line !== 'string').length;
  let number = 0;
  console.log(lines.map(line => typeof line === 'string' ? line
    : `# STOP: human action ${++number} of ${total}; the skill does not execute this ${line.action}.`).join('\n'));
} catch (error) {
  console.error(`FAIL: ${error.message.replace(/[\r\n]+/g, ' ')}`);
  process.exitCode = 2;
}
