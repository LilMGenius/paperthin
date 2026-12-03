#!/usr/bin/env node
// Check that a restart's record ledger covers every item the old line's record stores hold, one row each, with a verdict from the closed set.
// A ledger row is a Markdown table row of four cells: item, what it recorded, verdict, evidence. The item is `<store> #<n>`, or `<store> #<n>.<k>`
// for the k-th part of item n kept on its own row (a review finding the author did not take), and may be link text. A listing holds item numbers
// only, so a part row is checked for its item's number, its verdict and its evidence, never for whether every part has a row.
// Each --store runs its command at check time, never a typed count, and reads the numbers it prints: one per line, or a JSON array of numbers
// or of objects with a `number` field. A listing that fails, prints anything else or prints nothing could not answer, so its store was not checked;
// --empty <name> declares a store that holds no item, so its empty listing answers. A store whose items carry no number is declared with
// --hand <name> and its rows are checked for verdict and evidence only; a row of a store neither listed nor declared fails.
// A `missing` row whose evidence starts `luck:` is a fix that crossed without the test that proved it, and the tally counts it apart.
// Usage: node record-ledger.mjs <ledger.md> [--store <name>=<listing command> ...] [--empty <name> ...] [--hand <name> ...]
// Each listing command runs in the folder the check was started from, so start it in the checkout whose records the listing reads.
// Exit codes, numbered as the restart handoff numbers its own: 0 every listed store has one row per item and every row a verdict from the set
// and its evidence; 1 usage or an unreadable ledger; 2 a row is missing, repeated, outside its listing, of an undeclared store, not written
// as an item, carries a verdict outside the set or no evidence, or holds by luck under a verdict other than `missing`;
// 75 a listing could not answer and nothing failed, so nothing passed (EX_TEMPFAIL, never 0).
import { readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node record-ledger.mjs <ledger.md> [--store <name>=<listing command> ...] [--empty <name> ...] [--hand <name> ...], at least one --store or --hand';
export const VERDICTS = ['kept', 'designed out', 'other owner', 'dropped', 'missing'];
export const SKIP = 75;
// The luck mark, bare or in the backticks the skill prints it in.
const LUCK = /^(?:`luck:`|luck:)/;
const STORE = /^[A-Za-z][\w-]*$/;
const ITEM = /^(?:\[(.+)\]\([^)]*\)|(.+))$/;
const ID = /^([A-Za-z][\w-]*) #(\d+)(?:\.(\d+))?$/;

// Every table row whose first cell names an item, and as `unread` every row whose first cell holds a number in a shape the ledger does not take;
// the rest of the file is free prose. A verdict may keep the backticks the skill prints it in.
export function rows(text) {
  const out = [];
  const unread = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line.trim().startsWith('|')) return;
    const cells = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
    const label = ITEM.exec(cells[0]);
    const name = label ? (label[1] ?? label[2]).trim() : '';
    const id = ID.exec(name);
    if (!id) {
      if (/#\s*\d/.test(name)) unread.push({ line: index + 1, name });
      return;
    }
    if (cells.length > 2) cells[2] = cells[2].replace(/^`(.*)`$/, '$1');
    out.push({ line: index + 1, store: id[1], n: Number(id[2]), part: id[3] === undefined ? null : Number(id[3]), name: id[0], cells });
  });
  out.unread = unread;
  return out;
}

// Whether a row is a fix that crossed without its test; its verdict must then be `missing`.
export const lucky = (row) => LUCK.test(row.cells[3] ?? '');

// What is wrong with the ledger against the listings that answered; an empty list is whole. `known` names every store the check was told of,
// listed or numbered by hand, so a row of any other store is one whose listing was forgotten.
export function problems(found, listed, known = new Set(listed.keys())) {
  const out = (found.unread ?? []).map((row) => `line ${row.line}: "${row.name}" is not an item; write it as <store> #<n> or <store> #<n>.<k>, the store one word`);
  for (const row of found) {
    if (row.cells.length !== 4) {
      out.push(`line ${row.line}: the row has ${row.cells.length} cells; a ledger row takes 4 (item, what it recorded, verdict, evidence)`);
      continue;
    }
    if (!VERDICTS.includes(row.cells[2])) out.push(`line ${row.line}: verdict "${row.cells[2]}" is outside ${VERDICTS.join(', ')}`);
    if (!row.cells[3].replace(LUCK, '').trim()) out.push(`line ${row.line}: ${row.name} names no evidence`);
    else if (lucky(row) && row.cells[2] !== 'missing') out.push(`line ${row.line}: ${row.name} holds by luck, so its verdict stays missing until a test guards it`);
  }
  for (const store of new Set(found.map((row) => row.store))) {
    if (known.has(store)) continue;
    const k = found.filter((row) => row.store === store).length;
    out.push(`${store}: ${k} row${k === 1 ? '' : 's'} name${k === 1 ? 's' : ''} a store given no --store listing and no --hand declaration`);
  }
  for (const [store, numbers] of listed) {
    const mine = found.filter((row) => row.store === store);
    const count = new Map();
    for (const row of mine) count.set(row.name, (count.get(row.name) ?? 0) + 1);
    for (const n of numbers) {
      const k = count.get(`${store} #${n}`) ?? 0;
      if (k === 0) out.push(`${store} #${n} has no row`);
    }
    for (const [name, k] of count) if (k > 1) out.push(`${name} has ${k} rows`);
    const held = new Set(numbers);
    for (const row of mine) {
      if (held.has(row.n)) continue;
      out.push(row.part === null ? `${row.name} has a row, but the ${store} listing does not hold it` : `${row.name} has a row, but the ${store} listing does not hold #${row.n}`);
    }
  }
  return out;
}

// The numbers a listing printed, or null when it printed something a listing does not.
export function numbers(stdout) {
  const text = stdout.trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const list = JSON.parse(text).map((item) => (typeof item === 'object' && item !== null ? item.number : item));
      return list.every(Number.isInteger) ? list : null;
    } catch {
      return null;
    }
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  return lines.every((line) => /^\d+$/.test(line)) ? lines.map(Number) : null;
}

// An empty listing answers only for a store declared empty: a tracker pointed at the wrong place, or a query that matched nothing, prints nothing too.
function listing(store) {
  const run = spawnSync(store.command, { shell: true, encoding: 'utf8', timeout: 120000, windowsHide: true, maxBuffer: 1 << 26 });
  if (run.error || run.status !== 0) return { reason: run.error ? run.error.message : `exit ${run.status ?? run.signal}: ${(run.stderr || run.stdout).trim().split(/\r?\n/)[0] ?? ''}` };
  const list = numbers(run.stdout);
  if (!list) return { reason: `printed something other than numbers: ${run.stdout.trim().split(/\r?\n/)[0].slice(0, 80)}` };
  if (!list.length && !store.empty) return { reason: `printed no item; pass --empty ${store.name} when the store holds none` };
  return { list };
}

export function main(argv) {
  let options;
  try {
    options = parseArgs({ args: argv, allowPositionals: true, options: {
      store: { type: 'string', multiple: true, default: [] },
      empty: { type: 'string', multiple: true, default: [] },
      hand: { type: 'string', multiple: true, default: [] },
    } });
    const { store, empty, hand } = options.values;
    if (options.positionals.length !== 1 || !(store.length || hand.length)) throw new Error('give one ledger and at least one --store or --hand');
    options.stores = store.map((entry) => {
      const at = entry.indexOf('=');
      const name = entry.slice(0, at).trim();
      if (at < 0 || !STORE.test(name) || !entry.slice(at + 1).trim()) throw new Error(`--store takes <name>=<listing command>: ${entry}`);
      return { name, command: entry.slice(at + 1), empty: empty.includes(name) };
    });
    const names = new Set(options.stores.map((entry) => entry.name));
    for (const name of [...empty, ...hand]) if (!STORE.test(name)) throw new Error(`a store name is one word: ${name}`);
    for (const name of empty) if (!names.has(name)) throw new Error(`--empty ${name} names no --store listing`);
    for (const name of hand) if (names.has(name)) throw new Error(`${name} has a --store listing, so it is not numbered by hand`);
    options.hand = new Set(hand);
    options.known = new Set([...names, ...hand]);
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    return 1;
  }
  let text;
  try {
    text = readFileSync(options.positionals[0], 'utf8');
  } catch (error) {
    console.error(`cannot read the ledger: ${error.message}\n${USAGE}`);
    return 1;
  }
  const found = rows(text);
  const listed = new Map();
  const skipped = [];
  for (const store of options.stores) {
    const answer = listing(store);
    if (answer.list) listed.set(store.name, answer.list);
    else skipped.push(`SKIP record-ledger: the ${store.name} listing could not answer (${answer.reason}), so nothing in it was checked`);
  }
  const bad = problems(found, listed, options.known);
  for (const line of bad) console.error(`FAIL record-ledger: ${line}`);
  for (const line of skipped) console.error(line);
  if (bad.length) return 2;
  if (skipped.length) return SKIP;
  const luck = found.filter(lucky).length;
  const tally = VERDICTS.map((verdict) => `${verdict} ${found.filter((row) => row.cells[2] === verdict).length}`).join(', ') + (luck ? ` (luck ${luck})` : '');
  const byHand = [...options.hand].map((store) => {
    const k = found.filter((row) => row.store === store).length;
    return `${store}: ${k} row${k === 1 ? '' : 's'} numbered by hand, not checked against a listing`;
  });
  const items = listed.size ? `${[...listed].map(([store, list]) => `${store} ${list.length}`).join(' and ')} items, one row each` : 'no listed store';
  console.log(`PASS record-ledger: ${items}; ${tally}${byHand.length ? `; ${byHand.join('; ')}` : ''}`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
