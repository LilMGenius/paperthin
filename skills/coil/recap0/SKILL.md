---
name: recap0
description: "Rebuild the human's lost context on a project from live state, in plain language: what needs them, what changed, what new words mean. Use when the human returns after a gap, says they can no longer follow the project, asks what happened or what a term means, or before deciding what to do next when their mental model is stale. Read-only: it briefs, it does not act."
---

Brief a human who lost track of a project on where it stands now, from what its files say.

## Goal

Restore the human's understanding before the next move is decided. Long agent cycles coin words, rename files, run experiments and make decisions faster than the human can follow, so the output is a briefing that someone with no retained context can act on, and the next decision rests on current facts.

## Workflow

1. **Read live state only**: recent file modification times, version-control history and diffs, plan and state docs, re0-memo notes (the measured lessons a finished cycle leaves) and task boards. Never brief from conversation memory alone; memory is what drifted.
2. **Anchor on the human's last touch**: their last message, judgment or commit. Cover what changed after that point and leave earlier material out as already known. A question still waiting on the human stays under Needs you, however old it is. When no record shows that point, ask the human for it, or take a window and name it at the top of the briefing.
3. **Read the goal when asked against one.** When the human asks where the work stands against a goal (a thread goal, an objective in the plan, an OKR file), read that goal too. Take each item's standing from the record that measured it, such as the latest re0-memo, and carry the date that record measured it, so an old measurement reads as old. An item no record measures is reported as not measured, never estimated.
4. **Compose in decision order, not chronological order**, in these sections:
   - **Needs you**: decisions, judgments or inputs only the human can give, each actionable without opening another file.
   - **Changed while you were away**: outcomes, not process (a replaced scoring rule, not "ran three analysis passes").
   - **Against the goal**, only when step 3 applied: one line per goal item with its standing and the record behind it, gaps first.
   - **New words**: every term coined or repurposed since the human's last touch, one line each, with where it lives. Skip terms the human already used themselves.
5. **Write every line for a reader who was not there.**
   - Explain each project-specific term in plain language inline on its first use, even when New words also lists it.
   - Name a thing by what it is. A label coined only inside the run (a branch nickname, a phase or criterion id) gives way to what it stands for, or is marked unknown when no artifact says.
   - A decision put to the human names where each option lands: the file or system it would change, or that it changes nothing.
   - An item about work the human did not ask for opens with how it came up: the step that found it, what was found, and why it reaches past what they asked. Without that it reads as invented scope.
6. **Fit one screen.** The default briefing is one screen or less and ends with an offer to expand each section, rather than expanding everything. A question about one term or one event takes that answer alone, sourced the same way.

## Rules

- Every claim traces to a file, commit or artifact the human can open. No "as we discussed".
- Read-only on the project: brief; never fix, rename or decide.
- The ask comes first. A briefing that buries the one question needing the human is a log.
- Outcome voice, not journey voice. Narrating the agent's own process is self-report, not briefing.
- Silence the settled: a closed decision or a healthy metric gets one line or none.
- Honest completeness: "done" means verified done, "moved" is not "reconciled", and the briefing says which each item is.
- Do not re-explain a term the human demonstrably knows because they used it first.

## Verification

Before finishing:

1. Cold-read the briefing: no sentence needs pre-gap memory or an unglossed coined term to parse.
2. Each Needs you item is actionable without opening another file.
3. Every claim names a checkable source (file, commit, artifact path), and every goal item's standing names the record that measured it, with its date, or says it is not measured.
4. It fits on one screen, with expansion offered rather than delivered.
