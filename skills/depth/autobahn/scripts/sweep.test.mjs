import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

