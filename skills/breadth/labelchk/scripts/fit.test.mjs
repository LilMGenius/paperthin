import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skill = dirname(dirname(fileURLToPath(import.meta.url)));
const temps = [];

// Every call goes through a link to the skill folder, the way an installed skill is reached.
const linkRoot = mkdtempSync(join(tmpdir(), 'labelchk-link-'));
temps.push(linkRoot);
const link = join(linkRoot, 'labelchk');
symlinkSync(skill, link, process.platform === 'win32' ? 'junction' : 'dir');

test.after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const why = (label) => ({ label, reason: 'the item is about ' + label, evidence: 'item line 1' });

function fit(verdict, ...flags) {
  const dir = mkdtempSync(join(tmpdir(), 'labelchk-'));
  temps.push(dir);
  const file = join(dir, 'verdict.json');
  writeFileSync(file, typeof verdict === 'string' ? verdict : JSON.stringify(verdict));
  const run = spawnSync(process.execPath, [join(link, 'scripts', 'fit.mjs'), file, ...flags], { encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, json: () => JSON.parse(run.stdout) };
}
const findings = (verdict) => fit(verdict, '--json').json().findings;

const topics = { max: 4, maxLength: 12, pattern: '^[a-z0-9-]+$', ordered: true, vocabulary: ['parser', 'cli', 'markdown', 'linter'] };

test('a verdict inside the vocabulary and every limit passes', () => {
  const run = fit({ place: topics, current: ['cli'], attach: [why('parser'), why('markdown')], detach: [], propose: [], order: ['markdown', 'parser', 'cli'] }, '--json');
  assert.equal(run.status, 0);
  assert.deepEqual(run.json().findings, []);
  assert.deepEqual(run.json().unchecked, []);
});

test('an attached label the vocabulary lacks is a proposal, and its variant points at the existing label', () => {
  assert.deepEqual(findings({ place: topics, current: [], attach: [why('yaml'), why('mark-down')], propose: [], order: ['yaml', 'mark-down'] }), [
    'attach yaml: not in the vocabulary; propose it instead',
    'attach mark-down: not in the vocabulary, a variant of markdown; attach markdown',
  ]);
});

test('a proposal the vocabulary already holds, in any case or separator, is an attach', () => {
  assert.deepEqual(findings({ place: topics, current: [], propose: [why('linter'), why('c-l-i')], order: ['linter', 'c-l-i'] }), [
    'propose linter: the vocabulary already has linter; attach it',
    'propose c-l-i: the vocabulary already has cli; attach it',
  ]);
});

test('form breaks the place pattern and length, counted in characters', () => {
  const place = { ...topics, vocabulary: undefined };
  assert.deepEqual(findings({ place, current: [], propose: [why('Agent Skills'), why('really-long-one'), why('ü-ok')], order: ['Agent Skills', 'really-long-one', 'ü-ok'] }), [
    'propose Agent Skills: breaks the place pattern ^[a-z0-9-]+$',
    'propose really-long-one: 15 characters, over the place maxLength 12',
    'propose ü-ok: breaks the place pattern ^[a-z0-9-]+$',
  ]);
});

test('the count includes kept, attached and proposed labels', () => {
  const run = findings({ place: topics, current: ['cli', 'linter'], detach: [why('linter')], attach: [why('parser'), why('markdown')], propose: [why('ast'), why('yaml')], order: ['markdown', 'parser', 'cli', 'ast', 'yaml'] });
  assert.deepEqual(run, ['5 labels once every proposal is accepted, over the place max 4']);
});

test('a detach of a label the item lacks, or an attach of one it has, is a finding', () => {
  assert.deepEqual(findings({ place: topics, current: ['cli'], attach: [why('cli')], detach: [why('parser')], order: ['cli'] }), [
    'attach cli: already on the item',
    'detach parser: not on the item',
  ]);
});

test('two labels that differ only in case or separators are one label', () => {
  assert.deepEqual(findings({ place: { ...topics, vocabulary: undefined, pattern: undefined }, current: ['fact-check'], propose: [why('FactCheck')], order: ['fact-check', 'FactCheck'] }), [
    'fact-check and FactCheck: one label once case and separators are dropped',
  ]);
});

test('a symbol that makes a label its own word keeps it apart', () => {
  assert.deepEqual(findings({ place: { vocabulary: ['c', 'cpp'] }, current: ['c'], attach: [why('c++')] }), ['attach c++: not in the vocabulary; propose it instead']);
  assert.deepEqual(findings({ place: { vocabulary: ['c', 'c++', 'c#'] }, current: ['c'], attach: [why('c++'), why('c#')] }), []);
  assert.deepEqual(findings({ place: { vocabulary: ['🐛', '🚀'] }, current: ['🐛'], attach: [why('🚀')] }), []);
});

test('an ordered place needs the order to hold every resulting label once and nothing else', () => {
  assert.deepEqual(findings({ place: topics, current: ['cli'], attach: [why('parser')], order: ['parser', 'linter', 'parser'] }), [
    'order: cli is missing',
    'order: linter is not a resulting label',
    'order: parser appears twice',
  ]);
  assert.deepEqual(findings({ place: topics, current: [], attach: [why('parser')] }), ['order: missing, and the place shows order']);
  assert.deepEqual(findings({ place: { ...topics, ordered: false }, current: [], attach: [why('parser')] }), []);
});

test('an excluded term or contact data never becomes a label', () => {
  assert.deepEqual(findings({ place: { max: 9 }, exclude: ['acme'], current: [], propose: [why('acme-portal'), why('ops@example.com'), why('https://x.example')], order: ['acme-portal', 'ops@example.com', 'https://x.example'] }), [
    'propose acme-portal: holds the excluded term acme',
    'propose ops@example.com: looks like contact data or a link',
    'propose https://x.example: looks like contact data or a link',
  ]);
});

test('every attach, detach and proposal carries a reason and evidence', () => {
  assert.deepEqual(findings({ place: { max: 9 }, current: ['cli'], detach: [{ label: 'cli', reason: 'no subject supports it' }], propose: [{ label: 'ast', evidence: 'line 3' }] }), [
    'detach cli: no evidence',
    'propose ast: no reason',
  ]);
  assert.deepEqual(findings({ place: { max: 9 }, current: [], propose: [{ label: 'ast', reason: 'r', evidence: [] }] }), ['propose ast: no evidence']);
});

test('a limit the profile left unknown is listed as unchecked, never failed', () => {
  const run = fit({ place: {}, current: [], propose: [why('Anything Goes')] }, '--json');
  assert.equal(run.status, 0);
  assert.deepEqual(run.json().unchecked, ['max', 'maxLength', 'pattern', 'vocabulary', 'ordered']);
});

test('text output names each finding and exits 1', () => {
  const run = fit({ place: topics, current: [], attach: [why('yaml')], order: ['yaml'] });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /^FINDING attach yaml: not in the vocabulary; propose it instead$/m);
});

test('a missing file, bad JSON or a label without a name is a usage error', () => {
  assert.equal(spawnSync(process.execPath, [join(link, 'scripts', 'fit.mjs')], { encoding: 'utf8' }).status, 2);
  assert.equal(fit('{not json').status, 2);
  assert.equal(fit({ place: {}, attach: [{ reason: 'r', evidence: 'e' }] }).status, 2);
  assert.equal(fit({ attach: [] }).status, 2);
});

test('a list field given as anything but a list of labels is a usage error, never a finding', () => {
  for (const verdict of [
    { place: {}, current: 'bug' },
    { place: {}, exclude: 'acme', propose: [why('x')] },
    { place: { vocabulary: 'bug, docs' }, attach: [why('docs')] },
    { place: {}, order: 'bug' },
    { place: {}, current: ['bug', 7] },
  ]) {
    const run = fit(verdict);
    assert.equal(run.status, 2, JSON.stringify(verdict));
    assert.match(run.stderr, /^fit: /);
  }
});
