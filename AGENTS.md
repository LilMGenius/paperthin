# Paperthin

Paperthin is an agent-agnostic suite of plain-Markdown skills that keep an artifact **clean and true**. This file is the guide for the agent authoring them here, and is itself a skill artifact: `re0` it when it drifts.

| Fact | Owner |
| --- | --- |
| What paperthin is, the map, the catalog defining every skill named below, install | [README](./README.md), translated under [`assets/i18n/`](./assets/i18n/) |
| Rules, anatomy and conventions for an agent working in this repository | this file, read by Claude Code through the `CLAUDE.md` symlink |
| The contributor's side of issues and pull requests | [CONTRIBUTING.md](./CONTRIBUTING.md) |
| The two invocation lanes and their flags, description style, how one skill calls another | [.agents/invocation.md](./.agents/invocation.md) |
| Install commands, one route per agent | [.agents/install-block.md](./.agents/install-block.md) |
| What one skill does and how | its `SKILL.md` |

A change lands in the doc whose reader needs it, often both: agent mechanism goes in this guide, its reference pages or `.agents/`, never README, and a change to what users see or do also updates README. `re0-readme` audits the split.

Run `npm ci` on a fresh checkout, then `npm run check` and `npm test`. [check.cjs](./scripts/gates/check.cjs) runs `skills`, `catalog`, `links`, `prose`, `llms` and `audience`. `npm test` proves every gate can fail. CI also runs [check-commit-messages.cjs](./scripts/gates/check-commit-messages.cjs) on pull requests and pushes that extend a branch, and [pr-body.yml](./.github/workflows/pr-body.yml) runs [pr-body.mjs](./.github/pr-body.mjs) on each pull request the repository owner opens or edits; both are the copies repokit installs, so the body rule has one source. `main` requires a pull request with a passing `validate` and `pr-body`. It allows only rebase landing, so the checked head lands by fast-forward. It refuses force pushes and deletion and has no bypass. A rule marked *(checked: <gate>)* is decided by that gate; the rest is judgment.

`audience` checks that the docs fit their readers and agree with the shipped catalog. Run `node skills/breadth/re0-readme/scripts/audit.mjs <absolute-repo-root> --kind skills` for the full report (0 no failure, 1 audit failure, 2 bad input). When `llms` reports its raw-link index stale, regenerate it with `node scripts/gates/llms.cjs`.

No em dashes in this repo's prose: `SKILL.md` files, `.agents/`, this guide, release notes and code comments. Where a sentence reaches for one, rewrite it with the comma, colon, period, parentheses or conjunction it wants, never a blind character substitution. The READMEs, the brand one-liner and the banners keep an em dash only as a separator in a label slot (after a bold lead, after a heading's number, between a name and its tagline), never inside a sentence, by the slots `dedash` classifies. *(checked: prose; any em dash in skills, `.agents/`, this guide, `scripts/` and `.github/`; an in-sentence em or en dash in the READMEs, `assets/`, `package.json` and `.claude-plugin/`)*

Sections run from the principles, through the repository map and one skill's anatomy, to how skills relate and how a change ships.

## Philosophy

- **Trust the artifact, not the author.** A skill makes work read true to someone who wasn't there: *clear* (does it read?) and *correct* (is what it claims real?). The maker's in-session mind judges either worst, so a skill re-derives the work from what is true now or imports outside eyes.
- **Generic examples, not instances.** In a durable doc (this guide, `.agents/`, a `SKILL.md` or any other Markdown file a skill ships, a release note) an example stays generic (`(#123, @handle)`, `land/pr-<n>`); a real PR number, handle, SHA or range ages into residue a later reader takes for current fact. *(checked: prose, in tracked docs)*
- **One source of truth, and skills that complement one another.** One fact, and one mechanism, lives in one place, and everything else references it: a skill reuses what a sibling already does and rebuilds it only when it does not fit the work. Overlap between skills stays; each covers what the others leave. A skill still ships and runs installed alone (`npx skills@latest add` can pull one without its siblings or this guide), so it never points at AGENTS.md for a rule it needs while running, and [Conventions](./docs/skill-conventions.md#conventions) sets how it uses a sibling that may be missing. The one-home rule bends in exactly three places: a rule a skill needs at runtime that no model-invoked sibling owns, whether one several skills share or these principles carried by a router as the decisions its plan makes, which each carrier holds inline and Conventions maps; the skill roster, hand-written with no build step onto surfaces that cannot reference each other (the skill folders, the [Claude](./.claude-plugin/plugin.json) and [Cursor](./.cursor-plugin/plugin.json) manifests, [re0-upgrade](./skills/breadth/re0-upgrade/SKILL.md)'s Current catalog, every README Index); and the install commands, which every README and translation carries word for word from [.agents/install-block.md](./.agents/install-block.md) because a README cannot include another file. Never dedupe them. *(checked: catalog, one set in one order against re0-upgrade's Current catalog; prose, each README's install commands against install-block.md)*
- **Restraint.** Change only what improves; a pass that finds nothing to improve changes nothing. The enemy is slop (noise, duplication, padding), not addition.
- **Edit as v0.** A change to a skill or doc rewrites the passage it touches as if it had always said so: a new idea takes its own step or sentence, and a neighboring sentence keeps its wording rather than carrying an appended clause. `re0` the edited passage before `sip`.
- **Recursive.** Every skill is general enough to use while building the skills, so the suite is maintained with its own skills and each pass is audited and refined by the tools it ships.

## Layout

```
skills/<perspective>/<name>/SKILL.md
```

One skill is one directory with a `SKILL.md` and an `agents/openai.yaml`. *(checked: skills)* Topic domains belong in separate plugins, so within one the only durable cut is **perspective**, on two axes, **cardinality × time** (one artifact or many files; the thing in hand or across build cycles):

```text
skills/
├── breadth/   reconcile one truth across files and platforms
├── coil/      carry learning between build cycles
├── depth/     refine or verify the thing in hand
└── mesh/      aggregate independent views by their evidence, never by count
```

The quadrants and each skill's home are the README's [map](./README.md#the-map) and [index](./README.md#the-index); this file defines only the cut. Within a perspective the listing runs in a logical order (a `depth/` skill's work lifecycle, say), with one pin: `re0` leads `depth/` as the founding skill, so `re0-order` keeps it first rather than sorting it into the cleanup group. Keep drafts and retired skills out of the README and the [Claude](./.claude-plugin/plugin.json) and [Cursor](./.cursor-plugin/plugin.json) manifests.

**File by trigger scope, not by what a skill invokes.** A skill lives where the work it triggers or emits ranges, even when it orchestrates skills from other folders: `sip` gates one finished deliverable, so it is `depth/`, though its check may run cross-file `ssotize`.

Around `skills/`, each top-level folder has one job: `.agents/` holds the contracts read before touching the repo (the owner table names them), `docs/` holds the reference pages of this guide, `assets/` holds what the READMEs embed, with the translations under `assets/i18n/`, and `scripts/gates/` holds what must hold before a release. No paperthin install path writes a hook into a host; a script a skill runs on the user's machine ships in that skill's own `scripts/` folder.

**Name it for the reflex it fires**: a plain real word (`shower`, `sip`) or a tight compression of a real term (`re0`, `ssotize`), so a stranger half-guesses what it does; no opaque coinage. A self-evident metaphor-noun is allowed only as a deliberate exception its own intuition carries (`autobahn`). The `re0-` prefix marks clean-version lifecycle commands, the operator moves that carry an artifact from one clean state to the next (upgrade, release, restart, loop, realign a listing); a bare `re` + verb coinage reads as one of them without being one, so it takes the prefix or a different word. Never model-brand a name; the mechanism must outlive any one model. A person's name is allowed only when the method is already known by it (a Feynman technique, a Mandela effect, the five-step algorithm that begins by questioning the requirement). A `-local` suffix means the same reflex with the result held as an identity by this machine's filesystem instead of a reference in the text; the body states portability per mechanism (a hardlink carries nothing in a clone; a relative symlink travels where the layout is reproduced).

## Local provenance

`.re0/` is this repo's own provenance, gitignored, never shipped and never canonical: per-cycle iteration casebooks (`.re0/iteration/`), the release rail (`.re0/release/`), and the tutorial's attempt records (`.re0/tutorial/`, one per attempt, never edited in place).

Local state (`TODO*.local.md`, `AGENTS.local.md`, `.re0/`, `.omo/`) lives in a separate dev worktree of this repository, and a checkout of `main` reaches it through symlinks or junctions, never hardlinks, which an editor that saves by rewriting the file splits in two.

Every casebook is kept, and its folder says its state: `.re0/iteration/planned/` holds a cycle whose build has not started, queued or held, `active/` one in progress, and `completed/` one whose work landed or whose verdict closed it, rejection included. Every casebook in `planned/` or `active/` has an entry in the root `TODO.local.md` linking its current path. The session that starts a planned cycle's first turn moves it to `active/`; the session that records a verdict closing a cycle without a release (rejected, absorbed, superseded) moves it to `completed/` and removes its TODO entry; a release moves it at [Releasing](./docs/shipping.md#releasing) step 6. A move keeps the folder's name, its provisional version included, and rewrites the TODO link and the casebook's relative links in the same step. [`re0-plan`](./skills/coil/re0-plan/SKILL.md) opens each casebook as `active/<version>-<workname>/`, or `planned/` when the cycle waits for a later session, and owns the files it is seeded with.

## Vendoring

The suite adopts the architecture and philosophy of [mattpocock/skills](https://github.com/mattpocock/skills) and vendors only its small shared substrate (`.agents/invocation.md`, `.agents/install-block.md` and `CONTRIBUTING.md`), credited per source (project · license · copyright) in [NOTICE](./NOTICE) and never paraphrased to drop credit. Those files keep upstream's sections, sentences and word choices, and differ only where this suite must: its names and examples, its install routes and their one-line `&&` form, the daily update job, the move of an older install onto the current routes, the steps for an agent handed only this repository, the release-note renderings of its install routes, and pull requests open to everyone. A change to any of them starts from upstream's current file, and a sentence reworded for style alone goes back to upstream's.

## SKILL.md format

```
---
name: <kebab-name>            # matches the directory and the invocation
description: "<trigger-rich one-liner>"
# disable-model-invocation: true   ← user-invoked skills only
---

<one line: what the skill does>

## Goal
## Workflow      (numbered steps)
## Rules         (constraints)
## Verification  (checks before finishing; report what changed)
```

*(checked: skills; the frontmatter parses as YAML 1.1 and 1.2, so quote every description; `name` matches the directory; the four sections exist; and the frontmatter passes the rules of Codex's `quick_validate.py`)*

A bundled script under `scripts/` runs from wherever its skill is linked (an `.agents/skills` folder, a junction in a home directory), while Node loads a module from its real path, so an entry check compares `realpathSync(process.argv[1])` with the real path of `import.meta.url`; compared as typed, a call through the link exits 0 having done nothing. *(checked: skills)* Its tests call the CLI through a junction or symlink to the skill folder.

## Invocation

Every `SKILL.md` is user-invoked (reachable only by the human) or model-invoked (reachable by the model or the user); the flags each lane sets in `SKILL.md` and `agents/openai.yaml`, the description conventions, and how one skill calls another live in [.agents/invocation.md](./.agents/invocation.md). The suite adds one description convention to that vendored contract ([Vendoring](#vendoring)): a model-invoked description says when to use the skill within its first 150 characters, since a host listing many skills may cut the rest. Default to model-invoked. Make a skill user-invoked only when the model should never reach it on its own, because its trigger is a deliberate human action (commit, push, publish, deploy) or its mere presence in reach would bias the agent. Each user-invoked skill states its reason in its own body. *(checked: skills; the two flags pair, a user-invoked description drops its "Use when" triggers, a model-invoked one opens with when to use it or says "Use when ..." within that window, and no Skill tool call names a user-invoked skill)*

## Conventions

See the [map of skill calls, pairings and shared rules](./docs/skill-conventions.md#conventions).

## Shipping

Use the [pre-commit checklist and version rules](./docs/shipping.md#shipping).

## Commit messages

The log is the handoff between sessions, so every message takes the form this history already keeps. Before drafting, read this section, `git log -20` and `git log -5 -- <changed-paths>`; older commits that break it (capitalized bullets with periods, a body folded into the subject, release and plan footers) are history, not precedent.

- **Form** *(checked by [`check-commit-messages.cjs`](./scripts/gates/check-commit-messages.cjs) at each commit through [`hooks/commit-msg`](./hooks/commit-msg) in a clone set to `git config core.hooksPath hooks`, and on every pull request and every push that extends a branch)*: `type(scope): description` with a type from `feat`, `fix`, `docs`, `refactor`, `chore`, `ci`, the scope the skill or area served, and a lowercase imperative description of what is true after the change, no final period, at most 72 characters; then a blank line and one single-line lowercase `- ` bullet per durable change, no final period. A change the subject fully states takes no body.
- **Landing** *(checked by the same script wherever it checks the form, and on a release's pull request, whose number and title CI hands it)*: only a release commit names a pull request, so the log reads as the changes themselves (founder ruling 2026-12-04, PROMPT-20261204-064216). The release commit is the commit `re0-release` makes to ship a version, its subject starting `chore(release): `. It heads the release's pull request, which takes that subject as its title, and lands under the title followed by ` (#n)`, amended into its subject once the pull request has its number and counted within the 72 characters. Every other commit lands under its own subject, with no number, whatever its pull request's title.
- **Leave out** what a later reader cannot use: release kinds, plan paths, co-author tags (except a closing `Co-authored-by` trailer that credits a human contributor on a carried contribution, *checked*), the list of surfaces a skill was registered on or translations synced, gitignored local paths, and how a pilot went. Keep a reason when the diff cannot show why.
- **Commit** one verified feature at a time, signed, by path (`git commit --only -- <paths>`) when other agents share the working tree, since they share its index and a bare commit takes whatever another staged. `re0-git` rewrites a message without touching a commit's dates and places a late commit at its time. Whether a bullet is worth keeping stays a review call.

## Releasing

Use the [maintainer release and landing procedure](./docs/shipping.md#releasing).
