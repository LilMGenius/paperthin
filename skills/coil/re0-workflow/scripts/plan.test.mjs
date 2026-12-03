import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const skill = dirname(dirname(fileURLToPath(import.meta.url)));
// Every call goes through a link to the skill folder, the way an installed skill is reached.
const linkRoot = mkdtempSync(join(tmpdir(), 'workflow-plan-link-'));
const link = join(linkRoot, 're0-workflow');
symlinkSync(skill, link, process.platform === 'win32' ? 'junction' : 'dir');
test.after(() => rmSync(linkRoot, { recursive: true, force: true }));

const script = join(link, 'scripts', 'plan.mjs');
function cli(plan, ...flags) {
  const cwd = flags[0] && typeof flags[0] === 'object' ? flags.shift().cwd : undefined;
  const run = spawnSync(process.execPath, [script, '--json', ...flags], { input: typeof plan === 'string' ? plan : JSON.stringify(plan), encoding: 'utf8', cwd });
  return { status: run.status, rules: run.status === 2 ? [] : JSON.parse(run.stdout).problems.map((p) => p.rule), stdout: run.stdout, stderr: run.stderr };
}

// The closing sip writes, since its cleanup pass edits the changed docs.
const step = (id, target, predecessors, serves, extra = {}) => ({ id, target, predecessors, serves, type: 'invoke-model-skill', precondition: 'its predecessors produced their output', output: 'what the skill contract returns', skippable: 'never', cost_owner: 'run', writes: extra.added === 'sip', lane: 'model', ...(extra.added === 'sip' ? { members: ['shower', 'factchk', 'ssotize', 're0'] } : {}), ...extra });
const skip = { type: 'skip', cost_owner: 'none', lane: 'missing' };
const handoff = { type: 'user-handoff', cost_owner: 'human', lane: 'user', destructive: true, handoff: 'type /skill-c', bring_back: 'the published version' };

// A request read into three requirements: rewrite a section, check its claims, publish it. One sip closes the writing stretch before the handoff.
function valid() {
  return {
    intent: 'rewrite the setup section, check it, then publish it',
    readback: 'applied',
    understood_as: 'understood as: rewrite one section, verify its claims, then hand the publish to the human',
    requirements: [{ id: 'r1', text: 'rewrite the setup section' }, { id: 'r2', text: 'check its claims' }, { id: 'r3', text: 'publish it' }],
    steps: [
      step('s1', 'skill-a', [], ['r1'], { writes: true }),
      step('s2', 'skill-b', ['s1'], ['r2']),
      step('s3', 'sip', ['s2'], ['r1'], { added: 'sip' }),
      step('s4', 'skill-c', ['s3'], ['r3'], handoff),
    ],
    stop: 'the section is published with its claims checked',
  };
}
const at = (plan, id) => plan.steps.find((s) => s.id === id);
function planted(edit, ...flags) {
  const plan = valid();
  edit(plan);
  return cli(plan, ...flags);
}

test('a valid plan passes', () => {
  const run = cli(valid());
  assert.equal(run.status, 0, run.stdout);
});

test('readback: listing the readback as a plan step, or leaving how the intent was read unstated, fails', () => {
  assert.deepEqual(planted((p) => { p.steps.unshift(step('s0', 'readback', [], ['r1'])); at(p, 's1').predecessors = ['s0']; }).rules, ['readback']);
  assert.deepEqual(planted((p) => { delete p.readback; }).rules, ['readback']);
  assert.equal(planted((p) => { p.readback = 'missing'; }).status, 0);
  assert.deepEqual(planted((p) => { p.readback = 'ran'; }).rules, ['readback']);
});

test('readback: single-named-step holds for one action and its closing sip, never for two actions', () => {
  const one = valid();
  one.readback = 'single-named-step';
  one.requirements = [one.requirements[0]];
  one.steps = [step('s1', 'skill-a', [], ['r1'], { writes: true }), step('s2', 'sip', ['s1'], ['r1'], { added: 'sip' })];
  assert.equal(cli(one).status, 0);
  one.steps.splice(1, 0, step('s9', 'skill-b', ['s1'], ['r1']));
  one.steps[2].predecessors = ['s9'];
  assert.deepEqual(cli(one).rules, ['readback']);
});

test('no-match: a plan with no action fails, since a no-match is a plain report', () => {
  assert.deepEqual(planted((p) => { p.steps = []; p.requirements.forEach((r) => { r.unmet = 'no installed skill serves it'; }); }).rules, ['no-match']);
});

test('no-match: a plan of session steps alone is a no-match, and one skill step makes the session work connective', () => {
  const session = () => ({ type: 'session-step', target: 'work no skill covers', lane: 'none' });
  const alone = (p) => { p.requirements = [p.requirements[0]]; p.steps = [step('s1', 'x', [], ['r1'], { ...session(), writes: false })]; };
  assert.deepEqual(planted(alone).rules, ['no-match']);
  assert.equal(planted((p) => { Object.assign(at(p, 's1'), session()); }).status, 0);
});

test('requirements: an unmapped one fails unless recorded as unmet, and one only skips serve is unmet', () => {
  assert.deepEqual(planted((p) => { p.requirements.push({ id: 'r4', text: 'translate it' }); }).rules, ['requirement']);
  assert.equal(planted((p) => { p.requirements.push({ id: 'r4', text: 'translate it', unmet: 'no installed skill translates' }); }).status, 0);
  const skipped = (p) => Object.assign(at(p, 's2'), skip, { reason: 'skill-b is not installed' });
  assert.ok(planted(skipped).rules.includes('requirement'));
  assert.equal(planted((p) => { skipped(p); p.requirements[1].unmet = 'skill-b is not installed'; at(p, 's3').predecessors = ['s1']; }).status, 0);
});

test('requirements: a step that serves none fails', () => {
  assert.deepEqual(planted((p) => { at(p, 's2').serves = []; p.requirements[1].unmet = 'dropped'; }).rules, ['serves']);
});

test('requirements: one recorded as unmet while a step that runs still serves it fails', () => {
  assert.deepEqual(planted((p) => { p.requirements[1].unmet = 'nothing serves it'; }).rules, ['requirement']);
});

test('cycle: steps that depend on each other fail, and the cycle is named in run order', () => {
  const run = planted((p) => { at(p, 's1').predecessors = ['s2']; });
  assert.ok(run.rules.includes('cycle'));
  assert.match(run.stdout, /s1 requires s2 requires s1/);
});

test('sequence: a step listed before its predecessor fails', () => {
  assert.deepEqual(planted((p) => { p.steps = [p.steps[1], p.steps[0], ...p.steps.slice(2)]; }).rules, ['sequence']);
});

test('user-only: a user-invoked target the session could run fails, even as one of a conditional step\'s types', () => {
  assert.deepEqual(planted((p) => { at(p, 's2').lane = 'user'; }).rules, ['user-only']);
  assert.deepEqual(planted((p) => { Object.assign(at(p, 's4'), { type: ['user-handoff', 'invoke-model-skill'], destructive: false }); }).rules, ['user-only']);
});

test('user-only: a step holding a user-only member is user work on lane user', () => {
  const pipeline = { members: ['skill-x', 'skill-y'], user_members: ['skill-y'] };
  assert.deepEqual(planted((p) => { Object.assign(at(p, 's2'), pipeline); }).rules, ['user-only']);
  assert.equal(planted((p) => { Object.assign(at(p, 's4'), pipeline); }).status, 0);
  assert.deepEqual(planted((p) => { Object.assign(at(p, 's4'), pipeline, { user_members: ['skill-q'] }); }).rules, ['shape']);
});

test('sip: a writing stretch needs exactly one closing sip, last before the stop, after every write', () => {
  const drop = (p) => { p.steps = p.steps.filter((s) => s.id !== 's3'); at(p, 's4').predecessors = ['s2']; };
  assert.deepEqual(planted(drop).rules, ['sip']);
  assert.deepEqual(planted((p) => { p.steps.splice(3, 0, step('s5', 'sip', ['s3'], ['r1'], { added: 'sip' })); at(p, 's4').predecessors = ['s5']; }).rules, ['sip']);
  assert.deepEqual(planted((p) => { p.steps = [p.steps[0], p.steps[2], p.steps[1], p.steps[3]]; at(p, 's3').predecessors = ['s1']; at(p, 's2').predecessors = ['s3']; at(p, 's4').predecessors = ['s2']; }).rules, ['sip']);
  assert.deepEqual(planted((p) => { at(p, 's3').predecessors = []; p.steps = [p.steps[2], p.steps[0], p.steps[1], p.steps[3]]; at(p, 's4').predecessors = ['s3', 's2']; p.steps = [p.steps[1], p.steps[2], p.steps[0], p.steps[3]]; }).rules, ['sip']);
  assert.equal(planted((p) => { drop(p); at(p, 's1').members = ['skill-x', 'sip']; }).status, 0);
});

test('sip: stretches split on each step\'s expected type, so only an expected handoff ends one', () => {
  const conditional = (first) => (p) => Object.assign(at(p, 's2'), { type: first === 'run' ? ['invoke-model-skill', 'user-handoff'] : ['user-handoff', 'invoke-model-skill'], cost_owner: first === 'run' ? 'run' : 'human', writes: true, handoff: 'decide the claims', bring_back: 'the verdict' });
  assert.equal(planted(conditional('run')).status, 0);
  const split = planted(conditional('handoff'));
  assert.ok(split.rules.includes('sip'));
  assert.match(split.stdout, /the stretch writing s1 needs exactly one closing sip, found 0/);
});

test('sip: an added sip in a stretch that writes nothing is padding', () => {
  assert.deepEqual(planted((p) => { at(p, 's1').writes = false; }).rules, ['sip']);
});

test('sip: a human step that writes is closed by a sip once its result returns', () => {
  assert.deepEqual(planted((p) => { at(p, 's4').writes = true; }).rules, ['sip']);
  assert.equal(planted((p) => { at(p, 's4').writes = true; p.steps.push(step('s5', 'sip', ['s4'], ['r3'], { added: 'sip' })); }).status, 0);
});

test('added: an installed reviewer takes a missing check\'s place, never one that is not installed, and sip is never an outside read', () => {
  const stand = (p) => Object.assign(at(p, 's3'), { target: 'review-diff', writes: false }, { members: undefined });
  assert.equal(planted(stand).status, 0);
  assert.deepEqual(planted((p) => { stand(p); Object.assign(at(p, 's3'), skip, { reason: 'review-diff is not installed' }); }).rules, ['added']);
  const judged = (p) => { p.steps = p.steps.filter((s) => s.id !== 's3'); at(p, 's1').writes = false; at(p, 's2').judgment_only = true; at(p, 's4').predecessors = ['s5']; };
  const read = (target) => (p) => { judged(p); p.steps.splice(2, 0, step('s5', target, ['s2'], ['r2'], { added: 'outside-read' })); };
  assert.equal(planted(read('review-verdict')).status, 0);
  assert.deepEqual(planted(read('sip')).rules, ['outside']);
});

test('added: a check never reviews output its own skill produced', () => {
  assert.deepEqual(planted((p) => { Object.assign(at(p, 's3'), { target: 'skill-a', writes: false, members: undefined }); }).rules, ['added']);
  const self = (p) => { p.steps = p.steps.filter((s) => s.id !== 's3'); at(p, 's1').writes = false; Object.assign(at(p, 's2'), { target: 'shower', judgment_only: true }); p.steps.splice(2, 0, step('s5', 'shower', ['s2'], ['r2'], { added: 'outside-read' })); at(p, 's4').predecessors = ['s5']; };
  assert.deepEqual(planted(self).rules, ['added']);
});

test('added: the closing sip writes, so a closing sip marked as not writing fails', () => {
  assert.deepEqual(planted((p) => { at(p, 's3').writes = false; }).rules, ['added']);
});

test('added: the closing sip lists the checks it runs, so none of its calls is unshown', () => {
  assert.deepEqual(planted((p) => { delete at(p, 's3').members; }).rules, ['added']);
  assert.deepEqual(planted((p) => { at(p, 's3').members = []; }).rules, ['added']);
});

test('outside read: a delivered judgment no sip tastes gets exactly one, and never both', () => {
  const judged = (p) => { p.steps = p.steps.filter((s) => s.id !== 's3'); at(p, 's1').writes = false; at(p, 's2').judgment_only = true; at(p, 's4').predecessors = ['s2']; };
  assert.deepEqual(planted(judged).rules, ['outside']);
  const read = (p) => { judged(p); p.steps.splice(2, 0, step('s5', 'shower', ['s2'], ['r2'], { added: 'outside-read' })); at(p, 's4').predecessors = ['s5']; };
  assert.equal(planted(read).status, 0);
  assert.deepEqual(planted((p) => { at(p, 's2').judgment_only = true; p.steps.splice(3, 0, step('s5', 'shower', ['s3'], ['r2'], { added: 'outside-read' })); at(p, 's4').predecessors = ['s5']; }).rules, ['sip', 'outside']);
  assert.deepEqual(planted((p) => { read(p); delete at(p, 's2').judgment_only; }).rules, ['outside']);
});

test('outside read: a sip tastes a judgment only when it comes after it in the same stretch, and a read serves only the judgment', () => {
  const late = (p) => { p.steps.push(step('s5', 'skill-d', ['s4'], ['r3'], { judgment_only: true })); };
  assert.deepEqual(planted(late).rules, ['outside']);
  const readLate = (serves) => (p) => { late(p); p.steps.push(step('s6', 'factchk', ['s5'], serves, { added: 'outside-read', writes: false })); };
  assert.equal(planted(readLate(['r3'])).status, 0);
  assert.deepEqual(planted(readLate(['r1'])).rules, ['outside']);
});

test('outside read: a sip listed before a judgment does not taste it', () => {
  const early = (p) => {
    p.requirements = p.requirements.slice(0, 2);
    p.steps = [step('s1', 'sip', [], ['r1'], { writes: true }), step('s2', 'skill-b', ['s1'], ['r2'], { judgment_only: true })];
  };
  assert.deepEqual(planted(early).rules, ['outside']);
  assert.equal(planted((p) => { early(p); p.steps.push(step('s3', 'shower', ['s2'], ['r2'], { added: 'outside-read' })); }).status, 0);
});

test('judgment: a delivered judgment that writes fails', () => {
  assert.deepEqual(planted((p) => { Object.assign(at(p, 's1'), { judgment_only: true }); }).rules, ['judgment']);
});

test('stop: a missing stop condition or two of them fail', () => {
  assert.deepEqual(planted((p) => { delete p.stop; }).rules, ['stop']);
  assert.deepEqual(planted((p) => { p.stop = ['published', 'checked']; }).rules, ['stop']);
});

test('typing: a wrong cost owner, a missing skill that runs, a destructive run step or a self target fails', () => {
  assert.deepEqual(planted((p) => { at(p, 's2').cost_owner = 'human'; }).rules, ['cost']);
  assert.deepEqual(planted((p) => { at(p, 's2').lane = 'missing'; }).rules, ['missing']);
  assert.deepEqual(planted((p) => { at(p, 's2').destructive = true; }).rules, ['destructive']);
  assert.deepEqual(planted((p) => { at(p, 's2').target = 'paperthin'; }).rules, ['self']);
});

test('session step: work no skill covers is the session\'s own step, never on a skill lane and never destructive', () => {
  const session = { type: 'session-step', target: 'rebase the branch locally', lane: 'none' };
  assert.equal(planted((p) => { Object.assign(at(p, 's1'), session); }).status, 0);
  assert.deepEqual(planted((p) => { Object.assign(at(p, 's1'), session, { lane: 'model' }); }).rules, ['session']);
  assert.deepEqual(planted((p) => { Object.assign(at(p, 's1'), session, { destructive: true }); }).rules, ['destructive']);
  assert.deepEqual(planted((p) => { at(p, 's2').lane = 'none'; }).rules, ['session']);
});

test('skip: a skip needs a reason, its dependents are skipped too, and they inherit its reason', () => {
  // skill-a is missing, so the write never happens and no sip closes the stretch; the handoff does not need its output.
  const lose = (p) => {
    Object.assign(at(p, 's1'), skip, { reason: 'skill-a is not installed' });
    p.requirements[0].unmet = 'skill-a is not installed';
    p.steps = p.steps.filter((s) => s.id !== 's3');
    at(p, 's4').predecessors = [];
  };
  assert.ok(planted((p) => { lose(p); delete at(p, 's1').reason; }).rules.includes('skip'));
  assert.ok(planted(lose).rules.includes('skip'));
  const inherit = (reason) => (p) => { lose(p); Object.assign(at(p, 's2'), skip, { lane: 'model', reason }); p.requirements[1].unmet = 'its input is missing'; };
  assert.deepEqual(planted(inherit('nothing to check')).rules, ['skip']);
  assert.equal(planted(inherit('needs the output of s1, skill-a is not installed')).status, 0);
  assert.deepEqual(planted((p) => { inherit('lost s10')(p); }).rules, ['skip']);
});

test('pipeline: a member of a pipeline step reproduced for the same requirement fails', () => {
  assert.deepEqual(planted((p) => { at(p, 's1').members = ['skill-b']; at(p, 's2').serves = ['r1', 'r2']; }).rules, ['pipeline']);
  assert.equal(planted((p) => { at(p, 's1').members = ['skill-b']; }).status, 0);
});

test('reject: a plan carrying a reject fails, since a cycle is reported to the human and never checked', () => {
  assert.deepEqual(planted((p) => { at(p, 's1').predecessors = ['s2']; p.reject = 'skill-a requires skill-b requires skill-a'; delete p.stop; }).rules, ['reject']);
});

test('examples: the plan and the report in SKILL.md pass their checks as written', () => {
  const blocks = [...readFileSync(join(link, 'SKILL.md'), 'utf8').matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.equal(blocks.length, 2);
  assert.equal(cli(blocks[0]).status, 0);
  // The report's example carries the record step 12 adds, so it passes the record check that takes --report's place.
  const example = cli(blocks[1], '--record');
  assert.equal(example.status, 0, example.stdout);
});

test('help: --help lists what the record check leaves to judgment beside the rules it decides', () => {
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Left to judgment/);
  for (const limit of [/step whose call came last/, /after the closing sip/, /wrote nothing/, /paths/, /session step/]) assert.match(help.stdout, limit);
  // A router reading --help for what decides a foreign plan's report finds which findings come back as notes.
  assert.match(help.stdout, /foreign_plan.*every plan rule but shape/);
});

test('shape: a plan without its understood-as line fails', () => {
  assert.deepEqual(planted((p) => { delete p.understood_as; }).rules, ['shape']);
});

// A run that stopped at the handoff after the approved writes ran.
function report() {
  const plan = valid();
  plan.approval = 'approved';
  for (const id of ['s1', 's2', 's3']) Object.assign(at(plan, id), { outcome: 'ran', result: 'done' });
  Object.assign(at(plan, 's4'), { outcome: 'handed-off', result: 'asked the human to type /skill-c' });
  plan.requirements[0].status = 'served';
  plan.requirements[1].status = 'served';
  plan.requirements[2].status = 'handed-off';
  plan.stop_reached = false;
  return plan;
}
const reported = (edit) => {
  const plan = report();
  edit(plan);
  return cli(plan, '--report');
};

test('report: a run stopped at its handoff passes, and a plan without outcomes fails as a report', () => {
  assert.equal(cli(report(), '--report').status, 0);
  assert.equal(cli(valid(), '--report').status, 1);
});

test('report: a step that ran after the stop, or two stops, fails', () => {
  assert.deepEqual(reported((p) => { at(p, 's2').outcome = 'waiting'; p.requirements[1].status = 'waiting'; }).rules, ['order']);
  assert.ok(reported((p) => { at(p, 's2').outcome = 'failed'; }).rules.includes('order'));
});

test('report: no step after the first stop shows ran, while a skip from a broken precondition is no stop', () => {
  assert.ok(reported((p) => { at(p, 's2').predecessors = []; Object.assign(at(p, 's1'), { outcome: 'failed', result: 'no output' }); p.requirements[0].status = 'unmet'; p.requirements[0].reason = 's1 failed'; }).rules.includes('order'));
  const after = (p) => { p.steps.push(step('s5', 'skill-d', [], ['r3'], { outcome: 'ran', result: 'done' })); };
  assert.ok(reported(after).rules.includes('order'));
  assert.equal(reported((p) => { Object.assign(at(p, 's2'), { outcome: 'skipped', result: 'its precondition broke' }); at(p, 's3').predecessors = ['s1']; p.requirements[1].status = 'skipped'; p.requirements[1].reason = 's1 left nothing to check'; }).status, 0);
});

test('report: a step that depends on a step skipped at run time cannot have run, while a closing sip whose write ran can', () => {
  const broke = (p) => { Object.assign(at(p, 's2'), { outcome: 'skipped', result: 'its precondition broke' }); p.requirements[1].status = 'skipped'; p.requirements[1].reason = 's1 left nothing to check'; };
  assert.ok(reported((p) => { broke(p); p.steps.splice(2, 0, step('s5', 'skill-d', ['s2'], ['r2'], { outcome: 'ran', result: 'done' })); at(p, 's3').predecessors = ['s5']; }).rules.includes('order'));
  assert.equal(reported(broke).status, 0);
});

test('report: a requirement only a missing skill serves is never served', () => {
  const missing = (p) => { Object.assign(at(p, 's2'), skip, { reason: 'skill-b is not installed', outcome: 'skipped', result: 'skill-b is not installed' }); at(p, 's3').predecessors = ['s1']; p.requirements[1].unmet = 'skill-b is not installed'; };
  assert.ok(reported((p) => { missing(p); p.requirements[1].status = 'served'; }).rules.includes('status'));
  assert.equal(reported((p) => { missing(p); p.requirements[1].status = 'unmet'; p.requirements[1].reason = 'skill-b is not installed'; }).status, 0);
  assert.ok(reported((p) => { missing(p); p.requirements[1].status = 'unmet'; p.requirements[1].reason = 'skill-b is not installed'; Object.assign(at(p, 's4'), { outcome: 'returned', result: 'published' }); p.requirements[2].status = 'served'; p.stop_reached = true; }).rules.includes('stop-reached'));
});

test('report: a missing closing check takes nothing from the steps after it', () => {
  const missing = (p) => Object.assign(at(p, 's3'), skip, { reason: 'sip is not installed', outcome: 'skipped', result: 'sip is not installed, so the write went untasted' });
  assert.equal(planted(missing).status, 0);
  assert.equal(reported((p) => { missing(p); Object.assign(at(p, 's4'), { outcome: 'returned', result: 'published' }); p.requirements[2].status = 'served'; p.stop_reached = true; }).status, 0);
});

test('report: a status the outcomes do not back, or a stop claimed reached while a step waits, fails', () => {
  assert.deepEqual(reported((p) => { p.requirements[2].status = 'served'; }).rules, ['status']);
  assert.deepEqual(reported((p) => { p.requirements[2].status = 'unmet'; }).rules, ['status']);
  assert.deepEqual(reported((p) => { p.stop_reached = true; }).rules, ['stop-reached']);
  assert.deepEqual(reported((p) => { at(p, 's4').outcome = 'ran'; p.requirements[2].status = 'served'; }).rules, ['outcome']);
});

test('report: writes run only under approval, and an order-only request runs nothing', () => {
  assert.deepEqual(reported((p) => { p.approval = 'not-needed'; }).rules, ['approval']);
  assert.deepEqual(reported((p) => { p.approval = 'pending'; }).rules, ['approval']);
  const order = (p) => { p.approval = 'order-only'; for (const s of p.steps) { s.outcome = 'waiting'; delete s.result; } p.requirements.forEach((r) => { r.status = 'waiting'; }); };
  assert.equal(reported(order).status, 0);
  assert.ok(reported((p) => { order(p); Object.assign(at(p, 's1'), { outcome: 'ran', result: 'done' }); }).rules.includes('approval'));
});

test('usage: a file path, extra arguments or invalid JSON exits 2, and - reads stdin', () => {
  assert.equal(spawnSync(process.execPath, [script, 'plan.json'], { input: '{}', encoding: 'utf8' }).status, 2);
  assert.equal(cli('{not json').status, 2);
  assert.equal(spawnSync(process.execPath, [script, '-'], { input: JSON.stringify(valid()), encoding: 'utf8' }).status, 0);
});

test('usage: a plan piped with a leading byte-order mark is checked as the same plan', () => {
  assert.equal(cli('\uFEFF' + JSON.stringify(valid())).status, 0);
  assert.equal(spawnSync(process.execPath, [script, '-'], { input: '\uFEFF', encoding: 'utf8' }).status, 2);
});

test('usage: an empty pipe or a terminal on stdin exits 2 at once instead of waiting', async () => {
  const empty = spawnSync(process.execPath, [script, '-'], { input: '', encoding: 'utf8', timeout: 10000 });
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /no plan on stdin/);
  const { main } = await import(pathToFileURL(script).href);
  let read = false;
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal(main(['-'], () => { read = true; return ''; }, true), 2);
  } finally {
    console.error = quiet;
  }
  assert.equal(read, false);
});

test('pipeline: the closing sip lists its checks without reproducing a step that runs one of them', () => {
  assert.equal(planted((p) => { at(p, 's1').target = 're0'; }).status, 0);
  assert.deepEqual(planted((p) => { at(p, 's1').members = ['skill-b']; at(p, 's2').serves = ['r1', 'r2']; }).rules, ['pipeline']);
});

test('sip: the closing sip still runs when any write it covers runs, and skips with its writes otherwise', () => {
  const other = (p) => { p.steps.splice(1, 0, step('s5', 'skill-e', [], ['r2'], { type: 'skip', cost_owner: 'none', reason: 'its condition does not apply' })); at(p, 's3').predecessors = ['s2', 's5']; };
  assert.equal(planted(other).status, 0);
  assert.ok(planted((p) => { Object.assign(at(p, 's1'), skip, { reason: 'skill-a is not installed' }); p.requirements[0].unmet = 'skill-a is not installed'; at(p, 's2').predecessors = []; at(p, 's3').predecessors = ['s1', 's2']; }).rules.includes('skip'));
});

test('report: a closing sip that ran after one covered write was skipped at run time passes, while it fails when none ran', () => {
  const second = (p) => { p.steps.splice(2, 0, step('s5', 'skill-e', [], ['r1'], { writes: true, outcome: 'skipped', result: 'its precondition broke' })); at(p, 's3').predecessors = ['s2', 's5']; };
  assert.equal(reported(second).status, 0);
  // A step that only might be a handoff opens no stretch, so the write before it is still the sip's to taste.
  assert.equal(reported((p) => { second(p); Object.assign(at(p, 's5'), { type: ['invoke-model-skill', 'user-handoff'], handoff: 'type /skill-e', bring_back: 'the edited file' }); }).status, 0);
  assert.ok(reported((p) => { second(p); Object.assign(at(p, 's1'), { outcome: 'skipped', result: 'its precondition broke' }); Object.assign(at(p, 's2'), { outcome: 'skipped', result: 's1 left nothing to check' }); p.requirements[0].status = 'skipped'; p.requirements[0].reason = 'nothing to rewrite'; p.requirements[1].status = 'skipped'; p.requirements[1].reason = 'nothing to check'; }).rules.includes('order'));
});

test('sip: a closing sip that is not installed may be a plain skip with no members', () => {
  assert.equal(planted((p) => { Object.assign(at(p, 's3'), skip, { reason: 'sip is not installed', writes: false }); delete at(p, 's3').members; }).status, 0);
  assert.deepEqual(planted((p) => { delete at(p, 's3').members; }).rules, ['added']);
});

test('report: in order-only and pending reports a skip step stays skipped', () => {
  for (const approval of ['order-only', 'pending']) {
    const hold = (p) => { p.approval = approval; Object.assign(at(p, 's2'), skip, { reason: 'skill-b is not installed', outcome: 'skipped', result: 'skill-b is not installed' }); at(p, 's3').predecessors = ['s1']; p.requirements[1].unmet = 'skill-b is not installed'; p.requirements[1].status = 'unmet'; p.requirements[1].reason = 'skill-b is not installed'; for (const id of ['s1', 's3', 's4']) { at(p, id).outcome = 'waiting'; delete at(p, id).result; } p.requirements[0].status = 'waiting'; p.requirements[2].status = 'waiting'; };
    assert.equal(reported(hold).status, 0);
    assert.deepEqual(reported((p) => { hold(p); at(p, 's2').outcome = 'waiting'; delete at(p, 's2').result; }).rules, ['outcome']);
  }
});

test('report: a run step that commits needs approval though it is no write for sip', () => {
  const commit = (p) => { p.steps.splice(2, 0, step('s5', 'commit the change', ['s2'], ['r1'], { type: 'session-step', lane: 'none', vcs: true, outcome: 'ran', result: 'committed' })); at(p, 's3').predecessors = ['s5']; };
  assert.equal(reported(commit).status, 0);
  assert.deepEqual(reported((p) => { commit(p); at(p, 's1').writes = false; p.steps = p.steps.filter((s) => s.id !== 's3'); at(p, 's4').predecessors = ['s5']; p.approval = 'not-needed'; }).rules, ['approval']);
});

// The record of the run report() describes, read from its artifacts: each skill call, file write and commit in the order they happened.
// sip calls re0 itself, one of its listed members; the session typed nothing for the handoff it stopped at.
const faithful = () => [{ skill: 'skill-a' }, { write: 'docs/setup.md' }, { skill: 'skill-b' }, { skill: 'sip' }, { skill: 're0' }, { write: 'docs/setup.md' }];
const recorded = (edit, record = faithful()) => {
  const plan = report();
  plan.record = record;
  edit(plan);
  return cli(plan, '--record');
};

test('record: a run whose record shows each step\'s assigned skill passes, and one that ran another skill in its place fails', () => {
  assert.equal(recorded(() => {}).status, 0);
  const other = recorded(() => {}, faithful().map((e) => (e.skill === 'skill-b' ? { skill: 'skill-x' } : e)));
  assert.deepEqual(other.rules, ['assigned']);
  assert.match(other.stdout, /s2.*skill-b.*skill-x/);
});

test('record: a call out of the shown order fails, naming a broken predecessor', () => {
  const swapped = recorded(() => {}, [{ skill: 'skill-a' }, { write: 'docs/setup.md' }, { skill: 'sip' }, { skill: 'skill-b' }]);
  assert.deepEqual(swapped.rules, ['run-order']);
  assert.match(swapped.stdout, /predecessor s2/);
});

test('record: a step reported ran with no call in the record fails', () => {
  assert.deepEqual(recorded(() => {}, faithful().filter((e) => e.skill !== 'skill-b')).rules, ['unrecorded']);
});

test('record: a step reported skipped or handed off whose skill was called fails', () => {
  const broke = (p) => { Object.assign(at(p, 's2'), { outcome: 'skipped', result: 'its precondition broke' }); p.requirements[1].status = 'skipped'; p.requirements[1].reason = 's1 left nothing to check'; };
  assert.equal(recorded(broke, faithful().filter((e) => e.skill !== 'skill-b')).status, 0);
  assert.deepEqual(recorded(broke).rules, ['not-run']);
  assert.deepEqual(recorded(() => {}, [...faithful(), { skill: 'skill-c' }]).rules, ['not-run']);
});

test('record: a returned handoff is the human\'s act, so a call of its skill in the session\'s record fails', () => {
  const back = (p) => { Object.assign(at(p, 's4'), { outcome: 'returned', result: 'published' }); p.requirements[2].status = 'served'; p.stop_reached = true; };
  assert.equal(recorded(back).status, 0);
  assert.deepEqual(recorded(back, [...faithful(), { skill: 'skill-c' }]).rules, ['not-run']);
});

test('record: a call no step or member of the step before it accounts for fails, while the router\'s own calls are not steps', () => {
  assert.deepEqual(recorded(() => {}, [...faithful().slice(0, 3), { skill: 'skill-z' }, ...faithful().slice(3)]).rules, ['unplanned']);
  assert.deepEqual(recorded(() => {}, [{ skill: 'readback' }, ...faithful()]).rules, ['unplanned']);
  assert.deepEqual(recorded(() => {}, [...faithful().slice(0, 2), { skill: 're0' }, ...faithful().slice(2)]).rules, ['unplanned']);
  assert.equal(recorded(() => {}, [{ skill: 'paperthin' }, { skill: 're0-workflow' }, ...faithful()]).status, 0);
});

test('record: a write while no step that writes was running fails', () => {
  assert.deepEqual(recorded(() => {}, [...faithful().slice(0, 3), { write: 'docs/other.md' }, ...faithful().slice(3)]).rules, ['write']);
  assert.deepEqual(recorded(() => {}, [{ write: 'docs/setup.md' }, ...faithful()]).rules, ['write']);
});

test('record: a commit needs a step that commits, and a step that commits needs a commit', () => {
  const commit = (p) => { p.steps.splice(2, 0, step('s5', 'commit the change', ['s2'], ['r1'], { type: 'session-step', lane: 'none', vcs: true, outcome: 'ran', result: 'committed' })); at(p, 's3').predecessors = ['s5']; };
  const committed = [...faithful().slice(0, 3), { commit: 'fix(docs): rewrite the setup section' }, ...faithful().slice(3)];
  assert.equal(recorded(commit, committed).status, 0);
  assert.deepEqual(recorded(commit).rules, ['commit']);
  assert.deepEqual(recorded(() => {}, committed).rules, ['commit']);
});

test('record: a member\'s call belongs to the step that runs it, even when a later step is assigned the same skill', () => {
  // s1 is a pipeline that runs skill-b itself; s2 runs skill-b again for its own requirement.
  const pipeline = (p) => { at(p, 's1').members = ['skill-b']; };
  const both = [{ skill: 'skill-a' }, { skill: 'skill-b' }, { write: 'docs/setup.md' }, { skill: 'skill-b' }, { skill: 'sip' }, { skill: 're0' }, { write: 'docs/setup.md' }];
  assert.equal(recorded(pipeline, both).status, 0);
  // After the closing sip, a later step's shower is told from the shower sip runs itself.
  const later = (p) => { Object.assign(at(p, 's4'), { outcome: 'returned', result: 'published' }); p.requirements[2].status = 'served'; p.stop_reached = true; p.steps.push(step('s5', 'shower', ['s4'], ['r3'], { outcome: 'ran', result: 'reads clearly' })); };
  const tail = [{ skill: 'sip' }, { skill: 'shower' }, { skill: 're0' }, { write: 'docs/setup.md' }, { skill: 'shower' }];
  assert.equal(recorded(later, [...faithful().slice(0, 3), ...tail]).status, 0);
  assert.deepEqual(recorded(later, [...faithful().slice(0, 3), ...tail.slice(0, -1), { skill: 'skill-z' }]).rules, ['assigned']);
});

test('record: a returned handoff whose call is not in the record leaves the next call of its skill to the step that made it', () => {
  const again = (p) => { Object.assign(at(p, 's4'), { outcome: 'returned', result: 'published' }); p.requirements[2].status = 'served'; p.stop_reached = true; p.steps.push(step('s5', 'skill-c', ['s4'], ['r3'], { outcome: 'ran', result: 'checked the release' })); };
  assert.equal(recorded(again, [...faithful(), { skill: 'skill-c' }]).status, 0);
});

test('record: a commit during a returned handoff counts only when that handoff is marked as committing', () => {
  const human = (vcs) => (p) => { Object.assign(at(p, 's4'), { outcome: 'returned', result: 'published', vcs }); p.requirements[2].status = 'served'; p.stop_reached = true; };
  const committed = [...faithful(), { commit: 'chore(release): publish' }];
  assert.deepEqual(recorded(human(false), committed).rules, ['commit']);
  assert.equal(recorded(human(true), committed).status, 0);
});

test('record: a missing or malformed record fails as shape, and the report it is read against is still checked', () => {
  assert.deepEqual(recorded((p) => { delete p.record; }).rules, ['shape']);
  assert.deepEqual(recorded(() => {}, [{ skill: 'skill-a', write: 'docs/setup.md' }]).rules, ['shape']);
  assert.deepEqual(recorded((p) => { p.stop_reached = true; }).rules, ['stop-reached']);
});

// A repository whose history after its base commit holds the given subjects, oldest first, the way a run leaves it.
const repos = [];
test.after(() => repos.forEach((cwd) => rmSync(cwd, { recursive: true, force: true })));
function repo(...subjects) {
  const cwd = mkdtempSync(join(tmpdir(), 'workflow-plan-repo-'));
  repos.push(cwd);
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'user.name=tester', '-c', 'user.email=tester@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '--no-verify', '-m', 'chore: start');
  const base = git('rev-parse', 'HEAD');
  for (const subject of subjects) git('commit', '-q', '--allow-empty', '--no-verify', '-m', subject);
  return { cwd, base };
}
const commits = (p) => { p.steps.splice(2, 0, step('s5', 'commit the change', ['s2'], ['r1'], { type: 'session-step', lane: 'none', vcs: true, outcome: 'ran', result: 'committed' })); at(p, 's3').predecessors = ['s5']; };
const subject = 'fix(docs): rewrite the setup section';
const withCommits = (...subjects) => [...faithful().slice(0, 3), ...subjects.map((s) => ({ commit: s })), ...faithful().slice(3)];
function fromHistory(edit, record, { cwd, base }, ...flags) {
  const plan = report();
  plan.base = base;
  if (record) plan.record = record;
  edit(plan);
  return cli(plan, { cwd }, ...(flags.length ? flags : ['--record']));
}

test('history: with a base, the record check reads the commits from the version history and the record must hold the same ones in order', () => {
  assert.equal(fromHistory(commits, withCommits(subject), repo(subject)).status, 0);
  assert.deepEqual(fromHistory(commits, withCommits(subject), repo(subject, 'chore: another')).rules, ['history']);
  assert.deepEqual(fromHistory(commits, withCommits(subject), repo()).rules, ['history']);
  const swapped = fromHistory(commits, withCommits('chore: b', 'chore: a'), repo('chore: a', 'chore: b'));
  assert.deepEqual(swapped.rules, ['history']);
  assert.match(swapped.stdout, /order/);
});

test('history: with a base and no record, the report check still checks its commits against the steps that commit', () => {
  assert.equal(fromHistory(commits, null, repo(subject), '--report').status, 0);
  assert.deepEqual(fromHistory(commits, null, repo(), '--report').rules, ['commit']);
  assert.deepEqual(fromHistory(() => {}, null, repo(subject), '--report').rules, ['commit']);
  assert.equal(fromHistory(() => {}, null, repo(), '--report').status, 0);
});

test('history: a base the version history cannot resolve exits 2 and says so, never passing unread', () => {
  const unknown = fromHistory(commits, withCommits(subject), { ...repo(subject), base: 'f'.repeat(40) });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /version history/);
  assert.equal(fromHistory(commits, withCommits(subject), { ...repo(subject), base: '--all' }).status, 1);
  assert.deepEqual(fromHistory(commits, withCommits(subject), { ...repo(subject), base: '--all' }).rules, ['shape']);
});

test('history: --repo names the repository the base is read in, so the check runs from anywhere', () => {
  const where = repo(subject);
  const elsewhere = mkdtempSync(join(tmpdir(), 'workflow-plan-elsewhere-'));
  repos.push(elsewhere);
  assert.equal(fromHistory(commits, withCommits(subject), { cwd: elsewhere, base: where.base }, '--record', '--repo', where.cwd).status, 0);
  const empty = repo();
  assert.deepEqual(fromHistory(commits, withCommits(subject), { cwd: elsewhere, base: empty.base }, '--record', '--repo', empty.cwd).rules, ['history']);
});

test('history: a base read outside its repository exits 2 naming where it read and how to point at the repository', () => {
  const where = repo(subject);
  const elsewhere = mkdtempSync(join(tmpdir(), 'workflow-plan-elsewhere-'));
  repos.push(elsewhere);
  const lost = fromHistory(commits, withCommits(subject), { cwd: elsewhere, base: where.base });
  assert.equal(lost.status, 2);
  assert.ok(lost.stderr.includes(elsewhere), lost.stderr);
  assert.match(lost.stderr, /--repo <repository>/);
});

test('history: --repo without a base to read, or with no path, exits 2 rather than checking no history', () => {
  const { cwd } = repo(subject);
  for (const run of [cli(report(), '--record', '--repo', cwd), cli(valid(), '--repo', cwd)]) {
    assert.equal(run.status, 2);
    assert.match(run.stderr, /no base/);
  }
  assert.equal(cli(report(), '--report', '--repo').status, 2);
});

// A run another planner planned, re-encoded in this shape to check its report: a commit after the closing review and a handoff
// write with no review after it break this skill's plan rules, never the run's own record.
function foreign() {
  const plan = report();
  plan.foreign_plan = 'the host planner';
  plan.steps.splice(3, 0, step('s5', 'commit the change', ['s3'], ['r1'], { type: 'session-step', lane: 'none', vcs: true, outcome: 'ran', result: 'committed' }));
  at(plan, 's4').predecessors = ['s5'];
  at(plan, 's4').writes = true;
  plan.record = [...faithful(), { commit: subject }];
  return plan;
}

test('foreign plan: plan-rule findings on a plan this skill did not build are notes, and the run is judged by its own rules', () => {
  const own = foreign();
  delete own.foreign_plan;
  assert.deepEqual(cli(own, '--record').rules, ['sip', 'sip']);
  const run = spawnSync(process.execPath, [script, '--json', '--record'], { input: JSON.stringify(foreign()), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout);
  const out = JSON.parse(run.stdout);
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.notes.map((n) => n.rule), ['sip', 'sip']);
  const text = spawnSync(process.execPath, [script, '--record'], { input: JSON.stringify(foreign()), encoding: 'utf8' });
  assert.match(text.stdout, /the host planner/);
  assert.match(text.stdout, /holds/);
});

// The foreign planner ran skill-d "after" a conditional step that was skipped: its "after" is no need of that step's output.
const afterSkip = (p) => {
  Object.assign(at(p, 's2'), { type: ['invoke-model-skill', 'skip'], reason: 'runs only when s1 reports moved pages', outcome: 'skipped', result: 's1 reported none' });
  p.steps.splice(2, 0, step('s6', 'skill-d', ['s2'], ['r2'], { outcome: 'ran', result: 'done' }));
  at(p, 's3').predecessors = ['s6'];
  p.record = p.record.map((e) => (e.skill === 'skill-b' ? { skill: 'skill-d' } : e));
};

test('foreign plan: a step run after a skipped predecessor is a note, since a foreign "after" is no dependency of this skill\'s', () => {
  const own = foreign();
  afterSkip(own);
  delete own.foreign_plan;
  assert.ok(cli(own, '--record').rules.includes('order'));
  const p = foreign();
  afterSkip(p);
  const run = spawnSync(process.execPath, [script, '--json', '--record'], { input: JSON.stringify(p), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout);
  assert.ok(JSON.parse(run.stdout).notes.some((n) => n.rule === 'order' && n.where === 's6'));
  // A step that ran after the stop is still the run's own fault.
  assert.ok(cli({ ...p, steps: [...p.steps, step('s7', 'skill-e', ['s4'], ['r3'], { outcome: 'ran', result: 'done' })] }, '--report').rules.includes('order'));
});

test('foreign plan: the notes are the router\'s to weigh, never passed to the person unless one bears on a requirement\'s status', () => {
  const text = spawnSync(process.execPath, [script, '--record'], { input: JSON.stringify(foreign()), encoding: 'utf8' });
  assert.match(text.stdout, /for the router to weigh/);
  assert.match(text.stdout, /unless one bears on a requirement's status/);
});

test('foreign plan: a run fault still fails, a malformed report still fails, and a plan this skill shows is never foreign', () => {
  assert.deepEqual(cli({ ...foreign(), stop_reached: true }, '--record').rules, ['stop-reached']);
  assert.deepEqual(cli({ ...foreign(), understood_as: '' }, '--record').rules, ['shape']);
  assert.deepEqual(cli({ ...valid(), foreign_plan: 'the host planner' }).rules, ['shape']);
});

// A resumed run whose first session's log is unreadable: its steps are claimed by a summary, never shown ran by a record.
const unread = (p) => {
  for (const id of ['s1', 's2']) Object.assign(at(p, id), { outcome: 'unverified', result: 'the resumed session\'s summary says it ran; the first session\'s log is unreadable' });
  for (const r of p.requirements.slice(0, 2)) Object.assign(r, { status: 'unverified', reason: 'only the summary of an unreadable session says its step ran' });
};

test('unverified: a step of a session whose log is unreadable reports unverified, never ran, and its requirement is not served', () => {
  assert.equal(reported(unread).status, 0);
  assert.deepEqual(reported((p) => { unread(p); p.requirements[0].status = 'served'; delete p.requirements[0].reason; }).rules, ['status']);
  assert.deepEqual(reported((p) => { unread(p); delete p.requirements[0].reason; }).rules, ['status']);
  assert.ok(reported((p) => { unread(p); at(p, 's4').outcome = 'unverified'; }).rules.includes('outcome'));
  assert.deepEqual(reported((p) => { unread(p); Object.assign(at(p, 's4'), { outcome: 'returned', result: 'published' }); p.requirements[2].status = 'served'; p.stop_reached = true; }).rules, ['stop-reached']);
  // An unverified closing check serves no requirement status of its own, and still keeps the stop open.
  const sipOnly = (p) => { Object.assign(at(p, 's3'), { outcome: 'unverified', result: 'only a summary says the sip ran' }); Object.assign(at(p, 's4'), { outcome: 'returned', result: 'published' }); p.requirements[2].status = 'served'; p.stop_reached = true; };
  assert.deepEqual(reported(sipOnly).rules, ['stop-reached']);
  assert.deepEqual(reported((p) => { unread(p); p.approval = 'pending'; for (const id of ['s3']) { at(p, id).outcome = 'waiting'; delete at(p, id).result; } at(p, 's4').outcome = 'waiting'; delete at(p, 's4').result; p.requirements[2].status = 'waiting'; }).rules, ['approval']);
});

test('unverified: the record check asks no call of an unverified step, and still finds one the record does show', () => {
  const rest = [{ skill: 'sip' }, { skill: 're0' }, { write: 'docs/setup.md' }];
  assert.equal(recorded(unread, rest).status, 0);
  assert.deepEqual(recorded(unread).rules, ['not-run', 'not-run']);
});

test('report: a plan whose only run step commits passes the plan check and needs approval to run', () => {
  const commitOnly = (p) => { p.requirements = [p.requirements[0]]; p.steps = [step('s1', 'skill-a', [], ['r1']), step('s2', 'commit the change', ['s1'], ['r1'], { type: 'session-step', lane: 'none', vcs: true })]; };
  assert.equal(planted(commitOnly).status, 0);
  const ran = (approval) => (p) => { commitOnly(p); p.approval = approval; p.stop_reached = true; p.requirements[0].status = 'served'; for (const s of p.steps) Object.assign(s, { outcome: 'ran', result: 'done' }); };
  assert.deepEqual(reported(ran('not-needed')).rules, ['approval']);
  assert.equal(reported(ran('approved')).status, 0);
});
