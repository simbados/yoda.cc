# Project Overview

depsview lists the dependencies and transitive dependencies of a Python, npm, Go, or Rust project. It runs as a CLI and as a browser-only web UI. All metadata is fetched live from public registries — no local language toolchain is required.

External data sources: `pypi.org`, `pypistats.org` (optional Python download stats), `registry.npmjs.org`, `api.npmjs.org` (npm download counts), `proxy.golang.org`, `crates.io`, `index.crates.io` (CLI) or its copy on `raw.githubusercontent.com` (web), `api.github.com`, `api.deps.dev` (optional deps.dev findings, `--deps-dev`).

Cross-cutting rules (working rules, coding style, Definition of Done) live in `yoda/CLAUDE.md` and apply here.

# Architecture

## Module map

```
src/
  main.js                   CLI entry point — arg parsing, ecosystem detection, output dispatch
  ecosystems.js             ★ Order, dependency filenames, detection, PURL types and downloads label of every
                              ecosystem — browser-safe, no imports, eagerly loaded in web UI
  localFiles.js             Reads the first dependency file of a local folder (Node only; used by the npm, Go and Rust parser.js)
  orchestrator.js           Runs parse → resolve pipeline per ecosystem; returns one section per ecosystem
  packageInput.js           Parses one package identifier (--package / package search) into { name, version } — browser-safe
  multiPackageParser.js     Splits the web package textarea into entries; parseGoPackageSearch holds back private
                              modules from pasted go.mod lines — browser-safe
  pastedDepsParser.js       Detects and parses pasted dependency files, incl. go.mod fragments (web paste mode) — browser-safe

  npm/
    lockRegistry.js         ★ What to do with each lock file format (steps for a new one are below).
                              Exports NPM_LOCK_FILES (descriptors) and readNpmFile, which
                              the CLI, GitHub and paste modes use for lock files and package.json.
    lockGraph.js            Reads links between packages from the lock files — browser-safe
    lockParser.js           package-lock.json parser (v1/v2/v3) — pure string, browser-safe
    pnpmLockParser.js       pnpm-lock.yaml parser (YAML: v5/v6/v9/v12; v13 through pnpmNextLock.js) — browser-safe
    pnpmNextLock.js         Reads the JSON-style pnpm-lock.yaml (v13): documents, direct deps, links — browser-safe
    bunLockParser.js        bun.lock parser (Bun 1.2+ text format) — pure string, browser-safe
    yarnLockParser.js       yarn.lock parser (Classic v1 + Berry v2+) — pure string, browser-safe
    parserCore.js           package.json parser — pure string, browser-safe
    parser.js               Node.js filesystem wrapper
    depResolver.js          Fetches package metadata from registry.npmjs.org; post-pass attaches download counts
    npmStatsClient.js       api.npmjs.org download-counts client (last-month, bulk/unscoped only) — browser-safe
    npmClient.js            registry.npmjs.org metadata client — browser-safe
    versionResolver.js      npm semver range resolver — browser-safe
    registryFilter.js       Splits packages into public (registry.npmjs.org) vs private by resolved URL

  python/
    parserCore.js           Pure string parsers for requirements.txt, pyproject.toml, setup.cfg, Pipfile, manifest.json.
                              read* functions also return dangerousDeps, privatePkgs and sources; settleSources
                              applies the sources of all files, so that private names are never looked up
    lockParser.js           uv.lock, poetry.lock and Pipfile.lock parser — pure string, browser-safe
    markers.js              PEP 508 environment markers — browser-safe
    parser.js               Node.js filesystem wrapper
    depResolver.js          Works versions out from pypi.org metadata (locked packages are only looked up);
                              optionally download stats from pypistats.org
    pypiClient.js           pypi.org JSON API client; exports normalizePackageName — browser-safe
    pypiStatsClient.js      pypistats.org download-stats client (fail-soft → null) — browser-safe
    versionResolver.js      PEP 440 version resolver — browser-safe
    testFilter.js           Identifies test directories and test requirements files — browser-safe

  go/
    parserCore.js           Pure string parsers for go.sum and go.mod; listsAllRequirements (Go 1.17+ check)
                              and getGoModNote (incomplete-list note) — browser-safe
    parser.js               Node.js filesystem wrapper
    depResolver.js          Fetches metadata from proxy.golang.org; follows requires unless followTransitive is false
                              (go.mod / go.sum input), and never expands beyond a Go 1.17+ go.mod
    goClient.js             proxy.golang.org client; exports isValidModulePath — browser-safe
    moduleGraph.js          Which listed modules need each other, from their go.mod files — browser-safe
    moduleFilter.js         Splits modules into public vs private by host allowlist; readGoFile reads go.sum and go.mod
                              for all modes — browser-safe

  rust/
    parserCore.js           Pure string parsers for Cargo.toml and Cargo.lock (minimal TOML) — browser-safe
    crateGraph.js           Follows requirements and features the way Cargo.lock does; pure — browser-safe
    lockGraph.js            Links between the crates of a Cargo.lock — browser-safe
    versionResolver.js      Cargo SemVer resolver (caret-by-default, comma-AND) — browser-safe
    crateFilter.js          Splits packages into public (crates.io index) vs private by source; readCargoFile reads
                              Cargo.lock and Cargo.toml for all modes — browser-safe
    parser.js               Node.js filesystem wrapper
    cratesClient.js         Reads Cargo's index (versions, features, dependencies) and the crates.io JSON API (dates, downloads) — browser-safe
    depResolver.js          Resolves via crates.io in lockfile or manifest mode

  github/
    client.js               GitHub Contents API client (listDirectory, fetchFileContent)
    parser.js               Web/GitHub equivalents of all ecosystem parsers — fetches files via API
    url.js                  Parses GitHub URLs into { owner, repo, ref, subpath }

  output/
    formatter.js            Terminal (ANSI) and JSON output
    reportGenerator.js      Standalone HTML report
    nonStandardSources.js   Groups private/dangerous deps by domain for the warning block

  depsdev/
    client.js               deps.dev findingsbatch client (api.deps.dev, keyless, fail-soft → Map);
                              packagesForDepsDev lists what to look up — browser-safe
    signals.js              Pure label classification, tooltip, banner lines, deps.dev URLs — browser-safe

  util/
    scoreKey.js             Shared Map key for per-package enrichment data (deps.dev) — browser-safe
    toml.js                 TOML reader for Python files — browser-safe
    http.js                 Shared sleep and fetchWithRetry for all API clients — browser-safe
    semaphore.js            Async semaphore bounding concurrent requests — browser-safe
    debugging.js            Debug logging to stderr (--debug) — browser-safe
    summary.js              Direct count, summary line and skipped-packages note — browser-safe
    semver.js               SemVer parsing and comparison for npm and Cargo — browser-safe
    dependencyPaths.js      Dependency graph shape and shortest paths ("why is this here?") — browser-safe

web/
  app.js                    Minimal browser boot shell — tabs, saved options, examples, file drop/pick (zero static imports)
  analysis.js               Lazy-loaded browser engine — GitHub/package/paste analysis and table/path rendering
  index.html                Page markup (form, ecosystem picker, results containers)
  src → symlink to ../src   Shared source used by both CLI and web
  404.html                  Not-found page; without it Pages answers unknown paths with the home page
  .well-known/security.txt  How to report a vulnerability (RFC 9116)
  _headers                  Cloudflare Pages headers — CSP (incl. connect-src allowlist), HSTS, etc.
```

## Two code paths, one shared core

```
CLI:  main.js → orchestrator.js → src/npm/parser.js       (reads local filesystem)
                                 → src/python/parser.js
                                 → src/go/parser.js
                                 → src/rust/parser.js

Web:  web/app.js            → src/github/parser.js         (fetches via GitHub API)
                            → src/multiPackageParser.js    (package search)
                            → src/pastedDepsParser.js      (pasted file contents)
```

Both paths use the **same** parser cores (`parserCore.js`, `lockParser.js`, etc.) and resolver modules. `src/github/parser.js` is the web equivalent of the four `src/*/parser.js` files combined; the CLI also uses it for GitHub URLs.

For Go, both paths pass `followTransitive` to `src/go/depResolver.js`: `true` for package search, `false` for `go.mod` / `go.sum` input, which already lists the modules to show.

## Content-Security-Policy allowlist (web only)

The web app is served by Cloudflare Pages with a strict CSP defined in `web/_headers`. `default-src 'none'` blocks everything by default, so **every host the browser fetches directly must be listed in `connect-src`**. It is not enough for the upstream host to send CORS headers — a missing `connect-src` entry makes the browser refuse the request before it is sent (`Refused to connect … violates the document's Content Security Policy`). Current `connect-src` hosts: `api.github.com`, `pypi.org`, `registry.npmjs.org`, `api.npmjs.org` (npm download counts), `proxy.golang.org`, `crates.io`, `api.deps.dev` (opt-in deps.dev findings). Whenever a resolver or client starts fetching a new host from browser-loaded code, add it here or the feature works on the CLI but silently fails in the web UI. The standalone HTML report (`src/output/reportGenerator.js`) has its own inline CSP but makes no network requests (all data is baked in), so it needs no `connect-src`.

The policy also enforces Trusted Types, so browser-loaded code must not assign strings to `innerHTML` or similar sinks. Use `textContent`, DOM methods and `replaceChildren()`.

## Parser contract

Every lock file parser returns:

```js
Array<{ name: string, version: string, resolved: string|null }>
```

`resolved` must be `null` or a `https://` URL — non-https values are discarded at parse time.

`parseDependencyFile()` (CLI), the `parseGithub*Dependencies()` functions, and `parsePastedDependencies()` return:

```js
{ deps, source, note, warning, privateCount, privatePkgs, dangerousDeps }
```

where `deps` contains only public-registry packages (private ones are in `privatePkgs`). For npm lock files and Cargo.lock, the GitHub and paste variants also return `graph` (see `util/dependencyPaths.js`), or `null` when the links cannot be read. Modules of a go.sum from GitHub carry `indirect` and `selected` (version in use) when the go.mod next to it could be read; the Go resolver reports links only with `withRequirements`. Python deps are `{ name, versionSpec, extras?, inactive? }` from a manifest (`inactive`: only for other Pythons or systems) and `{ name, version, direct?, dependencies? }` from a lock file; the paths come from the resolver results. Fields that do not apply to an ecosystem may be omitted; callers default them. `note` is informational: npm sets it via `getNote`, Go via `getGoModNote` when a `go.mod` may not list every indirect dependency.

## Browser-compatibility rule

Files ending in `parserCore.js`, all individual lock parser files (`lockParser.js`, `pnpmLockParser.js`, `pnpmNextLock.js`, `bunLockParser.js`, `yarnLockParser.js`, `lockGraph.js`, `lockRegistry.js`), every `depResolver.js`, `ecosystems.js`, the top-level input parsers (`packageInput.js`, `multiPackageParser.js`, `pastedDepsParser.js`), the npm helpers (`npm/npmClient.js`, `npm/npmStatsClient.js`, `npm/versionResolver.js`, `npm/registryFilter.js`), the Python helpers (`python/lockParser.js`, `python/markers.js`, `python/pypiClient.js`, `python/pypiStatsClient.js`, `python/versionResolver.js`, `python/testFilter.js`), the Go helpers (`go/goClient.js`, `go/moduleFilter.js`, `go/moduleGraph.js`), the Rust helpers (`rust/cratesClient.js`, `rust/crateGraph.js`, `rust/lockGraph.js`, `rust/versionResolver.js`, `rust/crateFilter.js`), everything under `github/`, `depsdev/`, and `util/`, and `output/nonStandardSources.js` **must not import Node.js built-ins** (`fs`, `path`, etc.). They are loaded directly in the browser via the `web/src` symlink. The `{eco}/parser.js` files (`npm/`, `python/`, `go/`, `rust/`) are the Node-only fs wrappers and are never loaded in the browser.

## How to add a new npm lock file format

1. Create `src/npm/myLockParser.js` — export `parseMyLock(content, includeTests)` returning the parser contract above. No Node.js imports.
2. Add a graph reader to `src/npm/lockGraph.js`. Its package ids must match the parser's names and versions.
3. Add one entry to `NPM_LOCK_FILES` in `src/npm/lockRegistry.js` with `filename`, `getGraph`, `parse`, `getNote`, `getWarning`, and `getDangerousDeps`. Add the filename to `NPM_LOCK_FILENAMES` in `src/ecosystems.js`, in the same order.
4. Add content detection to `detectNpmFormat` in `src/pastedDepsParser.js` so web paste mode recognises the format.
5. Follow the project Definition of Done in `yoda/CLAUDE.md`.

## How to add a new ecosystem

1. Create `src/{eco}/parserCore.js` (pure string parser), `src/{eco}/parser.js` (fs wrapper), `src/{eco}/depResolver.js`. Add any registry-client or resolver helpers the ecosystem needs (e.g. Rust adds `cratesClient.js`, `versionResolver.js`, `crateFilter.js`); browser-loaded helpers must not import `node:*` and go in the browser-compatibility list.
2. Add web support in `src/github/parser.js` (new `parseGithub{Eco}Dependencies` function + export) and paste support in `src/pastedDepsParser.js` (`detect{Eco}Format`, wired into `detectPastedFormat` and `parsePastedDependencies`).
3. Register in `src/ecosystems.js`: order, PURL type, filenames, downloads label.
4. Register in `src/orchestrator.js` (`PIPELINES`, and `readDirectNames` if the lock file does not mark direct packages).
5. Register in `web/app.js` (`RESOLVERS`, `readDependencies`, placeholder text) and add the radio in `web/index.html`.
6. Add `--package` input to `src/packageInput.js`, and mention the new flag in the usage text of `src/main.js`.
7. Add the deps.dev system mappings: `SYSTEM_BY_PURL_TYPE` in `src/depsdev/client.js` (PURL type → API `system` enum) and `DEPSDEV_SITE_SYSTEM` in `src/depsdev/signals.js` (ecosystem → deps.dev site URL segment). Unmapped ecosystems are silently skipped.
8. If the ecosystem's browser-loaded code fetches any new host (registry, stats API, etc.), add that host to the `connect-src` allowlist in `web/_headers` — otherwise the web UI is blocked by CSP even though the CLI works.

## Test layout

```
test/
  npm/      mirrors src/npm/   — one .test.js per source file
  python/   mirrors src/python/
  go/       mirrors src/go/
  rust/     mirrors src/rust/
  github/   mirrors src/github/
  output/   mirrors src/output/
  depsdev/  mirrors src/depsdev/
  util/     mirrors src/util/
  *.test.js top-level src/ modules (ecosystems, orchestrator, packageInput, multiPackageParser,
            pastedDepsParser) and web/app.js (webApp.test.js)
  fixtures/ minimal real-world lock files used by parser tests
            (cargo-lock, cargo-toml, cargo-private for Rust;
             depsdev/ holds a recorded findingsbatch API response)
```

Framework: Node.js built-in `node:test` + `node:assert/strict`. Run with `npm test`.
