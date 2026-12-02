---
name: demock
description: "Find the mocks, stubs, fakes, hidden fallbacks and placeholder implementations standing on a real code path outside the tests, where nothing real runs and a success report is false, and propose the real dependency or an honest failure for each. Use when a change or a named file, directory or diff may ship a test double or a swallowed error into production, when a catch or except returns an empty list, None, a default or true, when a guard lets a request through or a setting falls back to localhost or a sample secret because its key, config or input is missing, when a function raises NotImplementedError or returns a TODO value on a live path, when a feature reports success but nothing seems to happen, or before calling work done that touched error handling, integrations or service clients."
---

Read the named scope for a test double, a swallowed failure or a placeholder on the real code path, starting from the bundled script's candidates, and propose the real dependency or an honest failure before anything is fixed.

## Goal

A real code path runs what it claims to run: a success means the work happened, and a failure surfaces with its cause. The scope is what the human named: files, directories, a diff, or the change just made. The run never picks its own target. When no scope is named and no change was just made, the run asks for the scope before doing anything else.

The run reports each finding with its location, the evidence that it is reached from the real path, its class and its proposal; then, for each item the human approved, the test that failed first and the fix. A run whose scope holds no finding changes nothing and says so.

## Workflow

1. **Split real paths from test paths first.** Read the repository's test convention from its test directories, file naming rules and test configuration. A real path is code reached from an entry point (build output, an export, a handler, a CLI): trace it through imports and calls, including what dependency injection or a registry wires in. Code nothing reaches is dead, not a finding here; note it separately as dead code.
2. **Sweep the settings the real path runs with.** Read the configuration a real environment loads (settings modules, environment files, deploy and container manifests, the release job) and list the variables each one sets. A default the code supplies for a variable reaches the real path in every environment whose configuration leaves that variable unset; when the repository holds no real environment's configuration, the default's reach is unverified. A default whose variable every real environment's configuration sets is not reached and is no finding: report it as not reached, citing the configuration line that sets it, and offer at most a startup failure for when the variable goes missing.
3. **List candidates.** With the repository root as the working directory, run the bundled script by its path, `node <this skill's folder>/scripts/scan.mjs <paths...> [--test-glob <glob>]... [--json]`, over the scope, adding a `--test-glob` for each test path the repository's convention names beyond the defaults; a glob with a slash names a path from the repository root. It prints each candidate outside the test paths with its file, line, kind and evidence text; `--json` prints one JSON object. Exit codes: 0 no candidate, 3 candidates, 4 every file read as a test path so nothing was scanned, 2 a usage error or an unreadable file. An exit of 2 or 4 is a broken run: fix the command, its working directory or a `--test-glob`, and run again. A name match is a lead, never a verdict.
4. **Add the repository's own linter rules.** When the repository already uses a linter carrying swallowed-failure or insecure-default rules (ruff BLE, S110, S112, S105, S201 and S501, ESLint no-empty, Go errcheck and gosec G402), run those rules through the repository's own scripts or locally installed binaries at the version it declares, and add their hits to the candidates. Install no new tool.
5. **Read every file in the scope and classify what you find.** Read each handler, catch or except, guard and settings read, using the candidates as a starting list; a stand-in neither the script nor a linter listed is classified like any other. Class (a) is a test double on the real path. Class (b) is a false success: a catch that turns a failure into a success, logged or not, a fallback whose caller cannot tell it from the real result, a development default the real path runs with (a local address or a sample secret standing in for an unset variable, debug mode on, a certificate check off), or a gate on access, spending, deletion or a counted signal that lets the request through when the secret, dependency or input it checks is missing. Class (c) is a placeholder: an unfinished implementation the real path reaches. Class (d) is intended: a seam where the real implementation is chosen at runtime, a degradation the caller can see (a typed empty result, a flag, a documented status) and is designed to handle, an offline mode documented and off by default on the real path, or code a production build excludes. A (d) item is no finding: report it apart from the findings, with its evidence. When reaching the real path cannot be confirmed, give the candidate its class and proposal and mark it unverified.
6. **Propose a fix for each (a), (b) and (c)**: the real dependency that should run, or an honest failure that surfaces the cause; for a gate that lets requests through, the honest failure is a denial. A development default gives way to the value the real environment sets, read with no fallback so that startup fails and names the variable when it is unset. Never propose swapping one fake for another.
7. **Stop and report.** Report the findings and their proposals, marking each finding the script did not list as missed by it, and end the run. The human approves by naming the items to fix; nothing else changes.
8. **Fix one approved item at a time.** First write a test that fails on the fake, proving the real path runs or the failure surfaces; then fix the item and rerun the repository's checks. A fix changes only what its item needs; a related change to docs, configuration or another item is proposed, not made.

## Rules

- The scope is what the human named. Never widen it or choose a target on your own; an entry point or an environment's configuration outside it is read as evidence of reach, and findings come only from the scope.
- A stand-in seen outside the scope while tracing reach gets at most one line, under its own heading after the findings, that names its file and offers a separate run; it is never a finding, a class, a proposal or an edit.
- The script owns the candidate patterns and the default test conventions. A finding it missed is marked so in the report, for whoever maintains this skill; the run never edits the script.
- Test doubles inside tests are left alone.
- A log followed by a rethrow at a boundary is an honest failure and stays.
- A fix replaces a fake with the real dependency or an honest failure, never with another fake.
- Nothing is fixed without the human's approval, and each fix has a test that failed first.
- A run with no finding changes nothing.
- Vocabulary for the doubles follows Gerard Meszaros's test double taxonomy (dummy, stub, spy, mock, fake) and Martin Fowler's "Mocks Aren't Stubs".

## Verification

Before finishing, confirm:

1. Every (a), (b) and (c) finding has its location, the evidence that it reaches the real path or its unverified mark, its class and its proposal; every (d) item has its evidence.
2. No file was changed without the human's approval.
3. Every applied fix has a test that failed first.
