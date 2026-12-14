#!/usr/bin/env node
'use strict';
// The release gate: every deterministic rule AGENTS.md names, run by npm run check locally and in CI. Each failure prints as file:line, and as an annotation on GitHub.
const path = require('node:path');
const { buildRules, mixedLanguage } = require('../../skills/breadth/re0-readme/scripts/audit.mjs');
const { listFiles, read, problem } = require('./repo.cjs');

const gates = ['skills', 'catalog', 'links', 'prose', 'llms', 'audience'];
const root = path.join(__dirname, '..', '..');

// The audience audit reads the root README alone, so the audience gate also reads each translation alone, in its own language: a
// sentence or cell in another language (R16) or a sentence that switches to another (R17) fails there as it does in README.
function translations(root) {
  const why = Object.fromEntries(buildRules([]).map((rule) => [rule.id, rule.why]));
  return listFiles(root, 'assets/i18n').filter((file) => /\/README\.[^/]+\.md$/.test(file))
    .flatMap((file) => mixedLanguage(read(root, file)).hits.map((hit) => problem(file, hit.line, hit.id + ': ' + why[hit.id] + ': ' + hit.text)));
}

let failed = 0;
for (const name of gates) {
  const problems = require('./' + name + '.cjs').check(root).concat(name === 'audience' ? translations(root) : []);
  for (const { file, line, message } of problems) {
    const where = file + (line ? ':' + line : '');
    console.error(process.env.GITHUB_ACTIONS ? '::error file=' + file + (line ? ',line=' + line : '') + '::' + where + ': ' + message : where + ': ' + message);
  }
  console.log(name + ': ' + (problems.length ? problems.length + ' problem(s)' : 'ok'));
  failed += problems.length;
}
process.exit(failed ? 1 : 0);
