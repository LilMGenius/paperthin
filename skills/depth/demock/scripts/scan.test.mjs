import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

test('a fixture folder of any spelling is a test path, so a double kept there is no candidate', () => {
  const body = "jest.mock('./mailer');\n";
  const root = repo({ 'src/notify.js': body, 'src/__fixtures__/notify.js': body, 'fixtures/notify.js': body, 'spec/notify.js': body });
  const run = cli(root, '.', '--json');
  assert.deepEqual(found(run), ['src/notify.js:1:mock-import']);
  assert.equal(run.json().testFiles, 3);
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
  const root = repo({ 'qa/notify.js': "jest.mock('./mailer');\n", 'src/a.js': 'export const a = 1;\n' });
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

test('a file that cannot be read is an unreadable input and exits 2', async (t) => {
  const root = repo({ 'src/a.js': 'export const a = 1;\n' });
  const target = join(root, 'src', 'a.js');
  const { main } = await import(pathToFileURL(join(link, 'scripts', 'scan.mjs')).href);
  const read = fs.readFileSync;
  t.mock.method(console, 'error', () => {});
  fs.readFileSync = (path, ...rest) => {
    if (String(path) === target) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return read(path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(main([join(root, 'src')]), 2);
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  }
});

// The working directory and the folders above a repository must not decide what counts as a test path.
for (const above of ['fixtures', 'spec']) {
  test(`a repository inside a folder named ${above} is still scanned from above it`, () => {
    const outer = repo({ [above + '/app/.git/HEAD']: 'ref: refs/heads/main\n', [above + '/app/src/notify.js']: "jest.mock('./mailer');\n" });
    const run = cli(outer, above + '/app/src', '--json');
    assert.equal(run.status, 3);
    assert.deepEqual(found(run), [above + '/app/src/notify.js:1:mock-import']);
  });
}

test('a --test-glob with a slash is read from the repository root, even when the scan runs from the skill folder', () => {
  const root = repo({ '.git/HEAD': 'ref: refs/heads/main\n', 'src/testing/double.js': "jest.mock('./mailer');\n", 'src/notify.js': "jest.mock('./mailer');\n" });
  const run = cli(link, root, '--test-glob', 'src/testing/**', '--json');
  assert.equal(run.status, 3);
  assert.equal(run.json().testFiles, 1);
  assert.deepEqual(found(run), [join(root, 'src', 'notify.js').split(sep).join('/') + ':1:mock-import']);
});

test('a scope whose every file reads as a test path exits 4, never as a clean run', () => {
  const outer = repo({ 'spec/app/src/notify.js': "jest.mock('./mailer');\n" });
  const run = cli(outer, 'spec/app/src');
  assert.equal(run.status, 4);
  assert.match(run.stderr, /every file .* test path/);
});

test('an empty catch, a catch that only logs and an empty promise catch are candidates', () => {
  const root = repo({
    'src/a.js': 'export function a(f) {\n  try { f(); } catch {}\n}\n',
    'src/b.js': "export function b(f) {\n  try {\n    f();\n  } catch (e) {\n    // ignore\n  }\n}\n",
    'src/c.js': "export function c(f) {\n  try {\n    f();\n  } catch (e) {\n    console.warn('c failed',\n      e);\n  }\n}\n",
    'src/d.js': 'export const d = (p) => p.catch(() => {});\n',
    'src/e.js': "export function e(f) {\n  try {\n    f();\n  } catch (err) {\n    logger.error(err);\n    throw err;\n  }\n}\n",
  });
  const run = cli(root, 'src', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(found(run), ['src/a.js:2:swallow', 'src/b.js:4:swallow', 'src/c.js:4:swallow', 'src/d.js:1:swallow']);
});

test('an except that only passes or logs and falls through is a candidate, one that logs and raises is not', () => {
  const root = repo({
    'app/a.py': 'def a(f):\n    try:\n        f()\n    except Exception:\n        pass\n',
    'app/b.py': 'def b(f):\n    try:\n        f()\n    except ValueError as e:\n        logger.warning(\n            "b failed %s", e)\n    return 1\n',
    'app/c.py': 'def c(f):\n    try:\n        f()\n    except: pass\n',
    'app/d.py': 'def d(f):\n    try:\n        f()\n    except OSError:\n        logging.exception("d failed")\n        raise\n',
  });
  const run = cli(root, 'app', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(found(run), ['app/a.py:4:swallow', 'app/b.py:4:swallow', 'app/c.py:4:swallow']);
});

test('a gate that lets the request through when its key is missing is a candidate, an emptiness check is not', () => {
  const root = repo({
    'src/auth.js': 'export function verify(req) {\n  if (!process.env.API_KEY) return true;\n  return req.key === process.env.API_KEY;\n}\n',
    'src/sign.js': 'export function signed(req, next) {\n  if (!SIGNING_KEY) {\n    return next();\n  }\n}\n',
    'src/list.js': 'export function isEmpty(list) {\n  if (!list) return true;\n  return list.length === 0;\n}\n',
    'app/guard.py': 'def allowed(token):\n    if not settings.WEBHOOK_SECRET:\n        return True\n    return token == settings.WEBHOOK_SECRET\n',
  });
  const run = cli(root, '.', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(found(run), ['app/guard.py:2:fail-open', 'src/auth.js:2:fail-open', 'src/sign.js:2:fail-open']);
});

test('a development fallback written across lines and a settings-class field default are candidates', () => {
  const root = repo({
    'src/config.js': "export const db =\n  process.env.DATABASE_URL ||\n  'postgres://localhost:5432/app';\nexport const region =\n  process.env.REGION ||\n  'eu-west-1';\n",
    'app/settings.py': [
      'import os',
      'from pydantic_settings import BaseSettings',
      'BROKER = os.environ.get(',
      '    "BROKER_URL",',
      '    "redis://127.0.0.1:6379/0",',
      ')',
      'class Settings(BaseSettings):',
      '    database_url: str = "postgres://localhost/app"',
      '    secret_key: str = "not-for-production"',
      '    region: str = "eu-west-1"',
      '    api_key: str = ""',
      '',
      '    def dsn(self):',
      '        password = "inner"',
      '        return self.database_url',
    ].join('\n') + '\n',
  });
  const run = cli(root, '.', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(found(run), ['app/settings.py:3:dev-default', 'app/settings.py:8:dev-default', 'app/settings.py:9:dev-default', 'src/config.js:2:dev-default']);
});

test('--deployed lists every local, development or documentation host in served files, test-like paths and minified lines included', () => {
  const root = repo({
    'site/assets/index-a1.js': 'var a=`http://localhost:8081`,b=new URL(`https://api.shop.com/v1`),c=`https://docs.dev/`;function h(e){return e===`127.0.0.1`}',
    'site/fixtures/data.json': '{"api":"https:\\/\\/localhost\\/v1","docs":"https://developer.shop.com/"}\n',
    'site/robots.txt': 'Sitemap: https://shop-dev-01.host.app/sitemap.xml\nSitemap: https://shop.com/sitemap.xml\n',
    'site/index.html': '<a href="https://docs.example.com/start">docs</a><a href="http://printer.local/">p</a><a href="http://[::1]:8080/">v6</a>\n',
    'site/card.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]),
  });
  const run = cli(root, 'site', '--deployed', '--json');
  assert.equal(run.status, 3);
  const hits = run.json().candidates.map((c) => c.file + ':' + c.kind + ':' + c.host);
  assert.deepEqual(hits, [
    'site/assets/index-a1.js:dev-host:localhost',
    'site/assets/index-a1.js:dev-host:127.0.0.1',
    'site/fixtures/data.json:dev-host:localhost',
    'site/index.html:placeholder-host:docs.example.com',
    'site/index.html:dev-host:printer.local',
    'site/index.html:dev-host:[::1]',
    'site/robots.txt:dev-host:shop-dev-01.host.app',
  ]);
  assert.equal(run.json().binaryFiles, 1);
  assert.match(run.json().candidates[0].evidence, /var a=`http:\/\/localhost:8081`/);
});

test('--deployed lists a local host whose address is percent-encoded, as a return address in a query is', () => {
  const root = repo({
    'site/headers.txt': 'HTTP/1.1 302 Found\r\nLocation: https://auth.shop.com/authorize?client_id=web&redirect_to=http%3A%2F%2Flocalhost%3A3000%2F\r\n',
    'site/app.js': 'var u=`https://auth.shop.com/authorize?redirect_uri=http%3a%2f%2flocalhost%3a3000`;',
  });
  const run = cli(root, 'site', '--deployed', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(run.json().candidates.map((c) => c.file + ':' + c.line + ':' + c.kind + ':' + c.host), ['site/app.js:1:dev-host:localhost', 'site/headers.txt:2:dev-host:localhost']);
});

// One host per private range or private-network name: each answers only inside the network the deployment runs in.
for (const host of ['10.0.0.5', '172.20.1.2', '192.168.0.12', '169.254.169.254', 'app.internal', 'nas.home.arpa', 'host.docker.internal']) {
  test(`--deployed lists the private-network host ${host}`, () => {
    const root = repo({ 'site/index.html': `<a href="http://${host}:8080/">app</a>\n` });
    const run = cli(root, 'site', '--deployed', '--json');
    assert.equal(run.status, 3);
    assert.deepEqual(run.json().candidates.map((c) => c.kind + ':' + c.host), ['dev-host:' + host]);
  });
}

test('--deployed leaves a public address next to a private range, and a public name holding a private label, unlisted', () => {
  const hosts = ['11.0.0.5', '172.15.0.1', '172.32.0.1', '192.169.0.1', '169.255.0.1', 'internal.shop.com', 'home.arpa.shop.com'];
  const root = repo({ 'site/index.html': hosts.map((h) => `<a href="http://${h}/">x</a>`).join('\n') + '\n' });
  assert.equal(cli(root, 'site', '--deployed').status, 0);
});

test('--deployed over served files that hold no such host exits 0; without it those files are not read', () => {
  const root = repo({ 'site/index.html': '<a href="http://localhost:5173/">dev</a>\n', 'ok/robots.txt': 'Sitemap: https://shop.com/sitemap.xml\n' });
  assert.equal(cli(root, 'ok', '--deployed').status, 0);
  assert.equal(cli(root, 'site').status, 0);
  assert.equal(cli(root, 'site', '--deployed').status, 3);
});

test('--deployed refuses --test-glob, and a deployed scope holding no text file exits 4', () => {
  const root = repo({ 'site/a.js': 'var a=1;\n', 'bin/logo.png': Buffer.from([0x89, 0x00, 0x01]), 'empty/.keep': '' });
  assert.equal(cli(root, 'site', '--deployed', '--test-glob', 'qa').status, 2);
  const run = cli(root, 'bin', '--deployed');
  assert.equal(run.status, 4);
  assert.match(run.stderr, /binary/);
  rmSync(join(root, 'empty', '.keep'));
  assert.equal(cli(root, 'empty', '--deployed').status, 4);
});

test('a fallback to a reserved documentation host is named a placeholder host, not a development default', () => {
  const root = repo({ 'src/config.js': "export const payments = process.env.PAYMENTS_URL ?? 'https://api.payments.example.com/v2';\n" });
  const run = cli(root, 'src', '--json');
  assert.equal(run.status, 3);
  assert.deepEqual(found(run), ['src/config.js:1:placeholder-host']);
});
