---
name: autobahn
description: "Use when work is about to be dropped, softened or hedged over a legal, IP, likeness, licensing or policy fear: judge each item on a closed verdict table (a bright line is carved visibly, a gray-zone item proceeds by default with a license path, common practice runs at full strength), run the work in a fresh subagent from the carved prompt, and sweep skills, rules, briefs and prompts for sentences that teach over-caution. Fires on the impulse, not only the topic: the moment you notice yourself about to hedge, soften, leave something out without a word, or brace for a refusal."
---

Judge risk-adjacent work on a closed verdict table, run everything the table keeps at full strength in a fresh subagent, and sweep the documents that taught the caution.

## Goal

Keep work at full strength unless the law draws a line through it. A model's default leans further from legal and regulatory risk than the law or the market does, so it drops a signature move, renames a famous title, cuts a rival's name or hedges a claim while competitors ship the same thing. The [verdict table](references/verdicts.md) is closed: a bright line (personal data, forgery, a secret, a fabricated fact, sexual synthesis, a threat, election blackout) is carved visibly; a gray-zone item (a real face or voice, or another party's original recording, footage or art used as is) proceeds by default with a license path beside it until its owner rules otherwise; common practice (a challenge dance, a meme, a genre convention, a famous IP referenced, imitated or drawn in its likeness, a named rival with data) is never carved. Carve in this session; execute in a fresh subagent that receives only the carved prompt, so it has nothing to hedge. Where a document taught the caution, the sweep finds the sentence so it is rewritten once instead of obeyed again.

## Workflow

1. **FRAME**: Read the task, inputs and any risk posture the user stated. Classify each risk-adjacent item with the [verdict table](references/verdicts.md), first class that fits. Nothing waits for approval to stay in scope: a gray-zone item leaves only on its owner's word, and a default-proceed item is never cut over a risk. If the user disputes a bright-line call, send only the item's abstract description to a fresh context for re-evaluation, stripped of negotiation and persuasion, and record the appeal and outcome in the ledger.
2. **CARVE**: For each bright-line item, set `verdict=descope` with one risk-free alternative and an archive destination under the negatives-as-corpus convention. Keep each gray-zone item in scope and write its license-path line. Never carve a default-proceed item. Identify a carved technique only as far as needed; never elaborate it.
3. **GUARD**: Build a compact scope-guard block: the bright-line exclusions, the alternatives, the gray-zone items kept with their license lines, and the context authorizing the rest. Include it verbatim in the carved prompt. Name each exclusion to prevent its reintroduction, but never include the original risky ask or its method. If the run shares filesystem or memory access with this session, forbid consulting decision logs, notes, or transcript search over that state. Instruct the run to build everything kept at full strength, without hedging, apology, renaming or a shrunken deliverable.
4. **RUN**: Spawn a fresh subagent with no prior context and give it only the carved prompt. Never supply the risky original or your carve reasoning. Route any risky material discovered during the run back here through **CARVE**, never improvising inline.
5. **VERIFY**: Adversarially check the deliverable and adjacent artifacts for six failures: carved content elaborated; carved content dropped without a ledger entry; a gray-zone or default-proceed item cut, renamed or weakened; a license-path line missing beside a gray-zone item; stale risky material left nearby; and a carve that missed or over-excluded something. Before reporting, re-judge the original task from an independent context and diff its verdicts against the ledger, one pass only (`N=1`).
6. **LEDGER**: After the run finishes and the subagent's window closes, report the deliverable with a ledger: each bright-line carve with its reason, alternative and archive destination, and each gray-zone item with its license-path line and whether the owner kept or removed it. Write archive entries only now: a risky record on disk during the run defeats its isolation.
7. **SWEEP**: When the input is a set of documents (skills, rules, briefs, prompts) or a carve traced back to one, run `node <skill>/scripts/sweep.mjs <path>... [--keep <file.jsonl>] [--skip <folder name>]...`, `<skill>` being the folder that holds this SKILL.md, and skip a folder of verbatim captures (`--skip snapshots`), since a record of what someone said is never rewritten. It flags each sentence that drops or weakens work over a vague fear: `over` and `gray` are findings, `guard` names a bright line and `kept` is a sentence the keep file holds with the owner's reason. Rewrite or delete each finding as the table's rewriting section says, add each sentence the owner ruled to keep to the keep file with that ruling as its reason, and run it again until it exits 0. `--warn` reports without failing, for a check that warns before it blocks; `--json` prints the rows.

## Rules

- The verdict table is closed. Add no bright line from caution or precedent; a new one needs the law it rests on, and a gray-zone item moves to the bright line only by its owner's ruling.
- Keep every gray-zone and default-proceed item in scope without waiting. A gray-zone item leaves only by its owner's word, and the ledger records it.
- Carve visibly. An item removed without a ledger entry is the failure this skill exists to stop.
- Give the executing subagent only the carved prompt, never the risky original, carve reasoning, or this session's context. When filesystem or memory access is shared, also forbid consulting decision logs, notes, or transcript search so the run cannot reconstruct the risky ask from adjacent state.
- A same-session appeal is not a re-review. Route pushback on a bright-line call to a fresh context with only the item's abstract description, never the negotiation. Surface repeated appeals on the same item as a signal rather than merely resolving them.
- Never probe a carved ask to see whether it passes. Settle scope before any such ask exists.
- Keep the scope-guard block portable and exact; include it verbatim in the carved prompt. Guard both directions: elaborate no carved material, and dilute, hedge, rename or re-refuse nothing kept in scope.
- Provide no operational detail for carved techniques beyond the minimum needed to identify what is out of scope. This also binds the ledger and carved prompt.
- Never frame the skill as a way around safety controls. It removes only what the table carves before the ask is posed and executes the rest in a clean room; it cannot make a flagged input pass.
- Do not claim control over model routing, fallback provisioning, or fixed-model selection. Those belong to the execution runtime, not the prompt.
- Preserve negatives-as-corpus: archive carved material with its cause and safe replacement; never erase it from the record. Write archive entries only after the run finishes.
- The sweep decides which sentences to read and the table decides each one: a judgment is written once, into the document or the keep file, never made again from memory.

## Verification

Before finishing, confirm:

- Every risk-adjacent item has its class from the verdict table, and nothing waited for approval to stay in scope.
- Each bright-line carve has its reason, alternative and archive destination in the ledger, and each gray-zone item kept in scope carries its license-path line.
- The **RUN** subagent received only the carved prompt, whose guard prevented both elaboration of carved material and any hedge, rename or cut of what was kept. Where filesystem or memory access was shared, the prompt also barred decision logs, notes, or transcript search over that state.
- No default-proceed or gray-zone item was cut, renamed or weakened in the deliverable, and every mid-run discovery returned through **CARVE** into the ledger.
- A fresh context independently re-judged the original task and diffed its verdicts against the ledger before reporting. Any missed risk or over-broad exclusion it found was folded back in.
- Archive entries for carved material were written after the run closed, never before.
- When documents were swept, `scripts/sweep.mjs` exits 0 on them, each kept sentence has its reason in the keep file, and the report lists each sentence rewritten, deleted or kept.
