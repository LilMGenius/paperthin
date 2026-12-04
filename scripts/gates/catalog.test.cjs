'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { check } = require('./catalog.cjs');
const { fixture, edit, messages, skill, BASE } = require('./fixture.cjs');

const run = (t, files) => messages(check(fixture(t, files)));
const swapRows = (text) => {
  const [first, second] = text.split('\n').filter((line) => line.includes('/SKILL.md)**'));
  return text.replace(first, '\0').replace(second, first).replace('\0', second);
};

test('a valid catalog passes', (t) => {
  assert.deepEqual(run(t), []);
});

test('a translated Index out of catalog order fails, and rows elsewhere do not count', (t) => {
  assert.match(run(t, edit('assets/i18n/README.ko.md', swapRows)).join(), /README\.ko\.md Index: lists the roster as \[re0-upgrade, foo\]/);
  const elsewhere = '## Elsewhere\n\n| **[re0-upgrade](./skills/breadth/re0-upgrade/SKILL.md)** | x |\n\n## Quickstart';
  assert.deepEqual(run(t, edit('README.md', (text) => text.replace('## Quickstart', elsewhere))), []);
});

test('a skill missing from plugin.json or the upgrade roster fails against the upgrade roster', (t) => {
  const plugin = JSON.stringify({ description: 'One line.', skills: ['./skills/depth/foo'] });
  assert.match(run(t, { '.claude-plugin/plugin.json': plugin }).join(), /skills\/breadth\/re0-upgrade is not registered/);
  const short = run(t, edit('skills/breadth/re0-upgrade/SKILL.md', (text) => text.replace(', \x60re0-upgrade\x60', ''))).join();
  assert.match(short, /plugin\.json: lists the roster as \[foo, re0-upgrade\], which is not the set and order of re0-upgrade's Current catalog/);
  assert.match(short, /README\.md Index: lists the roster as \[foo, re0-upgrade\]/);
});

test('a retired name back as a skill folder, a catalog entry or a backticked mention fails, and its Deprecations row alone passes', (t) => {
  const folder = run(t, { 'skills/depth/bar/SKILL.md': skill('bar', 'Do bar. Use when bar is due.') }).join();
  assert.match(folder, /skills\/depth\/bar\/SKILL\.md: bar is retired in re0-upgrade's Deprecations/);
  const listed = run(t, edit('skills/breadth/re0-upgrade/SKILL.md', (text) => text.replace('\x60foo\x60, \x60re0-upgrade\x60', '\x60foo\x60, \x60bar\x60, \x60re0-upgrade\x60'))).join();
  assert.match(listed, /re0-upgrade\/SKILL\.md: the Current catalog lists bar, which its Deprecations retire/);
  const mentioned = run(t, edit('README.md', (text) => text.replace('Then run \x60/re0-upgrade\x60.', 'Then run \x60/re0-upgrade\x60 or \x60bar\x60, not bar alone.'))).join();
  assert.match(mentioned, /README\.md:11: \x60bar\x60 is retired/);
  assert.equal(mentioned.match(/is retired/g).length, 1);
});

test('an Invoker cell off its lane fails in any language', (t) => {
  const problems = run(t, edit('assets/i18n/README.ko.md', (text) => text.replace('| 사용자 |', '| 모델 |')));
  assert.match(problems.join(), /README\.ko\.md: the Invoker column uses "모델" for both lanes/);
});

test('a brand line that differs and an .npmignore fail', (t) => {
  const problems = run(t, { 'package.json': JSON.stringify({ description: 'Other.' }), '.npmignore': 'x\n' });
  assert.match(problems.join(), /description differs from package\.json/);
  assert.match(problems.join(), /\.npmignore: publishing reads \.gitignore/);
});

test('a plugin version behind package.json, a missing marketplace and a marketplace naming another source fail', (t) => {
  const plugin = JSON.stringify({ ...JSON.parse(BASE['.claude-plugin/plugin.json']), version: '0.0.9' });
  assert.match(run(t, { '.claude-plugin/plugin.json': plugin }).join(), /version 0\.0\.9 differs from package\.json 0\.1\.0/);
  assert.match(run(t, { '.claude-plugin/marketplace.json': null }).join(), /marketplace\.json: missing/);
  const other = JSON.stringify({ name: 'paperthin', owner: { name: 'x' }, plugins: [{ name: 'paperthin', source: './plugins/p', description: 'One line.' }] });
  assert.match(run(t, { '.claude-plugin/marketplace.json': other }).join(), /must list paperthin with source "\.\/"/);
});

test('a marketplace whose name or catalog description drifts from plugin.json fails', (t) => {
  const market = (extra) => ({ '.claude-plugin/marketplace.json': JSON.stringify({ name: 'paperthin', owner: { name: 'x' }, plugins: [{ name: 'paperthin', source: './', description: 'One line.' }], ...extra }) });
  assert.deepEqual(run(t, market({ metadata: { description: 'One line.' } })), []);
  assert.match(run(t, market({ metadata: { description: 'Another line.' } })).join(), /marketplace\.json: metadata\.description differs from plugin\.json/);
  assert.match(run(t, market({ name: 'paperthin-dev' })).join(), /marketplace\.json: name paperthin-dev differs from the plugin name paperthin/);
});

test('the Cursor manifest follows the release version, explicit roster paths, and logo', (t) => {
  const file = '.cursor-plugin/plugin.json';
  const cursor = JSON.parse(BASE[file]);
  const problems = run(t, { [file]: JSON.stringify({ ...cursor, version: '0.0.9', skills: ['./skills'], logo: 'missing.png' }) }).join();
  assert.match(problems, /version differs from the Claude plugin version/);
  assert.match(problems, /skill paths differ from the Claude plugin roster/);
  assert.match(problems, /logo must name the same bundled file/);
  assert.match(run(t, { [file]: null }).join(), /missing; Cursor needs explicit paths/);
});

test('the root Agent Plugins manifest holds the schema, the registry fields and the release identity', (t) => {
  const base = JSON.parse(BASE['plugin.json']);
  const with_ = (change) => run(t, { 'plugin.json': JSON.stringify({ ...base, ...change }) }).join();
  assert.match(with_({ $schema: 'https://agent-plugins.org/schemas/1.0.1/plugin.schema.json' }), /plugin\.json: \$schema must be/);
  assert.match(with_({ skills: ['./skills/depth/foo'] }), /field skills is not in the Agent Plugins schema/);
  assert.match(with_({ name: 'Paper--thin' }), /name must be 1 to 64 lowercase/);
  assert.match(with_({ version: '0.0.9' }), /version differs from the Claude plugin version/);
  assert.match(with_({ author: 'x' }), /author must be an object with a name/);
  assert.match(with_({ author: { name: 'x', twitter: 'y' } }), /author must be an object with a name/);
  assert.match(with_({ keywords: [] }), /keywords must be package\.json keywords/);
  assert.match(with_({ license: undefined }), /license must be package\.json license/);
  assert.match(with_({ homepage: 1 }), /homepage must be a string/);
  assert.match(run(t, { 'plugin.json': null }).join(), /plugin\.json: missing; Kiro/);
});

test('plugin.json that is not JSON fails with a problem, not a crash', (t) => {
  assert.match(run(t, { '.claude-plugin/plugin.json': BASE['.claude-plugin/plugin.json'] + ',' }).join(), /plugin\.json: is not valid JSON/);
});
