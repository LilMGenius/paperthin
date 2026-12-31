---
name: nba
description: "Read the live cycle state and return the single highest-leverage next best action, not a menu. Use when a project is between phases, the author asks what to do next, too many valid threads are open, or the work needs re-entry into frame, build, drive, re0-memo, hate, version, decide, re0-work, build again, or ship."
---

Find the next best action from live cycle state.

## Goal

`nba` provides manual re-entry into a stalled cycle. Read the current state and recommend one action: the cheapest move that clears the binding constraint. Do not execute it or offer a menu that leaves the choice unresolved.

## Workflow

1. Read the live cycle state: plan gates, re0-memo anti-patterns, priority notes, recent version-control and file changes, QA evidence, and the current workflow phase.
2. Locate the project in the cycle, whose laps run FRAME, BUILD, DRIVE, RE0-MEMO, HATE (kill the plan), VERSION, DECIDE (keep, iterate or RE0-WORK), then BUILD AGAIN. A project whose last lap decided keep with the work at its objective has left the cycle and stands at SHIP. A project whose last three laps, all since the human last chose a route, brought no gain (the best try stayed the best and no new gate cleared) stands at the human's choice of route, whatever lap its plan names next: the one action is to put that choice to them, with the routes left and what each would cost.
3. Diagnose the stall: too many open threads, a lost thread, an unnamed blocker, closed-loop fatigue, avoidance of the hard step, or a phase that is already done.
4. Return one action: the cheapest move that clears the most. It may name the skill for the human to invoke, the external input needed, the first test to run, or the phase transition already due.
5. Frame it as: where you are, next best action, why now, and done when.

## Rules

- One action, not a checklist.
- State-grounded, never generic. Cite the gate, doc, evidence, or file state that drives the pick.
- Return the avoided move, not the easy busywork.
- If no outside truth is entering, the next action is external input, not another internal lap.
- If the gate is already met, the action is to move phase or ship, not add another surface.
- Read-only on the project. `nba` recommends; it does not execute.
- Do not auto-invoke user-only skills. Tell the human when one is the next move.

## Verification

Before finishing:

1. The recommendation cites the state it read.
2. There is exactly one next action.
3. The action has a clear "done when" observable.
4. A reader can tell why this action beats the other visible options.
