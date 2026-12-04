#!/usr/bin/env node
// Keep a skills.sh install of paperthin current with one per-user OS job, so nobody runs a follow-up step after the
// first install. Claude Code and Codex plugin installs need none of this: each host updates its own marketplace plugins.
// The job runs daily at the user's local 00:00, the day boundary on a round clock mark, so it runs once per calendar day,
// and each adapter catches a missed midnight up at the next login or wake (StartWhenAvailable, Persistent=true, launchd's
// own coalescing). Each run updates every global skill, then adds the latest release's catalog skills that are neither
// installed yet nor declined, since skills update never adds a skill shipped after the install. It removes nothing: a renamed or
// retired name stays until re0-upgrade runs, and the log names it. No dependencies; per-OS adapters below.
// Usage: node schedule.mjs install [--name <job>] [--home <dir>] [--skip <skill>]...
//        node schedule.mjs status [--name <job>]
//        node schedule.mjs run [--name <job>] [--home <dir>] [--skip <skill>]...
//        node schedule.mjs uninstall [--name <job>]
// --home points the skills CLI at another home directory (a throwaway one in a test); it is written into the job.
// --skip names a catalog skill the user declined, which no run adds; install writes each one into the job and reports
// any that holds back no Current catalog skill.
// Exit codes: 0 done (status: the job is registered); 1 a run, a scheduler command or a status lookup failed; 2 usage.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { classify, readInstalled, readRules } from '../upgrade.mjs';

const USAGE = 'usage: node schedule.mjs install|status|run|uninstall [--name <job>] [--home <dir>] [--skip <skill>]...  (--home, --skip: install and run only)';
const DEFAULT_NAME = 'paperthin-update';
const JOB_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KEEP = 10;
const OUTPUT_CAP = 4000;
const STEP_TIMEOUT = 30 * 60 * 1000;
const UPSTREAM = 'LilMGenius/paperthin';
// github.com answers /releases/latest with a redirect to the newest release's tag page. The REST API answers the same
// question but allows an unauthenticated IP 60 requests an hour, which a shared egress (a CI runner, an office NAT) spends:
// a macOS runner's call answered 403 on 2026-11-02.
const LATEST = 'https://github.com/' + UPSTREAM + '/releases/latest';
const CATALOG_AT = (tag) => 'https://raw.githubusercontent.com/' + UPSTREAM + '/' + encodeURIComponent(tag) + '/skills/breadth/re0-upgrade/SKILL.md';
const CRON_MARK = ' # paperthin-job:';
const SKILL_MD = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'SKILL.md');

class Usage extends Error {}

export const jobArgs = ({ node, script, name, home, skip = [] }) => [node, script, 'run', '--name', name, ...(home ? ['--home', home] : []), ...skip.flatMap((skill) => ['--skip', skill])];

// Element text only, so quotes stay literal.
const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The quoting CommandLineToArgvW reads: a run of backslashes is doubled only before a quote.
function winQuote(arg) {
  if (arg && !/[\s"]/.test(arg)) return arg;
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

// Task Scheduler: a calendar trigger with no offset is local time. InteractiveToken runs only while the user is signed in
// and needs no stored password or elevation; conhost --headless keeps node's console window from opening.
export function windowsTask({ user, conhost, ...job }) {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>' + xml('Keeps paperthin installed through skills.sh current: daily at local 00:00 it updates global skills and adds new catalog skills. Remove with: node ' + job.script + ' uninstall --name ' + job.name) + '</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <CalendarTrigger>',
    '      <StartBoundary>2026-01-01T00:00:00</StartBoundary>',
    '      <Enabled>true</Enabled>',
    '      <ScheduleByDay>',
    '        <DaysInterval>1</DaysInterval>',
    '      </ScheduleByDay>',
    '    </CalendarTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    '      <UserId>' + xml(user) + '</UserId>',
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <Hidden>true</Hidden>',
    '    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>',
    '    <Enabled>true</Enabled>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    '      <Command>' + xml(conhost) + '</Command>',
      '      <Arguments>' + xml(['--headless', ...jobArgs(job).map(winQuote)].join(' ')) + '</Arguments>',
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

export const launchdLabel = (name) => 'com.lilmgenius.' + name;

export function launchdPlist(job) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>' + xml(launchdLabel(job.name)) + '</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...jobArgs(job).map((arg) => '    <string>' + xml(arg) + '</string>'),
    '  </array>',
    '  <key>StartCalendarInterval</key>',
    '  <dict>',
    '    <key>Hour</key>',
    '    <integer>0</integer>',
    '    <key>Minute</key>',
    '    <integer>0</integer>',
    '  </dict>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// systemd unit quoting: double quotes with backslash and quote escaped, % and $ doubled so no specifier or variable expands.
const unitQuote = (arg) => '"' + arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$') + '"';

export function systemdUnits(job) {
  return {
    service: ['[Unit]', 'Description=Update paperthin skills installed through skills.sh', '', '[Service]', 'Type=oneshot', 'ExecStart=' + jobArgs(job).map(unitQuote).join(' '), ''].join('\n'),
    timer: ['[Unit]', 'Description=Run ' + job.name + ' daily at local 00:00', '', '[Timer]', 'OnCalendar=*-*-* 00:00:00', 'Persistent=true', 'Unit=' + job.name + '.service', '', '[Install]', 'WantedBy=timers.target', ''].join('\n'),
  };
}

const shQuote = (arg) => "'" + arg.replace(/'/g, "'\\''") + "'";
const marked = (name) => (line) => line.endsWith(CRON_MARK + name);

export function cronRemove(table, name) {
  return table.split('\n').filter((line) => !marked(name)(line)).join('\n');
}

export function cronInstall(table, job) {
  const kept = cronRemove(table, job.name).replace(/\n*$/, '');
  return (kept ? kept + '\n' : '') + '0 0 * * * ' + jobArgs(job).map(shQuote).join(' ') + CRON_MARK + job.name + '\n';
}

// The job only keeps an existing install current: where no catalog skill is installed it adds nothing, and it never adds
// a skill the user declined.
export function namesToAdd(catalog, installed, skip = []) {
  const have = new Set(installed);
  const declined = new Set(skip);
  return catalog.some((name) => have.has(name)) ? catalog.filter((name) => !have.has(name) && !declined.has(name)) : [];
}

// A declined name the latest release renamed holds back its final current name; a retired one holds back nothing.
export function heldBack(rules, skip) {
  return [...new Set(skip.map((name) => (rules.finals.has(name) ? rules.finals.get(name) : name)).filter(Boolean))];
}

// A --skip install takes that holds back no Current catalog skill (a typo, a retired name) is reported, not refused.
export function skipOutsideCatalog(rules, skip) {
  const current = new Set(rules.catalog);
  return skip.filter((name) => !current.has(rules.finals.has(name) ? rules.finals.get(name) : name));
}

// The job removes nothing, so a renamed or retired name still installed after skills update stays until re0-upgrade
// runs. The log line names each one, and status repeats it.
const STALE = 'stale, kept until re0-upgrade removes them: ';

export function staleNote(rules, installed) {
  const { stale } = classify(rules, installed);
  if (!stale.length) return null;
  return STALE + stale.map(({ name, replacement }) => name + (replacement ? ' (now ' + replacement + ')' : ' (retired)')).join(', ');
}

// The run's catalog line names the skills its --skip held back, renames resolved, and status repeats them as declined:
// an empty list when that run read the catalog and held back nothing, null when it never read the catalog.
const CATALOG = 'catalog of ';
const DECLINED = '; declined, never added: ';

const RUN_LINE = /^=== run (\S+)$/;
const EXIT_LINE = /^=== exit (-?\d+) (\S+)$/;

function blocks(log) {
  const out = [];
  for (const line of log.split('\n')) {
    if (RUN_LINE.test(line)) out.push([]);
    if (out.length) out[out.length - 1].push(line);
  }
  return out.map((lines) => lines.join('\n').replace(/\n*$/, '\n'));
}

export const rotate = (log, block, keep = KEEP) => [...blocks(log), block.replace(/\n*$/, '\n')].slice(-keep).join('');

export function lastRun(log) {
  const last = blocks(log).at(-1);
  if (!last) return null;
  const lines = last.trimEnd().split('\n');
  const exit = EXIT_LINE.exec(lines.at(-1));
  const stale = lines.find((line) => line.startsWith(STALE));
  const read = lines.find((line) => line.startsWith(CATALOG));
  const declined = read ? (read.includes(DECLINED) ? read.slice(read.indexOf(DECLINED) + DECLINED.length).split(', ') : []) : null;
  return { started: RUN_LINE.exec(lines[0])[1], ended: exit ? exit[2] : null, exit: exit ? Number(exit[1]) : null, stale: stale ? stale.slice(STALE.length) : null, declined };
}

export function logFile(platform, env, home, name) {
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'paperthin', 'logs', name + '.log');
  if (platform === 'darwin') return join(home, 'Library', 'Logs', 'paperthin', name + '.log');
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'paperthin', name + '.log');
}

// Node's spawn refuses a .cmd file without a shell, so npx runs as node plus npm's npx-cli.js wherever npm sits beside node;
// only a node with no npm beside it falls back to npx through a shell.
export function npxCommand(execPath, platform, exists = existsSync) {
  const candidates = [join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js'), join(dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js')];
  const cli = candidates.find((path) => exists(path));
  if (cli) return { file: execPath, args: [cli], shell: false };
  return platform === 'win32' ? { file: 'npx.cmd', args: [], shell: true } : { file: 'npx', args: [], shell: false };
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const tail = (text) => (text.length > OUTPUT_CAP ? '[... ' + (text.length - OUTPUT_CAP) + ' characters cut]\n' + text.slice(-OUTPUT_CAP) : text);

function exec(file, args, options = {}) {
  const result = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, ...options });
  return { status: result.error ? null : result.status, error: result.error?.message, out: ((result.stdout || '') + (result.stderr || '')).replace(ANSI, '') };
}

// One step through npx: the child's PATH starts with node's own folder, since a scheduler's PATH may not hold it and the
// skills bin is a node script.
function npx(args, home) {
  const command = npxCommand(process.execPath, process.platform);
  const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + (process.env.PATH || process.env.Path || '') };
  if (home) Object.assign(env, { HOME: home, USERPROFILE: home });
  delete env.Path;
  return exec(command.file, [...command.args, ...args], { cwd: home || homedir(), env, shell: command.shell, timeout: STEP_TIMEOUT, maxBuffer: 64 * 1024 * 1024 });
}

export function tagFromRedirect(location) {
  const tag = /\/releases\/tag\/([^/?#]+)$/.exec(location || '')?.[1];
  return tag ? decodeURIComponent(tag) : null;
}

async function latestRules() {
  const headers = { 'user-agent': 're0-upgrade-schedule' };
  const release = await fetch(LATEST, { headers, redirect: 'manual', signal: AbortSignal.timeout(30000) });
  const tag = tagFromRedirect(release.headers.get('location'));
  if (!tag) throw new Error('GET ' + LATEST + ' answered ' + release.status + ' with no release tag to follow');
  const raw = await fetch(CATALOG_AT(tag), { headers, signal: AbortSignal.timeout(30000) });
  if (raw.status !== 200) throw new Error('GET ' + CATALOG_AT(tag) + ' answered ' + raw.status);
  return { tag, rules: readRules(await raw.text()) };
}

async function runOnce({ name, home, skip }) {
  const file = logFile(process.platform, process.env, homedir(), name);
  const lines = ['=== run ' + new Date().toISOString()];
  const note = (text) => lines.push(text.replace(/\n*$/, ''));
  let code = 0;
  try {
    note('$ npx -y skills@latest update -g -y' + (home ? '   (home ' + home + ')' : ''));
    const update = npx(['-y', 'skills@latest', 'update', '-g', '-y'], home);
    note(tail(update.out) + (update.error ? '\n' + update.error : ''));
    if (update.status !== 0) throw new Error('skills update exited ' + update.status);
    const { tag, rules } = await latestRules();
    const { catalog } = rules;
    const skillsDir = join(home || homedir(), '.agents', 'skills');
    const installed = existsSync(skillsDir) ? readInstalled(skillsDir) : [];
    const declined = heldBack(rules, skip);
    const add = namesToAdd(catalog, installed, declined);
    note(CATALOG + tag + ': ' + catalog.length + ' skills; installed in ' + skillsDir + ': ' + installed.length + '; to add: ' + (add.length ? add.join(', ') : 'none') + (declined.length ? DECLINED + declined.join(', ') : ''));
    const stale = staleNote(rules, installed);
    if (stale) note(stale);
    if (add.length) {
      const args = ['-y', 'skills@latest', 'add', UPSTREAM, '-g', '-y', ...add.flatMap((skill) => ['-s', skill])];
      note('$ npx ' + args.join(' '));
      const added = npx(args, home);
      note(tail(added.out) + (added.error ? '\n' + added.error : ''));
      if (added.status !== 0) throw new Error('skills add exited ' + added.status);
    }
  } catch (error) {
    note('failed: ' + error.message);
    code = 1;
  }
  lines.push('=== exit ' + code + ' ' + new Date().toISOString());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rotate(existsSync(file) ? readFileSync(file, 'utf8') : '', lines.join('\n') + '\n'));
  console.log(JSON.stringify({ name, exit: code, log: file }, null, 2));
  return code;
}

// A file is rewritten only when its content changed.
function writeIfChanged(file, content) {
  if (existsSync(file) && readFileSync(file, 'utf8') === content) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return true;
}

function must(result, what) {
  if (result.status !== 0) throw new Error(what + ' exited ' + result.status + ': ' + (result.error || result.out.trim()));
  return result;
}

const ps = (script) => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
const hasSystemd = () => exec('systemctl', ['--user', 'show-environment']).status === 0;
const unitDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user');
const plistPath = (name) => join(homedir(), 'Library', 'LaunchAgents', launchdLabel(name) + '.plist');
const gui = () => 'gui/' + userInfo().uid;

function nextMidnight() {
  const next = new Date();
  next.setHours(24, 0, 0, 0);
  return next.toISOString();
}

// Each adapter: install writes and registers the job, remove unregisters it and deletes only its own files, and query
// reports whether the scheduler holds it and its next run.
const ADAPTERS = {
  windows: {
    install(job) {
      const file = join(dirname(logFile('win32', process.env, homedir(), job.name)), job.name + '.task.xml');
      const user = (process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : '') + (process.env.USERNAME || userInfo().username);
      const conhost = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(windowsTask({ ...job, user, conhost }), 'utf16le')]));
      try {
        must(exec('schtasks.exe', ['/Create', '/TN', job.name, '/XML', file, '/F']), 'schtasks /Create');
      } finally {
        rmSync(file, { force: true });
      }
    },
    remove: (name) => must(exec('schtasks.exe', ['/Delete', '/TN', name, '/F']), 'schtasks /Delete'),
    query(name) {
      const got = ps("$t = Get-ScheduledTask -TaskName '" + name + "' -ErrorAction Stop; $i = $t | Get-ScheduledTaskInfo; [pscustomobject]@{ state = [string]$t.State; last = if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToString('o') } else { $null }; result = $i.LastTaskResult; next = if ($i.NextRunTime) { $i.NextRunTime.ToString('o') } else { $null } } | ConvertTo-Json -Compress");
      if (got.status !== 0) return { registered: false };
      const info = JSON.parse(got.out.trim());
      // 267011 (0x41303) is Task Scheduler's "has not yet run".
      return { registered: true, next: info.next, nextFrom: 'scheduler', scheduler: { state: info.state, lastRun: info.last, lastResult: info.result === 267011 ? 'not run yet' : info.result } };
    },
  },
  launchd: {
    install(job) {
      writeIfChanged(plistPath(job.name), launchdPlist(job));
      exec('launchctl', ['bootout', gui() + '/' + launchdLabel(job.name)]);
      must(exec('launchctl', ['bootstrap', gui(), plistPath(job.name)]), 'launchctl bootstrap');
    },
    remove(name) {
      exec('launchctl', ['bootout', gui() + '/' + launchdLabel(name)]);
      rmSync(plistPath(name), { force: true });
    },
    query(name) {
      const got = exec('launchctl', ['print', gui() + '/' + launchdLabel(name)]);
      if (got.status !== 0) return { registered: false };
      const exit = /last exit code = (\S+)/.exec(got.out);
      return { registered: true, next: nextMidnight(), nextFrom: 'computed', scheduler: { lastExit: exit ? exit[1] : 'not run yet' } };
    },
  },
  systemd: {
    install(job) {
      const { service, timer } = systemdUnits(job);
      writeIfChanged(join(unitDir(), job.name + '.service'), service);
      writeIfChanged(join(unitDir(), job.name + '.timer'), timer);
      must(exec('systemctl', ['--user', 'daemon-reload']), 'systemctl --user daemon-reload');
      must(exec('systemctl', ['--user', 'enable', '--now', job.name + '.timer']), 'systemctl --user enable');
    },
    remove(name) {
      exec('systemctl', ['--user', 'disable', '--now', name + '.timer']);
      rmSync(join(unitDir(), name + '.service'), { force: true });
      rmSync(join(unitDir(), name + '.timer'), { force: true });
      must(exec('systemctl', ['--user', 'daemon-reload']), 'systemctl --user daemon-reload');
    },
    query(name) {
      if (!existsSync(join(unitDir(), name + '.timer'))) return { registered: false };
      const got = exec('systemctl', ['--user', 'show', name + '.timer', '-p', 'ActiveState', '-p', 'NextElapseUSecRealtime']);
      const field = (key) => new RegExp('^' + key + '=(.*)$', 'm').exec(got.out)?.[1] || null;
      return { registered: field('ActiveState') === 'active', next: field('NextElapseUSecRealtime'), nextFrom: 'scheduler', scheduler: { timer: field('ActiveState') } };
    },
  },
  cron: {
    install(job) {
      const now = exec('crontab', ['-l']);
      must(exec('crontab', ['-'], { input: cronInstall(now.status === 0 ? now.out : '', job) }), 'crontab -');
    },
    remove(name) {
      const now = exec('crontab', ['-l']);
      if (now.status === 0) must(exec('crontab', ['-'], { input: cronRemove(now.out, name) }), 'crontab -');
    },
    query(name) {
      const now = exec('crontab', ['-l']);
      return now.status === 0 && now.out.split('\n').some(marked(name)) ? { registered: true, next: nextMidnight(), nextFrom: 'computed', scheduler: {} } : { registered: false };
    },
  },
};

function adapter() {
  if (process.platform === 'win32') return ['windows', ADAPTERS.windows];
  if (process.platform === 'darwin') return ['launchd', ADAPTERS.launchd];
  if (hasSystemd()) return ['systemd', ADAPTERS.systemd];
  if (exec('crontab', ['-l']).error) throw new Error('neither systemd --user nor crontab is available, so no job can be scheduled');
  return ['cron', ADAPTERS.cron];
}

function status(name) {
  const [platform, os] = adapter();
  const log = logFile(process.platform, process.env, homedir(), name);
  const job = os.query(name);
  const report = { name, platform, ...job, log, lastRun: existsSync(log) ? lastRun(readFileSync(log, 'utf8')) : null };
  console.log(JSON.stringify(report, null, 2));
  return job.registered ? 0 : 1;
}

// Throws a TypeError or Usage on a usage error; the job's own command line, jobArgs without node and script, reads back
// as the run it was installed for.
export function readArgs(argv) {
  const { values, positionals: [verb] } = parseArgs({ args: argv, allowPositionals: true, options: { name: { type: 'string' }, home: { type: 'string' }, skip: { type: 'string', multiple: true }, help: { type: 'boolean' } } });
  if (values.help) return { help: true };
  if (!['install', 'status', 'run', 'uninstall'].includes(verb)) throw new Usage('name install, status, run or uninstall');
  if (values.name !== undefined && !JOB_NAME.test(values.name)) throw new Usage('--name ' + values.name + ' is not a plain job name (letters, digits, dot, dash, underscore)');
  if (values.home !== undefined && !['install', 'run'].includes(verb)) throw new Usage('--home is for install and run only');
  if (values.home !== undefined && !statSync(values.home, { throwIfNoEntry: false })?.isDirectory()) throw new Usage('--home ' + values.home + ' is not a directory');
  if (values.skip !== undefined && !['install', 'run'].includes(verb)) throw new Usage('--skip is for install and run only');
  for (const skill of values.skip || []) if (!SKILL_NAME.test(skill)) throw new Usage('--skip ' + skill + ' is not a skill name (lowercase letters, digits, dash)');
  return { verb, name: values.name || DEFAULT_NAME, home: values.home && resolve(values.home), skip: [...new Set(values.skip || [])] };
}

export async function main(argv) {
  let args;
  try {
    args = readArgs(argv);
  } catch (error) {
    if (error instanceof TypeError || error instanceof Usage) {
      console.error('re0-upgrade schedule: ' + error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const { verb, name, home, skip } = args;
  try {
    if (verb === 'run') return await runOnce({ name, home, skip });
    if (verb === 'status') return status(name);
    const [platform, os] = adapter();
    const outside = verb === 'install' ? skipOutsideCatalog(readRules(readFileSync(SKILL_MD, 'utf8')), skip) : [];
    // The job keeps the path it was installed from: an installed skill's link path survives every skills update.
    if (verb === 'install') os.install({ name, home, skip, node: process.execPath, script: resolve(process.argv[1]) });
    else if (os.query(name).registered) os.remove(name);
    console.log(JSON.stringify({ name, platform, ...(verb === 'install' ? { installed: true, skip, skipOutsideCatalog: outside } : { uninstalled: true }) }, null, 2));
    return 0;
  } catch (error) {
    console.error('re0-upgrade schedule: ' + error.message);
    return 1;
  }
}

// An installed skill is often a link to its source folder; Node resolves import.meta.url through the link while argv keeps
// the link path, so both sides are compared as real paths or a call through the link exits 0 having done nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2));

