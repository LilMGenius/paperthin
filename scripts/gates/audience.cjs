'use strict';
// Reuse re0-readme's local audit without copying its rules or requiring a host login.
const { audit, InputError } = require('../../skills/breadth/re0-readme/scripts/audit.mjs');
const { problem } = require('./repo.cjs');

function check(root) {
  try {
    const { readme, agents, manifests, llms, agentsMissing } = audit(root, { kind: 'skills' });
    const problems = [readme, agents, manifests, llms].flatMap(({ file, hits }) =>
      hits.filter((hit) => hit.failing).map((hit) => problem(hit.file ?? file, hit.line, hit.id + ': ' + hit.why + ': ' + hit.text)));
    if (agentsMissing) problems.push(problem('AGENTS.md', 0, 'missing or not a readable agent guide'));
    return problems;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return [problem('scripts/gates/audience.cjs', 0, 'audit input: ' + error.message)];
  }
}

module.exports = { check };
