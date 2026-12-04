'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { check } = require('./skills.cjs');
const { fixture, edit, messages, skill, BASE } = require('./fixture.cjs');

const run = (t, files) => messages(check(fixture(t, files)));
// A second model-invoked skill, so one skill can call another without calling itself.
const BAR = {
  'skills/depth/bar/SKILL.md': skill('bar', 'Do bar. Use when bar is due.'),
  'skills/depth/bar/agents/openai.yaml': 'interface:\n  display_name: "bar"\n  short_description: "Do bar whenever bar is due"\n  default_prompt: "Use $bar on this."\n',
};
const calling = (rel, files, name) => ({ ...files, [rel]: files[rel].replace('## Workflow\n', '## Workflow\n\n1. Call the Skill tool with "' + name + '".\n') });
const fooCalls = (name) => calling('skills/depth/foo/SKILL.md', BASE, name);
const barCalls = (name) => calling('skills/depth/bar/SKILL.md', BAR, name);

test('a valid catalog passes', (t) => {
  assert.deepEqual(run(t), []);
});

test('a plain description holding ": " fails at its line and column under YAML', (t) => {
  const [message] = run(t, edit('skills/depth/foo/SKILL.md', (text) => text.replace('"Do foo. Use when foo is due."', 'Do foo: builds and tips.')));
  assert.match(message, /^skills\/depth\/foo\/SKILL\.md:3: column \d+: not valid YAML 1\.1/);
});

test('a name that is not its directory fails', (t) => {
  assert.match(run(t, edit('skills/depth/foo/SKILL.md', (text) => text.replace('name: foo', 'name: food'))).join(), /does not match its directory foo/);
});

test('a lane set in SKILL.md but not in agents/openai.yaml fails', (t) => {
  assert.match(run(t, { 'skills/breadth/re0-upgrade/agents/openai.yaml': 'interface:\n  display_name: "re0-upgrade"\n  short_description: "Install the current catalog"\n  default_prompt: "Use $re0-upgrade to update."\n' }).join(), /must pair with disable-model-invocation/);
});

test('a missing agents/openai.yaml and a missing section fail', (t) => {
  const problems = run(t, { 'skills/depth/foo/agents/openai.yaml': null, 'skills/depth/foo/SKILL.md': skill('foo', 'Do foo.').replace('## Rules\n', '') });
  assert.match(problems.join(), /openai\.yaml: missing/);
  assert.match(problems.join(), /missing the ## Rules section/);
});

test('agents/openai.yaml needs a 25 to 64 character blurb and a default prompt naming $<skill>', (t) => {
  const yaml = (body) => ({ 'skills/depth/foo/agents/openai.yaml': body });
  assert.match(run(t, yaml('interface:\n  display_name: "foo"\n  short_description: "Do foo"\n  default_prompt: "Use $foo on this."\n')).join(), /short_description is 6 characters; hosts show 25 to 64/);
  assert.match(run(t, yaml('interface:\n  display_name: "foo"\n  short_description: "Do foo whenever foo is due"\n')).join(), /interface\.default_prompt must name \$foo/);
  assert.match(run(t, yaml('interface:\n  display_name: "foo"\n  short_description: "Do foo whenever foo is due"\n  default_prompt: "Use $bar on this."\n')).join(), /interface\.default_prompt must name \$foo/);
  assert.match(run(t, yaml('interface:\n  display_name: "Foo"\n  short_description: "Do foo whenever foo is due"\n  default_prompt: "Use $foo on this."\n')).join(), /display_name "Foo" is not the skill name foo/);
});

test('a user-invoked description with "Use when" triggers fails', (t) => {
  assert.match(run(t, edit('skills/breadth/re0-upgrade/SKILL.md', (text) => text.replace('Install the current catalog.', 'Install. Use when asked.'))).join(), /user-invoked description/);
});

test('a model-invoked description fails unless it says when to use it within its first 150 characters', (t) => {
  const description = (text) => edit('skills/depth/foo/SKILL.md', (body) => body.replace('Do foo. Use when foo is due.', text));
  const late = 'Do foo to every foo in the tree, its folders and its files, one at a time and in the order they were written, whatever their kind or size';
  const when = /SKILL\.md:3: a model-invoked description says when to use it within its first 150 characters/;
  assert.match(run(t, description('Do foo to every foo there is.')).join(), when);
  assert.match(run(t, description(late + '. Use when foo is due.')).join(), when);
  assert.match(run(t, description(late.slice(0, 134) + '. Use when foo is due.')).join(), when, 'a clause the window cuts mid-word');
  assert.match(run(t, description('Merge every foo into one after approval, and replace the rest.')).join(), when, 'after mid-sentence is a step, not an occasion');
  for (const text of ['When foo is due, do foo.', 'After a build, do foo.', 'Do foo before it ships.', 'Do foo; use when foo is due.', 'Do foo. Use for long foo runs.', late.slice(0, 120) + '. Use when foo is due.']) {
    assert.deepEqual(run(t, description(text)), [], text);
  }
  assert.deepEqual(run(t, edit('skills/breadth/re0-upgrade/SKILL.md', (text) => text.replace('Install the current catalog.', 'Install every skill of the catalog.'))), [], 'a user-invoked description carries no trigger');
});

test('a Skill tool call naming a user-invoked skill fails, and one naming a model-invoked skill passes', (t) => {
  assert.match(run(t, fooCalls('re0-upgrade')).join(), /SKILL\.md:\d+: calls the Skill tool with "re0-upgrade", which is user-invoked/);
  assert.deepEqual(run(t, { ...fooCalls('bar'), ...BAR }), []);
});

test('a cycle of Skill tool calls fails once, at the call that closes it', (t) => {
  assert.deepEqual(run(t, { ...fooCalls('bar'), ...barCalls('foo') }), ['skills/depth/foo/SKILL.md:12: calls the Skill tool with "bar", which closes the cycle bar -> foo -> bar; a skill never depends on one that depends on it (move a boundary mention under ## Rules)']);
  assert.deepEqual(run(t, fooCalls('foo')), ['skills/depth/foo/SKILL.md:12: calls the Skill tool with "foo", which closes the cycle foo -> foo; a skill never depends on one that depends on it (move a boundary mention under ## Rules)']);
});

// A step written in prose rather than as "Call the Skill tool" still creates the dependency, so the gate reads both forms.
const fooSays = (step) => ({ ...BASE, 'skills/depth/foo/SKILL.md': BASE['skills/depth/foo/SKILL.md'].replace('## Workflow\n', '## Workflow\n\n1. ' + step + '\n') });

test('a lower-case call mid-sentence closes a cycle and is checked for its lane', (t) => {
  assert.deepEqual(run(t, { ...fooSays('When unsure, call the Skill tool with "bar".'), ...barCalls('foo') }), ['skills/depth/foo/SKILL.md:12: calls the Skill tool with "bar", which closes the cycle bar -> foo -> bar; a skill never depends on one that depends on it (move a boundary mention under ## Rules)']);
  assert.match(run(t, fooSays('Then call the Skill tool with "re0-upgrade".')).join(), /calls the Skill tool with "re0-upgrade", which is user-invoked/);
});

test('a sibling named in a Workflow step is a dependency, and one named under Rules is not', (t) => {
  assert.deepEqual(run(t, { ...fooSays('Read the notes \x60bar\x60 writes.'), ...barCalls('foo') }), ['skills/depth/foo/SKILL.md:12: names "bar" in a Workflow step, which closes the cycle bar -> foo -> bar; a skill never depends on one that depends on it (move a boundary mention under ## Rules)']);
  const rules = (rel, files, name) => ({ ...files, [rel]: files[rel].replace('## Rules\n', '## Rules\n\n- Leave \x60' + name + '\x60 to its own skill.\n') });
  assert.deepEqual(run(t, { ...rules('skills/depth/foo/SKILL.md', BASE, 'bar'), ...rules('skills/depth/bar/SKILL.md', BAR, 'foo') }), []);
});

test('a ../ link out of a skill fails', (t) => {
  assert.match(run(t, edit('skills/depth/foo/SKILL.md', (text) => text + '\nSee [bar](../bar/SKILL.md).\n')).join(), /deep cross-file reference/);
});

test('a bundled script that does not parse fails', (t) => {
  assert.match(run(t, { 'skills/depth/foo/scripts/x.mjs': 'export const = 1;\n' }).join(), /scripts\/x\.mjs: does not parse/);
});

test('a script entry check comparing argv as typed fails, and one comparing real paths passes', (t) => {
  const typed = "import { fileURLToPath } from 'node:url';\nconst main = () => 0;\nif (process.argv[1] === fileURLToPath(import.meta.url)) main();\n";
  const real = "import { realpathSync } from 'node:fs';\nimport { fileURLToPath } from 'node:url';\nconst main = () => 0;\nif (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();\n";
  assert.match(run(t, { 'skills/depth/foo/scripts/x.mjs': typed }).join(), /scripts\/x\.mjs:3: .*realpathSync/);
  assert.deepEqual(run(t, { 'skills/depth/foo/scripts/x.mjs': real }), []);
});
// The Codex rules in skills.cjs were ported from this file; a different installed copy means the host changed them, so re-read it, port the change, then move the pin.
const QUICK_VALIDATE = path.join(os.homedir(), '.codex', 'skills', '.system', 'skill-creator', 'scripts', 'quick_validate.py');
const QUICK_VALIDATE_SHA256 = '6068513d924ed3559e186dfcdead7439129828dcf402167fd925c06dffbf2806';

test('the installed quick_validate.py is the copy the Codex rules were ported from', (t) => {
  if (!fs.existsSync(QUICK_VALIDATE)) return t.skip('no Codex install here, so there is no copy to compare');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(QUICK_VALIDATE)).digest('hex'), QUICK_VALIDATE_SHA256);
});

test('the Codex description and placeholder rules fail what quick_validate.py rejects', (t) => {
  const description = (text) => edit('skills/depth/foo/SKILL.md', (body) => body.replace('Do foo. Use when foo is due.', text));
  assert.match(run(t, description('Plan -> build -> check.')).join(), /angle bracket/);
  assert.match(run(t, description('[TODO: describe foo]')).join(), /unfinished \[TODO: placeholder/);
  assert.match(run(t, edit('skills/depth/foo/SKILL.md', (body) => body.replace('name: foo', 'name: foo\nversion: 1'))).join(), /frontmatter key version/);
  assert.match(run(t, edit('skills/depth/foo/SKILL.md', (body) => body + '\n[TODO: steps]\n')).join(), /SKILL\.md:\d+: unfinished \[TODO: placeholder/);
  assert.deepEqual(run(t, edit('skills/depth/foo/SKILL.md', (body) => body + '\n\x60\x60\x60md\n[TODO: steps]\n\x60\x60\x60\n')), []);
});

// A call written with the bare skill name, no quotes or backticks, is still a call: the gate reads it after a call verb, and ordinary English that only contains the word is not.
test('a bare skill name after a call verb in a Workflow step is a dependency, and the same word without one is not', (t) => {
  assert.deepEqual(run(t, { ...fooSays('Then run bar on the result.'), ...barCalls('foo') }), ['skills/depth/foo/SKILL.md:12: names "bar" in a Workflow step, which closes the cycle bar -> foo -> bar; a skill never depends on one that depends on it (move a boundary mention under ## Rules)']);
  assert.deepEqual(run(t, { ...fooSays('Hand the draft to paperthin:bar.'), ...barCalls('foo') }), ['skills/depth/foo/SKILL.md:12: names "bar" in a Workflow step, which closes the cycle bar -> foo -> bar; a skill never depends on one that depends on it (move a boundary mention under ## Rules)']);
  assert.deepEqual(run(t, { ...fooSays('Read the bar chart, then run the tests.'), ...barCalls('foo') }), []);
});
