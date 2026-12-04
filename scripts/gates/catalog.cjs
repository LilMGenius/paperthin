'use strict';
// The roster is hand-written onto surfaces that cannot reference each other. The installed re0-upgrade skill reads its Current catalog at runtime, so that list supplies the set and order for the manifests and README indexes.
const path = require('node:path');
const { listFiles, isFile, read, problem } = require('./repo.cjs');
const { frontmatter } = require('./skills.cjs');

const UPGRADE = 'skills/breadth/re0-upgrade/SKILL.md';
const ROW = /^\|[^\n]*\*\*\[([a-z0-9-]+)\]\(([^)]*)\/SKILL\.md\)\*\*[^\n]*$/gm;

// A translation translates the Index heading, so a README's Index is its ## section holding the most roster rows; a skill named in prose or in another table does not count.
function indexRows(text) {
  let offset = 0;
  const sections = text.split(/^(?=## )/m).map((section) => {
    const start = offset;
    offset += section.length;
    return { section, start };
  });
  const rowsOf = ({ section, start }) => [...section.matchAll(ROW)].map((m) => ({ name: m[1], target: m[2], row: m[0], line: text.slice(0, start + m.index).split('\n').length }));
  return sections.map(rowsOf).reduce((a, b) => (b.length > a.length ? b : a), []);
}

function upgradeRoster(text) {
  const after = text.split(/^##\s+Current catalog\s*$/m)[1];
  return after === undefined ? null : [...after.split(/^##\s+/m)[0].matchAll(/\x60([a-z0-9][a-z0-9-]*)\x60/g)].map((m) => m[1]);
}

// The Deprecations table is the one record of retired names, so each row's old name is read from it rather than copied into a second list.
function retiredNames(text) {
  const after = text.split(/^##\s+Deprecations\s*$/m)[1];
  return after === undefined ? [] : [...after.split(/^##\s+/m)[0].matchAll(/^\|\s*\x60([a-z0-9][a-z0-9-]*)\x60\s*\|/gm)].map((m) => m[1]);
}

// A retired name that comes back as a skill folder, a Current catalog entry or a backticked name in tracked Markdown reads as a current skill again; only its own Deprecations row keeps it.
function checkRetired(root, onDisk, roster, problems) {
  const retired = new Set(retiredNames(read(root, UPGRADE)));
  for (const dir of onDisk.filter((dir) => retired.has(path.posix.basename(dir)))) problems.push(problem(dir + '/SKILL.md', 0, path.posix.basename(dir) + " is retired in re0-upgrade's Deprecations; the skill takes its current name"));
  for (const name of roster.filter((name) => retired.has(name))) problems.push(problem(UPGRADE, 0, 'the Current catalog lists ' + name + ', which its Deprecations retire'));
  for (const file of listFiles(root, '*.md').filter((file) => file !== UPGRADE)) {
    read(root, file).split('\n').forEach((line, i) => {
      for (const [, token] of line.matchAll(/\x60([a-z0-9][a-z0-9-]*)\x60/g)) {
        if (retired.has(token)) problems.push(problem(file, i + 1, '\x60' + token + "\x60 is retired in re0-upgrade's Deprecations; name its replacement"));
      }
    });
  }
}

function check(root) {
  const problems = [];
  const json = (rel) => {
    try {
      return JSON.parse(read(root, rel));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      problems.push(problem(rel, 0, 'is not valid JSON: ' + error.message));
      return { skills: [], description: null };
    }
  };
  const onDisk = listFiles(root, 'skills').filter((file) => file.endsWith('/SKILL.md')).map((file) => path.posix.dirname(file));
  const plugin = json('.claude-plugin/plugin.json');
  const roster = upgradeRoster(read(root, UPGRADE));
  if (!roster) problems.push(problem(UPGRADE, 0, 'has no "## Current catalog" section'));
  const CATALOG = roster || [];
  checkRetired(root, onDisk, CATALOG, problems);

  const registered = plugin.skills.map((p) => p.replace(/^\.\//, ''));
  for (const dir of onDisk.filter((dir) => !registered.includes(dir))) problems.push(problem('.claude-plugin/plugin.json', 0, dir + ' is not registered'));
  for (const dir of registered.filter((dir) => !onDisk.includes(dir))) problems.push(problem('.claude-plugin/plugin.json', 0, dir + ' has no SKILL.md'));

  const readmes = ['README.md', ...listFiles(root, 'assets/i18n').filter((file) => /\/README\.[^/]+\.md$/.test(file))];
  const surfaces = { '.claude-plugin/plugin.json': registered.map((dir) => path.posix.basename(dir)) };
  const invocation = new Map(onDisk.map((dir) => [path.posix.basename(dir), frontmatter(dir, read(root, dir + '/SKILL.md')).data?.['disable-model-invocation'] === true]));
  for (const readme of readmes) {
    const rows = indexRows(read(root, readme));
    surfaces[readme + ' Index'] = rows.map((row) => row.name);
    checkInvoker(readme, rows, invocation, problems);
  }
  for (const [surface, list] of Object.entries(surfaces)) {
    if (roster && list.join(' ') !== CATALOG.join(' ')) problems.push(problem(surface, 0, 'lists the roster as [' + list.join(', ') + "], which is not the set and order of re0-upgrade's Current catalog"));
  }

  const cursorPath = '.cursor-plugin/plugin.json';
  if (!isFile(root, cursorPath)) problems.push(problem(cursorPath, 0, 'missing; Cursor needs explicit paths for nested skills'));
  else {
    const cursor = json(cursorPath);
    if (cursor.name !== plugin.name) problems.push(problem(cursorPath, 0, 'name differs from the Claude plugin name'));
    if (cursor.version !== plugin.version) problems.push(problem(cursorPath, 0, 'version differs from the Claude plugin version'));
    if (!Array.isArray(cursor.skills) || cursor.skills.length !== plugin.skills.length || plugin.skills.some((dir, i) => dir !== cursor.skills[i])) {
      problems.push(problem(cursorPath, 0, 'skill paths differ from the Claude plugin roster'));
    }
    if (cursor.logo !== plugin.icon?.replace(/^\.\//, '') || typeof cursor.logo !== 'string' || !isFile(root, cursor.logo)) {
      problems.push(problem(cursorPath, 0, 'logo must name the same bundled file as the Claude plugin icon'));
    }
  }

  checkAgentPlugin(root, plugin, json, problems);

  const descriptions = [json('package.json').description, plugin.description];
  if (descriptions[0] !== descriptions[1]) problems.push(problem('.claude-plugin/plugin.json', 0, 'description differs from package.json; the brand one-liner is one sentence in both'));
  // A Claude Code plugin is refetched only when its version changes, so plugin.json carries package.json's version; marketplace.json lists this one plugin from the repository root.
  if (plugin.version !== json('package.json').version) problems.push(problem('.claude-plugin/plugin.json', 0, 'version ' + plugin.version + ' differs from package.json ' + json('package.json').version + '; a host refetches the plugin only when this version moves'));
  if (!isFile(root, '.claude-plugin/marketplace.json')) problems.push(problem('.claude-plugin/marketplace.json', 0, 'missing; Claude Code and Codex add this repository as a marketplace through it'));
  else {
    const listed = (json('.claude-plugin/marketplace.json').plugins || []).find((p) => p.name === plugin.name);
    const market = json('.claude-plugin/marketplace.json');
    // The host names the marketplace from this field (paperthin@paperthin), and its catalog line is the same one-liner.
    if (market.name !== plugin.name) problems.push(problem('.claude-plugin/marketplace.json', 0, 'name ' + market.name + ' differs from the plugin name ' + plugin.name + ', so the install command paperthin@paperthin would not resolve'));
    if (market.metadata?.description !== undefined && market.metadata.description !== plugin.description) problems.push(problem('.claude-plugin/marketplace.json', 0, 'metadata.description differs from plugin.json'));
    if (!listed || listed.source !== './') problems.push(problem('.claude-plugin/marketplace.json', 0, 'must list ' + plugin.name + ' with source "./"'));
    else if (listed.description !== plugin.description) problems.push(problem('.claude-plugin/marketplace.json', 0, 'description differs from plugin.json'));
  }
  if (isFile(root, '.npmignore')) problems.push(problem('.npmignore', 0, 'publishing reads .gitignore; an .npmignore replaces it and ships the *.local files'));
  return problems;
}

// Kiro and other Agent Plugins 1.0.0 clients read plugin.json at the plugin root (https://agent-plugins.org/specification, sections 5.1 to 5.5) and reject the plugin on any schema violation but an
// unknown field, fetching no schema while loading, so the rules are held here offline. The schema allows no skills field: a client finds skills only as skills/<name>/SKILL.md.
// Kiro's registry wants author.name, keywords and license besides (https://kiro.dev/docs/powers/create/); keywords and license are package.json's, and the rest follows the Claude manifest.
const AGENT_PLUGIN = 'plugin.json';
const AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const AGENT_PLUGIN_FIELDS = ['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions'];

function checkAgentPlugin(root, plugin, json, problems) {
  if (!isFile(root, AGENT_PLUGIN)) return problems.push(problem(AGENT_PLUGIN, 0, 'missing; Kiro and other Agent Plugins clients read the manifest at the repository root'));
  const manifest = json(AGENT_PLUGIN);
  const pkg = json('package.json');
  const say = (message) => problems.push(problem(AGENT_PLUGIN, 0, message));
  if (manifest.$schema !== AGENT_PLUGIN_SCHEMA) say('$schema must be ' + AGENT_PLUGIN_SCHEMA);
  for (const key of Object.keys(manifest).filter((key) => !AGENT_PLUGIN_FIELDS.includes(key))) say('field ' + key + ' is not in the Agent Plugins schema');
  if (typeof manifest.name !== 'string' || manifest.name.length > 64 || !/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(manifest.name)) say('name must be 1 to 64 lowercase letters, digits, hyphens or periods, alphanumeric at both ends, with no doubled hyphen or period');
  for (const key of ['name', 'version', 'description']) if (manifest[key] !== plugin[key]) say(key + ' differs from the Claude plugin ' + key);
  for (const key of ['homepage', 'repository']) if (manifest[key] !== undefined && typeof manifest[key] !== 'string') say(key + ' must be a string');
  const author = manifest.author;
  if (!author || typeof author !== 'object' || Array.isArray(author) || typeof author.name !== 'string' || !author.name || Object.entries(author).some(([key, value]) => !['name', 'email', 'url'].includes(key) || typeof value !== 'string')) say('author must be an object with a name, and only name, email and url as strings');
  if (!Array.isArray(manifest.keywords) || !manifest.keywords.length || JSON.stringify(manifest.keywords) !== JSON.stringify(pkg.keywords)) say('keywords must be package.json keywords in the same order');
  if (typeof manifest.license !== 'string' || manifest.license !== pkg.license) say('license must be package.json license');
}

// Translations translate the lane names, so each lane's word is the one most of its rows carry, and a row off its lane's word fails.
function checkInvoker(readme, rows, invocation, problems) {
  const known = rows.filter((row) => invocation.has(row.name)).map((row) => ({ ...row, cell: row.row.split('|')[3].trim(), lane: invocation.get(row.name) ? 'user' : 'model' }));
  const word = {};
  for (const lane of ['user', 'model']) {
    const counts = new Map();
    for (const row of known.filter((row) => row.lane === lane)) counts.set(row.cell, (counts.get(row.cell) || 0) + 1);
    word[lane] = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  }
  if (word.user !== undefined && word.user === word.model) problems.push(problem(readme, 0, 'the Invoker column uses ' + JSON.stringify(word.user) + ' for both lanes'));
  for (const row of known.filter((row) => row.cell !== word[row.lane])) {
    problems.push(problem(readme, row.line, row.name + ' is ' + row.lane + '-invoked, but its Invoker cell reads ' + JSON.stringify(row.cell) + ' where the lane reads ' + JSON.stringify(word[row.lane])));
  }
}

module.exports = { check, indexRows, retiredNames, UPGRADE };

