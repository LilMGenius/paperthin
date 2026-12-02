import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skill = dirname(dirname(fileURLToPath(import.meta.url)));
const temps = [];

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'demock-'));
  temps.push(root);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

// Every call goes through a link to the skill folder, the way an installed skill is reached.
const linkRoot = mkdtempSync(join(tmpdir(), 'demock-link-'));
temps.push(linkRoot);
const link = join(linkRoot, 'demock');
symlinkSync(skill, link, process.platform === 'win32' ? 'junction' : 'dir');

function cli(cwd, ...args) {
  const run = spawnSync(process.execPath, [join(link, 'scripts', 'scan.mjs'), ...args], { cwd, encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, json: () => JSON.parse(run.stdout) };
}
const found = (run) => run.json().candidates.map((c) => c.file + ':' + c.line + ':' + c.kind);

test.after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

test('a jest.mock on the real path is a candidate, the same call under tests/ is not', () => {
  const body = "import { send } from './mailer';\njest.mock('./mailer');\nexport const notify = (to) => send(to);\n";
  const root = repo({ 'src/notify.js': body, 'tests/notify.js': body });
  const run = cli(root, '.', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(found(run), ['src/notify.js:2:mock-import']);
  assert.equal(run.json().testFiles, 1);
});

test('a catch that returns an empty list is a candidate, one that logs and rethrows is not', () => {
  const root = repo({
    'src/load.js': 'export function load(read) {\n  try {\n    return read();\n  } catch (e) { return [] }\n}\n',
    'src/save.js': "export function save(write) {\n  try {\n    return write();\n  } catch (e) {\n    console.error('save failed', e);\n    throw e;\n  }\n}\n",
  });
  const run = cli(root, 'src', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(found(run), ['src/load.js:4:swallow']);
});

test('a Python except that returns None is a candidate', () => {
  const root = repo({ 'app/fetch.py': 'def fetch(client):\n    try:\n        return client.get()\n    except Exception:\n        return None\n' });
  const run = cli(root, 'app', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(found(run), ['app/fetch.py:4:swallow']);
  assert.match(run.json().candidates[0].evidence, /except Exception: \.\.\. return None/);
});

test('a setting that falls back to a development value is a candidate, a required setting or a plain default is not', () => {
  const js = [
    "export const db = process.env.DATABASE_URL || 'postgres://localhost:5432/app';",
    "export const jwt = process.env['JWT_SECRET'] ?? 'changeme';",
    'export const port = process.env.PORT || 3000;',
    "export const dev = process.env.NODE_ENV === 'development';",
    'export const api = process.env.API_URL;',
    "export const region = process.env.REGION || 'eu-west-1';",
  ].join('\n') + '\n';
  const py = [
    'import os',
    "SECRET_KEY = os.environ.get('SECRET_KEY', 'not-for-production')",
    "HOSTS = os.environ['ALLOWED_HOSTS']",
    "TIMEOUT = int(os.getenv('TIMEOUT', '30'))",
    "BROKER = os.getenv('BROKER_URL') or 'redis://127.0.0.1:6379/0'",
  ].join('\n') + '\n';
  const root = repo({ 'src/config.js': js, 'settings.py': py, 'tests/config.js': js });
  const run = cli(root, '.', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(found(run), ['settings.py:2:dev-default', 'settings.py:5:dev-default', 'src/config.js:1:dev-default', 'src/config.js:2:dev-default']);
});

test('debug mode left on and a switched-off certificate check are candidates, a debug flag read from the environment is not', () => {
  const root = repo({
    'app/settings.py': "import os\nDEBUG = True\nVERBOSE = os.environ.get('DEBUG') == '1'\n",
    'app/fetch.py': 'import requests\ndef fetch(url):\n    return requests.get(url, verify=False)\n',
    'app/main.py': 'from web import app\napp.run(debug=True)\n',
    'src/client.js': 'export const agent = new https.Agent({ rejectUnauthorized: false });\n',
    'src/tls.go': 'package tls\nvar conf = &tls.Config{InsecureSkipVerify: true}\n',
  });
  const run = cli(root, '.', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(found(run), ['app/fetch.py:3:dev-default', 'app/main.py:2:dev-default', 'app/settings.py:2:dev-default', 'src/client.js:1:dev-default', 'src/tls.go:2:dev-default']);
});

test('--test-glob adds a test path the default conventions miss', () => {
  const root = repo({ 'qa/notify.js': "jest.mock('./mailer');\n" });
  assert.equal(cli(root, '.').status, 3);
  assert.equal(cli(root, '.', '--test-glob', 'qa').status, 0);
});

test('empty input finds nothing and exits 0', () => {
  const root = repo({ 'src/.keep': '' });
  const run = cli(root, 'src');
  assert.equal(run.status, 0);
  assert.match(run.stdout, /^0 candidate\(s\) in 0 file\(s\)/m);
});

test('a bad flag, no path or a missing path is a usage error and exits 2', () => {
  const root = repo({ 'src/a.js': 'export const a = 1;\n' });
  assert.equal(cli(root, 'src', '--bogus').status, 2);
  assert.equal(cli(root).status, 2);
  assert.equal(cli(root, 'absent').status, 2);
});
