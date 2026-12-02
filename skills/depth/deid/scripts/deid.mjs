#!/usr/bin/env node
// Find one person's or one organization's values (needles) in a shared tree's file contents and paths, replace them from a
// recorded decision file, and list where the history a clone receives carries them. Output names each needle by its label,
// never by its value.
// Usage: node deid.mjs scan <root> --needles <file> [--decisions <file>] [--no-git] [--json]
//        node deid.mjs apply <root> --needles <file> --decisions <file> [--no-git] [--json]
//        node deid.mjs history <root> --needles <file> [--decisions <file>] [--rev <rev>]... [--json]
// Exit codes: 0 nothing left to decide; 3 a hit remains (scan, apply) or history carries a needle; 2 usage or a broken input file.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node deid.mjs <scan|apply|history> <root> --needles <file> [--decisions <file>] [--rev <rev>]... [--no-git] [--json]';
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

function git(root, args, input) {
  const run = spawnSync('git', ['-C', root, '-c', 'core.quotePath=false', ...args], { input, maxBuffer: 1 << 30 });
  if (run.error) throw run.error;
  return { status: run.status, stdout: run.stdout, stderr: run.stderr.toString() };
}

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

const UTF8 = new TextDecoder('utf-8', { fatal: true });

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

// A changed file is written beside its target and renamed over it, so a failed write leaves the old copy whole; an equal file
// is never written. A file that is not UTF-8 text is only reported, though its path is still moved.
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
      const temp = path + '.deid-' + process.pid;
      writeFileSync(temp, result.text);
      renameSync(temp, path);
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
  const run = git(root, ['log', ...revs, '--raw', '-z', '--no-abbrev', '--no-renames', '--diff-merges=combined', '--format=%x1eDEID %H']);
  if (run.status !== 0) throw new InputError('git log failed: ' + run.stderr.trim());
  const rows = [];
  for (const record of run.stdout.toString('utf8').split('\x1eDEID ').slice(1)) {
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

// How many times each needle occurs in each past file, read once per blob through git cat-file --batch.
function blobCounts(root, ids, needles) {
  const counts = new Map();
  const list = [...ids];
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const run = git(root, ['cat-file', '--batch'], chunk.join('\n') + '\n');
    if (run.status !== 0) throw new InputError('git cat-file failed: ' + run.stderr.trim());
    let at = 0;
    for (const id of chunk) {
      const eol = run.stdout.indexOf(10, at);
      const header = run.stdout.toString('latin1', at, eol).split(' ');
      if (header[1] !== 'blob') throw new InputError('history cannot read the past file ' + id + ' (' + header.slice(1).join(' ') + '); a partial clone leaves past contents unread');
      const size = Number(header[2]);
      const { text } = decodeText(run.stdout.subarray(eol + 1, eol + 1 + size));
      counts.set(id, new Map(needles.map((n) => [n.label, matches(n, text).length])));
      at = eol + 1 + size + 1;
    }
  }
  return counts;
}

// Read-only: everything a clone receives that carries a needle. A commit enters a needle into a file when the file it wrote
// holds more of it than the same path in every parent, and into a path when no parent had that path: a rename enters the new
// path, while an edit or merge that only carries a needle another commit entered is not listed. Commit messages, author and committer identities,
// ref names, and annotated tags' taggers and messages are read too. Paths and ref names are printed masked; nothing is moved
// or written.
export function history(root, needles, { decisions = [], revs = ['--all'] } = {}) {
  if (git(root, ['rev-parse', '--git-dir']).status !== 0) throw new InputError('history needs a git repository: ' + root);
  const byLabel = new Map(needles.map((n) => [n.label, { label: n.label, content: [], paths: [], messages: [], identities: [], refs: [] }]));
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
  const log = git(root, ['log', ...revs, '--format=%H%x1f%an <%ae>%x1f%cn <%ce>%x1f%B%x1e']);
  if (log.status !== 0) throw new InputError('git log failed: ' + log.stderr.trim());
  let commits = 0;
  for (const record of log.stdout.toString('utf8').split('\x1e')) {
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
  const refList = git(root, ['for-each-ref', '--format=%(refname)%1f%(refname:short)%1f%(objecttype)%1f%(taggername) %(taggeremail)%1f%(contents)%1e']);
  if (refList.status !== 0) throw new InputError('git for-each-ref failed: ' + refList.stderr.trim());
  let refs = 0;
  for (const record of refList.stdout.toString('utf8').split('\x1e')) {
    const [name, short, type, tagger, ...message] = record.replace(/^\n/, '').split('\x1f');
    if (!name || !(revs.includes('--all') || revs.includes(name) || revs.includes(short))) continue;
    refs++;
    const tag = type === 'tag' ? tagger + '\n' + message.join('\x1f') : '';
    for (const needle of needles) {
      if (open(needle, null) && (matches(needle, name).length || matches(needle, tag).length)) byLabel.get(needle.label).refs.push(mask(name, needles));
    }
  }
  const found = (e) => e.content.length || e.paths.length || e.messages.length || e.identities.length || e.refs.length;
  return { revs, commits, refs, needles: [...byLabel.values()].filter(found) };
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

function formatHistory(result) {
  const out = [];
  for (const e of result.needles) {
    out.push(e.label);
    for (const c of e.content) out.push('  content ' + c.commit.slice(0, 12) + ' ' + c.path);
    for (const c of e.paths) out.push('  path ' + c.commit.slice(0, 12) + ' ' + c.path);
    for (const id of e.messages) out.push('  message ' + id.slice(0, 12));
    for (const id of e.identities) out.push('  identity ' + id.slice(0, 12));
    for (const ref of e.refs) out.push('  ref ' + ref);
  }
  out.push(result.commits + ' commit(s) and ' + result.refs + ' ref(s) read from ' + result.revs.join(' ') + '; ' + result.needles.length + ' needle(s) found in history; nothing was rewritten');
  if (result.needles.some((e) => e.content.length || e.paths.length || e.identities.length || e.refs.length)) out.push('Past file contents, paths, author or committer identities or refs carry needles. Removing them means rewriting every listed commit and its descendants with a history-rewriting tool, renaming or re-creating each listed ref, then a force push of each ref; clones, forks and the host may still serve the old commits. That decision is the owner\'s, and this scan ran none of it.');
  if (result.needles.some((e) => e.messages.length)) out.push('Commit messages carry needles: the human can reword only the listed commits\' messages, leaving contents, identities and refs as they are, with /re0-git where it is installed or else an interactive rebase that rewords each listed commit.');
  return out.join('\n');
}

export function main(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      needles: { type: 'string' }, decisions: { type: 'string' }, rev: { type: 'string', multiple: true, default: [] },
      'no-git': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' },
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
    if (!['scan', 'apply', 'history'].includes(command) || !rootArg || positionals.length > 2) throw new InputError('name one command and one root');
    const root = resolve(rootArg);
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new InputError('no such folder: ' + rootArg);
    if (!values.needles) throw new InputError('--needles is required');
    if (command === 'apply' && !values.decisions) throw new InputError('apply needs --decisions');
    const needles = loadNeedles(values.needles);
    const decisions = values.decisions ? loadDecisions(values.decisions, needles) : [];
    const options = { decisions, useGit: !values['no-git'], exclude: [values.needles, values.decisions].filter(Boolean) };
    let result;
    let open;
    let text;
    if (command === 'scan') {
      result = scan(root, needles, options);
      open = result.hits.length;
      text = formatScan(result);
    } else if (command === 'apply') {
      result = apply(root, needles, decisions, options);
      open = result.unresolved.length;
      text = formatApply(result);
    } else {
      result = history(root, needles, { decisions, revs: values.rev.length ? values.rev : ['--all'] });
      open = result.needles.length;
      text = formatHistory(result);
    }
    console.log(values.json ? JSON.stringify(result) : text);
    return open ? 3 : 0;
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

