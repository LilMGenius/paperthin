#!/usr/bin/env node
// Check the plan re0-workflow builds before it is shown, the interruption or final report built from it (--report),
// and that report against the record of what ran (--record).
// The plan arrives as JSON on stdin and nothing is written anywhere: the coordinator keeps its plan in the conversation.
// Plan: readback, understood_as, requirements [{id, text, unmet?}], steps [{id, target, predecessors, serves, type, precondition,
// output, skippable, cost_owner, writes, lane, vcs?, destructive?, members?, user_members?, judgment_only?, added?, reason?, handoff?, bring_back?}],
// and stop. A no-match or a cycle is reported to the human and never checked here. A report adds approval, stop_reached, outcome and result per step, status and reason per requirement.
// A checked run adds record: [{skill} | {write} | {commit}], each skill call, file write and commit in the order the run's own artifacts show them.
// A run in a repository adds base, the commit HEAD named before its first step; the check then reads the commits after it with git
// in the repository --repo names, or the working directory without it, so they are compared with the version history rather than taken from the report.
// A report of a run another planner planned, re-encoded in this shape, adds foreign_plan naming that planner: its plan rules,
// and the order rule's skipped predecessor, then come back as notes.
// Usage: <plan json> | node plan.mjs [-] [--report | --record] [--repo <repository>] [--json]
// Exit codes: 0 every invariant holds; 1 one or more broken, each named; 2 usage error, invalid JSON, or a base git cannot read.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = 'usage: <plan json> | node plan.mjs [-] [--report | --record] [--repo <repository>] [--json]';

const COST = { skip: 'none', 'user-handoff': 'human', 'invoke-model-skill': 'run', 'session-step': 'run' };
const TYPES = Object.keys(COST);
// A target is a model-invoked skill, a user-only skill, a skill not installed, or no skill (session work, a human action or decision).
const LANES = ['model', 'user', 'missing', 'none'];
// The router applies readback's method itself, never invoking it: applied, skipped for a single named step, or done unchecked without readback installed.
const READBACKS = ['applied', 'single-named-step', 'missing'];
// The checks a router adds on its own: one sip closing each stretch that writes, or an outside read after a judgment no sip tastes.
// When the suite's checker is missing, an installed reviewer takes its place.
const ADDED = { sip: new Set(['sip']), 'outside-read': new Set(['shower', 'factchk', 'mandela']) };
const SELF = new Set(['re0-workflow', 'paperthin']);
// unverified: a run step whose session log is out of reach, so only a summary or an earlier report says it ran.
const OUTCOMES = ['ran', 'returned', 'unverified', 'skipped', 'handed-off', 'waiting', 'failed'];
const STATUSES = ['served', 'unverified', 'handed-off', 'waiting', 'skipped', 'unmet'];
// The outcomes of a step that went past its start without stopping the run.
const PASSED = ['ran', 'returned', 'unverified'];
const APPROVALS = ['approved', 'not-needed', 'order-only', 'pending'];

// Every rule the check decides, printed by --help so the skill points here rather than restating them.
const RULES = [
  ['shape', 'a missing or malformed field'],
  ['readback', 'readback listed as a plan step, or no statement of how the intent was read'],
  ['no-match', 'a plan with no action, or whose actions are all session steps'],
  ['cycle', 'steps that depend on each other; the router reports the cycle instead of checking it'],
  ['reject', 'a plan carrying a reject: a cycle is reported to the human, never checked'],
  ['sequence', 'a step listed before its predecessor'],
  ['stop', 'no single observable stop condition'],
  ['requirement', 'a requirement no action serves and not recorded unmet, or recorded unmet while a running step serves it'],
  ['serves', 'a step that serves no requirement'],
  ['self', 're0-workflow or paperthin as a target'],
  ['user-only', 'a user-only target, or a step holding a user-only member, that the session could run or that sits off lane user'],
  ['missing', 'a skill that is not installed typed as anything but skip'],
  ['destructive', 'a destructive or irreversible step the session would run'],
  ['session', 'a session step on a skill lane, or a lane-none target typed invoke-model-skill'],
  ['cost', 'a cost owner other than the one its first type carries'],
  ['skip', 'a skip without a reason, or a dependent of a skip that runs or whose reason does not name the step it lost'],
  ['handoff', 'a user-handoff without what the human does and what to bring back'],
  ['added', 'an added check run by the human, a stand-in reviewer that is not installed, a check on output its own skill produced, or a closing sip that does not write or list the checks it runs'],
  ['pipeline', 'a member of a pipeline step reproduced for the same requirement'],
  ['sip', 'a stretch that writes without exactly one closing sip as its last step after every write, or an added sip where nothing is written'],
  ['outside', 'a delivered judgment with no later sip and no single outside read, both, or a read with no judgment or serving another requirement'],
  ['judgment', 'a delivered judgment that writes'],
  ['outcome', 'an outcome missing, unknown, without a result, or not fitting its type, unverified included, which only a skill or session step takes (--report)'],
  ['order', 'a step that ran after a stop, after a skipped predecessor (a note on a foreign plan), or a second stop (--report)'],
  ['approval', 'a run write or commit (vcs) without approval, or anything started under order-only or pending (--report)'],
  ['status', 'a requirement status the outcomes do not back, a requirement served by an unverified step included (--report)'],
  ['stop-reached', 'a stop claimed reached while anything waits, stopped, is unverified or is unmet (--report)'],
  ['assigned', 'a step whose place in the record holds a call of another skill than the one it was assigned (--record)'],
  ['run-order', 'a step called before a step the shown order runs first, its predecessor included (--record)'],
  ['unrecorded', 'a skill step reported ran or failed whose call the record does not show (--record)'],
  ['not-run', 'a step the session did not run (skipped, waiting, or a handoff the human acts on), or one reported unverified, whose skill the record shows it called (--record)'],
  ['unplanned', 'a call no step accounts for, nor a member of the step whose call came before it (--record)'],
  ['write', 'a file written while no step that writes was running (--record)'],
  ['commit', 'a commit made while no step that commits (vcs) was running, or a step that commits with none (--record); with a base and no record, commits after it with no step that commits run, or a step that commits run with none (--report)'],
  ['history', 'a commit the version history holds after the base that the record lacks, one the record holds that the history does not, or the two in another order (--record with a base)'],
];
// What --record leaves to the reader, since the window it reads the record through cannot decide it.
const LEFT = [
  'each write and commit is credited to the step whose call came last before it, together with the call-less steps listed after that step, so a session step\'s place among them is not checked',
  'a write after the closing sip is credited to that sip, whose cleanup edits files too',
  'a step marked as writing that wrote nothing passes, since writes: true means it may write',
  'the paths written are not compared with the files the report names',
  'which calls are the session\'s own, and so belong in the record, is the reader\'s sorting',
  'with a base, every commit after it counts as the run\'s, another author\'s in a shared working tree included',
];
const EVENTS = ['skill', 'write', 'commit'];
// What a report with foreign_plan sets apart: every plan rule but shape, and the order rule's skipped predecessor, since the run
// followed a plan this skill did not build.
const NOTE = 'note(s) on where that plan departs from this skill\'s plan rules, for the router to weigh: no fault of the run, and not for the person unless one bears on a requirement\'s status';

export class InputError extends Error {}

// A dependent's reason names the step it lost by its id or target as a whole word.
const names = (reason, step) => {
  const words = new Set(reason.split(/[^A-Za-z0-9_:-]+/));
  return words.has(step.id) || words.has(step.target) || (/\s/.test(step.target) && reason.includes(step.target));
};

const filled = (value) => typeof value === 'string' && value.trim() !== '';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// A conditional step lists the types it can take, expected type first; a typed step has one.
const typesOf = (step) => (Array.isArray(step.type) ? step.type : [step.type]);
const only = (step, type) => typesOf(step).length === 1 && typesOf(step)[0] === type;
const can = (step, type) => typesOf(step).includes(type);
const runs = (step) => can(step, 'invoke-model-skill') || can(step, 'session-step');
// The step that closes a stretch: sip, or the reviewer added in its place.
const closes = (step) => step.target === 'sip' || step.added === 'sip';
// A step that writes content and is not itself the closing check; a pipeline whose members include sip closes its own writes.
const writer = (step) => step.writes === true && !closes(step) && !(step.members || []).includes('sip');
// The writes a closing sip covers: those before it in its stretch, where an expected handoff opens a new stretch holding the human's write.
function covered(steps, sip) {
  let pool = [];
  for (const s of steps) {
    if (s === sip) return pool;
    if (typesOf(s)[0] === 'user-handoff') pool = writer(s) ? [s] : [];
    else if (writer(s)) pool.push(s);
  }
  return [];
}

function shape(plan, add) {
  if (!READBACKS.includes(plan.readback)) add('readback', 'readback', 'readback must be one of ' + READBACKS.join(', ') + ': how the intent was read before planning');
  if (!filled(plan.understood_as)) add('shape', 'understood_as', 'missing the "understood as" line the readback produced');
  const requirements = Array.isArray(plan.requirements) ? plan.requirements.filter(isObject) : [];
  if (!Array.isArray(plan.requirements) || !requirements.length || requirements.length !== plan.requirements.length) add('shape', 'requirements', 'requirements must be a non-empty list of objects');
  const steps = Array.isArray(plan.steps) ? plan.steps.filter(isObject) : [];
  if (!Array.isArray(plan.steps) || steps.length !== plan.steps.length) add('shape', 'steps', 'steps must be a list of objects');
  const seen = new Set();
  for (const r of requirements) {
    if (!filled(r.id) || seen.has(r.id)) add('shape', 'requirements', 'every requirement needs a unique id; found ' + JSON.stringify(r.id));
    seen.add(r.id);
    if (!filled(r.text)) add('shape', String(r.id), 'requirement has no text');
  }
  const ids = new Set();
  for (const s of steps) {
    const where = String(s.id);
    if (!filled(s.id) || ids.has(s.id)) add('shape', 'steps', 'every step needs a unique id; found ' + JSON.stringify(s.id));
    ids.add(s.id);
    if (!filled(s.target)) add('shape', where, 'missing target');
    if (!Array.isArray(s.predecessors) || !s.predecessors.every(filled)) add('shape', where, 'predecessors must be a list of step ids');
    for (const field of ['precondition', 'output', 'skippable', 'cost_owner']) if (!filled(s[field])) add('shape', where, 'missing ' + field);
    const types = typesOf(s);
    if (!types.length || !types.every((t) => TYPES.includes(t)) || new Set(types).size !== types.length || (Array.isArray(s.type) && types.length < 2)) add('shape', where, 'type must be one of ' + TYPES.join(', ') + ', or a list of two or more of them for a conditional step');
    if (!Array.isArray(s.serves) || !s.serves.every(filled)) add('shape', where, 'serves must be a list of requirement ids');
    if (typeof s.writes !== 'boolean') add('shape', where, 'writes must be true or false');
    if (s.vcs !== undefined && typeof s.vcs !== 'boolean') add('shape', where, 'vcs must be true or false');
    if (!LANES.includes(s.lane)) add('shape', where, 'lane must be one of ' + LANES.join(', '));
    if (s.members !== undefined && (!Array.isArray(s.members) || !s.members.every(filled))) add('shape', where, 'members must be a list of skill names');
    if (s.user_members !== undefined && (!Array.isArray(s.user_members) || !s.user_members.every((m) => (s.members || []).includes(m)))) add('shape', where, 'user_members must list members of the step that are user-only');
    if (s.added !== undefined && !(s.added in ADDED)) add('shape', where, 'added must be one of ' + Object.keys(ADDED).join(', '));
    if (s.judgment_only === true && s.writes === true) add('judgment', where, 'a delivered judgment is a verdict or a choice with no file, so it never writes');
  }
  return { requirements, steps };
}

function graph(steps, add) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const preds = (s) => (Array.isArray(s.predecessors) ? s.predecessors.filter((p) => byId.has(p) && p !== s.id) : []);
  const children = new Map(steps.map((s) => [s.id, []]));
  for (const s of steps) {
    for (const p of Array.isArray(s.predecessors) ? s.predecessors : []) {
      if (p === s.id) add('cycle', String(s.id), 'lists itself as a predecessor');
      else if (!byId.has(p)) add('shape', String(s.id), 'names an unknown predecessor ' + JSON.stringify(p));
      else children.get(p).push(s);
    }
  }
  const reach = (start, next) => {
    const found = new Set();
    const stack = [...next(start)];
    while (stack.length) {
      const s = stack.pop();
      if (found.has(s.id)) continue;
      found.add(s.id);
      stack.push(...next(s));
    }
    return found;
  };
  return {
    byId,
    preds,
    children,
    ancestors: (s) => reach(s, (x) => preds(x).map((p) => byId.get(p))),
    descendants: (s) => [...reach(s, (x) => children.get(x.id) || [])].map((id) => byId.get(id)),
  };
}

export function checkPlan(plan) {
  const problems = [];
  const add = (rule, where, message) => problems.push({ rule, where, message });
  if (!isObject(plan)) {
    add('shape', 'plan', 'the plan is not a JSON object');
    return problems;
  }
  if (plan.reject !== undefined && plan.reject !== null) {
    add('reject', 'reject', 'a cycle is reported to the human with the read and the cycle, never checked; do not call this script for it');
    return problems;
  }
  const { requirements, steps } = shape(plan, add);
  const g = graph(steps, add);

  // The readback is how the intent was read, never a planned action.
  for (const s of steps) if (s.target === 'readback') add('readback', String(s.id), 'readback\'s method is applied by the router in the reply that shows the plan, never invoked or listed as a plan step');

  const actions = steps.filter((s) => s.added === undefined);
  if (!actions.length) add('no-match', 'steps', 'a plan with no action is a no-match: report that the goal was not done and why, without a plan');
  else if (!actions.some((s) => s.lane === 'model' || s.lane === 'user')) add('no-match', 'steps', 'no installed skill serves any requirement, so this is a no-match even though the session could do the work; session steps only connect skill steps');
  if (plan.readback === 'single-named-step' && (requirements.length !== 1 || actions.length !== 1)) add('readback', 'readback', 'single-named-step holds only for one requirement served by one action');

  // No cycle: a depth-first walk over predecessors names the first loop it closes.
  const state = new Map();
  const path = [];
  const visit = (s) => {
    state.set(s.id, 'open');
    path.push(s.id);
    for (const p of g.preds(s)) {
      if (state.get(p) === 'open') add('cycle', String(s.id), 'the steps form a cycle; report it to the human, without this check, as ' + [...path.slice(path.indexOf(p)), p].join(' requires '));
      else if (!state.has(p)) visit(g.byId.get(p));
    }
    path.pop();
    state.set(s.id, 'done');
  };
  for (const s of steps) if (!state.has(s.id)) visit(s);

  // The list is the run order, so every step comes after its predecessors.
  steps.forEach((s, i) => {
    for (const p of g.preds(s)) if (steps.indexOf(g.byId.get(p)) > i) add('sequence', String(s.id), 'is listed before its predecessor ' + p + '; the list is the run order');
  });

  if (Array.isArray(plan.stop)) add('stop', 'stop', 'the plan names ' + plan.stop.length + ' stop conditions; give exactly one');
  else if (!filled(plan.stop)) add('stop', 'stop', 'missing the one observable stop condition');

  // Every requirement traces to a step or is recorded as unmet, and every step serves one.
  const reqIds = new Set(requirements.map((r) => r.id));
  for (const s of steps) {
    if (!Array.isArray(s.serves)) continue;
    for (const r of s.serves) if (!reqIds.has(r)) add('requirement', String(s.id), 'serves an unknown requirement ' + JSON.stringify(r));
    if (!s.serves.length) add('serves', String(s.id), 'serves no requirement; a step no requirement needs is cut');
  }
  for (const r of requirements) {
    const serving = actions.filter((s) => Array.isArray(s.serves) && s.serves.includes(r.id));
    if (!serving.length && !filled(r.unmet)) add('requirement', String(r.id), 'no action serves it and it is not recorded as unmet');
    else if (serving.length && serving.every((s) => only(s, 'skip')) && !filled(r.unmet)) add('requirement', String(r.id), 'every action serving it is a skip, so it is recorded as unmet with the reason');
    else if (filled(r.unmet) && serving.some((s) => !only(s, 'skip'))) add('requirement', String(r.id), 'is recorded as unmet while ' + serving.filter((s) => !only(s, 'skip')).map((s) => s.id).join(', ') + ' can still serve it');
  }

  // A closing sip still runs while any write before it in its stretch can run.
  const live = (sip) => covered(steps, sip).some((w) => runs(w) || can(w, 'user-handoff'));
  for (const s of steps) {
    const where = String(s.id);
    if (SELF.has(s.target)) add('self', where, 'targets ' + s.target + ', which would route back into this router');
    if (s.lane === 'user' && runs(s)) add('user-only', where, 'targets a user-only skill but can be run by the session; it is a user-handoff');
    if (Array.isArray(s.user_members) && s.user_members.length && s.lane !== 'user') add('user-only', where, 'holds the user-only member ' + s.user_members.join(', ') + ', so the whole step is user work on lane user');
    if (s.lane === 'missing' && !only(s, 'skip')) add('missing', where, 'targets a skill that is not installed, so it is a skip that stays visible');
    if (s.destructive === true && runs(s)) add('destructive', where, 'is destructive or irreversible, so the human does it as a user-handoff');
    if (can(s, 'session-step') && s.lane !== 'none') add('session', where, 'a session step is work no skill covers, so its lane is none');
    if (s.lane === 'none' && can(s, 'invoke-model-skill')) add('session', where, 'targets no skill, so it cannot be typed invoke-model-skill');
    if (filled(s.cost_owner) && TYPES.includes(typesOf(s)[0]) && COST[typesOf(s)[0]] !== s.cost_owner) add('cost', where, 'cost owner ' + JSON.stringify(s.cost_owner) + ' does not match its first type ' + typesOf(s)[0] + ', whose owner is ' + COST[typesOf(s)[0]]);
    if (can(s, 'skip') && !filled(s.reason)) add('skip', where, 'can be a skip but records no reason');
    if (can(s, 'user-handoff') && (!filled(s.handoff) || !filled(s.bring_back))) add('handoff', where, 'a user-handoff names what the human does (handoff) and what to bring back (bring_back)');
    if (s.added in ADDED && !ADDED[s.added].has(s.target) && s.lane !== 'model') add('added', where, 'stands in for ' + [...ADDED[s.added]].join(' or ') + ' but is not an installed model-invoked skill; with no reviewer installed, the missing check stays as the skip');
    // An added check reviews someone else's work: never output its own skill produced.
    if (s.added in ADDED) {
      const checked = s.added === 'sip' ? covered(steps, s) : [...g.ancestors(s)].map((id) => g.byId.get(id)).filter((a) => a.judgment_only === true);
      const own = checked.filter((c) => c.target === s.target).map((c) => c.id);
      if (own.length) add('added', where, 'checks ' + own.join(', ') + ', output its own skill ' + s.target + ' produced; an added check reviews another skill\'s work');
    }
    // The closing sip edits the changed docs in its cleanup pass, so it writes; the approval covers that write and no sip follows it.
    // A closing sip that is not installed is a plain skip with no members.
    if (s.added === 'sip' && s.target === 'sip' && !only(s, 'skip') && (!Array.isArray(s.members) || !s.members.length)) add('added', where, 'the closing sip lists as members the checks its own contract runs, so no call it makes is unshown');
    if (s.added === 'sip' && s.target === 'sip' && !only(s, 'skip') && s.writes !== true) add('added', where, 'the closing sip writes (its cleanup pass edits the changed docs), so its writes is true and the approval covers it');
    if (s.added !== undefined && !runs(s) && !only(s, 'skip')) add('added', where, 'an added check is run by the session, or skipped when its skill is missing');
    // A skipped step's dependents are skipped too, and their reason names the step they lost.
    // A missing added check leaves its output untasted but takes nothing from the steps after it.
    if (only(s, 'skip') && s.added === undefined) {
      for (const c of g.children.get(s.id) || []) {
        if (c.added === 'sip' && live(c)) continue;
        if (!only(c, 'skip')) add('skip', String(c.id), 'depends on the skipped step ' + where + ', so it is skipped too');
        else if (filled(c.reason) && !names(c.reason, s)) add('skip', String(c.id), 'is skipped after ' + where + ' but its reason does not name it; a dependent inherits the reason');
      }
    }
    // The closing sip lists its checks to show them; that reproduces no step.
    if (s.added === undefined && Array.isArray(s.members) && Array.isArray(s.serves)) {
      for (const t of steps) if (t !== s && s.members.includes(t.target) && t.added === undefined && Array.isArray(t.serves) && t.serves.some((r) => s.serves.includes(r))) add('pipeline', String(t.id), 'reproduces ' + t.target + ', a member of the pipeline step ' + where + ' serving the same requirement');
    }
  }

  // Stops split the run: a handoff ends a stretch, and its own writes open the next one. A stretch that writes closes with exactly one sip,
  // its last step, after every write it covers; a stretch with no write adds none.
  const stretches = [{ steps: [], opened: null }];
  for (const s of steps) {
    if (typesOf(s)[0] === 'user-handoff') stretches.push({ steps: [], opened: s });
    else stretches[stretches.length - 1].steps.push(s);
  }
  for (const stretch of stretches) {
    const writes = [...(stretch.opened && writer(stretch.opened) ? [stretch.opened] : []), ...stretch.steps.filter((s) => ['invoke-model-skill', 'session-step'].includes(typesOf(s)[0]) && writer(s))];
    const sips = stretch.steps.filter(closes);
    const end = stretch.steps[stretch.steps.length - 1];
    const where = end ? String(end.id) : String(stretch.opened?.id);
    if (!writes.length) {
      for (const s of sips) if (s.added === 'sip') add('sip', String(s.id), 'is an added sip in a stretch that writes nothing; cut it');
      continue;
    }
    if (sips.length !== 1) {
      add('sip', where, 'the stretch writing ' + writes.map((s) => s.id).join(', ') + ' needs exactly one closing sip, found ' + sips.length);
      continue;
    }
    const sip = sips[0];
    if (sip !== end) add('sip', String(sip.id), 'the closing sip is the last step before the stop, so nothing runs after it');
    const covered = g.ancestors(sip);
    const missed = writes.filter((s) => !covered.has(s.id));
    if (missed.length) add('sip', String(sip.id), 'does not follow ' + missed.map((s) => s.id).join(', ') + '; the closing sip covers every write since the last stop');
    const served = new Set(writes.flatMap((s) => (Array.isArray(s.serves) ? s.serves : [])));
    if (sip.added === 'sip' && Array.isArray(sip.serves) && sip.serves.some((r) => !served.has(r))) add('sip', String(sip.id), 'an added sip serves only the requirements of the writes it covers');
  }

  // A judgment the run delivers gets one outside read, unless the stretch's sip already tastes it; never both.
  const stretchOf = new Map();
  stretches.forEach((stretch, i) => stretch.steps.forEach((s) => stretchOf.set(s.id, i)));
  for (const s of steps) {
    if (s.added === 'outside-read') {
      const judged = [...g.ancestors(s)].map((id) => g.byId.get(id)).filter((a) => a.judgment_only === true);
      const served = new Set(judged.flatMap((a) => (Array.isArray(a.serves) ? a.serves : [])));
      if (!judged.length) add('outside', String(s.id), 'is an added outside read with no judgment-only step before it; cut it');
      else if (Array.isArray(s.serves) && s.serves.some((r) => !served.has(r))) add('outside', String(s.id), 'an added outside read serves only the requirements of the judgment it reads');
    }
    if (s.judgment_only !== true) continue;
    const reads = g.descendants(s).filter((d) => d.added === 'outside-read');
    // A sip tastes a judgment only when it comes after it in the same stretch.
    const stretchSteps = stretches[stretchOf.get(s.id)]?.steps || [];
    const sipped = stretchSteps.slice(stretchSteps.indexOf(s) + 1).some(closes);
    if (sipped && reads.length) add('outside', String(s.id), 'is tasted by its stretch\'s sip and also given an outside read; keep one');
    else if (!sipped && reads.length !== 1) add('outside', String(s.id), 'is a judgment the run delivers with no sip to taste it, so exactly one outside read (shower, factchk, mandela or an installed reviewer in its place) follows it');
  }
  return problems;
}

// A plan this skill shows is its own: foreign_plan marks only a report of a run another planner planned.
export function checkShown(plan) {
  const problems = checkPlan(plan);
  if (isObject(plan) && plan.foreign_plan !== undefined) problems.push({ rule: 'shape', where: 'foreign_plan', message: 'a plan this skill shows is its own; foreign_plan marks only a report of a run another planner planned' });
  return problems;
}

// A base is a revision git reads, never an option it would parse.
const revision = (base) => filled(base) && !base.trim().startsWith('-');

export function checkReport(plan, history) {
  // A re-encoded plan another planner built breaks this skill's plan rules without the run being at fault, so those come back as notes.
  const foreign = isObject(plan) && plan.foreign_plan !== undefined;
  const problems = checkPlan(plan).map((p) => (foreign && p.rule !== 'shape' ? { ...p, note: true } : p));
  if (foreign && !filled(plan.foreign_plan)) problems.push({ rule: 'shape', where: 'foreign_plan', message: 'foreign_plan names who built the plan the run followed' });
  if (!isObject(plan) || !Array.isArray(plan.steps) || !Array.isArray(plan.requirements) || (plan.reject !== undefined && plan.reject !== null)) return problems;
  const add = (rule, where, message) => problems.push({ rule, where, message });
  if (plan.base !== undefined && !revision(plan.base)) add('shape', 'base', 'base must name the commit HEAD named before the run\'s first step, as a revision and never an option');
  const steps = plan.steps.filter(isObject);
  const byId = new Map(steps.map((s) => [s.id, s]));
  const stopped = new Set(['waiting', 'handed-off', 'failed']);
  const started = steps.filter((s) => [...PASSED, 'failed', 'handed-off'].includes(s.outcome));
  // A closing sip still runs when any write in its stretch ran, so a write skipped at run time takes nothing from it.
  const coveredWriteRan = (sip) => covered(steps, sip).some((w) => PASSED.includes(w.outcome));
  for (const s of steps) {
    const where = String(s.id);
    if (!OUTCOMES.includes(s.outcome)) add('outcome', where, 'outcome must be one of ' + OUTCOMES.join(', '));
    else if (s.outcome !== 'waiting' && !filled(s.result)) add('outcome', where, 'outcome ' + s.outcome + ' records no result or reason');
    if (only(s, 'skip') && s.outcome !== 'skipped') add('outcome', where, 'is typed skip but its outcome is ' + s.outcome);
    if (!runs(s) && s.outcome === 'ran') add('outcome', where, 'only a skill step or a session step runs; a handoff whose result came back is returned');
    if (!runs(s) && s.outcome === 'unverified') add('outcome', where, 'only a skill step or a session step goes unverified; a handoff\'s result is the human\'s to bring back');
    if (!can(s, 'user-handoff') && ['returned', 'handed-off'].includes(s.outcome)) add('outcome', where, 'outcome ' + s.outcome + ' belongs to a user-handoff');
    if (PASSED.includes(s.outcome)) {
      for (const p of Array.isArray(s.predecessors) ? s.predecessors : []) if (stopped.has(byId.get(p)?.outcome)) add('order', where, 'ran after ' + p + ', where the run had stopped');
      // A dependent of a skip is skipped too, a rule of this skill's plans: a foreign plan's "after" need not mean "needs the output of".
      if (!(s.added === 'sip' && coveredWriteRan(s))) for (const p of Array.isArray(s.predecessors) ? s.predecessors : []) if (byId.get(p)?.outcome === 'skipped' && byId.get(p).added === undefined) problems.push({ rule: 'order', where, message: 'ran though its predecessor ' + p + ' was skipped; a dependent of a skip is skipped too', ...(foreign ? { note: true } : {}) });
    }
  }
  const stops = steps.filter((s) => s.outcome === 'handed-off' || s.outcome === 'failed');
  if (stops.length > 1) add('order', 'steps', 'the run stops at the first handoff or failure, but ' + stops.map((s) => s.id).join(', ') + ' all stopped it');
  // Nothing after the stop runs; a skip from a broken precondition is not a stop.
  if (stops.length) {
    const after = steps.slice(steps.indexOf(stops[0]) + 1).filter((s) => PASSED.includes(s.outcome));
    if (after.length) add('order', after.map((s) => s.id).join(', '), 'ran after the run stopped at ' + stops[0].id + '; every step after a stop waits');
  }

  // Nothing runs before the shown plan is approved when a step the session runs writes.
  // A commit or history rewrite (vcs) is no write for sip, but a run step that makes one needs approval like a write.
  const writesRun = steps.some((s) => runs(s) && (s.writes === true || s.vcs === true));
  if (!APPROVALS.includes(plan.approval)) add('approval', 'approval', 'approval must be one of ' + APPROVALS.join(', '));
  else if (plan.approval === 'not-needed' && writesRun) add('approval', 'approval', 'a step the session runs writes, so the shown plan needs approval');
  else if (['order-only', 'pending'].includes(plan.approval) && started.length) add('approval', 'approval', 'approval is ' + plan.approval + ', so nothing runs, but ' + started.map((s) => s.id).join(', ') + ' started');

  for (const r of plan.requirements.filter(isObject)) {
    const where = String(r.id);
    const serving = steps.filter((s) => s.added === undefined && Array.isArray(s.serves) && s.serves.includes(r.id));
    if (!STATUSES.includes(r.status)) add('status', where, 'status must be one of ' + STATUSES.join(', '));
    else if (['skipped', 'unmet', 'unverified'].includes(r.status) && !filled(r.reason)) add('status', where, r.status + ' records no reason');
    else if (r.status === 'served' && !(serving.some((s) => ['ran', 'returned'].includes(s.outcome)) && serving.every((s) => ['ran', 'returned', 'skipped'].includes(s.outcome)))) add('status', where, 'is served only when an action serving it ran and none of them is still open');
    else if (r.status === 'unverified' && !(serving.some((s) => s.outcome === 'unverified') && serving.every((s) => [...PASSED, 'skipped'].includes(s.outcome)))) add('status', where, 'is unverified only when an action serving it is unverified and none of them is still open');
    else if (r.status === 'handed-off' && !serving.some((s) => s.outcome === 'handed-off')) add('status', where, 'is handed off but no action serving it is the handoff the run stopped at');
    else if (r.status === 'waiting' && !(serving.some((s) => s.outcome === 'waiting') && !serving.some((s) => s.outcome === 'handed-off'))) add('status', where, 'is waiting only when an action serving it waits behind the stop and none is the handoff itself');
  }
  if (typeof plan.stop_reached !== 'boolean') add('stop-reached', 'stop_reached', 'stop_reached must be true or false');
  else if (plan.stop_reached) {
    const open = steps.filter((s) => stopped.has(s.outcome) || s.outcome === 'unverified').map((s) => s.id);
    const unserved = plan.requirements.filter((r) => isObject(r) && !['served', 'skipped'].includes(r.status)).map((r) => r.id);
    if (open.length || unserved.length) add('stop-reached', 'stop_reached', 'the stop condition is claimed reached while ' + [...open, ...unserved].join(', ') + ' is still open');
  }
  // With a base and no record, the history's commits are held against the steps that commit, though not their order.
  if (Array.isArray(history)) {
    const committing = steps.filter((s) => s.vcs === true && PASSED.includes(s.outcome));
    if (history.length && !committing.length) add('commit', 'base', 'the version history holds ' + history.length + ' commit(s) after the base, but no step that commits ran');
    if (!history.length) for (const s of committing) add('commit', s.id, 'is reported ' + s.outcome + ' and commits, but the version history holds no commit after the base');
  }
  return problems;
}

// What a holds that b does not, each element counted as often as it occurs.
const minus = (a, b) => {
  const left = [...b];
  return a.filter((x) => {
    const i = left.indexOf(x);
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
};

// The record holds the session's calls: a skill step that ran or failed made one, and a handoff is the human's act, never in it.
const called = (s) => s.lane === 'model' && ['ran', 'failed'].includes(s.outcome);
const label = (s) => s.id + ' (' + s.target + ')';

export function checkRun(plan, history) {
  const problems = checkReport(plan);
  if (!isObject(plan) || !Array.isArray(plan.steps) || !Array.isArray(plan.requirements) || (plan.reject !== undefined && plan.reject !== null)) return problems;
  const add = (rule, where, message) => problems.push({ rule, where, message });
  const record = plan.record;
  const event = (e) => isObject(e) && Object.keys(e).length === 1 && EVENTS.includes(Object.keys(e)[0]) && filled(Object.values(e)[0]);
  if (!Array.isArray(record) || !record.every(event)) {
    add('shape', 'record', 'record must list the run\'s events in the order they happened, each {"skill": name}, {"write": path} or {"commit": subject}');
    return problems;
  }
  const steps = plan.steps.filter(isObject);
  const g = graph(steps, () => {});
  // Align the record's calls with the steps that call, in the shown order, at the least cost: a step's own call costs 0 and a call of
  // another skill in its place 3; a step with no call costs 2, and so does a call no step takes, except the router's own
  // (a forward or a resume) and a member's call after its pipeline's or sip's.
  // Another skill costs less than a missing call plus a stray one, and two swapped calls cost less as a missing and a late call.
  const seq = steps.filter(called);
  const calls = record.map((e, i) => i).filter((i) => filled(record[i].skill));
  const skill = (k) => record[calls[k]].skill;
  const own = (k, j) => SELF.has(skill(k)) || (j > 0 && (seq[j - 1].members || []).includes(skill(k)));
  const cost = Array.from({ length: calls.length + 1 }, () => Array(seq.length + 1).fill(Infinity));
  const move = cost.map((row) => row.map(() => null));
  cost[0][0] = 0;
  for (let k = 0; k <= calls.length; k++) {
    for (let j = 0; j <= seq.length; j++) {
      const relax = (k2, j2, price, op) => {
        if (cost[k][j] + price < cost[k2][j2]) [cost[k2][j2], move[k2][j2]] = [cost[k][j] + price, op];
      };
      if (k < calls.length && j < seq.length) relax(k + 1, j + 1, skill(k) === seq[j].target ? 0 : 3, 'pair');
      if (j < seq.length) relax(k, j + 1, 2, 'step');
      if (k < calls.length) relax(k + 1, j, own(k, j) ? 0 : 2, 'call');
    }
  }
  const callAt = new Map();
  const missed = [];
  const loose = [];
  for (let k = calls.length, j = seq.length; k || j; ) {
    const op = move[k][j];
    if (op === 'pair') {
      k--;
      j--;
      callAt.set(seq[j].id, calls[k]);
      if (skill(k) !== seq[j].target) add('assigned', seq[j].id, 'was assigned ' + seq[j].target + ', but its place in the record holds a call of ' + skill(k));
    } else if (op === 'step') {
      j--;
      missed.unshift(seq[j]);
    } else {
      k--;
      if (!own(k, j)) loose.unshift(calls[k]);
    }
  }
  // A step with no call in its place whose skill was called elsewhere ran out of the shown order.
  const late = new Map();
  for (const s of missed) {
    const i = loose.find((x) => record[x].skill === s.target);
    if (i === undefined) {
      add('unrecorded', s.id, 'is reported ' + s.outcome + ', but the record shows no call of ' + s.target);
      continue;
    }
    late.set(s, i);
    callAt.set(s.id, i);
    loose.splice(loose.indexOf(i), 1);
  }
  const listed = steps.filter((s) => callAt.has(s.id));
  const before = (i) => listed.filter((s) => callAt.get(s.id) < i).sort((a, b) => callAt.get(a.id) - callAt.get(b.id)).pop();
  const when = (i) => (before(i) ? 'after the call of ' + label(before(i)) : 'before the first call');
  for (const [s, i] of late) {
    const early = listed.find((t) => steps.indexOf(t) > steps.indexOf(s) && callAt.get(t.id) < i);
    if (!early) add('run-order', s.id, 'was called ' + when(i) + ', out of the shown order');
    else add('run-order', early.id, g.ancestors(early).has(s.id) ? 'was called before its predecessor ' + label(s) : 'was called before ' + label(s) + ', which the shown order runs first');
  }
  for (const i of loose) {
    const lost = steps.find((s) => s.target === record[i].skill && !called(s) && s.outcome !== undefined);
    if (lost) add('not-run', lost.id, 'is reported ' + lost.outcome + ', but the record shows a call of ' + lost.target + ' ' + when(i));
    else add('unplanned', 'record', 'a call of ' + record[i].skill + ' ' + when(i) + ' that no step of the shown plan, nor a member of the step called before it, accounts for');
  }

  // The steps running at an event: the step whose call came last before it, and the steps listed after it that make no call.
  const running = (i) => {
    const s = before(i);
    const rest = steps.slice(s ? steps.indexOf(s) + 1 : 0);
    const end = rest.findIndex((t) => callAt.has(t.id));
    return [...(s ? [s] : []), ...(end < 0 ? rest : rest.slice(0, end))];
  };
  const done = (s) => [...PASSED, 'failed'].includes(s.outcome);
  record.forEach((e, i) => {
    if (filled(e.write) && !running(i).some((s) => s.writes === true && done(s))) add('write', 'record', e.write + ' was written ' + when(i) + ', while no step that writes was running');
    if (filled(e.commit) && !running(i).some((s) => s.vcs === true && done(s))) add('commit', 'record', 'the commit ' + JSON.stringify(e.commit) + ' was made ' + when(i) + ', while no step that commits was running');
  });
  for (const s of steps.filter((t) => t.vcs === true && ['ran', 'returned'].includes(t.outcome))) {
    if (!record.some((e, i) => filled(e.commit) && running(i).includes(s))) add('commit', s.id, 'is reported ' + s.outcome + ' and commits, but the record shows no commit while it ran');
  }
  // With a base, the record's commits are the version history's after it, read by git rather than typed: the record only places them.
  if (Array.isArray(history)) {
    const typed = record.filter((e) => filled(e.commit)).map((e) => e.commit);
    const lacks = minus(history, typed);
    const extra = minus(typed, history);
    for (const c of lacks) add('history', 'record', 'the version history holds the commit ' + JSON.stringify(c) + ' after the base, but the record lacks it');
    for (const c of extra) add('history', 'record', 'the record holds the commit ' + JSON.stringify(c) + ', which the version history after the base does not');
    if (!lacks.length && !extra.length && typed.some((c, i) => c !== history[i])) add('history', 'record', 'the record holds the commits in another order than the version history, which runs ' + history.map((c) => JSON.stringify(c)).join(', '));
  }
  return problems;
}

// The subjects of the commits after base up to HEAD, oldest first, read with git in the repository named, or the working directory.
export function readHistory(base, repo) {
  const where = repo === undefined ? process.cwd() : resolve(repo);
  const run = spawnSync('git', [...(repo === undefined ? [] : ['-C', repo]), 'log', '--reverse', '--format=%s', base + '..HEAD'], { encoding: 'utf8' });
  if (run.error || run.status !== 0) throw new InputError('cannot read the version history after base ' + base + ' in ' + where + ': ' + (run.error ? run.error.message : run.stderr.trim()) + '\nrun the check in the repository the run changed, or name it with --repo <repository>');
  return run.stdout.split(/\r?\n/).filter((line) => line !== '');
}

// A shell that pipes text as UTF-8 may lead it with a byte-order mark, which JSON.parse rejects; the plan is the text after it.
export function parse(raw) {
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new InputError('stdin is not valid JSON: ' + error.message);
  }
}

export function format(problems, plan, mode = 'plan', history) {
  const read = Array.isArray(history) ? 'read ' + history.length + ' commit(s) from the version history after the base' : '';
  const faults = problems.filter((p) => !p.note);
  const notes = problems.filter((p) => p.note);
  const set = notes.length ? [plan.foreign_plan + ' built the plan this run followed; ' + notes.length + ' ' + NOTE + ':', ...notes.map((p) => '  note ' + p.rule + ' ' + p.where + ': ' + p.message)] : [];
  if (!faults.length) return [mode + ' holds: ' + plan.steps.length + ' step(s), ' + plan.requirements.length + ' requirement(s)' + (mode === 'record' ? ', ' + plan.record.length + ' event(s)' : '') + (read ? ', ' + read : ''), ...set].join('\n');
  return [...faults.map((p) => p.rule + ' ' + p.where + ': ' + p.message), ...(read ? [read] : []), ...set, 'FAIL: ' + faults.length + ' problem(s)'].join('\n');
}

export function main(argv, stdin, interactive = false, log = readHistory) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { report: { type: 'boolean' }, record: { type: 'boolean' }, repo: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } } }));
  } catch (error) {
    if (typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS')) {
      console.error(error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  if (values.help) {
    console.log(USAGE + '\n\nRules (rule: what it fails):\n' + RULES.map(([rule, text]) => '  ' + rule + ': ' + text).join('\n') + '\n\nA report with foreign_plan gets every plan rule but shape, and order\'s skipped predecessor, back as ' + NOTE + '.\n\nLeft to judgment (--record decides none of these):\n' + LEFT.map((text) => '  ' + text).join('\n'));
    return 0;
  }
  if (positionals.length > 1 || (positionals.length === 1 && positionals[0] !== '-')) {
    console.error('the plan is read from stdin only; pass - or nothing\n' + USAGE);
    return 2;
  }
  // A terminal or an empty pipe carries no plan, so the check ends at once rather than wait for input.
  if (interactive) {
    console.error('plan: no plan on stdin; pipe the plan JSON in\n' + USAGE);
    return 2;
  }
  // A record is read against the report it is the run of, so --record checks the report too.
  const mode = values.record ? 'record' : values.report ? 'report' : 'plan';
  let plan;
  let history;
  try {
    const raw = stdin();
    if (!raw.trim()) throw new InputError('no plan on stdin; pipe the plan JSON in');
    plan = parse(raw);
    const based = mode !== 'plan' && isObject(plan) && revision(plan.base);
    // --repo with nothing to read would leave the history unchecked while looking aimed at it.
    if (values.repo !== undefined && !based) throw new InputError('--repo names the repository a report\'s base is read in, but this check has no base to read');
    // A report with a base has its commits read from the version history; one git cannot read is no check, never a pass.
    if (based) history = log(plan.base, values.repo);
  } catch (error) {
    if (error instanceof InputError) {
      console.error('plan: ' + error.message + '\n' + USAGE);
      return 2;
    }
    throw error;
  }
  const problems = { plan: checkShown, report: checkReport, record: checkRun }[mode](plan, history);
  const faults = problems.filter((p) => !p.note);
  const notes = problems.filter((p) => p.note).map(({ note, ...p }) => p);
  console.log(values.json ? JSON.stringify({ ok: !faults.length, problems: faults, ...(notes.length ? { notes } : {}) }) : format(problems, plan, mode, history));
  return faults.length ? 1 : 0;
}

// An installed skill is often a link to its source folder; Node resolves import.meta.url through the link while argv keeps
// the link path, so both sides are compared as real paths or a call through the link exits 0 having done nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main(process.argv.slice(2), () => readFileSync(0, 'utf8'), process.stdin.isTTY === true);

