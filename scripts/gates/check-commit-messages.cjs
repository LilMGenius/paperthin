#!/usr/bin/env node
'use strict';
/*
 * Commit message form check. AGENTS.md's Commit messages section owns the rules; this script
 * checks only what a machine can decide: the subject's type(scope) shape, case, period and
 * length, a body made of single-line bullets, and an optional closing paragraph of
 * Co-authored-by trailers that credit a human contributor on a carried contribution, and,
 * that only a release commit names a pull request; given --pr and --title, it checks that the
 * range's head commit lands the pull request under its title, followed by its number when that
 * head is the release commit. Whether a bullet says something worth keeping stays a reviewer's judgment.
 * Run from ci.yml and locally with a revision range.
 */

const { spawnSync } = require('child_process');

const TYPES = ['feat', 'fix', 'docs', 'refactor', 'chore', 'ci'];
const SUBJECT = new RegExp('^(' + TYPES.join('|') + ')\\(([a-z0-9][a-z0-9.-]*)\\): (.+)$');
const MAX_SUBJECT = 72;
const NUMBERED = / \(#\d+\)$/;
const RELEASE = /^chore\(release\): /;
const TRAILER = /^Co-authored-by: (.+) <([^<>\s]+@[^<>\s]+)>$/;
// A machine co-author: an agent or assistant by name, a [bot] account, or a provider noreply
// address. A person's GitHub noreply address (<id>+<login>@users.noreply.github.com) passes.
const MACHINE = /\b(claude|codex|copilot|chatgpt|openai|anthropic|gemini|cursor|devin|sisyphus)\b|\[bot\]|^noreply@|^no-reply@/i;

function checkMessage(message) {
  const problems = [];
  const lines = message.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n');
  const subject = lines[0];
  const match = SUBJECT.exec(subject);
  if (!match) problems.push('subject is not type(scope): description');
  else if (!/^[a-z0-9\x60]/.test(match[3])) problems.push('description does not start lowercase');
  if (NUMBERED.test(subject) && !RELEASE.test(subject)) problems.push('only a release commit names a pull request: drop the (#n)');
  if (/\.$/.test(subject)) problems.push('subject ends with a period');
  if (subject.length > MAX_SUBJECT) problems.push('subject is ' + subject.length + ' characters, over ' + MAX_SUBJECT);
  if (lines.length > 1 && lines[1] !== '') problems.push('no blank line after the subject');
  let body = lines.slice(2);
  const lastBreak = body.lastIndexOf('');
  const closing = body.slice(lastBreak + 1);
  if (closing.length && closing.every((line) => TRAILER.test(line))) {
    body = body.slice(0, Math.max(lastBreak, 0));
    for (const line of closing) {
      const [, name, email] = TRAILER.exec(line);
      if (MACHINE.test(name) || MACHINE.test(email)) problems.push('co-author is not a human contributor: ' + line.slice(0, 60));
    }
  }
  for (const line of body) {
    if (!line.trim()) continue;
    if (!line.startsWith('- ')) problems.push('body line is not a bullet: ' + line.slice(0, 60));
    else if (/(^|[^.])\.$/.test(line)) problems.push('bullet ends with a period: ' + line.slice(0, 60));
  }
  return problems;
}

// A pull request lands by a fast-forward push of its head commit, so the subject it lands under is that
// commit's own: the pull request's title, followed by its number when the head is the release commit,
// the one commit that names a pull request, so the log reads as the changes themselves.
function checkLanding(range, number, title) {
  const head = range.includes('..') ? range.slice(range.lastIndexOf('..') + 2) || 'HEAD' : range;
  const git = spawnSync('git', ['log', '-1', '--format=%s', head], { encoding: 'utf8' });
  if (git.status !== 0) {
    console.error('::error::cannot read the head commit ' + head + ': ' + (git.stderr || '').trim().split('\n')[0]);
    process.exit(2);
  }
  const subject = git.stdout.replace(/\n$/, '');
  const release = RELEASE.test(title);
  const expected = release ? title + ' (#' + number + ')' : title;
  if (subject === expected) return true;
  console.error('::error::the head commit lands as "' + subject + '", but this pull request must land as "' + expected + '"');
  if (release) console.error('  amend the head commit subject to "' + expected + '", or retitle the pull request to the head subject without its (#' + number + ')');
  else console.error('  amend the head commit subject to the title, or retitle the pull request to the head subject; only a release commit carries (#' + number + ')');
  return false;
}

function main() {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const at = args.indexOf(name);
    if (at < 0) return undefined;
    const value = args[at + 1];
    args.splice(at, 2);
    return value === undefined ? '' : value;
  };
  const number = flag('--pr');
  const title = flag('--title');
  const range = args[0];
  if (!range || (number === undefined) !== (title === undefined) || number === '' || title === '') {
    console.error('usage: node scripts/gates/check-commit-messages.cjs <revision-range> [--pr <number> --title <title>]');
    process.exit(2);
  }
  const git = spawnSync('git', ['log', '--no-merges', '--format=%h%x00%B%x1e', range], { encoding: 'utf8' });
  if (git.status !== 0) {
    console.error('::error::cannot read commit range ' + range + ': ' + (git.stderr || '').trim().split('\n')[0]);
    process.exit(2);
  }
  const log = git.stdout;
  let failed = 0;
  let checked = 0;
  for (const entry of log.split('\x1e')) {
    const trimmed = entry.replace(/^\n+/, '');
    if (!trimmed) continue;
    const [sha, message] = trimmed.split('\x00');
    checked++;
    const problems = checkMessage(message);
    if (!problems.length) continue;
    failed++;
    console.error('::error::' + sha + ' ' + message.split('\n')[0]);
    for (const problem of problems) console.error('  ' + problem);
  }
  console.log('check-commit-messages: ' + checked + ' checked, ' + failed + ' failed');
  const landed = number === undefined || checkLanding(range, number, title);
  if (failed || !landed) process.exit(1);
}

if (require.main === module) main();

module.exports = { checkMessage };
