'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { check } = require('./pr-body.cjs');

const script = path.join(__dirname, 'pr-body.cjs');
const parts = (body) => check(body).map((problem) => problem.split(':')[0]);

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
  assert.deepEqual(check(FULL), []);
});

test('a summary of what changed lacks the cause, the table and the checks', () => {
  assert.deepEqual(parts('Unit P1-05, carried from a runner branch and signed. - a tag follows its commit to the new id'), ['cause', 'table', 'checks']);
  assert.deepEqual(parts('- bump both plugin manifests, package.json and package-lock.json to 9.9.9'), ['cause', 'table', 'checks']);
});

test('each part missing alone is named', () => {
  assert.deepEqual(parts('## Evidence\n\n' + FULL.split('\n').slice(2).join('\n')), ['opening']);
  assert.deepEqual(parts(FULL.replace('scripts/scan.mjs', 'the scanner')), ['cause']);
  assert.deepEqual(parts(FULL.replace('| case | before | after |', '| case | old | new |')), ['table']);
  assert.deepEqual(parts(FULL.replace('npm test 12 passed, npm run check exit 0.', 'everything passes.')), ['checks']);
});

test('CI hands the body in PR_BODY: a missing part exits 1, none exits 0, no body at all is a usage error', () => {
  const run = (env) => spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  const base = { ...process.env };
  delete base.PR_BODY;
  assert.equal(run({ ...base, PR_BODY: FULL }).status, 0);
  const empty = run({ ...base, PR_BODY: '' });
  assert.equal(empty.status, 1);
  assert.match(empty.stdout, /cause: /);
  assert.equal(run(base).status, 2);
});
