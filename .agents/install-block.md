# The canonical install block

One install story, one wording. `README.md` and every translation under `assets/i18n/` must say **this** and nothing else, and the `### Install` section of every release note says it in the [release-notes rendering](#release-notes). Change it here first, then propagate.

## Managed installs first

Lead with compatible installs that update themselves. Use skills.sh when a managed route is unavailable or unverified. Call a route managed only if it updates without the user running a command. Put any one-time opt-in beside its install command. Never promise "instant".

Claude Code and compatible Codex builds install from this repository's marketplace. Codex builds that do not load the plugin's nested skill directories use skills.sh instead.

| Agent         | Route                  | Updates itself?                                 |
| ------------- | ---------------------- | ----------------------------------------------- |
| Codex         | `@paperthin` marketplace if compatible; skills.sh otherwise | Yes, at startup on the plugin route or via the daily job on skills.sh |
| Claude Code   | `@paperthin` marketplace | Yes, after a one-time auto-update opt-in        |
| Everyone else | skills.sh              | Yes, through the daily job its block installs   |

Sources (2026-11-01): Claude Code [discover-plugins](https://code.claude.com/docs/en/discover-plugins#turn-auto-update-on-or-off-for-a-marketplace), which leaves auto-update off for every marketplace Anthropic does not ship.

## Codex

<canonical-block name="codex">

```bash
codex plugin marketplace add LilMGenius/paperthin && codex plugin add paperthin@paperthin
```

Updates itself at startup.

Use the plugin only if your Codex build loads Paperthin's nested skills from the plugin. If it does not, or you are unsure, use skills.sh below. Remove any existing Paperthin plugin before switching.

</canonical-block>

## Claude Code

<canonical-block name="claude-code">

```bash
claude plugin marketplace add LilMGenius/paperthin && claude plugin install paperthin@paperthin
```

Then, once, in Claude Code, run `/plugin`, open **Marketplaces**, select `paperthin` and choose **Enable auto-update**.

</canonical-block>

## Every other agent, or editable files (skills.sh)

`--agent '*'` installs for every agent the CLI supports; to leave out one on a plugin route, replace `'*'` with the agents you use (`opencode`, `cursor`, others in its [supported agents](https://github.com/vercel-labs/skills/blob/main/docs/agents.md)). `npx skills@latest update` skips skills added upstream since `add`, so the daily job the block installs re-runs `add` too.

<canonical-block name="other-agents">

```bash
npx skills@latest add LilMGenius/paperthin --global --agent '*' && node "$HOME/.agents/skills/re0-upgrade/scripts/schedule/schedule.mjs" install
```

`schedule.mjs install` registers a per-user job, unelevated and windowless, that updates every skill and adds new ones at local 00:00. On Windows, run the line elevated if the CLI asks, so skills are linked rather than copied; on macOS and Linux, never with sudo.

</canonical-block>

`skills@latest` is the pinned spelling everywhere.

## The two routes are exclusive

The plugin is a managed, read-only bundle you subscribe to. skills.sh writes files you own and edit. Installing both leaves the user with every skill twice: always say "pick one".

Codex also reads `~/.agents/skills`, where every global skills.sh install lands, so when another of your agents has no plugin route, put Codex on skills.sh too and skip the Codex plugin.

## Coming from an older install

`/re0-upgrade` moves an install from before the plugin routes, or one that wired a session-start notice. After showing its plan, it moves a skills.sh install onto a compatible plugin without loading anything twice, removes the old wiring, installs the daily job where skills.sh stays, and brings that install to the full catalog. It is user-invoked, so the user types it in a fresh session ([invocation](./invocation.md)).

## Handed only this repository

An agent asked to "install https://github.com/LilMGenius/paperthin" or to "set this up" does this, in order:

1. Name the host it is running in: Codex, Claude Code, or another agent. On Codex, choose skills.sh unless that build is known to load the plugin's nested skills.
2. Check what is already installed:
   - Old notice wiring: `~/.re0/` exists, or a `session-check.cjs` line sits in `~/.codex/config.toml`, `~/.codex/hooks.json`, `~/.claude/settings.json` or OpenCode's `opencode.json`. Install nothing, tell the user to open a fresh session and run `/re0-upgrade`, which moves every agent onto its route and removes the wiring, and stop.
   - Both routes are already installed on this host: install nothing. Ask the user to choose one route through `/re0-upgrade`.
   - A paperthin skill under `~/.agents/skills`: on Codex, which already reads that folder, and on skills.sh hosts, leave the install and stop. On Claude Code, ask whether to keep it or run `/re0-upgrade` to move it; never add a second copy.
   - A paperthin plugin is already installed: in a fresh or reloaded session, check that the host resolves `paperthin` from that plugin. Keep it if it works. If it does not, ask the user to remove it before setting up skills.sh.
3. Run the chosen route's commands above in the user's shell. On skills.sh, `node "$HOME/.agents/skills/re0-upgrade/scripts/schedule/schedule.mjs" status` must then report the job registered.
4. Tell the user what is left: on every host, a fresh session (or `/reload-plugins` in Claude Code) to load the skills; on Claude Code, also turning on auto-update in `/plugin` as above, which only they can do. Then they type `/paperthin` and their dream.

## Release notes

A release note is the signed tag's message, which the release workflow copies into the GitHub Release, and its last section is `### Install`: the contents of the fence below, without the fence lines. It carries the routes above in their order, each as a label, a parenthetical and its indented command. The commands and parentheticals are copied from the route blocks (a parenthetical is the first sentence after the route's command, its first letter lowered and its period dropped); the opening line and the labels are this block's own. `skills/depth/re0-release/scripts/notes.mjs` fails a note whose Install differs from the block for its version, and fails this block when a copied part differs from its route block.

<canonical-block name="release-notes">

```markdown
### Install

Pick one route per agent; installing two loads every skill twice. Coming from an older install, run `/re0-upgrade` once in a fresh session.

Codex (updates itself at startup):

    codex plugin marketplace add LilMGenius/paperthin && codex plugin add paperthin@paperthin

Use the Codex plugin only if your build loads Paperthin's nested skills from the plugin. Otherwise, or if you are unsure, use skills.sh below. Remove any existing Paperthin plugin before switching.

Claude Code (then, once, in Claude Code, run `/plugin`, open **Marketplaces**, select `paperthin` and choose **Enable auto-update**):

    claude plugin marketplace add LilMGenius/paperthin && claude plugin install paperthin@paperthin

Every other agent (`schedule.mjs install` registers a per-user job, unelevated and windowless, that updates every skill and adds new ones at local 00:00):

    npx skills@latest add LilMGenius/paperthin --global --agent '*' && node "$HOME/.agents/skills/re0-upgrade/scripts/schedule/schedule.mjs" install
```

</canonical-block>

Before 1.0 Paperthin shipped on skills.sh alone, so a note for a 0.x tag carries that one route:

<canonical-block name="release-notes-0.x">

```markdown
### Install

    npx skills@latest add LilMGenius/paperthin --global --agent '*'
```

</canonical-block>
