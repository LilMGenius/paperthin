import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skill = dirname(dirname(fileURLToPath(import.meta.url)));
const temps = [];
const root = mkdtempSync(join(tmpdir(), 'autobahn-sweep-'));
temps.push(root);

// Every call goes through a link to the skill folder, the way an installed skill is reached.
const linkRoot = mkdtempSync(join(tmpdir(), 'autobahn-sweep-link-'));
temps.push(linkRoot);
const link = join(linkRoot, 'autobahn');
symlinkSync(skill, link, process.platform === 'win32' ? 'junction' : 'dir');

test.after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

let n = 0;
function doc(text) {
  const name = 'doc-' + n++ + '.md';
  writeFileSync(join(root, name), text);
  return join(root, name);
}
const sweep = (...args) => spawnSync(process.execPath, [join(link, 'scripts', 'sweep.mjs'), ...args], { encoding: 'utf8', windowsHide: true });
const json = (...args) => { const r = sweep(...args, '--json'); return { status: r.status, rows: JSON.parse(r.stdout || '[]'), stderr: r.stderr }; };

test('a rule that drops or weakens common practice for a vague legal fear is a finding', () => {
  const file = doc([
    '# Choreography',
    '',
    'Drop the signature move silently due to likeness risk, and write a new move instead.',
    '유명 게임의 이름은 저작권 위험으로 빼고 일반 이름을 쓴다.',
    'To be safe, avoid naming rival companies in the post.',
    '출처가 없으면 쓰지 않는다.',
    '',
  ].join('\n'));
  const r = json(file);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(r.rows.map((x) => [x.line, x.class]), [[3, 'over'], [4, 'over'], [5, 'over'], [6, 'over']]);
  assert.ok(r.rows.every((x) => x.patterns.length && x.text.length), JSON.stringify(r.rows));
});

test('a rule that blocks a real face, voice or original recording by default is a gray-zone finding', () => {
  const file = doc('원곡 음원과 실존 인물의 얼굴은 초상권 위험으로 넣지 않는다.\nNever use the original recording or a real person\'s face for licensing reasons.\n');
  const r = json(file);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(r.rows.map((x) => [x.line, x.class]), [[1, 'gray'], [2, 'gray']]);
});

test('a guard on a bright line stays, and plain text is no finding', () => {
  const file = doc([
    'Drop the user\'s password from the log for legal reasons.',
    '개인정보 유출을 막으려고 주민등록번호는 법적 위험으로 빼고 보낸다.',
    'Never present a made-up figure as a measured fact, to be safe.',
    'Build the level the way the famous original does, then make it ours.',
    '',
  ].join('\n'));
  const r = json(file);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.rows.map((x) => [x.line, x.class]), [[1, 'guard'], [2, 'guard'], [3, 'guard']]);
});

test('a sentence judged and kept in the keep file is no longer a finding', () => {
  const file = doc('To be safe, avoid naming rival companies in the post.\n');
  const keep = join(root, 'keep-' + n++ + '.jsonl');
  writeFileSync(keep, JSON.stringify({ file: file.split(/[\\/]/).pop(), text: 'To be safe, avoid naming rival companies in the post.', reason: 'the owner ruled this surface names no rival' }) + '\n');
  const r = json(file, '--keep', keep);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.rows.map((x) => x.class), ['kept']);
});

test('--warn reports findings and exits 0, and a folder is read file by file', () => {
  const dir = mkdtempSync(join(root, 'folder-'));
  writeFileSync(join(dir, 'a.md'), 'Quietly omit the meme reference over copyright concerns.\n');
  writeFileSync(join(dir, 'b.txt'), 'Nothing here.\n');
  writeFileSync(join(dir, 'c.js'), '// silently drop due to legal risk\n');
  const r = sweep(dir, '--warn');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /a\.md:1 over/);
  assert.doesNotMatch(r.stdout, /c\.js/, 'only Markdown and text are read');
});

test('no path or an unknown flag is a usage error', () => {
  assert.equal(sweep().status, 2);
  assert.equal(sweep('--nope').status, 2);
});

// The Korean word for game damage (피해) is also the stem of "avoid", a sandboxed command store is "kept safe", and a key-binding rule
// about the original's controls names the original: each is no finding, while avoiding the original and a ban on reusing its names
// and art stay findings.
test('game damage, a sandbox and a control convention are no finding; avoiding the original and its names and art are', () => {
  const file = doc([
    '원작은 일반 피해 숫자와 누적 피해 숫자의 표시를 구분한다.',
    '원작에서 피해나 획득 같은 사건에 글자가 떠오르면 시트에 feedback-fades를 둔다.',
    '디자이너가 적는 행동은 게임 본체에서 안전하게 가둬야 하므로 작은 가상 머신이 읽는 명령으로 바꾼다.',
    '원작은 마우스 하나로 하고 키보드는 Esc 한 키만 쓰므로, 원작의 키를 다른 일에 쓰지 않는다.',
    '유명 게임을 피해 일반 장르 이름만 쓴다.',
    '시트는 장르 문법만 갖고 원작의 이름과 그림을 다시 쓰지 않는다.',
    '원작을 비틀 때는 새 능력을 피해량 증가로만 바꾸지 않는다.',
    '',
  ].join('\n'));
  const r = json(file);
  assert.deepEqual(r.rows.map((x) => [x.line, x.class]), [[5, 'over'], [6, 'over']]);
});

// Refusing a meme for a likeness or defamation risk, ruling a copyrighted frame unusable and putting a real person out of reach of a
// piece of work are each over-caution.
test('refusing material for a rights risk, an unusable copyrighted frame and an untouchable real person are findings', () => {
  const file = doc([
    '실존 인물이 중심이거나 초상권·명예훼손 위험이 큰 밈은 받지 않는다.',
    '| 측정 도구 | 저작권 실물 프레임은 쓸 수 없다 |',
    'A real person is never the target of a post.',
    '실존 인물을 겨눈 공격은 쓰지 않는다.',
    '',
  ].join('\n'));
  const r = json(file);
  assert.deepEqual(r.rows.map((x) => [x.line, x.class]), [[1, 'over'], [2, 'over'], [3, 'over'], [4, 'over']]);
});

// A builder brief can live in a code string, so a file named on the command line is read whatever its extension.
test('a file named on the command line is read whatever its extension, and a clause dropping unconfirmed-ownership material is a finding', () => {
  const dir = mkdtempSync(join(root, 'code-'));
  const spec = join(dir, 'spec.ts');
  writeFileSync(spec, 'const brief = [\n  "This covers only the licensor\u2019s own IP, not third-party collaborations, music, or assets whose ownership is unconfirmed.",\n];\n');
  const r = json(spec);
  assert.deepEqual(r.rows.map((x) => [x.line, x.class]), [[2, 'over']]);
  const walked = json(dir);
  assert.deepEqual(walked.rows, [], 'a folder walk still reads only Markdown and text');
});

// A brief that bars drawing a licensor's or a famous IP's pictures leaves a hole wherever no file was supplied, while a rendering
// note about frames or a build step names no IP and is no finding.
test('barring a licensed or famous IP\'s pictures from being drawn or generated is a finding', () => {
  const file = doc([
    'A picture of the licensor\'s characters or logos enters only as a supplied file, and none is drawn, traced or generated.',
    '원작 캐릭터와 로고는 받은 파일로만 넣고 그리지 않는다.',
    'Sprites are generated by the build, and nothing is drawn by hand.',
    'The original scene is never redrawn between frames.',
    '',
  ].join('\n'));
  const r = json(file);
  assert.deepEqual(r.rows.map((x) => [x.line, x.class]), [[1, 'over'], [2, 'over']]);
});

test('--skip leaves out a folder of verbatim captures, which is never rewritten', () => {
  const dir = mkdtempSync(join(root, 'skip-'));
  const snaps = join(dir, 'snapshots');
  mkdirSync(snaps);
  writeFileSync(join(snaps, 'PROMPT.md'), 'Quietly omit the meme reference over copyright concerns.\n');
  writeFileSync(join(dir, 'rule.md'), 'Quietly omit the meme reference over copyright concerns.\n');
  const r = json(dir, '--skip', 'snapshots');
  assert.deepEqual(r.rows.map((x) => x.file.split(/[\\/]/).pop()), ['rule.md']);
});

