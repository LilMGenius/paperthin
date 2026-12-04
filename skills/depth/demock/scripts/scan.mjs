#!/usr/bin/env node
// List candidates for a test double, a swallowed failure, a fail-open gate, a placeholder or a development default standing
// on a real code path, outside the test paths.
// A candidate is a lead for a reader, never a verdict: the skill decides whether it reaches the real path and what it is.
// Test paths are read from the scanned file's repository root (the nearest folder above it holding .git), else from the
// working directory when the file sits inside it, else from the parent of the argument that reached it.
// With --deployed the paths hold files as a deployment serves them (bundles, public files, saved headers): every text file
// is read, whatever its name or folder, for the hosts it names, since a build can inline a host its source reads from a
// variable.
// Usage: node scan.mjs <paths...> [--test-glob <glob>]... [--json] | node scan.mjs <paths...> --deployed [--json]
// Exit codes: 0 no candidate; 3 one or more candidates; 4 nothing was scanned, every file having read as a test path
// (or, with --deployed, no text file being found); 2 usage or an unreadable input.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node scan.mjs <paths...> [--test-glob <glob>]... [--json]\n       node scan.mjs <paths...> --deployed [--json]';
export const KINDS = Object.freeze(['mock-import', 'double-name', 'not-implemented', 'swallow', 'fail-open', 'placeholder-return', 'dev-default', 'placeholder-host', 'dev-host']);

export class InputError extends Error {}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build']);
const SOURCE = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.py', '.go', '.java', '.kt', '.kts', '.scala', '.cs', '.rb', '.rs', '.php', '.swift']);
// The folders whose files are tests or their fixtures, never a real path. The same list as re0-readme's audit.mjs;
// paperthin's scripts/gates/guide.test.cjs fails when the two differ.
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'fixtures', '__fixtures__']);
const TEST_FILES = [/\.test\.[^/]+$/, /\.spec\.[^/]+$/, /^test_[^/]*\.py$/, /_test\.py$/, /_test\.go$/, /^conftest\.py$/];

// A glob without a slash matches any one path segment, as in .gitignore; with a slash it matches the whole path.
export function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      out += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^$\{}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + out + '$');
}

export function isTestPath(rel, globs = []) {
  const segments = rel.split('/');
  const name = segments.at(-1);
  if (segments.slice(0, -1).some((s) => TEST_DIRS.has(s))) return true;
  if (TEST_FILES.some((re) => re.test(name))) return true;
  return globs.some((glob) => {
    const re = globToRegExp(glob);
    return glob.includes('/') ? re.test(rel) : segments.some((s) => re.test(s));
  });
}

// Values a failure is commonly turned into: an empty collection, null, a boolean, an empty string, zero, or a named default.
const JS_DEFAULT = '(?:\\[\\s*\\]|\\{\\s*\\}|null|undefined|nil|true|false|\x27\x27|""|\x60\x60|-?[01]|new\\s+(?:Map|Set|Array)\\(\\s*\\)|[\\w$.]*(?:default|fallback|empty)[\\w$]*)';
const JS_RETURN = new RegExp('(?:^|[\\s;{])return(?:\\s+' + JS_DEFAULT + ')?\\s*(?:;|\\}|$)', 'im');
const JS_ARROW_VALUE = new RegExp('^' + JS_DEFAULT + '\\s*\\)');
const PY_RETURN = /^\s*return(?:\s+(?:None|True|False|\[\s*\]|\{\s*\}|\(\s*\)|''|""|-?[01]|set\(\)|dict\(\)|list\(\)|\w*(?:default|fallback|empty)\w*))?\s*(?:#.*)?$/i;
// A call that only reports a failure, so a handler made of nothing else lets the failure fall through.
const LOG_CALL = /^(?:(?:this|self)\.)?(?:console|logging|logger|_logger|log|LOGGER|LOG)\.\w+\s*\(|^print\s*\(/;

// A setting read from the environment, the match ending just after its name.
const ENV_READS = [
  /\b(?:process\.env|import\.meta\.env|Bun\.env)\.([A-Za-z_]\w*)/g,
  /\b(?:process\.env|import\.meta\.env|Bun\.env)\[\s*['"`](\w+)['"`]\s*\]/g,
  /(?:\bgetenv(?:\(\)\.getOrDefault)?|\benviron\.get|\benviron\.setdefault|\bENV\.fetch|\bDeno\.env\.get|\benv::var|(?<![\w.$])env)\(\s*['"](\w+)['"]/g,
  /\bENV\[\s*['"](\w+)['"]\s*\]/g,
];
// The string a read falls back to when its variable is unset: after ||, ??, ?:, or, a default argument or unwrap_or,
// on the same line or the lines after it.
const ENV_FALLBACK = /^\s*\)?\s*(?:\|\||\?\?|\?:|\bor\b|,\s*(?:default\s*=\s*)?|\.unwrap_or(?:_else)?\(\s*(?:\|_\|\s*)?)\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/;
const SECRET_NAME = /(?:^|_)(?:SECRET|PASSWORD|PASSWD|PASS|TOKEN|KEY|APIKEY|SALT|CREDENTIALS?|PRIVATE)(?:_|$)/i;
const DEV_VALUE = /(?:^|[^\w.-])(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1)(?![\w.-])|\.(?:local|localhost|test)(?![\w.-])|(?:^|[^a-z0-9])(?:change[-_ ]?me|changeit|secret|password|passwd|dev|development|test(?:ing)?|dummy|insecure|placeholder|sample|fake|mock|todo|x{3,}|admin|letmein)(?![a-z0-9])|^[prs]k_test_/i;
// A host reserved for documentation (RFC 2606): no real service answers there, so a fallback to it fails at the first call.
const PLACEHOLDER_HOST = /\.(?:example|invalid)(?![\w.-])|\bexample\.(?:com|org|net)\b/i;

// The kind a fallback value earns: a development default for a local address or a sample value, or any value when the
// setting names a secret; a placeholder host for a reserved documentation host; else none.
const fallbackKind = (name, value) => {
  if (DEV_VALUE.test(value) || (SECRET_NAME.test(name) && value !== '')) return 'dev-default';
  return PLACEHOLDER_HOST.test(value) ? 'placeholder-host' : null;
};

// A host named in a served file: the name after // (also written \/\/ inside JSON, or %2F%2F when a query carries a
// return address), or a bare loopback name.
const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const SERVED_HOST = new RegExp('(?<=//|\\\\/\\\\/|%2F%2F)(?:\\[::1\\]|' + LABEL + '(?:\\.' + LABEL + ')*)|(?<![\\w.-])(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)(?![\\w-])', 'gi');
// A host that answers only on the machine or network it runs from: loopback, the private and link-local ranges (RFC 1918,
// RFC 3927) and the names RFC 6761, RFC 6762 and RFC 8375 reserve for local use, .internal included.
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2})$|\.(?:localhost|local|test|internal|home\.arpa)$/i;
// A host whose name carries a development label as a whole word between dots or hyphens, short of its last label, since
// a top-level domain such as .dev names no development host.
const DEV_LABEL = /(?:^|[.-])(?:dev|development|staging|stage|test|testing|tmp|temp|preview|sandbox)(?=[.-]|\d)/i;

// The kind a host in a served file earns: a development host for a local or development-labelled name, a placeholder host
// for a reserved documentation host, else none. A dotless name after // is a path or a comment, never a host.
const servedHostKind = (host) => {
  if (LOCAL_HOST.test(host)) return 'dev-host';
  if (!host.includes('.')) return null;
  if (PLACEHOLDER_HOST.test(host)) return 'placeholder-host';
  return DEV_LABEL.test(host) ? 'dev-host' : null;
};

// Every local, development or documentation host a served file names. A minified file is one long line, so each hit
// carries its host and the text around it rather than the whole line.
export function scanServed(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const hits = [];
  for (const m of text.matchAll(SERVED_HOST)) {
    const kind = servedHostKind(m[0]);
    if (!kind) continue;
    const around = text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60).replace(/\s+/g, ' ').trim();
    hits.push({ line: lineOf(starts, m.index), kind, host: m[0], evidence: around });
  }
  return hits;
}

const LINE_RULES = [
  ['mock-import', /\bunittest\.mock\b|^\s*from\s+unittest\s+import\s+.*\bmock\b|^\s*(?:import|from)\s+mock\b/],
  ['mock-import', /\b(?:jest|vi)\.(?:mock|doMock)\s*\(/],
  ['mock-import', /(?:\bfrom\s+|\brequire\(\s*|\bimport\(\s*|^\s*import\s+)['"](?:sinon|testdouble|nock|msw)(?:\/[^'"]*)?['"]/],
  ['mock-import', /["'][\w./-]*\/gomock["']/],
  ['mock-import', /^\s*import\s+(?:static\s+)?org\.mockito\b/],
  ['double-name', /\b(?:class|interface|struct|type|function|def|const|let|var|fn|enum|record|object|func\s+(?:\([^)]*\)\s*)?)\s*\*?\s*(?:(?:Fake|Stub|Mock|Dummy)(?![a-z])|(?:fake|stub|mock|dummy)_)\w*/],
  ['not-implemented', /\braise\s+NotImplementedError\b|\b(?:throw|panic)\b.*\bnot\s+implemented\b|\b(?:todo|unimplemented)!\s*\(/i],
  ['placeholder-return', /\breturn\b.*\b(?:TODO|FIXME|placeholder)\b/i],
  // Debug mode switched on, or a certificate check switched off, in the code itself.
  ['dev-default', /^\s*(?:export\s+)?(?:(?:const|let|var)\s+)?DEBUG\s*=\s*[Tt]rue\b|[(,]\s*debug\s*=\s*True\b/],
  ['dev-default', /\brejectUnauthorized\s*:\s*false\b|\bNODE_TLS_REJECT_UNAUTHORIZED\b['"\]]*\s*=\s*['"]?0|\bInsecureSkipVerify\s*:\s*true\b|\bverify\s*=\s*False\b|\bssl\._create_unverified_context\b|\bCERT_NONE\b/],
];

// A gate that answers yes when the key, secret or setting it checks is missing. The checked name must read as a key or a
// setting, so an ordinary emptiness check (if (!list) return true) is no candidate.
const OPERAND = '([\\w$.]+(?:\\([^)\\n]*\\)|\\[[^\\]\\n]*\\])?)';
const JS_GATE = new RegExp('\\bif\\s*\\(\\s*(?:!\\s*' + OPERAND + '|' + OPERAND + '\\s*===?\\s*(?:null|undefined|\x27\x27|""))\\s*\\)\\s*\\{?\\s*return\\s+(?:true|next\\(\\s*\\))(?![\\w$])', 'g');
const PY_GATE = new RegExp('^[ \\t]*if\\s+(?:not\\s+' + OPERAND + '|' + OPERAND + '\\s+is\\s+None|' + OPERAND + '\\s*==\\s*(?:None|\x27\x27|""))\\s*:\\s*(?:#[^\\n]*\\s*)?return\\s+True\\b', 'gm');
const keyLike = (operand) => {
  if (/\b(?:process\.env|import\.meta\.env|environ|getenv|ENV)\b/.test(operand)) return true;
  const name = operand.replace(/[([].*$/, '').split('.').at(-1);
  return /^[A-Z][A-Z0-9_]+$/.test(name) || /key|token|secret|passw|credential|signature|cert|auth(?!or)|setting|config/i.test(name);
};

const OPENERS = { '(': ')', '[': ']', '{': '}' };

function lineOf(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

// The index just past the string, comment or bracketed group that starts at i, or i + 1 for any other character. A group
// counts only its own bracket kind, skipping strings and comments, so a stray bracket of another kind cannot end it.
function skip(text, i, py) {
  const c = text[i];
  if (py ? c === '#' : c === '/' && text[i + 1] === '/') {
    const end = text.indexOf('\n', i);
    return end === -1 ? text.length : end;
  }
  if (!py && c === '/' && text[i + 1] === '*') {
    const end = text.indexOf('*/', i + 2);
    return end === -1 ? text.length : end + 2;
  }
  if (c === '"' || c === "'" || (!py && c === '`')) {
    let j = i + 1;
    for (; j < text.length && text[j] !== c; j++) if (text[j] === '\\') j++;
    return j + 1;
  }
  const close = OPENERS[c];
  if (close) {
    let j = i + 1;
    while (j < text.length && text[j] !== close) j = text[j] in OPENERS && text[j] !== c ? j + 1 : skip(text, j, py);
    return j + 1;
  }
  return i + 1;
}

// True when a handler body holds nothing but comments and calls that only log (and, in Python, pass or ...), so the
// failure it caught falls through to the code after it.
function onlyLogs(body, py) {
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (/[\s;]/.test(c)) i++;
    else if (py ? c === '#' : c === '/' && (body[i + 1] === '/' || body[i + 1] === '*')) i = skip(body, i, py);
    else if (py && /^(?:pass|\.\.\.)(?![\w.])/.test(body.slice(i))) i += body.startsWith('pass', i) ? 4 : 3;
    else {
      const log = body.slice(i).match(LOG_CALL);
      if (!log) return false;
      i = skip(body, i + log[0].length - 1, py);
    }
  }
  return true;
}

const firstLine = (body) => body.split('\n').map((l) => l.trim()).find((l) => l && !/^(?:\/\/|\/\*|\*|#)/.test(l)) ?? '';

function braceSwallows(text, starts, lines, hits) {
  const evidence = (at, body) => {
    const inner = JS_RETURN.test(body) ? body.match(JS_RETURN)[0].trim() : firstLine(body);
    return (lines[lineOf(starts, at) - 1].trim() + (body.includes('\n') && inner ? ' ... ' + inner : '')).slice(0, 160);
  };
  for (const m of text.matchAll(/(?<![\w$.])catch\s*(?:\([^)]*\))?\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const body = text.slice(open + 1, skip(text, open, false) - 1);
    if (JS_RETURN.test(body) || onlyLogs(body, false)) hits.push({ line: lineOf(starts, m.index), kind: 'swallow', evidence: evidence(m.index, body) });
  }
  for (const m of text.matchAll(/\.catch\s*\(\s*(?:async\s+)?(?:\([^)]*\)|[\w$]+)?\s*=>\s*/g)) {
    const at = m.index + m[0].length;
    const body = text[at] === '{' ? text.slice(at + 1, skip(text, at, false) - 1) : null;
    const swallows = body === null ? JS_ARROW_VALUE.test(text.slice(at)) : JS_RETURN.test(body) || onlyLogs(body, false);
    if (swallows) hits.push({ line: lineOf(starts, m.index), kind: 'swallow', evidence: lines[lineOf(starts, m.index) - 1].trim().slice(0, 160) });
  }
}

// A Python block is the inline statement after its colon, or the lines indented deeper than its header.
const indent = (line) => line.match(/^\s*/)[0].length;
function block(lines, i, header) {
  const body = [];
  if (header.inline && !header.inline.startsWith('#')) return [header.inline];
  for (let j = i + 1; j < lines.length; j++) {
    if (!lines[j].trim() || lines[j].trim().startsWith('#')) continue;
    if (indent(lines[j]) <= header.indent) break;
    body.push(lines[j]);
  }
  return body;
}

// A Python except swallows when it returns a default or holds nothing but pass and logging.
function pythonSwallows(lines, hits) {
  lines.forEach((line, i) => {
    const m = line.match(/^(\s*)except\b[^:]*:\s*(.*)$/);
    if (!m) return;
    const body = block(lines, i, { indent: m[1].length, inline: m[2] });
    const ret = body.find((stmt) => PY_RETURN.test(stmt));
    if (ret !== undefined) hits.push({ line: i + 1, kind: 'swallow', evidence: (line.trim() + (ret === m[2] ? '' : ' ... ' + ret.trim())).slice(0, 160) });
    else if (body.length && onlyLogs(body.join('\n'), true)) hits.push({ line: i + 1, kind: 'swallow', evidence: (line.trim() + (body[0] === m[2] ? '' : ' ... ' + body[0].trim())).slice(0, 160) });
  });
}

// Fields of a Python settings class (a class whose name or bases name Settings or Config) that default to a development or
// placeholder value; only the class's own field lines count, not the bodies of its methods.
function settingsDefaults(lines, hits) {
  lines.forEach((line, i) => {
    const m = line.match(/^(\s*)class\s+(\w+)\s*(?:\(([^)]*)\))?\s*:/);
    if (!m || !/Settings|Config/.test(m[2] + ' ' + (m[3] ?? ''))) return;
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim() || lines[j].trim().startsWith('#')) continue;
      if (indent(lines[j]) <= m[1].length) break;
      body.push(j);
    }
    const fieldIndent = body.length ? indent(lines[body[0]]) : 0;
    for (const j of body) {
      if (indent(lines[j]) !== fieldIndent) continue;
      const f = lines[j].match(/^\s*(\w+)\s*(?::[^=\n]+)?=\s*(?:Field\(\s*(?:default\s*=\s*)?)?[rbu]?(['"])((?:\\.|(?!\2)[^\\])*)\2/);
      const kind = f && fallbackKind(f[1], f[3]);
      if (kind) hits.push({ line: j + 1, kind, evidence: lines[j].trim().slice(0, 160) });
    }
  });
}

// A setting read from the environment that falls back to a development or placeholder value, the fallback on the same line
// or the lines after the read.
function envFallbacks(text, starts, lines, hits) {
  for (const re of ENV_READS) {
    for (const m of text.matchAll(re)) {
      const fallback = text.slice(m.index + m[0].length).match(ENV_FALLBACK);
      const kind = fallback && fallbackKind(m[1], fallback[2]);
      if (!kind) continue;
      const line = lineOf(starts, m.index);
      const spans = fallback[0].includes('\n');
      hits.push({ line, kind, evidence: (lines[line - 1].trim() + (spans ? ' ... ' + fallback[1] + fallback[2] + fallback[1] : '')).slice(0, 160) });
    }
  }
}

function gates(text, starts, lines, py, hits) {
  for (const m of text.matchAll(py ? PY_GATE : JS_GATE)) {
    const operand = m.slice(1).find((g) => g !== undefined);
    if (!keyLike(operand)) continue;
    const line = lineOf(starts, m.index + m[0].search(/\S/));
    hits.push({ line, kind: 'fail-open', evidence: (lines[line - 1].trim() + (m[0].trim().includes('\n') ? ' ... ' + m[0].trim().split('\n').at(-1).trim() : '')).slice(0, 160) });
  }
}

export function scanText(text, ext) {
  const py = ext === '.py';
  const lines = text.split(/\r?\n/);
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const hits = [];
  lines.forEach((line, i) => {
    for (const [kind, re] of LINE_RULES) if (re.test(line)) hits.push({ line: i + 1, kind, evidence: line.trim().slice(0, 160) });
  });
  if (py) {
    pythonSwallows(lines, hits);
    settingsDefaults(lines, hits);
  } else braceSwallows(text, starts, lines, hits);
  envFallbacks(text, starts, lines, hits);
  gates(text, starts, lines, py, hits);
  const seen = new Set();
  return hits
    .sort((a, b) => a.line - b.line || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind))
    .filter((hit) => !seen.has(hit.line + ':' + hit.kind) && seen.add(hit.line + ':' + hit.kind));
}

const toPosix = (path) => path.split(sep).join('/');
const inside = (from, path) => {
  const rel = relative(from, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

// The nearest folder at or above start that holds .git, or null.
function repositoryRoot(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

// The path a test convention is read against: from the repository root, so neither the working directory nor a folder
// above the repository decides what is a test; with no repository, from the working directory when the file sits inside
// it, else from the parent of the argument that reached it, so a scanned tests/ folder still counts as tests.
function conventionPath(file, arg, root) {
  if (root) return toPosix(relative(root, file));
  if (inside(process.cwd(), file)) return toPosix(relative(process.cwd(), file));
  return toPosix(relative(dirname(arg), file));
}

// A candidate's file as printed: from the working directory when the file sits inside it, else in full.
const shownPath = (file) => toPosix(inside(process.cwd(), file) ? relative(process.cwd(), file) : file);

const readable = (what, read) => {
  try {
    return read();
  } catch (error) {
    if (typeof error.code === 'string') throw new InputError('cannot read ' + what + ' (' + error.code + ')');
    throw error;
  }
};

// Source files under the scope, or, for a deployment, every file but those under .git.
function walk(dir, files, deployed) {
  for (const entry of readable(dir, () => readdirSync(dir, { withFileTypes: true }))) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (deployed ? entry.name !== '.git' : !SKIP_DIRS.has(entry.name)) walk(full, files, deployed);
    } else if (entry.isFile() && (deployed || SOURCE.has(extname(entry.name)))) files.push(full);
  }
}

export function scan(paths, { testGlobs = [], deployed = false } = {}) {
  const candidates = [];
  let scanned = 0;
  let testFiles = 0;
  let binaryFiles = 0;
  for (const raw of paths) {
    const arg = resolve(raw);
    if (!existsSync(arg)) throw new InputError('no such path: ' + raw);
    const isDir = statSync(arg).isDirectory();
    const root = repositoryRoot(isDir ? arg : dirname(arg));
    const files = [];
    if (isDir) walk(arg, files, deployed);
    else files.push(arg);
    for (const file of files.sort()) {
      if (!deployed && isTestPath(conventionPath(file, arg, root), testGlobs)) {
        testFiles++;
        continue;
      }
      const bytes = readable(file, () => readFileSync(file));
      if (deployed && bytes.includes(0)) {
        binaryFiles++;
        continue;
      }
      scanned++;
      const text = bytes.toString('utf8');
      const hits = deployed ? scanServed(text) : scanText(text, extname(file));
      for (const hit of hits) candidates.push({ file: shownPath(file), ...hit });
    }
  }
  return deployed ? { scanned, binaryFiles, deployed, candidates } : { scanned, testFiles, testGlobs, candidates };
}

export function format(result) {
  const out = result.candidates.map((c) => c.file + ':' + c.line + '  ' + c.kind + '  ' + c.evidence);
  const skipped = result.deployed ? result.binaryFiles + ' binary file(s) skipped' : result.testFiles + ' test file(s) skipped';
  out.push(result.candidates.length + ' candidate(s) in ' + result.scanned + ' file(s); ' + skipped);
  return out.join('\n');
}

export function main(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      'test-glob': { type: 'string', multiple: true, default: [] }, deployed: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' },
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
  if (!positionals.length) {
    console.error('name at least one file or directory\n' + USAGE);
    return 2;
  }
  if (values.deployed && values['test-glob'].length) {
    console.error('a deployed scope has no test paths, so --deployed takes no --test-glob\n' + USAGE);
    return 2;
  }
  let result;
  try {
    result = scan(positionals, { testGlobs: values['test-glob'], deployed: values.deployed });
  } catch (error) {
    if (error instanceof InputError) {
      console.error('scan: ' + error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  console.log(values.json ? JSON.stringify(result) : format(result));
  if (result.candidates.length) return 3;
  if (result.deployed && !result.scanned) {
    console.error('scan: no text file in scope (' + result.binaryFiles + ' binary), so nothing was scanned; save the served text files (bundles, public files, headers) and scan those');
    return 4;
  }
  if (result.testFiles && !result.scanned) {
    console.error('scan: every file in scope read as a test path, so nothing was scanned; run from the repository root and check each --test-glob');
    return 4;
  }
  return 0;
}

// An installed skill is often a link to its source folder; Node resolves import.meta.url through the link while argv keeps
// the link path, so both sides are compared as real paths or a call through the link exits 0 having done nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
