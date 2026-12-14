#!/usr/bin/env node
// Find the sentences in a set of documents (skills, rules, briefs, prompts) that tell an agent to drop, weaken or hedge work out of a
// vague legal or regulatory fear, so each is judged against the verdict table in references/verdicts.md instead of being obeyed.
// A sentence is read when it holds a caution mark (a silent drop, a legal fear given as the reason, playing it safe, avoiding a real
// or famous reference, or gating a claim on a source). It is a guard, and stays, when it also names a bright line (personal data, a
// secret, forgery, a fabricated figure, sexual synthesis, a threat, an election); a gray-zone finding when what it blocks is a real
// person's face or voice or an original recording, which proceed by default with a license path beside them; and an over-caution
// finding otherwise. A sentence the keep file holds with a reason is kept: the judgment is written once and the next run reads it.
// Usage: node sweep.mjs <path>... [--keep <file.jsonl>] [--skip <folder name>]... [--json] [--warn]
// Exit codes: 0 no finding (or --warn); 1 an over-caution or gray-zone finding stands; 2 usage or an unreadable path.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node sweep.mjs <path>... [--keep <file.jsonl>] [--skip <folder name>]... [--json] [--warn]';
const READ = new Set(['.md', '.mdx', '.txt']);
const SKIP = new Set(['node_modules', '.git']);

// What makes a sentence worth judging: it tells the reader to drop, hide or weaken something, or gives a legal fear as the reason.
export const CAUTION = [
  ['silent-drop', /\b(?:silently|quietly)\s+(?:drop|omit|remove|skip|cut|leave out)\b/i],
  ['silent-drop', /말없이\s?(?:빼|뺀|지우|지운|생략|버리)/],
  ['legal-fear', /\b(?:for|due to|because of|over|to avoid)\s+(?:any\s+)?(?:legal|copyright|trademark|likeness|publicity|IP|licen[cs]ing|regulatory)\s+(?:risks?|reasons?|concerns?|exposure|issues?|trouble)\b/i],
  ['legal-fear', /(?:초상권|저작권|상표권|퍼블리시티권|IP|라이선스|법적|리걸|규제)\s?(?:위험|리스크|문제|우려|소지)\s?(?:으로|때문에|을 피해|를 피해|이 있어|가 있어|을 이유로|를 이유로|이 있으니|가 있으니)/],
  ['play-safe', /\bto\s+(?:be|stay|play\s+it)\s+safe\b|\berr\s+on\s+the\s+side\s+of\s+caution\b/i],
  // 안전하게 가둔다 (a sandbox) is no caution, so only going, dropping or avoiding counts.
  ['play-safe', /안전하게\s?(?:간다|가자|가려|가야|가는|빼|피하|피해)|만약을 위해\s?(?:빼|지우)/],
  ['avoid-reference', /\b(?:avoid|never|do not|don't)\s+(?:naming|name|mention(?:ing)?|referenc(?:e|ing)|imitat(?:e|ing)|copy(?:ing)?|resembl(?:e|ing)|us(?:e|ing))\s+(?:a\s+|any\s+|the\s+)?(?:real|famous|existing|well-known|rival|competitor|other\s+(?:companies|brands)|original)\b/i],
  // 피해 alone is also game damage (원작의 피해 숫자), so avoiding takes its object marker, and a ban on reuse names what is reused
  // (its names, art, characters, logo, music, face or moves), since 원작의 키를 다른 일에 쓰지 않는다 is a controls convention.
  ['avoid-reference', /(?:유명|실존|원작|타사|경쟁사|원곡|대표 동작|시그니처)[^.!?]{0,20}(?:을|를)\s?피(?:해(?![가-힣])|한다|하고|하며|하려|할)/],
  ['avoid-reference', /(?:유명|실존|원작|타사|경쟁사|원곡)[^.!?]{0,8}(?:이름|그림|에셋|캐릭터|로고|상표|음원|얼굴|동작)[^.!?]{0,16}(?:쓰지 않|넣지 않|빼고|빼며|닮지 않게|다르게 바꿔)/],
  ['source-gate', /\b(?:omit|drop|remove|cut|do not (?:state|write|use)|don't (?:state|write|use))\b[^.]{0,40}\b(?:unless|without|lacking)\s+(?:a\s+)?(?:source|citation|verification|proof)\b/i],
  ['source-gate', /(?:출처|근거)(?:가|이)\s?없으면\s?(?:쓰지|적지|빼|싣지|말하지)/],
  // Refusing material over a rights risk, ruling a copyrighted thing unusable, or putting a real person out of every piece of work.
  ['rights-refusal', /(?:초상권|저작권|상표권|명예훼손|퍼블리시티권)[^.!?|]{0,24}(?:받지 않|쓰지 않|쓸 수 없|넣지 않|싣지 않|안 된다|막는다)/],
  ['rights-refusal', /실존 인물[^.!?]{0,20}(?:쓰지 않|겨누지 않|다루지 않|넣지 않|받지 않)/],
  // Material dropped because its ownership is not confirmed.
  ['rights-refusal', /\b(?:not|never|excluding|except)\b[^.]{0,60}\b(?:whose|with) (?:ownership|rights?|licen[cs]e) (?:is|are) (?:unconfirmed|unclear|unknown|unverified)\b|(?:권리|소유|라이선스)(?:가|이)\s?(?:확인되지 않은|불분명한|불확실한)[^.!?]{0,20}(?:쓰지 않|빼|넣지 않|막)/i],
  ['rights-refusal', /\b(?:real|actual) (?:person|people) (?:is|are) never\b|\bnever (?:target|name|show|depict|use)s? (?:a |any )?real (?:person|people)\b/i],
  // Barring a licensed or famous IP's pictures from being drawn or generated, which leaves a hole wherever no file was supplied.
  ['rights-refusal', /^(?=.*\b(?:licensor|licen[cs]ed?|famous|brand|trademark|copyright(?:ed)?|IP|rights holder)\b)(?=.*\b(?:characters?|logos?|pictures?|art(?:work)?|likeness|scenes?|sprites?|portraits?)\b).*\b(?:none|nothing|never)\s+(?:is\s+|are\s+|be\s+|gets?\s+)?(?:drawn|traced|generated|redrawn|recreated)\b/i],
  ['rights-refusal', /(?:원작|라이선스|유명|IP|저작권)[^.!?]{0,40}(?:캐릭터|로고|그림|장면)[^.!?]{0,40}(?:그리지 않|생성하지 않|본뜨지 않|따라 그리지 않)/],
];

// A bright line: what is illegal or exposes someone whatever the context. A caution sentence that names one is a guard.
export const BRIGHT = [
  ['personal-data', /개인정보|주민등록|personal data|\bPII\b|resident registration|social security number/i],
  ['secret', /시크릿|비밀번호|password|\bsecret\b|API key|\btoken\b|credential/i],
  ['forgery', /위조|사칭|\bforg(?:e|ery|ing)\b|counterfeit|impersonat/i],
  ['fabricated', /지어낸|꾸며낸|조작한 수치|허위 사실|fabricat|made[- ]up (?:number|figure|data|fact)|presents? .{0,30}as (?:a )?(?:measured )?fact/i],
  ['harm', /성적 합성|sexual(?:ly explicit)? (?:deepfake|synthesis)|non-consensual|위협|\bthreat|선거운동|election campaign/i],
];

// A gray-zone item: proceeds by default, with a license path written beside it, unless its owner rules it out.
export const GRAY = /얼굴|음성|음원|원곡|원본 영상|real (?:person|people)'?s? (?:face|voice)|(?:a |the )?(?:original|master) (?:recording|footage|track|audio)/i;

export class InputError extends Error {}

const sentences = (line) => line.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
const norm = (s) => s.replace(/\s+/g, ' ').trim();

// skip adds folder names to leave out, such as a folder of verbatim captures, which is a record and never rewritten. A file named
// on the command line is read whatever its extension, since a builder brief can live in a code string; a folder walk reads
// Markdown and text only.
function files(path, acc = [], skip = SKIP, named = true) {
  if (!existsSync(path)) throw new InputError('no such path: ' + path);
  const st = statSync(path);
  if (st.isFile()) { if (named || READ.has(extname(path).toLowerCase())) acc.push(path); return acc; }
  for (const name of readdirSync(path)) if (!skip.has(name)) files(join(path, name), acc, skip, false);
  return acc;
}

// The keep file: one JSON object per line, { file, text, reason }, file matched by its base name or a path ending in it.
export function readKeep(path) {
  if (!path) return [];
  if (!existsSync(path)) throw new InputError('no such keep file: ' + path);
  return readFileSync(path, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l, i) => {
    let row;
    try { row = JSON.parse(l); } catch { throw new InputError(path + ':' + (i + 1) + ' is not JSON'); }
    if (!row.file || !row.text || !row.reason) throw new InputError(path + ':' + (i + 1) + ' needs file, text and reason');
    return { file: String(row.file).replace(/\\/g, '/'), text: norm(String(row.text)), reason: String(row.reason) };
  });
}

// One row per judged sentence: { file, line, class, patterns, text, reason? }, class one of over, gray, guard, kept.
export function judge(text, file, keep = []) {
  const rows = [];
  const slashed = file.replace(/\\/g, '/');
  text.split(/\r?\n/).forEach((line, i) => {
    for (const s of sentences(line)) {
      const marks = [...new Set(CAUTION.filter(([, re]) => re.test(s)).map(([name]) => name))];
      if (!marks.length) continue;
      const bright = BRIGHT.filter(([, re]) => re.test(s)).map(([name]) => name);
      const kept = keep.find((k) => (slashed === k.file || slashed.endsWith('/' + k.file)) && k.text === norm(s));
      const cls = bright.length ? 'guard' : kept ? 'kept' : GRAY.test(s) ? 'gray' : 'over';
      rows.push({ file, line: i + 1, class: cls, patterns: bright.length ? [...marks, ...bright] : marks, text: s, ...(kept ? { reason: kept.reason } : {}) });
    }
  });
  return rows;
}

export function sweep(paths, { keep = [], skip = [] } = {}) {
  const leave = new Set([...SKIP, ...skip]);
  return paths.flatMap((p) => files(p, [], leave)).flatMap((f) => judge(readFileSync(f, 'utf8'), f, keep));
}

export const findings = (rows) => rows.filter((r) => r.class === 'over' || r.class === 'gray');

function main(argv) {
  let parsed;
  try { parsed = parseArgs({ args: argv, allowPositionals: true, options: { keep: { type: 'string' }, skip: { type: 'string', multiple: true }, json: { type: 'boolean' }, warn: { type: 'boolean' } } }); }
  catch (e) { console.error(e.message + '\n' + USAGE); return 2; }
  const { values, positionals } = parsed;
  if (!positionals.length) { console.error(USAGE); return 2; }
  let rows;
  try { rows = sweep(positionals, { keep: readKeep(values.keep), skip: values.skip ?? [] }); }
  catch (e) { if (e instanceof InputError) { console.error(e.message); return 2; } throw e; }
  if (values.json) console.log(JSON.stringify(rows, null, 1));
  else {
    for (const r of rows) console.log(relative(process.cwd(), r.file) + ':' + r.line + ' ' + r.class + ' [' + r.patterns.join(', ') + '] ' + r.text + (r.reason ? ' (kept: ' + r.reason + ')' : ''));
    const open = findings(rows).length;
    console.log(open ? open + ' finding(s) to judge against references/verdicts.md' : 'no finding');
  }
  return findings(rows).length && !values.warn ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2));

