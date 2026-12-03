#!/usr/bin/env node
// Find one person's or one organization's values (needles) in a shared tree's file contents and paths, replace them from a
// recorded decision file, list where the history a clone receives carries them, rewrite that history from the same file
// without moving a ref, and list what still holds the old commits once the refs moved. Output names each needle by its
// label, never by its value.
// Usage: node deid.mjs scan <root> --needles <file> [--decisions <file>] [--no-git] [--json]
//        node deid.mjs apply <root> --needles <file> --decisions <file> [--no-git] [--json]
//        node deid.mjs history <root> --needles <file> [--decisions <file>] [--rev <rev>]... [--json]
//        node deid.mjs rewrite <root> --needles <file> --decisions <file> [--rev <rev>]... [--json]
//        node deid.mjs stale <root> --needles <file> --map <file> [--write] [--json]
// Exit codes: 0 nothing left to decide; 3 a hit remains (scan, apply), history or the rewritten commits carry a needle, or an
// old commit id is still held (stale); 4 only identity residue is left (history, rewrite); 2 usage, a broken input file or
// a refused rewrite.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node deid.mjs <scan|apply|history|rewrite|stale> <root> --needles <file> [--decisions <file>] [--rev <rev>]... [--map <file>] [--write] [--no-git] [--json]';
const MIN_LENGTH = 3;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

export class InputError extends Error {}

const toPosix = (path) => path.split(sep).join('/');
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function readJson(file, what) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new InputError(what + ' ' + file + ' is not readable JSON: ' + error.message.split('\n')[0]);
  }
}

// A needle is { label, value, ci?, regex? }. Each becomes one global regular expression, so a case-insensitive match keeps its
// true position and length, which lowercasing the text would not.
export function loadNeedles(file) {
  const rows = readJson(file, 'needle file');
  if (!Array.isArray(rows) || !rows.length) throw new InputError('needle file ' + file + ' must be a non-empty JSON array');
  const labels = new Set();
  return rows.map((row, i) => {
    if (!row || typeof row.label !== 'string' || !row.label.trim()) throw new InputError('needle ' + (i + 1) + ' has no label');
    if (labels.has(row.label)) throw new InputError('needle ' + (i + 1) + ' repeats the label ' + row.label);
    labels.add(row.label);
    if (typeof row.value !== 'string' || !row.value) throw new InputError('needle ' + row.label + ' has no value');
    if (!row.regex && row.value.trim().length < MIN_LENGTH) throw new InputError('needle ' + row.label + ' is shorter than ' + MIN_LENGTH + ' characters, too short to mean one value; write it as a regex with boundaries');
    // Without the u flag \p{L} matches the plain text p{L}, so the needle would quietly miss what it was written for.
    if (row.regex && /(?:^|[^\\])(?:\\\\)*\\[pP]\{/.test(row.value)) throw new InputError('needle ' + row.label + ' uses a Unicode property escape, which this script reads as plain text; bound it with lookarounds on the letters of its script instead');
    let re;
    try {
      re = new RegExp(row.regex ? row.value : escapeRegExp(row.value), 'g' + (row.ci ? 'i' : ''));
    } catch (error) {
      throw new InputError('needle ' + row.label + ' is not a valid regular expression: ' + error.message);
    }
    if (re.test('')) throw new InputError('needle ' + row.label + ' matches the empty string');
    return { label: row.label, re };
  });
}

export function matches(needle, text) {
  const found = [];
  needle.re.lastIndex = 0;
  for (const m of text.matchAll(needle.re)) if (m[0]) found.push({ label: needle.label, start: m.index, end: m.index + m[0].length });
  return found;
}

// A path glob: ** crosses folders, * and ? stay inside one; a glob with no wildcard also names a folder and everything under it.
function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      out += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += escapeRegExp(c);
  }
  return new RegExp('^' + out + (/[*?]/.test(glob) ? '' : '(?:/.*)?') + '$');
}

// A decision is { needle: <label>, replace: <text> } or { needle, keep: <reason> }, optionally scoped by paths: [globs]. The first
// row in file order whose needle and paths fit a hit decides it. A replacement that itself carries a needle is refused.
export function loadDecisions(file, needles) {
  const rows = readJson(file, 'decision file');
  if (!Array.isArray(rows)) throw new InputError('decision file ' + file + ' must be a JSON array');
  const labels = new Set(needles.map((n) => n.label));
  return rows.map((row, i) => {
    const where = 'decision ' + (i + 1);
    if (!row || !labels.has(row.needle)) throw new InputError(where + ' names ' + JSON.stringify(row && row.needle) + ', which is no needle label');
    const replace = typeof row.replace === 'string';
    const keep = typeof row.keep === 'string' && row.keep.trim() !== '';
    if (replace === keep) throw new InputError(where + ' (' + row.needle + ') needs exactly one of replace or keep, and a keep states its reason');
    if (replace) {
      const carried = needles.filter((n) => matches(n, row.replace).length).map((n) => n.label);
      if (carried.length) throw new InputError(where + ' replaces ' + row.needle + ' with text that still carries the needle ' + carried.join(', '));
    }
    if (row.paths !== undefined && (!Array.isArray(row.paths) || !row.paths.every((p) => typeof p === 'string' && p))) throw new InputError(where + ' paths must be an array of globs');
    return { needle: row.needle, replace: replace ? row.replace : null, keep: keep ? row.keep : null, paths: row.paths ? row.paths.map(globToRegExp) : null };
  });
}

// A hit with no file (a commit message, an identity, a ref) is decided only by a row without paths.
export function decide(decisions, label, file) {
  return decisions.find((d) => d.needle === label && (!d.paths || (file !== null && d.paths.some((re) => re.test(file))))) || null;
}

// Replace refs are ignored, so history is read and rewritten as its objects are written, never as a local replacement shows it.
function git(root, args, input, env) {
  const run = spawnSync('git', ['--no-replace-objects', '-C', root, '-c', 'core.quotePath=false', ...args], { input, maxBuffer: 1 << 30, env: env ? { ...process.env, ...env } : process.env });
  if (run.error) throw run.error;
  return { status: run.status, stdout: run.stdout, stderr: run.stderr.toString() };
}

function gitText(root, args, what, input) {
  const run = git(root, args, input);
  if (run.status !== 0) throw new InputError(what + ' failed: ' + run.stderr.trim());
  return run.stdout.toString('utf8');
}

const configValue = (root, key) => git(root, ['config', '--get', key]).stdout.toString('utf8').trim();

// A list of full commit ids goes through --stdin, so thousands of tips never outgrow a command line; any other revisions stay
// on it in their order, so an option such as --not keeps applying to the ones after it.
const revSpec = (revs) => (revs.every((r) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(r)) ? { args: ['--stdin'], input: revs.join('\n') + '\n' } : { args: revs, input: undefined });

function walk(root, dir, files) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, full, files);
    } else if (entry.isFile()) files.push(toPosix(relative(root, full)));
  }
}

// The shared artifact: inside a git work tree, every tracked or untracked file git does not ignore; elsewhere, every file.
// The needle and decision files are left out wherever they sit, since they hold the values themselves.
export function listFiles(root, { useGit = true, exclude = [] } = {}) {
  let files;
  if (useGit && git(root, ['rev-parse', '--is-inside-work-tree']).stdout.toString().trim() === 'true') {
    const run = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    if (run.status !== 0) throw new InputError('git ls-files failed: ' + run.stderr.trim());
    files = [...new Set(run.stdout.toString('utf8').split('\0').filter(Boolean))].filter((f) => existsSync(join(root, f)) && statSync(join(root, f)).isFile());
  } else {
    files = [];
    walk(root, root, files);
  }
  const skip = new Set(exclude.map((f) => realpathSync(f)));
  return files.filter((f) => !skip.has(realpathSync(join(root, f)))).sort();
}

// A byte-order mark stays in the text, so a rewritten file keeps it.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Text is UTF-8 with no NUL byte. A file that opens with a UTF-16 byte-order mark is decoded as UTF-16, and anything else is
// searched byte for byte as latin1; neither is ever rewritten. History decodes each past file the same way, so it finds what a
// scan of that file would.
function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: bytes.toString('utf16le', 2), binary: true, read: 'utf-16le' };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { text: Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2))).swap16().toString('utf16le'), binary: true, read: 'utf-16be' };
  if (!bytes.includes(0)) {
    try {
      return { text: UTF8.decode(bytes), binary: false, read: 'utf-8' };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  return { text: bytes.toString('latin1'), binary: true, read: 'bytes' };
}

const readText = (path) => decodeText(readFileSync(path));

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return starts;
}

function position(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: index - starts[lo] + 1 };
}

// A hit names its file in the masked form, since a path can spell a needle. A hit in the path itself has no line.
const hitAt = (shown, binary, starts, m) => (binary ? { file: shown, line: 0, column: 0, label: m.label, binary: true } : { file: shown, ...position(starts, m.start), label: m.label, binary: false });
const pathHit = (shown, m) => ({ file: shown, line: 0, column: 0, label: m.label, binary: false, path: true });

// Every hit of every needle in each file's path and contents; a hit a keep decision covers is counted as kept rather than
// reported. Every file that is not UTF-8 text is listed, hit or not, since a needle written in another encoding stays unseen.
export function scan(root, needles, { decisions = [], useGit = true, exclude = [] } = {}) {
  const hits = [];
  const notText = [];
  let kept = 0;
  const files = listFiles(root, { useGit, exclude });
  for (const file of files) {
    const shown = mask(file, needles);
    const { text, binary, read } = readText(join(root, file));
    if (binary) notText.push({ file: shown, read });
    const starts = binary ? null : lineStarts(text);
    for (const needle of needles) {
      for (const m of matches(needle, file)) {
        if (decide(decisions, m.label, file)?.keep) kept++;
        else hits.push(pathHit(shown, m));
      }
      for (const m of matches(needle, text)) {
        if (decide(decisions, m.label, file)?.keep) kept++;
        else hits.push(hitAt(shown, binary, starts, m));
      }
    }
  }
  hits.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column || (a.label < b.label ? -1 : 1)));
  return { files: files.length, kept, hits, notText };
}

// Overlapping hits resolve to the earliest, then the longest, so a full name is replaced before the first name inside it.
function pick(text, needles) {
  const all = needles.flatMap((n) => matches(n, text)).sort((a, b) => a.start - b.start || b.end - a.end);
  const chosen = [];
  for (const m of all) if (!chosen.length || m.start >= chosen.at(-1).end) chosen.push(m);
  return chosen;
}

// A path or ref name that is printed shows each needle in it as <label>.
export function mask(text, needles) {
  let out = '';
  let at = 0;
  for (const m of pick(text, needles)) {
    out += text.slice(at, m.start) + '<' + m.label + '>';
    at = m.end;
  }
  return out + text.slice(at);
}

export function rewrite(text, needles, decisions, file) {
  let out = '';
  let at = 0;
  let replaced = 0;
  let kept = 0;
  const open = [];
  for (const m of pick(text, needles)) {
    const d = decide(decisions, m.label, file);
    if (d && d.replace !== null) {
      out += text.slice(at, m.start) + d.replace;
      at = m.end;
      replaced++;
    } else if (d) kept++;
    else open.push(m);
  }
  return { text: out + text.slice(at), replaced, kept, open };
}

// A path is decided like text, with the path's own decisions; a file whose decided path differs is moved there. Every move is
// planned before anything is written, and one that lands on an existing path, or on another move's, refuses the run.
function planMoves(root, files, needles, decisions) {
  const moves = [];
  const open = [];
  const targets = new Set();
  let kept = 0;
  for (const file of files) {
    const result = rewrite(file, needles, decisions, file);
    kept += result.kept;
    for (const m of result.open) open.push(pathHit(mask(file, needles), m));
    if (result.text === file) continue;
    const to = result.text;
    const parts = to.split('/');
    if (parts.some((part) => !part.trim())) throw new InputError('apply would move ' + mask(file, needles) + ' to a path with an empty name in it; choose a replacement that leaves each name in the path');
    const blocked = parts.some((_, i) => {
      const at = join(root, ...parts.slice(0, i + 1));
      return existsSync(at) && (i === parts.length - 1 || !statSync(at).isDirectory());
    });
    if (blocked || targets.has(to.toLowerCase())) throw new InputError('apply would move ' + mask(file, needles) + ' onto ' + mask(to, needles) + ', which another file already holds; choose a replacement that keeps paths apart');
    targets.add(to.toLowerCase());
    moves.push({ file, to });
  }
  return { moves, open, kept };
}

// A folder a move emptied is removed, up to the root.
function pruneEmpty(root, dir) {
  while (dir && dir !== '.') {
    const full = join(root, dir);
    if (!existsSync(full) || readdirSync(full).length) return;
    rmdirSync(full);
    dir = dirname(dir);
  }
}

// A changed file is written beside its target with the target's mode and renamed over it, so a failed write leaves the old
// copy whole.
function replaceFile(path, text) {
  const temp = path + '.deid-' + process.pid;
  writeFileSync(temp, text, { mode: statSync(path).mode });
  renameSync(temp, path);
}

// An equal file is never written. A file that is not UTF-8 text is only reported, though its path is still moved.
export function apply(root, needles, decisions, { useGit = true, exclude = [] } = {}) {
  const changed = [];
  const unresolved = [];
  const files = listFiles(root, { useGit, exclude });
  const { moves, open, kept: pathsKept } = planMoves(root, files, needles, decisions);
  let kept = pathsKept;
  unresolved.push(...open);
  for (const file of files) {
    const path = join(root, file);
    const shown = mask(file, needles);
    const { text, binary } = readText(path);
    if (binary) {
      for (const m of needles.flatMap((n) => matches(n, text))) {
        if (decide(decisions, m.label, file)?.keep) kept++;
        else unresolved.push(hitAt(shown, true, null, m));
      }
      continue;
    }
    const result = rewrite(text, needles, decisions, file);
    kept += result.kept;
    const starts = lineStarts(text);
    for (const m of result.open) unresolved.push(hitAt(shown, false, starts, m));
    if (result.text !== text) {
      replaceFile(path, result.text);
      changed.push({ file: shown, replaced: result.replaced });
    }
  }
  const renamed = [];
  for (const { file, to } of moves) {
    mkdirSync(dirname(join(root, to)), { recursive: true });
    renameSync(join(root, file), join(root, to));
    pruneEmpty(root, dirname(file));
    renamed.push({ file: mask(file, needles), to: mask(to, needles) });
  }
  return { changed, renamed, kept, unresolved };
}

const ABSENT = '000000';
const SUBMODULE = '160000';

// One row per file a commit changed, from git log --raw -z: ':' once per parent, then a mode per parent and the result, an
// object id per parent and the result, and the status, followed by the path. A merge lists only a path that differs from
// every parent.
function changedFiles(root, revs) {
  const spec = revSpec(revs);
  const rows = [];
  for (const record of gitText(root, ['log', ...spec.args, '--raw', '-z', '--no-abbrev', '--no-renames', '--diff-merges=combined', '--format=%x1eDEID %H'], 'git log', spec.input).split('\x1eDEID ').slice(1)) {
    const tokens = record.split('\0');
    const commit = tokens[0].trim();
    for (let i = 1; i < tokens.length; i++) {
      const meta = tokens[i].replace(/^\n/, '');
      if (!meta.startsWith(':')) continue;
      const n = meta.match(/^:+/)[0].length;
      const fields = meta.slice(n).split(' ');
      const parents = [];
      for (let p = 0; p < n; p++) parents.push({ mode: fields[p], blob: fields[n + 1 + p] });
      rows.push({ commit, path: tokens[++i], mode: fields[n], blob: fields[2 * n + 1], parents });
    }
  }
  return rows;
}

const CHUNK_BYTES = 64 << 20;

// Every object a list of ids names, read through git cat-file --batch in chunks of about 64 MB, so a long history never
// outgrows what one read may hand back. each(id, type, bytes) sees them in the order asked.
function readObjects(root, ids, each) {
  const list = [...ids];
  if (!list.length) return;
  const sizes = gitText(root, ['cat-file', '--batch-check'], 'git cat-file', list.join('\n') + '\n').split('\n').slice(0, list.length).map((line, i) => {
    const size = line.split(' ')[2];
    if (size === undefined) throw new InputError('cannot read the past object ' + list[i] + '; a partial or shallow clone leaves past contents unread');
    return Number(size);
  });
  for (let i = 0; i < list.length; ) {
    let end = i;
    let total = 0;
    while (end < list.length && (end === i || total + sizes[end] <= CHUNK_BYTES)) total += sizes[end++];
    const chunk = list.slice(i, end);
    const run = git(root, ['cat-file', '--batch'], chunk.join('\n') + '\n');
    if (run.status !== 0) throw new InputError('git cat-file failed: ' + run.stderr.trim());
    let at = 0;
    for (const id of chunk) {
      const eol = run.stdout.indexOf(10, at);
      const [, type, size] = run.stdout.toString('latin1', at, eol).split(' ');
      each(id, type, run.stdout.subarray(eol + 1, eol + 1 + Number(size)));
      at = eol + 1 + Number(size) + 1;
    }
    i = end;
  }
}

// How many times each needle occurs in each past file, read once per blob.
function blobCounts(root, ids, needles) {
  const counts = new Map();
  readObjects(root, ids, (id, type, bytes) => {
    if (type !== 'blob') throw new InputError('history cannot read the past file ' + id + ' (' + type + ')');
    const { text } = decodeText(bytes);
    counts.set(id, new Map(needles.map((n) => [n.label, matches(n, text).length])));
  });
  return counts;
}

// Read-only: everything a clone receives that carries a needle. A commit enters a needle into a file when the file it wrote
// holds more of it than the same path in every parent, and into a path when no parent had that path: a rename enters the new
// path, while an edit or merge that only carries a needle another commit entered is not listed. Commit messages, author and committer identities,
// ref names, and annotated tags' taggers and messages are read too. Paths and ref names are printed masked; nothing is moved
// or written.
export function history(root, needles, { decisions = [], revs = ['--all'] } = {}) {
  if (git(root, ['rev-parse', '--git-dir']).status !== 0) throw new InputError('history needs a git repository: ' + root);
  const byLabel = new Map(needles.map((n) => [n.label, { label: n.label, content: [], paths: [], messages: [], identities: [], refs: [], taggers: [] }]));
  const open = (needle, file) => !decide(decisions, needle.label, file)?.keep;
  const rows = changedFiles(root, revs);
  const isBlob = (mode) => mode !== ABSENT && mode !== SUBMODULE;
  const ids = new Set();
  for (const row of rows) for (const side of [row, ...row.parents]) if (isBlob(side.mode)) ids.add(side.blob);
  const counts = blobCounts(root, ids, needles);
  const count = (side, label) => (isBlob(side.mode) ? counts.get(side.blob).get(label) : 0);
  for (const row of rows) {
    if (row.mode === ABSENT) continue;
    for (const needle of needles) {
      if (!open(needle, row.path)) continue;
      const entry = byLabel.get(needle.label);
      const shown = { commit: row.commit, path: mask(row.path, needles) };
      if (matches(needle, row.path).length && row.parents.every((p) => p.mode === ABSENT)) entry.paths.push(shown);
      const now = count(row, needle.label);
      if (now && row.parents.every((p) => now > count(p, needle.label))) entry.content.push(shown);
    }
  }
  const spec = revSpec(revs);
  let commits = 0;
  for (const record of gitText(root, ['log', ...spec.args, '--format=%H%x1f%an <%ae>%x1f%cn <%ce>%x1f%B%x1e'], 'git log', spec.input).split('\x1e')) {
    const [id, author, committer, ...body] = record.replace(/^\n/, '').split('\x1f');
    if (!id || !body.length) continue;
    commits++;
    for (const needle of needles) {
      if (!open(needle, null)) continue;
      const entry = byLabel.get(needle.label);
      if (matches(needle, body.join('\x1f')).length) entry.messages.push(id);
      if (matches(needle, author).length || matches(needle, committer).length) entry.identities.push(id);
    }
  }
  let refs = 0;
  for (const ref of listRefs(root)) {
    if (!(revs.includes('--all') || revs.includes(ref.name) || revs.includes(ref.short))) continue;
    refs++;
    for (const label of refCarries(ref, needles, decisions)) byLabel.get(label).refs.push(mask(ref.name, needles));
    for (const label of refTagger(ref, needles, decisions)) byLabel.get(label).taggers.push(mask(ref.name, needles));
  }
  const found = [...byLabel.values()].filter((e) => e.content.length || e.paths.length || e.messages.length || e.identities.length || e.refs.length || e.taggers.length);
  // An identity (an author, committer or tagger) is residue rather than an open hit: every rewrite keeps authorship, so a
  // needle left only there stays until the repository's owner replaces it outside this run.
  const unsettled = found.filter((e) => e.content.length || e.paths.length || e.messages.length || e.refs.length).map((e) => e.label);
  return { revs, commits, refs, needles: found, open: unsettled, residue: found.map((e) => e.label).filter((label) => !unsettled.includes(label)) };
}

// Every local ref with the id it holds, the commit it reaches (an annotated tag peeled to its commit) and, for an annotated
// tag, its tagger and message. A symbolic ref (a remote's HEAD) is marked, since it follows its target rather than moving on
// its own, and a remote-tracking ref has its own kind, since a push or fetch moves it.
function listRefs(root) {
  const out = gitText(root, ['for-each-ref', '--format=%(refname)%1f%(refname:short)%1f%(objectname)%1f%(objecttype)%1f%(*objectname)%1f%(*objecttype)%1f%(symref)%1f%(taggername) %(taggeremail)%1f%(contents)%1e'], 'git for-each-ref');
  return out.split('\x1e').map((record) => record.replace(/^\n/, '').split('\x1f')).filter(([name]) => name).map(([name, short, id, type, peeled, peeledType, symref, tagger, ...message]) => {
    let target = type === 'tag' ? peeled : id;
    if (peeledType === 'tag') target = git(root, ['rev-parse', '--verify', '--quiet', name + '^{commit}']).stdout.toString('latin1').trim();
    const kind = name.startsWith('refs/remotes/') ? 'remote-tracking' : type === 'tag' ? 'annotated tag' : 'ref';
    return { name, short, id, symbolic: Boolean(symref), kind, target, tagger: type === 'tag' ? tagger : '', message: type === 'tag' ? message.join('\x1f') : '' };
  });
}

// The labels of the open needles a ref's name or annotated tag's message spells, and apart from them the ones its tagger
// spells, an identity like a commit's author; a keep without paths covers a ref.
const refLabels = (needles, decisions, ...texts) => needles.filter((n) => !decide(decisions, n.label, null)?.keep && texts.some((text) => matches(n, text).length)).map((n) => n.label);
const refCarries = (ref, needles, decisions) => refLabels(needles, decisions, ref.name, ref.message);
const refTagger = (ref, needles, decisions) => refLabels(needles, decisions, ref.tagger);

// Old repositories may write a folder's mode zero-padded.
const isTree = (mode) => mode === '40000' || mode === '040000';
const TREE = '40000';
const SIGNATURES = new Set(['gpgsig', 'gpgsig-sha256']);

function parseTree(bytes, hashBytes) {
  const entries = [];
  for (let at = 0; at < bytes.length; ) {
    const space = bytes.indexOf(32, at);
    const nul = bytes.indexOf(0, space);
    entries.push({ mode: bytes.toString('latin1', at, space), name: bytes.subarray(space + 1, nul), oid: bytes.toString('hex', nul + 1, nul + 1 + hashBytes) });
    at = nul + 1 + hashBytes;
  }
  return entries;
}

// git orders a tree's entries by name bytes, a folder's name read as if it ended in a slash.
const sortKey = (entry) => (isTree(entry.mode) ? Buffer.concat([entry.name, Buffer.from('/')]) : entry.name);
const treeBytes = (entries) => Buffer.concat([...entries].sort((a, b) => Buffer.compare(sortKey(a), sortKey(b))).flatMap((e) => [Buffer.from(e.mode + ' ', 'latin1'), e.name, Buffer.from([0]), Buffer.from(e.oid, 'hex')]));

// A commit's header lines, each with its continuation lines, kept as latin1 so every byte writes back unchanged; its parents
// as its own parent lines name them; and its message bytes, after a blank line a commit may lack.
function parseCommit(bytes) {
  const split = bytes.indexOf('\n\n');
  const headers = [];
  for (const line of (split < 0 ? bytes.toString('latin1').replace(/\n$/, '') : bytes.toString('latin1', 0, split)).split('\n')) {
    if (line.startsWith(' ') && headers.length) headers.at(-1).text += '\n' + line;
    else headers.push({ key: line.slice(0, line.indexOf(' ')), text: line });
  }
  const value = (key) => headers.find((h) => h.key === key)?.text.slice(key.length + 1);
  return { headers, tree: value('tree'), parents: headers.filter((h) => h.key === 'parent').map((h) => h.text.slice(7)), encoding: value('encoding'), body: split >= 0, message: split < 0 ? Buffer.alloc(0) : bytes.subarray(split + 2) };
}

// An author or committer header as git reads it: name, email and the raw date.
function identity(header) {
  const m = /^(?:author|committer) (.*) <([^>]*)> (\d+ [+-]\d{4})$/.exec(Buffer.from(header, 'latin1').toString('utf8'));
  return m ? { name: m[1], email: m[2], date: m[3] } : null;
}

const decodeUtf8 = (bytes) => {
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
};

// The repository owner's rewrite: the decision file apply reads, applied to every past file, path and commit message the
// revisions reach. Each commit keeps its author, committer, both raw dates and its other headers byte for byte; a commit no
// needle reaches, directly or through a parent, keeps its id and any signature. A rewritten commit that carried a signature is
// signed again with user.signingkey when the repository user (user.email) committed it, and is otherwise written unsigned and
// counted, since a signature would claim it; one that carried none stays unsigned. A file that is not UTF-8 text, an identity
// and a ref are left as they are and show in the closing check. New objects are written, no ref is moved, and the old-to-new
// map is returned for the ref move.
export function rewriteHistory(root, needles, decisions, { revs = ['--all'] } = {}) {
  if (git(root, ['rev-parse', '--git-dir']).status !== 0) throw new InputError('rewrite needs a git repository: ' + root);
  if (gitText(root, ['rev-parse', '--is-shallow-repository'], 'git rev-parse').trim() === 'true') throw new InputError('rewrite needs the whole history, and this clone is shallow: its oldest commits\' parents are missing, so they could not be rewritten; fetch with --unshallow first');
  const algorithm = configValue(root, 'extensions.objectformat') || 'sha1';
  const hashBytes = algorithm === 'sha256' ? 32 : 20;
  const spec = revSpec(revs);
  const order = gitText(root, ['rev-list', '--topo-order', '--reverse', ...spec.args], 'git rev-list', spec.input).split('\n').filter(Boolean);
  const trees = new Map();
  const carriers = new Map();
  const commits = new Map();
  // Every object of every commit in the set, the ones a commit outside it also reaches included.
  readObjects(root, gitText(root, ['rev-list', '--objects', '--no-object-names', '--no-walk', '--stdin'], 'git rev-list', order.join('\n') + '\n').split('\n').filter(Boolean), (id, type, bytes) => {
    if (type === 'tree') trees.set(id, parseTree(bytes, hashBytes));
    else if (type === 'commit') commits.set(id, bytes);
    else if (type === 'blob' && needles.some((n) => matches(n, decodeText(bytes).text).length)) carriers.set(id, bytes);
  });

  const pending = new Map();
  const write = (type, content) => {
    const id = createHash(algorithm).update(type + ' ' + content.length + '\0').update(content).digest('hex');
    if (!pending.has(id)) pending.set(id, { type, content });
    return id;
  };
  const writeTree = (entries) => {
    const id = write('tree', treeBytes(entries));
    trees.set(id, entries);
    return id;
  };
  // Objects are computed here and written in one hash-object call per kind; git must name each as computed.
  const flush = () => {
    if (!pending.size) return;
    const dir = mkdtempSync(join(tmpdir(), 'deid-objects-'));
    try {
      for (const type of ['blob', 'tree', 'commit']) {
        const items = [...pending].filter(([, o]) => o.type === type);
        if (!items.length) continue;
        const files = items.map(([, o], i) => {
          const file = join(dir, type + '-' + i);
          writeFileSync(file, o.content);
          return file;
        });
        const written = gitText(root, ['hash-object', '-w', '--no-filters', '--literally', '-t', type, '--stdin-paths'], 'git hash-object', files.join('\n') + '\n').trim().split('\n');
        items.forEach(([id], i) => {
          if (written[i] !== id) throw new Error('git wrote ' + type + ' ' + written[i] + ' where the rewrite computed ' + id);
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    pending.clear();
  };

  const blobMemo = new Map();
  const rewriteBlob = (oid, path) => {
    if (!carriers.has(oid)) return oid;
    const key = oid + '\0' + path;
    if (!blobMemo.has(key)) {
      const { text, binary } = decodeText(carriers.get(oid));
      const result = binary ? null : rewrite(text, needles, decisions, path);
      blobMemo.set(key, result && result.text !== text ? write('blob', Buffer.from(result.text, 'utf8')) : oid);
    }
    return blobMemo.get(key);
  };
  // A tree's contents rewritten under its path prefix. An entry whose path a decision changes leaves this tree as a move, to be
  // placed from the top; a folder every entry left is dropped (null). A path with a name that is not UTF-8 is never moved, since
  // a move writes every name in it as UTF-8.
  const treeMemo = new Map();
  const rewriteTree = (oid, prefix, textual) => {
    const key = oid + '\0' + prefix + '\0' + textual;
    if (treeMemo.has(key)) return treeMemo.get(key);
    const kept = [];
    const moves = [];
    let changed = false;
    for (const entry of trees.get(oid)) {
      const name = decodeUtf8(entry.name);
      const path = prefix + (name ?? entry.name.toString('latin1'));
      if (isTree(entry.mode)) {
        const sub = rewriteTree(entry.oid, path + '/', textual && name !== null);
        moves.push(...sub.moves);
        if (sub.oid !== entry.oid) changed = true;
        if (sub.oid) kept.push({ ...entry, oid: sub.oid });
        continue;
      }
      const oidNow = entry.mode === '160000' ? entry.oid : rewriteBlob(entry.oid, path);
      const to = textual && name !== null ? rewrite(path, needles, decisions, path).text : path;
      if (to !== path) {
        moves.push({ from: path, to, entry: { mode: entry.mode, oid: oidNow } });
        changed = true;
      } else {
        if (oidNow !== entry.oid) changed = true;
        kept.push({ ...entry, oid: oidNow });
      }
    }
    const result = { oid: !changed ? oid : kept.length ? writeTree(kept) : null, moves };
    treeMemo.set(key, result);
    return result;
  };
  const place = (oid, parts, move) => {
    const entries = oid ? [...trees.get(oid)] : [];
    const [head, ...rest] = parts;
    const refuse = () => {
      throw new InputError('rewrite would move ' + mask(move.from, needles) + ' onto ' + mask(move.to, needles) + ', which a past tree already holds or which leaves a name empty; choose a replacement that keeps paths apart');
    };
    if (!head.trim()) refuse();
    const name = Buffer.from(head, 'utf8');
    const at = entries.findIndex((e) => e.name.equals(name));
    if (at < 0 && entries.some((e) => (decodeUtf8(e.name) ?? '').toLowerCase() === head.toLowerCase())) refuse();
    if (!rest.length) {
      if (at >= 0) refuse();
      entries.push({ ...move.entry, name });
    } else if (at >= 0) {
      if (!isTree(entries[at].mode)) refuse();
      entries[at] = { ...entries[at], oid: place(entries[at].oid, rest, move) };
    } else entries.push({ mode: TREE, name, oid: place(null, rest, move) });
    return writeTree(entries);
  };
  const rootMemo = new Map();
  const rewriteRoot = (oid) => {
    if (!rootMemo.has(oid)) {
      const { oid: base, moves } = rewriteTree(oid, '', true);
      rootMemo.set(oid, moves.reduce((tree, move) => place(tree, move.to.split('/'), move), base) ?? writeTree([]));
    }
    return rootMemo.get(oid);
  };

  const user = configValue(root, 'user.email');
  const key = configValue(root, 'user.signingkey');
  // A rewritten commit keeps every header but its tree, its parents and its own signature, which no longer matches; a mergetag
  // stays while the commit it tags keeps its id. A commit to sign goes through commit-tree, which writes only an author and a
  // committer, so it is refused, before anything is written, when it carries any other header or an identity git cannot parse.
  const plans = new Map();
  const keyless = [];
  const unkept = [];
  let unsigned = 0;
  for (const id of order) {
    const commit = parseCommit(commits.get(id));
    const tree = rewriteRoot(commit.tree);
    const text = commit.encoding && !/^utf-?8$/i.test(commit.encoding.trim()) ? null : decodeUtf8(commit.message);
    const message = text === null ? commit.message : Buffer.from(rewrite(text, needles, decisions, null).text, 'utf8');
    const changed = tree !== commit.tree || !message.equals(commit.message) || commit.parents.some((p) => plans.get(p)?.changed);
    const headers = commit.headers.filter((h) => !['tree', 'parent'].includes(h.key) && !SIGNATURES.has(h.key) && !(h.key === 'mergetag' && plans.get(/^mergetag object (\S+)/.exec(h.text)?.[1])?.changed));
    const author = identity(commit.headers.find((h) => h.key === 'author')?.text ?? '');
    const committer = identity(commit.headers.find((h) => h.key === 'committer')?.text ?? '');
    const carried = changed && commit.headers.some((h) => SIGNATURES.has(h.key));
    const sign = carried && Boolean(user) && committer?.email === user;
    if (carried && !sign) unsigned++;
    if (sign && !key) keyless.push(id);
    if (sign && (!author || headers.some((h) => !['author', 'committer'].includes(h.key)))) unkept.push(id);
    plans.set(id, { commit, tree, message, changed, sign, headers, author, committer });
  }
  if (keyless.length) throw new InputError('user.signingkey is unset, so the ' + keyless.length + ' signed commit(s) ' + user + ' committed cannot be signed again once rewritten; set it and run rewrite again. Nothing was written.');
  if (unkept.length) throw new InputError('signing the rewrite of ' + unkept.join(', ') + ' would drop a header or an identity git cannot write back; nothing was written');

  flush();
  const map = {};
  let rewritten = 0;
  let signed = 0;
  for (const id of order) {
    const { commit, tree, message, changed, sign, headers, author, committer } = plans.get(id);
    if (!changed) {
      map[id] = id;
      continue;
    }
    const parents = commit.parents.map((p) => map[p] ?? p);
    const line = (key) => commit.headers.find((h) => h.key === key)?.text;
    if (sign) {
      flush();
      const env = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: '@' + author.date, GIT_COMMITTER_NAME: committer.name, GIT_COMMITTER_EMAIL: committer.email, GIT_COMMITTER_DATE: '@' + committer.date };
      const run = git(root, ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-S', '-F', '-'], message, env);
      if (run.status !== 0) throw new InputError('git commit-tree failed signing the rewrite of ' + id + ': ' + run.stderr.trim());
      map[id] = run.stdout.toString('latin1').trim();
      const made = parseCommit(git(root, ['cat-file', 'commit', map[id]]).stdout);
      for (const key of ['author', 'committer']) {
        if (made.headers.find((h) => h.key === key)?.text !== line(key)) throw new InputError('git would change the ' + key + ' of ' + id + ' while signing its rewrite, so the rewrite stopped; no ref was moved');
      }
      signed++;
    } else {
      const head = ['tree ' + tree, ...parents.map((p) => 'parent ' + p), ...headers.map((h) => h.text)].join('\n') + '\n' + (commit.body ? '\n' : '');
      map[id] = write('commit', Buffer.concat([Buffer.from(head, 'latin1'), message]));
    }
    rewritten++;
  }
  flush();

  // lease is the id the ref holds now, which update-ref and a push lease compare against: an annotated tag holds its tag
  // object, not the commit old names.
  const refs = listRefs(root).filter((ref) => !ref.symbolic && map[ref.target] && map[ref.target] !== ref.target).map((ref) => ({ ref: mask(ref.name, needles), kind: ref.kind, old: ref.target, new: map[ref.target], lease: ref.id, carries: refCarries(ref, needles, decisions), tagger: refTagger(ref, needles, decisions) }));
  const parentsOf = new Set(order.flatMap((id) => plans.get(id).commit.parents));
  const tips = order.filter((id) => !parentsOf.has(id)).map((id) => map[id]);
  const check = history(root, needles, { decisions, revs: tips });
  return { revs, commits: order.length, rewritten, map, refs, signing: signed ? 'signed' : 'not needed', unsigned, check };
}

// A map is the JSON rewrite prints, or its bare old-to-new object.
export function loadMap(file) {
  const json = readJson(file, 'map file');
  const map = json && typeof json.map === 'object' ? json.map : json;
  const id = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.entries(map).every(([o, n]) => id.test(o) && id.test(n))) throw new InputError('map file ' + file + ' must map full commit ids to full commit ids');
  return map;
}

// After the refs moved: every ref, worktree and reflog that still names a rewritten commit's old id, and every citation of one
// in the working tree (a full id or a prefix of seven or more hex digits no other known commit shares). write swaps each such
// citation for the new id at the same length, in UTF-8 text files only.
export function stale(root, needles, map, { write = false, exclude = [] } = {}) {
  if (git(root, ['rev-parse', '--git-dir']).status !== 0) throw new InputError('stale needs a git repository: ' + root);
  const moved = new Map(Object.entries(map).filter(([o, n]) => o !== n));
  const refs = listRefs(root).filter((ref) => !ref.symbolic && (moved.has(ref.id) || moved.has(ref.target))).map((ref) => ({ ref: mask(ref.name, needles), old: moved.has(ref.target) ? ref.target : ref.id }));
  const worktrees = [];
  for (const block of gitText(root, ['worktree', 'list', '--porcelain'], 'git worktree list').split('\n\n')) {
    const path = /^worktree (.*)$/m.exec(block)?.[1];
    const head = /^HEAD ([0-9a-f]+)$/m.exec(block)?.[1];
    if (path && moved.has(head)) worktrees.push({ worktree: mask(path, needles), old: head });
  }
  const common = resolve(root, gitText(root, ['rev-parse', '--git-common-dir'], 'git rev-parse').trim());
  const reflogs = [];
  const logFiles = (dir, at = '') => readdirSync(join(dir, at), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? logFiles(dir, at + e.name + '/') : e.isFile() ? [at + e.name] : []));
  const readLogs = (dir, prefix) => {
    for (const file of existsSync(dir) ? logFiles(dir) : []) {
      const entries = readFileSync(join(dir, file), 'latin1').split('\n').filter((line) => line.split(' ', 2).some((id) => moved.has(id))).length;
      if (entries) reflogs.push({ log: mask(prefix + file, needles), entries });
    }
  };
  readLogs(join(common, 'logs'), '');
  if (existsSync(join(common, 'worktrees'))) for (const name of readdirSync(join(common, 'worktrees'))) readLogs(join(common, 'worktrees', name, 'logs'), 'worktrees/' + name + '/');
  const known = [...new Set([...Object.keys(map), ...Object.values(map)])].sort();
  const lookup = (prefix) => {
    let lo = 0;
    let hi = known.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (known[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    const found = [];
    while (lo < known.length && known[lo].startsWith(prefix)) found.push(known[lo++]);
    return found;
  };
  // A short citation names one commit only when no other object in the store shares its prefix either.
  const sharers = new Map();
  const shared = (prefix) => {
    if (!sharers.has(prefix)) sharers.set(prefix, git(root, ['rev-parse', '--disambiguate=' + prefix]).stdout.toString('latin1').split('\n').filter(Boolean).length);
    return sharers.get(prefix);
  };
  const cites = [];
  const inTree = git(root, ['rev-parse', '--is-inside-work-tree']).stdout.toString().trim() === 'true';
  for (const file of inTree ? listFiles(root, { exclude }) : []) {
    const path = join(root, file);
    if (lstatSync(path).isSymbolicLink()) continue;
    const { text, binary } = readText(path);
    if (binary) continue;
    const starts = lineStarts(text);
    let out = '';
    let at = 0;
    for (const m of text.matchAll(/(?<![0-9A-Za-z])[0-9a-f]{7,64}(?![0-9A-Za-z])/g)) {
      const found = lookup(m[0]);
      if (!found.some((id) => moved.has(id))) continue;
      const one = found.length === 1 && (m[0].length === found[0].length || shared(m[0]) <= 1);
      const fixed = one ? moved.get(found[0]).slice(0, m[0].length) : null;
      cites.push({ file: mask(file, needles), ...position(starts, m.index), old: m[0], new: fixed, fixed: write && fixed !== null });
      if (write && fixed) {
        out += text.slice(at, m.index) + fixed;
        at = m.index + m[0].length;
      }
    }
    if (at) replaceFile(path, out + text.slice(at));
  }
  return { refs, worktrees, reflogs, cites };
}

const where = (h) => h.file + (h.path ? ' (path)' : h.binary ? ' (not UTF-8 text)' : ':' + h.line + ':' + h.column);
const READ_AS = { 'utf-16le': 'read as UTF-16', 'utf-16be': 'read as UTF-16', bytes: 'searched byte for byte, so a needle in another encoding stays unseen' };

function formatScan(result) {
  const out = result.hits.map((h) => where(h) + '  ' + h.label);
  for (const f of result.notText) out.push(f.file + ' (not UTF-8 text, ' + READ_AS[f.read] + ')');
  out.push(result.hits.length + ' hit(s) in ' + result.files + ' file(s); ' + result.kept + ' kept by decision; ' + result.notText.length + ' file(s) not UTF-8 text, never rewritten');
  return out.join('\n');
}

function formatApply(result) {
  const out = result.changed.map((c) => 'rewrote ' + c.file + ' (' + c.replaced + ' replacement(s))');
  for (const r of result.renamed) out.push('renamed ' + r.file + ' to ' + r.to);
  for (const h of result.unresolved) out.push('open ' + where(h) + '  ' + h.label + (h.binary ? '  (never rewritten; hand it to a person)' : '  (no decision fits)'));
  out.push(result.changed.length + ' file(s) rewritten; ' + result.renamed.length + ' renamed; ' + result.kept + ' kept by decision; ' + result.unresolved.length + ' hit(s) still open');
  return out.join('\n');
}

function historyLines(needles, indent = '') {
  const out = [];
  for (const e of needles) {
    out.push(indent + e.label);
    for (const c of e.content) out.push(indent + '  content ' + c.commit.slice(0, 12) + ' ' + c.path);
    for (const c of e.paths) out.push(indent + '  path ' + c.commit.slice(0, 12) + ' ' + c.path);
    for (const id of e.messages) out.push(indent + '  message ' + id.slice(0, 12));
    for (const id of e.identities) out.push(indent + '  identity ' + id.slice(0, 12));
    for (const ref of e.refs) out.push(indent + '  ref ' + ref);
    for (const ref of e.taggers) out.push(indent + '  tagger ' + ref);
  }
  return out;
}

const RESIDUE = 'author, committer and tagger identities: the residue a rewrite leaves because it keeps authorship (exit 4); replacing them is outside this run, done after the refs move and before anything is pushed';

function formatHistory(result) {
  const out = historyLines(result.needles);
  out.push(result.commits + ' commit(s) and ' + result.refs + ' ref(s) read from ' + (result.revs.length > 3 ? result.revs.length + ' revisions' : result.revs.join(' ')) + '; ' + result.open.length + ' needle(s) open in history, ' + result.residue.length + ' only in identities; nothing was rewritten');
  const has = (key) => result.needles.some((e) => e[key].length);
  if (has('content') || has('paths') || has('messages')) out.push('Removing the past contents, paths and messages rewrites every listed commit and its descendants, so it is the repository\'s owner\'s decision: on their approval, node deid.mjs rewrite applies this decision file to them, moves no ref and prints the old-to-new map for /re0-git\'s ref move.');
  if (has('refs')) out.push('A listed ref\'s name or tag message is no commit\'s content: the repository\'s owner renames the ref or rewords the tag as it moves.');
  if (has('identities') || has('taggers')) out.push('Identity and tagger lines list ' + RESIDUE + '.');
  if (result.needles.length) out.push('Whatever is rewritten, other clones, forks and the host may keep serving the old commits.');
  return out.join('\n');
}

// What a rewrite leaves: open hits in the rewritten commits and in ref names or tag messages, and identity residue in their
// authors, committers and taggers.
const rewriteLeft = (result) => ({ open: result.check.open.length + result.refs.filter((r) => r.carries.length).length, residue: result.check.residue.length + result.refs.filter((r) => r.tagger.length).length });

function formatRewrite(result) {
  const out = ['rewrote ' + result.rewritten + ' of ' + result.commits + ' commit(s) read from ' + (result.revs.length > 3 ? result.revs.length + ' revisions' : result.revs.join(' ')) + '; ' + result.refs.length + ' ref(s) point at a rewritten commit; signing: ' + result.signing + (result.unsigned ? '; ' + result.unsigned + ' signed commit(s) someone other than user.email committed come back unsigned' : '')];
  for (const r of result.refs) out.push('  ' + r.kind + ' ' + r.ref + ' ' + r.old.slice(0, 12) + ' -> ' + r.new.slice(0, 12) + (r.kind === 'remote-tracking' ? '  (the push moves it)' : '') + (r.carries.length ? '  (its name or tag message still spells ' + r.carries.join(', ') + ')' : '') + (r.tagger.length ? '  (its tagger spells ' + r.tagger.join(', ') + ')' : ''));
  if (result.check.needles.length) out.push('the rewritten commits still carry:', ...historyLines(result.check.needles, '  '));
  else out.push('the rewritten commits carry no needle');
  const left = rewriteLeft(result);
  if (left.residue && !left.open) out.push('what is left is only ' + RESIDUE);
  out.push('no ref was moved: pass --json to keep the old-to-new map, which /re0-git\'s ref move takes; then run history over every ref and stale with the map');
  return out.join('\n');
}

function formatStale(result) {
  const out = [];
  for (const r of result.refs) out.push('ref ' + r.ref + ' still on ' + r.old.slice(0, 12));
  for (const w of result.worktrees) out.push('worktree ' + w.worktree + ' on ' + w.old.slice(0, 12));
  for (const r of result.reflogs) out.push('reflog ' + r.log + ' names ' + r.entries + ' old commit(s)');
  for (const c of result.cites) out.push('cite ' + c.file + ':' + c.line + ':' + c.column + ' ' + c.old + (c.new === null ? '  (ambiguous; fix by hand)' : (c.fixed ? ' now ' : ' -> ') + c.new));
  out.push(staleCount(result) + ' place(s) still hold an old commit id. The old objects stay in this clone\'s store until its reflogs expire and git gc prunes them (git reflog expire --expire=now --all, then git gc --prune=now); every other clone, fork and the host keeps serving them until it is re-cloned or the host purges them. This run ran none of it.');
  return out.join('\n');
}

const staleCount = (result) => result.refs.length + result.worktrees.length + result.reflogs.length + result.cites.filter((c) => !c.fixed).length;

export function main(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      needles: { type: 'string' }, decisions: { type: 'string' }, rev: { type: 'string', multiple: true, default: [] }, map: { type: 'string' },
      'no-git': { type: 'boolean' }, write: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    } }));
  } catch (error) {
    if (typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS')) {
      console.error(error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const [command, rootArg] = positionals;
  try {
    if (!['scan', 'apply', 'history', 'rewrite', 'stale'].includes(command) || !rootArg || positionals.length > 2) throw new InputError('name one command and one root');
    const root = resolve(rootArg);
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new InputError('no such folder: ' + rootArg);
    if (!values.needles) throw new InputError('--needles is required');
    if ((command === 'apply' || command === 'rewrite') && !values.decisions) throw new InputError(command + ' needs --decisions');
    if (command === 'stale' && !values.map) throw new InputError('stale needs --map');
    const needles = loadNeedles(values.needles);
    const decisions = values.decisions ? loadDecisions(values.decisions, needles) : [];
    const options = { decisions, useGit: !values['no-git'], exclude: [values.needles, values.decisions, values.map].filter(Boolean) };
    const revs = values.rev.length ? values.rev : ['--all'];
    let result;
    let open;
    let residue = 0;
    let text;
    if (command === 'scan') {
      result = scan(root, needles, options);
      open = result.hits.length;
      text = formatScan(result);
    } else if (command === 'apply') {
      result = apply(root, needles, decisions, options);
      open = result.unresolved.length;
      text = formatApply(result);
    } else if (command === 'history') {
      result = history(root, needles, { decisions, revs });
      open = result.open.length;
      residue = result.residue.length;
      text = formatHistory(result);
    } else if (command === 'rewrite') {
      result = rewriteHistory(root, needles, decisions, { revs });
      ({ open, residue } = rewriteLeft(result));
      text = formatRewrite(result);
    } else {
      result = stale(root, needles, loadMap(values.map), { write: values.write, exclude: options.exclude });
      open = staleCount(result);
      text = formatStale(result);
    }
    console.log(values.json ? JSON.stringify(result) : text);
    return open ? 3 : residue ? 4 : 0;
  } catch (error) {
    if (error instanceof InputError) {
      console.error('deid: ' + error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
}

// An installed skill is often a link to its source folder; Node resolves import.meta.url through the link while argv keeps
// the link path, so both sides are compared as real paths or a call through the link exits 0 having done nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));

