# Paperthin privacy policy

Paperthin is a collection of skills installed in an agent host. The plugin has no Paperthin-operated server, telemetry, or account. Paperthin does not receive or retain your prompts, files, or credentials. Your host may send prompts, file contents, and tool results to its model provider under the host's own privacy policy and settings.

## When a skill connects to GitHub

- **Upgrades:** `re0-upgrade` requests public release and skill files from GitHub. If you install the optional daily updater, it checks GitHub for new releases and may download updates. Starring the repository is a separate action that requires your approval and uses your GitHub CLI sign-in.
- **Repository and goal checks:** `re0-readme` with `--host` sends the selected repository name to GitHub through `gh` and may download its social preview. `re0-watch` with `--gh` sends the repository name and issue number to check the state of a linked issue. These requests use the credentials managed by `gh` and can return private repository information if your account has access.
- **Repository work:** Skills for reviewing, landing, releasing, or squashing repository history can use Git or `gh` to read remote metadata. If you authorize remote changes, GitHub may receive the files, commits, or metadata involved in that action. Other skills can use the host's web tools when your task calls for research.

GitHub handles those requests under its [privacy statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement). You can avoid the optional requests by not using the network-backed checks or scheduling the updater. Your host and GitHub manage the data they receive through their own controls.

For privacy questions about Paperthin, use the [project's issue tracker](https://github.com/LilMGenius/paperthin/issues). Do not include private repository details, credentials, or personal data in a public issue.
