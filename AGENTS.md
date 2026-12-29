# Rules

- Briefly say what you will change and why, then do it without waiting.
- Vanilla JavaScript only. No third-party dependencies.
- Code loaded by the browser must not import `node:*` or use `innerHTML`.
- New hosts fetched by the web app go in `connect-src` in its `web/_headers`.
- Done means: tests pass, security checked, README updated.
- Merge your own PR once tests and cross-review pass, don't wait for the user.
  Leave PRs to the user that change `.sbx-kits`, workflows, login, `AGENTS.md`, `CLAUDE.md`,
  git hooks, or scripts and tools that run on the Mac.
