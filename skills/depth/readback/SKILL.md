---
name: readback
description: "Verify the model's understanding of a user's instruction before substantial work starts, and leave that read as an 'understood as' record the finished work can be checked against. Use when a request is long, bundled, high-stakes, hard to undo, or has ambiguous scope or referents such as this, that, it, the other one, whatever is cleaner, or whichever order makes sense. Restate internally, numbering every ask and limit of a bundled request so none is dropped, cross-check against available context, proceed without asking when resolved, surface only a genuine surviving fork, and leave the fork open rather than guess when no answer can come."
---

Restate an instruction in your own words and check it against context before work starts on it.

## Goal

Catch a misread instruction before work starts on the wrong target. A bundled instruction read as fewer asks than it holds is misread too: the work finishes the asks the read kept and reports done. The requester's intended meaning is checked against the current message, the session history, project memory, files on disk, and established conventions. When that context settles the read, the work proceeds with no question; when two readings survive, the requester gets one specific question about the choice. Substantial work leaves the read behind as a record a later reader can check the work against.

## Workflow

1. Recognize the signal: a long or multi-part instruction, ambiguous scope or referents, deliberately flexible wording, or substantial work. Work is substantial when it follows a plan, changes more than one file, is hard to undo, or will be checked by someone who was not there; step 5 and the Verification use this same test. With no signal, stop here.
2. Restate the instruction to yourself in your own words. Copying the user's words does not count as understanding. Restate a bundled instruction (more than one ask or limit) as numbered lines, one per thing the requester asked for, in their order. An ask made in passing, an ask meant for later and an option the requester left open each take their own line, and an open option's line states the condition the requester attached to it. A limit counts the same way (do not touch this, not before that date, keep that intact): it takes its own line, because work can finish every ask and still break it.
3. Check that restatement against the available context (the message, session history, project memory, files on disk, and conventions the Goal names) for contradictions, missing antecedents, or readings the context cannot settle. A fork is two or more readings that would produce different work (a different target, deliverable, scope or order) where building the wrong one wastes real work or cannot be undone. A choice the requester left to you (whatever is cleaner, whichever order makes sense) is no fork, and neither is a detail the request leaves unstated that you can settle yourself, by reading the work's own files or by picking a default that is cheap to change later: make the choice and state it on its line.
4. A line is confirmed when the context, a choice step 3 leaves to you, or the requester's answer settles it. If the context settles every line, proceed without asking anything. Do not ask the requester to confirm what the context already answered.
5. Before substantial work starts, record the read durably, so a later reader can check the work against it: one line beginning `understood as: ` that states the read, followed for a bundled instruction by its numbered lines, one per line, so the check covers each ask and limit rather than a summary that merged the small ones away. A confirmed line carries no marker; a line still waiting on a fork is written as `open:` with the question step 6 asks, never as a guess, and loses the marker when the answer arrives. Keep the record in the plan or task file the work already has; when the asks will outlive this session (the work spans sessions, people or days), that file is the project's task ledger: each numbered line becomes a line of it, every unit of work opened for the asks names the line it serves, and a line no unit serves stays listed as open, so a dropped ask shows in the ledger itself. With no such file, open the reply that starts the work with the record, and when a pull request or commit delivers the work, carry it into the pull request body, or into the commit message where the project's commit form allows it. A pass that asked nothing writes the record too; work that is not substantial gets none.
6. If a fork survives, ask one specific clarifying question that is tied to your restated understanding and names the choice, never a vague "does this look right?". In the message to the requester, put it ahead of any record, in plain words the requester can answer in one line. The requester decides. Until the answer comes, write nothing the answer could change: the lines the fork touches stay unstarted, and the lines it leaves alone go ahead. With several forks, ask the highest-stakes one first and the next after its answer.
7. When no answer can come (the run is unattended, or the requester cannot be reached before the work must be handed over), the fork still stays open. Do the lines it leaves alone, leave its lines unstarted, and put its question in the record and in the hand-over report, so the requester finds it waiting rather than finding a guess already built. A hand-over nobody can answer during the run lists every fork still open, highest stakes first.

## Rules

- A paraphrase shows a model of the request was built; a verbatim repeat shows little.
- Asking about a request that context resolves, or that is unambiguous, is a defect; proceed without asking.
- Surface one fork at a time while the requester can answer, highest stakes first, never a checklist of ambiguities.
- Never silently resolve a fork, even when no answer can come.
- Whether a claim inside the request is true (that a library is heavy, that a date falls on a weekend) is not settled here: readback settles what the requester meant, and checking the claim against the world is `factchk`'s job.

## Verification

Confirm before the work starts, and again before it is reported done:

- For substantial work, the record exists in the plan or task file, or opens the reply that started the work; its first line begins `understood as: `; and a pull request that delivered the work carries it in its body, or the commit does where the project's commit form allows it.
- When the asks outlive the session, every numbered line is a line of the project's task ledger, each unit opened for them names the line it serves, and a line no unit serves is listed as open.
- Ticking the request against the record's numbered lines leaves no ask or limit unmatched, in the requester's order, including asks made in passing, asks meant for later, and open options with their conditions.
- No numbered line repeats a sentence of the request word for word; names, paths and values in it stay exact.
- Each question sent names the choice it settles, nothing in the message, history, project memory, files or conventions answers it, and while the requester could answer, no second question went out before the first was answered.
- Nothing an open fork's answer could change was written before the answer; a fork no answer reached is an `open:` line with its question in the record and in the hand-over report.
- Work that is not substantial has no record.
