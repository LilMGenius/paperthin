'use strict';
// The body check CI runs on the owner's pull requests is the copy repokit installs, .github/pr-body.mjs run by
// .github/workflows/pr-body.yml; these cases prove it can fail here, on bodies of the kind this repository writes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const script = path.join(__dirname, '..', '..', '.github', 'pr-body.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-body-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
let count = 0;
const run = (body) => {
  count += 1;
  const file = path.join(dir, 'body-' + count + '.md');
  fs.writeFileSync(file, body);
  return spawnSync(process.execPath, [script, file], { encoding: 'utf8' });
};
const parts = (body) => run(body).stdout.split('\n').filter((line) => line.startsWith('  ')).map((line) => line.trim().split(':')[0]);

const FULL = [
  'A setting that falls back to a sample value once its variable is unset passed the scan.',
  '',
  'Cause: scripts/scan.mjs had no kind for a development default.',
  '',
  '| case | before | after |',
  '| --- | --- | --- |',
  '| a fallback to a sample value | not reported | reported |',
  '',
  'Checks: npm test 12 passed, npm run check exit 0.',
].join('\n');

test('the merge argument passes', () => {
  const result = run(FULL);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('a summary of what changed lacks the cause, the table and the checks, and fails', () => {
  assert.equal(run('Adds the body check.').status, 1);
  assert.deepEqual(parts('Unit P1-05, carried from a runner branch and signed. - a tag follows its commit to the new id'), ['cause', 'table', 'checks']);
  assert.deepEqual(parts('- bump both plugin manifests, package.json and package-lock.json to 9.9.9'), ['cause', 'table', 'checks']);
});

test('each part missing alone is named', () => {
  assert.deepEqual(parts('## Evidence\n\n' + FULL.split('\n').slice(2).join('\n')), ['opening']);
  assert.deepEqual(parts(FULL.replace('scripts/scan.mjs', 'the scanner')), ['cause']);
  assert.deepEqual(parts(FULL.replace('| case | before | after |', '| case | old | new |')), ['table']);
  assert.deepEqual(parts(FULL.replace('npm test 12 passed, npm run check exit 0.', 'everything passes.')), ['checks']);
});

test('a run without a body file is a usage error', () => {
  assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 2);
});
