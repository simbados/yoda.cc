# Repository layout

This is the **yoda/** monorepo — a small collection of zero-dependency JavaScript tools that share UI styling and a Cloudflare Worker proxy.

```
yoda/
  depsview/    Dependency analyser for npm, Python, Go, Rust projects (CLI + web)
  brewview/    Homebrew formula browser (web)
  worker/      Cloudflare Worker CORS proxy used by both apps
  shared/      Shared CSS theme (style.css)
  landing/     Landing page that links the apps
  scripts/     Repo-wide dev utilities (e.g. sync-seo.js — sitemap lastmod + JSON-LD CSP hash sync)
  .githooks/   Repo-tracked git hooks (enable per clone with `git config core.hooksPath .githooks`)
```

Each subproject keeps its source, tests and README in its own directory. **If a subproject has its own `CLAUDE.md` (currently `depsview/`), read it before working there.** It holds that subproject's architecture and may add rules, but must not contradict this file.

# Working rules

- **Plan first, then proceed.** Before a change, briefly say what you will create, modify, rename or refactor and why, then do it without waiting for confirmation.
- **No third-party dependencies.** Everything is vanilla JavaScript. Use Node.js and browser built-ins; do not add packages.
- **No browser automation without asking.** Do not launch Playwright, chromium-cli or any other tool that drives a real browser without explicit permission. Check UI changes by reading the code, say that they were not tested in a browser, and offer to do so.

# Coding style

- **Docstrings.** Every new function gets a JSDoc comment with its purpose, arguments and return value. Existing functions keep their docstring style.
- **No mutating input parameters.** Return new values instead of changing objects or arrays passed as arguments.
- **Prefer async/await over Promise chains.** Use `.catch()` only on a Promise you are not awaiting inline.
- **Browser-safe modules must not import `node:*`.** This covers every file loaded by a browser entry point, typically through a `web/src → ../src` symlink. Subproject `CLAUDE.md` files list them.

# Definition of Done

1. New and changed behaviour is covered by tests, and the subproject's tests pass (`npm test` in `depsview/` or `brewview/`).
2. The change is checked for security issues: XSS via registry data, URL injection, prototype pollution, path traversal, ReDoS.
3. The subproject's `README.md` describes new flags, behaviour, file formats and limitations.
4. The `# Architecture` section of the subproject's `CLAUDE.md`, if it has one, still matches the code.
