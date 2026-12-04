#!/usr/bin/env node
// Check that an elon item table is filled for each row's verdict before the approval stop is shown.
// The table is the first Markdown table whose header holds the columns below; each row is one item.
// Usage: node table.mjs <file> [--json]
// Exit codes: 0 every row is filled; 1 a row misses a cell its verdict needs; 2 usage, an unreadable file or no item table.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node table.mjs <file> [--json]';
export const COLUMNS = ['Item', 'Serves', 'Source', 'Holds', 'Bought', 'Orphans', 'Re-add', 'Verdict', 'Reason'];
export const VERDICTS = ['keep', 'mandated', 'remove', 'defer', 'simplify', 'accelerate', 'automate', 'ask', 'stopped'];
// A kept item may carry several of these proposals at once, joined by +, each approved on its own.
const COMBINABLE = ['simplify', 'accelerate', 'automate'];
const HOLDS = ['yes', 'no', 'unknown'];
const DATE = /\b\d{4}-\d{2}-\d{2}\b/g;
const exists = (day) => !Number.isNaN(Date.parse(day + 'T00:00:00Z')) && new Date(day + 'T00:00:00Z').toISOString().startsWith(day);
// The form ladder, lightest first; a checklist is a table and a hook is a check.
export const RUNGS = ['existing', 'sentence', 'table', 'check', 'script', 'skill', 'plugin'];
const SYNONYMS = { checklist: 'table', hook: 'check' };
const named = (rung) => new RegExp('\\b(' + [rung, ...Object.keys(SYNONYMS).filter((s) => SYNONYMS[s] === rung)].join('|') + ')\\b', 'i');
// Step 3's cost and value opener may come first; the rung is the first word after it.
const OPENER = /^\s*cost\s+(high|medium|low)\s*,\s*value\s+(high|medium|low)\s*[;:,]?/i;

export class InputError extends Error {}

// Split a Markdown table line into trimmed cells, keeping an escaped pipe inside its cell.
export function cells(line) {
  const inner = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  return inner.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

export function findTable(text) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].trim().startsWith('|')) continue;
    const head = cells(lines[i]);
    if (!COLUMNS.every((c) => head.includes(c))) continue;
    if (!/^\|?\s*:?-{3,}/.test(lines[i + 1].trim())) continue;
    const rows = [];
    for (let j = i + 2; j < lines.length && lines[j].trim().startsWith('|'); j++) {
      const values = cells(lines[j]);
      const row = Object.fromEntries(head.map((name, k) => [name, values[k] ?? '']));
      rows.push({ line: j + 1, row });
    }
    return rows;
  }
  return null;
}

// A deferral's Reason writes resume with its condition and a date, and stop with the signal or date that drops it for good.
// The resume clause runs from the word resume to the next stop, so a stop date never stands in for the resume date.
export function checkDefer(reason) {
  const problems = [];
  const missing = (reason.match(DATE) ?? []).filter((day) => !exists(day));
  if (missing.length) problems.push('a deferral date does not exist: ' + missing.join(', '));
  const at = reason.search(/\bresumes?\b/i);
  const resume = at < 0 ? '' : reason.slice(at).split(/\bstops?\b/i)[0];
  if (!(resume.match(DATE) ?? []).length) problems.push('a deferral writes its resume condition with a date in Reason: resume ... YYYY-MM-DD');
  if (!/\bstops?\b/i.test(reason)) problems.push('a deferral writes its stop condition in Reason: stop ... (the signal or date that drops it for good)');
  return problems;
}

// An automation's Reason opens with its rung, then names every rung below it with what it failed on or why it was skipped.
// A rung word anywhere else in the sentence names nothing: "check with the owner" is not the check rung.
export function checkRung(reason) {
  const rest = reason.replace(OPENER, '').trimStart();
  const first = (rest.match(/^[a-z]+/i) ?? [''])[0].toLowerCase();
  const rung = SYNONYMS[first] ?? first;
  if (!RUNGS.includes(rung)) return ['an automation opens its Reason with its rung, after a cost and value opener if any: ' + RUNGS.slice(0, -1).join(', ') + ' or ' + RUNGS.at(-1)];
  const after = rest.slice(first.length);
  const unnamed = RUNGS.slice(0, RUNGS.indexOf(rung)).filter((lower) => !named(lower).test(after));
  return unnamed.length ? ['an automation at ' + rung + ' names each rung below it in Reason with what it failed on or why it was skipped: ' + unnamed.join(', ')] : [];
}

export function checkRow(row) {
  const problems = [];
  const verdicts = row.Verdict.toLowerCase().split('+').map((v) => v.trim()).filter(Boolean);
  const verdict = verdicts.length === 1 ? verdicts[0] : 'several';
  const holds = row.Holds.toLowerCase().split(/[\s,;]/)[0];
  const need = (name, why) => {
    if (!row[name]) problems.push(name + ' is empty' + (why ? ': ' + why : ''));
  };
  if (verdict === 'stopped') {
    need('Item');
    need('Reason', 'say what stopped the run before this row');
    return problems;
  }
  if (verdict === 'several') {
    const alone = verdicts.filter((v) => !COMBINABLE.includes(v));
    const kept = verdicts.filter((v) => COMBINABLE.includes(v)).join(' + ');
    if (alone.length) problems.push('verdict "' + row.Verdict + '" joins ' + alone.join(', ') + ', which stands alone; only ' + COMBINABLE.join(', ') + ' combine with +' + (alone.includes('keep') && kept ? '; a kept item that gets an improvement takes it as its verdict, so write ' + kept + ' alone' : ''));
  } else if (!VERDICTS.includes(verdict)) problems.push('verdict "' + row.Verdict + '" is not one of ' + VERDICTS.join(', '));
  if (!HOLDS.includes(holds)) problems.push('Holds must be yes, no or unknown');
  if ((verdict === 'remove' || verdict === 'defer') && holds === 'unknown') problems.push('a ' + (verdict === 'remove' ? 'removal' : 'deferral') + ' with an unknown source is an owner question: make the verdict ask');
  if (verdict === 'mandated' && holds === 'unknown') problems.push('a constraint whose force is unknown is an uncertain mandate: make the verdict ask');
  if (verdict === 'mandated' && holds === 'no') problems.push('a constraint no longer in force is not mandated: judge the item like any other');
  need('Item');
  need('Serves', 'name the goal or parent need the item serves');
  need('Source', 'name the person who gave it, or write none found and where it was searched');
  if (verdict !== 'ask') need('Bought', 'say what the item buys, or that it buys nothing now');
  if (verdict === 'remove' || verdict === 'defer') {
    need('Orphans', 'list what depends on the item, or write none');
    need('Re-add', 'say what putting it back would cost');
  }
  need('Reason', verdict === 'ask' ? 'write the question for the owner' : '');
  if (verdict === 'defer' && row.Reason) problems.push(...checkDefer(row.Reason));
  if (verdicts.includes('automate') && row.Reason) problems.push(...checkRung(row.Reason));
  return problems;
}

export function check(path) {
  if (!existsSync(path)) throw new InputError('no such file: ' + path);
  const rows = findTable(readFileSync(path, 'utf8'));
  if (!rows) throw new InputError('no item table with the columns ' + COLUMNS.join(', ') + ' in ' + path);
  const problems = [];
  for (const { line, row } of rows) for (const message of checkRow(row)) problems.push({ line, item: row.Item, message });
  return { file: path, rows: rows.length, problems, ok: problems.length === 0 };
}

export function format(result) {
  const out = result.problems.map((p) => result.file + ':' + p.line + ' ' + (p.item || '(no item)') + ': ' + p.message);
  out.push(result.ok ? result.rows + ' row(s) filled for their verdicts' : 'FAIL: ' + result.problems.length + ' problem(s)');
  return out.join('\n');
}

export function main(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { json: { type: 'boolean' }, help: { type: 'boolean' } } }));
  } catch (error) {
    if (typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS')) {
      console.error(error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length !== 1) {
    console.error('name exactly one file\n' + USAGE);
    return 2;
  }
  let result;
  try {
    result = check(positionals[0]);
  } catch (error) {
    if (error instanceof InputError) {
      console.error('table: ' + error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  console.log(values.json ? JSON.stringify(result) : format(result));
  return result.ok ? 0 : 1;
}

// An installed skill is often a link to its source folder; Node resolves import.meta.url through the link while argv keeps
// the link path, so both sides are compared as real paths or a call through the link exits 0 having done nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));

