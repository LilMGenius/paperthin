#!/usr/bin/env node
// Rebuild a linear commit range without moving a ref: rewrite messages, place a late commit at the time its work was
// done, drop a commit, fold fixups into the commit they fix, or split a commit by paths, keeping every other commit's own
// diff, author, committer and both raw dates; then plan the moves of every ref the rebuild leaves on old ids. git does the
// work (commit-tree builds each commit, merge-tree --write-tree replays a diff onto a new parent, for-each-ref --contains
// finds the refs, %G? reads a signature); this file orders the calls and checks each result. The caller moves the refs
// afterwards, once verify passes.
// Usage: node rebuild.mjs messages --repo <path> --base <commit> [--tip <commit>] --messages <dir>
//        node rebuild.mjs place --repo <path> --base <commit> [--tip <commit>] --late <commit> --date "<unix-seconds> <+zone>"
//        node rebuild.mjs drop --repo <path> --base <commit> [--tip <commit>] --drop <sha>... [--messages <dir>]
//        node rebuild.mjs fold --repo <path> --base <commit> [--tip <commit>] --into <sha> --fold <sha>... [--messages <dir>]
//        node rebuild.mjs split --repo <path> --base <commit> [--tip <commit>] --at <sha> --path <path>... --message <file> [--messages <dir>]
//        node rebuild.mjs refs --repo <path> --map <file>... [--remote <name>] [--keep <ref>...] [--cites <file>...]
//        node rebuild.mjs verify --repo <path> --old <tip> --new <tip> [--placed <new-sha>...] [--dropped <old-sha>...] [--folded <old-sha>...] [--split <new-sha>...] [--tags] [--refs] [--keep <ref>...] [--tag <name>:<old-id>...]
// Exit codes: 0 done or passed; 1 failed (a git call, a conflict, or a named verify failure); 2 usage or refused input.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = [
  'usage: node rebuild.mjs messages --repo <path> --base <commit> [--tip <commit>] --messages <dir>',
  '       node rebuild.mjs place --repo <path> --base <commit> [--tip <commit>] --late <commit> --date "<unix-seconds> <+zone>"',
  '       node rebuild.mjs drop --repo <path> --base <commit> [--tip <commit>] --drop <sha>... [--messages <dir>]',
  '       node rebuild.mjs fold --repo <path> --base <commit> [--tip <commit>] --into <sha> --fold <sha>... [--messages <dir>]',
  '       node rebuild.mjs split --repo <path> --base <commit> [--tip <commit>] --at <sha> --path <path>... --message <file> [--messages <dir>]',
  '       node rebuild.mjs refs --repo <path> --map <file>... [--remote <name>] [--keep <ref>...] [--cites <file>...]',
  '       node rebuild.mjs verify --repo <path> --old <tip> --new <tip> [--placed <new-sha>...] [--dropped <old-sha>...] [--folded <old-sha>...] [--split <new-sha>...] [--tags] [--refs] [--keep <ref>...] [--tag <name>:<old-id>...]',
].join('\n');

export class Refusal extends Error {}
export class Failure extends Error {}
export class CommandError extends Error {
  constructor(args, stderr, stdout) {
    super('git ' + args.join(' ') + ': ' + ((stderr || stdout).trim().split('\n')[0] || 'failed'));
  }
}

export function gitIn(repo) {
  return (args, { env, input, raw = false } = {}) => {
    try {
      const out = execFileSync('git', args, { cwd: repo, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1 << 26, env: env ? { ...process.env, ...env } : process.env });
      return raw ? out : out.trim();
    } catch (error) {
      if (error && typeof error === 'object' && 'status' in error) throw new CommandError(args, String(error.stderr ?? ''), String(error.stdout ?? ''));
      throw error;
    }
  };
}

const FIELDS = ['an', 'ae', 'ad', 'cn', 'ce', 'cd'];
const ENV = { an: 'GIT_AUTHOR_NAME', ae: 'GIT_AUTHOR_EMAIL', ad: 'GIT_AUTHOR_DATE', cn: 'GIT_COMMITTER_NAME', ce: 'GIT_COMMITTER_EMAIL', cd: 'GIT_COMMITTER_DATE' };
const DATE = /^(\d+) ([+-]\d{4})$/;
const seconds = (raw) => Number(raw.split(' ')[0]);

// One commit as the rebuild needs it: the six identity and date fields (raw dates), tree, parents, the exact message and
// whether it carries a signature.
export function readCommit(git, sha) {
  const [an, ae, ad, cn, ce, cd, tree, parents] = git(['log', '-1', '--date=raw', '--format=%an%x00%ae%x00%ad%x00%cn%x00%ce%x00%cd%x00%T%x00%P', sha]).split('\0');
  const body = git(['cat-file', 'commit', sha], { raw: true });
  const split = body.indexOf('\n\n');
  const header = split < 0 ? body : body.slice(0, split);
  const encoding = /^encoding (.+)$/m.exec(header);
  if (encoding && !/^utf-?8$/i.test(encoding[1].trim())) throw new Refusal(sha + ' carries a ' + encoding[1] + ' message encoding that a rebuild would rewrite as UTF-8');
  return { sha, an, ae, ad, cn, ce, cd, tree, parents: parents ? parents.split(' ') : [], message: split < 0 ? '' : body.slice(split + 2), signed: /^gpgsig(-sha256)? /m.test(header) };
}

const config = (git, key) => {
  try {
    return git(['config', '--get', key]);
  } catch (error) {
    if (error instanceof CommandError) return '';
    throw error;
  }
};
const resolve = (git, rev, flag) => {
  try {
    return git(['rev-parse', '--verify', '--quiet', rev + '^{commit}']);
  } catch (error) {
    if (error instanceof CommandError) throw new Refusal(flag + ' ' + rev + ' is not a commit');
    throw error;
  }
};

// The checked-out branch's full name, or '' when HEAD is detached.
const checkedOut = (git) => {
  try {
    return git(['symbolic-ref', '-q', 'HEAD']);
  } catch (error) {
    if (error instanceof CommandError) return '';
    throw error;
  }
};

// base..tip oldest first, refusing anything but one straight line from base. The tip is --tip when given (the new tip an
// earlier run printed, so a second mode builds on the first without a ref move), else HEAD, which must be a branch: a
// detached HEAD leaves no branch for the ref moves to follow.
export function linearRange(git, base, tip) {
  const baseSha = resolve(git, base, '--base');
  if (!tip && !checkedOut(git)) throw new Refusal('HEAD is detached, so no branch would follow the rewrite: check out the branch to rewrite');
  const head = tip ?? 'HEAD';
  const tipSha = resolve(git, head, tip ? '--tip' : 'HEAD');
  try {
    git(['merge-base', '--is-ancestor', baseSha, tipSha]);
  } catch (error) {
    if (error instanceof CommandError) throw new Refusal('--base ' + base + ' is not an ancestor of ' + head);
    throw error;
  }
  const label = base + '..' + head;
  const lines = git(['rev-list', '--reverse', '--parents', baseSha + '..' + tipSha]).split('\n').filter(Boolean);
  if (!lines.length) throw new Refusal(label + ' is empty');
  const merges = lines.filter((entry) => entry.split(' ').length > 2).map((entry) => entry.split(' ')[0]);
  if (merges.length) throw new Refusal('merge commits in range, so the history is not linear: ' + merges.join(', '));
  return { base: baseSha, tip: tipSha, label, commits: lines.map((entry) => readCommit(git, entry.split(' ')[0])) };
}

// A commit id as a message or a record writes it: 7 to 64 lowercase hex digits standing alone.
const CITED = /(?<![0-9A-Za-z])[0-9a-f]{7,64}(?![0-9A-Za-z])/g;
// A token of digits alone may be a number (a timestamp, a count) that happens to abbreviate a commit, so it is listed
// for the human and never rewritten.
const DIGITS = /^\d+$/;
// The commit an abbreviated or full id names in this repository, or '' when it names none, more than one, or a commit
// whose id does not start with it (a ref or tag named in hex, or a tag object's id).
function citations(git) {
  const seen = new Map();
  return (token) => {
    if (!seen.has(token)) {
      try {
        const sha = git(['rev-parse', '--verify', '--quiet', token + '^{commit}']);
        seen.set(token, sha.startsWith(token) ? sha : '');
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        seen.set(token, '');
      }
    }
    return seen.get(token);
  };
}

// Whether a message names a subject: quoted, or as a line of its own (a list marker allowed), never inside a longer phrase.
const QUOTES = [['"', '"'], ["'", "'"], ['`', '`'], ['“', '”'], ['‘', '’']];
const namesSubject = (message, subject) => QUOTES.some(([open, close]) => message.includes(open + subject + close))
  || new RegExp('^[ \\t]*(?:[-*+][ \\t]+|\\d+[.)][ \\t]+)?' + subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[ \\t]*$', 'm').test(message);

// Rebuild the plan oldest first on top of base. A commit whose parent and message are unchanged keeps its id, and with it
// any signature its committer made, unless the repository user committed it unsigned and can sign. Any other is re-made
// with commit-tree under its own six fields; when its parent's tree moved, merge-tree replays its own diff onto the new
// parent, then the diff of each commit folded into it. -S goes only on commits the repository user committed, and only
// when user.signingkey is set; every other commit gets --no-gpg-sign so commit.gpgsign cannot sign it as ours. In each
// message, an id of a commit this run or known (an earlier run's map) gave a new id is rewritten to the new id at the same
// length, unless it is digits alone, which is listed under ambiguous; an id or the subject of a commit in gone (one that
// left) is listed under mentions for the human to reword.
function rebuild(git, base, plan, { known = {}, gone = new Map() } = {}) {
  const user = config(git, 'user.email');
  const key = config(git, 'user.signingkey');
  const lookup = citations(git);
  const trees = new Map();
  const treeOf = (sha) => {
    if (!trees.has(sha)) trees.set(sha, git(['rev-parse', sha + '^{tree}']));
    return trees.get(sha);
  };
  const replay = (commit, onto, at) => {
    try {
      return git(['merge-tree', '--write-tree', '--merge-base=' + commit.parents[0], onto, commit.sha]).split('\n')[0];
    } catch (error) {
      if (error instanceof CommandError) throw new Failure('replaying ' + commit.sha + ' ' + at + ' conflicts, so its diff does not apply at that point');
      throw error;
    }
  };
  let parent = base;
  let ours = 0;
  let unsigned = 0;
  const map = {};
  const cited = [];
  const mentions = [];
  const ambiguous = [];
  for (const { commit, message: given = commit.message, dates, folds = [], fresh = false } of plan) {
    const oldParent = commit.parents[0];
    const cites = [];
    const unsure = [];
    const named = [];
    const message = given.replace(CITED, (token) => {
      const sha = lookup(token);
      if (gone.has(sha)) named.push({ names: sha, text: token });
      const now = sha && sha !== commit.sha ? map[sha] ?? known[sha] : undefined;
      if (!now || now === sha) return token;
      if (DIGITS.test(token)) {
        unsure.push({ old: token, cites: now.slice(0, token.length) });
        return token;
      }
      cites.push({ old: token, cites: now.slice(0, token.length) });
      return now.slice(0, token.length);
    });
    for (const [sha, subject] of gone) if (subject && namesSubject(message, subject)) named.push({ names: sha, text: subject });
    const mine = Boolean(user) && commit.ce === user;
    if (!fresh && oldParent === parent && message === commit.message && !dates && !folds.length && !(mine && key && !commit.signed)) {
      map[commit.sha] = commit.sha;
      parent = commit.sha;
    } else {
      let tree = treeOf(oldParent) === treeOf(parent) ? commit.tree : replay(commit, parent, 'onto ' + parent);
      for (const fold of folds) tree = replay(fold, tree, 'into ' + commit.sha);
      const fields = dates ? { ...commit, ad: dates, cd: dates } : commit;
      const env = Object.fromEntries(FIELDS.map((field) => [ENV[field], field.endsWith('d') ? '@' + fields[field] : fields[field]]));
      if (mine) ours += 1;
      if (mine && !key) unsigned += 1;
      const sign = mine && key ? ['-S'] : ['--no-gpg-sign'];
      parent = git(['commit-tree', tree, '-p', parent, ...sign, '-F', '-'], { env, input: message });
      trees.set(parent, tree);
      map[commit.sha] = parent;
    }
    cited.push(...cites.map((entry) => ({ commit: commit.sha, new: parent, ...entry })));
    ambiguous.push(...unsure.map((entry) => ({ commit: commit.sha, new: parent, ...entry })));
    mentions.push(...named.map((entry) => ({ commit: commit.sha, new: parent, ...entry })));
  }
  return { map, tip: parent, cited, ambiguous, mentions, signing: !ours ? 'not needed' : unsigned ? 'unavailable: user.signingkey is unset, so ' + unsigned + ' commit(s) you committed were left unsigned' : 'signed' };
}

// The subject of each commit that left, as mentions match it: one word, or one a kept commit shares (the original a
// dropped duplicate repeats), names nothing and is blank.
const subjectOf = (commit) => commit.message.split('\n')[0].trim();
const subjects = (left, kept) => {
  const shared = new Set(kept.map(subjectOf));
  return new Map(left.map((commit) => [commit.sha, /\s/.test(subjectOf(commit)) && !shared.has(subjectOf(commit)) ? subjectOf(commit) : '']));
};

// The new message of each commit a <dir>/<full-sha>.txt file names; a file naming any other commit is refused.
function readMessages(dir, kept, range) {
  if (!dir) return {};
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Refusal('--messages ' + dir + ' is not a directory');
  const names = readdirSync(dir).filter((name) => /^[0-9a-f]{40,64}\.txt$/.test(name));
  const stray = names.filter((name) => !kept.has(name.slice(0, -4)));
  if (stray.length) throw new Refusal('message files name commits outside ' + range.label + ' or leaving it: ' + stray.join(', '));
  return Object.fromEntries(names.map((name) => [name.slice(0, -4), readFileSync(join(dir, name), 'utf8')]));
}

const output = (range, result, extra = {}) => ({ base: range.base, old: range.tip, new: result.tip, map: result.map, ...extra, cited: result.cited, ambiguous: result.ambiguous, mentions: result.mentions, signing: result.signing });

export function messages(git, { base, tip, messages: dir }) {
  const range = linearRange(git, base, tip);
  const texts = readMessages(dir, new Set(range.commits.map((commit) => commit.sha)), range);
  return output(range, rebuild(git, range.base, range.commits.map((commit) => ({ commit, message: texts[commit.sha] }))));
}

export function place(git, { base, tip, late, date }) {
  if (!DATE.test(date)) throw new Refusal('--date must be "<unix-seconds> <+zone>", such as "1767225600 +0900"');
  const range = linearRange(git, base, tip);
  const lateSha = resolve(git, late, '--late');
  const index = range.commits.findIndex((commit) => commit.sha === lateSha);
  if (index < 0) throw new Refusal('--late ' + late + ' is not in ' + range.label);
  const when = seconds(date);
  if (seconds(readCommit(git, range.base).cd) > when) throw new Refusal('--date falls before the committer date of --base, so pass an earlier --base');
  const others = range.commits.filter((_, i) => i !== index);
  let at = -1;
  others.forEach((commit, i) => {
    if (seconds(commit.cd) <= when) at = i;
  });
  const plan = [...others.slice(0, at + 1).map((commit) => ({ commit })), { commit: range.commits[index], dates: date }, ...others.slice(at + 1).map((commit) => ({ commit }))];
  const result = rebuild(git, range.base, plan);
  return output(range, result, { placed: [result.map[lateSha]] });
}

// A rejected or duplicate commit leaves history, and every later commit is rebuilt on the tree its own diff makes without
// it. A kept message that still names a dropped commit, by id or subject, is listed under mentions, and a message file
// rewrites it in the same rebuild.
export function drop(git, { base, tip, drop: revs, messages: dir }) {
  const range = linearRange(git, base, tip);
  const shas = new Set(revs.map((rev) => resolve(git, rev, '--drop')));
  const missing = [...shas].filter((sha) => !range.commits.some((commit) => commit.sha === sha));
  if (missing.length) throw new Refusal('--drop names commits outside ' + range.label + ': ' + missing.join(', '));
  const kept = range.commits.filter((commit) => !shas.has(commit.sha));
  const texts = readMessages(dir, new Set(kept.map((commit) => commit.sha)), range);
  const gone = subjects(range.commits.filter((commit) => shas.has(commit.sha)), kept);
  return output(range, rebuild(git, range.base, kept.map((commit) => ({ commit, message: texts[commit.sha] })), { gone }), { dropped: [...shas] });
}

// One commit becomes two: the first takes its diff at the named paths under a new message, the second the rest under its
// own message or a message file's; both keep its six fields, and every later commit is rebuilt on its own diff. The first
// is made from a commit that applies only the named paths to the old parent, so that a moved parent replays it like any
// other diff, and the rest replays from there.
export function split(git, { base, tip, at, path: paths, message: file, messages: dir }) {
  const range = linearRange(git, base, tip);
  const target = resolve(git, at, '--at');
  const commit = range.commits.find((candidate) => candidate.sha === target);
  if (!commit) throw new Refusal('--at ' + at + ' is not in ' + range.label);
  if (!existsSync(file) || !statSync(file).isFile()) throw new Refusal('--message ' + file + ' is not a file');
  const texts = readMessages(dir, new Set(range.commits.map((candidate) => candidate.sha)), range);
  const idle = paths.filter((path) => !git(['diff-tree', '-r', '--name-only', '--no-commit-id', commit.parents[0], commit.sha, '--', path]));
  if (idle.length) throw new Refusal('--path names what ' + commit.sha + ' does not change: ' + idle.join(', '));
  const changes = git(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', commit.parents[0], commit.sha, '--', ...paths], { raw: true }).split('\0').filter(Boolean);
  const index = mkdtempSync(join(tmpdir(), 're0-git-index-'));
  let tree;
  try {
    const env = { GIT_INDEX_FILE: join(index, 'index') };
    git(['read-tree', commit.parents[0]], { env });
    let entries = '';
    for (let i = 0; i < changes.length; i += 2) {
      const [, mode, , sha, status] = changes[i].split(' ');
      entries += (status === 'D' ? '0 ' + '0'.repeat(sha.length) : mode + ' ' + sha) + '\t' + changes[i + 1] + '\0';
    }
    git(['update-index', '-z', '--index-info'], { env, input: entries });
    tree = git(['write-tree'], { env });
  } finally {
    rmSync(index, { recursive: true, force: true });
  }
  if (tree === commit.tree) throw new Refusal('--path names every change ' + commit.sha + ' makes, so the rest would be empty');
  const env = Object.fromEntries(FIELDS.map((field) => [ENV[field], field.endsWith('d') ? '@' + commit[field] : commit[field]]));
  const part = readCommit(git, git(['commit-tree', tree, '-p', commit.parents[0], '--no-gpg-sign', '-F', '-'], { env, input: readFileSync(file, 'utf8') }));
  const plan = range.commits.flatMap((candidate) => candidate === commit
    ? [{ commit: part, fresh: true }, { commit: { ...commit, parents: [part.sha] }, message: texts[commit.sha], fresh: true }]
    : [{ commit: candidate, message: texts[candidate.sha] }]);
  const result = rebuild(git, range.base, plan);
  const first = result.map[part.sha];
  delete result.map[part.sha];
  return output(range, result, { first });
}

// Fixup commits leave history and their diffs join the commit they fold into, which keeps its place and its six fields;
// every later commit is rebuilt on the tree its own diff makes there. The kept commit's committer is named for every
// folded diff, so a commit someone else committed takes only diffs that committer committed. Folded authors other than
// the kept one's are listed, never written: whether one earns a co-author trailer is the message's call.
export function fold(git, { base, tip, into, fold: revs, messages: dir }) {
  const range = linearRange(git, base, tip);
  const inRange = (sha) => range.commits.some((commit) => commit.sha === sha);
  const target = resolve(git, into, '--into');
  if (!inRange(target)) throw new Refusal('--into ' + into + ' is not in ' + range.label);
  const folds = new Set(revs.map((rev) => resolve(git, rev, '--fold')));
  if (folds.has(target)) throw new Refusal('--fold names --into ' + into + ', and a commit cannot fold into itself');
  const missing = [...folds].filter((sha) => !inRange(sha));
  if (missing.length) throw new Refusal('--fold names commits outside ' + range.label + ': ' + missing.join(', '));
  const owner = range.commits.find((commit) => commit.sha === target);
  const folded = range.commits.filter((commit) => folds.has(commit.sha));
  const foreign = owner.ce !== config(git, 'user.email') ? folded.filter((commit) => commit.ce !== owner.ce).map((commit) => commit.sha) : [];
  if (foreign.length) throw new Refusal('--into ' + into + ' was committed by ' + owner.ce + ', who would be named for diffs another committer made: ' + foreign.join(', '));
  const kept = range.commits.filter((commit) => !folds.has(commit.sha));
  const texts = readMessages(dir, new Set(kept.map((commit) => commit.sha)), range);
  const plan = kept.map((commit) => ({ commit, message: texts[commit.sha], ...(commit.sha === target ? { folds: folded } : {}) }));
  const result = rebuild(git, range.base, plan, { gone: subjects(folded, kept) });
  const authors = [...new Set(folded.filter((commit) => commit.ae !== owner.ae).map((commit) => commit.an + ' <' + commit.ae + '>'))];
  return output(range, result, { into: result.map[target], folded: folded.map((commit) => commit.sha), authors });
}

const identity = (commit) => FIELDS.map((field) => commit[field]).join(' ');

export function verify(git, { old, new: tip, placed = [], dropped = [], folded = [], split = [], tags = false, refs = false, keep = [], tag = [] }) {
  const oldSha = resolve(git, old, '--old');
  const newSha = resolve(git, tip, '--new');
  const base = git(['merge-base', oldSha, newSha]);
  const range = (tip) => git(['rev-list', '--reverse', base + '..' + tip]).split('\n').filter(Boolean).map((sha) => readCommit(git, sha));
  const before = range(oldSha);
  const after = range(newSha);
  const placedCommits = placed.map((rev) => {
    const sha = resolve(git, rev, '--placed');
    const commit = after.find((candidate) => candidate.sha === sha);
    if (!commit) throw new Refusal('--placed ' + rev + ' is not in the new range');
    return commit;
  });
  const placedShas = new Set(placedCommits.map((commit) => commit.sha));
  const droppedCommits = dropped.map((rev) => {
    const sha = resolve(git, rev, '--dropped');
    const commit = before.find((candidate) => candidate.sha === sha);
    if (!commit) throw new Refusal('--dropped ' + rev + ' is not in the old range');
    return commit;
  });
  const droppedShas = new Set(droppedCommits.map((commit) => commit.sha));
  // A folded commit's diff stays in the tip's tree, so only its identity line leaves the old range.
  const foldedShas = new Set(folded.map((rev) => {
    const sha = resolve(git, rev, '--folded');
    if (!before.some((candidate) => candidate.sha === sha)) throw new Refusal('--folded ' + rev + ' is not in the old range');
    return sha;
  }));
  // The first half of a split carries the six fields of the commit after it, its other half, and adds no line of its own.
  const splitShas = new Set(split.map((rev) => {
    const sha = resolve(git, rev, '--split');
    if (!after.some((candidate) => candidate.sha === sha)) throw new Refusal('--split ' + rev + ' is not in the new range');
    return sha;
  }));
  const failures = [];
  const checks = {};

  const merges = after.filter((commit) => commit.parents.length > 1).map((commit) => commit.sha);
  checks.merges = merges.length ? 'fail' : 'pass';
  if (merges.length) failures.push('merges: the new range holds merge commits ' + merges.join(', '));

  // A placed commit either moved within the old range (its twin there has the same author and message) or was not in it;
  // only one that was not in it may change the tip's tree, and by exactly its own diff.
  const twins = new Map();
  const added = [];
  for (const commit of placedCommits) {
    const twin = before.find((candidate) => !twins.has(candidate.sha) && candidate.an === commit.an && candidate.ae === commit.ae && candidate.message === commit.message);
    if (twin) twins.set(twin.sha, commit.sha);
    else added.push(commit);
  }
  let expected = readCommit(git, oldSha).tree;
  checks.tree = 'pass';
  try {
    for (const commit of added) expected = git(['merge-tree', '--write-tree', '--merge-base=' + commit.parents[0], expected, commit.sha]).split('\n')[0];
    for (const commit of [...droppedCommits].reverse()) expected = git(['merge-tree', '--write-tree', '--merge-base=' + commit.sha, expected, commit.parents[0]]).split('\n')[0];
    if (expected !== readCommit(git, newSha).tree) checks.tree = 'fail';
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    checks.tree = 'fail';
  }
  if (checks.tree === 'fail') failures.push('tree: the new tip differs from the old tip by more than the placed and dropped commits\' own diffs');

  const oldKept = before.filter((commit) => !twins.has(commit.sha) && !droppedShas.has(commit.sha) && !foldedShas.has(commit.sha));
  const newKept = after.filter((commit) => !placedShas.has(commit.sha) && !splitShas.has(commit.sha));
  const first = Array.from({ length: Math.max(oldKept.length, newKept.length) }, (_, i) => i).find((i) => !oldKept[i] || !newKept[i] || identity(oldKept[i]) !== identity(newKept[i]));
  checks.identity = first === undefined ? 'pass' : 'fail';
  if (first !== undefined) failures.push('identity: the "%an %ae %ad %cn %ce %cd" line of ' + (oldKept[first]?.sha ?? '(no old commit)') + ' changed from "' + (oldKept[first] ? identity(oldKept[first]) : '(none)') + '" to "' + (newKept[first] ? identity(newKept[first]) : '(none)') + '"');
  checks.split = splitShas.size ? 'pass' : 'not needed';
  for (const sha of splitShas) {
    const at = after.findIndex((commit) => commit.sha === sha);
    if (after[at + 1] && identity(after[at + 1]) === identity(after[at])) continue;
    checks.split = 'fail';
    failures.push('split: ' + sha + ' does not carry the six fields of the commit after it');
  }

  checks.placed = placedCommits.length ? 'pass' : 'not needed';
  for (const commit of placedCommits) {
    const parent = readCommit(git, commit.parents[0]);
    const problems = [];
    if (commit.ad !== commit.cd) problems.push('placed: ' + commit.sha + ' has author date ' + commit.ad + ' and committer date ' + commit.cd + ' where one time belongs');
    if (seconds(commit.cd) < seconds(parent.cd)) problems.push('placed: ' + commit.sha + ' is dated before its parent\'s committer date ' + parent.cd);
    if (problems.length) checks.placed = 'fail';
    failures.push(...problems);
  }

  const user = config(git, 'user.email');
  const key = config(git, 'user.signingkey');
  const own = user ? after.filter((commit) => commit.ce === user) : [];
  const unsigned = own.filter((commit) => git(['log', '-1', '--format=%G?', commit.sha]) !== 'G').map((commit) => commit.sha);
  checks.signing = !own.length ? 'not needed' : !unsigned.length ? 'pass' : key ? 'fail' : 'unavailable';
  if (checks.signing === 'fail') failures.push('signing: commits ' + user + ' committed are not signed G: ' + unsigned.join(', '));
  if (checks.signing === 'unavailable') failures.push('signing: user.signingkey is unset, so commits ' + user + ' committed are unsigned: ' + unsigned.join(', '));

  // Old range to new range, one kept commit to the next in order and each moved placed commit to its twin, for the tags.
  const next = new Map(twins);
  oldKept.forEach((commit, i) => newKept[i] && next.set(commit.sha, newKept[i].sha));
  const gone = new Set([...droppedShas, ...foldedShas]);
  const kept = new Set(keep);
  const { left, problems } = tags || refs || tag.length ? checkTags(git, { user, key, tag, before, next, gone, kept }) : { problems: [] };
  checks.tags = left ? (problems.length ? 'fail' : 'pass') : 'not needed';
  failures.push(...problems);
  // Every other ref outside refs/remotes, which a push moves, must have left the old line, but the ones the human keeps.
  const held = refs ? checkRefs(git, { before, next, gone, kept }) : [];
  checks.refs = refs ? (held.length ? 'fail' : 'pass') : 'not needed';
  failures.push(...held.map((entry) => 'refs: ' + entry.ref + ' still holds ' + entry.commit + ', which has a new id or left'));
  const notes = refs ? checkNotes(git, { before, next, kept }) : [];
  checks.notes = refs ? (notes.length ? 'fail' : 'pass') : 'not needed';
  failures.push(...notes);
  return { ok: failures.length === 0, base, old: oldSha, new: newSha, checks, failures, ...(checks.signing === 'unavailable' ? { unsigned } : {}), ...(left ? { left } : {}), ...(refs ? { kept: [...kept] } : {}) };
}

// A tag on a commit of the old range is checkTags's; one beyond it, on a commit a ref carried, is checked here with
// every other ref.
function checkRefs(git, { before, next, gone, kept }) {
  const moved = before.find((commit) => gone.has(commit.sha) || next.get(commit.sha) !== commit.sha);
  if (!moved) return [];
  const inOld = new Set(before.map((commit) => commit.sha));
  return git(['for-each-ref', '--contains', moved.sha, '--format=%(refname)%00%(objectname)%00%(*objectname)']).split('\n').filter(Boolean)
    .map((line) => line.split('\0'))
    .filter(([ref, id, peeled]) => !ref.startsWith('refs/remotes/') && !kept.has(ref) && !(ref.startsWith('refs/tags/') && inOld.has(peeled || id)))
    .map(([ref]) => ({ ref, commit: moved.sha }));
}

// No notes ref outside --keep may still hold a note on an old commit that has a new id; a note on a commit that left is
// refs's to list under left.
function checkNotes(git, { before, next, kept }) {
  const inOld = new Set(before.map((commit) => commit.sha));
  const problems = [];
  for (const ref of git(['for-each-ref', '--format=%(refname)', 'refs/notes']).split('\n').filter(Boolean)) {
    if (kept.has(ref)) continue;
    for (const line of git(['notes', '--ref', ref, 'list']).split('\n').filter(Boolean)) {
      const annotated = line.split(' ')[1];
      const now = next.get(annotated);
      if (inOld.has(annotated) && now && now !== annotated) problems.push('notes: ' + ref + ' still holds a note on ' + annotated + ', whose new id is ' + now);
    }
  }
  return problems;
}

// A tag object as header lines and message, any signature block after the message set aside.
function readTag(git, id) {
  const text = git(['cat-file', 'tag', id], { raw: true });
  const split = text.indexOf('\n\n');
  const header = (split < 0 ? text : text.slice(0, split)).split('\n').filter(Boolean);
  const rest = split < 0 ? '' : text.slice(split + 2);
  const signature = /^-----BEGIN [A-Z ]+-----$/m.exec(rest);
  return { header, message: signature ? rest.slice(0, signature.index) : rest, signed: Boolean(signature) };
}

// Run once the tags moved. No tag may still name an old id that has a new one; a tag on a dropped or folded commit has no
// new id to follow and is listed under left for the human. Each --tag <name>:<old-id> is a tag as it stood before the
// move: it keeps its kind, resolves to its commit's new id, and an annotated one keeps every header line but its object
// and its message byte for byte, signed where the repository user is its tagger and unsigned elsewhere.
function checkTags(git, { user, key, tag, before, next, gone, kept }) {
  const left = [];
  const problems = [];
  const inOld = new Set(before.map((commit) => commit.sha));
  for (const line of git(['for-each-ref', '--format=%(refname:strip=2)%00%(objectname)%00%(*objectname)', 'refs/tags']).split('\n').filter(Boolean)) {
    const [name, id, peeled] = line.split('\0');
    const commit = peeled || id;
    if (kept.has('refs/tags/' + name)) continue;
    if (gone.has(commit)) left.push({ tag: name, commit });
    else if (inOld.has(commit) && next.get(commit) !== commit) problems.push('tags: ' + name + ' still points at ' + commit + ', whose new id is ' + next.get(commit));
  }
  for (const entry of tag) {
    const at = entry.indexOf(':');
    if (at < 1) throw new Refusal('--tag takes <name>:<old-id>, not ' + entry);
    const name = entry.slice(0, at);
    let old;
    let now;
    try {
      old = git(['rev-parse', '--verify', '--quiet', entry.slice(at + 1) + '^{object}']);
    } catch (error) {
      if (error instanceof CommandError) throw new Refusal('--tag ' + entry + ' names no object');
      throw error;
    }
    try {
      now = git(['rev-parse', '--verify', '--quiet', 'refs/tags/' + name]);
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      problems.push('tags: ' + name + ' no longer exists');
      continue;
    }
    const kind = git(['cat-file', '-t', old]);
    if (git(['cat-file', '-t', now]) !== kind) {
      problems.push('tags: ' + name + ' was a ' + (kind === 'tag' ? 'annotated' : 'lightweight') + ' tag and is not any more');
      continue;
    }
    const oldCommit = git(['rev-parse', old + '^{commit}']);
    const expected = inOld.has(oldCommit) ? next.get(oldCommit) : oldCommit;
    const commit = git(['rev-parse', now + '^{commit}']);
    if (expected && commit !== expected) problems.push('tags: ' + name + ' resolves to ' + commit + ' where its commit\'s new id is ' + expected);
    if (kind !== 'tag') continue;
    const was = readTag(git, old);
    const is = readTag(git, now);
    const rest = (header) => header.filter((field) => !field.startsWith('object ')).join('\n');
    if (rest(was.header) !== rest(is.header)) problems.push('tags: ' + name + ' changed a header line other than its object');
    if (was.message !== is.message) problems.push('tags: ' + name + ' changed its message');
    const ours = Boolean(user) && /<([^>]*)>/.exec(is.header.find((field) => field.startsWith('tagger ')) ?? '')?.[1] === user;
    if (ours && !key) problems.push('tags: ' + name + ' is tagged by ' + user + ' and user.signingkey is unset, so it cannot be signed');
    else if (ours) {
      try {
        git(['verify-tag', now]);
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        problems.push('tags: ' + name + ' is tagged by ' + user + ' and carries no good signature');
      }
    } else if (is.signed) problems.push('tags: ' + name + ' is someone else\'s and carries a signature, which would claim it');
  }
  return { left, problems };
}

// The ref moves a rebuild's map implies, planned without moving any ref. The map is the JSON a mode printed, or the same
// shape from another tool that rewrote history: map holds old -> new ids, a null new id or a dropped or folded list names
// a commit that left. Several maps, one per run of a chain whose later runs built on the earlier ones' tips (--tip), are
// followed in order, so each old id takes the id the last run gave it. Every ref outside refs/remotes that contains a
// commit the maps moved or took out is found with for-each-ref --contains, fewest commits first so a shorter line is
// carried before a longer one that holds it:
// - one on a moved commit takes its new id: the checked-out branch under checkout, the user's annotated tag under sign
//   (git tag -s, as only the tagger can sign), another tagger's annotated tag remade by mktag, the rest as update-ref
//   lines in stdin, each line holding the old id so the transaction refuses a ref that moved since;
// - one with commits of its own on top is carried: those commits are rebuilt onto the new id by the rebuild rules;
// - one on or above a commit that left, carrying a merge, checked out in another worktree, or named by --keep, is
//   listed under left or kept for the human.
// Notes on a moved commit get a copy command and then a remove command, so no note stays on the old id. A detached HEAD on
// the old line is listed under left, since no branch moves it. With --remote, ls-remote reads what the remote holds now:
// a ref it holds at the old id gets a push leased on that id, and a branch that took commits after the local old tip has
// them carried onto the new tip, which the local ref then takes, leased on what the remote holds. --cites lists each line
// of a record file that cites an old id, with the new id at the same length, or null for a commit that left; a citation
// of digits alone goes under ambiguous instead. cleanup names the folder the sign messages were written to.
export function refs(git, { map: files, remote, keep = [], cites = [] }) {
  // One old id to its id after every map in order, null once a map took it out.
  const chain = new Map();
  for (const file of files) {
    let input;
    try {
      input = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new Refusal('--map ' + file + ' is not a readable JSON file');
    }
    if (!input || typeof input.map !== 'object' || input.map === null) throw new Refusal('--map ' + file + ' holds no map of old to new ids');
    const step = new Map();
    for (const [old, now] of Object.entries(input.map)) step.set(resolve(git, old, '--map'), now == null ? null : resolve(git, now, '--map'));
    for (const old of [...(input.dropped ?? []), ...(input.folded ?? [])]) step.set(resolve(git, old, '--map'), null);
    const followed = new Set();
    for (const [old, now] of chain) {
      if (!now || !step.has(now)) continue;
      chain.set(old, step.get(now));
      followed.add(now);
    }
    for (const [old, now] of step) if (!followed.has(old) && !chain.has(old)) chain.set(old, now);
  }
  const moved = new Map();
  const gone = new Set();
  const named = new Set(chain.keys());
  for (const [old, now] of chain) {
    if (now === null) gone.add(old);
    else if (now !== old) moved.set(old, now);
  }
  const plan = { checkout: null, stdin: '', sign: [], notes: [], push: [], carried: [], left: [], kept: [], cites: [], ambiguous: [], cleanup: [] };
  const touched = [...moved.keys(), ...gone];
  const user = config(git, 'user.email');
  const lookup = citations(git);
  const leave = (ref, commit, reason) => plan.left.push({ ref, commit, reason });
  const ancestor = (older, newer) => {
    try {
      git(['merge-base', '--is-ancestor', older, newer]);
      return true;
    } catch (error) {
      if (error instanceof CommandError) return false;
      throw error;
    }
  };

  // Commits a ref holds beyond every old id the map names (and every one carried so far), oldest first, when they form
  // one line on a single named commit; otherwise the reason they cannot be carried.
  const beyond = (tip) => {
    const lines = git(['rev-list', '--reverse', '--parents', '--stdin'], { input: [tip, ...[...named].map((sha) => '^' + sha)].join('\n') + '\n' }).split('\n').filter(Boolean).map((line) => line.split(' '));
    if (lines.some((line) => line.length !== 2)) return { reason: 'it carries a merge or a root commit, which a linear carry cannot rebuild' };
    if (lines.some((line, i) => i > 0 && line[1] !== lines[i - 1][0])) return { reason: 'its own commits do not form one line' };
    return { onto: lines.length ? lines[0][1] : tip, commits: lines.map((line) => line[0]) };
  };
  const carry = (ref, onto, commits) => {
    const result = rebuild(git, onto, commits.map((sha) => ({ commit: readCommit(git, sha) })), { known: Object.fromEntries(moved), gone: new Map([...gone].map((sha) => [sha, ''])) });
    for (const [old, now] of Object.entries(result.map)) {
      moved.set(old, now);
      named.add(old);
    }
    plan.carried.push({ ref, onto, map: result.map, cited: result.cited, ambiguous: result.ambiguous, mentions: result.mentions });
    return result.tip;
  };

  const current = checkedOut(git);
  const elsewhere = new Set(git(['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('branch ')).map((line) => line.slice(7)).filter((ref) => ref !== current));
  const found = new Map();
  for (let i = 0; i < touched.length; i += 200) {
    const contains = touched.slice(i, i + 200).flatMap((sha) => ['--contains', sha]);
    for (const line of git(['for-each-ref', ...contains, '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)']).split('\n').filter(Boolean)) {
      const [ref, id, type, peeled, peeledType] = line.split('\0');
      if (!ref.startsWith('refs/remotes/')) found.set(ref, { ref, id, type, commit: peeled || id, peeledType });
    }
  }
  const order = [...found.values()].map((entry) => ({ ...entry, depth: Number(git(['rev-list', '--count', entry.commit])) })).sort((a, b) => a.depth - b.depth || (a.ref < b.ref ? -1 : 1));
  const planned = new Map();
  const signDir = { path: '' };
  for (const entry of order) {
    const { ref, id, type, commit } = entry;
    if (keep.includes(ref)) {
      plan.kept.push(ref);
      continue;
    }
    if (type === 'tag' && entry.peeledType !== 'commit') {
      leave(ref, commit, 'it tags a tag, so remake it by hand');
      continue;
    }
    if (gone.has(commit)) {
      leave(ref, commit, 'it points at a commit that left, which has no new id');
      continue;
    }
    let now = moved.get(commit);
    if (!now) {
      const line = beyond(commit);
      if (line.reason) {
        leave(ref, commit, line.reason);
        continue;
      }
      if (gone.has(line.onto)) {
        leave(ref, commit, 'its own commits rest on ' + line.onto + ', which left');
        continue;
      }
      if (!moved.has(line.onto)) {
        leave(ref, commit, 'its own commits rest on ' + line.onto + ', which the map keeps unchanged');
        continue;
      }
      now = carry(ref, moved.get(line.onto), line.commits);
    }
    if (type === 'tag') {
      const tag = readTag(git, id);
      const tagger = tag.header.find((field) => field.startsWith('tagger ')) ?? '';
      if (Boolean(user) && /<([^>]*)>/.exec(tagger)?.[1] === user) {
        if (!ref.startsWith('refs/tags/')) {
          leave(ref, commit, 'it is your annotated tag outside refs/tags, which git tag -s cannot remake');
          continue;
        }
        if (!signDir.path) {
          signDir.path = mkdtempSync(join(tmpdir(), 're0-git-tags-'));
          plan.cleanup.push(signDir.path);
        }
        const name = ref.slice('refs/tags/'.length);
        const message = join(signDir.path, plan.sign.length + '.txt');
        writeFileSync(message, tag.message);
        const [taggerName, taggerEmail, taggerDate] = git(['for-each-ref', '--format=%(taggername)%00%(taggeremail:trim)%00@%(taggerdate:raw)', ref]).split('\0');
        plan.sign.push({ tag: name, old: id, commit: now, env: { GIT_COMMITTER_NAME: taggerName, GIT_COMMITTER_EMAIL: taggerEmail, GIT_COMMITTER_DATE: taggerDate }, args: ['tag', '-f', '-s', name, now, '-F', message, '--cleanup=verbatim'] });
        planned.set(ref, { old: id, how: 'sign' });
        continue;
      }
      const text = git(['cat-file', 'tag', id], { raw: true });
      const remade = git(['mktag'], { input: text.replace(/^object [0-9a-f]+$/m, 'object ' + now).replace(/^-----BEGIN [A-Z ]+-----$[\s\S]*/m, '') });
      planned.set(ref, { old: id, new: remade, how: 'update' });
      continue;
    }
    if (ref === current) planned.set(ref, { old: id, new: now, how: 'checkout' });
    else if (elsewhere.has(ref)) leave(ref, commit, 'it is checked out in another worktree');
    else planned.set(ref, { old: id, new: now, how: 'update' });
  }
  if (!current) {
    const head = resolve(git, 'HEAD', 'HEAD');
    if (touched.some((sha) => ancestor(sha, head))) leave('HEAD', head, 'HEAD is detached on the old line, so no branch move brings it along: check out the branch that holds the new tip');
  }

  if (remote) {
    let listing;
    try {
      listing = git(['ls-remote', remote]);
    } catch (error) {
      if (error instanceof CommandError) throw new Failure('reading ' + remote + ' failed, so what it holds now is unknown: ' + error.message);
      throw error;
    }
    for (const line of listing.split('\n').filter(Boolean)) {
      const [id, ref] = line.split('\t');
      if (!/^refs\/(heads|tags)\//.test(ref) || ref.endsWith('^{}')) continue;
      const local = planned.get(ref);
      const where = remote + ' ' + ref;
      if (local && id === local.old) {
        plan.push.push(['push', remote, '--force-with-lease=' + ref + ':' + id, ref + ':' + ref]);
        continue;
      }
      const here = lookup(id);
      if (!local) {
        if (moved.has(here) || gone.has(here)) leave(where, id, 'no local ref follows it to the new line');
        continue;
      }
      if (!here) {
        leave(where, id, 'the remote holds ' + id + ', which is not here: fetch it and run refs again');
        continue;
      }
      if (ref.startsWith('refs/heads/') && ancestor(here, local.old)) {
        plan.push.push(['push', remote, '--force-with-lease=' + ref + ':' + id, ref + ':' + ref]);
        continue;
      }
      const ahead = ref.startsWith('refs/heads/') ? beyond(here) : { reason: 'the remote tag moved since it was read' };
      if (ahead.reason || ahead.onto !== local.old) {
        leave(where, id, ahead.reason ?? 'the remote and the local ref each hold commits the other lacks, so join them by hand');
        continue;
      }
      local.new = carry(where, local.new, ahead.commits);
      plan.push.push(['push', remote, '--force-with-lease=' + ref + ':' + id, ref + ':' + ref]);
    }
  }

  for (const [ref, entry] of planned) {
    if (entry.how === 'checkout') plan.checkout = { ref, old: entry.old, new: entry.new };
    else if (entry.how === 'update') plan.stdin += 'update ' + ref + ' ' + entry.new + ' ' + entry.old + '\n';
  }
  for (const ref of git(['for-each-ref', '--format=%(refname)', 'refs/notes']).split('\n').filter(Boolean)) {
    const annotations = git(['notes', '--ref', ref, 'list']).split('\n').filter(Boolean).map((line) => line.split(' ')[1]);
    if (keep.includes(ref)) {
      if (annotations.some((annotated) => moved.has(annotated) || gone.has(annotated))) plan.kept.push(ref);
      continue;
    }
    for (const annotated of annotations) {
      if (moved.has(annotated)) plan.notes.push(['notes', '--ref', ref, 'copy', annotated, moved.get(annotated)], ['notes', '--ref', ref, 'remove', annotated]);
      else if (gone.has(annotated)) leave(ref, annotated, 'it holds a note on a commit that left');
    }
  }
  for (const path of cites) {
    if (!existsSync(path) || !statSync(path).isFile()) throw new Refusal('--cites ' + path + ' is not a file');
    readFileSync(path, 'utf8').split('\n').forEach((text, i) => {
      for (const [token] of text.matchAll(CITED)) {
        const sha = lookup(token);
        if (!moved.has(sha) && !gone.has(sha)) continue;
        const entry = { file: path, line: i + 1, old: token, new: moved.has(sha) ? moved.get(sha).slice(0, token.length) : null };
        (DIGITS.test(token) ? plan.ambiguous : plan.cites).push(entry);
      }
    });
  }
  return plan;
}

const COMMANDS = { messages, place, drop, fold, split, refs, verify };

export function main(argv) {
  let values;
  let command;
  try {
    ({ values, positionals: [command] } = parseArgs({ args: argv, allowPositionals: true, options: {
      repo: { type: 'string' }, base: { type: 'string' }, tip: { type: 'string' }, messages: { type: 'string' }, late: { type: 'string' }, date: { type: 'string' },
      old: { type: 'string' }, new: { type: 'string' }, placed: { type: 'string', multiple: true }, drop: { type: 'string', multiple: true }, dropped: { type: 'string', multiple: true },
      into: { type: 'string' }, fold: { type: 'string', multiple: true }, folded: { type: 'string', multiple: true }, tags: { type: 'boolean' }, tag: { type: 'string', multiple: true }, help: { type: 'boolean' },
      at: { type: 'string' }, path: { type: 'string', multiple: true }, message: { type: 'string' }, split: { type: 'string', multiple: true },
      map: { type: 'string', multiple: true }, remote: { type: 'string' }, keep: { type: 'string', multiple: true }, cites: { type: 'string', multiple: true }, refs: { type: 'boolean' },
    } }));
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    if (!Object.hasOwn(COMMANDS, command)) throw new Refusal('name messages, place, drop, fold, split, refs or verify');
    const required = { messages: ['repo', 'base', 'messages'], place: ['repo', 'base', 'late', 'date'], drop: ['repo', 'base', 'drop'], fold: ['repo', 'base', 'into', 'fold'], split: ['repo', 'base', 'at', 'path', 'message'], refs: ['repo', 'map'], verify: ['repo', 'old', 'new'] }[command];
    const missing = required.filter((name) => !values[name]);
    if (missing.length) throw new Refusal('missing ' + missing.map((name) => '--' + name).join(', '));
    if (!existsSync(values.repo)) throw new Refusal('--repo ' + values.repo + ' does not exist');
  } catch (error) {
    if (error instanceof TypeError || error instanceof Refusal) {
      console.error('re0-git: ' + error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  const git = gitIn(values.repo);
  try {
    const result = COMMANDS[command](git, values);
    console.log(JSON.stringify(result, null, 2));
    return command === 'verify' && !result.ok ? 1 : 0;
  } catch (error) {
    if (error instanceof Refusal) {
      console.error('re0-git: ' + error.message);
      return 2;
    }
    if (error instanceof Failure || error instanceof CommandError) {
      console.error('re0-git: ' + error.message);
      return 1;
    }
    throw error;
  }
}

// An installed skill is often a link to its source folder; Node resolves import.meta.url through the link while argv keeps
// the link path, so both sides are compared as real paths or a call through the link exits 0 having done nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
