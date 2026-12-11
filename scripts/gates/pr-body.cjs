#!/usr/bin/env node
'use strict';
/*
 * Pull request body check. docs/shipping.md owns the form the repository owner's pull requests carry, the merge
 * argument a later reader checks the change against; this script checks only what a machine can find: a paragraph
 * before the first heading, a Cause: line naming a file, a table whose header has a before and an after column, and a
 * line reporting what ran with an exit code or a count passed or failed. Whether each part is true stays the writer's.
 * Run from ci.yml with the body in PR_BODY, and locally with a body file:
 *   node scripts/gates/pr-body.cjs [<body.md>]
 */

const fs = require('node:fs');

const LEAD = /^(?:\*\*)?(?:Cause|Failing input|Fixes|Closes)\b/i;
const CAUSE = /^(?:\*\*)?Cause(?:\*\*)?\s*:/;
const FILE = /[\w-]+\/[\w./-]+|\b[\w-]+\.(?:m?js|cjs|ts|tsx|md|json|ya?ml|py|rs|go|sh)\b/;
const ROW = /^\s*\|.*\|\s*$/;
const RULE = /^\s*\|[\s:|-]+\|\s*$/;
const RAN = /\bexit\s*\d\b|\bexit code\b|\b\d+ (?:tests?|passed|failed)\b/i;

function check(body) {
  const text = String(body || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const problems = [];
  const opening = text.split(/^#{1,6} /m)[0].split('\n').filter((line) => !LEAD.test(line.trim())).join('\n').trim();
  if (!opening) problems.push('opening: no paragraph before the first heading says what was wrong');
  if (!lines.some((line) => CAUSE.test(line.trim()) && FILE.test(line))) problems.push('cause: no Cause: line names the file where the wrong decision sat');
  const header = lines.find((line, i) => ROW.test(line) && RULE.test(lines[i + 1] || ''));
  if (!header || !/\bbefore\b/i.test(header) || !/\bafter\b/i.test(header)) problems.push('table: no table has a before and an after column');
  if (!lines.some((line) => RAN.test(line))) problems.push('checks: no line reports what ran with an exit code or a count passed or failed');
  return problems;
}

function main(args, env) {
  if (args.length > 1) {
    console.error('usage: node scripts/gates/pr-body.cjs [<body.md>], or the body in PR_BODY');
    return 2;
  }
  const body = args.length ? fs.readFileSync(args[0], 'utf8') : env.PR_BODY;
  if (body === undefined) {
    console.error('usage: node scripts/gates/pr-body.cjs [<body.md>], or the body in PR_BODY');
    return 2;
  }
  const problems = check(body);
  for (const problem of problems) console.log(problem);
  console.log(problems.length ? 'pull request body: ' + problems.length + ' part(s) missing (docs/shipping.md, Releasing)' : 'pull request body: ok');
  return problems.length ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2), process.env);

module.exports = { check };
