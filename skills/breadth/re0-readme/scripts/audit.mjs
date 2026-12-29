#!/usr/bin/env node
// Report the lines of a repository's README.md written for an agent or in a second language, the lines of its AGENTS.md
// written for a person, a skills repository's shipped skills its README never names, the manifests (package.json, plugin
// and marketplace files, agents/openai.yaml) whose names, addresses, skill lists or descriptions disagree with the
// repository or with README's language, documents spread over the repository that no README section lists together, and the
// llms.txt entries a web chat cannot fetch. With --host it audits the GitHub About (description, topics, homepage) against
// the manifests and README, and with --fix writes it as their projection.
// The rules are one table with stable ids; every matching rule is reported, sorted by file, line and id.
// Usage: node audit.mjs [<repo-root>] [--kind app|cli|library|skills] [--loop-dir <name>]... [--since <commit>] [--strict] [--json] [--rules]
//        node audit.mjs [<repo-root>] --host <owner/repo> [--kind app|cli|library|skills] [--fix] [--strict] [--json]
// Exit codes: 0 no fail finding; 1 a fail finding, any finding under --strict, or no AGENTS.md; 2 usage or an unreadable input.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const KINDS = Object.freeze(['app', 'cli', 'library', 'skills']);
const USAGE = 'usage: node audit.mjs [<repo-root>] [--kind ' + KINDS.join('|') + '] [--loop-dir <name>]... [--since <commit>] [--strict] [--json] [--rules]\n'
  + '       node audit.mjs [<repo-root>] --host <owner/repo> [--kind ' + KINDS.join('|') + '] [--fix] [--strict] [--json]';

export class InputError extends Error {}

const GH_MISSING = 'gh not found: --host reads and writes a GitHub repository through the signed-in GitHub CLI';
const COMMUNITY = ['readme', 'code_of_conduct', 'contributing', 'license', 'security', 'issue_template', 'pull_request_template'];

function fetchImage(url) {
  const result = spawnSync('curl', ['-fsSL', url], { maxBuffer: 20 * 1024 * 1024 });
  if (result.status !== 0 || !Buffer.isBuffer(result.stdout)) throw new InputError('cannot fetch social preview');
  return result.stdout;
}

export function readHost(name, run = spawnSync, fetcher = fetchImage) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name)) throw new InputError('expected owner/repo');
  const [owner, repo] = name.split('/');
  const call = (args) => {
    const result = run('gh', args, { encoding: 'utf8' });
    if (result.error?.code === 'ENOENT') throw new InputError(GH_MISSING);
    if (result.status !== 0) throw new InputError('gh api failed: ' + (result.stderr || 'unknown error'));
    try { return JSON.parse(result.stdout); } catch { throw new InputError('gh api returned invalid JSON'); }
  };
  const info = call(['api', 'repos/' + name]);
  const readme = call(['api', 'repos/' + name + '/readme']);
  const community = call(['api', 'repos/' + name + '/community/profile']);
  const graph = call(['api', 'graphql', '-f', 'query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){usesCustomOpenGraphImage openGraphImageUrl}}', '-f', 'owner=' + owner, '-f', 'name=' + repo]);
  const preview = graph?.data?.repository;
  if (!(typeof info.description === 'string' || info.description === null) || !Array.isArray(info.topics) || !info.topics.every(t => typeof t === 'string') || !(typeof info.homepage === 'string' || info.homepage === null) || readme.encoding !== 'base64' || typeof readme.content !== 'string' || !community.files || !COMMUNITY.filter(k => k !== 'security').every(k => Object.hasOwn(community.files, k)) || typeof preview?.usesCustomOpenGraphImage !== 'boolean' || typeof preview.openGraphImageUrl !== 'string') throw new InputError('host response missing required fields');
  let image;
  if (preview.usesCustomOpenGraphImage) {
    try { image = fetcher(preview.openGraphImageUrl); } catch (error) { throw new InputError('cannot fetch social preview: ' + error.message); }
    if (!Buffer.isBuffer(image)) throw new InputError('social preview is not bytes');
  }
  return { description: info.description, topics: info.topics, homepage: info.homepage, readme: Buffer.from(readme.content, 'base64').toString('utf8'), community: community.files, customPreview: preview.usesCustomOpenGraphImage, previewUrl: preview.openGraphImageUrl, image };
}

function dimensions(b) {
  if (!Buffer.isBuffer(b)) return null;
  if (b.length >= 24 && b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) && b.toString('ascii',12,16) === 'IHDR') return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b.length >= 10 && ['GIF87a','GIF89a'].includes(b.toString('ascii',0,6))) return [b.readUInt16LE(6), b.readUInt16LE(8)];
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 3 < b.length) {
      if (b[i++] !== 0xff) return null;
      while (b[i] === 0xff) i++;
      const marker = b[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (i + 2 > b.length) break;
      const length = b.readUInt16BE(i);
      if (length < 2 || i + length > b.length) break;
      if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker) && length >= 7) return [b.readUInt16BE(i+5), b.readUInt16BE(i+3)];
      i += length;
    }
  }
  return null;
}


// The manifests the audit reads, in the order a field is taken for the hosted About.
export const MANIFESTS = Object.freeze(['package.json', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.codex-plugin/plugin.json', '.cursor-plugin/plugin.json', '.agents/plugins/marketplace.json', 'plugin.json']);
export const HOST_MANIFESTS = MANIFESTS;

// Where a manifest keeps a description and keywords: its top level, and in a marketplace file also its metadata and each
// plugin it lists. Each place is named, so a disagreement points at the one to fix. A place takes keywords where its
// registry reads them: a package or plugin file at its top level, the Claude marketplace file on each plugin it lists. The
// other marketplace file's plugins are held to the keyword set only once one carries keywords.
const isMarketplace = (file) => file.endsWith('marketplace.json');
function places(file, data) {
  const listed = file === '.claude-plugin/marketplace.json';
  const at = [[file, data, !isMarketplace(file)], [file + ' metadata', data.metadata, false], ...(Array.isArray(data.plugins) ? data.plugins.map((p, i) => [file + ' plugins[' + i + ']', p, listed]) : [])];
  return at.filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v)).map(([where, v, takes]) => ({ where, description: v.description, keywords: v.keywords, takes }));
}
const allPlaces = (manifests) => HOST_MANIFESTS.filter((f) => manifests[f]).flatMap((f) => places(f, manifests[f]));
const firstText = (values) => values.find((v) => typeof v === 'string' && v.trim()) || '';
// The host audit's rule table. "fail" exits 1, "review" asks a person to compare two values and fails only under --strict,
// "option" is a trade-off offered to the owner that never fails.
export const HOST_RULES = Object.freeze([
  { id: 'H1', sev: 'review', why: 'the description reads differently from the README opening' },
  { id: 'H2', sev: 'review', why: 'a topic breaks GitHub\'s topic rules (lowercase letters, digits, hyphens, at most 50 characters)' },
  { id: 'H3', sev: 'review', why: 'more than 20 topics' },
  { id: 'H4', sev: 'review', why: 'no homepage on the page or in the manifests' },
  { id: 'H5', sev: 'option', why: 'no custom social preview, which keeps the default card with live counts' },
  { id: 'H6', sev: 'review', why: 'community profile gaps' },
  { id: 'H7', sev: 'review', why: 'README past 500 KiB' },
  { id: 'H8', sev: 'review', why: 'social preview not a PNG, JPEG or GIF under 1 MB of at least 640x320' },
  { id: 'H9', sev: 'fail', why: 'description missing' },
  { id: 'H10', sev: 'fail', why: 'topics missing while no manifest carries keywords' },
  { id: 'H11', sev: 'fail', why: 'description differs from the first manifest description' },
  { id: 'H12', sev: 'fail', why: 'topics differ from the manifests\' keywords beside the kind\'s fixed topics' },
  { id: 'H13', sev: 'fail', why: 'homepage differs from the first manifest homepage' },
  { id: 'H14', sev: 'fail', why: 'a manifest description is neither the first one nor package.json\'s longDescription' },
  { id: 'H15', sev: 'fail', why: 'a keyword one manifest carries and another manifest taking keywords lacks or carries none of' },
  { id: 'H16', sev: 'fail', why: 'the manifests carry more than the 20 keywords GitHub keeps as topics' },
  { id: 'H17', sev: 'fail', why: 'the description is in another language than README' },
]);
// A topic every repository of a kind carries, whatever its keywords say.
const KIND_TOPICS = { skills: ['agent-skills'], cli: ['cli'], library: [], app: [] };

// GitHub's topic rules: lowercase letters, digits and hyphens, at most 50 characters.
export const toTopic = (word) => String(word).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// The About a repository's manifests imply: the first description any place states and the first manifest homepage,
// and the keywords of every place as topics, with the kind's fixed topics, in first-seen order.
export function projectHost(manifests, kind) {
  const present = HOST_MANIFESTS.filter((f) => manifests[f]);
  const all = allPlaces(manifests);
  const keywords = all.flatMap((p) => (Array.isArray(p.keywords) ? p.keywords : []));
  const topics = [];
  // With no keywords in any manifest the manifests say nothing about topics, so none are projected.
  for (const word of keywords.length ? [...(KIND_TOPICS[kind] || []), ...keywords] : []) {
    const topic = toTopic(word);
    if (topic && topic.length <= 50 && !topics.includes(topic)) topics.push(topic);
  }
  return { description: firstText(all.map((p) => p.description)), topics, homepage: firstText(present.map((f) => manifests[f].homepage)) };
}

// Manifests that disagree with each other: a description in any place that is neither the first one nor its long form,
// and a keyword one place carries that another place taking keywords lacks, or carries none of.
function manifestFindings(manifests, add) {
  const places = allPlaces(manifests);
  const pkg = manifests['package.json'] || {};
  const lead = firstText(places.map((p) => p.description));
  for (const p of places) {
    if (typeof p.description === 'string' && p.description !== lead && p.description !== pkg.longDescription) add('H14', 'Manifests disagree on the description: ' + p.where);
  }
  const withKeywords = places.filter((p) => Array.isArray(p.keywords));
  const all = [...new Set(withKeywords.flatMap((p) => p.keywords.map(toTopic)))];
  for (const p of places.filter((p) => p.takes || Array.isArray(p.keywords))) {
    if (!Array.isArray(p.keywords)) {
      if (all.length) add('H15', 'Manifests disagree on keywords: ' + p.where + ' carries none, missing ' + all.join(', '));
      continue;
    }
    const own = new Set(p.keywords.map(toTopic));
    const lacks = all.filter((k) => !own.has(k));
    if (lacks.length) add('H15', 'Manifests disagree on keywords: ' + p.where + ' lacks ' + lacks.join(', '));
  }
  if (all.length > 20) add('H16', 'More than 20 keywords: GitHub keeps 20 topics, so trim the manifests');
}

// The repository's own GitHub page is no homepage.
const selfPage = (url, name) => !url || new RegExp('^https://github\\.com/' + name.replace(/[.]/g, '\\.') + '(/|#|$)', 'i').test(url);

// Read the manifests the host would show from, through the same gh login; a file the repository lacks is absent.
export function readManifests(name, run = spawnSync) {
  const manifests = {};
  for (const file of HOST_MANIFESTS) {
    const result = run('gh', ['api', 'repos/' + name + '/contents/' + file], { encoding: 'utf8' });
    if (result.status !== 0) continue;
    try {
      const body = JSON.parse(result.stdout);
      manifests[file] = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8'));
    } catch { throw new InputError(file + ' does not parse'); }
  }
  const skills = run('gh', ['api', 'repos/' + name + '/contents/skills'], { encoding: 'utf8' });
  const pkg = manifests['package.json'];
  const kind = skills.status === 0 ? 'skills' : pkg?.bin ? 'cli' : pkg ? 'library' : 'app';
  return { manifests, kind };
}

// Read the same manifests from a local root, so the About projects from manifests a run fixed before they are pushed.
export function readLocalManifests(root) {
  if (!isDir(root)) throw new InputError('not a directory: ' + root);
  const manifests = {};
  for (const file of HOST_MANIFESTS) {
    if (!existsSync(join(root, file))) continue;
    try { manifests[file] = JSON.parse(readFileSync(join(root, file), 'utf8')); } catch { throw new InputError(file + ' does not parse'); }
  }
  return { manifests, kind: detectKind(root) };
}

// What the host serves, beside the manifests from the root when one is given and from the default branch otherwise.
export function readSurface(name, { root, kind } = {}, run = spawnSync, fetcher = fetchImage) {
  const source = root === undefined ? null : readLocalManifests(root);
  const surface = Object.assign(readHost(name, run, fetcher), source ?? readManifests(name, run));
  if (kind !== undefined) surface.kind = kind;
  return surface;
}

// Write the About the manifests imply; returns the gh commands it ran.
export function fixHost(name, surface, run = spawnSync) {
  // Manifests that disagree are no source yet: the audit names the disagreement, and nothing is written until it is fixed.
  const disagreements = [];
  manifestFindings(surface.manifests || {}, (id) => disagreements.push(id));
  if (disagreements.length) return [];
  const want = projectHost(surface.manifests, surface.kind);
  const args = ['repo', 'edit', name];
  if (want.description && want.description !== surface.description) args.push('--description', want.description);
  if (want.homepage && !selfPage(want.homepage, name) && want.homepage !== surface.homepage) args.push('--homepage', want.homepage);
  // Manifests with no keywords say nothing about topics, so the topics on the page stay as they are.
  if (want.topics.length) {
    for (const t of want.topics.filter((t) => !surface.topics.includes(t))) args.push('--add-topic', t);
    for (const t of surface.topics.filter((t) => !want.topics.includes(t))) args.push('--remove-topic', t);
  }
  if (args.length === 3) return [];
  const result = run('gh', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new InputError('gh repo edit failed: ' + (result.stderr || 'unknown error'));
  return [args.join(' ')];
}


// README's opening, the promise a description is held to: its first prose line as GitHub renders it (a <br> is
// a line break and emphasis markers are not text), cut to as many sentences as the description it is compared with.
const splitSentences = (text) => text.match(/[^.!?]*[.!?]+(?=\s|$)/g)?.map((s) => s.trim()) || [text];
export function readmeOpening(readme, description = '') {
  const rendered = (line) => line.replace(/<br\s*\/?>/gi, ' ').replace(/(\*\*|__|\*|_)(?=\S)([^*_]*?\S)\1/g, '$2');
  const opening = rendered(readme.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith('#') && !line.startsWith('[') && !line.startsWith('<')) || '');
  return splitSentences(opening).slice(0, splitSentences(description).length).join(' ') || opening;
}

export function auditHost(surface, { strict = false, name = '' } = {}) {
  const findings = [];
  const options = [];
  const add = (id, text) => findings.push({ id, text, sev: HOST_RULES.find((r) => r.id === id).sev });
  const offer = (id, text) => options.push({ id, text });
  const sentence = readmeOpening(surface.readme, surface.description || '');
  const manifests = surface.manifests || {};
  const want = HOST_MANIFESTS.some((f) => manifests[f]) ? projectHost(manifests, surface.kind) : null;
  if (want) manifestFindings(manifests, add);
  // --fix writes only what the manifests project, so where they project nothing the finding names the write a rewrite makes.
  const edit = 'gh repo edit ' + (name || '<owner/repo>');
  if (!surface.description?.trim()) add('H9', 'Description missing: ' + (want?.description ? '--fix writes the manifest description' : want ? 'add one to the manifests, then --fix writes it' : 'with no manifest --fix writes none, so write the README opening sentence with ' + edit + ' --description "<sentence>"'));
  else if (want?.description && surface.description !== want.description) add('H11', 'Description differs from the manifest description: ' + want.description);
  else if (surface.description !== sentence) add('H1', 'Review description against README opening and claims');
  if (want?.topics.length) {
    const missing = want.topics.filter((t) => !surface.topics.includes(t));
    const extra = surface.topics.filter((t) => !want.topics.includes(t));
    if (missing.length || extra.length) add('H12', 'Topics differ from the manifests\' keywords:' + (missing.length ? ' missing ' + missing.join(', ') : '') + (extra.length ? (missing.length ? ';' : '') + ' extra ' + extra.join(', ') : ''));
  } else if (!surface.topics.length) add('H10', 'Topics missing: with no manifest keywords --fix writes none, so write the topics from labelchk\'s lists the owner approved (re0-readme step 11) ' + (want ? 'as keywords into every manifest that takes keywords, then run --fix' : 'with ' + edit));
  if (want?.homepage && !selfPage(want.homepage, name) && surface.homepage !== want.homepage) add('H13', 'Homepage differs from the manifest homepage: ' + want.homepage);
  const language = readmeLanguage(surface.readme);
  const foreign = foreignWords(surface.description || '', language);
  if (foreign.length) add('H17', 'Description has ' + scriptList(foreign) + ' words in a ' + language + ' README: ' + surface.description);
  if (surface.topics.some(t => !/^[a-z0-9-]+$/.test(t) || t.length > 50)) add('H2', 'Invalid topic');
  if (surface.topics.length > 20) add('H3', 'More than 20 topics');
  if (!surface.homepage && !(want?.homepage && !selfPage(want.homepage, name))) add('H4', 'Homepage missing');
  if (!surface.customPreview) offer('H5', 'Optional: a custom social preview replaces the default card, which shows live stars, forks and contributors; upload one only if the image is worth more than those counts');
  const missing = COMMUNITY.filter(k => !surface.community[k]);
  if (missing.length) add('H6', 'Community profile gaps: ' + missing.join(', '));
  if (Buffer.byteLength(surface.readme) > 500 * 1024) add('H7', 'README exceeds 500 KiB');
  if (surface.customPreview) {
    const size = dimensions(surface.image);
    if (!size || surface.image.length >= 1000000 || size[0] < 640 || size[1] < 320) add('H8', 'Social preview must be PNG, JPEG or GIF under 1 MB and at least 640x320; 1280x640 recommended');
  }
  return { findings, options, ok: !findings.some(f => f.sev === 'fail') && (!strict || findings.length === 0) };
}

const isDir = (path) => existsSync(path) && statSync(path).isDirectory();
// The folders that hold tests and their fixtures, whose files are no part of the product a README describes.
// The same list as demock's scan.mjs; paperthin's scripts/gates/guide.test.cjs fails when the two differ.
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'fixtures', '__fixtures__']);
const subdirs = (dir) => (isDir(dir) ? readdirSync(dir).filter((name) => !name.startsWith('.') && name !== 'node_modules' && isDir(join(dir, name))) : []);

function readPackage(dir) {
  const file = join(dir, 'package.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new InputError(file + ' does not parse: ' + error.message);
    throw error;
  }
}

// The same line is product surface in one kind and drift in another: commands are the product of a CLI, agent
// vocabulary is the subject of a skills catalog, pictures are the product of an app. Read from files, never from prose.
export function detectKind(dir) {
  const has = (path) => existsSync(join(dir, path));
  const skillsAt = (base, depth) => subdirs(base).reduce((n, name) => n + (existsSync(join(base, name, 'SKILL.md')) ? 1 : 0) + (depth > 0 ? skillsAt(join(base, name), depth - 1) : 0), 0);
  const skillFolders = skillsAt(dir, 0) + (has('skills') ? skillsAt(join(dir, 'skills'), 1) : 0);
  const pkg = readPackage(dir);
  if (skillFolders >= 2 && !(pkg && (pkg.bin || pkg.workspaces))) return 'skills';
  const workspaceBin = pkg && pkg.workspaces && has('packages') && subdirs(join(dir, 'packages')).some((name) => readPackage(join(dir, 'packages', name))?.bin);
  if ((pkg && pkg.bin) || workspaceBin) return 'cli';
  if (has('Cargo.toml') && has(join('src', 'main.rs'))) return 'cli';
  if (has('pyproject.toml') && /\[project\.scripts\]/.test(readFileSync(join(dir, 'pyproject.toml'), 'utf8'))) return 'cli';
  if (pkg && (pkg.workspaces || has('apps') || has('index.html') || has('public'))) return 'app';
  if (pkg && (pkg.main || pkg.exports || pkg.module)) return 'library';
  if (has('Cargo.toml') || has('pyproject.toml') || has('go.mod')) return 'library';
  return 'app';
}

// A dot-directory the repository's own .gitignore excludes never exists in a clone, so a README pointing a reader into it
// points at an agent's or a tool's local state. Names come from the repository, never from a list of harnesses.
export function ignoredDotDirs(dir) {
  const file = join(dir, '.gitignore');
  if (!existsSync(file)) return [];
  const names = readFileSync(file, 'utf8').split(/\r?\n/).map((line) => line.trim().replace(/^\//, '').replace(/\/$/, ''));
  return [...new Set(names.filter((name) => /^\.[\w.-]+$/.test(name)))];
}

const escape = (text) => text.replace(/[.*+?^$\{}()|[\]\\]/g, '\\$&');
const LOCAL_FILE = '\\.local\\.(md|json|txt|log|sqlite)\\b|\\*\\.local\\*';
const CHECK_WORDS = /^(\$\s*)?(pnpm|npm|yarn|bun|corepack|npx|cargo|make|go|python3?|uv)\s+(run\s+|-r\s+)?(check|lint|test|typecheck|verify|sweep|walk|gate|audit)/i;
const README_SEV = { app: 'fail', cli: 'note', library: 'note', skills: 'note' };
const AGENTS_SEV = { app: 'fail', cli: 'fail', library: 'fail', skills: 'fail' };
const LLMS_SEV = AGENTS_SEV;
// A reader of another language reads README through the browser's translation, which garbles a sentence that switches
// language whatever the product is, so a README in two languages fails in every kind.
const ONE_LANGUAGE_SEV = { app: 'fail', cli: 'fail', library: 'fail', skills: 'fail' };
// A host loads the agent guide whole every session, up to a cap: one stops adding instruction files once their combined
// size reaches 32 KiB by default, so nested guides along the path share that room, and another's docs target under 200
// lines per file because longer ones reduce adherence. Both counts are the repository's own share, never the whole load.
const GUIDE_BYTES = 32768;
const GUIDE_LINES = 200;
// A reader takes in one heading's list at a glance up to about a dozen entries: the skills-pack README this limit was drawn
// from (measured 2026-12-11) split its skills under one heading per domain, the largest holding 12, and a single-domain
// pack kept its 9 skills under one heading. Past that a list reads as a catalog, so it splits by the job a reader comes with.
const MAX_LISTED = 12;
// A document other folders rest on is one a reader comes looking for: a Markdown or data file linked from Markdown in
// three or more other folders. Once there are more of them than a reader takes in at a glance and they sit in three or
// more top-level places (the root is one), no folder listing leads to them, while a library keeps its documents in two,
// the root and docs/. Of 32 repositories measured 2026-12-29, 20 of them public, two met both, each a repository of
// documents: a company handbook (296 in 5 places), whose owner could not find them from its README, and an open source
// project's community handbook (40 in 12). The nearest below held 7 in 4 places, 71 in 2 and 155 in 1.
const OWNER_FOLDERS = 3;
const OWNER_PLACES = 3;
// Sections that may follow the index: a reader reaches for them, like the index, only after deciding to use the repository.
const CLOSING = /^(status|roadmap|changelog|contribut|licen[cs]e|acknowledg|credits|community|support|security)/i;
// A comparison sentence: a figure right before a comparative and the thing compared against, or a comparative and the
// thing compared against before a figure. A threshold (at or above 60%, more than 72) is no comparison, so the figure
// leads its comparative with at most one word between.
const FIGURE = '\\d[\\d,.]*\\s*(?:ms|s|sec|seconds?|min(?:utes?)?|h(?:ours?)?|KB|MB|GB|%|x|\u00d7|times)(?!\\w)';
const COMPARISON = new RegExp('(?:' + FIGURE + '\\s+(?:[a-z]+\\s+)?(?:faster|slower|cheaper|smaller|fewer|less|more|higher|lower)\\b[^.;]{0,30}\\b(?:than|against)\\b)'
  + '|(?:\\b(?:faster|cheaper|smaller|fewer)\\s+than\\b[^.;]{0,80}' + FIGURE + ')', 'i');

// Severity per kind: "fail" exits 1, "warn" and "note" are reported, "off" is not checked. --strict raises warn and note to fail.
export function buildRules(localDirs) {
  const dirs = localDirs.length ? '(^|[\\s\x60(/])(' + localDirs.map(escape).join('|') + ')/|' : '';
  const rule = (id, file, why, re, sev) => ({ id, file, why, re, sev });
  return [
    rule('R1', 'README.md', 'a check, lint, test or gate command', /(^|[\s\x60])(pnpm|npm|yarn|bun|corepack|npx|cargo|make|go|python3?|uv|poetry|mvn|gradle)\s+(run\s+|-r\s+)?(check|lint|test|typecheck|verify|sweep|walk|gate|audit)[\w:.-]*/i, README_SEV),
    rule('R2', 'README.md', 'a repository script invoked by path that no doc the README links holds as a run\'s repeat command', /(^|[\s\x60])(node|python3?|bash|sh|bun|deno)\s+[\w./-]*scripts\/[\w./-]+/, README_SEV),
    rule('R3', 'README.md', 'a port number', /\b(localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}\b|\bport\s*:?\s*\d{2,5}\b/i, README_SEV),
    rule('R4', 'README.md', 'an environment variable being set or prescribed', /(^|[\s\x60(])[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}=|\b(set|export|give|pass|with)\s+\x60?[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}\x60?(\s|=|$)/, README_SEV),
    rule('R5', 'README.md', 'a loop-state or local-only path', new RegExp(dirs + LOCAL_FILE), README_SEV),
    rule('R6', 'README.md', 'an evidence, capture or transcript path named, not embedded or linked as a doc, picture, sound or video', /(?<![\w-])(evidence|transcripts?|screencasts?|captures?|rollouts?)\/[\w.-]+/i, README_SEV),
    rule('R7', 'README.md', 'loop or harness vocabulary', /\b(checkpoint(ed|s)?|sub-?agents?|context window|compaction|force[- ]with[- ]lease|orphan commit|signed commits?|--porcelain|quality gate|gate is green|gates? (are|were) green)\b/i, { ...README_SEV, skills: 'off' }),
    rule('R8', 'README.md', 'a process obligation on the reader (before committing, must pass, run before)', /\b(before (committing|merging|opening a PR|a commit)|must (be|pass|stay) green|run (this|these|it) before)\b/i, README_SEV),
    rule('R9', 'README.md', 'a code fence whose first command is a check', null, README_SEV),
    rule('R10', 'README.md', 'repeated first-column groups: consider one section per group', null, { app: 'warn', cli: 'warn', library: 'warn', skills: 'warn' }),
    rule('R11', 'README.md', 'status column: consider icons with words and a one-sentence legend', null, { app: 'note', cli: 'note', library: 'note', skills: 'note' }),
    rule('R12', 'README.md', 'mobile support without a phone screenshot', null, { app: 'fail', cli: 'off', library: 'off', skills: 'off' }),
    rule('R13', 'README.md', 'a shipped skill folder whose name the README never gives', null, { app: 'off', cli: 'off', library: 'off', skills: 'fail' }),
    rule('R14', 'README.md', 'one heading lists more than ' + MAX_LISTED + ' shipped skills: split them under a heading per domain', null, { app: 'off', cli: 'off', library: 'off', skills: 'warn' }),
    rule('R15', 'README.md', 'a measured comparison the repository records that README never carries', null, { app: 'note', cli: 'note', library: 'note', skills: 'note' }),
    rule('R16', 'README.md', 'a sentence or table cell in another language than the rest of README', null, ONE_LANGUAGE_SEV),
    rule('R17', 'README.md', 'a sentence that switches language: words of a second language outside code, links, quotes and names', null, ONE_LANGUAGE_SEV),
    rule('R18', 'README.md', 'the documents that ' + OWNER_FOLDERS + ' or more other folders link to lie across the repository, and no README section lists at least ' + MAX_LISTED + ' of them as table rows or list items', null, { app: 'fail', cli: 'fail', library: 'fail', skills: 'fail' }),
    rule('R19', 'README.md', 'the index of the documents stands ahead of a section a new reader needs first', null, { app: 'fail', cli: 'fail', library: 'fail', skills: 'fail' }),
    rule('A1', 'AGENTS.md', 'an image', /!\[[^\]]*\]\([^)]*\.(gif|png|jpe?g|webp|svg)\)|<img\s/i, AGENTS_SEV),
    rule('A2', 'AGENTS.md', 'a badge', /img\.shields\.io|\[!\[/i, AGENTS_SEV),
    rule('A3', 'AGENTS.md', 'a pitch sentence', /\b(imagine|your team will|the best way to|world[- ]class|blazing(ly)? fast|delightful|effortless(ly)?|seamless(ly)?)\b/i, AGENTS_SEV),
    rule('A4', 'AGENTS.md', 'an instruction phrased for a player or end user', /^(press|tap|drag|walk|click)\s+(the\s+)?[A-Z][^\x60{}<>]{0,50}$/im, AGENTS_SEV),
    rule('A5', 'AGENTS.md', 'larger than the ' + GUIDE_BYTES + ' bytes a host loads, so the rest is never read', null, AGENTS_SEV),
    rule('A6', 'AGENTS.md', 'longer than ' + GUIDE_LINES + ' lines, where adherence drops', null, { app: 'warn', cli: 'warn', library: 'warn', skills: 'warn' }),
    rule('L1', 'llms.txt', 'an entry names a file this repository does not have', null, LLMS_SEV),
    rule('L2', 'llms.txt', 'an entry reaches a file of this repository by a relative path or a page, not its absolute raw address', null, LLMS_SEV),
    rule('L3', 'llms-full.txt', 'a full copy of the docs (llms-full.txt) in a skills repository, which a plugin directory\'s validator fetches and can time out on', null, { app: 'off', cli: 'off', library: 'off', skills: 'fail' }),
    rule('L4', 'llms.txt', 'no full copy of the docs (llms-full.txt) beside llms.txt outside a skills repository', null, { app: 'warn', cli: 'warn', library: 'warn', skills: 'off' }),
  ];
}

const decode = (path) => { try { return decodeURIComponent(path); } catch { return path; } };

// llms.txt is the plain-text entry a web chat is handed instead of the repository page. Its reader fetches each entry
// as written: GitHub's robots.txt bars its /raw/ and /tree/ pages, a file page is hundreds of KB of HTML, and a relative
// link resolves against whatever page the reader was handed, so an entry into this repository is its absolute raw
// address. A full copy of every doc in one file (llms-full.txt) hands a chat the whole repository in one fetch, but a
// plugin directory's validator, which lists skills repositories, fetches it too: an llms-full.txt carrying every skill
// (337 KB) made one time out (504 at 47 s with it, 200 at 20 s without). So a skills repository ships llms.txt alone,
// and every other kind ships the full copy beside it.
export function auditLlms(root, kind, rules, repo = repositoryName(root)) {
  const hits = [];
  const add = (id, file, line, text) => {
    const rule = rules.find((r) => r.id === id);
    if (rule.sev[kind] !== 'off') hits.push({ file, line, id, sev: rule.sev[kind], why: rule.why, text });
  };
  const own = (owner, name) => name.toLowerCase() === repo.name.toLowerCase() && (!repo.owner || owner.toLowerCase() === repo.owner.toLowerCase());
  const index = join(root, 'llms.txt');
  if (existsSync(index)) {
    readFileSync(index, 'utf8').split(/\r?\n/).forEach((raw, i) => {
      for (const [, angled, bare] of raw.matchAll(/\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/g)) {
        const target = angled ?? bare;
        // After owner and repository an address holds the ref, then the path; a ref may hold slashes, so each split is a candidate.
        const splits = (rest) => rest.split('/').slice(1).map((_, at, tail) => tail.slice(at).join('/'));
        let paths = null;
        let page = false;
        const rawUrl = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^?#]+)/i.exec(target);
        const pageUrl = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|tree|raw)\/([^?#]+)/i.exec(target);
        if (rawUrl && own(rawUrl[1], rawUrl[2])) paths = splits(rawUrl[3]);
        else if (pageUrl && own(pageUrl[1], pageUrl[2])) [paths, page] = [splits(pageUrl[3]), true];
        else if (!/^[a-z][a-z0-9+.-]*:|^#/i.test(target)) [paths, page] = [[target.replace(/[?#].*$/, '').replace(/^\.?\//, '')], true];
        if (paths === null) continue;
        if (page) add('L2', 'llms.txt', i + 1, target);
        if (!paths.some((path) => path && existsSync(join(root, decode(path))))) add('L1', 'llms.txt', i + 1, target);
      }
    });
  }
  if (existsSync(join(root, 'llms-full.txt'))) add('L3', 'llms-full.txt', 1, statSync(join(root, 'llms-full.txt')).size + ' bytes');
  else if (existsSync(index)) add('L4', 'llms.txt', 1, 'no llms-full.txt beside it');
  hits.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.id.localeCompare(b.id));
  return { file: 'llms', missing: false, hits };
}

// One pass over the file: prose lines and fenced blocks, each fence with its first command line.
const FENCE = /^\s*(\x60{3,}|~{3,})/;
export function parse(text) {
  const lines = [];
  const fences = [];
  let open = null;
  text.split(/\r?\n/).forEach((raw, i) => {
    const n = i + 1;
    if (FENCE.test(raw)) {
      if (open) {
        fences.push(open);
        open = null;
      } else open = { start: n, first: '' };
      lines.push({ n, raw, code: true });
      return;
    }
    if (open) {
      if (!open.first && raw.trim()) open.first = raw.trim();
      lines.push({ n, raw, code: true });
      return;
    }
    lines.push({ n, raw, code: false });
  });
  if (open) fences.push(open);
  return { lines, fences };
}

// A README shows a reader a committed run's result: a picture embedded, and a doc, picture, sound or video linked, are
// what the reader opens, never a path left behind, so R6 reads a line without them. A poster is read before the link
// around it, so a linked video is dropped whole.
const SHOWN = /\.(md|png|jpe?g|gif|webp|svg|mp4|webm|mov|mp3|wav|ogg|flac|m4a)$/i;
const shown = (target) => SHOWN.test(target.replace(/[?#].*$/, ''));
const LINK = (embed) => new RegExp((embed ? '!' : '') + '\\[[^\\]]*\\]\\(\\s*<?([^)\\s>]+)>?(?:\\s+"[^"]*")?\\s*\\)', 'g');
export function withoutShown(raw) {
  return raw
    .replace(LINK(true), (m, target) => (shown(target) ? ' ' : m))
    .replace(LINK(false), (m, target) => (shown(target) ? ' ' : m))
    .replace(/<(?:img|video|audio|source)\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi, (m, target) => (shown(target) ? ' ' : m))
    .replace(/\bhref\s*=\s*["']([^"']+)["']/gi, (m, target) => (shown(target) ? ' ' : m));
}

// README is written in one language, and a reader of another reads it through the browser's translation, which takes a
// sentence in one language whole and garbles one that switches. A language is told apart by its writing system, so two
// languages sharing one (English and Spanish) are never told apart; Chinese and Japanese share Han, so kana counts with it.
const SCRIPTS = Object.freeze([
  ['Latin', /\p{Script=Latin}/u], ['Hangul', /\p{Script=Hangul}/u], ['Han', /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u],
  ['Cyrillic', /\p{Script=Cyrillic}/u], ['Greek', /\p{Script=Greek}/u], ['Arabic', /\p{Script=Arabic}/u], ['Hebrew', /\p{Script=Hebrew}/u],
  ['Devanagari', /\p{Script=Devanagari}/u], ['Thai', /\p{Script=Thai}/u],
]);
const CASED = new Set(['Latin', 'Cyrillic', 'Greek']);
const scriptOf = (letter) => SCRIPTS.find(([, re]) => re.test(letter))?.[0] ?? null;

// The words that carry a text's language, each with its writing system. A word joined to a particle of another script
// ("toolkit이") is one word per script. In a cased script a capitalized word is a name (Claude Code, NVIDIA) and a word holding
// a digit, dot, slash or underscore an identifier (gpt-image-2, skills.sh), so only a lowercase word of two letters or more
// counts there; an uncased script (Hangul, Han) marks no name, so a name written in one is quoted or linked.
export function languageWords(text) {
  const words = [];
  const keep = (run, script) => {
    if (!script) return;
    const letters = [...run].filter((c) => /\p{L}/u.test(c)).length;
    if (CASED.has(script) && (letters < 2 || /[\p{N}._/@:+#]/u.test(run) || /[\p{Lu}\p{Lt}]/u.test(run))) return;
    words.push({ script, word: run.replace(/^['’-]+|['’-]+$/g, '') });
  };
  for (const [token] of text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’._/@:+#-][\p{L}\p{M}\p{N}]+)*/gu)) {
    let run = '';
    let script = null;
    for (const ch of token) {
      const own = /\p{L}/u.test(ch) ? scriptOf(ch) : null;
      if (own && script && own !== script) {
        keep(run, script);
        [run, script] = ['', null];
      }
      script ??= own;
      run += ch;
    }
    keep(run, script);
  }
  return words;
}

// What a reader reads as prose, with what keeps the language it names taken out: code spans, HTML tags (an alt text is no
// sentence), pictures and links (a label names the file, page or language it opens), footnote and admonition markers,
// URLs, and quoted text. An emphasized span written wholly in another script than the given language is a label quoted
// from elsewhere (a button, a menu), and is taken out too.
const EMPHASIS = /(\*\*|__|\*)(?=\S)(.+?)(?<=\S)\1/g;
function plainProse(raw, language = null) {
  return raw.replace(/\x60[^\x60]*\x60/g, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<!--.*?-->|<[^>]+>/g, ' ')
    .replace(/!?\[[^\]]*\]\([^)]*\)|\[[^\]]*\]\[[^\]]*\]|\[\^[^\]]+\]:?|\[![A-Za-z]+\]/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/"[^"]*"|“[^”]*”|‘[^’]*’|«[^»]*»|「[^」]*」|『[^』]*』|„[^“”]*[“”]/g, ' ')
    .replace(EMPHASIS, (m, mark, inner) => {
      const words = languageWords(inner);
      return language && words.length && words.every((w) => w.script !== language) ? ' ' : inner;
    });
}

// Each sentence of README's prose outside code, a table cell's sentences one by one, with the words carrying its language.
// A language switcher, a line linking two or more READMEs, names each language in its own script for readers of the
// others, so it is no sentence of README's language.
export function proseUnits(text, language = null) {
  const units = [];
  for (const { n, raw, code } of parse(text).lines) {
    const trimmed = raw.trim();
    if (code || !trimmed || /^\[[^\]^]+\]:\s/.test(trimmed) || /^\|[\s:|-]+$/.test(trimmed)) continue;
    if ((raw.match(/\]\(\s*<?[^)\s>]*README(?:\.[\w-]+)?\.md\b/gi) ?? []).length >= 2) continue;
    const plain = plainProse(trimmed.replace(/^(?:(?:#{1,6}|[-*+]|\d+[.)]|>)\s+)+/, ''), language);
    const cells = trimmed.startsWith('|') ? plain.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/) : [plain];
    for (const cell of cells) {
      for (const sentence of cell.split(/(?<=[.!?])\s+|(?<=[。！？])|\n/)) {
        const words = languageWords(sentence);
        if (words.length) units.push({ line: n, text: sentence.trim().replace(/\s+/g, ' '), words });
      }
    }
  }
  return units;
}

// README's language is the writing system holding words in the most sentences and cells. Sentences are counted rather
// than letters, since one Hangul syllable or Han character carries what several Latin letters do.
export function readmeLanguage(text) {
  const count = new Map();
  for (const unit of proseUnits(text)) for (const script of new Set(unit.words.map((w) => w.script))) count.set(script, (count.get(script) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}
const scriptList = (words) => [...new Set(words.map((w) => w.script))].join(' and ');

// The words of a short text (a manifest description, the hosted About) in another language than README's.
export function foreignWords(text, language) {
  return language ? languageWords(plainProse(text, language)).filter((w) => w.script !== language) : [];
}

// Each sentence or cell of README in another language than the rest (R16), and each sentence of README's language that
// switches to another (R17). A sentence takes two words or more, so a lone word of another script is a name or a value (a
// language named in its own script), which R17 still finds inside a sentence of README's language.
export function mixedLanguage(text) {
  const language = readmeLanguage(text);
  const hits = [];
  for (const unit of language ? proseUnits(text, language) : []) {
    const other = unit.words.filter((w) => w.script !== language);
    if (!other.length) continue;
    if (other.length < unit.words.length) hits.push({ line: unit.line, id: 'R17', text: (other.map((w) => w.word).join(', ') + ' (' + scriptList(other) + ') in: ' + unit.text).slice(0, 120) });
    else if (other.length >= 2) hits.push({ line: unit.line, id: 'R16', text: (scriptList(other) + ' in a ' + language + ' README: ' + unit.text).slice(0, 120) });
  }
  return { language, hits };
}

// The local Markdown docs a README links, read once: a run doc there holds the command that repeats its run, and that
// command in README is the run's, not an agent's gate.
function linkedDocs(root, text) {
  const paths = [...text.matchAll(/\]\(\s*<?([^)\s>#?]+\.md)/gi), ...text.matchAll(/\bhref\s*=\s*["']([^"'#?]+\.md)/gi)].map((m) => m[1]);
  return [...new Set(paths)].filter((path) => !/^[a-z][a-z0-9+.-]*:/i.test(path) && !outsideRoot(root, path) && existsSync(join(root, path)) && statSync(join(root, path)).isFile()).map((path) => readFileSync(join(root, path), 'utf8'));
}

// A guide kept only as CLAUDE.md is scanned under the AGENTS.md rules, so `as` names the rules a file answers to.
function scan(root, file, kind, rules, as = file) {
  const path = join(root, file);
  if (!existsSync(path)) return { file, missing: true, hits: [] };
  const bytes = readFileSync(path);
  const text = bytes.toString('utf8');
  const { lines, fences } = parse(text);
  const hits = [];
  if (as === 'AGENTS.md') {
    const add = (id, line, detail) => {
      const rule = rules.find((r) => r.id === id);
      if (rule.sev[kind] !== 'off') hits.push({ line, id, sev: rule.sev[kind], why: rule.why, text: detail });
    };
    if (bytes.length > GUIDE_BYTES) {
      // The first byte cut is on the line numbered one more than the newlines before it, whatever the line endings.
      const line = bytes.subarray(0, GUIDE_BYTES).filter((byte) => byte === 0x0a).length + 1;
      add('A5', line, bytes.length + ' bytes, ' + (bytes.length - GUIDE_BYTES) + ' past; a host stops reading at ' + JSON.stringify(lines[line - 1].raw.trim().slice(0, 80)));
    }
    const count = lines.length - (text.endsWith('\n') ? 1 : 0);
    if (count > GUIDE_LINES) add('A6', GUIDE_LINES + 1, count + ' lines');
  }
  const live = rules.filter((r) => r.file === as && r.re && r.sev[kind] !== 'off');
  const docs = as === 'README.md' ? linkedDocs(root, text) : [];
  // Every script a line invokes is a repeat command some linked doc holds.
  const repeats = (r, raw) => [...raw.matchAll(new RegExp(r.re.source, 'g'))].every((m) => docs.some((doc) => doc.includes(m[0].replace(/^[\s\x60]/, ''))));
  for (const line of lines) {
    if (!line.raw.trim()) continue;
    if (line.code && (as === 'AGENTS.md' || kind !== 'app')) continue;
    for (const r of live) {
      if (!r.re.test(r.id === 'R6' ? withoutShown(line.raw) : line.raw)) continue;
      if (r.id === 'R2' && repeats(r, line.raw)) continue;
      hits.push({ line: line.n, id: r.id, sev: r.sev[kind], why: r.why, text: line.raw.trim().slice(0, 120) });
    }
  }
  const r9 = rules.find((r) => r.id === 'R9');
  if (file === 'README.md' && r9.sev[kind] !== 'off') {
    for (const fence of fences) if (CHECK_WORDS.test(fence.first)) hits.push({ line: fence.start, id: 'R9', sev: r9.sev[kind], why: r9.why, text: fence.first.slice(0, 120) });
  }
  if (file === 'README.md' && kind === 'app') {
    // A test's saved copy of some web page is not the product's screen, so test and fixture folders signal no phone.
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).some((entry) => {
      if (entry.name.startsWith('.') || ['node_modules', 'dist', 'build'].includes(entry.name) || TEST_DIRS.has(entry.name)) return false;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return walk(path);
      if (!entry.isFile()) return false;
      if (/^(manifest.*\.webmanifest|manifest\.json|capacitor\.config\.[cm]?[jt]s|app\.json)$/i.test(entry.name)) return true;
      if (!/\.(html?|[cm]?[jt]sx?)$/i.test(entry.name)) return false;
      const content = readFileSync(path, 'utf8');
      return /<meta\b[^>]*\bname\s*=\s*["']viewport["']/i.test(content) || /(?:viewport|width)[^\n]{0,80}\b320\b/i.test(content);
    });
    // Alt text and filenames identify the intended device even when images are remote or composite.
    const phone = lines.some(({ raw, code }) => !code && /(?:!\[[^\]]*(?:phone|mobile)[^\]]*\]\([^)]*\)|!\[[^\]]*\]\([^)]*(?:phone|mobile)[^)]*\)|<img\b[^>]*(?:phone|mobile)[^>]*>)/i.test(raw));
    if (walk(root) && !phone) {
      const rule = rules.find((r) => r.id === 'R12');
      hits.push({ line: 1, id: rule.id, sev: rule.sev[kind], why: rule.why, text: 'README has no phone image' });
    }
  }
  // A skills repository's README is where a user learns what to call, so each shipped skill is named in it, never a sample.
  const r13 = rules.find((r) => r.id === 'R13');
  if (file === 'README.md' && r13.sev[kind] !== 'off') {
    for (const folder of skillFolders(root)) {
      if (!new RegExp('(^|[^a-z0-9-])' + escape(folder.split('/').at(-1)) + '(?![a-z0-9-])', 'i').test(text)) hits.push({ line: 1, id: 'R13', sev: r13.sev[kind], why: r13.why, text: folder });
    }
  }
  // A skills README past a dozen skills under one heading reads as a catalog; a reader finds a skill by the job it does.
  const r14 = rules.find((r) => r.id === 'R14');
  if (file === 'README.md' && r14.sev[kind] !== 'off') {
    const named = skillFolders(root).map((folder) => folder.split('/').at(-1)).map((name) => [name, new RegExp('(^|[^a-z0-9-])' + escape(name) + '(?![a-z0-9-])', 'i')]);
    let heading = null;
    const close = () => {
      if (heading && heading.names.size > MAX_LISTED) hits.push({ line: heading.n, id: 'R14', sev: r14.sev[kind], why: r14.why, text: heading.raw.trim().slice(0, 80) + ': ' + heading.names.size + ' skills' });
    };
    for (const line of lines) {
      if (line.code) continue;
      if (/^#{1,6}\s/.test(line.raw)) { close(); heading = { n: line.n, raw: line.raw, names: new Set() }; continue; }
      if (!heading || !/^\s*(\||[-*+]\s)/.test(line.raw)) continue;
      for (const [name, re] of named) if (re.test(line.raw)) heading.names.add(name);
    }
    close();
  }
  // A win the repository already measured against another tool (a skill's reasons, a reference, a bench note) persuades
  // only where the reader decides, so a comparison sentence whose figures README never repeats is a lead: README carries
  // the win in its Difference, or the sentence compares nothing a reader weighs.
  const r15 = rules.find((r) => r.id === 'R15');
  if (file === 'README.md' && r15.sev[kind] !== 'off') {
    const numbers = (sentence) => [...sentence.matchAll(new RegExp(FIGURE, 'gi'))].map((m) => m[0].match(/\d[\d,.]*/)[0].replace(/[.,]$/, ''));
    const carried = (number) => new RegExp('(^|[^\\d.,])' + escape(number) + '(?![\\d])').test(text);
    for (const doc of measuredDocs(root)) {
      const { lines: docLines } = parse(readFileSync(join(root, doc), 'utf8'));
      for (const line of docLines) {
        if (line.code) continue;
        const sentence = line.raw.split(/(?<=[.;])\s+/).find((s) => COMPARISON.test(s));
        if (sentence && !numbers(sentence).some(carried)) hits.push({ line: 1, id: 'R15', sev: r15.sev[kind], why: r15.why, text: doc + ':' + line.n + ' ' + sentence.trim().slice(0, 100) });
      }
    }
  }
  if (file === 'README.md') {
    for (const hit of mixedLanguage(text).hits) {
      const rule = rules.find((r) => r.id === hit.id);
      if (rule.sev[kind] !== 'off') hits.push({ line: hit.line, id: hit.id, sev: rule.sev[kind], why: rule.why, text: hit.text });
    }
  }
  // A reader who opens a repository for its documents finds one by scanning an index, never by reading the paragraph that
  // happens to link it, so only one section's table rows and list items count.
  if (file === 'README.md') {
    const repository = repositoryName(root);
    const owners = ownerDocs(root, repository);
    const places = new Set(owners.map((path) => (path.includes('/') ? path.split('/')[0] : '.')));
    if (owners.length > MAX_LISTED && places.size >= OWNER_PLACES) {
      const index = fullestSection(lines, owners, repository);
      if (index.listed.size < MAX_LISTED) {
        const rule = rules.find((r) => r.id === 'R18');
        const best = (index.listed.size ? (index.title ? JSON.stringify(index.title) : 'the opening') + ' lists ' + index.listed.size : 'no section lists any') + ' of the ' + owners.length;
        const missing = owners.filter((path) => !index.listed.has(path)).slice(0, MAX_LISTED);
        hits.push({ line: index.line, id: rule.id, sev: rule.sev[kind], why: rule.why, text: best + ', which lie in ' + places.size + ' top-level folders counting the root; the most linked it leaves out: ' + missing.join(', ') });
      } else if (index.before.length) {
        const rule = rules.find((r) => r.id === 'R19');
        hits.push({ line: index.line, id: rule.id, sev: rule.sev[kind], why: rule.why, text: JSON.stringify(index.title) + ' stands ahead of ' + index.before.map(({ title }) => JSON.stringify(title)).join(', ') });
      }
    }
  }
  if (file === 'README.md') {
    const tableRow =(raw) => raw.trim().startsWith('|') ? raw.trim().slice(1).replace(/\|$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim()) : null;
    for (let i = 0; i + 2 < lines.length; i++) {
      const header = !lines[i].code && tableRow(lines[i].raw);
      const separator = !lines[i + 1].code && tableRow(lines[i + 1].raw);
      if (!header || !separator || separator.length !== header.length || !separator.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
      const rows = [];
      let j = i + 2;
      while (j < lines.length && !lines[j].code) {
        const cells = tableRow(lines[j].raw);
        if (!cells || cells.length !== header.length) break;
        rows.push(cells);
        j++;
      }
      const add = (id) => {
        const rule = rules.find((r) => r.id === id);
        hits.push({ line: lines[i].n, id, sev: rule.sev[kind], why: rule.why, text: lines[i].raw.trim().slice(0, 120) });
      };
      if (rows.some((row, index) => index && row[0] && row[0] === rows[index - 1][0])) add('R10');
      if (header.some((label, col) => {
        const values = rows.map((row) => row[col]);
        const unique = new Set(values);
        // Infer status from repeated values in separate blocks when the header does not name it.
        const blocks = values.filter((value, index) => index === 0 || value !== values[index - 1]).length;
        return values.length >= 2 && unique.size >= 2 && unique.size <= 5 && values.every((value) => /^[A-Za-z]+$/.test(value)) && unique.size < values.length && (/^status$/i.test(label) || blocks > unique.size);
      })) add('R11');
      i = j - 1;
    }
  }
  hits.sort((a, b) => a.line - b.line || a.id.localeCompare(b.id));
  return { file, missing: false, lines: lines.length, hits };
}

// The files a host or registry reads before any person opens README: the package manifest, the plugin and marketplace
// manifests and each skill's agents/openai.yaml. One repository answers to one name in all of them, its addresses point
// at its own origin, an explicit skill list matches the folders the plugin ships, and each description is README's
// promise sentence. Whether two sentences say the same is a judgment a person can overrule, so a description warns
// where the others fail.
export const MANIFEST_RULES = Object.freeze([
  { id: 'M1', why: 'a manifest name differs from its expected identifier' },
  { id: 'M2', why: 'a manifest address names another repository of the same owner' },
  { id: 'M3', why: 'a plugin skills list and the skill folders disagree' },
  { id: 'M4', why: 'a skill folder whose agents/openai.yaml is missing or never names $<skill>' },
  { id: 'M5', sev: 'warn', why: 'a manifest description is not README\'s promise' },
  { id: 'M6', why: 'a skill\'s agents/openai.yaml carries keywords, tags or topics, which its schema lacks and the About never shows' },
  { id: 'M7', why: 'a manifest description is in another language than README' },
].map((r) => ({ sev: 'fail', ...r })));
export const normalizeName = (name) => String(name).replace(/^@[^/]+\//, '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function repositoryName(root) {
  const run = spawnSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  const match = run.status === 0 && run.stdout.trim().match(/github\.com[:/]([^/]+)\/([^/]+?)(\.git)?$/);
  return match ? { owner: match[1], name: match[2] } : { owner: null, name: basename(root) };
}

// Skill folders, as paths relative to the root: one level at the root, or up to two below skills/.
export function skillFolders(root) {
  const found = [];
  const walk = (base, rel, depth) => {
    for (const name of subdirs(base)) {
      const path = rel + '/' + name;
      if (existsSync(join(base, name, 'SKILL.md'))) found.push(path);
      else if (depth > 0) walk(join(base, name), path, depth - 1);
    }
  };
  for (const name of subdirs(root)) if (existsSync(join(root, name, 'SKILL.md'))) found.push(name);
  if (isDir(join(root, 'skills'))) walk(join(root, 'skills'), 'skills', 1);
  return found.sort();
}

// The Markdown files where a repository records what it measured, as repository-relative paths: every one but the root
// guides, outside dot folders, dependencies, build output, test fixtures and local scratch (*.local.*).
export function measuredDocs(root) {
  const found = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || ['node_modules', 'dist', 'build'].includes(entry.name)) continue;
      const path = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) { if (!TEST_DIRS.has(entry.name)) walk(join(dir, entry.name), path); continue; }
      if (entry.isFile() && /\.md$/i.test(entry.name) && !/\.local\./i.test(entry.name) && !(rel === '' && GUIDES.includes(entry.name))) found.push(path);
    }
  };
  walk(root, '');
  return found.sort();
}

// The repository-relative paths one line of the Markdown file at `from` links, this repository's own GitHub file pages included.
function linkedPaths(raw, from, repository) {
  const ownPage = repository.owner && new RegExp('^https://github\\.com/' + escape(repository.owner) + '/' + escape(repository.name) + '/(?:blob|tree)/[^/]+/', 'i');
  return [...raw.matchAll(/\]\(\s*<?([^)\s>#?]+)/g), ...raw.matchAll(/^\s*\[[^\]]+\]:\s*<?([^\s>#?]+)/g), ...raw.matchAll(/\bhref\s*=\s*["']([^"'#?]+)/gi)]
    .map((m) => (ownPage ? m[1].replace(ownPage, '/') : m[1]))
    .filter((target) => !/^[a-z][a-z0-9+.-]*:|^\/\//i.test(target))
    .map(decode)
    .map((target) => posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join(posix.dirname(from), target)));
}

// A linked file a reader looks up by its subject. A folder's own guide is reached by opening the folder, a community file
// by the host's tabs, a manifest by its tool, and a file with a date in its path is the record of one day.
const UNOWNED = new Set([...COMMUNITY, 'agents', 'claude', 'skill', 'package']);
function isOwnerDoc(root, path) {
  const [name, ...folders] = path.split('/').reverse();
  if (!/\.(mdx?|json|ya?ml|csv)$/i.test(name) || /\.local\./i.test(name) || /\d{4}-?\d{2}-?\d{2}/.test(path)) return false;
  if (UNOWNED.has(name.replace(/\..*$/, '').toLowerCase().replace(/-/g, '_'))) return false;
  return !folders.some((folder) => folder.startsWith('.') || TEST_DIRS.has(folder)) && existsSync(join(root, path));
}

// The documents that Markdown in OWNER_FOLDERS or more other folders links to, the most widely linked first.
export function ownerDocs(root, repository = repositoryName(root)) {
  const linkers = new Map();
  for (const from of measuredDocs(root)) {
    const folder = posix.dirname(from);
    for (const { raw, code } of parse(readFileSync(join(root, from), 'utf8')).lines) {
      if (code) continue;
      for (const path of linkedPaths(raw, from, repository)) {
        if (posix.dirname(path) === folder) continue;
        if (!linkers.has(path)) linkers.set(path, new Set());
        linkers.get(path).add(folder);
      }
    }
  }
  return [...linkers].filter(([path, folders]) => folders.size >= OWNER_FOLDERS && isOwnerDoc(root, path))
    .sort(([a, inA], [b, inB]) => inB.size - inA.size || a.localeCompare(b)).map(([path]) => path);
}

// The README section whose table rows and list items link the most of the given documents. A section runs from a heading of
// the shallowest level under the title through its subheadings, so an index split by subject is still one section.
function fullestSection(lines, owners, repository) {
  const wanted = new Set(owners);
  const defined = new Map(lines.flatMap(({ raw, code }) => {
    const definition = code ? null : /^\s*\[([^\]]+)\]:\s*<?([^\s>]+)/.exec(raw);
    return definition ? [[definition[1].toLowerCase(), definition[2]]] : [];
  }));
  // A reference link ([text][label] or [label]) is read as the inline link its definition makes it.
  const inlined = (raw) => raw.replace(/\[([^\]]+)\](?:\[([^\]]*)\])?(?![(:[])/g, (whole, text, label) => {
    const target = defined.get((label || text).toLowerCase());
    return target ? '[' + text + '](' + target + ')' : whole;
  });
  const headingOf = ({ raw, code }) => (code ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw));
  const levels = lines.map(headingOf).filter(Boolean).map(([, marks]) => marks.length);
  const titled = levels.length > 1 && !levels.slice(1).includes(levels[0]);
  const sectionLevel = Math.min(...(titled ? levels.slice(1) : levels));
  const sections = [{ line: 1, title: '', listed: new Set() }];
  for (const line of lines) {
    const heading = headingOf(line);
    if (heading && heading[1].length <= sectionLevel) sections.push({ line: line.n, title: heading[2], listed: new Set() });
    if (line.code || !/^\s*(\||[-*+]\s|\d+[.)]\s)/.test(line.raw)) continue;
    for (const path of linkedPaths(inlined(line.raw), 'README.md', repository)) if (wanted.has(path)) sections.at(-1).listed.add(path);
  }
  const fullest = sections.reduce((best, section) => (section.listed.size > best.listed.size ? section : best));
  return { ...fullest, before: sections.slice(sections.indexOf(fullest) + 1).filter(({ title }) => !CLOSING.test(title)) };
}

const strings = (value) => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []);

export function auditManifests(root) {
  const repo = repositoryName(root);
  const gate = join(root, '.readme-gate.json');
  let pluginNamespace;
  if (existsSync(gate)) {
    try {
      pluginNamespace = JSON.parse(readFileSync(gate, 'utf8'))?.pluginNamespace;
    } catch (error) {
      if (error instanceof SyntaxError) throw new InputError('.readme-gate.json does not parse: ' + error.message);
      throw error;
    }
  }
  if (pluginNamespace !== undefined && (typeof pluginNamespace !== 'string' || !/^[a-z][a-z0-9-]*$/.test(pluginNamespace))) {
    throw new InputError('.readme-gate.json pluginNamespace must be a lowercase plugin identifier');
  }
  const hits = [];
  const hit = (id, file, text) => { const rule = MANIFEST_RULES.find((r) => r.id === id); hits.push({ file, line: 1, id, sev: rule.sev, why: rule.why, text }); };
  const folders = skillFolders(root);
  const readme = existsSync(join(root, 'README.md')) ? readFileSync(join(root, 'README.md'), 'utf8') : null;
  const language = readme === null ? null : readmeLanguage(readme);
  for (const file of MANIFESTS) {
    if (!existsSync(join(root, file))) continue;
    let data;
    try {
      data = JSON.parse(readFileSync(join(root, file), 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) throw new InputError(file + ' does not parse: ' + error.message);
      throw error;
    }
    const names = [data.name, ...(Array.isArray(data.plugins) ? data.plugins.map((p) => p?.name) : [])].filter((n) => typeof n === 'string');
    const namespace = posix.basename(file) === 'plugin.json' ? pluginNamespace : undefined;
    const expectedName = namespace ?? repo.name;
    for (const name of names) {
      const matches = namespace === undefined ? normalizeName(name) === normalizeName(expectedName) : name === namespace;
      if (!matches) hit('M1', file, name + ' (expected ' + expectedName + ')');
    }
    if (repo.owner) {
      for (const text of strings(data)) {
        for (const m of text.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=[/#?]|$)/gi)) {
          if (m[1].toLowerCase() === repo.owner.toLowerCase() && m[2].toLowerCase() !== repo.name.toLowerCase()) hit('M2', file, m[0]);
        }
      }
    }
    if (Array.isArray(data.skills)) {
      const listed = data.skills.map((s) => String(s).replace(/^\.\//, '').replace(/\/$/, ''));
      for (const f of folders) if (!listed.includes(f)) hit('M3', file, f + ' is not listed');
      for (const l of listed) if (!folders.includes(l)) hit('M3', file, l + ' is listed but is not a skill folder');
    }
    // A marketplace lists skills per plugin, each path read from that plugin's source, and together its plugins list every
    // skill folder. A plugin whose source is another repository is not this one's to check.
    const local = isMarketplace(file) && Array.isArray(data.plugins) ? data.plugins.map((p, i) => [p, i]).filter(([p]) => p && Array.isArray(p.skills) && (p.source === undefined || (typeof p.source === 'string' && !/^[a-z][a-z0-9+.-]*:/i.test(p.source)))) : [];
    if (local.length) {
      const union = new Set();
      for (const [p, i] of local) {
        for (const entry of p.skills) {
          const l = posix.normalize(posix.join(p.source ?? '', String(entry))).replace(/^\.\//, '').replace(/\/$/, '');
          union.add(l);
          if (!folders.includes(l)) hit('M3', file, 'plugins[' + i + ']: ' + l + ' is listed but is not a skill folder');
        }
      }
      for (const f of folders) if (!union.has(f)) hit('M3', file, f + ' is not listed');
    }
    if (readme !== null) {
      for (const p of places(file, data)) {
        if (typeof p.description !== 'string' || !p.description.trim()) continue;
        const promise = readmeOpening(readme, p.description);
        if (promise && p.description.trim() !== promise) hit('M5', file, p.where + ': ' + p.description.trim() + ' (README: ' + promise + ')');
      }
      // The long form a package keeps beside its description reads in README's language too.
      const described = [...places(file, data).map((p) => [p.where, p.description]), [file + ' longDescription', data.longDescription]];
      for (const [where, description] of described.filter(([, d]) => typeof d === 'string')) {
        const foreign = foreignWords(description, language);
        if (foreign.length) hit('M7', file, where + ' has ' + scriptList(foreign) + ' words in a ' + language + ' README: ' + description.trim().slice(0, 100));
      }
    }
  }
  // Codex reads agents/openai.yaml for a skill's interface, dependencies and policy, none of them a topic, so the About's
  // topics come from the manifests' keywords alone and a topic list written here is a word the keyword set lacks.
  for (const folder of folders) {
    const file = folder + '/agents/openai.yaml';
    const name = folder.split('/').at(-1);
    if (!existsSync(join(root, file))) { hit('M4', file, 'missing'); continue; }
    const yaml = readFileSync(join(root, file), 'utf8');
    if (!yaml.includes('$' + name)) hit('M4', file, 'never names $' + name);
    const topicFields = [...new Set([...yaml.matchAll(/^[ \t]*["']?(keywords|tags|topics)["']?[ \t]*:/gim)].map((m) => m[1].toLowerCase()))];
    if (topicFields.length) hit('M6', file, topicFields.join(', '));
  }
  hits.sort((a, b) => a.file.localeCompare(b.file) || a.id.localeCompare(b.id));
  return { file: 'manifests', missing: false, repository: repo.name, hits };
}
// A file redrafted from scratch can lose what the old one knew. Every link target, URL, inline code span and fenced line
// README.md and the agent guide (AGENTS.md, CLAUDE.md read as it, or the file a link-file AGENTS.md names) held at the given
// commit is looked for in those files now and in the local Markdown files they link; each one found nowhere is a lead to
// place, never a verdict, so it is a note. A prose sentence carries no anchor, so a redraft that drops a rule held only in
// words passes the anchor search: each old sentence of five or more content words is matched against every current
// sentence, and one whose content words no current sentence holds at least KEPT_SHARE of is a lead too. The match counts
// shared words, so a rule reworded with other words is a lead the reader clears, and one kept in the same words is never
// listed. A sentence hard-wrapped across lines is judged per line, so a fragment under five content words goes unchecked.
const GUIDES = ['README.md', 'AGENTS.md', 'CLAUDE.md'];
export const DROP_RULE = Object.freeze({ id: 'D1', why: 'held at the given commit, found in no current guide nor a doc they link' });
export const SENTENCE_RULE = Object.freeze({ id: 'D2', why: 'a sentence held at the given commit whose words no current guide sentence nor a linked doc mostly holds' });
export const NAME_RULE = Object.freeze({ id: 'D3', why: 'names a heading a guide held at the given commit and lacks now, by its anchor or on a line naming the guide, and not its new home' });
const MIN_WORDS = 5;
const KEPT_SHARE = 0.6;
const STOP_WORDS = new Set(('about after also before being both does each every from have here into it\'s just more most must never only other over same some such than that their them then there these they this those through under until very what when where which while will with without would your yours').split(' '));
// A sentence's content words: lowercased words of four letters or more, a possessive, plural or third-person s dropped,
// stop words out.
function contentWords(sentence) {
  const words = (sentence.toLowerCase().replace(/'s\b/g, '').match(/[a-z][a-z'-]{3,}/g) ?? []);
  return new Set(words.filter((w) => !STOP_WORDS.has(w)).map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)));
}
// Prose sentences outside code, per line: links reduced to their visible text, URLs and code spans dropped.
export function sentences(text) {
  const found = [];
  for (const { n, raw, code } of parse(text).lines) {
    if (code) continue;
    const plain = raw.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/https?:\/\/\S+/g, ' ').replace(/\x60[^\x60]*\x60/g, ' ').replace(/^\s*(?:#+|[-*+]|\d+\.)\s+/, '');
    for (const part of plain.split(/(?<=[.!?])\s+/)) {
      const words = contentWords(part);
      if (words.size >= MIN_WORDS) found.push({ line: n, text: part.trim(), words });
    }
  }
  return found;
}
const held = (words, current) => current.some((cur) => [...words].filter((w) => cur.words.has(w)).length >= KEPT_SHARE * words.size);
export function anchors(text) {
  const found = [];
  for (const { n, raw, code } of parse(text).lines) {
    const seen = new Set();
    const add = (value) => { const v = value.trim(); if (v && !seen.has(v)) { seen.add(v); found.push({ line: n, text: v }); } };
    if (code) {
      if (!FENCE.test(raw)) add(raw);
      continue;
    }
    for (const m of raw.matchAll(/\]\(\s*<?([^)\s>]+)/g)) add(m[1]);
    for (const m of raw.matchAll(/\b(?:href|src)\s*=\s*["']([^"']+)["']/gi)) add(m[1]);
    for (const m of raw.matchAll(/https?:\/\/[^\s)<>"'\x60\]]+/g)) add(m[0].replace(/[.,;:!?]+$/, ''));
    for (const m of raw.matchAll(/\x60([^\x60]+)\x60/g)) add(m[1]);
  }
  return found;
}

// A section a guide moves out or renames keeps no link a gate follows from a skill step, a script comment or a doc that
// named it in prose, so each heading a guide held at the given commit and lacks now is looked for in every other file of
// the repository: by its anchor after the guide's file name, or by its title on a line that names the guide. A line that
// also names a file holding that heading now reaches its new home and is not listed. Titles match case and whole words.
export function headings(text) {
  const found = [];
  for (const { raw, code } of parse(text).lines) {
    const m = !code && /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(raw);
    if (!m) continue;
    const title = m[1].replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\x60/g, '').replace(/(\*\*|__|\*|_)(?=\S)([^*_]*?\S)\1/g, '$2').trim();
    const slug = title.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    if (title) found.push({ title, slug });
  }
  return found;
}
// What a title runs on into at either edge: a word character, a hyphen, or a letter of the edge letter's own writing system.
// A Hangul title inside a longer Hangul word (스킬북, 스킬을) is no mention of it, while a Latin title before a Hangul particle
// (Usage를) still is.
const runOn = (letter) => {
  const script = letter && SCRIPTS.find(([, re]) => re.test(letter));
  return '(?:[\\w-]' + (script ? '|' + script[1].source : '') + ')';
};
const ends = (text) => '(?!' + runOn([...text].at(-1)) + ')';
const word = (text) => new RegExp('(?<!' + runOn([...text][0]) + ')' + escape(text) + ends(text), 'u');
function repositoryFiles(root) {
  const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) return [];
  return [...new Set(listed.stdout.split('\0').filter(Boolean))].flatMap((path) => {
    const full = join(root, path);
    if (!existsSync(full) || !statSync(full).isFile() || statSync(full).size > 1024 * 1024) return [];
    const bytes = readFileSync(full);
    return bytes.includes(0) ? [] : [{ path, lines: bytes.toString('utf8').split(/\r?\n/) }];
  });
}
function auditNames(root, oldGuides, read) {
  const gone = oldGuides.flatMap(({ file, text }) => {
    const kept = new Set(headings(read(file)).map((h) => h.title));
    return headings(text).filter((h) => !kept.has(h.title)).map((h) => ({ file, ...h }));
  });
  if (!gone.length) return [];
  const files = repositoryFiles(root);
  const homes = (title) => files.filter((f) => /\.(md|markdown|mdx|txt)$/i.test(f.path) && headings(f.lines.join('\n')).some((h) => h.title === title)).map((f) => f.path);
  const hits = [];
  for (const h of gone) {
    const name = basename(h.file);
    const anchor = new RegExp(escape(name) + '#' + escape(h.slug) + ends(h.slug), 'u');
    const titled = word(h.title);
    const named = new RegExp('(?<![\\w-])' + escape(name.replace(/\.md$/i, '')) + '(?:\\.md)?(?![\\w-])');
    const landed = homes(h.title).filter((path) => path !== h.file).flatMap((path) => [path, basename(path)]);
    for (const f of files) {
      if (f.path === h.file) continue;
      f.lines.forEach((raw, i) => {
        if (!anchor.test(raw) && !(named.test(raw) && titled.test(raw))) return;
        if (landed.some((path) => raw.includes(path))) return;
        hits.push({ file: f.path, line: i + 1, id: NAME_RULE.id, sev: 'note', why: NAME_RULE.why + ' (' + h.file + ' "' + h.title + '")', text: raw.trim().slice(0, 120) });
      });
    }
  }
  return hits;
}

export function auditDropped(root, since) {
  const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (git('rev-parse', '--verify', '--quiet', since + '^{commit}').status !== 0) throw new InputError('not a commit: ' + since);
  const read = (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '');
  const show = (path) => { const old = git('show', since + ':' + path); return old.status === 0 ? old.stdout : null; };
  // The guides at one side: the fixed names, and the file AGENTS.md names when it holds only that name.
  const guides = (agents) => {
    const target = linkName(agents ?? '')?.replace(/^@/, '');
    return target && !GUIDES.includes(target) && !outsideRoot(root, target) ? [...GUIDES, target] : GUIDES;
  };
  const now = guides(read('AGENTS.md')).map(read);
  const linked = now.flatMap((text) => [...text.matchAll(/\]\(\s*<?([^)\s>#]+\.md)(?:#[^)\s>]*)?>?\)/g)].map((m) => m[1]));
  const current = [...now, ...[...new Set(linked)].filter((path) => !/^[a-z]+:/i.test(path)).map(read)].join('\n');
  const currentSentences = sentences(current);
  const hits = [];
  const oldGuides = [];
  for (const file of guides(show('AGENTS.md'))) {
    const old = show(file);
    if (old === null) continue;
    oldGuides.push({ file, text: old });
    const fileHits = [];
    for (const anchor of anchors(old)) if (!current.includes(anchor.text)) fileHits.push({ file, line: anchor.line, id: DROP_RULE.id, sev: 'note', why: DROP_RULE.why, text: anchor.text.slice(0, 120) });
    for (const s of sentences(old)) if (!held(s.words, currentSentences)) fileHits.push({ file, line: s.line, id: SENTENCE_RULE.id, sev: 'note', why: SENTENCE_RULE.why, text: s.text.slice(0, 120) });
    hits.push(...fileHits.sort((a, b) => a.line - b.line));
  }
  hits.push(...auditNames(root, oldGuides, read).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line));
  return { file: 'dropped', missing: false, since, hits };
}

export function audit(root, { kind, loopDirs = [], strict = false, since } = {}) {
  if (!isDir(root)) throw new InputError('not a directory: ' + root);
  if (kind !== undefined && !KINDS.includes(kind)) throw new InputError('kind must be one of ' + KINDS.join(', '));
  const resolvedKind = kind ?? detectKind(root);
  const localDirs = [...new Set([...ignoredDotDirs(root), ...loopDirs])];
  const rules = buildRules(localDirs);
  const readme = scan(root, 'README.md', resolvedKind, rules);
  // With no AGENTS.md, a CLAUDE.md is the guide an agent reads, so it is audited while the missing AGENTS.md still fails.
  // An AGENTS.md that is a link is audited as the guide it names: where links are off (core.symlinks=false, the default
  // on Windows) git checks a symlink out as a plain file holding only the target's path, so an AGENTS.md linked to
  // CLAUDE.md arrives as the one line "CLAUDE.md". A link to no file, outside the repository, or by import is no guide.
  const agentsFile = existsSync(join(root, 'AGENTS.md'));
  const link = agentsFile ? agentsLink(root) : null;
  const guide = link ? link.guide : !agentsFile && existsSync(join(root, 'CLAUDE.md')) ? 'CLAUDE.md' : 'AGENTS.md';
  const agents = guide ? scan(root, guide, resolvedKind, rules, 'AGENTS.md') : { file: link.name, missing: true, hits: [] };
  const agentsMissing = !agentsFile || agents.missing || (link !== null && link.state !== 'read');
  const manifests = auditManifests(root);
  const llms = auditLlms(root, resolvedKind, rules);
  const dropped = since === undefined ? null : auditDropped(root, since);
  const failing = (hit) => hit.sev === 'fail' || (strict && (hit.sev === 'note' || hit.sev === 'warn'));
  const all = [...readme.hits, ...agents.hits, ...manifests.hits, ...llms.hits, ...(dropped ? dropped.hits : [])];
  for (const hit of all) hit.failing = failing(hit);
  const fails = all.filter((hit) => hit.failing).length + (agentsMissing ? 1 : 0);
  const notes = all.length - all.filter((hit) => hit.failing).length;
  return { root, kind: resolvedKind, kindSource: kind ? 'given' : 'detected', strict, localDirs, readme, agents, agentsMissing, agentsLink: link, manifests, llms, dropped, fails, notes, ok: fails === 0 };
}

// The name a guide holds when its whole content is one Markdown file name, as a symlink checked out without link support
// or as `git show` prints a symlink's blob. An import line (@CLAUDE.md) has the same shape behind its marker.
export function linkName(text) {
  return text.length <= 1024 ? /^\s*(@?[^\s@]+\.md)\s*$/i.exec(text)?.[1] ?? null : null;
}

const outsideRoot = (root, path) => { const rel = relative(resolve(root), resolve(root, path)); return rel.startsWith('..') || isAbsolute(rel); };

// What an AGENTS.md holding one file name points at: the guide it names, or why there is none. An import line is resolved
// by one host and read as written by another, which then has that line and nothing else; a path outside the repository
// is not in a clone; a name with no file is no guide. `guide` is the file in the repository worth auditing, if any.
function agentsLink(root) {
  const name = linkName(readFileSync(join(root, 'AGENTS.md'), 'utf8'));
  if (!name || name === 'AGENTS.md') return null;
  const target = name.replace(/^@/, '');
  if (outsideRoot(root, target)) return { name, state: 'outside', guide: null };
  const exists = existsSync(join(root, target));
  return { name, state: name.startsWith('@') ? 'import' : exists ? 'read' : 'missing', guide: exists ? target : null };
}

export function format(result) {
  const out = ['kind ' + result.kind + ' (' + result.kindSource + ')' + (result.strict ? ', strict' : '')];
  const link = result.agentsLink;
  if (link) out.push('AGENTS.md: ' + (link.state === 'import' ? 'an import line ' : 'a link to ') + link.name + {
    read: ', read as the agent guide',
    missing: ', which does not exist',
    outside: ', outside the repository, so a clone has no guide',
    import: ', which a host reading AGENTS.md as written takes as its whole guide',
  }[link.state]);
  else if (result.agentsMissing && result.agents.file === 'CLAUDE.md') out.push('AGENTS.md: missing (CLAUDE.md read as the agent guide)');
  for (const r of [result.readme, result.agents]) {
    if (r.missing) {
      // A link outside the repository was named on the AGENTS.md line; its target is no file of this repository.
      if (link?.state === 'outside' && r === result.agents) continue;
      out.push(r.file + ': missing' + (r.file === 'AGENTS.md' ? ' (agent material in README usually means this file does not exist yet)' : ''));
      continue;
    }
    const failed = r.hits.filter((hit) => hit.failing).length;
    out.push(r.file + ': ' + (r.hits.length ? failed + ' fail, ' + (r.hits.length - failed) + ' note' : 'clean') + ' (' + r.lines + ' lines)');
    for (const hit of r.hits) out.push('  ' + (hit.failing ? 'FAIL ' : hit.sev + ' ') + hit.id + ' L' + hit.line + ' ' + hit.why + ': ' + hit.text);
  }
  const m = result.manifests;
  const failed = m.hits.filter((hit) => hit.failing).length;
  out.push('manifests: ' + (m.hits.length ? failed + ' fail, ' + (m.hits.length - failed) + ' note' : 'clean') + ' (repository ' + m.repository + ')');
  for (const hit of m.hits) out.push('  ' + (hit.failing ? 'FAIL ' : hit.sev + ' ') + hit.id + ' ' + hit.file + ' ' + hit.why + ': ' + hit.text);
  const l = result.llms;
  if (l.hits.length) {
    const failed = l.hits.filter((hit) => hit.failing).length;
    out.push('llms.txt: ' + failed + ' fail, ' + (l.hits.length - failed) + ' note');
    for (const hit of l.hits) out.push('  ' + (hit.failing ? 'FAIL ' : hit.sev + ' ') + hit.id + ' ' + hit.file + ' L' + hit.line + ' ' + hit.why + ': ' + hit.text);
  }
  const d = result.dropped;
  if (d) {
    out.push('since ' + d.since + ': ' + (d.hits.length ? d.hits.length + ' dropped' : 'nothing dropped'));
    for (const hit of d.hits) out.push('  ' + (hit.failing ? 'FAIL ' : hit.sev + ' ') + hit.id + ' ' + hit.file + ' L' + hit.line + ' ' + hit.why + ': ' + hit.text);
  }
  out.push(result.fails ? 'AUDIENCE RED ' + result.fails : 'AUDIENCE GREEN' + (result.notes ? ' (' + result.notes + ' note)' : ''));
  return out.join('\n');
}

// This skill's own folder is never the repository a request is about, yet run from it a missing or relative root lands
// there. A gate copy beside a repository's own scripts has no re0-readme SKILL.md above it, so it audits where it runs.
function inOwnSkill(root) {
  const skill = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
  const doc = join(skill, 'SKILL.md');
  if (!existsSync(doc) || !/^name:\s*re0-readme\s*$/m.test(readFileSync(doc, 'utf8')) || !existsSync(root)) return false;
  const within = relative(skill, realpathSync(root));
  return !within.startsWith('..') && !isAbsolute(within);
}
const OWN_SKILL = 'audit: name the repository root by its absolute path; this root is inside the skill\'s own folder\n' + USAGE;

export function main(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      host: { type: 'string' }, kind: { type: 'string' }, since: { type: 'string' }, 'loop-dir': { type: 'string', multiple: true, default: [] },
      strict: { type: 'boolean' }, fix: { type: 'boolean' }, json: { type: 'boolean' }, rules: { type: 'boolean' }, help: { type: 'boolean' },
    } }));
  } catch (error) {
    if (error instanceof TypeError) {
      console.error(error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values.host !== undefined) {
    if (positionals.length > 1 || values['loop-dir'].length || values.since !== undefined || values.rules) {
      console.error('host takes one repository root at most and cannot be combined with --loop-dir, --since or --rules');
      return 2;
    }
    if (values.kind !== undefined && !KINDS.includes(values.kind)) {
      console.error('audit: kind must be one of ' + KINDS.join(', ') + '\n' + USAGE);
      return 2;
    }
    if (positionals.length && inOwnSkill(positionals[0])) {
      console.error(OWN_SKILL);
      return 2;
    }
    try {
      // A root supplies the manifests, so the About projects from what this run fixed before it is pushed.
      const read = () => readSurface(values.host, { root: positionals[0], kind: values.kind });
      let surface = read();
      // --fix writes the About the manifests imply, then audits what the host serves after the write.
      const ran = values.fix ? fixHost(values.host, surface) : [];
      if (ran.length) surface = read();
      for (const line of ran) console.log('wrote gh ' + line);
      const result = auditHost(surface, { strict: values.strict, name: values.host });
      console.log(values.json ? JSON.stringify(result) : [...result.findings.map(f => (f.sev === 'fail' ? 'FAIL ' : '') + f.id + ' ' + f.text), ...result.options.map(o => 'option ' + o.id + ' ' + o.text)].join('\n') || 'HOST GREEN');
      return result.ok ? 0 : 1;
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      console.error('audit: ' + error.message);
      return 2;
    }
  }
  if (values.rules) {
    for (const r of buildRules([])) console.log(r.id + '  ' + r.file.padEnd(9) + ' ' + KINDS.map((k) => k + '=' + r.sev[k]).join(' ') + '  ' + r.why);
    for (const r of MANIFEST_RULES) console.log(r.id + '  manifests ' + KINDS.map((k) => k + '=' + r.sev).join(' ') + '  ' + r.why);
    for (const r of [DROP_RULE, SENTENCE_RULE, NAME_RULE]) console.log(r.id + '  --since   ' + KINDS.map((k) => k + '=note').join(' ') + '  ' + r.why);
    for (const r of HOST_RULES) console.log(r.id + '  --host    ' + KINDS.map((k) => k + '=' + r.sev).join(' ') + '  ' + r.why);
    return 0;
  }
  if (positionals.length > 1) {
    console.error('one repository root at most\n' + USAGE);
    return 2;
  }
  if (inOwnSkill(positionals[0] ?? process.cwd())) {
    console.error(OWN_SKILL);
    return 2;
  }
  let result;
  try {
    result = audit(positionals[0] ?? process.cwd(), { kind: values.kind, loopDirs: values['loop-dir'], strict: values.strict === true, since: values.since });
  } catch (error) {
    if (error instanceof InputError) {
      console.error('audit: ' + error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  console.log(values.json ? JSON.stringify(result) : format(result));
  return result.fails ? 1 : 0;
}

// An installed skill is often a link to its source folder; Node resolves import.meta.url through the link while argv keeps
// the link path, so both sides are compared as real paths or a call through the link exits 0 having done nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
