---
name: scopechk
description: "Check whether an item falls inside a target's written scope before it is added, moved, merged or upstreamed there, or when asked where it belongs. The target's own written sources define that scope; it never sets or narrows the scope of a piece of work. Use before a skill, script, module, rule, feature, doc section, or file is added to, moved into, promoted into, merged into, or upstreamed to a suite, repository, plugin, package, or document, and when someone asks whether X is in scope for Y, whether X belongs in Y, or which of several homes should own X."
---

Check whether an item falls inside a target's existing scope before it lands there.

## Goal

An item tends to land in whichever home is open, and once there it reads as part of that home's contract. `scopechk` returns a placement verdict for one item against each candidate target, read from what the target already says about itself: its written sources, or what its current members share where those are silent. It checks an item against a scope that exists and never sets or narrows the scope of a piece of work. It proposes; a human decides and moves.

## Workflow

1. **Pin.** Name the item, each candidate target, and the action asked (add, move, promote, merge, upstream). Make two cuts, and give each resulting part its own verdict. The first separates any pointer the item carries (a link, a one-line reference) from the thing it points at. The second separates, in the body that remains, the method (how something is made, run or measured, such as a generator and the checks it runs) from the authority that decides what passes (the criteria, rulings and sign-off its results answer to, such as a reviewer's rulings on which outputs ship). Then ask what kind of output that authority measures: a standard, and the check that applies it, belong to the owner of that kind of output, never to whoever shows the output or happens to make one instance of it, so a check the item places with the owner of the surface the output appears on is `out of scope` there and names the output kind's owner as its home (motion shown on a page is checked by whoever owns motion, and the page's owner keeps the checks on the page itself). The pieces a cut separates stay one part when the same people would ask for changes to both, with that reason given; a cut that finds nothing is stated as none. If the item or a target cannot be read, report a MISS for it and stop there.
2. **Read the scope.** From the target's own sources (README, AGENTS.md, CONTRIBUTING, its layout cut, naming rules, install surface, stated audience), record each criterion with its file and section. For a target still being founded, the plan its owner wrote for it is its source, wherever that plan is kept. Where the sources are silent, infer the criterion from what the current members share, label it `inferred`, and name those members. A criterion only the target's owner could settle becomes an owner question.
3. **Compare the nearest member.** For each part and target, pick the existing member that serves the same kind of user or does the same kind of work, and say why it is nearest. Compare the part with it on each criterion. If no member is comparable, say so; that absence is itself evidence against the fit. A target still being founded is compared with the members its plan names.
4. **List what the target takes on.** Write an inventory, not a score: new dependencies, the item reaching everyone who installs or clones the target, each public promise it would have to keep (a stable install, a release cadence, a public surface), and the upkeep it adds.
5. **Check reachability.** List everything the item points at (repositories, paths, services, accounts, tools) and confirm the target's users can reach each one, by opening it as they would or reading its visibility. Anything they cannot reach, such as a private repository in a public target or a path on one machine, is a failure. Anything you cannot check is marked `unverified` and named.
6. **Give the verdict,** one per part and target:
   - `in scope`: every criterion holds and reachability passes;
   - `in scope after change`: name the exact change you propose (a line to cut, a path to replace, a dependency to drop) and the criterion it satisfies;
   - `out of scope`: name the home that fits and run steps 2 to 5 on it;
   - `pending owner`: an open owner question decides the verdict; state the question and the verdict each answer would give.

   When the parts take different homes, the whole item's verdict is `split`, naming each part and its home.
7. **Stop.** End with `Approval stop`: the proposed placement of each part, any owner questions, and a statement that nothing was moved, copied, renamed, registered, or deleted. The human who asked decides whether and where it lands.

## Rules

- Criteria come only from the target's sources or, labeled `inferred`, from its current members. Taste, the author's wishes, popularity, stars, and effort saved are never criteria.
- `out of scope` is a successful result. State it plainly and name a home that fits.
- A verdict names the criterion that holds or fails and where it is written, never a word about the item's worth (overrated, weak, minor). Swapping a criterion the owner stated in their own words for a proxy that is easier to measure (an award list, a star count, a citation count) is an owner question, and a verdict that keeps out an item the owner named shows the criterion beside it.
- A reachability failure or an open owner question rules out `in scope`; inference never answers an owner question.
- Propose only. Never edit, move, copy, rename, register, or delete the item or the target during the run.

## Verification

1. Both cuts at the pin were made, stated as none, or kept as one part with the reason given.
2. Every standard, and every check that applies one, sits with the owner of the kind of output it measures, or its verdict names that owner as its home.
3. Every part has a verdict, or a MISS, for each target.
4. Every criterion cites its location in the target or carries the `inferred` label with its source members.
5. The nearest member is named for each part and target with the reason it is nearest, or its absence is stated.
6. Every pointer was checked for reachability or marked `unverified`, and no failure sits under `in scope`.
7. Every verdict other than `in scope` names its change, its homes, or its owner question.
8. No verdict uses a worth word, and every verdict that keeps out an item the owner named shows the criterion it failed and that criterion's source.
9. The run ends at the approval stop with nothing moved.
