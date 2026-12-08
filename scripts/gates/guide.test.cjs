'use strict';
// A rule a gate decides, or a list two skills carry inline, can drift with nothing turning red: a guide sentence that
// restates a gate's number, or two copies of one list. These tests turn that drift red.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { WHEN_WINDOW } = require('./skills.cjs');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('the guide states the description window the skills gate enforces', () => {
  assert.equal(typeof WHEN_WINDOW, 'number');
  assert.match(read('AGENTS.md'), new RegExp('within its first ' + WHEN_WINDOW + ' characters'));
});

// Each scan keeps its list inline, since a skill ships and runs alone; the guide's Conventions map names both copies.
const testDirs = (rel) => {
  const match = /const TEST_DIRS = new Set\(\[([^\]]*)\]\)/.exec(read(rel));
  assert.ok(match, rel + ' declares TEST_DIRS');
  const names = [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
  assert.ok(names.length > 0, rel + ' lists its folders in single quotes');
  return names;
};

test("demock's scan and re0-readme's audit carry one TEST_DIRS list, and the guide maps both copies", () => {
  assert.deepEqual(testDirs('skills/breadth/re0-readme/scripts/audit.mjs'), testDirs('skills/depth/demock/scripts/scan.mjs'));
  const entry = read('docs/skill-conventions.md').split('\n').find((line) => line.startsWith('- **test paths**'));
  assert.ok(entry, 'the Conventions map has a test paths entry');
  assert.match(entry, /`demock`/);
  assert.match(entry, /`re0-readme`/);
});
