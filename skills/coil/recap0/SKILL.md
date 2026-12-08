---
name: recap0
description: "Rebuild the human's lost context on a project from live state when they return after a gap or can no longer follow what changed or what a term means. In plain language it says what needs them, what changed, and what new words mean. Also use when they ask what happened, or before they decide what to do next on a stale mental model. Read-only: it briefs, it does not act."
---

Brief a human who lost track of a project on where it stands now, from what its files say.

## Goal

Restore the human's understanding before the next move is decided. Long agent cycles coin words, rename files, run experiments and make decisions faster than the human can follow, so the output is a briefing that someone with no retained context can act on, and the next decision rests on current facts.

## Workflow

1. **Read live state only**: recent file modification times, version-control history and diffs, plan and state docs, re0-memo notes (the measured lessons a finished cycle leaves) and task boards. Never brief from conversation memory alone; memory is what drifted.
2. **Anchor on the human's last touch**: their last message, judgment or commit. A commit under their name is theirs only when nothing marks it agent-made (an agent trailer, branch or session record); when the history cannot tell their commits from an agent's, take the point from another record, such as a message, a handoff or a review. Cover what changed after that point and leave earlier material out as already known. A question still waiting on the human stays under Needs you, however old it is. When no record shows that point, take a window (since the last release, say) and name it at the top of the briefing as assumed; ask the human for the point instead only when they are present and the window would change what needs them.
3. **Read the goal when asked against one.** When the human asks where the work stands against a goal (a thread goal, an objective in the plan, an OKR file), read that goal too. Take each item's standing from the record that measured it, such as the latest re0-memo, and carry the date that record measured it, so an old measurement reads as old. When the measured thing changed after that date, the line says the figure predates the change. An item no record measures is reported as not measured, never estimated.
4. **Compose in decision order, not chronological order**, in these sections, leaving out any but Needs you that has nothing to say:
   - **Needs you**: decisions, judgments or inputs only the human can give, each actionable without opening another file. When nothing waits on the human, one line says so.
   - **Changed while you were away**: outcomes, not process (a replaced scoring rule, not "ran three analysis passes").
   - **Against the goal**, only when step 3 applied: one line per goal item with its standing and the record behind it, gaps first.
   - **New words**: every term coined or repurposed since the human's last touch, one line each, with where it lives. Skip terms the human already used themselves in that sense.
5. **Write every line for a reader who was not there.**
   - Explain each project-specific term in plain language inline on its first use, even when New words also lists it, unless the human already used it in that sense. Take the meaning from the record that defines the term, and mark it unknown when none does.
   - Name a thing by what it is. A label coined only inside the run (a branch nickname, a phase or criterion id) gives way to what it stands for, or is marked unknown when no artifact says.
   - A decision put to the human names where each option lands: the file or system it would change, or that it changes nothing.
   - An item about work the human did not ask for opens with how it came up: the step that found it, what was found, and why it reaches past what they asked. Without that it reads as invented scope.
6. **Fit one screen.** The default briefing is one screen, about 25 lines or fewer, and ends with an offer to expand each section, rather than expanding everything. Each source goes compactly at the end of its line, as a path or a short commit id, so a traceable briefing still fits. A question about one term or one event takes that answer alone, sourced the same way.

## Rules

- Every claim traces to a file, commit or artifact the human can open. No "as we discussed".
- Read-only on the project: brief; never fix, rename or decide.
- Reply in the language of the human's own last message; a handoff summary, compaction checkpoint, hook output or tool text is not the human writing, even when it is the most recent text in the session. Paths, identifiers and coined terms stay as the files write them.
- Outcome voice, not journey voice. Narrating the agent's own process is self-report, not briefing.
- Silence the settled: a closed decision or a healthy metric gets one line or none.
- Honest completeness: "done" means verified done, "moved" is not "reconciled", and the briefing says which each item is.

## Verification

Before finishing:

1. Cold-read the briefing: no sentence needs pre-gap memory to parse, and every project-specific term the human has not used in that sense is glossed.
2. Each Needs you item is actionable without opening another file.
3. Every claim names a checkable source (file, commit, artifact path), and every goal item's standing names the record that measured it, with its date, or says it is not measured.
4. It fits on one screen (about 25 lines), with expansion offered rather than delivered.
