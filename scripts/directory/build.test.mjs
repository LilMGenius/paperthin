import { test } from 'node:test';
import assert from 'node:assert/strict';
import { geminiFiles, openaiFiles, zip } from './build.mjs';

function fixture({ privacy = true } = {}) {
  const manifest = {
    name: 'sample', version: '1.0.0', description: 'A sample skillbook.', author: { name: 'Publisher' },
    homepage: 'https://example.com', icon: './assets/icon.png', skills: ['./skills/coil/paperthin', './skills/depth/re0', './skills/depth/elon'],
  };
  const entries = new Map([
    ['package.json', '{"keywords":["skills"]}'], ['README.md', 'About'], ['LICENSE', 'License'],
    ['NOTICE', 'Notice'], ['assets/icon.png', 'Icon'],
  ]);
  if (privacy) entries.set('PRIVACY.md', 'Policy');
  for (const dir of manifest.skills.map((p) => p.slice(2))) {
    const name = dir.split('/').at(-1);
    entries.set(dir + '/SKILL.md', `---\nname: ${name}\ndescription: "A sample skill."\n---\n`);
    entries.set(dir + '/agents/openai.yaml', 'interface:\n  display_name: Sample\n  short_description: A skill\n  default_prompt: Use this skill.\n');
    entries.set(dir + '/scripts/helper.mjs', 'export const value = 1;\n');
    entries.set(dir + '/scripts/helper.test.mjs', 'Test code');
  }
  return {
    manifest, entries, list: (prefix) => [...entries.keys()].filter((p) => p.startsWith(prefix)),
    blob: (p) => Buffer.from(entries.get(p)),
  };
}

test('Gemini has a root manifest and the same immediate skill children as OpenAI', () => {
  const src = fixture();
  const gemini = geminiFiles(src);
  const openai = openaiFiles(src);
  assert.deepEqual(gemini.problems, []);
  assert.deepEqual(openai.problems, []);
  assert.deepEqual(JSON.parse(gemini.files.get('gemini-extension.json')), {
    name: 'sample', version: '1.0.0', description: 'A sample skillbook.',
  });
  for (const { files } of [gemini, openai]) {
    assert.deepEqual([...files.keys()].filter((p) => p.endsWith('/SKILL.md')), [
      'skills/paperthin/SKILL.md', 'skills/re0/SKILL.md', 'skills/elon/SKILL.md',
    ]);
    assert.ok(files.has('skills/re0/scripts/helper.mjs'));
    assert.ok(![...files.keys()].some((p) => p.endsWith('.test.mjs')));
    assert.equal(files.get('PRIVACY.md').toString(), 'Policy');
  }
  assert.ok(!gemini.files.has('.codex-plugin/plugin.json'));
  assert.ok(!openai.files.has('gemini-extension.json'));
  assert.deepEqual(zip(gemini.files), zip(new Map([...gemini.files].reverse())));
});

test('an older ref without a privacy file remains buildable', () => {
  const src = fixture({ privacy: false });
  const { files, problems } = openaiFiles(src);
  assert.deepEqual(problems, []);
  assert.ok(!files.has('PRIVACY.md'));
  assert.match(JSON.parse(files.get('.codex-plugin/plugin.json')).interface.longDescription, /Three skills/);
});

test('flattening refuses a missing SKILL.md or a duplicate skill name', () => {
  const src = fixture();
  src.manifest.skills.push('./skills/breadth/elon');
  src.entries.delete('skills/depth/re0/SKILL.md');
  const { problems } = geminiFiles(src);
  assert.match(problems.join('\n'), /re0: front matter name undefined/);
  assert.match(problems.join('\n'), /elon: two skill folders flatten to the same path/);
});
