#!/usr/bin/env node
// Fit check for labelchk: hold one label verdict to the place's own vocabulary and limits, so a coined label cannot pass
// as an existing one and a limit cannot be met from memory. Relevance and order by search value stay judgment.
// Input: one JSON file per item and label field:
//   place: { max, maxLength, pattern, ordered, vocabulary } (vocabulary a list of label names, pattern a regular expression
//     source run with the u flag); a place field left out is unknown: it is listed as unchecked, never failed;
//   exclude: private terms, matched inside a label with case and separators dropped, so a short term also flags a longer
//     word that holds it (ann in annotation), erring toward the human's look;
//   current: the labels on the item now;
//   attach, detach, propose: the changes, not the final set, each entry { label, reason, evidence }, an empty evidence
//     list counting as none;
//   order: the final labels (current minus detach, plus attach and propose) in order, left out where the place has none.
// current, exclude, order and place.vocabulary are lists of strings; any other form is an unreadable verdict.
// Any other field (a value's source, a proposal's description and nearest label) is carried and ignored.
// Usage: node fit.mjs <verdict.json> [--json]
// Exit codes: 0 no finding; 1 one or more findings; 2 usage or an unreadable verdict.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node fit.mjs <verdict.json> [--json]';
const PLACE_FIELDS = ['max', 'maxLength', 'pattern', 'vocabulary', 'ordered'];
const KINDS = ['attach', 'detach', 'propose'];

export class InputError extends Error {}

// Case and separators carry no meaning in a label a reader searches for, so "Fact Check" and "fact-check" are one label;
// any other symbol can, so c, c++ and c# stay three labels and an emoji label stays itself.
const norm = (label) => label.toLowerCase().replace(/[\s._-]/gu, '');
const same = (a, b) => norm(a) !== '' && norm(a) === norm(b);

function strings(value, name) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new InputError(name + ' must be a list of labels');
  return value;
}

function entries(verdict, kind) {
  const list = verdict[kind] ?? [];
  if (!Array.isArray(list)) throw new InputError(kind + ' must be a list');
  for (const entry of list) if (typeof entry?.label !== 'string' || !entry.label) throw new InputError(kind + ' entry without a label');
  return list;
}

export function fit(verdict) {
  if (!verdict || typeof verdict.place !== 'object' || verdict.place === null) throw new InputError('the verdict names no place');
  const { place } = verdict;
  const unchecked = PLACE_FIELDS.filter((field) => place[field] === undefined || place[field] === null);
  const current = strings(verdict.current, 'current') ?? [];
  const lists = Object.fromEntries(KINDS.map((kind) => [kind, entries(verdict, kind)]));
  const vocabulary = strings(place.vocabulary, 'place.vocabulary');
  const order = strings(verdict.order, 'order');
  const pattern = typeof place.pattern === 'string' ? new RegExp(place.pattern, 'u') : null;
  const exclude = (strings(verdict.exclude, 'exclude') ?? []).map(norm).filter(Boolean);
  const findings = [];

  for (const kind of KINDS) {
    for (const { label, reason, evidence } of lists[kind]) {
      const at = kind + ' ' + label + ': ';
      if (kind !== 'detach') {
        if (pattern && !pattern.test(label)) findings.push(at + 'breaks the place pattern ' + place.pattern);
        const length = [...label].length;
        if (place.maxLength && length > place.maxLength) findings.push(at + length + ' characters, over the place maxLength ' + place.maxLength);
        const term = exclude.find((t) => norm(label).includes(t));
        if (term) findings.push(at + 'holds the excluded term ' + verdict.exclude.find((t) => norm(t) === term));
        if (/@|:\/\//.test(label)) findings.push(at + 'looks like contact data or a link');
      }
      if (vocabulary && kind === 'attach' && !vocabulary.includes(label)) {
        const variant = vocabulary.find((v) => same(v, label));
        findings.push(at + (variant ? 'not in the vocabulary, a variant of ' + variant + '; attach ' + variant : 'not in the vocabulary; propose it instead'));
      }
      if (vocabulary && kind === 'propose') {
        const existing = vocabulary.find((v) => same(v, label));
        if (existing) findings.push(at + 'the vocabulary already has ' + existing + '; attach it');
      }
      if (kind === 'attach' && current.includes(label)) findings.push(at + 'already on the item');
      if (kind === 'detach' && !current.includes(label)) findings.push(at + 'not on the item');
      if (!reason) findings.push(at + 'no reason');
      if (!evidence || (Array.isArray(evidence) && !evidence.length)) findings.push(at + 'no evidence');
    }
  }

  const detached = new Set(lists.detach.map((e) => e.label));
  const result = [...new Set([...current.filter((l) => !detached.has(l)), ...lists.attach.map((e) => e.label), ...lists.propose.map((e) => e.label)])];

  for (let i = 0; i < result.length; i++) {
    for (let j = i + 1; j < result.length; j++) {
      if (same(result[i], result[j])) findings.push(result[i] + ' and ' + result[j] + ': one label once case and separators are dropped');
    }
  }
  if (place.max && result.length > place.max) findings.push(result.length + ' labels once every proposal is accepted, over the place max ' + place.max);

  if (order) {
    for (const label of result) if (!order.includes(label)) findings.push('order: ' + label + ' is missing');
    for (const label of new Set(order)) if (!result.includes(label)) findings.push('order: ' + label + ' is not a resulting label');
    for (const label of new Set(order)) if (order.indexOf(label) !== order.lastIndexOf(label)) findings.push('order: ' + label + ' appears twice');
  } else if (place.ordered === true && result.length) {
    findings.push('order: missing, and the place shows order');
  }

  return { findings, unchecked };
}

function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  } catch (error) {
    console.error('fit: ' + error.message + '\n' + USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length !== 1) {
    console.error('name one verdict file\n' + USAGE);
    return 2;
  }
  let result;
  try {
    result = fit(JSON.parse(readFileSync(positionals[0], 'utf8')));
  } catch (error) {
    if (error instanceof InputError || error instanceof SyntaxError || error.code === 'ENOENT') {
      console.error('fit: ' + error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  if (values.json) console.log(JSON.stringify(result));
  else {
    for (const finding of result.findings) console.log('FINDING ' + finding);
    if (result.unchecked.length) console.log('UNCHECKED (unknown in the profile): ' + result.unchecked.join(', '));
    if (!result.findings.length) console.log('OK');
  }
  return result.findings.length ? 1 : 0;
}

// An installed skill is often a link to its source folder; Node resolves import.meta.url through the link while argv keeps
// the link path, so both sides are compared as real paths or a call through the link exits 0 having done nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));
